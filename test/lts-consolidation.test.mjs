/**
 * AGY Studio v2.1.0 LTS Consolidation Regressions:
 *  - Host-drift tripwire (2-step confirmation, auto-clear within baseline, user_override,
 *    in-place update monitor & retry on CDP attach), pause/safe-mode persistence (hermetic)
 *  - Daemon `prefs-bundle` & `auto-compact-runner` pause/safe-mode gating (hermetic)
 *  - Canonical `studio/daemon/lib/proto-wire.mjs` + standalone plugin hook drift guard
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const contractsMod = await import(pathToFileURL(path.join(REPO, 'studio', 'host', 'contracts.mjs')).href);
const tripwireMod = await import(pathToFileURL(path.join(REPO, 'studio', 'daemon', 'host-tripwire.mjs')).href);
const protoMod = await import(pathToFileURL(path.join(REPO, 'studio', 'daemon', 'lib', 'proto-wire.mjs')).href);
const acRunnerMod = await import(pathToFileURL(path.join(REPO, 'studio', 'daemon', 'auto-compact-runner.mjs')).href);

function encodeVarint(n) {
  const bytes = [];
  let v = BigInt(n);
  while (v >= 0x80n) {
    bytes.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}

function encodeField(fieldNo, wireType, payload) {
  const tag = encodeVarint((BigInt(fieldNo) << 3n) | BigInt(wireType));
  if (wireType === 0) return Buffer.concat([tag, encodeVarint(payload)]);
  if (wireType === 2) {
    const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
    return Buffer.concat([tag, encodeVarint(body.length), body]);
  }
  return Buffer.concat([tag, Buffer.from(payload)]);
}

function normalizeProtoMap(map) {
  const out = {};
  for (const [k, v] of [...map.entries()].sort((a, b) => a[0] - b[0])) {
    out[k] = v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v;
  }
  return out;
}

function extractStandaloneProtoDecoder(relPath) {
  const src = fs.readFileSync(path.join(REPO, relPath), 'utf8');
  const m = src.match(/function parseProtoFields\(buf\) \{[\s\S]*?\n\}/);
  assert.ok(m, `${relPath} must contain standalone parseProtoFields(buf)`);
  return new Function(`"use strict"; ${m[0]}; return parseProtoFields;`)();
}

test('Track A: host version helpers, 2-probe tripwire confirmation, baseline auto-clear & user_override', async () => {
  assert.equal(contractsMod.VERIFIED_HOST_BASELINES.latestVerifiedVersion, '2.39.0');
  assert.equal(contractsMod.compareHostVersions('2.36.0', '2.36.0'), 0);
  assert.equal(contractsMod.compareHostVersions('2.37.0', '2.36.0'), 1);
  assert.equal(contractsMod.compareHostVersions('2.36.1', '2.36.0'), 1);
  assert.equal(contractsMod.compareHostVersions('2.35.9', '2.36.0'), -1);
  assert.equal(contractsMod.compareHostVersions('unknown', '2.36.0'), null);

  assert.equal(contractsMod.isHostVersionAboveBaseline('2.36.0', '2.36.0'), false);
  assert.equal(contractsMod.isHostVersionAboveBaseline('2.36.1', '2.36.0'), true);
  assert.equal(contractsMod.isHostVersionAboveBaseline('2.37.0', '2.36.0'), true);
  assert.equal(contractsMod.isHostVersionAboveBaseline('unknown', '2.36.0'), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-lts-tripwire-'));
  const optsFile = path.join(tmpDir, 'daemon-options.json');
  tripwireMod.resetHostDriftTripwireState();
  try {
    // Preserve unrelated options across pause/resume/safe-mode transitions
    fs.writeFileSync(optsFile, JSON.stringify({ autoRelaunch: false }, null, 2));

    const offRes = tripwireMod.setPausedState(true, { optionsFile: optsFile, now: 1000 });
    assert.equal(offRes.paused, true);
    assert.equal(JSON.parse(fs.readFileSync(optsFile, 'utf8')).autoRelaunch, false);

    // Within baseline -> no-op without calling probeFn
    let probeCalls = 0;
    const within = await tripwireMod.runHostDriftTripwire({
      optionsFile: optsFile,
      baselineVersion: '2.36.0',
      detectHostVersionFn: async () => '2.36.0',
      probeFn: async () => {
        probeCalls += 1;
        return { ok: true };
      },
    });
    assert.equal(within.action, 'within_baseline');
    assert.equal(probeCalls, 0);

    // Above baseline while offline -> defers without engaging safeMode
    const offline = await tripwireMod.runHostDriftTripwire({
      optionsFile: optsFile,
      baselineVersion: '2.36.0',
      detectHostVersionFn: async () => '2.37.0',
      probeFn: async () => ({
        ok: false,
        cdpStatus: 'unreachable',
        summary: { sqliteStatus: 'pass' },
        results: [{ id: 'dom.composer_input_box', status: 'fail' }],
      }),
    });
    assert.equal(offline.action, 'deferred_host_offline');
    assert.equal(tripwireMod.readDaemonControlState(optsFile).safeMode, null);

    // Above baseline and passes probe -> caches lastVerifiedHostCheck and skips repeat probe
    const verified = await tripwireMod.runHostDriftTripwire({
      optionsFile: optsFile,
      baselineVersion: '2.36.0',
      detectHostVersionFn: async () => '2.37.0',
      probeFn: async () => ({
        ok: true,
        status: 'verified',
        hostVersion: '2.37.0',
        cdpStatus: 'connected',
        summary: { sqliteStatus: 'pass' },
      }),
      now: 2000,
    });
    assert.equal(verified.action, 'verified_newer_host');
    const cached = await tripwireMod.runHostDriftTripwire({
      optionsFile: optsFile,
      baselineVersion: '2.36.0',
      detectHostVersionFn: async () => '2.37.0',
      probeFn: async () => {
        throw new Error('should not re-probe verified version');
      },
    });
    assert.equal(cached.action, 'already_verified');

    // P1-b: Newer host (2.38.0) 1st failing probe -> failure_pending_confirm (does NOT trigger safeMode yet)
    const failingProbe = async () => ({
      ok: false,
      status: 'broken',
      hostVersion: '2.38.0',
      cdpStatus: 'connected',
      summary: { sqliteStatus: 'pass' },
      results: [
        { id: 'dom.composer_input_box', status: 'fail' },
        { id: 'fiber.react_root_attachment', status: 'pass' },
      ],
    });
    const fail1 = await tripwireMod.runHostDriftTripwire({
      optionsFile: optsFile,
      baselineVersion: '2.36.0',
      confirmDelayMs: 20_000,
      detectHostVersionFn: async () => '2.38.0',
      probeFn: failingProbe,
      now: 3000,
    });
    assert.equal(fail1.ok, true);
    assert.equal(fail1.action, 'failure_pending_confirm');
    assert.equal(tripwireMod.readDaemonControlState(optsFile).safeMode, null);

    // Earlier than confirmDelayMs still holds pending instead of tripping immediately
    const failEarly = await tripwireMod.runHostDriftTripwire({
      optionsFile: optsFile,
      baselineVersion: '2.36.0',
      confirmDelayMs: 20_000,
      detectHostVersionFn: async () => '2.38.0',
      probeFn: failingProbe,
      now: 10_000,
    });
    assert.equal(failEarly.action, 'failure_pending_confirm');
    assert.equal(failEarly.attempts, 2);
    assert.equal(tripwireMod.readDaemonControlState(optsFile).safeMode, null);

    // 2nd confirmed failure after confirmDelayMs engages safeMode
    const fail2 = await tripwireMod.runHostDriftTripwire({
      optionsFile: optsFile,
      baselineVersion: '2.36.0',
      confirmDelayMs: 20_000,
      detectHostVersionFn: async () => '2.38.0',
      probeFn: failingProbe,
      now: 25_000,
    });
    assert.equal(fail2.ok, false);
    assert.equal(fail2.action, 'safe_mode_engaged');
    assert.deepEqual(fail2.failedContracts, ['dom.composer_input_box']);
    const ctrl = tripwireMod.readDaemonControlState(optsFile);
    assert.equal(ctrl.safeMode?.active, true);
    assert.equal(ctrl.safeMode?.hostVersion, '2.38.0');

    // P2-1: Stale `host_contract_drift` safeMode auto-clears once baseline catches up to hostVersion
    const cleared = await tripwireMod.runHostDriftTripwire({
      optionsFile: optsFile,
      baselineVersion: '2.38.0',
      detectHostVersionFn: async () => '2.38.0',
      now: 26_000,
    });
    assert.equal(cleared.action, 'cleared_within_baseline');
    assert.equal(tripwireMod.readDaemonControlState(optsFile).safeMode, null);

    // Manual safeMode is NOT auto-cleared by baseline check
    tripwireMod.setSafeModeState(
      { active: true, reason: 'manual_safe_mode', hostVersion: 'manual', failedContracts: [] },
      { optionsFile: optsFile, now: 27_000 }
    );
    const manualKept = await tripwireMod.runHostDriftTripwire({
      optionsFile: optsFile,
      baselineVersion: '2.38.0',
      detectHostVersionFn: async () => '2.38.0',
      now: 28_000,
    });
    assert.equal(manualKept.action, 'within_baseline');
    assert.equal(tripwireMod.readDaemonControlState(optsFile).safeMode?.reason, 'manual_safe_mode');

    // P2-2: `on` clears paused + safeMode and records user_override so same host is not re-probed
    const onRes = tripwireMod.setPausedState(false, {
      optionsFile: optsFile,
      overrideHostVersion: '2.39.0',
      now: 30_000,
    });
    assert.equal(onRes.paused, false);
    assert.equal(onRes.safeMode, null);
    assert.equal(onRes.lastVerifiedHostCheck?.status, 'user_override');

    const skipOverride = await tripwireMod.runHostDriftTripwire({
      optionsFile: optsFile,
      baselineVersion: '2.36.0',
      detectHostVersionFn: async () => '2.39.0',
      probeFn: async () => {
        throw new Error('user_override must suppress re-probing');
      },
      now: 31_000,
    });
    assert.equal(skipOverride.action, 'already_verified');
    assert.equal(skipOverride.status, 'user_override');

    const saved = JSON.parse(fs.readFileSync(optsFile, 'utf8'));
    assert.equal(saved.autoRelaunch, false);
    assert.equal(saved.paused, false);
    assert.equal(saved.safeMode, null);
  } finally {
    tripwireMod.resetHostDriftTripwireState();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Track A (P1-a): sync-loop hostDriftMonitor detects in-place upgrade, retries offline on CDP attach & confirms', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-lts-monitor-'));
  const optsFile = path.join(tmpDir, 'daemon-options.json');
  const tracker = new Map();
  let now = 1000;
  let hostVer = '2.36.0';
  let hostSig = '2.36.0|aaa';
  let cdpUp = false;
  let probeCalls = 0;

  try {
    const monitor = tripwireMod.createHostDriftMonitor({
      pollIntervalMs: 60_000,
      confirmDelayMs: 20_000,
      optionsFile: optsFile,
      nowFn: () => now,
      detectFingerprintFn: async () => ({ version: hostVer, sig: hostSig }),
      runTripwireFn: (args) =>
        tripwireMod.runHostDriftTripwire({
          ...args,
          baselineVersion: '2.36.0',
          failureTracker: tracker,
          detectHostVersionFn: async () => hostVer,
          probeFn: async () => {
            probeCalls += 1;
            if (!cdpUp) return { ok: false, cdpStatus: 'unreachable', summary: { sqliteStatus: 'pass' } };
            return {
              ok: false,
              status: 'broken',
              hostVersion: hostVer,
              cdpStatus: 'connected',
              summary: { sqliteStatus: 'pass' },
              results: [{ id: 'dom.composer_input_box', status: 'fail' }],
            };
          },
        }),
    });

    // Initial tick at baseline 2.36.0 -> within_baseline, 0 probes
    const t1 = await monitor.tick({ cdpReachable: false });
    assert.equal(t1.action, 'within_baseline');
    assert.equal(probeCalls, 0);

    // 10s later, same sig -> skipped (idle) without re-statting
    now += 10_000;
    const t2 = await monitor.tick({ cdpReachable: false });
    assert.equal(t2.skipped, true);

    // 60s later, AGY auto-updated in-place to 2.38.0 while CDP is still down -> defers
    now += 55_000;
    hostVer = '2.38.0';
    hostSig = '2.38.0|bbb';
    const t3 = await monitor.tick({ cdpReachable: false });
    assert.equal(t3.action, 'deferred_host_offline');
    assert.equal(probeCalls, 1);

    // 2s later, CDP attaches -> retries immediately without waiting another 60s, gets 1st failure pending confirm
    now += 2000;
    cdpUp = true;
    const t4 = await monitor.tick({ cdpReachable: true });
    assert.equal(t4.action, 'failure_pending_confirm');
    assert.equal(probeCalls, 2);
    assert.equal(tripwireMod.readDaemonControlState(optsFile).safeMode, null);

    // Before confirmDelayMs -> idle (respects backoff)
    now += 10_000;
    const t5 = await monitor.tick({ cdpReachable: true });
    assert.equal(t5.skipped, true);

    // After confirmDelayMs -> 2nd failing probe engages safeMode
    now += 12_000;
    const t6 = await monitor.tick({ cdpReachable: true });
    assert.equal(t6.action, 'safe_mode_engaged');
    assert.equal(probeCalls, 3);
    assert.equal(tripwireMod.readDaemonControlState(optsFile).safeMode?.active, true);

    // Subsequent ticks stay idle once resolved
    now += 70_000;
    const t7 = await monitor.tick({ cdpReachable: true });
    assert.equal(t7.skipped, true);
    assert.equal(probeCalls, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Track A: auto-compact-runner and prefs-bundle respect paused & safeMode hermetically', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-lts-state-'));
  try {
    const reqDir = path.join(tmpState, 'auto-compact-requests');
    fs.mkdirSync(reqDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpState, 'studio-prefs.json'),
      JSON.stringify({ schema: 2, autoCompactMode: 'auto' })
    );
    fs.writeFileSync(
      path.join(tmpState, 'daemon-options.json'),
      JSON.stringify({ safeMode: { active: true, reason: 'host_contract_drift' } })
    );

    let dispatched = 0;
    const runner = acRunnerMod.createAutoCompactRunner({
      stateDir: tmpState,
      requestsDir: reqDir,
      dispatchCompact: async () => {
        dispatched += 1;
        return { ok: true };
      },
    });
    const sweepSafe = await runner.sweep();
    assert.equal(sweepSafe.skipped, true);
    assert.equal(sweepSafe.reason, 'safe_mode');
    assert.equal(dispatched, 0);

    fs.writeFileSync(path.join(tmpState, 'daemon-options.json'), JSON.stringify({ paused: true }));
    const sweepPaused = await runner.sweep();
    assert.equal(sweepPaused.skipped, true);
    assert.equal(sweepPaused.reason, 'paused');

    // Verify prefs-bundle sets activeConfig.enabled=false and safeModeActive=true in an isolated ANTI_CLAUDE_STATE_DIR
    const userDir = path.join(tmpState, 'user');
    fs.mkdirSync(userDir, { recursive: true });
    fs.writeFileSync(path.join(userDir, 'config.json'), JSON.stringify({ enabled: true }));
    fs.writeFileSync(path.join(userDir, 'custom.css'), '');
    fs.writeFileSync(path.join(userDir, 'custom.js'), '');
    fs.writeFileSync(path.join(userDir, 'i18n.override.json'), '{}');
    fs.writeFileSync(
      path.join(tmpState, 'daemon-options.json'),
      JSON.stringify({ paused: false, safeMode: { active: true, reason: 'test' } })
    );

    const prefsProbeOut = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { rebuildBundleIfNeeded, getActiveConfig } from ${JSON.stringify(
          pathToFileURL(path.join(REPO, 'core', 'daemon', 'prefs-bundle.mjs')).href
        )};
         rebuildBundleIfNeeded();
         console.log(JSON.stringify(getActiveConfig()));`,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, ANTI_CLAUDE_STATE_DIR: tmpState },
      }
    );
    const activeCfg = JSON.parse(prefsProbeOut.trim().split('\n').pop());
    assert.equal(activeCfg.enabled, false);
    assert.equal(activeCfg.safeModeActive, true);
    assert.equal(activeCfg.paused, false);
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('Track B: canonical proto-wire decoder matches standalone plugin hooks (drift guard)', async () => {
  const nestedSub = encodeField(2, 2, 'read_file');
  const goldenBuf = Buffer.concat([
    encodeField(1, 0, 42),
    encodeField(2, 0, 123456),
    encodeField(3, 0, (1n << 55n) + 7n),
    encodeField(4, 1, Buffer.alloc(8, 0xaa)),
    encodeField(5, 2, 'parent-cid-1234'),
    encodeField(6, 2, nestedSub),
    encodeField(7, 5, Buffer.alloc(4, 0x55)),
    encodeField(8, 0, 10),
    encodeField(8, 0, 20),
  ]);

  const multi = protoMod.parseProtoFields(goldenBuf);
  assert.deepEqual(multi.get(8), [10, 20]);
  assert.equal(protoMod.readUtf8(multi.get(5)?.[0]), 'parent-cid-1234');
  assert.equal(protoMod.getSafeCid('  conv-123_abc.def '), 'conv-123_abc.def');
  assert.equal(protoMod.getSafeCid('../bad'), '');

  // Truncated wireType 1 / 2 / 5 buffers must never throw or overshoot
  const truncatedCases = [
    Buffer.alloc(0),
    Buffer.concat([encodeVarint((1 << 3) | 1), Buffer.from([1, 2, 3])]),
    Buffer.concat([encodeVarint((2 << 3) | 5), Buffer.from([1, 2])]),
    Buffer.concat([encodeVarint((3 << 3) | 2), encodeVarint(999), Buffer.from('short')]),
    Buffer.concat([goldenBuf, encodeVarint((9 << 3) | 1), Buffer.from([0x11, 0x22])]),
  ];

  const anchorParse = extractStandaloneProtoDecoder('studio/plugin/maga-anchors/hooks/anchor-guard.mjs');
  const { parseProtoFieldsLast: gateParse } = await import(
    pathToFileURL(path.join(REPO, 'studio', 'plugin', 'maga-opus-gate', 'hooks', 'lib', 'core.gen.mjs')).href
  );

  for (const buf of [goldenBuf, ...truncatedCases]) {
    const canonical = normalizeProtoMap(protoMod.parseProtoFieldsLast(buf));
    assert.deepEqual(normalizeProtoMap(anchorParse(buf)), canonical, 'anchor-guard parseProtoFields drifted');
    assert.deepEqual(normalizeProtoMap(gateParse(buf)), canonical, 'gate-check core.gen parseProtoFieldsLast drifted');
  }
});
