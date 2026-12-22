import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

import { handleProjectRpcRequest } from '../../core/daemon/overview-skills.mjs';
import { createRpcDispatcher, dispatchRpc } from '../../core/daemon/rpc/dispatch.mjs';
import { createRpcEffects } from '../../core/daemon/rpc/effects.mjs';
import { assertContractParity, createRpcRegistry, resolveRpc } from '../../core/daemon/rpc/registry.mjs';
import {
  COMPAT_SHIMS,
  RPC_CONTRACT,
} from '../../studio/shared/rpc-contract.mjs';
import {
  createRpcClient,
  desktopRpc,
  getRpcTimeoutMs,
} from '../../studio/shared/rpc-client.mjs';
import { createStudioPrefsRuntime } from '../../desktop/modules/studio-prefs.mjs';
import { renderL2Models } from '../../desktop/modules/settings/views.mjs';
import { createCustomRuntime } from '../../desktop/core/runtime-ctx.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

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

const RETIRED_ACTIONS = [
  'saveUiPrefs', 'clearPendingHostSeed', 'getStudioPrefs', 'saveStudioPrefs',
  'getOverviewSnapshot', 'getUsageStats', 'getStudioVersionInfo', 'checkStudioUpdate',
  'startStudioUpdate', 'getStudioUpdateStatus', 'listContexts', 'readContext',
  'saveContext', 'readProjectWorkspaceStatus', 'saveScheduledTask', 'deleteScheduledTask',
  'getProjectSuggestions', 'getProjectSuggestionsConfig', 'saveProjectSuggestionsConfig', 'testProjectSuggestionsConfig',
  'openExternalUrl', 'pickFiles', 'pickFolder', 'revealFile',
  'openSkillsDir', 'createLocalSkill', 'importLocalSkill', 'openAgentsDir',
  'createLocalAgent', 'importLocalAgent', 'readGitCommitDetail', 'initProjectGit',
  'getGitWorkflowPolicy', 'setGitWorkflowPolicy', 'syncGitWorkflowPlugin', 'listRepoWorktrees',
  'createRepoWorktree', 'removeRepoWorktree', 'getConvWorktreeMap', 'bindConversationWorktree',
  'exportReceiptMarkdown', 'landWorktreeFromReceipt', 'getTopbarVerifyLandStatus', 'getSubagentMetrics',
  'getResumeState', 'getBackgroundTaskStates', 'saveQuotaState', 'getOpusGateStatus',
  'dismissOpusGateProposal', 'buildOpusHandoffBrief', 'buildBoostHandoffBrief', 'syncOpusGatePlugin',
  'syncFleetPlugin', 'syncCodexPlugin', 'getCodexStatus', 'saveCodexConfig',
  'startCodexOAuthLogin', 'getAutoCompactStatus', 'claimAutoCompactRequest', 'commitAutoCompactRequest',
  'releaseAutoCompactRequest', 'dismissAutoCompactRequest', 'syncAutoCompactPlugin', 'getAnchorsStatus',
  'createMilestoneHandoff', 'syncAnchorsPlugin', 'getRemoteControlStatus', 'saveRemoteControlConfig',
  'createRemotePairing', 'revokeRemoteDevice', 'updateRemoteDeviceRole', 'runRemoteDiagnostics',
  'codex.quota', 'getLearnPackStatus', 'buildLearnPack', 'recordLearnPackSession',
  'project.learnPack.build', 'project.learnSession.record',
  'getLineageCharter', 'updateLineageCharter', 'recordHandoffLineage', 'generateHandoffTitle', 'cleanupRetiredLocalAnchors',
  'studio.guidelines.save', 'studio.guidelines.dismiss',
  'anchors.charter.get', 'anchors.charter.update', 'anchors.lineage.record', 'anchors.handoffTitle.generate', 'anchors.retiredFiles.cleanup',
  'getMaintenanceDigest', 'refreshMaintenanceDigest', 'snoozeMaintenanceDigest', 'archiveStaleConversations',
  'unarchiveConversations', 'removeOrphanWorktree', 'dismissMaintenanceItem', 'recordMaintenanceArchiveReceipt',
  'maintenance.digest.get', 'maintenance.digest.refresh', 'maintenance.digest.snooze', 'maintenance.conversations.archive',
  'maintenance.conversations.unarchive', 'maintenance.worktree.remove', 'maintenance.item.dismiss', 'maintenance.receipt.record',
  'prepareForkAndRace', 'bindRaceContenderCid', 'listRaces', 'getRaceStatus', 'landRaceWinner', 'pruneRace',
  'getQuotaAwareRaceDefaults', 'runRaceCrossTest', 'probeProjectGovernance', 'replayProjectGovernance',
  'rollbackProjectGovernance', 'dismissGovernanceEvolution',
];

test('rpc-client: zero node:* imports, generates all contract namespaces, uses canonical names and timeouts', async () => {
  const clientSrc = fs.readFileSync(path.join(REPO, 'studio', 'shared', 'rpc-client.mjs'), 'utf8');
  const contractSrc = fs.readFileSync(path.join(REPO, 'studio', 'shared', 'rpc-contract.mjs'), 'utf8');
  assert.doesNotMatch(clientSrc, /['"]node:/, 'rpc-client.mjs must stay browser-pure without node:* imports');
  assert.doesNotMatch(contractSrc, /['"]node:/, 'rpc-contract.mjs must stay browser-pure without node:* imports');
  assert.deepEqual(COMPAT_SHIMS, []);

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

    assert.deepEqual(Object.keys(spec), ['timeoutMs']);
    assert.equal(getRpcTimeoutMs(canonical), spec.timeoutMs);
  }

  // Explicit timeout override wins over contract default
  const overrideRes = await rpc.studio.prefs.get({}, { timeoutMs: 1234 });
  assert.equal(overrideRes.timeoutMs, 1234);

  const beforeUnknown = recorded.length;
  for (const action of RETIRED_ACTIONS) {
    assert.deepEqual(await rpc.call(action), { ok: false, error: 'unknown_action', action });
  }
  assert.equal(recorded.length, beforeUnknown);

  // 2-segment codex.status namespace works alongside 3-segment codex.plugin.sync & canonical studio.fastIo.sync
  const codexRes = await rpc.codex.status({ includeQuota: true });
  assert.equal(codexRes.action, 'codex.status');
  const codexSyncRes = await rpc.codex.plugin.sync({ remove: false });
  assert.equal(codexSyncRes.action, 'codex.plugin.sync');
  assert.deepEqual(RPC_CONTRACT['studio.fastIo.sync'], { timeoutMs: 5000 });
  const fastIoSyncRes = await rpc.studio.fastIo.sync({ remove: true, enabled: false });
  assert.equal(fastIoSyncRes.action, 'studio.fastIo.sync');
  assert.deepEqual(fastIoSyncRes.payload, { remove: true, enabled: false });
  assert.equal(fastIoSyncRes.timeoutMs, 5000);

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
  assert.deepEqual(await asyncRejectClient.anchors.status.get({ cascadeId: 'c1' }), {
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

test('desktop preferences call module instances directly and schedule the kernel once', () => {
  const rt = createCustomRuntime({ modules: {} });
  assert.equal('hooks' in rt, false);
  const calls = [];
  rt.kernel = { markDirty: (...args) => calls.push(args) };
  rt.i18n = { applyUiI18nState: (value) => calls.push(value) };
  rt.setModuleOverride('i18n', 'i18n', true);
  assert.deepEqual(calls, [true, [['all'], true]]);
  rt.state.disposed = true;
  rt.scheduleSync();
  assert.equal(calls.length, 2);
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
        // 1. renderL2Models exposes modelEffortPicker, showEffortBar, effortTheme options & models-catalog drill button
        const host = doc.createElement('div');
        const L = (_zh, en) => en;
        host.appendChild(
          renderL2Models(
            { ...studioPrefs.get(), modelEffortPicker: true, showEffortBar: true, effortTheme: 'auto' },
            { families: [], executors: [] },
            { studioPrefs, state: {}, L, doc }
          )
        );
        assert.ok(host.querySelector('[data-ms-nav="models-catalog"]'), 'renderL2Models must expose models-catalog drill button');
        const pickerToggle = host.querySelector('[data-ms-kind="studio"][data-ms-key="modelEffortPicker"]');
        assert.ok(pickerToggle, 'modelEffortPicker toggle must be visible in renderL2Models');
        assert.equal(pickerToggle.getAttribute('aria-checked'), 'true');
        const effortBarToggle = host.querySelector('[data-ms-kind="studio"][data-ms-key="showEffortBar"]');
        assert.ok(effortBarToggle, 'showEffortBar toggle must be visible when modelEffortPicker is enabled');
        assert.equal(effortBarToggle.getAttribute('aria-checked'), 'true');
        const themeBtns = Array.from(host.querySelectorAll('[data-ms-seg-key="effortTheme"]'));
        assert.deepEqual(
          themeBtns.map((b) => b.getAttribute('data-ms-seg-val')),
          ['auto', 'gemini', 'claude', 'codex']
        );
        assert.equal(
          host.querySelector('[data-ms-seg-key="effortTheme"][data-ms-seg-val="auto"]')?.getAttribute('aria-checked'),
          'true'
        );

        host.replaceChildren(
          renderL2Models(
            { ...studioPrefs.get(), modelEffortPicker: false, showEffortBar: true },
            { families: [], executors: [] },
            { studioPrefs, state: {}, L, doc }
          )
        );
        assert.equal(host.querySelector('[data-ms-kind="studio"][data-ms-key="showEffortBar"]'), null);
        assert.equal(host.querySelectorAll('[data-ms-seg-key="effortTheme"]').length, 0);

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
        const autonomySrc = fs.readFileSync(path.join(REPO, 'desktop', 'modules', 'autonomy-pill.mjs'), 'utf8');
        assert.equal(/\beffortMotion\b/.test(autonomySrc), false);
      } finally {
        studioPrefs.dispose();
        dom.window.close();
      }
    }
  );
});

test('createRpcClient returns unknown_action after exactly one canonical call', async () => {
  const calls = [];
  const response = { ok: false, error: 'unknown_action', action: 'studio.prefs.get' };
  const rpc = createRpcClient({ call: (...args) => { calls.push(args); return response; } });
  assert.equal(await rpc.studio.prefs.get(), response);
  assert.deepEqual(calls, [['studio.prefs.get', {}, 4000]]);
});

test('studio-prefs supersedes pending retry timer when a newer patch arrives', async (t) => {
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

test('boot registers exactly one handler per canonical action and rejects retired names', async () => {
  assert.doesNotThrow(assertContractParity);
  const entries = new Set();
  for (const name of Object.keys(RPC_CONTRACT)) {
    const entry = resolveRpc(name);
    assert.equal(entry?.canonicalName, name);
    assert.equal(typeof entry.handler, 'function');
    entries.add(entry);
  }
  assert.equal(entries.size, Object.keys(RPC_CONTRACT).length);
  for (const action of [...RETIRED_ACTIONS, 'constructor', '__proto__', ' studio.prefs.get ', null]) {
    assert.equal(resolveRpc(action), undefined);
    assert.deepEqual(await dispatchRpc({ reqId: 'retired', action }), {
      reqId: 'retired', result: { ok: false, error: 'unknown_action', action },
    });
  }
});

test('the project RPC entry point preserves real handler results for worktrees and project reads', async () => {
  for (const [action, expected] of [
    ['project.context.list', { ok: true, contexts: {}, projectMtimes: {} }],
    ['git.worktree.list', {
      ok: false, error: 'invalid_project_dir', mainDirPath: '', baseBranch: '', worktrees: [],
    }],
    ['host.file.reveal', { ok: false, error: 'missing_path' }],
  ]) {
    const result = { reqId: 'request', result: expected };
    assert.deepEqual(await dispatchRpc({ reqId: 'request', action }), result);
    assert.deepEqual(await handleProjectRpcRequest(JSON.stringify({ reqId: 'request', action })), result);
  }
  assert.equal(await handleProjectRpcRequest('{'), null);
  assert.equal(await handleProjectRpcRequest('{}'), null);
});

test('registration rejects duplicate names and parity reports missing and extra handlers', () => {
  const registry = createRpcRegistry({
    'test.first.get': { timeoutMs: 5000 },
    'test.second.get': { timeoutMs: 5000 },
  });
  const params = { handler: () => ({ ok: true }) };
  registry.defineRpc('test.first.get', params);
  assert.throws(() => registry.defineRpc('test.first.get', params), /Duplicate RPC action: test.first.get/);
  assert.equal(registry.resolveRpc('test.second.get'), undefined);
  registry.defineRpc('test.extra.get', params);
  assert.throws(registry.assertContractParity, /Missing: \[test.second.get\].*Extra: \[test.extra.get\]/);
});

test('defineServiceRpc forwards canonical action names directly without legacy back-translation', async () => {
  const seen = [];
  const registry = createRpcRegistry({
    'sample.item.get': { timeoutMs: 5000 },
  });
  registry.defineServiceRpc('sample.item.get', (action, payload) => {
    seen.push({ action, payload });
    return { ok: true, action };
  });
  const dispatch = createRpcDispatcher({ resolve: registry.resolveRpc });
  assert.deepEqual(await dispatch({ reqId: 'c1', action: 'sample.item.get', payload: { id: 1 } }), {
    reqId: 'c1',
    result: { ok: true, action: 'sample.item.get' },
  });
  assert.deepEqual(await dispatch({ reqId: 'l1', action: 'getSampleItem', payload: { id: 2 } }), {
    reqId: 'l1',
    result: { ok: false, error: 'unknown_action', action: 'getSampleItem' },
  });
  assert.deepEqual(seen, [{ action: 'sample.item.get', payload: { id: 1 } }]);

  // Verify real service-backed handlers accept canonical dispatch cleanly (no disk mutation / pickers).
  const badReceipt = await dispatchRpc({ reqId: 'r1', action: 'git.receipt.export', payload: { cid: '../bad' } });
  assert.deepEqual(badReceipt, { reqId: 'r1', result: { ok: false, error: 'invalid_cascade_id' } });
  const opusStatus = await dispatchRpc({ reqId: 'o1', action: 'opus.status.get', payload: {} });
  assert.equal(opusStatus.reqId, 'o1');
  assert.equal(opusStatus.result.ok, true);
  assert.equal(opusStatus.result.proposal, null);
  const badCompact = await dispatchRpc({ reqId: 'a1', action: 'compact.request.dismiss', payload: { cascadeId: '../bad' } });
  assert.equal(badCompact.result.ok, false);
  const badGuidelineUndo = await dispatchRpc({ reqId: 'n1', action: 'studio.guidelines.undo', payload: { proposalId: 'obsolete' } });
  assert.deepEqual(badGuidelineUndo, { reqId: 'n1', result: { ok: false, error: 'missing_undo_id' } });
});

test('dispatch preserves handler envelopes and normalizes coded and uncoded errors', async () => {
  const registry = createRpcRegistry({});
  const actual = { ok: true, value: 13, warnings: ['probe'] };
  const failure = { ok: false, error: 'service_failure', value: 14 };
  registry.defineRpc('success', { handler: () => actual });
  registry.defineRpc('failure', { handler: () => failure });
  registry.defineRpc('coded', { handler: () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); } });
  registry.defineRpc('uncoded', { handler: async () => { throw new Error('fault'); } });
  const dispatch = createRpcDispatcher({ resolve: registry.resolveRpc });
  assert.equal((await dispatch({ action: 'success' })).result, actual);
  assert.equal((await dispatch({ action: 'failure' })).result, failure);
  for (const [action, error, message] of [['coded', 'ENOENT', 'missing'], ['uncoded', 'rpc_error', 'fault']]) {
    assert.deepEqual(await dispatch({ reqId: 42, action }), { reqId: 42, result: { ok: false, error, message } });
  }
});

test('effects refresh confirmed targets and invalidate the declared cache scopes', async () => {
  const calls = [];
  const target = (id, hostConfirmed) => ({
    hostConfirmed,
    async updateNewDocScript() { calls.push([id, 'newDoc', this.injectedBundleHash]); },
    async checkAndInject(force) { calls.push([id, 'inject', force]); },
  });
  const callerEntry = target('caller', true);
  const other = target('other', true);
  const unconfirmed = target('unconfirmed', false);
  const runEffects = createRpcEffects({
    targets: new Map([['caller', callerEntry], ['other', other], ['unconfirmed', unconfirmed]]),
    rebuildBundle: () => calls.push(['bundle']),
    bundleHash: () => 'new-hash',
    invalidateWorkspace: (root) => calls.push(['workspace', root]),
    invalidateInboxGit: (root) => calls.push(['inbox', root]),
    invalidateVerifyLand: (root) => calls.push(['verify', root]),
    invalidateWorktrees: (root) => calls.push(['worktrees', root]),
  });
  const registry = createRpcRegistry({});
  registry.defineRpc('bundle', { handler: () => ({ ok: true }), effects: ['bundle'] });
  registry.defineRpc('reinject', { handler: () => ({ ok: true }), effects: ['bundle:reinject'] });
  registry.defineRpc('invalidate', {
    handler: (payload) => payload,
    effects: ['cache:projectWorkspace', 'cache:inboxGit', 'cache:verifyLand', 'cache:worktrees'],
  });
  registry.defineRpc('predicate', {
    handler: () => ({ ok: false, committed: true }),
    effects: ['bundle', { name: 'cache:worktrees', when: ({ result }) => result.committed }],
  });
  const dispatch = createRpcDispatcher({ resolve: registry.resolveRpc, runEffects });
  await dispatch({ action: 'bundle' }, callerEntry);
  assert.deepEqual(calls.splice(0), [['bundle'], ['caller', 'newDoc', 'new-hash'], ['other', 'newDoc', undefined]]);
  await dispatch({ action: 'reinject' }, callerEntry);
  assert.deepEqual(calls.splice(0), [
    ['bundle'], ['caller', 'newDoc', 'new-hash'], ['other', 'newDoc', undefined], ['other', 'inject', true],
  ]);
  for (const [payload, scope] of [[{ repoRoot: '/repo', dirPath: '/fallback' }, '/repo'], [{ dirPath: '/fallback' }, '/fallback'], [{}, '']]) {
    await dispatch({ action: 'invalidate', payload });
    assert.deepEqual(calls.splice(0), ['workspace', 'inbox', 'verify', 'worktrees'].map((name) => [name, scope]));
  }
  await dispatch({ action: 'predicate' }, callerEntry);
  assert.deepEqual(calls, [['worktrees', '']]);
});
