import { renderTopStatus as renderAgyStatus, renderFilterChips as renderAgyFilters } from './app-status.mjs';
import { historyForInbox } from './inbox-history.mjs';
/**
 * AGY Studio Remote Control PWA Entry (Zero-XSS, strict CSP, mobile + desktop responsive).
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import {
  autoResizeTextarea,
  extractLatestStepPlan,
  renderComposerFooterBar,
  renderMediaPreviewStrip,
  renderStepPlanBar,
} from './composer-bar.mjs';
import {
  buildAgyAttachItems,
  buildAgyFooterStatusPills,
  openCodexQueueModal,
  renderCodexComposerExtras,
} from './codex-composer.mjs';
import { createCodexController } from './codex-controller.mjs';
import { createConvoActionHandlers, createConvoActionSheetController } from './convo-actions.mjs';
import { downloadRemoteFile, getCachedInlineImageUrl, resolveCachedInlineImageUrl } from './file-transfer.mjs';
import { openNewProjectModal } from './project-modal.mjs';
import { pinnedProjectsFirst, toggleProjectPin } from './project-pins.mjs';
import { clearDeviceIdentity, loadDeviceIdentity } from './crypto-store.mjs';
import { renderOverviewPanel } from './overview-panel.mjs';
import { agyInboxFilter } from './inbox-filters.mjs';
import {
  computeRemoteInboxBadgeCount,
  dismissRemoteInboxItem,
  renderDecisionInboxView,
  restoreRemoteInboxDismissals,
} from './inbox-view.mjs';
import { createPairViewController } from './pair-view.mjs';
import {
  applyLocalProjectSidebarToggle,
  createProjectSidebarSyncer,
  renderFilterChipsView,
  renderSidebarListView,
  resolveConversationProjectInfo,
} from './sidebar-view.mjs';
import {
  buildOpusReviewPrompt,
  renderOpusGateBanner,
  renderResumeBanner,
} from './studio-panel.mjs';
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
  createOpusGateActions,
  formatWriteError,
  layoutButtonLabel,
  navigateToReauth,
  parseFocusTarget,
  renderConnectionNoticeBar,
  renderSlashCommandBar,
  resolveAgyBusySendMode,
  saveAgyBusySendForCid,
  saveConversationDraft,
  saveTurboConfirmedCid,
  syncTurboConfirmBar,
  writeStoredJsonSet,
  writeStoredPref,
} from './mobile-enhancements.mjs';
import { createTapSessionController } from './tap-session.mjs';
import { renderDetailTimeline as renderTimelineView, syncDetailConnection, syncDetailProject } from './timeline-view.mjs';
import { createViewerController } from './viewer-drawer.mjs';
import {
  UUID_RE,
  collectPendingApprovals,
  copyTextWithFeedback,
  formatPresetBadge,
  isConversationTurnActive,
  isRunningStatus,
  isSafeNonTurboPreset,
  normalizeWsStatus,
  requiresTurboAck,
  syncEngineBadgeEl,
} from './ui-helpers.mjs';
import {
  createWorkspaceShellDom,
  renderSidebarProjectsBar as renderSidebarProjectsBarView,
} from './workspace-shell.mjs';
import { createIdempotencyKey } from './ws-client.mjs';
import { createInitialAppState, resetAppStateForUnpair } from './app-state.mjs';
import { createAppAppearanceController } from './app-appearance.mjs';
import {
  applyLayoutAttrsToDom,
  bindGlobalUiListeners,
  buildWorkspaceShellHandlers,
  flushActiveDraft,
  resolveAppLayoutMode,
} from './app-layout.mjs';

const state = createInitialAppState();
const isCodex = () => state.activeEngine === 'codex';

const alertManager = createAlertManager({
  resolveProjectName: (c) => resolveConversationProjectInfo(state, c)?.name || '',
  getSnapshot: (cid) => state.snapshots.get(cid) || null,
  getActiveViewedCid: () =>
    !isCodex() && (getResolvedLayoutMode() === 'desktop' || state.mobileView === 'detail') ? state.selectedId || '' : '',
  onOpenNotification: ({ id, engine }) => focusNotificationTarget(id, engine),
});

let inboxReqSeq = 0;
let modelReqSeq = 0;
let actionNoticeTimer = null;
let swReloading = false;
let activeProjectModal = null;
let workspaceRefs = null;
let globalListenersBound = false;
let lastResolvedLayoutMode = '';
let activeAgyQueueModal = null;
const rootEl = document.getElementById('app');

function setActionNotice(msg, { persist = false } = {}) {
  state.actionNotice = String(msg || '');
  if (actionNoticeTimer) {
    clearTimeout(actionNoticeTimer);
    actionNoticeTimer = null;
  }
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

function getResolvedLayoutMode() {
  return resolveAppLayoutMode(state);
}

function applyLayoutAttrs() {
  const mode = applyLayoutAttrsToDom({ rootEl, state, workspaceRefs, renderMoreMenu });
  if (rootEl) rootEl.setAttribute('data-engine', state.activeEngine || 'agy');
  if (mode) lastResolvedLayoutMode = mode;
}

function ensureGlobalUiListeners() {
  if (globalListenersBound || typeof window === 'undefined') return;
  globalListenersBound = true;
  bindGlobalUiListeners({
    rootEl,
    state,
    getWorkspaceRefs: () => workspaceRefs,
    getLastLayoutMode: () => lastResolvedLayoutMode,
    applyLayoutAttrs,
    renderFilterChips,
    renderSidebarList,
    renderDecisionInbox,
    renderMoreMenu,
    renderNewChatOverlay,
    viewerCtrl,
    syncComposerControls,
    refreshDecisionInbox,
  });
}

function updateGlobalPreset(nextPreset) {
  if (nextPreset === undefined) return;
  if (nextPreset !== state.globalPreset) {
    state.globalPreset = nextPreset;
  }
}

const pairView = createPairViewController({
  state,
  rootEl,
  render,
  onPaired: () => tapSession.startWorkspaceSession(),
});

async function handleUnpairDevice() {
  state.moreMenuOpen = false;
  activeAgyQueueModal?.close?.();
  activeAgyQueueModal = null;
  tapSession.dispose();
  await clearDeviceIdentity().catch(() => {});
  resetAppStateForUnpair(state, {
    alertManager,
    resetCancelConfirm,
    setActionNotice,
    onResetCodex: () => codexCtrl.resetOnUnpair(),
  });
  workspaceRefs = null;
  pairView.loadHealthForPairing();
}

const appearanceCtrl = createAppAppearanceController({
  state,
  alertManager,
  getWorkspaceRefs: () => workspaceRefs,
  getTapSession: () => tapSession,
  getCodexCtrl: () => codexCtrl,
  getResolvedLayoutMode,
  applyLayoutAttrs,
  renderFilterChips,
  renderSidebarList,
  renderStudioPanels,
  syncComposerControls: () => syncComposerControls(),
  setActionNotice,
  handleUnpairDevice,
  captureExtraSnapshot: () => ({
    brightnessMode: state.brightnessMode,
    brightnessDelta: state.brightnessDelta,
    brightnessFixed: state.brightnessFixed,
    brightnessDarkOnly: state.brightnessDarkOnly,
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
        brightnessMode: pack.brightnessMode,
        brightnessDelta: pack.brightnessDelta,
        brightnessFixed: pack.brightnessFixed,
        brightnessDarkOnly: pack.brightnessDarkOnly,
      });
      writeBrightnessPrefs(state);
    }
  },
  onAfterApplyThemeSpec: () => {
    Object.assign(state, applyBrightnessPrefs(state, state.themePref));
  },
});
const syncActiveCustomTheme = () => appearanceCtrl.syncActiveCustomTheme();
const renderMoreMenu = () => appearanceCtrl.renderMoreMenu();

function toggleMoreMenu(ev) {
  ev?.stopPropagation?.();
  state.moreMenuOpen = !state.moreMenuOpen;
  if (state.moreMenuOpen && (state.modelPopoverOpen || state.contextPopoverOpen)) {
    state.modelPopoverOpen = false;
    state.contextPopoverOpen = false;
    syncComposerControls();
  }
  renderMoreMenu();
}

function ensureWorkspaceShell() {
  if (workspaceRefs && rootEl.contains(workspaceRefs.topbar)) {
    return workspaceRefs;
  }
  const { topbar, ...restRefs } = createWorkspaceShellDom({
    rootEl,
    state,
    layoutButtonLabel,
    handlers: buildWorkspaceShellHandlers({
      rootEl,
      state,
      getWorkspaceRefs: () => workspaceRefs,
      getTapSession: () => tapSession,
      getCodexCtrl: () => codexCtrl,
      syncActiveCustomTheme,
      applyLayoutAttrs,
      renderSidebarList,
      renderStudioPanels,
      renderDecisionInbox,
      refreshDecisionInbox,
      renderNewChatOverlay,
      syncComposerControls,
      setActionNotice,
      handleUnpairDevice,
      toggleMoreMenu,
      mobileHistory,
      viewerCtrl,
      convoActionSheet,
      handleSendDraft,
      attachImageFiles,
      handleCancelConvo,
      onMobileTabChanged: (tab) => {
        if (isCodex()) {
          if (tab === 'approvals') codexCtrl.refreshInbox();
          else if (tab === 'overview') codexCtrl.refreshOverview();
          return;
        }
        if (tab === 'approvals') {
          refreshDecisionInbox({ force: false });
        } else if (tab === 'overview') {
          renderStudioPanels();
          tapSession.refreshStudioOverview(state.selectedId, { force: true });
        }
      },
    }),
  });
  workspaceRefs = {
    topbar,
    ...restRefs,
  };
  applyLayoutAttrs();
  return workspaceRefs;
}

function canSteer() {
  const role = state.identity?.role || 'observe';
  return role === 'steer' || role === 'admin';
}

const handleDownloadFile = (cid, filePath, provider = '') =>
  downloadRemoteFile({
    wsClient: tapSession.getWsClient(),
    cascadeId: cid || (provider === 'codex' ? state.codex?.selectedThreadId : state.selectedId) || '',
    filePath,
    provider,
    setActionNotice,
    setActionError: (msg) => {
      state.actionError = msg;
      syncComposerControls();
    },
  });

const openProjectCreator = () => {
  activeProjectModal = openNewProjectModal({
    wsClient: tapSession.getWsClient(),
    canWrite: canSteer(),
    onEnterModal: () => mobileHistory.enterModal(),
    onLeaveModal: () => {
      activeProjectModal = null;
      mobileHistory.leaveModal({ alreadyClosed: true });
    },
    onCreated: (proj) => { setActionNotice(proj?.name ? `已创建项目「${proj.name}」` : '项目已创建'); tapSession.refreshAllData(); },
  });
  return activeProjectModal;
};

const viewerCtrl = createViewerController({
  state,
  getHostEl: () => workspaceRefs?.viewerDrawer || null,
  getWsClient: () => tapSession.getWsClient(),
  canSteer,
  getActiveEngine: () => state.activeEngine,
  getCodexProjects: () => state.codex.projects,
  getCodexDocs: (tid) => codexCtrl.getViewerDocs(tid),
  isCodexOnline: () => codexCtrl.isOnline(),
  onEnterModal: () => mobileHistory.enterModal(),
  onLeaveModal: () => mobileHistory.leaveModal({ alreadyClosed: true }),
  onDownloadFile: handleDownloadFile,
  onInsertQuickReply: (text) => {
    if (isCodex()) return codexCtrl.insertQuickReply(text);
    if (!state.selectedId || !text) return;
    state.draftText = text;
    saveConversationDraft(state.selectedId, text);
    state.draftIdempotencyKey = createIdempotencyKey();
    syncComposerControls();
    workspaceRefs?.draftInput?.focus();
  },
});

const convoActions = createConvoActionHandlers({
  state,
  getWsClient: () => tapSession.getWsClient(),
  canSteer,
  getActiveEngine: () => state.activeEngine,
  getCodexCtrl: () => codexCtrl,
  createIdempotencyKey,
  setActionNotice,
  syncComposerControls: () => syncComposerControls(),
  renderDetailTimeline: () => renderDetailTimeline(),
  fetchAndRenderSnapshot: (cid) => tapSession.fetchAndRenderSnapshot(cid),
  refreshAllData: () => tapSession.refreshAllData(),
  renderSidebar: () => {
    renderFilterChips();
    renderSidebarList();
  },
  onArchivedSelected: () => {
    state.selectedId = null;
    if (getResolvedLayoutMode() === 'mobile') {
      state.mobileView = 'list';
      applyLayoutAttrs();
    }
  },
});
const {
  resetCancelConfirm,
  attachImageFiles,
  handleSelectModelOption,
  handleSendDraft,
  handleProceedArtifact,
  handleUpdateQueuedMessage,
  handleDeleteQueuedMessage,
  handleReorderQueuedMessages,
  handleSendQueuedMessageNow,
  handleMergeSendQueuedMessages,
  handleApproveStep,
  handleCancelConvo,
  handleResumeConvo,
  handleCompactConvo,
  handleAnnotateConvo,
  handleCopyConvoId,
  handleCopyConvoTranscript,
} = convoActions;

const convoActionSheet = createConvoActionSheetController({
  state,
  getRefs: () => workspaceRefs,
  canSteer,
  getActiveEngine: () => state.activeEngine,
  getCodexThreads: () => state.codex.threads,
  getCodexProjects: () => state.codex.projects,
  isCodexOnline: () => codexCtrl.isOnline(),
  handleAnnotateConvo,
  handleCopyConvoId,
  handleCopyConvoTranscript,
  handleForkConvo: (cid) => codexCtrl.forkThread(cid),
  handleDeleteConvo: (cid) => codexCtrl.deleteThread(cid),
  handleCopyCwd: (c) => codexCtrl.copyCwd(c),
  isConvoUnread: (c) => codexCtrl.isThreadUnread(c),
  handleToggleUnread: (cid, nextUnread) => codexCtrl.toggleUnread(cid, nextUnread),
  handleMoveProject: (cid, pid) => codexCtrl.moveProject(cid, pid),
  onEnterModal: () => mobileHistory.enterModal(),
  onLeaveModal: () => mobileHistory.leaveModal({ alreadyClosed: true }),
});

const newChatCtrl = createNewChatController({
  state,
  getRefs: () => workspaceRefs,
  getWsClient: () => tapSession.getWsClient(),
  canSteer,
  isTurboPreset: requiresTurboAck,
  createIdempotencyKey,
  uuidRe: UUID_RE,
  setActionNotice,
  selectConversation: (cid, opts) => tapSession.selectConversation(cid, opts),
  refreshAllData: () => tapSession.refreshAllData(),
  onCreatedWithTurbo: (cid) => {
    if (!cid) return;
    state.turboConfirmedCids.add(cid);
    saveTurboConfirmedCid(state.identity, cid, true);
  },
  onRequestClose: (opts) => mobileHistory.leaveModal(opts),
});
const renderNewChatOverlay = () => (isCodex() ? codexCtrl.renderNewChat() : newChatCtrl.render());
const hasOpenActionModal = () => Boolean(activeProjectModal || state.viewer.open || state.newChatOpen || workspaceRefs?.projectActions || convoActionSheet.isOpen() || activeAgyQueueModal || codexCtrl.hasOpenQueueModal?.());

const mobileHistory = createMobileHistoryController({
  state,
  getLayoutMode: getResolvedLayoutMode,
  hasOpenModal: hasOpenActionModal,
  onNavigateToList: () => {
    flushActiveDraft(state, workspaceRefs);
    state.mobileView = 'list';
    state.moreMenuOpen = false;
    state.modelPopoverOpen = false;
    state.contextPopoverOpen = false;
    renderMoreMenu();
    applyLayoutAttrs();
    renderSidebarList();
    syncComposerControls();
  },
  onNavigateToDetail: (cid) => {
    if (isCodex()) return codexCtrl.selectThread(cid, { skipHistoryPush: true });
    if (cid && UUID_RE.test(cid)) tapSession.selectConversation(cid, { skipHistoryPush: true });
  },
  onCloseOverlays: () => {
    const hadInbox = state.inboxOpen;
    state.moreMenuOpen = state.modelPopoverOpen = state.contextPopoverOpen = state.inboxOpen = false;
    renderMoreMenu();
    if (hadInbox) renderDecisionInbox();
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
    if (convoActionSheet.isOpen()) {
      convoActionSheet.close({ fromHistory: true });
      return;
    }
    if (state.viewer.open) {
      state.viewer.open = false;
      viewerCtrl.render();
      return;
    }
    if (!state.newChatOpen || state.newChatBusy) return;
    state.newChatOpen = false;
    state.newChatError = '';
    renderNewChatOverlay();
  },
});

function refreshModels(cascadeId = state.selectedId) {
  const ws = tapSession.getWsClient();
  if (!ws) return;
  const seq = ++modelReqSeq;
  const reqCid = cascadeId || '';
  ws
    .fetchModels(reqCid)
    .then((res) => {
      if (!res?.ok || !tapSession.getWsClient() || seq !== modelReqSeq) return;
      if (reqCid && state.selectedId !== reqCid) return;
      state.modelCatalog = res;
      if (Array.isArray(res.slashCommands) && res.slashCommands.length > 0) {
        state.slashCommands = res.slashCommands;
      }
      if (state.identity) syncComposerControls();
    })
    .catch(() => {});
}

function getEffectiveResumeState(cid) {
  if (!cid) return null;
  const snap = state.snapshots.get(cid);
  const direct = state.resumeState && state.resumeState.cascadeId === cid ? state.resumeState : null;
  const rs = direct || snap?.resumeState || null;
  if (!rs || rs.interrupted !== true || rs.active === true) return null;
  const convo = state.conversations.find((c) => c.id === cid);
  const statusStr = String(snap?.status ?? convo?.status ?? '');
  if (/RUNNING|BUSY|CANCEL|WAIT/i.test(statusStr)) return null;
  if ((snap?.waitingSteps?.length || 0) > 0 || (convo?.waitingSteps?.length || 0) > 0) return null;
  return rs;
}

function renderSidebarProjectsBar() {
  renderSidebarProjectsBarView(ensureWorkspaceShell(), state, {
    onSelectProject: (nextPid) => {
      state.selectedProjectId = nextPid || '';
      renderStudioPanels();
      renderSidebarList();
    },
  });
}

function visibleQuota() {
  const quota = state.studioOverview?.quota;
  if (!quota || state.codex.cdpAvailability === 'ready') return quota || null;
  return { ...quota, codex: null, codexPlanType: '' };
}

function renderStudioPanels() {
  if (isCodex()) return codexCtrl.renderOverview();
  const refs = ensureWorkspaceShell();
  const selectedConvo =
    state.selectedId ? state.conversations.find((c) => c.id === state.selectedId) || null : null;
  const snapshot = state.selectedId ? state.snapshots.get(state.selectedId) || null : null;
  renderOverviewPanel(refs.overviewPane, {
    overview: state.studioOverview && {
      ...state.studioOverview,
      quota: visibleQuota(),
      projects: pinnedProjectsFirst(state.studioOverview.projects, state.pinnedProjectIds),
    },
    selectedConvo,
    snapshot,
    wsStatus: state.wsStatus,
    hostAttached: state.hostAttached,
    globalPreset: state.globalPreset,
    deviceName: state.identity?.deviceName || '',
    role: state.identity?.role || 'observe',
    selectedProjectId: state.selectedProjectId,
    usageRange: state.usageRange,
    onChangeUsageRange: (nextRange) => {
      state.usageRange = nextRange;
      renderStudioPanels();
      tapSession.refreshStudioOverview(state.selectedId);
    },
    onRefresh: () => tapSession.refreshStudioOverview(state.selectedId, { force: true, manual: true }),
    refreshing: Boolean(state.overviewRefreshing),
    onSelectProject: (nextPid) => {
      state.selectedProjectId = nextPid || '';
      renderStudioPanels();
      renderSidebarList();
    },
    onOpenProjectGit: ({ projectId }) => {
      viewerCtrl.openGit({ projectId, cascadeId: '' });
    },
    onCopyId: (cid, btn) => copyTextWithFeedback(btn, cid, { idleText: '复制 ID', doneText: '已复制' }),
  });
  renderSidebarProjectsBar();
}

function syncComposerControls() {
  if (isCodex()) {
    if (activeAgyQueueModal) {
      activeAgyQueueModal.close();
      activeAgyQueueModal = null;
    }
    return codexCtrl.syncComposerControls();
  }
  const refs = ensureWorkspaceShell();
  const writable = canSteer();
  const online = Boolean(state.hostAttached && state.wsStatus === 'connected');
  const hasSelection = Boolean(state.selectedId);
  const needTurboConfirm = requiresTurboAck(state.globalPreset);

  refs.composerCard.setAttribute('data-writable', writable ? 'true' : 'false');
  refs.composerCard.setAttribute('data-has-selection', hasSelection ? 'true' : 'false');
  refs.roleBanner.setAttribute('data-writable', writable ? 'true' : 'false');
  if (writable) {
    refs.roleBannerText.textContent = '受控远程操控模式：支持远程发送消息、停止当前任务与仅本次 (Allow Once) / 拒绝审批。';
    refs.roleBannerPill.setAttribute('data-tone', 'ok');
    refs.roleBannerPill.textContent = String(state.identity?.role || 'steer').toUpperCase();
    refs.composerRow.classList.remove('rc-hidden');
  } else {
    refs.roleBannerText.textContent = '只读观察模式 · 如需发送或审批，请在电脑端「设置 → 远程控制」升为协作 (steer)';
    refs.roleBannerPill.setAttribute('data-tone', 'info');
    refs.roleBannerPill.textContent = 'READ-ONLY';
    refs.composerRow.classList.add('rc-hidden');
  }

  syncTurboConfirmBar(refs.turboWriteLabel, refs.turboWriteCheckbox, refs.turboWriteText, {
    writable,
    needTurboConfirm,
    confirmed: state.turboWriteConfirmed,
    busy: state.sendBusy || state.resumeBusy,
  });
  if (refs.newChatBtn) {
    refs.newChatBtn.classList.toggle('rc-hidden', !writable);
    refs.newChatBtn.disabled = !online || state.newChatBusy;
  }
  renderNewChatOverlay();

  const activeConvo = hasSelection ? state.conversations.find((c) => c.id === state.selectedId) || null : null;
  const activeSnap = hasSelection ? state.snapshots.get(state.selectedId) || null : null;
  const authStatus = activeSnap?.status ?? activeConvo?.status;
  let streamEntry = hasSelection ? state.streams.get(state.selectedId) || null : null;
  if (
    streamEntry &&
    typeof streamEntry === 'object' &&
    authStatus &&
    !isRunningStatus(authStatus) &&
    streamEntry.updatedAt &&
    Date.now() - streamEntry.updatedAt > 15_000
  ) {
    state.streams.delete(state.selectedId);
    streamEntry = null;
  }
  const isStreaming = Boolean(hasSelection && isConversationTurnActive(activeConvo, activeSnap, streamEntry));
  const rawStepPlan = hasSelection ? extractLatestStepPlan(activeSnap?.steps, activeSnap?.latestStepPlan) : null;
  const dismissedPlanSig = state.selectedId && state.stepPlanDismissedByCid ? state.stepPlanDismissedByCid.get(state.selectedId) : '';
  const stepPlan = rawStepPlan && !(rawStepPlan.allDone && dismissedPlanSig === rawStepPlan.signature) ? rawStepPlan : null;
  const userPlanPref = state.selectedId && state.stepPlanToggleByCid ? state.stepPlanToggleByCid.get(state.selectedId) : undefined;
  const stepPlanExpanded = userPlanPref !== undefined ? Boolean(userPlanPref) : Boolean(stepPlan && !stepPlan.allDone);
  renderStepPlanBar(refs.stepPlanBar, {
    plan: stepPlan,
    expanded: stepPlanExpanded,
    onToggle: (nextOpen) => {
      if (!state.selectedId) return;
      if (!state.stepPlanToggleByCid) state.stepPlanToggleByCid = new Map();
      state.stepPlanToggleByCid.set(state.selectedId, Boolean(nextOpen));
      syncComposerControls();
    },
    onDismiss: (planObj) => {
      if (!state.selectedId || !planObj?.signature) return;
      if (!state.stepPlanDismissedByCid) state.stepPlanDismissedByCid = new Map();
      state.stepPlanDismissedByCid.set(state.selectedId, planObj.signature);
      syncComposerControls();
    },
  });

  renderResumeBanner(refs.resumeBanner, {
    resumeState: isStreaming ? null : getEffectiveResumeState(state.selectedId),
    canWrite: writable,
    online,
    needTurboConfirm,
    turboConfirmed: state.turboWriteConfirmed,
    busy: state.resumeBusy,
    onResume: handleResumeConvo,
  });

  const activeOpusGate =
    !isStreaming && state.selectedId && state.studioOverview?.activeCascade?.cascadeId === state.selectedId
      ? state.studioOverview.activeCascade.opusGate
      : null;
  renderOpusGateBanner(refs.opusBanner, {
    opusGate: activeOpusGate,
    canWrite: writable,
    online,
    busy: state.opusDismissBusy,
    reviewerModel: state.studioOverview?.studioPrefs?.opusGateModel || 'opus',
    studioPrefs: state.studioOverview?.studioPrefs || null,
    quota: state.studioOverview?.quota || null,
    onReview: opusGateActions.triggerReview,
    onDismiss: opusGateActions.dismiss,
  });

  renderMediaPreviewStrip(refs.mediaStrip, state.draftMedia, {
    disabled: state.sendBusy,
    onPreview: (item) => {
      if (!item || item.uploading) return;
      if (item.kind === 'file') {
        if (item.hostPath) {
          viewerCtrl.openFilePreview({ cascadeId: state.selectedId || '', filePath: item.hostPath, title: item.name || '文件' });
        }
        return;
      }
      if (item.previewUrl) {
        viewerCtrl.openFilePreview({
          cascadeId: state.selectedId || '',
          filePath: item.previewUrl,
          url: item.previewUrl,
          title: item.name || '图片',
          bytes: Number(item.sizeBytes || 0),
        });
      }
    },
    onRemove: (imgId) => {
      const was = Boolean(state.draftText.trim() || state.draftMedia.length);
      state.draftMedia = state.draftMedia.filter((m) => m.id !== imgId);
      state.draftIdempotencyKey = createIdempotencyKey();
      syncComposerControls();
      if (was !== Boolean(state.draftText.trim() || state.draftMedia.length)) renderSidebarList();
    },
  });

  if (refs.draftInput.value !== state.draftText) {
    refs.draftInput.value = state.draftText;
  }
  autoResizeTextarea(refs.draftInput);
  renderSlashCommandBar(refs.slashBar, {
    draftText: state.draftText,
    slashCommands: state.slashCommands,
    writable,
    online: Boolean(online && hasSelection && !state.sendBusy),
    onPick: (nextCmd) => {
      state.draftText = nextCmd;
      if (state.selectedId) saveConversationDraft(state.selectedId, nextCmd);
      state.draftIdempotencyKey = createIdempotencyKey();
      refs.draftInput.value = nextCmd;
      autoResizeTextarea(refs.draftInput);
      syncComposerControls();
      refs.draftInput.focus();
    },
  });
  const agyBusyInfo = resolveAgyBusySendMode(state, state.selectedId);
  const agyBusyMode = agyBusyInfo.mode;
  const setAgySessionBusyMode = (nextMode) => {
    if (!state.selectedId) return;
    const norm = nextMode === 'steer' ? 'steer' : 'queue';
    state.agyBusySendByCid = saveAgyBusySendForCid(state.agyBusySendByCid, state.selectedId, norm);
    setActionNotice(`本会话忙时发送已切为：${norm === 'steer' ? '立即发送' : '排队'}`);
    syncComposerControls();
  };
  const agyQueuedItems = hasSelection ? state.queuedMessagesByCid?.get?.(state.selectedId) || activeSnap?.queuedMessages || [] : [];
  if (activeAgyQueueModal && activeAgyQueueModal.cid && activeAgyQueueModal.cid !== state.selectedId) { activeAgyQueueModal.close(); activeAgyQueueModal = null; }
  const runAgyQueueOp = (fn) => Promise.resolve(fn()).catch((err) => { state.actionError = formatWriteError(err); syncComposerControls(); });
  const openAgyQueueSheet = (initialSelectAll = false) => {
    const cid = state.selectedId;
    if (!cid) return;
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
  renderCodexComposerExtras({
    queueBarEl: refs.codexQueueBar, items: agyQueuedItems, canWrite: Boolean(writable && online),
    isBusy: isStreaming, allowStartWhileBusy: true, startLabel: '立即发送',
    onOpenQueueSheet: () => openAgyQueueSheet(false),
    onOpenMergeSheet: () => openAgyQueueSheet(true),
    onStartQueued: (it) => runAgyQueueOp(() => handleSendQueuedMessageNow(state.selectedId, it)),
    onDeleteQueued: (it) => runAgyQueueOp(() => handleDeleteQueuedMessage(state.selectedId, it)),
  });

  refs.draftInput.disabled = !writable || !online || !hasSelection || state.sendBusy;
  refs.sendBtn.textContent = state.sendBusy ? '发送中…' : isStreaming ? (agyBusyMode === 'steer' ? '立即' : '排队') : '发送';
  const hasDraftPayload = Boolean(state.draftText.trim()) || state.draftMedia.length > 0;
  refs.sendBtn.disabled =
    !writable ||
    !online ||
    !hasSelection ||
    state.sendBusy ||
    !hasDraftPayload ||
    (needTurboConfirm && !state.turboWriteConfirmed);
  if (state.cancelBusy) {
    refs.cancelBtn.textContent = '停止中…';
  } else if (state.cancelConfirmArmedCid && state.cancelConfirmArmedCid === state.selectedId) {
    refs.cancelBtn.textContent = '确认停止？';
  } else {
    refs.cancelBtn.textContent = '停止';
  }
  refs.cancelBtn.disabled = !writable || !online || !hasSelection || state.cancelBusy;

  const showCancelControl = Boolean(
    isStreaming || state.cancelBusy || (state.cancelConfirmArmedCid && state.cancelConfirmArmedCid === state.selectedId)
  );
  refs.composerCard.setAttribute('data-streaming', showCancelControl ? 'true' : 'false');
  const activeMetrics =
    hasSelection && state.studioOverview?.activeCascade?.cascadeId === state.selectedId
      ? state.studioOverview.activeCascade.metrics || null
      : null;

  renderComposerFooterBar(refs, {
    catalog: state.modelCatalog,
    studioPrefs: state.studioOverview?.studioPrefs || state.modelCatalog?.studioPrefs || null,
    modelPopoverOpen: state.modelPopoverOpen,
    contextPopoverOpen: state.contextPopoverOpen,
    showHiddenModels: state.showHiddenModels,
    modelBusy: state.modelSelectBusy,
    metrics: activeMetrics,
    quota: visibleQuota(),
    footerVis: state.composerFooterVis,
    canWrite: writable,
    online,
    hasSelection,
    sendBusy: state.sendBusy,
    compactBusy: state.compactBusy,
    compactSupported: state.capabilities?.compact !== false,
    mediaCount: state.draftMedia.length,
    maxMediaCount: normalizeMaxAttachments(state.maxAttachments),
    extraPills:
      hasSelection
        ? buildAgyFooterStatusPills({
            mode: agyBusyMode,
            isSessionOverride: agyBusyInfo.isSessionOverride,
            canWrite: Boolean(writable && online),
            onToggleBusySendMode: setAgySessionBusyMode,
          })
        : [],
    extraAttachItems:
      hasSelection
        ? buildAgyAttachItems({
            mode: agyBusyMode,
            canWrite: Boolean(writable && online),
            onToggleBusySendMode: setAgySessionBusyMode,
          })
        : [],
    onToggleModelPopover: () => {
      state.modelPopoverOpen = !state.modelPopoverOpen;
      if (state.modelPopoverOpen) state.contextPopoverOpen = false;
      if (!state.modelPopoverOpen) state.showHiddenModels = false;
      if (state.modelPopoverOpen && (!state.modelCatalog || !state.modelCatalog.families?.length)) {
        refreshModels(state.selectedId);
      }
      syncComposerControls();
    },
    onToggleContextPopover: () => {
      state.contextPopoverOpen = !state.contextPopoverOpen;
      if (state.contextPopoverOpen) {
        state.modelPopoverOpen = false;
        state.showHiddenModels = false;
      }
      syncComposerControls();
    },
    onToggleShowHiddenModels: () => {
      state.showHiddenModels = !state.showHiddenModels;
      syncComposerControls();
    },
    onSelectModelOption: handleSelectModelOption,
    onCloseModelPopover: () => {
      state.modelPopoverOpen = false;
      state.showHiddenModels = false;
      syncComposerControls();
    },
    onCloseContextPopover: () => {
      state.contextPopoverOpen = false;
      syncComposerControls();
    },
    onCompact: handleCompactConvo,
    onPickCamera: () => refs.mediaCameraInput?.click(),
    onPickImages: () => refs.mediaImageInput?.click(),
    onPickFiles: () => refs.mediaFileInput?.click(),
    onScrollBottom: (act) => {
      if (act === 'back') {
        state.mobileView = 'list';
        applyLayoutAttrs();
      } else {
        refs.timeline.scrollTop = refs.timeline.scrollHeight;
      }
    },
  });

  if (state.actionError) {
    refs.actionBanner.classList.remove('rc-hidden');
    refs.actionBanner.setAttribute('data-tone', 'danger');
    refs.actionBanner.textContent = state.actionError;
  } else if (state.actionNotice) {
    refs.actionBanner.classList.remove('rc-hidden');
    refs.actionBanner.setAttribute('data-tone', 'ok');
    refs.actionBanner.textContent = state.actionNotice;
  } else {
    refs.actionBanner.classList.add('rc-hidden');
    refs.actionBanner.textContent = '';
  }
}

const opusGateActions = createOpusGateActions({
  state,
  getWsClient: () => tapSession.getWsClient(),
  canSteer,
  requiresTurboAck,
  createIdempotencyKey,
  buildPrompt: buildOpusReviewPrompt,
  setActionNotice,
  syncComposerControls,
  refreshStudioOverview: (cid) => tapSession.refreshStudioOverview(cid),
  refreshAllData: () => tapSession.refreshAllData(),
});

function statusActions() {
  return {
    onRelogin: () => navigateToReauth(),
    isCodex, codexCtrl, ensureWorkspaceShell, applyLayoutAttrs, state, alertManager, handleUnpairDevice,
    tapSession, syncComposerControls, getResolvedLayoutMode, renderSidebarList, syncActiveCustomTheme,
    renderStudioPanels,
  };
}
function renderTopStatus() { renderAgyStatus(statusActions()); }
function renderFilterChips() { renderAgyFilters(statusActions()); }

function handleDismissInboxItem(item) {
  if (!dismissRemoteInboxItem(item)) return;
  setActionNotice('已从收件箱移除（仅隐藏展示，不影响本机文件）');
  renderDecisionInbox();
  renderFilterChips();
  if (getResolvedLayoutMode() === 'mobile' && state.mobileTab === 'approvals') {
    renderSidebarList();
  }
}

function handleRestoreInboxDismissals(item = null) {
  const id = typeof item === 'string' ? item : item?.id || '';
  restoreRemoteInboxDismissals(id);
  setActionNotice(id ? '已恢复该收件箱条目' : '已恢复全部已隐藏条目');
  renderDecisionInbox();
  renderFilterChips();
  if (getResolvedLayoutMode() === 'mobile' && state.mobileTab === 'approvals') {
    renderSidebarList();
  }
}

function renderDecisionInbox() {
  if (!state.identity) return;
  if (isCodex()) return codexCtrl.renderDecisionInbox();
  const refs = ensureWorkspaceShell();
  const fallbackPending = collectPendingApprovals(state);
  const badgeCount = computeRemoteInboxBadgeCount(state.inboxData, fallbackPending.length);

  if (refs.inboxToggleBadge) {
    refs.inboxToggleBadge.textContent = String(badgeCount);
    if (badgeCount > 0) refs.inboxToggleBadge.classList.remove('rc-hidden');
    else refs.inboxToggleBadge.classList.add('rc-hidden');
  }
  if (refs.inboxToggleBtn) {
    refs.inboxToggleBtn.setAttribute('aria-pressed', state.inboxOpen ? 'true' : 'false');
  }
  if (refs.navApprovalsBadge) {
    refs.navApprovalsBadge.textContent = String(badgeCount);
    if (badgeCount > 0) refs.navApprovalsBadge.classList.remove('rc-hidden');
    else refs.navApprovalsBadge.classList.add('rc-hidden');
  }

  const jumpHandler = (cid, parentCid) => {
    const target = cid && UUID_RE.test(cid) ? cid : parentCid && UUID_RE.test(parentCid) ? parentCid : '';
    if (!target) return;
    state.inboxOpen = false;
    renderDecisionInbox();
    tapSession.selectConversation(target);
  };
  const receiptHandler = (cid) => {
    const target = cid && UUID_RE.test(cid) ? cid : '';
    if (!target) return;
    state.inboxOpen = false;
    renderDecisionInbox();
    viewerCtrl.openReceipt(target);
  };

  if (refs.inboxHost) {
    if (state.inboxOpen && getResolvedLayoutMode() === 'desktop') {
      refs.inboxHost.classList.remove('rc-hidden');
      renderDecisionInboxView({
        containerEl: refs.inboxHost,
        inboxData: state.inboxData,
        history: historyForInbox(state, tapSession.getWsClient(), 'agy', renderDecisionInbox),
        fallbackPending,
        loading: state.inboxLoading,
        error: state.inboxError,
        activeFilter: state.inboxFilter,
        isOverlay: true,
        onSelectFilter: (f) => {
          state.inboxFilter = agyInboxFilter.save(f);
          renderDecisionInbox();
        },
        onRefresh: () => refreshDecisionInbox(),
        onJumpToConversation: jumpHandler,
        onOpenReceipt: receiptHandler,
        onDismissItem: handleDismissInboxItem,
        onRestoreDismissed: handleRestoreInboxDismissals,
        onClose: () => {
          state.inboxOpen = false;
          renderDecisionInbox();
        },
      });
    } else {
      refs.inboxHost.classList.add('rc-hidden');
      refs.inboxHost.textContent = '';
    }
  }
}

function refreshDecisionInbox({ force = false } = {}) {
  if (isCodex()) return codexCtrl.refreshInbox();
  const ws = tapSession.getWsClient();
  if (!ws || !state.identity) return;
  const seq = ++inboxReqSeq;
  state.inboxLoading = true;
  state.inboxError = '';
  renderDecisionInbox();
  ws
    .fetchDecisionInbox({ projectId: state.selectedProjectId || '' })
    .then((res) => {
      if (!tapSession.getWsClient() || seq !== inboxReqSeq) return;
      state.inboxLoading = false;
      if (res && res.ok) {
        state.inboxData = res;
        state.inboxError = '';
      } else {
        state.inboxError = String(res?.error || '获取决策收件箱失败');
      }
      if (state.identity) {
        renderDecisionInbox();
        if (getResolvedLayoutMode() === 'mobile' && state.mobileTab === 'approvals') {
          renderSidebarList();
        }
      }
    })
    .catch((err) => {
      if (!tapSession.getWsClient() || seq !== inboxReqSeq) return;
      state.inboxLoading = false;
      state.inboxError = String(err?.message || '获取决策收件箱失败');
      if (state.identity) {
        renderDecisionInbox();
        if (getResolvedLayoutMode() === 'mobile' && state.mobileTab === 'approvals') {
          renderSidebarList();
        }
      }
    });
}

function renderSidebarList() {
  if (isCodex()) return codexCtrl.renderSidebarList();
  const refs = ensureWorkspaceShell();
  syncDetailProject(refs, state);
  const mode = getResolvedLayoutMode();
  if (mode === 'mobile' && state.mobileTab === 'approvals') {
    const fallbackPending = collectPendingApprovals(state);
    renderDecisionInboxView({
      containerEl: refs.sidebarList,
      inboxData: state.inboxData,
      history: historyForInbox(state, tapSession.getWsClient(), 'agy', renderSidebarList),
      fallbackPending,
      loading: state.inboxLoading,
      error: state.inboxError,
      activeFilter: state.inboxFilter,
      isOverlay: false,
      onSelectFilter: (f) => {
        state.inboxFilter = agyInboxFilter.save(f);
        renderSidebarList();
      },
      onRefresh: () => refreshDecisionInbox(),
      onJumpToConversation: (cid, parentCid) => {
        const target = cid && UUID_RE.test(cid) ? cid : parentCid && UUID_RE.test(parentCid) ? parentCid : '';
        if (target) tapSession.selectConversation(target);
      },
      onOpenReceipt: (cid) => {
        if (cid && UUID_RE.test(cid)) viewerCtrl.openReceipt(cid);
      },
      onDismissItem: handleDismissInboxItem,
      onRestoreDismissed: handleRestoreInboxDismissals,
    });
    return;
  }
  renderSidebarListView({
    state,
    refs,
    resolvedLayoutMode: mode,
    unreadIds: new Set(alertManager.getUnreadIds()),
    draftIds: collectEngineDraftIds({ engine: 'agy', activeId: state.selectedId, activeText: state.draftText, activeMedia: state.draftMedia, mediaById: state.draftMediaByCid }),
    onSelectConversation: (cid, opts) => tapSession.selectConversation(cid, opts),
    onToggleCollapsePinned: () => {
      state.pinnedCollapsed = !state.pinnedCollapsed;
      renderSidebarList();
    },
    onToggleCollapseProject: (projKey) => {
      if (!projKey) return;
      state.expandedProjectGroups.delete(projKey);
      const res = applyLocalProjectSidebarToggle({
        projects: state.tapProjects,
        groupKey: projKey,
        targetSet: state.collapsedProjects,
        trackerMap: state.lastDesktopCollapsed,
        pendingMap: state.pendingDesktopCollapsed,
        onPersistSet: (s) => writeStoredJsonSet(STORAGE_KEYS.collapsedProjects, s),
      });
      if (!res) return;
      if (tapSession.getWsClient() && state.wsStatus === 'connected' && canSteer()) {
        agyProjectSyncer.enqueue({
          key: res.meta?.key || res.meta?.id || projKey,
          keys: res.keys,
          field: 'collapsed',
          targetVal: res.nextVal,
          payload: {
            projectKey: res.meta?.key || res.meta?.id || projKey,
            projectName: res.meta?.name || projKey,
            collapsed: res.nextVal,
          },
        });
      }
      renderSidebarList();
    },
    onToggleExpandGroup: (projKey) => {
      const res = applyLocalProjectSidebarToggle({
        projects: state.tapProjects,
        groupKey: projKey,
        targetSet: state.expandedProjectGroups,
        trackerMap: state.lastDesktopExpanded,
        pendingMap: state.pendingDesktopExpanded,
      });
      if (!res) return;
      if (tapSession.getWsClient() && state.wsStatus === 'connected' && canSteer()) {
        agyProjectSyncer.enqueue({
          key: res.meta?.key || res.meta?.id || projKey,
          keys: res.keys,
          field: 'expandedMore',
          targetVal: res.nextVal,
          payload: {
            projectKey: res.meta?.key || res.meta?.id || projKey,
            projectName: res.meta?.name || projKey,
            expandedMore: res.nextVal,
          },
        });
      }
      renderSidebarList();
    },
    onSelectProject: (nextPid) => {
      state.selectedProjectId = nextPid || '';
      renderStudioPanels();
      renderFilterChips();
      renderSidebarList();
    },
    onOpenProjectGit: ({ projectId }) => viewerCtrl.openGit({ projectId }),
    onOpenNewProject: canSteer() ? openProjectCreator : null,
    mobileHistory,
    onToggleProjectPin: (projectId) => {
      toggleProjectPin('agy', state.pinnedProjectIds, projectId);
      renderFilterChips();
      renderStudioPanels();
      renderSidebarList();
    },
    onOpenNewChatInProject: (projectId) => {
      state.newChatOpen = true;
      state.newChatProjectId = projectId || '';
      state.newChatError = '';
      state.newChatTurboConfirmed = Boolean(state.newChatTurboDefault);
      mobileHistory.enterModal();
      renderNewChatOverlay();
    },
    onOpenConvoActions: (convo) => convoActionSheet.open(convo),
  });
}

function renderDetailTimeline() {
  if (isCodex()) return codexCtrl.renderTimeline();
  renderTimelineView({
    state,
    refs: ensureWorkspaceShell(),
    onSelectConversation: (cid, opts) => tapSession.selectConversation(cid, opts),
    onApprove: handleApproveStep,
    onProceedArtifact: handleProceedArtifact,
    onOpenArtifact: (cid, fileName) => viewerCtrl.openArtifacts(cid, fileName),
    onDownloadFile: (href) => handleDownloadFile(state.selectedId || '', href),
    onPreviewFile: (href, label) =>
      viewerCtrl.openFilePreview({ cascadeId: state.selectedId || '', filePath: href, title: label || '' }),
    getCachedImageUrl: (href) => getCachedInlineImageUrl({ cascadeId: state.selectedId || '', filePath: href }),
    resolveImageUrl: tapSession.getWsClient()
      ? (href) => resolveCachedInlineImageUrl({ wsClient: tapSession.getWsClient(), cascadeId: state.selectedId || '', filePath: href })
      : null,
    onOpenGitDiff: ({ cascadeId, projectId }) => viewerCtrl.openGit({ cascadeId, projectId }),
    onLoadOlder: (cid, beforeIdx) => tapSession.handleLoadOlderMessages(cid, beforeIdx),
    loadingOlder: Boolean(state.selectedId && state.loadingOlderCid === state.selectedId),
    onTapConnStatus: toggleMoreMenu,
    onTapProject: (name) => { setActionNotice(name); syncComposerControls(); },
  });
}

function renderWorkspace() {
  ensureWorkspaceShell();
  renderTopStatus();
  renderStudioPanels();
  renderFilterChips();
  renderSidebarList();
  renderDetailTimeline();
  renderDecisionInbox();
}

function render() {
  if (!state.identity) {
    pairView.renderPairingScreen();
  } else {
    renderWorkspace();
  }
}

const codexCtrl = createCodexController({
  state,
  getRefs: () => workspaceRefs,
  getWsClient: () => tapSession.getWsClient(),
  canSteer,
  getLayoutMode: getResolvedLayoutMode,
  applyLayoutAttrs,
  getMobileHistory: () => mobileHistory,
  getViewerCtrl: () => viewerCtrl,
  getConvoActionSheet: () => convoActionSheet,
  createIdempotencyKey,
  setActionNotice,
  renderWorkspace,
  renderMoreMenu,
  onSwitchToAgy: () => tapSession.refreshStudioOverview(state.selectedId),
  onAvailabilityChange: () => {
    if (!workspaceRefs || !state.identity || isCodex()) return;
    renderStudioPanels();
    syncComposerControls();
  },
});

const tapSession = createTapSessionController({
  state,
  alertManager,
  mobileHistory,
  getWorkspaceRefs: () => workspaceRefs,
  getResolvedLayoutMode,
  ensureGlobalUiListeners,
  updateGlobalPreset,
  setActionNotice,
  resetCancelConfirm,
  refreshModels,
  refreshDecisionInbox,
  renderWorkspace,
  renderTopStatus,
  renderStudioPanels,
  renderFilterChips,
  renderSidebarProjectsBar,
  renderSidebarList,
  renderDetailTimeline,
  renderDecisionInbox,
  renderMoreMenu,
  syncComposerControls,
  getActiveEngine: () => state.activeEngine,
  onCodexDelta: (d) => codexCtrl.handleDelta(d),
  onCodexConnected: () => codexCtrl.onConnected(),
  onCodexReconnected: () => codexCtrl.onReconnected?.(),
  onRefreshCodex: () => codexCtrl.refreshAll(),
  onDesktopCollapsedSync: (set) => writeStoredJsonSet(STORAGE_KEYS.collapsedProjects, set),
  onQueuedMessagesChanged: (cid, list) => {
    if (activeAgyQueueModal && activeAgyQueueModal.cid === cid) {
      activeAgyQueueModal.modal.updateItems(list);
    }
  },
});

const agyProjectSyncer = createProjectSidebarSyncer({
  sendFn: (p) => tapSession.getWsClient()?.setProjectSidebarState?.(p) ?? Promise.reject(new Error('ws_not_connected')),
  pendingCollapsed: state.pendingDesktopCollapsed,
  pendingExpanded: state.pendingDesktopExpanded,
  onError: () =>
    setTimeout(() => {
      if (state.wsStatus === 'connected') {
        tapSession
          .getWsClient()
          ?.refreshList?.()
          .then((r) => {
            if (r) {
              tapSession.applyConvoListResult(r);
              renderSidebarList();
            }
          })
          .catch(() => {});
      }
    }, 220),
});

function focusNotificationTarget(rawCid, rawEngine = '') {
  let { engine, id } = parseFocusTarget(rawCid, rawEngine);
  if (!engine && id && !id.startsWith('__')) {
    engine =
      (state.codex?.threads || []).some((t) => t?.id === id) && !(state.conversations || []).some((c) => c?.id === id)
        ? 'codex'
        : 'agy';
  }
  if (engine === 'codex' || (!engine && id.startsWith('__') && isCodex())) return codexCtrl.openFromNotification(id);
  if (engine === 'agy' && isCodex()) codexCtrl.switchEngine('agy');
  if (state.moreMenuOpen || state.inboxOpen || state.viewer.open) {
    state.moreMenuOpen = false;
    state.inboxOpen = false;
    state.viewer.open = false;
    renderMoreMenu();
    renderDecisionInbox();
    viewerCtrl.render();
  }
  if (getResolvedLayoutMode() === 'mobile') state.mobileTab = 'chats';
  return id.startsWith('__') ? tapSession.focusConversationTarget(id) : id ? tapSession.selectConversation(id) : false;
}

async function boot() {
  applyThemePref(state.themePref, state.palettePref);
  applyBrightnessPrefs(state, state.themePref);
  applyLiquidGlassPref(state.liquidGlassPref);
  applyLiquidGlassLevel(state.liquidGlassLevel);
  applyWallpaperPrefs({
    id: state.wallpaperId,
    tone: state.wallpaperTone,
    opacity: state.wallpaperOpacity,
    customUrl: state.wallpaperCustomUrl,
  });
  applyAppearanceTuning({
    projectGapPx: state.projectGapPx,
    wallpaperBlurPx: state.wallpaperBlurPx,
    cardRadiusPx: state.cardRadiusPx,
    surfaceAlpha: state.surfaceAlpha,
  });
  bindLiquidGlassMediaListener(() => {
    applyLiquidGlassPref(state.liquidGlassPref);
    if (state.identity && state.moreMenuOpen) renderMoreMenu();
  });
  window.addEventListener('agy:brightnesschange', () => {
    if (state.identity && state.moreMenuOpen) renderMoreMenu();
  });
  bindViewportHeightSync();
  bindNativeAndroidBridge({
    state,
    canSteer,
    createIdempotencyKey,
    uuidRe: UUID_RE,
    selectConversation: (cid, opts) => tapSession.selectConversation(cid, opts),
    onFocusTarget: (target) => tapSession.focusConversationTarget(target),
    onFocusConversation: (cid, engine) => focusNotificationTarget(cid, engine),
    syncComposerControls,
    setActionNotice,
    isConvoActionOpen: () => convoActionSheet.isOpen(),
    onCloseOverlays: mobileHistory.closeOverlays,
    onCloseModal: mobileHistory.leaveModal,
    hasOpenModal: hasOpenActionModal,
    onNavigateToList: mobileHistory.leaveDetail,
    onNativeResume: () => {
      if (isCodex()) {
        tapSession.getWsClient()?.handleNativeResume?.();
        codexCtrl.handleResume?.();
      } else {
        tapSession.handleNativeResume();
      }
    },
    onNativeNetworkChange: (info) => tapSession.getWsClient()?.handleNetworkChange?.(info),
    onNativeKeepAliveChanged: () => {
      if (state.identity) {
        renderMoreMenu();
        renderTopStatus();
      }
    },
    onNativeThemeChanged: (mode, palette) =>
      applyNativeThemeSync(state, mode, palette, () => {
        applyBrightnessPrefs(state, state.themePref);
        if (state.identity) renderMoreMenu();
      }),
  });
  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    const hadController = Boolean(navigator.serviceWorker.controller);
    if (typeof navigator.serviceWorker.addEventListener === 'function') {
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (!hadController || swReloading) return;
        const hasActiveWork = () =>
          Boolean(
            state.pairingCode ||
              state.pairingBusy ||
              state.sendBusy ||
              (state.draftText && state.draftText.trim()) ||
              (Array.isArray(state.draftMedia) && state.draftMedia.length > 0) ||
              (state.codex?.draftText && state.codex.draftText.trim()) ||
              activeAgyQueueModal ||
              codexCtrl.hasOpenQueueModal?.()
          );
        if (hasActiveWork()) {
          return;
        }
        swReloading = true;
        state.swUpdateAvailable = true;
        setActionNotice('服务已更新，点击立即刷新即可应用最新版', { persist: true });
        if (state.identity && workspaceRefs) {
          renderTopStatus();
        }
      });
    }
    navigator.serviceWorker
      .register('/sw.js', { scope: '/', updateViaCache: 'none' })
      .then((reg) => reg?.update?.().catch(() => {}))
      .catch(() => {});
  }

  if (window.location.search) {
    const searchParams = new URLSearchParams(window.location.search);
    if (searchParams.has('reauth')) {
      searchParams.delete('reauth');
      const nextSearch = searchParams.toString();
      const cleanUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash || ''}`;
      try {
        window.history.replaceState(null, '', cleanUrl);
      } catch {}
    }
  }

  const rawHash = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : window.location.hash;
  const hashParams = new URLSearchParams(rawHash);
  const pairParam = (hashParams.get('pair') || '').trim();
  if (pairParam) {
    state.pairingCode = pairParam;
    try {
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
    } catch {}
  }

  let stored = null;
  try {
    stored = await loadDeviceIdentity();
  } catch (err) {
    state.pairingError = String(err?.message || '初始化本地密钥存储失败');
  }

  if (stored && stored.deviceId && stored.privateKey && !pairParam) {
    state.identity = stored;
    tapSession.startWorkspaceSession();
    return;
  }

  if (stored && pairParam) {
    state.identity = null;
  }

  await pairView.loadHealthForPairing();
}

boot();
