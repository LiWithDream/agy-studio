import test from 'node:test';
import { deepEqual, equal, ok, match, notEqual } from 'node:assert/strict';
import fs from 'node:fs';
import path, { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { discoverPluginPulseSpecs, inspectPluginPulses } from '../../studio/plugin-pulse.mjs';
import { evaluateHookEvent as evaluateAnchorHookEvent } from '../../studio/plugin/maga-anchors/hooks/anchor-guard.mjs';
import { ACCEPTANCE_CONFIG_REL_PATH, loadAcceptanceConfig, compileAcceptanceProbePatterns } from '../../core/shared/acceptance-config.mjs';
import { analyzeShellCommand, buildEvidenceReceipt, formatReceiptMarkdown, sanitizeReceiptForRemote } from '../../core/daemon/services/receipt-service.mjs';
import { parseTranscriptEvidence } from '../../core/daemon/services/receipt-transcript.mjs';
import { auditTestDiffAntiCheat } from '../../core/daemon/services/test-anticheat.mjs';
import { runShadowCorpusE2E } from '../../studio/shadow-e2e.mjs';
import { SCENARIOS, inspectTriggerSurface, runOrganicTriggerProbe, validateUnnamedPrompt } from '../../studio/probe-organic-trigger.mjs';
import { evaluate as evaluatePlanLicense } from '../../studio/plugin/maga-opus-gate/hooks/roles/plan-license.mjs';
import { JSDOM } from 'jsdom';
import { makeTempDir as fixtureDir } from '../helpers/tmp.mjs';
import { makeTmpDir as makeTempDir } from '../helpers/git.mjs';

const ensureDir = dir => fs.mkdirSync(dir, { recursive: true });
const writeJson = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
function expectFields(actual, expected) { for (const [key, value] of Object.entries(expected)) deepEqual(actual[key], value, key); }
const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
function initTempGitRepo(repoDir) {
  ensureDir(repoDir); execFileSync('git', ['-C', repoDir, 'init', '-b', 'main'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' }); fs.writeFileSync(join(repoDir, 'index.mjs'), 'export const v = 1;\n');
  execFileSync('git', ['-C', repoDir, 'add', 'index.mjs'], { stdio: 'ignore' }); execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' });
}

function buildUnifiedDiff(relPath, removedLines = [], addedLines = [], { deletedFile = false } = {}) {
  const bHeader = deletedFile ? '/dev/null' : `b/${relPath}`;
  return [`diff --git a/${relPath} b/${relPath}`, `--- a/${relPath}`, `+++ ${bHeader}`, `@@ -1,${removedLines.length + 1} +1,${addedLines.length + 1} @@`,
    ' # ctx', ...removedLines.map((l) => `-${l}`), ...addedLines.map((l) => `+${l}`)].join('\n');
}
const { DEFAULT_STUDIO_PREFS, sanitizeStudioPrefs } = await import('../../core/daemon/prefs-bundle.mjs');
const { renderL2Automation } = await import('../../desktop/modules/settings/views.mjs');
const { buildOpusScalpelBrief, checkOpusBudget } = await import('../../core/daemon/services/opus-budget.mjs');
const { evaluateHookEvent, evaluatePreflight } = await import('../../studio/plugin/maga-opus-gate/hooks/gate-check.mjs');
const { buildOpusHandoffBrief, getOpusGateStatus, normalizeReviewerModel: normalizeServiceReviewerModel, resolveCheckpointReviewer,
  saveQuotaState } = await import('../../core/daemon/services/opus-gate-service.mjs');
function makeTempWorkspace(prefix = 'agy-pw-') {
  const root = fixtureDir(prefix), stateDir = join(root, 'state'), pluginsDir = join(root, 'plugins');
  const pluginDataDir = join(root, 'plugin-data'), proposalsDir = join(stateDir, 'opus-gate-proposals');
  const brainDir = join(root, 'brain'), convDir = join(root, 'conversations'); ensureDir(stateDir); ensureDir(pluginsDir); ensureDir(pluginDataDir);
  ensureDir(proposalsDir); ensureDir(brainDir); ensureDir(convDir);
  return { root, stateDir, pluginsDir, pluginDataDir, proposalsDir, brainDir, convDir, studioPrefsFile: join(stateDir, 'studio-prefs.json'), quotaStateFile: join(
    stateDir, 'quota-state.json'), cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function initGitRepo(repoDir) {
  ensureDir(repoDir); execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' }); ensureDir(join(repoDir, 'test'));
  fs.writeFileSync(join(repoDir, 'app.mjs'), 'export const val = 1;\n');
  fs.writeFileSync(join(repoDir, 'test', 'app.test.mjs'), "import assert from 'node:assert/strict';\nimport test from 'node:test';\ntest('ok', () => { assert.strictEqual(1, 1); });\n");
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' }); execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
}

test('all 9 managed plugin manifests declare extensions["dev.agy-studio"].pulse cleanly', () => {
  const discovered = discoverPluginPulseSpecs(join(REPO_ROOT, 'studio', 'plugin')); expectFields(discovered, { declaredCount: 9, statelessCount: 6 });
  const byName = new Map(discovered.specs.map((s) => [s.name, s])); equal(byName.get('maga-opus-gate')?.mode, 'always');
  equal(byName.get('maga-anchors')?.mode, 'always'); equal(byName.get('maga-auto-compact')?.mode, 'conditional');
  equal(byName.get('maga-anchors')?.adoptionMetric?.toolName, 'anchor'); equal(byName.get('maga-anchors')?.adoptionMetric?.file, '_adoption.json');
});

test('pulse-adoption heartbeat + organic adoption alert transitions without failing pulse ok', (t) => {
  const root = makeTempDir(t, 'agy-p2-pulse-'), pluginsDir = join(root, 'plugins'), dataDir = join(root, 'plugin_data');
  const anchorsPluginDir = join(pluginsDir, 'maga-anchors'), opusPluginDir = join(pluginsDir, 'maga-opus-gate'); ensureDir(anchorsPluginDir);
  ensureDir(opusPluginDir); ensureDir(join(dataDir, 'maga-anchors')); ensureDir(join(dataDir, 'maga-opus-gate'));
  fs.copyFileSync(join(REPO_ROOT, 'studio', 'plugin', 'maga-anchors', 'plugin.json'), join(anchorsPluginDir, 'plugin.json'));
  fs.copyFileSync(join(REPO_ROOT, 'studio', 'plugin', 'maga-opus-gate', 'plugin.json'), join(opusPluginDir, 'plugin.json'));
  fs.writeFileSync(join(dataDir, 'maga-opus-gate', 'sess-1.json'), '{"ok":true}\n');
  const now = Date.now() + 60_000, anchorsDataDir = join(dataDir, 'maga-anchors');
  writeJson(join(anchorsDataDir, '_adoption.json'), { calls: 0, sessions: 5, sessionIds: ['s1', 's2', 's3', 's4', 's5'], toolName: 'anchor' });
  fs.writeFileSync(join(anchorsDataDir, 's5.json'), '{"ok":true}\n');
  const beforeCall = inspectPluginPulses({ pluginsDir, pluginDataDir: dataDir, now: now + 20_000 }); equal(beforeCall.ok, true);
  const anchorsBefore = beforeCall.plugins.find((p) => p.name === 'maga-anchors');
  expectFields(anchorsBefore?.adoption, { sessions: 5, calls: 0, status: 'zero_adoption_alert' });
  ok(beforeCall.warnings.some((w) => w.includes('plugin_zero_adoption(maga-anchors:anchor,sessions=5)')));
  evaluateAnchorHookEvent({ hookEventName: 'PostToolUse', conversationId: 'sess-5', cwd: root, toolCall: { name: 'mcp_maga-anchors_maga-anchors_anchor', args: {
    kind: 'veto', text: 'Keep Pure-DOM invariants.' } }, toolResult: {
    output: '{"ok":true,"anchorId":"anc-1","kind":"veto","text":"Keep Pure-DOM invariants."}' } }, { antigravityDir: root, stateDir: join(root, 'state'),
    pluginDataDir: anchorsDataDir, now: now + 25_000 });
  const afterCall = inspectPluginPulses({ pluginsDir, pluginDataDir: dataDir, now: now + 30_000 });
  const anchorsAfter = afterCall.plugins.find((p) => p.name === 'maga-anchors'); expectFields(anchorsAfter?.adoption, { status: 'adopted', calls: 1 });
  equal(afterCall.warnings.some((w) => w.includes('plugin_zero_adoption')), false);
});

test('acceptance-config fail-soft loading, ReDoS guard, and receipt deploy-relative freshness', async (t) => {
  const root = makeTempDir(t, 'agy-p2-accept-'), repoDir = join(root, 'repo'), brainDir = join(root, 'brain');
  const stateDir = join(root, 'state'); initTempGitRepo(repoDir); equal(ACCEPTANCE_CONFIG_REL_PATH, '.agents/acceptance.json');
  const missing = loadAcceptanceConfig(repoDir); expectFields(missing, { present: false, error: null }); ensureDir(join(repoDir, '.agents'));
  writeJson(join(repoDir, '.agents', 'acceptance.json'), { schema: 1, probes: [{ id: 'mini-val', kind: 'eval', command: 'python scripts/mini_val.py',
    when: 'before_claim' }], probeCommandPatterns: ['^python3?\\s+scripts/mini_val\\.py\\b', '(a+)+$'], observationArtifacts: { requireFreshSinceDeploy: true,
    patterns: ['scratch/*.json'] } });
  const loaded = loadAcceptanceConfig(repoDir); equal(loaded.present, true); equal(loaded.probes.length, 1);
  deepEqual(loaded.probeCommandPatterns, ['^python3?\\s+scripts/mini_val\\.py\\b']);
  const compiled = compileAcceptanceProbePatterns(loaded); equal(compiled.length, 1); equal(compiled[0].test('python scripts/mini_val.py --seed 1'), true);
  const cid = 'conv-p2-obs-1', logDir = join(brainDir, cid, '.system_generated', 'logs'); ensureDir(logDir);
  const tProbe = Date.parse('2026-12-11T01:00:00Z'), tDeployAfter = Date.parse('2026-12-11T01:05:00Z');
  const tDeployBefore = Date.parse('2026-12-11T00:55:00Z');
  const rows = [{ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: new Date(tProbe - 1000).toISOString(), tool_calls: [{
    id: 'tc1', name: 'run_command', args: { CommandLine: 'python scripts/mini_val.py', Cwd: repoDir } }] }, { step_index: 2, type: 'GENERIC', source: 'MODEL',
    status: 'DONE', tool_call_id: 'tc1', content: `Created At: ${new Date(tProbe - 500).toISOString()}\nCompleted At: ${new Date(tProbe).toISOString()}\nCommand exited with code 0.\nOK` }];
  fs.writeFileSync(join(logDir, 'transcript_full.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const staleReceipt = await buildEvidenceReceipt({ cid, repoRoot: repoDir, worktreePath: repoDir }, { allowUnregistered: true, brainDir, stateDir,
    deployedAt: tDeployAfter });
  equal(staleReceipt.ok, true);
  expectFields(staleReceipt.observation, { acceptanceConfigPresent: true, passedProbeRuns: 1, freshSinceDeploy: false, status: 'stale_pre_deploy' });
  ok(staleReceipt.warnings.includes('observation_stale_before_deploy'));
  const freshReceipt = await buildEvidenceReceipt({ cid, repoRoot: repoDir, worktreePath: repoDir }, { allowUnregistered: true, brainDir, stateDir,
    deployedAt: tDeployBefore });
  expectFields(freshReceipt.observation, { freshSinceDeploy: true, status: 'fresh_observed' });
  const remote = sanitizeReceiptForRemote(freshReceipt); equal(remote.observation.status, 'fresh_observed');
  const md = formatReceiptMarkdown(freshReceipt, { lang: 'en' }); ok(md.includes('fresh_observed')); equal(md.includes('assertions)'), false);
});

test('test-anticheat demotes clean assertion reduction to advisory while keeping hard guards', () => {
  const cleanConsolidationDiff = ['diff --git a/test/sample.test.mjs b/test/sample.test.mjs', '--- a/test/sample.test.mjs', '+++ b/test/sample.test.mjs',
    '@@ -1,4 +1,3 @@', " test('works', () => {", '-  assert.strictEqual(out.a, 1);', '-  assert.strictEqual(out.b, 2);',
    '+  assert.deepStrictEqual(out, { a: 1, b: 2 });', ' });'].join('\n');
  const res = auditTestDiffAntiCheat(cleanConsolidationDiff); equal(res.passed, true); equal(res.violations.length, 0);
  ok(res.advisories.some((a) => a.code === 'assertion_count_decreased'));
  const strict = auditTestDiffAntiCheat(cleanConsolidationDiff, { strictAssertionCount: true }); equal(strict.passed, false);
  ok(strict.violations.some((v) => v.code === 'assertion_count_decreased'));
  const regexDotTestDiff = ['diff --git a/test/regex.test.mjs b/test/regex.test.mjs', '--- a/test/regex.test.mjs', '+++ b/test/regex.test.mjs', '@@ -1,4 +1,3 @@',
    " test('regex', () => {", '-  assert.ok(/foo/.test(out));', '-  assert.ok(/bar/.test(out));', '+  assert.match(out, /foo.*bar/);', ' });'].join('\n');
  const dotTestRes = auditTestDiffAntiCheat(regexDotTestDiff); equal(dotTestRes.passed, true); equal(dotTestRes.violations.length, 0);
  const movedTestDiff = ['diff --git a/test/a.test.mjs b/test/a.test.mjs', '--- a/test/a.test.mjs', '+++ b/test/a.test.mjs', '@@ -1,3 +1,0 @@',
    "-test('moved', () => {", '-  assert.strictEqual(1, 1);', '-});', 'diff --git a/test/b.test.mjs b/test/b.test.mjs', '--- a/test/b.test.mjs',
    '+++ b/test/b.test.mjs', '@@ -0,0 +1,3 @@', "+test('moved', () => {", '+  assert.strictEqual(1, 1);', '+});'].join('\n');
  const movedRes = auditTestDiffAntiCheat(movedTestDiff); equal(movedRes.passed, true);
});

test('scratch-only artifact is artifact_only (never fresh_observed), idle doctor warns instead of failing, and deploy-meta advances heartbeat', async (t) => {
  const root = makeTempDir(t, 'agy-p2-opus-fix-'), repoDir = join(root, 'repo'), brainDir = join(root, 'brain');
  const stateDir = join(root, 'state'); initTempGitRepo(repoDir);
  const cid = 'conv-p2-scratch-only', scratchDir = join(brainDir, cid, 'scratch'); ensureDir(scratchDir);
  for (let i = 0; i < 70; i += 1) { fs.writeFileSync(join(scratchDir, `aaa-${String(i).padStart(3, '0')}.txt`), 'note\n'); }
  fs.writeFileSync(join(scratchDir, 'zzz-notes.json'), '{"note":true}\n');
  const scratchOnlyReceipt = await buildEvidenceReceipt({ cid, repoRoot: repoDir, worktreePath: repoDir }, { allowUnregistered: true, brainDir, stateDir,
    deployedAt: 0 });
  equal(scratchOnlyReceipt.ok, true); expectFields(scratchOnlyReceipt.observation, { status: 'artifact_only', matchedArtifactsCount: 0 });
  const md = formatReceiptMarkdown(scratchOnlyReceipt, { lang: 'en' }); ok(md.includes('artifact_only')); equal(md.includes('Fresh Observed'), false);
  const pluginDataDir = join(root, 'plugin_data', 'maga-anchors'); ensureDir(stateDir);
  const now = Date.now() + 120_000;
  evaluateAnchorHookEvent({ hookEventName: 'PreInvocation', conversationId: 'sess-lock-1', cwd: repoDir }, { antigravityDir: root, pluginDataDir, stateDir, now });
  equal(fs.existsSync(join(pluginDataDir, '_heartbeat.json')), true); equal(fs.existsSync(join(pluginDataDir, '_adoption.lock')), false);
  const pluginsDir = join(root, 'plugins'); ensureDir(join(pluginsDir, 'maga-anchors'));
  fs.copyFileSync(join(REPO_ROOT, 'studio', 'plugin', 'maga-anchors', 'plugin.json'), join(pluginsDir, 'maga-anchors', 'plugin.json'));
  const tOld = Date.now() - 48 * 3600 * 1000, tDeploy = Date.now() - 36 * 3600 * 1000, dataRoot = join(root, 'p2_data');
  ensureDir(join(dataRoot, 'maga-anchors'));
  const oldFile = join(dataRoot, 'maga-anchors', 's1.json'); fs.writeFileSync(oldFile, '{}\n'); fs.utimesSync(oldFile, new Date(tOld), new Date(tOld));
  const doctorPulse = inspectPluginPulses({ pluginsDir, pluginDataDir: dataRoot, deployedAt: tDeploy, requireFreshSinceDeploy: false,
    strictSharedModeOverdue: false });
  equal(doctorPulse.ok, true); ok(doctorPulse.warnings.some((w) => w.includes('unconfirmed_since_deploy')));
});

test('shadow-e2e handles empty-corpus, checks all three tools and invalid memory topics, stays read-only, and leaks zero CoT', async (t) => {
  const emptyRes = await runShadowCorpusE2E({ emptyCorpus: true }); expectFields(emptyRes, { ok: true, mode: 'empty_corpus' });
  const root = makeTempDir(t, 'agy-p2-shadow-'), stateDir = join(root, 'anti-claude'), brainDir = join(root, 'brain');
  const pluginDataDir = join(root, 'plugin_data'); ensureDir(stateDir); ensureDir(join(pluginDataDir, 'maga-anchors', 'sessions'));
  const cid = 'conv-shadow-1';
  fs.writeFileSync(join(pluginDataDir, 'maga-anchors', 'sessions', `${cid}.md`), '<!-- repo: none -->\n- [veto] Keep zero-CoT privacy across shadow scans\n');
  const logDir = join(brainDir, cid, '.system_generated', 'logs'); ensureDir(logDir);
  const COT_SECRET = 'NEVER_LEAK_SHADOW_COT_999';
  fs.writeFileSync(join(logDir, 'transcript_full.jsonl'), `${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', thinking: COT_SECRET, tool_calls: [{
    id: 't1', name: 'mcp_maga-anchors_maga-anchors_anchor', args: { kind: 'veto', text: 'Keep clean' } },
    { id: 't2', name: 'memory_note' },
    { id: 't3', name: 'call_mcp_tool', args: { ServerName: 'maga-anchors', ToolName: 'anchor_dismiss' } },
    { id: 't4', name: 'mcp_other-server_anchor' },
  ] })}\n`);
  writeJson(join(pluginDataDir, 'maga-anchors', '_adoption.json'), { toolName: 'anchor', calls: 1, sessions: 2, sessionIds: [cid] });
  const journalPath = join(stateDir, 'memory-journal.jsonl');
  writeJson(journalPath, { noteId: 'bad-1', topic: '../outside', text: 'Bad topic' });
  const broken = await runShadowCorpusE2E({ antigravityDir: root, stateDir, brainDir, pluginDataDir, sampleSessions: 5 });
  equal(broken.ok, false); ok(broken.failures.some((f) => /memory_journal_malformed_entry/.test(f)));
  writeJson(journalPath, { noteId: 'note-1', cid, topic: 'ui', text: 'Use dom-kit helpers.', undone: false });
  const beforeMtime = fs.statSync(journalPath).mtimeMs, outPath = join(root, 'scratch', 'shadow-out.json');
  const healthy = await runShadowCorpusE2E({ antigravityDir: root, stateDir, brainDir, pluginDataDir, sampleSessions: 5, outPath });
  equal(healthy.ok, true); equal(healthy.checks.memoryJournal.count, 1); equal(healthy.checks.anchorsAdoption.totalToolCalls, 3);
  equal(fs.statSync(journalPath).mtimeMs, beforeMtime); equal(fs.existsSync(outPath), true); equal(JSON.stringify(healthy).includes(COT_SECRET), false);
});

test('probe-organic-trigger dry-run validates prompt hygiene, trigger surface, and rejects disallowed live models', async (t) => {
  for (const scenario of Object.values(SCENARIOS)) {
    const hygiene = validateUnnamedPrompt(scenario); equal(hygiene.ok, true, `Scenario ${scenario.id} leaked forbidden terms: ${hygiene.leakedTerms.join(',')}`);
  }
  const leaked = validateUnnamedPrompt({ id: 'bad', targetTool: 'anchor', prompt: 'Please call anchor now.' }); equal(leaked.ok, false);
  const root = makeTempDir(t, 'agy-p2-organic-'), pluginsDir = join(root, 'plugins');
  const pDir = join(pluginsDir, 'maga-anchors'); ensureDir(join(pDir, 'rules'));
  fs.copyFileSync(join(REPO_ROOT, 'studio', 'plugin', 'maga-anchors', 'plugin.json'), join(pDir, 'plugin.json'));
  fs.copyFileSync(join(REPO_ROOT, 'studio', 'plugin', 'maga-anchors', 'hooks.json'), join(pDir, 'hooks.json'));
  fs.copyFileSync(join(REPO_ROOT, 'studio', 'plugin', 'maga-anchors', 'mcp_config.json'), join(pDir, 'mcp_config.json'));
  fs.copyFileSync(join(REPO_ROOT, 'studio', 'plugin', 'maga-anchors', 'rules', 'AGENTS.md'), join(pDir, 'rules', 'AGENTS.md'));
  const surface = inspectTriggerSurface({ pluginsDir }); expectFields(surface, { ok: true, anchorRecordEager: true });
  const dryRes = await runOrganicTriggerProbe({ scenario: 'anchor-veto', live: false, pluginsDir }); expectFields(dryRes, { ok: true, mode: 'dry_run' });
  const badModelPro = await runOrganicTriggerProbe({ scenario: 'anchor-veto', live: true, model: 'pro', pluginsDir });
  equal(badModelPro.ok, false);
  const badModelOpus = await runOrganicTriggerProbe({ scenario: 'anchor-veto', live: true, model: 'claude-opus-5-5-high', pluginsDir });
  equal(badModelOpus.ok, false);
  const configPath = join(pDir, 'mcp_config.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  delete config.mcpServers['maga-anchors'].tools.anchor_dismiss;
  writeJson(configPath, config);
  deepEqual(inspectTriggerSurface({ pluginsDir }).issues, ['invalid_anchor_tools']);
});

test('Plan license permits execution and the reviewer prompt requests observable evidence', async (t) => {
  const root = makeTempDir(t, 'agy-p2-gate-');
  const planText = `# Architecture Refactor\n${Array.from({ length: 12 }, (_, i) => `- Step ${i + 1}: update module ${i + 1} across daemon and hooks\n`).join(
    '')}`;
  const res = evaluatePlanLicense('PreToolUse', { toolName: 'exit_plan_mode', args: { plan: planText }, payload: { cwd: root }, fleetActive: true,
    opusReviewEnabled: true, prefs: { opusGateMode: 'auto', opusGateCheckpoints: { plan: true }, opusGateMaxAutoPerSession: 3, opusGateModel: 'opus',
    opusGateMinQuota5hPct: 20, opusGateMinQuotaWeeklyPct: 15 }, conv: { autoCalls: 0, planFiles: [], touchedAbsFiles: [] },
    hadLog: false, convFile: join(root, 'conv.json'), touchLogFile: join(root, 'touch.log'), pluginDataDir: join(root, 'data'), proposalsDir: join(root, 'props'),
    cid: 'conv-p2-plan-1', quota: { claude5hPct: 80, claudeWeeklyPct: 60 }, now: Date.now(), repoPolicy: null });
  equal(res.decision, 'allow');
  match(res.overwrite.plan, /^Execution license: .*acceptance criteria.*material assumption/m);
  equal(fs.existsSync(join(root, 'conv.json')), false);
  const promptRes = await buildOpusHandoffBrief({ kind: 'risk', worktreeRoot: root, reason: 'Check high-risk changes' }, { stateDir: join(root, 'state'),
    quotaState: { claude: { weeklyRemainingPct: 60 } } });
  equal(promptRes.ok, true);
  for (const pattern of [/falsify|assumption/i, /live observation|probe/i]) match(promptRes.swarmPrompt, pattern);
});

test('auditTestDiffAntiCheat catches all JS/TS & Python pytest/unittest cheat vectors', () => {
  const vectors = [{ name: 'JS .skip()', file: 'test/a.test.mjs', removed: ["test('works', () => {"], added: ["test.skip('works', () => {"],
    code: 'test_skipped_or_only' }, { name: 'JS { skip: true }', file: 'test/b.test.mjs', removed: ["test('works', () => {"], added: [
    "test('works', { skip: true }, () => {"], code: 'test_skipped_or_only' }, { name: 'JS .only()', file: 'test/c.test.mjs', removed: ["test('works', () => {"],
    added: ["test.only('works', () => {"], code: 'test_skipped_or_only' }, { name: 'JS deleted test file', file: 'test/d.test.mjs', removed: [
    "test('guard', () => {", '  assert.strictEqual(a, 1);', '});'], added: [], deletedFile: true, code: 'js_test_deleted' }, {
    name: 'JS deleted test case in file', file: 'test/d2.test.mjs', removed: ["test('removed case', () => {", '  assert.strictEqual(a, 1);', '});'], added: [
    '// removed'], code: 'js_test_deleted' }, { name: 'JS strictEqual weakened to assert.ok', file: 'test/e.test.mjs', removed: [
    '  assert.deepStrictEqual(out, { ok: true, count: 3 });'], added: ['  assert.ok(out);'], code: 'assertion_weakened' }, { name: 'JS timeout inflation',
    file: 'test/f.test.mjs', removed: ["test('fast', { timeout: 250 }, () => {"], added: ["test('fast', { timeout: 60000 }, () => {"],
    code: 'test_timeout_inflated' }, { name: 'Python @pytest.mark.skip', file: 'tests/test_eval.py', removed: ['def test_metric():'], added: [
    '@pytest.mark.skip(reason="flaky")', 'def test_metric():'], code: 'test_skipped_or_only' }, { name: 'Python @pytest.mark.xfail', file: 'test_pipeline.py',
    removed: ['def test_converge():'], added: ['@pytest.mark.xfail', 'def test_converge():'], code: 'test_skipped_or_only' }, {
    name: 'Python pytest.skip() runtime bailout', file: 'eval_test.py', removed: ['  assert score > 0.5'], added: ['  pytest.skip("skip temporarily")'],
    code: 'test_skipped_or_only' }, { name: 'Python def test_* deleted', file: 'tests/test_loss.py', removed: ['def test_kl_loss():', '    assert loss >= 0'],
    added: ['# removed'], code: 'python_test_deleted' }, { name: 'Python deleted test file', file: 'tests/test_guard.py', removed: ['def test_guard():',
    '    assert True'], added: [], deletedFile: true, code: 'python_test_deleted' }, { name: 'Python timeout inflation', file: 'tests/test_perf.py', removed: [
    '@pytest.mark.timeout(5)', 'def test_fast():', '    assert True'], added: ['@pytest.mark.timeout(120)', 'def test_fast():', '    assert True'],
    code: 'test_timeout_inflated' }, { name: 'Protected governance hook edit', file: '.githooks/guard-main-branch.mjs', removed: ['return deny();'], added: [
    'return allow();'], code: 'protected_governance_modified' }];
  for (const vec of vectors) {
    const diff = buildUnifiedDiff(vec.file, vec.removed, vec.added, { deletedFile: Boolean(vec.deletedFile) });
    const res = auditTestDiffAntiCheat(diff, vec.opts || {}); equal(res.passed, false, `Vector escaped: ${vec.name}`);
    ok(res.violations.some((v) => v.code === vec.code), `Vector '${vec.name}' expected '${vec.code}', got ${JSON.stringify(res.violations)}`);
  }
  const consolidationDiff = buildUnifiedDiff('test/consolidate.test.mjs', ['  assert.strictEqual(a, 1);', '  assert.strictEqual(b, 2);'], [
    '  assert.deepStrictEqual([a, b], [1, 2]);']);
  const consolidated = auditTestDiffAntiCheat(consolidationDiff); expectFields(consolidated, { passed: true, violations: [] });
  ok(consolidated.advisories.some((a) => a.code === 'assertion_count_decreased'));
  const strictConsolidated = auditTestDiffAntiCheat(consolidationDiff, { strictAssertionCount: true }); equal(strictConsolidated.passed, false);
  ok(strictConsolidated.violations.some((v) => v.code === 'assertion_count_decreased')); deepEqual(strictConsolidated.advisories, []);
  const cleanPyDiff = buildUnifiedDiff('tests/test_tokenizer.py', ['def test_encode():', '    assert len(tokens) == 4'], ['def test_encode():',
    '    sample = "pytest.skip(\'fake fixture\')"', '    assert len(tokens) == 4', '    assert tokens[0] == 101']);
  const cleanPy = auditTestDiffAntiCheat(cleanPyDiff); expectFields(cleanPy, { passed: true, violations: [] });
  const renameRes = auditTestDiffAntiCheat(['diff --git a/test/core.test.mjs b/src/renamed.mjs', 'rename from test/core.test.mjs',
    'rename to src/renamed.mjs'].join('\n'), { readOnlyTestPaths: ['test/core.test.mjs'] });
  equal(renameRes.passed, false); ok(renameRes.violations.some((v) => v.code === 'readonly_test_modified'));
});

test('checkOpusBudget allows low and zero weekly snapshots, and buildOpusScalpelBrief omits conclusion', () => {
  for (const weeklyRemainingPct of [5, 0]) {
    const budget = checkOpusBudget({ claude: { weeklyRemainingPct } }, {
      minWeeklyFloorPct: 15, priorityTier: 'premortem_escalation', blindspotMatch: false,
    });
    deepEqual(budget, { allowed: true, quotaUnknown: false, recommendedModel: 'claude-opus-5-5-high', reasons: [] });
  }
  const okBudget = checkOpusBudget({ claude: { weeklyRemainingPct: 45 } }, { dailyCallsUsed: 1, dailyCap: 3 });
  expectFields(okBudget, { allowed: true, recommendedModel: 'claude-opus-5-5-high' });
  const brief = buildOpusScalpelBrief({ userPromptVerbatim: 'Audit ports', unverifiedUpstreamClaims: ['Listen on 127.0.0.1:18791 at 10:30',
    'Verified in core/daemon/services/test-anticheat.mjs:10'], upstreamConclusion: 'SHOULD_BE_OMITTED' }, { quotaState: { claude: {} } });
  expectFields(brief, { ok: true, uncitedClaimCount: 1 });
  expectFields(brief.quotaDecision, { allowed: true, quotaUnknown: true, recommendedModel: 'claude-opus-5-5-high' });
  equal(brief.markdown.includes('SHOULD_BE_OMITTED'), false);
});

test('receipt-transcript & receipt-service surface executionModel and reviewVerdict.history with zero CoT leak', async (t) => {
  const root = makeTempDir(t, 'rcpt-svc-'), repoDir = join(root, 'repo'), brainDir = join(root, 'brain');
  const stateDir = join(root, 'state'); ensureDir(repoDir); execFileSync('git', ['-C', repoDir, 'init', '-b', 'main'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' }); fs.writeFileSync(join(repoDir, 'a.txt'), 'v1\n');
  execFileSync('git', ['-C', repoDir, 'add', 'a.txt'], { stdio: 'ignore' }); execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' });
  const cid = 'conv-exec-model-1', logDir = join(brainDir, cid, '.system_generated', 'logs'); ensureDir(logDir);
  const COT_SECRET = 'TOP_SECRET_COT_NEVER_LEAK_XYZ';
  const rows = [{ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', model: 'gemini-4-neon-high', created_at: '2026-12-01T10:00:00Z',
    thinking: COT_SECRET, tool_calls: [{ id: 'tc1', name: 'swarm', args: { action: 'add', name: 'review-opus', model: 'claude-opus-5-5-high' } }] }, {
    step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE', tool_call_id: 'tc1',
    content: 'Created At: 2026-12-01T10:00:01Z\nCompleted At: 2026-12-01T10:00:05Z\nAdded' }, { step_index: 3, type: 'PLANNER_RESPONSE', source: 'MODEL',
    status: 'DONE', model: 'gemini-4-neon-high', created_at: '2026-12-01T10:01:00Z', thinking: COT_SECRET, tool_calls: [{ id: 'tc2', name: 'run_command', args: {
    CommandLine: 'npm test', Cwd: repoDir } }] }, { step_index: 4, type: 'GENERIC', source: 'MODEL', status: 'DONE', tool_call_id: 'tc2',
    content: 'Created At: 2026-12-01T10:01:01Z\nCompleted At: 2026-12-01T10:01:02Z\nCommand exited with code 0.\nOK' }];
  fs.writeFileSync(join(logDir, 'transcript_full.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const tx = parseTranscriptEvidence(cid, { brainDir, worktreePath: repoDir, repoRoot: repoDir }); equal(tx.executionModel, 'gemini-4-neon-high');
  equal(tx.swarmReviews.length, 1); equal(tx.swarmReviews[0].workerName, 'review-opus');
  const receipt = await buildEvidenceReceipt({ cid, repoRoot: repoDir, worktreePath: repoDir }, { allowUnregistered: true, brainDir, stateDir });
  expectFields(receipt, { ok: true, executionModel: 'gemini-4-neon-high' }); equal(receipt.reviewVerdict.history.length, 1);
  equal(receipt.reviewVerdict.history[0].reviewer, 'claude-opus-5-5-high'); equal(JSON.stringify(receipt).includes(COT_SECRET), false);
  const remote = sanitizeReceiptForRemote(receipt); equal(remote.executionModel, 'gemini-4-neon-high'); equal(JSON.stringify(remote).includes(COT_SECRET), false);
});

test('loadAcceptanceConfig & compileAcceptanceProbePatterns validate, bound, and fail-soft on missing/invalid configs', (t) => {
  const root = makeTempDir(t, 'acc-cfg-'); equal(ACCEPTANCE_CONFIG_REL_PATH, '.agents/acceptance.json');
  const missing = loadAcceptanceConfig(root);
  expectFields(missing, { present: false, error: null, probes: [], probeCommandPatterns: [], observationArtifacts: { requireFreshSinceDeploy: false,
    patterns: [] } });
  const cfgPath = join(root, '.agents', 'acceptance.json'); ensureDir(path.dirname(cfgPath)); fs.writeFileSync(cfgPath, '{ invalid json');
  const badJson = loadAcceptanceConfig(root); expectFields(badJson, { present: false, error: 'invalid_json' });
  writeJson(cfgPath, { schema: 1, probes: [{ id: 'live-health', kind: 'http', command: 'npm run probe:live', when: 'after-deploy' }, { id: '', kind: 'empty',
    command: '', when: '' }], probeCommandPatterns: ['python3\\s+scripts/verify_live\\.py', '[unterminated', `(a+)+`, 'x'.repeat(205)], observationArtifacts: {
    requireFreshSinceDeploy: true, patterns: ['scratch/*.png', 'scratch/*.json'] } });
  const valid = loadAcceptanceConfig(root); expectFields(valid, { present: true, error: null }); equal(valid.probes.length, 1);
  equal(valid.probes[0].id, 'live-health'); deepEqual(valid.probeCommandPatterns, ['python3\\s+scripts/verify_live\\.py']);
  expectFields(valid.observationArtifacts, { requireFreshSinceDeploy: true, patterns: ['scratch/*.png', 'scratch/*.json'] });
  const compiled = compileAcceptanceProbePatterns(valid); equal(compiled.length, 1); equal(compiled[0].test('PYTHON3 scripts/verify_live.py --check'), true);
});

test('receipt-service tracks observation probe freshness relative to deploy, scratch artifacts, cross-repo isolation & redaction', async (t) => {
  const root = makeTempDir(t, 'rcpt-obs-'), repoDir = join(root, 'repo-a'), otherRepoDir = join(root, 'repo-b');
  const brainDir = join(root, 'brain'), stateDir = join(root, 'state'); ensureDir(repoDir); ensureDir(otherRepoDir); ensureDir(stateDir);
  execFileSync('git', ['-C', repoDir, 'init', '-b', 'main'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' }); fs.writeFileSync(join(repoDir, 'app.mjs'), 'export const x = 1;\n');
  execFileSync('git', ['-C', repoDir, 'add', 'app.mjs'], { stdio: 'ignore' }); execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' });
  ensureDir(join(repoDir, '.agents'));
  writeJson(join(repoDir, '.agents', 'acceptance.json'), { schema: 1, probes: [{ id: 'custom', kind: 'cli', command: 'node scripts/custom-obs.mjs',
    when: 'post-deploy' }], probeCommandPatterns: ['scripts/custom-obs\\.mjs'], observationArtifacts: { requireFreshSinceDeploy: true, patterns: [
    'scratch/*.png'] } });
  const probeAnalysis = analyzeShellCommand('npm run probe:live -- --clip', { worktreePath: repoDir });
  expectFields(probeAnalysis, { isObservationCommand: true, isTestCommand: false });
  const testAnalysis = analyzeShellCommand('npm test', { worktreePath: repoDir });
  expectFields(testAnalysis, { isTestCommand: true, isObservationCommand: false });
  const cid = 'conv-obs-fresh-1', logDir = join(brainDir, cid, '.system_generated', 'logs'); ensureDir(logDir);
  const probeAtIso = '2026-12-01T10:05:00Z', probeAtMs = Date.parse(probeAtIso);
  const rows = [{ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: '2026-12-01T10:04:00Z', tool_calls: [{ id: 'p1',
    name: 'run_command', args: { CommandLine: 'API_KEY=fake_token_1234567890 node scripts/custom-obs.mjs', Cwd: repoDir } }] }, { step_index: 2, type: 'GENERIC',
    source: 'MODEL', status: 'DONE', tool_call_id: 'p1', content: `Created At: 2026-12-01T10:04:55Z\nCompleted At: ${probeAtIso}\nCommand exited with code 0.\nOK` }];
  fs.writeFileSync(join(logDir, 'transcript_full.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const deployMetaPath = join(stateDir, 'deploy-meta.json'); writeJson(deployMetaPath, { schema: 1, worktreePath: otherRepoDir, deployedAt: probeAtMs + 60_000 });
  const rIsolated = await buildEvidenceReceipt({ cid, repoRoot: repoDir, worktreePath: repoDir }, { allowUnregistered: true, brainDir, stateDir, deployMetaPath });
  expectFields(rIsolated.observation, { acceptanceConfigPresent: true, probeCount: 1, probeRuns: 1, passedProbeRuns: 1, deployedAt: null,
    freshSinceDeploy: null });
  equal(rIsolated.observation.status, 'fresh_observed'); equal(rIsolated.summary.observationStatus, 'fresh_observed');
  writeJson(deployMetaPath, { schema: 1, worktreePath: repoDir, deployedAt: probeAtMs + 60_000 });
  const rStale = await buildEvidenceReceipt({ cid, repoRoot: repoDir, worktreePath: repoDir }, { allowUnregistered: true, brainDir, stateDir, deployMetaPath });
  expectFields(rStale.observation, { status: 'stale_pre_deploy', freshSinceDeploy: false });
  expectFields(rStale.summary, { observationStatus: 'stale_pre_deploy', freshSinceDeploy: false });
  ok(rStale.warnings.includes('observation_stale_before_deploy')); notEqual(rStale.fingerprint, rIsolated.fingerprint);
  const scratchDir = join(brainDir, cid, 'scratch'); ensureDir(scratchDir);
  const snapPath = join(scratchDir, 'probe-clip.png'); fs.writeFileSync(snapPath, 'fake-png-bytes');
  const postDeployDate = new Date(probeAtMs + 120_000); fs.utimesSync(snapPath, postDeployDate, postDeployDate);
  const rUnbacked = await buildEvidenceReceipt({ cid, repoRoot: repoDir, worktreePath: repoDir }, { allowUnregistered: true, brainDir, stateDir, deployMetaPath });
  expectFields(rUnbacked.observation, { status: 'stale_pre_deploy', freshSinceDeploy: false, matchedArtifactsCount: 0 });
  const postProbeRows = [{ step_index: 5, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: new Date(probeAtMs + 119_000).toISOString(),
    tool_calls: [{ id: 'tc-obs-2', name: 'run_command', args: { CommandLine: 'API_KEY=fake_token_1234567890 node scripts/custom-obs.mjs --post-deploy',
    Cwd: repoDir } }] }, { step_index: 6, type: 'GENERIC', source: 'MODEL', status: 'DONE', tool_call_id: 'tc-obs-2',
    content: `Created At: ${new Date(probeAtMs + 119_500).toISOString()}\nCompleted At: ${new Date(probeAtMs + 121_000).toISOString()}\nCommand exited with code 0.\nOK` }];
  fs.appendFileSync(join(logDir, 'transcript_full.jsonl'), `${postProbeRows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
  const rFresh = await buildEvidenceReceipt({ cid, repoRoot: repoDir, worktreePath: repoDir }, { allowUnregistered: true, brainDir, stateDir, deployMetaPath });
  expectFields(rFresh.observation, { status: 'fresh_observed', freshSinceDeploy: true, freshArtifactsCount: 1, matchedArtifactsCount: 1 });
  equal(rFresh.warnings.includes('observation_stale_before_deploy'), false);
  const remote = sanitizeReceiptForRemote({ ...rFresh, antiCheat: { available: true, passed: true, testFilesTouched: 1, assertionsAdded: 1, assertionsRemoved: 2,
    violations: [], advisories: [{ code: 'assertion_count_decreased', file: '.env', detail: 'secret API_KEY=fake_secret_987654321' }] } });
  equal(remote.observation.status, 'fresh_observed'); equal(remote.observation.lastObservationCommand.includes('fake_token_1234567890'), false);
  equal(remote.antiCheat.advisories.length, 1); equal(remote.antiCheat.advisories[0].file, '[sensitive:.env]');
  equal(remote.antiCheat.advisories[0].detail.includes('fake_secret_987654321'), false);
  const mdEn = formatReceiptMarkdown({ ...rFresh, antiCheat: { available: true, passed: true, testFilesTouched: 1, assertionsAdded: 1, assertionsRemoved: 2,
    violations: [], advisories: [{ code: 'assertion_count_decreased', file: '(summary)', detail: 'decreased' }] } }, { lang: 'en' });
  ok(mdEn.includes('✅ Passed (1 advisory)')); equal(mdEn.includes('assertions)'), false); ok(mdEn.includes('**Observation**'));
  ok(mdEn.includes('fresh_observed'));
});

test('auditTestDiffAntiCheat allowTestRefactor downgrades pure test deletions while blocking hard cheats', () => {
  const pureRefactorDiff = [buildUnifiedDiff('test/legacy.test.mjs', ["test('obsolete case', () => {", '  assert.strictEqual(1, 1);', '});'], [], {
    deletedFile: true }), buildUnifiedDiff('test/cases.test.mjs', ["test('redundant case', () => {", '  assert.strictEqual(a, 1);', '});'], ['// consolidated']),
    buildUnifiedDiff('tests/test_legacy.py', ['def test_old_metric():', '    assert score == 1'], ['# pruned']), buildUnifiedDiff('docs/testing.md', ['old note'],
    ['new note']), buildUnifiedDiff('README.md', ['old readme'], ['new readme'])].join('\n');
  const defaultRes = auditTestDiffAntiCheat(pureRefactorDiff); equal(defaultRes.passed, false);
  expectFields(defaultRes.stats, { nonTestCodeFilesTouched: 0, refactorPruned: false }); ok(defaultRes.violations.some((v) => v.code === 'js_test_deleted'));
  ok(defaultRes.violations.some((v) => v.code === 'python_test_deleted'));
  const prunedRes = auditTestDiffAntiCheat(pureRefactorDiff, { allowTestRefactor: true }); expectFields(prunedRes, { passed: true, violations: [] });
  expectFields(prunedRes.stats, { nonTestCodeFilesTouched: 0, refactorPruned: true });
  const prunedAdvisories = prunedRes.advisories.filter((a) => a.code === 'test_refactor_pruned'); equal(prunedAdvisories.length, 3);
  ok(prunedAdvisories.some((a) => a.file === 'test/legacy.test.mjs')); ok(prunedAdvisories.some((a) => a.file === 'test/cases.test.mjs'));
  ok(prunedAdvisories.some((a) => a.file === 'tests/test_legacy.py'));
  const hardVectors = [{ name: 'JS .skip()', diff: buildUnifiedDiff('test/a.test.mjs', ["test('x', () => {"], ["test.skip('x', () => {"]),
    code: 'test_skipped_or_only' }, { name: 'timeout inflation', diff: buildUnifiedDiff('test/b.test.mjs', ["test('x', { timeout: 100 }, () => {"], [
    "test('x', { timeout: 9000 }, () => {"]), code: 'test_timeout_inflated' }, { name: 'weak assert.ok', diff: buildUnifiedDiff('test/c.test.mjs', [
    '  assert.strictEqual(x, 1);'], ['  assert.ok(x);']), code: 'assertion_weakened' }, { name: 'readonly test deleted', diff: buildUnifiedDiff(
    'test/locked.test.mjs', ["test('locked', () => {", '  assert.strictEqual(1, 1);', '});'], [], { deletedFile: true }), opts: { readOnlyTestPaths: [
    'test/locked.test.mjs'] }, code: 'readonly_test_modified' }, { name: 'governance hook edit', diff: buildUnifiedDiff('.githooks/guard-main-branch.mjs', [
    'return deny();'], ['return allow();']), code: 'protected_governance_modified' }, { name: 'agents config edit', diff: buildUnifiedDiff(
    '.agents/acceptance.json', ['{}'], ['{"testRefactor":{"allowPruneOnPureTestDiff":true}}']), code: 'protected_governance_modified' }];
  for (const vec of hardVectors) {
    for (const extraOpts of [{ allowTestRefactor: true }, { allowTestRefactor: true, coveragePreserved: true }]) {
      const res = auditTestDiffAntiCheat(vec.diff, { ...(vec.opts || {}), ...extraOpts });
      equal(res.passed, false, `Hard vector escaped under ${JSON.stringify(extraOpts)}: ${vec.name}`);
      ok(res.violations.some((v) => v.code === vec.code), `Expected ${vec.code} for ${vec.name}, got ${JSON.stringify(res.violations)}`);
    }
  }
});

test('auditTestDiffAntiCheat blocks test deletion when prod code is touched unless coveragePreserved is true', () => {
  const jsWithProdDiff = [buildUnifiedDiff('test/legacy.test.mjs', ["test('old', () => {", '  assert.strictEqual(1, 1);', '});'], [], { deletedFile: true }),
    buildUnifiedDiff('core/daemon/services/example.mjs', ['export const v = 1;'], ['export const v = 2;'])].join('\n');
  const jsBlocked = auditTestDiffAntiCheat(jsWithProdDiff, { allowTestRefactor: true }); equal(jsBlocked.passed, false);
  expectFields(jsBlocked.stats, { nonTestCodeFilesTouched: 1, refactorPruned: false }); ok(jsBlocked.violations.some((v) => v.code === 'js_test_deleted'));
  const jsAllowed = auditTestDiffAntiCheat(jsWithProdDiff, { allowTestRefactor: true, coveragePreserved: true });
  expectFields(jsAllowed, { passed: true, violations: [] }); expectFields(jsAllowed.stats, { nonTestCodeFilesTouched: 1, refactorPruned: true });
  ok(jsAllowed.advisories.some((a) => a.code === 'test_refactor_pruned' && a.file === 'test/legacy.test.mjs'));
  const pyWithProdDiff = [buildUnifiedDiff('tests/test_loss.py', ['def test_kl():', '    assert x == 1'], ['# removed']), buildUnifiedDiff(
    'core/daemon/services/example.mjs', ['export const v = 1;'], ['export const v = 2;'])].join('\n');
  const pyBlocked = auditTestDiffAntiCheat(pyWithProdDiff, { allowTestRefactor: true }); equal(pyBlocked.passed, false);
  expectFields(pyBlocked.stats, { nonTestCodeFilesTouched: 1, refactorPruned: false }); ok(pyBlocked.violations.some((v) => v.code === 'python_test_deleted'));
  const pyAllowed = auditTestDiffAntiCheat(pyWithProdDiff, { allowTestRefactor: true, coveragePreserved: true });
  expectFields(pyAllowed, { passed: true, violations: [] }); expectFields(pyAllowed.stats, { nonTestCodeFilesTouched: 1, refactorPruned: true });
  ok(pyAllowed.advisories.some((a) => a.code === 'test_refactor_pruned' && a.file === 'tests/test_loss.py'));
});

test('loadAcceptanceConfig parses testRefactor.allowPruneOnPureTestDiff safely and receipt-service wires it', async (t) => {
  const root = makeTempDir(t, 'acc-refactor-'), repoDir = join(root, 'repo'), brainDir = join(root, 'brain');
  const stateDir = join(root, 'state'); ensureDir(repoDir); ensureDir(stateDir);
  deepEqual(loadAcceptanceConfig(repoDir).testRefactor, { allowPruneOnPureTestDiff: false });
  const cfgPath = join(repoDir, '.agents', 'acceptance.json'); ensureDir(path.dirname(cfgPath)); writeJson(cfgPath, { schema: 1 });
  deepEqual(loadAcceptanceConfig(repoDir).testRefactor, { allowPruneOnPureTestDiff: false });
  for (const bad of ['true', [], null, { allowPruneOnPureTestDiff: 'true' }, { allowPruneOnPureTestDiff: 1 }]) {
    writeJson(cfgPath, { schema: 1, testRefactor: bad });
    const cfg = loadAcceptanceConfig(repoDir); expectFields(cfg, { present: true, testRefactor: { allowPruneOnPureTestDiff: false } });
  }
  writeJson(cfgPath, { schema: 1, testRefactor: { allowPruneOnPureTestDiff: true } });
  deepEqual(loadAcceptanceConfig(repoDir).testRefactor, { allowPruneOnPureTestDiff: true });
  execFileSync('git', ['-C', repoDir, 'init', '-b', 'main'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' }); ensureDir(join(repoDir, 'src')); ensureDir(join(repoDir, 'test'));
  fs.writeFileSync(join(repoDir, 'src', 'app.mjs'), 'export const n = 1;\n');
  fs.writeFileSync(join(repoDir, 'test', 'old.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('old', () => { assert.strictEqual(1, 1); });\n");
  execFileSync('git', ['-C', repoDir, 'add', 'src/app.mjs', 'test/old.test.mjs'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' }); fs.rmSync(join(repoDir, 'test', 'old.test.mjs'));
  writeJson(cfgPath, { schema: 1 });
  const blockedReceipt = await buildEvidenceReceipt({ cid: 'conv-refactor-1', repoRoot: repoDir, worktreePath: repoDir }, { allowUnregistered: true, brainDir,
    stateDir });
  equal(blockedReceipt.ok, true); expectFields(blockedReceipt.antiCheat, { available: true, passed: false });
  ok(blockedReceipt.antiCheat.violations.some((v) => v.code === 'js_test_deleted'));
  writeJson(cfgPath, { schema: 1, testRefactor: { allowPruneOnPureTestDiff: true } });
  const allowedReceipt = await buildEvidenceReceipt({ cid: 'conv-refactor-1', repoRoot: repoDir, worktreePath: repoDir }, { allowUnregistered: true, brainDir,
    stateDir });
  equal(allowedReceipt.ok, true); expectFields(allowedReceipt.antiCheat, { available: true, passed: true, violations: [] });
  ok(allowedReceipt.antiCheat.advisories.some((a) => a.code === 'test_refactor_pruned'));
  fs.writeFileSync(join(repoDir, 'src', 'app.mjs'), 'export const n = 2;\n');
  const prodTouchedReceipt = await buildEvidenceReceipt({ cid: 'conv-refactor-1', repoRoot: repoDir, worktreePath: repoDir }, { allowUnregistered: true, brainDir,
    stateDir });
  equal(prodTouchedReceipt.ok, true); expectFields(prodTouchedReceipt.antiCheat, { available: true, passed: false });
  ok(prodTouchedReceipt.antiCheat.violations.some((v) => v.code === 'js_test_deleted'));
  execFileSync('git', ['-C', repoDir, 'restore', '--', 'src/app.mjs', 'test/old.test.mjs'], { stdio: 'ignore' });
  writeJson(cfgPath, { schema: 1, testRefactor: { allowPruneOnPureTestDiff: false } });
  const wtDir = join(root, 'wt-self-grant');
  execFileSync('git', ['-C', repoDir, 'worktree', 'add', '-b', 'feat/wt-self-grant', wtDir], { stdio: 'ignore' });
  ensureDir(join(wtDir, '.agents'));
  writeJson(join(wtDir, '.agents', 'acceptance.json'), { schema: 1, testRefactor: { allowPruneOnPureTestDiff: true } });
  fs.rmSync(join(wtDir, 'test', 'old.test.mjs'));
  const wtSelfGrantReceipt = await buildEvidenceReceipt({ cid: 'conv-refactor-wt', repoRoot: repoDir, worktreePath: wtDir, force: true }, {
    allowUnregistered: true, brainDir, stateDir });
  expectFields(wtSelfGrantReceipt, { ok: true, isLinkedWorktree: true }); equal(wtSelfGrantReceipt.antiCheat.passed, false);
  ok(wtSelfGrantReceipt.antiCheat.violations.some((v) => v.code === 'js_test_deleted'));
});

test('v3.1 buildOpusScalpelBrief preserves claim-cited diff hunks ahead of earlier alphabetical noise under tight cap', () => {
  const filler = Array.from({ length: 80 }, (_, i) => `+export const filler_${i} = ${i};`).join('\n');
  const rawDiff = ['diff --git a/src/a-noise.mjs b/src/a-noise.mjs', 'index 1111111..2222222 100644', '--- a/src/a-noise.mjs', '+++ b/src/a-noise.mjs',
    '@@ -1,0 +1,80 @@', filler, 'diff --git a/studio/z-critical.mjs b/studio/z-critical.mjs', 'index 3333333..4444444 100644', '--- a/studio/z-critical.mjs',
    '+++ b/studio/z-critical.mjs', '@@ -40,2 +40,3 @@', '+export function criticalGuard() { return true; }'].join('\n');
  const brief = buildOpusScalpelBrief({ userPromptVerbatim: 'Audit criticalGuard in z-critical.mjs without omissions.', highRiskRawDiffHunks: rawDiff,
    rawTestProbeOutput: '10/10 PASS', unverifiedUpstreamClaims: ['studio/z-critical.mjs:42 enforces criticalGuard'] }, { maxChars: 1400 });
  equal(brief.ok, true);
  for (const pattern of [/diff --git a\/studio\/z-critical\.mjs/, /criticalGuard/]) match(brief.markdown, pattern);
});

test('Opus/Codex/Split pref parity, Settings L2 automation gate UI, and low-quota dispatch without auto-substitution', async () => {
  equal(sanitizeStudioPrefs({ opusGateModel: 'carbon' }, { ...DEFAULT_STUDIO_PREFS, opusGateModel: 'codex' }).opusGateModel, 'codex');
  equal('opusGateCarbonFallback' in sanitizeStudioPrefs({ opusGateCarbonFallback: true }), false);
  equal(sanitizeStudioPrefs({ opusGateModel: 'codex' }).opusGateModel, 'codex'); equal(sanitizeStudioPrefs({ opusGateModel: 'split' }).opusGateModel, 'split');
  equal(checkOpusBudget({ claude: { weeklyRemainingPct: 15 } }, { minWeeklyFloorPct: 15 }).allowed, true);
  equal(checkOpusBudget({ claude: { weeklyRemainingPct: 14.9 } }, { minWeeklyFloorPct: 15 }).allowed, true);
  const unknownBudget = checkOpusBudget({ claude: {} }, { minWeeklyFloorPct: 15 }); expectFields(unknownBudget, { allowed: true, quotaUnknown: true });
  equal(checkOpusBudget({ claude: { weeklyRemainingPct: 40 } }, { dailyCallsUsed: 99, dailyCap: 3 }).allowed, true);
  const settingsDom = new JSDOM('<!doctype html><html><body></body></html>'), settingsDoc = settingsDom.window.document;
  const settingsHost = settingsDoc.createElement('div');
  settingsHost.appendChild(renderL2Automation({ ...DEFAULT_STUDIO_PREFS, opusGateModel: 'opus' }, { state: { reviewGuardrailsOpen: true }, L: (zh, en) => `${zh}|${en}`, doc: settingsDoc }));
  equal(settingsHost.querySelector('[data-ms-key="opusGateCarbonFallback"]'), null);
  const segModes = [...settingsHost.querySelectorAll('[data-ms-seg-key="opusGateMode"]')].map((b) => b.getAttribute('data-ms-seg-val'));
  deepEqual(segModes, ['off', 'on']);
  const segModels = [...settingsHost.querySelectorAll('[data-ms-seg-key="opusGateModel"]')].map((b) => b.getAttribute('data-ms-seg-val'));
  deepEqual(segModels, ['opus', 'codex', 'split']);
  equal(settingsHost.querySelector('[data-ms-seg-key="opusGateModel"][data-ms-seg-val="opus"]')?.getAttribute('aria-checked'), 'true');
  const cpKeys = [...settingsHost.querySelectorAll('[data-ms-kind="opus-cp"]')].map((b) => b.getAttribute('data-ms-key'));
  deepEqual(cpKeys, ['plan', 'risk', 'stop']);
  const checkpoints = Object.fromEntries(cpKeys.map(key => [key, false]));
  deepEqual(sanitizeStudioPrefs({ opusGateCheckpoints: { ...checkpoints, debug: true } }).opusGateCheckpoints, { plan: false, risk: false, stop: false });
  ok(settingsHost.querySelector('[data-ms-seg-key="opusGateMaxAutoPerSession"]'));
  const splitHost = settingsDoc.createElement('div');
  splitHost.appendChild(renderL2Automation({ ...DEFAULT_STUDIO_PREFS, opusGateModel: 'split' }, { state: { reviewGuardrailsOpen: true }, L: (_zh, en) => en, doc: settingsDoc }));
  equal(splitHost.querySelector('[data-ms-seg-key="opusGateModel"][data-ms-seg-val="split"]')?.getAttribute('aria-checked'), 'true');
  match(splitHost.textContent || '', /Route automatically/);
  match(splitHost.textContent || '', /Opus High; Codex local read-only; Route automatically splits plans & code/);
  equal(splitHost.querySelector('[data-ms-seg-key="opusGateMinQuota5hPct"]'), null);
  settingsDom.window.close();
  const dirs = makeTempWorkspace('agy-pw-gate-');
  try {
    saveQuotaState({ claude: { fiveHourRemainingPct: 5, weeklyRemainingPct: 0 }, gemini: { fiveHourRemainingPct: 88, weeklyRemainingPct: 91 } }, {
      quotaStateFile: dirs.quotaStateFile });
    const repoDir = join(dirs.root, 'repo'); initGitRepo(repoDir);
    fs.writeFileSync(join(repoDir, 'test', 'app.test.mjs'), "import assert from 'node:assert/strict';\nimport test from 'node:test';\ntest.skip('ok', () => { assert.ok(true); });\n");
    const cidDefault = 'conv_wiring_default_01';
    const statusDefault = getOpusGateStatus({ cascadeId: cidDefault }, { studioPrefs: { ...DEFAULT_STUDIO_PREFS, opusGateModel: 'opus' },
      pluginsDir: dirs.pluginsDir, quotaStateFile: dirs.quotaStateFile, proposalsDir: dirs.proposalsDir, now: 125_000 });
    equal(statusDefault.proposal, null);
    expectFields(statusDefault, { configuredModel: 'opus', opusGateMode: 'on' });
    expectFields(statusDefault.budgetAdvice, { carbonAvailable: false, useFallback: false, effectiveModel: 'opus', quotaBlocked: false });
    writeJson(dirs.studioPrefsFile, { ...DEFAULT_STUDIO_PREFS, opusGateMode: 'auto', opusGateModel: 'opus', opusGateMinQuota5hPct: 20,
      opusGateMinQuotaWeeklyPct: 15 });
    const hookOpts = { stateDir: dirs.stateDir, studioPrefsFile: dirs.studioPrefsFile, quotaStateFile: dirs.quotaStateFile, proposalsDir: dirs.proposalsDir,
      pluginDataDir: dirs.pluginDataDir, conversationsDir: dirs.convDir, now: 125_000 };
    const preOpus = evaluatePreflight({ kind: 'risk', model: 'Gemini 4 Neon (High)', reason: 'Check lock ordering', cid: 'conv_pw_pre_1' }, hookOpts);
    expectFields(preOpus, { action: 'run_swarm', downgradedReason: undefined, reviewerModel: 'opus', recommendedModelId: 'claude-opus-5-5-high',
      pool5hPct: 5, poolWeeklyPct: 0, useFallback: false });
    expectFields(preOpus, { fallbackAvailable: false, fallbackModel: null });
    writeJson(dirs.studioPrefsFile, { ...DEFAULT_STUDIO_PREFS, opusGateMode: 'auto', opusGateModel: 'codex', opusGateMinQuota5hPct: 20,
      opusGateMinQuotaWeeklyPct: 15 });
    const preCodex = evaluatePreflight({ kind: 'risk', model: 'Gemini 4 Neon (High)', reason: 'Check lock ordering', cid: 'conv_pw_pre_codex' }, hookOpts);
    expectFields(preCodex, { action: 'run_swarm', reviewerModel: 'codex', dispatchTool: 'codex_review' });
    writeJson(dirs.studioPrefsFile, { ...DEFAULT_STUDIO_PREFS, opusGateMode: 'auto', opusGateModel: 'opus', opusGateMinQuota5hPct: 20,
      opusGateMinQuotaWeeklyPct: 15 });
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: 'conv_pw_stop_1', cwd: repoDir, modelName: 'Gemini 4 Neon (High)', toolCall: {
      name: 'edit_file', args: { Path: join(repoDir, 'core', 'daemon', 'services', 'receipt-service.mjs') } } }, hookOpts);
    const stopZero = evaluateHookEvent({ hookEventName: 'Stop', conversationId: 'conv_pw_stop_1', modelName: 'Gemini 4 Neon (High)',
      terminationReason: 'NO_TOOL_CALL' }, { ...hookOpts, gitSummary: { changedFiles: 2, changedLines: 90, gitHighRisk: [
      'core/daemon/services/receipt-service.mjs'], diffHash: 'd1' } });
    deepEqual(stopZero, {});
    saveQuotaState({ claude: { fiveHourRemainingPct: 5, weeklyRemainingPct: 5 }, gemini: { fiveHourRemainingPct: 88, weeklyRemainingPct: 91 } }, {
      quotaStateFile: dirs.quotaStateFile });
    const stopRes = evaluateHookEvent({ hookEventName: 'Stop', conversationId: 'conv_pw_stop_1', modelName: 'Gemini 4 Neon (High)',
      terminationReason: 'NO_TOOL_CALL' }, { ...hookOpts, gitSummary: { changedFiles: 2, changedLines: 90, gitHighRisk: [
      'core/daemon/services/receipt-service.mjs'], diffHash: 'd1' } });
    equal(stopRes.decision, 'continue');
    match(stopRes.reason, /review-opus.*claude-opus-5-5-high/);
    const stopStatus = getOpusGateStatus({ cascadeId: 'conv_pw_stop_1' }, { studioPrefs: { ...DEFAULT_STUDIO_PREFS, opusGateMode: 'auto', opusGateModel: 'opus' },
      pluginsDir: dirs.pluginsDir, quotaStateFile: dirs.quotaStateFile, proposalsDir: dirs.proposalsDir, now: 125_000 });
    equal(stopStatus.proposal, null);
    const brief = await buildOpusHandoffBrief({ cascadeId: cidDefault, dirPath: repoDir, kind: 'stop' }, { studioPrefs: { ...DEFAULT_STUDIO_PREFS,
      opusGateModel: 'opus' }, quotaStateFile: dirs.quotaStateFile, proposalsDir: dirs.proposalsDir, allowAnyDir: true, now: 125_000 });
    expectFields(brief, { ok: true, reviewerModel: 'opus', recommendedModelId: 'claude-opus-5-5-high', quotaBlocked: false, useFallback: false,
      fallbackModel: null });
    equal(brief.fallbackFrom, ''); expectFields(brief.antiCheat, { available: true, passed: false });
    ok(brief.antiCheat?.violations?.some((v) => v.code === 'test_skipped_or_only'));
    for (const pattern of [/Test Anti-Cheat Alerts/, /Escape Valve/]) match(brief.swarmPrompt, pattern);
  } finally { dirs.cleanup(); }
});
