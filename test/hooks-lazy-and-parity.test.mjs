import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  DEFAULT_KILL_GRACE_MS,
  defaultIsPidAlive,
  killProcessTree,
  resolveCodexExecutable,
  resolveCodexSpawnSpec,
} from '../core/shared/codex-process.mjs';
import {
  PROTECTED_BRANCHES,
  VALID_WORKFLOW_MODES,
  findNearestGitCandidateDir,
  getDefaultStateDir,
  gitExecEnv,
  hasValidLocalGuardrail,
  isForeignRepoForLocalHook,
  isInsideDir,
  readWorkflowPolicy,
  resolveEffectiveProjectPolicy,
  resolveExistingPrefixRealpath,
  resolveGitContext,
  resolveGitContextDetailed,
  resolveLocalHookCommonDirKey,
} from '../core/shared/git-workflow-core.mjs';
import { reconcileCodexPlugin, isCodexPluginInstalled } from '../studio/daemon/codex-service.mjs';
import { buildInstallPlan, formatInstallPlanText } from '../studio/install-manifest.mjs';
import {
  evaluateActionLoopPostToolUse,
  evaluateStopBoundary,
} from '../studio/plugin/maga-anchors/hooks/anchor-guard.mjs';
import { isAnchorRecordToolCall } from '../studio/plugin/maga-anchors/hooks/lib/reanchor.mjs';
import { ADOPTION_FILE_NAME } from '../studio/plugin/maga-anchors/hooks/lib/pulse-adoption.mjs';
import { dispatchJsonRpcMessage } from '../studio/plugin/maga-anchors/mcp/anchors-mcp-server.mjs';
import {
  buildWtCommandHint,
  evaluateHookPayloadWithOptions,
  formatWtCliDisplayPath,
} from '../studio/plugin/maga-git-workflow/hooks/git-guard.mjs';
import { evaluate as evaluateSubagentWait } from '../studio/plugin/maga-opus-gate/hooks/roles/subagent-wait.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const realpathNative = fs.realpathSync.native || fs.realpathSync;

function makeTempDir(t, prefix) {
  const dir = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['-C', repoDir, 'init', '-b', 'main'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.local'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'app.mjs'), 'export const x = 1;\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', 'app.mjs'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' });
}

test('anchor-guard.mjs fast-path lazy dispatch skips reanchor, pulse-adoption & node:sqlite on PreToolUse / non-anchor PostToolUse / Stop', (t) => {
  const tmp = makeTempDir(t, 'agy-anchor-lazy-');
  const hooksDir = path.join(tmp, 'hooks');
  const libDir = path.join(hooksDir, 'lib');
  const stateDir = path.join(tmp, 'state');
  const pluginDataDir = path.join(tmp, 'plugin-data');
  fs.mkdirSync(libDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(pluginDataDir, { recursive: true });

  const srcHooksDir = path.join(REPO, 'studio', 'plugin', 'maga-anchors', 'hooks');
  fs.copyFileSync(path.join(srcHooksDir, 'anchor-guard.mjs'), path.join(hooksDir, 'anchor-guard.mjs'));
  fs.copyFileSync(path.join(srcHooksDir, 'lib', 'anchor-paths.mjs'), path.join(libDir, 'anchor-paths.mjs'));
  fs.copyFileSync(path.join(srcHooksDir, 'lib', 'core.gen.mjs'), path.join(libDir, 'core.gen.mjs'));
  // Sabotage lazy modules so any eager import immediately throws
  fs.writeFileSync(path.join(libDir, 'reanchor.mjs'), "throw new Error('EAGER_LOAD_REANCHOR');\n", 'utf8');
  fs.writeFileSync(path.join(libDir, 'pulse-adoption.mjs'), "throw new Error('EAGER_LOAD_PULSE');\n", 'utf8');

  const env = {
    ...process.env,
    ANTI_CLAUDE_STATE_DIR: stateDir,
    PLUGIN_DATA: pluginDataDir,
    ANTI_CLAUDE_CONVERSATIONS_DIR: path.join(tmp, 'conversations'),
    ANTI_CLAUDE_BRAIN_DIR: path.join(tmp, 'brain'),
  };
  const runHook = (payload) =>
    JSON.parse(
      execFileSync(process.execPath, [path.join(hooksDir, 'anchor-guard.mjs')], {
        input: JSON.stringify(payload),
        env,
        encoding: 'utf8',
      }).trim()
    );

  assert.deepEqual(
    runHook({ hookEventName: 'PreToolUse', conversationId: 'conv_lazy_1', cwd: tmp, toolCall: { name: 'read_file', args: { Path: path.join(tmp, 'a.txt') } } }),
    { decision: 'allow' }
  );
  assert.deepEqual(
    runHook({ hookEventName: 'PreToolUse', conversationId: 'conv_lazy_1', cwd: tmp, toolCall: { name: 'edit_file', args: { Path: path.join(tmp, 'a.txt') } } }),
    { decision: 'allow' }
  );
  assert.deepEqual(
    runHook({ hookEventName: 'PreToolUse', conversationId: 'conv_lazy_1', cwd: tmp, toolCall: { name: 'run_command', args: { CommandLine: 'echo ok', Cwd: tmp } } }),
    { decision: 'allow' }
  );
  assert.deepEqual(
    runHook({ hookEventName: 'PostToolUse', conversationId: 'conv_lazy_1', cwd: tmp, toolCall: { name: 'edit_file', args: { Path: path.join(tmp, 'a.txt') } }, toolResult: { output: 'ok' } }),
    {}
  );
  assert.deepEqual(
    runHook({ hookEventName: 'Stop', conversationId: 'conv_lazy_1' }),
    {}
  );

  // Verify node:sqlite is NOT loaded during import of sqlite.mjs, anchor-guard (incl. Stop without .db & readCompactionGenerationCount without .db), or compact-check fast path
  const sqliteUrl = pathToFileURL(path.join(REPO, 'core', 'shared', 'sqlite.mjs')).href;
  const guardUrl = pathToFileURL(path.join(REPO, 'studio', 'plugin', 'maga-anchors', 'hooks', 'anchor-guard.mjs')).href;
  const compactUrl = pathToFileURL(path.join(REPO, 'studio', 'plugin', 'maga-auto-compact', 'hooks', 'compact-check.mjs')).href;
  const sqliteCheck = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { getDatabaseSync, inspectSqliteFiles } from ${JSON.stringify(sqliteUrl)};
       import { evaluateLocksPreToolUse, evaluateActionLoopPostToolUse, evaluateStopBoundary, readCompactionGenerationCount } from ${JSON.stringify(guardUrl)};
       import { evaluateCompactHookEvent, readConversationContextSnapshot } from ${JSON.stringify(compactUrl)};
       const opts = { stateDir: ${JSON.stringify(stateDir)}, pluginDataDir: ${JSON.stringify(pluginDataDir)}, conversationsDir: ${JSON.stringify(path.join(tmp, 'conversations'))} };
       inspectSqliteFiles(${JSON.stringify(path.join(tmp, 'missing.db'))});
       evaluateLocksPreToolUse({ hookEventName: 'PreToolUse', conversationId: 'conv_nosql_1', cwd: ${JSON.stringify(tmp)}, toolCall: { name: 'read_file', args: {} } }, opts);
       evaluateActionLoopPostToolUse({ hookEventName: 'PostToolUse', conversationId: 'conv_nosql_1', cwd: ${JSON.stringify(tmp)}, toolCall: { name: 'run_command', args: { CommandLine: 'echo ok' } }, toolResult: { output: 'ok' } }, opts);
       evaluateStopBoundary({ hookEventName: 'Stop', conversationId: 'conv_nosql_1' }, opts);
       readCompactionGenerationCount('conv_nosql_1', opts);
       evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: 'conv_nosql_1', stopReason: 'TOOL_CALL' }, opts);
       readConversationContextSnapshot('conv_nosql_1', opts);
       const sqliteLoads = (process.moduleLoadList || []).filter((x) => /sqlite/i.test(x));
       console.log(JSON.stringify({ sqliteLoads, hasGetter: typeof getDatabaseSync === 'function' }));`,
    ],
    { encoding: 'utf8' }
  ).trim();
  const parsedSqliteCheck = JSON.parse(sqliteCheck);
  assert.equal(parsedSqliteCheck.hasGetter, true);
  assert.deepEqual(
    parsedSqliteCheck.sqliteLoads,
    [],
    'sqlite.mjs import and anchor-guard/compact-check fast/missing-db paths must never eagerly load node:sqlite'
  );
});

test('git-guard.mjs fast-path lazy dispatch skips t0-guards & secret-scanner on non-matching tools, edit_file & SessionStart', (t) => {
  const tmp = makeTempDir(t, 'agy-git-lazy-');
  const pluginDir = path.join(tmp, 'maga-git-workflow');
  const hooksDir = path.join(pluginDir, 'hooks');
  const hooksLibDir = path.join(hooksDir, 'lib');
  const libDir = path.join(pluginDir, 'lib');
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(hooksLibDir, { recursive: true });
  fs.mkdirSync(libDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const srcPluginDir = path.join(REPO, 'studio', 'plugin', 'maga-git-workflow');
  fs.copyFileSync(path.join(srcPluginDir, 'hooks', 'git-guard.mjs'), path.join(hooksDir, 'git-guard.mjs'));
  fs.copyFileSync(path.join(srcPluginDir, 'hooks', 'lib', 'core.gen.mjs'), path.join(hooksLibDir, 'core.gen.mjs'));
  for (const rel of ['core.gen.mjs', 'worktree-core.mjs', 'shell-parser.mjs', 'repo-profile.mjs']) {
    fs.copyFileSync(path.join(srcPluginDir, 'lib', rel), path.join(libDir, rel));
  }
  // Sabotage both heavy lazy modules
  fs.writeFileSync(path.join(libDir, 't0-guards.mjs'), "throw new Error('EAGER_LOAD_T0');\n", 'utf8');
  fs.writeFileSync(path.join(libDir, 'secret-scanner.mjs'), "throw new Error('EAGER_LOAD_SECRET');\n", 'utf8');

  const env = { ...process.env, ANTI_CLAUDE_STATE_DIR: stateDir, ANTI_CLAUDE_PLUGINS_DIR: tmp };
  const runGuard = (payload) =>
    JSON.parse(
      execFileSync(process.execPath, [path.join(hooksDir, 'git-guard.mjs')], {
        input: JSON.stringify(payload),
        env,
        encoding: 'utf8',
      }).trim()
    );

  // Non-matching tools & events fast-exit cleanly without loading t0-guards or secret-scanner
  assert.deepEqual(
    runGuard({ hookEventName: 'PreToolUse', cwd: tmp, toolCall: { name: 'read_file', args: { Path: path.join(tmp, 'a.txt') } } }),
    { decision: 'allow' }
  );
  assert.deepEqual(
    runGuard({ hookEventName: 'PreToolUse', cwd: tmp, toolCall: { name: 'edit_file', args: { Path: path.join(tmp, 'a.txt') } } }),
    { decision: 'allow' }
  );
  assert.deepEqual(runGuard({ hookEventName: 'SessionStart', cwd: tmp }), {});
  assert.deepEqual(runGuard({ hookEventName: 'PostToolUse', cwd: tmp, toolCall: { name: 'run_command', args: {} } }), {});

  // Restore t0-guards ONLY while keeping secret-scanner sabotaged -> non-commit/push run_command succeeds
  fs.copyFileSync(path.join(srcPluginDir, 'lib', 't0-guards.mjs'), path.join(libDir, 't0-guards.mjs'));
  assert.deepEqual(
    runGuard({ hookEventName: 'PreToolUse', cwd: tmp, toolCall: { name: 'run_command', args: { CommandLine: 'git status', Cwd: tmp } } }),
    { decision: 'allow' }
  );
});

test('maga-anchors adoption matching handles prefixed MCP tool names, hooks.json matcher & plugin.json metadata', (t) => {
  assert.equal(isAnchorRecordToolCall({ name: 'anchor_record' }), true);
  assert.equal(isAnchorRecordToolCall({ name: 'mcp_maga-anchors_anchor_record' }), true);
  assert.equal(isAnchorRecordToolCall({ name: 'mcp_maga-anchors_maga-anchors_anchor_record' }), true);
  assert.equal(isAnchorRecordToolCall({ name: 'default_api:mcp_maga-anchors_maga-anchors_anchor_record' }), true);
  assert.equal(isAnchorRecordToolCall({ name: 'maga-anchors:anchor_record' }), true);
  assert.equal(isAnchorRecordToolCall({ name: 'maga-anchors/anchor_record' }), true);
  assert.equal(isAnchorRecordToolCall({ name: 'maga-anchors.anchor_record' }), true);
  // Negative tests: foreign servers or unrelated suffixes must NOT match
  assert.equal(isAnchorRecordToolCall({ name: 'mcp_other-server_anchor_record' }), false);
  assert.equal(isAnchorRecordToolCall({ name: 'foo_anchor_record' }), false);
  assert.equal(isAnchorRecordToolCall({ name: 'other:anchor_record' }), false);
  assert.equal(
    isAnchorRecordToolCall({ name: 'call_mcp_tool', args: { ServerName: 'maga-anchors', ToolName: 'anchor_record' } }),
    true
  );
  assert.equal(
    isAnchorRecordToolCall({ name: 'call_mcp_tool', args: { ServerName: 'maga-anchors_maga-anchors', ToolName: 'anchor_record' } }),
    true
  );
  assert.equal(
    isAnchorRecordToolCall({ name: 'call_mcp_tool', args: { ServerName: 'other-server', ToolName: 'anchor_record' } }),
    false
  );
  assert.equal(isAnchorRecordToolCall({ name: 'read_file' }), false);

  // hooks.json PostToolUse matcher includes full prefixed MCP tool name
  const hooksCfg = JSON.parse(fs.readFileSync(path.join(REPO, 'studio', 'plugin', 'maga-anchors', 'hooks.json'), 'utf8'));
  const postMatcher = hooksCfg['maga-anchors'].PostToolUse[0].matcher;
  const matcherTokens = new Set(postMatcher.split('|'));
  assert.ok(matcherTokens.has('anchor_record'));
  assert.ok(matcherTokens.has('mcp_maga-anchors_anchor_record'));
  assert.ok(matcherTokens.has('mcp_maga-anchors_maga-anchors_anchor_record'));
  assert.ok(new RegExp(`^(?:${postMatcher})$`).test('mcp_maga-anchors_maga-anchors_anchor_record'));

  // plugin.json metadata is updated and removes retired proposal wording
  const pluginJson = JSON.parse(fs.readFileSync(path.join(REPO, 'studio', 'plugin', 'maga-anchors', 'plugin.json'), 'utf8'));
  assert.doesNotMatch(pluginJson.description, /verbatim user-correction|CoT comprehension/i);
  assert.match(pluginJson.description, /Lineage Working Memory v4/i);
  assert.match(pluginJson.description, /anchor_record/);
  assert.match(pluginJson.description, /\.agents\/locks\.json/);

  // End-to-end PostToolUse with prefixed MCP name updates _adoption.json calls & lastAnchorRecordEpoch
  const tmp = makeTempDir(t, 'agy-anchor-adopt-');
  const opts = {
    stateDir: path.join(tmp, 'state'),
    pluginDataDir: path.join(tmp, 'plugin-data'),
    conversationsDir: path.join(tmp, 'conversations'),
    brainDir: path.join(tmp, 'brain'),
    now: 1796970000000,
    completedCheckpointOverride: 12,
  };
  evaluateActionLoopPostToolUse(
    {
      hookEventName: 'PostToolUse',
      conversationId: 'conv_adopt_prefixed_1',
      toolCall: { name: 'mcp_maga-anchors_maga-anchors_anchor_record', args: { kind: 'user_veto' } },
      toolResult: { output: '{"ok":true,"received":true}' },
    },
    opts
  );
  const adoption = JSON.parse(fs.readFileSync(path.join(opts.pluginDataDir, ADOPTION_FILE_NAME), 'utf8'));
  assert.equal(adoption.calls, 1);
  assert.equal(adoption.sessions, 1);
  const convState = JSON.parse(fs.readFileSync(path.join(opts.pluginDataDir, 'conv_adopt_prefixed_1.json'), 'utf8'));
  assert.equal(convState.lastAnchorRecordEpoch, 12);
});

test('git-guard.mjs emits platform-aware wt.mjs hints (no ~ on Windows, concise ~ on POSIX)', (t) => {
  const winPathDefault = formatWtCliDisplayPath({ platform: 'win32' });
  assert.equal(winPathDefault.includes('~'), false, 'Windows hint must never emit unexpanded ~');
  assert.match(winPathDefault, /^".*\\\.gemini\\config\\plugins\\maga-git-workflow\\bin\\wt\.mjs"$/);

  const winPathCustomHome = formatWtCliDisplayPath({ platform: 'win32', homeDir: 'C:\\Users\\Alice Smith' });
  assert.equal(winPathCustomHome, '"C:\\Users\\Alice Smith\\.gemini\\config\\plugins\\maga-git-workflow\\bin\\wt.mjs"');

  const posixPath = formatWtCliDisplayPath({ platform: 'darwin' });
  assert.equal(posixPath, '~/.gemini/config/plugins/maga-git-workflow/bin/wt.mjs');

  const winGlobalHint = buildWtCommandHint({ mainRoot: 'C:\\work\\repo' }, { platform: 'win32', homeDir: 'C:\\Users\\Dev' });
  assert.equal(
    winGlobalHint,
    'node "C:\\Users\\Dev\\.gemini\\config\\plugins\\maga-git-workflow\\bin\\wt.mjs" new feat/<slug> --repo "C:\\work\\repo"'
  );
  const winLocalHint = buildWtCommandHint({ mainRoot: 'C:\\work\\repo' }, { platform: 'win32', isLocalRepoHook: true, homeDir: 'C:\\Users\\Dev' });
  assert.equal(winLocalHint.includes('~'), false);
  assert.match(winLocalHint, /C:\\Users\\Dev\\\.gemini\\config\\plugins\\maga-git-workflow\\bin\\wt\.mjs/);

  const posixGlobalHint = buildWtCommandHint({ mainRoot: '/work/repo' }, { platform: 'linux' });
  assert.equal(posixGlobalHint, 'node ~/.gemini/config/plugins/maga-git-workflow/bin/wt.mjs new feat/<slug> --repo "/work/repo"');

  // Verify live evaluateHookPayloadWithOptions propagates platform to deny hint
  const tmp = makeTempDir(t, 'agy-git-hint-');
  const repoDir = path.join(tmp, 'repo');
  initGitRepo(repoDir);
  const res = evaluateHookPayloadWithOptions(
    {
      hookEventName: 'PreToolUse',
      cwd: repoDir,
      toolCall: { name: 'edit_file', args: { Path: path.join(repoDir, 'app.mjs') } },
    },
    {
      platform: 'win32',
      homeDir: 'C:\\Users\\Alice',
      forcedPolicy: { mode: 'worktree-only' },
    }
  );
  assert.equal(res.decision, 'deny');
  assert.equal(res.reason.includes('~/.gemini'), false);
  assert.ok(res.reason.includes('C:\\Users\\Alice\\.gemini\\config\\plugins\\maga-git-workflow\\bin\\wt.mjs'));
});

test('uninstall.ps1 nvm/fnm lookup parity, maga-codex plan visibility & reconcileCodexPlugin prune behavior', (t) => {
  // 1. uninstall.ps1 nvm/fnm/fnm_multishells + HashSet parity
  const uninstallPs1 = fs.readFileSync(path.join(REPO, 'uninstall.ps1'), 'utf8');
  assert.match(uninstallPs1, /nvm\\\*\\node\.exe/);
  assert.match(uninstallPs1, /fnm\\node-versions\\\*\\installation\\node\.exe/);
  assert.match(uninstallPs1, /fnm_multishells\\\*\\node\.exe/);
  assert.match(uninstallPs1, /HashSet\[string\]\(\[System\.StringComparer\]::OrdinalIgnoreCase\)/);

  // 2. install-manifest.mjs + install.sh + install.ps1 expose maga-codex opt-in visibility while keeping default off
  const defaultPlan = buildInstallPlan({ platform: 'darwin' });
  assert.equal(defaultPlan.options.codexPlugin, false);
  assert.deepEqual(defaultPlan.plugins.optionalAvailable, ['maga-fast-io', 'maga-codex']);
  assert.deepEqual(defaultPlan.plugins.optionalEnabled, []);
  const defaultText = formatInstallPlanText(defaultPlan);
  assert.match(defaultText, /codex plugin=off \(opt-in\)/);
  assert.match(defaultText, /maga-codex/);

  const enabledPlan = buildInstallPlan({ platform: 'win32', codexPluginEnabled: true });
  assert.equal(enabledPlan.options.codexPlugin, true);
  assert.deepEqual(enabledPlan.plugins.optionalEnabled, ['maga-codex']);
  assert.ok(enabledPlan.touches.some((item) => item.id === 'optional-codex-plugin' && item.path.includes('maga-codex')));

  const installSh = fs.readFileSync(path.join(REPO, 'install.sh'), 'utf8');
  const installPs1 = fs.readFileSync(path.join(REPO, 'install.ps1'), 'utf8');
  assert.match(installSh, /maga-codex/);
  assert.match(installSh, /codex plugin=off \(opt-in\)/);
  assert.match(installPs1, /maga-codex/);
  assert.match(installPs1, /codex plugin=off \(opt-in\)/);

  // 3. reconcileCodexPlugin installs when enabled, prunes when disabled (leaving ~/.codex untouched), skips when absent
  const tmp = makeTempDir(t, 'agy-codex-reconcile-');
  const pluginsDir = path.join(tmp, 'plugins');
  const codexHome = path.join(tmp, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  const fakeAuthPath = path.join(codexHome, 'auth.json');
  fs.writeFileSync(fakeAuthPath, JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'test-fake-token-000' }), 'utf8');

  const skipRes = reconcileCodexPlugin({ codexPluginEnabled: false }, { pluginsDir });
  assert.equal(skipRes.ok, true);
  assert.equal(skipRes.skipped, true);
  assert.equal(skipRes.installed, false);

  const installRes = reconcileCodexPlugin({ codexPluginEnabled: true }, { pluginsDir });
  assert.equal(installRes.ok, true);
  assert.equal(installRes.installed, true);
  assert.equal(isCodexPluginInstalled({ pluginsDir }), true);

  // Failed removal must NOT report pruned: true
  const failedRemoveRes = reconcileCodexPlugin(
    { codexPluginEnabled: false },
    {
      pluginsDir,
      syncCodexFn: () => ({ ok: false, error: 'rm_failed', installed: true }),
    }
  );
  assert.equal(failedRemoveRes.ok, false);
  assert.equal(failedRemoveRes.pruned, false, 'failed codex plugin removal must never report pruned: true');
  assert.equal(isCodexPluginInstalled({ pluginsDir }), true);

  const pruneRes = reconcileCodexPlugin({ codexPluginEnabled: false }, { pluginsDir });
  assert.equal(pruneRes.ok, true);
  assert.equal(pruneRes.pruned, true);
  assert.equal(pruneRes.installed, false);
  assert.equal(pruneRes.reason, 'opt_in_disabled');
  assert.equal(isCodexPluginInstalled({ pluginsDir }), false);
  assert.equal(fs.existsSync(fakeAuthPath), true, 'pruning maga-codex must never touch user ~/.codex/auth.json');
});

test('core/shared/codex-process.mjs: executable resolution, win32 cmd shim quoting, pid liveness & process tree kill', async () => {
  assert.equal(DEFAULT_KILL_GRACE_MS, 1500);

  // POSIX resolution respects CODEX_BIN only when codexBin === 'codex'
  assert.equal(resolveCodexExecutable('codex', { platform: 'darwin', env: { CODEX_BIN: '/opt/bin/codex' } }), '/opt/bin/codex');
  assert.equal(resolveCodexExecutable('/custom/codex', { platform: 'darwin', env: { CODEX_BIN: '/opt/bin/codex' } }), '/custom/codex');

  // Win32 resolution prefers .exe over .cmd shim and falls back to .cmd wrapped in ComSpec
  const fakeExe = 'C:\\Users\\Dev\\AppData\\Local\\Programs\\codex\\codex.exe';
  const fakeCmd = 'C:\\Users\\Dev Name\\AppData\\Roaming\\npm\\codex.cmd';
  const mockFsExe = { existsSync: (p) => p === fakeExe };
  assert.equal(
    resolveCodexExecutable('codex', {
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Users\\Dev\\AppData\\Local', APPDATA: 'C:\\Users\\Dev\\AppData\\Roaming', PATH: '' },
      fsMod: mockFsExe,
    }),
    fakeExe
  );
  const directSpec = resolveCodexSpawnSpec('codex', ['exec', 'hi'], {
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\Users\\Dev\\AppData\\Local', PATH: '' },
    fsMod: mockFsExe,
  });
  assert.equal(directSpec.usedCmdShim, false);
  assert.equal(directSpec.command, fakeExe);

  const mockFsCmd = { existsSync: (p) => p === fakeCmd };
  const shimSpec = resolveCodexSpawnSpec('codex', ['review', '--prompt', 'hello "world" & ok'], {
    platform: 'win32',
    env: { APPDATA: 'C:\\Users\\Dev Name\\AppData\\Roaming', ComSpec: 'C:\\Windows\\System32\\cmd.exe', PATH: '' },
    fsMod: mockFsCmd,
  });
  assert.equal(shimSpec.usedCmdShim, true);
  assert.equal(shimSpec.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(shimSpec.spawnOptsPatch.windowsVerbatimArguments, true);
  assert.equal(shimSpec.args[0], '/d');
  assert.match(shimSpec.args[3], /codex\.cmd/);

  // defaultIsPidAlive
  assert.equal(defaultIsPidAlive(-1), false);
  assert.equal(defaultIsPidAlive(0), false);
  assert.equal(defaultIsPidAlive(1234, () => {}), true);
  assert.equal(
    defaultIsPidAlive(1234, () => {
      const e = new Error('eperm');
      e.code = 'EPERM';
      throw e;
    }),
    true
  );
  assert.equal(
    defaultIsPidAlive(1234, () => {
      const e = new Error('esrch');
      e.code = 'ESRCH';
      throw e;
    }),
    false
  );

  // killProcessTree: invalid pid, POSIX already_exited, POSIX sigterm->close, POSIX sigkill escalation, win32 taskkill
  assert.deepEqual(await killProcessTree(0), { killed: false, reason: 'invalid_pid' });

  const goneRes = await killProcessTree(4242, {
    platform: 'darwin',
    killFn: () => {
      const e = new Error('gone');
      e.code = 'ESRCH';
      throw e;
    },
  });
  assert.deepEqual(goneRes, { killed: true, method: 'already_exited' });

  const signals = [];
  const fakeChild = new EventEmitter();
  const termPromise = killProcessTree(4243, {
    platform: 'darwin',
    child: fakeChild,
    killGraceMs: 500,
    killFn: (target, sig) => signals.push([target, sig]),
  });
  fakeChild.emit('close');
  assert.deepEqual(await termPromise, { killed: true, method: 'sigterm_group' });
  assert.deepEqual(signals, [[-4243, 'SIGTERM']]);

  const escalSignals = [];
  const escalRes = await killProcessTree(4244, {
    platform: 'darwin',
    killGraceMs: 1,
    killFn: (target, sig) => escalSignals.push([target, sig]),
  });
  assert.equal(escalRes.killed, true);
  assert.equal(escalRes.method, 'sigkill_escalation');
  assert.deepEqual(escalSignals, [[-4244, 'SIGTERM'], [-4244, 'SIGKILL']]);

  const winRes = await killProcessTree(5555, {
    platform: 'win32',
    spawnFn: () => {
      const proc = new EventEmitter();
      queueMicrotask(() => proc.emit('close', 0));
      return proc;
    },
  });
  assert.deepEqual(winRes, { killed: true, method: 'taskkill', code: 0 });
});

test('core/shared/git-workflow-core.mjs: repo discovery, context, policy resolution & local guardrail validation', (t) => {
  assert.ok(PROTECTED_BRANCHES.has('main'));
  assert.ok(VALID_WORKFLOW_MODES.includes('worktree-only'));
  assert.equal(gitExecEnv().GIT_OPTIONAL_LOCKS, '0');

  const tmp = makeTempDir(t, 'agy-git-core-');
  assert.equal(getDefaultStateDir(path.join(tmp, 'st')), path.resolve(tmp, 'st'));

  // Non-git dir & non-existent nested path prefix realpath
  const plainDir = path.join(tmp, 'plain');
  fs.mkdirSync(plainDir, { recursive: true });
  assert.equal(findNearestGitCandidateDir(plainDir).hasGitHint, false);
  assert.equal(resolveGitContext(plainDir), null);
  const futureFile = path.join(plainDir, 'nested', 'new.txt');
  assert.equal(isInsideDir(futureFile, plainDir), true);
  assert.equal(isInsideDir(tmp, plainDir), false);
  assert.equal(resolveExistingPrefixRealpath(futureFile), path.join(plainDir, 'nested', 'new.txt'));

  // Real git repo + linked worktree
  const repoDir = path.join(tmp, 'repo-main');
  const wtDir = path.join(tmp, 'repo-wt');
  initGitRepo(repoDir);
  execFileSync('git', ['-C', repoDir, 'worktree', 'add', '-b', 'feat/core-test', wtDir, 'main'], { stdio: 'ignore' });

  const mainDetail = resolveGitContextDetailed(repoDir);
  assert.equal(mainDetail.error, null);
  assert.equal(mainDetail.ctx.branch, 'main');
  assert.equal(mainDetail.ctx.isLinkedWorktree, false);

  const wtCtx = resolveGitContext(wtDir);
  assert.equal(wtCtx.branch, 'feat/core-test');
  assert.equal(wtCtx.isLinkedWorktree, true);
  assert.equal(wtCtx.commonDirKey, mainDetail.ctx.commonDirKey);

  // readWorkflowPolicy: missing, corrupt, and valid
  const missingPol = readWorkflowPolicy({ stateDir: path.join(tmp, 'empty-state') });
  assert.equal(missingPol.defaultMode, 'observe');
  const corruptPath = path.join(tmp, 'corrupt.json');
  fs.writeFileSync(corruptPath, '{bad json', 'utf8');
  assert.equal(readWorkflowPolicy({ policyFile: corruptPath }).defaultMode, 'observe');

  const validPolPath = path.join(tmp, 'policy.json');
  fs.writeFileSync(
    validPolPath,
    JSON.stringify({
      defaultMode: 'protect-main',
      blockPushTags: true,
      projects: {
        [mainDetail.ctx.commonDirKey]: { mode: 'worktree-only', localOnlyPaths: ['AGENTS.md'] },
      },
    }),
    'utf8'
  );
  const loadedPol = readWorkflowPolicy({ policyFile: validPolPath });
  assert.equal(loadedPol.defaultMode, 'protect-main');
  assert.equal(loadedPol.blockPushTags, true);
  const eff = resolveEffectiveProjectPolicy(wtCtx, loadedPol);
  assert.equal(eff.mode, 'worktree-only');
  assert.deepEqual(eff.localOnlyPaths, ['AGENTS.md']);

  // Local hook foreign-repo isolation
  const otherRepo = path.join(tmp, 'other-repo');
  initGitRepo(otherRepo);
  const otherCtx = resolveGitContext(otherRepo);
  const localOpts = { isLocalRepoHook: true, localRepoRoot: repoDir };
  assert.equal(resolveLocalHookCommonDirKey(localOpts), mainDetail.ctx.commonDirKey);
  assert.equal(isForeignRepoForLocalHook(wtCtx, localOpts), false);
  assert.equal(isForeignRepoForLocalHook(otherCtx, localOpts), true);

  // hasValidLocalGuardrail: false when missing or forged, true when pointing inside .agents/hooks with engine marker
  assert.equal(hasValidLocalGuardrail(repoDir), false);
  fs.mkdirSync(path.join(repoDir, '.agents', 'hooks'), { recursive: true });
  const localHookScript = path.join(repoDir, '.agents', 'hooks', 'guard.mjs');
  fs.writeFileSync(localHookScript, '// delegates to studio/plugin/maga-git-workflow/hooks/git-guard.mjs\n', 'utf8');
  fs.writeFileSync(
    path.join(repoDir, '.agents', 'hooks.json'),
    JSON.stringify({ 'maga-git-guardrail': { PreToolUse: [{ hooks: [{ command: 'node ./hooks/guard.mjs' }] }] } }),
    'utf8'
  );
  assert.equal(hasValidLocalGuardrail(repoDir), true);

  // Forged hook without engine marker fails validation
  fs.writeFileSync(localHookScript, 'console.log("noop");\n', 'utf8');
  assert.equal(hasValidLocalGuardrail(repoDir), false);
});

test('studio/plugin/maga-opus-gate/hooks/roles/subagent-wait.mjs: depth limit, receipt cap, wait guard & budget evaluation', (t) => {
  const tmp = makeTempDir(t, 'agy-subagent-wait-');
  const baseCtx = {
    fleetActive: true,
    cid: 'child_conv_1',
    pluginDataDir: tmp,
    now: 1796970000000,
    payload: { cwd: tmp },
    repoPolicy: null,
  };

  // Inactive fleet or irrelevant event returns null
  assert.equal(evaluateSubagentWait('PreToolUse', { ...baseCtx, fleetActive: false, toolName: 'invoke_subagent', args: {} }), null);
  assert.equal(evaluateSubagentWait('PostToolUse', { ...baseCtx, toolName: 'invoke_subagent', args: {} }), null);

  // Nested invoke_subagent is strictly denied
  const nestedRes = evaluateSubagentWait('PreToolUse', { ...baseCtx, toolName: 'invoke_subagent', args: {} });
  assert.equal(nestedRes.decision, 'deny');
  assert.match(nestedRes.reason, /Depth Limit|max_depth = 1/);

  // send_message > 4096 chars is denied; <= 4096 chars passes
  const oversizeRes = evaluateSubagentWait('PreToolUse', {
    ...baseCtx,
    toolName: 'send_message',
    args: { Message: 'x'.repeat(4097) },
  });
  assert.equal(oversizeRes.decision, 'deny');
  assert.match(oversizeRes.reason, /Receipt Cap|4096/);

  const okMsgRes = evaluateSubagentWait('PreToolUse', {
    ...baseCtx,
    toolName: 'send_message',
    args: { Message: 'Concise structured receipt.' },
  });
  assert.equal(okMsgRes, null);

  // run_command with ConversationService/CreateConversation requesting disallowed opus model is denied
  const createConvRes = evaluateSubagentWait('PreToolUse', {
    ...baseCtx,
    toolName: 'run_command',
    args: {
      CommandLine: `curl -s https://192.0.2.1/ConversationService/CreateConversation -d '{"model":"claude-opus-5-5-high"}'`,
    },
  });
  assert.equal(createConvRes?.decision, 'deny');
  assert.match(createConvRes.reason, /CreateConversation Guard/);

  // PreInvocation returns null under budget ceiling
  const preInvRes = evaluateSubagentWait('PreInvocation', baseCtx);
  assert.equal(preInvRes, null);
});

test('anchors-mcp-server records adoption directly into plugin_data/maga-anchors/_adoption.json and deduplicates cleanly with PostToolUse & Stop', async (t) => {
  const tmp = makeTempDir(t, 'agy-anchor-mcp-adopt-');
  const agyDir = path.join(tmp, 'antigravity');
  const stateDir = path.join(agyDir, 'anti-claude');
  const pluginDataDir = path.join(agyDir, 'plugin_data', 'maga-anchors');
  const brainDir = path.join(agyDir, 'brain');
  const conversationsDir = path.join(agyDir, 'conversations');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(conversationsDir, { recursive: true });

  const now = 1796970500000;
  const recordArgs = {
    kind: 'verified_dead_end',
    statement: 'Setting rgba alpha on nested host layers compounds to opaque white.',
    evidence_ref: 'live-cdp-screenshot.png',
    tried: 'Translucent --background alpha 0.72',
    why_failed: 'Four nested containers multiply alpha to ~99.4% opacity',
    scope: 'session',
  };

  // 1. Direct MCP server tools/call with recordAdoption:true writes <antigravityDir>/plugin_data/maga-anchors/_adoption.json
  //    even when PLUGIN_DATA is unset (matching studio/plugin-pulse.mjs).
  const mcpResp = await dispatchJsonRpcMessage(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'anchor_record', arguments: recordArgs } },
    { antigravityDir: agyDir, recordAdoption: true, now }
  );
  const parsedToolRes = JSON.parse(mcpResp.result.content[0].text);
  assert.equal(parsedToolRes.ok, true);
  assert.match(parsedToolRes.nominationId, /^nom:[0-9a-f]{12}$/);

  const adoptionPath = path.join(pluginDataDir, ADOPTION_FILE_NAME);
  assert.equal(fs.existsSync(adoptionPath), true, 'MCP server must write _adoption.json under plugin_data/maga-anchors');
  let adoption = JSON.parse(fs.readFileSync(adoptionPath, 'utf8'));
  assert.equal(adoption.calls, 1);
  assert.equal(adoption.lastCallAt, now);

  // 2. Subsequent PostToolUse for the SAME nominationId registers session cid without double-counting calls
  const hookOpts = { antigravityDir: agyDir, stateDir, pluginDataDir, brainDir, conversationsDir, now: now + 500 };
  evaluateActionLoopPostToolUse(
    {
      hookEventName: 'PostToolUse',
      conversationId: 'conv_mcp_dedup_1',
      toolCall: { name: 'mcp_maga-anchors_maga-anchors_anchor_record', args: recordArgs },
      toolResult: { output: JSON.stringify(parsedToolRes) },
    },
    hookOpts
  );
  adoption = JSON.parse(fs.readFileSync(adoptionPath, 'utf8'));
  assert.equal(adoption.calls, 1, 'PostToolUse must deduplicate against MCP server by nominationId');
  assert.equal(adoption.sessions, 1);
  assert.ok(adoption.recentSessionIds.includes('conv_mcp_dedup_1'));

  // 3. Stop hook observing the same receipt in transcript_full.jsonl ALSO deduplicates (calls stays 1),
  //    while a brand-new receipt in transcript_full.jsonl backfills calls -> 2 even if MCP/PostToolUse missed it!
  const logDir = path.join(brainDir, 'conv_mcp_dedup_1', '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const tfPath = path.join(logDir, 'transcript_full.jsonl');
  const receipt2 = {
    ok: true,
    received: true,
    nominationId: 'nom:abcdef012345',
    kind: 'quant_anchor',
    scope: 'session',
    note: 'Nomination received; daemon verifies trajectory authority before durable commit.',
  };
  fs.writeFileSync(
    tfPath,
    [
      JSON.stringify({ step_index: 1, type: 'GENERIC', status: 'DONE', content: `Completed\n${JSON.stringify(parsedToolRes)}` }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: `Completed\n${JSON.stringify(receipt2)}` }),
      JSON.stringify({
        step_index: 3,
        type: 'GENERIC',
        status: 'DONE',
        content: `Created At: 2026-12-11T12:00:00+08:00\nShowing lines 1-2 of 2\n1: ${JSON.stringify({ ...receipt2, nominationId: 'nom:deadbeef0001' })}`,
      }),
      JSON.stringify({
        step_index: 4,
        type: 'GENERIC',
        status: 'DONE',
        content: `Command exited with code 0.\nCommand output:\n${JSON.stringify({ ...receipt2, nominationId: 'nom:deadbeef0002' })}`,
      }),
    ].join('\n') + '\n',
    'utf8'
  );
  evaluateStopBoundary({ hookEventName: 'Stop', conversationId: 'conv_mcp_dedup_1', transcriptPath: tfPath }, { ...hookOpts, now: now + 2000 });
  adoption = JSON.parse(fs.readFileSync(adoptionPath, 'utf8'));
  assert.equal(adoption.calls, 2, 'Stop deduplicates nom #1, backfills missed nom #2, and rejects read_file/run_command spoofs');

  // 4. Child-process stdio MCP server execution (isDirectMain) records adoption cleanly without leaking stdout logs
  const mcpServerPath = path.join(REPO, 'studio', 'plugin', 'maga-anchors', 'mcp', 'anchors-mcp-server.mjs');
  const childEnv = { ...process.env, ANTI_CLAUDE_ANTIGRAVITY_DIR: agyDir };
  delete childEnv.PLUGIN_DATA;
  const childOut = execFileSync(process.execPath, [mcpServerPath], {
    input:
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'anchor_record',
          arguments: {
            kind: 'quant_anchor',
            statement: 'Lock batch size to 32 for eval parity',
            evidence_ref: 'eval-run#42',
            metric_or_key: 'batch_size',
            value: '32',
          },
        },
      }) + '\n',
    env: childEnv,
    encoding: 'utf8',
  }).trim();
  const childJson = JSON.parse(childOut);
  assert.equal(childJson.id, 2);
  assert.equal(JSON.parse(childJson.result.content[0].text).ok, true);
  adoption = JSON.parse(fs.readFileSync(adoptionPath, 'utf8'));
  assert.equal(adoption.calls, 3, 'Live stdio MCP server process records adoption directly');
});
