import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { createWorkspaceShellDom } from '../remote/pwa/src/workspace-shell.mjs';
import { createMoreMenuController } from '../remote/pwa/src/more-menu.mjs';
import { renderMobileMoreMenu } from '../remote/pwa/src/studio-panel.mjs';
import { createCodexController, createInitialCodexState, loadStoredEngine } from '../remote/pwa/src/codex-controller.mjs';
import { createViewerController } from '../remote/pwa/src/viewer-drawer.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function withDom(fn, html = '<!doctype html><html><body><div id="root"></div></body></html>') {
  const dom = new JSDOM(html, { url: 'http://localhost/' });
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    localStorage: globalThis.localStorage,
    CSS: globalThis.CSS,
    HTMLElement: globalThis.HTMLElement,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.CSS = { supports: () => true };
  globalThis.HTMLElement = dom.window.HTMLElement;
  return Promise.resolve()
    .then(() => fn(dom))
    .finally(() => {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete globalThis[k];
        else globalThis[k] = v;
      }
    });
}

function makeHarness(dom, { cdpReady = true, layoutMode = 'desktop', getMobileHistory = null, getViewerCtrl = null } = {}) {
  const rootEl = dom.window.document.getElementById('root');
  const calls = {
    codexEnsureStarted: 0,
    codexReconnect: 0,
    codexListProjects: 0,
    codexListThreads: 0,
    codexCreateThread: [],
    codexFetchModels: 0,
    codexFetchInbox: 0,
    codexFetchOverview: 0,
    codexFetchSnapshot: [],
    codexWatchThread: [],
    codexSendMessage: [],
    codexUpdateSettings: [],
    codexRespondInbox: [],
    codexAnnotateThread: [],
    codexSetProjectSidebarState: [],
    codexForkThread: [],
    codexDeleteThread: [],
    codexCompactThread: [],
    codexFetchGitStatus: [],
    codexFetchGitDiff: [],
  };
  const wsClient = {
    reconnectNow() {},
    async codexEnsureStarted() {
      calls.codexEnsureStarted += 1;
      return { connected: true, state: 'ready', account: { planType: 'pro' }, defaultModel: 'gpt-5.4' };
    },
    async codexReconnect() {
      calls.codexReconnect += 1;
      return { hostAttached: true, connected: true, state: 'ready', cdpPort: 9223, windowTitle: 'Codex Desktop', account: { planType: 'pro' } };
    },
    async codexListProjects() {
      calls.codexListProjects += 1;
      return {
        ok: true,
        projects: [{ id: 'cproj-1', name: 'CodexApp', rootPath: 'C:/repo/codex-app', shortPath: 'repo/codex-app' }],
      };
    },
    async codexListThreads() {
      calls.codexListThreads += 1;
      return {
        ok: true,
        projects: [{ id: 'cproj-1', name: 'CodexApp', rootPath: 'C:/repo/codex-app', shortPath: 'repo/codex-app' }],
        threads: [
          {
            id: 'thr-1',
            title: '修复 Codex 隔离集成',
            preview: '正在测试 Codex 独立线程',
            projectId: 'cproj-1',
            projectName: 'CodexApp',
            status: 'IDLE',
            stepCount: 2,
            lastModifiedTime: 1700000005000,
            pinned: false,
            model: 'gpt-5.4',
            reasoningEffort: 'high',
          },
        ],
      };
    },
    async codexCreateThread(payload) {
      calls.codexCreateThread.push(payload);
      return { ok: true, thread: { id: 'thr-new', title: payload.text, projectId: payload.projectId } };
    },
    async codexFetchModels() {
      calls.codexFetchModels += 1;
      return {
        ok: true,
        defaultModel: 'gpt-5.4',
        models: [
          {
            id: 'gpt-5.4',
            model: 'gpt-5.4',
            displayName: 'GPT-5.4',
            defaultReasoningEffort: 'medium',
            supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }, { reasoningEffort: 'high' }],
          },
          { id: 'hidden-m', model: 'hidden-m', displayName: 'Hidden', hidden: true, supportedReasoningEfforts: [] },
        ],
      };
    },
    async codexFetchInbox() {
      calls.codexFetchInbox += 1;
      return { ok: true, items: [], revision: 1 };
    },
    async codexFetchOverview() {
      calls.codexFetchOverview += 1;
      return {
        ok: true,
        status: { connected: true, state: 'ready', account: { planType: 'pro' } },
        projects: [{ id: 'cproj-1', name: 'CodexApp', rootPath: 'C:/repo/codex-app', shortPath: 'repo/codex-app' }],
        quota: {
          available: true,
          source: 'sample-app_feiniu_quota',
          accounts: [
            {
              displayName: 'fn-main',
              open: true,
              windows: [
                { id: 'fiveHour', label: '5小时窗口', usedPercent: 32, remainingPercent: 68, resetsAt: Date.now() + 10_000_000 },
                { id: 'weekly', label: '周窗口', usedPercent: 18, remainingPercent: 82, resetsAt: Date.now() + 300_000_000 },
              ],
            },
          ],
        },
      };
    },
    async codexFetchSnapshot(tid) {
      calls.codexFetchSnapshot.push(tid);
      return {
        ok: true,
        activeTurnId: '',
        thread: { id: tid, isRunning: false },
        steps: [
          { type: 'USER_INPUT', text: '请帮我核对双引擎隔离' },
          { type: 'PLANNER_RESPONSE', codexKind: 'plan', text: '# Plan\n- [x] 分离 AGY 与 Codex', codexAsyncQuestions: ['请确认继续执行测试'] },
        ],
        queue: [],
      };
    },
    async codexWatchThread(tid) {
      calls.codexWatchThread.push(tid);
      return { ok: true };
    },
    async codexSendMessage(payload) {
      calls.codexSendMessage.push(payload);
      return payload.sendMode === 'queue'
        ? { ok: true, mode: 'queued', queuedSubmission: { id: 'q-99', text: payload.text } }
        : { ok: true, mode: 'started', turn: { id: 'turn-1', status: 'inProgress' } };
    },
    async codexUpdateSettings(payload) {
      calls.codexUpdateSettings.push(payload);
      return { ok: true };
    },
    async codexRespondInbox(payload) {
      calls.codexRespondInbox.push(payload);
      return { ok: true };
    },
    async codexAnnotateThread(tid, patch) {
      calls.codexAnnotateThread.push({ tid, patch });
      return { ok: true };
    },
    async codexSetProjectSidebarState(payload) {
      calls.codexSetProjectSidebarState.push(payload);
      return { ok: true, ...payload };
    },
    async codexForkThread(tid) {
      calls.codexForkThread.push(tid);
      return { ok: true, thread: { id: 'thr-fork-1', title: '分支对话', projectId: 'cproj-1', projectName: 'CodexApp', cwd: 'C:/repo/codex-app', status: 'IDLE', stepCount: 2, lastModifiedTime: 1700000009000 } };
    },
    async codexDeleteThread(tid) {
      calls.codexDeleteThread.push(tid);
      return { ok: true, threadId: tid };
    },
    async codexCompactThread(tid) {
      calls.codexCompactThread.push(tid);
      return { ok: true };
    },
    async codexFetchGitStatus(args) {
      calls.codexFetchGitStatus.push(args);
      return { ok: true, isGitRepo: true, branch: 'feat/codex', rootPath: 'C:/repo/codex-app', files: [{ path: 'src/app.mjs', status: 'M' }] };
    },
    async codexFetchGitDiff(args) {
      calls.codexFetchGitDiff.push(args);
      return { ok: true, path: 'src/app.mjs', diff: '@@ -1 +1 @@\n-old\n+new\n' };
    },
  };

  const state = {
    identity: { role: 'steer', deviceName: 'Test Phone' },
    wsStatus: 'connected',
    wsDetail: 'ok',
    wsRttMs: 12,
    hostAttached: true,
    globalPreset: 'SAFE',
    conversations: [{ id: 'agy-1', title: 'AGY 会话 Alpha', projectId: 'aproj-1', projectName: 'AGYApp', status: 'IDLE', stepCount: 1, waitingSteps: [] }],
    inboxData: { ok: true, items: [{ id: 'agy-req-1', kind: 'approval', title: 'AGY 待审批' }] },
    selectedId: 'agy-1',
    selectedProjectId: '',
    filter: 'all',
    searchQuery: '',
    sidebarGroupBy: 'project',
    mobileTab: 'chats',
    mobileView: 'list',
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
    activeEngine: loadStoredEngine(),
    codex: createInitialCodexState(),
  };

  let refs = null;
  let moreCtrl = null;
  let codexCtrl = null;
  let viewerCtrl = null;

  const isCodex = () => state.activeEngine === 'codex';
  const applyLayoutAttrs = () => {
    dom.window.document.documentElement.dataset.layout = layoutMode;
  };

  const renderWorkspace = () => {
    if (isCodex()) {
      codexCtrl.renderTopStatus();
      codexCtrl.renderOverview();
      codexCtrl.renderFilterChips();
      codexCtrl.renderSidebarList();
      codexCtrl.renderTimeline();
      codexCtrl.renderDecisionInbox();
    } else {
      refs.brandTitle.textContent = 'AGY Studio';
      refs.overviewPane.textContent = 'AGY Overview Only';
      refs.sidebarList.textContent = 'AGY 会话 Alpha';
      refs.inboxToggleBadge.textContent = String(state.inboxData.items.length);
      refs.inboxToggleBadge.classList.remove('rc-hidden');
      refs.navApprovalsBadge.textContent = String(state.inboxData.items.length);
      refs.navApprovalsBadge.classList.remove('rc-hidden');
    }
  };

  moreCtrl = createMoreMenuController({
    state,
    getMenuEl: () => refs.moreMenu,
    getLayoutMode: () => 'desktop',
    writeLayoutPref: () => {},
    applyLayoutAttrs,
    getWsClient: () => wsClient,
    renderMenu: renderMobileMoreMenu,
    activeEngine: () => state.activeEngine,
    codexStatus: () => state.codex.status,
    onCheckCodex: () => codexCtrl.checkAvailability(),
    onSelectEngine: (eng) => codexCtrl.switchEngine(eng),
    codexDefaultPermMode: () => codexCtrl.getDefaultPermissionMode(),
    onSelectCodexDefaultPermMode: (m) => codexCtrl.setDefaultPermissionMode(m),
    codexBusySendMode: () => codexCtrl.getBusySendMode(),
    onSelectCodexBusySendMode: (m) => codexCtrl.setBusySendMode(m),
    codexShowThinking: () => codexCtrl.getShowThinking(),
    onToggleCodexShowThinking: () => codexCtrl.setShowThinking(!codexCtrl.getShowThinking()),
    formatPresetBadge: () => ({ text: 'SAFE', tone: 'ok', label: 'SAFE' }),
    layoutButtonLabel: () => '自动',
    alertManager: {
      isEnabled: () => true,
      getAlertLabel: () => '全部提醒',
      getAlertProjectLabel: () => '',
      isIncludeProjectEnabled: () => true,
      toggleAlerts: () => false,
      getUnreadIds: () => [],
    },
    setActionNotice: (msg) => { state.actionNotice = msg; },
    renderSidebarList: () => {},
    renderStudioPanels: () => {},
    refreshAllData: () => {},
    handleUnpairDevice: () => {},
    syncComposerControls: () => (isCodex() ? codexCtrl.syncComposerControls() : null),
  });

  viewerCtrl = createViewerController({
    state,
    getHostEl: () => refs.viewerDrawer,
    getWsClient: () => wsClient,
    canSteer: () => true,
    getActiveEngine: () => state.activeEngine,
    getCodexProjects: () => state.codex.projects,
    getCodexDocs: (tid) => codexCtrl.getViewerDocs(tid),
    isCodexOnline: () => codexCtrl.isOnline(),
    onEnterModal: () => {},
    onLeaveModal: () => {},
    onInsertQuickReply: () => {},
  });

  codexCtrl = createCodexController({
    state,
    getRefs: () => refs,
    getWsClient: () => wsClient,
    canSteer: () => ['steer', 'admin'].includes(state.identity?.role || 'observe'),
    getLayoutMode: () => layoutMode,
    applyLayoutAttrs,
    getMobileHistory: () => (typeof getMobileHistory === 'function' ? getMobileHistory() : getMobileHistory),
    getViewerCtrl: () => (typeof getViewerCtrl === 'function' ? getViewerCtrl() : viewerCtrl),
    getConvoActionSheet: () => ({ open() {}, close() {} }),
    setActionNotice: (msg) => { state.actionNotice = msg; },
    renderWorkspace,
    renderMoreMenu: () => moreCtrl.render(),
  });

  refs = createWorkspaceShellDom({
    rootEl,
    state,
    layoutButtonLabel: () => '自动',
    handlers: {
      onSwitchMobileTab: (tab) => { state.mobileTab = tab; renderWorkspace(); },
      onToggleMoreMenu: () => { state.moreMenuOpen = !state.moreMenuOpen; moreCtrl.render(); },
      onToggleEngine: () => codexCtrl.switchEngine(state.activeEngine === 'codex' ? 'agy' : 'codex'),
      onSelectFilter: () => {},
      onSelectGroupBy: () => {},
      onToggleSubagents: () => {},
      onToggleInbox: () => { state.inboxOpen = !state.inboxOpen; renderWorkspace(); },
      onCloseInbox: () => { state.inboxOpen = false; renderWorkspace(); },
      onComposerSubmit: () => codexCtrl.sendDraft(),
      onCancel: () => codexCtrl.interruptTurn(),
      onOpenNewChat: () => codexCtrl.openNewChat(),
    },
  });

  if (cdpReady) codexCtrl.handleDelta({ kind: 'codex_status', data: { hostAttached: true, state: 'ready' } });
  return { rootEl, refs, state, calls, wsClient, moreCtrl, codexCtrl, viewerCtrl, renderWorkspace };
}

export { REPO_ROOT, withDom, makeHarness };
