import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createWorkspaceShellDom } from '../remote/pwa/src/workspace-shell.mjs';
import { createCodexController, createInitialCodexState } from '../remote/pwa/src/codex-controller.mjs';
import { applyCodexItemEvent, applyCodexSnapshot, loadCodexSidebarCache, saveCodexSidebarCache } from '../remote/pwa/src/codex-store.mjs';
import { renderCodexRequestCard } from '../remote/pwa/src/codex-inbox-card.mjs';
import { createMobileHistoryController } from '../remote/pwa/src/mobile-enhancements.mjs';
import { renderDetailTimeline } from '../remote/pwa/src/timeline-view.mjs';
import { createViewerController } from '../remote/pwa/src/viewer-drawer.mjs';
import { createTapSessionController } from '../remote/pwa/src/tap-session.mjs';
import { createRemoteWsClient } from '../remote/pwa/src/ws-client.mjs';
import { withDom, REPO_ROOT, makeHarness } from './codex-pwa-fixtures.mjs';

test('15. ws-client onDeltasReconnect -> tapSession onCodexReconnected -> codexCtrl.onReconnected() re-syncs inbox & snapshot after deltas replay', async () => {
  await withDom(async (dom) => {
    const prevFetch = globalThis.fetch;
    const prevWs = globalThis.WebSocket;
    let tapSession = null;
    try {
      const kp = await globalThis.crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
      const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'remote', 'pwa', 'src', 'app.mjs'), 'utf8');
      assert.ok(appSrc.includes('onCodexReconnected: () => codexCtrl.onReconnected?.()'));

      let sockSeq = 0;
      let activeSock = null;
      const sentFrames = [];
      let reconnectReplayedBeforeInboxSync = null;

      const state = {
        identity: { deviceId: 'dev-reconn-1', privateKey: kp.privateKey, role: 'steer', deviceName: 'Phone' },
        wsStatus: 'disconnected',
        wsDetail: '',
        wsRttMs: null,
        hostAttached: false,
        globalPreset: 'SAFE',
        conversations: [],
        snapshots: new Map(),
        streams: new Map(),
        inboxData: { ok: true, items: [] },
        selectedId: null,
        selectedProjectId: '',
        filter: 'all',
        searchQuery: '',
        sidebarGroupBy: 'project',
        mobileTab: 'chats',
        mobileView: 'detail',
        moreMenuOpen: false,
        inboxOpen: false,
        modelPopoverOpen: false,
        contextPopoverOpen: false,
        newChatOpen: false,
        newChatProjectId: '',
        newChatPrompt: '',
        newChatBusy: false,
        newChatError: '',
        viewer: { open: false, tab: 'artifacts', cascadeId: '', docs: [], selectedDocName: '', git: {}, receipt: null },
        composerFooterVis: { showModel: true, showContext: true, showAttach: true },
        actionError: '',
        actionNotice: '',
        activeEngine: 'codex',
        codex: createInitialCodexState(),
      };

      const rootEl = dom.window.document.getElementById('root');
      let codexCtrl = null;
      const noop = () => {};
      const renderWorkspace = () => {
        codexCtrl.renderTopStatus();
        codexCtrl.renderOverview();
        codexCtrl.renderFilterChips();
        codexCtrl.renderSidebarList();
        codexCtrl.renderTimeline();
        codexCtrl.renderDecisionInbox();
      };
      const refs = createWorkspaceShellDom({
        rootEl,
        state,
        layoutButtonLabel: () => '自动',
        handlers: {},
      });

      class FakeWs {
        static OPEN = 1;
        static CONNECTING = 0;
        static CLOSING = 2;
        static CLOSED = 3;
        constructor() {
          this.id = ++sockSeq;
          this.readyState = 1;
          this.listeners = new Map();
          activeSock = this;
          queueMicrotask(() => this.emit('open', {}));
        }
        addEventListener(type, fn) {
          if (!this.listeners.has(type)) this.listeners.set(type, new Set());
          this.listeners.get(type).add(fn);
        }
        emit(type, ev) {
          for (const fn of this.listeners.get(type) || []) fn(ev);
        }
        send(raw) {
          const msg = JSON.parse(raw);
          sentFrames.push({ sockId: this.id, ...msg });
          if (msg.type === 'hello') {
            if (this.id === 1) {
              queueMicrotask(() => this.emit('message', {
                data: JSON.stringify({ type: 'welcome', epoch: 'ep-reconn', seq: 1, health: { hostAttached: true } }),
              }));
            } else {
              queueMicrotask(() => this.emit('message', {
                data: JSON.stringify({
                  type: 'deltas',
                  epoch: 'ep-reconn',
                  seq: 2,
                  items: [
                    {
                      seq: 2,
                      kind: 'codex_turn',
                      data: { threadId: 'thr-1', phase: 'started', turn: { id: 'turn-reconn', status: 'inProgress' } },
                    },
                  ],
                }),
              }));
            }
          } else if (msg.type === 'req') {
            let result = { ok: true };
            if (msg.method === 'codex.ensureStarted') {
              result = { hostAttached: true, connected: true, state: 'ready' };
            } else if (msg.method === 'codex.projects.list') {
              result = { ok: true, projects: [{ id: 'cproj-1', name: 'CodexApp', rootPath: 'C:/repo/codex-app' }] };
            } else if (msg.method === 'codex.threads.list') {
              result = {
                ok: true,
                projects: [{ id: 'cproj-1', name: 'CodexApp', rootPath: 'C:/repo/codex-app' }],
                threads: [{ id: 'thr-1', title: 'WiFi 切换恢复线程', projectId: 'cproj-1', projectName: 'CodexApp', status: 'IDLE' }],
              };
            } else if (msg.method === 'codex.models.list') {
              result = { ok: true, models: [] };
            } else if (msg.method === 'codex.overview') {
              result = { ok: true, status: { hostAttached: true, state: 'ready' }, projects: [] };
            } else if (msg.method === 'codex.inbox.list') {
              if (this.id === 2) {
                reconnectReplayedBeforeInboxSync = Boolean(state.codex.threads.find((t) => t.id === 'thr-1')?.turnActive);
              }
              result = this.id === 1
                ? { ok: true, items: [] }
                : {
                    ok: true,
                    items: [
                      {
                        id: 'req-reconn-1',
                        requestId: 'req-reconn-1',
                        threadId: 'thr-1',
                        method: 'item/commandExecution/requestApproval',
                        state: 'pending',
                        command: 'npm run build:remote',
                      },
                    ],
                  };
            } else if (msg.method === 'codex.thread.snapshot') {
              result = {
                ok: true,
                activeTurnId: 'turn-reconn',
                thread: { id: 'thr-1', isRunning: true },
                steps: [{ itemId: 'u-reconn', type: 'userMessage', content: [{ type: 'text', text: '重连恢复' }] }],
                queue: [],
              };
            }
            queueMicrotask(() => this.emit('message', {
              data: JSON.stringify({ type: 'res', reqId: msg.reqId, ok: true, result }),
            }));
          }
        }
        close(code = 1000, reason = 'closed') {
          this.readyState = 3;
          this.emit('close', { code, reason });
        }
      }

      globalThis.WebSocket = FakeWs;
      globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        url: 'http://localhost/api/auth/challenge',
        headers: { get: () => 'application/json' },
        json: async () => ({ ok: true, nonce: `nonce-${sockSeq + 1}` }),
      });

      codexCtrl = createCodexController({
        state,
        getRefs: () => refs,
        getWsClient: () => tapSession.getWsClient(),
        canSteer: () => true,
        getLayoutMode: () => 'mobile',
        applyLayoutAttrs: noop,
        getMobileHistory: () => null,
        getViewerCtrl: () => null,
        getConvoActionSheet: () => ({ open() {}, close() {} }),
        setActionNotice: (m) => { state.actionNotice = m; },
        renderWorkspace,
        renderMoreMenu: noop,
      });

      tapSession = createTapSessionController({
        state,
        alertManager: { observeConversations: noop, markRead: noop, isEnabled: () => false, isIncludeProjectEnabled: () => false, getUnreadIds: () => [] },
        mobileHistory: { bind: noop, enterDetail: noop },
        getWorkspaceRefs: () => refs,
        getResolvedLayoutMode: () => 'mobile',
        ensureGlobalUiListeners: noop,
        updateGlobalPreset: noop,
        setActionNotice: (m) => { state.actionNotice = m; },
        resetCancelConfirm: noop,
        refreshModels: noop,
        refreshDecisionInbox: noop,
        renderWorkspace,
        renderTopStatus: noop,
        renderStudioPanels: noop,
        renderFilterChips: noop,
        renderSidebarProjectsBar: noop,
        renderSidebarList: noop,
        renderDetailTimeline: noop,
        renderDecisionInbox: noop,
        renderMoreMenu: noop,
        syncComposerControls: noop,
        getActiveEngine: () => state.activeEngine,
        onCodexDelta: (d) => codexCtrl.handleDelta(d),
        onCodexConnected: () => codexCtrl.onConnected(),
        onCodexReconnected: () => codexCtrl.onReconnected?.(),
        onRefreshCodex: () => codexCtrl.refreshAll(),
      });

      tapSession.startWorkspaceSession();
      for (let i = 0; i < 40 && !(sockSeq === 1 && state.wsStatus === 'connected' && state.codex.threads.length > 0); i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(state.codex.threads[0]?.id, 'thr-1');
      state.codex.selectedThreadId = 'thr-1';

      // Simulate mobile WiFi -> 5G drop and immediate reconnect via incremental `deltas`
      activeSock.close(4000, 'network_switch');
      tapSession.getWsClient().reconnectNow();
      for (let i = 0; i < 50 && !sentFrames.some((f) => f.sockId === 2 && f.method === 'codex.thread.snapshot'); i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      await new Promise((r) => setTimeout(r, 20));

      const sock2Hello = sentFrames.find((f) => f.sockId === 2 && f.type === 'hello');
      assert.equal(sock2Hello?.lastEpoch, 'ep-reconn');
      assert.equal(sock2Hello?.lastSeq, 1);
      assert.equal(reconnectReplayedBeforeInboxSync, true, 'onDeltasReconnect must fire AFTER replaying msg.items');
      assert.ok(sentFrames.some((f) => f.sockId === 2 && f.method === 'codex.inbox.list'));
      assert.ok(sentFrames.some((f) => f.sockId === 2 && f.method === 'codex.thread.snapshot' && f.params?.threadId === 'thr-1'));
      assert.equal(refs.inboxToggleBadge.textContent, '1');
      assert.ok(refs.timeline.querySelector('.rc-codex-inline-host')?.textContent.includes('npm run build:remote'));
    } finally {
      tapSession?.dispose?.();
      globalThis.fetch = prevFetch;
      globalThis.WebSocket = prevWs;
    }
  });
});

test('Codex mobile inserts desktop threads once, preserving them across a stale page and rename', async () => {
  await withDom(async dom => {
    const h = makeHarness(dom, { layoutMode: 'mobile' });
    h.state.activeEngine = 'codex';
    h.state.wsStatus = 'connected';
    h.state.sidebarGroupBy = 'project';
    let finish;
    const original = h.wsClient.codexListThreads;
    const page = await original();
    h.wsClient.codexListThreads = async ({ cursor }) => cursor
      ? new Promise(resolve => { finish = resolve; }) : { ...page, nextCursor: 'older' };
    await h.codexCtrl.onConnected();
    const push = (...changed) => h.codexCtrl.handleDelta({ kind: 'codex_summaries', data: { changed } });
    const chat = { id: 'fresh', title: 'New chat', projectId: 'cproj-1', status: 'IDLE' };
    push({ ...chat, id: 'hidden', ephemeral: true }, { ...chat, id: 'gone', archived: true }, chat);
    push(chat);
    push({ id: chat.id, title: 'Desktop control' });
    assert.ok(h.refs.sidebarList.textContent.includes('Desktop control'));
    finish({ threads: [{ ...chat, title: 'Stale' }, { ...chat, id: 'older', title: 'History' }] });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(h.state.codex.threads.map(t => t.id), ['fresh', 'thr-1', 'older']);
    assert.equal(loadCodexSidebarCache().threads[0].title, 'Desktop control');
    assert.ok(h.refs.sidebarList.textContent.includes('Desktop control'));
  });
});

test('Codex mobile fills missing threads on sparse events, sidebar changes and project expansion', async () => {
  await withDom(async dom => {
    const h = makeHarness(dom, { layoutMode: 'mobile' });
    h.state.activeEngine = 'codex';
    h.state.wsStatus = 'connected';
    h.state.sidebarGroupBy = 'project';
    await h.codexCtrl.onConnected();
    const old = h.state.codex.threads[0];
    let reads = 0;
    h.wsClient.codexListThreads = async () => {
      const id = 'new-' + (++reads);
      return { threads: [{ ...old, id, title: 'Remote ' + id }, { ...old, title: 'Stale' }] };
    };
    const wait = () => new Promise(resolve => setTimeout(resolve, 250));
    h.codexCtrl.handleDelta({ kind: 'codex_summaries', data: { changed: [{ id: 'new-1', title: 'Incomplete' }, { id: 'new-1', status: 'RUNNING' }] } });
    assert.equal(h.state.codex.threads.length, 1);
    await wait();
    assert.equal(reads, 1);
    assert.ok(h.refs.sidebarList.textContent.includes('Remote new-1'));
    const projects = h.state.codex.projects.map(p => ({ ...p, collapsed: false, firstThreadId: 'new-2' }));
    h.codexCtrl.handleDelta({ kind: 'codex_projects', data: { projects } });
    await wait();
    assert.ok(h.refs.sidebarList.textContent.includes('Remote new-2'));
    h.refs.sidebarList.querySelector('.rc-proj-group-head').click();
    h.refs.sidebarList.querySelector('.rc-proj-group-head').click();
    await wait();
    assert.equal(reads, 3);
    assert.ok(h.refs.sidebarList.textContent.includes('Remote new-3'));
    assert.deepEqual(h.state.codex.threads.map(t => t.id), ['new-3', 'new-2', 'new-1', old.id]);
    assert.equal(h.state.codex.threads.at(-1).title, old.title);
  });
});

test('Codex mobile refreshes empty desktop projects across connect, resume, refresh and reconnect', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom, { layoutMode: 'mobile' });
    h.state.activeEngine = 'codex';
    h.state.wsStatus = 'connected';
    h.state.sidebarGroupBy = 'project';
    const old = { id: 'cproj-1', name: 'CodexApp' };
    const empty = { id: 'empty', name: 'New Empty Project' };
    let reads = 0;
    h.wsClient.codexListProjects = async () => ({ ok: true, projects: ++reads % 2 ? [empty, old] : [old] });
    // Thread pages and overview keep returning the old catalog.
    for (const refresh of [h.codexCtrl.onConnected, h.codexCtrl.onReconnected, h.codexCtrl.refreshAll, h.codexCtrl.handleResume]) {
      const before = reads;
      await refresh();
      assert.equal(reads, before + 1);
      assert.equal(h.refs.sidebarList.textContent.includes(empty.name), reads % 2 === 1);
      assert.equal(loadCodexSidebarCache().projects.some(p => p.id === empty.id), reads % 2 === 1);
    }

    await h.codexCtrl.refreshOverview({ manual: true });
    assert.equal(reads, 5);
    assert.ok(h.refs.sidebarList.textContent.includes(empty.name));

    let finish;
    h.wsClient.codexListProjects = () => new Promise(resolve => { finish = resolve; });
    await h.codexCtrl.refreshAll();
    h.codexCtrl.handleDelta({ kind: 'codex_projects', data: { projects: [empty, old] } });
    finish({ ok: true, projects: [old] });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.ok(h.refs.sidebarList.textContent.includes(empty.name), 'late reply cannot erase desktop push');
  });
});

test('16. Codex sidebar syncs collapsed/visibleLimit/expandedMore/showMoreLabel/sidebarOrder & cold-open uses limit:6 + parallel watch + stale guard', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom, { layoutMode: 'desktop' });
    h.state.activeEngine = 'codex';
    h.state.wsStatus = 'connected';
    const mkT = (pid, i) => ({ id: `${pid}-t${i}`, title: `${pid} 会话 ${i}`, projectId: pid, status: 'IDLE', stepCount: 1, lastModifiedTime: 1700000100000 - i * 1000 });
    const projs1 = [
      { id: 'cp-b', name: 'BetaCodex', sidebarOrder: 2, collapsed: true, expandedMore: false, visibleLimit: 2, showMoreLabel: '展开显示' },
      { id: 'cp-a', name: 'AlphaCodex', sidebarOrder: 1, collapsed: false, expandedMore: false, visibleLimit: 2, showMoreLabel: '展开显示' },
    ];
    h.wsClient.codexListProjects = async () => ({ ok: true, projects: projs1 });
    h.wsClient.codexListThreads = async () => ({
      ok: true,
      projects: projs1,
      threads: [...Array.from({ length: 5 }, (_, i) => mkT('cp-a', i)), ...Array.from({ length: 3 }, (_, i) => mkT('cp-b', i))],
    });
    await h.codexCtrl.refreshAll();

    const getGrps = () => Array.from(h.refs.sidebarList.querySelectorAll('.rc-proj-group'));
    assert.deepEqual(getGrps().map((g) => g.querySelector('.rc-proj-group-name')?.textContent), ['AlphaCodex', 'BetaCodex'], 'must sort by desktop sidebarOrder');
    assert.equal(getGrps()[0].querySelectorAll('.rc-convo-item').length, 2, 'respects desktop visibleLimit:2');
    assert.equal(getGrps()[0].querySelector('.rc-proj-show-more')?.textContent, '展开显示（余下 3 条）');
    assert.equal(getGrps()[1].getAttribute('data-collapsed'), 'true');

    // Staged +10 expand -> 2 -> 12 shows all 5 without fake 收起; desktop hasShowLess:true enables 收起 -> resets to 5
    getGrps()[0].querySelector('.rc-proj-show-more').click();
    assert.equal(getGrps()[0].querySelectorAll('.rc-convo-item').length, 5);
    assert.equal(getGrps()[0].querySelector('.rc-proj-show-more'), null);
    h.codexCtrl.handleDelta({ kind: 'codex_projects', data: { projects: [projs1[0], { ...projs1[1], visibleLimit: undefined, hasShowMore: false, hasShowLess: true, expandedMore: true }] } });
    assert.equal(getGrps()[0].querySelector('.rc-proj-show-more')?.textContent, '收起');
    getGrps()[0].querySelector('.rc-proj-show-more').click();
    assert.equal(h.state.codex.visibleLimitByProject.get('cp-a'), 5);

    // Local expand on cp-b survives unchanged codex_projects delta, then syncs when desktop toggles
    getGrps()[1].querySelector('.rc-proj-group-head').click();
    assert.equal(h.state.codex.collapsedProjects.has('cp-b'), false);
    h.codexCtrl.handleDelta({ kind: 'codex_projects', data: { projects: projs1 } });
    assert.equal(h.state.codex.collapsedProjects.has('cp-b'), false);
    h.codexCtrl.handleDelta({ kind: 'codex_projects', data: { projects: [projs1[0], { ...projs1[1], collapsed: true, expandedMore: true }] } });
    assert.equal(h.state.codex.collapsedProjects.has('cp-a'), true);
    assert.equal(h.state.codex.expandedProjectGroups.has('cp-a'), true);

    // Cold-open adaptive limit:6 before async parallel watch, limit:15 on hydrated refresh, and stale-response guard
    const snapCalls = [];
    const deferred = {};
    h.wsClient.codexFetchSnapshot = (tid, opts) => {
      snapCalls.push({ tid, limit: opts?.limit, watchCountAtCall: h.calls.codexWatchThread.length });
      return new Promise((resolve) => { deferred[tid] = resolve; });
    };
    const pSlow = h.codexCtrl.selectThread('cp-a-t0');
    assert.equal(snapCalls[0].limit, 6);
    assert.equal(snapCalls[0].watchCountAtCall, 0, 'cold snapshot initiates before concurrent codexWatchThread');
    assert.deepEqual(h.calls.codexWatchThread, ['cp-a-t0'], 'codexWatchThread fires asynchronously without blocking on snapshot');
    const pFast = h.codexCtrl.selectThread('cp-a-t1');
    assert.equal(snapCalls[1].limit, 6);
    assert.deepEqual(h.calls.codexWatchThread, ['cp-a-t0', 'cp-a-t1']);
    deferred['cp-a-t1']({ ok: true, thread: { id: 'cp-a-t1', isRunning: false }, steps: [{ itemId: 'f-1', type: 'USER_INPUT', text: 'fast msg' }] });
    await pFast;
    assert.equal(h.state.codex.loadingSnapshot, false);
    assert.equal(h.state.codex.snapshots['cp-a-t1']?.hydrated, true);
    deferred['cp-a-t0']({ ok: true, thread: { id: 'cp-a-t0', isRunning: false }, steps: [{ itemId: 's-1', type: 'USER_INPUT', text: 'stale msg' }] });
    await pSlow;
    assert.equal(h.state.codex.snapshots['cp-a-t0'], undefined, 'stale snapshot response must be ignored');

    const pWarm = h.codexCtrl.refreshSnapshot('cp-a-t1');
    assert.equal(snapCalls[2].limit, 15, 'hydrated thread refreshes with limit:15');
    deferred['cp-a-t1']({ ok: true, thread: { id: 'cp-a-t1', isRunning: false }, steps: [{ itemId: 'f-1', type: 'USER_INPUT', text: 'fast msg' }] });
    await pWarm;
  });
});

test('20. Mobile detail refreshSnapshot skips hidden sidebar re-render (syncViews tc/itc only) while updating timeline, composer & badges', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom, { layoutMode: 'mobile' });
    h.state.activeEngine = 'codex';
    h.state.wsStatus = 'connected';
    await h.codexCtrl.refreshAll();

    // Enter mobile detail view via selectThread; remember sidebar DOM child after initial renderWorkspace
    await h.codexCtrl.selectThread('thr-1');
    assert.equal(h.state.mobileView, 'detail');
    const sidebarChildBefore = h.refs.sidebarList.firstElementChild;
    assert.ok(sidebarChildBefore, 'sidebar list rendered initially');

    // Refresh snapshot without inbox changes -> must NOT rebuild sidebar DOM (syncViews('tc') only)
    h.wsClient.codexFetchSnapshot = async (tid) => ({
      ok: true,
      source: 'cdp',
      activeTurnId: '',
      thread: { id: tid, isRunning: false, title: 'Updated Title In Background' },
      steps: [
        { itemId: 'u-m1', type: 'userMessage', content: [{ type: 'text', text: 'Mobile msg 1' }] },
        { itemId: 'a-m1', type: 'agentMessage', text: 'Mobile reply 1' },
      ],
      queue: [],
      inboxItems: [],
    });
    await h.codexCtrl.refreshSnapshot('thr-1');
    assert.equal(h.refs.sidebarList.firstElementChild, sidebarChildBefore, 'mobile detail snapshot without inbox change must skip sidebar re-render');
    assert.ok(h.refs.timeline.textContent.includes('Mobile reply 1'));

    // Refresh snapshot WITH new pending inboxItem -> updates badge & inline card (syncViews('itc')), STILL skips sidebar DOM rebuild
    h.wsClient.codexFetchSnapshot = async (tid) => ({
      ok: true,
      source: 'cdp',
      activeTurnId: 'turn-ask',
      thread: { id: tid, isRunning: true },
      steps: [{ itemId: 'u-m1', type: 'userMessage', content: [{ type: 'text', text: 'Mobile msg 1' }] }],
      queue: [],
      inboxItems: [{ id: 'req-m1', requestId: 'req-m1', threadId: tid, itemId: 'cmd-m1', method: 'item/commandExecution/requestApproval', state: 'pending', command: 'echo ok' }],
    });
    await h.codexCtrl.refreshSnapshot('thr-1');
    assert.equal(h.refs.sidebarList.firstElementChild, sidebarChildBefore, 'mobile detail snapshot with inbox change must still skip sidebar re-render');
    assert.equal(h.refs.inboxToggleBadge.textContent, '1');
    assert.equal(h.refs.navApprovalsBadge.textContent, '1');
    assert.ok(h.refs.timeline.querySelector('.rc-codex-inline-host')?.textContent.includes('echo ok'));
  });
});

test('17. loadCodexSidebarCache enforces <=16KB cap and gives 0ms instant sidebar render; refreshAll renders page 1 immediately without blocking on codexEnsureStarted/aux/page2', async () => {
  await withDom(async (dom) => {
    // 1. Store cache enforces <= 16KB, caps at 40 non-archived threads, and safely handles corrupt JSON
    const hugeThreads = Array.from({ length: 60 }, (_, i) => ({
      id: `thr-big-${i}`,
      title: `会话 ${i} ` + 'A'.repeat(160),
      preview: 'P'.repeat(400),
      projectId: 'cp-cache',
      projectName: 'CacheProj',
      status: 'IDLE',
      archived: i === 0,
      lastModifiedTime: 1700000000000 + i,
      extraBlob: 'X'.repeat(2000),
    }));
    const saved = saveCodexSidebarCache(
      [{ id: 'cp-cache', name: 'CacheProj', rootPath: 'C:/repo/cache', shortPath: 'repo/cache', position: 0, extra: 'ignore' }],
      hugeThreads
    );
    const rawCache = dom.window.localStorage.getItem('rc:codexSidebarCache') || '';
    assert.ok(Buffer.byteLength(rawCache, 'utf8') <= 16 * 1024, `sidebar cache must be <= 16KB (got ${Buffer.byteLength(rawCache, 'utf8')})`);
    assert.ok(saved.threads.length <= 40 && saved.threads.length > 0);
    assert.equal(saved.threads.some((t) => t.id === 'thr-big-0'), false, 'archived thread must not be cached');

    dom.window.localStorage.setItem('rc:codexSidebarCache', '{bad-json');
    assert.deepEqual(loadCodexSidebarCache(), { projects: [], threads: [] });

    // 2. Seed lightweight cache -> createInitialCodexState & switchEngine('codex') render 0ms synchronously even while RPCs hang
    saveCodexSidebarCache(
      [{ id: 'cp-cache', name: '秒开缓存项目', rootPath: 'C:/repo/cache', shortPath: 'repo/cache', position: 0 }],
      [{ id: 'thr-cached-1', title: '0ms秒开缓存会话', preview: 'cached preview', projectId: 'cp-cache', projectName: '秒开缓存项目', status: 'IDLE', stepCount: 5, lastModifiedTime: 1700000010000 }]
    );
    const h = makeHarness(dom, { layoutMode: 'desktop' });
    assert.equal(h.state.codex.threads[0]?.id, 'thr-cached-1');

    // Clear in-memory threads to verify switchEngine('codex') also populates from loadCodexSidebarCache when empty
    h.state.codex.projects = [];
    h.state.codex.threads = [];
    let resolvePage1 = null;
    let resolvePage2 = null;
    h.wsClient.codexEnsureStarted = () => { h.calls.codexEnsureStarted += 1; return new Promise(() => {}); };
    h.wsClient.codexFetchModels = () => new Promise(() => {});
    h.wsClient.codexFetchInbox = () => new Promise(() => {});
    h.wsClient.codexFetchOverview = () => new Promise(() => {});
    h.wsClient.codexListThreads = ({ cursor }) => new Promise((resolve) => {
      h.calls.codexListThreads += 1;
      if (!cursor) resolvePage1 = resolve;
      else resolvePage2 = resolve;
    });

    h.codexCtrl.switchEngine('codex');
    // 0ms synchronous render from localStorage cache BEFORE any RPC resolves!
    assert.ok(h.refs.sidebarList.textContent.includes('秒开缓存项目'));
    assert.ok(h.refs.sidebarList.textContent.includes('0ms秒开缓存会话'));
    assert.equal(h.calls.codexEnsureStarted, 0, 'refreshAll must not call or block on codexEnsureStarted');
    assert.ok(resolvePage1, 'refreshAll must dispatch page 1 codexListThreads immediately');

    // 3. Verify refreshAll() renders page 1 immediately while page 2 + overview/models/inbox stay pending
    const pRefresh = h.codexCtrl.refreshAll();
    assert.equal(h.calls.codexEnsureStarted, 0);
    resolvePage1({
      ok: true,
      hostAttached: true,
      status: { hostAttached: true, connected: true, state: 'ready', cdpPort: 39252, windowTitle: 'Codex' },
      projects: [{ id: 'cp-live', name: '实时首屏项目', rootPath: 'C:/repo/live', shortPath: 'repo/live', position: 0 }],
      threads: [{ id: 'thr-live-1', title: '首屏第一页实时会话', projectId: 'cp-live', projectName: '实时首屏项目', status: 'IDLE', stepCount: 9, lastModifiedTime: 1700000020000 }],
      nextCursor: 'page-2',
    });

    const ok = await pRefresh;
    assert.equal(ok, true);
    assert.equal(h.refs.hostPill.textContent, 'CDP');
    assert.ok(h.refs.sidebarList.textContent.includes('实时首屏项目'));
    assert.ok(h.refs.sidebarList.textContent.includes('首屏第一页实时会话'));
    assert.equal(loadCodexSidebarCache().threads[0]?.id, 'thr-live-1');

    // Resolve background page 2 -> merges & updates cache/UI without blocking first screen
    assert.ok(resolvePage2, 'nextCursor must trigger background page 2 fetch');
    resolvePage2({
      ok: true,
      hostAttached: true,
      projects: [{ id: 'cp-live', name: '实时首屏项目', rootPath: 'C:/repo/live', shortPath: 'repo/live', position: 0 }],
      threads: [{ id: 'thr-live-2', title: '后台第二页增量会话', projectId: 'cp-live', projectName: '实时首屏项目', status: 'IDLE', stepCount: 3, lastModifiedTime: 1700000015000 }],
      nextCursor: null,
    });
    for (let i = 0; i < 20 && !h.refs.sidebarList.textContent.includes('后台第二页增量会话'); i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(h.refs.sidebarList.textContent.includes('后台第二页增量会话'));
    assert.equal(loadCodexSidebarCache().threads.length, 2);
  });
});

test('18. Codex PWA bidirectional collapse/expandMore sends codexSetProjectSidebarState & anti-bounce ignores stale codex_projects deltas', async () => {
  const crypto = await import('node:crypto');
  await withDom(async (dom) => {
    // 1. Verify ws-client.codexSetProjectSidebarState sends codex.project.state over WebSocket
    const prevWs = globalThis.WebSocket, prevFetch = globalThis.fetch;
    let realWsClient = null;
    try {
      const kp = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
      const sentFrames = [];
      class FakeWs {
        static OPEN = 1;
        static CONNECTING = 0;
        static CLOSING = 2;
        static CLOSED = 3;
        constructor() {
          this.readyState = 1;
          this.listeners = new Map();
          queueMicrotask(() => this.emit('open', {}));
        }
        addEventListener(t, fn) { if (!this.listeners.has(t)) this.listeners.set(t, new Set()); this.listeners.get(t).add(fn); }
        removeEventListener(t, fn) { this.listeners.get(t)?.delete(fn); }
        emit(t, ev) { for (const fn of this.listeners.get(t) || []) fn(ev); }
        send(raw) {
          const msg = JSON.parse(raw);
          sentFrames.push(msg);
          if (msg.type === 'hello') {
            queueMicrotask(() => this.emit('message', { data: JSON.stringify({ type: 'welcome', epoch: 'ep-cx', seq: 1, deviceRole: 'steer', health: { ok: true, hostAttached: true }, conversations: [] }) }));
          } else if (msg.type === 'req' && msg.method === 'codex.project.state') {
            queueMicrotask(() => this.emit('message', { data: JSON.stringify({ type: 'res', reqId: msg.reqId, ok: true, result: { ok: true, ...msg.params } }) }));
          }
        }
        close() { this.readyState = 3; }
      }
      globalThis.WebSocket = FakeWs;
      globalThis.fetch = async () => ({
        ok: true, status: 200, url: 'http://localhost/api/auth/challenge',
        headers: { get: () => 'application/json' },
        json: async () => ({ ok: true, nonce: 'nonce-cx-1' }),
      });
      let ready = false;
      realWsClient = createRemoteWsClient({ deviceId: 'dev-cx-1', privateKey: kp.privateKey }, { onWelcome: () => { ready = true; } });
      for (let i = 0; i < 40 && !ready; i += 1) await new Promise((r) => setTimeout(r, 10));
      assert.equal(ready, true);

      await realWsClient.codexSetProjectSidebarState({ projectId: 'cp-b', projectLabel: 'BetaCodex', collapsed: false });
      await realWsClient.codexSetProjectSidebarState({ projectId: 'cp-a', projectLabel: 'AlphaCodex', expandedMore: true });
      const reqs = sentFrames.filter((f) => f.type === 'req' && f.method === 'codex.project.state');
      assert.equal(reqs.length, 2);
      assert.deepEqual(reqs[0].params, { projectId: 'cp-b', projectLabel: 'BetaCodex', collapsed: false });
      assert.deepEqual(reqs[1].params, { projectId: 'cp-a', projectLabel: 'AlphaCodex', expandedMore: true });
      await assert.rejects(() => realWsClient.codexSetProjectSidebarState({ projectId: '', projectLabel: '', collapsed: true }), /invalid_project_id/);
      await assert.rejects(() => realWsClient.codexSetProjectSidebarState({ projectId: 'cp-a' }), /invalid_project_state/);
    } finally {
      realWsClient?.dispose?.();
      globalThis.WebSocket = prevWs;
      globalThis.fetch = prevFetch;
    }

    // 2. Verify codexCtrl collapse/expandMore toggles send codexSetProjectSidebarState & guard against stale codex_projects deltas
    const h = makeHarness(dom, { layoutMode: 'desktop' });
    h.state.activeEngine = 'codex';
    h.state.wsStatus = 'connected';
    const mkT = (pid, i) => ({ id: `${pid}-t${i}`, title: `${pid} 会话 ${i}`, projectId: pid, status: 'IDLE', stepCount: 1, lastModifiedTime: 1700000100000 - i * 1000 });
    const projs1 = [
      { id: 'cp-a', name: 'AlphaCodex', sidebarOrder: 1, collapsed: false, expandedMore: false, visibleLimit: 2, showMoreLabel: '展开显示' },
      { id: 'cp-b', name: 'BetaCodex', sidebarOrder: 2, collapsed: true, expandedMore: false, visibleLimit: 2, showMoreLabel: '展开显示' },
    ];
    h.wsClient.codexListProjects = async () => ({ ok: true, projects: projs1 });
    h.wsClient.codexListThreads = async () => ({
      ok: true,
      projects: projs1,
      threads: [...Array.from({ length: 4 }, (_, i) => mkT('cp-a', i)), ...Array.from({ length: 3 }, (_, i) => mkT('cp-b', i))],
    });
    await h.codexCtrl.refreshAll();

    const getGrps = () => Array.from(h.refs.sidebarList.querySelectorAll('.rc-proj-group'));
    assert.equal(getGrps()[1].getAttribute('data-collapsed'), 'true');

    // Expand collapsed BetaCodex -> sends codexSetProjectSidebarState
    getGrps()[1].querySelector('.rc-proj-group-head').click();
    assert.equal(h.state.codex.collapsedProjects.has('cp-b'), false);
    assert.deepEqual(h.calls.codexSetProjectSidebarState.at(-1), { projectId: 'cp-b', projectLabel: 'BetaCodex', collapsed: false });

    // Stale pre-click delta (collapsed:true) must NOT bounce cp-b back to collapsed
    h.codexCtrl.handleDelta({ kind: 'codex_projects', data: { projects: projs1 } });
    assert.equal(h.state.codex.collapsedProjects.has('cp-b'), false);
    assert.equal(getGrps()[1].getAttribute('data-collapsed'), 'false');

    // Wait for leading RPC to settle, then desktop confirmation clears pending; subsequent desktop collapse syncs back
    await new Promise((r) => setTimeout(r, 5));
    h.codexCtrl.handleDelta({ kind: 'codex_projects', data: { projects: [projs1[0], { ...projs1[1], collapsed: false }] } });
    assert.equal(h.state.codex.pendingDesktopCollapsed.has('cp-b'), false);
    h.codexCtrl.handleDelta({ kind: 'codex_projects', data: { projects: projs1 } });
    assert.equal(h.state.codex.collapsedProjects.has('cp-b'), true);

    // Click Show more ("展开显示") -> staged +10 + anti-bounce; when desktop hasShowLess:true, 收起 sends expandedMore:false
    getGrps()[0].querySelector('.rc-proj-show-more').click();
    assert.equal(h.state.codex.visibleLimitByProject.get('cp-a'), 12);
    assert.equal(getGrps()[0].querySelectorAll('.rc-convo-item').length, 4);
    assert.deepEqual(h.calls.codexSetProjectSidebarState.at(-1), { projectId: 'cp-a', projectLabel: 'AlphaCodex', expandedMore: true });

    h.codexCtrl.handleDelta({ kind: 'codex_projects', data: { projects: projs1 } });
    assert.equal(h.state.codex.visibleLimitByProject.get('cp-a'), 12, 'anti-bounce ignores stale visibleLimit:2 delta');

    await new Promise((r) => setTimeout(r, 5));
    h.codexCtrl.handleDelta({ kind: 'codex_projects', data: { projects: [{ ...projs1[0], visibleLimit: undefined, hasShowMore: false, hasShowLess: true, expandedMore: true }, projs1[1]] } });
    assert.equal(h.state.codex.pendingVisibleLimit.has('cp-a'), false);
    assert.equal(h.state.codex.visibleLimitByProject.get('cp-a'), Infinity);

    getGrps()[0].querySelector('.rc-proj-show-more').click();
    assert.equal(h.state.codex.visibleLimitByProject.get('cp-a'), 5);
    assert.deepEqual(h.calls.codexSetProjectSidebarState.at(-1), { projectId: 'cp-a', projectLabel: 'AlphaCodex', expandedMore: false });

    // Observe role toggles locally without sending codexSetProjectSidebarState RPC
    const callsBeforeObserve = h.calls.codexSetProjectSidebarState.length;
    h.state.identity.role = 'observe';
    getGrps()[1].querySelector('.rc-proj-group-head').click();
    assert.equal(h.calls.codexSetProjectSidebarState.length, callsBeforeObserve);
  });
});

test('19. Codex sidebar staged expansion matches Desktop (collapsed -> 5 -> 15 -> 25 -> 30, collapse resets to 5, anti-bounce)', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom, { layoutMode: 'desktop' });
    h.state.activeEngine = 'codex';
    h.state.wsStatus = 'connected';
    const mkT = (i) => ({ id: `t-${i}`, title: `会话 ${i}`, projectId: 'proj-test', projectName: 'test', status: 'IDLE', stepCount: 1, lastModifiedTime: 1700000100000 - i * 1000 });
    const projsCollapsed = [{ id: 'proj-test', name: 'test', sidebarOrder: 0, collapsed: true, hasShowMore: false, hasShowLess: false }];
    const projsFallback = [{ id: 'proj-test', name: 'test', sidebarOrder: 0, collapsed: false }];
    let rpcReply = null;
    h.wsClient.codexListProjects = async () => ({ ok: true, projects: projsCollapsed });
    h.wsClient.codexListThreads = async () => ({
      ok: true,
      projects: projsCollapsed,
      threads: Array.from({ length: 30 }, (_, i) => mkT(i)),
    });
    h.wsClient.codexSetProjectSidebarState = async (payload) => {
      h.calls.codexSetProjectSidebarState.push(payload);
      return rpcReply || { ok: true, ...payload };
    };
    await h.codexCtrl.refreshAll();

    const getTestGrp = () => Array.from(h.refs.sidebarList.querySelectorAll('.rc-proj-group'))[0];
    assert.equal(getTestGrp().getAttribute('data-collapsed'), 'true');
    assert.equal(getTestGrp().querySelectorAll('.rc-convo-item').length, 0);

    // 1. Expand collapsed folder -> immediately shows 5 items + 展开显示（余下 25 条） (not 30!)
    rpcReply = { ok: true, projects: [{ id: 'proj-test', name: 'test', sidebarOrder: 0, collapsed: false, visibleLimit: 5, hasShowMore: true, expandedMore: false, showMoreLabel: '展开显示' }] };
    getTestGrp().querySelector('.rc-proj-group-head').click();
    assert.equal(getTestGrp().getAttribute('data-collapsed'), 'false');
    assert.equal(getTestGrp().querySelectorAll('.rc-convo-item').length, 5, 'expanding collapsed project starts at 5');
    assert.equal(getTestGrp().querySelector('.rc-proj-show-more')?.textContent, '展开显示（余下 25 条）');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(getTestGrp().querySelectorAll('.rc-convo-item').length, 5);

    // 2. Click 展开显示 #1 -> 15 items + 展开显示（余下 15 条）, sends expandedMore:true, anti-bounce blocks stale 5
    rpcReply = { ok: true, projects: [{ id: 'proj-test', name: 'test', sidebarOrder: 0, collapsed: false, visibleLimit: 15, hasShowMore: true, expandedMore: false, showMoreLabel: '展开显示' }] };
    getTestGrp().querySelector('.rc-proj-show-more').click();
    assert.equal(getTestGrp().querySelectorAll('.rc-convo-item').length, 15);
    assert.equal(getTestGrp().querySelector('.rc-proj-show-more')?.textContent, '展开显示（余下 15 条）');
    assert.deepEqual(h.calls.codexSetProjectSidebarState.at(-1), { projectId: 'proj-test', projectLabel: 'test', expandedMore: true });

    h.codexCtrl.handleDelta({ kind: 'codex_projects', data: { projects: [{ id: 'proj-test', name: 'test', sidebarOrder: 0, collapsed: false, visibleLimit: 5, hasShowMore: true, showMoreLabel: '展开显示' }] } });
    assert.equal(getTestGrp().querySelectorAll('.rc-convo-item').length, 15, 'anti-bounce ignores stale visibleLimit:5');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(h.state.codex.pendingVisibleLimit.has('proj-test'), false, 'RPC projects response clears pending');
    assert.equal(getTestGrp().querySelectorAll('.rc-convo-item').length, 15);

    // 3. Click 展开显示 #2 -> 25 items + 展开显示（余下 5 条）
    rpcReply = { ok: true, projects: [{ id: 'proj-test', name: 'test', sidebarOrder: 0, collapsed: false, visibleLimit: 25, hasShowMore: true, expandedMore: false, showMoreLabel: '展开显示' }] };
    getTestGrp().querySelector('.rc-proj-show-more').click();
    assert.equal(getTestGrp().querySelectorAll('.rc-convo-item').length, 25);
    assert.equal(getTestGrp().querySelector('.rc-proj-show-more')?.textContent, '展开显示（余下 5 条）');
    await new Promise((r) => setTimeout(r, 10));

    // 4. Click 展开显示 #3 -> all 30 items, desktop confirms hasShowMore:false -> visibleLimit Infinity
    rpcReply = { ok: true, projects: [{ id: 'proj-test', name: 'test', sidebarOrder: 0, collapsed: false, hasShowMore: false, hasShowLess: false, expandedMore: true }] };
    getTestGrp().querySelector('.rc-proj-show-more').click();
    assert.equal(getTestGrp().querySelectorAll('.rc-convo-item').length, 30);
    assert.equal(getTestGrp().querySelector('.rc-proj-show-more'), null);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(h.state.codex.visibleLimitByProject.get('proj-test'), Infinity);

    // 5. Collapse folder -> clears stage; Expand again -> resets back to 5 items!
    rpcReply = { ok: true, projects: projsCollapsed };
    getTestGrp().querySelector('.rc-proj-group-head').click();
    assert.equal(getTestGrp().getAttribute('data-collapsed'), 'true');
    assert.equal(h.state.codex.visibleLimitByProject.has('proj-test'), false);
    await new Promise((r) => setTimeout(r, 10));

    rpcReply = { ok: true, projects: [{ id: 'proj-test', name: 'test', sidebarOrder: 0, collapsed: false, visibleLimit: 5, hasShowMore: true, expandedMore: false, showMoreLabel: '展开显示' }] };
    getTestGrp().querySelector('.rc-proj-group-head').click();
    assert.equal(getTestGrp().querySelectorAll('.rc-convo-item').length, 5, 're-expanding after collapse resets to 5');
    assert.equal(getTestGrp().querySelector('.rc-proj-show-more')?.textContent, '展开显示（余下 25 条）');
    await new Promise((r) => setTimeout(r, 10));

    // 6. Fallback when projects lack visibleLimit/hasShowMore uses CODEX_INITIAL_GROUP_LIMIT (5)
    h.state.codex.visibleLimitByProject.clear();
    h.state.codex.pendingVisibleLimit.clear();
    h.codexCtrl.handleDelta({ kind: 'codex_projects', data: { projects: projsFallback } });
    assert.equal(getTestGrp().querySelectorAll('.rc-convo-item').length, 5);
    assert.equal(getTestGrp().querySelector('.rc-proj-show-more')?.textContent, '展开显示（余下 25 条）');
  });
});

test('19. item/plan/requestImplementation renders plan confirmation UI, handles dynamic labels, snapshot hydration, feedback & implement exitPlanMode even with focused submit button', async () => {
  await withDom(async (dom) => {
    // 1. Card-level verification: badge, option, custom placeholder & dynamic button label
    const makePlanReq = (id = 'plan-req-1', threadId = 'thr-1') => ({
      id,
      requestId: id,
      threadId,
      itemId: 'plan-item-1',
      method: 'item/plan/requestImplementation',
      kind: 'question',
      state: 'pending',
      title: '你好啊',
      threadTitle: '你好啊',
      questions: [
        {
          id: 'plan_confirm',
          header: '实施此计划？',
          question: '实施此计划？',
          options: [{ label: '是，实施此计划', description: '退出计划模式并开始按当前计划实施' }],
          isOther: true,
          otherPlaceholder: '否，告诉 Codex 应该如何调整计划…',
        },
      ],
    });

    const cardSubmits = [];
    const card = renderCodexRequestCard(makePlanReq('plan-card-unit'), {
      canWrite: true,
      compact: true,
      onSubmitAnswer: (it, ans) => cardSubmits.push({ id: it.id, ans }),
    });
    const badge = card.querySelector('.rc-inbox-kind-pill');
    assert.equal(badge?.textContent, '确认计划');
    assert.equal(badge?.getAttribute('data-tone'), 'info');
    const optBtn = card.querySelector('.rc-codex-opt-btn');
    assert.ok(optBtn?.textContent.includes('是，实施此计划'));
    const input = card.querySelector('input.rc-rename-input');
    assert.equal(input?.getAttribute('placeholder'), '否，告诉 Codex 应该如何调整计划…');
    const cardSubmitBtn = Array.from(card.querySelectorAll('.rc-inbox-card-actions button')).at(-1);
    assert.equal(cardSubmitBtn?.textContent, '确认提交');
    assert.equal(cardSubmitBtn?.disabled, true);

    optBtn.click();
    assert.equal(cardSubmitBtn.textContent, '开始实施');
    assert.equal(cardSubmitBtn.disabled, false);

    input.value = '第 2 步请先补充边界校验';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.equal(optBtn.getAttribute('aria-pressed'), 'false');
    assert.equal(cardSubmitBtn.textContent, '发送修改意见');
    assert.equal(cardSubmitBtn.disabled, false);

    input.value = '';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.equal(cardSubmitBtn.textContent, '确认提交');
    assert.equal(cardSubmitBtn.disabled, true);

    optBtn.click();
    assert.equal(cardSubmitBtn.textContent, '开始实施');
    cardSubmitBtn.click();
    assert.deepEqual(cardSubmits, [{ id: 'plan-card-unit', ans: { plan_confirm: { answers: ['是，实施此计划'] } } }]);

    // 2. Controller + Timeline integration: refreshSnapshot displays inline card below Plan & updates badge
    const h = makeHarness(dom, { layoutMode: 'desktop' });
    h.codexCtrl.switchEngine('codex');
    await new Promise((r) => setTimeout(r, 20));
    const tid = 'thr-1';
    h.state.codex.planModeByThread[tid] = true;
    h.wsClient.codexFetchSnapshot = async (reqTid) => ({
      ok: true,
      source: 'cdp',
      activeTurnId: '',
      thread: { id: reqTid, title: '你好啊', isRunning: false },
      steps: [
        { itemId: 'u-plan-1', type: 'userMessage', content: [{ type: 'text', text: '你好啊' }] },
        { itemId: 'plan-item-1', type: 'plan', text: '# 实施计划\n1. 更新确认卡片\n2. 补充测试' },
      ],
      queue: [],
      inboxItems: [makePlanReq('plan-req-fb', reqTid)],
    });

    await h.codexCtrl.selectThread(tid);
    const attachBtn = h.refs.composerFooter.querySelector('.rc-attach-btn');
    assert.equal(attachBtn?.getAttribute('data-plan'), 'true');
    assert.ok(h.refs.timeline.querySelector('.is-codex-plan'));
    const inlineHost = h.refs.timeline.querySelector('.rc-codex-inline-host');
    assert.ok(inlineHost && !inlineHost.classList.contains('rc-hidden'));
    assert.ok(inlineHost.textContent.includes('实施此计划？'));
    assert.ok(inlineHost.textContent.includes('确认计划'));
    assert.equal(h.refs.inboxToggleBadge.textContent, '1');
    assert.equal(h.refs.inboxToggleBadge.classList.contains('rc-hidden'), false);

    // 3. Submitting custom feedback keeps planModeByThread[tid] === true and shows feedback toast
    h.wsClient.codexRespondInbox = async (payload) => {
      h.calls.codexRespondInbox.push(payload);
      return { ok: true, action: 'feedback', exitPlanMode: false };
    };
    const fbInput = inlineHost.querySelector('input.rc-rename-input');
    fbInput.value = '补充单测后再执行';
    fbInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    const fbBtn = Array.from(inlineHost.querySelectorAll('.rc-inbox-card-actions button')).find((b) => b.textContent === '发送修改意见');
    assert.ok(fbBtn);
    fbBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    assert.deepEqual(h.calls.codexRespondInbox.at(-1)?.answers, { plan_confirm: { answers: ['补充单测后再执行'] } });
    assert.equal(h.state.codex.planModeByThread[tid], true);
    assert.equal(h.refs.composerFooter.querySelector('.rc-attach-btn')?.getAttribute('data-plan'), 'true');
    assert.equal(h.state.actionNotice, '已发送调整意见，继续完善计划');
    assert.equal(h.refs.actionBanner.textContent, '已发送调整意见，继续完善计划');
    assert.equal(h.refs.timeline.querySelector('.rc-codex-inline-host')?.classList.contains('rc-hidden'), true);

    // 4. Submitting '是，实施此计划' (even while submit button holds focus) clears planModeByThread[tid], removes card immediately & updates toast
    h.codexCtrl.handleDelta({ kind: 'codex_inbox', data: { upsert: [makePlanReq('plan-req-impl', tid)] } });
    const inlineHost2 = h.refs.timeline.querySelector('.rc-codex-inline-host');
    assert.ok(inlineHost2 && !inlineHost2.classList.contains('rc-hidden'));
    h.wsClient.codexRespondInbox = async (payload) => {
      h.calls.codexRespondInbox.push(payload);
      return { ok: true, action: 'implement', exitPlanMode: true };
    };
    inlineHost2.querySelector('.rc-codex-opt-btn').click();
    const implBtn = Array.from(inlineHost2.querySelectorAll('.rc-inbox-card-actions button')).find((b) => b.textContent === '开始实施');
    assert.ok(implBtn);
    implBtn.focus();
    assert.equal(dom.window.document.activeElement, implBtn);
    implBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    assert.deepEqual(h.calls.codexRespondInbox.at(-1)?.answers, { plan_confirm: { answers: ['是，实施此计划'] } });
    assert.equal(h.state.codex.planModeByThread[tid], false);
    assert.equal(JSON.parse(dom.window.localStorage.getItem('rc:codexPlanModes') || '{}')[tid], undefined);
    assert.equal(h.refs.composerFooter.querySelector('.rc-attach-btn')?.getAttribute('data-plan'), 'false');
    const inlineHostAfter = h.refs.timeline.querySelector('.rc-codex-inline-host');
    assert.equal(inlineHostAfter?.classList.contains('rc-hidden'), true);
    assert.equal(inlineHostAfter?.querySelector('.rc-inbox-card'), null);
    assert.equal(h.refs.inboxToggleBadge.classList.contains('rc-hidden'), true);
    assert.equal(h.state.actionNotice, '已确认并开始实施计划');
    assert.equal(h.refs.actionBanner.textContent, '已确认并开始实施计划');
  });
});

test('20. Codex image preview close preserves scroll position (no spurious popstate detail reload, retains older turns, anchors viewport step)', async () => {
  await withDom(async (dom) => {
    const tid = 'thr-img-scroll';
    const stack = [{ rcView: 'list' }];
    let stackIdx = 0;
    let mh = null;
    let navToDetailCalls = 0;
    let navToListCalls = 0;
    const origHist = Object.getOwnPropertyDescriptor(dom.window, 'history');
    Object.defineProperty(dom.window, 'history', {
      configurable: true,
      value: {
        get state() { return stack[stackIdx]; },
        pushState(st) { stack.splice(stackIdx + 1); stack.push(st); stackIdx = stack.length - 1; },
        replaceState(st) { stack[stackIdx] = st; },
        back() {
          if (stackIdx > 0) {
            stackIdx -= 1;
            const nextSt = stack[stackIdx];
            setTimeout(() => mh?.handlePopState({ state: nextSt }), 0);
          }
        },
      },
    });
    try {
      let viewerCtrl = null;
      const h = makeHarness(dom, {
        layoutMode: 'mobile',
        getMobileHistory: () => mh,
        getViewerCtrl: () => viewerCtrl,
      });
      h.state.activeEngine = 'codex';
      h.state.wsStatus = 'connected';
      h.state.codex.hostAttached = true;
      h.state.codex.threads = [{ id: tid, title: '图片历史会话', status: 'IDLE', stepCount: 4, lastModifiedTime: 1700000000000 }];

      viewerCtrl = createViewerController({
        state: h.state,
        getHostEl: () => h.refs.viewerDrawer,
        getWsClient: () => h.wsClient,
        canSteer: () => true,
        getActiveEngine: () => h.state.activeEngine,
        getCodexProjects: () => h.state.codex.projects,
        getCodexDocs: (id) => h.codexCtrl.getViewerDocs(id),
        isCodexOnline: () => true,
        onEnterModal: () => mh.enterModal(),
        onLeaveModal: () => mh.leaveModal(),
      });
      mh = createMobileHistoryController({
        state: h.state,
        getLayoutMode: () => 'mobile',
        onNavigateToList: () => { navToListCalls += 1; h.state.mobileView = 'list'; },
        onNavigateToDetail: (cid) => { navToDetailCalls += 1; h.codexCtrl.selectThread(cid, { skipHistoryPush: true }); },
        onCloseOverlays: () => {},
        onCloseModal: () => {
          if (h.state.viewer.open) {
            h.state.viewer.open = false;
            viewerCtrl.render();
          }
        },
      });

      const imgData = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
      let snapFetchCount = 0;
      h.wsClient.codexFetchSnapshot = async () => {
        snapFetchCount += 1;
        return {
          ok: true,
          source: 'cdp',
          hasMore: true,
          backwardsCursor: 'cur-2',
          thread: { id: tid, title: '图片历史会话', status: 'IDLE' },
          steps: [
            { itemId: 'item-img-1', turnId: 't-3', type: 'agentMessage', text: '历史截图说明', images: [{ type: 'image', dataUrl: imgData, name: 'history.png' }] },
            { itemId: 'item-mid', turnId: 't-4', type: 'agentMessage', text: '后续消息' },
          ],
          queue: [],
        };
      };

      await h.codexCtrl.selectThread(tid);
      assert.equal(snapFetchCount, 1);
      assert.deepEqual(dom.window.history.state, { rcView: 'detail', cid: tid });

      // Simulate user scrolled up reading historical image (far from bottom)
      const tl = h.refs.timeline;
      Object.defineProperty(tl, 'scrollHeight', { configurable: true, get: () => 2600 });
      Object.defineProperty(tl, 'clientHeight', { configurable: true, get: () => 700 });
      tl.scrollTop = 420;

      // 1. Open image preview & close via footer button (viewerCtrl.close -> leaveModal -> history.back -> popstate)
      const imgBtn = tl.querySelector('.rc-img-icon-btn');
      assert.ok(imgBtn, 'image preview button must render');
      imgBtn.click();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(h.state.viewer.open, true);
      assert.deepEqual(dom.window.history.state, { rcView: 'modal', fromView: 'detail', cid: tid });

      const closeFoot = h.refs.viewerDrawer.querySelector('.rc-viewer-close-foot');
      assert.ok(closeFoot);
      closeFoot.click();
      await new Promise((r) => setTimeout(r, 25));

      assert.equal(h.state.viewer.open, false);
      assert.deepEqual(dom.window.history.state, { rcView: 'detail', cid: tid });
      assert.equal(navToDetailCalls, 0, 'closing preview must NOT trigger onNavigateToDetail');
      assert.equal(snapFetchCount, 1, 'closing preview must NOT re-fetch snapshot');
      assert.equal(tl.scrollTop, 420, 'timeline scrollTop must remain fixed after closing preview');

      // 2. Open preview again & close via Android hardware back (mobileHistory.closeModal)
      imgBtn.click();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(h.state.viewer.open, true);
      mh.closeModal();
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(h.state.viewer.open, false);
      assert.deepEqual(dom.window.history.state, { rcView: 'detail', cid: tid });
      assert.equal(navToDetailCalls, 0);
      assert.equal(tl.scrollTop, 420);

      // 3. Open preview again & close via direct browser Back (popstate while viewer.open === true)
      imgBtn.click();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(h.state.viewer.open, true);
      dom.window.history.back();
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(h.state.viewer.open, false);
      assert.equal(navToDetailCalls, 0);
      assert.equal(tl.scrollTop, 420);

      // Subsequent Back from detail still navigates cleanly to list
      dom.window.history.back();
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(navToListCalls, 1);
      h.state.mobileView = 'detail';

      // 4. applyCodexSnapshot retains previously loaded older turns & older cursor on non-prepend refresh
      applyCodexSnapshot(h.state.codex, tid, {
        hasMore: false,
        backwardsCursor: null,
        steps: [
          { itemId: 'item-old-1', turnId: 't-1', type: 'userMessage', text: '更早的问题' },
          { itemId: 'item-old-2', turnId: 't-2', type: 'agentMessage', text: '更早的回复' },
        ],
      }, { prependOlder: true });
      assert.equal(h.state.codex.snapshots[tid].steps.length, 4);
      assert.equal(h.state.codex.snapshots[tid].hasMore, false);

      applyCodexSnapshot(h.state.codex, tid, {
        hasMore: true,
        backwardsCursor: 'cur-3',
        steps: [
          { itemId: 'item-img-1', turnId: 't-3', type: 'agentMessage', text: '历史截图说明', images: [{ type: 'image', dataUrl: imgData, name: 'history.png' }] },
          { itemId: 'item-mid', turnId: 't-4', type: 'agentMessage', text: '后续消息' },
          { itemId: 'item-new-5', turnId: 't-5', type: 'agentMessage', text: '最新消息' },
        ],
      });
      assert.deepEqual(
        h.state.codex.snapshots[tid].steps.map((s) => s.itemId),
        ['item-old-1', 'item-old-2', 'item-img-1', 'item-mid', 'item-new-5'],
        'non-prepend snapshot refresh must retain preloaded older turns'
      );
      assert.equal(h.state.codex.snapshots[tid].hasMore, false);
      assert.equal(h.state.codex.snapshots[tid].backwardsCursor, null);

      // 5. renderTimeline preserves scrollTop when scrolled up AND anchors visible step when layout shifts
      tl.scrollTop = 500;
      h.codexCtrl.renderTimeline();
      assert.equal(tl.scrollTop, 500, 'renderTimeline must restore prevScrollTop after Codex decorations');

      // Simulate real browser layout where anchored card shifts downward by +900px after older turns prepend
      tl.getBoundingClientRect = () => ({ top: 60, bottom: 760, height: 700 });
      const origProtoRect = dom.window.HTMLElement.prototype.getBoundingClientRect;
      let rectHits = 0;
      dom.window.HTMLElement.prototype.getBoundingClientRect = function mockRect() {
        const sk = this.getAttribute?.('data-codex-step-key');
        if (sk === 'item-img-1') {
          rectHits += 1;
          const top = rectHits === 1 ? 100 : 1000;
          return { top, bottom: top + 200, height: 200 };
        }
        return { top: 0, bottom: 0, height: 0 };
      };
      try {
        tl.scrollTop = 500;
        h.codexCtrl.renderTimeline();
        assert.equal(tl.scrollTop, 1400, 'renderTimeline must anchor visible step to exact pixel offset (+900px)');
      } finally {
        dom.window.HTMLElement.prototype.getBoundingClientRect = origProtoRect;
      }
    } finally {
      if (origHist) Object.defineProperty(dom.window, 'history', origHist);
    }
  });
});

test('23. Rapid Codex collapse/expand clicks discard stale rpcRes.projects and converge even if intermediate RPC rejects', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom, { layoutMode: 'desktop' });
    h.state.activeEngine = 'codex';
    h.state.wsStatus = 'connected';
    const mkT = (pid, i) => ({ id: `${pid}-t${i}`, title: `${pid}-${i}`, projectId: pid, status: 'IDLE', stepCount: 1, lastModifiedTime: 1700000100000 - i * 1000 });
    const projsInit = [
      { id: 'cp-fast', name: 'FastRepo', sidebarOrder: 0, collapsed: false, visibleLimit: 5, hasShowMore: true, expandedMore: false, showMoreLabel: '展开显示' },
    ];
    h.wsClient.codexListProjects = async () => ({ ok: true, projects: projsInit });
    h.wsClient.codexListThreads = async () => ({
      ok: true,
      projects: projsInit,
      threads: Array.from({ length: 30 }, (_, i) => mkT('cp-fast', i)),
    });
    const rpcQueue = [];
    h.wsClient.codexSetProjectSidebarState = (payload) => {
      h.calls.codexSetProjectSidebarState.push(payload);
      return new Promise((resolve, reject) => rpcQueue.push({ payload, resolve, reject }));
    };
    await h.codexCtrl.refreshAll();

    const getGrp = () => Array.from(h.refs.sidebarList.querySelectorAll('.rc-proj-group'))[0];
    assert.equal(getGrp().getAttribute('data-collapsed'), 'false');

    // 1. Rapid collapse/expand burst: true -> false -> true (RPC #1 rejects, stale intermediate state never reverts)
    getGrp().querySelector('.rc-proj-group-head').click(); // Click 1: true (in flight)
    getGrp().querySelector('.rc-proj-group-head').click(); // Click 2: false (queued)
    getGrp().querySelector('.rc-proj-group-head').click(); // Click 3: true (coalesced!)
    assert.equal(h.calls.codexSetProjectSidebarState.length, 1, 'only leading click sent while RPC #1 in flight');
    assert.equal(getGrp().getAttribute('data-collapsed'), 'true');

    // Stale codex_projects delta (collapsed: true) during in-flight Click 3 must NOT clear pending early!
    h.codexCtrl.handleDelta({ kind: 'codex_projects', data: { projects: [{ ...projsInit[0], collapsed: true }] } });
    assert.equal(h.state.codex.pendingDesktopCollapsed.has('cp-fast'), true);
    h.codexCtrl.handleDelta({ kind: 'codex_projects', data: { projects: projsInit } });
    assert.equal(getGrp().getAttribute('data-collapsed'), 'true', 'stale collapsed:false blocked by inFlight pending');

    // Intermediate RPC #1 rejects -> discarded cleanly, immediately sends coalesced final click (collapsed: true)
    rpcQueue[0].reject(new Error('intermediate_rpc_failed'));
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(h.calls.codexSetProjectSidebarState.length, 2);
    assert.equal(h.calls.codexSetProjectSidebarState[1].collapsed, true);
    assert.equal(getGrp().getAttribute('data-collapsed'), 'true');

    // Now test resolving stale RPC #1 result while newer click is queued (true -> false while RPC #2 is in flight)
    getGrp().querySelector('.rc-proj-group-head').click(); // Click 4: false (queued behind RPC #2)
    assert.equal(getGrp().getAttribute('data-collapsed'), 'false');
    // RPC #2 resolves with stale collapsed:true projects -> MUST be ignored because Click 4 (false) is queued!
    rpcQueue[1].resolve({ ok: true, projects: [{ ...projsInit[0], collapsed: true, hasShowMore: false }] });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(getGrp().getAttribute('data-collapsed'), 'false', 'stale rpcRes.projects from earlier click discarded');
    assert.equal(h.calls.codexSetProjectSidebarState.length, 3);
    assert.equal(h.calls.codexSetProjectSidebarState[2].collapsed, false);

    // Final RPC #3 settles with collapsed:false, visibleLimit:5 -> converges cleanly
    rpcQueue[2].resolve({ ok: true, projects: [{ ...projsInit[0], collapsed: false, visibleLimit: 5, hasShowMore: true }] });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(getGrp().getAttribute('data-collapsed'), 'false');
    assert.equal(h.state.codex.pendingDesktopCollapsed.has('cp-fast'), false);

    // 2. Rapid staged 展开显示 x2 sends both steps in order and discards stale rpcRes.projects (15) from step #1
    getGrp().querySelector('.rc-proj-show-more').click(); // 5 -> 15
    getGrp().querySelector('.rc-proj-show-more').click(); // 15 -> 25
    assert.equal(getGrp().querySelectorAll('.rc-convo-item').length, 25);
    assert.equal(h.calls.codexSetProjectSidebarState.length, 4);

    // Step #1 resolves with stale visibleLimit: 15 -> MUST NOT revert UI from 25 back to 15!
    rpcQueue[3].resolve({ ok: true, projects: [{ ...projsInit[0], collapsed: false, visibleLimit: 15, hasShowMore: true }] });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(getGrp().querySelectorAll('.rc-convo-item').length, 25, 'stale step #1 rpcRes.projects discarded');
    assert.equal(h.calls.codexSetProjectSidebarState.length, 5, 'step #2 RPC dispatched');

    // Step #2 resolves with visibleLimit: 25 -> converges cleanly
    rpcQueue[4].resolve({ ok: true, projects: [{ ...projsInit[0], collapsed: false, visibleLimit: 25, hasShowMore: true }] });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(getGrp().querySelectorAll('.rc-convo-item').length, 25);
    assert.equal(h.state.codex.pendingVisibleLimit.has('cp-fast'), false);
  });
});

test('24. Codex userInputResponse renders collapsible .rc-codex-qa-card without assistant copy button and keeps AGY isolated', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom);
    const tid = 'thr-qa-1';
    h.state.activeEngine = 'codex';
    h.state.wsStatus = 'connected';
    h.state.codex.hostAttached = true;
    h.state.codex.threads = [{ id: tid, title: 'QA 历史会话', status: 'IDLE', stepCount: 3, lastModifiedTime: 1700000005000 }];
    h.wsClient.codexFetchSnapshot = async () => ({
      ok: true,
      source: 'cdp',
      thread: { id: tid, title: 'QA 历史会话', status: 'IDLE' },
      steps: [
        { itemId: 'u-1', turnId: 't-1', type: 'userMessage', content: [{ type: 'text', text: '请先确认配置' }] },
        {
          itemId: 'qa-1',
          turnId: 't-1',
          callId: 'call-qa-1',
          type: 'userInputResponse',
          createdAtMs: 1700000002000,
          questions: [
            { id: 'q1', header: '框架', question: '选择哪个测试框架？', answers: ['Vitest', 'Node test'] },
            { id: 'q2', header: '发布策略', question: '是否立即发布？', answers: [] },
            { id: '', header: '', question: '', answers: [] },
          ],
        },
        { itemId: 'a-1', turnId: 't-1', type: 'agentMessage', text: '好的，已按你的选择执行。' },
      ],
      queue: [],
    });

    await h.codexCtrl.selectThread(tid);

    const qaStep = h.refs.timeline.querySelector('.rc-step.is-codex-qa');
    assert.ok(qaStep, 'userInputResponse must render .rc-step.is-codex-qa');
    assert.equal(qaStep.getAttribute('data-role'), 'assistant');
    assert.equal(qaStep.querySelector('.rc-step-copy'), null, 'empty-text QA card must NOT render assistant copy button');

    const detailsEl = qaStep.querySelector('details.rc-codex-qa-card');
    assert.ok(detailsEl, 'QA card must render <details class="rc-codex-qa-card">');
    assert.equal(detailsEl.open, true);
    const headEl = detailsEl.querySelector('summary.rc-codex-qa-head');
    assert.ok(headEl);
    assert.equal(headEl.querySelector('.rc-codex-qa-ico')?.textContent, '?');
    assert.ok(headEl.textContent.includes('已询问 2 个问题'));
    assert.equal(headEl.querySelector('.rc-codex-qa-chev')?.textContent, '▾');

    const items = Array.from(detailsEl.querySelectorAll('.rc-codex-qa-item'));
    assert.equal(items.length, 2);
    assert.equal(items[0].querySelector('.rc-codex-qa-q')?.textContent, '选择哪个测试框架？');
    assert.equal(items[0].querySelector('.rc-codex-qa-a')?.textContent, 'Vitest、Node test');
    assert.equal(items[1].querySelector('.rc-codex-qa-q')?.textContent, '是否立即发布？');
    assert.equal(items[1].querySelector('.rc-codex-qa-a')?.textContent, '已跳过');

    // Also verify normalized/item-event branch preserves codexAnsweredQuestions
    applyCodexItemEvent(h.state.codex, {
      threadId: tid,
      turnId: 't-2',
      phase: 'completed',
      item: {
        itemId: 'qa-2',
        idx: 3,
        type: 'userInputResponse',
        codexKind: 'userInputResponse',
        questions: [{ id: 'q3', header: '补充', question: '需要生成文档吗？', answers: ['需要'] }],
      },
    });
    h.codexCtrl.renderTimeline();
    const allQaCards = h.refs.timeline.querySelectorAll('details.rc-codex-qa-card');
    assert.equal(allQaCards.length, 2);
    assert.ok(allQaCards[1].textContent.includes('已询问 1 个问题'));
    assert.ok(allQaCards[1].textContent.includes('需要生成文档吗？'));
    assert.ok(allQaCards[1].textContent.includes('需要'));

    // CSS invariants for Codex QA card
    const codexCss = fs.readFileSync(path.join(REPO_ROOT, 'remote', 'pwa', 'src', 'styles', 'codex-ui.css'), 'utf8');
    assert.match(codexCss, /\.rc-codex-qa-card/);
    assert.match(codexCss, /details:not\(\[open\]\)\s*\.rc-codex-qa-chev/);
    assert.equal(codexCss.includes(':has('), false);

    // AGY isolation check
    h.codexCtrl.switchEngine('agy');
    renderDetailTimeline({
      state: {
        ...h.state,
        activeEngine: 'agy',
        snapshots: new Map([['agy-1', { cascadeId: 'agy-1', steps: [{ idx: 0, type: 'USER_INPUT', status: 'DONE', text: 'AGY 消息' }] }]]),
        streams: new Map(),
      },
      refs: h.refs,
      onSelectConversation: () => {},
    });
    assert.equal(h.refs.timeline.querySelector('.rc-codex-qa-card'), null);
  });
});

test('25. User message copy button copies text instantaneously without fetching images (supports Codex, AGY & execCommand fallback)', async () => {
  await withDom(async (dom) => {
    const imgDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const prevFetch = globalThis.fetch;
    const writeTextCalls = [];
    const fetchCalls = [];
    const ticketReqs = [];

    const setMockClipboard = ({ withWriteText = true } = {}) => {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          userAgent: 'Mozilla/5.0 Chrome/130.0.0.0',
          ...(withWriteText ? { clipboard: { writeText: async (txt) => { writeTextCalls.push(txt); } } } : {}),
        },
      });
    };

    try {
      setMockClipboard({ withWriteText: true });
      globalThis.fetch = async (url) => { fetchCalls.push(String(url)); throw new Error('unexpected_fetch'); };

      const h = makeHarness(dom);
      const tid = 'thr-copy-1';
      h.state.activeEngine = 'codex';
      h.state.wsStatus = 'connected';
      h.state.codex.hostAttached = true;
      h.state.codex.threads = [{ id: tid, title: '复制文本测试', status: 'IDLE', stepCount: 3, lastModifiedTime: 1700000005000 }];
      h.wsClient.requestDownloadTicket = async (args) => { ticketReqs.push(args); return { ok: true, url: '/api/remote/file?token=nope' }; };
      h.wsClient.codexFetchSnapshot = async () => ({
        ok: true,
        source: 'cdp',
        thread: { id: tid, title: '复制文本测试', status: 'IDLE' },
        steps: [
          { itemId: 'u-text', turnId: 't-1', type: 'userMessage', content: [{ type: 'text', text: '仅文本消息' }], createdAt: 1700000001000 },
          {
            itemId: 'u-mixed',
            turnId: 't-2',
            type: 'userMessage',
            content: [
              { type: 'text', text: '带图消息的文字内容' },
              { type: 'localImage', path: 'C:/tmp/shot-1.png' },
              { type: 'image', url: imgDataUrl },
            ],
            createdAt: 1700000002000,
          },
          {
            itemId: 'u-img-only',
            turnId: 't-3',
            type: 'userMessage',
            content: [{ type: 'localImage', path: 'C:/tmp/only.png' }],
          },
        ],
        queue: [],
      });

      await h.codexCtrl.selectThread(tid);

      const userCards = Array.from(h.refs.timeline.querySelectorAll('.rc-step[data-role="user"]'));
      assert.equal(userCards.length, 3);
      const copyBtnText = userCards[0].querySelector('.rc-step-foot .rc-step-copy');
      const copyBtnMixed = userCards[1].querySelector('.rc-step-foot .rc-step-copy');
      const copyBtnImgOnly = userCards[2].querySelector('.rc-step-foot .rc-step-copy');
      assert.ok(copyBtnText, 'text-only USER_INPUT must render .rc-step-copy');
      assert.ok(copyBtnMixed, 'text+image USER_INPUT must render .rc-step-copy');
      assert.equal(copyBtnImgOnly, null, 'image-only USER_INPUT without text must NOT render .rc-step-copy');

      // 1. Text-only copy
      copyBtnText.click();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(writeTextCalls.at(-1), '仅文本消息');
      assert.equal(copyBtnText.getAttribute('data-copied'), 'true');
      assert.equal(copyBtnText.textContent, '已复制');

      // 2. Text + images copy -> copies text instantaneously with ZERO ticket or image fetch
      copyBtnMixed.click();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(writeTextCalls.at(-1), '带图消息的文字内容');
      assert.equal(ticketReqs.length, 0, 'must NOT request download tickets for images');
      assert.equal(fetchCalls.length, 0, 'must NOT fetch images on copy');
      assert.equal(copyBtnMixed.getAttribute('data-copied'), 'true');
      assert.equal(copyBtnMixed.textContent, '已复制');

      // 3. Fallback via document.execCommand('copy') when navigator.clipboard is unavailable (e.g. LAN HTTP)
      setMockClipboard({ withWriteText: false });
      const execCalls = [];
      dom.window.document.execCommand = (cmd) => { execCalls.push(cmd); return true; };
      copyBtnMixed.click();
      await new Promise((r) => setTimeout(r, 15));
      assert.deepEqual(execCalls, ['copy']);
      assert.equal(copyBtnMixed.getAttribute('data-copied'), 'true');

      // 4. AGY mode USER_INPUT bubble copy works too
      setMockClipboard({ withWriteText: true });
      const agyStep = { idx: 0, type: 'USER_INPUT', status: 'DONE', text: 'AGY 带图消息', images: [{ path: 'D:/agy/pic.png', name: 'pic.png' }], createdAt: 1700000003000 };
      renderDetailTimeline({
        state: {
          ...h.state,
          activeEngine: 'agy',
          selectedId: 'agy-1',
          snapshots: new Map([['agy-1', { cascadeId: 'agy-1', steps: [agyStep] }]]),
          streams: new Map(),
        },
        refs: h.refs,
        onSelectConversation: () => {},
      });
      const agyCopyBtn = h.refs.timeline.querySelector('.rc-step[data-role="user"] .rc-step-foot .rc-step-copy');
      assert.ok(agyCopyBtn);
      agyCopyBtn.click();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(writeTextCalls.at(-1), 'AGY 带图消息');
      assert.equal(ticketReqs.length, 0);
      assert.equal(agyCopyBtn.textContent, '已复制');
    } finally {
      if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc);
      globalThis.fetch = prevFetch;
    }
  });
});
