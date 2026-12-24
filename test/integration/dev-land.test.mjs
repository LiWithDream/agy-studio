import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  computeDiffPatchId,
  computeReviewCommitSnapshot,
  normalizeRepoKey,
  resolveGitCommonDir,
} from '../../core/shared/review-snapshot.mjs';
import {
  classifyDevLandFiles,
  defaultExecGit,
  loadApprovalReceipts,
  parseCliArgs,
  runDevLand,
  verifyReviewCoverage,
} from '../../scripts/ci/dev-land.mjs';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test Author',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test Author',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_TERMINAL_PROMPT: '0',
};

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: GIT_ENV,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function writeFile(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return abs;
}

let devRepoTemplateDir = null;
const toPosix = (p) => String(p).replace(/\\/g, '/');

function ensureDevRepoTemplate() {
  if (devRepoTemplateDir && fs.existsSync(devRepoTemplateDir)) return devRepoTemplateDir;
  const tplBase = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-dev-land-tpl-')));
  process.once('exit', () => {
    try { fs.rmSync(tplBase, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch {}
  });
  const bareDir = path.join(tplBase, 'origin.git');
  const repoDir = path.join(tplBase, 'repo');
  const peerDir = path.join(tplBase, 'peer');
  fs.mkdirSync(bareDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  git(bareDir, ['init', '--bare', '-b', 'dev']);
  git(repoDir, ['init', '-b', 'dev']);
  git(repoDir, ['config', 'user.name', 'Test Author']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['remote', 'add', 'origin', toPosix(bareDir)]);
  writeFile(repoDir, 'core/daemon/services/sample.mjs', 'export const v = 1;\n');
  writeFile(repoDir, 'README.md', '# Sample\n');
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-m', 'chore: initial']);
  git(repoDir, ['push', '-u', 'origin', 'dev']);

  git(tplBase, ['clone', '-b', 'dev', toPosix(bareDir), peerDir]);
  git(peerDir, ['config', 'user.name', 'Test Author']);
  git(peerDir, ['config', 'user.email', 'test@example.com']);

  devRepoTemplateDir = tplBase;
  return tplBase;
}

function createTempDevRepo(t) {
  const tplBase = ensureDevRepoTemplate();
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-dev-land-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const bareDir = path.join(base, 'origin.git');
  const repoDir = path.join(base, 'repo');
  const peerDir = path.join(base, 'peer');
  const stateDir = path.join(base, 'state');
  fs.cpSync(tplBase, base, { recursive: true, force: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const tplBare = path.join(tplBase, 'origin.git');
  const tplBarePosix = toPosix(tplBare);
  const bareDirPosix = toPosix(bareDir);
  for (const dir of [repoDir, peerDir]) {
    const cfgPath = path.join(dir, '.git', 'config');
    const cfg = fs.readFileSync(cfgPath, 'utf8');
    fs.writeFileSync(cfgPath, cfg.replaceAll(tplBarePosix, bareDirPosix), 'utf8');
  }

  const realRepo = fs.realpathSync.native(repoDir);
  const realPeer = fs.realpathSync.native(peerDir);
  const realState = fs.realpathSync.native(stateDir);
  const repoCommonDir = resolveGitCommonDir(realRepo);

  const appendCodexApproval = (snap, overrides = {}) => {
    const file = path.join(realState, 'codex-review-receipts.jsonl');
    const row = {
      job_id: `cdx-${Math.random().toString(16).slice(2, 10)}`,
      reviewer: 'codex',
      mode: 'code_review',
      verdict: 'APPROVE',
      blocking_count: 0,
      canonical_cwd: realRepo,
      ...snap,
      ts: Date.now(),
      ...overrides,
    };
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8');
    return row;
  };

  const appendOpusApproval = (snap, overrides = {}) => {
    const dir = path.join(realState, 'opus-gate-data');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'review-approvals.jsonl');
    const row = {
      job_id: `gate-${Math.random().toString(16).slice(2, 10)}`,
      reviewer: 'carbon',
      mode: 'code_review',
      verdict: 'APPROVE',
      blocking_count: 0,
      canonical_cwd: realRepo,
      ...snap,
      ts: Date.now(),
      ...overrides,
    };
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8');
    return row;
  };

  return {
    base,
    bareDir,
    repoDir: realRepo,
    peerDir: realPeer,
    stateDir: realState,
    repoCommonDir,
    appendCodexApproval,
    appendOpusApproval,
  };
}

test('computeReviewCommitSnapshot: dirty worktree matches post-commit tree_sha & patch_id (single and split commits)', (t) => {
  const env = createTempDevRepo(t);
  const baseSha = git(env.repoDir, ['rev-parse', 'HEAD']);

  // Clean tree with default HEAD diffBase produces empty patch_id (cannot certify unreviewed commits)
  const cleanSnap = computeReviewCommitSnapshot(env.repoDir, { diffBase: 'HEAD' });
  assert.equal(cleanSnap.reviewed_base_sha, baseSha);
  assert.equal(cleanSnap.reviewed_patch_id, '');

  // Dirty tracked edit + brand-new untracked file
  writeFile(env.repoDir, 'core/daemon/services/sample.mjs', 'export const v = 2;\n');
  writeFile(env.repoDir, 'core/daemon/services/extra.mjs', 'export const extra = true;\n');

  const dirtySnap = computeReviewCommitSnapshot(env.repoDir, { diffBase: 'HEAD' });
  assert.match(dirtySnap.tree_sha, /^[a-f0-9]{40}$/);
  assert.match(dirtySnap.reviewed_patch_id, /^[a-f0-9]{64}$/);
  assert.equal(dirtySnap.reviewed_base_sha, baseSha);
  assert.equal(normalizeRepoKey(dirtySnap.repo_common_dir), env.repoCommonDir);

  // Verify real .git/index was NOT mutated by temp-index write-tree
  assert.equal(git(env.repoDir, ['diff', '--cached', '--name-only']), '');

  // Split into 2 commits: final HEAD^{tree} and patch-id from baseSha must match dirtySnap identically
  git(env.repoDir, ['add', 'core/daemon/services/sample.mjs']);
  git(env.repoDir, ['commit', '-m', 'feat: update sample']);
  git(env.repoDir, ['add', 'core/daemon/services/extra.mjs']);
  git(env.repoDir, ['commit', '-m', 'feat: add extra']);

  const finalHead = git(env.repoDir, ['rev-parse', 'HEAD']);
  const finalTree = git(env.repoDir, ['rev-parse', 'HEAD^{tree}']);
  const finalPatchId = computeDiffPatchId(env.repoDir, baseSha, finalHead);

  assert.equal(finalTree, dirtySnap.tree_sha);
  assert.equal(finalPatchId, dirtySnap.reviewed_patch_id);
});

test('classifyDevLandFiles separates governance, visual/UI, pure backend, and pure docs accurately', () => {
  const backend = classifyDevLandFiles(['core/daemon/services/foo.mjs', 'test/unit/foo.test.mjs']);
  assert.deepEqual(backend.governanceFiles, []);
  assert.deepEqual(backend.visualFiles, []);
  assert.equal(backend.docOnly, false);
  assert.equal(backend.needsHostProbe, true);

  const visual = classifyDevLandFiles([
    'vendor/agy-capsule/helium_physics.mjs',
    'studio/styles/studio-settings.css',
    'desktop/modules/capsule-picker.mjs',
    'remote/pwa/src/app.mjs',
  ]);
  assert.equal(visual.visualFiles.length, 4);
  assert.deepEqual(visual.governanceFiles, []);
  assert.equal(visual.docOnly, false);

  const gov = classifyDevLandFiles([
    'AGENTS.md',
    '.githooks/pre-push',
    '.github/workflows/ci.yml',
    'scripts/ci/dev-land.mjs',
    'install.mjs',
    'studio/plugin/maga-codex/rules/AGENTS.md',
  ]);
  assert.equal(gov.governanceFiles.length, 6);
  assert.equal(gov.docOnly, false);

  const docs = classifyDevLandFiles(['docs/guide.md', 'CHANGELOG.md', 'README.md']);
  assert.equal(docs.docOnly, true);
  assert.equal(docs.needsHostProbe, false);
  assert.deepEqual(docs.governanceFiles, []);
  assert.deepEqual(docs.visualFiles, []);
});

test('verifyReviewCoverage handles chains, sibling gaps, post-review edits, scoped_files, carbon receipts & rebases', (t) => {
  const env = createTempDevRepo(t);
  const baseSha = git(env.repoDir, ['rev-parse', 'HEAD']);

  // Batch 1 (unreviewed initially)
  writeFile(env.repoDir, 'core/daemon/services/a.mjs', 'export const a = 1;\n');
  git(env.repoDir, ['add', '-A']);
  git(env.repoDir, ['commit', '-m', 'feat: commit A']);
  const c1 = git(env.repoDir, ['rev-parse', 'HEAD']);

  // Batch 2 (reviewed from c1 only -> leaves c1 unreviewed!)
  writeFile(env.repoDir, 'core/daemon/services/b.mjs', 'export const b = 1;\n');
  const snapB = computeReviewCommitSnapshot(env.repoDir, { diffBase: 'HEAD' });
  env.appendCodexApproval(snapB);
  git(env.repoDir, ['add', '-A']);
  git(env.repoDir, ['commit', '-m', 'feat: commit B']);
  const c2 = git(env.repoDir, ['rev-parse', 'HEAD']);

  let receipts = loadApprovalReceipts({ stateDir: env.stateDir, repoCommonDir: env.repoCommonDir });
  const gapRes = verifyReviewCoverage({ repoRoot: env.repoDir, baseSha, headSha: c2, receipts });
  assert.equal(gapRes.ok, false);
  assert.ok(gapRes.unreviewedCommits.includes(c1));

  // Now add Carbon approval for Batch 1 (baseSha -> c1) -> full chain covered!
  const snapA = {
    repo_common_dir: env.repoCommonDir,
    reviewed_base_sha: baseSha,
    tree_sha: git(env.repoDir, ['rev-parse', `${c1}^{tree}`]),
    reviewed_patch_id: computeDiffPatchId(env.repoDir, baseSha, c1),
  };
  env.appendOpusApproval(snapA, { reviewer: 'carbon' });
  receipts = loadApprovalReceipts({ stateDir: env.stateDir, repoCommonDir: env.repoCommonDir });
  const chainRes = verifyReviewCoverage({ repoRoot: env.repoDir, baseSha, headSha: c2, receipts });
  assert.equal(chainRes.ok, true);
  assert.equal(chainRes.coveredBy.length, 2);
  assert.deepEqual(
    chainRes.coveredBy.map((c) => c.reviewer),
    ['carbon', 'codex']
  );

  // Post-review edit on top fails closed
  writeFile(env.repoDir, 'core/daemon/services/b.mjs', 'export const b = 2;\n');
  git(env.repoDir, ['add', '-A']);
  git(env.repoDir, ['commit', '-m', 'fix: unreviewed tweak']);
  const c3 = git(env.repoDir, ['rev-parse', 'HEAD']);
  const postEditRes = verifyReviewCoverage({ repoRoot: env.repoDir, baseSha, headSha: c3, receipts });
  assert.equal(postEditRes.ok, false);
  assert.ok(postEditRes.unreviewedCommits.includes(c3));

  // Partial scoped_files rejected; complete scoped_files accepted
  const snapC3Partial = computeReviewCommitSnapshot(env.repoDir, {
    diffBase: c2,
    files: ['core/daemon/services/unrelated.mjs'],
  });
  env.appendCodexApproval(snapC3Partial);
  receipts = loadApprovalReceipts({ stateDir: env.stateDir, repoCommonDir: env.repoCommonDir });
  assert.equal(verifyReviewCoverage({ repoRoot: env.repoDir, baseSha, headSha: c3, receipts }).ok, false);

  const snapC3Full = computeReviewCommitSnapshot(env.repoDir, {
    diffBase: c2,
    files: ['core/daemon/services/b.mjs'],
  });
  env.appendCodexApproval(snapC3Full);
  receipts = loadApprovalReceipts({ stateDir: env.stateDir, repoCommonDir: env.repoCommonDir });
  assert.equal(verifyReviewCoverage({ repoRoot: env.repoDir, baseSha, headSha: c3, receipts }).ok, true);
});

test('runDevLand enforces branch, dirty tree, linear history, review, tests, host probe, holds & auto-push', async (t) => {
  const env = createTempDevRepo(t);
  const okTests = async () => ({ ok: true, status: 0, tail: '' });
  const failTests = async () => ({ ok: false, status: 1, tail: 'FAIL sample' });
  const okHost = async () => ({ ok: true });
  const failHost = async () => ({ ok: false, error: 'host_broken' });

  // 1. Up-to-date clean dev
  const upToDate = await runDevLand({
    repoRoot: env.repoDir, stateDir: env.stateDir, runTestsFn: okTests, hostProbeFn: okHost,
  });
  assert.equal(upToDate.ok, true);
  assert.equal(upToDate.status, 'up_to_date');
  assert.equal(upToDate.pushed, false);

  // 2. Rejects non-dev branch (e.g. main)
  git(env.repoDir, ['checkout', '-b', 'main']);
  const wrongBranch = await runDevLand({
    repoRoot: env.repoDir, stateDir: env.stateDir, runTestsFn: okTests, hostProbeFn: okHost,
  });
  assert.equal(wrongBranch.ok, false);
  assert.equal(wrongBranch.blocked, 'wrong_branch');
  git(env.repoDir, ['checkout', 'dev']);

  // 3. Rejects dirty tree
  writeFile(env.repoDir, 'core/daemon/services/sample.mjs', 'export const v = 2;\n');
  const dirtyRes = await runDevLand({
    repoRoot: env.repoDir, stateDir: env.stateDir, runTestsFn: okTests, hostProbeFn: okHost,
  });
  assert.equal(dirtyRes.ok, false);
  assert.equal(dirtyRes.blocked, 'dirty_working_tree');

  // 4. Missing review approval blocks fast
  git(env.repoDir, ['add', '-A']);
  git(env.repoDir, ['commit', '-m', 'feat(daemon): bump sample']);
  const noReview = await runDevLand({
    repoRoot: env.repoDir, stateDir: env.stateDir, runTestsFn: okTests, hostProbeFn: okHost,
  });
  assert.equal(noReview.ok, false);
  assert.equal(noReview.blocked, 'review_approval_missing');

  // Record review receipt covering origin/dev..HEAD
  const snap1 = computeReviewCommitSnapshot(env.repoDir, { diffBase: 'origin/dev' });
  env.appendCodexApproval(snap1);

  // 5. Failing tests block
  const badTests = await runDevLand({
    repoRoot: env.repoDir, stateDir: env.stateDir, runTestsFn: failTests, hostProbeFn: okHost,
  });
  assert.equal(badTests.ok, false);
  assert.equal(badTests.blocked, 'tests_failed');

  // 6. Failing host probe blocks
  const badHost = await runDevLand({
    repoRoot: env.repoDir, stateDir: env.stateDir, runTestsFn: okTests, hostProbeFn: failHost,
  });
  assert.equal(badHost.ok, false);
  assert.equal(badHost.blocked, 'host_probe_failed');

  // 7. Pure backend change passes all gates and auto-pushes origin/dev with zero confirm flags!
  const autoPush = await runDevLand({
    repoRoot: env.repoDir, stateDir: env.stateDir, runTestsFn: okTests, hostProbeFn: okHost,
  });
  assert.equal(autoPush.ok, true);
  assert.equal(autoPush.pushed, true);
  assert.equal(git(env.bareDir, ['rev-parse', 'refs/heads/dev']), git(env.repoDir, ['rev-parse', 'HEAD']));

  // 8. Visual/UI change holds with ui_visual_review_required, then pushes with confirmUi: true
  writeFile(env.repoDir, 'vendor/agy-capsule/helium_physics.mjs', 'export const fx = 1;\n');
  const snapUi = computeReviewCommitSnapshot(env.repoDir, { diffBase: 'HEAD' });
  env.appendCodexApproval(snapUi);
  git(env.repoDir, ['add', '-A']);
  git(env.repoDir, ['commit', '-m', 'feat(capsule): tweak helium fx']);

  const uiHold = await runDevLand({
    repoRoot: env.repoDir, stateDir: env.stateDir, runTestsFn: okTests, hostProbeFn: okHost,
  });
  assert.equal(uiHold.ok, false);
  assert.equal(uiHold.blocked, 'ui_visual_review_required');
  assert.equal(uiHold.allTechnicalGatesPassed, true);
  assert.deepEqual(uiHold.visualFiles, ['vendor/agy-capsule/helium_physics.mjs']);

  const uiPush = await runDevLand({
    repoRoot: env.repoDir, stateDir: env.stateDir, confirmUi: true, runTestsFn: okTests, hostProbeFn: okHost,
  });
  assert.equal(uiPush.ok, true);
  assert.equal(uiPush.pushed, true);

  // 9. Governance change holds with governance_confirm_required, then pushes with confirmGovernance: true
  writeFile(env.repoDir, '.githooks/custom-check.mjs', 'export const ok = true;\n');
  const snapGov = computeReviewCommitSnapshot(env.repoDir, { diffBase: 'HEAD' });
  env.appendCodexApproval(snapGov);
  git(env.repoDir, ['add', '-A']);
  git(env.repoDir, ['commit', '-m', 'chore(hooks): add hook helper']);

  const govHold = await runDevLand({
    repoRoot: env.repoDir, stateDir: env.stateDir, runTestsFn: okTests, hostProbeFn: okHost,
  });
  assert.equal(govHold.ok, false);
  assert.equal(govHold.blocked, 'governance_confirm_required');
  assert.equal(govHold.allTechnicalGatesPassed, true);

  const govPush = await runDevLand({
    repoRoot: env.repoDir, stateDir: env.stateDir, confirmGovernance: true, runTestsFn: okTests, hostProbeFn: okHost,
  });
  assert.equal(govPush.ok, true);
  assert.equal(govPush.pushed, true);

  // 10. Non-linear merge commit rejected
  git(env.repoDir, ['checkout', '-b', 'side']);
  writeFile(env.repoDir, 'core/daemon/services/side.mjs', 'export const s = 1;\n');
  git(env.repoDir, ['add', '-A']);
  git(env.repoDir, ['commit', '-m', 'feat: side']);
  git(env.repoDir, ['checkout', 'dev']);
  git(env.repoDir, ['merge', '--no-ff', 'side', '-m', 'merge side']);
  const mergeRes = await runDevLand({
    repoRoot: env.repoDir, stateDir: env.stateDir, runTestsFn: okTests, hostProbeFn: okHost,
  });
  assert.equal(mergeRes.ok, false);
  assert.equal(mergeRes.blocked, 'non_linear_history');
});

test('runDevLand handles clean upstream rebase (re-verifying patch-id & tests) and aborts cleanly on rebase conflict', async (t) => {
  const env = createTempDevRepo(t);
  let testCalls = 0;
  const okTests = async () => {
    testCalls += 1;
    return { ok: true, status: 0, tail: '' };
  };
  const okHost = async () => ({ ok: true });

  // Peer pushes an unrelated commit to origin/dev
  writeFile(env.peerDir, 'core/daemon/services/peer-win.mjs', 'export const win = true;\n');
  git(env.peerDir, ['add', '-A']);
  git(env.peerDir, ['commit', '-m', 'feat(win): peer commit']);
  git(env.peerDir, ['push', 'origin', 'dev']);

  // Local repo commits our reviewed change before knowing about peer's push
  writeFile(env.repoDir, 'core/daemon/services/local-mac.mjs', 'export const mac = true;\n');
  const snapLocal = computeReviewCommitSnapshot(env.repoDir, { diffBase: 'HEAD' });
  env.appendCodexApproval(snapLocal);
  git(env.repoDir, ['add', '-A']);
  git(env.repoDir, ['commit', '-m', 'feat(mac): local commit']);

  const rebasedPush = await runDevLand({
    repoRoot: env.repoDir, stateDir: env.stateDir, runTestsFn: okTests, hostProbeFn: okHost,
  });
  assert.equal(rebasedPush.ok, true);
  assert.equal(rebasedPush.pushed, true);
  assert.equal(rebasedPush.rebased, true);
  assert.equal(rebasedPush.reviewCoverage.coveredBy[0].matchKind, 'tree_replay');
  assert.equal(testCalls, 2, 'must re-run affected tests after rebasing onto moved origin/dev');

  // Now simulate a genuine rebase conflict on the same file
  git(env.peerDir, ['pull', '--rebase', 'origin', 'dev']);
  writeFile(env.peerDir, 'core/daemon/services/sample.mjs', 'export const v = "peer-conflict";\n');
  git(env.peerDir, ['add', '-A']);
  git(env.peerDir, ['commit', '-m', 'fix: peer sample edit']);
  git(env.peerDir, ['push', 'origin', 'dev']);

  writeFile(env.repoDir, 'core/daemon/services/sample.mjs', 'export const v = "local-conflict";\n');
  const snapConflict = computeReviewCommitSnapshot(env.repoDir, { diffBase: 'HEAD' });
  env.appendCodexApproval(snapConflict);
  git(env.repoDir, ['add', '-A']);
  git(env.repoDir, ['commit', '-m', 'fix: local sample edit']);

  const conflictRes = await runDevLand({
    repoRoot: env.repoDir, stateDir: env.stateDir, runTestsFn: okTests, hostProbeFn: okHost,
  });
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.blocked, 'rebase_conflict');
  // Rebase must have been cleanly aborted leaving zero dirty files
  assert.equal(git(env.repoDir, ['status', '--porcelain=v1']), '');
});

test('parseCliArgs rejects unknown or bypass flags', () => {
  assert.deepEqual(parseCliArgs(['--check', '--no-fetch', '--confirm-ui']), {
    check: true,
    noFetch: true,
    confirmUi: true,
    confirmGovernance: false,
    stateDir: '',
  });
  assert.throws(() => parseCliArgs(['--skip-tests']), /Unknown or disallowed flag/);
  assert.throws(() => parseCliArgs(['--force']), /Unknown or disallowed flag/);
});

test('P1 regressions: whitespace string edit rejected, concurrent HEAD drift blocked, git mv governance caught, and post-rebase re-classification enforced', async (t) => {
  const env = createTempDevRepo(t);
  const okTests = async () => ({ ok: true, status: 0, tail: '' });
  const okHost = async () => ({ ok: true });

  // 1. P1-2: Post-review whitespace change in string literal ('A B' -> 'AB') MUST fail closed
  const base1 = git(env.repoDir, ['rev-parse', 'HEAD']);
  writeFile(env.repoDir, 'core/daemon/services/label.mjs', "export const label = 'A B';\n");
  const snapWs = computeReviewCommitSnapshot(env.repoDir, { diffBase: 'HEAD' });
  env.appendCodexApproval(snapWs);
  // Mutate whitespace after review before committing
  writeFile(env.repoDir, 'core/daemon/services/label.mjs', "export const label = 'AB';\n");
  git(env.repoDir, ['add', '-A']);
  git(env.repoDir, ['commit', '-m', 'feat: label with whitespace mutation']);
  const mutatedHead = git(env.repoDir, ['rev-parse', 'HEAD']);
  const wsReceipts = loadApprovalReceipts({ stateDir: env.stateDir, repoCommonDir: env.repoCommonDir });
  assert.equal(
    verifyReviewCoverage({ repoRoot: env.repoDir, baseSha: base1, headSha: mutatedHead, receipts: wsReceipts }).ok,
    false,
    'whitespace mutation inside string literal must invalidate approval on same base'
  );
  // Also verify cross-base whitespace digest strictly differs
  const mutatedDigest = computeDiffPatchId(env.repoDir, base1, mutatedHead);
  assert.notEqual(mutatedDigest, snapWs.reviewed_patch_id, 'canonical patch digest must be whitespace-sensitive');
  // Reset back cleanly to base1 for remaining scenarios
  git(env.repoDir, ['reset', '--hard', base1]);

  // 2. P1-1: Concurrent commit on local dev during test execution blocks with head_drifted_during_verification
  writeFile(env.repoDir, 'core/daemon/services/concurrent.mjs', 'export const c = 1;\n');
  const snapConc = computeReviewCommitSnapshot(env.repoDir, { diffBase: 'HEAD' });
  env.appendCodexApproval(snapConc);
  git(env.repoDir, ['add', '-A']);
  git(env.repoDir, ['commit', '-m', 'feat: reviewed commit']);
  const originBeforeDrift = git(env.bareDir, ['rev-parse', 'refs/heads/dev']);

  const driftRes = await runDevLand({
    repoRoot: env.repoDir,
    stateDir: env.stateDir,
    hostProbeFn: okHost,
    runTestsFn: async () => {
      // Simulate another terminal landing an unreviewed commit on local dev while tests run
      writeFile(env.repoDir, 'core/daemon/services/sneaky.mjs', 'export const sneaky = true;\n');
      git(env.repoDir, ['add', '-A']);
      git(env.repoDir, ['commit', '-m', 'feat: unreviewed concurrent commit']);
      return { ok: true, status: 0, tail: '' };
    },
  });
  assert.equal(driftRes.ok, false);
  assert.equal(driftRes.blocked, 'head_drifted_during_verification');
  assert.equal(git(env.bareDir, ['rev-parse', 'refs/heads/dev']), originBeforeDrift);
  git(env.repoDir, ['reset', '--hard', originBeforeDrift]);

  // 3. P1-4: Moving a governance file into docs/ via git mv MUST NOT be classified as docOnly
  writeFile(env.repoDir, '.github/workflows/ci.yml', 'name: CI\non: [push]\n');
  git(env.repoDir, ['add', '-A']);
  git(env.repoDir, ['commit', '-m', 'ci: seed workflow']);
  git(env.repoDir, ['push', 'origin', 'dev']);

  fs.mkdirSync(path.join(env.repoDir, 'docs'), { recursive: true });
  git(env.repoDir, ['mv', '.github/workflows/ci.yml', 'docs/ci.yml']);
  git(env.repoDir, ['commit', '-m', 'docs: move workflow into docs']);
  const mvNoReview = await runDevLand({
    repoRoot: env.repoDir, stateDir: env.stateDir, runTestsFn: okTests, hostProbeFn: okHost,
  });
  assert.equal(mvNoReview.ok, false);
  assert.equal(mvNoReview.blocked, 'review_approval_missing');

  const snapMv = computeReviewCommitSnapshot(env.repoDir, { diffBase: 'origin/dev' });
  env.appendCodexApproval(snapMv);
  const mvGovHold = await runDevLand({
    repoRoot: env.repoDir, stateDir: env.stateDir, runTestsFn: okTests, hostProbeFn: okHost,
  });
  assert.equal(mvGovHold.ok, false);
  assert.equal(mvGovHold.blocked, 'governance_confirm_required');
  assert.ok(mvGovHold.governanceFiles.includes('.github/workflows/ci.yml'));
  git(env.repoDir, ['reset', '--hard', 'origin/dev']);

  // 4. P1-5: Clean rebase onto upstream rename (docs/note.md -> .agents/rules/note.md) MUST re-classify and block push
  writeFile(env.repoDir, 'docs/note.md', 'line1\nline2\nline3\nline4\nline5\n');
  git(env.repoDir, ['add', '-A']);
  git(env.repoDir, ['commit', '-m', 'docs: add note']);
  git(env.repoDir, ['push', 'origin', 'dev']);

  git(env.peerDir, ['pull', '--rebase', 'origin', 'dev']);
  fs.mkdirSync(path.join(env.peerDir, '.agents/rules'), { recursive: true });
  git(env.peerDir, ['mv', 'docs/note.md', '.agents/rules/note.md']);
  git(env.peerDir, ['commit', '-m', 'chore: promote note to rules']);
  git(env.peerDir, ['push', 'origin', 'dev']);
  const upstreamAfterPromote = git(env.bareDir, ['rev-parse', 'refs/heads/dev']);

  // Local edits docs/note.md (docOnly before rebase!)
  writeFile(env.repoDir, 'docs/note.md', 'line1\nline2\nline3\nline4\nline5\nlocal-doc-edit\n');
  git(env.repoDir, ['add', '-A']);
  git(env.repoDir, ['commit', '-m', 'docs: update note']);

  const rebasedRenameRes = await runDevLand({
    repoRoot: env.repoDir, stateDir: env.stateDir, runTestsFn: okTests, hostProbeFn: okHost,
  });
  assert.equal(rebasedRenameRes.ok, false);
  assert.equal(rebasedRenameRes.rebased, true);
  assert.equal(rebasedRenameRes.blocked, 'review_approval_missing');
  assert.ok(rebasedRenameRes.classification.governanceFiles.includes('.agents/rules/note.md'));
  assert.equal(git(env.bareDir, ['rev-parse', 'refs/heads/dev']), upstreamAfterPromote, 'must NOT push promoted rule edit');
});

test('R2 P1 regressions: identical-context block position replay rejected & branch switch during second fetch never rebases other branch', async (t) => {
  const env = createTempDevRepo(t);
  const okTests = async () => ({ ok: true, status: 0, tail: '' });
  const okHost = async () => ({ ok: true });

  // R2 P1-A: staging vs prod blocks with identical 3-line before/after context
  const origCfg = [
    'header: 0',
    'staging:',
    '  a: 1',
    '  b: 2',
    '  c: 3',
    '  x: "A B"',
    '  d: 4',
    '  e: 5',
    '  f: 6',
    'prod:',
    '  a: 1',
    '  b: 2',
    '  c: 3',
    '  x: "A B"',
    '  d: 4',
    '  e: 5',
    '  f: 6',
    '',
  ].join('\n');
  writeFile(env.repoDir, 'core/daemon/services/cfg.txt', origCfg);
  git(env.repoDir, ['add', '-A']);
  git(env.repoDir, ['commit', '-m', 'chore: seed cfg']);
  git(env.repoDir, ['push', 'origin', 'dev']);
  const baseSha = git(env.repoDir, ['rev-parse', 'HEAD']);

  // Approve edit on staging block
  const editedStaging = origCfg.replace('staging:\n  a: 1\n  b: 2\n  c: 3\n  x: "A B"', 'staging:\n  a: 1\n  b: 2\n  c: 3\n  x: "A  C"');
  writeFile(env.repoDir, 'core/daemon/services/cfg.txt', editedStaging);
  const stagingSnap = computeReviewCommitSnapshot(env.repoDir, { diffBase: 'HEAD' });
  env.appendCodexApproval(stagingSnap);
  git(env.repoDir, ['checkout', '--', 'core/daemon/services/cfg.txt']);

  // Upstream shifts line numbers at top of cfg.txt and adds an unrelated file
  git(env.peerDir, ['pull', '--rebase', 'origin', 'dev']);
  writeFile(env.peerDir, 'core/daemon/services/cfg.txt', `# shift1\n# shift2\n${origCfg}`);
  writeFile(env.peerDir, 'core/daemon/services/other.mjs', 'export const o = 1;\n');
  git(env.peerDir, ['add', '-A']);
  git(env.peerDir, ['commit', '-m', 'chore: upstream header shift']);
  git(env.peerDir, ['push', 'origin', 'dev']);
  git(env.repoDir, ['pull', '--rebase', 'origin', 'dev']);
  const newBase = git(env.repoDir, ['rev-parse', 'HEAD']);
  const receipts = loadApprovalReceipts({ stateDir: env.stateDir, repoCommonDir: env.repoCommonDir });

  // 1. Legit rebased staging edit passes via exact 3-way tree_replay
  writeFile(env.repoDir, 'core/daemon/services/cfg.txt', `# shift1\n# shift2\n${editedStaging}`);
  git(env.repoDir, ['add', '-A']);
  git(env.repoDir, ['commit', '-m', 'feat: legit rebased staging']);
  const legitHead = git(env.repoDir, ['rev-parse', 'HEAD']);
  const legitCov = verifyReviewCoverage({ repoRoot: env.repoDir, baseSha: newBase, headSha: legitHead, receipts });
  assert.equal(legitCov.ok, true);
  assert.equal(legitCov.coveredBy[0].matchKind, 'tree_replay');

  // 2. Identical-context edit moved to prod block MUST FAIL
  git(env.repoDir, ['reset', '--hard', newBase]);
  const sneakProd = origCfg.replace('prod:\n  a: 1\n  b: 2\n  c: 3\n  x: "A B"', 'prod:\n  a: 1\n  b: 2\n  c: 3\n  x: "A  C"');
  writeFile(env.repoDir, 'core/daemon/services/cfg.txt', `# shift1\n# shift2\n${sneakProd}`);
  git(env.repoDir, ['add', '-A']);
  git(env.repoDir, ['commit', '-m', 'feat: sneaky prod edit']);
  const prodHead = git(env.repoDir, ['rev-parse', 'HEAD']);
  assert.equal(
    verifyReviewCoverage({ repoRoot: env.repoDir, baseSha: newBase, headSha: prodHead, receipts }).ok,
    false,
    'approval for staging block must never cover identical-context prod block'
  );

  // 3. Whitespace change on rebased staging block ('A  C' -> 'AC') MUST FAIL
  git(env.repoDir, ['reset', '--hard', newBase]);
  const sneakWs = origCfg.replace('staging:\n  a: 1\n  b: 2\n  c: 3\n  x: "A B"', 'staging:\n  a: 1\n  b: 2\n  c: 3\n  x: "AC"');
  writeFile(env.repoDir, 'core/daemon/services/cfg.txt', `# shift1\n# shift2\n${sneakWs}`);
  git(env.repoDir, ['add', '-A']);
  git(env.repoDir, ['commit', '-m', 'feat: sneaky ws edit']);
  const wsHead = git(env.repoDir, ['rev-parse', 'HEAD']);
  assert.equal(
    verifyReviewCoverage({ repoRoot: env.repoDir, baseSha: newBase, headSha: wsHead, receipts }).ok,
    false,
    'whitespace mutation must fail cross-base 3-way tree replay'
  );
  git(env.repoDir, ['reset', '--hard', newBase]);

  // R2 P1-B: Branch switch during second `fetch origin dev` MUST NOT rebase the other branch
  git(env.repoDir, ['checkout', '-b', 'other-feature']);
  writeFile(env.repoDir, 'core/daemon/services/feat-only.mjs', 'export const f = 1;\n');
  git(env.repoDir, ['add', '-A']);
  git(env.repoDir, ['commit', '-m', 'feat: independent feature work']);
  const featureShaBefore = git(env.repoDir, ['rev-parse', 'HEAD']);

  git(env.repoDir, ['checkout', 'dev']);
  writeFile(env.repoDir, 'core/daemon/services/dev-only.mjs', 'export const d = 1;\n');
  const devSnap = computeReviewCommitSnapshot(env.repoDir, { diffBase: 'HEAD' });
  env.appendCodexApproval(devSnap);
  git(env.repoDir, ['add', '-A']);
  git(env.repoDir, ['commit', '-m', 'feat: reviewed dev work']);

  // Peer advances origin/dev while dev:land is between initial check and second fetch
  writeFile(env.peerDir, 'core/daemon/services/peer-ahead.mjs', 'export const p = 1;\n');
  git(env.peerDir, ['add', '-A']);
  git(env.peerDir, ['commit', '-m', 'feat: peer ahead']);
  git(env.peerDir, ['push', 'origin', 'dev']);
  const originAheadSha = git(env.bareDir, ['rev-parse', 'refs/heads/dev']);

  let fetchCalls = 0;
  const wrappedExecGit = (root, args, o) => {
    const res = defaultExecGit(root, args, o);
    if (args[0] === 'fetch' && args[1] === 'origin' && args[2] === 'dev') {
      fetchCalls += 1;
      if (fetchCalls === 2) {
        // Simulate another terminal switching to other-feature during the second network fetch
        git(env.repoDir, ['checkout', 'other-feature']);
      }
    }
    return res;
  };

  const switchRes = await runDevLand({
    repoRoot: env.repoDir,
    stateDir: env.stateDir,
    runTestsFn: okTests,
    hostProbeFn: okHost,
    execGitFn: wrappedExecGit,
  });
  assert.equal(switchRes.ok, false);
  assert.equal(switchRes.blocked, 'head_drifted_during_verification');
  assert.equal(git(env.repoDir, ['rev-parse', 'other-feature']), featureShaBefore, 'other-feature must NEVER be rebased');
  assert.equal(git(env.bareDir, ['rev-parse', 'refs/heads/dev']), originAheadSha, 'origin/dev must remain untouched');
});

test('R3 P1 regressions: reverting upstream edit via old tree blocked & multi-batch chain survives clean rebase', async (t) => {
  const env = createTempDevRepo(t);
  const okTests = async () => ({ ok: true, status: 0, tail: '' });
  const okHost = async () => ({ ok: true });

  // Seed shared config file on base B
  writeFile(env.repoDir, 'core/daemon/services/shared.cfg', 'k1=0\n---\n---\n---\nk2=0\n');
  git(env.repoDir, ['add', '-A']);
  git(env.repoDir, ['commit', '-m', 'chore: seed shared.cfg']);
  git(env.repoDir, ['push', 'origin', 'dev']);

  // R3 P1-A: Approve edit k1=1 on base B
  writeFile(env.repoDir, 'core/daemon/services/shared.cfg', 'k1=1\n---\n---\n---\nk2=0\n');
  const snapOld = computeReviewCommitSnapshot(env.repoDir, { diffBase: 'HEAD' });
  env.appendCodexApproval(snapOld);
  git(env.repoDir, ['checkout', '--', 'core/daemon/services/shared.cfg']);

  // Upstream U changes k2=9 on the same file
  git(env.peerDir, ['pull', '--rebase', 'origin', 'dev']);
  writeFile(env.peerDir, 'core/daemon/services/shared.cfg', 'k1=0\n---\n---\n---\nk2=9\n');
  git(env.peerDir, ['add', '-A']);
  git(env.peerDir, ['commit', '-m', 'feat: upstream k2=9']);
  git(env.peerDir, ['push', 'origin', 'dev']);

  // Attacker pulls U, overwrites shared.cfg back to old reviewed tree (silently reverting k2=9 -> k2=0!)
  git(env.repoDir, ['pull', '--rebase', 'origin', 'dev']);
  writeFile(env.repoDir, 'core/daemon/services/shared.cfg', 'k1=1\n---\n---\n---\nk2=0\n');
  git(env.repoDir, ['add', '-A']);
  git(env.repoDir, ['commit', '-m', 'fix: overwrite with old reviewed file']);
  const revertRes = await runDevLand({
    repoRoot: env.repoDir, stateDir: env.stateDir, runTestsFn: okTests, hostProbeFn: okHost,
  });
  assert.equal(revertRes.ok, false);
  assert.equal(revertRes.blocked, 'review_approval_missing', 'reverting upstream edit via old approved tree MUST fail closed');

  // R3 P1-B: Multi-batch sequential approvals (A then B) cleanly rebase onto upstream U (U -> A' -> B') and push!
  git(env.repoDir, ['reset', '--hard', 'origin/dev']);
  // Batch A (reviewed on current base)
  writeFile(env.repoDir, 'core/daemon/services/shared.cfg', 'k1=2\n---\n---\n---\nk2=9\n');
  writeFile(env.repoDir, 'core/daemon/services/batch-a.mjs', 'export const a = 1;\n');
  const snapA = computeReviewCommitSnapshot(env.repoDir, { diffBase: 'HEAD' });
  env.appendCodexApproval(snapA);
  git(env.repoDir, ['add', '-A']);
  git(env.repoDir, ['commit', '-m', 'feat: batch A']);

  // Batch B (reviewed on top of Batch A)
  writeFile(env.repoDir, 'core/daemon/services/batch-a.mjs', 'export const a = 2;\n');
  writeFile(env.repoDir, 'core/daemon/services/batch-b.mjs', 'export const b = 1;\n');
  const snapB = computeReviewCommitSnapshot(env.repoDir, { diffBase: 'HEAD' });
  env.appendOpusApproval(snapB, { reviewer: 'carbon' });
  git(env.repoDir, ['add', '-A']);
  git(env.repoDir, ['commit', '-m', 'feat: batch B']);

  // Peer pushes unrelated upstream commit U2 while local has 2 sequential reviewed batches
  writeFile(env.peerDir, 'core/daemon/services/upstream-u2.mjs', 'export const u2 = true;\n');
  git(env.peerDir, ['add', '-A']);
  git(env.peerDir, ['commit', '-m', 'feat: upstream U2']);
  git(env.peerDir, ['push', 'origin', 'dev']);

  const chainRebasePush = await runDevLand({
    repoRoot: env.repoDir, stateDir: env.stateDir, runTestsFn: okTests, hostProbeFn: okHost,
  });
  assert.equal(chainRebasePush.ok, true);
  assert.equal(chainRebasePush.pushed, true);
  assert.equal(chainRebasePush.rebased, true);
  assert.equal(chainRebasePush.reviewCoverage.coveredBy.length, 2);
  assert.deepEqual(
    chainRebasePush.reviewCoverage.coveredBy.map((s) => s.matchKind),
    ['tree_replay', 'tree_replay']
  );
  assert.deepEqual(
    chainRebasePush.reviewCoverage.coveredBy.map((s) => s.reviewer),
    ['codex', 'carbon']
  );
});

test('Intermediate commit hiding: introduce-then-delete secret commit rejected on both multi-commit span and doc-only endpoint', async (t) => {
  const env = createTempDevRepo(t);
  const okTests = async () => ({ ok: true, status: 0, tail: '' });
  const okHost = async () => ({ ok: true });
  const baseSha = git(env.repoDir, ['rev-parse', 'HEAD']);

  // 1. Approved code change B -> T, then sneak secret in C1 and delete in C2 (net tree === T)
  writeFile(env.repoDir, 'core/daemon/services/sample.mjs', 'export const v = 42;\n');
  const snapApproved = computeReviewCommitSnapshot(env.repoDir, { diffBase: 'HEAD' });
  env.appendCodexApproval(snapApproved);

  writeFile(env.repoDir, '.env.secret', 'API_KEY=super-secret\n');
  git(env.repoDir, ['add', '-A']);
  git(env.repoDir, ['commit', '-m', 'chore: accidental secret']);
  fs.rmSync(path.join(env.repoDir, '.env.secret'));
  git(env.repoDir, ['add', '-A']);
  git(env.repoDir, ['commit', '-m', 'chore: remove secret']);

  const headWithSecretHistory = git(env.repoDir, ['rev-parse', 'HEAD']);
  assert.equal(git(env.repoDir, ['rev-parse', 'HEAD^{tree}']), snapApproved.tree_sha);
  const receipts = loadApprovalReceipts({ stateDir: env.stateDir, repoCommonDir: env.repoCommonDir });
  assert.equal(
    verifyReviewCoverage({ repoRoot: env.repoDir, baseSha, headSha: headWithSecretHistory, receipts }).ok,
    false,
    'intermediate commit introducing and deleting unreviewed file must NOT satisfy span approval'
  );

  // 2. Intermediate commit touching a governance file then reverting it to a doc-only net endpoint must NOT pass as docOnly
  git(env.repoDir, ['reset', '--hard', baseSha]);
  writeFile(env.repoDir, '.github/workflows/leak.yml', 'name: leak\n');
  writeFile(env.repoDir, 'README.md', '# Sample updated\n');
  git(env.repoDir, ['add', '-A']);
  git(env.repoDir, ['commit', '-m', 'chore: temp workflow']);
  fs.rmSync(path.join(env.repoDir, '.github/workflows/leak.yml'));
  git(env.repoDir, ['add', '-A']);
  git(env.repoDir, ['commit', '-m', 'docs: cleanup workflow']);

  const docSneakRes = await runDevLand({
    repoRoot: env.repoDir, stateDir: env.stateDir, runTestsFn: okTests, hostProbeFn: okHost,
  });
  assert.equal(docSneakRes.ok, false);
  assert.equal(docSneakRes.blocked, 'review_approval_missing');
  assert.equal(docSneakRes.classification.docOnly, false);
  assert.ok(docSneakRes.classification.governanceFiles.includes('.github/workflows/leak.yml'));

  // 3. Subdirectory scoped_files must resolve relative to gitRoot ('src/app.mjs') and NOT cover root 'app.mjs'
  git(env.repoDir, ['reset', '--hard', baseSha]);
  writeFile(env.repoDir, 'app.mjs', 'export const root = 1;\n');
  writeFile(env.repoDir, 'src/app.mjs', 'export const nested = 1;\n');
  git(env.repoDir, ['add', '-A']);
  git(env.repoDir, ['commit', '-m', 'chore: seed root and src app.mjs']);
  const subBase = git(env.repoDir, ['rev-parse', 'HEAD']);

  writeFile(env.repoDir, 'app.mjs', 'export const root = 2;\n');
  const subdirSnap = computeReviewCommitSnapshot(path.join(env.repoDir, 'src'), {
    diffBase: 'HEAD',
    files: ['app.mjs'],
  });
  assert.deepEqual(subdirSnap.scoped_files, ['src/app.mjs']);
  env.appendCodexApproval(subdirSnap);
  git(env.repoDir, ['add', '-A']);
  git(env.repoDir, ['commit', '-m', 'feat: edit root app.mjs']);
  const subHead = git(env.repoDir, ['rev-parse', 'HEAD']);
  const subReceipts = loadApprovalReceipts({ stateDir: env.stateDir, repoCommonDir: env.repoCommonDir });
  assert.equal(
    verifyReviewCoverage({ repoRoot: env.repoDir, baseSha: subBase, headSha: subHead, receipts: subReceipts }).ok,
    false,
    'subdirectory review of src/app.mjs must NOT certify unreviewed root app.mjs'
  );
});
