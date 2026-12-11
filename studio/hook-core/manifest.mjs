// Expose the compatibility surfaces each installed plugin uses. Named re-exports
// let esbuild omit shared functionality that a plugin does not need.
export const HOOK_CORE_MANIFEST = Object.freeze({
  'maga-git-workflow': [
    {
      output: 'lib/core.gen.mjs',
      entry: `export * from './git-paths.mjs';
export { WORKTREE_CID_RE as SAFE_CID_RE } from './git-paths.mjs';
export * from './repo-profile.mjs';`,
    },
    {
      output: 'hooks/lib/core.gen.mjs',
      entry: `export * from './git-workflow-core.mjs';
export * from './shell-parser.mjs';`,
    },
  ],
  'maga-anchors': [{
    output: 'hooks/lib/core.gen.mjs',
    entry: `export * from './anchor-paths.mjs';
export { findGitRootsNoSpawn } from './git-paths.mjs';`,
  }],
  'maga-auto-compact': [{
    output: 'hooks/core.gen.mjs',
    entry: `export * from './auto-compact-core.mjs';
export { getSafeCid, sha1Short } from './cid.mjs';
export { readJsonSafe, writeJsonAtomic } from './fs-atomic.mjs';
export { parseProtoFieldsLast, readUtf8 } from './proto-wire.mjs';
export { getDatabaseSync, withReadOnlyDb } from './sqlite.mjs';`,
  }],
  'maga-opus-gate': [{
    output: 'hooks/lib/core.gen.mjs',
    entry: `export { findGitRootsNoSpawn, normalizePolicyKey } from './git-paths.mjs';
export { findMatchingProjectEntry, resolveProjectGates } from './repo-profile.mjs';
export { sha1Short } from './cid.mjs';
export { readJsonSafe } from './fs-atomic.mjs';
export { parseProtoFieldsLast } from './proto-wire.mjs';`,
  }],
  'maga-codex': [{
    output: 'mcp/lib/core.gen.mjs',
    entry: `export * from './codex-core.mjs';
export * from './codex-process.mjs';`,
  }],
});
