import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  discoverPluginPulseSpecs,
  inspectPluginPulses,
} from '../studio/plugin-pulse.mjs';
import {
  recordSessionPulseAndHeartbeat,
  recordAnchorAdoptionCall,
} from '../studio/plugin/maga-anchors/hooks/lib/pulse-adoption.mjs';
import {
  ACCEPTANCE_CONFIG_REL_PATH,
  loadAcceptanceConfig,
  compileAcceptanceProbePatterns,
} from '../core/shared/acceptance-config.mjs';
import { buildEvidenceReceipt, formatReceiptMarkdown, sanitizeReceiptForRemote } from '../studio/daemon/receipt-service.mjs';
import { auditTestDiffAntiCheat } from '../studio/daemon/test-anticheat.mjs';
import { runShadowCorpusE2E } from '../studio/shadow-e2e.mjs';
import {
  SCENARIOS,
  inspectTriggerSurface,
  runOrganicTriggerProbe,
  validateUnnamedPrompt,
} from '../studio/probe-organic-trigger.mjs';
import { evaluate as evaluatePlanLicense } from '../studio/plugin/maga-opus-gate/hooks/roles/plan-license.mjs';
import { buildOpusHandoffBrief } from '../studio/daemon/opus-gate-service.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function makeTempDir(t, prefix) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initTempGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['-C', repoDir, 'init', '-b', 'main'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'index.mjs'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', 'index.mjs'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' });
}

test('Phase 2: all 7 managed plugin manifests declare extensions["dev.agy-studio"].pulse cleanly', () => {
  const discovered = discoverPluginPulseSpecs(path.join(REPO_ROOT, 'studio', 'plugin'));
  assert.equal(discovered.declaredCount, 7);
  assert.equal(discovered.statelessCount, 4);
  const byName = new Map(discovered.specs.map((s) => [s.name, s]));
  assert.equal(byName.get('maga-opus-gate')?.mode, 'always');
  assert.equal(byName.get('maga-anchors')?.mode, 'always');
  assert.equal(byName.get('maga-auto-compact')?.mode, 'conditional');
  assert.equal(byName.get('maga-anchors')?.adoptionMetric?.toolName, 'anchor_record');
  assert.equal(byName.get('maga-anchors')?.adoptionMetric?.file, '_adoption.json');
});

test('Phase 2: pulse-adoption heartbeat + organic adoption alert transitions without failing pulse ok', (t) => {
  const root = makeTempDir(t, 'agy-p2-pulse-');
  const pluginsDir = path.join(root, 'plugins');
  const dataDir = path.join(root, 'plugin_data');
  const anchorsPluginDir = path.join(pluginsDir, 'maga-anchors');
  const opusPluginDir = path.join(pluginsDir, 'maga-opus-gate');
  fs.mkdirSync(anchorsPluginDir, { recursive: true });
  fs.mkdirSync(opusPluginDir, { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'maga-anchors'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'maga-opus-gate'), { recursive: true });

  fs.copyFileSync(
    path.join(REPO_ROOT, 'studio', 'plugin', 'maga-anchors', 'plugin.json'),
    path.join(anchorsPluginDir, 'plugin.json')
  );
  fs.copyFileSync(
    path.join(REPO_ROOT, 'studio', 'plugin', 'maga-opus-gate', 'plugin.json'),
    path.join(opusPluginDir, 'plugin.json')
  );
  fs.writeFileSync(path.join(dataDir, 'maga-opus-gate', 'sess-1.json'), '{"ok":true}\n', 'utf8');

  const now = Date.now() + 60_000;
  const anchorPaths = { pluginDataDir: path.join(dataDir, 'maga-anchors') };

  // Record 5 distinct parent sessions with 0 anchor_record calls -> triggers zero_adoption_alert warning (non-blocking)
  for (let i = 1; i <= 5; i += 1) {
    const r = recordSessionPulseAndHeartbeat(anchorPaths, `sess-${i}`, { now: now + i * 1000, manifestMtimeMs: now - 5000 });
    assert.equal(r.written, true);
  }
  // Same session within 5m without fresh deploy is throttled (no disk write)
  const throttled = recordSessionPulseAndHeartbeat(anchorPaths, 'sess-5', { now: now + 10_000, manifestMtimeMs: now - 5000 });
  assert.equal(throttled.written, false);
  // Fresh deploy manifest mtime forces immediate heartbeat write
  const postDeploy = recordSessionPulseAndHeartbeat(anchorPaths, 'sess-5', { now: now + 15_000, manifestMtimeMs: now + 14_000 });
  assert.equal(postDeploy.written, true);

  const beforeCall = inspectPluginPulses({ pluginsDir, pluginDataDir: dataDir, now: now + 20_000 });
  assert.equal(beforeCall.ok, true);
  const anchorsBefore = beforeCall.plugins.find((p) => p.name === 'maga-anchors');
  assert.equal(anchorsBefore?.adoption?.sessions, 5);
  assert.equal(anchorsBefore?.adoption?.calls, 0);
  assert.equal(anchorsBefore?.adoption?.status, 'zero_adoption_alert');
  assert.ok(beforeCall.warnings.some((w) => w.includes('plugin_zero_adoption(maga-anchors:anchor_record,sessions=5)')));

  // Organic call transitions status to adopted and clears alert
  const callRes = recordAnchorAdoptionCall(anchorPaths, 'sess-5', { now: now + 25_000 });
  assert.equal(callRes.written, true);
  assert.equal(callRes.data.calls, 1);

  const afterCall = inspectPluginPulses({ pluginsDir, pluginDataDir: dataDir, now: now + 30_000 });
  const anchorsAfter = afterCall.plugins.find((p) => p.name === 'maga-anchors');
  assert.equal(anchorsAfter?.adoption?.status, 'adopted');
  assert.equal(anchorsAfter?.adoption?.calls, 1);
  assert.equal(afterCall.warnings.some((w) => w.includes('plugin_zero_adoption')), false);
});

test('Phase 2: acceptance-config fail-soft loading, ReDoS guard, and receipt deploy-relative freshness', async (t) => {
  const root = makeTempDir(t, 'agy-p2-accept-');
  const repoDir = path.join(root, 'repo');
  const brainDir = path.join(root, 'brain');
  const stateDir = path.join(root, 'state');
  initTempGitRepo(repoDir);

  assert.equal(ACCEPTANCE_CONFIG_REL_PATH, '.agents/acceptance.json');
  const missing = loadAcceptanceConfig(repoDir);
  assert.equal(missing.present, false);
  assert.equal(missing.error, null);

  fs.mkdirSync(path.join(repoDir, '.agents'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, '.agents', 'acceptance.json'),
    JSON.stringify({
      schema: 1,
      probes: [{ id: 'mini-val', kind: 'eval', command: 'python scripts/mini_val.py', when: 'before_claim' }],
      probeCommandPatterns: ['^python3?\\s+scripts/mini_val\\.py\\b', '(a+)+$'],
      observationArtifacts: { requireFreshSinceDeploy: true, patterns: ['scratch/*.json'] },
    }),
    'utf8'
  );
  const loaded = loadAcceptanceConfig(repoDir);
  assert.equal(loaded.present, true);
  assert.equal(loaded.probes.length, 1);
  // Nested quantifier ReDoS pattern is stripped
  assert.deepEqual(loaded.probeCommandPatterns, ['^python3?\\s+scripts/mini_val\\.py\\b']);
  const compiled = compileAcceptanceProbePatterns(loaded);
  assert.equal(compiled.length, 1);
  assert.equal(compiled[0].test('python scripts/mini_val.py --seed 1'), true);

  // Build receipt with pre-deploy probe -> stale_pre_deploy
  const cid = 'conv-p2-obs-1';
  const logDir = path.join(brainDir, cid, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const tProbe = Date.parse('2026-12-11T01:00:00Z');
  const tDeployAfter = Date.parse('2026-12-11T01:05:00Z');
  const tDeployBefore = Date.parse('2026-12-11T00:55:00Z');
  const rows = [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      created_at: new Date(tProbe - 1000).toISOString(),
      tool_calls: [{ id: 'tc1', name: 'run_command', args: { CommandLine: 'python scripts/mini_val.py', Cwd: repoDir } }],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      source: 'MODEL',
      status: 'DONE',
      tool_call_id: 'tc1',
      content: `Created At: ${new Date(tProbe - 500).toISOString()}\nCompleted At: ${new Date(tProbe).toISOString()}\nCommand exited with code 0.\nOK`,
    },
  ];
  fs.writeFileSync(path.join(logDir, 'transcript_full.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  const staleReceipt = await buildEvidenceReceipt(
    { cid, repoRoot: repoDir, worktreePath: repoDir },
    { allowUnregistered: true, brainDir, stateDir, deployedAt: tDeployAfter }
  );
  assert.equal(staleReceipt.ok, true);
  assert.equal(staleReceipt.observation.acceptanceConfigPresent, true);
  assert.equal(staleReceipt.observation.passedProbeRuns, 1);
  assert.equal(staleReceipt.observation.freshSinceDeploy, false);
  assert.equal(staleReceipt.observation.status, 'stale_pre_deploy');
  assert.ok(staleReceipt.warnings.includes('observation_stale_before_deploy'));

  const freshReceipt = await buildEvidenceReceipt(
    { cid, repoRoot: repoDir, worktreePath: repoDir },
    { allowUnregistered: true, brainDir, stateDir, deployedAt: tDeployBefore }
  );
  assert.equal(freshReceipt.observation.freshSinceDeploy, true);
  assert.equal(freshReceipt.observation.status, 'fresh_observed');

  const remote = sanitizeReceiptForRemote(freshReceipt);
  assert.equal(remote.observation.status, 'fresh_observed');
  const md = formatReceiptMarkdown(freshReceipt, { lang: 'en' });
  assert.ok(md.includes('fresh_observed'));
  assert.equal(md.includes('assertions)'), false);
});

test('Phase 2: test-anticheat demotes clean assertion reduction to advisory while keeping hard guards', () => {
  const cleanConsolidationDiff = [
    'diff --git a/test/sample.test.mjs b/test/sample.test.mjs',
    '--- a/test/sample.test.mjs',
    '+++ b/test/sample.test.mjs',
    '@@ -1,4 +1,3 @@',
    " test('works', () => {",
    '-  assert.strictEqual(out.a, 1);',
    '-  assert.strictEqual(out.b, 2);',
    '+  assert.deepStrictEqual(out, { a: 1, b: 2 });',
    ' });',
  ].join('\n');

  const res = auditTestDiffAntiCheat(cleanConsolidationDiff);
  assert.equal(res.passed, true);
  assert.equal(res.violations.length, 0);
  assert.ok(res.advisories.some((a) => a.code === 'assertion_count_decreased'));

  const strict = auditTestDiffAntiCheat(cleanConsolidationDiff, { strictAssertionCount: true });
  assert.equal(strict.passed, false);
  assert.ok(strict.violations.some((v) => v.code === 'assertion_count_decreased'));

  // Opus P2-1 regression: removing regex `.test(` lines never triggers `js_test_deleted`
  const regexDotTestDiff = [
    'diff --git a/test/regex.test.mjs b/test/regex.test.mjs',
    '--- a/test/regex.test.mjs',
    '+++ b/test/regex.test.mjs',
    '@@ -1,4 +1,3 @@',
    " test('regex', () => {",
    '-  assert.ok(/foo/.test(out));',
    '-  assert.ok(/bar/.test(out));',
    '+  assert.match(out, /foo.*bar/);',
    ' });',
  ].join('\n');
  const dotTestRes = auditTestDiffAntiCheat(regexDotTestDiff);
  assert.equal(dotTestRes.passed, true);
  assert.equal(dotTestRes.violations.length, 0);

  // Moving a test case between files nets to zero removals -> passes cleanly
  const movedTestDiff = [
    'diff --git a/test/a.test.mjs b/test/a.test.mjs',
    '--- a/test/a.test.mjs',
    '+++ b/test/a.test.mjs',
    '@@ -1,3 +1,0 @@',
    "-test('moved', () => {",
    '-  assert.strictEqual(1, 1);',
    '-});',
    'diff --git a/test/b.test.mjs b/test/b.test.mjs',
    '--- a/test/b.test.mjs',
    '+++ b/test/b.test.mjs',
    '@@ -0,0 +1,3 @@',
    "+test('moved', () => {",
    '+  assert.strictEqual(1, 1);',
    '+});',
  ].join('\n');
  const movedRes = auditTestDiffAntiCheat(movedTestDiff);
  assert.equal(movedRes.passed, true);
});

test('Phase 2 Opus P1/P2 regressions: scratch-only artifact is artifact_only (never fresh_observed), idle doctor warns instead of failing, and deploy-meta advances heartbeat', async (t) => {
  const root = makeTempDir(t, 'agy-p2-opus-fix-');
  const repoDir = path.join(root, 'repo');
  const brainDir = path.join(root, 'brain');
  const stateDir = path.join(root, 'state');
  initTempGitRepo(repoDir);

  // 1) Scratch JSON without a probe command -> artifact_only (NOT fresh_observed), even after >64 noise files
  const cid = 'conv-p2-scratch-only';
  const scratchDir = path.join(brainDir, cid, 'scratch');
  fs.mkdirSync(scratchDir, { recursive: true });
  for (let i = 0; i < 70; i += 1) {
    fs.writeFileSync(path.join(scratchDir, `aaa-${String(i).padStart(3, '0')}.txt`), 'note\n', 'utf8');
  }
  fs.writeFileSync(path.join(scratchDir, 'zzz-notes.json'), '{"note":true}\n', 'utf8');

  const scratchOnlyReceipt = await buildEvidenceReceipt(
    { cid, repoRoot: repoDir, worktreePath: repoDir },
    { allowUnregistered: true, brainDir, stateDir, deployedAt: 0 }
  );
  assert.equal(scratchOnlyReceipt.ok, true);
  assert.equal(scratchOnlyReceipt.observation.status, 'artifact_only');
  assert.equal(scratchOnlyReceipt.observation.matchedArtifactsCount, 0);
  const md = formatReceiptMarkdown(scratchOnlyReceipt, { lang: 'en' });
  assert.ok(md.includes('artifact_only'));
  assert.equal(md.includes('Fresh Observed'), false);

  // 2) deploy-meta.json deployedAt triggers fresh heartbeat even if hooks.json mtime is older, and leaves no lockfile
  const pluginDataDir = path.join(root, 'plugin_data', 'maga-anchors');
  fs.mkdirSync(stateDir, { recursive: true });
  const now = Date.now() + 120_000;
  const r1 = recordSessionPulseAndHeartbeat({ pluginDataDir, stateDir }, 'sess-lock-1', { now, manifestMtimeMs: now - 5000 });
  assert.equal(r1.written, true);
  fs.writeFileSync(path.join(stateDir, 'deploy-meta.json'), JSON.stringify({ deployedAt: now + 10_000 }), 'utf8');
  const r2 = recordSessionPulseAndHeartbeat({ pluginDataDir, stateDir }, 'sess-lock-1', { now: now + 15_000, manifestMtimeMs: now - 5000 });
  assert.equal(r2.written, true);
  assert.equal(fs.existsSync(path.join(pluginDataDir, '_adoption.lock')), false);

  // 3) strictSharedModeOverdue: false (doctor mode) warns instead of failing on idle post-deploy host
  const pluginsDir = path.join(root, 'plugins');
  fs.mkdirSync(path.join(pluginsDir, 'maga-anchors'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'studio', 'plugin', 'maga-anchors', 'plugin.json'), path.join(pluginsDir, 'maga-anchors', 'plugin.json'));
  const tOld = Date.now() - 48 * 3600 * 1000;
  const tDeploy = Date.now() - 36 * 3600 * 1000;
  const dataRoot = path.join(root, 'p2_data');
  fs.mkdirSync(path.join(dataRoot, 'maga-anchors'), { recursive: true });
  const oldFile = path.join(dataRoot, 'maga-anchors', 's1.json');
  fs.writeFileSync(oldFile, '{}\n', 'utf8');
  fs.utimesSync(oldFile, new Date(tOld), new Date(tOld));
  const doctorPulse = inspectPluginPulses({
    pluginsDir,
    pluginDataDir: dataRoot,
    deployedAt: tDeploy,
    requireFreshSinceDeploy: false,
    strictSharedModeOverdue: false,
  });
  assert.equal(doctorPulse.ok, true);
  assert.ok(doctorPulse.warnings.some((w) => w.includes('unconfirmed_since_deploy')));
});

test('Phase 2: shadow-e2e handles empty-corpus, catches legacy .edges drift, stays read-only, and leaks zero CoT', async (t) => {
  const emptyRes = await runShadowCorpusE2E({ emptyCorpus: true });
  assert.equal(emptyRes.ok, true);
  assert.equal(emptyRes.mode, 'empty_corpus');

  const root = makeTempDir(t, 'agy-p2-shadow-');
  const stateDir = path.join(root, 'anti-claude');
  const brainDir = path.join(root, 'brain');
  const pluginDataDir = path.join(root, 'plugin_data');
  fs.mkdirSync(path.join(stateDir, 'lineage-v4'), { recursive: true });
  fs.mkdirSync(path.join(stateDir, 'evolution'), { recursive: true });
  fs.mkdirSync(path.join(pluginDataDir, 'maga-anchors'), { recursive: true });

  const cid = 'conv-shadow-1';
  fs.writeFileSync(
    path.join(stateDir, 'lineage-v4', `${cid}--none.json`),
    JSON.stringify({ schema: 4, cid, rootCid: cid, tipCid: cid, storageKey: `${cid}--none`, v4Items: [] }),
    'utf8'
  );
  const logDir = path.join(brainDir, cid, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const COT_SECRET = 'NEVER_LEAK_SHADOW_COT_999';
  fs.writeFileSync(
    path.join(logDir, 'transcript_full.jsonl'),
    `${JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      thinking: COT_SECRET,
      tool_calls: [{ id: 't1', name: 'mcp_maga-anchors_maga-anchors_anchor_record', args: { kind: 'user_veto' } }],
    })}\n`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(pluginDataDir, 'maga-anchors', '_adoption.json'),
    JSON.stringify({ schema: 1, toolName: 'anchor_record', calls: 1, sessions: 2, recentSessionIds: [cid] }),
    'utf8'
  );

  // 1) Broken legacy `.edges` shape is explicitly caught
  const lineagePath = path.join(stateDir, 'handoff-lineage.json');
  fs.writeFileSync(lineagePath, JSON.stringify({ edges: [{ from: 'a', to: 'b' }] }), 'utf8');
  const broken = await runShadowCorpusE2E({ antigravityDir: root, stateDir, brainDir, pluginDataDir, sampleSessions: 5 });
  assert.equal(broken.ok, false);
  assert.ok(broken.failures.some((f) => /edges|byTo|byFrom/i.test(f)));

  // 2) Valid `{ byTo, byFrom }` passes read-only with zero CoT leak and atomic --out write
  fs.writeFileSync(
    lineagePath,
    JSON.stringify({
      schema: 1,
      byTo: { 'conv-child-0001': { fromCid: 'conv-root-0001', title: 'Child', ts: Date.now() } },
      byFrom: { 'conv-root-0001': [{ toCid: 'conv-child-0001', title: 'Child', ts: Date.now() }] },
    }),
    'utf8'
  );
  const beforeMtime = fs.statSync(lineagePath).mtimeMs;
  const outPath = path.join(root, 'scratch', 'shadow-out.json');
  const healthy = await runShadowCorpusE2E({
    antigravityDir: root,
    stateDir,
    brainDir,
    pluginDataDir,
    sampleSessions: 5,
    outPath,
  });
  assert.equal(healthy.ok, true);
  assert.equal(healthy.checks.charters.scannedCount, 1);
  assert.equal(healthy.checks.charters.viewModelOkCount, 1);
  assert.equal(fs.statSync(lineagePath).mtimeMs, beforeMtime);
  assert.equal(fs.existsSync(outPath), true);
  assert.equal(JSON.stringify(healthy).includes(COT_SECRET), false);
});

test('Phase 2: probe-organic-trigger dry-run validates prompt hygiene, trigger surface, and rejects disallowed live models', async (t) => {
  for (const scenario of Object.values(SCENARIOS)) {
    const hygiene = validateUnnamedPrompt(scenario);
    assert.equal(hygiene.ok, true, `Scenario ${scenario.id} leaked forbidden terms: ${hygiene.leakedTerms.join(',')}`);
  }
  const leaked = validateUnnamedPrompt({ id: 'bad', targetTool: 'anchor_record', prompt: 'Please call anchor_record now.' });
  assert.equal(leaked.ok, false);

  const root = makeTempDir(t, 'agy-p2-organic-');
  const pluginsDir = path.join(root, 'plugins');
  const pDir = path.join(pluginsDir, 'maga-anchors');
  fs.mkdirSync(path.join(pDir, 'rules'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'studio', 'plugin', 'maga-anchors', 'plugin.json'), path.join(pDir, 'plugin.json'));
  fs.copyFileSync(path.join(REPO_ROOT, 'studio', 'plugin', 'maga-anchors', 'hooks.json'), path.join(pDir, 'hooks.json'));
  fs.copyFileSync(path.join(REPO_ROOT, 'studio', 'plugin', 'maga-anchors', 'mcp_config.json'), path.join(pDir, 'mcp_config.json'));
  fs.copyFileSync(path.join(REPO_ROOT, 'studio', 'plugin', 'maga-anchors', 'rules', 'AGENTS.md'), path.join(pDir, 'rules', 'AGENTS.md'));

  const surface = inspectTriggerSurface({ pluginsDir });
  assert.equal(surface.ok, true);
  assert.equal(surface.anchorRecordEager, true);

  const dryRes = await runOrganicTriggerProbe({ scenario: 'anchor-veto', live: false, pluginsDir });
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.mode, 'dry_run');

  const badModelPro = await runOrganicTriggerProbe({ scenario: 'anchor-veto', live: true, model: 'pro', pluginsDir });
  assert.equal(badModelPro.ok, false);
  const badModelOpus = await runOrganicTriggerProbe({ scenario: 'anchor-veto', live: true, model: 'claude-opus-5-5-high', pluginsDir });
  assert.equal(badModelOpus.ok, false);
});

test('Phase 2: plan-license & opus-gate prompts nudge observable ACs and assumption falsification without regex format rejection', async (t) => {
  const root = makeTempDir(t, 'agy-p2-gate-');
  const planText = `# Architecture Refactor\n${Array.from({ length: 12 }, (_, i) => `- Step ${i + 1}: update module ${i + 1} across daemon and hooks\n`).join('')}`;
  const res = evaluatePlanLicense('PreToolUse', {
    toolName: 'exit_plan_mode',
    args: { plan: planText },
    payload: { cwd: root },
    fleetActive: true,
    opusReviewEnabled: true,
    prefs: {
      opusGateMode: 'auto',
      opusGateCheckpoints: { plan: true },
      opusGateMaxAutoPerSession: 3,
      opusGateModel: 'opus',
      opusGateMinQuota5hPct: 20,
      opusGateMinQuotaWeeklyPct: 15,
    },
    conv: { execEpoch: 1, exitPlanCalls: 0, autoCalls: 0, planFiles: [], touchedAbsFiles: [] },
    hadLog: false,
    convFile: path.join(root, 'conv.json'),
    touchLogFile: path.join(root, 'touch.log'),
    pluginDataDir: path.join(root, 'data'),
    proposalsDir: path.join(root, 'props'),
    cid: 'conv-p2-plan-1',
    quota: { claude5hPct: 80, claudeWeeklyPct: 60 },
    now: Date.now(),
    repoPolicy: null,
  });
  assert.equal(res?.decision, 'deny');
  assert.match(res.reason, /<=3|user-observable/i);
  assert.match(res.reason, /boundary assumption/i);

  const promptRes = await buildOpusHandoffBrief(
    { kind: 'risk', worktreeRoot: root, reason: 'Check high-risk changes' },
    { stateDir: path.join(root, 'state'), quotaState: { claude: { weeklyRemainingPct: 60 } } }
  );
  assert.equal(promptRes.ok, true);
  assert.match(promptRes.swarmPrompt, /falsify|assumption/i);
  assert.match(promptRes.swarmPrompt, /live observation|probe/i);
});
