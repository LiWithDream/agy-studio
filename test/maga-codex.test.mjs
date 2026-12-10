import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(__filename), '..');
const PLUGIN_DIR = path.join(REPO, 'studio', 'plugin', 'maga-codex');

const {
  parseCodexConfigToml,
  classifyCodexTransport,
  loadAllowedRepos,
  evaluateRepoAccess,
  probeCodexAuthStatus,
  redactMaskedOutput,
} = await import('../studio/plugin/maga-codex/mcp/lib/codex-policy.mjs');

const {
  DEFAULT_MODEL,
  DEFAULT_REVIEW_SCHEMA_PATH,
  MAX_CONCURRENT_JOBS,
  classifyCodexExecFailure,
  validateFocusFiles,
  validateReviewPayload,
  estimateCodexCostUsd,
  buildCodexReviewPrompt,
  resolveEffectiveTimeoutMs,
  resolveCodexSpawnSpec,
  killProcessTree,
  reapStaleRecordedPids,
  runCodexReview,
  cancelJob,
  killAllActiveJobs,
  listActiveJobs,
} = await import('../studio/plugin/maga-codex/mcp/lib/codex-runner.mjs');

const { MCP_TOOLS, createMcpServer } = await import('../studio/plugin/maga-codex/mcp/codex-mcp-server.mjs');

function makeTempSandbox(prefix = 'maga-codex-test-') {
  const realNative = fs.realpathSync.native || fs.realpathSync;
  const root = realNative(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const homeDir = path.join(root, 'home');
  const codexHome = path.join(homeDir, '.codex');
  const stateDir = path.join(root, 'state');
  const researchDir = path.join(homeDir, 'Research', 'secret-paper');
  const allowedRepo = path.join(homeDir, 'Developer', 'allowed-repo');
  const unlistedRepo = path.join(homeDir, 'Developer', 'unlisted-repo');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(path.join(researchDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(allowedRepo, 'src'), { recursive: true });
  fs.mkdirSync(unlistedRepo, { recursive: true });
  return {
    root, homeDir, codexHome, stateDir, researchDir, allowedRepo, unlistedRepo,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function makeMockExec(gitRoots = {}, codexStatusOut = 'Logged in using ChatGPT') {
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
      if (args.includes('status')) return ' M src/app.mjs\n';
      if (args.includes('diff')) return ' src/app.mjs | 4 ++--\n';
    }
    if (cmd === 'codex' && args[0] === '--version') return 'codex-cli 0.174.0\n';
    if (cmd === 'codex' && args[0] === 'login' && args[1] === 'status') return `${codexStatusOut}\n`;
    const err = new Error(`Unexpected exec: ${cmd} ${args.join(' ')}`);
    err.code = 'ENOENT';
    throw err;
  };
}

function makeFakeChild(pid = 42424) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdinChunks = [];
  child.stdin = new PassThrough();
  child.stdin.on('data', (c) => child.stdinChunks.push(c.toString('utf8')));
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  return child;
}

test('Static invariants: plugin layout, AGENTS.md < 600B, I5 zero external imports, < 700L ceiling', () => {
  const pluginJson = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'plugin.json'), 'utf8'));
  assert.equal(pluginJson.name, 'maga-codex');
  assert.equal(DEFAULT_MODEL, 'gpt-6.2-sol');
  assert.equal(MAX_CONCURRENT_JOBS, 2);

  const mcpCfg = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'mcp_config.json'), 'utf8'));
  assert.deepEqual(
    Object.keys(mcpCfg.mcpServers['maga-codex'].tools).sort(),
    ['codex_cancel', 'codex_exec', 'codex_quota', 'codex_resume', 'codex_review', 'codex_status'],
  );
  assert.equal(mcpCfg.mcpServers['maga-codex'].tools.codex_review.background, 'always');

  const ruleText = fs.readFileSync(path.join(PLUGIN_DIR, 'rules', 'AGENTS.md'), 'utf8');
  assert.ok(Buffer.byteLength(ruleText, 'utf8') < 600);
  assert.match(ruleText, /<!-- BEGIN maga-codex-rule -->/);
  assert.match(ruleText, /maga-fleet/);

  const skillText = fs.readFileSync(path.join(PLUGIN_DIR, 'skills', 'codex-review', 'SKILL.md'), 'utf8');
  assert.match(skillText, /codexRelayAllowedRepos/);
  assert.match(skillText, /--sandbox read-only.*blocks writes only/i);

  const schema = JSON.parse(fs.readFileSync(DEFAULT_REVIEW_SCHEMA_PATH, 'utf8'));
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ['verdict', 'summary', 'findings', 'commands_run']);

  const filesToCheck = [
    path.join(PLUGIN_DIR, 'mcp', 'codex-mcp-server.mjs'),
    path.join(PLUGIN_DIR, 'mcp', 'lib', 'codex-policy.mjs'),
    path.join(PLUGIN_DIR, 'mcp', 'lib', 'codex-review-modes.mjs'),
    path.join(PLUGIN_DIR, 'mcp', 'lib', 'codex-review-output.mjs'),
    path.join(PLUGIN_DIR, 'mcp', 'lib', 'codex-runner.mjs'),
    path.join(PLUGIN_DIR, 'mcp', 'lib', 'codex-sessions.mjs'),
    __filename,
  ];
  const importRe = /(?:import|export)\s+(?:[^'"`]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  for (const abs of filesToCheck) {
    const src = fs.readFileSync(abs, 'utf8');
    const lines = src.split('\n').length;
    const cap = abs.endsWith('codex-review-output.mjs') ? 300 : 700;
    assert.ok(lines < cap, `${path.basename(abs)} should stay < ${cap} lines (got ${lines})`);
    if (abs !== __filename) {
      importRe.lastIndex = 0;
      let m;
      while ((m = importRe.exec(src)) !== null) {
        const spec = m[1];
        if (spec.startsWith('node:')) continue;
        assert.ok(spec.startsWith('./') && !spec.includes('..'), `I5 violation in ${path.basename(abs)}: ${spec}`);
      }
    }
  }
});

test('codex-policy: TOML dotted/inline tables, fail-closed relay classification, allowlist & zero secrets', () => {
  const sb = makeTempSandbox();
  try {
    const fakeSecret = ['sk', 'proj', 'TOPSECRET_DO_NOT_LEAK_999999'].join('-');
    fs.writeFileSync(path.join(sb.codexHome, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: fakeSecret }), 'utf8');

    const execFn = makeMockExec({ [sb.researchDir]: sb.researchDir, [sb.allowedRepo]: sb.allowedRepo }, `API key configured - ${['sk', 'demo1***z9999'].join('-')}`);

    // Official OpenAI direct allows Research
    const officialRes = evaluateRepoAccess(sb.researchDir, { homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir, execFileSyncFn: execFn, env: {} });
    assert.equal(officialRes.allowed, true);
    assert.equal(officialRes.transport.isThirdPartyRelay, false);

    // Dotted keys + inline table + section table parsing
    const complexToml = [
      'model = "gpt-6.2-sol"',
      'model_provider = "sui"',
      'experimental_bearer_token = "should-not-appear"',
      'model_providers.dotted.base_url = "https://dotted.example/v1"',
      'model_providers.inline = { name = "InlineRelay", base_url = "https://inline.example/v1", wire_api = "responses" }',
      '[model_providers.sui]',
      'base_url = "https://www.sui-xiang.net/v1" # relay',
    ].join('\n');
    const parsed = parseCodexConfigToml(complexToml);
    assert.equal(parsed.model_providers.dotted.base_url, 'https://dotted.example/v1');
    assert.equal(parsed.model_providers.inline.base_url, 'https://inline.example/v1');
    assert.equal(parsed.model_providers.sui.base_url, 'https://www.sui-xiang.net/v1');
    assert.equal(JSON.stringify(parsed).includes('should-not-appear'), false);

    // P0 Fail-closed transport classification
    assert.equal(classifyCodexTransport({ model_provider: 'openai' }, { env: {} }).isThirdPartyRelay, false);
    assert.equal(classifyCodexTransport({ model_provider: 'sui' }, { env: {} }).isThirdPartyRelay, true);
    assert.equal(classifyCodexTransport({ model_provider: 'custom', model_providers: { custom: { base_url: 'https://api.openai.com/v1' } } }, { env: {} }).isThirdPartyRelay, true);
    assert.equal(classifyCodexTransport({ model_provider: 'openai' }, { env: { OPENAI_BASE_URL: 'https://www.sui-xiang.net/v1' } }).isThirdPartyRelay, true);
    assert.equal(classifyCodexTransport({ model_provider: 'openai' }, { env: { OPENAI_BASE_URL: 'https://api.openai.com/v1' } }).isThirdPartyRelay, false);

    // Relay config written -> Research MUST be denied
    fs.writeFileSync(path.join(sb.codexHome, 'config.toml'), complexToml, 'utf8');
    const deniedResearch = evaluateRepoAccess(sb.researchDir, { homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir, execFileSyncFn: execFn, env: {} });
    assert.equal(deniedResearch.allowed, false);
    assert.equal(deniedResearch.code, 'relay_repo_not_allowlisted');

    // Allowlist ignores '/' and approves explicit repo + subdir, rejects symlink escape
    fs.writeFileSync(path.join(sb.stateDir, 'studio-prefs.json'), JSON.stringify({ codexRelayAllowedRepos: ['/', '~/Developer/allowed-repo'] }), 'utf8');
    assert.deepEqual(loadAllowedRepos({ homeDir: sb.homeDir, stateDir: sb.stateDir, env: {} }), [sb.allowedRepo]);
    const subDir = path.join(sb.allowedRepo, 'src');
    assert.equal(evaluateRepoAccess(subDir, { homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir, execFileSyncFn: makeMockExec({ [subDir]: sb.allowedRepo }), env: {} }).allowed, true);

    const escapeLink = path.join(sb.allowedRepo, 'escape-link');
    fs.symlinkSync(sb.researchDir, escapeLink);
    assert.equal(evaluateRepoAccess(escapeLink, { homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir, execFileSyncFn: execFn, env: {} }).allowed, false);

    // AGY_CODEX_ALLOWED_REPOS (POSIX + win32) & auth zero-secret invariant
    assert.equal(evaluateRepoAccess(sb.unlistedRepo, { homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir, execFileSyncFn: makeMockExec({ [sb.unlistedRepo]: sb.unlistedRepo }), env: { AGY_CODEX_ALLOWED_REPOS: sb.unlistedRepo } }).allowed, true);
    assert.deepEqual(loadAllowedRepos({ platform: 'win32', homeDir: 'C:\\Users\\alice', stateDir: 'C:\\s', fsMod: { existsSync: () => false }, env: { AGY_CODEX_ALLOWED_REPOS: 'C:\\Repos\\Alpha;D:\\Work\\Beta,C:\\' } }), ['C:\\Repos\\Alpha', 'D:\\Work\\Beta']);

    const authFallback = probeCodexAuthStatus({
      homeDir: sb.homeDir, codexHome: sb.codexHome,
      fsMod: { existsSync: (p) => fs.existsSync(p), readFileSync: (p, e) => { assert.notEqual(path.basename(p), 'auth.json'); return fs.readFileSync(p, e); } },
      execFileSyncFn: () => { throw new Error('missing'); }, env: {},
    });
    assert.equal(authFallback.configured, true);
    assert.equal(JSON.stringify(authFallback).includes(fakeSecret), false);
    assert.equal(redactMaskedOutput(`Bearer tok ${['sk', '999999'].join('-')}`), 'Bearer *** sk-***');
  } finally {
    sb.cleanup();
  }
});

test('codex-runner: stdin prompt, provider pin, file containment, model validation, win32 spec & schema rejection', async () => {
  const sb = makeTempSandbox();
  try {
    const execFn = makeMockExec({ [sb.allowedRepo]: sb.allowedRepo });
    let capturedArgs = null;
    let capturedStdin = '';
    let capturedSpawnOpts = null;
    fs.writeFileSync(path.join(sb.allowedRepo, 'src', 'app.mjs'), 'export const x = 1;\n', 'utf8');
    fs.symlinkSync(sb.researchDir, path.join(sb.allowedRepo, 'escape-link'));

    // P1 #1: files containment rejects traversal, absolute outside path & symlink escape (with actionable symlink hint)
    for (const badFile of ['../secret.txt', path.join(sb.researchDir, 'src', 'p.tex')]) {
      const rej = await runCodexReview({ cwd: sb.allowedRepo, prompt: 'Check', files: [badFile] }, { homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir, execFileSyncFn: execFn, env: {} });
      assert.equal(rej.ok, false);
      assert.equal(rej.error, 'file_outside_cwd');
      assert.equal(rej.is_symlink, undefined);
    }
    for (const symFile of ['escape-link', 'escape-link/secret.txt']) {
      const symRej = await runCodexReview({ cwd: sb.allowedRepo, prompt: 'Check', files: [symFile] }, { homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir, execFileSyncFn: execFn, env: {} });
      assert.equal(symRej.ok, false);
      assert.equal(symRej.error, 'file_outside_cwd');
      assert.equal(symRej.is_symlink, true);
      assert.equal(symRej.hint, `Focus file '${symFile}' is a symlink pointing outside cwd. Omit it from 'files' and retry.`);
    }
    assert.equal(validateFocusFiles(['src/app.mjs', 'src/future-new.mjs'], sb.allowedRepo).ok, true);

    // P2 #1: reject flag-like model_id
    const badModel = await runCodexReview({ cwd: sb.allowedRepo, prompt: 'Check', model: '-c evil=1' }, { homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir, execFileSyncFn: execFn, env: {} });
    assert.equal(badModel.ok, false);
    assert.equal(badModel.error, 'invalid_model_id');

    // Happy path with default model (gpt-6.2-sol), provider pin, stdin prompt ('-- -') & PID ledger cleanup
    fs.writeFileSync(path.join(sb.codexHome, 'config.toml'), 'model_provider = "sui"\n[model_providers.sui]\nbase_url = "https://www.sui-xiang.net/v1"\n', 'utf8');
    fs.writeFileSync(path.join(sb.stateDir, 'studio-prefs.json'), JSON.stringify({ codexRelayAllowedRepos: [sb.allowedRepo] }), 'utf8');

    const okSpawn = (_bin, args, spawnOpts) => {
      capturedArgs = args;
      capturedSpawnOpts = spawnOpts;
      const outFile = args[args.indexOf('-o') + 1];
      const child = makeFakeChild(51001);
      child.stdin.on('finish', () => { capturedStdin = child.stdinChunks.join(''); });
      setImmediate(() => {
        assert.equal(fs.existsSync(path.join(sb.stateDir, 'codex-active-pids.json')), true);
        child.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'SECRET_COT_TRACE' } })}\n`);
        child.stdout.write(`${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1_000_000, cached_input_tokens: 500_000, output_tokens: 100_000, reasoning_output_tokens: 20_000 } })}\n`);
        fs.writeFileSync(outFile, JSON.stringify({
          verdict: 'REVISE',
          summary: 'Found race.',
          findings: [{ severity: 'P1', line_range: 'src/app.mjs:1', title: 'Race', failure_scenario: 'Overlap', minimal_fix: 'Await' }],
          commands_run: ['git status --short'],
        }), 'utf8');
        child.stdout.end();
        child.emit('close', 0, null);
      });
      return child;
    };

    const res = await runCodexReview({ cwd: sb.allowedRepo, prompt: 'Audit concurrency bugs', files: ['src/app.mjs'], reasoning_effort: 'high' }, { homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir, execFileSyncFn: execFn, spawnFn: okSpawn, env: {} });
    assert.equal(res.ok, true);
    assert.equal(res.model, 'gpt-6.2-sol');
    assert.equal(res.estimated_cost_usd, 2.1);
    assert.equal(JSON.stringify(res).includes('SECRET_COT_TRACE'), false);
    assert.deepEqual(capturedArgs.slice(-2), ['--', '-']);
    assert.ok(capturedArgs.includes('model_provider="sui"'));
    assert.equal(capturedArgs.some((a) => a.includes('Audit concurrency bugs')), false);
    assert.match(capturedStdin, /Audit concurrency bugs/);
    assert.match(capturedStdin, /Focus Files:\n- src\/app\.mjs/);
    assert.match(capturedStdin, /win32: unverified-live/);
    assert.equal(capturedSpawnOpts.stdio[0], 'pipe');
    assert.equal(JSON.parse(fs.readFileSync(path.join(sb.stateDir, 'codex-active-pids.json'), 'utf8')).entries[res.job_id], undefined);

    // P1 #2: Win32 resolveCodexSpawnSpec (.exe preference vs .cmd shim via ComSpec)
    const exeSpec = resolveCodexSpawnSpec('codex', ['exec', '--', '-'], {
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', PATH: 'C:\\npm' },
      fsMod: { existsSync: (p) => p === 'C:\\Users\\u\\AppData\\Local\\Programs\\codex\\codex.exe' || p === 'C:\\npm\\codex.cmd' },
    });
    assert.equal(exeSpec.command, 'C:\\Users\\u\\AppData\\Local\\Programs\\codex\\codex.exe');
    assert.equal(exeSpec.usedCmdShim, false);

    const cmdSpec = resolveCodexSpawnSpec('codex', ['exec', '-c', 'model_provider="sui"', '--', '-'], {
      platform: 'win32',
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe', PATH: 'C:\\Program Files\\nodejs' },
      fsMod: { existsSync: (p) => p === 'C:\\Program Files\\nodejs\\codex.cmd' },
    });
    assert.equal(cmdSpec.usedCmdShim, true);
    assert.equal(cmdSpec.command, 'C:\\Windows\\System32\\cmd.exe');
    assert.deepEqual(cmdSpec.args.slice(0, 3), ['/d', '/s', '/c']);
    assert.equal(cmdSpec.spawnOptsPatch.windowsVerbatimArguments, true);

    // Schema rejection, quota exhaustion classification, missing binary & cost/timeout helpers
    assert.equal(estimateCodexCostUsd('astra-v1', { input_tokens: 1_000_000, cached_input_tokens: 500_000, output_tokens: 100_000 }), 8.4);
    assert.equal(resolveEffectiveTimeoutMs(1), 5_000);
    const reviewPromptText = buildCodexReviewPrompt('X');
    assert.match(reviewPromptText, /pragmatic backend code review/i);
    assert.match(reviewPromptText, /at most 5 findings/i);
    assert.match(reviewPromptText, /never pad up to the limit/i);
    assert.match(reviewPromptText, /plain-language bottom line/i);
    assert.equal(validateReviewPayload({ verdict: 'MAYBE', summary: 'ok', findings: [], commands_run: [] }).valid, false);
    assert.deepEqual(classifyCodexExecFailure('network timeout', []), { error: 'codex_exec_failed' });
    const quotaCls = classifyCodexExecFailure('HTTP 429 Too Many Requests; try again at 15:30 UTC.', []);
    assert.equal(quotaCls.error, 'codex_quota_exhausted');
    assert.match(quotaCls.retry_hint, /try again at 15:30 UTC/i);

    const quotaRun = await runCodexReview({ cwd: sb.allowedRepo, prompt: 'Check' }, {
      homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir, execFileSyncFn: execFn, env: {},
      spawnFn: () => {
        const c = makeFakeChild(51003);
        setImmediate(() => {
          c.stdout.write(`${JSON.stringify({ type: 'error', message: 'Usage limit exceeded, try again in 12 minutes' })}\n`);
          c.stdout.end();
          c.emit('close', 1, null);
        });
        return c;
      },
    });
    assert.equal(quotaRun.ok, false);
    assert.equal(quotaRun.error, 'codex_quota_exhausted');
    assert.match(quotaRun.retry_hint, /try again in 12 minutes/i);

    const badRes = await runCodexReview({ cwd: sb.allowedRepo, prompt: 'Check' }, {
      homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir, execFileSyncFn: execFn,
      spawnFn: (_b, a) => { const c = makeFakeChild(51002); setImmediate(() => { fs.writeFileSync(a[a.indexOf('-o') + 1], 'raw text', 'utf8'); c.emit('close', 0, null); }); return c; },
      env: {},
    });
    assert.equal(badRes.error, 'invalid_review_schema');

    const missRes = await runCodexReview({ cwd: sb.allowedRepo, prompt: 'Check' }, {
      homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir,
      execFileSyncFn: (c, a) => { if (c === 'codex') { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; } return execFn(c, a); },
      env: {},
    });
    assert.equal(missRes.error, 'codex_binary_missing');
  } finally {
    sb.cleanup();
  }
});

test('codex-runner: timeout, Win32 taskkill, cancelJob, concurrency limit=2 & SIGKILL PID ledger reaper', async () => {
  const sb = makeTempSandbox();
  try {
    const execFn = makeMockExec({ [sb.allowedRepo]: sb.allowedRepo });
    const registry = new Map();
    const killSignals = [];

    const timeoutRes = await runCodexReview({ cwd: sb.allowedRepo, prompt: 'Hang' }, {
      homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir, platform: 'darwin',
      execFileSyncFn: execFn, spawnFn: () => makeFakeChild(62001),
      killFn: (pidArg, sig) => killSignals.push([pidArg, sig]),
      timeoutMs: 25, killGraceMs: 20, jobRegistry: registry, env: {},
    });
    assert.equal(timeoutRes.error, 'codex_timeout');
    assert.deepEqual(killSignals, [[-62001, 'SIGTERM'], [-62001, 'SIGKILL']]);

    const winCalls = [];
    const winRes = await killProcessTree(73001, {
      platform: 'win32',
      spawnFn: (bin, args, opts) => { winCalls.push({ bin, args, opts }); const k = new EventEmitter(); setImmediate(() => k.emit('close', 0)); return k; },
    });
    assert.equal(winRes.method, 'taskkill');
    assert.deepEqual(winCalls[0].args, ['/PID', '73001', '/T', '/F']);

    // Concurrency limit = 2 rejects 3rd concurrent job
    const c1 = makeFakeChild(65001);
    const c2 = makeFakeChild(65002);
    const baseOpts = {
      homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir, platform: 'darwin',
      execFileSyncFn: execFn, timeoutMs: 10_000, killGraceMs: 25, jobRegistry: registry, env: {},
      killFn: (pidArg, sig) => { const t = Math.abs(pidArg) === 65001 ? c1 : c2; setImmediate(() => t.emit('close', null, sig)); },
    };
    const p1 = runCodexReview({ cwd: sb.allowedRepo, prompt: 'J1' }, { ...baseOpts, jobId: 'j1', spawnFn: () => c1 });
    const p2 = runCodexReview({ cwd: sb.allowedRepo, prompt: 'J2' }, { ...baseOpts, jobId: 'j2', spawnFn: () => c2 });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(listActiveJobs(registry).length, 2);

    const thirdRes = await runCodexReview({ cwd: sb.allowedRepo, prompt: 'J3' }, { ...baseOpts, jobId: 'j3', spawnFn: () => makeFakeChild(65003) });
    assert.equal(thirdRes.ok, false);
    assert.equal(thirdRes.error, 'codex_concurrency_limit');
    assert.equal(thirdRes.max_concurrent_jobs, 2);

    assert.equal((await cancelJob('j1', 'user_cancelled', { jobRegistry: registry })).ok, true);
    assert.equal((await p1).error, 'codex_cancelled');
    await killAllActiveJobs('mcp_disconnect', { jobRegistry: registry });
    assert.equal((await p2).error, 'codex_aborted');

    // P1/P2 #2: SIGKILL stale PID reaper verifies age window & process name (guards against PID reuse)
    const ledgerPath = path.join(sb.stateDir, 'codex-active-pids.json');
    const nowTs = 1_800_000_000_000;
    fs.writeFileSync(ledgerPath, JSON.stringify({
      schema: 1,
      entries: {
        orphanCodex: { jobId: 'orphanCodex', pid: 91001, pgid: 91001, serverPid: 90001, startedAt: nowTs - 60_000, platform: 'darwin' },
        liveOtherServer: { jobId: 'liveOtherServer', pid: 91002, pgid: 91002, serverPid: 90002, startedAt: nowTs - 60_000, platform: 'darwin' },
        alreadyDead: { jobId: 'alreadyDead', pid: 91003, pgid: 91003, serverPid: 90001, startedAt: nowTs - 60_000, platform: 'darwin' },
        expiredRebootPid: { jobId: 'expiredRebootPid', pid: 91004, pgid: 91004, serverPid: 90001, startedAt: nowTs - 40 * 60_000, platform: 'darwin' },
        reusedNonCodexPid: { jobId: 'reusedNonCodexPid', pid: 91005, pgid: 91005, serverPid: 90001, startedAt: nowTs - 60_000, platform: 'darwin' },
      },
    }), 'utf8');
    const reapedSignals = [];
    const reapRes = await reapStaleRecordedPids({
      stateDir: sb.stateDir, platform: 'darwin', serverPid: 99999, killGraceMs: 10, jobRegistry: new Map(),
      now: () => nowTs,
      isPidAliveFn: (p) => [91001, 91002, 90002, 91004, 91005].includes(p),
      isCodexProcessFn: (p) => p === 91001,
      killFn: (pidArg, sig) => reapedSignals.push([pidArg, sig]),
    });
    assert.equal(reapRes.reaped.length, 1);
    assert.equal(reapRes.reaped[0].pid, 91001);
    assert.deepEqual(reapedSignals, [[-91001, 'SIGTERM'], [-91001, 'SIGKILL']]);
    assert.equal(reapRes.skipped.some((s) => s.jobId === 'expiredRebootPid' && s.reason === 'expired_window'), true);
    assert.equal(reapRes.skipped.some((s) => s.jobId === 'reusedNonCodexPid' && s.reason === 'non_codex_pid_reused'), true);
    const remainingEntries = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')).entries;
    assert.deepEqual(Object.keys(remainingEntries), ['liveOtherServer']);
  } finally {
    sb.cleanup();
  }
});

test('codex-mcp-server: JSON-RPC initialize, tools/list, tools/call, relay denial, concurrent cancel & disconnect reaper', async () => {
  const sb = makeTempSandbox();
  try {
    fs.writeFileSync(path.join(sb.codexHome, 'config.toml'), 'model_provider = "sui"\n[model_providers.sui]\nbase_url = "https://www.sui-xiang.net/v1"\n', 'utf8');
    fs.writeFileSync(path.join(sb.stateDir, 'studio-prefs.json'), JSON.stringify({ codexRelayAllowedRepos: [sb.allowedRepo] }), 'utf8');

    const execFn = makeMockExec({ [sb.allowedRepo]: sb.allowedRepo, [sb.researchDir]: sb.researchDir }, `API key configured - ${['sk', '12345***99999'].join('-')}`);
    const registry = new Map();
    const input = new PassThrough();
    const output = new PassThrough();
    const messages = [];
    let outBuf = '';
    output.on('data', (chunk) => {
      outBuf += chunk.toString('utf8');
      const lines = outBuf.split('\n');
      outBuf = lines.pop() || '';
      for (const l of lines) if (l.trim()) messages.push(JSON.parse(l));
    });

    let spawnedChild = null;
    const killedPids = [];
    const server = createMcpServer({
      input, output, homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir, platform: 'darwin',
      execFileSyncFn: execFn,
      spawnFn: () => { spawnedChild = makeFakeChild(77001); return spawnedChild; },
      killFn: (pidArg, sig) => { killedPids.push([pidArg, sig]); setImmediate(() => spawnedChild?.emit('close', null, sig)); },
      killGraceMs: 50, jobRegistry: registry, env: {},
    });

    const send = (obj) => input.write(`${JSON.stringify(obj)}\n`);
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'ping' });
    send({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'codex_status', arguments: { cwd: sb.researchDir } } });
    send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'codex_review', arguments: { cwd: sb.researchDir, prompt: 'Leak' } } });
    send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'unknown_tool', arguments: {} } });
    send({ jsonrpc: '2.0', id: 7, method: 'unknown/method' });
    input.write('{bad json\n');
    await server.waitIdle();

    const byId = new Map(messages.map((m) => [m.id, m]));
    assert.equal(messages.length, 8);
    assert.equal(byId.get(1).result.protocolVersion, '2025-03-26');
    assert.equal(byId.get(3).result.tools.length, MCP_TOOLS.length);
    assert.equal(JSON.parse(byId.get(4).result.content[0].text).repo_access.code, 'relay_repo_not_allowlisted');
    assert.equal(byId.get(5).result.isError, true);
    assert.equal(byId.get(6).error.code, -32602);
    assert.equal(byId.get(7).error.code, -32601);
    assert.equal(byId.get(null).error.code, -32700);

    send({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'codex_review', arguments: { cwd: sb.allowedRepo, prompt: 'Cancel me' } } });
    await new Promise((r) => setTimeout(r, 20));
    send({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'codex_cancel', arguments: { job_id: 'all' } } });
    await server.waitIdle();
    assert.equal(JSON.parse(messages.find((m) => m.id === 8).result.content[0].text).error, 'codex_cancelled');

    send({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'codex_review', arguments: { cwd: sb.allowedRepo, prompt: 'Long' } } });
    await new Promise((r) => setTimeout(r, 20));
    input.end();
    await server.waitIdle();
    assert.deepEqual(killedPids, [[-77001, 'SIGTERM'], [-77001, 'SIGTERM']]);
    assert.equal(JSON.parse(messages.find((m) => m.id === 10).result.content[0].text).error, 'codex_aborted');
  } finally {
    sb.cleanup();
  }
});

test('codex-mcp-server: real stdio subprocess smoke + stderr auth redaction', async () => {
  const sampleSecret = ['sk', 'FAKE1234567890abcd'].join('-');
  const authRes = probeCodexAuthStatus({
    spawnSyncFn: () => ({ status: 0, stdout: '', stderr: `API key configured - ${sampleSecret}\n` }),
  });
  assert.equal(authRes.configured, true);
  assert.match(authRes.summary, /API key configured - sk-\*\*\*/);

  const child = spawn(process.execPath, [path.join(PLUGIN_DIR, 'mcp', 'codex-mcp-server.mjs')], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
  child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
  child.stdin.end();

  const exitCode = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('MCP server subprocess hung')), 5000);
    child.once('close', (code) => { clearTimeout(timer); resolve(code); });
  });
  assert.equal(exitCode, 0, `stderr: ${stderr}`);
  const lines = stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.deepEqual(
    lines[1].result.tools.map((t) => t.name),
    ['codex_review', 'codex_exec', 'codex_resume', 'codex_status', 'codex_quota', 'codex_cancel'],
  );
});
