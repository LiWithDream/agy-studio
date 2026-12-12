/**
 * Authenticated WebSocket client for MAGA Remote Control (`maga-remote/1`).
 * Handles challenge-response ECDSA P-256 handshake, heartbeat, backoff reconnect,
 * seq delta replay, and automatic watch/unwatch tracking across reconnects.
 */
import { signChallengePayload } from './crypto-store.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OFFLINE_MSG = '网络已断开，等待恢复';
const DEMOTED_MSG = '设备权限已降级，请重新配对或刷新权限';
const optCid = (c) => (typeof c === 'string' && UUID_RE.test(c.trim()) ? c.trim() : '');
const withCid = (cid, fn) => (!cid || !UUID_RE.test(String(cid)) ? Promise.reject(new Error('invalid_cascade_id')) : fn());
const addOpt = (base, opt, skipEmpty = true) => {
  const out = { ...base };
  for (const [k, v] of Object.entries(opt)) if (skipEmpty ? (v && (!Array.isArray(v) || v.length)) : v !== undefined) out[k] = v;
  return out;
};
const PING_INTERVAL_MS = 30_000;
const INBOUND_LIVENESS_GRACE_MS = 25_000;
const STALE_TIMEOUT_MS = 75_000;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const RESUME_PROBE_MS = 2_500;
const BASE_BACKOFF_MS = 800;
const MAX_BACKOFF_MS = 15_000;
const AUTH_EXPIRED_RETRY_MS = 30_000;
const INITIAL_SNAPSHOT_LIMIT = 40;

export function isCloudflareAuthRedirectResponse(res) {
  if (!res) return false;
  if (res.type === 'opaqueredirect') return true;
  const status = Number(res.status || 0);
  // Reverse-proxy 5xx (502/503/504/52x) or 429 HTML error pages (e.g. Lucky/web, Nginx)
  // during deploy/restart are transient gateway errors, NEVER Cloudflare Access redirects.
  if (status >= 500 || status === 429) return false;
  if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) {
    return true;
  }
  const url = String(res.url || '');
  if (res.redirected && /cloudflareaccess\.com|\/cdn-cgi\/access\//i.test(url)) {
    return true;
  }
  const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
  if (ct.includes('text/html') && (status === 200 || status === 401 || status === 403)) {
    return true;
  }
  return false;
}

export function createIdempotencyKey() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `k-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export async function fetchGatewayHealth() {
  const res = await fetch('/api/health', {
    method: 'GET',
    cache: 'no-store',
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) {
    throw new Error(data?.error || `健康检查失败 (HTTP ${res.status})`);
  }
  return data;
}

export async function completeGatewayPairing({ code, deviceName, publicKeyJwk, turboAcknowledged }) {
  const res = await fetch('/api/pair/complete', {
    method: 'POST',
    cache: 'no-store',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code,
      deviceName,
      publicKeyJwk,
      turboAcknowledged: Boolean(turboAcknowledged),
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok) {
    const err = new Error(data?.message || data?.error || `配对失败 (HTTP ${res.status})`);
    err.code = data?.error || `http_${res.status}`;
    err.status = res.status;
    if (Number.isFinite(Number(data?.retryAfterSec)) && Number(data.retryAfterSec) > 0) {
      err.retryAfterSec = Math.ceil(Number(data.retryAfterSec));
    }
    throw err;
  }
  return data;
}

function normalizeDelta(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.payload && typeof raw.payload === 'object') {
    return {
      seq: Number.isFinite(Number(raw.seq)) ? Number(raw.seq) : null,
      kind: raw.payload.kind || raw.kind || 'unknown',
      ts: raw.payload.ts || raw.ts || Date.now(),
      data: raw.payload.data !== undefined ? raw.payload.data : raw.data,
    };
  }
  return {
    seq: Number.isFinite(Number(raw.seq)) ? Number(raw.seq) : null,
    kind: raw.kind || 'unknown',
    ts: raw.ts || Date.now(),
    data: raw.data,
  };
}

export function createRemoteWsClient(identity, handlers = {}) {
  const pingIntervalMs =
    Number.isFinite(Number(handlers.pingIntervalMs)) && Number(handlers.pingIntervalMs) > 0
      ? Number(handlers.pingIntervalMs)
      : PING_INTERVAL_MS;
  const inboundGraceMs =
    Number.isFinite(Number(handlers.inboundGraceMs)) && Number(handlers.inboundGraceMs) >= 0
      ? Number(handlers.inboundGraceMs)
      : INBOUND_LIVENESS_GRACE_MS;
  const staleTimeoutMs =
    Number.isFinite(Number(handlers.staleTimeoutMs)) && Number(handlers.staleTimeoutMs) > 0
      ? Number(handlers.staleTimeoutMs)
      : STALE_TIMEOUT_MS;
  const resumeProbeMs =
    Number.isFinite(Number(handlers.resumeProbeMs)) && Number(handlers.resumeProbeMs) > 0
      ? Number(handlers.resumeProbeMs)
      : RESUME_PROBE_MS;

  let ws = null;
  let connectInFlight = false;
  let disposed = false;
  let reconnectTimer = null;
  let pingTimer = null;
  let handshakeTimer = null;
  let activeProbe = null;
  let attempt = 0;
  let nonceRetryCount = 0;
  let lastHandshakeError = '';
  let networkSwitchGen = 0;
  let lastSeq = 0;
  let lastEpoch = '';
  let lastActivityAt = 0;
  let lastInboundAt = 0;
  let lastPingSentAt = 0;
  let lastRttMs = null;
  let networkOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
  let lastTransport = '';
  let connected = false;
  let desiredWatchId = null;
  let activeWatchId = null;
  let connectionGeneration = 0;
  let selectionGeneration =
    Number.isInteger(handlers.initialSelectionGeneration) && handlers.initialSelectionGeneration >= 0
      ? handlers.initialSelectionGeneration
      : 0;
  let snapshotRequestSerial = 0;
  let resyncDispatchedForGen = -1;
  const acceptedHeadSerialByCid = new Map();
  let reqSeq = 0;
  const pending = new Map();

  const emitStatus = (status, detail = '') => {
    try {
      handlers.onStatus?.(status, detail);
    } catch {}
  };

  const emitRtt = (rttMs) => {
    lastRttMs = rttMs;
    try {
      handlers.onRtt?.(rttMs);
    } catch {}
  };

  const clearHandshakeTimer = () => {
    if (handshakeTimer) {
      clearTimeout(handshakeTimer);
      handshakeTimer = null;
    }
  };

  const clearActiveProbe = (expectedGeneration = null) => {
    if (!activeProbe) return;
    if (expectedGeneration !== null && activeProbe.generation !== expectedGeneration) return;
    clearTimeout(activeProbe.timer);
    activeProbe = null;
  };

  const clearTimers = () => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    clearHandshakeTimer();
    clearActiveProbe();
  };

  const rejectAllPending = (reason) => {
    for (const [reqId, item] of pending.entries()) {
      clearTimeout(item.timer);
      item.reject(new Error(reason));
      pending.delete(reqId);
    }
  };

  const sendJson = (obj) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(obj));
    return true;
  };

  const sendPing = () => {
    const now = Date.now();
    lastPingSentAt = now;
    return sendJson({ type: 'ping', ts: now });
  };

  const ensureLivenessProbe = ({ closeReason = 'resume_probe_timeout' } = {}) => {
    if (disposed || !ws || ws.readyState !== WebSocket.OPEN) return false;
    const targetSocket = ws;
    const targetGen = connectionGeneration;
    if (activeProbe && activeProbe.generation === targetGen && activeProbe.socket === targetSocket) {
      if (closeReason === 'network_lost' || closeReason === 'network_switch') {
        activeProbe.closeReason = closeReason;
      }
      return false;
    }
    clearActiveProbe();
    if (!sendPing()) return false;
    const probe = {
      generation: targetGen,
      socket: targetSocket,
      closeReason,
      timer: null,
    };
    probe.timer = setTimeout(() => {
      if (
        disposed ||
        activeProbe !== probe ||
        probe.generation !== connectionGeneration ||
        ws !== probe.socket ||
        probe.socket.readyState !== WebSocket.OPEN
      ) {
        return;
      }
      activeProbe = null;
      try {
        probe.socket.close(4000, probe.closeReason);
      } catch {}
    }, resumeProbeMs);
    activeProbe = probe;
    return true;
  };

  const startHeartbeat = (socketGeneration = connectionGeneration) => {
    if (pingTimer) clearInterval(pingTimer);
    lastActivityAt = Date.now();
    pingTimer = setInterval(() => {
      if (
        disposed ||
        !ws ||
        ws.readyState !== WebSocket.OPEN ||
        socketGeneration !== connectionGeneration
      ) {
        return;
      }
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const nowMs = Date.now();
      if (nowMs - lastActivityAt > staleTimeoutMs) {
        try {
          ws.close(4000, 'heartbeat_timeout');
        } catch {}
        return;
      }
      if (activeProbe && activeProbe.generation === socketGeneration) return;
      if (lastInboundAt > 0 && nowMs - lastInboundAt < inboundGraceMs) return;
      sendPing();
    }, pingIntervalMs);
  };

  const scheduleReconnect = (overrideDelayMs = null, detail = '') => {
    if (disposed) return;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    const delay =
      overrideDelayMs !== null
        ? overrideDelayMs
        : Math.min(
            MAX_BACKOFF_MS,
            Math.round(BASE_BACKOFF_MS * Math.pow(1.7, attempt) * (0.85 + Math.random() * 0.3))
          );
    attempt += 1;
    emitStatus('reconnecting', detail || `${Math.max(1, Math.round(delay / 1000))}s 后重连`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  };

  const request = (method, params = {}, timeoutMs = 12_000) => {
    return new Promise((resolve, reject) => {
      if (disposed) {
        reject(new Error('client_disposed'));
        return;
      }
      if (!ws || ws.readyState !== WebSocket.OPEN || !connected) {
        reject(new Error('ws_not_connected'));
        return;
      }
      reqSeq += 1;
      const reqId = `r${Date.now().toString(36)}-${reqSeq}`;
      const timer = setTimeout(() => {
        pending.delete(reqId);
        reject(new Error(`请求超时: ${method}`));
      }, timeoutMs);
      pending.set(reqId, { resolve, reject, timer });
      if (!sendJson({ type: 'req', reqId, method, params })) {
        clearTimeout(timer);
        pending.delete(reqId);
        reject(new Error('ws_send_failed'));
      }
    });
  };

  const isSnapshotCascadeMatching = (requestedCid, snap) => {
    if (!snap || typeof snap !== 'object') return false;
    if (typeof snap.cascadeId === 'string' && snap.cascadeId.trim() && snap.cascadeId.trim() !== requestedCid) {
      return false;
    }
    return true;
  };

  const nextHeadSnapshotMeta = (cid, selGen = selectionGeneration) => {
    snapshotRequestSerial += 1;
    return {
      connectionGeneration,
      selectionGeneration: selGen,
      requestSerial: snapshotRequestSerial,
      requestedCid: cid,
    };
  };

  const isHeadSnapshotValid = (meta, snap, { requireDesiredWatch = false } = {}) => {
    if (disposed) return false;
    if (!isSnapshotCascadeMatching(meta.requestedCid, snap)) return false;
    if (meta.connectionGeneration !== connectionGeneration) return false;
    if (meta.selectionGeneration !== selectionGeneration) return false;
    if (requireDesiredWatch && desiredWatchId !== meta.requestedCid) return false;
    const prevSerial = acceptedHeadSerialByCid.get(meta.requestedCid) || 0;
    if (meta.requestSerial <= prevSerial) return false;
    return true;
  };

  const triggerBoundedResync = (msg, source) => {
    if (disposed || !connected) return;
    const gen = connectionGeneration;
    if (resyncDispatchedForGen === gen) return;
    resyncDispatchedForGen = gen;
    const info = {
      reason: 'welcome_buffer_overflow',
      source,
      epoch: lastEpoch,
      seq: lastSeq,
      droppedFrames: Number(msg?.droppedFrames || 0),
      connectionGeneration: gen,
    };
    if (typeof handlers.onResyncRequired === 'function') {
      try {
        handlers.onResyncRequired(info);
      } catch {}
    } else if (typeof handlers.onEpochReset === 'function') {
      try {
        handlers.onEpochReset(lastEpoch);
      } catch {}
    }
  };

  const syncWatchOnServer = async () => {
    if (!desiredWatchId || !UUID_RE.test(desiredWatchId) || !connected) return;
    const cid = desiredWatchId;
    const meta = nextHeadSnapshotMeta(cid, selectionGeneration);
    activeWatchId = cid;
    const snapPromise = request('convo.snapshot', { cascadeId: cid, limit: INITIAL_SNAPSHOT_LIMIT });
    request('convo.watch', { cascadeId: cid, watch: true }).catch(() => {});
    let applied = false;
    let error = null;
    try {
      const snap = await snapPromise;
      if (!isHeadSnapshotValid(meta, snap, { requireDesiredWatch: true })) {
        return;
      }
      acceptedHeadSerialByCid.set(cid, meta.requestSerial);
      applied = true;
      handlers.onSnapshot?.(cid, snap, meta);
    } catch (err) {
      error = err;
      if (
        disposed ||
        meta.connectionGeneration !== connectionGeneration ||
        meta.selectionGeneration !== selectionGeneration ||
        desiredWatchId !== cid
      ) {
        return;
      }
      handlers.onError?.(err);
    } finally {
      try {
        handlers.onWatchSyncSettled?.(cid, meta, { applied, error });
      } catch {}
    }
  };

  const handleMessage = (rawData, socketGeneration = connectionGeneration) => {
    if (disposed || socketGeneration !== connectionGeneration) return;
    const nowMs = Date.now();
    lastInboundAt = nowMs;
    lastActivityAt = nowMs;
    clearActiveProbe(socketGeneration);
    let msg = null;
    try {
      msg = JSON.parse(String(rawData || ''));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'ping') {
      sendJson({ type: 'pong', ts: msg.ts || Date.now() });
      return;
    }
    if (msg.type === 'pong') {
      const sentAt = Number(msg.ts) || lastPingSentAt;
      if (sentAt > 0) {
        const rtt = Math.max(1, Date.now() - sentAt);
        if (rtt < 60_000) emitRtt(rtt);
      }
      return;
    }

    if (msg.type === 'res') {
      const entry = pending.get(msg.reqId);
      if (!entry) return;
      clearTimeout(entry.timer);
      pending.delete(msg.reqId);
      if (msg.ok) {
        entry.resolve(msg.result);
      } else {
        const rawErr = msg.error;
        const hasMsgDetail = msg.detail !== undefined && msg.detail !== null && msg.detail !== '';
        const rawObjDetail = rawErr && typeof rawErr === 'object' ? rawErr.detail : undefined;
        const errDetail = hasMsgDetail
          ? msg.detail
          : (rawObjDetail !== undefined && rawObjDetail !== null && rawObjDetail !== '' ? rawObjDetail : undefined);
        const err = new Error(rawErr?.message || rawErr || '请求失败');
        err.code = rawErr?.code || (typeof rawErr === 'string' && rawErr.includes(':') ? rawErr.split(':')[0].trim() : rawErr);
        if (errDetail !== undefined) err.detail = errDetail;
        if (rawErr && typeof rawErr === 'object') {
          err.data = errDetail !== undefined && rawErr.detail === undefined ? { ...rawErr, detail: errDetail } : rawErr;
        } else if (errDetail !== undefined) {
          err.data = { detail: errDetail };
        }
        entry.reject(err);
      }
      return;
    }

    if (msg.type === 'role_changed') {
      const nextRole = typeof msg.role === 'string' ? msg.role.trim() : '';
      if (nextRole) handlers.onRoleChanged?.(nextRole);
      return;
    }

    if (msg.type === 'welcome') {
      clearHandshakeTimer();
      if (typeof msg.epoch === 'string') {
        lastEpoch = msg.epoch;
      }
      if (Number.isFinite(Number(msg.seq))) {
        lastSeq = Number(msg.seq);
      }
      connected = true;
      attempt = 0;
      nonceRetryCount = 0;
      lastHandshakeError = '';
      startHeartbeat(socketGeneration);
      sendPing();
      emitStatus('connected', '');
      handlers.onWelcome?.(msg);
      if (desiredWatchId) {
        syncWatchOnServer();
      }
      if (msg.overflow || msg.resyncRequired) {
        triggerBoundedResync(msg, 'welcome');
      }
      return;
    }

    if (msg.type === 'deltas') {
      const msgEpoch = typeof msg.epoch === 'string' ? msg.epoch : '';
      if (msgEpoch && lastEpoch && msgEpoch !== lastEpoch) {
        lastEpoch = msgEpoch;
        lastSeq = Number.isFinite(Number(msg.seq)) ? Number(msg.seq) : 0;
        if (connected) {
          handlers.onEpochReset?.(msgEpoch);
        }
      } else {
        if (msgEpoch) lastEpoch = msgEpoch;
        if (Number.isFinite(Number(msg.seq))) {
          lastSeq = Number(msg.seq);
        }
      }
      const wasConnected = connected;
      if (!connected) {
        connected = true;
        attempt = 0;
        nonceRetryCount = 0;
        lastHandshakeError = '';
        startHeartbeat(socketGeneration);
        emitStatus('connected', '');
        if (desiredWatchId) {
          syncWatchOnServer();
        }
      }
      if (msg.health && typeof msg.health === 'object') {
        handlers.onHealth?.(msg.health);
      }
      const items = Array.isArray(msg.items) ? msg.items : [];
      for (const item of items) {
        const norm = normalizeDelta(item);
        if (norm) {
          if (norm.seq !== null && norm.seq > lastSeq) lastSeq = norm.seq;
          handlers.onDelta?.(norm);
        }
      }
      if (msg.overflow || msg.resyncRequired) {
        if (wasConnected && desiredWatchId) {
          syncWatchOnServer();
        }
        triggerBoundedResync(msg, 'deltas');
      }
      if (!wasConnected) handlers.onDeltasReconnect?.(msg);
      return;
    }

    if (msg.type === 'delta') {
      const msgEpoch = typeof msg.epoch === 'string' ? msg.epoch : '';
      if (msgEpoch && lastEpoch && msgEpoch !== lastEpoch) {
        lastEpoch = msgEpoch;
        lastSeq = 0;
        if (connected) {
          handlers.onEpochReset?.(msgEpoch);
        }
      } else if (msgEpoch && !lastEpoch) {
        lastEpoch = msgEpoch;
      }
      const norm = normalizeDelta(msg);
      if (norm) {
        if (norm.seq !== null && norm.seq > lastSeq && (!msgEpoch || msgEpoch === lastEpoch)) {
          lastSeq = norm.seq;
        }
        handlers.onDelta?.(norm);
      }
      return;
    }

    if (msg.type === 'error') {
      const code = String(msg.error || msg.code || '');
      if (!connected) lastHandshakeError = code;
      if (/revoked|unknown_device|fingerprint|demoted/i.test(code)) {
        disposed = true;
        clearTimers();
        const label =
          code === 'device_role_demoted'
            ? '设备权限已降级，请重新配对或刷新权限'
            : code === 'device_revoked'
              ? '设备已被吊销'
              : msg.message || code;
        emitStatus('revoked', label);
        try {
          ws?.close(code === 'device_role_demoted' ? 4003 : 4001, code);
        } catch {}
        return;
      }
      handlers.onError?.(new Error(msg.message || code || '网关错误'));
    }
  };

  async function connect() {
    if (disposed || connectInFlight) return;
    if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) {
      return;
    }
    if (!networkOnline) {
      emitStatus('offline', '网络已断开，等待恢复');
      return;
    }
    connectInFlight = true;
    connected = false;
    lastHandshakeError = '';
    const startSwitchGen = networkSwitchGen;
    emitStatus(attempt === 0 ? 'connecting' : 'reconnecting', '');

    try {
      let challenge = null;
      try {
        const res = await fetch('/api/auth/challenge', {
          method: 'GET',
          cache: 'no-store',
          credentials: 'same-origin',
          redirect: 'manual',
        });
        if (isCloudflareAuthRedirectResponse(res)) {
          emitStatus('auth_expired', 'Cloudflare Access 登录态已过期');
          scheduleReconnect(AUTH_EXPIRED_RETRY_MS, '等待重新登录');
          return;
        }
        if (res.status >= 500) {
          emitStatus('reconnecting', `服务部署或重启中 (HTTP ${res.status})，正在自动重连…`);
          scheduleReconnect(2_000, `服务重启中 (HTTP ${res.status})`);
          return;
        }
        const data = await res.json().catch(() => null);
        if (!res.ok || !data?.nonce) {
          if (res.status === 401 || res.status === 403) {
            if (!data || !data.error || /access|login|cloudflare/i.test(String(data.error))) {
              emitStatus('auth_expired', 'Cloudflare Access 登录态已过期');
              scheduleReconnect(AUTH_EXPIRED_RETRY_MS, '等待重新登录');
              return;
            }
            emitStatus('error', data?.error || `鉴权拒绝 (HTTP ${res.status})`);
            scheduleReconnect(8_000, '等待认证恢复');
            return;
          }
          if (res.status === 429) {
            emitStatus('error', '鉴权失败次数过多，已暂时锁定');
            scheduleReconnect(20_000, '已限流，20s 后重试');
            return;
          }
          throw new Error(data?.error || `获取 challenge 失败 (HTTP ${res.status})`);
        }
        challenge = data;
      } catch (err) {
        handlers.onError?.(err);
        if (!networkOnline) {
          emitStatus('offline', '网络已断开，等待恢复');
          return;
        }
        scheduleReconnect(null, String(err?.message || '网络不可达'));
        return;
      }

      let signature = '';
      const helloSeq = lastEpoch ? lastSeq : 0;
      const helloEpoch = lastEpoch || '';
      try {
        signature = await signChallengePayload({
          privateKey: identity.privateKey,
          nonce: challenge.nonce,
          deviceId: identity.deviceId,
          lastSeq: helloSeq,
          lastEpoch: helloEpoch,
        });
      } catch (err) {
        disposed = true;
        emitStatus('revoked', String(err?.message || '设备签名失败'));
        return;
      }

      if (disposed) return;
      if (networkSwitchGen !== startSwitchGen) {
        scheduleReconnect(200, '网络切换，刷新鉴权凭证');
        return;
      }

      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      connectionGeneration += 1;
      const socketGeneration = connectionGeneration;
      clearActiveProbe();
      lastInboundAt = 0;
      const socket = new WebSocket(`${proto}//${window.location.host}/ws`);
      ws = socket;
      clearHandshakeTimer();
      handshakeTimer = setTimeout(() => {
        handshakeTimer = null;
        if (disposed || ws !== socket || socketGeneration !== connectionGeneration || connected) return;
        try {
          socket.close(4000, 'handshake_timeout');
        } catch {}
      }, HANDSHAKE_TIMEOUT_MS);

      socket.addEventListener('open', () => {
        if (ws !== socket || socketGeneration !== connectionGeneration || disposed) return;
        lastActivityAt = Date.now();
        sendJson({
          type: 'hello',
          protocol: 'maga-remote/1',
          deviceId: identity.deviceId,
          nonce: challenge.nonce,
          signature,
          lastSeq: helloSeq,
          lastEpoch: helloEpoch,
        });
      });

      socket.addEventListener('message', (ev) => {
        if (ws !== socket || socketGeneration !== connectionGeneration || disposed) return;
        handleMessage(ev.data, socketGeneration);
      });

      socket.addEventListener('close', (ev) => {
        if (ws !== socket || socketGeneration !== connectionGeneration) return;
        connectionGeneration += 1;
        ws = null;
        connected = false;
        activeWatchId = null;
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        clearHandshakeTimer();
        clearActiveProbe();
        rejectAllPending('connection_closed');
        if (disposed) return;

        const reason = String(ev.reason || '');
        const isTimeoutOrNonce = /timeout|nonce/i.test(reason);
        if (
          (ev.code === 4001 && !isTimeoutOrNonce) ||
          ev.code === 4003 ||
          ev.code === 4401 ||
          ev.code === 4403 ||
          /revoked|unknown_device|fingerprint/i.test(reason)
        ) {
          disposed = true;
          const msg =
            ev.code === 4003 || reason === 'device_role_demoted'
              ? '设备权限已降级，请重新配对或刷新权限'
              : reason === 'device_revoked' || ev.code === 4001
                ? '设备已被吊销，请重新配对'
                : reason || '设备已吊销或网关身份已变更';
          emitStatus('revoked', msg);
          return;
        }
        if (!networkOnline) {
          emitStatus('offline', '网络已断开，等待恢复');
          return;
        }
        if (reason === 'resume_probe_timeout' || reason === 'network_switch') {
          attempt = 0;
          nonceRetryCount = 0;
          scheduleReconnect(200, '网络切换恢复中');
          return;
        }
        const isNonceReject =
          reason === 'invalid_or_expired_nonce' ||
          (ev.code === 1008 && (!reason || /nonce/i.test(reason) || lastHandshakeError === 'invalid_or_expired_nonce'));
        if (isNonceReject) {
          if (nonceRetryCount < 1) {
            nonceRetryCount += 1;
            attempt = 0;
            scheduleReconnect(250, '鉴权凭证已刷新，正在重试');
          } else {
            scheduleReconnect(Math.min(MAX_BACKOFF_MS, Math.max(1500, BASE_BACKOFF_MS * Math.pow(2, attempt))), '鉴权重试中');
          }
          return;
        }
        scheduleReconnect(null, reason || `连接已断开 (${ev.code || 1006})`);
      });

      socket.addEventListener('error', () => {
        // close event handles reconnect transition
      });
    } finally {
      connectInFlight = false;
    }
  }

  const probeOrReconnect = ({ forceProbe = false, closeReason = 'resume_probe_timeout' } = {}) => {
    if (disposed) return;
    if (!networkOnline) {
      emitStatus('offline', '网络已断开，等待恢复');
      return;
    }
    if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
      if (connectInFlight) return;
      attempt = 0;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      connect();
      return;
    }
    if (ws.readyState === WebSocket.CONNECTING) {
      if (forceProbe) {
        try {
          ws.close(4000, closeReason);
        } catch {}
      }
      return;
    }
    if (ws.readyState === WebSocket.OPEN && connected) {
      ensureLivenessProbe({ closeReason });
    }
  };

  const onVisibilityOrOnline = () => {
    if (disposed) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    networkOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    probeOrReconnect({ forceProbe: false });
  };

  const handleNetworkChange = ({ online = true, transport = '' } = {}) => {
    if (disposed) return;
    const nextOnline = Boolean(online);
    const nextTransport = String(transport || '').trim();
    const wasOffline = !networkOnline;
    const transportChanged = Boolean(nextTransport && lastTransport && nextTransport !== lastTransport);
    networkOnline = nextOnline;
    if (nextTransport) lastTransport = nextTransport;

    if (!nextOnline) {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (!connected) {
        emitStatus('offline', '网络已断开，等待恢复');
      } else if (ws && ws.readyState === WebSocket.OPEN) {
        ensureLivenessProbe({ closeReason: 'network_lost' });
      }
      return;
    }

    if (wasOffline || transportChanged || !connected) {
      if (wasOffline || transportChanged) {
        networkSwitchGen += 1;
        nonceRetryCount = 0;
      }
      probeOrReconnect({ forceProbe: wasOffline || transportChanged, closeReason: 'network_switch' });
    }
  };

  const handleNativeResume = () => {
    if (disposed) return;
    networkOnline = true;
    probeOrReconnect({ forceProbe: false, closeReason: 'resume_probe_timeout' });
  };

  const onBrowserOffline = () => {
    handleNetworkChange({ online: false });
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('online', onVisibilityOrOnline);
    window.addEventListener('offline', onBrowserOffline);
    window.addEventListener('pageshow', onVisibilityOrOnline);
    window.addEventListener('focus', onVisibilityOrOnline);
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityOrOnline);
  }

  async function watchConversation(cascadeId, opts = {}) {
    const nextId = cascadeId && UUID_RE.test(cascadeId) ? cascadeId : null;
    const prevId = activeWatchId;
    const explicitSelGen = Number.isInteger(opts?.selectionGeneration) ? opts.selectionGeneration : null;
    selectionGeneration =
      explicitSelGen !== null && explicitSelGen > selectionGeneration
        ? explicitSelGen
        : selectionGeneration + 1;
    const selGen = selectionGeneration;
    desiredWatchId = nextId;

    if (prevId && prevId !== nextId && connected) {
      activeWatchId = null;
      request('convo.watch', { cascadeId: prevId, watch: false }).catch(() => {});
    }

    if (!nextId) return null;
    if (!connected) return null;

    const meta = nextHeadSnapshotMeta(nextId, selGen);
    if (typeof opts?.onMeta === 'function') {
      try {
        opts.onMeta(meta);
      } catch {}
    }
    activeWatchId = nextId;
    const snapPromise = request('convo.snapshot', { cascadeId: nextId, limit: INITIAL_SNAPSHOT_LIMIT });
    request('convo.watch', { cascadeId: nextId, watch: true }).catch(() => {});
    const snap = await snapPromise;
    if (!isHeadSnapshotValid(meta, snap, { requireDesiredWatch: true })) {
      return null;
    }
    acceptedHeadSerialByCid.set(nextId, meta.requestSerial);
    return snap;
  }

  function refreshList(includeSubagents = false) {
    return request('convo.list', { includeSubagents: Boolean(includeSubagents) });
  }

  async function fetchSnapshot(cascadeId, opts = {}) {
    if (!cascadeId || !UUID_RE.test(cascadeId)) {
      throw new Error('invalid_cascade_id');
    }
    const isPagination = Number.isInteger(opts?.beforeIdx) && opts.beforeIdx >= 0;
    const params = { cascadeId };
    if (isPagination) {
      params.beforeIdx = opts.beforeIdx;
    }
    if (Number.isInteger(opts?.limit) && opts.limit >= 10 && opts.limit <= 200) {
      params.limit = opts.limit;
    }
    const meta = isPagination
      ? {
          connectionGeneration,
          selectionGeneration,
          requestSerial: null,
          requestedCid: cascadeId,
          isPagination: true,
        }
      : nextHeadSnapshotMeta(cascadeId, selectionGeneration);
    if (typeof opts?.onMeta === 'function') {
      try {
        opts.onMeta(meta);
      } catch {}
    }
    const snap = await request('convo.snapshot', params);
    if (disposed || meta.connectionGeneration !== connectionGeneration) {
      return null;
    }
    if (!isSnapshotCascadeMatching(cascadeId, snap)) {
      return null;
    }
    if (!isPagination && opts?.trackHead) {
      if (meta.selectionGeneration !== selectionGeneration) {
        return null;
      }
      const prevSerial = acceptedHeadSerialByCid.get(cascadeId) || 0;
      if (meta.requestSerial <= prevSerial) {
        return null;
      }
      acceptedHeadSerialByCid.set(cascadeId, meta.requestSerial);
    }
    return snap;
  }

  const sendMessage = (
    cascadeId,
    text = '',
    { idempotencyKey = createIdempotencyKey(), turboWriteConfirmed = false, media = [], sendMode = '', approvedArtifactUri = '' } = {}
  ) =>
    withCid(cascadeId, () => {
      const cleanText = typeof text === 'string' ? text : '';
      const cleanArtifactUri = typeof approvedArtifactUri === 'string' ? approvedArtifactUri.trim() : '';
      const cleanMedia = Array.isArray(media)
        ? media.filter((m) => m && typeof m.dataBase64 === 'string' && typeof m.mimeType === 'string').slice(0, 12).map((m) => ({
            name: String(m.name || 'remote-image.png').slice(0, 128), mimeType: String(m.mimeType), dataBase64: String(m.dataBase64),
          }))
        : [];
      if (!cleanText.trim() && cleanMedia.length === 0 && !cleanArtifactUri) return Promise.reject(new Error('empty_message'));
      const cleanMode = sendMode === 'queue' || sendMode === 'steer' || sendMode === 'auto' ? sendMode : '';
      return request(
        'convo.send',
        addOpt(
          { cascadeId, text: cleanText, idempotencyKey, turboWriteConfirmed: Boolean(turboWriteConfirmed) },
          { media: cleanMedia, sendMode: cleanMode, ...(cleanArtifactUri ? { approvedArtifactUri: cleanArtifactUri } : {}) }
        ),
        cleanMedia.length ? 30_000 : 25_000
      );
    });

  const updateQueuedMessage = (cascadeId, messageId, text = '', { imageEdit, replaceFiles, turboWriteConfirmed = false, idempotencyKey = createIdempotencyKey() } = {}) =>
    withCid(cascadeId, () => {
      const mid = typeof messageId === 'string' ? messageId.trim() : '';
      const cleanText = typeof text === 'string' ? text : '';
      if (!mid) return Promise.reject(new Error('invalid_message_id'));
      if (!cleanText.trim() && !imageEdit) return Promise.reject(new Error('empty_message'));
      return request('convo.queue.update', { cascadeId, messageId: mid, text: cleanText, imageEdit, replaceFiles, turboWriteConfirmed: Boolean(turboWriteConfirmed), idempotencyKey }, 18_000);
    });

  const deleteQueuedMessage = (cascadeId, messageId, { idempotencyKey = createIdempotencyKey() } = {}) =>
    withCid(cascadeId, () => {
      const mid = typeof messageId === 'string' ? messageId.trim() : '';
      if (!mid) return Promise.reject(new Error('invalid_message_id'));
      return request('convo.queue.delete', { cascadeId, messageId: mid, idempotencyKey }, 15_000);
    });

  const reorderQueuedMessages = (cascadeId, messageIds, { idempotencyKey = createIdempotencyKey() } = {}) =>
    withCid(cascadeId, () => {
      const ids = Array.isArray(messageIds) ? messageIds.map((s) => String(s || '').trim()).filter(Boolean) : [];
      if (!ids.length) return Promise.reject(new Error('invalid_message_ids'));
      return request('convo.queue.reorder', { cascadeId, messageIds: ids, idempotencyKey }, 15_000);
    });

  const sendQueuedMessageNow = (cascadeId, messageId, { text = '', turboWriteConfirmed = false, idempotencyKey = createIdempotencyKey() } = {}) =>
    withCid(cascadeId, () => {
      const mid = typeof messageId === 'string' ? messageId.trim() : '';
      if (!mid) return Promise.reject(new Error('invalid_message_id'));
      return request(
        'convo.queue.sendNow',
        addOpt({ cascadeId, messageId: mid, turboWriteConfirmed: Boolean(turboWriteConfirmed), idempotencyKey }, { text: typeof text === 'string' ? text : '' }),
        20_000
      );
    });

  const mergeSendQueuedMessages = (cascadeId, messageIds, { textOverrides = null, turboWriteConfirmed = false, idempotencyKey = createIdempotencyKey() } = {}) =>
    withCid(cascadeId, () => {
      const ids = Array.isArray(messageIds) ? messageIds.map((s) => String(s || '').trim()).filter(Boolean) : [];
      if (!ids.length) return Promise.reject(new Error('invalid_message_ids'));
      const cleanOv = textOverrides && typeof textOverrides === 'object' ? textOverrides : null;
      return request(
        'convo.queue.mergeSend',
        {
          cascadeId,
          messageIds: ids,
          ...(cleanOv && Object.keys(cleanOv).length ? { textOverrides: cleanOv } : {}),
          turboWriteConfirmed: Boolean(turboWriteConfirmed),
          idempotencyKey,
        },
        22_000
      );
    });

  const fetchModels = (cascadeId = '') => { const cid = optCid(cascadeId); return request('models.list', cid ? { cascadeId: cid } : {}, 8_000); };

  const selectModel = ({ cascadeId = '', model, plannerModel = null, customLabel = '', idempotencyKey = createIdempotencyKey() } = {}) => {
    const cid = optCid(cascadeId);
    if (model === undefined || model === null || model === '') return Promise.reject(new Error('invalid_model'));
    return request('models.select', {
      ...addOpt({ model, idempotencyKey }, { cascadeId: cid, customLabel: customLabel ? String(customLabel) : '' }),
      ...(plannerModel !== undefined && plannerModel !== null && plannerModel !== '' ? { plannerModel } : {}),
    }, 12_000);
  };

  const approveWaitingStep = (cascadeId, { stepIndex, waitingStepHash, decision, answers = null, idempotencyKey = createIdempotencyKey() } = {}) =>
    withCid(cascadeId, () => {
      if (!['allow_once', 'deny', 'answer_question', 'cancel_question'].includes(decision)) return Promise.reject(new Error('invalid_decision'));
      return request('convo.approve', {
        cascadeId, stepIndex, waitingStepHash, decision, idempotencyKey,
        ...(decision === 'answer_question' && Array.isArray(answers) ? { answers } : {}),
      }, 22_000);
    });

  const cancelConversation = (cascadeId, { killBackgroundTasks = false, idempotencyKey = createIdempotencyKey() } = {}) =>
    withCid(cascadeId, () => request('convo.cancel', { cascadeId, killBackgroundTasks: Boolean(killBackgroundTasks), idempotencyKey }, 18_000));

  const fetchStudioOverview = (cascadeId = '', { force = false } = {}) => {
    const cid = optCid(cascadeId);
    return request('studio.overview', { ...(cid ? { cascadeId: cid } : {}), ...(force ? { force: true } : {}) }, 10_000);
  };
  const fetchDecisionInbox = ({ projectId = '' } = {}) => { const pid = typeof projectId === 'string' ? projectId.trim() : ''; return request('studio.inbox', pid ? { projectId: pid } : {}, 10_000); };
  const fetchArtifacts = (cascadeId) => withCid(cascadeId, () => request('convo.artifacts', { cascadeId }, 8_000));
  const readArtifact = (cascadeId, fileName) => withCid(cascadeId, () =>
    !fileName || typeof fileName !== 'string' ? Promise.reject(new Error('invalid_artifact_name')) : request('convo.artifactRead', { cascadeId, fileName: fileName.trim() }, 10_000)
  );
  const fetchReceipt = (cascadeId, { projectId = '', lang = 'zh' } = {}) =>
    withCid(cascadeId, () => request('convo.receipt', addOpt({ cascadeId }, { projectId: typeof projectId === 'string' ? projectId.trim() : '', lang }), 12_000));

  const gitScopeReq = (method, timeoutMs, { projectId = '', cascadeId = '', ...extra } = {}) => {
    const pid = typeof projectId === 'string' ? projectId.trim() : '', cid = optCid(cascadeId);
    if (!pid && !cid) return Promise.reject(new Error('project_or_cascade_required'));
    return request(method, addOpt({}, { projectId: pid, cascadeId: cid, ...extra }), timeoutMs);
  };
  const fetchProjectGitStatus = (opts = {}) => gitScopeReq('project.gitStatus', 10_000, opts);
  const fetchProjectGitDiff = ({ filePath = '', commitHash = '', ...rest } = {}) =>
    gitScopeReq('project.gitDiff', 12_000, { ...rest, filePath: filePath ? String(filePath).trim() : '', commitHash: commitHash ? String(commitHash).trim() : '' });

  const fetchResumeState = (cascadeId) => withCid(cascadeId, () => request('convo.resumeState', { cascadeId }, 8_000));
  const resumeConversation = (cascadeId, { expectedLastIdx, turboWriteConfirmed = false, idempotencyKey = createIdempotencyKey() } = {}) =>
    withCid(cascadeId, () =>
      !Number.isInteger(expectedLastIdx) || expectedLastIdx < 0
        ? Promise.reject(new Error('invalid_expected_last_idx'))
        : request('convo.resume', { cascadeId, expectedLastIdx, turboWriteConfirmed: Boolean(turboWriteConfirmed), idempotencyKey }, 25_000)
    );
  const compactConversation = (cascadeId, { idempotencyKey = createIdempotencyKey() } = {}) =>
    withCid(cascadeId, () => request('convo.compact', { cascadeId, idempotencyKey }, 18_000));
  const dismissOpusProposal = (cascadeId, proposalId, { ts, idempotencyKey = createIdempotencyKey() } = {}) =>
    withCid(cascadeId, () =>
      !proposalId || typeof proposalId !== 'string'
        ? Promise.reject(new Error('invalid_proposal_id'))
        : request('opus.dismiss', addOpt({ cascadeId, proposalId, idempotencyKey }, { ts: Number.isFinite(Number(ts)) && Number(ts) > 0 ? Number(ts) : 0 }), 12_000)
    );
  const createConversation = ({ projectId = '', text = '', idempotencyKey = '', turboWriteConfirmed = false } = {}) =>
    !text || !String(text).trim()
      ? Promise.reject(new Error('invalid_text_length'))
      : request('convo.create', addOpt({ text: String(text), idempotencyKey: idempotencyKey || `create-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`, turboWriteConfirmed: Boolean(turboWriteConfirmed) }, { projectId: projectId ? String(projectId) : '' }), 20_000);
  const annotateConversation = (cascadeId, patch, { idempotencyKey = '' } = {}) =>
    withCid(cascadeId, () =>
      !patch || typeof patch !== 'object'
        ? Promise.reject(new Error('invalid_annotation_patch'))
        : request('convo.annotate', { cascadeId, patch, idempotencyKey: idempotencyKey || createIdempotencyKey() }, 10_000)
    );
  const setProjectSidebarState = ({ projectKey = '', projectName = '', collapsed, expandedMore } = {}) => {
    const key = String(projectKey || '').trim();
    const name = String(projectName || '').trim();
    if (!key && !name) return Promise.reject(new Error('invalid_project_key'));
    if (typeof collapsed !== 'boolean' && typeof expandedMore !== 'boolean') {
      return Promise.reject(new Error('invalid_project_state'));
    }
    return request(
      'convo.project.state',
      {
        projectKey: key,
        ...(name ? { projectName: name } : {}),
        ...(typeof collapsed === 'boolean' ? { collapsed } : {}),
        ...(typeof expandedMore === 'boolean' ? { expandedMore } : {}),
      },
      10_000
    );
  };

  function dispose() {
    disposed = true;
    connectionGeneration += 1;
    clearTimers();
    rejectAllPending('disposed');
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', onVisibilityOrOnline);
      window.removeEventListener('offline', onBrowserOffline);
      window.removeEventListener('pageshow', onVisibilityOrOnline);
      window.removeEventListener('focus', onVisibilityOrOnline);
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityOrOnline);
    }
    if (ws) {
      if (activeWatchId && connected) {
        try {
          sendJson({
            type: 'req',
            reqId: `unwatch-${Date.now()}`,
            method: 'convo.watch',
            params: { cascadeId: activeWatchId, watch: false },
          });
        } catch {}
      }
      try {
        ws.close(1000, 'client_dispose');
      } catch {}
      ws = null;
    }
    connected = false;
    emitStatus('disconnected', '');
  }

  const cxReq = (sub, p, ms = 10_000) => request(`codex.${sub}`, p, ms);

  connect();

  return {
    request,
    watchConversation,
    refreshList,
    fetchSnapshot,
    createConversation,
    sendMessage,
    updateQueuedMessage,
    deleteQueuedMessage,
    reorderQueuedMessages,
    sendQueuedMessageNow,
    mergeSendQueuedMessages,
    approveWaitingStep,
    cancelConversation,
    fetchStudioOverview,
    fetchDecisionInbox,
    fetchInboxHistory: (engine, projectId = '', before = null) => request('inbox.history.list', { engine, projectId, before }, 10_000),
    clearInboxHistory: (engine, projectId = '') => request('inbox.history.clear', { engine, projectId, confirm: true }, 10_000),
    fetchArtifacts,
    readArtifact,
    fetchReceipt,
    fetchProjectGitStatus,
    fetchProjectGitDiff,
    fetchResumeState,
    resumeConversation,
    compactConversation,
    annotateConversation,
    setProjectSidebarState,
    dismissOpusProposal,
    fetchModels,
    selectModel,
    listHostDirs: (dirPath = '') => request('fs.listDirs', dirPath ? { dirPath } : {}, 8000),
    createProject: ({ name, folderPath, createSubdir = '', idempotencyKey } = {}) =>
      request('project.create', addOpt({ name, folderPath, idempotencyKey: idempotencyKey || createIdempotencyKey() }, { createSubdir }), 12_000),
    requestDownloadTicket: ({ cascadeId = '', filePath, provider = '', inline = false } = {}) =>
      request('file.downloadTicket', addOpt({ filePath }, { cascadeId, provider, inline: Boolean(inline) }), 8000),
    requestUploadTicket: ({ cascadeId, fileName, mimeType = '', sizeBytes, provider = '' } = {}) =>
      request('file.uploadTicket', addOpt({ cascadeId, fileName, mimeType, sizeBytes }, { provider }), 8000),
    codexStatus: () => cxReq('status', {}, 8000),
    codexEnsureStarted: () => cxReq('ensureStarted', {}, 20_000),
    codexReconnect: () => cxReq('reconnect', {}, 15_000),
    codexRestart: () => cxReq('restart', {}, 20_000),
    codexListProjects: () => cxReq('projects.list', {}, 12_000),
    codexCreateProject: ({ name, folderPath, createSubdir = '', idempotencyKey } = {}) =>
      cxReq('project.create', addOpt({ name, folderPath, idempotencyKey: idempotencyKey || createIdempotencyKey() }, { createSubdir }), 70_000),
    codexSetProjectSidebarState: ({ projectId = '', projectLabel = '', collapsed, expandedMore } = {}) => {
      const id = String(projectId || '').trim();
      const label = String(projectLabel || '').trim();
      if (!id && !label) return Promise.reject(new Error('invalid_project_id'));
      if (typeof collapsed !== 'boolean' && typeof expandedMore !== 'boolean') {
        return Promise.reject(new Error('invalid_project_state'));
      }
      return cxReq(
        'project.state',
        {
          projectId: id,
          ...(label ? { projectLabel: label } : {}),
          ...(typeof collapsed === 'boolean' ? { collapsed } : {}),
          ...(typeof expandedMore === 'boolean' ? { expandedMore } : {}),
        },
        10_000
      );
    },
    codexListHostDirs: (dirPath = '') => cxReq('fs.listDirs', dirPath ? { dirPath } : {}, 8000),
    codexListThreads: ({ projectId = '', archived = false, searchTerm = '', cursor = '', limit = 50 } = {}) =>
      cxReq('threads.list', addOpt({ limit }, { projectId, archived: Boolean(archived), searchTerm, cursor }), 15_000),
    codexCreateThread: ({ projectId = '', cwd = '', text = '', media = [], uploadedFiles = [], model = '', effort = '', collaborationMode = null, permissionMode = '', approvalPolicy = '', sandbox = '', sandboxPolicy = null, idempotencyKey } = {}) =>
      cxReq('thread.create', addOpt({ idempotencyKey: idempotencyKey || createIdempotencyKey() }, { projectId, cwd, text, media: Array.isArray(media) ? media : null, uploadedFiles: Array.isArray(uploadedFiles) ? uploadedFiles : null, model, effort, collaborationMode, permissionMode, approvalPolicy, sandbox, sandboxPolicy }), 25_000),
    codexFetchSnapshot: (threadId, { cursor = '', limit = 15 } = {}) => cxReq('thread.snapshot', addOpt({ threadId, limit }, { cursor }), 20_000),
    codexWatchThread: (threadId) => cxReq('thread.watch', { threadId }, 12_000),
    codexSendMessage: ({ threadId, text = '', media = [], uploadedFiles = [], sendMode = 'auto', collaborationMode = null, model = '', effort = '', permissionMode = '', approvalPolicy = '', sandbox = '', sandboxPolicy = null, expectedTurnId = '', clientUserMessageId = '', forceIgnoreDesktopDraft = false } = {}) =>
      cxReq('thread.send', addOpt({ threadId, text, sendMode, clientUserMessageId: clientUserMessageId || createIdempotencyKey() }, { media: Array.isArray(media) ? media : null, uploadedFiles: Array.isArray(uploadedFiles) ? uploadedFiles : null, collaborationMode, model, effort, permissionMode, approvalPolicy, sandbox, sandboxPolicy, expectedTurnId, forceIgnoreDesktopDraft: Boolean(forceIgnoreDesktopDraft) }), 38_000),
    codexInterruptTurn: (threadId, turnId = '') => cxReq('thread.interrupt', addOpt({ threadId }, { turnId }), 12_000),
    codexQueueList: (threadId) => cxReq('thread.queue.list', { threadId }, 8000),
    codexQueueUpdate: (threadId, queuedSubmissionId, text, { imageEdit, replaceFiles } = {}) =>
      cxReq('thread.queue.update', { threadId, queuedSubmissionId, text, imageEdit, replaceFiles }, 22_000),
    codexQueueDelete: (threadId, queuedSubmissionId) => cxReq('thread.queue.delete', { threadId, queuedSubmissionId }, 10_000),
    codexQueueReorder: (threadId, queuedSubmissionIds) => cxReq('thread.queue.reorder', { threadId, queuedSubmissionIds }, 10_000),
    codexQueueStart: (threadId, queuedSubmissionId = '') => cxReq('thread.queue.start', addOpt({ threadId }, { queuedSubmissionId }), 12_000),
    codexQueueSteer: (threadId, queuedSubmissionId, { expectedTurnId = '', text } = {}) =>
      cxReq('thread.queue.steer', addOpt({ threadId, queuedSubmissionId }, { expectedTurnId, text }), 28_000),
    codexQueueMergeSend: (threadId, queuedSubmissionIds, { textOverrides = null } = {}) =>
      cxReq(
        'thread.queue.mergeSend',
        {
          threadId,
          queuedSubmissionIds: Array.isArray(queuedSubmissionIds) ? queuedSubmissionIds : [],
          ...(textOverrides && typeof textOverrides === 'object' && Object.keys(textOverrides).length ? { textOverrides } : {}),
        },
        60_000
      ),
    codexUpdateSettings: ({ threadId, model, effort, collaborationMode, permissionMode, approvalPolicy, sandboxPolicy } = {}) =>
      cxReq('thread.settings', addOpt({ threadId }, { model, effort, collaborationMode, permissionMode, approvalPolicy, sandboxPolicy }), 10_000),
    codexAnnotateThread: (threadId, patch = {}) => cxReq('thread.annotate', { threadId, ...patch }, 10_000),
    codexForkThread: (threadId) => cxReq('thread.fork', { threadId }, 20_000),
    codexDeleteThread: (threadId) => cxReq('thread.delete', { threadId }, 15_000),
    codexCompactThread: (threadId) => cxReq('thread.compact', { threadId }, 15_000),
    codexFetchModels: () => cxReq('models.list', {}, 12_000),
    codexFetchInbox: (threadId = '') => cxReq('inbox.list', threadId ? { threadId } : {}, 10_000),
    codexRespondInbox: ({ requestId, threadId, itemId, answers, decision, permissions, scope } = {}) =>
      cxReq('inbox.respond', addOpt({ requestId, threadId, itemId }, { answers, decision, permissions, scope }, false), 15_000),
    codexFetchOverview: ({ force = false } = {}) => cxReq('overview', force ? { force: true } : {}, 15_000),
    codexFetchGitStatus: ({ projectId = '', threadId = '' } = {}) => cxReq('gitStatus', addOpt({}, { projectId, threadId }), 10_000),
    codexFetchGitDiff: ({ projectId = '', threadId = '', filePath = '', commitHash = '' } = {}) =>
      cxReq('gitDiff', addOpt({}, { projectId, threadId, filePath, commitHash }), 12_000),
    bindNativeWatcher: (publicKeyJwk) => request('watcher.bind', { publicKeyJwk }),
    handleNetworkChange,
    handleNativeResume,
    getStats: () => ({
      connected,
      lastRttMs,
      lastSeq,
      lastInboundAt,
      attempt,
      networkOnline,
      lastTransport,
      connectionGeneration,
      selectionGeneration,
      snapshotRequestSerial,
      probeInFlight: Boolean(activeProbe && activeProbe.generation === connectionGeneration),
    }),
    reconnectNow: () => {
      if (!disposed) {
        networkOnline = true;
        attempt = 0;
        nonceRetryCount = 0;
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
          try {
            ws.close(4000, 'network_switch');
          } catch {}
          return;
        }
        connect();
      }
    },
    dispose,
  };
}
