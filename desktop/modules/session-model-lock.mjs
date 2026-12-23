/**
 * Per-conversation model & thinking-effort lock + Orchestrator executor model sync.
 *
 * - Keeps `session-model-state.json` (via daemon RPC) synced with the resolved
 *   `orchestratorExecutorModel` ID so programmatic `CreateConversation` spawns
 *   match the Orchestrator executor even when a chat isn't in Orchestrator mode.
 * - Captures each local conversation's initial outer model & effort lock once,
 *   and restores it once after client restart/re-hydration without fighting
 *   Orchestrator internal plan <-> exec stage switches.
 * - For cross-device synced conversations (`rc~*`), reads the first valid step's
 *   model from the live trajectory slice (read-only, no disk write) to align display.
 */
import { isRemoteCascadeId } from '../../studio/shared/context-limit.mjs';
import { desktopRpc } from '../../studio/shared/rpc-client.mjs';
import { asList, asText, isArray, isCallable, isRecord, isString, lowerText, trimText } from '../core/env.mjs';
import { findTrajectorySlice } from '../core/trajectory-reader.mjs';

export const DEFAULT_EXECUTOR_MODEL_ID = 'gemini-4-neon-high';
const ROUTE_CID_RE = /^\/c\/([^/?#]+)/i;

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
  return cid || '';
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

function selectionSignature(sel) {
  if (!sel?.opt) return '';
  const o = sel.opt;
  const p = sel.isOrchestrator ? sel.plannerOpt : null;
  return `${sel.isOrchestrator ? '1' : '0'}|${lowerText(o.modelId)}|${o.value ?? ''}|${o.customLabel || ''}|${p ? `${lowerText(p.modelId)}:${p.value ?? ''}` : ''}`;
}

function extractRemoteModelLock(slice, api, modelApi) {
  const steps = slice?.stepsInSlice;
  if (!isArray(steps) || !steps.length) return null;
  const rawStart = Number(slice.startIndex ?? slice.stepOffset);
  const baseStart = Number.isFinite(rawStart) && rawStart >= 0 ? Math.floor(rawStart) : 0;
  const cleanRef = (v) => trimText(v).replace(/^models\//i, '');
  const splitRef = (s) => (s && !/\s/.test(s) ? { id: s, label: '' } : { id: '', label: s });
  const gms = asList(slice.generatorMetadatasInSlice);

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i], meta = step?.metadata;
    if (!step || step.type === 23 || step.step?.case === 'checkpoint' ||
        meta?.isSubagent || meta?.subagentCascadeId) continue;
    const abs = baseStart + i, rawIdx = Number(step.stepIndex);
    const stepIdx = Number.isFinite(rawIdx) && rawIdx >= 0 ? Math.floor(rawIdx) : abs;
    const execId = meta?.executionId || step.executionId || '';
    let gm = null;
    for (const entry of gms) {
      if (!entry) continue;
      const eid = entry.executionId || entry.metadata?.executionId;
      if (eid && execId) { if (eid === execId) { gm = entry; break; } continue; }
      const hit = (v) => v != null && (Number(v) === stepIdx || Number(v) === abs);
      if (hit(entry.stepIndex) || hit(entry.lastStepIndex) || entry.stepIndices?.some?.(hit)) gm = entry;
    }
    const planner = gm?.plannerConfig;
    const planModel = cleanRef(planner?.planModel || gm?.planModel);
    const modelName = cleanRef(planner?.modelName || meta?.modelUsage?.model || gm?.modelName);
    if (!planModel && !modelName) continue;
    const isOrchestrator = Boolean(planModel) || /orchestrator|编排器/i.test(modelName);
    const isOrchRef = /orchestrator|coordinator|编排器/i.test(modelName);
    const outer = splitRef(isOrchestrator
      ? (isOrchRef ? modelName : (asList(api?.modelOptions).find((o) => isUsableOpt(o) && isOrchOpt(o, modelApi))?.modelId || 'gemini-pro-orchestrator'))
      : modelName);
    const pl = isOrchestrator ? splitRef(planModel || (!isOrchRef ? modelName : '')) : { id: '', label: '' };
    return {
      isOrchestrator, modelId: outer.id, modelValue: null, label: outer.label, customLabel: '',
      plannerModelId: pl.id, plannerValue: null, plannerLabel: pl.label, source: 'remote',
    };
  }
  return null;
}

export function createSessionModelLockRuntime({
  rt,
  studioPrefs,
  modelApi,
  rpc = desktopRpc,
  getLocation = null,
  getStore = null,
  getTrajectorySlice = findTrajectorySlice,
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

  const lockCache = new Map(); // cid -> { loaded: boolean, lock: object | null }
  const fetchInFlight = new Set();
  const restoredKeyByCid = new Map();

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

  function ensureStoreSub(store) {
    if (disposed || subscribedStore === store) return;
    if (unsubStore) { try { unsubStore(); } catch {} unsubStore = null; }
    subscribedStore = store;
    if (!store) return;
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

  async function persistLock(cid, lock) {
    const setFn = rpc?.studio?.modelState?.setLock;
    if (!isCallable(setFn) || !cid || !lock) return;
    const pending = { loaded: false, saving: true };
    lockCache.set(cid, pending);
    restoredKeyByCid.delete(cid);
    let res;
    try { res = await setFn({ cascadeId: cid, overwrite: false, lock }); } catch {}
    if (disposed || lockCache.get(cid) !== pending) return;
    if (!res?.ok || !res.lock) {
      lockCache.delete(cid);
      return;
    }
    lockCache.set(cid, { loaded: true, lock: res.lock });
    if (activeCid === cid) sync();
  }

  function applyLockTarget(api, target, cid) {
    applyingLock = true;
    try {
      modelApi?.applyModelSelectionOption?.(api, target.opt, target.plannerOpt, cid);
      return true;
    } catch {
      return false;
    } finally {
      applyingLock = false;
    }
  }

  function sync(locationHint = null) {
    if (disposed || applyingLock) return false;
    const store = resolveStore();
    ensureStoreSub(store);
    const api = modelApi?.discoverModelSelectorApi?.();
    syncExecutorModel(api);

    const cid = extractRouteCid(resolveLoc(locationHint).pathname);
    activeCid = cid;
    if (!cid) return false;

    if (isRemoteCascadeId(cid)) {
      if (!api || !asList(api.modelOptions).length) return false;
      const slice = isCallable(getTrajectorySlice) ? getTrajectorySlice(cid, { requireCidMatch: true }) : null;
      const remoteLock = extractRemoteModelLock(slice, api, modelApi);
      const target = remoteLock && resolveLockTargetOption(api, remoteLock, modelApi);
      if (!target) return false;
      const lockSig = computeLockSig(cid, remoteLock);
      const curSel = readCurrentConversationModelSelection({ cid, store, api, modelApi });
      if (isSelectionMatchingLock(curSel, remoteLock)) { restoredKeyByCid.set(cid, lockSig); return false; }
      if (restoredKeyByCid.get(cid) === lockSig || !applyLockTarget(api, target, cid)) return false;
      restoredKeyByCid.set(cid, lockSig);
      return true;
    }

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
      if (initLock) persistLock(cid, initLock);
      return false;
    }

    const lockSig = computeLockSig(cid, cached.lock);
    if (isSelectionMatchingLock(curSel, cached.lock)) { restoredKeyByCid.set(cid, lockSig); return false; }
    if (restoredKeyByCid.get(cid) === lockSig) return false;
    const target = resolveLockTargetOption(api, cached.lock, modelApi);
    if (!target || !applyLockTarget(api, target, cid)) return false;
    const actual = readCurrentConversationModelSelection({
      cid, store: resolveStore(), api: modelApi?.discoverModelSelectorApi?.(), modelApi,
    });
    if (!isSelectionMatchingLock(actual, cached.lock)) return false;
    restoredKeyByCid.set(cid, lockSig);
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
    if (unsubStore) { try { unsubStore(); } catch {} unsubStore = null; }
    subscribedStore = null;
    if (unsubPrefs) { try { unsubPrefs(); } catch {} unsubPrefs = null; }
    lockCache.clear();
    fetchInFlight.clear();
    restoredKeyByCid.clear();
  }

  return {
    topics: ['route', 'composer', 'prefs'],
    read: (snapshot) => (disposed ? null : resolveLoc(snapshot)),
    write: (snapshot, plan) => { if (!disposed) sync(plan || snapshot); },
    sync,
    dispose,
  };
}
