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
