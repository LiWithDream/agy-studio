import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { threadId } from 'node:worker_threads';
import { makeTempDir } from '../helpers/tmp.mjs';
import { transcriptPaths } from '../../core/shared/transcript.mjs';
import { HistoryIndexStore } from '../../core/daemon/services/history-index-store.mjs';
import { createHistoryIndexService } from '../../core/daemon/services/history-index-service.mjs';

const cid = 'history-session';
const line = row => JSON.stringify(row) + '\n';
const prompt = (step_index, content) => line({ type: 'USER_INPUT', source: 'USER', step_index, content });

function fixture(t) {
  const root = makeTempDir('agy-history-', t);
  const opts = {
    stateDir: path.join(root, 'state'),
    brainDir: path.join(root, 'brain'),
    summariesDbPath: path.join(root, 'conversation_summaries.db'),
  };
  const paths = transcriptPaths(cid, opts);
  const workspaceRoot = path.join(root, 'workspace');
  const other = path.join(root, 'other');
  fs.mkdirSync(path.dirname(paths.full), { recursive: true });
  fs.mkdirSync(workspaceRoot);
  fs.mkdirSync(other);
  const db = new DatabaseSync(opts.summariesDbPath);
  try {
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, workspace_uris TEXT, title TEXT, parent_conversation_id TEXT)`);
    db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?)')
      .run(cid, JSON.stringify([pathToFileURL(workspaceRoot).href]), 'Index test', 'parent-session');
  } finally {
    db.close();
  }
  return { opts, paths, workspaceRoot, other };
}

const mark = db => db.prepare('SELECT * FROM watermarks WHERE cid=?').get(cid);
const bodies = db => db.prepare('SELECT body FROM events ORDER BY step').all().map(r => r.body);
const matches = (db, term) => db.prepare('SELECT count(*) AS n FROM events_fts WHERE events_fts MATCH ?')
  .get(term).n;

test('anchors MCP returns forbidden from a home cwd before attempting IPC', t => {
  const root = makeTempDir('history-home-', t);
  const home = path.join(root, 'home'), repo = path.join(home, 'dev', 'repo');
  const gemini = path.join(home, '.gemini');
  fs.mkdirSync(path.join(gemini, 'antigravity'), { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  const server = fileURLToPath(new URL('../../studio/plugin/maga-anchors/mcp/anchors-mcp-server.mjs', import.meta.url));
  const input = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'history_search', arguments: {} } });
  function request(cwd) {
    const response = execFileSync(process.execPath, [server], {
      cwd, windowsHide: true, input: input + '\n', encoding: 'utf8', timeout: 10000,
      env: { ...process.env, HOME: home, USERPROFILE: home, AGY_STUDIO_STATE_DIR: path.join(root, 'offline') },
    });
    const { result } = JSON.parse(response);
    assert.equal(result.isError, true);
    return JSON.parse(result.content[0].text).error;
  }
  assert.equal(request(home), 'forbidden');
  assert.equal(request(gemini), 'forbidden');
  assert.equal(request(path.join(gemini, 'antigravity')), 'forbidden');
  assert.equal(request(repo), 'unavailable');
});

test('history WAL writer lock, incremental watermark, partial UTF-8 tail and restart idempotency', t => {
  const { opts, paths } = fixture(t);
  const first = prompt(1, '第一条');
  const second = Buffer.from(prompt(2, '第二条'));
  const split = second.indexOf(Buffer.from('二')) + 1;
  fs.writeFileSync(paths.compact, Buffer.concat([Buffer.from(first), second.subarray(0, split)]));
  let store = new HistoryIndexStore(opts);
  try {
    const { db } = store;
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.ok(db.prepare('PRAGMA busy_timeout').get().timeout > 0);
    assert.throws(() => new HistoryIndexStore(opts), /history_writer_locked/);
    assert.equal(store.sync().fresh, true);
    assert.deepEqual(bodies(db), ['第一条']);
    assert.equal(mark(db).offset, Buffer.byteLength(first));
    const id = db.prepare('SELECT id FROM events').get().id;
    fs.appendFileSync(paths.compact, second.subarray(split));
    assert.equal(store.sync().indexed, 1);
    assert.deepEqual(bodies(db), ['第一条', '第二条']);
    assert.equal(db.prepare('SELECT id FROM events WHERE step=1').get().id, id);
    assert.equal(mark(db).offset, fs.statSync(paths.compact).size);
    const watermark = mark(db);
    store.close();
    store = new HistoryIndexStore(opts);
    assert.equal(store.sync().indexed, 0);
    assert.deepEqual(mark(store.db), watermark);
    assert.equal(matches(store.db, '第二条'), 1);
  } finally {
    store.close();
  }
});

test('slow summaries refresh does not consume the transcript budget and successful refreshes are debounced', t => {
  const { opts, paths } = fixture(t);
  fs.writeFileSync(paths.full, Array.from({ length: 96 }, (_, i) => prompt(i, 'goal ' + i)).join(''));
  const store = new HistoryIndexStore(opts);
  try {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const refresh = store.refreshSessions.bind(store);
    const spy = t.mock.method(store, 'refreshSessions', () => {
      refresh();
      now += 500;
    });
    const target = { conversationId: cid, maxSessions: 1, budgetMs: 350 };
    assert.equal(store.sync(target).pending, 0);
    assert.ok(mark(store.db).stamp);
    assert.equal(bodies(store.db).at(-1), 'goal 95');
    store.sync(target);
    assert.equal(spy.mock.callCount(), 1);
    store.sync({ ...target, conversationId: 'new-session' });
    assert.equal(spy.mock.callCount(), 2);
    store.sync({ ...target, forceRefresh: true });
    assert.equal(spy.mock.callCount(), 3);
    now += 5001;
    store.sync(target);
    assert.equal(spy.mock.callCount(), 4);
  } finally {
    store.close();
  }
});

test('query sync yields between complete records and resumes without a new write', t => {
  const { opts, paths } = fixture(t);
  const rows = Array.from({ length: 100 }, (_, i) => prompt(i, 'line ' + i));
  fs.writeFileSync(paths.compact, rows.join(''));
  const store = new HistoryIndexStore(opts);
  try {
    assert.equal(store.sync({ conversationId: cid, budgetMs: 0 }).pending, 1);
    const count = bodies(store.db).length;
    assert.ok(count > 0 && count < rows.length);
    assert.equal(mark(store.db).stamp, '');
    assert.equal(mark(store.db).offset, Buffer.byteLength(rows.slice(0, count).join('')));
    assert.equal(store.sync().pending, 0);
    assert.ok(mark(store.db).stamp);
    assert.equal(matches(store.db, 'line'), rows.length);
  } finally {
    store.close();
  }
});

test('same-step rewrite, truncation, replacement and full/compact switch remove stale FTS and derived rows', t => {
  const { opts, paths } = fixture(t);
  fs.writeFileSync(paths.compact, prompt(0, 'original') + line({
    type: 'PLANNER_RESPONSE', step_index: 1, handoffCid: 'handoff-session', tool_calls: [
      { name: 'write_file', id: 'edit', args: { TargetFile: 'source.mjs' } },
      { name: 'run_command', id: 'check', args: { CommandLine: 'node --test' } },
    ],
  }));
  const store = new HistoryIndexStore(opts);
  try {
    const { db } = store;
    store.sync();
    assert.equal(db.prepare('SELECT file FROM file_touches').get().file, 'source.mjs');
    assert.equal(db.prepare('SELECT parentCid FROM links WHERE step=1').get().parentCid, 'handoff-session');
    assert.equal(db.prepare('SELECT status FROM commands').get().status, 'UNKNOWN');
    fs.appendFileSync(paths.compact, line({ type: 'GENERIC', step_index: 2, tool_call_id: 'check', exit_code: 0 }));
    store.sync();
    assert.equal(db.prepare('SELECT status FROM commands').get().status, 'PASS');
    fs.appendFileSync(paths.compact, prompt(1, 'rewritten'));
    store.sync();
    assert.equal(matches(db, 'source'), 0);
    assert.equal(matches(db, 'rewritten'), 1);
    assert.equal(db.prepare('SELECT * FROM file_touches').get(), undefined);
    assert.equal(db.prepare('SELECT * FROM commands').get(), undefined);
    assert.equal(db.prepare('SELECT * FROM links WHERE step=1').get(), undefined);
    assert.equal(db.prepare('SELECT parentCid FROM links WHERE step=-1').get().parentCid, 'parent-session');
    fs.writeFileSync(paths.compact, prompt(0, 'smaller'));
    store.sync();
    assert.deepEqual(bodies(db), ['smaller']);
    fs.writeFileSync(paths.compact, prompt(0, 'changed') + prompt(1, 'appended'));
    store.sync();
    assert.deepEqual(bodies(db), ['changed', 'appended']);
    fs.renameSync(paths.compact, paths.compact + '.old');
    fs.writeFileSync(paths.compact, prompt(0, 'rotated') + prompt(1, 'appended'));
    assert.equal(store.readFull(cid, 0), null);
    store.sync();
    assert.deepEqual(bodies(db), ['rotated', 'appended']);
    fs.writeFileSync(paths.full, prompt(0, 'preferred'));
    store.sync();
    assert.equal(mark(db).source, 'full');
    assert.deepEqual(bodies(db), ['preferred']);
    assert.equal(matches(db, 'appended'), 0);
    fs.unlinkSync(paths.full);
    store.sync();
    assert.equal(mark(db).source, 'compact');
    assert.deepEqual(bodies(db), ['rotated', 'appended']);
    assert.equal(matches(db, 'preferred'), 0);
  } finally {
    store.close();
  }
});

test('history batch rollback includes watermark, FTS and derived rows; summary failures retain stale snapshot', t => {
  const { opts, paths } = fixture(t);
  fs.writeFileSync(paths.full, prompt(1, 'committed'));
  const store = new HistoryIndexStore(opts);
  try {
    const { db } = store;
    store.sync();
    const watermark = mark(db);
    db.exec(`CREATE TRIGGER fail_write BEFORE INSERT ON watermarks BEGIN SELECT RAISE(ABORT,'fail'); END`);
    fs.appendFileSync(paths.full, line({
      type: 'PLANNER_RESPONSE', step_index: 2, tool_calls: [{ name: 'edit_file', args: { Path: 'pending.txt' } }],
    }));
    assert.equal(store.sync().failed, 1);
    assert.deepEqual(mark(db), watermark);
    assert.deepEqual(bodies(db), ['committed']);
    assert.equal(matches(db, 'pending'), 0);
    assert.equal(db.prepare('SELECT * FROM file_touches').get(), undefined);
    db.exec('DROP TRIGGER fail_write');
    assert.equal(store.sync().indexed, 1);
    assert.equal(matches(db, 'pending'), 1);
    fs.renameSync(opts.summariesDbPath, opts.summariesDbPath + '.saved');
    assert.equal(store.sync().fresh, false);
    assert.equal(db.prepare('SELECT title FROM sessions').get().title, 'Index test');
    assert.equal(store.readFull(cid, 1), null);
    fs.renameSync(opts.summariesDbPath + '.saved', opts.summariesDbPath);
    assert.equal(store.sync().fresh, true);
    assert.equal(store.readFull(cid, 1), 'committed');
    const summaries = new DatabaseSync(opts.summariesDbPath);
    try {
      summaries.exec("UPDATE conversation_summaries SET workspace_uris='[]'");
    } finally {
      summaries.close();
    }
    assert.equal(store.sync({ maxSessions: 0 }).fresh, true);
    assert.equal(mark(db), undefined);
    assert.equal(matches(db, 'committed'), 0);
    assert.equal(store.readFull(cid, 1), null);
  } finally {
    store.close();
  }
});

test('cold list and search prioritize scoped sessions, report remaining work and serve a long cold brief', async t => {
  const { opts, paths, workspaceRoot, other } = fixture(t);
  const db = new DatabaseSync(opts.summariesDbPath);
  try {
    const insert = db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,NULL)');
    const uris = dir => JSON.stringify([pathToFileURL(dir).href]);
    // Fill the startup batch with unrelated sessions that have no transcript.
    for (let i = 0; i < 120; i++) insert.run('aaa-' + i, uris(other), 'other');
    for (let i = 0; i < 10; i++) {
      const id = 'cold-' + i;
      insert.run(id, uris(workspaceRoot), id);
      const { full } = transcriptPaths(id, opts);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, prompt(1, 'workspace item ' + i));
    }
  } finally { db.close(); }
  fs.writeFileSync(paths.full, Array.from({ length: 96 }, (_, i) => prompt(i, 'cold goal ' + i)).join(''));
  const service = createHistoryIndexService(opts);
  try {
    const startup = await service.start();
    assert.equal(startup.pending, 131);
    const binding = { workspaceRoot };
    const list = await service.request('list', {}, binding);
    assert.ok(list.rows.length > 0 && list.rows.length <= 8);
    assert.equal(list.pendingSessions, 11 - list.rows.length);
    const search = await service.request('search', { query: 'workspace item', conversationIds: ['cold-9'] }, binding);
    assert.deepEqual(search.rows.map(row => row.conversationId), ['cold-9']);
    assert.equal(search.pendingSessions, 0);
    const result = await service.request('brief', { conversationId: cid }, binding);
    assert.equal(result.ok, true);
    assert.match(result.brief, /step 95.*cold goal 95/);
  } finally { await service.close(); }
});

test('worker thread isolates history reads, reauthorizes full reads and redacts beyond index truncation', async t => {
  const { opts, paths, workspaceRoot, other } = fixture(t);
  const body = 'prefix ' + 'x'.repeat(4300) + ' token=privateFixture only-in-full';
  fs.writeFileSync(paths.full, prompt(8, body));
  const service = createHistoryIndexService(opts);
  const params = { conversationId: cid, step: 8, full: true };
  try {
    await service.start();
    const short = await service.request('read', { ...params, full: false }, { workspaceRoot });
    assert.equal(short.ok, true);
    assert.ok(Number.isInteger(short.threadId) && short.threadId !== threadId);
    assert.equal(short.rows[0].body.length, 4000);
    const full = await service.request('read', params, { workspaceRoot });
    assert.equal(full.ok, true);
    assert.match(full.rows[0].body, /only-in-full/);
    assert.doesNotMatch(JSON.stringify(full), /privateFixture/);
    const denied = await service.request('read', params, { workspaceRoot: other });
    assert.equal(denied.ok, false);
    assert.doesNotMatch(JSON.stringify(denied), /only-in-full/);
  } finally {
    await service.close();
  }
});

test('external-content FTS5 pragmas, INSERT/UPDATE/DELETE/CASCADE triggers and integrity-check', t => {
  const { opts, paths } = fixture(t);
  fs.writeFileSync(paths.full, prompt(1, 'alpha worktree') + prompt(2, 'beta daemon'));
  const store = new HistoryIndexStore(opts);
  try {
    const { db } = store;
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
    assert.equal(db.prepare('PRAGMA mmap_size').get().mmap_size, 268435456);
    assert.equal(db.prepare('PRAGMA cache_size').get().cache_size, -65536);
    const ftsSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='events_fts'").get().sql;
    assert.match(ftsSql, /content='events'/);
    assert.match(ftsSql, /content_rowid='id'/);
    assert.match(ftsSql, /tokenize='trigram'/);

    store.sync();
    assert.equal(matches(db, 'worktree'), 1);
    assert.equal(matches(db, 'daemon'), 1);
    db.exec("INSERT INTO events_fts(events_fts) VALUES('integrity-check')");

    // UPDATE trigger sync (both body change and non-body metadata update with guarded WHEN clause)
    db.prepare('UPDATE events SET ts=? WHERE cid=? AND step=1').run(12345, cid);
    assert.equal(matches(db, 'worktree'), 1);
    db.prepare('UPDATE events SET body=? WHERE cid=? AND step=1').run('gamma updated', cid);
    assert.equal(matches(db, 'worktree'), 0);
    assert.equal(matches(db, 'gamma'), 1);
    db.exec("INSERT INTO events_fts(events_fts) VALUES('integrity-check')");

    // Replacement in applyBatch
    fs.appendFileSync(paths.full, prompt(2, 'replaced beta'));
    store.sync();
    assert.equal(matches(db, 'daemon'), 0);
    assert.equal(matches(db, 'replaced'), 1);
    db.exec("INSERT INTO events_fts(events_fts) VALUES('integrity-check')");

    // Idle FTS optimize
    assert.equal(store.optimizeFts(), true);
    assert.equal(store.optimizeFts(), false);
    db.exec("INSERT INTO events_fts(events_fts) VALUES('integrity-check')");

    // Cascaded DELETE from sessions via refreshSessions
    const summaries = new DatabaseSync(opts.summariesDbPath);
    try {
      summaries.exec('DELETE FROM conversation_summaries');
    } finally {
      summaries.close();
    }
    store.refreshSessions();
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events').get().n, 0);
    assert.equal(matches(db, 'gamma'), 0);
    assert.equal(matches(db, 'replaced'), 0);
    db.exec("INSERT INTO events_fts(events_fts) VALUES('integrity-check')");
  } finally {
    store.close();
  }
});

test('legacy FTS5 migration is resumable, preserves old FTS on failure, checks disk space for VACUUM, and passes integrity-check', async t => {
  const { opts, workspaceRoot } = fixture(t);
  fs.mkdirSync(opts.stateDir, { recursive: true });
  const dbPath = path.join(opts.stateDir, 'history-index.sqlite');
  const legacy = new DatabaseSync(dbPath);
  try {
    legacy.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE sessions (cid TEXT PRIMARY KEY, workspace_uris TEXT NOT NULL, title TEXT, parentCid TEXT, updatedAt INTEGER);
      CREATE TABLE watermarks (cid TEXT PRIMARY KEY REFERENCES sessions ON DELETE CASCADE, source TEXT, identity TEXT, stamp TEXT, offset INTEGER, digest TEXT);
      CREATE TABLE events (id INTEGER PRIMARY KEY, cid TEXT REFERENCES sessions ON DELETE CASCADE, step INTEGER, kind TEXT, body TEXT, ts INTEGER, offset INTEGER, bytes INTEGER, digest TEXT, evidence TEXT, UNIQUE(cid,step));
      CREATE INDEX events_ts ON events(ts);
      CREATE VIRTUAL TABLE events_fts USING fts5(body, tokenize='trigram');
      CREATE TABLE links (cid TEXT REFERENCES sessions ON DELETE CASCADE, step INTEGER, parentCid TEXT, PRIMARY KEY(cid,step,parentCid));
      CREATE TRIGGER index_event AFTER INSERT ON events BEGIN INSERT INTO events_fts(rowid,body) VALUES(new.id,new.body); END;
      CREATE TRIGGER remove_event AFTER DELETE ON events BEGIN DELETE FROM events_fts WHERE rowid=old.id; DELETE FROM links WHERE cid=old.cid AND step=old.step; END;
      CREATE TABLE file_touches (cid TEXT, step INTEGER, file TEXT, PRIMARY KEY(cid,step,file), FOREIGN KEY(cid,step) REFERENCES events(cid,step) ON DELETE CASCADE);
      CREATE TABLE commands (cid TEXT, step INTEGER, command TEXT, status TEXT, resultStep INTEGER, FOREIGN KEY(cid,step) REFERENCES events(cid,step) ON DELETE CASCADE);
    `);
    legacy.prepare('INSERT INTO sessions VALUES (?,?,?,?,?)')
      .run(cid, JSON.stringify([pathToFileURL(workspaceRoot).href]), 'Legacy', '', 1000);
    const ins = legacy.prepare('INSERT INTO events(cid,step,kind,body,ts,offset,bytes,digest,evidence) VALUES (?,?,?,?,?,?,?,?,?)');
    for (let i = 1; i <= 6; i++) {
      ins.run(cid, i, 'answer', `legacy_token item_${i}`, 1000 + i, 0, 10, 'd', '{}');
    }
  } finally {
    legacy.close();
  }

  // Test insufficient disk space skip + resumable chunked migration + failure preservation
  const lowDisk = () => ({ bavail: 0n, bsize: 4096n });
  let store = new HistoryIndexStore({ ...opts, statfsSync: lowDisk });
  try {
    assert.equal(store.needsFtsMigration(), true);
    assert.equal(matches(store.db, 'legacy_token'), 6);

    // Chunk 1: migrate only 2 rows, verify resumable progress and intact legacy FTS
    const step1 = store.migrateFtsStep({ budgetMs: 0, batchSize: 2 });
    assert.equal(step1.done, false);
    assert.equal(step1.migratedRows, 2);
    assert.equal(store.needsFtsMigration(), true);
    assert.equal(matches(store.db, 'legacy_token'), 6);

    // Simulate failure during chunk 2 via trigger on history_meta
    store.db.exec("CREATE TRIGGER fail_mig BEFORE INSERT ON history_meta BEGIN SELECT RAISE(ABORT, 'mig_fail'); END");
    assert.throws(() => store.migrateFtsStep({ budgetMs: 0, batchSize: 2 }), /mig_fail/);
    // Legacy FTS must remain intact
    assert.equal(store.needsFtsMigration(), true);
    assert.equal(matches(store.db, 'legacy_token'), 6);
    store.db.exec('DROP TRIGGER fail_mig');

    // Close and reopen to prove cross-restart resumability
    store.close();
    store = new HistoryIndexStore({ ...opts, statfsSync: lowDisk });
    assert.equal(store.needsFtsMigration(), true);

    const done = store.migrateFts({ batchSize: 2, vacuum: true });
    assert.equal(done.done, true);
    assert.equal(done.migratedRows, 4); // resumed from row 2, migrated remaining 4
    assert.equal(done.vacuumed, false);
    assert.equal(done.vacuumSkippedReason, 'insufficient_disk_space');
    assert.equal(store.needsFtsMigration(), false);
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 2);
    assert.equal(matches(store.db, 'legacy_token'), 6);
    store.db.exec("INSERT INTO events_fts(events_fts) VALUES('integrity-check')");
    const ftsSql = store.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='events_fts'").get().sql;
    assert.match(ftsSql, /content='events'/);
  } finally {
    store.close();
  }
});

test('P1-1: worker keeps sessions fresh during legacy migration and falls back to legacy index after 3 chunk errors', async t => {
  const { opts, paths, workspaceRoot } = fixture(t);
  fs.mkdirSync(opts.stateDir, { recursive: true });
  const dbPath = path.join(opts.stateDir, 'history-index.sqlite');
  const legacy = new DatabaseSync(dbPath);
  try {
    legacy.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE history_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE sessions (cid TEXT PRIMARY KEY, workspace_uris TEXT NOT NULL, title TEXT, parentCid TEXT, updatedAt INTEGER);
      CREATE TABLE watermarks (cid TEXT PRIMARY KEY REFERENCES sessions ON DELETE CASCADE, source TEXT, identity TEXT, stamp TEXT, offset INTEGER, digest TEXT);
      CREATE TABLE events (id INTEGER PRIMARY KEY, cid TEXT REFERENCES sessions ON DELETE CASCADE, step INTEGER, kind TEXT, body TEXT, ts INTEGER, offset INTEGER, bytes INTEGER, digest TEXT, evidence TEXT, UNIQUE(cid,step));
      CREATE INDEX events_ts ON events(ts);
      CREATE VIRTUAL TABLE events_fts USING fts5(body, tokenize='trigram');
      CREATE TABLE links (cid TEXT REFERENCES sessions ON DELETE CASCADE, step INTEGER, parentCid TEXT, PRIMARY KEY(cid,step,parentCid));
      CREATE TRIGGER index_event AFTER INSERT ON events BEGIN INSERT INTO events_fts(rowid,body) VALUES(new.id,new.body); END;
      CREATE TRIGGER remove_event AFTER DELETE ON events BEGIN DELETE FROM events_fts WHERE rowid=old.id; DELETE FROM links WHERE cid=old.cid AND step=old.step; END;
      CREATE TABLE file_touches (cid TEXT, step INTEGER, file TEXT, PRIMARY KEY(cid,step,file), FOREIGN KEY(cid,step) REFERENCES events(cid,step) ON DELETE CASCADE);
      CREATE TABLE commands (cid TEXT, step INTEGER, command TEXT, status TEXT, resultStep INTEGER, FOREIGN KEY(cid,step) REFERENCES events(cid,step) ON DELETE CASCADE);
      CREATE TRIGGER fail_mig BEFORE INSERT ON history_meta BEGIN SELECT RAISE(ABORT, 'persistent_mig_fail'); END;
    `);
    legacy.prepare('INSERT INTO sessions VALUES (?,?,?,?,?)')
      .run(cid, JSON.stringify([pathToFileURL(workspaceRoot).href]), 'Legacy', '', 1000);
    legacy.prepare('INSERT INTO events(cid,step,kind,body,ts,offset,bytes,digest,evidence) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(cid, 1, 'answer', 'fallback_token legacy row', 1000, 0, 10, 'd', '{}');
  } finally {
    legacy.close();
  }
  fs.writeFileSync(paths.full, prompt(2, 'post_fallback_token fresh transcript'));
  const service = createHistoryIndexService({ ...opts, intervalMs: 40 });
  try {
    const startup = await service.start();
    assert.equal(startup.ok, true);
    assert.equal(startup.fresh, true, 'sessions must be fresh on legacy startup');
    // Wait for 3 consecutive chunk errors to trip fallback to intact legacy index.
    await new Promise(r => setTimeout(r, 250));
    const search = await service.request('search', { query: 'post_fallback_token' }, { workspaceRoot });
    assert.equal(search.ok, true);
    assert.equal(search.rows.length, 1);
    assert.match(search.rows[0].body, /post_fallback_token/);
  } finally {
    await service.close();
  }
});

test('P1-2: worker idle sync drains fts_v2_vacuum_pending after crash between swap commit and VACUUM', async t => {
  const { opts, workspaceRoot } = fixture(t);
  fs.mkdirSync(opts.stateDir, { recursive: true });
  const dbPath = path.join(opts.stateDir, 'history-index.sqlite');
  const legacy = new DatabaseSync(dbPath);
  try {
    legacy.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE sessions (cid TEXT PRIMARY KEY, workspace_uris TEXT NOT NULL, title TEXT, parentCid TEXT, updatedAt INTEGER);
      CREATE TABLE watermarks (cid TEXT PRIMARY KEY REFERENCES sessions ON DELETE CASCADE, source TEXT, identity TEXT, stamp TEXT, offset INTEGER, digest TEXT);
      CREATE TABLE events (id INTEGER PRIMARY KEY, cid TEXT REFERENCES sessions ON DELETE CASCADE, step INTEGER, kind TEXT, body TEXT, ts INTEGER, offset INTEGER, bytes INTEGER, digest TEXT, evidence TEXT, UNIQUE(cid,step));
      CREATE VIRTUAL TABLE events_fts USING fts5(body, tokenize='trigram');
      CREATE TABLE links (cid TEXT REFERENCES sessions ON DELETE CASCADE, step INTEGER, parentCid TEXT, PRIMARY KEY(cid,step,parentCid));
      CREATE TRIGGER index_event AFTER INSERT ON events BEGIN INSERT INTO events_fts(rowid,body) VALUES(new.id,new.body); END;
      CREATE TRIGGER remove_event AFTER DELETE ON events BEGIN DELETE FROM events_fts WHERE rowid=old.id; DELETE FROM links WHERE cid=old.cid AND step=old.step; END;
      CREATE TABLE file_touches (cid TEXT, step INTEGER, file TEXT, PRIMARY KEY(cid,step,file), FOREIGN KEY(cid,step) REFERENCES events(cid,step) ON DELETE CASCADE);
      CREATE TABLE commands (cid TEXT, step INTEGER, command TEXT, status TEXT, resultStep INTEGER, FOREIGN KEY(cid,step) REFERENCES events(cid,step) ON DELETE CASCADE);
    `);
    legacy.prepare('INSERT INTO sessions VALUES (?,?,?,?,?)')
      .run(cid, JSON.stringify([pathToFileURL(workspaceRoot).href]), 'Legacy', '', 1000);
    legacy.prepare('INSERT INTO events(cid,step,kind,body,ts,offset,bytes,digest,evidence) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(cid, 1, 'answer', 'vacuum_drain_token row', 1000, 0, 10, 'd', '{}');
  } finally {
    legacy.close();
  }
  // Complete swap without vacuum to leave fts_v2_vacuum_pending = '1'.
  const store = new HistoryIndexStore(opts);
  try {
    const res = store.migrateFts({ vacuum: false });
    assert.equal(res.done, true);
    assert.equal(res.vacuumed, false);
    assert.equal(store.db.prepare("SELECT value FROM history_meta WHERE key = 'fts_v2_vacuum_pending'").get()?.value, '1');
  } finally {
    store.close();
  }
  // Restart worker: idle sync must drain fts_v2_vacuum_pending.
  const service = createHistoryIndexService({ ...opts, intervalMs: 30 });
  try {
    assert.equal((await service.start()).ok, true);
    await new Promise(r => setTimeout(r, 150));
  } finally {
    await service.close();
  }
  const verify = new DatabaseSync(dbPath);
  try {
    assert.equal(verify.prepare("SELECT value FROM history_meta WHERE key = 'fts_v2_vacuum_pending'").get(), undefined);
    verify.exec("INSERT INTO events_fts(events_fts) VALUES('integrity-check')");
  } finally {
    verify.close();
  }
});
