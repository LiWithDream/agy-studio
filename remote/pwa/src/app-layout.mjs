/**
 * AGY Studio Remote PWA — Responsive Layout Attributes, Keyboard Shortcuts & Shell Event Handlers
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import { autoResizeTextarea, closeAttachPopover } from './composer-bar.mjs';
import {
  STORAGE_KEYS,
  applyThemePref,
  layoutButtonLabel,
  readStoredPref,
  saveConversationDraft,
  saveTurboConfirmedCid,
  writeStoredPref,
} from './mobile-enhancements.mjs';
import {
  DESKTOP_BREAKPOINT_PX,
  PANE_WIDTH_BOUNDS,
  clampPaneWidth,
  getDefaultPaneWidth,
  resolveLayoutMode,
  syncEngineBadgeEl,
} from './ui-helpers.mjs';
import { createIdempotencyKey } from './ws-client.mjs';

const stateMobileHistory = new WeakMap();
const stateConvoActionSheet = new WeakMap();

export function resolveAppLayoutMode(state) {
  const w = typeof window !== 'undefined' ? window.innerWidth : DESKTOP_BREAKPOINT_PX;
  return resolveLayoutMode(state.layoutPref, w);
}

export function flushActiveDraft(state, workspaceRefs = null) {
  if (!state) return false;
  const inputEl = workspaceRefs?.draftInput || null;
  const liveVal = inputEl && typeof inputEl.value === 'string' ? inputEl.value : null;
  if (state.activeEngine === 'codex') {
    const tid = String(state.codex?.selectedThreadId || '').trim();
    if (!tid) return false;
    if (liveVal !== null && state.codex && state.codex.draftText !== liveVal) {
      state.codex.draftText = liveVal;
    }
    saveConversationDraft(`codex:${tid}`, state.codex?.draftText || '');
    return true;
  }
  const cid = String(state.selectedId || '').trim();
  if (!cid) return false;
  if (liveVal !== null && state.draftText !== liveVal) {
    state.draftText = liveVal;
  }
  saveConversationDraft(cid, state.draftText || '');
  return true;
}

function syncPaneAriaValues(workspaceRefs, sbRes, ovRes) {
  if (!workspaceRefs) return;
  if (workspaceRefs.sidebarResizer) {
    workspaceRefs.sidebarResizer.setAttribute('aria-valuemin', String(sbRes.min));
    workspaceRefs.sidebarResizer.setAttribute('aria-valuemax', String(sbRes.max));
    workspaceRefs.sidebarResizer.setAttribute('aria-valuenow', String(sbRes.value));
  }
  if (workspaceRefs.overviewResizer) {
    workspaceRefs.overviewResizer.setAttribute('aria-valuemin', String(ovRes.min));
    workspaceRefs.overviewResizer.setAttribute('aria-valuemax', String(ovRes.max));
    workspaceRefs.overviewResizer.setAttribute('aria-valuenow', String(ovRes.value));
  }
}

export function applyLayoutAttrsToDom({ rootEl, state, workspaceRefs, renderMoreMenu }) {
  if (!rootEl) return '';
  applyThemePref(state.themePref, state.palettePref);
  const resolvedMode = resolveAppLayoutMode(state);
  const vw = typeof window !== 'undefined' ? Number(window.innerWidth || DESKTOP_BREAKPOINT_PX) : DESKTOP_BREAKPOINT_PX;
  rootEl.setAttribute('data-layout-mode', resolvedMode);
  rootEl.setAttribute('data-engine', state.activeEngine || 'agy');
  rootEl.setAttribute('data-mobile-view', state.mobileView);
  rootEl.setAttribute('data-mobile-tab', state.mobileTab);
  rootEl.setAttribute('data-sidebar-collapsed', state.sidebarCollapsed ? 'true' : 'false');
  rootEl.setAttribute('data-overview-collapsed', state.overviewCollapsed ? 'true' : 'false');

  const rawSb = Number(readStoredPref(STORAGE_KEYS.sidebarWidth, ''));
  const rawOv = Number(readStoredPref(STORAGE_KEYS.overviewWidth, ''));
  const hasStoredSb = Number.isFinite(rawSb) && rawSb >= PANE_WIDTH_BOUNDS.sidebar.min;
  const hasStoredOv = Number.isFinite(rawOv) && rawOv >= PANE_WIDTH_BOUNDS.overview.min;
  const defSb = getDefaultPaneWidth('sidebar', vw);
  const defOv = getDefaultPaneWidth('overview', vw);
  const initOv = hasStoredOv ? Math.min(PANE_WIDTH_BOUNDS.overview.max, Math.round(rawOv)) : defOv;
  const sbRes = clampPaneWidth('sidebar', hasStoredSb ? rawSb : defSb, {
    viewportWidth: vw,
    otherPaneWidth: state.overviewCollapsed ? 0 : initOv,
    otherCollapsed: state.overviewCollapsed,
  });
  const ovRes = clampPaneWidth('overview', hasStoredOv ? rawOv : defOv, {
    viewportWidth: vw,
    otherPaneWidth: state.sidebarCollapsed ? 0 : sbRes.value,
    otherCollapsed: state.sidebarCollapsed,
  });

  if (rootEl.style?.setProperty) {
    if (resolvedMode === 'desktop' && (hasStoredSb || sbRes.value < defSb)) {
      rootEl.style.setProperty('--rc-sidebar-w', `${sbRes.value}px`);
    } else {
      rootEl.style.removeProperty('--rc-sidebar-w');
    }
    if (resolvedMode === 'desktop' && (hasStoredOv || ovRes.value < defOv)) {
      rootEl.style.setProperty('--rc-overview-w', `${ovRes.value}px`);
    } else {
      rootEl.style.removeProperty('--rc-overview-w');
    }
  }
  syncPaneAriaValues(workspaceRefs, sbRes, ovRes);

  if (workspaceRefs && rootEl.contains(workspaceRefs.topbar)) {
    const eng = state.activeEngine === 'codex' ? 'codex' : 'agy';
    for (const b of [workspaceRefs.engineBadge, workspaceRefs.detailEngineBadge]) syncEngineBadgeEl(b, eng, state.codex?.cdpAvailability === 'ready');
    workspaceRefs.layoutModeBtn.textContent = layoutButtonLabel(state.layoutPref);
    workspaceRefs.sidebarToggleBtn.setAttribute('aria-pressed', state.sidebarCollapsed ? 'false' : 'true');
    workspaceRefs.overviewToggleBtn.setAttribute('aria-pressed', state.overviewCollapsed ? 'false' : 'true');
    workspaceRefs.navChatsBtn.setAttribute('aria-pressed', state.mobileTab === 'chats' ? 'true' : 'false');
    workspaceRefs.navApprovalsBtn.setAttribute('aria-pressed', state.mobileTab === 'approvals' ? 'true' : 'false');
    workspaceRefs.navOverviewBtn.setAttribute('aria-pressed', state.mobileTab === 'overview' ? 'true' : 'false');
    if (eng !== 'codex') {
      workspaceRefs.draftInput.placeholder =
        resolvedMode === 'mobile'
          ? '输入指令…'
          : vw <= 1260
            ? '输入指令继续当前会话（⌘/Ctrl+Enter 发送，支持粘贴截图）…'
            : '输入指令继续当前会话（Ctrl/Cmd + Enter 发送，可 Ctrl/Cmd+V 粘贴截图）…';
    }
    workspaceRefs.searchInput.placeholder =
      resolvedMode === 'mobile' ? '搜索会话 / ID…' : '搜索会话 (⌘K) / ID…';
    renderMoreMenu();
  }
  return resolvedMode;
}

export function bindGlobalUiListeners({
  rootEl,
  state,
  getWorkspaceRefs,
  getLastLayoutMode,
  applyLayoutAttrs,
  renderFilterChips,
  renderSidebarList,
  renderDecisionInbox,
  renderMoreMenu,
  renderNewChatOverlay,
  viewerCtrl,
  syncComposerControls,
  refreshDecisionInbox,
  mobileHistory = null,
  convoActionSheet = null,
}) {
  if (typeof window === 'undefined') return;
  if (state && mobileHistory) stateMobileHistory.set(state, mobileHistory);
  if (state && convoActionSheet) stateConvoActionSheet.set(state, convoActionSheet);
  if (typeof window !== 'undefined') {
    const flushNow = () => flushActiveDraft(state, getWorkspaceRefs());
    window.addEventListener('pagehide', flushNow);
    window.addEventListener('beforeunload', flushNow);
    window.addEventListener('blur', flushNow);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') flushNow();
      });
    }
  }
  let resizeRaf = 0;
  window.addEventListener('resize', () => {
    if (resizeRaf) return;
    resizeRaf = window.requestAnimationFrame(() => {
      resizeRaf = 0;
      const prevMode = getLastLayoutMode();
      const nextMode = resolveAppLayoutMode(state);
      applyLayoutAttrs();
      if (state.identity && prevMode && prevMode !== nextMode) {
        renderFilterChips();
        renderSidebarList();
        renderDecisionInbox();
      }
    });
  });
  window.addEventListener('keydown', (ev) => {
    if (ev.isComposing || ev.keyCode === 229) return;
    const workspaceRefs = getWorkspaceRefs();
    const attachOpen = Boolean(workspaceRefs?.attachPopover?.dataset?.open === 'true');
    const sheetCtrl = convoActionSheet || stateConvoActionSheet.get(state) || null;
    const convoSheetOpen = Boolean(sheetCtrl?.isOpen?.());
    if (
      ev.key === 'Escape' &&
      (attachOpen ||
        convoSheetOpen ||
        state.modelPopoverOpen ||
        state.contextPopoverOpen ||
        state.moreMenuOpen ||
        state.newChatOpen ||
        state.viewer?.open ||
        state.inboxOpen)
    ) {
      const mh = mobileHistory || stateMobileHistory.get(state) || null;
      const hadPopovers = Boolean(state.modelPopoverOpen || state.contextPopoverOpen);
      const hadMoreMenu = Boolean(state.moreMenuOpen);
      const hadInbox = Boolean(state.inboxOpen);
      const hadViewer = Boolean(state.viewer?.open);
      const hadNewChat = Boolean(state.newChatOpen && !state.newChatBusy);

      if (attachOpen) {
        closeAttachPopover(workspaceRefs, { restoreFocus: true });
      }
      if (hadPopovers) {
        state.modelPopoverOpen = false;
        state.contextPopoverOpen = false;
        syncComposerControls?.();
      }
      if (hadMoreMenu) {
        state.moreMenuOpen = false;
        renderMoreMenu?.();
      }
      if (hadInbox) {
        state.inboxOpen = false;
        renderDecisionInbox?.();
      }

      const isMobileModal =
        resolveAppLayoutMode(state) === 'mobile' && window.history?.state?.rcView === 'modal';
      const popHistory = () => {
        if (!isMobileModal) return;
        try { window.history.back(); } catch {}
      };
      if (convoSheetOpen) {
        sheetCtrl.close();
      } else if (hadViewer) {
        if (typeof viewerCtrl?.close === 'function') viewerCtrl.close();
        else {
          state.viewer.open = false;
          viewerCtrl?.render?.();
          if (typeof mh?.leaveModal === 'function') mh.leaveModal();
          else popHistory();
        }
      } else if (hadNewChat) {
        if (typeof mh?.leaveModal === 'function') {
          mh.leaveModal();
          if (!isMobileModal && state.newChatOpen) {
            state.newChatOpen = false;
            state.newChatError = '';
            renderNewChatOverlay?.();
          }
        } else {
          state.newChatOpen = false;
          state.newChatError = '';
          renderNewChatOverlay?.();
          popHistory();
        }
      }
      return;
    }
    if (!(ev.metaKey || ev.ctrlKey) || ev.altKey) return;
    if (!state.identity || !workspaceRefs || !rootEl?.contains(workspaceRefs.topbar)) return;
    const key = String(ev.key || '').toLowerCase();
    if (key === 'j' && !ev.shiftKey) {
      ev.preventDefault();
      if (resolveAppLayoutMode(state) === 'mobile') {
        state.mobileTab = 'approvals';
        state.mobileView = 'list';
        applyLayoutAttrs();
        renderSidebarList();
        refreshDecisionInbox();
      } else {
        state.inboxOpen = !state.inboxOpen;
        renderDecisionInbox();
        if (state.inboxOpen) refreshDecisionInbox();
      }
      return;
    }
    if (key === 'k') {
      ev.preventDefault();
      if (resolveAppLayoutMode(state) === 'desktop' && state.sidebarCollapsed) {
        state.sidebarCollapsed = false;
        writeStoredPref(STORAGE_KEYS.sidebarCollapsed, 'false');
        applyLayoutAttrs();
      } else if (resolveAppLayoutMode(state) === 'mobile') {
        state.mobileTab = 'chats';
        state.mobileView = 'list';
        applyLayoutAttrs();
        renderSidebarList();
      }
      workspaceRefs.searchInput?.focus();
    } else if (key === 'b' && !ev.shiftKey) {
      if (resolveAppLayoutMode(state) !== 'desktop') return;
      ev.preventDefault();
      state.sidebarCollapsed = !state.sidebarCollapsed;
      writeStoredPref(STORAGE_KEYS.sidebarCollapsed, state.sidebarCollapsed ? 'true' : 'false');
      applyLayoutAttrs();
    } else if (ev.key === '.' && !ev.shiftKey) {
      if (resolveAppLayoutMode(state) !== 'desktop') return;
      ev.preventDefault();
      state.overviewCollapsed = !state.overviewCollapsed;
      writeStoredPref(STORAGE_KEYS.overviewCollapsed, state.overviewCollapsed ? 'true' : 'false');
      applyLayoutAttrs();
    }
  });
  if (typeof document !== 'undefined') {
    document.addEventListener('click', (ev) => {
      const workspaceRefs = getWorkspaceRefs();
      const path = typeof ev.composedPath === 'function' ? ev.composedPath() : [];
      if (state.moreMenuOpen && workspaceRefs?.moreMenu) {
        const targetDetached = Boolean(ev.target && ev.target.isConnected === false);
        const insideMenu =
          targetDetached ||
          path.includes(workspaceRefs.moreMenu) ||
          path.some((n) => n?.classList?.contains?.('rc-more-sheet')) ||
          workspaceRefs.moreMenu.contains(ev.target);
        if (!insideMenu) {
          state.moreMenuOpen = false;
          renderMoreMenu();
        }
      }
      if ((!state.modelPopoverOpen && !state.contextPopoverOpen) || !workspaceRefs?.composerCard) return;
      if (path.includes(workspaceRefs.composerCard) || workspaceRefs.composerCard.contains(ev.target)) {
        return;
      }
      state.modelPopoverOpen = false;
      state.contextPopoverOpen = false;
      syncComposerControls();
    });
  }
}

export function buildWorkspaceShellHandlers({
  rootEl,
  state,
  getWorkspaceRefs,
  getTapSession,
  getCodexCtrl = null,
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
  onMobileTabChanged = null,
}) {
  if (state && mobileHistory) stateMobileHistory.set(state, mobileHistory);
  if (state && convoActionSheet) stateConvoActionSheet.set(state, convoActionSheet);
  const isCodex = () => state.activeEngine === 'codex';
  return {
    onToggleSidebar: () => {
      state.sidebarCollapsed = !state.sidebarCollapsed;
      writeStoredPref(STORAGE_KEYS.sidebarCollapsed, state.sidebarCollapsed ? 'true' : 'false');
      applyLayoutAttrs();
    },
    onCycleLayoutMode: () => {
      const order = ['auto', 'desktop', 'mobile'];
      const next = order[(order.indexOf(state.layoutPref) + 1) % order.length];
      state.layoutPref = next;
      writeStoredPref(STORAGE_KEYS.layoutPref, next);
      syncActiveCustomTheme();
      applyLayoutAttrs();
      renderSidebarList();
    },
    onToggleOverview: () => {
      state.overviewCollapsed = !state.overviewCollapsed;
      writeStoredPref(STORAGE_KEYS.overviewCollapsed, state.overviewCollapsed ? 'true' : 'false');
      applyLayoutAttrs();
      if (!state.overviewCollapsed) {
        if (isCodex()) getCodexCtrl?.()?.refreshOverview?.();
        else getTapSession().refreshStudioOverview(state.selectedId, { force: true });
      }
    },
    onToggleInbox: () => {
      state.inboxOpen = !state.inboxOpen;
      renderDecisionInbox();
      if (state.inboxOpen) refreshDecisionInbox();
    },
    onResizePane: (kind, widthPx, { commit = false } = {}) => {
      const workspaceRefs = getWorkspaceRefs();
      const cssVar = kind === 'sidebar' ? '--rc-sidebar-w' : '--rc-overview-w';
      const storeKey = kind === 'sidebar' ? STORAGE_KEYS.sidebarWidth : STORAGE_KEYS.overviewWidth;
      const vw = typeof window !== 'undefined' ? Number(window.innerWidth || DESKTOP_BREAKPOINT_PX) : DESKTOP_BREAKPOINT_PX;
      if (widthPx === null) {
        rootEl?.style?.removeProperty?.(cssVar);
        if (commit) {
          writeStoredPref(storeKey, '');
          applyLayoutAttrs();
        }
        return;
      }
      const otherPane = kind === 'sidebar' ? workspaceRefs?.overviewPane : workspaceRefs?.sidebar;
      const otherCollapsed = kind === 'sidebar' ? state.overviewCollapsed : state.sidebarCollapsed;
      const clamped = clampPaneWidth(kind, widthPx, {
        viewportWidth: vw,
        otherPaneWidth: otherCollapsed ? 0 : Math.round(otherPane?.getBoundingClientRect?.().width || 0),
        otherCollapsed,
      });
      rootEl?.style?.setProperty?.(cssVar, `${clamped.value}px`);
      const resizerEl = kind === 'sidebar' ? workspaceRefs?.sidebarResizer : workspaceRefs?.overviewResizer;
      resizerEl?.setAttribute('aria-valuemax', String(clamped.max));
      resizerEl?.setAttribute('aria-valuenow', String(clamped.value));
      if (commit) writeStoredPref(storeKey, String(clamped.value));
    },
    onRefreshAll: async () => {
      const ok = await getTapSession().refreshAllData({ manual: true });
      if (ok) setActionNotice(state.wsStatus === 'connected' ? '已刷新最新状态' : '正在尝试重连…');
    },
    onUnpair: () => handleUnpairDevice(),
    onToggleMoreMenu: toggleMoreMenu,
    onToggleEngine: () => getCodexCtrl?.()?.switchEngine?.(state.activeEngine === 'codex' ? 'agy' : 'codex'),
    onSearchInput: (q) => {
      if (isCodex()) return getCodexCtrl?.()?.setSearchQuery?.(q);
      state.searchQuery = q;
      renderSidebarList();
    },
    onOpenNewChat: () => {
      if (isCodex()) return getCodexCtrl?.()?.openNewChat?.();
      state.newChatOpen = true;
      state.newChatProjectId = state.selectedProjectId || '';
      state.newChatError = '';
      state.newChatTurboConfirmed = Boolean(state.newChatTurboDefault);
      mobileHistory.enterModal();
      renderNewChatOverlay();
    },
    onBackToList: () => mobileHistory.leaveDetail(),
    onOpenArtifacts: () =>
      isCodex() ? viewerCtrl.openArtifacts(state.codex?.selectedThreadId || '') : viewerCtrl.openArtifacts(state.selectedId || ''),
    onOpenGitDiff: () =>
      isCodex()
        ? viewerCtrl.openGit({ threadId: state.codex?.selectedThreadId || '' })
        : viewerCtrl.openGit({ cascadeId: state.selectedId || '' }),
    onOpenReceipt: () => viewerCtrl.openReceipt(state.selectedId || ''),
    onRefreshSelectedSnapshot: () => {
      if (isCodex()) return getCodexCtrl?.()?.refreshSnapshot?.(state.codex?.selectedThreadId);
      if (state.selectedId) {
        getTapSession().fetchAndRenderSnapshot(state.selectedId);
        getTapSession().refreshStudioOverview(state.selectedId);
      }
    },
    onOpenSelectedConvoActions: () => {
      if (isCodex()) {
        if (state.codex?.selectedThreadId) convoActionSheet.open(state.codex.selectedThreadId);
        return;
      }
      if (state.selectedId) convoActionSheet.open(state.selectedId);
    },
    onDismissActionBanner: () => {
      if (isCodex() && getCodexCtrl?.()?.hasPendingGuard?.()) return;
      state.actionError = '';
      setActionNotice('');
      syncComposerControls();
    },
    onToggleTurboWrite: (checked) => {
      state.turboWriteConfirmed = Boolean(checked);
      if (state.selectedId) {
        if (state.turboWriteConfirmed) state.turboConfirmedCids.add(state.selectedId);
        else state.turboConfirmedCids.delete(state.selectedId);
        saveTurboConfirmedCid(state.identity, state.selectedId, state.turboWriteConfirmed);
      }
      syncComposerControls();
    },
    onDraftInput: (val, target) => {
      if (isCodex()) return getCodexCtrl?.()?.handleDraftInput?.(val, target);
      const prevHas = Boolean(String(state.draftText || '').trim()) || (Array.isArray(state.draftMedia) && state.draftMedia.length > 0);
      state.draftText = val;
      if (state.selectedId) saveConversationDraft(state.selectedId, state.draftText);
      const nextHas = Boolean(String(state.draftText || '').trim()) || (Array.isArray(state.draftMedia) && state.draftMedia.length > 0);
      state.draftIdempotencyKey = createIdempotencyKey();
      state.actionError = '';
      autoResizeTextarea(target);
      syncComposerControls();
      if (prevHas !== nextHas) renderSidebarList();
    },
    onDraftBlur: (val) => {
      if (typeof val === 'string') {
        if (isCodex()) {
          const tid = String(state.codex?.selectedThreadId || '').trim();
          if (tid) {
            if (state.codex) state.codex.draftText = val;
            saveConversationDraft(`codex:${tid}`, val);
          }
        } else if (state.selectedId) {
          state.draftText = val;
          saveConversationDraft(state.selectedId, val);
        }
      } else {
        flushActiveDraft(state, getWorkspaceRefs());
      }
    },
    onSendDraft: () => handleSendDraft(),
    onAttachImageFiles: (files) => attachImageFiles(files),
    onCancelConvo: () => handleCancelConvo(),
    onSwitchMobileTab: (tab) => {
      flushActiveDraft(state, getWorkspaceRefs());
      state.mobileTab = tab;
      state.mobileView = 'list';
      applyLayoutAttrs();
      renderSidebarList();
      if (typeof onMobileTabChanged === 'function') {
        onMobileTabChanged(tab);
        return;
      }
      if (tab === 'approvals') {
        refreshDecisionInbox();
      } else if (tab === 'overview') {
        renderStudioPanels();
      }
    },
  };
}
