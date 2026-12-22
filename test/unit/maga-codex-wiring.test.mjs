import { makeTempDir } from '../helpers/tmp.mjs';
import { withDomGlobals } from '../helpers/dom.mjs';
import { JSDOM } from 'jsdom';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
const HERMETIC_STATE = makeTempDir('maga-codex-wiring-state-');
process.env.ANTI_CLAUDE_STATE_DIR = HERMETIC_STATE;
process.on('exit', () => {
  try { fs.rmSync(HERMETIC_STATE, { recursive: true, force: true }); } catch {}
});
const { buildPinnedMcpConfigJson } = await import('../../core/daemon/services/plugin-sync.mjs');
const {
  CODEX_ACTIONS, CODEX_PLUGIN_FILES, CODEX_PLUGIN_NAME, backupActiveAuthToSlot, classifyAuthFile, handleCodexRpc, isCodexPluginInstalled, probeLocalCodexStatus, rewriteCodexConfigToml, saveCodexConfig, startCodexOAuthLogin,
  syncCodexPlugin
} = await import('../../core/daemon/services/codex-service.mjs');
const { classifyCodexTransport, parseCodexConfigToml } = await import('../../core/shared/codex-core.mjs');
const { RPC_CONTRACT } = await import('../../studio/shared/rpc-contract.mjs');
const { STATE_REGISTRY } = await import('../../core/daemon/services/state-gc.mjs');
const { DEFAULT_STUDIO_PREFS, sanitizeStudioPrefs } = await import('../../studio/shared/prefs-schema.mjs');
const { MANAGED_PLUGINS_DEFAULT, MANAGED_PLUGINS_OPTIONAL, buildInstallPlan } = await import('../../studio/install-manifest.mjs');
const { readRemoteStudioPrefs } = await import('../../core/daemon/remote/studio-bridge.mjs');
const { evaluateQuotaPolicy, isSelfOrHigherModel, loadPrefs, resolveReviewerSpec } = await import('../../studio/plugin/maga-opus-gate/hooks/lib/quota-probe.mjs');
const { evaluateHookEvent, evaluatePreflight } = await import('../../studio/plugin/maga-opus-gate/hooks/gate-check.mjs');
const { buildOpusHandoffBrief, getOpusGateStatus } = await import('../../core/daemon/services/opus-gate-service.mjs');
const { createStudioPrefsRuntime } = await import('../../desktop/modules/studio-prefs.mjs');
const { bindSettingsRootEvents, loadCodexStatusIfNeeded } = await import('../../desktop/modules/settings/events.mjs');
const { renderL1, renderL2Automation, renderL2Models, renderL3Codex } = await import('../../desktop/modules/settings/views.mjs');
const { REVIEWER_META, createOpusGatePillRuntime, normalizeReviewerModel } = await import('../../desktop/modules/opus-gate-pill.mjs');
const { createAutonomyPillRuntime, resolveAutonomyPillViewModel } = await import('../../desktop/modules/autonomy-pill.mjs');
const { DEFAULT_EXEC_SCHEMA_PATH, buildCodexExecPrompt, validateExecPayload } = await import('../../studio/plugin/maga-codex/mcp/lib/codex-exec.mjs');

function makeTempWorkspace(t, prefix = 'codex-wiring-') {
  const root = makeTempDir(prefix, t); const stateDir = path.join(root, 'state'); const pluginsDir = path.join(root, 'plugins'); const srcPluginDir = path.join(root, 'src-maga-codex');
  const proposalsDir = path.join(stateDir, 'opus-gate-proposals'); const pluginDataDir = path.join(stateDir, 'opus-gate-data'); const codexHome = path.join(root, 'codex-home');
  for (const dir of [stateDir, pluginsDir, srcPluginDir, proposalsDir, pluginDataDir, codexHome]) fs.mkdirSync(dir, { recursive: true });
  return { root, stateDir, pluginsDir, srcPluginDir, proposalsDir, pluginDataDir, codexHome, studioPrefsFile: path.join(stateDir, 'studio-prefs.json'), quotaStateFile: path.join(stateDir, 'quota-state.json') };
}

function slotFiles({ codexHome, pluginsDir, stateDir }) {
  const paths = { codexHome, pluginsDir, stateDir };
  const cliOpts = { ...paths, execFileSyncFn: () => 'codex-cli 0.174.0\n' }; const file = name => path.join(codexHome, name); const cfgPath = file('config.toml');
  return { paths, cliOpts, authPath: file('auth.json'), oauthSlotPath: file('auth.oauth.slot.json'), apiKeySlotPath: file('auth.apikey.slot.json'), cfgPath, readConfig: () => fs.readFileSync(cfgPath, 'utf8') };
}

function populateSyntheticCodexPluginSrc(srcDir) {
  for (const rel of CODEX_PLUGIN_FILES) {
    const abs = path.join(srcDir, rel); fs.mkdirSync(path.dirname(abs), { recursive: true });
    if (rel === 'mcp_config.json') {
      fs.writeFileSync(abs, JSON.stringify({ mcpServers: { 'maga-codex': { command: 'node', args: ['${PLUGIN_ROOT}/mcp/codex-mcp-server.mjs'], env: { PLUGIN_DIR: '${PLUGIN_ROOT}' } } } }, null, 2), 'utf8');
    } else if (rel === 'hooks.json') {
      fs.writeFileSync(abs, JSON.stringify({
        'maga-codex': {
          PreToolUse: [{
            matcher: 'call_mcp_tool|codex_review|codex_exec|codex_resume',
            hooks: [{ type: 'command', command: 'node ./hooks/codex-claim.mjs', timeout: 3 }],
          }],
        },
      }, null, 2), 'utf8');
    } else { fs.writeFileSync(abs, `// synthetic ${rel}\n`, 'utf8'); }
  }
}

function checkFields(actual, expected) { for (const [key, value] of Object.entries(expected)) assert.equal(actual[key], value, key); }

test('buildPinnedMcpConfigJson pins unquoted absolute nodeBin and expands ${PLUGIN_ROOT} across OS paths', () => {
  const raw = JSON.stringify({ mcpServers: {
    'maga-codex': { command: 'node', args: ['${PLUGIN_ROOT}/mcp/codex-mcp-server.mjs', '--root', '${PLUGIN_ROOT}'], env: { MAGA_CODEX_ROOT: '${PLUGIN_ROOT}', PLAIN: 'unchanged' } },
    other: { command: 'python3', args: ['${PLUGIN_ROOT}/helper.py'] }
  } });
  for (const [nodeBin, pluginDir, platform] of [
    ['C:\\Program Files\\nodejs\\node.exe', 'C:\\Users\\Alice Smith\\.gemini\\config\\plugins\\maga-codex', path.win32],
    ['/opt/homebrew/bin/node', '/Users/alice/.gemini/config/plugins/maga-codex', path.posix]
  ]) {
    const { mcpServers } = JSON.parse(buildPinnedMcpConfigJson(raw, { nodeBin, pluginDir })); const server = mcpServers['maga-codex']; assert.equal(server.command, nodeBin);
    assert.doesNotMatch(server.command, /^['"]/); assert.equal(server.args[0], platform.join(pluginDir, 'mcp', 'codex-mcp-server.mjs')); assert.equal(server.args[2], pluginDir);
    assert.equal(server.env.MAGA_CODEX_ROOT, pluginDir); assert.equal(server.env.PLAIN, 'unchanged'); assert.equal(mcpServers.other.command, 'python3');
  }
});

test('syncCodexPlugin installs, pins mcp_config.json, never copies auth secrets, and removes cleanly', async t => {
  const dirs = makeTempWorkspace(t, 'codex-sync-'); populateSyntheticCodexPluginSrc(dirs.srcPluginDir); const fakeAuthVal = ['sk', 'secret-do-not-copy'].join('-');
  fs.writeFileSync(path.join(dirs.codexHome, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: fakeAuthVal })); assert.equal(CODEX_PLUGIN_NAME, 'maga-codex');
  assert.ok(CODEX_PLUGIN_FILES.includes('mcp/lib/core.gen.mjs')); assert.ok(CODEX_ACTIONS.has('codex.plugin.sync')); assert.ok(CODEX_ACTIONS.has('codex.status')); assert.ok(CODEX_ACTIONS.has('codex.config.save'));
  assert.ok(CODEX_ACTIONS.has('codex.login.start')); assert.equal(isCodexPluginInstalled({ pluginsDir: dirs.pluginsDir }), false);
  const syncRes = await handleCodexRpc('codex.plugin.sync', {}, { pluginsDir: dirs.pluginsDir, pluginSrcDir: dirs.srcPluginDir, nodeExecPath: '/usr/local/bin/node', nodePathResolver: p => p });
  checkFields(syncRes, { ok: true, installed: true, pinned: true }); assert.equal(isCodexPluginInstalled({ pluginsDir: dirs.pluginsDir }), true); const targetDir = path.join(dirs.pluginsDir, 'maga-codex');
  for (const rel of CODEX_PLUGIN_FILES) { assert.equal(fs.existsSync(path.join(targetDir, rel)), true, `missing synced file ${rel}`); }
  assert.equal(fs.existsSync(path.join(targetDir, 'auth.json')), false); const mcpText = fs.readFileSync(path.join(targetDir, 'mcp_config.json'), 'utf8');
  assert.equal(mcpText.includes(['sk', 'secret-do-not-copy'].join('-')), false); const mcpParsed = JSON.parse(mcpText); assert.equal(mcpParsed.mcpServers['maga-codex'].command, '/usr/local/bin/node');
  assert.equal(mcpParsed.mcpServers['maga-codex'].args[0], path.join(targetDir, 'mcp/codex-mcp-server.mjs'));
  const hooksParsed = JSON.parse(fs.readFileSync(path.join(targetDir, 'hooks.json'), 'utf8'));
  assert.match(hooksParsed['maga-codex'].PreToolUse[0].hooks[0].command, /\/usr\/local\/bin\/node.*hooks\/codex-claim\.mjs/);
  const rmRes = syncCodexPlugin({ remove: true }, { pluginsDir: dirs.pluginsDir });
  assert.equal(rmRes.ok, true); assert.equal(rmRes.installed, false); assert.equal(fs.existsSync(targetDir), false);
});

test('probeLocalCodexStatus fails soft without codex CLI and parses config.toml relay metadata without reading auth.json', async t => {
  const dirs = makeTempWorkspace(t, 'codex-probe-'); fs.writeFileSync(path.join(dirs.codexHome, 'auth.json'), JSON.stringify({ tokens: { access_token: 'super-secret-jwt' } }), 'utf8');
  const missingCli = probeLocalCodexStatus({ pluginsDir: dirs.pluginsDir, codexHome: dirs.codexHome, execFileSyncFn: () => { const err = new Error('ENOENT'); err.code = 'ENOENT'; throw err; } });
  checkFields(missingCli, { ok: true, codexAvailable: false, pluginInstalled: false, execEnabled: false }); assert.equal(missingCli.telemetry?.ok, true); assert.equal(missingCli.configPresent, false);
  assert.equal(missingCli.isThirdPartyRelay, false); assert.equal(JSON.stringify(missingCli).includes('super-secret-jwt'), false);
  fs.writeFileSync(dirs.studioPrefsFile, JSON.stringify({ ...DEFAULT_STUDIO_PREFS, codexPluginEnabled: true, codexExecEnabled: true }), 'utf8');
  fs.writeFileSync(path.join(dirs.codexHome, 'config.toml'), ['model_provider = "crs"', '[model_providers.crs]', 'name = "crs"', 'base_url = "https://relay.example.com/openai"'].join('\n'), 'utf8');
  const relayRes = await handleCodexRpc('codex.status', {}, { pluginsDir: dirs.pluginsDir, codexHome: dirs.codexHome, stateDir: dirs.stateDir, studioPrefsFile: dirs.studioPrefsFile, execFileSyncFn: () => 'codex-cli 0.25.0\n' });
  checkFields(relayRes, { ok: true, pluginEnabled: true, execEnabled: true, codexAvailable: true, codexVersion: 'codex-cli 0.25.0', configPresent: true, provider: 'crs', isThirdPartyRelay: true });
  assert.equal(JSON.stringify(relayRes).includes('super-secret-jwt'), false); assert.equal('auth' in relayRes, false);
  fs.writeFileSync(path.join(dirs.codexHome, 'config.toml'), 'model_provider = "openai"\n', 'utf8');
  const officialRes = probeLocalCodexStatus({ pluginsDir: dirs.pluginsDir, codexHome: dirs.codexHome, stateDir: dirs.stateDir, studioPrefsFile: dirs.studioPrefsFile, execFileSyncFn: () => 'codex-cli 0.25.0\n' });
  checkFields(officialRes, { provider: 'openai', isThirdPartyRelay: false, execEnabled: true });
});

test('codex.status({ includeQuota: true }) enforces 60s cache, forceRefresh bypass, and fail-soft fallback', async t => {
  const dirs = makeTempWorkspace(t, 'codex-quota-rpc-'); fs.writeFileSync(dirs.studioPrefsFile, JSON.stringify({ ...DEFAULT_STUDIO_PREFS, codexPluginEnabled: true, codexExecEnabled: true }), 'utf8');
  fs.writeFileSync(path.join(dirs.codexHome, 'config.toml'), 'model_provider = "openai"\n', 'utf8'); let probeCalls = 0;
  const probeQuotaFn = async () => {
    probeCalls += 1;
    return {
      available: true, reason: null, accountType: 'chatgpt', planType: 'plus', primary: { usedPercent: 18, remainingPct: 82, windowDurationMins: 300, resetsAt: 2000 },
      secondary: { usedPercent: 25, remainingPct: 75, windowDurationMins: 10080, resetsAt: 9000 }, credits: null
    };
  };
  const rpcOpts = { pluginsDir: dirs.pluginsDir, codexHome: dirs.codexHome, stateDir: dirs.stateDir, studioPrefsFile: dirs.studioPrefsFile, execFileSyncFn: () => 'codex-cli 0.26.0\n', probeQuotaFn, nowMs: 1_000_000 };
  const quotaStatus = opts => handleCodexRpc('codex.status', { includeQuota: true }, opts); const first = await quotaStatus(rpcOpts); checkFields(first, { ok: true, execEnabled: true, pluginEnabled: true });
  assert.equal(first.officialQuota?.available, true); assert.equal(first.officialQuota?.primary?.remainingPct, 82); assert.equal(first.telemetry?.ok, true); assert.equal(probeCalls, 1);
  const cached = await quotaStatus({ ...rpcOpts, nowMs: 1_045_000 }); assert.equal(cached.ok, true); assert.equal(cached.officialQuota?.available, true); assert.equal(cached.execEnabled, true);
  assert.equal(cached.pluginEnabled, true); assert.equal(cached.officialQuota?.secondary?.remainingPct, 75); assert.equal(probeCalls, 1, '60s cache should avoid duplicate quota probes within 45s');
  const refreshed = await handleCodexRpc('codex.status', { includeQuota: true, forceRefresh: true }, { ...rpcOpts, nowMs: 1_045_000 }); assert.equal(refreshed.ok, true);
  assert.equal(probeCalls, 2, 'forceRefresh should bypass 60s cache'); const expired = await quotaStatus({ ...rpcOpts, nowMs: 1_106_000 }); assert.equal(expired.ok, true);
  assert.equal(probeCalls, 3, 'quota cache should expire after 60s');
  const failed = await handleCodexRpc('codex.status', { includeQuota: true, forceRefresh: true }, { ...rpcOpts, probeQuotaFn: async () => { throw new Error('boom'); } }); assert.equal(failed.ok, true);
  assert.equal(failed.officialQuota?.available, false); assert.equal(failed.officialQuota?.reason, 'probe_failed'); let releaseSlow = null; const slowGate = new Promise(resolve => { releaseSlow = resolve; });
  let concCalls = 0;
  const slowProbe = async () => {
    concCalls += 1;
    if (concCalls === 1) {
      await slowGate;
      return { available: true, reason: 'ok', accountType: 'chatgpt', planType: 'plus', primary: { usedPercent: 50, remainingPct: 50, windowDurationMins: 300, resetsAt: 2000 }, secondary: null, credits: null };
    }
    return { available: true, reason: 'ok', accountType: 'chatgpt', planType: 'pro', primary: { usedPercent: 10, remainingPct: 90, windowDurationMins: 300, resetsAt: 3000 }, secondary: null, credits: null };
  };
  const concOpts = { ...rpcOpts, codexHome: path.join(dirs.root, 'codex-conc'), probeQuotaFn: slowProbe, nowMs: 2_000_000 }; fs.mkdirSync(concOpts.codexHome, { recursive: true });
  fs.writeFileSync(path.join(concOpts.codexHome, 'config.toml'), 'model_provider = "openai"\n', 'utf8'); const p1 = quotaStatus(concOpts); const p2 = quotaStatus(concOpts);
  const pForce = handleCodexRpc('codex.status', { includeQuota: true, forceRefresh: true }, { ...concOpts, nowMs: 2_001_000 }); const forcedRes = await pForce;
  assert.equal(forcedRes.officialQuota?.primary?.remainingPct, 90); assert.equal(concCalls, 2, 'concurrent misses deduplicate to 1 + 1 forceRefresh'); releaseSlow(); const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.officialQuota?.primary?.remainingPct, 50); assert.equal(r2.officialQuota?.primary?.remainingPct, 50); assert.equal(concCalls, 2);
  const postSlow = await quotaStatus({ ...concOpts, nowMs: 2_002_000 }); assert.equal(postSlow.officialQuota?.primary?.remainingPct, 90, 'older in-flight probe must not overwrite newer generation');
  let relayProbeCalls = 0; const relayHome = path.join(dirs.root, 'codex-relay-switch'); fs.mkdirSync(relayHome, { recursive: true });
  fs.writeFileSync(path.join(relayHome, 'config.toml'), 'model_provider = "openai"\n', 'utf8');
  const switchOpts = {
    ...rpcOpts, codexHome: relayHome, nowMs: 3_000_000,
    probeQuotaFn: async () => {
      relayProbeCalls += 1;
      return { available: true, reason: 'ok', accountType: 'chatgpt', planType: 'plus', primary: { usedPercent: 20, remainingPct: 80, windowDurationMins: 300, resetsAt: 4000 }, secondary: null, credits: null };
    }
  };
  const officialFirst = await quotaStatus(switchOpts); assert.equal(officialFirst.officialQuota?.available, true); assert.equal(relayProbeCalls, 1);
  fs.writeFileSync(path.join(relayHome, 'config.toml'), 'model_provider = "crs"\n[model_providers.crs]\nname = "crs"\nbase_url = "https://relay.example.com/openai"\n', 'utf8');
  const switchedRelay = await quotaStatus({ ...switchOpts, nowMs: 3_005_000 }); assert.equal(switchedRelay.ok, true); assert.equal(switchedRelay.officialQuota?.available, false);
  assert.equal(switchedRelay.officialQuota?.reason, 'third_party_relay'); assert.equal(switchedRelay.transport?.isThirdPartyRelay, true);
  assert.equal(relayProbeCalls, 1, 'relay transport must short-circuit before cache or probe');
});

test('prefs-schema, install-manifest, and remote studio-bridge handle codex fields hermetically', t => {
  assert.equal(DEFAULT_STUDIO_PREFS.codexPluginEnabled, false); assert.equal(DEFAULT_STUDIO_PREFS.codexExecEnabled, false); assert.deepEqual(DEFAULT_STUDIO_PREFS.codexRelayAllowedRepos, []);
  assert.equal(DEFAULT_STUDIO_PREFS.opusGateModel, 'opus'); const rawRepos = Array.from({ length: 40 }, (_, i) => `  /tmp/repo-${i}/  `); rawRepos.unshift('/tmp/repo-0', '', 123, '   ', 'C:\\Work\\Proj\\');
  const sanitized = sanitizeStudioPrefs({ codexPluginEnabled: true, codexExecEnabled: true, codexRelayAllowedRepos: rawRepos, opusGateModel: 'codex' });
  checkFields(sanitized, { codexPluginEnabled: true, codexExecEnabled: true, opusGateModel: 'codex' }); assert.equal(sanitized.codexRelayAllowedRepos.length, 32);
  assert.equal(sanitized.codexRelayAllowedRepos[0], '/tmp/repo-0'); assert.equal(sanitized.codexRelayAllowedRepos[1], 'C:\\Work\\Proj');
  assert.equal(sanitizeStudioPrefs({ codexPluginEnabled: 'yes', codexExecEnabled: 'yes', opusGateModel: 'bogus' }).codexPluginEnabled, false);
  assert.equal(sanitizeStudioPrefs({ codexExecEnabled: 'yes' }).codexExecEnabled, false); assert.equal(sanitizeStudioPrefs({ opusGateModel: 'bogus' }).opusGateModel, 'opus');
  assert.equal(sanitizeStudioPrefs({ opusGateModel: 'split' }).opusGateModel, 'split');
  assert.ok(STATE_REGISTRY.some(item => item.name === 'codex-review-receipts.jsonl' && item.status === 'active'), 'codex-review-receipts.jsonl must be registered as active in STATE_REGISTRY');
  assert.ok(STATE_REGISTRY.some(item => item.name === 'codex-tool-claims' && item.kind === 'dir' && item.status === 'active'), 'codex-tool-claims dir must be registered as active in STATE_REGISTRY');
  assert.equal(MANAGED_PLUGINS_DEFAULT.includes('maga-codex'), false); assert.equal(MANAGED_PLUGINS_DEFAULT.includes('maga-fast-io'), true); assert.deepEqual([...MANAGED_PLUGINS_OPTIONAL], ['maga-codex', 'maga-browser', 'maga-computer-use']);
  assert.equal(buildInstallPlan({ withRules: true }).plugins.default.includes('maga-fast-io'), true); assert.deepEqual(buildInstallPlan({ withRules: true }).plugins.optionalEnabled, []);
  assert.deepEqual(buildInstallPlan({ codexPluginEnabled: true }).plugins.optionalEnabled, ['maga-codex']); const dirs = makeTempWorkspace(t, 'codex-bridge-');
  fs.writeFileSync(dirs.studioPrefsFile, JSON.stringify({ ...DEFAULT_STUDIO_PREFS, opusGateModel: 'codex', codexPluginEnabled: true, codexExecEnabled: true }));
  const remotePrefs = readRemoteStudioPrefs({ studioPrefsFile: dirs.studioPrefsFile }); checkFields(remotePrefs, { opusGateModel: 'codex', codexPluginEnabled: true, codexExecEnabled: true });
  assert.equal('codexRelayAllowedRepos' in remotePrefs, false); fs.writeFileSync(dirs.studioPrefsFile, JSON.stringify({ ...DEFAULT_STUDIO_PREFS, opusGateModel: 'split', codexPluginEnabled: true }));
  const remoteSplitPrefs = readRemoteStudioPrefs({ studioPrefsFile: dirs.studioPrefsFile }); assert.equal(remoteSplitPrefs.opusGateModel, 'split');
});

test('quota-probe, gate-check, and opus-gate-service keep explicit Codex routing and fail open at zero quota on Stop', async t => {
  const dirs = makeTempWorkspace(t, 'codex-gate-'); const spec = resolveReviewerSpec('codex');
  assert.deepEqual(spec, { key: 'codex', modelId: 'codex-cli', workerName: 'codex_review', label: 'Codex CLI (Read-Only)', pool: 'codex' });
  assert.equal(isSelfOrHigherModel('codex', 'Claude Opus 5.5 (High)'), false); assert.equal(isSelfOrHigherModel('codex', 'Gemini 4 Carbon (High)'), false);
  fs.writeFileSync(dirs.studioPrefsFile, JSON.stringify({ ...DEFAULT_STUDIO_PREFS, opusGateMode: 'auto', opusGateModel: 'codex', codexPluginEnabled: true, opusGateMinQuota5hPct: 20, opusGateMinQuotaWeeklyPct: 15 }));
  const emptyPool = { fiveHourRemainingPct: 0, weeklyRemainingPct: 0 };
  fs.writeFileSync(dirs.quotaStateFile, JSON.stringify({ schema: 1, updatedAt: 500_000, claude: emptyPool, gemini: emptyPool, codex: emptyPool }));
  const loadedPrefs = loadPrefs(dirs.studioPrefsFile); assert.equal(loadedPrefs.opusGateModel, 'codex');
  const qp = evaluateQuotaPolicy(loadedPrefs, { claude5hPct: 0, claudeWeeklyPct: 0, gemini5hPct: 0, geminiWeeklyPct: 0 });
  checkFields(qp, { healthy: true, reviewerModel: 'codex', workerName: 'codex_review', quotaPool: 'codex', pool5hPct: null, poolWeeklyPct: null });
  const zeroCodex = evaluateQuotaPolicy(loadedPrefs, { codexFiveHourPct: 0, codexWeeklyPct: 0 });
  checkFields(zeroCodex, { healthy: true, quotaBlocked: false, useFallback: false, reason: undefined, reviewerModel: 'codex', pool5hPct: 0, poolWeeklyPct: 0 });
  const hookOpts = { stateDir: dirs.stateDir, studioPrefsFile: dirs.studioPrefsFile, quotaStateFile: dirs.quotaStateFile, proposalsDir: dirs.proposalsDir, pluginDataDir: dirs.pluginDataDir, now: 500_000 };
  const pre = evaluatePreflight({ kind: 'risk', model: 'Claude Opus 5.5 (High)', reason: 'Cross-family Codex verification', cid: 'conv_codex_pre_1' }, hookOpts);
  checkFields(pre, { pool5hPct: 0, poolWeeklyPct: 0, useFallback: false, downgradedReason: undefined });
  checkFields(pre, { action: 'run_swarm', mode: 'on', reviewerModel: 'codex', workerName: 'codex_review', quotaPool: 'codex', dispatchTool: 'codex_review' }); assert.match(pre.dispatchGuidance || '', /codex_review/);
  assert.doesNotMatch(pre.dispatchGuidance || '', /swarm add/); const complexPlan = `# Refactor\n${'- step item\n'.repeat(8)}${'x'.repeat(1300)}`;
  const planGate = evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: 'conv_codex_plan_1', modelName: 'Claude Opus 5.5 (High)', toolCall: { name: 'exit_plan_mode', args: { plan: complexPlan } } }, hookOpts);
  assert.equal(planGate.decision, 'allow');
  assert.match(planGate.overwrite.plan, /Execution license:/);
  assert.equal(planGate.reason, undefined);
  evaluateHookEvent({
    hookEventName: 'PostToolUse', conversationId: 'conv_codex_stop_1', cwd: dirs.root, modelName: 'Claude Opus 5.5 (High)',
    toolCall: { name: 'edit_file', args: { Path: path.join(dirs.root, 'core', 'daemon', 'services', 'codex-service.mjs') } }
  }, hookOpts);
  const stopGate = evaluateHookEvent({ hookEventName: 'Stop', conversationId: 'conv_codex_stop_1', modelName: 'Claude Opus 5.5 (High)', terminationReason: 'NO_TOOL_CALL' }, { ...hookOpts, gitSummary: { changedFiles: 1, changedLines: 40, gitHighRisk: ['core/daemon/services/codex-service.mjs'], diffHash: 'codex_h1' } });
  assert.deepEqual(stopGate, {});
  assert.equal(fs.existsSync(path.join(dirs.proposalsDir, 'conv_codex_stop_1.json')), false);
  const status = getOpusGateStatus({ cascadeId: 'conv_codex_status_1' }, { studioPrefs: loadedPrefs, pluginsDir: dirs.pluginsDir, quotaStateFile: dirs.quotaStateFile, proposalsDir: dirs.proposalsDir, now: 500_000 });
  assert.equal(status.ok, true);
  checkFields(status.budgetAdvice, { effectiveModel: 'codex', quotaBlocked: false, useFallback: false });
  const brief = await buildOpusHandoffBrief({ cascadeId: 'conv_codex_brief_1', kind: 'risk' }, { studioPrefs: loadedPrefs, quotaStateFile: dirs.quotaStateFile, proposalsDir: dirs.proposalsDir, now: 500_000 });
  checkFields(brief, { quotaBlocked: false, useFallback: false });
  checkFields(brief, { ok: true, reviewerModel: 'codex', workerName: 'codex_review', quotaPool: 'codex' }); assert.match(brief.swarmPrompt, /codex_review/); assert.doesNotMatch(brief.swarmPrompt, /via `swarm`/);
});

test('Settings views, studio-prefs RPC sync, opus-gate-pill, and autonomy-pill support codex cleanly under invariants', async t => {
  assert.equal(normalizeReviewerModel('codex'), 'codex'); assert.equal(REVIEWER_META.codex.shortLabel, 'Codex'); const viewDom = new JSDOM('<!doctype html><html><body></body></html>');
  t.after(() => viewDom.window.close()); const viewDoc = viewDom.window.document; const renderToHtml = node => { const box = viewDoc.createElement('div'); if (node) box.appendChild(node); return box.innerHTML; };
  const mockStudioPrefs = { discoverHostPrefStore: () => true, getHostPref: () => 0 };
  const directState = {
    codexStatus: {
      ok: true, codexAvailable: true, codexVersion: 'codex-cli 0.26.0<script>', provider: 'openai', isThirdPartyRelay: false, channel: { authMode: 'oauth', model: 'gpt-6.2-sol', reasoningEffort: 'high' },
      officialQuota: { available: true, planType: 'plus', primary: { remainingPct: 84 }, secondary: { remainingPct: 62 } }, telemetry: { totalRuns: 3, last7dEstimatedUsd: 0.42 }
    }
  };
  const l2ModelsHtml = renderToHtml(renderL2Models({ ...DEFAULT_STUDIO_PREFS, opusGateModel: 'codex', codexPluginEnabled: true, codexExecEnabled: true }, { executors: [], families: [] }, { studioPrefs: mockStudioPrefs, state: directState, L: (zh, en) => en, doc: viewDoc }));
  assert.doesNotMatch(l2ModelsHtml, /data-ms-nav="models-opus-gate"|data-ms-seg-key="opusGateModel"|data-ms-seg-val="carbon"/);
  for (const pattern of [/data-ms-key="codexPluginEnabled"/, /data-ms-key="codexExecEnabled"/, /data-ms-nav="models-codex"/, /data-ms-action="open-mcp-servers"/, /OAuth · gpt-6\.2-sol/, /data-ms-codex-refresh="1"/, /84%/, /62%/, /openai · Direct/]) assert.match(l2ModelsHtml, pattern);
  assert.equal(l2ModelsHtml.includes('<script>'), false);
  const l3CodexHtml = renderToHtml(renderL3Codex({ ...DEFAULT_STUDIO_PREFS, codexRelayAllowedRepos: ['/Users/alice/repo-a'] }, { state: directState, L: (zh, en) => en, doc: viewDoc }));
  for (const pattern of [/data-ms-codex-channel="1"/, /data-ms-codex-mode="oauth"/, /data-ms-action="codex-save-config"/]) assert.match(l3CodexHtml, pattern);
  assert.doesNotMatch(l3CodexHtml, /data-ms-codex-refresh="1"/);
  assert.equal(l3CodexHtml.includes('<script>'), false); assert.match(l3CodexHtml, /\/Users\/alice\/repo-a/);
  const l2AutoCodexHtml = renderToHtml(renderL2Automation({ ...DEFAULT_STUDIO_PREFS, opusGateModel: 'codex' }, { state: { reviewGuardrailsOpen: true }, L: (zh, en) => en, doc: viewDoc }));
  for (const pattern of [/data-ms-seg-key="opusGateModel"/, /data-ms-seg-val="opus"/, /data-ms-seg-val="codex"/, /data-ms-seg-val="split"/, /3\/3 triggers · 2\/chat/]) assert.match(l2AutoCodexHtml, pattern);
  for (const pattern of [/opusGateMinQuota5hPct|opusGateMinQuotaWeeklyPct/, /data-ms-seg-val="carbon"/, /opusGateCarbonFallback/, /codexPluginEnabled/, /data-ms-codex-channel/]) assert.doesNotMatch(l2AutoCodexHtml, pattern);
  const l2AutoSplitHtml = renderToHtml(renderL2Automation({ ...DEFAULT_STUDIO_PREFS, opusGateModel: 'split' }, { state: { reviewGuardrailsOpen: true }, L: (_zh, en) => en, doc: viewDoc }));
  assert.match(l2AutoSplitHtml, /data-ms-seg-key="opusGateModel"/); assert.match(l2AutoSplitHtml, /Route automatically/);
  assert.match(l2AutoSplitHtml, /Opus High; Codex local read-only; Route automatically splits plans &amp; code/);
  const l2RelayTelHtml = renderToHtml(renderL2Models({ ...DEFAULT_STUDIO_PREFS, codexPluginEnabled: true }, { executors: [], families: [] }, {
    studioPrefs: mockStudioPrefs,
    state: { codexStatus: {
      ok: true, codexAvailable: true, codexVersion: 'codex-cli 0.26.0', provider: 'crs', isThirdPartyRelay: true, officialQuota: { available: false, reason: 'third_party_relay' },
      telemetry: { totalRuns: 19, last7dRuns: 4, last7dEstimatedUsd: 1.25 }
    } },
    L: (zh, en) => en, doc: viewDoc
  }));
  assert.match(l2RelayTelHtml, /crs · Relay/); assert.match(l2RelayTelHtml, /Last 7 days: 4 runs · ~\$1\.25/); assert.doesNotMatch(l2RelayTelHtml, /19 runs/);
  const l1Html = renderToHtml(renderL1({ ...DEFAULT_STUDIO_PREFS, opusGateModel: 'codex' }, { modules: {}, cjkFontScale: '95' }, { executors: [] }, { studioPrefs: { getHostPref: () => 0, getStepStreamMode: () => 'inline' }, state: directState, L: (zh, en) => `${zh}|${en}`, doc: viewDoc }));
  assert.match(l1Html, /data-ms-nav="models"/); assert.match(l1Html, /data-ms-nav="automation"/); assert.match(l1Html, /OAuth · gpt-6\.2-sol/); assert.doesNotMatch(l1Html, /data-ms-seg-val="carbon"|data-ms-nav="models-opus-gate"/); assert.match(l1Html, /模型与工具\|Models &amp; Tools/);
  const vm = resolveAutonomyPillViewModel({ cid: 'c1', isZh: false, prefs: { ...DEFAULT_STUDIO_PREFS, opusGateModel: 'codex' }, review: { activeReview: { id: 'sub1', model: 'codex' }, defaultModel: 'codex' } });
  assert.equal(vm.reviewerModel, 'codex'); assert.equal(vm.label, 'Codex Reviewing');
  const vmSplitCodex = resolveAutonomyPillViewModel({
    cid: 'c2', isZh: false, prefs: { ...DEFAULT_STUDIO_PREFS, opusGateModel: 'split' },
    review: { configuredModel: 'split', defaultModel: 'opus', boostAvailable: true, proposal: { kind: 'risk', reviewerModel: 'codex', model: 'codex', reason: 'High-risk diff', recommendBoost: true } }
  });
  assert.equal(vmSplitCodex.state, 'boost'); assert.equal(vmSplitCodex.reviewerModel, 'codex'); const cid = 'conv_codex_dom_1';
  const dom = new JSDOM(`<!doctype html><html data-ag-ux-lang="en-US"><body> <div id="antigravity.agentSidePanelInputBox"> <div data-lexical-editor="true"></div> <div class="agy-composer-footer"><div class="left-group"></div><div class="right-group"></div></div>
    </div> </body></html>`, { url: `http://127.0.0.1/c/${cid}` });
  withDomGlobals(t, { window: dom.window });
  try {
    const rpcCalls = [];
    dom.window.__agProjectCall = async (action, payload) => {
      rpcCalls.push({ action, payload });
      if (action === 'opus.status.get') {
        return { ok: true, pluginInstalled: true, quotaState: { claude: { fiveHourRemainingPct: 0, weeklyRemainingPct: 0 } }, proposal: { kind: 'risk', reason: 'Check', diffHash: 'h_codex', ts: Date.now() } };
      }
      return { ok: true };
    };
    const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { opusGateMode: 'semi', opusGateModel: 'opus' } }); const pillRuntime = createOpusGatePillRuntime({ studioPrefs });
    const autonomy = createAutonomyPillRuntime({ studioPrefs, reviewController: pillRuntime });
    try {
      studioPrefs.patch({ codexPluginEnabled: true }); assert.ok(rpcCalls.some(c => c.action === 'codex.plugin.sync' && c.payload.remove === false)); studioPrefs.patch({ codexPluginEnabled: false });
      assert.ok(rpcCalls.some(c => c.action === 'codex.plugin.sync' && c.payload.remove === true)); const tick = () => new Promise(r => setTimeout(r, 0)); const settingsRoot = document.createElement('div');
      const findSetting = selector => settingsRoot.querySelector(selector); const clickSetting = selector => { findSetting(selector).click(); return tick(); }; document.body.appendChild(settingsRoot);
      const state = {}; let activeView = 'models';
      const renderSettings = (activeRepoPath, view = activeView) => {
        activeView = view;
        const viewNode = view === 'models' ? renderL2Models(studioPrefs.get(), { executors: [], families: [] }, { studioPrefs, state, L: (_z, e) => e, doc: document }) : renderL3Codex(studioPrefs.get(), { state, L: (_z, e) => e, activeRepoPath, doc: document });
        settingsRoot.replaceChildren(viewNode);
      };
      bindSettingsRootEvents(settingsRoot, { studioPrefs, state, pushView: () => {}, popView: () => {}, closeDrawer: () => {}, renderActiveHost: () => renderSettings('/tmp/active-ws', activeView), flashToast: () => {} });
      renderSettings('/tmp/active-ws', 'models'); assert.equal(findSetting('[data-ms-kind="studio"][data-ms-key="codexExecEnabled"]'), null, 'codexExecEnabled hidden when both flags off'); rpcCalls.length = 0;
      await clickSetting('[data-ms-kind="studio"][data-ms-key="codexPluginEnabled"]'); assert.equal(studioPrefs.get().codexPluginEnabled, true);
      assert.ok(rpcCalls.some(c => c.action === 'codex.plugin.sync' && c.payload.remove === false)); rpcCalls.length = 0; renderSettings('/tmp/active-ws', 'models');
      await clickSetting('[data-ms-kind="studio"][data-ms-key="codexExecEnabled"]');
      assert.equal(studioPrefs.get().codexExecEnabled, true); assert.equal(rpcCalls.some(c => c.action === 'codex.plugin.sync'), false);
      rpcCalls.length = 0; renderSettings('/tmp/active-ws', 'models'); await clickSetting('[data-ms-kind="studio"][data-ms-key="codexPluginEnabled"]'); assert.equal(studioPrefs.get().codexPluginEnabled, false);
      assert.ok(rpcCalls.some(c => c.action === 'codex.plugin.sync' && c.payload.remove === true)); renderSettings('/tmp/active-ws', 'models');
      assert.ok(findSetting('[data-ms-kind="studio"][data-ms-key="codexExecEnabled"]'), 'codexExecEnabled stays visible while true even if plugin toggled off');
      let mockStatus = {
        ok: true, codexAvailable: true, codexVersion: 'codex-cli 0.26.0', provider: 'openai', isThirdPartyRelay: false,
        channel: {
          authMode: 'oauth', activeAuthKind: 'oauth', model: 'gpt-6.2-sol', reasoningEffort: 'high', providerId: 'openai', baseUrl: '', savedRelayProviderId: 'my_relay', savedRelayBaseUrl: 'https://relay.example.com/v1', hasOauthCredential: true,
          hasApiKeyCredential: false
        },
        officialQuota: { available: false }, telemetry: { totalRuns: 2, last7dEstimatedUsd: 0.15 }
      };
      dom.window.__agProjectCall = async (action, payload, timeoutMs) => {
        rpcCalls.push({ action, payload, timeoutMs });
        if (action === 'codex.status') return structuredClone(mockStatus);
        if (action === 'codex.config.save') {
          mockStatus = {
            ...mockStatus, provider: payload.authMode === 'api_key' ? (payload.providerId || 'my_relay') : 'openai', isThirdPartyRelay: payload.authMode === 'api_key' && Boolean(payload.baseUrl),
            channel: {
              authMode: payload.authMode, activeAuthKind: payload.authMode === 'api_key' ? 'api_key' : 'oauth', model: payload.model, reasoningEffort: payload.reasoningEffort,
              providerId: payload.authMode === 'api_key' && payload.baseUrl ? (payload.providerId || 'my_relay') : 'openai', baseUrl: payload.baseUrl || '', savedRelayProviderId: 'my_relay',
              savedRelayBaseUrl: payload.baseUrl || 'https://relay.example.com/v1', hasOauthCredential: true, hasApiKeyCredential: true
            }
          };
          return { ok: true, needsOauthLogin: false, status: structuredClone(mockStatus) };
        }
        if (action === 'codex.login.start') return { ok: true, launched: true, authUrl: 'https://auth.openai.com/oauth/authorize?client_id=ui_test' };
        return { ok: true };
      };
      rpcCalls.length = 0; loadCodexStatusIfNeeded(state, 'automation', () => renderSettings('/tmp/active-ws', 'automation')); await tick();
      assert.equal(rpcCalls.length, 0, 'automation must not trigger loadCodexStatusIfNeeded'); loadCodexStatusIfNeeded(state, 'models', () => renderSettings('/tmp/active-ws', 'models')); await tick();
      assert.equal(state.codexStatus?.ok, true); assert.ok(rpcCalls.some(c => c.action === 'codex.status' && c.payload.includeQuota === true && c.payload.forceRefresh === false && c.timeoutMs === 15000));
      await clickSetting('[data-ms-codex-refresh]'); assert.ok(rpcCalls.some(c => c.action === 'codex.status' && c.payload.includeQuota === true && c.payload.forceRefresh === true && c.timeoutMs === 15000));
      state.codexStatus = null; rpcCalls.length = 0; loadCodexStatusIfNeeded(state, 'models-codex', () => renderSettings('/tmp/active-ws', 'models-codex')); await tick(); assert.equal(state.codexStatus?.ok, true);
      assert.ok(rpcCalls.some(c => c.action === 'codex.status' && c.payload.includeQuota === true && c.payload.forceRefresh === false)); renderSettings('/tmp/active-ws', 'models-codex');
      assert.ok(findSetting('[data-ms-codex-mode="oauth"][aria-checked="true"]')); assert.ok(findSetting('[data-ms-action="codex-oauth-login"]')); await clickSetting('[data-ms-codex-mode="api_key"]');
      assert.equal(findSetting('[data-ms-codex-input="baseUrl"]').value, ''); const fillRelayBtn = findSetting('[data-ms-action="codex-fill-saved-relay"]');
      assert.ok(fillRelayBtn, 'must show explicit saved relay fill button when baseUrl is blank'); fillRelayBtn.click(); await tick();
      assert.equal(findSetting('[data-ms-codex-input="baseUrl"]').value, 'https://relay.example.com/v1'); assert.match(findSetting('[data-ms-codex-input="apiKey"]').getAttribute('placeholder'), /Enter sk-/);
      findSetting('[data-ms-codex-model="gpt-6.2-astra"]').click();
      findSetting('[data-ms-codex-effort="xhigh"]').click(); findSetting('[data-ms-codex-input="baseUrl"]').value = 'https://custom-relay.example.com/v1';
      findSetting('[data-ms-codex-input="apiKey"]').value = ['sk', 'ui-save-secret'].join('-');
      let updatedEventCount = 0; dom.window.addEventListener('agy:codex-status-updated', () => { updatedEventCount += 1; });
      rpcCalls.length = 0; await clickSetting('[data-ms-action="codex-save-config"]'); await tick(); const saveCall = rpcCalls.find(c => c.action === 'codex.config.save'); assert.ok(saveCall);
      assert.equal(saveCall.timeoutMs, 10000); checkFields(saveCall.payload, { authMode: 'api_key', model: 'gpt-6.2-astra', reasoningEffort: 'xhigh', baseUrl: 'https://custom-relay.example.com/v1' });
      assert.equal(saveCall.payload.apiKey, ['sk', 'ui-save-secret'].join('-')); assert.equal(findSetting('[data-ms-codex-input="apiKey"]').value, '');
      assert.match(findSetting('[data-ms-codex-input="apiKey"]').getAttribute('placeholder'), /Key saved \(leave blank to keep\)/); assert.equal(updatedEventCount, 1);
      assert.ok(rpcCalls.some(c => c.action === 'codex.status' && c.payload.forceRefresh === true)); findSetting('[data-ms-codex-input="baseUrl"]').value = '';
      findSetting('[data-ms-codex-input="baseUrl"]').dispatchEvent(new dom.window.Event('input', { bubbles: true })); rpcCalls.length = 0; await clickSetting('[data-ms-action="codex-save-config"]'); await tick();
      assert.equal(findSetting('[data-ms-codex-input="baseUrl"]').value, ''); assert.ok(findSetting('[data-ms-action="codex-fill-saved-relay"]')); rpcCalls.length = 0;
      await clickSetting('[data-ms-action="codex-save-config"]'); await tick(); const secondDirectSave = rpcCalls.find(c => c.action === 'codex.config.save'); assert.equal(secondDirectSave.payload.baseUrl, '');
      await clickSetting('[data-ms-codex-mode="oauth"]'); rpcCalls.length = 0; await clickSetting('[data-ms-action="codex-oauth-login"]');
      assert.ok(rpcCalls.some(c => c.action === 'codex.login.start' && c.timeoutMs === 10000)); assert.equal(state.codexLoginUrl, 'https://auth.openai.com/oauth/authorize?client_id=ui_test');
      assert.ok(findSetting('[data-ms-action="codex-open-login-url"]'));
      renderSettings('/tmp/active-ws'); const toggleRepoBtn = findSetting('[data-ms-action="codex-toggle-current-repo"]'); assert.ok(toggleRepoBtn);
      toggleRepoBtn.click(); await tick(); assert.deepEqual(studioPrefs.get().codexRelayAllowedRepos, ['/tmp/active-ws']); renderSettings('/tmp/active-ws');
      const toggleRemoveBtn = findSetting('[data-ms-action="codex-toggle-current-repo"]'); assert.match(toggleRemoveBtn.textContent, /Remove current repo/); toggleRemoveBtn.click(); await tick();
      assert.deepEqual(studioPrefs.get().codexRelayAllowedRepos, []); renderSettings(''); const repoInput = findSetting('[data-ms-codex-repo-input]'); assert.ok(repoInput); repoInput.value = '/';
      await clickSetting('[data-ms-action="codex-add-repo"]'); assert.deepEqual(studioPrefs.get().codexRelayAllowedRepos, []); repoInput.value = '/tmp/manual-repo/';
      await clickSetting('[data-ms-action="codex-add-repo"]'); assert.deepEqual(studioPrefs.get().codexRelayAllowedRepos, ['/tmp/manual-repo']); renderSettings('');
      await clickSetting('[data-ms-codex-remove-repo="/tmp/manual-repo"]'); assert.deepEqual(studioPrefs.get().codexRelayAllowedRepos, []); settingsRoot.remove(); let drawerOpened = 0;
      dom.window.__agyStudio = { settings: { openDrawer: () => { drawerOpened += 1; } } }; autonomy.openMenu(); assert.equal(drawerOpened, 1); assert.equal(document.getElementById('agy-autonomy-menu'), null);
      studioPrefs.patch({ opusGateModel: 'codex' }); assert.equal(studioPrefs.get().opusGateModel, 'codex');
      dom.window.__agProjectCall = async action => {
        if (action === 'opus.status.get') {
          return { ok: true, pluginInstalled: true, quotaState: { claude: { fiveHourRemainingPct: 0, weeklyRemainingPct: 0 } }, proposal: { kind: 'risk', reason: 'Check', diffHash: 'h_codex', ts: Date.now() } };
        }
        return { ok: true };
      };
      pillRuntime.sync(); await tick(); await tick(); autonomy.sync();
      const sig = pillRuntime.getSignal(cid);
      checkFields(sig, { configuredModel: 'codex', defaultModel: 'codex', proposal: null });
      assert.equal(document.getElementById('agy-autonomy-pill'), null);
    } finally { autonomy.dispose(); pillRuntime.dispose(); studioPrefs.dispose(); }
  } finally { dom.window.close(); }
});

test('Codex RPC timeouts, dual-slot 0600 credential preservation, config.toml rewrite, and OAuth login single-flight work hermetically', async t => {
  assert.equal(RPC_CONTRACT['codex.status'].timeoutMs, 15000); assert.equal(RPC_CONTRACT['codex.config.save'].timeoutMs, 10000); assert.equal(RPC_CONTRACT['codex.login.start'].timeoutMs, 10000);
  const dirs = makeTempWorkspace(t, 'codex-slots-'); const oauthSecret = ['oauth', 'jwt', 'token', 'secret'].join('-'); const apiKeySecret = ['sk', 'relay', 'secret', '999'].join('-');
  const { authPath, oauthSlotPath, apiKeySlotPath, cfgPath, readConfig, paths, cliOpts } = slotFiles(dirs);
  fs.writeFileSync(authPath, JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { access_token: oauthSecret }, last_refresh: '2026-01-01T00:00:00Z' }), { mode: 0o600 });
  fs.writeFileSync(cfgPath, ['# User header', 'approval_policy = "on-request"', 'model = "gpt-5"', '', '[model_providers.saved_relay]', 'name = "Saved Relay"', 'base_url = "https://old.example.com/v1"', '', '[mcp_servers.demo]', 'command = "node"', ''].join('\n'), 'utf8');
  const missingKeyRes = await saveCodexConfig({ authMode: 'api_key', baseUrl: 'https://relay.example.com/v1' }, cliOpts); assert.equal(missingKeyRes.ok, false);
  assert.equal(missingKeyRes.error, 'api_key_required'); assert.equal(classifyAuthFile(authPath), 'oauth'); assert.equal(fs.existsSync(apiKeySlotPath), false);
  for (const badUrl of ['file:///etc/passwd', 'javascript:alert(1)', 'https://bad url/v1', 'http://remote.example.com/v1', 'https://u:p@relay.example.com']) {
    const badRes = await saveCodexConfig({ authMode: 'api_key', baseUrl: badUrl, apiKey: apiKeySecret }, paths); assert.equal(badRes.ok, false, `must reject ${badUrl}`);
    assert.equal(badRes.error, 'invalid_base_url');
  }
  const badKeyRes = await saveCodexConfig({ authMode: 'api_key', baseUrl: 'http://127.0.0.1:4000/v1', apiKey: 'sk-bad\nline' }, paths); assert.equal(badKeyRes.ok, false);
  assert.equal(badKeyRes.error, 'invalid_api_key');
  const toApiRes = await handleCodexRpc('codex.config.save', { authMode: 'api_key', model: 'gpt-6.2-astra', reasoningEffort: 'xhigh', baseUrl: 'https://relay.example.com/v1', apiKey: apiKeySecret }, cliOpts);
  assert.equal(toApiRes.ok, true); assert.equal(toApiRes.needsOauthLogin, false); assert.equal(JSON.stringify(toApiRes).includes(apiKeySecret), false);
  assert.equal(JSON.stringify(toApiRes).includes(oauthSecret), false); assert.equal(classifyAuthFile(oauthSlotPath), 'oauth'); assert.equal(classifyAuthFile(apiKeySlotPath), 'api_key');
  assert.equal(classifyAuthFile(authPath), 'api_key');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(oauthSlotPath).mode & 0o777, 0o600); assert.equal(fs.statSync(apiKeySlotPath).mode & 0o777, 0o600); assert.equal(fs.statSync(authPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);
  }
  const apiToml = readConfig();
  for (const pattern of [
    /^model = "gpt-6\.2-astra"$/m, /^model_reasoning_effort = "xhigh"$/m, /^model_provider = "saved_relay"$/m, /\[model_providers\.saved_relay\]/, /name = "Saved Relay"/, /base_url = "https:\/\/relay\.example\.com\/v1"/,
    /wire_api = "responses"/, /requires_openai_auth = true/, /\[mcp_servers\.demo\]/, /approval_policy = "on-request"/
  ]) assert.match(apiToml, pattern);
  const toOauthRes = await handleCodexRpc('codex.config.save', { authMode: 'oauth', model: 'gpt-6.2-sol', reasoningEffort: 'high' }, cliOpts); assert.equal(toOauthRes.ok, true);
  assert.equal(toOauthRes.needsOauthLogin, false); assert.equal(classifyAuthFile(authPath), 'oauth'); assert.equal(JSON.parse(fs.readFileSync(authPath, 'utf8')).tokens.access_token, oauthSecret);
  assert.equal(classifyAuthFile(apiKeySlotPath), 'api_key');
  checkFields(toOauthRes.status.channel, { authMode: 'oauth', hasOauthCredential: true, hasApiKeyCredential: true, savedRelayProviderId: 'saved_relay', savedRelayBaseUrl: 'https://relay.example.com/v1' });
  const oauthToml = readConfig(); assert.doesNotMatch(oauthToml, /^model_provider\s*=/m); assert.match(oauthToml, /\[model_providers\.saved_relay\]/);
  const directApiRes = await saveCodexConfig({ authMode: 'api_key', model: 'gpt-6.2-sol', reasoningEffort: 'medium', baseUrl: '' }, cliOpts); assert.equal(directApiRes.ok, true);
  assert.equal(classifyAuthFile(authPath), 'api_key'); assert.equal(JSON.parse(fs.readFileSync(authPath, 'utf8')).OPENAI_API_KEY, apiKeySecret); assert.equal(directApiRes.status.channel.authMode, 'api_key');
  assert.doesNotMatch(readConfig(), /^model_provider\s*=/m); fs.rmSync(oauthSlotPath, { force: true });
  const pendingOauthRes = await saveCodexConfig({ authMode: 'oauth', model: 'gpt-6.2-sol', reasoningEffort: 'high' }, cliOpts); assert.equal(pendingOauthRes.ok, true);
  assert.equal(pendingOauthRes.needsOauthLogin, true); checkFields(pendingOauthRes.status.channel, { authMode: 'oauth', hasOauthCredential: false, hasApiKeyCredential: true });
  assert.equal((await saveCodexConfig({ authMode: 'api_key', baseUrl: '' }, paths)).ok, true); let spawnCount = 0; let activeChild = null;
  const mockSpawn = () => {
    spawnCount += 1; const child = new EventEmitter(); child.pid = 424242; child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.unref = () => {}; activeChild = child;
    setTimeout(() => { child.stdout.emit('data', 'Please visit https://auth.openai.com/oauth/authorize?client_id=mock1 to continue\n'); }, 15);
    return child;
  };
  const login1 = await handleCodexRpc('codex.login.start', {}, { codexHome: dirs.codexHome, spawnFn: mockSpawn, urlWaitMs: 300, loginTimeoutMs: 5000 });
  checkFields(login1, { ok: true, launched: true, authUrl: 'https://auth.openai.com/oauth/authorize?client_id=mock1' }); assert.equal(spawnCount, 1);
  assert.equal(backupActiveAuthToSlot(dirs.codexHome), 'api_key'); const login2 = await startCodexOAuthLogin({}, { codexHome: dirs.codexHome, spawnFn: mockSpawn, urlWaitMs: 300 });
  checkFields(login2, { ok: true, alreadyRunning: true, authUrl: 'https://auth.openai.com/oauth/authorize?client_id=mock1' });
  assert.equal(spawnCount, 1, 'single-flight must prevent duplicate codex login spawns');
  fs.writeFileSync(authPath, JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { access_token: 'fresh-oauth-token' } }), { mode: 0o600 }); activeChild.emit('close', 0);
  await new Promise(r => setTimeout(r, 15)); assert.equal(classifyAuthFile(oauthSlotPath), 'oauth'); assert.equal(classifyAuthFile(apiKeySlotPath), 'api_key');
  const missingBinLogin = await startCodexOAuthLogin({}, { codexHome: dirs.codexHome, spawnFn: () => { const err = new Error('ENOENT'); err.code = 'ENOENT'; throw err; } });
  assert.equal(missingBinLogin.ok, false); assert.equal(missingBinLogin.error, 'binary_missing');
});

test('Audit hardening: OAuth cancellation, config write rollback, inline/dotted TOML preservation, env override block, 0600 chmod & ANSI URL stripping', async t => {
  const dirs = makeTempWorkspace(t, 'codex-audit-fixes-'); const { authPath, oauthSlotPath, apiKeySlotPath, cfgPath, readConfig, paths, cliOpts } = slotFiles(dirs);
  const oauthSecret = ['oauth', 'audit', 'tok'].join('-'); const apiKeySecret = ['sk', 'audit', 'key', '111'].join('-');
  fs.writeFileSync(authPath, JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { access_token: oauthSecret } }), { mode: 0o644 }); fs.writeFileSync(cfgPath, 'model = "gpt-5"\n', 'utf8');
  let killCalls = 0; let inFlightChild = null;
  const cancelSpawn = () => {
    const child = new EventEmitter(); child.pid = 0; child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.unref = () => {};
    child.kill = () => {
      killCalls += 1;
      setTimeout(() => { child.emit('close', 0); }, 15);
    };
    inFlightChild = child;
    setTimeout(() => {
      child.stdout.emit('data', '\x1b['); child.stdout.emit('data', '36mhttps://auth.openai.com/oauth/authorize?client_id=ansi_clean\x1b[0m\r\n');
    }, 10);
    return child;
  };
  const loginRes = await startCodexOAuthLogin({}, { codexHome: dirs.codexHome, spawnFn: cancelSpawn, urlWaitMs: 300 }); assert.equal(loginRes.ok, true);
  assert.equal(loginRes.authUrl, 'https://auth.openai.com/oauth/authorize?client_id=ansi_clean', 'ANSI escapes must be stripped from authUrl'); assert.ok(inFlightChild);
  const saveOverLogin = await saveCodexConfig({ authMode: 'api_key', baseUrl: 'https://relay.example.com/v1', apiKey: apiKeySecret }, cliOpts); assert.equal(saveOverLogin.ok, true); assert.equal(killCalls, 1);
  assert.equal(classifyAuthFile(authPath), 'api_key'); assert.equal(classifyAuthFile(oauthSlotPath), 'oauth'); const preAuth = fs.readFileSync(authPath, 'utf8'); const preCfg = readConfig();
  const failingFs = { ...fs, renameSync: (src, dst) => { if (path.resolve(dst) === path.resolve(cfgPath)) { const err = new Error('disk_read_only'); err.code = 'EACCES'; throw err; } return fs.renameSync(src, dst); } };
  const rollbackRes = await saveCodexConfig({ authMode: 'oauth', model: 'gpt-6.2-astra' }, { ...paths, fsMod: failingFs }); assert.equal(rollbackRes.ok, false);
  assert.equal(rollbackRes.error, 'config_write_failed:EACCES'); assert.equal(fs.readFileSync(authPath, 'utf8'), preAuth, 'auth.json must roll back on config write failure'); assert.equal(readConfig(), preCfg);
  fs.writeFileSync(cfgPath, [
    'model = "gpt-5"', 'model_provider = "myrelay"', 'profile = "work"', 'openai_base_url = "https://stale-env.example.com/v1"', 'base_url = "https://stale-base.example.com/v1"', '', '[profiles.work]', 'model_provider = "myrelay"', '',
    '[model_providers.myrelay]', '# Relay comment preserved', 'name = "My Custom Relay"', 'base_url = "https://old.relay/v1"', 'env_key = "CUSTOM_RELAY_KEY" # unmanaged inline comment', 'http_headers = { "X-Team" = "ml" }', ''
  ].join('\n'), 'utf8');
  const updateTableRes = await saveCodexConfig({ authMode: 'api_key', providerId: 'myrelay', baseUrl: 'https://updated.relay/v1', model: 'gpt-6.2-sol', reasoningEffort: 'high' }, paths);
  assert.equal(updateTableRes.ok, true); const updatedTableToml = readConfig();
  for (const pattern of [/# Relay comment preserved/, /name = "My Custom Relay"/, /base_url = "https:\/\/updated\.relay\/v1"/, /env_key = "CUSTOM_RELAY_KEY" # unmanaged inline comment/, /http_headers = \{ "X-Team" = "ml" \}/]) assert.match(updatedTableToml, pattern);
  const updatedTopToml = updatedTableToml.split(/^\[/m)[0];
  for (const pattern of [/^profile\s*=/m, /^openai_base_url\s*=/m, /^base_url\s*=/m]) assert.doesNotMatch(updatedTopToml, pattern);
  assert.equal((updatedTableToml.match(/\[model_providers\.myrelay\]/g) || []).length, 1);
  const envBlocked = await saveCodexConfig({ authMode: 'oauth', model: 'gpt-6.2-sol', reasoningEffort: 'high' }, { ...paths, env: { OPENAI_BASE_URL: 'https://forced-relay.example.com/v1' } });
  assert.equal(envBlocked.ok, false); assert.equal(envBlocked.error, 'env_base_url_override'); assert.equal(classifyAuthFile(authPath), 'api_key');
  if (process.platform !== 'win32') fs.chmodSync(authPath, 0o644);
  const officialDirectApi = await saveCodexConfig({ authMode: 'api_key', baseUrl: '', model: 'gpt-6.2-sol', reasoningEffort: 'high' }, paths); assert.equal(officialDirectApi.ok, true);
  if (process.platform !== 'win32') { assert.equal(fs.statSync(authPath).mode & 0o777, 0o600, 'must enforce 0600 even when auth.json stays api_key'); }
  const directToml = readConfig(); const directTopToml = directToml.split(/^\[/m)[0]; assert.equal(classifyCodexTransport(parseCodexConfigToml(directToml)).isThirdPartyRelay, false);
  for (const pattern of [/^model_provider\s*=/m, /^profile\s*=/m, /^openai_base_url\s*=/m, /^base_url\s*=/m]) assert.doesNotMatch(directTopToml, pattern);
  const dottedToml = rewriteCodexConfigToml(['model = "gpt-5"', 'model_providers.myrelay.base_url = "https://old.dotted/v1" # url note', 'model_providers.myrelay.env_key = "DOTTED_KEY" # preserve me'].join('\n'), { authMode: 'api_key', model: 'gpt-6.2-sol', reasoningEffort: 'high', providerId: 'myrelay', baseUrl: 'https://new.dotted/v1' });
  assert.doesNotMatch(dottedToml, /\[model_providers\.myrelay\]/); assert.match(dottedToml, /model_providers\.myrelay\.base_url = "https:\/\/new\.dotted\/v1" # url note/);
  assert.match(dottedToml, /model_providers\.myrelay\.env_key = "DOTTED_KEY" # preserve me/); assert.equal(parseCodexConfigToml(dottedToml).model_providers.myrelay.base_url, 'https://new.dotted/v1');
  const sectionInlineToml = rewriteCodexConfigToml(['[model_providers]', 'myrelay = { base_url = "https://old.inl/v1", env_key = "INL_KEY" }'].join('\n'), { authMode: 'api_key', model: 'gpt-6.2-sol', reasoningEffort: 'high', providerId: 'myrelay', baseUrl: 'https://new.inl/v1' });
  assert.doesNotMatch(sectionInlineToml, /\[model_providers\.myrelay\]/); assert.match(sectionInlineToml, /env_key = "INL_KEY"/);
  assert.equal(parseCodexConfigToml(sectionInlineToml).model_providers.myrelay.base_url, 'https://new.inl/v1');
  const rootInlineToml = rewriteCodexConfigToml('model_providers = { myrelay = { name = "RootInl", base_url = "https://old.root/v1", env_key = "R_KEY" }, other = { base_url = "https://other/v1" } }\n', { authMode: 'api_key', model: 'gpt-6.2-sol', reasoningEffort: 'high', providerId: 'myrelay', baseUrl: 'https://new.root/v1' });
  assert.doesNotMatch(rootInlineToml, /\[model_providers\.myrelay\]/);
  for (const pattern of [/name = "RootInl"/, /base_url = "https:\/\/new\.root\/v1"/, /env_key = "R_KEY"/, /other = \{ base_url = "https:\/\/other\/v1" \}/]) assert.match(rootInlineToml, pattern);
  fs.writeFileSync(cfgPath, 'model_providers = { myrelay = { broken_entry } }\n', 'utf8');
  const badInlineRes = await saveCodexConfig({ authMode: 'api_key', providerId: 'myrelay', baseUrl: 'https://new.root/v1' }, paths); assert.equal(badInlineRes.ok, false);
  assert.equal(badInlineRes.error, 'unsupported_inline_provider_toml'); assert.equal(readConfig(), 'model_providers = { myrelay = { broken_entry } }\n'); assert.equal(classifyAuthFile(apiKeySlotPath), 'api_key');
});

test('buildCodexExecPrompt enforces anti-contagion constraints while preserving honest PARTIAL rule', () => {
  const initialPrompt = buildCodexExecPrompt('Fix parser edge case in src/parser.mjs', ['src/parser.mjs']);
  const resumePrompt = buildCodexExecPrompt('Apply requested follow-up fix', ['src/parser.mjs'], { isResume: true, sessionId: '019d_routing_resume_01' });
  for (const [label, prompt] of [['initial', initialPrompt], ['resume', resumePrompt]]) {
    assert.match(prompt, /summary[\s\S]{0,80}(?:1\s*[-–to]+\s*2|one\s+to\s+two|at\s+most\s+2|(?:<=?|≤)\s*2)[\s\S]{0,40}sentences?/i, `${label} summary cap`);
    assert.match(prompt, /factual/i, `${label} factual`);
    assert.match(prompt, /verification[\s\S]{0,120}commands?[\s\S]{0,80}(?:pass\s*\/\s*fail|pass(?:ed)?\s*(?:and|\/)\s*fail|counts?)/i, `${label} verification counts`);
    assert.match(prompt, /(?:risks_or_notes[\s\S]{0,100}(?:<=?|≤|at\s+most|max(?:imum)?|up\s+to)\s*3|(?:<=?|≤|at\s+most|max(?:imum)?|up\s+to)\s*3[\s\S]{0,60}risks_or_notes)/i, `${label} notes cap`);
    assert.match(prompt, /(?:no|never|do\s+not|don't|avoid|omit|ban|forbid|without)[\s\S]{0,120}(?:defensive\s+disclaimer|disclaimer)/i, `${label} no disclaimers`);
    assert.match(prompt, /status[:\s"]*"?PARTIAL"?/i, `${label} PARTIAL rule`);
    assert.match(prompt, /never\s+report\s+`?"DONE"`?|unrun\s+required\s+checks/i, `${label} forbid fake DONE`);
  }
  assert.match(resumePrompt, /019d_routing_resume_01/);
});

test('exec checks reject malformed rows and downgrade incomplete DONE to PARTIAL', () => {
  const schema = JSON.parse(fs.readFileSync(DEFAULT_EXEC_SCHEMA_PATH, 'utf8')).properties.checks.items;
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ['id', 'status', 'evidence']);
  assert.deepEqual(schema.properties.status.enum, ['PASS', 'FAIL', 'UNVERIFIED']);
  const base = { status: 'DONE', summary: 'Ready', files_modified: [], commands_run: [], verification: 'ok', risks_or_notes: ['existing'] };
  const pass = { id: 'AC1', status: 'PASS', evidence: 'test 1 passed' };
  assert.equal(validateExecPayload(base).valid, false);
  for (const checks of [null, [null], [{ ...pass, extra: true }], [{ ...pass, status: 'OK' }], [{ id: '1', status: 'PASS' }]]) {
    assert.equal(validateExecPayload({ ...base, checks }).valid, false);
  }
  for (const checks of [[], [pass, { ...pass, status: 'FAIL' }], [{ ...pass, status: 'UNVERIFIED' }], [{ ...pass, evidence: '  ' }]]) {
    const { value } = validateExecPayload({ ...base, checks });
    assert.equal(value.status, 'PARTIAL');
    assert.deepEqual(value.risks_or_notes, ['existing', 'Downgraded DONE to PARTIAL: incomplete or unverified checks']);
  }
  assert.deepEqual(validateExecPayload({ ...base, checks: [pass] }).value, { ...base, checks: [pass] });
  assert.match(buildCodexExecPrompt('Do work'), /checks.*id, status, evidence.*PASS, FAIL, or UNVERIFIED/);
});
