import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { makeTempDir } from '../helpers/tmp.mjs';
import { encodeField, encodeLenField as pbBytes } from '../helpers/sqlite-proto.mjs';
import { waitFor } from '../helpers/wait.mjs';
import {
  closeLineageWatcher,
  flushLineageScanForTest,
  getLineageStateForTest,
  parseConversationMetrics,
  scheduleLineageDirScan,
} from '../../core/daemon/metrics-db.mjs';
import { createUsageHistory } from '../../vendor/agy-capsule/usage_history.mjs';
import { createUsageService } from '../../core/daemon/services/usage-service.mjs';
import { createRemoteConfigCache, DEFAULT_REMOTE_CONFIG } from '../../core/daemon/remote-bridge.mjs';

const pbInt = (field, n) => encodeField(field, 0, n);

function makeGenBlob({ uncached = 1000, output = 200, cacheRead = 500 } = {}) {
  const usage = Buffer.concat([pbInt(2, uncached), pbInt(3, output), pbInt(5, cacheRead)]);
  const chatStart = pbBytes(10, pbInt(4, 200000));
  const chat = Buffer.concat([pbBytes(4, usage), pbBytes(9, chatStart), pbBytes(11, pbInt(1, 1)), pbBytes(12, pbInt(1, 1))]);
  return pbBytes(1, chat);
}

function createConvDb(dbPath, { parentId = '', rootId = '', output = 150 } = {}) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS trajectory_metadata_blob (data BLOB);
      CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
    `);
    db.exec('DELETE FROM trajectory_metadata_blob; DELETE FROM gen_metadata; DELETE FROM steps;');
    if (parentId || rootId) {
      const parts = [];
      if (parentId) parts.push(pbBytes(5, parentId));
      if (rootId) parts.push(pbBytes(6, rootId));
      db.prepare('INSERT INTO trajectory_metadata_blob (data) VALUES (?)').run(Buffer.concat(parts));
    }
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (0, ?)').run(makeGenBlob({ output }));
    db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (0, 14, 3, NULL, NULL), (1, 15, 3, NULL, NULL)').run();
  } finally {
    db.close();
  }
}

test('metrics-db: fs.watch dirty set reflects create, modify, delete, and archive within <= 3s without full readdir', async (t) => {
  if (!DatabaseSync) return;
  const rootDir = makeTempDir('agy-events-metrics-');
  const convDir = path.join(rootDir, 'conversations');
  const archiveDir = path.join(rootDir, 'archive');
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(archiveDir, { recursive: true });
  t.after(() => { closeLineageWatcher(convDir); fs.rmSync(rootDir, { recursive: true, force: true }); });

  const parentId = '11111111-1111-4111-8111-111111111111';
  const childA = '22222222-2222-4222-8222-222222222222';
  const childB = '33333333-3333-4333-8333-333333333333';
  const childC = '44444444-4444-4444-8444-444444444444';

  createConvDb(path.join(convDir, `${parentId}.db`), { output: 500 });
  createConvDb(path.join(convDir, `${childA}.db`), { rootId: parentId, output: 100 });
  createConvDb(path.join(convDir, `${childC}.db`), { rootId: parentId, output: 120 });

  await flushLineageScanForTest(convDir, { chunkSize: 10 });
  const initState = getLineageStateForTest(convDir);
  assert.equal(initState.watcherHealthy, true, 'fs.watch attaches cleanly on conversations/');
  assert.deepEqual(
    parseConversationMetrics(parentId, convDir).stats.children.map((c) => c.id).sort(),
    [childA, childC].sort()
  );

  let readdirCalls = 0;
  const origReaddir = fs.promises.readdir;
  t.mock.method(fs.promises, 'readdir', async (...args) => {
    if (String(args[0]) === convDir) readdirCalls += 1;
    return origReaddir(...args);
  });

  // 1. Create a new conversation DB
  createConvDb(path.join(convDir, `${childB}.db`), { rootId: parentId, output: 200 });
  await waitFor(async () => {
    await scheduleLineageDirScan(convDir);
    const ids = parseConversationMetrics(parentId, convDir).stats.children.map((c) => c.id);
    return ids.includes(childB);
  }, { timeoutMs: 3000, intervalMs: 40 });
  if (process.platform !== 'win32') assert.equal(readdirCalls, 0, 'create handled via dirty set without full readdir');

  // 2. Modify an existing conversation DB (re-parent childA away from parentId, bump mtime to ensure sig change)
  const childAPath = path.join(convDir, `${childA}.db`);
  createConvDb(childAPath, { rootId: '', output: 100 });
  const futureSec = (Date.now() + 2000) / 1000;
  fs.utimesSync(childAPath, futureSec, futureSec);
  await waitFor(async () => {
    await scheduleLineageDirScan(convDir);
    const ids = parseConversationMetrics(parentId, convDir).stats.children.map((c) => c.id);
    return !ids.includes(childA);
  }, { timeoutMs: 3000, intervalMs: 40 });
  if (process.platform !== 'win32') assert.equal(readdirCalls, 0, 'modify handled via dirty set without full readdir');

  // 3. Delete childB
  fs.rmSync(path.join(convDir, `${childB}.db`), { force: true });
  await waitFor(async () => {
    await scheduleLineageDirScan(convDir);
    const ids = parseConversationMetrics(parentId, convDir).stats.children.map((c) => c.id);
    return !ids.includes(childB);
  }, { timeoutMs: 3000, intervalMs: 40 });
  if (process.platform !== 'win32') assert.equal(readdirCalls, 0, 'delete handled via dirty set without full readdir');

  // 4. Archive childC (move out of conversations/)
  fs.renameSync(path.join(convDir, `${childC}.db`), path.join(archiveDir, `${childC}.db`));
  await waitFor(async () => {
    await scheduleLineageDirScan(convDir);
    const ids = parseConversationMetrics(parentId, convDir).stats.children.map((c) => c.id);
    return ids.length === 0;
  }, { timeoutMs: 3000, intervalMs: 40 });
  if (process.platform !== 'win32') assert.equal(readdirCalls, 0, 'archive handled via dirty set without full readdir');

  closeLineageWatcher(convDir);
  assert.equal(getLineageStateForTest(convDir).watcherHealthy, false, 'closeLineageWatcher disposes cleanly');
});

test('metrics-db & usage_history: fallback reconciliation picks up changes when fs.watch is disabled or fails', async (t) => {
  if (!DatabaseSync) return;
  const rootDir = makeTempDir('agy-events-fallback-');
  const convDir = path.join(rootDir, 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  t.after(() => { closeLineageWatcher(convDir); fs.rmSync(rootDir, { recursive: true, force: true }); });

  const parentId = '55555555-5555-4555-8555-555555555555';
  const childId = '66666666-6666-4666-8666-666666666666';
  createConvDb(path.join(convDir, `${parentId}.db`), { output: 300 });

  // metrics-db with throwing watchFn degrades gracefully to full reconciliation
  let fakeNow = 100_000;
  const failingWatch = () => { throw new Error('EMFILE simulated'); };
  await scheduleLineageDirScan(convDir, { watchFn: failingWatch, nowFn: () => fakeNow, fullReconcileMs: 60_000 });
  assert.equal(getLineageStateForTest(convDir).watcherHealthy, false);
  assert.equal(parseConversationMetrics(parentId, convDir).stats.children.length, 0);

  createConvDb(path.join(convDir, `${childId}.db`), { rootId: parentId, output: 140 });
  const bumped = (Date.now() + 2000) / 1000;
  fs.utimesSync(convDir, bumped, bumped);
  fakeNow += 61_000;
  await scheduleLineageDirScan(convDir, { watchFn: failingWatch, nowFn: () => fakeNow, fullReconcileMs: 60_000 });
  assert.deepEqual(
    parseConversationMetrics(parentId, convDir).stats.children.map((c) => c.id),
    [childId],
    'fallback reconciliation picks up new child when fs.watch fails'
  );

  // usage_history with watch: false still picks up create, modify, and delete
  let usageNow = 200_000;
  const counts = new Map([[parentId, 100], [childId, 50]]);
  const history = createUsageHistory({
    directories: [convDir],
    watch: false,
    now: () => usageNow,
    fullReconcileMs: 60_000,
    readRequests: (dbPath) => {
      const cid = path.basename(dbPath, '.db');
      return [{ id: `${cid}-1`, at: Date.UTC(2026, 11, 24), model: 'test-m', uncached: counts.get(cid) || 0, cacheRead: 0, cacheWrite: 0, output: 0 }];
    },
  });
  t.after(() => history.close());

  const r1 = await history.read();
  assert.equal(r1.days[0].uncached, 150);

  // Delete childId and verify fallback picks it up
  fs.rmSync(path.join(convDir, `${childId}.db`), { force: true });
  const r2 = await history.read();
  assert.equal(r2.days[0].uncached, 100, 'usage_history fallback reflects deletion when watch is disabled');
});

test('usage-service: force: true coalesces within 1000ms window and refreshes after > 1000ms', async () => {
  let fakeNow = 10_000;
  let agyReadCount = 0;
  let pendingRead = null;

  const fakeHistory = {
    agy: {
      read: () => {
        agyReadCount += 1;
        if (pendingRead) return pendingRead.promise;
        return Promise.resolve({
          days: [{ date: '2026-12-24', requests: agyReadCount, uncached: agyReadCount * 10, cacheRead: 0, cacheWrite: 0, output: 0, models: [] }],
          undated: { requests: 0, uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
          unread: 0,
        });
      },
      summarizeForIds: () => ({ days: [], undated: { requests: 0, uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, globalTotalTokens: 0, byChat: {} }),
      summarizeGroups: () => ({ globalTotalTokens: 0, byProject: {} }),
      close: () => {},
    },
    codex: {
      read: () => Promise.resolve({ days: [], undated: { requests: 0, uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, unread: 0 }),
      summarizeForDir: () => ({ days: [], undated: { requests: 0, uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, globalTotalTokens: 0 }),
      summarizeForProjectDirs: () => ({ globalTotalTokens: 0, byProject: {} }),
    },
  };

  const svc = createUsageService({ history: fakeHistory, nowFn: () => fakeNow, minRescanMs: 4000, forceCoalesceMs: 1000 });

  // Initial non-forced scan
  const r0 = await svc.collectUsageStatsAsync({ force: false });
  assert.equal(agyReadCount, 1);
  assert.equal(r0.days[0].requests, 1);

  // First force: true within MIN_RESCAN_MS is honored immediately
  fakeNow += 200;
  pendingRead = Promise.withResolvers();
  const f1Promise = svc.collectUsageStatsAsync({ force: true });
  const f2Promise = svc.collectUsageStatsAsync({ force: true }); // concurrent force while in-flight
  assert.equal(agyReadCount, 2, 'concurrent force: true reuses in-flight forced scan');
  pendingRead.resolve({
    days: [{ date: '2026-12-24', requests: 2, uncached: 20, cacheRead: 0, cacheWrite: 0, output: 0, models: [] }],
    undated: { requests: 0, uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    unread: 0,
  });
  pendingRead = null;
  const [f1, f2] = await Promise.all([f1Promise, f2Promise]);
  assert.equal(f1, f2, 'concurrent force: true callers share exact result');

  // Another force: true 500ms later (< 1000ms) is coalesced
  fakeNow += 500;
  const f3 = await svc.collectUsageStatsAsync({ force: true });
  assert.equal(agyReadCount, 2, 'force: true within 1000ms returns cached result without rescan');
  assert.equal(f3, f1);

  // Another force: true after > 1000ms triggers a fresh scan
  fakeNow += 600; // total 1100ms since last forced scan
  const f4 = await svc.collectUsageStatsAsync({ force: true });
  assert.equal(agyReadCount, 3, 'force: true after >1000ms triggers a fresh scan');
  assert.equal(f4.days[0].requests, 3);
  svc.dispose();
});

test('usage_history & usage-service: force triggers full reconcile and follow-up scan survives prior rejection', async (t) => {
  const dir = makeTempDir('agy-usage-force-', t);
  const dbA = path.join(dir, 'chat-a.db');
  const dbB = path.join(dir, 'chat-b.db');
  fs.writeFileSync(dbA, 'a');

  let watchCalls = 0;
  const noopWatch = () => {
    watchCalls += 1;
    return { unref() {}, on() {}, close() {} };
  };
  let fakeNow = 500_000;
  const history = createUsageHistory({
    directories: [dir],
    watch: true,
    watchFn: noopWatch,
    now: () => fakeNow,
    fullReconcileMs: 60_000,
    readRequests: (dbPath) => [
      { id: path.basename(dbPath), at: Date.UTC(2026, 11, 24), model: 'm', uncached: 10, cacheRead: 0, cacheWrite: 0, output: 0 },
    ],
  });
  t.after(() => history.close());

  const r1 = await history.read();
  assert.equal(watchCalls, 1);
  assert.equal(r1.days[0].uncached, 10);

  // Add dbB silently (noopWatch never emits an event)
  fs.writeFileSync(dbB, 'b');
  fakeNow += 1000;
  const r2 = await history.read();
  assert.equal(r2.days[0].uncached, 10, 'incremental scan within reconcile window skips silent file');

  // force: true triggers immediate full reconcile
  const r3 = await history.read({ force: true });
  assert.equal(r3.days[0].uncached, 20, 'force: true forces full reconciliation');

  // usage-service forwards force and isolates follow-up caller from prior scan rejection
  const seenOpts = [];
  let firstPending = Promise.withResolvers();
  let callNum = 0;
  const fakeHistory = {
    agy: {
      read: (opts) => {
        seenOpts.push(opts);
        callNum += 1;
        if (callNum === 1) return firstPending.promise;
        return Promise.resolve({
          days: [{ date: '2026-12-24', requests: callNum, uncached: 42, cacheRead: 0, cacheWrite: 0, output: 0, models: [] }],
          undated: { requests: 0, uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
          unread: 0,
        });
      },
      summarizeForIds: () => ({ days: [], undated: { requests: 0, uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, globalTotalTokens: 0, byChat: {} }),
      summarizeGroups: () => ({ globalTotalTokens: 0, byProject: {} }),
      close: () => {},
    },
    codex: {
      read: () => Promise.resolve({ days: [], undated: { requests: 0, uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, unread: 0 }),
      summarizeForDir: () => ({ days: [], undated: { requests: 0, uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, globalTotalTokens: 0 }),
      summarizeForProjectDirs: () => ({ globalTotalTokens: 0, byProject: {} }),
    },
  };
  const svc = createUsageService({ history: fakeHistory, nowFn: () => fakeNow });
  const p1 = svc.collectUsageStatsAsync({ force: false });
  const p2 = svc.collectUsageStatsAsync({ force: true, activeId: 'cid-x' });
  firstPending.reject(new Error('transient-read-err'));
  await assert.rejects(p1, /transient-read-err/);
  const res2 = await p2;
  assert.equal(res2.days[0].uncached, 42);
  assert.deepEqual(seenOpts[1], { activeId: 'cid-x', force: true });
  svc.dispose();
});

test('remote-bridge: createRemoteConfigCache skips file reads on unchanged stat and refreshes on change', (t) => {
  const dir = makeTempDir('agy-remote-cfg-cache-', t);
  const cfgPath = path.join(dir, 'config.json');

  let readCalls = 0;
  const countingRead = (...args) => {
    readCalls += 1;
    return fs.readFileSync(...args);
  };
  const cache = createRemoteConfigCache(cfgPath, { readFileSync: countingRead });

  // Missing file: zero reads, returns default
  const m1 = cache.read();
  assert.equal(m1.changed, true);
  assert.equal(m1.config.enabled, DEFAULT_REMOTE_CONFIG.enabled);
  assert.equal(readCalls, 0);

  const m2 = cache.read();
  assert.equal(m2.changed, false);
  assert.equal(readCalls, 0);

  // Create config.json -> reads once
  fs.writeFileSync(cfgPath, JSON.stringify({ enabled: true, transport: 'cloudflare-access' }), 'utf8');
  const c1 = cache.read();
  assert.equal(c1.changed, true);
  assert.equal(c1.config.enabled, true);
  assert.equal(c1.config.transport, 'cloudflare-access');
  assert.equal(readCalls, 1);

  // Repeated polls with unchanged stat -> zero additional reads
  const c2 = cache.read();
  const c3 = cache.getConfig();
  assert.equal(c2.changed, false);
  assert.equal(c3.enabled, true);
  assert.equal(readCalls, 1, 'unchanged stat performs zero file reads/JSON parses');

  // Modify config.json -> immediately refreshes
  fs.writeFileSync(cfgPath, JSON.stringify({ enabled: false, transport: 'lan', extra: 'changed-size' }), 'utf8');
  const c4 = cache.read();
  assert.equal(c4.changed, true);
  assert.equal(c4.config.enabled, false);
  assert.equal(c4.config.transport, 'lan');
  assert.equal(readCalls, 2, 'changed stat triggers immediate re-read');

  // Explicit invalidate forces re-read
  cache.invalidate();
  const c5 = cache.read();
  assert.equal(c5.changed, true);
  assert.equal(readCalls, 3);
});
