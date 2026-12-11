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
import { createConvoActionHandlers, createConvoActionSheetController } from './convo-actions.mjs';
import { downloadRemoteFile } from './file-transfer.mjs';
import { openNewProjectModal } from './project-modal.mjs';
import { clearDeviceIdentity, loadDeviceIdentity } from './crypto-store.mjs';
import { renderOverviewPanel } from './overview-panel.mjs';
import {
  computeRemoteInboxBadgeCount,
  dismissRemoteInboxItem,
  renderDecisionInboxView,
  restoreRemoteInboxDismissals,
} from './inbox-view.mjs';
import { createPairViewController } from './pair-view.mjs';
import {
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
  applyLiquidGlassLevel,
  applyWallpaperPrefs,
} from './wallpaper.mjs';
import {
  STORAGE_KEYS,
  applyLiquidGlassPref,
  applyNativeThemeSync,
  applyThemePref,
  bindLiquidGlassMediaListener,
  bindNativeAndroidBridge,
  bindViewportHeightSync,
  createAlertManager,
  createMobileHistoryController,
  createNewChatController,
  createOpusGateActions,
  layoutButtonLabel,
  navigateToReauth,
  renderConnectionNoticeBar,
  renderSlashCommandBar,
  saveConversationDraft,
  saveTurboConfirmedCid,
  syncTurboConfirmBar,
  writeStoredJsonSet,
  writeStoredPref,
} from './mobile-enhancements.mjs';
import { createTapSessionController } from './tap-session.mjs';
import { renderDetailTimeline as renderTimelineView } from './timeline-view.mjs';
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
  resolveAppLayoutMode,
} from './app-layout.mjs';

const state = createInitialAppState();

const alertManager = createAlertManager({
  resolveProjectName: (c) => resolveConversationProjectInfo(state, c)?.name || '',
  getSnapshot: (cid) => state.snapshots.get(cid) || null,
  getActiveViewedCid: () => (getResolvedLayoutMode() === 'desktop' || state.mobileView === 'detail' ? state.selectedId || '' : ''),
});

let inboxReqSeq = 0;
let modelReqSeq = 0;
let actionNoticeTimer = null;
let swReloading = false;
let activeProjectModal = null;
let workspaceRefs = null;
let globalListenersBound = false;
let lastResolvedLayoutMode = '';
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
  tapSession.dispose();
  await clearDeviceIdentity().catch(() => {});
  resetAppStateForUnpair(state, { alertManager, resetCancelConfirm, setActionNotice });
  workspaceRefs = null;
  pairView.loadHealthForPairing();
}

const { syncActiveCustomTheme, renderMoreMenu } = createAppAppearanceController({
  state,
  alertManager,
  getWorkspaceRefs: () => workspaceRefs,
  getTapSession: () => tapSession,
  getResolvedLayoutMode,
  applyLayoutAttrs,
  renderFilterChips,
  renderSidebarList,
  renderStudioPanels,
  syncComposerControls: () => syncComposerControls(),
  setActionNotice,
  handleUnpairDevice,
});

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

const handleDownloadFile = (cid, filePath) =>
  downloadRemoteFile({ wsClient: tapSession.getWsClient(), cascadeId: cid || state.selectedId || '', filePath, setActionNotice, setActionError: (msg) => { state.actionError = msg; syncComposerControls(); } });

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
  onEnterModal: () => mobileHistory.enterModal(),
  onLeaveModal: () => mobileHistory.leaveModal({ alreadyClosed: true }),
  onDownloadFile: handleDownloadFile,
  onInsertQuickReply: (text) => {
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
  handleAnnotateConvo,
  handleCopyConvoId,
  handleCopyConvoTranscript,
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
const renderNewChatOverlay = () => newChatCtrl.render();
const mobileHistory = createMobileHistoryController({
  state,
  getLayoutMode: getResolvedLayoutMode,
  hasOpenModal: () => Boolean(activeProjectModal || convoActionSheet.isOpen() || state.viewer.open || state.newChatOpen),
  onNavigateToList: () => {
    state.mobileView = 'list';
    state.moreMenuOpen = state.modelPopoverOpen = state.contextPopoverOpen = false;
    renderMoreMenu();
    applyLayoutAttrs();
    syncComposerControls();
  },
  onNavigateToDetail: (cid) => {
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

function renderStudioPanels() {
  const refs = ensureWorkspaceShell();
  const selectedConvo =
    state.selectedId ? state.conversations.find((c) => c.id === state.selectedId) || null : null;
  const snapshot = state.selectedId ? state.snapshots.get(state.selectedId) || null : null;
  renderOverviewPanel(refs.overviewPane, {
    overview: state.studioOverview,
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
    },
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
    onRemove: (imgId) => {
      state.draftMedia = state.draftMedia.filter((m) => m.id !== imgId);
      state.draftIdempotencyKey = createIdempotencyKey();
      syncComposerControls();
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
  refs.draftInput.disabled = !writable || !online || !hasSelection || state.sendBusy;
  refs.sendBtn.textContent = state.sendBusy ? '发送中…' : '发送';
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
    quota: state.studioOverview?.quota || null,
    footerVis: state.composerFooterVis,
    canWrite: writable,
    online,
    hasSelection,
    sendBusy: state.sendBusy,
    compactBusy: state.compactBusy,
    compactSupported: state.capabilities?.compact !== false,
    mediaCount: state.draftMedia.length,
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

function renderTopStatus() {
  const refs = ensureWorkspaceShell();
  applyLayoutAttrs();

  const wsInfo = normalizeWsStatus(state.wsStatus, state.wsDetail);
  refs.brandDot.setAttribute('data-state', state.wsStatus);
  refs.wsPill.setAttribute('data-tone', wsInfo.tone);
  refs.wsPill.textContent =
    state.wsStatus === 'connected' && state.wsRttMs > 0 ? `${wsInfo.label} · ${state.wsRttMs}ms` : wsInfo.label;

  refs.hostPill.setAttribute('data-tone', state.hostAttached ? 'ok' : 'warn');
  refs.hostPill.setAttribute('data-connected', state.hostAttached && state.wsStatus === 'connected' ? 'true' : 'false');
  refs.hostPill.textContent = state.hostAttached ? 'CDP' : '只读离线';
  refs.hostPill.title = state.hostAttached
    ? `CDP 实时 (${state.source || 'cdp'})`
    : '宿主离线 · 磁盘只读';

  const presetInfo = formatPresetBadge(state.globalPreset);
  const isSafePreset = isSafeNonTurboPreset(state.globalPreset);
  refs.presetPill.setAttribute('data-tone', presetInfo.tone);
  refs.presetPill.setAttribute('data-safe', isSafePreset ? 'true' : 'false');
  refs.presetPill.textContent = Number(state.globalPreset) === 3 ? 'TURBO' : presetInfo.label;
  refs.presetPill.title = `本机权限策略：${presetInfo.label}`;

  const devName = state.identity?.deviceName || '已配对设备';
  const role = state.identity?.role || 'observe';
  refs.devicePill.textContent = `${devName} (${role})`;

  renderConnectionNoticeBar(refs.noticeBar, {
    state,
    alertManager,
    onRepair: () => handleUnpairDevice(),
    onReconnect: () => tapSession.getWsClient()?.reconnectNow?.(),
    onRelogin: () => navigateToReauth(),
  });
  syncComposerControls();
}

function renderFilterChips() {
  renderFilterChipsView({
    state,
    refs: ensureWorkspaceShell(),
    resolvedLayoutMode: getResolvedLayoutMode(),
    unreadIds: new Set(alertManager.getUnreadIds()),
    onSelectFilter: (id) => {
      state.filter = id;
      renderFilterChips();
      renderSidebarList();
    },
    onSelectGroupBy: (id) => {
      state.sidebarGroupBy = id;
      writeStoredPref(STORAGE_KEYS.sidebarGroupBy, id);
      syncActiveCustomTheme();
      renderFilterChips();
      renderSidebarList();
    },
    onToggleSubagents: () => {
      state.includeSubagents = !state.includeSubagents;
      renderFilterChips();
      renderSidebarList();
      const ws = tapSession.getWsClient();
      if (ws) {
        ws.refreshList(state.includeSubagents).then(tapSession.applyConvoListResult).catch(() => {});
      }
    },
    onSelectProject: (nextPid) => {
      state.selectedProjectId = nextPid || '';
      renderStudioPanels();
      renderFilterChips();
      renderSidebarList();
    },
  });
}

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
        fallbackPending,
        loading: state.inboxLoading,
        error: state.inboxError,
        activeFilter: state.inboxFilter,
        isOverlay: true,
        onSelectFilter: (f) => {
          state.inboxFilter = f;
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

function refreshDecisionInbox() {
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
  const refs = ensureWorkspaceShell();
  const mode = getResolvedLayoutMode();
  if (mode === 'mobile' && state.mobileTab === 'approvals') {
    const fallbackPending = collectPendingApprovals(state);
    renderDecisionInboxView({
      containerEl: refs.sidebarList,
      inboxData: state.inboxData,
      fallbackPending,
      loading: state.inboxLoading,
      error: state.inboxError,
      activeFilter: state.inboxFilter,
      isOverlay: false,
      onSelectFilter: (f) => {
        state.inboxFilter = f;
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
    onSelectConversation: (cid, opts) => tapSession.selectConversation(cid, opts),
    onToggleCollapsePinned: () => {
      state.pinnedCollapsed = !state.pinnedCollapsed;
      renderSidebarList();
    },
    onToggleCollapseProject: (projKey) => {
      if (!projKey) return;
      state.expandedProjectGroups.delete(projKey);
      if (state.collapsedProjects.has(projKey)) state.collapsedProjects.delete(projKey);
      else state.collapsedProjects.add(projKey);
      writeStoredJsonSet(STORAGE_KEYS.collapsedProjects, state.collapsedProjects);
      renderSidebarList();
    },
    onExpandProjectGroup: (projKey) => {
      if (!projKey) return;
      state.expandedProjectGroups.add(projKey);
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
  renderTimelineView({
    state,
    refs: ensureWorkspaceShell(),
    onSelectConversation: (cid, opts) => tapSession.selectConversation(cid, opts),
    onApprove: handleApproveStep,
    onOpenArtifact: (cid, fileName) => viewerCtrl.openArtifacts(cid, fileName),
    onDownloadFile: (href) => handleDownloadFile(state.selectedId || '', href),
    onOpenGitDiff: ({ cascadeId, projectId }) => viewerCtrl.openGit({ cascadeId, projectId }),
    onLoadOlder: (cid, beforeIdx) => tapSession.handleLoadOlderMessages(cid, beforeIdx),
    loadingOlder: Boolean(state.selectedId && state.loadingOlderCid === state.selectedId),
    onTapConnStatus: toggleMoreMenu,
  });
}

function renderWorkspace() {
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
});

async function boot() {
  applyThemePref(state.themePref, state.palettePref);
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
  bindViewportHeightSync();
  bindNativeAndroidBridge({
    state,
    canSteer,
    createIdempotencyKey,
    uuidRe: UUID_RE,
    selectConversation: (cid, opts) => tapSession.selectConversation(cid, opts),
    onFocusTarget: (target) => tapSession.focusConversationTarget(target),
    syncComposerControls,
    setActionNotice,
    isConvoActionOpen: () => convoActionSheet.isOpen(),
    onCloseOverlays: mobileHistory.closeOverlays,
    onCloseModal: mobileHistory.leaveModal,
    onNavigateToList: mobileHistory.leaveDetail,
    onNativeResume: () => {
      tapSession.getWsClient()?.handleNativeResume?.();
      if (state.selectedId && (getResolvedLayoutMode() === 'desktop' || state.mobileView === 'detail')) {
        if (alertManager.markRead(state.selectedId) && state.identity) {
          renderTopStatus();
          renderSidebarList();
        }
      }
      if (state.selectedId && state.wsStatus === 'connected') tapSession.scheduleSelectedSnapshotRefresh();
    },
    onNativeNetworkChange: (info) => tapSession.getWsClient()?.handleNetworkChange?.(info),
    onNativeKeepAliveChanged: () => {
      if (state.identity) {
        renderMoreMenu();
        renderTopStatus();
      }
    },
    onNativeThemeChanged: (mode, palette) => applyNativeThemeSync(state, mode, palette, () => state.identity && renderMoreMenu()),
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
              (Array.isArray(state.draftMedia) && state.draftMedia.length > 0)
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
