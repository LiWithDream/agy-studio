import { makeTempDir } from '../helpers/tmp.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readJsonOrFallback } from '../../core/daemon/env.mjs';
import { saveStudioPrefsAsync } from '../../core/daemon/prefs-bundle.mjs';
import { stableNodePath } from '../../core/install/paths.mjs';
import { FAST_IO_PLUGIN_FILES, handleFastIoRpc, inspectStudioPrefsFile, isFastIoPluginInstalled, reconcileFastIoRules, resolveFastIoRulesEnabled, resolveInstallFastIoAction } from '../../core/daemon/services/fast-io-service.mjs';
import { BROWSER_PLUGIN_FILES } from '../../core/daemon/services/automation/plugins.mjs';
import { extractPluginHookNodeBin, syncManagedPlugin } from '../../core/daemon/services/plugin-sync.mjs';
import { ALWAYS_ACTIVE_HOOK_PLUGINS, CONDITIONAL_HOOK_PLUGINS, DEFAULT_PULSE_MAX_SKEW_MS, evaluateLiveSmokeResult, inspectPluginPulses, parseArgs, runLiveSmoke } from '../../studio/smoke-live.mjs';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const STABLE_NODE = '/opt/homebrew/bin/node';
const CURRENT_CELLAR_NODE = '/opt/homebrew/Cellar/node/26.14.0/bin/node';
const STALE_CELLAR_NODE = '/opt/homebrew/Cellar/node/26.13.1_4/bin/node';
const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const SAMPLE_SHA = '1234567890abcdef1234567890abcdef12345678';

function fakeHomebrewFs() {
  const realPaths = new Map([[STABLE_NODE, CURRENT_CELLAR_NODE], [CURRENT_CELLAR_NODE, CURRENT_CELLAR_NODE]]);
  return {
    realpathSync(filePath) {
      if (realPaths.has(filePath)) return realPaths.get(filePath);
      const error = new Error(`ENOENT: ${filePath}`); error.code = 'ENOENT';
      throw error;
    },
    existsSync(filePath) { return filePath === STABLE_NODE || filePath === CURRENT_CELLAR_NODE; }
  };
}
const inspect = ({ pluginsDir, pluginDataDir }, now) => inspectPluginPulses({ pluginsDir, pluginDataDir, now });

function createPulseSandbox() {
  const root = makeTempDir('agy-observed-done-p1-'); const pluginsDir = path.join(root, 'plugins');
  const pluginDataDir = path.join(root, 'plugin_data'); fs.mkdirSync(pluginsDir, { recursive: true });
  fs.mkdirSync(pluginDataDir, { recursive: true });
  return {
    root, pluginsDir, pluginDataDir,
    installPlugin(name, mtimeMs = Date.UTC(2026, 11, 1, 0, 0, 0)) {
      const dir = path.join(pluginsDir, name); fs.mkdirSync(dir, { recursive: true });
      const hooksPath = path.join(dir, 'hooks.json'); fs.writeFileSync(hooksPath, '{}', 'utf8'); const dt = new Date(mtimeMs);
      fs.utimesSync(hooksPath, dt, dt); fs.utimesSync(dir, dt, dt);
    },
    writeDataFile(pluginName, relPath, mtimeMs, content = '{}') {
      const fullPath = path.join(pluginDataDir, pluginName, relPath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true }); fs.writeFileSync(fullPath, content, 'utf8');
      const dt = new Date(mtimeMs); fs.utimesSync(fullPath, dt, dt);
      return fullPath;
    },
    cleanup() { fs.rmSync(root, { recursive: true, force: true }); }
  };
}

function makeHealthyDoctorAndCdp(sha = SAMPLE_SHA) {
  return {
    doctorReport: { ok: true, cdpStatus: 'ready', daemonAlignedWithDeploy: true, deployedFrom: { sha, dirty: false } },
    cdpResult: { ok: true, value: { observerCount: 1, isUsingKernel: true, ownHasCount: 0, detectedTopBarPx: 0, winTopBarCssPx: 0 } }
  };
}

function checkFields(actual, expected) { for (const [key, value] of Object.entries(expected)) assert.equal(actual[key], value, key); }

test('stableNodePath normalizes current and removed Homebrew Cellar Node paths', () => {
  const options = { platform: 'darwin', fsImpl: fakeHomebrewFs() };
  assert.equal(stableNodePath(CURRENT_CELLAR_NODE, options), STABLE_NODE);
  assert.equal(stableNodePath(STALE_CELLAR_NODE, options), STABLE_NODE);
  assert.equal(stableNodePath(STABLE_NODE, options), STABLE_NODE);
});

test('managed plugin sync cannot write a stale Homebrew Cellar Node path back into hooks.json', () => {
  const root = makeTempDir('maga-plugin-node-path-');
  try {
    const pluginName = 'maga-homebrew-test'; const pluginSrcDir = path.join(root, 'source', pluginName);
    const pluginsDir = path.join(root, 'installed'); fs.mkdirSync(pluginSrcDir, { recursive: true });
    fs.writeFileSync(path.join(pluginSrcDir, 'plugin.json'), '{"name":"maga-homebrew-test"}\n');
    fs.writeFileSync(path.join(pluginSrcDir, 'hooks.json'), `${JSON.stringify({ [pluginName]: { Stop: [{ type: 'command', command: 'node ./hooks/check.mjs', timeout: 5 }] } }, null, 2)}\n`);
    let resolverInput = '';
    const result = syncManagedPlugin({ pluginName, pluginFiles: ['plugin.json', 'hooks.json'] }, {
      pluginSrcDir, pluginsDir, nodeExecPath: STALE_CELLAR_NODE,
      nodePathResolver: execPath => { resolverInput = execPath; return stableNodePath(execPath, { platform: 'darwin', fsImpl: fakeHomebrewFs() }); }
    });
    assert.equal(result.ok, true); assert.equal(resolverInput, STALE_CELLAR_NODE);
    assert.equal(result.nodeBin, STABLE_NODE);
    const syncedText = fs.readFileSync(path.join(pluginsDir, pluginName, 'hooks.json'), 'utf8');
    assert.equal(syncedText.includes('/Cellar/'), false);
    assert.equal(extractPluginHookNodeBin(pluginName, JSON.parse(syncedText)), STABLE_NODE);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('syncManagedPlugin fails closed without pruning targetDir when required or generated .gen.mjs files are missing', () => {
  const root = makeTempDir('agy-plugin-sync-missing-');
  try {
    const pluginName = 'maga-missing-gen-test'; const pluginSrcDir = path.join(root, 'src', pluginName);
    const pluginsDir = path.join(root, 'installed');
    const existingGen = path.join(pluginsDir, pluginName, 'lib', 'core.gen.mjs');
    fs.mkdirSync(pluginSrcDir, { recursive: true }); fs.mkdirSync(path.dirname(existingGen), { recursive: true });
    fs.writeFileSync(path.join(pluginSrcDir, 'plugin.json'), '{"name":"maga-missing-gen-test"}\n');
    fs.writeFileSync(existingGen, '// live installed bundle\n');
    const res = syncManagedPlugin({ pluginName, pluginFiles: ['plugin.json', 'lib/core.gen.mjs'], requiredFiles: ['plugin.json'] }, { pluginSrcDir, pluginsDir });
    assert.equal(res.ok, false); assert.equal(res.error, 'missing_required_plugin_files');
    assert.deepEqual(res.missing, ['lib/core.gen.mjs']);
    assert.equal(fs.existsSync(existingGen), true, 'must never prune existing installed core.gen.mjs on unbuilt checkout');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('smoke-live exports plugin pulse defaults and CLI flag parser', () => {
  assert.deepEqual(ALWAYS_ACTIVE_HOOK_PLUGINS, ['maga-opus-gate', 'maga-anchors']);
  assert.deepEqual(CONDITIONAL_HOOK_PLUGINS, ['maga-auto-compact']);
  assert.equal(DEFAULT_PULSE_MAX_SKEW_MS, 24 * HOUR_MS); const parsedDefault = parseArgs([]);
  checkFields(parsedDefault, { skipPulse: false, pulseSkewHours: 24, requireFreshSinceDeploy: false });
  const parsedCustom = parseArgs(['--skip-pulse', '--pulse-skew-hours', '48', '--require-fresh-since-deploy']);
  checkFields(parsedCustom, { skipPulse: true, pulseSkewHours: 48, requireFreshSinceDeploy: true });
  assert.equal(parsedDefault.requireReport, false);
  checkFields(parseArgs(['--report-failure', '--require-report']), { reportFailure: true, requireReport: true });
});

test('runLiveSmoke requires a GitHub status unless dry-run or no-report is explicit', async () => {
  const { doctorReport, cdpResult } = makeHealthyDoctorAndCdp();
  const opts = {
    sha: SAMPLE_SHA, platform: 'darwin', requireReport: true, skipPulse: true,
    doctorFn: () => doctorReport, evaluateCdpFn: () => cdpResult, execFile: () => '/local/repo',
  };
  const result = await runLiveSmoke(opts);
  assert.equal(result.repoSlug, null);
  assert.equal(result.ok, false);
  assert.equal(result.reported, false);
  assert.deepEqual(result.failures, ['github_status_not_reported']);
  assert.match(result.description, /github_status_not_reported/);
  assert.ok(result.description.length <= 140);
  assert.equal((await runLiveSmoke({ ...opts, dryRun: true })).ok, true);
  assert.equal((await runLiveSmoke({ ...opts, noReport: true })).ok, true);

  const denied = await runLiveSmoke({
    ...opts, execFile: cmd => {
      if (cmd === 'git') return 'git@github.com:Acme/agy-studio.git';
      throw new Error('denied');
    },
  });
  assert.equal(denied.ok, false);
  assert.deepEqual(denied.failures, ['github_status_report_failed(denied)']);
  assert.match(denied.description, /github_status_report_failed/);
});

test('runLiveSmoke reportFailure posts state=failure on missing Windows top bar and success on alignment', async () => {
  const { doctorReport, cdpResult } = makeHealthyDoctorAndCdp();
  const posts = [];
  const opts = {
    platform: 'win32', sha: SAMPLE_SHA, requireReport: true, reportFailure: true,
    doctorFn: () => doctorReport, evaluateCdpFn: () => cdpResult, inspectPluginPulsesFn: () => ({ ok: true }),
    execFile(cmd, args) {
      if (cmd === 'git') return 'https://github.com/Acme/agy-studio.git';
      posts.push({ cmd, args });
      return '{}';
    },
  };
  const report = await runLiveSmoke(opts);
  assert.equal(report.ok, false);
  assert.equal(report.reported, true);
  assert.deepEqual(report.failures, ['win_top_bar_not_detected']);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].cmd, 'gh');
  assert.ok(posts[0].args.includes('state=failure'));
  assert.ok(posts[0].args.includes('context=smoke/win32'));
  Object.assign(cdpResult.value, { detectedTopBarPx: 30, winTopBarCssPx: 30 });
  const success = await runLiveSmoke(opts);
  assert.equal(success.ok, true);
  assert.equal(success.reported, true);
  assert.ok(posts[1].args.includes('state=success'));
  assert.ok(posts[1].args.includes('context=smoke/win32'));
});

test('inspectPluginPulses Case 1: both maga-opus-gate & maga-anchors fresh -> ok: true', () => {
  const sb = createPulseSandbox(); const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  try {
    sb.installPlugin('maga-opus-gate'); sb.installPlugin('maga-anchors');
    sb.writeDataFile('maga-opus-gate', 'conv-1.json', now - 10 * 60 * 1000);
    sb.writeDataFile('maga-opus-gate', 'nested/conv-2.json', now - 5 * 60 * 1000);
    sb.writeDataFile('maga-anchors', 'sub1/sub2/conv-1.json', now - 15 * 60 * 1000);
    sb.writeDataFile('maga-anchors', 'a/b/c/too-deep.json', now);
    sb.writeDataFile('maga-anchors', '.hidden-state.json', now); const pulse = inspect(sb, now);
    assert.equal(pulse.ok, true); assert.equal(pulse.checkedCount, 2); assert.deepEqual(pulse.failures, []);
    const gate = pulse.plugins.find(p => p.name === 'maga-opus-gate');
    const anchors = pulse.plugins.find(p => p.name === 'maga-anchors'); assert.equal(gate?.status, 'healthy');
    assert.equal(gate?.fileCount, 2); assert.equal(anchors?.status, 'healthy'); assert.equal(anchors?.fileCount, 1);
    assert.equal(anchors?.latestFile, 'sub1/sub2/conv-1.json');
    const { doctorReport, cdpResult } = makeHealthyDoctorAndCdp();
    const smoke = evaluateLiveSmokeResult({ doctorReport, cdpResult, pluginPulses: pulse, platform: 'darwin', targetSha: SAMPLE_SHA });
    assert.equal(smoke.ok, true); assert.equal(smoke.checks.pluginPulsesHealthy, true);
    assert.deepEqual(smoke.failures, []);
  } finally { sb.cleanup(); }
});

test('inspectPluginPulses Case 2 (Incident 1 repro): maga-opus-gate fresh, maga-anchors frozen 6 days behind -> stale failure', () => {
  const sb = createPulseSandbox(); const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  try {
    sb.installPlugin('maga-opus-gate'); sb.installPlugin('maga-anchors');
    sb.writeDataFile('maga-opus-gate', 'conv-1.json', now);
    sb.writeDataFile('maga-opus-gate', 'conv-2.json', now - HOUR_MS);
    sb.writeDataFile('maga-anchors', 'conv-old.json', now - 6 * DAY_MS); const pulse = inspect(sb, now);
    assert.equal(pulse.ok, false); assert.deepEqual(pulse.failures, ['plugin_pulse_stale(maga-anchors,lag=144h)']);
    const anchors = pulse.plugins.find(p => p.name === 'maga-anchors'); assert.equal(anchors?.status, 'stale');
    assert.equal(anchors?.lagHours, 144); const { doctorReport, cdpResult } = makeHealthyDoctorAndCdp();
    const smoke = evaluateLiveSmokeResult({ doctorReport, cdpResult, pluginPulses: pulse, platform: 'darwin', targetSha: SAMPLE_SHA });
    assert.equal(smoke.ok, false); assert.equal(smoke.checks.pluginPulsesHealthy, false);
    assert.ok(smoke.failures.includes('plugin_pulse_stale(maga-anchors,lag=144h)'));
  } finally { sb.cleanup(); }
});

test('inspectPluginPulses Case 3: never-fired installed plugin (0 files vs peer 3 files) -> plugin_pulse_missing', () => {
  const sb = createPulseSandbox(); const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  try {
    sb.installPlugin('maga-opus-gate'); sb.installPlugin('maga-anchors');
    sb.writeDataFile('maga-opus-gate', 'conv-1.json', now - 2 * HOUR_MS);
    sb.writeDataFile('maga-opus-gate', 'conv-2.json', now - HOUR_MS);
    sb.writeDataFile('maga-opus-gate', 'conv-3.json', now); sb.writeDataFile('maga-anchors', '.DS_Store', now);
    const pulse = inspect(sb, now); assert.equal(pulse.ok, false);
    assert.deepEqual(pulse.failures, ['plugin_pulse_missing(maga-anchors)']);
    const anchors = pulse.plugins.find(p => p.name === 'maga-anchors'); assert.equal(anchors?.status, 'missing');
    assert.equal(anchors?.fileCount, 0); const { doctorReport, cdpResult } = makeHealthyDoctorAndCdp();
    const smoke = evaluateLiveSmokeResult({ doctorReport, cdpResult, pluginPulses: pulse, platform: 'darwin', targetSha: SAMPLE_SHA });
    assert.equal(smoke.ok, false); assert.equal(smoke.checks.pluginPulsesHealthy, false);
    assert.ok(smoke.failures.includes('plugin_pulse_missing(maga-anchors)'));
  } finally { sb.cleanup(); }
});

test('inspectPluginPulses Case 4: vacation / all idle together (both 5 days old, skew=0) -> ok: true', () => {
  const sb = createPulseSandbox(); const now = Date.UTC(2026, 11, 11, 12, 0, 0); const fiveDaysAgo = now - 5 * DAY_MS;
  try {
    sb.installPlugin('maga-opus-gate'); sb.installPlugin('maga-anchors');
    sb.writeDataFile('maga-opus-gate', 'conv-1.json', fiveDaysAgo);
    sb.writeDataFile('maga-anchors', 'conv-1.json', fiveDaysAgo); const pulse = inspect(sb, now);
    assert.equal(pulse.ok, true); assert.deepEqual(pulse.failures, []);
    assert.equal(pulse.plugins.find(p => p.name === 'maga-opus-gate')?.status, 'healthy');
    assert.equal(pulse.plugins.find(p => p.name === 'maga-anchors')?.status, 'healthy');
  } finally { sb.cleanup(); }
});

test('inspectPluginPulses Case 5: fresh install (all 0 files) -> ok: true with cold status', () => {
  const sb = createPulseSandbox(); const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  try {
    sb.installPlugin('maga-opus-gate'); sb.installPlugin('maga-anchors'); const pulse = inspect(sb, now);
    assert.equal(pulse.ok, true); assert.equal(pulse.checkedCount, 2); assert.deepEqual(pulse.failures, []);
    assert.equal(pulse.plugins.find(p => p.name === 'maga-opus-gate')?.status, 'cold');
    assert.equal(pulse.plugins.find(p => p.name === 'maga-anchors')?.status, 'cold');
  } finally { sb.cleanup(); }
});

test('inspectPluginPulses Case 6: conditional plugin (maga-auto-compact 10 days old while peers fresh) -> ok: true, reported transparently', () => {
  const sb = createPulseSandbox(); const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  try {
    sb.installPlugin('maga-opus-gate'); sb.installPlugin('maga-anchors'); sb.installPlugin('maga-auto-compact');
    sb.writeDataFile('maga-opus-gate', 'conv-1.json', now); sb.writeDataFile('maga-anchors', 'conv-1.json', now - HOUR_MS);
    sb.writeDataFile('maga-auto-compact', 'compact-old.json', now - 10 * DAY_MS); const pulse = inspect(sb, now);
    assert.equal(pulse.ok, true); assert.equal(pulse.checkedCount, 3); assert.deepEqual(pulse.failures, []);
    const compact = pulse.plugins.find(p => p.name === 'maga-auto-compact'); assert.equal(compact?.mode, 'conditional');
    assert.equal(compact?.installed, true); assert.equal(compact?.status, 'observed'); assert.equal(compact?.fileCount, 1);
    assert.equal(compact?.ageHours, 240);
  } finally { sb.cleanup(); }
});

test('runLiveSmoke Case 7: integrates inspectPluginPulsesFn, passes pulseSkewHours, and honors skipPulse', async () => {
  const { doctorReport, cdpResult } = makeHealthyDoctorAndCdp();
  const mockExecFile = (cmd, args) => {
    if (cmd === 'git' && args.includes('rev-parse')) return `${SAMPLE_SHA}\n`;
    if (cmd === 'git' && args.includes('get-url')) return 'https://github.com/Acme/agy-studio.git\n';
    return '';
  };
  let receivedOpts = null;
  const staleReport = await runLiveSmoke({
    platform: 'darwin', noReport: true, pulseSkewHours: 12, pluginsDir: '/virtual/plugins', pluginDataDir: '/virtual/plugin_data', doctorFn: async () => doctorReport,
    evaluateCdpFn: async () => cdpResult,
    inspectPluginPulsesFn: opts => {
      receivedOpts = opts;
      return { ok: false, checkedCount: 2, peerLatestMtimeMs: 1000, maxSkewMs: opts.maxSkewMs, plugins: [], failures: ['plugin_pulse_stale(maga-anchors,lag=36h)'] };
    },
    execFile: mockExecFile
  });
  assert.deepEqual(receivedOpts, { pluginsDir: '/virtual/plugins', pluginDataDir: '/virtual/plugin_data', deployedAt: 0, requireFreshSinceDeploy: false, maxSkewMs: 12 * HOUR_MS });
  assert.equal(staleReport.ok, false); assert.equal(staleReport.checks.pluginPulsesHealthy, false);
  assert.ok(staleReport.failures.includes('plugin_pulse_stale(maga-anchors,lag=36h)'));
  assert.equal(staleReport.pluginPulses?.ok, false); let calledWhenSkipped = false;
  const skippedReport = await runLiveSmoke({
    platform: 'darwin', noReport: true, skipPulse: true, doctorFn: async () => doctorReport, evaluateCdpFn: async () => cdpResult,
    inspectPluginPulsesFn: () => { calledWhenSkipped = true; return { ok: false, failures: ['should_not_run'] }; }, execFile: mockExecFile
  });
  assert.equal(calledWhenSkipped, false); assert.equal(skippedReport.ok, true);
  assert.equal(skippedReport.checks.pluginPulsesHealthy, true); assert.equal(skippedReport.pluginPulses, null);
});

test('inspectPluginPulses Case 8: post-deploy unconfirmed & shared-mode failure detection', () => {
  const sb = createPulseSandbox(); const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  try {
    const deployedAt = now - 2 * 60 * 1000; sb.installPlugin('maga-opus-gate', deployedAt);
    sb.installPlugin('maga-anchors', deployedAt); sb.writeDataFile('maga-opus-gate', 'conv-post.json', now - 30 * 1000);
    sb.writeDataFile('maga-anchors', 'conv-pre.json', deployedAt - 60 * 1000);
    const soft = inspectPluginPulses({ pluginsDir: sb.pluginsDir, pluginDataDir: sb.pluginDataDir, now, deployedAt, requireFreshSinceDeploy: false });
    assert.equal(soft.ok, true); assert.ok(soft.warnings.includes('plugin_pulse_unconfirmed_since_deploy(maga-anchors)'));
    assert.equal(soft.plugins.find(p => p.name === 'maga-anchors')?.confirmedSinceDeploy, false);
    const strict = inspectPluginPulses({ pluginsDir: sb.pluginsDir, pluginDataDir: sb.pluginDataDir, now, deployedAt, requireFreshSinceDeploy: true });
    assert.equal(strict.ok, false);
    assert.ok(strict.failures.includes('plugin_pulse_unconfirmed_since_deploy(maga-anchors)'));
    assert.equal(strict.plugins.find(p => p.name === 'maga-opus-gate')?.confirmedSinceDeploy, true);
    const oldDeploy = now - 30 * HOUR_MS; sb.installPlugin('maga-opus-gate', oldDeploy);
    sb.installPlugin('maga-anchors', oldDeploy); sb.writeDataFile('maga-opus-gate', 'conv-post.json', oldDeploy - HOUR_MS);
    sb.writeDataFile('maga-anchors', 'conv-pre.json', oldDeploy - HOUR_MS);
    const sharedDead = inspectPluginPulses({ pluginsDir: sb.pluginsDir, pluginDataDir: sb.pluginDataDir, now, deployedAt: oldDeploy, requireFreshSinceDeploy: false });
    assert.equal(sharedDead.ok, false);
    assert.ok(sharedDead.failures.includes('plugin_pulse_unconfirmed_since_deploy(maga-opus-gate)'));
    assert.ok(sharedDead.failures.includes('plugin_pulse_unconfirmed_since_deploy(maga-anchors)'));
  } finally { sb.cleanup(); }
});

test('maga-fast-io rules/AGENTS.md, execution-evidence skill & plugin.json enforce UTF-8, LF-only, core conduct invariants and stateless manifest', () => {
  const pluginDir = path.join(REPO_ROOT, 'studio', 'plugin', 'maga-fast-io');
  const rawBuf = fs.readFileSync(path.join(pluginDir, 'rules', 'AGENTS.md'));
  assert.ok(rawBuf.length > 0); assert.equal(rawBuf.includes(0x0d), false);
  const ruleText = rawBuf.toString('utf8');
  assert.match(ruleText, /<!-- BEGIN maga-fast-io-rule -->/);
  assert.match(ruleText, /<!-- END maga-fast-io-rule -->/);
  assert.match(ruleText, /先核命令、源码或日志/);
  assert.match(ruleText, /未实测不得称生效/);
  assert.match(ruleText, /禁静默缩范围/);
  assert.match(ruleText, /不可逆合并确认/);
  assert.match(ruleText, /严禁占位回复/);
  assert.match(ruleText, /### 凭据/);
  assert.match(ruleText, /### Evidence/);
  assert.match(ruleText, /execution-evidence/);
  assert.doesNotMatch(ruleText, /~8 silent tool turns|1-line brief|say what you're waiting on/i);
  const skillBuf = fs.readFileSync(path.join(pluginDir, 'skills', 'execution-evidence', 'SKILL.md'));
  assert.ok(skillBuf.length > 0); assert.equal(skillBuf.includes(0x0d), false);
  assert.equal(FAST_IO_PLUGIN_FILES.includes('skills/execution-evidence/SKILL.md'), true);
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8'));
  assert.equal(manifest.name, 'maga-fast-io');
  assert.match(manifest.displayName, /Agent Conduct & Plain-Language Reporting/);
  assert.equal(manifest.extensions?.['dev.agy-studio']?.pulse?.mode, 'stateless');
});

test('9 managed plugins enforce progressive-disclosure total L1 budget (<=6000B) and L1->L2 skill routing contracts', () => {
  const pluginNames = [
    'maga-anchors', 'maga-auto-compact', 'maga-browser', 'maga-codex',
    'maga-computer-use', 'maga-fast-io', 'maga-fleet', 'maga-git-workflow', 'maga-opus-gate',
  ];
  let totalBytes = 0;
  for (const name of pluginNames) {
    const rulePath = path.join(REPO_ROOT, 'studio', 'plugin', name, 'rules', 'AGENTS.md');
    const buf = fs.readFileSync(rulePath);
    assert.ok(buf.length > 0, `${name} rules/AGENTS.md must be non-empty`);
    assert.equal(buf.includes(0x0d), false, `${name} rules/AGENTS.md must be LF-only`);
    const text = buf.toString('utf8');
    assert.match(text, new RegExp(`<!-- BEGIN ${name}-rule -->`), `${name} missing BEGIN marker`);
    assert.match(text, new RegExp(`<!-- END ${name}-rule -->`), `${name} missing END marker`);
    totalBytes += buf.length;
  }
  assert.ok(totalBytes <= 6000, `9-plugin total L1 rules/AGENTS.md must stay <=6000B, got ${totalBytes}B`);

  const expectedSkills = [
    ['maga-fast-io', 'execution-evidence'],
    ['maga-browser', 'browser-automation'],
    ['maga-anchors', 'anchors'],
    ['maga-auto-compact', 'auto-compact'],
    ['maga-codex', 'codex-exec'],
    ['maga-codex', 'codex-review'],
    ['maga-fleet', 'maga-delegate'],
    ['maga-git-workflow', 'git-workflow'],
    ['maga-git-workflow', 'project-governance'],
    ['maga-opus-gate', 'opus-gate'],
  ];
  for (const [plugin, skill] of expectedSkills) {
    const ruleText = fs.readFileSync(path.join(REPO_ROOT, 'studio', 'plugin', plugin, 'rules', 'AGENTS.md'), 'utf8');
    assert.ok(ruleText.includes(`\`${skill}\``), `${plugin} rules/AGENTS.md must reference \`${skill}\``);
    const skillPath = path.join(REPO_ROOT, 'studio', 'plugin', plugin, 'skills', skill, 'SKILL.md');
    const buf = fs.readFileSync(skillPath);
    assert.ok(buf.length > 0, `${plugin}/${skill} SKILL.md must exist and be non-empty`);
    assert.equal(buf.includes(0x0d), false, `${plugin}/${skill} SKILL.md must be LF-only`);
    assert.match(buf.toString('utf8'), new RegExp(`^---\\n[\\s\\S]*?^name:\\s*${skill}\\s*$`, 'm'), `${plugin}/${skill} SKILL.md frontmatter name mismatch`);
  }
  const cuaRule = fs.readFileSync(path.join(REPO_ROOT, 'studio', 'plugin', 'maga-computer-use', 'rules', 'AGENTS.md'), 'utf8');
  assert.ok(cuaRule.includes('`gui-operator`'), 'maga-computer-use rules/AGENTS.md must reference `gui-operator`');
  const cuaAgentBuf = fs.readFileSync(path.join(REPO_ROOT, 'studio', 'plugin', 'maga-computer-use', 'agents', 'gui-operator.md'));
  assert.ok(cuaAgentBuf.length > 0 && !cuaAgentBuf.includes(0x0d));
  assert.match(cuaAgentBuf.toString('utf8'), /^---\n[\s\S]*?^name:\s*gui-operator\s*$/m);
  assert.equal(BROWSER_PLUGIN_FILES.includes('skills/browser-automation/SKILL.md'), true);
  assert.equal(FAST_IO_PLUGIN_FILES.includes('skills/execution-evidence/SKILL.md'), true);
});

test('handleFastIoRpc & resolveFastIoRulesEnabled handle studio.fastIo.sync enable/disable payloads hermetically', async () => {
  const root = makeTempDir('agy-fast-io-rpc-');
  try {
    const pluginsDir = path.join(root, 'plugins'); const agentsMdPath = path.join(root, 'AGENTS.md');
    const studioPrefsPath = path.join(root, 'studio-prefs.json');
    fs.writeFileSync(agentsMdPath, '# Keep user rules\n', 'utf8');
    assert.equal(resolveFastIoRulesEnabled({ studioPrefsPath }), true);
    assert.equal(resolveFastIoRulesEnabled({ studioPrefsPath, explicitMode: 'disable' }), false);
    fs.writeFileSync(studioPrefsPath, JSON.stringify({ fastIoRulesEnabled: false }), 'utf8');
    assert.equal(resolveFastIoRulesEnabled({ studioPrefsPath }), false);
    assert.equal(resolveFastIoRulesEnabled({ studioPrefsPath, explicitMode: 'enable' }), true);
    fs.writeFileSync(studioPrefsPath, JSON.stringify({ fastIoRulesEnabled: true }), 'utf8');
    assert.equal(resolveFastIoRulesEnabled({ studioPrefsPath }), true);
    const en1 = await handleFastIoRpc('studio.fastIo.sync', { remove: false, enabled: true }, { pluginsDir, agentsMdPath });
    assert.equal(en1.ok, true); assert.equal(en1.installed, true);
    assert.equal(isFastIoPluginInstalled({ pluginsDir }), true);
    assert.equal(fs.existsSync(path.join(pluginsDir, 'maga-fast-io', 'skills', 'execution-evidence', 'SKILL.md')), true);
    assert.equal(fs.readFileSync(agentsMdPath, 'utf8'), '# Keep user rules\n');
    const rm1 = await handleFastIoRpc('studio.fastIo.sync', { remove: true }, { pluginsDir, agentsMdPath });
    assert.equal(rm1.ok, true); assert.equal(rm1.installed, false);
    assert.equal(isFastIoPluginInstalled({ pluginsDir }), false);
    assert.equal(fs.existsSync(path.join(pluginsDir, 'maga-fast-io', 'skills', 'execution-evidence', 'SKILL.md')), false);
    const en2 = await handleFastIoRpc('studio.fastIo.sync', { enabled: true }, { pluginsDir, agentsMdPath });
    assert.equal(en2.ok, true); assert.equal(en2.installed, true);
    assert.equal(isFastIoPluginInstalled({ pluginsDir }), true);
    const rm2 = await handleFastIoRpc('studio.fastIo.sync', { enabled: false }, { pluginsDir, agentsMdPath });
    assert.equal(rm2.ok, true); assert.equal(rm2.installed, false);
    assert.equal(isFastIoPluginInstalled({ pluginsDir }), false);
    const bad = await handleFastIoRpc('fastIo.plugin.unknown', {}, { pluginsDir, agentsMdPath });
    assert.equal(bad.ok, false); assert.match(bad.error, /unsupported_fast_io_action/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Fast I/O install honors explicit choices and reads the current v3 setting on automatic installs', t => {
  const stateDir = makeTempDir('agy-fast-io-'); t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const studioPrefsPath = path.join(stateDir, 'studio-prefs.json'); const pluginsDir = path.join(stateDir, 'plugins');
  const automatic = resolveInstallFastIoAction({ stateDir }); assert.equal(automatic.mode, 'auto');
  assert.equal(automatic.shouldPersist, false);
  assert.equal(reconcileFastIoRules({ mode: automatic.mode, pluginsDir, studioPrefsPath }).installed, true);
  assert.equal(fs.existsSync(studioPrefsPath), false);
  fs.writeFileSync(studioPrefsPath, JSON.stringify({ schemaVersion: 3, fastIoRulesEnabled: false }));
  assert.equal(reconcileFastIoRules({ mode: automatic.mode, pluginsDir, studioPrefsPath }).disabledByPref, true);
  assert.equal(isFastIoPluginInstalled({ pluginsDir }), false);
  for (const enabled of [true, false]) {
    const action = resolveInstallFastIoAction({ stateDir, enableRulesSync: enabled, skipRulesSync: !enabled });
    assert.equal(action.shouldPersist, true); assert.equal(action.persistValue, enabled);
    assert.equal(action.mode, enabled ? 'enable' : 'disable');
  }
});

test('UTF-8 BOM studio-prefs.json parses cleanly without data loss, and malformed prefs block install persistence', async () => {
  const root = makeTempDir('agy-fast-io-bom-prefs-');
  try {
    const stateDir = path.join(root, 'state'); const studioPrefsPath = path.join(stateDir, 'studio-prefs.json');
    fs.mkdirSync(stateDir, { recursive: true });
    const bomPayload = '\uFEFF{"schemaVersion":3,"fastIoRulesEnabled":false,"fleetDelegationEnabled":false,"codexPluginEnabled":true}';
    fs.writeFileSync(studioPrefsPath, bomPayload, 'utf8'); const envParsed = readJsonOrFallback(studioPrefsPath, null);
    assert.equal(envParsed?.schemaVersion, 3); assert.equal(envParsed?.fastIoRulesEnabled, false);
    assert.equal(envParsed?.fleetDelegationEnabled, false); assert.equal(envParsed?.codexPluginEnabled, true);
    const inspectedBom = inspectStudioPrefsFile(studioPrefsPath); assert.equal(inspectedBom.status, 'ok');
    assert.equal(inspectedBom.prefs?.fastIoRulesEnabled, false);
    assert.equal(resolveFastIoRulesEnabled({ studioPrefsPath }), false);
    const saveRes = await saveStudioPrefsAsync({ fastIoRulesEnabled: true }, { studioPrefsFile: studioPrefsPath });
    assert.equal(saveRes.ok, true);
    checkFields(saveRes.prefs, { fastIoRulesEnabled: true, fleetDelegationEnabled: false, codexPluginEnabled: true });
    const persisted = readJsonOrFallback(studioPrefsPath, null); assert.equal(persisted?.fastIoRulesEnabled, true);
    assert.equal(persisted?.fleetDelegationEnabled, false); assert.equal(persisted?.codexPluginEnabled, true);
    assert.equal(resolveFastIoRulesEnabled({ studioPrefsPath }), true); const badStateDir = path.join(root, 'bad-state');
    const badPrefsPath = path.join(badStateDir, 'studio-prefs.json'); fs.mkdirSync(badStateDir, { recursive: true });
    fs.writeFileSync(badPrefsPath, '{broken', 'utf8'); const inspectedBad = inspectStudioPrefsFile(badPrefsPath);
    assert.equal(inspectedBad.status, 'unreadable');
    const badDisable = resolveInstallFastIoAction({ skipRulesSync: true, stateDir: badStateDir, studioPrefsPath: badPrefsPath });
    assert.deepEqual(badDisable, { mode: 'disable', shouldPersist: false, persistValue: false, prefsStatus: 'unreadable' });
    const badEnable = resolveInstallFastIoAction({ enableRulesSync: true, stateDir: badStateDir, studioPrefsPath: badPrefsPath });
    assert.deepEqual(badEnable, { mode: 'enable', shouldPersist: false, persistValue: true, prefsStatus: 'unreadable' });
    fs.writeFileSync(badPrefsPath, '[]', 'utf8'); assert.equal(inspectStudioPrefsFile(badPrefsPath).status, 'unreadable');
    assert.equal(resolveInstallFastIoAction({ skipRulesSync: true, stateDir: badStateDir, studioPrefsPath: badPrefsPath }).shouldPersist, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
