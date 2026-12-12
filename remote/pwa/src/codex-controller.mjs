import { historyForInbox } from './inbox-history.mjs';
import {
  applyCodexItemEvent, applyCodexSnapshot, applyCodexStreamDelta, applyCodexTurnEvent,
  computeCodexInboxBadgeCount, createInitialCodexState, getCodexPermissionSpec, getCodexVisibleSteps,
  isCodexItemCompleted, isCodexTurnCompleted, loadCodexSidebarCache, loadCodexUnreadIds, loadStoredEngine,
  mergeCodexInboxDelta, reconcileCodexUncertainSend, saveCodexBusySendMode, saveCodexDefaultPermMode,
  saveCodexPlanModeMap, saveCodexProjectFilter, saveCodexShowThinking, saveCodexSidebarCache,
  saveCodexUnreadIds, saveStoredEngine,
} from './codex-store.mjs';
import {
  buildCodexAttachItems, buildCodexFooterStatusPills, openCodexQueueModal, renderCodexComposerExtras,
} from './codex-composer.mjs';
import { renderCodexInboxListView } from './codex-inbox-card.mjs';
import { codexInboxFilter } from './inbox-filters.mjs';
import { pinnedProjectsFirst, toggleProjectPin } from './project-pins.mjs';
import { renderCodexOverviewPanel } from './codex-overview.mjs';
import {
  autoResizeTextarea, compressImageFile, renderComposerFooterBar, renderMediaPreviewStrip, renderStepPlanBar,
} from './composer-bar.mjs';
import { isInlineImageFile, uploadNonImageAttachment } from './file-transfer.mjs';
import {
  collectEngineDraftIds, createAlertManager, loadConversationDraft, renderConnectionNoticeBar,
  renderNewChatModal, renderSlashCommandBar, saveConversationDraft, syncTurboConfirmBar,
} from './mobile-enhancements.mjs';
import { openNewProjectModal } from './project-modal.mjs';
import {
  CODEX_INITIAL_GROUP_LIMIT, applyLocalCodexShowMoreStep, applyLocalProjectSidebarToggle,
  createProjectSidebarSyncer, findProjectMetaForKey, reconcileDesktopSidebarState, renderFilterChipsView,
  renderSidebarListView, resolveConversationProjectInfo,
} from './sidebar-view.mjs';
import { renderOpusGateBanner, renderResumeBanner } from './studio-panel.mjs';
import { syncDetailConnection, syncDetailProject } from './timeline-view.mjs';
import {
  attrs, btn, btnSm, clearNode, copyPlainText, div, el, normalizeMaxAttachments, normalizeWsStatus, setHidden,
  span, syncEngineBadgeEl,
} from './ui-helpers.mjs';
import { renderSidebarProjectsBar as renderSidebarProjectsBarView } from './workspace-shell.mjs';
import {
  OFFLINE_MSG, isArr, S, CODEX_SLASH_COMMANDS, THREAD_OBJ_KEYS, formatCodexErr, isHiddenSystemStep,
  isCodexQuestionItem, isBusyFlag, isTimeoutErr, isDisconnectErr, sortProjsByOrder, mapProjs, ensureUi,
  adaptStep, normalizeTurnPlan, normalizeCodexModelsCatalog, buildCodexContextMetrics,
} from './codex-presentation.mjs';
export {
  normalizeCodexModelsCatalog, buildCodexContextMetrics,
} from './codex-presentation.mjs';
import { createCodexThreadView } from './codex-thread-view.mjs';

export { createInitialCodexState, loadStoredEngine, saveStoredEngine };

export function createCodexController({ state, getRefs, getWsClient, canSteer, getLayoutMode, applyLayoutAttrs, getMobileHistory, getViewerCtrl, getConvoActionSheet, setActionNotice, renderWorkspace, renderMoreMenu, onOpenNotification = null, onSwitchToAgy = null, onAvailabilityChange = null }) {
  const cx = () => ensureUi(state.codex), sel = () => cx().selectedThreadId || '', isCodex = () => state.activeEngine === 'codex', isWsOnline = () => state.wsStatus === 'connected';
  const getMaxAttachments = () => normalizeMaxAttachments(state.maxAttachments);
  const isHostAttached = () => { const c = cx(); return 'hostAttached' in c ? Boolean(c.hostAttached) : ['ready', 'running', 'connected'].includes(c.status); };
  const isOnline = () => Boolean(isWsOnline() && isHostAttached()), canEdit = () => Boolean(canSteer() && isOnline());
  const wsCall = (m, ...a) => getWsClient()?.[m]?.(...a).catch(() => null);
  const getThread = (tid) => (tid ? (cx().threads || []).find((t) => t?.id === tid) || null : null);
  const activeTurnIdOf = (t, tid) => String(t?.activeTurnId || cx().snapshots?.[tid]?.activeTurnId || cx().streams?.[tid]?.activeTurnId || '');
  const hasRecentStream = (tid, nowMs = Date.now()) => {
    const st = tid ? cx().streams?.[tid] : null;
    if (!st || st.status !== 'RUNNING') return false;
    const ts = Number(st.updatedAt || 0);
    return ts > 0 ? nowMs - ts <= 15_000 : Object.values(st.itemsById || {}).some((it) => Number(it?.updatedAt || 0) > 0 && nowMs - Number(it.updatedAt) <= 15_000);
  };
  const shouldKeepRunning = (t, tid, nowMs = Date.now()) => Boolean(tid && hasRecentStream(tid, nowMs));
  const isThreadBusy = (t, tid) => Boolean(isBusyFlag(t) || cx().snapshots?.[tid]?.activeTurnId || cx().snapshots?.[tid]?.turnActive || cx().streams?.[tid]?.status === 'RUNNING');
  const isDetailOpen = () => getLayoutMode() === 'desktop' || state.mobileView === 'detail';
  const isViewingThread = (tid) => Boolean(tid && isCodex() && !(typeof document !== 'undefined' && document.visibilityState === 'hidden') && sel() === tid && isDetailOpen());
  const localCompletedUnread = loadCodexUnreadIds(), persistUnread = () => saveCodexUnreadIds(localCompletedUnread);
  const codexAlerts = createAlertManager({
    baseTitle: 'Codex Remote',
    engine: 'codex',
    onOpenNotification: (ev) => (typeof onOpenNotification === 'function' ? onOpenNotification(ev) : openFromNotification(ev?.id || '')),
    resolveProjectName: (t) => t?.projectName || '',
    getSnapshot: (tid) => cx().snapshots?.[tid] || null,
    getActiveViewedCid: () => (isCodex() && isDetailOpen() ? sel() : ''),
  });
  const addPersistedUnread = (tid, notify = false) => {
    const id = S(tid);
    if (!id) return false;
    rememberLiveState(id, { unread: true });
    const added = !localCompletedUnread.has(id);
    localCompletedUnread.add(id); persistUnread();
    codexAlerts.markUnread?.(id, { convo: getThread(id), notify: Boolean(notify) });
    return added;
  };
  const syncEngineBadges = (refs, engine = state.activeEngine || 'agy') => {
    for (const b of [refs?.engineBadge, refs?.detailEngineBadge]) syncEngineBadgeEl(b, engine, cx().cdpAvailability === 'ready');
  };
  const saveDraft = (tid, txt = '') => saveConversationDraft(`codex:${tid}`, txt);
  const makeDoc = (name, kind, content) => ({ name, kind, content, sizeBytes: content.length, downloadable: false });
  const getClientMsgId = (tid) => (cx().clientMsgIdByThread[tid || '__draft__'] ||= `cmsg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const clearSendState = (tid, { clearGuard = true, clearUncertain = false, rotateId = false } = {}) => {
    const c = cx(), k = tid || '__draft__';
    if (clearGuard) delete c.pendingGuardByThread[k];
    if (clearUncertain) delete c.uncertainSendByThread[k];
    if (rotateId) delete c.clientMsgIdByThread[k];
  };
  const patchThread = (tid, patch, prepend = false) => {
    const c = cx(), list = c.threads || [], idx = list.findIndex((t) => t?.id === tid);
    c.threads = idx >= 0 ? list.map((t, i) => (i === idx ? { ...t, ...patch } : t)) : (prepend ? [patch, ...list] : list);
  };
  const clearSnapAndStream = (tid, status = 'IDLE') => {
    const c = cx(), snap = c.snapshots?.[tid], st = c.streams?.[tid];
    if (snap) { snap.turnActive = false; snap.activeTurnId = ''; if (status && snap.status === 'RUNNING') snap.status = status; }
    if (st) { st.status = 'idle'; st.activeTurnId = ''; st.updatedAt = 0; }
  };
  const clearLiveTurn = (tid, status = 'IDLE') => {
    patchThread(tid, { turnActive: false, isRunning: false, activeTurnId: '' });
    clearSnapAndStream(tid, status);
  };
  const setErr = (err) => { state.actionError = formatCodexErr(err); syncComposerControls(); };
  const jumpToThread = (tid) => { if (getLayoutMode() === 'mobile') state.mobileTab = 'chats'; selectThread(tid); };
  let activeQueueModal = null, cancelTimer = null, threadRefreshSeq = 0, snapshotReqSeq = 0;
  const reconcileUi = (c) => reconcileDesktopSidebarState({ projects: c.projects, collapsedSet: c.collapsedProjects, expandedSet: c.expandedProjectGroups, lastDesktopCollapsed: c.lastDesktopCollapsed, lastDesktopExpanded: c.lastDesktopExpanded, pendingCollapsed: c.pendingDesktopCollapsed, pendingExpanded: c.pendingDesktopExpanded, visibleLimitMap: c.visibleLimitByProject, pendingLimitMap: c.pendingVisibleLimit });
  let projectRevision = 0, authoritativeProjectSeq = -1;
  const liveInsertions = new Set();
  // A refresh can span multiple pages. Keep changes received since it began
  // ahead of those pages, without ignoring read receipts on the next refresh.
  const liveListChanges = new Map();
  let pendingSnapshot = null;
  function rememberLiveState(id, patch) {
    if (cx().loadingThreads) liveListChanges.set(id, { ...liveListChanges.get(id), ...patch });
    if (pendingSnapshot?.id === id) Object.assign(pendingSnapshot.changes, patch);
  }
  function rememberTurnState(id) {
    if (!cx().loadingThreads && pendingSnapshot?.id !== id) return;
    const t = getThread(id);
    if (!t) return;
    const { status, turnActive, isRunning, activeTurnId } = t;
    rememberLiveState(id, { status, turnActive, isRunning, activeTurnId });
  }
  let recentTimer = null, recentPending = false, recentAgain = false;
  const canInsertThread = t => t?.id && !t.archived && !t.ephemeral && t.threadSource !== 'ambient_suggestions'
    && t.title && (t.cwd || t.projectId || t.projectName || t.provider === 'codex');

  // Unknown IDs often arrive in a burst (title, status, sidebar). Fetch one recent
  // page and insert missing rows only, leaving loaded history and live state intact.
  function requestMissingThreads() {
    if (!isCodex() || !isWsOnline() || recentTimer) return;
    if (recentPending) { recentAgain = true; return; }
    recentTimer = setTimeout(async () => {
      recentTimer = null;
      if (!isCodex() || !isWsOnline()) return;
      recentPending = true;
      const seq = threadRefreshSeq;
      try {
        const res = await wsCall('codexListThreads', { limit: 50, cursor: '' });
        if (seq !== threadRefreshSeq || !isCodex() || !isArr(res?.threads)) return;
        const c = cx(), known = new Set(c.threads.map(t => t.id)), added = [];
        for (const t of res.threads) {
          if (!canInsertThread(t) || known.has(t.id)) continue;
          known.add(t.id);
          added.push(t);
          if (c.loadingThreads) liveInsertions.add(t.id);
        }
        if (!added.length) return;
        c.threads = [...added, ...c.threads];
        saveCodexSidebarCache(c.projects, c.threads);
        observeThreads();
        syncList();
      } finally {
        recentPending = false;
        if (recentAgain) { recentAgain = false; requestMissingThreads(); }
      }
    }, 150);
  }
  function syncCodexDesktopProjects(projects) {
    if (!isArr(projects)) return;
    const c = cx();
    c.projects = projects;
    projectRevision++;
    authoritativeProjectSeq = threadRefreshSeq;
    reconcileUi(c);
    saveCodexSidebarCache(projects, c.threads);
  }

  const VIEW_FNS = { r: renderTopStatus, i: renderDecisionInbox, h: renderFilterChips, s: renderSidebarList, o: renderOverview, t: () => renderTimeline(), c: syncComposerControls };
  const syncViews = (k = '') => { if (isCodex()) for (const ch of k) VIEW_FNS[ch]?.(); };
  const syncList = (ex = '') => syncViews(`hso${ex}`);
  const syncAll = (ex = '') => syncViews(`hsotc${ex}`);
  async function withBusy(busyKey, fn, notice = '') {
    const c = cx(); c[busyKey] = true; state.actionError = ''; syncComposerControls();
    try { const res = await fn(); if (notice) setActionNotice(notice); return res; }
    catch (err) { state.actionError = formatCodexErr(err); return null; }
    finally { c[busyKey] = false; syncComposerControls(); }
  }
  function selectProject(pid, closeMobileOverview = false) {
    cx().selectedProjectId = saveCodexProjectFilter(pid || '');
    if (closeMobileOverview && getLayoutMode() === 'mobile') { state.mobileTab = 'chats'; state.mobileView = 'list'; applyLayoutAttrs(); }
    syncList();
  }
  function buildSidebarProxy(skipQueueTid = '') {
    const c = cx(), pendingByThread = new Map(), pendingInbox = [], activeDesktopId = String(c.activeDesktopThreadId || '');
    for (const it of c.inbox?.items || []) {
      if (it?.state !== 'pending') continue;
      const reqId = String(it.id || it.requestId || ''), kind = isCodexQuestionItem(it) ? 'question' : 'approval';
      pendingInbox.push({ id: reqId, kind });
      if (!it.threadId) continue;
      const list = pendingByThread.get(it.threadId) || [];
      list.push({ stepIndex: list.length, waitingStepHash: reqId, toolName: kind === 'question' ? '提问' : '审批', interactionCase: kind === 'question' ? 'askQuestion' : 'permission', commandLine: it.summary || '' });
      pendingByThread.set(it.threadId, list);
    }
    const conversations = (c.threads || []).filter((t) => t && !t.archived).map((t) => {
      const waitList = pendingByThread.get(t.id) || [];
      const waitingSteps = waitList.length ? waitList : Array.from({ length: Number(t.waitingCount ?? t.pendingCount ?? 0) }, (_, i) => ({ stepIndex: i, waitingStepHash: `${t.id}:w:${i}`, toolName: '待办' }));
      const busy = isThreadBusy(t, t.id);
      return { id: t.id, title: t.title || t.preview || t.id, summary: t.preview || '', desktopOpen: Boolean(activeDesktopId && t.id === activeDesktopId), pinned: Boolean(t.pinned), parentConversationId: '', waitingSteps, status: waitingSteps.length ? 'WAITING' : busy ? 'RUNNING' : (t.status || 'IDLE'), turnActive: busy, backgroundRunning: Boolean(t.backgroundRunning), queueContinuing: Boolean(hasPendingQueue(t.id) || (skipQueueTid && t.id === skipQueueTid)), stepCount: Math.max(Number(t.stepCount) || 0, c.snapshots?.[t.id]?.steps?.length ?? 0), lastModifiedTime: t.lastModifiedTime || t.recencyAtMs || t.updatedAtMs || t.createdAtMs || 0, projectId: t.projectId || '', projectName: t.projectName || '' };
    });
    reconcileUi(c);
    const orderedProjs = mapProjs(sortProjsByOrder(c.projects), { isGitRepo: true });
    return { activeEngine: 'codex', hostMode: 'codex', pinnedProjectIds: c.pinnedProjectIds, selectedId: sel() || null, selectedProjectId: c.selectedProjectId || '', filter: c.filter || 'all', searchQuery: c.searchQuery || '', includeSubagents: false, sidebarGroupBy: state.sidebarGroupBy === 'recent' ? 'recent' : 'project', pinnedCollapsed: Boolean(c.pinnedCollapsed), collapsedProjects: c.collapsedProjects, expandedProjectGroups: c.expandedProjectGroups, lastDesktopCollapsed: c.lastDesktopCollapsed, lastDesktopExpanded: c.lastDesktopExpanded, pendingDesktopCollapsed: c.pendingDesktopCollapsed, pendingDesktopExpanded: c.pendingDesktopExpanded, visibleLimitByProject: c.visibleLimitByProject, pendingVisibleLimit: c.pendingVisibleLimit, mobileTab: state.mobileTab, conversations, inboxData: { ok: true, items: pendingInbox }, tapProjects: orderedProjs, studioOverview: { projects: orderedProjs, worktreeByCid: {} } };
  }
  function syncInboxBadges() {
    const refs = getRefs(), count = refs ? computeCodexInboxBadgeCount(cx()) : 0;
    if (!refs) return;
    for (const b of [refs.inboxToggleBadge, refs.navApprovalsBadge]) if (b) { b.textContent = String(count); setHidden(b, count <= 0); }
    attrs(refs.inboxToggleBtn, { 'aria-pressed': state.inboxOpen ? 'true' : 'false' });
  }
  function renderInboxInto(container, { isOverlay = false } = {}) {
    if (!container) return;
    const c = cx(), closeInbox = () => { state.inboxOpen = false; renderDecisionInbox(); };
    const opts = {
      history: historyForInbox(state, getWsClient(), 'codex', () => isOverlay ? renderDecisionInbox() : renderSidebarList()),
      inbox: c.inbox, canWrite: canEdit(), busyIds: c.inboxBusyIds, activeFilter: c.inboxFilter,
      onSelectFilter: (f) => {
        c.inboxFilter = codexInboxFilter.save(f);
        isOverlay ? renderDecisionInbox() : renderSidebarList();
      },
      onRefresh: () => refreshInbox(),
      onJumpToThread: (tid) => { closeInbox(); if (tid) selectThread(tid); },
      onSubmitAnswer: (it, ans) => respondInbox(it, { answers: ans }, { jumpBack: true }),
      onSubmitApproval: (it, ch) => respondInboxApproval(it, ch, { jumpBack: true }),
    };
    if (!isOverlay) return renderCodexInboxListView(container, opts);
    clearNode(container);
    const wrap = div('');
    renderCodexInboxListView(wrap, opts);
    const panel = wrap.firstElementChild;
    if (!panel) return;
    panel.className = 'rc-inbox-modal'; attrs(panel, { role: 'dialog', 'aria-modal': 'true' });
    panel.addEventListener('click', (ev) => ev?.stopPropagation?.());
    panel.querySelector('.rc-inbox-head-r')?.appendChild(btn('rc-icon-btn', '✕', closeInbox, { 'aria-label': '关闭收件箱', title: '关闭 (Esc)' }));
    container.appendChild(el('div', { className: 'rc-inbox-backdrop', onClick: closeInbox }, panel));
  }
  function renderTopStatus() {
    const refs = getRefs();
    if (!refs || !state.identity) return;
    applyLayoutAttrs();
    const { brandTitle, brandDot, wsPill, hostPill, presetPill, devicePill, noticeBar } = refs;
    if (brandTitle) brandTitle.textContent = 'AGY Studio';
    syncEngineBadges(refs, 'codex');
    syncDetailConnection(refs, state.wsStatus, isHostAttached());
    const wsInfo = normalizeWsStatus(state.wsStatus, state.wsDetail), c = cx(), cdpOk = isOnline();
    attrs(brandDot, { 'data-state': state.wsStatus }); attrs(wsPill, { 'data-tone': wsInfo.tone, 'data-state': state.wsStatus });
    wsPill.textContent = state.wsStatus === 'connected' && state.wsRttMs > 0 ? `${wsInfo.label} · ${state.wsRttMs}ms` : wsInfo.label;
    attrs(hostPill, { 'data-tone': cdpOk ? 'ok' : 'warn', 'data-connected': cdpOk ? 'true' : 'false' });
    hostPill.textContent = cdpOk ? 'CDP' : '只读离线';
    hostPill.title = c.statusError || (cdpOk ? `Codex 桌面 CDP (${c.cdpPort || 'cdp'})` : OFFLINE_MSG);
    attrs(presetPill, { 'data-tone': 'info', 'data-safe': 'true' });
    presetPill.textContent = c.account?.planType ? String(c.account.planType).toUpperCase() : 'CODEX'; presetPill.title = 'Codex 独立引擎';
    devicePill.textContent = `${state.identity?.deviceName || '已配对设备'} (${state.identity?.role || 'observe'})`;
    renderConnectionNoticeBar(noticeBar, { state: { ...state, hostAttached: isHostAttached() }, alertManager: codexAlerts, onReconnect: () => getWsClient()?.reconnectNow?.() });
    if (isWsOnline() && noticeBar && (!isHostAttached() || c.status === 'error')) {
      clearNode(noticeBar); setHidden(noticeBar, false);
      attrs(noticeBar, { 'data-tone': c.status === 'error' ? 'danger' : 'warn' });
      noticeBar.appendChild(span('', c.status === 'error' && c.statusError ? `Codex 桌面 CDP 异常：${c.statusError}` : OFFLINE_MSG));
    }
    syncComposerControls();
  }
  const syncProjectsBar = (refs = getRefs(), c = cx()) => {
    if (refs) renderSidebarProjectsBarView(refs, { studioOverview: { projects: sortProjsByOrder(c.projects || []) }, pinnedProjectIds: c.pinnedProjectIds, selectedProjectId: c.selectedProjectId || '' }, { onSelectProject: (pid) => selectProject(pid) });
  };
  function renderOverview() {
    const refs = getRefs(), c = cx();
    if (!refs) return;
    renderCodexOverviewPanel(refs.overviewPane, { codexState: { ...c, projects: pinnedProjectsFirst(c.projects, c.pinnedProjectIds) }, role: state.identity?.role || 'observe', onRefresh: () => refreshOverview({ force: true, manual: true }), onReconnect: () => reconnectCodex(), onSelectProject: (pid) => selectProject(pid, true), onSelectThread: jumpToThread });
    syncProjectsBar(refs, c);
  }
  const hasPendingInbox = (tid) => Boolean(tid && (cx().inbox?.items || []).some((it) => it && it.state === 'pending' && it.threadId === tid));
  const hasPendingQueue = (tid) => Boolean(tid && Array.isArray(cx().queuesByThread?.[tid]) && cx().queuesByThread[tid].length > 0);
  const isThreadActiveOrWaiting = (t, tid) => Boolean(t && (isThreadBusy(t, tid) || hasPendingInbox(tid) || Number(t.waitingCount ?? t.pendingCount ?? 0) > 0));
  const observeThreads = (skipQueueTid = '') => codexAlerts.observeConversations(buildSidebarProxy(skipQueueTid).conversations);
  const getUnreadIdsSet = () => {
    const byId = new Map((cx().threads || []).filter((t) => t?.id).map((t) => [t.id, t]));
    const out = new Set();
    for (const id of [...codexAlerts.getUnreadIds(), ...localCompletedUnread, ...(cx().threads || []).filter((t) => Boolean(t?.unread)).map((t) => t.id)]) {
      const t = byId.get(id);
      if (t && isThreadActiveOrWaiting(t, id)) continue;
      out.add(id);
    }
    return out;
  };
  const isThreadUnread = (threadOrId) => { const id = typeof threadOrId === 'string' ? threadOrId : String(threadOrId?.id || ''); return Boolean(id && getUnreadIdsSet().has(id)); };
  const lastReadSyncAtByThread = new Map();
  function markThreadRead(threadId, { syncServer = true } = {}) {
    const id = String(threadId || '').trim();
    if (!id) return false;
    rememberLiveState(id, { unread: false });
    let chg = codexAlerts.markRead(id);
    if (localCompletedUnread.delete(id)) { persistUnread(); chg = true; }
    const t = getThread(id);
    if (t?.unread) { t.unread = false; chg = true; }
    if (syncServer && canSteer() && isWsOnline()) {
      const nowMs = Date.now();
      if (chg || nowMs - (lastReadSyncAtByThread.get(id) || 0) >= 1500) {
        lastReadSyncAtByThread.set(id, nowMs);
        wsCall('codexAnnotateThread', id, { unread: false });
      }
    }
    return chg;
  }
  const getDraftIdsSet = () => {
    const c = cx();
    return collectEngineDraftIds({ engine: 'codex', activeId: sel(), activeText: c.draftText, activeMedia: c.draftMedia, mediaById: c.draftMediaByThread });
  };
  const listArgs = () => ({ state: buildSidebarProxy(), refs: getRefs(), resolvedLayoutMode: getLayoutMode(), unreadIds: getUnreadIdsSet(), draftIds: getDraftIdsSet(), onSelectProject: (pid) => selectProject(pid) });
  function renderFilterChips() {
    const refs = getRefs(), c = cx();
    if (!refs) return;
    renderFilterChipsView({ ...listArgs(), onSelectFilter: (id) => { c.filter = id; syncViews('hs'); }, onSelectGroupBy: (id) => { state.sidebarGroupBy = id; syncViews('hs'); }, onToggleSubagents: () => {} });
    syncProjectsBar(refs, c);
    syncInboxBadges();
  }
  const c0 = cx();
  const projectSidebarSyncer = createProjectSidebarSyncer({
    sendFn: (payload) => {
      const ws = getWsClient();
      if (!ws || !isWsOnline() || !canEdit()) return Promise.reject(new Error('ws_not_connected'));
      return ws.codexSetProjectSidebarState(payload);
    },
    pendingCollapsed: c0.pendingDesktopCollapsed,
    pendingExpanded: c0.pendingDesktopExpanded,
    pendingLimit: c0.pendingVisibleLimit,
    onSettledProjects: (rpcRes) => {
      if (isArr(rpcRes?.projects)) {
        syncCodexDesktopProjects(rpcRes.projects);
        if (isCodex()) renderSidebarList();
      }
    },
    onError: () => setTimeout(() => { reconcileUi(cx()); if (isCodex()) renderSidebarList(); }, 220),
  });
  const toggleCollapseProject = (key) => {
    const c = cx();
    const res = applyLocalProjectSidebarToggle({ projects: c.projects, groupKey: key, targetSet: c.collapsedProjects, trackerMap: c.lastDesktopCollapsed, pendingMap: c.pendingDesktopCollapsed });
    if (!res) return;
    if (res.nextVal) {
      for (const k of res.keys) { c.visibleLimitByProject.delete(k); c.pendingVisibleLimit.delete(k); }
    } else {
      requestMissingThreads();
      const rawProj = (c.projects || []).find((p) => p && (p.id === key || p.key === key || p.name === key || (res.meta?.id && p.id === res.meta.id)));
      if (!(rawProj && rawProj.collapsed === false && rawProj.hasShowMore === false)) {
        const until = Date.now() + 2000;
        for (const k of res.keys) {
          c.visibleLimitByProject.set(k, CODEX_INITIAL_GROUP_LIMIT);
          c.pendingVisibleLimit.set(k, { value: CODEX_INITIAL_GROUP_LIMIT, until });
        }
      }
    }
    if (getWsClient() && isWsOnline() && canEdit()) {
      projectSidebarSyncer.enqueue({ key: res.meta?.id || key, keys: res.keys, field: 'collapsed', targetVal: res.nextVal, payload: { projectId: res.meta?.id || key, projectLabel: res.meta?.name || key, collapsed: res.nextVal } });
    }
    renderSidebarList();
  };
  const toggleExpandGroup = (key, opts = null) => {
    const c = cx();
    if (opts?.collapse) {
      const meta = findProjectMetaForKey(c.projects, key);
      const keys = Array.from(new Set([key, meta?.id, meta?.key, meta?.name].map((v) => S(v)).filter(Boolean)));
      const until = Date.now() + 2500;
      for (const k of keys) {
        c.visibleLimitByProject.set(k, CODEX_INITIAL_GROUP_LIMIT);
        c.pendingVisibleLimit.set(k, { value: CODEX_INITIAL_GROUP_LIMIT, until, collapse: true });
      }
      if (getWsClient() && isWsOnline() && canEdit()) {
        projectSidebarSyncer.enqueue({ key: meta?.id || key, keys, field: 'visibleLimit', targetVal: CODEX_INITIAL_GROUP_LIMIT, collapse: true, payload: { projectId: meta?.id || key, projectLabel: meta?.name || key, expandedMore: false } });
      }
      renderSidebarList();
      return;
    }
    const totalItems = Number.isFinite(Number(opts?.totalItems))
      ? Number(opts.totalItems)
      : (c.threads || []).filter((t) => t && !t.archived && !t.pinned && resolveConversationProjectInfo(buildSidebarProxy(), t).key === key).length;
    const res = applyLocalCodexShowMoreStep({
      projects: c.projects, groupKey: key, totalItems,
      visibleLimitMap: c.visibleLimitByProject, pendingLimitMap: c.pendingVisibleLimit,
    });
    if (!res) return;
    if (getWsClient() && isWsOnline() && canEdit()) {
      projectSidebarSyncer.enqueue({ key: res.meta?.id || key, keys: res.keys, field: 'visibleLimit', targetVal: res.nextLimit, isStep: true, payload: { projectId: res.meta?.id || key, projectLabel: res.meta?.name || key, expandedMore: true } });
    }
    renderSidebarList();
  };
  function renderSidebarList() {
    const refs = getRefs(), c = cx();
    if (!refs) return;
    syncDetailProject(refs, { selectedId: sel(), tapProjects: c.projects }, getThread(sel()));
    if (getLayoutMode() === 'mobile' && state.mobileTab === 'approvals') return renderInboxInto(refs.sidebarList);
    const canW = canEdit();
    renderSidebarListView({
      ...listArgs(), onSelectConversation: (tid) => selectThread(tid),
      mobileHistory: getMobileHistory?.(),
      onToggleProjectPin: (pid) => {
        toggleProjectPin('codex', c.pinnedProjectIds, pid);
        syncList();
      },
      onToggleCollapsePinned: () => { c.pinnedCollapsed = !c.pinnedCollapsed; renderSidebarList(); },
      onToggleCollapseProject: (k) => toggleCollapseProject(k),
      onToggleExpandGroup: (k, opts) => toggleExpandGroup(k, opts),
      onOpenProjectGit: ({ projectId }) => getViewerCtrl()?.openGit({ projectId }),
      onOpenNewProject: null, onOpenNewChatInProject: canW ? (pid) => openNewChat(pid) : null, onOpenConvoActions: (convo) => getConvoActionSheet()?.open(convo),
    });
  }
  function renderDecisionInbox() {
    const refs = getRefs(), host = refs?.inboxHost;
    if (!refs || !state.identity) return;
    syncInboxBadges();
    if (!host) return;
    const show = Boolean(state.inboxOpen && getLayoutMode() === 'desktop');
    setHidden(host, !show);
    if (show) renderInboxInto(host, { isOverlay: true }); else clearNode(host);
  }
  function renderNewChat() {
    const refs = getRefs(), cdpOk = isOnline(), modal = refs?.newChatModal;
    if (!modal) return;
    renderNewChatModal(modal, {
      open: Boolean(state.newChatOpen && canEdit()), projects: mapProjs(cx().projects),
      selectedProjectId: state.newChatProjectId || '', promptText: state.newChatPrompt || '', busy: Boolean(state.newChatBusy), errorText: state.newChatError || '',
      needTurboConfirm: false, turboConfirmed: false, online: cdpOk, onProjectChange: (pid) => { state.newChatProjectId = pid; },
      onPromptChange: (txt) => { state.newChatPrompt = txt; state.newChatError = ''; const b = modal.querySelector('.rc-new-chat-submit'); if (b) b.disabled = !cdpOk || state.newChatBusy || !S(txt); },
      onTurboChange: () => {}, onSubmit: () => submitNewChat(), onClose: () => { if (!state.newChatBusy) { const mh = getMobileHistory?.(); if (mh) mh.leaveModal(); else { state.newChatOpen = false; state.newChatError = ''; renderNewChat(); } } },
    });
  }
  function confirmUncertainSendFromLive(tid, { turnStarted = false, step = null } = {}) {
    const c = cx(), rec = tid ? c.uncertainSendByThread?.[tid] : null;
    if (!rec) return false;
    const wantId = S(rec.clientUserMessageId), wantTxt = S(rec.textFull || rec.textPreview);
    const isUserStep = Boolean(step && (step.type === 'USER_INPUT' || step.codexKind === 'userMessage' || step.type === 'userMessage'));
    const cid = isUserStep ? S(step.clientId || step.clientUserMessageId) : '';
    const matched = Boolean(turnStarted || (isUserStep && ((wantId && cid && cid === wantId) || (wantTxt && S(step.text) === wantTxt))));
    if (!matched) return false;
    clearSendState(tid, { clearGuard: true, clearUncertain: true, rotateId: true });
    if (sel() === tid && (!wantTxt || S(c.draftText) === wantTxt)) { c.draftText = ''; saveDraft(tid); }
    setActionNotice('上一条消息已送达 Codex，无需重发');
    syncComposerControls();
    return true;
  }
  function applyDraftText(tid, text, focus = false, fastTyping = false) {
    const c = cx(), refs = getRefs(), di = refs?.draftInput;
    const prevHas = Boolean(S(c.draftText) || c.draftMedia.length > 0);
    const hadGuard = Boolean(tid && c.draftText !== text && c.pendingGuardByThread?.[tid]);
    if (tid && c.draftText !== text) clearSendState(tid, { clearGuard: true, rotateId: true });
    c.draftText = text;
    if (tid) saveDraft(tid, text);
    const nextHas = Boolean(S(c.draftText) || c.draftMedia.length > 0);
    if (di && di.value !== text) di.value = text;
    if (fastTyping && refs) {
      if (di) autoResizeTextarea(di);
      const lockSend = !(canSteer() && isOnline()) || !sel() || c.sendBusy;
      if (refs.sendBtn) refs.sendBtn.disabled = lockSend || (!c.draftText.trim() && !c.draftMedia.length);
      if (refs.slashBar && (text.startsWith('/') || !refs.slashBar.classList.contains('rc-hidden'))) {
        renderSlashCommandBar(refs.slashBar, { draftText: text, slashCommands: CODEX_SLASH_COMMANDS, writable: canSteer(), online: Boolean(isOnline() && sel() && !c.sendBusy), onPick: (cmd) => applyDraftText(tid, cmd, true) });
      }
      if (hadGuard) syncActionBanner(refs.actionBanner, c, tid);
      if (prevHas !== nextHas && isCodex()) renderSidebarList();
      return;
    }
    if (di) autoResizeTextarea(di);
    syncComposerControls();
    if (prevHas !== nextHas && isCodex()) renderSidebarList();
    if (focus) di?.focus();
  }
  function syncActionBanner(banner, c, tid) {
    if (!banner) return;
    clearNode(banner);
    const g = tid ? c.pendingGuardByThread?.[tid] : null, u = tid ? c.uncertainSendByThread?.[tid] : null, gk = g?.kind;
    if (gk === 'desktop_draft' || gk === 'turn_ended' || u) {
      setHidden(banner, false); attrs(banner, { 'data-tone': 'warn' });
      const acts = div('rc-codex-guard-actions'), addAct = (cls, lbl, fn) => acts.appendChild(btnSm(cls, lbl, (ev) => { ev?.stopPropagation?.(); fn(); }));
      let msgText = '连接中断，发送结果待核对（请刷新确认，不会自动重发）';
      if (gk === 'desktop_draft') { msgText = `电脑当前会话有未发送草稿${g.preview ? `（${g.preview}…）` : ''}，确认仍要发送吗？（不会清空电脑草稿）`; addAct('is-primary', '确认继续发送', () => sendDraft({ forceIgnoreDesktopDraft: true })); }
      else if (gk === 'turn_ended') { msgText = '当前轮次已结束，已取消立即引导。请确认是否作为新消息发送'; addAct('is-primary', '作为新消息发送', () => sendDraft({ sendModeOverride: 'auto' })); }
      else if (isWsOnline()) addAct('', '刷新核对', () => refreshSnapshot(tid));
      if (g) addAct('', '取消', () => { clearSendState(tid); syncComposerControls(); });
      banner.appendChild(div('rc-codex-guard-bar', span('', msgText), acts.childNodes.length ? acts : null));
      return;
    }
    const msg = state.actionError || state.actionNotice || '';
    setHidden(banner, !msg);
    if (msg) { attrs(banner, { 'data-tone': state.actionError ? 'danger' : 'ok' }); banner.textContent = msg; }
  }
  function syncComposerControls() {
    const refs = getRefs();
    if (!refs) return;
    const { actionBanner, composerCard, roleBanner, roleBannerText, roleBannerPill, composerRow, turboWriteLabel, turboWriteCheckbox, turboWriteText, newChatBtn, stepPlanBar, resumeBanner, opusBanner, mediaStrip, draftInput, slashBar, sendBtn, cancelBtn, codexQueueBar, mediaCameraInput, mediaImageInput, mediaFileInput } = refs;
    const c = cx(), writable = canSteer(), online = isOnline(), wOk = writable && online, tid = sel(), hasSel = Boolean(tid), activeThread = getThread(tid), isBusy = Boolean(hasSel && isThreadBusy(activeThread, tid)), wStr = writable ? 'true' : 'false', lockSend = !wOk || !hasSel || c.sendBusy;
    attrs(composerCard, { 'data-writable': wStr, 'data-has-selection': hasSel ? 'true' : 'false', 'data-streaming': isBusy || c.cancelBusy || (c.cancelConfirmArmedId && c.cancelConfirmArmedId === tid) ? 'true' : 'false' });
    attrs(roleBanner, { 'data-writable': wStr });
    roleBannerText.textContent = !writable ? '只读观察模式 · 如需在 Codex 模式发送或审批，请在电脑端升为协作 (steer)' : !online ? OFFLINE_MSG : 'Codex 桌面 CDP 模式：支持远程发送、Plan 模式、忙时排队/引导与收件箱审批。';
    attrs(roleBannerPill, { 'data-tone': !writable ? 'info' : online ? 'ok' : 'warn' });
    roleBannerPill.textContent = !writable ? 'READ-ONLY' : online ? String(state.identity?.role || 'steer').toUpperCase() : '离线只读';
    setHidden(composerRow, !writable);
    syncTurboConfirmBar(turboWriteLabel, turboWriteCheckbox, turboWriteText);
    if (newChatBtn) { setHidden(newChatBtn, !writable); newChatBtn.disabled = !online || state.newChatBusy; }
    renderNewChat();
    const rawPlan = hasSel ? normalizeTurnPlan(c.planByThread?.[tid]) : null, stepPlan = rawPlan && !(rawPlan.allDone && c.stepPlanDismissedByThread.get(tid) === rawPlan.signature) ? rawPlan : null, prefExp = tid ? c.stepPlanToggleByThread.get(tid) : undefined;
    renderStepPlanBar(stepPlanBar, { plan: stepPlan, expanded: prefExp !== undefined ? Boolean(prefExp) : Boolean(stepPlan && !stepPlan.allDone), onToggle: (n) => { if (tid) { c.stepPlanToggleByThread.set(tid, Boolean(n)); syncComposerControls(); } }, onDismiss: (p) => { if (tid && p?.signature) { c.stepPlanDismissedByThread.set(tid, p.signature); syncComposerControls(); } } });
    renderResumeBanner(resumeBanner, { resumeState: null }); renderOpusGateBanner(opusBanner, { opusGate: null });
    renderMediaPreviewStrip(mediaStrip, c.draftMedia, {
      disabled: c.sendBusy,
      onRemove: (id) => { const prevHas = Boolean(S(c.draftText) || c.draftMedia.length > 0); c.draftMedia = c.draftMedia.filter((m) => m.id !== id); syncComposerControls(); if (prevHas !== Boolean(S(c.draftText) || c.draftMedia.length > 0)) renderSidebarList(); },
      onPreview: (item) => {
        if (!item || item.uploading) return;
        const v = getViewerCtrl?.();
        if (!v?.openFilePreview) return;
        if (item.kind === 'file') {
          if (item.hostPath) v.openFilePreview({ cascadeId: tid, provider: 'codex', filePath: item.hostPath, title: item.name || '文件' });
          return;
        }
        if (item.previewUrl) v.openFilePreview({ cascadeId: tid, provider: 'codex', filePath: item.previewUrl, url: item.previewUrl, title: item.name || '图片', bytes: Number(item.sizeBytes || 0) });
      },
    });
    if (draftInput.value !== c.draftText) draftInput.value = c.draftText;
    autoResizeTextarea(draftInput);
    renderSlashCommandBar(slashBar, { draftText: c.draftText, slashCommands: CODEX_SLASH_COMMANDS, writable, online: Boolean(online && hasSel && !c.sendBusy), onPick: (cmd) => applyDraftText(tid, cmd, true) });
    draftInput.disabled = lockSend;
    draftInput.placeholder = !online ? OFFLINE_MSG : getLayoutMode() === 'mobile' ? '输入指令…' : '输入指令继续当前会话（⌘/Ctrl+Enter 发送）…';
    sendBtn.textContent = c.sendBusy ? '发送中…' : isBusy ? (c.busySendMode === 'steer' ? '引导' : '排队') : '发送';
    sendBtn.disabled = lockSend || (!c.draftText.trim() && !c.draftMedia.length);
    cancelBtn.textContent = c.cancelBusy ? '停止中…' : c.cancelConfirmArmedId === tid && tid ? '确认停止？' : '停止';
    cancelBtn.disabled = !wOk || !hasSel || c.cancelBusy;
    renderCodexComposerExtras({
      queueBarEl: codexQueueBar, state: c, canWrite: Boolean(wOk), isBusy, activeThread,
      allowStartWhileBusy: c.queuesByThread?.[tid]?.length === 1,
      startLabel: isBusy ? '立即引导' : '立即执行',
      onOpenQueueSheet: () => openQueueManager(tid, activeThread?.title || tid, isBusy),
      onOpenMergeSheet: () => openQueueManager(tid, activeThread?.title || tid, isBusy, { initialSelectAll: true }),
      onStartQueued: (it) => isBusy
        ? steerQueuedItem(tid, it).catch(setErr)
        : runQueueOp(() => getWsClient()?.codexQueueStart(tid, it?.id), tid, '已启动队列消息'),
      onDeleteQueued: (it) => runQueueOp(() => getWsClient()?.codexQueueDelete(tid, it?.id), tid, '已移除队列消息'),
    });
    const setPop = (m, cxp) => { state.modelPopoverOpen = m; state.contextPopoverOpen = cxp; if (m && !c.models?.length) refreshModels(); syncComposerControls(); };
    renderComposerFooterBar(refs, {
      catalog: normalizeCodexModelsCatalog(c), studioPrefs: { showModelDots: true, showEffortBar: true }, modelPopoverOpen: state.modelPopoverOpen, contextPopoverOpen: state.contextPopoverOpen, showHiddenModels: false,
      modelBusy: c.modelSelectBusy, metrics: hasSel ? buildCodexContextMetrics(c.tokenUsageByThread?.[tid]) : null, quota: null, footerVis: state.composerFooterVis, canWrite: writable, online, hasSelection: hasSel, sendBusy: c.sendBusy, compactBusy: c.compactBusy, compactSupported: true, mediaCount: c.draftMedia.length, maxMediaCount: getMaxAttachments(),
      extraPills: buildCodexFooterStatusPills({
        state: c, tid, canWrite: Boolean(wOk),
        onTogglePlanMode: togglePlanMode, onToggleBusySendMode: setBusySendMode,
      }),
      attachPlanActive: Boolean(c.planModeByThread?.[tid || '__draft__']),
      extraAttachItems: buildCodexAttachItems({
        state: c, tid, canWrite: Boolean(wOk), permissionMode: getThreadPermissionMode(tid),
        onTogglePlanMode: togglePlanMode, onTogglePermissionMode: (nextPerm) => setThreadPermissionMode(tid, nextPerm), onToggleBusySendMode: setBusySendMode,
      }),
      onSelectModelOption: selectModelOption, onCompact: compactThread,
      onToggleModelPopover: () => setPop(!state.modelPopoverOpen, false), onToggleContextPopover: () => setPop(false, !state.contextPopoverOpen),
      onCloseModelPopover: () => setPop(false, state.contextPopoverOpen), onCloseContextPopover: () => setPop(state.modelPopoverOpen, false),
      onPickCamera: () => mediaCameraInput?.click(), onPickImages: () => mediaImageInput?.click(), onPickFiles: () => mediaFileInput?.click(),
    });
    syncActionBanner(actionBanner, c, tid);
  }
  const normPerm = (m) => (m === 'full-access' ? 'full-access' : 'approval');
  const getDefaultPermissionMode = () => normPerm(cx().defaultPermissionMode);
  const getBusySendMode = () => (cx().busySendMode === 'steer' ? 'steer' : 'queue');
  const getThreadPermissionMode = (tid) => normPerm((tid && cx().permissionModeByThread?.[tid]) || getThread(tid)?.permissionMode || cx().defaultPermissionMode || 'approval');
  const setModePref = (key, saveFn, noticeFn) => (nextMode) => { const c = cx(); c[key] = saveFn(nextMode); setActionNotice(noticeFn(c[key])); renderMoreMenu(); syncComposerControls(); };
  const setDefaultPermissionMode = setModePref('defaultPermissionMode', saveCodexDefaultPermMode, (v) => `新会话默认权限已切为：${v === 'full-access' ? '完全权限' : '请求批准'}`);
  const setBusySendMode = setModePref('busySendMode', saveCodexBusySendMode, (v) => `忙时发送已切为：${v === 'steer' ? '立即引导' : '排队'}`);
  const getShowThinking = () => Boolean(cx().showThinking);
  const setShowThinking = (next) => { const c = cx(); c.showThinking = saveCodexShowThinking(Boolean(next)); setActionNotice(c.showThinking ? '已开启显示 Codex 思考过程' : '已隐藏 Codex 思考过程'); renderMoreMenu(); if (isCodex()) renderTimeline(); };
  function setThreadPermissionMode(tid, nextMode) {
    if (!tid) return;
    const mode = normPerm(nextMode);
    cx().permissionModeByThread[tid] = mode; patchThread(tid, { permissionMode: mode });
    if (canEdit()) wsCall('codexUpdateSettings', { threadId: tid, ...getCodexPermissionSpec(mode) });
    setActionNotice(mode === 'full-access' ? '已切为完全权限' : '已切为请求批准'); syncComposerControls();
  }
  function buildCollabPayload(isPlan, modelOv = '', effOv = '') {
    const c = cx(), active = getThread(sel()), model = modelOv || active?.model || c.preferredModel || c.defaultModel || c.models?.[0]?.model || '', effort = effOv || active?.reasoningEffort || c.preferredEffort || (isPlan ? 'medium' : null);
    return { mode: isPlan ? 'plan' : 'default', settings: { model, reasoning_effort: effort || null, developer_instructions: null } };
  }
  function togglePlanMode(nextPlan) {
    if (!canEdit()) return;
    const c = cx(), tid = sel();
    c.planModeByThread[tid || '__draft__'] = Boolean(nextPlan); saveCodexPlanModeMap(c.planModeByThread);
    if (tid) wsCall('codexUpdateSettings', { threadId: tid, collaborationMode: buildCollabPayload(Boolean(nextPlan)) });
    setActionNotice(nextPlan ? '已切为计划模式 (Plan)' : '已切回普通模式'); syncComposerControls();
  }
  async function selectModelOption(opt) {
    const ws = getWsClient(), c = cx();
    if (!ws || !canEdit() || !opt?.model) return;
    const rawVal = String(opt.model), exactMatch = (c.models || []).some((m) => m && (m.model === rawVal || m.id === rawVal)), sepIdx = exactMatch ? -1 : rawVal.lastIndexOf('::');
    const model = sepIdx >= 0 ? rawVal.slice(0, sepIdx) : rawVal, effort = sepIdx >= 0 ? rawVal.slice(sepIdx + 2) : '';
    state.modelPopoverOpen = false;
    await withBusy('modelSelectBusy', async () => {
      c.preferredModel = model; c.preferredEffort = effort; const tid = sel();
      if (tid) {
        const req = { threadId: tid, model };
        if (effort) req.effort = effort;
        if (c.planModeByThread?.[tid]) req.collaborationMode = buildCollabPayload(true, model, effort);
        await ws.codexUpdateSettings(req);
        patchThread(tid, effort ? { model, reasoningEffort: effort } : { model });
      }
    }, `已切换 Codex 模型：${opt.customLabel || model}`);
  }
  async function attachFiles(files) {
    if (!canEdit()) return;
    const c = cx(), ws = getWsClient(), tid = sel(), maxAtt = getMaxAttachments();
    const prevHas = Boolean(S(c.draftText) || c.draftMedia.length > 0);
    for (const file of isArr(files) ? files : []) {
      if (c.draftMedia.length >= maxAtt) { state.actionError = `单次最多附带 ${maxAtt} 个附件`; break; }
      if (isInlineImageFile(file)) { try { c.draftMedia = c.draftMedia.concat(await compressImageFile(file)); state.actionError = ''; } catch (err) { state.actionError = formatCodexErr(err); } syncComposerControls(); continue; }
      const tempId = `cup-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      c.draftMedia = c.draftMedia.concat({ id: tempId, kind: 'file', name: String(file?.name || '文件'), mimeType: String(file?.type || 'application/octet-stream'), sizeBytes: Number(file?.size || 0), uploading: true });
      state.actionError = ''; syncComposerControls();
      try { const up = await uploadNonImageAttachment({ wsClient: ws, cascadeId: tid, file, provider: 'codex' }); if (sel() === tid) { c.draftMedia = c.draftMedia.map((m) => (m.id === tempId ? up : m)); setActionNotice(`已上传 Codex 附件 ${up.name}`); } }
      catch (err) { if (sel() === tid) { c.draftMedia = c.draftMedia.filter((m) => m.id !== tempId); state.actionError = formatCodexErr(err); } }
      syncComposerControls();
    }
    syncComposerControls();
    if (prevHas !== Boolean(S(c.draftText) || c.draftMedia.length > 0) && isCodex()) renderSidebarList();
  }
  async function sendDraft({ forceIgnoreDesktopDraft = false, sendModeOverride = '' } = {}) {
    const ws = getWsClient(), c = cx(), tid = sel();
    if (!ws || !tid || !canEdit() || c.sendBusy || (!c.draftText.trim() && !c.draftMedia.length)) return;
    if (c.draftMedia.some((m) => m?.uploading)) { state.actionError = '附件仍在上传中，请稍候再发送'; return syncComposerControls(); }
    const textSnap = c.draftText, mediaSnap = c.draftMedia.slice(), active = getThread(tid), busy = isThreadBusy(active, tid);
    const hasQueued = Array.isArray(c.queuesByThread?.[tid]) && c.queuesByThread[tid].length > 0;
    const sendMode = sendModeOverride || (busy || hasQueued ? (c.busySendMode === 'steer' ? 'steer' : 'queue') : 'auto');
    const expectedTurnId = sendMode === 'steer' && busy ? activeTurnIdOf(active, tid) : '';
    const model = active?.model || c.preferredModel || c.defaultModel || '', effort = active?.reasoningEffort || c.preferredEffort || '';
    const media = mediaSnap.filter((m) => m && m.kind !== 'file' && m.dataBase64).map(({ name, mimeType, dataBase64 }) => ({ name, mimeType, dataBase64 }));
    const uploadedFiles = mediaSnap.filter((m) => m && m.kind === 'file' && m.hostPath).map((m) => ({ hostPath: m.hostPath, fileName: m.name, mimeType: m.mimeType }));
    const explicitPerm = c.permissionModeByThread?.[tid], permSpec = explicitPerm ? getCodexPermissionSpec(normPerm(explicitPerm)) : null;
    const clientUserMessageId = getClientMsgId(tid);
    clearSendState(tid, { clearGuard: true });
    c.sendBusy = true; state.actionError = ''; syncComposerControls();
    try {
      const req = { threadId: tid, text: textSnap, media, uploadedFiles, sendMode, clientUserMessageId };
      if (forceIgnoreDesktopDraft) req.forceIgnoreDesktopDraft = true;
      if (c.planModeByThread?.[tid]) req.collaborationMode = buildCollabPayload(true, model, effort);
      if (permSpec) Object.assign(req, { permissionMode: permSpec.permissionMode, approvalPolicy: permSpec.approvalPolicy, sandboxPolicy: permSpec.sandboxPolicy });
      if (model) req.model = model;
      if (effort) req.effort = effort;
      if (expectedTurnId) req.expectedTurnId = expectedTurnId;
      const res = await ws.codexSendMessage(req);
      clearSendState(tid, { clearGuard: true, clearUncertain: true, rotateId: true });
      if (sel() === tid) { if (c.draftText === textSnap) { c.draftText = ''; saveDraft(tid); } if (c.draftMedia.length === mediaSnap.length) { c.draftMedia = []; c.draftMediaByThread.delete(tid); } }
      else { saveDraft(tid); c.draftMediaByThread.delete(tid); }
      if (res?.mode === 'queued') { const curQ = isArr(c.queuesByThread[tid]) ? c.queuesByThread[tid] : []; if (res.queuedSubmission && !curQ.some((q) => q?.id === res.queuedSubmission.id)) c.queuesByThread[tid] = [...curQ, res.queuedSubmission]; setActionNotice('已加入待发队列'); }
      else if (res?.mode === 'steered') setActionNotice('已立即引导当前执行轮次');
      else { applyCodexTurnEvent(c, { threadId: tid, phase: 'started', turn: res?.turn || { id: '', status: 'inProgress' } }); setActionNotice(res?.fallbackToNewTurn ? '上一轮已结束，已自动开启新轮次' : '指令已发送至 Codex'); }
      observeThreads(); syncViews('st');
    } catch (err) {
      const code = String(err?.code || ''), msg = String(err?.message || ''), hasErr = (k) => code.includes(k) || msg.includes(k);
      if (hasErr('desktop_has_unsent_draft')) {
        const rawPrev = err?.detail || err?.data?.detail || err?.data?.desktopDraftPreview || err?.data?.draftPreview || err?.desktopDraftPreview || (msg.includes(':') ? msg.slice(msg.indexOf(':') + 1).trim() : '');
        c.pendingGuardByThread[tid] = { kind: 'desktop_draft', preview: String(rawPrev || '').slice(0, 48), clientUserMessageId };
      } else if (sendMode === 'steer' && hasErr('turn_already_ended')) {
        if (active) clearLiveTurn(tid, '');
        c.pendingGuardByThread[tid] = { kind: 'turn_ended', clientUserMessageId };
      } else if (isDisconnectErr(err, isWsOnline())) {
        const trimTxt = textSnap.trim();
        c.uncertainSendByThread[tid] = { clientUserMessageId, textPreview: trimTxt.slice(0, 48), textFull: trimTxt, sentAt: Date.now() };
        if (isWsOnline() && isTimeoutErr(err)) {
          const checkTimer = setTimeout(() => { if (isWsOnline() && c.uncertainSendByThread?.[tid]?.clientUserMessageId === clientUserMessageId) refreshSnapshot(tid); }, 1500);
          checkTimer?.unref?.();
        }
      } else if (sel() === tid) state.actionError = formatCodexErr(err);
    } finally { c.sendBusy = false; syncComposerControls(); }
  }
  async function interruptTurn() {
    const ws = getWsClient(), c = cx(), tid = sel();
    if (!ws || !tid || !canEdit() || c.cancelBusy) return;
    if (c.cancelConfirmArmedId !== tid) { c.cancelConfirmArmedId = tid; if (cancelTimer) clearTimeout(cancelTimer); cancelTimer = setTimeout(() => { if (c.cancelConfirmArmedId === tid) { c.cancelConfirmArmedId = ''; cancelTimer = null; syncComposerControls(); } }, 4000); return syncComposerControls(); }
    if (cancelTimer) { clearTimeout(cancelTimer); cancelTimer = null; }
    c.cancelConfirmArmedId = '';
    await withBusy('cancelBusy', () => ws.codexInterruptTurn(tid, activeTurnIdOf(getThread(tid), tid)), '已发送中断指令');
  }
  async function compactThread() {
    const ws = getWsClient(), tid = sel();
    if (!ws || !tid || !canEdit() || cx().compactBusy) return;
    state.contextPopoverOpen = false;
    await withBusy('compactBusy', async () => { await ws.codexCompactThread(tid); refreshSnapshot(tid); }, '已触发 Codex 上下文压缩 (/compact)');
  }
  const threadWrite = (tid, ok, fn) => {
    const ws = getWsClient();
    if (!ws || !tid || !canEdit() || !ok) return Promise.resolve(false);
    state.actionError = '';
    return fn(ws, cx()).then(() => { refreshThreads(); return true; }, (err) => { setErr(err); return false; });
  };
  const removeThreadLocally = (threadId, notice) => {
    const c = cx();
    markThreadRead(threadId, { syncServer: false });
    c.threads = (c.threads || []).filter((t) => t && t.id !== threadId);
    if (c.selectedThreadId === threadId) { c.selectedThreadId = ''; c.draftText = ''; c.draftMedia = []; if (getLayoutMode() === 'mobile') { state.mobileView = 'list'; applyLayoutAttrs(); } }
    setActionNotice(notice);
  };
  const annotateThread = (threadId, patch) => threadWrite(threadId, patch && typeof patch === 'object', async (ws, c) => {
    const res = await ws.codexAnnotateThread(threadId, patch);
    if (patch.archived === true) { saveDraft(threadId, ''); c.draftMediaByThread?.delete?.(threadId); removeThreadLocally(threadId, '已归档 Codex 会话'); }
    else {
      const pid = patch.projectId !== undefined ? S(patch.projectId) : undefined, proj = pid ? (c.projects || []).find((p) => p?.id === pid) || null : null;
      const p = { ...patch, ...(res?.thread && typeof res.thread === 'object' ? res.thread : {}) };
      if (pid !== undefined) { p.projectId = pid; p.projectName = pid ? (proj?.name || pid) : ''; }
      patchThread(threadId, p);
      setActionNotice(pid !== undefined ? (pid ? `已移动到项目「${proj?.name || pid}」` : '已移出当前项目') : typeof patch.unread === 'boolean' ? (patch.unread ? '已标记为未读' : '已标记为已读') : typeof patch.pinned === 'boolean' ? (patch.pinned ? '已置顶 Codex 会话' : '已取消置顶') : '已重命名 Codex 会话');
    }
    syncAll();
  });
  const toggleUnread = (threadId, nextUnread) => {
    const target = typeof nextUnread === 'boolean' ? nextUnread : !isThreadUnread(threadId);
    if (!target) markThreadRead(threadId, { syncServer: false }); else addPersistedUnread(threadId, false);
    return annotateThread(threadId, { unread: target });
  };
  const moveProject = (threadId, nextProjectId) => annotateThread(threadId, { projectId: S(nextProjectId) });
  const forkThread = (threadId) => threadWrite(threadId, true, async (ws, c) => {
    const forked = (await ws.codexForkThread(threadId))?.thread || null;
    if (forked?.id) c.threads = [forked, ...(c.threads || []).filter((t) => t && t.id !== forked.id)];
    setActionNotice('已创建分支对话');
    if (forked?.id) selectThread(forked.id); else syncList();
  });
  const deleteThread = (threadId) => threadWrite(threadId, true, async (ws, c) => {
    await ws.codexDeleteThread(threadId);
    saveDraft(threadId, '');
    c.draftMediaByThread?.delete?.(threadId);
    for (const k of ['snapshots', 'streams', 'queuesByThread', ...THREAD_OBJ_KEYS]) delete c[k]?.[threadId];
    removeThreadLocally(threadId, '已永久删除 Codex 会话');
    syncAll();
  });
  async function copyTranscript(convo) {
    if (!convo?.id) return false;
    const lines = [`# ${convo.title || convo.id}`, ''];
    for (const s of getCodexVisibleSteps(cx(), convo.id)) { const txt = String(s?.text || '').trim(); if (txt && (s.type === 'USER_INPUT' || s.type === 'PLANNER_RESPONSE')) lines.push(s.type === 'USER_INPUT' ? '### 用户' : '### Codex', '', txt, ''); }
    const md = lines.join('\n').trim();
    if (!md) { setActionNotice('该会话暂无可复制文本'); return false; }
    const ok = await copyPlainText(md);
    if (ok) setActionNotice('已复制会话 Markdown');
    return ok;
  }
  async function copyCwd(convo) {
    const cwd = String(convo?.cwd || '').trim();
    if (!cwd) { setActionNotice('该会话未设置工作目录'); return false; }
    const ok = await copyPlainText(cwd);
    setActionNotice(ok ? '已复制工作目录' : '复制失败，请检查剪贴板权限');
    return ok;
  }
  async function syncQueueCall(tid, promiseFn, notice = '') {
    const r = await promiseFn();
    if (Array.isArray(r?.items)) cx().queuesByThread[tid] = r.items;
    if (r?.cleanupPending) setActionNotice('已发送，但有原消息未移除，请检查队列，避免重复发送');
    else if (notice) setActionNotice(notice);
    syncComposerControls();
    return r;
  }
  async function steerQueuedItem(tid, item, text) {
    const ws = getWsClient();
    if (!ws || !canEdit()) throw new Error('当前无法发送，请检查连接和写入权限');
    const expectedTurnId = activeTurnIdOf(getThread(tid), tid);
    return syncQueueCall(tid, () => ws.codexQueueSteer(tid, item.id, { expectedTurnId, text }), '已立即引导当前执行轮次');
  }
  async function runQueueOp(promiseFn, tid, notice = '') {
    if (!canEdit() || !tid) return;
    try { await syncQueueCall(tid, promiseFn, notice); } catch (err) { setErr(err); }
  }
  function openQueueManager(tid, threadTitle, isBusy, { initialSelectAll = false } = {}) {
    const ws = getWsClient(), c = cx(), canW = canEdit();
    if (!ws || !tid) return;
    activeQueueModal?.close?.();
    const modal = openCodexQueueModal({
      threadTitle,
      items: c.queuesByThread?.[tid] || [],
      isBusy,
      canWrite: canW,
      initialSelectAll,
      attachments: { wsClient: ws, cascadeId: tid, provider: 'codex', max: getMaxAttachments(), viewer: getViewerCtrl?.() },
      onUpdateItem: (it, txt, edit) => syncQueueCall(tid, () => ws.codexQueueUpdate(tid, it.id, txt, edit)),
      onDeleteItem: (it) => syncQueueCall(tid, () => ws.codexQueueDelete(tid, it.id)),
      onReorderItems: (ids) => syncQueueCall(tid, () => ws.codexQueueReorder(tid, ids)),
      onStartItem: (it) => syncQueueCall(tid, () => ws.codexQueueStart(tid, it?.id), '已启动队列消息'),
      onSteerItem: async (it, text) => {
        try { return await steerQueuedItem(tid, it, text); }
        catch (err) { throw new Error(formatCodexErr(err)); }
      },
      onMergeSendItems: (picked, _txt, textOverrides) => syncQueueCall(tid, () => ws.codexQueueMergeSend(tid, picked.map((x) => x?.id).filter(Boolean), { textOverrides }), `已合并发送 ${picked.length} 条队列消息`),
      onClose: () => { if (activeQueueModal?.modal === modal) activeQueueModal = null; },
    });
    if (modal) activeQueueModal = { tid, modal, close: () => modal.close() };
  }
  async function submitNewChat() {
    const ws = getWsClient(), c = cx(), text = S(state.newChatPrompt);
    if (!ws || !canEdit() || state.newChatBusy || !text) return;
    const pid = S(state.newChatProjectId), proj = (c.projects || []).find((p) => p?.id === pid) || null, permMode = getDefaultPermissionMode();
    state.newChatBusy = true; state.newChatError = ''; renderNewChat();
    try {
      const req = { projectId: pid, cwd: proj?.rootPath || '', text, ...getCodexPermissionSpec(permMode) };
      if (c.preferredModel || c.defaultModel) req.model = c.preferredModel || c.defaultModel;
      if (c.preferredEffort) req.effort = c.preferredEffort;
      const res = await ws.codexCreateThread(req);
      const created = res?.thread || null, tid = created?.id || '', turnId = String(res?.turn?.id || created?.activeTurnId || '');
      state.newChatOpen = false; state.newChatPrompt = ''; state.newChatBusy = false; setActionNotice('新 Codex 会话已启动');
      renderNewChat();
      if (tid) {
        c.permissionModeByThread[tid] = normPerm(created?.permissionMode || permMode);
        const rPid = created.projectId || pid || '', rProjName = created.projectName || (rPid ? (c.projects || []).find((p) => p?.id === rPid)?.name || proj?.name || rPid : '');
        const entry = { ...created, permissionMode: c.permissionModeByThread[tid], title: created.title || text.slice(0, 96), preview: created.preview || text, turnActive: true, isRunning: true, activeTurnId: turnId, status: 'RUNNING', lastModifiedTime: created.lastModifiedTime || Date.now() };
        if (rPid) { entry.projectId = rPid; entry.projectName = rProjName; }
        c.threads = [entry, ...(c.threads || []).filter((t) => t && t.id !== tid)];
        c.snapshots[tid] = { threadId: tid, hydrated: true, steps: [{ itemId: `opt-u-${turnId || Date.now()}`, turnId, idx: 0, type: 'USER_INPUT', codexKind: 'userMessage', text, status: 'DONE', optimistic: true, createdAt: Date.now() }], activeTurnId: turnId, turnActive: true, status: 'RUNNING', hasMore: false, backwardsCursor: null, source: 'codex' };
        applyCodexTurnEvent(c, { threadId: tid, phase: 'started', turn: res?.turn || { id: turnId, status: 'inProgress' } });
        selectThread(tid);
      }
      refreshThreads();
    } catch (err) { state.newChatError = formatCodexErr(err); } finally { if (state.newChatBusy) { state.newChatBusy = false; renderNewChat(); } }
  }
  async function respondInbox(item, payload, { jumpBack = false } = {}) {
    const ws = getWsClient(), c = cx(), reqKey = String(item?.id || item?.requestId || '');
    if (!ws || !reqKey || !canEdit() || c.inboxBusyIds[reqKey]) return;
    const refs = getRefs(), ae = refs?.timeline?.ownerDocument?.activeElement;
    if (ae && refs?.timeline?.querySelector?.('.rc-codex-inline-host')?.contains(ae)) ae.blur?.();
    c.inboxBusyIds[reqKey] = true; state.actionError = ''; syncViews('ist');
    try {
      const res = await ws.codexRespondInbox({ requestId: item.requestId ?? item.id, threadId: item.threadId, itemId: item.itemId, ...payload });
      if (!res?.ok) throw new Error(res?.error || 'respond_failed');
      mergeCodexInboxDelta(c, { upsert: [{ ...item, state: 'answered', updatedAt: Date.now() }] });
      if (item?.method === 'item/plan/requestImplementation') {
        if (res.exitPlanMode === true || res.action === 'implement') {
          const planTid = item.threadId || sel();
          if (planTid) {
            c.planModeByThread ??= Object.create(null);
            c.planModeByThread[planTid] = false;
            saveCodexPlanModeMap(c.planModeByThread);
          }
          setActionNotice('已确认并开始实施计划');
        } else {
          setActionNotice('已发送调整意见，继续完善计划');
        }
      } else {
        setActionNotice('已提交回答并写回 Codex');
      }
      if (jumpBack && item.threadId) { state.inboxOpen = false; jumpToThread(item.threadId); }
    } catch (err) { state.actionError = formatCodexErr(err); } finally { delete c.inboxBusyIds[reqKey]; syncViews('ihstc'); }
  }
  const respondInboxApproval = (item, ch, opts) => respondInbox(item, ch && typeof ch === 'object' && 'decision' in ch ? { decision: ch.decision, scope: ch.scope, permissions: ch.permissions } : { decision: ch }, opts);
  async function selectThread(threadId, { skipHistoryPush = false } = {}) {
    if (!threadId) return;
    const c = cx(), prev = sel();
    if (prev === threadId && state.mobileView === 'detail' && skipHistoryPush && c.snapshots?.[threadId]?.hydrated) {
      markThreadRead(threadId);
      return;
    }
    if (prev !== threadId) {
      if (activeQueueModal && activeQueueModal.tid !== threadId) { activeQueueModal.close(); activeQueueModal = null; }
      const maxAtt = getMaxAttachments();
      if (prev) { saveDraft(prev, c.draftText); if (c.draftMedia.length) c.draftMediaByThread.set(prev, c.draftMedia.slice(0, maxAtt)); else c.draftMediaByThread.delete(prev); }
      c.draftText = loadConversationDraft(`codex:${threadId}`); c.draftMedia = (c.draftMediaByThread.get(threadId) || []).slice(0, maxAtt);
      c.cancelConfirmArmedId = c.snapshotError = state.actionError = ''; state.modelPopoverOpen = state.contextPopoverOpen = false;
    } else if (!c.draftText) {
      const saved = loadConversationDraft(`codex:${threadId}`);
      if (saved) c.draftText = saved;
    }
    c.selectedThreadId = threadId; state.mobileView = 'detail';
    markThreadRead(threadId);
    if (!skipHistoryPush) getMobileHistory?.()?.enterDetail(threadId);
    c.loadingSnapshot = !c.snapshots?.[threadId]?.hydrated;
    if (isCodex()) renderWorkspace();
    const ws = getWsClient();
    if (!ws || !isWsOnline()) return;
    const snapPromise = refreshSnapshot(threadId);
    ws.codexWatchThread(threadId).catch(() => {});
    await snapPromise;
  }
  async function refreshSnapshot(threadId) {
    const ws = getWsClient(), c = cx();
    if (!ws || !threadId) return false;
    const reqSeq = ++snapshotReqSeq, hadSnap = Boolean(c.snapshots?.[threadId]?.hydrated), limit = hadSnap ? 15 : 6;
    const changes = {};
    pendingSnapshot = { id: threadId, changes };
    const prevBadgeCount = computeCodexInboxBadgeCount(c);
    const pendingSigForThread = () => (c.inbox?.items || [])
      .filter((it) => it && it.state === 'pending' && (!it.threadId || it.threadId === threadId))
      .map((it) => String(it.id || it.requestId || ''))
      .join('|');
    const prevPendingSig = pendingSigForThread();
    let inboxMerged = false;
    c.loadingSnapshot = !hadSnap; c.snapshotError = '';
    if (!hadSnap && sel() === threadId) syncViews('t');
    try {
      const res = await ws.codexFetchSnapshot(threadId, { limit });
      if (reqSeq !== snapshotReqSeq) return false;
      const thread = res?.thread && { ...res.thread, ...changes };
      const hasLiveTurn = 'turnActive' in changes;
      const activeTurnId = String((hasLiveTurn ? changes.activeTurnId : res?.activeTurnId || thread?.activeTurnId) || '');
      const turnActive = Boolean(activeTurnId || thread?.isRunning || changes.turnActive);
      applyCodexSnapshot(c, threadId, { ...res, activeTurnId, turnActive, status: turnActive ? 'RUNNING' : 'IDLE' });
      for (const s of isArr(res?.streamItems) ? res.streamItems : []) {
        if (hasLiveTurn && (!turnActive || s?.turnId !== activeTurnId)) continue;
        if (s?.itemId && s.text && !c.streams?.[threadId]?.itemsById?.[s.itemId]) applyCodexStreamDelta(c, { threadId, turnId: s.turnId, itemId: s.itemId, channel: s.channel, delta: s.text });
      }
      if (isArr(res?.queue)) {
        c.queuesByThread[threadId] = res.queue;
        if (activeQueueModal && activeQueueModal.tid === threadId) activeQueueModal.modal.updateItems(res.queue, { isBusy: turnActive });
      }
      if (res?.tokenUsage) c.tokenUsageByThread[threadId] = res.tokenUsage;
      if (thread) {
        if (thread.permissionMode && !c.permissionModeByThread[threadId]) c.permissionModeByThread[threadId] = normPerm(thread.permissionMode);
        const curT = getThread(threadId), sc = Math.max(Number(curT?.stepCount || 0), Number(thread.stepCount || 0), Number(res.stepCount || 0), c.snapshots?.[threadId]?.steps?.length ?? 0);
        const patch = { ...thread, turnActive, activeTurnId, stepCount: sc };
        if (c.permissionModeByThread[threadId]) patch.permissionMode = c.permissionModeByThread[threadId];
        if (isViewingThread(threadId)) {
          if (thread.unread) markThreadRead(threadId);
          patch.unread = false;
        }
        patchThread(threadId, patch, true);
      }
      if (isArr(res?.inboxItems)) {
        const upserts = res.inboxItems.filter(Boolean).map((it) => (it.threadId ? it : { ...it, threadId }));
        const keepIds = new Set(upserts.map((it) => String(it.id || it.requestId || '')).filter(Boolean));
        const removeIds = res?.source === 'cdp'
          ? (c.inbox?.items || []).filter((it) => it && it.state === 'pending' && it.threadId === threadId && !keepIds.has(String(it.id || it.requestId || ''))).map((it) => String(it.id || it.requestId || '')).filter(Boolean)
          : [];
        if (upserts.length || removeIds.length) {
          mergeCodexInboxDelta(c, { ...(upserts.length ? { upsert: upserts } : {}), ...(removeIds.length ? { removeIds } : {}) });
          inboxMerged = true;
        }
      }
      const recRes = reconcileCodexUncertainSend(c, threadId);
      if (recRes) {
        if (recRes.matched) {
          clearSendState(threadId, { clearGuard: true, clearUncertain: true, rotateId: true });
          saveDraft(threadId); c.draftMediaByThread.delete(threadId);
          if (sel() === threadId) { c.draftText = ''; c.draftMedia = []; }
          setActionNotice('上一条消息已送达');
        } else setActionNotice('未在历史中确认到上一条消息，已保留草稿，请核对后手动重发');
      }
      observeThreads();
      return true;
    } catch (err) {
      if (reqSeq !== snapshotReqSeq) return false;
      if (sel() === threadId) c.snapshotError = formatCodexErr(err);
      return false;
    } finally {
      if (reqSeq !== snapshotReqSeq) return;
      pendingSnapshot = null;
      c.loadingSnapshot = false;
      if (sel() === threadId) {
        if (getLayoutMode() === 'mobile' && state.mobileView === 'detail') {
          const inboxChanged = inboxMerged || prevBadgeCount !== computeCodexInboxBadgeCount(c) || prevPendingSig !== pendingSigForThread();
          syncViews(inboxChanged ? 'itc' : 'tc');
        } else {
          syncViews('ihstc');
        }
      } else if (inboxMerged) syncViews('ihs');
    }
  }
  async function loadOlderTurns(threadId) {
    const ws = getWsClient(), c = cx(), cursor = c.snapshots?.[threadId]?.backwardsCursor;
    if (!ws || !threadId || !cursor || c.loadingOlder) return;
    const tl = getRefs()?.timeline, prevH = tl?.scrollHeight || 0, prevTop = tl?.scrollTop || 0;
    c.loadingOlder = true; renderTimeline();
    try { applyCodexSnapshot(c, threadId, await ws.codexFetchSnapshot(threadId, { cursor, limit: 15 }), { prependOlder: true }); c.loadingOlder = false; renderTimeline(); if (tl) tl.scrollTop = prevTop + Math.max(0, tl.scrollHeight - prevH); }
    catch (err) { c.loadingOlder = false; setErr(err); renderTimeline(); }
  }
  async function refreshProjects() {
    const seq = threadRefreshSeq, revision = projectRevision;
    const r = await wsCall('codexListProjects');
    if (seq !== threadRefreshSeq || revision !== projectRevision || !isArr(r?.projects)) return;
    syncCodexDesktopProjects(r.projects);
    syncList();
  }
  function applyThreadPageMeta(res) {
    const c = cx();
    if (res.status) applyStatusPayload(res.status);
    // Thread pages can carry a cached list from before the project RPC or desktop push.
    if (authoritativeProjectSeq !== threadRefreshSeq && isArr(res.projects) && res.projects.length) {
      c.projects = res.projects;
      reconcileUi(c);
    }
    if (res.activeDesktopThreadId !== undefined) c.activeDesktopThreadId = String(res.activeDesktopThreadId || '');
    if ('hostAttached' in res) {
      c.hostAttached = Boolean(res.hostAttached);
      c.status = c.hostAttached ? 'ready' : (c.status === 'starting' ? 'stopped' : c.status);
    } else if (!res.status && res.ok && res.source !== 'disk' && c.status === 'starting') {
      c.hostAttached = true; c.status = 'ready';
    }
  }
  function reconcileAndStoreThreads(threadsMap, serverAuthoritative) {
    const c = cx(), prevById = new Map((c.threads || []).filter((t) => t?.id).map((t) => [t.id, t])), nowMs = Date.now(), sid = sel(), selT = sid ? getThread(sid) : null;
    let unreadDirty = false;
    // An older page must not drop a desktop thread pushed after the refresh began.
    const inserted = c.threads.filter(t => liveInsertions.has(t.id));
    const mergedList = Array.from(threadsMap.values()).filter(t => !liveInsertions.has(t.id)).map((inc) => {
      const prev = prevById.get(inc.id) || null, changes = liveListChanges.get(inc.id);
      const merged = { ...inc, ...changes };
      if (changes && prev) {
        if (prev.stepCount > (merged.stepCount ?? 0)) merged.stepCount = prev.stepCount;
        if (prev.turnCount > (merged.turnCount ?? 0)) merged.turnCount = prev.turnCount;
      }
      if (!isBusyFlag(merged)) {
        if (shouldKeepRunning(prev, inc.id, nowMs)) {
          const keepTurnId = activeTurnIdOf(prev, inc.id);
          merged.turnActive = merged.isRunning = true; merged.status = 'RUNNING';
          if (keepTurnId) merged.activeTurnId = keepTurnId;
        } else {
          if (c.snapshots?.[inc.id]?.turnActive || c.snapshots?.[inc.id]?.activeTurnId || c.streams?.[inc.id]?.status === 'RUNNING') {
            clearSnapAndStream(inc.id, merged.status || 'IDLE');
          }
          merged.turnActive = merged.isRunning = false;
          merged.activeTurnId = '';
        }
      }
      const mergedWaiting = hasPendingInbox(merged.id) || Number(merged.waitingCount ?? merged.pendingCount ?? 0) > 0;
      if (isBusyFlag(merged) || mergedWaiting) {
        merged.unread = false; codexAlerts.markRead(merged.id);
        if (localCompletedUnread.delete(merged.id)) unreadDirty = true;
      } else if (serverAuthoritative && merged.unread === false) {
        codexAlerts.markRead(merged.id);
        if (localCompletedUnread.delete(merged.id)) unreadDirty = true;
      }
      return merged;
    });
    if (unreadDirty) persistUnread();
    if (selT && !threadsMap.has(selT.id) && !liveInsertions.has(selT.id) && isThreadBusy(selT, selT.id)) mergedList.unshift(selT);
    c.threads = [...inserted, ...mergedList];
    saveCodexSidebarCache(c.projects, c.threads);
    observeThreads();
    if (c.pendingFocusTarget && c.threads.length > 0) {
      const pending = c.pendingFocusTarget;
      c.pendingFocusTarget = '';
      const resolved = resolveCodexFocusId(pending);
      if (resolved) setTimeout(() => { if (isCodex()) selectThread(resolved); }, 0);
    }
  }
  async function continueThreadPages(seq, startCursor, threadsMap, serverAuthoritative) {
    const ws = getWsClient(), c = cx(), seenCursors = new Set(startCursor ? [startCursor] : []);
    let cursor = startCursor;
    try {
      while (cursor) {
        const res = await ws.codexListThreads({ limit: 100, cursor });
        if (seq !== threadRefreshSeq || !isArr(res?.threads)) return;
        applyThreadPageMeta(res);
        if (res.hostAttached === true) serverAuthoritative = true;
        // Earlier pages may have received live terminal updates during this request.
        for (const t of c.threads) {
          const row = threadsMap.get(t.id);
          if (row && isArr(t.backgroundTasks)) {
            row.backgroundTasks = t.backgroundTasks;
            row.backgroundRunning = t.backgroundRunning;
          }
        }
        for (const t of res.threads) if (t?.id && !threadsMap.has(t.id)) threadsMap.set(t.id, t);
        cursor = res.nextCursor || '';
        if (cursor && seenCursors.has(cursor)) throw new Error('会话分页未能继续，请刷新重试');
        if (cursor) seenCursors.add(cursor);
        reconcileAndStoreThreads(threadsMap, serverAuthoritative);
        syncViews('hs');
      }
    } catch (err) { if (seq === threadRefreshSeq) setActionNotice(formatCodexErr(err)); }
    finally { if (seq === threadRefreshSeq) c.loadingThreads = false; }
  }
  async function applyFirstThreadPage(seq, res, { awaitPages = true, syncFn = () => syncList() } = {}) {
    if (seq !== threadRefreshSeq) return false;
    if (!isArr(res?.threads)) { cx().loadingThreads = false; return true; }
    applyThreadPageMeta(res);
    const threadsMap = new Map();
    for (const t of res.threads) if (t?.id && !threadsMap.has(t.id)) threadsMap.set(t.id, t);
    const serverAuth = res.hostAttached === true;
    reconcileAndStoreThreads(threadsMap, serverAuth);
    syncFn();
    if (!res.nextCursor) { cx().loadingThreads = false; return true; }
    const rest = continueThreadPages(seq, res.nextCursor, threadsMap, serverAuth);
    if (awaitPages) await rest;
    return true;
  }
  async function refreshThreads({ reloadProjects = false } = {}) {
    const ws = getWsClient(), c = cx(), seq = ++threadRefreshSeq;
    liveInsertions.clear();
    liveListChanges.clear();
    if (!ws) return;
    c.loadingThreads = true;
    if (reloadProjects) void refreshProjects();
    try { await applyFirstThreadPage(seq, await ws.codexListThreads({ limit: 100, cursor: '' })); }
    catch (err) { if (seq === threadRefreshSeq) { c.loadingThreads = false; setActionNotice(formatCodexErr(err)); } }
  }
  async function refreshModels() { const r = await wsCall('codexFetchModels'), c = cx(); if (!r?.ok) return; if (isArr(r.models)) c.models = r.models; if (r.defaultModel) c.defaultModel = r.defaultModel; if (isArr(r.collaborationModes)) c.collaborationModes = r.collaborationModes; syncViews('c'); }
  async function refreshInbox({ authoritative = true } = {}) {
    const c = cx(), startInboxRef = c.inbox, r = await wsCall('codexFetchInbox');
    if (!r?.ok || (!authoritative && c.inbox !== startInboxRef)) return;
    mergeCodexInboxDelta(c, r); syncViews('ihst');
  }
  async function refreshOverview({ force = false, manual = false } = {}) {
    const c = cx(), startedAt = Date.now();
    if (manual) { c.overviewRefreshing = true; syncViews('o'); void refreshProjects(); }
    try {
      const r = await wsCall('codexFetchOverview', { force });
      if (manual) { const rem = 550 - (Date.now() - startedAt); if (rem > 0) await new Promise((res) => setTimeout(res, rem)); }
      if (!r?.ok) return;
      c.overview = r;
      if (r.status) applyStatusPayload(r.status);
      if (authoritativeProjectSeq !== threadRefreshSeq && !c.projects.length && isArr(r.projects) && r.projects.length) {
        c.projects = r.projects;
        reconcileUi(c);
      }
      c.overviewRefreshing = false;
      syncViews('ro'); renderMoreMenu();
    } finally {
      if (c.overviewRefreshing) { c.overviewRefreshing = false; syncViews('o'); }
    }
  }
  async function reconnectCodex() {
    const ws = getWsClient();
    if (!ws || !canSteer()) return;
    try {
      applyStatusPayload(await (ws.codexReconnect ? ws.codexReconnect() : ws.codexRestart?.()));
      setActionNotice(isHostAttached() ? '已重新挂载 Codex 桌面 CDP' : '已尝试重新挂载，桌面 CDP 仍未就绪');
      await refreshAll();
    } catch (err) { setErr(err); }
  }
  // Desktop UI deltas and disk snapshots aren't CDP connection probes.
  // Only a status reply or a newer status push can unlock the engine.
  let probeSeq = 0;
  let pendingNotification = '';
  function setAvailability(next) {
    const c = cx();
    const wasReady = c.cdpAvailability === 'ready';
    c.cdpAvailability = next;
    const ready = next === 'ready';
    if (ready || next === 'disabled' || next === 'offline') {
      const restore = state.restoreCodex;
      state.restoreCodex = false;
      if (!ready && isCodex()) {
        const keepSettings = state.moreMenuOpen;
        ++threadRefreshSeq;
        ++snapshotReqSeq;
        c.loadingThreads = false;
        switchEngine('agy');
        state.moreMenuOpen = keepSettings;
        setActionNotice('Codex 桌面未连接，已切回 AGY。可在设置中查看开启方法。');
      }
      if (ready && pendingNotification) {
        const target = pendingNotification;
        pendingNotification = '';
        openFromNotification(target);
      } else if (ready && restore && !isCodex() && !state.moreMenuOpen && !state.newChatOpen && state.mobileView !== 'detail') {
        switchEngine('codex');
      }
      if (!ready && pendingNotification) {
        pendingNotification = '';
        setActionNotice('Codex 桌面未连接，请在设置中查看开启方法');
      }
    }
    syncEngineBadges(getRefs());
    if (wasReady !== ready) onAvailabilityChange?.();
    renderMoreMenu();
  }

  function receiveStatus(data) {
    if (!data || typeof data !== 'object' || !('hostAttached' in data || 'connected' in data || data.state)) return false;
    applyStatusPayload(data);
    if (isHostAttached()) setAvailability('ready');
    else if (data.state === 'disabled') setAvailability('disabled');
    else if (!['connecting', 'starting'].includes(data.state)) setAvailability('offline');
    else if (cx().cdpAvailability === 'checking') setAvailability('unknown');
    return true;
  }

  async function checkAvailability() {
    const ws = getWsClient(), c = cx();
    if (!isWsOnline() || !ws?.codexStatus) return false;
    const seq = ++probeSeq;
    if (c.cdpAvailability !== 'ready') setAvailability('checking');
    const current = () => probeSeq === seq && c === state.codex && ws === getWsClient() && isWsOnline();
    try {
      const data = await ws.codexStatus();
      if (current() && !receiveStatus(data)) setAvailability('unknown');
    } catch (err) {
      if (!current()) return false;
      if ([err?.code, err?.message].includes('codex_disabled')) setAvailability('disabled');
      else if (c.cdpAvailability !== 'ready') setAvailability('error');
    }
    return c.cdpAvailability === 'ready';
  }

  function applyStatusPayload(data) {
    if (!data || typeof data !== 'object') return;
    const c = cx();
    c.hostAttached = 'hostAttached' in data ? Boolean(data.hostAttached) : Boolean(data.connected || data.state === 'ready' || data.state === 'running');
    c.status = c.hostAttached ? 'ready' : (data.state ? String(data.state) : 'stopped');
    if (data.cdpPort !== undefined) c.cdpPort = Number(data.cdpPort || 0);
    if (data.windowTitle !== undefined || data.desktopWindowTitle !== undefined) c.desktopWindowTitle = String(data.desktopWindowTitle ?? data.windowTitle ?? '');
    if (data.activeDesktopThreadId !== undefined) c.activeDesktopThreadId = String(data.activeDesktopThreadId || '');
    if (data.lastError !== undefined) c.statusError = String(data.lastError || '');
    if (data.initResult?.userAgent) c.version = data.initResult.userAgent;
    for (const k of ['capabilities', 'account', 'defaultModel']) if (data[k] !== undefined && (k !== 'defaultModel' || data[k])) c[k] = data[k];
  }
  async function refreshAll() {
    const ws = getWsClient(), c = cx();
    if (!ws || !isWsOnline()) return false;
    const seq = ++threadRefreshSeq, snapBefore = snapshotReqSeq;
    liveInsertions.clear();
    liveListChanges.clear();
    void refreshProjects();
    c.loadingThreads = true;
    if (c.status === 'stopped') c.status = 'starting';
    syncViews('r');
    const tab = getLayoutMode() === 'mobile' ? state.mobileTab : '';
    if (tab === 'approvals') refreshInbox({ authoritative: false }); else if (tab === 'overview') refreshOverview();
    try {
      const ok = await applyFirstThreadPage(seq, await ws.codexListThreads({ limit: 50, cursor: '' }), { awaitPages: false, syncFn: () => { syncViews('rhs'); renderMoreMenu(); } });
      if (!ok) return false;
    } catch (err) {
      if (seq === threadRefreshSeq) { c.loadingThreads = false; c.hostAttached = false; c.status = 'error'; c.statusError = formatCodexErr(err); syncViews('r'); }
    }
    if (tab !== 'approvals') refreshInbox({ authoritative: false });
    refreshModels();
    if (tab !== 'overview') refreshOverview();
    if (sel() && snapshotReqSeq === snapBefore) refreshSnapshot(sel());
    return true;
  }
  function handleDelta(delta) {
    const { kind, data } = delta || {}, c = cx();
    if (!data || typeof data !== 'object') return;
    const tid = data.threadId, onSel = Boolean(tid && tid === sel());
    if (kind === 'codex_status' || kind === 'codex_desktop_ui') {
      const prevDeskId = String(c.activeDesktopThreadId || '');
      if (kind === 'codex_desktop_ui') {
        c.desktopUi = data;
        if (data.activeDesktopThreadId !== undefined || data.selectedThreadId !== undefined || data.threadId !== undefined) c.activeDesktopThreadId = String(data.activeDesktopThreadId ?? data.selectedThreadId ?? data.threadId ?? '');
      }
      if (kind === 'codex_status' && ('hostAttached' in data || 'connected' in data || data.state)) {
        ++probeSeq;
        receiveStatus(data);
      }
      const deskChanged = String(c.activeDesktopThreadId || '') !== prevDeskId;
      if (isCodex()) { renderTopStatus(); renderOverview(); if (kind === 'codex_desktop_ui' || deskChanged) syncList(); }
      renderMoreMenu();
    } else if (kind === 'codex_summaries') {
      const chList = isArr(data.changed) ? data.changed : [], nowMs = Date.now();
      let cacheChanged = false;
      for (const ch of chList) {
        if (!ch?.id || ch.ephemeral || ch.threadSource === 'ambient_suggestions') continue;
        if (!getThread(ch.id)) {
          if (ch.archived) continue;
          if (!canInsertThread(ch)) { requestMissingThreads(); continue; }
          patchThread(ch.id, ch, true);
          if (c.loadingThreads) liveInsertions.add(ch.id);
          cacheChanged = true;
        } else if (ch.title) cacheChanged = true;
        const curT = getThread(ch.id), wasBusy = isThreadBusy(curT, ch.id);
        const isIdle = ch.turnActive === false || ch.isRunning === false || /^(idle|completed|error|canceled|interrupted|notloaded)$/i.test(String(ch.status || ''));
        const isBusyNow = !isIdle && Boolean(ch.turnActive === true || ch.isRunning === true || /^(running|active)$/i.test(String(ch.status || '')));
        const serverDone = ch.justCompleted === true, keptRunning = Boolean(isIdle && !serverDone && shouldKeepRunning(curT, ch.id, nowMs));
        if (keptRunning) {
          const p = { ...ch, status: 'RUNNING', turnActive: true, isRunning: true, unread: false };
          delete p.activeTurnId;
          patchThread(ch.id, p);
        } else if (isBusyNow) {
          patchThread(ch.id, { ...ch, unread: false });
        } else {
          if (isIdle) clearLiveTurn(ch.id, ch.status || 'IDLE');
          patchThread(ch.id, isIdle ? { ...ch, turnActive: false, isRunning: false, activeTurnId: '' } : ch);
        }
        if (isIdle || isBusyNow) rememberTurnState(ch.id);
        if (isBusyNow || keptRunning || ch.readStateCleared === true) markThreadRead(ch.id, { syncServer: false });
        else if (isViewingThread(ch.id) && (serverDone || ch.unread === true)) markThreadRead(ch.id);
        else if (!ch.silentHeartbeat && (serverDone || ch.unread === true || (isIdle && wasBusy && !hasPendingQueue(ch.id))) && !isViewingThread(ch.id) && !hasPendingInbox(ch.id)) addPersistedUnread(ch.id, serverDone || ch.unread === true);
      }
      if (cacheChanged) saveCodexSidebarCache(c.projects, c.threads);
      observeThreads();
      syncList(sel() && chList.some((ch) => ch?.id === sel()) ? 'tc' : '');
    } else if (kind === 'codex_stream') { applyCodexStreamDelta(c, data); if (onSel && !patchStreamCardInPlace(tid, data)) syncViews('t'); }
    else if (kind === 'codex_item') {
      applyCodexItemEvent(c, data);
      if (tid) confirmUncertainSendFromLive(tid, { step: data.step || data.item });
      const itemDone = isCodexItemCompleted(data);
      if (itemDone) observeThreads();
      if (onSel || itemDone) syncViews(`${itemDone ? 's' : ''}${onSel ? 't' : ''}`);
    } else if (kind === 'codex_turn') {
      const prevThread = tid ? getThread(tid) : null, wasRunningBefore = Boolean(prevThread && isThreadBusy(prevThread, tid));
      if (tid && !prevThread) requestMissingThreads();
      applyCodexTurnEvent(c, data);
      if (tid) rememberTurnState(tid);
      const turnSt = String(data.status || data.turn?.status || '').toLowerCase(), completed = isCodexTurnCompleted(data);
      const queueContinuing = Boolean(completed && tid && (data.queueContinuing === true || (hasPendingQueue(tid) && (turnSt === 'completed' || !turnSt))));
      if (tid && String(data.phase || '').toLowerCase() === 'started') { markThreadRead(tid, { syncServer: false }); confirmUncertainSendFromLive(tid, { turnStarted: true }); }
      else if (completed && tid && isViewingThread(tid) && !queueContinuing && !hasPendingInbox(tid)) markThreadRead(tid);
      else if (completed && tid && !data.silentHeartbeat && !isViewingThread(tid) && !queueContinuing && !hasPendingInbox(tid)) addPersistedUnread(tid, !wasRunningBefore || turnSt === 'completed' || !turnSt);
      observeThreads(queueContinuing ? tid : ''); syncList(onSel ? 'tc' : '');
      if (activeQueueModal && activeQueueModal.tid === tid) activeQueueModal.modal.updateItems(c.queuesByThread[tid] || [], { isBusy: isThreadBusy(getThread(tid), tid) });
    } else if (kind === 'codex_plan') { if (tid) c.planByThread[tid] = data; if (onSel) syncViews('c'); }
    else if (kind === 'codex_diff') { if (tid) c.diffByThread[tid] = String(data.diff || ''); }
    else if (kind === 'codex_usage') { if (tid && data.tokenUsage) { c.tokenUsageByThread[tid] = data.tokenUsage; if (onSel) syncViews('c'); } if (data.rateLimits && isCodex()) refreshOverview({ force: true }); }
    else if (kind === 'codex_queue' && tid) {
      c.queuesByThread[tid] = isArr(data.items) ? data.items : [];
      if (activeQueueModal && activeQueueModal.tid === tid) activeQueueModal.modal.updateItems(c.queuesByThread[tid], { isBusy: isThreadBusy(getThread(tid), tid) });
      if (onSel) syncViews('c');
    }
    else if (kind === 'codex_inbox') { mergeCodexInboxDelta(c, data); observeThreads(); syncViews('ihst'); }
    else if (kind === 'codex_projects') {
      const projects = isArr(data.projects) ? data.projects : isArr(data) ? data : null;
      if (!projects) return;
      const prev = new Map(c.projects.map(p => [p.id, p]));
      if (projects.some(p => !p.collapsed && (p.firstThreadId
        ? !getThread(p.firstThreadId)
        : p.expandedMore && !prev.get(p.id)?.expandedMore))) requestMissingThreads();
      syncCodexDesktopProjects(projects);
      syncList();
    }
    else if (kind === 'codex_error' && isCodex() && !data.willRetry && (!tid || onSel)) { state.actionError = String(data.error?.message || data.error || 'Codex 执行出错'); syncComposerControls(); }
  }
  const openNewChat = (pid = '') => { if (!canEdit()) return; state.newChatOpen = true; state.newChatProjectId = pid || cx().selectedProjectId || ''; state.newChatError = ''; state.newChatTurboConfirmed = false; getMobileHistory?.()?.enterModal(); renderNewChat(); };
  const openNewProject = () => {
    if (!canEdit()) return;
    openNewProjectModal({
      wsClient: getWsClient(),
      canWrite: true,
      engine: 'codex',
      onCreated: (p, res) => {
        const c = cx();
        if (c.selectedProjectId) c.selectedProjectId = saveCodexProjectFilter('');
        if (isArr(res?.projects) && res.projects.length) {
          syncCodexDesktopProjects(res.projects);
          syncList();
        }
        setActionNotice(p?.name ? `已创建 Codex 项目「${p.name}」` : 'Codex 项目已创建');
        void refreshThreads({ reloadProjects: true });
      },
    });
  };
  function switchEngine(nextEngine) {
    const target = nextEngine === 'codex' ? 'codex' : 'agy', refs = getRefs();
    state.restoreCodex = false;
    if (target === 'codex' && cx().cdpAvailability !== 'ready') {
      state.moreMenuOpen = true;
      renderMoreMenu();
      return false;
    }
    refs?.projectActions?.close();
    const liveVal = refs?.draftInput && typeof refs.draftInput.value === 'string' ? refs.draftInput.value : null;
    if (isCodex()) {
      const curTid = sel(), c = cx();
      if (curTid) {
        if (liveVal !== null) c.draftText = liveVal;
        saveDraft(curTid, c.draftText);
      }
    } else if (state.selectedId) {
      if (liveVal !== null) state.draftText = liveVal;
      saveConversationDraft(state.selectedId, state.draftText);
    }
    state.moreMenuOpen = state.modelPopoverOpen = state.contextPopoverOpen = state.inboxOpen = state.newChatOpen = false;
    if (state.viewer.open) state.viewer.open = false;
    getConvoActionSheet()?.close?.(); activeQueueModal?.close?.();
    if (refs?.codexQueueBar) { clearNode(refs.codexQueueBar); setHidden(refs.codexQueueBar, true); }
    if (state.activeEngine === target) return renderMoreMenu();
    state.activeEngine = saveStoredEngine(target); state.mobileView = 'list'; state.actionError = '';
    if (target === 'codex') {
      const c = cx();
      if (!c.threads?.length) {
        const cached = loadCodexSidebarCache();
        if (!c.projects?.length && cached.projects.length) c.projects = cached.projects;
        if (cached.threads.length) c.threads = cached.threads;
      }
    }
    syncEngineBadges(refs, target);
    if (refs?.searchInput) refs.searchInput.value = target === 'codex' ? cx().searchQuery : state.searchQuery;
    setActionNotice(target === 'codex' ? '已切换至 Codex 独立工作模式' : '已切换至 AGY Studio 工作模式');
    renderWorkspace(); renderMoreMenu();
    if (target === 'codex' && isWsOnline()) refreshAll();
    else if (target === 'agy' && isWsOnline()) onSwitchToAgy?.();
  }
  function resolveCodexFocusId(rawId = '') {
    const clean = String(rawId || '').trim().replace(/^(?:codex|agy):/i, '');
    const c = cx(), list = (c.threads || []).filter((t) => t && !t.archived);
    if (!clean || clean === '__first__') return list[0]?.id || '';
    if (clean === '__first_running__') return (list.find((t) => isThreadBusy(t, t.id) || t.backgroundRunning) || list[0])?.id || '';
    if (clean === '__first_unread__') {
      const u = getUnreadIdsSet();
      return (list.find((t) => u.has(t.id) && !isThreadBusy(t, t.id)) || list.find((t) => u.has(t.id)) || list[0])?.id || '';
    }
    return clean;
  }
  function openFromNotification(rawId = '') {
    const clean = String(rawId || '').trim().replace(/^(?:codex|agy):/i, ''), c = cx();
    if (c.cdpAvailability !== 'ready') {
      if (['unknown', 'checking'].includes(c.cdpAvailability)) pendingNotification = clean || '__first__';
      else switchEngine('codex');
      return false;
    }
    if (!isCodex()) switchEngine('codex');
    state.moreMenuOpen = state.modelPopoverOpen = state.contextPopoverOpen = state.inboxOpen = state.newChatOpen = false;
    if (state.viewer.open) { state.viewer.open = false; getViewerCtrl()?.render?.(); }
    getConvoActionSheet()?.close?.(); activeQueueModal?.close?.();
    if (getLayoutMode() === 'mobile') state.mobileTab = 'chats';
    const tid = resolveCodexFocusId(clean);
    if (tid) { c.pendingFocusTarget = ''; return selectThread(tid); }
    if (clean === '__first__' || clean === '__first_running__' || clean === '__first_unread__') c.pendingFocusTarget = clean;
    state.mobileView = 'list';
    renderWorkspace(); renderMoreMenu();
    return false;
  }
  function handleResume() {
    if (!isCodex()) return false;
    const tid = sel(), jobs = [];
    if (isViewingThread(tid)) {
      if (markThreadRead(tid) && state.identity) syncViews('hs');
      if (isWsOnline()) jobs.push(refreshSnapshot(tid));
    }
    if (isWsOnline()) {
      jobs.push(refreshInbox());
      jobs.push(refreshThreads({ reloadProjects: true }));
      if (getLayoutMode() === 'desktop' || (state.mobileView === 'list' && state.mobileTab === 'overview')) jobs.push(refreshOverview());
    }
    return jobs.length ? Promise.allSettled(jobs).then(() => true) : false;
  }
  function onReconnected() {
    void checkAvailability();
    if (!isCodex() || !isWsOnline()) return false;
    const tid = sel();
    return Promise.allSettled([refreshInbox(), refreshThreads({ reloadProjects: true }), tid ? refreshSnapshot(tid) : Promise.resolve()]).then(() => true);
  }
  const { getViewerDocs, renderTimeline, patchStreamCardInPlace } = createCodexThreadView({
    cx, sel, S, makeDoc, isArr, getWsClient, setActionNotice, state, syncComposerControls, getThread,
    isThreadBusy, adaptStep, isHiddenSystemStep, isHostAttached, getRefs, getViewerCtrl, selectThread,
    loadOlderTurns, renderMoreMenu, canEdit, applyDraftText, respondInbox, respondInboxApproval, isCodex,
  });

  return {
    isCodex, isOnline, isWsOnline, isHostAttached, isThreadUnread, handleResume, switchEngine, openFromNotification, reconnectCodex, restartCodex: reconnectCodex,
    hasPendingGuard: () => { const c = cx(), tid = sel(); return Boolean(tid && (c.pendingGuardByThread?.[tid] || c.uncertainSendByThread?.[tid])); },
    hasOpenQueueModal: () => Boolean(activeQueueModal),
    closeQueueModal: () => { if (!activeQueueModal) return false; activeQueueModal.close(); activeQueueModal = null; return true; },
    checkAvailability,
    onConnected: () => {
      if (!isCodex()) return checkAvailability();
      void checkAvailability();
      return refreshAll();
    }, onReconnected, refreshAll, refreshSnapshot, refreshOverview, refreshInbox, handleDelta,
    selectThread, openNewChat, openNewProject, renderTopStatus, renderOverview, renderFilterChips, renderSidebarList, renderDecisionInbox, renderTimeline,
    renderNewChat, syncComposerControls, attachFiles, selectModelOption, sendDraft, interruptTurn, compactThread, annotateThread, forkThread, deleteThread, toggleUnread, moveProject, copyTranscript, copyCwd, getViewerDocs,
    getDefaultPermissionMode, setDefaultPermissionMode, getBusySendMode, setBusySendMode, getShowThinking, setShowThinking, getThreadPermissionMode, setThreadPermissionMode,
    setSearchQuery: (q) => { cx().searchQuery = q; renderSidebarList(); },
    handleDraftInput: (val) => applyDraftText(sel(), val, false, true),
    insertQuickReply: (txt) => { const tid = sel(); if (tid && txt) applyDraftText(tid, txt, true); },
    resetOnUnpair: () => { ++probeSeq; pendingNotification = ''; activeQueueModal?.close?.(); codexAlerts.reset(); localCompletedUnread.clear(); persistUnread(); saveCodexSidebarCache([], []); state.codex = createInitialCodexState(); },
  };
}
