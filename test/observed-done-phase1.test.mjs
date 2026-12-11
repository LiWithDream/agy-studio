import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ALWAYS_ACTIVE_HOOK_PLUGINS,
  CONDITIONAL_HOOK_PLUGINS,
  DEFAULT_PULSE_MAX_SKEW_MS,
  evaluateLiveSmokeResult,
  inspectPluginPulses,
  parseArgs,
  runLiveSmoke,
} from '../studio/smoke-live.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..');
const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const SAMPLE_SHA = '1234567890abcdef1234567890abcdef12345678';

function createPulseSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-observed-done-p1-'));
  const pluginsDir = path.join(root, 'plugins');
  const pluginDataDir = path.join(root, 'plugin_data');
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.mkdirSync(pluginDataDir, { recursive: true });
  return {
    root,
    pluginsDir,
    pluginDataDir,
    installPlugin(name, mtimeMs = Date.UTC(2026, 11, 1, 0, 0, 0)) {
      const dir = path.join(pluginsDir, name);
      fs.mkdirSync(dir, { recursive: true });
      const hooksPath = path.join(dir, 'hooks.json');
      fs.writeFileSync(hooksPath, '{}', 'utf8');
      const dt = new Date(mtimeMs);
      fs.utimesSync(hooksPath, dt, dt);
      fs.utimesSync(dir, dt, dt);
    },
    writeDataFile(pluginName, relPath, mtimeMs, content = '{}') {
      const fullPath = path.join(pluginDataDir, pluginName, relPath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, content, 'utf8');
      const dt = new Date(mtimeMs);
      fs.utimesSync(fullPath, dt, dt);
      return fullPath;
    },
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function makeHealthyDoctorAndCdp(sha = SAMPLE_SHA) {
  return {
    doctorReport: {
      ok: true,
      cdpStatus: 'ready',
      daemonAlignedWithDeploy: true,
      deployedFrom: { sha, dirty: false },
    },
    cdpResult: {
      ok: true,
      value: {
        observerCount: 1,
        isUsingKernel: true,
        ownHasCount: 0,
        detectedTopBarPx: 0,
        winTopBarCssPx: 0,
      },
    },
  };
}

test('smoke-live exports plugin pulse defaults and CLI flag parser', () => {
  assert.deepEqual(ALWAYS_ACTIVE_HOOK_PLUGINS, ['maga-opus-gate', 'maga-anchors']);
  assert.deepEqual(CONDITIONAL_HOOK_PLUGINS, ['maga-auto-compact']);
  assert.equal(DEFAULT_PULSE_MAX_SKEW_MS, 24 * HOUR_MS);

  const parsedDefault = parseArgs([]);
  assert.equal(parsedDefault.skipPulse, false);
  assert.equal(parsedDefault.pulseSkewHours, 24);
  assert.equal(parsedDefault.requireFreshSinceDeploy, false);

  const parsedCustom = parseArgs(['--skip-pulse', '--pulse-skew-hours', '48', '--require-fresh-since-deploy']);
  assert.equal(parsedCustom.skipPulse, true);
  assert.equal(parsedCustom.pulseSkewHours, 48);
  assert.equal(parsedCustom.requireFreshSinceDeploy, true);
});

test('inspectPluginPulses Case 1: both maga-opus-gate & maga-anchors fresh -> ok: true', () => {
  const sb = createPulseSandbox();
  const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  try {
    sb.installPlugin('maga-opus-gate');
    sb.installPlugin('maga-anchors');
    sb.writeDataFile('maga-opus-gate', 'conv-1.json', now - 10 * 60 * 1000);
    sb.writeDataFile('maga-opus-gate', 'nested/conv-2.json', now - 5 * 60 * 1000);
    sb.writeDataFile('maga-anchors', 'sub1/sub2/conv-1.json', now - 15 * 60 * 1000);
    // Depth-3 file and dotfiles must be ignored safely
    sb.writeDataFile('maga-anchors', 'a/b/c/too-deep.json', now);
    sb.writeDataFile('maga-anchors', '.hidden-state.json', now);

    const pulse = inspectPluginPulses({
      pluginsDir: sb.pluginsDir,
      pluginDataDir: sb.pluginDataDir,
      now,
    });

    assert.equal(pulse.ok, true);
    assert.equal(pulse.checkedCount, 2);
    assert.deepEqual(pulse.failures, []);

    const gate = pulse.plugins.find((p) => p.name === 'maga-opus-gate');
    const anchors = pulse.plugins.find((p) => p.name === 'maga-anchors');
    assert.equal(gate?.status, 'healthy');
    assert.equal(gate?.fileCount, 2);
    assert.equal(anchors?.status, 'healthy');
    assert.equal(anchors?.fileCount, 1);
    assert.equal(anchors?.latestFile, 'sub1/sub2/conv-1.json');

    const { doctorReport, cdpResult } = makeHealthyDoctorAndCdp();
    const smoke = evaluateLiveSmokeResult({
      doctorReport,
      cdpResult,
      pluginPulses: pulse,
      platform: 'darwin',
      targetSha: SAMPLE_SHA,
    });
    assert.equal(smoke.ok, true);
    assert.equal(smoke.checks.pluginPulsesHealthy, true);
    assert.deepEqual(smoke.failures, []);
  } finally {
    sb.cleanup();
  }
});

test('inspectPluginPulses Case 2 (Incident 1 repro): maga-opus-gate fresh, maga-anchors frozen 6 days behind -> stale failure', () => {
  const sb = createPulseSandbox();
  const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  try {
    sb.installPlugin('maga-opus-gate');
    sb.installPlugin('maga-anchors');
    sb.writeDataFile('maga-opus-gate', 'conv-1.json', now);
    sb.writeDataFile('maga-opus-gate', 'conv-2.json', now - HOUR_MS);
    sb.writeDataFile('maga-anchors', 'conv-old.json', now - 6 * DAY_MS);

    const pulse = inspectPluginPulses({
      pluginsDir: sb.pluginsDir,
      pluginDataDir: sb.pluginDataDir,
      now,
    });

    assert.equal(pulse.ok, false);
    assert.deepEqual(pulse.failures, ['plugin_pulse_stale(maga-anchors,lag=144h)']);
    const anchors = pulse.plugins.find((p) => p.name === 'maga-anchors');
    assert.equal(anchors?.status, 'stale');
    assert.equal(anchors?.lagHours, 144);

    const { doctorReport, cdpResult } = makeHealthyDoctorAndCdp();
    const smoke = evaluateLiveSmokeResult({
      doctorReport,
      cdpResult,
      pluginPulses: pulse,
      platform: 'darwin',
      targetSha: SAMPLE_SHA,
    });
    assert.equal(smoke.ok, false);
    assert.equal(smoke.checks.pluginPulsesHealthy, false);
    assert.ok(smoke.failures.includes('plugin_pulse_stale(maga-anchors,lag=144h)'));
  } finally {
    sb.cleanup();
  }
});

test('inspectPluginPulses Case 3: never-fired installed plugin (0 files vs peer 3 files) -> plugin_pulse_missing', () => {
  const sb = createPulseSandbox();
  const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  try {
    sb.installPlugin('maga-opus-gate');
    sb.installPlugin('maga-anchors');
    sb.writeDataFile('maga-opus-gate', 'conv-1.json', now - 2 * HOUR_MS);
    sb.writeDataFile('maga-opus-gate', 'conv-2.json', now - HOUR_MS);
    sb.writeDataFile('maga-opus-gate', 'conv-3.json', now);
    // Dotfile alone does not count as an active pulse
    sb.writeDataFile('maga-anchors', '.DS_Store', now);

    const pulse = inspectPluginPulses({
      pluginsDir: sb.pluginsDir,
      pluginDataDir: sb.pluginDataDir,
      now,
    });

    assert.equal(pulse.ok, false);
    assert.deepEqual(pulse.failures, ['plugin_pulse_missing(maga-anchors)']);
    const anchors = pulse.plugins.find((p) => p.name === 'maga-anchors');
    assert.equal(anchors?.status, 'missing');
    assert.equal(anchors?.fileCount, 0);

    const { doctorReport, cdpResult } = makeHealthyDoctorAndCdp();
    const smoke = evaluateLiveSmokeResult({
      doctorReport,
      cdpResult,
      pluginPulses: pulse,
      platform: 'darwin',
      targetSha: SAMPLE_SHA,
    });
    assert.equal(smoke.ok, false);
    assert.equal(smoke.checks.pluginPulsesHealthy, false);
    assert.ok(smoke.failures.includes('plugin_pulse_missing(maga-anchors)'));
  } finally {
    sb.cleanup();
  }
});

test('inspectPluginPulses Case 4: vacation / all idle together (both 5 days old, skew=0) -> ok: true', () => {
  const sb = createPulseSandbox();
  const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  const fiveDaysAgo = now - 5 * DAY_MS;
  try {
    sb.installPlugin('maga-opus-gate');
    sb.installPlugin('maga-anchors');
    sb.writeDataFile('maga-opus-gate', 'conv-1.json', fiveDaysAgo);
    sb.writeDataFile('maga-anchors', 'conv-1.json', fiveDaysAgo);

    const pulse = inspectPluginPulses({
      pluginsDir: sb.pluginsDir,
      pluginDataDir: sb.pluginDataDir,
      now,
    });

    assert.equal(pulse.ok, true);
    assert.deepEqual(pulse.failures, []);
    assert.equal(pulse.plugins.find((p) => p.name === 'maga-opus-gate')?.status, 'healthy');
    assert.equal(pulse.plugins.find((p) => p.name === 'maga-anchors')?.status, 'healthy');
  } finally {
    sb.cleanup();
  }
});

test('inspectPluginPulses Case 5: fresh install (all 0 files) -> ok: true with cold status', () => {
  const sb = createPulseSandbox();
  const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  try {
    sb.installPlugin('maga-opus-gate');
    sb.installPlugin('maga-anchors');

    const pulse = inspectPluginPulses({
      pluginsDir: sb.pluginsDir,
      pluginDataDir: sb.pluginDataDir,
      now,
    });

    assert.equal(pulse.ok, true);
    assert.equal(pulse.checkedCount, 2);
    assert.deepEqual(pulse.failures, []);
    assert.equal(pulse.plugins.find((p) => p.name === 'maga-opus-gate')?.status, 'cold');
    assert.equal(pulse.plugins.find((p) => p.name === 'maga-anchors')?.status, 'cold');
  } finally {
    sb.cleanup();
  }
});

test('inspectPluginPulses Case 6: conditional plugin (maga-auto-compact 10 days old while peers fresh) -> ok: true, reported transparently', () => {
  const sb = createPulseSandbox();
  const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  try {
    sb.installPlugin('maga-opus-gate');
    sb.installPlugin('maga-anchors');
    sb.installPlugin('maga-auto-compact');
    sb.writeDataFile('maga-opus-gate', 'conv-1.json', now);
    sb.writeDataFile('maga-anchors', 'conv-1.json', now - HOUR_MS);
    sb.writeDataFile('maga-auto-compact', 'compact-old.json', now - 10 * DAY_MS);

    const pulse = inspectPluginPulses({
      pluginsDir: sb.pluginsDir,
      pluginDataDir: sb.pluginDataDir,
      now,
    });

    assert.equal(pulse.ok, true);
    assert.equal(pulse.checkedCount, 3);
    assert.deepEqual(pulse.failures, []);
    const compact = pulse.plugins.find((p) => p.name === 'maga-auto-compact');
    assert.equal(compact?.mode, 'conditional');
    assert.equal(compact?.installed, true);
    assert.equal(compact?.status, 'observed');
    assert.equal(compact?.fileCount, 1);
    assert.equal(compact?.ageHours, 240);
  } finally {
    sb.cleanup();
  }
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
    platform: 'darwin',
    noReport: true,
    pulseSkewHours: 12,
    pluginsDir: '/virtual/plugins',
    pluginDataDir: '/virtual/plugin_data',
    doctorFn: async () => doctorReport,
    evaluateCdpFn: async () => cdpResult,
    inspectPluginPulsesFn: (opts) => {
      receivedOpts = opts;
      return {
        ok: false,
        checkedCount: 2,
        peerLatestMtimeMs: 1000,
        maxSkewMs: opts.maxSkewMs,
        plugins: [],
        failures: ['plugin_pulse_stale(maga-anchors,lag=36h)'],
      };
    },
    execFile: mockExecFile,
  });

  assert.deepEqual(receivedOpts, {
    pluginsDir: '/virtual/plugins',
    pluginDataDir: '/virtual/plugin_data',
    deployedAt: 0,
    requireFreshSinceDeploy: false,
    maxSkewMs: 12 * HOUR_MS,
  });
  assert.equal(staleReport.ok, false);
  assert.equal(staleReport.checks.pluginPulsesHealthy, false);
  assert.ok(staleReport.failures.includes('plugin_pulse_stale(maga-anchors,lag=36h)'));
  assert.equal(staleReport.pluginPulses?.ok, false);

  let calledWhenSkipped = false;
  const skippedReport = await runLiveSmoke({
    platform: 'darwin',
    noReport: true,
    skipPulse: true,
    doctorFn: async () => doctorReport,
    evaluateCdpFn: async () => cdpResult,
    inspectPluginPulsesFn: () => {
      calledWhenSkipped = true;
      return { ok: false, failures: ['should_not_run'] };
    },
    execFile: mockExecFile,
  });

  assert.equal(calledWhenSkipped, false);
  assert.equal(skippedReport.ok, true);
  assert.equal(skippedReport.checks.pluginPulsesHealthy, true);
  assert.equal(skippedReport.pluginPulses, null);
});

test('inspectPluginPulses Case 8: post-deploy unconfirmed & shared-mode failure detection', () => {
  const sb = createPulseSandbox();
  const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  try {
    const deployedAt = now - 2 * 60 * 1000;
    sb.installPlugin('maga-opus-gate', deployedAt);
    sb.installPlugin('maga-anchors', deployedAt);
    // maga-opus-gate refreshed after deploy; maga-anchors only has pre-deploy file (broken hooks.json!)
    sb.writeDataFile('maga-opus-gate', 'conv-post.json', now - 30 * 1000);
    sb.writeDataFile('maga-anchors', 'conv-pre.json', deployedAt - 60 * 1000);

    // 1. Standalone mid-turn warns without false-failing immediately
    const soft = inspectPluginPulses({
      pluginsDir: sb.pluginsDir,
      pluginDataDir: sb.pluginDataDir,
      now,
      deployedAt,
      requireFreshSinceDeploy: false,
    });
    assert.equal(soft.ok, true);
    assert.ok(soft.warnings.includes('plugin_pulse_unconfirmed_since_deploy(maga-anchors)'));
    assert.equal(soft.plugins.find((p) => p.name === 'maga-anchors')?.confirmedSinceDeploy, false);

    // 2. Post-deploy strict mode catches dead hook IMMEDIATELY instead of waiting 24h
    const strict = inspectPluginPulses({
      pluginsDir: sb.pluginsDir,
      pluginDataDir: sb.pluginDataDir,
      now,
      deployedAt,
      requireFreshSinceDeploy: true,
    });
    assert.equal(strict.ok, false);
    assert.ok(strict.failures.includes('plugin_pulse_unconfirmed_since_deploy(maga-anchors)'));
    assert.equal(strict.plugins.find((p) => p.name === 'maga-opus-gate')?.confirmedSinceDeploy, true);

    // 3. Shared-mode failure: BOTH plugins die together after deploy (>24h elapsed, peer skew = 0h)
    const oldDeploy = now - 30 * HOUR_MS;
    sb.installPlugin('maga-opus-gate', oldDeploy);
    sb.installPlugin('maga-anchors', oldDeploy);
    sb.writeDataFile('maga-opus-gate', 'conv-post.json', oldDeploy - HOUR_MS);
    sb.writeDataFile('maga-anchors', 'conv-pre.json', oldDeploy - HOUR_MS);
    const sharedDead = inspectPluginPulses({
      pluginsDir: sb.pluginsDir,
      pluginDataDir: sb.pluginDataDir,
      now,
      deployedAt: oldDeploy,
      requireFreshSinceDeploy: false,
    });
    assert.equal(sharedDead.ok, false);
    assert.ok(sharedDead.failures.includes('plugin_pulse_unconfirmed_since_deploy(maga-opus-gate)'));
    assert.ok(sharedDead.failures.includes('plugin_pulse_unconfirmed_since_deploy(maga-anchors)'));
  } finally {
    sb.cleanup();
  }
});

test('maga-fleet verifier.md contract: AC-driven PASS|PARTIAL|FAIL without unverified visual PASS escape hatch, model: inherit & Law 3 domain-neutral', () => {
  const verifierPath = path.join(REPO_ROOT, 'studio', 'plugin', 'maga-fleet', 'agents', 'verifier.md');
  const raw = fs.readFileSync(verifierPath, 'utf8');

  assert.match(raw, /^---\r?\n[\s\S]*?\bname:\s*verifier\b[\s\S]*?\bsubagent:\s*true\b[\s\S]*?\bmainAgent:\s*false\b[\s\S]*?\bmodel:\s*inherit\b[\s\S]*?\bcommandExecutionPolicy:\s*sandbox\b[\s\S]*?\r?\n---/);
  assert.match(raw, /\bPASS\b.*\|\s*`?PARTIAL`?\s*\|\s*`?FAIL`?/);
  assert.match(raw, /PARTIAL \(no-contract\)/);
  assert.match(raw, /Acceptance Criteria/i);
  assert.match(raw, /AC Evidence Map/i);
  assert.match(raw, /cold-start|empty-state|dirty-real/i);
  assert.match(raw, /visual\/geometry/i);
  assert.match(raw, /downgrade.*PARTIAL|never award `PASS`/i);
  assert.doesNotMatch(raw, /visual:\s*unverified/i, 'verifier.md must not preserve the visual: unverified PASS escape hatch');

  const law3Denied = /srun|sbatch|latexmk|冒烟|wt:new|prefs-bundle|cdp-attach|kernel\.mjs|Developer\/MAGA|core model\/eval/gi;
  assert.deepEqual([...raw.matchAll(law3Denied)], [], 'verifier.md must remain 100% Law-3 domain-neutral');
});
