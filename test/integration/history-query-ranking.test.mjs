import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { detectQueryIntent, queryHistory } from '../../core/shared/history-query.mjs';
import { makeTempDir } from '../helpers/tmp.mjs';

const DAY_MS = 86_400_000;

function createStore(t, workspaceDir) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec([
    'CREATE TABLE events (id INTEGER PRIMARY KEY,cid,step,kind,body,ts)',
    "CREATE VIRTUAL TABLE events_fts USING fts5(body,tokenize='trigram')",
    'CREATE TABLE sessions (cid,title,parentCid)',
    'CREATE TABLE links (cid,parentCid)',
    'CREATE TABLE file_touches (cid,step,file)',
  ].join(';'));

  let nextId = 1;
  const cids = new Set();
  const addSession = (cid, title = cid) => {
    if (cids.has(cid)) return;
    cids.add(cid);
    db.prepare('INSERT INTO sessions VALUES (?,?,NULL)').run(cid, title);
  };
  const add = ({ cid = 's1', step, kind, body, ts = Date.now(), files = [] }) => {
    addSession(cid);
    const id = nextId++;
    db.prepare('INSERT INTO events VALUES (?,?,?,?,?,?)').run(id, cid, step, kind, body, ts);
    db.prepare('INSERT INTO events_fts(rowid,body) VALUES (?,?)').run(id, body);
    for (const file of files) {
      db.prepare('INSERT INTO file_touches VALUES (?,?,?)').run(cid, step, file);
    }
  };
  const scope = () => ({ active: workspaceDir, roots: [workspaceDir], ids: [...cids], allowed: new Set(cids) });
  const search = (query, extra = {}) => queryHistory({ db }, 'search', { query, ...extra }, scope(), 'test-key');
  return { db, add, addSession, search };
}

test('query intent boosts tool_result for error/file queries and prompt/answer for decision queries', t => {
  const dir = makeTempDir('history-rank-intent-', t);
  const { add, search } = createStore(t, dir);
  const now = Date.now();

  assert.equal(detectQueryIntent('TypeError in core/shared/history-query.mjs'), 'diagnostic');
  assert.equal(detectQueryIntent('why did we forbid force push'), 'decision');
  assert.equal(detectQueryIntent('hello world'), 'neutral');

  add({ step: 1, kind: 'prompt', body: 'Fix TypeError in core/shared/history-query.mjs', ts: now });
  add({ step: 2, kind: 'answer', body: 'Investigating TypeError in core/shared/history-query.mjs', ts: now });
  add({ step: 3, kind: 'tool_result', body: 'TypeError in core/shared/history-query.mjs at line 42', ts: now });
  add({ step: 4, kind: 'tool_call', body: 'node --test for TypeError in core/shared/history-query.mjs', ts: now });

  const diag = search('TypeError in core/shared/history-query.mjs');
  assert.equal(diag.rows[0].kind, 'tool_result');
  assert.equal(diag.rows[1].kind, 'tool_call');

  add({ step: 10, kind: 'tool_result', body: 'why decision rationale for cache policy [log]', ts: now });
  add({ step: 11, kind: 'prompt', body: 'why decision rationale for cache policy [note]', ts: now });
  const dec = search('why decision rationale');
  assert.equal(dec.rows[0].kind, 'prompt');
  assert.equal(dec.rows[1].kind, 'tool_result');
});

test('veto/严禁 entries are immune to recency decay while normal old entries decay', t => {
  const dir = makeTempDir('history-rank-veto-', t);
  const { add, search } = createStore(t, dir);
  const now = Date.now();
  const ninetyDaysAgo = now - 90 * DAY_MS;
  const twoDaysAgo = now - 2 * DAY_MS;

  add({ step: 1, kind: 'answer', body: 'cache_policy old note alpha', ts: ninetyDaysAgo });
  add({ step: 2, kind: 'answer', body: 'cache_policy recent note beta', ts: twoDaysAgo });
  add({ step: 3, kind: 'answer', body: '严禁修改 cache_policy 持久化目录', ts: ninetyDaysAgo });

  const res = search('cache_policy');
  assert.deepEqual(res.rows.map(r => r.step), [3, 2, 1]);
});

test('recencyDecay: false disables recency decay', t => {
  const dir = makeTempDir('history-rank-decay-off-', t);
  const { add, search } = createStore(t, dir);
  const now = Date.now();
  const sixtyDaysAgo = now - 60 * DAY_MS;

  // Give the older entry stronger BM25 relevance (repeated term) than the newer entry.
  add({ step: 1, kind: 'answer', body: 'alpha_token alpha_token alpha_token alpha_token', ts: sixtyDaysAgo });
  add({ step: 2, kind: 'answer', body: 'alpha_token and lots of unrelated filler words '.repeat(4), ts: now });

  const withDecay = search('alpha_token', { recencyDecay: true });
  const withoutDecay = search('alpha_token', { recencyDecay: false });
  assert.equal(withDecay.rows[0].step, 2);
  assert.equal(withoutDecay.rows[0].step, 1);
  assert.throws(() => search('alpha_token', { recencyDecay: 'no' }), /invalid_request/);
});

test('empty or whitespace search query routes cleanly to recent-sessions listing', t => {
  const dir = makeTempDir('history-rank-empty-', t);
  const { add, search } = createStore(t, dir);
  const now = Date.now();

  add({ cid: 'older-session', step: 1, kind: 'prompt', body: 'first work', ts: now - 5 * DAY_MS });
  add({ cid: 'newer-session', step: 1, kind: 'prompt', body: 'latest work', ts: now - DAY_MS });

  for (const q of ['', '   ', undefined]) {
    const res = search(q);
    assert.deepEqual(res.rows.map(r => r.conversationId), ['newer-session', 'older-session']);
    assert.equal(res.rows[0].title, 'newer-session');
  }
});

test('dedup collapses near-duplicates, diversifies conversations, and defaults to limit 5', t => {
  const dir = makeTempDir('history-rank-dedup-', t);
  const { add, search } = createStore(t, dir);
  const now = Date.now();

  // Duplicate bodies in s1 should collapse to 1.
  add({ cid: 's1', step: 1, kind: 'answer', body: 'needle_item duplicate text', ts: now });
  add({ cid: 's1', step: 2, kind: 'answer', body: '  Needle_Item   DUPLICATE text  ', ts: now - 1000 });
  // Extra distinct entries in s1 vs s2.
  add({ cid: 's1', step: 3, kind: 'answer', body: 'needle_item s1 second', ts: now - 2000 });
  add({ cid: 's1', step: 4, kind: 'answer', body: 'needle_item s1 third', ts: now - 3000 });
  add({ cid: 's1', step: 5, kind: 'answer', body: 'needle_item s1 fourth', ts: now - 4000 });
  add({ cid: 's2', step: 1, kind: 'answer', body: 'needle_item s2 first', ts: now - 5000 });
  add({ cid: 's3', step: 1, kind: 'answer', body: 'needle_item s3 first', ts: now - 6000 });

  const res = search('needle_item');
  assert.equal(res.rows.length, 5);
  // Near-duplicate step 2 must be dropped; s2 and s3 must appear in top 5 due to per-cid diversity.
  assert.equal(res.rows.some(r => r.conversationId === 's1' && r.step === 2), false);
  assert.ok(res.rows.some(r => r.conversationId === 's2'));
  assert.ok(res.rows.some(r => r.conversationId === 's3'));
});

test('staleness accurately reports unchanged, changed, missing and unknown', t => {
  const dir = makeTempDir('history-rank-stale-', t);
  const unchangedFile = path.join(dir, 'unchanged.mjs');
  const changedFile = path.join(dir, 'changed.mjs');
  const gitDirtyFile = path.join(dir, 'dirty.mjs');
  fs.writeFileSync(unchangedFile, 'export const a = 1;\n');
  fs.writeFileSync(changedFile, 'export const b = 1;\n');
  fs.writeFileSync(gitDirtyFile, 'export const c = 1;\n');

  // Initialize a real git repo so git dirty detection is also exercised.
  execFileSync('git', ['-C', dir, 'init', '-q']);
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.invalid']);
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test']);
  execFileSync('git', ['-C', dir, 'add', '.']);
  execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'init']);

  const now = Date.now();
  const past = now - 60_000;
  // Set unchanged.mjs and dirty.mjs mtimes to the past; changed.mjs mtime to the future relative to event ts.
  fs.utimesSync(unchangedFile, new Date(past), new Date(past));
  fs.utimesSync(gitDirtyFile, new Date(past), new Date(past));
  fs.utimesSync(changedFile, new Date(now + 5000), new Date(now + 5000));
  // Modify dirty.mjs in working tree while keeping mtime <= event ts to verify git status detection.
  fs.writeFileSync(gitDirtyFile, 'export const c = 2;\n');
  fs.utimesSync(gitDirtyFile, new Date(past), new Date(past));

  const { add, search } = createStore(t, dir);
  add({ step: 1, kind: 'answer', body: 'freshness_probe unchanged', ts: now, files: ['unchanged.mjs'] });
  add({ step: 2, kind: 'answer', body: 'freshness_probe changed_mtime', ts: now, files: ['changed.mjs'] });
  add({ step: 3, kind: 'answer', body: 'freshness_probe changed_git', ts: now, files: ['dirty.mjs'] });
  add({ step: 4, kind: 'answer', body: 'freshness_probe missing_file', ts: now, files: ['deleted.mjs'] });
  add({ step: 5, kind: 'answer', body: 'freshness_probe no_files', ts: now, files: [] });

  const res = search('freshness_probe', { limit: 10 });
  const byStep = new Map(res.rows.map(r => [r.step, r.staleness]));
  assert.equal(byStep.get(1), 'unchanged');
  assert.equal(byStep.get(2), 'changed');
  assert.equal(byStep.get(3), 'changed');
  assert.equal(byStep.get(4), 'missing');
  assert.equal(byStep.get(5), 'unknown');
});

test('ranking expands recall past >30 duplicate rows without truncating pagination', (t) => {
  const { add, search } = createStore(t);
  const now = Date.now();
  // Insert 35 identical duplicate log rows across multiple conversations followed by 6 distinct matches.
  for (let i = 0; i < 35; i++) {
    add({ cid: `dup-${i % 4}`, step: i + 1, kind: 'tool_result', body: 'dup_flood_token repeated identical log line', ts: now - i });
  }
  for (let i = 0; i < 6; i++) {
    add({ cid: `uniq-${i}`, step: 1, kind: 'answer', body: `dup_flood_token distinct resolution number ${i}`, ts: now - 100 - i });
  }
  const page1 = search('dup_flood_token', { limit: 5 });
  assert.equal(page1.rows.length, 5);
  assert.ok(page1.cursor, 'must return cursor when more unique results exist beyond 30 duplicates');
  const page2 = search('dup_flood_token', { limit: 5, cursor: page1.cursor });
  assert.equal(page2.rows.length, 2, 'remaining 2 unique rows should be returned on page 2');
  assert.equal(page2.cursor, null);
  const allBodies = [...page1.rows, ...page2.rows].map(r => r.body);
  assert.equal(new Set(allBodies).size, 7);
});

test('staleness check caps at first 5 returned rows for both relevance and newest sort', (t) => {
  const dir = makeTempDir('history-rank-cap-', t);
  const file = path.join(dir, 'live.mjs');
  fs.writeFileSync(file, 'export const ok = true;\n');
  const now = Date.now();
  fs.utimesSync(file, new Date(now - 60_000), new Date(now - 60_000));
  const { add, search } = createStore(t, dir);
  for (let i = 0; i < 8; i++) {
    add({ cid: `cap-${i}`, step: 1, kind: 'answer', body: `cap_probe_token unique entry ${i}`, ts: now - i * 1000, files: ['live.mjs'] });
  }
  for (const sort of ['relevance', 'newest']) {
    const res = search('cap_probe_token', { limit: 8, sort });
    assert.equal(res.rows.length, 8);
    for (let i = 0; i < 5; i++) assert.equal(res.rows[i].staleness, 'unchanged', `${sort} row ${i} should be checked`);
    for (let i = 5; i < 8; i++) assert.equal(res.rows[i].staleness, 'unknown', `${sort} row ${i} beyond 5 must stay unknown`);
  }
});

test('cross-page pagination stays stable when conversation B appears after 30 rows of conversation A', (t) => {
  const { add, search } = createStore(t);
  const now = Date.now();
  // First 30 rows (newest) all belong to conv-A (25 duplicates of A1 + distinct A2..A6), row 31 is conv-B.
  for (let i = 0; i < 25; i++) {
    add({ cid: 'conv-A', step: i + 1, kind: 'answer', body: '稳定分页 重复条目 A1', ts: now - i });
  }
  for (let i = 2; i <= 6; i++) {
    add({ cid: 'conv-A', step: 25 + i, kind: 'answer', body: `稳定分页 唯一条目 A${i}`, ts: now - 30 - i });
  }
  add({ cid: 'conv-B', step: 1, kind: 'answer', body: '稳定分页 跨会话条目 B1', ts: now - 100 });

  const page1 = search('稳定', { limit: 5, recencyDecay: false });
  assert.equal(page1.rows.length, 5);
  assert.ok(page1.cursor);
  const page2 = search('稳定', { limit: 5, recencyDecay: false, cursor: page1.cursor });
  assert.equal(page2.rows.length, 2);
  assert.equal(page2.cursor, null);

  const combined = [...page1.rows, ...page2.rows].map(r => r.body);
  assert.equal(combined.length, 7);
  assert.equal(new Set(combined).size, 7, 'every unique result across conv-A and conv-B must appear exactly once');
  assert.ok(combined.some(b => b.includes('B1')), 'conv-B result must not be skipped across pages');
});
