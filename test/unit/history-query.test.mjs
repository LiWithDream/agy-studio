import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { authorizeHistory, historyWorkspace } from '../../core/shared/history-scope.mjs';
import { buildHistoryQuery, queryHistory } from '../../core/shared/history-query.mjs';
import { makeTempDir } from '../helpers/tmp.mjs';
import fs from 'node:fs';

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec([
    'CREATE TABLE events (id INTEGER PRIMARY KEY,cid,step,kind,body,ts)',
    "CREATE VIRTUAL TABLE events_fts USING fts5(body,tokenize='trigram')",
    'CREATE TABLE sessions (cid,title,parentCid)',
    "INSERT INTO sessions VALUES ('local','test','other'),('other','outside',NULL)",
    'CREATE TABLE links (cid,parentCid)',
    'CREATE TABLE file_touches (cid,step,file)',
    "INSERT INTO file_touches VALUES ('local',1,'src/100%.mjs')",
  ].join(';'));
  const add = (step, kind, body, cid = 'local') => {
    db.prepare('INSERT INTO events VALUES (?,?,?,?,?,?)').run(step, cid, step, kind, body, Date.UTC(2026, 0, step));
    db.prepare('INSERT INTO events_fts(rowid,body) VALUES (?,?)').run(step, body);
  };
  const scope = { active: 'fixture', ids: ['local'], allowed: new Set(['local']) };
  const search = (query, args = {}) => queryHistory({ db }, 'search', { query, ...args }, scope, 'key');
  add(1, 'prompt', '关键词 test "OR" 100%');
  add(2, 'answer', '关键词 file_name');
  add(3, 'tool_result', '关键词 关键词 关键词');
  add(4, 'tool_call', '关键词 | 1000');
  add(5, 'prompt', '关键词', 'other');
  return { search, scope, db, add };
}

test('FTS5 trigram literal CJK and quoted phrases return ranked matches without hardcoded kind bias', t => {
  const { search } = fixture(t);
  const q = buildHistoryQuery('search', { query: '关键词' }, []);
  assert.match(q.sql, /MATCH \?/);
  // Two-phase query: Phase 1 selects only id/rank/ts and keeps scope filter before LIMIT.
  assert.doesNotMatch(q.sql, /GROUP_CONCAT/);
  assert.doesNotMatch(q.sql, /\be\.body\b/);
  assert.match(q.sql, /e\.cid IN \(SELECT value FROM json_each\(\?\)\)/);
  assert.equal(search('关键词').rows.length, 4);
  assert.deepEqual(search('test "OR"').rows.map(r => r.step), [1]);
  assert.equal(search('关键词" OR "other').rows.length, 0);
  assert.throws(() => search('abc', { sql: 'SELECT 1' }), /invalid_request/);
  assert.throws(() => search('abc', { sort: 'step; DELETE FROM sessions' }), /invalid_request/);
});

test('short CJK LIKE escapes percent and underscore, filters by file, date, kind and order', t => {
  const { search } = fixture(t);
  for (const term of ['词', '关键']) {
    assert.match(buildHistoryQuery('search', { query: term }, []).sql, /LIKE \? ESCAPE/);
    assert.equal(search(term).rows.length, 4);
  }
  assert.deepEqual(search('%').rows.map(r => r.step), [1]);
  assert.deepEqual(search('_').rows.map(r => r.step), [2]);
  assert.deepEqual(search('词', { file: '100%' }).rows.map(r => r.step), [1]);
  assert.deepEqual(search('词', { kind: 'tool_call' }).rows.map(r => r.step), [4]);
  assert.deepEqual(search('关键词', { fromDate: '2026-01-02', toDate: '2026-01-03', sort: 'newest' })
    .rows.map(r => r.step), [3, 2]);
});

test('query caps rows and serialized bytes and rejects cursor replay across scopes or filters', t => {
  const { search, add, scope } = fixture(t);
  for (let i = 6; i < 70; i++) add(i, 'answer', 'limit item ' + i);
  assert.equal(search('limit item', { limit: 1000 }).rows.length, 50);
  const first = search('关键词', { limit: 1 });
  assert.ok(first.cursor);
  const second = search('关键词', { limit: 1, cursor: first.cursor });
  assert.equal(second.rows.length, 1);
  assert.notEqual(second.rows[0].step, first.rows[0].step);
  assert.throws(() => search('limit item', { limit: 1, cursor: first.cursor }), /invalid_request/);
  add(70, 'prompt', 'large' + '文'.repeat(35000));
  const bounded = search('large');
  assert.ok(Buffer.byteLength(JSON.stringify(bounded)) < 32768);
  assert.equal(bounded.rows[0].truncated, true);
  scope.active = 'different';
  assert.throws(() => search('关键词', { limit: 1, cursor: first.cursor }), /invalid_request/);
});

test('bound scope rejects forged, mixed and unscoped sessions, parent escapes and broadening', t => {
  const root = makeTempDir('history-scope-', t);
  const workspaceRoot = path.join(root, 'work space');
  const child = path.join(workspaceRoot, 'child');
  const outside = path.join(root, 'work space-two');
  fs.mkdirSync(child, { recursive: true });
  fs.mkdirSync(outside);
  const session = (cid, ...paths) => ({ cid, workspace_uris: JSON.stringify(paths.map(p => pathToFileURL(p).href)) });
  const sessions = [session('local', workspaceRoot), session('child', child), session('other', outside),
    session('mixed', workspaceRoot, outside), session('empty'), session('../bad', workspaceRoot)];
  const scope = (params, op = 'list') => authorizeHistory(sessions, { workspaceRoot }, params, op);
  assert.deepEqual(scope({}).ids, ['local', 'child']);
  assert.deepEqual(scope({ workspace: 'child' }).ids, ['child']);
  assert.deepEqual(scope({ conversationIds: ['local'] }).ids, ['local']);
  assert.deepEqual(authorizeHistory(sessions, { currentCid: 'child' }, {}, 'list').ids, ['child']);
  for (const params of [{ scope: 'all' }, { scope: 'unscoped' }, { workspace: outside }, { workspace: '..' },
    { conversationId: 'other' }, { conversationId: 'forged' }, { conversationId: '../bad' },
    { conversationIds: ['local', 'empty'] }, { parentCid: 'other' }]) {
    assert.throws(() => scope(params), /forbidden/);
  }
  assert.throws(() => scope({}, 'read'), /forbidden/);
  assert.throws(() => scope({}, 'brief'), /forbidden/);
  assert.throws(() => historyWorkspace(undefined, workspaceRoot), /forbidden/);
});

test('history denies broad container roots for workspace and session bindings, not their projects', t => {
  const home = os.homedir();
  const gemini = path.join(home, '.gemini');
  for (const root of [home, path.dirname(home), os.tmpdir(), gemini, path.join(gemini, 'antigravity')]) {
    assert.throws(() => historyWorkspace(root), /forbidden/);
    const row = { cid: 'session', workspace_uris: JSON.stringify([pathToFileURL(root).href]) };
    assert.throws(() => authorizeHistory([row], { currentCid: row.cid }, {}, 'list'), /forbidden/);
  }
  const project = makeTempDir('history-project-', t);
  const child = path.join(project, 'src');
  fs.mkdirSync(child);
  assert.equal(historyWorkspace(project).active, project);
  assert.equal(historyWorkspace(project, 'src').active, child);
});

test('linked worktree gains main identity only with reciprocal Git markers', t => {
  const root = makeTempDir('history-worktree-', t);
  const main = path.join(root, 'main'), tree = path.join(root, 'tree');
  const git = path.join(main, '.git', 'worktrees', 'tree');
  fs.mkdirSync(git, { recursive: true });
  fs.mkdirSync(tree);
  fs.writeFileSync(path.join(tree, '.git'), 'gitdir: ' + git);
  fs.writeFileSync(path.join(git, 'commondir'), '../..');
  assert.equal(historyWorkspace(tree).roots.length, 1);
  fs.writeFileSync(path.join(git, 'gitdir'), path.join(tree, '.git'));
  assert.deepEqual(historyWorkspace(tree).roots, [tree, main]);
});
