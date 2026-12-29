// Expose the compatibility surfaces each installed plugin uses. Named re-exports
// let esbuild omit shared functionality that a plugin does not need.
export const HOOK_CORE_MANIFEST = Object.freeze({
  'maga-git-workflow': [
    {
      output: 'lib/core.gen.mjs',
      entry: `export * from './git-paths.mjs';
export { WORKTREE_CID_RE as SAFE_CID_RE } from './git-paths.mjs';
export * from './repo-profile.mjs';
export * from './git-workflow-core.mjs';
export { maybeSpawnHookDaemon, resolveHookSocketPaths, serveHookDaemon } from './hook-daemon.mjs';
export {
  ENV_ASSIGNMENT_RE,
  expandHome,
  splitShellSegmentsWithOffsets,
  splitShellSegmentsWithOps,
  splitShellSegments,
  stripUnquotedGroupDelimiters,
  tokenizeSegment,
  isGitBinary,
  parseCommandWrapper,
  extractInlineShellString,
  resolveDirectoryChange,
  extractGitInvocationsDetailed,
  extractGitInvocations,
  extractWriteRedirectTargets,
  getShellSegmentWriteInfo,
  parseSshInvocation,
  extractSshRemoteCommand,
  extractCommandSubstitutions,
  stripAndExtractHeredocs,
} from './shell-parser.mjs';`,
    },
  ],
  'maga-anchors': [{
    output: 'hooks/lib/core.gen.mjs',
    entry: `export * from './anchor-paths.mjs';
export * from './boundary-compiler.mjs';
export { findGitRootsNoSpawn } from './git-paths.mjs';
export { transcriptPaths } from './transcript.mjs';
export { readLocalHistoryBrief } from './history-brief.mjs';
export { requestHistory } from './history-ipc.mjs';
export { historyWorkspace } from './history-scope.mjs';
export { touchPluginPulse, withFileLock } from './fs-atomic.mjs';
export { maybeSpawnHookDaemon, resolveHookSocketPaths, serveHookDaemon } from './hook-daemon.mjs';`,
  }],
  'maga-fleet': [{
    output: 'bin/core.gen.mjs',
    entry: `export { findGitRootsNoSpawn } from './git-paths.mjs';
export {
  parseSessionAnchorLines, readJsonSafe, redactSensitiveText,
  resolveAnchorPaths, resolveSessionAnchorReadPath, selectPrioritizedAnchors, writeAtomicJson,
} from './anchor-paths.mjs';
export { readLocalHistoryBrief } from './history-brief.mjs';
export * from './subchat-store.mjs';`,
  }],
  'maga-auto-compact': [{
    output: 'hooks/core.gen.mjs',
    entry: `export * from './auto-compact-core.mjs';
export { getSafeCid, sha1Short } from './cid.mjs';
export { readJsonSafe, writeJsonAtomic } from './fs-atomic.mjs';
export { parseProtoFieldsLast, readUtf8 } from './proto-wire.mjs';
export { getDatabaseSync, withReadOnlyDb } from './sqlite.mjs';
export { maybeSpawnHookDaemon, resolveHookSocketPaths, serveHookDaemon } from './hook-daemon.mjs';`,
  }],
  'maga-opus-gate': [{
    output: 'hooks/lib/core.gen.mjs',
    entry: `export { findGitRootsNoSpawn, normalizePolicyKey } from './git-paths.mjs';
export { findMatchingProjectEntry, resolveProjectGates } from './repo-profile.mjs';
export { sha1Short } from './cid.mjs';
export { readJsonSafe, touchPluginPulse } from './fs-atomic.mjs';
export { parseProtoFieldsLast } from './proto-wire.mjs';
export {
  ENV_ASSIGNMENT_RE, parseGitArguments, resolveCdTarget, resolveDirectoryChange,
  splitShellSegmentsWithOffsets, tokenizeSegment, tokenizeSimpleShell,
} from './shell-parser.mjs';
export { shellHereInputs, skipOptions } from './shell-remote.mjs';
export { computeDiffPatchId, computeReviewCommitSnapshot, computeWorktreeTreeSha, resolveGitCommonDir } from './review-snapshot.mjs';
export { maybeSpawnHookDaemon, resolveHookSocketPaths, serveHookDaemon } from './hook-daemon.mjs';`,
  }],
  'maga-codex': [{
    output: 'mcp/lib/core.gen.mjs',
    entry: `export * from './codex-core.mjs';
export * from './codex-process.mjs';
export { computeCodexConfigFingerprint, createCodexAppPool, normalizeAppServerTokenUsage } from './codex-app-client.mjs';
export { acquireWorktreeLease } from './codex-lease.mjs';
export { readJsonSafe } from './fs-atomic.mjs';
export {
  extractCommandSubstitutions, extractGitInvocationsDetailed,
  extractInlineShellString, splitShellSegmentsWithOps, splitShellSegmentsWithOffsets,
  stripUnquotedGroupDelimiters, tokenizeSegment, parseCommandWrapper,
} from './shell-parser.mjs';
export { shellHereInputs } from './shell-remote.mjs';
export {
  CODEX_TOOL_CLAIMS_DIR, createCodexMcpIpcClient, resolveCodexMcpIpcPaths,
  recordCodexToolClaim, consumeCodexToolClaim, resolveCodexToolClaimsDir, hashCodexPrompt,
} from './codex-ipc.mjs';
export { computeDiffPatchId, computeReviewCommitSnapshot, resolveGitCommonDir } from './review-snapshot.mjs';
export { maybeSpawnHookDaemon, resolveHookSocketPaths, serveHookDaemon } from './hook-daemon.mjs';`,
  }],
  'maga-browser': [{
    output: 'mcp/lib/core.gen.mjs',
    entry: `export * from './automation-protocol.mjs';
export * from './automation-ipc.mjs';`,
  }],
  'maga-computer-use': [{
    output: 'mcp/lib/core.gen.mjs',
    entry: `export * from './automation-protocol.mjs';
export * from './automation-ipc.mjs';`,
  }],
});

export const HOOK_CORE_OUTPUTS = Object.freeze(
  Object.entries(HOOK_CORE_MANIFEST).flatMap(([plugin, specs]) =>
    specs.map(({ output }) => `studio/plugin/${plugin}/${output}`))
);
