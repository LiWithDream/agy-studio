/**
 * Shared typed browser operation adapter bridging both personal Chrome (`extension.mjs`)
 * and isolated named Chrome slots (`slots.mjs`) across all 12 browser operations.
 * Verifies background click/fill outcomes and surfaces explicit typed failure codes
 * instead of silently downgrading.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  APPROVAL_CLASSES,
  ERROR_CODES,
  RESULT_OUTCOMES,
} from '../../../../shared/automation-protocol.mjs';
import { classifyAction } from '../policy.mjs';
import { createDiagnosticsStore } from './diagnostics.mjs';
import {
  MAX_KEY_TEXT_LENGTH,
  buildCdpKeyEvents,
  buildCdpTextSequence,
} from './key-events.mjs';
import { buildSemanticSnapshot, parseSemanticRef } from './semantic.mjs';

function fail(outcome, code, message, extra = {}) {
  return { ok: false, outcome, code, error: { code, message }, ...extra };
}

function revokedResult(signal, remoteQuiesced) {
  const message = String(signal?.reason || 'Browser operation revoked');
  return {
    ok: false,
    outcome: RESULT_OUTCOMES.REVOKED,
    code: 'revoked',
    ...(typeof remoteQuiesced === 'boolean' ? { remoteQuiesced } : {}),
    error: { code: 'revoked', message },
  };
}

function createSlotTabHandleMap() {
  let nextSlotTabId = 1;
  const targetToTab = new Map();
  const tabToTarget = new Map();

  function registerTarget(targetId) {
    const key = String(targetId || '');
    if (!key) return null;
    if (targetToTab.has(key)) return targetToTab.get(key);
    const tabId = nextSlotTabId;
    nextSlotTabId += 1;
    targetToTab.set(key, tabId);
    tabToTarget.set(tabId, key);
    return tabId;
  }

  function resolveTargetId(tabId) {
    if (tabId === undefined || tabId === null) return null;
    if (typeof tabId === 'number') {
      if (!Number.isInteger(tabId) || tabId < 1) return null;
      return tabToTarget.get(tabId) || null;
    }
    if (typeof tabId === 'string') {
      if (/^[1-9]\d*$/.test(tabId)) {
        return tabToTarget.get(Number(tabId)) || null;
      }
      return targetToTab.has(tabId) ? tabId : null;
    }
    return null;
  }

  function pruneHandle(tabIdOrTargetId) {
    const targetId = resolveTargetId(tabIdOrTargetId);
    if (!targetId) return null;
    const tabId = targetToTab.get(targetId);
    targetToTab.delete(targetId);
    if (tabId !== undefined) tabToTarget.delete(tabId);
    return targetId;
  }

  function reconcileLiveTargets(liveTargetIds) {
    const live = new Set(liveTargetIds.map(String));
    const pruned = [];
    for (const [targetId, tabId] of Array.from(targetToTab.entries())) {
      if (!live.has(targetId)) {
        targetToTab.delete(targetId);
        tabToTarget.delete(tabId);
        pruned.push(targetId);
      }
    }
    return pruned;
  }

  function clear() {
    targetToTab.clear();
    tabToTarget.clear();
  }

  return { registerTarget, resolveTargetId, pruneHandle, reconcileLiveTargets, clear };
}

function sleepAbortable(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

const DEFAULT_SLOT_CAPABILITIES = Object.freeze({
  semanticSnapshot: true,
  fullAX: true,
  trustedInput: true,
  backgroundInput: true,
  backgroundCapture: true,
  fileAssignment: true,
  console: true,
  network: true,
  foregroundRequired: false,
});

export function createDefaultSlotCdpClient(wsUrlOrLaunch, {
  signal = null,
  timeoutMs = 15_000,
  WebSocketImpl = globalThis.WebSocket,
} = {}) {
  const wsUrl = typeof wsUrlOrLaunch === 'string' ? wsUrlOrLaunch : String(wsUrlOrLaunch?.wsUrl || '');
  if (!wsUrl) {
    throw Object.assign(new Error('CDP WebSocket URL is required'), { code: ERROR_CODES.CAPABILITY_UNAVAILABLE });
  }
  if (typeof WebSocketImpl !== 'function') {
    throw Object.assign(new Error('Node WebSocket API is unavailable'), { code: ERROR_CODES.CAPABILITY_UNAVAILABLE });
  }
  if (signal?.aborted) {
    throw Object.assign(new Error(String(signal.reason || 'CDP client creation aborted')), {
      code: 'revoked',
      outcome: RESULT_OUTCOMES.REVOKED,
    });
  }

  let nextId = 0;
  let closed = false;
  let openResolved = false;
  const pending = new Map();
  const targetSessions = new Map();
  const tabHandles = createSlotTabHandleMap();

  const ws = new WebSocketImpl(wsUrl);

  function rejectAllPending(code, message, outcome) {
    for (const [id, entry] of Array.from(pending.entries())) {
      pending.delete(id);
      clearTimeout(entry.timer);
      if (entry.signal && entry.onAbort) {
        try { entry.signal.removeEventListener('abort', entry.onAbort); } catch {}
      }
      entry.reject(Object.assign(new Error(message), { code, ...(outcome ? { outcome } : {}) }));
    }
  }

  const readyPromise = new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(openTimer);
      fn(arg);
    };
    const openTimer = setTimeout(() => {
      finish(reject, Object.assign(new Error(`CDP WebSocket open timed out for ${wsUrl}`), { code: 'cdp_connect_timeout' }));
      close();
    }, Math.max(50, Number(timeoutMs) || 15_000));
    openTimer.unref?.();

    const handleOpen = () => {
      openResolved = true;
      finish(resolve);
    };
    const handleError = (ev) => {
      const msg = ev?.message || ev?.error?.message || 'CDP WebSocket error';
      finish(reject, Object.assign(new Error(msg), { code: 'cdp_socket_error' }));
      if (openResolved) rejectAllPending('cdp_socket_error', msg);
    };
    const handleClose = () => {
      closed = true;
      finish(reject, Object.assign(new Error('CDP WebSocket closed before ready'), { code: 'cdp_closed' }));
      rejectAllPending('cdp_closed', 'CDP WebSocket closed');
    };
    const handleMessage = (ev) => {
      const raw = typeof ev?.data === 'string' ? ev.data : String(ev?.data ?? '');
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (!msg || typeof msg !== 'object' || msg.id === undefined) return;
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (entry.signal && entry.onAbort) {
        try { entry.signal.removeEventListener('abort', entry.onAbort); } catch {}
      }
      if (msg.error) {
        entry.reject(Object.assign(
          new Error(msg.error.message || 'CDP command failed'),
          { code: 'cdp_error', cdpCode: msg.error.code },
        ));
      } else {
        entry.resolve(msg.result ?? {});
      }
    };

    if (typeof ws.addEventListener === 'function') {
      ws.addEventListener('open', handleOpen, { once: true });
      ws.addEventListener('error', handleError);
      ws.addEventListener('close', handleClose);
      ws.addEventListener('message', handleMessage);
    } else if (typeof ws.on === 'function') {
      ws.once('open', handleOpen);
      ws.on('error', handleError);
      ws.on('close', handleClose);
      ws.on('message', (data) => handleMessage({ data: typeof data === 'string' ? data : data.toString('utf8') }));
    }
  });
  readyPromise.catch(() => {});

  const onClientAbort = () => close();
  if (signal) signal.addEventListener('abort', onClientAbort, { once: true });

  function close() {
    if (closed) return;
    closed = true;
    if (signal) {
      try { signal.removeEventListener('abort', onClientAbort); } catch {}
    }
    targetSessions.clear();
    tabHandles.clear();
    rejectAllPending('revoked', 'CDP WebSocket closed', RESULT_OUTCOMES.REVOKED);
    try { ws.close?.(); } catch {}
  }

  async function send(method, params = {}, { signal: callSignal = null, timeoutMs: callTimeoutMs = timeoutMs, sessionId = null } = {}) {
    if (closed) {
      throw Object.assign(new Error('CDP client is closed'), { code: 'cdp_closed' });
    }
    if (signal?.aborted || callSignal?.aborted) {
      throw Object.assign(
        new Error(String(callSignal?.reason || signal?.reason || 'CDP command aborted')),
        { code: 'revoked', outcome: RESULT_OUTCOMES.REVOKED },
      );
    }

    if (!openResolved && ws.readyState !== 1) {
      await new Promise((resolve, reject) => {
        const onAbort = () => reject(Object.assign(
          new Error(String(callSignal?.reason || signal?.reason || 'CDP command aborted')),
          { code: 'revoked', outcome: RESULT_OUTCOMES.REVOKED },
        ));
        if (callSignal) callSignal.addEventListener('abort', onAbort, { once: true });
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        readyPromise.then(
          () => {
            callSignal?.removeEventListener('abort', onAbort);
            signal?.removeEventListener('abort', onAbort);
            resolve();
          },
          (err) => {
            callSignal?.removeEventListener('abort', onAbort);
            signal?.removeEventListener('abort', onAbort);
            reject(err);
          },
        );
      });
    }

    if (closed || signal?.aborted || callSignal?.aborted) {
      throw Object.assign(
        new Error(String(callSignal?.reason || signal?.reason || 'CDP command aborted')),
        { code: 'revoked', outcome: RESULT_OUTCOMES.REVOKED },
      );
    }

    const id = ++nextId;
    const payload = {
      id,
      method,
      params: params && typeof params === 'object' ? params : {},
      ...(sessionId ? { sessionId } : {}),
    };

    return new Promise((resolve, reject) => {
      const effectiveTimeout = Math.max(10, Number(callTimeoutMs) || 15_000);
      const timer = setTimeout(() => {
        const entry = pending.get(id);
        if (!entry) return;
        pending.delete(id);
        if (entry.signal && entry.onAbort) {
          try { entry.signal.removeEventListener('abort', entry.onAbort); } catch {}
        }
        reject(Object.assign(new Error(`CDP command '${method}' timed out`), { code: 'cdp_timeout' }));
      }, effectiveTimeout);
      timer.unref?.();

      const onAbort = () => {
        const entry = pending.get(id);
        if (!entry) return;
        pending.delete(id);
        clearTimeout(entry.timer);
        reject(Object.assign(
          new Error(String(callSignal?.reason || 'CDP command aborted')),
          { code: 'revoked', outcome: RESULT_OUTCOMES.REVOKED },
        ));
      };

      pending.set(id, { resolve, reject, timer, signal: callSignal, onAbort });
      if (callSignal) callSignal.addEventListener('abort', onAbort, { once: true });

      try {
        ws.send(JSON.stringify(payload));
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        if (callSignal) callSignal.removeEventListener('abort', onAbort);
        reject(err);
      }
    });
  }

  async function ensureSessionForTab(targetId, callSignal) {
    if (!targetId) return null;
    const key = String(targetId);
    if (targetSessions.has(key)) return targetSessions.get(key);
    const attached = await send('Target.attachToTarget', { targetId: key, flatten: true }, { signal: callSignal });
    if (attached?.sessionId) {
      targetSessions.set(key, attached.sessionId);
      return attached.sessionId;
    }
    return null;
  }

  async function sendCdp({ tabId, method, params = {}, signal: callSignal = null, timeoutMs: callTimeoutMs } = {}) {
    if (signal?.aborted || callSignal?.aborted) return revokedResult(callSignal || signal);
    try {
      let sessionId = null;
      let effectiveParams = params;
      if (tabId !== undefined && tabId !== null) {
        const targetId = tabHandles.resolveTargetId(tabId);
        if (!targetId) {
          return fail(RESULT_OUTCOMES.STALE, ERROR_CODES.TARGET_STALE, `Unknown or closed slot tab handle '${tabId}'`);
        }
        if (String(method || '').startsWith('Target.')) {
          if (effectiveParams && typeof effectiveParams === 'object' && effectiveParams.targetId === undefined) {
            effectiveParams = { ...effectiveParams, targetId };
          }
        } else {
          try {
            sessionId = await ensureSessionForTab(targetId, callSignal);
          } catch (err) {
            if (err?.code === 'revoked') throw err;
          }
        }
      }
      const data = await send(method, effectiveParams, { signal: callSignal, timeoutMs: callTimeoutMs, sessionId });
      return { ok: true, outcome: RESULT_OUTCOMES.VERIFIED, data };
    } catch (err) {
      if (err?.code === 'revoked' || signal?.aborted || callSignal?.aborted) {
        return revokedResult(callSignal || signal);
      }
      return fail(RESULT_OUTCOMES.OUTCOME_UNKNOWN, err?.code || 'cdp_error', String(err?.message || err));
    }
  }

  async function tabOp(operation, params = {}, { signal: callSignal = null } = {}) {
    if (signal?.aborted || callSignal?.aborted) return revokedResult(callSignal || signal);
    try {
      if (operation === 'tab.create') {
        const url = String(params.url || 'about:blank');
        const created = await send('Target.createTarget', { url }, { signal: callSignal });
        const targetId = typeof created?.targetId === 'string' && created.targetId ? created.targetId : null;
        const tabId = targetId ? tabHandles.registerTarget(targetId) : null;
        return { ok: true, outcome: RESULT_OUTCOMES.VERIFIED, data: { tabId, ...(targetId ? { targetId } : {}), url } };
      }
      if (operation === 'tab.query') {
        const res = await send('Target.getTargets', {}, { signal: callSignal });
        const pages = (Array.isArray(res?.targetInfos) ? res.targetInfos : []).filter((t) => t.type === 'page');
        const pruned = tabHandles.reconcileLiveTargets(pages.map((t) => t.targetId).filter(Boolean));
        for (const goneId of pruned) targetSessions.delete(goneId);
        const tabs = pages.map((t) => ({
          tabId: tabHandles.registerTarget(t.targetId),
          targetId: t.targetId,
          title: t.title || '',
          url: t.url || '',
        }));
        return { ok: true, outcome: RESULT_OUTCOMES.VERIFIED, data: { tabs } };
      }
      if (operation === 'tab.select') {
        const targetId = tabHandles.resolveTargetId(params.tabId);
        if (!targetId) {
          return fail(RESULT_OUTCOMES.STALE, ERROR_CODES.TARGET_STALE, `Unknown or closed slot tab handle '${params.tabId}'`);
        }
        await send('Target.activateTarget', { targetId }, { signal: callSignal });
        return { ok: true, outcome: RESULT_OUTCOMES.VERIFIED, data: { selected: true, tabId: Number(params.tabId), targetId } };
      }
      if (operation === 'tab.close') {
        const targetId = tabHandles.resolveTargetId(params.tabId);
        if (!targetId) {
          return fail(RESULT_OUTCOMES.STALE, ERROR_CODES.TARGET_STALE, `Unknown or closed slot tab handle '${params.tabId}'`);
        }
        await send('Target.closeTarget', { targetId }, { signal: callSignal });
        tabHandles.pruneHandle(targetId);
        targetSessions.delete(targetId);
        return { ok: true, outcome: RESULT_OUTCOMES.VERIFIED, data: { closed: true, tabId: Number(params.tabId), targetId } };
      }
      return fail(RESULT_OUTCOMES.REFUSED, ERROR_CODES.CAPABILITY_UNAVAILABLE, `Unsupported slot tabOp: ${String(operation)}`);
    } catch (err) {
      if (err?.code === 'revoked' || signal?.aborted || callSignal?.aborted) {
        return revokedResult(callSignal || signal);
      }
      return fail(RESULT_OUTCOMES.OUTCOME_UNKNOWN, err?.code || 'cdp_error', String(err?.message || err));
    }
  }

  return {
    wsUrl,
    isDefaultTransport: true,
    capabilities: DEFAULT_SLOT_CAPABILITIES,
    send,
    sendCdp,
    tabOp,
    close,
    isClosed: () => closed,
  };
}

function extractRootWebAreaMeta(nodes) {
  let url = '';
  let title = '';
  if (!Array.isArray(nodes)) return { url, title };
  for (const node of nodes) {
    if (node?.ignored) continue;
    const role = String(node?.role?.value ?? node?.role ?? '').toLowerCase();
    if (role !== 'rootwebarea') continue;
    if (!title) {
      title = String(node?.name?.value ?? node?.name ?? '').trim();
    }
    const props = Array.isArray(node?.properties) ? node.properties : [];
    for (const prop of props) {
      const name = String(prop?.name || '').toLowerCase();
      if (name === 'url' || name === 'docurl' || name === 'documenturl') {
        const val = String(prop?.value?.value ?? prop?.value ?? '').trim();
        if (val) url = val;
      }
    }
    if (url && title) break;
  }
  return { url, title };
}

function hasCanvasInAxNodes(nodes, items) {
  if (Array.isArray(items) && items.some((it) => it?.role === 'Canvas')) return true;
  if (Array.isArray(nodes)) {
    for (const node of nodes) {
      if (node?.ignored) continue;
      const role = String(node?.role?.value ?? node?.role ?? '').toLowerCase();
      if (role === 'canvas') return true;
    }
  }
  return false;
}

function parseDomAttrMap(raw) {
  const out = {};
  if (Array.isArray(raw)) {
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const k = String(raw[i] || '').toLowerCase();
      if (k) out[k] = String(raw[i + 1] ?? '');
    }
  } else if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) out[k.toLowerCase()] = String(v ?? '');
  }
  return out;
}

async function isSensitiveForCanvasCapture({ transport, tabId, docRev, verifiedUrl, title, nodes, items, signal }) {
  // Fail closed when live page URL cannot be confirmed from current CDP state.
  if (!verifiedUrl || typeof verifiedUrl !== 'string') return true;
  const pageCls = classifyAction({
    tier: 'browser',
    operation: 'browser_observe',
    target: { url: verifiedUrl, windowTitle: title },
  });
  if (pageCls.cls === APPROVAL_CLASSES.RED) return true;

  if (Array.isArray(items)) {
    for (const it of items) {
      if (it?.role === 'password' || it?.inputType === 'password' || it?.inputType === 'otp') return true;
    }
  }
  if (!Array.isArray(nodes)) return false;

  const ambiguousInputs = [];
  for (const node of nodes) {
    if (node?.ignored) continue;
    const role = String(node?.role?.value ?? node?.role ?? '').toLowerCase();
    const label = String(node?.name?.value ?? node?.name ?? '');
    let inputType = '';
    let autocomplete = '';
    const props = Array.isArray(node?.properties) ? node.properties : [];
    for (const prop of props) {
      const name = String(prop?.name || '').toLowerCase();
      const val = String(prop?.value?.value ?? prop?.value ?? '').toLowerCase();
      if (name === 'type' || name === 'inputtype') inputType = val;
      if (name === 'autocomplete') autocomplete = val;
    }
    if (role === 'password' || role === 'passwordtext') return true;
    const nodeCls = classifyAction({
      tier: 'browser',
      operation: 'browser_fill',
      target: {
        url: verifiedUrl,
        windowTitle: title,
        role,
        label,
        ...(inputType ? { inputType } : {}),
        ...(autocomplete ? { autocomplete } : {}),
      },
    });
    if (nodeCls.cls === APPROVAL_CLASSES.RED) return true;
    if ((role === 'textbox' || role === 'searchbox' || role === 'combobox') && !inputType) {
      ambiguousInputs.push(node);
    }
  }

  // Fail closed for ambiguous textbox/input nodes whose type can only be verified via DOM.describeNode.
  for (const node of ambiguousInputs) {
    if (signal?.aborted) return true;
    const backendNodeId = node.backendDOMNodeId ?? node.nodeId;
    if (backendNodeId === undefined || backendNodeId === null) return true;
    const desc = await transport.sendCdp(tabId, 'DOM.describeNode', { backendNodeId }, docRev);
    if (signal?.aborted) return true;
    if (!desc?.ok) return true;
    const domNode = desc.data?.node || desc.data || {};
    const attrs = parseDomAttrMap(domNode.attributes);
    const domInputType = String(attrs.type || '').toLowerCase();
    const domAuto = String(attrs.autocomplete || '').toLowerCase();
    const domLabel = [attrs.name, attrs.id, attrs['aria-label'], attrs.placeholder].filter(Boolean).join(' ');
    const domCls = classifyAction({
      tier: 'browser',
      operation: 'browser_fill',
      target: {
        url: verifiedUrl,
        windowTitle: title,
        ...(domInputType ? { inputType: domInputType } : {}),
        ...(domAuto ? { autocomplete: domAuto } : {}),
        ...(domLabel ? { label: domLabel } : {}),
      },
    });
    if (domCls.cls === APPROVAL_CLASSES.RED) return true;
  }
  return false;
}

function writeCanvasCapture(captureDir, tabId, base64Data, nowFn) {
  if (!captureDir || !base64Data) return null;
  try {
    fs.mkdirSync(captureDir, { recursive: true, mode: 0o700 });
    const ts = String(Math.max(0, Number(nowFn()) || 0)).padStart(15, '0');
    const fileName = `canvas-${ts}-${tabId}-${crypto.randomBytes(4).toString('hex')}.png`;
    const filePath = path.join(captureDir, fileName);
    fs.writeFileSync(filePath, Buffer.from(base64Data, 'base64'), { mode: 0o600 });
    const entries = fs.readdirSync(captureDir)
      .filter((f) => f.startsWith('canvas-') && f.endsWith('.png') && f !== fileName)
      .map((f) => {
        let mtimeMs = 0;
        try { mtimeMs = fs.statSync(path.join(captureDir, f)).mtimeMs; } catch {}
        return { f, mtimeMs };
      })
      .sort((a, b) => a.mtimeMs - b.mtimeMs || a.f.localeCompare(b.f));
    while (entries.length > 15) {
      const oldest = entries.shift();
      if (oldest) {
        try { fs.unlinkSync(path.join(captureDir, oldest.f)); } catch {}
      }
    }
    return filePath;
  } catch {
    return null;
  }
}

export function createBrowserAdapter({
  extensionRegistry = null,
  slotManager = null,
  diagnosticsStore = createDiagnosticsStore(),
  createSlotCdpClient = createDefaultSlotCdpClient,
  captureDir = path.join(os.tmpdir(), 'agy-browser-captures'),
  now = () => Date.now(),
} = {}) {
  const slotClientFactory = typeof createSlotCdpClient === 'function' ? createSlotCdpClient : createDefaultSlotCdpClient;
  const slotClients = new Map();
  const slotHandleMaps = new Map();
  const scopeStates = new Map();
  const inFlightByTask = new Map();

  slotManager?.onSlotStopped?.((slotId) => {
    const client = slotClients.get(slotId);
    if (client) {
      try { client.close?.(); } catch {}
      slotClients.delete(slotId);
    }
    slotHandleMaps.delete(slotId);
    const prefix = `slot:${slotId}:`;
    for (const key of Array.from(scopeStates.keys())) {
      if (key.startsWith(prefix)) scopeStates.delete(key);
    }
  });

  function getCustomSlotHandleMap(slotId) {
    if (!slotHandleMaps.has(slotId)) {
      slotHandleMaps.set(slotId, createSlotTabHandleMap());
    }
    return slotHandleMaps.get(slotId);
  }

  function getScopeKey({ slotId, profileId, alias, tabId }) {
    const target = slotId ? `slot:${slotId}` : `ext:${profileId || alias || 'default'}`;
    return `${target}:tab:${tabId ?? 0}`;
  }

  function getScopeState(scopeKey) {
    if (!scopeStates.has(scopeKey)) {
      scopeStates.set(scopeKey, { docRev: '1', refMap: {}, url: '', title: '', suspended: false });
    }
    return scopeStates.get(scopeKey);
  }

  async function resolveTransport(args = {}, signal = null, { taskId = null, onRemoteQuiesce = null } = {}) {
    if (signal?.aborted) return revokedResult(signal);
    if (args.slotId) {
      if (!slotManager) {
        return fail(RESULT_OUTCOMES.REFUSED, ERROR_CODES.CAPABILITY_UNAVAILABLE, 'Slot manager unavailable');
      }
      const launch = await slotManager.launchSlot(args.slotId, { signal });
      if (signal?.aborted || launch?.code === 'revoked' || launch?.outcome === RESULT_OUTCOMES.REVOKED) {
        return revokedResult(signal);
      }
      if (!launch.ok) {
        return fail(RESULT_OUTCOMES.REFUSED, launch.code || ERROR_CODES.CAPABILITY_UNAVAILABLE, launch.message || 'Failed to launch slot');
      }
      if (!slotClients.has(args.slotId)) {
        if (signal?.aborted) return revokedResult(signal);
        const createdClient = await slotClientFactory(launch, { signal });
        if (signal?.aborted) {
          try { createdClient?.close?.(); } catch {}
          return revokedResult(signal);
        }
        slotClients.set(args.slotId, createdClient);
      }
      const client = slotClients.get(args.slotId);
      slotManager.touchSlot?.(args.slotId);
      const customHandles = client.isDefaultTransport ? null : getCustomSlotHandleMap(args.slotId);
      return {
        ok: true,
        kind: 'slot',
        slotId: args.slotId,
        capabilities: launch.capabilities || client.capabilities || DEFAULT_SLOT_CAPABILITIES,
        sendCdp: async (tabId, method, params) => {
          if (signal?.aborted) return revokedResult(signal);
          const resolvedTab = customHandles ? (customHandles.resolveTargetId(tabId) ?? tabId) : tabId;
          const res = await client.sendCdp({ tabId: resolvedTab, method, params, signal });
          return signal?.aborted ? revokedResult(signal) : res;
        },
        tabOp: async (operation, params) => {
          if (signal?.aborted) return revokedResult(signal);
          if (typeof client.tabOp !== 'function') {
            return { ok: false, error: { code: ERROR_CODES.CAPABILITY_UNAVAILABLE, message: 'tabOp unsupported' } };
          }
          if (!customHandles) {
            const res = await client.tabOp(operation, params, { signal });
            return signal?.aborted ? revokedResult(signal) : res;
          }
          if (operation === 'tab.create') {
            const res = await client.tabOp(operation, params, { signal });
            if (signal?.aborted) return revokedResult(signal);
            if (res?.ok && typeof res.data?.tabId === 'string' && res.data.tabId) {
              const targetId = res.data.tabId;
              const tabId = customHandles.registerTarget(targetId);
              return { ...res, data: { ...res.data, tabId, targetId } };
            }
            return res;
          }
          if (operation === 'tab.query') {
            const res = await client.tabOp(operation, params, { signal });
            if (signal?.aborted) return revokedResult(signal);
            if (res?.ok && Array.isArray(res.data?.tabs)) {
              const tabs = res.data.tabs.map((t) => {
                if (typeof t?.tabId === 'string' && t.tabId) {
                  return { ...t, tabId: customHandles.registerTarget(t.tabId), targetId: t.tabId };
                }
                return t;
              });
              return { ...res, data: { ...res.data, tabs } };
            }
            return res;
          }
          if (operation === 'tab.select' || operation === 'tab.close') {
            const mapped = customHandles.resolveTargetId(params?.tabId);
            const res = await client.tabOp(operation, { ...params, tabId: mapped ?? params?.tabId }, { signal });
            if (signal?.aborted) return revokedResult(signal);
            if (operation === 'tab.close' && res?.ok && mapped) {
              customHandles.pruneHandle(mapped);
            }
            return res;
          }
          const res = await client.tabOp(operation, params, { signal });
          return signal?.aborted ? revokedResult(signal) : res;
        },
      };
    }

    if (!extensionRegistry) {
      return fail(RESULT_OUTCOMES.REFUSED, ERROR_CODES.EXTENSION_NOT_INSTALLED, 'Extension registry unavailable');
    }
    const resolved = extensionRegistry.resolveProfile({ profileId: args.profileId, alias: args.alias });
    if (!resolved.ok) {
      return fail(RESULT_OUTCOMES.REFUSED, resolved.code, resolved.message);
    }
    return {
      ok: true,
      kind: 'extension',
      installationId: resolved.installationId,
      connectionGen: resolved.connectionGen,
      capabilities: resolved.capabilities,
      sendCdp: async (tabId, method, params, docRev = '') => {
        if (signal?.aborted) return revokedResult(signal);
        const res = await extensionRegistry.routeCommand({
          profileId: resolved.installationId,
          tabId,
          docRev,
          operation: 'cdp.send',
          method,
          params,
          taskId,
          signal,
        });
        if (res?.remoteQuiesced === false) onRemoteQuiesce?.(false);
        return signal?.aborted ? revokedResult(signal, res?.remoteQuiesced) : res;
      },
      tabOp: async (operation, params) => {
        if (signal?.aborted) return revokedResult(signal);
        const res = await extensionRegistry.routeCommand({
          profileId: resolved.installationId,
          operation,
          params,
          taskId,
          signal,
        });
        if (res?.remoteQuiesced === false) onRemoteQuiesce?.(false);
        return signal?.aborted ? revokedResult(signal, res?.remoteQuiesced) : res;
      },
    };
  }

  function resolveRefForAction(scope, ref) {
    const parsed = parseSemanticRef(ref);
    if (!parsed) {
      return fail(RESULT_OUTCOMES.REFUSED, 'invalid_ref', `Invalid semantic ref '${String(ref || '')}'`);
    }
    if (parsed.docRev !== scope.docRev) {
      return fail(
        RESULT_OUTCOMES.STALE,
        ERROR_CODES.TARGET_STALE,
        `Ref '${ref}' belongs to stale docRev '${parsed.docRev}' (current '${scope.docRev}')`
      );
    }
    const node = scope.refMap[ref];
    if (!node) {
      return fail(RESULT_OUTCOMES.STALE, ERROR_CODES.TARGET_STALE, `Ref '${ref}' not found in current observation`);
    }
    return { ok: true, node };
  }

  async function inspectTargetBox(transport, tabId, node, docRev, signal = null) {
    if (signal?.aborted) return revokedResult(signal);
    const boxRes = await transport.sendCdp(tabId, 'DOM.getBoxModel', {
      backendNodeId: node.backendDOMNodeId ?? node.nodeId,
    }, docRev);
    if (signal?.aborted) return revokedResult(signal);
    if (!boxRes?.ok) {
      if (boxRes?.outcome === RESULT_OUTCOMES.REVOKED || boxRes?.code === 'revoked') return revokedResult(signal);
      const code = boxRes?.error?.code;
      if (code === ERROR_CODES.TARGET_SUSPENDED) {
        return fail(RESULT_OUTCOMES.REFUSED, ERROR_CODES.TARGET_SUSPENDED, boxRes.error.message || 'Target tab is suspended');
      }
      if (code === ERROR_CODES.REQUIRES_FOREGROUND) {
        return fail(RESULT_OUTCOMES.REFUSED, ERROR_CODES.REQUIRES_FOREGROUND, boxRes.error.message || 'Target requires foreground focus');
      }
      if (code === ERROR_CODES.TARGET_OBSCURED) {
        return fail(RESULT_OUTCOMES.REFUSED, ERROR_CODES.TARGET_OBSCURED, boxRes.error.message || 'Target element is obscured');
      }
      return fail(RESULT_OUTCOMES.STALE, ERROR_CODES.TARGET_STALE, boxRes?.error?.message || 'Target box model unavailable');
    }
    const data = boxRes.data || {};
    if (data.suspended) {
      return fail(RESULT_OUTCOMES.REFUSED, ERROR_CODES.TARGET_SUSPENDED, 'Target tab is frozen or suspended');
    }
    if (data.obscured) {
      return fail(RESULT_OUTCOMES.REFUSED, ERROR_CODES.TARGET_OBSCURED, 'Target element is obscured by an overlapping layer');
    }
    if (data.requiresForeground) {
      return fail(RESULT_OUTCOMES.REFUSED, ERROR_CODES.REQUIRES_FOREGROUND, 'Target control requires foreground focus');
    }
    const quad = Array.isArray(data.model?.content) ? data.model.content : null;
    const x = quad && quad.length >= 6 ? (quad[0] + quad[4]) / 2 : (node.bounds?.x ?? 0) + (node.bounds?.width ?? 0) / 2;
    const y = quad && quad.length >= 6 ? (quad[1] + quad[5]) / 2 : (node.bounds?.y ?? 0) + (node.bounds?.height ?? 0) / 2;
    return { ok: true, x, y };
  }

  async function runOperation(operation, args = {}, { signal = null, taskId = null, onRemoteQuiesce = null } = {}) {
    if (signal?.aborted) return revokedResult(signal);
    const transportOpts = { taskId, onRemoteQuiesce };
    switch (operation) {
      case 'list_slots': {
        return {
          ok: true,
          outcome: RESULT_OUTCOMES.VERIFIED,
          slots: slotManager ? slotManager.listSlots() : [],
          personalProfiles: extensionRegistry ? extensionRegistry.listProfiles() : [],
        };
      }

      case 'open': {
        const transport = await resolveTransport(args, signal, transportOpts);
        if (signal?.aborted) return revokedResult(signal);
        if (!transport.ok) return transport;
        const url = String(args.url || 'about:blank');
        let tabId = args.tabId;
        let targetId;
        if (!tabId) {
          if (signal?.aborted) return revokedResult(signal);
          const created = await transport.tabOp('tab.create', { url, active: Boolean(args.active) });
          if (signal?.aborted) return revokedResult(signal);
          if (!created?.ok) return created;
          tabId = created.data?.tabId;
          targetId = created.data?.targetId;
        } else {
          if (signal?.aborted) return revokedResult(signal);
          const nav = await transport.sendCdp(tabId, 'Page.navigate', { url });
          if (signal?.aborted) return revokedResult(signal);
          if (!nav?.ok) return nav;
        }
        const scopeKey = getScopeKey({ ...args, tabId });
        const scope = getScopeState(scopeKey);
        scope.docRev = String(Number(scope.docRev || 0) + 1);
        scope.url = url;
        scope.refMap = {};
        return {
          ok: true,
          outcome: RESULT_OUTCOMES.VERIFIED,
          tabId,
          ...(targetId ? { targetId } : {}),
          url,
          docRev: scope.docRev,
        };
      }

      case 'tabs': {
        const transport = await resolveTransport(args, signal, transportOpts);
        if (signal?.aborted) return revokedResult(signal);
        if (!transport.ok) return transport;
        const action = args.action || 'list';
        if (action === 'select') {
          return transport.tabOp('tab.select', { tabId: args.tabId });
        }
        if (action === 'close') {
          const closed = await transport.tabOp('tab.close', { tabId: args.tabId });
          if (closed?.ok) {
            scopeStates.delete(getScopeKey({ ...args, tabId: args.tabId }));
          }
          return closed;
        }
        return transport.tabOp('tab.query', {});
      }

      case 'observe': {
        const transport = await resolveTransport(args, signal, transportOpts);
        if (signal?.aborted) return revokedResult(signal);
        if (!transport.ok) return transport;
        const tabId = args.tabId;
        const scopeKey = getScopeKey({ ...args, tabId });
        const scope = getScopeState(scopeKey);
        if (signal?.aborted) return revokedResult(signal);
        const ax = await transport.sendCdp(tabId, 'Accessibility.getFullAXTree', {}, scope.docRev);
        if (signal?.aborted) return revokedResult(signal);
        if (!ax?.ok) return ax;
        if (ax.data?.suspended) {
          return fail(RESULT_OUTCOMES.REFUSED, ERROR_CODES.TARGET_SUSPENDED, 'Cannot observe suspended tab');
        }
        const nextRev = ax.data?.docRev ? String(ax.data.docRev) : scope.docRev;
        const rootMeta = extractRootWebAreaMeta(ax.data?.nodes);
        let liveUrl = String(ax.data?.url || rootMeta.url || '').trim();
        const liveTitle = String(ax.data?.title || rootMeta.title || '').trim();
        scope.docRev = nextRev;
        if (liveUrl) scope.url = liveUrl;
        if (liveTitle) scope.title = liveTitle;
        const snap = buildSemanticSnapshot({
          nodes: ax.data?.nodes || [],
          docRev: nextRev,
          url: scope.url,
          title: scope.title,
          cursor: args.cursor || null,
          maxBytes: args.maxBytes,
        });
        if (!snap.ok) {
          return fail(
            snap.error?.code === ERROR_CODES.TARGET_STALE ? RESULT_OUTCOMES.STALE : RESULT_OUTCOMES.REFUSED,
            snap.error?.code || 'observe_failed',
            snap.error?.message || 'Semantic observation failed'
          );
        }
        scope.refMap = { ...scope.refMap, ...snap.refMap };
        const { refMap: _omit, ...publicSnapshot } = snap;
        let screenshotPath = null;
        if (args.screenshot && (transport.capabilities?.visualRender === false || !transport.capabilities?.backgroundCapture)) {
          return fail(RESULT_OUTCOMES.REFUSED, ERROR_CODES.CAPABILITY_UNAVAILABLE, 'Screenshot capture capability unavailable');
        }
        const hasCanvas = !args.cursor && hasCanvasInAxNodes(ax.data?.nodes, snap.items);
        if (hasCanvas && transport.capabilities?.visualRender !== false && transport.capabilities?.backgroundCapture !== false) {
          if (!liveUrl) {
            if (signal?.aborted) return revokedResult(signal);
            const docRes = await transport.sendCdp(tabId, 'DOM.getDocument', { depth: 0 }, nextRev);
            if (signal?.aborted) return revokedResult(signal);
            if (docRes?.ok) {
              const docUrl = String(
                docRes.data?.root?.documentURL
                || docRes.data?.root?.baseURL
                || docRes.data?.documentURL
                || ''
              ).trim();
              if (docUrl) {
                liveUrl = docUrl;
                scope.url = docUrl;
                publicSnapshot.url = docUrl;
              }
            }
          }
          const sensitive = await isSensitiveForCanvasCapture({
            transport,
            tabId,
            docRev: nextRev,
            verifiedUrl: liveUrl,
            title: liveTitle || scope.title,
            nodes: ax.data?.nodes,
            items: snap.items,
            signal,
          });
          if (signal?.aborted) return revokedResult(signal);
          if (!sensitive) {
            const shot = await transport.sendCdp(tabId, 'Page.captureScreenshot', { format: 'png' }, nextRev);
            if (signal?.aborted) return revokedResult(signal);
            if (shot?.ok && typeof shot.data?.data === 'string' && shot.data.data.length > 0) {
              screenshotPath = writeCanvasCapture(captureDir, tabId, shot.data.data, now);
            }
          }
        }
        return {
          ...publicSnapshot,
          ...(screenshotPath ? { screenshotPath } : {}),
          outcome: RESULT_OUTCOMES.VERIFIED,
          tabId,
        };
      }

      case 'click': {
        const transport = await resolveTransport(args, signal, transportOpts);
        if (signal?.aborted) return revokedResult(signal);
        if (!transport.ok) return transport;
        if (transport.capabilities?.foregroundRequired && !args.foregroundGranted) {
          return fail(RESULT_OUTCOMES.REFUSED, ERROR_CODES.REQUIRES_FOREGROUND, 'Target transport requires foreground focus for click');
        }
        const tabId = args.tabId;
        const scope = getScopeState(getScopeKey({ ...args, tabId }));
        const resolvedRef = resolveRefForAction(scope, args.ref);
        if (!resolvedRef.ok) return resolvedRef;

        const box = await inspectTargetBox(transport, tabId, resolvedRef.node, scope.docRev, signal);
        if (signal?.aborted) return revokedResult(signal);
        if (!box.ok) return box;

        const button = args.button || 'left';
        const down = await transport.sendCdp(tabId, 'Input.dispatchMouseEvent', {
          type: 'mousePressed', x: box.x, y: box.y, button, clickCount: 1,
        }, scope.docRev);
        if (signal?.aborted) return revokedResult(signal);
        if (!down?.ok) return down;
        const up = await transport.sendCdp(tabId, 'Input.dispatchMouseEvent', {
          type: 'mouseReleased', x: box.x, y: box.y, button, clickCount: 1,
        }, scope.docRev);
        if (signal?.aborted) return revokedResult(signal);
        if (!up?.ok) return up;

        const verify = await transport.sendCdp(tabId, 'DOM.describeNode', {
          backendNodeId: resolvedRef.node.backendDOMNodeId ?? resolvedRef.node.nodeId,
        }, scope.docRev);
        if (signal?.aborted) return revokedResult(signal);
        if (!verify?.ok || verify.data?.verified === false) {
          return fail(
            RESULT_OUTCOMES.OUTCOME_UNKNOWN,
            ERROR_CODES.OUTCOME_UNKNOWN,
            'Click dispatched but post-click DOM/AX state could not be verified'
          );
        }
        return { ok: true, outcome: RESULT_OUTCOMES.VERIFIED, ref: args.ref, tabId, x: box.x, y: box.y };
      }

      case 'fill': {
        const transport = await resolveTransport(args, signal, transportOpts);
        if (signal?.aborted) return revokedResult(signal);
        if (!transport.ok) return transport;
        if (transport.capabilities?.foregroundRequired && !args.foregroundGranted) {
          return fail(RESULT_OUTCOMES.REFUSED, ERROR_CODES.REQUIRES_FOREGROUND, 'Target transport requires foreground focus for fill');
        }
        const tabId = args.tabId;
        const scope = getScopeState(getScopeKey({ ...args, tabId }));
        const resolvedRef = resolveRefForAction(scope, args.ref);
        if (!resolvedRef.ok) return resolvedRef;

        const box = await inspectTargetBox(transport, tabId, resolvedRef.node, scope.docRev, signal);
        if (signal?.aborted) return revokedResult(signal);
        if (!box.ok) return box;

        const down = await transport.sendCdp(tabId, 'Input.dispatchMouseEvent', {
          type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1,
        }, scope.docRev);
        if (signal?.aborted) return revokedResult(signal);
        if (!down?.ok) return down;
        const up = await transport.sendCdp(tabId, 'Input.dispatchMouseEvent', {
          type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1,
        }, scope.docRev);
        if (signal?.aborted) return revokedResult(signal);
        if (!up?.ok) return up;

        const text = String(args.value ?? '');
        const ins = await transport.sendCdp(tabId, 'Input.insertText', { text }, scope.docRev);
        if (signal?.aborted) return revokedResult(signal);
        if (!ins?.ok) return ins;

        const verify = await transport.sendCdp(tabId, 'DOM.describeNode', {
          backendNodeId: resolvedRef.node.backendDOMNodeId ?? resolvedRef.node.nodeId,
        }, scope.docRev);
        if (signal?.aborted) return revokedResult(signal);
        if (!verify?.ok || verify.data?.verified === false) {
          return fail(
            RESULT_OUTCOMES.OUTCOME_UNKNOWN,
            ERROR_CODES.OUTCOME_UNKNOWN,
            'Fill dispatched but resulting field value could not be verified'
          );
        }
        if (verify.data?.value !== undefined && String(verify.data.value) !== text) {
          return fail(
            RESULT_OUTCOMES.OUTCOME_UNKNOWN,
            ERROR_CODES.OUTCOME_UNKNOWN,
            'Field value did not reflect filled text after dispatch'
          );
        }
        return { ok: true, outcome: RESULT_OUTCOMES.VERIFIED, ref: args.ref, tabId };
      }

      case 'key': {
        const transport = await resolveTransport(args, signal, transportOpts);
        if (signal?.aborted) return revokedResult(signal);
        if (!transport.ok) return transport;
        const tabId = args.tabId;
        if (typeof args.text === 'string' && args.text.length > 0) {
          if (args.text.length > MAX_KEY_TEXT_LENGTH) {
            return fail(RESULT_OUTCOMES.REFUSED, ERROR_CODES.PAYLOAD_TOO_LARGE, `text exceeds ${MAX_KEY_TEXT_LENGTH} chars`);
          }
          const scope = scopeStates.get(getScopeKey({ ...args, tabId }));
          const seq = buildCdpTextSequence(args.text);
          let typedChars = 0;
          for (let i = 0; i < seq.length; i += 1) {
            const step = seq[i];
            if (signal?.aborted) return revokedResult(signal);
            const res = await transport.sendCdp(tabId, step.method, step.params);
            if (signal?.aborted) return revokedResult(signal);
            if (!res?.ok) return res;
            const isCharEnd = step.method === 'Input.insertText'
              || (step.method === 'Input.dispatchKeyEvent' && step.params?.type === 'keyUp' && step.params?.key !== 'Shift');
            if (isCharEnd) typedChars += 1;
            const hasMore = i < seq.length - 1;
            if (hasMore && step.method === 'Input.dispatchKeyEvent' && step.params?.type === 'keyUp' && step.params?.key === 'Enter') {
              return {
                ok: true,
                outcome: RESULT_OUTCOMES.VERIFIED,
                tabId,
                typedLength: typedChars,
                stoppedAt: 'enter',
                remainingChars: Math.max(0, args.text.replace(/\r\n?/g, '\n').length - typedChars),
              };
            }
            if (hasMore && step.method === 'Input.dispatchKeyEvent' && step.params?.type === 'keyUp' && step.params?.key === 'Tab') {
              const recheck = await probeFocusedTarget(transport, tabId, scope, signal);
              if (signal?.aborted) return revokedResult(signal);
              if (recheck?._unresolved) {
                return recheck.failure || fail(RESULT_OUTCOMES.STALE, ERROR_CODES.TARGET_STALE, 'Unable to verify focused target after focus change');
              }
              const cls = classifyAction({ tier: 'browser', operation: 'browser_key', args, target: recheck || {} });
              if (cls.refused || cls.blocked) {
                return fail(RESULT_OUTCOMES.REFUSED, cls.errorCode || ERROR_CODES.POLICY_BLOCKED, cls.message || 'Text input refused after focus shift', { reason: cls.reason, typedLength: typedChars });
              }
              if (cls.cls === APPROVAL_CLASSES.RED) {
                return fail(RESULT_OUTCOMES.TAKEOVER_REQUIRED, ERROR_CODES.USER_TAKEOVER_PAUSED, 'Sensitive target focused mid-input; manual takeover required', {
                  reason: cls.reason,
                  requiresBlackout: true,
                  typedLength: typedChars,
                });
              }
              if (cls.cls === APPROVAL_CLASSES.AMBER_CONSEQUENTIAL) {
                return fail(RESULT_OUTCOMES.STALE, ERROR_CODES.TARGET_STALE, 'Focus shifted to consequential target mid-input; re-observe and approve before continuing', {
                  reason: cls.reason,
                  typedLength: typedChars,
                });
              }
            }
          }
          return { ok: true, outcome: RESULT_OUTCOMES.VERIFIED, tabId, typedLength: args.text.length };
        }
        const key = String(args.key || '');
        const events = buildCdpKeyEvents(key);
        for (const evt of events) {
          if (signal?.aborted) return revokedResult(signal);
          const res = await transport.sendCdp(tabId, 'Input.dispatchKeyEvent', evt);
          if (signal?.aborted) return revokedResult(signal);
          if (!res?.ok) return res;
        }
        return { ok: true, outcome: RESULT_OUTCOMES.VERIFIED, tabId, key };
      }

      case 'scroll': {
        const transport = await resolveTransport(args, signal, transportOpts);
        if (signal?.aborted) return revokedResult(signal);
        if (!transport.ok) return transport;
        const tabId = args.tabId;
        const res = await transport.sendCdp(tabId, 'Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: Number(args.x || 0),
          y: Number(args.y || 0),
          deltaX: Number(args.deltaX || 0),
          deltaY: Number(args.deltaY || 0),
        });
        if (signal?.aborted) return revokedResult(signal);
        if (!res?.ok) return res;
        return { ok: true, outcome: RESULT_OUTCOMES.VERIFIED, tabId };
      }

      case 'wait': {
        const ms = Math.max(0, Math.min(30_000, Number(args.ms ?? 250)));
        if (ms > 0) await sleepAbortable(ms, signal);
        if (signal?.aborted) return revokedResult(signal);
        return { ok: true, outcome: RESULT_OUTCOMES.VERIFIED, waitedMs: ms, ts: now() };
      }

      case 'file': {
        const transport = await resolveTransport(args, signal, transportOpts);
        if (signal?.aborted) return revokedResult(signal);
        if (!transport.ok) return transport;
        if (!transport.capabilities?.fileAssignment) {
          return fail(RESULT_OUTCOMES.REFUSED, ERROR_CODES.CAPABILITY_UNAVAILABLE, 'File assignment capability unavailable');
        }
        const tabId = args.tabId;
        const scope = getScopeState(getScopeKey({ ...args, tabId }));
        const resolvedRef = resolveRefForAction(scope, args.ref);
        if (!resolvedRef.ok) return resolvedRef;
        const files = Array.isArray(args.files) ? args.files.map(String) : [];
        if (signal?.aborted) return revokedResult(signal);
        const res = await transport.sendCdp(tabId, 'DOM.setFileInputFiles', {
          backendNodeId: resolvedRef.node.backendDOMNodeId ?? resolvedRef.node.nodeId,
          files,
        }, scope.docRev);
        if (signal?.aborted) return revokedResult(signal);
        if (!res?.ok) return res;
        return { ok: true, outcome: RESULT_OUTCOMES.VERIFIED, tabId, ref: args.ref, fileCount: files.length };
      }

      case 'screenshot': {
        const transport = await resolveTransport(args, signal, transportOpts);
        if (signal?.aborted) return revokedResult(signal);
        if (!transport.ok) return transport;
        if (transport.capabilities?.visualRender === false || !transport.capabilities?.backgroundCapture) {
          return fail(RESULT_OUTCOMES.REFUSED, ERROR_CODES.CAPABILITY_UNAVAILABLE, 'Screenshot capture capability unavailable');
        }
        const tabId = args.tabId;
        const scope = getScopeState(getScopeKey({ ...args, tabId }));
        const shot = await transport.sendCdp(tabId, 'Page.captureScreenshot', { format: args.format || 'png' }, scope.docRev);
        if (signal?.aborted) return revokedResult(signal);
        if (!shot?.ok) return shot;
        const screenshotPath = typeof shot.data?.data === 'string' && shot.data.data.length > 0
          ? writeCanvasCapture(captureDir, tabId, shot.data.data, now)
          : null;
        return { ok: true, outcome: RESULT_OUTCOMES.VERIFIED, tabId, ...(screenshotPath ? { screenshotPath } : {}) };
      }

      case 'console':
      case 'network': {
        const transport = await resolveTransport(args, signal, transportOpts);
        if (signal?.aborted) return revokedResult(signal);
        if (!transport.ok) return transport;
        const tabId = args.tabId;
        const scopeKey = getScopeKey({ ...args, tabId });
        const cdpDomain = operation === 'console' ? 'Console' : 'Network';
        if (args.enable !== false) {
          const enableRes = await transport.sendCdp(tabId, `${cdpDomain}.enable`, {});
          if (signal?.aborted) return revokedResult(signal);
          if (!enableRes?.ok) return enableRes;
          diagnosticsStore.enable(scopeKey, operation);
        } else {
          await transport.sendCdp(tabId, `${cdpDomain}.disable`, {});
          if (signal?.aborted) return revokedResult(signal);
          diagnosticsStore.disable(scopeKey, operation);
        }
        const report = diagnosticsStore.read(scopeKey, operation, { limit: args.limit, since: args.since });
        return { ok: true, outcome: RESULT_OUTCOMES.VERIFIED, tabId, ...report };
      }

      default:
        return fail(RESULT_OUTCOMES.REFUSED, 'unknown_operation', `Unsupported browser operation: ${String(operation)}`);
    }
  }

  function execute(operation, args = {}, ctx = {}) {
    const taskKey = ctx?.taskId || '__anonymous__';
    const localAc = new AbortController();
    const extSignal = ctx?.signal || null;
    const onExtAbort = () => localAc.abort(extSignal?.reason || 'revoked');
    if (extSignal?.aborted) {
      localAc.abort(extSignal.reason || 'revoked');
      return Promise.resolve(revokedResult(localAc.signal));
    }
    if (extSignal) {
      extSignal.addEventListener('abort', onExtAbort, { once: true });
    }

    const entry = { controller: localAc, promise: null, remoteQuiesced: true };
    let set = inFlightByTask.get(taskKey);
    if (!set) {
      set = new Set();
      inFlightByTask.set(taskKey, set);
    }
    set.add(entry);

    const busySlotId = args?.slotId || null;
    if (busySlotId) slotManager?.setSlotBusy?.(busySlotId, true);
    const runPromise = (async () => {
      try {
        const result = await runOperation(operation, args, {
          ...ctx,
          signal: localAc.signal,
          onRemoteQuiesce: (quiesced) => {
            if (quiesced === false) entry.remoteQuiesced = false;
          },
        });
        if (localAc.signal.aborted && result && typeof result === 'object' && result.outcome === RESULT_OUTCOMES.REVOKED) {
          return { ...result, remoteQuiesced: entry.remoteQuiesced };
        }
        return result;
      } catch (err) {
        if (localAc.signal.aborted || err?.code === 'revoked') {
          if (err?.remoteQuiesced === false) entry.remoteQuiesced = false;
          return revokedResult(localAc.signal, entry.remoteQuiesced);
        }
        throw err;
      } finally {
        if (busySlotId) slotManager?.setSlotBusy?.(busySlotId, false);
        if (extSignal) {
          try { extSignal.removeEventListener('abort', onExtAbort); } catch {}
        }
        const cur = inFlightByTask.get(taskKey);
        if (cur) {
          cur.delete(entry);
          if (cur.size === 0) inFlightByTask.delete(taskKey);
        }
      }
    })();

    entry.promise = runPromise.catch(() => {});
    return runPromise;
  }

  async function onRevokeTask(taskIdOrIds, reason = 'task_revoked') {
    const ids = Array.isArray(taskIdOrIds) ? taskIdOrIds : (taskIdOrIds ? [taskIdOrIds] : []);
    const entries = [];
    for (const id of ids) {
      const set = inFlightByTask.get(id);
      if (!set) continue;
      for (const entry of Array.from(set)) {
        try { entry.controller.abort(reason); } catch {}
        entries.push(entry);
      }
    }
    if (entries.length > 0) {
      await Promise.allSettled(entries.map((e) => e.promise).filter(Boolean));
    }
    const executionQuiesced = entries.every((e) => e.remoteQuiesced !== false);
    return { ok: true, quiesced: executionQuiesced, executionQuiesced, cancelledCount: entries.length };
  }

  async function onRevokeAll(reason = 'stop_all') {
    const entries = [];
    for (const set of inFlightByTask.values()) {
      for (const entry of Array.from(set)) {
        try { entry.controller.abort(reason); } catch {}
        entries.push(entry);
      }
    }
    for (const [slotId, client] of Array.from(slotClients.entries())) {
      try { client?.close?.(); } catch {}
      slotClients.delete(slotId);
      slotHandleMaps.delete(slotId);
    }
    if (entries.length > 0) {
      await Promise.allSettled(entries.map((e) => e.promise).filter(Boolean));
    }
    const executionQuiesced = entries.every((e) => e.remoteQuiesced !== false);
    return { ok: true, quiesced: executionQuiesced, executionQuiesced, cancelledCount: entries.length };
  }

  function parseDomAttrArray(raw) {
    const out = {};
    if (Array.isArray(raw)) {
      for (let i = 0; i + 1 < raw.length; i += 2) {
        const k = String(raw[i] || '').toLowerCase();
        if (k) out[k] = String(raw[i + 1] ?? '');
      }
    } else if (raw && typeof raw === 'object') {
      for (const [k, v] of Object.entries(raw)) out[k.toLowerCase()] = String(v ?? '');
    }
    return out;
  }

  async function probeFocusedTarget(transport, tabId, scope, signal = null) {
    const ax = await transport.sendCdp(tabId, 'Accessibility.getFullAXTree', {}, scope?.docRev || '');
    if (signal?.aborted) return { _unresolved: true, probeFailed: true, failure: revokedResult(signal) };
    if (!ax?.ok) return { _unresolved: true, probeFailed: true, failure: ax };
    const rawNodes = Array.isArray(ax.data?.nodes) ? ax.data.nodes : [];
    const rootMeta = extractRootWebAreaMeta(rawNodes);
    const liveUrl = String(ax.data?.url || rootMeta.url || '').trim();
    const liveTitle = String(ax.data?.title || rootMeta.title || '').trim();
    if (!liveUrl) {
      return {
        _unresolved: true,
        probeFailed: true,
        failure: fail(RESULT_OUTCOMES.STALE, ERROR_CODES.TARGET_STALE, 'Unable to verify current page URL before text input'),
      };
    }
    const out = { url: liveUrl, ...(liveTitle ? { windowTitle: liveTitle } : {}) };
    const focused = rawNodes.find((n) => Array.isArray(n?.properties)
      && n.properties.some((p) => p?.name === 'focused' && p?.value?.value === true));
    if (focused) {
      const roleVal = String(focused.role?.value ?? focused.role ?? '').trim();
      const nameVal = String(focused.name?.value ?? focused.name ?? '').trim();
      if (roleVal) out.role = roleVal;
      if (nameVal) out.label = nameVal;
      const axType = focused.properties.find((p) => p?.name === 'type')?.value?.value;
      if (axType) out.inputType = String(axType).toLowerCase();
      if (focused.backendDOMNodeId !== undefined && !out.inputType) {
        const desc = await transport.sendCdp(tabId, 'DOM.describeNode', { backendNodeId: focused.backendDOMNodeId }, scope?.docRev || '');
        if (!desc?.ok) return { _unresolved: true, probeFailed: true, failure: desc };
        const attrs = parseDomAttrArray(desc.data?.node?.attributes ?? desc.data?.attributes);
        if (attrs.type) out.inputType = attrs.type.toLowerCase();
        if (attrs.autocomplete) out.autocomplete = attrs.autocomplete.toLowerCase();
        if (attrs.name && !out.fieldName) out.fieldName = attrs.name.slice(0, 120);
        if (attrs['data-maga-own'] !== undefined) {
          out.attributes = { ...(out.attributes || {}), 'data-maga-own': attrs['data-maga-own'] };
        }
      }
    }
    return out;
  }

  async function inspectTarget(operation, args = {}, { signal = null, taskId = null, liveDomProbe = true } = {}) {
    const op = typeof operation === 'string' && operation.startsWith('browser_')
      ? operation.slice('browser_'.length)
      : String(operation || '');
    const tabId = args?.tabId;
    if (tabId === undefined || tabId === null) return null;
    const scope = scopeStates.get(getScopeKey({ ...args, tabId }));
    const needsRefCheck = (op === 'click' || op === 'fill' || op === 'file') && typeof args.ref === 'string' && args.ref.length > 0;
    const needsFocusedKeyTextCheck = op === 'key' && typeof args.text === 'string' && args.text.length > 0;
    if (needsFocusedKeyTextCheck) {
      if (!liveDomProbe) {
        const out = {
          ...(scope?.url ? { url: scope.url } : {}),
          ...(scope?.title ? { windowTitle: scope.title } : {}),
        };
        return Object.keys(out).length ? out : null;
      }
      const transport = await resolveTransport(args, signal, { taskId });
      if (!transport?.ok) return { _unresolved: true, probeFailed: true, failure: transport };
      return await probeFocusedTarget(transport, tabId, scope, signal);
    }
    if (!scope) {
      return needsRefCheck
        ? { _unresolved: true, failure: fail(RESULT_OUTCOMES.STALE, ERROR_CODES.TARGET_STALE, 'No active observation for tab') }
        : null;
    }
    const out = {
      ...(scope.url ? { url: scope.url } : {}),
      ...(scope.title ? { windowTitle: scope.title } : {}),
    };
    if (needsRefCheck) {
      const resolvedRef = resolveRefForAction(scope, args.ref);
      if (!resolvedRef.ok) return { _unresolved: true, failure: resolvedRef };
      const node = resolvedRef.node;
      if (node.role) out.role = String(node.role);
      if (node.name) out.label = String(node.name);
      if (node.inputType) out.inputType = String(node.inputType);
      if (node.autocomplete) out.autocomplete = String(node.autocomplete);
      if (node.placeholder) out.placeholder = String(node.placeholder);
      if (node.fieldName) out.fieldName = String(node.fieldName);
      if (node.attributes) out.attributes = { ...node.attributes };

      const backendId = node.backendDOMNodeId ?? node.nodeId;
      if (liveDomProbe && backendId !== undefined && !out.inputType) {
        const transport = await resolveTransport(args, signal, { taskId });
        if (!transport?.ok) return { _unresolved: true, probeFailed: true, failure: transport };
        const desc = await transport.sendCdp(tabId, 'DOM.describeNode', { backendNodeId: backendId }, scope.docRev);
        if (!desc?.ok) return { _unresolved: true, probeFailed: true, failure: desc };
        const attrs = parseDomAttrArray(desc.data?.node?.attributes ?? desc.data?.attributes);
        if (attrs.type) out.inputType = attrs.type.toLowerCase();
        if (attrs.autocomplete) out.autocomplete = attrs.autocomplete.toLowerCase();
        if (attrs.placeholder && !out.placeholder) out.placeholder = attrs.placeholder.slice(0, 120);
        if (attrs.name && !out.fieldName) out.fieldName = attrs.name.slice(0, 120);
        if (attrs['data-maga-own'] !== undefined) {
          out.attributes = { ...(out.attributes || {}), 'data-maga-own': attrs['data-maga-own'] };
        }
      }
    }
    return Object.keys(out).length ? out : null;
  }

  return {
    execute,
    inspectTarget,
    diagnosticsStore,
    getScopeKey,
    onRevokeTask,
    onRevokeAll,
    slotClientFactory,
  };
}
