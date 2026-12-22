import '../hermetic-preload.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { RPC_CONTRACT } from '../../studio/shared/rpc-contract.mjs';
import { dispatchRpc } from '../../core/daemon/rpc/dispatch.mjs';
import {
  getMaintenanceChatOutcome,
  getProjectRemoteAndPrStatus,
  resetRemotePrCache,
} from '../../core/daemon/services/git-remote-pr-service.mjs';

function runGit(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Tester',
      GIT_AUTHOR_EMAIL: 'tester@example.com',
      GIT_COMMITTER_NAME: 'Tester',
      GIT_COMMITTER_EMAIL: 'tester@example.com',
    },
  }).trim();
}

function writeTranscript(brainDir, cid, rows) {
  const dir = path.join(brainDir, cid, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  return file;
}

test('RPC contract declares git.remoteStatus.get and conversation.maintOutcome.get with daemon parity', async () => {
  assert.equal(RPC_CONTRACT['git.remoteStatus.get']?.timeoutMs, 12000);
  assert.equal(RPC_CONTRACT['conversation.maintOutcome.get']?.timeoutMs, 4000);
  const remoteRes = await dispatchRpc({ reqId: 'r1', action: 'git.remoteStatus.get', payload: {} });
  assert.equal(remoteRes.result?.ok, false);
  assert.notEqual(remoteRes.result?.error, 'unknown_action');
  const maintRes = await dispatchRpc({ reqId: 'r2', action: 'conversation.maintOutcome.get', payload: {} });
  assert.equal(maintRes.result?.ok, false);
  assert.notEqual(maintRes.result?.error, 'unknown_action');
});

test('getProjectRemoteAndPrStatus detects cold un-fetched remote commits without mutating HEAD or worktree', async (t) => {
  resetRemotePrCache();
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-remote-pr-')));
  t.after(() => {
    resetRemotePrCache();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const bareDir = path.join(root, 'origin.git');
  const winDir = path.join(root, 'win-clone');
  const macDir = path.join(root, 'mac-clone');
  fs.mkdirSync(bareDir);
  runGit(bareDir, ['init', '--bare', '--initial-branch=dev']);

  runGit(root, ['clone', bareDir, winDir]);
  runGit(winDir, ['checkout', '-B', 'dev']);
  fs.writeFileSync(path.join(winDir, 'README.md'), 'v1\n', 'utf8');
  runGit(winDir, ['add', 'README.md']);
  runGit(winDir, ['commit', '-m', 'chore: init']);
  runGit(winDir, ['push', '-u', 'origin', 'dev']);

  runGit(root, ['clone', '-b', 'dev', bareDir, macDir]);
  const macHeadBefore = runGit(macDir, ['rev-parse', 'HEAD']);

  // Simulate another machine pushing 2 new commits while macDir has never fetched
  fs.writeFileSync(path.join(winDir, 'win-fix.txt'), 'fix 1\n', 'utf8');
  runGit(winDir, ['add', 'win-fix.txt']);
  runGit(winDir, ['commit', '-m', 'fix(win): first remote update']);
  fs.writeFileSync(path.join(winDir, 'win-fix.txt'), 'fix 2\n', 'utf8');
  runGit(winDir, ['add', 'win-fix.txt']);
  runGit(winDir, ['commit', '-m', 'feat(win): second remote update']);
  runGit(winDir, ['push', 'origin', 'dev']);

  // Unauthorized check rejects unregistered directory
  const unauth = await getProjectRemoteAndPrStatus({ dirPath: macDir }, { authorizedDirs: [] });
  assert.equal(unauth.ok, false);
  assert.equal(unauth.error, 'unauthorized_project_dir');

  let nowMs = 1_700_000_000_000;
  const res = await getProjectRemoteAndPrStatus(
    { dirPath: macDir, mode: 'full' },
    { skipAuth: true, now: () => nowMs }
  );
  assert.equal(res.ok, true);
  assert.equal(res.hasGit, true);
  assert.equal(res.hasRemote, true);
  assert.equal(res.branch, 'dev');
  assert.equal(res.ahead, 0);
  assert.equal(res.behind, 2);
  assert.equal(res.dirtyCount, 0);
  assert.equal(res.staleRemote, false);
  assert.equal(res.incomingCommits.length, 2);
  assert.equal(res.incomingCommits[0].subject, 'feat(win): second remote update');
  assert.equal(res.incomingCommits[1].subject, 'fix(win): first remote update');
  // Local HEAD and working tree must be untouched
  assert.equal(runGit(macDir, ['rev-parse', 'HEAD']), macHeadBefore);
  assert.equal(fs.existsSync(path.join(macDir, 'win-fix.txt')), false);

  // Light mode does not include incoming commits and caches per mode
  const lightRes = await getProjectRemoteAndPrStatus(
    { dirPath: macDir, mode: 'light' },
    { skipAuth: true, now: () => nowMs }
  );
  assert.equal(lightRes.ok, true);
  assert.equal(lightRes.behind, 2);
  assert.deepEqual(lightRes.incomingCommits, []);

  // Standalone linked worktree registered as its own project must probe ONLY its authorized directory & branch
  fs.writeFileSync(path.join(macDir, 'dirty-on-dev.txt'), 'dirty\n', 'utf8');
  const featWtDir = path.join(root, 'feat-wt');
  runGit(macDir, ['worktree', 'add', '-b', 'feat/isolated', featWtDir]);
  const wtRes = await getProjectRemoteAndPrStatus(
    { dirPath: featWtDir, mode: 'full' },
    { authorizedDirs: [featWtDir], now: () => nowMs }
  );
  assert.equal(wtRes.ok, true);
  assert.equal(wtRes.branch, 'feat/isolated');
  assert.equal(wtRes.dirtyCount, 0);
  assert.equal(wtRes.behind, 0);
  assert.equal(wtRes.dirPath, featWtDir);
  assert.equal(wtRes.mainDirPath, featWtDir);

  // Main checkout stays rejected when only the linked worktree is authorized
  const mainBlocked = await getProjectRemoteAndPrStatus(
    { dirPath: macDir, mode: 'full' },
    { authorizedDirs: [featWtDir], now: () => nowMs }
  );
  assert.equal(mainBlocked.ok, false);
  assert.equal(mainBlocked.error, 'unauthorized_project_dir');
});

test('getProjectRemoteAndPrStatus parses GitHub PRs safely and soft-fails on missing gh / auth / no remote', async (t) => {
  resetRemotePrCache();
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gh-pr-')));
  t.after(() => {
    resetRemotePrCache();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(repoDir);
  runGit(repoDir, ['init', '--initial-branch=dev']);
  fs.writeFileSync(path.join(repoDir, 'a.txt'), 'hello\n', 'utf8');
  runGit(repoDir, ['add', 'a.txt']);
  runGit(repoDir, ['commit', '-m', 'init']);

  // No remote soft-fails cleanly
  let nowMs = 1_700_000_000_000;
  const noRemote = await getProjectRemoteAndPrStatus({ dirPath: repoDir }, { skipAuth: true, now: () => nowMs });
  assert.equal(noRemote.ok, true);
  assert.equal(noRemote.hasGit, true);
  assert.equal(noRemote.hasRemote, false);
  assert.equal(noRemote.prReason, 'no_remote');

  // Add GitHub remote and test PR parsing + malicious URL stripping + offline ls-remote soft-fail
  runGit(repoDir, ['remote', 'add', 'origin', 'git@github.com:LiWithDream/agy-studio.git']);
  nowMs += 100_000;
  let ghCalls = 0;
  const ghOk = await getProjectRemoteAndPrStatus(
    { dirPath: repoDir, force: true },
    {
      skipAuth: true,
      now: () => nowMs,
      execNetGit: async () => ({ ok: false, code: 128, stdout: '', stderr: 'offline', timedOut: false }),
      execGh: async (args) => {
        ghCalls += 1;
        assert.ok(args.includes('-R') && args.includes('LiWithDream/agy-studio'));
        return {
          ok: true,
          code: 0,
          stderr: '',
          stdout: JSON.stringify([
            {
              number: 42,
              title: 'feat(remote): add sync button',
              author: { login: 'contrib1' },
              headRefName: 'feat/sync',
              baseRefName: 'dev',
              isDraft: false,
              reviewDecision: 'REVIEW_REQUIRED',
              updatedAt: '2026-12-22T00:00:00Z',
              url: 'https://github.com/LiWithDream/agy-studio/pull/42',
            },
            {
              number: 43,
              title: 'suspicious url pr',
              author: { login: 'contrib2' },
              headRefName: 'fix/x',
              baseRefName: 'dev',
              isDraft: true,
              url: 'javascript:alert(1)',
            },
          ]),
        };
      },
    }
  );
  assert.equal(ghOk.ok, true);
  assert.equal(ghOk.githubRepo, 'LiWithDream/agy-studio');
  assert.equal(ghOk.staleRemote, true);
  assert.equal(ghOk.prsAvailable, true);
  assert.equal(ghOk.openPrCount, 2);
  assert.equal(ghOk.prs[0].number, 42);
  assert.equal(ghOk.prs[0].author, 'contrib1');
  assert.equal(ghOk.prs[0].url, 'https://github.com/LiWithDream/agy-studio/pull/42');
  assert.equal(ghOk.prs[1].url, '');
  assert.equal(ghCalls, 1);

  // Cached hit does not re-invoke execGh within TTL
  const cached = await getProjectRemoteAndPrStatus(
    { dirPath: repoDir },
    { skipAuth: true, now: () => nowMs + 1000, execGh: async () => { ghCalls += 1; return { ok: true, stdout: '[]' }; } }
  );
  assert.equal(cached.openPrCount, 2);
  assert.equal(ghCalls, 1);

  // Missing gh binary soft-fails cleanly
  nowMs += 100_000;
  const ghMissing = await getProjectRemoteAndPrStatus(
    { dirPath: repoDir, force: true },
    {
      skipAuth: true,
      now: () => nowMs,
      execNetGit: async () => ({ ok: true, stdout: '' }),
      execGh: async () => ({ ok: false, errorCode: 'ENOENT', stderr: 'spawn gh ENOENT' }),
    }
  );
  assert.equal(ghMissing.ok, true);
  assert.equal(ghMissing.prsAvailable, false);
  assert.equal(ghMissing.prReason, 'gh_missing');
  assert.deepEqual(ghMissing.prs, []);
});

test('getMaintenanceChatOutcome classifies clean, attention, running, interrupted, and post-clean follow-up states (INV-09 isolated)', async (t) => {
  const brainDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-maint-brain-')));
  const convDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-maint-conv-')));
  t.after(() => {
    fs.rmSync(brainDir, { recursive: true, force: true });
    fs.rmSync(convDir, { recursive: true, force: true });
  });

  const baseOpts = { brainDir, conversationsDir: convDir, lsAddress: '' };
  const idleResume = async () => ({ ok: true, active: false, interrupted: false });

  // 1. Clean completion with sentinel on line 1
  const cidClean = '11111111-aaaa-4bbb-8ccc-000000000001';
  writeTranscript(brainDir, cidClean, [
    { type: 'USER_INPUT', content: 'Sync dev' },
    { type: 'PLANNER_RESPONSE', content: '✅ [AGY-MAINT:CLEAN] 已同步 dev（15 commits）并完成 deploy。\n已完成：pull + build + deploy' },
  ]);
  const rClean = await getMaintenanceChatOutcome({ cascadeId: cidClean }, { ...baseOpts, collectResumeState: idleResume });
  assert.equal(rClean.ok, true);
  assert.equal(rClean.status, 'clean');

  // 2. Warning / needs attention (no marker or starts with warning)
  const cidWarn = '11111111-aaaa-4bbb-8ccc-000000000002';
  writeTranscript(brainDir, cidWarn, [
    { type: 'USER_INPUT', content: 'Sync dev' },
    { type: 'PLANNER_RESPONSE', content: '⚠️ macOS 单测存在 2 处适配冲突，请查看。' },
  ]);
  const rWarn = await getMaintenanceChatOutcome({ cascadeId: cidWarn }, { ...baseOpts, collectResumeState: idleResume });
  assert.equal(rWarn.status, 'attention');

  // 3. Running or interrupted never auto-archives
  const rRun = await getMaintenanceChatOutcome(
    { cascadeId: cidClean },
    { ...baseOpts, collectResumeState: async () => ({ ok: true, active: true, interrupted: false }) }
  );
  assert.equal(rRun.status, 'running');

  const rInt = await getMaintenanceChatOutcome(
    { cascadeId: cidClean },
    { ...baseOpts, collectResumeState: async () => ({ ok: true, active: false, interrupted: true, reason: 'aborted' }) }
  );
  assert.equal(rInt.status, 'attention');

  // 4. Follow-up USER_INPUT after an earlier clean turn returns pending (never falsely archives)
  const cidFollowUp = '11111111-aaaa-4bbb-8ccc-000000000003';
  writeTranscript(brainDir, cidFollowUp, [
    { type: 'PLANNER_RESPONSE', content: '✅ [AGY-MAINT:CLEAN] Done' },
    { type: 'USER_INPUT', content: 'Actually wait, check PR #12 too' },
  ]);
  const rFollow = await getMaintenanceChatOutcome({ cascadeId: cidFollowUp }, { ...baseOpts, collectResumeState: idleResume });
  assert.equal(rFollow.status, 'pending');

  // 5. ERROR_MESSAGE after reply returns attention
  const cidErr = '11111111-aaaa-4bbb-8ccc-000000000004';
  writeTranscript(brainDir, cidErr, [
    { type: 'PLANNER_RESPONSE', content: '✅ [AGY-MAINT:CLEAN] Done' },
    { type: 'ERROR_MESSAGE', content: 'Crash' },
  ]);
  const rErr = await getMaintenanceChatOutcome({ cascadeId: cidErr }, { ...baseOpts, collectResumeState: idleResume });
  assert.equal(rErr.status, 'attention');
});
