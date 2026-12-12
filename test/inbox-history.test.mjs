import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { JSDOM } from 'jsdom';
import { createInboxHistory } from '../remote/gateway/inbox-history.mjs';
import { createCodexInbox } from '../remote/gateway/codex-inbox.mjs';
import { createWsRpcRouter } from '../remote/gateway/ws-router.mjs';
import { renderDecisionInboxView, computeRemoteInboxBadgeCount } from '../remote/pwa/src/inbox-view.mjs';
import { renderCodexInboxListView } from '../remote/pwa/src/codex-inbox-card.mjs';
import { historyForInbox, invalidateHistory } from '../remote/pwa/src/inbox-history.mjs';

const cid = '11111111-1111-4111-8111-111111111111';
const waitingStepHash = '0123456789abcdef';
const question = { cid, kind: 'question', id: 'question:' + cid + ':' + waitingStepHash, title: '选择颜色', meta: { projectId: 'a' }, summary: '选哪个？' };
function fixture(t) {
  const remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-inbox-test-'));
  let time = 1700000000000;
  const now = () => time;
  const open = () => createInboxHistory({ remoteDir, now });
  let history = open();
  t.after(() => { history.close(); fs.rmSync(remoteDir, { recursive: true, force: true }); });
  return { remoteDir, now, advance: (ms) => { time += ms; }, get db() { return history; }, restart() { history.close(); history = open(); } };
}

test('Codex history survives the five-minute cache and a gateway restart without reactivating requests', (t) => {
  const f = fixture(t);
  const box = createCodexInbox({ now: f.now, onChanged: ({ items }) => f.db.codex(items) });
  const args = { threadId: cid, itemId: 'ask', turnId: 't1', questions: [{ id: 'q', question: '什么颜色？' }] };
  box.registerRequest(1, 'item/tool/requestUserInput', args);
  assert.equal(f.db.page('codex').total, 0);
  box.markAnswered(1, { answers: { q: { answers: ['蓝色'] } } });
  box.registerRequest(2, 'item/commandExecution/requestApproval', { ...args, itemId: 'cmd', command: 'do-not-store-raw-command' });
  box.markAnswered(2, { decision: 'accept' });
  box.registerRequest(3, 'item/tool/requestUserInput', { ...args, itemId: 's', questions: [{ id: 'q', isSecret: true, question: 'private-question' }] });
  box.markAnswered(3, { answers: { q: { answers: ['never-stored'] } } });
  const cached = box.listItems().items;
  assert.equal(JSON.stringify(cached).includes('蓝色'), false);
  f.db.codex(cached);
  f.advance(300001);
  assert.equal(box.listItems().items.length, 0);
  f.restart();
  const page = f.db.page('codex');
  assert.equal(page.total, 3);
  assert.deepEqual(page.items.map((i) => i.outcome).sort(), ['蓝色', '已同意', '[已脱敏]'].sort());
  const bytes = fs.readFileSync(path.join(f.remoteDir, 'inbox-history.sqlite'));
  for (const raw of ['never-stored','private-question','do-not-store-raw-command']) assert.equal(bytes.includes(raw), false);
  f.db.clear('codex');
  f.db.codex(cached);
  assert.equal(f.db.page('codex').total, 0);
});

test('AGY history reconciles by conversation, waiting step and project, protects open steps and expires records', (t) => {
  const f = fixture(t);
  const review = { id: 'review:2', cid, kind: 'review', title: '检查', meta: { projectId: 'b' } };
  f.db.agySnapshot({ ok: true, items: [question, review] });
  f.db.agySnapshot({ ok: false, items: [] });
  f.db.agySnapshot({ ok: true, items: [] }, 'b');
  assert.equal(f.db.page('agy', { projectId: 'a' }).total, 0);
  assert.equal(f.db.page('agy', { projectId: 'b' }).items[0].state, 'closed');
  f.db.clear('agy', 'b');
  f.restart();
  f.db.agyConversations([{ id: cid, waitingSteps: [] }]);
  assert.equal(f.db.page('agy').items[0].state, 'closed');
  f.db.agyAnswer({ cascadeId: cid, waitingStepHash, decision: 'answer_question', answers: [{ writeInResponse: '大红色' }] });
  f.db.agySnapshot({ ok: true, items: [] });
  assert.equal(f.db.page('agy').total, 1);
  assert.equal(f.db.page('agy', { projectId: 'a' }).items[0].outcome, '大红色');
  f.advance(30 * 86400_000 + 1);
  assert.equal(f.db.page('agy').total, 0);
});

test('History pagination handles identical timestamps, engine isolation, redaction and replay', (t) => {
  const f = fixture(t);
  for (let i = 0; i < 65; i++) f.db.agyAnswer({ cascadeId: cid, waitingStepHash: String(i), decision: 'answer_question', answers: [{ writeInResponse: 'TOKEN=must-hide' }] });
  const ids = new Set();
  let before;
  do {
    const page = f.db.page('agy', { before });
    assert.ok(page.items.length <= 30);
    for (const item of page.items) {
      assert.equal(item.outcome, '[已脱敏]');
      ids.add(item.id);
    }
    before = page.next;
  } while (before);
  assert.equal(ids.size, 65);
  f.db.clear('codex');
  assert.equal(f.db.page('agy').total, 65);
});

test('Gateway history RPC refuses observers, watchers and unconfirmed clears; archives only successful writes', async (t) => {
  const f = fixture(t);
  let role = 'steer', reject = true, reply;
  const client = { device: { deviceId: 'dev' }, sendJson: (r) => { reply = r; } };
  const router = createWsRpcRouter({ remoteDir: f.remoteDir, inboxHistory: f.db, now: f.now,
    verifyClientDeviceLive: () => ({ role, deviceId: 'dev' }), maxWritesPerMinute: 20, maxConcurrentWrites: 4, idempotencyTtlMs: 5000,
    udsClient: { request: async (method) => {
      if (method === 'studio.inbox') return { ok: true, items: [question] };
      if (reject) throw new Error('rejected');
      return { ok: true };
    } } });
  t.after(() => router.close());
  const call = async (method, params) => {
    reply = null;
    await router(client, { type: 'req', reqId: 'req', method, params });
    return reply;
  };
  await call('studio.inbox', {});
  const approval = { cascadeId: cid, decision: 'allow_once', waitingStepHash, stepIndex: 1, idempotencyKey: 'history-approve-001' };
  assert.equal((await call('convo.approve', approval)).ok, false);
  assert.equal(f.db.page('agy').total, 0);
  reject = false;
  assert.equal((await call('convo.approve', { ...approval, idempotencyKey: 'history-approve-002' })).ok, true);
  const query = { engine: 'agy' };
  assert.equal((await call('inbox.history.list', query)).result.items[0].outcome, '已允许一次');
  const clear = () => call('inbox.history.clear', { ...query, confirm: true });
  role = 'observe';
  assert.equal((await clear()).ok, false);
  assert.equal((await call('inbox.history.list', query)).result.items[0].outcome, '');
  role = 'steer';
  client.watcherOnly = true;
  assert.equal((await clear()).ok, false);
  client.watcherOnly = false;
  assert.equal((await call('inbox.history.clear', query)).ok, false);
  assert.equal((await call('inbox.history.list', { engine: 'other' })).ok, false);
  assert.equal(f.db.page('agy').total, 1);
  assert.equal((await clear()).result.total, 0);
});

test('AGY records option labels and redacts marked questions before saving', (t) => {
  const f = fixture(t);
  const show = (key, isSecret) => {
    f.db.agyConversations([{ id: cid, title: '选项', waitingSteps: [{ waitingStepHash: key,
      questions: [{ question: '颜色', isSecret, options: [{ id: '1', text: '黄色' }] }] }] }]);
    f.db.agyAnswer({ cascadeId: cid, waitingStepHash: key, decision: 'answer_question', answers: [{ selectedOptionIds: ['1'] }] });
  };
  show('a', false);
  show('b', true);
  assert.deepEqual(f.db.page('agy').items.map((v) => v.outcome).sort(), ['[已脱敏]', '黄色']);
});

test('Both inboxes separate active items from immutable history, avoid duplicates and confirm clearing', (t) => {
  const dom = new JSDOM('<main></main>');
  const previous = globalThis.document;
  globalThis.document = dom.window.document;
  t.after(() => {
    if (previous) globalThis.document = previous; else delete globalThis.document;
    dom.window.close();
  });
  const root = document.querySelector('main');
  const stored = { id: 'archive-1', cid, kind: 'question', title: '选颜色', handledAt: Date.now(), state: 'answered', summary: '颜色', outcome: '黄色' };
  let clears = 0;
  const history = { ready: true, items: [stored], total: 1, clear: () => { clears++; } };
  const inboxData = { ok: true, items: [question] };
  assert.equal(computeRemoteInboxBadgeCount(inboxData), 1);
  const codex = { items: [{ id: 'new', kind: 'approval', method: 'item/commandExecution/requestApproval', state: 'pending', threadId: cid, title: '审批中' },
    { id: 'recent', state: 'answered', kind: 'question', threadId: cid, title: '缓存回答' }] };
  for (const render of [
    (activeFilter) => renderDecisionInboxView({ containerEl: root, inboxData, activeFilter, history }),
    (activeFilter) => renderCodexInboxListView(root, { inbox: codex, activeFilter, history, canWrite: true }),
  ]) {
    render('all');
    assert.equal(root.querySelectorAll('.rc-inbox-card').length, 2);
    assert.equal(root.querySelectorAll('.rc-history-card').length, 1);
    assert.match(root.textContent, /全部 \(2\)/);
    assert.match(root.textContent, /待处理 \(1\)/);
    assert.doesNotMatch(root.textContent, /缓存回答/);
    render('pending');
    assert.equal(root.querySelectorAll('.rc-history-card').length, 0);
    assert.equal(root.querySelectorAll('.rc-inbox-card').length, 1);
    render('handled');
    assert.equal(root.querySelectorAll('.rc-inbox-card').length, 1);
    assert.match(root.textContent, /黄色/);
    assert.equal(root.querySelectorAll('.rc-history-card button').length, 0);
    const before = clears;
    root.querySelector('.rc-history-clear').click();
    assert.equal(clears, before);
    root.querySelector('.rc-history-confirm').click();
    assert.equal(clears, before + 1);
  }
});

test('History pages ignore stale requests across project switches, reconnects and role changes', async () => {
  const state = { identity: { role: 'steer', deviceId: 'd' }, wsStatus: 'connected', activeEngine: 'agy', selectedProjectId: 'a' };
  const jobs = [];
  let renders = 0;
  const ws = { fetchInboxHistory: () => new Promise((resolve) => jobs.push(resolve)) };
  const view = () => historyForInbox(state, ws, 'agy', () => renders++);
  view();
  state.selectedProjectId = 'b';
  const page = view();
  jobs[0]({ items: [{ id: 'wrong' }], total: 1 });
  jobs[1]({ items: [{ id: 'right' }], total: 1, next: null });
  await Promise.resolve();
  assert.equal(renders, 1);
  assert.equal(page.items[0].id, 'right');
  assert.equal(typeof page.clear, 'function');
  state.identity.role = 'observe';
  assert.equal(view().clear, null);
  invalidateHistory(state);
  jobs[2]({ items: [], total: 0 });
  await Promise.resolve();
  assert.equal(renders, 1);
});
