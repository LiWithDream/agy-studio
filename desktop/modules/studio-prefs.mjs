/**
 * Studio and base UI preferences use the daemon's studio-prefs.json snapshot.
 * Host settings continue to use Antigravity's native prefStore.
 */
import { rpcReady } from '../core/ui-helpers.mjs';
import { loadJson, saveJson, findHostProvider, isPrefStore, asList, asText, isArray, isCallable, isFiniteNumber, isNumeric, isRecord, isString } from '../core/env.mjs';
import {
  setAttr, bindEvent, pageElements, reactFiberKey, readAttr, unbindEvent, writeAttr, ATTR_AG_CJK_SCALE,
  SEL_BUTTON_MODEL_SELECTOR_TRIGGER,
} from '../core/dom.mjs';
import { DEFAULT_STUDIO_PREFS, buildAutonomyProfilePatch, resolveAutonomyProfileState, sanitizeStudioPrefs } from '../../studio/shared/prefs-schema.mjs';
import { validateProjectHubPrefs } from '../../studio/shared/project-hub-schema.mjs';
import { desktopRpc } from '../../studio/shared/rpc-client.mjs';

export function createStudioPrefsRuntime({ initialPrefs, defaultPrefs, effortEffects, cfgMods, pendingHostSeed, desktop = globalThis.window?.__agyStudio, onQuotaDisplayChange } = {}) {
  const HOST_SEED_APPLIED_KEY = 'agy_host_seed_applied_v1';
  const MODEL_CATALOG_CACHE_KEY = 'agy_studio_model_catalog_v1';
  const EFFORT_EVENT = 'agy-capsule:effort-bar';
  const DEFAULTS = Object.assign({}, DEFAULT_STUDIO_PREFS, defaultPrefs || {});
  const sanitizeLocal = (raw) => sanitizeStudioPrefs(raw, DEFAULTS);
  const EFFORT_LOCAL_TO_PREF = {
    theme: 'effortTheme', geminiTheme: 'geminiTheme', claudeTheme: 'claudeTheme', codexTheme: 'codexTheme',
    ticks: 'effortTicks', orchestratorMode: 'orchestratorMode', orchestrator3dStyle: 'orchestrator3dStyle',
    orchestratorIcon: 'orchestratorIcon', motion: 'motionLevel',
  };
  const EFFORT_KEYS = Object.values(EFFORT_LOCAL_TO_PREF);
  const BASE_MODULE_DEFAULTS = {
    i18n: false, claudeUxStepUnfold: false, claudeUxCodeFold: true,
    claudeUxContextRing: true, claudeUxProjects: true, claudeUxCustomizations: true,
    claudeUxRecentSection: true,
  };
  let disposed = false, applyingSidecar = false, saveTimer = 0;
  let retryTimer = 0, hostSeedTimer = 0, cachedHostPrefStore = null;
  let toastListenersBound = false;
  const listeners = new Set();

  function cloneJson(v) { try { return JSON.parse(JSON.stringify(v)); } catch { return v; } }

  function applyDomEffects(cur) {
    const docRoot = typeof document === 'object' ? document.documentElement : null;
    if (!docRoot) return;
    const apply = (name, value) => setAttr(docRoot, 'data-agy-' + name, value);
    apply('show-thinking', cur.hideThinkingProse === false ? '1' : null);
    apply('collapse-tool-details', cur.collapseToolDetails === false ? '0' : null);
    apply('plan-mode-markers', cur.showPlanModeMarkers === false ? '0' : null);
    apply('phase-auto-fold', cur.phaseAutoFold === false ? '0' : null);
    apply('quarantine-eos-leaks', cur.quarantineEosLeaks === false ? '0' : null);
    apply('auto-fold-evidence', cur.autoFoldEvidence === false ? '0' : null);
    apply('motion', cur.motionLevel || 'full');
    apply('sb-cap', null);
    apply('sb-cap-per', null);
    apply('sb-cap-total', null);
    apply('sb-sort', null);
    apply('sb-sort-cd', null);
    const quotaDisplayMode = cur.quotaDisplayMode === 'remaining' ? 'remaining' : 'used';
    if (apply('quota-display', quotaDisplayMode)) { onQuotaDisplayChange?.(quotaDisplayMode); }
  }

  function deriveSidecarMotion(motionLevel) { return motionLevel === 'reduced' || motionLevel === 'off' ? 'fast' : 'full'; }

  function pushSidecarPrefs(cur) {
    if (!isCallable(effortEffects)) return;
    applyingSidecar = true;
    try {
      const sidecarPrefs = cur && typeof cur === 'object' ? { ...cur, effortMotion: deriveSidecarMotion(cur.motionLevel) } : cur;
      effortEffects().applySidecarPrefs(sidecarPrefs, window);
    } catch {} finally { applyingSidecar = false; }
  }

  let state = sanitizeLocal(initialPrefs || DEFAULTS);
  applyDomEffects(state);
  pushSidecarPrefs(state);

  let lastHub = state.projectHub;
  subscribe(() => {
    if (JSON.stringify(lastHub) !== JSON.stringify(state.projectHub)) {
      lastHub = state.projectHub;
      desktop?.projects?.syncProjectActivity?.();
    }
  });

  function notify(reason = 'change') {
    const snap = cloneJson(state);
    for (const fn of Array.from(listeners)) { try { fn(snap, reason); } catch {} }
  }

  let saveSeq = 0, localSeq = 0, resetEpoch = 0;
  let pendingPatch = null, pendingRetryPatch = null, pendingRetryFull = false;

  function isPlainObject(v) {
    if (!isRecord(v) || isArray(v)) return false;
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null || Object.getPrototypeOf(proto) === null;
  }

  function mergePendingPatch(base, incoming) {
    const out = isPlainObject(base) ? Object.assign({}, base) : {};
    if (!isPlainObject(incoming)) return out;
    for (const [k, v] of Object.entries(incoming)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype' || v === undefined) continue;
      if (k === 'updatedAt' && isNumeric(out.updatedAt) && isNumeric(v)) { out.updatedAt = Math.max(out.updatedAt, v); } else if (isPlainObject(v) && isPlainObject(out[k])) { out[k] = mergePendingPatch(out[k], v); } else if (isPlainObject(v)) { out[k] = mergePendingPatch({}, v); } else if (isArray(v)) { out[k] = cloneJson(v); } else { out[k] = v; }
    }
    return out;
  }

  function cancelPendingSave() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = 0; }
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = 0; }
    pendingPatch = null;
    pendingRetryPatch = null;
    pendingRetryFull = false;
  }

  function stripUiPrefsFields(obj) {
    if (!isRecord(obj)) return obj;
    const out = Object.assign({}, obj);
    delete out.uiModules;
    delete out.cjkFontScale;
    delete out.uiState;
    delete out.uiPrefsUpdatedAt;
    return out;
  }

  function applyConfirmedPrefs(res, seq, sentLocalSeq) {
    if (disposed || seq !== saveSeq || pendingPatch || sentLocalSeq !== localSeq) return;
    if (res && res.ok && res.prefs && typeof res.prefs === 'object') {
      const confirmed = sanitizeLocal(res.prefs);
      if (confirmed.projectHub.rev < state.projectHub.rev) confirmed.projectHub = state.projectHub;
      if (confirmed.updatedAt >= state.updatedAt) {
        const drifted =
          JSON.stringify(Object.assign({}, confirmed, { updatedAt: 0 })) !==
          JSON.stringify(Object.assign({}, state, { updatedAt: 0 }));
        state = confirmed;
        if (drifted) {
          applyDomEffects(state);
          pushSidecarPrefs(state);
          notify('daemon-confirm');
        }
      }
    }
  }

  function sendSaveRpc(payload, seq = ++saveSeq, sentLocalSeq = localSeq) {
    if (disposed || !rpcReady()) return;
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = 0; }
    const sentEpoch = resetEpoch;
    const isPatchPayload = Boolean(payload && typeof payload === 'object' && !payload.replace && !payload.reset);
    desktopRpc.studio.prefs .save(payload)
      .then((res) => {
        if (disposed) return;
        if (res?.error === 'unknown_action') return;
        if (!res || !res.ok) {
          if (seq !== saveSeq || pendingPatch) {
            if (sentEpoch === resetEpoch) {
              if (isPatchPayload && pendingPatch) { pendingPatch = mergePendingPatch(payload, pendingPatch); } else if (!isPatchPayload) {
                pendingRetryFull = true;
                if (!pendingPatch && !saveTimer) { scheduleDaemonSave({}, true); }
              }
            }
            return;
          }
          if (sentEpoch === resetEpoch) {
            if (isPatchPayload) { pendingRetryPatch = payload; } else { pendingRetryFull = true; }
          }
          if (retryTimer) clearTimeout(retryTimer);
          retryTimer = setTimeout(() => {
            retryTimer = 0;
            if (!disposed && seq === saveSeq && !pendingPatch && rpcReady()) {
              pendingRetryPatch = null;
              pendingRetryFull = false;
              const retryPayload = isPatchPayload
                ? payload
                : { replace: true, prefs: stripUiPrefsFields(state), updatedAt: state.updatedAt };
              desktopRpc.studio.prefs.save(retryPayload).then((retryRes) => {
                if (disposed) return;
                if (!retryRes || !retryRes.ok) {
                  if (sentEpoch === resetEpoch) {
                    if (isPatchPayload) pendingRetryPatch = mergePendingPatch(retryPayload, pendingRetryPatch || {});
                    else pendingRetryFull = true;
                  }
                  return;
                }
                applyConfirmedPrefs(retryRes, seq, sentLocalSeq);
              });
            }
          }, 450);
          return;
        }
        if (seq !== saveSeq) return;
        pendingRetryPatch = null;
        pendingRetryFull = false;
        applyConfirmedPrefs(res, seq, sentLocalSeq);
      });
  }

  function flushPendingSave(seq) {
    if (disposed || seq !== saveSeq || (!pendingPatch && !pendingRetryFull)) return;
    const payload = pendingRetryFull
      ? { replace: true, prefs: stripUiPrefsFields(state), updatedAt: state.updatedAt }
      : pendingPatch;
    const sentLocalSeq = localSeq;
    pendingPatch = null;
    pendingRetryFull = false;
    sendSaveRpc(payload, seq, sentLocalSeq);
  }

  function scheduleDaemonSave(payload, immediate = false) {
    const seq = ++saveSeq;
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = 0; }
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = 0; }
    if (pendingRetryFull) { pendingRetryPatch = null; } else if (pendingRetryPatch) {
      pendingPatch = mergePendingPatch(pendingRetryPatch, pendingPatch || {});
      pendingRetryPatch = null;
    }
    pendingPatch = mergePendingPatch(pendingPatch, payload);
    if (immediate) { flushPendingSave(seq); return; }
    saveTimer = setTimeout(() => { saveTimer = 0; flushPendingSave(seq); }, 60);
  }

  function hasEffortChanges(obj) { return EFFORT_KEYS.some((k) => k in obj); }

  function get() { return state; }

  function syncCodexPluginIfChanged(prevEnabled, nextEnabled) {
    if (Boolean(prevEnabled) === Boolean(nextEnabled) || !rpcReady()) { return; }
    desktopRpc.codex.plugin.sync({ remove: !nextEnabled });
  }

  function patch(partial, { skipDaemon = false, immediate = false, reason = 'patch' } = {}) {
    if (!isRecord(partial)) return state;
    const prevCodexPluginEnabled = Boolean(state.codexPluginEnabled);
    const rawPatch = Object.assign({}, partial);
    if (Object.hasOwn(rawPatch, 'projectHub')) {
      const hub = validateProjectHubPrefs(rawPatch.projectHub);
      if (!hub || hub.rev <= state.projectHub.rev) return state;
      rawPatch.projectHub = hub;
      immediate = true;
    }
    const nextTs = Math.max(Date.now(), (state.updatedAt || 0) + 1);
    const next = sanitizeLocal(Object.assign({}, state, rawPatch, { updatedAt: nextTs }));
    localSeq += 1;
    state = next;
    applyDomEffects(state);
    if (hasEffortChanges(rawPatch)) pushSidecarPrefs(state);
    notify(reason);
    if (!skipDaemon) {
      scheduleDaemonSave(Object.assign({}, rawPatch, { updatedAt: nextTs }), immediate);
      if ('codexPluginEnabled' in rawPatch && typeof rawPatch.codexPluginEnabled === 'boolean') {
        syncCodexPluginIfChanged(prevCodexPluginEnabled, next.codexPluginEnabled);
      }
    }
    return state;
  }

  function applyAutonomyProfile(profile, opts = {}) {
    const profilePatch = buildAutonomyProfilePatch(profile, state);
    return patch(profilePatch, { ...opts, reason: opts.reason || 'profile' });
  }

  function resetAutonomyProfile(opts = {}) {
    return applyAutonomyProfile(state.autonomyProfile || 'guarded', { ...opts, reason: opts.reason || 'profile-reset' });
  }

  function getAutonomyProfileState() { return resolveAutonomyProfileState(state); }

  function replaceAll(nextRaw, { reason = 'replace' } = {}) {
    const prevCodexPluginEnabled = Boolean(state.codexPluginEnabled);
    const nextTs = Math.max(Date.now(), (state.updatedAt || 0) + 1);
    const next = sanitizeLocal(Object.assign({}, nextRaw || {}, { updatedAt: nextTs }));
    if (next.projectHub.rev <= state.projectHub.rev) next.projectHub = state.projectHub;
    localSeq += 1;
    resetEpoch += 1;
    cancelPendingSave();
    state = next;
    applyDomEffects(state);
    pushSidecarPrefs(state);
    notify(reason);
    sendSaveRpc({ replace: true, prefs: next, updatedAt: nextTs });
    syncCodexPluginIfChanged(prevCodexPluginEnabled, next.codexPluginEnabled);
    return state;
  }

  function reset({ reason = 'reset' } = {}) {
    const prevCodexPluginEnabled = Boolean(state.codexPluginEnabled);
    const nextTs = Math.max(Date.now(), (state.updatedAt || 0) + 1);
    localSeq += 1;
    resetEpoch += 1;
    cancelPendingSave();
    state = sanitizeLocal(
      Object.assign({}, DEFAULTS, {
        hiddenModels: [], codexRelayAllowedRepos: [],
        defaultTierByFamily: Object.assign({}, DEFAULTS.defaultTierByFamily), updatedAt: nextTs,
      })
    );
    applyDomEffects(state);
    pushSidecarPrefs(state);
    notify(reason);
    sendSaveRpc({ reset: true, updatedAt: nextTs });
    syncCodexPluginIfChanged(prevCodexPluginEnabled, state.codexPluginEnabled);
    return state;
  }

  async function resetAll() {
    reset({ reason: 'reset-all' });
    for (const [k, defVal] of Object.entries(BASE_MODULE_DEFAULTS)) { setBaseModule(k, defVal); }
    setCjkScale('95');
    const hostOk = await setHostPref('verboseConversationSteps', false);
    notify('reset-all');
    return { ok: true, hostOk };
  }

  function subscribe(fn) {
    if (!isCallable(fn)) return () => {};
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  // Bidirectional sync when user edits Effort Bar settings via its right-click menu
  function onSidecarEffortEvent(event) {
    if (disposed || applyingSidecar) return;
    const detail = event?.detail;
    if (!isRecord(detail)) return;
    const delta = {};
    for (const [localKey, prefKey] of Object.entries(EFFORT_LOCAL_TO_PREF)) {
      if (!(localKey in detail)) continue;
      if (localKey === 'motion') {
        const nextMotion =
          detail.motion === 'fast' ? state.motionLevel === 'off' ? 'off' : 'reduced' : detail.motion === 'full' ? 'full' : null;
        if (nextMotion && nextMotion !== state.motionLevel) { delta[prefKey] = nextMotion; }
        continue;
      }
      if (detail[localKey] !== state[prefKey]) { delta[prefKey] = detail[localKey]; }
    }
    if (Object.keys(delta).length > 0) { patch(delta, { reason: 'effort-sidecar' }); }
  }
  if (typeof window === 'object' && isCallable(window?.addEventListener)) {
    bindEvent(window, EFFORT_EVENT, onSidecarEffortEvent);
    toastListenersBound = true;
  }

  // Pull latest daemon snapshot once shortly after boot in case another tab saved recently
  let hydrateTimer = 0;
  function hydrateFromDaemon() {
    if (disposed || !rpcReady()) return;
    const startLocalSeq = localSeq, startSaveSeq = saveSeq;
    desktopRpc.studio.prefs .get()
      .then((res) => {
        if (disposed || !res || !res.ok || !res.prefs) return;
        if (pendingPatch || localSeq !== startLocalSeq || saveSeq !== startSaveSeq) return;
        if (pendingRetryPatch || pendingRetryFull) return;
        const remote = sanitizeLocal(res.prefs);
        if (remote.projectHub.rev < state.projectHub.rev) remote.projectHub = state.projectHub;
        if (JSON.stringify(remote) === JSON.stringify(state)) return;
        localSeq += 1;
        state = remote;
        applyDomEffects(state);
        pushSidecarPrefs(state);
        notify('daemon-hydrate');
      });
  }
  if (typeof window === 'object' && window) {
    hydrateTimer = setTimeout(() => { hydrateTimer = 0; hydrateFromDaemon(); }, 350);
  }

  // One-time fresh-install host preference seed applied via Antigravity's native React prefStore
  // (never by editing ~/.gemini/config/config.json on disk).
  let hostSeedAttempts = 0;
  function getHostSeedToken() { return String((pendingHostSeed && pendingHostSeed.createdAt) || '1'); }
  function markHostSeedAppliedLocal(seedToken) {
    try { if (typeof localStorage === 'object' && localStorage) { localStorage.setItem(HOST_SEED_APPLIED_KEY, seedToken); } } catch {}
  }
  function wasHostSeedAppliedLocal(seedToken) {
    try { return typeof localStorage === 'object' && localStorage && localStorage.getItem(HOST_SEED_APPLIED_KEY) === seedToken; } catch { return false; }
  }
  function clearPendingHostSeedRemote() { if (!disposed && rpcReady()) { desktopRpc.studio.hostSeed.clear(); } }
  function applyPendingHostSeedOnce() {
    if (disposed || !pendingHostSeed || typeof pendingHostSeed !== 'object') return;
    if (typeof pendingHostSeed.verboseConversationSteps !== 'boolean') return;
    const seedToken = getHostSeedToken();
    if (wasHostSeedAppliedLocal(seedToken)) { clearPendingHostSeedRemote(); return; }
    const store = discoverHostPrefStore();
    if (!store) {
      if (hostSeedAttempts < 8) {
        hostSeedAttempts += 1;
        hostSeedTimer = setTimeout(() => { hostSeedTimer = 0; applyPendingHostSeedOnce(); }, 600);
      }
      return;
    }
    if (getHostPref('verboseConversationSteps') === pendingHostSeed.verboseConversationSteps) {
      markHostSeedAppliedLocal(seedToken);
      clearPendingHostSeedRemote();
      return;
    }
    Promise.resolve(setHostPref('verboseConversationSteps', pendingHostSeed.verboseConversationSteps))
      .then((ok) => { if (ok) { markHostSeedAppliedLocal(seedToken); clearPendingHostSeedRemote(); } })
      .catch(() => {});
  }
  if (typeof window === 'object' && window && pendingHostSeed && typeof pendingHostSeed.verboseConversationSteps === 'boolean') {
    hostSeedTimer = setTimeout(() => { hostSeedTimer = 0; applyPendingHostSeedOnce(); }, 450);
  }

  // The mounted runtime owns feature effects and persistence. Standalone
  // settings views can still read the boot snapshot before a host is mounted.
  function getBaseState() {
    const current = desktop?.getState?.();
    if (current?.modules) return current;
    const modules = { ...BASE_MODULE_DEFAULTS };
    for (const key of Object.keys(modules)) {
      if (isRecord(cfgMods) && key in cfgMods) modules[key] = Boolean(cfgMods[key]);
      if (typeof state.uiModules?.[key] === 'boolean') modules[key] = state.uiModules[key];
    }
    const scale = readAttr(globalThis.document?.documentElement, ATTR_AG_CJK_SCALE);
    return { modules, cjkFontScale: [scale, state.cjkFontScale].find(validScale) || '95' };
  }

  function validScale(value) { return ['94.5', '95', '100'].includes(value); }

  function setBaseModule(key, enabled) {
    const value = Boolean(enabled);
    if (desktop?.setModule) desktop.setModule(key, value);
    else if (rpcReady()) desktopRpc.studio.uiPrefs.save({ updatedAt: Date.now(), modules: { [key]: value } }, { timeoutMs: 4000 });
    if (isRecord(state.uiModules)) { localSeq++; state = { ...state, uiModules: { ...state.uiModules, [key]: value } }; }
    notify('base-module');
    return true;
  }

  function setCjkScale(scale) {
    const writable = validScale(scale) && Object.hasOwn(state, 'cjkFontScale');
    if (desktop?.setCjkScale) desktop.setCjkScale(scale);
    else if (writable) {
      writeAttr(globalThis.document?.documentElement, ATTR_AG_CJK_SCALE, scale);
      if (rpcReady()) desktopRpc.studio.uiPrefs.save({ updatedAt: Date.now(), cjkFontScale: scale }, { timeoutMs: 4000 });
    } else return false;
    if (writable) { localSeq++; state = { ...state, cjkFontScale: scale }; }
    notify('cjk-scale');
    return true;
  }

  /* ---- Host Native React PrefStore Bridge ---- */

  function discoverHostPrefStore() {
    if (typeof window === 'object' && window?.__ag_test_pref_store && isPrefStore(window.__ag_test_pref_store)) {
      cachedHostPrefStore = window.__ag_test_pref_store;
      return cachedHostPrefStore;
    }
    if (isPrefStore(cachedHostPrefStore)) return cachedHostPrefStore;
    if (typeof document !== 'object') return null;
    const store = findHostProvider(700, value => isPrefStore(value) && value);
    if (store) cachedHostPrefStore = store;
    return store;
  }

  function getHostPref(key) {
    const store = discoverHostPrefStore();
    if (!store) return undefined;
    try { return store.getState().getPrefValue(key); } catch { return undefined; }
  }

  async function setHostPref(key, value) {
    const store = discoverHostPrefStore();
    if (!store) return false;
    try {
      const res = await store.getState().setPrefValue(key, value);
      if (res === false) return false;
      notify('host-pref');
      return true;
    } catch { return false; }
  }

  function getStepStreamMode() {
    const base = getBaseState(), hostVerbose = getHostPref('verboseConversationSteps');
    if (hostVerbose === true) return 'verbose';
    return base?.modules?.claudeUxStepUnfold === true ? 'inline' : 'compact';
  }

  async function setStepStreamMode(mode) {
    const nextMode = mode === 'expanded' ? 'inline' : mode;
    if (nextMode === 'compact') {
      const hostOk = await setHostPref('verboseConversationSteps', false);
      setBaseModule('claudeUxStepUnfold', false);
      notify('step-stream');
      return hostOk;
    }
    if (nextMode === 'verbose') {
      const hostOk = await setHostPref('verboseConversationSteps', true);
      if (!hostOk) return false;
      setBaseModule('claudeUxStepUnfold', true);
      notify('step-stream');
      return true;
    }
    const hostOk = await setHostPref('verboseConversationSteps', false);
    setBaseModule('claudeUxStepUnfold', true);
    notify('step-stream');
    return hostOk;
  }

  /* ---- Dynamic Account Model Catalog Discovery + Cache ---- */

  function getModelCatalog() {
    const tierRe = /^(.*?)\s*\((off|low|medium|high|extra|xhigh|max|minimal)(?:\s+thinking)?\)$/i;
    const isOrchestratorOpt = (opt) =>
      /^(gemini-pro-coordinator|gemini-pro-orchestrator(?:-.+)?)$/.test(opt?.modelId || '') ||
      /orchestrator|编排器/i.test(asText(opt?.label));
    const execSuffixRe = /-(off|minimal|low|med|medium|high|xhigh|extra|max)$/i;
    const TIER_RANK = { off: 0, minimal: 1, low: 2, medium: 3, high: 4, xhigh: 5, extra: 6, max: 7 };
    const execProvider = desktop || (typeof window === 'object' ? window?.__agyStudio : null);
    const execBaseLower = asList(execProvider?.getExecutorBaseIds?.()).map((s) => asText(s).trim().toLowerCase()).filter(Boolean);
    const execSet = execBaseLower.length > 0 ? new Set(execBaseLower) : null;
    const execRoleSig = execSet ? Array.from(execSet).sort().join(',') : '';
    const isExecutorOpt = (o) => {
      if (isOrchestratorOpt(o) || o.isCustom) return false;
      if (execSet) {
        const lower = asText(o.modelId).trim().toLowerCase();
        return Boolean(lower && (execSet.has(lower) || execSet.has(lower.replace(execSuffixRe, ''))));
      }
      const hay = `${o.label || ''} ${o.modelId || ''}`;
      return /\b(?:flash|sonnet|hydrogen|mini|haiku|oss)\b/i.test(hay) || (/\bneon\b/i.test(hay) && !/\b(?:xhigh|extra)\b/i.test(hay));
    };

    const sortGroupItemsAsc = (items) => {
      if (!isArray(items) || items.length <= 1) return asList(items);
      return items
        .map((item, idx) => {
          const t = isString(item?.tier) ? item.tier.toLowerCase() : '';
          return { item, idx, rank: t && Object.hasOwn(TIER_RANK, t) ? TIER_RANK[t] : 99 };
        })
        .sort((a, b) => a.rank - b.rank || a.idx - b.idx)
        .map((x) => x.item);
    };

    const sortOptionsByFamilyAndTierDesc = (list) => {
      if (!isArray(list) || list.length <= 1) return asList(list);
      const famOrder = new Map();
      return list
        .map((item, idx) => {
          const m = tierRe.exec(asText(item?.label));
          const famName = (m ? m[1] : asText(item?.label)).trim().toLowerCase();
          const tierKey = m ? m[2].toLowerCase() : '';
          if (!famOrder.has(famName)) famOrder.set(famName, famOrder.size);
          return { item, idx, famIdx: famOrder.get(famName), rank: tierKey && Object.hasOwn(TIER_RANK, tierKey) ? TIER_RANK[tierKey] : -1 };
        })
        .sort((a, b) => a.famIdx - b.famIdx || b.rank - a.rank || a.idx - b.idx)
        .map((x) => x.item);
    };
    const pickExecutors = (list) => sortOptionsByFamilyAndTierDesc(
      list.filter(isExecutorOpt).map((o) => ({ label: o.label, modelId: o.modelId || '', value: o.value }))
    );
    const triggers = typeof document === 'object' ? pageElements(SEL_BUTTON_MODEL_SELECTOR_TRIGGER) : [];
    let selector = null;
    for (const trig of triggers) {
      const fk = reactFiberKey(trig);
      for (let node = fk ? trig[fk] : null; node; node = node.return) {
        const p = node.memoizedProps;
        const cand = p?.value && typeof p.value === 'object' ? p.value : p;
        if (isCallable(cand?.setSelectedModel) && isArray(cand.modelOptions)) { selector = cand; break; }
      }
      if (selector) break;
    }

    if (!selector) {
      try {
        const parsed = loadJson(MODEL_CATALOG_CACHE_KEY);
        if (parsed && isArray(parsed?.families)) {
          const cachedItems = parsed.families.flatMap((g) => asList(g?.items)).filter((i) => i && isString(i.label) && i.label.trim());
          let cachedExecutors = asList(parsed.executors);
          const staleAuthCache = Boolean(execSet && parsed.execRoleSig !== execRoleSig);
          const staleLegacyColdCache = Boolean(!execSet && !parsed.execRoleSig && parsed.cacheVersion !== 2);
          if ((staleAuthCache || staleLegacyColdCache) && cachedItems.some((i) => isString(i.modelId) && i.modelId)) {
            cachedExecutors = pickExecutors(cachedItems);
            saveJson(MODEL_CATALOG_CACHE_KEY, { ...parsed, executors: cachedExecutors, execRoleSig, cacheVersion: 2 });
          } else if (staleAuthCache) {
            try { if (typeof localStorage === 'object' && localStorage) localStorage.removeItem(MODEL_CATALOG_CACHE_KEY); } catch {}
          }
          return {
            families: parsed.families.map((grp) => ({ ...grp, items: sortGroupItemsAsc(grp?.items) })),
            planners: sortOptionsByFamilyAndTierDesc(parsed.planners),
            executors: sortOptionsByFamilyAndTierDesc(cachedExecutors),
            orchestratorDefaultPlanner: parsed.orchestratorDefaultPlanner || null,
          };
        }
      } catch {}
      return { families: [], planners: [], executors: [], orchestratorDefaultPlanner: null };
    }
    const isUsableOpt = (o) => Boolean(o && !o.disabled && !o.isDisabled && o.isAvailable !== false && !o.isHidden);
    const usable = (selector.modelOptions || []).filter((o) => isUsableOpt(o) && isString(o.label) && o.label.trim());
    const famMap = new Map();
    for (const opt of usable) {
      if (isOrchestratorOpt(opt)) continue;
      const m = tierRe.exec(opt.label), famName = m ? m[1].trim() : opt.label.trim();
      let grp = famMap.get(famName);
      if (!grp) { grp = { name: famName, displayName: famName, items: [], isMultiTier: false, tagTitle: opt.tagTitle || '' }; famMap.set(famName, grp); }
      grp.items.push({ label: opt.label, tier: m ? m[2].toLowerCase() : null, value: opt.value, modelId: opt.modelId || '' });
    }
    const families = Array.from(famMap.values(), (grp) => {
      grp.isMultiTier = grp.items.filter((i) => Boolean(i.tier)).length >= 2;
      if (grp.isMultiTier) grp.items = sortGroupItemsAsc(grp.items);
      grp.displayName = grp.isMultiTier ? grp.name : grp.items[0].label;
      return grp;
    });
    const planners = sortOptionsByFamilyAndTierDesc(
      (selector.orchestratorPlanners || []).filter(isUsableOpt).map((o) => ({ label: o.label, modelId: o.modelId || '', value: o.value }))
    );
    const catalog = {
      families, planners, executors: pickExecutors(usable),
      orchestratorDefaultPlanner: selector.orchestratorDefaultPlanner
        ? { label: selector.orchestratorDefaultPlanner.label, value: selector.orchestratorDefaultPlanner.value }
        : null,
    };
    saveJson(MODEL_CATALOG_CACHE_KEY, { ...catalog, execRoleSig, cacheVersion: 2 });
    return catalog;
  }

  /* ---- Export / Import Full Config ---- */

  function exportConfig() {
    const base = getBaseState(), exportedBaseMods = {};
    for (const k of Object.keys(BASE_MODULE_DEFAULTS)) {
      if (k in (base.modules || {})) exportedBaseMods[k] = Boolean(base.modules[k]);
    }
    const orch = getHostPref('orchestratorModel'), exec = getHostPref('orchestratorExecutorModel');
    const verb = getHostPref('verboseConversationSteps'), hostPrefs = {};
    if (isNumeric(orch)) hostPrefs.orchestratorModel = orch;
    if (isNumeric(exec)) hostPrefs.orchestratorExecutorModel = exec;
    if (typeof verb === 'boolean') hostPrefs.verboseConversationSteps = verb;
    return {
      schema: 'agy-studio-config-v1', exportedAt: new Date().toISOString(), studioPrefs: cloneJson(state),
      baseModules: exportedBaseMods, cjkFontScale: base.cjkFontScale || '95', hostPrefs,
    };
  }

  const STANDALONE_PREF_EXCLUDE = new Set([
    'uiModules', 'cjkFontScale', 'uiState', 'uiPrefsUpdatedAt', 'updatedAt', 'schema', 'schemaVersion', 'installEpoch',
  ]);

  function extractStandaloneStudioPatch(raw) {
    const picked = {};
    let count = 0;
    for (const key of Object.keys(DEFAULTS)) {
      if (STANDALONE_PREF_EXCLUDE.has(key) || !Object.hasOwn(raw, key)) continue;
      const val = raw[key], defVal = DEFAULTS[key];
      if (
        (typeof defVal === 'boolean' && typeof val === 'boolean') || (isString(defVal) && isString(val)) ||
        (isNumeric(defVal) && isNumeric(val) && isFiniteNumber(val)) ||
        (isArray(defVal) && isArray(val)) ||
        (isPlainObject(defVal) && isPlainObject(val))
      ) { picked[key] = val; count += 1; }
    }
    return count > 0 ? picked : null;
  }

  async function importConfig(raw) {
    if (!isPlainObject(raw)) { return { ok: false, error: 'invalid_json' }; }
    const hasStudioPrefsProp = Object.hasOwn(raw, 'studioPrefs');
    if (hasStudioPrefsProp && !isPlainObject(raw.studioPrefs)) { return { ok: false, error: 'invalid_studio_prefs' }; }
    const isFullExport = raw.schema === 'agy-studio-config-v1' || hasStudioPrefsProp;
    const incomingStudio = hasStudioPrefsProp ? raw.studioPrefs : extractStandaloneStudioPatch(raw);
    if (!incomingStudio) return { ok: false, error: 'missing_studio_prefs' };
    if (isFullExport) { replaceAll(incomingStudio, { reason: 'import' }); } else { patch(incomingStudio, { reason: 'import', immediate: true }); }
    if (isPlainObject(raw.baseModules)) {
      for (const k of Object.keys(BASE_MODULE_DEFAULTS)) {
        if (typeof raw.baseModules[k] === 'boolean') { setBaseModule(k, raw.baseModules[k]); }
      }
    }
    if (isString(raw.cjkFontScale)) { setCjkScale(raw.cjkFontScale); }
    let hostOk = true;
    const failedHostKeys = [];
    if (isPlainObject(raw.hostPrefs)) {
      if (isNumeric(raw.hostPrefs.orchestratorModel) && isFiniteNumber(raw.hostPrefs.orchestratorModel)) {
        if (!(await setHostPref('orchestratorModel', raw.hostPrefs.orchestratorModel))) {
          hostOk = false;
          failedHostKeys.push('orchestratorModel');
        }
      }
      if (
        isNumeric(raw.hostPrefs.orchestratorExecutorModel) && isFiniteNumber(raw.hostPrefs.orchestratorExecutorModel)
      ) {
        if (!(await setHostPref('orchestratorExecutorModel', raw.hostPrefs.orchestratorExecutorModel))) {
          hostOk = false;
          failedHostKeys.push('orchestratorExecutorModel');
        }
      }
      if (typeof raw.hostPrefs.verboseConversationSteps === 'boolean') {
        if (!(await setHostPref('verboseConversationSteps', raw.hostPrefs.verboseConversationSteps))) {
          hostOk = false;
          failedHostKeys.push('verboseConversationSteps');
        }
      }
    }
    notify('import');
    return hostOk ? { ok: true, hostOk: true } : { ok: true, hostOk: false, failedHostKeys };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    cancelPendingSave();
    if (hydrateTimer) { clearTimeout(hydrateTimer); hydrateTimer = 0; }
    if (hostSeedTimer) { clearTimeout(hostSeedTimer); hostSeedTimer = 0; }
    if (toastListenersBound && typeof window === 'object' && window?.removeEventListener) {
      unbindEvent(window, EFFORT_EVENT, onSidecarEffortEvent);
      toastListenersBound = false;
    }
    listeners.clear();
    if (typeof window === 'object' && window && window.__agyStudioPrefs === api) { window.__agyStudioPrefs = null; }
  }

  const api = {
    get, patch, applyAutonomyProfile, resetAutonomyProfile, getAutonomyProfileState, replaceAll, reset, resetAll,
    subscribe, getBaseState, setBaseModule, setCjkScale, discoverHostPrefStore, getHostPref, setHostPref,
    getStepStreamMode, setStepStreamMode, getModelCatalog, exportConfig, importConfig, hydrateFromDaemon, sanitizeLocal,
    dispose, DEFAULTS,
  };
  if (typeof window === 'object' && window) { window.__agyStudioPrefs = api; }
  return api;
}
