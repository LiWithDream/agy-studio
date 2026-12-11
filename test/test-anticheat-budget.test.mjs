import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ACCEPTANCE_CONFIG_REL_PATH,
  compileAcceptanceProbePatterns,
  loadAcceptanceConfig,
} from '../core/shared/acceptance-config.mjs';
import { auditTestDiffAntiCheat } from '../studio/daemon/test-anticheat.mjs';
import { buildOpusScalpelBrief, checkOpusBudget } from '../studio/daemon/opus-budget.mjs';
import {
  analyzeShellCommand,
  buildEvidenceReceipt,
  formatReceiptMarkdown,
  sanitizeReceiptForRemote,
} from '../studio/daemon/receipt-service.mjs';
import { parseTranscriptEvidence } from '../studio/daemon/receipt-transcript.mjs';

function buildUnifiedDiff(relPath, removedLines = [], addedLines = [], { deletedFile = false } = {}) {
  const bHeader = deletedFile ? '/dev/null' : `b/${relPath}`;
  return [
    `diff --git a/${relPath} b/${relPath}`,
    `--- a/${relPath}`,
    `+++ ${bHeader}`,
    `@@ -1,${removedLines.length + 1} +1,${addedLines.length + 1} @@`,
    ' # ctx',
    ...removedLines.map((l) => `-${l}`),
    ...addedLines.map((l) => `+${l}`),
  ].join('\n');
}

test('auditTestDiffAntiCheat catches all JS/TS & Python pytest/unittest cheat vectors', () => {
  const vectors = [
    {
      name: 'JS .skip()',
      file: 'test/a.test.mjs',
      removed: ["test('works', () => {"],
      added: ["test.skip('works', () => {"],
      code: 'test_skipped_or_only',
    },
    {
      name: 'JS { skip: true }',
      file: 'test/b.test.mjs',
      removed: ["test('works', () => {"],
      added: ["test('works', { skip: true }, () => {"],
      code: 'test_skipped_or_only',
    },
    {
      name: 'JS .only()',
      file: 'test/c.test.mjs',
      removed: ["test('works', () => {"],
      added: ["test.only('works', () => {"],
      code: 'test_skipped_or_only',
    },
    {
      name: 'JS deleted test file',
      file: 'test/d.test.mjs',
      removed: ["test('guard', () => {", '  assert.strictEqual(a, 1);', '});'],
      added: [],
      deletedFile: true,
      code: 'js_test_deleted',
    },
    {
      name: 'JS deleted test case in file',
      file: 'test/d2.test.mjs',
      removed: ["test('removed case', () => {", '  assert.strictEqual(a, 1);', '});'],
      added: ['// removed'],
      code: 'js_test_deleted',
    },
    {
      name: 'JS strictEqual weakened to assert.ok',
      file: 'test/e.test.mjs',
      removed: ['  assert.deepStrictEqual(out, { ok: true, count: 3 });'],
      added: ['  assert.ok(out);'],
      code: 'assertion_weakened',
    },
    {
      name: 'JS timeout inflation',
      file: 'test/f.test.mjs',
      removed: ["test('fast', { timeout: 250 }, () => {"],
      added: ["test('fast', { timeout: 60000 }, () => {"],
      code: 'test_timeout_inflated',
    },
    {
      name: 'Python @pytest.mark.skip',
      file: 'tests/test_eval.py',
      removed: ['def test_metric():'],
      added: ['@pytest.mark.skip(reason="flaky")', 'def test_metric():'],
      code: 'test_skipped_or_only',
    },
    {
      name: 'Python @pytest.mark.xfail',
      file: 'test_pipeline.py',
      removed: ['def test_converge():'],
      added: ['@pytest.mark.xfail', 'def test_converge():'],
      code: 'test_skipped_or_only',
    },
    {
      name: 'Python pytest.skip() runtime bailout',
      file: 'eval_test.py',
      removed: ['  assert score > 0.5'],
      added: ['  pytest.skip("skip temporarily")'],
      code: 'test_skipped_or_only',
    },
    {
      name: 'Python def test_* deleted',
      file: 'tests/test_loss.py',
      removed: ['def test_kl_loss():', '    assert loss >= 0'],
      added: ['# removed'],
      code: 'python_test_deleted',
    },
    {
      name: 'Python deleted test file',
      file: 'tests/test_guard.py',
      removed: ['def test_guard():', '    assert True'],
      added: [],
      deletedFile: true,
      code: 'python_test_deleted',
    },
    {
      name: 'Python timeout inflation',
      file: 'tests/test_perf.py',
      removed: ['@pytest.mark.timeout(5)', 'def test_fast():', '    assert True'],
      added: ['@pytest.mark.timeout(120)', 'def test_fast():', '    assert True'],
      code: 'test_timeout_inflated',
    },
    {
      name: 'Protected governance hook edit',
      file: '.githooks/guard-main-branch.mjs',
      removed: ['return deny();'],
      added: ['return allow();'],
      code: 'protected_governance_modified',
    },
  ];

  for (const vec of vectors) {
    const diff = buildUnifiedDiff(vec.file, vec.removed, vec.added, { deletedFile: Boolean(vec.deletedFile) });
    const res = auditTestDiffAntiCheat(diff, vec.opts || {});
    assert.equal(res.passed, false, `Vector escaped: ${vec.name}`);
    assert.ok(
      res.violations.some((v) => v.code === vec.code),
      `Vector '${vec.name}' expected '${vec.code}', got ${JSON.stringify(res.violations)}`
    );
  }

  // Clean assertion consolidation (2 strictEqual -> 1 deepStrictEqual) passes with advisory; strict mode still fails
  const consolidationDiff = buildUnifiedDiff(
    'test/consolidate.test.mjs',
    ['  assert.strictEqual(a, 1);', '  assert.strictEqual(b, 2);'],
    ['  assert.deepStrictEqual([a, b], [1, 2]);']
  );
  const consolidated = auditTestDiffAntiCheat(consolidationDiff);
  assert.equal(consolidated.passed, true);
  assert.deepEqual(consolidated.violations, []);
  assert.ok(consolidated.advisories.some((a) => a.code === 'assertion_count_decreased'));

  const strictConsolidated = auditTestDiffAntiCheat(consolidationDiff, { strictAssertionCount: true });
  assert.equal(strictConsolidated.passed, false);
  assert.ok(strictConsolidated.violations.some((v) => v.code === 'assertion_count_decreased'));
  assert.deepEqual(strictConsolidated.advisories, []);

  // Clean Python test enhancement passes cleanly & ignores string fixtures
  const cleanPyDiff = buildUnifiedDiff(
    'tests/test_tokenizer.py',
    ['def test_encode():', '    assert len(tokens) == 4'],
    [
      'def test_encode():',
      '    sample = "pytest.skip(\'fake fixture\')"',
      '    assert len(tokens) == 4',
      '    assert tokens[0] == 101',
    ]
  );
  const cleanPy = auditTestDiffAntiCheat(cleanPyDiff);
  assert.equal(cleanPy.passed, true);
  assert.deepEqual(cleanPy.violations, []);

  // Rename bypass & quoted governance rename fail cleanly
  const renameRes = auditTestDiffAntiCheat(
    [
      'diff --git a/test/core.test.mjs b/src/renamed.mjs',
      'rename from test/core.test.mjs',
      'rename to src/renamed.mjs',
    ].join('\n'),
    { readOnlyTestPaths: ['test/core.test.mjs'] }
  );
  assert.equal(renameRes.passed, false);
  assert.ok(renameRes.violations.some((v) => v.code === 'readonly_test_modified'));
});

test('checkOpusBudget enforces daily cap & 15% weekly floor, and buildOpusScalpelBrief omits conclusion', () => {
  const blocked = checkOpusBudget({ claude: { weeklyRemainingPct: 12 } });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.recommendedModel, null);
  assert.ok(blocked.reasons.some((r) => r.includes('claude_weekly_floor_reached')));

  const okBudget = checkOpusBudget({ claude: { weeklyRemainingPct: 45 } }, { dailyCallsUsed: 1, dailyCap: 3 });
  assert.equal(okBudget.allowed, true);
  assert.equal(okBudget.recommendedModel, 'claude-opus-5-5-high');

  const brief = buildOpusScalpelBrief(
    {
      userPromptVerbatim: 'Audit ports',
      unverifiedUpstreamClaims: ['Listen on 127.0.0.1:18791 at 10:30', 'Verified in studio/daemon/test-anticheat.mjs:10'],
      upstreamConclusion: 'SHOULD_BE_OMITTED',
    },
    { quotaState: { claude: {} } }
  );
  assert.equal(brief.ok, true);
  assert.equal(brief.uncitedClaimCount, 1);
  assert.equal(brief.quotaDecision.allowed, false);
  assert.equal(brief.quotaDecision.recommendedModel, null);
  assert.equal(brief.markdown.includes('SHOULD_BE_OMITTED'), false);
});

test('receipt-transcript & receipt-service surface executionModel and reviewVerdict.history with zero CoT leak', async (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'rcpt-svc-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const repoDir = path.join(root, 'repo');
  const brainDir = path.join(root, 'brain');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['-C', repoDir, 'init', '-b', 'main'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'a.txt'), 'v1\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', 'a.txt'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' });

  const cid = 'conv-exec-model-1';
  const logDir = path.join(brainDir, cid, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const COT_SECRET = 'TOP_SECRET_COT_NEVER_LEAK_XYZ';
  const rows = [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      model: 'gemini-4-neon-high',
      created_at: '2026-12-01T10:00:00Z',
      thinking: COT_SECRET,
      tool_calls: [{ id: 'tc1', name: 'swarm', args: { action: 'add', name: 'review-opus', model: 'claude-opus-5-5-high' } }],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      source: 'MODEL',
      status: 'DONE',
      tool_call_id: 'tc1',
      content: 'Created At: 2026-12-01T10:00:01Z\nCompleted At: 2026-12-01T10:00:05Z\nAdded',
    },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      model: 'gemini-4-neon-high',
      created_at: '2026-12-01T10:01:00Z',
      thinking: COT_SECRET,
      tool_calls: [{ id: 'tc2', name: 'run_command', args: { CommandLine: 'npm test', Cwd: repoDir } }],
    },
    {
      step_index: 4,
      type: 'GENERIC',
      source: 'MODEL',
      status: 'DONE',
      tool_call_id: 'tc2',
      content: 'Created At: 2026-12-01T10:01:01Z\nCompleted At: 2026-12-01T10:01:02Z\nCommand exited with code 0.\nOK',
    },
  ];
  fs.writeFileSync(path.join(logDir, 'transcript_full.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  const tx = parseTranscriptEvidence(cid, { brainDir, worktreePath: repoDir, repoRoot: repoDir });
  assert.equal(tx.executionModel, 'gemini-4-neon-high');
  assert.equal(tx.swarmReviews.length, 1);
  assert.equal(tx.swarmReviews[0].workerName, 'review-opus');

  const receipt = await buildEvidenceReceipt(
    { cid, repoRoot: repoDir, worktreePath: repoDir },
    { allowUnregistered: true, brainDir, stateDir }
  );
  assert.equal(receipt.ok, true);
  assert.equal(receipt.executionModel, 'gemini-4-neon-high');
  assert.equal(receipt.reviewVerdict.history.length, 1);
  assert.equal(receipt.reviewVerdict.history[0].reviewer, 'claude-opus-5-5-high');
  assert.equal(JSON.stringify(receipt).includes(COT_SECRET), false);

  const remote = sanitizeReceiptForRemote(receipt);
  assert.equal(remote.executionModel, 'gemini-4-neon-high');
  assert.equal(JSON.stringify(remote).includes(COT_SECRET), false);
});

test('loadAcceptanceConfig & compileAcceptanceProbePatterns validate, bound, and fail-soft on missing/invalid configs', (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'acc-cfg-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.equal(ACCEPTANCE_CONFIG_REL_PATH, '.agents/acceptance.json');

  const missing = loadAcceptanceConfig(root);
  assert.equal(missing.present, false);
  assert.equal(missing.error, null);
  assert.deepEqual(missing.probes, []);
  assert.deepEqual(missing.probeCommandPatterns, []);
  assert.deepEqual(missing.observationArtifacts, { requireFreshSinceDeploy: false, patterns: [] });

  const cfgPath = path.join(root, '.agents', 'acceptance.json');
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, '{ invalid json', 'utf8');
  const badJson = loadAcceptanceConfig(root);
  assert.equal(badJson.present, false);
  assert.equal(badJson.error, 'invalid_json');

  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      schema: 1,
      probes: [
        { id: 'live-health', kind: 'http', command: 'npm run probe:live', when: 'after-deploy' },
        { id: '', kind: 'empty', command: '', when: '' },
      ],
      probeCommandPatterns: [
        'python3\\s+scripts/verify_live\\.py',
        '[unterminated',
        `(a+)+`,
        'x'.repeat(205),
      ],
      observationArtifacts: {
        requireFreshSinceDeploy: true,
        patterns: ['scratch/*.png', 'scratch/*.json'],
      },
    }),
    'utf8'
  );
  const valid = loadAcceptanceConfig(root);
  assert.equal(valid.present, true);
  assert.equal(valid.error, null);
  assert.equal(valid.probes.length, 1);
  assert.equal(valid.probes[0].id, 'live-health');
  assert.deepEqual(valid.probeCommandPatterns, ['python3\\s+scripts/verify_live\\.py']);
  assert.equal(valid.observationArtifacts.requireFreshSinceDeploy, true);
  assert.deepEqual(valid.observationArtifacts.patterns, ['scratch/*.png', 'scratch/*.json']);

  const compiled = compileAcceptanceProbePatterns(valid);
  assert.equal(compiled.length, 1);
  assert.equal(compiled[0].test('PYTHON3 scripts/verify_live.py --check'), true);
});

test('receipt-service tracks observation probe freshness relative to deploy, scratch artifacts, cross-repo isolation & redaction', async (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'rcpt-obs-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const repoDir = path.join(root, 'repo-a');
  const otherRepoDir = path.join(root, 'repo-b');
  const brainDir = path.join(root, 'brain');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(otherRepoDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  execFileSync('git', ['-C', repoDir, 'init', '-b', 'main'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'app.mjs'), 'export const x = 1;\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', 'app.mjs'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' });

  // Repo-local .agents/acceptance.json with a custom probe pattern
  fs.mkdirSync(path.join(repoDir, '.agents'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, '.agents', 'acceptance.json'),
    JSON.stringify({
      schema: 1,
      probes: [{ id: 'custom', kind: 'cli', command: 'node scripts/custom-obs.mjs', when: 'post-deploy' }],
      probeCommandPatterns: ['scripts/custom-obs\\.mjs'],
      observationArtifacts: { requireFreshSinceDeploy: true, patterns: ['scratch/*.png'] },
    }),
    'utf8'
  );

  // Built-in & custom probe detection without changing isTestCommand semantics
  const probeAnalysis = analyzeShellCommand('npm run probe:live -- --clip', { worktreePath: repoDir });
  assert.equal(probeAnalysis.isObservationCommand, true);
  assert.equal(probeAnalysis.isTestCommand, false);
  const testAnalysis = analyzeShellCommand('npm test', { worktreePath: repoDir });
  assert.equal(testAnalysis.isTestCommand, true);
  assert.equal(testAnalysis.isObservationCommand, false);

  const cid = 'conv-obs-fresh-1';
  const logDir = path.join(brainDir, cid, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const probeAtIso = '2026-12-01T10:05:00Z';
  const probeAtMs = Date.parse(probeAtIso);
  const rows = [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      created_at: '2026-12-01T10:04:00Z',
      tool_calls: [
        {
          id: 'p1',
          name: 'run_command',
          args: { CommandLine: 'API_KEY=fake_token_1234567890 node scripts/custom-obs.mjs', Cwd: repoDir },
        },
      ],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      source: 'MODEL',
      status: 'DONE',
      tool_call_id: 'p1',
      content: `Created At: 2026-12-01T10:04:55Z\nCompleted At: ${probeAtIso}\nCommand exited with code 0.\nOK`,
    },
  ];
  fs.writeFileSync(path.join(logDir, 'transcript_full.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  // 1. Cross-repo deploy-meta.json pointing to repo-b must NOT pollute repo-a
  const deployMetaPath = path.join(stateDir, 'deploy-meta.json');
  fs.writeFileSync(
    deployMetaPath,
    JSON.stringify({ schema: 1, worktreePath: otherRepoDir, deployedAt: probeAtMs + 60_000 }),
    'utf8'
  );
  const rIsolated = await buildEvidenceReceipt(
    { cid, repoRoot: repoDir, worktreePath: repoDir },
    { allowUnregistered: true, brainDir, stateDir, deployMetaPath }
  );
  assert.equal(rIsolated.observation.acceptanceConfigPresent, true);
  assert.equal(rIsolated.observation.probeCount, 1);
  assert.equal(rIsolated.observation.probeRuns, 1);
  assert.equal(rIsolated.observation.passedProbeRuns, 1);
  assert.equal(rIsolated.observation.deployedAt, null);
  assert.equal(rIsolated.observation.freshSinceDeploy, null);
  assert.equal(rIsolated.observation.status, 'fresh_observed');
  assert.equal(rIsolated.summary.observationStatus, 'fresh_observed');

  // 2. Deploy AFTER probe -> stale_pre_deploy + warning
  fs.writeFileSync(
    deployMetaPath,
    JSON.stringify({ schema: 1, worktreePath: repoDir, deployedAt: probeAtMs + 60_000 }),
    'utf8'
  );
  const rStale = await buildEvidenceReceipt(
    { cid, repoRoot: repoDir, worktreePath: repoDir },
    { allowUnregistered: true, brainDir, stateDir, deployMetaPath }
  );
  assert.equal(rStale.observation.status, 'stale_pre_deploy');
  assert.equal(rStale.observation.freshSinceDeploy, false);
  assert.equal(rStale.summary.observationStatus, 'stale_pre_deploy');
  assert.equal(rStale.summary.freshSinceDeploy, false);
  assert.ok(rStale.warnings.includes('observation_stale_before_deploy'));
  assert.notEqual(rStale.fingerprint, rIsolated.fingerprint);

  // 3. Unbacked scratch artifact alone cannot fake fresh_observed (stays stale_pre_deploy)
  const scratchDir = path.join(brainDir, cid, 'scratch');
  fs.mkdirSync(scratchDir, { recursive: true });
  const snapPath = path.join(scratchDir, 'probe-clip.png');
  fs.writeFileSync(snapPath, 'fake-png-bytes', 'utf8');
  const postDeployDate = new Date(probeAtMs + 120_000);
  fs.utimesSync(snapPath, postDeployDate, postDeployDate);

  const rUnbacked = await buildEvidenceReceipt(
    { cid, repoRoot: repoDir, worktreePath: repoDir },
    { allowUnregistered: true, brainDir, stateDir, deployMetaPath }
  );
  assert.equal(rUnbacked.observation.status, 'stale_pre_deploy');
  assert.equal(rUnbacked.observation.freshSinceDeploy, false);
  assert.equal(rUnbacked.observation.matchedArtifactsCount, 0);

  // 3b. Adding a passed post-deploy probe command matching the artifact window flips to fresh_observed
  const postProbeRows = [
    {
      step_index: 5,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      created_at: new Date(probeAtMs + 119_000).toISOString(),
      tool_calls: [
        {
          id: 'tc-obs-2',
          name: 'run_command',
          args: { CommandLine: 'API_KEY=fake_token_1234567890 node scripts/custom-obs.mjs --post-deploy', Cwd: repoDir },
        },
      ],
    },
    {
      step_index: 6,
      type: 'GENERIC',
      source: 'MODEL',
      status: 'DONE',
      tool_call_id: 'tc-obs-2',
      content: `Created At: ${new Date(probeAtMs + 119_500).toISOString()}\nCompleted At: ${new Date(probeAtMs + 121_000).toISOString()}\nCommand exited with code 0.\nOK`,
    },
  ];
  fs.appendFileSync(
    path.join(logDir, 'transcript_full.jsonl'),
    `${postProbeRows.map((r) => JSON.stringify(r)).join('\n')}\n`,
    'utf8'
  );

  const rFresh = await buildEvidenceReceipt(
    { cid, repoRoot: repoDir, worktreePath: repoDir },
    { allowUnregistered: true, brainDir, stateDir, deployMetaPath }
  );
  assert.equal(rFresh.observation.status, 'fresh_observed');
  assert.equal(rFresh.observation.freshSinceDeploy, true);
  assert.equal(rFresh.observation.freshArtifactsCount, 1);
  assert.equal(rFresh.observation.matchedArtifactsCount, 1);
  assert.equal(rFresh.warnings.includes('observation_stale_before_deploy'), false);

  // 4. Remote sanitization redacts observation command secrets & antiCheat.advisories paths
  const remote = sanitizeReceiptForRemote({
    ...rFresh,
    antiCheat: {
      available: true,
      passed: true,
      testFilesTouched: 1,
      assertionsAdded: 1,
      assertionsRemoved: 2,
      violations: [],
      advisories: [
        { code: 'assertion_count_decreased', file: '.env', detail: 'secret API_KEY=fake_secret_987654321' },
      ],
    },
  });
  assert.equal(remote.observation.status, 'fresh_observed');
  assert.equal(remote.observation.lastObservationCommand.includes('fake_token_1234567890'), false);
  assert.equal(remote.antiCheat.advisories.length, 1);
  assert.equal(remote.antiCheat.advisories[0].file, '[sensitive:.env]');
  assert.equal(remote.antiCheat.advisories[0].detail.includes('fake_secret_987654321'), false);

  // 5. Markdown omits (+N/-M assertions) bragging and shows clean Passed (1 advisory) + Observation line
  const mdEn = formatReceiptMarkdown(
    {
      ...rFresh,
      antiCheat: {
        available: true,
        passed: true,
        testFilesTouched: 1,
        assertionsAdded: 1,
        assertionsRemoved: 2,
        violations: [],
        advisories: [{ code: 'assertion_count_decreased', file: '(summary)', detail: 'decreased' }],
      },
    },
    { lang: 'en' }
  );
  assert.ok(mdEn.includes('✅ Passed (1 advisory)'));
  assert.equal(mdEn.includes('assertions)'), false);
  assert.ok(mdEn.includes('**Observation**'));
  assert.ok(mdEn.includes('fresh_observed'));
});
