/**
 * Per-conversation model & thinking-effort lock + Orchestrator executor model sync.
 *
 * - Keeps `session-model-state.json` (via daemon RPC) synced with the resolved
 *   `orchestratorExecutorModel` ID so programmatic `CreateConversation` spawns
 *   match the Orchestrator executor even when a chat isn't in Orchestrator mode.
 * - Captures each conversation's initial (or explicitly manually changed) outer
 *   model & effort lock, and restores it once after client restart/re-hydration
 *   without fighting Orchestrator internal plan <-> exec stage switches.
 */
import { isRemoteCascadeId } from '../../studio/shared/context-limit.mjs';
import { desktopRpc } from '../../studio/shared/rpc-client.mjs';
import { asList, asText, hasWindow, isArray, isCallable, isRecord, isString, isZhUi, lowerText, trimText } from '../core/env.mjs';

export const DEFAULT_EXECUTOR_MODEL_ID = 'gemini-4-neon-high';
const ROUTE_CID_RE = /^\/c\/([^/?#]+)/i;
const PICK_OPTION = '.dk-model-options button[data-label], .dk-model-sub button[data-label], .dk-model-tiers button[data-label], .agy-effort button, .dk-orch-slot button, [role="option"], [role="menuitemradio"]';

function isUsableOpt(o) {
  return Boolean(o && !o.disabled && !o.isDisabled && o.isAvailable !== false);
}

function isOrchOpt(opt, modelApi) {
  if (!opt) return false;
  if (isCallable(modelApi?.isOrchestratorModelOpt)) return Boolean(modelApi.isOrchestratorModelOpt(opt));
  const id = isString(opt.modelId) ? opt.modelId : '';
  if (id === 'gemini-pro-coordinator' || id === 'gemini-pro-orchestrator' || id.startsWith('gemini-pro-orchestrator-')) return true;
  return /orchestrator|编排器/i.test(asText(opt.label));
}

function sameModelOpt(opt, id, value, label, customLabel) {
  if (!opt) return false;
  const wantCustom = trimText(customLabel);
  const optCustom = trimText(opt.customLabel);
  if (wantCustom) {
    if (!optCustom || lowerText(optCustom) !== lowerText(wantCustom)) return false;
  } else if (optCustom) {
    return false;
  }
  if (id && opt.modelId) return lowerText(opt.modelId) === lowerText(id);
  if (value != null && value !== '') return opt.value != null && String(opt.value) === String(value);
  return Boolean(!id && label && lowerText(normalizeLabelForMatch(opt.label)) === lowerText(normalizeLabelForMatch(label)));
}

function extractRouteCid(pathname) {
  const m = asText(pathname).match(ROUTE_CID_RE);
  if (!m || !m[1]) return '';
  let cid = m[1];
  try { cid = decodeURIComponent(cid); } catch {}
  return cid && !isRemoteCascadeId(cid) ? cid : '';
}

function normalizeLabelForMatch(raw) {
  return trimText(raw)
    .replace(/编排器\s*\(([^)]+)\)/g, 'Orchestrator ($1)')
    .replace(/\s*\(Extra High\)\s*$/i, ' (XHigh)');
}

export function resolveSyncedExecutorModel({ hostExecVal, api, studioPrefs } = {}) {
  const useDefault = hostExecVal === 0 || hostExecVal === '0';
  if (!useDefault && !/^[1-9]\d*$/.test(String(hostExecVal))) return null;
  const numVal = Number(hostExecVal);
  const validId = (id) => /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(id) &&
    !/^pro$|claude[-_\s]?opus|\bopus\b/i.test(id);
  const pools = [];
  if (isArray(api?.modelOptions)) pools.push(...api.modelOptions.filter(isUsableOpt));
  try {
    const cat = studioPrefs?.getModelCatalog?.();
    if (isArray(cat?.executors)) pools.push(...cat.executors.filter(isUsableOpt));
    if (isArray(cat?.families)) {
      for (const fam of cat.families) {
        for (const item of asList(fam?.items)) {
          if (isUsableOpt(item)) pools.push(item);
        }
      }
    }
  } catch {}

  if (!useDefault) {
    const hit = pools.find((o) => Number(o.value) === numVal && validId(trimText(o.modelId)));
    const modelId = trimText(hit?.modelId);
    if (validId(modelId)) {
      return { modelId, label: trimText(hit?.label) || modelId, explicit: true };
    }
    return null;
  }

  const defExec = api?.orchestratorDefaultExecutor;
  const defId = trimText(defExec?.modelId);
  if (validId(defId)) {
    return { modelId: defId, label: trimText(defExec?.label) || defId, explicit: false };
  }

  const fallbackOpt = pools.find((o) => lowerText(o?.modelId) === DEFAULT_EXECUTOR_MODEL_ID);
  return {
    modelId: DEFAULT_EXECUTOR_MODEL_ID,
    label: trimText(fallbackOpt?.label) || 'Gemini 4 Neon (High)',
    explicit: false,
  };
}

export function readCurrentConversationModelSelection({ cid, store, api, modelApi } = {}) {
  const allOpts = []
    .concat(isArray(api?.modelOptions) ? api.modelOptions : [])
    .concat(isArray(api?.customModels) ? api.customModels : [])
    .filter(isUsableOpt);

  let st = null;
  try { st = store && isCallable(store.getState) ? store.getState() : null; } catch {}
  const ms = st?.modelSelection || null;

  const lookup = (entry) => {
    const value = isRecord(entry) ? entry.model : entry;
    if (value == null) return null;
    return allOpts.find((o) => String(o.value) === String(value) &&
      trimText(o.customLabel) === trimText(entry?.customLabel));
  };
  const entry = cid && ms?.byConversation?.[cid];
  const nativeCid = api?.cascadeId || api?.conversationId;
  const native = isUsableOpt(api?.selectedModel) ? api.selectedModel : null;
  const confirmed = cid && (entry != null ? lookup(entry) : (!api?.isReduxFallback && nativeCid === cid && native));
  const opt = confirmed || lookup(ms?.default) || native;
  if (!opt) return null;

  const isOrchestrator = isOrchOpt(opt, modelApi);
  const pick = cid && ms?.orchestratorByConversation?.[cid];
  const value = isRecord(pick) ? pick.model : pick;
  const plannerOpt = isOrchestrator && value != null && String(value) !== '0'
    ? asList(api?.orchestratorPlanners).find((p) => isUsableOpt(p) && String(p.value) === String(value)) || null
    : null;
  return { opt, isOrchestrator, plannerOpt, origin: confirmed ? 'conversation' : 'fallback' };
}

export function buildLockFromSelection(selection, source = 'init', nowMs = Date.now()) {
  if (!selection?.opt || selection.origin === 'fallback' || (selection.isOrchestrator && !selection.plannerOpt)) return null;
  const opt = selection.opt;
  const isOrchestrator = Boolean(selection.isOrchestrator);
  const p = isOrchestrator ? selection.plannerOpt : null;
  return {
    isOrchestrator,
    modelId: trimText(opt.modelId),
    modelValue: opt.value !== undefined && opt.value !== null ? opt.value : null,
    label: trimText(opt.label),
    customLabel: trimText(opt.customLabel),
    plannerModelId: p ? trimText(p.modelId) : '',
    plannerValue: p && p.value !== undefined && p.value !== null ? p.value : null,
    plannerLabel: p ? trimText(p.label) : '',
    source,
    updatedAt: Math.floor(nowMs),
  };
}

function findLockedOption(pool, id, value, label, customLabel) {
  const matches = pool.filter((opt) => isUsableOpt(opt) && sameModelOpt(opt, id, value, label, customLabel));
  return (id && matches.find((opt) => lowerText(opt.modelId) === lowerText(id))) || matches[0];
}

export function resolveLockTargetOption(api, lock, modelApi) {
  if (!api || !lock || lock.source === 'init_transcript') return null;
  const options = asList(api.modelOptions).concat(asList(api.customModels));
  const opt = findLockedOption(options, lock.modelId, lock.modelValue, lock.label, lock.customLabel);
  if (!opt || isOrchOpt(opt, modelApi) !== Boolean(lock.isOrchestrator)) return null;
  if (!lock.isOrchestrator) return { opt, plannerOpt: null, isOrchestrator: false };
  const plannerOpt = findLockedOption(asList(api.orchestratorPlanners), lock.plannerModelId, lock.plannerValue, lock.plannerLabel, '');
  return plannerOpt ? { opt, plannerOpt, isOrchestrator: true } : null;
}

export function isSelectionMatchingLock(selection, lock) {
  if (!selection?.opt || selection.origin === 'fallback' || !lock || lock.source === 'init_transcript') return false;
  if (Boolean(selection.isOrchestrator) !== Boolean(lock.isOrchestrator)) return false;
  if (!sameModelOpt(selection.opt, lock.modelId, lock.modelValue, lock.label, lock.customLabel)) return false;
  return !lock.isOrchestrator || sameModelOpt(selection.plannerOpt, lock.plannerModelId, lock.plannerValue, lock.plannerLabel, '');
}

function lockDisplayLabel(lock) {
  if (!lock) return '';
  if (lock.isOrchestrator) {
    const p = trimText(lock.plannerLabel || lock.plannerModelId || lock.label || lock.modelId);
    return p ? `Orchestrator · ${p}` : 'Orchestrator';
  }
  return trimText(lock.label || lock.modelId || (lock.modelValue !== null ? `#${lock.modelValue}` : ''));
}

function selectionSignature(sel) {
  if (!sel?.opt) return '';
  const o = sel.opt;
  const p = sel.isOrchestrator ? sel.plannerOpt : null;
  return `${sel.isOrchestrator ? '1' : '0'}|${lowerText(o.modelId)}|${o.value ?? ''}|${o.customLabel || ''}|${p ? `${lowerText(p.modelId)}:${p.value ?? ''}` : ''}`;
}

export function createSessionModelLockRuntime({
  rt,
  studioPrefs,
  modelApi,
  rpc = desktopRpc,
  showNotice = null,
  getLocation = null,
  getStore = null,
  now = Date.now,
} = {}) {
  let disposed = false;
  let applyingLock = false;
  let activeCid = '';
  let lastSyncedExecutorKey = '';
  let executorSyncInFlight = false;
  let subscribedStore = null;
  let unsubStore = null;
  let unsubPrefs = null;
  let restoreDispatch = null;
  const pendingPicks = new Map();

  const lockCache = new Map(); // cid -> { loaded: boolean, lock: object | null }
  const fetchInFlight = new Set();
  const restoredKeyByCid = new Map();
  const unavailableKeyByCid = new Map();

  function resolveLoc(snapshot) {
    if (isCallable(getLocation)) {
      try {
        const loc = getLocation();
        if (isRecord(loc)) return { pathname: asText(loc.pathname), search: loc.search ?? '' };
      } catch {}
    }
    if (isRecord(snapshot) && 'pathname' in snapshot) return { pathname: asText(snapshot.pathname), search: snapshot.search ?? '' };
    if (typeof location !== 'undefined' && location) return { pathname: asText(location.pathname), search: asText(location.search) };
    return { pathname: '', search: '' };
  }

  function resolveStore() {
    if (isCallable(getStore)) {
      try { return getStore() || null; } catch { return null; }
    }
    try {
      const resolver = rt?.projects?.resolveProjectsStoreAndBindings;
      return isCallable(resolver) ? (resolver()?.store || null) : null;
    } catch { return null; }
  }

  function notify(msg) {
    if (!msg) return;
    const fn = isCallable(showNotice) ? showNotice : rt?.projects?.showProjectsFloatingNotice;
    if (isCallable(fn)) {
      try { fn(msg); } catch {}
    }
  }

  function syncExecutorModel(api, previousAttempt = null) {
    if (disposed || executorSyncInFlight) return;
    const fn = rpc?.studio?.modelState?.setExecutor;
    if (!isCallable(fn)) return;
    const hostExecVal = studioPrefs?.getHostPref?.('orchestratorExecutorModel');
    const resolved = resolveSyncedExecutorModel({ hostExecVal, api, studioPrefs });
    if (!resolved?.modelId) return;
    const key = `${resolved.modelId}|${resolved.label}`;
    if (key === lastSyncedExecutorKey || key === previousAttempt) return;
    executorSyncInFlight = true;
    Promise.resolve().then(() => fn({ executorModelId: resolved.modelId, executorModelLabel: resolved.label }))
      .then((res) => {
        if (res?.ok) lastSyncedExecutorKey = key;
      })
      .catch(() => {})
      .finally(() => {
        executorSyncInFlight = false;
        if (!disposed) syncExecutorModel(modelApi?.discoverModelSelectorApi?.(), key);
      });
  }

  // One picker operation can dispatch planner and outer model synchronously.
  // Hold subscriber reconciliation until both actions have reached the reducer.
  function observePicker(store) {
    const original = store.dispatch;
    if (!isCallable(original)) return;
    function dispatch(action, ...args) {
      const payload = action?.payload;
      const planner = action?.type === 'modelSelection/orchestratorModelPicked';
      if (disposed || applyingLock || store !== subscribedStore || payload?.model == null ||
          (!planner && action.type !== 'modelSelection/modelPicked')) {
        return original.call(this, action, ...args);
      }
      let cid = payload.cascadeId || payload.conversationId;
      if (!cid && activeCid && hasWindow()) {
        // Unscoped draft actions only count during a concrete option activation.
        const event = window.event;
        if ((event?.type === 'click' || (event?.type === 'keydown' && event.key === 'Enter')) &&
            event.composedPath?.().some((node) => node?.matches?.(PICK_OPTION))) cid = activeCid;
      }
      if (!cid || isRemoteCascadeId(cid)) return original.call(this, action, ...args);
      let pick = pendingPicks.get(cid);
      if (!pick) {
        pick = {};
        pendingPicks.set(cid, pick);
        queueMicrotask(() => {
          if (disposed || pendingPicks.get(cid) !== pick) return;
          pendingPicks.delete(cid);
          const api = modelApi?.discoverModelSelectorApi?.();
          const sel = readCurrentConversationModelSelection({ cid, store, api, modelApi });
          if (sel?.origin !== 'conversation') return;
          if (pick.model && (String(sel.opt.value) !== String(pick.model.model) ||
              trimText(sel.opt.customLabel) !== trimText(pick.model.customLabel))) return;
          if (pick.planner && (!sel.isOrchestrator || String(sel.plannerOpt?.value) !== String(pick.planner.model))) return;
          recordManualSelection(cid, sel);
        });
      }
      try {
        const result = original.call(this, action, ...args);
        pick[planner ? 'planner' : 'model'] = payload;
        return result;
      } catch (error) {
        pendingPicks.delete(cid);
        throw error;
      }
    }
    store.dispatch = dispatch;
    restoreDispatch = () => {
      if (store.dispatch === dispatch) store.dispatch = original;
    };
  }

  function ensureStoreSub(store) {
    if (disposed || subscribedStore === store) return;
    if (unsubStore) { try { unsubStore(); } catch {} unsubStore = null; }
    restoreDispatch?.();
    restoreDispatch = null;
    pendingPicks.clear();
    subscribedStore = store;
    if (!store) return;
    try { observePicker(store); } catch {}
    try {
      const unsub = store.subscribe?.(() => { if (!disposed) sync(); });
      if (isCallable(unsub)) unsubStore = unsub;
    } catch {}
  }

  async function fetchLockForCid(cid) {
    if (disposed || !cid || fetchInFlight.has(cid)) return;
    const getFn = rpc?.studio?.modelState?.get;
    if (!isCallable(getFn)) return;
    fetchInFlight.add(cid);
    const pending = { loaded: false };
    lockCache.set(cid, pending);
    try {
      const res = await getFn({ cascadeId: cid, seedFromTranscript: false });
      if (disposed || lockCache.get(cid) !== pending || !res?.ok || res.error ||
          (res.cascadeId && res.cascadeId !== cid) || (res.lock !== null && !isRecord(res.lock))) return;
      lockCache.set(cid, { loaded: true, lock: res.lock });
      if (activeCid === cid) sync();
    } catch {
      // Leave the unloaded entry retryable on the next sync.
    } finally { fetchInFlight.delete(cid); }
  }

  function computeLockSig(cid, lock) {
    return `${cid}|${selectionSignature({
      opt: { modelId: lock.modelId, value: lock.modelValue, customLabel: lock.customLabel },
      isOrchestrator: lock.isOrchestrator,
      plannerOpt: { modelId: lock.plannerModelId, value: lock.plannerValue },
    })}`;
  }

  async function persistLock(cid, lock, overwrite) {
    const setFn = rpc?.studio?.modelState?.setLock;
    if (!isCallable(setFn) || !cid || !lock) return;
    const pending = { loaded: false, saving: true };
    lockCache.set(cid, pending);
    unavailableKeyByCid.delete(cid);
    restoredKeyByCid.delete(cid);
    let res;
    try { res = await setFn({ cascadeId: cid, overwrite, lock }); } catch {}
    if (disposed || lockCache.get(cid) !== pending) return;
    if (!res?.ok || !res.lock) {
      lockCache.delete(cid);
      return;
    }
    lockCache.set(cid, { loaded: true, lock: res.lock });
    if (activeCid === cid) sync();
  }

  function recordManualSelection(cid, selectedInfo) {
    if (disposed || !cid || isRemoteCascadeId(cid) || !selectedInfo) return;
    pendingPicks.delete(cid);
    const selection = selectedInfo.opt ? selectedInfo : {
      opt: selectedInfo,
      isOrchestrator: selectedInfo.isOrchestrator,
      plannerOpt: selectedInfo.plannerValue != null || selectedInfo.plannerModelId ? {
        value: selectedInfo.plannerValue, modelId: selectedInfo.plannerModelId, label: selectedInfo.plannerLabel,
      } : null,
    };
    const lock = buildLockFromSelection(selection, 'manual', now());
    if (lock) persistLock(cid, lock, true);
  }

  function sync(locationHint = null) {
    if (disposed || applyingLock) return false;
    const store = resolveStore();
    ensureStoreSub(store);
    const api = modelApi?.discoverModelSelectorApi?.();
    syncExecutorModel(api);

    const cid = extractRouteCid(resolveLoc(locationHint).pathname);
    activeCid = cid;
    if (!cid || pendingPicks.has(cid)) return false;
    const cached = lockCache.get(cid);
    if (!cached?.loaded) {
      if (!cached?.saving) fetchLockForCid(cid);
      return false;
    }
    if (!api || !asList(api.modelOptions).length) return false;

    const curSel = readCurrentConversationModelSelection({ cid, store, api, modelApi });
    if (curSel?.origin !== 'conversation') return false;
    if (!cached.lock || cached.lock.source === 'init_transcript') {
      const initLock = buildLockFromSelection(curSel, 'init', now());
      if (initLock) persistLock(cid, initLock, false);
      return false;
    }

    const lockSig = computeLockSig(cid, cached.lock);
    if (isSelectionMatchingLock(curSel, cached.lock, modelApi)) {
      restoredKeyByCid.set(cid, lockSig);
      return false;
    }

    if (restoredKeyByCid.get(cid) === lockSig) return false;
    const target = resolveLockTargetOption(api, cached.lock, modelApi);
    const label = lockDisplayLabel(cached.lock);
    const zh = isZhUi();

    if (!target) {
      if (unavailableKeyByCid.get(cid) !== lockSig) {
        unavailableKeyByCid.set(cid, lockSig);
        notify(zh ? `锁定模型当前不可用：${label}` : `Locked model unavailable: ${label}`);
      }
      return false;
    }

    applyingLock = true;
    try {
      modelApi?.applyModelSelectionOption?.(api, target.opt, target.plannerOpt, cid);
    } catch {
      return false;
    } finally {
      applyingLock = false;
    }
    const actual = readCurrentConversationModelSelection({
      cid, store: resolveStore(), api: modelApi?.discoverModelSelectorApi?.(), modelApi,
    });
    if (!isSelectionMatchingLock(actual, cached.lock)) return false;
    restoredKeyByCid.set(cid, lockSig);
    notify(zh ? `已恢复锁定模型：${label}` : `Restored locked model: ${label}`);
    return true;
  }

  if (isCallable(studioPrefs?.subscribe)) {
    try {
      const unsub = studioPrefs.subscribe((_, reason) => {
        if (disposed) return;
        if (reason === 'host-pref' || reason === 'daemon-hydrate' || reason === 'import' || reason === 'reset-all') {
          lastSyncedExecutorKey = '';
        }
        sync();
      });
      if (isCallable(unsub)) unsubPrefs = unsub;
    } catch {}
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    restoreDispatch?.();
    pendingPicks.clear();
    if (unsubStore) { try { unsubStore(); } catch {} unsubStore = null; }
    subscribedStore = null;
    if (unsubPrefs) { try { unsubPrefs(); } catch {} unsubPrefs = null; }
    lockCache.clear();
    fetchInFlight.clear();
    restoredKeyByCid.clear();
    unavailableKeyByCid.clear();
  }

  return {
    topics: ['route', 'composer', 'prefs'],
    read: (snapshot) => (disposed ? null : resolveLoc(snapshot)),
    write: (snapshot, plan) => { if (!disposed) sync(plan || snapshot); },
    sync,
    recordManualSelection,
    dispose,
  };
}
