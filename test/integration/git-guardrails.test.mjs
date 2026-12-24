import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findNearestGitCandidateDir, gitExecEnv, resolveGitContextDetailed } from '../../core/shared/git-workflow-core.mjs';
import { getRealPathPreserveCase, normalizePolicyKey } from '../../core/shared/git-paths.mjs';

import {
  MAGA_FORCED_POLICY,
  PROTECTED_BRANCHES,
  evaluateHookPayload,
  extractGitInvocations,
  recordConversationWorktree,
  resolveGitContext,
  splitShellSegments,
  tokenizeSegment,
} from '../../.githooks/guard-main-branch.mjs';
import { evaluateHookPayloadWithOptions } from '../../studio/plugin/maga-git-workflow/hooks/git-guard.mjs';
import { checkStaleMerge } from '../../.githooks/guard-stale-merge.mjs';
import { seedGitRepo } from '../helpers/git.mjs';
import {
  checkReleaseTagPush,
  parseGitHubRepoSlug as parseTagGuardRepoSlug,
  parsePrePushLines,
} from '../../.githooks/guard-release-tag.mjs';
import {
  evaluateLiveSmokeResult,
  parseGitHubRepoSlug as parseSmokeRepoSlug,
  postGitHubCommitStatus,
  resolveSmokeContext,
} from '../../studio/smoke-live.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..', '..');
const realpathNative = fs.realpathSync.native || fs.realpathSync;
const HOOK_SCRIPT = path.join(REPO_ROOT, '.githooks', 'guard-main-branch.mjs');
const GITHOOKS_DIR = path.join(REPO_ROOT, '.githooks');

function git(cwd, args, extraEnv = {}) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function gitResult(cwd, args, extraEnv = {}) {
  return spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
  });
}

function createTempRepo(branch = 'main') {
  const dir = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-guardrails-')));
  return seedGitRepo(dir, { branch, files: { 'README.md': '# temp repo\n' }, initialCommit: 'init' });
}

test('shell segment splitter and tokenizer handle quotes, escapes, and operators', () => {
  const segments = splitShellSegments('echo "a && b" ; cd ../wt && git -C sub commit -m \'msg;ok\' | cat', 'darwin');
  assert.deepEqual(segments, [
    'echo "a && b"',
    'cd ../wt',
    "git -C sub commit -m 'msg;ok'",
    'cat',
  ]);

  assert.deepEqual(tokenizeSegment(`git commit -m "hello \\"world\\"" 'x y'`, null, 'darwin'), [
    'git',
    'commit',
    '-m',
    'hello "world"',
    'x y',
  ]);
});

test('extractGitInvocations tracks cd, -C, and env prefixes', () => {
  const invocations = extractGitInvocations(
    'cd ../wt && MAGA_ALLOW_MAIN_COMMIT=1 git -C nested commit -m "ok"',
    '/tmp/base/main'
  );
  assert.equal(invocations.length, 1);
  assert.equal(invocations[0].targetDir, path.resolve('/tmp/base/wt/nested'));
  assert.equal(invocations[0].subcommand, 'commit');
  assert.deepEqual(invocations[0].subArgs, ['-m', 'ok']);
  assert.equal(invocations[0].env.MAGA_ALLOW_MAIN_COMMIT, '1');
  assert.equal(PROTECTED_BRANCHES.has('main'), true);
});

test('SessionStart enforces Worktree-Only policy on primary checkout and stays quiet inside linked worktrees', () => {
  const repo = createTempRepo('main');
  const wtParent = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-wt-ss-')));
  const wtDir = path.join(wtParent, 'feat-ss');
  try {
    const mainRes = evaluateHookPayload({ hookEventName: 'SessionStart', cwd: repo });
    assert.ok(Array.isArray(mainRes.injectSteps) && mainRes.injectSteps.length === 1);
    assert.match(mainRes.injectSteps[0].systemMessage.systemMessage, /protected branch 'main'/);
    assert.match(mainRes.injectSteps[0].systemMessage.systemMessage, /worktree command|wt\.mjs|git worktree add/);

    // Primary checkout drifted onto feat/demo STILL injects Worktree Policy routing hint; dev integration branch gets specific hint
    git(repo, ['checkout', '-b', 'feat/demo']);
    const driftedRes = evaluateHookPayload({ hookEventName: 'SessionStart', cwd: repo });
    assert.ok(Array.isArray(driftedRes.injectSteps) && driftedRes.injectSteps.length === 1);
    assert.match(driftedRes.injectSteps[0].systemMessage.systemMessage, /on 'feat\/demo'/);

    git(repo, ['checkout', '-b', 'dev']);
    const devSessionRes = evaluateHookPayload({ hookEventName: 'SessionStart', cwd: repo });
    assert.ok(Array.isArray(devSessionRes.injectSteps) && devSessionRes.injectSteps.length === 1);
    assert.match(devSessionRes.injectSteps[0].systemMessage.systemMessage, /integration branch 'dev'/);

    // Linked worktree on a feature branch returns {}
    git(repo, ['checkout', 'main']);
    git(repo, ['worktree', 'add', '-b', 'feat/ss', wtDir, 'main']);
    const wtRes = evaluateHookPayload({ hookEventName: 'SessionStart', cwd: wtDir });
    assert.deepEqual(wtRes, {});

    const outside = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-nongit-')));
    try {
      assert.deepEqual(evaluateHookPayload({ hookEventName: 'SessionStart', cwd: outside }), {});
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  } finally {
    gitResult(repo, ['worktree', 'remove', '--force', wtDir]);
    fs.rmSync(wtParent, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('PreToolUse file edits are blocked in primary checkout (even on feat branch) and allowed in linked worktrees, local-only rules, artifacts, and merges', () => {
  const repo = createTempRepo('main');
  const wtParent = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-wt-')));
  const wtDir = path.join(wtParent, 'feat-wt');
  const artifactDir = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-artifacts-')));

  try {
    // 1. Denied in primary checkout on main for edit_file & write_file (including non-existent nested subdir)
    const editMain = evaluateHookPayload({
      hookEventName: 'PreToolUse',
      cwd: repo,
      artifactDirectoryPath: artifactDir,
      toolCall: { name: 'edit_file', args: { Path: path.join(repo, 'README.md') } },
    });
    assert.equal(editMain.decision, 'deny');
    assert.match(editMain.reason, /protected branch 'main'/);

    const writeNestedMain = evaluateHookPayload({
      hookEventName: 'PreToolUse',
      cwd: repo,
      artifactDirectoryPath: artifactDir,
      toolCall: { name: 'write_file', args: { Path: 'nested/deep/new-file.mjs' } },
    });
    assert.equal(writeNestedMain.decision, 'deny');

    // 2. Allowed in artifactDirectoryPath and local-only excluded files (not tracked AGENTS.md) on primary checkout
    const artifactEdit = evaluateHookPayload({
      hookEventName: 'PreToolUse',
      cwd: repo,
      artifactDirectoryPath: artifactDir,
      toolCall: { name: 'write_file', args: { Path: path.join(artifactDir, 'notes', 'plan.md') } },
    });
    assert.deepEqual(artifactEdit, { decision: 'allow' });

    const trackedAgentsMain = evaluateHookPayload({
      hookEventName: 'PreToolUse',
      cwd: repo,
      toolCall: { name: 'edit_file', args: { Path: path.join(repo, 'AGENTS.md') } },
    });
    assert.equal(trackedAgentsMain.decision, 'deny', 'tracked root AGENTS.md must route through a worktree, not primary main');

    for (const localPath of [
      path.join(repo, 'docs', 'DEVELOPMENT_HISTORY.md'),
      path.join(repo, '.agents', 'skills', 'demo', 'SKILL.md'),
    ]) {
      assert.deepEqual(
        evaluateHookPayload({
          hookEventName: 'PreToolUse',
          cwd: repo,
          toolCall: { name: 'edit_file', args: { Path: localPath } },
        }),
        { decision: 'allow' },
        `expected allow for local-only path: ${localPath}`
      );
    }

    // Anti-tamper rule (Option A): .agents/hooks.json and .agents/hooks/** are DENIED in enforced repos
    for (const tamperedHookPath of [
      path.join(repo, '.agents', 'hooks.json'),
      path.join(repo, '.agents', 'hooks', 'guard-main-branch.mjs'),
    ]) {
      const tamperRes = evaluateHookPayload({
        hookEventName: 'PreToolUse',
        cwd: repo,
        toolCall: { name: 'edit_file', args: { Path: tamperedHookPath } },
      });
      assert.equal(tamperRes.decision, 'deny', `expected deny for hook tamper path: ${tamperedHookPath}`);
    }

    // 3. Allowed inside sibling worktree on feat/wt even when cwd is main
    git(repo, ['worktree', 'add', '-b', 'feat/wt', wtDir, 'main']);
    const wtEdit = evaluateHookPayload({
      hookEventName: 'PreToolUse',
      cwd: repo,
      artifactDirectoryPath: artifactDir,
      toolCall: { name: 'edit_file', args: { Path: path.join(wtDir, 'README.md') } },
    });
    assert.deepEqual(wtEdit, { decision: 'allow' });

    // 4. Primary checkout STILL blocks repo edits even if drifted onto feat/demo or switched to integration branch dev (Worktree-Only Policy)
    git(repo, ['checkout', '-b', 'feat/demo']);
    const featPrimaryEdit = evaluateHookPayload({
      hookEventName: 'PreToolUse',
      cwd: repo,
      toolCall: { name: 'edit_file', args: { Path: path.join(repo, 'README.md') } },
    });
    assert.equal(featPrimaryEdit.decision, 'deny');
    assert.match(featPrimaryEdit.reason, /Worktree Policy/);

    git(repo, ['checkout', '-b', 'dev']);
    const devPrimaryEdit = evaluateHookPayload({
      hookEventName: 'PreToolUse',
      cwd: repo,
      toolCall: { name: 'edit_file', args: { Path: path.join(repo, 'README.md') } },
    });
    assert.equal(devPrimaryEdit.decision, 'deny');
    assert.match(devPrimaryEdit.reason, /Worktree Policy/);
    assert.match(devPrimaryEdit.reason, /integration branch 'dev'/);
    const devPrimaryCommit = evaluateHookPayload({
      hookEventName: 'PreToolUse',
      cwd: repo,
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "blocked on primary dev"' } },
    });
    assert.equal(devPrimaryCommit.decision, 'deny');

    // 5. Allowed on main when MERGE_HEAD exists (merge conflict resolution)
    git(repo, ['checkout', 'main']);
    const ctx = resolveGitContext(repo);
    assert.equal(ctx.branch, 'main');
    assert.equal(ctx.merging, false);
    assert.equal(ctx.isLinkedWorktree, false);
    fs.writeFileSync(path.join(ctx.gitDir, 'MERGE_HEAD'), `${git(repo, ['rev-parse', 'HEAD'])}\n`, 'utf8');
    try {
      const mergeEdit = evaluateHookPayload({
        hookEventName: 'PreToolUse',
        cwd: repo,
        toolCall: { name: 'edit_file', args: { Path: path.join(repo, 'README.md') } },
      });
      assert.deepEqual(mergeEdit, { decision: 'allow' });
    } finally {
      fs.rmSync(path.join(ctx.gitDir, 'MERGE_HEAD'), { force: true });
    }
  } finally {
    gitResult(repo, ['worktree', 'remove', '--force', wtDir]);
    fs.rmSync(wtParent, { recursive: true, force: true });
    fs.rmSync(artifactDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('PreToolUse run_command enforces commit, force-push, and --tags guardrails', () => {
  const repo = createTempRepo('main');
  const wtParent = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-wt-cmd-')));
  const wtDir = path.join(wtParent, 'feat-cmd');

  try {
    git(repo, ['worktree', 'add', '-b', 'feat/cmd', wtDir, 'main']);

    // Denied commits on main
    for (const cmd of ['git commit -m "x"', 'git commit --amend --no-edit']) {
      const res = evaluateHookPayload({
        hookEventName: 'PreToolUse',
        cwd: repo,
        toolCall: { name: 'run_command', args: { CommandLine: cmd } },
      });
      assert.equal(res.decision, 'deny', `expected deny for: ${cmd}`);
    }

    // Allowed commits in feature worktree from main cwd
    for (const cmd of [`git -C ${wtDir} commit -m "x"`, `cd ${wtDir} && git commit -m "x"`]) {
      const res = evaluateHookPayload({
        hookEventName: 'PreToolUse',
        cwd: repo,
        toolCall: { name: 'run_command', args: { CommandLine: cmd } },
      });
      assert.deepEqual(res, { decision: 'allow' }, `expected allow for: ${cmd}`);
    }

    // Allowed commit on main with MAGA_ALLOW_MAIN_COMMIT=1 or MERGE_HEAD
    assert.deepEqual(
      evaluateHookPayload({
        hookEventName: 'PreToolUse',
        cwd: repo,
        toolCall: { name: 'run_command', args: { CommandLine: 'MAGA_ALLOW_MAIN_COMMIT=1 git commit -m "hotfix"' } },
      }),
      { decision: 'allow' }
    );

    const ctx = resolveGitContext(repo);
    fs.writeFileSync(path.join(ctx.gitDir, 'MERGE_HEAD'), `${git(repo, ['rev-parse', 'HEAD'])}\n`, 'utf8');
    try {
      assert.deepEqual(
        evaluateHookPayload({
          hookEventName: 'PreToolUse',
          cwd: repo,
          toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "merge"' } },
        }),
        { decision: 'allow' }
      );
    } finally {
      fs.rmSync(path.join(ctx.gitDir, 'MERGE_HEAD'), { force: true });
    }

    // Simulate remote origin/dev without local refs/heads/dev so DWIM --guess cannot auto-create dev
    git(repo, ['update-ref', 'refs/remotes/origin/dev', 'HEAD']);

    // Denied branch creation / bundled short options / missing local dev / switching in primary checkout (Worktree-Only Policy)
    for (const cmd of [
      'git checkout -b fix/x',
      'git switch -c feat/x',
      'git checkout -b dev',
      'git switch -c dev',
      'git switch -qC dev main',
      'git switch -qc dev',
      'git switch -qd dev',
      'git switch -qt origin/dev',
      'git checkout -qB dev main',
      'git checkout -qb dev',
      'git switch --create=dev',
      'git switch --force-create=dev',
      'git switch dev',
      'git checkout dev',
      'git checkout feat/cmd',
      'git switch feat/cmd',
      'git switch --track origin/feat/cmd',
      'git switch -t origin/feat/cmd',
      'git switch -',
      'git checkout -',
    ]) {
      const res = evaluateHookPayload({
        hookEventName: 'PreToolUse',
        cwd: repo,
        toolCall: { name: 'run_command', args: { CommandLine: cmd } },
      });
      assert.equal(res.decision, 'deny', `expected primary checkout branch-switch deny for: ${cmd}`);
    }

    // Create local dev branch; switching to existing main/dev is now allowed while bundled reset/create flags stay denied
    git(repo, ['branch', 'dev']);
    for (const cmd of ['git switch -qC dev main', 'git checkout -qB dev main']) {
      const res = evaluateHookPayload({
        hookEventName: 'PreToolUse',
        cwd: repo,
        toolCall: { name: 'run_command', args: { CommandLine: cmd } },
      });
      assert.equal(res.decision, 'deny', `expected bundled reset deny even with existing dev: ${cmd}`);
    }

    // Safe non-commit commands and explicit main/dev/restore/worktree commands on primary checkout allowed
    for (const cmd of [
      'git checkout main',
      'git switch main',
      'git checkout -f main',
      'git checkout dev',
      'git switch dev',
      'git switch -q dev',
      'git checkout -- README.md',
      'git checkout HEAD -- README.md',
      'git checkout .',
      `git -C ${wtDir} checkout -b fix/inside-wt`,
      'git worktree add -b fix/x ../wt-x main',
      'MAGA_ALLOW_PRIMARY_CHECKOUT=1 git checkout -b temp/hotfix',
      'git merge --no-ff feat/x',
      'npm test',
      'echo "git commit"',
    ]) {
      assert.deepEqual(
        evaluateHookPayload({
          hookEventName: 'PreToolUse',
          cwd: repo,
          toolCall: { name: 'run_command', args: { CommandLine: cmd } },
        }),
        { decision: 'allow' },
        `expected allow for: ${cmd}`
      );
    }

    // Force-push to main blocked by default; MAGA_ALLOW_LEASE_PUSH=1 unlocks only --force-with-lease (never blind force or branch deletion)
    for (const cmd of [
      'git push --force origin main',
      'git push -f',
      'git push origin +HEAD:main',
      'git push --force-with-lease origin main',
      'git push --delete origin main',
      'git push origin :main',
      'MAGA_ALLOW_LEASE_PUSH=1 git push --force origin main',
      'MAGA_ALLOW_LEASE_PUSH=1 git push -f',
      'MAGA_ALLOW_LEASE_PUSH=1 git push origin +HEAD:main',
      'MAGA_ALLOW_LEASE_PUSH=1 git push --force-with-lease --force origin main',
      'MAGA_ALLOW_LEASE_PUSH=1 git push --delete origin main',
      'MAGA_ALLOW_LEASE_PUSH=1 git push origin :main',
    ]) {
      const res = evaluateHookPayload({
        hookEventName: 'PreToolUse',
        cwd: repo,
        toolCall: { name: 'run_command', args: { CommandLine: cmd } },
      });
      assert.equal(res.decision, 'deny', `expected deny for: ${cmd}`);
    }
    for (const cmd of [
      'MAGA_ALLOW_LEASE_PUSH=1 git push --force-with-lease origin main',
      'MAGA_ALLOW_LEASE_PUSH=1 git push --force-with-lease=main:deadbeef origin main',
    ]) {
      assert.deepEqual(
        evaluateHookPayload({
          hookEventName: 'PreToolUse',
          cwd: repo,
          toolCall: { name: 'run_command', args: { CommandLine: cmd } },
        }),
        { decision: 'allow' },
        `expected allow for: ${cmd}`
      );
    }

    // --tags blocked on any branch; explicit tag allowed
    for (const dir of [repo, wtDir]) {
      const res = evaluateHookPayload({
        hookEventName: 'PreToolUse',
        cwd: dir,
        toolCall: { name: 'run_command', args: { CommandLine: 'git push --tags origin' } },
      });
      assert.equal(res.decision, 'deny');
    }
    assert.deepEqual(
      evaluateHookPayload({
        hookEventName: 'PreToolUse',
        cwd: repo,
        toolCall: { name: 'run_command', args: { CommandLine: 'git push origin v1.2.0' } },
      }),
      { decision: 'allow' }
    );
  } finally {
    gitResult(repo, ['worktree', 'remove', '--force', wtDir]);
    fs.rmSync(wtParent, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('CLI subprocess reads stdin JSON and outputs expected decision JSON without mutating live user state', () => {
  const repo = createTempRepo('main');
  const wtParent = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-wt-sub-')));
  const wtDir = path.join(wtParent, 'feat-subproc');
  const stateDir = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-guard-state-')));
  const subEnv = { ...process.env, ANTI_CLAUDE_STATE_DIR: stateDir };
  const liveEventsPath = path.join(os.homedir(), '.gemini', 'antigravity', 'anti-claude', 'git-workflow-events.json');
  const beforeLiveEvents = fs.existsSync(liveEventsPath) ? fs.readFileSync(liveEventsPath, 'utf8') : null;
  try {
    const denyOut = execFileSync(process.execPath, [HOOK_SCRIPT], {
      input: JSON.stringify({
        hookEventName: 'PreToolUse',
        cwd: repo,
        toolCall: { name: 'edit_file', args: { Path: path.join(repo, 'README.md') } },
      }),
      env: subEnv,
      encoding: 'utf8',
    });
    const denyJson = JSON.parse(denyOut);
    assert.equal(denyJson.decision, 'deny');

    const runAllowOut = execFileSync(process.execPath, [HOOK_SCRIPT], {
      input: JSON.stringify({
        hookEventName: 'PreToolUse',
        cwd: repo,
        toolCall: { name: 'run_command', args: { CommandLine: 'git status' } },
      }),
      env: subEnv,
      encoding: 'utf8',
    });
    assert.deepEqual(JSON.parse(runAllowOut), { decision: 'allow' });

    // Even if primary checkout drifted onto a feature branch, edits inside primary checkout are denied
    git(repo, ['checkout', '-b', 'feat/subproc-primary']);
    const primaryFeatDeny = execFileSync(process.execPath, [HOOK_SCRIPT], {
      input: JSON.stringify({
        hookEventName: 'PreToolUse',
        cwd: repo,
        toolCall: { name: 'edit_file', args: { Path: path.join(repo, 'README.md') } },
      }),
      env: subEnv,
      encoding: 'utf8',
    });
    assert.equal(JSON.parse(primaryFeatDeny).decision, 'deny');

    // Inside linked worktree, edit_file is allowed
    git(repo, ['checkout', 'main']);
    git(repo, ['worktree', 'add', '-b', 'feat/subproc-wt', wtDir, 'main']);
    const allowOut = execFileSync(process.execPath, [HOOK_SCRIPT], {
      input: JSON.stringify({
        hookEventName: 'PreToolUse',
        cwd: repo,
        toolCall: { name: 'edit_file', args: { Path: path.join(wtDir, 'README.md') } },
      }),
      env: subEnv,
      encoding: 'utf8',
    });
    assert.deepEqual(JSON.parse(allowOut), { decision: 'allow' });

    const isolatedEvents = JSON.parse(fs.readFileSync(path.join(stateDir, 'git-workflow-events.json'), 'utf8'));
    assert.equal(isolatedEvents.events.length, 2, 'deny telemetry stays inside isolated ANTI_CLAUDE_STATE_DIR');
    const afterLiveEvents = fs.existsSync(liveEventsPath) ? fs.readFileSync(liveEventsPath, 'utf8') : null;
    assert.equal(afterLiveEvents, beforeLiveEvents, 'live ~/.gemini/antigravity/anti-claude/git-workflow-events.json must stay untouched');
  } finally {
    gitResult(repo, ['worktree', 'remove', '--force', wtDir]);
    fs.rmSync(wtParent, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Git .githooks pre-commit and pre-push enforce branch, merge, force-push, and tag policies', () => {
  const bareOrigin = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-origin-')));
  const repo = createTempRepo('main');

  try {
    execFileSync('git', ['init', '--bare', '-b', 'main', bareOrigin], { stdio: 'ignore' });
    git(repo, ['remote', 'add', 'origin', bareOrigin]);
    git(repo, ['push', '-u', 'origin', 'main']);

    // Activate tracked hooks for this isolated test repo
    git(repo, ['config', 'core.hooksPath', GITHOOKS_DIR]);

    // 1. Direct commit on main rejected
    fs.writeFileSync(path.join(repo, 'README.md'), '# direct edit\n', 'utf8');
    git(repo, ['add', 'README.md']);
    const blockedCommit = gitResult(repo, ['commit', '-m', 'direct on main']);
    assert.notEqual(blockedCommit.status, 0);
    assert.match(blockedCommit.stderr, /MAGA pre-commit/);

    // 2. Override with MAGA_ALLOW_MAIN_COMMIT=1 succeeds
    const overrideCommit = gitResult(repo, ['commit', '-m', 'override on main'], {
      MAGA_ALLOW_MAIN_COMMIT: '1',
    });
    assert.equal(overrideCommit.status, 0, overrideCommit.stderr);

    // 3. Normal fast-forward push to main succeeds
    const ffPush = gitResult(repo, ['push', 'origin', 'main']);
    assert.equal(ffPush.status, 0, ffPush.stderr);

    // 4. Feature branch commit & --no-ff merge into main succeed (including MERGE_HEAD commit)
    git(repo, ['checkout', '-b', 'feat/demo']);
    fs.writeFileSync(path.join(repo, 'feature.txt'), 'feat\n', 'utf8');
    git(repo, ['add', 'feature.txt']);
    const featCommit = gitResult(repo, ['commit', '-m', 'feat demo']);
    assert.equal(featCommit.status, 0, featCommit.stderr);

    git(repo, ['checkout', 'main']);
    const mergeNoCommit = gitResult(repo, ['merge', '--no-ff', '--no-commit', 'feat/demo']);
    assert.equal(mergeNoCommit.status, 0, mergeNoCommit.stderr);
    const mergeCommit = gitResult(repo, ['commit', '-m', 'merge feat/demo']);
    assert.equal(mergeCommit.status, 0, mergeCommit.stderr);
    git(repo, ['push', 'origin', 'main']);

    // 5. Force-push (non-fast-forward) to main rejected
    git(repo, ['reset', '--hard', 'HEAD~1']);
    fs.writeFileSync(path.join(repo, 'diverge.txt'), 'diverged\n', 'utf8');
    git(repo, ['add', 'diverge.txt']);
    git(repo, ['commit', '-m', 'diverged'], { MAGA_ALLOW_MAIN_COMMIT: '1' });
    const forcePush = gitResult(repo, ['push', '--force', 'origin', 'main']);
    assert.notEqual(forcePush.status, 0);
    assert.match(forcePush.stderr, /Non-fast-forward/);

    // Deleting main blocked even with MAGA_ALLOW_LEASE_PUSH=1
    const deletePush = gitResult(repo, ['push', 'origin', ':main']);
    assert.notEqual(deletePush.status, 0);
    assert.match(deletePush.stderr, /Deleting protected branch/);
    const deleteOverridePush = gitResult(repo, ['push', 'origin', ':main'], { MAGA_ALLOW_LEASE_PUSH: '1' });
    assert.notEqual(deleteOverridePush.status, 0);
    assert.match(deleteOverridePush.stderr, /Deleting protected branch/);

    // Explicit MAGA_ALLOW_LEASE_PUSH=1 allows --force-with-lease history consolidation without --no-verify
    const leasePush = gitResult(repo, ['push', '--force-with-lease', 'origin', 'main'], { MAGA_ALLOW_LEASE_PUSH: '1' });
    assert.equal(leasePush.status, 0, leasePush.stderr);

    // Re-sync main with origin before tag checks
    git(repo, ['reset', '--hard', 'origin/main']);

    // 6. Bulk tag push (>=3 tags) rejected; single release tag succeeds
    git(repo, ['tag', 'v2.1.0']);
    git(repo, ['tag', 'v2.2.0']);
    git(repo, ['tag', 'v2.3.0']);
    const bulkTagsPush = gitResult(repo, ['push', '--tags', 'origin']);
    assert.notEqual(bulkTagsPush.status, 0);
    assert.match(bulkTagsPush.stderr, /tags at once is blocked/);

    git(repo, ['tag', '-a', 'v1.2.0', '-m', 'Release v1.2.0']);
    const singleTagPush = gitResult(repo, ['push', 'origin', 'v1.2.0']);
    assert.equal(singleTagPush.status, 0, singleTagPush.stderr);
  } finally {
    fs.rmSync(bareOrigin, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('repository guardrail scripts, permissions, package script, and .gitignore are properly configured', () => {
  for (const name of ['guard-main-branch.mjs', 'guard-stale-merge.mjs', 'guard-release-tag.mjs', 'pre-commit', 'pre-merge-commit', 'pre-push']) {
    const filePath = path.join(GITHOOKS_DIR, name);
    assert.equal(fs.existsSync(filePath), true, `${name} must exist in .githooks/`);
    if (process.platform !== 'win32') {
      assert.notEqual(fs.statSync(filePath).mode & 0o111, 0, `${name} must be executable`);
    }
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(typeof pkg.scripts['setup:hooks'], 'string');
  assert.match(pkg.scripts['setup:hooks'], /(?:core\.hooksPath\s+\.githooks|studio\/setup-hooks\.mjs)/);
  if (pkg.scripts['setup:hooks'].includes('setup-hooks.mjs')) {
    const setupScript = fs.readFileSync(path.join(REPO_ROOT, 'studio', 'setup-hooks.mjs'), 'utf8');
    assert.match(setupScript, /'core\.hooksPath',\s*'\.githooks'/);
  }

  const gitignore = fs.readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8');
  assert.match(gitignore, /^node_modules$/m);
});

test('PreToolUse hook expands $VAR/${VAR} safely across standalone assignments, quotes, prefix env, pipelines, and records worktrees', () => {
  const mainRepo = createTempRepo('main');
  const wtParent = `${mainRepo}-wt`;
  const wtDir = path.join(wtParent, 'feat-vars');
  const fakeHome = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-hook-home-')));
  const stateDir = path.join(fakeHome, '.gemini', 'antigravity', 'anti-claude');

  try {
    fs.mkdirSync(wtParent, { recursive: true });
    git(mainRepo, ['worktree', 'add', '-b', 'feat/vars', '--', wtDir, 'main']);

    // 1. Standalone $VAR & ${VAR} expansion into protected main denies git commit
    const denyVar = evaluateHookPayload({
      hookEventName: 'PreToolUse',
      cwd: wtDir,
      toolCall: {
        name: 'run_command',
        args: { CommandLine: `REPO="${mainRepo}"; cd "$REPO" && git commit -m "blocked"` },
      },
    });
    assert.equal(denyVar.decision, 'deny');

    const denyBrace = evaluateHookPayload({
      hookEventName: 'PreToolUse',
      cwd: wtDir,
      toolCall: {
        name: 'run_command',
        args: { CommandLine: `export REPO="${mainRepo}"; git -C "\${REPO}" commit -m "blocked"` },
      },
    });
    assert.equal(denyBrace.decision, 'deny');

    // 2. Prefix env assignment expands earlier $VAR cleanly without polluting current shellVars
    const denyPrefix = evaluateHookPayload({
      hookEventName: 'PreToolUse',
      cwd: wtDir,
      toolCall: {
        name: 'run_command',
        args: { CommandLine: `REPO="${mainRepo}"; FOO=bar git -C "$REPO" commit -m "blocked"` },
      },
    });
    assert.equal(denyPrefix.decision, 'deny');

    // 3. Single quotes do NOT expand $REPO (stays literal in wtDir)
    const singleQuoteTokens = tokenizeSegment(`git -C '$REPO' status`, new Map([['REPO', mainRepo]]));
    assert.deepEqual(singleQuoteTokens, ['git', '-C', '$REPO', 'status']);

    const singleQuoteInv = extractGitInvocations(
      `REPO="${mainRepo}"; git -C '$REPO' status && git status`,
      wtDir
    );
    assert.equal(singleQuoteInv.length, 2);
    assert.equal(singleQuoteInv[0].targetDir, path.join(wtDir, '$REPO'));
    assert.equal(singleQuoteInv[1].targetDir, wtDir);

    // 4. Pipeline segment isolation: assignment/cd inside pipeline does not leak to outer cwd
    const pipeInv = extractGitInvocations(
      `WT="${mainRepo}" | echo ok; echo ok | cd "${mainRepo}" && git status`,
      wtDir
    );
    assert.equal(pipeInv.length, 1);
    assert.equal(pipeInv[0].targetDir, wtDir);

    // 5. Unknown variable leaves literal token safely
    const unknownTokens = tokenizeSegment(`echo $UNSET_VAR "\${ALSO_UNSET}"`, new Map([['OTHER', '1']]));
    assert.deepEqual(unknownTokens, ['echo', '$UNSET_VAR', '${ALSO_UNSET}']);

    // 6. recordConversationWorktree unit tests: direct cid, artifactDirectoryPath fallback, 30s throttle, protected & invalid skips
    const cidA = 'conv-wt-aaaa1111';
    const wtCtx = resolveGitContext(wtDir);
    assert.ok(wtCtx && wtCtx.branch === 'feat/vars');

    const rec1 = recordConversationWorktree({ conversationId: cidA }, wtCtx, { stateDir });
    assert.equal(rec1.recorded, true);
    const saved1 = JSON.parse(fs.readFileSync(rec1.filePath, 'utf8'));
    assert.equal(saved1.cid, cidA);
    assert.equal(saved1.branch, 'feat/vars');
    assert.equal(saved1.worktreePath, wtDir);
    assert.equal(saved1.repoRoot, mainRepo);
    assert.equal(saved1.source, 'hook');

    // Immediate second call with identical worktree + branch throttled
    const recThrottled = recordConversationWorktree({ conversationId: cidA }, wtCtx, { stateDir });
    assert.equal(recThrottled.recorded, false);
    assert.equal(recThrottled.reason, 'throttled');

    // Expiring mtime > 30s allows re-recording
    const oldDate = new Date(Date.now() - 35_000);
    fs.utimesSync(rec1.filePath, oldDate, oldDate);
    const recAfterExpire = recordConversationWorktree({ conversationId: cidA }, wtCtx, { stateDir });
    assert.equal(recAfterExpire.recorded, true);

    // Fallback to basename(artifactDirectoryPath) when conversationId is omitted
    const cidB = '11112222-3333-4444-8555-666677778888';
    const recFallback = recordConversationWorktree(
      { artifactDirectoryPath: `/tmp/brain/${cidB}` },
      wtCtx,
      { stateDir }
    );
    assert.equal(recFallback.recorded, true);
    assert.equal(recFallback.record.cid, cidB);

    // Skips protected branches, drifted primary checkout (non-linked), and missing/invalid cid
    const mainCtx = resolveGitContext(mainRepo);
    assert.equal(recordConversationWorktree({ conversationId: cidA }, mainCtx, { stateDir }).reason, 'not_worktree');
    git(mainRepo, ['checkout', '-b', 'feat/drifted-primary']);
    const driftedPrimaryCtx = resolveGitContext(mainRepo);
    assert.equal(driftedPrimaryCtx.isLinkedWorktree, false);
    assert.equal(
      recordConversationWorktree({ conversationId: cidA }, driftedPrimaryCtx, { stateDir }).reason,
      'not_linked_worktree'
    );
    git(mainRepo, ['checkout', 'main']);
    assert.equal(recordConversationWorktree({ conversationId: '../bad' }, wtCtx, { stateDir }).reason, 'missing_cid');

    // Read-only `git -C <wtDir> status` executed from primary checkout does NOT hijack or create attribution
    const roCid = 'readonly-inspect-55667788';
    const roOut = execFileSync(process.execPath, [HOOK_SCRIPT], {
      input: JSON.stringify({
        hookEventName: 'PreToolUse',
        conversationId: roCid,
        cwd: mainRepo,
        toolCall: { name: 'run_command', args: { CommandLine: `git -C "${wtDir}" status` } },
      }),
      env: {
        ...process.env,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        APPDATA: path.join(fakeHome, 'AppData', 'Roaming'),
        LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local'),
        ANTI_CLAUDE_STATE_DIR: stateDir,
      },
      encoding: 'utf8',
    });
    assert.deepEqual(JSON.parse(roOut), { decision: 'allow' });
    assert.equal(
      fs.existsSync(path.join(stateDir, 'conv-worktrees', `${roCid}.json`)),
      false,
      'read-only git -C inspection from primary checkout does not hijack conv-worktrees attribution'
    );

    // 7. Subprocess execution records worktree when running allowed command inside worktree
    const subCid = 'subproc-conv-99887766';
    const subOut = execFileSync(process.execPath, [HOOK_SCRIPT], {
      input: JSON.stringify({
        hookEventName: 'PreToolUse',
        conversationId: subCid,
        cwd: mainRepo,
        toolCall: {
          name: 'run_command',
          args: { CommandLine: `WT="${wtDir}"; cd "$WT" && git status` },
        },
      }),
      env: {
        ...process.env,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        APPDATA: path.join(fakeHome, 'AppData', 'Roaming'),
        LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local'),
        ANTI_CLAUDE_STATE_DIR: stateDir,
      },
      encoding: 'utf8',
    });
    assert.deepEqual(JSON.parse(subOut), { decision: 'allow' });
    const subFile = path.join(stateDir, 'conv-worktrees', `${subCid}.json`);
    assert.equal(fs.existsSync(subFile), true, 'subprocess hook writes conv-worktrees/<cid>.json');
    const subSaved = JSON.parse(fs.readFileSync(subFile, 'utf8'));
    assert.equal(subSaved.branch, 'feat/vars');
    assert.equal(subSaved.worktreePath, wtDir);
    assert.equal(subSaved.repoRoot, mainRepo);
  } finally {
    fs.rmSync(wtParent, { recursive: true, force: true });
    fs.rmSync(mainRepo, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('guard-stale-merge blocks stale or diverged origin refs while allowing synced, ahead, local-only, and overridden merges', () => {
  const bareOrigin = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-stale-origin-')));
  const devA = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-stale-deva-')));
  const devB = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-stale-devb-')));

  const setupClone = (dir) => {
    git(dir, ['config', 'user.name', 'MAGA Test']);
    git(dir, ['config', 'user.email', 'test@maga.local']);
    git(dir, ['config', 'core.hooksPath', GITHOOKS_DIR]);
  };

  try {
    execFileSync('git', ['init', '--bare', '-b', 'main', bareOrigin], { stdio: 'ignore' });
    execFileSync('git', ['clone', bareOrigin, devA], { stdio: 'ignore' });
    setupClone(devA);
    git(devA, ['checkout', '-B', 'main']);
    fs.writeFileSync(path.join(devA, 'README.md'), '# origin\n', 'utf8');
    git(devA, ['add', 'README.md']);
    git(devA, ['commit', '-m', 'init main'], { MAGA_ALLOW_MAIN_COMMIT: '1' });
    git(devA, ['push', '-u', 'origin', 'main']);

    // devA pushes feat/shared v1
    git(devA, ['checkout', '-b', 'feat/shared']);
    fs.writeFileSync(path.join(devA, 'shared.txt'), 'v1\n', 'utf8');
    git(devA, ['add', 'shared.txt']);
    git(devA, ['commit', '-m', 'shared v1']);
    git(devA, ['push', '-u', 'origin', 'feat/shared']);

    // devB clones and tracks feat/shared at v1
    execFileSync('git', ['clone', bareOrigin, devB], { stdio: 'ignore' });
    setupClone(devB);
    git(devB, ['checkout', '-b', 'feat/shared', 'origin/feat/shared']);
    git(devB, ['checkout', 'main']);

    // 3. Local branch matches remote -> ALLOWED
    const syncedMerge = gitResult(devB, ['merge', '--no-ff', '-m', 'merge synced feat/shared', 'feat/shared']);
    assert.equal(syncedMerge.status, 0, syncedMerge.stderr);
    git(devB, ['reset', '--hard', 'origin/main']);

    // devA pushes v2 to origin/feat/shared while devB remains stale at v1
    fs.writeFileSync(path.join(devA, 'shared.txt'), 'v1\nv2\n', 'utf8');
    git(devA, ['add', 'shared.txt']);
    git(devA, ['commit', '-m', 'shared v2']);
    git(devA, ['push', 'origin', 'feat/shared']);

    // 1. Remote branch ahead & unfetched locally -> BLOCKED (pre-merge-commit & pre-commit w/ MERGE_HEAD)
    const staleMerge = gitResult(devB, ['merge', '--no-ff', '-m', 'merge stale feat/shared', 'feat/shared']);
    assert.notEqual(staleMerge.status, 0);
    assert.match(staleMerge.stderr, /Blocked stale merge/);
    assert.match(staleMerge.stderr, /feat\/shared/);

    const directUnitBlock = checkStaleMerge({ cwd: devB });
    assert.equal(directUnitBlock.allowed, false);
    assert.equal(directUnitBlock.reason, 'stale_merge');

    const staleCommitRetry = gitResult(devB, ['commit', '-m', 'commit stale merge']);
    assert.notEqual(staleCommitRetry.status, 0);
    assert.match(staleCommitRetry.stderr, /Blocked stale merge/);

    // 6. MAGA_ALLOW_STALE_MERGE=1 override -> ALLOWED
    const overrideMergeCommit = gitResult(devB, ['commit', '-m', 'override stale merge'], {
      MAGA_ALLOW_STALE_MERGE: '1',
    });
    assert.equal(overrideMergeCommit.status, 0, overrideMergeCommit.stderr);
    git(devB, ['reset', '--hard', 'origin/main']);

    // 2. Remote branch diverged -> BLOCKED
    git(devB, ['checkout', 'feat/shared']);
    fs.writeFileSync(path.join(devB, 'diverged.txt'), 'div\n', 'utf8');
    git(devB, ['add', 'diverged.txt']);
    git(devB, ['commit', '-m', 'diverged local commit']);
    git(devB, ['checkout', 'main']);

    const divergedMerge = gitResult(devB, ['merge', '--no-ff', '-m', 'merge diverged', 'feat/shared']);
    assert.notEqual(divergedMerge.status, 0);
    assert.match(divergedMerge.stderr, /Blocked stale merge/);
    git(devB, ['merge', '--abort']);

    // 4. Local branch strictly ahead of remote -> ALLOWED
    git(devB, ['fetch', 'origin']);
    git(devB, ['checkout', 'feat/shared']);
    git(devB, ['reset', '--hard', 'origin/feat/shared']);
    fs.writeFileSync(path.join(devB, 'ahead.txt'), 'v3\n', 'utf8');
    git(devB, ['add', 'ahead.txt']);
    git(devB, ['commit', '-m', 'shared v3 ahead']);
    git(devB, ['checkout', 'main']);

    const aheadMerge = gitResult(devB, ['merge', '--no-ff', '-m', 'merge ahead feat/shared', 'feat/shared']);
    assert.equal(aheadMerge.status, 0, aheadMerge.stderr);
    git(devB, ['reset', '--hard', 'origin/main']);

    // 5. Local-only branch absent from origin -> ALLOWED
    git(devB, ['checkout', '-b', 'feat/local-only']);
    fs.writeFileSync(path.join(devB, 'local.txt'), 'local\n', 'utf8');
    git(devB, ['add', 'local.txt']);
    git(devB, ['commit', '-m', 'local only commit']);
    git(devB, ['checkout', 'main']);

    const localOnlyMerge = gitResult(devB, ['merge', '--no-ff', '-m', 'merge local-only', 'feat/local-only']);
    assert.equal(localOnlyMerge.status, 0, localOnlyMerge.stderr);
  } finally {
    fs.rmSync(bareOrigin, { recursive: true, force: true });
    fs.rmSync(devA, { recursive: true, force: true });
    fs.rmSync(devB, { recursive: true, force: true });
  }
});

test('guard-release-tag blocks v* tag pushes when unmerged remote branches exist (exempts wip/*) and enforces dual-OS GitHub smoke statuses', () => {
  const bareOrigin = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-tag-origin-')));
  const devA = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-tag-deva-')));
  const devB = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-tag-devb-')));

  const setupClone = (dir) => {
    git(dir, ['config', 'user.name', 'MAGA Test']);
    git(dir, ['config', 'user.email', 'test@maga.local']);
    git(dir, ['config', 'core.hooksPath', GITHOOKS_DIR]);
  };

  try {
    execFileSync('git', ['init', '--bare', '-b', 'main', bareOrigin], { stdio: 'ignore' });
    execFileSync('git', ['clone', bareOrigin, devA], { stdio: 'ignore' });
    setupClone(devA);
    git(devA, ['checkout', '-B', 'main']);
    fs.writeFileSync(path.join(devA, 'README.md'), '# init\n', 'utf8');
    git(devA, ['add', 'README.md']);
    git(devA, ['commit', '-m', 'init main'], { MAGA_ALLOW_MAIN_COMMIT: '1' });
    git(devA, ['push', '-u', 'origin', 'main']);

    // Clone devB and create wip/scratch + dev on remote — wip/* and dev must NOT block tag push
    execFileSync('git', ['clone', bareOrigin, devB], { stdio: 'ignore' });
    setupClone(devB);
    git(devA, ['checkout', '-b', 'wip/experiment']);
    fs.writeFileSync(path.join(devA, 'wip.txt'), 'wip\n', 'utf8');
    git(devA, ['add', 'wip.txt']);
    git(devA, ['commit', '-m', 'wip commit']);
    git(devA, ['push', '-u', 'origin', 'wip/experiment']);
    git(devA, ['checkout', 'main']);
    git(devA, ['checkout', '-b', 'dev']);
    fs.writeFileSync(path.join(devA, 'dev.txt'), 'dev\n', 'utf8');
    git(devA, ['add', 'dev.txt']);
    git(devA, ['commit', '-m', 'dev integration commit']);
    git(devA, ['push', '-u', 'origin', 'dev']);

    git(devB, ['tag', '-a', 'v1.6.0', '-m', 'Release v1.6.0']);
    const wipAllowed = gitResult(devB, ['push', 'origin', 'v1.6.0']);
    assert.equal(wipAllowed.status, 0, wipAllowed.stderr);

    // Now devA pushes an unmerged non-wip feature branch to origin
    git(devA, ['checkout', 'main']);
    git(devA, ['checkout', '-b', 'feat/stranded-win-fix']);
    fs.writeFileSync(path.join(devA, 'win.txt'), 'fix\n', 'utf8');
    git(devA, ['add', 'win.txt']);
    git(devA, ['commit', '-m', 'stranded win fix']);
    git(devA, ['push', '-u', 'origin', 'feat/stranded-win-fix']);

    // Pushing v1.6.1 from devB without merging feat/stranded-win-fix is BLOCKED
    git(devB, ['tag', '-a', 'v1.6.1', '-m', 'Release v1.6.1']);
    const blockedTag = gitResult(devB, ['push', 'origin', 'v1.6.1']);
    assert.notEqual(blockedTag.status, 0);
    assert.match(blockedTag.stderr, /Refusing to push release tag 'v1\.6\.1'/);
    assert.match(blockedTag.stderr, /feat\/stranded-win-fix/);

    // Explicit override MAGA_ALLOW_STRANDED_TAG=1 succeeds
    const overrideTag = gitResult(devB, ['push', 'origin', 'v1.6.1'], { MAGA_ALLOW_STRANDED_TAG: '1' });
    assert.equal(overrideTag.status, 0, overrideTag.stderr);

    // Unit-test GitHub Commit Status gate via injected execFile
    const tagSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const commitSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const makeMockExec = ({ statuses, ghError = null } = {}) => (cmd, args) => {
      if (cmd === 'git' && args.includes('rev-parse')) return `${commitSha}\n`;
      if (cmd === 'git' && args.includes('ls-remote')) return `${commitSha}\trefs/heads/main\n`;
      if (cmd === 'gh' && args[0] === 'api') {
        if (ghError) throw new Error(ghError);
        return JSON.stringify({ state: 'pending', statuses });
      }
      return '';
    };

    const parsedLines = parsePrePushLines(`refs/tags/v1.7.0 ${tagSha} refs/tags/v1.7.0 0000000000000000000000000000000000000000\n`);
    assert.equal(parsedLines.length, 1);
    assert.equal(parseTagGuardRepoSlug('https://github.com/Acme/agy-studio.git')?.slug, 'Acme/agy-studio');
    assert.equal(parseTagGuardRepoSlug('git@github.com:Acme/agy-studio.git')?.slug, 'Acme/agy-studio');

    // Missing smoke/win32 -> BLOCKED
    const missingWin = checkReleaseTagPush({
      cwd: devB,
      remoteName: 'origin',
      remoteUrl: 'https://github.com/Acme/agy-studio.git',
      pushedRefs: parsedLines,
      env: {},
      execFile: makeMockExec({
        statuses: [{ context: 'smoke/darwin', state: 'success' }],
      }),
    });
    assert.equal(missingWin.allowed, false);
    assert.equal(missingWin.reason, 'smoke_status_missing');
    assert.match(missingWin.message, /smoke\/win32: missing/);

    // Both smoke/darwin and smoke/win32 success -> ALLOWED
    const bothGreen = checkReleaseTagPush({
      cwd: devB,
      remoteName: 'origin',
      remoteUrl: 'https://github.com/Acme/agy-studio.git',
      pushedRefs: parsedLines,
      env: {},
      execFile: makeMockExec({
        statuses: [
          { context: 'smoke/darwin', state: 'success' },
          { context: 'smoke/win32', state: 'success' },
        ],
      }),
    });
    assert.equal(bothGreen.allowed, true);

    // MAGA_SKIP_SMOKE=1 bypasses smoke gate
    const skipSmoke = checkReleaseTagPush({
      cwd: devB,
      remoteName: 'origin',
      remoteUrl: 'https://github.com/Acme/agy-studio.git',
      pushedRefs: parsedLines,
      env: { MAGA_SKIP_SMOKE: '1' },
      execFile: makeMockExec({ statuses: [] }),
    });
    assert.equal(skipSmoke.allowed, true);

    // gh api failure fails closed by default on GitHub remotes (use MAGA_SKIP_SMOKE=1 to override)
    const ghFailClosed = checkReleaseTagPush({
      cwd: devB,
      remoteName: 'origin',
      remoteUrl: 'https://github.com/Acme/agy-studio.git',
      pushedRefs: parsedLines,
      env: {},
      execFile: makeMockExec({ ghError: 'gh not logged in' }),
    });
    assert.equal(ghFailClosed.allowed, false);
    assert.equal(ghFailClosed.reason, 'smoke_check_unreachable');
    assert.match(ghFailClosed.message, /MAGA_SKIP_SMOKE=1/);

    const ghFailOverride = checkReleaseTagPush({
      cwd: devB,
      remoteName: 'origin',
      remoteUrl: 'https://github.com/Acme/agy-studio.git',
      pushedRefs: parsedLines,
      env: { MAGA_SKIP_SMOKE: '1' },
      execFile: makeMockExec({ ghError: 'gh not logged in' }),
    });
    assert.equal(ghFailOverride.allowed, true);
  } finally {
    fs.rmSync(bareOrigin, { recursive: true, force: true });
    fs.rmSync(devA, { recursive: true, force: true });
    fs.rmSync(devB, { recursive: true, force: true });
  }
});

test('guard-release-tag enforces main-branch ancestry reachability for v* tags (live remote and offline fallback)', () => {
  const bareOrigin = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-tag-main-origin-')));
  const dev = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-tag-main-dev-')));

  try {
    execFileSync('git', ['init', '--bare', '-b', 'main', bareOrigin], { stdio: 'ignore' });
    execFileSync('git', ['clone', bareOrigin, dev], { stdio: 'ignore' });
    git(dev, ['config', 'user.name', 'MAGA Test']);
    git(dev, ['config', 'user.email', 'test@maga.local']);
    git(dev, ['config', 'core.hooksPath', GITHOOKS_DIR]);

    git(dev, ['checkout', '-B', 'main']);
    fs.writeFileSync(path.join(dev, 'README.md'), '# v1\n', 'utf8');
    git(dev, ['add', 'README.md']);
    git(dev, ['commit', '-m', 'main commit 1'], { MAGA_ALLOW_MAIN_COMMIT: '1' });
    const mainCommit1 = git(dev, ['rev-parse', 'HEAD']);

    fs.writeFileSync(path.join(dev, 'README.md'), '# v2\n', 'utf8');
    git(dev, ['add', 'README.md']);
    git(dev, ['commit', '-m', 'main commit 2'], { MAGA_ALLOW_MAIN_COMMIT: '1' });
    git(dev, ['push', '-u', 'origin', 'main']);

    // 1. Tag on unmerged local branch (not pushed to origin) -> BLOCKED
    git(dev, ['checkout', '-b', 'feat/unmerged']);
    fs.writeFileSync(path.join(dev, 'feat.txt'), 'off-main\n', 'utf8');
    git(dev, ['add', 'feat.txt']);
    git(dev, ['commit', '-m', 'off-main commit']);
    git(dev, ['tag', '-a', 'v1.6.2', '-m', 'Off-main v1.6.2']);
    const featTagSha = git(dev, ['rev-parse', 'refs/tags/v1.6.2']);

    const offMainPush = gitResult(dev, ['push', 'origin', 'v1.6.2']);
    assert.notEqual(offMainPush.status, 0);
    assert.match(offMainPush.stderr, /not reachable from origin\/main/);

    // 2. Tag on unrelated orphan branch (simulating non-main historical tag) -> BLOCKED
    git(dev, ['checkout', '--orphan', 'legacy/upstream']);
    fs.writeFileSync(path.join(dev, 'legacy.txt'), 'orphan\n', 'utf8');
    git(dev, ['add', 'legacy.txt']);
    git(dev, ['commit', '-m', 'legacy upstream']);
    git(dev, ['tag', 'v2.9.9']);
    const orphanPush = gitResult(dev, ['push', 'origin', 'v2.9.9']);
    assert.notEqual(orphanPush.status, 0);
    assert.match(orphanPush.stderr, /not reachable from origin\/main/);

    // 3. Tag on local commit on main that hasn't been pushed to origin/main yet -> BLOCKED
    git(dev, ['checkout', 'main']);
    fs.writeFileSync(path.join(dev, 'unpushed.txt'), 'unpushed\n', 'utf8');
    git(dev, ['add', 'unpushed.txt']);
    git(dev, ['commit', '-m', 'unpushed main commit'], { MAGA_ALLOW_MAIN_COMMIT: '1' });
    git(dev, ['tag', '-a', 'v1.6.3', '-m', 'Unpushed v1.6.3']);
    const unpushedMainPush = gitResult(dev, ['push', 'origin', 'v1.6.3']);
    assert.notEqual(unpushedMainPush.status, 0);
    assert.match(unpushedMainPush.stderr, /not reachable from origin\/main/);

    // 4. Tag on historical ancestor of origin/main -> ALLOWED
    git(dev, ['tag', '-a', 'v1.0.1', '-m', 'Ancestor v1.0.1', mainCommit1]);
    const ancestorPush = gitResult(dev, ['push', 'origin', 'v1.0.1']);
    assert.equal(ancestorPush.status, 0, ancestorPush.stderr);

    // 5. Explicit override MAGA_ALLOW_NON_MAIN_TAG=1 -> ALLOWED
    const overridePush = gitResult(dev, ['push', 'origin', 'v1.6.2'], { MAGA_ALLOW_NON_MAIN_TAG: '1' });
    assert.equal(overridePush.status, 0, overridePush.stderr);

    // 6. Offline fallback: still enforces local main ancestry when remote ls-remote fails
    const offlineFailExec = (cmd, args, opts) => {
      if (cmd === 'git' && args.includes('ls-remote')) {
        throw new Error('offline');
      }
      return execFileSync(cmd, args, opts);
    };
    const offlineBlocked = checkReleaseTagPush({
      cwd: dev,
      remoteName: 'origin',
      remoteUrl: bareOrigin,
      pushedRefs: parsePrePushLines(`refs/tags/v2.9.9 ${git(dev, ['rev-parse', 'refs/tags/v2.9.9'])} refs/tags/v2.9.9 0000000000000000000000000000000000000000\n`),
      env: {},
      execFile: offlineFailExec,
    });
    assert.equal(offlineBlocked.allowed, false);
    assert.equal(offlineBlocked.reason, 'tag_not_on_main');
    assert.ok(offlineBlocked.warnings.some((w) => w.includes('proceeding offline')));

    const offlineAllowed = checkReleaseTagPush({
      cwd: dev,
      remoteName: 'origin',
      remoteUrl: bareOrigin,
      pushedRefs: parsePrePushLines(`refs/tags/v1.0.1 ${git(dev, ['rev-parse', 'refs/tags/v1.0.1'])} refs/tags/v1.0.1 0000000000000000000000000000000000000000\n`),
      env: {},
      execFile: offlineFailExec,
    });
    assert.equal(offlineAllowed.allowed, true);
    assert.ok(offlineAllowed.warnings.some((w) => w.includes('proceeding offline')));

    // 7. Remote origin/main missing from local objects -> fails closed with main_ref_not_fetched
    const unfetchedMainRes = checkReleaseTagPush({
      cwd: dev,
      remoteName: 'origin',
      remoteUrl: bareOrigin,
      pushedRefs: parsePrePushLines(`refs/tags/v1.6.2 ${featTagSha} refs/tags/v1.6.2 0000000000000000000000000000000000000000\n`),
      env: {},
      execFile: (cmd, args, opts) => {
        if (cmd === 'git' && args.includes('ls-remote')) {
          return 'cccccccccccccccccccccccccccccccccccccccc\trefs/heads/main\n';
        }
        return execFileSync(cmd, args, opts);
      },
    });
    assert.equal(unfetchedMainRes.allowed, false);
    assert.equal(unfetchedMainRes.reason, 'main_ref_not_fetched');
  } finally {
    fs.rmSync(bareOrigin, { recursive: true, force: true });
    fs.rmSync(dev, { recursive: true, force: true });
  }
});

test('guard-release-tag blocks legacy upstream package names (even in main ancestry) and package.json version mismatches', () => {
  const bareOrigin = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-tag-pkg-origin-')));
  const dev = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-tag-pkg-dev-')));

  try {
    execFileSync('git', ['init', '--bare', '-b', 'main', bareOrigin], { stdio: 'ignore' });
    execFileSync('git', ['clone', bareOrigin, dev], { stdio: 'ignore' });
    git(dev, ['config', 'user.name', 'MAGA Test']);
    git(dev, ['config', 'user.email', 'test@maga.local']);
    git(dev, ['config', 'core.hooksPath', GITHOOKS_DIR]);

    // Ancestor commit with legacy upstream package name "anti-claude" v3.1.5
    git(dev, ['checkout', '-B', 'main']);
    fs.writeFileSync(path.join(dev, 'package.json'), JSON.stringify({ name: 'anti-claude', version: '3.1.5' }) + '\n');
    git(dev, ['add', 'package.json']);
    git(dev, ['commit', '-m', 'upstream v3.1.5'], { MAGA_ALLOW_MAIN_COMMIT: '1' });
    git(dev, ['tag', 'v3.1.5']);

    // AGY Studio main advances to agy-studio 2.0.0-rc.1 (v3.1.5 remains an ancestor of main!)
    fs.writeFileSync(path.join(dev, 'package.json'), JSON.stringify({ name: 'agy-studio', version: '2.0.0-rc.1' }) + '\n');
    git(dev, ['add', 'package.json']);
    git(dev, ['commit', '-m', 'agy-studio 2.0.0-rc.1'], { MAGA_ALLOW_MAIN_COMMIT: '1' });
    git(dev, ['push', '-u', 'origin', 'main']);

    // 1. Pushing legacy upstream tag v3.1.5 is BLOCKED even though it is an ancestor of origin/main
    const legacyPush = gitResult(dev, ['push', 'origin', 'v3.1.5'], { MAGA_SKIP_SMOKE: '1' });
    assert.notEqual(legacyPush.status, 0);
    assert.match(legacyPush.stderr, /package\.json name is 'anti-claude', expected 'agy-studio'/);

    // 2. Pushing a tag whose version does not match package.json at HEAD is BLOCKED
    git(dev, ['tag', '-a', 'v2.0.0', '-m', 'Mismatched v2.0.0']);
    const versionMismatchPush = gitResult(dev, ['push', 'origin', 'v2.0.0']);
    assert.notEqual(versionMismatchPush.status, 0);
    assert.match(versionMismatchPush.stderr, /package\.json version is '2\.0\.0-rc\.1', expected '2\.0\.0'/);

    // 3. Pushing matching tag v2.0.0-rc.1 on agy-studio 2.0.0-rc.1 SUCCEEDS
    git(dev, ['tag', '-a', 'v2.0.0-rc.1', '-m', 'Release v2.0.0-rc.1']);
    const validPush = gitResult(dev, ['push', 'origin', 'v2.0.0-rc.1']);
    assert.equal(validPush.status, 0, validPush.stderr);

    // 4. Explicit override MAGA_ALLOW_TAG_MISMATCH=1 succeeds
    const overridePush = gitResult(dev, ['push', 'origin', 'v2.0.0'], { MAGA_ALLOW_TAG_MISMATCH: '1' });
    assert.equal(overridePush.status, 0, overridePush.stderr);
  } finally {
    fs.rmSync(bareOrigin, { recursive: true, force: true });
    fs.rmSync(dev, { recursive: true, force: true });
  }
});

test('studio/smoke-live evaluates doctor + CDP invariants across OSes and formats GitHub Commit Status payloads', () => {
  assert.equal(parseSmokeRepoSlug('https://github.com/Acme/agy-studio.git')?.slug, 'Acme/agy-studio');
  assert.equal(parseSmokeRepoSlug('ssh://git@github.com/Acme/agy-studio.git')?.slug, 'Acme/agy-studio');
  assert.equal(parseSmokeRepoSlug('/tmp/local-bare'), null);
  assert.equal(resolveSmokeContext('darwin'), 'smoke/darwin');
  assert.equal(resolveSmokeContext('win32'), 'smoke/win32');

  const sha = '1234567890abcdef1234567890abcdef12345678';
  const doctorReport = {
    ok: true, cdpStatus: 'ready', daemonAlignedWithDeploy: true, deployedFrom: { sha, dirty: false },
  };
  const value = { observerCount: 1, isUsingKernel: true, ownHasCount: 0, detectedTopBarPx: 0, winTopBarCssPx: 0 };
  const evaluate = (opts = {}) => evaluateLiveSmokeResult({
    platform: 'darwin', targetSha: sha, doctorReport, cdpResult: { ok: true, value }, ...opts,
  });
  const okDarwin = evaluate();
  assert.equal(okDarwin.ok, true);
  assert.deepEqual(okDarwin.failures, []);
  assert.ok(okDarwin.description.length <= 140);

  const win = (detectedTopBarPx, winTopBarCssPx, extra = {}) => evaluate({
    platform: 'win32', cdpResult: { ok: true, value: { ...value, detectedTopBarPx, winTopBarCssPx, ...extra } },
  });
  const missingBar = win(0, 0);
  assert.equal(missingBar.ok, false);
  assert.equal(missingBar.checks.winTopBarDetected, false);
  assert.equal(missingBar.checks.winTopBarAligned, false);
  assert.deepEqual(missingBar.failures, ['win_top_bar_not_detected']);
  assert.deepEqual(win(30, 0).failures, ['win_top_bar_mismatch(css=0px,detected=30px)']);
  assert.equal(win(30, 30).ok, true);
  assert.equal(win(0, 0, { hasFramelessWinControls: true }).ok, true);
  assert.deepEqual(
    win(0, 30, { hasFramelessWinControls: true }).failures,
    ['win_top_bar_mismatch(css=30px,detected=0px)']
  );
  const disconnected = evaluate({ platform: 'win32', cdpResult: { ok: false, error: 'offline' } });
  assert.deepEqual(disconnected.failures, ['cdp_probe_failed(offline)']);

  const unknownDaemon = evaluate({ doctorReport: { ...doctorReport, daemonAlignedWithDeploy: undefined } });
  assert.equal(unknownDaemon.ok, false);
  assert.deepEqual(unknownDaemon.failures, ['daemon_split_brain']);

  const shaMismatch = evaluate({
    doctorReport: { ...doctorReport, deployedFrom: { sha: 'fedcba0987654321fedcba0987654321fedcba09', dirty: false } },
  });
  assert.equal(shaMismatch.ok, false);
  assert.ok(shaMismatch.failures.some(f => f.includes('deployed_sha_mismatch')));
  const missingDeploy = { doctorReport: { ...doctorReport, deployedFrom: null } };
  const shaMissing = evaluate(missingDeploy);
  assert.equal(shaMissing.ok, false);
  assert.ok(shaMissing.failures.includes('deployed_sha_missing'));
  assert.equal(evaluate({ ...missingDeploy, allowShaMismatch: true }).ok, true);

  // postGitHubCommitStatus truncates description <= 140 chars
  let capturedArgs = null;
  postGitHubCommitStatus({
    slug: 'Acme/agy-studio',
    sha,
    context: 'smoke/darwin',
    state: 'success',
    description: 'x'.repeat(200),
    execFile: (cmd, args) => {
      assert.equal(cmd, 'gh');
      capturedArgs = args;
      return '{"state":"success"}';
    },
  });
  const descFlag = capturedArgs.find((a) => a.startsWith('description='));
  assert.ok(descFlag);
  assert.equal(descFlag.slice('description='.length).length, 140);
});

test('local repo guardrail scopes forcedPolicy strictly to owning repo and never leaks onto foreign repos', () => {
  const ownRepo = createTempRepo('main');
  const foreignRepo = createTempRepo('main');
  const wtParent = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-own-wt-')));
  const ownWt = path.join(wtParent, 'feat-own');
  const stateDir = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-scope-state-')));
  const localHookDir = path.join(ownRepo, '.agents', 'hooks');
  const localHookScript = path.join(localHookDir, 'guard-main-branch.mjs');
  const gitGuardUrl = new URL('../../studio/plugin/maga-git-workflow/hooks/git-guard.mjs', import.meta.url).href;
  const githookUrl = new URL('../../.githooks/guard-main-branch.mjs', import.meta.url).href;

  try {
    git(ownRepo, ['worktree', 'add', '-b', 'feat/own', ownWt, 'main']);
    const localOpts = {
      isLocalRepoHook: true,
      forcedPolicy: MAGA_FORCED_POLICY,
      localRepoRoot: ownRepo,
    };

    // 1. Owning repo primary checkout remains strictly enforced
    const ownEditDeny = evaluateHookPayloadWithOptions(
      {
        hookEventName: 'PreToolUse',
        cwd: ownRepo,
        toolCall: { name: 'edit_file', args: { Path: path.join(ownRepo, 'README.md') } },
      },
      localOpts
    );
    assert.equal(ownEditDeny.decision, 'deny');
    assert.match(ownEditDeny.reason, /worktree command|wt\.mjs|git worktree add/);

    // 2. Owning repo linked sibling worktree is allowed
    const ownWtAllow = evaluateHookPayloadWithOptions(
      {
        hookEventName: 'PreToolUse',
        cwd: ownRepo,
        toolCall: { name: 'edit_file', args: { Path: path.join(ownWt, 'README.md') } },
      },
      localOpts
    );
    assert.deepEqual(ownWtAllow, { decision: 'allow' });

    // 3. Foreign repo edits, branch checkout, commit & SessionStart are NOT hijacked by owning repo's forcedPolicy
    const foreignEdit = evaluateHookPayloadWithOptions(
      {
        hookEventName: 'PreToolUse',
        cwd: ownRepo,
        toolCall: { name: 'edit_file', args: { Path: path.join(foreignRepo, 'README.md') } },
      },
      localOpts
    );
    assert.deepEqual(foreignEdit, { decision: 'allow' });

    const foreignCheckout = evaluateHookPayloadWithOptions(
      {
        hookEventName: 'PreToolUse',
        cwd: ownRepo,
        toolCall: { name: 'run_command', args: { CommandLine: `cd "${foreignRepo}" && git checkout -b fix/demo` } },
      },
      localOpts
    );
    assert.deepEqual(foreignCheckout, { decision: 'allow' });

    const foreignSession = evaluateHookPayloadWithOptions(
      {
        hookEventName: 'SessionStart',
        cwd: foreignRepo,
      },
      localOpts
    );
    assert.deepEqual(foreignSession, {});

    // 4. Chained command touching foreign repo AND owning repo still blocks owning repo violation
    const mixedCmd = evaluateHookPayloadWithOptions(
      {
        hookEventName: 'PreToolUse',
        cwd: ownRepo,
        toolCall: {
          name: 'run_command',
          args: { CommandLine: `git -C "${foreignRepo}" checkout -b fix/ok && git -C "${ownRepo}" commit --allow-empty -m "bad"` },
        },
      },
      localOpts
    );
    assert.equal(mixedCmd.decision, 'deny');

    // 5. Real subprocess execution via <ownRepo>/.agents/hooks/guard-main-branch.mjs auto-scopes via hook path
    fs.mkdirSync(localHookDir, { recursive: true });
    fs.writeFileSync(
      localHookScript,
      `import { MAGA_FORCED_POLICY } from ${JSON.stringify(githookUrl)};\n` +
        `import { runGuardCli } from ${JSON.stringify(gitGuardUrl)};\n` +
        `runGuardCli({ isLocalRepoHook: true, forcedPolicy: MAGA_FORCED_POLICY });\n`,
      'utf8'
    );
    const subEnv = { ...process.env, ANTI_CLAUDE_STATE_DIR: stateDir };
    const subForeign = JSON.parse(
      execFileSync(process.execPath, [localHookScript], {
        input: JSON.stringify({
          hookEventName: 'PreToolUse',
          cwd: ownRepo,
          toolCall: { name: 'run_command', args: { CommandLine: `git -C "${foreignRepo}" checkout -b fix/sub` } },
        }),
        env: subEnv,
        encoding: 'utf8',
      })
    );
    assert.deepEqual(subForeign, { decision: 'allow' });

    const subOwn = JSON.parse(
      execFileSync(process.execPath, [localHookScript], {
        input: JSON.stringify({
          hookEventName: 'PreToolUse',
          cwd: ownRepo,
          toolCall: { name: 'run_command', args: { CommandLine: `git -C "${ownRepo}" checkout -b fix/sub` } },
        }),
        env: subEnv,
        encoding: 'utf8',
      })
    );
    assert.equal(subOwn.decision, 'deny');
  } finally {
    gitResult(ownRepo, ['worktree', 'remove', '--force', ownWt]);
    fs.rmSync(wtParent, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(ownRepo, { recursive: true, force: true });
    fs.rmSync(foreignRepo, { recursive: true, force: true });
  }
});

test('resolveGitContextDetailed fs fast-path matches git rev-parse/symbolic-ref and hooks lazy-load heavy modules', () => {
  const root = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-fs-parity-')));
  const gitOut = (dir, args) => execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8', timeout: 2000, windowsHide: true, env: gitExecEnv(), stdio: ['ignore', 'pipe', 'pipe'],
  });
  const refResolve = (dirPath) => {
    const { existingDir, hasGitHint, gitHintRoot, isBareHint } = findNearestGitCandidateDir(dirPath);
    if (!existingDir || !hasGitHint) return { ctx: null, error: null, hasGitHint: false, gitHintRoot: '', isBareHint: false };
    let out = '';
    try { out = gitOut(existingDir, ['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir']); }
    catch (err) { return { ctx: null, error: `git rev-parse failed (${String(err?.message || 'error').split('\n')[0]})`, hasGitHint: true, gitHintRoot, isBareHint }; }
    const [topRaw, gitRaw, commonRaw] = out.trim().split(/\r?\n/);
    const topLevel = getRealPathPreserveCase(topRaw.trim()), gitDir = getRealPathPreserveCase(path.resolve(existingDir, gitRaw.trim()));
    const commonDir = getRealPathPreserveCase(path.resolve(existingDir, commonRaw.trim())), commonDirKey = normalizePolicyKey(commonDir);
    const isLinkedWorktree = normalizePolicyKey(gitDir) !== commonDirKey, mainRoot = path.basename(commonDir) === '.git' ? path.dirname(commonDir) : topLevel;
    let branch = null, detached = false;
    try { branch = gitOut(existingDir, ['symbolic-ref', '--short', 'HEAD']).trim() || null; } catch { detached = true; }
    return { ctx: { topLevel, gitDir, commonDir, commonDirKey, mainRoot, branch, detached, merging: fs.existsSync(path.join(gitDir, 'MERGE_HEAD')), isLinkedWorktree }, error: null, hasGitHint: true };
  };
  const mainRepo = createTempRepo('main'), detachedRepo = createTempRepo('main'), bareConfigRepo = createTempRepo('main');
  try {
    const wtDir = path.join(root, 'wt-parity'), unbornRepo = path.join(root, 'unborn'), sepDir = path.join(root, 'sep.git'), sepRepo = path.join(root, 'sep-repo'), bareRepo = path.join(root, 'bare.git'), nonGit = path.join(root, 'non-git');
    git(mainRepo, ['worktree', 'add', '-b', 'feat/parity', wtDir, 'main']);
    git(detachedRepo, ['checkout', '--detach', 'HEAD']);
    git(bareConfigRepo, ['config', 'core.bare', 'true']);
    for (const d of [unbornRepo, sepRepo, nonGit, path.join(mainRepo, 'src')]) fs.mkdirSync(d, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'unborn-main'], { cwd: unbornRepo });
    execFileSync('git', ['init', '-q', '-b', 'sep-main', '--separate-git-dir', sepDir], { cwd: sepRepo });
    execFileSync('git', ['init', '-q', '--bare', bareRepo]);
    const wtSymlinkDir = path.join(wtDir, 'link-to-main-src');
    fs.symlinkSync(path.join(mainRepo, 'src'), wtSymlinkDir, process.platform === 'win32' ? 'junction' : 'dir');
    for (const dir of [mainRepo, wtDir, wtSymlinkDir, detachedRepo, unbornRepo, sepRepo, bareRepo, bareConfigRepo, nonGit, path.join(mainRepo, '.git')]) {
      assert.deepEqual(resolveGitContextDetailed(dir), refResolve(dir), `parity mismatch for ${dir}`);
    }
    assert.equal(resolveGitContextDetailed(wtSymlinkDir).ctx?.topLevel, getRealPathPreserveCase(mainRepo));

    const traceUrls = (rel, fnName, payload, optsArg = {}) => {
      const loader = 'let p;export function initialize(d){p=d.port;}export async function resolve(s,c,n){const r=await n(s,c);p.postMessage(r.url);return r;}';
      const driver = `import m from 'node:module';const l=[];const{port1,port2}=new MessageChannel();port1.on('message',u=>l.push(u));port1.unref();m.register('data:text/javascript,'+encodeURIComponent(${JSON.stringify(loader)}),{data:{port:port2},transferList:[port2]});const mod=await import(${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, rel)).href)});await mod[${JSON.stringify(fnName)}](${JSON.stringify(payload)},${JSON.stringify(optsArg)});await new Promise(r=>setTimeout(r,15));process.stdout.write(JSON.stringify([...new Set(l)])+'\\n');`;
      return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', driver], { encoding: 'utf8' }).trim().split('\n').pop());
    };
    assert.equal(traceUrls('studio/plugin/maga-codex/hooks/codex-claim.mjs', 'evaluateCodexClaimHookAsync', {
      hookEventName: 'PreToolUse', conversationId: 'conv-lazy', toolCall: { name: 'call_mcp_tool', args: { ServerName: 'other', ToolName: 'noop', Arguments: {} } },
    }).some((u) => u.includes('core.gen.mjs')), false);
    assert.equal(traceUrls('studio/plugin/maga-opus-gate/hooks/gate-check.mjs', 'evaluateHookEventAsync', {
      hookEventName: 'PreToolUse', conversationId: 'conv-lazy', toolCall: { name: 'read_file', args: { Path: '/tmp/x' } },
    }).some((u) => u.includes('proposal-builder.mjs')), false);

    const childPrefs = path.join(root, 'child-prefs.json');
    fs.writeFileSync(childPrefs, JSON.stringify({ opusGateMode: 'off', fleetDelegationEnabled: true }), 'utf8');
    const childOpts = { studioPrefsFile: childPrefs, stateDir: root, pluginDataDir: root, conversationsDir: root, fleetEnabled: true };
    for (const tc of [{ name: 'manage_task', args: { Action: 'list' } }, { name: 'send_message', args: { Message: 'ok' } }, { name: 'edit_file', args: { Path: path.join(root, 'a.txt') } }]) {
      const urls = traceUrls('studio/plugin/maga-opus-gate/hooks/gate-check.mjs', 'evaluateHookEventAsync', {
        hookEventName: 'PreToolUse', conversationId: 'child-1', parentConversationId: 'parent-1', isSubagent: true, toolCall: tc,
      }, childOpts);
      assert.ok(urls.some((u) => u.includes('/hooks/roles/subagent-wait.mjs')), `child ${tc.name} must dispatch subagent-wait`);
    }
  } finally {
    for (const d of [mainRepo, detachedRepo, bareConfigRepo, root]) fs.rmSync(d, { recursive: true, force: true });
  }
});
