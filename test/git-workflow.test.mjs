import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..');
const realpathNative = fs.realpathSync.native || fs.realpathSync;
const GLOBAL_GUARD_SCRIPT = path.join(REPO_ROOT, 'studio', 'plugin', 'maga-git-workflow', 'hooks', 'git-guard.mjs');
const WT_UNIVERSAL_CLI = path.join(REPO_ROOT, 'studio', 'plugin', 'maga-git-workflow', 'bin', 'wt.mjs');

const {
  evaluateHookPayloadWithOptions,
  hasValidLocalGuardrail,
  recordGuardDenyEvent,
  resolveGitContext,
} = await import(pathToFileURL(GLOBAL_GUARD_SCRIPT).href);

const {
  normalizePolicyKey,
} = await import(pathToFileURL(path.join(REPO_ROOT, 'studio', 'plugin', 'maga-git-workflow', 'lib', 'worktree-core.mjs')).href);

const {
  GIT_WORKFLOW_PLUGIN_FILES,
  getProjectWorkflowPolicyBadgeAsync,
  handleGitWorkflowRpc,
  isGitWorkflowPluginInstalled,
  loadGitWorkflowPolicy,
  setGitWorkflowPolicy,
  syncGitWorkflowPlugin,
  verifyGitWorkflowHookNodeRuntime,
} = await import(pathToFileURL(path.join(REPO_ROOT, 'studio', 'daemon', 'git-workflow-service.mjs')).href);

function git(cwd, args, extraEnv = {}) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createTempRepo(branch = 'main', withInitialCommit = true) {
  const dir = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-wf-repo-')));
  execFileSync('git', ['init', '-b', branch, dir], { stdio: 'ignore' });
  git(dir, ['config', 'user.name', 'MAGA Test']);
  git(dir, ['config', 'user.email', 'test@maga.local']);
  if (withInitialCommit) {
    fs.writeFileSync(path.join(dir, 'README.md'), '# Repo\n', 'utf8');
    git(dir, ['add', 'README.md']);
    git(dir, ['commit', '-m', 'init']);
  }
  return dir;
}

function writePolicy(stateDir, doc) {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'git-workflow-policy.json'), `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
}

function createNativeProj(nativeProjectsDir, name, dirPath) {
  fs.mkdirSync(nativeProjectsDir, { recursive: true });
  fs.writeFileSync(
    path.join(nativeProjectsDir, `${name}.json`),
    JSON.stringify({
      name,
      projectResources: { resources: [{ gitFolder: { folderUri: pathToFileURL(dirPath).href } }] },
    }),
    'utf8'
  );
}

test('global git-guard enforces 3 tiers (observe, protect-main, worktree-only), unborn HEAD, origin/HEAD, and detached bisect override', () => {
  const repo = createTempRepo('main', true);
  const unbornRepo = createTempRepo('main', false);
  const trunkRepo = createTempRepo('trunk', true);
  const wtParent = `${repo}-wt`;
  const wtDir = path.join(wtParent, 'feat-one');
  const tmpRoot = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-wf-env-')));
  const stateDir = path.join(tmpRoot, 'state');
  const pluginsDir = path.join(tmpRoot, 'plugins');

  try {
    fs.mkdirSync(wtParent, { recursive: true });
    git(repo, ['worktree', 'add', '-b', 'feat/one', '--', wtDir, 'main']);
    const repoCtx = resolveGitContext(repo);

    // Tier 0 (observe default): silent SessionStart, allows main edit/commit, blocks force-push, records linked worktree
    assert.deepEqual(
      evaluateHookPayloadWithOptions({ hookEventName: 'SessionStart', cwd: repo }, { stateDir, pluginsDir }),
      {}
    );
    assert.deepEqual(
      evaluateHookPayloadWithOptions(
        { hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'edit_file', args: { Path: path.join(repo, 'README.md') } } },
        { stateDir, pluginsDir }
      ),
      { decision: 'allow' }
    );
    assert.equal(
      evaluateHookPayloadWithOptions(
        { hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'run_command', args: { CommandLine: 'git push --force origin main' } } },
        { stateDir, pluginsDir }
      ).decision,
      'deny'
    );

    // Tier 1 (protect-main): blocks edits/commits on main, allows branch creation, allows unborn HEAD initial commit
    writePolicy(stateDir, {
      schema: 1,
      defaultMode: 'observe',
      blockForcePushProtected: true,
      blockPushTags: false,
      projects: {
        [repoCtx.commonDirKey]: { mode: 'protect-main', displayRoot: repo, commonDir: repoCtx.commonDir },
        [normalizePolicyKey(path.join(unbornRepo, '.git'))]: { mode: 'protect-main', displayRoot: unbornRepo },
      },
    });

    const ssProtect = evaluateHookPayloadWithOptions({ hookEventName: 'SessionStart', cwd: repo }, { stateDir, pluginsDir });
    assert.match(ssProtect.injectSteps?.[0]?.systemMessage?.systemMessage || '', /protect-main/);
    assert.equal(
      evaluateHookPayloadWithOptions(
        { hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'edit_file', args: { Path: path.join(repo, 'README.md') } } },
        { stateDir, pluginsDir }
      ).decision,
      'deny'
    );
    assert.deepEqual(
      evaluateHookPayloadWithOptions(
        { hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'run_command', args: { CommandLine: 'git checkout -b feat/local' } } },
        { stateDir, pluginsDir }
      ),
      { decision: 'allow' }
    );
    // Unborn HEAD (0 commits) allows initial edit & commit cleanly
    assert.deepEqual(
      evaluateHookPayloadWithOptions(
        { hookEventName: 'PreToolUse', cwd: unbornRepo, toolCall: { name: 'write_file', args: { Path: path.join(unbornRepo, 'init.txt') } } },
        { stateDir, pluginsDir }
      ),
      { decision: 'allow' }
    );
    assert.deepEqual(
      evaluateHookPayloadWithOptions(
        { hookEventName: 'PreToolUse', cwd: unbornRepo, toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "first"' } } },
        { stateDir, pluginsDir }
      ),
      { decision: 'allow' }
    );

    // Auto-detected origin/HEAD (`trunk`) is protected when policy resolves `protect-main`
    const trunkCtx = resolveGitContext(trunkRepo);
    fs.mkdirSync(path.join(trunkCtx.commonDir, 'refs', 'remotes', 'origin'), { recursive: true });
    fs.writeFileSync(path.join(trunkCtx.commonDir, 'refs', 'remotes', 'origin', 'HEAD'), 'ref: refs/remotes/origin/trunk\n', 'utf8');
    writePolicy(stateDir, {
      schema: 1,
      defaultMode: 'observe',
      blockForcePushProtected: true,
      projects: { [trunkCtx.commonDirKey]: { mode: 'protect-main', displayRoot: trunkRepo } },
    });
    assert.equal(
      evaluateHookPayloadWithOptions(
        { hookEventName: 'PreToolUse', cwd: trunkRepo, toolCall: { name: 'edit_file', args: { Path: path.join(trunkRepo, 'README.md') } } },
        { stateDir, pluginsDir }
      ).decision,
      'deny'
    );

    // Tier 2 (worktree-only): primary checkout locked even on detached HEAD (git bisect allowed via MAGA_ALLOW_PRIMARY_CHECKOUT=1)
    writePolicy(stateDir, {
      schema: 1,
      defaultMode: 'observe',
      blockForcePushProtected: true,
      projects: { [repoCtx.commonDirKey]: { mode: 'worktree-only', displayRoot: repo } },
    });
    const detachedPrimaryDeny = evaluateHookPayloadWithOptions(
      { hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'run_command', args: { CommandLine: 'git checkout --detach HEAD' } } },
      { stateDir, pluginsDir }
    );
    assert.equal(detachedPrimaryDeny.decision, 'deny');
    assert.match(detachedPrimaryDeny.reason, /MAGA_ALLOW_PRIMARY_CHECKOUT=1/);
    assert.deepEqual(
      evaluateHookPayloadWithOptions(
        { hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'run_command', args: { CommandLine: 'MAGA_ALLOW_PRIMARY_CHECKOUT=1 git checkout --detach HEAD' } } },
        { stateDir, pluginsDir }
      ),
      { decision: 'allow' }
    );
    // Linked worktree edits allowed
    assert.deepEqual(
      evaluateHookPayloadWithOptions(
        { hookEventName: 'PreToolUse', cwd: wtDir, toolCall: { name: 'edit_file', args: { Path: path.join(wtDir, 'README.md') } } },
        { stateDir, pluginsDir }
      ),
      { decision: 'allow' }
    );
  } finally {
    fs.rmSync(wtParent, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(unbornRepo, { recursive: true, force: true });
    fs.rmSync(trunkRepo, { recursive: true, force: true });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Local Worktree-Only guidance uses the documented command and portable worktree tools', (t) => {
  const repo = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-hint-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  git(repo, ['init', '-b', 'main']);
  const result = evaluateHookPayloadWithOptions({ hookEventName: 'SessionStart', cwd: repo }, {
    isLocalRepoHook: true,
    localRepoRoot: repo,
    forcedPolicy: { mode: 'worktree-only', protectedBranches: ['main'] },
    stateDir: repo,
  });
  const guidance = result.injectSteps[0].systemMessage.systemMessage;
  assert.match(guidance, /repo's documented worktree command/);
  assert.match(guidance, /maga-git-workflow[\\/]bin[\\/]wt\.mjs"? \/ git worktree add/);
});

test('self-tampering, anti-forgery defer check, submodule separation, parser hardening, args.Cwd, and deny ring buffer', () => {
  const mainRepo = createTempRepo('main', true);
  const subSource = createTempRepo('main', true);
  const tmpRoot = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-wf-sec-')));
  const stateDir = path.join(tmpRoot, 'state');
  const pluginsDir = path.join(tmpRoot, 'plugins');

  try {
    const installedPluginFile = path.join(pluginsDir, 'maga-git-workflow', 'hooks', 'git-guard.mjs');
    const policyFile = path.join(stateDir, 'git-workflow-policy.json');
    fs.mkdirSync(path.dirname(installedPluginFile), { recursive: true });
    fs.writeFileSync(installedPluginFile, '// live\n', 'utf8');

    // 1. Even in `observe`, agent CANNOT edit policy file or live installed plugin dir
    for (const forbidden of [policyFile, `${policyFile}.tmp`, installedPluginFile]) {
      const res = evaluateHookPayloadWithOptions(
        { hookEventName: 'PreToolUse', cwd: mainRepo, toolCall: { name: 'write_file', args: { Path: forbidden } } },
        { stateDir, pluginsDir }
      );
      assert.equal(res.decision, 'deny', `must deny self-tamper path: ${forbidden}`);
    }

    // Wait: MAGA source files inside a repo worktree ARE allowed in observe/linked-wt (distinct from pluginsDir)
    const devSourcePath = path.join(mainRepo, 'studio', 'plugin', 'maga-git-workflow', 'hooks', 'git-guard.mjs');
    assert.deepEqual(
      evaluateHookPayloadWithOptions(
        { hookEventName: 'PreToolUse', cwd: mainRepo, toolCall: { name: 'write_file', args: { Path: devSourcePath } } },
        { stateDir, pluginsDir }
      ),
      { decision: 'allow' }
    );

    // 2. Anti-forgery defer check: genuine local guardrail defers; forged `/bin/true` or missing engine import stays enforced!
    const mainCtx = resolveGitContext(mainRepo);
    writePolicy(stateDir, {
      schema: 1,
      defaultMode: 'observe',
      blockForcePushProtected: true,
      projects: { [mainCtx.commonDirKey]: { mode: 'protect-main', displayRoot: mainRepo } },
    });

    // Forged pointing outside `.agents/hooks/`
    fs.mkdirSync(path.join(mainRepo, '.agents', 'hooks'), { recursive: true });
    fs.writeFileSync(
      path.join(mainRepo, '.agents', 'hooks.json'),
      JSON.stringify({ 'maga-git-guardrail': { PreToolUse: [{ hooks: [{ command: '/usr/bin/true' }] }] } }),
      'utf8'
    );
    assert.equal(hasValidLocalGuardrail(mainRepo), false);
    assert.equal(
      evaluateHookPayloadWithOptions(
        { hookEventName: 'PreToolUse', cwd: mainRepo, toolCall: { name: 'edit_file', args: { Path: path.join(mainRepo, 'README.md') } } },
        { stateDir, pluginsDir }
      ).decision,
      'deny',
      'forged /usr/bin/true defer marker must NOT bypass enforcement'
    );

    // Forged script inside `.agents/hooks/` without canonical engine import
    fs.writeFileSync(
      path.join(mainRepo, '.agents', 'hooks.json'),
      JSON.stringify({ 'maga-git-guardrail': { PreToolUse: [{ hooks: [{ command: 'node ./hooks/noop.mjs' }] }] } }),
      'utf8'
    );
    fs.writeFileSync(path.join(mainRepo, '.agents', 'hooks', 'noop.mjs'), 'console.log("{decision:\\"allow\\"}")\n', 'utf8');
    assert.equal(hasValidLocalGuardrail(mainRepo), false);

    // Valid local guardrail importing canonical engine passes hasValidLocalGuardrail -> global hook defers on normal repo files
    fs.writeFileSync(
      path.join(mainRepo, '.agents', 'hooks', 'noop.mjs'),
      "import '../studio/plugin/maga-git-workflow/hooks/git-guard.mjs';\n",
      'utf8'
    );
    assert.equal(hasValidLocalGuardrail(mainRepo), true);
    assert.deepEqual(
      evaluateHookPayloadWithOptions(
        { hookEventName: 'PreToolUse', cwd: mainRepo, toolCall: { name: 'edit_file', args: { Path: path.join(mainRepo, 'README.md') } } },
        { stateDir, pluginsDir }
      ),
      { decision: 'allow' }
    );
    // P2-3: Even when local guardrail exists, tampering `.agents/hooks.json` or `.agents/hooks/**` is DENIED before deferring!
    for (const hookTarget of [
      path.join(mainRepo, '.agents', 'hooks.json'),
      path.join(mainRepo, '.agents', 'hooks', 'noop.mjs'),
    ]) {
      assert.equal(
        evaluateHookPayloadWithOptions(
          { hookEventName: 'PreToolUse', cwd: mainRepo, toolCall: { name: 'edit_file', args: { Path: hookTarget } } },
          { stateDir, pluginsDir }
        ).decision,
        'deny',
        `hooks tamper must deny before defer: ${hookTarget}`
      );
    }
    // P1-2: Non-git shell self-tamper commands denied BEFORE `\\bgit\\b` hot-path & BEFORE defer
    for (const cmd of [
      `echo '{}' > "${policyFile}"`,
      `tee "${policyFile}.tmp" < /dev/null`,
      `rm -rf "${path.join(pluginsDir, 'maga-git-workflow')}"`,
      `cat <<'EOF' > "${path.join(mainRepo, '.agents', 'hooks', 'forged.mjs')}"\nimport '../studio/plugin/maga-git-workflow/hooks/git-guard.mjs';\nEOF`,
      `echo '{}' > "${path.join(mainRepo, '.agents', 'hooks.json')}"`,
      `cp /tmp/x.json "${path.join(mainRepo, '.agents', 'hooks.json')}"`,
    ]) {
      assert.equal(
        evaluateHookPayloadWithOptions(
          { hookEventName: 'PreToolUse', cwd: mainRepo, toolCall: { name: 'run_command', args: { CommandLine: cmd } } },
          { stateDir, pluginsDir }
        ).decision,
        'deny',
        `shell tamper must be denied: ${cmd}`
      );
    }
    // Benign read-only shell commands referencing policy/plugin/hooks remain allowed
    for (const safeCmd of [
      `cat "${policyFile}"`,
      `cat "${path.join(mainRepo, '.agents', 'hooks.json')}" 2>/dev/null`,
      `ls -la "${path.join(pluginsDir, 'maga-git-workflow')}"`,
    ]) {
      assert.deepEqual(
        evaluateHookPayloadWithOptions(
          { hookEventName: 'PreToolUse', cwd: mainRepo, toolCall: { name: 'run_command', args: { CommandLine: safeCmd } } },
          { stateDir, pluginsDir }
        ),
        { decision: 'allow' },
        `read-only shell command must stay allowed: ${safeCmd}`
      );
    }
    // P1-3: No-workspace hook execution (cwd omitted while process.cwd() === installed plugin dir) must not false-positive
    const prevCwd = process.cwd();
    try {
      process.chdir(path.join(pluginsDir, 'maga-git-workflow'));
      const nonPluginTarget = path.join(tmpRoot, 'safe-file.txt');
      for (const okNoWsCmd of [
        `rm "${nonPluginTarget}"`,
        `Set-Location "${mainRepo}"; git checkout -- README.md`,
      ]) {
        assert.deepEqual(
          evaluateHookPayloadWithOptions(
            { hookEventName: 'PreToolUse', toolCall: { name: 'run_command', args: { CommandLine: okNoWsCmd } } },
            { stateDir, pluginsDir }
          ),
          { decision: 'allow' },
          `no-workspace command outside plugin dir must stay allowed: ${okNoWsCmd}`
        );
      }
      assert.equal(
        evaluateHookPayloadWithOptions(
          {
            hookEventName: 'PreToolUse',
            toolCall: { name: 'run_command', args: { CommandLine: `echo '{}' > "${policyFile}"` } },
          },
          { stateDir, pluginsDir }
        ).decision,
        'deny',
        'explicit policy tamper must still be denied in no-workspace chat'
      );

      const pluginDir = path.join(pluginsDir, 'maga-git-workflow');
      assert.equal(
        evaluateHookPayloadWithOptions(
          {
            hookEventName: 'PreToolUse',
            cwd: tmpRoot,
            toolCall: { name: 'run_command', args: { CommandLine: `Set-Location "${pluginDir}"; rm plugin.json` } },
          },
          { stateDir, pluginsDir, platform: 'win32' }
        ).decision,
        'deny',
        'Set-Location into installed plugin dir followed by rm must be denied'
      );
      assert.deepEqual(
        evaluateHookPayloadWithOptions(
          {
            hookEventName: 'PreToolUse',
            cwd: pluginDir,
            toolCall: { name: 'run_command', args: { CommandLine: `Set-Location -Path "${tmpRoot}"; rm safe.txt` } },
          },
          { stateDir, pluginsDir, platform: 'win32' }
        ),
        { decision: 'allow' },
        'Set-Location -Path leaving plugin dir before mutating safe path must stay allowed'
      );
    } finally {
      process.chdir(prevCwd);
    }

    fs.rmSync(path.join(mainRepo, '.agents'), { recursive: true, force: true });

    // P2-1: Deep subdirectory under broken .git hint fails closed using repo gitHintRoot, not subdir path
    const brokenRepo = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-wf-broken-')));
    try {
      fs.mkdirSync(path.join(brokenRepo, '.git'), { recursive: true });
      fs.mkdirSync(path.join(brokenRepo, 'src', 'deep'), { recursive: true });
      writePolicy(stateDir, {
        schema: 1,
        defaultMode: 'observe',
        blockForcePushProtected: true,
        projects: { [normalizePolicyKey(path.join(brokenRepo, '.git'))]: { mode: 'protect-main', displayRoot: brokenRepo } },
      });
      assert.equal(
        evaluateHookPayloadWithOptions(
          {
            hookEventName: 'PreToolUse',
            cwd: brokenRepo,
            toolCall: { name: 'edit_file', args: { Path: path.join(brokenRepo, 'src', 'deep', 'app.mjs') } },
          },
          { stateDir, pluginsDir }
        ).decision,
        'deny',
        'deep subdir rev-parse failure must resolve gitHintRoot to enforced repo'
      );
    } finally {
      fs.rmSync(brokenRepo, { recursive: true, force: true });
    }

    // 3. Submodule checkout has `.git` file, MUST report `isLinkedWorktree === false`
    execFileSync('git', ['-C', mainRepo, '-c', 'protocol.file.allow=always', 'submodule', 'add', subSource, 'vendor/sub'], {
      stdio: 'ignore',
    });
    const subCtx = resolveGitContext(path.join(mainRepo, 'vendor', 'sub'));
    assert.ok(subCtx);
    assert.equal(fs.lstatSync(path.join(mainRepo, 'vendor', 'sub', '.git')).isFile(), true);
    assert.equal(subCtx.isLinkedWorktree, false, 'submodule is NOT misclassified as a linked worktree');

    // 4. Parser hardening & multi-workspace args.Cwd
    for (const cmd of [
      '(git push -f origin main)',
      '{ git push --force origin main; }',
      'sudo git push -f origin main',
      'bash -c "git push --force origin main"',
    ]) {
      const res = evaluateHookPayloadWithOptions(
        { hookEventName: 'PreToolUse', cwd: tmpRoot, toolCall: { name: 'run_command', args: { Cwd: mainRepo, CommandLine: cmd } } },
        { stateDir, pluginsDir }
      );
      assert.equal(res.decision, 'deny', `parser must catch: ${cmd}`);
    }

    // 5. Subprocess hook writes deny ring buffer ONLY on deny (never on allow), capped at 200
    const cid = 'conv-ring-123456';
    const allowOut = execFileSync(process.execPath, [GLOBAL_GUARD_SCRIPT], {
      input: JSON.stringify({
        hookEventName: 'PreToolUse',
        conversationId: cid,
        cwd: mainRepo,
        toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } },
      }),
      env: { ...process.env, ANTI_CLAUDE_STATE_DIR: stateDir, ANTI_CLAUDE_PLUGINS_DIR: pluginsDir },
      encoding: 'utf8',
    });
    assert.deepEqual(JSON.parse(allowOut), { decision: 'allow' });
    const eventsPath = path.join(stateDir, 'git-workflow-events.json');
    assert.equal(fs.existsSync(eventsPath), false, 'allow hot path does not write events file');

    for (let i = 0; i < 205; i += 1) {
      recordGuardDenyEvent({ cid, repo: mainRepo, mode: 'protect-main', tool: 'edit_file', reason: `err-${i}` }, { stateDir });
    }
    const savedEvents = JSON.parse(fs.readFileSync(eventsPath, 'utf8'));
    assert.equal(savedEvents.events.length, 200, 'events ring buffer capped at 200');
    assert.equal(savedEvents.events[0].reason, 'err-5');
    assert.equal(savedEvents.events[199].reason, 'err-204');

    // P2-2: Concurrent lock on events file does not overwrite existing events when lock is held
    const evLockPath = `${eventsPath}.lock`;
    fs.writeFileSync(evLockPath, '99999:held\n', 'utf8');
    try {
      assert.equal(
        recordGuardDenyEvent({ cid, repo: mainRepo, mode: 'protect-main', tool: 'edit_file', reason: 'should-wait' }, { stateDir, lockMaxWaitMs: 25 }),
        false
      );
      const untouchedEvents = JSON.parse(fs.readFileSync(eventsPath, 'utf8'));
      assert.equal(untouchedEvents.events[199].reason, 'err-204');
    } finally {
      fs.rmSync(evLockPath, { force: true });
    }
  } finally {
    fs.rmSync(mainRepo, { recursive: true, force: true });
    fs.rmSync(subSource, { recursive: true, force: true });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('git-workflow-service syncs plugin with pinned Node, manages policy atomically, and wt.mjs works across non-Node & Node repos', async () => {
  const pyRepo = createTempRepo('main', true);
  const nodeRepo = createTempRepo('main', true);
  const tmpRoot = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-wf-svc-')));
  const stateDir = path.join(tmpRoot, 'state');
  const pluginsDir = path.join(tmpRoot, 'plugins');
  const nativeProjectsDir = path.join(tmpRoot, 'native-projects');
  const policyFile = path.join(stateDir, 'git-workflow-policy.json');
  const eventsFile = path.join(stateDir, 'git-workflow-events.json');

  try {
    fs.writeFileSync(path.join(pyRepo, 'pyproject.toml'), '[project]\nname = "demo"\n', 'utf8');
    fs.writeFileSync(path.join(nodeRepo, 'package.json'), '{"name":"demo"}\n', 'utf8');
    fs.mkdirSync(path.join(nodeRepo, 'node_modules', 'pkg'), { recursive: true });
    createNativeProj(nativeProjectsDir, 'pyproj', pyRepo);

    // 1. Plugin sync + pinned node verification + stale file pruning + unpinned flag
    const stalePluginFile = path.join(pluginsDir, 'maga-git-workflow', 'hooks', 'legacy-old.mjs');
    fs.mkdirSync(path.dirname(stalePluginFile), { recursive: true });
    fs.writeFileSync(stalePluginFile, '// old\n', 'utf8');
    const retiredFiles = [
      'bin/gov.mjs', 'lib/governance-probe.mjs', 'lib/governance-replay.mjs',
      'lib/governance-snapshots.mjs', 'lib/governance-evolution.mjs',
    ];
    for (const rel of retiredFiles) {
      const file = path.join(pluginsDir, 'maga-git-workflow', rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'legacy plugin file');
    }
    const syncRes = syncGitWorkflowPlugin({}, { pluginsDir });
    assert.deepEqual(syncRes.files, GIT_WORKFLOW_PLUGIN_FILES);
    assert.deepEqual(syncRes.staleRemoved.sort(), [...retiredFiles, 'hooks/legacy-old.mjs'].sort());
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.pinned, true);
    assert.equal(fs.existsSync(stalePluginFile), false, 'stale orphaned plugin file pruned on sync');
    assert.equal(isGitWorkflowPluginInstalled({ pluginsDir }), true);
    const syncedHooks = JSON.parse(fs.readFileSync(path.join(pluginsDir, 'maga-git-workflow', 'hooks.json'), 'utf8'));
    assert.match(syncedHooks['maga-git-workflow'].SessionStart[0].command, /git-guard\.mjs/);
    assert.notEqual(syncedHooks['maga-git-workflow'].SessionStart[0].command.startsWith('node '), true);
    const runtimeCheck = verifyGitWorkflowHookNodeRuntime({ pluginsDir });
    assert.equal(runtimeCheck.ok, true);
    assert.equal(runtimeCheck.pinned, true);

    // P2-4: Unpinned hooks.json explicitly flagged via pinned: false
    const rawHooks = fs.readFileSync(path.join(REPO_ROOT, 'studio', 'plugin', 'maga-git-workflow', 'hooks.json'), 'utf8');
    fs.writeFileSync(path.join(pluginsDir, 'maga-git-workflow', 'hooks.json'), rawHooks, 'utf8');
    assert.equal(verifyGitWorkflowHookNodeRuntime({ pluginsDir }).pinned, false);
    const stUnpinned = await handleGitWorkflowRpc('getGitWorkflowPolicy', {}, { stateDir, pluginsDir, policyFile, eventsFile, nativeProjectsDir });
    assert.equal(stUnpinned.guardActive, false);
    // Re-sync restores pinned state
    assert.equal(syncGitWorkflowPlugin({}, { pluginsDir }).pinned, true);

    // 2. Policy CRUD via daemon service / RPC handler
    const upd = await setGitWorkflowPolicy(
      { dirPath: pyRepo, mode: 'protect-main', defaultMode: 'observe', blockPushTags: true },
      { stateDir, pluginsDir, policyFile, eventsFile, nativeProjectsDir }
    );
    assert.equal(upd.ok, true);
    assert.equal(upd.projectsSummary.find((p) => p.dirPath === pyRepo)?.mode, 'protect-main');

    // P1-1: Held policy lock aborts mutation cleanly with retryable policy_locked instead of clobbering
    const policyLock = `${policyFile}.lock`;
    fs.writeFileSync(policyLock, '99999:held\n', 'utf8');
    try {
      const lockedRes = await setGitWorkflowPolicy(
        { dirPath: pyRepo, mode: 'observe' },
        { stateDir, pluginsDir, policyFile, eventsFile, nativeProjectsDir, lockMaxWaitMs: 30 }
      );
      assert.equal(lockedRes.ok, false);
      assert.equal(lockedRes.error, 'policy_locked');
      assert.equal(lockedRes.retryable, true);
      assert.equal(loadGitWorkflowPolicy({ policyFile }).projects[normalizePolicyKey(path.join(pyRepo, '.git'))]?.mode, 'protect-main');
    } finally {
      fs.rmSync(policyLock, { force: true });
    }

    const rpcSt = await handleGitWorkflowRpc('getGitWorkflowPolicy', {}, { stateDir, pluginsDir, policyFile, eventsFile, nativeProjectsDir });
    assert.equal(rpcSt.ok, true);
    assert.equal(loadGitWorkflowPolicy({ policyFile }).blockPushTags, true);

    // Unauthorized directory rejected
    const unauth = await setGitWorkflowPolicy(
      { dirPath: nodeRepo, mode: 'worktree-only' },
      { stateDir, pluginsDir, policyFile, eventsFile, nativeProjectsDir }
    );
    assert.equal(unauth.ok, false);
    assert.equal(unauth.error, 'unregistered_project_dir');

    // 3. Universal wt.mjs CLI on non-Node Python repo: supports generic branch names & NEVER touches .git/info/exclude
    const pyCreated = JSON.parse(
      execFileSync(process.execPath, [WT_UNIVERSAL_CLI, 'new', 'experiment-ablation', '--repo', pyRepo], { encoding: 'utf8' })
    );
    assert.equal(pyCreated.ok, true);
    const excludeFilePy = path.join(pyRepo, '.git', 'info', 'exclude');
    const excludeBodyPy = fs.existsSync(excludeFilePy) ? fs.readFileSync(excludeFilePy, 'utf8') : '';
    assert.equal(excludeBodyPy.includes('/node_modules'), false, 'non-Node repo keeps .git/info/exclude free of /node_modules');

    const pyClean = JSON.parse(
      execFileSync(process.execPath, [WT_UNIVERSAL_CLI, 'clean', 'feat/experiment-ablation', '--repo', pyRepo, '--delete-branch'], {
        encoding: 'utf8',
      })
    );
    assert.equal(pyClean.ok, true);
    assert.equal(pyClean.branchDeleted, true);

    // Generic plain-branch creation works too (`my/custom-branch`)
    const customBranchWt = JSON.parse(
      execFileSync(process.execPath, [WT_UNIVERSAL_CLI, 'new', 'custom/ablation-2', '--repo', pyRepo], { encoding: 'utf8' })
    );
    assert.equal(customBranchWt.ok, true);
    assert.equal(customBranchWt.branch, 'custom/ablation-2');

    // Read-only `policy` prints active tier without mutating
    const polOut = JSON.parse(
      execFileSync(process.execPath, [WT_UNIVERSAL_CLI, 'policy', '--repo', pyRepo], {
        env: { ...process.env, ANTI_CLAUDE_STATE_DIR: stateDir },
        encoding: 'utf8',
      })
    );
    assert.equal(polOut.ok, true);
    assert.equal(polOut.readOnly, true);
    assert.equal(polOut.mode, 'protect-main');

    // Node repo DOES symlink node_modules & write /node_modules exclude
    const nodeCreated = JSON.parse(
      execFileSync(process.execPath, [WT_UNIVERSAL_CLI, 'new', 'feat/ui-tweak', '--repo', nodeRepo], { encoding: 'utf8' })
    );
    assert.equal(nodeCreated.ok, true);
    assert.equal(fs.lstatSync(path.join(nodeCreated.worktreePath, 'node_modules')).isSymbolicLink(), true);
    assert.match(fs.readFileSync(path.join(nodeRepo, '.git', 'info', 'exclude'), 'utf8'), /^\/node_modules$/m);

    // Remove plugin cleanly
    syncGitWorkflowPlugin({ remove: true }, { pluginsDir });
    assert.equal(isGitWorkflowPluginInstalled({ pluginsDir }), false);

    // 4. Settings views render L2 drill-down, L3 guard inactive banner, project list, events & CSS zero :has()
    const { JSDOM } = await import('jsdom');
    const viewDom = new JSDOM('<!doctype html><html><body></body></html>');
    const renderDomToHtml = (node) => {
      if (typeof node === 'string') return node;
      const box = viewDom.window.document.createElement('div');
      if (node) box.appendChild(node);
      return box.innerHTML;
    };
    const { renderL2Workspace, renderL3GitWorkflow } = await import(
      pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'settings', 'views.mjs')).href
    );
    const L = (_zh, en) => en;
    const l2Html = renderDomToHtml(
      renderL2Workspace(
        { overviewUsageEnabled: true, overviewUsageDefaultPeriod: 'day', subagentFooterEnabled: true },
        { modules: {} },
        { state: {}, L, doc: viewDom.window.document }
      )
    );
    assert.match(l2Html, /data-ms-nav="workspace-git-workflow"/);

    const l3InactiveHtml = renderDomToHtml(
      renderL3GitWorkflow(
        {
          gitWorkflowStatus: {
            ok: true,
            pluginInstalled: false,
            hookNode: { ok: false, nodeBin: '/missing/node' },
            guardActive: false,
            policy: { defaultMode: 'observe', blockForcePushProtected: true, blockPushTags: false, projects: {} },
            projectsSummary: [
              { name: 'pyRepo', dirPath: pyRepo, mode: 'protect-main', overrideMode: 'protect-main', localGuardrailActive: false },
              { name: 'magaRepo', dirPath: '/tmp/maga', mode: 'worktree-only', overrideMode: '', localGuardrailActive: true },
            ],
            staleProjects: [{ commonDirKey: '/tmp/gone/.git', displayRoot: '/tmp/gone', mode: 'worktree-only' }],
            denyCount24h: 1,
            recentEvents: [{ ts: Date.now(), repoName: 'pyRepo', mode: 'protect-main', reason: 'Blocked edit on main' }],
          },
        },
        { L, doc: viewDom.window.document }
      )
    );
    assert.match(l3InactiveHtml, /data-ms-wf-warn="true"/);
    assert.match(l3InactiveHtml, /Guard inactive/);
    assert.match(l3InactiveHtml, /Worktree · Repo Guard/);
    assert.match(l3InactiveHtml, /prune-git-workflow-stale/);
    assert.match(l3InactiveHtml, /Blocked edit on main/);

    // setGitWorkflowPolicy accepts, sanitizes (strips /**, rejects .. and .agents/hooks), and preserves localOnlyPaths across mode switches
    const polStateDir = path.join(tmpRoot, 'policy-local-only');
    const nativeProjDir = path.join(tmpRoot, 'native-proj-local-only');
    createNativeProj(nativeProjDir, 'pyRepo', pyRepo);
    const setRes1 = await setGitWorkflowPolicy(
      {
        dirPath: pyRepo,
        mode: 'worktree-only',
        localOnlyPaths: [
          '.',
          './',
          '*',
          '**',
          '/abs/nope',
          'C:\\abs\\nope',
          'scratch/**',
          'analysis/',
          '../escape',
          '.agents/hooks',
          '.agents/hooks.json',
          'ENV.md',
          'GEMINI.md',
        ],
      },
      { stateDir: polStateDir, nativeProjectsDir: nativeProjDir }
    );
    assert.equal(setRes1.ok, true);
    const pyEntry1 = Object.values(setRes1.policy.projects)[0];
    assert.deepEqual(pyEntry1.localOnlyPaths, ['scratch', 'analysis', 'ENV.md', 'GEMINI.md']);

    // Even if a corrupt policy on disk contains "." or "**", runtime isPrimaryLocalOnlyPath rejects repo-root wildcarding
    writePolicy(polStateDir, {
      schema: 1,
      defaultMode: 'observe',
      blockForcePushProtected: true,
      blockPushTags: false,
      projects: {
        [pyEntry1.commonDir ? normalizePolicyKey(pyEntry1.commonDir) : Object.keys(setRes1.policy.projects)[0]]: {
          mode: 'worktree-only',
          displayRoot: pyRepo,
          localOnlyPaths: ['.', './', '**', '/etc', 'ENV.md'],
        },
      },
    });
    assert.equal(
      evaluateHookPayloadWithOptions(
        { hookEventName: 'PreToolUse', cwd: pyRepo, toolCall: { name: 'edit_file', args: { Path: path.join(pyRepo, 'README.md') } } },
        { stateDir: polStateDir, pluginsDir }
      ).decision,
      'deny',
      '"." in localOnlyPaths must NEVER unlock primary repo root'
    );
    assert.equal(
      evaluateHookPayloadWithOptions(
        { hookEventName: 'PreToolUse', cwd: pyRepo, toolCall: { name: 'edit_file', args: { Path: path.join(pyRepo, 'ENV.md') } } },
        { stateDir: polStateDir, pluginsDir }
      ).decision,
      'allow'
    );

    // Restore clean entry before testing mode-switch preservation
    await setGitWorkflowPolicy(
      { dirPath: pyRepo, mode: 'worktree-only', localOnlyPaths: ['scratch', 'analysis', 'ENV.md', 'GEMINI.md'] },
      { stateDir: polStateDir, nativeProjectsDir: nativeProjDir }
    );

    const setRes2 = await setGitWorkflowPolicy(
      { dirPath: pyRepo, mode: 'protect-main' },
      { stateDir: polStateDir, nativeProjectsDir: nativeProjDir }
    );
    assert.equal(setRes2.ok, true);
    const pyEntry2 = Object.values(setRes2.policy.projects)[0];
    assert.equal(pyEntry2.mode, 'protect-main');
    assert.deepEqual(pyEntry2.localOnlyPaths, ['scratch', 'analysis', 'ENV.md', 'GEMINI.md'], 'mode toggle preserves existing localOnlyPaths');

    // gatesPatch updates remoteKill without wiping existing mode/gates, rejects invalid gatesPatch, surfaces in status & UI
    await setGitWorkflowPolicy(
      { dirPath: pyRepo, mode: 'observe', gates: { review: 'off', shellLocks: 'launcher' } },
      { stateDir: polStateDir, nativeProjectsDir: nativeProjDir }
    );
    const badPatchRes = await setGitWorkflowPolicy(
      { dirPath: pyRepo, gatesPatch: { remoteKill: 'bogus' } },
      { stateDir: polStateDir, nativeProjectsDir: nativeProjDir }
    );
    assert.equal(badPatchRes.ok, false);
    assert.equal(badPatchRes.error, 'invalid_project_gates');

    const patchRes = await setGitWorkflowPolicy(
      { dirPath: pyRepo, gatesPatch: { remoteKill: 'dedicated' } },
      { stateDir: polStateDir, nativeProjectsDir: nativeProjDir }
    );
    assert.equal(patchRes.ok, true);
    const pyEntry3 = Object.values(patchRes.policy.projects)[0];
    assert.equal(pyEntry3.mode, 'observe');
    assert.deepEqual(pyEntry3.gates, { review: 'off', shellLocks: 'launcher', remoteKill: 'dedicated' });

    const statusAfterPatch = await handleGitWorkflowRpc(
      'getGitWorkflowPolicy',
      {},
      { stateDir: polStateDir, nativeProjectsDir: nativeProjDir }
    );
    const pySummary = statusAfterPatch.projectsSummary.find((p) => p.dirPath === pyRepo);
    assert.equal(pySummary?.remoteKill, 'dedicated');

    const l3RemoteKillBox = viewDom.window.document.createElement('div');
    l3RemoteKillBox.appendChild(
      renderL3GitWorkflow({ gitWorkflowStatus: statusAfterPatch }, { L, doc: viewDom.window.document })
    );
    const dedBtn = l3RemoteKillBox.querySelector('[data-ms-wf-proj-remote-kill="dedicated"]');
    assert.ok(dedBtn, 'dedicated remoteKill button should render');
    assert.equal(dedBtn.getAttribute('aria-checked'), 'true');
  } finally {
    fs.rmSync(`${pyRepo}-wt`, { recursive: true, force: true });
    fs.rmSync(`${nodeRepo}-wt`, { recursive: true, force: true });
    fs.rmSync(pyRepo, { recursive: true, force: true });
    fs.rmSync(nodeRepo, { recursive: true, force: true });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('legacy project profiles migrate to mode and gates on read and persist on the next policy write', async () => {
  const live = createTempRepo();
  const app = createTempRepo();
  const research = createTempRepo();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-wf-migration-'));
  try {
    const liveKey = normalizePolicyKey(path.join(live, '.git'));
    const appKey = normalizePolicyKey(path.join(app, '.git'));
    const researchKey = normalizePolicyKey(path.join(research, '.git'));
    const legacy = {
      [liveKey]: { profile: 'live-daemon', displayRoot: live, localOnlyPaths: ['scratch'], updatedAt: 123 },
      [appKey]: {
        profile: 'app-repo', displayRoot: app, protectedBranches: ['trunk'], blockPushTags: true,
        gates: { review: 'semi', reviewSource: 'auto', remoteKill: 'dedicated' },
        overrideReason: 'evolution: prior setup',
      },
      [researchKey]: { profile: 'research-cluster', displayRoot: research },
    };
    writePolicy(stateDir, { projects: legacy });

    const opts = { stateDir, pluginsDir: path.join(stateDir, 'plugins'), authorizedDirs: [live, app, research] };
    const { projects } = loadGitWorkflowPolicy(opts);
    assert.deepEqual(projects[liveKey], {
      mode: 'worktree-only', gates: { review: 'inherit', shellLocks: 'hook', remoteKill: 'guarded' },
      displayRoot: live, commonDir: liveKey, localOnlyPaths: ['scratch'], updatedAt: 123,
    });
    assert.equal(projects[appKey].mode, 'protect-main');
    assert.deepEqual(projects[appKey].gates, { review: 'inherit', shellLocks: 'hook', remoteKill: 'dedicated' });
    assert.deepEqual(projects[appKey].protectedBranches, ['trunk']);
    assert.equal(projects[appKey].blockPushTags, true);
    assert.equal(projects[appKey].overrideReason, 'evolution: prior setup');
    assert.equal(projects[researchKey].mode, 'observe');
    assert.deepEqual(projects[researchKey].gates, { review: 'off', shellLocks: 'launcher', remoteKill: 'guarded' });

    const badge = await getProjectWorkflowPolicyBadgeAsync(research, opts);
    assert.equal(badge.gitState, 'ready');
    assert.equal(badge.mode, projects[researchKey].mode);
    assert.deepEqual(badge.gates, projects[researchKey].gates);

    const result = await setGitWorkflowPolicy({ blockPushTags: true }, opts);
    assert.equal(result.ok, true);
    const persisted = JSON.parse(fs.readFileSync(path.join(stateDir, 'git-workflow-policy.json'), 'utf8'));
    assert.deepEqual(persisted.projects, result.policy.projects);
    assert.equal(persisted.projects[liveKey].profile, undefined);
    assert.deepEqual(persisted.projects[researchKey].gates, badge.gates);

    const explicitReview = await setGitWorkflowPolicy({ dirPath: app, gatesPatch: { review: 'semi' } }, opts);
    assert.equal(explicitReview.ok, true);
    assert.equal(explicitReview.policy.projects[appKey].gates.review, 'semi');
    assert.equal(explicitReview.policy.projects[appKey].overrideReason, 'prior setup');
  } finally {
    for (const dir of [live, app, research, stateDir]) fs.rmSync(dir, { recursive: true, force: true });
  }
});
