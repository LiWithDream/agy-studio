import { deepEqual, ok, equal, match } from 'node:assert/strict';
import fs, { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { collectResumeState } from '../../core/daemon/services/resume-detector.mjs';
import { makeTempDir as fixtureDir } from '../helpers/tmp.mjs';
import { encodeField, encodeLenField as pbBytes, createTrajectoryDb } from '../helpers/sqlite-proto.mjs';
import { git } from '../helpers/git.mjs';

const ensureDir = dir => fs.mkdirSync(dir, { recursive: true });
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
function expectFields(actual, expected) { for (const [key, value] of Object.entries(expected)) deepEqual(actual[key], value, key); }
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const importRepo = (rel) => import(pathToFileURL(join(REPO, rel)).href);
function initTempGitRepo(parentDir, name = 'repo') {
  const repoDir = join(parentDir, name); ensureDir(repoDir); git(repoDir, ['init', '-b', 'main']); git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'user.name', 'Test User']); fs.writeFileSync(join(repoDir, 'README.md'), '# temp repo\n'); git(repoDir, ['add', 'README.md']);
  git(repoDir, ['commit', '-m', 'init']);
  return fs.realpathSync.native(repoDir);
}
const encodeProtoFieldTest = (field, value) => encodeField(field, typeof value === 'number' ? 0 : 2, value);
function encodeToolMetadata(toolName) { return encodeProtoFieldTest(4, encodeProtoFieldTest(2, toolName)); }
function encodePlannerPayload({ stopReason = 2, toolCalls = 0 } = {}) {
  const parts = [encodeProtoFieldTest(12, stopReason)];
  for (let i = 0; i < toolCalls; i++) { parts.push(encodeProtoFieldTest(7, encodeProtoFieldTest(2, `tool_${i}`))); }
  return encodeProtoFieldTest(20, Buffer.concat(parts));
}

function encodeExecMetadata(terminationReason, lastStepIdx) { return Buffer.concat([encodeProtoFieldTest(1, terminationReason), encodeProtoFieldTest(3,
  lastStepIdx)]); }
function encodeRawSummaryTermReason(terminationReason) { return encodeProtoFieldTest(28, terminationReason); }
function encodeUserInputPayload({ text = '', slashCmd = '', extraText = '', extraScopeField = 0 } = {}) {
  const uiParts = [];
  if (text) uiParts.push(encodeProtoFieldTest(2, text));
  if (slashCmd) {
    uiParts.push(encodeProtoFieldTest(3, encodeProtoFieldTest(2, encodeProtoFieldTest(27, encodeProtoFieldTest(1, encodeProtoFieldTest(1, slashCmd))))));
  }
  if (extraText) { uiParts.push(encodeProtoFieldTest(3, encodeProtoFieldTest(1, extraText))); }
  if (extraScopeField) {
    uiParts.push(encodeProtoFieldTest(3, encodeProtoFieldTest(2, encodeProtoFieldTest(extraScopeField, encodeProtoFieldTest(1, 'scope')))));
  }
  return encodeProtoFieldTest(19, Buffer.concat(uiParts));
}

function setupResumeFixtureDir(prefix = 'agy-resume-suite-') {
  const root = fixtureDir(prefix), convDir = join(root, 'conversations');
  const sumDbPath = join(root, 'conversation_summaries.db'); mkdirSync(convDir, { recursive: true });
  return { root, convDir, sumDbPath };
}

function writeConvDb(convDir, cid, steps, executorMetadata = []) { return createTrajectoryDb(join(convDir, cid + '.db'), { steps, executorMetadata }); }
function writeSummariesDb(sumDbPath, rows) {
  const db = new DatabaseSync(sumDbPath);
  db.exec('CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT DEFAULT "", status TEXT DEFAULT "", not_fully_idle INTEGER DEFAULT 0, killed INTEGER DEFAULT 0, step_count INTEGER DEFAULT 0, raw_summary BLOB);');
  const ins = db.prepare('INSERT OR REPLACE INTO conversation_summaries (conversation_id, parent_conversation_id, status, not_fully_idle, killed, step_count, raw_summary) VALUES (?, ?, ?, ?, ?, ?, ?);');
  for (const r of rows) {
    ins.run(r.cid, r.parentCid ?? '', r.status ?? 'CASCADE_RUN_STATUS_IDLE', r.notFullyIdle ? 1 : 0, r.killed ? 1 : 0, r.stepCount ?? 0,
      r.rawSummary ?? Buffer.alloc(0));
  }
  db.close();
}

test('CDP injectNow refuses to lock injectedBundleHash on failed eval and applies exponential backoff until expiry or bundle hash change', async () => {
  const daemon = await importRepo('core/daemon.mjs');
  const { runtimeState, targetThemeModes } = await importRepo('core/daemon/env.mjs');
  const { getBundleHash } = await importRepo('core/daemon/prefs-bundle.mjs');
  const realWS = globalThis.WebSocket, realWarn = console.warn, prevInjected = runtimeState.onHostTargetInjected;
  daemon.rebuildBundleIfNeeded(); daemon.attachedTargets.clear(); daemon.skippedNonHostTargets.clear();
  let fakeNow = 100_000;
  let fakeBundleHash = getBundleHash() || 'bundle-hash-v1';
  let injectEvalAttempt = 0;
  let injectedCallbacks = 0;
  let warnLogs = [];
  let mode = 'exception';
  class FlakyInjectSocket extends EventTarget {
    static OPEN = 1;
    constructor() { super(); this.readyState = 1; queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
    emitEvent(method, params) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ method, params }) })); }
    send(raw) {
      const { id, method, params } = JSON.parse(raw);
      const replyRaw = (payload) => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, ...payload }) }));
      queueMicrotask(() => {
        if (method === 'Page.getFrameTree') { replyRaw({ result: { frameTree: { frame: { id: 'f-main' } } } }); } else if (method === 'Runtime.enable') {
          this.emitEvent('Runtime.executionContextCreated', { context: { id: 42, origin: 'https://127.0.0.1:60000', auxData: { frameId: 'f-main',
            isDefault: true } } });
          replyRaw({ result: {} });
        } else if (method === 'Runtime.evaluate' && String(params.expression).includes("return 'swarm'")) { replyRaw({ result: { result: { value: 'host' } } });
        } else if (method === 'Runtime.evaluate' && String(params.expression).startsWith('Boolean(document.getElementById("ag-custom-fonts"))')) { replyRaw({
          result: { result: { value: true } } });
        } else if (method === 'Runtime.evaluate' && (params.expression === 'window.__ag_watched_cascade_id || ""' || String(params.expression).startsWith(
          'window.__agyStudio?.renderMetrics'))) { replyRaw({ result: { result: { value: '' } } }); } else if (method === 'Runtime.evaluate') {
          injectEvalAttempt += 1;
          if (mode === 'exception') {
            replyRaw({ result: { result: { type: 'object' }, exceptionDetails: { text: 'Uncaught ReferenceError' } } });
          } else if (mode === 'cdp_error') { replyRaw({ error: { code: -32000, message: 'Cannot find context with specified id' } });
          } else { replyRaw({ result: { result: { value: 'dark' } } }); }
        } else { replyRaw({ result: {} }); }
      });
    }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
  }
  try {
    globalThis.WebSocket = FlakyInjectSocket; console.warn = (...args) => { warnLogs.push(args.join(' ')); };
    runtimeState.onHostTargetInjected = () => { injectedCallbacks += 1; };
    const fakePage = { id: 'flaky-cdp-target', type: 'page', url: 'https://127.0.0.1:60000/c/11111111-1111-1111-1111-111111111111',
      webSocketDebuggerUrl: 'ws://127.0.0.1:60000/devtools/page/flaky-cdp-target' };
    await daemon.attachTarget(fakePage, { channel: 'test', portFile: '', fallbackPort: 0, conversationsDir: os.tmpdir() }, { now: () => fakeNow,
      getBundleHash: () => fakeBundleHash });
    const entry = daemon.attachedTargets.get(fakePage.id); ok(entry); equal(injectEvalAttempt, 1);
    expectFields(entry, { injectedBundleHash: '', injectFailCount: 1 }); equal(entry.nextInjectRetryAt, fakeNow + 1000); equal(warnLogs.length, 1);
    equal(injectedCallbacks, 0); fakeNow += 500; await entry.checkAndInject(false); equal(injectEvalAttempt, 1); fakeNow += 500; mode = 'cdp_error';
    await entry.checkAndInject(false); equal(injectEvalAttempt, 2); expectFields(entry, { injectedBundleHash: '', injectFailCount: 2 });
    equal(entry.nextInjectRetryAt, fakeNow + 2000); equal(warnLogs.length, 1); equal(injectedCallbacks, 0);
    const expectedDelays = [4000, 8000, 16000, 32000, 60000, 60000];
    for (const expectedDelay of expectedDelays) {
      fakeNow = entry.nextInjectRetryAt - 1;
      const beforeSkip = injectEvalAttempt; await entry.checkAndInject(false); equal(injectEvalAttempt, beforeSkip); fakeNow = entry.nextInjectRetryAt;
      await entry.checkAndInject(false); equal(injectEvalAttempt, beforeSkip + 1);
      equal(entry.nextInjectRetryAt, fakeNow + expectedDelay, `backoff delay must equal ${expectedDelay}ms`);
    }
    equal(warnLogs.length, 1); fakeNow += 10; fakeBundleHash = `${fakeBundleHash}-v2`; mode = 'ok'; await entry.checkAndInject(false); equal(injectEvalAttempt, 9);
    equal(entry.injectedBundleHash, fakeBundleHash); expectFields(entry, { injectFailCount: 0, nextInjectRetryAt: 0 });
    equal(targetThemeModes.get(fakePage.id), 'dark'); equal(injectedCallbacks, 1); mode = 'exception'; await entry.checkAndInject(true);
    equal(injectEvalAttempt, 10); expectFields(entry, { injectedBundleHash: '', injectFailCount: 1 }); equal(entry.nextInjectRetryAt, fakeNow + 1000);
    equal(warnLogs.length, 2); mode = 'ok'; await entry.checkAndInject(false); equal(injectEvalAttempt, 10); fakeNow += 1000; await entry.checkAndInject(false);
    equal(injectEvalAttempt, 11); equal(entry.injectedBundleHash, fakeBundleHash); expectFields(entry, { injectFailCount: 0, nextInjectRetryAt: 0 });
    equal(injectedCallbacks, 2);
  } finally {
    console.warn = realWarn; runtimeState.onHostTargetInjected = prevInjected;
    for (const [, e] of daemon.attachedTargets.entries()) { try { e.ws.close(); } catch {} }
    daemon.attachedTargets.clear(); targetThemeModes.clear(); globalThis.WebSocket = realWS;
  }
});

test('createMilestoneHandoff honors hermetic preferRendererLaunch & explicit empty lsAddress/csrfToken overrides', async () => {
  const { createMilestoneHandoff } = await importRepo('core/daemon/services/memory-rules-service.mjs');
  const tmpDir = fixtureDir('agy-hardening-f2-');
  try {
    const stateDir = join(tmpDir, 'state'), brainDir = join(tmpDir, 'brain');
    const conversationsDir = join(tmpDir, 'conversations'), pluginDataDir = join(tmpDir, 'plugin_data', 'maga-anchors');
    ensureDir(stateDir); ensureDir(brainDir); ensureDir(conversationsDir); ensureDir(join(pluginDataDir, 'sessions'));
    const cid = '22222222-3333-4444-5555-666666666666';
    fs.writeFileSync(join(pluginDataDir, 'sessions', `${cid}.md`), '<!-- repo: none -->\n- [veto] Never leak live LS credentials during unit tests\n');
    const logsDir = join(brainDir, cid, '.system_generated', 'logs'); ensureDir(logsDir);
    const txPath = join(logsDir, 'transcript_full.jsonl');
    const lines = [JSON.stringify({ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Harden hermetic handoff isolation.' }), JSON.stringify({
      step_index: 2, source: 'SYSTEM', type: 'CHECKPOINT', step_type: 23, status: 'DONE', content: '# Checkpoint 1\nVerified isolation invariants.' })];
    fs.writeFileSync(txPath, `${lines.join('\n')}\n`);
    let liveFetchAttempted = false;
    const handoffRes = await createMilestoneHandoff({ userInitiated: true, cascadeId: cid, preferRendererLaunch: true, nextStep: 'Verify serialization' }, {
      stateDir, brainDir, conversationsDir, pluginDataDir, lsAddress: '', csrfToken: '', fetchImpl: async () => {
      liveFetchAttempted = true;
      throw new Error('hermetic test must never hit live Antigravity ConversationService');
    } });
    expectFields(handoffRes, { ok: true, mode: 'prompt_ready', compactionCount: 1 }); match(handoffRes.handoffPrompt, /Never leak live LS credentials/);
    equal(liveFetchAttempted, false);
    const prevEnvLs = process.env.ANTIGRAVITY_LS_ADDRESS, prevEnvCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
    try {
      process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:59998'; process.env.ANTIGRAVITY_CSRF_TOKEN = 'env-leak-sentinel';
      const noFallbackRes = await createMilestoneHandoff({ userInitiated: true, cascadeId: cid, nextStep: 'Verify explicit empty lsAddress override' }, { stateDir,
        brainDir, conversationsDir, pluginDataDir, lsAddress: '', csrfToken: '',
        fetchImpl: async () => { throw new Error('explicit empty lsAddress must prevent env fallback'); } });
      expectFields(noFallbackRes, { ok: true, mode: 'prompt_ready' });
    } finally {
      if (prevEnvLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS; else process.env.ANTIGRAVITY_LS_ADDRESS = prevEnvLs;
      if (prevEnvCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN; else process.env.ANTIGRAVITY_CSRF_TOKEN = prevEnvCsrf;
    }
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
});

test('locked RMW on pins.json and projects-registry.json prevents concurrent lost updates', async () => {
  const { setConversationWorktreeBindingAsync } = await importRepo('core/daemon/worktrees.mjs');
  const { recordManagedProjectDir, deleteProjectScheduledTask } = await importRepo('core/daemon/projects.mjs');
  const { withFileLockAsync } = await importRepo('core/shared/git-paths.mjs');
  const tmpDir = fixtureDir('agy-hardening-f3-');
  try {
    const repo = initTempGitRepo(tmpDir, 'main-repo'), wtA = join(tmpDir, 'wt-a'), wtB = join(tmpDir, 'wt-b');
    git(repo, ['worktree', 'add', '-b', 'feat/a', wtA, 'main']); git(repo, ['worktree', 'add', '-b', 'feat/b', wtB, 'main']);
    const convWtDir = join(tmpDir, 'conv-worktrees'), pinsFile = join(convWtDir, 'pins.json');
    const [r1, r2, r3] = await Promise.all([setConversationWorktreeBindingAsync(repo, 'cid-lock-0001', wtA, { convWtDir }), setConversationWorktreeBindingAsync(
      repo, 'cid-lock-0002', wtB, { convWtDir }), setConversationWorktreeBindingAsync(repo, 'cid-lock-0003', wtA, { convWtDir })]);
    equal(r1.ok, true); equal(r2.ok, true); equal(r3.ok, true);
    const savedPins = readJson(pinsFile).pins; deepEqual(Object.keys(savedPins).sort(), ['cid-lock-0001', 'cid-lock-0002', 'cid-lock-0003']);
    equal(fs.existsSync(`${pinsFile}.lock`), false);
    let releasePinLock;
    const pinLockHeld = new Promise((resolve) => { releasePinLock = resolve; });
    const order = [];
    const holder = withFileLockAsync(pinsFile, async () => { order.push('lock:held'); await pinLockHeld; order.push('lock:release'); });
    await new Promise((r) => setTimeout(r, 20));
    const unpinPromise = setConversationWorktreeBindingAsync(repo, 'cid-lock-0002', '', { convWtDir }).then((res) => { order.push('unpin:done'); return res; });
    await new Promise((r) => setTimeout(r, 35)); deepEqual(order, ['lock:held']); releasePinLock();
    const [, unpinRes] = await Promise.all([holder, unpinPromise]); equal(unpinRes.ok, true); deepEqual(order, ['lock:held', 'lock:release', 'unpin:done']);
    const afterUnpin = readJson(pinsFile).pins; deepEqual(Object.keys(afterUnpin).sort(), ['cid-lock-0001', 'cid-lock-0003']);
    const regFile = join(tmpDir, 'projects-registry.json');
    const a1 = recordManagedProjectDir('C:\\Work\\ProjectOne', true, regFile, { platform: 'win32' });
    const a2 = recordManagedProjectDir('c:\\work\\projectone', true, regFile, { platform: 'win32' });
    const a3 = recordManagedProjectDir('C:\\Work\\ProjectTwo', true, regFile, { platform: 'win32' }); equal(a1.ok, true); equal(a2.ok, true); equal(a3.ok, true);
    equal(readJson(regFile).dirs.length, 2);
    const rmOne = recordManagedProjectDir('c:\\WORK\\projectone', false, regFile, { platform: 'win32' }); equal(rmOne.ok, true);
    deepEqual(readJson(regFile).dirs, ['C:\\Work\\ProjectTwo']);
    const lockPath = `${regFile}.lock`; fs.writeFileSync(lockPath, '99999:1\n');
    const oldTime = new Date(Date.now() - 60_000); fs.utimesSync(lockPath, oldTime, oldTime);
    const rmTwo = recordManagedProjectDir('C:\\Work\\ProjectTwo', false, regFile, { platform: 'win32' }); equal(rmTwo.ok, true);
    equal(fs.existsSync(regFile), false); equal(fs.existsSync(lockPath), false);
    const projDir = join(tmpDir, 'sched-proj'), sidecarsDir = join(tmpDir, 'sidecars'); ensureDir(join(projDir, '.anti-claude')); ensureDir(sidecarsDir);
    recordManagedProjectDir(projDir, true, regFile);
    writeJson(join(projDir, '.anti-claude', 'project-context.json'), { schema: 2, scheduledTasks: [{ id: 'task-1', name: 't1', sidecarId: '' }] });
    deleteProjectScheduledTask({ dirPath: projDir, taskId: 'task-1' }, { sidecarsDir, registryFile: regFile }); equal(fs.existsSync(regFile), false);
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
});

test('removeRepoWorktreeAsync prunes stale pins.json & conv-worktrees/<cid>.json while keeping active bindings intact', async () => {
  const { removeRepoWorktreeAsync } = await importRepo('core/daemon/worktrees.mjs');
  const { findGitRootsNoSpawn } = await importRepo('core/shared/git-paths.mjs');
  const tmpDir = fixtureDir('agy-hardening-f4-');
  try {
    const repo = initTempGitRepo(tmpDir, 'main-repo'), wtOrphan = join(tmpDir, 'wt-orphan');
    const wtKeep = join(tmpDir, 'wt-keep'); git(repo, ['worktree', 'add', '-b', 'feat/merged-orphan', wtOrphan, 'main']);
    git(repo, ['worktree', 'add', '-b', 'feat/keep-active', wtKeep, 'main']);
    const wtOrphanReal = fs.realpathSync.native(wtOrphan), wtKeepReal = fs.realpathSync.native(wtKeep);
    const stateDir = join(tmpDir, 'state'), nativeProjectsDir = join(stateDir, 'native-projects');
    const convWtDir = join(stateDir, 'conv-worktrees'); ensureDir(nativeProjectsDir); ensureDir(convWtDir);
    writeJson(join(nativeProjectsDir, 'proj-1.json'), { id: 'proj-1', name: 'Alpha Repo', folderUris: [pathToFileURL(repo).href] });
    writeJson(join(convWtDir, 'pins.json'), { schema: 1, pins: { 'cid-orphan-pin': { worktreePath: wtOrphan, branch: 'feat/merged-orphan', repoRoot: repo,
      updatedAt: 1000 }, 'cid-keep-pin': { worktreePath: wtKeepReal, branch: 'feat/keep-active', repoRoot: repo, updatedAt: 1000 } } });
    writeJson(join(convWtDir, 'cid-orphan-hook.json'), { worktreePath: wtOrphanReal, branch: 'feat/merged-orphan', repoRoot: repo, updatedAt: 1000 });
    writeJson(join(convWtDir, 'cid-keep-hook.json'), { worktreePath: wtKeepReal, branch: 'feat/keep-active', repoRoot: repo, updatedAt: 1000 });
    const rmRes = await removeRepoWorktreeAsync(repo, { worktreePath: wtOrphanReal, deleteBranch: false, nativeProjectsDir, convWtDir });
    equal(rmRes.ok, true, `expected removeRepoWorktreeAsync ok, got: ${JSON.stringify(rmRes)}`); equal(fs.existsSync(wtOrphanReal), false);
    const pinsAfter = readJson(join(convWtDir, 'pins.json')).pins; equal(pinsAfter['cid-orphan-pin'], undefined); ok(pinsAfter['cid-keep-pin']);
    equal(fs.existsSync(join(convWtDir, 'cid-orphan-hook.json')), false); equal(fs.existsSync(join(convWtDir, 'cid-keep-hook.json')), true);
    const roots = findGitRootsNoSpawn(wtKeepReal); equal(roots?.mainRoot, repo); equal(roots?.isLinkedWorktree, true);
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
});

test('UNC-safe withReadOnlySqlite, mtime-keyed positive/negative subagent cache, and Windows case-insensitive path comparisons', async () => {
  const { getDatabaseSync, isUncOrWslSqlitePath, isWinNonAsciiSqlitePath, needsTempCopyForSqlite, withReadOnlySqlite } = await importRepo(
    'core/shared/sqlite.mjs');
  const DatabaseSync = getDatabaseSync();
  const { clearSubagentDbCache, isSubagentConversationFromDb } = await importRepo('core/daemon/services/opus-gate-service.mjs');
  const { verifyLiveScheduleStepDecoder } = await importRepo('core/daemon/services/auto-compact-service.mjs');
  const { isRevealPathAuthorized } = await importRepo('core/daemon/rpc/domains/host.mjs');
  const { isPathInsideDir, normalizePathForCompare } = await importRepo('core/daemon/projects.mjs');
  const { collectSubagentMetrics, readConversationSummaryLiveness, resetSubagentMetricsCache } = await importRepo('core/daemon/services/subagent-metrics.mjs');
  const { resetBackgroundTaskStatusCache } = await importRepo('core/daemon/services/bg-task-status.mjs');
  for (const [input, expected] of [['\\\\wsl$\\Ubuntu\\home\\dev\\a.db', true], ['//server/share/a.db', true], ['/mnt/c/Users/dev/a.db', true], [
    'C:\\Users\\dev\\a.db', false]]) equal(isUncOrWslSqlitePath(input), expected);
  equal(isWinNonAsciiSqlitePath('C:\\Users\\测试用户\\a.db', 'win32'), true); equal(isWinNonAsciiSqlitePath('C:\\Users\\dev\\a.db', 'win32'), false);
  equal(isWinNonAsciiSqlitePath('C:\\Users\\测试用户\\a.db', 'darwin'), false);
  equal(needsTempCopyForSqlite('\\\\wsl$\\Ubuntu\\home\\dev\\a.db', { platform: 'win32' }), true); equal(needsTempCopyForSqlite('/mnt/c/Users/dev/a.db'), true);
  equal(needsTempCopyForSqlite('C:\\Users\\测试用户\\a.db', { platform: 'win32' }), false);
  equal(needsTempCopyForSqlite('C:\\Users\\dev\\a.db', { platform: 'win32' }), false);
  const tmpDir = fixtureDir('agy-hardening-f5-'), sqliteTmpDir = join(tmpDir, 'sq-tmp'); ensureDir(sqliteTmpDir);
  try {
    if (DatabaseSync) {
      const walDbPath = join(tmpDir, 'wal-sample.db'), writer = new DatabaseSync(walDbPath);
      try {
        writer.exec("PRAGMA journal_mode = WAL; CREATE TABLE kv (k TEXT, v TEXT); INSERT INTO kv VALUES ('x', 'wal_live');");
        const val = withReadOnlySqlite(walDbPath, (db) => db.prepare("SELECT v FROM kv WHERE k = 'x'").get()?.v, { forceTempCopy: true, tmpDir: sqliteTmpDir });
        equal(val, 'wal_live'); deepEqual(fs.readdirSync(sqliteTmpDir), []);
      } finally { writer.close(); }
      clearSubagentDbCache();
      const convDir = join(tmpDir, 'conversations'); ensureDir(convDir);
      const cid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', convDbPath = join(convDir, `${cid}.db`);
      let openCount = 0;
      class CountingDatabaseSync extends DatabaseSync { constructor(...args) { openCount += 1; super(...args); } }
      const initDb = new DatabaseSync(convDbPath); initDb.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)');
      initDb.close();
      equal(isSubagentConversationFromDb(cid, { conversationsDir: convDir, DatabaseSyncImpl: CountingDatabaseSync }), false);
      equal(openCount, 1);
      equal(isSubagentConversationFromDb(cid, { conversationsDir: convDir, DatabaseSyncImpl: CountingDatabaseSync }), false);
      equal(openCount, 1);
      const mutDb = new DatabaseSync(convDbPath); mutDb.exec('CREATE TABLE trajectory_metadata_blob (data BLOB)');
      const blob = pbBytes(5, 'parent-cid-0001'); mutDb.prepare('INSERT INTO trajectory_metadata_blob (data) VALUES (?)').run(blob); mutDb.close();
      const bumped = new Date(Date.now() + 2000); fs.utimesSync(convDbPath, bumped, bumped);
      equal(isSubagentConversationFromDb(cid, { conversationsDir: convDir, DatabaseSyncImpl: CountingDatabaseSync }), true);
      equal(openCount, 2);
      equal(isSubagentConversationFromDb(cid, { conversationsDir: convDir, DatabaseSyncImpl: CountingDatabaseSync }), true);
      equal(openCount, 2);
      const stepDbPath = join(convDir, '11111111-2222-3333-4444-555555555555.db'), stepDb = new DatabaseSync(stepDbPath);
      try {
        stepDb.exec('PRAGMA journal_mode = WAL; CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)');
        const toolPayload = pbBytes(5, pbBytes(4, pbBytes(2, 'schedule')));
        stepDb.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (1, 132, ?)').run(toolPayload);
        const decRes = verifyLiveScheduleStepDecoder(convDir); expectFields(decRes, { status: 'verified', scheduleRows: 1 });
      } finally { stepDb.close(); }
      resetSubagentMetricsCache(); resetBackgroundTaskStatusCache();
      const subCid = '33333333-4444-4444-8444-555555555555', subDbPath = join(convDir, `${subCid}.db`);
      const sumDbPath = join(tmpDir, 'conversation_summaries.db'), brainDir = join(tmpDir, 'brain');
      const tasksDir = join(brainDir, subCid, '.system_generated', 'tasks'); ensureDir(tasksDir);
      const subWriter = new DatabaseSync(subDbPath);
      try {
        subWriter.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB)');
        const cmdMeta = pbBytes(4, Buffer.concat([pbBytes(2, 'run_command'), pbBytes(3, JSON.stringify({ CommandLine: 'npm test',
          NotificationTimeoutSeconds: 180 }))]));
        subWriter.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (1, 132, 2, ?, NULL)').run(cmdMeta);
        subWriter.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (2, 15, 3, NULL, NULL)').run();
      } finally { subWriter.close(); }
      const sumWriter = new DatabaseSync(sumDbPath);
      try {
        sumWriter.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, status TEXT, not_fully_idle INTEGER, killed INTEGER)');
        sumWriter.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run(subCid, 'CASCADE_RUN_STATUS_RUNNING', 1, 0);
      } finally { sumWriter.close(); }
      const baseNow = 1_780_000_000_000; fs.utimesSync(subDbPath, new Date(baseNow - 20_000), new Date(baseNow - 20_000));
      const taskLogPath = join(tasksDir, 'task-1.log'); fs.writeFileSync(taskLogPath, 'tick 1\n');
      fs.utimesSync(taskLogPath, new Date(baseNow - 5_000), new Date(baseNow - 5_000));
      const subOpens = [];
      class SubCountingDb extends DatabaseSync { constructor(loc, opts) { subOpens.push(String(loc)); super(loc, opts); } }
      const m1 = collectSubagentMetrics({ cascadeId: subCid }, { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: baseNow,
        DatabaseSyncImpl: SubCountingDb });
      expectFields(m1, { ok: true, state: 'bg-running', silentMs: 5_000 });
      const opensAfterCold = subOpens.length; ok(opensAfterCold > 0);
      const m2 = collectSubagentMetrics({ cascadeId: subCid }, { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: baseNow + 200_000,
        DatabaseSyncImpl: SubCountingDb });
      expectFields(m2, { state: 'stale', silentMs: 205_000 }); equal(subOpens.length, opensAfterCold); fs.writeFileSync(taskLogPath, 'tick 2\n');
      fs.utimesSync(taskLogPath, new Date(baseNow + 201_000), new Date(baseNow + 201_000));
      const m3 = collectSubagentMetrics({ cascadeId: subCid }, { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: baseNow + 202_000,
        DatabaseSyncImpl: SubCountingDb });
      expectFields(m3, { state: 'bg-running', silentMs: 1_000 }); equal(subOpens.length, opensAfterCold);
      const sumUpdater = new DatabaseSync(sumDbPath);
      try { sumUpdater.prepare('UPDATE conversation_summaries SET killed = 1 WHERE conversation_id = ?').run(subCid); } finally { sumUpdater.close(); }
      const futureSum = new Date(Date.now() + 2000); fs.utimesSync(sumDbPath, futureSum, futureSum);
      const m4 = collectSubagentMetrics({ cascadeId: subCid }, { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: baseNow + 204_000,
        DatabaseSyncImpl: SubCountingDb });
      expectFields(m4, { state: 'done', activeBgCount: 0 }); equal(subOpens.length, opensAfterCold + 1); match(subOpens.at(-1), /conversation_summaries\.db/);
      const livenessHit = readConversationSummaryLiveness(subCid, sumDbPath, { DatabaseSyncImpl: SubCountingDb }); equal(livenessHit.killed, true);
      equal(subOpens.length, opensAfterCold + 1); resetSubagentMetricsCache(); resetBackgroundTaskStatusCache();
    }
    equal(normalizePathForCompare('C:\\Users\\Alice\\Repo', 'win32'), normalizePathForCompare('c:\\users\\alice\\repo', 'win32'));
    equal(isPathInsideDir('C:\\Users\\Alice\\Repo', 'c:\\users\\alice\\repo\\src\\app.mjs', { platform: 'win32' }), true);
    equal(isPathInsideDir('C:\\Users\\Alice\\Repo', 'C:\\Users\\Alice\\RepoOther\\app.mjs', { platform: 'win32' }), false);
    equal(isRevealPathAuthorized('c:\\users\\alice\\.gemini\\agents.md', { globalAgentsMd: 'C:\\Users\\Alice\\.gemini\\AGENTS.md', allowedRoots: [
      'C:\\Work\\ProjectA'], platform: 'win32' }), true);
    equal(isRevealPathAuthorized('c:\\work\\projecta', { globalAgentsMd: 'C:\\Users\\Alice\\.gemini\\AGENTS.md', allowedRoots: ['C:\\Work\\ProjectA'],
      platform: 'win32' }), true);
    equal(isRevealPathAuthorized('c:\\work\\projecta\\docs\\spec.md', { globalAgentsMd: 'C:\\Users\\Alice\\.gemini\\AGENTS.md', allowedRoots: [
      'C:\\Work\\ProjectA'], platform: 'win32' }), true);
    equal(isRevealPathAuthorized('C:\\Windows\\System32\\cmd.exe', { globalAgentsMd: 'C:\\Users\\Alice\\.gemini\\AGENTS.md', allowedRoots: ['C:\\Work\\ProjectA'],
      platform: 'win32' }), false);
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
});

test('host contracts baseline bumped to 2.41.1 and retired dispatch.race_serial_launch removed', async () => {
  const { HOST_CONTRACTS, VERIFIED_HOST_BASELINES, isHostVersionAboveBaseline } = await importRepo('studio/host/contracts.mjs');
  equal(VERIFIED_HOST_BASELINES.latestVerifiedVersion, '2.41.1');
  for (const [input, expected] of [['2.41.1', false], ['2.41.2', true], ['2.42.0', true]]) equal(isHostVersionAboveBaseline(input), expected);
  equal(HOST_CONTRACTS.some((c) => c.id === 'dispatch.race_serial_launch'), false); equal(HOST_CONTRACTS.length, 15);
});

test('resume-detector reads idle SQLite DB with immutable=1 and leaves zero WAL/SHM sidecars', () => {
  const dir = fixtureDir('agy-resume-det-'), cid = 'conv_immutable_test_01', dbPath = join(dir, `${cid}.db`);
  try {
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, error_details BLOB);');
    db.exec("INSERT INTO steps (idx, step_type, status, error_details) VALUES (1, 132, 3, X'');"); db.close();
    const res = collectResumeState({ cascadeId: cid }, { conversationsDir: dir }); expectFields(res, { ok: true, interrupted: true, reason: 'mid_tool' });
    equal(existsSync(`${dbPath}-wal`), false); equal(existsSync(`${dbPath}-shm`), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('readConversationUsageRecord and parseConversationMetrics discover Opus swarm descendants via SQLite lineage', async () => {
  const { readConversationUsage, readConversationUsageRecord } = await import('../../core/daemon/services/usage-reader.mjs');
  const { parseConversationMetrics, closeLineageWatcher } = await import('../../core/daemon/metrics-db.mjs');
  const pbInt = (field, n) => encodeField(field, 0, n);
  const makeGenBlob = ({ uncached, output, cacheRead, model, responseId, epochSec }) => {
    const usage = Buffer.concat([pbInt(2, uncached), pbInt(3, output), pbInt(5, cacheRead), pbInt(6, 1), pbBytes(11, responseId)]);
    const chatStart = Buffer.concat([pbBytes(4, pbInt(1, epochSec)), pbBytes(10, pbInt(4, 200000))]);
    const chat = Buffer.concat([pbBytes(4, usage), pbBytes(9, chatStart), pbBytes(11, pbInt(1, 1)), pbBytes(12, pbInt(1, 1)), pbBytes(21, model)]);
    return pbBytes(1, chat);
  };
  const rootDir = fixtureDir('maga-opus-db-');
  try {
    const convDir = join(rootDir, 'conversations'), parentId = '11111111-1111-4111-8111-111111111111';
    const opusChildId = 'ffffffff-2222-4222-8222-222222222222', sumDbPath = join(rootDir, 'conversation_summaries.db');
    const fsMod = await import('node:fs'); fsMod.mkdirSync(convDir, { recursive: true });
    for (let i = 0; i < 25; i++) {
      const dummyId = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      const ddb = new DatabaseSync(join(convDir, `${dummyId}.db`)); ddb.exec('CREATE TABLE trajectory_metadata_blob (data BLOB)'); ddb.close();
    }
    const epochSec = Math.floor(Date.now() / 1000) - 30, pdb = new DatabaseSync(join(convDir, `${parentId}.db`));
    pdb.exec('CREATE TABLE trajectory_metadata_blob (data BLOB); CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);');
    pdb.prepare('INSERT INTO steps (idx, step_type, metadata) VALUES (0, 14, NULL), (1, 15, NULL)').run();
    pdb.prepare('INSERT INTO gen_metadata (idx, data) VALUES (0, ?)').run(makeGenBlob({ uncached: 1000, output: 200, cacheRead: 4000,
      model: 'Gemini 4 Neon (High)', responseId: 'req-p1', epochSec }));
    pdb.close();
    const cdb = new DatabaseSync(join(convDir, `${opusChildId}.db`));
    cdb.exec('CREATE TABLE trajectory_metadata_blob (data BLOB); CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);');
    cdb.prepare('INSERT INTO trajectory_metadata_blob (data) VALUES (?)').run(Buffer.concat([pbBytes(5, parentId), pbBytes(6, parentId)]));
    cdb.prepare('INSERT INTO gen_metadata (idx, data) VALUES (0, ?)').run(makeGenBlob({ uncached: 600, output: 150, cacheRead: 900,
      model: 'Claude Opus 5.5 (High)', responseId: 'req-o1', epochSec }));
    cdb.close();
    const sdb = new DatabaseSync(sumDbPath);
    sdb.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, agent_name TEXT, status TEXT, not_fully_idle INTEGER, killed INTEGER, last_modified_time TEXT, parent_conversation_id TEXT);');
    sdb.prepare('INSERT INTO conversation_summaries (conversation_id, title, agent_name, status, not_fully_idle, killed, last_modified_time, parent_conversation_id) VALUES (?, ?, ?, ?, 0, 1, ?, ?)').run(
      opusChildId, '', 'opus-gate', 'CASCADE_RUN_STATUS_IDLE', '2026-11-26T00:00:00Z', parentId);
    sdb.close();
    const rec = readConversationUsageRecord(join(convDir, `${opusChildId}.db`), { immutable: false }); equal(rec.parentId, parentId); equal(rec.rootId, parentId);
    equal(rec.requests.length, 1); equal(rec.requests[0].model, 'Claude Opus 5.5 (High)');
    equal(readConversationUsage(join(convDir, `${opusChildId}.db`), { immutable: false }).length, 1);
    const metrics = parseConversationMetrics(parentId, convDir); equal(metrics.hasData, true); expectFields(metrics.metrics, { childCount: 1, childCalls: 1 });
    equal(metrics.stats.children[0].agentName, 'opus-gate'); equal(metrics.stats.children[0].outTok, 150);
  } finally { closeLineageWatcher(); rmSync(rootDir, { recursive: true, force: true }); }
});

test('resume-detector suppresses false positives on waiting/background/swarm states with zero sidecars', () => {
  const { root, convDir, sumDbPath } = setupResumeFixtureDir();
  try {
    const cidWaitBg = 'conv_wait_bg_001';
    const dbWaitBg = writeConvDb(convDir, cidWaitBg, [{ idx: 1, stepType: 15, status: 3, stepPayload: encodePlannerPayload({ stopReason: 2 }) }, { idx: 2,
      stepType: 132, status: 3, metadata: encodeToolMetadata('run_command') }]);
    const cidRunning = 'conv_running_002'; writeConvDb(convDir, cidRunning, [{ idx: 1, stepType: 132, status: 2 }]);
    const cidChildWait = 'conv_child_wait_003';
    writeConvDb(convDir, cidChildWait, [{ idx: 1, stepType: 132, status: 3, metadata: encodeToolMetadata('invoke_subagent') }]);
    const cidLiveIdleOverride = 'conv_live_idle_004'; writeConvDb(convDir, cidLiveIdleOverride, [{ idx: 1, stepType: 15, status: 8 }]);
    writeSummariesDb(sumDbPath, [{ cid: cidWaitBg, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: true, stepCount: 2 }, { cid: cidRunning,
      status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: true, stepCount: 1 }, { cid: cidChildWait, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: false,
      stepCount: 1 }, { cid: 'child_sub_active_01', parentCid: cidChildWait, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: true, killed: false }, {
      cid: cidLiveIdleOverride, status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: true, stepCount: 1 }]);
    const r1 = collectResumeState({ cascadeId: cidWaitBg }, { conversationsDir: convDir });
    expectFields(r1, { interrupted: false, waiting: true, reason: 'waiting_background' });
    for (const [input, expected] of [[`${dbWaitBg}-wal`, false], [`${dbWaitBg}-shm`, false], [`${sumDbPath}-wal`, false], [`${sumDbPath}-shm`, false]]) equal(
      existsSync(input), expected);
    const r2 = collectResumeState({ cascadeId: cidRunning }, { conversationsDir: convDir });
    expectFields(r2, { interrupted: false, active: true, reason: 'running' });
    const r3 = collectResumeState({ cascadeId: cidChildWait }, { conversationsDir: convDir });
    expectFields(r3, { interrupted: false, waiting: true, reason: 'waiting_background' });
    const r4 = collectResumeState({ cascadeId: cidLiveIdleOverride, liveIdle: true }, { conversationsDir: convDir });
    expectFields(r4, { interrupted: true, reason: 'aborted' });
    for (const [tool, expectedReason] of [['swarm_wait', 'waiting_swarm'], ['schedule', 'waiting_timer'], ['ask_question', 'waiting_user'], ['exit_plan_mode',
      'waiting_user']]) {
      const cid = `conv_wait_tool_${tool}`; writeConvDb(convDir, cid, [{ idx: 5, stepType: 132, status: 3, metadata: encodeToolMetadata(tool) }]);
      const res = collectResumeState({ cascadeId: cid }, { conversationsDir: convDir });
      equal(res.interrupted, false, `Expected interrupted=false for wait tool ${tool}`); equal(res.reason, expectedReason);
    }
    const cidHook = 'conv_term_hook_005';
    writeConvDb(convDir, cidHook, [{ idx: 8, stepType: 132, status: 3, metadata: encodeToolMetadata('run_command') }], [{ idx: 0, data: encodeExecMetadata(9,
      8) }]);
    const r6 = collectResumeState({ cascadeId: cidHook }, { conversationsDir: convDir }); expectFields(r6, { interrupted: false, reason: 'waiting_swarm' });
    const cidWaitStatus = 'conv_status_wait_006'; writeConvDb(convDir, cidWaitStatus, [{ idx: 3, stepType: 132, status: 9 }]);
    const r7 = collectResumeState({ cascadeId: cidWaitStatus }, { conversationsDir: convDir });
    expectFields(r7, { interrupted: false, waiting: true, reason: 'waiting_user' });
    const cidNormalMeta = 'conv_normal_sys_007';
    writeConvDb(convDir, cidNormalMeta, [{ idx: 1, stepType: 15, status: 3, stepPayload: encodePlannerPayload({ stopReason: 2 }) }, { idx: 2, stepType: 101,
      status: 3 }]);
    const r8 = collectResumeState({ cascadeId: cidNormalMeta }, { conversationsDir: convDir }); expectFields(r8, { interrupted: false, reason: 'done' });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('resume-detector catches missed interruption, cancel, error, and max-step states', () => {
  const { root, convDir } = setupResumeFixtureDir('agy-resume-fn-');
  try {
    const cidInt = 'conv_int_12_001'; writeConvDb(convDir, cidInt, [{ idx: 4, stepType: 132, status: 12 }]);
    deepEqual({ interrupted: collectResumeState({ cascadeId: cidInt }, { conversationsDir: convDir }).interrupted, reason: collectResumeState({
      cascadeId: cidInt }, { conversationsDir: convDir }).reason }, { interrupted: true, reason: 'interrupted' });
    for (const st of [1, 8, 11]) {
      const cid = `conv_active_st_${st}`; writeConvDb(convDir, cid, [{ idx: 2, stepType: 15, status: st }]);
      const res = collectResumeState({ cascadeId: cid }, { conversationsDir: convDir });
      equal(res.interrupted, true, `status=${st} must be detected as interrupted`); equal(res.reason, 'aborted');
    }
    const cidErrMsg = 'conv_err_msg_002'; writeConvDb(convDir, cidErrMsg, [{ idx: 9, stepType: 17, status: 3 }]);
    const rErr = collectResumeState({ cascadeId: cidErrMsg }, { conversationsDir: convDir }); expectFields(rErr, { interrupted: true, reason: 'error' });
    const cidMaskedErr = 'conv_masked_err_003';
    writeConvDb(convDir, cidMaskedErr, [{ idx: 10, stepType: 17, status: 3 }, { idx: 11, stepType: 101, status: 3 }]);
    const rMaskedErr = collectResumeState({ cascadeId: cidMaskedErr }, { conversationsDir: convDir });
    expectFields(rMaskedErr, { interrupted: true, reason: 'error', lastIdx: 11 });
    const cidMaskedCancel = 'conv_masked_cancel_004';
    writeConvDb(convDir, cidMaskedCancel, [{ idx: 20, stepType: 132, status: 6 }, { idx: 21, stepType: 101, status: 3 }]);
    const rMaskedCancel = collectResumeState({ cascadeId: cidMaskedCancel }, { conversationsDir: convDir });
    expectFields(rMaskedCancel, { interrupted: true, reason: 'canceled' });
    const cidSr16 = 'conv_planner_sr16';
    writeConvDb(convDir, cidSr16, [{ idx: 1, stepType: 15, status: 3, stepPayload: encodePlannerPayload({ stopReason: 16 }) }]);
    equal(collectResumeState({ cascadeId: cidSr16 }, { conversationsDir: convDir }).reason, 'canceled');
    const cidSr18 = 'conv_planner_sr18';
    writeConvDb(convDir, cidSr18, [{ idx: 1, stepType: 15, status: 3, stepPayload: encodePlannerPayload({ stopReason: 18 }) }]);
    equal(collectResumeState({ cascadeId: cidSr18 }, { conversationsDir: convDir }).reason, 'error');
    const cidDanglingTc = 'conv_planner_dangling_tc';
    writeConvDb(convDir, cidDanglingTc, [{ idx: 1, stepType: 15, status: 3, stepPayload: encodePlannerPayload({ stopReason: 2, toolCalls: 1 }) }]);
    const rTc = collectResumeState({ cascadeId: cidDanglingTc }, { conversationsDir: convDir }); expectFields(rTc, { interrupted: true, reason: 'aborted' });
    for (const [termReason, expectedReason] of [[2, 'canceled'], [1, 'error'], [3, 'max_steps']]) {
      const cid = `conv_exec_tr_${termReason}`;
      writeConvDb(convDir, cid, [{ idx: 7, stepType: 15, status: 3, stepPayload: encodePlannerPayload({ stopReason: 2 }) }], [{ idx: 0, data: encodeExecMetadata(
        termReason, 7) }]);
      const res = collectResumeState({ cascadeId: cid }, { conversationsDir: convDir }); equal(res.interrupted, true); equal(res.reason, expectedReason);
    }
    const cidStaleExec = 'conv_stale_exec_008';
    writeConvDb(convDir, cidStaleExec, [{ idx: 5, stepType: 15, status: 3, stepPayload: encodePlannerPayload({ stopReason: 2 }) }, { idx: 6, stepType: 132,
      status: 3, metadata: encodeToolMetadata('run_command') }], [{ idx: 0, data: encodeExecMetadata(4, 5) }]);
    const rStale = collectResumeState({ cascadeId: cidStaleExec }, { conversationsDir: convDir }); expectFields(rStale, { interrupted: true, reason: 'mid_tool' });
    const sumDbPath = join(root, 'conversation_summaries.db'), cidRawSum = 'conv_raw_sum_fallback';
    writeConvDb(convDir, cidRawSum, [{ idx: 0, stepType: 14, status: 3 }, { idx: 1, stepType: 15, status: 3, stepPayload: encodePlannerPayload({
      stopReason: 2 }) }]);
    writeSummariesDb(sumDbPath, [{ cid: cidRawSum, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: false, stepCount: 2, rawSummary: encodeRawSummaryTermReason(
      2) }]);
    const rRaw = collectResumeState({ cascadeId: cidRawSum }, { conversationsDir: convDir }); expectFields(rRaw, { interrupted: true, reason: 'canceled' });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('resume-detector handles malformed protobuf, WAL cache invalidation, >6 meta steps, precedence & schema drift', () => {
  const { root, convDir, sumDbPath } = setupResumeFixtureDir('agy-resume-p2-');
  try {
    const badProto = Buffer.from([0x12, 0xff, 0xff, 0xff, 0xff, 0x0f, 0xa2, 0x01, 0x7f, 0xff]), cidBadProto = 'conv_bad_proto_001';
    writeConvDb(convDir, cidBadProto, [{ idx: 1, stepType: 15, status: 3, metadata: badProto, stepPayload: badProto }], [{ idx: 0, data: badProto }]);
    writeSummariesDb(sumDbPath, [{ cid: cidBadProto, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: false, stepCount: 2, rawSummary: badProto }]);
    const rBad = collectResumeState({ cascadeId: cidBadProto }, { conversationsDir: convDir }); expectFields(rBad, { ok: true, interrupted: false });
    const cidWal = 'conv_wal_invalidate_002', walDbPath = join(convDir, `${cidWal}.db`), walDb = new DatabaseSync(walDbPath);
    walDb.exec('PRAGMA journal_mode = WAL;'); walDb.exec('PRAGMA wal_autocheckpoint = 0;');
    walDb.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, error_details BLOB, metadata BLOB, step_payload BLOB);');
    walDb.prepare('INSERT INTO steps (idx, step_type, status, error_details, metadata, step_payload) VALUES (?, ?, ?, ?, ?, ?);').run(0, 15, 3, Buffer.alloc(0),
      Buffer.alloc(0), encodePlannerPayload({ stopReason: 2 }));
    const w1 = collectResumeState({ cascadeId: cidWal }, { conversationsDir: convDir }); equal(w1.interrupted, false);
    walDb.prepare('INSERT INTO steps (idx, step_type, status, error_details, metadata, step_payload) VALUES (?, ?, ?, ?, ?, ?);').run(1, 17, 3, Buffer.alloc(0),
      Buffer.alloc(0), Buffer.alloc(0));
    const w2 = collectResumeState({ cascadeId: cidWal }, { conversationsDir: convDir }); expectFields(w2, { interrupted: true, reason: 'error' }); walDb.close();
    const cidManyMeta = 'conv_many_meta_003', manySteps = [{ idx: 0, stepType: 17, status: 3 }];
    for (let i = 1; i <= 10; i++) manySteps.push({ idx: i, stepType: 101, status: 3 });
    writeConvDb(convDir, cidManyMeta, manySteps);
    const rMany = collectResumeState({ cascadeId: cidManyMeta }, { conversationsDir: convDir });
    expectFields(rMany, { interrupted: true, reason: 'error', lastIdx: 10 });
    const cidWaitCanceled = 'conv_wait_canceled_004';
    writeConvDb(convDir, cidWaitCanceled, [{ idx: 4, stepType: 132, status: 9 }], [{ idx: 0, data: encodeExecMetadata(2, 4) }]);
    const rWc = collectResumeState({ cascadeId: cidWaitCanceled }, { conversationsDir: convDir }); expectFields(rWc, { interrupted: true, reason: 'canceled' });
    const cidStaleErr = 'conv_stale_summary_err_005'; writeConvDb(convDir, cidStaleErr, [{ idx: 3, stepType: 132, status: 6 }]);
    const cidLiveActive = 'conv_live_active_006'; writeConvDb(convDir, cidLiveActive, [{ idx: 3, stepType: 132, status: 2 }]);
    writeSummariesDb(sumDbPath, [{ cid: cidStaleErr, status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: true, stepCount: 4 }, { cid: cidLiveActive,
      status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: true, stepCount: 4 }]);
    const rStaleErr = collectResumeState({ cascadeId: cidStaleErr }, { conversationsDir: convDir });
    expectFields(rStaleErr, { interrupted: true, reason: 'canceled' });
    const rLiveAct = collectResumeState({ cascadeId: cidLiveActive }, { conversationsDir: convDir }); expectFields(rLiveAct, { interrupted: false, active: true });
    const cidNoIdxExec = 'conv_exec_no_idx_007', noIdxPath = join(convDir, `${cidNoIdxExec}.db`);
    const noIdxDb = new DatabaseSync(noIdxPath);
    noIdxDb.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, error_details BLOB);');
    noIdxDb.prepare('INSERT INTO steps (idx, step_type, status, error_details) VALUES (?, ?, ?, ?);').run(2, 15, 3, Buffer.alloc(0));
    noIdxDb.exec('CREATE TABLE executor_metadata (data BLOB);'); noIdxDb.prepare('INSERT INTO executor_metadata (data) VALUES (?);').run(encodeExecMetadata(2, 2));
    noIdxDb.close();
    const rNoIdx = collectResumeState({ cascadeId: cidNoIdxExec }, { conversationsDir: convDir });
    expectFields(rNoIdx, { ok: true, interrupted: true, reason: 'canceled' });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('resume-detector suppresses false-positive unanswered resume after completed bare /compact', () => {
  const { root, convDir } = setupResumeFixtureDir('agy-resume-compact-');
  try {
    const cidUi = 'conv_compact_ui_001';
    writeConvDb(convDir, cidUi, [{ idx: 1, stepType: 15, status: 3, stepPayload: encodePlannerPayload({ stopReason: 2 }) }, { idx: 2, stepType: 14, status: 3,
      stepPayload: encodeUserInputPayload({ text: '/compact ', slashCmd: 'compact', extraText: ' ' }) }, { idx: 3, stepType: 101, status: 3 }, { idx: 4,
      stepType: 23, status: 3 }], [{ idx: 0, data: encodeExecMetadata(9, 4) }]);
    for (const liveIdle of [false, true]) {
      const res = collectResumeState({ cascadeId: cidUi, liveIdle }, { conversationsDir: convDir });
      expectFields(res, { ok: true, interrupted: false, reason: 'compacted' });
    }
    const cidRpc = 'conv_compact_rpc_002';
    writeConvDb(convDir, cidRpc, [{ idx: 1, stepType: 15, status: 3, stepPayload: encodePlannerPayload({ stopReason: 2 }) }, { idx: 2, stepType: 14, status: 3,
      stepPayload: encodeUserInputPayload({ text: '', slashCmd: 'compact', extraText: ' ' }) }, { idx: 3, stepType: 23, status: 3 }, { idx: 4, stepType: 101,
      status: 3 }], [{ idx: 0, data: encodeExecMetadata(9, 4) }]);
    const rRpc = collectResumeState({ cascadeId: cidRpc, liveIdle: true }, { conversationsDir: convDir });
    expectFields(rRpc, { interrupted: false, reason: 'compacted' });
    const cidPlain = 'conv_compact_plain_003';
    writeConvDb(convDir, cidPlain, [{ idx: 1, stepType: 14, status: 3, stepPayload: encodeUserInputPayload({ text: '/compact' }) }, { idx: 2, stepType: 23,
      status: 3 }]);
    const rPlain = collectResumeState({ cascadeId: cidPlain }, { conversationsDir: convDir }); expectFields(rPlain, { interrupted: false, reason: 'compacted' });
    const cidPrompt = 'conv_compact_prompt_004';
    writeConvDb(convDir, cidPrompt, [{ idx: 1, stepType: 14, status: 3, stepPayload: encodeUserInputPayload({ text: '/compact fix bug', slashCmd: 'compact',
      extraText: ' fix bug' }) }, { idx: 2, stepType: 23, status: 3 }]);
    const rPrompt = collectResumeState({ cascadeId: cidPrompt }, { conversationsDir: convDir });
    expectFields(rPrompt, { interrupted: true, reason: 'unanswered' });
    const cidExtraScope = 'conv_compact_scope_004b';
    writeConvDb(convDir, cidExtraScope, [{ idx: 1, stepType: 14, status: 3, stepPayload: encodeUserInputPayload({ text: '', slashCmd: 'compact',
      extraScopeField: 5 }) }, { idx: 2, stepType: 23, status: 3 }]);
    const rExtraScope = collectResumeState({ cascadeId: cidExtraScope }, { conversationsDir: convDir });
    expectFields(rExtraScope, { interrupted: true, reason: 'unanswered' });
    const cidNoCp = 'conv_compact_no_cp_005';
    writeConvDb(convDir, cidNoCp, [{ idx: 1, stepType: 14, status: 3, stepPayload: encodeUserInputPayload({ text: '/compact ', slashCmd: 'compact' }) }]);
    const rNoCp = collectResumeState({ cascadeId: cidNoCp }, { conversationsDir: convDir }); expectFields(rNoCp, { interrupted: true, reason: 'unanswered' });
    const cidErrCp = 'conv_compact_err_cp_005b';
    writeConvDb(convDir, cidErrCp, [{ idx: 1, stepType: 14, status: 3, stepPayload: encodeUserInputPayload({ text: '/compact ', slashCmd: 'compact' }) }, { idx: 2,
      stepType: 23, status: 7 }]);
    const rErrCp = collectResumeState({ cascadeId: cidErrCp }, { conversationsDir: convDir }); expectFields(rErrCp, { interrupted: true, reason: 'error' });
    const cidNormalMsg = 'conv_compact_normal_msg_006';
    writeConvDb(convDir, cidNormalMsg, [{ idx: 1, stepType: 14, status: 3, stepPayload: encodeUserInputPayload({ text: 'hello' }) }, { idx: 2, stepType: 23,
      status: 3 }]);
    const rNormal = collectResumeState({ cascadeId: cidNormalMsg }, { conversationsDir: convDir });
    expectFields(rNormal, { interrupted: true, reason: 'unanswered' });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Daemon: bg-task-status tasks[] & subagent-metrics liveness-verified 4-state model + orphan/log/300s-cap/cache-expiry', async () => {
  const { inspectConversationBgState, resetBackgroundTaskStatusCache } = await import('../../core/daemon/services/bg-task-status.mjs');
  const { collectSubagentMetrics, inspectTaskLogActivity, readConversationSummaryLiveness,
    resetSubagentMetricsCache } = await import('../../core/daemon/services/subagent-metrics.mjs');
  const encToolMeta = (toolName, argsObj) => pbBytes(4, Buffer.concat([pbBytes(2, toolName), ...(argsObj ? [pbBytes(3, JSON.stringify(argsObj))] : [])]));
  const root = fixtureDir('agy-sub-metrics-p2-'), conversationsDir = join(root, 'conversations');
  const brainDir = join(root, 'brain'), summariesDbPath = join(root, 'conversation_summaries.db'); mkdirSync(conversationsDir, { recursive: true });
  mkdirSync(brainDir, { recursive: true });
  const cid = 'aaaaaaaa-1111-4111-8111-111111111111', dbPath = join(conversationsDir, `${cid}.db`);
  const tasksDir = join(brainDir, cid, '.system_generated', 'tasks'); mkdirSync(tasksDir, { recursive: true });
  const writeConvoDb = (steps) => {
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB)');
    db.exec('DELETE FROM steps');
    const stmt = db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)');
    for (const s of steps) stmt.run(s.idx, s.stepType, s.status, s.metadata || null, null);
    db.close();
  };
  const writeSummaryRow = ({ status, notFullyIdle, killed }) => {
    const db = new DatabaseSync(summariesDbPath);
    db.exec('CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, status TEXT, not_fully_idle INTEGER, killed INTEGER)');
    db.exec('DELETE FROM conversation_summaries');
    db.prepare('INSERT INTO conversation_summaries (conversation_id, status, not_fully_idle, killed) VALUES (?, ?, ?, ?)').run(cid, status, notFullyIdle ? 1 : 0,
      killed ? 1 : 0);
    db.close();
  };
  try {
    resetBackgroundTaskStatusCache(); resetSubagentMetricsCache();
    const baseNow = 1_760_000_000_000;
    writeConvoDb([{ idx: 2, stepType: 15, status: 2, metadata: null }, { idx: 1, stepType: 132, status: 2, metadata: encToolMeta('run_command', {
      CommandLine: 'npm test', NotificationTimeoutSeconds: 600 }) }, { idx: 0, stepType: 132, status: 2, metadata: encToolMeta('run_command', {
      CommandLine: 'npm run dev', IsDaemon: true }) }]);
    writeSummaryRow({ status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: true, killed: false });
    utimesSync(dbPath, new Date(baseNow - 20_000), new Date(baseNow - 20_000));
    const bgCheck = inspectConversationBgState(cid, { conversationsDir }); equal(bgCheck.stepIdx, 1); equal(bgCheck.tasks.length, 2);
    const logFile = join(tasksDir, 'task-1.log'); writeFileSync(logFile, 'running...\n');
    utimesSync(logFile, new Date(baseNow - 5_000), new Date(baseNow - 5_000));
    const logAct = inspectTaskLogActivity(cid, brainDir); equal(logAct.logCount, 1); equal(logAct.latestMtimeMs, baseNow - 5_000);
    const mRunning = collectSubagentMetrics({ cascadeId: cid }, { conversationsDir, brainDir, summariesDbPath, now: baseNow });
    expectFields(mRunning, { ok: true, hasData: true, llmRunning: true, running: true, state: 'running', activeBgCount: 1 });
    equal(mRunning.bgTasks[0].effectiveStaleMs, 300_000);
    writeConvoDb([{ idx: 2, stepType: 15, status: 3, metadata: null }, { idx: 1, stepType: 132, status: 2, metadata: encToolMeta('run_command', {
      CommandLine: 'pytest -q', NotificationTimeoutSeconds: 600 }) }, { idx: 0, stepType: 132, status: 2, metadata: encToolMeta('schedule', {
      DurationSeconds: 60 }) }]);
    utimesSync(dbPath, new Date(baseNow - 25_000), new Date(baseNow - 25_000)); utimesSync(logFile, new Date(baseNow - 10_000), new Date(baseNow - 10_000));
    const mBg = collectSubagentMetrics({ cascadeId: cid }, { conversationsDir, brainDir, summariesDbPath, now: baseNow });
    expectFields(mBg, { llmRunning: false, running: true, state: 'bg-running', activeBgCount: 1, silentMs: 10_000 });
    equal(mBg.bgTasks[0].isStale, false);
    const mStale = collectSubagentMetrics({ cascadeId: cid }, { conversationsDir, brainDir, summariesDbPath, now: baseNow + 305_000 });
    expectFields(mStale, { state: 'stale', running: false, llmRunning: false, activeBgCount: 1 }); equal(mStale.bgTasks[0].isStale, true);
    equal(mStale.silentMs, 315_000); writeSummaryRow({ status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: false, killed: false });
    const liveness = readConversationSummaryLiveness(cid, summariesDbPath); expectFields(liveness, { notFullyIdle: false, isRunningStatus: false });
    const mOrphaned = collectSubagentMetrics({ cascadeId: cid }, { conversationsDir, brainDir, summariesDbPath, now: baseNow + 305_000 });
    expectFields(mOrphaned, { state: 'done', running: false, activeBgCount: 0, bgTasks: [] });
    writeConvoDb([{ idx: 1, stepType: 132, status: 2, metadata: encToolMeta('run_command', { CommandLine: 'sleep 99' }) }]);
    writeSummaryRow({ status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: true, killed: true });
    const mKilled = collectSubagentMetrics({ cascadeId: cid }, { conversationsDir, brainDir, summariesDbPath, now: baseNow + 307_000 });
    expectFields(mKilled, { llmRunning: false, state: 'done', activeBgCount: 0 });
  } finally { resetBackgroundTaskStatusCache(); resetSubagentMetricsCache(); rmSync(root, { recursive: true, force: true }); }
});
