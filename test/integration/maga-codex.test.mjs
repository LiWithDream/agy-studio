import test from 'node:test';
import { deepEqual, equal, notEqual, ok, match, doesNotMatch } from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { runCodexExec } from '../../studio/plugin/maga-codex/mcp/lib/codex-exec.mjs';
import { detectCodexAuthoredOverlap, evaluateCodexCompletion, extractCodexExecTouchedAbsFiles } from '../../studio/plugin/maga-opus-gate/hooks/lib/proposal-builder.mjs';
import { clearGateState, evaluateHookEvent, evaluatePreflight } from '../../studio/plugin/maga-opus-gate/hooks/gate-check.mjs';
import { loadConvState } from '../../studio/plugin/maga-opus-gate/hooks/lib/conversation-state.mjs';
import { isCodexWriteDelegationTool } from '../../studio/plugin/maga-opus-gate/hooks/roles/review-gate.mjs';
import { buildOpusHandoffBrief, getOpusGateStatus, normalizeReviewerModel as daemonNormalizeReviewerModel, resolveCheckpointReviewer as daemonResolveCheckpointReviewer } from '../../core/daemon/services/opus-gate-service.mjs';
import { collectStudioOverview } from '../../core/daemon/remote/studio-bridge.mjs';
import { renderOpusGateBanner, buildOpusReviewPrompt, isReviewPoolBlocked, resolveConcreteReviewModel } from '../../remote/pwa/src/studio-panel.mjs';
import { resolveAutonomyPillViewModel } from '../../desktop/modules/autonomy/viewmodel.mjs';
import * as quotaProbe from '../../studio/plugin/maga-opus-gate/hooks/lib/quota-probe.mjs';
import { evaluateQuotaPolicy, isSelfOrHigherModel, resolveCheckpointReviewer as hookResolveCheckpointReviewer, resolveCheckpointReviewer } from '../../studio/plugin/maga-opus-gate/hooks/lib/quota-probe.mjs';
import { createOpusGateActions } from '../../remote/pwa/src/mobile-sheets.mjs';
import { REVIEWER_META as DESKTOP_REVIEWER_META, computeReviewerPoolState, normalizeConcreteReviewerModel as desktopNormalizeConcreteReviewerModel, normalizeReviewerModel as desktopNormalizeReviewerModel, resolveAlternateReviewerModel, resolveProposalReviewerModel } from '../../desktop/modules/opus-gate-pill.mjs';
import { writeFakeCodexBin } from '../helpers/codex-fake.mjs';
import { makeTempDir as fixtureDir } from '../helpers/tmp.mjs';
import { git as fixtureGit, createLinkedWorktreeRepo as fixtureWorktree } from '../helpers/git.mjs';
import { createIsolatedHome } from '../helpers/daemon.mjs';

const ensureDir = dir => fs.mkdirSync(dir, { recursive: true });
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
function expectFields(actual, expected) { for (const [key, value] of Object.entries(expected)) deepEqual(actual[key], value, key); }
const startThread = (child, thread_id) => child.stdout.write(JSON.stringify({ type: 'thread.started', thread_id }) + '\n');
const outputFile = args => args[args.indexOf('-o') + 1];
const codexPaths = ({ homeDir, codexHome, stateDir }) => ({ homeDir, codexHome, stateDir });
const codexOptions = sb => ({ ...codexPaths(sb), env: {} });
const __filename = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(__filename), '..', '..');
const PLUGIN_DIR = join(REPO, 'studio', 'plugin', 'maga-codex');
const { parseCodexConfigToml, classifyCodexTransport, loadAllowedRepos, evaluateRepoAccess, probeCodexAuthStatus,
  redactMaskedOutput } = await import('../../studio/plugin/maga-codex/mcp/lib/codex-policy.mjs');
const { DEFAULT_MODEL, DEFAULT_REVIEW_SCHEMA_PATH, MAX_CONCURRENT_JOBS, classifyCodexExecFailure, validateFocusFiles, validateReviewPayload, estimateCodexCostUsd,
  buildCodexReviewPrompt, resolveEffectiveTimeoutMs, resolveCodexSpawnSpec, killProcessTree, reapStaleRecordedPids, runCodexReview, cancelJob, killAllActiveJobs,
  listActiveJobs } = await import('../../studio/plugin/maga-codex/mcp/lib/codex-runner.mjs');
const { MCP_TOOLS, createMcpServer } = await import('../../studio/plugin/maga-codex/mcp/codex-mcp-server.mjs');
function makeTempSandbox(prefix = 'maga-codex-test-') {
  const realNative = fs.realpathSync.native || fs.realpathSync, root = fixtureDir(prefix), homeDir = join(root, 'home');
  const codexHome = join(homeDir, '.codex'), stateDir = join(root, 'state');
  const researchDir = join(homeDir, 'Research', 'secret-paper'), allowedRepo = join(homeDir, 'Developer', 'allowed-repo');
  const unlistedRepo = join(homeDir, 'Developer', 'unlisted-repo'); ensureDir(codexHome); ensureDir(stateDir); ensureDir(join(researchDir, 'src'));
  ensureDir(join(allowedRepo, 'src')); ensureDir(unlistedRepo);
  return { root, homeDir, codexHome, stateDir, researchDir, allowedRepo, unlistedRepo, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function makeMockExec(gitRoots = {}, codexStatusOut = 'Logged in using ChatGPT') {
  return (cmd, args) => {
    if (cmd === 'git') {
      const cIdx = args.indexOf('-C'), cwd = cIdx !== -1 ? args[cIdx + 1] : '';
      if (args.includes('--show-toplevel') || args.includes('--is-inside-work-tree')) {
        if (gitRoots[cwd]) return args.includes('--show-toplevel') ? `${gitRoots[cwd]}\n` : 'true\n';
        const err = new Error('not a git repo'); err.status = 128;
        throw err;
      }
      if (args.includes('status')) return ' M src/app.mjs\n';
      if (args.includes('diff')) return ' src/app.mjs | 4 ++--\n';
    }
    if (cmd === 'codex' && args[0] === '--version') return 'codex-cli 0.174.0\n';
    if (cmd === 'codex' && args[0] === 'login' && args[1] === 'status') return `${codexStatusOut}\n`;
    const err = new Error(`Unexpected exec: ${cmd} ${args.join(' ')}`); err.code = 'ENOENT';
    throw err;
  };
}

function makeFakeChild(pid = 42424) {
  const child = new EventEmitter(); child.pid = pid; child.stdinChunks = []; child.stdin = new PassThrough();
  child.stdin.on('data', (c) => child.stdinChunks.push(c.toString('utf8'))); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  return child;
}
const realNative = fs.realpathSync.native || fs.realpathSync;
function routingEnv(prefix = 'codex-routing-') {
  const root = fixtureDir(prefix), homeDir = join(root, 'home'), codexHome = join(homeDir, '.codex');
  const stateDir = join(root, 'state'), conversationsDir = join(root, 'conversations');
  const proposalsDir = join(stateDir, 'opus-gate-proposals'), pluginDataDir = join(stateDir, 'opus-gate-data');
  const prefsFile = join(stateDir, 'studio-prefs.json'), quotaStateFile = join(stateDir, 'quota-state.json');
  const pluginsDir = join(root, 'plugins'); fs.mkdirSync(pluginsDir);
  const tmpReal = join(root, 'tmp-real'); ensureDir(codexHome); ensureDir(stateDir); ensureDir(conversationsDir); ensureDir(proposalsDir); ensureDir(pluginDataDir);
  ensureDir(tmpReal);
  return { root, homeDir, codexHome, stateDir, conversationsDir, proposalsDir, pluginDataDir, prefsFile, quotaStateFile, tmpReal, pluginsDir, cleanup: () => fs.rmSync(root, {
    recursive: true, force: true }) };
}
const gitIdentity = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
const gitIn = (cwd, args) => fixtureGit(cwd, args, { env: gitIdentity });
const { CODEX_PLUGIN_FILES } = await import('../../core/daemon/services/codex-service.mjs');
const { probeOfficialCodexQuota, summarizeCodexTelemetry } = await import('../../studio/plugin/maga-codex/mcp/lib/codex-quota.mjs');
const { DEFAULT_ANALYSIS_SCHEMA_PATH, DEFAULT_REVIEW_MODE, VALID_REVIEW_MODES, computeVerdictWarnings, normalizeReviewMode, reconcileObservedCommands, resolveReviewSchemaPath,
  validateAnalysisPayload, validateReviewModePayload } = await import('../../studio/plugin/maga-codex/mcp/lib/codex-review-modes.mjs');
const { ACTIVE_REVIEW_SESSIONS, MAX_INLINE_REVIEW_CHARS, MAX_REVIEW_RESUME_ROUNDS,
  compactReviewResult } = await import('../../studio/plugin/maga-codex/mcp/lib/codex-runner.mjs');
const { buildCodexExecPrompt, runCodexResume } = await import('../../studio/plugin/maga-codex/mcp/lib/codex-exec.mjs');
const { getCodexSessionBinding, recordCodexSessionBinding, resolveSessionBindingsPath } = await import('../../studio/plugin/maga-codex/mcp/lib/codex-sessions.mjs');
const { handleToolCall } = await import('../../studio/plugin/maga-codex/mcp/codex-mcp-server.mjs');
function analysisSandbox(prefix = 'maga-codex-analysis-') {
  const root = fixtureDir(prefix), homeDir = join(root, 'home'), codexHome = join(homeDir, '.codex');
  const stateDir = join(root, 'state'), repoA = join(homeDir, 'Developer', 'repo-a');
  const repoB = join(homeDir, 'Developer', 'repo-b'); ensureDir(codexHome); ensureDir(stateDir); ensureDir(join(repoA, 'src')); ensureDir(join(repoB, 'src'));
  fs.writeFileSync(join(repoA, 'src', 'index.mjs'), 'export const a = 1;\n'); fs.writeFileSync(join(repoB, 'src', 'index.mjs'), 'export const b = 2;\n');
  return { root, homeDir, codexHome, stateDir, repoA, repoB, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function mockCleanRepo(gitRoots = {}) {
  return (cmd, args) => {
    if (cmd === 'git') {
      const cIdx = args.indexOf('-C'), cwd = cIdx !== -1 ? args[cIdx + 1] : '';
      if (args.includes('--show-toplevel') || args.includes('--is-inside-work-tree')) {
        if (gitRoots[cwd]) return args.includes('--show-toplevel') ? `${gitRoots[cwd]}\n` : 'true\n';
        const err = new Error('not a git repo'); err.status = 128;
        throw err;
      }
      if (args.includes('status')) return '';
      if (args.includes('diff')) return '';
    }
    if (cmd === 'codex' && args[0] === '--version') return 'codex-cli 0.174.0\n';
    const err = new Error(`Unexpected exec: ${cmd} ${args.join(' ')}`); err.code = 'ENOENT';
    throw err;
  };
}

function walkPluginFiles(rootDir, relPrefix = '') {
  const out = [];
  for (const ent of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name, abs = join(rootDir, ent.name);
    if (ent.isDirectory()) out.push(...walkPluginFiles(abs, rel)); else out.push(rel);
  }
  return out.sort();
}

function reviewRepo(t, authored = false) {
  return fixtureWorktree(t, { branch: authored ? 'feat/codex-author' : 'feat/codex-routing', files: {
    'core/daemon/auth.mjs': authored ? 'export const v = 1;\n' : 'export const authVersion = 1;\n',
    'core/daemon/other.mjs': authored ? 'export const o = 1;\n' : 'export const otherVersion = 1;\n' } });
}

function makeTempDir(prefix = 'agy-codex-author-') { return fixtureDir(prefix); }
function writeJsonl(filePath, rows) { fs.writeFileSync(filePath, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`); }

test('Plugin registration, concurrency and review schema', () => {
  const pluginJson = readJson(join(PLUGIN_DIR, 'plugin.json')); equal(pluginJson.name, 'maga-codex'); equal(DEFAULT_MODEL, 'gpt-6.2-sol'); equal(MAX_CONCURRENT_JOBS, 4);
  const mcpCfg = readJson(join(PLUGIN_DIR, 'mcp_config.json'));
  deepEqual(Object.keys(mcpCfg.mcpServers['maga-codex'].tools).sort(), ['codex_cancel', 'codex_exec', 'codex_quota', 'codex_resume', 'codex_review', 'codex_status']);
  equal(mcpCfg.mcpServers['maga-codex'].tools.codex_review.background, 'always');
  const review = MCP_TOOLS.find(tool => tool.name === 'codex_review');
  const exec = MCP_TOOLS.find(tool => tool.name === 'codex_exec');
  match(review.description, /read-only cross-family code review/);
  match(review.description, /Proactively review material non-UI logic diffs authored by another model family/);
  match(exec.description, /Proactively delegate bounded, test-backed non-UI implementation/);
  match(exec.description, /Keep UI\/CSS, scaffolding, multi-file glue, trivial edits, and host\/cluster loops with the parent or Fleet/);
  match(exec.description, /Requires explicit owned_files; single writer per worktree, never parallel with worker/);
  deepEqual(review.inputSchema.required, ['cwd', 'prompt']);
  deepEqual(exec.inputSchema.required, ['cwd', 'prompt', 'owned_files']);
  const schema = readJson(DEFAULT_REVIEW_SCHEMA_PATH); expectFields(schema, { additionalProperties: false, required: ['verdict', 'summary', 'findings', 'commands_run'] });
});

test('codex-policy: TOML dotted/inline tables, fail-closed relay classification, allowlist & zero secrets', () => {
  const sb = makeTempSandbox();
  try {
    const fakeSecret = ['sk', 'proj', 'TOPSECRET_DO_NOT_LEAK_999999'].join('-'); writeJson(join(sb.codexHome, 'auth.json'), { OPENAI_API_KEY: fakeSecret });
    const execFn = makeMockExec({ [sb.researchDir]: sb.researchDir, [sb.allowedRepo]: sb.allowedRepo }, `API key configured - ${['sk', 'demo1***z9999'].join('-')}`);
    const officialRes = evaluateRepoAccess(sb.researchDir, { ...codexOptions(sb), execFileSyncFn: execFn }); equal(officialRes.allowed, true);
    equal(officialRes.transport.isThirdPartyRelay, false);
    const complexToml = ['model = "gpt-6.2-sol"', 'model_provider = "sui"', 'experimental_bearer_token = "should-not-appear"',
      'model_providers.dotted.base_url = "https://dotted.example/v1"',
      'model_providers.inline = { name = "InlineRelay", base_url = "https://inline.example/v1", wire_api = "responses" }', '[model_providers.sui]',
      'base_url = "https://www.sui-xiang.net/v1" # relay'].join('\n');
    const parsed = parseCodexConfigToml(complexToml); equal(parsed.model_providers.dotted.base_url, 'https://dotted.example/v1');
    equal(parsed.model_providers.inline.base_url, 'https://inline.example/v1'); equal(parsed.model_providers.sui.base_url, 'https://www.sui-xiang.net/v1');
    equal(JSON.stringify(parsed).includes('should-not-appear'), false); equal(classifyCodexTransport({ model_provider: 'openai' }, { env: {} }).isThirdPartyRelay, false);
    equal(classifyCodexTransport({ model_provider: 'sui' }, { env: {} }).isThirdPartyRelay, true);
    equal(classifyCodexTransport({ model_provider: 'custom', model_providers: { custom: { base_url: 'https://api.openai.com/v1' } } }, { env: {} }).isThirdPartyRelay, true);
    equal(classifyCodexTransport({ model_provider: 'openai' }, { env: { OPENAI_BASE_URL: 'https://www.sui-xiang.net/v1' } }).isThirdPartyRelay, true);
    equal(classifyCodexTransport({ model_provider: 'openai' }, { env: { OPENAI_BASE_URL: 'https://api.openai.com/v1' } }).isThirdPartyRelay, false);
    fs.writeFileSync(join(sb.codexHome, 'config.toml'), complexToml);
    const deniedResearch = evaluateRepoAccess(sb.researchDir, { ...codexOptions(sb), execFileSyncFn: execFn });
    expectFields(deniedResearch, { allowed: false, code: 'relay_repo_not_allowlisted' });
    writeJson(join(sb.stateDir, 'studio-prefs.json'), { codexRelayAllowedRepos: ['/', '~/Developer/allowed-repo'] });
    deepEqual(loadAllowedRepos({ homeDir: sb.homeDir, stateDir: sb.stateDir, env: {} }), [sb.allowedRepo]);
    const subDir = join(sb.allowedRepo, 'src');
    equal(evaluateRepoAccess(subDir, { ...codexPaths(sb), execFileSyncFn: makeMockExec({ [subDir]: sb.allowedRepo }), env: {} }).allowed, true);
    const escapeLink = join(sb.allowedRepo, 'escape-link'); fs.symlinkSync(sb.researchDir, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');
    equal(evaluateRepoAccess(escapeLink, { ...codexOptions(sb), execFileSyncFn: execFn }).allowed, false);
    equal(evaluateRepoAccess(sb.unlistedRepo, { ...codexPaths(sb), execFileSyncFn: makeMockExec({ [sb.unlistedRepo]: sb.unlistedRepo }), env: {
      AGY_CODEX_ALLOWED_REPOS: sb.unlistedRepo } }).allowed, true);
    deepEqual(loadAllowedRepos({ platform: 'win32', homeDir: 'C:\\Users\\alice', stateDir: 'C:\\s', fsMod: { existsSync: () => false }, env: {
      AGY_CODEX_ALLOWED_REPOS: 'C:\\Repos\\Alpha;D:\\Work\\Beta,C:\\' } }), ['C:\\Repos\\Alpha', 'D:\\Work\\Beta']);
    const authFallback = probeCodexAuthStatus({ homeDir: sb.homeDir, codexHome: sb.codexHome, fsMod: { existsSync: (p) => fs.existsSync(p), readFileSync: (p, e) => { notEqual(
      path.basename(p), 'auth.json'); return fs.readFileSync(p, e); } }, execFileSyncFn: () => { throw new Error('missing'); }, env: {} });
    equal(authFallback.configured, true); equal(JSON.stringify(authFallback).includes(fakeSecret), false);
    equal(redactMaskedOutput(`Bearer tok ${['sk', '999999'].join('-')}`), 'Bearer *** sk-***');
  } finally { sb.cleanup(); }
});

test('codex-runner: stdin prompt, provider pin, file containment, model validation, win32 spec & schema rejection', async () => {
  const sb = makeTempSandbox();
  try {
    const execFn = makeMockExec({ [sb.allowedRepo]: sb.allowedRepo });
    let capturedArgs = null;
    let capturedStdin = '';
    let capturedSpawnOpts = null; fs.writeFileSync(join(sb.allowedRepo, 'src', 'app.mjs'), 'export const x = 1;\n');
    fs.symlinkSync(sb.researchDir, join(sb.allowedRepo, 'escape-link'), process.platform === 'win32' ? 'junction' : 'dir');
    for (const badFile of ['../secret.txt', join(sb.researchDir, 'src', 'p.tex')]) {
      const rej = await runCodexReview({ cwd: sb.allowedRepo, prompt: 'Check', files: [badFile] }, { ...codexOptions(sb), execFileSyncFn: execFn });
      expectFields(rej, { ok: false, error: 'file_outside_cwd', is_symlink: undefined });
    }
    for (const symFile of ['escape-link', 'escape-link/secret.txt']) {
      const symRej = await runCodexReview({ cwd: sb.allowedRepo, prompt: 'Check', files: [symFile] }, { ...codexOptions(sb), execFileSyncFn: execFn });
      expectFields(symRej, { ok: false, error: 'file_outside_cwd', is_symlink: true });
      equal(symRej.hint, `Focus file '${symFile}' is a symlink pointing outside cwd. Omit it from 'files' and retry.`);
    }
    equal(validateFocusFiles(['src/app.mjs', 'src/future-new.mjs'], sb.allowedRepo).ok, true);
    const badModel = await runCodexReview({ cwd: sb.allowedRepo, prompt: 'Check', model: '-c evil=1' }, { ...codexOptions(sb), execFileSyncFn: execFn });
    expectFields(badModel, { ok: false, error: 'invalid_model_id' });
    fs.writeFileSync(join(sb.codexHome, 'config.toml'), 'model_provider = "sui"\n[model_providers.sui]\nbase_url = "https://www.sui-xiang.net/v1"\n');
    writeJson(join(sb.stateDir, 'studio-prefs.json'), { codexRelayAllowedRepos: [sb.allowedRepo] });
    const okSpawn = (_bin, args, spawnOpts) => {
      capturedArgs = args; capturedSpawnOpts = spawnOpts;
      const outFile = outputFile(args), child = makeFakeChild(51001); child.stdin.on('finish', () => { capturedStdin = child.stdinChunks.join(''); });
      setImmediate(() => {
        equal(fs.existsSync(join(sb.stateDir, 'codex-active-pids.json')), true);
        child.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'SECRET_COT_TRACE' } })}\n`);
        child.stdout.write(`${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1_000_000, cached_input_tokens: 500_000, output_tokens: 100_000,
          reasoning_output_tokens: 20_000 } })}\n`);
        writeJson(outFile, { verdict: 'REVISE', summary: 'Found race.', findings: [{ severity: 'P1', line_range: 'src/app.mjs:1', title: 'Race', failure_scenario: 'Overlap',
          minimal_fix: 'Await' }], commands_run: ['git status --short'] });
        child.stdout.end(); child.emit('close', 0, null);
      });
      return child;
    };
    const res = await runCodexReview({ cwd: sb.allowedRepo, prompt: 'Audit concurrency bugs', files: ['src/app.mjs'], reasoning_effort: 'high' }, { ...codexPaths(sb),
      execFileSyncFn: execFn, spawnFn: okSpawn, env: {} });
    expectFields(res, { ok: true, model: 'gpt-6.2-sol', estimated_cost_usd: 2.1 }); equal(JSON.stringify(res).includes('SECRET_COT_TRACE'), false);
    deepEqual(capturedArgs.slice(-2), ['--', '-']); ok(capturedArgs.includes('model_provider="sui"')); equal(capturedArgs.some((a) => a.includes('Audit concurrency bugs')), false);
    for (const pattern of [/Audit concurrency bugs/, /Focus Files:\n- src\/app\.mjs/, /win32: unverified-live/]) match(capturedStdin, pattern);
    equal(capturedSpawnOpts.stdio[0], 'pipe'); equal(readJson(join(sb.stateDir, 'codex-active-pids.json')).entries[res.job_id], undefined);
    const exeSpec = resolveCodexSpawnSpec('codex', ['exec', '--', '-'], { platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', PATH: 'C:\\npm' }, fsMod: {
      existsSync: (p) => p === 'C:\\Users\\u\\AppData\\Local\\Programs\\codex\\codex.exe' || p === 'C:\\npm\\codex.cmd' } });
    expectFields(exeSpec, { command: 'C:\\Users\\u\\AppData\\Local\\Programs\\codex\\codex.exe', usedCmdShim: false });
    const cmdSpec = resolveCodexSpawnSpec('codex', ['exec', '-c', 'model_provider="sui"', '--', '-'], { platform: 'win32', env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      PATH: 'C:\\Program Files\\nodejs' }, fsMod: { existsSync: (p) => p === 'C:\\Program Files\\nodejs\\codex.cmd' } });
    expectFields(cmdSpec, { usedCmdShim: true, command: 'C:\\Windows\\System32\\cmd.exe' }); deepEqual(cmdSpec.args.slice(0, 3), ['/d', '/s', '/c']);
    equal(cmdSpec.spawnOptsPatch.windowsVerbatimArguments, true);
    equal(estimateCodexCostUsd('astra-v1', { input_tokens: 1_000_000, cached_input_tokens: 500_000, output_tokens: 100_000 }), 8.4);
    equal(resolveEffectiveTimeoutMs(1), 5_000);
    const reviewPromptText = buildCodexReviewPrompt('X');
    for (const pattern of [/pragmatic backend code review/i, /at most 5 findings/i, /never pad up to the limit/i, /plain-language bottom line/i]) match(reviewPromptText, pattern);
    equal(validateReviewPayload({ verdict: 'MAYBE', summary: 'ok', findings: [], commands_run: [] }).valid, false);
    deepEqual(classifyCodexExecFailure('network timeout', []), { error: 'codex_exec_failed' });
    const quotaCls = classifyCodexExecFailure('HTTP 429 Too Many Requests; try again at 15:30 UTC.', []); equal(quotaCls.error, 'codex_quota_exhausted');
    match(quotaCls.retry_hint, /try again at 15:30 UTC/i);
    const quotaRun = await runCodexReview({ cwd: sb.allowedRepo, prompt: 'Check' }, { ...codexOptions(sb), execFileSyncFn: execFn, spawnFn: () => {
      const c = makeFakeChild(51003);
      setImmediate(() => {
        c.stdout.write(`${JSON.stringify({ type: 'error', message: 'Usage limit exceeded, try again in 12 minutes' })}\n`); c.stdout.end(); c.emit('close', 1, null);
      });
      return c;
    } });
    expectFields(quotaRun, { ok: false, error: 'codex_quota_exhausted' }); match(quotaRun.retry_hint, /try again in 12 minutes/i);
    const badRes = await runCodexReview({ cwd: sb.allowedRepo, prompt: 'Check' }, { ...codexPaths(sb), execFileSyncFn: execFn, spawnFn: (_b, a) => { const c = makeFakeChild(51002); setImmediate(
      () => { fs.writeFileSync(outputFile(a), 'raw text'); c.emit('close', 0, null); }); return c; }, env: {} });
    equal(badRes.error, 'invalid_review_schema');
    const missRes = await runCodexReview({ cwd: sb.allowedRepo, prompt: 'Check' }, { ...codexPaths(sb),
      execFileSyncFn: (c, a) => { if (c === 'codex') { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; } return execFn(c, a); }, env: {} });
    equal(missRes.error, 'codex_binary_missing');
  } finally { sb.cleanup(); }
});

test('codex-runner: timeout, Win32 taskkill, cancelJob, concurrency limit=4 & SIGKILL PID ledger reaper', async () => {
  const sb = makeTempSandbox();
  try {
    const execFn = makeMockExec({ [sb.allowedRepo]: sb.allowedRepo }), registry = new Map(), killSignals = [];
    const timeoutRes = await runCodexReview({ cwd: sb.allowedRepo, prompt: 'Hang' }, { ...codexPaths(sb), platform: 'darwin', execFileSyncFn: execFn, spawnFn: () => makeFakeChild(
      62001), killFn: (pidArg, sig) => killSignals.push([pidArg, sig]), timeoutMs: 25, killGraceMs: 20, jobRegistry: registry, env: {} });
    equal(timeoutRes.error, 'codex_timeout'); deepEqual(killSignals, [[-62001, 'SIGTERM'], [-62001, 'SIGKILL']]);
    const winCalls = [];
    const winRes = await killProcessTree(73001, { platform: 'win32', spawnFn: (bin, args, opts) => { winCalls.push({ bin, args, opts }); const k = new EventEmitter(); setImmediate(
      () => k.emit('close', 0)); return k; } });
    equal(winRes.method, 'taskkill'); deepEqual(winCalls[0].args, ['/PID', '73001', '/T', '/F']);
    const children = [65001, 65002, 65003, 65004].map(makeFakeChild);
    const baseOpts = { ...codexPaths(sb), platform: 'darwin', execFileSyncFn: execFn, timeoutMs: 10_000, killGraceMs: 25, jobRegistry: registry, env: {},
      killFn: (pidArg, sig) => {
        const child = children.find(c => c.pid === Math.abs(pidArg));
        setImmediate(() => child.emit('close', null, sig));
      } };
    const jobs = children.map((child, i) => runCodexReview({ cwd: sb.allowedRepo, prompt: `J${i + 1}` },
      { ...baseOpts, jobId: `j${i + 1}`, spawnFn: () => child }));
    await new Promise(resolve => setImmediate(resolve));
    equal(listActiveJobs(registry).length, 4);
    const fifthRes = await runCodexReview({ cwd: sb.allowedRepo, prompt: 'J5' }, { ...baseOpts, jobId: 'j5', spawnFn: () => makeFakeChild(65005) });
    expectFields(fifthRes, { ok: false, error: 'codex_concurrency_limit', max_concurrent_jobs: 4 });
    equal((await cancelJob('j1', 'user_cancelled', { jobRegistry: registry })).ok, true);
    equal((await jobs[0]).error, 'codex_cancelled');
    await killAllActiveJobs('mcp_disconnect', { jobRegistry: registry });
    for (const result of await Promise.all(jobs.slice(1))) equal(result.error, 'codex_aborted');
    equal(listActiveJobs(registry).length, 0);
    const ledgerPath = join(sb.stateDir, 'codex-active-pids.json'), nowTs = 1_800_000_000_000;
    writeJson(ledgerPath, { schema: 1, entries: { orphanCodex: { jobId: 'orphanCodex', pid: 91001, pgid: 91001, serverPid: 90001, startedAt: nowTs - 60_000, platform: 'darwin' },
      liveOtherServer: { jobId: 'liveOtherServer', pid: 91002, pgid: 91002, serverPid: 90002, startedAt: nowTs - 60_000, platform: 'darwin' }, alreadyDead: { jobId: 'alreadyDead',
      pid: 91003, pgid: 91003, serverPid: 90001, startedAt: nowTs - 60_000, platform: 'darwin' }, expiredRebootPid: { jobId: 'expiredRebootPid', pid: 91004, pgid: 91004,
      serverPid: 90001, startedAt: nowTs - 40 * 60_000, platform: 'darwin' }, reusedNonCodexPid: { jobId: 'reusedNonCodexPid', pid: 91005, pgid: 91005, serverPid: 90001,
      startedAt: nowTs - 60_000, platform: 'darwin' } } });
    const reapedSignals = [];
    const reapRes = await reapStaleRecordedPids({ stateDir: sb.stateDir, platform: 'darwin', serverPid: 99999, killGraceMs: 10, jobRegistry: new Map(), now: () => nowTs,
      isPidAliveFn: (p) => [91001, 91002, 90002, 91004, 91005].includes(p), isCodexProcessFn: (p) => p === 91001, killFn: (pidArg, sig) => reapedSignals.push([pidArg, sig]) });
    equal(reapRes.reaped.length, 1); equal(reapRes.reaped[0].pid, 91001); deepEqual(reapedSignals, [[-91001, 'SIGTERM'], [-91001, 'SIGKILL']]);
    equal(reapRes.skipped.some((s) => s.jobId === 'expiredRebootPid' && s.reason === 'expired_window'), true);
    equal(reapRes.skipped.some((s) => s.jobId === 'reusedNonCodexPid' && s.reason === 'non_codex_pid_reused'), true);
    const remainingEntries = readJson(ledgerPath).entries; deepEqual(Object.keys(remainingEntries), ['liveOtherServer']);
  } finally { sb.cleanup(); }
});

test('codex-mcp-server: warm pool defaults to MAX_CONCURRENT_JOBS and honors explicit limits', async () => {
  for (const [options, expected] of [[{}, MAX_CONCURRENT_JOBS], [{ maxConcurrentJobs: 3 }, 3], [{ maxConcurrentJobs: 1 }, 2]]) {
    const input = new PassThrough(), sizes = [];
    const server = createMcpServer({
      ...options, input, output: new PassThrough(), jobRegistry: new Map(), disableIpc: true, skipStartupReap: true,
      createCodexAppPoolFn: ({ maxWorkers }) => {
        sizes.push(maxWorkers);
        return { closeAll: async () => {} };
      },
      runCodexReviewFn: async () => ({ ok: true }),
    });
    try {
      input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'codex_review', arguments: {} } }) + '\n');
      await server.waitIdle();
      deepEqual(sizes, [expected]);
    } finally { await server.shutdown(); }
  }
});

test('codex-mcp-server: JSON-RPC initialize, tools/list, tools/call, relay denial, concurrent cancel & disconnect reaper', async () => {
  const sb = makeTempSandbox();
  try {
    fs.writeFileSync(join(sb.codexHome, 'config.toml'), 'model_provider = "sui"\n[model_providers.sui]\nbase_url = "https://www.sui-xiang.net/v1"\n');
    writeJson(join(sb.stateDir, 'studio-prefs.json'), { codexRelayAllowedRepos: [sb.allowedRepo] });
    const execFn = makeMockExec({ [sb.allowedRepo]: sb.allowedRepo, [sb.researchDir]: sb.researchDir }, `API key configured - ${['sk', '12345***99999'].join('-')}`);
    const registry = new Map(), input = new PassThrough(), output = new PassThrough(), messages = [];
    let outBuf = '';
    output.on('data', (chunk) => {
      outBuf += chunk.toString('utf8');
      const lines = outBuf.split('\n'); outBuf = lines.pop() || '';
      for (const l of lines) if (l.trim()) messages.push(JSON.parse(l));
    });
    let spawnedChild = null;
    const killedPids = [];
    const server = createMcpServer({ input, output, ...codexPaths(sb), platform: 'darwin', execFileSyncFn: execFn, spawnFn: () => { spawnedChild = makeFakeChild(77001); return spawnedChild; },
      killFn: (pidArg, sig) => { killedPids.push([pidArg, sig]); setImmediate(() => spawnedChild?.emit('close', null, sig)); }, killGraceMs: 50, jobRegistry: registry, env: {} });
    const send = (obj) => input.write(`${JSON.stringify(obj)}\n`); send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' }); send({ jsonrpc: '2.0', id: 2, method: 'ping' }); send({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'codex_status', arguments: { cwd: sb.researchDir } } });
    send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'codex_review', arguments: { cwd: sb.researchDir, prompt: 'Leak' } } });
    send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'unknown_tool', arguments: {} } }); send({ jsonrpc: '2.0', id: 7, method: 'unknown/method' });
    input.write('{bad json\n'); await server.waitIdle();
    const byId = new Map(messages.map((m) => [m.id, m])); equal(messages.length, 8); equal(byId.get(1).result.protocolVersion, '2025-03-26');
    equal(byId.get(3).result.tools.length, MCP_TOOLS.length); equal(JSON.parse(byId.get(4).result.content[0].text).repo_access.code, 'relay_repo_not_allowlisted');
    equal(byId.get(5).result.isError, true); equal(byId.get(6).error.code, -32602); equal(byId.get(7).error.code, -32601); equal(byId.get(null).error.code, -32700);
    send({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'codex_review', arguments: { cwd: sb.allowedRepo, prompt: 'Cancel me' } } });
    await new Promise((r) => setTimeout(r, 20)); send({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'codex_cancel', arguments: { job_id: 'all' } } });
    await server.waitIdle(); equal(JSON.parse(messages.find((m) => m.id === 8).result.content[0].text).error, 'codex_cancelled');
    send({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'codex_review', arguments: { cwd: sb.allowedRepo, prompt: 'Long' } } });
    await new Promise((r) => setTimeout(r, 20)); input.end(); await server.waitIdle(); deepEqual(killedPids, [[-77001, 'SIGTERM'], [-77001, 'SIGTERM']]);
    equal(JSON.parse(messages.find((m) => m.id === 10).result.content[0].text).error, 'codex_aborted');
  } finally { sb.cleanup(); }
});

test('codex-mcp-server: real stdio subprocess smoke + stderr auth redaction', async () => {
  const sampleSecret = ['sk', 'FAKE1234567890abcd'].join('-');
  const authRes = probeCodexAuthStatus({ spawnSyncFn: () => ({ status: 0, stdout: '', stderr: `API key configured - ${sampleSecret}\n` }) });
  equal(authRes.configured, true); match(authRes.summary, /API key configured - sk-\*\*\*/);
  const child = spawn(process.execPath, [join(PLUGIN_DIR, 'mcp', 'codex-mcp-server.mjs')], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let stdout = '';
  let stderr = ''; child.stdout.on('data', (c) => { stdout += c.toString('utf8'); }); child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`); child.stdin.end();
  const exitCode = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('MCP server subprocess hung')), 5000); child.once('close', (code) => { clearTimeout(timer); resolve(code); });
  });
  equal(exitCode, 0, `stderr: ${stderr}`);
  const lines = stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l)); equal(lines.length, 2);
  deepEqual(lines[1].result.tools.map((t) => t.name), ['codex_review', 'codex_exec', 'codex_resume', 'codex_status', 'codex_quota', 'codex_cancel']);
});

test('Server-owned review receipts: JSONL fields, 0o600, git HEAD/fingerprint drift, non-git & fail-soft', async () => {
  const sb = makeTempSandbox('maga-codex-rcpt-'), realNative = fs.realpathSync.native || fs.realpathSync;
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
  const gitIn = (dir, args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: gitEnv });
  try {
    const repoDir = join(sb.root, 'git-repo'), subDir = join(repoDir, 'src'); ensureDir(subDir); gitIn(repoDir, ['init', '-b', 'main']);
    fs.writeFileSync(join(subDir, 'app.mjs'), 'export const a = 1;\n'); gitIn(repoDir, ['add', '.']); gitIn(repoDir, ['commit', '-m', 'init']);
    const realRepo = realNative(repoDir), headSha = gitIn(realRepo, ['rev-parse', 'HEAD']).trim();
    const makeSpawner = (payload, exitCode = 0) => (_b, args) => {
      const outFile = outputFile(args), c = makeFakeChild(88001);
      setImmediate(() => { if (exitCode === 0 && payload) writeJson(outFile, payload); c.stdout.end(); c.emit('close', exitCode, null); });
      return c;
    };
    const baseOpts = { ...codexOptions(sb), execFileSyncFn: (cmd, args, o) => (cmd === 'codex' ? 'codex-cli 0.174.0\n' : execFileSync(cmd, args, { ...o, encoding: 'utf8',
      env: gitEnv })) };
    const r1 = await runCodexReview({ cwd: subDir, prompt: 'Audit' }, { ...baseOpts, jobId: 'cdx-rcpt-1', now: () => 1_797_000_001_000, spawnFn: makeSpawner({ verdict: 'REVISE',
      summary: 'Found bugs.', commands_run: [], findings: [{ severity: 'P0', line_range: 'src/app.mjs:1', title: 'P0', failure_scenario: 'A', minimal_fix: 'B' }, { severity: 'P1',
      line_range: 'src/app.mjs:1', title: 'P1', failure_scenario: 'A', minimal_fix: 'B' }, { severity: 'P2', line_range: 'src/app.mjs:1', title: 'P2', failure_scenario: 'A',
      minimal_fix: 'B' }] }) });
    equal(r1.ok, true);
    const rcptPath = join(sb.stateDir, 'codex-review-receipts.jsonl');
    if (process.platform !== 'win32') equal(fs.statSync(rcptPath).mode & 0o777, 0o600);
    fs.writeFileSync(join(subDir, 'app.mjs'), 'export const a = 2;\n');
    await runCodexReview({ cwd: realRepo, prompt: 'Audit dirty' }, { ...baseOpts, jobId: 'cdx-rcpt-2', now: () => 1_797_000_002_000, spawnFn: makeSpawner({ verdict: 'APPROVE',
      summary: 'Clean.', findings: [], commands_run: [] }) });
    fs.writeFileSync(join(realRepo, 'untracked.txt'), 'v1\n');
    await runCodexReview({ cwd: realRepo, prompt: 'Analyze', mode: 'analysis' }, { ...baseOpts, jobId: 'cdx-rcpt-3', now: () => 1_797_000_003_000, spawnFn: makeSpawner({
      verdict: 'ALIGN', summary: 'Ok.', verified_evidence: [], recommendations: [], open_risks: [], commands_run: [] }) });
    fs.writeFileSync(join(realRepo, 'untracked.txt'), 'v2-changed\n');
    await runCodexReview({ cwd: realRepo, prompt: 'Audit untracked v2' }, { ...baseOpts, jobId: 'cdx-rcpt-4', now: () => 1_797_000_004_000, spawnFn: makeSpawner({ verdict: 'APPROVE',
      summary: 'Clean.', findings: [], commands_run: [] }) });
    const failRun = await runCodexReview({ cwd: realRepo, prompt: 'Bad exit' }, { ...baseOpts, jobId: 'cdx-rcpt-fail', spawnFn: makeSpawner(null, 1) });
    equal(failRun.ok, false);
    const nonGitDir = join(sb.root, 'plain-dir'); ensureDir(nonGitDir);
    const nonGitRes = await runCodexReview({ cwd: nonGitDir, prompt: 'Plain dir' }, { ...baseOpts, jobId: 'cdx-rcpt-5', now: () => 1_797_000_005_000, spawnFn: makeSpawner({
      verdict: 'HOLD', summary: 'Missing context.', findings: [], commands_run: [] }) });
    equal(nonGitRes.ok, true);
    const softRes = await runCodexReview({ cwd: realRepo, prompt: 'Fail-soft receipt' }, { ...baseOpts, jobId: 'cdx-rcpt-soft', fsMod: { ...fs, appendFileSync: (p, d, o) => {
      if (String(p).endsWith('codex-review-receipts.jsonl')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return fs.appendFileSync(p, d, o);
    } }, spawnFn: makeSpawner({ verdict: 'APPROVE', summary: 'Still ok.', findings: [], commands_run: [] }) });
    equal(softRes.ok, true);
    const receipts = fs.readFileSync(rcptPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l)); equal(receipts.length, 5);
    deepEqual(receipts[0], { job_id: 'cdx-rcpt-1', canonical_cwd: realRepo, head_sha: headSha, content_fingerprint: receipts[0].content_fingerprint, mode: 'code_review',
      verdict: 'REVISE', findings_count: 3, blocking_count: 2, ts: 1_797_000_001_000 });
    match(receipts[0].content_fingerprint, /^[0-9a-f]{16}$/); notEqual(receipts[1].content_fingerprint, receipts[0].content_fingerprint);
    notEqual(receipts[2].content_fingerprint, receipts[1].content_fingerprint); notEqual(receipts[3].content_fingerprint, receipts[2].content_fingerprint);
    equal(receipts[2].mode, 'analysis'); equal(receipts[2].findings_count, 0); equal(receipts[2].blocking_count, 0); equal(receipts[4].canonical_cwd, realNative(nonGitDir));
    equal(receipts[4].head_sha, ''); equal(receipts[4].content_fingerprint, '');
    equal(receipts[1].reviewer, 'codex'); equal(receipts[1].reviewed_base_sha, headSha.toLowerCase());
    match(receipts[1].tree_sha, /^[0-9a-f]{40}$/); match(receipts[1].reviewed_patch_id, /^[0-9a-f]{64}$/);
    ok(receipts[1].repo_common_dir); notEqual(receipts[3].tree_sha, receipts[1].tree_sha);
    notEqual(receipts[3].reviewed_patch_id, receipts[1].reviewed_patch_id);
    // Overflow untracked drift (>256 UNTRACKED_DIGEST_MAX_FILES) must be caught by full-tree pre/post snapshot comparison
    const overflowDir = join(realRepo, 'many-untracked'); ensureDir(overflowDir);
    for (let i = 0; i < 270; i += 1) fs.writeFileSync(join(overflowDir, `f-${String(i).padStart(3, '0')}.txt`), `v1-${i}\n`);
    const driftRes = await runCodexReview({ cwd: realRepo, prompt: 'Audit overflow drift' }, {
      ...baseOpts, jobId: 'cdx-rcpt-overflow-drift', now: () => 1_797_000_006_000,
      spawnFn: (_b, args) => {
        const outFile = outputFile(args), c = makeFakeChild(88002);
        setImmediate(() => {
          fs.writeFileSync(join(overflowDir, 'f-269.txt'), 'mutated-during-review\n');
          writeJson(outFile, { verdict: 'APPROVE', summary: 'Clean.', findings: [], commands_run: [] });
          c.stdout.end(); c.emit('close', 0, null);
        });
        return c;
      },
    });
    equal(driftRes.verdict, 'HOLD'); equal(driftRes.receipt_credited, false);
    fs.rmSync(overflowDir, { recursive: true, force: true });
    // Subdirectory review with files=['app.mjs'] must normalize scoped_files relative to gitRoot ('src/app.mjs'), NOT root 'app.mjs'
    fs.writeFileSync(join(realRepo, 'app.mjs'), 'export const rootOnly = 1;\n');
    await runCodexReview({ cwd: subDir, prompt: 'Audit subdir only', files: ['app.mjs'] }, {
      ...baseOpts, jobId: 'cdx-rcpt-subdir-scope', now: () => 1_797_000_007_000,
      spawnFn: makeSpawner({ verdict: 'APPROVE', summary: 'Clean.', findings: [], commands_run: [] }),
    });
    const receiptsAfterSubdir = fs.readFileSync(rcptPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    equal(receiptsAfterSubdir.length, 6, 'drifted overflow review must NOT append receipt; subdir review appends 6th');
    deepEqual(receiptsAfterSubdir[5].scoped_files, ['src/app.mjs']);
  } finally { sb.cleanup(); }
});

test('D2 Carbon deadlock parity, duplicate structured REVISE guard, namespace regex parity & buildOpusHandoffBrief explicit override precedence', async (t) => {
  const env = routingEnv('codex-w4a4-'); t.after(env.cleanup);
  const { wtDir } = fixtureWorktree(t, { branch: 'feat/w4a4', files: { 'src/app.mjs': 'export const v = 1;\n' } });
  const now = Date.parse('2026-12-14T04:00:00.000Z');
  const hookOpts = { stateDir: env.stateDir, conversationsDir: env.conversationsDir, proposalsDir: env.proposalsDir, pluginDataDir: env.pluginDataDir, studioPrefsFile: env.prefsFile,
    quotaStateFile: env.quotaStateFile, now };
  const convDup = { consecutiveCodexRevises: 0, lastCodexReviseRoot: '', codexEscalationRequired: false, consumedCodexReceiptIds: [] };
  const dupPayload = { toolResult: { output: { ok: true, mode: 'code_review', verdict: 'REVISE', job_id: 'cdx-dup-1', findings: [{ severity: 'P1', title: 'bug' }] } } };
  const firstEval = evaluateCodexCompletion({ payload: dupPayload, stateDir: env.stateDir, gitRoot: wtDir, conv: convDup, now });
  equal(firstEval.outcome, 'needs_revision'); equal(convDup.consecutiveCodexRevises, 1);
  const replayEval = evaluateCodexCompletion({ payload: dupPayload, stateDir: env.stateDir, gitRoot: wtDir, conv: convDup, now });
  equal(convDup.consecutiveCodexRevises, 1); notEqual(replayEval.outcome, 'escalate_opus');
  const secondDistinctPayload = { toolResult: { output: { ok: true, mode: 'code_review', verdict: 'REVISE', job_id: 'cdx-dup-2', findings: [{ severity: 'P1',
    title: 'still buggy' }] } } };
  const secondEval = evaluateCodexCompletion({ payload: secondDistinctPayload, stateDir: env.stateDir, gitRoot: wtDir, conv: convDup, now });
  expectFields(convDup, { consecutiveCodexRevises: 2, codexEscalationRequired: true }); equal(secondEval.outcome, 'escalate_opus');
  writeJson(env.prefsFile, { schemaVersion: 3, opusGateMode: 'semi', opusGateModel: 'split', fleetDelegationEnabled: true });
  const cidCarbon = 'cid_w4a4_carbon_deadlock', convPath = join(env.pluginDataDir, `${cidCarbon}.json`);
  const readConv = () => readJson(convPath);
  const postEvt = (cidArg, name, args, output) => evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cidArg, cwd: wtDir, modelName: 'Gemini 4 Neon (XHigh)',
    toolCall: { name, args }, toolResult: output === undefined ? {} : { output } }, hookOpts);
  postEvt(cidCarbon, 'swarm', { action: 'add', name: 'review-carbon-2', model: 'gemini-4-carbon-high' }); equal(readConv().activeReviewWorker, 'review-carbon-2');
  equal(readConv().lastReviewerModel, 'carbon');
  const c1 = clearGateState({ cid: cidCarbon, dir: wtDir, verdict: 'REVISE' }, hookOpts); expectFields(c1, { ok: true, outcome: 'needs_revision' });
  equal(readConv().activeReviewWorker, ''); equal(readConv().consecutiveCodexRevises, 1);
  const c1Replay = clearGateState({ cid: cidCarbon, dir: wtDir, verdict: 'REVISE' }, hookOpts); equal(readConv().consecutiveCodexRevises, 1);
  notEqual(c1Replay.outcome, 'escalate_opus'); postEvt(cidCarbon, 'post_message', { to: 'review-carbon-2', text: '@review-carbon-2 please verify fix delta' });
  equal(readConv().activeReviewWorker, 'review-carbon-2');
  const c2 = clearGateState({ cid: cidCarbon, dir: wtDir, verdict: 'REVISE' }, hookOpts); equal(c2.outcome, 'escalate_opus'); equal(readConv().activeReviewWorker, '');
  equal(readConv().consecutiveCodexRevises, 2); equal(readConv().codexEscalationRequired, true);
  postEvt(cidCarbon, 'post_message', { to: 'review-carbon-2' }, { seq: 9 });
  postEvt(cidCarbon, 'read_board', {}, { messages: [{ agent: 'review-carbon-2', seq: 10, text: 'Verdict: APPROVE' }] });
  const cApprove = clearGateState({ cid: cidCarbon, dir: wtDir, verdict: 'APPROVE' }, hookOpts); expectFields(cApprove, { ok: true, outcome: 'approved' });
  equal(readConv().consecutiveCodexRevises, 0); equal(readConv().codexEscalationRequired, false);
  const cidCodexClear = 'cid_w4a4_codex_clear_idempotent';
  postEvt(cidCodexClear, 'codex_review', { cwd: wtDir, mode: 'code_review' }, { ok: true, mode: 'code_review', verdict: 'REVISE', job_id: 'cdx-single-revise-1', findings: [{
    severity: 'P1', title: 'bug' }] });
  const convCodexPath = join(env.pluginDataDir, `${cidCodexClear}.json`); equal(readJson(convCodexPath).consecutiveCodexRevises, 1);
  const cCodexBare = clearGateState({ cid: cidCodexClear, dir: wtDir, verdict: 'REVISE' }, hookOpts); equal(cCodexBare.outcome, 'needs_revision');
  equal(readJson(convCodexPath).consecutiveCodexRevises, 1); postEvt(cidCodexClear, 'swarm', { action: 'add', name: 'review-opus-2', model: 'claude-opus-5-5-high' });
  const cOpus1 = clearGateState({ cid: cidCodexClear, dir: wtDir, verdict: 'REVISE' }, hookOpts); equal(cOpus1.outcome, 'needs_revision');
  equal(readJson(convCodexPath).consecutiveCodexRevises, 1); postEvt(cidCodexClear, 'post_message', { text: '@review-opus-2 check R2 delta' });
  const cOpus2 = clearGateState({ cid: cidCodexClear, dir: wtDir, verdict: 'REVISE' }, hookOpts); equal(cOpus2.outcome, 'needs_revision');
  equal(readJson(convCodexPath).consecutiveCodexRevises, 1); equal(readJson(convCodexPath).codexEscalationRequired, false);
  equal(isCodexWriteDelegationTool('maga-codex:codex_exec'), true); equal(isCodexWriteDelegationTool('call_mcp_tool', { ToolName: 'maga-codex/codex_resume' }), true);
  equal(isCodexWriteDelegationTool('maga-codex.codex_exec'), true);
  writeJson(env.prefsFile, { schemaVersion: 3, codexPluginEnabled: true, codexExecEnabled: true, opusGateMode: 'semi', opusGateModel: 'split', opusGateMinQuota5hPct: 20,
    opusGateMinQuotaWeeklyPct: 15, opusGateCheckpoints: { plan: true, risk: true, stop: true } });
  writeJson(env.quotaStateFile, { schema: 1, updatedAt: now - 10_000, claude: { fiveHourRemainingPct: 85, weeklyRemainingPct: 85 }, gemini: { fiveHourRemainingPct: 85,
    weeklyRemainingPct: 85 }, codex: { fiveHourRemainingPct: 90, weeklyRemainingPct: 90 } });
  const cidNs = 'cid_w4a4_ns_parity';
  evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cidNs, cwd: wtDir, modelName: 'Gemini 4 Neon (XHigh)', toolCall: { name: 'call_mcp_tool', args: {
    ServerName: 'maga-codex', ToolName: 'maga-codex:codex_exec', Arguments: { cwd: wtDir, owned_files: ['src/app.mjs'] } } }, toolResult: { output: { ok: true, worktree_root: wtDir,
    changed_files: ['src/app.mjs'] } } }, hookOpts);
  const expectedTouchedAbs = join(wtDir, 'src', 'app.mjs'), afterExecConv = loadConvState(env.pluginDataDir, cidNs).conv;
  ok(afterExecConv.touchedAbsFiles.includes(expectedTouchedAbs));
  evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cidNs, cwd: wtDir, modelName: 'Gemini 4 Neon (XHigh)', toolCall: { name: 'call_mcp_tool', args: {
    ServerName: 'maga-codex', ToolName: 'maga-codex:codex_review', Arguments: { cwd: wtDir, mode: 'code_review' } } }, toolResult: { output: { ok: true, mode: 'code_review',
    verdict: 'REVISE', job_id: 'cdx-ns-rev-1', findings: [{ severity: 'P1', title: 'namespace bug' }] } } }, hookOpts);
  const afterReviewConv = loadConvState(env.pluginDataDir, cidNs).conv;
  expectFields(afterReviewConv, { lastVerdict: 'REVISE', lastReviewerModel: 'codex', consecutiveCodexRevises: 1 });
  const cidBrief = '11111111-4a04-4333-8444-555555555555';
  fs.writeFileSync(join(env.proposalsDir, `${cidBrief}.json`), JSON.stringify({ version: 1, cascadeId: cidBrief, kind: 'risk', source: 'hook', reason: 'Stale codex proposal on disk',
    ts: now - 5_000, worktreeRoot: wtDir, reviewerModel: 'codex', effectiveModel: 'codex', workerName: 'codex_review', highRiskFiles: ['src/app.mjs'] }, null, 2));
  const briefOpts = { stateDir: env.stateDir, conversationsDir: env.conversationsDir, proposalsDir: env.proposalsDir, quotaStateFile: env.quotaStateFile,
    studioPrefsFile: env.prefsFile, allowAnyDir: true, now };
  const controlBrief = await buildOpusHandoffBrief({ cascadeId: cidBrief, kind: 'risk' }, briefOpts); expectFields(controlBrief, { ok: true, reviewerModel: 'codex' });
  const overrideBrief = await buildOpusHandoffBrief({ cascadeId: cidBrief, kind: 'risk', codexAuthored: true }, briefOpts);
  expectFields(overrideBrief, { ok: true, reviewerModel: 'carbon', effectiveModel: 'carbon', workerName: 'review-carbon', dispatchTool: 'swarm' });
});

test('Analysis schema, plugin deployment manifest and exec prompt', () => {
  const schema = readJson(DEFAULT_ANALYSIS_SCHEMA_PATH);
  expectFields(schema, { additionalProperties: false, required: ['verdict', 'summary', 'verified_evidence', 'recommendations', 'open_risks', 'commands_run'] });
  deepEqual(schema.properties.verdict.enum, ['ALIGN', 'CHALLENGE', 'REVISE']);
  expectFields(schema.properties.verified_evidence.items, { additionalProperties: false, required: ['claim', 'source', 'finding'] });
  ok(CODEX_PLUGIN_FILES.includes('mcp/lib/codex-review-modes.mjs')); ok(CODEX_PLUGIN_FILES.includes('mcp/lib/codex-review-output.mjs'));
  ok(CODEX_PLUGIN_FILES.includes('mcp/lib/analysis-schema.json')); ok(CODEX_PLUGIN_FILES.includes('mcp/lib/codex-sessions.mjs'));
  deepEqual([...CODEX_PLUGIN_FILES].sort(), walkPluginFiles(PLUGIN_DIR));
  const execPrompt = buildCodexExecPrompt('Implement feature', ['src/a.mjs']);
  for (const pattern of [/status: "PARTIAL"/, /risks_or_notes/, /loopback bind EPERM/i]) match(execPrompt, pattern);
});

test('codex-review-modes: mode normalization, schema routing, analysis validation & redacted command merge', () => {
  equal(DEFAULT_REVIEW_MODE, 'code_review'); deepEqual([...VALID_REVIEW_MODES].sort(), ['analysis', 'code_review']);
  deepEqual(normalizeReviewMode(undefined), { ok: true, mode: 'code_review' }); deepEqual(normalizeReviewMode('ANALYSIS'), { ok: true, mode: 'analysis' });
  equal(normalizeReviewMode('write').ok, false); equal(resolveReviewSchemaPath('code_review'), DEFAULT_REVIEW_SCHEMA_PATH);
  equal(resolveReviewSchemaPath('analysis'), DEFAULT_ANALYSIS_SCHEMA_PATH); equal(resolveReviewSchemaPath('analysis', { schemaPath: '/custom/schema.json' }), '/custom/schema.json');
  const analysisPrompt = buildCodexReviewPrompt('Compare architectures', ['src/index.mjs'], { mode: 'analysis' });
  for (const pattern of [/architecture, design, or experiment analysis/, /materiality-first/i, /plain-language bottom line/i, /at most 3 material unknowns/i,
    /Do NOT demand production-grade defensive hardening/i, /verified_evidence/]) match(analysisPrompt, pattern);
  for (const pattern of [/Focus Files:\n- src\/index\.mjs/, /Analysis Request:\nCompare architectures/]) match(analysisPrompt, pattern);
  const resumedAnalysisPrompt = buildCodexReviewPrompt('Check Round 2', [], { mode: 'analysis', isResume: true, sessionId: 'sess_analysis_01' });
  match(resumedAnalysisPrompt, /resuming read-only analysis session 'sess_analysis_01'/);
  const valid = validateAnalysisPayload({ verdict: 'CHALLENGE', summary: 'Flagged a concrete race.', verified_evidence: [{ claim: 'Mutex covers resume',
    source: 'codex-runner.mjs:480', finding: 'Verified' }], recommendations: ['Add regression test'], open_risks: ['win32: unverified-live'], commands_run: ['git status'] });
  equal(valid.valid, true); equal(valid.value.verdict, 'CHALLENGE'); equal(validateReviewModePayload('analysis', valid.value).valid, true);
  equal(validateAnalysisPayload({ ...valid.value, verdict: 'APPROVE' }).valid, false); equal(validateAnalysisPayload({ ...valid.value, extra: 1 }).valid, false);
  equal(validateAnalysisPayload({ ...valid.value, verified_evidence: [{ claim: 'x', source: '', finding: 'y' }] }).valid, false);
  const fakeSecret = ['sk', 'SECRET_CMD_TOKEN_99999'].join('-');
  const reconciled = reconcileObservedCommands(['git status --short', `curl -H "Authorization: Bearer ${fakeSecret}"`, 'node --version'], ['git status --short',
    `env KEY=${fakeSecret} git diff`]);
  equal(reconciled.commands_run.length, 2); equal(reconciled.commands_run[0], 'git status --short'); equal(reconciled.commands_run.join('\n').includes(fakeSecret), false);
  equal(reconciled.commands_reported_unobserved.length, 2); match(reconciled.commands_reported_unobserved[0], /Bearer \*\*\*/);
  equal(reconciled.commands_reported_unobserved[1], 'node --version'); equal(reconciled.commands_reported_unobserved.join('\n').includes(fakeSecret), false);
  const fallbackOnly = reconcileObservedCommands(['node --test', `Bearer ${fakeSecret}`], []); equal(fallbackOnly.commands_run.length, 2);
  equal(fallbackOnly.commands_run[0], 'node --test'); equal(fallbackOnly.commands_run.join('\n').includes(fakeSecret), false);
  deepEqual(fallbackOnly.commands_reported_unobserved, []);
  const shellWrapped = reconcileObservedCommands(['cat hello.txt', 'fabricated-test-cmd'], ["/bin/zsh -lc 'cat hello.txt'"]);
  expectFields(shellWrapped, { commands_run: ["/bin/zsh -lc 'cat hello.txt'"], commands_reported_unobserved: ['fabricated-test-cmd'] });
});

test('runCodexReview: analysis mode, observed commands_run ledger, telemetry & invalid_analysis_schema', async () => {
  const sb = analysisSandbox();
  try {
    const execFn = mockCleanRepo({ [sb.repoA]: sb.repoA });
    let capturedArgs = null;
    let capturedStdin = '';
    const secretTok = ['sk', 'proj', 'OBSERVED_SECRET_123456'].join('-');
    const res = await runCodexReview({ cwd: sb.repoA, prompt: 'Evaluate design tradeoffs', mode: 'analysis', files: ['src/index.mjs'] }, { ...codexPaths(sb), execFileSyncFn: execFn,
      env: {}, spawnFn: (_bin, args) => {
      capturedArgs = args;
      const outFile = outputFile(args), child = makeFakeChild(56001); child.stdin.on('finish', () => { capturedStdin = child.stdinChunks.join(''); });
      setImmediate(() => {
        startThread(child, '019d_ephemeral_should_not_bind');
        child.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'git diff --stat' } })}\n`);
        child.stdout.write(`${JSON.stringify({ type: 'exec_command_end', command: ['curl', '-H', `Bearer ${secretTok}`, 'https://example.invalid'] })}\n`);
        child.stdout.write(`${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100_000, cached_input_tokens: 0, output_tokens: 10_000 } })}\n`);
        writeJson(outFile, { verdict: 'ALIGN', summary: 'Design aligns with CLI constraints.', verified_evidence: [{ claim: 'Read-only resume supported',
          source: 'codex exec resume --help', finding: 'Confirmed' }], recommendations: ['Keep --ephemeral default'], open_risks: [], commands_run: ['git diff --stat',
          'fabricated-unobserved-cmd'] });
        child.stdout.end(); child.emit('close', 0, null);
      });
      return child;
    } });
    expectFields(res, { ok: true, mode: 'analysis', verdict: 'ALIGN' }); equal(res.verified_evidence.length, 1); equal(res.session_id, undefined);
    equal(getCodexSessionBinding('019d_ephemeral_should_not_bind', { stateDir: sb.stateDir }), null);
    equal(capturedArgs[capturedArgs.indexOf('--output-schema') + 1], DEFAULT_ANALYSIS_SCHEMA_PATH); ok(capturedArgs.includes('--ephemeral')); ok(capturedArgs.includes('--sandbox'));
    equal(capturedArgs[capturedArgs.indexOf('--sandbox') + 1], 'read-only'); match(capturedStdin, /Analysis Request:\nEvaluate design tradeoffs/); equal(res.commands_run.length, 2);
    equal(res.commands_run[0], 'git diff --stat'); match(res.commands_run[1], /Bearer \*\*\*/); equal(res.commands_run.join('\n').includes(secretTok), false);
    deepEqual(res.commands_reported_unobserved, ['fabricated-unobserved-cmd']);
    const telemetryLines = fs.readFileSync(join(sb.stateDir, 'codex-telemetry.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    equal(telemetryLines.length, 1); equal(telemetryLines[0].kind, 'analysis'); equal(telemetryLines[0].mode, 'analysis'); equal(telemetryLines[0].resumed, false);
    equal(telemetryLines[0].evidence_count, 1);
    const summary = summarizeCodexTelemetry({ stateDir: sb.stateDir }); expectFields(summary, { totalRuns: 1, reviewRuns: 1 });
    const badMode = await runCodexReview({ cwd: sb.repoA, prompt: 'Check', mode: 'workspace_write' }, { ...codexOptions(sb), execFileSyncFn: execFn });
    expectFields(badMode, { ok: false, error: 'invalid_review_mode' });
    const badSchema = await runCodexReview({ cwd: sb.repoA, prompt: 'Check', mode: 'analysis' }, { ...codexPaths(sb), execFileSyncFn: execFn, env: {}, spawnFn: (_bin, args) => {
      const outFile = outputFile(args), child = makeFakeChild(56002);
      setImmediate(() => {
        child.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'ls -la' } })}\n`);
        writeJson(outFile, { verdict: 'APPROVE', summary: 'wrong schema', findings: [], commands_run: [] }); child.stdout.end(); child.emit('close', 0, null);
      });
      return child;
    } });
    expectFields(badSchema, { ok: false, error: 'invalid_analysis_schema', commands_run: ['ls -la'] });
  } finally { sb.cleanup(); }
});

test('runCodexReview: read-only session_id persistence, resume argv order & fail-closed security matrix', async () => {
  const sb = analysisSandbox();
  try {
    const execFn = mockCleanRepo({ [sb.repoA]: sb.repoA, [sb.repoB]: sb.repoB });
    const baseOpts = { ...codexPaths(sb), execFileSyncFn: execFn, env: {} };
    const sid = '019d1111-2222-7333-8444-555566667777';
    let turn1Args = null;
    let turn2Args = null;
    const t1 = await runCodexReview({ cwd: sb.repoA, prompt: 'Turn 1 analysis', mode: 'analysis', ephemeral: false }, { ...baseOpts, now: () => 1_800_000_001_000,
      spawnFn: (_bin, args) => {
      turn1Args = args;
      const outFile = outputFile(args), child = makeFakeChild(57001);
      setImmediate(() => {
        startThread(child, sid);
        writeJson(outFile, { verdict: 'REVISE', summary: 'Initial round.', verified_evidence: [{ claim: 'A', source: 'src/index.mjs:1', finding: 'ok' }], recommendations: [
          'Inspect B'], open_risks: [], commands_run: ['git diff --stat', 'fabricated-unobserved-cmd'] });
        child.stdout.end(); child.emit('close', 0, null);
      });
      return child;
    } });
    equal(t1.ok, true); equal(t1.session_id, sid); equal(turn1Args.includes('--ephemeral'), false);
    const bound = getCodexSessionBinding(sid, { stateDir: sb.stateDir }); equal(bound?.mode, 'analysis'); equal(bound?.canonical_cwd, sb.repoA);
    const initialLastUsed = bound?.last_used_at;
    const t2 = await runCodexReview({ cwd: sb.repoA, prompt: 'Turn 2 delta', mode: 'analysis', session_id: sid }, { ...baseOpts, now: () => 1_800_000_099_000,
      spawnFn: (_bin, args) => {
      turn2Args = args;
      const outFile = outputFile(args), child = makeFakeChild(57002);
      setImmediate(() => {
        child.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'git log -1' } })}\n`);
        writeJson(outFile, { verdict: 'ALIGN', summary: 'Round 2 converged.', verified_evidence: [{ claim: 'B', source: 'src/index.mjs:1', finding: 'confirmed' }],
          recommendations: [], open_risks: [], commands_run: ['git diff --stat', 'fabricated-unobserved-cmd'] });
        child.stdout.end(); child.emit('close', 0, null);
      });
      return child;
    } });
    equal(t2.ok, true); equal(t2.session_id, sid); expectFields(t2, { verdict: 'ALIGN', commands_run: ['git log -1'] });
    const resumeIdx = turn2Args.indexOf('resume'); ok(resumeIdx > 0, `expected resume subcommand in ${JSON.stringify(turn2Args)}`);
    deepEqual(turn2Args.slice(0, resumeIdx + 1), ['exec', '-C', sb.repoA, '--sandbox', 'read-only', 'resume']); ok(turn2Args.includes('sandbox_mode="read-only"'));
    ok(turn2Args.includes('approval_policy="never"')); equal(turn2Args[turn2Args.indexOf('--output-schema') + 1], DEFAULT_ANALYSIS_SCHEMA_PATH);
    deepEqual(turn2Args.slice(-2), [sid, '-']); equal(turn2Args.some((a) => /workspace-write|danger-full-access|--ephemeral/i.test(a)), false);
    const touched = getCodexSessionBinding(sid, { stateDir: sb.stateDir }); notEqual(touched?.last_used_at, initialLastUsed);
    let unexpectedSpawn = false;
    const guardSpawn = () => { unexpectedSpawn = true; return makeFakeChild(57999); };
    for (const badId of ['', '   ', '../escape']) {
      const r = await runCodexReview({ cwd: sb.repoA, prompt: 'X', mode: 'analysis', session_id: badId }, { ...baseOpts, spawnFn: guardSpawn });
      expectFields(r, { ok: false, error: 'invalid_session_id' });
    }
    const unbound = await runCodexReview({ cwd: sb.repoA, prompt: 'X', mode: 'analysis', session_id: 'unknown_session_123456' }, { ...baseOpts, spawnFn: guardSpawn });
    expectFields(unbound, { ok: false, error: 'session_not_bound' });
    const crossReview = await runCodexReview({ cwd: sb.repoA, prompt: 'X', mode: 'code_review', session_id: sid }, { ...baseOpts, spawnFn: guardSpawn });
    expectFields(crossReview, { ok: false, error: 'session_mode_mismatch' });
    const crossDefault = await runCodexReview({ cwd: sb.repoA, prompt: 'X', session_id: sid }, { ...baseOpts, spawnFn: guardSpawn });
    expectFields(crossDefault, { ok: false, error: 'session_mode_mismatch' }); match(crossDefault.message, /Pass mode: "analysis"/);
    const execSid = '019d_exec_bound_session_001';
    recordCodexSessionBinding({ session_id: execSid, canonical_cwd: sb.repoA, mode: 'exec', provider_id: 'openai', base_url: '' }, { stateDir: sb.stateDir });
    for (const m of ['code_review', 'analysis']) {
      const r = await runCodexReview({ cwd: sb.repoA, prompt: 'X', mode: m, session_id: execSid }, { ...baseOpts, spawnFn: guardSpawn });
      expectFields(r, { ok: false, error: 'session_mode_mismatch' });
    }
    const crossCwd = await runCodexReview({ cwd: sb.repoB, prompt: 'X', mode: 'analysis', session_id: sid }, { ...baseOpts, spawnFn: guardSpawn });
    expectFields(crossCwd, { ok: false, error: 'session_cwd_mismatch' });
    fs.writeFileSync(join(sb.codexHome, 'config.toml'), 'model_provider = "sui"\n[model_providers.sui]\nbase_url = "https://www.sui-xiang.net/v1"\n');
    writeJson(join(sb.stateDir, 'studio-prefs.json'), { codexRelayAllowedRepos: [sb.repoA] });
    const crossProv = await runCodexReview({ cwd: sb.repoA, prompt: 'X', mode: 'analysis', session_id: sid }, { ...baseOpts, spawnFn: guardSpawn });
    expectFields(crossProv, { ok: false, error: 'session_provider_mismatch' }); fs.rmSync(join(sb.codexHome, 'config.toml'), { force: true });
    const activeSessions = new Set();
    let heldChild = null;
    const pRunning = runCodexReview({ cwd: sb.repoA, prompt: 'Hold', mode: 'analysis', session_id: sid }, { ...baseOpts, activeSessions,
      spawnFn: (_bin, args) => { heldChild = makeFakeChild(57010); heldChild._outFile = outputFile(args); return heldChild; } });
    await new Promise((r) => setTimeout(r, 15)); equal(activeSessions.has(sid), true);
    const busyRes = await runCodexReview({ cwd: sb.repoA, prompt: 'Overlap', mode: 'analysis', session_id: sid }, { ...baseOpts, activeSessions, spawnFn: guardSpawn });
    expectFields(busyRes, { ok: false, error: 'session_busy' });
    writeJson(heldChild._outFile, { verdict: 'ALIGN', summary: 'Done', verified_evidence: [], recommendations: [], open_risks: [], commands_run: [] });
    heldChild.emit('close', 0, null); equal((await pRunning).ok, true); equal(activeSessions.has(sid), false); equal(ACTIVE_REVIEW_SESSIONS.size, 0); equal(unexpectedSpawn, false);
  } finally { sb.cleanup(); }
});

test('runCodexReview: binding persistence failure surfaces warning cleanly, and MCP tools forward new fields', async () => {
  const sb = analysisSandbox();
  try {
    const execFn = mockCleanRepo({ [sb.repoA]: sb.repoA }), bindingsPath = resolveSessionBindingsPath({ stateDir: sb.stateDir });
    const lockPath = `${bindingsPath}.lock`; fs.writeFileSync(lockPath, `${process.pid}:${Date.now()}\n`);
    const res = await runCodexReview({ cwd: sb.repoA, prompt: 'Analyze with lock contention', mode: 'analysis', ephemeral: false }, { ...codexPaths(sb), execFileSyncFn: execFn,
      lockMaxWaitMs: 0, lockStaleMs: 60_000, env: {}, spawnFn: (_bin, args) => {
      const outFile = outputFile(args), child = makeFakeChild(58001);
      setImmediate(() => {
        startThread(child, '019d_lock_fail_session');
        writeJson(outFile, { verdict: 'ALIGN', summary: 'Done despite lock failure.', verified_evidence: [], recommendations: [], open_risks: ['Existing risk'], commands_run: [] });
        child.stdout.end(); child.emit('close', 0, null);
      });
      return child;
    } });
    fs.rmSync(lockPath, { force: true }); expectFields(res, { ok: true, session_id: '019d_lock_fail_session', session_resumable: false });
    match(res.session_binding_warning, /Session binding could not be persisted/); equal(res.open_risks.length, 2); match(res.open_risks[1], /Session binding could not be persisted/);
    const reviewTool = MCP_TOOLS.find((t) => t.name === 'codex_review'); ok(reviewTool); deepEqual(reviewTool.inputSchema.properties.mode.enum, ['code_review', 'analysis']);
    equal(reviewTool.inputSchema.properties.ephemeral.type, 'boolean'); equal(reviewTool.inputSchema.properties.session_id.type, 'string');
    let forwarded = null;
    const callRes = await handleToolCall('codex_review', { cwd: sb.repoA, prompt: 'Forward check', mode: 'analysis', ephemeral: false, session_id: '019d_forward_test',
      extra_ignored: 'nope' }, { runCodexReviewFn: async (cleanArgs) => { forwarded = cleanArgs; return { ok: true, mode: 'analysis', verdict: 'ALIGN' }; } });
    equal(callRes.isError, false);
    deepEqual(forwarded, { cwd: sb.repoA, prompt: 'Forward check', mode: 'analysis', ephemeral: false, session_id: '019d_forward_test' });
    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
    const gitIn = (dir, args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: gitEnv });
    const mainRepo = join(sb.root, 'main-repo'), wtDir = join(sb.root, 'wt-feat'); ensureDir(join(mainRepo, 'src')); gitIn(mainRepo, ['init', '-b', 'main']);
    fs.writeFileSync(join(mainRepo, 'src', 'index.mjs'), 'export const v = 1;\n'); gitIn(mainRepo, ['add', '.']); gitIn(mainRepo, ['commit', '-m', 'init']);
    gitIn(mainRepo, ['worktree', 'add', '-b', 'feat/read-only-check', wtDir]);
    const realWtDir = realNative(wtDir);
    recordCodexSessionBinding({ session_id: '019d_analysis_only_001', canonical_cwd: realWtDir, mode: 'analysis', provider_id: 'openai', base_url: '' }, { stateDir: sb.stateDir });
    const resumeAttempt = await runCodexResume({ cwd: realWtDir, session_id: '019d_analysis_only_001', prompt: 'Try write escalation', owned_files: ['src/index.mjs'] }, {
      ...codexPaths(sb), env: { AGY_CODEX_EXEC_ENABLED: '1' } });
    expectFields(resumeAttempt, { ok: false, code: 'session_mode_mismatch' });
    const reviewSid = '019d_code_review_ro_001';
    recordCodexSessionBinding({ session_id: reviewSid, canonical_cwd: sb.repoA, mode: 'code_review', provider_id: 'openai', base_url: '' }, { stateDir: sb.stateDir });
    let reviewResumeArgs = null;
    const reviewResume = await runCodexReview({ cwd: sb.repoA, prompt: 'Recheck finding 1', session_id: reviewSid }, { ...codexPaths(sb), execFileSyncFn: execFn, env: {},
      spawnFn: (_bin, args) => {
      reviewResumeArgs = args;
      const outFile = outputFile(args), child = makeFakeChild(58002);
      setImmediate(() => {
        writeJson(outFile, { verdict: 'APPROVE', summary: 'Finding resolved.', findings: [], commands_run: [] });
        child.stdout.end(); child.emit('close', 0, null);
      });
      return child;
    } });
    expectFields(reviewResume, { ok: true, mode: 'code_review' }); equal(reviewResume.session_id, reviewSid);
    equal(reviewResumeArgs[reviewResumeArgs.indexOf('--output-schema') + 1], DEFAULT_REVIEW_SCHEMA_PATH);
    deepEqual(reviewResumeArgs.slice(0, 6), ['exec', '-C', sb.repoA, '--sandbox', 'read-only', 'resume']);
  } finally { sb.cleanup(); }
});

test('codex_review anti-snowball resume budget: 2-round enforcement without gross-token blocking, failure non-charge & legacy defaults', async () => {
  equal(MAX_REVIEW_RESUME_ROUNDS, 2);
  const sb = analysisSandbox('maga-codex-budget-');
  try {
    const execFn = mockCleanRepo({ [sb.repoA]: sb.repoA });
    let spawnCount = 0;
    const makeReviewSpawner = (sid, inputTokens, failExit = false) => (_bin, args) => {
      spawnCount += 1;
      const outFile = outputFile(args), child = makeFakeChild(59000 + spawnCount);
      setImmediate(() => {
        if (failExit) {
          child.stderr.write('429 Too Many Requests; try again in 5 minutes\n'); child.stdout.end(); child.emit('close', 1, null);
          return;
        }
        if (sid) startThread(child, sid);
        child.stdout.write(`${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: inputTokens, cached_input_tokens: Math.round(inputTokens * 0.95), output_tokens: 5_000 } })}\n`);
        writeJson(outFile, { verdict: 'REVISE', summary: 'Checked.', findings: [], commands_run: [] }); child.stdout.end(); child.emit('close', 0, null);
      });
      return child;
    };
    const baseOpts = { ...codexOptions(sb), execFileSyncFn: execFn }, sidRounds = '019d_budget_rounds_001';
    const r0 = await runCodexReview({ cwd: sb.repoA, prompt: 'Init', ephemeral: false }, { ...baseOpts, spawnFn: makeReviewSpawner(sidRounds, 5_700_000) });
    equal(r0.ok, true); equal(getCodexSessionBinding(sidRounds, { stateDir: sb.stateDir }).resume_count, 0);
    equal(getCodexSessionBinding(sidRounds, { stateDir: sb.stateDir }).cumulative_input_tokens, 5_700_000);
    const rFail = await runCodexReview({ cwd: sb.repoA, prompt: 'Quota hit', session_id: sidRounds }, { ...baseOpts, spawnFn: makeReviewSpawner(null, 0, true) });
    expectFields(rFail, { ok: false, error: 'codex_quota_exhausted' }); equal(getCodexSessionBinding(sidRounds, { stateDir: sb.stateDir }).resume_count, 0);
    // High gross cached input (5.7M) must NOT block R1/R2 while resume_count < MAX_REVIEW_RESUME_ROUNDS.
    const r1 = await runCodexReview({ cwd: sb.repoA, prompt: 'R1', session_id: sidRounds }, { ...baseOpts, spawnFn: makeReviewSpawner(null, 3_500_000) });
    equal(r1.ok, true); equal(getCodexSessionBinding(sidRounds, { stateDir: sb.stateDir }).resume_count, 1);
    const r2 = await runCodexReview({ cwd: sb.repoA, prompt: 'R2', session_id: sidRounds }, { ...baseOpts, spawnFn: makeReviewSpawner(null, 2_000_000) });
    equal(r2.ok, true); equal(getCodexSessionBinding(sidRounds, { stateDir: sb.stateDir }).resume_count, 2);
    const spawnsBeforeBlock = spawnCount;
    const r3 = await runCodexReview({ cwd: sb.repoA, prompt: 'R3', session_id: sidRounds }, { ...baseOpts, spawnFn: makeReviewSpawner(null, 100_000) });
    expectFields(r3, { ok: false, error: 'codex_resume_budget_exceeded', escalate: 'review-opus', resume_count: 2 });
    match(r3.hint, /review-opus/); match(r3.hint, /2 resume rounds/); doesNotMatch(r3.hint, /2M/); equal(spawnCount, spawnsBeforeBlock);
    const bindingsPath = resolveSessionBindingsPath({ stateDir: sb.stateDir }), rawStore = readJson(bindingsPath);
    rawStore.sessions['019d_legacy_binding_001'] = { session_id: '019d_legacy_binding_001', canonical_cwd: sb.repoA, mode: 'code_review', provider_id: 'openai', base_url: '',
      created_at: new Date().toISOString(), last_used_at: new Date().toISOString() };
    fs.writeFileSync(bindingsPath, JSON.stringify(rawStore, null, 2));
    const legacyRec = getCodexSessionBinding('019d_legacy_binding_001', { stateDir: sb.stateDir }); expectFields(legacyRec, { resume_count: 0, cumulative_input_tokens: 0 });
    const legR1 = await runCodexReview({ cwd: sb.repoA, prompt: 'Legacy R1', session_id: '019d_legacy_binding_001' }, { ...baseOpts, spawnFn: makeReviewSpawner(null, 2_500_000) });
    equal(legR1.ok, true);
    const legR2 = await runCodexReview({ cwd: sb.repoA, prompt: 'Legacy R2', session_id: '019d_legacy_binding_001' }, { ...baseOpts, spawnFn: makeReviewSpawner(null, 2_500_000) });
    equal(legR2.ok, true);
    const legR3 = await runCodexReview({ cwd: sb.repoA, prompt: 'Legacy R3 blocked by rounds', session_id: '019d_legacy_binding_001' }, { ...baseOpts, spawnFn: makeReviewSpawner(null, 100_000) });
    expectFields(legR3, { ok: false, error: 'codex_resume_budget_exceeded', escalate: 'review-opus', resume_count: 2 });
  } finally { sb.cleanup(); }
});

test('codex-review-output: classifyCodexExecFailure & compactReviewResult sidecar redaction, shape preservation & 64-file pruning', async () => {
  const sb = analysisSandbox('maga-codex-output-');
  try {
    equal(MAX_INLINE_REVIEW_CHARS, 3500); deepEqual(classifyCodexExecFailure('Exited with status 2', []), { error: 'codex_exec_failed' });
    deepEqual(classifyCodexExecFailure('', ['Rate limit reached for model']), { error: 'codex_quota_exhausted', retry_hint: null });
    const withHint = classifyCodexExecFailure('Error 429: usage limit exceeded, retry-after: 45s.', []); equal(withHint.error, 'codex_quota_exhausted');
    match(withHint.retry_hint, /retry-after: 45s/i);
    const pluginDataDir = join(sb.root, 'plugin-data');
    const small = { ok: true, job_id: 'cdx-small', verdict: 'APPROVE', summary: 'Clean.', findings: [], commands_run: [] };
    equal(compactReviewResult(small, { pluginDataDir, stateDir: sb.stateDir }), small);
    const leakedSecret = ['sk', 'proj', 'SIDE_CAR_SECRET_ABC123'].join('-');
    const bigReview = { ok: true, job_id: 'cdx-big-review', verdict: 'REVISE', summary: 'Two real bugs found.', findings: [{ severity: 'P1', line_range: 'src/index.mjs:10-20',
      title: 'Race condition', failure_scenario: `Token ${leakedSecret} leaks when ` + 'a'.repeat(1800), minimal_fix: 'Use atomic lock and ' + 'b'.repeat(1800) }], commands_run: [
      'node --test'] };
    const compacted = compactReviewResult(bigReview, { pluginDataDir, stateDir: sb.stateDir });
    expectFields(compacted, { truncated: true, verdict: 'REVISE', summary: 'Two real bugs found.' }); equal(compacted.findings.length, 1);
    ok(compacted.findings[0].failure_scenario.endsWith('... [truncated]')); ok(compacted.findings[0].failure_scenario.length <= 200);
    ok(compacted.findings[0].minimal_fix.endsWith('... [truncated]')); ok(compacted.findings[0].minimal_fix.length <= 200);
    equal(compacted.report_path, join(pluginDataDir, 'review-reports', 'cdx-big-review.json'));
    equal(compacted.report_path.startsWith(os.tmpdir()) && !pluginDataDir.startsWith(os.tmpdir()), false);
    const sidecarRaw = fs.readFileSync(compacted.report_path, 'utf8'); equal(sidecarRaw.includes(leakedSecret), false); match(sidecarRaw, /sk-\*\*\*/);
    equal(JSON.parse(sidecarRaw).findings[0].minimal_fix.length > 1000, true);
    if (process.platform !== 'win32') { equal(fs.statSync(compacted.report_path).mode & 0o777, 0o600); }
    const bigAnalysis = { ok: true, job_id: 'cdx-big-analysis', verdict: 'CHALLENGE', summary: 'Bottom line: cache invalidation is missing.', verified_evidence: [{ claim: 'No TTL',
      source: 'src/index.mjs:1', finding: 'c'.repeat(2000) }], recommendations: ['d'.repeat(2000)], open_risks: ['none'], commands_run: [] };
    const compactedAnalysis = compactReviewResult(bigAnalysis, { pluginDataDir, stateDir: sb.stateDir }); expectFields(compactedAnalysis, { truncated: true, verdict: 'CHALLENGE' });
    ok(compactedAnalysis.verified_evidence[0].finding.endsWith('... [truncated]')); ok(compactedAnalysis.verified_evidence[0].finding.length <= 200);
    ok(compactedAnalysis.recommendations[0].endsWith('... [truncated]')); ok(compactedAnalysis.recommendations[0].length <= 200);
    const reportsDir = join(pluginDataDir, 'review-reports'), nowMs = Date.now();
    for (let i = 0; i < 66; i += 1) {
      const f = join(reportsDir, `old-${String(i).padStart(3, '0')}.json`); fs.writeFileSync(f, '{}');
      const mSec = (nowMs - (100 - i) * 1000) / 1000; fs.utimesSync(f, mSec, mSec);
    }
    const staleFile = join(reportsDir, 'stale-25h.json'); fs.writeFileSync(staleFile, '{}');
    const staleSec = (nowMs - 25 * 60 * 60 * 1000) / 1000; fs.utimesSync(staleFile, staleSec, staleSec);
    const prunedRes = compactReviewResult({ ...bigReview, job_id: 'cdx-newest-65' }, { pluginDataDir, stateDir: sb.stateDir, now: () => nowMs });
    equal(fs.existsSync(staleFile), false); equal(fs.existsSync(prunedRes.report_path), true);
    const remainingReports = fs.readdirSync(reportsDir).filter((f) => f.endsWith('.json')); equal(remainingReports.length, 64);
    const execFn = mockCleanRepo({ [sb.repoA]: sb.repoA });
    const e2eRes = await runCodexReview({ cwd: sb.repoA, prompt: 'Check big payload' }, { ...codexPaths(sb), execFileSyncFn: execFn, jobId: 'cdx-e2e-compact', env: {},
      spawnFn: (_b, args) => {
      const outFile = outputFile(args), child = makeFakeChild(59999);
      setImmediate(() => {
        writeJson(outFile, { verdict: 'REVISE', summary: 'Large finding.', findings: [{ severity: 'P2', line_range: 'src/index.mjs:1', title: 'Big', failure_scenario: 'x'.repeat(
          2000), minimal_fix: 'y'.repeat(2000) }], commands_run: [] });
        child.stdout.end(); child.emit('close', 0, null);
      });
      return child;
    } });
    expectFields(e2eRes, { ok: true, truncated: true }); equal(e2eRes.report_path, join(sb.stateDir, 'plugins', 'maga-codex', 'review-reports', 'cdx-e2e-compact.json'));
    equal(fs.existsSync(e2eRes.report_path), true);
  } finally { sb.cleanup(); }
});

test('severity-to-verdict prompts, R2+ scope lock, verdict_warnings, non-hiding compaction & usage warning', async () => {
  const freshReview = buildCodexReviewPrompt('Check diff', ['src/index.mjs']);
  for (const pattern of [/P2-only nits MUST return `APPROVE`, NEVER `REVISE`/, /`REVISE` ONLY when at least one reproducible blocking P0 or P1 defect exists/,
    /Trigger realism calibration:.*artificial fault injection.*sub-frame multi-step UI interleaving MUST be rated P2/, /win32: unverified-live/]) match(freshReview, pattern);
  doesNotMatch(freshReview, /Resumed Review Scope Lock/);
  const resumedReview = buildCodexReviewPrompt('Verify fix delta', [], { mode: 'code_review', isResume: true, sessionId: 'sess_rev_r2' });
  for (const pattern of [/Resumed Review Scope Lock \(R2\+\)/, /original P0\/P1 findings/, /FORBID widening scope to hunt unrelated 2nd-order P2 edges/,
    /Stop with `APPROVE` once all blocking P0\/P1 findings are resolved/]) match(resumedReview, pattern);
  const resumedAnalysis = buildCodexReviewPrompt('Follow-up tradeoff', [], { mode: 'analysis', isResume: true, sessionId: 'sess_ana_r2' });
  for (const pattern of [/return `ALIGN` when the evidence supports the main direction/, /win32: unverified-live/]) match(resumedAnalysis, pattern);
  doesNotMatch(resumedAnalysis, /Resumed Review Scope Lock/);
  const mkF = (severity, idx) => ({ severity, line_range: `src/a.mjs:${idx}`, title: `Issue ${idx}`, failure_scenario: 'Breaks', minimal_fix: 'Fix' });
  deepEqual(computeVerdictWarnings('code_review', { verdict: 'REVISE', findings: [mkF('P2', 1)] }), ['contradictory_revise_no_blockers']);
  deepEqual(computeVerdictWarnings('code_review', { verdict: 'APPROVE', findings: [mkF('P1', 1)] }), ['contradictory_approve_with_blockers']);
  deepEqual(computeVerdictWarnings('code_review', { verdict: 'APPROVE', findings: [mkF('P2', 1)] }), []);
  deepEqual(computeVerdictWarnings('code_review', { verdict: 'REVISE', findings: [mkF('P1', 1), mkF('P2', 2), mkF('P2', 3), mkF('P2', 4), mkF('P2', 5), mkF('P2', 6)] }), [
    'findings_count_exceeded']);
  deepEqual(computeVerdictWarnings('analysis', { verdict: 'ALIGN', open_risks: ['r1', 'r2', 'r3', 'r4'] }), ['open_risks_count_exceeded']);
  deepEqual(computeVerdictWarnings('analysis', { verdict: 'ALIGN', open_risks: ['r1', 'r2', 'r3'] }), []);
  const sb = analysisSandbox('maga-codex-w1-');
  try {
    const pluginDataDir = join(sb.root, 'plugin-data');
    const mixedFindings = [mkF('P2', 1), mkF('P1', 2), mkF('P2', 3), mkF('P0', 4), mkF('P2', 5), mkF('P2', 6), mkF('P2', 7)];
    const manyPayload = { ok: true, job_id: 'cdx-mixed-7', verdict: 'REVISE', summary: 'Blockers and nits.', verdict_warnings: ['findings_count_exceeded'],
      session_usage_warning: 'Usage warning preserved.', findings: mixedFindings, commands_run: [] };
    const compactedMixed = compactReviewResult(manyPayload, { pluginDataDir, stateDir: sb.stateDir }); equal(compactedMixed.truncated, true);
    equal(compactedMixed.findings.length, 5); deepEqual(compactedMixed.findings.map((f) => f.severity), ['P0', 'P1', 'P2', 'P2', 'P2']);
    expectFields(compactedMixed, { omitted_findings_count: 2, verdict_warnings: ['findings_count_exceeded'], session_usage_warning: 'Usage warning preserved.' });
    equal(readJson(compactedMixed.report_path).findings.length, 7);
    const sevenBlockers = [{ ...mkF('P1', 1), failure_scenario: 'a'.repeat(700), minimal_fix: 'b'.repeat(700) }, { ...mkF('P0', 2), failure_scenario: 'a'.repeat(700),
      minimal_fix: 'b'.repeat(700) }, { ...mkF('P1', 3), failure_scenario: 'a'.repeat(700), minimal_fix: 'b'.repeat(700) }, { ...mkF('P0', 4), failure_scenario: 'a'.repeat(700),
      minimal_fix: 'b'.repeat(700) }, { ...mkF('P1', 5), failure_scenario: 'a'.repeat(700), minimal_fix: 'b'.repeat(700) }, { ...mkF('P1', 6), failure_scenario: 'a'.repeat(700),
      minimal_fix: 'b'.repeat(700) }, { ...mkF('P0', 7), failure_scenario: 'a'.repeat(700), minimal_fix: 'b'.repeat(700) }];
    const compactedBlockers = compactReviewResult({ ok: true, job_id: 'cdx-blockers-7', verdict: 'REVISE', summary: 'All blockers.', findings: sevenBlockers, commands_run: [] }, {
      pluginDataDir, stateDir: sb.stateDir });
    equal(compactedBlockers.findings.length, 7); deepEqual(compactedBlockers.findings.slice(0, 3).map((f) => f.severity), ['P0', 'P0', 'P0']);
    equal(compactedBlockers.omitted_findings_count, undefined);
    const failFs = { mkdirSync: () => {}, writeFileSync: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); }, rmSync: () => {} };
    const fallbackComplete = compactReviewResult(manyPayload, { pluginDataDir, stateDir: sb.stateDir, fsMod: failFs }); equal(fallbackComplete.findings.length, 7);
    expectFields(fallbackComplete, { report_path: undefined, omitted_findings_count: undefined, verdict_warnings: ['findings_count_exceeded'] });
    const execFn = mockCleanRepo({ [sb.repoA]: sb.repoA }), sid = '019d_usage_warn_sess_01';
    recordCodexSessionBinding({ session_id: sid, canonical_cwd: sb.repoA, mode: 'code_review', provider_id: 'openai', base_url: '' }, { stateDir: sb.stateDir });
    const e2e = await runCodexReview({ cwd: sb.repoA, prompt: 'Recheck', session_id: sid }, { ...codexPaths(sb), execFileSyncFn: execFn, env: {},
      recordReviewSessionUsageFn: () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); }, spawnFn: (_b, args) => {
      const outFile = outputFile(args), child = makeFakeChild(59101);
      setImmediate(() => {
        writeJson(outFile, { verdict: 'REVISE', summary: 'Six P2 nits.', findings: [mkF('P2', 1), mkF('P2', 2), mkF('P2', 3), mkF('P2', 4), mkF('P2', 5), mkF('P2', 6)],
          commands_run: [] });
        child.stdout.end(); child.emit('close', 0, null);
      });
      return child;
    } });
    expectFields(e2e, { ok: true, verdict: 'REVISE', verdict_warnings: ['contradictory_revise_no_blockers', 'findings_count_exceeded'] });
    match(String(e2e.session_usage_warning || ''), /ENOSPC/); equal(e2e.findings.length, 5); equal(e2e.omitted_findings_count, 1);
    const telLines = fs.readFileSync(join(sb.stateDir, 'codex-telemetry.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    equal(telLines[telLines.length - 1].findings_count, 6);
  } finally { sb.cleanup(); }
});

test('runCodexReview ephemeral defaults: code_review persists session_id by default, explicit ephemeral: true opts out, analysis stays ephemeral', async () => {
  const sb = analysisSandbox('maga-codex-eph-');
  try {
    const execFn = mockCleanRepo({ [sb.repoA]: sb.repoA }), baseOpts = { ...codexOptions(sb), execFileSyncFn: execFn };
    const runOnce = async (params, sid, mode = 'code_review') => {
      let capturedArgs = null;
      const res = await runCodexReview(params, { ...baseOpts, spawnFn: (_bin, args) => {
        capturedArgs = args;
        const outFile = outputFile(args), child = makeFakeChild(59500);
        setImmediate(() => {
          startThread(child, sid);
          const payload = mode === 'analysis' ? { verdict: 'ALIGN', summary: 'Aligned.', verified_evidence: [], recommendations: [], open_risks: [], commands_run: [] } : {
            verdict: 'APPROVE', summary: 'Clean.', findings: [], commands_run: [] };
          writeJson(outFile, payload); child.stdout.end(); child.emit('close', 0, null);
        });
        return child;
      } });
      return { res, capturedArgs };
    };
    const sidDefault = '019d_code_review_default_bind';
    const defReview = await runOnce({ cwd: sb.repoA, prompt: 'Default review' }, sidDefault); equal(defReview.res.ok, true);
    equal(defReview.capturedArgs.includes('--ephemeral'), false); equal(defReview.res.session_id, sidDefault);
    equal(getCodexSessionBinding(sidDefault, { stateDir: sb.stateDir })?.mode, 'code_review');
    const sidOptOut = '019d_code_review_opt_out';
    const optOutReview = await runOnce({ cwd: sb.repoA, prompt: 'Throwaway review', ephemeral: true }, sidOptOut); equal(optOutReview.res.ok, true);
    equal(optOutReview.capturedArgs.includes('--ephemeral'), true); equal(optOutReview.res.session_id, undefined);
    equal(getCodexSessionBinding(sidOptOut, { stateDir: sb.stateDir }), null);
    const sidAnalysis = '019d_analysis_default_eph';
    const defAnalysis = await runOnce({ cwd: sb.repoA, prompt: 'Default analysis', mode: 'analysis' }, sidAnalysis, 'analysis');
    equal(defAnalysis.res.ok, true); equal(defAnalysis.capturedArgs.includes('--ephemeral'), true); equal(defAnalysis.res.session_id, undefined);
    equal(getCodexSessionBinding(sidAnalysis, { stateDir: sb.stateDir }), null);
  } finally { sb.cleanup(); }
});

test('4-level split precedence across Hook & Daemon (deadlock > plan/ui > codexAuthored -> carbon > codex)', () => {
  const resolvers = [['hook', hookResolveCheckpointReviewer], ['daemon', daemonResolveCheckpointReviewer]];
  for (const [label, resolve] of resolvers) {
    equal(resolve('split', 'risk', { codexAuthored: true, codexEscalationRequired: true }), 'opus', `[${label}] deadlock flag must beat codexAuthored`);
    equal(resolve('split', 'debug', { codexAuthored: true, consecutiveCodexRevises: 2 }), 'opus', `[${label}] >=2 consecutive Codex REVISE must beat codexAuthored`);
    for (const opusKind of ['plan', 'brainstorm', 'architect', 'ui-review']) {
      equal(resolve('split', opusKind, { codexAuthored: true }), 'opus', `[${label}] ${opusKind} must route to opus even with codexAuthored`);
    }
    equal(resolve('split', 'risk', { codexAuthored: true, changedRelPaths: ['studio/styles/theme.css'] }), 'opus',
      `[${label}] UI-only risk must route to opus even with codexAuthored`);
    for (const codeKind of ['risk', 'debug', 'diff', 'release', 'code_audit']) {
      equal(resolve('split', codeKind, { codexAuthored: true }), 'carbon', `[${label}] codexAuthored ${codeKind} must route to carbon`);
    }
    equal(resolve('split', 'stop', { auditSubtype: 'diff', codexAuthored: true }), 'carbon', `[${label}] codexAuthored stop(diff) must route to carbon`);
    for (const codeKind of ['risk', 'debug', 'diff', 'release', 'code_audit']) {
      equal(resolve('split', codeKind, { codexAuthored: false }), 'codex', `[${label}] non-codexAuthored ${codeKind} must route to codex`);
    }
    equal(resolve('split', 'stop', { auditSubtype: 'code_audit', codexAuthored: false }), 'codex', `[${label}] non-codexAuthored stop(code_audit) must route to codex`);
    equal(resolve('codex', 'risk', { codexAuthored: true }), 'codex', `[${label}] codex mode stays codex`);
    equal(resolve('opus', 'risk', { codexAuthored: false }), 'opus', `[${label}] opus mode stays opus`);
  }
  for (const normalize of [daemonNormalizeReviewerModel, desktopNormalizeReviewerModel]) { equal(normalize('carbon', 'codex'), 'codex');
  equal(normalize('unknown', 'codex'), 'codex'); }
  const deadlockPolicy = evaluateQuotaPolicy({ opusGateModel: 'split', opusGateMinQuota5hPct: 20, opusGateMinQuotaWeeklyPct: 15 }, { claude5hPct: 80, claudeWeeklyPct: 80,
    gemini5hPct: 80, geminiWeeklyPct: 80, codexFiveHourPct: 90, codexWeeklyPct: 90 }, { kind: 'risk', codexAuthored: true, codexAuthoredFiles: ['core/daemon/auth.mjs'],
    codexEscalationRequired: true });
  expectFields(deadlockPolicy, { reviewerModel: 'opus', workerName: 'review-opus', quotaPool: 'claude', authorOverride: undefined });
});

test('isSelfOrHigherModel allows Gemini Neon/Carbon coordinators to summon carbon while preserving Claude Opus skip', () => {
  const opus = 'Claude Opus 5.5 (High)';
  for (const [reviewer, coordinator, skip] of [
    ['carbon', 'Gemini 4 Neon', false], ['carbon', 'Gemini 4 Neon (XHigh)', false],
    ['carbon', 'Gemini 4 Carbon (High)', false], ['carbon', 'gemini-4-carbon-high', false],
    ['carbon', opus, true], ['opus', opus, true], ['opus', 'Gemini 4 Carbon (High)', false], ['codex', opus, false],
  ]) equal(isSelfOrHigherModel(reviewer, coordinator), skip, coordinator);
});

test('Low or zero Gemini quota keeps Carbon as reviewer without Opus or Codex fallback', (t) => {
  const env = routingEnv('codex-w3-quota-'); t.after(env.cleanup);
  const prefs = { opusGateModel: 'split', opusGateMinQuota5hPct: 20, opusGateMinQuotaWeeklyPct: 15 };
  const low5h = evaluateQuotaPolicy(prefs, { claude5hPct: 90, claudeWeeklyPct: 90, gemini5hPct: 10, geminiWeeklyPct: 80, codexFiveHourPct: 95, codexWeeklyPct: 95 }, { kind: 'risk',
    codexAuthored: true, codexAuthoredFiles: ['core/daemon/auth.mjs'] });
  expectFields(low5h, { healthy: true, quotaBlocked: false, reviewerModel: 'carbon', effectiveModel: 'carbon', workerName: 'review-carbon',
    recommendedModelId: 'gemini-4-carbon-high' });
  expectFields(low5h, { quotaPool: 'gemini', pool5hPct: 10, useFallback: false, reason: undefined, authorOverride: 'codex_authored' });
  const lowWk = evaluateQuotaPolicy(prefs, { claude5hPct: 90, claudeWeeklyPct: 90, gemini5hPct: 80, geminiWeeklyPct: 0, codexFiveHourPct: 95, codexWeeklyPct: 95 }, { kind: 'diff',
    codexAuthored: true, codexAuthoredFiles: ['core/daemon/auth.mjs'] });
  expectFields(lowWk, { poolWeeklyPct: 0, healthy: true, quotaBlocked: false, reviewerModel: 'carbon', useFallback: false });
  const lowClaude = evaluateQuotaPolicy(prefs, { claude5hPct: 5, claudeWeeklyPct: 5, gemini5hPct: 80, geminiWeeklyPct: 80, codexFiveHourPct: 0, codexWeeklyPct: 0 }, { kind: 'risk',
    codexAuthored: true, codexAuthoredFiles: ['core/daemon/auth.mjs'] });
  expectFields(lowClaude, { healthy: true, quotaBlocked: false, reviewerModel: 'carbon', useFallback: false });
  const { wtDir } = reviewRepo(t);
  const nowMs = Date.parse('2026-12-14T03:00:00.000Z');
  writeJson(env.prefsFile, { codexPluginEnabled: true, codexExecEnabled: true, opusGateMode: 'auto', opusGateModel: 'split', opusGateMinQuota5hPct: 20, opusGateMinQuotaWeeklyPct: 15,
    opusGateCheckpoints: { plan: true, risk: true, stop: true } });
  writeJson(env.quotaStateFile, { schema: 1, updatedAt: nowMs - 10_000, claude: { fiveHourRemainingPct: 95, weeklyRemainingPct: 95 }, gemini: { fiveHourRemainingPct: 10,
    weeklyRemainingPct: 80 }, codex: { fiveHourRemainingPct: 95, weeklyRemainingPct: 95 } });
  fs.writeFileSync(join(env.stateDir, 'codex-telemetry.jsonl'), `${JSON.stringify({ ts: new Date(nowMs - 60_000).toISOString(), kind: 'exec', job_id: 'exec-low-gemini', ok: true,
    cwd: wtDir, changed_files_count: 1, owned_files: ['core/daemon/auth.mjs'], changed_files: ['core/daemon/auth.mjs'] })}\n`);
  const pre = evaluatePreflight({ kind: 'diff', cwd: wtDir, files: ['core/daemon/auth.mjs'], model: 'Gemini 4 Neon (XHigh)', cid: 'cid-low-gemini-1' }, { stateDir: env.stateDir,
    conversationsDir: env.conversationsDir, proposalsDir: env.proposalsDir, pluginDataDir: env.pluginDataDir, studioPrefsFile: env.prefsFile, quotaStateFile: env.quotaStateFile,
    now: nowMs }, () => false);
  expectFields(pre, { action: 'run_swarm', downgradedReason: undefined, reviewerModel: 'carbon', workerName: 'review-carbon', quotaPool: 'gemini', quotaReason: undefined });
  expectFields(pre, { useFallback: false, gemini5hPct: 10, authorOverride: 'codex_authored' });
});

test('Preflight and daemon handoff preserve carbon without writing proposal files', async (t) => {
  const env = routingEnv('codex-w3-stack-'); t.after(env.cleanup);
  const { wtDir } = reviewRepo(t); fs.writeFileSync(join(wtDir, 'core', 'daemon', 'auth.mjs'), 'export const authVersion = 2;\n');
  const nowMs = Date.parse('2026-12-14T03:00:00.000Z'), cid = '11111111-2222-4333-8444-555555555555';
  writeJson(env.prefsFile, { schemaVersion: 3, codexPluginEnabled: true, codexExecEnabled: true, opusGateMode: 'semi', opusGateModel: 'split', opusGateMinQuota5hPct: 20,
    opusGateMinQuotaWeeklyPct: 15, opusGateCheckpoints: { plan: true, risk: true, stop: true } });
  writeJson(env.quotaStateFile, { schema: 1, updatedAt: nowMs - 15_000, claude: { fiveHourRemainingPct: 84, weeklyRemainingPct: 79 }, gemini: { fiveHourRemainingPct: 72,
    weeklyRemainingPct: 68 }, codex: { fiveHourRemainingPct: 91, weeklyRemainingPct: 88 } });
  fs.writeFileSync(join(env.stateDir, 'codex-telemetry.jsonl'), `${JSON.stringify({ ts: new Date(nowMs - 60_000).toISOString(), kind: 'exec', job_id: 'exec-fullstack-1', ok: true,
    cwd: wtDir, changed_files_count: 1, owned_files: ['core/daemon/auth.mjs'], changed_files: ['core/daemon/auth.mjs'] })}\n`);
  const preRes = evaluatePreflight({ kind: 'diff', cwd: wtDir, files: ['core/daemon/auth.mjs'], model: 'Gemini 4 Neon (XHigh)', cid }, { stateDir: env.stateDir,
    conversationsDir: env.conversationsDir, proposalsDir: env.proposalsDir, pluginDataDir: env.pluginDataDir, studioPrefsFile: env.prefsFile, quotaStateFile: env.quotaStateFile,
    now: nowMs }, () => false);
  expectFields(preRes, { action: 'run_swarm', mode: 'on', reviewerModel: 'carbon', authorOverride: 'codex_authored' });
  equal(fs.existsSync(join(env.proposalsDir, cid + '.json')), false);
  const daemonOpts = { stateDir: env.stateDir, conversationsDir: env.conversationsDir, proposalsDir: env.proposalsDir, quotaStateFile: env.quotaStateFile,
    studioPrefsFile: env.prefsFile, pluginsDir: env.pluginsDir, now: nowMs + 500 };
  const status = getOpusGateStatus({ cascadeId: cid }, daemonOpts);
  expectFields(status, { ok: true, configuredModel: 'split', opusGateMode: 'on', proposal: null });
  const brief = await buildOpusHandoffBrief({ cascadeId: cid, kind: 'diff', dirPath: wtDir, authorOverride: preRes.authorOverride, codexAuthored: true,
    highRiskFiles: ['core/daemon/auth.mjs'] }, { ...daemonOpts, allowAnyDir: true });
  expectFields(brief, { ok: true, reviewerModel: 'carbon', effectiveModel: 'carbon', workerName: 'review-carbon', recommendedModelId: 'gemini-4-carbon-high',
    dispatchTool: 'swarm', quotaPool: 'gemini' });
  for (const pattern of [/review-carbon/, /gemini-4-carbon-high/]) match(brief.swarmPrompt, pattern);
  for (const pattern of [/claude-opus-5-5-high/, /codex_review/]) doesNotMatch(brief.swarmPrompt, pattern);
  const overview = await collectStudioOverview({ cascadeId: cid }, { authorizedDirs: [], nativeProjectsDir: join(env.root, 'native-projects'), convWtDir: join(env.root, 'conv-wt'),
    conversationsDir: env.conversationsDir, studioPrefsFile: env.prefsFile, collectUsageStatsAsync: async () => ({ days: [] }), quotaOpts: { quotaStateFile: env.quotaStateFile },
    opusOpts: daemonOpts, getAutoCompactStatus: () => ({ pluginInstalled: false, request: null }), getAnchorsStatus: () => ({ pluginInstalled: false, compactionCount: 0,
    handoffRecommended: false, proposals: [] }), parseConversationMetrics: () => ({ hasData: false }), now: nowMs + 1000 });
  equal(overview.activeCascade?.opusGate?.proposal, null);
  expectFields(overview.studioPrefs, { opusGateModel: 'split', opusGateMode: 'on' });
});

test('Remote PWA handles concrete carbon, retired proposal banner, mobile triggerReview, and suppresses Codex alt on codex_authored', async () => {
  for (const [input, expected] of [['carbon', 'carbon'], ['codex', 'codex'], ['opus', 'opus']]) equal(resolveConcreteReviewModel(input), expected);
  equal(resolveConcreteReviewModel('split', { kind: 'risk', reviewerModel: 'carbon', authorOverride: 'codex_authored' }), 'carbon');
  equal(resolveConcreteReviewModel('split', { kind: 'risk', reviewerModel: 'opus', authorOverride: 'codex_authored' }), 'carbon');
  equal(resolveConcreteReviewModel('split', { kind: 'risk', codexEscalationRequired: true, authorOverride: 'codex_authored' }), 'opus');
  equal(resolveConcreteReviewModel('split', { kind: 'plan', codexAuthored: true }), 'opus'); equal(resolveConcreteReviewModel('split', { kind: 'risk' }), 'codex');
  const carbonProp = { id: 'prop-w3-carbon-1', kind: 'risk', reviewerModel: 'carbon', effectiveModel: 'carbon', authorOverride: 'codex_authored', codexAuthoredFiles: [
    'core/daemon/auth.mjs'], reason: 'High-risk file changes (core/daemon/auth.mjs; Codex-authored -> Carbon)', ts: 1700000000000 };
  for (const modeArg of ['split', 'carbon']) {
    const prompt = buildOpusReviewPrompt(carbonProp, modeArg);
    for (const pattern of [/review-carbon/, /gemini-4-carbon-high/]) match(prompt, pattern);
    for (const pattern of [/claude-opus-5-5-high/, /codex_review/]) doesNotMatch(prompt, pattern);
  }
  const prefs = { opusGateMode: 'on', opusGateModel: 'split', opusGateMinQuota5hPct: 20, opusGateMinQuotaWeeklyPct: 15 };
  equal(isReviewPoolBlocked('carbon', { claude: { fiveHourRemainingPct: 0, weeklyRemainingPct: 0 }, gemini: { fiveHourRemainingPct: 80, weeklyRemainingPct: 80 } }, carbonProp,
    prefs), false);
  equal(isReviewPoolBlocked('carbon', { claude: { fiveHourRemainingPct: 95, weeklyRemainingPct: 95 }, gemini: { fiveHourRemainingPct: 10, weeklyRemainingPct: 80 } }, carbonProp,
    prefs), false);
  equal(isReviewPoolBlocked('carbon', null, { ...carbonProp, gemini5hPct: 12, geminiWeeklyPct: 70 }, prefs), false);
  equal(isReviewPoolBlocked('carbon', null, { ...carbonProp, quotaPool: 'claude', quotaBlocked: true }, prefs), false);
  const dom = new JSDOM('<!doctype html><html><body><div id="opus"><span>stale</span></div></body></html>', { url: 'https://remote.example.test/' });
  const [prevWin, prevDoc] = [globalThis.window, globalThis.document]; globalThis.window = dom.window; globalThis.document = dom.window.document;
  try {
    const host = dom.window.document.getElementById('opus');
    renderOpusGateBanner(host, { opusGate: { enabled: true, proposal: carbonProp }, canWrite: true, online: true, studioPrefs: prefs });
    equal(host.classList.contains('rc-hidden'), true); equal(host.childNodes.length, 0);
    const escCid = '11111111-2222-4333-8444-555555555555';
    const escQuota = { claude5hPct: 80, claudeWeeklyPct: 80, gemini5hPct: 10, geminiWeeklyPct: 80 };
    const escPolicy = evaluateQuotaPolicy(prefs, escQuota, { kind: 'risk', codexAuthored: true, codexAuthoredFiles: ['core/daemon/auth.mjs'], overrideModel: 'opus' });
    expectFields(escPolicy, { reviewerModel: 'opus', authorOverride: undefined, codexAuthored: true, codexAuthoredFiles: ['core/daemon/auth.mjs'] });
    const escProp = { ...escPolicy, ...escQuota, kind: 'risk', reason: 'Codex loop -> Opus', ts: Date.now(), codexEscalationRequired: true, recommendBoost: true };
    equal(resolveProposalReviewerModel('split', escProp, '', true), 'opus'); equal(resolveAlternateReviewerModel('opus', escProp), null);
    const escVm = resolveAutonomyPillViewModel({ cid: escCid, isZh: true, prefs, review: { proposal: escProp, boostAvailable: true },
      quotaState: { claude: { fiveHourRemainingPct: 80, weeklyRemainingPct: 80 }, gemini: { fiveHourRemainingPct: 10, weeklyRemainingPct: 80 },
      codex: { fiveHourRemainingPct: 95, weeklyRemainingPct: 95 } } });
    expectFields(escVm, { state: 'boost', reviewerModel: 'opus', alternateReviewerModel: null });
    const sent = [], dismissed = [];
    const state = { selectedId: '11111111-2222-4333-8444-555555555555', globalPreset: 2, turboWriteConfirmed: false, opusDismissBusy: false, actionError: '', actionNotice: '' };
    const actions = createOpusGateActions({ state, getWsClient: () => ({ sendMessage: async (cid, text, opts) => sent.push({ cid, text, opts }),
      dismissOpusProposal: async (cid, id, opts) => dismissed.push({ cid, id, opts }) }), canSteer: () => true, requiresTurboAck: () => false,
      createIdempotencyKey: () => 'w3-carbon-idem-1', buildPrompt: buildOpusReviewPrompt, setActionNotice: (msg) => { state.actionNotice = msg;
    }, syncComposerControls: () => {}, refreshStudioOverview: () => {}, refreshAllData: () => {} });
    await actions.triggerReview(carbonProp, 'carbon'); equal(sent.length, 1); match(sent[0].text, /review-carbon/); match(sent[0].text, /gemini-4-carbon-high/);
    equal(state.actionNotice, '已发起 Carbon High 审查'); equal(dismissed.length, 1);
  } finally { dom.window.close(); globalThis.window = prevWin; globalThis.document = prevDoc; }
});

test('Desktop opus-gate-pill & autonomy/viewmodel handle concrete carbon, Gemini pool, and suppress Codex alt on codex_authored', () => {
  const cid = '22222222-3333-4444-8555-666666666666';
  const splitPrefs = { autonomyProfile: 'guarded', opusGateMode: 'on', opusGateModel: 'split', opusGateMinQuota5hPct: 20, opusGateMinQuotaWeeklyPct: 15 };
  const codexAuthoredProp = { id: 'prop-desk-carbon-1', kind: 'risk', reviewerModel: 'carbon', effectiveModel: 'carbon', authorOverride: 'codex_authored', codexAuthoredFiles: [
    'core/daemon/auth.mjs'], reason: 'High-risk file changes (core/daemon/auth.mjs)', ts: 1700000001000 };
  expectFields(DESKTOP_REVIEWER_META.carbon, { workerName: 'review-carbon', modelId: 'gemini-4-carbon-high', pool: 'gemini' });
  equal(desktopNormalizeConcreteReviewerModel('carbon'), 'carbon'); equal(resolveProposalReviewerModel('split', codexAuthoredProp), 'carbon');
  equal(resolveProposalReviewerModel('split', { ...codexAuthoredProp, reviewerModel: 'opus' }, '', true), 'carbon');
  equal(resolveProposalReviewerModel('split', { ...codexAuthoredProp, codexEscalationRequired: true }, '', true), 'opus');
  equal(resolveProposalReviewerModel('split', { kind: 'plan', codexAuthored: true }), 'opus');
  equal(resolveProposalReviewerModel('split', { kind: 'risk', codexAuthored: true, changedRelPaths: ['studio/styles/theme.css'] }), 'opus');
  equal(resolveProposalReviewerModel('split', { kind: 'risk' }), 'codex'); equal(resolveAlternateReviewerModel('carbon', codexAuthoredProp), 'opus');
  equal(resolveAlternateReviewerModel('opus', codexAuthoredProp), null); equal(resolveAlternateReviewerModel('opus', { kind: 'risk', codexAuthored: true }), null);
  equal(resolveAlternateReviewerModel('opus', { kind: 'risk' }), 'codex');
  const healthyGeminiLowClaude = { claude: { fiveHourRemainingPct: 5, weeklyRemainingPct: 5 }, gemini: { fiveHourRemainingPct: 75, weeklyRemainingPct: 70 }, codex: {
    fiveHourRemainingPct: 0, weeklyRemainingPct: 0 } };
  const lowGeminiHealthyClaude = { claude: { fiveHourRemainingPct: 95, weeklyRemainingPct: 95 }, gemini: { fiveHourRemainingPct: 10, weeklyRemainingPct: 80 }, codex: {
    fiveHourRemainingPct: 95, weeklyRemainingPct: 95 } };
  const poolOk = computeReviewerPoolState('carbon', healthyGeminiLowClaude, codexAuthoredProp, splitPrefs, false); expectFields(poolOk.spec, { key: 'carbon', pool: 'gemini' });
  expectFields(poolOk, { quotaBlocked: false, fiveHourPct: 75, weeklyPct: 70 }); match(poolOk.quotaText, /Gemini 5h 75%.*70%/);
  const lowPool = computeReviewerPoolState('carbon', lowGeminiHealthyClaude, codexAuthoredProp, splitPrefs, false); equal(lowPool.spec.pool, 'gemini');
  expectFields(lowPool, { quotaBlocked: false, fiveHourPct: 10 });
  equal(computeReviewerPoolState('carbon', null, { ...codexAuthoredProp, quotaPool: 'claude', quotaBlocked: true }, splitPrefs, false).quotaBlocked, false);
  equal(computeReviewerPoolState('carbon', null, { ...codexAuthoredProp, gemini5hPct: 12, geminiWeeklyPct: 70 }, splitPrefs, false).quotaBlocked, false);
  const vmPlainProp = resolveAutonomyPillViewModel({ cid, isZh: false, prefs: splitPrefs, review: { configuredModel: 'split', defaultModel: 'opus', quotaState: healthyGeminiLowClaude,
    proposal: codexAuthoredProp } });
  expectFields(vmPlainProp, { state: 'idle', visible: false });
  const vmBoostCarbon = resolveAutonomyPillViewModel({ cid, isZh: false, prefs: splitPrefs, review: { configuredModel: 'split', defaultModel: 'opus', boostAvailable: true,
    quotaState: lowGeminiHealthyClaude, proposal: { ...codexAuthoredProp, recommendBoost: true } } });
  expectFields(vmBoostCarbon, { state: 'boost', tone: 'warn', reviewerModel: 'carbon', reviewerLabel: 'Carbon', alternateReviewerModel: 'opus' });
  const vmDeadlockOpus = resolveAutonomyPillViewModel({ cid, isZh: false, prefs: splitPrefs, review: { configuredModel: 'split', defaultModel: 'opus', boostAvailable: true,
    quotaState: lowGeminiHealthyClaude, proposal: { ...codexAuthoredProp, codexEscalationRequired: true, recommendBoost: true } } });
  expectFields(vmDeadlockOpus, { state: 'boost', reviewerModel: 'opus', alternateReviewerModel: null });
  const vmReviewingCarbon = resolveAutonomyPillViewModel({ cid, isZh: false, prefs: splitPrefs, review: { configuredModel: 'split', defaultModel: 'opus', activeReview: {
    id: 'sub-carbon-1', model: 'carbon', label: 'review-carbon', linkedOpen: false } } });
  expectFields(vmReviewingCarbon, { state: 'reviewing', reviewerModel: 'carbon', reviewerLabel: 'Carbon', tightLabel: 'Carbon' });
});

test('detectCodexAuthoredOverlap matches exact/dir-prefix paths, enforces TTL/worktree/kind/win32, and skips failed 0-change runs', () => {
  const tmp = makeTempDir();
  try {
    const stateDir = join(tmp, 'state'), wtA = join(tmp, 'wt-a'), wtB = join(tmp, 'wt-b'); ensureDir(stateDir); ensureDir(wtA); ensureDir(wtB);
    const now = Date.parse('2026-12-13T12:00:00.000Z');
    const entries = [{ ts: '2026-12-13T11:55:00.000Z', kind: 'review', job_id: 'rev-1', ok: true, cwd: wtA, owned_files: ['core/daemon/'], changed_files: [
      'core/daemon/worker.mjs'] }, { ts: '2026-12-13T05:00:00.000Z', kind: 'exec', job_id: 'exec-stale', ok: true, cwd: wtA, owned_files: ['core/daemon/stale.mjs'], changed_files: [
      'core/daemon/stale.mjs'] }, { ts: '2026-12-13T11:50:00.000Z', kind: 'exec', job_id: 'exec-fail0', ok: false, cwd: wtA, changed_files_count: 0, owned_files: [
      'core/daemon/untouched.mjs'], changed_files: [] }, { ts: '2026-12-13T11:52:00.000Z', kind: 'exec', job_id: 'exec-wtb', ok: true, cwd: wtB, changed_files_count: 1,
      owned_files: ['core/daemon/other.mjs'], changed_files: ['core/daemon/other.mjs'] }, { ts: '2026-12-13T11:56:00.000Z', kind: 'exec', job_id: 'exec-ok', ok: true, cwd: wtA,
      changed_files_count: 1, owned_files: ['core/daemon/'], changed_files: ['core/daemon/worker.mjs'] }, { ts: '2026-12-13T11:58:00.000Z', kind: 'resume', job_id: 'res-partial',
      ok: false, cwd: wtA, changed_files_count: 1, owned_files: ['studio/partial.mjs'], changed_files: ['studio/partial.mjs'] }];
    fs.writeFileSync(join(stateDir, 'codex-telemetry.jsonl'), `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`);
    const hitDir = detectCodexAuthoredOverlap({ stateDir, gitRoot: wtA, changedRelPaths: ['core/daemon/new-helper.mjs'], now });
    expectFields(hitDir, { matched: true, matchedFiles: ['core/daemon/new-helper.mjs'], jobIds: ['exec-ok'] });
    const noPrefixLeak = detectCodexAuthoredOverlap({ stateDir, gitRoot: wtA, changedRelPaths: ['core/daemon-extra.mjs'], now });
    equal(noPrefixLeak.matched, false);
    equal(detectCodexAuthoredOverlap({ stateDir, gitRoot: wtA, changedRelPaths: ['core/daemon/stale.mjs'], now }).matched, true);
    equal(detectCodexAuthoredOverlap({ stateDir, gitRoot: wtA, changedRelPaths: ['unrelated/file.mjs'], now }).matched, false);
    equal(detectCodexAuthoredOverlap({ stateDir, gitRoot: wtA, changedRelPaths: ['studio/partial.mjs'], now }).matched, true);
    const stateDir2 = join(tmp, 'state2'); ensureDir(stateDir2);
    fs.writeFileSync(join(stateDir2, 'codex-telemetry.jsonl'), `${[{ ts: '2026-12-13T05:00:00.000Z', kind: 'exec', job_id: 'stale', ok: true, cwd: wtA, owned_files: ['a.mjs'],
      changed_files: ['a.mjs'] }, { ts: '2026-12-13T11:50:00.000Z', kind: 'exec', job_id: 'fail0', ok: false, cwd: wtA, changed_files_count: 0, owned_files: ['b.mjs'],
      changed_files: [] }, { ts: '2026-12-13T11:55:00.000Z', kind: 'exec', job_id: 'win', ok: true, cwd: 'C:\\Repo\\Wt', changed_files_count: 1, owned_files: ['Desktop\\Core\\'],
      changed_files: ['Desktop\\Core\\Auth.mjs'] }].map((e) => JSON.stringify(e)).join('\n')}\n`);
    equal(detectCodexAuthoredOverlap({ stateDir: stateDir2, gitRoot: wtA, changedRelPaths: ['a.mjs', 'b.mjs'], now }).matched, false);
    const winHit = detectCodexAuthoredOverlap({ stateDir: stateDir2, gitRoot: 'c:\\repo\\wt\\', changedRelPaths: ['desktop/core/auth.mjs'], now, platform: 'win32' });
    expectFields(winHit, { matched: true, jobIds: ['win'] });
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('resolveCheckpointReviewer & evaluateQuotaPolicy enforce Author != Reviewer only in split mode without breaking No-Auto-Substitution', () => {
  equal(resolveCheckpointReviewer('split', 'risk', { codexAuthored: false }), 'codex'); equal(resolveCheckpointReviewer('split', 'risk', { codexAuthored: true }), 'carbon');
  equal(resolveCheckpointReviewer('split', 'diff', { codexAuthored: true }), 'carbon'); equal(resolveCheckpointReviewer('split', 'debug', { codexAuthored: true }), 'carbon');
  equal(resolveCheckpointReviewer('split', 'review', { auditSubtype: 'code_audit', codexAuthored: true }), 'carbon');
  equal(daemonResolveCheckpointReviewer('split', 'risk', { codexAuthored: true }), 'carbon'); equal(resolveCheckpointReviewer('codex', 'risk', { codexAuthored: true }), 'codex');
  equal(daemonResolveCheckpointReviewer('codex', 'risk', { codexAuthored: true }), 'codex');
  const prefs = { opusGateModel: 'split', opusGateMinQuota5hPct: 20, opusGateMinQuotaWeeklyPct: 15 };
  const healthyQuota = { claude5hPct: 80, claudeWeeklyPct: 80, gemini5hPct: 80, geminiWeeklyPct: 80, codexFiveHourPct: 90, codexWeeklyPct: 90 };
  const forced = evaluateQuotaPolicy(prefs, healthyQuota, { kind: 'risk', changedRelPaths: ['core/daemon/worker.mjs'], codexAuthored: true, codexAuthoredFiles: [
    'core/daemon/worker.mjs'] });
  expectFields(forced, { reviewerModel: 'carbon', workerName: 'review-carbon', dispatchTool: 'swarm', authorOverride: 'codex_authored', codexAuthoredFiles: [
    'core/daemon/worker.mjs'] });
  const lowGeminiQuota = { claude5hPct: 80, claudeWeeklyPct: 80, gemini5hPct: 10, geminiWeeklyPct: 80, codexFiveHourPct: 90, codexWeeklyPct: 90 };
  const lowGemini = evaluateQuotaPolicy(prefs, lowGeminiQuota, { kind: 'risk', changedRelPaths: ['core/daemon/worker.mjs'], codexAuthored: true, codexAuthoredFiles: [
    'core/daemon/worker.mjs'] });
  expectFields(lowGemini, { reviewerModel: 'carbon', healthy: true, quotaBlocked: false, useFallback: false, authorOverride: 'codex_authored' });
});

test('End-to-end: runCodexExec -> codex-telemetry.jsonl -> preflight & PostToolUse/Stop hooks force review-carbon in split mode', async (t) => {
  const tmp = makeTempDir();
  try {
    const { wtDir } = reviewRepo(t, true);
    const homeDir = join(tmp, 'home'), codexHome = join(homeDir, '.codex'), stateDir = join(tmp, 'state');
    const pluginDataDir = join(tmp, 'plugin-data'), proposalsDir = join(stateDir, 'opus-gate-proposals'); ensureDir(codexHome); ensureDir(stateDir); ensureDir(pluginDataDir);
    fs.writeFileSync(join(codexHome, 'config.toml'), 'model = "gpt-6.3-astra"\n'); writeJson(join(codexHome, 'auth.json'), { auth_mode: 'chatgpt', tokens: { access_token: 'tok' } });
    writeJson(join(stateDir, 'studio-prefs.json'), { codexPluginEnabled: true, codexExecEnabled: true, opusGateMode: 'auto', opusGateModel: 'split', opusGateCheckpoints: {
      plan: true, risk: true, stop: true } });
    writeJson(join(stateDir, 'quota-state.json'), { claude: { fiveHourRemainingPct: 80, weeklyRemainingPct: 80 }, gemini: { fiveHourRemainingPct: 85, weeklyRemainingPct: 85 },
      codex: { fiveHourRemainingPct: 90, weeklyRemainingPct: 90 } });
    const nowMs = Date.now();
    const execRes = await runCodexExec({ cwd: wtDir, prompt: 'Update auth.mjs', owned_files: ['core/daemon/auth.mjs'], homeDir, codexHome, stateDir, env: {}, now: () => nowMs,
      execFileSyncFn: (cmd, args) => (cmd === 'codex' ? 'codex-cli 0.177.3\n' : execFileSync(cmd, args, { encoding: 'utf8' })), spawnFn: (_bin, args) => {
      const c = makeFakeChild(79102);
      setImmediate(() => {
        fs.writeFileSync(join(wtDir, 'core', 'daemon', 'auth.mjs'), 'export const v = 2;\nexport const lock = true;\n' + '// change\n'.repeat(16)); startThread(c, 'thr-author-1');
        writeJson(outputFile(args), { status: 'DONE', summary: 'Updated auth.mjs', files_modified: ['core/daemon/auth.mjs'], commands_run: [], verification: 'ok',
          checks: [{ id: 'AC1', status: 'PASS', evidence: 'fixture assertion passed' }], risks_or_notes: [] });
        c.emit('close', 0, null);
      });
      return c;
    } });
    equal(execRes.ok, true);
    const telLines = fs.readFileSync(join(stateDir, 'codex-telemetry.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    equal(telLines.length, 1); deepEqual(telLines[0].owned_files, ['core/daemon/auth.mjs']); deepEqual(telLines[0].changed_files, ['core/daemon/auth.mjs']);
    const preAuthored = evaluatePreflight({ kind: 'diff', cwd: wtDir, files: 'core/daemon/auth.mjs', model: 'Gemini 4 Neon (XHigh)', cid: 'cid-pre-1' }, { stateDir, pluginDataDir,
      proposalsDir, now: nowMs + 1000 }, () => false);
    expectFields(preAuthored, { action: 'run_swarm', reviewerModel: 'carbon', workerName: 'review-carbon', dispatchTool: 'swarm', authorOverride: 'codex_authored',
      codexAuthoredFiles: ['core/daemon/auth.mjs'] });
    const preOther = evaluatePreflight({ kind: 'diff', cwd: wtDir, files: 'core/daemon/other.mjs', model: 'Gemini 4 Neon (XHigh)', cid: 'cid-pre-2' }, { stateDir, pluginDataDir,
      proposalsDir, now: nowMs + 1000 }, () => false);
    expectFields(preOther, { action: 'run_swarm', reviewerModel: 'codex', dispatchTool: 'codex_review', authorOverride: undefined });
    const cid = 'cid-codex-only-edits';
    const postPayload = { hookEventName: 'PostToolUse', conversationId: cid, cwd: wtDir, modelName: 'Gemini 4 Neon (XHigh)', toolCall: { name: 'mcp_maga-codex_maga-codex_codex_exec',
      args: { cwd: wtDir, owned_files: ['core/daemon/auth.mjs'] } }, toolResult: { output: JSON.stringify(execRes) } };
    const extracted = extractCodexExecTouchedAbsFiles(postPayload); deepEqual(extracted, [join(wtDir, 'core', 'daemon', 'auth.mjs')]);
    const hookOpts = { stateDir, pluginDataDir, proposalsDir, now: nowMs + 2000 }; evaluateHookEvent(postPayload, hookOpts);
    const stopRes = evaluateHookEvent({ hookEventName: 'Stop', conversationId: cid, cwd: wtDir, modelName: 'Gemini 4 Neon (XHigh)', terminationReason: 'NO_TOOL_CALL',
      continuationActive: false }, hookOpts);
    ok(stopRes && stopRes.decision === 'continue');
    for (const pattern of [/review-carbon/, /Codex-authored -> Carbon/]) match(stopRes.reason, pattern);
    doesNotMatch(stopRes.reason, /codex_review/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('Codex convergence cap: 2 consecutive REVISE or resume budget exhausted escalates to review-opus, APPROVE resets', (t) => {
  const tmp = makeTempDir('agy-codex-escalate-');
  try {
    const { mainDir, wtDir } = reviewRepo(t, true);
    const stateDir = join(tmp, 'state'), pluginDataDir = join(tmp, 'plugin-data');
    const proposalsDir = join(stateDir, 'opus-gate-proposals'); ensureDir(stateDir); ensureDir(pluginDataDir);
    writeJson(join(stateDir, 'studio-prefs.json'), { codexPluginEnabled: true, opusGateMode: 'auto', opusGateModel: 'split', opusGateMaxAutoPerSession: 3, opusGateCheckpoints: {
      plan: true, risk: true, stop: true } });
    writeJson(join(stateDir, 'quota-state.json'), { claude: { fiveHourRemainingPct: 80, weeklyRemainingPct: 80 }, gemini: { fiveHourRemainingPct: 85, weeklyRemainingPct: 85 },
      codex: { fiveHourRemainingPct: 90, weeklyRemainingPct: 90 } });
    const authAbs = join(wtDir, 'core', 'daemon', 'auth.mjs'); fs.writeFileSync(authAbs, 'export const v = 2;\nexport const guard = true;\n' + '// change\n'.repeat(16));
    const nowMs = Date.now(), hookOpts = { stateDir, pluginDataDir, proposalsDir, now: nowMs }, cidLoop = 'cid-codex-revise-loop';
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cidLoop, cwd: wtDir, modelName: 'Gemini 4 Neon (XHigh)', toolCall: { name: 'edit_file', args: {
      Path: authAbs } } }, hookOpts);
    const stopInitial = evaluateHookEvent({ hookEventName: 'Stop', conversationId: cidLoop, cwd: wtDir, modelName: 'Gemini 4 Neon (XHigh)', terminationReason: 'NO_TOOL_CALL',
      continuationActive: false }, hookOpts);
    equal(stopInitial.decision, 'continue');
    for (const pattern of [/codex_review/, /ephemeral: false/, /codex_resume_budget_exceeded/]) match(stopInitial.reason, pattern);
    const revisePayload1 = { hookEventName: 'PostToolUse', conversationId: cidLoop, cwd: wtDir, modelName: 'Gemini 4 Neon (XHigh)', toolCall: {
      name: 'mcp_maga-codex_maga-codex_codex_review', args: { cwd: wtDir, mode: 'code_review' } }, toolResult: { output: JSON.stringify({ verdict: 'REVISE', blocking_count: 1,
      findings: [{ severity: 'P1', title: 'State race' }] }) } };
    const postRev1 = evaluateHookEvent(revisePayload1, hookOpts); deepEqual(postRev1, {});
    const saved1 = readJson(join(pluginDataDir, `${cidLoop}.json`));
    expectFields(saved1, { lastReviewOutcome: 'needs_revision', consecutiveCodexRevises: 1, codexEscalationRequired: false });
    const revisePayload2 = { ...revisePayload1, toolResult: { output: JSON.stringify({ verdict: 'REVISE', blocking_count: 1, findings: [{ severity: 'P1',
      title: 'Same cluster' }] }) } };
    const postRev2 = evaluateHookEvent(revisePayload2, hookOpts); match(postRev2?.systemMessage || '', /\[MAGA Review Gate · Escalate\]/);
    match(postRev2?.systemMessage || '', /review-opus/);
    const saved2 = readJson(join(pluginDataDir, `${cidLoop}.json`));
    expectFields(saved2, { lastReviewOutcome: 'escalate_opus', consecutiveCodexRevises: 2, codexEscalationRequired: true });
    deepEqual(evaluateHookEvent({ hookEventName: 'Stop', conversationId: cidLoop, cwd: wtDir, terminationReason: 'NO_TOOL_CALL' }, hookOpts), {});
    fs.appendFileSync(authAbs, '// revised\n');
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cidLoop, cwd: wtDir,
      toolCall: { name: 'edit_file', args: { Path: authAbs } } }, hookOpts);
    const stopEscalated = evaluateHookEvent({ hookEventName: 'Stop', conversationId: cidLoop, cwd: wtDir, modelName: 'Gemini 4 Neon (XHigh)', terminationReason: 'NO_TOOL_CALL',
      continuationActive: false }, hookOpts);
    equal(stopEscalated.decision, 'continue');
    for (const pattern of [/review-opus/, /Codex loop -> Opus/]) match(stopEscalated.reason, pattern);
    doesNotMatch(stopEscalated.reason, /codex_review/);
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cidLoop, cwd: wtDir, modelName: 'Gemini 4 Neon (XHigh)', toolCall: {
      name: 'mcp_maga-codex_maga-codex_codex_review', args: { cwd: wtDir, mode: 'code_review' } }, toolResult: { output: JSON.stringify({ verdict: 'APPROVE', blocking_count: 0,
      findings: [] }) } }, hookOpts);
    const savedApproved = readJson(join(pluginDataDir, `${cidLoop}.json`));
    expectFields(savedApproved, { lastReviewOutcome: 'approved', consecutiveCodexRevises: 0, lastCodexReviseRoot: '', codexEscalationRequired: false });
    const budgetConv = { consecutiveCodexRevises: 0, lastCodexReviseRoot: '', codexEscalationRequired: false };
    const budgetPayload = { toolResult: { output: JSON.stringify({ ok: false, error: 'codex_resume_budget_exceeded', code: 'codex_resume_budget_exceeded',
      escalate: 'review-opus' }) } };
    const budgetRes = evaluateCodexCompletion({ payload: budgetPayload, gitRoot: wtDir, conv: budgetConv, now: nowMs });
    expectFields(budgetRes, { outcome: 'escalate_opus', escalate: 'review-opus', approved: false, source: 'payload' });
    expectFields(budgetConv, { lastReviewerModel: 'codex', lastReviewOutcome: 'escalate_opus', codexEscalationRequired: true });
    const cidBudget = 'cid-codex-budget-exceeded';
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cidBudget, cwd: wtDir, modelName: 'Gemini 4 Neon (XHigh)', toolCall: { name: 'edit_file', args: {
      Path: authAbs } } }, hookOpts);
    const postBudget = evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cidBudget, cwd: wtDir, modelName: 'Gemini 4 Neon (XHigh)', toolCall: {
      name: 'mcp_maga-codex_maga-codex_codex_review', args: { cwd: wtDir } }, ...budgetPayload }, hookOpts);
    match(postBudget?.systemMessage || '', /\[MAGA Review Gate · Escalate\]/);
    const stopBudget = evaluateHookEvent({ hookEventName: 'Stop', conversationId: cidBudget, cwd: wtDir, modelName: 'Gemini 4 Neon (XHigh)', terminationReason: 'NO_TOOL_CALL',
      continuationActive: false }, hookOpts);
    equal(stopBudget.decision, 'continue');
    for (const pattern of [/review-opus/, /Codex loop -> Opus/]) match(stopBudget.reason, pattern);
    const unitConv = { consecutiveCodexRevises: 0, lastCodexReviseRoot: '', codexEscalationRequired: false };
    const r1 = evaluateCodexCompletion({ payload: { toolResult: { output: JSON.stringify({ verdict: 'REVISE', blocking_count: 1 }) } }, gitRoot: wtDir, conv: unitConv, now: nowMs });
    equal(r1.outcome, 'needs_revision'); equal(unitConv.consecutiveCodexRevises, 1);
    const rDiffRoot = evaluateCodexCompletion({ payload: { toolResult: { output: JSON.stringify({ verdict: 'REVISE', blocking_count: 1 }) } }, gitRoot: mainDir, conv: unitConv,
      now: nowMs });
    equal(rDiffRoot.outcome, 'needs_revision'); equal(unitConv.consecutiveCodexRevises, 1);
    const r2SameRoot = evaluateCodexCompletion({ payload: { toolResult: { output: JSON.stringify({ verdict: 'REVISE', blocking_count: 1 }) } }, gitRoot: mainDir, conv: unitConv,
      now: nowMs });
    expectFields(r2SameRoot, { outcome: 'escalate_opus', escalate: 'review-opus', consecutiveRevises: 2 }); equal(unitConv.codexEscalationRequired, true);
    const rApprove = evaluateCodexCompletion({ payload: { toolResult: { output: JSON.stringify({ verdict: 'APPROVE', blocking_count: 0 }) } }, gitRoot: mainDir, conv: unitConv,
      now: nowMs });
    equal(rApprove.approved, true); expectFields(unitConv, { consecutiveCodexRevises: 0, codexEscalationRequired: false });
    const rcptStateDir = join(tmp, 'rcpt-state'); ensureDir(rcptStateDir);
    const rcptPath = join(rcptStateDir, 'codex-review-receipts.jsonl');
    const rcptConv = { consecutiveCodexRevises: 0, lastCodexReviseRoot: '', codexEscalationRequired: false, consumedCodexReceiptIds: [] };
    const appendRcpt = (rec) => fs.appendFileSync(rcptPath, `${JSON.stringify({ ts: nowMs, canonical_cwd: wtDir, mode: 'code_review', ...rec })}\n`, 'utf8');
    appendRcpt({ job_id: 'rcpt-rev-1', verdict: 'REVISE', blocking_count: 1 });
    const rr1 = evaluateCodexCompletion({ stateDir: rcptStateDir, gitRoot: wtDir, conv: rcptConv, now: nowMs + 10 });
    expectFields(rr1, { outcome: 'needs_revision', source: 'receipt' }); equal(rcptConv.consecutiveCodexRevises, 1);
    appendRcpt({ job_id: 'rcpt-rev-2', verdict: 'REVISE', blocking_count: 1 });
    const rr2 = evaluateCodexCompletion({ stateDir: rcptStateDir, gitRoot: wtDir, conv: rcptConv, now: nowMs + 20 });
    expectFields(rr2, { outcome: 'escalate_opus', escalate: 'review-opus', consecutiveRevises: 2, source: 'receipt' }); equal(rcptConv.codexEscalationRequired, true);
    appendRcpt({ job_id: 'rcpt-app-1', verdict: 'APPROVE', blocking_count: 0 });
    const rr3 = evaluateCodexCompletion({ stateDir: rcptStateDir, gitRoot: wtDir, conv: rcptConv, now: nowMs + 30 }); expectFields(rr3, { approved: true, source: 'receipt' });
    expectFields(rcptConv, { consecutiveCodexRevises: 0, lastCodexReviseRoot: '', codexEscalationRequired: false });
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('Prefs & Quota Snapshot (codexExecEnabled, codexPlanType, updatedAt)', (t) => {
  const env = routingEnv('codex-w1-prefs-'); t.after(env.cleanup);
  const now = Date.parse('2026-12-14T03:00:00.000Z'); equal(quotaProbe.GATE_DEFAULT_PREFS.codexExecEnabled, false);
  equal(quotaProbe.loadPrefs(join(env.stateDir, 'missing.json')).codexExecEnabled, false); writeJson(env.prefsFile, { opusGateMode: 'semi' });
  equal(quotaProbe.loadPrefs(env.prefsFile).codexExecEnabled, false); writeJson(env.prefsFile, { codexExecEnabled: false });
  equal(quotaProbe.loadPrefs(env.prefsFile).codexExecEnabled, false); writeJson(env.prefsFile, { codexExecEnabled: 'true' });
  equal(quotaProbe.loadPrefs(env.prefsFile).codexExecEnabled, false); writeJson(env.prefsFile, { codexExecEnabled: 1 });
  equal(quotaProbe.loadPrefs(env.prefsFile).codexExecEnabled, false); writeJson(env.prefsFile, { codexExecEnabled: true });
  equal(quotaProbe.loadPrefs(env.prefsFile).codexExecEnabled, true);
  const missingSnap = quotaProbe.resolveQuotaSnapshot(join(env.stateDir, 'missing-quota.json')); expectFields(missingSnap, { codexPlanType: null, updatedAt: null });
  writeJson(env.quotaStateFile, { schema: 1, updatedAt: now - 60_000, codexPlanType: 'prolite', codex: { fiveHourRemainingPct: null, weeklyRemainingPct: 97 } });
  const proSnap = quotaProbe.resolveQuotaSnapshot(env.quotaStateFile); equal(proSnap.codexPlanType, 'prolite'); equal(proSnap.updatedAt, now - 60_000);
  expectFields(proSnap, { codexFiveHourPct: null, codexWeeklyPct: 97 });
  writeJson(env.quotaStateFile, { schema: 1, codexPlanType: '', codex: { fiveHourRemainingPct: 50, weeklyRemainingPct: 50 } });
  const emptyMetaSnap = quotaProbe.resolveQuotaSnapshot(env.quotaStateFile); expectFields(emptyMetaSnap, { codexPlanType: null, updatedAt: null });
});

test('Unified Delegation Classifier (isCodexWriteDelegationTool)', () => {
  const positiveCases = [['codex_exec', undefined], ['codex_resume', undefined], ['mcp_maga-codex_maga-codex_codex_exec', {}], ['mcp_maga-codex_maga-codex_codex_resume', {}], [
    'call_mcp_tool', { ToolName: 'codex_exec' }], ['call_mcp_tool', { tool_name: 'codex_resume' }]];
  for (const [name, args] of positiveCases) { equal(isCodexWriteDelegationTool(name, args), true, `expected true for (${name}, ${JSON.stringify(args)})`); }
  const negativeCases = [['codex_status', undefined], ['codex_quota', undefined], ['codex_review', undefined], ['codex_cancel', undefined], ['edit_file', { Path: '/repo/a.mjs' }], [
    'call_mcp_tool', { ToolName: 'codex_review' }], ['call_mcp_tool', { ToolName: 'codex_status' }], ['call_mcp_tool', {}]];
  for (const [name, args] of negativeCases) { equal(isCodexWriteDelegationTool(name, args), false, `expected false for (${name}, ${JSON.stringify(args)})`); }
});

test('Plan license authorizes Codex by opt-in independently of plan tier or quota', (t) => {
  const env = routingEnv('codex-w1-hints-'); t.after(env.cleanup);
  const now = Date.parse('2026-12-14T03:00:00.000Z');
  const rawPlan = '1. Refactor core/parser.mjs and core/validator.mjs\n2. Run npm test across 4 modules\n3. Verify logs across 4 files.';
  function getPlanHint({ prefs, quota, tag }) {
    writeJson(env.prefsFile, { opusGateMode: 'off', fleetDelegationEnabled: true, ...prefs }); writeJson(env.quotaStateFile, quota);
    const hookOpts = { stateDir: env.stateDir, conversationsDir: env.conversationsDir, proposalsDir: env.proposalsDir, pluginDataDir: env.pluginDataDir,
      studioPrefsFile: env.prefsFile, quotaStateFile: env.quotaStateFile, fleetEnabled: true, now };
    const planRes = evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: `cid_plan_${tag}`, modelName: 'gemini-4-neon-xhigh', toolCall: { name: 'exit_plan_mode', args: {
      plan: rawPlan } } }, hookOpts);
    const plan = planRes?.overwrite?.plan || ''; match(plan, /Execution license:/, `[${tag}] baseline Plan-Exit overwrite must fire`);
    return plan;
  }
  const enabled = { codexPluginEnabled: true, codexExecEnabled: true };
  for (const [tag, quota] of Object.entries({
    missing: {}, stale: { updatedAt: now - 3_600_000, codexPlanType: 'pro' },
    empty: { updatedAt: now, codexPlanType: 'plus', codex: { fiveHourRemainingPct: 0, weeklyRemainingPct: 0 } },
  })) {
    const plan = getPlanHint({ tag, prefs: enabled, quota });
    match(plan, /^Authorized delegation: `codex_exec` .*single writer per worktree.*`invoke_subagent`/m);
    doesNotMatch(plan, /Lane:|Execution owner:|Parallel:|Verify:/);
  }
  for (const key of ['codexPluginEnabled', 'codexExecEnabled']) {
    const plan = getPlanHint({ tag: key, prefs: { ...enabled, [key]: false }, quota: {} });
    doesNotMatch(plan, /codex_exec/);
    match(plan, /^Authorized delegation: `invoke_subagent`/m);
  }
});

test('gate-preflight.mjs detects Codex-authored overlap beyond the 10-file display cap without writing a proposal', (t) => {
  const env = routingEnv('codex-w1-preflight12-'); t.after(env.cleanup);
  const { wtDir } = reviewRepo(t);
  const nowMs = Date.parse('2026-12-14T03:00:00.000Z');
  writeJson(env.prefsFile, { codexPluginEnabled: true, codexExecEnabled: true, opusGateMode: 'semi', opusGateModel: 'split', opusGateCheckpoints: { plan: true, risk: true,
    stop: true } });
  writeJson(env.quotaStateFile, { schema: 1, updatedAt: nowMs - 30_000, claude: { fiveHourRemainingPct: 80, weeklyRemainingPct: 80 }, gemini: { fiveHourRemainingPct: 85,
    weeklyRemainingPct: 85 }, codex: { fiveHourRemainingPct: 90, weeklyRemainingPct: 90 } });
  writeJsonl(join(env.stateDir, 'codex-telemetry.jsonl'), [{ ts: new Date(nowMs - 60_000).toISOString(), kind: 'exec', job_id: 'exec-12th-file', ok: true, cwd: wtDir,
    changed_files_count: 1, owned_files: ['core/daemon/auth.mjs'], changed_files: ['core/daemon/auth.mjs'] }]);
  const files = [...Array.from({ length: 11 }, (_, i) => `src/unrelated-${String(i + 1).padStart(2, '0')}.mjs`), 'core/daemon/auth.mjs'];
  equal(files.length, 12); equal(files[11], 'core/daemon/auth.mjs');
  const cid = 'cid_preflight_12files';
  const preRes = evaluatePreflight({ kind: 'diff', cwd: wtDir, files, model: 'Gemini 4 Neon (XHigh)', cid }, { stateDir: env.stateDir, conversationsDir: env.conversationsDir,
    proposalsDir: env.proposalsDir, pluginDataDir: env.pluginDataDir, studioPrefsFile: env.prefsFile, quotaStateFile: env.quotaStateFile, now: nowMs }, () => false);
  expectFields(preRes, { reviewerModel: 'carbon', workerName: 'review-carbon', dispatchTool: 'swarm', authorOverride: 'codex_authored', codexAuthoredFiles: [
    'core/daemon/auth.mjs'] });
  equal(preRes.action, 'run_swarm');
  equal(fs.existsSync(join(env.proposalsDir, cid + '.json')), false);
});

test('codex_exec non-empty owned_files schema/runtime guard', async (t) => {
  const env = routingEnv('codex-w1-scope-'); t.after(env.cleanup);
  const execTool = MCP_TOOLS.find((tool) => tool.name === 'codex_exec'); ok(execTool); equal(execTool.inputSchema?.properties?.owned_files?.minItems, 1);
  const { wtDir } = reviewRepo(t);
  const homeDir = join(env.root, 'home'), codexHome = join(homeDir, '.codex'); ensureDir(codexHome); fs.writeFileSync(join(codexHome, 'config.toml'), 'model = "gpt-6.3-astra"\n');
  writeJson(join(codexHome, 'auth.json'), { auth_mode: 'chatgpt', tokens: { access_token: 'fake-test-token-not-secret' } });
  writeJson(env.prefsFile, { codexPluginEnabled: true, codexExecEnabled: true });
  let spawned = false;
  const execRes = await runCodexExec({ cwd: wtDir, prompt: 'test', owned_files: [], homeDir, codexHome, stateDir: env.stateDir, env: {},
    execFileSyncFn: (cmd, args, opts) => cmd === 'codex' ? 'codex-cli 0.177.3\n' : execFileSync(cmd, args, { encoding: 'utf8', ...(opts || {}) }), spawnFn: () => { spawned = true;
  throw new Error('CLI must not be spawned when owned_files is empty'); } });
  expectFields(execRes, { ok: false, error: 'codex_owned_files_required' }); equal(spawned, false);
});

test('Quota reads account and rate limits over app-server stdio without exposing email', async t => {
  const { root, env } = createIsolatedHome(t);
  const responder = new URL('../helpers/codex-fake.mjs', import.meta.url).href;
  const codexBin = writeFakeCodexBin(root, `
   import { makeAppServerResponder } from '${responder}';
   if (process.argv.slice(2).join(' ') !== 'app-server --stdio') process.exit(2);
   await makeAppServerResponder({
     initialize: {}, 'account/read': { account: { type: 'chatgpt', planType: 'pro', email: 'hidden@example.invalid' } },
     'account/rateLimits/read': { rateLimits: { primary: { usedPercent: 17, windowDurationMins: 300 } } }
   }).serve();
 `);
  const quota = await probeOfficialCodexQuota({ codexBin, env }); expectFields(quota, { available: true, planType: 'pro' }); equal(quota.primary.remainingPct, 83);
  equal(JSON.stringify(quota).includes('hidden@example.invalid'), false);
});
