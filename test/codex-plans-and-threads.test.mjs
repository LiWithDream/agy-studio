import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createCodexAdapter } from '../remote/gateway/codex-adapter.mjs';
import { createCodexDiskFallback } from '../remote/gateway/codex-disk-fallback.mjs';
import { createCodexInbox } from '../remote/gateway/codex-inbox.mjs';
import { writePairing } from '../remote/gateway/config.mjs';
import {
  applyCodexSnapshotByteBudget, mergeAnsweredQuestionsIntoSteps, normalizeThreadItem,
  normalizeTurnItemsToSteps,
} from '../remote/gateway/codex-normalizer.mjs';
import { createCodexRpcHandler } from '../remote/gateway/codex-rpc-handler.mjs';
import { createGatewayServer } from '../remote/gateway/server.mjs';
import { seedCodexHomeSqlite, createMockCdpServer, pollUntil, decodeWsClientFrames } from './codex-gateway-fixtures.mjs';

test('Plan confirmation (item/plan/requestImplementation) lifecycle, respondInbox implement/feedback, turnTrigger fallback, and disk/snapshot hydration', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-plan-confirm-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  const { statePath, histPath } = seedCodexHomeSqlite(codexHome);
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // 0. Direct codex-inbox coverage: summarizeEntry, otherPlaceholder, closeByTurn skip, closePlanByThread + resolvedAsyncIds
  const auditEvents = [];
  const rawInbox = createCodexInbox({ audit: { append: (type, data) => auditEvents.push({ type, data }) } });
  const longHeading = `# ${'重构计划'.repeat(15)}\n1. Step one`;
  const directItem = rawInbox.registerRequest('implement-plan:th-u:t-u', 'item/plan/requestImplementation', {
    threadId: 'th-u',
    turnId: 't-u',
    itemId: 'plan-u',
    planContent: longHeading,
  });
  assert.equal(directItem.kind, 'question');
  assert.equal(directItem.isBlocking, false);
  assert.equal(directItem.planContent, longHeading);
  assert.ok(directItem.summary.startsWith('实施计划：') && directItem.summary.endsWith('…'));
  assert.equal(directItem.questions[0].id, 'plan_action');
  assert.equal(directItem.questions[0].header, '实施此计划？');
  assert.equal(directItem.questions[0].options[0].label, '是，实施此计划');
  assert.equal(directItem.questions[0].isOther, true);
  assert.equal(directItem.questions[0].otherPlaceholder, '否，告诉 Codex 应该如何调整计划…');
  assert.equal(rawInbox.registerRequest('implement-plan:th-empty', 'item/plan/requestImplementation', { threadId: 'th-u', turnId: 't-e', planContent: '  ###  \n' }).summary, '实施此计划？');
  assert.equal(rawInbox.closeByTurn('th-u', 't-u', 'turn_completed'), 0, 'closeByTurn must skip item/plan/requestImplementation');
  assert.equal(rawInbox.closePlanByThread('th-u', 'turn_started'), 2);
  assert.equal(rawInbox.hasRequest('implement-plan:th-u:t-u'), true, 'closePlanByThread must record requestId in resolvedAsyncIds');

  // 0b. Deduplication between Manager Port `implement-plan:<turnId>` (no itemId) and hydrated `implement-plan:<tid>:<turnId>`
  const mpFirst = rawInbox.registerRequest('implement-plan:t-dedup-1', 'item/plan/requestImplementation', {
    threadId: 'th-d1',
    turnId: 't-dedup-1',
    planContent: '# Dedup Plan 1',
  });
  assert.equal(mpFirst.itemId, 'plan-t-dedup-1', 'must synthesize valid non-empty itemId when Desktop omits it');
  const dupHydrated = rawInbox.registerRequest('implement-plan:th-d1:t-dedup-1', 'item/plan/requestImplementation', {
    threadId: 'th-d1',
    turnId: 't-dedup-1',
    itemId: 'plan-item-1',
    planContent: '# Dedup Plan 1',
  }, { threadTitle: '你好啊', projectName: 'gemini' });
  assert.equal(dupHydrated.requestId, 'implement-plan:t-dedup-1');
  assert.equal(dupHydrated.threadTitle, '你好啊');
  assert.equal(rawInbox.listItems({ threadId: 'th-d1' }).counts.total, 1, 'must dedupe same (threadId, turnId) plan card');
  assert.ok(rawInbox.closeRequest('implement-plan:th-d1:t-dedup-1', 'server_resolved'), 'closeRequest must resolve via alias');
  assert.equal(rawInbox.registerRequest('implement-plan:t-dedup-1', 'item/plan/requestImplementation', { threadId: 'th-d1', turnId: 't-dedup-1', planContent: '# Dedup Plan 1' }), null, 'must not resurrect after server_resolved');

  const hydFirst = rawInbox.registerRequest('implement-plan:th-d2:t-dedup-2', 'item/plan/requestImplementation', {
    threadId: 'th-d2',
    turnId: 't-dedup-2',
    itemId: 'plan-item-2',
    planContent: '# Dedup Plan 2',
  });
  const dupMp = rawInbox.registerRequest('implement-plan:t-dedup-2', 'item/plan/requestImplementation', {
    threadId: 'th-d2',
    turnId: 't-dedup-2',
    planContent: '# Dedup Plan 2',
  });
  assert.equal(dupMp.requestId, hydFirst.requestId);
  assert.equal(rawInbox.listItems({ threadId: 'th-d2' }).counts.total, 1, 'must dedupe Manager Port replay after disk hydration');
  assert.ok(rawInbox.closeRequest('implement-plan:t-dedup-2', 'server_resolved'), 'Desktop serverRequest/resolved must close hydrated card via canonical alias');
  assert.equal(rawInbox.listItems({ threadId: 'th-d2' }).counts.total, 0);

  // 1. Seed SQLite threads for diskFallback.findPendingPlanImplementations edge cases
  const sdb = new DatabaseSync(statePath);
  try {
    const insT = sdb.prepare(`
      INSERT INTO threads (id, rollout_path, created_at, updated_at, created_at_ms, updated_at_ms, recency_at, recency_at_ms, cwd, title, name, preview, first_user_message, archived, is_pinned, project_id, model, reasoning_effort, model_provider, thread_source, source, originator, git_branch, tokens_used)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const rows = [
      ['th-plan-pending', 1700000090, '你好啊'],
      ['th-plan-done', 1700000089, 'Already implemented'],
      ['th-plan-notplan', 1700000088, 'Latest not plan'],
      ['th-plan-inprog', 1700000087, 'In progress plan'],
      ['th-plan-replied', 1700000086, 'User replied after plan'],
    ];
    for (const [id, sec, title] of rows) {
      insT.run(id, '', sec, sec, sec * 1000, sec * 1000, sec, sec * 1000, tmpDir, title, title, title, title, 0, 0, 'proj-1', 'gpt-5.4', 'high', 'openai', 'desktop', 'desktop', 'Codex Desktop', 'main', 100);
    }
  } finally { sdb.close(); }

  const hdb = new DatabaseSync(histPath);
  try {
    const insTurn = hdb.prepare('INSERT INTO thread_turns (thread_id, turn_id, rollout_ordinal, status, error_json, started_at, completed_at, duration_ms, root_turn_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const insItem = hdb.prepare('INSERT INTO thread_items (thread_id, turn_id, item_id, rollout_ordinal, created_at_ms, item_json, item_type, started_at_ms, completed_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    // Pending plan turn (completed, latest turn, picks last plan item after userMessage)
    insTurn.run('th-plan-pending', 'tp-1', 1, 'completed', null, 1700000090, 1700000091, 200, 'tp-1');
    insItem.run('th-plan-pending', 'tp-1', 'up-1', 1, 1700000090001, JSON.stringify({ id: 'up-1', type: 'userMessage', content: [{ type: 'text', text: '做个计划' }] }), 'userMessage', 1700000090001, 1700000090002);
    insItem.run('th-plan-pending', 'tp-1', 'pp-1', 2, 1700000090003, JSON.stringify({ id: 'pp-1', type: 'plan', text: '# Draft 1' }), 'plan', 1700000090003, 1700000090004);
    insItem.run('th-plan-pending', 'tp-1', 'pp-2', 3, 1700000090005, JSON.stringify({ id: 'pp-2', type: 'plan', text: '# 你好啊实施计划\n- 完成后端接入' }), 'plan', 1700000090005, 1700000090006);
    // Already has planImplementation.isCompleted: true -> skip
    insTurn.run('th-plan-done', 'td-1', 1, 'completed', null, 1700000089, 1700000090, 200, 'td-1');
    insItem.run('th-plan-done', 'td-1', 'ud-1', 1, 1700000089001, JSON.stringify({ id: 'ud-1', type: 'userMessage', content: [{ type: 'text', text: 'Plan' }] }), 'userMessage', 1700000089001, 1700000089002);
    insItem.run('th-plan-done', 'td-1', 'pd-1', 2, 1700000089003, JSON.stringify({ id: 'pd-1', type: 'plan', text: '# Done plan' }), 'plan', 1700000089003, 1700000089004);
    insItem.run('th-plan-done', 'td-1', 'pid-1', 3, 1700000089005, JSON.stringify({ id: 'pid-1', type: 'planImplementation', isCompleted: true }), 'planImplementation', 1700000089005, 1700000089006);
    // Latest turn is NOT a plan turn (turn 1 had plan, turn 2 is normal agentMessage) -> skip
    insTurn.run('th-plan-notplan', 'tn-1', 1, 'completed', null, 1700000080, 1700000081, 200, 'tn-1');
    insItem.run('th-plan-notplan', 'tn-1', 'pn-1', 1, 1700000080001, JSON.stringify({ id: 'pn-1', type: 'plan', text: '# Old Plan' }), 'plan', 1700000080001, 1700000080002);
    insTurn.run('th-plan-notplan', 'tn-2', 2, 'completed', null, 1700000088, 1700000089, 200, 'tn-2');
    insItem.run('th-plan-notplan', 'tn-2', 'un-2', 1, 1700000088001, JSON.stringify({ id: 'un-2', type: 'userMessage', content: [{ type: 'text', text: 'Normal Q' }] }), 'userMessage', 1700000088001, 1700000088002);
    insItem.run('th-plan-notplan', 'tn-2', 'an-2', 2, 1700000088002, JSON.stringify({ id: 'an-2', type: 'agentMessage', text: 'Normal A' }), 'agentMessage', 1700000088002, 1700000088003);
    // Latest turn still inProgress -> skip
    insTurn.run('th-plan-inprog', 'ti-1', 1, 'inProgress', null, 1700000087, null, null, 'ti-1');
    insItem.run('th-plan-inprog', 'ti-1', 'pi-1', 1, 1700000087001, JSON.stringify({ id: 'pi-1', type: 'plan', text: '# Streaming' }), 'plan', 1700000087001, null);
    // User message after plan in same turn -> skip
    insTurn.run('th-plan-replied', 'tr-1', 1, 'completed', null, 1700000086, 1700000087, 200, 'tr-1');
    insItem.run('th-plan-replied', 'tr-1', 'pr-1', 1, 1700000086001, JSON.stringify({ id: 'pr-1', type: 'plan', text: '# Replied Plan' }), 'plan', 1700000086001, 1700000086002);
    insItem.run('th-plan-replied', 'tr-1', 'ur-2', 2, 1700000086003, JSON.stringify({ id: 'ur-2', type: 'userMessage', content: [{ type: 'text', text: 'Wait' }] }), 'userMessage', 1700000086003, 1700000086004);
  } finally { hdb.close(); }

  const df = createCodexDiskFallback({ codexHome });
  const pendingPlans = df.findPendingPlanImplementations(20);
  assert.equal(pendingPlans.length, 1);
  assert.deepEqual(pendingPlans[0], {
    threadId: 'th-plan-pending',
    turnId: 'tp-1',
    itemId: 'pp-2',
    planContent: '# 你好啊实施计划\n- 完成后端接入',
  });
  assert.equal(createCodexDiskFallback({ codexHome: path.join(tmpDir, 'missing') }).findPendingPlanImplementations(20).length, 0);

  // 2. Offline disk snapshot hydration (adapter offline)
  const offlineAdapter = createCodexAdapter({
    remoteDir: path.join(tmpDir, 'r-off'),
    codexHome,
    cdpDiscoverer: async () => { throw Object.assign(new Error('offline'), { code: 'codex_cdp_not_found' }); },
    config: { autoReconnect: false },
  });
  t.after(async () => offlineAdapter.close());
  const offSnap = await offlineAdapter.getThreadSnapshot({ threadId: 'th-plan-pending', limit: 10 });
  assert.equal(offSnap.source, 'disk');
  assert.equal(offSnap.inboxItems.length, 1);
  assert.equal(offSnap.inboxItems[0].method, 'item/plan/requestImplementation');
  assert.equal(offSnap.inboxItems[0].summary, '实施计划：你好啊实施计划');
  await offlineAdapter.close();

  // 3. Live CDP + RPC tests
  let rejectTurnTriggerOnce = false;
  let cdpTurnsByThread = {
    'th-plan-pending': [{
      id: 'tp-1',
      status: 'completed',
      items: [
        { id: 'up-1', type: 'userMessage', content: [{ type: 'text', text: '做个计划' }] },
        { id: 'pp-2', type: 'plan', text: '# 你好啊实施计划\n- 完成后端接入' },
      ],
    }],
    'th-cdp-snap': [{
      id: 't-snap-1',
      status: 'completed',
      items: [
        { id: 'u-s1', type: 'userMessage', content: [{ type: 'text', text: 'Plan it' }] },
        { id: 'p-s1', type: 'plan', text: '# Snapshot Plan\n- Step A' },
      ],
    }],
  };
  let turnStartSeq = 0;
  const mockCdp = await createMockCdpServer({
    onRpc: (req) => {
      if (req.method === 'model/list') return { result: { data: [{ id: 'gpt-5.4', model: 'gpt-5.4', isDefault: true, defaultReasoningEffort: 'high' }] } };
      if (req.method === 'collaborationMode/list') return { result: { data: [{ mode: 'plan', model: 'gpt-5.4', reasoningEffort: 'medium' }, { mode: 'default', model: 'gpt-5.4', reasoningEffort: 'high' }] } };
      if (req.method === 'thread/read') return { result: { thread: { id: req.params.threadId, cwd: tmpDir, model: 'gpt-5.4', status: { type: 'idle' } } } };
      if (req.method === 'thread/turns/list') return { result: { data: cdpTurnsByThread[req.params.threadId] || [], nextCursor: null } };
      if (req.method === 'thread/queue/list') return { result: { data: [] } };
      if (req.method === 'turn/start') {
        if (rejectTurnTriggerOnce && req.params.turnTrigger) {
          rejectTurnTriggerOnce = false;
          return { error: { code: -32602, message: 'Invalid params: unknown field turnTrigger' } };
        }
        turnStartSeq += 1;
        return { result: { turn: { id: `t-started-${turnStartSeq}`, status: 'inProgress' } } };
      }
      return { result: {} };
    },
  });
  t.after(async () => mockCdp.close());

  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'r-live'), codexHome, config: { cdpPort: mockCdp.port, autoReconnect: false } });
  t.after(async () => adapter.close());
  await adapter.ensureStarted();
  await pollUntil(() => adapter.getStatus().lastProbeAtMs > 0);

  // 3a. Live item/completed (type: 'plan') + turn/completed (status: 'completed', omitting items) -> registers card, survives turn/completed
  mockCdp.pushNotification('turn/started', { threadId: 'th-live-1', turn: { id: 'tl-1', status: 'inProgress' } });
  mockCdp.pushNotification('item/completed', { threadId: 'th-live-1', turnId: 'tl-1', item: { id: 'p-live-1', type: 'plan', text: '# Live Plan\n- Step 1' } });
  assert.equal(adapter.listInbox({ threadId: 'th-live-1' }).items.length, 0, 'plan card must wait until turn/completed');
  mockCdp.pushNotification('turn/completed', { threadId: 'th-live-1', turn: { id: 'tl-1', status: 'completed' } });
  const liveCard = await pollUntil(() => adapter.listInbox({ threadId: 'th-live-1' }).items.find((i) => i.requestId === 'implement-plan:th-live-1:tl-1'));
  assert.equal(liveCard.method, 'item/plan/requestImplementation');
  assert.equal(liveCard.kind, 'question');
  assert.equal(liveCard.isBlocking, false);
  assert.equal(liveCard.state, 'pending');
  assert.equal(liveCard.summary, '实施计划：Live Plan');
  assert.equal(liveCard.questions[0].options[0].label, '是，实施此计划');
  assert.equal(liveCard.questions[0].isOther, true);

  // Closes on turn/started
  mockCdp.pushNotification('turn/started', { threadId: 'th-live-1', turn: { id: 'tl-2', status: 'inProgress' } });
  await pollUntil(() => adapter.listInbox({ threadId: 'th-live-1' }).items.find((i) => i.requestId === liveCard.requestId)?.state === 'closed');
  assert.equal(adapter.listInbox({ threadId: 'th-live-1' }).items.find((i) => i.requestId === liveCard.requestId)?.closeReason, 'turn_started');

  // 3b. Live turn/completed with items -> closes on userMessage
  mockCdp.pushNotification('turn/completed', {
    threadId: 'th-live-1',
    turn: { id: 'tl-2', status: 'completed', items: [{ id: 'p-live-2', type: 'plan', text: '# Plan Two' }] },
  });
  const liveCard2 = await pollUntil(() => adapter.listInbox({ threadId: 'th-live-1' }).items.find((i) => i.requestId === 'implement-plan:th-live-1:tl-2' && i.state === 'pending'));
  mockCdp.pushNotification('item/completed', { threadId: 'th-live-1', turnId: 'tl-3', item: { id: 'u-live-3', type: 'userMessage', content: [{ type: 'text', text: 'Manual follow-up' }] } });
  await pollUntil(() => adapter.listInbox({ threadId: 'th-live-1' }).items.find((i) => i.requestId === liveCard2.requestId)?.state === 'closed');
  assert.equal(adapter.listInbox({ threadId: 'th-live-1' }).items.find((i) => i.requestId === liveCard2.requestId)?.closeReason, 'user_replied');

  // Interrupted plan turn does NOT register
  mockCdp.pushNotification('turn/started', { threadId: 'th-live-1', turn: { id: 'tl-int', status: 'inProgress' } });
  mockCdp.pushNotification('item/completed', { threadId: 'th-live-1', turnId: 'tl-int', item: { id: 'p-int', type: 'plan', text: '# Interrupted' } });
  mockCdp.pushNotification('turn/completed', { threadId: 'th-live-1', turn: { id: 'tl-int', status: 'interrupted' } });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(adapter.listInbox({ threadId: 'th-live-1' }).counts.total, 0);

  // 3c. listInbox hydrates th-plan-pending from disk & respondInbox('是，实施此计划') -> default mode + plan_implementation + never resurrects
  const pendingInbox = adapter.listInbox({ threadId: 'th-plan-pending' });
  const diskPlanCard = pendingInbox.items.find((i) => i.requestId === 'implement-plan:th-plan-pending:tp-1');
  assert.ok(diskPlanCard);
  assert.equal(diskPlanCard.state, 'pending');

  const emptyPlanRes = await adapter.respondInbox({ requestId: diskPlanCard.requestId, threadId: 'th-plan-pending', itemId: diskPlanCard.itemId, answers: { plan_action: { answers: ['   '] } } });
  assert.equal(emptyPlanRes.ok, false);
  assert.equal(emptyPlanRes.error, 'empty_answer');
  assert.equal(adapter.listInbox({ threadId: 'th-plan-pending' }).items.find((i) => i.requestId === diskPlanCard.requestId)?.state, 'pending');

  const handler = createCodexRpcHandler({ codexAdapter: adapter });
  t.after(() => handler.close());
  const implRpc = await handler.handle('codex.inbox.respond', {
    requestId: diskPlanCard.requestId,
    threadId: 'th-plan-pending',
    itemId: diskPlanCard.itemId,
    answers: { plan_action: { answers: ['是，实施此计划'] } },
  }, { device: { deviceId: 'd1', role: 'steer' } });
  assert.equal(implRpc.ok, true);
  assert.equal(implRpc.result.action, 'implement');
  assert.equal(implRpc.result.exitPlanMode, true);
  assert.equal(implRpc.result.status, 'answered');

  const implStart = mockCdp.rpcCalls.filter((c) => c.method === 'turn/start').pop();
  assert.equal(implStart.params.threadId, 'th-plan-pending');
  assert.equal(implStart.params.input[0].text, 'Please implement the plan.\n');
  assert.equal(implStart.params.collaborationMode.mode, 'default');
  assert.equal(implStart.params.turnTrigger, 'plan_implementation');

  // Never resurrects from disk or snapshot
  assert.equal(adapter.listInbox({ threadId: 'th-plan-pending' }).counts.total, 0);
  const snapAfterImpl = await adapter.getThreadSnapshot({ threadId: 'th-plan-pending', limit: 10 });
  assert.equal(snapAfterImpl.inboxItems.filter((i) => i.requestId === diskPlanCard.requestId && i.state === 'pending').length, 0);
  assert.equal(snapAfterImpl.inboxItems.filter((i) => i.requestId === diskPlanCard.requestId && i.state === 'answered').length, 1);

  // 3d. CDP getThreadSnapshot hydrates plan card, then respondInbox custom feedback -> plan mode + plan_feedback + turnTrigger -32602 retry
  const cdpSnap = await adapter.getThreadSnapshot({ threadId: 'th-cdp-snap', limit: 10 });
  const snapCard = cdpSnap.inboxItems.find((i) => i.requestId === 'implement-plan:th-cdp-snap:t-snap-1');
  assert.ok(snapCard, 'CDP getThreadSnapshot must return hydrated plan confirmation card');
  assert.equal(snapCard.state, 'pending');

  rejectTurnTriggerOnce = true;
  const feedbackRes = await adapter.respondInbox({
    requestId: snapCard.requestId,
    threadId: 'th-cdp-snap',
    itemId: snapCard.itemId,
    answers: { plan_action: { answers: ['先补充单元测试再修改网关'] } },
  });
  assert.equal(feedbackRes.ok, true);
  assert.equal(feedbackRes.action, 'feedback');
  assert.equal(feedbackRes.exitPlanMode, false);

  const lastTwoStarts = mockCdp.rpcCalls.filter((c) => c.method === 'turn/start').slice(-2);
  assert.equal(lastTwoStarts[0].params.turnTrigger, 'plan_feedback');
  assert.equal(lastTwoStarts[1].params.turnTrigger, undefined, 'must retry without turnTrigger on -32602 Invalid params');
  assert.equal(lastTwoStarts[1].params.input[0].text, '先补充单元测试再修改网关');
  assert.equal(lastTwoStarts[1].params.collaborationMode.mode, 'plan');
});

test('applyCodexSnapshotByteBudget preserves USER_INPUT/PLANNER_RESPONSE/images/waiting/pending while compressing >1MB tool outputs <= 260KB', async (t) => {
  const bigHead = 'OUT_HEAD_'.padEnd(2400, 'H');
  const bigMid = 'M'.repeat(4000);
  const bigTail = 'OUT_TAIL_'.padStart(1200, 'T');
  const hugeDiffA = 'D'.repeat(5500);
  const hugeDiffB = 'E'.repeat(5500);
  const userLong = `重要用户需求_${'U'.repeat(8000)}_END`;
  const plannerLong = `重要主回复_${'P'.repeat(8000)}_END`;
  const imgEntry = { type: 'localImage', path: 'C:/tmp/snap.png', dataUrl: 'data:image/png;base64,AAAA' };
  const waitingSteps = [{ stepIndex: 0, waitingStepHash: 'w-1', toolName: '审批' }];
  const pendingRequests = [{ id: 'req-1', state: 'pending', question: '确认吗？' }];

  // 1. PWA-shaped steps (USER_INPUT / PLANNER_RESPONSE / TOOL_CALL with toolCalls[] / thinking / images / waitingSteps / pendingRequests)
  const pwaSteps = [
    { itemId: 'u-1', turnId: 'turn-1', type: 'USER_INPUT', text: userLong, images: [imgEntry] },
    {
      itemId: 'tc-1',
      turnId: 'turn-1',
      type: 'TOOL_CALL',
      thinking: `THINK_START_${'R'.repeat(3000)}_THINK_END`,
      images: [imgEntry],
      waitingSteps,
      pendingRequests,
      toolCalls: [{
        id: 'call-1',
        name: 'fileChange',
        args: { diff: hugeDiffA, changes: [{ path: 'src/a.mjs', diff: hugeDiffA }, { path: 'src/b.mjs', diff: hugeDiffB }] },
        output: `${bigHead}${bigMid}${bigTail}`,
      }],
    },
    { itemId: 'p-1', turnId: 'turn-1', type: 'PLANNER_RESPONSE', text: plannerLong },
    { itemId: 'u-2', turnId: 'turn-2', type: 'USER_INPUT', text: '第二轮问题' },
    { itemId: 'p-2', turnId: 'turn-2', type: 'PLANNER_RESPONSE', text: '第二轮回复' },
  ];
  const pwaSnapshotCopy = JSON.stringify(pwaSteps);
  const pass1Steps = applyCodexSnapshotByteBudget(pwaSteps, 260_000);
  assert.equal(JSON.stringify(pwaSteps), pwaSnapshotCopy, 'applyCodexSnapshotByteBudget must be pure and never mutate input');
  assert.equal(pass1Steps[0].text, userLong);
  assert.deepEqual(pass1Steps[0].images, [imgEntry]);
  assert.equal(pass1Steps[2].text, plannerLong);
  assert.deepEqual(pass1Steps[1].images, [imgEntry]);
  assert.deepEqual(pass1Steps[1].waitingSteps, waitingSteps);
  assert.deepEqual(pass1Steps[1].pendingRequests, pendingRequests);
  const out1 = pass1Steps[1].toolCalls[0].output;
  assert.ok(out1.startsWith(bigHead), 'must keep head 2400 chars');
  assert.ok(out1.endsWith(bigTail), 'must keep tail 1200 chars');
  assert.match(out1, /\n… \(输出已省略 \d+ 字符\)/);
  const args1 = pass1Steps[1].toolCalls[0].args;
  assert.ok(JSON.stringify(args1).length <= 2000, 'args must shrink <= 2000 chars');
  assert.deepEqual(args1.changes.map((c) => c.path), ['src/a.mjs', 'src/b.mjs'], 'must preserve file path list');

  // 2. Over-1MB Gateway-shaped turns (normalizeTurnItemsToSteps + Pass 2 compression <= 260_000 bytes)
  const bigTurns = [];
  for (let ti = 0; ti < 10; ti += 1) {
    const items = [
      { id: `u-${ti}`, type: 'userMessage', content: [{ type: 'text', text: ti === 0 ? userLong : `问题 ${ti}` }, ...(ti === 0 ? [{ type: 'localImage', path: 'C:/tmp/u.png' }] : [])] },
      { id: `r-${ti}`, type: 'reasoning', summary: [`RS_${'S'.repeat(2500)}_${ti}`], content: [`RC_${'C'.repeat(2500)}_${ti}`] },
    ];
    for (let ci = 0; ci < 5; ci += 1) {
      items.push({ id: `cmd-${ti}-${ci}`, type: 'commandExecution', command: `cat log-${ti}-${ci}`, aggregatedOutput: `CMD_${ti}_${ci}_` + 'X'.repeat(28_000) });
    }
    items.push({ id: `fc-${ti}`, type: 'fileChange', changes: [{ path: `src/mod-${ti}.mjs`, diff: `DIFF_${ti}_` + 'Y'.repeat(18_000) }] });
    items.push({ id: `a-${ti}`, type: 'agentMessage', text: ti === 0 ? plannerLong : `结论 ${ti}` });
    bigTurns.push({ id: `turn-${ti}`, status: 'completed', items });
  }
  const rawSteps = normalizeTurnItemsToSteps(bigTurns, 'th-mega');
  const rawBytes = Buffer.byteLength(JSON.stringify(rawSteps), 'utf8');
  assert.ok(rawBytes > 1_000_000, `expected >1MB raw steps, got ${rawBytes}`);

  const budgeted = applyCodexSnapshotByteBudget(rawSteps, 260_000);
  const budgetedBytes = Buffer.byteLength(JSON.stringify(budgeted), 'utf8');
  assert.ok(budgetedBytes <= 260_000, `budgeted steps must be <= 260000 bytes (got ${budgetedBytes})`);
  assert.equal(budgeted.find((s) => s.itemId === 'u-0')?.text, userLong);
  assert.equal(budgeted.find((s) => s.itemId === 'u-0')?.images?.[0]?.path, 'C:/tmp/u.png');
  assert.equal(budgeted.find((s) => s.itemId === 'a-0')?.text, plannerLong);
  const earliestCmd = budgeted.find((s) => s.itemId === 'cmd-0-0');
  assert.ok(earliestCmd.aggregatedOutput.length <= 500, `earliest tool output must compress <= 500 chars (got ${earliestCmd.aggregatedOutput.length})`);
  const earliestReason = budgeted.find((s) => s.itemId === 'r-0');
  assert.ok(earliestReason.text.length <= 1000, `earliest reasoning must compress <= 1000 chars (got ${earliestReason.text.length})`);
  assert.equal(budgeted.find((s) => s.itemId === 'fc-0')?.changes?.[0]?.path, 'src/mod-0.mjs');

  // 3. Adapter getThreadSnapshot compresses >1MB snapshot <= 280KB and caps active/waiting queueTimeoutMs to 1200ms
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-budget-adapter-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  seedCodexHomeSqlite(codexHome);
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const mockCdp = await createMockCdpServer({
    onRpc: (req) => {
      if (req.method === 'thread/read') {
        return { result: { thread: { id: req.params.threadId, cwd: tmpDir, status: { type: 'active', activeFlags: ['waitingOnApproval'] } } } };
      }
      if (req.method === 'thread/turns/list') return { result: { data: bigTurns.slice(-6), nextCursor: 'cur-older' } };
      if (req.method === 'thread/queue/list') return { hang: true };
      return { result: {} };
    },
  });
  t.after(async () => mockCdp.close());
  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'r'), codexHome, config: { cdpPort: mockCdp.port, autoReconnect: false } });
  t.after(async () => adapter.close());
  await adapter.ensureStarted();
  mockCdp.pushNotification('turn/started', { threadId: 'th-1', turn: { id: 'turn-active-1', status: 'inProgress' } });
  await new Promise((r) => setTimeout(r, 20));

  const t0 = performance.now();
  const snap = await adapter.getThreadSnapshot({ threadId: 'th-1', limit: 6 });
  const elapsedMs = performance.now() - t0;
  const totalSnapBytes = Buffer.byteLength(JSON.stringify(snap), 'utf8');
  assert.ok(elapsedMs < 2000, `active/waiting queueTimeoutMs (1200ms) must finish well under 2000ms (took ${Math.round(elapsedMs)}ms)`);
  assert.ok(totalSnapBytes <= 280 * 1024, `adapter snapshot JSON must be <= 280KB (got ${totalSnapBytes})`);
  assert.equal(snap.hasMore, true);
  assert.equal(snap.nextCursor, 'cur-older');
  assert.ok(Array.isArray(snap.queue));
  assert.ok(snap.thread?.id === 'th-1');
});

test('findPendingAsyncQuestions uses mtimeMs+size cache (>=15s TTL) & single-thread WHERE thread_id=? fast path', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-pending-cache-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  const { statePath, histPath } = seedCodexHomeSqlite(codexHome);
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const sdb = new DatabaseSync(statePath);
  try {
    const insT = sdb.prepare(`
      INSERT INTO threads (id, rollout_path, created_at, updated_at, created_at_ms, updated_at_ms, recency_at, recency_at_ms, cwd, title, name, preview, first_user_message, archived, is_pinned, project_id, model, reasoning_effort, model_provider, thread_source, source, originator, git_branch, tokens_used)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (let i = 0; i < 25; i += 1) {
      const tid = i === 24 ? 'th-older-async' : `th-recent-${i}`;
      const sec = 1700001000 - i * 10;
      insT.run(tid, '', sec, sec, sec * 1000, sec * 1000, sec, sec * 1000, tmpDir, tid, tid, tid, tid, 0, 0, 'proj-1', 'gpt-5.4', 'medium', 'openai', 'desktop', 'desktop', 'Codex Desktop', 'main', 10);
    }
  } finally { sdb.close(); }

  const hdb = new DatabaseSync(histPath);
  try {
    const insTurn = hdb.prepare('INSERT INTO thread_turns (thread_id, turn_id, rollout_ordinal, status, error_json, started_at, completed_at, duration_ms, root_turn_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const insItem = hdb.prepare('INSERT INTO thread_items (thread_id, turn_id, item_id, rollout_ordinal, created_at_ms, item_json, item_type, started_at_ms, completed_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    insTurn.run('th-recent-0', 'tr-0', 1, 'completed', null, 1700001000, 1700001001, 100, 'tr-0');
    insItem.run('th-recent-0', 'tr-0', 'a-r0', 1, 1700001000001, JSON.stringify({ id: 'a-r0', type: 'agentMessage', text: 'Pick A', delivery: 'async', questions: [{ title: 'Recent Q', options: ['X'] }] }), 'agentMessage', 1700001000001, 1700001000002);
    insTurn.run('th-older-async', 'to-1', 1, 'completed', null, 1700000100, 1700000101, 100, 'to-1');
    insItem.run('th-older-async', 'to-1', 'a-old', 1, 1700000100001, JSON.stringify({ id: 'a-old', type: 'agentMessage', text: 'Pick Old', delivery: 'async', questions: [{ title: 'Older Q', options: ['Y'] }] }), 'agentMessage', 1700000100001, 1700000100002);
  } finally { hdb.close(); }

  let nowMs = 500_000;
  const df = createCodexDiskFallback({ codexHome, now: () => nowMs });

  // 1. Global scan caches with mtimeMs+size and stays warm past +15s (at +20s)
  const g1 = df.findPendingAsyncQuestions(20);
  assert.equal(g1.length, 1);
  assert.equal(g1[0].threadId, 'th-recent-0');

  // Single-thread fast path finds even thread outside top-20 via WHERE thread_id = ?
  const singleOld = df.findPendingAsyncQuestions(20, { threadId: 'th-older-async' });
  assert.equal(singleOld.length, 1);
  assert.equal(singleOld[0].itemId, 'a-old');

  // Verify single-thread cache hit and global cache hit at +20s (when mtimeMs+size unchanged)
  nowMs += 20_000;
  const origDbStat = fs.statSync(histPath);
  const g2 = df.findPendingAsyncQuestions(20);
  assert.deepEqual(g2, g1);
  assert.equal(df.findPendingAsyncQuestions({ threadId: 'th-older-async' }).length, 1);
  assert.equal(fs.statSync(histPath).mtimeMs, origDbStat.mtimeMs);

  // 2. Writing to SQLite/WAL immediately invalidates mtimeMs+size cache even within TTL
  const hdb2 = new DatabaseSync(histPath);
  try {
    hdb2.prepare('INSERT INTO thread_turns (thread_id, turn_id, rollout_ordinal, status, error_json, started_at, completed_at, duration_ms, root_turn_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('th-recent-1', 'tr-1', 1, 'completed', null, 1700001010, 1700001011, 100, 'tr-1');
    hdb2.prepare('INSERT INTO thread_items (thread_id, turn_id, item_id, rollout_ordinal, created_at_ms, item_json, item_type, started_at_ms, completed_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('th-recent-1', 'tr-1', 'a-r1', 1, 1700001010001, JSON.stringify({ id: 'a-r1', type: 'agentMessage', text: 'Pick B', delivery: 'async', questions: [{ title: 'New Q', options: ['Z'] }] }), 'agentMessage', 1700001010001, 1700001010002);
  } finally { hdb2.close(); }

  nowMs += 100;
  const g3 = df.findPendingAsyncQuestions(20);
  assert.equal(g3.length, 2, 'SQLite/WAL size+mtime change must immediately invalidate cache');
  assert.equal(df.findPendingAsyncQuestions(20, { threadId: 'th-recent-1' })[0]?.itemId, 'a-r1');

  // 3. adapter.listInbox({ threadId }) delegates single threadId fast path without full scan
  const adapter = createCodexAdapter({
    remoteDir: path.join(tmpDir, 'r'),
    codexHome,
    cdpDiscoverer: async () => { throw Object.assign(new Error('offline'), { code: 'codex_cdp_not_found' }); },
    config: { autoReconnect: false },
  });
  t.after(async () => adapter.close());
  const singleInbox = adapter.listInbox({ threadId: 'th-older-async' });
  assert.equal(singleInbox.items.length, 1);
  assert.equal(singleInbox.items[0].threadId, 'th-older-async');
});

test('codex.project.state rapid burst (>120 calls) is exempt from write rate limit and adapter serializes setProjectSidebarState', async (t) => {
  const tmpDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-proj-burst-')));
  const codexHome = path.join(tmpDir, 'codex-home');
  const gwDir = path.join(tmpDir, 'gw');
  seedCodexHomeSqlite(codexHome);
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const mockCdp = await createMockCdpServer({
    onRpc: (req) => (req.method === 'project/list'
      ? { result: { data: [{ id: 'proj-1', name: 'Alpha Repo', position: 0 }] } }
      : { result: {} }),
  });
  t.after(async () => mockCdp.close());

  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'r'), codexHome, config: { cdpPort: mockCdp.port, autoReconnect: false } });
  t.after(async () => adapter.close());
  await adapter.ensureStarted();
  await pollUntil(() => adapter.getStatus().lastProbeAtMs > 0);
  await new Promise((r) => setTimeout(r, 40));

  // 1. Overlapping adapter.setProjectSidebarState calls run strictly serialized without interleaving click/inspect polls
  let activeOps = 0;
  let maxConcurrentOps = 0;
  let insideSetState = false;
  const timeline = [];
  const origSetSidebar = adapter._cdp.setSidebarProjectState;
  const origInspect = adapter._cdp.inspectDesktopUi;
  adapter._cdp.setSidebarProjectState = async (payload) => {
    insideSetState = true;
    activeOps += 1;
    maxConcurrentOps = Math.max(maxConcurrentOps, activeOps);
    timeline.push(`enter:${payload.collapsed}`);
    await new Promise((r) => setTimeout(r, 15));
    try {
      const r = await origSetSidebar(payload);
      return { ...r, matched: false };
    } finally {
      timeline.push(`clickDone:${payload.collapsed}`);
    }
  };
  adapter._cdp.inspectDesktopUi = async () => {
    await new Promise((r) => setTimeout(r, 10));
    const ui = await origInspect();
    if (insideSetState) {
      insideSetState = false;
      activeOps -= 1;
      timeline.push('exit');
    }
    return ui;
  };

  const serResults = await Promise.all([
    adapter.setProjectSidebarState({ projectId: 'proj-1', collapsed: true }),
    adapter.setProjectSidebarState({ projectId: 'proj-1', collapsed: false }),
    adapter.setProjectSidebarState({ projectId: 'proj-1', collapsed: true }),
    adapter.setProjectSidebarState({ projectId: 'proj-1', collapsed: false }),
  ]);
  assert.equal(serResults.every((r) => r.ok), true);
  assert.equal(maxConcurrentOps, 1, `setProjectSidebarState calls must never overlap (timeline: ${timeline.join(',')})`);
  assert.deepEqual(
    timeline,
    ['enter:true', 'clickDone:true', 'exit', 'enter:false', 'clickDone:false', 'exit', 'enter:true', 'clickDone:true', 'exit', 'enter:false', 'clickDone:false', 'exit']
  );

  // Restore fast stubs for WS burst test (flip collapsed on each call so poll exits in 1 tick)
  let stubCollapsed = false;
  adapter._cdp.setSidebarProjectState = async (payload) => {
    stubCollapsed = Boolean(payload.collapsed);
    return { ok: true, matched: true, sidebarProjects: [{ id: 'proj-1', label: 'Alpha Repo', collapsed: stubCollapsed, visibleCount: 5 }] };
  };
  adapter._cdp.inspectDesktopUi = async () => ({
    sidebarProjects: [{ id: 'proj-1', label: 'Alpha Repo', collapsed: stubCollapsed, visibleCount: 5 }],
  });

  // 2. Real gateway WS server (default 20/min write bucket) handles 25 codex.project.state writes without rate limit & preserves quota
  const gw = await createGatewayServer({
    remoteDir: gwDir,
    config: { transport: 'loopback', host: '127.0.0.1', port: 0, codex: { enabled: true, mode: 'cdp', autoStart: false } },
    codexAdapter: adapter,
  });
  t.after(async () => gw.close());

  const connectRole = async (role, code) => {
    writePairing({ code, expiresAt: Date.now() + 60_000, role, gatewayFingerprint: '' }, { remoteDir: gwDir });
    const kp = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const pairRes = await (await fetch(`http://127.0.0.1:${gw.port}/api/pair/complete`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, deviceName: role, turboAcknowledged: true, publicKeyJwk: await crypto.webcrypto.subtle.exportKey('jwk', kp.publicKey) }) })).json();
    assert.equal(pairRes.ok, true);
    const { nonce } = await (await fetch(`http://127.0.0.1:${gw.port}/api/auth/challenge`)).json();
    const { socket, head } = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: gw.port, path: '/ws', method: 'GET', headers: { Host: `127.0.0.1:${gw.port}`, Origin: `http://127.0.0.1:${gw.port}`, Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64') } });
      req.on('upgrade', (_res, sock, hd) => resolve({ socket: sock, head: hd }));
      req.on('response', (res) => reject(new Error(`ws_upgrade_${res.statusCode}`)));
      req.on('error', reject); req.end();
    });
    const maskSend = (obj) => {
      const data = Buffer.from(JSON.stringify(obj), 'utf8'), mask = crypto.randomBytes(4);
      const hdr = data.length < 126 ? Buffer.from([0x81, 0x80 | data.length]) : Buffer.from([0x81, 0x80 | 126, (data.length >> 8) & 0xff, data.length & 0xff]);
      const masked = Buffer.allocUnsafe(data.length);
      for (let i = 0; i < data.length; i += 1) masked[i] = data[i] ^ mask[i & 3];
      socket.write(Buffer.concat([hdr, mask, masked]));
    };
    const queue = []; let rxBuf = Buffer.from(head || []);
    const pendingRes = new Map();
    const pump = (chunk) => {
      if (chunk) rxBuf = Buffer.concat([rxBuf, chunk]);
      const { frames, rest } = decodeWsClientFrames(rxBuf);
      rxBuf = rest;
      for (const f of frames) {
        if (f.opcode !== 0x1) continue;
        const msg = JSON.parse(f.payload.toString('utf8'));
        queue.push(msg);
        if (msg.type === 'res' && pendingRes.has(msg.reqId)) {
          const resolveRes = pendingRes.get(msg.reqId);
          pendingRes.delete(msg.reqId);
          resolveRes(msg);
        }
      }
    };
    socket.on('data', pump); pump();
    const sigBuf = await crypto.webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, new TextEncoder().encode(`maga-remote/1:hello:${nonce}:${pairRes.deviceId}:0:`));
    maskSend({ type: 'hello', protocol: 'maga-remote/1', deviceId: pairRes.deviceId, nonce, signature: Buffer.from(sigBuf).toString('base64url'), lastSeq: 0, lastEpoch: '' });
    await pollUntil(() => queue.some((m) => m.type === 'welcome'));
    return {
      close: () => socket.destroy(),
      rpc: (reqId, method, params) => new Promise((resolve) => {
        const hit = queue.find((m) => m.type === 'res' && m.reqId === reqId);
        if (hit) return resolve(hit);
        pendingRes.set(reqId, resolve);
        maskSend({ type: 'req', reqId, method, params });
      }),
    };
  };

  const obs = await connectRole('observe', 'CDXBOBS1');
  const steer = await connectRole('steer', 'CDXBSTR1');
  t.after(() => { obs.close(); steer.close(); });

  assert.equal((await obs.rpc('cobs-1', 'codex.project.state', { projectId: 'proj-1', collapsed: true })).error, 'forbidden_role_observe');

  const results = await Promise.all(
    Array.from({ length: 30 }, (_, i) => steer.rpc(`cp-${i}`, 'codex.project.state', { projectId: 'proj-1', collapsed: i % 2 === 0 }))
  );
  assert.equal(results.filter((r) => r.ok).length, 30, `all 30 codex.project.state RPCs must succeed: ${JSON.stringify(results.filter((r) => !r.ok))}`);
  // Other Codex write methods still enforce the 20/min write rate limit (not consumed by codex.project.state)
  for (let i = 0; i < 20; i += 1) {
    const ann = await steer.rpc(`ann-${i}`, 'codex.thread.annotate', { threadId: 'th-1', title: `t-${i}` });
    assert.equal(ann.ok, true, `annotate-${i} should not be exhausted by codex.project.state burst: ${JSON.stringify(ann)}`);
  }
  const annLimited = await steer.rpc('ann-over', 'codex.thread.annotate', { threadId: 'th-1', title: 'over' });
  assert.equal(annLimited.error, 'write_rate_limited');
  assert.equal((await steer.rpc('cp-after-limit', 'codex.project.state', { projectId: 'proj-1', collapsed: false })).ok, true);
});

test('Rollout answered request_user_input Q&As parse, mask secrets, survive byte budget, and merge in exact order (disk + CDP)', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-qa-history-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  const { statePath, histPath } = seedCodexHomeSqlite(codexHome);
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const turnId = 'turn-qa-1';
  const rolloutDir = path.join(codexHome, 'sessions', '2026', '12', '08');
  fs.mkdirSync(rolloutDir, { recursive: true });
  const rolloutFile = path.join(rolloutDir, 'rollout-2026-12-08-th-1.jsonl');
  const rolloutLines = [
    '{malformed-json-line',
    JSON.stringify({ timestamp: '2026-12-08T04:06:06.597Z', type: 'event_msg', payload: { type: 'task_started', turn_id: turnId } }),
    JSON.stringify({ timestamp: '2026-12-08T04:06:06.631Z', type: 'turn_context', payload: { turn_id: turnId } }),
    JSON.stringify({ timestamp: '2026-12-08T04:06:06.649Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: turnId, item: { type: 'UserMessage', id: 'u-qa-1', content: [{ type: 'text', text: '写一首宋代的' }] } } }),
    JSON.stringify({ timestamp: '2026-12-08T04:06:50.886Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: turnId, item: { type: 'AgentMessage', id: 'msg-qa-1', content: [{ type: 'Text', text: '先确认体裁和题材。' }] } } }),
    JSON.stringify({
      timestamp: '2026-12-08T04:06:50.989Z',
      type: 'response_item',
      payload: {
        type: 'function_call',
        name: 'request_user_input',
        call_id: 'call_qa_1',
        arguments: JSON.stringify({
          questions: [
            { id: 'form', header: '体裁', question: '你想要哪一种宋代风格？' },
            { id: 'secret_key', header: '密钥', question: '请输入密钥', isSecret: true },
          ],
        }),
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-08T04:10:46.516Z',
      type: 'retained_context',
      payload: {
        type: 'verified_answer',
        turn_id: turnId,
        call_id: 'call_qa_1',
        questions: [
          { question: '你想要哪一种宋代风格？\n宋词: 填词', answer: '5个字' },
        ],
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-08T04:10:46.526Z',
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: 'call_qa_1',
        output: JSON.stringify({ answers: { form: { answers: ['5个字'] }, secret_key: { answers: ['top-secret-xyz'] } } }),
        internal_chat_message_metadata_passthrough: { turn_id: turnId, create_time: 1796703046.526 },
      },
    }),
    // Second consecutive Q&A in the same turn (shares afterItemId = 'msg-qa-1')
    JSON.stringify({
      timestamp: '2026-12-08T04:11:28.459Z',
      type: 'response_item',
      payload: {
        type: 'function_call',
        name: 'request_user_input',
        call_id: 'call_qa_2',
        arguments: JSON.stringify({
          questions: [{ id: 'five_chars', header: '字数', question: '你说的「5个字」是每句五个字吗？' }],
        }),
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-08T04:11:34.039Z',
      type: 'retained_context',
      payload: {
        type: 'verified_answer',
        turn_id: turnId,
        call_id: 'call_qa_2',
        questions: [{ question: '你说的「5个字」是每句五个字吗？\n每句五字，共四句（推荐）: 五言绝句。', answer: '每句五字，共四句（推荐）' }],
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-08T04:11:34.046Z',
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: 'call_qa_2',
        output: JSON.stringify({ answers: { five_chars: { answers: ['每句五字，共四句（推荐）'] } } }),
        internal_chat_message_metadata_passthrough: { turn_id: turnId, create_time: 1796703094.046 },
      },
    }),
    // Partial-rollout verified_answer without preceding function_call (different turn)
    JSON.stringify({
      timestamp: '2026-12-08T04:12:00.000Z',
      type: 'retained_context',
      payload: {
        type: 'verified_answer',
        turn_id: 'turn-partial',
        call_id: 'call_partial_1',
        questions: [{ question: '选择格式？\n五言绝句: 四句二十字', answer: '五言绝句' }],
      },
    }),
    JSON.stringify({ timestamp: '2026-12-08T04:12:25.985Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: turnId, item: { type: 'Plan', id: 'plan-qa-1', text: '## 五言绝句' } } }),
  ];
  fs.writeFileSync(rolloutFile, rolloutLines.join('\n') + '\n', 'utf8');

  const sdb = new DatabaseSync(statePath);
  try { sdb.prepare('UPDATE threads SET rollout_path = ? WHERE id = ?').run(rolloutFile, 'th-1'); } finally { sdb.close(); }
  const hdb = new DatabaseSync(histPath);
  try {
    hdb.prepare('DELETE FROM thread_items WHERE thread_id = ?').run('th-1');
    hdb.prepare('DELETE FROM thread_turns WHERE thread_id = ?').run('th-1');
    hdb.prepare('INSERT INTO thread_turns (thread_id, turn_id, rollout_ordinal, status, error_json, started_at, completed_at, duration_ms, root_turn_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('th-1', turnId, 1, 'completed', null, 1796702766, 1796703146, 1000, turnId);
    const insItem = hdb.prepare('INSERT INTO thread_items (thread_id, turn_id, item_id, rollout_ordinal, created_at_ms, item_json, item_type, started_at_ms, completed_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    insItem.run('th-1', turnId, 'u-qa-1', 1, 1796702766649, JSON.stringify({ id: 'u-qa-1', type: 'userMessage', content: [{ type: 'text', text: '写一首宋代的' }] }), 'userMessage', 1796702766649, 1796702766649);
    insItem.run('th-1', turnId, 'msg-qa-1', 2, 1796702810886, JSON.stringify({ id: 'msg-qa-1', type: 'agentMessage', text: '先确认体裁和题材。' }), 'agentMessage', 1796702810880, 1796702810886);
    insItem.run('th-1', turnId, 'plan-qa-1', 3, 1796703145985, JSON.stringify({ id: 'plan-qa-1', type: 'plan', text: '## 五言绝句' }), 'plan', 1796703145758, 1796703145985);
  } finally { hdb.close(); }

  const df = createCodexDiskFallback({ codexHome });
  const qas = df.getThreadAnsweredQuestions('th-1');
  assert.equal(qas.length, 3);
  assert.equal(qas[0].questions.length, 2);
  assert.deepEqual(qas[0].questions[0].answers, ['5个字']);
  assert.deepEqual(qas[0].questions[1].answers, ['••••••']);
  assert.equal(qas[2].questions[0].question, '选择格式？');
  assert.deepEqual(qas[2].questions[0].answers, ['五言绝句']);

  // Empty rollout_path falls back to sessions/ directory search; turnIds Set filters cleanly
  const sdb2 = new DatabaseSync(statePath);
  try { sdb2.prepare('UPDATE threads SET rollout_path = ? WHERE id = ?').run('', 'th-1'); } finally { sdb2.close(); }
  const filtered = df.getThreadAnsweredQuestions('th-1', { turnIds: new Set([turnId]) });
  assert.equal(filtered.length, 2);

  // Offline disk getThreadSnapshot produces exact ordering without turn-partial leaking in
  const diskSnap = df.getThreadSnapshot({ threadId: 'th-1', limit: 15 });
  assert.deepEqual(
    diskSnap.steps.map((s) => `${s.type}:${s.itemId}`),
    ['userMessage:u-qa-1', 'agentMessage:msg-qa-1', 'userInputResponse:qa-call_qa_1', 'userInputResponse:qa-call_qa_2', 'plan:plan-qa-1']
  );

  // applyCodexSnapshotByteBudget preserves userInputResponse & questions intact under extreme pressure
  const hugeSteps = [
    ...diskSnap.steps.slice(0, 2),
    { id: 'cmd-huge', itemId: 'cmd-huge', turnId, type: 'commandExecution', command: 'cat', aggregatedOutput: 'Z'.repeat(300_000), codexAnsweredQuestions: [{ id: 'x', answers: ['keep'] }] },
    ...diskSnap.steps.slice(2),
  ];
  const budgeted = applyCodexSnapshotByteBudget(hugeSteps, 20_000);
  const keptQa1 = budgeted.find((s) => s.itemId === 'qa-call_qa_1');
  assert.ok(keptQa1 && keptQa1.questions.length === 2);
  assert.deepEqual(keptQa1.questions[0].answers, ['5个字']);
  assert.deepEqual(keptQa1.questions[1].answers, ['••••••']);
  assert.deepEqual(budgeted.find((s) => s.itemId === 'cmd-huge')?.codexAnsweredQuestions, [{ id: 'x', answers: ['keep'] }]);

  // mergeAnsweredQuestionsIntoSteps does not mutate inputs and handles timestamp fallback + dedup
  const baseSteps = [
    normalizeThreadItem({ id: 'u-1', type: 'userMessage', content: [{ type: 'text', text: 'hi' }], startedAtMs: 9000 }, { id: 't-ts' }, 'th-1'),
    normalizeThreadItem({ id: 'm-1', type: 'agentMessage', text: 'ok', startedAtMs: 1000 }, { id: 't-ts' }, 'th-1'),
    normalizeThreadItem({ id: 'p-1', type: 'plan', text: 'plan', startedAtMs: 3000 }, { id: 't-ts' }, 'th-1'),
  ];
  const baseSnapJson = JSON.stringify(baseSteps);
  const mergedTs = mergeAnsweredQuestionsIntoSteps(baseSteps, [
    normalizeThreadItem({ id: 'qa-ts', type: 'userInputResponse', callId: 'ts', createdAtMs: 2000, questions: [{ id: 'q', question: 'Q?', answers: ['A'] }] }, { id: 't-ts' }, 'th-1'),
    normalizeThreadItem({ id: 'qa-ts', type: 'userInputResponse', callId: 'ts', createdAtMs: 2000, questions: [{ id: 'q', question: 'Dup?', answers: ['D'] }] }, { id: 't-ts' }, 'th-1'),
    normalizeThreadItem({ id: 'qa-other', type: 'userInputResponse', callId: 'other', createdAtMs: 2000, questions: [{ id: 'q', question: 'Other?', answers: ['O'] }] }, { id: 't-missing' }, 'th-1'),
  ]);
  assert.equal(JSON.stringify(baseSteps), baseSnapJson);
  assert.deepEqual(mergedTs.map((s) => s.itemId), ['u-1', 'm-1', 'qa-ts', 'p-1']);

  // Online CDP getThreadSnapshot includes answered Q&As in exact order without duplicates
  const mockCdp = await createMockCdpServer({
    onRpc: (req) => {
      if (req.method === 'thread/read') return { result: { thread: { id: 'th-1', cwd: tmpDir, status: { type: 'idle' } } } };
      if (req.method === 'thread/turns/list') {
        return {
          result: {
            data: [{
              id: turnId,
              status: 'completed',
              items: [
                { id: 'u-qa-1', type: 'userMessage', content: [{ type: 'text', text: '写一首宋代的' }], startedAtMs: 1796702766649 },
                { id: 'msg-qa-1', type: 'agentMessage', text: '先确认体裁和题材。', startedAtMs: 1796702810880 },
                { id: 'plan-qa-1', type: 'plan', text: '## 五言绝句', startedAtMs: 1796703145758 },
              ],
            }],
          },
        };
      }
      if (req.method === 'thread/queue/list') return { result: { data: [] } };
      return { result: {} };
    },
  });
  t.after(async () => mockCdp.close());
  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'r'), codexHome, config: { cdpPort: mockCdp.port, autoReconnect: false } });
  t.after(async () => adapter.close());
  await adapter.ensureStarted();

  const cdpSnap = await adapter.getThreadSnapshot({ threadId: 'th-1', limit: 15 });
  assert.deepEqual(
    cdpSnap.steps.map((s) => `${s.type}:${s.itemId}`),
    ['userMessage:u-qa-1', 'agentMessage:msg-qa-1', 'userInputResponse:qa-call_qa_1', 'userInputResponse:qa-call_qa_2', 'plan:plan-qa-1']
  );
  assert.deepEqual(cdpSnap.steps[2].questions[1].answers, ['••••••']);
});

test('Live respondInbox for requestUserInput emits userInputResponse codex_item delta and deduplicates against rollout history', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-qa-live-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  const { statePath } = seedCodexHomeSqlite(codexHome);
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const turnId = 't-live-qa';
  const rolloutFile = path.join(codexHome, 'sessions', 'rollout-live.jsonl');
  fs.mkdirSync(path.dirname(rolloutFile), { recursive: true });
  fs.writeFileSync(rolloutFile, '', 'utf8');
  const sdb = new DatabaseSync(statePath);
  try { sdb.prepare('UPDATE threads SET rollout_path = ? WHERE id = ?').run(rolloutFile, 'th-1'); } finally { sdb.close(); }

  const mockCdp = await createMockCdpServer({
    onRpc: (req) => {
      if (req.method === 'thread/read') return { result: { thread: { id: 'th-1', cwd: tmpDir, status: { type: 'active', activeFlags: [] } } } };
      if (req.method === 'thread/turns/list') {
        return {
          result: {
            data: [{
              id: turnId,
              status: 'inProgress',
              items: [
                { id: 'u-live-1', type: 'userMessage', content: [{ type: 'text', text: 'Start' }], startedAtMs: 1700000001000 },
                { id: 'msg-live-1', type: 'agentMessage', text: 'Need input', startedAtMs: 1700000002000 },
              ],
            }],
          },
        };
      }
      if (req.method === 'thread/queue/list') return { result: { data: [] } };
      return { result: {} };
    },
  });
  t.after(async () => mockCdp.close());

  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'r'), codexHome, config: { cdpPort: mockCdp.port, autoReconnect: false } });
  t.after(async () => adapter.close());
  const deltas = [];
  adapter.onDelta((d) => deltas.push(d));
  await adapter.ensureStarted();

  mockCdp.pushServerRequest({
    id: 707,
    method: 'item/tool/requestUserInput',
    params: {
      threadId: 'th-1',
      turnId,
      itemId: 'call_live_1',
      questions: [
        { id: 'style', header: '风格', question: '选风格？' },
        { id: 'token', header: 'Token', question: '密钥？', isSecret: true },
      ],
    },
  });
  await pollUntil(() => adapter.listInbox({ threadId: 'th-1' }).items.some((i) => i.requestId === '707'));

  const res = await adapter.respondInbox({
    requestId: '707',
    threadId: 'th-1',
    itemId: 'call_live_1',
    answers: { style: { answers: ['古风'] }, token: { answers: ['secret-abc'] } },
  });
  assert.equal(res.ok, true);

  const qaDelta = deltas.find((d) => d.kind === 'codex_item' && d.data?.step?.type === 'userInputResponse');
  assert.ok(qaDelta, 'respondInbox must emit codex_item delta for userInputResponse');
  assert.equal(qaDelta.data.phase, 'completed');
  assert.equal(qaDelta.data.step.itemId, 'qa-call_live_1');
  assert.equal(qaDelta.data.step.callId, 'call_live_1');
  assert.deepEqual(qaDelta.data.step.questions[0].answers, ['古风']);
  assert.deepEqual(qaDelta.data.step.questions[1].answers, ['••••••']);

  // Live snapshot includes the answered Q&A immediately before rollout is written
  const snapLive = await adapter.getThreadSnapshot({ threadId: 'th-1', limit: 15 });
  assert.equal(snapLive.steps.filter((s) => s.itemId === 'qa-call_live_1').length, 1);

  // Once rollout flushes the same call_id, snapshot deduplicates cleanly (only 1 card, never 2)
  fs.writeFileSync(rolloutFile, [
    JSON.stringify({ timestamp: '2026-12-08T05:00:00.000Z', type: 'turn_context', payload: { turn_id: turnId } }),
    JSON.stringify({ timestamp: '2026-12-08T05:00:01.000Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: turnId, item: { id: 'msg-live-1', type: 'AgentMessage' } } }),
    JSON.stringify({ timestamp: '2026-12-08T05:00:02.000Z', type: 'response_item', payload: { type: 'function_call', name: 'request_user_input', call_id: 'call_live_1', arguments: JSON.stringify({ questions: [{ id: 'style', header: '风格', question: '选风格？' }, { id: 'token', header: 'Token', question: '密钥？', isSecret: true }] }) } }),
    JSON.stringify({ timestamp: '2026-12-08T05:00:05.000Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_live_1', output: JSON.stringify({ answers: { style: { answers: ['古风'] }, token: { answers: ['secret-abc'] } } }) } }),
  ].join('\n') + '\n', 'utf8');

  const snapAfterFlush = await adapter.getThreadSnapshot({ threadId: 'th-1', limit: 15 });
  assert.equal(snapAfterFlush.steps.filter((s) => s.itemId === 'qa-call_live_1').length, 1);
  assert.deepEqual(snapAfterFlush.steps.map((s) => s.itemId), ['u-live-1', 'msg-live-1', 'qa-call_live_1']);
});

test('sendMessage resolves early on turn/started even when turn/start RPC ack stalls, skips sidebar scan, and ws-server does not head-of-line block codex.thread.send behind slow reads', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-send-fast-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const codexHome = path.join(tmpDir, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  let turnStartCount = 0;

  const mockCdp = await createMockCdpServer({
    onRpc: (req) => {
      if (req.method === 'thread/read') return { result: { thread: { id: 'th-big', title: '测试2', status: { type: 'idle' }, cwd: 'C:/soft/gemini' } } };
      if (req.method === 'turn/start') {
        turnStartCount += 1;
        const turnId = `turn-fast-${turnStartCount}`;
        // Simulate large-rollout thread where turn/started notification arrives quickly,
        // while the turn/start mcp-response itself is severely delayed (no reply!).
        setTimeout(() => {
          mockCdp.pushNotification('turn/started', { threadId: 'th-big', turn: { id: turnId, status: 'inProgress' } });
        }, 40);
        return null;
      }
      return { result: {} };
    },
  });
  t.after(async () => mockCdp.close());

  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'r-fast'), codexHome, config: { cdpPort: mockCdp.port, autoReconnect: false } });
  t.after(async () => adapter.close());
  await adapter.ensureStarted();

  const t0 = Date.now();
  const res = await adapter.sendMessage({ threadId: 'th-big', text: '继续执行', clientUserMessageId: 'cmsg-early-1' });
  const elapsed = Date.now() - t0;
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'turn_started');
  assert.equal(res.turn?.id, 'turn-fast-1');
  assert.equal(res.confirmedOnDesktop, true);
  assert.ok(elapsed < 2000, `expected early turn/started confirmation (<2000ms), got ${elapsed}ms`);

  const res2 = await adapter.sendMessage({ threadId: 'th-big', text: '第二条', forceIgnoreDesktopDraft: true });
  assert.equal(res2.ok, true);
  assert.equal(res2.turn?.id, 'turn-fast-2');

  // Verify codex-tap-script never abandons turn/start or turn/steer on timeout, supports includeSidebar:false, and ws-server routes codex reads/writes concurrently
  const tapSrc = fs.readFileSync(path.resolve('remote/gateway/codex-tap-script.mjs'), 'utf8');
  assert.match(tapSrc, /if \(method !== 'turn\/start' && method !== 'turn\/steer'\)/);
  assert.match(tapSrc, /includeSidebar \? inspectSidebarProjects\(\) : null/);
  const wsSrc = fs.readFileSync(path.resolve('remote/gateway/ws-server.mjs'), 'utf8');
  assert.match(wsSrc, /WRITE_METHODS\.has\(reqMethod\) \|\| CODEX_WRITE_METHODS\.has\(reqMethod\)/);
  assert.match(wsSrc, /READ_METHODS\.has\(reqMethod\) \|\| CODEX_READ_METHODS\.has\(reqMethod\)/);
});

test('getThreadTokenUsage hydrates context ring from rollout tail (skipping info:null & >256KB tail), feeds disk & CDP snapshots, and yields to live thread/tokenUsage/updated', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-token-usage-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const codexHome = path.join(tmpDir, 'codex-home');
  const { statePath, histPath } = seedCodexHomeSqlite(codexHome);
  const rolloutFile = path.join(codexHome, 'sessions', '2026', '12', '08', 'rollout-usage-th-u1.jsonl');
  fs.mkdirSync(path.dirname(rolloutFile), { recursive: true });

  const sdb = new DatabaseSync(statePath);
  try {
    sdb.prepare(`
      INSERT INTO threads (id, rollout_path, created_at, updated_at, created_at_ms, updated_at_ms, recency_at, recency_at_ms, cwd, title, name, preview, first_user_message, archived, is_pinned, project_id, model, reasoning_effort, model_provider, thread_source, source, originator, git_branch, tokens_used)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('th-u1', rolloutFile, 1700000100, 1700000100, 1700000100000, 1700000100000, 1700000100, 1700000100000, tmpDir, '测试2', '测试2', '测试2', '测试2', 0, 0, 'proj-1', 'gpt-6.2-sol', 'high', 'openai', 'desktop', 'desktop', 'Codex Desktop', 'main', 4469781);
  } finally { sdb.close(); }

  const hdb = new DatabaseSync(histPath);
  try {
    hdb.prepare('INSERT INTO thread_turns (thread_id, turn_id, rollout_ordinal, status, error_json, started_at, completed_at, duration_ms, root_turn_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('th-u1', 'turn-u1', 1, 'completed', null, 1700000100, 1700000105, 5000, 'turn-u1');
    hdb.prepare('INSERT INTO thread_items (thread_id, turn_id, item_id, rollout_ordinal, created_at_ms, item_json, item_type, started_at_ms, completed_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('th-u1', 'turn-u1', 'item-u1', 1, 1700000100001, JSON.stringify({ id: 'item-u1', type: 'agentMessage', text: 'Done' }), 'agentMessage', 1700000100001, 1700000100002);
  } finally { hdb.close(); }

  // Write >260KB padding after token_count + a trailing info:null event so tail window widening & null skipping are exercised
  const bigNoise = JSON.stringify({ timestamp: '2026-12-08T09:00:02.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'X'.repeat(270 * 1024) }] } });
  fs.writeFileSync(rolloutFile, [
    JSON.stringify({ timestamp: '2026-12-08T09:00:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-u1', model_context_window: 475000 } }),
    JSON.stringify({
      timestamp: '2026-12-08T09:00:01.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 140705, cached_input_tokens: 136832, output_tokens: 1081, reasoning_output_tokens: 200, total_tokens: 141786 },
          total_token_usage: { input_tokens: 4452057, cached_input_tokens: 4111744, output_tokens: 17724, reasoning_output_tokens: 6494, total_tokens: 4469781 },
          model_context_window: 475000,
        },
      },
    }),
    bigNoise,
    JSON.stringify({ timestamp: '2026-12-08T09:00:03.000Z', type: 'event_msg', payload: { type: 'token_count', info: null } }),
  ].join('\n') + '\n', 'utf8');

  const df = createCodexDiskFallback({ codexHome });
  const diskUsage = df.getThreadTokenUsage('th-u1');
  assert.deepEqual(diskUsage, {
    modelContextWindow: 475000,
    last: { totalTokens: 141786, inputTokens: 140705, cachedInputTokens: 136832, outputTokens: 1081, reasoningOutputTokens: 200 },
    total: { totalTokens: 4469781, inputTokens: 4452057, cachedInputTokens: 4111744, outputTokens: 17724, reasoningOutputTokens: 6494 },
  });

  // Offline disk getThreadSnapshot returns hydrated tokenUsage
  const diskSnap = df.getThreadSnapshot({ threadId: 'th-u1', limit: 10 });
  assert.deepEqual(diskSnap.tokenUsage, diskUsage);

  // Online CDP getThreadSnapshot hydrates from rollout tail before any live notification, then yields to live thread/tokenUsage/updated
  const mockCdp = await createMockCdpServer({
    onRpc: (req) => {
      if (req.method === 'thread/read') return { result: { thread: { id: 'th-u1', cwd: tmpDir, model: 'gpt-6.2-sol', status: { type: 'idle' } } } };
      if (req.method === 'thread/turns/list') return { result: { data: [{ id: 'turn-u1', status: 'completed', items: [{ id: 'item-u1', type: 'agentMessage', text: 'Done' }] }], nextCursor: null } };
      if (req.method === 'thread/queue/list') return { result: { data: [] } };
      return { result: {} };
    },
  });
  t.after(async () => mockCdp.close());
  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'r'), codexHome, config: { cdpPort: mockCdp.port, autoReconnect: false } });
  t.after(async () => adapter.close());
  await adapter.ensureStarted();

  const snap1 = await adapter.getThreadSnapshot({ threadId: 'th-u1', limit: 10 });
  assert.equal(snap1.source, 'cdp');
  assert.deepEqual(snap1.tokenUsage, diskUsage);

  const liveUsage = {
    modelContextWindow: 475000,
    last: { totalTokens: 237500, inputTokens: 235000, cachedInputTokens: 200000, outputTokens: 2500, reasoningOutputTokens: 500 },
    total: { totalTokens: 4700000, inputTokens: 4680000, cachedInputTokens: 4300000, outputTokens: 20000, reasoningOutputTokens: 7000 },
  };
  mockCdp.pushNotification('thread/tokenUsage/updated', { threadId: 'th-u1', turnId: 'turn-u2', tokenUsage: liveUsage });
  await new Promise((r) => setTimeout(r, 30));
  const snap2 = await adapter.getThreadSnapshot({ threadId: 'th-u1', limit: 10 });
  assert.deepEqual(snap2.tokenUsage, liveUsage, 'live thread/tokenUsage/updated must take precedence over disk tail');
});
