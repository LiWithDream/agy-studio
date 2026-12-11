/**
 * Hermetic Workspace Hygiene v2 contract tests (`maintenance-service.mjs` + `maintenance-hygiene.mjs` + `studio/cli.mjs`):
 * 1. Canonical `git-common-dir` repo identity maps sibling worktrees & prevents `otherWorkspaces` double-counting
 * 2. Strict `<72h` merged idle & commit-age gates + dirty worktree exclusion in tick & archive
 * 3. `git cherry` squash-merge orphan worktree, locked exclusion & server-side TOCTOU `removeOrphanWorktree` (keeps branch)
 * 4. Real-time `structuralRot` cache invalidation on `AGENTS.md` edit & `recordLearnPackSession`
 * 5. `archive -> unarchive` round-trip, 24h persistent receipt, cross-repo rejection, `recordReceipt` & CLI `--undo`
 * 6. Per-item dismissal by stable fingerprint (`chat:`, `wt:`, `rot:`) & resurfacing on `headSha`/line changes
 * 7. Zero `gh` calls in default tick unless `includeRemotePrs: true`
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeTempDir } from './helpers/tmp.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(REPO, 'studio', 'cli.mjs');

const {
  MERGED_CHAT_IDLE_MS,
  archiveStaleConversations,
  dismissMaintenanceItem,
  getScopedMaintenanceDigestAsync,
  invalidateRuleHealthCache,
  parsePorcelainIgnoredStatus,
  recordMaintenanceArchiveReceipt,
  removeOrphanWorktree,
  resolveCanonicalRepoRoot,
  runMaintenanceTick,
  unarchiveConversations,
} = await import(pathToFileURL(path.join(REPO, 'studio', 'daemon', 'maintenance-service.mjs')).href);

const DEFAULT_GIT_COMMIT_MS = 1_760_000_000_000 - 10 * 86_400_000;

function createGitEnv(commitMs = DEFAULT_GIT_COMMIT_MS) {
  const sec = Math.floor((Number(commitMs) || DEFAULT_GIT_COMMIT_MS) / 1000);
  const dateStr = `${sec} +0000`;
  return {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test User',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test User',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_AUTHOR_DATE: dateStr,
    GIT_COMMITTER_DATE: dateStr,
  };
}

function runGitSync(cwd, args, commitMs = DEFAULT_GIT_COMMIT_MS) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: createGitEnv(commitMs),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function createSandbox(t) {
  const root = makeTempDir('agy-hygiene-v2-', t);
  const antigravityDir = path.join(root, 'antigravity');
  const stateDir = path.join(antigravityDir, 'anti-claude');
  const brainDir = path.join(antigravityDir, 'brain');
  const conversationsDir = path.join(antigravityDir, 'conversations');
  const annotationsDir = path.join(antigravityDir, 'annotations');
  const nativeProjectsDir = path.join(stateDir, 'native-projects');
  const convWtDir = path.join(stateDir, 'conv-worktrees');
  const repoRoot = path.join(root, 'repo');

  for (const d of [
    antigravityDir,
    stateDir,
    brainDir,
    conversationsDir,
    annotationsDir,
    nativeProjectsDir,
    convWtDir,
    repoRoot,
  ]) {
    fs.mkdirSync(d, { recursive: true });
  }

  runGitSync(repoRoot, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(repoRoot, 'README.md'), '# Demo\n', 'utf8');
  runGitSync(repoRoot, ['add', '.']);
  runGitSync(repoRoot, ['commit', '-m', 'chore: init']);

  runGitSync(repoRoot, ['checkout', '-b', 'feat/merged-chat']);
  fs.writeFileSync(path.join(repoRoot, 'feat1.txt'), 'a\n', 'utf8');
  runGitSync(repoRoot, ['add', 'feat1.txt']);
  runGitSync(repoRoot, ['commit', '-m', 'feat: chat 1']);
  runGitSync(repoRoot, ['checkout', 'main']);
  runGitSync(repoRoot, ['merge', '--no-ff', 'feat/merged-chat', '-m', 'merge feat/merged-chat']);

  const wtCleanOrphan = path.join(root, 'wt-clean-orphan');
  runGitSync(repoRoot, ['worktree', 'add', '-b', 'feat/orphan-clean', wtCleanOrphan, 'main']);
  const agedSec = Math.floor(DEFAULT_GIT_COMMIT_MS / 1000);
  fs.utimesSync(path.join(wtCleanOrphan, '.git'), agedSec, agedSec);
  fs.utimesSync(wtCleanOrphan, agedSec, agedSec);
  const wtDirty = path.join(root, 'wt-dirty-merged');
  runGitSync(repoRoot, ['worktree', 'add', '-b', 'feat/dirty-merged', wtDirty, 'main']);
  fs.writeFileSync(path.join(wtDirty, 'scratch.tmp'), 'dirty\n', 'utf8');
  const wtUnmerged = path.join(root, 'wt-unmerged');
  runGitSync(repoRoot, ['worktree', 'add', '-b', 'feat/unmerged', wtUnmerged, 'main']);
  fs.writeFileSync(path.join(wtUnmerged, 'wip.txt'), 'wip\n', 'utf8');
  runGitSync(wtUnmerged, ['add', 'wip.txt']);
  runGitSync(wtUnmerged, ['commit', '-m', 'wip']);

  return {
    root,
    antigravityDir,
    stateDir,
    brainDir,
    conversationsDir,
    annotationsDir,
    nativeProjectsDir,
    convWtDir,
    repoRoot,
    wtCleanOrphan,
    wtDirty,
    wtUnmerged,
    baseOpts: {
      stateDir,
      antigravityDir,
      brainDir,
      conversationsDir,
      annotationsDir,
      nativeProjectsDir,
      convWtDir,
      authorizedDirs: [repoRoot],
    },
  };
}

test('v2 contract 1: canonical git-common-dir repo identity maps sibling worktrees & prevents otherWorkspaces double-counting', async (t) => {
  const sb = createSandbox(t);
  const now = 1_760_700_000_000;
  const dayMs = 86_400_000;

  const wtSiblingA = path.join(sb.root, 'wt-sibling-a');
  runGitSync(sb.repoRoot, ['worktree', 'add', '-b', 'feat/sibling-active', wtSiblingA, 'main']);
  fs.writeFileSync(path.join(wtSiblingA, 'active.txt'), 'wip\n', 'utf8');
  runGitSync(wtSiblingA, ['add', 'active.txt']);
  runGitSync(wtSiblingA, ['commit', '-m', 'wip on sibling']);

  const repoB = path.join(sb.root, 'repo-other');
  fs.mkdirSync(repoB, { recursive: true });
  runGitSync(repoB, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(repoB, 'README.md'), '# Repo B\n', 'utf8');
  runGitSync(repoB, ['add', '.']);
  runGitSync(repoB, ['commit', '-m', 'init B']);

  const canon = resolveCanonicalRepoRoot(wtSiblingA);
  assert.equal(canon.canonicalRoot, sb.repoRoot);
  assert.equal(canon.isLinkedWorktree, true);

  const cidA = '77777777-7777-4777-8777-777777777701';
  const cidB = '77777777-7777-4777-8777-777777777702';
  fs.writeFileSync(
    path.join(sb.convWtDir, `${cidA}.json`),
    JSON.stringify({ worktreePath: sb.wtCleanOrphan, branch: 'feat/merged-chat', repoRoot: wtSiblingA })
  );

  const conversations = [
    { id: cidA, title: 'Merged via sibling', lastModifiedTime: new Date(now - 5 * dayMs).toISOString() },
    { id: cidB, title: 'Stale in repo B', repoRoot: repoB, lastModifiedTime: new Date(now - 20 * dayMs).toISOString() },
  ];

  const opts = {
    ...sb.baseOpts,
    authorizedDirs: [sb.repoRoot, wtSiblingA, repoB],
    now,
    conversations,
  };
  await runMaintenanceTick({ ...opts, force: true });

  const scoped = await getScopedMaintenanceDigestAsync({ repoRoot: wtSiblingA }, opts);
  assert.equal(scoped.ok, true);
  assert.equal(scoped.mode, 'repo');
  assert.equal(scoped.activeRepoRoot, sb.repoRoot);
  assert.equal(scoped.canonicalRepoRoot, sb.repoRoot);
  assert.deepEqual(scoped.staleChats.map((c) => c.cid), [cidA]);
  assert.equal(scoped.orphanWorktrees.length, 1);
  assert.equal(scoped.orphanWorktrees[0].worktreePath, sb.wtCleanOrphan);
  assert.equal(scoped.actionableCount, 2);

  assert.equal(scoped.otherWorkspaces.repoCount, 1);
  assert.equal(scoped.otherWorkspaces.itemCount, 1);
  assert.equal(scoped.otherWorkspaces.repos.length, 1);
  assert.equal(scoped.otherWorkspaces.repos[0].canonicalRepoRoot, repoB);
  assert.equal(
    scoped.otherWorkspaces.repos.some((r) => r.canonicalRepoRoot === sb.repoRoot || r.repoRoot === wtSiblingA),
    false,
    'active repo and its sibling worktree must never appear in otherWorkspaces'
  );
});

test('v2 contract 2: strict <72h merged idle & commit-age gates + dirty worktree exclusion in tick & archive', async (t) => {
  assert.equal(MERGED_CHAT_IDLE_MS, 72 * 60 * 60 * 1000);
  const sb = createSandbox(t);
  const now = 1_760_800_000_000;
  const hourMs = 3600_000;

  runGitSync(sb.repoRoot, ['checkout', '-b', 'feat/recent-commit-merged'], now - 48 * hourMs);
  fs.writeFileSync(path.join(sb.repoRoot, 'recent.txt'), 'r\n', 'utf8');
  runGitSync(sb.repoRoot, ['add', 'recent.txt'], now - 48 * hourMs);
  runGitSync(sb.repoRoot, ['commit', '-m', 'recent merged commit'], now - 48 * hourMs);
  runGitSync(sb.repoRoot, ['checkout', 'main'], now - 48 * hourMs);
  runGitSync(sb.repoRoot, ['merge', '--no-ff', 'feat/recent-commit-merged', '-m', 'merge recent'], now - 48 * hourMs);

  const cidIdle48h = '88888888-8888-4888-8888-888888888801';
  const cidRecentCommit = '88888888-8888-4888-8888-888888888802';
  const cidDirtyWt = '88888888-8888-4888-8888-888888888803';
  const cidEligible = '88888888-8888-4888-8888-888888888804';

  fs.writeFileSync(
    path.join(sb.convWtDir, `${cidIdle48h}.json`),
    JSON.stringify({ worktreePath: sb.wtCleanOrphan, branch: 'feat/merged-chat', repoRoot: sb.repoRoot })
  );
  fs.writeFileSync(
    path.join(sb.convWtDir, `${cidRecentCommit}.json`),
    JSON.stringify({ worktreePath: sb.wtCleanOrphan, branch: 'feat/recent-commit-merged', repoRoot: sb.repoRoot })
  );
  fs.writeFileSync(
    path.join(sb.convWtDir, `${cidDirtyWt}.json`),
    JSON.stringify({ worktreePath: sb.wtDirty, branch: 'feat/merged-chat', repoRoot: sb.repoRoot })
  );
  fs.writeFileSync(
    path.join(sb.convWtDir, `${cidEligible}.json`),
    JSON.stringify({ worktreePath: sb.wtCleanOrphan, branch: 'feat/merged-chat', repoRoot: sb.repoRoot })
  );

  const conversations = [
    { id: cidIdle48h, title: 'Merged idle 48h', lastModifiedTime: new Date(now - 48 * hourMs).toISOString() },
    { id: cidRecentCommit, title: 'Idle 96h but recent commit 48h', lastModifiedTime: new Date(now - 96 * hourMs).toISOString() },
    { id: cidDirtyWt, title: 'Idle 96h on dirty worktree', lastModifiedTime: new Date(now - 96 * hourMs).toISOString() },
    { id: cidEligible, title: 'Idle 96h clean old merge', lastModifiedTime: new Date(now - 96 * hourMs).toISOString() },
  ];

  const resDefault = await runMaintenanceTick({ ...sb.baseOpts, force: true, now, conversations });
  assert.deepEqual(resDefault.staleChats.map((c) => c.cid), [cidEligible]);
  assert.equal(resDefault.staleChats[0].reason, 'merged');

  const resZeroIdle = await runMaintenanceTick({ ...sb.baseOpts, force: true, persist: false, minMergedIdleMs: 0, now, conversations });
  assert.deepEqual(
    resZeroIdle.staleChats.map((c) => c.cid).sort(),
    [cidIdle48h, cidRecentCommit, cidEligible].sort()
  );
  assert.equal(resZeroIdle.staleChats.some((c) => c.cid === cidDirtyWt), false);

  const archCheck = await archiveStaleConversations(
    { cids: [cidDirtyWt, cidEligible], dryRun: true },
    { ...sb.baseOpts, now, conversations }
  );
  assert.deepEqual(archCheck.candidates, [cidEligible]);
  assert.deepEqual(archCheck.skipped, [{ cid: cidDirtyWt, reason: 'dirty_worktree' }]);
});

test('v2 contract 3: git cherry squash-merge orphan worktree, locked exclusion & server-side TOCTOU removeOrphanWorktree (keeps branch)', async (t) => {
  const sb = createSandbox(t);
  const now = 1_760_900_000_000;

  const wtSquash = path.join(sb.root, 'wt-squash-merged');
  runGitSync(sb.repoRoot, ['worktree', 'add', '-b', 'feat/squash-merged', wtSquash, 'main']);
  fs.writeFileSync(path.join(wtSquash, 'squash.txt'), 'squash feature\n', 'utf8');
  runGitSync(wtSquash, ['add', 'squash.txt']);
  runGitSync(wtSquash, ['commit', '-m', 'feat: squash work']);
  runGitSync(sb.repoRoot, ['merge', '--squash', 'feat/squash-merged']);
  runGitSync(sb.repoRoot, ['commit', '-m', 'feat: squash work (#99)']);

  const mergedList = runGitSync(sb.repoRoot, ['branch', '--merged', 'main']);
  assert.equal(mergedList.includes('feat/squash-merged'), false);

  const wtLocked = path.join(sb.root, 'wt-locked-merged');
  runGitSync(sb.repoRoot, ['worktree', 'add', '-b', 'feat/locked-merged', wtLocked, 'main']);
  runGitSync(sb.repoRoot, ['worktree', 'lock', '--reason', 'manual hold', wtLocked]);

  const tick = await runMaintenanceTick({ ...sb.baseOpts, force: true, now, conversations: [] });
  const byBranch = new Map(tick.orphanWorktrees.map((w) => [w.branch, w]));
  assert.equal(byBranch.get('feat/orphan-clean')?.mergeKind, 'merged');
  assert.equal(byBranch.get('feat/squash-merged')?.mergeKind, 'squash');
  assert.equal(byBranch.has('feat/locked-merged'), false, 'locked worktree must be excluded');
  assert.equal(byBranch.has('feat/dirty-merged'), false, 'dirty worktree must be excluded');
  assert.equal(byBranch.has('feat/unmerged'), false, 'unmerged worktree must be excluded');

  const toctouFile = path.join(sb.wtCleanOrphan, 'late-edit.tmp');
  fs.writeFileSync(toctouFile, 'unsaved\n', 'utf8');
  const dirtyRes = await removeOrphanWorktree(
    { repoRoot: sb.repoRoot, worktreePath: sb.wtCleanOrphan, branch: 'feat/orphan-clean' },
    sb.baseOpts
  );
  assert.equal(dirtyRes.ok, false);
  assert.equal(dirtyRes.error, 'worktree_dirty');
  assert.equal(fs.existsSync(sb.wtCleanOrphan), true);
  fs.rmSync(toctouFile, { force: true });

  const lockedRes = await removeOrphanWorktree(
    { repoRoot: sb.repoRoot, worktreePath: wtLocked, branch: 'feat/locked-merged' },
    sb.baseOpts
  );
  assert.equal(lockedRes.ok, false);
  assert.equal(lockedRes.error, 'worktree_locked');
  assert.equal(fs.existsSync(wtLocked), true);

  const activeCid = '99999999-9999-4999-8999-999999999901';
  const bindPath = path.join(sb.convWtDir, `${activeCid}.json`);
  fs.writeFileSync(bindPath, JSON.stringify({ worktreePath: sb.wtCleanOrphan, repoRoot: sb.repoRoot, branch: 'feat/orphan-clean' }));
  const activeRes = await removeOrphanWorktree(
    { repoRoot: sb.repoRoot, worktreePath: sb.wtCleanOrphan, branch: 'feat/orphan-clean', activeCid },
    sb.baseOpts
  );
  assert.equal(activeRes.ok, false);
  assert.equal(activeRes.error, 'worktree_active_in_conversation');
  fs.rmSync(bindPath, { force: true });

  const unmergedRes = await removeOrphanWorktree(
    { repoRoot: sb.repoRoot, worktreePath: sb.wtUnmerged, branch: 'feat/unmerged' },
    sb.baseOpts
  );
  assert.equal(unmergedRes.ok, false);
  assert.equal(unmergedRes.error, 'worktree_not_merged');
  assert.equal(fs.existsSync(sb.wtUnmerged), true);

  const squashShaBefore = runGitSync(sb.repoRoot, ['rev-parse', '--verify', 'refs/heads/feat/squash-merged']).trim();
  const rmSquash = await removeOrphanWorktree(
    { repoRoot: sb.repoRoot, worktreePath: wtSquash, branch: 'feat/squash-merged' },
    { ...sb.baseOpts, now }
  );
  assert.equal(rmSquash.ok, true);
  assert.equal(rmSquash.branch, 'feat/squash-merged');
  assert.equal(rmSquash.branchKept, true);
  assert.equal(rmSquash.mergeKind, 'squash');
  assert.equal(fs.existsSync(wtSquash), false, 'worktree directory must be removed');
  const squashShaAfter = runGitSync(sb.repoRoot, ['rev-parse', '--verify', 'refs/heads/feat/squash-merged']).trim();
  assert.equal(squashShaAfter, squashShaBefore, 'git branch ref MUST be preserved intact');

  const afterDigest = await getScopedMaintenanceDigestAsync({ repoRoot: sb.repoRoot }, { ...sb.baseOpts, now });
  assert.equal(afterDigest.orphanWorktrees.some((w) => w.branch === 'feat/squash-merged'), false);
  assert.equal(afterDigest.orphanWorktrees.some((w) => w.branch === 'feat/orphan-clean'), true);
});

test('v2 contract 4: real-time structuralRot cache invalidates on AGENTS.md edit and recordLearnPackSession', async (t) => {
  const sb = createSandbox(t);
  const now = 1_761_000_000_000;
  const { recordLearnPackSession } = await import(
    pathToFileURL(path.join(REPO, 'studio', 'daemon', 'learn-pack-service.mjs')).href
  );

  const agentsPath = path.join(sb.repoRoot, 'AGENTS.md');
  fs.writeFileSync(agentsPath, '# Rules\nCheck `src/missing-a.mjs`.\n', 'utf8');
  invalidateRuleHealthCache(sb.stateDir);

  let scanCount = 0;
  const learnHarvestImpl = {
    scanRuleStructuralRot: async () => {
      scanCount += 1;
      return [{ ruleFile: 'AGENTS.md', lineNumber: 2, missingPath: `src/missing-${scanCount}.mjs` }];
    },
  };
  const opts = { ...sb.baseOpts, now, learnHarvestImpl };

  const d1 = await getScopedMaintenanceDigestAsync({ repoRoot: sb.repoRoot }, opts);
  assert.equal(scanCount, 1);
  assert.equal(d1.ruleHealth.length, 1);
  assert.equal(d1.ruleHealth[0].target, 'src/missing-1.mjs');

  const d2 = await getScopedMaintenanceDigestAsync({ repoRoot: sb.repoRoot }, opts);
  assert.equal(scanCount, 1);
  assert.equal(d2.ruleHealth[0].target, 'src/missing-1.mjs');

  fs.writeFileSync(agentsPath, '# Rules\n\nUpdated line pointing to `src/missing-2.mjs`.\n', 'utf8');
  const bumpedSec = Math.floor(Date.now() / 1000) + 10;
  fs.utimesSync(agentsPath, bumpedSec, bumpedSec);
  const d3 = await getScopedMaintenanceDigestAsync({ repoRoot: sb.repoRoot }, opts);
  assert.equal(scanCount, 2);
  assert.equal(d3.ruleHealth[0].target, 'src/missing-2.mjs');

  recordLearnPackSession(
    { dirPath: sb.repoRoot, cid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', packId: 'pk-rot-1', watermarkMs: now },
    { stateDir: sb.stateDir, now }
  );
  const d4 = await getScopedMaintenanceDigestAsync({ repoRoot: sb.repoRoot }, opts);
  assert.equal(scanCount, 3);
  assert.equal(d4.ruleHealth[0].target, 'src/missing-3.mjs');
});

test('v2 contract 5: archive -> unarchive round-trip, 24h persistent receipt, cross-repo rejection, recordReceipt & CLI --undo', async (t) => {
  const sb = createSandbox(t);
  const now = Date.now();
  const dayMs = 86_400_000;

  const repoB = path.join(sb.root, 'repo-b-receipt');
  fs.mkdirSync(repoB, { recursive: true });
  runGitSync(repoB, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(repoB, 'README.md'), '# B\n', 'utf8');
  runGitSync(repoB, ['add', '.']);
  runGitSync(repoB, ['commit', '-m', 'init B']);

  const cidA1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb01';
  const cidA2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb02';
  const cidB1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb03';
  const conversations = [
    { id: cidA1, title: 'Repo A stale 1', repoRoot: sb.repoRoot, lastModifiedTime: new Date(now - 20 * dayMs).toISOString() },
    { id: cidA2, title: 'Repo A stale 2', repoRoot: sb.repoRoot, lastModifiedTime: new Date(now - 21 * dayMs).toISOString() },
    { id: cidB1, title: 'Repo B stale 1', repoRoot: repoB, lastModifiedTime: new Date(now - 20 * dayMs).toISOString() },
  ];
  const baseOpts = { ...sb.baseOpts, authorizedDirs: [sb.repoRoot, repoB], conversations };

  await runMaintenanceTick({ ...baseOpts, force: true, now });

  const rpcLog = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    rpcLog.push({ url, body });
    return {
      ok: true,
      status: 200,
      json: async () => ({ conversation: { id: body.conversationId, annotations: { archived: body.annotations.archived } } }),
    };
  };
  const archRes = await archiveStaleConversations(
    { cids: [cidA1, cidB1], repoRoot: sb.repoRoot },
    { ...baseOpts, now, lsAddress: '127.0.0.1:45454', csrfToken: 'tok-v2', fetchImpl }
  );
  assert.equal(archRes.ok, true);
  assert.deepEqual(archRes.archived, [cidA1]);
  assert.deepEqual(archRes.skipped, [{ cid: cidB1, reason: 'cross_repo' }]);
  assert.ok(archRes.undoReceipt);
  assert.deepEqual(archRes.undoReceipt.archivedIds, [cidA1]);
  assert.equal(archRes.undoReceipt.expiresAtMs, now + 24 * 3600_000);
  assert.equal(fs.existsSync(path.join(sb.stateDir, 'evolution', 'archive-receipts.json')), true);

  const reloadA = await getScopedMaintenanceDigestAsync({ repoRoot: sb.repoRoot }, { ...baseOpts, now: now + 60_000 });
  assert.deepEqual(reloadA.undoReceipt?.archivedIds, [cidA1]);
  const reloadB = await getScopedMaintenanceDigestAsync({ repoRoot: repoB }, { ...baseOpts, now: now + 60_000 });
  assert.equal(reloadB.undoReceipt, null);
  const expiredA = await getScopedMaintenanceDigestAsync({ repoRoot: sb.repoRoot }, { ...baseOpts, now: now + 25 * 3600_000 });
  assert.equal(expiredA.undoReceipt, null);

  const cliUndo = spawnSync(
    process.execPath,
    [CLI_PATH, 'maintain', '--dir', sb.repoRoot, '--undo', '--dry-run', '--json'],
    {
      encoding: 'utf8',
      env: { ...process.env, ANTI_CLAUDE_STATE_DIR: sb.stateDir, ANTI_CLAUDE_ANTIGRAVITY_DIR: sb.antigravityDir },
    }
  );
  assert.equal(cliUndo.status, 0, cliUndo.stderr);
  const cliUndoJson = JSON.parse(cliUndo.stdout);
  assert.equal(cliUndoJson.dryRun, true);
  assert.deepEqual(cliUndoJson.undoReceipt?.archivedIds, [cidA1]);
  assert.deepEqual(cliUndoJson.undo?.candidates, [cidA1]);
  assert.equal(cliUndoJson.undo?.dryRun, true);

  rpcLog.length = 0;
  const unarchRes = await unarchiveConversations(
    { cids: [cidA1, cidB1], repoRoot: sb.repoRoot },
    { ...baseOpts, now: now + 120_000, lsAddress: '127.0.0.1:45454', csrfToken: 'tok-v2', fetchImpl }
  );
  assert.equal(unarchRes.ok, true);
  assert.deepEqual(unarchRes.restored, [cidA1]);
  assert.deepEqual(unarchRes.unarchived, [cidA1]);
  assert.deepEqual(unarchRes.skipped, [{ cid: cidB1, reason: 'cross_repo' }]);
  assert.equal(rpcLog.length, 1);
  assert.deepEqual(rpcLog[0].body, { conversationId: cidA1, annotations: { archived: false } });
  const afterUndo = await getScopedMaintenanceDigestAsync({ repoRoot: sb.repoRoot }, { ...baseOpts, now: now + 130_000 });
  assert.equal(afterUndo.undoReceipt, null);

  fs.writeFileSync(path.join(sb.annotationsDir, `${cidA2}.pbtxt`), 'title: "Renderer archived"\narchived: true\n', 'utf8');
  const recArch = await recordMaintenanceArchiveReceipt(
    { mode: 'archive', cids: [cidA2], titles: { [cidA2]: 'Renderer archived' }, repoRoot: sb.repoRoot },
    { ...baseOpts, now: now + 140_000 }
  );
  assert.equal(recArch.ok, true);
  assert.deepEqual(recArch.archived, [cidA2]);
  assert.deepEqual(recArch.skipped, []);
  assert.deepEqual(recArch.undoReceipt?.archivedIds, [cidA2]);
  const afterRecArch = await getScopedMaintenanceDigestAsync({ repoRoot: sb.repoRoot }, { ...baseOpts, now: now + 145_000 });
  assert.deepEqual(afterRecArch.undoReceipt?.archivedIds, [cidA2]);
  assert.equal(afterRecArch.staleChats.some((c) => c.cid === cidA2), false, 'snapshot pruned on receipt record');

  const recUnarch = await recordMaintenanceArchiveReceipt(
    { mode: 'unarchive', cids: [cidA2], repoRoot: sb.repoRoot },
    { ...baseOpts, now: now + 150_000 }
  );
  assert.equal(recUnarch.ok, true);
  assert.equal(recUnarch.remainingReceipts, 0);
  const afterRecUnarch = await getScopedMaintenanceDigestAsync({ repoRoot: sb.repoRoot }, { ...baseOpts, now: now + 155_000 });
  assert.equal(afterRecUnarch.undoReceipt, null);
});

test('v2 contract 6: per-item dismissal by stable fingerprint (chat:, wt:, rot:) & resurfacing on headSha/line changes', async (t) => {
  const sb = createSandbox(t);
  const now = 1_761_100_000_000;
  const dayMs = 86_400_000;

  const obsoletePath = path.join(sb.repoRoot, 'src', 'retired-helper.mjs');
  fs.mkdirSync(path.dirname(obsoletePath), { recursive: true });
  fs.writeFileSync(obsoletePath, 'export const gone = true;\n', 'utf8');
  runGitSync(sb.repoRoot, ['add', 'src/retired-helper.mjs']);
  runGitSync(sb.repoRoot, ['commit', '-m', 'add retired helper']);
  runGitSync(sb.repoRoot, ['rm', 'src/retired-helper.mjs']);
  runGitSync(sb.repoRoot, ['commit', '-m', 'delete retired helper']);
  const agentsPath = path.join(sb.repoRoot, 'AGENTS.md');
  fs.writeFileSync(agentsPath, '# Rules\nSee `src/retired-helper.mjs`.\n', 'utf8');

  const cidStale = 'cccccccc-cccc-4ccc-8ccc-cccccccccc01';
  const conversations = [
    { id: cidStale, title: 'Dismissible stale chat', repoRoot: sb.repoRoot, lastModifiedTime: new Date(now - 20 * dayMs).toISOString() },
  ];
  const opts = { ...sb.baseOpts, now, conversations };

  await runMaintenanceTick({ ...opts, force: true });
  const initial = await getScopedMaintenanceDigestAsync({ repoRoot: sb.repoRoot }, opts);
  assert.equal(initial.staleChats.length, 1);
  assert.equal(initial.orphanWorktrees.length, 1);
  assert.equal(initial.ruleHealth.length, 1);

  const chatFp = initial.staleChats[0].fingerprint;
  const wtFpOld = initial.orphanWorktrees[0].fingerprint;
  const rotFpOld = initial.ruleHealth[0].fingerprint;
  assert.equal(chatFp, `chat:${cidStale}`);
  assert.match(wtFpOld, /^wt:[0-9a-f]{12}$/);
  assert.match(rotFpOld, /^rot:[0-9a-f]{12}$/);

  const dChat = await dismissMaintenanceItem({ fingerprint: chatFp, repoRoot: sb.repoRoot }, opts);
  assert.equal(dChat.ok, true);
  assert.equal(dChat.digest.staleChats.length, 0);
  const recheckChat = await getScopedMaintenanceDigestAsync({ repoRoot: sb.repoRoot }, opts);
  assert.equal(recheckChat.staleChats.length, 0);

  const dWt = await dismissMaintenanceItem({ fingerprint: wtFpOld, repoRoot: sb.repoRoot }, opts);
  assert.equal(dWt.ok, true);
  assert.equal(dWt.digest.orphanWorktrees.length, 0);
  assert.equal((await getScopedMaintenanceDigestAsync({ repoRoot: sb.repoRoot }, opts)).orphanWorktrees.length, 0);

  fs.writeFileSync(path.join(sb.wtCleanOrphan, 'extra-merged.txt'), 'v2\n', 'utf8');
  runGitSync(sb.wtCleanOrphan, ['add', 'extra-merged.txt']);
  runGitSync(sb.wtCleanOrphan, ['commit', '-m', 'chore: advance orphan head']);
  runGitSync(sb.repoRoot, ['merge', '--no-ff', 'feat/orphan-clean', '-m', 'merge advanced orphan']);
  await runMaintenanceTick({ ...opts, force: true, now: now + 60_000 });

  const afterWtMove = await getScopedMaintenanceDigestAsync({ repoRoot: sb.repoRoot }, { ...opts, now: now + 60_000 });
  assert.equal(afterWtMove.orphanWorktrees.length, 1, 'worktree must resurface once headSha changes');
  assert.notEqual(afterWtMove.orphanWorktrees[0].fingerprint, wtFpOld);

  const dRot = await dismissMaintenanceItem({ fingerprint: rotFpOld, repoRoot: sb.repoRoot }, opts);
  assert.equal(dRot.ok, true);
  assert.equal(dRot.digest.ruleHealth.length, 0);
  assert.equal((await getScopedMaintenanceDigestAsync({ repoRoot: sb.repoRoot }, opts)).ruleHealth.length, 0);

  fs.writeFileSync(agentsPath, '# Rules\n\n\nSee `src/retired-helper.mjs`.\n', 'utf8');
  const bumpedSec = Math.floor(Date.now() / 1000) + 15;
  fs.utimesSync(agentsPath, bumpedSec, bumpedSec);

  const afterRotMove = await getScopedMaintenanceDigestAsync({ repoRoot: sb.repoRoot }, opts);
  assert.equal(afterRotMove.ruleHealth.length, 1, 'ruleHealth item must resurface when line/target changes');
  assert.notEqual(afterRotMove.ruleHealth[0].fingerprint, rotFpOld);
  assert.equal(afterRotMove.ruleHealth[0].line, 4);
});

test('v2 contract 7: zero gh calls in default tick unless includeRemotePrs: true', async (t) => {
  const sb = createSandbox(t);
  const now = 1_761_200_000_000;

  let ghCalls = 0;
  const throwingGh = async () => {
    ghCalls += 1;
    throw new Error('gh must never be invoked in default tick');
  };

  const defaultRes = await runMaintenanceTick({
    ...sb.baseOpts,
    force: true,
    now,
    conversations: [],
    execGhImpl: throwingGh,
  });
  assert.equal(defaultRes.ok, true);
  assert.equal(ghCalls, 0);
  assert.equal(defaultRes.releaseRadar[0].ghAvailable, false);
  assert.deepEqual(defaultRes.releaseRadar[0].openPrs, []);

  const optInRes = await runMaintenanceTick({
    ...sb.baseOpts,
    force: true,
    includeRemotePrs: true,
    now: now + 1000,
    conversations: [],
    execGhImpl: throwingGh,
  });
  assert.equal(optInRes.ok, true);
  assert.equal(ghCalls, 1);
  assert.equal(optInRes.releaseRadar[0].ghAvailable, false);
});

test('v2 contract 8 (P1-1): archiveStaleConversations rechecks staleness (recently_active) in dryRun and apply', async (t) => {
  const sb = createSandbox(t);
  const now = 1_761_300_000_000;
  const hourMs = 3600_000;
  const dayMs = 86_400_000;

  const cidResumedMerged = 'dddddddd-dddd-4ddd-8ddd-dddddddddd01';
  const cidResumedStale = 'dddddddd-dddd-4ddd-8ddd-dddddddddd02';
  const cidUnsnapFreshMerged = 'dddddddd-dddd-4ddd-8ddd-dddddddddd03';
  const cidUnsnapFreshStale = 'dddddddd-dddd-4ddd-8ddd-dddddddddd04';
  const cidStillStale = 'dddddddd-dddd-4ddd-8ddd-dddddddddd05';

  fs.writeFileSync(
    path.join(sb.convWtDir, `${cidResumedMerged}.json`),
    JSON.stringify({ worktreePath: sb.wtCleanOrphan, branch: 'feat/merged-chat', repoRoot: sb.repoRoot })
  );
  fs.writeFileSync(
    path.join(sb.convWtDir, `${cidUnsnapFreshMerged}.json`),
    JSON.stringify({ worktreePath: sb.wtCleanOrphan, branch: 'feat/merged-chat', repoRoot: sb.repoRoot })
  );

  const snapConvs = [
    { id: cidResumedMerged, title: 'Merged chat', lastModifiedTime: new Date(now - 96 * hourMs).toISOString() },
    { id: cidResumedStale, title: 'Stale chat', repoRoot: sb.repoRoot, lastModifiedTime: new Date(now - 20 * dayMs).toISOString() },
    { id: cidStillStale, title: 'Still stale', repoRoot: sb.repoRoot, lastModifiedTime: new Date(now - 22 * dayMs).toISOString() },
  ];
  await runMaintenanceTick({ ...sb.baseOpts, force: true, now, conversations: snapConvs });

  // Simulate user resuming cidResumedMerged & cidResumedStale after snapshot, plus unsnapshotted fresh chats
  const liveNow = now + 10 * 60_000;
  const liveConvs = [
    { id: cidResumedMerged, title: 'Merged chat', lastModifiedTime: new Date(now - 80 * hourMs).toISOString() },
    { id: cidResumedStale, title: 'Stale chat', repoRoot: sb.repoRoot, lastModifiedTime: new Date(liveNow - 60_000).toISOString() },
    { id: cidUnsnapFreshMerged, title: 'Unsnap fresh merged', lastModifiedTime: new Date(liveNow - 24 * hourMs).toISOString() },
    { id: cidUnsnapFreshStale, title: 'Unsnap fresh stale', repoRoot: sb.repoRoot, lastModifiedTime: new Date(liveNow - 5 * dayMs).toISOString() },
    { id: cidStillStale, title: 'Still stale', repoRoot: sb.repoRoot, lastModifiedTime: new Date(now - 22 * dayMs).toISOString() },
  ];
  const allTargets = [cidResumedMerged, cidResumedStale, cidUnsnapFreshMerged, cidUnsnapFreshStale, cidStillStale];

  const dryRes = await archiveStaleConversations(
    { cids: allTargets, repoRoot: sb.repoRoot, dryRun: true },
    { ...sb.baseOpts, now: liveNow, conversations: liveConvs }
  );
  assert.equal(dryRes.ok, true);
  assert.deepEqual(dryRes.candidates, [cidStillStale]);
  assert.deepEqual(
    dryRes.skipped,
    [cidResumedMerged, cidResumedStale, cidUnsnapFreshMerged, cidUnsnapFreshStale].map((cid) => ({ cid, reason: 'recently_active' }))
  );

  const lsCalls = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    lsCalls.push(body.conversationId);
    return { ok: true, status: 200, json: async () => ({ annotations: { archived: true } }) };
  };
  const applyRes = await archiveStaleConversations(
    { cids: allTargets, repoRoot: sb.repoRoot, dryRun: false },
    { ...sb.baseOpts, now: liveNow, conversations: liveConvs, lsAddress: '127.0.0.1:45454', csrfToken: 'tok-p1', fetchImpl }
  );
  assert.equal(applyRes.ok, true);
  assert.deepEqual(applyRes.archived, [cidStillStale]);
  assert.deepEqual(lsCalls, [cidStillStale]);
  assert.deepEqual(
    applyRes.skipped,
    [cidResumedMerged, cidResumedStale, cidUnsnapFreshMerged, cidUnsnapFreshStale].map((cid) => ({ cid, reason: 'recently_active' }))
  );
});

test('v2 contract 9 (P1-2): has_ignored_files guards gitignored data while allowing disposable caches & governance docs', async (t) => {
  const parsed = parsePorcelainIgnoredStatus([
    ' M tracked.mjs',
    '!! node_modules/',
    '!! docs-site/node_modules/',
    '!! .DS_Store',
    '!! nested/.DS_Store',
    '!! dist/',
    '!! .cache/',
    '!! __pycache__/',
    '!! pkg/__pycache__/',
    '!! AGENTS.md',
    '!! GEMINI.md',
    '!! ENV.md',
    '!! .agents/skills/',
    '!! .agents/rules/',
    '!! .env',
    '!! outputs/ckpt.bin',
    '!! .agents/locks.json',
    '!! "dir with spaces/data.parquet"',
  ].join('\n'));
  assert.equal(parsed.hasDirty, true);
  assert.deepEqual(parsed.dirtyPaths, ['tracked.mjs']);
  assert.deepEqual(parsed.protectedIgnoredPaths, [
    '.env',
    'outputs/ckpt.bin',
    '.agents/locks.json',
    'dir with spaces/data.parquet',
  ]);
  assert.deepEqual(parsed.sampleIgnoredPaths, ['.env', 'outputs/ckpt.bin', '.agents/locks.json']);

  const sb = createSandbox(t);
  const now = 1_761_400_000_000;
  const agedSec = Math.floor(DEFAULT_GIT_COMMIT_MS / 1000);

  fs.writeFileSync(
    path.join(sb.repoRoot, '.gitignore'),
    '.env\noutputs/\n*.bin\nnode_modules/\n.DS_Store\nAGENTS.md\n',
    'utf8'
  );
  runGitSync(sb.repoRoot, ['add', '.gitignore']);
  runGitSync(sb.repoRoot, ['commit', '-m', 'chore: add gitignore']);

  const wtProtected = path.join(sb.root, 'wt-ignored-data');
  runGitSync(sb.repoRoot, ['worktree', 'add', '-b', 'feat/ignored-data', wtProtected, 'main']);
  fs.utimesSync(path.join(wtProtected, '.git'), agedSec, agedSec);
  fs.mkdirSync(path.join(wtProtected, 'outputs'), { recursive: true });
  fs.writeFileSync(path.join(wtProtected, '.env'), 'TEST_SECRET=placeholder\n', 'utf8');
  fs.writeFileSync(path.join(wtProtected, 'outputs', 'ckpt.bin'), 'weights\n', 'utf8');
  fs.writeFileSync(path.join(wtProtected, 'a.bin'), 'a\n', 'utf8');
  fs.writeFileSync(path.join(wtProtected, 'b.bin'), 'b\n', 'utf8');

  const wtAllowed = path.join(sb.root, 'wt-allowed-ignored');
  runGitSync(sb.repoRoot, ['worktree', 'add', '-b', 'feat/allowed-ignored', wtAllowed, 'main']);
  fs.utimesSync(path.join(wtAllowed, '.git'), agedSec, agedSec);
  fs.mkdirSync(path.join(wtAllowed, 'node_modules', 'dep'), { recursive: true });
  fs.writeFileSync(path.join(wtAllowed, 'node_modules', 'dep', 'index.js'), 'export default 1;\n', 'utf8');
  fs.writeFileSync(path.join(wtAllowed, '.DS_Store'), 'finder\n', 'utf8');
  fs.writeFileSync(path.join(wtAllowed, 'AGENTS.md'), '# local rules\n', 'utf8');

  const tick = await runMaintenanceTick({ ...sb.baseOpts, force: true, now, conversations: [] });
  const orphanBranches = tick.orphanWorktrees.map((w) => w.branch);
  assert.equal(orphanBranches.includes('feat/ignored-data'), false, 'worktree with .env / outputs/ckpt.bin must not be offered');
  assert.equal(orphanBranches.includes('feat/allowed-ignored'), true, 'worktree with only node_modules/.DS_Store/AGENTS.md must be offered');

  const refused = await removeOrphanWorktree(
    { repoRoot: sb.repoRoot, worktreePath: wtProtected, branch: 'feat/ignored-data' },
    { ...sb.baseOpts, now }
  );
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'has_ignored_files');
  assert.ok(Array.isArray(refused.ignoredPaths) && refused.ignoredPaths.length > 0 && refused.ignoredPaths.length <= 3);
  assert.match(String(refused.detail || ''), /Worktree contains ignored files:/);
  assert.equal(fs.existsSync(path.join(wtProtected, 'outputs', 'ckpt.bin')), true);

  const allowedRm = await removeOrphanWorktree(
    { repoRoot: sb.repoRoot, worktreePath: wtAllowed, branch: 'feat/allowed-ignored' },
    { ...sb.baseOpts, now }
  );
  assert.equal(allowedRm.ok, true);
  assert.equal(allowedRm.branchKept, true);
  assert.equal(fs.existsSync(wtAllowed), false);
});

test('v2 contract 10 (P2-1): archiveStaleConversations requires explicit scope unless cli: true or repoRoot provided', async (t) => {
  const sb = createSandbox(t);
  const now = 1_761_500_000_000;
  const dayMs = 86_400_000;

  const repoB = path.join(sb.root, 'repo-scope-b');
  fs.mkdirSync(repoB, { recursive: true });
  runGitSync(repoB, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(repoB, 'README.md'), '# B\n', 'utf8');
  runGitSync(repoB, ['add', '.']);
  runGitSync(repoB, ['commit', '-m', 'init B']);

  const cidA = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee01';
  const cidB = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee02';
  const conversations = [
    { id: cidA, title: 'Stale A', repoRoot: sb.repoRoot, lastModifiedTime: new Date(now - 20 * dayMs).toISOString() },
    { id: cidB, title: 'Stale B', repoRoot: repoB, lastModifiedTime: new Date(now - 20 * dayMs).toISOString() },
  ];
  const opts = { ...sb.baseOpts, authorizedDirs: [sb.repoRoot, repoB], now, conversations };
  await runMaintenanceTick({ ...opts, force: true });

  const blindApply = await archiveStaleConversations({}, opts);
  assert.deepEqual(blindApply, {
    ok: false, reason: 'explicit_scope_required', dryRun: false, candidates: [], archived: [], skipped: [],
  });

  const blindDry = await archiveStaleConversations({ dryRun: true }, opts);
  assert.deepEqual(blindDry, {
    ok: false, reason: 'explicit_scope_required', dryRun: true, candidates: [], archived: [], skipped: [],
  });

  const repoScoped = await archiveStaleConversations({ repoRoot: sb.repoRoot, dryRun: true }, opts);
  assert.equal(repoScoped.ok, true);
  assert.deepEqual(repoScoped.candidates, [cidA]);
  assert.deepEqual(repoScoped.skipped, []);

  const cliFallback = await archiveStaleConversations({ dryRun: true }, { ...opts, cli: true });
  assert.equal(cliFallback.ok, true);
  assert.equal(cliFallback.legacyGlobalFallback, true);
  assert.deepEqual([...cliFallback.candidates].sort(), [cidA, cidB].sort());
});

test('v2 contract 11 (P2-2): recordMaintenanceArchiveReceipt enforces archived verification, cross-repo filter & mode clear', async (t) => {
  const sb = createSandbox(t);
  const now = 1_761_600_000_000;
  const dayMs = 86_400_000;

  const repoB = path.join(sb.root, 'repo-rcpt-b');
  fs.mkdirSync(repoB, { recursive: true });
  runGitSync(repoB, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(repoB, 'README.md'), '# B\n', 'utf8');
  runGitSync(repoB, ['add', '.']);
  runGitSync(repoB, ['commit', '-m', 'init B']);

  const cidAUnarch = 'ffffffff-ffff-4fff-8fff-ffffffffff01';
  const cidAArch = 'ffffffff-ffff-4fff-8fff-ffffffffff02';
  const cidBArch = 'ffffffff-ffff-4fff-8fff-ffffffffff03';
  const conversations = [
    { id: cidAUnarch, title: 'A unarchived', repoRoot: sb.repoRoot, lastModifiedTime: new Date(now - 20 * dayMs).toISOString() },
    { id: cidAArch, title: 'A archived', repoRoot: sb.repoRoot, lastModifiedTime: new Date(now - 21 * dayMs).toISOString() },
    { id: cidBArch, title: 'B archived', repoRoot: repoB, lastModifiedTime: new Date(now - 20 * dayMs).toISOString() },
  ];
  const opts = { ...sb.baseOpts, authorizedDirs: [sb.repoRoot, repoB], now, conversations };
  await runMaintenanceTick({ ...opts, force: true });

  // Only cidAArch & cidBArch are genuinely archived on disk
  fs.writeFileSync(path.join(sb.annotationsDir, `${cidAArch}.pbtxt`), 'archived: true\n', 'utf8');
  fs.writeFileSync(path.join(sb.annotationsDir, `${cidBArch}.pbtxt`), 'archived: true\n', 'utf8');

  const allRejected = await recordMaintenanceArchiveReceipt(
    { mode: 'archive', cids: [cidAUnarch, cidBArch], repoRoot: sb.repoRoot },
    opts
  );
  assert.equal(allRejected.ok, false);
  assert.deepEqual(allRejected.archived, []);
  assert.equal(allRejected.undoReceipt, null);
  assert.deepEqual(allRejected.skipped, [
    { cid: cidAUnarch, reason: 'not_archived' },
    { cid: cidBArch, reason: 'cross_repo' },
  ]);

  const partialOk = await recordMaintenanceArchiveReceipt(
    { mode: 'archive', cids: [cidAUnarch, cidAArch, cidBArch], repoRoot: sb.repoRoot },
    opts
  );
  assert.equal(partialOk.ok, true);
  assert.deepEqual(partialOk.archived, [cidAArch]);
  assert.deepEqual(partialOk.skipped, [
    { cid: cidAUnarch, reason: 'not_archived' },
    { cid: cidBArch, reason: 'cross_repo' },
  ]);
  assert.deepEqual(partialOk.undoReceipt?.archivedIds, [cidAArch]);

  const afterPartial = await getScopedMaintenanceDigestAsync({ repoRoot: sb.repoRoot }, opts);
  assert.equal(afterPartial.staleChats.some((c) => c.cid === cidAUnarch), true, 'unverified cid must remain in snapshot');
  assert.equal(afterPartial.staleChats.some((c) => c.cid === cidAArch), false, 'verified cid must be pruned from snapshot');

  const recB = await recordMaintenanceArchiveReceipt(
    { mode: 'archive', cids: [cidBArch], repoRoot: repoB },
    opts
  );
  assert.equal(recB.ok, true);

  const clearA = await recordMaintenanceArchiveReceipt({ mode: 'clear', repoRoot: sb.repoRoot }, opts);
  assert.equal(clearA.ok, true);
  assert.equal(clearA.clearedCount, 1);
  assert.equal(clearA.remainingReceipts, 1);
  assert.equal((await getScopedMaintenanceDigestAsync({ repoRoot: sb.repoRoot }, opts)).undoReceipt, null);
  assert.deepEqual((await getScopedMaintenanceDigestAsync({ repoRoot: repoB }, opts)).undoReceipt?.archivedIds, [cidBArch]);

  const clearNoop = await recordMaintenanceArchiveReceipt({ mode: 'clear' }, opts);
  assert.equal(clearNoop.ok, true);
  assert.equal(clearNoop.clearedCount, 0);
  assert.equal(clearNoop.remainingReceipts, 1);
  assert.deepEqual((await getScopedMaintenanceDigestAsync({ repoRoot: repoB }, opts)).undoReceipt?.archivedIds, [cidBArch]);

  const clearById = await recordMaintenanceArchiveReceipt({ mode: 'clear', receiptId: recB.undoReceipt.id }, opts);
  assert.equal(clearById.ok, true);
  assert.equal(clearById.clearedCount, 1);
  assert.equal(clearById.remainingReceipts, 0);
  assert.equal((await getScopedMaintenanceDigestAsync({ repoRoot: repoB }, opts)).undoReceipt, null);
});

test('v2 contract 12 (P2-3): freshly created <24h 0-commit worktree is skipped while >24h worktree is surfaced', async (t) => {
  const sb = createSandbox(t);
  const now = 1_761_700_000_000;
  const hourMs = 3600_000;

  const wtFresh = path.join(sb.root, 'wt-fresh-zero');
  runGitSync(sb.repoRoot, ['worktree', 'add', '-b', 'feat/fresh-zero', wtFresh, 'main']);
  const freshSec = Math.floor((now - 2 * hourMs) / 1000);
  fs.utimesSync(path.join(wtFresh, '.git'), freshSec, freshSec);

  const wtOld = path.join(sb.root, 'wt-old-zero');
  runGitSync(sb.repoRoot, ['worktree', 'add', '-b', 'feat/old-zero', wtOld, 'main']);
  const oldSec = Math.floor((now - 25 * hourMs) / 1000);
  fs.utimesSync(path.join(wtOld, '.git'), oldSec, oldSec);

  const tick = await runMaintenanceTick({ ...sb.baseOpts, force: true, now, conversations: [] });
  const branches = tick.orphanWorktrees.map((w) => w.branch);
  assert.equal(branches.includes('feat/fresh-zero'), false, 'fresh <24h 0-commit worktree must be skipped');
  assert.equal(branches.includes('feat/old-zero'), true, '>24h 0-commit worktree must be surfaced');
});
