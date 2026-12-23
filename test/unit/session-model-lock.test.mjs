import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createModelApi } from '../../desktop/core/model-api.mjs';
import { createTapModelController } from '../../desktop/modules/remote-tap-models.mjs';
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

test('session-model-service keeps initial lock immutable against subsequent overwrites and prunes LRU', () => {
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
    assert.equal(r3.saved, false);
    assert.equal(r3.lock.modelId, 'gemini-4-neon-xhigh');

    for (let i = 0; i < MAX_SESSION_MODEL_LOCKS + 10; i++) {
      const hex = i.toString(16).padStart(12, '0');
      saveConversationModelLock({
        cascadeId: `22222222-2222-4222-8222-${hex}`,
        overwrite: false,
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
    assert.equal(getConversationModelLock({ cascadeId: cid }, { stateDir }).lock, null);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(brainDir, { recursive: true, force: true });
  }
});

test('desktop helpers resolve executor, ignore transcript hints, and detect mismatch', () => {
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
  assert.equal(resolveLockTargetOption(api, transcriptLock, modelApi, currentOrch), null);

  const directLock = buildLockFromSelection({ opt: api.modelOptions[0], isOrchestrator: false }, 'manual', 100);
  assert.equal(isSelectionMatchingLock({ opt: api.modelOptions[1], isOrchestrator: false }, directLock, modelApi), false);
  assert.equal(isSelectionMatchingLock({ opt: api.modelOptions[0], isOrchestrator: false }, directLock, modelApi), true);
});

test('createSessionModelLockRuntime restores mismatched model once after restart silently', async () => {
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
    rt: { projects: { showProjectsFloatingNotice: (m) => notices.push(m) } },
    studioPrefs: { getHostPref: () => 12, subscribe: () => () => {} },
    modelApi,
    rpc,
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
  assert.equal(notices.length, 0);

  // Calling sync again must not loop or notify, and no manual override hook exists.
  assert.equal(rt.sync(), false);
  assert.equal(calls.length, 1);
  assert.equal(savedLocks.length, 0);
  assert.equal(notices.length, 0);
  assert.equal('recordManualSelection' in rt, false);

  rt.dispose();
});

test('createSessionModelLockRuntime stops looping silently when locked model is unavailable', async () => {
  const { api, state, calls, modelApi } = makeFakeModelApi();
  state.selected = api.modelOptions[0];
  const notices = [];
  const cid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const store = {
    getState: () => ({ modelSelection: { byConversation: { [cid]: { model: state.selected.value } } } }),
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
    rt: { projects: { showProjectsFloatingNotice: (m) => notices.push(m) } },
    studioPrefs: { getHostPref: () => 0, subscribe: () => () => {} },
    modelApi,
    rpc,
    getLocation: () => ({ pathname: `/c/${cid}`, search: '' }),
    getStore: () => store,
    now: () => 10000,
  });

  rt.sync();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(rt.sync(), false);
  assert.equal(calls.length, 0);
  assert.equal(notices.length, 0);

  // Once the previously missing model appears in catalog, sync silently restores it once.
  api.modelOptions.push({ value: 99, modelId: 'retired-model-x', label: 'Retired Model X', isAvailable: true });
  assert.equal(rt.sync(), true);
  assert.equal(state.selected.modelId, 'retired-model-x');
  assert.equal(calls.length, 1);
  assert.equal(notices.length, 0);
  assert.equal(rt.sync(), false);
  assert.equal(calls.length, 1);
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
    getState: () => ({ modelSelection: { byConversation: { [cid]: { model: state.selected.value } }, orchestratorByConversation: { [cid]: state.orchPick } } }),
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

const cidA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const cidB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const settle = () => new Promise((resolve) => setImmediate(resolve));

function sessionFixture(t, lock = null) {
  const { api, modelApi, calls } = makeFakeModelApi();
  const carbon = { value: 1667, modelId: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' };
  const neon = { value: 1537, modelId: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' };
  api.modelOptions.splice(3, 1, carbon, neon);
  const ms = { default: { model: 10 }, byConversation: {}, orchestratorByConversation: { '': 11 } };
  const saves = [], notices = [], actions = [], listeners = new Set();
  const store = {
    getState: () => ({ modelSelection: ms }),
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    dispatch(action) {
      actions.push(action);
      const { cascadeId, model } = action.payload;
      if (cascadeId && action.type === 'modelSelection/modelPicked') ms.byConversation[cascadeId] = { model };
      if (cascadeId && action.type === 'modelSelection/orchestratorModelPicked' && !store.ignorePlanner) {
        ms.orchestratorByConversation[cascadeId] = model;
      }
      for (const listener of listeners) listener();
      return action;
    },
  };
  const original = store.dispatch;
  const modelState = {
    get: async () => ({ ok: true, lock }),
    setLock: async (p) => { saves.push(p); return { ok: true, lock: p.lock }; },
  };
  const runtime = createSessionModelLockRuntime({
    rt: { projects: { showProjectsFloatingNotice: (m) => notices.push(m) } },
    modelApi, rpc: { studio: { modelState } }, getStore: () => store,
    getLocation: () => ({ pathname: '/c/' + cidA }),
  });
  t.after(() => runtime.dispose());
  return { api, carbon, neon, modelApi, calls, ms, saves, notices, actions, store, original, modelState, runtime, listeners };
}

test('P1.1 failed reads retry and global defaults never initialize an unhydrated CID', async (t) => {
  const { runtime, ms, saves, modelState, api } = sessionFixture(t);
  let count = 0;
  modelState.get = async () => {
    count++;
    if (count === 1) throw new Error('offline');
    if (count === 2) return { ok: false, error: 'rpc_error' };
    return { ok: true, lock: null };
  };
  api.cascadeId = cidB;
  ms.byConversation[cidA] = { model: 11 };
  for (let n = 0; n < 2; n++) {
    runtime.sync();
    await settle();
    assert.equal(saves.length, 0);
  }
  delete ms.byConversation[cidA];
  runtime.sync();
  await settle();
  assert.equal(count, 3);
  assert.equal(saves.length, 0);
  ms.byConversation[cidA] = { model: 11 };
  runtime.sync();
  await settle();
  assert.equal(saves.length, 1);
  assert.equal(saves[0].lock.modelValue, 11);
});

test('P1.1 transcript hint is never restored and upgrades once to an immutable init lock', async (t) => {
  const stateDir = makeTmpDir();
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const hint = { source: 'init_transcript', modelId: 'gemini-4-neon-xhigh' };
  saveConversationModelLock({ cascadeId: cidA, lock: hint }, { stateDir });
  const { runtime, ms, calls, modelState } = sessionFixture(t);
  modelState.get = (p) => getConversationModelLock(p, { stateDir });
  modelState.setLock = (p) => saveConversationModelLock(p, { stateDir });
  runtime.sync();
  await settle();
  assert.equal(readSessionModelState({ stateDir }).locks[cidA].source, 'init_transcript');
  ms.byConversation[cidA] = { model: 11 };
  runtime.sync();
  await settle();
  assert.equal(calls.length, 0);
  const init = readSessionModelState({ stateDir }).locks[cidA];
  assert.equal(init.source, 'init');
  assert.equal(init.modelValue, 11);
  const retry = saveConversationModelLock({
    cascadeId: cidA, overwrite: true, lock: { source: 'manual', modelId: 'other' },
  }, { stateDir });
  assert.equal(retry.saved, false);
  assert.equal(retry.lock.modelValue, 11);
});

test('P1.2 mid-session picker dispatches never overwrite lock or wrap store.dispatch', async (t) => {
  const { runtime, ms, saves, store, original, listeners } = sessionFixture(t, { modelValue: 10 });
  ms.byConversation[cidA] = { model: 10 };
  runtime.sync();
  await settle();
  assert.equal(store.dispatch, original);
  store.dispatch({ type: 'modelSelection/orchestratorModelPicked', payload: { cascadeId: cidA, model: 10 } });
  store.dispatch({ type: 'modelSelection/modelPicked', payload: { cascadeId: cidA, model: 1537 } });
  await settle();
  assert.equal(saves.length, 0);
  runtime.dispose();
  assert.equal(store.dispatch, original);
  assert.equal(listeners.size, 0);
});

test('P1.2 remote tap selectModel dispatches to store without overwriting conversation lock', async (t) => {
  const { runtime, store, modelApi, saves, api } = sessionFixture(t);
  runtime.sync();
  await settle();
  store.getState = () => ({
    userStatus: { cascadeModelConfigData: { clientModelConfigs: api.modelOptions } },
    modelSelection: { default: { model: 10 } },
  });
  const controller = createTapModelController({
    modelApi, locateHandles: () => ({ store }), safeCall: (fn) => fn(), uuidRe: /^[a-f0-9-]+$/,
  });
  const result = controller.selectModel({ cascadeId: cidB, model: 1537, plannerModel: 11 });
  assert.equal(result.ok, true);
  assert.equal(result.selected.value, 10);
  await settle();
  assert.equal(saves.length, 0);
});

test('P1.3 exact Orchestrator and planner IDs beat conflicting values, missing CID planner stays pending', async (t) => {
  const lock = {
    isOrchestrator: true, modelId: 'gemini-pro-orchestrator-neon', modelValue: 1667,
    plannerModelId: 'gemini-4-carbon-high', plannerValue: 10, source: 'manual',
  };
  const { runtime, modelApi, api, store, actions, saves, notices, neon, carbon, ms } = sessionFixture(t, lock);
  const target = resolveLockTargetOption(api, lock, modelApi);
  assert.equal(target.opt, neon);
  assert.equal(target.plannerOpt.value, 11);
  assert.equal(isSelectionMatchingLock({ ...target, opt: carbon }, lock), false);
  assert.equal(isSelectionMatchingLock({ ...target, plannerOpt: null }, lock), false);
  ms.byConversation[cidA] = { model: 1667 };
  store.ignorePlanner = true;
  modelApi.applyModelSelectionOption = createModelApi({
    state: {}, projects: { resolveProjectsStoreAndBindings: () => ({ store }) },
  }).applyModelSelectionOption;
  runtime.sync();
  await settle();
  assert.deepEqual(actions.map(({ payload }) => payload), [
    { cascadeId: cidA, conversationId: cidA, model: 11 },
    { cascadeId: cidA, conversationId: cidA, model: 1537 },
  ]);
  assert.equal(notices.length, 0);
  assert.equal(ms.orchestratorByConversation[cidA], undefined);
  store.ignorePlanner = false;
  assert.equal(runtime.sync(), true);
  assert.equal(notices.length, 0);
  assert.equal(ms.orchestratorByConversation[cidA], 11);
  ms.orchestratorByConversation[cidA] = 10;
  assert.equal(runtime.sync(), false);
  assert.equal(actions.length, 4);
  assert.equal(saves.length, 0);
});

test('P1.4 unloaded or unresolved executor preserves durable value and in-flight preference change is resent', async (t) => {
  const { modelApi, api } = makeFakeModelApi();
  const stateDir = makeTmpDir();
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  saveExecutorModel({ executorModelId: 'previous' }, { stateDir });
  let pref, finish;
  const writes = [];
  const runtime = createSessionModelLockRuntime({
    modelApi, studioPrefs: { getHostPref: () => pref },
    rpc: { studio: { modelState: { setExecutor: async (p) => {
      writes.push(p.executorModelId);
      if (writes.length === 1) await new Promise((resolve) => { finish = resolve; });
      return saveExecutorModel(p, { stateDir });
    } } } },
  });
  t.after(() => runtime.dispose());
  for (pref of [undefined, null, '', false, -1, 999]) runtime.sync();
  await settle();
  assert.deepEqual(writes, []);
  assert.equal(readSessionModelState({ stateDir }).executorModelId, 'previous');
  pref = 10;
  runtime.sync();
  await settle();
  pref = '11';
  runtime.sync();
  finish();
  await settle();
  assert.deepEqual(writes, ['gemini-4-neon-xhigh', 'gemini-4-carbon-high']);
  assert.equal(readSessionModelState({ stateDir }).executorModelId, 'gemini-4-carbon-high');
  assert.equal(resolveSyncedExecutorModel({ hostExecVal: '0', api }).modelId, DEFAULT_EXECUTOR_MODEL);
});

test('remote rc~ conversation aligns regular model once from first valid trajectory step without RPC or notices', () => {
  const { api, state, calls, modelApi } = makeFakeModelApi();
  state.selected = api.modelOptions[0]; // Gemini 4 Neon (XHigh)
  const remoteCid = 'rc~win-5080~11111111-1111-4111-8111-111111111111';
  const rpcCalls = [];
  const notices = [];
  const store = {
    getState: () => ({ modelSelection: { default: { model: state.selected.value }, byConversation: { [remoteCid]: { model: state.selected.value } } } }),
    subscribe: () => () => {},
  };
  const slice = {
    conversationId: remoteCid,
    stepsInSlice: [
      { type: 23, step: { case: 'checkpoint' }, metadata: { modelUsage: { model: 'gemini-4-neon-high' } } },
      { stepIndex: 1, metadata: { isSubagent: true, modelUsage: { model: 'gemini-4-neon-high' } } },
      { stepIndex: 2, metadata: { executionId: 'exec-1', modelUsage: { model: 'gemini-4-carbon-high' } } },
      { stepIndex: 3, metadata: { executionId: 'exec-2', modelUsage: { model: 'gemini-4-neon-high' } } },
    ],
    generatorMetadatasInSlice: [
      { executionId: 'exec-1', modelName: 'gemini-4-carbon-high' },
    ],
  };
  const runtime = createSessionModelLockRuntime({
    rt: { projects: { showProjectsFloatingNotice: (m) => notices.push(m) } },
    modelApi,
    rpc: {
      studio: {
        modelState: {
          get: async (p) => { rpcCalls.push(['get', p]); return { ok: true, lock: null }; },
          setLock: async (p) => { rpcCalls.push(['setLock', p]); return { ok: true, lock: p.lock }; },
        },
      },
    },
    getLocation: () => ({ pathname: `/c/${remoteCid}`, search: '' }),
    getStore: () => store,
    getTrajectorySlice: (cid, opts) => (cid === remoteCid && opts?.requireCidMatch ? slice : null),
  });

  assert.equal(runtime.sync(), true);
  assert.equal(state.selected.modelId, 'gemini-4-carbon-high');
  assert.equal(calls.length, 1);
  assert.equal(rpcCalls.length, 0);
  assert.equal(notices.length, 0);

  // Subsequent sync must not re-apply even if local selection changes later.
  state.selected = api.modelOptions[0];
  assert.equal(runtime.sync(), false);
  assert.equal(calls.length, 1);
  assert.equal(rpcCalls.length, 0);
  runtime.dispose();
});

test('remote rc~ conversation aligns Orchestrator + planner once from trajectory generator metadata', () => {
  const { api, state, calls, modelApi } = makeFakeModelApi();
  state.selected = api.modelOptions[0];
  state.orchPick = 10;
  const remoteCid = 'rc~win-5080~22222222-2222-4222-8222-222222222222';
  const rpcCalls = [];
  const store = {
    getState: () => ({
      modelSelection: {
        default: { model: state.selected.value },
        byConversation: { [remoteCid]: { model: state.selected.value } },
        orchestratorByConversation: { [remoteCid]: state.orchPick },
      },
    }),
    subscribe: () => () => {},
  };
  const slice = {
    conversationId: remoteCid,
    stepsInSlice: [
      { stepIndex: 0, metadata: {} },
      { stepIndex: 1, metadata: { executionId: 'exec-orch', modelUsage: { model: 'gemini-4-neon-high' } } },
    ],
    generatorMetadatasInSlice: [
      { executionId: 'exec-orch', plannerConfig: { planModel: 'gemini-4-carbon-high', modelName: 'gemini-4-neon-high' } },
    ],
  };
  const runtime = createSessionModelLockRuntime({
    modelApi,
    rpc: {
      studio: {
        modelState: {
          get: async (p) => { rpcCalls.push(['get', p]); return { ok: true, lock: null }; },
          setLock: async (p) => { rpcCalls.push(['setLock', p]); return { ok: true, lock: p.lock }; },
        },
      },
    },
    getLocation: () => ({ pathname: `/c/${remoteCid}`, search: '' }),
    getStore: () => store,
    getTrajectorySlice: (cid, opts) => (cid === remoteCid && opts?.requireCidMatch ? slice : null),
  });

  assert.equal(runtime.sync(), true);
  assert.equal(state.selected.modelId, 'gemini-pro-orchestrator');
  assert.equal(state.orchPick, 11);
  assert.equal(calls.length, 2);
  assert.equal(rpcCalls.length, 0);

  // Calling sync again must not re-apply.
  assert.equal(runtime.sync(), false);
  assert.equal(calls.length, 2);
  runtime.dispose();
});

test('cross-device externalLockedReason makes model capsule directly read-only without opening dropdown', async () => {
  const src = fs.readFileSync(new URL('../../vendor/agy-capsule/model_picker.mjs', import.meta.url), 'utf8');
  const cssSrc = fs.readFileSync(new URL('../../desktop/modules/capsule-picker.mjs', import.meta.url), 'utf8');
  assert.equal(src.includes('readWithLock'), false, 'no dangling readWithLock references');
  assert.match(src, /button\.popoverTargetElement\s*=\s*locked\s*\?\s*null\s*:\s*panel/);
  assert.match(src, /button\.dataset\.locked\s*=\s*'1'/);
  assert.match(src, /if\s*\(currentExternalLockedReason\)\s*\{\s*close\(\);\s*return;\s*\}/);
  assert.match(cssSrc, /\[data-el="modelPicker"\]\[data-locked="1"\]\s*\.dk-mp-down\s*\{\s*display:\s*none/);
});
