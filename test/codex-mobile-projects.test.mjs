import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createInitialAppState } from '../remote/pwa/src/app-state.mjs';
import { toggleProjectPin } from '../remote/pwa/src/project-pins.mjs';
import { renderSidebarListView } from '../remote/pwa/src/sidebar-view.mjs';
import { createConvoActionHandlers } from '../remote/pwa/src/convo-actions.mjs';
import { renderMobileMoreMenu } from '../remote/pwa/src/studio-panel.mjs';
import { createInitialCodexState } from '../remote/pwa/src/codex-controller.mjs';
import { applyCodexSnapshot } from '../remote/pwa/src/codex-store.mjs';
import { createMobileHistoryController, renderNewChatModal } from '../remote/pwa/src/mobile-enhancements.mjs';
import { createViewerController, createInitialViewerState } from '../remote/pwa/src/viewer-drawer.mjs';
import { renderMediaPreviewStrip } from '../remote/pwa/src/composer-bar.mjs';
import {
  normalizeMaxAttachments, readCustomThemes, readMaxAttachments, saveCustomTheme, writeMaxAttachments,
} from '../remote/pwa/src/wallpaper.mjs';
import { createCodexRpcHandler } from '../remote/gateway/codex-rpc-handler.mjs';
import { withDom, makeHarness, REPO_ROOT } from './codex-pwa-fixtures.mjs';

test('codex timeline renders cohesive clickable Plan card and theme-adaptive Plan viewer sheet with sticky footer', async () => {
  await withDom(async (dom) => {
    let vCtrl = null;
    let insertedReply = '';
    const h = makeHarness(dom, { layoutMode: 'mobile', getViewerCtrl: () => vCtrl });
    vCtrl = createViewerController({
      state: h.state,
      getHostEl: () => h.refs.viewerDrawer,
      getWsClient: () => h.wsClient,
      canSteer: () => true,
      getActiveEngine: () => h.state.activeEngine,
      getCodexProjects: () => h.state.codex.projects,
      getCodexDocs: (tid) => h.codexCtrl.getViewerDocs(tid),
      isCodexOnline: () => true,
      onInsertQuickReply: (txt) => { insertedReply = txt; },
    });

    h.codexCtrl.switchEngine('codex');
    await new Promise((r) => setTimeout(r, 20));
    h.state.codex.selectedThreadId = 'thr-1';
    const longBody = '# 详细改造方案\n' + Array.from({ length: 12 }, (_, i) => `- 第 ${i + 1} 步：检查主题液态玻璃对比度与圆角适配效果`).join('\n');
    applyCodexSnapshot(h.state.codex, 'thr-1', {
      hydrated: true,
      steps: [
        { idx: 0, itemId: 'p1', type: 'PLANNER_RESPONSE', codexKind: 'plan', status: 'DONE', text: '# 五言绝句《江舟寄远》\n\n- 前两句写秋夜泊船\n- 第三句写灯下折信\n- 末句写两地同秋夜' },
        { idx: 1, itemId: 'p2', type: 'PLANNER_RESPONSE', codexKind: 'plan', status: 'DONE', text: longBody },
      ],
    });
    h.codexCtrl.renderTimeline();

    const planCards = Array.from(h.refs.timeline.querySelectorAll('.rc-step.is-codex-plan .rc-codex-plan-card'));
    assert.equal(planCards.length, 2, 'each plan step should wrap inside a cohesive .rc-codex-plan-card');
    assert.equal(h.refs.timeline.textContent.includes('全屏查看'), false, 'must replace detached 全屏查看 label');
    assert.equal(planCards[0].querySelector('.rc-codex-plan-title')?.textContent, '实施计划');
    assert.equal(planCards[0].querySelector('.rc-codex-plan-sub')?.textContent, '3 项要点');
    assert.match(planCards[0].querySelector('.rc-codex-plan-cta')?.textContent || '', /查看计划/);
    assert.equal(planCards[0].querySelector('.rc-codex-plan-body')?.classList.contains('is-clamped'), false);
    assert.equal(planCards[0].querySelector('.rc-codex-plan-foot'), null);
    assert.equal(planCards[1].querySelector('.rc-codex-plan-body')?.classList.contains('is-clamped'), true);
    assert.match(planCards[1].querySelector('.rc-codex-plan-foot')?.textContent || '', /展开完整计划/);

    // Clicking the earlier plan card opens Plan-1.md directly (not always latest Plan.md)
    planCards[0].querySelector('.rc-codex-plan-head').click();
    assert.equal(h.state.viewer.open, true);
    assert.equal(h.state.viewer.activeArtifactName, 'Plan-1.md');

    const drawer = h.refs.viewerDrawer;
    const docChips = Array.from(drawer.querySelectorAll('.rc-viewer-chips .rc-viewer-doc-chip'));
    assert.equal(docChips.length, 2);
    assert.equal(drawer.querySelector('.rc-viewer-chips .rc-pill[data-tone="info"]'), null, 'must avoid blue info pill inside active accent chip');
    assert.ok(drawer.querySelector('.rc-viewer-doc-chip[aria-pressed="true"] .rc-viewer-doc-kind'));
    assert.equal(drawer.querySelector('.rc-viewer-doc-bar .rc-viewer-doc-title')?.textContent, 'Plan-1.md');
    assert.ok(drawer.querySelector('.rc-viewer-md .rc-md'));

    // Sticky bottom footer carries 复制全文, 批准执行, and 关闭
    const foot = drawer.querySelector('.rc-viewer-foot.is-doc-foot');
    assert.ok(foot, 'plan viewer should render sticky bottom action footer');
    assert.ok(Array.from(foot.querySelectorAll('.rc-vf-acts button')).some((b) => b.textContent === '复制全文'));
    const approveBtn = foot.querySelector('.rc-viewer-approve-btn');
    assert.equal(approveBtn?.textContent, '批准执行');
    assert.ok(foot.querySelector('.rc-viewer-close-foot'));

    // Clicking 批准执行 closes viewer & inserts quick reply
    approveBtn.click();
    assert.equal(h.state.viewer.open, false);
    assert.equal(insertedReply, '批准该计划，请开始按方案实施。');

    // Clicking body of the second plan card opens Plan.md, and bottom 关闭 closes it
    planCards[1].querySelector('.rc-codex-plan-body').click();
    assert.equal(h.state.viewer.open, true);
    assert.equal(h.state.viewer.activeArtifactName, 'Plan.md');
    drawer.querySelector('.rc-viewer-close-foot').click();
    assert.equal(h.state.viewer.open, false);

    // Single-plan thread hides redundant chip switcher strip
    applyCodexSnapshot(h.state.codex, 'thr-1', {
      hydrated: true,
      steps: [{ idx: 0, itemId: 'p-only', type: 'PLANNER_RESPONSE', codexKind: 'plan', status: 'DONE', text: '# 单一计划\n- 步骤一' }],
    });
    h.codexCtrl.renderTimeline();
    h.refs.timeline.querySelector('.rc-codex-plan-head').click();
    assert.equal(drawer.querySelector('.rc-viewer-chips'), null, 'single artifact should omit redundant switcher bar');

    // Static CSS checks: theme/glass variables used cleanly, zero :has() or 100dvh
    const css = fs.readFileSync(path.join(REPO_ROOT, 'remote/pwa/src/styles/codex-ui.css'), 'utf8');
    assert.match(css, /\.rc-codex-plan-card\{[^}]*var\(--rc-card-r/);
    assert.match(css, /\[data-glass=on\]\[data-wallpaper=on\] \.rc-viewer-sheet\{/);
    assert.match(css, /--rc-glass-a/);
    assert.match(css, /\.rc-viewer-doc-chip\[aria-pressed=true\] \.rc-viewer-doc-kind\{background:var\(--rc-accent\);color:var\(--rc-accent-fg/);
    assert.equal(css.includes(':has('), false);
    assert.equal(/height:\s*100dvh/.test(css), false);
  });
});

test('mobile topbar hides connected wsPill RTT badge and shows it on non-connected states', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom, { layoutMode: 'mobile' });
    assert.equal(h.refs.wsPill.classList.contains('rc-ws-pill'), true);

    h.state.wsStatus = 'connected';
    h.state.wsRttMs = 28;
    h.codexCtrl.switchEngine('codex');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(h.refs.wsPill.getAttribute('data-state'), 'connected');
    assert.equal(h.refs.wsPill.textContent, '已连接 · 28ms');

    h.state.wsStatus = 'reconnecting';
    h.state.wsDetail = '重连中…';
    h.codexCtrl.renderTopStatus();
    assert.equal(h.refs.wsPill.getAttribute('data-state'), 'reconnecting');
    assert.equal(h.refs.wsPill.getAttribute('data-tone'), 'warn');

    const mobileCss = fs.readFileSync(path.join(REPO_ROOT, 'remote/pwa/src/styles/mobile-polish.css'), 'utf8');
    assert.match(mobileCss, /\.rc-ws-pill:is\(:empty,\[data-state="connected"\]\)\{display:none\}/);
    assert.equal(mobileCss.includes(':has('), false);
    const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'remote/pwa/src/app-status.mjs'), 'utf8');
    assert.match(appSrc, /refs\.wsPill\.setAttribute\('data-state',\s*state\.wsStatus\)/);
  });
});

test('codex send timeout auto-reconciles on live turn/started and codex_stream patches active card in-place without rebuilding history DOM', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom, { layoutMode: 'mobile' });
    h.codexCtrl.switchEngine('codex');
    await new Promise((r) => setTimeout(r, 20));
    h.state.codex.selectedThreadId = 'thr-1';
    applyCodexSnapshot(h.state.codex, 'thr-1', {
      hydrated: true,
      steps: [{ idx: 0, itemId: 'hist-u1', type: 'USER_INPUT', status: 'DONE', text: '历史问题' }],
    });
    h.codexCtrl.renderTimeline();

    // 1. Typing in fast path updates draftText & sendBtn without tearing down footer bar
    const footerBefore = h.refs.composerFooter.firstElementChild;
    h.codexCtrl.handleDraftInput('测试2发消息');
    assert.equal(h.state.codex.draftText, '测试2发消息');
    assert.equal(h.refs.sendBtn.disabled, false);
    assert.equal(h.refs.composerFooter.firstElementChild, footerBefore, 'typing must not rebuild composer footer DOM');

    // 2. codex_request_timeout:turn/start records uncertainSend (not raw error) and auto-reconciles when turn/started arrives
    h.wsClient.codexSendMessage = async () => {
      throw Object.assign(new Error('codex_request_timeout:turn/start'), { code: 'codex_request_timeout' });
    };
    await h.codexCtrl.sendDraft();
    assert.equal(h.state.actionError, '', 'timeout must not dump raw codex_request_timeout error');
    assert.ok(h.state.codex.uncertainSendByThread['thr-1'], 'must record uncertainSendByThread on codex_request_timeout');
    assert.equal(h.state.codex.draftText, '测试2发消息');

    h.codexCtrl.handleDelta({ kind: 'codex_turn', data: { threadId: 'thr-1', phase: 'started', turn: { id: 't-live-2', status: 'inProgress' } } });
    assert.equal(h.state.codex.uncertainSendByThread['thr-1'], undefined, 'live turn/started must clear uncertainSend');
    assert.equal(h.state.codex.draftText, '', 'matching draft clears once turn/started confirms delivery');
    assert.ok(h.refs.actionBanner.textContent.includes('已送达'));

    // 3. Subsequent codex_stream agent_text deltas patch active card in-place without rebuilding historical step DOM
    h.codexCtrl.handleDelta({ kind: 'codex_stream', data: { threadId: 'thr-1', turnId: 't-live-2', itemId: 'msg-s1', channel: 'agent_text', delta: '第一段' } });
    const histCardBefore = h.refs.timeline.querySelector('[data-codex-step-key="hist-u1"]');
    const streamCardBefore = h.refs.timeline.querySelector('[data-codex-step-key="msg-s1"]');
    assert.ok(histCardBefore && streamCardBefore);
    assert.ok(streamCardBefore.textContent.includes('第一段'));

    h.codexCtrl.handleDelta({ kind: 'codex_stream', data: { threadId: 'thr-1', turnId: 't-live-2', itemId: 'msg-s1', channel: 'agent_text', delta: ' 第二段' } });
    assert.equal(h.refs.timeline.querySelector('[data-codex-step-key="hist-u1"]'), histCardBefore, 'history card DOM node must be preserved');
    assert.equal(h.refs.timeline.querySelector('[data-codex-step-key="msg-s1"]'), streamCardBefore, 'streaming card DOM node must be patched in-place');
    assert.ok(streamCardBefore.textContent.includes('第一段 第二段'));
  });
});

test('Codex project pins survive restart and desktop order changes without touching conversations or AGY', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom, { layoutMode: 'mobile' });
    const c = h.state.codex, list = h.refs.sidebarList;
    h.state.activeEngine = 'codex';
    c.projects = ['a', 'b', 'c', 'd'].map((id, sidebarOrder) => ({ id, name: id, sidebarOrder }));
    c.threads = c.projects.map((p) => ({ id: 'thread-' + p.id, title: p.name, projectId: p.id, status: 'IDLE' }));
    c.threads.push({ id: 'pinned-chat', title: '置顶会话', projectId: 'a', pinned: true });
    const order = () => Array.from(list.querySelectorAll('.rc-proj-menu-btn'), (b) => b.dataset.projectId);
    const toggle = (id, label) => {
      list.querySelector(`[data-project-id="${id}"]`).click();
      const action = dom.window.document.querySelector('[data-project-action=pin]');
      assert.equal(action.textContent, label);
      action.click();
      assert.equal(h.refs.projectActions, null);
    };
    h.codexCtrl.renderSidebarList();
    toggle('d', '项目置顶');
    assert.deepEqual(order(), ['d', 'a', 'b', 'c']);
    assert.equal(h.refs.overviewPane.querySelector('.rc-ov-proj-name')?.textContent, 'd');
    toggle('b', '项目置顶');
    assert.deepEqual(order(), ['b', 'd', 'a', 'c']);
    assert.equal(list.querySelectorAll('.rc-proj-pin').length, 2);
    assert.ok(list.querySelector('.rc-pinned-section').textContent.includes('置顶会话'));
    assert.deepEqual(c.projects.map((p) => p.id), ['a', 'b', 'c', 'd']);
    assert.deepEqual([...createInitialCodexState().pinnedProjectIds].sort(), ['b', 'd']);
    assert.equal(createInitialAppState().pinnedProjectIds.size, 0);
    c.projects.forEach((p) => { p.sidebarOrder = 3 - p.sidebarOrder; });
    h.codexCtrl.renderSidebarList();
    assert.deepEqual(order(), ['d', 'b', 'c', 'a']);
    toggle('b', '取消置顶');
    toggle('d', '取消置顶');
    assert.deepEqual(order(), ['d', 'c', 'b', 'a']);
    assert.equal(createInitialCodexState().pinnedProjectIds.size, 0);
    assert.equal(h.calls.codexSetProjectSidebarState.length, 0);
    assert.equal(h.calls.codexAnnotateThread.length, 0);
  });
});

test('AGY project menu preserves desktop ordering, collapse and chat budgets while pinning locally', async () => {
  await withDom(async (dom) => {
    const sidebarList = dom.window.document.getElementById('root'), refs = { sidebarList };
    const state = createInitialAppState();
    const projects = ['c', 'a', 'b'].map((id) => ({ id, name: '项目 ' + id }));
    Object.assign(state, {
      activeEngine: 'agy', sidebarGroupBy: 'project', tapProjects: projects, tapProjectSortMode: 'name',
      sidebarCap: { enabled: true, maxPerProject: 2, maxTotal: 4 },
      conversations: projects.flatMap(({ id }) => [1, 2].map((n) => ({ id: id + n, title: id + n, status: 'IDLE', projectId: id }))),
    });
    const opened = [];
    const render = () => renderSidebarListView({
      refs, state, resolvedLayoutMode: 'mobile',
      onToggleCollapseProject: () => assert.fail('project actions must not toggle collapse'),
      onOpenNewChatInProject: (id) => opened.push(id),
      onToggleProjectPin: (id) => { toggleProjectPin('agy', state.pinnedProjectIds, id); render(); },
    });
    const order = () => Array.from(sidebarList.querySelectorAll('.rc-proj-menu-btn'), (b) => b.dataset.projectId);
    const visible = () => Array.from(sidebarList.querySelectorAll('.rc-convo-title'), (t) => t.textContent).sort();
    const show = () => sidebarList.querySelector('[data-project-id=b]').click();
    const action = (id) => dom.window.document.querySelector(`[data-project-action="${id}"]`);
    render();
    assert.deepEqual(order(), ['c', 'a', 'b']);
    const before = visible();
    show();
    action('new-chat').click();
    assert.deepEqual(opened, ['b']);
    show();
    action('pin').dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(action('pin'), null);
    show();
    action('pin').click();
    assert.deepEqual(order(), ['b', 'c', 'a']);
    assert.deepEqual(visible(), before);
    assert.ok(createInitialAppState().pinnedProjectIds.has('b'));
    assert.equal(createInitialCodexState().pinnedProjectIds.size, 0);
    state.tapProjects = [projects[1], projects[0], projects[2]];
    render();
    assert.deepEqual(order(), ['b', 'a', 'c']);
    show();
    action('pin').click();
    assert.deepEqual(order(), ['a', 'c', 'b']);
  });
});

test('mobile project actions close on Back and hand over one history entry to new chat', async () => {
  await withDom(async (dom) => {
    let history;
    const h = makeHarness(dom, { layoutMode: 'mobile', getMobileHistory: () => history });
    h.state.activeEngine = 'codex';
    h.state.codex.hostAttached = true;
    h.state.codex.projects = [{ id: 'p1', name: '项目一' }];
    h.state.codex.threads = [{ id: 't1', projectId: 'p1', title: '会话', status: 'IDLE' }];
    history = createMobileHistoryController({
      state: h.state, getLayoutMode: () => 'mobile',
      hasOpenModal: () => Boolean(h.refs.projectActions),
      onCloseModal: () => {
        if (h.refs.projectActions) h.refs.projectActions.close({ fromHistory: true });
        else h.state.newChatOpen = false;
      },
    });
    history.bind();
    const back = async () => {
      const done = new Promise((resolve) => dom.window.addEventListener('popstate', resolve, { once: true }));
      dom.window.history.back();
      await done;
    };
    h.codexCtrl.renderSidebarList();
    const open = () => h.refs.sidebarList.querySelector('.rc-proj-menu-btn').click();
    open();
    assert.equal(dom.window.history.state.rcView, 'modal');
    await back();
    assert.equal(h.refs.projectActions, null);
    assert.equal(dom.window.history.state.rcView, 'list');
    open();
    const length = dom.window.history.length;
    dom.window.document.querySelector('[data-project-action=new-chat]').click();
    assert.equal(h.state.newChatOpen, true);
    assert.equal(dom.window.history.length, length);
    await back();
    assert.equal(h.state.newChatOpen, false);
    assert.equal(dom.window.history.state.rcView, 'list');
  });
});

test('Codex project actions open new-chat with the current project path and update on switch', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom, { layoutMode: 'mobile' });
    h.state.activeEngine = 'codex';
    h.state.codex.hostAttached = true;
    h.state.codex.projects = [
      { id: 'cp-1', name: 'agy-studio', rootPath: 'C:\\soft\\projects\\agy-studio', shortPath: 'C:\\soft\\projects\\agy-studio' },
      { id: 'cp-2', name: 'sample-app', rootPath: 'C:\\soft\\projects\\sample-app', shortPath: 'C:\\soft\\projects\\sample-app' },
    ];
    h.state.codex.threads = [
      { id: 'thr-cp-1', title: '线程1', projectId: 'cp-1', projectName: 'agy-studio', status: 'IDLE', stepCount: 1, lastModifiedTime: 1700000010000 },
      { id: 'thr-cp-2', title: '线程2', projectId: 'cp-2', projectName: 'sample-app', status: 'IDLE', stepCount: 1, lastModifiedTime: 1700000009000 },
    ];
    h.codexCtrl.renderSidebarList();

    const menuBtns = h.refs.sidebarList.querySelectorAll('.rc-proj-menu-btn');
    assert.equal(menuBtns.length, 2);
    menuBtns[0].click();
    const actions = dom.window.document.querySelectorAll('[data-project-action]');
    assert.deepEqual(Array.from(actions, (a) => a.textContent), ['新会话', '项目置顶']);
    actions[0].click();
    assert.equal(dom.window.document.querySelector('.rc-project-actions'), null);

    const pathRow = h.refs.newChatModal.querySelector('[data-role="new-chat-project-path"]');
    const pathText = h.refs.newChatModal.querySelector('.rc-modal-proj-path-text');
    const selectEl = h.refs.newChatModal.querySelector('select.rc-select');
    assert.equal(h.refs.newChatModal.classList.contains('rc-hidden'), false);
    assert.equal(pathRow?.classList.contains('rc-hidden'), false);
    assert.equal(pathText?.textContent, 'C:\\soft\\projects\\agy-studio');

    selectEl.value = 'cp-2';
    selectEl.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.equal(pathText?.textContent, 'C:\\soft\\projects\\sample-app');
  });
});

test('Cross-engine notification creation & click routing (Web onclick, __agyFocusConversation 2-arg/1-arg, SW message & sw.js)', async () => {
  const vm = await import('node:vm');
  const { bindNativeAndroidBridge, parseFocusTarget } = await import('../remote/pwa/src/native-bridge.mjs');
  const { createAlertManager } = await import('../remote/pwa/src/mobile-enhancements.mjs');

  await withDom(async (dom) => {
    const prevNotif = Object.getOwnPropertyDescriptor(globalThis, 'Notification');
    const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const prevVis = Object.getOwnPropertyDescriptor(dom.window.document, 'visibilityState');

    const createdNotifs = [];
    class MockNotification {
      static permission = 'granted';
      constructor(title, opts = {}) {
        this.title = title;
        this.opts = opts;
        this.closed = false;
        this.onclick = null;
        createdNotifs.push(this);
      }
      close() { this.closed = true; }
    }
    const swListeners = new Set();
    const mockSw = {
      addEventListener(type, fn) { if (type === 'message') swListeners.add(fn); },
      removeEventListener(type, fn) { if (type === 'message') swListeners.delete(fn); },
    };
    Object.defineProperty(globalThis, 'Notification', { configurable: true, value: MockNotification });
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { serviceWorker: mockSw } });
    Object.defineProperty(dom.window.document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    dom.window.focus = () => {};

    const h = makeHarness(dom, { layoutMode: 'mobile' });
    const agySelected = [];
    const agyAlerts = createAlertManager({
      resolveProjectName: () => 'AGYApp',
      getActiveViewedCid: () => (h.state.activeEngine !== 'codex' && h.state.mobileView === 'detail' ? h.state.selectedId || '' : ''),
      onOpenNotification: ({ id, engine }) => focusNotificationTarget(id, engine),
    });
    function focusNotificationTarget(rawCid, rawEngine = '') {
      let { engine, id } = parseFocusTarget(rawCid, rawEngine);
      if (!engine && id && !id.startsWith('__')) {
        engine = (h.state.codex?.threads || []).some((t) => t?.id === id) && !(h.state.conversations || []).some((c) => c?.id === id) ? 'codex' : 'agy';
      }
      if (engine === 'codex') return h.codexCtrl.openFromNotification(id);
      if (engine === 'agy' && h.state.activeEngine === 'codex') h.codexCtrl.switchEngine('agy');
      if (id) {
        h.state.selectedId = id;
        h.state.mobileView = 'detail';
        agySelected.push(id);
        h.renderWorkspace();
      }
      return Boolean(id);
    }

    const disposeBridge = bindNativeAndroidBridge({
      state: h.state,
      uuidRe: /^[0-9a-f-]{36}$/i,
      selectConversation: (cid) => agySelected.push(cid),
      onFocusConversation: (cid, engine) => focusNotificationTarget(cid, engine),
    });

    try {
      assert.equal(h.state.activeEngine, 'agy');
      h.state.codex.threads = [
        { id: 'thr-1', title: 'Codex 任务', status: 'RUNNING', turnActive: true, lastModifiedTime: 1700000010000 },
        { id: 'thr-run', title: '后台线程', status: 'RUNNING', turnActive: true, lastModifiedTime: 1700000009000 },
      ];

      // 1. In AGY mode, Codex completion fires Web Notification with engine:'codex' & tag 'codex-done-thr-1'
      h.codexCtrl.handleDelta({
        kind: 'codex_summaries',
        data: { changed: [{ id: 'thr-1', title: 'Codex 任务', status: 'IDLE', turnActive: false, justCompleted: true }] },
      });
      assert.equal(createdNotifs.length, 1);
      assert.equal(createdNotifs[0].opts.tag, 'codex-done-thr-1');
      assert.deepEqual(createdNotifs[0].opts.data, { cid: 'thr-1', engine: 'codex' });

      // Click Web Notification -> switches activeEngine to 'codex', persists rc:activeEngine='codex', opens thr-1 & fetches snapshot
      createdNotifs[0].onclick();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(createdNotifs[0].closed, true);
      assert.equal(h.state.activeEngine, 'codex');
      assert.equal(dom.window.localStorage.getItem('rc:activeEngine'), 'codex');
      assert.equal(h.state.mobileView, 'detail');
      assert.equal(h.state.codex.selectedThreadId, 'thr-1');
      assert.ok(h.calls.codexFetchSnapshot.includes('thr-1'));

      // 2. While in Codex mode, tapping AGY notification switches back to 'agy' and opens AGY conversation
      const agyCid = '11111111-1111-4111-8111-111111111111';
      h.state.conversations = [{ id: agyCid, title: 'AGY 任务', status: 'RUNNING', turnActive: true }];
      agyAlerts.observeConversations(h.state.conversations);
      agyAlerts.observeConversations([{ id: agyCid, title: 'AGY 任务', status: 'IDLE', turnActive: false, waitingSteps: [{ commandLine: 'npm test' }] }]);
      const agyNotif = createdNotifs.at(-1);
      assert.equal(agyNotif.opts.tag, `agy-wait-${agyCid}`);
      assert.deepEqual(agyNotif.opts.data, { cid: agyCid, engine: 'agy' });

      dom.window.__agyFocusConversation(agyCid, 'agy');
      assert.equal(h.state.activeEngine, 'agy');
      assert.equal(dom.window.localStorage.getItem('rc:activeEngine'), 'agy');
      assert.equal(h.state.selectedId, agyCid);
      assert.equal(h.state.mobileView, 'detail');
      assert.equal(agySelected.at(-1), agyCid);

      // 3. In AGY mode, 2-arg __agyFocusConversation('thr-1', 'codex') switches & fetches snapshot
      h.calls.codexFetchSnapshot.length = 0;
      h.state.codex.selectedThreadId = '';
      dom.window.__agyFocusConversation('thr-1', 'codex');
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(h.state.activeEngine, 'codex');
      assert.equal(dom.window.localStorage.getItem('rc:activeEngine'), 'codex');
      assert.equal(h.state.codex.selectedThreadId, 'thr-1');
      assert.ok(h.calls.codexFetchSnapshot.includes('thr-1'));

      // 4. Legacy 1-arg __agyFocusConversation('codex:thr-1') from AGY mode
      h.codexCtrl.switchEngine('agy');
      h.calls.codexFetchSnapshot.length = 0;
      h.state.codex.selectedThreadId = '';
      dom.window.__agyFocusConversation('codex:thr-1');
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(h.state.activeEngine, 'codex');
      assert.equal(h.state.codex.selectedThreadId, 'thr-1');
      assert.ok(h.calls.codexFetchSnapshot.includes('thr-1'));

      // 5. SW message event from AGY mode
      h.codexCtrl.switchEngine('agy');
      h.calls.codexFetchSnapshot.length = 0;
      h.state.codex.selectedThreadId = '';
      for (const fn of swListeners) fn({ data: { type: 'agy_focus_conversation', cid: 'thr-1', engine: 'codex' } });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(h.state.activeEngine, 'codex');
      assert.equal(h.state.codex.selectedThreadId, 'thr-1');
      assert.ok(h.calls.codexFetchSnapshot.includes('thr-1'));

      // 6. openFromNotification resolves __first_running__ and __first_unread__
      h.state.codex.threads = [
        { id: 'thr-1', title: 'Idle', status: 'IDLE', turnActive: false, unread: false, lastModifiedTime: 1700000010000 },
        { id: 'thr-run', title: '后台线程', status: 'RUNNING', turnActive: true, unread: false, lastModifiedTime: 1700000009000 },
        { id: 'thr-unr', title: '未读线程', status: 'IDLE', turnActive: false, unread: true, lastModifiedTime: 1700000008000 },
      ];
      h.codexCtrl.openFromNotification('__first_running__');
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(h.state.codex.selectedThreadId, 'thr-run');

      h.codexCtrl.openFromNotification('__first_unread__');
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(h.state.codex.selectedThreadId, 'thr-unr');

      // 7. Service Worker sw.js notificationclick: focuses open client or opens /?focus=
      const swSrc = fs.readFileSync(path.join(REPO_ROOT, 'remote', 'pwa', 'sw.js'), 'utf8');
      const swHooks = {};
      const swFocused = [];
      const swPosted = [];
      const swOpened = [];
      let swClients = [{ visibilityState: 'visible', async focus() { swFocused.push(this); }, postMessage(m) { swPosted.push(m); } }];
      vm.runInContext(swSrc, vm.createContext({
        self: {
          location: { origin: 'https://remote.test' },
          addEventListener(t, fn) { swHooks[t] = fn; },
          clients: {
            matchAll: async () => swClients,
            openWindow: async (url) => { swOpened.push(url); },
          },
        },
        caches: { open: async () => ({}), keys: async () => [] },
        URL, Set, Promise,
      }));
      assert.equal(typeof swHooks.notificationclick, 'function');
      let waitP = null;
      let closedFlag = false;
      swHooks.notificationclick({
        notification: { tag: 'codex-done-thr-1', data: null, close() { closedFlag = true; } },
        waitUntil(p) { waitP = p; },
      });
      await waitP;
      assert.equal(closedFlag, true);
      assert.equal(swFocused.length, 1);
      assert.deepEqual(JSON.parse(JSON.stringify(swPosted)), [{ type: 'agy_focus_conversation', cid: 'thr-1', engine: 'codex' }]);

      swClients = [];
      swHooks.notificationclick({
        notification: { tag: 'codex-wait-thr-1', data: { cid: 'thr-1', engine: 'codex' }, close() {} },
        waitUntil(p) { waitP = p; },
      });
      await waitP;
      assert.deepEqual(JSON.parse(JSON.stringify(swOpened)), ['/?focus=codex%3Athr-1']);

      // 8. app.mjs static wiring check
      const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'remote', 'pwa', 'src', 'app.mjs'), 'utf8');
      assert.match(appSrc, /function focusNotificationTarget\(/);
      assert.match(appSrc, /onOpenNotification:\s*\(\{\s*id,\s*engine\s*\}\)\s*=>\s*focusNotificationTarget\(id,\s*engine\)/);
      assert.match(appSrc, /onFocusConversation:\s*\(cid,\s*engine\)\s*=>\s*focusNotificationTarget\(cid,\s*engine\)/);
    } finally {
      disposeBridge();
      assert.equal(swListeners.size, 0, 'dispose must clean up SW message listener');
      if (prevNotif) Object.defineProperty(globalThis, 'Notification', prevNotif); else delete globalThis.Notification;
      if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav); else delete globalThis.navigator;
      if (prevVis) Object.defineProperty(dom.window.document, 'visibilityState', prevVis);
    }
  });
});

test('stale Codex activeTurnId (>15s without live stream) clears on refresh, codex_summaries idle, handleResume & onReconnected', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom, { layoutMode: 'mobile' });
    h.codexCtrl.switchEngine('codex');
    await h.codexCtrl.refreshAll();

    // 1. Seed a stale RUNNING thread + stale snapshot + expired (>15s) stream (simulating missed turn/completed on subagent thread)
    const staleAt = Date.now() - 30_000;
    h.state.codex.threads = [
      { id: 'thr-sub', title: '启动一个aubagent，让它写...', projectId: 'cproj-1', projectName: 'CodexApp', status: 'RUNNING', isRunning: true, turnActive: true, activeTurnId: 'turn-stale-1', stepCount: 15, lastModifiedTime: staleAt },
    ];
    h.state.codex.snapshots['thr-sub'] = { threadId: 'thr-sub', hydrated: true, steps: [], turns: [], activeTurnId: 'turn-stale-1', turnActive: true, status: 'RUNNING', hasMore: false, backwardsCursor: null, source: 'codex' };
    h.state.codex.streams['thr-sub'] = { activeTurnId: 'turn-stale-1', status: 'RUNNING', updatedAt: staleAt, itemsById: Object.create(null), order: [] };

    h.wsClient.codexListThreads = async () => {
      h.calls.codexListThreads += 1;
      return {
        ok: true,
        hostAttached: true,
        projects: [{ id: 'cproj-1', name: 'CodexApp', rootPath: 'C:/repo/codex-app' }],
        threads: [{ id: 'thr-sub', title: '启动一个aubagent，让它写...', projectId: 'cproj-1', projectName: 'CodexApp', status: 'idle', isRunning: false, turnActive: false, activeTurnId: null, stepCount: 15, lastModifiedTime: staleAt }],
      };
    };

    await h.codexCtrl.refreshAll();
    const afterRefresh = h.state.codex.threads.find((t) => t.id === 'thr-sub');
    assert.equal(afterRefresh?.isRunning, false, 'stale >15s activeTurnId must not override authoritative idle listThreads');
    assert.equal(afterRefresh?.turnActive, false);
    assert.equal(afterRefresh?.activeTurnId, '');
    assert.equal(h.state.codex.snapshots['thr-sub'].turnActive, false, 'stale snapshot turnActive must be cleared');
    assert.equal(h.state.codex.snapshots['thr-sub'].activeTurnId, '', 'stale snapshot activeTurnId must be cleared');
    assert.equal(h.state.codex.streams['thr-sub'].status, 'idle', 'stale stream status must be cleared');
    const row = Array.from(h.refs.sidebarList.querySelectorAll('.rc-convo-item')).find((el) => el.textContent.includes('aubagent'));
    assert.equal(row?.querySelector('.rc-convo-dot')?.getAttribute('data-running'), 'false');

    // 2. Stale (>15s) thread also clears on codex_summaries idle even without justCompleted:true
    h.state.codex.threads[0] = { ...afterRefresh, status: 'RUNNING', isRunning: true, turnActive: true, activeTurnId: 'turn-stale-2' };
    h.state.codex.streams['thr-sub'] = { activeTurnId: 'turn-stale-2', status: 'RUNNING', updatedAt: staleAt, itemsById: Object.create(null), order: [] };
    h.codexCtrl.handleDelta({ kind: 'codex_summaries', data: { changed: [{ id: 'thr-sub', status: 'idle', isRunning: false, turnActive: false, activeTurnId: null }] } });
    assert.equal(h.state.codex.threads[0].turnActive, false, 'expired activeTurnId must clear on thread/status/changed idle');

    // 3. handleResume (list view) and onReconnected both refresh thread list and reconcile stale RUNNING
    h.state.mobileView = 'list';
    h.state.codex.threads[0] = { ...afterRefresh, status: 'RUNNING', isRunning: true, turnActive: true, activeTurnId: 'turn-stale-3' };
    const listBeforeResume = h.calls.codexListThreads;
    await h.codexCtrl.handleResume();
    assert.ok(h.calls.codexListThreads > listBeforeResume, 'handleResume must refresh Codex thread list');
    assert.equal(h.state.codex.threads[0].turnActive, false);

    h.state.codex.threads[0] = { ...afterRefresh, status: 'RUNNING', isRunning: true, turnActive: true, activeTurnId: 'turn-stale-4' };
    const listBeforeReconn = h.calls.codexListThreads;
    await h.codexCtrl.onReconnected();
    assert.ok(h.calls.codexListThreads > listBeforeReconn, 'onReconnected must refresh Codex thread list');
    assert.equal(h.state.codex.threads[0].turnActive, false);
  });
});

test('Composer attachment strip click-to-preview works for images & uploaded files in both AGY and Codex without interfering with remove', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom, { layoutMode: 'mobile' });
    const realViewerState = createInitialViewerState();
    h.state.viewer = realViewerState;
    const realViewerCtrl = createViewerController({
      state: h.state,
      getHostEl: () => h.refs.viewerDrawer,
      getWsClient: () => ({
        async requestDownloadTicket() { return { ok: true, url: '/api/dl?t=1' }; },
      }),
      canSteer: () => true,
      getActiveEngine: () => h.state.activeEngine,
    });
    const previewCalls = [];
    const origOpen = realViewerCtrl.openFilePreview;
    realViewerCtrl.openFilePreview = async (opts) => {
      previewCalls.push(opts);
      return origOpen(opts);
    };
    h.viewerCtrl.openFilePreview = realViewerCtrl.openFilePreview;

    const imgUrl = 'data:image/jpeg;base64,AAAA';

    // 1. Codex path via codexCtrl.syncComposerControls()
    h.codexCtrl.switchEngine('codex');
    await h.codexCtrl.refreshAll();
    await h.codexCtrl.selectThread('thr-1');
    h.state.codex.draftMedia = [
      { id: 'img-1', kind: 'image', name: '14313.jpg', mimeType: 'image/jpeg', dataBase64: 'AAAA', previewUrl: imgUrl, sizeBytes: 109_568 },
      { id: 'file-1', kind: 'file', name: 'notes.md', hostPath: 'C:/repo/codex-app/notes.md', sizeBytes: 2048 },
      { id: 'file-up', kind: 'file', name: 'uploading.pdf', uploading: true, sizeBytes: 4096 },
    ];
    h.codexCtrl.syncComposerControls();

    const chips = Array.from(h.refs.mediaStrip.querySelectorAll('.rc-media-chip'));
    assert.equal(chips.length, 3);
    assert.equal(chips[0].classList.contains('is-previewable'), true);
    assert.equal(chips[1].classList.contains('is-previewable'), true);
    assert.equal(chips[2].classList.contains('is-previewable'), false, 'uploading item must not be previewable');
    assert.equal(chips[2].querySelector('.rc-media-preview-btn'), null);

    // Click image preview button -> opens viewer drawer with data URL image + size header
    chips[0].querySelector('.rc-media-preview-btn').click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(previewCalls.length, 1);
    assert.equal(previewCalls[0].provider, 'codex');
    assert.equal(previewCalls[0].title, '14313.jpg');
    assert.equal(previewCalls[0].url, imgUrl);
    assert.equal(h.state.viewer.open, true);
    assert.equal(h.state.viewer.tab, 'file');
    assert.equal(h.refs.viewerDrawer.querySelector('.rc-viewer-preview-img')?.getAttribute('src'), imgUrl);
    assert.match(h.refs.viewerDrawer.textContent, /14313\.jpg/);
    assert.match(h.refs.viewerDrawer.textContent, /107 KB/);

    // Close preview, then click × remove -> removes item WITHOUT reopening preview
    realViewerCtrl.close();
    assert.equal(h.state.viewer.open, false);
    const countBeforeRemove = previewCalls.length;
    h.refs.mediaStrip.querySelector('.rc-media-chip .rc-media-rm').click();
    assert.equal(h.state.codex.draftMedia.length, 2);
    assert.equal(previewCalls.length, countBeforeRemove, 'clicking remove button must not trigger preview');

    // Click uploaded file chip -> invokes openFilePreview with hostPath
    h.refs.mediaStrip.querySelector('.rc-media-chip.is-file .rc-media-preview-btn').click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(previewCalls.at(-1)?.filePath, 'C:/repo/codex-app/notes.md');
    assert.equal(previewCalls.at(-1)?.provider, 'codex');
    realViewerCtrl.close();

    // 2. AGY path via renderMediaPreviewStrip + viewerCtrl + static wiring in app.mjs
    h.state.activeEngine = 'agy';
    h.state.selectedId = '11111111-1111-4111-8111-111111111111';
    const agyMedia = [{ id: 'agy-1', name: 'screen.png', mimeType: 'image/png', dataBase64: 'AAAA', previewUrl: 'data:image/png;base64,AAAA', sizeBytes: 51_200 }];
    let removedId = '';
    renderMediaPreviewStrip(h.refs.mediaStrip, agyMedia, {
      onRemove: (id) => { removedId = id; },
      onPreview: (item) => realViewerCtrl.openFilePreview({ cascadeId: h.state.selectedId, filePath: item.previewUrl, url: item.previewUrl, title: item.name, bytes: item.sizeBytes }),
    });
    h.refs.mediaStrip.querySelector('.rc-media-preview-btn').click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(h.state.viewer.open, true);
    assert.equal(h.refs.viewerDrawer.querySelector('.rc-viewer-preview-img')?.getAttribute('src'), 'data:image/png;base64,AAAA');
    realViewerCtrl.close();
    h.refs.mediaStrip.querySelector('.rc-media-rm').click();
    assert.equal(removedId, 'agy-1');
    assert.equal(h.state.viewer.open, false);

    const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'remote', 'pwa', 'src', 'app.mjs'), 'utf8');
    assert.match(appSrc, /renderMediaPreviewStrip\(refs\.mediaStrip, state\.draftMedia,[\s\S]{0,400}onPreview:/);
    assert.match(appSrc, /maxMediaCount:\s*normalizeMaxAttachments\(state\.maxAttachments\)/);
  });
});

test('Attachment count limit defaults to 6, is configurable (1-12), syncs with Custom Themes, and is enforced across AGY, Codex & Gateway', async () => {
  await withDom(async (dom) => {
    // 1. Normalizer & localStorage default = 6, clamp [1, 12]
    assert.equal(normalizeMaxAttachments(undefined), 6);
    assert.equal(normalizeMaxAttachments(0), 1);
    assert.equal(normalizeMaxAttachments(99), 12);
    assert.equal(normalizeMaxAttachments(8.4), 8);
    assert.equal(readMaxAttachments(), 6);
    assert.equal(writeMaxAttachments(9), 9);
    assert.equal(readMaxAttachments(), 9);
    writeMaxAttachments(6);

    // 2. Custom Theme persistence saves & restores maxAttachments (and legacy themes default to 6)
    const saved = saveCustomTheme({ name: '多图主题', theme: 'dark', palette: 'obsidian', wallpaper: 'none', maxAttachments: 10 }, []);
    assert.equal(saved.ok, true);
    assert.equal(saved.theme.maxAttachments, 10);
    const loadedThemes = readCustomThemes();
    assert.equal(loadedThemes[0]?.maxAttachments, 10);
    const legacySaved = saveCustomTheme({ name: '旧主题', theme: 'light', palette: 'linen', wallpaper: 'none' }, loadedThemes);
    assert.equal(legacySaved.theme.maxAttachments, 6);

    // 3. Settings UI (composerFooter submenu under appearance) renders slider & updates live
    const menuHost = dom.window.document.createElement('div');
    dom.window.document.body.appendChild(menuHost);
    const sliderEvents = [];
    renderMobileMoreMenu(menuHost, {
      open: true,
      section: 'appearance',
      maxAttachments: 9,
      onSelectSection: () => {},
      onSelectMaxAttachments: (val, meta) => sliderEvents.push({ val, meta }),
      onToggleComposerFooterItem: () => {},
    });
    assert.match(menuHost.textContent, /附件 9/);

    renderMobileMoreMenu(menuHost, {
      open: true,
      section: 'composerFooter',
      maxAttachments: 9,
      onSelectSection: () => {},
      onSelectMaxAttachments: (val, meta) => sliderEvents.push({ val, meta }),
      onToggleComposerFooterItem: () => {},
    });
    const slider = menuHost.querySelector('input[type="range"][aria-label="单次附件数量上限"]');
    assert.ok(slider, 'composerFooter settings submenu must render max attachments slider');
    assert.equal(slider.min, '1');
    assert.equal(slider.max, '12');
    assert.equal(slider.value, '9');
    slider.value = '11';
    slider.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    slider.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.deepEqual(sliderEvents, [
      { val: 11, meta: { commit: false } },
      { val: 11, meta: { commit: true } },
    ]);

    // 4. Footer badge & Codex/AGY enforcement follow state.maxAttachments
    const h = makeHarness(dom, { layoutMode: 'mobile' });
    h.codexCtrl.switchEngine('codex');
    await h.codexCtrl.refreshAll();
    await h.codexCtrl.selectThread('thr-1');

    // Default limit = 6 -> 2 attached shows "+ 2/6" and attach image remains enabled
    h.state.codex.draftMedia = Array.from({ length: 2 }, (_, i) => ({ id: `m-${i}`, kind: 'image', name: `${i}.png`, previewUrl: 'data:image/png;base64,AAAA' }));
    h.codexCtrl.syncComposerControls();
    assert.match(h.refs.composerFooter.textContent, /\+\s*2\/6/);

    // Raise configured limit to 8 -> 6 attached is NOT full, 8 attached blocks 9th with dynamic message
    h.state.maxAttachments = 8;
    h.state.codex.draftMedia = Array.from({ length: 6 }, (_, i) => ({ id: `m-${i}`, kind: 'image', name: `${i}.png`, previewUrl: 'data:image/png;base64,AAAA' }));
    h.codexCtrl.syncComposerControls();
    assert.match(h.refs.composerFooter.textContent, /\+\s*6\/8/);
    h.refs.composerFooter.querySelector('.rc-attach-btn').click();
    assert.equal(h.refs.attachPopover.querySelector('[data-attach-kind="image"]')?.disabled, false);
    h.refs.composerFooter.querySelector('.rc-attach-btn').click();

    h.state.codex.draftMedia = Array.from({ length: 8 }, (_, i) => ({ id: `m-${i}`, kind: 'image', name: `${i}.png`, previewUrl: 'data:image/png;base64,AAAA' }));
    await h.codexCtrl.attachFiles([{ name: 'ninth.png', type: 'image/png', size: 100 }]);
    assert.equal(h.state.actionError, '单次最多附带 8 个附件');

    // AGY convo-actions respects state.maxAttachments = 8 as well
    h.state.activeEngine = 'agy';
    h.state.selectedId = '11111111-1111-4111-8111-111111111111';
    h.state.draftMedia = Array.from({ length: 8 }, (_, i) => ({ id: `a-${i}`, name: `${i}.png`, previewUrl: 'data:image/png;base64,AAAA' }));
    h.state.actionError = '';
    const agyActions = createConvoActionHandlers({
      state: h.state,
      getWsClient: () => h.wsClient,
      canSteer: () => true,
      getActiveEngine: () => 'agy',
      getCodexCtrl: () => h.codexCtrl,
      createIdempotencyKey: () => 'idem-att',
      setActionNotice: () => {},
      syncComposerControls: () => {},
      renderDetailTimeline: () => {},
      fetchAndRenderSnapshot: () => {},
      refreshAllData: () => {},
    });
    await agyActions.attachImageFiles([{ name: 'ninth.png', type: 'image/png', size: 100 }]);
    assert.equal(h.state.actionError, '单次最多附带 8 个附件');

    // Static check: app.mjs captures & restores maxAttachments with Custom Themes
    const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'remote', 'pwa', 'src', 'app.mjs'), 'utf8');
    assert.match(appSrc, /maxAttachments:\s*normalizeMaxAttachments\(state\.maxAttachments\)/);
    assert.match(appSrc, /if\s*\(pack\.maxAttachments\s*!==\s*undefined\)/);

    // 5. Gateway Codex RPC handler accepts 6 & 12 images and rejects 13 with too_many_media_items
    let sentMediaCount = 0;
    const rpc = createCodexRpcHandler({
      codexAdapter: {
        async sendMessage({ media }) {
          sentMediaCount = Array.isArray(media) ? media.length : 0;
          return { ok: true, turnId: 'turn-m' };
        },
      },
      auditLog: { append() {} },
    });
    const mkImgs = (n) => Array.from({ length: n }, (_, i) => ({ name: `p${i}.png`, mimeType: 'image/png', dataBase64: 'AAAA' }));
    const rpcCtx = { device: { deviceId: 'dev-1', role: 'steer' } };
    const res6 = await rpc.handle('codex.thread.send', { threadId: 'thr-1', text: 'six', media: mkImgs(6) }, rpcCtx);
    assert.equal(res6.ok, true);
    assert.equal(sentMediaCount, 6);

    const res12 = await rpc.handle('codex.thread.send', { threadId: 'thr-1', text: 'twelve', media: mkImgs(12) }, rpcCtx);
    assert.equal(res12.ok, true);
    assert.equal(sentMediaCount, 12);

    const res13 = await rpc.handle('codex.thread.send', { threadId: 'thr-1', text: 'thirteen', media: mkImgs(13) }, rpcCtx);
    assert.equal(res13.ok, false);
    assert.equal(res13.error, 'too_many_media_items');
  });
});

test('Gallery image preview supports pinch-to-zoom, focal double-tap, zoomed pan with bounds, wheel zoom, toolbar steps & swipe-close isolation', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom, { layoutMode: 'mobile' });
    h.state.viewer = createInitialViewerState();
    const realViewerCtrl = createViewerController({
      state: h.state,
      getHostEl: () => h.refs.viewerDrawer,
      getWsClient: () => null,
      canSteer: () => true,
      getActiveEngine: () => 'codex',
    });

    await realViewerCtrl.openFilePreview({
      cascadeId: 'thr-1',
      provider: 'codex',
      filePath: 'data:image/png;base64,AAAA',
      url: 'data:image/png;base64,AAAA',
      title: 'gallery.png',
      bytes: 64_000,
    });

    const drawer = h.refs.viewerDrawer;
    const sheet = drawer.querySelector('.rc-viewer-sheet.is-file-preview.is-image-preview');
    const box = drawer.querySelector('.rc-viewer-preview-box.is-gallery');
    const stage = drawer.querySelector('.rc-viewer-preview-stage');
    const img = drawer.querySelector('.rc-viewer-preview-img');
    const zoomOutBtn = drawer.querySelector('button[aria-label="缩小图片"]');
    const zoomLabelBtn = drawer.querySelector('.rc-vf-z');
    const zoomInBtn = drawer.querySelector('button[aria-label="放大图片"]');
    assert.ok(sheet && box && stage && img && zoomOutBtn && zoomLabelBtn && zoomInBtn);

    // Mock deterministic 300x400 stage and 300x300 fitted image layout for exact geometry assertions
    stage.getBoundingClientRect = () => ({ left: 0, top: 100, width: 300, height: 400, right: 300, bottom: 500 });
    Object.defineProperty(stage, 'clientWidth', { configurable: true, value: 300 });
    Object.defineProperty(stage, 'clientHeight', { configurable: true, value: 400 });
    Object.defineProperty(img, 'offsetWidth', { configurable: true, value: 300 });
    Object.defineProperty(img, 'offsetHeight', { configurable: true, value: 300 });

    const mkTouch = (type, pts, changed = pts) =>
      Object.assign(new dom.window.Event(type, { bubbles: true, cancelable: true }), {
        touches: pts.map(([x, y]) => ({ clientX: x, clientY: y })),
        changedTouches: changed.map(([x, y]) => ({ clientX: x, clientY: y })),
      });
    const parseTransform = () => {
      const m = /translate3d\(([-\d.]+)px,\s*([-\d.]+)px,\s*0(?:px)?\)\s*scale\(([-\d.]+)\)/.exec(img.style.transform || '');
      return m ? { tx: Number(m[1]), ty: Number(m[2]), scale: Number(m[3]) } : { tx: 0, ty: 0, scale: 1 };
    };

    // Initial state: 100%, zoom-out disabled, zoom-in enabled
    assert.equal(zoomLabelBtn.textContent, '100%');
    assert.equal(zoomOutBtn.disabled, true);
    assert.equal(zoomInBtn.disabled, false);

    // 1. Two-finger pinch zoom (distance 100px -> 250px => 2.5x)
    stage.dispatchEvent(mkTouch('touchstart', [[100, 300], [200, 300]]));
    assert.equal(box.classList.contains('is-pinching'), true);
    stage.dispatchEvent(mkTouch('touchmove', [[25, 300], [275, 300]]));
    assert.equal(box.classList.contains('is-zoomed'), true);
    assert.ok(Math.abs(parseTransform().scale - 2.5) < 0.05);
    assert.equal(zoomLabelBtn.textContent, '250% · 还原');
    assert.equal(zoomOutBtn.disabled, false);
    stage.dispatchEvent(mkTouch('touchend', [], [[25, 300], [275, 300]]));
    assert.equal(box.classList.contains('is-pinching'), false);
    assert.equal(box.classList.contains('is-zoomed'), true);
    assert.ok(Math.abs(parseTransform().scale - 2.5) < 0.05);

    // 2. While zoomed, 1-finger drag pans image and is clamped to bounds WITHOUT moving sheet
    stage.dispatchEvent(mkTouch('touchstart', [[150, 300]]));
    stage.dispatchEvent(mkTouch('touchmove', [[230, 360]]));
    assert.equal(sheet.style.transform, '', 'zoomed image pan must not drag sheet down');
    assert.ok(parseTransform().tx > 50);
    assert.ok(parseTransform().ty > 40);
    // Drag far beyond right/bottom edge -> clamped on release to maxTx=(300*2.5-300)/2=225, maxTy=(300*2.5-400)/2=175
    stage.dispatchEvent(mkTouch('touchmove', [[700, 900]]));
    stage.dispatchEvent(mkTouch('touchend', [], [[700, 900]]));
    assert.ok(parseTransform().tx <= 225.1 && parseTransform().tx >= 224.9, `expected clamped tx=225, got ${parseTransform().tx}`);
    assert.ok(parseTransform().ty <= 175.1 && parseTransform().ty >= 174.9, `expected clamped ty=175, got ${parseTransform().ty}`);
    assert.equal(h.state.viewer.open, true);

    // 3. While zoomed, pinch below 1x snaps cleanly back to 100% centered on release
    stage.dispatchEvent(mkTouch('touchstart', [[50, 300], [250, 300]]));
    stage.dispatchEvent(mkTouch('touchmove', [[130, 300], [170, 300]]));
    stage.dispatchEvent(mkTouch('touchend', [], [[130, 300], [170, 300]]));
    assert.equal(box.classList.contains('is-zoomed'), false);
    assert.equal(img.style.transform, '');
    assert.equal(zoomLabelBtn.textContent, '100%');

    // 4. Touch single tap does NOT zoom; synthetic post-touch click is suppressed; double-tap zooms to 2.5x at tap focal point
    stage.dispatchEvent(mkTouch('touchstart', [[220, 260]]));
    stage.dispatchEvent(mkTouch('touchend', [], [[220, 260]]));
    img.click(); // synthetic post-touch click should be ignored
    assert.equal(box.classList.contains('is-zoomed'), false, 'single touch tap must not zoom');

    stage.dispatchEvent(mkTouch('touchstart', [[220, 260]]));
    stage.dispatchEvent(mkTouch('touchend', [], [[220, 260]]));
    assert.equal(box.classList.contains('is-zoomed'), true, 'double-tap must zoom in');
    const afterDbl = parseTransform();
    assert.ok(Math.abs(afterDbl.scale - 2.5) < 0.05);
    assert.ok(afterDbl.tx < 0, 'focal double-tap right of center must shift image left so tapped point stays centered');

    // Wait briefly? No, immediate 2 taps within 280ms resets to 1x
    stage.dispatchEvent(mkTouch('touchstart', [[220, 260]]));
    stage.dispatchEvent(mkTouch('touchend', [], [[220, 260]]));
    stage.dispatchEvent(mkTouch('touchstart', [[220, 260]]));
    stage.dispatchEvent(mkTouch('touchend', [], [[220, 260]]));
    assert.equal(box.classList.contains('is-zoomed'), false, 'second double-tap must reset to 1x');

    // 5. Floating toolbar + / - / reset buttons & desktop wheel zoom
    zoomInBtn.click();
    assert.equal(box.classList.contains('is-zoomed'), true);
    assert.ok(parseTransform().scale > 1.4);
    zoomOutBtn.click();
    assert.equal(box.classList.contains('is-zoomed'), false);

    const wheelIn = Object.assign(new dom.window.Event('wheel', { bubbles: true, cancelable: true }), { deltaY: -200, clientX: 150, clientY: 300 });
    stage.dispatchEvent(wheelIn);
    assert.equal(box.classList.contains('is-zoomed'), true);
    assert.ok(parseTransform().scale > 1.3);
    zoomLabelBtn.click();
    assert.equal(box.classList.contains('is-zoomed'), false);

    // 6. While zoomed, dragging top grabber STILL dismisses sheet cleanly
    zoomInBtn.click();
    assert.equal(box.classList.contains('is-zoomed'), true);
    const grabber = sheet.querySelector('.rc-viewer-grabber');
    grabber.dispatchEvent(mkTouch('touchstart', [[150, 80]]));
    grabber.dispatchEvent(mkTouch('touchmove', [[150, 175]]));
    grabber.dispatchEvent(mkTouch('touchend', [], [[150, 175]]));
    assert.equal(h.state.viewer.open, false);
  });
});

test('renderNewChatModal renders animated spinner, shimmer sheen, pulsing dots & top progress bar when busy (shared by AGY & Codex)', async () => {
  await withDom(async (dom) => {
    const host = dom.window.document.createElement('div');
    dom.window.document.body.appendChild(host);

    // Idle state: no spinner/dots/busyBar, clean label 开始对话
    renderNewChatModal(host, { open: true, online: true, promptText: '新任务', busy: false });
    const card = host.querySelector('.rc-modal-card');
    const submitBtn = host.querySelector('.rc-new-chat-submit');
    const spinner = submitBtn.querySelector('.rc-submit-spinner');
    const label = submitBtn.querySelector('.rc-submit-label');
    const dots = submitBtn.querySelector('.rc-submit-dots');
    const busyBar = card.querySelector('.rc-modal-busy-bar');
    assert.equal(card.getAttribute('data-busy'), 'false');
    assert.equal(submitBtn.getAttribute('data-busy'), 'false');
    assert.equal(submitBtn.getAttribute('aria-busy'), 'false');
    assert.equal(submitBtn.disabled, false);
    assert.equal(label.textContent, '开始对话');
    assert.equal(spinner.classList.contains('rc-hidden'), true);
    assert.equal(dots.classList.contains('rc-hidden'), true);
    assert.equal(busyBar.classList.contains('rc-hidden'), true);

    // Busy state: stays vibrant with spinner + 正在启动 + 3 animated dots + top progress glide bar
    renderNewChatModal(host, { open: true, online: true, promptText: '新任务', busy: true });
    assert.equal(card.getAttribute('data-busy'), 'true');
    assert.equal(submitBtn.getAttribute('data-busy'), 'true');
    assert.equal(submitBtn.getAttribute('aria-busy'), 'true');
    assert.equal(submitBtn.disabled, true);
    assert.equal(label.textContent, '正在启动');
    assert.equal(label.textContent.includes('…'), false, 'must replace static ellipsis with animated dots');
    assert.equal(spinner.classList.contains('rc-hidden'), false);
    assert.equal(dots.classList.contains('rc-hidden'), false);
    assert.equal(dots.querySelectorAll('.rc-submit-dot').length, 3);
    assert.equal(busyBar.classList.contains('rc-hidden'), false);

    // Returning to idle restores 开始对话 & hides animations
    renderNewChatModal(host, { open: true, online: true, promptText: '新任务', busy: false });
    assert.equal(submitBtn.getAttribute('data-busy'), 'false');
    assert.equal(label.textContent, '开始对话');
    assert.equal(spinner.classList.contains('rc-hidden'), true);
    assert.equal(dots.classList.contains('rc-hidden'), true);
    assert.equal(busyBar.classList.contains('rc-hidden'), true);

    // Static CSS checks: vibrant opacity:1 on busy, shimmer/spin/dots keyframes, reduced-motion support, no :has()
    const css = fs.readFileSync(path.join(REPO_ROOT, 'remote/pwa/src/styles/composer-controls.css'), 'utf8');
    assert.match(css, /\.rc-new-chat-submit\[data-busy="true"\]:disabled\s*\{\s*opacity:\s*1/);
    assert.match(css, /@keyframes rc-btn-sheen/);
    assert.match(css, /@keyframes rc-modal-glide/);
    assert.match(css, /prefers-reduced-motion:\s*reduce/);
    assert.equal(css.includes(':has('), false);
    assert.equal(/height:\s*100dvh/.test(css), false);
  });
});

test('Codex sidebar hides + 新建项目 button even when online with steer role while preserving per-project + new chat', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom);
    h.codexCtrl.switchEngine('codex');
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(h.refs.sidebarList.querySelector('.rc-sec-action-btn'), null, 'Codex sidebar must not render + 新建项目 button');
    assert.ok(h.refs.sidebarList.querySelector('.rc-proj-menu-btn'), 'Codex sidebar must keep per-project actions');
  });
});

test('Codex timeline renders clean <heartbeat> cards without XML tags, supports clickable codex://threads/ links, suppresses unread on silentHeartbeat, and formats codex_rpc_error details', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom);
    h.state.activeEngine = 'codex';
    h.state.codex.hostAttached = true;
    const tidA = '01a25a0e-00d5-7dc1-be15-34c80d1daa35';
    const tidB = '01a25a1a-8b74-7842-9e79-b27cb03e1d0a';
    h.state.codex.threads = [
      { id: tidA, title: '向 test-pro 首个会话问好', projectId: 'p1', projectName: 'test', status: 'IDLE', stepCount: 2, lastModifiedTime: Date.now() },
      { id: tidB, title: 'agy异常继续', projectId: 'p1', projectName: 'test', status: 'IDLE', stepCount: 2, lastModifiedTime: Date.now() - 1000 },
    ];
    h.wsClient.codexFetchSnapshot = async (tid) => {
      h.calls.codexFetchSnapshot.push(tid);
      if (tid === tidA) {
        return {
          ok: true,
          thread: { id: tidA, title: '向 test-pro 首个会话问好', status: 'IDLE' },
          steps: [
            { itemId: 'm-link', type: 'agentMessage', text: `已把原巡检任务迁到[你指定的会话](codex://threads/${tidB})。` },
          ],
        };
      }
      return {
        ok: true,
        thread: { id: tidB, title: 'agy异常继续', status: 'IDLE' },
        steps: [
          { itemId: 'm-trig', type: 'userMessage', content: [{ type: 'text', text: '<heartbeat><current_time_iso>2026-12-09T15:59:18.828Z</current_time_iso><instructions>巡检服务</instructions></heartbeat>' }] },
          { itemId: 'm-hb-silent', type: 'agentMessage', text: '<heartbeat>\n  <automation_id>automation-3</automation_id>\n  <decision>DONT_NOTIFY</decision>\n  <message>本次触发时间已过北京时间 08:00，按要求跳过，不补发。</message>\n</heartbeat>' },
          { itemId: 'm-hb-notify', type: 'agentMessage', text: '<heartbeat><automation_id>automation-4</automation_id><decision>NOTIFY</decision><message>服务已自动拉起</message></heartbeat>' },
        ],
      };
    };

    // 1. Thread A renders clickable codex://threads/... link and jumps to Thread B on click
    await h.codexCtrl.selectThread(tidA);
    const linkBtn = h.refs.timeline.querySelector('.rc-md-thread-link');
    assert.ok(linkBtn, 'must render codex://threads/... as clickable button');
    assert.ok(linkBtn.textContent.includes('你指定的会话'));
    assert.equal(h.refs.timeline.textContent.includes('codex://threads/'), false, 'must not leak raw codex:// URL');

    linkBtn.click();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(h.state.codex.selectedThreadId, tidB, 'clicking codex://threads/ link switches to target thread');

    // 2. Thread B renders clean heartbeat cards & trigger collapsible with ZERO raw XML tags
    const tlText = h.refs.timeline.textContent;
    assert.equal(tlText.includes('<heartbeat>'), false);
    assert.equal(tlText.includes('<decision>'), false);
    assert.equal(tlText.includes('<automation_id>'), false);
    assert.ok(tlText.includes('本次触发时间已过北京时间 08:00，按要求跳过，不补发。'));
    assert.ok(tlText.includes('服务已自动拉起'));
    const silentCard = h.refs.timeline.querySelector('.rc-codex-hb-card[data-decision="DONT_NOTIFY"]');
    const notifyCard = h.refs.timeline.querySelector('.rc-codex-hb-card[data-decision="NOTIFY"]');
    const trigDetails = h.refs.timeline.querySelector('details.rc-codex-hb-trigger');
    assert.ok(silentCard, 'must render DONT_NOTIFY heartbeat card');
    assert.ok(silentCard.textContent.includes('静默跳过'));
    assert.ok(silentCard.textContent.includes('automation-3'));
    assert.ok(notifyCard, 'must render NOTIFY heartbeat card');
    assert.ok(notifyCard.textContent.includes('任务通知'));
    assert.ok(trigDetails, 'must render user heartbeat trigger as collapsible details');

    // 3. Streaming partial <heartbeat> does not flash raw XML tags
    h.codexCtrl.handleDelta({
      kind: 'codex_stream',
      data: { threadId: tidB, turnId: 't-s1', itemId: 'itm-hb-stream', channel: 'agent_text', delta: '<heartbeat>\n<automation_id>automation-3</automation_id>\n<decision>DONT_NOTIFY</decision>\n<message>正在检查' },
    });
    assert.equal(h.refs.timeline.textContent.includes('<heartbeat>'), false, 'streaming heartbeat must not flash raw XML');
    assert.ok(h.refs.timeline.textContent.includes('正在检查'));

    // 4. silentHeartbeat turn/summary on background thread A must NOT mark thread A unread
    h.codexCtrl.handleDelta({ kind: 'codex_summaries', data: { changed: [{ id: tidA, status: 'IDLE', isRunning: false, turnActive: false, unread: false, silentHeartbeat: true }] } });
    h.codexCtrl.handleDelta({ kind: 'codex_turn', data: { threadId: tidA, phase: 'completed', turn: { id: 't-sil', status: 'completed' }, silentHeartbeat: true } });
    assert.equal(h.codexCtrl.isThreadUnread(h.state.codex.threads[0]), false, 'DONT_NOTIFY silent heartbeat must not mark background thread unread');

    // 5. codex_rpc_error with detail displays human-readable detail instead of bare codex_rpc_error
    h.wsClient.codexSendMessage = async () => {
      const e = new Error('codex_rpc_error');
      e.code = 'codex_rpc_error';
      e.detail = 'thread not found: 01a25a0e';
      throw e;
    };
    h.state.codex.draftText = '测试错误详情';
    h.refs.draftInput.value = '测试错误详情';
    await h.codexCtrl.sendDraft();
    assert.ok(h.state.actionError.includes('thread not found: 01a25a0e'), `expected readable error detail, got: ${h.state.actionError}`);

    // 6. CSS invariants for codex-ui.css
    const css = fs.readFileSync(path.join(REPO_ROOT, 'remote/pwa/src/styles/codex-ui.css'), 'utf8');
    assert.equal(css.includes(':has('), false);
    assert.equal(/height:\s*100dvh/.test(css), false);
  });
});
