/**
 * Unified runtime preferences store & 3-way synchronization center for MAGA (agy-studio).
 * Bridges:
 * 1. MAGA studioPrefs -> daemon RPC (`getStudioPrefs` / `saveStudioPrefs` -> studio-prefs.json) + local cache
 * 2. Anti-Claude base modules (`window.__agClaudeUxBridge` -> ui-prefs.json)
 * 3. Antigravity host native React `prefStore` (`orchestratorModel`, `orchestratorExecutorModel`, `verboseConversationSteps`)
 */

import {
  DEFAULT_STUDIO_PREFS,
  buildAutonomyProfilePatch,
  resolveAutonomyProfileState,
  sanitizeStudioPrefs,
} from '../shared/prefs-schema.mjs';
import { desktopRpc } from '../shared/rpc-client.mjs';

export function createStudioPrefsRuntime({ initialPrefs, defaultPrefs, effortEffects, cfgMods, pendingHostSeed } = {}) {
  const PREFS_CACHE_KEY = 'agy_studio_prefs_cache_v1';
  const HOST_SEED_APPLIED_KEY = 'agy_host_seed_applied_v1';
  const MODEL_CATALOG_CACHE_KEY = 'agy_studio_model_catalog_v1';
  const EFFORT_STORAGE_KEY = 'agy-capsule.effort-bar.v1';
  const MODS_STORAGE_KEY = 'ag_claude_ux_modules_v1';
  const EFFORT_EVENT = 'agy-capsule:effort-bar';

  const DEFAULTS = Object.assign({}, DEFAULT_STUDIO_PREFS, defaultPrefs || {});
  const sanitizeLocal = (raw) => sanitizeStudioPrefs(raw, DEFAULTS);
  const EFFORT_KEYS = [
    'effortTheme',
    'geminiTheme',
    'claudeTheme',
    'codexTheme',
    'effortTicks',
    'orchestratorMode',
    'orchestrator3dStyle',
    'orchestratorIcon',
    'motionLevel',
  ];
  const EFFORT_LOCAL_TO_PREF = {
    theme: 'effortTheme',
    geminiTheme: 'geminiTheme',
    claudeTheme: 'claudeTheme',
    codexTheme: 'codexTheme',
    ticks: 'effortTicks',
    orchestratorMode: 'orchestratorMode',
    orchestrator3dStyle: 'orchestrator3dStyle',
    orchestratorIcon: 'orchestratorIcon',
    motion: 'motionLevel',
  };
  const BASE_MODULE_DEFAULTS = {
    i18n: false,
    claudeUxStepUnfold: true,
    claudeUxCodeFold: true,
    claudeUxHideSidebarProjects: false,
    claudeUxContextRing: true,
    claudeUxProjects: true,
    claudeUxCustomizations: true,
  };
  let disposed = false;
  let applyingSidecar = false;
  let saveTimer = 0;
  let retryTimer = 0;
  let hostSeedTimer = 0;
  let cachedHostPrefStore = null;
  let toastListenersBound = false;
  const listeners = new Set();

  function cloneJson(v) {
    try {
      return JSON.parse(JSON.stringify(v));
    } catch {
      return v;
    }
  }

  function readLocalCache() {
    try {
      if (typeof localStorage !== 'object' || !localStorage) return null;
      const raw = localStorage.getItem(PREFS_CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? sanitizeLocal(parsed) : null;
    } catch {
      return null;
    }
  }

  function writeLocalCache(cur) {
    try {
      if (typeof localStorage !== 'object' || !localStorage) return;
      localStorage.setItem(PREFS_CACHE_KEY, JSON.stringify(cur));
    } catch {}
  }

  function applyDomEffects(cur) {
    const docRoot = typeof document === 'object' ? document.documentElement : null;
    if (!docRoot) return;
    if (cur.hideThinkingProse === false) {
      if (docRoot.getAttribute('data-agy-show-thinking') !== '1') {
        docRoot.setAttribute('data-agy-show-thinking', '1');
      }
    } else if (docRoot.hasAttribute('data-agy-show-thinking')) {
      docRoot.removeAttribute('data-agy-show-thinking');
    }
    if (cur.collapseToolDetails === false) {
      if (docRoot.getAttribute('data-agy-collapse-tool-details') !== '0') {
        docRoot.setAttribute('data-agy-collapse-tool-details', '0');
      }
    } else if (docRoot.hasAttribute('data-agy-collapse-tool-details')) {
      docRoot.removeAttribute('data-agy-collapse-tool-details');
    }
    if (cur.quarantineEosLeaks === false) {
      if (docRoot.getAttribute('data-agy-quarantine-eos-leaks') !== '0') {
        docRoot.setAttribute('data-agy-quarantine-eos-leaks', '0');
      }
    } else if (docRoot.hasAttribute('data-agy-quarantine-eos-leaks')) {
      docRoot.removeAttribute('data-agy-quarantine-eos-leaks');
    }
    const motionVal = cur.motionLevel || 'full';
    if (docRoot.getAttribute('data-agy-motion') !== motionVal) {
      docRoot.setAttribute('data-agy-motion', motionVal);
    }
    const sbCapOn = cur.sidebarProjectCapEnabled !== false ? '1' : '0';
    const sbCapPer = String(cur.sidebarProjectMaxPerProject ?? 4);
    const sbCapTotal = String(cur.sidebarProjectMaxTotal ?? 8);
    const sbSort = cur.sidebarProjectSortMode || 'recent';
    const sbSortCd = String(cur.sidebarProjectSortCooldownSec ?? 300);
    const sbCapChanged =
      docRoot.getAttribute('data-agy-sb-cap') !== sbCapOn ||
      docRoot.getAttribute('data-agy-sb-cap-per') !== sbCapPer ||
      docRoot.getAttribute('data-agy-sb-cap-total') !== sbCapTotal ||
      docRoot.getAttribute('data-agy-sb-sort') !== sbSort ||
      docRoot.getAttribute('data-agy-sb-sort-cd') !== sbSortCd;
    if (sbCapChanged) {
      docRoot.setAttribute('data-agy-sb-cap', sbCapOn);
      docRoot.setAttribute('data-agy-sb-cap-per', sbCapPer);
      docRoot.setAttribute('data-agy-sb-cap-total', sbCapTotal);
      docRoot.setAttribute('data-agy-sb-sort', sbSort);
      docRoot.setAttribute('data-agy-sb-sort-cd', sbSortCd);
      if (typeof window === 'object' && window && typeof window.dispatchEvent === 'function') {
        try {
          const Ctor = window.CustomEvent || (typeof CustomEvent === 'function' ? CustomEvent : null);
          if (Ctor) window.dispatchEvent(new Ctor('agy:sidebar-cap-prefs-changed'));
        } catch {}
      }
    }
    const quotaDisplayMode = cur.quotaDisplayMode === 'remaining' ? 'remaining' : 'used';
    if (docRoot.getAttribute('data-agy-quota-display') !== quotaDisplayMode) {
      docRoot.setAttribute('data-agy-quota-display', quotaDisplayMode);
      if (typeof window === 'object' && window && typeof window.dispatchEvent === 'function') {
        try {
          const Ctor = window.CustomEvent || (typeof CustomEvent === 'function' ? CustomEvent : null);
          if (Ctor) {
            window.dispatchEvent(new Ctor('agy:quota-display-mode-changed', { detail: { mode: quotaDisplayMode } }));
          }
        } catch {}
      }
    }
  }

  function deriveSidecarMotion(motionLevel) {
    return motionLevel === 'reduced' || motionLevel === 'off' ? 'fast' : 'full';
  }

  function pushSidecarPrefs(cur) {
    if (typeof effortEffects !== 'function') return;
    applyingSidecar = true;
    try {
      const sidecarPrefs =
        cur && typeof cur === 'object'
          ? { ...cur, effortMotion: deriveSidecarMotion(cur.motionLevel) }
          : cur;
      effortEffects().applySidecarPrefs(sidecarPrefs, window);
    } catch {} finally {
      applyingSidecar = false;
    }
  }

  // Hydrate initial state preferring whichever has newer updatedAt between daemon snapshot and local cache
  const initSanitized = sanitizeLocal(initialPrefs || DEFAULTS);
  const cachedSanitized = readLocalCache();
  let state =
    cachedSanitized && cachedSanitized.updatedAt > initSanitized.updatedAt
      ? cachedSanitized
      : initSanitized;
  writeLocalCache(state);
  applyDomEffects(state);

  // Sync effort sidecar on startup if no effort localStorage yet or daemon snapshot already carries saved state
  try {
    const hasEffortLocal = typeof localStorage === 'object' && localStorage && localStorage.getItem(EFFORT_STORAGE_KEY);
    if (!hasEffortLocal || state.updatedAt > 0) {
      pushSidecarPrefs(state);
    }
  } catch {}

  function notify(reason = 'change') {
    const snap = cloneJson(state);
    for (const fn of Array.from(listeners)) {
      try {
        fn(snap, reason);
      } catch {}
    }
  }

  let saveSeq = 0;
  let localSeq = 0;
  let resetEpoch = 0;
  let pendingPatch = null;
  let pendingRetryPatch = null;
  let pendingRetryFull = false;

  function isPlainObject(v) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
  }

  function mergePendingPatch(base, incoming) {
    const out = isPlainObject(base) ? Object.assign({}, base) : {};
    if (!isPlainObject(incoming)) return out;
    for (const [k, v] of Object.entries(incoming)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype' || v === undefined) continue;
      if (k === 'updatedAt' && typeof out.updatedAt === 'number' && typeof v === 'number') {
        out.updatedAt = Math.max(out.updatedAt, v);
      } else if (isPlainObject(v) && isPlainObject(out[k])) {
        out[k] = mergePendingPatch(out[k], v);
      } else if (isPlainObject(v)) {
        out[k] = mergePendingPatch({}, v);
      } else if (Array.isArray(v)) {
        out[k] = cloneJson(v);
      } else {
        out[k] = v;
      }
    }
    return out;
  }

  function cancelPendingSave() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = 0;
    }
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = 0;
    }
    pendingPatch = null;
    pendingRetryPatch = null;
    pendingRetryFull = false;
  }

  function stripUiPrefsFields(obj) {
    if (!obj || typeof obj !== 'object') return obj;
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
      if (confirmed.updatedAt >= state.updatedAt) {
        const drifted =
          JSON.stringify(Object.assign({}, confirmed, { updatedAt: 0 })) !==
          JSON.stringify(Object.assign({}, state, { updatedAt: 0 }));
        state = confirmed;
        writeLocalCache(state);
        if (drifted) {
          applyDomEffects(state);
          pushSidecarPrefs(state);
          notify('daemon-confirm');
        }
      }
    }
  }

  function sendSaveRpc(payload, seq = ++saveSeq, sentLocalSeq = localSeq) {
    if (disposed || !desktopRpc.isAvailable()) return;
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = 0;
    }
    const sentEpoch = resetEpoch;
    const isPatchPayload = Boolean(payload && typeof payload === 'object' && !payload.replace && !payload.reset);
    desktopRpc.studio.prefs
      .save(payload)
      .then((res) => {
        if (disposed) return;
        if (!res || !res.ok) {
          if (seq !== saveSeq || pendingPatch) {
            if (sentEpoch === resetEpoch) {
              if (isPatchPayload && pendingPatch) {
                pendingPatch = mergePendingPatch(payload, pendingPatch);
              } else if (!isPatchPayload) {
                pendingRetryFull = true;
                if (!pendingPatch && !saveTimer) {
                  scheduleDaemonSave({}, true);
                }
              }
            }
            return;
          }
          if (sentEpoch === resetEpoch) {
            if (isPatchPayload) {
              pendingRetryPatch = payload;
            } else {
              pendingRetryFull = true;
            }
          }
          if (retryTimer) clearTimeout(retryTimer);
          retryTimer = setTimeout(() => {
            retryTimer = 0;
            if (!disposed && seq === saveSeq && !pendingPatch && desktopRpc.isAvailable()) {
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
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = 0;
    }
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = 0;
    }
    if (pendingRetryFull) {
      pendingRetryPatch = null;
    } else if (pendingRetryPatch) {
      pendingPatch = mergePendingPatch(pendingRetryPatch, pendingPatch || {});
      pendingRetryPatch = null;
    }
    pendingPatch = mergePendingPatch(pendingPatch, payload);
    if (immediate) {
      flushPendingSave(seq);
      return;
    }
    saveTimer = setTimeout(() => {
      saveTimer = 0;
      flushPendingSave(seq);
    }, 60);
  }

  function hasEffortChanges(obj) {
    return EFFORT_KEYS.some((k) => k in obj);
  }

  function get() {
    return state;
  }

  function syncCodexPluginIfChanged(prevEnabled, nextEnabled) {
    if (Boolean(prevEnabled) === Boolean(nextEnabled) || !desktopRpc.isAvailable()) {
      return;
    }
    desktopRpc.codex.plugin.sync({ remove: !nextEnabled });
  }

  function patch(partial, { skipDaemon = false, immediate = false, reason = 'patch' } = {}) {
    if (!partial || typeof partial !== 'object') return state;
    const prevCodexPluginEnabled = Boolean(state.codexPluginEnabled);
    const rawPatch = Object.assign({}, partial);
    const nextTs = Math.max(Date.now(), (state.updatedAt || 0) + 1);
    const next = sanitizeLocal(Object.assign({}, state, rawPatch, { updatedAt: nextTs }));
    localSeq += 1;
    state = next;
    writeLocalCache(state);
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
    return applyAutonomyProfile(state.autonomyProfile || 'guarded', {
      ...opts,
      reason: opts.reason || 'profile-reset',
    });
  }

  function getAutonomyProfileState() {
    return resolveAutonomyProfileState(state);
  }

  function replaceAll(nextRaw, { reason = 'replace' } = {}) {
    const prevCodexPluginEnabled = Boolean(state.codexPluginEnabled);
    const nextTs = Math.max(Date.now(), (state.updatedAt || 0) + 1);
    // Pass raw object directly (without pre-spreading DEFAULTS) so legacy payloads missing
    // `autonomyProfile` undergo exact-match inference instead of being forced to `guarded`.
    const next = sanitizeLocal(Object.assign({}, nextRaw || {}, { updatedAt: nextTs }));
    localSeq += 1;
    resetEpoch += 1;
    cancelPendingSave();
    state = next;
    writeLocalCache(state);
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
        hiddenModels: [],
        codexRelayAllowedRepos: [],
        defaultTierByFamily: Object.assign({}, DEFAULTS.defaultTierByFamily),
        updatedAt: nextTs,
      })
    );
    writeLocalCache(state);
    applyDomEffects(state);
    pushSidecarPrefs(state);
    notify(reason);
    sendSaveRpc({ reset: true, updatedAt: nextTs });
    syncCodexPluginIfChanged(prevCodexPluginEnabled, state.codexPluginEnabled);
    return state;
  }

  async function resetAll() {
    reset({ reason: 'reset-all' });
    for (const [k, defVal] of Object.entries(BASE_MODULE_DEFAULTS)) {
      setBaseModule(k, defVal);
    }
    setCjkScale('95');
    await setHostPref('verboseConversationSteps', false);
    notify('reset-all');
    return true;
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  // Bidirectional sync when user edits Effort Bar settings via its right-click menu
  function onSidecarEffortEvent(event) {
    if (disposed || applyingSidecar) return;
    const detail = event?.detail;
    if (!detail || typeof detail !== 'object') return;
    const delta = {};
    for (const [localKey, prefKey] of Object.entries(EFFORT_LOCAL_TO_PREF)) {
      if (!(localKey in detail)) continue;
      if (localKey === 'motion') {
        const nextMotion =
          detail.motion === 'fast'
            ? state.motionLevel === 'off'
              ? 'off'
              : 'reduced'
            : detail.motion === 'full'
              ? 'full'
              : null;
        if (nextMotion && nextMotion !== state.motionLevel) {
          delta[prefKey] = nextMotion;
        }
        continue;
      }
      if (detail[localKey] !== state[prefKey]) {
        delta[prefKey] = detail[localKey];
      }
    }
    if (Object.keys(delta).length > 0) {
      patch(delta, { reason: 'effort-sidecar' });
    }
  }
  if (typeof window === 'object' && window && typeof window.addEventListener === 'function') {
    window.addEventListener(EFFORT_EVENT, onSidecarEffortEvent);
    toastListenersBound = true;
  }

  // Pull latest daemon snapshot once shortly after boot in case another tab saved recently
  let hydrateTimer = 0;
  function hydrateFromDaemon() {
    if (disposed || !desktopRpc.isAvailable()) return;
    const startLocalSeq = localSeq;
    const startSaveSeq = saveSeq;
    desktopRpc.studio.prefs
      .get()
      .then((res) => {
        if (disposed || !res || !res.ok || !res.prefs) return;
        if (pendingPatch || localSeq !== startLocalSeq || saveSeq !== startSaveSeq) return;
        const remote = sanitizeLocal(res.prefs);
        if (remote.updatedAt > state.updatedAt) {
          localSeq += 1;
          state = remote;
          writeLocalCache(state);
          applyDomEffects(state);
          pushSidecarPrefs(state);
          notify('daemon-hydrate');
        } else if (state.updatedAt > remote.updatedAt) {
          sendSaveRpc({ replace: true, prefs: stripUiPrefsFields(state), updatedAt: state.updatedAt });
        }
      });
  }
  if (typeof window === 'object' && window) {
    hydrateTimer = setTimeout(() => {
      hydrateTimer = 0;
      hydrateFromDaemon();
    }, 350);
  }

  // One-time fresh-install host preference seed applied via Antigravity's native React prefStore
  // (never by editing ~/.gemini/config/config.json on disk).
  let hostSeedAttempts = 0;
  function getHostSeedToken() {
    return String((pendingHostSeed && pendingHostSeed.createdAt) || '1');
  }
  function markHostSeedAppliedLocal(seedToken) {
    try {
      if (typeof localStorage === 'object' && localStorage) {
        localStorage.setItem(HOST_SEED_APPLIED_KEY, seedToken);
      }
    } catch {}
  }
  function wasHostSeedAppliedLocal(seedToken) {
    try {
      return typeof localStorage === 'object' && localStorage && localStorage.getItem(HOST_SEED_APPLIED_KEY) === seedToken;
    } catch {
      return false;
    }
  }
  function clearPendingHostSeedRemote() {
    if (!disposed && desktopRpc.isAvailable()) {
      desktopRpc.studio.hostSeed.clear();
    }
  }
  function applyPendingHostSeedOnce() {
    if (disposed || !pendingHostSeed || typeof pendingHostSeed !== 'object') return;
    if (typeof pendingHostSeed.verboseConversationSteps !== 'boolean') return;
    const seedToken = getHostSeedToken();
    if (wasHostSeedAppliedLocal(seedToken)) {
      clearPendingHostSeedRemote();
      return;
    }
    const store = discoverHostPrefStore();
    if (!store) {
      if (hostSeedAttempts < 8) {
        hostSeedAttempts += 1;
        hostSeedTimer = setTimeout(() => {
          hostSeedTimer = 0;
          applyPendingHostSeedOnce();
        }, 600);
      }
      return;
    }
    if (getHostPref('verboseConversationSteps') === pendingHostSeed.verboseConversationSteps) {
      markHostSeedAppliedLocal(seedToken);
      clearPendingHostSeedRemote();
      return;
    }
    Promise.resolve(setHostPref('verboseConversationSteps', pendingHostSeed.verboseConversationSteps))
      .then((ok) => {
        if (ok) {
          markHostSeedAppliedLocal(seedToken);
          clearPendingHostSeedRemote();
        }
      })
      .catch(() => {});
  }
  if (typeof window === 'object' && window && pendingHostSeed && typeof pendingHostSeed.verboseConversationSteps === 'boolean') {
    hostSeedTimer = setTimeout(() => {
      hostSeedTimer = 0;
      applyPendingHostSeedOnce();
    }, 450);
  }

  /* ---- Anti-Claude Base Bridge ---- */

  function getBaseState() {
    const bridge = typeof window === 'object' ? window.__agClaudeUxBridge : null;
    if (bridge && typeof bridge.getState === 'function') {
      try {
        const res = bridge.getState();
        if (res && res.modules) return res;
      } catch {}
    }
    const modules = Object.assign({}, BASE_MODULE_DEFAULTS);
    try {
      const cfg = cfgMods && typeof cfgMods === 'object' ? cfgMods : {};
      for (const k of Object.keys(modules)) {
        if (k in cfg) modules[k] = Boolean(cfg[k]);
      }
      if (state.uiModules && typeof state.uiModules === 'object') {
        for (const k of Object.keys(modules)) {
          if (typeof state.uiModules[k] === 'boolean') modules[k] = state.uiModules[k];
        }
      }
      const raw = typeof localStorage === 'object' && localStorage ? localStorage.getItem(MODS_STORAGE_KEY) : null;
      if (raw) {
        const parsed = JSON.parse(raw);
        for (const k of Object.keys(modules)) {
          if (typeof parsed?.[k] === 'boolean') modules[k] = parsed[k];
        }
      }
    } catch {}
    const scaleAttr = typeof document === 'object' ? document.documentElement?.getAttribute?.('data-ag-cjk-scale') : '';
    const stateScale = typeof state.cjkFontScale === 'string' ? state.cjkFontScale : '';
    const cjkFontScale =
      scaleAttr === '94.5' || scaleAttr === '95' || scaleAttr === '100'
        ? scaleAttr
        : stateScale === '94.5' || stateScale === '95' || stateScale === '100'
          ? stateScale
          : '95';
    return {
      modules,
      cjkFontScale,
    };
  }

  function setBaseModule(modKey, nextBool) {
    const val = Boolean(nextBool);
    const bridge = typeof window === 'object' ? window.__agClaudeUxBridge : null;
    if (bridge && typeof bridge.setModule === 'function') {
      try {
        bridge.setModule(modKey, val);
        if (state.uiModules && typeof state.uiModules === 'object') {
          localSeq += 1;
          state = Object.assign({}, state, { uiModules: { ...state.uiModules, [modKey]: val } });
          writeLocalCache(state);
        }
        notify('base-module');
        return true;
      } catch {}
    }
    try {
      if (typeof localStorage === 'object' && localStorage) {
        const raw = localStorage.getItem(MODS_STORAGE_KEY);
        const parsed = raw ? JSON.parse(raw) : {};
        parsed[modKey] = val;
        parsed._ts = Date.now();
        localStorage.setItem(MODS_STORAGE_KEY, JSON.stringify(parsed));
      }
      if (state.uiModules && typeof state.uiModules === 'object') {
        localSeq += 1;
        state = Object.assign({}, state, { uiModules: { ...state.uiModules, [modKey]: val } });
        writeLocalCache(state);
      }
      if (desktopRpc.isAvailable()) {
        desktopRpc.studio.uiPrefs.save({ updatedAt: Date.now(), modules: { [modKey]: val } }, { timeoutMs: 4000 });
      }
    } catch {}
    notify('base-module');
    return true;
  }

  function setCjkScale(rawScale) {
    const normScale = rawScale === '94.5' || rawScale === '95' || rawScale === '100' ? String(rawScale) : null;
    const bridge = typeof window === 'object' ? window.__agClaudeUxBridge : null;
    if (bridge && typeof bridge.setCjkScale === 'function') {
      try {
        bridge.setCjkScale(rawScale);
        if (normScale && Object.prototype.hasOwnProperty.call(state, 'cjkFontScale')) {
          localSeq += 1;
          state = Object.assign({}, state, { cjkFontScale: normScale });
          writeLocalCache(state);
        }
        notify('cjk-scale');
        return true;
      } catch {}
    }
    if (normScale && Object.prototype.hasOwnProperty.call(state, 'cjkFontScale')) {
      localSeq += 1;
      state = Object.assign({}, state, { cjkFontScale: normScale });
      writeLocalCache(state);
      if (typeof document === 'object' && document?.documentElement) {
        document.documentElement.setAttribute('data-ag-cjk-scale', normScale);
      }
      if (desktopRpc.isAvailable()) {
        desktopRpc.studio.uiPrefs.save({ updatedAt: Date.now(), cjkFontScale: normScale }, { timeoutMs: 4000 });
      }
      notify('cjk-scale');
      return true;
    }
    return false;
  }

  /* ---- Host Native React PrefStore Bridge ---- */

  function isPrefStore(cand) {
    if (!cand || typeof cand.getState !== 'function') return false;
    try {
      const st = cand.getState();
      return Boolean(st && typeof st.getPrefValue === 'function' && typeof st.setPrefValue === 'function');
    } catch {
      return false;
    }
  }

  function discoverHostPrefStore() {
    if (typeof window === 'object' && window?.__ag_test_pref_store && isPrefStore(window.__ag_test_pref_store)) {
      cachedHostPrefStore = window.__ag_test_pref_store;
      return cachedHostPrefStore;
    }
    if (isPrefStore(cachedHostPrefStore)) return cachedHostPrefStore;
    const root =
      (typeof document === 'object' &&
        (document.getElementById('root') || (document.body && document.body.firstElementChild))) ||
      null;
    if (!root) return null;
    const fk = Object.keys(root).find((k) => k.startsWith('__reactContainer') || k.startsWith('__reactFiber'));
    const start = fk ? root[fk] : null;
    if (!start) return null;
    const queue = [start];
    const seen = new Set();
    let steps = 0;
    while (queue.length && steps < 700) {
      const f = queue.shift();
      if (!f || seen.has(f)) continue;
      seen.add(f);
      steps++;
      const mp = f.memoizedProps;
      if (mp && isPrefStore(mp.value)) {
        cachedHostPrefStore = mp.value;
        return mp.value;
      }
      for (let dep = f.dependencies && f.dependencies.firstContext; dep; dep = dep.next) {
        if (isPrefStore(dep.memoizedValue)) {
          cachedHostPrefStore = dep.memoizedValue;
          return dep.memoizedValue;
        }
      }
      if (f.child) queue.push(f.child);
      if (f.sibling) queue.push(f.sibling);
    }
    return null;
  }

  function getHostPref(key) {
    const store = discoverHostPrefStore();
    if (!store) return undefined;
    try {
      return store.getState().getPrefValue(key);
    } catch {
      return undefined;
    }
  }

  async function setHostPref(key, value) {
    const store = discoverHostPrefStore();
    if (!store) return false;
    try {
      await store.getState().setPrefValue(key, value);
      notify('host-pref');
      return true;
    } catch {
      return false;
    }
  }

  function getStepStreamMode() {
    const base = getBaseState();
    const hostVerbose = getHostPref('verboseConversationSteps');
    if (hostVerbose === true) return 'verbose';
    return base?.modules?.claudeUxStepUnfold === false ? 'compact' : 'inline';
  }

  async function setStepStreamMode(mode) {
    const nextMode = mode === 'expanded' ? 'inline' : mode;
    if (nextMode === 'compact') {
      await setHostPref('verboseConversationSteps', false);
      setBaseModule('claudeUxStepUnfold', false);
    } else if (nextMode === 'verbose') {
      await setHostPref('verboseConversationSteps', true);
      setBaseModule('claudeUxStepUnfold', true);
    } else {
      await setHostPref('verboseConversationSteps', false);
      setBaseModule('claudeUxStepUnfold', true);
    }
    notify('step-stream');
    return true;
  }

  /* ---- Dynamic Account Model Catalog Discovery + Cache ---- */

  function getModelCatalog() {
    const tierRe = /^(.*?)\s*\((off|low|medium|high|extra|xhigh|max|minimal)(?:\s+thinking)?\)$/i;
    const isOrchestratorOpt = (opt) =>
      /^(gemini-pro-coordinator|gemini-pro-orchestrator(?:-.+)?)$/.test(opt?.modelId || '');
    const execSuffixRe = /-(off|minimal|low|medium|high|xhigh|extra|max)$/i;
    const TIER_RANK = { off: 0, minimal: 1, low: 2, medium: 3, high: 4, xhigh: 5, extra: 6, max: 7 };

    const sortGroupItemsAsc = (items) => {
      if (!Array.isArray(items) || items.length <= 1) return Array.isArray(items) ? items : [];
      return items
        .map((item, idx) => {
          const t = typeof item?.tier === 'string' ? item.tier.toLowerCase() : '';
          const rank = t && Object.prototype.hasOwnProperty.call(TIER_RANK, t) ? TIER_RANK[t] : 99;
          return { item, idx, rank };
        })
        .sort((a, b) => a.rank - b.rank || a.idx - b.idx)
        .map((x) => x.item);
    };

    const sortOptionsByFamilyAndTierDesc = (list) => {
      if (!Array.isArray(list) || list.length <= 1) return Array.isArray(list) ? list : [];
      const famOrder = new Map();
      const annotated = list.map((item, idx) => {
        const m = tierRe.exec(String(item?.label || ''));
        const famName = (m ? m[1] : String(item?.label || '')).trim().toLowerCase();
        const tierKey = m ? m[2].toLowerCase() : '';
        const rank = tierKey && Object.prototype.hasOwnProperty.call(TIER_RANK, tierKey) ? TIER_RANK[tierKey] : -1;
        if (!famOrder.has(famName)) famOrder.set(famName, famOrder.size);
        return { item, idx, famIdx: famOrder.get(famName), rank };
      });
      annotated.sort((a, b) => a.famIdx - b.famIdx || b.rank - a.rank || a.idx - b.idx);
      return annotated.map((x) => x.item);
    };

    const triggers =
      typeof document === 'object' ? document.querySelectorAll('button[data-testid="model-selector-trigger"]') : [];
    let selector = null;
    for (const trig of triggers) {
      const fk = Object.keys(trig).find((k) => k.startsWith('__reactFiber$'));
      for (let node = fk ? trig[fk] : null; node; node = node.return) {
        const p = node.memoizedProps;
        const cand = p?.value && typeof p.value === 'object' ? p.value : p;
        if (cand && typeof cand.setSelectedModel === 'function' && Array.isArray(cand.modelOptions)) {
          selector = cand;
          break;
        }
      }
      if (selector) break;
    }

    if (!selector) {
      try {
        const raw = typeof localStorage === 'object' && localStorage ? localStorage.getItem(MODEL_CATALOG_CACHE_KEY) : null;
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && Array.isArray(parsed.families)) {
            return {
              families: parsed.families.map((grp) => ({
                ...grp,
                items: sortGroupItemsAsc(grp?.items),
              })),
              planners: sortOptionsByFamilyAndTierDesc(parsed.planners),
              executors: sortOptionsByFamilyAndTierDesc(parsed.executors),
              orchestratorDefaultPlanner: parsed.orchestratorDefaultPlanner || null,
            };
          }
        }
      } catch {}
      return { families: [], planners: [], executors: [], orchestratorDefaultPlanner: null };
    }

    const usable = (selector.modelOptions || []).filter(
      (o) => o && !o.disabled && !o.isDisabled && o.isAvailable !== false && !o.isHidden && typeof o.label === 'string' && o.label.trim()
    );

    const famMap = new Map();
    for (const opt of usable) {
      if (isOrchestratorOpt(opt)) continue;
      const m = tierRe.exec(opt.label);
      const famName = m ? m[1].trim() : opt.label.trim();
      const tier = m ? m[2].toLowerCase() : null;
      let grp = famMap.get(famName);
      if (!grp) {
        grp = { name: famName, displayName: famName, items: [], isMultiTier: false, tagTitle: opt.tagTitle || '' };
        famMap.set(famName, grp);
      }
      grp.items.push({ label: opt.label, tier, value: opt.value, modelId: opt.modelId || '' });
    }
    const families = [];
    for (const grp of famMap.values()) {
      const tieredCount = grp.items.filter((i) => Boolean(i.tier)).length;
      grp.isMultiTier = tieredCount >= 2;
      if (grp.isMultiTier) grp.items = sortGroupItemsAsc(grp.items);
      grp.displayName = grp.isMultiTier ? grp.name : grp.items[0].label;
      families.push(grp);
    }

    const planners = sortOptionsByFamilyAndTierDesc(
      (selector.orchestratorPlanners || [])
        .filter((o) => o && !o.disabled && !o.isDisabled && o.isAvailable !== false && !o.isHidden)
        .map((o) => ({ label: o.label, modelId: o.modelId || '', value: o.value }))
    );

    const execBaseIds = window.__agClaudeUxBridge?.getExecutorBaseIds?.() || null;
    const execSet = Array.isArray(execBaseIds) && execBaseIds.length > 0 ? new Set(execBaseIds) : null;
    const executors = sortOptionsByFamilyAndTierDesc(
      usable
        .filter((o) => {
          if (isOrchestratorOpt(o) || o.isCustom) return false;
          if (execSet && o.modelId) {
            return execSet.has(o.modelId.replace(execSuffixRe, ''));
          }
          return /\b(?:flash|sonnet|hydrogen|mini|haiku|oss)\b/i.test(`${o.label} ${o.modelId || ''}`);
        })
        .map((o) => ({ label: o.label, modelId: o.modelId || '', value: o.value }))
    );

    const catalog = {
      families,
      planners,
      executors,
      orchestratorDefaultPlanner: selector.orchestratorDefaultPlanner
        ? { label: selector.orchestratorDefaultPlanner.label, value: selector.orchestratorDefaultPlanner.value }
        : null,
    };
    try {
      if (typeof localStorage === 'object' && localStorage) {
        localStorage.setItem(MODEL_CATALOG_CACHE_KEY, JSON.stringify(catalog));
      }
    } catch {}
    return catalog;
  }

  /* ---- Export / Import Full Config ---- */

  function exportConfig() {
    const base = getBaseState();
    const exportedBaseMods = {};
    for (const k of Object.keys(BASE_MODULE_DEFAULTS)) {
      if (k in (base.modules || {})) exportedBaseMods[k] = Boolean(base.modules[k]);
    }
    const orch = getHostPref('orchestratorModel');
    const exec = getHostPref('orchestratorExecutorModel');
    const verb = getHostPref('verboseConversationSteps');
    const hostPrefs = {};
    if (typeof orch === 'number') hostPrefs.orchestratorModel = orch;
    if (typeof exec === 'number') hostPrefs.orchestratorExecutorModel = exec;
    if (typeof verb === 'boolean') hostPrefs.verboseConversationSteps = verb;

    return {
      schema: 'agy-studio-config-v1',
      exportedAt: new Date().toISOString(),
      studioPrefs: cloneJson(state),
      baseModules: exportedBaseMods,
      cjkFontScale: base.cjkFontScale || '95',
      hostPrefs,
    };
  }

  async function importConfig(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: 'invalid_json' };
    }
    const incomingStudio =
      raw.studioPrefs && typeof raw.studioPrefs === 'object'
        ? raw.studioPrefs
        : typeof raw.showEffortBar === 'boolean' ||
            typeof raw.hideThinkingProse === 'boolean' ||
            typeof raw.collapseToolDetails === 'boolean' ||
            typeof raw.quarantineEosLeaks === 'boolean' ||
            typeof raw.stepPlanDockEnabled === 'boolean' ||
            typeof raw.codexPluginEnabled === 'boolean' ||
            typeof raw.codexExecEnabled === 'boolean' ||
            typeof raw.autonomyProfile === 'string'
          ? raw
          : null;
    if (!incomingStudio) return { ok: false, error: 'missing_studio_prefs' };

    replaceAll(incomingStudio, { reason: 'import' });

    if (raw.baseModules && typeof raw.baseModules === 'object') {
      for (const k of Object.keys(BASE_MODULE_DEFAULTS)) {
        if (typeof raw.baseModules[k] === 'boolean') {
          setBaseModule(k, raw.baseModules[k]);
        }
      }
    }
    if (typeof raw.cjkFontScale === 'string') {
      setCjkScale(raw.cjkFontScale);
    }
    if (raw.hostPrefs && typeof raw.hostPrefs === 'object') {
      if (typeof raw.hostPrefs.orchestratorModel === 'number' && Number.isFinite(raw.hostPrefs.orchestratorModel)) {
        await setHostPref('orchestratorModel', raw.hostPrefs.orchestratorModel);
      }
      if (
        typeof raw.hostPrefs.orchestratorExecutorModel === 'number' &&
        Number.isFinite(raw.hostPrefs.orchestratorExecutorModel)
      ) {
        await setHostPref('orchestratorExecutorModel', raw.hostPrefs.orchestratorExecutorModel);
      }
      if (typeof raw.hostPrefs.verboseConversationSteps === 'boolean') {
        await setHostPref('verboseConversationSteps', raw.hostPrefs.verboseConversationSteps);
      }
    }
    notify('import');
    return { ok: true };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    cancelPendingSave();
    if (hydrateTimer) {
      clearTimeout(hydrateTimer);
      hydrateTimer = 0;
    }
    if (hostSeedTimer) {
      clearTimeout(hostSeedTimer);
      hostSeedTimer = 0;
    }
    if (toastListenersBound && typeof window === 'object' && window?.removeEventListener) {
      window.removeEventListener(EFFORT_EVENT, onSidecarEffortEvent);
      toastListenersBound = false;
    }
    listeners.clear();
    if (typeof window === 'object' && window && window.__agyStudioPrefs === api) {
      window.__agyStudioPrefs = null;
    }
  }

  const api = {
    get,
    patch,
    applyAutonomyProfile,
    resetAutonomyProfile,
    getAutonomyProfileState,
    replaceAll,
    reset,
    resetAll,
    subscribe,
    getBaseState,
    setBaseModule,
    setCjkScale,
    discoverHostPrefStore,
    getHostPref,
    setHostPref,
    getStepStreamMode,
    setStepStreamMode,
    getModelCatalog,
    exportConfig,
    importConfig,
    hydrateFromDaemon,
    sanitizeLocal,
    dispose,
    DEFAULTS,
  };

  if (typeof window === 'object' && window) {
    window.__agyStudioPrefs = api;
  }

  return api;
}
