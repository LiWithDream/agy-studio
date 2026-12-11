/**
 * 5. CDP Target Discovery, Host Verification & Session Attachment
 */
import crypto from 'node:crypto';
import {
  UUID_RE,
  attachedTargets,
  runtimeState,
  skippedNonHostTargets,
  targetThemeModes
} from './env.mjs';
import { parseConversationMetrics } from './metrics-db.mjs';
import { dispatchRpc } from './rpc/dispatch.mjs';
import { buildRuntimeScript, getActiveConfig, getBundleHash } from './prefs-bundle.mjs';

const NON_HOST_SKIP_TTL_MS = 15000;
const INJECT_BACKOFF_BASE_MS = 1000;
const INJECT_BACKOFF_MAX_MS = 60000;
const REVERIFY_NAV_DELAY_MS = 60;
const REVERIFY_RETRY_DELAY_MS = 200;
const MAX_REVERIFY_LOADING_RETRIES = 20;
const PROBE_LOADING_DELAY_MS = 150;

export function isAllowedOrigin(rawUrl) {
  const s = String(rawUrl || '');
  if (!s || s === 'about:blank') return false;
  if (s.startsWith('plugin://swarm--') || s.startsWith('vscode-file://')) return true;
  if (s.startsWith('file://')) {
    return /\/Antigravity\.app\/|\/antigravity\/resources\/|\/workbench\.html\b|\/jetski\b/i.test(s);
  }
  try {
    const u = new URL(s);
    return (u.protocol === 'http:' || u.protocol === 'https:') && (u.hostname === '127.0.0.1' || u.hostname === 'localhost');
  } catch {
    return false;
  }
}

export function getOriginKey(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    return `${u.protocol}//${u.host}`;
  } catch {
    return String(rawUrl || '');
  }
}

export async function fetchTargets(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) return { ok: false, targets: [] };
    const list = await res.json();
    return { ok: true, targets: Array.isArray(list) ? list : [] };
  } catch {
    return { ok: false, targets: [] };
  }
}

export async function isAntigravityFallbackPort(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1200) });
    if (!res.ok) return false;
    const info = await res.json();
    const ua = String(info?.['User-Agent'] || '');
    const browser = String(info?.Browser || '');
    return /\bAntigravity\b|\bElectron\//i.test(`${ua} ${browser}`);
  } catch {
    return false;
  }
}

export const HOST_IDENTITY_PROBE_EXPR = `(function () {
  var loc = (typeof window !== 'undefined' && window.location) || {};
  if (loc.protocol === 'plugin:' && /^swarm--/i.test(loc.hostname || '')) return 'swarm';
  if (/^plugin:\\/\\/swarm--/i.test(loc.href || '')) return 'swarm';
  if (loc.protocol === 'vscode-file:') return 'host';
  if (loc.protocol === 'file:' && /\\/Antigravity\\.app\\/|\\/antigravity\\/resources\\//i.test(loc.href || '')) return 'host';
  var ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
  var isElectronHost = /\\bElectron\\//i.test(ua);
  if (!isElectronHost) return 'non_host';
  /* Require the genuine non-configurable, frozen contextBridge preload object rather than page-forgeable DOM or globals */
  var en = typeof window !== 'undefined' ? window.electronNative : null;
  if (en && typeof en === 'object' && Object.isFrozen(en)) {
    var desc = Object.getOwnPropertyDescriptor(window, 'electronNative');
    var lockedOnWindow = Boolean(desc && desc.configurable === false && desc.writable === false);
    var isNativeFn = function (fn) {
      if (typeof fn !== 'function') return false;
      var name = String(fn.name || '');
      if (name.indexOf('bound ') === 0) return false;
      try { return Function.prototype.toString.call(fn).indexOf('[native code]') !== -1; } catch (_) { return false; }
    };
    if (lockedOnWindow && isNativeFn(en.getZoomLevel) && isNativeFn(en.setTitleBarOverlay) && isNativeFn(en.openExternal)) {
      return 'host';
    }
  }
  if (document.readyState === 'loading') return 'loading';
  return 'non_host';
})()`;

function resolveParentHostTheme(page) {
  if (page.parentId && targetThemeModes.has(page.parentId)) {
    return targetThemeModes.get(page.parentId);
  }
  for (const [, mode] of targetThemeModes.entries()) {
    if (mode === 'dark' || mode === 'light') return mode;
  }
  return null;
}

export async function attachTarget(page, endpoint, opts = {}) {
  const readOnly = Boolean(opts && opts.readOnly);
  const nowFn = typeof opts?.now === 'function' ? opts.now : Date.now;
  const bundleHashFn = typeof opts?.getBundleHash === 'function' ? opts.getBundleHash : getBundleHash;
  const WebSocketCtor = opts?.WebSocket || globalThis.WebSocket;
  const maxReverifyRetries =
    Number.isInteger(opts?.maxReverifyRetries) && opts.maxReverifyRetries >= 0
      ? opts.maxReverifyRetries
      : MAX_REVERIFY_LOADING_RETRIES;
  const reverifyNavDelayMs =
    Number.isFinite(opts?.reverifyNavDelayMs) && opts.reverifyNavDelayMs >= 0
      ? opts.reverifyNavDelayMs
      : REVERIFY_NAV_DELAY_MS;
  const reverifyRetryDelayMs =
    Number.isFinite(opts?.reverifyRetryDelayMs) && opts.reverifyRetryDelayMs >= 0
      ? opts.reverifyRetryDelayMs
      : REVERIFY_RETRY_DELAY_MS;
  const probeLoadingDelayMs =
    Number.isFinite(opts?.probeLoadingDelayMs) && opts.probeLoadingDelayMs >= 0
      ? opts.probeLoadingDelayMs
      : PROBE_LOADING_DELAY_MS;
  const openTimeoutMs =
    Number.isFinite(opts?.openTimeoutMs) && opts.openTimeoutMs > 0 ? opts.openTimeoutMs : 2000;
  const defaultSendTimeoutMs =
    Number.isFinite(opts?.sendTimeoutMs) && opts.sendTimeoutMs > 0 ? opts.sendTimeoutMs : 4000;
  const wsUrl = String(page.webSocketDebuggerUrl || '').replace(/^ws:\/\/localhost:/i, 'ws://127.0.0.1:');
  if (!wsUrl) return;

  let ws;
  try {
    ws = new WebSocketCtor(wsUrl);
  } catch {
    return;
  }

  let nextId = 1;
  let closed = false;
  let reverifyTimer = null;
  let hostSessionGen = 0;
  let lastClosedSessionGen = 0;
  const pending = new Map();

  const clearReverifyTimer = () => {
    if (reverifyTimer) {
      clearTimeout(reverifyTimer);
      reverifyTimer = null;
    }
  };

  const failAll = (reason) => {
    closed = true;
    clearReverifyTimer();
    for (const [, p] of pending) p.reject(new Error(reason));
    pending.clear();
  };

  const send = (method, params = {}, timeoutMs = defaultSendTimeoutMs) =>
    new Promise((resolve, reject) => {
      if (closed || ws.readyState !== (WebSocketCtor.OPEN ?? 1)) return reject(new Error('ws_not_open'));
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`cdp_timeout:${method}`));
      }, timeoutMs);
      pending.set(id, {
        resolve: (v) => (clearTimeout(timer), resolve(v)),
        reject: (e) => (clearTimeout(timer), reject(e))
      });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });

  const markHostConfirmed = (contextId) => {
    entry.trustedContextId = contextId;
    if (!entry.hostConfirmed) {
      hostSessionGen += 1;
      entry.hostConfirmed = true;
    }
  };

  const notifyHostTargetClosedOnce = () => {
    if (entry.type !== 'page') return;
    if (hostSessionGen <= 0 || lastClosedSessionGen === hostSessionGen) return;
    lastClosedSessionGen = hostSessionGen;
    try {
      runtimeState.onHostTargetClosed?.(entry);
    } catch {}
  };

  const entry = {
    id: page.id,
    type: page.type,
    url: page.url,
    parentId: page.parentId || null,
    endpoint,
    ws,
    send,
    hostConfirmed: false,
    mainFrameId: null,
    trustedContextId: null,
    rpcToken: '',
    rpcSessionId: '',
    navGen: 0,
    contextMeta: new Map(),
    defaultContextByFrame: new Map(),
    newDocScriptId: null,
    injectedBundleHash: '',
    injectFailCount: 0,
    injectFailBundleHash: '',
    nextInjectRetryAt: 0,
    watchedCascadeId: '',
    lastMetricsSig: '',
    revokeHostAuth() {
      const wasConfirmed = entry.hostConfirmed;
      entry.hostConfirmed = false;
      entry.trustedContextId = null;
      entry.rpcToken = '';
      entry.rpcSessionId = '';
      entry.injectedBundleHash = '';
      entry.injectFailCount = 0;
      entry.injectFailBundleHash = '';
      entry.nextInjectRetryAt = 0;
      if (wasConfirmed) {
        notifyHostTargetClosedOnce();
      }
    },
    isAuthorizedBindingCaller(executionContextId) {
      if (!entry.hostConfirmed) return false;
      if (entry.trustedContextId !== null) {
        return executionContextId === entry.trustedContextId;
      }
      if (typeof executionContextId === 'number' && entry.contextMeta.size > 0) {
        const meta = entry.contextMeta.get(executionContextId);
        if (!meta || !meta.isDefault) return false;
        if (entry.mainFrameId && meta.frameId && meta.frameId !== entry.mainFrameId) return false;
        if (meta.origin && meta.origin !== '://' && !isAllowedOrigin(meta.origin)) return false;
        return true;
      }
      return entry.contextMeta.size === 0;
    },
    updateTargetUrl(nextUrl) {
      entry.url = nextUrl;
      const m = String(nextUrl || '').match(/\/c\/([0-9a-f-]{36})/i);
      if (m && m[1] !== entry.watchedCascadeId) {
        entry.watchedCascadeId = m[1];
        entry.lastMetricsSig = '';
      }
    }
  };

  entry.updateTargetUrl(page.url);

  const evalInHostContext = (expression, returnByValue = false) => {
    const params = { expression, returnByValue };
    if (entry.trustedContextId !== null) params.contextId = entry.trustedContextId;
    return send('Runtime.evaluate', params);
  };

  const probeHostKind = async (contextId = null) => {
    let probeKind = 'non_host';
    for (let attempt = 0; attempt < 3; attempt++) {
      const evalParams = { expression: HOST_IDENTITY_PROBE_EXPR, returnByValue: true };
      if (contextId !== null) evalParams.contextId = contextId;
      const probeRes = await send('Runtime.evaluate', evalParams).catch(() => null);
      if (!probeRes) return 'error';
      probeKind = probeRes?.result?.result?.value || 'non_host';
      if (probeKind !== 'loading') break;
      await new Promise((r) => setTimeout(r, probeLoadingDelayMs));
    }
    return probeKind;
  };

  const pushMetricsToTarget = async (cascadeId, force = false) => {
    const activeConfig = getActiveConfig();
    if (!entry.hostConfirmed || !activeConfig.enabled || activeConfig.modules.metrics === false || page.type === 'iframe') return;
    const cid = cascadeId || entry.watchedCascadeId;
    if (!cid || !UUID_RE.test(cid)) return;
    const payload = parseConversationMetrics(cid, entry.endpoint.conversationsDir);
    if (!payload) return;
    if (payload.transientError) {
      if (force && payload.cachedPayload) {
        await evalInHostContext(
          `window.__ag_render_metrics && window.__ag_render_metrics(${JSON.stringify(payload.cachedPayload)})`,
          false
        ).catch(() => {});
      }
      return;
    }
    if (!force && payload.sig && payload.sig === entry.lastMetricsSig) return;
    entry.lastMetricsSig = payload.sig || '';
    await evalInHostContext(
      `window.__ag_render_metrics && window.__ag_render_metrics(${JSON.stringify(payload)})`,
      false
    ).catch(() => {});
  };

  entry.syncMetricsForSession = async (force = false) => {
    const activeConfig = getActiveConfig();
    if (!entry.hostConfirmed || page.type === 'iframe' || !activeConfig.enabled) return;
    if (!entry.watchedCascadeId) {
      const r = await evalInHostContext('window.__ag_watched_cascade_id || ""', true).catch(() => null);
      const cid = r?.result?.result?.value;
      if (cid && UUID_RE.test(cid)) entry.watchedCascadeId = cid;
    }
    if (entry.watchedCascadeId) {
      await pushMetricsToTarget(entry.watchedCascadeId, force);
    }
  };

  const runUpdateNewDocScriptOnce = async () => {
    if (!entry.hostConfirmed) return;
    const activeConfig = getActiveConfig();
    if (entry.newDocScriptId) {
      const prevId = entry.newDocScriptId;
      entry.newDocScriptId = null;
      await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: prevId }).catch(() => {});
    }
    if (!activeConfig.enabled) return;
    const hostMode = page.type === 'iframe' ? resolveParentHostTheme(page) : null;
    const scriptSource = buildRuntimeScript(hostMode, '');
    if (!scriptSource) return;
    const res = await send('Page.addScriptToEvaluateOnNewDocument', { source: scriptSource }).catch(() => null);
    entry.newDocScriptId = res?.result?.identifier || null;
  };

  entry._docScriptInFlight = null;
  entry._docScriptQueued = false;
  entry.updateNewDocScript = async () => {
    if (!entry.hostConfirmed) return;
    if (entry._docScriptInFlight) {
      entry._docScriptQueued = true;
      return entry._docScriptInFlight;
    }
    entry._docScriptInFlight = (async () => {
      try {
        do {
          entry._docScriptQueued = false;
          await runUpdateNewDocScriptOnce();
        } while (entry._docScriptQueued && entry.hostConfirmed);
      } finally {
        entry._docScriptInFlight = null;
        entry._docScriptQueued = false;
      }
    })();
    return entry._docScriptInFlight;
  };

  entry.injectNow = async (issueRpcAuth = true) => {
    if (!entry.hostConfirmed) return;
    const hostMode = page.type === 'iframe' ? resolveParentHostTheme(page) : null;
    if (issueRpcAuth && page.type === 'page') {
      if (!entry.rpcToken) entry.rpcToken = crypto.randomBytes(24).toString('hex');
      if (!entry.rpcSessionId) entry.rpcSessionId = crypto.randomBytes(12).toString('hex');
    }
    const scriptSource = buildRuntimeScript(
      hostMode,
      issueRpcAuth && page.type === 'page' ? entry.rpcToken : '',
      issueRpcAuth && page.type === 'page' ? entry.rpcSessionId : ''
    );
    if (!scriptSource) return;
    const targetBundleHash = bundleHashFn();
    if (entry.injectFailBundleHash && entry.injectFailBundleHash !== targetBundleHash) {
      entry.injectFailCount = 0;
      entry.injectFailBundleHash = '';
      entry.nextInjectRetryAt = 0;
    }
    const evalRes = await evalInHostContext(scriptSource, true).catch(() => null);
    const evalFailed = Boolean(
      !evalRes || evalRes.error || evalRes.exceptionDetails || evalRes.result?.exceptionDetails
    );
    if (evalFailed) {
      if (entry.injectedBundleHash === targetBundleHash) {
        entry.injectedBundleHash = '';
      }
      entry.injectFailCount += 1;
      entry.injectFailBundleHash = targetBundleHash;
      const delayMs = Math.min(
        INJECT_BACKOFF_MAX_MS,
        INJECT_BACKOFF_BASE_MS * (2 ** Math.min(entry.injectFailCount - 1, 16))
      );
      entry.nextInjectRetryAt = nowFn() + delayMs;
      if (entry.injectFailCount === 1) {
        const detail =
          evalRes?.result?.exceptionDetails?.text ||
          evalRes?.exceptionDetails?.text ||
          evalRes?.error?.message ||
          'eval_failed';
        console.warn(`[Anti-Claude Daemon] CDP injection failed for target ${page.id}: ${detail}`);
      }
      return false;
    }
    entry.injectFailCount = 0;
    entry.injectFailBundleHash = '';
    entry.nextInjectRetryAt = 0;
    entry.injectedBundleHash = targetBundleHash;
    const resolvedMode = evalRes?.result?.result?.value;
    if (page.type === 'page' && (resolvedMode === 'dark' || resolvedMode === 'light')) {
      targetThemeModes.set(page.id, resolvedMode);
    }
    if (page.type === 'page' && entry.hostConfirmed) {
      try {
        runtimeState.onHostTargetInjected?.(entry);
      } catch {}
    }
    return true;
  };

  entry.checkAndInject = async (force = false) => {
    if (!entry.hostConfirmed) return;
    const targetBundleHash = bundleHashFn();
    if (entry.injectFailBundleHash && entry.injectFailBundleHash !== targetBundleHash) {
      entry.injectFailCount = 0;
      entry.injectFailBundleHash = '';
      entry.nextInjectRetryAt = 0;
    }
    if (!force && entry.nextInjectRetryAt && nowFn() < entry.nextInjectRetryAt) {
      return;
    }
    if (force || entry.injectedBundleHash !== targetBundleHash) {
      await entry.injectNow();
      return;
    }
    const activeConfig = getActiveConfig();
    if (!activeConfig.enabled) return;
    const needCustomJs = page.type === 'page' && activeConfig.modules.customJs !== false;
    const sessionCheck =
      page.type === 'page' && entry.rpcSessionId
        ? ` && window.__ag_rpc_session_id === ${JSON.stringify(entry.rpcSessionId)}`
        : '';
    const probe = await evalInHostContext(
      `Boolean(document.getElementById("ag-custom-fonts"))${sessionCheck} && (!document.body || !${needCustomJs} || Boolean(window.__ag_custom_js_mounted))`,
      true
    ).catch(() => null);
    if (probe?.result?.result?.value === false) {
      await entry.injectNow();
    }
  };

  const bindHostBindings = async () => {
    if (page.type !== 'page') return;
    const bindParams = (name) =>
      entry.trustedContextId !== null ? { name, executionContextId: entry.trustedContextId } : { name };
    for (const name of ['__agRequestMetrics', '__agSyncHostThemeMode', '__agProjectRpc', '__agRemoteTapEvent']) {
      await send('Runtime.addBinding', bindParams(name)).catch(() =>
        send('Runtime.addBinding', { name }).catch(() => {})
      );
    }
  };

  entry.reverifyAfterNavigation = async (gen, attempt = 0) => {
    if (closed || gen !== entry.navGen) return;
    if (!isAllowedOrigin(entry.url)) {
      skippedNonHostTargets.set(page.id, { origin: getOriginKey(entry.url), expiresAt: nowFn() + NON_HOST_SKIP_TTL_MS });
      try {
        ws.close();
      } catch {}
      return;
    }
    const candidateCtxId = (entry.mainFrameId && entry.defaultContextByFrame.get(entry.mainFrameId)) || null;
    const probeKind = await probeHostKind(candidateCtxId);
    if (closed || gen !== entry.navGen) return;
    if (probeKind === 'loading') {
      if (attempt >= maxReverifyRetries) {
        try {
          ws.close();
        } catch {}
        return;
      }
      clearReverifyTimer();
      reverifyTimer = setTimeout(() => {
        reverifyTimer = null;
        entry.reverifyAfterNavigation(gen, attempt + 1).catch(() => {});
      }, reverifyRetryDelayMs);
      reverifyTimer.unref?.();
      return;
    }
    if (probeKind !== 'host' && probeKind !== 'swarm') {
      skippedNonHostTargets.set(page.id, { origin: getOriginKey(entry.url), expiresAt: nowFn() + NON_HOST_SKIP_TTL_MS });
      try {
        ws.close();
      } catch {}
      return;
    }
    markHostConfirmed(
      (entry.mainFrameId && entry.defaultContextByFrame.get(entry.mainFrameId)) ?? candidateCtxId ?? null
    );
    if (readOnly) return;
    entry.rpcToken = page.type === 'page' ? crypto.randomBytes(24).toString('hex') : '';
    entry.rpcSessionId = page.type === 'page' ? crypto.randomBytes(12).toString('hex') : '';
    await bindHostBindings();
    await entry.injectNow();
    await entry.syncMetricsForSession(true);
  };

  ws.addEventListener('message', (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.id) {
      const p = pending.get(msg.id);
      if (p) {
        pending.delete(msg.id);
        p.resolve(msg);
      }
      return;
    }
    if (msg.method === 'Runtime.executionContextCreated') {
      const ctx = msg.params?.context;
      if (ctx && typeof ctx.id === 'number') {
        const frameId = ctx.auxData?.frameId || null;
        const isDefault = ctx.auxData?.isDefault !== false && (!ctx.auxData?.type || ctx.auxData.type === 'default');
        entry.contextMeta.set(ctx.id, { frameId, isDefault, origin: String(ctx.origin || '') });
        if (isDefault && frameId) {
          entry.defaultContextByFrame.set(frameId, ctx.id);
          if (!entry.mainFrameId) entry.mainFrameId = frameId;
        }
      }
      return;
    }
    if (msg.method === 'Runtime.executionContextDestroyed') {
      const cid = msg.params?.executionContextId;
      if (typeof cid === 'number') {
        const meta = entry.contextMeta.get(cid);
        if (meta?.frameId && entry.defaultContextByFrame.get(meta.frameId) === cid) {
          entry.defaultContextByFrame.delete(meta.frameId);
        }
        entry.contextMeta.delete(cid);
        if (entry.trustedContextId === cid) {
          entry.revokeHostAuth();
        }
      }
      return;
    }
    if (msg.method === 'Runtime.executionContextsCleared') {
      entry.contextMeta.clear();
      entry.defaultContextByFrame.clear();
      entry.revokeHostAuth();
      return;
    }
    if (msg.method === 'Page.frameNavigated' && !msg.params?.frame?.parentId) {
      clearReverifyTimer();
      entry.revokeHostAuth();
      const nextFrameId = msg.params?.frame?.id;
      if (nextFrameId) entry.mainFrameId = nextFrameId;
      entry.updateTargetUrl(msg.params?.frame?.url || entry.url);
      const gen = ++entry.navGen;
      reverifyTimer = setTimeout(() => {
        reverifyTimer = null;
        entry.reverifyAfterNavigation(gen, 0).catch(() => {});
      }, reverifyNavDelayMs);
      reverifyTimer.unref?.();
      return;
    }
    if (!entry.hostConfirmed) return;
    if (msg.method === 'Runtime.bindingCalled') {
      const { name, payload, executionContextId } = msg.params || {};
      if (!entry.isAuthorizedBindingCaller(executionContextId)) return;
      if (name === '__agRequestMetrics' && payload && UUID_RE.test(payload)) {
        entry.watchedCascadeId = payload;
        entry.lastMetricsSig = '';
        pushMetricsToTarget(payload, true).catch(() => {});
      } else if (name === '__agSyncHostThemeMode' && (payload === 'dark' || payload === 'light')) {
        targetThemeModes.set(page.id, payload);
        for (const [, other] of attachedTargets.entries()) {
          if (other.type === 'iframe' && other.hostConfirmed) {
            other
              .send('Runtime.evaluate', {
                expression: `window.__ag_set_host_theme_mode && window.__ag_set_host_theme_mode(${JSON.stringify(payload)})`,
                returnByValue: false
              })
              .catch(() => {});
          }
        }
      } else if (name === '__agProjectRpc' && payload) {
        let parsedEnv = null;
        try {
          parsedEnv = JSON.parse(String(payload));
        } catch {
          return;
        }
        if (!entry.rpcToken || !parsedEnv || parsedEnv.token !== entry.rpcToken) {
          if (parsedEnv?.reqId) {
            evalInHostContext(
              `window.__ag_project_rpc_resolve && window.__ag_project_rpc_resolve(${JSON.stringify(parsedEnv.reqId)}, { ok: false, error: "unauthorized_context" })`,
              false
            ).catch(() => {});
          }
          return;
        }
        if (!parsedEnv.reqId || !parsedEnv.action) return;
        const expectedContextId = entry.trustedContextId;
        const expectedToken = entry.rpcToken;
        dispatchRpc(parsedEnv, entry)
          .then((reply) => {
            if (!reply || !entry.hostConfirmed || entry.rpcToken !== expectedToken || entry.trustedContextId !== expectedContextId) {
              return;
            }
            return evalInHostContext(
              `window.__ag_project_rpc_resolve && window.__ag_project_rpc_resolve(${JSON.stringify(reply.reqId)}, ${JSON.stringify(reply.result)})`,
              false
            ).catch(() => {});
          })
          .catch(() => {});
      } else if (name === '__agRemoteTapEvent' && payload) {
        let parsed = null;
        try {
          parsed = JSON.parse(String(payload));
        } catch {
          return;
        }
        if (
          !entry.rpcToken ||
          !parsed ||
          typeof parsed !== 'object' ||
          typeof parsed.token !== 'string' ||
          parsed.token.length !== entry.rpcToken.length ||
          !crypto.timingSafeEqual(Buffer.from(parsed.token, 'utf8'), Buffer.from(entry.rpcToken, 'utf8'))
        ) {
          return;
        }
        try {
          runtimeState.onRemoteTapEvent?.(parsed, entry);
        } catch {}
      }
    }
  });

  ws.addEventListener('close', () => {
    failAll('ws_closed');
    if (attachedTargets.get(page.id) === entry) {
      attachedTargets.delete(page.id);
      targetThemeModes.delete(page.id);
      entry.revokeHostAuth();
      notifyHostTargetClosedOnce();
      if (attachedTargets.size === 0 && typeof runtimeState.wakeMacBootstrap === 'function') {
        runtimeState.wakeMacBootstrap();
      }
    }
  });
  ws.addEventListener('error', () => failAll('ws_error'));

  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('ws_open_timeout')), openTimeoutMs);
      ws.addEventListener('open', () => (clearTimeout(t), resolve()), { once: true });
      ws.addEventListener('close', () => (clearTimeout(t), reject(new Error('ws_closed'))), { once: true });
      ws.addEventListener('error', () => (clearTimeout(t), reject(new Error('ws_error'))), { once: true });
    });

    await send('Page.enable').catch(() => {});
    const frameTreeRes = await send('Page.getFrameTree').catch(() => null);
    const rootFrameId = frameTreeRes?.result?.frameTree?.frame?.id || null;
    if (rootFrameId) entry.mainFrameId = rootFrameId;

    await send('Runtime.enable');

    const candidateCtxId = (entry.mainFrameId && entry.defaultContextByFrame.get(entry.mainFrameId)) || null;
    const probeKind = await probeHostKind(candidateCtxId);

    if (probeKind === 'loading') {
      try {
        ws.close();
      } catch {}
      return;
    }

    if (probeKind !== 'host' && probeKind !== 'swarm') {
      skippedNonHostTargets.set(page.id, { origin: getOriginKey(page.url), expiresAt: nowFn() + NON_HOST_SKIP_TTL_MS });
      try {
        ws.close();
      } catch {}
      return;
    }

    markHostConfirmed(
      (entry.mainFrameId && entry.defaultContextByFrame.get(entry.mainFrameId)) ?? candidateCtxId ?? null
    );
    attachedTargets.set(page.id, entry);

    if (readOnly) return;

    entry.rpcToken = page.type === 'page' ? crypto.randomBytes(24).toString('hex') : '';
    entry.rpcSessionId = page.type === 'page' ? crypto.randomBytes(12).toString('hex') : '';

    await bindHostBindings();

    await entry.updateNewDocScript();
    await entry.injectNow();
    await entry.syncMetricsForSession(true);
  } catch {
    clearReverifyTimer();
    if (attachedTargets.get(page.id) === entry) {
      attachedTargets.delete(page.id);
      targetThemeModes.delete(page.id);
      entry.revokeHostAuth();
    }
    try {
      ws.close();
    } catch {}
  }
}
