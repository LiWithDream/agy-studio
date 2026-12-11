import assert from 'node:assert/strict';
import test from 'node:test';
import { handleProjectRpcRequest } from '../core/daemon/overview-skills.mjs';
import { createRpcDispatcher, dispatchRpc } from '../core/daemon/rpc/dispatch.mjs';
import { createRpcEffects } from '../core/daemon/rpc/effects.mjs';
import { assertContractParity, createRpcRegistry, resolveRpc } from '../core/daemon/rpc/registry.mjs';
import { RPC_CONTRACT } from '../studio/shared/rpc-contract.mjs';

// Desktop compatibility names published before the domain registry.
const LEGACY_ACTIONS = {
  saveUiPrefs: 'studio.uiPrefs.save',
  clearPendingHostSeed: 'studio.hostSeed.clear',
  getStudioPrefs: 'studio.prefs.get',
  saveStudioPrefs: 'studio.prefs.save',
  getOverviewSnapshot: 'studio.overview.get',
  getUsageStats: 'studio.usage.get',
  getStudioVersionInfo: 'studio.version.get',
  checkStudioUpdate: 'studio.update.check',
  startStudioUpdate: 'studio.update.start',
  getStudioUpdateStatus: 'studio.update.get',
  listContexts: 'project.context.list',
  readContext: 'project.context.read',
  saveContext: 'project.context.save',
  readProjectWorkspaceStatus: 'project.workspace.read',
  saveScheduledTask: 'project.task.save',
  deleteScheduledTask: 'project.task.delete',
  getProjectSuggestions: 'project.suggestions.get',
  getProjectSuggestionsConfig: 'project.suggestionsConfig.get',
  saveProjectSuggestionsConfig: 'project.suggestionsConfig.save',
  testProjectSuggestionsConfig: 'project.suggestionsConfig.test',
  buildLearnPack: 'project.learnPack.build',
  recordLearnPackSession: 'project.learnSession.record',
  openExternalUrl: 'host.url.open',
  pickFiles: 'host.files.pick',
  pickFolder: 'host.folder.pick',
  revealFile: 'host.file.reveal',
  openSkillsDir: 'host.skills.open',
  createLocalSkill: 'host.skill.create',
  importLocalSkill: 'host.skill.import',
  openAgentsDir: 'host.agents.open',
  createLocalAgent: 'host.agent.create',
  importLocalAgent: 'host.agent.import',
  readGitCommitDetail: 'git.commit.read',
  initProjectGit: 'git.repo.init',
  getGitWorkflowPolicy: 'git.policy.get',
  setGitWorkflowPolicy: 'git.policy.set',
  syncGitWorkflowPlugin: 'git.plugin.sync',
  listRepoWorktrees: 'git.worktree.list',
  createRepoWorktree: 'git.worktree.create',
  removeRepoWorktree: 'git.worktree.remove',
  getConvWorktreeMap: 'git.worktreeBindings.get',
  bindConversationWorktree: 'git.worktreeBinding.set',
  exportReceiptMarkdown: 'git.receipt.export',
  landWorktreeFromReceipt: 'git.receipt.land',
  getTopbarVerifyLandStatus: 'git.landingStatus.get',
  getSubagentMetrics: 'conversation.subagentMetrics.get',
  getResumeState: 'conversation.resumeState.get',
  getBackgroundTaskStates: 'conversation.backgroundTasks.get',
  saveQuotaState: 'opus.quota.save',
  getOpusGateStatus: 'opus.status.get',
  dismissOpusGateProposal: 'opus.proposal.dismiss',
  buildOpusHandoffBrief: 'opus.handoff.build',
  buildBoostHandoffBrief: 'opus.boostHandoff.build',
  syncOpusGatePlugin: 'opus.plugin.sync',
  syncFleetPlugin: 'fleet.plugin.sync',
  syncCodexPlugin: 'codex.plugin.sync',
  getCodexStatus: 'codex.status',
  saveCodexConfig: 'codex.config.save',
  startCodexOAuthLogin: 'codex.login.start',
  getAutoCompactStatus: 'compact.status.get',
  claimAutoCompactRequest: 'compact.request.claim',
  commitAutoCompactRequest: 'compact.request.commit',
  releaseAutoCompactRequest: 'compact.request.release',
  dismissAutoCompactRequest: 'compact.request.dismiss',
  syncAutoCompactPlugin: 'compact.plugin.sync',
  getAnchorsStatus: 'anchors.status.get',
  getLineageCharter: 'anchors.charter.get',
  updateLineageCharter: 'anchors.charter.update',
  createMilestoneHandoff: 'anchors.handoff.create',
  recordHandoffLineage: 'anchors.lineage.record',
  generateHandoffTitle: 'anchors.handoffTitle.generate',
  syncAnchorsPlugin: 'anchors.plugin.sync',
  cleanupRetiredLocalAnchors: 'anchors.retiredFiles.cleanup',
  getRemoteControlStatus: 'remote.status.get',
  saveRemoteControlConfig: 'remote.config.save',
  createRemotePairing: 'remote.pairing.create',
  revokeRemoteDevice: 'remote.device.revoke',
  updateRemoteDeviceRole: 'remote.deviceRole.update',
  runRemoteDiagnostics: 'remote.diagnostics.run',
  getMaintenanceDigest: 'maintenance.digest.get',
  refreshMaintenanceDigest: 'maintenance.digest.refresh',
  snoozeMaintenanceDigest: 'maintenance.digest.snooze',
  archiveStaleConversations: 'maintenance.conversations.archive',
  unarchiveConversations: 'maintenance.conversations.unarchive',
  removeOrphanWorktree: 'maintenance.worktree.remove',
  dismissMaintenanceItem: 'maintenance.item.dismiss',
  recordMaintenanceArchiveReceipt: 'maintenance.receipt.record',
};

const RETIRED_ACTIONS = [
  'codex.quota', 'getLearnPackStatus',
  'prepareForkAndRace', 'bindRaceContenderCid', 'listRaces', 'getRaceStatus', 'landRaceWinner', 'pruneRace',
  'getQuotaAwareRaceDefaults', 'runRaceCrossTest', 'probeProjectGovernance', 'replayProjectGovernance',
  'rollbackProjectGovernance', 'dismissGovernanceEvolution',
];

test('boot registers every contract action and dispatches each surviving alias to the same entry', async () => {
  assert.doesNotThrow(assertContractParity);
  const aliases = new Map(Object.entries(RPC_CONTRACT).flatMap(([name, entry]) =>
    entry.legacy.map((alias) => [alias, name])));
  assert.deepEqual(Object.fromEntries(aliases), LEGACY_ACTIONS);
  for (const [name, entry] of Object.entries(RPC_CONTRACT)) {
    assert.ok(resolveRpc(name), `${name}: canonical action must be registered`);
    if (entry.legacy.length === 0) continue;
    assert.equal(LEGACY_ACTIONS[entry.legacy[0]], name, `${name}: primary fallback legacy[0] must match b7f5238 action`);
  }
  assert.equal(resolveRpc('getCodexStatus'), resolveRpc('codex.status'));
  // Stub only the final invocation so this covers dispatch without launching pickers or mutating state.
  const dispatch = createRpcDispatcher({
    resolve(action) {
      const entry = resolveRpc(action);
      return { ...entry, effects: [], handler: (payload) => ({ ok: true, action: entry.canonicalName, payload }) };
    },
  });
  for (const [alias, action] of Object.entries(LEGACY_ACTIONS)) {
    const payload = { probe: alias };
    assert.equal(resolveRpc(alias), resolveRpc(action));
    assert.deepEqual(await dispatch({ reqId: alias, action: alias, payload }), {
      reqId: alias,
      result: { ok: true, action, payload },
    });
  }
  for (const action of [...RETIRED_ACTIONS, 'constructor', '__proto__']) {
    assert.equal(resolveRpc(action), undefined);
    assert.deepEqual(await dispatchRpc({ reqId: 'retired', action }), {
      reqId: 'retired', result: { ok: false, error: 'unknown_action', action },
    });
  }
});

test('the compatibility entry point preserves real handler results for worktrees and project reads', async () => {
  for (const [action, legacy, expected] of [
    ['project.context.list', 'listContexts', { ok: true, contexts: {}, projectMtimes: {} }],
    ['git.worktree.list', 'listRepoWorktrees', {
      ok: false, error: 'invalid_project_dir', mainDirPath: '', baseBranch: '', worktrees: [],
    }],
    ['host.file.reveal', 'revealFile', { ok: false, error: 'missing_path' }],
  ]) {
    const result = { reqId: 'request', result: expected };
    assert.deepEqual(await dispatchRpc({ reqId: 'request', action }), result);
    assert.deepEqual(await handleProjectRpcRequest(JSON.stringify({ reqId: 'request', action: legacy })), result);
  }
  assert.equal(await handleProjectRpcRequest('{'), null);
  assert.equal(await handleProjectRpcRequest('{}'), null);
});

test('registration rejects duplicate names and parity reports missing and extra handlers', () => {
  const registry = createRpcRegistry({
    'test.first.get': { legacy: ['shared'] },
    'test.second.get': { legacy: ['shared'] },
    'test.third.get': { legacy: ['test.first.get'] },
    'test.fourth.get': { legacy: ['duplicate', 'duplicate'] },
  });
  const params = { handler: () => ({ ok: true }) };
  registry.defineRpc('test.first.get', params);
  assert.throws(() => registry.defineRpc('test.first.get', params), /Duplicate RPC action: test.first.get/);
  assert.throws(() => registry.defineRpc('test.second.get', params), /Duplicate RPC action: shared/);
  assert.throws(() => registry.defineRpc('test.third.get', params), /Duplicate RPC action: test.first.get/);
  assert.throws(() => registry.defineRpc('test.fourth.get', params), /Duplicate RPC action: duplicate/);
  assert.equal(registry.resolveRpc('test.second.get'), undefined);
  registry.defineRpc('test.extra.get', params);
  assert.throws(registry.assertContractParity, /Missing: \[test.second.get, test.third.get, test.fourth.get\].*Extra: \[test.extra.get\]/);
});

test('defineServiceRpc forwards canonical action names directly without legacy back-translation', async () => {
  const seen = [];
  const registry = createRpcRegistry({
    'sample.item.get': { legacy: ['getSampleItem'], timeoutMs: 5000 },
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
    result: { ok: true, action: 'sample.item.get' },
  });
  assert.deepEqual(seen, [
    { action: 'sample.item.get', payload: { id: 1 } },
    { action: 'sample.item.get', payload: { id: 2 } },
  ]);

  // Verify real service-backed handlers accept canonical dispatch cleanly (no disk mutation / pickers).
  const badReceipt = await dispatchRpc({ reqId: 'r1', action: 'git.receipt.export', payload: { cid: '../bad' } });
  assert.deepEqual(badReceipt, { reqId: 'r1', result: { ok: false, error: 'invalid_cascade_id' } });
  const badOpus = await dispatchRpc({ reqId: 'o1', action: 'opus.proposal.dismiss', payload: { cascadeId: '../bad' } });
  assert.deepEqual(badOpus, { reqId: 'o1', result: { ok: false, error: 'invalid_cascade_id' } });
  const badCompact = await dispatchRpc({ reqId: 'a1', action: 'compact.request.dismiss', payload: { cascadeId: '../bad' } });
  assert.equal(badCompact.result.ok, false);
  const badAnchorCleanup = await dispatchRpc({ reqId: 'n1', action: 'anchors.retiredFiles.cleanup', payload: {} });
  assert.deepEqual(badAnchorCleanup, { reqId: 'n1', result: { ok: false, error: 'missing_repo_root', removed: [] } });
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
