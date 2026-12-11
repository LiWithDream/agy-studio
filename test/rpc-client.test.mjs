import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

import {
  COMPAT_SHIMS,
  RPC_CONTRACT,
  RPC_LEGACY_ALIAS_REMOVE_IN,
  resolveCanonicalRpcAction,
} from '../studio/shared/rpc-contract.mjs';
import {
  createRpcClient,
  desktopRpc,
  getRpcTimeoutMs,
  resolveRpcAction,
} from '../studio/shared/rpc-client.mjs';
import { createStudioPrefsRuntime } from '../studio/modules/studio-prefs.mjs';
import { renderL2Models, renderL3ModelsTheme } from '../studio/modules/settings/views.mjs';
import { createCustomRuntime, RUNTIME_HOOK_KEYS } from '../user/src/core/runtime-ctx.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function withGlobals(patch, fn) {
  const keys = Object.keys(patch);
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const [k, v] of Object.entries(patch)) {
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }
  const restore = () => {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
  };
  try {
    const res = fn();
    if (res && typeof res.then === 'function') {
      return res.finally(restore);
    }
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

test('rpc-client: zero node:* imports, generates all contract namespaces, resolves canonical + legacy aliases & timeouts', async () => {
  const clientSrc = fs.readFileSync(path.join(REPO, 'studio', 'shared', 'rpc-client.mjs'), 'utf8');
  const contractSrc = fs.readFileSync(path.join(REPO, 'studio', 'shared', 'rpc-contract.mjs'), 'utf8');
  assert.doesNotMatch(clientSrc, /['"]node:/, 'rpc-client.mjs must stay browser-pure without node:* imports');
  assert.doesNotMatch(contractSrc, /['"]node:/, 'rpc-contract.mjs must stay browser-pure without node:* imports');
  assert.match(RPC_LEGACY_ALIAS_REMOVE_IN, /^\d+\.\d+\.\d+$/);
  assert.ok(COMPAT_SHIMS.some((s) => s.id === 'rpc-legacy-boundary-aliases' && s.removeIn === RPC_LEGACY_ALIAS_REMOVE_IN));

  const recorded = [];
  const rpc = createRpcClient({
    call: async (action, payload, timeoutMs) => {
      recorded.push({ action, payload, timeoutMs });
      return { ok: true, action, payload, timeoutMs };
    },
  });

  assert.equal(rpc.isAvailable(), true);

  // Verify every single RPC_CONTRACT key has a nested callable method on rpc
  for (const [canonical, spec] of Object.entries(RPC_CONTRACT)) {
    const parts = canonical.split('.');
    let node = rpc;
    for (const seg of parts) {
      node = node?.[seg];
    }
    assert.equal(typeof node, 'function', `Expected generated method for ${canonical}`);
    const out = await node({ testKey: canonical });
    assert.equal(out.ok, true);
    assert.equal(out.action, canonical);
    assert.deepEqual(out.payload, { testKey: canonical });
    assert.equal(out.timeoutMs, spec.timeoutMs);

    // Every legacy alias resolves to canonical and uses contract timeout
    for (const alias of spec.legacy) {
      assert.equal(resolveCanonicalRpcAction(alias), canonical);
      assert.equal(resolveCanonicalRpcAction(canonical), canonical);
      assert.equal(resolveRpcAction(alias), canonical);
      assert.equal(rpc.resolve(alias), canonical);
      assert.equal(getRpcTimeoutMs(alias), spec.timeoutMs);
      const legacyOut = await rpc.call(alias, { fromAlias: alias });
      assert.equal(legacyOut.action, canonical);
      assert.equal(legacyOut.timeoutMs, spec.timeoutMs);
    }
  }

  // Explicit timeout override wins over contract default
  const overrideRes = await rpc.studio.prefs.get({}, { timeoutMs: 1234 });
  assert.equal(overrideRes.timeoutMs, 1234);

  // Unlisted passthrough action uses fallback 5000ms unless overridden
  const passthroughRes = await rpc.call('custom.unlisted.action', { a: 1 });
  assert.equal(passthroughRes.action, 'custom.unlisted.action');
  assert.equal(passthroughRes.timeoutMs, 5000);
  assert.equal((await rpc.call('custom.unlisted.action', {}, { timeoutMs: 7777 })).timeoutMs, 7777);

  // 2-segment codex.status namespace works alongside 3-segment codex.plugin.sync
  const codexRes = await rpc.codex.status({ includeQuota: true });
  assert.equal(codexRes.action, 'codex.status');
  const codexSyncRes = await rpc.codex.plugin.sync({ remove: false });
  assert.equal(codexSyncRes.action, 'codex.plugin.sync');

  // Empty/invalid action never throws and does not hit bridge
  const countBeforeInvalid = recorded.length;
  assert.deepEqual(await rpc.call(''), { ok: false, error: 'invalid_rpc_action' });
  assert.deepEqual(await rpc.call(null), { ok: false, error: 'invalid_rpc_action' });
  assert.equal(recorded.length, countBeforeInvalid);
});

test('rpc-client: fail-soft on missing bridge, sync throw & async rejection, plus lazy desktopRpc resolution', async () => {
  const missingClient = createRpcClient({ call: null });
  assert.equal(missingClient.isAvailable(), false);
  assert.deepEqual(await missingClient.studio.prefs.get(), { ok: false, error: 'bridge_unavailable' });

  const syncThrowClient = createRpcClient({
    call: () => {
      throw new Error('sync boom');
    },
  });
  assert.deepEqual(await syncThrowClient.opus.status.get({ cascadeId: 'c1' }), {
    ok: false,
    error: 'rpc_call_failed',
    message: 'sync boom',
  });

  const asyncRejectClient = createRpcClient({
    call: async () => {
      throw new Error('async boom');
    },
  });
  assert.deepEqual(await asyncRejectClient.anchors.charter.get({ cascadeId: 'c1' }), {
    ok: false,
    error: 'rpc_call_failed',
    message: 'async boom',
  });

  // Singleton desktopRpc resolves window.__agProjectCall lazily across hot reloads / test mocks
  await withGlobals({ window: undefined }, async () => {
    assert.equal(desktopRpc.isAvailable(), false);
    assert.deepEqual(await desktopRpc.studio.version.get(), { ok: false, error: 'bridge_unavailable' });

    const calls = [];
    globalThis.window = {
      __agProjectCall: async (action, payload, timeoutMs) => {
        calls.push({ action, payload, timeoutMs });
        return { ok: true, v: 1 };
      },
    };
    assert.equal(desktopRpc.isAvailable(), true);
    assert.deepEqual(await desktopRpc.opus.status.get({ cascadeId: 'cid-1' }), { ok: true, v: 1 });
    assert.deepEqual(calls[0], { action: 'opus.status.get', payload: { cascadeId: 'cid-1' }, timeoutMs: 3000 });

    // Hot-swap mock on same window object
    globalThis.window.__agProjectCall = async (action) => ({ ok: true, swapped: action });
    assert.deepEqual(await desktopRpc.git.worktree.list({ dirPath: '/tmp/repo' }), {
      ok: true,
      swapped: 'git.worktree.list',
    });
  });
});

test('rt.hooks freeze & key-count ratchet (cannot exceed 79 keys)', () => {
  const ctxSrc = fs.readFileSync(path.join(REPO, 'user', 'src', 'core', 'runtime-ctx.mjs'), 'utf8');
  const entrySrc = fs.readFileSync(path.join(REPO, 'user', 'src', 'entry.mjs'), 'utf8');
  assert.match(ctxSrc, /@typedef\s+\{Object\}\s+RuntimeHooks/);
  assert.match(entrySrc, /Object\.freeze\(hooks\)/);

  const rt = createCustomRuntime({ modules: {} });
  assert.equal(Object.isSealed(rt.hooks), true, 'rt.hooks must be sealed to prevent undeclared hook proliferation');

  const hookKeys = Object.keys(rt.hooks);
  assert.ok(hookKeys.length <= 79, `rt.hooks key count ratchet violated: ${hookKeys.length} > 79`);
  assert.deepEqual(hookKeys, [...RUNTIME_HOOK_KEYS]);

  assert.throws(
    () => {
      rt.hooks.undeclaredDynamicHook = () => {};
    },
    TypeError,
    'adding an undeclared key onto rt.hooks must fail'
  );

  // Documented keys remain writable until entry.mjs calls Object.freeze(hooks)
  rt.hooks.scheduleSync = () => 'ok';
  assert.equal(rt.hooks.scheduleSync(), 'ok');
});

test('Prefs v3 UI alignment: visible modelEffortPicker toggle, 3-style orchestrator3dStyle & motionLevel-derived Effort motion', async () => {
  const dom = new JSDOM('<!doctype html><html data-ag-ux-lang="en"><body></body></html>', {
    url: 'http://127.0.0.1/c/conv-v3',
  });

  await withGlobals(
    {
      window: dom.window,
      document: dom.window.document,
      CustomEvent: dom.window.CustomEvent,
      localStorage: dom.window.localStorage,
    },
    async () => {
      const doc = dom.window.document;
      const calls = [];
      dom.window.__agProjectCall = async (action, payload, timeoutMs) => {
        calls.push({ action, payload, timeoutMs });
        return { ok: true };
      };

      const sidecarInputs = [];
      const mockEffects = () => ({
        applySidecarPrefs: (prefs) => {
          sidecarInputs.push(prefs);
        },
      });

      const studioPrefs = createStudioPrefsRuntime({
        initialPrefs: { motionLevel: 'full', orchestratorMode: 'custom3d', orchestrator3dStyle: 'helix' },
        effortEffects: mockEffects,
      });

      try {
        // 1. renderL2Models exposes models-theme drill button; renderL3ModelsTheme exposes modelEffortPicker on capsule tab and 3 styles on orch tab
        const host = doc.createElement('div');
        const L = (_zh, en) => en;
        host.appendChild(
          renderL2Models(
            { ...studioPrefs.get(), modelEffortPicker: true },
            { families: [], executors: [] },
            { studioPrefs, state: {}, L, doc }
          )
        );
        const themeDrill = host.querySelector('[data-ms-nav="models-theme"]');
        assert.ok(themeDrill, 'renderL2Models must expose models-theme drill button');

        host.replaceChildren(
          renderL3ModelsTheme(
            { ...studioPrefs.get(), modelEffortPicker: true },
            { state: { fxStudioTab: 'capsule' }, L, renderCapsulePreview: () => null, doc }
          )
        );
        const pickerToggle = host.querySelector('[data-ms-kind="studio"][data-ms-key="modelEffortPicker"]');
        assert.ok(pickerToggle, 'modelEffortPicker toggle must be visible in L3 Models Theme Capsule tab');
        assert.equal(pickerToggle.getAttribute('aria-checked'), 'true');

        host.replaceChildren(
          renderL3ModelsTheme(
            { ...studioPrefs.get(), orchestratorMode: 'custom3d', orchestrator3dStyle: 'nebula' },
            { state: { fxStudioTab: 'orch' }, L, renderCapsulePreview: () => null, doc }
          )
        );
        const styleBtns = Array.from(host.querySelectorAll('[data-ms-seg-key="orchestrator3dStyle"]'));
        assert.deepEqual(
          styleBtns.map((b) => b.getAttribute('data-ms-seg-val')),
          ['chamber', 'helix', 'orbital']
        );
        assert.equal(
          host.querySelector('[data-ms-seg-key="orchestrator3dStyle"][data-ms-seg-val="helix"]')?.getAttribute('aria-checked'),
          'true',
          'legacy orchestrator3dStyle outside 3 choices maps to helix'
        );

        // 2. Patching motionLevel drives sidecar effortMotion without storing/sending effortMotion in patch
        sidecarInputs.length = 0;
        studioPrefs.patch({ motionLevel: 'reduced' }, { immediate: true });
        assert.equal(sidecarInputs.at(-1)?.effortMotion, 'fast');
        const saveCall = calls.find((c) => c.action === 'studio.prefs.save');
        assert.ok(saveCall, 'studioPrefs.patch sends canonical studio.prefs.save RPC');
        assert.equal('effortMotion' in saveCall.payload, false, 'patch must not inject legacy effortMotion key');

        // 3. Effort Bar sidecar event updates motionLevel cleanly
        dom.window.dispatchEvent(new dom.window.CustomEvent('agy-capsule:effort-bar', { detail: { motion: 'full' } }));
        assert.equal(studioPrefs.get().motionLevel, 'full');

        // When motionLevel is 'off', sidecar 'fast' keeps 'off' instead of downgrading to 'reduced'
        studioPrefs.patch({ motionLevel: 'off' }, { skipDaemon: true });
        dom.window.dispatchEvent(new dom.window.CustomEvent('agy-capsule:effort-bar', { detail: { motion: 'fast' } }));
        assert.equal(studioPrefs.get().motionLevel, 'off');

        // 4. autonomy-pill.mjs has zero effortMotion references
        const autonomySrc = fs.readFileSync(path.join(REPO, 'studio', 'modules', 'autonomy-pill.mjs'), 'utf8');
        assert.equal(/\beffortMotion\b/.test(autonomySrc), false);
      } finally {
        studioPrefs.dispose();
        dom.window.close();
      }
    }
  );
});

test('createRpcClient retries once with registered legacy alias on unknown_action (preview deploy vs main daemon)', async () => {
  const seen = [];
  const client = createRpcClient({
    call: async (action, payload, timeoutMs) => {
      seen.push({ action, payload, timeoutMs });
      if (action === 'studio.prefs.get') {
        return { ok: false, error: 'unknown_action:studio.prefs.get' };
      }
      if (action === 'getStudioPrefs') {
        return { ok: true, prefs: { showEffortBar: true } };
      }
      return { ok: false, error: 'unexpected' };
    },
  });
  const res = await client.studio.prefs.get({});
  assert.equal(res.ok, true);
  assert.equal(res.prefs.showEffortBar, true);
  assert.deepEqual(
    seen.map((s) => s.action),
    ['studio.prefs.get', 'getStudioPrefs']
  );
});

test('studio-prefs supersedes pending retry timer when a newer patch arrives', async (t) => {
  const { JSDOM } = await import('jsdom');
  const { createStudioPrefsRuntime } = await import('../studio/modules/studio-prefs.mjs');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/' });
  const saved = { window: globalThis.window, document: globalThis.document, localStorage: globalThis.localStorage };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.localStorage = dom.window.localStorage;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const savedWrites = [];
  let attempt = 0;
  let latestSaved = { showEffortBar: true, updatedAt: 1 };
  let resolveFirstAttempt;
  let resolveSecondAttempt;
  const firstAttemptDone = new Promise((resolve) => {
    resolveFirstAttempt = resolve;
  });
  const secondAttemptDone = new Promise((resolve) => {
    resolveSecondAttempt = resolve;
  });
  dom.window.__agProjectCall = async (action, payload) => {
    if (action === 'studio.prefs.get') return { ok: true, prefs: latestSaved };
    if (action === 'studio.prefs.save') {
      attempt += 1;
      const val = payload.replace ? payload.prefs?.showEffortBar : payload.showEffortBar;
      savedWrites.push(val);
      if (attempt === 1) {
        resolveFirstAttempt();
        return { ok: false, error: 'rpc_timeout' };
      }
      latestSaved = { showEffortBar: val, updatedAt: payload.updatedAt };
      resolveSecondAttempt();
      return { ok: true, prefs: latestSaved };
    }
    return { ok: true };
  };
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { showEffortBar: true, updatedAt: 1 } });
  try {
    studioPrefs.patch({ showEffortBar: false }, { immediate: true });
    await firstAttemptDone;
    // Allow sendSaveRpc's .then handler to schedule the 450ms retryTimer deterministically.
    await Promise.resolve();
    await Promise.resolve();
    studioPrefs.patch({ showEffortBar: true }, { immediate: true });
    await secondAttemptDone;
    t.mock.timers.tick(520);
    await Promise.resolve();
    assert.deepEqual(savedWrites, [false, true], 'superseded retry must not replay stale false after newer true');
    assert.equal(studioPrefs.get().showEffortBar, true);
  } finally {
    studioPrefs.dispose();
    t.mock.timers.reset();
    globalThis.window = saved.window;
    globalThis.document = saved.document;
    globalThis.localStorage = saved.localStorage;
    dom.window.close();
  }
});
