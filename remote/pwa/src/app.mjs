/**
 * AGY Studio Remote Control PWA Entry (Zero-XSS, strict CSP, mobile companion).
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import { createAppAppearanceController } from './app-appearance.mjs';
import {
  applyLayoutAttrsToDom,
  bindGlobalUiListeners,
  buildWorkspaceShellHandlers,
  flushActiveDraft,
} from './app-layout.mjs';
import { createInitialAppState, resetAppStateForUnpair } from './app-state.mjs';
import { renderFilterChips as renderAgyFilters, renderTopStatus as renderAgyStatus } from './app-status.mjs';
import { buildAgyAttachItems, buildAgyFooterStatusPills, openCodexQueueModal } from './codex-composer.mjs';
import { createCodexController } from './codex-controller.mjs';
import { extractLatestStepPlan, renderMediaPreviewStrip } from './composer-bar.mjs';
import { syncUnifiedComposer } from './composer-sync.mjs';
import { canActOnConversation, createConvoActionHandlers, createConvoActionSheetController } from './convo-actions.mjs';
import { clearDeviceIdentity, loadDeviceIdentity } from './crypto-store.mjs';
import { downloadRemoteFile } from './file-transfer.mjs';
import { agyInboxFilter } from './inbox-filters.mjs';
import { historyForInbox } from './inbox-history.mjs';
import {
  computeRemoteInboxBadgeCount,
  dismissRemoteInboxItem,
  renderDecisionInboxView,
  restoreRemoteInboxDismissals,
} from './inbox-view.mjs';
import {
  STORAGE_KEYS,
  applyLiquidGlassPref,
  applyNativeThemeSync,
  applyThemePref,
  bindLiquidGlassMediaListener,
  bindNativeAndroidBridge,
  bindViewportHeightSync,
  collectEngineDraftIds,
  createAlertManager,
  createMobileHistoryController,
  createNewChatController,
  formatWriteError,
  navigateToReauth,
  parseFocusTarget,
  resolveAgyBusySendMode,
  saveAgyBusySendForCid,
  saveConversationDraft,
  saveTurboConfirmedCid,
  writeStoredJsonSet,
} from './mobile-enhancements.mjs';
import { renderOverviewPanel } from './overview-panel.mjs';
import { createPairViewController } from './pair-view.mjs';
import { openNewProjectModal } from './project-modal.mjs';
import { pinnedProjectsFirst, toggleProjectPin } from './project-pins.mjs';
import {
  buildMarkdownPreviewOpts,
  syncInboxBadgesDom,
} from './session-engine.mjs';
import {
  applyLocalProjectSidebarToggle,
  createProjectSidebarSyncer,
  renderSidebarListView,
  resolveConversationProjectInfo,
} from './sidebar-view.mjs';
import { renderOpusGateBanner, renderResumeBanner } from './studio-panel.mjs';
import { createTapSessionController } from './tap-session.mjs';
import { renderDetailTimeline as renderTimelineView, syncDetailProject } from './timeline-view.mjs';
import {
  UUID_RE,
  collectPendingApprovals,
  copyTextWithFeedback,
  isConversationTurnActive,
  isRunningStatus,
  requiresTurboAck,
} from './ui-helpers.mjs';
import { createViewerController } from './viewer-drawer.mjs';
import {
  applyAppearanceTuning,
  applyBrightnessPrefs,
  applyLiquidGlassLevel,
  applyWallpaperPrefs,
  normalizeMaxAttachments,
  writeBrightnessPrefs,
  writeMaxAttachments,
} from './wallpaper.mjs';
import {
  createWorkspaceShellDom,
  renderSidebarProjectsBar as renderSidebarProjectsBarView,
} from './workspace-shell.mjs';
import { createIdempotencyKey } from './ws-client.mjs';

const state = createInitialAppState();
const isCodex = () => state.activeEngine === 'codex';
const canSteer = () => ['steer', 'admin'].includes(state.identity?.role || 'observe');
const rootEl = document.getElementById('app');
const allows = (cid, capability) => canActOnConversation(state, cid, capability);
function selectLocalConversation(cid, opts) {
  if (!UUID_RE.test(cid) || !allows(cid, 'canJump') || !allows(cid, 'canWatch')) return false;
  return tapSession.selectConversation(cid, opts);
}

let inboxReqSeq = 0, modelReqSeq = 0, actionNoticeTimer = null, swReloading = false;
let activeProjectModal = null, workspaceRefs = null, globalListenersBound = false;
let activeAgyQueueModal = null;

const alertManager = createAlertManager({
  resolveProjectName: (c) => resolveConversationProjectInfo(state, c)?.name || '',
  getSnapshot: (cid) => state.snapshots.get(cid) || null,
  getActiveViewedCid: () =>
    !isCodex() && state.mobileView === 'detail' ? state.selectedId || '' : '',
  onOpenNotification: ({ id, engine }) => focusNotificationTarget(id, engine),
});

function setActionNotice(msg, { persist = false } = {}) {
  state.actionNotice = String(msg || '');
  if (actionNoticeTimer) { clearTimeout(actionNoticeTimer); actionNoticeTimer = null; }
  if (state.actionNotice && !persist) {
    actionNoticeTimer = setTimeout(() => {
      actionNoticeTimer = null;
      if (state.actionNotice && state.identity && workspaceRefs) {
        state.actionNotice = '';
        syncComposerControls();
      }
    }, 3400);
  }
}

function applyLayoutAttrs() {
  applyLayoutAttrsToDom({ rootEl, state, workspaceRefs, renderMoreMenu });
}

function ensureGlobalUiListeners() {
  if (globalListenersBound || typeof window === 'undefined') return;
  globalListenersBound = true;
  bindGlobalUiListeners({
    state, getWorkspaceRefs: () => workspaceRefs,
    renderMoreMenu,
    renderNewChatOverlay, viewerCtrl, syncComposerControls,
  });
}

function updateGlobalPreset(nextPreset) {
  if (nextPreset !== undefined && nextPreset !== state.globalPreset) state.globalPreset = nextPreset;
}

const pairView = createPairViewController({
  state, rootEl, render,
  onPaired: () => tapSession.startWorkspaceSession(),
});

async function handleUnpairDevice() {
  state.moreMenuOpen = false;
  activeAgyQueueModal?.close?.();
  activeAgyQueueModal = null;
  tapSession.dispose();
  await clearDeviceIdentity().catch(() => {});
  resetAppStateForUnpair(state, {
    alertManager, resetCancelConfirm, setActionNotice,
    onResetCodex: () => codexCtrl.resetOnUnpair(),
  });
  workspaceRefs = null;
  pairView.loadHealthForPairing();
}

const appearanceCtrl = createAppAppearanceController({
  state, alertManager, getWorkspaceRefs: () => workspaceRefs, getTapSession: () => tapSession,
  getCodexCtrl: () => codexCtrl, applyLayoutAttrs, renderFilterChips,
  renderSidebarList, renderStudioPanels, syncComposerControls: () => syncComposerControls(),
  setActionNotice, handleUnpairDevice,
  captureExtraSnapshot: () => ({
    brightnessMode: state.brightnessMode, brightnessDelta: state.brightnessDelta,
    brightnessFixed: state.brightnessFixed, brightnessDarkOnly: state.brightnessDarkOnly,
    maxAttachments: normalizeMaxAttachments(state.maxAttachments),
  }),
  onApplyCustomThemeExtras: (pack) => {
    if (pack.maxAttachments !== undefined) {
      state.maxAttachments = normalizeMaxAttachments(pack.maxAttachments);
      writeMaxAttachments(state.maxAttachments);
      syncComposerControls();
    }
    if (pack.brightnessMode !== undefined) {
      Object.assign(state, {
        brightnessMode: pack.brightnessMode, brightnessDelta: pack.brightnessDelta,
        brightnessFixed: pack.brightnessFixed, brightnessDarkOnly: pack.brightnessDarkOnly,
      });
      writeBrightnessPrefs(state);
    }
  },
  onAfterApplyThemeSpec: () => Object.assign(state, applyBrightnessPrefs(state, state.themePref)),
});
const syncActiveCustomTheme = () => appearanceCtrl.syncActiveCustomTheme();
const renderMoreMenu = () => appearanceCtrl.renderMoreMenu();

function toggleMoreMenu(ev) {
  ev?.stopPropagation?.();
  state.moreMenuOpen = !state.moreMenuOpen;
  if (state.moreMenuOpen && (state.modelPopoverOpen || state.contextPopoverOpen)) {
    state.modelPopoverOpen = state.contextPopoverOpen = false;
    syncComposerControls();
  }
  renderMoreMenu();
}

function ensureWorkspaceShell() {
  if (workspaceRefs && rootEl.contains(workspaceRefs.topbar)) return workspaceRefs;
  workspaceRefs = createWorkspaceShellDom({
    rootEl, state,
    handlers: buildWorkspaceShellHandlers({
      state, getWorkspaceRefs: () => workspaceRefs, getTapSession: () => tapSession,
      getCodexCtrl: () => codexCtrl, applyLayoutAttrs, renderSidebarList,
      renderStudioPanels, refreshDecisionInbox, renderNewChatOverlay,
      syncComposerControls, setActionNotice, toggleMoreMenu, mobileHistory,
      viewerCtrl, convoActionSheet, handleSendDraft, attachImageFiles, handleCancelConvo,
      onMobileTabChanged: (tab) => {
        if (isCodex()) {
          if (tab === 'approvals') codexCtrl.refreshInbox();
          else if (tab === 'overview') codexCtrl.refreshOverview();
          return;
        }
        if (tab === 'approvals') refreshDecisionInbox({ force: false });
        else if (tab === 'overview') {
          renderStudioPanels();
          tapSession.refreshStudioOverview(state.selectedId, { force: true });
        }
      },
    }),
  });
  applyLayoutAttrs();
  return workspaceRefs;
}

const handleDownloadFile = (cid, filePath, provider = '') =>
  downloadRemoteFile({
    wsClient: tapSession.getWsClient(),
    cascadeId: cid || (provider === 'codex' ? state.codex?.selectedThreadId : state.selectedId) || '',
    filePath, provider, setActionNotice,
    setActionError: (msg) => { state.actionError = msg; syncComposerControls(); },
  });

const openProjectCreator = () => {
  activeProjectModal = openNewProjectModal({
    wsClient: tapSession.getWsClient(),
    canWrite: canSteer(),
    onEnterModal: () => mobileHistory.enterModal(),
    onLeaveModal: () => { activeProjectModal = null; mobileHistory.leaveModal({ alreadyClosed: true }); },
    onCreated: (proj) => { setActionNotice(proj?.name ? `已创建项目「${proj.name}」` : '项目已创建'); tapSession.refreshAllData(); },
  });
  return activeProjectModal;
};

const viewerCtrl = createViewerController({
  state, getHostEl: () => workspaceRefs?.viewerDrawer || null, getWsClient: () => tapSession.getWsClient(),
  canSteer, getActiveEngine: () => state.activeEngine, getCodexProjects: () => state.codex.projects,
  getCodexDocs: (tid) => codexCtrl.getViewerDocs(tid), isCodexOnline: () => codexCtrl.isOnline(),
  onEnterModal: () => mobileHistory.enterModal(),
  onLeaveModal: () => mobileHistory.leaveModal({ alreadyClosed: true }),
  onDownloadFile: handleDownloadFile,
  onInsertQuickReply: (text) => {
    if (isCodex()) return codexCtrl.insertQuickReply(text);
    if (!state.selectedId || !text || !allows(state.selectedId, 'canSend')) return;
    state.draftText = text;
    saveConversationDraft(state.selectedId, text);
    state.draftIdempotencyKey = createIdempotencyKey();
    syncComposerControls();
    workspaceRefs?.draftInput?.focus();
  },
});

const convoActions = createConvoActionHandlers({
  state, getWsClient: () => tapSession.getWsClient(), canSteer,
  getActiveEngine: () => state.activeEngine, getCodexCtrl: () => codexCtrl,
  createIdempotencyKey, setActionNotice, syncComposerControls: () => syncComposerControls(),
  renderDetailTimeline: () => renderDetailTimeline(),
  fetchAndRenderSnapshot: (cid) => allows(cid, 'canWatch') && tapSession.fetchAndRenderSnapshot(cid),
  refreshAllData: () => tapSession.refreshAllData(),
  renderSidebar: () => { renderFilterChips(); renderSidebarList(); },
  onArchivedSelected: () => {
    state.selectedId = null;
    state.mobileView = 'list';
    applyLayoutAttrs();
  },
});
const {
  resetCancelConfirm, attachImageFiles, handleSelectModelOption, handleSendDraft, handleProceedArtifact,
  handleUpdateQueuedMessage, handleDeleteQueuedMessage, handleReorderQueuedMessages,
  handleSendQueuedMessageNow, handleMergeSendQueuedMessages, handleApproveStep, handleCancelConvo,
  handleResumeConvo, handleCompactConvo, handleAnnotateConvo, handleCopyConvoId, handleCopyConvoTranscript,
} = convoActions;

const convoActionSheet = createConvoActionSheetController({
  state, getRefs: () => workspaceRefs, canSteer, getActiveEngine: () => state.activeEngine,
  getCodexThreads: () => state.codex.threads, getCodexProjects: () => state.codex.projects,
  isCodexOnline: () => codexCtrl.isOnline(), handleAnnotateConvo, handleCopyConvoId, handleCopyConvoTranscript,
  handleForkConvo: (cid) => codexCtrl.forkThread(cid), handleDeleteConvo: (cid) => codexCtrl.deleteThread(cid),
  handleCopyCwd: (c) => codexCtrl.copyCwd(c), isConvoUnread: (c) => codexCtrl.isThreadUnread(c),
  handleToggleUnread: (cid, nextUnread) => codexCtrl.toggleUnread(cid, nextUnread),
  handleMoveProject: (cid, pid) => codexCtrl.moveProject(cid, pid),
  onEnterModal: () => mobileHistory.enterModal(),
  onLeaveModal: () => mobileHistory.leaveModal({ alreadyClosed: true }),
});

const newChatCtrl = createNewChatController({
  state, getRefs: () => workspaceRefs, getWsClient: () => tapSession.getWsClient(),
  canSteer, isTurboPreset: requiresTurboAck, createIdempotencyKey, uuidRe: UUID_RE, setActionNotice,
  selectConversation: selectLocalConversation,
  refreshAllData: () => tapSession.refreshAllData(),
  onCreatedWithTurbo: (cid) => { if (!cid) return; state.turboConfirmedCids.add(cid); saveTurboConfirmedCid(state.identity, cid, true); },
  onRequestClose: (opts) => mobileHistory.leaveModal(opts),
});
const renderNewChatOverlay = () => (isCodex() ? codexCtrl.renderNewChat() : newChatCtrl.render());
const hasOpenActionModal = () => Boolean(activeProjectModal || state.viewer.open || state.newChatOpen || workspaceRefs?.projectActions || convoActionSheet.isOpen() || activeAgyQueueModal || codexCtrl.hasOpenQueueModal?.());

const mobileHistory = createMobileHistoryController({
  state, hasOpenModal: hasOpenActionModal,
  onNavigateToList: () => {
    flushActiveDraft(state, workspaceRefs);
    state.mobileView = 'list';
    state.moreMenuOpen = state.modelPopoverOpen = state.contextPopoverOpen = false;
    renderMoreMenu(); applyLayoutAttrs(); renderSidebarList(); syncComposerControls();
  },
  onNavigateToDetail: (cid) => {
    if (isCodex()) return codexCtrl.selectThread(cid, { skipHistoryPush: true });
    selectLocalConversation(cid, { skipHistoryPush: true });
  },
  onCloseOverlays: () => {
    state.moreMenuOpen = state.modelPopoverOpen = state.contextPopoverOpen = false;
    renderMoreMenu();
    syncComposerControls();
  },
  onCloseModal: () => {
    if (activeProjectModal) {
      if (activeProjectModal.isBusy?.()) return;
      const modal = activeProjectModal;
      activeProjectModal = null;
      modal.close({ fromHistory: true });
      return;
    }
    if (workspaceRefs?.projectActions) return workspaceRefs.projectActions.close({ fromHistory: true });
    if (activeAgyQueueModal) { activeAgyQueueModal.close(); activeAgyQueueModal = null; return; }
    if (codexCtrl.closeQueueModal?.()) return;
    if (convoActionSheet.isOpen()) return convoActionSheet.close({ fromHistory: true });
    if (state.viewer.open) { state.viewer.open = false; viewerCtrl.render(); return; }
    if (!state.newChatOpen || state.newChatBusy) return;
    state.newChatOpen = false; state.newChatError = ''; renderNewChatOverlay();
  },
});

function refreshModels(cascadeId = state.selectedId) {
  const ws = tapSession.getWsClient();
  if (!ws || !allows(cascadeId, 'canWatch')) return;
  const seq = ++modelReqSeq, reqCid = cascadeId || '';
  ws.fetchModels(reqCid).then((res) => {
    if (!res?.ok || !tapSession.getWsClient() || seq !== modelReqSeq || (reqCid && state.selectedId !== reqCid)) return;
    state.modelCatalog = res;
    if (Array.isArray(res.slashCommands) && res.slashCommands.length > 0) state.slashCommands = res.slashCommands;
    if (state.identity) syncComposerControls();
  }).catch(() => {});
}

function getEffectiveResumeState(cid) {
  if (!cid) return null;
  const snap = state.snapshots.get(cid);
  const rs = (state.resumeState?.cascadeId === cid ? state.resumeState : null) || snap?.resumeState || null;
  if (!rs || rs.interrupted !== true || rs.active === true) return null;
  const convo = state.conversations.find((c) => c.id === cid);
  if (/RUNNING|BUSY|CANCEL|WAIT/i.test(String(snap?.status ?? convo?.status ?? ''))) return null;
  if ((snap?.waitingSteps?.length || 0) > 0 || (convo?.waitingSteps?.length || 0) > 0) return null;
  return rs;
}

const selectAgyProject = (nextPid) => {
  state.selectedProjectId = nextPid || '';
  renderStudioPanels();
  renderSidebarList();
};

function renderSidebarProjectsBar() {
  renderSidebarProjectsBarView(ensureWorkspaceShell(), state, { onSelectProject: (nextPid) => selectAgyProject(nextPid) });
}

function visibleQuota() {
  const quota = state.studioOverview?.quota;
  return !quota || state.codex.cdpAvailability === 'ready' ? quota || null : { ...quota, codex: null, codexPlanType: '' };
}

function renderStudioPanels() {
  if (isCodex()) return codexCtrl.renderOverview();
  const refs = ensureWorkspaceShell();
  const selectedConvo = state.selectedId ? state.conversations.find((c) => c.id === state.selectedId) || null : null;
  renderOverviewPanel(refs.overviewPane, {
    overview: state.studioOverview && {
      ...state.studioOverview,
      quota: visibleQuota(),
      projects: pinnedProjectsFirst(state.studioOverview.projects, state.pinnedProjectIds),
    },
    selectedConvo,
    snapshot: state.selectedId ? state.snapshots.get(state.selectedId) || null : null,
    wsStatus: state.wsStatus, hostAttached: state.hostAttached, globalPreset: state.globalPreset,
    deviceName: state.identity?.deviceName || '', role: state.identity?.role || 'observe',
    selectedProjectId: state.selectedProjectId, usageRange: state.usageRange,
    onChangeUsageRange: (nextRange) => { state.usageRange = nextRange; renderStudioPanels(); tapSession.refreshStudioOverview(state.selectedId); },
    onRefresh: () => tapSession.refreshStudioOverview(state.selectedId, { force: true, manual: true }),
    refreshing: Boolean(state.overviewRefreshing),
    onSelectProject: (nextPid) => selectAgyProject(nextPid),
    onOpenProjectGit: ({ projectId }) => viewerCtrl.openGit({ projectId, cascadeId: '' }),
    onCopyId: (cid, btn) => copyTextWithFeedback(btn, cid, { idleText: '复制 ID', doneText: '已复制' }),
  });
  renderSidebarProjectsBar();
}

function syncComposerControls() {
  if (isCodex()) {
    if (activeAgyQueueModal) { activeAgyQueueModal.close(); activeAgyQueueModal = null; }
    return codexCtrl.syncComposerControls();
  }
  const refs = ensureWorkspaceShell();
  const writable = canSteer() && allows(state.selectedId, 'canSend'), online = Boolean(state.hostAttached && state.wsStatus === 'connected');
  const cid = state.selectedId || '', hasSelection = Boolean(cid);
  const needTurboConfirm = requiresTurboAck(state.globalPreset);
  const activeConvo = hasSelection ? state.conversations.find((c) => c.id === cid) || null : null;
  const activeSnap = hasSelection ? state.snapshots.get(cid) || null : null;
  const authStatus = activeSnap?.status ?? activeConvo?.status;
  let streamEntry = hasSelection ? state.streams.get(cid) || null : null;
  if (streamEntry && typeof streamEntry === 'object' && authStatus && !isRunningStatus(authStatus) && streamEntry.updatedAt && Date.now() - streamEntry.updatedAt > 15_000) {
    state.streams.delete(cid);
    streamEntry = null;
  }
  const isStreaming = Boolean(hasSelection && isConversationTurnActive(activeConvo, activeSnap, streamEntry));
  const agyBusyInfo = resolveAgyBusySendMode(state, cid);
  const agyBusyMode = agyBusyInfo.mode;
  const setAgySessionBusyMode = (nextMode) => {
    if (!state.selectedId) return;
    const norm = nextMode === 'steer' ? 'steer' : 'queue';
    state.agyBusySendByCid = saveAgyBusySendForCid(state.agyBusySendByCid, state.selectedId, norm);
    setActionNotice(`本会话忙时发送已切为：${norm === 'steer' ? '立即发送' : '排队'}`);
    syncComposerControls();
  };
  const agyQueuedItems = hasSelection ? state.queuedMessagesByCid?.get?.(cid) || activeSnap?.queuedMessages || [] : [];
  if (activeAgyQueueModal?.cid && activeAgyQueueModal.cid !== cid) { activeAgyQueueModal.close(); activeAgyQueueModal = null; }
  const runAgyQueueOp = (fn) => Promise.resolve(fn()).catch((err) => { state.actionError = formatWriteError(err); syncComposerControls(); });
  const openAgyQueueSheet = (initialSelectAll = false) => {
    if (!cid || !writable) return;
    activeAgyQueueModal?.close?.();
    const modal = openCodexQueueModal({
      threadTitle: activeConvo?.title || activeConvo?.summary || cid.slice(0, 12),
      items: state.queuedMessagesByCid?.get?.(cid) || agyQueuedItems,
      isBusy: isStreaming, canWrite: Boolean(writable && online), allowStartWhileBusy: true,
      startLabel: '立即发送', dialogLabel: 'AGY 待发队列管理', emptyText: '当前会话没有待发队列消息。', initialSelectAll,
      attachments: { wsClient: tapSession.getWsClient(), cascadeId: cid, max: normalizeMaxAttachments(state.maxAttachments), viewer: viewerCtrl },
      onUpdateItem: (it, txt, edit) => handleUpdateQueuedMessage(cid, it, txt, edit),
      onDeleteItem: (it) => handleDeleteQueuedMessage(cid, it),
      onReorderItems: (ids, list) => handleReorderQueuedMessages(cid, ids, list),
      onStartItem: (it, text) => handleSendQueuedMessageNow(cid, it, text),
      onMergeSendItems: (picked, txt, ov) => handleMergeSendQueuedMessages(cid, picked, txt, ov),
      onClose: () => { if (activeAgyQueueModal?.modal === modal) activeAgyQueueModal = null; },
    });
    if (modal) activeAgyQueueModal = { cid, modal, close: () => modal.close() };
  };
  const activeCascade = hasSelection && state.studioOverview?.activeCascade?.cascadeId === cid ? state.studioOverview.activeCascade : null;
  renderResumeBanner(refs.resumeBanner, {
    resumeState: isStreaming ? null : getEffectiveResumeState(state.selectedId),
    canWrite: writable, online, needTurboConfirm, turboConfirmed: state.turboWriteConfirmed,
    busy: state.resumeBusy, onResume: handleResumeConvo,
  });
  renderOpusGateBanner(refs.opusBanner);
  renderMediaPreviewStrip(refs.mediaStrip, state.draftMedia, {
    disabled: state.sendBusy,
    onPreview: (item) => {
      if (!item || item.uploading) return;
      if (item.kind === 'file') { if (item.hostPath) viewerCtrl.openFilePreview({ cascadeId: cid, filePath: item.hostPath, title: item.name || '文件' }); return; }
      if (item.previewUrl) viewerCtrl.openFilePreview({ cascadeId: cid, filePath: item.previewUrl, url: item.previewUrl, title: item.name || '图片', bytes: Number(item.sizeBytes || 0) });
    },
    onRemove: (imgId) => {
      const was = Boolean(state.draftText.trim() || state.draftMedia.length);
      state.draftMedia = state.draftMedia.filter((m) => m.id !== imgId);
      state.draftIdempotencyKey = createIdempotencyKey();
      syncComposerControls();
      if (was !== Boolean(state.draftText.trim() || state.draftMedia.length)) renderSidebarList();
    },
  });

  syncUnifiedComposer({
    refs, state, writable, online, hasSelection, selectedId: cid, isBusy: isStreaming,
    sendBusy: state.sendBusy, cancelBusy: state.cancelBusy,
    cancelArmed: Boolean(state.cancelConfirmArmedCid && state.cancelConfirmArmedCid === cid),
    newChatBusy: state.newChatBusy,
    busySendLabel: agyBusyMode === 'steer' ? '立即' : '排队',
    needTurboConfirm, turboConfirmed: state.turboWriteConfirmed, turboBusy: state.sendBusy || state.resumeBusy,
    roleBannerText: writable
      ? '受控远程操控模式：支持远程发送消息、停止当前任务与仅本次 (Allow Once) / 拒绝审批。'
      : '只读观察模式 · 如需发送或审批，请在电脑端「设置 → 远程控制」升为协作 (steer)',
    roleBannerTone: writable ? 'ok' : 'info',
    roleBannerPillText: writable ? String(state.identity?.role || 'steer').toUpperCase() : 'READ-ONLY',
    renderNewChat: renderNewChatOverlay,
    rawStepPlan: hasSelection ? extractLatestStepPlan(activeSnap?.steps, activeSnap?.latestStepPlan) : null,
    stepPlanToggleMap: state.stepPlanToggleByCid,
    stepPlanDismissedMap: state.stepPlanDismissedByCid,
    ensureStepPlanMaps: () => ({
      toggle: (state.stepPlanToggleByCid ||= new Map()),
      dismissed: (state.stepPlanDismissedByCid ||= new Map()),
    }),
    skipBanners: true,
    skipMediaStrip: true,
    draftText: state.draftText, draftMedia: state.draftMedia, maxAttachments: state.maxAttachments, viewerCtrl,
    slashCommands: state.slashCommands,
    onPickSlash: (nextCmd) => {
      state.draftText = nextCmd;
      if (state.selectedId) saveConversationDraft(state.selectedId, nextCmd);
      state.draftIdempotencyKey = createIdempotencyKey();
      refs.draftInput.value = nextCmd;
      syncComposerControls();
      refs.draftInput.focus();
    },
    queueBarProps: {
      items: agyQueuedItems, canWrite: Boolean(writable && online), isBusy: isStreaming,
      allowStartWhileBusy: true, startLabel: '立即发送',
      onOpenQueueSheet: () => openAgyQueueSheet(false),
      onOpenMergeSheet: () => openAgyQueueSheet(true),
      onStartQueued: (it) => runAgyQueueOp(() => handleSendQueuedMessageNow(state.selectedId, it)),
      onDeleteQueued: (it) => runAgyQueueOp(() => handleDeleteQueuedMessage(state.selectedId, it)),
    },
    footerProps: {
      catalog: state.modelCatalog,
      studioPrefs: state.studioOverview?.studioPrefs || state.modelCatalog?.studioPrefs || null,
      showHiddenModels: state.showHiddenModels, modelBusy: state.modelSelectBusy,
      metrics: activeCascade?.metrics || null, quota: visibleQuota(),
      compactBusy: state.compactBusy, compactSupported: state.capabilities?.compact !== false,
      maxMediaCount: normalizeMaxAttachments(state.maxAttachments),
      extraPills: hasSelection ? buildAgyFooterStatusPills({ mode: agyBusyMode, isSessionOverride: agyBusyInfo.isSessionOverride, canWrite: Boolean(writable && online), onToggleBusySendMode: setAgySessionBusyMode }) : [],
      extraAttachItems: hasSelection ? buildAgyAttachItems({ mode: agyBusyMode, canWrite: Boolean(writable && online), onToggleBusySendMode: setAgySessionBusyMode }) : [],
      onSelectModelOption: handleSelectModelOption, onCompact: handleCompactConvo,
    },
    onToggleModelPopover: () => {
      state.modelPopoverOpen = !state.modelPopoverOpen;
      if (state.modelPopoverOpen) state.contextPopoverOpen = false;
      else state.showHiddenModels = false;
      if (state.modelPopoverOpen && (!state.modelCatalog || !state.modelCatalog.families?.length)) refreshModels(state.selectedId);
      syncComposerControls();
    },
    onToggleShowHiddenModels: () => { state.showHiddenModels = !state.showHiddenModels; syncComposerControls(); },
    onScrollBottom: (act) => {
      if (act === 'back') { state.mobileView = 'list'; applyLayoutAttrs(); }
      else refs.timeline.scrollTop = refs.timeline.scrollHeight;
    },
    syncSelf: syncComposerControls,
  });
}

const statusActions = () => ({
  onRelogin: () => navigateToReauth(),
  isCodex, codexCtrl, ensureWorkspaceShell, applyLayoutAttrs, state, alertManager, handleUnpairDevice,
  tapSession, syncComposerControls, renderSidebarList, syncActiveCustomTheme, renderStudioPanels,
});
const renderTopStatus = () => renderAgyStatus(statusActions());
const renderFilterChips = () => renderAgyFilters(statusActions());

function refreshInboxViews() {
  renderDecisionInbox();
  renderFilterChips();
  if (state.mobileTab === 'approvals') renderSidebarList();
}
function handleDismissInboxItem(item) {
  if (!dismissRemoteInboxItem(item)) return;
  setActionNotice('已从收件箱移除（仅隐藏展示，不影响本机文件）');
  refreshInboxViews();
}
function handleRestoreInboxDismissals(item = null) {
  const id = typeof item === 'string' ? item : item?.id || '';
  restoreRemoteInboxDismissals(id);
  setActionNotice(id ? '已恢复该收件箱条目' : '已恢复全部已隐藏条目');
  refreshInboxViews();
}

function buildAgyInboxOpts(containerEl) {
  return {
    containerEl, inboxData: state.inboxData,
    history: historyForInbox(state, tapSession.getWsClient(), 'agy', renderSidebarList),
    fallbackPending: collectPendingApprovals(state),
    loading: state.inboxLoading, error: state.inboxError, activeFilter: state.inboxFilter,
    onSelectFilter: (f) => { state.inboxFilter = agyInboxFilter.save(f); renderSidebarList(); },
    onRefresh: () => refreshDecisionInbox(),
    onJumpToConversation: (cid, parentCid) => {
      if (!allows(cid, 'canJump')) return;
      const target = cid && UUID_RE.test(cid) ? cid : parentCid && UUID_RE.test(parentCid) ? parentCid : '';
      if (!target) return;
      selectLocalConversation(target);
    },
    onOpenReceipt: (cid) => { if (!cid || !UUID_RE.test(cid) || !allows(cid, 'canReceipt')) return; viewerCtrl.openReceipt(cid); },
    onDismissItem: handleDismissInboxItem,
    onRestoreDismissed: handleRestoreInboxDismissals,
  };
}

function renderDecisionInbox() {
  if (!state.identity) return;
  if (isCodex()) return codexCtrl.renderDecisionInbox();
  const refs = ensureWorkspaceShell();
  syncInboxBadgesDom(refs, computeRemoteInboxBadgeCount(state.inboxData, collectPendingApprovals(state).length));
}

function refreshDecisionInbox() {
  if (isCodex()) return codexCtrl.refreshInbox();
  const ws = tapSession.getWsClient();
  if (!ws || !state.identity) return;
  const seq = ++inboxReqSeq;
  state.inboxLoading = true; state.inboxError = ''; renderDecisionInbox();
  const finish = () => {
    if (!state.identity) return;
    renderDecisionInbox();
    if (state.mobileTab === 'approvals') renderSidebarList();
  };
  ws.fetchDecisionInbox({ projectId: state.selectedProjectId || '' }).then((res) => {
    if (!tapSession.getWsClient() || seq !== inboxReqSeq) return;
    state.inboxLoading = false;
    if (res?.ok) { state.inboxData = res; state.inboxError = ''; }
    else state.inboxError = String(res?.error || '获取决策收件箱失败');
    finish();
  }).catch((err) => {
    if (!tapSession.getWsClient() || seq !== inboxReqSeq) return;
    state.inboxLoading = false;
    state.inboxError = String(err?.message || '获取决策收件箱失败');
    finish();
  });
}

function toggleAgyProjectGroup(projKey, field) {
  if (!projKey) return;
  const isCollapse = field === 'collapsed';
  if (isCollapse) state.expandedProjectGroups.delete(projKey);
  const res = applyLocalProjectSidebarToggle({
    projects: state.tapProjects, groupKey: projKey,
    targetSet: isCollapse ? state.collapsedProjects : state.expandedProjectGroups,
    trackerMap: isCollapse ? state.lastDesktopCollapsed : state.lastDesktopExpanded,
    pendingMap: isCollapse ? state.pendingDesktopCollapsed : state.pendingDesktopExpanded,
    ...(isCollapse ? { onPersistSet: (s) => writeStoredJsonSet(STORAGE_KEYS.collapsedProjects, s) } : {}),
  });
  if (!res) return;
  if (tapSession.getWsClient() && state.wsStatus === 'connected' && canSteer()) {
    const key = res.meta?.key || res.meta?.id || projKey;
    agyProjectSyncer.enqueue({
      key, keys: res.keys, field, targetVal: res.nextVal,
      payload: { projectKey: key, projectName: res.meta?.name || projKey, [field]: res.nextVal },
    });
  }
  renderSidebarList();
}

function renderSidebarList() {
  if (isCodex()) return codexCtrl.renderSidebarList();
  const refs = ensureWorkspaceShell();
  syncDetailProject(refs, state);
  if (state.mobileTab === 'approvals') return renderDecisionInboxView(buildAgyInboxOpts(refs.sidebarList));
  renderSidebarListView({
    state, refs,
    unreadIds: new Set(alertManager.getUnreadIds()),
    draftIds: collectEngineDraftIds({ engine: 'agy', activeId: state.selectedId, activeText: state.draftText, activeMedia: state.draftMedia, mediaById: state.draftMediaByCid }),
    onSelectConversation: selectLocalConversation,
    onToggleCollapsePinned: () => { state.pinnedCollapsed = !state.pinnedCollapsed; renderSidebarList(); },
    onToggleCollapseProject: (projKey) => toggleAgyProjectGroup(projKey, 'collapsed'),
    onToggleExpandGroup: (projKey) => toggleAgyProjectGroup(projKey, 'expandedMore'),
    onOpenNewProject: canSteer() ? openProjectCreator : null,
    mobileHistory,
    onToggleProjectPin: (projectId) => { toggleProjectPin('agy', state.pinnedProjectIds, projectId); renderFilterChips(); renderStudioPanels(); renderSidebarList(); },
    onOpenNewChatInProject: (projectId) => {
      state.newChatOpen = true; state.newChatProjectId = projectId || ''; state.newChatError = '';
      state.newChatTurboConfirmed = Boolean(state.newChatTurboDefault);
      mobileHistory.enterModal(); renderNewChatOverlay();
    },
    onOpenConvoActions: (convo) => convoActionSheet.open(convo),
  });
}

function renderDetailTimeline() {
  if (isCodex()) return codexCtrl.renderTimeline();
  const cid = state.selectedId || '';
  renderTimelineView({
    state, refs: ensureWorkspaceShell(),
    onSelectConversation: selectLocalConversation,
    onApprove: handleApproveStep, onProceedArtifact: handleProceedArtifact,
    onOpenArtifact: (id, fileName) => viewerCtrl.openArtifacts(id, fileName),
    ...buildMarkdownPreviewOpts({
      wsClient: tapSession.getWsClient(), cascadeId: cid, viewerCtrl,
      onDownloadFile: (href) => handleDownloadFile(cid, href),
    }),
    onOpenGitDiff: ({ cascadeId, projectId }) => viewerCtrl.openGit({ cascadeId, projectId }),
    onLoadOlder: (id, beforeIdx) => allows(id, 'canWatch') && tapSession.handleLoadOlderMessages(id, beforeIdx),
    loadingOlder: Boolean(cid && state.loadingOlderCid === cid),
    onTapConnStatus: toggleMoreMenu,
    onTapProject: (name) => { setActionNotice(name); syncComposerControls(); },
  });
}

function renderWorkspace() {
  ensureWorkspaceShell();
  renderTopStatus(); renderStudioPanels(); renderFilterChips();
  renderSidebarList(); renderDetailTimeline(); renderDecisionInbox();
}

function render() {
  if (!state.identity) pairView.renderPairingScreen();
  else renderWorkspace();
}

const codexCtrl = createCodexController({
  state, getRefs: () => workspaceRefs, getWsClient: () => tapSession.getWsClient(), canSteer,
  applyLayoutAttrs, getMobileHistory: () => mobileHistory,
  getViewerCtrl: () => viewerCtrl, getConvoActionSheet: () => convoActionSheet, createIdempotencyKey,
  setActionNotice, renderWorkspace, renderMoreMenu,
  onSwitchToAgy: () => tapSession.refreshStudioOverview(state.selectedId),
  onAvailabilityChange: () => { if (!workspaceRefs || !state.identity || isCodex()) return; renderStudioPanels(); syncComposerControls(); },
});

const tapSession = createTapSessionController({
  state, alertManager, mobileHistory, getWorkspaceRefs: () => workspaceRefs,
  ensureGlobalUiListeners, updateGlobalPreset, setActionNotice, resetCancelConfirm, refreshModels,
  refreshDecisionInbox, renderWorkspace, renderTopStatus, renderStudioPanels, renderFilterChips,
  renderSidebarProjectsBar, renderSidebarList, renderDetailTimeline, renderDecisionInbox, renderMoreMenu,
  syncComposerControls, getActiveEngine: () => state.activeEngine,
  onCodexDelta: (d) => codexCtrl.handleDelta(d),
  onCodexConnected: () => codexCtrl.onConnected(),
  onCodexReconnected: () => codexCtrl.onReconnected?.(),
  onRefreshCodex: () => codexCtrl.refreshAll(),
  onDesktopCollapsedSync: (set) => writeStoredJsonSet(STORAGE_KEYS.collapsedProjects, set),
  onQueuedMessagesChanged: (cid, list) => { if (activeAgyQueueModal?.cid === cid) activeAgyQueueModal.modal.updateItems(list); },
});

const agyProjectSyncer = createProjectSidebarSyncer({
  sendFn: (p) => tapSession.getWsClient()?.setProjectSidebarState?.(p) ?? Promise.reject(new Error('ws_not_connected')),
  pendingCollapsed: state.pendingDesktopCollapsed, pendingExpanded: state.pendingDesktopExpanded,
  onError: () => setTimeout(() => {
    if (state.wsStatus !== 'connected') return;
    tapSession.getWsClient()?.refreshList?.().then((r) => { if (r) { tapSession.applyConvoListResult(r); renderSidebarList(); } }).catch(() => {});
  }, 220),
});

function focusNotificationTarget(rawCid, rawEngine = '') {
  let { engine, id } = parseFocusTarget(rawCid, rawEngine);
  if (!engine && id && !id.startsWith('__')) {
    engine = (state.codex?.threads || []).some((t) => t?.id === id) && !(state.conversations || []).some((c) => c?.id === id) ? 'codex' : 'agy';
  }
  if (engine === 'codex' || (!engine && id.startsWith('__') && isCodex())) return codexCtrl.openFromNotification(id);
  if (engine === 'agy' && isCodex()) codexCtrl.switchEngine('agy');
  if (state.moreMenuOpen || state.viewer.open) {
    state.moreMenuOpen = state.viewer.open = false;
    renderMoreMenu(); renderDecisionInbox(); viewerCtrl.render();
  }
  state.mobileTab = 'chats';
  return id.startsWith('__') ? tapSession.focusConversationTarget(id) : id ? selectLocalConversation(id) : false;
}

async function boot() {
  applyThemePref(state.themePref, state.palettePref);
  applyBrightnessPrefs(state, state.themePref);
  applyLiquidGlassPref(state.liquidGlassPref);
  applyLiquidGlassLevel(state.liquidGlassLevel);
  applyWallpaperPrefs({ id: state.wallpaperId, tone: state.wallpaperTone, opacity: state.wallpaperOpacity, customUrl: state.wallpaperCustomUrl });
  applyAppearanceTuning({ projectGapPx: state.projectGapPx, wallpaperBlurPx: state.wallpaperBlurPx, cardRadiusPx: state.cardRadiusPx, surfaceAlpha: state.surfaceAlpha });
  bindLiquidGlassMediaListener(() => { applyLiquidGlassPref(state.liquidGlassPref); if (state.identity && state.moreMenuOpen) renderMoreMenu(); });
  window.addEventListener('agy:brightnesschange', () => { if (state.identity && state.moreMenuOpen) renderMoreMenu(); });
  bindViewportHeightSync();
  bindNativeAndroidBridge({
    state, canSteer, createIdempotencyKey, uuidRe: UUID_RE,
    selectConversation: selectLocalConversation,
    onFocusTarget: (target) => tapSession.focusConversationTarget(target),
    onFocusConversation: (cid, engine) => focusNotificationTarget(cid, engine),
    syncComposerControls, setActionNotice, isConvoActionOpen: () => convoActionSheet.isOpen(),
    onCloseOverlays: mobileHistory.closeOverlays, onCloseModal: mobileHistory.leaveModal,
    hasOpenModal: hasOpenActionModal, onNavigateToList: mobileHistory.leaveDetail,
    onNativeResume: () => {
      if (isCodex()) { tapSession.getWsClient()?.handleNativeResume?.(); codexCtrl.handleResume?.(); }
      else tapSession.handleNativeResume();
    },
    onNativeNetworkChange: (info) => tapSession.getWsClient()?.handleNetworkChange?.(info),
    onNativeKeepAliveChanged: () => { if (state.identity) { renderMoreMenu(); renderTopStatus(); } },
    onNativeThemeChanged: (mode, palette) => applyNativeThemeSync(state, mode, palette, () => { applyBrightnessPrefs(state, state.themePref); if (state.identity) renderMoreMenu(); }),
  });
  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    const hadController = Boolean(navigator.serviceWorker.controller);
    if (typeof navigator.serviceWorker.addEventListener === 'function') {
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (!hadController || swReloading) return;
        if (state.pairingCode || state.pairingBusy || state.sendBusy || state.draftText?.trim() || state.draftMedia?.length || state.codex?.draftText?.trim() || activeAgyQueueModal || codexCtrl.hasOpenQueueModal?.()) return;
        swReloading = true;
        state.swUpdateAvailable = true;
        setActionNotice('服务已更新，点击立即刷新即可应用最新版', { persist: true });
        if (state.identity && workspaceRefs) renderTopStatus();
      });
    }
    navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' }).then((reg) => reg?.update?.().catch(() => {})).catch(() => {});
  }
  if (window.location.search) {
    const searchParams = new URLSearchParams(window.location.search);
    if (searchParams.has('reauth')) {
      searchParams.delete('reauth');
      const ns = searchParams.toString();
      try { window.history.replaceState(null, '', `${window.location.pathname}${ns ? `?${ns}` : ''}${window.location.hash || ''}`); } catch {}
    }
  }
  const pairParam = (new URLSearchParams(window.location.hash.replace(/^#/, '')).get('pair') || '').trim();
  if (pairParam) {
    state.pairingCode = pairParam;
    try { window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`); } catch {}
  }
  let stored = null;
  try { stored = await loadDeviceIdentity(); }
  catch (err) { state.pairingError = String(err?.message || '初始化本地密钥存储失败'); }
  if (stored?.deviceId && stored?.privateKey && !pairParam) {
    state.identity = stored;
    tapSession.startWorkspaceSession();
    return;
  }
  if (stored && pairParam) state.identity = null;
  await pairView.loadHealthForPairing();
}

boot();
