import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

import { createStudioPrefsRuntime } from '../studio/modules/studio-prefs.mjs';
import { sanitizeStudioPrefs } from '../studio/shared/prefs-schema.mjs';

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

    // Echoed res.prefs must preserve all three slider values in state and localStorage
    const cur = studioPrefs.get();
    assert.equal(cur.appearanceWallpaperOpacity, 55);
    assert.equal(cur.appearanceWallpaperBlur, 12);
    assert.equal(cur.appearanceWallpaperDim, 25);
    const cached = JSON.parse(harness.dom.window.localStorage.getItem('agy_studio_prefs_cache_v1'));
    assert.equal(cached.appearanceWallpaperOpacity, 55);
    assert.equal(cached.appearanceWallpaperBlur, 12);
    assert.equal(cached.appearanceWallpaperDim, 25);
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
