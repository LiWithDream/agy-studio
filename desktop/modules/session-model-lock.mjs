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
import { SEL_BUTTON_MODEL_SELECTOR_TRIGGER } from '../core/dom.mjs';
import { asList, asText, hasDocument, isArray, isCallable, isRecord, isString, isZhUi, lowerText, trimText } from '../core/env.mjs';

export const DEFAULT_EXECUTOR_MODEL_ID = 'gemini-4-neon-high';
const ROUTE_CID_RE = /^\/c\/([^/?#]+)/i;
const MANUAL_INTENT_MS = 4000;
const NATIVE_MENU_MS = 10000;
const CAPSULE_PICKER_HIT_SEL = '[data-el="modelPicker"], .dk-model-options, .dk-model-sub, .dk-model-tiers, .dk-orch-slot, [data-ag-pd-model-trigger="true"]';
const NATIVE_MENU_HIT_SEL = '[role="listbox"], [role="menu"], [role="option"], [role="menuitem"], [role="menuitemradio"]';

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
  if (id && opt.modelId && lowerText(opt.modelId) === lowerText(id)) return true;
  if (value !== undefined && value !== null && value !== '' && opt.value !== undefined && String(opt.value) === String(value)) return true;
  if (label && opt.label && lowerText(opt.label) === lowerText(label)) return true;
  return false;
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
  const numVal = Number(hostExecVal);
  const pools = [];
  if (isArray(api?.modelOptions)) pools.push(...api.modelOptions.filter(isUsableOpt));
  try {
    const cat = studioPrefs?.getModelCatalog?.();
    if (isArray(cat?.executors)) pools.push(...cat.executors.filter(isUsableOpt));
    if (isArray(cat?.families)) {
      for (const fam of cat.families) {
        for (const item of asList(fam?.items)) {
          if (item && !item.disabled) pools.push(item);
        }
      }
    }
  } catch {}

  if (Number.isFinite(numVal) && numVal > 0) {
    const hit = pools.find((o) => o && o.value !== undefined && Number(o.value) === numVal);
    const modelId = trimText(hit?.modelId);
    if (modelId && modelId.toLowerCase() !== 'pro' && !/claude[-_\s]?opus|\bopus\b/i.test(modelId)) {
      return { modelId, label: trimText(hit?.label) || modelId, explicit: true };
    }
    return null;
  }

  const defExec = api?.orchestratorDefaultExecutor;
  const defId = trimText(defExec?.modelId);
  if (defId && defId.toLowerCase() !== 'pro' && !/claude[-_\s]?opus|\bopus\b/i.test(defId)) {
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

  let chosenOpt = null;
  if (cid && ms?.byConversation && isRecord(ms.byConversation[cid])) {
    const entry = ms.byConversation[cid];
    chosenOpt = allOpts.find((o) =>
      (entry.customLabel ? o.customLabel === entry.customLabel || o.label === entry.customLabel : true) &&
      o.value !== undefined && String(o.value) === String(entry.model)
    ) || null;
  }
  if (!chosenOpt && isRecord(api?.selectedModel) && !api.isReduxFallback) {
    chosenOpt = api.selectedModel;
  }
  if (!chosenOpt && isRecord(ms?.default)) {
    const def = ms.default;
    chosenOpt = allOpts.find((o) =>
      (def.customLabel ? o.customLabel === def.customLabel || o.label === def.customLabel : true) &&
      o.value !== undefined && String(o.value) === String(def.model)
    ) || null;
  }
  if (!chosenOpt && isRecord(api?.selectedModel)) {
    chosenOpt = api.selectedModel;
  }
  if (!chosenOpt) return null;

  const isOrchestrator = isOrchOpt(chosenOpt, modelApi);
  let plannerOpt = null;
  if (isOrchestrator) {
    const planners = isArray(api?.orchestratorPlanners) ? api.orchestratorPlanners.filter(isUsableOpt) : [];
    const pickVal = cid && ms?.orchestratorByConversation?.[cid] !== undefined
      ? ms.orchestratorByConversation[cid]
      : (ms?.orchestratorByConversation?.[''] !== undefined ? ms.orchestratorByConversation[''] : api?.orchestratorPick?.model);
    if (pickVal && pickVal !== 0) {
      plannerOpt = planners.find((p) => String(p.value) === String(pickVal)) || null;
    }
    if (!plannerOpt && isCallable(modelApi?.resolveActiveOrchestratorPlanner) && planners.length) {
      plannerOpt = modelApi.resolveActiveOrchestratorPlanner(api, planners) || null;
    }
    if (!plannerOpt && isRecord(api?.orchestratorDefaultPlanner)) {
      plannerOpt = api.orchestratorDefaultPlanner;
    }
  }
  return { opt: chosenOpt, isOrchestrator, plannerOpt };
}

export function buildLockFromSelection(selection, source = 'init', nowMs = Date.now()) {
  if (!selection?.opt) return null;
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

export function resolveLockTargetOption(api, lock, modelApi, currentSelection = null) {
  if (!api || !lock) return null;
  const modelOpts = isArray(api.modelOptions) ? api.modelOptions.filter(isUsableOpt) : [];
  const customOpts = isArray(api.customModels) ? api.customModels.filter(isUsableOpt) : [];
  const allOpts = modelOpts.concat(customOpts);
  if (!allOpts.length) return null;

  const planners = isArray(api.orchestratorPlanners) ? api.orchestratorPlanners.filter(isUsableOpt) : [];
  const normLockLabel = normalizeLabelForMatch(lock.label);
  const normPlannerLabel = normalizeLabelForMatch(lock.plannerLabel || lock.label);

  // For legacy transcript-seeded locks: preserve Orchestrator mode when the chat is already orchestrated.
  if (lock.source === 'init_transcript' && !lock.isOrchestrator && currentSelection?.isOrchestrator) {
    const canonicalOrch = modelOpts.find((o) => isOrchOpt(o, modelApi));
    const plannerHit = planners.find((p) => sameModelOpt(p, lock.modelId, null, normLockLabel, ''));
    if (canonicalOrch && plannerHit) {
      return { opt: canonicalOrch, plannerOpt: plannerHit, isOrchestrator: true };
    }
  }

  if (lock.isOrchestrator) {
    const canonicalOrch = modelOpts.find((o) => isOrchOpt(o, modelApi));
    if (!canonicalOrch) return null;
    const pool = planners.length ? planners : allOpts.filter((o) => !isOrchOpt(o, modelApi));
    const plannerOpt = pool.find((p) => sameModelOpt(p, lock.plannerModelId || lock.modelId, lock.plannerValue, normPlannerLabel, '')) || null;
    if (!plannerOpt && (lock.plannerModelId || lock.plannerValue !== null || lock.plannerLabel)) {
      return null;
    }
    return { opt: canonicalOrch, plannerOpt, isOrchestrator: true };
  }

  const hit = allOpts.find((o) => sameModelOpt(o, lock.modelId, lock.modelValue, normLockLabel, lock.customLabel)) || null;
  return hit ? { opt: hit, plannerOpt: null, isOrchestrator: false } : null;
}

export function isSelectionMatchingLock(selection, lock, modelApi) {
  if (!selection?.opt || !lock) return false;
  if (lock.source === 'init_transcript' && !lock.isOrchestrator && selection.isOrchestrator && selection.plannerOpt) {
    const normLockLabel = normalizeLabelForMatch(lock.label);
    return sameModelOpt(selection.plannerOpt, lock.modelId, null, normLockLabel, '');
  }
  if (Boolean(selection.isOrchestrator) !== Boolean(lock.isOrchestrator)) return false;
  if (lock.isOrchestrator) {
    if (!selection.plannerOpt) return true;
    const normPlannerLabel = normalizeLabelForMatch(lock.plannerLabel || lock.label);
    return sameModelOpt(selection.plannerOpt, lock.plannerModelId || lock.modelId, lock.plannerValue, normPlannerLabel, '');
  }
  const normLockLabel = normalizeLabelForMatch(lock.label);
  return sameModelOpt(selection.opt, lock.modelId, lock.modelValue, normLockLabel, lock.customLabel);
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
  let sawHome = false;
  let activeCid = '';
  let manualIntentUntil = 0;
  let nativeMenuOpenUntil = 0;
  let lastSyncedExecutorKey = '';
  let executorSyncInFlight = false;
  let subscribedStore = null;
  let unsubStore = null;
  let unsubPrefs = null;
  let listenersBound = false;

  const lockCache = new Map(); // cid -> { loaded: boolean, lock: object | null, fromHome: boolean }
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

  function syncExecutorModel(api) {
    if (disposed || executorSyncInFlight) return;
    const fn = rpc?.studio?.modelState?.setExecutor;
    if (!isCallable(fn)) return;
    const hostExecVal = studioPrefs?.getHostPref?.('orchestratorExecutorModel');
    const resolved = resolveSyncedExecutorModel({ hostExecVal, api, studioPrefs });
    if (!resolved?.modelId) return;
    const key = `${resolved.modelId}|${resolved.label}`;
    if (key === lastSyncedExecutorKey) return;
    executorSyncInFlight = true;
    Promise.resolve(fn({ executorModelId: resolved.modelId, executorModelLabel: resolved.label }))
      .then((res) => {
        if (res?.ok) lastSyncedExecutorKey = key;
      })
      .catch(() => {})
      .finally(() => { executorSyncInFlight = false; });
  }

  function ensureStoreSub(store) {
    if (disposed || !store || !isCallable(store.subscribe) || subscribedStore === store) return;
    if (unsubStore) { try { unsubStore(); } catch {} unsubStore = null; }
    subscribedStore = store;
    try {
      const unsub = store.subscribe(() => { if (!disposed) sync(); });
      if (isCallable(unsub)) unsubStore = unsub;
    } catch { subscribedStore = null; }
  }

  function fetchLockForCid(cid, fromHome) {
    if (disposed || !cid || fetchInFlight.has(cid)) return;
    const getFn = rpc?.studio?.modelState?.get;
    if (!isCallable(getFn)) return;
    fetchInFlight.add(cid);
    Promise.resolve(getFn({ cascadeId: cid, seedFromTranscript: !fromHome }))
      .then((res) => {
        if (disposed) return;
        const lock = res?.ok && isRecord(res.lock) ? res.lock : null;
        lockCache.set(cid, { loaded: true, lock, fromHome });
        if (activeCid === cid) sync();
      })
      .catch(() => {
        if (!disposed) lockCache.set(cid, { loaded: true, lock: null, fromHome });
      })
      .finally(() => { fetchInFlight.delete(cid); });
  }

  function computeLockSig(cid, lock) {
    return `${cid}|${selectionSignature({
      opt: { modelId: lock.modelId, value: lock.modelValue, customLabel: lock.customLabel },
      isOrchestrator: lock.isOrchestrator,
      plannerOpt: { modelId: lock.plannerModelId, value: lock.plannerValue },
    })}`;
  }

  function persistLock(cid, lock, overwrite) {
    const setFn = rpc?.studio?.modelState?.setLock;
    if (!isCallable(setFn) || !cid || !lock) return;
    lockCache.set(cid, { loaded: true, lock, fromHome: false });
    unavailableKeyByCid.delete(cid);
    restoredKeyByCid.set(cid, computeLockSig(cid, lock));
    Promise.resolve(setFn({ cascadeId: cid, overwrite, lock }))
      .then((res) => {
        if (!disposed && res?.ok && res.lock) {
          lockCache.set(cid, { loaded: true, lock: res.lock, fromHome: false });
          restoredKeyByCid.set(cid, computeLockSig(cid, res.lock));
        }
      })
      .catch(() => {});
  }

  function recordManualSelection(cid, selectedInfo = null) {
    if (disposed || !cid || isRemoteCascadeId(cid)) return;
    const store = resolveStore();
    const api = modelApi?.discoverModelSelectorApi?.();
    const sel = readCurrentConversationModelSelection({ cid, store, api, modelApi });
    const lock = sel
      ? buildLockFromSelection(sel, 'manual', now())
      : (selectedInfo && (selectedInfo.modelId || selectedInfo.label)
        ? {
            isOrchestrator: Boolean(selectedInfo.isOrchestrator),
            modelId: trimText(selectedInfo.modelId),
            modelValue: selectedInfo.value ?? null,
            label: trimText(selectedInfo.label),
            customLabel: trimText(selectedInfo.customLabel),
            plannerModelId: trimText(selectedInfo.plannerModelId),
            plannerValue: selectedInfo.plannerValue ?? null,
            plannerLabel: trimText(selectedInfo.plannerLabel),
            source: 'manual',
            updatedAt: Math.floor(now()),
          }
        : null);
    if (lock) persistLock(cid, lock, true);
  }

  function onUserInteract(event) {
    if (disposed || !activeCid) return;
    const path = isCallable(event?.composedPath) ? event.composedPath() : [];
    const curNow = now();
    for (const node of path) {
      if (!node || typeof node.matches !== 'function') continue;
      if (node.matches(SEL_BUTTON_MODEL_SELECTOR_TRIGGER)) {
        nativeMenuOpenUntil = curNow + NATIVE_MENU_MS;
        manualIntentUntil = curNow + MANUAL_INTENT_MS;
        return;
      }
      if (node.matches(CAPSULE_PICKER_HIT_SEL)) {
        manualIntentUntil = curNow + MANUAL_INTENT_MS;
        return;
      }
      if (curNow <= nativeMenuOpenUntil && node.matches(NATIVE_MENU_HIT_SEL)) {
        manualIntentUntil = curNow + MANUAL_INTENT_MS;
        return;
      }
    }
  }

  function bindListeners() {
    if (listenersBound || !hasDocument()) return;
    listenersBound = true;
    document.addEventListener('pointerdown', onUserInteract, true);
    document.addEventListener('keydown', onUserInteract, true);
  }

  function sync(locationHint = null) {
    if (disposed || applyingLock) return false;
    bindListeners();

    const store = resolveStore();
    if (store) ensureStoreSub(store);
    const api = modelApi?.discoverModelSelectorApi?.();
    syncExecutorModel(api);

    const loc = resolveLoc(locationHint);
    const pathname = asText(loc.pathname);
    if (pathname === '/' || pathname === '') {
      sawHome = true;
      activeCid = '';
      manualIntentUntil = 0;
      nativeMenuOpenUntil = 0;
      return false;
    }

    const cid = extractRouteCid(pathname);
    if (!cid) {
      activeCid = '';
      return false;
    }

    if (cid !== activeCid) {
      const fromHome = sawHome;
      sawHome = false;
      activeCid = cid;
      manualIntentUntil = 0;
      nativeMenuOpenUntil = 0;
      if (!lockCache.has(cid)) {
        fetchLockForCid(cid, fromHome);
        return false;
      }
    }

    const cached = lockCache.get(cid);
    if (!cached?.loaded) return false;
    if (!api || !isArray(api.modelOptions) || api.modelOptions.length === 0) return false;

    const curSel = readCurrentConversationModelSelection({ cid, store, api, modelApi });
    if (!curSel) return false;

    const curNow = now();
    if (!cached.lock) {
      const initLock = buildLockFromSelection(curSel, 'init', curNow);
      if (initLock) persistLock(cid, initLock, false);
      return false;
    }

    const lockSig = computeLockSig(cid, cached.lock);
    if (isSelectionMatchingLock(curSel, cached.lock, modelApi)) {
      restoredKeyByCid.set(cid, lockSig);
      return false;
    }

    // Explicit user interaction wins and updates the conversation lock.
    if (curNow <= manualIntentUntil) {
      manualIntentUntil = 0;
      const manualLock = buildLockFromSelection(curSel, 'manual', curNow);
      if (manualLock) persistLock(cid, manualLock, true);
      return false;
    }

    const target = resolveLockTargetOption(api, cached.lock, modelApi, curSel);
    const label = lockDisplayLabel(cached.lock);
    const zh = isZhUi();

    if (!target) {
      if (unavailableKeyByCid.get(cid) !== lockSig) {
        unavailableKeyByCid.set(cid, lockSig);
        notify(zh ? `锁定模型当前不可用：${label}` : `Locked model unavailable: ${label}`);
      }
      return false;
    }

    if (restoredKeyByCid.get(cid) === lockSig) return false;
    restoredKeyByCid.set(cid, lockSig);

    applyingLock = true;
    try {
      modelApi?.applyModelSelectionOption?.(api, target.opt, target.plannerOpt);
    } finally {
      applyingLock = false;
    }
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
    if (listenersBound && hasDocument()) {
      document.removeEventListener('pointerdown', onUserInteract, true);
      document.removeEventListener('keydown', onUserInteract, true);
      listenersBound = false;
    }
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
