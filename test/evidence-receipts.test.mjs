import assert from 'node:assert/strict';
import { isWsWriteMethod } from '../remote/gateway/ws-router.mjs';
import { READ_METHODS } from '../remote/gateway/ws-rpc-specs.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

import {
  RECEIPT_SCHEMA_VERSION,
  analyzeShellCommand,
  buildEvidenceReceipt,
  formatReceiptMarkdown,
  handleReceiptRpc,
  landWorktreeFromReceipt,
  parseTranscriptEvidence,
  redactCommandText,
  sanitizeReceiptForRemote,
  withAsyncFileLock,
} from '../studio/daemon/receipt-service.mjs';
import {
  getTopbarVerifyLandStatus,
  handleVerifyLandRpc,
  invalidateVerifyLandCache,
  resetVerifyLandCache,
} from '../studio/daemon/verify-land-service.mjs';
import { getRemoteConversationReceipt } from '../core/daemon/remote/studio-bridge.mjs';
import { OWN_HOST_IDS } from '../studio/core/dom.mjs';
import { createInitialViewerState, renderViewerDrawer } from '../remote/pwa/src/viewer-drawer.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function mkTmp(prefix = 'agy-receipts-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function gitSync(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Committer',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function setupSandboxRepoWithWorktree(tmpRoot, { branch = 'feat/demo-receipt', withPreCommitMainGuard = false } = {}) {
  const repoDir = path.join(tmpRoot, 'demo-repo');
  const wtParent = path.join(tmpRoot, 'demo-repo-wt');
  const wtDir = path.join(wtParent, 'demo-receipt');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(wtParent, { recursive: true });

  gitSync(repoDir, ['init', '-b', 'main']);
  gitSync(repoDir, ['config', 'user.email', 'test@example.com']);
  gitSync(repoDir, ['config', 'user.name', 'Test Author']);
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Demo Repo\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'app.mjs'), 'export const v = 1;\n', 'utf8');
  gitSync(repoDir, ['add', '.']);
  gitSync(repoDir, ['commit', '-m', 'chore: initial commit']);

  if (withPreCommitMainGuard) {
    const hooksDir = path.join(repoDir, '.githooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    const hookFile = path.join(hooksDir, 'pre-commit');
    fs.writeFileSync(
      hookFile,
      [
        '#!/bin/sh',
        'set -eu',
        'git_dir=$(git rev-parse --git-dir)',
        'if [ -f "$git_dir/MERGE_HEAD" ]; then exit 0; fi',
        'branch=$(git symbolic-ref --short HEAD 2>/dev/null || true)',
        'case "$branch" in',
        '  main|master)',
        '    echo "[MAGA pre-commit] Direct commits on protected branch \'$branch\' are blocked." >&2',
        '    exit 1',
        '    ;;',
        'esac',
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 }
    );
    gitSync(repoDir, ['add', '.githooks']);
    gitSync(repoDir, ['commit', '-m', 'chore: add pre-commit main guard']);
    gitSync(repoDir, ['config', 'core.hooksPath', '.githooks']);
  }

  gitSync(repoDir, ['worktree', 'add', '-b', branch, wtDir, 'main']);
  return {
    repoDir: fs.realpathSync(repoDir),
    wtDir: fs.realpathSync(wtDir),
    branch,
  };
}

function writeTranscript(brainDir, cid, entries) {
  const logsDir = path.join(brainDir, cid, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const fp = path.join(logsDir, 'transcript_full.jsonl');
  fs.writeFileSync(fp, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  return fp;
}

test('analyzeShellCommand detects test runners, masked exit codes, worktree scoping & secret redaction', () => {
  const wt = '/tmp/work-wt/feat-a';
  const a1 = analyzeShellCommand('npm run build:remote && npm test', { worktreePath: wt });
  assert.equal(a1.isTestCommand, true);
  assert.equal(a1.maskedExitCode, false);
  assert.equal(a1.scopedToWorktree, true);

  for (const maskedCmd of [
    'npm test || true',
    'npm test || :',
    'npm test | tail -n 20',
    'pytest -q | tee out.log',
    'npm test; echo done',
    'go test ./... &',
  ]) {
    const res = analyzeShellCommand(maskedCmd, { worktreePath: wt });
    assert.equal(res.isTestCommand, true, maskedCmd);
    assert.equal(res.maskedExitCode, true, `expected maskedExitCode for: ${maskedCmd}`);
  }

  const pipeSafe = analyzeShellCommand('set -o pipefail && npm test | tail -n 20', { worktreePath: wt });
  assert.equal(pipeSafe.isTestCommand, true);
  assert.equal(pipeSafe.maskedExitCode, false);

  const otherWt = analyzeShellCommand('cd /tmp/work-wt/feat-other && npm test', { worktreePath: wt });
  assert.equal(otherWt.isTestCommand, true);
  assert.equal(otherWt.scopedToWorktree, false);

  const redacted = redactCommandText(
    'API_KEY=supersecret123 curl -H "Authorization: Bearer tok_abcdef1234567890" https://user:pw123@git.example.com/a.git sk-ant-1234567890abcdef123456'
  );
  assert.equal(redacted.includes('supersecret123'), false);
  assert.equal(redacted.includes('tok_abcdef1234567890'), false);
  assert.equal(redacted.includes('pw123'), false);
  assert.equal(redacted.includes('sk-ant-1234567890abcdef123456'), false);
  assert.ok(redacted.includes('[REDACTED]'));
});

test('verificationState covers passed, failed, unverified_after_edit, no_tests, parallel batch & zero CoT leakage', async () => {
  const tmp = mkTmp();
  try {
    const { repoDir, wtDir } = setupSandboxRepoWithWorktree(tmp);
    const brainDir = path.join(tmp, 'brain');
    const stateDir = path.join(tmp, 'state');
    const cidPassed = '11111111-1111-4111-8111-111111111111';
    const cidFailed = '22222222-2222-4222-8222-222222222222';
    const cidEdited = '33333333-3333-4333-8333-333333333333';
    const cidNoTest = '44444444-4444-4444-8444-444444444444';
    const cidMasked = '55555555-5555-4555-8555-555555555555';
    const COT_SENTINEL = 'COT_PRIVATE_SENTINEL_99887766';

    fs.writeFileSync(path.join(wtDir, 'app.mjs'), 'export const v = 2;\n', 'utf8');
    gitSync(wtDir, ['add', 'app.mjs']);
    gitSync(wtDir, ['commit', '-m', 'feat: bump version']);

    // 1. passed (edit -> test pass) + opus-gate audited stamp + CHECKPOINT
    writeTranscript(brainDir, cidPassed, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-11-29T10:00:00Z',
        thinking: `${COT_SENTINEL} internal reasoning`,
        rawThinking: `${COT_SENTINEL} raw reasoning`,
        content: 'Editing app.mjs',
        tool_calls: [{ name: 'edit_file', args: { Path: path.join(wtDir, 'app.mjs') } }],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-11-29T10:00:01Z',
        content: 'Created At: 2026-11-29T10:00:01Z\nCompleted At: 2026-11-29T10:00:02Z\nEdited ok',
      },
      {
        step_index: 3,
        type: 'CHECKPOINT',
        source: 'SYSTEM',
        status: 'DONE',
        created_at: '2026-11-29T10:01:00Z',
        content: `${COT_SENTINEL} checkpoint body must not leak`,
      },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-11-29T10:02:00Z',
        thinking: `${COT_SENTINEL} thinking before test`,
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test', Cwd: wtDir } }],
      },
      {
        step_index: 5,
        type: 'GENERIC',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-11-29T10:02:01Z',
        content: 'Created At: 2026-11-29T10:02:01Z\nCompleted At: 2026-11-29T10:02:05Z\nCommand exited with code 0.\n\nAll green',
      },
    ]);

    const opusDataDir = path.join(stateDir, 'opus-gate-data');
    fs.mkdirSync(opusDataDir, { recursive: true });
    fs.writeFileSync(
      path.join(opusDataDir, `${cidPassed}.json`),
      JSON.stringify({ lastAuditedLandingHash: 'abc123', lastAuditedStopFiles: 1, lastReviewerModel: 'claude-opus-5-5-high' }),
      'utf8'
    );

    const mockMetrics = () => ({
      hasData: true,
      stats: { turns: 4, calls: 7, compactions: 2 },
      metrics: {
        totalIn: 12000,
        totalCache: 48000,
        totalOut: 3200,
        sessionCacheRate: 80,
        compactionCount: 2,
        childCount: 1,
        childCalls: 2,
        childIn: 1000,
        childCache: 2000,
        childOut: 500,
      },
    });

    const r1 = await buildEvidenceReceipt(
      { cid: cidPassed, repoRoot: repoDir, worktreePath: wtDir, parentCid: cidNoTest, raceGroupId: 'race-1' },
      { allowUnregistered: true, brainDir, stateDir, parseConversationMetrics: mockMetrics, now: 1_764_410_000_000 }
    );
    const r1Again = await buildEvidenceReceipt(
      { cid: cidPassed, repoRoot: repoDir, worktreePath: wtDir, parentCid: cidNoTest, raceGroupId: 'race-1' },
      { allowUnregistered: true, brainDir, stateDir, parseConversationMetrics: mockMetrics, now: 1_764_410_050_000 }
    );

    assert.equal(r1.ok, true);
    assert.equal(r1.schema, RECEIPT_SCHEMA_VERSION);
    assert.equal(r1.verificationState, 'passed');
    assert.equal(r1.editedAfterLastTest, false);
    assert.equal(r1.ahead, 1);
    assert.equal(r1.dirtyCount, 0);
    assert.equal(r1.compactionGen, 2);
    assert.equal(r1.reviewVerdict.status, 'audited');
    assert.equal(r1.cost.available, true);
    assert.equal(r1.cost.self.totalTokens, 63200);
    assert.equal(r1.cost.withDescendants.childTotalTokens, 3500);
    assert.equal(r1.cost.withDescendants.combinedTotalTokens, 66700);
    assert.equal(r1.fingerprint, r1Again.fingerprint, 'fingerprint must be deterministic across generatedAt');
    assert.equal(r1.summary.verificationState, 'passed');
    assert.equal(r1.summary.canLand, true);
    assert.equal(r1.parentCid, cidNoTest);
    assert.equal(r1.raceGroupId, 'race-1');

    // Zero CoT leakage across receipt, markdown, and remote payload
    const md1 = formatReceiptMarkdown(r1, { lang: 'zh' });
    const remote1 = sanitizeReceiptForRemote(r1);
    assert.equal(JSON.stringify(r1).includes(COT_SENTINEL), false);
    assert.equal(md1.includes(COT_SENTINEL), false);
    assert.equal(JSON.stringify(remote1).includes(COT_SENTINEL), false);
    assert.ok(md1.includes('## 交付回执'));
    assert.ok(md1.includes('npm test'));

    // 2. failed (model prose falsely claims tests passed, plus parallel turn with 1 pass + 1 fail -> failed!)
    writeTranscript(brainDir, cidFailed, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-11-29T10:05:00Z',
        thinking: `${COT_SENTINEL} everything passed`,
        content: 'All tests passed 100%!',
        tool_calls: [
          { name: 'run_command', args: { CommandLine: 'node --test test/a.test.mjs', Cwd: wtDir } },
          { name: 'run_command', args: { CommandLine: 'node --test test/b.test.mjs', Cwd: wtDir } },
        ],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-11-29T10:05:01Z',
        content: 'Command exited with code 1.\nFAIL',
      },
      {
        step_index: 3,
        type: 'GENERIC',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-11-29T10:05:02Z',
        content: 'Command exited with code 0.\nPASS',
      },
    ]);
    const rFail = await buildEvidenceReceipt(
      { cid: cidFailed, repoRoot: repoDir, worktreePath: wtDir },
      { allowUnregistered: true, brainDir, stateDir }
    );
    assert.equal(rFail.verificationState, 'failed');
    assert.equal(JSON.stringify(rFail).includes(COT_SENTINEL), false);

    // 3. unverified_after_edit (test passes at step 2, then edit_file at step 4)
    writeTranscript(brainDir, cidEdited, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-11-29T10:10:00Z',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test', Cwd: wtDir } }],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-11-29T10:10:02Z',
        content: 'Command exited with code 0.',
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-11-29T10:12:00Z',
        tool_calls: [{ name: 'edit_file', args: { Path: path.join(wtDir, 'app.mjs') } }],
      },
      {
        step_index: 4,
        type: 'GENERIC',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-11-29T10:12:01Z',
        content: 'Edited ok',
      },
    ]);
    const rEdit = await buildEvidenceReceipt(
      { cid: cidEdited, repoRoot: repoDir, worktreePath: wtDir },
      { allowUnregistered: true, brainDir, stateDir }
    );
    assert.equal(rEdit.verificationState, 'unverified_after_edit');
    assert.equal(rEdit.editedAfterLastTest, true);
    assert.ok(rEdit.verificationReasons.includes('transcript_edit'));
    assert.equal(rEdit.commandStats.lastEditPath, 'app.mjs');

    // 4. no_tests (model claims tests passed in prose, only ran git status)
    writeTranscript(brainDir, cidNoTest, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-11-29T10:15:00Z',
        content: 'All tests passed cleanly!',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'git status', Cwd: wtDir } }],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-11-29T10:15:01Z',
        content: 'Command exited with code 0.',
      },
    ]);
    const rNoTest = await buildEvidenceReceipt(
      { cid: cidNoTest, repoRoot: repoDir, worktreePath: wtDir },
      { allowUnregistered: true, brainDir, stateDir }
    );
    assert.equal(rNoTest.verificationState, 'no_tests');
    assert.equal(rNoTest.editedAfterLastTest, false);

    // 5. masked exit code (`npm test || true`) & step count mismatch -> never falsely `passed`
    writeTranscript(brainDir, cidMasked, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-11-29T10:20:00Z',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test || true', Cwd: wtDir } }],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-11-29T10:20:03Z',
        content: 'Command exited with code 0.',
      },
    ]);
    const rMasked = await buildEvidenceReceipt(
      { cid: cidMasked, repoRoot: repoDir, worktreePath: wtDir },
      { allowUnregistered: true, brainDir, stateDir }
    );
    assert.notEqual(rMasked.verificationState, 'passed');
    assert.ok(rMasked.warnings.includes('masked_test_exit_code'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('landWorktreeFromReceipt safely lands merge & squash, blocks dirty/conflict/CAS/hook, and never leaves residue', async () => {
  const tmp = mkTmp();
  try {
    const stateDir = path.join(tmp, 'state');
    const convWtDir = path.join(stateDir, 'conv-worktrees');
    fs.mkdirSync(convWtDir, { recursive: true });

    // Scenario A: Dirty worktree, dirty main, CAS mismatch, and clean squash landing
    const sb1 = setupSandboxRepoWithWorktree(path.join(tmp, 's1'), { branch: 'feat/squash-ok' });
    fs.writeFileSync(path.join(sb1.wtDir, 'feature.mjs'), 'export const feat = 1;\n', 'utf8');
    // Uncommitted dirty worktree -> rejected
    const dirtyWtRes = await landWorktreeFromReceipt(
      { repoRoot: sb1.repoDir, worktreePath: sb1.wtDir, mode: 'squash' },
      { allowUnregistered: true, stateDir, convWtDir }
    );
    assert.equal(dirtyWtRes.ok, false);
    assert.equal(dirtyWtRes.error, 'worktree_dirty');

    gitSync(sb1.wtDir, ['add', 'feature.mjs']);
    gitSync(sb1.wtDir, ['commit', '-m', 'feat: add feature']);
    const tipSha = gitSync(sb1.wtDir, ['rev-parse', 'HEAD']);

    // CAS mismatch -> rejected
    const casRes = await landWorktreeFromReceipt(
      { repoRoot: sb1.repoDir, worktreePath: sb1.wtDir, mode: 'squash', expectedHeadSha: '0'.repeat(40) },
      { allowUnregistered: true, stateDir, convWtDir }
    );
    assert.equal(casRes.ok, false);
    assert.equal(casRes.error, 'head_sha_mismatch');

    // Dirty main -> rejected without touching main
    fs.writeFileSync(path.join(sb1.repoDir, 'untracked.tmp'), 'dirty\n', 'utf8');
    const dirtyMainRes = await landWorktreeFromReceipt(
      { repoRoot: sb1.repoDir, worktreePath: sb1.wtDir, mode: 'squash', expectedHeadSha: tipSha },
      { allowUnregistered: true, stateDir, convWtDir }
    );
    assert.equal(dirtyMainRes.ok, false);
    assert.equal(dirtyMainRes.error, 'main_worktree_dirty');
    fs.rmSync(path.join(sb1.repoDir, 'untracked.tmp'), { force: true });

    // Foreign active conversation bound to worktree -> lands commit but preserves worktree!
    const foreignCid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const callerCid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    fs.writeFileSync(
      path.join(convWtDir, `${foreignCid}.json`),
      JSON.stringify({ worktreePath: sb1.wtDir, branch: sb1.branch, repoRoot: sb1.repoDir, updatedAt: Date.now() }),
      'utf8'
    );
    const foreignLandRes = await landWorktreeFromReceipt(
      {
        repoRoot: sb1.repoDir,
        worktreePath: sb1.wtDir,
        mode: 'squash',
        expectedHeadSha: tipSha,
        commitMessage: 'feat: squash feature into main',
        cid: callerCid,
        deleteBranch: true,
      },
      { allowUnregistered: true, stateDir, convWtDir }
    );
    assert.equal(foreignLandRes.ok, true);
    assert.equal(foreignLandRes.mode, 'squash');
    assert.equal(foreignLandRes.worktreeRemoved, false);
    assert.equal(foreignLandRes.cleanupWarning, 'worktree_active_in_other_conversation');
    assert.equal(fs.existsSync(path.join(sb1.repoDir, 'feature.mjs')), true);
    assert.equal(gitSync(sb1.repoDir, ['log', '-1', '--format=%s']), 'feat: squash feature into main');

    // Scenario B: Protected-main pre-commit hook rejects squash (rolls back cleanly), then merge --no-ff succeeds & cleans up!
    const sb2 = setupSandboxRepoWithWorktree(path.join(tmp, 's2'), {
      branch: 'feat/hook-guard',
      withPreCommitMainGuard: true,
    });
    fs.writeFileSync(path.join(sb2.wtDir, 'guarded.mjs'), 'export const guarded = true;\n', 'utf8');
    gitSync(sb2.wtDir, ['add', 'guarded.mjs']);
    gitSync(sb2.wtDir, ['commit', '-m', 'feat: add guarded file']);
    const prevMainSha2 = gitSync(sb2.repoDir, ['rev-parse', 'HEAD']);

    const hookReceipt = await buildEvidenceReceipt(
      { repoRoot: sb2.repoDir, worktreePath: sb2.wtDir },
      { allowUnregistered: true, stateDir, convWtDir }
    );
    assert.equal(hookReceipt.landEligibility.hasPreCommitMainGuard, true);
    assert.equal(hookReceipt.landEligibility.recommendedMode, 'merge');

    const { execGitStrict } = await import('../studio/daemon/receipt-service.mjs');
    const squashGitCalls = [];
    const blockedSq = await landWorktreeFromReceipt(
      { repoRoot: sb2.repoDir, worktreePath: sb2.wtDir, mode: 'squash' },
      {
        allowUnregistered: true,
        stateDir,
        convWtDir,
        execGit: async (dir, args, o) => {
          squashGitCalls.push(args.join(' '));
          return execGitStrict(dir, args, o);
        },
      }
    );
    assert.equal(blockedSq.ok, false);
    assert.equal(blockedSq.error, 'git_commit_blocked_by_hook');
    assert.equal(blockedSq.recommendedMode, 'merge');
    // Must reject pre-flight WITHOUT ever invoking `merge --squash` on live primary checkout!
    assert.equal(squashGitCalls.some((c) => c.includes('merge --squash')), false);
    // Main must be completely untouched!
    assert.equal(gitSync(sb2.repoDir, ['rev-parse', 'HEAD']), prevMainSha2);
    assert.equal(gitSync(sb2.repoDir, ['status', '--porcelain=v1']), '');
    assert.equal(fs.existsSync(path.join(sb2.repoDir, '.git', 'SQUASH_MSG')), false);
    // Lock file uses single .lock suffix (never .lock.lock) and cleans up
    const lockDir = path.join(stateDir, 'receipt-locks');
    if (fs.existsSync(lockDir)) {
      const leftover = fs.readdirSync(lockDir);
      assert.equal(leftover.some((f) => f.endsWith('.lock.lock')), false);
      assert.equal(leftover.length, 0);
    }

    const mergeOk = await landWorktreeFromReceipt(
      { repoRoot: sb2.repoDir, worktreePath: sb2.wtDir, mode: 'merge', deleteBranch: true },
      { allowUnregistered: true, stateDir, convWtDir }
    );
    assert.equal(mergeOk.ok, true);
    assert.equal(mergeOk.mode, 'merge');
    assert.equal(mergeOk.worktreeRemoved, true);
    assert.equal(mergeOk.branchDeleted, true);
    assert.equal(fs.existsSync(sb2.wtDir), false);
    assert.equal(fs.existsSync(path.join(sb2.repoDir, 'guarded.mjs')), true);
    assert.equal(gitSync(sb2.repoDir, ['rev-parse', 'HEAD^1']), prevMainSha2);

    // Scenario C: Merge conflict blocked by non-mutating `merge-tree --write-tree`, leaving main spotless
    const sb3 = setupSandboxRepoWithWorktree(path.join(tmp, 's3'), { branch: 'feat/conflict' });
    fs.writeFileSync(path.join(sb3.repoDir, 'app.mjs'), 'export const v = "main-edit";\n', 'utf8');
    gitSync(sb3.repoDir, ['add', 'app.mjs']);
    gitSync(sb3.repoDir, ['commit', '-m', 'main edit']);
    fs.writeFileSync(path.join(sb3.wtDir, 'app.mjs'), 'export const v = "wt-edit";\n', 'utf8');
    gitSync(sb3.wtDir, ['add', 'app.mjs']);
    gitSync(sb3.wtDir, ['commit', '-m', 'wt edit']);
    const prevMainSha3 = gitSync(sb3.repoDir, ['rev-parse', 'HEAD']);

    const conflictRes = await landWorktreeFromReceipt(
      { repoRoot: sb3.repoDir, worktreePath: sb3.wtDir, mode: 'merge' },
      { allowUnregistered: true, stateDir, convWtDir }
    );
    assert.equal(conflictRes.ok, false);
    assert.equal(conflictRes.error, 'merge_conflict');
    assert.ok(conflictRes.conflictFiles.includes('app.mjs'));
    assert.equal(gitSync(sb3.repoDir, ['rev-parse', 'HEAD']), prevMainSha3);
    assert.equal(gitSync(sb3.repoDir, ['status', '--porcelain=v1']), '');

    // Scenario D: Refuses landing main worktree directly
    const mainSelfRes = await landWorktreeFromReceipt(
      { repoRoot: sb3.repoDir, worktreePath: sb3.repoDir, mode: 'merge' },
      { allowUnregistered: true, stateDir, convWtDir }
    );
    assert.equal(mainSelfRes.ok, false);
    assert.equal(mainSelfRes.error, 'cannot_land_main_worktree');

    // Scenario E: git_too_old (<2.38 merge-tree --write-tree exit 129) fails closed without mutating main
    const sb4 = setupSandboxRepoWithWorktree(path.join(tmp, 's4'), { branch: 'feat/old-git' });
    fs.writeFileSync(path.join(sb4.wtDir, 'oldgit.mjs'), 'export const x = 1;\n', 'utf8');
    gitSync(sb4.wtDir, ['add', 'oldgit.mjs']);
    gitSync(sb4.wtDir, ['commit', '-m', 'feat: old git branch']);
    const prevMain4 = gitSync(sb4.repoDir, ['rev-parse', 'HEAD']);
    const oldGitRes = await landWorktreeFromReceipt(
      { repoRoot: sb4.repoDir, worktreePath: sb4.wtDir, mode: 'merge' },
      {
        allowUnregistered: true,
        stateDir,
        convWtDir,
        execGit: async (dir, args, o) => {
          if (args[0] === 'merge-tree') {
            return { ok: false, code: 129, stdout: '', stderr: 'error: unknown option `write-tree\'', timedOut: false };
          }
          return execGitStrict(dir, args, o);
        },
      }
    );
    assert.equal(oldGitRes.ok, false);
    assert.equal(oldGitRes.error, 'git_too_old');
    assert.equal(gitSync(sb4.repoDir, ['rev-parse', 'HEAD']), prevMain4);

    // Scenario F: pre-commit hook rewrites/stages a file during squash -> detects hook_modified_tree & skips branch delete
    const sb5 = setupSandboxRepoWithWorktree(path.join(tmp, 's5'), { branch: 'feat/hook-reformat' });
    const reformatHooksDir = path.join(sb5.repoDir, '.reformat-hooks');
    fs.mkdirSync(reformatHooksDir, { recursive: true });
    fs.writeFileSync(
      path.join(reformatHooksDir, 'pre-commit'),
      '#!/bin/sh\necho "// formatted by hook" >> app.mjs\ngit add app.mjs\nexit 0\n',
      { mode: 0o755 }
    );
    gitSync(sb5.repoDir, ['add', '.reformat-hooks']);
    gitSync(sb5.repoDir, ['commit', '-m', 'chore: add reformat hook']);
    gitSync(sb5.repoDir, ['config', 'core.hooksPath', '.reformat-hooks']);
    fs.writeFileSync(path.join(sb5.wtDir, 'extra.mjs'), 'export const extra = 1;\n', 'utf8');
    gitSync(sb5.wtDir, ['add', 'extra.mjs']);
    gitSync(sb5.wtDir, ['commit', '-m', 'feat: extra']);

    const hookModRes = await landWorktreeFromReceipt(
      { repoRoot: sb5.repoDir, worktreePath: sb5.wtDir, mode: 'squash', deleteBranch: true },
      { allowUnregistered: true, stateDir, convWtDir }
    );
    assert.equal(hookModRes.ok, true);
    assert.equal(hookModRes.cleanupWarning, 'hook_modified_tree');
    assert.equal(hookModRes.branchDeleted, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('transcript step mismatch degrades to unknown (never passed) and disk_mtime only warns outside test window', async () => {
  const tmp = mkTmp();
  try {
    const { repoDir, wtDir } = setupSandboxRepoWithWorktree(tmp, { branch: 'feat/edge-verify' });
    const brainDir = path.join(tmp, 'brain');
    const stateDir = path.join(tmp, 'state');

    // Mismatched GENERIC step count (2 calls, 1 GENERIC result) -> never falsely passed
    const cidMismatch = '99999999-9999-4999-8999-999999999999';
    writeTranscript(brainDir, cidMismatch, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-11-29T12:00:00Z',
        tool_calls: [
          { name: 'read_file', args: { Path: path.join(wtDir, 'app.mjs') } },
          { name: 'run_command', args: { CommandLine: 'npm test', Cwd: wtDir } },
        ],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-11-29T12:00:02Z',
        content: 'Command exited with code 0.',
      },
    ]);
    const rMismatch = await buildEvidenceReceipt(
      { cid: cidMismatch, repoRoot: repoDir, worktreePath: wtDir },
      { allowUnregistered: true, brainDir, stateDir }
    );
    assert.notEqual(rMismatch.verificationState, 'passed');
    assert.ok(rMismatch.warnings.includes('unpaired_test_step'));

    // Disk mtime advisory warning: dirty file touched AFTER test window emits warning while keeping state deterministic
    const cidMtime = 'abababab-abab-4aba-8aba-abababababab';
    const dirtyPath = path.join(wtDir, 'app.mjs');
    fs.writeFileSync(dirtyPath, 'export const v = 99;\n', 'utf8');
    const testStartIso = '2020-01-01T00:00:00Z';
    const testEndIso = '2020-01-01T00:00:05Z';
    writeTranscript(brainDir, cidMtime, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: testStartIso,
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test', Cwd: wtDir } }],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        source: 'MODEL',
        status: 'DONE',
        created_at: testStartIso,
        content: `Created At: ${testStartIso}\nCompleted At: ${testEndIso}\nCommand exited with code 0.`,
      },
    ]);
    const rMtime = await buildEvidenceReceipt(
      { cid: cidMtime, repoRoot: repoDir, worktreePath: wtDir },
      { allowUnregistered: true, brainDir, stateDir }
    );
    assert.equal(rMtime.verificationState, 'passed');
    assert.ok(rMtime.warnings.includes('disk_mtime'));
    assert.ok(rMtime.diskMtimeWarningFiles.includes('app.mjs'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Windows path parity & Remote read-only sanitization strip host absolute paths & secrets', async () => {
  const tmp = mkTmp();
  try {
    const brainDir = path.join(tmp, 'brain');
    const cid = '66666666-6666-4666-8666-666666666666';
    const winWt = 'C:\\Users\\Alice\\Dev\\MAGA-wt\\feat-win';
    const winRepo = 'C:\\Users\\Alice\\Dev\\MAGA';

    writeTranscript(brainDir, cid, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-11-29T11:00:00Z',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test', Cwd: winWt } }],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-11-29T11:00:05Z',
        content: 'Command exited with code 0.',
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-11-29T11:01:00Z',
        // Mixed case + backslashes on Windows
        tool_calls: [{ name: 'edit_file', args: { Path: 'c:\\users\\alice\\dev\\maga-wt\\feat-win\\src\\index.mjs' } }],
      },
      {
        step_index: 4,
        type: 'GENERIC',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-11-29T11:01:01Z',
        content: 'Edited ok',
      },
    ]);

    const tx = parseTranscriptEvidence(cid, {
      brainDir,
      worktreePath: winWt,
      repoRoot: winRepo,
      homeDir: 'C:\\Users\\Alice',
      platform: 'win32',
    });
    assert.equal(tx.commands.length, 1);
    assert.equal(tx.commands[0].scopedToWorktree, true);
    assert.equal(tx.edits.length, 1);
    assert.equal(tx.edits[0].path, 'src/index.mjs');

    // Remote sanitization strips external drive paths and masks sensitive files
    const sanitized = sanitizeReceiptForRemote(
      {
        ok: true,
        schema: 1,
        fingerprint: 'abcdef0123456789',
        cid,
        repoRoot: 'D:\\SecretDrive\\MyRepo',
        worktreePath: 'D:\\SecretDrive\\MyRepo-wt\\feat-win',
        isLinkedWorktree: true,
        branch: 'feat/win',
        baseBranch: 'main',
        headSha: 'a'.repeat(40),
        headShortSha: 'aaaaaaa',
        ahead: 1,
        behind: 0,
        dirtyCount: 1,
        dirtyFiles: [{ path: '.env.production', status: 'M', added: 1, deleted: 0 }],
        diffStat: { scope: 'branch_only', filesChanged: 1, added: 1, deleted: 0, files: [{ path: 'certs/prod.key', added: 1, deleted: 0 }] },
        commands: [],
        commandStats: { lastEditPath: '.env.production' },
        verificationState: 'unverified_after_edit',
        editedAfterLastTest: true,
        cost: { available: false, self: {}, withDescendants: {} },
        reviewVerdict: { status: 'none' },
        compactionGen: 0,
        landEligibility: { canLand: true, reasons: [], recommendedMode: 'merge' },
        generatedAt: Date.now(),
        thinking: 'MUST_NEVER_PASS_THROUGH',
      },
      { homeDir: 'C:\\Users\\Alice' }
    );
    assert.equal(sanitized.repoRoot, 'MyRepo');
    assert.equal(sanitized.worktreePath, 'feat-win');
    assert.equal(JSON.stringify(sanitized).includes('D:\\SecretDrive'), false);
    assert.equal(JSON.stringify(sanitized).includes('MUST_NEVER_PASS_THROUGH'), false);
    assert.equal(sanitized.dirtyFiles[0].sensitive, true);
    assert.ok(sanitized.dirtyFiles[0].path.startsWith('[sensitive:'));
    assert.equal(sanitized.commandStats.lastEditPath, '[sensitive]');
    assert.equal(sanitized.landEligibility.desktopOnly, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Remote boundary: convo.receipt is strictly read-only and ws-server blocks write/land merge RPCs', async () => {
  assert.equal(READ_METHODS.has('convo.receipt'), true);
  assert.equal(isWsWriteMethod('convo.receipt'), false);
  assert.equal(READ_METHODS.has('landWorktreeFromReceipt'), false);
  assert.equal(isWsWriteMethod('landWorktreeFromReceipt'), false);

  const bridgeSrc = fs.readFileSync(path.join(REPO_ROOT, 'core', 'daemon', 'remote-bridge.mjs'), 'utf8');
  assert.ok(/'convo\.receipt'\s*:/.test(bridgeSrc));
  assert.equal(bridgeSrc.includes('landWorktreeFromReceipt'), false);

  const tmp = mkTmp();
  try {
    const { repoDir, wtDir, branch } = setupSandboxRepoWithWorktree(tmp);
    const stateDir = path.join(tmp, 'state');
    const convWtDir = path.join(stateDir, 'conv-worktrees');
    const brainDir = path.join(tmp, 'brain');
    fs.mkdirSync(convWtDir, { recursive: true });
    const cid = '77777777-7777-4777-8777-777777777777';
    fs.writeFileSync(
      path.join(convWtDir, `${cid}.json`),
      JSON.stringify({ worktreePath: wtDir, repoRoot: repoDir, branch, updatedAt: Date.now() }),
      'utf8'
    );

    const res = await getRemoteConversationReceipt(
      { cascadeId: cid, repoRoot: '/etc/passwd', worktreePath: '/etc' },
      { authorizedDirs: [repoDir], convWtDir, brainDir, stateDir }
    );
    assert.equal(res.ok, true);
    assert.equal(res.cid, cid);
    assert.equal(res.branch, branch);
    assert.equal(typeof res.markdown, 'string');
    assert.equal(res.repoRoot.includes('/etc'), false);
    assert.equal(res.landEligibility.desktopOnly, true);

    await assert.rejects(
      () => getRemoteConversationReceipt({ cascadeId: 'not-a-uuid' }, { authorizedDirs: [repoDir] }),
      (err) => err?.code === 'invalid_cascade_id'
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Remote Viewer Receipt Tab renders read-only receipt view & desktop drawer host IDs are retired', async () => {
  assert.equal(OWN_HOST_IDS.has('agy-receipt-drawer'), false);
  assert.equal(OWN_HOST_IDS.has('agy-decision-inbox'), false);
  const dom = new JSDOM('<!doctype html><html data-ag-ux-lang="zh"><body></body></html>', { url: 'http://localhost/' });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevCE = globalThis.CustomEvent;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.CustomEvent = dom.window.CustomEvent;

  try {
    const mockReceipt = {
      ok: true,
      schema: 1,
      fingerprint: '1234567890abcdef',
      cid: '88888888-8888-4888-8888-888888888888',
      repoRoot: '/tmp/repo',
      worktreePath: '/tmp/repo-wt/feat-ui',
      isLinkedWorktree: true,
      branch: 'feat/ui',
      baseBranch: 'main',
      headSha: 'b'.repeat(40),
      headShortSha: 'bbbbbbb',
      ahead: 2,
      behind: 0,
      dirtyCount: 0,
      dirtyFiles: [],
      diffStat: { scope: 'branch_only', filesChanged: 3, added: 42, deleted: 7, files: [{ path: 'a.mjs', added: 42, deleted: 7 }] },
      commands: [{ stepIndex: 5, command: 'npm test', exitCode: 0, status: 'passed', isTestCommand: true, scopedToWorktree: true }],
      commandStats: { total: 1, testRuns: 1, passedTests: 1, failedTests: 0, lastTestCommand: 'npm test' },
      verificationState: 'unverified_after_edit',
      editedAfterLastTest: true,
      warnings: [],
      cost: { available: true, self: { totalTokens: 25000, sessionCacheRate: 75 }, withDescendants: { childCount: 0, childTotalTokens: 0 } },
      reviewVerdict: { status: 'audited', reviewer: 'claude-opus-5-5-high' },
      compactionGen: 1,
      landEligibility: { canLand: true, reasons: [], recommendedMode: 'merge', hasPreCommitMainGuard: true },
    };

    const remoteHost = dom.window.document.createElement('div');
    dom.window.document.body.appendChild(remoteHost);
    const viewer = {
      ...createInitialViewerState(),
      open: true,
      tab: 'receipt',
      cascadeId: mockReceipt.cid,
      receipt: { ...sanitizeReceiptForRemote(mockReceipt), markdown: '## Evidence Receipt\n' },
    };
    renderViewerDrawer(remoteHost, { viewer });
    assert.ok(remoteHost.querySelector('[data-rc-viewer-tab="receipt"]'));
    assert.ok(remoteHost.querySelector('[data-rc-receipt-copy="1"]'));
    assert.equal(remoteHost.querySelector('[data-rc-receipt-state]')?.getAttribute('data-rc-receipt-state'), 'unverified_after_edit');
    assert.ok(remoteHost.textContent.includes('只读回执视图'));
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.CustomEvent = prevCE;
    dom.window.close();
  }
});

test('handleReceiptRpc exports valid Markdown and rejects unknown actions', async () => {
  const unknown = await handleReceiptRpc('nonExistentAction', {});
  assert.equal(unknown.ok, false);
  const retired = await handleReceiptRpc('getEvidenceReceipt', { cid: '../etc/passwd' });
  assert.equal(retired.ok, false);
  assert.match(retired.error, /^unknown_receipt_action:/);
  const badCid = await handleReceiptRpc('exportReceiptMarkdown', { cid: '../etc/passwd' });
  assert.equal(badCid.ok, false);
  assert.equal(badCid.error, 'invalid_cascade_id');
});

test('withAsyncFileLock recovers expired lock on live foreign PID reuse while protecting active & self locks', async () => {
  const tmp = mkTmp('agy-lock-recovery-');
  const lockPath = path.join(tmp, 'repo.lock');
  try {
    // 1. Fresh lock held by live foreign PID (ppid) blocks acquisition
    const foreignPid = process.ppid > 0 && process.ppid !== process.pid ? process.ppid : 1;
    fs.writeFileSync(lockPath, `${foreignPid}:${Date.now()}:tok1\n`, 'utf8');
    const busy = await withAsyncFileLock(lockPath, async () => ({ ok: true }), { staleMs: 60_000 });
    assert.equal(busy.ok, false);
    assert.equal(busy.error, 'repo_landing_busy');

    // 2. Expired lock held by live foreign PID (PID reuse after crash) is recovered cleanly
    const oldTime = new Date(Date.now() - 10_000);
    fs.utimesSync(lockPath, oldTime, oldTime);
    const recovered = await withAsyncFileLock(lockPath, async () => ({ ok: true, ran: true }), { staleMs: 50 });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.ran, true);
    assert.equal(fs.existsSync(lockPath), false, 'lock file cleaned up after recovery');

    // 3. Expired lock held by current process.pid itself is NOT evicted
    fs.writeFileSync(lockPath, `${process.pid}:${Date.now() - 10_000}:tok-self\n`, 'utf8');
    fs.utimesSync(lockPath, oldTime, oldTime);
    const selfBusy = await withAsyncFileLock(lockPath, async () => ({ ok: true }), { staleMs: 50 });
    assert.equal(selfBusy.ok, false);
    assert.equal(selfBusy.error, 'repo_landing_busy');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('landWorktreeFromReceipt rollback preserves unrelated dirty edits in main when pre-commit hook aborts squash', async () => {
  const tmp = mkTmp('agy-rollback-safe-');
  try {
    const sb = setupSandboxRepoWithWorktree(tmp, { branch: 'feat/squash-rollback', withPreCommitMainGuard: false });
    const stateDir = path.join(tmp, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(sb.wtDir, 'feature.txt'), 'new-feature-payload\n', 'utf8');
    gitSync(sb.wtDir, ['add', 'feature.txt']);
    gitSync(sb.wtDir, ['commit', '-m', 'feat: add feature file']);
    const wtHead = gitSync(sb.wtDir, ['rev-parse', 'HEAD']);

    // Install a pre-commit hook that simulates a user creating/modifying an unrelated file in main before rejecting commit
    const hooksDir = path.join(sb.repoDir, '.git', 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    const hookFile = path.join(hooksDir, 'pre-commit');
    const helperScript = path.join(tmp, 'sim-hook.mjs');
    fs.writeFileSync(
      helperScript,
      `import fs from 'node:fs';
import path from 'node:path';
const root = process.cwd();
fs.writeFileSync(path.join(root, 'README.md'), 'user-wip-during-hook\\n', 'utf8');
fs.writeFileSync(path.join(root, 'untracked-wip.txt'), 'keep-me\\n', 'utf8');
console.error('pre-commit rejected');
process.exit(1);
`,
      'utf8'
    );
    fs.writeFileSync(
      hookFile,
      `#!/bin/sh\n"${process.execPath.replace(/\\/g, '/')}" "${helperScript.replace(/\\/g, '/')}"\n`,
      { mode: 0o755 }
    );
    gitSync(sb.repoDir, ['config', 'core.hooksPath', hooksDir]);

    const res = await landWorktreeFromReceipt(
      {
        repoRoot: sb.repoDir,
        worktreePath: sb.wtDir,
        mode: 'squash',
        expectedHeadSha: wtHead,
        commitMessage: 'feat: test safe rollback',
      },
      { stateDir, authorizedDirs: [sb.repoDir], allowUnregistered: true, activeConversationCids: [] }
    );
    assert.equal(res.ok, false);
    assert.equal(res.error, 'git_commit_blocked_by_hook');
    // Feature file added by squash must be reverted, while unrelated user edits made during the hook must survive!
    assert.equal(fs.existsSync(path.join(sb.repoDir, 'feature.txt')), false, 'squash feature file rolled back');
    assert.equal(fs.readFileSync(path.join(sb.repoDir, 'README.md'), 'utf8'), 'user-wip-during-hook\n', 'unrelated modified file preserved');
    assert.equal(fs.readFileSync(path.join(sb.repoDir, 'untracked-wip.txt'), 'utf8'), 'keep-me\n', 'untracked file preserved');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('getTopbarVerifyLandStatus caches with 15s TTL, invalidates by repoRoot, and surfaces cross-worktree Collision Radar', async () => {
  const tmp = mkTmp('agy-verify-land-status-');
  resetVerifyLandCache();
  try {
    const sb = setupSandboxRepoWithWorktree(tmp, { branch: 'feat/wt-a' });
    const wtBDir = fs.realpathSync.native
      ? path.join(path.dirname(sb.wtDir), 'demo-wt-b')
      : path.join(path.dirname(sb.wtDir), 'demo-wt-b');
    gitSync(sb.repoDir, ['worktree', 'add', '-b', 'feat/wt-b', wtBDir, 'main']);
    const wtBReal = fs.realpathSync(wtBDir);

    const stateDir = path.join(tmp, 'state');
    const brainDir = path.join(tmp, 'brain');
    const convWtDir = path.join(stateDir, 'conv-worktrees');
    const nativeProjectsDir = path.join(tmp, 'native-projects');
    const conversationsDir = path.join(tmp, 'conversations');
    fs.mkdirSync(convWtDir, { recursive: true });
    fs.mkdirSync(nativeProjectsDir, { recursive: true });
    fs.mkdirSync(conversationsDir, { recursive: true });

    // Both sibling worktrees commit edits to app.mjs so Collision Radar detects overlap
    fs.writeFileSync(path.join(sb.wtDir, 'app.mjs'), 'export const v = 2; // branch A\n', 'utf8');
    gitSync(sb.wtDir, ['add', 'app.mjs']);
    gitSync(sb.wtDir, ['commit', '-m', 'feat: wt-a change']);

    fs.writeFileSync(path.join(wtBReal, 'app.mjs'), 'export const v = 3; // branch B conflict\n', 'utf8');
    gitSync(wtBReal, ['add', 'app.mjs']);
    gitSync(wtBReal, ['commit', '-m', 'feat: wt-b conflicting change']);

    const cidA = '88888888-8888-4888-8888-888888888881';
    const cidB = '88888888-8888-4888-8888-888888888882';
    fs.writeFileSync(
      path.join(convWtDir, `${cidA}.json`),
      JSON.stringify({ worktreePath: sb.wtDir, repoRoot: sb.repoDir, branch: 'feat/wt-a', updatedAt: Date.now() }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(convWtDir, `${cidB}.json`),
      JSON.stringify({ worktreePath: wtBReal, repoRoot: sb.repoDir, branch: 'feat/wt-b', updatedAt: Date.now() }),
      'utf8'
    );
    writeTranscript(brainDir, cidA, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-12-01T10:00:00Z',
        tool_calls: [{ name: 'edit_file', args: { Path: path.join(sb.wtDir, 'app.mjs') } }],
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-12-01T10:01:00Z',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test', Cwd: sb.wtDir } }],
      },
      {
        step_index: 3,
        type: 'GENERIC',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-12-01T10:01:02Z',
        content: 'Command exited with code 0.\nAll green',
      },
    ]);

    const t0 = Date.now();
    const callOpts = {
      stateDir,
      brainDir,
      convWtDir,
      nativeProjectsDir,
      conversationsDir,
      authorizedDirs: [sb.repoDir],
      allowUnregistered: true,
      now: t0,
    };

    const res1 = await getTopbarVerifyLandStatus(
      { cid: cidA, repoRoot: sb.repoDir, worktreePath: sb.wtDir },
      callOpts
    );
    assert.equal(res1.ok, true);
    assert.equal(res1.fromCache, false);
    assert.equal(res1.isLinkedWorktree, true);
    assert.equal(res1.verificationState, 'passed');
    assert.equal(res1.canLand, true);
    assert.ok(
      res1.collisions.some((c) => c.otherBranch === 'feat/wt-b' && c.files.includes('app.mjs')),
      'collision radar reports feat/wt-b overlapping app.mjs'
    );

    const res2 = await getTopbarVerifyLandStatus(
      { cid: cidA, repoRoot: sb.repoDir, worktreePath: sb.wtDir },
      { ...callOpts, now: t0 + 5000 }
    );
    assert.equal(res2.fromCache, true);

    invalidateVerifyLandCache(sb.repoDir);
    const res3 = await handleVerifyLandRpc(
      'getTopbarVerifyLandStatus',
      { cid: cidA, repoRoot: sb.repoDir, worktreePath: sb.wtDir },
      { ...callOpts, now: t0 + 6000 }
    );
    assert.equal(res3.fromCache, false);

    const unknownRes = await handleVerifyLandRpc('nonExistentVerifyAction', {}, callOpts);
    assert.equal(unknownRes.ok, false);
  } finally {
    resetVerifyLandCache();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('landWorktreeFromReceipt respects pushOrigin false default, pushes to origin when true, and keeps local merge on push failure', async () => {
  const tmp = mkTmp('agy-land-push-');
  try {
    const bareDir = path.join(tmp, 'remote-origin.git');
    gitSync(tmp, ['init', '--bare', bareDir]);
    const sb = setupSandboxRepoWithWorktree(tmp, { branch: 'feat/no-push' });
    gitSync(sb.repoDir, ['remote', 'add', 'origin', bareDir]);
    gitSync(sb.repoDir, ['push', '-u', 'origin', 'main']);
    const initialOriginMain = gitSync(bareDir, ['rev-parse', 'refs/heads/main']);

    const stateDir = path.join(tmp, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const callOpts = { stateDir, authorizedDirs: [sb.repoDir], allowUnregistered: true, activeConversationCids: [] };

    // 1. Default pushOrigin=false merges locally without touching origin/main
    fs.writeFileSync(path.join(sb.wtDir, 'local-only.txt'), 'local\n', 'utf8');
    gitSync(sb.wtDir, ['add', 'local-only.txt']);
    gitSync(sb.wtDir, ['commit', '-m', 'feat: local only land']);
    const landNoPush = await landWorktreeFromReceipt(
      {
        repoRoot: sb.repoDir,
        worktreePath: sb.wtDir,
        mode: 'merge',
        expectedHeadSha: gitSync(sb.wtDir, ['rev-parse', 'HEAD']),
      },
      callOpts
    );
    assert.equal(landNoPush.ok, true, landNoPush.error);
    assert.equal(landNoPush.pushed, false);
    assert.equal(gitSync(bareDir, ['rev-parse', 'refs/heads/main']), initialOriginMain);

    // 2. pushOrigin=true pushes main to origin after landing
    const wtPushDir = path.join(path.dirname(sb.wtDir), 'wt-push-true');
    gitSync(sb.repoDir, ['worktree', 'add', '-b', 'feat/with-push', wtPushDir, 'main']);
    fs.writeFileSync(path.join(wtPushDir, 'pushed.txt'), 'pushed\n', 'utf8');
    gitSync(wtPushDir, ['add', 'pushed.txt']);
    gitSync(wtPushDir, ['commit', '-m', 'feat: land and push']);
    const landWithPush = await landWorktreeFromReceipt(
      {
        repoRoot: sb.repoDir,
        worktreePath: wtPushDir,
        mode: 'merge',
        pushOrigin: true,
        expectedHeadSha: gitSync(wtPushDir, ['rev-parse', 'HEAD']),
      },
      callOpts
    );
    assert.equal(landWithPush.ok, true, landWithPush.error);
    assert.equal(landWithPush.pushed, true);
    assert.equal(landWithPush.pushError, undefined);
    assert.equal(gitSync(bareDir, ['rev-parse', 'refs/heads/main']), landWithPush.landedSha);

    // 3. Push failure (divergent origin/main) reports pushError while keeping local main merged cleanly
    const peerClone = path.join(tmp, 'peer-clone');
    gitSync(tmp, ['clone', bareDir, peerClone]);
    gitSync(peerClone, ['config', 'user.email', 'peer@example.com']);
    gitSync(peerClone, ['config', 'user.name', 'Peer']);
    gitSync(peerClone, ['checkout', 'main']);
    fs.writeFileSync(path.join(peerClone, 'upstream.txt'), 'upstream\n', 'utf8');
    gitSync(peerClone, ['add', 'upstream.txt']);
    gitSync(peerClone, ['commit', '-m', 'chore: upstream advance']);
    gitSync(peerClone, ['push', 'origin', 'main']);

    const wtDivDir = path.join(path.dirname(sb.wtDir), 'wt-push-fail');
    gitSync(sb.repoDir, ['worktree', 'add', '-b', 'feat/push-fail', wtDivDir, 'main']);
    fs.writeFileSync(path.join(wtDivDir, 'local-div.txt'), 'div\n', 'utf8');
    gitSync(wtDivDir, ['add', 'local-div.txt']);
    gitSync(wtDivDir, ['commit', '-m', 'feat: local diverged land']);
    const landPushFail = await landWorktreeFromReceipt(
      {
        repoRoot: sb.repoDir,
        worktreePath: wtDivDir,
        mode: 'merge',
        pushOrigin: true,
        expectedHeadSha: gitSync(wtDivDir, ['rev-parse', 'HEAD']),
      },
      callOpts
    );
    assert.equal(landPushFail.ok, true, landPushFail.error);
    assert.equal(landPushFail.pushed, false);
    assert.ok(landPushFail.pushError && landPushFail.pushError.length > 0, 'surfaces push error without rolling back local merge');
    assert.equal(gitSync(sb.repoDir, ['rev-parse', 'main']), landPushFail.landedSha);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
