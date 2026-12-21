import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_EXECUTOR_MODEL,
  MAX_SESSION_MODEL_LOCKS,
  getConversationModelLock,
  handleSessionModelRpc,
  readSessionModelState,
  saveConversationModelLock,
  saveExecutorModel,
} from '../../core/daemon/services/session-model-service.mjs';
import {
  buildLockFromSelection,
  createSessionModelLockRuntime,
  isSelectionMatchingLock,
  resolveLockTargetOption,
  resolveSyncedExecutorModel,
} from '../../desktop/modules/session-model-lock.mjs';

function makeTmpDir(prefix = 'agy-sml-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeModelApi(opts = []) {
  const orchOpt = { value: 90, modelId: 'gemini-pro-orchestrator', label: 'Orchestrator' };
  const planners = [
    { value: 10, modelId: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
    { value: 11, modelId: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
  ];
  const modelOptions = opts.length ? opts : [...planners, { value: 12, modelId: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }, orchOpt];
  const calls = [];
  const state = {
    selected: modelOptions[0],
    orchPick: 0,
  };
  const api = {
    modelOptions,
    customModels: [],
    orchestratorPlanners: planners,
    orchestratorDefaultPlanner: planners[0],
    get selectedModel() { return state.selected; },
    orchestratorPick: {
      get model() { return state.orchPick; },
      select(val) { state.orchPick = val; calls.push({ type: 'orch', val }); },
    },
    setSelectedModel(opt) { state.selected = opt; calls.push({ type: 'model', opt }); },
  };
  return {
    api,
    calls,
    state,
    modelApi: {
      isOrchestratorModelOpt: (o) => o?.modelId === 'gemini-pro-orchestrator' || /orchestrator/i.test(o?.label || ''),
      discoverModelSelectorApi: () => api,
      resolveActiveOrchestratorPlanner: (a, p) => p.find((x) => x.value === state.orchPick) || p[0],
      applyModelSelectionOption: (_a, targetOpt, plannerOpt) => {
        if (plannerOpt) api.orchestratorPick.select(plannerOpt.value);
        api.setSelectedModel(targetOpt);
      },
    },
  };
}

test('session-model-service persists executor model and rejects pro/opus', () => {
  const stateDir = makeTmpDir();
  try {
    assert.equal(getConversationModelLock({}, { stateDir }).effectiveExecutorModelId, DEFAULT_EXECUTOR_MODEL);
    assert.equal(saveExecutorModel({ executorModelId: 'pro' }, { stateDir }).ok, false);
    assert.equal(saveExecutorModel({ executorModelId: 'claude-opus-5-5-high' }, { stateDir }).ok, false);

    const saved = saveExecutorModel({ executorModelId: 'gemini-4-neon-high', executorModelLabel: 'Gemini 4 Neon (High)' }, { stateDir, now: 1000 });
    assert.equal(saved.ok, true);
    assert.equal(saved.changed, true);

    const again = saveExecutorModel({ executorModelId: 'gemini-4-neon-high', executorModelLabel: 'Gemini 4 Neon (High)' }, { stateDir, now: 2000 });
    assert.equal(again.changed, false);

    const loaded = handleSessionModelRpc('studio.modelState.get', {}, { stateDir });
    assert.equal(loaded.executorModelId, 'gemini-4-neon-high');
    assert.equal(loaded.executorModelLabel, 'Gemini 4 Neon (High)');
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('session-model-service respects overwrite=false, allows manual opus lock, and prunes LRU', () => {
  const stateDir = makeTmpDir();
  try {
    const cid = '11111111-1111-4111-8111-111111111111';
    const r1 = saveConversationModelLock({
      cascadeId: cid,
      overwrite: false,
      lock: { modelId: 'gemini-4-neon-xhigh', label: 'Gemini Neon (XHigh)', source: 'init' },
    }, { stateDir, now: 100 });
    assert.equal(r1.saved, true);

    const r2 = saveConversationModelLock({
      cascadeId: cid,
      overwrite: false,
      lock: { modelId: 'gemini-4-carbon-high', label: 'Gemini Carbon (High)', source: 'init' },
    }, { stateDir, now: 200 });
    assert.equal(r2.saved, false);
    assert.equal(r2.lock.modelId, 'gemini-4-neon-xhigh');

    const r3 = saveConversationModelLock({
      cascadeId: cid,
      overwrite: true,
      lock: { modelId: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)', source: 'manual' },
    }, { stateDir, now: 300 });
    assert.equal(r3.saved, true);
    assert.equal(r3.lock.modelId, 'claude-opus-5-5-high');

    for (let i = 0; i < MAX_SESSION_MODEL_LOCKS + 10; i++) {
      const hex = i.toString(16).padStart(12, '0');
      saveConversationModelLock({
        cascadeId: `22222222-2222-4222-8222-${hex}`,
        overwrite: true,
        lock: { modelId: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', source: 'init' },
      }, { stateDir, now: 1000 + i });
    }
    assert.equal(Object.keys(readSessionModelState({ stateDir }).locks).length, MAX_SESSION_MODEL_LOCKS);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('session-model-service seeds initial model from transcript step 0 ignoring later host reset', () => {
  const stateDir = makeTmpDir();
  const brainDir = makeTmpDir('agy-brain-');
  try {
    const cid = 'bbb9d425-7a13-4c4f-86b4-ffb31387d7e6';
    const logsDir = path.join(brainDir, cid, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        content: '<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini Neon (XHigh).\n</USER_SETTINGS_CHANGE>',
      }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh' }),
      JSON.stringify({
        step_index: 166,
        type: 'USER_INPUT',
        content: '<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from Gemini Neon (XHigh) to Gemini Carbon (High).\n</USER_SETTINGS_CHANGE>',
      }),
      JSON.stringify({ step_index: 168, type: 'PLANNER_RESPONSE', model: 'gemini-4-carbon-high' }),
    ].join('\n'), 'utf8');

    const res = getConversationModelLock({ cascadeId: cid, seedFromTranscript: true }, { stateDir, brainDir, now: 5000 });
    assert.equal(res.seeded, true);
    assert.equal(res.lock.modelId, 'gemini-4-neon-xhigh');
    assert.equal(res.lock.label, 'Gemini Neon (XHigh)');
    assert.equal(res.lock.source, 'init_transcript');
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(brainDir, { recursive: true, force: true });
  }
});

test('desktop helpers resolve executor, preserve Orchestrator on transcript seed, and detect mismatch', () => {
  const { api, modelApi } = makeFakeModelApi();
  const explicit = resolveSyncedExecutorModel({ hostExecVal: 12, api });
  assert.equal(explicit.modelId, 'gemini-4-neon-high');
  assert.equal(explicit.explicit, true);

  const fallback = resolveSyncedExecutorModel({ hostExecVal: 0, api });
  assert.equal(fallback.modelId, 'gemini-4-neon-high');
  assert.equal(fallback.explicit, false);

  const transcriptLock = { isOrchestrator: false, modelId: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)', source: 'init_transcript' };
  const currentOrch = { opt: api.modelOptions[3], isOrchestrator: true, plannerOpt: api.orchestratorPlanners[1] };
  assert.equal(isSelectionMatchingLock(currentOrch, transcriptLock, modelApi), false);
  const target = resolveLockTargetOption(api, transcriptLock, modelApi, currentOrch);
  assert.equal(target.isOrchestrator, true);
  assert.equal(target.plannerOpt.modelId, 'gemini-4-neon-xhigh');

  const directLock = buildLockFromSelection({ opt: api.modelOptions[0], isOrchestrator: false }, 'manual', 100);
  assert.equal(isSelectionMatchingLock({ opt: api.modelOptions[1], isOrchestrator: false }, directLock, modelApi), false);
  assert.equal(isSelectionMatchingLock({ opt: api.modelOptions[0], isOrchestrator: false }, directLock, modelApi), true);
});

test('createSessionModelLockRuntime restores mismatched model once after restart and notifies', async () => {
  const { api, state, calls, modelApi } = makeFakeModelApi();
  // Host restarted and reset active model to Carbon (High).
  state.selected = api.modelOptions[1];
  const notices = [];
  const savedLocks = [];
  const syncedExecs = [];
  const cid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const listeners = new Set();
  const store = {
    getState: () => ({ modelSelection: { default: { model: state.selected.value }, byConversation: { [cid]: { model: state.selected.value } } } }),
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
  };
  const rpc = {
    studio: {
      modelState: {
        get: async () => ({
          ok: true,
          lock: { isOrchestrator: false, modelId: 'gemini-4-neon-xhigh', modelValue: 10, label: 'Gemini 4 Neon (XHigh)', source: 'init' },
        }),
        setExecutor: async (p) => { syncedExecs.push(p); return { ok: true }; },
        setLock: async (p) => { savedLocks.push(p); return { ok: true, lock: p.lock }; },
      },
    },
  };
  const rt = createSessionModelLockRuntime({
    studioPrefs: { getHostPref: () => 12, subscribe: () => () => {} },
    modelApi,
    rpc,
    showNotice: (m) => notices.push(m),
    getLocation: () => ({ pathname: `/c/${cid}`, search: '' }),
    getStore: () => store,
    now: () => 10000,
  });

  rt.sync();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(syncedExecs.length, 1);
  assert.equal(syncedExecs[0].executorModelId, 'gemini-4-neon-high');
  assert.equal(state.selected.modelId, 'gemini-4-neon-xhigh');
  assert.equal(calls.length, 1);
  assert.equal(notices.length, 1);

  // Calling sync again must not loop or notify again.
  assert.equal(rt.sync(), false);
  assert.equal(calls.length, 1);
  assert.equal(savedLocks.length, 0);

  // Manual remote pick updates lock with overwrite=true.
  state.selected = api.modelOptions[1];
  rt.recordManualSelection(cid, null);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(savedLocks.length, 1);
  assert.equal(savedLocks[0].overwrite, true);
  assert.equal(savedLocks[0].lock.modelId, 'gemini-4-carbon-high');
  assert.equal(savedLocks[0].lock.source, 'manual');

  rt.dispose();
});

test('createSessionModelLockRuntime stops looping and notifies once when locked model is unavailable', async () => {
  const { api, state, calls, modelApi } = makeFakeModelApi();
  state.selected = api.modelOptions[0];
  const notices = [];
  const cid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const store = {
    getState: () => ({ modelSelection: { default: { model: state.selected.value } } }),
    subscribe: () => () => {},
  };
  const rpc = {
    studio: {
      modelState: {
        get: async () => ({
          ok: true,
          lock: { isOrchestrator: false, modelId: 'retired-model-x', label: 'Retired Model X', source: 'init' },
        }),
        setExecutor: async () => ({ ok: true }),
        setLock: async () => ({ ok: true }),
      },
    },
  };
  const rt = createSessionModelLockRuntime({
    studioPrefs: { getHostPref: () => 0, subscribe: () => () => {} },
    modelApi,
    rpc,
    showNotice: (m) => notices.push(m),
    getLocation: () => ({ pathname: `/c/${cid}`, search: '' }),
    getStore: () => store,
    now: () => 10000,
  });

  rt.sync();
  await new Promise((r) => setTimeout(r, 15));
  rt.sync();
  assert.equal(calls.length, 0);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /Retired Model X/);
  rt.dispose();
});

test('custom model lock requires matching customLabel and never collides with built-in option', () => {
  const { api, modelApi } = makeFakeModelApi();
  api.customModels = [{ value: 10, modelId: 'gemini-4-neon-xhigh', label: 'My Custom Neon', customLabel: 'My Custom Neon' }];
  const customLock = {
    isOrchestrator: false, modelId: 'gemini-4-neon-xhigh', modelValue: 10,
    label: 'My Custom Neon', customLabel: 'My Custom Neon', source: 'manual',
  };
  const builtinSel = { opt: api.modelOptions[0], isOrchestrator: false };
  const customSel = { opt: api.customModels[0], isOrchestrator: false };
  assert.equal(isSelectionMatchingLock(builtinSel, customLock, modelApi), false);
  assert.equal(isSelectionMatchingLock(customSel, customLock, modelApi), true);
  const resolved = resolveLockTargetOption(api, customLock, modelApi, builtinSel);
  assert.equal(resolved.opt.customLabel, 'My Custom Neon');
});

test('initial matching lock marks conversation checked so later internal stage switch is not reverted', async () => {
  const { api, state, calls, modelApi } = makeFakeModelApi();
  state.selected = api.modelOptions[3]; // Orchestrator
  state.orchPick = 10; // Gemini 4 Neon (XHigh)
  const cid = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const store = {
    getState: () => ({ modelSelection: { default: { model: state.selected.value }, orchestratorByConversation: { [cid]: state.orchPick } } }),
    subscribe: () => () => {},
  };
  const rpc = {
    studio: {
      modelState: {
        get: async () => ({
          ok: true,
          lock: {
            isOrchestrator: true, modelId: 'gemini-pro-orchestrator', modelValue: 90,
            plannerModelId: 'gemini-4-neon-xhigh', plannerValue: 10, plannerLabel: 'Gemini 4 Neon (XHigh)', source: 'init',
          },
        }),
        setExecutor: async () => ({ ok: true }),
        setLock: async () => ({ ok: true }),
      },
    },
  };
  const rt = createSessionModelLockRuntime({
    studioPrefs: { getHostPref: () => 12, subscribe: () => () => {} },
    modelApi, rpc, getLocation: () => ({ pathname: `/c/${cid}`, search: '' }), getStore: () => store, now: () => 10000,
  });

  rt.sync();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(calls.length, 0);

  // Subsequent internal switch within the same session must NOT trigger forced restore.
  state.orchPick = 11;
  assert.equal(rt.sync(), false);
  assert.equal(calls.length, 0);
  rt.dispose();
});

test('opening an unlocked existing conversation never seeds step-0 transcript to clobber current live selection', async () => {
  const { api, state, calls, modelApi } = makeFakeModelApi();
  // Live UI is currently on Helium/Neon (XHigh); must stay put and be locked as init instead of seeding old step-0 Carbon.
  state.selected = api.modelOptions[0];
  const cid = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const getCalls = [];
  const savedLocks = [];
  const store = {
    getState: () => ({ modelSelection: { default: { model: state.selected.value }, byConversation: { [cid]: { model: state.selected.value } } } }),
    subscribe: () => () => {},
  };
  const rpc = {
    studio: {
      modelState: {
        get: async (p) => { getCalls.push(p); return { ok: true, lock: null }; },
        setExecutor: async () => ({ ok: true }),
        setLock: async (p) => { savedLocks.push(p); return { ok: true, lock: p.lock }; },
      },
    },
  };
  const rt = createSessionModelLockRuntime({
    studioPrefs: { getHostPref: () => 12, subscribe: () => () => {} },
    modelApi, rpc, getLocation: () => ({ pathname: `/c/${cid}`, search: '' }), getStore: () => store, now: () => 10000,
  });

  rt.sync();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(getCalls.length, 1);
  assert.equal(getCalls[0].seedFromTranscript, false);
  assert.equal(calls.length, 0);
  assert.equal(savedLocks.length, 1);
  assert.equal(savedLocks[0].overwrite, false);
  assert.equal(savedLocks[0].lock.modelId, 'gemini-4-neon-xhigh');
  assert.equal(savedLocks[0].lock.source, 'init');
  rt.dispose();
});
