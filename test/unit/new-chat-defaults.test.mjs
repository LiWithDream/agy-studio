import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_STUDIO_PREFS,
  parseNewChatModelPref,
  sanitizeNewChatModelPref,
  sanitizeStudioPrefs,
} from '../../studio/shared/prefs-schema.mjs';
import {
  createNewChatDefaultsRuntime,
  isTargetAlreadySelected,
  resolveNewChatModelTarget,
  resolveNewChatScope,
} from '../../desktop/modules/new-chat-defaults.mjs';

function createFakeStore(initialState = {}) {
  let state = initialState;
  const listeners = new Set();
  const dispatched = [];
  return {
    getState: () => state,
    setState(next) {
      state = typeof next === 'function' ? next(state) : next;
      for (const fn of Array.from(listeners)) fn();
    },
    dispatch(action) {
      dispatched.push(action);
      for (const fn of Array.from(listeners)) fn();
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    listenerCount: () => listeners.size,
    dispatched,
  };
}

function createFakeStudioPrefs(initial = {}) {
  let prefs = {
    newChatProjectModel: DEFAULT_STUDIO_PREFS.newChatProjectModel,
    newChatStandaloneModel: DEFAULT_STUDIO_PREFS.newChatStandaloneModel,
    ...initial,
  };
  const listeners = new Set();
  return {
    get: () => prefs,
    patch(partial) {
      prefs = { ...prefs, ...partial };
      for (const fn of Array.from(listeners)) fn(prefs, 'patch');
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    listenerCount: () => listeners.size,
  };
}

function buildDynamicCatalog({ selectedValue = 10, orchPickModel = 0, includeNeon = true } = {}) {
  const orchOpt = { value: 99, modelId: 'gemini-pro-orchestrator', label: 'Orchestrator', disabled: false };
  const hydrogenHigh = { value: 10, modelId: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)', disabled: false };
  const neonXhigh = { value: 20, modelId: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (Extra High)', disabled: false };
  const carbonHigh = { value: 30, modelId: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)', disabled: false };
  const disabledOpt = { value: 40, modelId: 'gemini-4-disabled', label: 'Gemini 4 Disabled (High)', disabled: true };

  const modelOptions = includeNeon
    ? [orchOpt, hydrogenHigh, neonXhigh, carbonHigh, disabledOpt]
    : [orchOpt, hydrogenHigh, carbonHigh, disabledOpt];
  const planners = includeNeon ? [carbonHigh, neonXhigh] : [carbonHigh];

  const api = {
    modelOptions,
    customModels: [],
    selectedModel: modelOptions.find((o) => o.value === selectedValue) || hydrogenHigh,
    orchestratorPlanners: planners,
    orchestratorDefaultPlanner: carbonHigh,
    orchestratorPick: {
      model: orchPickModel,
      select(val) {
        api.orchestratorPick.model = val;
      },
    },
    setSelectedModel(opt) {
      api.selectedModel = opt;
    },
  };
  return { api, orchOpt, hydrogenHigh, neonXhigh, carbonHigh, disabledOpt };
}

function createFakeModelApi(getApi, store = null) {
  const calls = [];
  return {
    calls,
    discoverModelSelectorApi: () => getApi(),
    isOrchestratorModelOpt(opt) {
      if (!opt) return false;
      const id = String(opt.modelId || '');
      if (id === 'gemini-pro-coordinator' || id === 'gemini-pro-orchestrator' || id.startsWith('gemini-pro-orchestrator-')) {
        return true;
      }
      return /orchestrator|编排器/i.test(String(opt.label || ''));
    },
    parseModelLabelEffort(rawLabel) {
      const norm = String(rawLabel || '')
        .replace(/编排器\s*\(([^)]+)\)/g, 'Orchestrator ($1)')
        .replace(/\s*\(Extra High\)\s*$/i, ' (XHigh)');
      const m = norm.match(/^(.*?)\s*\((Low|Medium|High|XHigh|Extra|Max)\)\s*$/i);
      const map = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', extra: 'XHigh', max: 'Max' };
      return { baseName: m ? m[1].trim() : norm.trim(), effort: m ? map[m[2].toLowerCase()] || m[2] : null };
    },
    resolveActiveOrchestratorPlanner(api, planners) {
      const list = Array.isArray(planners) ? planners : [];
      if (!list.length) return null;
      const pickVal = api?.orchestratorPick?.model;
      if (pickVal && pickVal !== 0) {
        const hit = list.find((p) => p.value === pickVal);
        if (hit) return hit;
      }
      return api?.orchestratorDefaultPlanner || list[0];
    },
    applyModelSelectionOption(api, opt, plannerOpt) {
      calls.push({ opt, plannerOpt });
      if (plannerOpt && plannerOpt.value !== undefined) {
        api.orchestratorPick?.select?.(plannerOpt.value);
        store?.dispatch({ type: 'modelSelection/orchestratorModelPicked', payload: { model: plannerOpt.value } });
      }
      api.setSelectedModel?.(opt);
      store?.dispatch({ type: 'modelSelection/modelPicked', payload: { model: opt.value } });
    },
  };
}

describe('new-chat model pref schema defaults & sanitization', () => {
  it('exposes expected defaults and sanitizes/parses values cleanly', () => {
    assert.equal(DEFAULT_STUDIO_PREFS.newChatProjectModel, 'orchestrator:gemini-4-neon-xhigh');
    assert.equal(DEFAULT_STUDIO_PREFS.newChatStandaloneModel, 'gemini-4-hydrogen-high');

    assert.equal(sanitizeNewChatModelPref('  ORCHESTRATOR :  gemini-4-neon-xhigh \n', ''), 'orchestrator:gemini-4-neon-xhigh');
    assert.equal(sanitizeNewChatModelPref('orchestrator:', ''), 'orchestrator:default');
    assert.equal(sanitizeNewChatModelPref('   ', 'fallback'), '');
    assert.equal(sanitizeNewChatModelPref(null, 'gemini-4-hydrogen-high'), 'gemini-4-hydrogen-high');

    assert.deepEqual(parseNewChatModelPref(''), { enabled: false, orchestrator: false, target: '' });
    assert.deepEqual(parseNewChatModelPref('orchestrator:gemini-4-neon-xhigh'), {
      enabled: true,
      orchestrator: true,
      target: 'gemini-4-neon-xhigh',
    });
    assert.deepEqual(parseNewChatModelPref('orchestrator:'), {
      enabled: true,
      orchestrator: true,
      target: 'default',
    });
    assert.deepEqual(parseNewChatModelPref('gemini-4-hydrogen-high'), {
      enabled: true,
      orchestrator: false,
      target: 'gemini-4-hydrogen-high',
    });

    const sanitized = sanitizeStudioPrefs({ newChatProjectModel: '', newChatStandaloneModel: '  orchestrator: default ' });
    assert.equal(sanitized.newChatProjectModel, '');
    assert.equal(sanitized.newChatStandaloneModel, 'orchestrator:default');
  });
});

describe('resolveNewChatScope', () => {
  it('returns null on non-home routes', () => {
    assert.equal(resolveNewChatScope({ pathname: '/c/abc-123', search: '?project=p1', resourceSelector: {} }), null);
    assert.equal(resolveNewChatScope({ pathname: '/projects', search: '', resourceSelector: { lastSelectedProjectId: 'p1' } }), null);
    assert.equal(resolveNewChatScope({ pathname: '/c/abc/', search: '' }), null);
  });

  it('normalizes empty/trailing slash and honors URL ?project param across input formats', () => {
    assert.deepEqual(resolveNewChatScope({ pathname: '/', search: '?project=proj-1' }), {
      scope: 'project',
      projectId: 'proj-1',
    });
    assert.deepEqual(resolveNewChatScope({ pathname: '', search: new URLSearchParams('project=proj-2') }), {
      scope: 'project',
      projectId: 'proj-2',
    });
    assert.deepEqual(resolveNewChatScope({ pathname: '///', search: { project: 'proj-3' } }), {
      scope: 'project',
      projectId: 'proj-3',
    });
    assert.deepEqual(resolveNewChatScope({ pathname: '/', search: '?project=outside-of-project' }), {
      scope: 'standalone',
      projectId: '',
    });
  });

  it('falls back to resourceSelector when URL param is absent and waits for hydration', () => {
    assert.equal(resolveNewChatScope({ pathname: '/', search: '', resourceSelector: null }), null);
    assert.equal(resolveNewChatScope({ pathname: '/', search: '', resourceSelector: undefined }), null);

    assert.deepEqual(
      resolveNewChatScope({ pathname: '/', search: '', resourceSelector: { isPseudoProjectSelected: true, lastSelectedProjectId: 'p1' } }),
      { scope: 'standalone', projectId: '' }
    );
    assert.deepEqual(
      resolveNewChatScope({ pathname: '/', search: '', resourceSelector: { isMagicWorkspaceSelected: true, lastSelectedProjectId: 'p1' } }),
      { scope: 'standalone', projectId: '' }
    );
    assert.deepEqual(
      resolveNewChatScope({
        pathname: '/',
        search: '',
        resourceSelector: { lastLocalSelection: { kind: 'scratchpad' }, lastSelectedProjectId: 'p1' },
      }),
      { scope: 'standalone', projectId: '' }
    );
    assert.deepEqual(
      resolveNewChatScope({
        pathname: '/',
        search: '',
        resourceSelector: { lastLocalSelection: { kind: 'project' }, lastSelectedProjectId: 'p1' },
      }),
      { scope: 'project', projectId: 'p1' }
    );
    assert.deepEqual(
      resolveNewChatScope({ pathname: '/', search: '', resourceSelector: { lastSelectedProjectId: 'outside-of-project' } }),
      { scope: 'standalone', projectId: '' }
    );
    assert.deepEqual(resolveNewChatScope({ pathname: '/', search: '', resourceSelector: {} }), {
      scope: 'standalone',
      projectId: '',
    });
  });
});

describe('resolveNewChatModelTarget & isTargetAlreadySelected', () => {
  it('resolves dynamic orchestrator targets by modelId, label, Extra/XHigh normalization, and default', () => {
    const { api, orchOpt, neonXhigh, carbonHigh } = buildDynamicCatalog();
    const modelApi = createFakeModelApi(() => api);

    const byId = resolveNewChatModelTarget(api, 'orchestrator:gemini-4-neon-xhigh', modelApi);
    assert.equal(byId.orchestrator, true);
    assert.equal(byId.opt, orchOpt);
    assert.equal(byId.plannerOpt, neonXhigh);

    const byNormLabel = resolveNewChatModelTarget(api, 'orchestrator:Gemini 4 Neon (Extra)', modelApi);
    assert.equal(byNormLabel.plannerOpt, neonXhigh);

    const byDefault = resolveNewChatModelTarget(api, 'orchestrator:default', modelApi);
    assert.equal(byDefault.opt, orchOpt);
    assert.equal(byDefault.plannerOpt, carbonHigh);

    assert.equal(resolveNewChatModelTarget(api, 'orchestrator:nonexistent-model', modelApi), null);
    assert.equal(resolveNewChatModelTarget(api, '', modelApi), null);
  });

  it('resolves static orchestrator targets by family token and falls back only for default', () => {
    const orchCarbon = { value: 1, modelId: 'gemini-pro-orchestrator-carbon', label: 'Orchestrator (Carbon)', disabled: false };
    const orchNeon = { value: 2, modelId: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)', disabled: false };
    const hydrogen = { value: 3, modelId: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)', disabled: false };
    const staticApi = { modelOptions: [orchCarbon, orchNeon, hydrogen], selectedModel: hydrogen };
    const modelApi = createFakeModelApi(() => staticApi);

    const neon = resolveNewChatModelTarget(staticApi, 'orchestrator:gemini-4-neon-xhigh', modelApi);
    assert.deepEqual(neon, { opt: orchNeon, plannerOpt: null, orchestrator: true });

    const def = resolveNewChatModelTarget(staticApi, 'orchestrator:default', modelApi);
    assert.deepEqual(def, { opt: orchCarbon, plannerOpt: null, orchestrator: true });

    assert.equal(resolveNewChatModelTarget(staticApi, 'orchestrator:claude-opus-5-5', modelApi), null);
  });

  it('resolves direct models via exact id, label, token+effort fallback, skips disabled and orchestrators', () => {
    const { api, hydrogenHigh, neonXhigh } = buildDynamicCatalog();
    // Add an option with empty modelId to verify token+effort matching from modelId-style pref
    const customOpt = { value: 55, modelId: '', label: 'Claude Opus 5.5 (High)', disabled: false };
    api.customModels = [customOpt];
    const modelApi = createFakeModelApi(() => api);

    assert.equal(resolveNewChatModelTarget(api, 'gemini-4-hydrogen-high', modelApi)?.opt, hydrogenHigh);
    assert.equal(resolveNewChatModelTarget(api, 'Gemini 4 Neon (XHigh)', modelApi)?.opt, neonXhigh);
    assert.equal(resolveNewChatModelTarget(api, 'claude-opus-5-5-high', modelApi)?.opt, customOpt);
    assert.equal(resolveNewChatModelTarget(api, 'gemini-4-disabled', modelApi), null);
    assert.equal(resolveNewChatModelTarget(api, 'gemini-pro-orchestrator', modelApi), null);
    assert.equal(resolveNewChatModelTarget(api, 'unknown-model-99', modelApi), null);
  });

  it('detects when target (including dynamic orchestrator planner) is already selected', () => {
    const { api, orchOpt, neonXhigh, hydrogenHigh } = buildDynamicCatalog({ selectedValue: 99, orchPickModel: 20 });
    const modelApi = createFakeModelApi(() => api);

    assert.equal(isTargetAlreadySelected(api, { opt: orchOpt, plannerOpt: neonXhigh, orchestrator: true }, modelApi), true);
    assert.equal(isTargetAlreadySelected(api, { opt: hydrogenHigh, plannerOpt: null, orchestrator: false }, modelApi), false);

    api.orchestratorPick.model = 30; // carbon
    assert.equal(isTargetAlreadySelected(api, { opt: orchOpt, plannerOpt: neonXhigh, orchestrator: true }, modelApi), false);
  });
});

describe('createNewChatDefaultsRuntime state machine', () => {
  it('handles cold boot pending hydration, project/standalone transitions, anti-fight, and new draft re-apply', () => {
    const store = createFakeStore({});
    const studioPrefs = createFakeStudioPrefs();
    let loc = { pathname: '/', search: '' };
    const { api, orchOpt, neonXhigh, hydrogenHigh, carbonHigh } = buildDynamicCatalog({ selectedValue: 30, orchPickModel: 0 });
    let currentApi = null;
    const modelApi = createFakeModelApi(() => currentApi, store);
    const appliedEvents = [];

    const runtime = createNewChatDefaultsRuntime({
      studioPrefs,
      modelApi,
      getLocation: () => loc,
      getStore: () => store,
      onApplied: (ev) => appliedEvents.push(ev),
    });

    // 1. Cold boot: store not hydrated yet -> stays pending, no apply
    runtime.write(null, runtime.read(null));
    assert.equal(modelApi.calls.length, 0);

    // 2. Store hydrates to project p1, but model catalog not ready yet -> still pending
    store.setState({ newConvoResourceSelector: { lastSelectedProjectId: 'p1' } });
    assert.equal(modelApi.calls.length, 0);

    // 3. Catalog becomes available -> applies project default (orchestrator + neonXhigh)
    currentApi = api;
    runtime.write(null, runtime.read(null));
    assert.equal(modelApi.calls.length, 1);
    assert.equal(modelApi.calls[0].opt, orchOpt);
    assert.equal(modelApi.calls[0].plannerOpt, neonXhigh);
    assert.equal(api.selectedModel, orchOpt);
    assert.equal(api.orchestratorPick.model, neonXhigh.value);
    assert.equal(appliedEvents.length, 1);
    assert.equal(appliedEvents[0].scope, 'project');

    // 4. Switch draft scope project -> standalone (before any manual model pick) -> applies standalone model
    store.setState({ newConvoResourceSelector: { isPseudoProjectSelected: true, lastSelectedProjectId: 'p1' } });
    assert.equal(modelApi.calls.length, 2);
    assert.equal(modelApi.calls[1].opt, hydrogenHigh);
    assert.equal(modelApi.calls[1].plannerOpt, null);
    assert.equal(api.selectedModel, hydrogenHigh);

    // 5. Switch back standalone -> project -> re-applies project model
    store.setState({ newConvoResourceSelector: { isPseudoProjectSelected: false, lastSelectedProjectId: 'p1' } });
    assert.equal(modelApi.calls.length, 3);
    assert.equal(modelApi.calls[2].opt, orchOpt);
    assert.equal(modelApi.calls[2].plannerOpt, neonXhigh);

    // 6. Anti-fight: user manually picks Carbon in the same draft -> locks current Home visit against late scope/pref changes
    api.selectedModel = carbonHigh;
    store.dispatch({ type: 'modelSelection/modelPicked', payload: { model: carbonHigh.value } });
    runtime.write(null, runtime.read(null));
    assert.equal(modelApi.calls.length, 3);
    assert.equal(api.selectedModel, carbonHigh);
    store.setState({ newConvoResourceSelector: { isPseudoProjectSelected: true, lastSelectedProjectId: 'p1' } });
    studioPrefs.patch({ newChatStandaloneModel: 'gemini-4-hydrogen-high' });
    runtime.write(null, runtime.read(null));
    assert.equal(modelApi.calls.length, 3);
    assert.equal(api.selectedModel, carbonHigh);
    store.setState({ newConvoResourceSelector: { isPseudoProjectSelected: false, lastSelectedProjectId: 'p1' } });

    // 7. Navigate to existing conversation /c/1 -> untouched, manual change there stays untouched
    loc = { pathname: '/c/1', search: '' };
    api.selectedModel = carbonHigh;
    runtime.write(null, runtime.read(null));
    store.setState({ newConvoResourceSelector: { lastSelectedProjectId: 'p1' } });
    assert.equal(modelApi.calls.length, 3);
    assert.equal(api.selectedModel, carbonHigh);

    // 8. Navigate back to / (new draft visit) -> re-applies project default
    loc = { pathname: '/', search: '' };
    runtime.write(null, runtime.read(null));
    assert.equal(modelApi.calls.length, 4);
    assert.equal(api.selectedModel, orchOpt);
    assert.equal(api.orchestratorPick.model, neonXhigh.value);

    runtime.dispose();
  });

  it('respects follow-host empty pref, settings updates, catalog growth retry, and dispose cleanup', () => {
    const store = createFakeStore({ newConvoResourceSelector: { lastSelectedProjectId: 'p1' } });
    const studioPrefs = createFakeStudioPrefs({ newChatProjectModel: '', newChatStandaloneModel: '' });
    const loc = { pathname: '/', search: '' };
    const { api: partialApi, carbonHigh } = buildDynamicCatalog({ selectedValue: 30, includeNeon: false });
    const { api: fullApi, orchOpt, neonXhigh } = buildDynamicCatalog({ selectedValue: 30, includeNeon: true });
    let activeApi = partialApi;
    const modelApi = createFakeModelApi(() => activeApi, store);

    const runtime = createNewChatDefaultsRuntime({
      studioPrefs,
      modelApi,
      getLocation: () => loc,
      getStore: () => store,
    });

    // Follow-host ('') does not apply
    runtime.write(null, runtime.read(null));
    assert.equal(modelApi.calls.length, 0);
    assert.equal(store.listenerCount(), 1);
    assert.equal(studioPrefs.listenerCount(), 1);

    // Update pref in settings to neonXhigh while catalog doesn't have Neon yet -> fail-soft & no hot-loop
    studioPrefs.patch({ newChatProjectModel: 'orchestrator:gemini-4-neon-xhigh' });
    assert.equal(modelApi.calls.length, 0);
    runtime.write(null, runtime.read(null));
    assert.equal(modelApi.calls.length, 0);

    // Catalog grows to include Neon -> retries and applies!
    activeApi = fullApi;
    runtime.write(null, runtime.read(null));
    assert.equal(modelApi.calls.length, 1);
    assert.equal(modelApi.calls[0].opt, orchOpt);
    assert.equal(modelApi.calls[0].plannerOpt, neonXhigh);

    // Update pref to direct carbonHigh -> applies immediately via studioPrefs.subscribe
    studioPrefs.patch({ newChatProjectModel: 'gemini-4-carbon-high' });
    assert.equal(modelApi.calls.length, 2);
    assert.equal(modelApi.calls[1].opt.modelId, carbonHigh.modelId);

    // Dispose unsubscribes from both store and studioPrefs and ignores further calls
    runtime.dispose();
    assert.equal(store.listenerCount(), 0);
    assert.equal(studioPrefs.listenerCount(), 0);

    studioPrefs.patch({ newChatProjectModel: 'gemini-4-hydrogen-high' });
    store.setState({ newConvoResourceSelector: { isPseudoProjectSelected: true } });
    runtime.write(null, runtime.read(null));
    assert.equal(modelApi.calls.length, 2);
  });

  it('guards against synchronous re-entrancy when applyModelSelectionOption dispatches multiple Redux actions', () => {
    const store = createFakeStore({ newConvoResourceSelector: { lastSelectedProjectId: 'p1' } });
    const studioPrefs = createFakeStudioPrefs();
    const { api, orchOpt, neonXhigh } = buildDynamicCatalog({ selectedValue: 10, orchPickModel: 0 });
    let applyCount = 0;
    const modelApi = {
      ...createFakeModelApi(() => api, store),
      applyModelSelectionOption(curApi, opt, plannerOpt) {
        applyCount += 1;
        // Dispatching synchronously triggers store.subscribe(() => sync()) mid-apply!
        curApi.orchestratorPick.select(plannerOpt.value);
        store.dispatch({ type: 'modelSelection/orchestratorModelPicked', payload: { model: plannerOpt.value } });
        // Before setSelectedModel runs, selectedModel is still hydrogenHigh; re-entrancy guard must block recursive apply
        curApi.setSelectedModel(opt);
        store.dispatch({ type: 'modelSelection/modelPicked', payload: { model: opt.value } });
      },
    };

    const runtime = createNewChatDefaultsRuntime({
      studioPrefs,
      modelApi,
      getLocation: () => ({ pathname: '/', search: '' }),
      getStore: () => store,
    });

    runtime.write(null, runtime.read(null));
    assert.equal(applyCount, 1);
    assert.equal(api.selectedModel, orchOpt);
    assert.equal(api.orchestratorPick.model, neonXhigh.value);
    runtime.dispose();
  });

  it('cancels pending retries after a manual or Handoff selection between catalog miss and catalog growth', () => {
    const store = createFakeStore({ newConvoResourceSelector: { lastSelectedProjectId: 'p1' } });
    const studioPrefs = createFakeStudioPrefs({ newChatProjectModel: 'orchestrator:gemini-4-neon-xhigh' });
    const hydrogenHigh = { label: 'Gemini 4 Hydrogen (High)', modelId: 'gemini-4-hydrogen-high', value: 10 };
    const carbonHigh = { label: 'Gemini 4 Carbon (High)', modelId: 'gemini-4-carbon-high', value: 21 };
    const neonXhigh = { label: 'Gemini 4 Neon (XHigh)', modelId: 'gemini-4-neon-xhigh', value: 30 };
    const orchOpt = { label: 'Orchestrator (Neon)', modelId: 'gemini-pro-orchestrator-neon', value: 90 };

    const api = {
      modelOptions: [hydrogenHigh, carbonHigh, orchOpt],
      customModels: [],
      orchestratorPlanners: [carbonHigh], // neonXhigh missing initially
      orchestratorDefaultPlanner: carbonHigh,
      selectedModel: hydrogenHigh,
      orchestratorPick: { model: 0, select(v) { api.orchestratorPick.model = v; } },
      setSelectedModel(opt) { api.selectedModel = opt; },
    };
    const modelApi = createFakeModelApi(() => api, store);
    const runtime = createNewChatDefaultsRuntime({
      studioPrefs,
      modelApi,
      getLocation: () => ({ pathname: '/', search: '' }),
      getStore: () => store,
    });

    // Initial sync misses because neonXhigh planner is absent
    runtime.write(null, runtime.read(null));
    assert.equal(modelApi.calls.length, 0);

    // User (or Handoff) manually selects Carbon High while default is still pending
    api.selectedModel = carbonHigh;
    store.dispatch({ type: 'modelSelection/modelPicked', payload: { model: carbonHigh.value } });

    // Catalog later hydrates with neonXhigh planner -> must NOT overwrite Carbon High
    api.modelOptions = [hydrogenHigh, carbonHigh, neonXhigh, orchOpt];
    api.orchestratorPlanners = [carbonHigh, neonXhigh];
    runtime.write(null, runtime.read(null));
    assert.equal(modelApi.calls.length, 0);
    assert.equal(api.selectedModel, carbonHigh);
    runtime.dispose();
  });

  it('invalidates miss cache when a same-ID model becomes available or equal-length planners change', () => {
    const store = createFakeStore({ newConvoResourceSelector: { isPseudoProjectSelected: true } });
    const studioPrefs = createFakeStudioPrefs({
      newChatProjectModel: 'orchestrator:gemini-4-neon-xhigh',
      newChatStandaloneModel: 'gemini-4-hydrogen-high',
    });
    const hydrogenDisabled = { label: 'Gemini 4 Hydrogen (High)', modelId: 'gemini-4-hydrogen-high', value: 10, disabled: true };
    const carbonHigh = { label: 'Gemini 4 Carbon (High)', modelId: 'gemini-4-carbon-high', value: 21 };
    const neonXhigh = { label: 'Gemini 4 Neon (XHigh)', modelId: 'gemini-4-neon-xhigh', value: 30 };
    const orchOpt = { label: 'Orchestrator (Neon)', modelId: 'gemini-pro-orchestrator-neon', value: 90 };

    const api = {
      modelOptions: [hydrogenDisabled, carbonHigh, orchOpt],
      customModels: [],
      orchestratorPlanners: [carbonHigh],
      orchestratorDefaultPlanner: carbonHigh,
      selectedModel: carbonHigh,
      orchestratorPick: { model: 0, select(v) { api.orchestratorPick.model = v; } },
      setSelectedModel(opt) { api.selectedModel = opt; },
    };
    const modelApi = createFakeModelApi(() => api, store);
    const runtime = createNewChatDefaultsRuntime({
      studioPrefs,
      modelApi,
      getLocation: () => ({ pathname: '/', search: '' }),
      getStore: () => store,
    });

    // Standalone miss when Hydrogen is initially disabled
    runtime.write(null, runtime.read(null));
    assert.equal(modelApi.calls.length, 0);

    // Same model ID becomes enabled -> must invalidate miss cache and apply Hydrogen
    api.modelOptions = [{ ...hydrogenDisabled, disabled: false }, carbonHigh, orchOpt];
    runtime.write(null, runtime.read(null));
    assert.equal(modelApi.calls.length, 1);
    assert.equal(api.selectedModel.modelId, 'gemini-4-hydrogen-high');

    // Switch to project scope while provisional planner list (length 1: [carbonHigh]) misses neonXhigh
    store.setState({ newConvoResourceSelector: { isPseudoProjectSelected: false, lastSelectedProjectId: 'p1' } });
    assert.equal(modelApi.calls.length, 1);

    // Equal-length planner replacement ([carbonHigh] -> [neonXhigh]) -> must invalidate miss cache and apply Orchestrator
    api.modelOptions = [{ ...hydrogenDisabled, disabled: false }, carbonHigh, neonXhigh, orchOpt];
    api.orchestratorPlanners = [neonXhigh];
    runtime.write(null, runtime.read(null));
    assert.equal(modelApi.calls.length, 2);
    assert.equal(api.selectedModel, orchOpt);
    assert.equal(api.orchestratorPick.model, neonXhigh.value);
    runtime.dispose();
  });

  it('does not mistake Redux-fallback synthesized selectedModel hydration for a manual selection', () => {
    const store = createFakeStore({
      newConvoResourceSelector: { lastSelectedProjectId: 'p1' },
      modelSelection: { default: { model: 30 }, orchestratorByConversation: {} },
    });
    const studioPrefs = createFakeStudioPrefs({ newChatProjectModel: 'orchestrator:gemini-4-neon-xhigh' });
    const carbonHigh = { label: 'Gemini 4 Carbon (High)', modelId: 'gemini-4-carbon-high', value: 21 };
    const neonXhigh = { label: 'Gemini 4 Neon (XHigh)', modelId: 'gemini-4-neon-xhigh', value: 30 };
    const orchOpt = { label: 'Orchestrator (Neon)', modelId: 'gemini-pro-orchestrator-neon', value: 90 };

    // Initial Redux fallback lacks model 30, so it synthesizes selectedModel = carbonHigh (21)
    const api = {
      isReduxFallback: true,
      modelOptions: [carbonHigh, orchOpt],
      customModels: [],
      orchestratorPlanners: [carbonHigh],
      orchestratorDefaultPlanner: carbonHigh,
      selectedModel: carbonHigh,
      orchestratorPick: { model: 0, select(v) { api.orchestratorPick.model = v; } },
      setSelectedModel(opt) { api.selectedModel = opt; },
    };
    const modelApi = createFakeModelApi(() => api, store);
    const runtime = createNewChatDefaultsRuntime({
      studioPrefs,
      modelApi,
      getLocation: () => ({ pathname: '/', search: '' }),
      getStore: () => store,
    });

    // Miss on initial partial catalog
    runtime.write(null, runtime.read(null));
    assert.equal(modelApi.calls.length, 0);

    // Catalog hydrates with neonXhigh (30): synthesized selectedModel shifts 21 -> 30 while Redux default stays 30
    api.modelOptions = [carbonHigh, neonXhigh, orchOpt];
    api.orchestratorPlanners = [carbonHigh, neonXhigh];
    api.selectedModel = neonXhigh;
    runtime.write(null, runtime.read(null));

    // Must still apply the configured Orchestrator default instead of treating hydration as manual pick
    assert.equal(modelApi.calls.length, 1);
    assert.equal(api.selectedModel, orchOpt);
    assert.equal(api.orchestratorPick.model, neonXhigh.value);
    runtime.dispose();
  });

  it('detects native selectedModel switch without ms.default update and locks visit against late scope/pref hydration', () => {
    const store = createFakeStore({
      newConvoResourceSelector: { isPseudoProjectSelected: true },
      modelSelection: { default: { model: 10 }, orchestratorByConversation: {} },
    });
    const studioPrefs = createFakeStudioPrefs({
      newChatStandaloneModel: 'gemini-4-hydrogen-high',
      newChatProjectModel: 'orchestrator:gemini-4-neon-xhigh',
    });
    const { api, carbonHigh } = buildDynamicCatalog({ selectedValue: 10, orchPickModel: 0 });
    const modelApi = createFakeModelApi(() => api, store);
    let loc = { pathname: '/', search: '' };

    const runtime = createNewChatDefaultsRuntime({
      studioPrefs,
      modelApi,
      getLocation: () => loc,
      getStore: () => store,
    });

    // Initial visit on standalone: hydrogenHigh (10) already selected
    runtime.write(null, runtime.read(null));
    assert.equal(modelApi.calls.length, 0);

    // User switches native selectedModel to carbonHigh WITHOUT updating store.modelSelection.default
    api.selectedModel = carbonHigh;
    // Late resourceSelector hydration switches scope to project p1, and daemon-hydrate updates prefs
    store.setState((prev) => ({ ...prev, newConvoResourceSelector: { isPseudoProjectSelected: false, lastSelectedProjectId: 'p1' } }));
    studioPrefs.patch({ newChatProjectModel: 'gemini-4-neon-xhigh' });
    runtime.write(null, runtime.read(null));

    // Must never overwrite the manual native pick within the same Home visit
    assert.equal(modelApi.calls.length, 0);
    assert.equal(api.selectedModel, carbonHigh);

    // Leaving Home and returning starts a new visit and applies project default again
    loc = { pathname: '/c/other', search: '' };
    runtime.write(null, runtime.read(null));
    loc = { pathname: '/', search: '' };
    runtime.write(null, runtime.read(null));
    assert.equal(modelApi.calls.length, 1);
    assert.equal(api.selectedModel.modelId, 'gemini-4-neon-xhigh');
    runtime.dispose();
  });
});
