import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeTempDir } from './helpers/tmp.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let DatabaseSync = null;
try {
  ({ DatabaseSync } = createRequire(import.meta.url)('node:sqlite'));
} catch {}

const {
  flushLineageScanForTest,
  getLineageStateForTest,
  parseConversationMetrics,
  scheduleLineageDirScan,
} = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'metrics-db.mjs')).href);

const {
  DAILY_CADENCE_MS,
  invalidateMaintenanceSchedule,
  runMaintenanceTick,
} = await import(pathToFileURL(path.join(REPO, 'studio', 'daemon', 'maintenance-service.mjs')).href);

const {
  renameWithWinRetryAsync,
  writeFileAtomicAsync,
  writeJsonAtomicAsync,
} = await import(pathToFileURL(path.join(REPO, 'core', 'shared', 'fs-atomic.mjs')).href);

const { withFileLockAsync } = await import(
  pathToFileURL(path.join(REPO, 'core', 'shared', 'git-paths.mjs')).href
);

function encodeVarint(n) {
  const bytes = [];
  let v = BigInt(n);
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}

function pbInt(fieldNum, val) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(val)]);
}

function pbBytes(fieldNum, bufOrStr) {
  const buf = typeof bufOrStr === 'string' ? Buffer.from(bufOrStr, 'utf8') : bufOrStr;
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf]);
}

function makeGenBlob({ uncached = 1000, output = 200, cacheRead = 500 } = {}) {
  const usage = Buffer.concat([pbInt(2, uncached), pbInt(3, output), pbInt(5, cacheRead)]);
  const chatStart = pbBytes(10, pbInt(4, 200000));
  const chat = Buffer.concat([
    pbBytes(4, usage),
    pbBytes(9, chatStart),
    pbBytes(11, pbInt(1, 1)),
    pbBytes(12, pbInt(1, 1)),
  ]);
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
  } finally {
    db.close();
  }
}

function createSummaryDb(sumDbPath, edges) {
  const db = new DatabaseSync(sumDbPath);
  try {
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        agent_name TEXT,
        status TEXT,
        not_fully_idle INTEGER,
        killed INTEGER,
        parent_conversation_id TEXT,
        last_modified_time TEXT,
        raw_summary BLOB
      );
    `);
    const ins = db.prepare(`
      INSERT INTO conversation_summaries
      (conversation_id, title, agent_name, status, not_fully_idle, killed, parent_conversation_id, last_modified_time, raw_summary)
      VALUES (?, ?, ?, ?, 0, 0, ?, ?, NULL)
    `);
    for (const edge of edges) {
      ins.run(
        edge.cid,
        edge.title || '',
        edge.agentName || 'worker',
        'CASCADE_RUN_STATUS_IDLE',
        edge.parentId,
        '2026-12-10T00:00:00Z'
      );
    }
  } finally {
    db.close();
  }
}

test('metrics-db: 105+ DBs, summary edges, root-only child, cycle/absent handling, and zero readdirSync on warm path', async (t) => {
  if (!DatabaseSync) return;
  const rootDir = makeTempDir('agy-metrics-perf-', t);
  const convDir = path.join(rootDir, 'conversations');
  fs.mkdirSync(convDir, { recursive: true });

  const parentId = 'aaaaaaaa-1111-4111-8111-111111111111';
  const summaryChildId = 'bbbbbbbb-2222-4222-8222-222222222222';
  const rootOnlyChildId = 'cccccccc-3333-4333-8333-333333333333';
  const grandChildId = 'dddddddd-4444-4444-8444-444444444444';
  const cycleA = 'eeeeeeee-5555-4555-8555-555555555555';
  const cycleB = 'ffffffff-6666-4666-8666-666666666666';
  const ghostChildId = '99999999-9999-4999-8999-999999999999';

  // Populate 105 unrelated DBs sorting before real IDs
  for (let i = 0; i < 105; i += 1) {
    const dummyId = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    createConvDb(path.join(convDir, `${dummyId}.db`), { includeGen: false });
  }

  createConvDb(path.join(convDir, `${parentId}.db`), { output: 500 });
  createConvDb(path.join(convDir, `${summaryChildId}.db`), { output: 110 });
  // Root-only child (no parentId, absent from conversation_summaries.db)
  createConvDb(path.join(convDir, `${rootOnlyChildId}.db`), { rootId: parentId, output: 120 });
  // Transitive grandchild whose parent is the root-only child
  createConvDb(path.join(convDir, `${grandChildId}.db`), { parentId: rootOnlyChildId, output: 130 });
  createConvDb(path.join(convDir, `${cycleA}.db`), { output: 140 });
  createConvDb(path.join(convDir, `${cycleB}.db`), { output: 150 });

  createSummaryDb(path.join(rootDir, 'conversation_summaries.db'), [
    { cid: summaryChildId, parentId },
    { cid: cycleA, parentId },
    { cid: cycleB, parentId: cycleA },
    { cid: parentId, parentId: cycleB }, // cycle back to parent
    { cid: ghostChildId, parentId }, // absent DB file
  ]);

  let readdirSyncCalls = 0;
  const origReaddirSync = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (...args) => {
    if (String(args[0]) === convDir) readdirSyncCalls += 1;
    return origReaddirSync(...args);
  });

  // Cold synchronous call: zero readdirSync, immediate summary edges, cycle-safe, absent child excluded
  const cold = parseConversationMetrics(parentId, convDir);
  assert.equal(readdirSyncCalls, 0, 'cold parseConversationMetrics must never call readdirSync');
  assert.equal(cold.hasData, true);
  assert.deepEqual(
    cold.stats.children.map((c) => c.id).sort(),
    [summaryChildId, cycleA, cycleB].sort(),
    'immediate summary edges exclude absent ghost child and suppress cycles'
  );

  // Flush non-blocking async chunked scanner
  const scanState = await flushLineageScanForTest(convDir, { chunkSize: 10 });
  assert.equal(readdirSyncCalls, 0, 'background scanner must use async fs.promises.readdir');
  assert.equal(scanState.completedMtimeMs, scanState.observedMtimeMs);
  assert.ok(scanState.nodeCount >= 111);

  // Eventual equality with exhaustive lineage: root-only child + grandchild preserved!
  const afterScan = parseConversationMetrics(parentId, convDir);
  assert.equal(afterScan.hasData, true);
  assert.deepEqual(
    afterScan.stats.children.map((c) => c.id).sort(),
    [summaryChildId, rootOnlyChildId, grandChildId, cycleA, cycleB].sort()
  );
  assert.equal(afterScan.metrics.childCount, 5);
  assert.equal(afterScan.metrics.childOut, 110 + 120 + 130 + 140 + 150);

  // Warm path: zero readdirSync and zero directory statSync on convDir
  let convDirStatSyncCalls = 0;
  const origStatSync = fs.statSync;
  t.mock.method(fs, 'statSync', (...args) => {
    if (String(args[0]) === convDir) convDirStatSyncCalls += 1;
    return origStatSync(...args);
  });

  const warm = parseConversationMetrics(parentId, convDir);
  assert.equal(warm, afterScan, 'warm path returns cached payload object directly');
  assert.equal(readdirSyncCalls, 0);
  assert.equal(convDirStatSyncCalls, 0, 'warm payload cache short-circuits before touching directory');
});

test('metrics-db: transient open failure recovers after bounded TTL and churn never commits half-built index', async (t) => {
  if (!DatabaseSync) return;
  const rootDir = makeTempDir('agy-metrics-retry-', t);
  const convDir = path.join(rootDir, 'conversations');
  fs.mkdirSync(convDir, { recursive: true });

  const parentId = '11111111-1111-4111-8111-111111111111';
  const stableChildId = '22222222-2222-4222-8222-222222222222';
  const flakyChildId = '33333333-3333-4333-8333-333333333333';
  const churnChildId = '44444444-4444-4444-8444-444444444444';

  createConvDb(path.join(convDir, `${parentId}.db`), { output: 200 });
  createConvDb(path.join(convDir, `${stableChildId}.db`), { rootId: parentId, output: 100 });
  createConvDb(path.join(convDir, `${flakyChildId}.db`), { rootId: parentId, output: 150 });

  // Pass 1: fail flakyChildId transiently with a short 30ms retry TTL
  let failFlaky = true;
  let injectedChurn = false;
  await scheduleLineageDirScan(convDir, {
    chunkSize: 1,
    retryTtlMs: 30,
    readMetaFn: (dbPath) => {
      if (dbPath.includes(stableChildId) && !injectedChurn) {
        injectedChurn = true;
        // Mutate directory mid-scan to force churn detection (new file changes dir mtime)
        createConvDb(path.join(convDir, `${churnChildId}.db`), { rootId: parentId, output: 175 });
        const bumped = (Date.now() + 2000) / 1000;
        fs.utimesSync(convDir, bumped, bumped);
      }
      if (dbPath.includes(flakyChildId) && failFlaky) {
        throw new Error('SQLITE_BUSY simulated');
      }
      if (dbPath.includes(stableChildId) || dbPath.includes(flakyChildId) || dbPath.includes(churnChildId)) {
        return { hasMeta: true, parentId: '', rootId: parentId };
      }
      return { hasMeta: false, parentId: '', rootId: '' };
    },
  });

  const st1 = getLineageStateForTest(convDir);
  assert.equal(st1.completedMtimeMs, st1.observedMtimeMs, 'converges on clean second pass after mid-scan churn');
  const m1 = parseConversationMetrics(parentId, convDir);
  assert.deepEqual(
    m1.stats.children.map((c) => c.id).sort(),
    [stableChildId, churnChildId].sort(),
    'churned child captured while transiently failing child awaits retry TTL'
  );

  // Recover flakyChildId WITHOUT changing dir mtime or file sig — bounded TTL triggers retry!
  failFlaky = false;
  await new Promise((r) => setTimeout(r, 45));
  await flushLineageScanForTest(convDir, { retryTtlMs: 30 });

  const m2 = parseConversationMetrics(parentId, convDir);
  assert.deepEqual(
    m2.stats.children.map((c) => c.id).sort(),
    [stableChildId, flakyChildId, churnChildId].sort(),
    'failed open recovered cleanly after retry TTL without permanent negative caching'
  );
  assert.equal(m2.metrics.childOut, 100 + 150 + 175);
});

test('maintenance-service: nextDueAt fast-gate does zero disk work until invalidated or time advances', async (t) => {
  const root = makeTempDir('agy-maint-perf-', t);
  const antigravityDir = path.join(root, 'antigravity');
  const stateDir = path.join(antigravityDir, 'anti-claude');
  fs.mkdirSync(stateDir, { recursive: true });

  const baseOpts = {
    stateDir,
    antigravityDir,
    authorizedDirs: [],
    conversations: [],
    execGhImpl: async () => ({ ok: false, code: 1, stdout: '' }),
  };

  let diskOps = 0;
  const countingFs = {
    existsSync: (...args) => {
      diskOps += 1;
      return fs.existsSync(...args);
    },
    readFileSync: (...args) => {
      diskOps += 1;
      return fs.readFileSync(...args);
    },
    statSync: (...args) => {
      diskOps += 1;
      return fs.statSync(...args);
    },
    readdirSync: (...args) => {
      diskOps += 1;
      return fs.readdirSync(...args);
    },
  };
  const countingStatsFn = (p) => {
    diskOps += 1;
    return fs.statSync(p, { throwIfNoEntry: false });
  };

  const t0 = 1_770_000_000_000;
  const first = await runMaintenanceTick({ ...baseOpts, now: t0, fsImpl: countingFs, fsStatsFn: countingStatsFn });
  assert.equal(first.ok, true);
  assert.equal(first.generatedAtMs, t0);

  // Warm ticks before nextDueAt perform ZERO disk stats / reads
  diskOps = 0;
  for (let i = 1; i <= 5; i += 1) {
    const warm = await runMaintenanceTick({
      ...baseOpts,
      now: t0 + i * 2500,
      fsImpl: countingFs,
      fsStatsFn: countingStatsFn,
    });
    assert.equal(warm.ok, true);
    assert.equal(warm.skipped, 'cadence');
    assert.equal(warm.enabled, true);
  }
  assert.equal(diskOps, 0, 'warm ticks before nextDueAt must perform zero disk I/O');

  // Explicit invalidation forces disk re-check and re-arms nextDueAt
  invalidateMaintenanceSchedule(stateDir);
  diskOps = 0;
  const afterInv = await runMaintenanceTick({
    ...baseOpts,
    now: t0 + 20_000,
    fsImpl: countingFs,
    fsStatsFn: countingStatsFn,
  });
  assert.equal(afterInv.skipped, 'cadence');
  assert.ok(diskOps > 0, 'invalidation forces disk re-verification');

  diskOps = 0;
  const rearmed = await runMaintenanceTick({
    ...baseOpts,
    now: t0 + 22_500,
    fsImpl: countingFs,
    fsStatsFn: countingStatsFn,
  });
  assert.equal(rearmed.skipped, 'cadence');
  assert.equal(diskOps, 0, 're-armed schedule returns to zero disk I/O');

  // Time advance past DAILY_CADENCE_MS executes a fresh maintenance run
  const tNext = t0 + DAILY_CADENCE_MS + 1000;
  diskOps = 0;
  const due = await runMaintenanceTick({
    ...baseOpts,
    now: tNext,
    fsImpl: countingFs,
    fsStatsFn: countingStatsFn,
  });
  assert.equal(due.ok, true);
  assert.equal(due.skipped, undefined);
  assert.equal(due.generatedAtMs, tNext);
  assert.ok(diskOps > 0);

  // Disabled gate also short-circuits with zero disk I/O on warm ticks
  fs.writeFileSync(
    path.join(stateDir, 'studio-prefs.json'),
    JSON.stringify({ schemaVersion: 3, maintenanceDigestEnabled: false }),
    'utf8'
  );
  invalidateMaintenanceSchedule(stateDir);
  const dis1 = await runMaintenanceTick({
    ...baseOpts,
    now: tNext + 2500,
    fsImpl: countingFs,
    fsStatsFn: countingStatsFn,
  });
  assert.equal(dis1.skipped, 'disabled');
  assert.equal(dis1.enabled, false);

  diskOps = 0;
  const dis2 = await runMaintenanceTick({
    ...baseOpts,
    now: tNext + 5000,
    fsImpl: countingFs,
    fsStatsFn: countingStatsFn,
  });
  assert.equal(dis2.skipped, 'disabled');
  assert.equal(dis2.enabled, false);
  assert.equal(diskOps, 0, 'disabled fast-gate must perform zero disk I/O within recheck window');
});

test('withFileLockAsync & writeFileAtomicAsync: serialize writers without Atomics.wait, protect successor lock, and honor symlink/mode/retryBudget', async (t) => {
  const dir = makeTempDir('agy-async-lock-', t);

  // Guard: Atomics.wait must NEVER be called by async lock or async atomic write paths
  let atomicsWaitCalls = 0;
  t.mock.method(Atomics, 'wait', () => {
    atomicsWaitCalls += 1;
    throw new Error('Atomics.wait must not be called in async helpers');
  });

  // 1. Competing async writers serialize cleanly without lost updates
  const counterFile = path.join(dir, 'counter.json');
  await writeJsonAtomicAsync(counterFile, { count: 0 });
  let inFlight = 0;
  let maxConcurrent = 0;
  let observedOwnerDoc = null;
  const writers = Array.from({ length: 6 }, (_, idx) =>
    withFileLockAsync(
      counterFile,
      async () => {
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        if (!observedOwnerDoc) {
          observedOwnerDoc = JSON.parse(fs.readFileSync(`${counterFile}.lock`, 'utf8'));
        }
        const cur = JSON.parse(await fs.promises.readFile(counterFile, 'utf8'));
        await new Promise((r) => setTimeout(r, 12));
        await writeJsonAtomicAsync(counterFile, { count: cur.count + 1, lastWriter: idx });
        inFlight -= 1;
        return cur.count + 1;
      },
      { maxWaitMs: 3000, staleMs: 5000, backoffMs: 5 }
    )
  );
  const results = await Promise.all(writers);
  assert.equal(results.every((r) => r.ok), true, 'all competing writers succeed');
  assert.equal(maxConcurrent, 1, 'critical section strictly serialized');
  assert.equal(JSON.parse(fs.readFileSync(counterFile, 'utf8')).count, 6);
  assert.equal(observedOwnerDoc.pid, process.pid);
  assert.equal(typeof observedOwnerDoc.token, 'string');
  assert.ok(observedOwnerDoc.token.length >= 16);
  assert.ok(observedOwnerDoc.createdAt > 0);
  assert.equal(fs.existsSync(`${counterFile}.lock`), false, 'lockfile removed cleanly');

  // 2. Expired holder CANNOT unlink successor's lock after stale takeover
  const staleLockPath = path.join(dir, 'expiry.lock');
  let holderBToken = '';
  let releaseHolderA;
  let releaseHolderB;
  const holderAEntered = new Promise((resolve) => {
    void withFileLockAsync(
      staleLockPath,
      async () => {
        resolve();
        await new Promise((r) => {
          releaseHolderA = r;
        });
        return 'A';
      },
      { staleMs: 40, maxWaitMs: 500 }
    );
  });
  await holderAEntered;
  // Wait for Holder A's lock to become stale
  await new Promise((r) => setTimeout(r, 60));

  let holderBEnteredResolve;
  const holderBEntered = new Promise((r) => {
    holderBEnteredResolve = r;
  });
  const holderBPromise = withFileLockAsync(
    staleLockPath,
    async () => {
      const doc = JSON.parse(fs.readFileSync(staleLockPath, 'utf8'));
      holderBToken = doc.token;
      holderBEnteredResolve();
      await new Promise((r) => {
        releaseHolderB = r;
      });
      return 'B';
    },
    { staleMs: 40, maxWaitMs: 500, backoffMs: 5 }
  );
  await holderBEntered;
  assert.ok(holderBToken.length > 0, 'Holder B acquired lock after stale takeover');

  // Now expired Holder A completes and attempts its finally-block release
  releaseHolderA();
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(fs.existsSync(staleLockPath), true, 'expired Holder A must NOT unlink Holder B lock');
  const stillOwner = JSON.parse(fs.readFileSync(staleLockPath, 'utf8'));
  assert.equal(stillOwner.token, holderBToken, 'lock token still belongs to successor Holder B');

  // Third contender is blocked while Holder B holds lock (use generous staleMs so B is not stale)
  const blocked = await withFileLockAsync(staleLockPath, async () => 'C', { maxWaitMs: 15, staleMs: 5000, backoffMs: 5 });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, 'file_locked');
  assert.equal(blocked.retryable, true);

  // Release Holder B and verify lock cleanup
  releaseHolderB();
  const resB = await holderBPromise;
  assert.deepEqual(resB, { ok: true, value: 'B' });
  assert.equal(fs.existsSync(staleLockPath), false);

  // 3. writeFileAtomicAsync: followSymlink, preserveMode, explicit mode, cleanup on failure
  const realTarget = path.join(dir, 'real-target.txt');
  const symPath = path.join(dir, 'link-target.txt');
  fs.writeFileSync(realTarget, 'initial', 'utf8');
  if (process.platform !== 'win32') {
    fs.chmodSync(realTarget, 0o600);
    fs.symlinkSync(realTarget, symPath);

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

  // 4. renameWithWinRetryAsync: retryBudget + async backoff + temp cleanup on failure
  const transient = ['EPERM', 'EBUSY', 'EACCES'];
  const delays = [];
  let renameAttempts = 0;
  await renameWithWinRetryAsync('a.tmp', 'a.json', {
    platform: 'win32',
    retryBudget: { maxAttempts: 5, backoffMs: 10, backoffFactor: 2, maxDelayMs: 50 },
    renameFn: async () => {
      const code = transient[renameAttempts++];
      if (code) throw Object.assign(new Error(code), { code });
    },
    sleepFn: async (ms) => {
      delays.push(ms);
    },
  });
  assert.equal(renameAttempts, 4);
  assert.deepEqual(delays, [10, 20, 40]);

  const failDir = path.join(dir, 'fail-cleanup');
  fs.mkdirSync(failDir, { recursive: true });
  await assert.rejects(
    () =>
      writeFileAtomicAsync(path.join(failDir, 'x.txt'), 'boom', {
        platform: 'win32',
        retryBudget: { maxAttempts: 2, backoffMs: 1 },
        renameFn: async () => {
          throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
        },
        sleepFn: async () => {},
      }),
    /EBUSY/
  );
  assert.deepEqual(fs.readdirSync(failDir), [], 'failed writeFileAtomicAsync leaves zero orphan temp files');
  assert.equal(atomicsWaitCalls, 0, 'zero Atomics.wait calls across all async lock and atomic write operations');
});
