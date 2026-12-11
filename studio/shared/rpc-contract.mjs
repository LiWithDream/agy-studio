const action = (legacy, timeoutMs = 5000) => Object.freeze({ legacy: Object.freeze([legacy]), timeoutMs });
const canonicalAction = (timeoutMs = 5000) => Object.freeze({ legacy: Object.freeze([]), timeoutMs });

/** Desktop project RPC names, compatibility aliases, and caller timeouts in milliseconds. */
export const RPC_CONTRACT = Object.freeze({
  'studio.uiPrefs.save': action('saveUiPrefs'),
  'studio.hostSeed.clear': action('clearPendingHostSeed', 4000),
  'studio.prefs.get': action('getStudioPrefs', 4000),
  'studio.prefs.save': action('saveStudioPrefs'),
  'studio.overview.get': action('getOverviewSnapshot', 6000),
  'studio.usage.get': action('getUsageStats', 12000),
  'studio.version.get': action('getStudioVersionInfo'),
  'studio.update.check': action('checkStudioUpdate', 15000),
  'studio.update.start': action('startStudioUpdate', 15000),
  'studio.update.get': action('getStudioUpdateStatus'),
  'studio.appearance.get': canonicalAction(8000),
  'studio.appearance.upload': canonicalAction(15000),
  'studio.appearance.clear': canonicalAction(5000),
  'project.context.list': action('listContexts', 8000),
  'project.context.read': action('readContext', 8000),
  'project.context.save': action('saveContext', 8000),
  'project.workspace.read': action('readProjectWorkspaceStatus', 6000),
  'project.task.save': action('saveScheduledTask'),
  'project.task.delete': action('deleteScheduledTask'),
  'project.suggestions.get': action('getProjectSuggestions', 30000),
  'project.suggestionsConfig.get': action('getProjectSuggestionsConfig', 4000),
  'project.suggestionsConfig.save': action('saveProjectSuggestionsConfig'),
  'project.suggestionsConfig.test': action('testProjectSuggestionsConfig', 15000),
  'project.learnPack.build': action('buildLearnPack', 20000),
  'project.learnSession.record': action('recordLearnPackSession', 6000),
  'host.url.open': action('openExternalUrl'),
  'host.files.pick': action('pickFiles', 120000),
  'host.folder.pick': action('pickFolder', 120000),
  'host.file.reveal': action('revealFile', 8000),
  'host.skills.open': action('openSkillsDir'),
  'host.skill.create': action('createLocalSkill'),
  'host.skill.import': action('importLocalSkill', 120000),
  'host.agents.open': action('openAgentsDir'),
  'host.agent.create': action('createLocalAgent'),
  'host.agent.import': action('importLocalAgent', 120000),
  'git.commit.read': action('readGitCommitDetail'),
  'git.repo.init': action('initProjectGit', 10000),
  'git.policy.get': action('getGitWorkflowPolicy', 4000),
  'git.policy.set': action('setGitWorkflowPolicy', 6000),
  'git.plugin.sync': action('syncGitWorkflowPlugin'),
  'git.worktree.list': action('listRepoWorktrees', 6000),
  'git.worktree.create': action('createRepoWorktree', 10000),
  'git.worktree.remove': action('removeRepoWorktree', 15000),
  'git.worktreeBindings.get': action('getConvWorktreeMap', 4000),
  'git.worktreeBinding.set': action('bindConversationWorktree'),
  'git.receipt.export': action('exportReceiptMarkdown', 10000),
  'git.receipt.land': action('landWorktreeFromReceipt', 30000),
  'git.landingStatus.get': action('getTopbarVerifyLandStatus', 6000),
  'conversation.subagentMetrics.get': action('getSubagentMetrics', 4000),
  'conversation.resumeState.get': action('getResumeState', 3000),
  'conversation.backgroundTasks.get': action('getBackgroundTaskStates'),
  'opus.quota.save': action('saveQuotaState'),
  'opus.status.get': action('getOpusGateStatus', 3000),
  'opus.proposal.dismiss': action('dismissOpusGateProposal', 3000),
  'opus.handoff.build': action('buildOpusHandoffBrief', 6000),
  'opus.boostHandoff.build': action('buildBoostHandoffBrief'),
  'opus.plugin.sync': action('syncOpusGatePlugin'),
  'fleet.plugin.sync': action('syncFleetPlugin'),
  'codex.plugin.sync': action('syncCodexPlugin'),
  'codex.status': action('getCodexStatus', 15000),
  'codex.config.save': action('saveCodexConfig', 10000),
  'codex.login.start': action('startCodexOAuthLogin', 10000),
  'compact.status.get': action('getAutoCompactStatus', 3000),
  'compact.request.claim': action('claimAutoCompactRequest'),
  'compact.request.commit': action('commitAutoCompactRequest'),
  'compact.request.release': action('releaseAutoCompactRequest'),
  'compact.request.dismiss': action('dismissAutoCompactRequest', 3000),
  'compact.plugin.sync': action('syncAutoCompactPlugin'),
  'anchors.status.get': action('getAnchorsStatus', 3000),
  'anchors.charter.get': action('getLineageCharter', 15000),
  'anchors.charter.update': action('updateLineageCharter', 15000),
  'anchors.handoff.create': action('createMilestoneHandoff', 15000),
  'anchors.lineage.record': action('recordHandoffLineage', 8000),
  'anchors.handoffTitle.generate': action('generateHandoffTitle', 15000),
  'anchors.plugin.sync': action('syncAnchorsPlugin'),
  'anchors.retiredFiles.cleanup': action('cleanupRetiredLocalAnchors'),
  'remote.status.get': action('getRemoteControlStatus'),
  'remote.config.save': action('saveRemoteControlConfig'),
  'remote.pairing.create': action('createRemotePairing'),
  'remote.device.revoke': action('revokeRemoteDevice'),
  'remote.deviceRole.update': action('updateRemoteDeviceRole'),
  'remote.diagnostics.run': action('runRemoteDiagnostics', 15000),
  'maintenance.digest.get': action('getMaintenanceDigest', 12000),
  'maintenance.digest.refresh': action('refreshMaintenanceDigest', 15000),
  'maintenance.digest.snooze': action('snoozeMaintenanceDigest'),
  'maintenance.conversations.archive': action('archiveStaleConversations', 15000),
  'maintenance.conversations.unarchive': action('unarchiveConversations', 15000),
  'maintenance.worktree.remove': action('removeOrphanWorktree', 15000),
  'maintenance.item.dismiss': action('dismissMaintenanceItem'),
  'maintenance.receipt.record': action('recordMaintenanceArchiveReceipt'),
});

const LEGACY_TO_CANONICAL = new Map();
for (const [canonical, spec] of Object.entries(RPC_CONTRACT)) {
  for (const alias of spec.legacy) {
    if (typeof alias === 'string' && alias) {
      LEGACY_TO_CANONICAL.set(alias, canonical);
    }
  }
}

/** Resolves a legacy Desktop RPC alias once at a compatibility boundary to its canonical `domain.noun.verb` key. */
export function resolveCanonicalRpcAction(actionName) {
  const raw = typeof actionName === 'string' ? actionName.trim() : '';
  if (!raw) return '';
  if (Object.prototype.hasOwnProperty.call(RPC_CONTRACT, raw)) return raw;
  return LEGACY_TO_CANONICAL.get(raw) || raw;
}

/** SemVer target release by which Desktop RPC legacy boundary aliases and client unknown_action retry must be removed. */
export const RPC_LEGACY_ALIAS_REMOVE_IN = '2.7.0';

/**
 * Machine-enforced compatibility shim expiry registry (checked by `test/architecture.invariants.test.mjs`).
 * Every shim must declare a strict SemVer `removeIn` greater than current `package.json` version.
 */
export const COMPAT_SHIMS = Object.freeze([
  Object.freeze({
    id: 'rpc-legacy-boundary-aliases',
    removeIn: RPC_LEGACY_ALIAS_REMOVE_IN,
    locations: Object.freeze([
      'studio/shared/rpc-contract.mjs',
      'core/daemon/rpc/registry.mjs',
      'studio/shared/rpc-client.mjs',
    ]),
    note: 'Mixed-version preview compatibility: legacy Desktop RPC boundary alias registration and single unknown_action retry.',
  }),
]);
