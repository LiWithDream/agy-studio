/**
 * MAGA Remote Gateway — Lightweight RFC 6455 WebSocket Server & maga-remote/1 Session Handler
 * Features: 128KB frame cap, 5s hello timeout, epoch + 512-entry non-stream ring buffer,
 * zero-race welcome buffering, server ping/pong watchdog, 1MB backpressure guard,
 * watch leak protection, and live device revocation kicking (4001).
 * Zero third-party dependencies (Node >= 22 built-ins only).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CODEX_READ_METHODS, CODEX_WRITE_METHODS } from './codex-rpc-handler.mjs';
import { filterCodexWatcherFrame } from './codex-thread-visibility.mjs';
import { ensureRemoteDir, getRemotePaths, readDevices } from './config.mjs';
import {
  WS_DEFLATE_MIN_BYTES,
  clientOffersPerMessageDeflate,
  deflateWsPayload,
  encodeClosePayload,
  encodeWsFrame,
  filterSummariesDeltaForWatcher,
  inflateWsPayload,
  seedWatcherConvoSigs,
  writeHttpRejection,
} from './ws-codec.mjs';

import { createWsRpcRouter, ROLE_RANK, UI_STATE_WRITE_METHODS, WRITE_METHODS } from './ws-router.mjs';
import { createInboxHistory } from './inbox-history.mjs';
import { READ_METHODS } from './ws-rpc-specs.mjs';

const DEFAULT_MAX_CONCURRENT_READS = 16;

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const PRE_AUTH_MAX_FRAME_BYTES = 32 * 1024;
const MAX_FRAME_BYTES = 6 * 1024 * 1024;
const MAX_RING_SIZE = 512;
const MAX_WELCOME_BUFFER_SIZE = 512;
const DEFAULT_MAX_WRITE_BUFFER_BYTES = 1024 * 1024; // 1MB backpressure cap
const DEFAULT_PING_INTERVAL_MS = 20_000;
const DEFAULT_REVOCATION_CHECK_MS = 2000;
const DEFAULT_MAX_WRITES_PER_MINUTE = 20;
const DEFAULT_MAX_CONCURRENT_WRITES = 4;
const DEFAULT_IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;

export function createWsServer({
  remoteDir = null,
  transportGuard,
  auth,
  udsClient,
  codexAdapter = null,
  audit = null,
  fileTickets = null,
  companionBridge = null,
  helloTimeoutMs = 5000,
  tapDeactivateDelayMs = 30_000,
  pingIntervalMs = DEFAULT_PING_INTERVAL_MS,
  revocationCheckMs = DEFAULT_REVOCATION_CHECK_MS,
  maxWriteBufferBytes = DEFAULT_MAX_WRITE_BUFFER_BYTES,
  maxFrameBytes = MAX_FRAME_BYTES,
  maxRingSize = MAX_RING_SIZE,
  maxWelcomeBufferSize = MAX_WELCOME_BUFFER_SIZE,
  maxWritesPerMinute = DEFAULT_MAX_WRITES_PER_MINUTE,
  maxConcurrentWrites = DEFAULT_MAX_CONCURRENT_WRITES,
  idempotencyTtlMs = DEFAULT_IDEMPOTENCY_TTL_MS,
  now = Date.now,
  getActivePort = () => null,
} = {}) {
  const epoch = crypto.randomBytes(8).toString('hex');
  const paths = getRemotePaths(remoteDir);
  let seq = 0;
  const ring = [];
  const authenticatedClients = new Set();
  const allConnections = new Set();
  const watchRefCounts = new Map();
  let tapActive = false;
  let tapDeactivateTimer = null;
  let closed = false;
  let lastDevicesSig = '';

  const inboxHistory = createInboxHistory({
    remoteDir: paths.remoteDir, now, audit,
    // A cache invalidation carries no history data and needs no replay.
    // Older clients and background watchers never subscribe to the archive.
    onChanged: (engine) => queueMicrotask(() => {
      if (closed) return;
      for (const client of authenticatedClients) {
        if (client.historyEngines?.has(engine)) {
          deliverFrameToClient(client, { type: 'delta', epoch, ts: now(), kind: 'inbox_history', data: { engine } });
        }
      }
    }),
  });
  const handleAuthenticatedMessage = createWsRpcRouter({
    inboxHistory,
    remoteDir: paths.remoteDir, auth, udsClient, codexAdapter, audit, fileTickets, companionBridge, watchRefCounts,
    verifyClientDeviceLive, broadcastDelta: recordAndBroadcastTap,
    maxWritesPerMinute, maxConcurrentWrites, idempotencyTtlMs, now,
  });

  function clearTapDeactivateTimer() {
    if (tapDeactivateTimer) {
      clearTimeout(tapDeactivateTimer);
      tapDeactivateTimer = null;
    }
  }

  // Only send the Codex events the native notification watcher handles.
  const watcherCodexKinds = new Set(['codex_projects', 'codex_summaries', 'codex_turn', 'codex_inbox']);
  const skipWatcherEvent = (kind) => kind === 'stream' || (kind?.startsWith('codex_') && !watcherCodexKinds.has(kind));

  function deliverFrameToClient(client, frame) {
    if (client.closed) return;
    let outFrame = frame;
    if (client.watcherOnly && outFrame && typeof outFrame === 'object') {
      if (skipWatcherEvent(outFrame.kind)) return;
      outFrame = filterCodexWatcherFrame(outFrame, codexAdapter?.isInternalThread);
      if (outFrame.kind === 'summaries' && client.watcherConvoSigs) {
        const filtered = filterSummariesDeltaForWatcher(outFrame.data, client.watcherConvoSigs);
        if (!filtered) return;
        outFrame = { ...outFrame, data: filtered };
      }
    }
    if (client.bufferingWelcome) {
      if (client.welcomeBuffer.length < maxWelcomeBufferSize) {
        client.welcomeBuffer.push(outFrame);
      } else {
        client.welcomeBufferOverflow = true;
        client.welcomeBufferDropped = (client.welcomeBufferDropped || 0) + 1;
      }
      return;
    }
    client.sendJson(outFrame);
  }

  function recordAndBroadcastTap(payload) {
    if (closed || !payload || typeof payload !== 'object') return;
    const kind = String(payload.kind || 'unknown');
    const ts = payload.ts ?? Date.now();
    const data = payload.data ?? null;
    if (kind === 'codex_inbox') inboxHistory.codex(data?.items);
    if (kind === 'summaries' && data?.source !== 'disk') inboxHistory.agyConversations(data?.changed);

    // Stream chunks bypass the 512-entry replay ring so high-frequency streaming never evicts summary state
    if (kind === 'stream' || kind === 'codex_stream' || kind === 'codex_usage') {
      const streamFrame = { type: 'delta', epoch, kind, ts, data };
      for (const client of Array.from(authenticatedClients)) {
        deliverFrameToClient(client, streamFrame);
      }
      return;
    }

    seq += 1;
    const item = { seq, kind, ts, data };
    ring.push(item);
    while (ring.length > maxRingSize) {
      ring.shift();
    }
    const frame = { type: 'delta', epoch, seq: item.seq, kind: item.kind, ts: item.ts, data: item.data };
    for (const client of Array.from(authenticatedClients)) {
      deliverFrameToClient(client, frame);
    }
  }

  function checkClientActiveAndRole(client, liveDevice) {
    const did = client.device?.deviceId;
    if (!did || !liveDevice) {
      audit?.append('device_revoked_kicked', { deviceId: did, clientKey: client.clientKey });
      client.sendJson({ type: 'error', error: 'device_revoked' });
      client.close(4001, 'device_revoked');
      return null;
    }
    const prevRole = String(client.device?.role || 'observe');
    const nextRole = String(liveDevice.role || 'observe');
    const prevRank = ROLE_RANK[prevRole] ?? 0;
    const nextRank = ROLE_RANK[nextRole] ?? 0;
    if (nextRank < prevRank) {
      audit?.append('device_role_demoted_kicked', {
        deviceId: did,
        fromRole: prevRole,
        toRole: nextRole,
        clientKey: client.clientKey,
      });
      client.sendJson({ type: 'error', error: 'device_role_demoted' });
      client.close(4003, 'device_role_demoted');
      return null;
    }
    client.device.role = nextRole;
    if (nextRank > prevRank) {
      audit?.append('device_role_promoted', {
        deviceId: did,
        fromRole: prevRole,
        toRole: nextRole,
        clientKey: client.clientKey,
      });
      client.sendJson({ type: 'role_changed', role: nextRole });
    }
    return liveDevice;
  }

  function verifyClientDeviceLive(client) {
    const did = client.device?.deviceId;
    if (!did) return checkClientActiveAndRole(client, null);
    let live = null;
    if (typeof auth.getActiveDevice === 'function') {
      live = auth.getActiveDevice(did);
    } else if (typeof auth.isDeviceActive === 'function') {
      if (auth.isDeviceActive(did)) {
        const devs = readDevices({ remoteDir: paths.remoteDir });
        live = devs.find((d) => d.deviceId === did && !d.revokedAt) || client.device;
      }
    } else {
      live = client.device;
    }
    return checkClientActiveAndRole(client, live);
  }

  function kickRevokedClients(forceRead = false) {
    if (closed || authenticatedClients.size === 0) return;
    try {
      const st = fs.statSync(paths.devicesFile, { throwIfNoEntry: false });
      const sig = st ? `${st.size}:${Math.floor(st.mtimeMs)}` : 'missing';
      if (!forceRead && sig === lastDevicesSig) return;
      lastDevicesSig = sig;
    } catch {
      if (!forceRead) return;
    }

    const useFn = typeof auth.getActiveDevice === 'function' && !fs.existsSync(paths.devicesFile);
    const activeById = useFn ? null : new Map(readDevices({ remoteDir: paths.remoteDir }).filter((d) => !d.revokedAt).map((d) => [d.deviceId, d]));
    for (const client of Array.from(authenticatedClients)) {
      const did = client.device?.deviceId;
      checkClientActiveAndRole(client, did ? (useFn ? auth.getActiveDevice(did) : activeById.get(did) || null) : null);
    }
  }

  let dirWatcher = null;
  try {
    ensureRemoteDir(paths.remoteDir, 0o700);
    const watchDir = typeof fs.realpathSync?.native === 'function' ? fs.realpathSync.native(paths.remoteDir) : paths.remoteDir;
    dirWatcher = fs.watch(watchDir, { persistent: false }, (_evType, filename) => {
      if (!filename || filename === path.basename(paths.devicesFile)) {
        kickRevokedClients(true);
      }
    });
    dirWatcher.on('error', () => {});
  } catch {
    dirWatcher = null;
  }

  const revocationTimer =
    revocationCheckMs > 0
      ? setInterval(() => {
          kickRevokedClients(false);
        }, revocationCheckMs)
      : null;
  revocationTimer?.unref?.();

  const pingTimer =
    pingIntervalMs > 0
      ? setInterval(() => {
          if (closed) return;
          if (authenticatedClients.size) void codexAdapter?.refreshBackgroundTasks?.().catch(() => {});
          for (const client of Array.from(allConnections)) {
            client.sendServerPing();
          }
        }, pingIntervalMs)
      : null;
  pingTimer?.unref?.();

  const unsubTap = udsClient?.onTap?.(recordAndBroadcastTap) || (() => {});
  const unsubConnect =
    udsClient?.onConnect?.(() => {
      if (closed || authenticatedClients.size === 0) return;
      tapActive = true;
      udsClient.request('tap.setActive', { active: true }).catch(() => {});
      for (const cid of watchRefCounts.keys()) {
        udsClient.request('convo.watch', { cascadeId: cid, watch: true }).catch(() => {});
      }
    }) || (() => {});

  function activateTapIfNeeded() {
    clearTapDeactivateTimer();
    if (!tapActive) {
      tapActive = true;
      udsClient?.request('tap.setActive', { active: true }).catch(() => {});
    }
  }

  function scheduleTapDeactivateIfIdle() {
    if (authenticatedClients.size > 0 || tapDeactivateTimer || !tapActive) return;
    tapDeactivateTimer = setTimeout(() => {
      tapDeactivateTimer = null;
      if (!closed && authenticatedClients.size === 0 && tapActive) {
        tapActive = false;
        udsClient?.request('tap.setActive', { active: false }).catch(() => {});
      }
    }, tapDeactivateDelayMs);
    tapDeactivateTimer.unref?.();
  }

  function releaseClientWatches(client) {
    for (const cid of client.watchedCids) {
      const nextCount = (watchRefCounts.get(cid) || 1) - 1;
      if (nextCount <= 0) {
        watchRefCounts.delete(cid);
        udsClient?.request('convo.watch', { cascadeId: cid, watch: false }).catch(() => {});
      } else {
        watchRefCounts.set(cid, nextCount);
      }
    }
    client.watchedCids.clear();
  }

  function flushWelcomeBuffer(client, seq0, overflowed) {
    const buffered = client.welcomeBuffer;
    client.bufferingWelcome = false;
    client.welcomeBuffer = [];
    client.welcomeBufferOverflow = false;
    client.welcomeBufferDropped = 0;
    if (overflowed) return;
    for (const frame of buffered) {
      if (client.closed) break;
      if (
        frame.kind === 'stream' ||
        frame.kind === 'codex_stream' ||
        frame.kind === 'codex_usage' ||
        (typeof frame.seq === 'number' && frame.seq > seq0)
      ) {
        client.sendJson(frame);
      }
    }
  }

  async function sendInitialSync(client, { lastSeq, lastEpoch }) {
    const canReplay =
      Boolean(lastEpoch) &&
      lastEpoch === epoch &&
      typeof lastSeq === 'number' &&
      Number.isInteger(lastSeq) &&
      lastSeq > 0 &&
      ring.length > 0 &&
      lastSeq >= ring[0].seq - 1 &&
      lastSeq <= seq;

    if (canReplay) {
      const seq0 = seq;
      client.bufferingWelcome = true;
      client.welcomeBuffer = [];
      client.welcomeBufferOverflow = false;
      client.welcomeBufferDropped = 0;
      authenticatedClients.add(client);
      activateTapIfNeeded();
      const rawItems = ring.filter((it) => it.seq > lastSeq && it.seq <= seq0);
      const items = [];
      for (const it of rawItems) {
        if (client.watcherOnly && skipWatcherEvent(it.kind)) continue;
        if (client.watcherOnly && it.kind === 'summaries' && client.watcherConvoSigs) {
          const filtered = filterSummariesDeltaForWatcher(it.data, client.watcherConvoSigs);
          if (!filtered) continue;
          items.push({ ...it, data: filtered });
          continue;
        }
        items.push(client.watcherOnly ? filterCodexWatcherFrame(it, codexAdapter?.isInternalThread) : it);
      }
      let health = null;
      if (udsClient) {
        try {
          health = await udsClient.request('bridge.health', {}, { timeoutMs: 2500 });
        } catch {
          health = null;
        }
      }
      if (client.closed) {
        client.bufferingWelcome = false;
        client.welcomeBuffer = [];
        client.welcomeBufferOverflow = false;
        client.welcomeBufferDropped = 0;
        return;
      }
      const overflowed = Boolean(client.welcomeBufferOverflow);
      const droppedFrames = Number(client.welcomeBufferDropped || 0);
      if (overflowed) {
        audit?.append('ws_welcome_buffer_overflow', {
          deviceId: client.device?.deviceId,
          clientKey: client.clientKey,
          phase: 'deltas',
          droppedFrames,
        });
      }
      client.sendJson({
        type: 'deltas',
        epoch,
        seq: seq0,
        items,
        ...(health ? { health } : {}),
        ...(overflowed ? { overflow: true, resyncRequired: true, droppedFrames } : {}),
      });
      flushWelcomeBuffer(client, seq0, overflowed);
      return;
    }

    // Record seq0 and buffer concurrent tap deltas while convo.list is in flight (zero-race snapshot sync)
    const seq0 = seq;
    client.bufferingWelcome = true;
    client.welcomeBuffer = [];
    client.welcomeBufferOverflow = false;
    client.welcomeBufferDropped = 0;
    authenticatedClients.add(client);
    activateTapIfNeeded();

    let codexTimer = null;
    const codexSeedP = client.watcherOnly && codexAdapter
      ? Promise.race([
          Promise.all([
            Promise.resolve().then(() => codexAdapter.listThreads?.({ limit: 50, passive: true })).catch(() => null),
            Promise.resolve().then(() => codexAdapter.listInbox?.()).catch(() => null),
          ]),
          new Promise((r) => { codexTimer = setTimeout(() => r(null), 600); codexTimer.unref?.(); }),
        ]).finally(() => { if (codexTimer) clearTimeout(codexTimer); })
      : Promise.resolve(null);
    const [healthRes, listRes, codexRes] = await Promise.allSettled([
      udsClient ? udsClient.request('bridge.health', {}, { timeoutMs: 5000 }) : Promise.reject(new Error('no_uds')),
      udsClient ? udsClient.request('convo.list', {}, { timeoutMs: 5000 }) : Promise.reject(new Error('no_uds')),
      codexSeedP,
    ]);

    if (client.closed) {
      client.bufferingWelcome = false;
      client.welcomeBuffer = [];
      client.welcomeBufferOverflow = false;
      client.welcomeBufferDropped = 0;
      return;
    }

    const listPayload = listRes.status === 'fulfilled' && listRes.value ? listRes.value : null;
    let health =
      healthRes.status === 'fulfilled' && healthRes.value
        ? healthRes.value
        : { ok: false, hostAttached: false, capabilities: {}, globalPreset: null };
    if (listPayload?.source === 'cdp' && !health.hostAttached) {
      health = {
        ...health,
        ok: true,
        hostAttached: true,
        ...(health.globalPreset == null && listPayload.globalPreset !== undefined
          ? { globalPreset: listPayload.globalPreset }
          : {}),
      };
    }
    const conversations = Array.isArray(listPayload?.conversations) ? listPayload.conversations : [];
    if (listPayload?.source === 'cdp') inboxHistory.agyConversations(conversations);
    if (client.watcherOnly && client.watcherConvoSigs) {
      seedWatcherConvoSigs(client.watcherConvoSigs, conversations);
    }

    const overflowed = Boolean(client.welcomeBufferOverflow);
    const droppedFrames = Number(client.welcomeBufferDropped || 0);
    if (overflowed) {
      audit?.append('ws_welcome_buffer_overflow', {
        deviceId: client.device?.deviceId,
        clientKey: client.clientKey,
        phase: 'welcome',
        droppedFrames,
      });
    }
    const [cxThreadsRes, cxInboxRes] = codexRes.status === 'fulfilled' && Array.isArray(codexRes.value) ? codexRes.value : [];
    const pendingCxByTid = new Map();
    const codexInbox = (Array.isArray(cxInboxRes?.items) ? cxInboxRes.items : []).filter((it) =>
      it && (!it.state || it.state === 'pending') && !codexAdapter?.isInternalThread?.(it.threadId)
    ).map((it) => {
      if (it.threadId) pendingCxByTid.set(it.threadId, (pendingCxByTid.get(it.threadId) || 0) + 1);
      return { id: it.id || it.requestId || '', threadId: it.threadId || '', kind: it.kind || '', state: it.state || 'pending', title: it.title || it.threadTitle || '', summary: it.summary || '' };
    });
    const codexSeed = client.watcherOnly && codexAdapter ? {
      codexThreads: (Array.isArray(cxThreadsRes?.threads) ? cxThreadsRes.threads : []).filter((t) => t?.id && !t.archived).map((t) => ({ id: t.id, title: t.title || t.preview || t.id, projectId: t.projectId || '', projectName: t.projectName || '', status: t.status || 'IDLE', turnActive: Boolean(t.turnActive), isRunning: Boolean(t.isRunning), waitingCount: Math.max(Number(t.waitingCount ?? t.pendingCount ?? 0), pendingCxByTid.get(t.id) || 0), unread: Boolean(t.unread), lastModifiedTime: t.lastModifiedTime || 0 })),
      codexProjects: (Array.isArray(cxThreadsRes?.projects) ? cxThreadsRes.projects : []).filter((p) => p?.id).map((p) => ({ id: p.id, name: p.name || '' })),
      codexInbox,
    } : {};

    client.sendJson({
      type: 'welcome',
      epoch,
      seq: seq0,
      deviceRole: client.device?.role || 'observe',
      gatewayFingerprint: auth.gatewayFingerprint,
      health,
      conversations,
      ...codexSeed,
      ...(Array.isArray(listPayload?.projects) && listPayload.projects.length > 0 ? { projects: listPayload.projects } : {}),
      ...(listPayload?.sidebarCap ? { sidebarCap: listPayload.sidebarCap } : {}),
      ...(listPayload?.projectSortMode ? { projectSortMode: listPayload.projectSortMode } : {}),
      ...(overflowed ? { overflow: true, resyncRequired: true, droppedFrames } : {}),
    });

    flushWelcomeBuffer(client, seq0, overflowed);
  }

  function attachWsConnection(socket, head, clientKey, { deflateEnabled = false } = {}) {
    socket.setNoDelay?.(true);
    socket.setKeepAlive?.(true, 15_000);

    let rxBuf = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
    let fragChunks = null;
    let fragBytes = 0;
    let fragCompressed = false;
    let closeSent = false;

    const client = {
      closed: false,
      cleanedUp: false,
      authenticated: false,
      initialSyncComplete: false,
      bufferingWelcome: false,
      welcomeBuffer: [],
      welcomeBufferOverflow: false,
      welcomeBufferDropped: 0,
      connectedAt: now(),
      lastRxAt: now(),
      awaitingPong: false,
      missedPongs: 0,
      activeWriteDispatches: 0,
      activeReadDispatches: 0,
      deflateEnabled: Boolean(deflateEnabled),
      device: null,
      clientKey,
      companionCapable: false,
      watchedCids: new Set(),
      watcherConvoSigs: new Map(),
      socketDestroyed: () => socket.destroyed,
      markAlive() {
        client.lastRxAt = now();
        client.awaitingPong = false;
        client.missedPongs = 0;
      },
      sendJson(obj) {
        if (client.closed || socket.destroyed || !socket.writable) return;
        if (socket.writableLength > maxWriteBufferBytes) {
          audit?.append('ws_backpressure_disconnect', {
            deviceId: client.device?.deviceId,
            clientKey,
            writableLength: socket.writableLength,
          });
          client.close(4002, 'backpressure_limit_exceeded');
          return;
        }
        try {
          const rawBuf = Buffer.from(JSON.stringify(obj), 'utf8');
          if (client.deflateEnabled && rawBuf.length >= WS_DEFLATE_MIN_BYTES) {
            const compressed = deflateWsPayload(rawBuf);
            if (compressed) {
              socket.write(encodeWsFrame(0x1, compressed, true));
              return;
            }
          }
          socket.write(encodeWsFrame(0x1, rawBuf));
        } catch {}
      },
      sendServerPing() {
        if (client.closed || socket.destroyed || !socket.writable) return;
        if (client.watcherOnly) {
          client.watcherPingTicks = (client.watcherPingTicks || 0) + 1;
          if (client.watcherPingTicks % 3 !== 0) return;
        }
        if (client.awaitingPong) {
          client.missedPongs += 1;
          if (client.missedPongs >= 3) {
            audit?.append('ws_ping_timeout', { deviceId: client.device?.deviceId, clientKey });
            client.close(4002, 'ping_timeout');
            return;
          }
        }
        client.awaitingPong = true;
        if (client.authenticated && !client.watcherOnly) {
          client.sendJson({ type: 'ping', ts: now() });
        }
        try {
          socket.write(encodeWsFrame(0x9, Buffer.from('maga-hb', 'utf8')));
        } catch {}
      },
      close(code = 1000, reason = '', source = 'server') {
        if (client.closed) return;
        client.closed = true;
        if (client.authenticated && !client.watcherOnly) {
          audit?.append('ws_client_closed', {
            deviceId: client.device?.deviceId,
            clientKey,
            code,
            reason: String(reason || ''),
            source,
            durationMs: Math.max(0, now() - (client.connectedAt || now())),
          });
        }
        cleanupClient();
        const destroySocket = () => {
          try {
            if (!socket.destroyed) socket.destroy();
          } catch {}
        };
        if (!closeSent && !socket.destroyed && socket.writable) {
          closeSent = true;
          let finalized = false;
          const finalize = () => {
            if (finalized) return;
            finalized = true;
            clearTimeout(destroyTimer);
            destroySocket();
          };
          const destroyTimer = setTimeout(finalize, 250);
          destroyTimer.unref?.();
          socket.once('close', () => clearTimeout(destroyTimer));
          try {
            socket.write(encodeWsFrame(0x8, encodeClosePayload(code, reason)), () => {
              if (finalized || socket.destroyed) {
                finalize();
                return;
              }
              try {
                socket.end(finalize);
              } catch {
                finalize();
              }
            });
          } catch {
            finalize();
          }
          return;
        }
        destroySocket();
      },
    };

    allConnections.add(client);

    const helloTimer = setTimeout(() => {
      if (!client.authenticated && !client.closed) {
        client.sendJson({ type: 'error', error: 'hello_timeout' });
        client.close(4008, 'hello_timeout');
      }
    }, helloTimeoutMs);
    helloTimer.unref?.();

    function cleanupClient() {
      if (client.cleanedUp) return;
      client.cleanedUp = true;
      client.initialSyncComplete = false;
      rxBuf = Buffer.alloc(0);
      fragChunks = null;
      fragBytes = 0;
      clearTimeout(helloTimer);
      client.bufferingWelcome = false;
      client.welcomeBuffer = [];
      client.welcomeBufferOverflow = false;
      client.welcomeBufferDropped = 0;
      allConnections.delete(client);
      if (client.authenticated) {
        authenticatedClients.delete(client);
        releaseClientWatches(client);
        scheduleTapDeactivateIfIdle();
      }
      if (companionBridge && client.companionCapable) {
        companionBridge.handleClientDisconnect(client);
      }
    }

    function sendPong(payload) {
      if (client.closed || socket.destroyed || !socket.writable) return;
      try {
        socket.write(encodeWsFrame(0xA, payload.subarray(0, 125)));
      } catch {}
    }

    async function onTextFrame(utf8Text) {
      if (client.closed) return;
      let parsed;
      try {
        parsed = JSON.parse(utf8Text);
      } catch {
        if (!client.authenticated) {
          client.sendJson({ type: 'error', error: 'invalid_hello_json' });
          client.close(1002, 'invalid_json');
        } else {
          client.sendJson({ type: 'error', error: 'invalid_json' });
        }
        return;
      }

      if (!client.authenticated) {
        clearTimeout(helloTimer);
        const res = auth.verifyHello(parsed, { clientKey });
        if (!res.ok) {
          client.sendJson({ type: 'error', error: res.error, retryAfterSec: res.retryAfterSec });
          const closeCode =
            res.error === 'device_revoked' || res.error === 'unknown_device'
              ? 4001
              : res.error === 'rate_limited'
                ? 4029
                : 1008;
          client.close(closeCode, res.error);
          return;
        }
        client.authenticated = true;
        client.device = res.device;
        client.watcherOnly = Boolean(res.watcherOnly);
        client.companionCapable =
          Array.isArray(parsed.capabilities) && parsed.capabilities.includes('companion_rpc');
        try {
          await sendInitialSync(client, { lastSeq: res.lastSeq, lastEpoch: res.lastEpoch });
          if (!client.closed) client.initialSyncComplete = true;
        } catch {
          client.close(1011, 'initial_sync_failed');
        }
        return;
      }

      if (client.closed || !client.initialSyncComplete) return;
      await handleAuthenticatedMessage(client, parsed);
    }

    let processing = Promise.resolve();
    function enqueueTextFrame(text) {
      if (client.closed) return;
      client.markAlive();
      if (client.authenticated && client.initialSyncComplete) {
        let parsed = null;
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
        }
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          if (parsed.type === 'ping') {
            client.sendJson({
              type: 'pong',
              ts: typeof parsed.ts === 'number' && Number.isFinite(parsed.ts) ? parsed.ts : now(),
            });
            return;
          }
          if (parsed.type === 'pong') {
            return;
          }
          const reqMethod = parsed.type === 'req' ? String(parsed.method || '').trim() : '';
          if (reqMethod && UI_STATE_WRITE_METHODS.has(reqMethod)) {
            handleAuthenticatedMessage(client, parsed).catch(() => {});
            return;
          }
          if (reqMethod && (reqMethod === 'inbox.history.clear' || WRITE_METHODS.has(reqMethod) || CODEX_WRITE_METHODS.has(reqMethod))) {
            const maxClientWriteDispatches = Math.max(8, maxConcurrentWrites * 2);
            if (client.activeWriteDispatches >= maxClientWriteDispatches) {
              if (parsed.reqId !== undefined && parsed.reqId !== null) client.sendJson({ type: 'res', reqId: parsed.reqId, ok: false, error: 'too_many_concurrent_writes' });
              return;
            }
            client.activeWriteDispatches += 1;
            handleAuthenticatedMessage(client, parsed).catch(() => {}).finally(() => { client.activeWriteDispatches = Math.max(0, client.activeWriteDispatches - 1); });
            return;
          }
          if (reqMethod && (reqMethod === 'inbox.history.list' || READ_METHODS.has(reqMethod) || CODEX_READ_METHODS.has(reqMethod)) && reqMethod !== 'convo.watch' && reqMethod !== 'codex.thread.watch') {
            if (client.activeReadDispatches >= DEFAULT_MAX_CONCURRENT_READS) {
              if (parsed.reqId !== undefined && parsed.reqId !== null) client.sendJson({ type: 'res', reqId: parsed.reqId, ok: false, error: 'too_many_concurrent_reads' });
              return;
            }
            client.activeReadDispatches += 1;
            handleAuthenticatedMessage(client, parsed).catch(() => {}).finally(() => { client.activeReadDispatches = Math.max(0, client.activeReadDispatches - 1); });
            return;
          }
        }
      }
      processing = processing.then(() => (client.closed ? undefined : onTextFrame(text))).catch(() => {});
    }

    function consumeFrames() {
      const effectiveMaxFrameBytes = client.authenticated
        ? maxFrameBytes
        : Math.min(maxFrameBytes, PRE_AUTH_MAX_FRAME_BYTES);
      while (rxBuf.length >= 2 && !client.closed) {
        const b0 = rxBuf[0];
        const b1 = rxBuf[1];
        const fin = (b0 & 0x80) !== 0;
        const rsv = b0 & 0x70;
        const rsv1 = (b0 & 0x40) !== 0;
        const rsv23 = b0 & 0x30;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        const isControl = (opcode & 0x08) !== 0;
        const validRsv = rsv23 === 0 && (!rsv1 || (client.deflateEnabled && !isControl && opcode === 0x1));

        if (!validRsv || !masked) {
          client.close(1002, 'protocol_error');
          return;
        }

        let offset = 2;
        let payloadLen = b1 & 0x7f;
        if (payloadLen === 126) {
          if (rxBuf.length < offset + 2) return;
          payloadLen = rxBuf.readUInt16BE(offset);
          offset += 2;
        } else if (payloadLen === 127) {
          if (rxBuf.length < offset + 8) return;
          const bigLen = rxBuf.readBigUInt64BE(offset);
          if (bigLen > BigInt(effectiveMaxFrameBytes)) {
            client.close(1009, 'frame_too_large');
            return;
          }
          payloadLen = Number(bigLen);
          offset += 8;
        }

        if (payloadLen > effectiveMaxFrameBytes) {
          client.close(1009, 'frame_too_large');
          return;
        }

        const totalFrameLen = offset + 4 + payloadLen;
        if (rxBuf.length < totalFrameLen) return;

        const maskKey = rxBuf.subarray(offset, offset + 4);
        const rawPayload = rxBuf.subarray(offset + 4, totalFrameLen);
        rxBuf = rxBuf.subarray(totalFrameLen);

        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i += 1) {
          unmasked[i] = rawPayload[i] ^ maskKey[i & 3];
        }

        if (isControl) {
          if (!fin || payloadLen > 125) {
            client.close(1002, 'invalid_control_frame');
            return;
          }
          if (opcode === 0x8) {
            const cCode = unmasked.length >= 2 ? unmasked.readUInt16BE(0) : 1000;
            const cReason = unmasked.length > 2 ? unmasked.subarray(2).toString('utf8').slice(0, 80) : '';
            client.close(cCode, cReason || 'client_close', 'client');
            return;
          }
          if (opcode === 0x9) {
            sendPong(unmasked);
          } else if (opcode === 0xA) {
            client.markAlive();
          }
          continue;
        }

        if (opcode === 0x2) {
          client.close(1003, 'binary_unsupported');
          return;
        }

        if (opcode === 0x1) {
          if (fragChunks !== null) {
            client.close(1002, 'unexpected_text_during_fragment');
            return;
          }
          if (fin) {
            if (rsv1) {
              try {
                const inflated = inflateWsPayload(unmasked, effectiveMaxFrameBytes);
                enqueueTextFrame(inflated.toString('utf8'));
              } catch (err) {
                client.close(err?.code === 'ERR_BUFFER_TOO_LARGE' ? 1009 : 1002, 'invalid_compressed_frame');
                return;
              }
            } else {
              enqueueTextFrame(unmasked.toString('utf8'));
            }
          } else {
            fragChunks = [unmasked];
            fragBytes = unmasked.length;
            fragCompressed = rsv1;
          }
          continue;
        }

        if (opcode === 0x0) {
          if (fragChunks === null) {
            client.close(1002, 'unexpected_continuation');
            return;
          }
          fragBytes += unmasked.length;
          if (fragBytes > effectiveMaxFrameBytes) {
            fragChunks = null;
            fragCompressed = false;
            client.close(1009, 'message_too_large');
            return;
          }
          fragChunks.push(unmasked);
          if (fin) {
            const fullBuf = Buffer.concat(fragChunks, fragBytes);
            const wasCompressed = fragCompressed;
            fragChunks = null;
            fragBytes = 0;
            fragCompressed = false;
            if (wasCompressed) {
              try {
                const inflated = inflateWsPayload(fullBuf, effectiveMaxFrameBytes);
                enqueueTextFrame(inflated.toString('utf8'));
              } catch (err) {
                client.close(err?.code === 'ERR_BUFFER_TOO_LARGE' ? 1009 : 1002, 'invalid_compressed_frame');
                return;
              }
            } else {
              enqueueTextFrame(fullBuf.toString('utf8'));
            }
          }
          continue;
        }

        client.close(1002, 'unknown_opcode');
        return;
      }
    }

    socket.on('data', (chunk) => {
      if (client.closed) return;
      rxBuf = rxBuf.length > 0 ? Buffer.concat([rxBuf, chunk]) : chunk;
      consumeFrames();
    });

    socket.once('end', () => {
      if (!client.closed && client.authenticated && !client.watcherOnly) {
        audit?.append('ws_client_closed', {
          deviceId: client.device?.deviceId,
          clientKey,
          code: 1006,
          reason: 'tcp_end',
          source: 'socket',
          durationMs: Math.max(0, now() - (client.connectedAt || now())),
        });
      }
      client.closed = true;
      cleanupClient();
      try {
        socket.destroy();
      } catch {}
    });

    socket.once('close', () => {
      if (!client.closed && client.authenticated && !client.watcherOnly) {
        audit?.append('ws_client_closed', {
          deviceId: client.device?.deviceId,
          clientKey,
          code: 1006,
          reason: 'tcp_close',
          source: 'socket',
          durationMs: Math.max(0, now() - (client.connectedAt || now())),
        });
      }
      client.closed = true;
      cleanupClient();
    });

    socket.once('error', (err) => {
      if (!client.closed && client.authenticated && !client.watcherOnly) {
        audit?.append('ws_client_closed', {
          deviceId: client.device?.deviceId,
          clientKey,
          code: 1006,
          reason: String(err?.code || err?.message || 'tcp_error').slice(0, 80),
          source: 'socket_error',
          durationMs: Math.max(0, now() - (client.connectedAt || now())),
        });
      }
      client.closed = true;
      cleanupClient();
    });

    if (rxBuf.length > 0) {
      consumeFrames();
    }
  }

  async function handleUpgrade(req, socket, head) {
    if (closed) {
      writeHttpRejection(socket, 503, 'gateway_shutting_down');
      return;
    }

    const method = String(req?.method || '').toUpperCase();
    const upgradeHdr = String(req?.headers?.upgrade || '').toLowerCase();
    const connHdr = String(req?.headers?.connection || '').toLowerCase();
    const wsVersion = String(req?.headers?.['sec-websocket-version'] || '').trim();
    const wsKey = String(req?.headers?.['sec-websocket-key'] || '').trim();

    if (
      method !== 'GET' ||
      upgradeHdr !== 'websocket' ||
      !connHdr.split(',').some((t) => t.trim() === 'upgrade') ||
      wsVersion !== '13' ||
      !wsKey
    ) {
      writeHttpRejection(socket, 400, 'invalid_websocket_upgrade');
      return;
    }

    let keyBytes = 0;
    try {
      keyBytes = Buffer.from(wsKey, 'base64').length;
    } catch {
      keyBytes = 0;
    }
    if (keyBytes !== 16) {
      writeHttpRejection(socket, 400, 'invalid_websocket_key');
      return;
    }

    const check = await transportGuard.verifyUpgrade(req, { activePort: getActivePort() });
    if (!check.ok) {
      audit?.append('ws_upgrade_rejected', {
        error: check.error,
        remoteAddr: req?.socket?.remoteAddress,
      });
      writeHttpRejection(socket, check.status || 403, check.error);
      return;
    }

    const clientKey = transportGuard.getClientKey(req, check.edge);
    const acceptKey = crypto.createHash('sha1').update(`${wsKey}${WS_GUID}`, 'utf8').digest('base64');
    const deflateEnabled = clientOffersPerMessageDeflate(req);

    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${acceptKey}\r\n` +
        (deflateEnabled
          ? 'Sec-WebSocket-Extensions: permessage-deflate; server_no_context_takeover; client_no_context_takeover\r\n'
          : '') +
        '\r\n'
    );

    attachWsConnection(socket, head, clientKey, { deflateEnabled });
  }

  function close() {
    if (closed) return;
    closed = true;
    clearTapDeactivateTimer();
    if (pingTimer) clearInterval(pingTimer);
    if (revocationTimer) clearInterval(revocationTimer);
    try {
      dirWatcher?.close();
    } catch {}
    unsubTap();
    unsubConnect();
    handleAuthenticatedMessage.close?.();
    inboxHistory.close();
    for (const cid of watchRefCounts.keys()) {
      udsClient?.request('convo.watch', { cascadeId: cid, watch: false }).catch(() => {});
    }
    watchRefCounts.clear();
    if (tapActive) {
      tapActive = false;
      udsClient?.request('tap.setActive', { active: false }).catch(() => {});
    }
    for (const client of Array.from(allConnections)) {
      client.close(1001, 'gateway_shutdown');
    }
    allConnections.clear();
    authenticatedClients.clear();
  }

  return {
    epoch,
    handleUpgrade,
    kickRevokedClients,
    close,
    getCompanionClients: () =>
      Array.from(authenticatedClients).filter((c) => c.companionCapable && !c.closed),
    getStats: () => ({
      epoch,
      seq,
      ringSize: ring.length,
      connectedClients: authenticatedClients.size,
      totalConnections: allConnections.size,
      watchedCount: watchRefCounts.size,
      tapActive,
    }),
  };
}
