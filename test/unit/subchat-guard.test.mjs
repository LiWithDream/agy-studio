import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { makeTempDir } from '../helpers/tmp.mjs';
import { checkCreateConversationGuard } from '../../studio/plugin/maga-opus-gate/hooks/roles/fleet-guards.mjs';
import { runSubchat } from '../../studio/plugin/maga-anchors/bin/subchat.mjs';
import { loadSubchatRelations, resolveSubchatRelationsPath } from '../../core/shared/subchat-store.mjs';
import { parseHistoryLine } from '../../core/shared/history-events.mjs';
import { STATE_REGISTRY } from '../../core/daemon/services/state-gc.mjs';
import { HistoryIndexStore } from '../../core/daemon/services/history-index-store.mjs';
import {
  linkSubchatRelations, listSubchatRelations, collectSubchatBriefs,
} from '../../core/daemon/services/subchat-service.mjs';
import { resolveRpc } from '../../core/daemon/rpc/registry.mjs';
import '../../core/daemon/rpc/domains/conversation.mjs';

const parentCid = 'parent-0001';
const cid = 'child-0001';
const other = 'child-0002';
const script = 'node studio/plugin/maga-anchors/bin/subchat.mjs';

function fixture(t) {
  const root = makeTempDir('agy-subchat-', t);
  const opts = {
    antigravityDir: root, stateDir: path.join(root, 'state'), brainDir: path.join(root, 'brain'),
    conversationsDir: path.join(root, 'conversations'), summariesDbPath: path.join(root, 'conversation_summaries.db'),
    lsAddress: '', csrfToken: '',
  };
  for (const dir of [opts.stateDir, opts.brainDir, opts.conversationsDir]) fs.mkdirSync(dir);
  return opts;
}

function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
}

test('guard accepts implicit and synced executors, denies pro, Opus and ambiguous spawn flags', t => {
  const opts = fixture(t);
  write(path.join(opts.stateDir, 'session-model-state.json'), { executorModelId: 'executor-42' });
  const check = args => checkCreateConversationGuard(script + ' spawn ' + args, opts);
  assert.equal(check('--title "Check input"'), null);
  assert.equal(check('--model executor-42'), null);
  for (const args of ['--model pro', '--model claude-opus-5-5-high', '--model=pro', '--model other',
    '--model', '--model executor-42 --model pro']) assert.equal(check(args)?.decision, 'deny', args);
  assert.equal(checkCreateConversationGuard(script + ' status', opts), null);
  assert.equal(checkCreateConversationGuard(script + ' spawn && ' + script + ' spawn --model pro', opts)?.decision, 'deny');
  assert.equal(checkCreateConversationGuard('node bin/subchat.mjs spawn --model pro',
    { ...opts, cwd: path.resolve('studio/plugin/maga-anchors') })?.decision, 'deny');
});

test('registry exposes all three RPCs and protects both active relation files', () => {
  for (const action of ['link', 'list', 'collect']) {
    assert.equal(typeof resolveRpc('conversation.subchat.' + action)?.handler, 'function');
  }
  for (const name of ['conv-relations.json', 'conv-relations.json.lock']) {
    assert.equal(STATE_REGISTRY.find(row => row.name === name)?.status, 'active');
  }
});

test('store rejects self and multi-hop cycles atomically, and unlink breaks the chain', t => {
  const opts = fixture(t);
  const link = (parentCid, ...ids) => linkSubchatRelations({ parentCid, children: ids.map(cid => ({ cid })) }, opts);
  assert.equal(link(parentCid, cid).linkedCount, 1);
  assert.equal(link(cid, other).linkedCount, 1);
  const file = resolveSubchatRelationsPath(opts);
  const before = fs.readFileSync(file, 'utf8');
  assert.equal(link(cid, cid).ok, false);
  assert.equal(link(other, 'unrelated', parentCid).ok, false);
  assert.equal(link('../bad', other).ok, false);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(fs.existsSync(file + '.lock'), false);
  assert.equal(link('', cid).unlinkedCount, 1);
  assert.equal(loadSubchatRelations(opts)[cid].unlinked, true);
  assert.equal(link(other, parentCid).ok, true);
});

test('schema 1 retains only the 1000 most recently updated relations', t => {
  const opts = fixture(t);
  const file = resolveSubchatRelationsPath(opts);
  const children = Array.from({ length: 1000 }, (_, i) => ({ cid: 'batch-' + i }));
  assert.equal(linkSubchatRelations({ parentCid, children }, opts).linkedCount, 1000);
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(doc.schema, 1);
  doc.relations['batch-400'].updatedAt = 1;
  write(file, doc);
  const { relations } = linkSubchatRelations({ parentCid, children: [{ cid }] }, opts);
  assert.equal(Object.keys(relations).length, 1000);
  assert.equal(Object.keys(relations)[0], cid);
  assert.equal(relations['batch-400'], undefined);
});

test('history recognizes both headers, prioritizes host parents and clears only the derived link on unlink', t => {
  const opts = fixture(t);
  const event = content => JSON.stringify({ step_index: 4, type: 'USER_INPUT', source: 'USER', content });
  const header = '# Sub-chat Task (parent: conversation://' + parentCid + ')';
  assert.deepEqual(parseHistoryLine(event('# Milestone Continuation (conversation://' + parentCid + ', G=1)')).links, [parentCid]);
  assert.deepEqual(parseHistoryLine(event(header)).links, [parentCid]);
  write(path.join(opts.brainDir, cid, '.system_generated', 'logs', 'transcript.jsonl'), event(header) + '\n');
  const db = new DatabaseSync(opts.summariesDbPath);
  try {
    db.exec('CREATE TABLE conversation_summaries(conversation_id,workspace_uris,title,parent_conversation_id,last_modified_time)');
    const add = db.prepare('INSERT INTO conversation_summaries VALUES(?,?,?,?,?)');
    add.run(parentCid, '[]', 'Parent', '', 0);
    add.run(cid, '[]', 'Host title', '', 2000000000000);
    add.run(other, '[]', 'Other', 'native-parent', 0);
  } finally { db.close(); }
  linkSubchatRelations({ parentCid, children: [{ cid }, { cid: other }] }, opts);
  const row = listSubchatRelations({ parentCid }, opts).relations[cid];
  assert.equal(row.title, 'Host title');
  assert.equal(row.parentTitle, 'Parent');
  assert.equal(row.updatedAt, 2000000000000);
  const store = new HistoryIndexStore(opts);
  try {
    store.refreshSessions();
    assert.equal(store.db.prepare('SELECT parentCid FROM sessions WHERE cid=?').get(other).parentCid, 'native-parent');
    store.indexSession(cid, Infinity);
    const links = () => store.db.prepare('SELECT step FROM links WHERE cid=? AND parentCid=? ORDER BY step')
      .all(cid, parentCid).map(r => r.step);
    assert.deepEqual(links(), [-1, 4]);
    linkSubchatRelations({ parentCid, unlink: true, children: [{ cid }] }, opts);
    store.refreshSessions();
    assert.deepEqual(links(), [4]);
    assert.equal(store.db.prepare('SELECT parentCid FROM sessions WHERE cid=?').get(cid).parentCid, '');
  } finally { store.close(); }
});

test('list filters projects and collect merges children, local evidence, worktree and active tasks', t => {
  const opts = fixture(t);
  const payload = {
    parentCid, projectId: 'sample', children: [{ cid, title: 'First' }, { cid: other, projectId: 'other' }],
    get lsAddress() { throw new Error('untrusted address'); },
    get csrfToken() { throw new Error('untrusted token'); },
  };
  linkSubchatRelations(payload, opts);
  write(path.join(opts.stateDir, 'conv-worktrees', cid + '.json'), { worktreePath: opts.antigravityDir, branch: 'topic' });
  write(path.join(opts.brainDir, cid, '.system_generated', 'logs', 'transcript.jsonl'),
    JSON.stringify({ step_index: 1, type: 'USER_INPUT', source: 'USER', content: 'Review changes' }) + '\n');
  const db = new DatabaseSync(path.join(opts.conversationsDir, cid + '.db'));
  try { db.exec('CREATE TABLE steps(idx,step_type,status); INSERT INTO steps VALUES(1,127,1)'); }
  finally { db.close(); }
  const { relations } = listSubchatRelations(payload, opts);
  assert.deepEqual(Object.keys(relations), [cid]);
  assert.equal(relations[cid].bgState.kind, 'subagent');
  assert.equal(relations[cid].worktreePath, opts.antigravityDir);
  payload.children = [{ cid }, { cid: 'extra-0003' }];
  const result = collectSubchatBriefs(payload, opts);
  assert.equal(result.children.length, 3);
  assert.match(result.digestPrompt, /Review changes/);
  assert.match(result.digestPrompt, /branch:topic/);
  assert.match(result.digestPrompt, /subagent/);
});

test('CLI spawn sends inherited anchors and synced model, binds sibling and rejects forbidden models', async t => {
  const opts = fixture(t);
  const calls = [];
  const git = [];
  const online = {
    ...opts, lsAddress: '127.0.0.1:1234', csrfToken: 'fixture',
    execute: (...args) => git.push(args),
    fetchImpl: async (url, request) => {
      calls.push({ url, body: JSON.parse(request.body), method: request.method });
      return { ok: true, json: async () => ({ conversation: { id: cid } }) };
    },
  };
  write(path.join(opts.stateDir, 'session-model-state.json'), { executorModelId: 'executor-42' });
  write(path.join(opts.stateDir, 'anchors-data', 'sessions', parentCid + '.md'), '- [veto] Keep existing files');
  const file = path.join(opts.antigravityDir, 'spec.json');
  write(file, { title: 'Check input', track: 'A', prompt: 'Review changes' });
  const args = ['spawn', '--parent', parentCid, '--project', 'sample', '--spec-file', file, '--worktree', 'sibling'];
  for (const model of ['pro', 'claude-opus-5-5-high']) {
    await assert.rejects(runSubchat([...args, '--model', model], online), /invalid_executor_model/);
  }
  const result = await runSubchat(args, online);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.match(calls[0].url, /ConversationService\/CreateConversation$/);
  const { body } = calls[0];
  assert.deepEqual(body.tags, ['subchat', 'subchat:parent:' + parentCid, 'subchat:track:A']);
  assert.equal(body.projectId, 'sample');
  assert.equal(body.model, 'executor-42');
  assert.ok(body.prompt[0].text.startsWith('# Sub-chat Task (parent: conversation://' + parentCid + ')\n'));
  assert.match(body.prompt[0].text, /Keep existing files/);
  assert.match(body.prompt[0].text, /Review changes/);
  assert.equal(git.length, 1);
  assert.deepEqual(git[0][1], ['worktree', 'add', '-b', result.branch, result.worktreePath, 'HEAD']);
  const binding = JSON.parse(fs.readFileSync(path.join(opts.stateDir, 'conv-worktrees', cid + '.json'), 'utf8'));
  assert.equal(binding.branch, result.branch);
  assert.equal(loadSubchatRelations(opts)[cid].worktreePath, result.worktreePath);
});

test('CLI preserves tags, reports local and live status, folds idle only and persists unlink', async t => {
  const opts = fixture(t);
  const updates = [];
  const online = {
    ...opts, lsAddress: 'localhost:1234', csrfToken: 'fixture',
    fetchImpl: async (url, request) => {
      const body = JSON.parse(request.body);
      if (url.endsWith('/UpdateConversation')) updates.push(body);
      const runState = body.conversationId === cid ? 'RUN_STATE_IDLE' : 'RUN_STATE_RUNNING';
      return { ok: true, json: async () => ({ conversation: { runState, annotations: { tags: ['keep'] } } }) };
    },
  };
  const parent = ['--parent', parentCid];
  await runSubchat(['link', ...parent, '--child', cid, '--child', other], online);
  assert.deepEqual(updates[0].annotations.tags, ['keep', 'subchat', 'subchat:parent:' + parentCid]);
  assert.equal((await runSubchat(['status', ...parent], opts)).children.length, 2);
  assert.match(await runSubchat(['collect', ...parent, '--format', 'md'], online), /running/);
  assert.deepEqual((await runSubchat(['fold', ...parent], online)).folded, [cid]);
  assert.deepEqual(updates.slice(2), [{ conversationId: cid, annotations: { archived: true } }]);
  assert.equal(loadSubchatRelations(opts)[cid].archived, true);
  assert.equal(loadSubchatRelations(opts)[other].archived, false);
  await runSubchat(['unlink', '--child', other], online);
  assert.deepEqual(updates.at(-1).annotations.tags, ['keep', 'subchat:unlinked']);
  assert.equal(loadSubchatRelations(opts)[other].unlinked, true);
});
