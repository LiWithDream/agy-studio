import { deepEqual, equal, ok, notEqual, rejects, match, doesNotMatch } from 'node:assert/strict';
import { isWsWriteMethod } from '../../remote/gateway/ws-router.mjs';
import { READ_METHODS } from '../../remote/gateway/ws-rpc-specs.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path, { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { RECEIPT_SCHEMA_VERSION, analyzeShellCommand, execGitStrict, handleReceiptRpc, landWorktreeFromReceipt, parseTranscriptEvidence, redactCommandText, withAsyncFileLock } from '../../core/daemon/services/receipt-service.mjs';
import { resetInboxGitCache } from '../../core/daemon/services/inbox-git-scan.mjs';
import { invalidateWorktreeListCache, listRepoWorktreesAsync } from '../../core/daemon/worktrees.mjs';
import { resolveCommonGitDirAsync } from '../../core/shared/git-paths.mjs';
import { getTopbarVerifyLandStatus, handleVerifyLandRpc, invalidateVerifyLandCache, resetVerifyLandCache } from '../../core/daemon/services/verify-land-service.mjs';
import { getRemoteConversationReceipt } from '../../core/daemon/remote/studio-bridge.mjs';
import { OWN_HOST_IDS } from '../../desktop/core/dom.mjs';
import { createInitialViewerState, renderViewerDrawer } from '../../remote/pwa/src/viewer-drawer.mjs';
import { makeTempDir as fixtureDir } from '../helpers/tmp.mjs';
import { git as fixtureGit, seedGitRepo } from '../helpers/git.mjs';

const ensureDir = dir => fs.mkdirSync(dir, { recursive: true });
const writeJson = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
function expectFields(actual, expected) { for (const [key, value] of Object.entries(expected)) deepEqual(actual[key], value, key); }
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
function mkTmp(prefix = 'agy-receipts-') { return fixtureDir(prefix); }
const gitIdentity = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
const gitSync = (cwd, args) => fixtureGit(cwd, args, { env: gitIdentity });
function setupSandboxRepoWithWorktree(tmpRoot, { branch = 'feat/demo-receipt', withPreCommitMainGuard = false } = {}) {
  const repoDir = join(tmpRoot, 'demo-repo'), wtParent = join(tmpRoot, 'demo-repo-wt');
  const wtDir = join(wtParent, 'demo-receipt'); ensureDir(repoDir); ensureDir(wtParent);
  seedGitRepo(repoDir, { branch: 'main', files: { 'README.md': '# Demo Repo\n', 'app.mjs': 'export const v = 1;\n' }, initialCommit: 'chore: initial commit' });
  if (withPreCommitMainGuard) {
    const hooksDir = join(repoDir, '.githooks'); ensureDir(hooksDir);
    const hookFile = join(hooksDir, 'pre-commit');
    fs.writeFileSync(hookFile, ['#!/bin/sh', 'set -eu', 'git_dir=$(git rev-parse --git-dir)', 'if [ -f "$git_dir/MERGE_HEAD" ]; then exit 0; fi',
      'branch=$(git symbolic-ref --short HEAD 2>/dev/null || true)', 'case "$branch" in', '  main|master)',
      '    echo "[MAGA pre-commit] Direct commits on protected branch \'$branch\' are blocked." >&2', '    exit 1', '    ;;', 'esac', 'exit 0', ''].join('\n'), {
      mode: 0o755 });
    gitSync(repoDir, ['add', '.githooks']); gitSync(repoDir, ['commit', '-m', 'chore: add pre-commit main guard']);
    gitSync(repoDir, ['config', 'core.hooksPath', '.githooks']);
  }
  gitSync(repoDir, ['worktree', 'add', '-b', branch, wtDir, 'main']);
  return { repoDir: fs.realpathSync(repoDir), wtDir: fs.realpathSync(wtDir), branch };
}

function writeTranscript(brainDir, cid, entries) {
  const logsDir = join(brainDir, cid, '.system_generated', 'logs'); ensureDir(logsDir);
  const fp = join(logsDir, 'transcript_full.jsonl'); fs.writeFileSync(fp, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`);
  return fp;
}
const { buildEvidenceReceipt, formatReceiptMarkdown, sanitizeReceiptForRemote } = await import('../../core/daemon/services/receipt-service.mjs');
function makeTempWorkspace(prefix = 'agy-pw-') {
  const root = fixtureDir(prefix), stateDir = join(root, 'state'), pluginsDir = join(root, 'plugins');
  const pluginDataDir = join(root, 'plugin-data'), proposalsDir = join(stateDir, 'opus-gate-proposals');
  const brainDir = join(root, 'brain'), convDir = join(root, 'conversations'); ensureDir(stateDir); ensureDir(pluginsDir); ensureDir(pluginDataDir);
  ensureDir(proposalsDir); ensureDir(brainDir); ensureDir(convDir);
  return { root, stateDir, pluginsDir, pluginDataDir, proposalsDir, brainDir, convDir, studioPrefsFile: join(stateDir, 'studio-prefs.json'), quotaStateFile: join(
    stateDir, 'quota-state.json'), cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function initGitRepo(repoDir) {
  seedGitRepo(repoDir, {
    branch: 'main',
    files: {
      'app.mjs': 'export const val = 1;\n',
      'test/app.test.mjs': "import assert from 'node:assert/strict';\nimport test from 'node:test';\ntest('ok', () => { assert.strictEqual(1, 1); });\n",
    },
    initialCommit: 'init',
  });
}

test('analyzeShellCommand detects test runners, masked exit codes, worktree scoping & secret redaction', () => {
  const wt = '/tmp/work-wt/feat-a', a1 = analyzeShellCommand('npm run build:remote && npm test', { worktreePath: wt });
  expectFields(a1, { isTestCommand: true, maskedExitCode: false, scopedToWorktree: true });
  for (const maskedCmd of ['npm test || true', 'npm test || :', 'npm test | tail -n 20', 'pytest -q | tee out.log', 'npm test; echo done', 'go test ./... &']) {
    const res = analyzeShellCommand(maskedCmd, { worktreePath: wt }); equal(res.isTestCommand, true, maskedCmd);
    equal(res.maskedExitCode, true, `expected maskedExitCode for: ${maskedCmd}`);
  }
  const pipeSafe = analyzeShellCommand('set -o pipefail && npm test | tail -n 20', { worktreePath: wt });
  expectFields(pipeSafe, { isTestCommand: true, maskedExitCode: false });
  const otherWt = analyzeShellCommand('cd /tmp/work-wt/feat-other && npm test', { worktreePath: wt });
  expectFields(otherWt, { isTestCommand: true, scopedToWorktree: false });
  const fakeKey = 'sk-' + 'ant-1234567890abcdef123456';
  const redacted = redactCommandText(`API_KEY=supersecret123 curl -H "Authorization: Bearer tok_abcdef1234567890" https://user:pw123@git.example.com/a.git ${fakeKey}`);
  for (const [input, expected] of [['supersecret123', false], ['tok_abcdef1234567890', false], ['pw123', false], [fakeKey, false]]) equal(
    redacted.includes(input), expected);
  ok(redacted.includes('[REDACTED]'));
});

test('verificationState covers passed, failed, unverified_after_edit, no_tests, parallel batch & zero CoT leakage', async () => {
  const tmp = mkTmp();
  try {
    const { repoDir, wtDir } = setupSandboxRepoWithWorktree(tmp);
    const brainDir = join(tmp, 'brain'), stateDir = join(tmp, 'state'), cidPassed = '11111111-1111-4111-8111-111111111111';
    const cidFailed = '22222222-2222-4222-8222-222222222222', cidEdited = '33333333-3333-4333-8333-333333333333';
    const cidNoTest = '44444444-4444-4444-8444-444444444444', cidMasked = '55555555-5555-4555-8555-555555555555';
    const COT_SENTINEL = 'COT_PRIVATE_SENTINEL_99887766'; fs.writeFileSync(join(wtDir, 'app.mjs'), 'export const v = 2;\n'); gitSync(wtDir, ['add', 'app.mjs']);
    gitSync(wtDir, ['commit', '-m', 'feat: bump version']);
    writeTranscript(brainDir, cidPassed, [{ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: '2026-11-29T10:00:00Z',
      thinking: `${COT_SENTINEL} internal reasoning`, rawThinking: `${COT_SENTINEL} raw reasoning`, content: 'Editing app.mjs', tool_calls: [{ name: 'edit_file',
      args: { Path: join(wtDir, 'app.mjs') } }] }, { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE', created_at: '2026-11-29T10:00:01Z',
      content: 'Created At: 2026-11-29T10:00:01Z\nCompleted At: 2026-11-29T10:00:02Z\nEdited ok' }, { step_index: 3, type: 'CHECKPOINT', source: 'SYSTEM',
      status: 'DONE', created_at: '2026-11-29T10:01:00Z', content: `${COT_SENTINEL} checkpoint body must not leak` }, { step_index: 4, type: 'PLANNER_RESPONSE',
      source: 'MODEL', status: 'DONE', created_at: '2026-11-29T10:02:00Z', thinking: `${COT_SENTINEL} thinking before test`, tool_calls: [{ name: 'run_command',
      args: { CommandLine: 'npm test', Cwd: wtDir } }] }, { step_index: 5, type: 'GENERIC', source: 'MODEL', status: 'DONE', created_at: '2026-11-29T10:02:01Z',
      content: 'Created At: 2026-11-29T10:02:01Z\nCompleted At: 2026-11-29T10:02:05Z\nCommand exited with code 0.\n\nAll green' }]);
    const opusDataDir = join(stateDir, 'opus-gate-data'); ensureDir(opusDataDir);
    writeJson(join(opusDataDir, `${cidPassed}.json`), { lastAuditedLandingHash: 'abc123', lastAuditedStopFiles: 1, lastReviewerModel: 'claude-opus-5-5-high' });
    const mockMetrics = () => ({ hasData: true, stats: { turns: 4, calls: 7, compactions: 2 }, metrics: { totalIn: 12000, totalCache: 48000, totalOut: 3200,
      sessionCacheRate: 80, compactionCount: 2, childCount: 1, childCalls: 2, childIn: 1000, childCache: 2000, childOut: 500 } });
    const r1 = await buildEvidenceReceipt({ cid: cidPassed, repoRoot: repoDir, worktreePath: wtDir, parentCid: cidNoTest, raceGroupId: 'race-1' }, {
      allowUnregistered: true, brainDir, stateDir, parseConversationMetrics: mockMetrics, now: 1_764_410_000_000 });
    const r1Again = await buildEvidenceReceipt({ cid: cidPassed, repoRoot: repoDir, worktreePath: wtDir, parentCid: cidNoTest, raceGroupId: 'race-1' }, {
      allowUnregistered: true, brainDir, stateDir, parseConversationMetrics: mockMetrics, now: 1_764_410_050_000 });
    equal(r1.ok, true); equal(r1.schema, RECEIPT_SCHEMA_VERSION);
    expectFields(r1, { verificationState: 'passed', editedAfterLastTest: false, ahead: 1, dirtyCount: 0, compactionGen: 2 });
    equal(r1.reviewVerdict.status, 'audited'); equal(r1.cost.available, true); equal(r1.cost.self.totalTokens, 63200);
    expectFields(r1.cost.withDescendants, { childTotalTokens: 3500, combinedTotalTokens: 66700 }); equal(r1.fingerprint, r1Again.fingerprint);
    expectFields(r1.summary, { verificationState: 'passed', canLand: true }); equal(r1.parentCid, cidNoTest); equal(r1.raceGroupId, 'race-1');
    const md1 = formatReceiptMarkdown(r1, { lang: 'zh' }), remote1 = sanitizeReceiptForRemote(r1); equal(JSON.stringify(r1).includes(COT_SENTINEL), false);
    equal(md1.includes(COT_SENTINEL), false); equal(JSON.stringify(remote1).includes(COT_SENTINEL), false); ok(md1.includes('## 交付回执'));
    ok(md1.includes('npm test'));
    writeTranscript(brainDir, cidFailed, [{ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: '2026-11-29T10:05:00Z',
      thinking: `${COT_SENTINEL} everything passed`, content: 'All tests passed 100%!', tool_calls: [{ name: 'run_command', args: {
      CommandLine: 'node --test test/a.test.mjs', Cwd: wtDir } }, { name: 'run_command', args: { CommandLine: 'node --test test/b.test.mjs', Cwd: wtDir } }] }, {
      step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE', created_at: '2026-11-29T10:05:01Z', content: 'Command exited with code 1.\nFAIL' }, {
      step_index: 3, type: 'GENERIC', source: 'MODEL', status: 'DONE', created_at: '2026-11-29T10:05:02Z', content: 'Command exited with code 0.\nPASS' }]);
    const rFail = await buildEvidenceReceipt({ cid: cidFailed, repoRoot: repoDir, worktreePath: wtDir }, { allowUnregistered: true, brainDir, stateDir });
    equal(rFail.verificationState, 'failed'); equal(JSON.stringify(rFail).includes(COT_SENTINEL), false);
    writeTranscript(brainDir, cidEdited, [{ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: '2026-11-29T10:10:00Z',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test', Cwd: wtDir } }] }, { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE',
      created_at: '2026-11-29T10:10:02Z', content: 'Command exited with code 0.' }, { step_index: 3, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE',
      created_at: '2026-11-29T10:12:00Z', tool_calls: [{ name: 'edit_file', args: { Path: join(wtDir, 'app.mjs') } }] }, { step_index: 4, type: 'GENERIC',
      source: 'MODEL', status: 'DONE', created_at: '2026-11-29T10:12:01Z', content: 'Edited ok' }]);
    const rEdit = await buildEvidenceReceipt({ cid: cidEdited, repoRoot: repoDir, worktreePath: wtDir }, { allowUnregistered: true, brainDir, stateDir });
    expectFields(rEdit, { verificationState: 'unverified_after_edit', editedAfterLastTest: true }); ok(rEdit.verificationReasons.includes('transcript_edit'));
    equal(rEdit.commandStats.lastEditPath, 'app.mjs');
    writeTranscript(brainDir, cidNoTest, [{ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: '2026-11-29T10:15:00Z',
      content: 'All tests passed cleanly!', tool_calls: [{ name: 'run_command', args: { CommandLine: 'git status', Cwd: wtDir } }] }, { step_index: 2,
      type: 'GENERIC', source: 'MODEL', status: 'DONE', created_at: '2026-11-29T10:15:01Z', content: 'Command exited with code 0.' }]);
    const rNoTest = await buildEvidenceReceipt({ cid: cidNoTest, repoRoot: repoDir, worktreePath: wtDir }, { allowUnregistered: true, brainDir, stateDir });
    expectFields(rNoTest, { verificationState: 'no_tests', editedAfterLastTest: false });
    writeTranscript(brainDir, cidMasked, [{ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: '2026-11-29T10:20:00Z',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test || true', Cwd: wtDir } }] }, { step_index: 2, type: 'GENERIC', source: 'MODEL',
      status: 'DONE', created_at: '2026-11-29T10:20:03Z', content: 'Command exited with code 0.' }]);
    const rMasked = await buildEvidenceReceipt({ cid: cidMasked, repoRoot: repoDir, worktreePath: wtDir }, { allowUnregistered: true, brainDir, stateDir });
    notEqual(rMasked.verificationState, 'passed'); ok(rMasked.warnings.includes('masked_test_exit_code'));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('landWorktreeFromReceipt safely lands merge & squash, blocks dirty/conflict/CAS/hook, and never leaves residue', async () => {
  const tmp = mkTmp();
  try {
    const stateDir = join(tmp, 'state'), convWtDir = join(stateDir, 'conv-worktrees'); ensureDir(convWtDir);
    const sb1 = setupSandboxRepoWithWorktree(join(tmp, 's1'), { branch: 'feat/squash-ok' });
    fs.writeFileSync(join(sb1.wtDir, 'feature.mjs'), 'export const feat = 1;\n');
    const dirtyWtRes = await landWorktreeFromReceipt({ repoRoot: sb1.repoDir, worktreePath: sb1.wtDir, mode: 'squash' }, { allowUnregistered: true, stateDir,
      convWtDir });
    expectFields(dirtyWtRes, { ok: false, error: 'worktree_dirty' }); gitSync(sb1.wtDir, ['add', 'feature.mjs']);
    gitSync(sb1.wtDir, ['commit', '-m', 'feat: add feature']);
    const tipSha = gitSync(sb1.wtDir, ['rev-parse', 'HEAD']);
    const casRes = await landWorktreeFromReceipt({ repoRoot: sb1.repoDir, worktreePath: sb1.wtDir, mode: 'squash', expectedHeadSha: '0'.repeat(40) }, {
      allowUnregistered: true, stateDir, convWtDir });
    expectFields(casRes, { ok: false, error: 'head_sha_mismatch' }); fs.writeFileSync(join(sb1.repoDir, 'untracked.tmp'), 'dirty\n');
    const dirtyMainRes = await landWorktreeFromReceipt({ repoRoot: sb1.repoDir, worktreePath: sb1.wtDir, mode: 'squash', expectedHeadSha: tipSha }, {
      allowUnregistered: true, stateDir, convWtDir });
    expectFields(dirtyMainRes, { ok: false, error: 'main_worktree_dirty' }); fs.rmSync(join(sb1.repoDir, 'untracked.tmp'), { force: true });
    const foreignCid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', callerCid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    writeJson(join(convWtDir, `${foreignCid}.json`), { worktreePath: sb1.wtDir, branch: sb1.branch, repoRoot: sb1.repoDir, updatedAt: Date.now() });
    const foreignLandRes = await landWorktreeFromReceipt({ repoRoot: sb1.repoDir, worktreePath: sb1.wtDir, mode: 'squash', expectedHeadSha: tipSha,
      commitMessage: 'feat: squash feature into main', cid: callerCid, deleteBranch: true }, { allowUnregistered: true, stateDir, convWtDir });
    expectFields(foreignLandRes, { ok: true, mode: 'squash', worktreeRemoved: false, cleanupWarning: 'worktree_active_in_other_conversation' });
    equal(fs.existsSync(join(sb1.repoDir, 'feature.mjs')), true); equal(gitSync(sb1.repoDir, ['log', '-1', '--format=%s']), 'feat: squash feature into main');
    const sb2 = setupSandboxRepoWithWorktree(join(tmp, 's2'), { branch: 'feat/hook-guard', withPreCommitMainGuard: true });
    fs.writeFileSync(join(sb2.wtDir, 'guarded.mjs'), 'export const guarded = true;\n'); gitSync(sb2.wtDir, ['add', 'guarded.mjs']);
    gitSync(sb2.wtDir, ['commit', '-m', 'feat: add guarded file']);
    const prevMainSha2 = gitSync(sb2.repoDir, ['rev-parse', 'HEAD']);
    const hookReceipt = await buildEvidenceReceipt({ repoRoot: sb2.repoDir, worktreePath: sb2.wtDir }, { allowUnregistered: true, stateDir, convWtDir });
    expectFields(hookReceipt.landEligibility, { hasPreCommitMainGuard: true, recommendedMode: 'merge' });
    const { execGitStrict } = await import('../../core/daemon/services/receipt-service.mjs');
    const squashGitCalls = [];
    const blockedSq = await landWorktreeFromReceipt({ repoRoot: sb2.repoDir, worktreePath: sb2.wtDir, mode: 'squash' }, { allowUnregistered: true, stateDir,
      convWtDir, execGit: async (dir, args, o) => { squashGitCalls.push(args.join(' ')); return execGitStrict(dir, args, o); } });
    expectFields(blockedSq, { ok: false, error: 'git_commit_blocked_by_hook', recommendedMode: 'merge' });
    equal(squashGitCalls.some((c) => c.includes('merge --squash')), false); equal(gitSync(sb2.repoDir, ['rev-parse', 'HEAD']), prevMainSha2);
    equal(gitSync(sb2.repoDir, ['status', '--porcelain=v1']), ''); equal(fs.existsSync(join(sb2.repoDir, '.git', 'SQUASH_MSG')), false);
    const lockDir = join(stateDir, 'receipt-locks');
    if (fs.existsSync(lockDir)) {
      const leftover = fs.readdirSync(lockDir); equal(leftover.some((f) => f.endsWith('.lock.lock')), false); equal(leftover.length, 0);
    }
    const mergeOk = await landWorktreeFromReceipt({ repoRoot: sb2.repoDir, worktreePath: sb2.wtDir, mode: 'merge', deleteBranch: true }, { allowUnregistered: true,
      stateDir, convWtDir });
    expectFields(mergeOk, { ok: true, mode: 'merge', worktreeRemoved: true, branchDeleted: true }); equal(fs.existsSync(sb2.wtDir), false);
    equal(fs.existsSync(join(sb2.repoDir, 'guarded.mjs')), true); equal(gitSync(sb2.repoDir, ['rev-parse', 'HEAD^1']), prevMainSha2);
    const sb3 = setupSandboxRepoWithWorktree(join(tmp, 's3'), { branch: 'feat/conflict' });
    fs.writeFileSync(join(sb3.repoDir, 'app.mjs'), 'export const v = "main-edit";\n'); gitSync(sb3.repoDir, ['add', 'app.mjs']);
    gitSync(sb3.repoDir, ['commit', '-m', 'main edit']); fs.writeFileSync(join(sb3.wtDir, 'app.mjs'), 'export const v = "wt-edit";\n');
    gitSync(sb3.wtDir, ['add', 'app.mjs']); gitSync(sb3.wtDir, ['commit', '-m', 'wt edit']);
    const prevMainSha3 = gitSync(sb3.repoDir, ['rev-parse', 'HEAD']);
    const conflictRes = await landWorktreeFromReceipt({ repoRoot: sb3.repoDir, worktreePath: sb3.wtDir, mode: 'merge' }, { allowUnregistered: true, stateDir,
      convWtDir });
    expectFields(conflictRes, { ok: false, error: 'merge_conflict' }); ok(conflictRes.conflictFiles.includes('app.mjs'));
    equal(gitSync(sb3.repoDir, ['rev-parse', 'HEAD']), prevMainSha3); equal(gitSync(sb3.repoDir, ['status', '--porcelain=v1']), '');
    const mainSelfRes = await landWorktreeFromReceipt({ repoRoot: sb3.repoDir, worktreePath: sb3.repoDir, mode: 'merge' }, { allowUnregistered: true, stateDir,
      convWtDir });
    expectFields(mainSelfRes, { ok: false, error: 'cannot_land_main_worktree' });
    const sb4 = setupSandboxRepoWithWorktree(join(tmp, 's4'), { branch: 'feat/old-git' });
    fs.writeFileSync(join(sb4.wtDir, 'oldgit.mjs'), 'export const x = 1;\n'); gitSync(sb4.wtDir, ['add', 'oldgit.mjs']);
    gitSync(sb4.wtDir, ['commit', '-m', 'feat: old git branch']);
    const prevMain4 = gitSync(sb4.repoDir, ['rev-parse', 'HEAD']);
    const oldGitRes = await landWorktreeFromReceipt({ repoRoot: sb4.repoDir, worktreePath: sb4.wtDir, mode: 'merge' }, { allowUnregistered: true, stateDir,
      convWtDir, execGit: async (dir, args, o) => {
      if (args[0] === 'merge-tree') {
        return { ok: false, code: 129, stdout: '', stderr: 'error: unknown option `write-tree\'', timedOut: false };
      }
      return execGitStrict(dir, args, o);
    } });
    expectFields(oldGitRes, { ok: false, error: 'git_too_old' }); equal(gitSync(sb4.repoDir, ['rev-parse', 'HEAD']), prevMain4);
    const sb5 = setupSandboxRepoWithWorktree(join(tmp, 's5'), { branch: 'feat/hook-reformat' });
    const reformatHooksDir = join(sb5.repoDir, '.reformat-hooks'); ensureDir(reformatHooksDir);
    fs.writeFileSync(join(reformatHooksDir, 'pre-commit'), '#!/bin/sh\necho "// formatted by hook" >> app.mjs\ngit add app.mjs\nexit 0\n', { mode: 0o755 });
    gitSync(sb5.repoDir, ['add', '.reformat-hooks']); gitSync(sb5.repoDir, ['commit', '-m', 'chore: add reformat hook']);
    gitSync(sb5.repoDir, ['config', 'core.hooksPath', '.reformat-hooks']); fs.writeFileSync(join(sb5.wtDir, 'extra.mjs'), 'export const extra = 1;\n');
    gitSync(sb5.wtDir, ['add', 'extra.mjs']); gitSync(sb5.wtDir, ['commit', '-m', 'feat: extra']);
    const hookModRes = await landWorktreeFromReceipt({ repoRoot: sb5.repoDir, worktreePath: sb5.wtDir, mode: 'squash', deleteBranch: true }, {
      allowUnregistered: true, stateDir, convWtDir });
    expectFields(hookModRes, { ok: true, cleanupWarning: 'hook_modified_tree', branchDeleted: false });
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('transcript step mismatch degrades to unknown (never passed) and disk_mtime only warns outside test window', async () => {
  const tmp = mkTmp();
  try {
    const { repoDir, wtDir } = setupSandboxRepoWithWorktree(tmp, { branch: 'feat/edge-verify' });
    const brainDir = join(tmp, 'brain'), stateDir = join(tmp, 'state'), cidMismatch = '99999999-9999-4999-8999-999999999999';
    writeTranscript(brainDir, cidMismatch, [{ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: '2026-11-29T12:00:00Z',
      tool_calls: [{ name: 'read_file', args: { Path: join(wtDir, 'app.mjs') } }, { name: 'run_command', args: { CommandLine: 'npm test', Cwd: wtDir } }] }, {
      step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE', created_at: '2026-11-29T12:00:02Z', content: 'Command exited with code 0.' }]);
    const rMismatch = await buildEvidenceReceipt({ cid: cidMismatch, repoRoot: repoDir, worktreePath: wtDir }, { allowUnregistered: true, brainDir, stateDir });
    notEqual(rMismatch.verificationState, 'passed'); ok(rMismatch.warnings.includes('unpaired_test_step'));
    const cidMtime = 'abababab-abab-4aba-8aba-abababababab', dirtyPath = join(wtDir, 'app.mjs'); fs.writeFileSync(dirtyPath, 'export const v = 99;\n');
    const testStartIso = '2020-01-01T00:00:00Z', testEndIso = '2020-01-01T00:00:05Z';
    writeTranscript(brainDir, cidMtime, [{ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: testStartIso, tool_calls: [{
      name: 'run_command', args: { CommandLine: 'npm test', Cwd: wtDir } }] }, { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE',
      created_at: testStartIso, content: `Created At: ${testStartIso}\nCompleted At: ${testEndIso}\nCommand exited with code 0.` }]);
    const rMtime = await buildEvidenceReceipt({ cid: cidMtime, repoRoot: repoDir, worktreePath: wtDir }, { allowUnregistered: true, brainDir, stateDir });
    equal(rMtime.verificationState, 'passed'); ok(rMtime.warnings.includes('disk_mtime')); ok(rMtime.diskMtimeWarningFiles.includes('app.mjs'));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('Windows path parity & Remote read-only sanitization strip host absolute paths & secrets', async () => {
  const tmp = mkTmp();
  try {
    const brainDir = join(tmp, 'brain'), cid = '66666666-6666-4666-8666-666666666666';
    const winWt = 'C:\\Users\\Alice\\Dev\\MAGA-wt\\feat-win', winRepo = 'C:\\Users\\Alice\\Dev\\MAGA';
    writeTranscript(brainDir, cid, [{ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: '2026-11-29T11:00:00Z', tool_calls: [{
      name: 'run_command', args: { CommandLine: 'npm test', Cwd: winWt } }] }, { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE',
      created_at: '2026-11-29T11:00:05Z', content: 'Command exited with code 0.' }, { step_index: 3, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE',
      created_at: '2026-11-29T11:01:00Z', tool_calls: [{ name: 'edit_file', args: { Path: 'c:\\users\\alice\\dev\\maga-wt\\feat-win\\src\\index.mjs' } }] }, {
      step_index: 4, type: 'GENERIC', source: 'MODEL', status: 'DONE', created_at: '2026-11-29T11:01:01Z', content: 'Edited ok' }]);
    const tx = parseTranscriptEvidence(cid, { brainDir, worktreePath: winWt, repoRoot: winRepo, homeDir: 'C:\\Users\\Alice', platform: 'win32' });
    equal(tx.commands.length, 1); equal(tx.commands[0].scopedToWorktree, true); equal(tx.edits.length, 1); equal(tx.edits[0].path, 'src/index.mjs');
    const sanitized = sanitizeReceiptForRemote({ ok: true, schema: 1, fingerprint: 'abcdef0123456789', cid, repoRoot: 'D:\\SecretDrive\\MyRepo',
      worktreePath: 'D:\\SecretDrive\\MyRepo-wt\\feat-win', isLinkedWorktree: true, branch: 'feat/win', baseBranch: 'main', headSha: 'a'.repeat(40),
      headShortSha: 'aaaaaaa', ahead: 1, behind: 0, dirtyCount: 1, dirtyFiles: [{ path: '.env.production', status: 'M', added: 1, deleted: 0 }], diffStat: {
      scope: 'branch_only', filesChanged: 1, added: 1, deleted: 0, files: [{ path: 'certs/prod.key', added: 1, deleted: 0 }] }, commands: [], commandStats: {
      lastEditPath: '.env.production' }, verificationState: 'unverified_after_edit', editedAfterLastTest: true, cost: { available: false, self: {},
      withDescendants: {} }, reviewVerdict: { status: 'none' }, compactionGen: 0, landEligibility: { canLand: true, reasons: [], recommendedMode: 'merge' },
      generatedAt: Date.now(), thinking: 'MUST_NEVER_PASS_THROUGH' }, { homeDir: 'C:\\Users\\Alice' });
    expectFields(sanitized, { repoRoot: 'MyRepo', worktreePath: 'feat-win' }); equal(JSON.stringify(sanitized).includes('D:\\SecretDrive'), false);
    equal(JSON.stringify(sanitized).includes('MUST_NEVER_PASS_THROUGH'), false); equal(sanitized.dirtyFiles[0].sensitive, true);
    ok(sanitized.dirtyFiles[0].path.startsWith('[sensitive:')); equal(sanitized.commandStats.lastEditPath, '[sensitive]');
    equal(sanitized.landEligibility.desktopOnly, true);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('Remote boundary: convo.receipt is strictly read-only and ws-server blocks write/land merge RPCs', async () => {
  equal(READ_METHODS.has('convo.receipt'), true); equal(isWsWriteMethod('convo.receipt'), false); equal(READ_METHODS.has('git.receipt.land'), false);
  equal(isWsWriteMethod('git.receipt.land'), false);
  const tmp = mkTmp();
  try {
    const { repoDir, wtDir, branch } = setupSandboxRepoWithWorktree(tmp);
    const stateDir = join(tmp, 'state'), convWtDir = join(stateDir, 'conv-worktrees'), brainDir = join(tmp, 'brain');
    ensureDir(convWtDir);
    const cid = '77777777-7777-4777-8777-777777777777';
    writeJson(join(convWtDir, `${cid}.json`), { worktreePath: wtDir, repoRoot: repoDir, branch, updatedAt: Date.now() });
    const res = await getRemoteConversationReceipt({ cascadeId: cid, repoRoot: '/etc/passwd', worktreePath: '/etc' }, { authorizedDirs: [repoDir], convWtDir,
      brainDir, stateDir });
    equal(res.ok, true); equal(res.cid, cid); equal(res.branch, branch); equal(typeof res.markdown, 'string'); equal(res.repoRoot.includes('/etc'), false);
    equal(res.landEligibility.desktopOnly, true);
    await rejects(() => getRemoteConversationReceipt({ cascadeId: 'not-a-uuid' }, { authorizedDirs: [repoDir] }), (err) => err?.code === 'invalid_cascade_id');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('Remote Viewer Receipt Tab renders read-only receipt view & desktop drawer host IDs are retired', async () => {
  equal(OWN_HOST_IDS.has('agy-receipt-drawer'), false); equal(OWN_HOST_IDS.has('agy-decision-inbox'), false);
  const dom = new JSDOM('<!doctype html><html data-ag-ux-lang="zh"><body></body></html>', { url: 'http://localhost/' });
  const prevWin = globalThis.window, prevDoc = globalThis.document, prevCE = globalThis.CustomEvent; globalThis.window = dom.window;
  globalThis.document = dom.window.document; globalThis.CustomEvent = dom.window.CustomEvent;
  try {
    const mockReceipt = { ok: true, schema: 1, fingerprint: '1234567890abcdef', cid: '88888888-8888-4888-8888-888888888888', repoRoot: '/tmp/repo',
      worktreePath: '/tmp/repo-wt/feat-ui', isLinkedWorktree: true, branch: 'feat/ui', baseBranch: 'main', headSha: 'b'.repeat(40), headShortSha: 'bbbbbbb',
      ahead: 2, behind: 0, dirtyCount: 0, dirtyFiles: [], diffStat: { scope: 'branch_only', filesChanged: 3, added: 42, deleted: 7, files: [{ path: 'a.mjs',
      added: 42, deleted: 7 }] }, commands: [{ stepIndex: 5, command: 'npm test', exitCode: 0, status: 'passed', isTestCommand: true, scopedToWorktree: true }],
      commandStats: { total: 1, testRuns: 1, passedTests: 1, failedTests: 0, lastTestCommand: 'npm test' }, verificationState: 'unverified_after_edit',
      editedAfterLastTest: true, warnings: [], cost: { available: true, self: { totalTokens: 25000, sessionCacheRate: 75 }, withDescendants: { childCount: 0,
      childTotalTokens: 0 } }, reviewVerdict: { status: 'audited', reviewer: 'claude-opus-5-5-high' }, compactionGen: 1, landEligibility: { canLand: true,
      reasons: [], recommendedMode: 'merge', hasPreCommitMainGuard: true } };
    const remoteHost = dom.window.document.createElement('div'); dom.window.document.body.appendChild(remoteHost);
    const viewer = { ...createInitialViewerState(), open: true, tab: 'receipt', cascadeId: mockReceipt.cid, receipt: { ...sanitizeReceiptForRemote(mockReceipt),
      markdown: '## Evidence Receipt\n' } };
    renderViewerDrawer(remoteHost, { viewer }); ok(remoteHost.querySelector('[data-rc-viewer-tab="receipt"]'));
    ok(remoteHost.querySelector('[data-rc-receipt-copy="1"]'));
    equal(remoteHost.querySelector('[data-rc-receipt-state]')?.getAttribute('data-rc-receipt-state'), 'unverified_after_edit');
    ok(remoteHost.textContent.includes('只读回执视图'));
  } finally {
    globalThis.window = prevWin; globalThis.document = prevDoc; globalThis.CustomEvent = prevCE; dom.window.close();
  }
});

test('handleReceiptRpc exports valid Markdown and rejects unknown actions', async () => {
  const unknown = await handleReceiptRpc('nonExistentAction', {}); equal(unknown.ok, false);
  const retired = await handleReceiptRpc('getEvidenceReceipt', { cid: '../etc/passwd' }); equal(retired.ok, false);
  match(retired.error, /^unknown_receipt_action:/);
  const badCid = await handleReceiptRpc('git.receipt.export', { cid: '../etc/passwd' }); expectFields(badCid, { ok: false, error: 'invalid_cascade_id' });
});

test('withAsyncFileLock recovers expired lock on live foreign PID reuse while protecting active & self locks', async () => {
  const tmp = mkTmp('agy-lock-recovery-'), lockPath = join(tmp, 'repo.lock');
  try {
    const foreignPid = process.ppid > 0 && process.ppid !== process.pid ? process.ppid : 1; fs.writeFileSync(lockPath, `${foreignPid}:${Date.now()}:tok1\n`);
    const busy = await withAsyncFileLock(lockPath, async () => ({ ok: true }), { staleMs: 60_000 }); expectFields(busy, { ok: false, error: 'repo_landing_busy' });
    const oldTime = new Date(Date.now() - 10_000); fs.utimesSync(lockPath, oldTime, oldTime);
    const recovered = await withAsyncFileLock(lockPath, async () => ({ ok: true, ran: true }), { staleMs: 50 }); expectFields(recovered, { ok: true, ran: true });
    equal(fs.existsSync(lockPath), false); fs.writeFileSync(lockPath, `${process.pid}:${Date.now() - 10_000}:tok-self\n`);
    fs.utimesSync(lockPath, oldTime, oldTime);
    const selfBusy = await withAsyncFileLock(lockPath, async () => ({ ok: true }), { staleMs: 50 });
    expectFields(selfBusy, { ok: false, error: 'repo_landing_busy' });
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('landWorktreeFromReceipt rollback preserves unrelated dirty edits in main when pre-commit hook aborts squash', async () => {
  const tmp = mkTmp('agy-rollback-safe-');
  try {
    const sb = setupSandboxRepoWithWorktree(tmp, { branch: 'feat/squash-rollback', withPreCommitMainGuard: false });
    const stateDir = join(tmp, 'state'); ensureDir(stateDir); fs.writeFileSync(join(sb.wtDir, 'feature.txt'), 'new-feature-payload\n');
    gitSync(sb.wtDir, ['add', 'feature.txt']); gitSync(sb.wtDir, ['commit', '-m', 'feat: add feature file']);
    const wtHead = gitSync(sb.wtDir, ['rev-parse', 'HEAD']), hooksDir = join(sb.repoDir, '.git', 'hooks'); ensureDir(hooksDir);
    const hookFile = join(hooksDir, 'pre-commit'), helperScript = join(tmp, 'sim-hook.mjs');
    fs.writeFileSync(helperScript, `import fs from 'node:fs';
import path from 'node:path';
const root = process.cwd();
fs.writeFileSync(path.join(root, 'README.md'), 'user-wip-during-hook\\n', 'utf8');
fs.writeFileSync(path.join(root, 'untracked-wip.txt'), 'keep-me\\n', 'utf8');
console.error('pre-commit rejected');
process.exit(1);
`);
    fs.writeFileSync(hookFile, `#!/bin/sh\n"${process.execPath.replace(/\\/g, '/')}" "${helperScript.replace(/\\/g, '/')}"\n`, { mode: 0o755 });
    gitSync(sb.repoDir, ['config', 'core.hooksPath', hooksDir]);
    const res = await landWorktreeFromReceipt({ repoRoot: sb.repoDir, worktreePath: sb.wtDir, mode: 'squash', expectedHeadSha: wtHead,
      commitMessage: 'feat: test safe rollback' }, { stateDir, authorizedDirs: [sb.repoDir], allowUnregistered: true, activeConversationCids: [] });
    expectFields(res, { ok: false, error: 'git_commit_blocked_by_hook' }); equal(fs.existsSync(join(sb.repoDir, 'feature.txt')), false);
    equal(fs.readFileSync(join(sb.repoDir, 'README.md'), 'utf8'), 'user-wip-during-hook\n');
    equal(fs.readFileSync(join(sb.repoDir, 'untracked-wip.txt'), 'utf8'), 'keep-me\n');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('getTopbarVerifyLandStatus caches with 15s TTL, invalidates by repoRoot, and surfaces cross-worktree Collision Radar', async () => {
  const tmp = mkTmp('agy-verify-land-status-'); resetVerifyLandCache();
  try {
    const sb = setupSandboxRepoWithWorktree(tmp, { branch: 'feat/wt-a' });
    const wtBDir = fs.realpathSync.native ? join(path.dirname(sb.wtDir), 'demo-wt-b') : join(path.dirname(sb.wtDir), 'demo-wt-b');
    gitSync(sb.repoDir, ['worktree', 'add', '-b', 'feat/wt-b', wtBDir, 'main']);
    const wtBReal = fs.realpathSync(wtBDir), stateDir = join(tmp, 'state'), brainDir = join(tmp, 'brain');
    const convWtDir = join(stateDir, 'conv-worktrees'), nativeProjectsDir = join(tmp, 'native-projects');
    const conversationsDir = join(tmp, 'conversations'); ensureDir(convWtDir); ensureDir(nativeProjectsDir); ensureDir(conversationsDir);
    fs.writeFileSync(join(sb.wtDir, 'app.mjs'), 'export const v = 2; // branch A\n'); gitSync(sb.wtDir, ['add', 'app.mjs']);
    gitSync(sb.wtDir, ['commit', '-m', 'feat: wt-a change']); fs.writeFileSync(join(wtBReal, 'app.mjs'), 'export const v = 3; // branch B conflict\n');
    gitSync(wtBReal, ['add', 'app.mjs']); gitSync(wtBReal, ['commit', '-m', 'feat: wt-b conflicting change']);
    const cidA = '88888888-8888-4888-8888-888888888881', cidB = '88888888-8888-4888-8888-888888888882';
    writeJson(join(convWtDir, `${cidA}.json`), { worktreePath: sb.wtDir, repoRoot: sb.repoDir, branch: 'feat/wt-a', updatedAt: Date.now() });
    writeJson(join(convWtDir, `${cidB}.json`), { worktreePath: wtBReal, repoRoot: sb.repoDir, branch: 'feat/wt-b', updatedAt: Date.now() });
    writeTranscript(brainDir, cidA, [{ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: '2026-12-01T10:00:00Z', tool_calls: [{
      name: 'edit_file', args: { Path: join(sb.wtDir, 'app.mjs') } }] }, { step_index: 2, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE',
      created_at: '2026-12-01T10:01:00Z', tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test', Cwd: sb.wtDir } }] }, { step_index: 3,
      type: 'GENERIC', source: 'MODEL', status: 'DONE', created_at: '2026-12-01T10:01:02Z', content: 'Command exited with code 0.\nAll green' }]);
    const t0 = Date.now();
    const callOpts = { stateDir, brainDir, convWtDir, nativeProjectsDir, conversationsDir, authorizedDirs: [sb.repoDir], allowUnregistered: true, now: t0 };
    const res1 = await getTopbarVerifyLandStatus({ cid: cidA, repoRoot: sb.repoDir, worktreePath: sb.wtDir }, callOpts);
    expectFields(res1, { ok: true, fromCache: false, isLinkedWorktree: true, verificationState: 'passed', canLand: true });
    ok(res1.collisions.some((c) => c.otherBranch === 'feat/wt-b' && c.files.includes('app.mjs')));
    const res2 = await getTopbarVerifyLandStatus({ cid: cidA, repoRoot: sb.repoDir, worktreePath: sb.wtDir }, { ...callOpts, now: t0 + 5000 });
    equal(res2.fromCache, true); invalidateVerifyLandCache(sb.repoDir);
    const res3 = await handleVerifyLandRpc('git.landingStatus.get', { cid: cidA, repoRoot: sb.repoDir, worktreePath: sb.wtDir }, { ...callOpts, now: t0 + 6000 });
    equal(res3.fromCache, false);
    const unknownRes = await handleVerifyLandRpc('nonExistentVerifyAction', {}, callOpts); equal(unknownRes.ok, false);
  } finally { resetVerifyLandCache(); fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('landWorktreeFromReceipt respects pushOrigin false default, pushes to origin when true, and keeps local merge on push failure', async () => {
  const tmp = mkTmp('agy-land-push-');
  try {
    const bareDir = join(tmp, 'remote-origin.git'); gitSync(tmp, ['init', '--bare', bareDir]);
    const sb = setupSandboxRepoWithWorktree(tmp, { branch: 'feat/no-push' }); gitSync(sb.repoDir, ['remote', 'add', 'origin', bareDir]);
    gitSync(bareDir, ['fetch', sb.repoDir, 'main:refs/heads/main']);
    const initialOriginMain = gitSync(bareDir, ['rev-parse', 'refs/heads/main']), stateDir = join(tmp, 'state'); ensureDir(stateDir);
    const callOpts = { stateDir, authorizedDirs: [sb.repoDir], allowUnregistered: true, activeConversationCids: [] };
    fs.writeFileSync(join(sb.wtDir, 'local-only.txt'), 'local\n'); gitSync(sb.wtDir, ['add', 'local-only.txt']);
    gitSync(sb.wtDir, ['commit', '-m', 'feat: local only land']);
    const landNoPush = await landWorktreeFromReceipt({ repoRoot: sb.repoDir, worktreePath: sb.wtDir, mode: 'merge', expectedHeadSha: gitSync(sb.wtDir, [
      'rev-parse', 'HEAD']) }, callOpts);
    equal(landNoPush.ok, true, landNoPush.error); equal(landNoPush.pushed, false); equal(gitSync(bareDir, ['rev-parse', 'refs/heads/main']), initialOriginMain);
    const wtPushDir = join(path.dirname(sb.wtDir), 'wt-push-true'); gitSync(sb.repoDir, ['worktree', 'add', '-b', 'feat/with-push', wtPushDir, 'main']);
    fs.writeFileSync(join(wtPushDir, 'pushed.txt'), 'pushed\n'); gitSync(wtPushDir, ['add', 'pushed.txt']);
    gitSync(wtPushDir, ['commit', '-m', 'feat: land and push']);
    const landWithPush = await landWorktreeFromReceipt({ repoRoot: sb.repoDir, worktreePath: wtPushDir, mode: 'merge', pushOrigin: true, expectedHeadSha: gitSync(
      wtPushDir, ['rev-parse', 'HEAD']) }, callOpts);
    equal(landWithPush.ok, true, landWithPush.error); expectFields(landWithPush, { pushed: true, pushError: undefined });
    equal(gitSync(bareDir, ['rev-parse', 'refs/heads/main']), landWithPush.landedSha);
    const peerClone = join(tmp, 'peer-clone'); gitSync(tmp, ['clone', bareDir, peerClone]); gitSync(peerClone, ['config', 'user.email', 'peer@example.com']);
    gitSync(peerClone, ['config', 'user.name', 'Peer']); gitSync(peerClone, ['checkout', 'main']); fs.writeFileSync(join(peerClone, 'upstream.txt'), 'upstream\n');
    gitSync(peerClone, ['add', 'upstream.txt']); gitSync(peerClone, ['commit', '-m', 'chore: upstream advance']);
    gitSync(bareDir, ['fetch', peerClone, 'main:refs/heads/main']);
    const wtDivDir = join(path.dirname(sb.wtDir), 'wt-push-fail'); gitSync(sb.repoDir, ['worktree', 'add', '-b', 'feat/push-fail', wtDivDir, 'main']);
    fs.writeFileSync(join(wtDivDir, 'local-div.txt'), 'div\n'); gitSync(wtDivDir, ['add', 'local-div.txt']);
    gitSync(wtDivDir, ['commit', '-m', 'feat: local diverged land']);
    const landPushFail = await landWorktreeFromReceipt({ repoRoot: sb.repoDir, worktreePath: wtDivDir, mode: 'merge', pushOrigin: true, expectedHeadSha: gitSync(
      wtDivDir, ['rev-parse', 'HEAD']) }, callOpts);
    equal(landPushFail.ok, true, landPushFail.error); equal(landPushFail.pushed, false); ok(landPushFail.pushError && landPushFail.pushError.length > 0);
    equal(gitSync(sb.repoDir, ['rev-parse', 'main']), landPushFail.landedSha);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('Collision scan fails closed (no cache) when scan fails or throws, and landWorktreeFromReceipt sets worktree_check_failed on post-land list failure',
  async (t) => {
  const tmp = mkTmp('agy-fail-closed-'); resetVerifyLandCache(); resetInboxGitCache();
  try {
    const sb = setupSandboxRepoWithWorktree(tmp, { branch: 'feat/fail-closed' }), stateDir = join(tmp, 'state');
    const brainDir = join(tmp, 'brain'), convWtDir = join(stateDir, 'conv-worktrees');
    const nativeProjectsDir = join(tmp, 'native-projects'), conversationsDir = join(tmp, 'conversations');
    for (const d of [convWtDir, nativeProjectsDir, conversationsDir]) ensureDir(d);
    fs.writeFileSync(join(sb.wtDir, 'feature.mjs'), 'export const ok = 1;\n'); gitSync(sb.wtDir, ['add', 'feature.mjs']);
    gitSync(sb.wtDir, ['commit', '-m', 'feat: fail-closed check']);
    const wtHead = gitSync(sb.wtDir, ['rev-parse', 'HEAD']), cid = '99999999-9999-4999-8999-999999999901';
    writeJson(join(convWtDir, `${cid}.json`), { worktreePath: sb.wtDir, repoRoot: sb.repoDir, branch: 'feat/fail-closed', updatedAt: Date.now() });
    writeTranscript(brainDir, cid, [{ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: '2026-12-01T10:00:00Z', tool_calls: [{
      name: 'run_command', args: { CommandLine: 'npm test', Cwd: sb.wtDir } }] }, { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE',
      created_at: '2026-12-01T10:00:02Z', content: 'Command exited with code 0.\nAll green' }]);
    const t0 = 1_770_000_500_000;
    const baseOpts = { stateDir, brainDir, convWtDir, nativeProjectsDir, conversationsDir, authorizedDirs: [sb.repoDir], allowUnregistered: true };
    const failingScanExecGit = (absDir, args, gitOpts) => {
      if (Array.isArray(args) && args[0] === '--no-optional-locks') {
        return Promise.resolve({ ok: false, code: 1, stdout: '', stderr: 'simulated_status_error', timedOut: false, signal: null, bufferOverflow: false });
      }
      return execGitStrict(absDir, args, gitOpts);
    };
    const resFail = await getTopbarVerifyLandStatus({ cid, repoRoot: sb.repoDir, worktreePath: sb.wtDir }, { ...baseOpts, execGit: failingScanExecGit, now: t0 });
    expectFields(resFail, { ok: true, canLand: false, collisionScanStatus: 'failed', collisionScanFailed: true, collisionScanError: 'git_status_failed' });
    ok(resFail.blockReasons.includes('git_status_failed')); equal(resFail.fromCache, false);
    const resRecovered = await getTopbarVerifyLandStatus({ cid, repoRoot: sb.repoDir, worktreePath: sb.wtDir }, { ...baseOpts, now: t0 + 1000 });
    expectFields(resRecovered, { ok: true, fromCache: false, collisionScanStatus: 'ok', collisionScanFailed: false });
    resetVerifyLandCache();
    const throwingScanOpts = { ...baseOpts, now: t0 + 2000, get execGit() {
      const st = String(new Error().stack || '');
      if (st.includes('verify-land-service') && !st.includes('receipt-service')) { throw new Error('scan_layer_exploded'); }
      return execGitStrict;
    } };
    const resThrow = await getTopbarVerifyLandStatus({ cid, repoRoot: sb.repoDir, worktreePath: sb.wtDir }, throwingScanOpts);
    expectFields(resThrow, { ok: true, canLand: false, collisionScanStatus: 'failed', collisionScanFailed: true, collisionScanError: 'scan_layer_exploded' });
    ok(resThrow.blockReasons.includes('scan_layer_exploded')); equal(resThrow.fromCache, false);
    const resAfterThrow = await getTopbarVerifyLandStatus({ cid, repoRoot: sb.repoDir, worktreePath: sb.wtDir }, { ...baseOpts, now: t0 + 3000 });
    expectFields(resAfterThrow, { fromCache: false, collisionScanStatus: 'ok' });
    let interceptPostLandList = false;
    const origStatSync = fs.statSync.bind(fs), mainReal = fs.realpathSync(sb.repoDir);
    t.mock.method(fs, 'statSync', (p, ...rest) => {
      if (interceptPostLandList && typeof p === 'string' && path.resolve(p) === mainReal) { interceptPostLandList = false; return undefined; }
      return origStatSync(p, ...rest);
    });
    const landExecGit = async (absDir, args, gitOpts) => {
      const res = await execGitStrict(absDir, args, gitOpts);
      if (Array.isArray(args) && args[0] === 'rev-parse' && args[2] === 'HEAD^{tree}') { interceptPostLandList = true; }
      return res;
    };
    const landRes = await landWorktreeFromReceipt({ repoRoot: sb.repoDir, worktreePath: sb.wtDir, mode: 'merge', expectedHeadSha: wtHead, removeWorktree: true }, {
      stateDir, convWtDir, authorizedDirs: [sb.repoDir], allowUnregistered: true, activeConversationCids: [], execGit: landExecGit });
    equal(landRes.ok, true, landRes.error);
    expectFields(landRes, { worktreeRemoved: false, branchDeleted: false, cleanupWarning: 'worktree_check_failed' });
    equal(fs.existsSync(sb.wtDir), true);
  } finally { resetVerifyLandCache(); resetInboxGitCache(); fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('Cold git worktree list failure fails closed in getTopbarVerifyLandStatus (never cached false-clear) and rejects landWorktreeFromReceipt', async () => {
  const tmp = mkTmp('agy-cold-wt-list-fail-'); resetVerifyLandCache(); resetInboxGitCache(); invalidateWorktreeListCache();
  try {
    const sb = setupSandboxRepoWithWorktree(tmp, { branch: 'feat/cold-list-fail' }), stateDir = join(tmp, 'state');
    const brainDir = join(tmp, 'brain'), convWtDir = join(stateDir, 'conv-worktrees');
    const nativeProjectsDir = join(tmp, 'native-projects'), conversationsDir = join(tmp, 'conversations');
    for (const d of [convWtDir, nativeProjectsDir, conversationsDir]) ensureDir(d);
    fs.writeFileSync(join(sb.wtDir, 'feature.mjs'), 'export const v = 1;\n'); gitSync(sb.wtDir, ['add', 'feature.mjs']);
    gitSync(sb.wtDir, ['commit', '-m', 'feat: cold worktree list failure']);
    const wtHead = gitSync(sb.wtDir, ['rev-parse', 'HEAD']), cid = '99999999-9999-4999-8999-999999999902';
    writeJson(join(convWtDir, `${cid}.json`), { worktreePath: sb.wtDir, repoRoot: sb.repoDir, branch: 'feat/cold-list-fail', updatedAt: Date.now() });
    writeTranscript(brainDir, cid, [{ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: '2026-12-01T10:00:00Z', tool_calls: [{
      name: 'run_command', args: { CommandLine: 'npm test', Cwd: sb.wtDir } }] }, { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE',
      created_at: '2026-12-01T10:00:02Z', content: 'Command exited with code 0.\nAll green' }]);
    const t0 = 1_770_001_000_000;
    const baseOpts = { stateDir, brainDir, convWtDir, nativeProjectsDir, conversationsDir, authorizedDirs: [sb.repoDir], allowUnregistered: true };
    const mainHeadPath = join(sb.repoDir, '.git', 'HEAD'), origMainHead = fs.readFileSync(mainHeadPath, 'utf8'); await resolveCommonGitDirAsync(sb.repoDir);
    invalidateWorktreeListCache(sb.repoDir); fs.writeFileSync(mainHeadPath, 'corrupt-head-for-list-failure\n');
    try {
      const first = await getTopbarVerifyLandStatus({ cid, repoRoot: sb.repoDir, worktreePath: sb.wtDir }, { ...baseOpts, now: t0 });
      expectFields(first, { ok: true, isLinkedWorktree: true, canLand: false, collisionScanStatus: 'failed', collisionScanFailed: true, fromCache: false });
      const second = await getTopbarVerifyLandStatus({ cid, repoRoot: sb.repoDir, worktreePath: sb.wtDir }, { ...baseOpts, now: t0 + 1000 });
      expectFields(second, { ok: true, isLinkedWorktree: true, canLand: false, collisionScanStatus: 'failed', collisionScanFailed: true, fromCache: false });
      const landRes = await landWorktreeFromReceipt({ repoRoot: sb.repoDir, worktreePath: sb.wtDir, mode: 'merge', expectedHeadSha: wtHead }, { stateDir,
        convWtDir, authorizedDirs: [sb.repoDir], allowUnregistered: true, activeConversationCids: [] });
      expectFields(landRes, { ok: false, error: 'worktree_list_failed' });
    } finally { fs.writeFileSync(mainHeadPath, origMainHead); }
    const recovered = await getTopbarVerifyLandStatus({ cid, repoRoot: sb.repoDir, worktreePath: sb.wtDir }, { ...baseOpts, now: t0 + 2000 });
    expectFields(recovered, { ok: true, isLinkedWorktree: true, canLand: true, collisionScanStatus: 'ok', collisionScanFailed: false, fromCache: false });
    const warmList = await listRepoWorktreesAsync(sb.repoDir, { force: true, includeStats: false, convWtDir }); equal(warmList.ok, true); resetVerifyLandCache();
    resetInboxGitCache(); fs.writeFileSync(mainHeadPath, 'corrupt-head-for-scan-only-failure\n');
    try {
      const scanOnlyFail = await getTopbarVerifyLandStatus({ cid, repoRoot: sb.repoDir, worktreePath: sb.wtDir }, { ...baseOpts, now: t0 + 3000 });
      expectFields(scanOnlyFail, { ok: true, collisionScanFailed: true, canLand: false }); ok(scanOnlyFail.blockReasons.includes('worktree_list_failed'));
      equal(scanOnlyFail.fromCache, false);
    } finally { fs.writeFileSync(mainHeadPath, origMainHead); }
    resetVerifyLandCache(); resetInboxGitCache(); invalidateWorktreeListCache(sb.repoDir);
    const healthySeed = await getTopbarVerifyLandStatus({ cid, repoRoot: sb.repoDir, worktreePath: sb.wtDir }, { ...baseOpts, now: t0 + 4000 });
    expectFields(healthySeed, { ok: true, canLand: true, fromCache: false });
    const cachedHit = await getTopbarVerifyLandStatus({ cid, repoRoot: sb.repoDir, worktreePath: sb.wtDir }, { ...baseOpts, now: t0 + 4500 });
    expectFields(cachedHit, { fromCache: true, canLand: true }); fs.writeFileSync(mainHeadPath, 'corrupt-head-after-cache-seed\n');
    invalidateWorktreeListCache(sb.repoDir); resetInboxGitCache();
    try {
      const forcedFail = await getTopbarVerifyLandStatus({ cid, repoRoot: sb.repoDir, worktreePath: sb.wtDir, force: true }, { ...baseOpts, now: t0 + 5000 });
      expectFields(forcedFail, { ok: true, fromCache: false, collisionScanFailed: true, canLand: false });
      ok(forcedFail.blockReasons.includes('worktree_list_failed'));
      const followUp = await getTopbarVerifyLandStatus({ cid, repoRoot: sb.repoDir, worktreePath: sb.wtDir }, { ...baseOpts, now: t0 + 5500 });
      expectFields(followUp, { ok: true, fromCache: false, collisionScanFailed: true, canLand: false });
    } finally { fs.writeFileSync(mainHeadPath, origMainHead); }
  } finally {
    resetVerifyLandCache(); resetInboxGitCache(); invalidateWorktreeListCache(); fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Receipt Service + JSDOM Receipt Drawer surface antiCheat alerts, remote redaction, and cross-model provenance', async () => {
  const dirs = makeTempWorkspace('agy-pw-rcpt-');
  try {
    const repoDir = join(dirs.root, 'repo'); initGitRepo(repoDir); fs.writeFileSync(join(repoDir, '.env'), 'SECRET=1\n');
    execFileSync('git', ['add', '.env'], { cwd: repoDir, stdio: 'ignore' }); execFileSync('git', ['commit', '-m', 'add env'], { cwd: repoDir, stdio: 'ignore' });
    const wtDir = join(dirs.root, 'wt-ac'); execFileSync('git', ['worktree', 'add', '-b', 'feat/ac-check', wtDir], { cwd: repoDir, stdio: 'ignore' });
    fs.writeFileSync(join(wtDir, 'test', 'app.test.mjs'), "import assert from 'node:assert/strict';\nimport test from 'node:test';\ntest.skip('ok', () => { assert.ok(1); });\n");
    execFileSync('git', ['commit', '-am', 'weaken test'], { cwd: wtDir, stdio: 'ignore' });
    const cid = 'conv_rcpt_ac_01';
    const receipt = await buildEvidenceReceipt({ cid, repoRoot: repoDir, worktreePath: wtDir }, { authorizedDirs: [repoDir], stateDir: dirs.stateDir,
      brainDir: dirs.brainDir, conversationsDir: dirs.convDir, proposalsDir: dirs.proposalsDir, pluginDataDir: dirs.pluginDataDir });
    equal(receipt.ok, true); expectFields(receipt.antiCheat, { available: true, passed: false });
    ok(receipt.antiCheat?.violations?.some((v) => v.code === 'test_skipped_or_only')); ok(receipt.warnings.includes('anti_cheat_violations'));
    const remote = sanitizeReceiptForRemote(receipt, { homeDir: dirs.root }); expectFields(remote.antiCheat, { available: true, passed: false });
    equal(remote.antiCheat?.violations?.length, receipt.antiCheat?.violations?.length);
    const sensitiveRemote = sanitizeReceiptForRemote({ ...receipt, antiCheat: { available: true, passed: false, testFilesTouched: 1, assertionsAdded: 0,
      assertionsRemoved: 1, violations: [{ code: 'readonly_test_modified', file: '.env', detail: 'Edited secret KEY=abc in .env' }] } }, { homeDir: dirs.root });
    equal(sensitiveRemote.antiCheat?.violations?.[0]?.file, '[sensitive:.env]'); doesNotMatch(sensitiveRemote.antiCheat?.violations?.[0]?.detail || '', /KEY=abc/);
    const md = formatReceiptMarkdown({ ...receipt, executionModel: 'Gemini 4 Neon (High)', reviewVerdict: { status: 'audited',
      reviewer: 'gemini-4-carbon-high' } }, { lang: 'zh' });
    for (const pattern of [/\*\*执行模型\*\*: `Gemini 4 Neon \(High\)`/, /\*\*测试防作弊\*\*: ❌/]) match(md, pattern);
    const sanitized = sanitizeReceiptForRemote({ ...receipt, executionModel: 'Gemini 4 Neon (High)', reviewVerdict: { status: 'audited',
      reviewer: 'gemini-4-carbon-high', history: [{ kind: 'stop', reviewer: 'gemini-4-carbon-high', verdict: 'APPROVE', ts: 2 }] } });
    equal(sanitized.executionModel, 'Gemini 4 Neon (High)'); equal(sanitized.reviewVerdict.history.length, 1);
  } finally { dirs.cleanup(); }
});
