import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

import { createStudioPrefsRuntime } from '../../desktop/modules/studio-prefs.mjs';
import { sanitizeStudioPrefs } from '../../studio/shared/prefs-schema.mjs';

function setupDomHarness(t, rpcHandler) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/' });
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    localStorage: globalThis.localStorage,
    CustomEvent: globalThis.CustomEvent,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.CustomEvent = dom.window.CustomEvent;
  dom.window.__agProjectCall = rpcHandler;
  t.mock.timers.enable({ apis: ['setTimeout'] });

  return {
    dom,
    cleanup(runtime) {
      try {
        runtime?.dispose?.();
      } finally {
        t.mock.timers.reset();
        globalThis.window = saved.window;
        globalThis.document = saved.document;
        globalThis.localStorage = saved.localStorage;
        globalThis.CustomEvent = saved.CustomEvent;
        dom.window.close();
      }
    },
  };
}

async function flushMicrotasks(turns = 4) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

test('studio-prefs merges rapid back-to-back patches (flat & nested plain objects) within 60ms and survives echoed res.prefs', async (t) => {
  const savePayloads = [];
  let daemonPrefs = sanitizeStudioPrefs({
    appearanceWallpaper: 'wp-01',
    appearanceWallpaperOpacity: 35,
    appearanceWallpaperBlur: 8,
    appearanceWallpaperDim: 35,
    updatedAt: 100,
  });

  const harness = setupDomHarness(t, async (action, payload) => {
    if (action === 'studio.prefs.get') {
      return { ok: true, prefs: daemonPrefs };
    }
    if (action === 'studio.prefs.save') {
      savePayloads.push(JSON.parse(JSON.stringify(payload)));
      daemonPrefs = sanitizeStudioPrefs({
        ...daemonPrefs,
        ...payload,
        updatedAt: Math.max(daemonPrefs.updatedAt + 1, Number(payload.updatedAt) || 0),
      });
      return {
        ok: true,
        prefs: {
          ...daemonPrefs,
          ...(payload.appearance ? { appearance: payload.appearance } : {}),
        },
      };
    }
    return { ok: true };
  });

  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: daemonPrefs });
  try {
    // Rapid back-to-back slider & nested object patches within 5ms
    studioPrefs.patch({
      appearanceWallpaperOpacity: 55,
      appearance: { wallpaperOpacity: 0.55 },
      hiddenModels: ['model-a'],
      nestedClear: { a: 1 },
    });
    t.mock.timers.tick(2);
    studioPrefs.patch({
      appearanceWallpaperBlur: 12,
      appearance: { wallpaperBlur: 12 },
      hiddenModels: ['model-b'],
      nestedClear: null,
    });
    t.mock.timers.tick(2);
    studioPrefs.patch({
      appearanceWallpaperDim: 25,
      appearance: { wallpaperDim: 0.25 },
    });

    // Still inside the 60ms debounce window: no RPC sent yet
    assert.equal(savePayloads.length, 0);

    t.mock.timers.tick(65);
    await flushMicrotasks();

    assert.equal(savePayloads.length, 1, 'rapid patches within 60ms must coalesce into a single save RPC');
    const sent = savePayloads[0];
    assert.deepEqual(sent.appearance, {
      wallpaperOpacity: 0.55,
      wallpaperBlur: 12,
      wallpaperDim: 0.25,
    });
    assert.equal(sent.appearanceWallpaperOpacity, 55);
    assert.equal(sent.appearanceWallpaperBlur, 12);
    assert.equal(sent.appearanceWallpaperDim, 25);
    assert.deepEqual(sent.hiddenModels, ['model-b'], 'arrays must be replaced by newer value');
    assert.equal(sent.nestedClear, null, 'null must replace prior plain object');

    // Echoed res.prefs must preserve all three slider values in state
    const cur = studioPrefs.get();
    assert.equal(cur.appearanceWallpaperOpacity, 55);
    assert.equal(cur.appearanceWallpaperBlur, 12);
    assert.equal(cur.appearanceWallpaperDim, 25);
    assert.equal(harness.dom.window.localStorage.getItem('agy_studio_prefs_cache_v1'), null);
  } finally {
    harness.cleanup(studioPrefs);
  }
});

test('studio-prefs snapshots pending patch before RPC and ignores stale in-flight res.prefs echo', async (t) => {
  const savePayloads = [];
  const pendingResolvers = [];
  let daemonPrefs = sanitizeStudioPrefs({
    appearanceWallpaperOpacity: 35,
    appearanceWallpaperBlur: 8,
    appearanceWallpaperDim: 35,
    updatedAt: 100,
  });

  const harness = setupDomHarness(t, (action, payload) => {
    if (action === 'studio.prefs.get') {
      return Promise.resolve({ ok: true, prefs: daemonPrefs });
    }
    if (action === 'studio.prefs.save') {
      savePayloads.push(JSON.parse(JSON.stringify(payload)));
      return new Promise((resolve) => {
        pendingResolvers.push({ payload, resolve });
      });
    }
    return Promise.resolve({ ok: true });
  });

  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: daemonPrefs });
  try {
    // 1. Trigger first save and let the 60ms debounce fire (RPC #1 is now in flight)
    studioPrefs.patch({ appearanceWallpaperOpacity: 55 });
    t.mock.timers.tick(65);
    assert.equal(savePayloads.length, 1);
    assert.equal(savePayloads[0].appearanceWallpaperOpacity, 55);

    // 2. While RPC #1 is in flight, user changes blur and dim rapidly
    studioPrefs.patch({ appearanceWallpaperBlur: 12 });
    t.mock.timers.tick(2);
    studioPrefs.patch({ appearanceWallpaperDim: 25 });

    // 3. RPC #1 resolves with stale server state (old blur=8, dim=35) and a higher server updatedAt
    const first = pendingResolvers.shift();
    daemonPrefs = sanitizeStudioPrefs({
      ...daemonPrefs,
      ...first.payload,
      updatedAt: studioPrefs.get().updatedAt + 500,
    });
    first.resolve({ ok: true, prefs: daemonPrefs });
    await flushMicrotasks();

    // Stale RPC #1 echo must NOT revert blur or dim
    assert.equal(studioPrefs.get().appearanceWallpaperOpacity, 55);
    assert.equal(studioPrefs.get().appearanceWallpaperBlur, 12);
    assert.equal(studioPrefs.get().appearanceWallpaperDim, 25);

    // 4. Advance debounce timer so RPC #2 flushes the accumulated blur + dim changes
    t.mock.timers.tick(65);
    assert.equal(savePayloads.length, 2);
    assert.equal(savePayloads[1].appearanceWallpaperBlur, 12);
    assert.equal(savePayloads[1].appearanceWallpaperDim, 25);
    assert.equal(savePayloads[1].appearanceWallpaperOpacity, undefined, 'RPC #2 must only carry patches queued after RPC #1 snapshot');

    const second = pendingResolvers.shift();
    daemonPrefs = sanitizeStudioPrefs({
      ...daemonPrefs,
      ...second.payload,
      updatedAt: Math.max(daemonPrefs.updatedAt + 1, second.payload.updatedAt),
    });
    second.resolve({ ok: true, prefs: daemonPrefs });
    await flushMicrotasks();

    assert.equal(studioPrefs.get().appearanceWallpaperOpacity, 55);
    assert.equal(studioPrefs.get().appearanceWallpaperBlur, 12);
    assert.equal(studioPrefs.get().appearanceWallpaperDim, 25);
  } finally {
    harness.cleanup(studioPrefs);
  }
});

test('studio-prefs reset cancels queued debounced patch so stale keys are not sent after reset', async (t) => {
  const savePayloads = [];
  const harness = setupDomHarness(t, async (action, payload) => {
    if (action === 'studio.prefs.get') {
      return { ok: true, prefs: sanitizeStudioPrefs({ updatedAt: 1 }) };
    }
    if (action === 'studio.prefs.save') {
      savePayloads.push(JSON.parse(JSON.stringify(payload)));
      return { ok: true, prefs: sanitizeStudioPrefs({ updatedAt: payload.updatedAt }) };
    }
    return { ok: true };
  });

  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { appearanceWallpaperOpacity: 35, updatedAt: 1 } });
  try {
    studioPrefs.patch({ appearanceWallpaperOpacity: 77 });
    t.mock.timers.tick(10);
    studioPrefs.reset();
    t.mock.timers.tick(100);
    await flushMicrotasks();

    assert.equal(savePayloads.length, 1);
    assert.equal(savePayloads[0].reset, true);
    assert.equal(savePayloads[0].appearanceWallpaperOpacity, undefined);
    assert.equal(studioPrefs.get().appearanceWallpaperOpacity, 35);
  } finally {
    harness.cleanup(studioPrefs);
  }
});

test('studio-prefs escalates failed reset + rapid patch within 450ms to full replace and syncs DOM/listeners on drifted confirm', async (t) => {
  const savePayloads = [];
  let daemonPrefs = sanitizeStudioPrefs({
    appearanceAccent: 'emerald',
    appearanceWallpaperOpacity: 80,
    appearanceWallpaperBlur: 18,
    updatedAt: 50,
  });
  let failFirstReset = true;

  const harness = setupDomHarness(t, async (action, payload) => {
    if (action === 'studio.prefs.get') return { ok: true, prefs: daemonPrefs };
    if (action === 'studio.prefs.save') {
      savePayloads.push(JSON.parse(JSON.stringify(payload)));
      if (payload.reset && failFirstReset) {
        failFirstReset = false;
        return { ok: false, error: 'transient_pipe_busy' };
      }
      if (payload.replace && payload.prefs) {
        daemonPrefs = sanitizeStudioPrefs({
          ...payload.prefs,
          appearanceAccent: 'indigo', // simulate daemon-side canonicalization drift
          motionLevel: 'reduced',
          updatedAt: Math.max(daemonPrefs.updatedAt + 1, Number(payload.updatedAt) || 0),
        });
      } else {
        daemonPrefs = sanitizeStudioPrefs({
          ...daemonPrefs,
          ...payload,
          updatedAt: Math.max(daemonPrefs.updatedAt + 1, Number(payload.updatedAt) || 0),
        });
      }
      return { ok: true, prefs: daemonPrefs };
    }
    return { ok: true };
  });

  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: daemonPrefs });
  const reasons = [];
  const off = studioPrefs.subscribe((_snap, reason) => reasons.push(reason));
  try {
    studioPrefs.reset();
    await flushMicrotasks();
    assert.equal(savePayloads.length, 1);
    assert.equal(savePayloads[0].reset, true);

    // Patch arrives within 450ms retry window after failed reset
    t.mock.timers.tick(100);
    studioPrefs.patch({ appearanceWallpaperBlur: 12 });
    t.mock.timers.tick(65);
    await flushMicrotasks();

    assert.equal(savePayloads.length, 2);
    assert.equal(savePayloads[1].replace, true, 'failed reset + rapid patch must escalate to full replace');
    assert.equal(savePayloads[1].prefs.appearanceWallpaperOpacity, 35, 'reset default opacity must survive');
    assert.equal(savePayloads[1].prefs.appearanceWallpaperBlur, 12, 'post-reset patch must be included');
    assert.equal(studioPrefs.get().appearanceAccent, 'indigo');
    assert.equal(studioPrefs.get().motionLevel, 'reduced');
    assert.equal(harness.dom.window.document.documentElement.getAttribute('data-agy-motion'), 'reduced');
    assert.ok(reasons.includes('daemon-confirm'), 'drifted daemon confirm must notify listeners and update DOM');
  } finally {
    off();
    harness.cleanup(studioPrefs);
  }
});

test('studio-prefs importConfig patches partial standalone JSON without resetting unrelated prefs, replaces full export, and rejects malformed payloads', async (t) => {
  const savePayloads = [];
  const harness = setupDomHarness(t, async (action, payload) => {
    if (action === 'studio.prefs.save') {
      savePayloads.push(JSON.parse(JSON.stringify(payload)));
      return { ok: true, prefs: sanitizeStudioPrefs({ ...payload, ...(payload.prefs || {}), updatedAt: payload.updatedAt }) };
    }
    return { ok: true };
  });

  const studioPrefs = createStudioPrefsRuntime({
    initialPrefs: {
      motionLevel: 'off',
      hideThinkingProse: false,
      autoCompactMode: 'off',
      opusGateMode: 'off',
      updatedAt: 10,
    },
  });
  try {
    // 1. Malformed payloads are rejected without mutating state
    for (const bad of [null, 'str', [], 42]) {
      assert.deepEqual(await studioPrefs.importConfig(bad), { ok: false, error: 'invalid_json' });
    }
    for (const badStudio of [{ studioPrefs: [] }, { studioPrefs: null }, { studioPrefs: 'nope' }]) {
      assert.deepEqual(await studioPrefs.importConfig(badStudio), { ok: false, error: 'invalid_studio_prefs' });
    }
    assert.deepEqual(await studioPrefs.importConfig({}), { ok: false, error: 'missing_studio_prefs' });
    assert.deepEqual(await studioPrefs.importConfig({ unrelatedKey: 123 }), { ok: false, error: 'missing_studio_prefs' });
    assert.equal(studioPrefs.get().motionLevel, 'off');
    assert.equal(savePayloads.length, 0);

    // 2. Partial standalone JSON patches only specified keys & preserves unrelated prefs
    const partialRes = await studioPrefs.importConfig({ opusGateMode: 'auto' });
    assert.deepEqual(partialRes, { ok: true, hostOk: true });
    assert.equal(studioPrefs.get().opusGateMode, 'on');
    assert.equal(studioPrefs.get().motionLevel, 'off', 'partial import must preserve unrelated motionLevel');
    assert.equal(studioPrefs.get().hideThinkingProse, false, 'partial import must preserve unrelated hideThinkingProse');
    assert.equal(studioPrefs.get().autoCompactMode, 'off', 'partial import must preserve unrelated autoCompactMode');
    assert.equal(savePayloads.at(-1).replace, undefined, 'partial standalone import must send patch, not replace');

    // 3. Full schema export replaces studioPrefs cleanly
    const exported = studioPrefs.exportConfig();
    assert.equal(exported.schema, 'agy-studio-config-v1');
    const fullRes = await studioPrefs.importConfig({
      schema: 'agy-studio-config-v1',
      studioPrefs: { opusGateMode: 'off', motionLevel: 'reduced' },
    });
    assert.deepEqual(fullRes, { ok: true, hostOk: true });
    assert.equal(studioPrefs.get().opusGateMode, 'off');
    assert.equal(studioPrefs.get().motionLevel, 'reduced');
    assert.equal(studioPrefs.get().hideThinkingProse, true, 'full export resets omitted keys to defaults');
    assert.equal(savePayloads.at(-1).replace, true, 'full export must send replace payload');
  } finally {
    harness.cleanup(studioPrefs);
  }
});

test('studio-prefs propagates host-write failures honestly across setHostPref, setStepStreamMode, resetAll and importConfig', async (t) => {
  const harness = setupDomHarness(t, async () => ({ ok: true }));
  let baseStepUnfold = false;
  harness.dom.window.__agyStudio = {
    getState: () => ({ modules: { claudeUxStepUnfold: baseStepUnfold }, cjkFontScale: '95' }),
    setModule: (k, v) => {
      if (k === 'claudeUxStepUnfold') baseStepUnfold = Boolean(v);
    },
    setCjkScale: () => {},
  };

  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { updatedAt: 5 } });
  try {
    // Missing host store -> honest failure everywhere
    assert.equal(await studioPrefs.setHostPref('verboseConversationSteps', true), false);
    assert.equal(await studioPrefs.setStepStreamMode('verbose'), false);
    assert.equal(baseStepUnfold, false, 'failed verbose host write must not flip claudeUxStepUnfold');
    assert.equal(await studioPrefs.setStepStreamMode('compact'), false);
    assert.deepEqual(await studioPrefs.resetAll(), { ok: true, hostOk: false });
    const importNoHost = await studioPrefs.importConfig({
      opusGateMode: 'semi',
      hostPrefs: { orchestratorExecutorModel: 42, verboseConversationSteps: true },
    });
    assert.equal(importNoHost.ok, true);
    assert.equal(importNoHost.hostOk, false);
    assert.deepEqual(importNoHost.failedHostKeys, ['orchestratorExecutorModel', 'verboseConversationSteps']);

    // Host store returning false or throwing -> still false
    baseStepUnfold = false;
    let mode = 'return-false';
    const hostVals = { verboseConversationSteps: false };
    harness.dom.window.__ag_test_pref_store = {
      getState: () => ({
        getPrefValue: (k) => hostVals[k],
        setPrefValue: async (k, v) => {
          if (mode === 'return-false') return false;
          if (mode === 'throw') throw new Error('host_write_denied');
          hostVals[k] = v;
          return true;
        },
      }),
    };
    assert.equal(await studioPrefs.setHostPref('verboseConversationSteps', true), false);
    assert.equal(await studioPrefs.setStepStreamMode('verbose'), false);
    assert.equal(baseStepUnfold, false);

    mode = 'throw';
    assert.equal(await studioPrefs.setHostPref('verboseConversationSteps', true), false);
    assert.deepEqual(await studioPrefs.resetAll(), { ok: true, hostOk: false });

    mode = 'ok';
    assert.equal(await studioPrefs.setStepStreamMode('verbose'), true);
    assert.equal(hostVals.verboseConversationSteps, true);
    assert.equal(baseStepUnfold, true);
    assert.deepEqual(await studioPrefs.resetAll(), { ok: true, hostOk: true });
    assert.equal(hostVals.verboseConversationSteps, false);
  } finally {
    harness.cleanup(studioPrefs);
  }
});

test('studio-prefs getModelCatalog includes non-XHigh Neon executors on cold start and lets Mendel execSet override & overwrite stale cache', async (t) => {
  const harness = setupDomHarness(t, async () => ({ ok: true }));
  const doc = harness.dom.window.document;
  let mendelExecutors = null;
  const modelOptions = [
    { label: 'Gemini 4 Neon (XHigh)', modelId: 'gemini-4-neon-xhigh', value: 1535 },
    { label: 'Gemini 4 Neon (High)', modelId: 'gemini-4-neon-high', value: 1532 },
    { label: 'Gemini 4 Neon (Medium)', modelId: 'gemini-4-neon-medium', value: 1533 },
    { label: 'Gemini 4 Neon (Low)', modelId: 'gemini-4-neon-low', value: 1534 },
    { label: 'Gemini 4 Carbon (High)', modelId: 'gemini-4-carbon-high', value: 1427 },
    { label: 'Gemini 4 Hydrogen (XHigh)', modelId: 'gemini-4-hydrogen-xhigh', value: 1604 },
    { label: 'Gemini 4 Hydrogen (High)', modelId: 'gemini-4-hydrogen-high', value: 1603 },
    { label: 'Claude 4.5 Sonnet (High)', modelId: 'claude-4-5-sonnet-high', value: 1703 },
    { label: 'Orchestrator (Neon)', modelId: 'gemini-pro-orchestrator-neon', value: 1537 },
  ];
  const trigger = doc.createElement('button');
  trigger.setAttribute('data-testid', 'model-selector-trigger');
  trigger.__reactFiber$cat = {
    memoizedProps: { setSelectedModel() {}, modelOptions, orchestratorPlanners: [modelOptions[0], modelOptions[1]] },
    return: null,
  };
  doc.body.appendChild(trigger);

  const studioPrefs = createStudioPrefsRuntime({
    desktop: { getExecutorBaseIds: () => mendelExecutors },
  });
  try {
    // 1. Cold start (before Mendel loads): Neon High/Medium/Low included, XHigh/Carbon/Orchestrator excluded
    const coldCat = studioPrefs.getModelCatalog();
    assert.deepEqual(
      coldCat.executors.map((e) => e.label),
      [
        'Gemini 4 Neon (High)',
        'Gemini 4 Neon (Medium)',
        'Gemini 4 Neon (Low)',
        'Gemini 4 Hydrogen (XHigh)',
        'Gemini 4 Hydrogen (High)',
        'Claude 4.5 Sonnet (High)',
      ]
    );

    // 2. Simulate stale cold-start cache read after Mendel resolves while selector is unmounted
    trigger.remove();
    mendelExecutors = ['gemini-4-neon', 'gemini-4-hydrogen'];
    const authFromCache = studioPrefs.getModelCatalog();
    assert.deepEqual(
      authFromCache.executors.map((e) => e.label),
      [
        'Gemini 4 Neon (XHigh)',
        'Gemini 4 Neon (High)',
        'Gemini 4 Neon (Medium)',
        'Gemini 4 Neon (Low)',
        'Gemini 4 Hydrogen (XHigh)',
        'Gemini 4 Hydrogen (High)',
      ]
    );
    const persistedAfterAuth = JSON.parse(harness.dom.window.localStorage.getItem('agy_studio_model_catalog_v1'));
    assert.equal(persistedAfterAuth.execRoleSig, 'gemini-4-hydrogen,gemini-4-neon');
    assert.ok(persistedAfterAuth.executors.some((e) => e.label === 'Gemini 4 Neon (XHigh)'));
    assert.equal(persistedAfterAuth.executors.some((e) => e.label === 'Claude 4.5 Sonnet (High)'), false);

    // 3. Authoritative Mendel excluding Neon overrides cold-start fallback and overwrites persisted cache
    doc.body.appendChild(trigger);
    mendelExecutors = ['gemini-4-hydrogen'];
    const restricted = studioPrefs.getModelCatalog();
    assert.deepEqual(restricted.executors.map((e) => e.label), ['Gemini 4 Hydrogen (XHigh)', 'Gemini 4 Hydrogen (High)']);
    const persistedRestricted = JSON.parse(harness.dom.window.localStorage.getItem('agy_studio_model_catalog_v1'));
    assert.equal(persistedRestricted.execRoleSig, 'gemini-4-hydrogen');
    assert.deepEqual(persistedRestricted.executors.map((e) => e.label), ['Gemini 4 Hydrogen (XHigh)', 'Gemini 4 Hydrogen (High)']);
  } finally {
    harness.cleanup(studioPrefs);
  }
});
