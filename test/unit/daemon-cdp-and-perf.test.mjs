import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { makeTempDir } from '../helpers/tmp.mjs';
import { encodeField, encodeLenField as pbBytes } from '../helpers/sqlite-proto.mjs';

const CDP_ENV_KEYS = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ANTI_CLAUDE_NO_CDP', 'ANTI_CLAUDE_CDP_TIMEOUT_MS'];
const savedCdpEnv = new Map(CDP_ENV_KEYS.map(k => [k, process.env[k]]));
const cdpHome = makeTempDir('claude-ux-cdp-');
process.env.HOME = cdpHome;
process.env.USERPROFILE = cdpHome;
process.env.APPDATA = path.join(cdpHome, 'AppData', 'Roaming');
process.env.LOCALAPPDATA = path.join(cdpHome, 'AppData', 'Local');
delete process.env.ANTI_CLAUDE_NO_CDP;
process.env.ANTI_CLAUDE_CDP_TIMEOUT_MS = '150';
const { closeLineageWatcher, flushLineageScanForTest, getLineageStateForTest, parseConversationMetrics, scheduleLineageDirScan } = await import('../../core/daemon/metrics-db.mjs');
const { renameWithWinRetryAsync, writeFileAtomicAsync, writeJsonAtomicAsync } = await import('../../core/shared/fs-atomic.mjs');
const { withFileLockAsync } = await import('../../core/shared/git-paths.mjs');
const pbInt = (field, n) => encodeField(field, 0, n);

function makeGenBlob({ uncached = 1000, output = 200, cacheRead = 500 } = {}) {
  const usage = Buffer.concat([pbInt(2, uncached), pbInt(3, output), pbInt(5, cacheRead)]);
  const chatStart = pbBytes(10, pbInt(4, 200000));
  const chat = Buffer.concat([pbBytes(4, usage), pbBytes(9, chatStart), pbBytes(11, pbInt(1, 1)), pbBytes(12, pbInt(1, 1))]);
  return pbBytes(1, chat);
}

function createConvDb(dbPath, { parentId = '', rootId = '', output = 150, includeGen = true } = {}) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE trajectory_metadata_blob (data BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
    `);
    if (parentId || rootId) {
      const parts = [];
      if (parentId) parts.push(pbBytes(5, parentId));
      if (rootId) parts.push(pbBytes(6, rootId));
      db.prepare('INSERT INTO trajectory_metadata_blob (data) VALUES (?)').run(Buffer.concat(parts));
    }
    if (includeGen) {
      db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (0, ?)').run(makeGenBlob({ output }));
      db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (0, 14, 3, NULL, NULL), (1, 15, 3, NULL, NULL)').run();
    }
  } finally { db.close(); }
}

function createSummaryDb(sumDbPath, edges) {
  const db = new DatabaseSync(sumDbPath);
  try {
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY, title TEXT, agent_name TEXT, status TEXT, not_fully_idle INTEGER,
        killed INTEGER, parent_conversation_id TEXT, last_modified_time TEXT, raw_summary BLOB
      );
    `);
    const ins = db.prepare(`
      INSERT INTO conversation_summaries
      (conversation_id, title, agent_name, status, not_fully_idle, killed, parent_conversation_id, last_modified_time, raw_summary)
      VALUES (?, ?, ?, ?, 0, 0, ?, ?, NULL)
    `);
    for (const edge of edges) {
      ins.run(edge.cid, edge.title || '', edge.agentName || 'worker', 'CASCADE_RUN_STATUS_IDLE', edge.parentId, '2026-12-10T00:00:00Z');
    }
  } finally { db.close(); }
}
describe('cdp client robustness', () => {
  const realFetch = globalThis.fetch; const realWS = globalThis.WebSocket; let mod;
  function portFile() {
    if (process.platform === 'darwin') return path.join(cdpHome, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort');
    if (process.platform === 'win32') return path.join(process.env.APPDATA, 'Antigravity', 'DevToolsActivePort');
    return path.join(cdpHome, '.config', 'Antigravity', 'DevToolsActivePort');
  }
  function fakeSocket(mode) {
    return class extends EventTarget {
      constructor() { super(); queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
      send(raw) {
        const { id } = JSON.parse(raw);
        const reply = result => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result }) }));
        queueMicrotask(() => {
          if (mode === 'close') this.dispatchEvent(new Event('close'));
          else if (mode === 'exception') reply({ exceptionDetails: { text: 'Uncaught', exception: { description: 'TypeError: boom' } } });
          else if (mode === 'not_found') reply({ result: { value: { found: false } } });
          else if (mode === 'ok') reply({ result: { value: { found: true, before: { project4kMode: 2, verboseConversationSteps: false }, after: { project4kMode: 1, verboseConversationSteps: true } } } });
        });
      }
      close() {}
    };
  }
  const within = (p, ms) => Promise.race([p, new Promise(r => setTimeout(() => r('PENDING'), ms))]);
  before(async () => {
    fs.mkdirSync(path.dirname(portFile()), { recursive: true });
    fs.writeFileSync(portFile(), '12345\n/devtools/browser/x');
    globalThis.fetch = async () => ({ json: async () => [{ type: 'page', url: 'http://127.0.0.1:5173/', webSocketDebuggerUrl: 'ws://127.0.0.1/x' }] });
    mod = await import('../../install.mjs');
  });
  after(() => {
    globalThis.fetch = realFetch; globalThis.WebSocket = realWS;
    for (const k of CDP_ENV_KEYS) { const prev = savedCdpEnv.get(k); if (prev === undefined) delete process.env[k]; else process.env[k] = prev; }
    fs.rmSync(cdpHome, { recursive: true, force: true });
  });
  test('socket closing before the reply settles with ok:false', async () => {
    globalThis.WebSocket = fakeSocket('close');
    const r = await within(mod.cdpPrefs({ project4kMode: 1 }), 1000);
    assert.notEqual(r, 'PENDING'); assert.equal(r.ok, false); assert.match(r.reason, /ws_closed/);
  });
  test('no reply hits the per-request deadline', async () => {
    globalThis.WebSocket = fakeSocket('silent');
    const r = await within(mod.cdpPrefs({ project4kMode: 1 }), 1000);
    assert.notEqual(r, 'PENDING'); assert.equal(r.ok, false); assert.match(r.reason, /cdp_timeout/);
  });
  test('exceptionDetails is a failure', async () => {
    globalThis.WebSocket = fakeSocket('exception');
    const r = await mod.cdpPrefs({ project4kMode: 1 });
    assert.equal(r.ok, false); assert.match(r.reason, /eval_exception: TypeError: boom/);
  });
  test('missing pref store is a failure', async () => {
    globalThis.WebSocket = fakeSocket('not_found');
    const r = await mod.cdpPrefs({ project4kMode: 1 });
    assert.equal(r.ok, false); assert.equal(r.reason, 'pref_store_not_found');
  });
  test('applied prefs report ok with before/after values', async () => {
    globalThis.WebSocket = fakeSocket('ok');
    const r = await mod.cdpPrefs({ project4kMode: 1, verboseConversationSteps: true });
    assert.equal(r.ok, true); assert.equal(r.before.project4kMode, 2);
  });
});

test('metrics-db: 105+ DBs, summary edges, root-only child, cycle/absent handling, and zero readdirSync on warm path', async t => {
  if (!DatabaseSync) return;
  const rootDir = makeTempDir('agy-metrics-perf-');
  const convDir = path.join(rootDir, 'conversations');
  t.after(() => { closeLineageWatcher(convDir); fs.rmSync(rootDir, { recursive: true, force: true }); });
  fs.mkdirSync(convDir, { recursive: true });
  const parentId = 'aaaaaaaa-1111-4111-8111-111111111111';
  const summaryChildId = 'bbbbbbbb-2222-4222-8222-222222222222';
  const rootOnlyChildId = 'cccccccc-3333-4333-8333-333333333333';
  const grandChildId = 'dddddddd-4444-4444-8444-444444444444';
  const cycleA = 'eeeeeeee-5555-4555-8555-555555555555';
  const cycleB = 'ffffffff-6666-4666-8666-666666666666';
  const ghostChildId = '99999999-9999-4999-8999-999999999999';
  for (let i = 0; i < 105; i += 1) {
    const dummyId = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    createConvDb(path.join(convDir, `${dummyId}.db`), { includeGen: false });
  }
  createConvDb(path.join(convDir, `${parentId}.db`), { output: 500 });
  createConvDb(path.join(convDir, `${summaryChildId}.db`), { output: 110 });
  createConvDb(path.join(convDir, `${rootOnlyChildId}.db`), { rootId: parentId, output: 120 });
  createConvDb(path.join(convDir, `${grandChildId}.db`), { parentId: rootOnlyChildId, output: 130 });
  createConvDb(path.join(convDir, `${cycleA}.db`), { output: 140 });
  createConvDb(path.join(convDir, `${cycleB}.db`), { output: 150 });
  createSummaryDb(path.join(rootDir, 'conversation_summaries.db'), [
    { cid: summaryChildId, parentId }, { cid: cycleA, parentId }, { cid: cycleB, parentId: cycleA }, { cid: parentId, parentId: cycleB },
    { cid: ghostChildId, parentId }
  ]);
  let readdirSyncCalls = 0; const origReaddirSync = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (...args) => { if (String(args[0]) === convDir) readdirSyncCalls += 1; return origReaddirSync(...args); });
  const cold = parseConversationMetrics(parentId, convDir);
  assert.equal(readdirSyncCalls, 0, 'cold parseConversationMetrics must never call readdirSync');
  assert.equal(cold.hasData, true);
  assert.deepEqual(cold.stats.children.map(c => c.id).sort(), [summaryChildId, cycleA, cycleB].sort(), 'immediate summary edges exclude absent ghost child and suppress cycles');
  const scanState = await flushLineageScanForTest(convDir, { chunkSize: 10 });
  assert.equal(readdirSyncCalls, 0, 'background scanner must use async fs.promises.readdir');
  assert.equal(scanState.completedMtimeMs, scanState.observedMtimeMs);
  assert.ok(scanState.nodeCount >= 111);
  const afterScan = parseConversationMetrics(parentId, convDir);
  assert.equal(afterScan.hasData, true);
  assert.deepEqual(afterScan.stats.children.map(c => c.id).sort(), [summaryChildId, rootOnlyChildId, grandChildId, cycleA, cycleB].sort());
  assert.equal(afterScan.metrics.childCount, 5);
  assert.equal(afterScan.metrics.childOut, 110 + 120 + 130 + 140 + 150);
  let convDirStatSyncCalls = 0; const origStatSync = fs.statSync;
  t.mock.method(fs, 'statSync', (...args) => { if (String(args[0]) === convDir) convDirStatSyncCalls += 1; return origStatSync(...args); });
  const warm = parseConversationMetrics(parentId, convDir);
  assert.equal(warm, afterScan, 'warm path returns cached payload object directly');
  assert.equal(readdirSyncCalls, 0);
  assert.equal(convDirStatSyncCalls, 0, 'warm payload cache short-circuits before touching directory');
});

test('metrics-db: transient open failure recovers after bounded TTL and churn never commits half-built index', async t => {
  if (!DatabaseSync) return;
  const rootDir = makeTempDir('agy-metrics-retry-');
  const convDir = path.join(rootDir, 'conversations');
  t.after(() => { closeLineageWatcher(convDir); fs.rmSync(rootDir, { recursive: true, force: true }); });
  fs.mkdirSync(convDir, { recursive: true });
  const parentId = '11111111-1111-4111-8111-111111111111';
  const stableChildId = '22222222-2222-4222-8222-222222222222';
  const flakyChildId = '33333333-3333-4333-8333-333333333333';
  const churnChildId = '44444444-4444-4444-8444-444444444444';
  createConvDb(path.join(convDir, `${parentId}.db`), { output: 200 });
  createConvDb(path.join(convDir, `${stableChildId}.db`), { rootId: parentId, output: 100 });
  createConvDb(path.join(convDir, `${flakyChildId}.db`), { rootId: parentId, output: 150 });
  let failFlaky = true; let injectedChurn = false;
  await scheduleLineageDirScan(convDir, {
    chunkSize: 1, retryTtlMs: 30,
    readMetaFn: dbPath => {
      if (dbPath.includes(stableChildId) && !injectedChurn) {
        injectedChurn = true;
        createConvDb(path.join(convDir, `${churnChildId}.db`), { rootId: parentId, output: 175 });
        const bumped = (Date.now() + 2000) / 1000;
        fs.utimesSync(convDir, bumped, bumped);
      }
      if (dbPath.includes(flakyChildId) && failFlaky) { throw new Error('SQLITE_BUSY simulated'); }
      if (dbPath.includes(stableChildId) || dbPath.includes(flakyChildId) || dbPath.includes(churnChildId)) { return { hasMeta: true, parentId: '', rootId: parentId }; }
      return { hasMeta: false, parentId: '', rootId: '' };
    }
  });
  const st1 = getLineageStateForTest(convDir);
  assert.equal(st1.completedMtimeMs, st1.observedMtimeMs, 'converges on clean second pass after mid-scan churn');
  const m1 = parseConversationMetrics(parentId, convDir);
  assert.deepEqual(m1.stats.children.map(c => c.id).sort(), [stableChildId, churnChildId].sort(), 'churned child captured while transiently failing child awaits retry TTL');
  failFlaky = false; await new Promise(r => setTimeout(r, 45));
  await flushLineageScanForTest(convDir, { retryTtlMs: 30 });
  const m2 = parseConversationMetrics(parentId, convDir);
  assert.deepEqual(m2.stats.children.map(c => c.id).sort(), [stableChildId, flakyChildId, churnChildId].sort(), 'failed open recovered cleanly after retry TTL without permanent negative caching');
  assert.equal(m2.metrics.childOut, 100 + 150 + 175);
});

test('withFileLockAsync & writeFileAtomicAsync: serialize writers without Atomics.wait, protect successor lock, and honor symlink/mode/retryBudget', async t => {
  const dir = makeTempDir('agy-async-lock-', t); let atomicsWaitCalls = 0;
  t.mock.method(Atomics, 'wait', () => { atomicsWaitCalls += 1; throw new Error('Atomics.wait must not be called in async helpers'); });
  const counterFile = path.join(dir, 'counter.json');
  await writeJsonAtomicAsync(counterFile, { count: 0 });
  let inFlight = 0; let maxConcurrent = 0; let observedOwnerDoc = null;
  const writers = Array.from({ length: 6 }, (_, idx) => withFileLockAsync(counterFile, async () => {
    inFlight += 1; maxConcurrent = Math.max(maxConcurrent, inFlight);
    if (!observedOwnerDoc) { observedOwnerDoc = JSON.parse(fs.readFileSync(`${counterFile}.lock`, 'utf8')); }
    const cur = JSON.parse(await fs.promises.readFile(counterFile, 'utf8'));
    await new Promise(r => setTimeout(r, 12));
    await writeJsonAtomicAsync(counterFile, { count: cur.count + 1, lastWriter: idx }); inFlight -= 1;
    return cur.count + 1;
  }, { maxWaitMs: 3000, staleMs: 5000, backoffMs: 5 }));
  const results = await Promise.all(writers);
  assert.equal(results.every(r => r.ok), true, 'all competing writers succeed');
  assert.equal(maxConcurrent, 1, 'critical section strictly serialized');
  assert.equal(JSON.parse(fs.readFileSync(counterFile, 'utf8')).count, 6);
  assert.equal(observedOwnerDoc.pid, process.pid);
  assert.equal(typeof observedOwnerDoc.token, 'string');
  assert.ok(observedOwnerDoc.token.length >= 16); assert.ok(observedOwnerDoc.createdAt > 0);
  assert.equal(fs.existsSync(`${counterFile}.lock`), false, 'lockfile removed cleanly');
  const staleLockPath = path.join(dir, 'expiry.lock'); let holderBToken = ''; let releaseHolderA;
  let releaseHolderB;
  const holderAEntered = new Promise(resolve => {
    void withFileLockAsync(staleLockPath, async () => { resolve(); await new Promise(r => { releaseHolderA = r; }); return 'A'; }, { staleMs: 40, maxWaitMs: 500 });
  });
  await holderAEntered; await new Promise(r => setTimeout(r, 60));
  let holderBEnteredResolve; const holderBEntered = new Promise(r => { holderBEnteredResolve = r; });
  const holderBPromise = withFileLockAsync(staleLockPath, async () => {
    const doc = JSON.parse(fs.readFileSync(staleLockPath, 'utf8'));
    holderBToken = doc.token; holderBEnteredResolve(); await new Promise(r => { releaseHolderB = r; });
    return 'B';
  }, { staleMs: 40, maxWaitMs: 500, backoffMs: 5 });
  await holderBEntered;
  assert.ok(holderBToken.length > 0, 'Holder B acquired lock after stale takeover');
  releaseHolderA(); await new Promise(r => setTimeout(r, 30));
  assert.equal(fs.existsSync(staleLockPath), true, 'expired Holder A must NOT unlink Holder B lock');
  const stillOwner = JSON.parse(fs.readFileSync(staleLockPath, 'utf8'));
  assert.equal(stillOwner.token, holderBToken, 'lock token still belongs to successor Holder B');
  const blocked = await withFileLockAsync(staleLockPath, async () => 'C', { maxWaitMs: 15, staleMs: 5000, backoffMs: 5 });
  assert.equal(blocked.ok, false); assert.equal(blocked.error, 'file_locked');
  assert.equal(blocked.retryable, true);
  releaseHolderB();
  const resB = await holderBPromise;
  assert.deepEqual(resB, { ok: true, value: 'B' });
  assert.equal(fs.existsSync(staleLockPath), false);
  const realTarget = path.join(dir, 'real-target.txt');
  const symPath = path.join(dir, 'link-target.txt');
  fs.writeFileSync(realTarget, 'initial', 'utf8');
  if (process.platform !== 'win32') {
    fs.chmodSync(realTarget, 0o600); fs.symlinkSync(realTarget, symPath);
    await writeFileAtomicAsync(symPath, 'via-symlink', { followSymlink: true, preserveMode: true });
    assert.equal(fs.lstatSync(symPath).isSymbolicLink(), true, 'followSymlink:true preserves symlink');
    assert.equal(fs.readFileSync(realTarget, 'utf8'), 'via-symlink');
    assert.equal(fs.statSync(realTarget).mode & 0o777, 0o600, 'preserveMode:true preserves existing 0o600 mode');
    await writeFileAtomicAsync(symPath, 'replace-link', { followSymlink: false, mode: 0o640 });
    assert.equal(fs.lstatSync(symPath).isSymbolicLink(), false, 'followSymlink:false replaces symlink atomically');
    assert.equal(fs.readFileSync(symPath, 'utf8'), 'replace-link');
    assert.equal(fs.readFileSync(realTarget, 'utf8'), 'via-symlink');
    assert.equal(fs.statSync(symPath).mode & 0o777, 0o640, 'explicit mode applied');
  }
  const transient = ['EPERM', 'EBUSY', 'EACCES']; const delays = []; let renameAttempts = 0;
  await renameWithWinRetryAsync('a.tmp', 'a.json', {
    platform: 'win32', retryBudget: { maxAttempts: 5, backoffMs: 10, backoffFactor: 2, maxDelayMs: 50 },
    renameFn: async () => { const code = transient[renameAttempts++]; if (code) throw Object.assign(new Error(code), { code }); },
    sleepFn: async ms => { delays.push(ms); }
  });
  assert.equal(renameAttempts, 4); assert.deepEqual(delays, [10, 20, 40]);
  const failDir = path.join(dir, 'fail-cleanup');
  fs.mkdirSync(failDir, { recursive: true });
  await assert.rejects(() => writeFileAtomicAsync(path.join(failDir, 'x.txt'), 'boom', {
    platform: 'win32', retryBudget: { maxAttempts: 2, backoffMs: 1 }, renameFn: async () => { throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); },
    sleepFn: async () => {}
  }), /EBUSY/);
  assert.deepEqual(fs.readdirSync(failDir), [], 'failed writeFileAtomicAsync leaves zero orphan temp files');
  assert.equal(atomicsWaitCalls, 0, 'zero Atomics.wait calls across all async lock and atomic write operations');
});
