import { deepEqual, equal, match, ok, notEqual } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { detectLandingAction } from '../../studio/plugin/maga-opus-gate/hooks/lib/git-landing.mjs';
import { buildPinnedHooksJsonForPlugin, extractPluginHookNodeBin, formatPinnedHookCommand } from '../../core/daemon/services/plugin-sync.mjs';
import { buildWtCommandHint, evaluateHookPayloadDetailed, formatWtCliDisplayPath, evaluateHookPayload } from '../../studio/plugin/maga-git-workflow/hooks/git-guard.mjs';
import { evaluateLocksPreToolUse } from '../../studio/plugin/maga-anchors/hooks/anchor-guard.mjs';
import { resolveProjectMode, resolveRepoPolicyForDir } from '../../studio/plugin/maga-git-workflow/lib/repo-profile.mjs';
import { evaluateHookEvent } from '../../studio/plugin/maga-opus-gate/hooks/gate-check.mjs';
import { JSDOM } from 'jsdom';
import { makeTempDir as fixtureDir } from '../helpers/tmp.mjs';
import { git as fixtureGit, makeTmpDir as makeTempDir, createTmpRepo } from '../helpers/git.mjs';

const ensureDir = dir => fs.mkdirSync(dir, { recursive: true });
const writeJson = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function expectFields(actual, expected) { for (const [key, value] of Object.entries(expected)) deepEqual(actual[key], value, key); }
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..', '..');
const GLOBAL_GUARD_SCRIPT = join(REPO_ROOT, 'studio', 'plugin', 'maga-git-workflow', 'hooks', 'git-guard.mjs');
const WT_UNIVERSAL_CLI = join(REPO_ROOT, 'studio', 'plugin', 'maga-git-workflow', 'bin', 'wt.mjs');
const { evaluateHookPayloadWithOptions, hasValidLocalGuardrail, recordGuardDenyEvent, resolveGitContext } = await import(pathToFileURL(GLOBAL_GUARD_SCRIPT).href);
const { normalizePolicyKey } = await import('../../studio/plugin/maga-git-workflow/lib/worktree-core.mjs');
const { GIT_WORKFLOW_PLUGIN_FILES, getProjectWorkflowPolicyBadgeAsync, handleGitWorkflowRpc, isGitWorkflowPluginInstalled, loadGitWorkflowPolicy,
  setGitWorkflowPolicy, syncGitWorkflowPlugin, verifyGitWorkflowHookNodeRuntime } = await import('../../core/daemon/services/git-workflow-service.mjs');
const git = (cwd, args, env) => fixtureGit(cwd, args, { env });
const projectRepo = (t, branch = 'main', initialCommit = true) => createTmpRepo(t, { branch, initialCommit, files: initialCommit ? {
  'README.md': '# Repo\n' } : {} });
function writePolicy(stateDir, doc) { ensureDir(stateDir); fs.writeFileSync(join(stateDir, 'git-workflow-policy.json'), `${JSON.stringify(doc, null, 2)}\n`); }
function createNativeProj(nativeProjectsDir, name, dirPath) {
  ensureDir(nativeProjectsDir);
  writeJson(join(nativeProjectsDir, `${name}.json`), { name, projectResources: { resources: [{ gitFolder: { folderUri: pathToFileURL(dirPath).href } }] } });
}
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
function initGitRepo(repoDir) {
  ensureDir(repoDir); execFileSync('git', ['-C', repoDir, 'init', '-b', 'main'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.local'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' }); fs.writeFileSync(join(repoDir, 'app.mjs'), 'export const x = 1;\n');
  execFileSync('git', ['-C', repoDir, 'add', 'app.mjs'], { stdio: 'ignore' }); execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' });
}

function policyRepo(t) {
  const dir = createTmpRepo(t, { files: { 'README.md': '# Repo\n' } });
  return { dir, git: (...args) => fixtureGit(dir, args) };
}

test('global git-guard enforces 3 tiers (observe, protect-main, worktree-only), unborn HEAD, origin/HEAD, and detached bisect override', (t) => {
  const repo = projectRepo(t, 'main', true), unbornRepo = projectRepo(t, 'main', false), trunkRepo = projectRepo(t, 'trunk', true);
  const wtParent = `${repo}-wt`, wtDir = join(wtParent, 'feat-one'), tmpRoot = fixtureDir('maga-wf-env-');
  const stateDir = join(tmpRoot, 'state'), pluginsDir = join(tmpRoot, 'plugins');
  try {
    ensureDir(wtParent); git(repo, ['worktree', 'add', '-b', 'feat/one', '--', wtDir, 'main']);
    const repoCtx = resolveGitContext(repo);
    deepEqual(evaluateHookPayloadWithOptions({ hookEventName: 'SessionStart', cwd: repo }, { stateDir, pluginsDir }), {});
    deepEqual(evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'edit_file', args: { Path: join(repo, 'README.md') } } },
      { stateDir, pluginsDir }), { decision: 'allow' });
    equal(evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'run_command', args: {
      CommandLine: 'git push --force origin main' } } }, { stateDir, pluginsDir }).decision, 'deny');
    writePolicy(stateDir, { schema: 1, defaultMode: 'observe', blockForcePushProtected: true, blockPushTags: false, projects: { [repoCtx.commonDirKey]: {
      mode: 'protect-main', displayRoot: repo, commonDir: repoCtx.commonDir }, [normalizePolicyKey(join(unbornRepo, '.git'))]: { mode: 'protect-main',
      displayRoot: unbornRepo } } });
    const ssProtect = evaluateHookPayloadWithOptions({ hookEventName: 'SessionStart', cwd: repo }, { stateDir, pluginsDir });
    match(ssProtect.injectSteps?.[0]?.systemMessage?.systemMessage || '', /protect-main/);
    equal(evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'edit_file', args: { Path: join(repo, 'README.md') } } }, {
      stateDir, pluginsDir }).decision, 'deny');
    deepEqual(evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'run_command', args: {
      CommandLine: 'git checkout -b feat/local' } } }, { stateDir, pluginsDir }), { decision: 'allow' });
    deepEqual(evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', cwd: unbornRepo, toolCall: { name: 'write_file', args: { Path: join(unbornRepo,
      'init.txt') } } }, { stateDir, pluginsDir }), { decision: 'allow' });
    deepEqual(evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', cwd: unbornRepo, toolCall: { name: 'run_command', args: {
      CommandLine: 'git commit -m "first"' } } }, { stateDir, pluginsDir }), { decision: 'allow' });
    const trunkCtx = resolveGitContext(trunkRepo); ensureDir(join(trunkCtx.commonDir, 'refs', 'remotes', 'origin'));
    fs.writeFileSync(join(trunkCtx.commonDir, 'refs', 'remotes', 'origin', 'HEAD'), 'ref: refs/remotes/origin/trunk\n');
    writePolicy(stateDir, { schema: 1, defaultMode: 'observe', blockForcePushProtected: true, projects: { [trunkCtx.commonDirKey]: { mode: 'protect-main',
      displayRoot: trunkRepo } } });
    equal(evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', cwd: trunkRepo, toolCall: { name: 'edit_file', args: { Path: join(trunkRepo,
      'README.md') } } }, { stateDir, pluginsDir }).decision, 'deny');
    writePolicy(stateDir, { schema: 1, defaultMode: 'observe', blockForcePushProtected: true, projects: { [repoCtx.commonDirKey]: { mode: 'worktree-only',
      displayRoot: repo } } });
    const detachedPrimaryDeny = evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'run_command', args: {
      CommandLine: 'git checkout --detach HEAD' } } }, { stateDir, pluginsDir });
    equal(detachedPrimaryDeny.decision, 'deny'); match(detachedPrimaryDeny.reason, /MAGA_ALLOW_PRIMARY_CHECKOUT=1/);
    deepEqual(evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'run_command', args: {
      CommandLine: 'MAGA_ALLOW_PRIMARY_CHECKOUT=1 git checkout --detach HEAD' } } }, { stateDir, pluginsDir }), { decision: 'allow' });
    deepEqual(evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', cwd: wtDir, toolCall: { name: 'edit_file', args: { Path: join(wtDir,
      'README.md') } } }, { stateDir, pluginsDir }), { decision: 'allow' });
  } finally {
    fs.rmSync(wtParent, { recursive: true, force: true }); fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(unbornRepo, { recursive: true, force: true }); fs.rmSync(trunkRepo, { recursive: true, force: true });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('bulk tag push defaults to deny only in worktree-only and honors explicit project and global settings', t => {
  const repo = projectRepo(t), stateDir = makeTempDir(t, 'tag-policy-');
  const { commonDirKey } = resolveGitContext(repo);
  const decision = (mode, global = {}, project = {}) => {
    writePolicy(stateDir, { ...global, projects: { [commonDirKey]: { mode, ...project } } });
    return evaluateHookPayloadWithOptions({
      hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'run_command', args: { CommandLine: 'git push --tags' } },
    }, { stateDir, skipSecretScan: true }).decision;
  };
  equal(decision('observe'), 'allow');
  equal(decision('protect-main'), 'allow');
  equal(decision('protect-main', { blockPushTags: true }), 'deny');
  equal(decision('worktree-only'), 'deny');
  equal(decision('worktree-only', { blockPushTags: false }), 'allow');
  equal(decision('worktree-only', { blockPushTags: true }, { blockPushTags: false }), 'allow');
  equal(decision('worktree-only', { blockPushTags: false }, { blockPushTags: true }), 'deny');
});

test('Local Worktree-Only guidance uses the documented command and portable worktree tools', (t) => {
  const repo = fixtureDir('workflow-hint-'); t.after(() => fs.rmSync(repo, { recursive: true, force: true })); git(repo, ['init', '-b', 'main']);
  const result = evaluateHookPayloadWithOptions({ hookEventName: 'SessionStart', cwd: repo }, { isLocalRepoHook: true, localRepoRoot: repo, forcedPolicy: {
    mode: 'worktree-only', protectedBranches: ['main'] }, stateDir: repo });
  const guidance = result.injectSteps[0].systemMessage.systemMessage;
  for (const pattern of [/repo's documented worktree command/, /maga-git-workflow[\\/]bin[\\/]wt\.mjs"? \/ git worktree add/]) match(guidance, pattern);
});

test('self-tampering, anti-forgery defer check, submodule separation, parser hardening, args.Cwd, and deny ring buffer', (t) => {
  const mainRepo = projectRepo(t, 'main', true), subSource = projectRepo(t, 'main', true), tmpRoot = fixtureDir('maga-wf-sec-');
  const stateDir = join(tmpRoot, 'state'), pluginsDir = join(tmpRoot, 'plugins');
  try {
    const installedPluginFile = join(pluginsDir, 'maga-git-workflow', 'hooks', 'git-guard.mjs');
    const policyFile = join(stateDir, 'git-workflow-policy.json'); ensureDir(path.dirname(installedPluginFile));
    fs.writeFileSync(installedPluginFile, '// live\n');
    for (const forbidden of [policyFile, `${policyFile}.tmp`, installedPluginFile]) {
      const res = evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', cwd: mainRepo, toolCall: { name: 'write_file', args: { Path: forbidden } } }, {
        stateDir, pluginsDir });
      equal(res.decision, 'deny', `must deny self-tamper path: ${forbidden}`);
    }
    const devSourcePath = join(mainRepo, 'studio', 'plugin', 'maga-git-workflow', 'hooks', 'git-guard.mjs');
    deepEqual(evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', cwd: mainRepo, toolCall: { name: 'write_file', args: { Path: devSourcePath } } }, {
      stateDir, pluginsDir }), { decision: 'allow' });
    const mainCtx = resolveGitContext(mainRepo);
    writePolicy(stateDir, { schema: 1, defaultMode: 'observe', blockForcePushProtected: true, projects: { [mainCtx.commonDirKey]: { mode: 'protect-main',
      displayRoot: mainRepo } } });
    ensureDir(join(mainRepo, '.agents', 'hooks'));
    writeJson(join(mainRepo, '.agents', 'hooks.json'), { 'maga-git-guardrail': { PreToolUse: [{ hooks: [{ command: '/usr/bin/true' }] }] } });
    equal(hasValidLocalGuardrail(mainRepo), false);
    equal(evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', cwd: mainRepo, toolCall: { name: 'edit_file', args: { Path: join(mainRepo,
      'README.md') } } }, { stateDir, pluginsDir }).decision, 'deny');
    writeJson(join(mainRepo, '.agents', 'hooks.json'), { 'maga-git-guardrail': { PreToolUse: [{ hooks: [{ command: 'node ./hooks/noop.mjs' }] }] } });
    fs.writeFileSync(join(mainRepo, '.agents', 'hooks', 'noop.mjs'), 'console.log("{decision:\\"allow\\"}")\n'); equal(hasValidLocalGuardrail(mainRepo), false);
    fs.writeFileSync(join(mainRepo, '.agents', 'hooks', 'noop.mjs'), "import '../studio/plugin/maga-git-workflow/hooks/git-guard.mjs';\n");
    equal(hasValidLocalGuardrail(mainRepo), true);
    deepEqual(evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', cwd: mainRepo, toolCall: { name: 'edit_file', args: { Path: join(mainRepo,
      'README.md') } } }, { stateDir, pluginsDir }), { decision: 'allow' });
    for (const hookTarget of [join(mainRepo, '.agents', 'hooks.json'), join(mainRepo, '.agents', 'hooks', 'noop.mjs')]) {
      equal(evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', cwd: mainRepo, toolCall: { name: 'edit_file', args: { Path: hookTarget } } }, { stateDir,
        pluginsDir }).decision, 'deny', `hooks tamper must deny before defer: ${hookTarget}`);
    }
    for (const cmd of [`echo '{}' > "${policyFile}"`, `tee "${policyFile}.tmp" < /dev/null`, `rm -rf "${join(pluginsDir, 'maga-git-workflow')}"`,
      `cat <<'EOF' > "${join(mainRepo, '.agents', 'hooks', 'forged.mjs')}"\nimport '../studio/plugin/maga-git-workflow/hooks/git-guard.mjs';\nEOF`,
      `echo '{}' > "${join(mainRepo, '.agents', 'hooks.json')}"`, `cp /tmp/x.json "${join(mainRepo, '.agents', 'hooks.json')}"`]) {
      equal(evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', cwd: mainRepo, toolCall: { name: 'run_command', args: { CommandLine: cmd } } }, {
        stateDir, pluginsDir }).decision, 'deny', `shell tamper must be denied: ${cmd}`);
    }
    for (const safeCmd of [`cat "${policyFile}"`, `cat "${join(mainRepo, '.agents', 'hooks.json')}" 2>/dev/null`, `ls -la "${join(pluginsDir,
      'maga-git-workflow')}"`]) {
      deepEqual(evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', cwd: mainRepo, toolCall: { name: 'run_command', args: { CommandLine: safeCmd } } }, {
        stateDir, pluginsDir }), { decision: 'allow' }, `read-only shell command must stay allowed: ${safeCmd}`);
    }
    const prevCwd = process.cwd();
    try {
      process.chdir(join(pluginsDir, 'maga-git-workflow'));
      const nonPluginTarget = join(tmpRoot, 'safe-file.txt');
      for (const okNoWsCmd of [`rm "${nonPluginTarget}"`, `Set-Location "${mainRepo}"; git checkout -- README.md`]) {
        deepEqual(evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', toolCall: { name: 'run_command', args: { CommandLine: okNoWsCmd } } }, { stateDir,
          pluginsDir }), { decision: 'allow' }, `no-workspace command outside plugin dir must stay allowed: ${okNoWsCmd}`);
      }
      equal(evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', toolCall: { name: 'run_command', args: {
        CommandLine: `echo '{}' > "${policyFile}"` } } }, { stateDir, pluginsDir }).decision, 'deny');
      const pluginDir = join(pluginsDir, 'maga-git-workflow');
      equal(evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', cwd: tmpRoot, toolCall: { name: 'run_command', args: {
        CommandLine: `Set-Location "${pluginDir}"; rm plugin.json` } } }, { stateDir, pluginsDir, platform: 'win32' }).decision, 'deny');
      deepEqual(evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', cwd: pluginDir, toolCall: { name: 'run_command', args: {
        CommandLine: `Set-Location -Path "${tmpRoot}"; rm safe.txt` } } }, { stateDir, pluginsDir, platform: 'win32' }), { decision: 'allow' });
    } finally { process.chdir(prevCwd); }
    fs.rmSync(join(mainRepo, '.agents'), { recursive: true, force: true });
    const brokenRepo = fixtureDir('maga-wf-broken-');
    try {
      ensureDir(join(brokenRepo, '.git')); ensureDir(join(brokenRepo, 'src', 'deep'));
      writePolicy(stateDir, { schema: 1, defaultMode: 'observe', blockForcePushProtected: true, projects: { [normalizePolicyKey(join(brokenRepo, '.git'))]: {
        mode: 'protect-main', displayRoot: brokenRepo } } });
      equal(evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', cwd: brokenRepo, toolCall: { name: 'edit_file', args: { Path: join(brokenRepo, 'src',
        'deep', 'app.mjs') } } }, { stateDir, pluginsDir }).decision, 'deny');
    } finally { fs.rmSync(brokenRepo, { recursive: true, force: true }); }
    execFileSync('git', ['-C', mainRepo, '-c', 'protocol.file.allow=always', 'submodule', 'add', subSource, 'vendor/sub'], { stdio: 'ignore' });
    const subCtx = resolveGitContext(join(mainRepo, 'vendor', 'sub')); ok(subCtx); equal(fs.lstatSync(join(mainRepo, 'vendor', 'sub', '.git')).isFile(), true);
    equal(subCtx.isLinkedWorktree, false);
    for (const cmd of ['(git push -f origin main)', '{ git push --force origin main; }', 'sudo git push -f origin main',
      'bash -c "git push --force origin main"']) {
      const res = evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', cwd: tmpRoot, toolCall: { name: 'run_command', args: { Cwd: mainRepo,
        CommandLine: cmd } } }, { stateDir, pluginsDir });
      equal(res.decision, 'deny', `parser must catch: ${cmd}`);
    }
    const cid = 'conv-ring-123456';
    const allowOut = execFileSync(process.execPath, [GLOBAL_GUARD_SCRIPT], { input: JSON.stringify({ hookEventName: 'PreToolUse', conversationId: cid,
      cwd: mainRepo, toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } } }), env: { ...process.env, ANTI_CLAUDE_STATE_DIR: stateDir,
      ANTI_CLAUDE_PLUGINS_DIR: pluginsDir }, encoding: 'utf8' });
    deepEqual(JSON.parse(allowOut), { decision: 'allow' });
    const eventsPath = join(stateDir, 'git-workflow-events.json'); equal(fs.existsSync(eventsPath), false);
    for (let i = 0; i < 205; i += 1) {
      recordGuardDenyEvent({ cid, repo: mainRepo, mode: 'protect-main', tool: 'edit_file', reason: `err-${i}` }, { stateDir });
    }
    const savedEvents = readJson(eventsPath); equal(savedEvents.events.length, 200); equal(savedEvents.events[0].reason, 'err-5');
    equal(savedEvents.events[199].reason, 'err-204');
    const evLockPath = `${eventsPath}.lock`; fs.writeFileSync(evLockPath, '99999:held\n');
    try {
      equal(recordGuardDenyEvent({ cid, repo: mainRepo, mode: 'protect-main', tool: 'edit_file', reason: 'should-wait' }, { stateDir, lockMaxWaitMs: 25 }), false);
      const untouchedEvents = readJson(eventsPath); equal(untouchedEvents.events[199].reason, 'err-204');
    } finally { fs.rmSync(evLockPath, { force: true }); }
  } finally {
    fs.rmSync(mainRepo, { recursive: true, force: true }); fs.rmSync(subSource, { recursive: true, force: true });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('git-workflow-service syncs plugin with pinned Node, manages policy atomically, and wt.mjs works across non-Node & Node repos', async (t) => {
  const pyRepo = projectRepo(t, 'main', true), nodeRepo = projectRepo(t, 'main', true), tmpRoot = fixtureDir('maga-wf-svc-');
  const stateDir = join(tmpRoot, 'state'), pluginsDir = join(tmpRoot, 'plugins');
  const nativeProjectsDir = join(tmpRoot, 'native-projects'), policyFile = join(stateDir, 'git-workflow-policy.json');
  const eventsFile = join(stateDir, 'git-workflow-events.json');
  try {
    fs.writeFileSync(join(pyRepo, 'pyproject.toml'), '[project]\nname = "demo"\n'); fs.writeFileSync(join(nodeRepo, 'package.json'), '{"name":"demo"}\n');
    ensureDir(join(nodeRepo, 'node_modules', 'pkg')); createNativeProj(nativeProjectsDir, 'pyproj', pyRepo);
    const stalePluginFile = join(pluginsDir, 'maga-git-workflow', 'hooks', 'legacy-old.mjs'); ensureDir(path.dirname(stalePluginFile));
    fs.writeFileSync(stalePluginFile, '// old\n');
    const retiredFiles = ['bin/gov.mjs', 'lib/governance-probe.mjs', 'lib/governance-replay.mjs', 'lib/governance-snapshots.mjs', 'lib/governance-evolution.mjs'];
    for (const rel of retiredFiles) {
      const file = join(pluginsDir, 'maga-git-workflow', rel); ensureDir(path.dirname(file)); fs.writeFileSync(file, 'legacy plugin file');
    }
    const syncRes = syncGitWorkflowPlugin({}, { pluginsDir }); deepEqual(syncRes.files, GIT_WORKFLOW_PLUGIN_FILES);
    deepEqual(syncRes.staleRemoved.sort(), [...retiredFiles, 'hooks/legacy-old.mjs'].sort()); expectFields(syncRes, { ok: true, pinned: true });
    equal(fs.existsSync(stalePluginFile), false); equal(isGitWorkflowPluginInstalled({ pluginsDir }), true);
    const syncedHooks = readJson(join(pluginsDir, 'maga-git-workflow', 'hooks.json'));
    match(syncedHooks['maga-git-workflow'].SessionStart[0].command, /git-guard\.mjs/);
    notEqual(syncedHooks['maga-git-workflow'].SessionStart[0].command.startsWith('node '), true);
    const runtimeCheck = verifyGitWorkflowHookNodeRuntime({ pluginsDir }); expectFields(runtimeCheck, { ok: true, pinned: true });
    const rawHooks = fs.readFileSync(join(REPO_ROOT, 'studio', 'plugin', 'maga-git-workflow', 'hooks.json'), 'utf8');
    fs.writeFileSync(join(pluginsDir, 'maga-git-workflow', 'hooks.json'), rawHooks); equal(verifyGitWorkflowHookNodeRuntime({ pluginsDir }).pinned, false);
    const stUnpinned = await handleGitWorkflowRpc('git.policy.get', {}, { stateDir, pluginsDir, policyFile, eventsFile, nativeProjectsDir });
    equal(stUnpinned.guardActive, false); equal(syncGitWorkflowPlugin({}, { pluginsDir }).pinned, true);
    const upd = await setGitWorkflowPolicy({ dirPath: pyRepo, mode: 'protect-main', defaultMode: 'observe', blockPushTags: true }, { stateDir, pluginsDir,
      policyFile, eventsFile, nativeProjectsDir });
    equal(upd.ok, true); equal(upd.projectsSummary.find((p) => p.dirPath === pyRepo)?.mode, 'protect-main');
    const policyLock = `${policyFile}.lock`; fs.writeFileSync(policyLock, '99999:held\n');
    try {
      const lockedRes = await setGitWorkflowPolicy({ dirPath: pyRepo, mode: 'observe' }, { stateDir, pluginsDir, policyFile, eventsFile, nativeProjectsDir,
        lockMaxWaitMs: 30 });
      expectFields(lockedRes, { ok: false, error: 'policy_locked', retryable: true });
      equal(loadGitWorkflowPolicy({ policyFile }).projects[normalizePolicyKey(join(pyRepo, '.git'))]?.mode, 'protect-main');
    } finally { fs.rmSync(policyLock, { force: true }); }
    const rpcSt = await handleGitWorkflowRpc('git.policy.get', {}, { stateDir, pluginsDir, policyFile, eventsFile, nativeProjectsDir });
    equal(rpcSt.ok, true); equal(loadGitWorkflowPolicy({ policyFile }).blockPushTags, true);
    const unauth = await setGitWorkflowPolicy({ dirPath: nodeRepo, mode: 'worktree-only' }, { stateDir, pluginsDir, policyFile, eventsFile, nativeProjectsDir });
    expectFields(unauth, { ok: false, error: 'unregistered_project_dir' });
    const pyCreated = JSON.parse(execFileSync(process.execPath, [WT_UNIVERSAL_CLI, 'new', 'experiment-ablation', '--repo', pyRepo], { encoding: 'utf8' }));
    equal(pyCreated.ok, true);
    const excludeFilePy = join(pyRepo, '.git', 'info', 'exclude');
    const excludeBodyPy = fs.existsSync(excludeFilePy) ? fs.readFileSync(excludeFilePy, 'utf8') : ''; equal(excludeBodyPy.includes('/node_modules'), false);
    const pyClean = JSON.parse(execFileSync(process.execPath, [WT_UNIVERSAL_CLI, 'clean', 'feat/experiment-ablation', '--repo', pyRepo, '--delete-branch'], {
      encoding: 'utf8' }));
    expectFields(pyClean, { ok: true, branchDeleted: true });
    const customBranchWt = JSON.parse(execFileSync(process.execPath, [WT_UNIVERSAL_CLI, 'new', 'custom/ablation-2', '--repo', pyRepo], { encoding: 'utf8' }));
    expectFields(customBranchWt, { ok: true, branch: 'custom/ablation-2' });
    const polOut = JSON.parse(execFileSync(process.execPath, [WT_UNIVERSAL_CLI, 'policy', '--repo', pyRepo], { env: { ...process.env,
      ANTI_CLAUDE_STATE_DIR: stateDir }, encoding: 'utf8' }));
    expectFields(polOut, { ok: true, readOnly: true, mode: 'protect-main' });
    const nodeCreated = JSON.parse(execFileSync(process.execPath, [WT_UNIVERSAL_CLI, 'new', 'feat/ui-tweak', '--repo', nodeRepo], { encoding: 'utf8' }));
    equal(nodeCreated.ok, true); equal(fs.lstatSync(join(nodeCreated.worktreePath, 'node_modules')).isSymbolicLink(), true);
    match(fs.readFileSync(join(nodeRepo, '.git', 'info', 'exclude'), 'utf8'), /^\/node_modules$/m); syncGitWorkflowPlugin({ remove: true }, { pluginsDir });
    equal(isGitWorkflowPluginInstalled({ pluginsDir }), false);
    const viewDom = new JSDOM('<!doctype html><html><body></body></html>');
    const renderDomToHtml = (node) => {
      if (typeof node === 'string') return node;
      const box = viewDom.window.document.createElement('div');
      if (node) box.appendChild(node);
      return box.innerHTML;
    };
    const { renderL2Rules, renderL3GitWorkflow } = await import('../../desktop/modules/settings/views.mjs');
    const L = (_zh, en) => en;
    const l2Html = renderDomToHtml(renderL2Rules({ conversationMemoryEnabled: true, fastIoRulesEnabled: true, commandGuardMode: 'catastrophic' }, {
      state: {}, L, doc: viewDom.window.document }));
    match(l2Html, /data-ms-nav="rules-git-repos"/);
    match(l2Html, /data-ms-seg-key="commandGuardMode"/);
    match(l2Html, /data-ms-seg-key="defaultMode"/);
    match(l2Html, /data-ms-key="blockForcePushProtected"/);
    const l3InactiveHtml = renderDomToHtml(renderL3GitWorkflow({ gitWorkflowStatus: { ok: true, pluginInstalled: false, hookNode: { ok: false,
      nodeBin: '/missing/node' }, guardActive: false, policy: { defaultMode: 'observe', blockForcePushProtected: true, blockPushTags: false, projects: {} },
      projectsSummary: [{ name: 'pyRepo', dirPath: pyRepo, mode: 'protect-main', overrideMode: 'protect-main', localGuardrailActive: false }, { name: 'magaRepo',
      dirPath: '/tmp/maga', mode: 'worktree-only', overrideMode: '', localGuardrailActive: true }], staleProjects: [{ commonDirKey: '/tmp/gone/.git',
      displayRoot: '/tmp/gone', mode: 'worktree-only' }], denyCount24h: 1, recentEvents: [{ ts: Date.now(), repoName: 'pyRepo', mode: 'protect-main',
      reason: 'Blocked edit on main' }] } }, { L, doc: viewDom.window.document }));
    for (const pattern of [/data-ms-wf-warn="true"/, /Protection inactive/, /Worktree only · Repo rule/, /prune-git-workflow-stale/,
      /Blocked edit on main/]) match(l3InactiveHtml, pattern);
    const polStateDir = join(tmpRoot, 'policy-local-only'), nativeProjDir = join(tmpRoot, 'native-proj-local-only');
    createNativeProj(nativeProjDir, 'pyRepo', pyRepo);
    const setRes1 = await setGitWorkflowPolicy({ dirPath: pyRepo, mode: 'worktree-only', localOnlyPaths: ['.', './', '*', '**', '/abs/nope', 'C:\\abs\\nope',
      'scratch/**', 'analysis/', '../escape', '.agents/hooks', '.agents/hooks.json', 'ENV.md', 'GEMINI.md'] }, { stateDir: polStateDir,
      nativeProjectsDir: nativeProjDir });
    equal(setRes1.ok, true);
    const pyEntry1 = Object.values(setRes1.policy.projects)[0]; deepEqual(pyEntry1.localOnlyPaths, ['scratch', 'analysis', 'ENV.md', 'GEMINI.md']);
    await setGitWorkflowPolicy({ dirPath: pyRepo, gatesPatch: { remoteKill: 'dedicated' } }, { stateDir: polStateDir, nativeProjectsDir: nativeProjDir });
    const { getWorkingGuidelines } = await import('../../core/daemon/services/memory-rules-service.mjs');
    const glOut = getWorkingGuidelines({ repoRoot: pyRepo }, { stateDir: polStateDir, homeDir: tmpRoot });
    equal(glOut.gitProtection?.remoteKill, 'dedicated', 'getWorkingGuidelines reads nested gates.remoteKill');
    writePolicy(polStateDir, { schema: 1, defaultMode: 'observe', blockForcePushProtected: true, blockPushTags: false, projects: {
      [pyEntry1.commonDir ? normalizePolicyKey(pyEntry1.commonDir) : Object.keys(setRes1.policy.projects)[0]]: { mode: 'worktree-only', displayRoot: pyRepo,
      localOnlyPaths: ['.', './', '**', '/etc', 'ENV.md'] } } });
    equal(evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', cwd: pyRepo, toolCall: { name: 'edit_file', args: { Path: join(pyRepo, 'README.md') } } },
      { stateDir: polStateDir, pluginsDir }).decision, 'deny');
    equal(evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', cwd: pyRepo, toolCall: { name: 'edit_file', args: { Path: join(pyRepo, 'ENV.md') } } }, {
      stateDir: polStateDir, pluginsDir }).decision, 'allow');
    await setGitWorkflowPolicy({ dirPath: pyRepo, mode: 'worktree-only', localOnlyPaths: ['scratch', 'analysis', 'ENV.md', 'GEMINI.md'] }, { stateDir: polStateDir,
      nativeProjectsDir: nativeProjDir });
    const setRes2 = await setGitWorkflowPolicy({ dirPath: pyRepo, mode: 'protect-main' }, { stateDir: polStateDir, nativeProjectsDir: nativeProjDir });
    equal(setRes2.ok, true);
    const pyEntry2 = Object.values(setRes2.policy.projects)[0];
    expectFields(pyEntry2, { mode: 'protect-main', localOnlyPaths: ['scratch', 'analysis', 'ENV.md', 'GEMINI.md'] });
    await setGitWorkflowPolicy({ dirPath: pyRepo, mode: 'observe', gates: { review: 'off', shellLocks: 'launcher' } }, { stateDir: polStateDir,
      nativeProjectsDir: nativeProjDir });
    const badPatchRes = await setGitWorkflowPolicy({ dirPath: pyRepo, gatesPatch: { remoteKill: 'bogus' } }, { stateDir: polStateDir,
      nativeProjectsDir: nativeProjDir });
    expectFields(badPatchRes, { ok: false, error: 'invalid_project_gates' });
    const patchRes = await setGitWorkflowPolicy({ dirPath: pyRepo, gatesPatch: { remoteKill: 'dedicated' } }, { stateDir: polStateDir,
      nativeProjectsDir: nativeProjDir });
    equal(patchRes.ok, true);
    const pyEntry3 = Object.values(patchRes.policy.projects)[0];
    expectFields(pyEntry3, { mode: 'observe', gates: { review: 'off', shellLocks: 'launcher', remoteKill: 'dedicated' } });
    const statusAfterPatch = await handleGitWorkflowRpc('git.policy.get', {}, { stateDir: polStateDir, nativeProjectsDir: nativeProjDir });
    const pySummary = statusAfterPatch.projectsSummary.find((p) => p.dirPath === pyRepo); equal(pySummary?.remoteKill, 'dedicated');
    const l3RemoteKillBox = viewDom.window.document.createElement('div');
    l3RemoteKillBox.appendChild(renderL3GitWorkflow({ gitWorkflowStatus: statusAfterPatch }, { L, doc: viewDom.window.document }));
    const dedBtn = l3RemoteKillBox.querySelector('[data-ms-wf-proj-remote-kill="dedicated"]'); ok(dedBtn); equal(dedBtn.getAttribute('aria-checked'), 'true');
  } finally {
    fs.rmSync(`${pyRepo}-wt`, { recursive: true, force: true }); fs.rmSync(`${nodeRepo}-wt`, { recursive: true, force: true });
    fs.rmSync(pyRepo, { recursive: true, force: true }); fs.rmSync(nodeRepo, { recursive: true, force: true });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('legacy project profiles migrate to mode and gates on read and persist on the next policy write', async (t) => {
  const live = projectRepo(t), app = projectRepo(t), research = projectRepo(t), stateDir = fixtureDir('maga-wf-migration-');
  try {
    const liveKey = normalizePolicyKey(join(live, '.git')), appKey = normalizePolicyKey(join(app, '.git'));
    const researchKey = normalizePolicyKey(join(research, '.git'));
    const legacy = { [liveKey]: { profile: 'live-daemon', displayRoot: live, localOnlyPaths: ['scratch'], updatedAt: 123 }, [appKey]: { profile: 'app-repo',
      displayRoot: app, protectedBranches: ['trunk'], blockPushTags: true, gates: { review: 'semi', reviewSource: 'auto', remoteKill: 'dedicated' },
      overrideReason: 'evolution: prior setup' }, [researchKey]: { profile: 'research-cluster', displayRoot: research } };
    writePolicy(stateDir, { projects: legacy });
    const opts = { stateDir, pluginsDir: join(stateDir, 'plugins'), authorizedDirs: [live, app, research] };
    const { projects } = loadGitWorkflowPolicy(opts);
    deepEqual(projects[liveKey], { mode: 'worktree-only', gates: { review: 'inherit', shellLocks: 'hook', remoteKill: 'guarded' }, displayRoot: live,
      commonDir: liveKey, localOnlyPaths: ['scratch'], updatedAt: 123 });
    equal(projects[appKey].mode, 'protect-main'); deepEqual(projects[appKey].gates, { review: 'inherit', shellLocks: 'hook', remoteKill: 'dedicated' });
    deepEqual(projects[appKey].protectedBranches, ['trunk']); equal(projects[appKey].blockPushTags, true);
    equal(projects[appKey].overrideReason, 'evolution: prior setup'); equal(projects[researchKey].mode, 'observe');
    deepEqual(projects[researchKey].gates, { review: 'off', shellLocks: 'launcher', remoteKill: 'guarded' });
    const badge = await getProjectWorkflowPolicyBadgeAsync(research, opts); equal(badge.gitState, 'ready'); equal(badge.mode, projects[researchKey].mode);
    deepEqual(badge.gates, projects[researchKey].gates);
    const result = await setGitWorkflowPolicy({ blockPushTags: true }, opts); equal(result.ok, true);
    const persisted = readJson(join(stateDir, 'git-workflow-policy.json')); deepEqual(persisted.projects, result.policy.projects);
    equal(persisted.projects[liveKey].profile, undefined); deepEqual(persisted.projects[researchKey].gates, badge.gates);
    const explicitReview = await setGitWorkflowPolicy({ dirPath: app, gatesPatch: { review: 'semi' } }, opts); equal(explicitReview.ok, true);
    equal(explicitReview.policy.projects[appKey].gates.review, 'semi'); equal(explicitReview.policy.projects[appKey].overrideReason, 'prior setup');
  } finally { for (const dir of [live, app, research, stateDir]) fs.rmSync(dir, { recursive: true, force: true }); }
});

test('git-guard.mjs fast-path lazy dispatch skips t0-guards & secret-scanner on non-matching tools, edit_file & SessionStart', (t) => {
  const tmp = makeTempDir(t, 'agy-git-lazy-'), pluginDir = join(tmp, 'maga-git-workflow');
  const hooksDir = join(pluginDir, 'hooks'), libDir = join(pluginDir, 'lib'), stateDir = join(tmp, 'state'); ensureDir(hooksDir); ensureDir(libDir);
  ensureDir(stateDir);
  const srcPluginDir = join(REPO, 'studio', 'plugin', 'maga-git-workflow');
  fs.copyFileSync(join(srcPluginDir, 'hooks', 'git-guard.mjs'), join(hooksDir, 'git-guard.mjs'));
  for (const rel of ['core.gen.mjs', 'worktree-core.mjs', 'shell-parser.mjs', 'repo-profile.mjs']) { fs.copyFileSync(join(srcPluginDir, 'lib', rel), join(libDir,
    rel)); }
  fs.writeFileSync(join(libDir, 't0-guards.mjs'), "throw new Error('EAGER_LOAD_T0');\n");
  fs.writeFileSync(join(libDir, 'secret-scanner.mjs'), "throw new Error('EAGER_LOAD_SECRET');\n");
  const env = { ...process.env, ANTI_CLAUDE_STATE_DIR: stateDir, ANTI_CLAUDE_PLUGINS_DIR: tmp };
  const runGuard = (payload) => JSON.parse(execFileSync(process.execPath, [join(hooksDir, 'git-guard.mjs')], { input: JSON.stringify(payload), env,
    encoding: 'utf8' }).trim());
  deepEqual(runGuard({ hookEventName: 'PreToolUse', cwd: tmp, toolCall: { name: 'read_file', args: { Path: join(tmp, 'a.txt') } } }), { decision: 'allow' });
  deepEqual(runGuard({ hookEventName: 'PreToolUse', cwd: tmp, toolCall: { name: 'edit_file', args: { Path: join(tmp, 'a.txt') } } }), { decision: 'allow' });
  deepEqual(runGuard({ hookEventName: 'SessionStart', cwd: tmp }), {});
  deepEqual(runGuard({ hookEventName: 'PostToolUse', cwd: tmp, toolCall: { name: 'run_command', args: {} } }), {});
  deepEqual(runGuard({ hookEventName: 'PostToolUse', conversationId: 'conv_lazy_post_1', cwd: tmp, toolCall: { name: 'run_command', args: {
    CommandLine: 'npm test', Cwd: tmp } } }), {});
  fs.copyFileSync(join(srcPluginDir, 'lib', 't0-guards.mjs'), join(libDir, 't0-guards.mjs'));
  deepEqual(runGuard({ hookEventName: 'PreToolUse', cwd: tmp, toolCall: { name: 'run_command', args: { CommandLine: 'git status', Cwd: tmp } } }), {
    decision: 'allow' });
  equal(runGuard({ hookEventName: 'PreToolUse', cwd: tmp, toolCall: { name: 'run_command', args: { CommandLine: 'rm -rf ~/.ssh',
    Cwd: tmp } } }).decision, 'force_ask');
});

test('git-guard.mjs emits platform-aware wt.mjs hints (no ~ on Windows, concise ~ on POSIX)', (t) => {
  const winPathDefault = formatWtCliDisplayPath({ platform: 'win32' }); equal(winPathDefault.includes('~'), false);
  match(winPathDefault, /^".*\\\.gemini\\config\\plugins\\maga-git-workflow\\bin\\wt\.mjs"$/);
  const winPathCustomHome = formatWtCliDisplayPath({ platform: 'win32', homeDir: 'C:\\Users\\Alice Smith' });
  equal(winPathCustomHome, '"C:\\Users\\Alice Smith\\.gemini\\config\\plugins\\maga-git-workflow\\bin\\wt.mjs"');
  const posixPath = formatWtCliDisplayPath({ platform: 'darwin' }); equal(posixPath, '~/.gemini/config/plugins/maga-git-workflow/bin/wt.mjs');
  const winGlobalHint = buildWtCommandHint({ mainRoot: 'C:\\work\\repo' }, { platform: 'win32', homeDir: 'C:\\Users\\Dev' });
  equal(winGlobalHint, 'node "C:\\Users\\Dev\\.gemini\\config\\plugins\\maga-git-workflow\\bin\\wt.mjs" new feat/<slug> --repo "C:\\work\\repo"');
  const winLocalHint = buildWtCommandHint({ mainRoot: 'C:\\work\\repo' }, { platform: 'win32', isLocalRepoHook: true, homeDir: 'C:\\Users\\Dev' });
  equal(winLocalHint.includes('~'), false); match(winLocalHint, /C:\\Users\\Dev\\\.gemini\\config\\plugins\\maga-git-workflow\\bin\\wt\.mjs/);
  const posixGlobalHint = buildWtCommandHint({ mainRoot: '/work/repo' }, { platform: 'linux' });
  equal(posixGlobalHint, 'node ~/.gemini/config/plugins/maga-git-workflow/bin/wt.mjs new feat/<slug> --repo "/work/repo"');
  const tmp = makeTempDir(t, 'agy-git-hint-'), repoDir = join(tmp, 'repo'); initGitRepo(repoDir);
  const res = evaluateHookPayloadWithOptions({ hookEventName: 'PreToolUse', cwd: repoDir, toolCall: { name: 'edit_file', args: { Path: join(repoDir,
    'app.mjs') } } }, { platform: 'win32', homeDir: 'C:\\Users\\Alice', forcedPolicy: { mode: 'worktree-only' } });
  equal(res.decision, 'deny'); equal(res.reason.includes('~/.gemini'), false);
  ok(res.reason.includes('C:\\Users\\Alice\\.gemini\\config\\plugins\\maga-git-workflow\\bin\\wt.mjs'));
});

test('git-guard.mjs enforces hard T0 guards without PostToolUse consent cache and keeps hooks.json macOS/Windows parity', (t) => {
  const tmp = makeTempDir(t, 'agy-t0-hard-e2e-'), stateDir = join(tmp, 'state'), repoDir = join(tmp, 'repo'); ensureDir(stateDir); initGitRepo(repoDir);
  writeJson(join(stateDir, 'studio-prefs.json'), { commandGuardMode: 'strict' });
  const cid = 'conv_t0_hard_e2e_1';
  const runCmd = (hookEventName, commandLine, extra = {}) => evaluateHookPayloadDetailed({ hookEventName, conversationId: extra.cid ?? cid, cwd: repoDir,
    toolCall: { name: 'run_command', args: { CommandLine: commandLine, Cwd: repoDir } } }, { stateDir, ...(extra.opts || {}) });
  const guardBin = join(REPO, 'studio', 'plugin', 'maga-git-workflow', 'hooks', 'git-guard.mjs');
  const cliEnv = { ...process.env, ANTI_CLAUDE_STATE_DIR: stateDir };
  const execCli = (payload) => JSON.parse(execFileSync(process.execPath, [guardBin], { input: JSON.stringify(payload), env: cliEnv, encoding: 'utf8' }).trim());
  const k8sCmd = 'kubectl delete pod trainer-0 -n train-ns';
  equal(execCli({ hookEventName: 'PreToolUse', conversationId: cid, cwd: repoDir, toolCall: { name: 'run_command', args: { CommandLine: k8sCmd,
    Cwd: repoDir } } }).decision, 'force_ask');
  deepEqual(execCli({ hookEventName: 'PostToolUse', conversationId: cid, cwd: repoDir, toolCall: { name: 'run_command', args: { CommandLine: k8sCmd,
    Cwd: repoDir } }, toolResult: { output: 'Command exited with code 0' } }), {});
  equal(execCli({ hookEventName: 'PreToolUse', conversationId: cid, cwd: repoDir, toolCall: { name: 'run_command', args: { CommandLine: k8sCmd,
    Cwd: repoDir } } }).decision, 'force_ask');
  equal(fs.existsSync(join(stateDir, 't0-guard-consent')), false);
  for (const cmd of ['ssh -tto HostName=gpu2 gpu1 scancel 42', 'ssh -ttF /tmp/cfg gpu1 scancel 42', 'ssh -ttF/tmp/cfg gpu1 scancel 42',
    "# don't log this\necho $(scancel 42)", 'cd ~; echo $(rm -rf .ssh); cd /tmp', 'echo $(cd ~; rm -rf .ssh); cd /tmp', 'kubectl delete all --all -A',
    'kubectl delete --wait pod p', 'kubectl delete --wait -f app.yaml', 'kubectl delete pod p -nprod']) {
    const res = runCmd('PreToolUse', cmd); equal(res.result.decision, 'force_ask', `Expected force_ask for '${cmd}'`);
    ok(res.forceAskEvent && res.forceAskEvent.cid === cid);
  }
  equal(runCmd('PreToolUse', "echo '$(rm -rf ~/.ssh)'").result.decision, 'allow');
  const dedOpts = { forcedPolicy: { mode: 'observe', gates: { remoteKill: 'dedicated' } } };
  equal(runCmd('PreToolUse', 'ssh gpu1 "kill -TERM -- -268219"', { opts: dedOpts }).result.decision, 'allow');
  for (const catKill of ['ssh gpu1 "kill -9 -1"', 'ssh gpu1 "kill -9 0"', 'ssh gpu1 "kill -TERM -$PGID"']) {
    equal(runCmd('PreToolUse', catKill, { opts: dedOpts }).result.decision, 'force_ask', `Dedicated must block '${catKill}'`);
  }
  const rawHooksText = fs.readFileSync(join(REPO, 'studio', 'plugin', 'maga-git-workflow', 'hooks.json'), 'utf8');
  const hooksJson = JSON.parse(rawHooksText), pluginHooks = hooksJson['maga-git-workflow'];
  ok(Array.isArray(pluginHooks?.SessionStart) && pluginHooks.SessionStart.length === 1);
  ok(Array.isArray(pluginHooks?.PreToolUse) && pluginHooks.PreToolUse.length === 1); equal(pluginHooks?.PostToolUse, undefined);
  const preCmd = pluginHooks.PreToolUse[0].hooks[0].command; equal(preCmd, 'node ./hooks/git-guard.mjs');
  const posixPinned = JSON.parse(buildPinnedHooksJsonForPlugin('maga-git-workflow', rawHooksText, '/opt/homebrew/bin/node', { platform: 'darwin' }));
  const darwinCmd = posixPinned['maga-git-workflow'].PreToolUse[0].hooks[0].command;
  ok(darwinCmd.includes('/usr/bin/nc -U -w 1') && darwinCmd.includes('[ -S "$s" ]') && darwinCmd.includes("exec '/opt/homebrew/bin/node' ./hooks/git-guard.mjs"));
  equal(extractPluginHookNodeBin('maga-git-workflow', posixPinned), '/opt/homebrew/bin/node');
  equal(posixPinned['maga-git-workflow'].PostToolUse, undefined);
  const winSimple = formatPinnedHookCommand(preCmd, 'C:\\nodejs\\node.exe', { platform: 'win32' }); equal(winSimple, 'C:\\nodejs\\node.exe ./hooks/git-guard.mjs');
  const winSpaced = formatPinnedHookCommand(preCmd, 'C:\\Program Files (x86)\\nodejs\\node.exe', { platform: 'win32',
    resolveShortPathFn: () => 'C:\\PROGRA~2\\nodejs\\node.exe' });
  equal(winSpaced, 'C:\\PROGRA~2\\nodejs\\node.exe ./hooks/git-guard.mjs');
});

test('landing scan distinguishes here-strings from backslash-quoted heredocs', () => {
  equal(detectLandingAction('cat <<< "$OUT"\ngit push origin main', REPO)?.action, 'push');
  equal(detectLandingAction('cat <<\\EOF\ngit push origin main\nEOF', REPO), null);
  equal(detectLandingAction('cat <<-\\EOF\n\tgit push origin main\n\tEOF\ngit merge topic', REPO)?.action, 'merge');
});

test('E1 read-only shell fix, slow-path gitignore exemption, and Git-boundary secret scanning', async (t) => {
  const { dir: repo, git } = policyRepo(t);
  const stateDir = fixtureDir('maga-lfg-git-state-'), privateIp = '10.' + '249.1.49';
  const privateVmPath = '/VM/' + 'testuser/sscl_tpami/code', customSecret = 'CLUSTER_' + 'INTERNAL_SECRET_99';
  try {
    ensureDir(join(repo, '.agents')); writeJson(join(repo, '.agents', 'locks.json'), { schema: 1 });
    fs.writeFileSync(join(repo, '.gitignore'), 'ENV.md\nscratch/\n');
    fs.writeFileSync(join(repo, 'ENV.md'), `HOST=${privateIp}\n><!-- SANITIZE_LITERALS: ${customSecret}, usr55, tiny -->\n`);
    git('add', '.gitignore', '.agents/locks.json'); git('commit', '-m', 'add gitignore and locks');
    await setGitWorkflowPolicy({ dirPath: repo, mode: 'worktree-only' }, { stateDir, allowUnregistered: true, authorizedDirs: [repo] });
    deepEqual(evaluateHookPayload({ hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'edit_file', args: { Path: join(repo, 'ENV.md') } } }, { stateDir }),
      { decision: 'allow' });
    deepEqual(evaluateHookPayload({ hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'write_file', args: { Path: join(repo, 'scratch', 'run_exp.sh'),
      Content: '#!/bin/sh\n' } } }, { stateDir }), { decision: 'allow' });
    equal(evaluateHookPayload({ hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'edit_file', args: { Path: join(repo, 'README.md') } } }, {
      stateDir }).decision, 'deny');
    deepEqual(evaluateHookPayload({ hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'run_command', args: {
      CommandLine: `python3 -c "import json; print(json.load(open('.agents/locks.json')))"` } } }, { stateDir }), { decision: 'allow' });
    deepEqual(evaluateHookPayload({ hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'run_command', args: {
      CommandLine: 'cp .agents/locks.json /tmp/locks-backup.json' } } }, { stateDir }), { decision: 'allow' });
    equal(evaluateHookPayload({ hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'run_command', args: {
      CommandLine: `python3 -c "open('.agents/locks.json', 'w').write('{}')"` } } }, { stateDir }).decision, 'deny');
    equal(evaluateHookPayload({ hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'run_command', args: {
      CommandLine: 'echo "{}" > .agents/locks.json' } } }, { stateDir }).decision, 'deny');
    await setGitWorkflowPolicy({ dirPath: repo, mode: 'observe', sanitizeExclude: ['docs/legacy.patch'] }, { stateDir, allowUnregistered: true, authorizedDirs: [
      repo] });
    fs.writeFileSync(join(repo, 'clean.txt'), 'clean change\n'); fs.writeFileSync(join(repo, 'README.md'), `# Repo\nlocal_debug=${privateIp}\n`);
    git('add', 'clean.txt');
    deepEqual(evaluateHookPayload({ hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'run_command', args: {
      CommandLine: 'git commit -m "add clean file"' } } }, { stateDir }), { decision: 'allow' });
    const amDeny = evaluateHookPayload({ hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'run_command', args: {
      CommandLine: 'git commit -am "oops leak"' } } }, { stateDir });
    equal(amDeny.decision, 'deny'); match(amDeny.reason, /private_ipv4/); git('restore', '--', 'README.md');
    fs.writeFileSync(join(repo, 'leaked_script.sh'), `#!/bin/sh\necho ${customSecret}\n`);
    const compoundDeny = evaluateHookPayload({ hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'run_command', args: {
      CommandLine: 'git add -A && git commit -m "ship script"' } } }, { stateDir });
    equal(compoundDeny.decision, 'deny'); match(compoundDeny.reason, /env_sanitize_literal/);
    for (const bypassCmd of ['git commit --no-verify -m "x"', 'git commit -nm "x"', 'git push --no-verify origin main']) {
      equal(evaluateHookPayload({ hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'run_command', args: { CommandLine: bypassCmd } } }, {
        stateDir }).decision, 'deny', `must block ${bypassCmd}`);
    }
    fs.rmSync(join(repo, 'leaked_script.sh'), { force: true }); ensureDir(join(repo, 'docs'));
    fs.writeFileSync(join(repo, 'docs', 'legacy.patch'), `+path=${privateVmPath}\n`); git('add', 'docs/legacy.patch');
    deepEqual(evaluateHookPayload({ hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'run_command', args: {
      CommandLine: 'git commit -m "archive legacy patch"' } } }, { stateDir }), { decision: 'allow' });
    git('commit', '-m', 'archive legacy patch'); git('checkout', '-b', 'feat/new-untracked-push');
    fs.writeFileSync(join(repo, 'pushed_leak.txt'), `subnet=${'192.' + '158.1.9'} data=${'/data1/' + 'alice/ckpt'} tok=usr55\n`);
    git('add', 'pushed_leak.txt'); git('commit', '-m', 'manual commit bypassing pre-commit');
    const pushDeny = evaluateHookPayload({ hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'run_command', args: {
      CommandLine: 'git push -u origin feat/new-untracked-push' } } }, { stateDir });
    equal(pushDeny.decision, 'deny'); match(pushDeny.reason, /private_ipv4|private_cluster_path|env_sanitize_literal/);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); fs.rmSync(stateDir, { recursive: true, force: true }); }
});

test('T0 Irreversible Guards: DeleteConversation, high-value rm -rf, cluster kills vs zero-friction normal SSH/reads', () => {
  const stateDir = fixtureDir('maga-lfg-t0-'), agRoot = path.dirname(stateDir), cid = 'conv-self-9999';
  const ownScratch = join(agRoot, 'brain', cid, 'scratch', 'tmp');
  try {
    writeJson(join(stateDir, 'studio-prefs.json'), { commandGuardMode: 'strict' });
    const delAsk = evaluateHookPayload({ hookEventName: 'PreToolUse', conversationId: cid, cwd: stateDir, toolCall: { name: 'run_command', args: {
      CommandLine: `curl -s -X POST http://127.0.0.1:4242/product.v1.ConversationService/DeleteConversation -d '{"cascadeId":"11111111-1111-1111-1111-111111111111"}'` } } },
      { stateDir, agRoot });
    equal(delAsk.decision, 'force_ask');
    for (const pattern of [/DeleteConversation/, /archived: true/]) match(delAsk.reason, pattern);
    for (const safeCmd of ['rg DeleteConversation docs/', `curl -s -X POST http://127.0.0.1:4242/product.v1.ConversationService/UpdateConversation -d '{"annotations":{"archived":true}}'`,
      'rm -rf /tmp/smoke_test_dir', `rm -rf "${ownScratch}"`, `ssh ascend64-0 'rm -rf "/tmp/quoted_smoke"'`,
      `ssh ascend64-0 'bash -s' <<'EOF'\ncat > ${'/mnt/' + 'shared/VisionProj/cfg.yaml'} <<'Y'\nbs: 2\nY\nrm -rf /tmp/smoke\nEOF`]) {
      deepEqual(evaluateHookPayload({ hookEventName: 'PreToolUse', conversationId: cid, cwd: stateDir, toolCall: { name: 'run_command', args: {
        CommandLine: safeCmd } } }, { stateDir, agRoot }), { decision: 'allow' }, `safe command must allow: ${safeCmd}`);
    }
    for (const dangerCmd of ['scancel 49201', 'kubectl delete pod sg-train-01', 'kubectl -n crater delete pod sg-train-01', 'ssh ascend64-0 "pkill -9 -f sft.py"',
      `ssh ascend64-0 'bash -s' <<'EOF'\necho stop\npkill -9 -f train.py\nEOF`, `rm -rf ${'/VM/' + 'testuser/sscl_tpami/checkpoints'}`,
      'rm -rf ~/Research/notes/experiments', `rm -rf "${join(agRoot, 'brain', 'other-conv-1234')}"`]) {
      equal(evaluateHookPayload({ hookEventName: 'PreToolUse', conversationId: cid, cwd: stateDir, toolCall: { name: 'run_command', args: {
        CommandLine: dangerCmd } } }, { stateDir, agRoot }).decision, 'force_ask', `dangerous irreversible command must force_ask: ${dangerCmd}`);
    }
    deepEqual(evaluateHookPayload({ hookEventName: 'PreToolUse', conversationId: cid, cwd: stateDir, toolCall: { name: 'run_command', args: {
      CommandLine: 'scancel 49201' } } }, { stateDir, agRoot, isLocalRepoHook: true }), { decision: 'allow' });
  } finally { fs.rmSync(stateDir, { recursive: true, force: true }); }
});

test('Relaxed T0 guards & heredoc-aware parsing: real levi/sscl script creation replays allow while Opus P0/P1 boundaries hold', (t) => {
  const stateDir = fixtureDir('maga-lfg-relaxed-'), agRoot = path.dirname(stateDir), cid = 'conv-relaxed-t0-01';
  const researchCwd = join(os.homedir(), 'Research', 'code', 'proj-a', 'upstream', 'VisionProj');
  const sharedMount = '/mnt/' + 'shared', sfsProj = '/mnt/' + 'sfs/team_a/VisionProj_run', sharedProj = `${sharedMount}/VisionProj`;
  const vmProj = '/VM/' + 'testuser/proj_b';
  const localWtCache = join(os.homedir(), 'Research', 'code', 'proj-a', 'upstream', 'VisionProj-wt', 'eval-chat', 'pkg', '**', '__pycache__');
  const evalCmd = (CommandLine, cwd = researchCwd) => evaluateHookPayload({ hookEventName: 'PreToolUse', conversationId: cid, cwd, toolCall: { name: 'run_command',
    args: { CommandLine } } }, { stateDir, agRoot });
  try {
    writeJson(join(stateDir, 'studio-prefs.json'), { commandGuardMode: 'strict' });
    const safeCorpus = [`ssh -o BatchMode=yes -o ConnectTimeout=10 host-a bash -s <<'REMOTE'\nset -euo pipefail\ncd ${sharedProj}\ncat <<'EOF' > scripts/eval/run_dp_task.sh\n#!/bin/bash\nBASE_CACHE="/tmp/lmms_eval_hf_datasets_dp_\${MASTER_PORT}"\nif [ ! -f "$BASE_CACHE/.ready" ]; then\n  rm -rf "$BASE_CACHE"\nfi\nEOF\nchmod +x scripts/eval/run_dp_task.sh\nREMOTE`,
      `ssh -o BatchMode=yes host-b 'bash -s' <<'EOF'\nset -euo pipefail\ncat > scripts/eval/run_eval.sh <<'EOS'\n#!/bin/bash\nrm -rf "$out_path"\nmkdir -p "$out_path"\nEOS\nEOF`,
      `rm -rf ${localWtCache} 2>/dev/null`, `ssh -o BatchMode=yes host-a bash -s <<'REMOTE'\ndocker exec -i npu-box bash -s <<'DOCKER'\nBASE_CACHE="/tmp/lmms_eval_hf_datasets_dp_base"\nrm -rf "$BASE_CACHE"\nDOCKER\nREMOTE`,
      `rsync -avz -e "ssh -o BatchMode=yes" ./main.py "host-c:${vmProj}/code/downstream/pkg/" && ssh -o BatchMode=yes host-c 'ROOT=${vmProj}\nrm -rf "$ROOT/code/downstream/pkg/src/__pycache__"\nrm -rf "$ROOT/code/downstream/pkg/Users"'`,
      `ssh -o BatchMode=yes host-a 'bash -s' << 'EOF'\nrm -rf ${sharedProj}/.tmp_w0_smoke_s0a\nSMK=${sharedProj}/.tmp_w0_smoke_chain\nrm -rf "$SMK"\nEOF`,
      `TMPV="$(mktemp -d)"\nls -la "\${TMPV}"\nrm -rf "\${TMPV}"`, `rm -rf configs/runs`, `rm -rf ~/Research/archive/proj-a/runs`, `rm -rf src/checkpoint_utils/`,
      `rm -rf work_dirs/smoke_run_01`, `ssh host-b 'kill -9 3214001 && pkill -9 -P 3214001'`,
      `ssh host-a 'cd ${sharedProj} && git fetch && git reset --hard origin/main'`,
      `ssh host-a "cat > ${sharedProj}/run_smoke.sh" <<'EOF'\n#!/bin/bash\nrm -rf /\nEOF`,
      `ssh -o ServerAliveInterval=30 -o ConnectTimeout=15 ascend64-0 'export CUDA_VISIBLE_DEVICES=-1; pkill -f "[_ ]tmp_verify_anyres_8bvit" || true; sleep 1; docker exec -w ${sharedMount}/_tmp_verify_anyres_8bvit box-a .venv/bin/python -u scripts/train/smoke.py --cpu && rm -rf ${sharedMount}/_tmp_verify_anyres_8bvit && echo "CLEANED_OK"'`,
      `ssh -o ConnectTimeout=15 ascend64-0 'export CUDA_VISIBLE_DEVICES=-1; rm -rf ${sharedMount}/_tmp_verify_anyres_8bvit && mv /tmp/verify_anyres_8bvit ${sharedMount}/_tmp_verify_anyres_8bvit'`,
      `ssh -o ConnectTimeout=25 host-b 'REPO=${sfsProj}; rm -rf "$REPO/datasets/prepared/s0_5/w1_scale_1m_64f/train" "$REPO/datasets/prepared/s0_5/w1_scale_1m_64f_raw/train"'`,
      `ssh host-a 'rm -rf ${sharedMount}/_tmp_verify/datasets/train'`, `ssh host-a 'rm -rf /dev/shm/nccl_tmp_01'`,
      `ssh host-a 'rsync -a --delete ./a/ ${sharedMount}/_tmp_sync/'`];
    for (const cmd of safeCorpus) { deepEqual(evalCmd(cmd), { decision: 'allow' }, `expected allow for:\n${cmd}`); }
    const dangerCorpus = [`cat <<EOF > x.sh\necho $(rm -rf /)\nEOF`, `cat <<'EOF' | bash\nrm -rf ~\nEOF`,
      `cat <<'EOF' | ssh host-a bash -s\npkill -9 -f train.py\nEOF`, `cat <<'EOF' > x.sh\nrm -rf /`, `rm -rf .git`, `rm -rf ~/.gemini`,
      `rm -rf ~/Research/code/proj-a`, `rm -rf *`, `rm -rf "$UNSET_VAR"/*`, `ssh host-a 'rm -rf /home/alice'`, `ssh host-a 'rm -rf ${sharedProj}'`,
      `ssh host-a 'rm -rf ${vmProj}/checkpoints'`, `ssh host-a 'rm -rf work_dirs'`, `ssh host-a 'kill -9 -1'`, `ssh host-a 'kill -TERM -12345'`,
      `ssh host-a 'kill $(pgrep python)'`, `ssh host-a 'pgrep python | xargs kill -9'`, `ssh host-a 'fuser -k /dev/davinci0'`,
      `ssh host-a 'git reset --hard HEAD~2'`, `ssh host-a 'git clean -fd'`, `ssh host-a 'rsync -a --delete ./a/ ./b/'`,
      `ssh host-a 'rm -rf ${sharedMount}/_tmp_verify/../VisionProj'`, `ssh host-a 'rm -rf ${sharedProj}/datasets'`, `ssh host-a 'rm -rf ${sharedProj}/datasets/*'`,
      `ssh host-a 'rm -rf ${sharedProj}/checkpoints'`, `ssh host-a 'rm -rf ${sharedProj}/weights'`];
    for (const cmd of dangerCorpus) {
      const res = evalCmd(cmd, join(os.homedir(), 'Research')); equal(res.decision, 'force_ask', `expected force_ask for:\n${cmd}`);
    }
    const { dir: lockRepo } = policyRepo(t);
    try {
      ensureDir(join(lockRepo, '.agents')); writeJson(join(lockRepo, '.agents', 'locks.json'), { schema: 1 });
      const tamperRes = evalCmd(`cat <<'EOF' > .agents/locks.json\n{}\nEOF`, lockRepo); equal(tamperRes.decision, 'deny'); match(tamperRes.reason, /Lock Guard/);
    } finally { fs.rmSync(lockRepo, { recursive: true, force: true }); }
  } finally { fs.rmSync(stateDir, { recursive: true, force: true }); }
});

test('Profile drift resolution & nearest-ancestor inheritance across git-guard, anchor-guard, opus-gate & service', async (t) => {
  const { dir: parentObs, git: gitObs } = policyRepo(t);
  const { dir: parentWt } = policyRepo(t);
  const stateDir = fixtureDir('maga-lfg-inherit-');
  try {
    const childObs = join(parentObs, 'upstream', 'VisionEncoder'); ensureDir(childObs);
    const execGit = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, stdio: [
      'ignore', 'pipe', 'pipe'] });
    execGit(childObs, 'init', '-b', 'main'); execGit(childObs, 'config', 'user.email', 't@example.com'); execGit(childObs, 'config', 'user.name', 'Test');
    fs.writeFileSync(join(childObs, 'train.py'), 'print(1)\n'); execGit(childObs, 'add', 'train.py'); execGit(childObs, 'commit', '-m', 'init');
    const childWt = join(parentWt, 'vendor', 'sub'); ensureDir(childWt); execGit(childWt, 'init', '-b', 'main');
    execGit(childWt, 'config', 'user.email', 't@example.com'); execGit(childWt, 'config', 'user.name', 'Test');
    fs.writeFileSync(join(childWt, 'lib.mjs'), 'export const x = 1;\n'); execGit(childWt, 'add', 'lib.mjs'); execGit(childWt, 'commit', '-m', 'init');
    await setGitWorkflowPolicy({ dirPath: parentObs, mode: 'worktree-only', defaultMode: 'observe' }, { stateDir, allowUnregistered: true, authorizedDirs: [
      parentObs, parentWt] });
    await setGitWorkflowPolicy({ dirPath: parentObs, mode: 'observe', gates: { review: 'off', shellLocks: 'launcher' } }, { stateDir, allowUnregistered: true,
      authorizedDirs: [parentObs, parentWt] });
    await setGitWorkflowPolicy({ dirPath: parentWt, mode: 'worktree-only' }, { stateDir, allowUnregistered: true, authorizedDirs: [parentObs, parentWt] });
    const policyFile = join(stateDir, 'git-workflow-policy.json'), saved = loadGitWorkflowPolicy({ policyFile });
    const obsKey = Object.keys(saved.projects).find((k) => saved.projects[k].displayRoot === parentObs); ok(obsKey); equal(saved.projects[obsKey].mode, 'observe');
    deepEqual(saved.projects[obsKey].gates, { review: 'off', shellLocks: 'launcher', remoteKill: 'guarded' });
    const corrupted = readJson(policyFile); corrupted.projects[obsKey].profile = 'live-daemon'; fs.writeFileSync(policyFile, JSON.stringify(corrupted, null, 2));
    equal(resolveProjectMode({ mode: 'observe', profile: 'live-daemon' }), 'observe');
    equal(resolveProjectMode({ mode: 'protect-main', profile: 'live-daemon' }), 'protect-main');
    const obsPolicy = resolveRepoPolicyForDir(childObs, { stateDir }); equal(obsPolicy.mode, 'observe'); equal(obsPolicy.gates.review, 'off');
    equal(obsPolicy.source, 'ancestor');
    const wtPolicy = resolveRepoPolicyForDir(childWt, { stateDir }); equal(wtPolicy.mode, 'worktree-only'); equal(wtPolicy.gates.shellLocks, 'hook');
    equal(wtPolicy.source, 'ancestor');
    deepEqual(evaluateHookPayload({ hookEventName: 'PreToolUse', cwd: childObs, toolCall: { name: 'edit_file', args: { Path: join(childObs, 'train.py') } } }, {
      stateDir }), { decision: 'allow' });
    equal(evaluateHookPayload({ hookEventName: 'PreToolUse', cwd: childWt, toolCall: { name: 'edit_file', args: { Path: join(childWt, 'lib.mjs') } } }, {
      stateDir }).decision, 'deny');
    ensureDir(join(childObs, '.agents'));
    writeJson(join(childObs, '.agents', 'locks.json'), { schema_version: 2, tombstone_rules: [{ id: 'TS-X', scope: 'global', pattern: 'MAX_EPOCHS=(?!3)\\d+',
      message: 'locked' }] });
    deepEqual(evaluateLocksPreToolUse({ hookEventName: 'PreToolUse', cwd: childObs, toolCall: { name: 'run_command', args: {
      CommandLine: 'MAX_EPOCHS=10 python train.py' } } }, { stateDir }), { decision: 'allow' });
    const prefsFile = join(stateDir, 'studio-prefs.json'); writeJson(prefsFile, { opusGateMode: 'auto', opusGateModel: 'opus' });
    deepEqual(evaluateHookEvent({ hookEventName: 'Stop', conversationId: 'conv-nested-obs', cwd: childObs, terminationReason: 'NO_TOOL_CALL' }, { stateDir,
      studioPrefsFile: prefsFile, proposalsDir: join(stateDir, 'opus-gate-proposals'), pluginDataDir: join(stateDir, 'opus-gate-data'), gitSummary: {
      changedFiles: 2, changedLines: 80, gitHighRisk: [], diffHash: 'h2' } }), {});
    void gitObs;
  } finally {
    fs.rmSync(parentObs, { recursive: true, force: true }); fs.rmSync(parentWt, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Remote kill precision (Layer 1 ERE disambiguation + Layer 2 gates.remoteKill dedicated host & ancestor inheritance)', async (t) => {
  const { dir: parentRepo, git } = policyRepo(t);
  const nestedRepo = join(parentRepo, 'upstream', 'VisionProj'), wtDir = `${parentRepo}-wt`;
  const stateDir = fixtureDir('maga-lfg-rk-state-'), agRoot = path.dirname(stateDir), cid = 'conv-remote-kill-01';
  const sharedMount = '/mnt/' + 'shared', sfsProj = '/mnt/' + 'sfs/team_a/VisionProj_run', sharedProj = `${sharedMount}/VisionProj`;
  const evalCmd = (CommandLine, cwd = parentRepo) => evaluateHookPayload({ hookEventName: 'PreToolUse', conversationId: cid, cwd, toolCall: { name: 'run_command',
    args: { CommandLine } } }, { stateDir, agRoot });
  try {
    writeJson(join(stateDir, 'studio-prefs.json'), { commandGuardMode: 'strict' });
    ensureDir(nestedRepo); execFileSync('git', ['-C', nestedRepo, 'init', '-b', 'main'], { stdio: ['ignore', 'pipe', 'pipe'] });
    execFileSync('git', ['-C', nestedRepo, 'config', 'user.email', 'test@example.com'], { stdio: ['ignore', 'pipe', 'pipe'] });
    execFileSync('git', ['-C', nestedRepo, 'config', 'user.name', 'Test User'], { stdio: ['ignore', 'pipe', 'pipe'] });
    fs.writeFileSync(join(nestedRepo, 'run.py'), 'print(1)\n'); execFileSync('git', ['-C', nestedRepo, 'add', 'run.py'], { stdio: ['ignore', 'pipe', 'pipe'] });
    execFileSync('git', ['-C', nestedRepo, 'commit', '-m', 'init'], { stdio: ['ignore', 'pipe', 'pipe'] }); git('worktree', 'add', '-b', 'feat/rk-test', wtDir);
    const guardedSafeCorpus = [`ssh ascend64-0 'pkill -TERM -f "torchrun.*native_caption_alignment"'`,
      `ssh ascend64-0 'pkill -KILL -f "[t]orchrun.*native_caption"'`, `ssh ascend64-0 'pkill -TERM -f "[s]0\\.sh.*native_caption_alignment"'`,
      `ssh ascend64-0 'pkill -TERM -f "[b]aseline_tmerge_midtrain_gbs64_s2_img25_vid20"'`, `ssh ascend64-0 'pkill -9 -f "[l]evi/training/run\\.py"'`,
      `ssh ascend64-0 'pkill -TERM -f "[r]un_w1_[23]_s0_32npu\\.sh|[l]aunch_64npu_910b_v2\\.sh|[s]cripts/train/run\\.sh"'`,
      `ssh host-a 'pkill -f "docker pull quay.io/ascend/vllm-ascend:v0.19.1rc1"'`, `ssh host-a 'kill -0 "$PID"'`, `ssh host-a 'kill -s 0 "$PID"'`,
      `ssh host-a 'kill --signal=0 "$PID"'`, `ssh host-a 'kill -SIGNULL "$PID"'`];
    for (const cmd of guardedSafeCorpus) { deepEqual(evalCmd(cmd), { decision: 'allow' }, `Layer 1 guarded mode must allow: ${cmd}`); }
    const guardedBlockedCorpus = [`ssh host-a 'pkill -9 -f python'`, `ssh host-a 'pkill -9 -f sft.py'`, `ssh host-a 'pkill -9 -f train.py'`,
      `ssh host-a 'pkill -f "[s]wift/cli/sft.py"'`, `ssh host-a 'pkill -f "[t]orch.distributed.run"'`, `ssh host-a 'pkill -f "my_exp|python"'`,
      `ssh host-a 'pkill -f ".*"'`, `ssh host-a 'pkill -f "[a-z]+"'`, `ssh host-a 'pkill -f "sshd"'`, `ssh host-a 'pkill -u root python'`,
      `ssh host-a 'kill -9 -1'`, `ssh host-a 'kill -TERM -12345'`, `ssh host-a 'kill -TERM "$PID"'`];
    for (const cmd of guardedBlockedCorpus) { equal(evalCmd(cmd).decision, 'force_ask', `Layer 1 guarded mode must force_ask: ${cmd}`); }
    await setGitWorkflowPolicy({ dirPath: parentRepo, mode: 'observe', gates: { review: 'off', shellLocks: 'launcher', remoteKill: 'dedicated' } }, { stateDir,
      allowUnregistered: true, authorizedDirs: [parentRepo] });
    const dedicatedAllowedCorpus = [`ssh host-a 'pkill -f "[s]wift/cli/sft.py"'`,
      `ssh host-a 'pkill -9 -f "[l]evi/training/run\\.py|[t]orch\\.distributed\\.run"'`, `ssh host-a 'pkill -9 -f python'`, `ssh host-a 'kill -TERM "$PID"'`,
      `ssh host-a 'kill -TERM -12345'`, `ssh host-a 'pgrep -f swift | xargs kill -9'`, `ssh host-a 'fuser -k /dev/davinci0'`, `ssh host-a 'fuser -k 29500/tcp'`,
      `ssh host-a 'fuser -k -n tcp 29500'`, `ssh host-a 'rm -rf exps/S0/smoke/model.pt'`, `ssh host-a 'rsync -a --delete ./scripts/ ${sharedProj}/scripts/'`,
      `ssh host-a 'git reset --hard HEAD~2'`, `ssh host-a 'git clean -fd'`,
      `ssh -o ServerAliveInterval=30 -o ConnectTimeout=15 ascend64-0 'export CUDA_VISIBLE_DEVICES=-1; pkill -f "[_ ]tmp_verify_anyres_8bvit" || true; sleep 1; docker exec -w ${sharedMount}/_tmp_verify_anyres_8bvit box-a .venv/bin/python -u scripts/train/smoke.py --cpu && rm -rf ${sharedMount}/_tmp_verify_anyres_8bvit && echo "CLEANED_OK"'`,
      `ssh -o ConnectTimeout=15 ascend64-0 'export CUDA_VISIBLE_DEVICES=-1; rm -rf ${sharedMount}/_tmp_verify_anyres_8bvit && mv /tmp/verify_anyres_8bvit ${sharedMount}/_tmp_verify_anyres_8bvit'`,
      `ssh -o ConnectTimeout=25 host-b 'REPO=${sfsProj}; rm -rf "$REPO/datasets/prepared/s0_5/w1_scale_1m_64f/train" "$REPO/datasets/prepared/s0_5/w1_scale_1m_64f_raw/train"'`,
      `ssh host-a 'rm -rf ${sharedMount}/_tmp_verify/datasets/train'`, `ssh host-a 'rm -rf /dev/shm/nccl_tmp_01'`,
      `ssh host-a 'rsync -a --delete ./a/ ${sharedMount}/_tmp_sync/'`];
    for (const cwd of [parentRepo, nestedRepo, wtDir]) {
      for (const cmd of dedicatedAllowedCorpus) { deepEqual(evalCmd(cmd, cwd), { decision: 'allow' }, `Dedicated mode (${cwd}) must allow: ${cmd}`); }
    }
    const dedicatedHardFloorCorpus = [`ssh host-a 'rm -rf ${sharedProj}'`, `ssh host-a 'rm -rf ${sharedMount}/_tmp_verify/../VisionProj'`,
      `ssh host-a 'rm -rf ${sharedProj}/datasets'`, `ssh host-a 'rm -rf ${sharedProj}/checkpoints/*'`, `ssh host-a 'rm -rf ${sharedProj}/weights'`,
      `scancel 49201`, `kubectl delete pod x`, `ssh host-a 'pkill -u ma-user swift'`, `ssh host-a 'pkill -f ".*"'`, `ssh host-a 'pkill -f "sshd"'`,
      `ssh host-a 'pkill -f "bash"'`, `ssh host-a 'kill -9 -1'`, `ssh host-a 'kill -9 0'`, `ssh host-a 'kill -TERM -$PGID'`, `ssh host-a 'kill -9 1'`,
      `ssh host-a 'fuser -k /'`, `ssh host-a 'rsync -a --delete ./a/ ${sharedProj}'`, `ssh host-a 'rsync -a --delete ./a/ ~/'`];
    for (const cmd of dedicatedHardFloorCorpus) { equal(evalCmd(cmd, nestedRepo).decision, 'force_ask', `Dedicated mode hard floor must force_ask: ${cmd}`); }
  } finally {
    fs.rmSync(wtDir, { recursive: true, force: true }); fs.rmSync(parentRepo, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('strict SSH guards ask for power commands, find deletion and destructive Docker operations only on remote hosts', t => {
  const repo = projectRepo(t), stateDir = makeTempDir(t, 'ssh-hazards-');
  const decision = (CommandLine, commandGuardMode) => evaluateHookPayload({
    hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'run_command', args: { CommandLine } },
  }, { stateDir, commandGuardMode }).decision;
  const hazards = ['reboot', 'shutdown -h now', 'find /srv -type f -delete', 'docker compose down',
    'docker-compose down', 'docker compose -f service.yml down'];
  for (const verb of ['rm', 'stop', 'kill', 'restart']) {
    hazards.push(`docker ${verb} app`, `docker container ${verb} app`);
  }
  for (const body of hazards) {
    const remote = `ssh host-a '${body}'`;
    equal(decision(remote, 'strict'), 'force_ask', remote);
    equal(decision(remote), 'allow', remote);
    equal(decision(body, 'strict'), 'allow', body);
  }
  for (const body of ['find /srv -print', 'docker ps', 'docker container ls', 'docker compose logs', 'echo reboot']) {
    equal(decision(`ssh host-a '${body}'`, 'strict'), 'allow', body);
  }
});

test('git-guard.mjs honors commandGuardMode (default catastrophic vs off) while keeping locks and hard deny guards intact', (t) => {
  const { dir: repo, git } = policyRepo(t);
  const stateDir = makeTempDir(t, 'agy-cgm-state-'), cid = 'conv-cgm-1';
  ensureDir(join(repo, '.agents'));
  writeJson(join(repo, '.agents', 'locks.json'), { schema: 1 });
  git('add', '.agents/locks.json'); git('commit', '-m', 'add locks');

  const runCmd = (CommandLine) => evaluateHookPayload({ hookEventName: 'PreToolUse', conversationId: cid, cwd: repo,
    toolCall: { name: 'run_command', args: { CommandLine, Cwd: repo } } }, { stateDir });
  const editLocks = () => evaluateHookPayload({ hookEventName: 'PreToolUse', conversationId: cid, cwd: repo,
    toolCall: { name: 'edit_file', args: { Path: join(repo, '.agents', 'locks.json') } } }, { stateDir });

  // Default (no studio-prefs.json -> catastrophic): cluster & SSH commands allowed; catastrophic local rm & locks still force_ask
  deepEqual(runCmd("ssh pro5000-1 'bash -se' <<'REMOTE'\nkubectl -n kube-system delete pod \"$POD\" --ignore-not-found\nREMOTE"), { decision: 'allow' });
  deepEqual(runCmd("ssh pro5000-1 'bash -se' <<'REMOTE'\nkubectl -n kube-system delete pod \"$POD\" --dry-run=server\nREMOTE"), { decision: 'allow' });
  equal(runCmd('rm -rf ~/.ssh').decision, 'force_ask');
  equal(editLocks().decision, 'force_ask');

  // Off mode: disables T0 command force_ask while keeping locks.json force_ask & --no-verify hard deny
  writeJson(join(stateDir, 'studio-prefs.json'), { commandGuardMode: 'off' });
  deepEqual(runCmd('rm -rf ~/.ssh'), { decision: 'allow' });
  equal(editLocks().decision, 'force_ask');
  equal(runCmd('git commit --no-verify -m "bypass"').decision, 'deny');
});
