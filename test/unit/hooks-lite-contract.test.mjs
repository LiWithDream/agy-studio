import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { resolveGitContextDetailed } from '../../core/shared/git-workflow-core.mjs';
import { getRealPathPreserveCase, normalizePolicyKey } from '../../core/shared/git-paths.mjs';
import { evaluateHookEvent as evaluateAnchorHook } from '../../studio/plugin/maga-anchors/hooks/anchor-guard.mjs';
import { evaluateCodexClaimHookAsync } from '../../studio/plugin/maga-codex/hooks/codex-claim.mjs';
import { evaluateHookPayloadWithOptions as evaluateGitGuard } from '../../studio/plugin/maga-git-workflow/hooks/git-guard.mjs';
import { evaluateHookEvent as evaluateGateHook } from '../../studio/plugin/maga-opus-gate/hooks/gate-check.mjs';

const SYNTH_OID = '0123456789abcdef0123456789abcdef01234567';

function createPureFsGitFixtures(root) {
  const realRoot = getRealPathPreserveCase(root);

  // 1. Standard repo on main
  const mainRepo = path.join(realRoot, 'main-repo');
  const mainGitDir = path.join(mainRepo, '.git');
  fs.mkdirSync(path.join(mainGitDir, 'objects'), { recursive: true });
  fs.mkdirSync(path.join(mainRepo, 'src', 'nested'), { recursive: true });
  fs.writeFileSync(path.join(mainGitDir, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  fs.writeFileSync(path.join(mainRepo, 'README.md'), 'hello\n', 'utf8');

  // 2. Linked worktree on feat/wt-branch
  const wtDir = path.join(realRoot, 'wt-feat');
  const wtGitDir = path.join(mainGitDir, 'worktrees', 'wt-feat');
  fs.mkdirSync(wtGitDir, { recursive: true });
  fs.mkdirSync(path.join(wtDir, 'pkg', 'a'), { recursive: true });
  fs.writeFileSync(path.join(wtDir, '.git'), `gitdir: ${wtGitDir}\n`, 'utf8');
  fs.writeFileSync(path.join(wtGitDir, 'HEAD'), 'ref: refs/heads/feat/wt-branch\n', 'utf8');
  fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n', 'utf8');
  fs.writeFileSync(path.join(wtGitDir, 'gitdir'), `${path.join(wtDir, '.git')}\n`, 'utf8');

  // 3. Detached HEAD repo
  const detachedRepo = path.join(realRoot, 'detached-repo');
  fs.mkdirSync(path.join(detachedRepo, '.git', 'objects'), { recursive: true });
  fs.writeFileSync(path.join(detachedRepo, '.git', 'HEAD'), `${SYNTH_OID}\n`, 'utf8');

  // 4. Unborn branch repo (no refs/heads/unborn-main file yet)
  const unbornRepo = path.join(realRoot, 'unborn-repo');
  fs.mkdirSync(path.join(unbornRepo, '.git', 'objects'), { recursive: true });
  fs.writeFileSync(path.join(unbornRepo, '.git', 'HEAD'), 'ref: refs/heads/unborn-main\n', 'utf8');

  // 5. Separate git dir repo (.git pointer file, no commondir)
  const sepGitDir = path.join(realRoot, 'sep-git-dir.git');
  const sepRepo = path.join(realRoot, 'sep-repo');
  fs.mkdirSync(path.join(sepGitDir, 'objects'), { recursive: true });
  fs.mkdirSync(sepRepo, { recursive: true });
  fs.writeFileSync(path.join(sepGitDir, 'HEAD'), 'ref: refs/heads/sep-branch\n', 'utf8');
  fs.writeFileSync(path.join(sepRepo, '.git'), `gitdir: ${sepGitDir}\n`, 'utf8');

  // 6. Submodule repo (.git pointer file to ../.git/modules/sub, no commondir)
  const superRepo = path.join(realRoot, 'super-repo');
  const subModuleGitDir = path.join(superRepo, '.git', 'modules', 'sub');
  const subWorkDir = path.join(superRepo, 'sub');
  fs.mkdirSync(path.join(superRepo, '.git', 'objects'), { recursive: true });
  fs.mkdirSync(path.join(subModuleGitDir, 'objects'), { recursive: true });
  fs.mkdirSync(subWorkDir, { recursive: true });
  fs.writeFileSync(path.join(superRepo, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  fs.writeFileSync(path.join(subModuleGitDir, 'HEAD'), 'ref: refs/heads/sub-main\n', 'utf8');
  fs.writeFileSync(path.join(subWorkDir, '.git'), 'gitdir: ../.git/modules/sub\n', 'utf8');

  // 7. Merging repo (MERGE_HEAD present)
  const mergingRepo = path.join(realRoot, 'merging-repo');
  fs.mkdirSync(path.join(mergingRepo, '.git', 'objects'), { recursive: true });
  fs.writeFileSync(path.join(mergingRepo, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  fs.writeFileSync(path.join(mergingRepo, '.git', 'MERGE_HEAD'), `${SYNTH_OID}\n`, 'utf8');

  // 8. Non-git directory
  const nonGitDir = path.join(realRoot, 'non-git');
  fs.mkdirSync(nonGitDir, { recursive: true });

  return {
    mainRepo,
    mainGitDir,
    mainSubdir: path.join(mainRepo, 'src', 'nested'),
    wtDir,
    wtGitDir,
    wtSubdir: path.join(wtDir, 'pkg', 'a'),
    detachedRepo,
    unbornRepo,
    sepRepo,
    sepGitDir,
    subWorkDir,
    subModuleGitDir,
    mergingRepo,
    nonGitDir,
  };
}

test('resolveGitContextDetailed pure-fs fast-path resolves all repo layouts with zero git spawns', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hooks-lite-unit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fx = createPureFsGitFixtures(root);
  const savedPath = process.env.PATH;
  try {
    // Clearing PATH guarantees any accidental git subprocess spawn fails.
    process.env.PATH = '';

    const mainRes = resolveGitContextDetailed(fx.mainSubdir);
    assert.equal(mainRes.error, null);
    assert.deepEqual(mainRes.ctx, {
      topLevel: fx.mainRepo,
      gitDir: fx.mainGitDir,
      commonDir: fx.mainGitDir,
      commonDirKey: normalizePolicyKey(fx.mainGitDir),
      mainRoot: fx.mainRepo,
      branch: 'main',
      detached: false,
      merging: false,
      isLinkedWorktree: false,
    });

    const wtRes = resolveGitContextDetailed(fx.wtSubdir);
    assert.equal(wtRes.error, null);
    assert.deepEqual(wtRes.ctx, {
      topLevel: fx.wtDir,
      gitDir: fx.wtGitDir,
      commonDir: fx.mainGitDir,
      commonDirKey: normalizePolicyKey(fx.mainGitDir),
      mainRoot: fx.mainRepo,
      branch: 'feat/wt-branch',
      detached: false,
      merging: false,
      isLinkedWorktree: true,
    });

    const detRes = resolveGitContextDetailed(fx.detachedRepo);
    assert.equal(detRes.error, null);
    assert.equal(detRes.ctx.branch, null);
    assert.equal(detRes.ctx.detached, true);
    assert.equal(detRes.ctx.isLinkedWorktree, false);

    const unbornRes = resolveGitContextDetailed(fx.unbornRepo);
    assert.equal(unbornRes.error, null);
    assert.equal(unbornRes.ctx.branch, 'unborn-main');
    assert.equal(unbornRes.ctx.detached, false);

    const sepRes = resolveGitContextDetailed(fx.sepRepo);
    assert.equal(sepRes.error, null);
    assert.equal(sepRes.ctx.gitDir, fx.sepGitDir);
    assert.equal(sepRes.ctx.commonDir, fx.sepGitDir);
    assert.equal(sepRes.ctx.mainRoot, fx.sepRepo);
    assert.equal(sepRes.ctx.isLinkedWorktree, false);

    const subRes = resolveGitContextDetailed(fx.subWorkDir);
    assert.equal(subRes.error, null);
    assert.equal(subRes.ctx.gitDir, fx.subModuleGitDir);
    assert.equal(subRes.ctx.commonDir, fx.subModuleGitDir);
    assert.equal(subRes.ctx.isLinkedWorktree, false);
    assert.equal(subRes.ctx.branch, 'sub-main');

    const mergeRes = resolveGitContextDetailed(fx.mergingRepo);
    assert.equal(mergeRes.error, null);
    assert.equal(mergeRes.ctx.merging, true);

    const nonGitRes = resolveGitContextDetailed(fx.nonGitDir);
    assert.equal(nonGitRes.ctx, null);
    assert.equal(nonGitRes.hasGitHint, false);
  } finally {
    process.env.PATH = savedPath;
  }
});

test('200+ diverse hook payloads produce byte-identical stdout across git-guard, codex-claim, gate-check, anchor-guard', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hooks-lite-200-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fx = createPureFsGitFixtures(root);
  const stateDir = path.join(root, 'state');
  const pluginDataDir = path.join(root, 'plugin-data');
  const prefsFile = path.join(stateDir, 'studio-prefs.json');
  const policyFile = path.join(stateDir, 'git-workflow-policy.json');
  const conversationsDir = path.join(root, 'conversations');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(pluginDataDir, { recursive: true });
  fs.mkdirSync(conversationsDir, { recursive: true });

  const mainKey = resolveGitContextDetailed(fx.mainRepo).ctx.commonDirKey;
  fs.writeFileSync(prefsFile, JSON.stringify({ opusGateMode: 'off', deterministicLocksEnabled: true }), 'utf8');
  fs.writeFileSync(policyFile, JSON.stringify({
    schema: 1,
    defaultMode: 'observe',
    blockForcePushProtected: true,
    projects: { [mainKey]: { mode: 'worktree-only' } },
  }), 'utf8');

  const envDirs = [
    { name: 'main', dir: fx.mainRepo, blockedEditOnMain: true },
    { name: 'wt', dir: fx.wtDir, blockedEditOnMain: false },
    { name: 'detached', dir: fx.detachedRepo, blockedEditOnMain: false },
    { name: 'unborn', dir: fx.unbornRepo, blockedEditOnMain: false },
    { name: 'submodule', dir: fx.subWorkDir, blockedEditOnMain: false },
    { name: 'sep', dir: fx.sepRepo, blockedEditOnMain: false },
    { name: 'nongit', dir: fx.nonGitDir, blockedEditOnMain: false },
  ];

  const editTools = ['edit_file', 'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content'];
  const commands = ['ls -la', 'git status', 'git diff --stat', 'echo ok', 'node -v'];
  const cases = [];

  for (const env of envDirs) {
    const sampleFile = path.join(env.dir, 'sample.txt');

    for (const tool of editTools) {
      const args = tool === 'write_to_file' || tool === 'replace_file_content' || tool === 'multi_replace_file_content'
        ? { TargetFile: sampleFile }
        : { Path: sampleFile };
      cases.push({
        hook: 'git-guard',
        payload: { hookEventName: 'PreToolUse', conversationId: 'conv-lite-1', cwd: env.dir, toolCall: { name: tool, args } },
        check: (res) => {
          if (env.blockedEditOnMain) assert.equal(res.decision, 'deny');
          else assert.equal(`${JSON.stringify(res)}\n`, '{"decision":"allow"}\n');
        },
      });
    }

    for (const cmd of commands) {
      cases.push({
        hook: 'git-guard',
        payload: { hookEventName: 'PreToolUse', conversationId: 'conv-lite-1', cwd: env.dir, toolCall: { name: 'run_command', args: { CommandLine: cmd } } },
        check: (res) => assert.equal(`${JSON.stringify(res)}\n`, '{"decision":"allow"}\n'),
      });
    }

    for (const tool of editTools) {
      cases.push({
        hook: 'anchor-guard',
        payload: { hookEventName: 'PreToolUse', conversationId: 'conv-lite-1', cwd: env.dir, toolCall: { name: tool, args: { Path: sampleFile } } },
        check: (res) => assert.equal(`${JSON.stringify(res)}\n`, '{"decision":"allow"}\n'),
      });
    }

    for (const cmd of commands) {
      cases.push({
        hook: 'anchor-guard',
        payload: { hookEventName: 'PreToolUse', conversationId: 'conv-lite-1', cwd: env.dir, toolCall: { name: 'run_command', args: { CommandLine: cmd } } },
        check: (res) => assert.equal(`${JSON.stringify(res)}\n`, '{"decision":"allow"}\n'),
      });
    }

    cases.push(
      {
        hook: 'anchor-guard',
        payload: { hookEventName: 'Stop', conversationId: 'conv-lite-1', cwd: env.dir },
        check: (res) => assert.equal(`${JSON.stringify(res)}\n`, '{}\n'),
      },
      {
        hook: 'anchor-guard',
        payload: { hookEventName: 'PreInvocation', conversationId: 'conv-lite-1', cwd: env.dir },
        check: (res) => assert.equal(`${JSON.stringify(res)}\n`, '{}\n'),
      },
      {
        hook: 'anchor-guard',
        payload: { hookEventName: 'PostToolUse', conversationId: 'conv-lite-1', cwd: env.dir, toolCall: { name: 'edit_file', args: { Path: sampleFile } }, toolResult: { ok: true } },
        check: (res) => assert.equal(`${JSON.stringify(res)}\n`, '{}\n'),
      },
      {
        hook: 'anchor-guard',
        payload: { hookEventName: 'PreToolUse', conversationId: 'conv-lite-1', cwd: env.dir, toolCall: { name: 'read_file', args: { Path: sampleFile } } },
        check: (res) => assert.equal(`${JSON.stringify(res)}\n`, '{"decision":"allow"}\n'),
      },
      {
        hook: 'gate-check',
        payload: { hookEventName: 'PreToolUse', conversationId: 'conv-lite-1', cwd: env.dir, toolCall: { name: 'edit_file', args: { Path: sampleFile } } },
        check: (res) => assert.equal(`${JSON.stringify(res)}\n`, '{"decision":"allow"}\n'),
      },
      {
        hook: 'gate-check',
        payload: { hookEventName: 'PreToolUse', conversationId: 'conv-lite-1', cwd: env.dir, toolCall: { name: 'read_file', args: { Path: sampleFile } } },
        check: (res) => assert.equal(`${JSON.stringify(res)}\n`, '{"decision":"allow"}\n'),
      },
      {
        hook: 'gate-check',
        payload: { hookEventName: 'PostToolUse', conversationId: 'conv-lite-1', cwd: env.dir, toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } },
        check: (res) => assert.equal(`${JSON.stringify(res)}\n`, '{}\n'),
      },
      {
        hook: 'gate-check',
        payload: { hookEventName: 'Stop', conversationId: 'conv-lite-1', cwd: env.dir },
        check: (res) => assert.equal(`${JSON.stringify(res)}\n`, '{}\n'),
      },
      {
        hook: 'gate-check',
        payload: { hookEventName: 'PreInvocation', conversationId: 'conv-lite-1', cwd: env.dir },
        check: (res) => assert.equal(`${JSON.stringify(res)}\n`, '{}\n'),
      },
      {
        hook: 'codex-claim',
        payload: { hookEventName: 'PreToolUse', conversationId: 'conv-lite-1', cwd: env.dir, toolCall: { name: 'call_mcp_tool', args: { ServerName: 'other', ToolName: 'noop', Arguments: {} } } },
        check: (res) => assert.equal(`${JSON.stringify(res)}\n`, '{"decision":"allow"}\n'),
      },
      {
        hook: 'codex-claim',
        payload: { hookEventName: 'PreToolUse', conversationId: 'conv-lite-1', cwd: env.dir, toolCall: { name: 'mcp_maga-codex_maga-codex_codex_review', args: { cwd: env.dir, prompt: 'review' } } },
        check: (res) => assert.equal(`${JSON.stringify(res)}\n`, '{"decision":"allow"}\n'),
      },
    );
  }

  assert.ok(cases.length >= 200, `Expected >= 200 contract cases, got ${cases.length}`);

  const commonOpts = { stateDir, pluginDataDir, prefsFile, studioPrefsFile: prefsFile, policyFile, conversationsDir };
  for (const c of cases) {
    let res;
    if (c.hook === 'git-guard') res = evaluateGitGuard(c.payload, commonOpts);
    else if (c.hook === 'anchor-guard') res = await evaluateAnchorHook(c.payload, commonOpts);
    else if (c.hook === 'gate-check') res = evaluateGateHook(c.payload, commonOpts);
    else if (c.hook === 'codex-claim') res = await evaluateCodexClaimHookAsync(c.payload, commonOpts);
    c.check(res);
  }
});

test('gate-check preserves child subagent-wait dispatch on manage_task, send_message, and edit_file when opusGateMode is off', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hooks-lite-child-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateDir = path.join(root, 'state');
  const pluginDataDir = path.join(root, 'plugin-data');
  const prefsFile = path.join(stateDir, 'studio-prefs.json');
  const conversationsDir = path.join(root, 'conversations');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(pluginDataDir, { recursive: true });
  fs.mkdirSync(conversationsDir, { recursive: true });
  fs.writeFileSync(prefsFile, JSON.stringify({ opusGateMode: 'off', fleetDelegationEnabled: true }), 'utf8');

  const opts = { stateDir, pluginDataDir, prefsFile, studioPrefsFile: prefsFile, conversationsDir, fleetEnabled: true };
  const childBase = { hookEventName: 'PreToolUse', conversationId: 'child-conv-1', parentConversationId: 'parent-conv-1', isSubagent: true, cwd: root };

  // Child manage_task & edit_file pass through subagent-wait cleanly (not prematurely dropped)
  assert.deepEqual(evaluateGateHook({ ...childBase, toolCall: { name: 'manage_task', args: { Action: 'list' } } }, opts), { decision: 'allow' });
  assert.deepEqual(evaluateGateHook({ ...childBase, toolCall: { name: 'edit_file', args: { Path: path.join(root, 'a.txt') } } }, opts), { decision: 'allow' });
  // Child send_message under cap allows; over cap denies via subagent-wait
  assert.deepEqual(evaluateGateHook({ ...childBase, toolCall: { name: 'send_message', args: { Message: 'ok' } } }, opts), { decision: 'allow' });
  const overCap = evaluateGateHook({ ...childBase, toolCall: { name: 'send_message', args: { Message: 'x'.repeat(6200) } } }, opts);
  assert.equal(overCap.decision, 'deny');
});
