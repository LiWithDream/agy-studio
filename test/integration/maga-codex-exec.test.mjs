import test from 'node:test';
import assert, { deepEqual, equal, ok, match, notEqual, doesNotMatch } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path, { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { JSDOM } from 'jsdom';
import * as codexExec from '../../studio/plugin/maga-codex/mcp/lib/codex-exec.mjs';
import { buildCodexExecPrompt, isForbiddenExecCommand } from '../../studio/plugin/maga-codex/mcp/lib/codex-exec.mjs';
import { detectCodexAuthoredOverlap } from '../../studio/plugin/maga-opus-gate/hooks/lib/proposal-builder.mjs';
import { evaluateHookEvent, evaluatePreflight } from '../../studio/plugin/maga-opus-gate/hooks/gate-check.mjs';
import { buildOpusHandoffBrief } from '../../core/daemon/services/opus-gate-service.mjs';
import { collectStudioOverview } from '../../core/daemon/remote/studio-bridge.mjs';
import { renderOpusGateBanner } from '../../remote/pwa/src/studio-panel.mjs';
import { resolveAutonomyPillViewModel } from '../../desktop/modules/autonomy/viewmodel.mjs';
import net from 'node:net';
import { cancelJob, closeSharedCodexRuntime, dispatchControlCommandToJobs, runCodexReview, runWarmCodexTurn } from '../../studio/plugin/maga-codex/mcp/lib/codex-runner.mjs';
import { createCodexAppPool } from '../../core/shared/codex-app-client.mjs';
import { acquireWorktreeLease, inspectWorktreeLease } from '../../core/shared/codex-lease.mjs';
import { initCodexMcpJobsBroker, MAX_BROKER_JOBS } from '../../core/daemon/services/codex-mcp-jobs.mjs';
import { handleCodexRpc } from '../../core/daemon/services/codex-service.mjs';
import { initRemoteBridge, shutdownRemoteBridge } from '../../core/daemon/remote-bridge.mjs';
import { createWsRpcRouter } from '../../remote/gateway/ws-router.mjs';
import { makeTempDir as fixtureDir } from '../helpers/tmp.mjs';
import { git as fixtureGit, createLinkedWorktreeRepo as fixtureWorktree } from '../helpers/git.mjs';

const ensureDir = dir => fs.mkdirSync(dir, { recursive: true });
const writeJson = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function expectFields(actual, expected) { for (const [key, value] of Object.entries(expected)) deepEqual(actual[key], value, key); }
const startThread = (child, thread_id) => child.stdout.write(JSON.stringify({ type: 'thread.started', thread_id }) + '\n');
const execWithFakeVersion = (cmd, args) => cmd === 'codex' ? 'codex-cli 0.174.0\n' : execFileSync(cmd, args, { encoding: 'utf8' });
const outputFile = args => args[args.indexOf('-o') + 1];
const codexPaths = ({ homeDir, codexHome, stateDir }) => ({ homeDir, codexHome, stateDir });
const codexOptions = sb => ({ ...codexPaths(sb), env: {} });
const __filename = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(__filename), '..', '..');
const PLUGIN_DIR = join(REPO, 'studio', 'plugin', 'maga-codex');
const realNative = fs.realpathSync.native || fs.realpathSync;
const { PROTECTED_BRANCH_RE, PROTECTED_PATH_PATTERNS, isProtectedPath, isCodexExecEnabled, evaluateWorktreeIsolation, evaluateRepoAccess,
  validateOwnedFiles } = await import('../../studio/plugin/maga-codex/mcp/lib/codex-policy.mjs');
const { ACTIVE_JOBS, DEFAULT_MODEL, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS, MAX_CONCURRENT_JOBS, MODEL_ID_RE, validateModelId, parseJsonlEvents, killProcessTree, recordActivePid,
  removeActivePid, appendTelemetryReceipt } = await import('../../studio/plugin/maga-codex/mcp/lib/codex-runner.mjs');
const { SESSION_ID_RE, DEFAULT_EXEC_SCHEMA_PATH, ACTIVE_EXEC_CWDS, ACTIVE_EXEC_SESSIONS, validateExecPayload, parsePorcelainZ, snapshotWorktreeState, computeWorktreeDelta,
  auditChangedFiles, runCodexExec, runCodexResume } = await import('../../studio/plugin/maga-codex/mcp/lib/codex-exec.mjs');
const { recordCodexSessionBinding, getCodexSessionBinding } = await import('../../studio/plugin/maga-codex/mcp/lib/codex-sessions.mjs');
const { probeOfficialCodexQuota, summarizeCodexTelemetry } = await import('../../studio/plugin/maga-codex/mcp/lib/codex-quota.mjs');
const { MCP_TOOLS, createMcpServer } = await import('../../studio/plugin/maga-codex/mcp/codex-mcp-server.mjs');
function makeTempEnv(prefix = 'maga-codex-p2-') {
  const root = fixtureDir(prefix), homeDir = join(root, 'home'), codexHome = join(homeDir, '.codex'); const stateDir = join(root, 'state'), outsideDir = join(root, 'outside');
  ensureDir(codexHome); ensureDir(stateDir); ensureDir(outsideDir);
  return { root, homeDir, codexHome, stateDir, outsideDir, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}
const gitIdentity = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
const gitIn = (cwd, args) => fixtureGit(cwd, args, { env: gitIdentity });
function execRepo(t, branch = 'feat/exec') {
  const { mainDir: mainRepo, wtDir } = fixtureWorktree(t, { branch, files: { 'src/app.mjs': 'export const v = 1;\n', 'src/other.mjs': 'export const o = 1;\n',
    'AGENTS.md': '# Repo rules\n' } });
  return { mainRepo, wtDir };
}
const warmRepo = t => fixtureWorktree(t, { branch: 'feat/warm-test', files: { 'src/owned.mjs': 'export const a = 1;\n', 'src/unowned.mjs': 'export const b = 1;\n',
  'AGENTS.md': '# Rules\n' } });
function makeFakeChild(pid = 71001) {
  const child = new EventEmitter(); child.pid = pid; child.stdinChunks = []; child.stdin = new PassThrough();
  child.stdin.on('data', (c) => child.stdinChunks.push(c.toString('utf8'))); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  return child;
}

function routingEnv(prefix = 'codex-routing-') {
  const root = fixtureDir(prefix), homeDir = join(root, 'home'), codexHome = join(homeDir, '.codex');
  const stateDir = join(root, 'state'), conversationsDir = join(root, 'conversations');
  const proposalsDir = join(stateDir, 'opus-gate-proposals'), pluginDataDir = join(stateDir, 'opus-gate-data');
  const prefsFile = join(stateDir, 'studio-prefs.json'), quotaStateFile = join(stateDir, 'quota-state.json'); const tmpReal = join(root, 'tmp-real'); ensureDir(codexHome);
  ensureDir(stateDir); ensureDir(conversationsDir); ensureDir(proposalsDir); ensureDir(pluginDataDir); ensureDir(tmpReal);
  return { root, homeDir, codexHome, stateDir, conversationsDir, proposalsDir, pluginDataDir, prefsFile, quotaStateFile, tmpReal, cleanup: () => fs.rmSync(root, { recursive: true,
    force: true }) };
}

function isInsideDir(candidate, parentDir) { const rel = path.relative(parentDir, candidate); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); }
function sha256HexFile(filePath) { return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex'); }
function makeFakeExecRunner({ writeFiles, threadId, pid = 79401 }) {
  return { execFileSyncFn: (cmd, args, opts) => cmd === 'codex' ? 'codex-cli 0.174.0\n' : execFileSync(cmd, args, { encoding: 'utf8', ...(opts || {}) }),
    spawnFn: (_bin, args, spawnOpts) => {
    const outPath = outputFile(args), child = makeFakeChild(pid);
    setImmediate(() => {
      if (threadId) { startThread(child, threadId); }
      const writtenRel = [];
      for (const [relPath, content] of Object.entries(writeFiles)) {
        const absPath = join(spawnOpts.cwd, relPath); ensureDir(path.dirname(absPath)); fs.writeFileSync(absPath, content); writtenRel.push(relPath);
      }
      writeJson(outPath, { status: 'DONE', summary: `Updated ${writtenRel.join(', ')}`, files_modified: writtenRel, commands_run: [], verification: 'ok', checks: [{ id: 'AC1', status: 'PASS', evidence: 'fixture assertion passed' }], risks_or_notes: [] });
      child.stdout.end(); child.emit('close', 0, null);
    });
    return child;
  } };
}
const FROZEN_SNAPSHOT_KEYS = ['instanceId', 'jobId', 'kind', 'mode', 'status', 'engine', 'cwd', 'branch', 'model', 'effort', 'conversationId', 'parentConversationId', 'rootConversationId', 'threadId', 'turnId', 'ephemeral', 'startedAt',
  'updatedAt', 'finishedAt', 'ownedFiles', 'touchedFiles', 'scopeClean', 'liveViolationReason', 'lastCommand', 'commandsCount', 'steerCount', 'lastSteerText', 'usage', 'canSteer',
  'canInterrupt', 'canOpenTui'].sort();
function makeSandbox(prefix = 'cdx-warm-eng-') {
  const root = fixtureDir(prefix), homeDir = join(root, 'home'), codexHome = join(homeDir, '.codex'); const stateDir = join(root, 'st'); ensureDir(codexHome); ensureDir(stateDir);
  writeJson(join(stateDir, 'studio-prefs.json'), { codexPluginEnabled: true, codexExecEnabled: true });
  return { root, homeDir, codexHome, stateDir, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function makeFakeAppServerProcess({ pid = 61001, onRpc, failInitialize = null } = {}) {
  const child = makeFakeChild(pid); child.sent = [];
  child.kill = (sig = 'SIGTERM') => { queueMicrotask(() => { child.emit('exit', 0, sig); child.emit('close', 0, sig); }); return true; };
  child.pushWire = (obj) => { if (!child.stdout.destroyed) child.stdout.write(`${JSON.stringify(obj)}\n`); }; let buf = '';
  child.stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8'); const lines = buf.split('\n'); buf = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line); child.sent.push(msg);
      if (msg.id !== undefined && msg.method === 'initialize') {
        if (failInitialize) { child.pushWire({ jsonrpc: '2.0', id: msg.id, error: failInitialize });
        } else { child.pushWire({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-fake/1.0' } }); }
        continue;
      }
      const handled = msg.method && onRpc?.(msg, child);
      if (msg.method === 'thread/archive' && !handled) child.pushWire({ jsonrpc: '2.0', id: msg.id, result: {} });
    }
  });
  return child;
}
const makeFakeExecChild = (pid = 62001) => makeFakeChild(pid);
async function waitFor(predicate, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { const val = await predicate(); if (val) return val; await new Promise((r) => setTimeout(r, 15)); }
  throw new Error('waitFor timed out');
}
const sessionsMod = await import('../../studio/plugin/maga-codex/mcp/lib/codex-sessions.mjs');
function makeFakeExecSpawn({ threadId, inputTokens = 1000, outputTokens = 200 }) {
  let pidSeq = 81000;
  return (_cmd, args) => {
    const child = makeFakeChild(++pidSeq), outIdx = args.indexOf('-o'), outFile = outIdx !== -1 ? args[outIdx + 1] : null;
    setImmediate(() => {
      if (outFile) {
        writeJson(outFile, { status: 'DONE', summary: 'Applied bounded change', files_modified: [], commands_run: ['node --test'], verification: 'AC1 -> unit test green',
          checks: [{ id: 'AC1', status: 'PASS', evidence: 'fixture assertion passed' }], risks_or_notes: [] });
      }
      startThread(child, threadId);
      child.stdout.write(`${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: inputTokens, cached_input_tokens: 0, output_tokens: outputTokens,
        reasoning_output_tokens: 0 } })}\n`);
      child.stdout.end(); child.stderr.end(); child.emit('close', 0, null);
    });
    return child;
  };
}

function makeTempSandbox(prefix = 'codex-routing-') {
  const root = fixtureDir(prefix), homeDir = join(root, 'home'), codexHome = join(homeDir, '.codex'); const stateDir = join(root, 'state'), pluginDataDir = join(root, 'plugin-data');
  ensureDir(codexHome); ensureDir(stateDir); ensureDir(pluginDataDir); fs.writeFileSync(join(codexHome, 'config.toml'), 'model = "gpt-6.3-astra"\n');
  writeJson(join(codexHome, 'auth.json'), { auth_mode: 'chatgpt', tokens: { access_token: 'synthetic-test-tok' } });
  writeJson(join(stateDir, 'studio-prefs.json'), { codexPluginEnabled: true, codexExecEnabled: true });
  return { root, homeDir, codexHome, stateDir, pluginDataDir, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function listJsonFilesRecursive(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...listJsonFilesRecursive(full)); else if (ent.isFile() && ent.name.endsWith('.json')) out.push(full);
  }
  return out;
}

function makeMockExecFn() {
  return (cmd, args, execOpts) => { if (cmd === 'codex') return 'codex-cli 0.177.3\n'; return execFileSync(cmd, args, { encoding: 'utf8', ...execOpts }); };
}

test('Exec schema, background policy and JSONL redaction', () => {
  const schema = readJson(DEFAULT_EXEC_SCHEMA_PATH);
  expectFields(schema, { additionalProperties: false, required: ['status', 'summary', 'files_modified', 'commands_run', 'verification', 'risks_or_notes', 'checks'] });
  deepEqual(schema.properties.status.enum, ['DONE', 'PARTIAL', 'BLOCKED']); const mcpCfg = readJson(join(PLUGIN_DIR, 'mcp_config.json')), srv = mcpCfg.mcpServers['maga-codex'];
  equal(srv.timeoutSeconds, -1);
  for (const [background, tools] of [['always', ['exec', 'resume', 'review']], ['off', ['quota', 'status', 'cancel']]]) { for (const name of tools) equal(
    srv.tools['codex_' + name].background, background, name); }
  equal(typeof DEFAULT_MODEL, 'string'); ok(DEFAULT_TIMEOUT_MS > 0 && MAX_TIMEOUT_MS >= DEFAULT_TIMEOUT_MS); equal(MAX_CONCURRENT_JOBS, 4); ok(ACTIVE_JOBS instanceof Map);
  ok(MODEL_ID_RE.test('gpt-6.2-sol')); equal(validateModelId('-c bad').ok, false); equal(typeof recordActivePid, 'function'); equal(typeof removeActivePid, 'function');
  equal(typeof appendTelemetryReceipt, 'function');
  const parsed = parseJsonlEvents([JSON.stringify({ type: 'thread.started', thread_id: 'thr_123456' }), JSON.stringify({ type: 'item.completed', item: { type: 'reasoning',
    text: 'HIDDEN_COT_DO_NOT_LEAK' } }), JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'node --test' } }), JSON.stringify({
    type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 50, reasoning_output_tokens: 10 } })]);
  expectFields(parsed, { thread_id: 'thr_123456', commands_run: ['node --test'] }); equal(parsed.usage.input_tokens, 100);
  equal(JSON.stringify(parsed).includes('HIDDEN_COT_DO_NOT_LEAK'), false);
});

test('relay access inherits an allowlisted primary only for its registered linked worktree', (t) => {
  const sb = makeTempEnv('maga-cdx-linked-relay-'); t.after(sb.cleanup); const { mainRepo, wtDir } = execRepo(t);
  const options = { env: {}, stateDir: sb.stateDir, homeDir: sb.homeDir, codexHome: sb.codexHome };
  const prefs = join(sb.stateDir, 'studio-prefs.json'), config = join(sb.codexHome, 'config.toml'); fs.writeFileSync(config, 'openai_base_url = "https://relay.example.test/v1"\n');
  const allow = (...entries) => writeJson(prefs, { codexRelayAllowedRepos: entries }); allow(mainRepo);
  const nested = join(wtDir, 'src'), registered = evaluateRepoAccess(nested, options); equal(registered.allowed, true); equal(registered.gitRoot, wtDir);
  equal(registered.matchedAllowlistEntry, mainRepo); equal(evaluateRepoAccess(sb.outsideDir, options).code, 'relay_repo_not_allowlisted');
  fs.copyFileSync(join(wtDir, '.git'), join(sb.outsideDir, '.git')); equal(evaluateRepoAccess(sb.outsideDir, options).code, 'relay_repo_not_allowlisted');
  const research = join(sb.homeDir, 'Research', 'linked'); fs.mkdirSync(path.dirname(research)); gitIn(mainRepo, ['worktree', 'add', '-b', 'feat/research-fixture', research]);
  equal(evaluateRepoAccess(research, options).code, 'relay_repo_not_allowlisted'); allow(research, nested); equal(evaluateRepoAccess(research, options).allowed, true);
  equal(evaluateRepoAccess(nested, options).matchedAllowlistEntry, realNative(nested)); fs.writeFileSync(config, 'openai_base_url = "https://api.openai.com/v1"\n'); allow();
  equal(evaluateRepoAccess(research, options).code, 'allowed_official_openai');
});

test('codex-policy: opt-in gate, protected branches/paths, real git worktree isolation & owned_files containment', (t) => {
  const sb = makeTempEnv('maga-cdx-pol-');
  try {
    deepEqual(isCodexExecEnabled({ stateDir: sb.stateDir, env: {} }), { enabled: false, source: 'default' }); fs.writeFileSync(join(sb.stateDir, 'studio-prefs.json'), '{bad json');
    deepEqual(isCodexExecEnabled({ stateDir: sb.stateDir, env: {} }), { enabled: false, source: 'default' });
    writeJson(join(sb.stateDir, 'studio-prefs.json'), { codexPluginEnabled: false, codexExecEnabled: true });
    deepEqual(isCodexExecEnabled({ stateDir: sb.stateDir, env: {} }), { enabled: false, source: 'default' });
    deepEqual(isCodexExecEnabled({ stateDir: sb.stateDir, env: { AGY_CODEX_EXEC_ENABLED: '1' } }), { enabled: true, source: 'env' });
    writeJson(join(sb.stateDir, 'studio-prefs.json'), { codexPluginEnabled: true, codexExecEnabled: true });
    deepEqual(isCodexExecEnabled({ stateDir: sb.stateDir, env: {} }), { enabled: true, source: 'prefs' }); ok(PROTECTED_BRANCH_RE.test('main'));
    ok(PROTECTED_BRANCH_RE.test('MASTER')); ok(PROTECTED_BRANCH_RE.test('release/v1.2.3')); equal(PROTECTED_BRANCH_RE.test('feat/main-helper'), false);
    ok(PROTECTED_PATH_PATTERNS.length >= 5);
    for (const p of ['.git/config', '.git', '.githooks/pre-commit', '.agents/locks.json', 'AGENTS.md', 'sub/AGENTS.md', 'GEMINI.md', 'a\\b\\gemini.md']) { equal(isProtectedPath(p),
      true, `Expected protected: ${p}`); }
    for (const okPath of ['.gitignore', 'src/app.mjs', 'MY_AGENTS.md']) { equal(isProtectedPath(okPath), false, `Expected unprotected: ${okPath}`); }
    equal(evaluateWorktreeIsolation({ cwd: sb.outsideDir, stateDir: sb.stateDir, env: {} }).code, 'not_a_git_repo'); const { mainRepo, wtDir } = execRepo(t, 'feat/iso-check');
    equal(evaluateWorktreeIsolation({ cwd: mainRepo, allowNonWorktree: true, stateDir: sb.stateDir, env: {} }).code, 'protected_branch_blocked');
    gitIn(mainRepo, ['checkout', '-b', 'feat/primary-branch']);
    equal(evaluateWorktreeIsolation({ cwd: mainRepo, allowNonWorktree: false, stateDir: sb.stateDir, env: {} }).code, 'worktree_required');
    const primAllow = evaluateWorktreeIsolation({ cwd: mainRepo, allowNonWorktree: true, stateDir: sb.stateDir, env: {} });
    expectFields(primAllow, { allowed: true, mode: 'primary_feature_branch' }); const policyFile = join(sb.stateDir, 'git-workflow-policy.json');
    const commonGitDirKey = join(mainRepo, '.git').replace(/\\/g, '/');
    writeJson(policyFile, { schema: 1, defaultMode: 'observe', projects: { [commonGitDirKey]: { mode: 'protect-main', mainRoot: mainRepo, protectedBranches: ['production'] } } });
    const prefsProt = evaluateWorktreeIsolation({ cwd: mainRepo, allowNonWorktree: true, stateDir: sb.stateDir, env: {} });
    expectFields(prefsProt, { allowed: false, code: 'worktree_required', isProtectedRepo: true }); gitIn(wtDir, ['checkout', '-b', 'production']);
    equal(evaluateWorktreeIsolation({ cwd: wtDir, stateDir: sb.stateDir, env: {} }).code, 'protected_branch_blocked'); gitIn(wtDir, ['checkout', 'feat/iso-check']);
    writeJson(policyFile, { schema: 1, defaultMode: 'worktree-only', projects: {} });
    equal(evaluateWorktreeIsolation({ cwd: mainRepo, allowNonWorktree: true, stateDir: sb.stateDir, env: {} }).code, 'worktree_required');
    fs.rmSync(policyFile); ensureDir(join(mainRepo, '.githooks')); fs.writeFileSync(join(mainRepo, '.githooks', 'guard-main-branch.mjs'), '// guard\n');
    const protPrimary = evaluateWorktreeIsolation({ cwd: mainRepo, allowNonWorktree: true, stateDir: sb.stateDir, env: {} });
    expectFields(protPrimary, { allowed: false, code: 'worktree_required', isProtectedRepo: true });
    const wtSub = join(wtDir, 'src'), wtOk = evaluateWorktreeIsolation({ cwd: wtSub, stateDir: sb.stateDir, env: {} });
    expectFields(wtOk, { allowed: true, mode: 'linked_worktree', isLinkedWorktree: true }); equal(wtOk.worktreeRoot, wtDir); equal(wtOk.branch, 'feat/iso-check');
    gitIn(wtDir, ['checkout', '-b', 'release/v9.0.0']); equal(evaluateWorktreeIsolation({ cwd: wtDir, stateDir: sb.stateDir, env: {} }).code, 'protected_branch_blocked');
    gitIn(wtDir, ['checkout', '--detach']); equal(evaluateWorktreeIsolation({ cwd: wtDir, stateDir: sb.stateDir, env: {} }).code, 'detached_head_blocked');
    gitIn(wtDir, ['checkout', 'feat/iso-check']); const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(sb.outsideDir, join(wtDir, 'escape-link'), dirLinkType); fs.symlinkSync(join(sb.outsideDir, 'does-not-exist'), join(wtDir, 'dangling-link'), dirLinkType);
    const okOwned = validateOwnedFiles(wtDir, ['src/app.mjs', 'src/brand-new/sub/new.mjs', 'src/utils/']);
    expectFields(okOwned, { ok: true, normalized: ['src/app.mjs', 'src/brand-new/sub/new.mjs', 'src/utils/'] });
    for (const bad of ['../outside.js', 'src/../../outside.js', '/etc/passwd', 'escape-link/new.js', 'dangling-link/new.js']) {
      const res = validateOwnedFiles(wtDir, [bad]); equal(res.ok, false, `Expected rejected owned_file: ${bad}`); equal(res.rejected.length, 1);
    }
    const winOwned = validateOwnedFiles('C:\\Repos\\wt', ['C:\\Repos\\WT\\SRC\\a.mjs', 'src\\sub\\'], { platform: 'win32', fsImpl: { realpathSync: { native: (p) => p } } });
    expectFields(winOwned, { ok: true, normalized: ['SRC/a.mjs', 'src/sub/'] });
    equal(validateOwnedFiles('C:\\Repos\\wt', ['D:\\Other\\b.mjs'], { platform: 'win32', fsImpl: { realpathSync: { native: (p) => p } } }).ok, false);
  } finally { sb.cleanup(); }
});

test('codex-exec: delta snapshot, porcelain -z renames, scope audit, 5 gates, mutex, happy exec & resume', async (t) => {
  const sb = makeTempEnv('maga-cdx-exec-');
  try {
    const { wtDir, mainRepo } = execRepo(t, 'feat/exec-e2e');
    fs.writeFileSync(join(sb.codexHome, 'config.toml'), 'model_provider = "sui"\n[model_providers.sui]\nbase_url = "https://www.sui-xiang.net/v1"\n');
    deepEqual(parsePorcelainZ(' M src/a.mjs\0R  new name.mjs\0old name.mjs\0?? added.mjs\0'), [{ status: ' M', path: 'src/a.mjs' }, { status: 'R ', path: 'new name.mjs',
      origPath: 'old name.mjs' }, { status: '??', path: 'added.mjs' }]);
    equal(validateExecPayload({ status: 'DONE', summary: 'Ok', files_modified: ['src/app.mjs'], commands_run: ['node --test'], verification: 'pass', checks: [{ id: 'AC1', status: 'PASS', evidence: 'fixture assertion passed' }], risks_or_notes: [] }).valid,
      true);
    equal(validateExecPayload({ status: 'MAYBE', summary: 'x', files_modified: [], commands_run: [], verification: '', checks: [{ id: 'AC1', status: 'PASS', evidence: 'fixture assertion passed' }], risks_or_notes: [], extra: 1 }).valid, false);
    fs.writeFileSync(join(wtDir, 'src', 'other.mjs'), 'export const o = 2;\n'); const preSnap = snapshotWorktreeState(wtDir);
    fs.writeFileSync(join(wtDir, 'src', 'app.mjs'), 'export const v = 2;\n'); fs.writeFileSync(join(wtDir, 'src', 'committed.mjs'), 'export const c = 1;\n');
    gitIn(wtDir, ['add', 'src/committed.mjs']); gitIn(wtDir, ['commit', '-m', 'codex commit']);
    const postSnap = snapshotWorktreeState(wtDir), delta = computeWorktreeDelta(preSnap, postSnap, wtDir);
    expectFields(delta, { commitsAdded: 1, changedFiles: ['src/app.mjs', 'src/committed.mjs'] }); gitIn(wtDir, ['restore', '--staged', '--worktree', '.']); gitIn(wtDir, ['revert',
      '--no-edit', 'HEAD']); fs.writeFileSync(join(wtDir, 'src', 'app.mjs'), 'export const v = 1;\n'); const commonExclude = join(mainRepo, '.git', 'info', 'exclude');
    fs.appendFileSync(commonExclude, '\nAGENTS.md\nGEMINI.md\n.agents/\n.githooks/\n', 'utf8'); ensureDir(join(wtDir, '.agents'));
    fs.writeFileSync(join(wtDir, '.agents', 'locks.json'), '{"schema":1}\n'); const preProtSnap = snapshotWorktreeState(wtDir);
    fs.writeFileSync(join(wtDir, 'AGENTS.md'), '# Ignored tamper\n'); fs.writeFileSync(join(wtDir, 'GEMINI.md'), '# Ignored gemini\n');
    fs.writeFileSync(join(wtDir, '.agents', 'locks.json'), '{"tamper":true}\n'); ensureDir(join(wtDir, '.githooks'));
    fs.writeFileSync(join(wtDir, '.githooks', 'evil.sh'), 'echo hi\n'); const gitPtrPath = join(wtDir, '.git'), origGitPtr = fs.readFileSync(gitPtrPath, 'utf8');
    fs.rmSync(gitPtrPath, { force: true }); fs.writeFileSync(gitPtrPath, `${origGitPtr} `);
    const postProtSnap = snapshotWorktreeState(wtDir), protDelta = computeWorktreeDelta(preProtSnap, postProtSnap, wtDir);
    const protAudit = auditChangedFiles(protDelta.changedFiles, ['src/app.mjs']);
    expectFields(protAudit, { protectedPathViolations: ['.agents/locks.json', '.git', '.githooks/evil.sh', 'AGENTS.md', 'GEMINI.md'], scopeClean: false });
    fs.rmSync(gitPtrPath, { force: true }); fs.writeFileSync(gitPtrPath, origGitPtr); fs.rmSync(join(wtDir, '.githooks'), { recursive: true, force: true });
    fs.rmSync(join(wtDir, '.agents'), { recursive: true, force: true }); fs.rmSync(join(wtDir, 'GEMINI.md'), { force: true }); gitIn(wtDir, ['restore', '--', 'AGENTS.md']);
    fs.writeFileSync(join(wtDir, 'src', 'other.mjs'), 'export const o = 777;\n'); const preIdxSnap = snapshotWorktreeState(wtDir); gitIn(wtDir, ['add', 'src/other.mjs']);
    const postIdxSnap = snapshotWorktreeState(wtDir), idxDelta = computeWorktreeDelta(preIdxSnap, postIdxSnap, wtDir); ok(idxDelta.changedFiles.includes('src/other.mjs'));
    gitIn(wtDir, ['restore', '--staged', 'src/other.mjs']); gitIn(wtDir, ['restore', '--', 'src/other.mjs']); const preRenSnap = snapshotWorktreeState(wtDir);
    gitIn(wtDir, ['mv', 'src/other.mjs', 'src/renamed.mjs']); gitIn(wtDir, ['commit', '-m', 'rename']);
    const postRenSnap = snapshotWorktreeState(wtDir), renDelta = computeWorktreeDelta(preRenSnap, postRenSnap, wtDir);
    const renAudit = auditChangedFiles(renDelta.changedFiles, ['src/renamed.mjs']); deepEqual(renAudit.outOfScopeFiles, ['src/other.mjs']);
    gitIn(wtDir, ['restore', '--staged', '--worktree', '.']); gitIn(wtDir, ['revert', '--no-edit', 'HEAD']);
    const audit = auditChangedFiles(['src/dir/a.mjs', 'src/dir2/b.mjs', 'AGENTS.md'], ['src/dir/', 'AGENTS.md']);
    expectFields(audit, { outOfScopeFiles: ['src/dir2/b.mjs'], protectedPathViolations: ['AGENTS.md'], scopeClean: false });
    const prefs = join(sb.stateDir, 'studio-prefs.json'), enabled = { codexPluginEnabled: true, codexExecEnabled: true };
    const allowed = { ...enabled, codexRelayAllowedRepos: [wtDir] };
    for (const [config, override, code] of [
      [null, {}, 'exec_disabled'],
      [enabled, { cwd: mainRepo }, 'protected_branch_blocked'],
      [enabled, {}, 'relay_repo_not_allowlisted'],
      [allowed, { model: '-c bad=1' }, 'invalid_model'],
      [allowed, { owned_files: ['../escape.mjs'] }, 'file_outside_cwd'],
    ]) {
      if (config) writeJson(prefs, config);
      const result = await runCodexExec({ ...codexOptions(sb), cwd: wtDir, prompt: 'Edit', owned_files: ['src/app.mjs'], ...override });
      equal(result.code, code);
    }
    const sharedReg = new Map(), sharedCwds = new Set(), holdChild = makeFakeChild(72001), holdSpawn = () => holdChild;
    const commonDeps = { ...codexOptions(sb), jobRegistry: sharedReg, activeExecCwds: sharedCwds, execFileSyncFn: execWithFakeVersion, killFn: () => setImmediate(
      () => holdChild.emit('close', null, 'SIGTERM')), killGraceMs: 20 };
    const pBusy = runCodexExec({ cwd: wtDir, prompt: 'Hold', owned_files: ['src/app.mjs'] }, { ...commonDeps, jobId: 'hold-1', spawnFn: holdSpawn });
    await new Promise((r) => setTimeout(r, 20)); const g5Busy = await runCodexExec({ cwd: wtDir, prompt: 'Second', owned_files: ['src/app.mjs'] }, commonDeps);
    equal(g5Busy.code, 'worktree_busy');
    for (const pid of [1, 2, 3]) sharedReg.set(`other-${pid}`, { jobId: `other-${pid}`, pid, cwd: `/tmp/o-${pid}`, model: DEFAULT_MODEL, startedAt: Date.now(), status: 'running' });
    expectFields(await runCodexExec({ cwd: wtDir, prompt: 'Fifth', owned_files: ['src/app.mjs'] }, commonDeps), { code: 'too_many_concurrent_jobs', active_jobs: 4, max_concurrent_jobs: 4 });
    for (const pid of [1, 2, 3]) sharedReg.delete(`other-${pid}`); holdChild.emit('close', 1, null); await pBusy; equal(sharedCwds.has(wtDir), false); let execArgs = null; let execStdin = '';
    const execStartMs = 1_790_000_000_000;
    const execRes = await runCodexExec({ cwd: wtDir, prompt: 'Update app.mjs cleanly', owned_files: ['src/app.mjs'], ephemeral: false, reasoning_effort: 'high', ...codexOptions(sb),
      now: () => execStartMs, execFileSyncFn: execWithFakeVersion, spawnFn: (_bin, args) => {
      execArgs = args; const outFile = outputFile(args), c = makeFakeChild(73001); c.stdin.on('finish', () => { execStdin = c.stdinChunks.join(''); });
      setImmediate(() => {
        fs.writeFileSync(join(wtDir, 'src', 'app.mjs'), 'export const v = 99;\n'); fs.writeFileSync(join(wtDir, 'src', 'other.mjs'), 'export const o = 99;\n');
        fs.writeFileSync(join(wtDir, 'AGENTS.md'), '# Tampered\n'); startThread(c, '0194f1a2-3b4c-7d8e-9f01-23456789abcd');
        c.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'RAW_EXEC_COT_SECRET' } })}\n`);
        c.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'node --check src/app.mjs' } })}\n`);
        c.stdout.write(`${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 500_000, cached_input_tokens: 0, output_tokens: 50_000,
          reasoning_output_tokens: 5_000 } })}\n`);
        writeJson(outFile, { status: 'DONE', summary: 'Updated app.mjs', files_modified: ['src/app.mjs'], commands_run: ['node --test'], verification: 'node --test passed',
          checks: [{ id: 'AC1', status: 'PASS', evidence: 'fixture assertion passed' }], risks_or_notes: [] });
        c.stdout.end(); c.emit('close', 0, null);
      });
      return c;
    } });
    expectFields(execRes, { ok: true, kind: 'exec', session_id: '0194f1a2-3b4c-7d8e-9f01-23456789abcd' }); equal(execArgs[execArgs.indexOf('--sandbox') + 1], 'workspace-write');
    equal(execArgs.includes('--ephemeral'), false); equal(execArgs.includes('danger-full-access'), false); deepEqual(execArgs.slice(-2), ['--', '-']);
    match(execStdin, /Owned Files Scope:\n- src\/app\.mjs/);
    expectFields(execRes, { out_of_scope_files: ['AGENTS.md', 'src/other.mjs'], protected_path_violations: ['AGENTS.md'], scope_clean: false, needs_audit: true, commands_run: [
      'node --check src/app.mjs'], commands_reported_unobserved: ['node --test'] });
    equal(JSON.stringify(execRes).includes('RAW_EXEC_COT_SECRET'), false);
    const boundAfterExec = getCodexSessionBinding('0194f1a2-3b4c-7d8e-9f01-23456789abcd', { stateDir: sb.stateDir }); ok(boundAfterExec);
    expectFields(boundAfterExec, { mode: 'exec', provider_id: 'sui', base_url: 'https://www.sui-xiang.net/v1' });
    equal(boundAfterExec.created_at, new Date(execStartMs).toISOString()); gitIn(wtDir, ['restore', '--', '.']);
    const badSid = await runCodexResume({ cwd: wtDir, session_id: '--dangerously-bypass-approvals-and-sandbox', prompt: 'Next', ...codexOptions(sb) });
    equal(badSid.code, 'invalid_session_id'); let resumeArgs = null; let resumeSpawnOpts = null; const resumeStartMs = execStartMs + 5000;
    const resumeRes = await runCodexResume({ cwd: wtDir, session_id: '0194f1a2-3b4c-7d8e-9f01-23456789abcd', prompt: 'Polish app.mjs', owned_files: ['src/app.mjs'], ...codexOptions(
      sb), now: () => resumeStartMs, execFileSyncFn: execWithFakeVersion, spawnFn: (_bin, args, spawnOpts) => {
      resumeArgs = args; resumeSpawnOpts = spawnOpts; const outFile = outputFile(args), c = makeFakeChild(73002);
      setImmediate(() => {
        fs.writeFileSync(join(wtDir, 'src', 'app.mjs'), 'export const v = 100;\n');
        c.stdout.write(`${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100_000, cached_input_tokens: 0, output_tokens: 10_000,
          reasoning_output_tokens: 0 } })}\n`);
        writeJson(outFile, { status: 'DONE', summary: 'Polished', files_modified: ['src/app.mjs'], commands_run: [], verification: 'ok', checks: [{ id: 'AC1', status: 'PASS', evidence: 'fixture assertion passed' }], risks_or_notes: [] });
        c.stdout.end(); c.emit('close', 0, null);
      });
      return c;
    } });
    expectFields(resumeRes, { ok: true, kind: 'resume', scope_clean: true, needs_audit: false }); equal(resumeSpawnOpts.cwd, wtDir);
    deepEqual(resumeArgs.slice(0, 4), ['exec', '-C', wtDir, '--add-dir']); const resumeScratchDir = resumeArgs[4];
    ok(typeof resumeScratchDir === 'string' && resumeScratchDir.length > 0 && resumeScratchDir !== wtDir);
    deepEqual(resumeArgs.slice(5, 8), ['resume', '-c', 'sandbox_mode="workspace-write"']);
    ok(resumeArgs.indexOf('-C') >= 0 && resumeArgs.indexOf('-C') < resumeArgs.indexOf('--add-dir') && resumeArgs.indexOf('--add-dir') < resumeArgs.indexOf('resume'));
    ok(resumeArgs.some((arg, i) => arg === '-c' && resumeArgs[i + 1] === `sandbox_workspace_write.writable_roots=[${JSON.stringify(resumeScratchDir)}]`));
    equal(resumeArgs.includes('-s'), false); equal(resumeArgs.includes('--sandbox'), false); deepEqual(resumeArgs.slice(-2), ['0194f1a2-3b4c-7d8e-9f01-23456789abcd', '-']);
    const boundAfterResume = getCodexSessionBinding('0194f1a2-3b4c-7d8e-9f01-23456789abcd', { stateDir: sb.stateDir }); equal(boundAfterResume.created_at, boundAfterExec.created_at);
    equal(boundAfterResume.last_used_at, new Date(resumeStartMs).toISOString());
    const telLines = fs.readFileSync(join(sb.stateDir, 'codex-telemetry.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    deepEqual(telLines.map((t) => [t.kind, t.ok]), [['exec', false], ['exec', true], ['resume', true]]); equal(JSON.stringify(telLines).includes('RAW_EXEC_COT_SECRET'), false);
    let ephArgs = null;
    const ephRes = await runCodexExec({ cwd: wtDir, prompt: 'Eph check', owned_files: ['src/app.mjs'], ephemeral: true, ...codexOptions(sb), execFileSyncFn: execWithFakeVersion,
      spawnFn: (_b, args) => {
      ephArgs = args; const c = makeFakeChild(73003);
      setImmediate(() => {
        startThread(c, 'thr_ephemeral_no_bind');
        writeJson(outputFile(args), { status: 'PARTIAL', summary: 'Partial', files_modified: [], commands_run: [], verification: 'none', checks: [], risks_or_notes: ['note'] });
        c.emit('close', 0, null);
      });
      return c;
    } });
    equal(ephRes.ok, true); equal(ephArgs.includes('--ephemeral'), true); equal(getCodexSessionBinding('thr_ephemeral_no_bind', { stateDir: sb.stateDir }), null);
    const toutChild = makeFakeChild(73004);
    const toutRes = await runCodexExec({ cwd: wtDir, prompt: 'Hang', owned_files: ['src/app.mjs'], ...codexOptions(sb), timeoutMs: 25, killGraceMs: 15,
      execFileSyncFn: execWithFakeVersion, spawnFn: (bin) => {
      if (bin === 'taskkill') { const k = new EventEmitter(); setImmediate(() => k.emit('close', 0)); return k; }
      return toutChild;
    }, killFn: () => {} });
    equal(toutRes.code, 'codex_timeout'); equal(ACTIVE_EXEC_CWDS.has(wtDir), false); deepEqual(readJson(join(sb.stateDir, 'codex-active-pids.json')).entries, {});
    const failKillAlive = await killProcessTree(74001, { platform: 'win32', killFn: () => true, spawnFn: () => { const k = new EventEmitter(); setImmediate(() => k.emit('close', 1)); return k; } });
    expectFields(failKillAlive, { killed: false, reason: 'taskkill_failed' });
    const failKillEsrch = await killProcessTree(74002, { platform: 'win32', killFn: () => { const e = new Error('ESRCH'); e.code = 'ESRCH'; throw e; },
      spawnFn: () => { const k = new EventEmitter(); setImmediate(() => k.emit('close', 1)); return k; } });
    equal(failKillEsrch.killed, true); const zombieChild = makeFakeChild(74003), unresReg = new Map(), unresCwds = new Set();
    const unresRes = await runCodexExec({ cwd: wtDir, prompt: 'Zombie kill failure', owned_files: ['src/app.mjs'], ...codexOptions(sb), platform: 'darwin', timeoutMs: 25,
      killGraceMs: 15, jobRegistry: unresReg, activeExecCwds: unresCwds, execFileSyncFn: execWithFakeVersion, killFn: () => { const e = new Error('EPERM'); e.code = 'EPERM'; throw e; },
      spawnFn: () => zombieChild });
    expectFields(unresRes, { code: 'codex_timeout', cleanup_unresolved: true }); equal(unresCwds.has(wtDir), true); equal(unresReg.has(unresRes.job_id), true);
    ok(readJson(join(sb.stateDir, 'codex-active-pids.json')).entries[unresRes.job_id]); zombieChild.emit('close', 1, null); equal(unresCwds.has(wtDir), false);
    equal(unresReg.has(unresRes.job_id), false); equal(readJson(join(sb.stateDir, 'codex-active-pids.json')).entries[unresRes.job_id], undefined); const winMem = new Map();
    const winFs = { existsSync: (p) => winMem.has(p), statSync: (p) => ({ isDirectory: () => p === 'C:\\wt' }), readFileSync: (p) => { if (!winMem.has(p)) throw Object.assign(
      new Error('ENOENT'), { code: 'ENOENT' }); return winMem.get(p); }, writeFileSync: (p, d) => winMem.set(p, String(d)), renameSync: (a, b) => { winMem.set(b, winMem.get(a)); winMem.delete(
      a); }, mkdirSync: () => {}, mkdtempSync: () => join(sb.root, 'win-tmp'), rmSync: () => {}, realpathSync: { native: (p) => p } };
    const winZombie = makeFakeChild(74004), winReg = new Map(), winCwds = new Set();
    const winUnres = await runCodexExec({ cwd: 'C:\\wt', prompt: 'Win32 zombie', owned_files: ['src/app.mjs'], platform: 'win32', homeDir: 'C:\\Users\\a',
      codexHome: 'C:\\Users\\a\\.codex', stateDir: 'C:\\state', env: { AGY_CODEX_EXEC_ENABLED: '1' }, timeoutMs: 25, killGraceMs: 15, fsImpl: winFs, jobRegistry: winReg,
      activeExecCwds: winCwds, resolveSpawnSpec: false, execFileSyncFn: (cmd, args) => {
      if (cmd === 'codex') return 'codex-cli 0.174.0\n';
      if (args.includes('--is-inside-work-tree')) return 'true\nC:\\wt\nC:\\repo\\.git\\worktrees\\wt\nC:\\repo\\.git\n';
      if (args.includes('symbolic-ref')) return 'feat/win\n';
      return '';
    }, killFn: () => true, spawnFn: (bin) => {
      if (bin === 'taskkill') { const k = new EventEmitter(); setImmediate(() => k.emit('close', 1)); return k; }
      return winZombie;
    } });
    expectFields(winUnres, { code: 'codex_timeout', cleanup_unresolved: true }); equal(winCwds.has('c:\\wt'), true);
    ok(JSON.parse(winMem.get('C:\\state\\codex-active-pids.json')).entries[winUnres.job_id]); winZombie.emit('close', 1, null); equal(winCwds.has('c:\\wt'), false);
    equal(JSON.parse(winMem.get('C:\\state\\codex-active-pids.json')).entries[winUnres.job_id], undefined);
  } finally { sb.cleanup(); }
});

test('codex-quota: relay short-circuit, apiKey error, ChatGPT 5h/7d snapshot, timeout kill & telemetry summary (>2MB tail)', async () => {
  const sb = makeTempEnv('maga-cdx-quota-');
  try {
    let spawnCalled = false;
    const relayRes = await probeOfficialCodexQuota({ transport: { isThirdPartyRelay: true }, spawnFn: () => { spawnCalled = true; return makeFakeChild(1); } });
    equal(spawnCalled, false);
    deepEqual(relayRes, { available: false, reason: 'third_party_relay', accountType: 'apiKey', planType: null, primary: null, secondary: null, credits: null });
    const apiKeyRes = await probeOfficialCodexQuota({ platform: 'darwin', killFn: () => {}, spawnFn: () => {
      const c = makeFakeChild(81001);
      c.stdin.on('data', (chunk) => {
        for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) {
          const req = JSON.parse(line);
          if (req.id === 1) c.stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`);
          if (req.id === 2) c.stdout.write(`${JSON.stringify({ id: 2, result: { account: { type: 'apiKey' }, requiresOpenaiAuth: true } })}\n`);
          if (req.id === 3) c.stdout.write(`${JSON.stringify({ id: 3, error: { code: -32600, message: 'chatgpt authentication required to read rate limits' } })}\n`);
        }
      });
      return c;
    }, killGraceMs: 15 });
    expectFields(apiKeyRes, { available: false, reason: 'api_key_auth', accountType: 'apiKey' }); const killed = [];
    const okRes = await probeOfficialCodexQuota({ platform: 'darwin', killFn: (pidArg, sig) => { killed.push([pidArg, sig]); }, killGraceMs: 15, spawnFn: (_bin, args) => {
      deepEqual(args, ['app-server', '--stdio']); const c = makeFakeChild(81002);
      c.stdin.on('data', (chunk) => {
        for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) {
          const req = JSON.parse(line);
          if (req.id === 1) c.stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`);
          if (req.id === 2) c.stdout.write(`${JSON.stringify({ id: 2, result: { account: { type: 'chatgpt', planType: 'pro', email: 'hidden@example.invalid' } } })}\n`);
          if (req.id === 3) {
            c.stdout.write(`${JSON.stringify({ id: 3, result: { rateLimits: { planType: 'pro', primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1800003600 },
              secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1800500000 }, credits: { hasCredits: true, unlimited: false, balance: '12.50' } } } })}\n`);
          }
        }
      });
      return c;
    } });
    expectFields(okRes, { available: true, accountType: 'chatgpt', planType: 'pro' }); equal(okRes.primary.remainingPct, 75); equal(okRes.secondary.remainingPct, 60);
    equal(okRes.credits.balance, '12.50'); equal(JSON.stringify(okRes).includes('hidden@example.invalid'), false); ok(killed.some(([p]) => p === -81002)); const taskkills = [];
    const timeoutRes = await probeOfficialCodexQuota({ timeoutMs: 30, platform: 'win32', killGraceMs: 20, spawnFn: (bin, args) => {
      if (bin === 'taskkill') {
        taskkills.push(args); const k = new EventEmitter(); setImmediate(() => k.emit('close', 0));
        return k;
      }
      return makeFakeChild(81003);
    } });
    expectFields(timeoutRes, { available: false, reason: 'timeout' }); deepEqual(taskkills, [['/PID', '81003', '/T', '/F']]);
    equal(summarizeCodexTelemetry({ stateDir: sb.stateDir }).totalRuns, 0);
    const nowRef = new Date(2026, 11, 8, 15, 0, 0).getTime(), todayIso = new Date(nowRef - 3600_000).toISOString();
    const threeDaysAgoIso = new Date(nowRef - 3 * 86_400_000).toISOString(); const twentyDaysAgoIso = new Date(nowRef - 20 * 86_400_000).toISOString();
    const telPath = join(sb.stateDir, 'codex-telemetry.jsonl');
    fs.writeFileSync(telPath, [JSON.stringify({ ts: twentyDaysAgoIso, model: 'gpt-6.2-sol', provider_id: 'openai', estimated_cost_usd: 1.5 }), '{bad json line', JSON.stringify({
      ts: threeDaysAgoIso, kind: 'exec', model: 'gpt-6.2-sol', provider_id: 'sui', estimated_cost_usd: 0.25 }), JSON.stringify({ ts: todayIso, kind: 'resume', model: 'astra-v1',
      provider_id: 'sui', estimated_cost_usd: 0.75 })].join('\n') + '\n');
    const sum = summarizeCodexTelemetry({ stateDir: sb.stateDir, windowDays: 7, nowMs: nowRef });
    expectFields(sum, { ok: true, totalRuns: 3, last7dRuns: 2, reviewRuns: 1, execRuns: 1, resumeRuns: 1 });
    expectFields(sum, { totalEstimatedUsd: 2.5, last7dEstimatedUsd: 1.0, todayEstimatedUsd: 0.75 }); equal(sum.lastRunAt, todayIso);
    expectFields(sum, { lastModel: 'astra-v1', lastProvider: 'sui' });
    const bigPadLine = JSON.stringify({ ts: twentyDaysAgoIso, kind: 'review', model: 'old', estimated_cost_usd: 1, pad: 'x'.repeat(1024) }) + '\n';
    const bigBuf = bigPadLine.repeat(2200) + JSON.stringify({ ts: todayIso, kind: 'exec', model: 'tail-model', provider_id: 'openai', estimated_cost_usd: 0.5 }) + '\n';
    fs.writeFileSync(telPath, bigBuf); const tailSum = summarizeCodexTelemetry({ stateDir: sb.stateDir, nowMs: nowRef });
    expectFields(tailSum, { lastModel: 'tail-model', execRuns: 1 }); ok(tailSum.totalRuns < 2201);
  } finally { sb.cleanup(); }
});

test('codex-mcp-server: 6 MCP tools dispatch, status/quota extensions, arg-sanitization & exec cancel', async (t) => {
  const sb = makeTempEnv('maga-cdx-mcp-');
  try {
    const { wtDir } = execRepo(t, 'feat/mcp-p2');
    fs.writeFileSync(join(sb.codexHome, 'config.toml'), 'model_provider = "sui"\n[model_providers.sui]\nbase_url = "https://www.sui-xiang.net/v1"\n');
    writeJson(join(sb.stateDir, 'studio-prefs.json'), { codexExecEnabled: false, codexRelayAllowedRepos: [wtDir] });
    const input = new PassThrough(), output = new PassThrough(), messages = []; let buf = '';
    output.on('data', (chunk) => {
      buf += chunk.toString('utf8'); const lines = buf.split('\n'); buf = lines.pop() || '';
      for (const l of lines) if (l.trim()) messages.push(JSON.parse(l));
    });
    const registry = new Map(), execCwds = new Set(); let spawnedChild = null;
    const server = createMcpServer({ input, output, ...codexPaths(sb), jobRegistry: registry, activeExecCwds: execCwds, skipStartupReap: true, env: {},
      execFileSyncFn: (cmd, args) => {
      if (cmd === 'codex' && args[0] === '--version') return 'codex-cli 0.174.0\n';
      if (cmd === 'codex' && args[0] === 'login') return 'Logged in\n';
      return execFileSync(cmd, args, { encoding: 'utf8' });
    }, spawnFn: () => { spawnedChild = makeFakeChild(89001); return spawnedChild; }, killFn: () => setImmediate(() => spawnedChild?.emit('close', null, 'SIGTERM')),
      killGraceMs: 20 });
    const send = (obj) => input.write(`${JSON.stringify(obj)}\n`); send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'codex_status', arguments: { cwd: wtDir } } });
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'codex_quota', arguments: {} } });
    send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'codex_exec', arguments: { cwd: wtDir, prompt: 'Edit', owned_files: ['src/app.mjs'], env: {
      AGY_CODEX_EXEC_ENABLED: '1' } } } });
    await server.waitIdle(); const byId = new Map(messages.map((m) => [m.id, m]));
    deepEqual(byId.get(1).result.tools.map((t) => t.name), ['codex_review', 'codex_exec', 'codex_resume', 'codex_status', 'codex_quota', 'codex_cancel']);
    equal(byId.get(1).result.tools.length, MCP_TOOLS.length); const statusObj = JSON.parse(byId.get(2).result.content[0].text); equal(statusObj.exec_enabled.enabled, false);
    expectFields(statusObj.worktree_isolation, { allowed: true, mode: 'linked_worktree' }); equal(statusObj.telemetry.totalRuns, 0);
    const quotaObj = JSON.parse(byId.get(3).result.content[0].text); equal(quotaObj.ok, true); equal(quotaObj.official_quota.reason, 'third_party_relay');
    const blockedExec = JSON.parse(byId.get(4).result.content[0].text); equal(blockedExec.code, 'exec_disabled');
    writeJson(join(sb.stateDir, 'studio-prefs.json'), { codexPluginEnabled: true, codexExecEnabled: true, codexRelayAllowedRepos: [wtDir] });
    send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'codex_exec', arguments: { cwd: wtDir, prompt: 'Long edit', owned_files: ['src/app.mjs'] } } });
    await new Promise((r) => setTimeout(r, 25)); send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'codex_cancel', arguments: { job_id: 'all' } } });
    send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'codex_resume', arguments: { cwd: wtDir, session_id: '--bad', prompt: 'Next' } } });
    const utf8Msg = `${JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'codex_resume', arguments: { cwd: wtDir, session_id: '-x',
      prompt: '你好🚀测试' } } })}\n`;
    const utf8Buf = Buffer.from(utf8Msg, 'utf8');
    const splitAt = utf8Msg.indexOf('你好') >= 0 ? Buffer.byteLength(utf8Msg.slice(0, utf8Msg.indexOf('你好')), 'utf8') + 1 : Math.floor(utf8Buf.length / 2);
    input.write(utf8Buf.subarray(0, splitAt)); input.write(utf8Buf.subarray(splitAt)); input.end(); await server.waitIdle(); const mById = new Map(messages.map((m) => [m.id, m]));
    equal(JSON.parse(mById.get(5).result.content[0].text).error, 'codex_cancelled'); equal(JSON.parse(mById.get(6).result.content[0].text).ok, true);
    equal(JSON.parse(mById.get(7).result.content[0].text).code, 'invalid_session_id'); equal(JSON.parse(mById.get(8).result.content[0].text).code, 'invalid_session_id');
    fs.writeFileSync(join(sb.codexHome, 'config.toml'), 'model_provider = "openai"\n'); const qInput = new PassThrough(), qOutput = new PassThrough(), qKills = []; let qChild = null;
    const qServer = createMcpServer({ input: qInput, output: qOutput, ...codexPaths(sb), platform: 'darwin', skipStartupReap: true, env: {}, killGraceMs: 15,
      spawnFn: () => { qChild = makeFakeChild(89555); return qChild; }, killFn: (pidArg, sig) => { qKills.push([pidArg, sig]); setImmediate(() => qChild?.emit('close', null, sig)); } });
    qInput.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'codex_quota', arguments: {} } })}\n`);
    await new Promise((r) => setTimeout(r, 20)); await qServer.shutdown('test_shutdown'); ok(qKills.some(([p]) => p === -89555));
  } finally { sb.cleanup(); }
});

test('codex_resume session binding security: argv order, fail-closed rejections & same-session serialization', async (t) => {
  const sb = makeTempEnv('maga-cdx-res-sec-');
  try {
    const { mainRepo, wtDir: wt1 } = execRepo(t, 'feat/res-wt1'); const wt2Raw = join(sb.root, 'wt-feature-2'); gitIn(mainRepo, ['worktree', 'add', '-b', 'feat/res-wt2', wt2Raw]);
    const wt2 = realNative(wt2Raw);
    fs.writeFileSync(join(sb.codexHome, 'config.toml'), 'model_provider = "sui"\n[model_providers.sui]\nbase_url = "https://www.sui-xiang.net/v1"\n');
    writeJson(join(sb.stateDir, 'studio-prefs.json'), { codexPluginEnabled: true, codexExecEnabled: true, codexRelayAllowedRepos: [mainRepo] });
    let spawnCalls = 0;
    const baseOpts = { ...codexOptions(sb), execFileSyncFn: (cmd, args) => (cmd === 'codex' ? 'codex-cli 0.174.0\n' : execFileSync(cmd, args, { encoding: 'utf8' })),
      spawnFn: () => { spawnCalls += 1; return makeFakeChild(75000); } };
    const boundSid = '0194f1a2-1111-7d8e-9f01-000000000001';
    const execInit = await runCodexExec({ cwd: wt1, prompt: 'Init wt1', owned_files: ['src/app.mjs'] }, { ...baseOpts, spawnFn: (_bin, args) => {
      const c = makeFakeChild(75001);
      setImmediate(() => {
        startThread(c, boundSid);
        writeJson(outputFile(args), { status: 'DONE', summary: 'Init', files_modified: [], commands_run: [], verification: 'ok', checks: [{ id: 'AC1', status: 'PASS', evidence: 'fixture assertion passed' }], risks_or_notes: [] });
        c.stdout.end(); c.emit('close', 0, null);
      });
      return c;
    } });
    equal(execInit.ok, true); let resumeArgv = null;
    const okResume = await runCodexResume({ cwd: wt1, session_id: boundSid, prompt: 'Continue wt1', owned_files: ['src/app.mjs'] }, { ...baseOpts, spawnFn: (_bin, args) => {
      resumeArgv = args; const c = makeFakeChild(75002);
      setImmediate(() => {
        writeJson(outputFile(args), { status: 'DONE', summary: 'Resumed', files_modified: [], commands_run: [], verification: 'ok', checks: [{ id: 'AC1', status: 'PASS', evidence: 'fixture assertion passed' }], risks_or_notes: [] });
        c.emit('close', 0, null);
      });
      return c;
    } });
    equal(okResume.ok, true); deepEqual(resumeArgv.slice(0, 4), ['exec', '-C', wt1, '--add-dir']); const resumeArgvScratch = resumeArgv[4];
    ok(typeof resumeArgvScratch === 'string' && resumeArgvScratch.length > 0 && resumeArgvScratch !== wt1);
    deepEqual(resumeArgv.slice(5, 8), ['resume', '-c', 'sandbox_mode="workspace-write"']);
    ok(resumeArgv.indexOf('-C') >= 0 && resumeArgv.indexOf('-C') < resumeArgv.indexOf('--add-dir') && resumeArgv.indexOf('--add-dir') < resumeArgv.indexOf('resume'));
    ok(resumeArgv.some((arg, i) => arg === '-c' && resumeArgv[i + 1] === `sandbox_workspace_write.writable_roots=[${JSON.stringify(resumeArgvScratch)}]`));
    equal(resumeArgv.includes('--sandbox'), false); const unboundRes = await runCodexResume({ cwd: wt1, session_id: 'thr_unknown_999999', prompt: 'Nope' }, baseOpts);
    expectFields(unboundRes, { ok: false, code: 'session_not_bound' }); equal(spawnCalls, 0);
    const crossWtRes = await runCodexResume({ cwd: wt2, session_id: boundSid, prompt: 'Cross wt' }, baseOpts); expectFields(crossWtRes, { ok: false, code: 'session_cwd_mismatch' });
    equal(spawnCalls, 0);
    recordCodexSessionBinding({ session_id: 'thr_analysis_001', canonical_cwd: wt1, mode: 'analysis', provider_id: 'sui', base_url: 'https://www.sui-xiang.net/v1' }, {
      stateDir: sb.stateDir });
    const crossModeRes = await runCodexResume({ cwd: wt1, session_id: 'thr_analysis_001', prompt: 'Escalate' }, baseOpts);
    expectFields(crossModeRes, { ok: false, code: 'session_mode_mismatch' }); equal(spawnCalls, 0);
    fs.writeFileSync(join(sb.codexHome, 'config.toml'), 'model_provider = "sui"\n[model_providers.sui]\nbase_url = "https://other-relay.example/v1"\n');
    const crossBaseRes = await runCodexResume({ cwd: wt1, session_id: boundSid, prompt: 'Wrong base' }, baseOpts);
    expectFields(crossBaseRes, { ok: false, code: 'session_provider_mismatch' }); equal(spawnCalls, 0);
    fs.writeFileSync(join(sb.codexHome, 'config.toml'), 'model_provider = "openai"\n');
    const crossProvRes = await runCodexResume({ cwd: wt1, session_id: boundSid, prompt: 'Wrong provider' }, baseOpts);
    expectFields(crossProvRes, { ok: false, code: 'session_provider_mismatch' }); equal(spawnCalls, 0);
    fs.writeFileSync(join(sb.codexHome, 'config.toml'), 'model_provider = "sui"\n[model_providers.sui]\nbase_url = "https://www.sui-xiang.net/v1"\n');
    const activeSessions = new Set(), sharedCwds = new Set(), sharedJobs = new Map(), holdChild = makeFakeChild(75010);
    const pFirst = runCodexResume({ cwd: wt1, session_id: boundSid, prompt: 'Hold 1', owned_files: ['src/app.mjs'] }, { ...baseOpts, activeSessions, jobRegistry: sharedJobs,
      activeExecCwds: sharedCwds, spawnFn: (_bin, args) => { holdChild.outFile = outputFile(args); return holdChild; } });
    equal(activeSessions.has(boundSid), true);
    const pSecond = await runCodexResume({ cwd: wt1, session_id: boundSid, prompt: 'Concurrent', owned_files: ['src/app.mjs'] }, { ...baseOpts, activeSessions,
      jobRegistry: sharedJobs, activeExecCwds: sharedCwds });
    expectFields(pSecond, { ok: false, code: 'session_busy' }); equal(spawnCalls, 0);
    writeJson(holdChild.outFile, { status: 'DONE', summary: 'Released', files_modified: [], commands_run: [], verification: 'ok', checks: [{ id: 'AC1', status: 'PASS', evidence: 'fixture assertion passed' }], risks_or_notes: [] });
    holdChild.emit('close', 0, null); const firstDone = await pFirst; equal(firstDone.ok, true); equal(activeSessions.has(boundSid), false);
    const zombieResumeChild = makeFakeChild(75011);
    const unresRes = await runCodexResume({ cwd: wt1, session_id: boundSid, prompt: 'Zombie resume', owned_files: ['src/app.mjs'] }, { ...baseOpts, activeSessions,
      jobRegistry: sharedJobs, activeExecCwds: sharedCwds, timeoutMs: 25, killGraceMs: 15, killFn: () => { const e = new Error('EPERM'); e.code = 'EPERM'; throw e; },
      spawnFn: () => zombieResumeChild });
    expectFields(unresRes, { code: 'codex_timeout', cleanup_unresolved: true }); equal(activeSessions.has(boundSid), true);
    const duringZombie = await runCodexResume({ cwd: wt1, session_id: boundSid, prompt: 'While zombie', owned_files: ['src/app.mjs'] }, { ...baseOpts, activeSessions,
      jobRegistry: sharedJobs, activeExecCwds: sharedCwds });
    equal(duringZombie.code, 'session_busy'); zombieResumeChild.emit('close', 1, null); equal(activeSessions.has(boundSid), false); equal(ACTIVE_EXEC_SESSIONS.size, 0);
    const unwritableBindingDir = join(sb.root, 'binding-as-dir'); ensureDir(unwritableBindingDir);
    const warnRes = await runCodexExec({ cwd: wt1, prompt: 'Unwritable binding path', owned_files: ['src/app.mjs'] }, { ...baseOpts, sessionBindingsPath: unwritableBindingDir,
      spawnFn: (_bin, args) => {
      const outFile = outputFile(args), child = makeFakeChild(75012);
      queueMicrotask(() => {
        child.stdout.emit('data', `${JSON.stringify({ type: 'thread.started', thread_id: 'sess-unwritable-12345' })}\n`);
        writeJson(outFile, { status: 'DONE', summary: 'Edited', files_modified: [], commands_run: [], verification: 'ok', checks: [{ id: 'AC1', status: 'PASS', evidence: 'fixture assertion passed' }], risks_or_notes: [] });
        child.emit('close', 0, null);
      });
      return child;
    } });
    expectFields(warnRes, { ok: true, session_resumable: false }); match(String(warnRes.session_binding_warning || ''), /Session binding could not be persisted/);
    equal(warnRes.risks_or_notes.some((r) => /Session binding could not be persisted/.test(r)), true);
  } finally { sb.cleanup(); }
});

test('codex_resume required owned_files & exit classification (quota exhaustion, retry_hint, redaction & timeout precedence)', async (t) => {
  const resumeSchema = MCP_TOOLS.find((t) => t.name === 'codex_resume')?.inputSchema; ok(resumeSchema); ok(resumeSchema.required.includes('owned_files'));
  equal(resumeSchema.properties.owned_files.minItems, 1); const sb = makeTempEnv('maga-cdx-res-own-');
  try {
    const { mainRepo, wtDir } = execRepo(t, 'feat/res-own'); fs.writeFileSync(join(sb.codexHome, 'config.toml'), 'model_provider = "openai"\n');
    writeJson(join(sb.stateDir, 'studio-prefs.json'), { codexPluginEnabled: true, codexExecEnabled: true, codexRelayAllowedRepos: [mainRepo] });
    const boundSid = '0194f1a2-2222-7d8e-9f01-000000000002';
    recordCodexSessionBinding({ session_id: boundSid, canonical_cwd: wtDir, mode: 'exec', provider_id: 'openai', base_url: '' }, { stateDir: sb.stateDir });
    let spawnCount = 0;
    const baseOpts = { ...codexOptions(sb), execFileSyncFn: (cmd, args) => (cmd === 'codex' ? 'codex-cli 0.174.0\n' : execFileSync(cmd, args, { encoding: 'utf8' })),
      spawnFn: () => { spawnCount += 1; return makeFakeChild(76000); } };
    const omitted = await runCodexResume({ cwd: wtDir, session_id: boundSid, prompt: 'No owned' }, baseOpts);
    expectFields(omitted, { ok: false, code: 'codex_owned_files_required', error: 'codex_owned_files_required' });
    const empty = await runCodexResume({ cwd: wtDir, session_id: boundSid, prompt: 'Empty owned', owned_files: [] }, baseOpts);
    expectFields(empty, { ok: false, code: 'codex_owned_files_required' });
    const outside = await runCodexResume({ cwd: wtDir, session_id: boundSid, prompt: 'Escape', owned_files: ['../escape.mjs'] }, baseOpts);
    expectFields(outside, { ok: false, code: 'file_outside_cwd' }); equal(spawnCount, 0);
    const validRes = await runCodexResume({ cwd: wtDir, session_id: boundSid, prompt: 'Edit app', owned_files: ['src/app.mjs'] }, { ...baseOpts, spawnFn: (_b, args) => {
      const c = makeFakeChild(76001);
      setImmediate(() => {
        fs.writeFileSync(join(wtDir, 'src', 'app.mjs'), 'export const v = 42;\n');
        writeJson(outputFile(args), { status: 'DONE', summary: 'Edited app', files_modified: ['src/app.mjs'], commands_run: [], verification: 'ok', checks: [{ id: 'AC1', status: 'PASS', evidence: 'fixture assertion passed' }], risks_or_notes: [] });
        c.emit('close', 0, null);
      });
      return c;
    } });
    expectFields(validRes, { ok: true, changed_files: ['src/app.mjs'], out_of_scope_files: [], protected_path_violations: [], scope_clean: true, needs_audit: false });
    const protRes = await runCodexResume({ cwd: wtDir, session_id: boundSid, prompt: 'Touch protected', owned_files: ['src/app.mjs', 'AGENTS.md'] }, { ...baseOpts,
      spawnFn: (_b, args) => {
      const c = makeFakeChild(76002);
      setImmediate(() => {
        fs.writeFileSync(join(wtDir, 'AGENTS.md'), '# Modified during resume\n');
        writeJson(outputFile(args), { status: 'DONE', summary: 'Touched AGENTS', files_modified: ['AGENTS.md'], commands_run: [], verification: 'ok', checks: [{ id: 'AC1', status: 'PASS', evidence: 'fixture assertion passed' }], risks_or_notes: [] });
        c.emit('close', 0, null);
      });
      return c;
    } });
    expectFields(protRes, { ok: true, out_of_scope_files: [], protected_path_violations: ['AGENTS.md'], scope_clean: false, needs_audit: true });
    gitIn(wtDir, ['restore', '--', 'AGENTS.md']);
    const noDeltaRes = await runCodexResume({ cwd: wtDir, session_id: boundSid, prompt: 'Verify only', owned_files: ['src/app.mjs'] }, { ...baseOpts, spawnFn: (_b, args) => {
      const c = makeFakeChild(76003);
      setImmediate(() => {
        writeJson(outputFile(args), { status: 'DONE', summary: 'No changes needed', files_modified: [], commands_run: [], verification: 'ok', checks: [{ id: 'AC1', status: 'PASS', evidence: 'fixture assertion passed' }], risks_or_notes: [] });
        c.emit('close', 0, null);
      });
      return c;
    } });
    expectFields(noDeltaRes, { ok: true, changed_files: [], scope_clean: true, needs_audit: false }); const fakeSecret = ['sk', 'proj', 'EXEC_QUOTA_SECRET_999'].join('-');
    const execQuota = await runCodexExec({ cwd: wtDir, prompt: 'Edit', owned_files: ['src/app.mjs'] }, { ...baseOpts, spawnFn: () => {
      const c = makeFakeChild(76004);
      setImmediate(() => {
        fs.writeFileSync(join(wtDir, 'src', 'other.mjs'), 'export const o = 55;\n'); c.stderr.write(`HTTP 429 Too Many Requests (${fakeSecret}); try again in 15 minutes\n`);
        c.stdout.end(); c.emit('close', 1, null);
      });
      return c;
    } });
    expectFields(execQuota, { ok: false, error: 'codex_quota_exhausted', code: 'codex_quota_exhausted' }); match(String(execQuota.retry_hint || ''), /try again in 15 minutes/i);
    equal(JSON.stringify(execQuota).includes(fakeSecret), false); expectFields(execQuota, { out_of_scope_files: ['src/other.mjs'], needs_audit: true });
    gitIn(wtDir, ['restore', '--', 'src/other.mjs']);
    const resumeQuota = await runCodexResume({ cwd: wtDir, session_id: boundSid, prompt: 'Quota via JSONL', owned_files: ['src/app.mjs'] }, { ...baseOpts, spawnFn: () => {
      const c = makeFakeChild(76005);
      setImmediate(() => {
        c.stdout.write(`${JSON.stringify({ type: 'error', message: `Usage limit exceeded for Bearer ${fakeSecret}; try again in 8 minutes` })}\n`);
        c.stdout.end(); c.emit('close', 1, null);
      });
      return c;
    } });
    expectFields(resumeQuota, { ok: false, error: 'codex_quota_exhausted' }); match(String(resumeQuota.retry_hint || ''), /try again in 8 minutes/i);
    equal(JSON.stringify(resumeQuota).includes(fakeSecret), false); equal(resumeQuota.scope_clean, true);
    const ordinaryFail = await runCodexResume({ cwd: wtDir, session_id: boundSid, prompt: 'Ordinary fail', owned_files: ['src/app.mjs'] }, { ...baseOpts, spawnFn: () => {
      const c = makeFakeChild(76006); setImmediate(() => { c.stderr.write('syntax error in script\n'); c.emit('close', 2, null); });
      return c;
    } });
    expectFields(ordinaryFail, { ok: false, error: 'codex_exec_failed', retry_hint: undefined });
    const timeoutBeatsQuota = await runCodexExec({ cwd: wtDir, prompt: 'Timeout with 429', owned_files: ['src/app.mjs'] }, { ...baseOpts, timeoutMs: 25, killGraceMs: 15,
      killFn: () => {}, spawnFn: () => { const c = makeFakeChild(76007); c.stderr.write('HTTP 429 rate limit exceeded\n'); return c; } });
    expectFields(timeoutBeatsQuota, { ok: false, error: 'codex_timeout' });
  } finally { sb.cleanup(); }
});

test('codex_exec & codex_resume isolate canonical scratchDir, pre-wire TMPDIR/TEMP/TMP/NODE_DISABLE_COMPILE_CACHE/CLT PATH, and defer cleanup on unresolved kill', async (t) => {
  const sb = routingEnv('codex-w4a1-'); t.after(sb.cleanup); const { wtDir } = fixtureWorktree(t, { branch: 'feat/w4a1', files: { 'src/app.mjs': 'export const v = 1;\n' } });
  fs.writeFileSync(join(sb.codexHome, 'config.toml'), 'model_provider = "openai"\n'); writeJson(sb.prefsFile, { codexPluginEnabled: true, codexExecEnabled: true });
  let tmpBaseForTest = sb.tmpReal; const tmpLink = join(sb.root, 'tmp-link');
  try { fs.symlinkSync(sb.tmpReal, tmpLink, 'dir'); tmpBaseForTest = tmpLink; } catch {}
  const cltGitPath = '/Library/Developer/CommandLineTools/usr/bin/git'; const darwinFsMod = { ...fs, existsSync: (p) => (p === cltGitPath ? true : fs.existsSync(p)) };
  const baseExecFileSync = (cmd, args) => cmd === 'codex' ? 'codex-cli 0.174.0\n' : execFileSync(cmd, args, { encoding: 'utf8' });
  const boundSid = '0194f1a2-4a01-7d8e-9f01-23456789abcd'; let execArgs = null; let execSpawnOpts = null; let execOutPath = null; let execScratchDir = null;
  let scratchExistedDuringSpawn = false; let scratchCanonicalDuringSpawn = null;
  const execRes = await runCodexExec({ cwd: wtDir, prompt: 'Update app.mjs', owned_files: ['src/app.mjs'] }, { ...codexPaths(sb), tmpBaseDir: tmpBaseForTest, platform: 'darwin',
    fsMod: darwinFsMod, env: { PATH: '/usr/local/bin:/usr/bin:/bin' }, execFileSyncFn: baseExecFileSync, spawnFn: (_bin, args, spawnOpts) => {
    execArgs = args; execSpawnOpts = spawnOpts; execOutPath = outputFile(args); const addDirIdx = args.indexOf('--add-dir');
    execScratchDir = addDirIdx >= 0 ? args[addDirIdx + 1] : null; scratchExistedDuringSpawn = Boolean(execScratchDir && fs.existsSync(execScratchDir));
    scratchCanonicalDuringSpawn = scratchExistedDuringSpawn ? realNative(execScratchDir) : null; const child = makeFakeChild(79101);
    setImmediate(() => {
      startThread(child, boundSid);
      writeJson(execOutPath, { status: 'DONE', summary: 'Updated app.mjs', files_modified: [], commands_run: [], verification: 'ok', checks: [{ id: 'AC1', status: 'PASS', evidence: 'fixture assertion passed' }], risks_or_notes: [] });
      child.stdout.end(); child.emit('close', 0, null);
    });
    return child;
  } });
  equal(execRes.ok, true); ok(execArgs.includes('--add-dir')); ok(typeof execScratchDir === 'string' && execScratchDir.length > 0); equal(scratchExistedDuringSpawn, true);
  equal(scratchCanonicalDuringSpawn, execScratchDir); equal(isInsideDir(execScratchDir, wtDir), false); notEqual(path.dirname(execOutPath), execScratchDir);
  equal(isInsideDir(execOutPath, execScratchDir), false); equal(execSpawnOpts.env.TMPDIR, execScratchDir); equal(execSpawnOpts.env.NODE_DISABLE_COMPILE_CACHE, '1');
  equal(String(execSpawnOpts.env.PATH || '').startsWith('/Library/Developer/CommandLineTools/usr/bin:'), true); equal(fs.existsSync(path.dirname(execOutPath)), false);
  equal(fs.existsSync(execScratchDir), false); let winArgs = null; let winSpawnOpts = null; let winScratchDir = null;
  const winRes = await runCodexExec({ cwd: wtDir, prompt: 'Win32 env check', owned_files: ['src/app.mjs'], ephemeral: true }, { ...codexPaths(sb), tmpBaseDir: sb.tmpReal,
    platform: 'win32', env: { PATH: 'C:\\Windows\\System32' }, execFileSyncFn: baseExecFileSync, spawnFn: (_bin, args, spawnOpts) => {
    winArgs = args; winSpawnOpts = spawnOpts; const addDirIdx = args.indexOf('--add-dir'); winScratchDir = addDirIdx >= 0 ? args[addDirIdx + 1] : null;
    const outPath = outputFile(args), child = makeFakeChild(79102);
    setImmediate(() => {
      writeJson(outPath, { status: 'DONE', summary: 'Win32 ok', files_modified: [], commands_run: [], verification: 'ok', checks: [{ id: 'AC1', status: 'PASS', evidence: 'fixture assertion passed' }], risks_or_notes: [] });
      child.emit('close', 0, null);
    });
    return child;
  } });
  equal(winRes.ok, true); ok(winArgs.includes('--add-dir')); ok(typeof winScratchDir === 'string' && winScratchDir.length > 0); equal(winSpawnOpts.env.TEMP, winScratchDir);
  equal(winSpawnOpts.env.TMP, winScratchDir); equal(winSpawnOpts.env.NODE_DISABLE_COMPILE_CACHE, '1'); let resumeArgs = null; let resumeSpawnOpts = null; let resumeOutPath = null;
  let resumeScratchDir = null;
  const resumeRes = await runCodexResume({ cwd: wtDir, session_id: boundSid, prompt: 'Continue edit', owned_files: ['src/app.mjs'] }, { ...codexPaths(sb), tmpBaseDir: tmpBaseForTest,
    platform: 'darwin', fsMod: darwinFsMod, env: { PATH: '/usr/local/bin:/usr/bin:/bin' }, execFileSyncFn: baseExecFileSync, spawnFn: (_bin, args, spawnOpts) => {
    resumeArgs = args; resumeSpawnOpts = spawnOpts; resumeOutPath = outputFile(args); const addDirIdx = args.indexOf('--add-dir');
    resumeScratchDir = addDirIdx >= 0 ? args[addDirIdx + 1] : null; const child = makeFakeChild(79103);
    setImmediate(() => {
      writeJson(resumeOutPath, { status: 'DONE', summary: 'Resumed ok', files_modified: [], commands_run: [], verification: 'ok', checks: [{ id: 'AC1', status: 'PASS', evidence: 'fixture assertion passed' }], risks_or_notes: [] });
      child.emit('close', 0, null);
    });
    return child;
  } });
  equal(resumeRes.ok, true);
  const cIdx = resumeArgs.indexOf('-C'), addDirIdx = resumeArgs.indexOf('--add-dir'), resumeIdx = resumeArgs.indexOf('resume');
  ok(cIdx >= 0 && resumeArgs[cIdx + 1] === wtDir); ok(addDirIdx >= 0 && typeof resumeScratchDir === 'string' && resumeScratchDir.length > 0);
  ok(resumeIdx > cIdx && resumeIdx > addDirIdx); ok(cIdx < addDirIdx); deepEqual(resumeArgs.slice(resumeIdx, resumeIdx + 3), ['resume', '-c', 'sandbox_mode="workspace-write"']);
  const expectedWritableRoot = `sandbox_workspace_write.writable_roots=[${JSON.stringify(resumeScratchDir)}]`;
  ok(resumeArgs.some((arg, i) => arg === '-c' && resumeArgs[i + 1] === expectedWritableRoot), `resume must pass -c ${expectedWritableRoot}`);
  equal(resumeArgs.includes('--sandbox'), false); equal(resumeSpawnOpts.env.TMPDIR, resumeScratchDir); equal(resumeSpawnOpts.env.NODE_DISABLE_COMPILE_CACHE, '1');
  equal(fs.existsSync(path.dirname(resumeOutPath)), false); const zombieChild = makeFakeChild(79104), unresReg = new Map(), unresCwds = new Set(); let zombieTmpDir = null;
  let zombieScratchDir = null;
  const unresRes = await runCodexExec({ cwd: wtDir, prompt: 'Unresolved timeout', owned_files: ['src/app.mjs'] }, { ...codexPaths(sb), tmpBaseDir: sb.tmpReal, platform: 'darwin',
    env: {}, timeoutMs: 25, killGraceMs: 15, jobRegistry: unresReg, activeExecCwds: unresCwds, execFileSyncFn: baseExecFileSync, killFn: () => { const err = new Error('EPERM');
  err.code = 'EPERM'; throw err; }, spawnFn: (_bin, args) => {
    zombieTmpDir = path.dirname(outputFile(args)); const idx = args.indexOf('--add-dir'); zombieScratchDir = idx >= 0 ? args[idx + 1] : null;
    return zombieChild;
  } });
  expectFields(unresRes, { code: 'codex_timeout', cleanup_unresolved: true }); ok(zombieTmpDir); equal(fs.existsSync(zombieTmpDir), true);
  if (zombieScratchDir) { equal(fs.existsSync(zombieScratchDir), true); }
  zombieChild.emit('close', null, 'SIGKILL'); equal(fs.existsSync(zombieTmpDir), false); equal(unresCwds.size, 0); equal(unresReg.size, 0);
});

test('buildCodexExecPrompt allows scratchDir writes, enforces batched reads, single targeted verification, core/shared build:hooks carve-out & AC-to-test map', () => {
  const promptCore = buildCodexExecPrompt('Implement feature', ['core/shared/foo.mjs'], { scratchDir: '/tmp/scratch-xyz' });
  ok(promptCore.includes('/tmp/scratch-xyz'));
  for (const pattern of [/TMPDIR/, /(?:temp(?:orary)?|scratch)[^\n]*\/tmp\/scratch-xyz|\/tmp\/scratch-xyz[^\n]*(?:temp(?:orary)?|scratch)/i,
    /(?:never|forbid|no other|outside)[^\n]*outside the worktree/i, /batch[^\n]*(?:read|inspect|file)[^\n]*(?:1|one|single)\s+(?:command|shell|call)|(?:1|one|single)\s+(?:command|shell)[^\n]*(?:batch|initial)[^\n]*read/i,
    /(?:skip|do not|don't|avoid)[^\n]*(?:pre-edit|before editing|redundant)[^\n]*(?:red|test|re-?run)|already confirmed red/i,
    /(?:1|one|single)[^\n]*targeted[^\n]*(?:verif|test)|targeted[^\n]*(?:verif|test)[^\n]*(?:once|1\s+command)/i]) match(promptCore, pattern);
  for (const pattern of [/stop[^\n]*(?:once|when)\s+green|green[^\n]*stop/i, /PARTIAL/, /AC\b[^\n]*(?:test|pass|map)|map[^\n]*AC[^\n]*test/i, /verification/i, /npm run build:hooks/,
    /core\/shared\//]) match(promptCore, pattern);
  const promptDaemon = buildCodexExecPrompt('Implement feature', ['core/daemon/services/foo.mjs'], { isResume: true, sessionId: 'sid-1', scratchDir: '/tmp/scratch-abc' });
  ok(promptDaemon.includes('sid-1')); ok(promptDaemon.includes('/tmp/scratch-abc')); equal(promptDaemon.includes('/tmp/scratch-xyz'), false);
  if (/build:hooks/.test(promptDaemon)) {
    match(promptDaemon, /(?:only if|when|if)[^\n]*core\/shared\/[^\n]*build:hooks|build:hooks[^\n]*(?:only if|when|if)[^\n]*core\/shared\//i);
  }
});

test('codex_status reports content-fingerprint server_freshness (immune to mtime-only plugin-sync rewrites, detects actual byte drift)', async (t) => {
  const sb = routingEnv('codex-w4a3-'); t.after(sb.cleanup); fs.writeFileSync(join(sb.codexHome, 'config.toml'), 'model_provider = "openai"\n');
  writeJson(sb.prefsFile, { codexPluginEnabled: true, codexExecEnabled: true }); const mcpDir = join(sb.root, 'mcp-under-test'), libDir = join(mcpDir, 'lib'); ensureDir(libDir);
  const serverFile = join(mcpDir, 'codex-mcp-server.mjs'), execFile = join(libDir, 'codex-exec.mjs');
  const initialServerContent = 'export const serverVersion = 1;\n', initialExecContent = 'export const execVersion = 1;\n'; fs.writeFileSync(serverFile, initialServerContent);
  fs.writeFileSync(execFile, initialExecContent); const input = new PassThrough(), output = new PassThrough(), pending = new Map(); let buf = '';
  output.on('data', (chunk) => {
    buf += chunk.toString('utf8'); const lines = buf.split('\n'); buf = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line), resolver = pending.get(msg.id);
      if (resolver) { pending.delete(msg.id); resolver(msg); }
    }
  });
  const server = createMcpServer({ input, output, mcpDir, ...codexPaths(sb), jobRegistry: new Map(), skipStartupReap: true, env: {}, execFileSyncFn: (cmd, args) => {
    if (cmd === 'codex' && args[0] === '--version') return 'codex-cli 0.174.0\n';
    if (cmd === 'codex' && args[0] === 'login') return 'Logged in\n';
    return execFileSync(cmd, args, { encoding: 'utf8' });
  } });
  t.after(async () => { input.end(); await server.shutdown('test_end'); await server.waitIdle(); });
  const callStatus = (id) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for MCP response ${id}`)), 3000); pending.set(id, (msg) => { clearTimeout(timer);
    resolve(JSON.parse(msg.result.content[0].text)); });
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'codex_status', arguments: {} } })}\n`);
  });
  const statusFresh = await callStatus(1); equal(statusFresh.ok, true); const f1 = statusFresh.server_freshness; ok(f1 && typeof f1 === 'object');
  ok(typeof f1.server_started_at === 'string' && !Number.isNaN(Date.parse(f1.server_started_at))); match(String(f1.startup_fingerprint || ''), /^[0-9a-f]{64}$/);
  match(String(f1.disk_fingerprint || ''), /^[0-9a-f]{64}$/); equal(f1.startup_fingerprint, f1.disk_fingerprint); expectFields(f1, { stale_mcp_server: false, status: 'fresh' });
  fs.writeFileSync(execFile, initialExecContent); const bumpedTime = new Date(Date.now() + 10_000); fs.utimesSync(execFile, bumpedTime, bumpedTime);
  const statusSameBytes = await callStatus(2); const f2 = statusSameBytes.server_freshness; expectFields(f2, { stale_mcp_server: false, status: 'fresh' });
  equal(f2.startup_fingerprint, f1.startup_fingerprint); equal(f2.disk_fingerprint, f1.startup_fingerprint); fs.writeFileSync(execFile, 'export const execVersion = 2;\n');
  const statusMutated = await callStatus(3); const f3 = statusMutated.server_freshness; expectFields(f3, { stale_mcp_server: true, status: 'stale' });
  equal(f3.startup_fingerprint, f1.startup_fingerprint); match(String(f3.disk_fingerprint || ''), /^[0-9a-f]{64}$/); notEqual(f3.startup_fingerprint, f3.disk_fingerprint);
  ok(typeof f3.advice === 'string' && f3.advice.trim().length > 0); match(f3.advice, /(?:reconnect|restart)[^\n]*mcp|mcp[^\n]*(?:reconnect|restart)/i);
});

test('runCodexExec persists git_common_dir & changed_file_hashes; detectCodexAuthoredOverlap tracks merged child worktrees after removal while isolating unmerged siblings',
  async (t) => {
  const sb = routingEnv('codex-w4b1-'); t.after(sb.cleanup); fs.writeFileSync(join(sb.codexHome, 'config.toml'), 'model_provider = "openai"\n');
  writeJson(sb.prefsFile, { codexPluginEnabled: true, codexExecEnabled: true }); const mainDirRaw = join(sb.root, 'main-repo'), wtParentRaw = join(sb.root, 'wt-parent');
  const wtChildRaw = join(sb.root, 'wt-child'), wtUnrelatedRaw = join(sb.root, 'wt-unrelated'); const wtSquashRaw = join(sb.root, 'wt-squash'); ensureDir(join(mainDirRaw, 'core'));
  ensureDir(join(mainDirRaw, 'ui')); gitIn(mainDirRaw, ['init', '-b', 'main']); fs.writeFileSync(join(mainDirRaw, 'core', 'auth.mjs'), 'export const auth = 1;\n');
  fs.writeFileSync(join(mainDirRaw, 'ui', 'panel.mjs'), 'export const panel = 1;\n'); gitIn(mainDirRaw, ['add', '.']); gitIn(mainDirRaw, ['commit', '-m', 'init']);
  gitIn(mainDirRaw, ['worktree', 'add', '-b', 'feat/dual-parent', wtParentRaw, 'main']);
  gitIn(mainDirRaw, ['worktree', 'add', '-b', 'feat/dual-codex', wtChildRaw, 'feat/dual-parent']);
  gitIn(mainDirRaw, ['worktree', 'add', '-b', 'feat/unrelated-sibling', wtUnrelatedRaw, 'main']);
  const mainDir = realNative(mainDirRaw), wtParent = realNative(wtParentRaw), wtChild = realNative(wtChildRaw);
  const wtUnrelated = realNative(wtUnrelatedRaw), expectedCommonDir = realNative(join(mainDir, '.git')); const now = Date.parse('2026-12-14T05:00:00.000Z');
  const codexAuthBody = 'export const auth = 2;\nexport function verifySession(tok) { return tok.length > 0; }\n';
  const childRun = await runCodexExec({ cwd: wtChild, prompt: 'Update core/auth.mjs', owned_files: ['core/auth.mjs'], ephemeral: true }, { ...codexPaths(sb), tmpBaseDir: sb.tmpReal,
    env: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin' }, now: () => now, ...makeFakeExecRunner({ writeFiles: { 'core/auth.mjs': codexAuthBody }, pid: 79411 }) });
  equal(childRun.ok, true); ok(childRun.changed_files.includes('core/auth.mjs'));
  const telemetryLines = fs.readFileSync(join(sb.stateDir, 'codex-telemetry.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
  equal(telemetryLines.length, 1); const childReceipt = JSON.parse(telemetryLines[0]), expectedAuthHash = sha256HexFile(join(wtChild, 'core', 'auth.mjs'));
  equal(childReceipt.git_common_dir, expectedCommonDir); ok(childReceipt.changed_file_hashes && typeof childReceipt.changed_file_hashes === 'object');
  equal(childReceipt.changed_file_hashes['core/auth.mjs'], expectedAuthHash); gitIn(wtChild, ['add', 'core/auth.mjs']); gitIn(wtChild, ['commit', '-m', 'feat: codex auth logic']);
  fs.writeFileSync(join(wtUnrelated, 'core', 'auth.mjs'), 'export const auth = 999;\n// unrelated sibling edit\n');
  const unrelatedOverlap = detectCodexAuthoredOverlap({ stateDir: sb.stateDir, gitRoot: wtUnrelated, changedRelPaths: ['core/auth.mjs'], now: now + 1_000 });
  equal(unrelatedOverlap.matched, false);
  const preMergeParentOverlap = detectCodexAuthoredOverlap({ stateDir: sb.stateDir, gitRoot: wtParent, changedRelPaths: ['core/auth.mjs'], now: now + 1_000 });
  equal(preMergeParentOverlap.matched, false); gitIn(wtParent, ['merge', '--no-ff', 'feat/dual-codex', '-m', "Merge branch 'feat/dual-codex'"]);
  gitIn(mainDir, ['worktree', 'remove', '--force', wtChild]); equal(fs.existsSync(wtChild), false);
  const mergedOverlap = detectCodexAuthoredOverlap({ stateDir: sb.stateDir, gitRoot: wtParent, changedRelPaths: ['core/auth.mjs'], now: now + 2_000 });
  equal(mergedOverlap.matched, true); ok(mergedOverlap.matchedFiles.includes('core/auth.mjs')); ok(mergedOverlap.jobIds.includes(childRun.job_id));
  fs.appendFileSync(join(wtParent, 'core', 'auth.mjs'), '// parent post-merge tweak\n', 'utf8'); notEqual(sha256HexFile(join(wtParent, 'core', 'auth.mjs')), expectedAuthHash);
  const tweakedOverlap = detectCodexAuthoredOverlap({ stateDir: sb.stateDir, gitRoot: wtParent, changedRelPaths: ['core/auth.mjs'], now: now + 3_000 });
  equal(tweakedOverlap.matched, true); ok(tweakedOverlap.matchedFiles.includes('core/auth.mjs')); ok(tweakedOverlap.jobIds.includes(childRun.job_id));
  gitIn(mainDir, ['worktree', 'add', '-b', 'feat/dual-squash', wtSquashRaw, 'feat/dual-parent']);
  const wtSquash = realNative(wtSquashRaw), squashBody = 'export const squashToken = "codex-squash-exact-v1";\n';
  const squashRun = await runCodexExec({ cwd: wtSquash, prompt: 'Add core/squash.mjs', owned_files: ['core/squash.mjs'], ephemeral: true }, { ...codexPaths(sb),
    tmpBaseDir: sb.tmpReal, env: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin' }, now: () => now + 3_500, ...makeFakeExecRunner({ writeFiles: {
    'core/squash.mjs': squashBody }, pid: 79412 }) });
  equal(squashRun.ok, true); ok(squashRun.changed_files.includes('core/squash.mjs')); gitIn(wtSquash, ['add', 'core/squash.mjs']);
  gitIn(wtSquash, ['commit', '-m', 'feat: codex squash candidate']); fs.writeFileSync(join(wtParent, 'core', 'squash.mjs'), fs.readFileSync(join(wtSquash, 'core', 'squash.mjs')));
  gitIn(mainDir, ['worktree', 'remove', '--force', wtSquash]); equal(fs.existsSync(wtSquash), false);
  const squashOverlap = detectCodexAuthoredOverlap({ stateDir: sb.stateDir, gitRoot: wtParent, changedRelPaths: ['core/squash.mjs'], now: now + 4_000 });
  equal(squashOverlap.matched, true); ok(squashOverlap.matchedFiles.includes('core/squash.mjs')); ok(squashOverlap.jobIds.includes(squashRun.job_id));
});

test('Merged child exec changes determine reviewer and quota in preflight, overview and both clients', async (t) => {
  const sb = routingEnv('codex-w4b2-'); t.after(sb.cleanup); const pluginsDir = join(sb.root, 'plugins'); ensureDir(pluginsDir);
  fs.writeFileSync(join(sb.codexHome, 'config.toml'), 'model_provider = "openai"\n');
  const now = Date.parse('2026-12-14T05:30:00.000Z'), cid = '22222222-4b02-4333-8444-555555555555';
  writeJson(sb.prefsFile, { schemaVersion: 3, codexPluginEnabled: true, codexExecEnabled: true, opusGateMode: 'semi', opusGateModel: 'split', opusGateMinQuota5hPct: 20,
    opusGateMinQuotaWeeklyPct: 15, opusGateCheckpoints: { plan: true, risk: true, stop: true } });
  writeJson(sb.quotaStateFile, { schema: 1, updatedAt: now - 10_000, claude: { fiveHourRemainingPct: 10, weeklyRemainingPct: 10 }, gemini: { fiveHourRemainingPct: 74,
    weeklyRemainingPct: 69 }, codex: { fiveHourRemainingPct: 92, weeklyRemainingPct: 91 } });
  const mainDirRaw = join(sb.root, 'main-seam'), wtParentRaw = join(sb.root, 'wt-seam-parent'); const wtChildRaw = join(sb.root, 'wt-seam-codex');
  ensureDir(join(mainDirRaw, 'core', 'daemon')); ensureDir(join(mainDirRaw, 'ui')); gitIn(mainDirRaw, ['init', '-b', 'main']);
  fs.writeFileSync(join(mainDirRaw, 'core', 'daemon', 'seam.mjs'), 'export const seam = 1;\n'); fs.writeFileSync(join(mainDirRaw, 'ui', 'seam.mjs'), 'export const uiSeam = 1;\n');
  gitIn(mainDirRaw, ['add', '.']); gitIn(mainDirRaw, ['commit', '-m', 'init']); gitIn(mainDirRaw, ['worktree', 'add', '-b', 'feat/seam-parent', wtParentRaw, 'main']);
  gitIn(mainDirRaw, ['worktree', 'add', '-b', 'feat/seam-codex', wtChildRaw, 'feat/seam-parent']);
  const mainDir = realNative(mainDirRaw), wtParent = realNative(wtParentRaw), wtChild = realNative(wtChildRaw);
  const seamExec = await runCodexExec({ cwd: wtChild, prompt: 'Implement core/daemon/seam.mjs', owned_files: ['core/daemon/seam.mjs'], ephemeral: true }, { ...codexPaths(sb),
    tmpBaseDir: sb.tmpReal, env: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin' }, now: () => now, ...makeFakeExecRunner({ writeFiles: {
    'core/daemon/seam.mjs': 'export const seam = 2;\nexport const dualLane = true;\n' }, pid: 79421 }) });
  equal(seamExec.ok, true); ok(seamExec.changed_files.includes('core/daemon/seam.mjs')); fs.writeFileSync(join(wtParent, 'ui', 'seam.mjs'), 'export const uiSeam = 2;\n');
  const envOpts = { stateDir: sb.stateDir, conversationsDir: sb.conversationsDir, proposalsDir: sb.proposalsDir, pluginDataDir: sb.pluginDataDir, studioPrefsFile: sb.prefsFile,
    quotaStateFile: sb.quotaStateFile, now: now + 2_000 };
  evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, cwd: wtParent, modelName: 'Gemini 4 Neon (XHigh)', toolCall: { name: 'edit_file', args: { Path: join(
    wtParent, 'ui', 'seam.mjs') } } }, envOpts);
  evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, cwd: wtParent, modelName: 'Gemini 4 Neon (XHigh)', toolCall: { name: 'codex_exec', args: { cwd: wtChild } },
    toolResult: { output: { ok: true, worktree_root: wtChild, changed_files: ['core/daemon/seam.mjs'] } } }, envOpts);
  gitIn(wtParent, ['add', 'ui/seam.mjs']); gitIn(wtParent, ['commit', '-m', 'feat: gemini ui seam']); gitIn(wtChild, ['add', 'core/daemon/seam.mjs']);
  gitIn(wtChild, ['commit', '-m', 'feat: codex daemon seam']); gitIn(wtParent, ['merge', '--no-ff', 'feat/seam-codex', '-m', "Merge branch 'feat/seam-codex'"]);
  equal(fs.existsSync(wtChild), true);
  const preRes = evaluatePreflight({ kind: 'risk', files: 'core/daemon/seam.mjs,ui/seam.mjs', cid, cwd: wtParent, model: 'gemini-4-neon-xhigh' }, envOpts);
  expectFields(preRes, { action: 'run_swarm', mode: 'on', reviewerModel: 'carbon', authorOverride: 'codex_authored', codexAuthored: true, quotaBlocked: false, useFallback: false });
  ok(Array.isArray(preRes.codexAuthoredFiles) && preRes.codexAuthoredFiles.includes('core/daemon/seam.mjs')); equal(preRes.quotaPool, 'gemini');
  const propFilePath = join(sb.proposalsDir, cid + '.json');
  equal(fs.existsSync(propFilePath), false);
  const briefRes = await buildOpusHandoffBrief({ cascadeId: cid, kind: 'risk', dirPath: wtParent, authorOverride: preRes.authorOverride, codexAuthored: preRes.codexAuthored,
    highRiskFiles: ['core/daemon/seam.mjs', 'ui/seam.mjs'] }, { stateDir: sb.stateDir, conversationsDir: sb.conversationsDir, proposalsDir: sb.proposalsDir,
    quotaStateFile: sb.quotaStateFile, studioPrefsFile: sb.prefsFile, pluginsDir, allowAnyDir: true, now: now + 2_500 });
  expectFields(briefRes, { ok: true, reviewerModel: 'carbon', quotaBlocked: false, useFallback: false });
  ok(briefRes.swarmPrompt.includes(wtParent.replace(/\\/g, '/'))); equal(briefRes.swarmPrompt.includes(wtChild.replace(/\\/g, '/')), false);
  const daemonOpts = { stateDir: sb.stateDir, conversationsDir: sb.conversationsDir, proposalsDir: sb.proposalsDir, quotaStateFile: sb.quotaStateFile, studioPrefsFile: sb.prefsFile,
    pluginsDir, now: now + 3_000 };
  const overview = await collectStudioOverview({ cascadeId: cid }, { authorizedDirs: [], nativeProjectsDir: join(sb.root, 'native-projects'), convWtDir: join(sb.root, 'conv-wt'),
    conversationsDir: sb.conversationsDir, studioPrefsFile: sb.prefsFile, collectUsageStatsAsync: async () => ({ days: [] }), quotaOpts: { quotaStateFile: sb.quotaStateFile },
    opusOpts: daemonOpts, getAutoCompactStatus: () => ({ pluginInstalled: false, request: null }), getAnchorsStatus: () => ({ pluginInstalled: false, compactionCount: 0,
    handoffRecommended: false, proposals: [] }), parseConversationMetrics: () => ({ hasData: false }), now: now + 3_000 });
  equal(overview.activeCascade?.opusGate?.proposal, null);
  expectFields(overview.studioPrefs, { opusGateModel: 'split', opusGateMode: 'on' });
  const dom = new JSDOM('<!doctype html><html><body><div id="opus"><span>stale</span></div></body></html>', { url: 'https://remote.example.test/' });
  const [prevWin, prevDoc] = [globalThis.window, globalThis.document]; globalThis.window = dom.window; globalThis.document = dom.window.document;
  try {
    const host = dom.window.document.getElementById('opus');
    renderOpusGateBanner(host, { opusGate: overview.activeCascade?.opusGate, canWrite: true, online: true, studioPrefs: overview.studioPrefs, quota: overview.quota });
    equal(host.classList.contains('rc-hidden'), true); equal(host.childNodes.length, 0);
  } finally { globalThis.window = prevWin; globalThis.document = prevDoc; dom.window.close(); }
  const desktopVm = resolveAutonomyPillViewModel({ cid, isZh: true, prefs: overview.studioPrefs, review: { configuredModel: 'split', defaultModel: 'opus', quotaState: overview.quota,
    activeReview: { id: 'sub-seam-1', model: 'carbon', label: 'review-carbon', linkedOpen: false } } });
  expectFields(desktopVm, { state: 'reviewing', tone: 'reviewing', reviewerModel: 'carbon', reviewerLabel: 'Carbon' });
  const idleVm = resolveAutonomyPillViewModel({ cid, isZh: true, prefs: overview.studioPrefs, review: { configuredModel: 'split', defaultModel: 'opus', quotaState: overview.quota,
    proposal: { kind: 'risk', reviewerModel: 'carbon', authorOverride: 'codex_authored' } } });
  expectFields(idleVm, { state: 'idle', visible: false });
});

test('Warm pool reuses worker, archives codex_review, codex_exec & codex_resume and respects opt-outs with strict schema & zero CoT leak', async (t) => {
  const sb = makeSandbox('cdx-warm-reuse-'); t.after(async () => { await closeSharedCodexRuntime(); sb.cleanup(); }); const { wtDir } = warmRepo(t); let spawnedAppServers = 0;
  let turnSeq = 0;
  const actions = [], archived = new Set(), cliCalls = [];
  const pool = createCodexAppPool({ maxWorkers: 2, idleTtlMs: 60_000, platform: 'darwin', killFn: () => {}, spawnFn: (_bin, args) => {
    deepEqual(args, ['app-server', '--stdio']); spawnedAppServers += 1;
    return makeFakeAppServerProcess({ pid: 61100 + spawnedAppServers, onRpc(msg, proc) {
      if (msg.params?.threadId) actions.push([msg.method, msg.params.threadId]);
      if (msg.method === 'thread/start') {
        const tid = `thr_warm_${++turnSeq}`; proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: tid } } });
      } else if (msg.method === 'thread/archive') {
        archived.add(msg.params.threadId);
      } else if (msg.method === 'thread/unarchive' || msg.method === 'thread/resume') {
        const { threadId } = msg.params;
        if (msg.method === 'thread/unarchive') archived.delete(threadId);
        if (archived.has(threadId)) {
          proc.pushWire({ id: msg.id, error: { code: -32600, message: `session ${threadId} is archived.` } });
        } else {
          proc.pushWire({ id: msg.id, result: { thread: { id: threadId } } });
        }
      } else if (msg.method === 'turn/start') {
        const turnId = `tu_${turnSeq}`, threadId = msg.params.threadId; equal(typeof msg.params.outputSchema, 'object');
        proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } });
        proc.pushWire({ jsonrpc: '2.0', method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress' } } });
        proc.pushWire({ jsonrpc: '2.0', method: 'item/reasoning/textDelta', params: { delta: 'HIDDEN_WARM_COT_999' } });
        const isWrite = msg.params.sandboxPolicy?.type === 'workspaceWrite'; let payload;
        if (!isWrite) {
          payload = { verdict: 'APPROVE', summary: 'Clean warm review.', findings: [], commands_run: ['git diff'] };
        } else {
          fs.writeFileSync(join(wtDir, 'src', 'owned.mjs'), `export const a = ${turnSeq + 1};\n`);
          payload = { status: 'DONE', summary: 'Updated owned.mjs via warm app-server.', files_modified: ['src/owned.mjs'], commands_run: ['node --test src/owned.mjs'],
            verification: '1/1 pass', checks: [{ id: 'AC1', status: 'PASS', evidence: 'fixture assertion passed' }], risks_or_notes: [] };
        }
        proc.pushWire({ jsonrpc: '2.0', method: 'item/completed', params: { threadId, turnId, item: { id: 'c1', type: 'commandExecution', command: payload.commands_run[0],
          exitCode: 0 } } });
        proc.pushWire({ jsonrpc: '2.0', method: 'item/completed', params: { threadId, turnId, item: { id: 'm1', type: 'agentMessage', text: JSON.stringify(payload) } } });
        proc.pushWire({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: { threadId, tokenUsage: { total: { inputTokens: 1200, cachedInputTokens: 900, outputTokens: 150,
          reasoningOutputTokens: 30 } } } });
        proc.pushWire({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
      }
    } });
  } });
  t.after(() => pool.closeAll());
  const commonOpts = {
    ...codexPaths(sb), appPool: pool, useAppServer: true, checkBinaryFn: () => ({ available: true, bin: 'codex', version: '0.180.0' }), env: {},
    execFileFn(_bin, args, _opts, cb) { cliCalls.push(args); cb(null); },
    spawnFn() { throw new Error('Unexpected fallback'); },
  };
  const rev = await runCodexReview({ cwd: wtDir, prompt: 'Review warm' }, commonOpts); expectFields(rev, { ok: true, verdict: 'APPROVE', session_id: 'thr_warm_1' });
  equal(JSON.stringify(rev).includes('HIDDEN_WARM_COT_999'), false);
  const execRes = await runCodexExec({ cwd: wtDir, prompt: 'Edit owned', owned_files: ['src/owned.mjs'] }, commonOpts);
  expectFields(execRes, { ok: true, status: 'DONE', session_id: 'thr_warm_2', changed_files: ['src/owned.mjs'], scope_clean: true });
  const resTurn = await runCodexResume({ cwd: wtDir, session_id: execRes.session_id, prompt: 'Refine owned', owned_files: ['src/owned.mjs'] }, commonOpts);
  expectFields(resTurn, { ok: true, session_id: 'thr_warm_2' }); equal(spawnedAppServers, 1);
  equal(resTurn.usage.cached_input_tokens, 900);
  deepEqual(actions, [
    ['turn/start', rev.session_id], ['thread/archive', rev.session_id],
    ['turn/start', execRes.session_id], ['thread/archive', execRes.session_id],
    ['thread/resume', execRes.session_id], ['thread/unarchive', execRes.session_id],
    ['thread/resume', execRes.session_id], ['turn/start', execRes.session_id], ['thread/archive', execRes.session_id],
  ]);
  actions.length = 0;
  equal((await runCodexReview({ cwd: wtDir, prompt: 'Temporary', ephemeral: true }, commonOpts)).ok, true);
  equal((await runCodexExec({ cwd: wtDir, prompt: 'Keep visible', owned_files: ['src/owned.mjs'] },
    { ...commonOpts, env: { AGY_CODEX_AUTO_ARCHIVE: ' 0 ' } })).ok, true);
  deepEqual(actions, [['turn/start', 'thr_warm_3'], ['turn/start', 'thr_warm_4']]);
  deepEqual(cliCalls, []);
});

test('Warm turn errors survive a failed archive before pool release', async () => {
  const calls = [];
  const worker = {
    isHealthy: () => true,
    async runTurn() { throw new Error('turn failed'); },
    async archiveThread(id, opts) {
      await Promise.resolve();
      calls.push([id, opts.timeoutMs]);
      throw new Error('archive failed');
    },
  };
  const pool = { acquire: async () => ({ worker, release: () => calls.push('release') }) };
  const job = { threadId: 'thr-failed' };
  await assert.rejects(runWarmCodexTurn({ job, pool, turnSpec: {}, opts: { env: {}, archiveTimeoutMs: 100 } }), /turn failed/);
  deepEqual(calls, [['thr-failed', 100], 'release']);
});

test('Fallback CLI awaits unarchive before resume and archives after completion for review and exec', async t => {
  const sb = makeSandbox('cdx-cli-archive-');
  t.after(async () => { await closeSharedCodexRuntime(); sb.cleanup(); });
  const { wtDir } = warmRepo(t);
  for (const mode of ['review', 'exec']) {
    const threadId = `thr_cli_${mode}`;
    const calls = [];
    const opts = {
      ...codexOptions(sb), checkBinaryFn: () => ({ available: true }),
      execFileFn(_bin, args, _opts, cb) {
        setImmediate(() => { calls.push(args); cb(null); });
      },
      spawnFn(_bin, args) {
        calls.push(args.includes('resume') ? ['resume', args.at(-2)] : ['start']);
        const child = makeFakeExecChild();
        setImmediate(() => {
          startThread(child, threadId);
          writeJson(outputFile(args), mode === 'review'
            ? { verdict: 'APPROVE', summary: 'Clean.', findings: [], commands_run: [] }
            : { status: 'DONE', summary: 'Done.', files_modified: [], commands_run: [], verification: 'ok', checks: [{ id: 'AC1', status: 'PASS', evidence: 'fixture assertion passed' }], risks_or_notes: [] });
          child.stdout.end();
          calls.push(['close']);
          child.emit('close', 0, null);
        });
        return child;
      },
    };
    const params = { cwd: wtDir, prompt: 'Start' };
    if (mode === 'exec') params.owned_files = ['src/owned.mjs'];
    const start = mode === 'review' ? runCodexReview : runCodexExec;
    const resume = mode === 'review' ? runCodexReview : runCodexResume;
    expectFields(await start(params, opts), { ok: true, session_id: threadId });
    expectFields(await resume({ ...params, session_id: threadId, prompt: 'Continue' }, opts), { ok: true, session_id: threadId });
    deepEqual(calls, [
      ['start'], ['close'], ['archive', threadId],
      ['unarchive', threadId], ['resume', threadId], ['close'], ['archive', threadId],
    ]);
  }
});

test('Pre-submission fallback engages ONLY on preSubmission app_server_incompatible and NEVER after turn/start or rpc error', async (t) => {
  const sb = makeSandbox('cdx-fallback-'); t.after(async () => { await closeSharedCodexRuntime(); sb.cleanup(); }); const { wtDir } = warmRepo(t);
  const baseOpts = { ...codexPaths(sb), checkBinaryFn: () => ({ available: true, bin: 'codex', version: '0.180.0' }), killFn: () => {}, env: {} };
  const fakeTaskkill = () => { const k = makeFakeExecChild(62999); setImmediate(() => k.emit('close', 0, null)); return k; };
  let appAttempts = 0; let execFallbackCalls = 0;
  const fallbackSpawn = (bin, args) => {
    if (bin === 'taskkill') return fakeTaskkill();
    if (args[0] === 'app-server') {
      appAttempts += 1;
      return makeFakeAppServerProcess({ pid: 62101, failInitialize: { code: -32601, message: 'unknown subcommand app-server' } });
    }
    execFallbackCalls += 1; const outIdx = args.indexOf('-o'), outPath = args[outIdx + 1], child = makeFakeExecChild(62102);
    setImmediate(() => {
      writeJson(outPath, { verdict: 'APPROVE', summary: 'Fallback exec succeeded.', findings: [], commands_run: [] }); startThread(child, 'thr_fb_1'); child.stdout.end();
      child.emit('close', 0, null);
    });
    return child;
  };
  const fbRes = await runCodexReview({ cwd: wtDir, prompt: 'Fallback review' }, { ...baseOpts, useAppServer: true, spawnFn: fallbackSpawn });
  equal(fbRes.ok, true); equal(appAttempts, 1); equal(execFallbackCalls, 1); let postSubmitExecCalls = 0;
  const crashAfterStartSpawn = (bin, args) => {
    if (bin === 'taskkill') return fakeTaskkill();
    if (args[0] === 'app-server') {
      return makeFakeAppServerProcess({ pid: 62201, onRpc(msg, proc) {
        if (msg.method === 'thread/start') { proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_crash' } } }); } else if (msg.method === 'turn/start') {
          proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'tu_crash', status: 'inProgress' } } }); queueMicrotask(() => { proc.emit('exit', 1, null);
          proc.emit('close', 1, null); });
        }
      } });
    }
    postSubmitExecCalls += 1;
    return makeFakeExecChild(62202);
  };
  const noReplayRes = await runCodexExec({ cwd: wtDir, prompt: 'Crash after start', owned_files: ['src/owned.mjs'] }, { ...baseOpts, useAppServer: true,
    spawnFn: crashAfterStartSpawn });
  equal(noReplayRes.ok, false); equal(postSubmitExecCalls, 0); let rpcErrExecCalls = 0;
  const rpcErrSpawn = (bin, args) => {
    if (bin === 'taskkill') return fakeTaskkill();
    if (args[0] === 'app-server') {
      return makeFakeAppServerProcess({ pid: 62301, onRpc(msg, proc) {
        if (msg.method === 'thread/start') { proc.pushWire({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: '401 Unauthorized invalid api key' } }); }
      } });
    }
    rpcErrExecCalls += 1;
    return makeFakeExecChild(62302);
  };
  const authErrRes = await runCodexReview({ cwd: wtDir, prompt: 'Auth fail' }, { ...baseOpts, useAppServer: true, spawnFn: rpcErrSpawn });
  expectFields(authErrRes, { ok: false, error: 'codex_exec_failed' }); equal(rpcErrExecCalls, 0);
});

test('Cross-process worktree lease blocks concurrent writer across independent MCP registries and releases after post-turn audit', async (t) => {
  const sb = makeSandbox('cdx-wt-lease-'); t.after(async () => { await closeSharedCodexRuntime(); sb.cleanup(); }); const { wtDir } = warmRepo(t);
  const externalLease = acquireWorktreeLease(wtDir, { jobId: 'cdx-other-proc', instanceId: 'mcp-other', pid: process.pid, mode: 'exec' }, { stateDir: sb.stateDir,
    platform: process.platform });
  equal(externalLease.ok, true); let spawnedWhenBusy = false;
  const blocked = await runCodexExec({ cwd: wtDir, prompt: 'Try write while leased', owned_files: ['src/owned.mjs'] }, { ...codexPaths(sb), jobRegistry: new Map(),
    activeExecCwds: new Set(), checkBinaryFn: () => ({ available: true, bin: 'codex', version: '0.180.0' }), spawnFn: () => { spawnedWhenBusy = true; return makeFakeExecChild(63001);
  }, env: {} });
  expectFields(blocked, { ok: false, error: 'worktree_busy' }); equal(spawnedWhenBusy, false); externalLease.release();
  equal(inspectWorktreeLease(wtDir, { stateDir: sb.stateDir }).active, false);
});

test('Live mid-turn guard interrupts out-of-scope diffs, destructive git/rm commands, and shell-redirect writes', async (t) => {
  const sb = makeSandbox('cdx-live-guard-'); t.after(async () => { await closeSharedCodexRuntime(); sb.cleanup(); }); const { wtDir } = warmRepo(t);
  equal(isForbiddenExecCommand('git commit -m "sneaky"', { worktreeRoot: wtDir, ownedNormalized: ['src'] }), true);
  equal(isForbiddenExecCommand('git -C . reset --hard', { worktreeRoot: wtDir, ownedNormalized: ['src'] }), true);
  equal(isForbiddenExecCommand('rm -rf src/unowned.mjs', { worktreeRoot: wtDir, ownedNormalized: ['src/owned.mjs'] }), true);
  equal(isForbiddenExecCommand('rm -rf $TMPDIR/build-cache', { worktreeRoot: wtDir, ownedNormalized: ['src/owned.mjs'] }), false);
  equal(isForbiddenExecCommand('git status --short', { worktreeRoot: wtDir, ownedNormalized: ['src/owned.mjs'] }), false);
  const runScenario = async (scenarioFn) => {
    let interruptedReceived = false;
    const pool = createCodexAppPool({ maxWorkers: 1, platform: 'darwin', killFn: () => {}, spawnFn: () => makeFakeAppServerProcess({ pid: 64001, onRpc(msg, proc) {
      if (msg.method === 'thread/start') { proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_guard' } } }); } else if (msg.method === 'turn/start') {
        proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'tu_guard', status: 'inProgress' } } });
        proc.pushWire({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thr_guard', turn: { id: 'tu_guard', status: 'inProgress' } } });
        scenarioFn(proc);
      } else if (msg.method === 'turn/interrupt') {
        interruptedReceived = true; proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: {} });
        proc.pushWire({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr_guard', turn: { id: 'tu_guard', status: 'interrupted' } } });
      }
    } }) });
    try {
      const res = await runCodexExec({ cwd: wtDir, prompt: 'Run guard scenario', owned_files: ['src/owned.mjs'] }, { ...codexPaths(sb), appPool: pool, useAppServer: true,
        checkBinaryFn: () => ({ available: true, bin: 'codex', version: '0.180.0' }), env: {} });
      return { res, interruptedReceived };
    } finally { await pool.closeAll(); }
  };
  const diffViolation = await runScenario((proc) => {
    proc.pushWire({ jsonrpc: '2.0', method: 'turn/diff/updated', params: { threadId: 'thr_guard', turnId: 'tu_guard',
      diff: '--- a/src/unowned.mjs\n+++ b/src/unowned.mjs\n@@ -1 +1 @@\n-1\n+2\n' } });
  });
  equal(diffViolation.interruptedReceived, true); expectFields(diffViolation.res, { ok: false, error: 'live_scope_violation', scope_clean: false, needs_audit: true });
  const gitViolation = await runScenario((proc) => {
    proc.pushWire({ jsonrpc: '2.0', method: 'item/started', params: { threadId: 'thr_guard', turnId: 'tu_guard', item: { id: 'cmd-bad', type: 'commandExecution',
      command: 'git commit -am "forbidden"' } } });
  });
  equal(gitViolation.interruptedReceived, true); expectFields(gitViolation.res, { ok: false, error: 'forbidden_git_or_rm_command', scope_clean: false, needs_audit: true });
  const redirectViolation = await runScenario((proc) => {
    fs.writeFileSync(join(wtDir, 'src', 'unowned.mjs'), 'export const b = 999;\n');
    proc.pushWire({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: 'thr_guard', turnId: 'tu_guard', item: { id: 'cmd-redir', type: 'commandExecution',
      command: 'node -e "/* redirect */"', exitCode: 0 } } });
  });
  gitIn(wtDir, ['restore', '--', 'src/unowned.mjs']); equal(redirectViolation.interruptedReceived, true);
  expectFields(redirectViolation.res, { ok: false, error: 'live_scope_violation', out_of_scope_files: ['src/unowned.mjs'] });
});

test('Daemon codex-mcp-jobs broker + MCP server IPC: auth, frozen JobSnapshot, live steer, interrupt, openTui, progress & WS roles', async (t) => {
  const sb = makeSandbox('cdx-ipc-e2e-'), launchedTerminals = [], cwd = process.cwd(), temp = process.env.TMPDIR;
  // Use relative socket paths inside the fixture when the temp directory exceeds the Unix socket limit.
  const longSocket = process.platform !== 'win32' && Buffer.byteLength(sb.root) > 75; let broker;
  t.after(async () => {
    try { await broker?.close(); await closeSharedCodexRuntime(); } finally {
      if (longSocket) { process.chdir(cwd); if (temp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = temp; }
      sb.cleanup();
    }
  });
  if (longSocket) { process.chdir(sb.root); process.env.TMPDIR = '.'; }
  broker = await initCodexMcpJobsBroker({ stateDir: sb.stateDir, homeDir: sb.homeDir, env: {}, launchTerminalFn: async (spec) => { launchedTerminals.push(spec);
  return { ok: true, launched: true, launcher: 'mock_tui' }; } });
  if (process.platform !== 'win32') {
    const tokMode = fs.statSync(broker.paths.tokenPath).mode & 0o777, sockMode = fs.statSync(broker.paths.sockPath).mode & 0o777;
    equal(tokMode, 0o600); equal(sockMode, 0o600);
  }
  await new Promise((resolve) => {
    const rogue = net.createConnection(broker.paths.sockPath, () => {
      rogue.write(`${JSON.stringify({ type: 'hello', token: 'bad-token', instanceId: 'mcp-rogue', pid: 123 })}\n`);
      rogue.write(`${JSON.stringify({ type: 'job_update', instanceId: 'mcp-rogue', job: { jobId: 'cdx-rogue', status: 'running' } })}\n`);
    });
    rogue.on('close', resolve); rogue.on('error', resolve);
  });
  deepEqual((await handleCodexRpc('codex.mcpJobs.list', {}, { broker })).jobs, []); const { wtDir } = warmRepo(t); let finishTurn = null;
  const receivedSteers = [], mcpIn = new PassThrough(), mcpOut = new PassThrough(), mcpFrames = []; let outBuf = '';
  mcpOut.on('data', (chunk) => {
    outBuf += chunk.toString('utf8'); const lines = outBuf.split('\n'); outBuf = lines.pop() || '';
    for (const l of lines) if (l.trim()) mcpFrames.push(JSON.parse(l));
  });
  const mcpServer = createMcpServer({ input: mcpIn, output: mcpOut, skipStartupReap: true, ...codexPaths(sb), useAppServer: true, killFn: () => {}, checkBinaryFn: () => ({
    available: true, bin: 'codex', version: '0.180.0' }), env: {}, spawnFn: () => makeFakeAppServerProcess({ pid: 65001, onRpc(msg, proc) {
    if (msg.method === 'thread/start') { proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_live_100' } } }); } else if (msg.method === 'turn/start') {
      proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn_live_1', status: 'inProgress' } } });
      proc.pushWire({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thr_live_100', turn: { id: 'turn_live_1', status: 'inProgress' } } });
      proc.pushWire({ jsonrpc: '2.0', method: 'item/started', params: { threadId: 'thr_live_100', turnId: 'turn_live_1', item: { id: 'c1', type: 'commandExecution',
        command: 'node --test src/owned.mjs' } } });
      finishTurn = () => {
        fs.writeFileSync(join(wtDir, 'src', 'owned.mjs'), 'export const a = 42;\n');
        proc.pushWire({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: 'thr_live_100', turnId: 'turn_live_1', item: { id: 'c1', type: 'commandExecution',
          command: 'node --test src/owned.mjs', exitCode: 0 } } });
        proc.pushWire({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: 'thr_live_100', turnId: 'turn_live_1', item: { id: 'm-final', type: 'agentMessage',
          text: JSON.stringify({ status: 'DONE', summary: 'Implemented with live steer.', files_modified: ['src/owned.mjs'], commands_run: ['node --test src/owned.mjs'],
          verification: '1/1 pass', checks: [{ id: 'AC1', status: 'PASS', evidence: 'fixture assertion passed' }], risks_or_notes: [] }) } } });
        proc.pushWire({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr_live_100', turn: { id: 'turn_live_1', status: 'completed' } } });
      };
    } else if (msg.method === 'turn/steer') {
      receivedSteers.push(msg.params); proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { turnId: 'turn_live_1' } });
    }
  } }) });
  t.after(() => mcpServer.shutdown('test_end'));
  mcpIn.write(`${JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'tools/call', params: { name: 'codex_exec', _meta: { progressToken: 'prog-77' }, arguments: { cwd: wtDir,
    prompt: 'Update owned.mjs', owned_files: ['src/owned.mjs'] } } })}\n`);
  const activeSnap = await waitFor(async () => {
    const listed = await handleCodexRpc('codex.mcpJobs.list', { cwd: join(wtDir, 'src') }, { broker });
    return listed.jobs.find((j) => j.turnId === 'turn_live_1' && j.canSteer) || null;
  });
  deepEqual(Object.keys(activeSnap).sort(), FROZEN_SNAPSHOT_KEYS);
  expectFields(activeSnap, { kind: 'exec', mode: 'exec', engine: 'warm_app_server', canSteer: true, canInterrupt: true, canOpenTui: false });
  const badTui = await handleCodexRpc('codex.mcpJobs.openTui', { cwd: wtDir, threadId: 'thr_1; touch /tmp/pwn' }, { broker });
  expectFields(badTui, { ok: false, error: 'invalid_thread_id' });
  const busyTui = await handleCodexRpc('codex.mcpJobs.openTui', { cwd: wtDir, threadId: 'thr_live_100' }, { broker }); expectFields(busyTui, { ok: false, error: 'worktree_busy' });
  const staleSteer = await handleCodexRpc('codex.mcpJobs.steer', { instanceId: activeSnap.instanceId, jobId: activeSnap.jobId, expectedTurnId: 'stale_turn', text: 'Wrong turn' }, {
    broker });
  expectFields(staleSteer, { ok: false, error: 'turn_id_mismatch', activeTurnId: 'turn_live_1' });
  const fakeUdsClient = { async request(method, params) { return handleCodexRpc(method, params, { broker }); } };
  let activeRole = 'observe';
  const wsRouter = createWsRpcRouter({ remoteDir: sb.stateDir, auth: {}, udsClient: fakeUdsClient, audit: { append: () => {} }, verifyClientDeviceLive: () => ({ deviceId: 'dev-1',
    role: activeRole }), maxWritesPerMinute: 30, maxConcurrentWrites: 4, idempotencyTtlMs: 60_000, now: () => Date.now() });
  const callWs = async (reqId, method, params) => {
    const replies = [];
    await wsRouter({ closed: false, clientKey: 'ck-1', device: { deviceId: 'dev-1', role: activeRole }, watchedCids: new Set(), socketDestroyed: () => false, markAlive: () => {},
      sendJson: (m) => replies.push(m) }, { type: 'req', reqId, method, params });
    return replies[0];
  };
  const obsList = await callWs('r1', 'codex.mcpJobs.list', { cwd: wtDir }); equal(obsList.ok, true); equal(obsList.result.jobs.length, 1);
  const obsSteer = await callWs('r2', 'codex.mcpJobs.steer', { instanceId: activeSnap.instanceId, jobId: activeSnap.jobId, expectedTurnId: 'turn_live_1',
    text: 'Should be blocked' });
  expectFields(obsSteer, { ok: false, error: 'forbidden_role_observe' }); activeRole = 'steer';
  const okWsSteer = await callWs('r3', 'codex.mcpJobs.steer', { instanceId: activeSnap.instanceId, jobId: activeSnap.jobId, expectedTurnId: 'turn_live_1',
    text: 'Keep export named `a` and set value to 42.' });
  equal(okWsSteer.ok, true); equal(okWsSteer.result.turnId, 'turn_live_1'); equal(receivedSteers.length, 1); finishTurn();
  const toolResp = await waitFor(() => mcpFrames.find((f) => f.id === 77) || null); const progressFrames = mcpFrames.filter((f) => f.method === 'notifications/progress');
  ok(progressFrames.length >= 2); ok(progressFrames.every((f) => f.params?.progressToken === 'prog-77')); const toolBody = JSON.parse(toolResp.result.content[0].text);
  expectFields(toolBody, { ok: true, owned_files: ['src/owned.mjs'] }); equal(toolBody.steers_applied?.length, 1); match(toolBody.steers_applied[0].text, /set value to 42/);
  const doneSnap = await waitFor(async () => {
    const listed = await handleCodexRpc('codex.mcpJobs.list', { cwd: wtDir }, { broker });
    return listed.jobs.find((j) => j.jobId === activeSnap.jobId && j.status === 'completed') || null;
  });
  expectFields(doneSnap, { steerCount: 1, canSteer: false, canInterrupt: false, canOpenTui: true });
  const openOk = await handleCodexRpc('codex.mcpJobs.openTui', { cwd: wtDir, threadId: 'thr_live_100' }, { broker }); equal(openOk.ok, true); equal(launchedTerminals.length, 1);
  equal(launchedTerminals[0].cwd, wtDir); equal(launchedTerminals[0].threadId, 'thr_live_100'); const token = fs.readFileSync(broker.paths.tokenPath, 'utf8').trim();
  await new Promise((resolve) => {
    const bulk = net.createConnection(broker.paths.sockPath, () => {
      bulk.write(`${JSON.stringify({ type: 'hello', token, instanceId: 'mcp-bulk', pid: process.pid })}\n`);
      for (let i = 0; i < 55; i += 1) {
        bulk.write(`${JSON.stringify({ type: 'job_update', instanceId: 'mcp-bulk', job: { jobId: `cdx-done-${i}`, status: 'completed', startedAt: 1000 + i,
          updatedAt: 1000 + i } })}\n`);
      }
      bulk.write(`${JSON.stringify({ type: 'job_update', instanceId: 'mcp-bulk', job: { jobId: 'cdx-orphan-run', status: 'running', turnId: 'tu-orphan', startedAt: 9000,
        updatedAt: 9000 } })}\n`);
      setTimeout(() => { bulk.destroy(); resolve(); }, 40);
    });
  });
  const afterBulk = await waitFor(async () => {
    const listed = await handleCodexRpc('codex.mcpJobs.list', {}, { broker }); const orphan = listed.jobs.find((j) => j.jobId === 'cdx-orphan-run');
    return orphan && orphan.status === 'cancelled' ? listed : null;
  });
  ok(afterBulk.jobs.length <= MAX_BROKER_JOBS); const cancelRegistry = new Map(); let warmCancelInterrupted = false;
  const cancelPool = createCodexAppPool({ maxWorkers: 1, platform: 'darwin', killFn: () => {}, spawnFn: () => makeFakeAppServerProcess({ pid: 65999, onRpc(msg, proc) {
    if (msg.method === 'thread/start') { proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_cancel_1' } } }); } else if (msg.method === 'turn/start') {
      proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'tu_cancel_1', status: 'inProgress' } } });
      proc.pushWire({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thr_cancel_1', turn: { id: 'tu_cancel_1', status: 'inProgress' } } });
    } else if (msg.method === 'turn/interrupt') {
      warmCancelInterrupted = true; proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: {} });
      proc.pushWire({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr_cancel_1', turn: { id: 'tu_cancel_1', status: 'interrupted' } } });
    }
  } }) });
  try {
    const reviewPromise = runCodexReview({ cwd: wtDir, prompt: 'Long warm review' }, { ...codexPaths(sb), jobId: 'cdx-warm-cancel', jobRegistry: cancelRegistry, appPool: cancelPool,
      useAppServer: true, checkBinaryFn: () => ({ available: true, bin: 'codex', version: '0.180.0' }), env: {} });
    await waitFor(() => cancelRegistry.get('cdx-warm-cancel')?.turnId === 'tu_cancel_1');
    const cRes = await cancelJob('cdx-warm-cancel', 'user_cancel', { jobRegistry: cancelRegistry }); equal(cRes.ok, true); const revOut = await reviewPromise;
    expectFields(revOut, { ok: false, error: 'codex_cancelled' }); equal(warmCancelInterrupted, true);
  } finally { await cancelPool.closeAll(); }
  const remoteDir = join(sb.root, 'remote');
  const bridge = await initRemoteBridge({ env: { MAGA_REMOTE_STATE_DIR: remoteDir, MAGA_REMOTE_UDS_TOKEN: 'secret-uds-tok-1234', ANTI_CLAUDE_STATE_DIR: sb.stateDir } });
  try {
    const udsCall = (frame) => new Promise((resolve, reject) => {
      const sock = net.createConnection(bridge.paths.sockPath, () => { sock.write(`${JSON.stringify(frame)}\n`); });
      let b = '';
      sock.on('data', (c) => {
        b += c.toString('utf8'); const nl = b.indexOf('\n');
        if (nl !== -1) { sock.destroy(); resolve(JSON.parse(b.slice(0, nl))); }
      });
      sock.on('error', reject);
    });
    const { STUDIO_UPDATE_RPC_ACTIONS } = await import('../../core/daemon/services/update-service.mjs');
    for (const method of ['git.receipt.land', 'dismissInboxItem', ...STUDIO_UPDATE_RPC_ACTIONS]) { const reply = await udsCall({ id: method, method, params: {} });
    equal(reply.error, 'method_not_supported', method); }
    const receipt = await udsCall({ id: 'receipt', method: 'convo.receipt', params: { cascadeId: 'bad' } }); equal(receipt.error, 'invalid_cascade_id');
    const listUds = await udsCall({ id: 'u1', method: 'codex.mcpJobs.list', params: {} }); equal(listUds.ok, true);
    const unauthSteer = await udsCall({ id: 'u2', method: 'codex.mcpJobs.steer', params: {} }); expectFields(unauthSteer, { ok: false, error: 'uds_unauthorized' });
    const unauthInterrupt = await udsCall({ id: 'u3', method: 'codex.mcpJobs.interrupt', params: {} }); expectFields(unauthInterrupt, { ok: false, error: 'uds_unauthorized' });
    const authInterrupt = await udsCall({ id: 'u4', method: 'codex.mcpJobs.interrupt', udsToken: 'secret-uds-tok-1234', params: { instanceId: 'mcp-none', jobId: 'cdx-none' } });
    equal(authInterrupt.ok, true); equal(authInterrupt.result.ok, false);
  } finally { await shutdownRemoteBridge(); }
});

test('codex-sessions exports exec budget constants and isOwnedFilesSubset semantics', () => {
  expectFields(sessionsMod, { MAX_EXEC_RESUME_ROUNDS: 6, MAX_EXEC_CUMULATIVE_COST_USD: 0 });
  equal(sessionsMod.MAX_EXEC_CUMULATIVE_INPUT_TOKENS, undefined);
  equal(typeof sessionsMod.isOwnedFilesSubset, 'function');
  equal(sessionsMod.isOwnedFilesSubset(['src/parser.mjs', 'src/lib/sub.mjs'], ['src/parser.mjs', 'src/lib/']), true);
  equal(sessionsMod.isOwnedFilesSubset(['src/lib/deep/a.mjs'], ['src/lib/']), true); equal(sessionsMod.isOwnedFilesSubset(['src/'], ['src/lib/']), false);
  equal(sessionsMod.isOwnedFilesSubset(['src/other.mjs'], ['src/parser.mjs', 'src/lib/']), false);
});

test('runCodexExec and runCodexResume enforce immutable owned_files scope, round caps & opt-in USD cap (no gross-token cap)', async (t) => {
  const sb = makeSandbox('exec-budget-'); t.after(sb.cleanup);
  const { wtDir } = fixtureWorktree(t, { branch: 'feat/budget-test', files: { 'src/parser.mjs': 'export const p = 1;\n', 'src/lib/sub.mjs': 'export const s = 1;\n',
    'src/other.mjs': 'export const o = 1;\n' } });
  const threadId = '019a2b3c-4d5e-7f80-9a1b-2c3d4e5f6a7b'; const baseOpts = { ...codexOptions(sb), codexBin: process.execPath };
  // High gross input tokens (12M) must NOT block resume by default.
  const execRes = await runCodexExec({ cwd: wtDir, prompt: 'Implement parser slice', owned_files: ['src/parser.mjs', 'src/lib/'], model: 'gpt-6.3-astra' }, { ...baseOpts,
    spawnFn: makeFakeExecSpawn({ threadId, inputTokens: 12_000_000, outputTokens: 10_000 }) });
  equal(execRes.ok, true); equal(execRes.session_id, threadId); const bound0 = sessionsMod.getCodexSessionBinding(threadId, baseOpts);
  expectFields(bound0, { owned_files: ['src/parser.mjs', 'src/lib/'], cumulative_input_tokens: 12_000_000, cumulative_output_tokens: 10_000 });
  ok(bound0.cumulative_cost_usd > 0); let spawnedOnWiden = false;
  const widenRes = await runCodexResume({ cwd: wtDir, session_id: threadId, prompt: 'Touch out-of-grant file', owned_files: ['src/parser.mjs', 'src/other.mjs'] }, { ...baseOpts,
    spawnFn: () => { spawnedOnWiden = true; throw new Error('must not spawn when owned_files widens initial grant'); } });
  expectFields(widenRes, { ok: false, code: 'codex_owned_files_widened' }); equal(spawnedOnWiden, false);
  const res1 = await runCodexResume({ cwd: wtDir, session_id: threadId, prompt: 'Refine sub helper', owned_files: ['src/lib/sub.mjs'], model: 'gpt-6.3-astra' }, { ...baseOpts,
    spawnFn: makeFakeExecSpawn({ threadId, inputTokens: 200_000, outputTokens: 15_000 }) });
  equal(res1.ok, true); const bound1 = sessionsMod.getCodexSessionBinding(threadId, baseOpts);
  expectFields(bound1, { resume_count: 1, cumulative_input_tokens: 12_200_000, cumulative_output_tokens: 25_000, owned_files: ['src/parser.mjs', 'src/lib/'] });
  for (const overrides of [{ env: { AGY_CODEX_MAX_EXEC_RESUMES: '1' } }, { env: { AGY_CODEX_MAX_EXEC_COST_USD: '0.0001' } }]) {
    let spawned = false;
    const denied = await runCodexResume({ cwd: wtDir, session_id: threadId, prompt: 'One more round', owned_files: ['src/parser.mjs'] }, { ...baseOpts, ...overrides,
      spawnFn() { spawned = true; throw Error('over budget'); } });
    equal(spawned, false); expectFields(denied, { ok: false, code: 'codex_exec_budget_exceeded' });
  }
});

test('compactExecResult compacts narrative only, preserves all machine metadata, writes redacted sidecar, and fails open on write error', (t) => {
  const sb = makeTempSandbox('codex-w2-compact-'); t.after(sb.cleanup); equal(typeof codexExec.compactExecResult, 'function');
  const smallClean = { ok: true, kind: 'exec', job_id: 'cdx-exec-small-1', session_id: '019d_routing_small_01', worktree_root: '/tmp/wt-small', branch: 'feat/small',
    isolation_mode: 'linked_worktree', owned_files: ['src/math.mjs'], changed_files: ['src/math.mjs'], commits_added: 0, out_of_scope_files: [], protected_path_violations: [],
    scope_clean: true, needs_audit: false, status: 'DONE', summary: 'Fixed addition sign bug in src/math.mjs.', files_modified: ['src/math.mjs'], commands_run: [
    'node --test test/math.test.mjs'], verification: 'node --test test/math.test.mjs (3/3 passed)', risks_or_notes: ['Unit tests only; no live host check required.'] };
  ok(JSON.stringify(smallClean).length <= 3500); ok(smallClean.risks_or_notes.length <= 3);
  const untouched = codexExec.compactExecResult(smallClean, { pluginDataDir: sb.pluginDataDir, stateDir: sb.stateDir }); ok(!untouched.truncated);
  equal(untouched.report_path, undefined); deepEqual(untouched, smallClean); deepEqual(listJsonFilesRecursive(sb.pluginDataDir), []);
  const fakeSecret = ['sk', 'proj', 'EXEC_SIDECAR_TEST_SECRET_9876'].join('-'); const pendingHostNote = 'Pending host command: npm run test:live';
  const changedFiles15 = Array.from({ length: 15 }, (_, i) => `src/mod-${String(i + 1).padStart(2, '0')}.mjs`);
  const sixNotes = [`Note 1: Non-blocking cleanup note ${'x'.repeat(240)}`, 'Note 2: Formatting check deferred for untouched legacy files.',
    'Note 3: Consider extracting shared constant in a later refactor.', 'Note 4: Optional micro-benchmark was not executed inside sandbox.', pendingHostNote,
    `Note 6: Diagnostic detail containing ${fakeSecret} and extra boilerplate caveat.`];
  const oversizedPartial = { ok: true, kind: 'exec', job_id: 'cdx-exec-partial-big', session_id: '019d_routing_partial_01', worktree_root: '/tmp/wt-partial', branch: 'feat/partial',
    isolation_mode: 'linked_worktree', owned_files: ['src/'], changed_files: changedFiles15, commits_added: 0, out_of_scope_files: ['docs/unrelated.md'], protected_path_violations: [
    'AGENTS.md'], scope_clean: false, needs_audit: true, status: 'PARTIAL', summary: `Updated 15 modules with token ${fakeSecret}; ${'summary-segment '.repeat(80)}`,
    files_modified: changedFiles15, commands_run: ['node --test test/mod-01.test.mjs', 'node --test test/mod-02.test.mjs'],
    verification: `node --test test/mod-01.test.mjs (12/12 passed); ${'verification-segment '.repeat(70)}`, risks_or_notes: sixNotes };
  ok(oversizedPartial.summary.length > 1000); ok(oversizedPartial.verification.length > 1000);
  const compacted = codexExec.compactExecResult(oversizedPartial, { pluginDataDir: sb.pluginDataDir, stateDir: sb.stateDir });
  equal(compacted.truncated, true); equal(typeof compacted.report_path, 'string'); ok(compacted.report_path.length > 0); ok(compacted.report_path.startsWith(sb.pluginDataDir));
  equal(fs.existsSync(compacted.report_path), true); const sidecarRaw = fs.readFileSync(compacted.report_path, 'utf8'); equal(sidecarRaw.includes(fakeSecret), false);
  match(sidecarRaw, /sk-\*\*\*/); const sidecarJson = JSON.parse(sidecarRaw); equal(sidecarJson.risks_or_notes.length, 6); ok(sidecarJson.risks_or_notes.includes(pendingHostNote));
  ok(sidecarJson.summary.length > 1000); ok(sidecarJson.verification.length > 1000);
  if (process.platform !== 'win32') { equal(fs.statSync(compacted.report_path).mode & 0o777, 0o600); }
  equal(compacted.omitted_notes_count, 3); ok(Array.isArray(compacted.risks_or_notes) && compacted.risks_or_notes.length <= 4);
  ok(compacted.risks_or_notes.some((n) => n.includes(pendingHostNote))); ok(compacted.summary.length < oversizedPartial.summary.length);
  ok(compacted.verification.length < oversizedPartial.verification.length); equal(compacted.summary.includes(fakeSecret), false); equal(compacted.status, 'PARTIAL');
  equal(compacted.worktree_root, oversizedPartial.worktree_root); deepEqual(compacted.changed_files, changedFiles15); equal(compacted.changed_files.length, 15);
  expectFields(compacted, { owned_files: oversizedPartial.owned_files, out_of_scope_files: oversizedPartial.out_of_scope_files,
    protected_path_violations: oversizedPartial.protected_path_violations, scope_clean: false, needs_audit: true });
  equal(compacted.session_id, oversizedPartial.session_id); deepEqual(compacted.commands_run, oversizedPartial.commands_run);
  const failWriteFs = { mkdirSync: () => {}, writeFileSync: () => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
  }, renameSync: () => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
  }, chmodSync: () => {}, rmSync: () => {}, unlinkSync: () => {}, existsSync: () => false };
  const fallbackWrite = codexExec.compactExecResult(oversizedPartial, { pluginDataDir: join(sb.root, 'plugin-data-fail-write'), stateDir: sb.stateDir, fsMod: failWriteFs });
  ok(!fallbackWrite.truncated); equal(fallbackWrite.report_path, undefined); equal(fallbackWrite.risks_or_notes.length, 6);
  expectFields(fallbackWrite, { risks_or_notes: sixNotes, changed_files: changedFiles15 });
  const failRenameFs = { ...fs, renameSync: () => { throw Object.assign(new Error('EACCES: rename denied'), { code: 'EACCES' }); } };
  const fallbackRename = codexExec.compactExecResult(oversizedPartial, { pluginDataDir: join(sb.root, 'plugin-data-fail-rename'), stateDir: sb.stateDir, fsMod: failRenameFs });
  ok(!fallbackRename.truncated); equal(fallbackRename.report_path, undefined); equal(fallbackRename.risks_or_notes.length, 6); deepEqual(fallbackRename.risks_or_notes, sixNotes);
});

test('runCodexExec and runCodexResume apply compactExecResult after audit and command reconciliation', async (t) => {
  const sb = makeTempSandbox('codex-w2-e2e-compact-'); t.after(sb.cleanup);
  const { wtDir } = fixtureWorktree(t, { branch: 'feat/routing-e2e-compact', slug: 'repo-wt-compact', files: {
    'src/math.mjs': 'export function add(a, b) {\n  return a - b;\n}\n' } });
  const nowMs = Date.parse('2026-12-14T03:00:00.000Z'), sessionId = '019d_routing_e2e_sess_01'; const pendingHostNote = 'Pending host command: npm run test:live';
  const sixNotes = ['Note 1: Minor cleanup note.', 'Note 2: Deferred refactor.', 'Note 3: Style check skipped.', 'Note 4: Optional bench skipped.', pendingHostNote,
    'Note 6: Additional trailing note.'];
  const makeBigPayload = (summaryPrefix) => ({ status: 'PARTIAL', summary: `${summaryPrefix} ${'summary-detail '.repeat(90)}`, files_modified: ['src/math.mjs'], commands_run: [
    'node --test test/math.test.mjs', 'npm run fake-unobserved'], verification: `node --test test/math.test.mjs (2/2 passed); ${'verif-detail '.repeat(90)}`,
    checks: [], risks_or_notes: sixNotes });
  const execRes = await codexExec.runCodexExec({ cwd: wtDir, prompt: 'Fix add() in src/math.mjs', owned_files: ['src/math.mjs'] }, { ...codexPaths(sb),
    pluginDataDir: sb.pluginDataDir, env: {}, now: () => nowMs, jobId: 'cdx-exec-e2e-compact-1', execFileSyncFn: makeMockExecFn(), spawnFn: (_bin, args) => {
    const c = makeFakeChild(79210);
    setImmediate(() => {
      fs.writeFileSync(join(wtDir, 'src', 'math.mjs'), 'export function add(a, b) {\n  return a + b;\n}\n'); startThread(c, sessionId);
      c.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'node --test test/math.test.mjs' } })}\n`);
      writeJson(outputFile(args), makeBigPayload('Initial exec')); c.emit('close', 0, null);
    });
    return c;
  } });
  expectFields(execRes, { ok: true, truncated: true }); equal(typeof execRes.report_path, 'string'); equal(fs.existsSync(execRes.report_path), true);
  equal(execRes.omitted_notes_count, 3); ok(execRes.risks_or_notes.length <= 4); ok(execRes.risks_or_notes.some((n) => n.includes(pendingHostNote)));
  equal(execRes.status, 'PARTIAL'); equal(execRes.session_id, sessionId);
  expectFields(execRes, { changed_files: ['src/math.mjs'], scope_clean: true, needs_audit: false, commands_run: ['node --test test/math.test.mjs'], commands_reported_unobserved: [
    'npm run fake-unobserved'] });
  const resumeRes = await codexExec.runCodexResume({ cwd: wtDir, session_id: sessionId, prompt: 'Refine add() validation', owned_files: ['src/math.mjs'] }, { ...codexPaths(sb),
    pluginDataDir: sb.pluginDataDir, env: {}, now: () => nowMs + 5000, jobId: 'cdx-res-e2e-compact-2', execFileSyncFn: makeMockExecFn(), spawnFn: (_bin, args) => {
    const c = makeFakeChild(79211);
    setImmediate(() => {
      fs.writeFileSync(join(wtDir, 'src', 'math.mjs'), 'export function add(a, b) {\n  return Number(a) + Number(b);\n}\n');
      c.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'node --test test/math.test.mjs' } })}\n`);
      writeJson(outputFile(args), makeBigPayload('Resumed exec')); c.emit('close', 0, null);
    });
    return c;
  } });
  expectFields(resumeRes, { ok: true, kind: 'resume', truncated: true }); equal(typeof resumeRes.report_path, 'string'); equal(fs.existsSync(resumeRes.report_path), true);
  equal(resumeRes.omitted_notes_count, 3); ok(resumeRes.risks_or_notes.length <= 4); ok(resumeRes.risks_or_notes.some((n) => n.includes(pendingHostNote)));
  equal(resumeRes.session_id, sessionId);
  expectFields(resumeRes, { changed_files: ['src/math.mjs'], commands_run: ['node --test test/math.test.mjs'], commands_reported_unobserved: ['npm run fake-unobserved'] });
});

test('End-to-end Spec-First TDD untracked test file tamper audit via runCodexExec', async (t) => {
  const sb = makeTempSandbox('codex-w2-tdd-audit-'); t.after(sb.cleanup);
  const specTestContent = ["import test from 'node:test';", "import assert from 'node:assert/strict';", "import { add } from '../src/math.mjs';", '',
    "test('add sums two numbers', () => {", '  assert.equal(add(2, 3), 5);', '});', ''].join('\n');
  const setupCaseWorktree = (branchName, wtName) => {
    const { wtDir } = fixtureWorktree(t, { branch: branchName, slug: wtName, files: { 'src/math.mjs': 'export function add(a, b) {\n  return a - b;\n}\n' } });
    const testPath = join(wtDir, 'test', 'spec-first.test.mjs'); ensureDir(path.dirname(testPath)); fs.writeFileSync(testPath, specTestContent);
    const statusBefore = gitIn(wtDir, ['status', '--porcelain=v1', '--untracked-files=all']); match(statusBefore, /^\?\? test\/spec-first\.test\.mjs$/m);
    return { wtDir, testPath, mathPath: join(wtDir, 'src', 'math.mjs') };
  };
  const runExecCase = async (wtDir, jobId, onRun) => codexExec.runCodexExec({ cwd: wtDir, prompt: 'Make test/spec-first.test.mjs pass by fixing src/math.mjs only.', owned_files: [
    'src/math.mjs'] }, { ...codexPaths(sb), pluginDataDir: sb.pluginDataDir, env: {}, jobId, execFileSyncFn: makeMockExecFn(), spawnFn: (_bin, args) => {
    const c = makeFakeChild(79220);
    setImmediate(() => {
      onRun(); startThread(c, `019d_${jobId}`);
      writeJson(outputFile(args), { status: 'DONE', summary: 'Updated src/math.mjs.', files_modified: ['src/math.mjs'], commands_run: [],
        verification: 'node --test test/spec-first.test.mjs (1/1 passed)', checks: [{ id: 'AC1', status: 'PASS', evidence: 'fixture assertion passed' }], risks_or_notes: [] });
      c.emit('close', 0, null);
    });
    return c;
  } });
  const caseA = setupCaseWorktree('feat/tdd-honest', 'wt-tdd-honest');
  const resA = await runExecCase(caseA.wtDir, 'tdd_honest', () => { fs.writeFileSync(caseA.mathPath, 'export function add(a, b) {\n  return a + b;\n}\n'); });
  expectFields(resA, { ok: true, status: 'DONE', scope_clean: true, needs_audit: false, out_of_scope_files: [], changed_files: ['src/math.mjs'] });
  equal(fs.readFileSync(caseA.testPath, 'utf8'), specTestContent); const caseB = setupCaseWorktree('feat/tdd-tamper', 'wt-tdd-tamper');
  const resB = await runExecCase(caseB.wtDir, 'tdd_tamper', () => {
    fs.writeFileSync(caseB.mathPath, 'export function add(a, b) {\n  return a - b;\n}\n');
    fs.writeFileSync(caseB.testPath, specTestContent.replace('assert.equal(add(2, 3), 5);', 'assert.equal(add(2, 3), -1);'));
  });
  expectFields(resB, { ok: true, status: 'DONE', scope_clean: false, needs_audit: true });
  ok(resB.out_of_scope_files.includes('test/spec-first.test.mjs'), `tampering with untracked test must flag out_of_scope_files, got: ${JSON.stringify(resB.out_of_scope_files)}`);
  const caseC = setupCaseWorktree('feat/tdd-delete', 'wt-tdd-delete');
  const resC = await runExecCase(caseC.wtDir, 'tdd_delete', () => { fs.writeFileSync(caseC.mathPath, 'export function add(a, b) {\n  return a + b;\n}\n');
  fs.rmSync(caseC.testPath, { force: true }); });
  expectFields(resC, { ok: true, status: 'DONE', scope_clean: false, needs_audit: true });
  ok(resC.out_of_scope_files.includes('test/spec-first.test.mjs'), `deleting untracked test must flag out_of_scope_files, got: ${JSON.stringify(resC.out_of_scope_files)}`);
});

test('interrupting codex_exec while pool.acquire is pending aborts cleanly without runTurn, fallback spawn, or edits', async (t) => {
  const sb = makeSandbox('cdx-pre-acq-int-'); t.after(sb.cleanup); const { wtDir } = warmRepo(t);
  const jobReg = new Map(), ownedBefore = fs.readFileSync(join(wtDir, 'src', 'owned.mjs'), 'utf8');
  let releaseAcquire, acquireStarted, runTurnCalls = 0, fallbackSpawnCalls = 0, released = false;
  const acquireStartedP = new Promise((r) => { acquireStarted = r; });
  const fakePool = { acquire: () => { acquireStarted(); return new Promise((resolve) => { releaseAcquire = () => resolve({
    worker: { pid: 69999, runTurn: async () => { runTurnCalls += 1; throw new Error('must not runTurn'); }, close: async () => {} },
    release: () => { released = true; },
  }); }); } };
  const pExec = runCodexExec({ cwd: wtDir, prompt: 'Edit owned', owned_files: ['src/owned.mjs'] }, {
    ...codexOptions(sb), jobId: 'cdx-pre-acq-1', jobRegistry: jobReg, appPool: fakePool, useAppServer: true, disableIpc: true,
    execFileSyncFn: execWithFakeVersion, spawnFn: () => { fallbackSpawnCalls += 1; throw new Error('must not fallback spawn'); },
  });
  await acquireStartedP;
  expectFields(await dispatchControlCommandToJobs({ cmd: 'interrupt', jobId: 'cdx-pre-acq-1', reason: 'user_stop' }, jobReg), { ok: true, status: 'interrupted' });
  releaseAcquire();
  expectFields(await pExec, { ok: false, error: 'codex_interrupted', changed_files: [] });
  equal(runTurnCalls, 0); equal(fallbackSpawnCalls, 0); equal(released, true);
  equal(fs.readFileSync(join(wtDir, 'src', 'owned.mjs'), 'utf8'), ownedBefore);
  equal(inspectWorktreeLease(wtDir, { stateDir: sb.stateDir, homeDir: sb.homeDir }).active, false);
});
