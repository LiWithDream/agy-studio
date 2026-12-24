import test from 'node:test';
import assert, { equal, deepEqual, ok as check } from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createWorkspaceShellDom } from '../../remote/pwa/src/workspace-shell.mjs';
import { createCodexController, createInitialCodexState } from '../../remote/pwa/src/codex-controller.mjs';
import { applyCodexSnapshot, loadCodexSidebarCache, saveCodexSidebarCache, mergeCodexInboxDelta, loadCodexUnreadIds } from '../../remote/pwa/src/codex-store.mjs';
import { createMobileHistoryController } from '../../remote/pwa/src/mobile-enhancements.mjs';
import { createTapSessionController } from '../../remote/pwa/src/tap-session.mjs';
import { createRemoteWsClient } from '../../remote/pwa/src/ws-client.mjs';
import { withDom, REPO_ROOT, makeHarness } from '../helpers/codex-pwa-fixtures.mjs';
import { createInitialAppState } from '../../remote/pwa/src/app-state.mjs';
import { createConvoActionHandlers, createConvoActionSheetController } from '../../remote/pwa/src/convo-actions.mjs';
import { mountPwa, query, queryAll, TestSocket } from '../helpers/dom.mjs';
import { setTimeout as delay } from 'node:timers/promises';

test('ws-client onDeltasReconnect -> tapSession onCodexReconnected -> codexCtrl.onReconnected() re-syncs inbox & snapshot after deltas replay', async t => {
  mountPwa(t); const prevFetch = globalThis.fetch; const prevWs = globalThis.WebSocket;
  let tapSession = null;
  try {
    const kp = await globalThis.crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'remote', 'pwa', 'src', 'app.mjs'), 'utf8'); check(appSrc.includes('onCodexReconnected: () => codexCtrl.onReconnected?.()'));
    let sockSeq = 0; let activeSock = null; const sentFrames = [];
    let reconnectReplayedBeforeInboxSync = null;
    const state = {
      identity: { deviceId: 'dev-reconn-1', privateKey: kp.privateKey, role: 'steer', deviceName: 'Phone' }, wsStatus: 'disconnected', wsDetail: '', wsRttMs: null, hostAttached: false,
      globalPreset: 'SAFE', conversations: [], snapshots: new Map(), streams: new Map(), inboxData: { ok: true, items: [] }, selectedId: null, selectedProjectId: '', filter: 'all',
      searchQuery: '', sidebarGroupBy: 'project', mobileTab: 'chats', mobileView: 'detail', moreMenuOpen: false, modelPopoverOpen: false, contextPopoverOpen: false,
      newChatOpen: false, newChatProjectId: '', newChatPrompt: '', newChatBusy: false, newChatError: '',
      viewer: { open: false, tab: 'artifacts', cascadeId: '', docs: [], selectedDocName: '', git: {}, receipt: null },
      composerFooterVis: { showModel: true, showContext: true, showAttach: true }, actionError: '', actionNotice: '', activeEngine: 'codex', codex: createInitialCodexState()
    };
    const rootEl = document.getElementById('root'); let codexCtrl = null; const noop = () => {};
    const renderWorkspace = () => { codexCtrl.renderTopStatus(); codexCtrl.renderOverview(); codexCtrl.renderFilterChips(); codexCtrl.renderSidebarList(); codexCtrl.renderTimeline(); codexCtrl.renderDecisionInbox(); };
    const refs = createWorkspaceShellDom({ rootEl, state, handlers: {} });
    class FakeWs extends TestSocket {
      constructor() {super(); this.id = ++sockSeq; activeSock = this; queueMicrotask(() => this.emit('open', {}));}
      respond(msg) {
        sentFrames.push({ sockId: this.id, ...msg });
        if (msg.type === 'hello') {
          if (this.id === 1) { queueMicrotask(() => this.emitJson({ type: 'welcome', epoch: 'ep-reconn', seq: 1, health: { hostAttached: true } })); }
          else {
            queueMicrotask(() => this.emitJson({
              type: 'deltas', epoch: 'ep-reconn', seq: 2,
              items: [{ seq: 2, kind: 'codex_turn', data: { threadId: 'thr-1', phase: 'started', turn: { id: 'turn-reconn', status: 'inProgress' } } }]
            }));
          }
        }
        else if (msg.type === 'req') {
          let result = { ok: true };
          if (msg.method === 'codex.ensureStarted') { result = { hostAttached: true, connected: true, state: 'ready' }; }
          else if (msg.method === 'codex.projects.list') { result = { ok: true, projects: [{ id: 'cproj-1', name: 'CodexApp', rootPath: 'C:/repo/codex-app' }] }; }
          else if (msg.method === 'codex.threads.list') {
            result = {
              ok: true, projects: [{ id: 'cproj-1', name: 'CodexApp', rootPath: 'C:/repo/codex-app' }],
              threads: [{ id: 'thr-1', title: 'WiFi 切换恢复线程', projectId: 'cproj-1', projectName: 'CodexApp', status: 'IDLE' }]
            };
          }
          else if (msg.method === 'codex.models.list') { result = { ok: true, models: [] }; }
          else if (msg.method === 'codex.overview') { result = { ok: true, status: { hostAttached: true, state: 'ready' }, projects: [] }; }
          else if (msg.method === 'codex.inbox.list') {
            if (this.id === 2) { reconnectReplayedBeforeInboxSync = Boolean(state.codex.threads.find((t) => t.id === 'thr-1')?.turnActive); }
            result = this.id === 1 ? { ok: true, items: [] } : {
              ok: true,
              items: [{ id: 'req-reconn-1', requestId: 'req-reconn-1', threadId: 'thr-1', method: 'item/commandExecution/requestApproval', state: 'pending', command: 'npm run build:remote' }]
            };
          }
          else if (msg.method === 'codex.thread.snapshot') {
            result = {
              ok: true, activeTurnId: 'turn-reconn', thread: { id: 'thr-1', isRunning: true },
              steps: [{ itemId: 'u-reconn', type: 'userMessage', content: [{ type: 'text', text: '重连恢复' }] }], queue: []
            };
          }
          queueMicrotask(() => this.emitJson({ type: 'res', reqId: msg.reqId, ok: true, result }));
        }
      }
    }
    globalThis.WebSocket = FakeWs;
    globalThis.fetch = async () => ({ ok: true, status: 200, url: 'http://localhost/api/auth/challenge', headers: { get: () => 'application/json' }, json: async () => ({ ok: true, nonce: `nonce-${sockSeq + 1}` }) });
    codexCtrl = createCodexController({
      state, getRefs: () => refs, getWsClient: () => tapSession.getWsClient(), canSteer: () => true, applyLayoutAttrs: noop, getMobileHistory: () => null,
      getViewerCtrl: () => null, getConvoActionSheet: () => ({ open() {}, close() {} }), setActionNotice: (m) => { state.actionNotice = m; }, renderWorkspace, renderMoreMenu: noop
    });
    tapSession = createTapSessionController({
      state, alertManager: { observeConversations: noop, markRead: noop, isEnabled: () => false, isIncludeProjectEnabled: () => false, getUnreadIds: () => [] },
      mobileHistory: { bind: noop, enterDetail: noop }, getWorkspaceRefs: () => refs, ensureGlobalUiListeners: noop, updateGlobalPreset: noop,
      setActionNotice: (m) => { state.actionNotice = m; }, resetCancelConfirm: noop, refreshModels: noop, refreshDecisionInbox: noop, renderWorkspace, renderTopStatus: noop,
      renderStudioPanels: noop, renderFilterChips: noop, renderSidebarProjectsBar: noop, renderSidebarList: noop, renderDetailTimeline: noop, renderDecisionInbox: noop,
      renderMoreMenu: noop, syncComposerControls: noop, getActiveEngine: () => state.activeEngine, onCodexDelta: (d) => codexCtrl.handleDelta(d),
      onCodexConnected: () => codexCtrl.onConnected(), onCodexReconnected: () => codexCtrl.onReconnected?.(), onRefreshCodex: () => codexCtrl.refreshAll()
    });
    tapSession.startWorkspaceSession(); for (let i = 0; i < 40 && !(sockSeq === 1 && state.wsStatus === 'connected' && state.codex.threads.length > 0); i += 1) { await delay(10); }
    equal(state.codex.threads[0]?.id, 'thr-1'); state.codex.selectedThreadId = 'thr-1'; activeSock.close(4000, 'network_switch');
    tapSession.getWsClient().reconnectNow(); for (let i = 0; i < 50 && !sentFrames.some((f) => f.sockId === 2 && f.method === 'codex.thread.snapshot'); i += 1) { await delay(10); }
    await delay(20); const sock2Hello = sentFrames.find((f) => f.sockId === 2 && f.type === 'hello'); equal(sock2Hello?.lastEpoch, 'ep-reconn');
    equal(sock2Hello?.lastSeq, 1); equal(reconnectReplayedBeforeInboxSync, true); check(sentFrames.some((f) => f.sockId === 2 && f.method === 'codex.inbox.list'));
    check(sentFrames.some((f) => f.sockId === 2 && f.method === 'codex.thread.snapshot' && f.params?.threadId === 'thr-1')); equal(refs.navApprovalsBadge.textContent, '1');
    check(query(refs.timeline, '.rc-codex-inline-host')?.textContent.includes('npm run build:remote'));
  } finally { tapSession?.dispose?.(); globalThis.fetch = prevFetch; globalThis.WebSocket = prevWs; }
});

test('Codex mobile inserts desktop threads once, preserving them across a stale page and rename', async t => {
  const h = makeHarness(mountPwa(t)); const { state } = h; state.activeEngine = 'codex';
  state.wsStatus = 'connected'; state.sidebarGroupBy = 'project'; let finish;
  const original = h.wsClient.codexListThreads; const page = await original();
  h.wsClient.codexListThreads = async ({ cursor }) => cursor ? new Promise(resolve => { finish = resolve; }) : { ...page, nextCursor: 'older' }; await h.codexCtrl.onConnected();
  const push = (...changed) => h.codexCtrl.handleDelta({ kind: 'codex_summaries', data: { changed } });
  const chat = { id: 'fresh', title: 'New chat', projectId: 'cproj-1', status: 'IDLE' }; push({ ...chat, id: 'hidden', ephemeral: true }, { ...chat, id: 'gone', archived: true }, chat);
  push(chat); push({ id: chat.id, title: 'Desktop control' }); check(h.refs.sidebarList.textContent.includes('Desktop control'));
  finish({ threads: [{ ...chat, title: 'Stale' }, { ...chat, id: 'older', title: 'History' }] }); await new Promise(resolve => setTimeout(resolve, 0));
  deepEqual(state.codex.threads.map(t => t.id), ['fresh', 'thr-1', 'older']); equal(loadCodexSidebarCache().threads[0].title, 'Desktop control');
  check(h.refs.sidebarList.textContent.includes('Desktop control'));
});

test('Codex mobile fills missing threads on sparse events, sidebar changes and project expansion', async t => {
  const h = makeHarness(mountPwa(t)); const { state: { codex }, refs } = h; h.state.activeEngine = 'codex';
  h.state.wsStatus = 'connected'; h.state.sidebarGroupBy = 'project'; await h.codexCtrl.onConnected();
  const old = codex.threads[0]; let reads = 0;
  h.wsClient.codexListThreads = async () => { const id = 'new-' + (++reads); return { threads: [{ ...old, id, title: 'Remote ' + id }, { ...old, title: 'Stale' }] }; };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const wait = async () => { t.mock.timers.tick(250); await Promise.resolve(); await Promise.resolve(); };
  h.codexCtrl.handleDelta({ kind: 'codex_summaries', data: { changed: [{ id: 'new-1', title: 'Incomplete' }, { id: 'new-1', status: 'RUNNING' }] } }); equal(codex.threads.length, 1);
  await wait(); equal(reads, 1); check(refs.sidebarList.textContent.includes('Remote new-1'));
  const projects = codex.projects.map(p => ({ ...p, collapsed: false, firstThreadId: 'new-2' })); h.codexCtrl.handleDelta({ kind: 'codex_projects', data: { projects } }); await wait();
  check(refs.sidebarList.textContent.includes('Remote new-2')); query(refs.sidebarList, '.rc-proj-group-head').click(); query(refs.sidebarList, '.rc-proj-group-head').click();
  await wait(); equal(reads, 3); check(refs.sidebarList.textContent.includes('Remote new-3'));
  deepEqual(codex.threads.map(t => t.id), ['new-3', 'new-2', 'new-1', old.id]); equal(codex.threads.at(-1).title, old.title);
});

test('Codex mobile refreshes empty desktop projects across connect, resume, refresh and reconnect', async t => {
  const h = makeHarness(mountPwa(t)); const { codexCtrl: controller } = h; h.state.activeEngine = 'codex';
  h.state.wsStatus = 'connected'; h.state.sidebarGroupBy = 'project'; const old = { id: 'cproj-1', name: 'CodexApp' };
  const empty = { id: 'empty', name: 'New Empty Project' }; let reads = 0; h.wsClient.codexListProjects = async () => ({ ok: true, projects: ++reads % 2 ? [empty, old] : [old] });
  for (const refresh of [controller.onConnected, controller.onReconnected, controller.refreshAll, controller.handleResume]) {
    const before = reads; await refresh(); equal(reads, before + 1);
    equal(h.refs.sidebarList.textContent.includes(empty.name), reads % 2 === 1); equal(loadCodexSidebarCache().projects.some(p => p.id === empty.id), reads % 2 === 1);
  }
  await controller.refreshOverview({ manual: true }); equal(reads, 5); check(h.refs.sidebarList.textContent.includes(empty.name));
  let finish; h.wsClient.codexListProjects = () => new Promise(resolve => { finish = resolve; });
  await controller.refreshAll(); controller.handleDelta({ kind: 'codex_projects', data: { projects: [empty, old] } }); finish({ ok: true, projects: [old] });
  await new Promise(resolve => setTimeout(resolve, 0)); check(h.refs.sidebarList.textContent.includes(empty.name));
});

test('Codex sidebar syncs collapsed/visibleLimit/expandedMore/showMoreLabel/sidebarOrder & cold-open uses limit:6 + parallel watch + stale guard', async t => {
  const h = makeHarness(mountPwa(t)); const { state: { codex }, codexCtrl: controller } = h; h.state.activeEngine = 'codex';
  h.state.wsStatus = 'connected';
  const mkT = (pid, i) => ({ id: `${pid}-t${i}`, title: `${pid} 会话 ${i}`, projectId: pid, status: 'IDLE', stepCount: 1, lastModifiedTime: 1700000100000 - i * 1000 });
  const projs1 = [
    { id: 'cp-b', name: 'BetaCodex', sidebarOrder: 2, collapsed: true, expandedMore: false, visibleLimit: 2, showMoreLabel: '展开显示' },
    { id: 'cp-a', name: 'AlphaCodex', sidebarOrder: 1, collapsed: false, expandedMore: false, visibleLimit: 2, showMoreLabel: '展开显示' }
  ];
  h.wsClient.codexListProjects = async () => ({ ok: true, projects: projs1 });
  h.wsClient.codexListThreads = async () => ({ ok: true, projects: projs1, threads: [...Array.from({ length: 5 }, (_, i) => mkT('cp-a', i)), ...Array.from({ length: 3 }, (_, i) => mkT('cp-b', i))] });
  await controller.refreshAll(); const getGrps = () => Array.from(queryAll(h.refs.sidebarList, '.rc-proj-group'));
  deepEqual(getGrps().map((g) => query(g, '.rc-proj-group-name')?.textContent), ['AlphaCodex', 'BetaCodex']); equal(getGrps()[0].querySelectorAll('.rc-convo-item').length, 2);
  equal(getGrps()[0].querySelector('.rc-proj-show-more')?.textContent, '展开显示（余下 3 条）'); equal(getGrps()[1].getAttribute('data-collapsed'), 'true');
  getGrps()[0].querySelector('.rc-proj-show-more').click(); equal(getGrps()[0].querySelectorAll('.rc-convo-item').length, 5); equal(getGrps()[0].querySelector('.rc-proj-show-more'), null);
  controller.handleDelta({ kind: 'codex_projects', data: { projects: [projs1[0], { ...projs1[1], visibleLimit: undefined, hasShowMore: false, hasShowLess: true, expandedMore: true }] } });
  equal(getGrps()[0].querySelector('.rc-proj-show-more')?.textContent, '收起'); getGrps()[0].querySelector('.rc-proj-show-more').click(); equal(codex.visibleLimitByProject.get('cp-a'), 5);
  getGrps()[1].querySelector('.rc-proj-group-head').click(); equal(codex.collapsedProjects.has('cp-b'), false);
  controller.handleDelta({ kind: 'codex_projects', data: { projects: projs1 } }); equal(codex.collapsedProjects.has('cp-b'), false);
  controller.handleDelta({ kind: 'codex_projects', data: { projects: [projs1[0], { ...projs1[1], collapsed: true, expandedMore: true }] } });
  equal(codex.collapsedProjects.has('cp-a'), true); equal(codex.expandedProjectGroups.has('cp-a'), true); const snapCalls = [];
  const deferred = {};
  h.wsClient.codexFetchSnapshot = (tid, opts) => { snapCalls.push({ tid, limit: opts?.limit, watchCountAtCall: h.calls.codexWatchThread.length }); return new Promise((resolve) => { deferred[tid] = resolve; }); };
  const pSlow = controller.selectThread('cp-a-t0'); equal(snapCalls[0].limit, 6); equal(snapCalls[0].watchCountAtCall, 0);
  deepEqual(h.calls.codexWatchThread, ['cp-a-t0']); const pFast = controller.selectThread('cp-a-t1'); equal(snapCalls[1].limit, 6);
  deepEqual(h.calls.codexWatchThread, ['cp-a-t0', 'cp-a-t1']);
  deferred['cp-a-t1']({ ok: true, thread: { id: 'cp-a-t1', isRunning: false }, steps: [{ itemId: 'f-1', type: 'USER_INPUT', text: 'fast msg' }] }); await pFast;
  equal(codex.loadingSnapshot, false); equal(codex.snapshots['cp-a-t1']?.hydrated, true);
  deferred['cp-a-t0']({ ok: true, thread: { id: 'cp-a-t0', isRunning: false }, steps: [{ itemId: 's-1', type: 'USER_INPUT', text: 'stale msg' }] }); await pSlow;
  equal(codex.snapshots['cp-a-t0'], undefined); const pWarm = controller.refreshSnapshot('cp-a-t1'); equal(snapCalls[2].limit, 15);
  deferred['cp-a-t1']({ ok: true, thread: { id: 'cp-a-t1', isRunning: false }, steps: [{ itemId: 'f-1', type: 'USER_INPUT', text: 'fast msg' }] }); await pWarm;
});

test('Mobile detail refreshSnapshot skips hidden sidebar re-render (syncViews tc/itc only) while updating timeline, composer & badges', async t => {
  const h = makeHarness(mountPwa(t)); const { codexCtrl: controller, refs } = h; h.state.activeEngine = 'codex';
  h.state.wsStatus = 'connected'; await controller.refreshAll(); await controller.selectThread('thr-1');
  equal(h.state.mobileView, 'detail'); const sidebarChildBefore = refs.sidebarList.firstElementChild; check(sidebarChildBefore);
  h.wsClient.codexFetchSnapshot = async (tid) => ({
    ok: true, source: 'cdp', activeTurnId: '', thread: { id: tid, isRunning: false, title: 'Updated Title In Background' },
    steps: [{ itemId: 'u-m1', type: 'userMessage', content: [{ type: 'text', text: 'Mobile msg 1' }] }, { itemId: 'a-m1', type: 'agentMessage', text: 'Mobile reply 1' }], queue: [],
    inboxItems: []
  });
  await controller.refreshSnapshot('thr-1'); equal(refs.sidebarList.firstElementChild, sidebarChildBefore); check(refs.timeline.textContent.includes('Mobile reply 1'));
  h.wsClient.codexFetchSnapshot = async (tid) => ({
    ok: true, source: 'cdp', activeTurnId: 'turn-ask', thread: { id: tid, isRunning: true },
    steps: [{ itemId: 'u-m1', type: 'userMessage', content: [{ type: 'text', text: 'Mobile msg 1' }] }], queue: [],
    inboxItems: [{ id: 'req-m1', requestId: 'req-m1', threadId: tid, itemId: 'cmd-m1', method: 'item/commandExecution/requestApproval', state: 'pending', command: 'echo ok' }]
  });
  await controller.refreshSnapshot('thr-1'); equal(refs.sidebarList.firstElementChild, sidebarChildBefore); equal(refs.navApprovalsBadge.textContent, '1'); check(query(refs.timeline, '.rc-codex-inline-host')?.textContent.includes('echo ok'));
});

test('loadCodexSidebarCache enforces <=16KB cap and gives immediate sidebar render; refreshAll renders page 1 immediately without blocking on codexEnsureStarted/aux/page2', async t => {
  const dom = mountPwa(t);
  const hugeThreads = Array.from(
    { length: 60 },
    (_, i) => ({
      id: `thr-big-${i}`, title: `会话 ${i} ` + 'A'.repeat(160), preview: 'P'.repeat(400), projectId: 'cp-cache', projectName: 'CacheProj', status: 'IDLE', archived: i === 0,
      lastModifiedTime: 1700000000000 + i, extraBlob: 'X'.repeat(2000)
    })
  );
  const saved = saveCodexSidebarCache([{ id: 'cp-cache', name: 'CacheProj', rootPath: 'C:/repo/cache', shortPath: 'repo/cache', position: 0, extra: 'ignore' }], hugeThreads);
  const rawCache = window.localStorage.getItem('rc:codexSidebarCache') || '';
  check(Buffer.byteLength(rawCache, 'utf8') <= 16 * 1024, `sidebar cache must be <= 16KB (got ${Buffer.byteLength(rawCache, 'utf8')})`);
  check(saved.threads.length <= 40 && saved.threads.length > 0); equal(saved.threads.some((t) => t.id === 'thr-big-0'), false);
  window.localStorage.setItem('rc:codexSidebarCache', '{bad-json'); deepEqual(loadCodexSidebarCache(), { projects: [], threads: [] });
  saveCodexSidebarCache(
    [{ id: 'cp-cache', name: '秒开缓存项目', rootPath: 'C:/repo/cache', shortPath: 'repo/cache', position: 0 }],
    [{ id: 'thr-cached-1', title: '0ms秒开缓存会话', preview: 'cached preview', projectId: 'cp-cache', projectName: '秒开缓存项目', status: 'IDLE', stepCount: 5, lastModifiedTime: 1700000010000 }]
  );
  const h = makeHarness(dom); const { refs, wsClient: client, calls } = h; equal(h.state.codex.threads[0]?.id, 'thr-cached-1');
  h.state.codex.projects = []; h.state.codex.threads = []; let resolvePage1 = null;
  let resolvePage2 = null; client.codexEnsureStarted = () => { calls.codexEnsureStarted += 1; return new Promise(() => {}); };
  client.codexFetchModels = () => new Promise(() => {}); client.codexFetchInbox = () => new Promise(() => {}); client.codexFetchOverview = () => new Promise(() => {});
  client.codexListThreads = ({ cursor }) => new Promise((resolve) => { calls.codexListThreads += 1; if (!cursor) resolvePage1 = resolve; else resolvePage2 = resolve; });
  h.codexCtrl.switchEngine('codex'); check(refs.sidebarList.textContent.includes('秒开缓存项目')); check(refs.sidebarList.textContent.includes('0ms秒开缓存会话'));
  equal(calls.codexEnsureStarted, 0); check(resolvePage1); const pRefresh = h.codexCtrl.refreshAll();
  equal(calls.codexEnsureStarted, 0);
  resolvePage1({
    ok: true, hostAttached: true, status: { hostAttached: true, connected: true, state: 'ready', cdpPort: 39252, windowTitle: 'Codex' },
    projects: [{ id: 'cp-live', name: '实时首屏项目', rootPath: 'C:/repo/live', shortPath: 'repo/live', position: 0 }],
    threads: [{ id: 'thr-live-1', title: '首屏第一页实时会话', projectId: 'cp-live', projectName: '实时首屏项目', status: 'IDLE', stepCount: 9, lastModifiedTime: 1700000020000 }], nextCursor: 'page-2'
  });
  const ok = await pRefresh; equal(ok, true); equal(h.state.codex.hostAttached, true);
  check(refs.sidebarList.textContent.includes('实时首屏项目')); check(refs.sidebarList.textContent.includes('首屏第一页实时会话')); equal(loadCodexSidebarCache().threads[0]?.id, 'thr-live-1');
  check(resolvePage2);
  resolvePage2({
    ok: true, hostAttached: true, projects: [{ id: 'cp-live', name: '实时首屏项目', rootPath: 'C:/repo/live', shortPath: 'repo/live', position: 0 }],
    threads: [{ id: 'thr-live-2', title: '后台第二页增量会话', projectId: 'cp-live', projectName: '实时首屏项目', status: 'IDLE', stepCount: 3, lastModifiedTime: 1700000015000 }], nextCursor: null
  });
  for (let i = 0; i < 20 && !refs.sidebarList.textContent.includes('后台第二页增量会话'); i += 1) { await delay(5); }
  check(refs.sidebarList.textContent.includes('后台第二页增量会话')); equal(loadCodexSidebarCache().threads.length, 2);
});

test('Codex PWA bidirectional collapse/expandMore sends codexSetProjectSidebarState & anti-bounce ignores stale codex_projects deltas', async () => {
  const crypto = await import('node:crypto');
  await withDom(async (dom) => {
    const prevWs = globalThis.WebSocket, prevFetch = globalThis.fetch; let realWsClient = null;
    try {
      const kp = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']); const sentFrames = [];
      class FakeWs extends TestSocket {
        constructor() {super(); queueMicrotask(() => this.emit('open', {}));}
        respond(msg) {
          sentFrames.push(msg);
          if (msg.type === 'hello') { queueMicrotask(() => this.emitJson({ type: 'welcome', epoch: 'ep-cx', seq: 1, deviceRole: 'steer', health: { ok: true, hostAttached: true }, conversations: [] })); }
          else if (msg.type === 'req' && msg.method === 'codex.project.state') { queueMicrotask(() => this.emitJson({ type: 'res', reqId: msg.reqId, ok: true, result: { ok: true, ...msg.params } })); }
        }
      }
      globalThis.WebSocket = FakeWs;
      globalThis.fetch = async () => ({ ok: true, status: 200, url: 'http://localhost/api/auth/challenge', headers: { get: () => 'application/json' }, json: async () => ({ ok: true, nonce: 'nonce-cx-1' }) });
      let ready = false; realWsClient = createRemoteWsClient({ deviceId: 'dev-cx-1', privateKey: kp.privateKey }, { onWelcome: () => { ready = true; } });
      for (let i = 0; i < 40 && !ready; i += 1) await delay(10);
      equal(ready, true); await realWsClient.codexSetProjectSidebarState({ projectId: 'cp-b', projectLabel: 'BetaCodex', collapsed: false });
      await realWsClient.codexSetProjectSidebarState({ projectId: 'cp-a', projectLabel: 'AlphaCodex', expandedMore: true });
      const reqs = sentFrames.filter((f) => f.type === 'req' && f.method === 'codex.project.state'); equal(reqs.length, 2);
      deepEqual(reqs[0].params, { projectId: 'cp-b', projectLabel: 'BetaCodex', collapsed: false });
      deepEqual(reqs[1].params, { projectId: 'cp-a', projectLabel: 'AlphaCodex', expandedMore: true });
      await assert.rejects(() => realWsClient.codexSetProjectSidebarState({ projectId: '', projectLabel: '', collapsed: true }), /invalid_project_id/);
      await assert.rejects(() => realWsClient.codexSetProjectSidebarState({ projectId: 'cp-a' }), /invalid_project_state/);
    } finally { realWsClient?.dispose?.(); globalThis.WebSocket = prevWs; globalThis.fetch = prevFetch; }
    const h = makeHarness(dom); const { state: { codex }, codexCtrl: controller, calls } = h; h.state.activeEngine = 'codex';
    h.state.wsStatus = 'connected';
    const mkT = (pid, i) => ({ id: `${pid}-t${i}`, title: `${pid} 会话 ${i}`, projectId: pid, status: 'IDLE', stepCount: 1, lastModifiedTime: 1700000100000 - i * 1000 });
    const projs1 = [
      { id: 'cp-a', name: 'AlphaCodex', sidebarOrder: 1, collapsed: false, expandedMore: false, visibleLimit: 2, showMoreLabel: '展开显示' },
      { id: 'cp-b', name: 'BetaCodex', sidebarOrder: 2, collapsed: true, expandedMore: false, visibleLimit: 2, showMoreLabel: '展开显示' }
    ];
    h.wsClient.codexListProjects = async () => ({ ok: true, projects: projs1 });
    h.wsClient.codexListThreads = async () => ({ ok: true, projects: projs1, threads: [...Array.from({ length: 4 }, (_, i) => mkT('cp-a', i)), ...Array.from({ length: 3 }, (_, i) => mkT('cp-b', i))] });
    await controller.refreshAll(); const getGrps = () => Array.from(queryAll(h.refs.sidebarList, '.rc-proj-group')); equal(getGrps()[1].getAttribute('data-collapsed'), 'true');
    getGrps()[1].querySelector('.rc-proj-group-head').click(); equal(codex.collapsedProjects.has('cp-b'), false);
    deepEqual(calls.codexSetProjectSidebarState.at(-1), { projectId: 'cp-b', projectLabel: 'BetaCodex', collapsed: false });
    controller.handleDelta({ kind: 'codex_projects', data: { projects: projs1 } }); equal(codex.collapsedProjects.has('cp-b'), false);
    equal(getGrps()[1].getAttribute('data-collapsed'), 'false'); await delay(5);
    controller.handleDelta({ kind: 'codex_projects', data: { projects: [projs1[0], { ...projs1[1], collapsed: false }] } }); equal(codex.pendingDesktopCollapsed.has('cp-b'), false);
    controller.handleDelta({ kind: 'codex_projects', data: { projects: projs1 } }); equal(codex.collapsedProjects.has('cp-b'), true);
    getGrps()[0].querySelector('.rc-proj-show-more').click(); equal(codex.visibleLimitByProject.get('cp-a'), 12); equal(getGrps()[0].querySelectorAll('.rc-convo-item').length, 4);
    deepEqual(calls.codexSetProjectSidebarState.at(-1), { projectId: 'cp-a', projectLabel: 'AlphaCodex', expandedMore: true });
    controller.handleDelta({ kind: 'codex_projects', data: { projects: projs1 } }); equal(codex.visibleLimitByProject.get('cp-a'), 12); await delay(5);
    controller.handleDelta({ kind: 'codex_projects', data: { projects: [{ ...projs1[0], visibleLimit: undefined, hasShowMore: false, hasShowLess: true, expandedMore: true }, projs1[1]] } });
    equal(codex.pendingVisibleLimit.has('cp-a'), false); equal(codex.visibleLimitByProject.get('cp-a'), Infinity); getGrps()[0].querySelector('.rc-proj-show-more').click();
    equal(codex.visibleLimitByProject.get('cp-a'), 5); deepEqual(calls.codexSetProjectSidebarState.at(-1), { projectId: 'cp-a', projectLabel: 'AlphaCodex', expandedMore: false });
    const callsBeforeObserve = calls.codexSetProjectSidebarState.length; h.state.identity.role = 'observe'; getGrps()[1].querySelector('.rc-proj-group-head').click();
    equal(calls.codexSetProjectSidebarState.length, callsBeforeObserve);
  });
});

test('Codex sidebar staged expansion matches Desktop (collapsed -> 5 -> 15 -> 25 -> 30, collapse resets to 5, anti-bounce)', async t => {
  const h = makeHarness(mountPwa(t)); const { state: { codex } } = h; h.state.activeEngine = 'codex';
  h.state.wsStatus = 'connected';
  const mkT = (i) => ({ id: `t-${i}`, title: `会话 ${i}`, projectId: 'proj-test', projectName: 'test', status: 'IDLE', stepCount: 1, lastModifiedTime: 1700000100000 - i * 1000 });
  const projsCollapsed = [{ id: 'proj-test', name: 'test', sidebarOrder: 0, collapsed: true, hasShowMore: false, hasShowLess: false }];
  const projsFallback = [{ id: 'proj-test', name: 'test', sidebarOrder: 0, collapsed: false }]; let rpcReply = null;
  h.wsClient.codexListProjects = async () => ({ ok: true, projects: projsCollapsed });
  h.wsClient.codexListThreads = async () => ({ ok: true, projects: projsCollapsed, threads: Array.from({ length: 30 }, (_, i) => mkT(i)) });
  h.wsClient.codexSetProjectSidebarState = async (payload) => { h.calls.codexSetProjectSidebarState.push(payload); return rpcReply || { ok: true, ...payload }; };
  await h.codexCtrl.refreshAll(); const getTestGrp = () => Array.from(queryAll(h.refs.sidebarList, '.rc-proj-group'))[0]; equal(getTestGrp().getAttribute('data-collapsed'), 'true');
  equal(getTestGrp().querySelectorAll('.rc-convo-item').length, 0);
  rpcReply = { ok: true, projects: [{ id: 'proj-test', name: 'test', sidebarOrder: 0, collapsed: false, visibleLimit: 5, hasShowMore: true, expandedMore: false, showMoreLabel: '展开显示' }] };
  getTestGrp().querySelector('.rc-proj-group-head').click(); equal(getTestGrp().getAttribute('data-collapsed'), 'false'); equal(getTestGrp().querySelectorAll('.rc-convo-item').length, 5);
  equal(getTestGrp().querySelector('.rc-proj-show-more')?.textContent, '展开显示（余下 25 条）'); await delay(10); equal(getTestGrp().querySelectorAll('.rc-convo-item').length, 5);
  rpcReply = { ok: true, projects: [{ id: 'proj-test', name: 'test', sidebarOrder: 0, collapsed: false, visibleLimit: 15, hasShowMore: true, expandedMore: false, showMoreLabel: '展开显示' }] };
  getTestGrp().querySelector('.rc-proj-show-more').click(); equal(getTestGrp().querySelectorAll('.rc-convo-item').length, 15);
  equal(getTestGrp().querySelector('.rc-proj-show-more')?.textContent, '展开显示（余下 15 条）');
  deepEqual(h.calls.codexSetProjectSidebarState.at(-1), { projectId: 'proj-test', projectLabel: 'test', expandedMore: true });
  h.codexCtrl.handleDelta({ kind: 'codex_projects', data: { projects: [{ id: 'proj-test', name: 'test', sidebarOrder: 0, collapsed: false, visibleLimit: 5, hasShowMore: true, showMoreLabel: '展开显示' }] } });
  equal(getTestGrp().querySelectorAll('.rc-convo-item').length, 15); await delay(10); equal(codex.pendingVisibleLimit.has('proj-test'), false);
  equal(getTestGrp().querySelectorAll('.rc-convo-item').length, 15);
  rpcReply = { ok: true, projects: [{ id: 'proj-test', name: 'test', sidebarOrder: 0, collapsed: false, visibleLimit: 25, hasShowMore: true, expandedMore: false, showMoreLabel: '展开显示' }] };
  getTestGrp().querySelector('.rc-proj-show-more').click(); equal(getTestGrp().querySelectorAll('.rc-convo-item').length, 25);
  equal(getTestGrp().querySelector('.rc-proj-show-more')?.textContent, '展开显示（余下 5 条）'); await delay(10);
  rpcReply = { ok: true, projects: [{ id: 'proj-test', name: 'test', sidebarOrder: 0, collapsed: false, hasShowMore: false, hasShowLess: false, expandedMore: true }] };
  getTestGrp().querySelector('.rc-proj-show-more').click(); equal(getTestGrp().querySelectorAll('.rc-convo-item').length, 30); equal(getTestGrp().querySelector('.rc-proj-show-more'), null);
  await delay(10); equal(codex.visibleLimitByProject.get('proj-test'), Infinity); rpcReply = { ok: true, projects: projsCollapsed };
  getTestGrp().querySelector('.rc-proj-group-head').click(); equal(getTestGrp().getAttribute('data-collapsed'), 'true'); equal(codex.visibleLimitByProject.has('proj-test'), false);
  await delay(10);
  rpcReply = { ok: true, projects: [{ id: 'proj-test', name: 'test', sidebarOrder: 0, collapsed: false, visibleLimit: 5, hasShowMore: true, expandedMore: false, showMoreLabel: '展开显示' }] };
  getTestGrp().querySelector('.rc-proj-group-head').click(); equal(getTestGrp().querySelectorAll('.rc-convo-item').length, 5);
  equal(getTestGrp().querySelector('.rc-proj-show-more')?.textContent, '展开显示（余下 25 条）'); await delay(10); codex.visibleLimitByProject.clear();
  codex.pendingVisibleLimit.clear(); h.codexCtrl.handleDelta({ kind: 'codex_projects', data: { projects: projsFallback } });
  equal(getTestGrp().querySelectorAll('.rc-convo-item').length, 5); equal(getTestGrp().querySelector('.rc-proj-show-more')?.textContent, '展开显示（余下 25 条）');
});

test('Rapid Codex collapse/expand clicks discard stale rpcRes.projects and converge even if intermediate RPC rejects', async t => {
  const h = makeHarness(mountPwa(t)); const { state, calls } = h; state.activeEngine = 'codex';
  state.wsStatus = 'connected';
  const mkT = (pid, i) => ({ id: `${pid}-t${i}`, title: `${pid}-${i}`, projectId: pid, status: 'IDLE', stepCount: 1, lastModifiedTime: 1700000100000 - i * 1000 });
  const projsInit = [{ id: 'cp-fast', name: 'FastRepo', sidebarOrder: 0, collapsed: false, visibleLimit: 5, hasShowMore: true, expandedMore: false, showMoreLabel: '展开显示' }];
  h.wsClient.codexListProjects = async () => ({ ok: true, projects: projsInit });
  h.wsClient.codexListThreads = async () => ({ ok: true, projects: projsInit, threads: Array.from({ length: 30 }, (_, i) => mkT('cp-fast', i)) }); const rpcQueue = [];
  h.wsClient.codexSetProjectSidebarState = (payload) => { calls.codexSetProjectSidebarState.push(payload); return new Promise((resolve, reject) => rpcQueue.push({ payload, resolve, reject })); };
  await h.codexCtrl.refreshAll(); const getGrp = () => Array.from(queryAll(h.refs.sidebarList, '.rc-proj-group'))[0]; equal(getGrp().getAttribute('data-collapsed'), 'false');
  getGrp().querySelector('.rc-proj-group-head').click(); getGrp().querySelector('.rc-proj-group-head').click(); getGrp().querySelector('.rc-proj-group-head').click();
  equal(calls.codexSetProjectSidebarState.length, 1); equal(getGrp().getAttribute('data-collapsed'), 'true');
  h.codexCtrl.handleDelta({ kind: 'codex_projects', data: { projects: [{ ...projsInit[0], collapsed: true }] } }); equal(state.codex.pendingDesktopCollapsed.has('cp-fast'), true);
  h.codexCtrl.handleDelta({ kind: 'codex_projects', data: { projects: projsInit } }); equal(getGrp().getAttribute('data-collapsed'), 'true');
  rpcQueue[0].reject(new Error('intermediate_rpc_failed')); await delay(15); equal(calls.codexSetProjectSidebarState.length, 2);
  equal(calls.codexSetProjectSidebarState[1].collapsed, true); equal(getGrp().getAttribute('data-collapsed'), 'true'); getGrp().querySelector('.rc-proj-group-head').click();
  equal(getGrp().getAttribute('data-collapsed'), 'false'); rpcQueue[1].resolve({ ok: true, projects: [{ ...projsInit[0], collapsed: true, hasShowMore: false }] }); await delay(15);
  equal(getGrp().getAttribute('data-collapsed'), 'false'); equal(calls.codexSetProjectSidebarState.length, 3); equal(calls.codexSetProjectSidebarState[2].collapsed, false);
  rpcQueue[2].resolve({ ok: true, projects: [{ ...projsInit[0], collapsed: false, visibleLimit: 5, hasShowMore: true }] }); await delay(15);
  equal(getGrp().getAttribute('data-collapsed'), 'false'); equal(state.codex.pendingDesktopCollapsed.has('cp-fast'), false); getGrp().querySelector('.rc-proj-show-more').click();
  getGrp().querySelector('.rc-proj-show-more').click(); equal(getGrp().querySelectorAll('.rc-convo-item').length, 25); equal(calls.codexSetProjectSidebarState.length, 4);
  rpcQueue[3].resolve({ ok: true, projects: [{ ...projsInit[0], collapsed: false, visibleLimit: 15, hasShowMore: true }] }); await delay(15);
  equal(getGrp().querySelectorAll('.rc-convo-item').length, 25); equal(calls.codexSetProjectSidebarState.length, 5);
  rpcQueue[4].resolve({ ok: true, projects: [{ ...projsInit[0], collapsed: false, visibleLimit: 25, hasShowMore: true }] }); await delay(15);
  equal(getGrp().querySelectorAll('.rc-convo-item').length, 25); equal(state.codex.pendingVisibleLimit.has('cp-fast'), false);
});

test('Codex auto-unread lights dot/pinned/project badges on turn & summary completion, clears on open/resume, and supports manual toggle', async t => {
  const dom = mountPwa(t);
  let liveThreads = [
    {
      id: 'thr-active', title: '当前查看会话', preview: 'a', projectId: 'cproj-1', projectName: 'CodexApp', status: 'IDLE', stepCount: 5, lastModifiedTime: 1700000010000, pinned: false,
      unread: false
    },
    {
      id: 'thr-bg', title: '后台完成会话', preview: 'b', projectId: 'cproj-1', projectName: 'CodexApp', status: 'IDLE', stepCount: 10, lastModifiedTime: 1700000009000, pinned: false,
      unread: false
    },
    {
      id: 'thr-pin', title: '置顶运行会话', preview: 'p', projectId: 'cproj-1', projectName: 'CodexApp', status: 'RUNNING', turnActive: true, isRunning: true, stepCount: 4,
      lastModifiedTime: 1700000008000, pinned: true, unread: false
    },
    {
      id: 'thr-srv', title: '服务端未读会话', preview: 's', projectId: 'cproj-2', projectName: 'SideApp', status: 'IDLE', stepCount: 7, lastModifiedTime: 1700000007000, pinned: false, unread: true
    }
  ];
  const projects = [
    { id: 'cproj-1', name: 'CodexApp', rootPath: 'C:/repo/codex-app', shortPath: 'repo/codex-app' },
    { id: 'cproj-2', name: 'SideApp', rootPath: 'C:/repo/side-app', shortPath: 'repo/side-app' }
  ];
  const h = makeHarness(dom); const { refs, state, wsClient: client, calls } = h; let sheetCtrl = null;
  const codexCtrl = createCodexController({
    state, getRefs: () => refs, getWsClient: () => client, canSteer: () => true, applyLayoutAttrs: () => {}, getMobileHistory: () => null,
    getViewerCtrl: () => h.viewerCtrl, getConvoActionSheet: () => sheetCtrl, setActionNotice: (msg) => { state.actionNotice = msg; },
    renderWorkspace: () => { codexCtrl.renderTopStatus(); codexCtrl.renderOverview(); codexCtrl.renderFilterChips(); codexCtrl.renderSidebarList(); codexCtrl.renderTimeline(); },
    renderMoreMenu: () => h.moreCtrl.render()
  });
  const actions = createConvoActionHandlers({
    state, getWsClient: () => client, canSteer: () => true, getActiveEngine: () => state.activeEngine, getCodexCtrl: () => codexCtrl, createIdempotencyKey: () => 'idem-u',
    setActionNotice: (msg) => { state.actionNotice = msg; }, syncComposerControls: () => codexCtrl.syncComposerControls(), renderDetailTimeline: () => codexCtrl.renderTimeline(),
    fetchAndRenderSnapshot: () => {}, refreshAllData: () => {}
  });
  sheetCtrl = createConvoActionSheetController({
    state, getRefs: () => refs, canSteer: () => true, getActiveEngine: () => state.activeEngine, getCodexThreads: () => state.codex.threads, getCodexProjects: () => state.codex.projects,
    isCodexOnline: () => codexCtrl.isOnline(), handleAnnotateConvo: actions.handleAnnotateConvo, handleCopyConvoId: actions.handleCopyConvoId,
    handleCopyConvoTranscript: actions.handleCopyConvoTranscript, isConvoUnread: (c) => codexCtrl.isThreadUnread(c), handleToggleUnread: (cid, next) => codexCtrl.toggleUnread(cid, next),
    handleMoveProject: (cid, pid) => codexCtrl.moveProject(cid, pid)
  });
  client.codexListProjects = async () => ({ ok: true, projects }); client.codexListThreads = async () => ({ ok: true, projects, threads: liveThreads.map((t) => ({ ...t })) });
  client.codexAnnotateThread = async (tid, patch) => { calls.codexAnnotateThread.push({ tid, patch }); liveThreads = liveThreads.map((t) => (t.id === tid ? { ...t, ...patch } : t)); return { ok: true }; };
  state.activeEngine = 'codex'; await codexCtrl.refreshAll(); await codexCtrl.selectThread('thr-active');
  await delay(15); const findRow = (title) => Array.from(queryAll(refs.sidebarList, '.rc-convo-item')).find((el) => el.textContent.includes(title));
  const findProjHeader = (name) => Array.from(queryAll(refs.sidebarList, '.rc-proj-group-head')).find((el) => el.textContent.includes(name));
  codexCtrl.handleDelta({ kind: 'codex_turn', data: { threadId: 'thr-active', phase: 'completed', turn: { id: 't-a', status: 'completed' } } });
  equal(findRow('当前查看会话')?.querySelector('.rc-convo-dot')?.getAttribute('data-unread'), 'false');
  codexCtrl.handleDelta({ kind: 'codex_turn', data: { threadId: 'thr-bg', phase: 'completed', turn: { id: 't-b', status: 'completed' } } });
  equal(findRow('后台完成会话')?.querySelector('.rc-convo-dot')?.getAttribute('data-unread'), 'true');
  equal(findProjHeader('CodexApp')?.querySelector('.rc-proj-unread-badge')?.textContent, '1 未读'); equal(codexCtrl.isThreadUnread('thr-bg'), true); sheetCtrl.open('thr-bg');
  check(query(refs.convoActionModal, '[data-act="unread"]')?.textContent.includes('标记为已读')); sheetCtrl.close();
  codexCtrl.handleDelta({ kind: 'codex_summaries', data: { changed: [{ id: 'thr-pin', status: 'idle', turnActive: false, isRunning: false }] } }); const pinRow = findRow('置顶运行会话');
  equal(pinRow?.querySelector('.rc-convo-dot')?.getAttribute('data-unread'), 'true'); equal(pinRow?.querySelector('.rc-pinned-badges .rc-proj-unread-badge')?.textContent, '未读');
  const beforeAnnotate = calls.codexAnnotateThread.length; await codexCtrl.selectThread('thr-bg');
  equal(findRow('后台完成会话')?.querySelector('.rc-convo-dot')?.getAttribute('data-unread'), 'false'); equal(calls.codexAnnotateThread.length, beforeAnnotate + 1);
  deepEqual(calls.codexAnnotateThread.at(-1), { tid: 'thr-bg', patch: { unread: false } }); await codexCtrl.selectThread('thr-srv'); await delay(15);
  equal(findRow('服务端未读会话')?.querySelector('.rc-convo-dot')?.getAttribute('data-unread'), 'false'); deepEqual(calls.codexAnnotateThread.at(-1), { tid: 'thr-srv', patch: { unread: false } });
  await codexCtrl.toggleUnread('thr-srv', true); await delay(15); equal(findRow('服务端未读会话')?.querySelector('.rc-convo-dot')?.getAttribute('data-unread'), 'true');
  equal(codexCtrl.isThreadUnread('thr-srv'), true); await codexCtrl.toggleUnread('thr-srv', false); await delay(15);
  equal(findRow('服务端未读会话')?.querySelector('.rc-convo-dot')?.getAttribute('data-unread'), 'false'); equal(codexCtrl.isThreadUnread('thr-srv'), false);
  const origVisDesc = Object.getOwnPropertyDescriptor(document, 'visibilityState'); Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  codexCtrl.handleDelta({ kind: 'codex_turn', data: { threadId: 'thr-srv', phase: 'completed', turn: { id: 't-hid', status: 'completed' } } });
  equal(findRow('服务端未读会话')?.querySelector('.rc-convo-dot')?.getAttribute('data-unread'), 'true');
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' }); const snapBeforeResume = calls.codexFetchSnapshot.length; codexCtrl.handleResume();
  await delay(15); equal(findRow('服务端未读会话')?.querySelector('.rc-convo-dot')?.getAttribute('data-unread'), 'false'); check(calls.codexFetchSnapshot.length > snapBeforeResume);
  if (origVisDesc) Object.defineProperty(document, 'visibilityState', origVisDesc);
});

test('Codex mobile keeps unread replies visible alongside a background listener and honors desktop reads', async t => {
  const h = makeHarness(mountPwa(t)); const ctrl = h.codexCtrl, threadId = 'thr-1'; h.state.activeEngine = 'codex';
  await ctrl.refreshAll(); await ctrl.selectThread(threadId); h.state.mobileView = 'list';
  const summary = (patch) => ctrl.handleDelta({ kind: 'codex_summaries', data: { changed: [{ id: threadId, ...patch }] } });
  const turn = (phase) => ctrl.handleDelta({ kind: 'codex_turn', data: { threadId, phase, turn: { id: 'turn-bg', status: phase === 'started' ? 'inProgress' : 'completed' } } });
  const list = h.refs.sidebarList; summary({ backgroundRunning: true, backgroundTasks: [{ id: 'listen', title: '监听' }] }); turn('started');
  equal(query(list, '.rc-convo-item[data-unread=true]'), null); turn('completed'); equal(ctrl.isThreadUnread(threadId), true);
  check(query(list, '.rc-convo-dot[data-bg=true][data-unread=true]')); equal(query(list, '.rc-convo-item .rc-proj-unread-badge')?.textContent, '未读');
  equal(query(list, '.rc-proj-group-head .rc-proj-unread-badge')?.textContent, '1 未读'); h.state.codex.filter = 'unread'; ctrl.renderSidebarList();
  check(query(list, '.rc-convo-item')); summary({ unread: false, readStateCleared: true }); equal(ctrl.isThreadUnread(threadId), false);
  equal(query(list, '.rc-convo-item'), null); summary({ backgroundRunning: false, backgroundTasks: [] }); equal(ctrl.isThreadUnread(threadId), false);
});

test('Codex mobile late first and subsequent list pages cannot override live completion or read receipts', async t => {
  const h = makeHarness(mountPwa(t)); const ctrl = h.codexCtrl, threadId = 'thr-1'; h.state.activeEngine = 'codex';
  h.state.mobileView = 'list'; await ctrl.refreshAll(); const summary = (patch) => ctrl.handleDelta({ kind: 'codex_summaries', data: { changed: [{ id: threadId, ...patch }] } });
  const idle = { ...h.state.codex.threads[0], status: 'IDLE', isRunning: false, turnActive: false, activeTurnId: '' };
  const running = { ...idle, status: 'RUNNING', isRunning: true, turnActive: true, activeTurnId: 'turn-1', unread: false };
  const hasBadge = () => Boolean(query(h.refs.sidebarList, '.rc-convo-item[data-unread=true]'));
  const first = Promise.withResolvers(), second = Promise.withResolvers(), requestedMore = Promise.withResolvers();
  h.wsClient.codexListThreads = ({ cursor }) => { if (!cursor) return first.promise; requestedMore.resolve(); return second.promise; };
  summary(running); const refresh = ctrl.handleResume(); summary({ ...idle, justCompleted: true, unread: true });
  check(hasBadge()); first.resolve({ hostAttached: true, threads: [running], nextCursor: 'more' }); await requestedMore.promise;
  check(hasBadge()); second.resolve({ hostAttached: true, threads: [] }); await refresh;
  check(hasBadge()); const more = Promise.withResolvers(), paging = Promise.withResolvers();
  h.wsClient.codexListThreads = async ({ cursor }) => { if (!cursor) return { hostAttached: true, threads: [{ ...idle, unread: true }], nextCursor: 'more' }; paging.resolve(); return more.promise; };
  const reloading = ctrl.handleResume(); await paging.promise; summary({ unread: false, readStateCleared: true });
  more.resolve({ hostAttached: true, threads: [] }); await reloading; equal(hasBadge(), false);
  equal(ctrl.isThreadUnread(threadId), false);
});

test('Codex mobile returning to the list ignores a stale running snapshot after a reply arrives', async t => {
  const h = makeHarness(mountPwa(t)); const { state } = h; const ctrl = h.codexCtrl, threadId = 'thr-1', turnId = 'turn-late';
  state.activeEngine = 'codex'; await ctrl.refreshAll(); const snapshot = Promise.withResolvers();
  h.wsClient.codexFetchSnapshot = () => snapshot.promise; const opened = ctrl.selectThread(threadId); state.mobileView = 'list';
  ctrl.handleDelta({ kind: 'codex_turn', data: { threadId, phase: 'completed', turn: { id: turnId, status: 'completed' } } });
  snapshot.resolve({
    activeTurnId: turnId, thread: { id: threadId, status: 'RUNNING', isRunning: true, unread: false }, streamItems: [{ turnId, itemId: 'old', channel: 'agentMessage', text: '仍在生成' }],
    steps: []
  });
  await opened; equal(ctrl.isThreadUnread(threadId), true); check(query(h.refs.sidebarList, '.rc-convo-item[data-unread=true]'));
  equal(state.codex.snapshots[threadId].turnActive, false); equal(state.codex.streams[threadId].itemsById.old, undefined);
});

test('Codex unopened threads display real stepCount from thread/list and codex_item/codex_turn/snapshot never shrink it to page size', async t => {
  const h = makeHarness(mountPwa(t)); const { state: { codex }, codexCtrl: controller } = h;
  const projects = [{ id: 'cproj-1', name: 'CodexApp', rootPath: 'C:/repo/codex-app', shortPath: 'repo/codex-app' }];
  h.wsClient.codexListThreads = async () => ({
    ok: true, projects,
    threads: [{ id: 'thr-big', title: '长会话 107 步', preview: 'history', projectId: 'cproj-1', projectName: 'CodexApp', status: 'IDLE', stepCount: 107, lastModifiedTime: 1700000010000 }]
  });
  h.state.activeEngine = 'codex'; await controller.refreshAll(); const getStepsLabel = () => query(h.refs.sidebarList, '.rc-convo-steps')?.textContent;
  equal(getStepsLabel(), '107 步'); applyCodexSnapshot(codex, 'thr-big', { steps: Array.from({ length: 15 }, (_, i) => ({ itemId: `s-${i}`, type: 'agentMessage', text: `msg-${i}` })) });
  equal(codex.threads[0].stepCount, 107); controller.renderSidebarList(); equal(getStepsLabel(), '107 步');
  controller.handleDelta({ kind: 'codex_item', data: { threadId: 'thr-big', turnId: 't-108', phase: 'completed', item: { id: 'item-108', type: 'agentMessage', text: 'new reply' } } });
  equal(codex.threads[0].stepCount, 108); equal(getStepsLabel(), '108 步');
  controller.handleDelta({ kind: 'codex_item', data: { threadId: 'thr-big', turnId: 't-108', phase: 'completed', item: { id: 'item-108', type: 'agentMessage', text: 'edited reply' } } });
  equal(codex.threads[0].stepCount, 108);
  controller.handleDelta({ kind: 'codex_item', data: { threadId: 'thr-big', turnId: 't-109', phase: 'completed', stepCount: 112, item: { id: 'item-112', type: 'agentMessage', text: 'authoritative' } } });
  equal(codex.threads[0].stepCount, 112);
  controller.handleDelta({ kind: 'codex_turn', data: { threadId: 'thr-big', phase: 'completed', stepCount: 115, turnCount: 24, turn: { id: 't-109', status: 'completed' } } });
  equal(codex.threads[0].stepCount, 115); equal(codex.threads[0].turnCount, 24); equal(getStepsLabel(), '115 步');
});

test('A saved Codex preference is restored only after CDP is confirmed', async t => {
  const h = makeHarness(mountPwa(t), { cdpReady: false }); h.state.restoreCodex = true; h.wsClient.codexStatus = async () => ({ hostAttached: true, state: 'ready' });
  equal(h.state.activeEngine, 'agy'); await h.codexCtrl.onConnected(); equal(h.state.activeEngine, 'codex');
  await delay(20);
});

test('desktop_has_unsent_draft preserves phone draft and resends with forceIgnoreDesktopDraft and same clientUserMessageId', async t => {
  const h = makeHarness(mountPwa(t)); const { refs, calls } = h; h.codexCtrl.switchEngine('codex');
  await delay(25); h.state.codex.selectedThreadId = 'thr-1'; h.codexCtrl.handleDraftInput('手机端补充指令');
  let attempt = 0;
  h.wsClient.codexSendMessage = async (payload) => {
    attempt += 1; calls.codexSendMessage.push(payload);
    if (attempt === 1) { throw Object.assign(new Error('desktop_has_unsent_draft'), { code: 'desktop_has_unsent_draft', data: { desktopDraftPreview: '电脑未发送草稿' } }); }
    return { ok: true, mode: 'started', turn: { id: 'turn-draft-1', status: 'inProgress' } };
  };
  await h.codexCtrl.sendDraft(); equal(h.state.codex.draftText, '手机端补充指令'); equal(refs.draftInput.value, '手机端补充指令');
  equal(refs.actionBanner.classList.contains('rc-hidden'), false); check(refs.actionBanner.textContent.includes('电脑当前会话有未发送草稿')); check(refs.actionBanner.textContent.includes('不会清空电脑草稿'));
  const confirmBtn = Array.from(queryAll(refs.actionBanner, 'button')).find((b) => b.textContent === '确认继续发送'); check(confirmBtn); confirmBtn.click();
  await delay(25); equal(calls.codexSendMessage.length, 2); equal(calls.codexSendMessage[1].forceIgnoreDesktopDraft, true);
  equal(calls.codexSendMessage[1].clientUserMessageId, calls.codexSendMessage[0].clientUserMessageId); equal(h.state.codex.draftText, '');
});

test('localStorage unread persistence (max 60), summary protection & running indicator stability', async t => {
  const dom = mountPwa(t); const seeded = Array.from({ length: 65 }, (_, i) => `thr-seed-${i}`); window.localStorage.setItem('rc:codexUnreadIds', JSON.stringify(seeded));
  equal(loadCodexUnreadIds().size, 60); equal(loadCodexUnreadIds().has('thr-seed-0'), false); equal(loadCodexUnreadIds().has('thr-seed-64'), true);
  window.localStorage.clear(); const h = makeHarness(dom); const { state: { codex }, codexCtrl: controller } = h;
  h.state.activeEngine = 'codex'; h.state.mobileView = 'list';
  codex.threads = [
    { id: 'thr-pin', title: '置顶会话', pinned: true, projectId: 'cproj-1', status: 'RUNNING', turnActive: true, isRunning: true, stepCount: 2, lastModifiedTime: 3000 },
    {
      id: 'thr-reg', title: '普通会话', pinned: false, projectId: 'cproj-1', status: 'RUNNING', turnActive: true, isRunning: true, activeTurnId: 'turn-live', stepCount: 3,
      lastModifiedTime: 2000
    },
    { id: 'thr-srv', title: '服务端未读', pinned: false, projectId: 'cproj-1', status: 'IDLE', turnActive: false, unread: true, stepCount: 1, lastModifiedTime: 1000 }
  ];
  const findRow = (title) => Array.from(queryAll(h.refs.sidebarList, '.rc-convo-item')).find((n) => n.textContent.includes(title));
  controller.handleDelta({ kind: 'codex_turn', data: { threadId: 'thr-pin', phase: 'completed', status: 'completed' } });
  controller.handleDelta({ kind: 'codex_summaries', data: { changed: [{ id: 'thr-reg', justCompleted: true, unread: true, turnActive: false, status: 'idle' }] } });
  const stored = JSON.parse(window.localStorage.getItem('rc:codexUnreadIds') || '[]'); check(stored.includes('thr-pin') && stored.includes('thr-reg'));
  h.calls.codexAnnotateThread.length = 0; controller.handleDelta({ kind: 'codex_summaries', data: { changed: [{ id: 'thr-pin', unread: false }, { id: 'thr-reg', unread: false }] } });
  equal(h.calls.codexAnnotateThread.length, 0); equal(controller.isThreadUnread('thr-pin'), true); equal(controller.isThreadUnread('thr-reg'), true);
  const pinRow = findRow('置顶会话'); const regRow = findRow('普通会话'); equal(pinRow?.querySelector('.rc-convo-dot')?.getAttribute('data-unread'), 'true');
  equal(regRow?.querySelector('.rc-convo-dot')?.getAttribute('data-unread'), 'true'); check(pinRow?.querySelector('.rc-pinned-badges .rc-proj-unread-badge'));
  check(regRow?.querySelector('.rc-convo-top .rc-proj-unread-badge')); const hReload = makeHarness(dom); equal(hReload.codexCtrl.isThreadUnread('thr-pin'), true);
  equal(hReload.codexCtrl.isThreadUnread('thr-reg'), true);
  controller.handleDelta({ kind: 'codex_summaries', data: { changed: [{ id: 'thr-pin', unread: false, readStateCleared: true }] } }); equal(controller.isThreadUnread('thr-pin'), false);
  await controller.selectThread('thr-reg'); equal(controller.isThreadUnread('thr-reg'), false); await controller.selectThread('thr-srv');
  equal(controller.isThreadUnread('thr-srv'), false); check(h.calls.codexAnnotateThread.some((c) => c.tid === 'thr-srv' && c.patch.unread === false)); h.state.mobileView = 'list';
  controller.handleDelta({ kind: 'codex_turn', data: { threadId: 'thr-run', phase: 'started', turn: { id: 't-keep', status: 'inProgress' } } });
  controller.handleDelta({ kind: 'codex_stream', data: { threadId: 'thr-run', turnId: 't-keep', itemId: 's-1', delta: '思考中' } });
  h.wsClient.codexListThreads = async () => ({ ok: true, threads: [{ id: 'thr-run', title: '长任务', projectId: 'cproj-1', status: 'IDLE', isRunning: false, turnActive: false }] });
  await controller.refreshAll(); const afterList = codex.threads.find((t) => t.id === 'thr-run'); equal(afterList?.status, 'RUNNING');
  equal(afterList?.turnActive, true); equal(findRow('长任务')?.querySelector('.rc-convo-dot')?.getAttribute('data-running'), 'true');
  controller.handleDelta({ kind: 'codex_summaries', data: { changed: [{ id: 'thr-run', status: 'idle', turnActive: false, isRunning: false }] } });
  equal(codex.threads.find((t) => t.id === 'thr-run')?.status, 'RUNNING');
  controller.handleDelta({ kind: 'codex_summaries', data: { changed: [{ id: 'thr-run', status: 'idle', turnActive: false, justCompleted: true }] } });
  equal(codex.threads.find((t) => t.id === 'thr-run')?.turnActive, false); equal(controller.isThreadUnread('thr-run'), true);
  controller.handleDelta({ kind: 'codex_summaries', data: { changed: [{ id: 'thr-run', status: 'RUNNING', turnActive: true, isRunning: true, unread: true }] } });
  equal(controller.isThreadUnread('thr-run'), false); codex.queuesByThread['thr-run'] = [{ id: 'q-1', text: 'next prompt' }];
  controller.handleDelta({ kind: 'codex_turn', data: { threadId: 'thr-run', phase: 'completed', status: 'completed', queueContinuing: true } });
  equal(controller.isThreadUnread('thr-run'), false); codex.queuesByThread['thr-run'] = [];
  controller.handleDelta({ kind: 'codex_turn', data: { threadId: 'thr-run', phase: 'completed', status: 'completed' } }); equal(controller.isThreadUnread('thr-run'), true);
  codex.inbox.items = [{ id: 'req-w1', threadId: 'thr-run', state: 'pending', kind: 'approval', summary: 'Approve cmd' }]; equal(controller.isThreadUnread('thr-run'), false);
  codex.inbox.items = [];
  h.wsClient.codexListThreads = async () => ({ ok: true, hostAttached: true, threads: [{ id: 'thr-run', title: '长任务', projectId: 'cproj-1', status: 'IDLE', isRunning: false, turnActive: false, unread: false }] });
  await controller.refreshAll(); equal(controller.isThreadUnread('thr-run'), false);
});

test('refreshSnapshot merges res.inboxItems without wiping other threads, renders inline card & updates badge', async t => {
  const h = makeHarness(mountPwa(t)); const { state: { codex }, refs } = h; h.state.activeEngine = 'codex';
  await h.codexCtrl.refreshAll();
  mergeCodexInboxDelta(codex, { ok: true, items: [{ id: 'req-other', requestId: 'req-other', threadId: 'thr-other', method: 'item/commandExecution/requestApproval', state: 'pending', command: 'git status' }] });
  h.codexCtrl.renderDecisionInbox(); equal(refs.navApprovalsBadge.textContent, '1');
  h.wsClient.codexFetchSnapshot = async (tid) => ({
    ok: true, activeTurnId: 'turn-wait-1', thread: { id: tid, isRunning: true }, steps: [{ itemId: 'u-1', type: 'userMessage', content: [{ type: 'text', text: '需要确认操作' }] }], queue: [],
    inboxItems: [{
      id: 'req-thr1', requestId: 'req-thr1', threadId: tid, itemId: 'item-ask-1', method: 'item/tool/requestUserInput', state: 'pending',
      questions: [{ id: 'q1', header: '确认', question: '是否继续写入？', options: [{ label: '继续' }, { label: '取消' }] }]
    }]
  });
  codex.selectedThreadId = 'thr-1'; h.state.mobileView = 'detail'; await h.codexCtrl.refreshSnapshot('thr-1');
  const ids = (codex.inbox.items || []).map((it) => it.id).sort(); deepEqual(ids, ['req-other', 'req-thr1']); equal(codex.inbox.counts.total, 2);
  equal(refs.navApprovalsBadge.textContent, '2'); equal(refs.navApprovalsBadge.classList.contains('rc-hidden'), false); const inlineHost = query(refs.timeline, '.rc-codex-inline-host'); check(inlineHost);
  equal(inlineHost.classList.contains('rc-hidden'), false); check(inlineHost.textContent.includes('是否继续写入？')); check(inlineHost.textContent.includes('继续'));
});

test('handleResume() and onReconnected() always fetch Codex inbox (list + detail) and keep AGY untouched', async t => {
  const h = makeHarness(mountPwa(t)); const { codexCtrl: controller, state, calls } = h; state.activeEngine = 'agy';
  state.codex.selectedThreadId = 'thr-1'; equal(controller.handleResume(), false); equal(controller.onReconnected(), false);
  equal(calls.codexFetchInbox, 0); equal(calls.codexFetchSnapshot.length, 0); state.activeEngine = 'codex';
  state.wsStatus = 'connected'; state.mobileView = 'list';
  h.wsClient.codexFetchInbox = async () => {
    calls.codexFetchInbox += 1;
    return { ok: true, items: [{ id: 'req-bg-1', requestId: 'req-bg-1', threadId: 'thr-2', method: 'item/commandExecution/requestApproval', state: 'pending', command: 'npm test' }] };
  };
  await controller.handleResume(); equal(calls.codexFetchInbox, 1); equal(calls.codexFetchSnapshot.length, 0);
  equal(h.refs.navApprovalsBadge.textContent, '1'); state.mobileView = 'detail'; await controller.handleResume();
  equal(calls.codexFetchInbox, 2); deepEqual(calls.codexFetchSnapshot, ['thr-1']); await controller.onReconnected();
  equal(calls.codexFetchInbox, 3); deepEqual(calls.codexFetchSnapshot, ['thr-1', 'thr-1']); state.codex.selectedThreadId = '';
  await controller.onReconnected(); equal(calls.codexFetchInbox, 4); deepEqual(calls.codexFetchSnapshot, ['thr-1', 'thr-1']);
});

test('Codex project pins survive restart and desktop order changes without touching conversations or AGY', async t => {
  const h = makeHarness(mountPwa(t)); const c = h.state.codex, list = h.refs.sidebarList; h.state.activeEngine = 'codex';
  c.projects = ['a', 'b', 'c', 'd'].map((id, sidebarOrder) => ({ id, name: id, sidebarOrder }));
  c.threads = c.projects.map((p) => ({ id: 'thread-' + p.id, title: p.name, projectId: p.id, status: 'IDLE' }));
  c.threads.push({ id: 'pinned-chat', title: '置顶会话', projectId: 'a', pinned: true }); const order = () => Array.from(queryAll(list, '.rc-proj-menu-btn'), (b) => b.dataset.projectId);
  const toggle = (id, label) => {
    query(list, `[data-project-id="${id}"]`).click(); const action = query(document, '[data-project-action=pin]'); equal(action.textContent, label);
    action.click(); equal(h.refs.projectActions, null);
  };
  h.codexCtrl.renderSidebarList(); toggle('d', '项目置顶'); deepEqual(order(), ['d', 'a', 'b', 'c']);
  equal(query(h.refs.overviewPane, '.rc-ov-proj-name')?.textContent, 'd'); toggle('b', '项目置顶'); deepEqual(order(), ['b', 'd', 'a', 'c']);
  equal(queryAll(list, '.rc-proj-pin').length, 2); check(query(list, '.rc-pinned-section').textContent.includes('置顶会话')); deepEqual(c.projects.map((p) => p.id), ['a', 'b', 'c', 'd']);
  deepEqual([...createInitialCodexState().pinnedProjectIds].sort(), ['b', 'd']); equal(createInitialAppState().pinnedProjectIds.size, 0);
  c.projects.forEach((p) => { p.sidebarOrder = 3 - p.sidebarOrder; }); h.codexCtrl.renderSidebarList();
  deepEqual(order(), ['d', 'b', 'c', 'a']); toggle('b', '取消置顶'); toggle('d', '取消置顶');
  deepEqual(order(), ['d', 'c', 'b', 'a']); equal(createInitialCodexState().pinnedProjectIds.size, 0); equal(h.calls.codexSetProjectSidebarState.length, 0);
  equal(h.calls.codexAnnotateThread.length, 0);
});

test('mobile project actions close on Back and hand over one history entry to new chat', async t => {
  const dom = mountPwa(t); let history; const h = makeHarness(dom, { getMobileHistory: () => history });
  const { refs, state } = h; state.activeEngine = 'codex'; state.codex.hostAttached = true;
  state.codex.projects = [{ id: 'p1', name: '项目一' }]; state.codex.threads = [{ id: 't1', projectId: 'p1', title: '会话', status: 'IDLE' }];
  history = createMobileHistoryController({
    state, hasOpenModal: () => Boolean(refs.projectActions),
    onCloseModal: () => { if (refs.projectActions) refs.projectActions.close({ fromHistory: true }); else state.newChatOpen = false; }
  });
  history.bind(); const back = async () => { const done = new Promise((resolve) => window.addEventListener('popstate', resolve, { once: true })); window.history.back(); await done; };
  h.codexCtrl.renderSidebarList(); const open = () => query(refs.sidebarList, '.rc-proj-menu-btn').click(); open();
  equal(window.history.state.rcView, 'modal'); await back(); equal(refs.projectActions, null);
  equal(window.history.state.rcView, 'list'); open(); const length = window.history.length;
  query(document, '[data-project-action=new-chat]').click(); equal(state.newChatOpen, true); equal(window.history.length, length);
  await back(); equal(state.newChatOpen, false); equal(window.history.state.rcView, 'list');
});

test('Codex project actions open new-chat with the current project path and update on switch', async t => {
  const h = makeHarness(mountPwa(t)); const { refs, state } = h; state.activeEngine = 'codex';
  state.codex.hostAttached = true;
  state.codex.projects = [
    { id: 'cp-1', name: 'agy-studio', rootPath: 'C:\\soft\\projects\\agy-studio', shortPath: 'C:\\soft\\projects\\agy-studio' },
    { id: 'cp-2', name: 'sample-app', rootPath: 'C:\\soft\\projects\\sample-app', shortPath: 'C:\\soft\\projects\\sample-app' }
  ];
  state.codex.threads = [
    { id: 'thr-cp-1', title: '线程1', projectId: 'cp-1', projectName: 'agy-studio', status: 'IDLE', stepCount: 1, lastModifiedTime: 1700000010000 },
    { id: 'thr-cp-2', title: '线程2', projectId: 'cp-2', projectName: 'sample-app', status: 'IDLE', stepCount: 1, lastModifiedTime: 1700000009000 }
  ];
  h.codexCtrl.renderSidebarList(); const menuBtns = queryAll(refs.sidebarList, '.rc-proj-menu-btn'); equal(menuBtns.length, 2);
  menuBtns[0].click(); const actions = queryAll(document, '[data-project-action]'); deepEqual(Array.from(actions, (a) => a.textContent), ['新会话', '项目置顶']);
  actions[0].click(); equal(query(document, '.rc-project-actions'), null); const pathRow = query(refs.newChatModal, '[data-role="new-chat-project-path"]');
  const pathText = query(refs.newChatModal, '.rc-modal-proj-path-text'); const selectEl = query(refs.newChatModal, 'select.rc-select');
  equal(refs.newChatModal.classList.contains('rc-hidden'), false); equal(pathRow?.classList.contains('rc-hidden'), false); equal(pathText?.textContent, 'C:\\soft\\projects\\agy-studio');
  selectEl.value = 'cp-2'; selectEl.dispatchEvent(new window.Event('change', { bubbles: true })); equal(pathText?.textContent, 'C:\\soft\\projects\\sample-app');
});

test('stale Codex activeTurnId (>15s without live stream) clears on refresh, codex_summaries idle, handleResume & onReconnected', async t => {
  const h = makeHarness(mountPwa(t)); const { state: { codex }, codexCtrl: controller, calls } = h; controller.switchEngine('codex');
  await controller.refreshAll(); const staleAt = Date.now() - 30_000;
  codex.threads = [{
    id: 'thr-sub', title: '启动一个aubagent，让它写...', projectId: 'cproj-1', projectName: 'CodexApp', status: 'RUNNING', isRunning: true, turnActive: true, activeTurnId: 'turn-stale-1',
    stepCount: 15, lastModifiedTime: staleAt
  }];
  codex.snapshots['thr-sub'] = { threadId: 'thr-sub', hydrated: true, steps: [], turns: [], activeTurnId: 'turn-stale-1', turnActive: true, status: 'RUNNING', hasMore: false, backwardsCursor: null, source: 'codex' };
  codex.streams['thr-sub'] = { activeTurnId: 'turn-stale-1', status: 'RUNNING', updatedAt: staleAt, itemsById: Object.create(null), order: [] };
  h.wsClient.codexListThreads = async () => {
    calls.codexListThreads += 1;
    return {
      ok: true, hostAttached: true, projects: [{ id: 'cproj-1', name: 'CodexApp', rootPath: 'C:/repo/codex-app' }],
      threads: [{
        id: 'thr-sub', title: '启动一个aubagent，让它写...', projectId: 'cproj-1', projectName: 'CodexApp', status: 'idle', isRunning: false, turnActive: false, activeTurnId: null, stepCount: 15,
        lastModifiedTime: staleAt
      }]
    };
  };
  await controller.refreshAll(); const afterRefresh = codex.threads.find((t) => t.id === 'thr-sub'); equal(afterRefresh?.isRunning, false);
  equal(afterRefresh?.turnActive, false); equal(afterRefresh?.activeTurnId, ''); equal(codex.snapshots['thr-sub'].turnActive, false);
  equal(codex.snapshots['thr-sub'].activeTurnId, ''); equal(codex.streams['thr-sub'].status, 'idle');
  const row = Array.from(queryAll(h.refs.sidebarList, '.rc-convo-item')).find((el) => el.textContent.includes('aubagent'));
  equal(row?.querySelector('.rc-convo-dot')?.getAttribute('data-running'), 'false');
  codex.threads[0] = { ...afterRefresh, status: 'RUNNING', isRunning: true, turnActive: true, activeTurnId: 'turn-stale-2' };
  codex.streams['thr-sub'] = { activeTurnId: 'turn-stale-2', status: 'RUNNING', updatedAt: staleAt, itemsById: Object.create(null), order: [] };
  controller.handleDelta({ kind: 'codex_summaries', data: { changed: [{ id: 'thr-sub', status: 'idle', isRunning: false, turnActive: false, activeTurnId: null }] } });
  equal(codex.threads[0].turnActive, false); h.state.mobileView = 'list';
  codex.threads[0] = { ...afterRefresh, status: 'RUNNING', isRunning: true, turnActive: true, activeTurnId: 'turn-stale-3' }; const listBeforeResume = calls.codexListThreads;
  await controller.handleResume(); check(calls.codexListThreads > listBeforeResume); equal(codex.threads[0].turnActive, false);
  codex.threads[0] = { ...afterRefresh, status: 'RUNNING', isRunning: true, turnActive: true, activeTurnId: 'turn-stale-4' }; const listBeforeReconn = calls.codexListThreads;
  await controller.onReconnected(); check(calls.codexListThreads > listBeforeReconn); equal(codex.threads[0].turnActive, false);
});

test('Codex sidebar hides + 新建项目 button even when online with steer role while preserving per-project + new chat', async t => {
  const h = makeHarness(mountPwa(t)); h.codexCtrl.switchEngine('codex'); await delay(25);
  equal(query(h.refs.sidebarList, '.rc-sec-action-btn'), null); check(query(h.refs.sidebarList, '.rc-proj-menu-btn'));
});
