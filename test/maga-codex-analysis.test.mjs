import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(__filename), '..');
const PLUGIN_DIR = path.join(REPO, 'studio', 'plugin', 'maga-codex');
const OPUS_GATE_SKILL_PATH = path.join(REPO, 'studio', 'plugin', 'maga-opus-gate', 'skills', 'opus-gate', 'SKILL.md');
const realNative = fs.realpathSync.native || fs.realpathSync;

const { CODEX_PLUGIN_FILES } = await import('../studio/daemon/codex-service.mjs');
const { summarizeCodexTelemetry } = await import('../studio/plugin/maga-codex/mcp/lib/codex-quota.mjs');
const {
  DEFAULT_ANALYSIS_SCHEMA_PATH,
  DEFAULT_REVIEW_MODE,
  DEFAULT_REVIEW_SCHEMA_PATH,
  VALID_REVIEW_MODES,
  buildCodexReviewPrompt,
  normalizeReviewMode,
  reconcileObservedCommands,
  resolveReviewSchemaPath,
  validateAnalysisPayload,
  validateReviewModePayload,
} = await import('../studio/plugin/maga-codex/mcp/lib/codex-review-modes.mjs');
const {
  ACTIVE_REVIEW_SESSIONS,
  MAX_INLINE_REVIEW_CHARS,
  MAX_REVIEW_RESUME_INPUT_TOKENS,
  MAX_REVIEW_RESUME_ROUNDS,
  classifyCodexExecFailure,
  compactReviewResult,
  runCodexReview,
} = await import('../studio/plugin/maga-codex/mcp/lib/codex-runner.mjs');
const {
  buildCodexExecPrompt,
  runCodexResume,
} = await import('../studio/plugin/maga-codex/mcp/lib/codex-exec.mjs');
const {
  getCodexSessionBinding,
  recordCodexSessionBinding,
  resolveSessionBindingsPath,
} = await import('../studio/plugin/maga-codex/mcp/lib/codex-sessions.mjs');
const { MCP_TOOLS, handleToolCall } = await import('../studio/plugin/maga-codex/mcp/codex-mcp-server.mjs');

function makeTempSandbox(prefix = 'maga-codex-analysis-') {
  const root = realNative(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const homeDir = path.join(root, 'home');
  const codexHome = path.join(homeDir, '.codex');
  const stateDir = path.join(root, 'state');
  const repoA = path.join(homeDir, 'Developer', 'repo-a');
  const repoB = path.join(homeDir, 'Developer', 'repo-b');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(path.join(repoA, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoB, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoA, 'src', 'index.mjs'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(repoB, 'src', 'index.mjs'), 'export const b = 2;\n', 'utf8');
  return {
    root,
    homeDir,
    codexHome,
    stateDir,
    repoA,
    repoB,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function makeMockExec(gitRoots = {}) {
  return (cmd, args) => {
    if (cmd === 'git') {
      const cIdx = args.indexOf('-C');
      const cwd = cIdx !== -1 ? args[cIdx + 1] : '';
      if (args.includes('--show-toplevel') || args.includes('--is-inside-work-tree')) {
        if (gitRoots[cwd]) return args.includes('--show-toplevel') ? `${gitRoots[cwd]}\n` : 'true\n';
        const err = new Error('not a git repo');
        err.status = 128;
        throw err;
      }
      if (args.includes('status')) return '';
      if (args.includes('diff')) return '';
    }
    if (cmd === 'codex' && args[0] === '--version') return 'codex-cli 0.174.0\n';
    const err = new Error(`Unexpected exec: ${cmd} ${args.join(' ')}`);
    err.code = 'ENOENT';
    throw err;
  };
}

function makeFakeChild(pid = 55001) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdinChunks = [];
  child.stdin = new PassThrough();
  child.stdin.on('data', (c) => child.stdinChunks.push(c.toString('utf8')));
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  return child;
}

function walkPluginFiles(rootDir, relPrefix = '') {
  const out = [];
  for (const ent of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
    const abs = path.join(rootDir, ent.name);
    if (ent.isDirectory()) out.push(...walkPluginFiles(abs, rel));
    else out.push(rel);
  }
  return out.sort();
}

test('Static parity: analysis-schema, CODEX_PLUGIN_FILES completeness, I5 standalone & prompt/skill guidance', () => {
  const schema = JSON.parse(fs.readFileSync(DEFAULT_ANALYSIS_SCHEMA_PATH, 'utf8'));
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, [
    'verdict',
    'summary',
    'verified_evidence',
    'recommendations',
    'open_risks',
    'commands_run',
  ]);
  assert.deepEqual(schema.properties.verdict.enum, ['ALIGN', 'CHALLENGE', 'REVISE']);
  assert.equal(schema.properties.verified_evidence.items.additionalProperties, false);
  assert.deepEqual(schema.properties.verified_evidence.items.required, ['claim', 'source', 'finding']);

  // Every file in studio/plugin/maga-codex/ must be registered in CODEX_PLUGIN_FILES so deploy/sync never misses one.
  assert.ok(CODEX_PLUGIN_FILES.includes('mcp/lib/codex-review-modes.mjs'));
  assert.ok(CODEX_PLUGIN_FILES.includes('mcp/lib/codex-review-output.mjs'));
  assert.ok(CODEX_PLUGIN_FILES.includes('mcp/lib/analysis-schema.json'));
  assert.ok(CODEX_PLUGIN_FILES.includes('mcp/lib/codex-sessions.mjs'));
  assert.deepEqual([...CODEX_PLUGIN_FILES].sort(), walkPluginFiles(PLUGIN_DIR));

  // I5 standalone & < 700L ceiling on mcp/lib/*.mjs (< 300L on codex-review-output.mjs)
  const importRe = /(?:import|export)\s+(?:[^'"`]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  for (const rel of [
    'mcp/lib/codex-policy.mjs',
    'mcp/lib/codex-quota.mjs',
    'mcp/lib/codex-review-modes.mjs',
    'mcp/lib/codex-review-output.mjs',
    'mcp/lib/codex-runner.mjs',
    'mcp/lib/codex-sessions.mjs',
    'mcp/codex-mcp-server.mjs',
  ]) {
    const src = fs.readFileSync(path.join(PLUGIN_DIR, rel), 'utf8');
    const lines = src.split('\n').length;
    const cap = rel === 'mcp/lib/codex-review-output.mjs' ? 300 : 700;
    assert.ok(lines < cap, `${rel} should stay < ${cap} lines (got ${lines})`);
    importRe.lastIndex = 0;
    let m;
    while ((m = importRe.exec(src)) !== null) {
      const spec = m[1];
      if (spec.startsWith('node:')) continue;
      assert.ok(spec.startsWith('./') && !spec.includes('..'), `I5 violation in ${rel}: ${spec}`);
    }
  }

  // Prompt & skill contracts (honest PARTIAL + opt-in Dual-Expert + analysis/resume docs)
  const execPrompt = buildCodexExecPrompt('Implement feature', ['src/a.mjs']);
  assert.match(execPrompt, /status: "PARTIAL"/);
  assert.match(execPrompt, /risks_or_notes/);
  assert.match(execPrompt, /loopback bind EPERM/i);

  const reviewSkill = fs.readFileSync(path.join(PLUGIN_DIR, 'skills', 'codex-review', 'SKILL.md'), 'utf8');
  assert.match(reviewSkill, /mode: "analysis"/);
  assert.match(reviewSkill, /ephemeral: false/);
  assert.match(reviewSkill, /session_id/);
  assert.match(reviewSkill, /codexRelayAllowedRepos/);
  assert.match(reviewSkill, /Best-fit scope/i);
  assert.match(reviewSkill, /Parent Signal Filter/i);
  assert.match(reviewSkill, /2 resume rounds/i);
  assert.match(reviewSkill, /2M cumulative input tokens/i);
  assert.match(reviewSkill, /report_path/);
  assert.match(reviewSkill, /codex_quota_exhausted/);

  const execSkill = fs.readFileSync(path.join(PLUGIN_DIR, 'skills', 'codex-exec', 'SKILL.md'), 'utf8');
  assert.match(execSkill, /PARTIAL/);
  assert.match(execSkill, /loopback bind `EPERM`/);

  const opusSkill = fs.readFileSync(OPUS_GATE_SKILL_PATH, 'utf8');
  assert.match(opusSkill, /Optional Dual-Expert Protocol/i);
  assert.match(opusSkill, /explicitly requests \*\*both\*\*/i);
  assert.match(opusSkill, /<= 3` tool-call read budget/);
});

test('codex-review-modes: mode normalization, schema routing, analysis validation & redacted command merge', () => {
  assert.equal(DEFAULT_REVIEW_MODE, 'code_review');
  assert.deepEqual([...VALID_REVIEW_MODES].sort(), ['analysis', 'code_review']);
  assert.deepEqual(normalizeReviewMode(undefined), { ok: true, mode: 'code_review' });
  assert.deepEqual(normalizeReviewMode('ANALYSIS'), { ok: true, mode: 'analysis' });
  assert.equal(normalizeReviewMode('write').ok, false);

  assert.equal(resolveReviewSchemaPath('code_review'), DEFAULT_REVIEW_SCHEMA_PATH);
  assert.equal(resolveReviewSchemaPath('analysis'), DEFAULT_ANALYSIS_SCHEMA_PATH);
  assert.equal(resolveReviewSchemaPath('analysis', { schemaPath: '/custom/schema.json' }), '/custom/schema.json');

  const analysisPrompt = buildCodexReviewPrompt('Compare architectures', ['src/index.mjs'], { mode: 'analysis' });
  assert.match(analysisPrompt, /architecture, design, or experiment analysis/);
  assert.match(analysisPrompt, /materiality-first/i);
  assert.match(analysisPrompt, /plain-language bottom line/i);
  assert.match(analysisPrompt, /at most 3 material unknowns/i);
  assert.match(analysisPrompt, /Do NOT demand production-grade defensive hardening/i);
  assert.match(analysisPrompt, /verified_evidence/);
  assert.match(analysisPrompt, /Focus Files:\n- src\/index\.mjs/);
  assert.match(analysisPrompt, /Analysis Request:\nCompare architectures/);

  const resumedAnalysisPrompt = buildCodexReviewPrompt('Check Round 2', [], {
    mode: 'analysis',
    isResume: true,
    sessionId: 'sess_analysis_01',
  });
  assert.match(resumedAnalysisPrompt, /resuming read-only analysis session 'sess_analysis_01'/);

  const valid = validateAnalysisPayload({
    verdict: 'CHALLENGE',
    summary: 'Flagged a concrete race.',
    verified_evidence: [{ claim: 'Mutex covers resume', source: 'codex-runner.mjs:480', finding: 'Verified' }],
    recommendations: ['Add regression test'],
    open_risks: ['win32: unverified-live'],
    commands_run: ['git status'],
  });
  assert.equal(valid.valid, true);
  assert.equal(valid.value.verdict, 'CHALLENGE');
  assert.equal(validateReviewModePayload('analysis', valid.value).valid, true);

  assert.equal(validateAnalysisPayload({ ...valid.value, verdict: 'APPROVE' }).valid, false);
  assert.equal(validateAnalysisPayload({ ...valid.value, extra: 1 }).valid, false);
  assert.equal(
    validateAnalysisPayload({ ...valid.value, verified_evidence: [{ claim: 'x', source: '', finding: 'y' }] }).valid,
    false
  );

  const fakeSecret = ['sk', 'SECRET_CMD_TOKEN_99999'].join('-');
  const reconciled = reconcileObservedCommands(
    ['git status --short', `curl -H "Authorization: Bearer ${fakeSecret}"`, 'node --version'],
    ['git status --short', `env KEY=${fakeSecret} git diff`]
  );
  assert.equal(reconciled.commands_run.length, 2);
  assert.equal(reconciled.commands_run[0], 'git status --short');
  assert.equal(reconciled.commands_run.join('\n').includes(fakeSecret), false);
  assert.equal(reconciled.commands_reported_unobserved.length, 2);
  assert.match(reconciled.commands_reported_unobserved[0], /Bearer \*\*\*/);
  assert.equal(reconciled.commands_reported_unobserved[1], 'node --version');
  assert.equal(reconciled.commands_reported_unobserved.join('\n').includes(fakeSecret), false);

  const fallbackOnly = reconcileObservedCommands(['node --test', `Bearer ${fakeSecret}`], []);
  assert.equal(fallbackOnly.commands_run.length, 2);
  assert.equal(fallbackOnly.commands_run[0], 'node --test');
  assert.equal(fallbackOnly.commands_run.join('\n').includes(fakeSecret), false);
  assert.deepEqual(fallbackOnly.commands_reported_unobserved, []);

  // Shell-wrapped observed commands (e.g. Codex `/bin/zsh -lc 'cat hello.txt'`) cover bare model-reported commands without flagging false unobserved entries
  const shellWrapped = reconcileObservedCommands(
    ['cat hello.txt', 'fabricated-test-cmd'],
    ["/bin/zsh -lc 'cat hello.txt'"]
  );
  assert.deepEqual(shellWrapped.commands_run, ["/bin/zsh -lc 'cat hello.txt'"]);
  assert.deepEqual(shellWrapped.commands_reported_unobserved, ['fabricated-test-cmd']);
});

test('runCodexReview: analysis mode, observed commands_run ledger, telemetry & invalid_analysis_schema', async () => {
  const sb = makeTempSandbox();
  try {
    const execFn = makeMockExec({ [sb.repoA]: sb.repoA });
    let capturedArgs = null;
    let capturedStdin = '';
    const secretTok = ['sk', 'proj', 'OBSERVED_SECRET_123456'].join('-');

    const res = await runCodexReview(
      { cwd: sb.repoA, prompt: 'Evaluate design tradeoffs', mode: 'analysis', files: ['src/index.mjs'] },
      {
        homeDir: sb.homeDir,
        codexHome: sb.codexHome,
        stateDir: sb.stateDir,
        execFileSyncFn: execFn,
        env: {},
        spawnFn: (_bin, args) => {
          capturedArgs = args;
          const outFile = args[args.indexOf('-o') + 1];
          const child = makeFakeChild(56001);
          child.stdin.on('finish', () => { capturedStdin = child.stdinChunks.join(''); });
          setImmediate(() => {
            child.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: '019d_ephemeral_should_not_bind' })}\n`);
            child.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'git diff --stat' } })}\n`);
            child.stdout.write(`${JSON.stringify({ type: 'exec_command_end', command: ['curl', '-H', `Bearer ${secretTok}`, 'https://example.invalid'] })}\n`);
            child.stdout.write(`${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100_000, cached_input_tokens: 0, output_tokens: 10_000 } })}\n`);
            fs.writeFileSync(outFile, JSON.stringify({
              verdict: 'ALIGN',
              summary: 'Design aligns with CLI constraints.',
              verified_evidence: [{ claim: 'Read-only resume supported', source: 'codex exec resume --help', finding: 'Confirmed' }],
              recommendations: ['Keep --ephemeral default'],
              open_risks: [],
              commands_run: ['git diff --stat', 'fabricated-unobserved-cmd'],
            }), 'utf8');
            child.stdout.end();
            child.emit('close', 0, null);
          });
          return child;
        },
      }
    );

    assert.equal(res.ok, true);
    assert.equal(res.mode, 'analysis');
    assert.equal(res.verdict, 'ALIGN');
    assert.equal(res.verified_evidence.length, 1);
    assert.equal(res.session_id, undefined, 'default ephemeral call must not return a resumable session_id');
    assert.equal(getCodexSessionBinding('019d_ephemeral_should_not_bind', { stateDir: sb.stateDir }), null);

    // Schema & argv assertions
    assert.equal(capturedArgs[capturedArgs.indexOf('--output-schema') + 1], DEFAULT_ANALYSIS_SCHEMA_PATH);
    assert.ok(capturedArgs.includes('--ephemeral'));
    assert.ok(capturedArgs.includes('--sandbox'));
    assert.equal(capturedArgs[capturedArgs.indexOf('--sandbox') + 1], 'read-only');
    assert.match(capturedStdin, /Analysis Request:\nEvaluate design tradeoffs/);

    // Observed commands ledger is authoritative; unobserved model self-reports are separated (and both redacted)
    assert.equal(res.commands_run.length, 2);
    assert.equal(res.commands_run[0], 'git diff --stat');
    assert.match(res.commands_run[1], /Bearer \*\*\*/);
    assert.equal(res.commands_run.join('\n').includes(secretTok), false);
    assert.deepEqual(res.commands_reported_unobserved, ['fabricated-unobserved-cmd']);

    // Telemetry records kind: 'analysis' and evidence_count, and summarizeCodexTelemetry aggregates it under reviewRuns
    const telemetryLines = fs.readFileSync(path.join(sb.stateDir, 'codex-telemetry.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(telemetryLines.length, 1);
    assert.equal(telemetryLines[0].kind, 'analysis');
    assert.equal(telemetryLines[0].mode, 'analysis');
    assert.equal(telemetryLines[0].resumed, false);
    assert.equal(telemetryLines[0].evidence_count, 1);
    const summary = summarizeCodexTelemetry({ stateDir: sb.stateDir });
    assert.equal(summary.totalRuns, 1);
    assert.equal(summary.reviewRuns, 1);

    // Invalid mode rejected fail-closed
    const badMode = await runCodexReview({ cwd: sb.repoA, prompt: 'Check', mode: 'workspace_write' }, {
      homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir, execFileSyncFn: execFn, env: {},
    });
    assert.equal(badMode.ok, false);
    assert.equal(badMode.error, 'invalid_review_mode');

    // Invalid analysis schema yields invalid_analysis_schema + preserves observed commands_run
    const badSchema = await runCodexReview({ cwd: sb.repoA, prompt: 'Check', mode: 'analysis' }, {
      homeDir: sb.homeDir,
      codexHome: sb.codexHome,
      stateDir: sb.stateDir,
      execFileSyncFn: execFn,
      env: {},
      spawnFn: (_bin, args) => {
        const outFile = args[args.indexOf('-o') + 1];
        const child = makeFakeChild(56002);
        setImmediate(() => {
          child.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'ls -la' } })}\n`);
          fs.writeFileSync(outFile, JSON.stringify({ verdict: 'APPROVE', summary: 'wrong schema', findings: [], commands_run: [] }), 'utf8');
          child.stdout.end();
          child.emit('close', 0, null);
        });
        return child;
      },
    });
    assert.equal(badSchema.ok, false);
    assert.equal(badSchema.error, 'invalid_analysis_schema');
    assert.deepEqual(badSchema.commands_run, ['ls -la']);
  } finally {
    sb.cleanup();
  }
});

test('runCodexReview: read-only session_id persistence, resume argv order & fail-closed security matrix', async () => {
  const sb = makeTempSandbox();
  try {
    const execFn = makeMockExec({ [sb.repoA]: sb.repoA, [sb.repoB]: sb.repoB });
    const baseOpts = {
      homeDir: sb.homeDir,
      codexHome: sb.codexHome,
      stateDir: sb.stateDir,
      execFileSyncFn: execFn,
      env: {},
    };
    const sid = '019d1111-2222-7333-8444-555566667777';
    let turn1Args = null;
    let turn2Args = null;

    // Turn 1: ephemeral: false persists binding for analysis mode
    const t1 = await runCodexReview(
      { cwd: sb.repoA, prompt: 'Turn 1 analysis', mode: 'analysis', ephemeral: false },
      {
        ...baseOpts,
        now: () => 1_800_000_001_000,
        spawnFn: (_bin, args) => {
          turn1Args = args;
          const outFile = args[args.indexOf('-o') + 1];
          const child = makeFakeChild(57001);
          setImmediate(() => {
            child.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: sid })}\n`);
            fs.writeFileSync(outFile, JSON.stringify({
              verdict: 'REVISE',
              summary: 'Initial round.',
              verified_evidence: [{ claim: 'A', source: 'src/index.mjs:1', finding: 'ok' }],
              recommendations: ['Inspect B'],
              open_risks: [],
              commands_run: ['git diff --stat', 'fabricated-unobserved-cmd'],
            }), 'utf8');
            child.stdout.end();
            child.emit('close', 0, null);
          });
          return child;
        },
      }
    );
    assert.equal(t1.ok, true);
    assert.equal(t1.session_id, sid);
    assert.equal(turn1Args.includes('--ephemeral'), false);

    const bound = getCodexSessionBinding(sid, { stateDir: sb.stateDir });
    assert.equal(bound?.mode, 'analysis');
    assert.equal(bound?.canonical_cwd, sb.repoA);
    const initialLastUsed = bound?.last_used_at;

    // Turn 2: valid read-only resume verifies exact Codex 0.174.0 argv order and updates last_used_at
    const t2 = await runCodexReview(
      { cwd: sb.repoA, prompt: 'Turn 2 delta', mode: 'analysis', session_id: sid },
      {
        ...baseOpts,
        now: () => 1_800_000_099_000,
        spawnFn: (_bin, args) => {
          turn2Args = args;
          const outFile = args[args.indexOf('-o') + 1];
          const child = makeFakeChild(57002);
          setImmediate(() => {
            child.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'git log -1' } })}\n`);
            fs.writeFileSync(outFile, JSON.stringify({
              verdict: 'ALIGN',
              summary: 'Round 2 converged.',
              verified_evidence: [{ claim: 'B', source: 'src/index.mjs:1', finding: 'confirmed' }],
              recommendations: [],
              open_risks: [],
              commands_run: ['git diff --stat', 'fabricated-unobserved-cmd'],
            }), 'utf8');
            child.stdout.end();
            child.emit('close', 0, null);
          });
          return child;
        },
      }
    );
    assert.equal(t2.ok, true);
    assert.equal(t2.session_id, sid);
    assert.equal(t2.verdict, 'ALIGN');
    assert.deepEqual(t2.commands_run, ['git log -1']);

    // Argv snapshot: -C and --sandbox read-only strictly before 'resume', -c sandbox_mode="read-only", --output-schema, NEVER workspace-write or --ephemeral
    const resumeIdx = turn2Args.indexOf('resume');
    assert.ok(resumeIdx > 0, `expected resume subcommand in ${JSON.stringify(turn2Args)}`);
    assert.deepEqual(turn2Args.slice(0, resumeIdx + 1), ['exec', '-C', sb.repoA, '--sandbox', 'read-only', 'resume']);
    assert.ok(turn2Args.includes('sandbox_mode="read-only"'));
    assert.ok(turn2Args.includes('approval_policy="never"'));
    assert.equal(turn2Args[turn2Args.indexOf('--output-schema') + 1], DEFAULT_ANALYSIS_SCHEMA_PATH);
    assert.deepEqual(turn2Args.slice(-2), [sid, '-']);
    assert.equal(turn2Args.some((a) => /workspace-write|danger-full-access|--ephemeral/i.test(a)), false);

    const touched = getCodexSessionBinding(sid, { stateDir: sb.stateDir });
    assert.notEqual(touched?.last_used_at, initialLastUsed);

    // Fail-closed rejections (must NOT spawn)
    let unexpectedSpawn = false;
    const guardSpawn = () => { unexpectedSpawn = true; return makeFakeChild(57999); };

    // 1. Invalid session_id (empty / malformed)
    for (const badId of ['', '   ', '../escape']) {
      const r = await runCodexReview({ cwd: sb.repoA, prompt: 'X', mode: 'analysis', session_id: badId }, { ...baseOpts, spawnFn: guardSpawn });
      assert.equal(r.ok, false);
      assert.equal(r.error, 'invalid_session_id');
    }

    // 2. Unknown / unbound session_id
    const unbound = await runCodexReview({ cwd: sb.repoA, prompt: 'X', mode: 'analysis', session_id: 'unknown_session_123456' }, { ...baseOpts, spawnFn: guardSpawn });
    assert.equal(unbound.ok, false);
    assert.equal(unbound.error, 'session_not_bound');

    // 3. Cross-mode: analysis -> code_review (explicit or omitted default)
    const crossReview = await runCodexReview({ cwd: sb.repoA, prompt: 'X', mode: 'code_review', session_id: sid }, { ...baseOpts, spawnFn: guardSpawn });
    assert.equal(crossReview.ok, false);
    assert.equal(crossReview.error, 'session_mode_mismatch');

    const crossDefault = await runCodexReview({ cwd: sb.repoA, prompt: 'X', session_id: sid }, { ...baseOpts, spawnFn: guardSpawn });
    assert.equal(crossDefault.ok, false);
    assert.equal(crossDefault.error, 'session_mode_mismatch');
    assert.match(crossDefault.message, /Pass mode: "analysis"/);

    // 4. Cross-mode: exec session -> codex_review (both modes)
    const execSid = '019d_exec_bound_session_001';
    recordCodexSessionBinding({
      session_id: execSid,
      canonical_cwd: sb.repoA,
      mode: 'exec',
      provider_id: 'openai',
      base_url: '',
    }, { stateDir: sb.stateDir });
    for (const m of ['code_review', 'analysis']) {
      const r = await runCodexReview({ cwd: sb.repoA, prompt: 'X', mode: m, session_id: execSid }, { ...baseOpts, spawnFn: guardSpawn });
      assert.equal(r.ok, false);
      assert.equal(r.error, 'session_mode_mismatch');
    }

    // 5. Cross-cwd
    const crossCwd = await runCodexReview({ cwd: sb.repoB, prompt: 'X', mode: 'analysis', session_id: sid }, { ...baseOpts, spawnFn: guardSpawn });
    assert.equal(crossCwd.ok, false);
    assert.equal(crossCwd.error, 'session_cwd_mismatch');

    // 6. Cross-provider / relay switch
    fs.writeFileSync(path.join(sb.codexHome, 'config.toml'), 'model_provider = "sui"\n[model_providers.sui]\nbase_url = "https://www.sui-xiang.net/v1"\n', 'utf8');
    fs.writeFileSync(path.join(sb.stateDir, 'studio-prefs.json'), JSON.stringify({ codexRelayAllowedRepos: [sb.repoA] }), 'utf8');
    const crossProv = await runCodexReview({ cwd: sb.repoA, prompt: 'X', mode: 'analysis', session_id: sid }, { ...baseOpts, spawnFn: guardSpawn });
    assert.equal(crossProv.ok, false);
    assert.equal(crossProv.error, 'session_provider_mismatch');
    fs.rmSync(path.join(sb.codexHome, 'config.toml'), { force: true });

    // 7. Concurrent same-session serialization (session_busy) & clean release
    const activeSessions = new Set();
    let heldChild = null;
    const pRunning = runCodexReview(
      { cwd: sb.repoA, prompt: 'Hold', mode: 'analysis', session_id: sid },
      {
        ...baseOpts,
        activeSessions,
        spawnFn: (_bin, args) => {
          heldChild = makeFakeChild(57010);
          heldChild._outFile = args[args.indexOf('-o') + 1];
          return heldChild;
        },
      }
    );
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(activeSessions.has(sid), true);
    const busyRes = await runCodexReview(
      { cwd: sb.repoA, prompt: 'Overlap', mode: 'analysis', session_id: sid },
      { ...baseOpts, activeSessions, spawnFn: guardSpawn }
    );
    assert.equal(busyRes.ok, false);
    assert.equal(busyRes.error, 'session_busy');

    fs.writeFileSync(heldChild._outFile, JSON.stringify({
      verdict: 'ALIGN', summary: 'Done', verified_evidence: [], recommendations: [], open_risks: [], commands_run: [],
    }), 'utf8');
    heldChild.emit('close', 0, null);
    assert.equal((await pRunning).ok, true);
    assert.equal(activeSessions.has(sid), false);
    assert.equal(ACTIVE_REVIEW_SESSIONS.size, 0);
    assert.equal(unexpectedSpawn, false);
  } finally {
    sb.cleanup();
  }
});

test('runCodexReview: binding persistence failure surfaces warning cleanly, and MCP tools forward new fields', async () => {
  const sb = makeTempSandbox();
  try {
    const execFn = makeMockExec({ [sb.repoA]: sb.repoA });
    const bindingsPath = resolveSessionBindingsPath({ stateDir: sb.stateDir });
    const lockPath = `${bindingsPath}.lock`;
    // Simulate a live lock held by current process so persistence times out cleanly without throwing.
    fs.writeFileSync(lockPath, `${process.pid}:${Date.now()}\n`, 'utf8');

    const res = await runCodexReview(
      { cwd: sb.repoA, prompt: 'Analyze with lock contention', mode: 'analysis', ephemeral: false },
      {
        homeDir: sb.homeDir,
        codexHome: sb.codexHome,
        stateDir: sb.stateDir,
        execFileSyncFn: execFn,
        lockMaxWaitMs: 0,
        lockStaleMs: 60_000,
        env: {},
        spawnFn: (_bin, args) => {
          const outFile = args[args.indexOf('-o') + 1];
          const child = makeFakeChild(58001);
          setImmediate(() => {
            child.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: '019d_lock_fail_session' })}\n`);
            fs.writeFileSync(outFile, JSON.stringify({
              verdict: 'ALIGN',
              summary: 'Done despite lock failure.',
              verified_evidence: [],
              recommendations: [],
              open_risks: ['Existing risk'],
              commands_run: [],
            }), 'utf8');
            child.stdout.end();
            child.emit('close', 0, null);
          });
          return child;
        },
      }
    );
    fs.rmSync(lockPath, { force: true });

    assert.equal(res.ok, true);
    assert.equal(res.session_id, '019d_lock_fail_session');
    assert.equal(res.session_resumable, false);
    assert.match(res.session_binding_warning, /Session binding could not be persisted/);
    assert.equal(res.open_risks.length, 2);
    assert.match(res.open_risks[1], /Session binding could not be persisted/);

    // Verify MCP tool schema & forwarding
    const reviewTool = MCP_TOOLS.find((t) => t.name === 'codex_review');
    assert.ok(reviewTool);
    assert.deepEqual(reviewTool.inputSchema.properties.mode.enum, ['code_review', 'analysis']);
    assert.equal(reviewTool.inputSchema.properties.ephemeral.type, 'boolean');
    assert.equal(reviewTool.inputSchema.properties.session_id.type, 'string');

    let forwarded = null;
    const callRes = await handleToolCall(
      'codex_review',
      {
        cwd: sb.repoA,
        prompt: 'Forward check',
        mode: 'analysis',
        ephemeral: false,
        session_id: '019d_forward_test',
        extra_ignored: 'nope',
      },
      {
        runCodexReviewFn: async (cleanArgs) => {
          forwarded = cleanArgs;
          return { ok: true, mode: 'analysis', verdict: 'ALIGN' };
        },
      }
    );
    assert.equal(callRes.isError, false);
    assert.deepEqual(forwarded, {
      cwd: sb.repoA,
      prompt: 'Forward check',
      mode: 'analysis',
      ephemeral: false,
      session_id: '019d_forward_test',
    });

    // Cross-check: a real linked worktree bound to an analysis or code_review session MUST fail closed with session_mode_mismatch on codex_resume (write path)
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    };
    const gitIn = (dir, args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: gitEnv });
    const mainRepo = path.join(sb.root, 'main-repo');
    const wtDir = path.join(sb.root, 'wt-feat');
    fs.mkdirSync(path.join(mainRepo, 'src'), { recursive: true });
    gitIn(mainRepo, ['init', '-b', 'main']);
    fs.writeFileSync(path.join(mainRepo, 'src', 'index.mjs'), 'export const v = 1;\n', 'utf8');
    gitIn(mainRepo, ['add', '.']);
    gitIn(mainRepo, ['commit', '-m', 'init']);
    gitIn(mainRepo, ['worktree', 'add', '-b', 'feat/read-only-check', wtDir]);
    const realWtDir = realNative(wtDir);

    recordCodexSessionBinding({
      session_id: '019d_analysis_only_001',
      canonical_cwd: realWtDir,
      mode: 'analysis',
      provider_id: 'openai',
      base_url: '',
    }, { stateDir: sb.stateDir });
    const resumeAttempt = await runCodexResume(
      { cwd: realWtDir, session_id: '019d_analysis_only_001', prompt: 'Try write escalation', owned_files: ['src/index.mjs'] },
      {
        homeDir: sb.homeDir,
        codexHome: sb.codexHome,
        stateDir: sb.stateDir,
        env: { AGY_CODEX_EXEC_ENABLED: '1' },
      }
    );
    assert.equal(resumeAttempt.ok, false);
    assert.equal(resumeAttempt.code, 'session_mode_mismatch');

    // Also verify code_review mode read-only resume passes review-schema.json and updates last_used_at
    const reviewSid = '019d_code_review_ro_001';
    recordCodexSessionBinding({
      session_id: reviewSid,
      canonical_cwd: sb.repoA,
      mode: 'code_review',
      provider_id: 'openai',
      base_url: '',
    }, { stateDir: sb.stateDir });
    let reviewResumeArgs = null;
    const reviewResume = await runCodexReview(
      { cwd: sb.repoA, prompt: 'Recheck finding 1', session_id: reviewSid },
      {
        homeDir: sb.homeDir,
        codexHome: sb.codexHome,
        stateDir: sb.stateDir,
        execFileSyncFn: execFn,
        env: {},
        spawnFn: (_bin, args) => {
          reviewResumeArgs = args;
          const outFile = args[args.indexOf('-o') + 1];
          const child = makeFakeChild(58002);
          setImmediate(() => {
            fs.writeFileSync(outFile, JSON.stringify({
              verdict: 'APPROVE',
              summary: 'Finding resolved.',
              findings: [],
              commands_run: [],
            }), 'utf8');
            child.stdout.end();
            child.emit('close', 0, null);
          });
          return child;
        },
      }
    );
    assert.equal(reviewResume.ok, true);
    assert.equal(reviewResume.mode, 'code_review');
    assert.equal(reviewResume.session_id, reviewSid);
    assert.equal(reviewResumeArgs[reviewResumeArgs.indexOf('--output-schema') + 1], DEFAULT_REVIEW_SCHEMA_PATH);
    assert.deepEqual(reviewResumeArgs.slice(0, 6), ['exec', '-C', sb.repoA, '--sandbox', 'read-only', 'resume']);
  } finally {
    sb.cleanup();
  }
});

test('codex_review anti-snowball resume budget: 2-round & 2M-token enforcement, failure non-charge & legacy defaults', async () => {
  assert.equal(MAX_REVIEW_RESUME_ROUNDS, 2);
  assert.equal(MAX_REVIEW_RESUME_INPUT_TOKENS, 2_000_000);
  const sb = makeTempSandbox('maga-codex-budget-');
  try {
    const execFn = makeMockExec({ [sb.repoA]: sb.repoA });
    let spawnCount = 0;
    const makeReviewSpawner = (sid, inputTokens, failExit = false) => (_bin, args) => {
      spawnCount += 1;
      const outFile = args[args.indexOf('-o') + 1];
      const child = makeFakeChild(59000 + spawnCount);
      setImmediate(() => {
        if (failExit) {
          child.stderr.write('429 Too Many Requests; try again in 5 minutes\n');
          child.stdout.end();
          child.emit('close', 1, null);
          return;
        }
        if (sid) child.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: sid })}\n`);
        child.stdout.write(`${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: inputTokens, cached_input_tokens: 0, output_tokens: 5_000 } })}\n`);
        fs.writeFileSync(outFile, JSON.stringify({
          verdict: 'REVISE', summary: 'Checked.', findings: [], commands_run: [],
        }), 'utf8');
        child.stdout.end();
        child.emit('close', 0, null);
      });
      return child;
    };
    const baseOpts = { homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir, execFileSyncFn: execFn, env: {} };

    // Turn 1 -> 400k tokens, resume_count = 0
    const sidRounds = '019d_budget_rounds_001';
    const r0 = await runCodexReview({ cwd: sb.repoA, prompt: 'Init', ephemeral: false }, { ...baseOpts, spawnFn: makeReviewSpawner(sidRounds, 400_000) });
    assert.equal(r0.ok, true);
    assert.equal(getCodexSessionBinding(sidRounds, { stateDir: sb.stateDir }).resume_count, 0);
    assert.equal(getCodexSessionBinding(sidRounds, { stateDir: sb.stateDir }).cumulative_input_tokens, 400_000);

    // Failed resume (quota exhausted) must NOT increment resume_count
    const rFail = await runCodexReview({ cwd: sb.repoA, prompt: 'Quota hit', session_id: sidRounds }, { ...baseOpts, spawnFn: makeReviewSpawner(null, 0, true) });
    assert.equal(rFail.ok, false);
    assert.equal(rFail.error, 'codex_quota_exhausted');
    assert.equal(getCodexSessionBinding(sidRounds, { stateDir: sb.stateDir }).resume_count, 0);

    // Resume #1 (500k) -> allowed, cumulative 900k, resume_count = 1
    const r1 = await runCodexReview({ cwd: sb.repoA, prompt: 'R1', session_id: sidRounds }, { ...baseOpts, spawnFn: makeReviewSpawner(null, 500_000) });
    assert.equal(r1.ok, true);
    assert.equal(getCodexSessionBinding(sidRounds, { stateDir: sb.stateDir }).resume_count, 1);
    assert.equal(getCodexSessionBinding(sidRounds, { stateDir: sb.stateDir }).cumulative_input_tokens, 900_000);

    // Resume #2 (300k) -> allowed, cumulative 1.2M, resume_count = 2
    const r2 = await runCodexReview({ cwd: sb.repoA, prompt: 'R2', session_id: sidRounds }, { ...baseOpts, spawnFn: makeReviewSpawner(null, 300_000) });
    assert.equal(r2.ok, true);
    assert.equal(getCodexSessionBinding(sidRounds, { stateDir: sb.stateDir }).resume_count, 2);
    assert.equal(getCodexSessionBinding(sidRounds, { stateDir: sb.stateDir }).cumulative_input_tokens, 1_200_000);

    // Resume #3 -> fail closed BEFORE spawning
    const spawnsBeforeBlock = spawnCount;
    const r3 = await runCodexReview({ cwd: sb.repoA, prompt: 'R3', session_id: sidRounds }, { ...baseOpts, spawnFn: makeReviewSpawner(null, 100_000) });
    assert.equal(r3.ok, false);
    assert.equal(r3.error, 'codex_resume_budget_exceeded');
    assert.equal(r3.resume_count, 2);
    assert.equal(r3.cumulative_input_tokens, 1_200_000);
    assert.match(r3.hint, /ephemeral: true/);
    assert.equal(spawnCount, spawnsBeforeBlock);

    // Initial run >= 2M input tokens blocks Resume #1 immediately
    const sidHeavy = '019d_budget_tokens_002';
    const h0 = await runCodexReview({ cwd: sb.repoA, prompt: 'Big init', ephemeral: false }, { ...baseOpts, spawnFn: makeReviewSpawner(sidHeavy, 2_000_000) });
    assert.equal(h0.ok, true);
    const spawnsBeforeHeavyBlock = spawnCount;
    const h1 = await runCodexReview({ cwd: sb.repoA, prompt: 'Try R1', session_id: sidHeavy }, { ...baseOpts, spawnFn: makeReviewSpawner(null, 10_000) });
    assert.equal(h1.ok, false);
    assert.equal(h1.error, 'codex_resume_budget_exceeded');
    assert.equal(h1.cumulative_input_tokens, 2_000_000);
    assert.equal(spawnCount, spawnsBeforeHeavyBlock);

    // Legacy binding missing resume_count / cumulative_input_tokens defaults both to 0
    const bindingsPath = resolveSessionBindingsPath({ stateDir: sb.stateDir });
    const rawStore = JSON.parse(fs.readFileSync(bindingsPath, 'utf8'));
    rawStore.sessions['019d_legacy_binding_001'] = {
      session_id: '019d_legacy_binding_001',
      canonical_cwd: sb.repoA,
      mode: 'code_review',
      provider_id: 'openai',
      base_url: '',
      created_at: new Date().toISOString(),
      last_used_at: new Date().toISOString(),
    };
    fs.writeFileSync(bindingsPath, JSON.stringify(rawStore, null, 2), 'utf8');
    const legacyRec = getCodexSessionBinding('019d_legacy_binding_001', { stateDir: sb.stateDir });
    assert.equal(legacyRec.resume_count, 0);
    assert.equal(legacyRec.cumulative_input_tokens, 0);
    const legR1 = await runCodexReview({ cwd: sb.repoA, prompt: 'Legacy R1', session_id: '019d_legacy_binding_001' }, { ...baseOpts, spawnFn: makeReviewSpawner(null, 2_050_000) });
    assert.equal(legR1.ok, true);
    const legR2 = await runCodexReview({ cwd: sb.repoA, prompt: 'Legacy R2 blocked by tokens', session_id: '019d_legacy_binding_001' }, { ...baseOpts, spawnFn: makeReviewSpawner(null, 100_000) });
    assert.equal(legR2.ok, false);
    assert.equal(legR2.error, 'codex_resume_budget_exceeded');
    assert.equal(legR2.resume_count, 1);
    assert.equal(legR2.cumulative_input_tokens, 2_050_000);
  } finally {
    sb.cleanup();
  }
});

test('codex-review-output: classifyCodexExecFailure & compactReviewResult sidecar redaction, shape preservation & 64-file pruning', async () => {
  const sb = makeTempSandbox('maga-codex-output-');
  try {
    assert.equal(MAX_INLINE_REVIEW_CHARS, 3500);
    assert.deepEqual(classifyCodexExecFailure('Exited with status 2', []), { error: 'codex_exec_failed' });
    assert.deepEqual(classifyCodexExecFailure('', ['Rate limit reached for model']), { error: 'codex_quota_exhausted', retry_hint: null });
    const withHint = classifyCodexExecFailure('Error 429: usage limit exceeded, retry-after: 45s.', []);
    assert.equal(withHint.error, 'codex_quota_exhausted');
    assert.match(withHint.retry_hint, /retry-after: 45s/i);

    const pluginDataDir = path.join(sb.root, 'plugin-data');
    const small = { ok: true, job_id: 'cdx-small', verdict: 'APPROVE', summary: 'Clean.', findings: [], commands_run: [] };
    assert.equal(compactReviewResult(small, { pluginDataDir, stateDir: sb.stateDir }), small);

    // Oversized code_review payload writes redacted sidecar JSON & trims findings while preserving shape
    const leakedSecret = ['sk', 'proj', 'SIDE_CAR_SECRET_ABC123'].join('-');
    const bigReview = {
      ok: true,
      job_id: 'cdx-big-review',
      verdict: 'REVISE',
      summary: 'Two real bugs found.',
      findings: [
        {
          severity: 'P1',
          line_range: 'src/index.mjs:10-20',
          title: 'Race condition',
          failure_scenario: `Token ${leakedSecret} leaks when ` + 'a'.repeat(1800),
          minimal_fix: 'Use atomic lock and ' + 'b'.repeat(1800),
        },
      ],
      commands_run: ['node --test'],
    };
    const compacted = compactReviewResult(bigReview, { pluginDataDir, stateDir: sb.stateDir });
    assert.equal(compacted.truncated, true);
    assert.equal(compacted.verdict, 'REVISE');
    assert.equal(compacted.summary, 'Two real bugs found.');
    assert.equal(compacted.findings.length, 1);
    assert.ok(compacted.findings[0].failure_scenario.endsWith('... [truncated]'));
    assert.ok(compacted.findings[0].failure_scenario.length <= 200);
    assert.ok(compacted.findings[0].minimal_fix.endsWith('... [truncated]'));
    assert.ok(compacted.findings[0].minimal_fix.length <= 200);
    assert.equal(compacted.report_path, path.join(pluginDataDir, 'review-reports', 'cdx-big-review.json'));
    assert.equal(compacted.report_path.startsWith(os.tmpdir()) && !pluginDataDir.startsWith(os.tmpdir()), false);
    const sidecarRaw = fs.readFileSync(compacted.report_path, 'utf8');
    assert.equal(sidecarRaw.includes(leakedSecret), false);
    assert.match(sidecarRaw, /sk-\*\*\*/);
    assert.equal(JSON.parse(sidecarRaw).findings[0].minimal_fix.length > 1000, true);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(compacted.report_path).mode & 0o777, 0o600);
    }

    // Oversized analysis payload trims verified_evidence[].finding & recommendations[] while preserving shape
    const bigAnalysis = {
      ok: true,
      job_id: 'cdx-big-analysis',
      verdict: 'CHALLENGE',
      summary: 'Bottom line: cache invalidation is missing.',
      verified_evidence: [{ claim: 'No TTL', source: 'src/index.mjs:1', finding: 'c'.repeat(2000) }],
      recommendations: ['d'.repeat(2000)],
      open_risks: ['none'],
      commands_run: [],
    };
    const compactedAnalysis = compactReviewResult(bigAnalysis, { pluginDataDir, stateDir: sb.stateDir });
    assert.equal(compactedAnalysis.truncated, true);
    assert.equal(compactedAnalysis.verdict, 'CHALLENGE');
    assert.ok(compactedAnalysis.verified_evidence[0].finding.endsWith('... [truncated]'));
    assert.ok(compactedAnalysis.verified_evidence[0].finding.length <= 200);
    assert.ok(compactedAnalysis.recommendations[0].endsWith('... [truncated]'));
    assert.ok(compactedAnalysis.recommendations[0].length <= 200);

    // Pruning caps review-reports at 64 files and removes >24h stale files
    const reportsDir = path.join(pluginDataDir, 'review-reports');
    const nowMs = Date.now();
    for (let i = 0; i < 66; i += 1) {
      const f = path.join(reportsDir, `old-${String(i).padStart(3, '0')}.json`);
      fs.writeFileSync(f, '{}', 'utf8');
      const mSec = (nowMs - (100 - i) * 1000) / 1000;
      fs.utimesSync(f, mSec, mSec);
    }
    const staleFile = path.join(reportsDir, 'stale-25h.json');
    fs.writeFileSync(staleFile, '{}', 'utf8');
    const staleSec = (nowMs - 25 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(staleFile, staleSec, staleSec);

    const prunedRes = compactReviewResult({ ...bigReview, job_id: 'cdx-newest-65' }, { pluginDataDir, stateDir: sb.stateDir, now: () => nowMs });
    assert.equal(fs.existsSync(staleFile), false);
    assert.equal(fs.existsSync(prunedRes.report_path), true);
    const remainingReports = fs.readdirSync(reportsDir).filter((f) => f.endsWith('.json'));
    assert.equal(remainingReports.length, 64);

    // End-to-end runCodexReview uses compactReviewResult with stateDir fallback (no os.tmpdir)
    const execFn = makeMockExec({ [sb.repoA]: sb.repoA });
    const e2eRes = await runCodexReview(
      { cwd: sb.repoA, prompt: 'Check big payload' },
      {
        homeDir: sb.homeDir,
        codexHome: sb.codexHome,
        stateDir: sb.stateDir,
        execFileSyncFn: execFn,
        jobId: 'cdx-e2e-compact',
        env: {},
        spawnFn: (_b, args) => {
          const outFile = args[args.indexOf('-o') + 1];
          const child = makeFakeChild(59999);
          setImmediate(() => {
            fs.writeFileSync(outFile, JSON.stringify({
              verdict: 'REVISE',
              summary: 'Large finding.',
              findings: [{ severity: 'P2', line_range: 'src/index.mjs:1', title: 'Big', failure_scenario: 'x'.repeat(2000), minimal_fix: 'y'.repeat(2000) }],
              commands_run: [],
            }), 'utf8');
            child.stdout.end();
            child.emit('close', 0, null);
          });
          return child;
        },
      }
    );
    assert.equal(e2eRes.ok, true);
    assert.equal(e2eRes.truncated, true);
    assert.equal(e2eRes.report_path, path.join(sb.stateDir, 'plugins', 'maga-codex', 'review-reports', 'cdx-e2e-compact.json'));
    assert.equal(fs.existsSync(e2eRes.report_path), true);
  } finally {
    sb.cleanup();
  }
});
