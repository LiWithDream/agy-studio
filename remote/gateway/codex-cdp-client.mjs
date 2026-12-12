/**
 * MAGA Remote Gateway — Codex Desktop CDP Discovery, WebSocket Session & Auto-Reconnect Client
 * Zero third-party dependencies (Node >= 22 built-ins: node:child_process, node:http, globalThis.WebSocket).
 */
import { execFile } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { readJsonSafe, writeJsonAtomic } from '../shared/fs-paths.mjs';
import { CODEX_TAP_VERSION, buildCodexTapScript } from './codex-tap-script.mjs';

const DEFAULT_CDP_HOST = '127.0.0.1';
const DEFAULT_HEARTBEAT_MS = 15_000;
const DEFAULT_RECONNECT_BACKOFFS_MS = Object.freeze([2000, 4000, 8000, 15_000]);
const DEFAULT_DISCOVER_TIMEOUT_MS = 4000;
const DEFAULT_PORT_PROBE_TIMEOUT_MS = 600;
const DEFAULT_HTTP_TIMEOUT_MS = 2000;
const DEFAULT_WS_OPEN_TIMEOUT_MS = 3000;
const DEFAULT_CDP_TIMEOUT_MS = 15_000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const portCacheByDir = new Map();

const getCacheKey = (remoteDir) => (remoteDir ? path.resolve(String(remoteDir)) : '__default__');
const getPortCacheFile = (remoteDir) => (remoteDir ? path.join(String(remoteDir), 'codex-cdp-port.json') : '');

function readCachedPortEntry(remoteDir, cachedPort = 0, cachedHost = '') {
  const memPort = Number(cachedPort);
  if (Number.isInteger(memPort) && memPort > 0 && memPort <= 65535) {
    return { host: cachedHost || DEFAULT_CDP_HOST, port: memPort, pid: null };
  }
  const key = getCacheKey(remoteDir);
  const memEntry = portCacheByDir.get(key);
  if (memEntry && Number.isInteger(memEntry.port) && memEntry.port > 0 && memEntry.port <= 65535) {
    return memEntry;
  }
  const cacheFile = getPortCacheFile(remoteDir);
  if (!cacheFile) return null;
  const saved = readJsonSafe(cacheFile, null);
  const diskPort = Number(saved?.port);
  const diskHost = String(saved?.host || DEFAULT_CDP_HOST).trim() || DEFAULT_CDP_HOST;
  if (!Number.isInteger(diskPort) || diskPort <= 0 || diskPort > 65535 || !isLoopbackHost(diskHost)) {
    return null;
  }
  const entry = { host: diskHost, port: diskPort, pid: Number(saved?.pid) || null };
  portCacheByDir.set(key, entry);
  return entry;
}

function saveCachedPortEntry(remoteDir, entry) {
  const port = Number(entry?.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return;
  const host = String(entry?.host || DEFAULT_CDP_HOST).trim() || DEFAULT_CDP_HOST;
  if (!isLoopbackHost(host)) return;
  const record = { host, port, pid: Number(entry?.pid) || null, updatedAt: Date.now() };
  portCacheByDir.set(getCacheKey(remoteDir), record);
  const cacheFile = getPortCacheFile(remoteDir);
  if (cacheFile) {
    try { writeJsonAtomic(cacheFile, record, { mode: 0o600, dirMode: 0o700 }); } catch {}
  }
}

function clearCachedPortEntry(remoteDir) {
  portCacheByDir.delete(getCacheKey(remoteDir));
  const cacheFile = getPortCacheFile(remoteDir);
  if (cacheFile) {
    try { writeJsonAtomic(cacheFile, { port: 0, updatedAt: Date.now() }, { mode: 0o600, dirMode: 0o700 }); } catch {}
  }
}

async function probeCachedCdpVersion(host, port, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_PORT_PROBE_TIMEOUT_MS) {
  if (typeof fetchImpl !== 'function' || !isLoopbackHost(host)) return null;
  try {
    const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined;
    const res = await fetchImpl(`http://${formatUrlHost(host)}:${port}/json/version`, signal ? { signal } : undefined);
    if (!res || !res.ok) return null;
    const info = await res.json();
    if (!info || typeof info.Browser !== 'string' || !info.Browser.trim()) return null;
    return info;
  } catch {
    return null;
  }
}

function isLoopbackHost(host) {
  return LOOPBACK_HOSTS.has(String(host || '').trim().toLowerCase());
}

function formatUrlHost(host) {
  const clean = String(host || DEFAULT_CDP_HOST).trim().replace(/^\[|\]$/g, '');
  return clean.includes(':') ? `[${clean}]` : clean;
}

function assertLoopbackUrl(rawUrl, allowedProtocols) {
  let u;
  try {
    u = new URL(String(rawUrl || ''));
  } catch {
    throw Object.assign(new Error('invalid_cdp_url'), { code: 'invalid_cdp_url' });
  }
  if (!allowedProtocols.includes(u.protocol) || !isLoopbackHost(u.hostname)) {
    throw Object.assign(new Error(`refusing_non_loopback_cdp:${u.hostname}`), { code: 'refusing_non_loopback_cdp' });
  }
  return u;
}

function parseWin32ProcessList(stdout) {
  const raw = String(stdout || '').trim();
  if (!raw) return [];
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const matches = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const exe = String(row.ExecutablePath || '');
    const cmd = String(row.CommandLine || '');
    if (!/openai\.codex/i.test(exe)) continue;
    const portMatch = /--remote-debugging-port=(\d+)/i.exec(cmd);
    if (!portMatch) continue;
    const port = Number(portMatch[1]);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) continue;
    const addrMatch = /--remote-debugging-address=([^\s"']+)/i.exec(cmd);
    const addr = addrMatch && isLoopbackHost(addrMatch[1]) ? addrMatch[1] : '';
    matches.push({
      pid: Number(row.ProcessId) || null,
      port,
      host: addr,
      isMainProcess: !/--type=/i.test(cmd),
    });
  }
  matches.sort((a, b) => Number(b.isMainProcess) - Number(a.isMainProcess));
  return matches;
}

export async function discoverCodexCdpPort({
  cdpHost = DEFAULT_CDP_HOST,
  cdpPort = 0,
  cdpUrl = '',
  env = process.env,
  platform = process.platform,
  execFileImpl = execFile,
  remoteDir = '',
  cachedPort = 0,
  cachedHost = '',
  fetchImpl = globalThis.fetch,
  bypassCache = false,
} = {}) {
  const cleanHost = String(cdpHost || DEFAULT_CDP_HOST).trim() || DEFAULT_CDP_HOST;
  if (!isLoopbackHost(cleanHost)) {
    throw Object.assign(new Error(`refusing_non_loopback_cdp:${cleanHost}`), { code: 'refusing_non_loopback_cdp' });
  }

  if (cdpUrl) {
    const parsed = assertLoopbackUrl(cdpUrl, ['http:', 'https:', 'ws:', 'wss:']);
    const port = Number(parsed.port);
    if (Number.isInteger(port) && port > 0 && port <= 65535) {
      return { host: parsed.hostname, port, pid: null, source: 'url' };
    }
  }

  const explicitPort = Number(cdpPort);
  if (Number.isInteger(explicitPort) && explicitPort > 0 && explicitPort <= 65535) {
    return { host: cleanHost, port: explicitPort, pid: null, source: 'config' };
  }

  const envPort = Number(env?.AGY_CODEX_CDP_PORT);
  if (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535) {
    return { host: cleanHost, port: envPort, pid: null, source: 'env' };
  }

  if (!bypassCache) {
    const cached = readCachedPortEntry(remoteDir, cachedPort, cachedHost);
    if (cached && isLoopbackHost(cached.host)) {
      const versionInfo = await probeCachedCdpVersion(cached.host, cached.port, fetchImpl, DEFAULT_PORT_PROBE_TIMEOUT_MS);
      if (versionInfo) {
        saveCachedPortEntry(remoteDir, cached);
        return { host: cached.host, port: cached.port, pid: cached.pid || null, source: 'cache', versionInfo };
      }
      clearCachedPortEntry(remoteDir);
    }
  }

  if (platform !== 'win32') return null;

  const psCmd =
    "Get-CimInstance Win32_Process -Filter \"Name='ChatGPT.exe'\" | Select-Object ProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress";
  const stdout = await new Promise((resolve) => {
    try {
      execFileImpl(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', psCmd],
        { windowsHide: true, timeout: DEFAULT_DISCOVER_TIMEOUT_MS, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 },
        (err, out) => resolve(err ? '' : String(out || ''))
      );
    } catch {
      resolve('');
    }
  });
  const candidates = parseWin32ProcessList(stdout);
  if (candidates.length === 0) return null;
  const best = candidates[0];
  const result = {
    host: best.host || cleanHost,
    port: best.port,
    pid: best.pid,
    source: 'process',
  };
  saveCachedPortEntry(remoteDir, result);
  return result;
}

function defaultHttpGetJson(rawUrl, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS) {
  const u = assertLoopbackUrl(rawUrl, ['http:']);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: `${u.pathname}${u.search}`,
        method: 'GET',
        headers: { Accept: 'application/json' },
      },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total <= 2 * 1024 * 1024) chunks.push(chunk);
        });
        res.once('end', () => {
          if (res.statusCode !== 200) {
            reject(new Error(`cdp_http_${res.statusCode || 'error'}`));
            return;
          }
          try {
            resolve(JSON.parse(Buffer.concat(chunks, total).toString('utf8')));
          } catch {
            reject(new Error('cdp_invalid_json'));
          }
        });
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('cdp_http_timeout'));
    });
    req.once('error', reject);
    req.end();
  });
}

function defaultWsFactory(wsUrl) {
  assertLoopbackUrl(wsUrl, ['ws:', 'wss:']);
  return new globalThis.WebSocket(wsUrl);
}

function attachWsEvents(ws, { onOpen, onMessage, onClose, onError }) {
  const handleMsg = (ev) => {
    const raw = ev && typeof ev === 'object' && 'data' in ev ? ev.data : ev;
    const str = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw ?? '');
    onMessage(str);
  };
  if (typeof ws.addEventListener === 'function') {
    ws.addEventListener('open', onOpen);
    ws.addEventListener('message', handleMsg);
    ws.addEventListener('close', onClose);
    ws.addEventListener('error', onError);
    return () => {
      try {
        ws.removeEventListener('open', onOpen);
        ws.removeEventListener('message', handleMsg);
        ws.removeEventListener('close', onClose);
        ws.removeEventListener('error', onError);
      } catch {}
    };
  }
  ws.on?.('open', onOpen);
  ws.on?.('message', handleMsg);
  ws.on?.('close', onClose);
  ws.on?.('error', onError);
  return () => {
    try {
      ws.off?.('open', onOpen);
      ws.off?.('message', handleMsg);
      ws.off?.('close', onClose);
      ws.off?.('error', onError);
    } catch {}
  };
}

async function openRawCdpSocket(wsUrl, wsFactory, timeoutMs = DEFAULT_WS_OPEN_TIMEOUT_MS) {
  assertLoopbackUrl(wsUrl, ['ws:', 'wss:']);
  const ws = wsFactory(wsUrl);
  await new Promise((resolve, reject) => {
    if (ws.readyState === 1) {
      resolve();
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      try { ws.close(); } catch {}
      reject(new Error('cdp_ws_open_timeout'));
    }, timeoutMs);
    timer.unref?.();
    const onOpen = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve();
    };
    const onErr = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      reject(new Error('cdp_ws_connect_failed'));
    };
    const cleanup = attachWsEvents(ws, {
      onOpen,
      onMessage: () => {},
      onClose: onErr,
      onError: onErr,
    });
  });
  return ws;
}

async function evalOneShotProbe(wsUrl, wsFactory) {
  let ws = null;
  try {
    ws = await openRawCdpSocket(wsUrl, wsFactory, 1800);
    const expr = `(() => ({
      hasBridge: Boolean(window.electronBridge && typeof window.electronBridge.sendMessageFromView === 'function'),
      hasSidebar: Boolean(document.querySelector('[data-app-action-sidebar-scroll]')),
      hasComposer: Boolean(document.querySelector('[data-codex-composer]')),
      focused: Boolean(document.hasFocus && document.hasFocus()),
      visible: document.visibilityState === 'visible'
    }))()`;
    return await new Promise((resolve) => {
      const timer = setTimeout(() => {
        cleanup();
        resolve(null);
      }, 1500);
      timer.unref?.();
      const cleanup = attachWsEvents(ws, {
        onOpen: () => {},
        onMessage: (raw) => {
          try {
            const msg = JSON.parse(raw);
            if (msg.id === 1) {
              clearTimeout(timer);
              cleanup();
              resolve(msg.result?.result?.value || null);
            }
          } catch {}
        },
        onClose: () => { clearTimeout(timer); cleanup(); resolve(null); },
        onError: () => { clearTimeout(timer); cleanup(); resolve(null); },
      });
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true } }));
    });
  } catch {
    return null;
  } finally {
    try { ws?.close(); } catch {}
  }
}

export function createCodexCdpClient({
  config = {},
  remoteDir = '',
  audit = null,
  onNotification = null,
  onServerRequest = null,
  onAutoResolutionChanged = null,
  onTapEvent = null,
  onStateChange = null,
  cdpDiscoverer = null,
  httpGetJson = defaultHttpGetJson,
  fetchImpl = globalThis.fetch,
  wsFactory = defaultWsFactory,
  execFileImpl = execFile,
  env = process.env,
  platform = process.platform,
  now = Date.now,
} = {}) {
  const cfg = config && typeof config === 'object' && config.codex && typeof config.codex === 'object'
    ? config.codex
    : (config && typeof config === 'object' ? config : {});
  const cdpHost = String(cfg.cdpHost || DEFAULT_CDP_HOST).trim() || DEFAULT_CDP_HOST;
  if (!isLoopbackHost(cdpHost)) {
    throw Object.assign(new Error(`refusing_non_loopback_cdp:${cdpHost}`), { code: 'refusing_non_loopback_cdp' });
  }
  const configuredPort = Number(cfg.cdpPort || 0);
  const configuredUrl = String(cfg.cdpUrl || '').trim();
  const heartbeatMs = Number(cfg.heartbeatMs) > 0 ? Number(cfg.heartbeatMs) : DEFAULT_HEARTBEAT_MS;
  const backoffs = Array.isArray(cfg.reconnectBackoffsMs) && cfg.reconnectBackoffsMs.length > 0
    ? cfg.reconnectBackoffsMs.map((n) => Math.max(20, Number(n) || 2000))
    : DEFAULT_RECONNECT_BACKOFFS_MS;
  const autoReconnect = cfg.autoReconnect !== false;
  const reconnectOnColdMiss = cfg.reconnectOnColdMiss === true || cfg.autoStart === true;

  let state = 'offline';
  let hasEverConnected = false;
  let closed = false;
  let ws = null;
  let wsCleanup = null;
  let connectPromise = null;
  let reinstallTapPromise = null;
  const tapOwnerId = `cdp-${now()}-${Math.random().toString(36).slice(2, 10)}`;
  let heartbeatTimer = null;
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let reconnectCount = 0;
  let nextCdpId = 1;
  let lastKnownPort = 0;
  let lastKnownHost = cdpHost;
  let activeCdpPort = 0;
  let activeTargetId = '';
  let windowTitle = '';
  let browserVersion = '';
  let lastError = null;
  let connectedAtMs = 0;
  let activeDesktopThreadId = '';
  const pendingCdp = new Map();

  function getStatus() {
    const attached = state === 'ready' && Boolean(ws && ws.readyState === 1);
    return {
      state: closed ? 'offline' : state,
      connected: attached,
      hostAttached: attached,
      cdpHost,
      cdpPort: activeCdpPort,
      targetId: activeTargetId,
      windowTitle,
      browserVersion,
      activeDesktopThreadId,
      lastError,
      reconnectCount,
      connectedAtMs,
      tapVersion: CODEX_TAP_VERSION,
    };
  }

  function emitState(extra = {}) {
    try {
      onStateChange?.({ ...getStatus(), ...extra });
    } catch {}
  }

  function clearTimers() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function rejectPendingCdp(err) {
    for (const [id, entry] of pendingCdp) {
      clearTimeout(entry.timer);
      entry.reject(err);
      pendingCdp.delete(id);
    }
  }

  function detachSocketOnly() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (wsCleanup) {
      wsCleanup();
      wsCleanup = null;
    }
    const curWs = ws;
    ws = null;
    if (curWs) {
      try { curWs.close(); } catch {}
    }
  }

  function scheduleReconnect() {
    if (closed || !autoReconnect || reconnectTimer) return;
    if (!hasEverConnected && !reconnectOnColdMiss) return;
    const idx = Math.min(reconnectAttempt, backoffs.length - 1);
    const delay = backoffs[idx];
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (closed || state === 'ready') return;
      reconnectCount += 1;
      ensureConnected().catch(() => {});
    }, delay);
    reconnectTimer.unref?.();
  }

  function handleTransportDrop(reason) {
    if (state === 'offline' && !ws) return;
    detachSocketOnly();
    activeTargetId = '';
    activeDesktopThreadId = '';
    if (reason) lastError = reason;
    state = 'offline';
    rejectPendingCdp(Object.assign(new Error('codex_desktop_offline'), { code: 'codex_desktop_offline' }));
    audit?.append?.('codex_cdp_offline', { reason: reason || 'disconnected', cdpPort: activeCdpPort });
    emitState({ reason: reason || 'disconnected' });
    scheduleReconnect();
  }

  function extractActiveDesktopThreadId(ui) {
    if (!ui || typeof ui !== 'object') return '';
    if (typeof ui.activeThreadId === 'string') return ui.activeThreadId.trim();
    if (ui.selectedSidebar?.isClientDraft) return '';
    const rawSel = String(ui.selectedSidebar?.threadId || ui.selectedSidebar?.rawThreadId || '').trim();
    if (rawSel && !rawSel.includes(':client-new-thread:')) {
      const colon = rawSel.indexOf(':');
      const clean = colon >= 0 ? rawSel.slice(colon + 1).trim() : rawSel;
      if (clean) return clean;
    }
    return String(ui.visibleResponseThreadId || '').trim();
  }

  function handleIncomingCdpMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.id !== undefined && msg.id !== null) {
      const entry = pendingCdp.get(msg.id);
      if (!entry) return;
      pendingCdp.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(Object.assign(new Error(msg.error.message || 'cdp_command_error'), { code: 'cdp_command_error', rpcCode: msg.error.code }));
      } else {
        entry.resolve(msg.result ?? {});
      }
      return;
    }

    if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agyCodexTapEvent') {
      let evt;
      try {
        evt = JSON.parse(String(msg.params.payload || '{}'));
      } catch {
        return;
      }
      if (!evt || typeof evt !== 'object') return;
      if (evt.type === 'desktop-active-thread-changed') {
        const nextActive = String(evt.activeThreadId ?? evt.visibleResponseThreadId ?? '').trim();
        if (nextActive !== activeDesktopThreadId) {
          activeDesktopThreadId = nextActive;
          emitState();
        }
        return;
      }
      try { onTapEvent?.(evt); } catch {}
      if (evt.type === 'mcp-notification') {
        try { onNotification?.({ method: evt.method, params: evt.params || {} }); } catch {}
      } else if (evt.type === 'mcp-request') {
        const req = evt.request || evt;
        try {
          onServerRequest?.({
            id: req.id,
            method: req.method,
            params: req.params || {},
            threadTitle: String(evt.threadTitle || ''),
            raw: req,
          });
        } catch {}
      } else if (evt.type === 'request-user-input-auto-resolution-changed') {
        try { onAutoResolutionChanged?.(evt); } catch {}
      }
      return;
    }

    if (msg.method === 'Inspector.targetCrashed' || msg.method === 'Inspector.detached') {
      handleTransportDrop(msg.method);
    }
  }

  function sendCdp(method, params = {}, timeoutMs = DEFAULT_CDP_TIMEOUT_MS, socket = ws) {
    if (!socket || socket.readyState !== 1) {
      return Promise.reject(Object.assign(new Error('codex_desktop_offline'), { code: 'codex_desktop_offline' }));
    }
    const id = nextCdpId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingCdp.delete(id);
        reject(Object.assign(new Error(`cdp_timeout:${method}`), { code: 'cdp_timeout' }));
      }, timeoutMs);
      timer.unref?.();
      pendingCdp.set(id, { resolve, reject, timer });
      try {
        socket.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        pendingCdp.delete(id);
        reject(err);
      }
    });
  }

  async function evaluateExpression(expression, { awaitPromise = false, timeoutMs = DEFAULT_CDP_TIMEOUT_MS } = {}) {
    if (state !== 'ready' || !ws || ws.readyState !== 1) {
      throw Object.assign(new Error('codex_desktop_offline'), { code: 'codex_desktop_offline' });
    }
    const res = await sendCdp('Runtime.evaluate', { expression, awaitPromise, returnByValue: true }, timeoutMs);
    if (res?.exceptionDetails) {
      const desc = res.exceptionDetails?.exception?.description || res.exceptionDetails?.text || 'cdp_eval_exception';
      throw Object.assign(new Error(desc), { code: 'cdp_eval_exception' });
    }
    return res?.result?.value;
  }

  async function pickTarget(baseHttpUrl, targets) {
    const pages = (Array.isArray(targets) ? targets : []).filter(
      (t) =>
        t &&
        t.type === 'page' &&
        typeof t.url === 'string' &&
        t.url.startsWith('app://') &&
        typeof t.webSocketDebuggerUrl === 'string' &&
        t.webSocketDebuggerUrl
    );
    if (pages.length === 0) return null;
    if (pages.length === 1) return pages[0];

    const probed = await Promise.all(
      pages.map(async (target) => {
        const info = await evalOneShotProbe(target.webSocketDebuggerUrl, wsFactory);
        const score = info
          ? (info.hasBridge ? 100 : 0) + (info.hasSidebar ? 20 : 0) + (info.hasComposer ? 20 : 0) + (info.focused ? 10 : 0) + (info.visible ? 5 : 0)
          : -1;
        return { target, info, score };
      })
    );
    probed.sort((a, b) => b.score - a.score);
    return probed[0]?.target || pages[0];
  }

  const isTapGoneErr = (err) => {
    const code = String(err?.code || '');
    const msg = String(err?.message || '');
    return code === 'tap_disposed' || code === 'codex_tap_missing' || /tap_disposed|codex_tap_missing/i.test(msg);
  };

  async function reinstallTap() {
    if (closed || state !== 'ready' || !ws || ws.readyState !== 1) {
      throw Object.assign(new Error('codex_desktop_offline'), { code: 'codex_desktop_offline' });
    }
    if (reinstallTapPromise) return reinstallTapPromise;
    const sock = ws;
    reinstallTapPromise = (async () => {
      await sendCdp('Runtime.addBinding', { name: '__agyCodexTapEvent' }, 4000, sock);
      const initEval = await sendCdp('Runtime.evaluate', { expression: buildCodexTapScript({ ownerId: tapOwnerId }), returnByValue: true }, 5000, sock);
      const initVal = initEval?.result?.value;
      if (!initVal?.hasBridge) {
        throw Object.assign(new Error('electron_bridge_unavailable'), { code: 'electron_bridge_unavailable' });
      }
      audit?.append?.('codex_tap_reinstalled', { cdpPort: activeCdpPort, targetId: activeTargetId });
      return initVal;
    })().finally(() => {
      reinstallTapPromise = null;
    });
    return reinstallTapPromise;
  }

  function startHeartbeat() {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(async () => {
      if (closed || state !== 'ready' || !ws || ws.readyState !== 1) return;
      try {
        const res = await sendCdp(
          'Runtime.evaluate',
          {
            expression: `window.__agyCodexTap && !window.__agyCodexTap.disposed && (!window.__agyCodexTap.ownerId || window.__agyCodexTap.ownerId === ${JSON.stringify(tapOwnerId)}) ? window.__agyCodexTap.inspectDesktopUi() : null`,
            returnByValue: true,
          },
          Math.min(4000, heartbeatMs)
        );
        const val = res?.result?.value;
        if (!val) {
          await reinstallTap();
          return;
        }
        const nextActive = extractActiveDesktopThreadId(val);
        if (nextActive !== activeDesktopThreadId) {
          activeDesktopThreadId = nextActive;
          emitState();
        }
      } catch {
        handleTransportDrop('cdp_heartbeat_failed');
      }
    }, heartbeatMs);
    heartbeatTimer.unref?.();
  }

  async function attachDiscoveredEndpoint(discovered) {
    const host = String(discovered.host || cdpHost).trim() || DEFAULT_CDP_HOST;
    if (!isLoopbackHost(host)) {
      throw Object.assign(new Error(`refusing_non_loopback_cdp:${host}`), { code: 'refusing_non_loopback_cdp' });
    }
    const port = Number(discovered.port);
    const baseHttpUrl = `http://${formatUrlHost(host)}:${port}`;

    const [versionInfo, targetList] = await Promise.all([
      discovered.versionInfo ? Promise.resolve(discovered.versionInfo) : httpGetJson(`${baseHttpUrl}/json/version`, DEFAULT_HTTP_TIMEOUT_MS),
      httpGetJson(`${baseHttpUrl}/json/list`, DEFAULT_HTTP_TIMEOUT_MS),
    ]);
    const target = await pickTarget(baseHttpUrl, targetList);
    if (!target) {
      throw Object.assign(new Error('codex_page_target_not_found'), { code: 'codex_page_target_not_found' });
    }

    const sock = await openRawCdpSocket(target.webSocketDebuggerUrl, wsFactory, DEFAULT_WS_OPEN_TIMEOUT_MS);
    if (closed) {
      try { sock.close(); } catch {}
      return getStatus();
    }
    ws = sock;
    wsCleanup = attachWsEvents(sock, {
      onOpen: () => {},
      onMessage: handleIncomingCdpMessage,
      onClose: () => {
        if (ws === sock) handleTransportDrop('cdp_ws_closed');
      },
      onError: () => {
        if (ws === sock) handleTransportDrop('cdp_ws_error');
      },
    });

    await sendCdp('Runtime.enable', {}, 4000, sock);
    await sendCdp('Runtime.addBinding', { name: '__agyCodexTapEvent' }, 4000, sock);
    const initEval = await sendCdp('Runtime.evaluate', { expression: buildCodexTapScript({ ownerId: tapOwnerId }), returnByValue: true }, 5000, sock);
    const initVal = initEval?.result?.value;
    if (!initVal?.hasBridge) {
      throw Object.assign(new Error('electron_bridge_unavailable'), { code: 'electron_bridge_unavailable' });
    }

    lastKnownPort = port;
    lastKnownHost = host;
    saveCachedPortEntry(remoteDir, { host, port, pid: discovered.pid || null });
    activeCdpPort = port;
    activeTargetId = String(target.id || '');
    windowTitle = String(target.title || 'Codex');
    browserVersion = String(versionInfo?.Browser || '');
    activeDesktopThreadId = extractActiveDesktopThreadId(initVal?.ui);
    lastError = null;
    reconnectAttempt = 0;
    hasEverConnected = true;
    connectedAtMs = now();
    state = 'ready';
    startHeartbeat();
    audit?.append?.('codex_cdp_attached', { cdpPort: activeCdpPort, targetId: activeTargetId, browserVersion });
    emitState({ ...(Array.isArray(initVal?.ui?.sidebarProjects) ? { sidebarProjects: initVal.ui.sidebarProjects } : {}) });
    return getStatus();
  }

  async function connectOnce() {
    if (closed) return getStatus();
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    state = 'connecting';
    emitState();

    const discoverArgs = { cdpHost, cdpPort: configuredPort, cdpUrl: configuredUrl, env, platform, execFileImpl, remoteDir, cachedPort: lastKnownPort, cachedHost: lastKnownHost, fetchImpl };
    try {
      let discovered = cdpDiscoverer
        ? await cdpDiscoverer({ cdpHost, cdpPort: configuredPort, cdpUrl: configuredUrl })
        : await discoverCodexCdpPort(discoverArgs);

      if (!discovered || !Number.isInteger(Number(discovered.port)) || Number(discovered.port) <= 0) {
        state = 'offline';
        activeCdpPort = 0;
        activeTargetId = '';
        lastError = 'codex_desktop_not_found';
        emitState();
        scheduleReconnect();
        return getStatus();
      }

      try {
        return await attachDiscoveredEndpoint(discovered);
      } catch (err) {
        if (!cdpDiscoverer && discovered.source === 'cache') {
          detachSocketOnly();
          lastKnownPort = 0;
          clearCachedPortEntry(remoteDir);
          discovered = await discoverCodexCdpPort({ ...discoverArgs, cachedPort: 0, bypassCache: true });
          if (discovered && Number.isInteger(Number(discovered.port)) && Number(discovered.port) > 0) {
            return await attachDiscoveredEndpoint(discovered);
          }
          state = 'offline';
          activeCdpPort = 0;
          activeTargetId = '';
          lastError = 'codex_desktop_not_found';
          emitState();
          scheduleReconnect();
          return getStatus();
        }
        throw err;
      }
    } catch (err) {
      detachSocketOnly();
      activeTargetId = '';
      activeDesktopThreadId = '';
      lastError = err?.message || 'codex_cdp_connect_failed';
      state = 'offline';
      emitState();
      scheduleReconnect();
      return getStatus();
    }
  }

  async function ensureConnected() {
    if (closed) return getStatus();
    if (state === 'ready' && ws && ws.readyState === 1) return getStatus();
    if (connectPromise) return connectPromise;
    connectPromise = connectOnce().finally(() => {
      connectPromise = null;
    });
    return connectPromise;
  }

  async function reconnect() {
    if (closed) return getStatus();
    clearTimers();
    reconnectAttempt = 0;
    detachSocketOnly();
    rejectPendingCdp(Object.assign(new Error('codex_desktop_offline'), { code: 'codex_desktop_offline' }));
    state = 'offline';
    return ensureConnected();
  }

  async function rpc(method, params = {}, { timeoutMs = 12_000 } = {}) {
    if (state !== 'ready' || !ws || ws.readyState !== 1) {
      throw Object.assign(new Error('codex_desktop_offline'), { code: 'codex_desktop_offline' });
    }
    const ms = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 12_000;
    const execOnce = async () => {
      const expr = `(async () => {
        try {
          if (!window.__agyCodexTap || window.__agyCodexTap.disposed) throw Object.assign(new Error('codex_tap_missing'), { code: 'codex_tap_missing' });
          const result = await window.__agyCodexTap.rpc(${JSON.stringify(method)}, ${JSON.stringify(params ?? {})}, ${ms});
          return { ok: true, result };
        } catch (e) {
          return { ok: false, error: { message: e?.message || String(e), code: e?.code || 'codex_rpc_error', rpcCode: e?.rpcCode, data: e?.data } };
        }
      })()`;
      const envRes = await evaluateExpression(expr, { awaitPromise: true, timeoutMs: ms + 2500 });
      if (!envRes || typeof envRes !== 'object') {
        throw Object.assign(new Error('codex_cdp_invalid_rpc_envelope'), { code: 'codex_rpc_error' });
      }
      if (!envRes.ok) {
        const e = envRes.error || {};
        const err = new Error(e.message || 'codex_rpc_error');
        err.code = e.rpcCode === -32601 ? 'codex_method_not_found' : (e.code || 'codex_rpc_error');
        if (e.rpcCode !== undefined) err.rpcCode = e.rpcCode;
        if (e.rpcCode === -32601) err.isMethodNotFound = true;
        if (e.data !== undefined) err.data = e.data;
        throw err;
      }
      return envRes.result ?? {};
    };
    try {
      return await execOnce();
    } catch (err) {
      if (!isTapGoneErr(err)) throw err;
      await reinstallTap();
      return execOnce();
    }
  }

  async function respondServerRequest(payload = {}) {
    if (state !== 'ready' || !ws || ws.readyState !== 1) {
      throw Object.assign(new Error('codex_desktop_offline'), { code: 'codex_desktop_offline' });
    }
    const execOnce = () => {
      const expr = `(async () => {
        if (!window.__agyCodexTap || window.__agyCodexTap.disposed) throw Object.assign(new Error('codex_tap_missing'), { code: 'codex_tap_missing' });
        return await window.__agyCodexTap.respondServerRequest(${JSON.stringify(payload)});
      })()`;
      return evaluateExpression(expr, { awaitPromise: true, timeoutMs: 8000 });
    };
    try {
      return await execOnce();
    } catch (err) {
      if (!isTapGoneErr(err)) throw err;
      await reinstallTap();
      return execOnce();
    }
  }

  async function syncPersistedAtom(key, value) {
    if (state !== 'ready' || !ws || ws.readyState !== 1) {
      throw Object.assign(new Error('codex_desktop_offline'), { code: 'codex_desktop_offline' });
    }
    const execOnce = () => {
      const expr = `(() => {
        if (!window.__agyCodexTap || window.__agyCodexTap.disposed) throw Object.assign(new Error('codex_tap_missing'), { code: 'codex_tap_missing' });
        return window.__agyCodexTap.syncPersistedAtom(${JSON.stringify(key)}, ${JSON.stringify(value)});
      })()`;
      return evaluateExpression(expr, { awaitPromise: true, timeoutMs: 4000 });
    };
    try {
      return await execOnce();
    } catch (err) {
      if (!isTapGoneErr(err)) throw err;
      await reinstallTap();
      return execOnce();
    }
  }

  async function notifyPinnedThreadsUpdated() {
    if (state !== 'ready' || !ws || ws.readyState !== 1) return { ok: false, error: 'codex_desktop_offline' };
    try {
      const expr = `(() => {
        if (window.__agyCodexTap && typeof window.__agyCodexTap.notifyPinnedThreadsUpdated === 'function') {
          return window.__agyCodexTap.notifyPinnedThreadsUpdated();
        }
        window.dispatchEvent(new MessageEvent('message', {
          data: { type: 'pinned-threads-updated' },
          origin: window.location.origin,
          source: window,
        }));
        return { ok: true };
      })()`;
      return (await evaluateExpression(expr, { timeoutMs: 2500 })) || { ok: false };
    } catch {
      return { ok: false };
    }
  }

  async function openThreadInDesktop(threadId) {
    if (state !== 'ready' || !ws || ws.readyState !== 1) return { ok: false, error: 'codex_desktop_offline' };
    try {
      const expr = `(() => window.__agyCodexTap ? window.__agyCodexTap.openThreadInDesktop(${JSON.stringify(threadId)}) : { ok: false })()`;
      return (await evaluateExpression(expr, { timeoutMs: 2500 })) || { ok: false };
    } catch {
      return { ok: false };
    }
  }

  async function watchManagerThread(threadId) {
    if (state !== 'ready' || !ws || ws.readyState !== 1) return { ok: false, error: 'codex_desktop_offline' };
    try {
      const expr = `(() => window.__agyCodexTap?.watchManagerThread ? window.__agyCodexTap.watchManagerThread(${JSON.stringify(threadId)}) : { ok: false })()`;
      return (await evaluateExpression(expr, { timeoutMs: 2500 })) || { ok: false };
    } catch {
      return { ok: false };
    }
  }

  async function setSidebarProjectState(payload = {}) {
    if (state !== 'ready' || !ws || ws.readyState !== 1) return { ok: false, error: 'codex_desktop_offline' };
    try {
      const expr = `(() => window.__agyCodexTap ? window.__agyCodexTap.setSidebarProjectState(${JSON.stringify(payload)}) : { ok: false, error: 'codex_tap_missing' })()`;
      return (await evaluateExpression(expr, { timeoutMs: 3000 })) || { ok: false };
    } catch (err) {
      return { ok: false, error: err?.code || err?.message || 'set_sidebar_project_state_failed' };
    }
  }

  async function createLocalProject({ name = '', sources = [], timeoutMs = 60_000 } = {}) {
    if (state !== 'ready' || !ws || ws.readyState !== 1) {
      throw Object.assign(new Error('codex_desktop_offline'), { code: 'codex_desktop_offline' });
    }
    const ms = Math.max(5000, Math.min(90_000, Number(timeoutMs) || 60_000));
    const expr = `(async () => {
      try {
        if (!window.__agyCodexTap) return { ok: false, error: 'codex_tap_missing' };
        if (typeof window.__agyCodexTap.createLocalProject !== 'function') return { ok: false, unsupported: true };
        return await window.__agyCodexTap.createLocalProject(${JSON.stringify({ name, sources, timeoutMs: ms })});
      } catch (e) {
        return { ok: false, error: e?.code || e?.message || 'create_local_project_failed' };
      }
    })()`;
    return (await evaluateExpression(expr, { awaitPromise: true, timeoutMs: ms + 3000 })) || { ok: false, error: 'create_local_project_failed' };
  }

  async function inspectDesktopUi({ includeSidebar = true, timeoutMs = 2500 } = {}) {
    if (state !== 'ready' || !ws || ws.readyState !== 1) return null;
    try {
      const arg = includeSidebar ? '' : '{includeSidebar:false}';
      const val = await evaluateExpression(`window.__agyCodexTap ? window.__agyCodexTap.inspectDesktopUi(${arg}) : null`, { timeoutMs });
      if (val && typeof val === 'object') {
        const nextActive = extractActiveDesktopThreadId(val);
        if (nextActive !== activeDesktopThreadId) {
          activeDesktopThreadId = nextActive;
          emitState();
        }
      }
      return val || null;
    } catch {
      return null;
    }
  }

  async function close() {
    if (closed) return;
    closed = true;
    clearTimers();
    try {
      if (ws && ws.readyState === 1) {
        await sendCdp(
          'Runtime.evaluate',
          {
            expression: `(() => { const t = window.__agyCodexTap; if (t && (!t.ownerId || t.ownerId === ${JSON.stringify(tapOwnerId)})) t.dispose?.(); })()`,
            returnByValue: true,
          },
          500,
          ws
        ).catch(() => {});
      }
    } catch {}
    detachSocketOnly();
    activeTargetId = '';
    activeDesktopThreadId = '';
    state = 'offline';
    rejectPendingCdp(Object.assign(new Error('codex_cdp_closed'), { code: 'codex_cdp_closed' }));
    emitState({ expected: true });
  }

  return {
    ensureConnected,
    reconnect,
    rpc,
    respondServerRequest,
    syncPersistedAtom,
    notifyPinnedThreadsUpdated,
    openThreadInDesktop,
    watchManagerThread,
    createLocalProject,
    setSidebarProjectState,
    inspectDesktopUi,
    getStatus,
    close,
  };
}
