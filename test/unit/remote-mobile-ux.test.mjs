import test from 'node:test';
import assert, { equal, deepEqual, match, ok as check } from 'node:assert/strict';
import { renderFilterChipsView, renderSidebarListView } from '../../remote/pwa/src/sidebar-view.mjs';
import { computeRemoteInboxBadgeCount, dismissRemoteInboxItem, renderDecisionInboxView, restoreRemoteInboxDismissals } from '../../remote/pwa/src/inbox-view.mjs';
import { createWorkspaceShellDom } from '../../remote/pwa/src/workspace-shell.mjs';
import { mountPwa, mountTimeline, query, queryAll } from '../helpers/dom.mjs';
import { renderSlashCommandBar } from '../../remote/pwa/src/mobile-enhancements.mjs';
import { renderComposerFooterBar } from '../../remote/pwa/src/composer-bar.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import * as sidebarMod from '../../remote/pwa/src/sidebar-view.mjs';
import * as tlMod from '../../remote/pwa/src/timeline-view.mjs';
import * as composerMod from '../../remote/pwa/src/composer-bar.mjs';

test('Sidebar view renders collapsible Pinned Conversations section and deduplicates regular list', async t => {
  mountPwa(t, '<div id="list"></div>'); const listEl = document.getElementById('list');
  const state = {
    selectedId: '11111111-1111-4111-8111-111111111111', filter: 'all', searchQuery: '', includeSubagents: false, selectedProjectId: '', sidebarGroupBy: 'recent',
    pinnedCollapsed: false, mobileTab: 'chats', studioOverview: { projects: [{ id: 'p-alpha', name: 'alpha-portal' }], worktreeByCid: {} },
    conversations: [
      {
        id: '22222222-2222-4222-8222-222222222222', title: 'Newest Normal', status: 'IDLE', stepCount: 8, lastModifiedTime: '2026-12-03T06:00:00Z', projectId: 'p-alpha',
        pinned: false, waitingSteps: []
      },
      {
        id: '11111111-1111-4111-8111-111111111111', title: '核心模块重构', status: 'RUNNING', stepCount: 1625, lastModifiedTime: '2026-12-03T05:00:00Z', projectId: 'p-alpha', pinned: true,
        pinnedOrder: 0, waitingSteps: []
      }
    ]
  };
  sidebarMod.renderSidebarListView({ state, refs: { sidebarList: listEl }, onSelectConversation: () => {} });
  const pinnedSec = query(listEl, '.rc-pinned-section'); check(pinnedSec); match(pinnedSec.textContent, /置顶对话/);
  match(pinnedSec.textContent, /核心模块重构/); match(pinnedSec.textContent, /alpha-portal/); const allRows = queryAll(listEl, '.rc-convo-item');
  equal(allRows.length, 2);
});

test('Timeline view merges tool calls, renders expandable live tasks panel, preserves open state & pagination', async t => {
  const refs = mountTimeline(t); const cid = '77441326-0fde-4a23-a9ce-53577acbbcff';
  const snap = {
    cascadeId: cid, source: 'cdp', status: 'RUNNING', hasMore: true, nextBeforeIdx: 1420, waitingSteps: [], streamingText: '',
    steps: [
      {
        idx: 1590, type: 'TOOL_CALL', status: 'RUNNING', createdAt: '2026-12-03T05:50:00Z', text: '',
        toolCalls: [{ id: 'tc-watch', name: 'run_command', args: JSON.stringify({ CommandLine: 'python watch.py --wait', IsDaemon: true, toolSummary: 'Watch daemon' }), output: 'watching...' }]
      },
      {
        idx: 1620, type: 'PLANNER_RESPONSE', status: 'DONE', text: '',
        toolCalls: [
          { id: 'tc-rev', name: 'run_command', args: JSON.stringify({ CommandLine: 'python review.py', toolSummary: 'Run R2 review' }) },
          { id: 'tc-foc', name: 'update_focus', args: JSON.stringify({ focus: '"Waiting for R2 review"' }) },
          { id: 'tc-stp', name: 'update_steps', args: JSON.stringify({ steps: [{ title: 'Collect results', status: 'done' }, { title: 'Run R2 review', status: 'in_progress' }] }) }
        ]
      },
      {
        idx: 1621, type: 'TOOL_CALL', status: 'RUNNING', createdAt: '2026-12-03T06:11:00Z', text: '',
        toolCalls: [{ id: 'tc-rev', name: 'run_command', args: '', output: 'running review...' }]
      },
      { idx: 1622, type: 'TOOL_CALL', status: 'DONE', text: '', toolCalls: [{ id: 'tc-foc', name: 'update_focus', args: JSON.stringify({ focus: 'Waiting for R2 review' }) }] }
    ]
  };
  const state = {
    selectedId: cid, identity: { role: 'observe' }, wsStatus: 'connected', hostAttached: true,
    conversations: [{
      id: cid, title: '核心模块重构', status: 'RUNNING', stepCount: 1625,
      runningSubagents: [{ id: 'sub-1111-4111-8111-111111111111', title: 'R2 Reviewer', status: 'RUNNING', stepCount: 12 }]
    }],
    snapshots: new Map([[cid, snap]]), streams: new Map(), studioOverview: { studioPrefs: { hideThinkingProse: true } }
  };
  let olderCalledWith = null;
  const render = () => tlMod.renderDetailTimeline({ state, refs, onSelectConversation: () => {}, onLoadOlder: (c, idx) => { olderCalledWith = { c, idx }; } }); render();
  const olderBtn = query(refs.timeline, '.rc-load-older-btn'); check(olderBtn); olderBtn.click();
  deepEqual(olderCalledWith, { c: cid, idx: 1420 }); const livePanel = query(refs.timeline, '.rc-live-tasks-panel'); check(livePanel);
  match(livePanel.textContent, /正在执行 3 个任务/); match(livePanel.textContent, /Waiting for R2 review/); match(livePanel.textContent, /Watch daemon/);
  match(livePanel.textContent, /Run R2 review/); match(livePanel.textContent, /R2 Reviewer/); match(livePanel.textContent, /执行进度清单/);
  const toolRows = queryAll(refs.timeline, '.rc-activity-group .rc-tool-row'); equal(toolRows.length, 4); livePanel.open = true;
  livePanel.dispatchEvent(new window.Event('toggle')); render(); const livePanelAfter = query(refs.timeline, '.rc-live-tasks-panel');
  equal(livePanelAfter.open, true);
});

test('Stop button timing: background-only tasks do not mark foreground turn active', async () => {
  const tapHelpers = await import('../../desktop/modules/remote-tap-helpers.mjs'); const uiHelpers = await import('../../remote/pwa/src/ui-helpers.mjs');
  const bgOnly = tapHelpers.normalizeSummaryItem('11111111-1111-4111-8111-111111111111', { summary: 'Bg daemon convo', status: 1, notFullyIdle: true, hasRunningSubagents: true, stepCount: 40 });
  equal(bgOnly.status, 'IDLE'); equal(bgOnly.turnActive, false); equal(bgOnly.backgroundRunning, true);
  equal(uiHelpers.isConversationTurnActive(bgOnly), false); equal(uiHelpers.hasBackgroundTasks(bgOnly), true);
  const activeTurn = tapHelpers.normalizeSummaryItem('22222222-2222-4222-8222-222222222222', { summary: 'Foreground processing convo', status: 2, notFullyIdle: true, stepCount: 41 });
  equal(activeTurn.status, 'RUNNING'); equal(activeTurn.turnActive, true); equal(uiHelpers.isConversationTurnActive(activeTurn), true);
  const legacyBgConvo = { id: '33333333-3333-4333-8333-333333333333', status: 'RUNNING', waitingSteps: [] };
  const legacyBgSnap = {
    status: 'RUNNING', streamingText: '', waitingSteps: [],
    steps: [
      { idx: 1, type: 'TOOL_CALL', status: 'RUNNING', toolCalls: [{ id: 't1', name: 'run_command' }] },
      { idx: 2, type: 'PLANNER_RESPONSE', status: 'DONE', text: '后台服务已启动。', toolCalls: [] }
    ]
  };
  equal(uiHelpers.isConversationTurnActive(legacyBgConvo, legacyBgSnap, null), false);
  equal(uiHelpers.isConversationTurnActive(legacyBgConvo, legacyBgSnap, { status: 'RUNNING', text: 'hi' }), true);
});

test('Review Gate banner is retired and always clears/hides container cleanly', async t => {
  mountPwa(t, '<div id="opus"><span>stale-proposal</span></div>', { url: 'https://remote.example.test/' });
  const sp = await import('../../remote/pwa/src/studio-panel.mjs');
  const host = document.getElementById('opus');
  sp.renderOpusGateBanner(host, {
    opusGate: { enabled: true, proposal: { id: 'prop-1', kind: 'risk', reason: 'Substantial workspace diff (5 files, 200 lines)' } },
    canWrite: true, online: true,
    studioPrefs: { opusGateMode: 'on', opusGateModel: 'opus' },
    quota: { claude: { fiveHourRemainingPct: 80, weeklyRemainingPct: 50 } },
    onReview: () => {}, onDismiss: () => {}
  });
  equal(host.classList.contains('rc-hidden'), true);
  equal(host.childNodes.length, 0);
});

test('Step Plan {} empty args falls back to planner args & timeline preserves scrollTop', async t => {
  mountPwa(t, '<h2 id="t"></h2><div id="sub"></div><div id="tl"></div>', { url: 'https://remote.example.test/' });
  const plan = composerMod.extractLatestStepPlan([
    {
      idx: 1, type: 'PLANNER_RESPONSE', status: 'DONE',
      toolCalls: [{ id: 'call-plan-1', name: 'update_steps', args: JSON.stringify({ steps: [{ title: 'Step A', status: 'in_progress' }, { title: 'Step B', status: 'pending' }] }) }]
    },
    { idx: 2, type: 'TOOL_CALL', status: 'DONE', toolCalls: [{ id: 'call-plan-1', name: 'update_steps', args: '{}' }] }
  ]);
  check(plan); equal(plan.total, 2); equal(plan.activeTitle, 'Step A');
  const tl = document.getElementById('tl'); Object.defineProperty(tl, 'scrollHeight', { value: 2000, configurable: true });
  Object.defineProperty(tl, 'clientHeight', { value: 600, configurable: true }); const cid = '44444444-4444-4444-8444-444444444444';
  const refs = { detailTitle: document.getElementById('t'), detailSub: document.getElementById('sub'), timeline: tl };
  const state = {
    selectedId: cid, identity: { role: 'observe' }, wsStatus: 'connected', hostAttached: true, conversations: [{ id: cid, title: 'Scroll Test', status: 'IDLE', stepCount: 2 }],
    snapshots: new Map([[cid, { cascadeId: cid, status: 'IDLE', steps: [{ idx: 0, type: 'USER_INPUT', status: 'DONE', text: 'hi' }] }]]), streams: new Map(), studioOverview: null
  };
  tlMod.renderDetailTimeline({ state, refs, onSelectConversation: () => {} }); equal(tl.scrollTop, 2000); tl.scrollTop = 450;
  tlMod.renderDetailTimeline({ state, refs, onSelectConversation: () => {} }); equal(tl.scrollTop, 450);
});

test('Docked Step Plan Bar extracts update_steps and expands/collapses cleanly', async t => {
  mountPwa(t, '<div id="plan" class="rc-step-plan-bar rc-hidden"></div>', { url: 'https://remote.example.test/' });
  const plan = composerMod.extractLatestStepPlan([{
    idx: 10, type: 'TOOL_CALL', status: 'DONE',
    toolCalls: [{
      id: 'c1', name: 'update_steps',
      args: JSON.stringify({ steps: [{ title: 'Inspect API', status: 'done' }, { title: 'Implement UI', status: 'in_progress' }, { title: 'Run tests', status: 'pending' }] })
    }]
  }]);
  check(plan); equal(plan.done, 1); equal(plan.inProgress, 1);
  equal(plan.total, 3); equal(plan.activeTitle, 'Implement UI'); const host = document.getElementById('plan');
  let expanded = false; const render = () => composerMod.renderStepPlanBar(host, { plan, expanded, onToggle: (next) => { expanded = next; render(); } });
  render(); equal(host.classList.contains('rc-hidden'), false); match(host.textContent, /步骤计划/);
  match(host.textContent, /Implement UI/); match(host.textContent, /1\/3/); equal(queryAll(host, '.rc-step-plan-item').length, 0);
  query(host, '.rc-step-plan-head').click(); equal(expanded, true); equal(queryAll(host, '.rc-step-plan-item').length, 3);
});

test('Conversation Action Bar & Sheet supports pin, rename, copy ID, and 2-step archive', async t => {
  mountPwa(t, '<div id="list"></div><div id="sheet" class="rc-hidden"></div>', { url: 'https://remote.example.test/' });
  const actionsMod = await import('../../remote/pwa/src/convo-actions.mjs'); const cid = 'aaaaaaaa-1111-4111-8111-111111111111';
  const state = {
    selectedId: cid, filter: 'all', searchQuery: '', includeSubagents: false, selectedProjectId: '', sidebarGroupBy: 'flat', pinnedCollapsed: false, collapsedProjects: new Set(),
    expandedProjectGroups: new Set(), mobileTab: 'chats', hostAttached: true, wsStatus: 'connected',
    conversations: [{ id: cid, title: '原对话标题', status: 'IDLE', stepCount: 5, pinned: false, waitingSteps: [] }], snapshots: new Map(), studioOverview: null
  };
  const mutated = []; let copiedId = '';
  const sheetCtrl = actionsMod.createConvoActionSheetController({
    state, getRefs: () => ({ convoActionModal: document.getElementById('sheet') }), canSteer: () => true,
    handleAnnotateConvo: async (id, patch) => { mutated.push({ id, patch }); return true; }, handleCopyConvoId: (c) => { copiedId = c.id; }, handleCopyConvoTranscript: () => {}
  });
  const listEl = document.getElementById('list');
  sidebarMod.renderSidebarListView({ state, refs: { sidebarList: listEl }, onSelectConversation: () => {}, onOpenConvoActions: (c) => sheetCtrl.open(c) });
  const actBtn = query(listEl, '.rc-convo-act-btn'); check(actBtn); actBtn.click();
  const sheetEl = document.getElementById('sheet'); equal(sheetEl.classList.contains('rc-hidden'), false); check(query(sheetEl, '[data-act="pin"]'));
  check(query(sheetEl, '[data-act="rename"]')); check(query(sheetEl, '[data-act="copy-id"]')); check(query(sheetEl, '[data-act="copy-transcript"]'));
  check(query(sheetEl, '[data-act="archive"]')); query(sheetEl, '[data-act="copy-id"]').click(); equal(copiedId, cid);
  sheetCtrl.open(cid); query(sheetEl, '[data-act="pin"]').click(); await delay(10);
  deepEqual(mutated[0], { id: cid, patch: { pinned: true } }); sheetCtrl.open(cid); query(sheetEl, '[data-act="archive"]').click();
  equal(mutated.length, 1); match(query(sheetEl, '[data-act="archive"]').textContent, /确认归档/); query(sheetEl, '[data-act="archive"]').click();
  await delay(10); deepEqual(mutated[1], { id: cid, patch: { archived: true } }); sheetCtrl.open(cid);
  query(sheetEl, '[data-act="rename"]').click(); const input = query(sheetEl, '.rc-rename-input'); check(input);
  input.value = '新对话标题'; input.dispatchEvent(new window.Event('input', { bubbles: true })); query(sheetEl, '.rc-rename-save').click();
  await delay(10); deepEqual(mutated[2], { id: cid, patch: { title: '新对话标题' } });
});

test('Step plan lifecycle: new plan replaces old, new user turn hides completed plan, dismiss button renders', async t => {
  const completedPlanSteps = [
    { idx: 1, type: 'USER_INPUT', text: '任务一' },
    {
      idx: 2, type: 'PLANNER_RESPONSE',
      toolCalls: [{ id: 'tc-1', name: 'update_steps', args: JSON.stringify({ steps: [{ title: '检查代码', status: 'done' }, { title: '运行测试', status: 'done' }] }) }]
    },
    { idx: 3, type: 'PLANNER_RESPONSE', text: '全部完成了' }
  ];
  const plan1 = composerMod.extractLatestStepPlan(completedPlanSteps); check(plan1); equal(plan1.allDone, true);
  const afterNewTurn = composerMod.extractLatestStepPlan([...completedPlanSteps, { idx: 4, type: 'USER_INPUT', text: '顺便问个问题' }]); equal(afterNewTurn, null);
  const plan2 = composerMod.extractLatestStepPlan([
    ...completedPlanSteps, { idx: 4, type: 'USER_INPUT', text: '开始任务二' },
    {
      idx: 5, type: 'PLANNER_RESPONSE',
      toolCalls: [{ id: 'tc-2', name: 'update_steps', args: JSON.stringify({ steps: [{ title: '设计方案', status: 'in_progress' }, { title: '实现功能', status: 'pending' }] }) }]
    }
  ]);
  check(plan2); equal(plan2.allDone, false); equal(plan2.items.length, 2);
  equal(plan2.items[0].title, '设计方案'); mountPwa(t, '<div id="bar"></div>'); let dismissedPlan = null;
  const barEl = document.getElementById('bar'); composerMod.renderStepPlanBar(barEl, { plan: plan1, expanded: false, onDismiss: (p) => { dismissedPlan = p; } });
  const dismissBtn = query(barEl, '.rc-step-plan-dismiss'); check(dismissBtn); dismissBtn.click();
  equal(dismissedPlan?.signature, plan1.signature);
});

test('KeepAlive state tracks running/unread counts with separate first targets; composer shows tok/s alongside quota', async t => {
  const mobEnh = await import('../../remote/pwa/src/mobile-enhancements.mjs'); const cidRun1 = '11111111-1111-4111-8111-111111111111';
  const cidRun2 = '22222222-2222-4222-8222-222222222222'; const cidDoneUnread = '33333333-3333-4333-8333-333333333333'; const cidIdleRead = '44444444-4444-4444-8444-444444444444';
  const alertMgr = mobEnh.createAlertManager({ getActiveViewedCid: () => cidIdleRead });
  alertMgr.observeConversations([
    { id: cidRun1, title: '跑1', status: 'RUNNING', turnActive: true, stepCount: 5, lastModifiedTime: '2026-12-03T08:00:00Z' },
    { id: cidRun2, title: '跑2', status: 'RUNNING', turnActive: true, stepCount: 3, lastModifiedTime: '2026-12-03T07:00:00Z' },
    { id: cidDoneUnread, title: '刚完成', status: 'RUNNING', turnActive: true, stepCount: 10, lastModifiedTime: '2026-12-03T09:00:00Z' },
    { id: cidIdleRead, title: '当前看', status: 'IDLE', turnActive: false, stepCount: 2, lastModifiedTime: '2026-12-03T06:00:00Z' }
  ]);
  const convos2 = [
    { id: cidRun1, title: '跑1', status: 'RUNNING', turnActive: true, stepCount: 6, lastModifiedTime: '2026-12-03T08:30:00Z' },
    { id: cidRun2, title: '跑2', status: 'RUNNING', turnActive: true, stepCount: 4, lastModifiedTime: '2026-12-03T07:30:00Z' },
    { id: cidDoneUnread, title: '刚完成', status: 'IDLE', turnActive: false, stepCount: 11, lastModifiedTime: '2026-12-03T09:05:00Z' },
    { id: cidIdleRead, title: '当前看', status: 'IDLE', turnActive: false, stepCount: 2, lastModifiedTime: '2026-12-03T06:00:00Z' }
  ];
  alertMgr.observeConversations(convos2); deepEqual(alertMgr.getUnreadIds(), [cidDoneUnread]);
  const ka = mobEnh.buildKeepAliveState({ wsStatus: 'connected', conversations: convos2 }, { unreadIds: alertMgr.getUnreadIds() }); equal(ka.runningCount, 2);
  equal(ka.unreadCount, 1); equal(ka.firstRunningId, cidRun1); equal(ka.firstUnreadId, cidDoneUnread);
  equal(ka.statusText, '进行中 2 · 未读 1'); alertMgr.markRead(cidDoneUnread);
  const ka2 = mobEnh.buildKeepAliveState({ wsStatus: 'connected', conversations: convos2 }, { unreadIds: alertMgr.getUnreadIds() }); equal(ka2.unreadCount, 0);
  equal(ka2.statusText, '进行中 2 · 未读 0'); const cidBgTask = '55555555-5555-4555-8555-555555555555'; const cidSub = '66666666-6666-4666-8666-666666666666';
  const strictMgr = mobEnh.createAlertManager({ getActiveViewedCid: () => cidIdleRead });
  strictMgr.observeConversations([
    { id: cidBgTask, title: '主任务', status: 'RUNNING', turnActive: true, backgroundRunning: false, stepCount: 3, lastModifiedTime: '2026-12-08T09:00:00Z' },
    { id: cidSub, title: '子代理', status: 'RUNNING', turnActive: true, parentConversationId: cidBgTask, stepCount: 1, lastModifiedTime: '2026-12-08T09:00:01Z' }
  ]);
  const rBg = strictMgr.observeConversations([
    { id: cidBgTask, title: '主任务', status: 'IDLE', turnActive: false, backgroundRunning: true, stepCount: 4, lastModifiedTime: '2026-12-08T09:00:10Z' },
    { id: cidSub, title: '子代理', status: 'RUNNING', turnActive: true, parentConversationId: cidBgTask, stepCount: 2, lastModifiedTime: '2026-12-08T09:00:10Z' }
  ]);
  equal(rBg.completed.length, 0); deepEqual(strictMgr.getUnreadIds(), []);
  const rDone = strictMgr.observeConversations([
    { id: cidBgTask, title: '主任务', status: 'IDLE', turnActive: false, backgroundRunning: false, stepCount: 5, lastModifiedTime: '2026-12-08T09:01:00Z' },
    { id: cidSub, title: '子代理', status: 'IDLE', turnActive: false, parentConversationId: cidBgTask, stepCount: 3, lastModifiedTime: '2026-12-08T09:01:00Z' }
  ]);
  equal(rDone.completed.length, 1); deepEqual(strictMgr.getUnreadIds(), [cidBgTask]);
  const convosResumed = [
    { id: cidBgTask, title: '主任务', status: 'RUNNING', turnActive: true, backgroundRunning: false, stepCount: 6, lastModifiedTime: '2026-12-08T09:02:00Z' },
    { id: cidIdleRead, title: '待审批', status: 'WAITING', turnActive: true, waitingSteps: [{ stepIndex: 1 }], stepCount: 2, lastModifiedTime: '2026-12-08T09:02:00Z' }
  ];
  strictMgr.observeConversations(convosResumed); deepEqual(strictMgr.getUnreadIds(), []);
  const kaStrict = mobEnh.buildKeepAliveState({ wsStatus: 'connected', conversations: convosResumed }, { unreadIds: [cidBgTask, cidIdleRead] }); equal(kaStrict.runningCount, 2);
  equal(kaStrict.unreadCount, 0); mountPwa(t, '<div id="footer"></div><div id="mp"></div><div id="cp"></div>');
  const refs = { composerFooter: document.getElementById('footer'), modelPopover: document.getElementById('mp'), contextPopover: document.getElementById('cp') };
  composerMod.renderComposerFooterBar(refs, {
    hasSelection: true, canWrite: true, online: true, metrics: { ctxPct: 42, ctxLimit: 512000, displayTps: 24.4, useStream: false, ttft: 8.2, turns: 5, calls: 12 },
    quota: { gemini: { fiveHourRemainingPct: 88, weeklyRemainingPct: 92 } }
  });
  const metricsPill = query(refs.composerFooter, '.rc-metrics-pill'); const quotaPill = query(refs.composerFooter, '.rc-quota-pill'); check(metricsPill);
  check(quotaPill); match(metricsPill.textContent, /24 tok\/s/); match(metricsPill.textContent, /Hold 8\.2s/);
  composerMod.renderComposerFooterBar(refs, {
    hasSelection: true, canWrite: true, online: true, metrics: { ctxPct: 42, ctxLimit: 512000, displayTps: 24.4, useStream: false, ttft: 8.2, turns: 5, calls: 12 },
    quota: { gemini: { fiveHourRemainingPct: 88, weeklyRemainingPct: 92 } }, footerVis: { context: false, speed: false, quota: false }
  });
  check(query(refs.composerFooter, '.rc-model-capsule')); equal(query(refs.composerFooter, '.rc-ctx-pill'), null); equal(query(refs.composerFooter, '.rc-metrics-pill'), null);
  equal(query(refs.composerFooter, '.rc-quota-pill'), null); const studioPanelMod = await import('../../remote/pwa/src/studio-panel.mjs');
  const menuEl = document.createElement('div'); const toggledKeys = [];
  studioPanelMod.renderMobileMoreMenu(menuEl, { open: true, composerFooterVis: { context: true, speed: false, quota: true }, onToggleComposerFooterItem: (k) => toggledKeys.push(k) });
  query(menuEl, '[data-more-section="appearance"]').click(); const cfDir = query(menuEl, '[data-more-section="composerFooter"]'); check(cfDir);
  match(cfDir.textContent, /上下文 · 额度/); cfDir.click(); const items = Array.from(queryAll(menuEl, '.rc-more-item'));
  equal(items.length, 3); items[0].click(); items[1].click();
  items[2].click(); deepEqual(toggledKeys, ['context', 'speed', 'quota']); query(menuEl, '.rc-more-back-btn').click();
  check(query(menuEl, '[data-more-section="composerFooter"]'));
});

test('renderSidebarListView preserves sidebarList.scrollTop when expanding/collapsing a project group', t => {
  mountPwa(t, '<div id="list" class="rc-scroll-list"></div>'); const listEl = document.getElementById('list'); const origReplace = listEl.replaceChildren.bind(listEl);
  listEl.replaceChildren = (...nodes) => { listEl.scrollTop = 0; return origReplace(...nodes); };
  const state = {
    mobileTab: 'chats', filter: 'all', searchQuery: '', sidebarGroupBy: 'project', selectedProjectId: '', collapsedProjects: new Set(['p-beta']), expandedProjectGroups: new Set(),
    projects: [{ id: 'p-alpha', name: 'alpha' }, { id: 'p-beta', name: 'beta' }],
    conversations: [
      { id: '11111111-1111-4111-8111-111111111111', title: 'Alpha Chat', status: 'IDLE', projectId: 'p-alpha', lastModifiedTime: '2026-12-07T06:00:00Z', waitingSteps: [] },
      { id: '22222222-2222-4222-8222-222222222222', title: 'Beta Chat', status: 'IDLE', projectId: 'p-beta', lastModifiedTime: '2026-12-07T05:00:00Z', waitingSteps: [] }
    ]
  };
  const render = () => renderSidebarListView({
    state, refs: { sidebarList: listEl }, onSelectConversation: () => {},
    onToggleCollapseProject: (key) => { if (state.collapsedProjects.has(key)) state.collapsedProjects.delete(key); else state.collapsedProjects.add(key); render(); }
  });
  render(); equal(queryAll(listEl, '.rc-convo-item').length, 1); listEl.scrollTop = 480;
  const heads = queryAll(listEl, '.rc-proj-group-head'); heads[1].click(); equal(queryAll(listEl, '.rc-convo-item').length, 2);
  equal(listEl.scrollTop, 480);
});

test('mobile project filter uses custom Liquid Glass picker sheet instead of native white <select>', t => {
  mountPwa(t, '<!doctype html><html data-glass="on" data-theme="dark"><body><div id="f"></div><div id="g"></div><div id="p"></div></body></html>', { url: 'http://localhost/' });
  const refs = { filterRow: document.getElementById('f'), groupRow: document.getElementById('g'), projFilterRow: document.getElementById('p'), navApprovalsBadge: document.createElement('span') };
  const state = {
    filter: 'all', sidebarGroupBy: 'auto', includeSubagents: false, selectedProjectId: '',
    conversations: [
      { id: '11111111-1111-4111-8111-111111111111', title: 'A', status: 'IDLE', projectId: 'p-1', waitingSteps: [] },
      { id: '22222222-2222-4222-8222-222222222222', title: 'B', status: 'IDLE', projectId: 'p-2', waitingSteps: [] }
    ],
    studioOverview: { projects: [{ id: 'p-1', name: 'gemini-test' }, { id: 'p-2', name: 'shenmo-port' }], worktreeByCid: {} }
  };
  let picked = null; renderFilterChipsView({ state, refs, onSelectProject: (val) => { picked = val; } });
  equal(query(refs.projFilterRow, 'select'), null); const trigger = query(refs.projFilterRow, 'button.rc-sidebar-proj-select'); check(trigger);
  match(trigger.textContent, /项目：全部项目/); trigger.click(); const overlay = query(document.body, '[data-proj-picker="true"].rc-more-menu');
  check(overlay); check(query(overlay, '.rc-more-sheet')); const opts = queryAll(overlay, '.rc-more-item[role="option"]');
  equal(opts.length, 3); equal(opts[0].getAttribute('aria-selected'), 'true'); opts[1].click();
  equal(picked, 'p-1'); equal(query(document.body, '[data-proj-picker="true"]'), null);
});

test('sidebar conversation dot shows spinning ring for active chat, calm hollow ring for background-only, green unread dot, and gray read dot', t => {
  mountPwa(t, '<div id="list" class="rc-scroll-list"></div>'); const listEl = document.getElementById('list');
  const state = {
    mobileTab: 'chats', filter: 'all', searchQuery: '', sidebarGroupBy: 'recent', selectedProjectId: '',
    conversations: [
      { id: '11111111-1111-4111-8111-111111111111', title: 'Running Chat', status: 'RUNNING', lastModifiedTime: '2026-12-07T06:05:00Z', waitingSteps: [] },
      { id: '22222222-2222-4222-8222-222222222222', title: 'Bg Task Read', status: 'IDLE', backgroundRunning: true, lastModifiedTime: '2026-12-07T06:04:00Z', waitingSteps: [] },
      { id: '55555555-5555-4555-8555-555555555555', title: 'Bg Task Unread', status: 'IDLE', backgroundRunning: true, lastModifiedTime: '2026-12-07T06:03:00Z', waitingSteps: [] },
      { id: '33333333-3333-4333-8333-333333333333', title: 'Unread Idle Chat', status: 'IDLE', lastModifiedTime: '2026-12-07T06:02:00Z', waitingSteps: [] },
      { id: '44444444-4444-4444-8444-444444444444', title: 'Read Idle Chat', status: 'IDLE', lastModifiedTime: '2026-12-07T06:01:00Z', waitingSteps: [] }
    ]
  };
  renderSidebarListView({
    state, refs: { sidebarList: listEl }, unreadIds: new Set(['33333333-3333-4333-8333-333333333333', '55555555-5555-4555-8555-555555555555']),
    onSelectConversation: () => {}
  });
  const dots = Array.from(queryAll(listEl, '.rc-convo-dot')); equal(dots.length, 5); equal(dots[0].getAttribute('data-tone'), 'info');
  equal(dots[0].getAttribute('data-running'), 'true'); equal(dots[0].getAttribute('data-bg'), 'false'); equal(dots[1].getAttribute('data-tone'), 'info');
  equal(dots[1].getAttribute('data-running'), 'false'); equal(dots[1].getAttribute('data-bg'), 'true'); equal(dots[2].getAttribute('data-tone'), 'info');
  equal(dots[2].getAttribute('data-running'), 'false'); equal(dots[2].getAttribute('data-bg'), 'true'); equal(dots[2].getAttribute('data-unread'), 'false');
  equal(dots[3].getAttribute('data-tone'), 'unread'); equal(dots[3].getAttribute('data-running'), 'false'); equal(dots[3].getAttribute('data-bg'), 'false');
  equal(dots[3].getAttribute('data-unread'), 'true'); equal(dots[4].getAttribute('data-tone'), 'neutral'); equal(dots[4].getAttribute('data-running'), 'false');
  equal(dots[4].getAttribute('data-bg'), 'false'); equal(dots[4].getAttribute('data-unread'), 'false');
});

test('project and pinned headers display running (N 进行) and unread badges without crowding with session count', t => {
  mountPwa(t, '<div id="filter"></div><div id="group"></div><div id="proj"></div><span id="badge"></span><div id="list" class="rc-scroll-list"></div>');
  const listEl = document.getElementById('list');
  const state = {
    mobileTab: 'chats', filter: 'all', searchQuery: '', sidebarGroupBy: 'project', selectedProjectId: '', collapsedProjects: new Set(['p-alpha', 'p-beta']),
    expandedProjectGroups: new Set(), studioOverview: { projects: [{ id: 'p-alpha', name: 'gemini-test' }, { id: 'p-beta', name: 'shenmo-port' }], worktreeByCid: {} },
    projects: [{ id: 'p-alpha', name: 'gemini-test' }, { id: 'p-beta', name: 'shenmo-port' }],
    conversations: [
      {
        id: '11111111-1111-4111-8111-111111111111', title: 'Pinned Unread', status: 'IDLE', pinned: true, projectId: 'p-alpha', lastModifiedTime: '2026-12-07T06:06:00Z',
        waitingSteps: []
      },
      {
        id: '11111111-1111-4111-8111-111111111112', title: 'Pinned Running', status: 'RUNNING', pinned: true, projectId: 'p-alpha', lastModifiedTime: '2026-12-07T06:05:30Z',
        waitingSteps: []
      },
      { id: '22222222-2222-4222-8222-222222222222', title: 'A1 Running', status: 'RUNNING', projectId: 'p-alpha', lastModifiedTime: '2026-12-07T06:05:00Z', waitingSteps: [] },
      { id: '22222222-2222-4222-8222-222222222223', title: 'A2 Running 2', status: 'RUNNING', projectId: 'p-alpha', lastModifiedTime: '2026-12-07T06:04:30Z', waitingSteps: [] },
      { id: '33333333-3333-4333-8333-333333333333', title: 'A3 Unread', status: 'IDLE', projectId: 'p-alpha', lastModifiedTime: '2026-12-07T06:04:00Z', waitingSteps: [] },
      {
        id: '33333333-3333-4333-8333-333333333334', title: 'A4 Waiting Approval', status: 'WAITING', projectId: 'p-alpha', lastModifiedTime: '2026-12-07T06:03:30Z',
        waitingSteps: [{ stepIndex: 5 }]
      },
      {
        id: '33333333-3333-4333-8333-333333333335', title: 'A5 Bg Only Read', status: 'IDLE', backgroundRunning: true, projectId: 'p-alpha', lastModifiedTime: '2026-12-07T06:03:00Z',
        waitingSteps: []
      },
      { id: '44444444-4444-4444-8444-444444444444', title: 'B1 Idle Read', status: 'IDLE', projectId: 'p-beta', lastModifiedTime: '2026-12-07T06:02:00Z', waitingSteps: [] }
    ]
  };
  const unreadSet = new Set(['11111111-1111-4111-8111-111111111111', '33333333-3333-4333-8333-333333333333']);
  renderSidebarListView({ state, refs: { sidebarList: listEl }, unreadIds: unreadSet, onSelectConversation: () => {} });
  const pinnedHead = query(listEl, '.rc-pinned-head'); equal(query(pinnedHead, '.rc-proj-group-count'), null); equal(query(pinnedHead, '.rc-proj-unread-badge'), null);
  const pinnedRows = Array.from(queryAll(listEl, '.rc-pinned-items .rc-convo-item')); equal(pinnedRows[0]?.querySelector('.rc-proj-unread-badge')?.textContent, '未读');
  equal(pinnedRows[1]?.querySelector('.rc-proj-unread-badge'), null); check(pinnedRows[0]?.querySelector('.rc-pinned-lead .rc-pinned-ico'));
  check(pinnedRows[0]?.querySelector('.rc-pinned-lead .rc-convo-dot')); equal(pinnedRows[0]?.querySelector('.rc-convo-top .rc-proj-unread-badge'), null);
  check(pinnedRows[0]?.querySelector('.rc-convo-meta .rc-pinned-badges .rc-proj-unread-badge')); state.pinnedCollapsed = true;
  renderSidebarListView({ state, refs: { sidebarList: listEl }, unreadIds: unreadSet, onSelectConversation: () => {} });
  equal(query(listEl, '.rc-pinned-head .rc-proj-running-badge')?.textContent, '1 进行'); equal(query(listEl, '.rc-pinned-head .rc-proj-unread-badge')?.textContent, '未读');
  equal(query(listEl, '.rc-pinned-head .rc-proj-group-count'), null); state.pinnedCollapsed = false; const groups = Array.from(queryAll(listEl, '.rc-proj-group'));
  equal(groups.length, 2); equal(groups[0].getAttribute('data-has-running'), 'true'); equal(groups[0].getAttribute('data-has-unread'), 'true');
  equal(groups[0].querySelector('.rc-proj-running-badge')?.textContent, '2 进行'); check(groups[0].querySelector('.rc-proj-running-badge .rc-proj-run-dot'));
  equal(groups[0].querySelector('.rc-proj-unread-badge')?.textContent, '1 未读'); equal(groups[0].querySelector('.rc-proj-group-main .rc-proj-group-count')?.textContent, '5 个会话');
  equal(groups[1].getAttribute('data-has-running'), 'false'); equal(groups[1].getAttribute('data-has-unread'), 'false');
  equal(groups[1].querySelector('.rc-proj-running-badge'), null); equal(groups[1].querySelector('.rc-proj-unread-badge'), null);
  equal(groups[1].querySelector('.rc-proj-group-main .rc-proj-group-count')?.textContent, '1 个会话'); state.sidebarGroupBy = 'recent';
  const filterRefs = {
    filterRow: document.getElementById('filter'), groupRow: document.getElementById('group'), projFilterRow: document.getElementById('proj'),
    navApprovalsBadge: document.getElementById('badge')
  };
  renderFilterChipsView({ state, refs: filterRefs, unreadIds: unreadSet, onSelectProject: () => {} });
  query(filterRefs.projFilterRow, 'button.rc-sidebar-proj-select').click();
  const pickerOpts = Array.from(queryAll(document.body, '[data-proj-picker="true"] .rc-more-item[role="option"]'));
  equal(pickerOpts[1].querySelector('.rc-proj-running-badge')?.textContent, '3 进行'); equal(pickerOpts[1].querySelector('.rc-proj-unread-badge')?.textContent, '2 未读');
  equal(pickerOpts[2].querySelector('.rc-proj-running-badge'), null); equal(pickerOpts[2].querySelector('.rc-proj-unread-badge'), null);
});

test('renderFilterChipsView preserves bottom-nav inbox badge from state.inboxData instead of clobbering it to 0', t => {
  mountPwa(t, '<div id="f"></div><div id="g"></div><div id="p"></div><span id="b" class="rc-nav-badge rc-hidden">0</span>'); const badge = document.getElementById('b');
  renderFilterChipsView({
    state: {
      filter: 'all', sidebarGroupBy: 'project', includeSubagents: false, selectedProjectId: '',
      conversations: [{ id: '11111111-1111-4111-8111-111111111111', title: 'Chat', status: 'IDLE', waitingSteps: [] }], inboxData: { ok: true, counts: { total: 1 } }
    },
    refs: { filterRow: document.getElementById('f'), groupRow: document.getElementById('g'), projFilterRow: document.getElementById('p'), navApprovalsBadge: badge },
  });
  equal(badge.textContent, '1'); equal(badge.classList.contains('rc-hidden'), false);
});

test('Remote inbox supports persistent dismiss & restore for non-blocking items, protects blocking items, updates badge, and resurfaces on new commits', t => {
  mountPwa(t, '<div id="host"></div>'); const host = document.getElementById('host');
  const landableItem = {
    schema: 1, id: 'landable:030df61a4257673e', kind: 'landable', priority: 50, cid: '', parentCid: '', title: 'port/T-0145 → port/main', project: 'shenmo-port',
    branch: 'port/T-0145', summary: '5 ahead · 15 files (+1507/-316) · no_tests',
    receiptSummary: { headShortSha: 'db42f49', ahead: 5, dirtyCount: 0, added: 1507, deleted: 316, verificationState: 'no_tests' }, updatedAt: 1795727721000,
    actions: [{ id: 'receipt', label: 'Receipt' }], meta: { projectId: 'proj-1' }
  };
  const blockingItem = {
    schema: 1, id: 'approval:chat-1:abcd', kind: 'approval', priority: 90, cid: '11111111-1111-4111-8111-111111111111', parentCid: '', title: 'Pending Command', summary: 'npm test',
    updatedAt: 1796638000000, actions: [{ id: 'jump', label: 'Open' }], meta: {}
  };
  const inboxData = { ok: true, counts: { total: 2, blocking: 1, landable: 1, swarm_alert: 0, review: 0 }, items: [blockingItem, landableItem] };
  equal(dismissRemoteInboxItem(blockingItem), false); equal(computeRemoteInboxBadgeCount(inboxData, 0), 2); let activeFilter = 'all';
  let renderAgain = null;
  renderAgain = (data = inboxData, nextFilter = activeFilter) => {
    activeFilter = nextFilter;
    renderDecisionInboxView({
      containerEl: host, inboxData: data, activeFilter, onSelectFilter: (f) => renderAgain(data, f),
      onDismissItem: (it) => { dismissRemoteInboxItem(it); renderAgain(data, activeFilter); },
      onRestoreDismissed: (it) => { restoreRemoteInboxDismissals(it?.id || ''); renderAgain(data, activeFilter); }
    });
  };
  renderAgain(); check(query(host, '.rc-inbox-inline[role=region]')); const cards = Array.from(queryAll(host, '.rc-inbox-card')); equal(cards.length, 2);
  equal(cards[0].querySelector('[data-rc-inbox-action="dismiss"]'), null); const dismissBtn = cards[1].querySelector('[data-rc-inbox-action="dismiss"]'); check(dismissBtn);
  dismissBtn.click(); equal(queryAll(host, '.rc-inbox-card').length, 1); equal(computeRemoteInboxBadgeCount(inboxData, 0), 1);
  equal(query(host, '.rc-inbox-dismissed-bar'), null); const hiddenTab = query(host, '[data-rc-inbox-filter="dismissed"]'); check(hiddenTab);
  match(hiddenTab.textContent, /已隐藏 \(1\)/); const landableOnly = { ok: true, counts: { total: 1, landable: 1 }, items: [landableItem] };
  equal(computeRemoteInboxBadgeCount(landableOnly, 0), 0); renderAgain(landableOnly, 'all'); equal(queryAll(host, '.rc-inbox-card').length, 0);
  equal(query(host, '.rc-inbox-dismissed-bar'), null); match(query(host, '[data-rc-inbox-filter="all"]').textContent, /全部 \(0\)/);
  match(query(host, '[data-rc-inbox-filter="dismissed"]').textContent, /已隐藏 \(1\)/); renderAgain(inboxData, 'all');
  const updatedLandable = { ...landableItem, receiptSummary: { ...landableItem.receiptSummary, headShortSha: '9999aaa', ahead: 6 }, updatedAt: 1796639999000 };
  equal(computeRemoteInboxBadgeCount({ ok: true, counts: { total: 1 }, items: [updatedLandable] }, 0), 1); query(host, '[data-rc-inbox-filter="dismissed"]').click();
  const hiddenCards = Array.from(queryAll(host, '.rc-inbox-card')); equal(hiddenCards.length, 1); equal(hiddenCards[0].getAttribute('data-inbox-dismissed'), 'true');
  equal(hiddenCards[0].querySelector('[data-rc-inbox-action="dismiss"]'), null); const restoreBtn = hiddenCards[0].querySelector('[data-rc-inbox-action="restore"]');
  check(restoreBtn); restoreBtn.click(); equal(queryAll(host, '.rc-inbox-card').length, 0);
  match(query(host, '[data-rc-inbox-filter="dismissed"]').textContent, /已隐藏 \(0\)/); match(query(host, '[data-rc-inbox-filter="all"]').textContent, /全部 \(2\)/);
  equal(computeRemoteInboxBadgeCount(inboxData, 0), 2); query(host, '[data-rc-inbox-filter="all"]').click(); equal(queryAll(host, '.rc-inbox-card').length, 2);
});

test('Unread filter tab works for both AGY and GPT/Codex with project headers, and filtered results support project & pinned expand/collapse', t => {
  mountPwa(t, '<div id="fr"></div><div id="gr"></div><div id="pf"></div><div id="list"></div>', { url: 'http://localhost/' });
  const refs = { filterRow: document.getElementById('fr'), groupRow: document.getElementById('gr'), projFilterRow: document.getElementById('pf'), sidebarList: document.getElementById('list') };
  const makeState = (engine = 'agy') => ({
    activeEngine: engine, filter: 'all', sidebarGroupBy: 'project', includeSubagents: false, searchQuery: '', selectedProjectId: '', selectedId: '', pinnedCollapsed: true,
    collapsedProjects: new Set(['p-a', 'p-b']), expandedProjectGroups: new Set(), mobileTab: 'chats',
    studioOverview: { projects: [{ id: 'p-a', name: 'AlphaProj' }, { id: 'p-b', name: 'BetaProj' }, { id: 'p-c', name: 'EmptyProj' }], worktreeByCid: {} },
    conversations: [
      { id: 'c-pin-u', title: 'Pinned Unread', pinned: true, status: 'IDLE', projectId: 'p-a', lastModifiedTime: '2026-12-08T07:05:00Z' },
      { id: 'c-a-u', title: 'Alpha Unread', status: 'IDLE', projectId: 'p-a', lastModifiedTime: '2026-12-08T07:04:00Z' },
      { id: 'c-a-r', title: 'Alpha Read', status: 'IDLE', projectId: 'p-a', lastModifiedTime: '2026-12-08T07:03:00Z' },
      { id: 'c-b-u', title: 'Beta Unread', status: 'IDLE', projectId: 'p-b', lastModifiedTime: '2026-12-08T07:02:30Z' },
      { id: 'c-b-w', title: 'Beta Waiting', status: 'WAITING', waitingSteps: [{ stepIndex: 1 }], projectId: 'p-b', lastModifiedTime: '2026-12-08T07:02:00Z' },
      { id: 'c-b-bg', title: 'Beta Bg Task', status: 'IDLE', backgroundRunning: true, projectId: 'p-b', lastModifiedTime: '2026-12-08T07:01:30Z' },
      { id: 'c-c-run', title: 'EmptyProj Running', status: 'RUNNING', projectId: 'p-c', lastModifiedTime: '2026-12-08T07:01:00Z' }
    ]
  });
  const unreadSet = new Set(['c-pin-u', 'c-a-u', 'c-b-u', 'c-b-bg', 'c-b-w', 'c-c-run']);
  for (const engine of ['agy', 'codex']) {
    const st = makeState(engine);
    const renderAll = () => {
      renderFilterChipsView({ state: st, refs, unreadIds: unreadSet, onSelectFilter: (id) => { st.filter = id; renderAll(); } });
      renderSidebarListView({
        state: st, refs, unreadIds: unreadSet,
        onToggleCollapseProject: (k) => { st.collapsedProjects.has(k) ? st.collapsedProjects.delete(k) : st.collapsedProjects.add(k); renderAll(); },
        onToggleCollapsePinned: () => { st.pinnedCollapsed = !st.pinnedCollapsed; renderAll(); }
      });
    };
    renderAll(); const unreadChip = query(refs.filterRow, '.rc-chip[data-filter="unread"]'); check(unreadChip, `${engine}: 未读 tab chip must render`);
    const unreadCount = engine === 'codex' ? 4 : 3; equal(unreadChip.textContent, `未读 (${unreadCount})`); unreadChip.click();
    equal(st.filter, 'unread'); equal(query(refs.filterRow, '.rc-chip[data-filter="unread"]')?.getAttribute('aria-pressed'), 'true');
    const grpNames = Array.from(queryAll(refs.sidebarList, '.rc-proj-group-name')).map((n) => n.textContent);
    deepEqual(grpNames, ['AlphaProj', 'BetaProj'], `${engine}: matching projects must appear in 未读 filter`);
    const unreadRows = Array.from(queryAll(refs.sidebarList, '.rc-convo-item'), (row) => row.textContent); equal(unreadRows.length, unreadCount);
    equal(unreadRows.some((text) => text.includes('Beta Bg Task')), engine === 'codex'); assert.doesNotMatch(unreadRows.join(' '), /Beta Waiting|EmptyProj Running|Alpha Read/);
    queryAll(refs.sidebarList, '.rc-proj-group-head')[0].click(); equal(queryAll(refs.sidebarList, '.rc-proj-group')[0].getAttribute('data-collapsed'), 'true');
    equal(queryAll(refs.sidebarList, '.rc-convo-item').length, unreadCount - 1, `${engine}: collapsing AlphaProj hides its unread item`);
    queryAll(refs.sidebarList, '.rc-proj-group-head')[0].click(); equal(queryAll(refs.sidebarList, '.rc-proj-group')[0].getAttribute('data-collapsed'), 'false');
    equal(queryAll(refs.sidebarList, '.rc-convo-item').length, unreadCount, `${engine}: expanding AlphaProj restores its unread item`);
    query(refs.sidebarList, '.rc-pinned-head').click(); equal(query(refs.sidebarList, '.rc-pinned-section').getAttribute('data-collapsed'), 'true');
    query(refs.sidebarList, '.rc-pinned-head').click(); equal(query(refs.sidebarList, '.rc-pinned-section').getAttribute('data-collapsed'), 'false'); st.filter = 'all';
    st.searchQuery = 'Alpha'; renderAll(); equal(query(refs.sidebarList, '.rc-proj-group').getAttribute('data-collapsed'), 'false');
    query(refs.sidebarList, '.rc-proj-group-head').click();
    equal(query(refs.sidebarList, '.rc-proj-group').getAttribute('data-collapsed'), 'true', `${engine}: search filter project must collapse on click`);
    query(refs.sidebarList, '.rc-proj-group-head').click();
    equal(query(refs.sidebarList, '.rc-proj-group').getAttribute('data-collapsed'), 'false', `${engine}: search filter project must re-expand on click`); st.searchQuery = '';
    st.selectedProjectId = 'p-a'; renderAll(); query(refs.sidebarList, '.rc-proj-group-head').click();
    equal(query(refs.sidebarList, '.rc-proj-group').getAttribute('data-collapsed'), 'true', `${engine}: project filter must collapse on click`); st.selectedProjectId = '';
    renderAll(); equal(st.collapsedProjects.has('p-a'), true); equal(queryAll(refs.sidebarList, '.rc-proj-group')[0].getAttribute('data-collapsed'), 'true');
  }
});

test('new-chat modal displays active project path for AGY/Codex, updates live on switch', async t => {
  const { renderNewChatModal, createNewChatController } = await import('../../remote/pwa/src/mobile-enhancements.mjs'); mountPwa(t, '<div id="host"></div>');
  const host = document.getElementById('host'); let selectedPid = 'p-agy';
  const projects = [
    { id: 'p-agy', name: 'agy-studio', rootPath: 'C:\\soft\\projects\\agy-studio', shortPath: 'C:\\soft\\projects\\agy-studio' },
    { id: 'p-short', name: 'notes', shortPath: '~\\Documents\\notes' }, { id: 'p-empty', name: 'virtual-sidecar' }
  ];
  renderNewChatModal(host, { open: true, projects, selectedProjectId: selectedPid, online: true, onProjectChange: (pid) => { selectedPid = pid; } });
  const pathRow = query(host, '[data-role="new-chat-project-path"]'); const pathText = query(host, '.rc-modal-proj-path-text'); const selectEl = query(host, 'select.rc-select');
  check(pathRow && pathText && selectEl); equal(pathRow.classList.contains('rc-hidden'), false); equal(pathRow.getAttribute('data-empty'), 'false');
  equal(pathText.textContent, 'C:\\soft\\projects\\agy-studio'); equal(pathRow.getAttribute('title'), 'C:\\soft\\projects\\agy-studio'); selectEl.value = 'p-short';
  selectEl.dispatchEvent(new window.Event('change', { bubbles: true })); equal(selectedPid, 'p-short'); equal(pathRow.classList.contains('rc-hidden'), false);
  equal(pathText.textContent, '~\\Documents\\notes'); selectEl.value = 'p-empty'; selectEl.dispatchEvent(new window.Event('change', { bubbles: true }));
  equal(pathRow.classList.contains('rc-hidden'), false); equal(pathRow.getAttribute('data-empty'), 'true'); equal(pathText.textContent, '未绑定本地目录');
  selectEl.value = ''; selectEl.dispatchEvent(new window.Event('change', { bubbles: true })); equal(pathRow.classList.contains('rc-hidden'), true);
  const agyHost = document.createElement('div'); document.body.appendChild(agyHost);
  const agyCtrl = createNewChatController({
    state: {
      hostAttached: true, wsStatus: 'connected', newChatOpen: true, newChatProjectId: 'p-tap-only', newChatPrompt: '', newChatBusy: false, newChatError: '',
      newChatTurboConfirmed: false, globalPreset: 1,
      tapProjects: [{ id: 'p-tap-only', name: 'sample-app', rootPath: 'C:\\soft\\projects\\sample-app', shortPath: 'C:\\soft\\projects\\sample-app' }],
      studioOverview: { projects: [{ id: 'p-agy', name: 'agy-studio', rootPath: 'C:\\soft\\projects\\agy-studio', shortPath: 'C:\\soft\\projects\\agy-studio' }] }
    },
    getRefs: () => ({ newChatModal: agyHost }), getWsClient: () => null, canSteer: () => true, isTurboPreset: () => false, createIdempotencyKey: () => 'k1', uuidRe: /^.+$/,
    setActionNotice: () => {}, selectConversation: () => {}, refreshAllData: () => {}
  });
  agyCtrl.render(); equal(query(agyHost, '.rc-modal-proj-path-text')?.textContent, 'C:\\soft\\projects\\sample-app');
});

test('Full-history latestStepPlan fallback survives tail slicing & byte budget; composer exposes separate image & file pickers', async t => {
  const diskMod = await import('../../core/daemon/remote/disk-fallback.mjs');
  const tailOnlySteps = [{ idx: 180, type: 'PLANNER_RESPONSE', text: '正在继续执行第 3 步…' }, { idx: 181, type: 'PLANNER_RESPONSE', text: '跑编译中…' }];
  const fallbackActive = { stepIdx: 12, items: [{ title: '初始化环境', status: 'done' }, { title: '编译大模块', status: 'in_progress' }, { title: '验收测试', status: 'pending' }], hasLaterUserTurn: false };
  const resolved = composerMod.extractLatestStepPlan(tailOnlySteps, fallbackActive); check(resolved); equal(resolved.done, 1);
  equal(resolved.total, 3); equal(resolved.activeTitle, '编译大模块');
  const supersededDone = composerMod.extractLatestStepPlan([{ idx: 180, type: 'USER_INPUT', text: '开启新话题' }], { stepIdx: 12, items: [{ title: '旧任务', status: 'done' }], hasLaterUserTurn: false });
  equal(supersededDone, null);
  const bigSteps = [
    {
      idx: 1, type: 'PLANNER_RESPONSE', text: 'x'.repeat(2000),
      toolCalls: [{ id: 'tc-p', name: 'update_steps', args: JSON.stringify({ steps: [{ title: '远古计划', status: 'in_progress' }] }) }]
    },
    { idx: 2, type: 'PLANNER_RESPONSE', text: 'y'.repeat(4000) }
  ];
  const budgeted = diskMod.applySnapshotByteBudget({ cascadeId: 'c1', steps: bigSteps }, 5000); check(budgeted.latestStepPlan); equal(budgeted.latestStepPlan.items[0].title, '远古计划');
  equal(diskMod.MAX_STEP_PLAN_LOOKBACK_STEPS, 400); mountPwa(t, '<div id="pop" class="rc-hidden"></div><div id="footer"></div>'); let pickedCam = 0;
  let pickedImg = 0; let pickedFile = 0; const footerEl = document.getElementById('footer');
  const popEl = document.getElementById('pop');
  composerMod.renderComposerFooterBar(
    { composerFooter: footerEl, attachPopover: popEl },
    { canWrite: true, online: true, hasSelection: true, onPickCamera: () => { pickedCam += 1; }, onPickImages: () => { pickedImg += 1; }, onPickFiles: () => { pickedFile += 1; } }
  );
  const plusBtns = queryAll(footerEl, '.rc-attach-btn'); equal(plusBtns.length, 1); plusBtns[0].click();
  const items = Array.from(queryAll(popEl, '.rc-attach-menu-item')); deepEqual(items.map((x) => x.textContent.trim()), ['相机', '图片', '文件']); items[0].click();
  equal(pickedCam, 1); plusBtns[0].click(); query(popEl, '[data-attach-kind="image"]').click();
  equal(pickedImg, 1); plusBtns[0].click(); query(popEl, '[data-attach-kind="file"]').click();
  equal(pickedFile, 1);
});

test('detail header removes redundant 操作 buttons and wires top-right 3-dot button to conversation actions (AGY & Codex)', async t => {
  const { createWorkspaceShellDom } = await import('../../remote/pwa/src/workspace-shell.mjs'); mountPwa(t, ''); const rootEl = document.createElement('div');
  for (const activeEngine of ['agy', 'codex']) {
    let settingsClicks = 0; let convoActionClicks = 0;
    const shell = createWorkspaceShellDom({
      rootEl, state: { searchQuery: '', turboWriteConfirmed: false, activeEngine },
      handlers: { onToggleMoreMenu: () => { settingsClicks += 1; }, onOpenSelectedConvoActions: () => { convoActionClicks += 1; } }
    });
    equal(shell.detailEngineBadge.getAttribute('data-engine'), activeEngine); const detailHead = query(rootEl, '.rc-detail-head'); check(detailHead);
    const allDetailBtns = Array.from(queryAll(detailHead, 'button')); equal(allDetailBtns.some((b) => b.textContent.trim() === '操作'), false);
    const detailMore = query(detailHead, '.rc-detail-more-btn.rc-detail-convo-act-btn'); check(detailMore); equal(detailMore.getAttribute('aria-label'), '会话操作');
    detailMore.click(); equal(convoActionClicks, 1); equal(settingsClicks, 0);
    const topRefresh = query(shell.topbar, 'button[aria-label="刷新"]'); const topMore = query(shell.topbar, 'button[aria-label="更多选项"]');
    check(topRefresh?.classList.contains('rc-topbar-act-btn')); check(topMore?.classList.contains('rc-topbar-act-btn')); equal(queryAll(shell.topbar, '.rc-topbar-act-btn').length, 2);
    topMore?.click(); equal(settingsClicks, 1);
  }
});

test('composer preserves mentions and IME input, sends with Ctrl/Cmd, and distinguishes mixed clipboard data', t => {
  const { window } = mountPwa(t); const drafts = [], files = []; let sends = 0;
  const refs = createWorkspaceShellDom({
    rootEl: document.getElementById('root'), state: { draftText: '' },
    handlers: { onSendDraft: () => sends++, onDraftInput: value => drafts.push(value), onAttachImageFiles: items => files.push(...items) }
  });
  const input = refs.draftInput; input.value = '@team 你好'; input.dispatchEvent(new window.Event('compositionend'));
  deepEqual(drafts, [input.value]);
  for (const key of ['', 'ctrlKey', 'metaKey']) { const event = new window.KeyboardEvent('keydown', { key: 'Enter', [key]: true, cancelable: true }); input.dispatchEvent(event); equal(event.defaultPrevented, Boolean(key)); }
  equal(sends, 2); const paste = clipboardData => input.dispatchEvent(Object.assign(new window.Event('paste', {cancelable:true}), {clipboardData}));
  equal(paste({ files: ['one'] }), false); equal(paste({ getData: () => 'text', files: ['ignored'] }), true);
  equal(paste({ getData: () => 'text', items: [{kind:'file', getAsFile: () => 'two'}] }), true); deepEqual(files, ['one','two']);
  const options = { online:true, writable:true, onPick: command => drafts.push(command) }; renderSlashCommandBar(refs.slashBar, { ...options, draftText: '/co' });
  query(refs.slashBar, '.rc-slash-chip').click(); equal(drafts.at(-1), '/compact');
  for(const draftText of ['@team', '/co ', '/co\n']) { renderSlashCommandBar(refs.slashBar, { ...options, draftText }); equal(refs.slashBar.classList.contains('rc-hidden'), true); }
  const footer = { online: true, hasSelection:true, canWrite:true, onPickFiles: () => files.push('picker') }; renderComposerFooterBar(refs, footer);
  const trigger = query(refs.composerFooter, '.rc-attach-btn'); trigger.click(); equal(trigger.getAttribute('aria-expanded'), 'true');
  query(refs.attachPopover, '[data-attach-kind="file"]').click(); equal(files.at(-1), 'picker'); equal(trigger.getAttribute('aria-expanded'), 'false');
  trigger.click(); renderComposerFooterBar(refs, {...footer, canWrite: false}); equal(refs.attachPopover.classList.contains('rc-hidden'), true);
});

test('viewer handles ambiguous repositories, stale state, project selection and diff wrap', async t => {
  mountPwa(t); const doc = document; const viewerMod = await import('../../remote/pwa/src/viewer-drawer.mjs');
  const scopeBaseState = {
    selectedId: 'cid-cleaned', selectedProjectId: '', viewer: viewerMod.createInitialViewerState(),
    studioOverview: {
      projects: [{ id: 'proj-unique', name: 'UniqueRepo' }, { id: 'proj-dup-1', name: 'SharedName' }, { id: 'proj-dup-2', name: 'SharedName' }],
      worktreeByCid: { 'cid-cleaned': { branch: '', repoName: 'UniqueRepo', projectId: 'proj-unique' }, 'cid-ambig': { branch: '', repoName: 'SharedName', projectId: '' } }
    }
  };
  const cleanedScope = viewerMod.resolveGitScopeFromState(scopeBaseState, { cascadeId: 'cid-cleaned' }); equal(cleanedScope.projectId, 'proj-unique');
  equal(cleanedScope.cascadeId, ''); const ambigScope = viewerMod.resolveGitScopeFromState({ ...scopeBaseState, selectedId: 'cid-ambig' }, { cascadeId: 'cid-ambig' });
  equal(ambigScope.projectId, '');
  const explicitSwitchScope = viewerMod.resolveGitScopeFromState({ ...scopeBaseState, viewer: { ...scopeBaseState.viewer, open: true, cascadeId: 'cid-cleaned' } }, { projectId: 'proj-dup-2', cascadeId: '' });
  equal(explicitSwitchScope.projectId, 'proj-dup-2'); equal(explicitSwitchScope.cascadeId, '');
  const commitDrillScope = viewerMod.resolveGitScopeFromState({ ...scopeBaseState, viewer: { ...scopeBaseState.viewer, open: true, projectId: 'proj-dup-2', cascadeId: '' } });
  equal(commitDrillScope.projectId, 'proj-dup-2'); equal(commitDrillScope.cascadeId, ''); const drawerHost = doc.createElement('div');
  viewerMod.renderViewerDrawer(drawerHost, {
    viewer: {
      ...viewerMod.createInitialViewerState(), open: true, tab: 'git', gitError: '该项目目录未在桌面端授权列表中',
      gitStatus: { branch: 'stale-branch', dirtyCount: 1, dirtyFiles: [{ path: 'stale.txt', status: 'M' }] }
    },
    projects: [{ id: 'proj-unique', name: 'UniqueRepo', shortPath: '~/UniqueRepo' }]
  });
  check(query(drawerHost, '.rc-error-banner')); equal(drawerHost.textContent.includes('stale.txt'), false); const switcherHost = doc.createElement('div');
  let diffWrapToggles = 0;
  viewerMod.renderViewerDrawer(switcherHost, {
    viewer: {
      ...viewerMod.createInitialViewerState(), open: true, tab: 'git', projectId: 'proj-unique', diffTarget: { filePath: 'a.mjs', commitHash: '' }, diffWrap: true,
      diffResult: { diff: '@@ -10,2 +10,3 @@\n-const a = 1;\n+const a = 2;\n+const b = 3;' },
      gitStatus: { branch: 'main', dirtyCount: 0, dirtyFiles: [], recentCommits: [], repoName: 'UniqueRepo', shortPath: '~/UniqueRepo' }
    },
    projects: [{ id: 'proj-unique', name: 'UniqueRepo', shortPath: '~/UniqueRepo' }, { id: 'proj-dup-1', name: 'SharedName', shortPath: '~/SharedName' }],
    onSelectProjectGit: () => {}, onToggleDiffWrap: () => { diffWrapToggles += 1; }
  });
  equal(queryAll(switcherHost, 'select.rc-viewer-proj-select option').length, 2); equal(query(switcherHost, '.rc-viewer-repo-head > strong'), null);
  check(queryAll(switcherHost, '.rc-diff-ln').length >= 4); equal(query(switcherHost, '.rc-diff-code')?.getAttribute('data-wrap'), 'true');
  query(switcherHost, '.rc-diff-wrap-btn')?.click(); equal(diffWrapToggles, 1);
});

test('composer footer attachment safety, model and context popovers, quota and read-only controls', async t => {
  mountPwa(t); const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const composerBarMod = await import('../../remote/pwa/src/composer-bar.mjs'); const doc = document; const stripEl = doc.createElement('div');
  composerBarMod.renderMediaPreviewStrip(stripEl, [{ id: '1', name: 'ok.png', sizeBytes: 4096, previewUrl: `data:image/png;base64,${pngB64}` }, { id: '2', name: 'evil.png', sizeBytes: 100, previewUrl: 'javascript:alert(1)' }]);
  equal(queryAll(stripEl, '.rc-media-chip').length, 1);
  const refs = { modelPopover: doc.createElement('div'), contextPopover: doc.createElement('div'), composerFooter: doc.createElement('div') }; let selectedPayload = null;
  let ctxToggleCount = 0; let compactTriggered = 0;
  composerBarMod.renderComposerFooterBar(refs, {
    catalog: {
      selected: { baseName: 'Gemini 4 Carbon', effort: 'High', displayEffort: 'High', value: 101 },
      families: [{
        baseName: 'Gemini 4 Carbon', group: 'primary', isOrchestrator: false,
        variants: [
          { effort: 'High', displayEffort: 'High', label: 'Gemini 4 Carbon (High)', value: 101 },
          { effort: 'Medium', displayEffort: 'Medium', label: 'Gemini 4 Carbon (Medium)', value: 102 }
        ]
      }]
    },
    modelPopoverOpen: true, contextPopoverOpen: false,
    metrics: { ctxPct: 78, ctxRatioStr: '200k / 256k', ctxLimit: 256000, displayTps: 88.2, useStream: true, ttft: 1.2, lastCacheRate: 90, sessionCacheRate: 88, turns: 2, calls: 4 },
    isStreaming: false, canWrite: true, online: true, hasSelection: true, mediaCount: 1, onSelectModelOption: (p) => { selectedPayload = p; },
    onToggleContextPopover: () => { ctxToggleCount += 1; }, onCompact: () => { compactTriggered += 1; }
  });
  equal(refs.composerFooter.textContent.includes('null'), false); equal(refs.modelPopover.textContent.includes('null'), false);
  equal(refs.composerFooter.textContent.includes('/compact'), false); match(refs.composerFooter.textContent, /\+\s*1\/6/); match(refs.composerFooter.textContent, /Gemini 4 Carbon/);
  match(refs.composerFooter.textContent, /78%/); match(refs.composerFooter.textContent, /88 tok\/s · TTFT 1\.2s/);
  equal(query(refs.composerFooter, '.rc-ctx-ring')?.getAttribute('data-tone'), 'warn'); equal(refs.contextPopover.classList.contains('rc-hidden'), true);
  const ctxPillBtn = query(refs.composerFooter, 'button.rc-ctx-pill'); check(ctxPillBtn); ctxPillBtn.click();
  equal(ctxToggleCount, 1);
  composerBarMod.renderComposerFooterBar(refs, {
    catalog: null, modelPopoverOpen: false, contextPopoverOpen: true,
    metrics: { ctxPct: 78, ctxRatioStr: '200k / 256k', ctxLimit: 256000, lastCacheRate: 90, sessionCacheRate: 88, turns: 2, calls: 4 }, canWrite: true, online: true,
    hasSelection: true, onCompact: () => { compactTriggered += 1; }
  });
  equal(refs.contextPopover.classList.contains('rc-hidden'), false); match(refs.contextPopover.textContent, /200k \/ 256k/); match(refs.contextPopover.textContent, /90\.0%/);
  const compactBtn = query(refs.contextPopover, '.rc-ctx-compact-btn'); check(compactBtn); compactBtn.click();
  equal(compactTriggered, 1);
  composerBarMod.renderComposerFooterBar(refs, {
    catalog: null, contextPopoverOpen: true, metrics: { ctxPct: 42, ctxRatioStr: '108k / 256k', ctxLimit: 256000, lastCacheRate: 85, sessionCacheRate: 80, turns: 1, calls: 2 },
    canWrite: false, online: true, hasSelection: true
  });
  equal(refs.contextPopover.classList.contains('rc-hidden'), false); equal(query(refs.contextPopover, '.rc-ctx-compact-btn'), null);
  composerBarMod.renderComposerFooterBar(refs, {
    catalog: {
      selected: { baseName: 'Gemini 4 Carbon', effort: 'High', displayEffort: 'High', value: 101 },
      families: [{
        baseName: 'Gemini 4 Carbon', group: 'primary', isOrchestrator: false,
        variants: [
          { effort: 'High', displayEffort: 'High', label: 'Gemini 4 Carbon (High)', value: 101 },
          { effort: 'Medium', displayEffort: 'Medium', label: 'Gemini 4 Carbon (Medium)', value: 102 }
        ]
      }]
    },
    modelPopoverOpen: true, contextPopoverOpen: false, canWrite: true, online: true, hasSelection: true, onSelectModelOption: (p) => { selectedPayload = p; }
  });
  const medBtn = Array.from(queryAll(refs.modelPopover, '.rc-effort-btn')).find((b) => b.textContent === 'Medium'); check(medBtn); medBtn.click();
  equal(selectedPayload?.model, 102);
  composerBarMod.renderComposerFooterBar(refs, {
    catalog: { selected: { baseName: 'Gemini 4 Carbon', effort: 'High', displayEffort: 'High', value: 101 }, families: [] }, modelPopoverOpen: false,
    quota: { gemini: { fiveHourRemainingPct: 92, weeklyRemainingPct: 84 }, claude: { fiveHourRemainingPct: 68, weeklyRemainingPct: 55 } }, canWrite: true, online: true,
    hasSelection: true
  });
  match(refs.composerFooter.textContent, /G 5h 92%/); match(refs.composerFooter.textContent, /周 84%/); assert.doesNotMatch(refs.composerFooter.textContent, /生成中/);
  const cardHost = doc.createElement('div'); cardHost.appendChild(refs.modelPopover); cardHost.appendChild(refs.composerFooter);
  doc.body.appendChild(cardHost); let popOpen = false;
  const renderPopTest = () => {
    composerBarMod.renderComposerFooterBar(refs, {
      catalog: {
        selected: { baseName: 'Gemini 4 Carbon', effort: 'High', displayEffort: 'High', value: 101 },
        families: [{ baseName: 'Gemini 4 Carbon', group: 'primary', isOrchestrator: false, variants: [{ effort: 'High', displayEffort: 'High', label: 'Gemini 4 Carbon (High)', value: 101 }] }]
      },
      modelPopoverOpen: popOpen, canWrite: false, online: true, hasSelection: true, onToggleModelPopover: () => { popOpen = !popOpen; renderPopTest(); }
    });
  };
  const onOutsideClick = (ev) => {
    if (!popOpen) return; const p = typeof ev.composedPath === 'function' ? ev.composedPath() : []; if (p.includes(cardHost) || cardHost.contains(ev.target)) return;
    popOpen = false; renderPopTest();
  };
  doc.addEventListener('click', onOutsideClick);
  try {
    renderPopTest(); const capsuleBtn = query(refs.composerFooter, '.rc-model-capsule'); check(capsuleBtn);
    equal(capsuleBtn.disabled, false); capsuleBtn.click(); equal(popOpen, true);
    equal(refs.modelPopover.classList.contains('rc-hidden'), false); doc.body.click(); equal(popOpen, false);
  } finally { doc.removeEventListener('click', onOutsideClick); cardHost.remove(); }
});

test('跨机 filter and badges show remote waiting and running cards without controls', t => {
  mountPwa(t);
  const containerEl = document.getElementById('root'), uuid = '11111111-1111-4111-8111-111111111111';
  const remoteItems = [
    { cid: 'rc~desk~' + uuid, hostId: 'desk', kind: 'question', offlineCache: true, project: 'Demo',
      meta: { isSubagent: true, subagentLabel: 'Tester', parentTitle: 'Build' }, remoteProjectPath: '~/Repo',
      summary: '<button>unsafe</button>', actions: [{ id: 'jump' }] },
    { cid: 'rc~laptop~' + uuid, hostId: 'laptop', kind: 'running' },
  ];
  const items = [{ id: 'local', cid: uuid, kind: 'approval' }], inboxData = { ok: true, items, remoteItems };
  const render = activeFilter => renderDecisionInboxView({ containerEl, inboxData, activeFilter });
  equal(computeRemoteInboxBadgeCount({ ok: true, items }), 1);
  equal(computeRemoteInboxBadgeCount(inboxData), 2);
  render('all');
  equal(queryAll(containerEl, '.rc-inbox-card').length, 3);
  render('pending');
  equal(queryAll(containerEl, '.rc-inbox-card').length, 2);
  render('remote');
  equal(queryAll(containerEl, '.rc-inbox-card').length, 2);
  for (const label of ['跨机', '只读', 'desk', '离线缓存', '子代理 Tester', '父会话：Build', 'Demo', '~/Repo', '待回复', '运行中', 'Remote Control']) {
    check(containerEl.textContent.includes(label), label);
  }
  equal(queryAll(containerEl, '.rc-inbox-card button, .rc-inbox-card a').length, 0);
});

test('Cached waiting steps and conversation writes respect explicit capability denial for steer devices', async t => {
  const refs = mountTimeline(t), uuid = '11111111-1111-4111-8111-111111111111';
  const step = { stepIndex: 1, waitingStepHash: '0123456789abcdef' };
  const waitingSteps = [step, { ...step, interactionCase: 'askQuestion', questions: [{ question: 'Continue?', options: [{ id: 'yes', text: 'Yes' }] }] }];
  for (const gate of [{ readOnly: true }, { isRemote: true }, { capabilities: { canApprove: false } }, { capabilities: { readOnly: true } }]) {
    const cards = tlMod.renderWaitingCards(waitingSteps, { canWrite: true, hostAttached: true, ...gate });
    equal(cards.length, 2);
    for (const card of cards) equal(card.querySelector('button:not([disabled])'), null);
  }
  const snap = { waitingSteps, steps: [] }, convo = { id: uuid, title: 'Local' };
  const state = { selectedId: uuid, identity: { role: 'steer' }, wsStatus: 'connected', hostAttached: true,
    conversations: [convo], snapshots: new Map([[uuid, snap]]), streams: new Map() };
  const render = () => tlMod.renderDetailTimeline({ state, refs });
  render();
  check(query(refs.timeline, '.rc-waiting-actions button'));
  query(refs.timeline, '.rc-ask-writein')?.focus();
  snap.capabilities = { canApprove: false };
  render();
  equal(query(refs.timeline, '.rc-waiting-actions button'), null);
  const { createConvoActionHandlers } = await import('../../remote/pwa/src/convo-actions.mjs');
  const calls = [], ws = new Proxy({}, { get: (_, key) => () => calls.push(key) });
  const actions = createConvoActionHandlers({ state, canSteer: () => true, getWsClient: () => ws });
  await actions.handleApproveStep(step, 'allow_once');
  state.selectedId = 'rc~desk~' + uuid;
  const { syncUnifiedComposer } = await import('../../remote/pwa/src/composer-sync.mjs');
  const controls = { sendBtn: document.createElement('button'), cancelBtn: document.createElement('button') };
  syncUnifiedComposer({ refs: controls, state, online: true, writable: true, hasSelection: true, draftText: 'draft' });
  check(controls.sendBtn.disabled && controls.cancelBtn.disabled);
  await actions.handleSendDraft();
  await actions.handleCancelConvo();
  await actions.handleCompactConvo();
  await actions.handleAnnotateConvo(state.selectedId, { pinned: true });
  await actions.handleCopyConvoTranscript({ id: state.selectedId });
  deepEqual(calls, []);
});
