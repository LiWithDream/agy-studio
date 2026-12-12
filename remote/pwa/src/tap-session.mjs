import { invalidateHistory } from './inbox-history.mjs';
/**
 * AGY Studio Remote PWA — WebSocket Tap Delta & Workspace Session Controller
 * Pure logic controller; avoids any HTML injection or DOM globals beyond injected refs/callbacks.
 */
import { saveDeviceIdentity } from './crypto-store.mjs';
import {
  loadConversationDraft,
  loadNewChatTurboDefault,
  loadTurboConfirmedCids,
  mergeStepsByIdx,
  resolveKeepAliveFocusTarget,
  saveConversationDraft,
  syncNativeWatcherBinding,
  triggerGuardedAuthReload,
} from './mobile-enhancements.mjs';
import { reconcileDesktopSidebarState } from './sidebar-view.mjs';
import { UUID_RE, isRunningStatus, mergeSummariesDelta, normalizeMaxAttachments, reconcilePreservedOlderSteps } from './ui-helpers.mjs';
import { createIdempotencyKey, createRemoteWsClient } from './ws-client.mjs';

function toFiniteNonNegInt(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

export function getSnapshotTotalSteps(snap) {
  if (!snap || typeof snap !== 'object') return 0;
  if (Number.isInteger(snap.totalSteps) && snap.totalSteps >= 0) return snap.totalSteps;
  if (Number.isInteger(snap.lastStepIdx) && snap.lastStepIdx >= 0) return snap.lastStepIdx + 1;
  const steps = Array.isArray(snap.steps) ? snap.steps : [];
  if (steps.length === 0) return 0;
  let maxIdx = -1;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const idx = steps[i]?.idx;
    if (Number.isInteger(idx) && idx > maxIdx) maxIdx = idx;
  }
  return maxIdx >= 0 ? Math.max(steps.length, maxIdx + 1) : steps.length;
}

export function getSnapshotLastStepIdx(snap) {
  if (!snap || typeof snap !== 'object') return -1;
  if (Number.isInteger(snap.lastStepIdx) && snap.lastStepIdx >= 0) return snap.lastStepIdx;
  if (Number.isInteger(snap.totalSteps) && snap.totalSteps > 0) return snap.totalSteps - 1;
  const steps = Array.isArray(snap.steps) ? snap.steps : [];
  let maxIdx = -1;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const idx = steps[i]?.idx;
    if (Number.isInteger(idx) && idx > maxIdx) maxIdx = idx;
  }
  return maxIdx;
}

export function createTapSessionController({
  state,
  alertManager,
  mobileHistory,
  getWorkspaceRefs,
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
  getActiveEngine = null,
  onCodexDelta = null,
  onCodexConnected = null,
  onCodexReconnected = null,
  onRefreshCodex = null,
  onDesktopCollapsedSync = null,
  onQueuedMessagesChanged = null,
}) {
  let wsClient = null;
  let studioOverviewSeq = 0;
  let lastOverviewRefreshAt = 0;
  let lastBgInboxRefreshAt = 0;
  let studioOverviewRetryTimer = null;
  let selectionGeneration = 0;
  let maxObservedConnGen = 0;
  let activeDesiredCid = '';
  let streamRenderRafId = 0;
  let streamRenderScheduled = false;
  const acceptedHeadSerialByCid = new Map();
  const headRefreshByCid = new Map();

  function getCurrentConnectionGeneration() {
    const gen = wsClient?.getStats?.()?.connectionGeneration;
    return Number.isInteger(gen) ? gen : null;
  }

  function cancelScheduledStreamRender() {
    if (streamRenderRafId && typeof cancelAnimationFrame === 'function') {
      try {
        cancelAnimationFrame(streamRenderRafId);
      } catch {}
    }
    streamRenderRafId = 0;
    streamRenderScheduled = false;
  }

  function scheduleStreamTimelineRender() {
    if (typeof requestAnimationFrame === 'function') {
      if (streamRenderScheduled) return;
      streamRenderScheduled = true;
      streamRenderRafId = requestAnimationFrame(() => {
        streamRenderRafId = 0;
        streamRenderScheduled = false;
        renderDetailTimeline();
      });
      return;
    }
    renderDetailTimeline();
  }

  function getHeadRefreshEntry(cid) {
    let entry = headRefreshByCid.get(cid);
    if (!entry) {
      entry = {
        inFlight: null,
        inFlightConnGen: null,
        inFlightSelGen: 0,
        externalInFlightConnGen: null,
        externalInFlightSelGen: 0,
        dirty: false,
        dirtyMinTotalSteps: 0,
        dirtyUncovered: false,
        dirtyForceOverview: false,
        dirtyLimit: 60,
        timer: null,
        hasPendingHint: false,
        pendingMinTotalSteps: 0,
        pendingUncovered: false,
        pendingForceOverview: false,
      };
      headRefreshByCid.set(cid, entry);
    }
    return entry;
  }

  function clearHeadTimer(entry) {
    if (entry?.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  }

  function clearHeadDirty(entry) {
    if (!entry) return;
    entry.dirty = false;
    entry.dirtyMinTotalSteps = 0;
    entry.dirtyUncovered = false;
    entry.dirtyForceOverview = false;
    entry.dirtyLimit = 60;
  }

  function clearHeadPending(entry) {
    if (!entry) return;
    entry.hasPendingHint = false;
    entry.pendingMinTotalSteps = 0;
    entry.pendingUncovered = false;
    entry.pendingForceOverview = false;
  }

  function clearAllHeadRefreshes() {
    for (const entry of headRefreshByCid.values()) {
      clearHeadTimer(entry);
    }
    headRefreshByCid.clear();
  }

  function clearExternalInFlight(cid, { connGen = getCurrentConnectionGeneration(), selGen = selectionGeneration } = {}) {
    if (!cid) return false;
    const entry = headRefreshByCid.get(cid);
    if (!entry || entry.externalInFlightConnGen === null) return false;
    const connMatches = connGen === null || entry.externalInFlightConnGen <= connGen;
    const selMatches = !Number.isInteger(selGen) || entry.externalInFlightSelGen <= selGen;
    if (!connMatches || !selMatches) return false;
    entry.externalInFlightConnGen = null;
    entry.externalInFlightSelGen = 0;
    return true;
  }

  function isHeadRefreshActive(entry, connGen, selGen) {
    if (!entry) return false;
    if (entry.inFlight) {
      const sameSel = entry.inFlightSelGen === selGen;
      const sameConn = connGen === null || entry.inFlightConnGen === null || entry.inFlightConnGen === connGen;
      if (sameSel && sameConn) return true;
    }
    if (entry.externalInFlightConnGen !== null) {
      const sameSel = entry.externalInFlightSelGen === selGen;
      const sameConn = connGen === null || entry.externalInFlightConnGen === connGen;
      if (sameSel && sameConn) return true;
    }
    return false;
  }

  function markHeadDirty(entry, { minTotalSteps = 0, uncovered = false, forceOverview = false, limit = 60 } = {}) {
    entry.dirty = true;
    if (minTotalSteps > entry.dirtyMinTotalSteps) entry.dirtyMinTotalSteps = minTotalSteps;
    if (uncovered) entry.dirtyUncovered = true;
    if (forceOverview) entry.dirtyForceOverview = true;
    if (limit > entry.dirtyLimit) entry.dirtyLimit = limit;
  }

  function doesSnapCoverDirty(entry, snap) {
    if (!entry.dirty) return true;
    if (entry.dirtyUncovered) return false;
    if (!snap || typeof snap !== 'object') return false;
    if (entry.dirtyMinTotalSteps > 0) {
      return getSnapshotTotalSteps(snap) >= entry.dirtyMinTotalSteps;
    }
    return true;
  }

  function noteSelectedSnapshotInvalidation(cid, { minTotalSteps = 0, uncovered = false } = {}) {
    if (!cid) return;
    const entry = getHeadRefreshEntry(cid);
    entry.hasPendingHint = true;
    if (minTotalSteps > entry.pendingMinTotalSteps) entry.pendingMinTotalSteps = minTotalSteps;
    if (uncovered) entry.pendingUncovered = true;
  }

  function maybeRunTrailingHeadRefresh(cid, entry, completedSnap, { connGen, selGen }) {
    if (!entry || !entry.dirty) return;
    const covered = doesSnapCoverDirty(entry, completedSnap);
    const forceOv = entry.dirtyForceOverview;
    const limit = entry.dirtyLimit || 60;
    clearHeadDirty(entry);
    if (covered) return;
    if (!wsClient || state.selectedId !== cid || selGen !== selectionGeneration) return;
    const liveConnGen = getCurrentConnectionGeneration();
    if (connGen !== null && liveConnGen !== null && liveConnGen !== connGen) return;
    runCoalescedHeadRefresh(cid, {
      limit,
      forceOverview: forceOv,
      refreshOverview: forceOv,
      showLoading: false,
      coalesce: true,
    });
  }

  let overviewSpinTimer = null;
  const lastReadSyncAtByCid = new Map();

  function isViewingConversation(cid) {
    if (!cid || getActiveEngine?.() === 'codex') return false;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
    const isDetailOpen = getResolvedLayoutMode() === 'desktop' || state.mobileView === 'detail';
    return Boolean(isDetailOpen && state.selectedId === cid);
  }

  function isOverviewVisible() {
    if (getActiveEngine?.() === 'codex') return false;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
    if (getResolvedLayoutMode() === 'desktop') return !state.overviewCollapsed;
    return state.mobileView === 'list' && state.mobileTab === 'overview';
  }

  function markConversationRead(cascadeId, { syncServer = true } = {}) {
    const cid = String(cascadeId || '').trim();
    if (!cid) return false;
    let chg = Boolean(alertManager.markRead(cid));
    const cur = Array.isArray(state.conversations) ? state.conversations.find((c) => c && c.id === cid) : null;
    if (cur?.unread) {
      cur.unread = false;
      chg = true;
    }
    if (
      syncServer &&
      wsClient &&
      state.wsStatus === 'connected' &&
      state.hostAttached &&
      state.identity?.role !== 'observe' &&
      UUID_RE.test(cid) &&
      typeof wsClient.annotateConversation === 'function'
    ) {
      const nowMs = Date.now();
      const prevAt = lastReadSyncAtByCid.get(cid) || 0;
      if (chg || nowMs - prevAt >= 1500) {
        lastReadSyncAtByCid.set(cid, nowMs);
        wsClient.annotateConversation(cid, { unread: false }).catch(() => {});
      }
    }
    return chg;
  }

  function clearStudioOverviewRetry() {
    if (studioOverviewRetryTimer) {
      clearTimeout(studioOverviewRetryTimer);
      studioOverviewRetryTimer = null;
    }
  }

  function dispose() {
    clearStudioOverviewRetry();
    cancelScheduledStreamRender();
    clearAllHeadRefreshes();
    if (overviewSpinTimer) {
      clearTimeout(overviewSpinTimer);
      overviewSpinTimer = null;
    }
    state.overviewRefreshing = false;
    studioOverviewSeq += 1;
    selectionGeneration += 1;
    maxObservedConnGen = 0;
    activeDesiredCid = '';
    acceptedHeadSerialByCid.clear();
    if (wsClient) {
      wsClient.dispose();
      wsClient = null;
    }
  }

  function syncDesktopSidebarMeta(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (payload.sidebarCap && typeof payload.sidebarCap === 'object') {
      state.tapSidebarCap = payload.sidebarCap;
      state.sidebarCap = payload.sidebarCap;
    }
    if (Array.isArray(payload.projects) && payload.projects.length > 0) {
      state.tapProjects = payload.projects;
      state.lastDesktopCollapsed ??= new Map();
      state.lastDesktopExpanded ??= new Map();
      state.collapsedProjects ??= new Set();
      state.expandedProjectGroups ??= new Set();
      const res = reconcileDesktopSidebarState({
        projects: payload.projects,
        collapsedSet: state.collapsedProjects,
        expandedSet: state.expandedProjectGroups,
        lastDesktopCollapsed: state.lastDesktopCollapsed,
        lastDesktopExpanded: state.lastDesktopExpanded,
      });
      if (res.collapsedChanged) onDesktopCollapsedSync?.(state.collapsedProjects);
    }
  }

  function applyConvoListResult(result) {
    if (!result || typeof result !== 'object') return;
    if (result.source) state.source = result.source;
    if (result.globalPreset !== undefined) updateGlobalPreset(result.globalPreset);
    syncDesktopSidebarMeta(result);
    if (typeof result.projectSortMode === 'string' && result.projectSortMode) {
      state.tapProjectSortMode = result.projectSortMode;
    }
    if (Array.isArray(result.conversations)) {
      state.conversations = result.conversations;
      if (state.selectedId && isViewingConversation(state.selectedId)) {
        const curSel = state.conversations.find((c) => c && c.id === state.selectedId);
        if (curSel?.unread) markConversationRead(state.selectedId);
      }
      alertManager.observeConversations(state.conversations);
      if (state.pendingFocusTarget && result.conversations.length > 0) {
        const target = state.pendingFocusTarget;
        state.pendingFocusTarget = '';
        if (focusConversationTarget(target)) return;
      }
      if (getActiveEngine?.() !== 'codex' && !state.selectedId && result.conversations.length > 0 && getResolvedLayoutMode() === 'desktop') {
        const firstTop = result.conversations.find((c) => !c.parentConversationId) || result.conversations[0];
        if (firstTop && UUID_RE.test(firstTop.id)) {
          selectConversation(firstTop.id);
          return;
        }
      }
    }
    renderWorkspace();
  }

  function refreshStudioOverview(cascadeId = state.selectedId, { force = false, manual = false } = {}) {
    if (!wsClient) return;
    const startedAt = Date.now();
    lastOverviewRefreshAt = startedAt;
    const reqSeq = ++studioOverviewSeq;
    const reqCid = cascadeId || '';
    if (manual) {
      if (overviewSpinTimer) { clearTimeout(overviewSpinTimer); overviewSpinTimer = null; }
      state.overviewRefreshing = true;
      if (state.identity) renderStudioPanels();
    }
    const finishSpin = (cb) => {
      const done = () => {
        if (reqSeq === studioOverviewSeq && state.overviewRefreshing) state.overviewRefreshing = false;
        cb();
      };
      if (!manual) return done();
      const remain = Math.max(0, 550 - (Date.now() - startedAt));
      if (remain <= 0) return done();
      if (overviewSpinTimer) clearTimeout(overviewSpinTimer);
      overviewSpinTimer = setTimeout(() => { overviewSpinTimer = null; done(); }, remain);
    };
    wsClient
      .fetchStudioOverview(reqCid, { force: Boolean(force) })
      .then((ov) => {
        if (!ov || !wsClient || reqSeq !== studioOverviewSeq) return;
        if (reqCid && state.selectedId !== reqCid) return;
        clearStudioOverviewRetry();
        const prevOv = state.studioOverview;
        const selCid = state.selectedId;
        const prevBranch = selCid ? prevOv?.worktreeByCid?.[selCid]?.branch || '' : '';
        const nextBranch = selCid ? ov?.worktreeByCid?.[selCid]?.branch || '' : '';
        const prevHideThink = (prevOv?.studioPrefs?.hideThinkingProse ?? state.modelCatalog?.studioPrefs?.hideThinkingProse) !== false;
        const nextHideThink = (ov?.studioPrefs?.hideThinkingProse ?? state.modelCatalog?.studioPrefs?.hideThinkingProse) !== false;
        const timelineImpactChanged = prevBranch !== nextBranch || prevHideThink !== nextHideThink;
        finishSpin(() => {
          if (!wsClient || reqSeq !== studioOverviewSeq) return;
          state.studioOverview = ov;
          if (state.identity) {
            renderStudioPanels();
            renderFilterChips();
            renderSidebarList();
            if (timelineImpactChanged) renderDetailTimeline();
            renderMoreMenu();
            syncComposerControls();
          }
        });
      })
      .catch(() => {
        finishSpin(() => { if (state.identity && manual) renderStudioPanels(); });
        if (!wsClient || !state.identity || state.studioOverview || state.wsStatus !== 'connected') return;
        if (!studioOverviewRetryTimer) {
          studioOverviewRetryTimer = setTimeout(() => {
            studioOverviewRetryTimer = null;
            if (wsClient && state.identity && state.wsStatus === 'connected') {
              refreshStudioOverview(state.selectedId);
            }
          }, 2000);
        }
      });
  }

  function applySnapshot(cascadeId, snap, meta = null) {
    if (!cascadeId || !snap || typeof snap !== 'object') return false;
    const requestedCid = typeof meta?.requestedCid === 'string' && meta.requestedCid ? meta.requestedCid : cascadeId;
    if (requestedCid !== cascadeId) return false;
    if (typeof snap.cascadeId === 'string' && snap.cascadeId.trim() && snap.cascadeId.trim() !== requestedCid) {
      return false;
    }
    if (meta && typeof meta === 'object') {
      if (Number.isInteger(meta.connectionGeneration)) {
        const liveConnGen = getCurrentConnectionGeneration();
        if (liveConnGen !== null) {
          if (meta.connectionGeneration !== liveConnGen) return false;
        } else if (meta.connectionGeneration < maxObservedConnGen) {
          return false;
        } else {
          maxObservedConnGen = meta.connectionGeneration;
        }
      }
      if (Number.isInteger(meta.selectionGeneration) && meta.selectionGeneration !== selectionGeneration) {
        return false;
      }
      if (!meta.isPagination && Number.isInteger(meta.requestSerial)) {
        const prevSerial = acceptedHeadSerialByCid.get(cascadeId) || 0;
        if (meta.requestSerial <= prevSerial) return false;
        acceptedHeadSerialByCid.set(cascadeId, meta.requestSerial);
      }
    }
    const prev = state.snapshots.get(cascadeId);
    let nextSnap = snap;
    if (
      prev &&
      Array.isArray(prev.steps) &&
      prev.steps.length > 0 &&
      Array.isArray(snap.steps) &&
      snap.steps.length > 0
    ) {
      const prevMin = prev.steps[0]?.idx;
      const nextMin = snap.steps[0]?.idx;
      if (Number.isInteger(prevMin) && Number.isInteger(nextMin) && prevMin < nextMin) {
        const preservedOlder = reconcilePreservedOlderSteps(prev.steps, {
          nextMin,
          activeStepIndices: snap.activeStepIndices,
        });
        const mergedSteps = mergeStepsByIdx(preservedOlder, snap.steps);
        nextSnap = {
          ...snap,
          steps: mergedSteps,
          hasMore: Boolean(prev.hasMore),
          nextBeforeIdx: prev.hasMore ? prev.nextBeforeIdx : null,
        };
      }
    }
    state.snapshots.set(cascadeId, nextSnap);
    if (Array.isArray(nextSnap.queuedMessages)) {
      if (!(state.queuedMessagesByCid instanceof Map)) state.queuedMessagesByCid = new Map();
      state.queuedMessagesByCid.set(cascadeId, nextSnap.queuedMessages);
      onQueuedMessagesChanged?.(cascadeId, nextSnap.queuedMessages);
    }
    if (!meta?.isPagination) {
      const metaConnGen = Number.isInteger(meta?.connectionGeneration)
        ? meta.connectionGeneration
        : getCurrentConnectionGeneration();
      const metaSelGen = Number.isInteger(meta?.selectionGeneration) ? meta.selectionGeneration : selectionGeneration;
      clearExternalInFlight(cascadeId, { connGen: metaConnGen, selGen: metaSelGen });
    }
    if (state.selectedId === cascadeId) {
      state.resumeState = nextSnap.resumeState ?? null;
    }
    if (isRunningStatus(nextSnap.status) && typeof nextSnap.streamingText === 'string' && nextSnap.streamingText) {
      const lastIdx = getSnapshotLastStepIdx(nextSnap);
      state.streams.set(cascadeId, {
        stepIdx: lastIdx >= 0 ? lastIdx : 0,
        text: nextSnap.streamingText,
        thinkingText: '',
        status: nextSnap.status || '',
        stepCount: getSnapshotTotalSteps(nextSnap),
        updatedAt: Date.now(),
      });
    } else {
      state.streams.delete(cascadeId);
    }
    return true;
  }

  async function handleLoadOlderMessages(cascadeId, beforeIdx) {
    if (!wsClient || !cascadeId || !Number.isInteger(beforeIdx) || beforeIdx <= 0) return;
    if (state.loadingOlderCid === cascadeId) return;
    const selGen = selectionGeneration;
    let pageMeta = null;
    state.loadingOlderCid = cascadeId;
    if (state.selectedId === cascadeId) renderDetailTimeline();
    try {
      const older = await wsClient.fetchSnapshot(cascadeId, {
        beforeIdx,
        limit: 80,
        onMeta: (m) => {
          pageMeta = m;
        },
      });
      if (
        !older ||
        typeof older !== 'object' ||
        (typeof older.cascadeId === 'string' && older.cascadeId.trim() && older.cascadeId.trim() !== cascadeId)
      ) {
        return;
      }
      const liveConnGen = getCurrentConnectionGeneration();
      if (
        pageMeta &&
        Number.isInteger(pageMeta.connectionGeneration) &&
        liveConnGen !== null &&
        pageMeta.connectionGeneration !== liveConnGen
      ) {
        return;
      }
      if (state.selectedId !== cascadeId || selGen !== selectionGeneration) return;
      const cur = state.snapshots.get(cascadeId);
      const refs = getWorkspaceRefs?.();
      const prevScrollHeight = refs?.timeline?.scrollHeight || 0;
      const prevScrollTop = refs?.timeline?.scrollTop || 0;
      const olderReconciled = Array.isArray(cur?.activeStepIndices)
        ? reconcilePreservedOlderSteps(older?.steps, { activeStepIndices: cur.activeStepIndices })
        : older?.steps;
      const mergedSteps = mergeStepsByIdx(olderReconciled, cur?.steps);
      const mergedTotalSteps = Number.isInteger(cur?.totalSteps)
        ? cur.totalSteps
        : Number.isInteger(older?.totalSteps)
          ? older.totalSteps
          : undefined;
      const mergedLastStepIdx = Number.isInteger(cur?.lastStepIdx)
        ? cur.lastStepIdx
        : Number.isInteger(older?.lastStepIdx)
          ? older.lastStepIdx
          : undefined;
      state.snapshots.set(cascadeId, {
        ...(cur || older),
        cascadeId,
        steps: mergedSteps,
        ...(mergedTotalSteps !== undefined ? { totalSteps: mergedTotalSteps } : {}),
        ...(mergedLastStepIdx !== undefined ? { lastStepIdx: mergedLastStepIdx } : {}),
        hasMore: Boolean(older?.hasMore),
        nextBeforeIdx: older?.hasMore && Number.isInteger(older?.nextBeforeIdx) ? older.nextBeforeIdx : null,
      });
      state.loadingOlderCid = '';
      cancelScheduledStreamRender();
      renderDetailTimeline();
      if (refs?.timeline) {
        const delta = Math.max(0, refs.timeline.scrollHeight - prevScrollHeight);
        refs.timeline.scrollTop = prevScrollTop + delta;
      }
    } catch (err) {
      if (state.selectedId === cascadeId && selGen === selectionGeneration) {
        state.loadingOlderCid = '';
        state.actionError = `加载更早消息失败：${err?.message || '请稍后重试'}`;
        renderDetailTimeline();
        syncComposerControls();
      }
    } finally {
      if (state.loadingOlderCid === cascadeId) {
        state.loadingOlderCid = '';
        if (state.selectedId === cascadeId) renderDetailTimeline();
      }
    }
  }

  function runCoalescedHeadRefresh(
    cascadeId,
    {
      limit = 60,
      forceOverview = false,
      refreshOverview = false,
      showLoading = false,
      coalesce = true,
      minTotalSteps = 0,
      uncovered = true,
      forceUncovered = false,
    } = {}
  ) {
    if (!wsClient || !cascadeId) return Promise.resolve(false);
    const entry = getHeadRefreshEntry(cascadeId);
    const selGen = selectionGeneration;
    const connGen = getCurrentConnectionGeneration();

    clearHeadTimer(entry);
    const effMinTotalSteps = Math.max(minTotalSteps, entry.pendingMinTotalSteps);
    const effUncovered = Boolean(uncovered || entry.pendingUncovered);
    const effForceOverview = Boolean(forceOverview || entry.pendingForceOverview);
    clearHeadPending(entry);

    if (coalesce && isHeadRefreshActive(entry, connGen, selGen)) {
      const isSameReconnectSync =
        !forceUncovered &&
        entry.externalInFlightConnGen !== null &&
        entry.externalInFlightConnGen === connGen &&
        entry.externalInFlightSelGen === selGen;
      if (!isSameReconnectSync && (effUncovered || effMinTotalSteps > 0)) {
        markHeadDirty(entry, {
          minTotalSteps: effMinTotalSteps,
          uncovered: effUncovered,
          forceOverview: effForceOverview,
          limit,
        });
      }
      return entry.inFlight || Promise.resolve(false);
    }

    if (refreshOverview && (effForceOverview || Date.now() - lastOverviewRefreshAt > 1200)) {
      refreshStudioOverview(cascadeId);
    }

    let snapMeta = null;
    if (showLoading) {
      state.snapshotLoading = true;
      state.snapshotError = '';
      if (state.selectedId === cascadeId) {
        cancelScheduledStreamRender();
        renderDetailTimeline();
      }
    }

    const jobPromise = (async () => {
      let completedSnap = null;
      let applied = false;
      try {
        const snap = await wsClient.fetchSnapshot(cascadeId, {
          limit,
          trackHead: true,
          onMeta: (m) => {
            snapMeta = m;
          },
        });
        completedSnap = snap;
        const meta = snapMeta || {
          ...(connGen !== null ? { connectionGeneration: connGen } : {}),
          selectionGeneration: selGen,
          requestedCid: cascadeId,
        };
        applied = applySnapshot(cascadeId, snap, meta);
        if (!showLoading && applied && state.selectedId === cascadeId && selGen === selectionGeneration) {
          state.snapshotLoading = false;
          cancelScheduledStreamRender();
          renderDetailTimeline();
          syncComposerControls();
        }
        return applied;
      } catch (err) {
        if (
          showLoading &&
          state.selectedId === cascadeId &&
          selGen === selectionGeneration &&
          (connGen === null || connGen === getCurrentConnectionGeneration())
        ) {
          state.snapshotError = String(err?.message || '获取会话快照失败');
        }
        return false;
      } finally {
        if (
          showLoading &&
          state.selectedId === cascadeId &&
          selGen === selectionGeneration &&
          (connGen === null || connGen === getCurrentConnectionGeneration())
        ) {
          state.snapshotLoading = false;
          cancelScheduledStreamRender();
          renderDetailTimeline();
          renderStudioPanels();
          syncComposerControls();
        }
        if (entry.inFlight === jobPromise) {
          entry.inFlight = null;
          entry.inFlightConnGen = null;
          entry.inFlightSelGen = 0;
          maybeRunTrailingHeadRefresh(cascadeId, entry, applied ? completedSnap : null, { connGen, selGen });
        }
      }
    })();

    entry.inFlight = jobPromise;
    entry.inFlightConnGen = connGen;
    entry.inFlightSelGen = selGen;
    return jobPromise;
  }

  async function fetchAndRenderSnapshot(cascadeId, opts = {}) {
    if (!wsClient || !cascadeId) return;
    await runCoalescedHeadRefresh(cascadeId, {
      limit: Number.isInteger(opts?.limit) ? opts.limit : 40,
      forceOverview: Boolean(opts?.forceOverview),
      refreshOverview: false,
      showLoading: opts?.showLoading !== undefined ? Boolean(opts.showLoading) : true,
      coalesce: Boolean(opts?.coalesce),
      uncovered: opts?.uncovered !== undefined ? Boolean(opts.uncovered) : true,
      forceUncovered: Boolean(opts?.forceUncovered),
    });
  }

  function scheduleSelectedSnapshotRefresh({ forceOverview = false } = {}) {
    const targetId = state.selectedId;
    if (!targetId || getActiveEngine?.() === 'codex') return;
    const entry = getHeadRefreshEntry(targetId);
    const selGen = selectionGeneration;
    const connGen = getCurrentConnectionGeneration();
    const minTotalSteps = entry.pendingMinTotalSteps;
    const uncovered = Boolean(entry.pendingUncovered || forceOverview || !entry.hasPendingHint || minTotalSteps <= 0);
    const effForceOverview = Boolean(forceOverview || entry.pendingForceOverview);
    clearHeadPending(entry);

    if (isHeadRefreshActive(entry, connGen, selGen)) {
      markHeadDirty(entry, { minTotalSteps, uncovered, forceOverview: effForceOverview, limit: 60 });
      return;
    }

    if (effForceOverview) entry.pendingForceOverview = true;
    if (minTotalSteps > entry.pendingMinTotalSteps) entry.pendingMinTotalSteps = minTotalSteps;
    if (uncovered) entry.pendingUncovered = true;
    if (entry.timer) return;

    entry.timer = setTimeout(() => {
      entry.timer = null;
      const forceOv = entry.pendingForceOverview;
      const reqMinSteps = entry.pendingMinTotalSteps;
      const reqUncovered = entry.pendingUncovered;
      clearHeadPending(entry);
      if (!wsClient || state.selectedId !== targetId || selGen !== selectionGeneration) return;
      const liveConnGen = getCurrentConnectionGeneration();
      if (isHeadRefreshActive(entry, liveConnGen, selGen)) {
        markHeadDirty(entry, { minTotalSteps: reqMinSteps, uncovered: reqUncovered, forceOverview: forceOv, limit: 60 });
        return;
      }
      if (!reqUncovered && reqMinSteps > 0 && getSnapshotTotalSteps(state.snapshots.get(targetId)) >= reqMinSteps) {
        return;
      }
      runCoalescedHeadRefresh(targetId, {
        limit: 60,
        forceOverview: forceOv,
        refreshOverview: true,
        showLoading: false,
        coalesce: true,
        minTotalSteps: reqMinSteps,
        uncovered: reqUncovered,
      });
    }, 450);
  }

  async function selectConversation(cascadeId, { skipHistoryPush = false } = {}) {
    if (!cascadeId || !UUID_RE.test(cascadeId)) return;
    if (state.selectedId !== cascadeId) {
      if (state.selectedId) {
        saveConversationDraft(state.selectedId, state.draftText);
        const maxAtt = normalizeMaxAttachments(state.maxAttachments);
        if (Array.isArray(state.draftMedia) && state.draftMedia.length > 0) {
          state.draftMediaByCid.set(state.selectedId, state.draftMedia.slice(0, maxAtt));
        } else {
          state.draftMediaByCid.delete(state.selectedId);
        }
      }
      state.draftText = loadConversationDraft(cascadeId);
      state.draftIdempotencyKey = createIdempotencyKey();
      const restoredMedia = state.draftMediaByCid.get(cascadeId);
      state.draftMedia = Array.isArray(restoredMedia) ? restoredMedia.slice(0, normalizeMaxAttachments(state.maxAttachments)) : [];
      state.loadingOlderCid = '';
      state.turboWriteConfirmed = state.turboConfirmedCids.has(cascadeId);
      state.resumeState = null;
      state.modelPopoverOpen = false;
      state.contextPopoverOpen = false;
      state.streamStartedAt = 0;
      state.actionError = '';
      state.actionNotice = '';
      resetCancelConfirm();
    } else if (!state.draftText) {
      const saved = loadConversationDraft(cascadeId);
      if (saved) state.draftText = saved;
    }
    if (state.selectedId && state.selectedId !== cascadeId) {
      const prevEntry = headRefreshByCid.get(state.selectedId);
      if (prevEntry) {
        clearHeadTimer(prevEntry);
        clearHeadPending(prevEntry);
        clearHeadDirty(prevEntry);
      }
    }
    selectionGeneration += 1;
    const selGen = selectionGeneration;
    state.selectedId = cascadeId;
    activeDesiredCid = cascadeId;
    state.mobileView = 'detail';
    markConversationRead(cascadeId);
    if (!skipHistoryPush) mobileHistory.enterDetail(cascadeId);
    state.snapshotError = '';
    state.snapshotLoading = !state.snapshots.has(cascadeId);
    cancelScheduledStreamRender();
    renderWorkspace();

    if (!wsClient) return;
    const connGen = getCurrentConnectionGeneration();
    const entry = getHeadRefreshEntry(cascadeId);
    clearHeadTimer(entry);
    clearHeadPending(entry);
    clearHeadDirty(entry);
    let watchMeta = null;
    // Dispatch snapshot & watch FIRST so timeline payload is never queued behind secondary metadata RPCs
    const watchPromise = wsClient.watchConversation(cascadeId, {
      selectionGeneration: selGen,
      onMeta: (m) => {
        watchMeta = m;
      },
    });
    const isConnected = wsClient.getStats?.()?.connected !== false;
    if (isConnected) {
      entry.inFlight = watchPromise;
      entry.inFlightConnGen = connGen;
      entry.inFlightSelGen = selGen;
    }
    refreshStudioOverview(cascadeId);
    refreshModels(cascadeId);
    let resolvedSnap = null;
    let appliedSnap = false;
    try {
      const snap = await watchPromise;
      resolvedSnap = snap;
      const meta = watchMeta || {
        ...(connGen !== null ? { connectionGeneration: connGen } : {}),
        selectionGeneration: selGen,
        requestedCid: cascadeId,
      };
      if (
        snap &&
        state.selectedId === cascadeId &&
        selGen === selectionGeneration &&
        (connGen === null || connGen === getCurrentConnectionGeneration())
      ) {
        const applied = applySnapshot(cascadeId, snap, meta);
        appliedSnap = applied;
        if (applied) {
          state.snapshotLoading = false;
          cancelScheduledStreamRender();
          renderDetailTimeline();
          syncComposerControls();
          if (snap.resumeState === undefined) {
            wsClient
              .fetchResumeState(cascadeId)
              .then((rs) => {
                if (
                  state.selectedId === cascadeId &&
                  selGen === selectionGeneration &&
                  (connGen === null || connGen === getCurrentConnectionGeneration()) &&
                  rs
                ) {
                  state.resumeState = rs;
                  syncComposerControls();
                }
              })
              .catch(() => {});
          }
        }
      } else if (
        !snap &&
        state.selectedId === cascadeId &&
        selGen === selectionGeneration &&
        state.snapshots.has(cascadeId) &&
        state.snapshotLoading
      ) {
        state.snapshotLoading = false;
        cancelScheduledStreamRender();
        renderDetailTimeline();
        syncComposerControls();
      }
    } catch (err) {
      if (
        state.selectedId === cascadeId &&
        selGen === selectionGeneration &&
        (connGen === null || connGen === getCurrentConnectionGeneration())
      ) {
        state.snapshotLoading = false;
        state.snapshotError = String(err?.message || '加载会话失败');
        cancelScheduledStreamRender();
        renderDetailTimeline();
      }
    } finally {
      if (entry.inFlight === watchPromise) {
        entry.inFlight = null;
        entry.inFlightConnGen = null;
        entry.inFlightSelGen = 0;
        maybeRunTrailingHeadRefresh(cascadeId, entry, appliedSnap ? resolvedSnap : null, { connGen, selGen });
      }
    }
  }

  function refreshAllData({ manual = false } = {}) {
    if (!wsClient) return Promise.resolve(false);
    if (manual && state.wsStatus !== 'connected') {
      wsClient.reconnectNow();
      return Promise.resolve(true);
    }
    if (getActiveEngine?.() === 'codex' && typeof onRefreshCodex === 'function') {
      return Promise.resolve(onRefreshCodex({ manual })).then(() => true);
    }
    const jobs = [
      wsClient.refreshList(state.includeSubagents).then(applyConvoListResult).catch(() => {}),
    ];
    refreshStudioOverview(state.selectedId, { force: Boolean(manual) });
    refreshDecisionInbox({ force: Boolean(manual) });
    refreshModels(state.selectedId);
    if (state.selectedId) {
      jobs.push(
        fetchAndRenderSnapshot(state.selectedId, {
          coalesce: true,
          showLoading: !state.snapshots.has(state.selectedId),
          uncovered: true,
          forceUncovered: Boolean(manual),
        }).catch(() => {})
      );
    }
    return Promise.allSettled(jobs).then(() => true);
  }

  function handleTapDelta(delta) {
    const { kind, data } = delta || {};
    if (kind === 'inbox_history') {
      invalidateHistory(state, data?.engine);
      if (data?.engine === getActiveEngine?.()) {
        if (state.inboxOpen) renderDecisionInbox();
        if (getResolvedLayoutMode() === 'mobile' && state.mobileTab === 'approvals') renderSidebarList();
      }
      return;
    }
    if (typeof kind === 'string' && kind.startsWith('codex_')) {
      onCodexDelta?.(delta);
      return;
    }
    if (!data || typeof data !== 'object') return;

    if (kind === 'host_status') {
      const wasAttached = state.hostAttached;
      if ('hostAttached' in data) state.hostAttached = Boolean(data.hostAttached);
      if ('globalPreset' in data) updateGlobalPreset(data.globalPreset);
      if ('capabilities' in data) state.capabilities = data.capabilities;
      if ('source' in data) state.source = data.source;
      renderTopStatus();
      renderStudioPanels();
      if (!wasAttached && state.hostAttached) {
        refreshAllData();
      }
      return;
    }

    if (kind === 'summaries') {
      if (data.globalPreset !== undefined) updateGlobalPreset(data.globalPreset);
      if (data.source) state.source = data.source;
      syncDesktopSidebarMeta(data);
      if (typeof data.projectSortMode === 'string' && data.projectSortMode) {
        state.tapProjectSortMode = data.projectSortMode;
      }
      state.conversations = mergeSummariesDelta(state.conversations, data);
      if (state.selectedId && isViewingConversation(state.selectedId)) {
        const curSel = state.conversations.find((c) => c && c.id === state.selectedId);
        if (curSel?.unread) markConversationRead(state.selectedId);
      }
      alertManager.observeConversations(state.conversations);
      renderTopStatus();
      renderFilterChips();
      renderSidebarProjectsBar();
      renderSidebarList();
      const nowMs = Date.now();
      if (
        state.inboxOpen ||
        (getResolvedLayoutMode() === 'mobile' && state.mobileTab === 'approvals') ||
        !state.inboxData ||
        nowMs - lastBgInboxRefreshAt >= 45000
      ) {
        lastBgInboxRefreshAt = nowMs;
        refreshDecisionInbox();
      } else {
        renderDecisionInbox();
      }
      const changedArr = Array.isArray(data.changed) ? data.changed : [];
      const removedArr = Array.isArray(data.removed) ? data.removed : [];
      const summariesObj = data.summaries && typeof data.summaries === 'object' ? data.summaries : null;
      const hasAnySummaryChange =
        changedArr.length > 0 ||
        removedArr.length > 0 ||
        Boolean(summariesObj && Object.keys(summariesObj).length > 0);
      if (
        isOverviewVisible() &&
        ((hasAnySummaryChange && nowMs - lastOverviewRefreshAt >= 6000) || nowMs - lastOverviewRefreshAt >= 20000)
      ) {
        refreshStudioOverview(state.selectedId);
      }
      if (state.selectedId) {
        const sel = state.selectedId;
        const selChangedItem =
          changedArr.find((c) => c && c.id === sel) || (summariesObj && summariesObj[sel]) || null;
        const subagentChanged =
          changedArr.some((c) => c && c.parentConversationId === sel) ||
          Boolean(summariesObj && Object.values(summariesObj).some((p) => p?.parentConversationId === sel));
        const affectsSelected = Boolean(selChangedItem) || removedArr.includes(sel) || subagentChanged;
        if (affectsSelected && getActiveEngine?.() !== 'codex') {
          const summaryStepCount = toFiniteNonNegInt(selChangedItem?.stepCount);
          const curSnap = state.snapshots.get(sel);
          const statusChanged = curSnap && selChangedItem && ['turnActive', 'backgroundRunning', 'status'].some(
            (key) => selChangedItem[key] !== undefined && selChangedItem[key] !== curSnap[key]
          );
          if (statusChanged) {
            const next = { ...curSnap };
            for (const key of ['turnActive', 'backgroundRunning', 'status']) {
              if (selChangedItem[key] !== undefined) next[key] = selChangedItem[key];
            }
            state.snapshots.set(sel, next);
          }
          if (!curSnap || statusChanged || !selChangedItem || subagentChanged) renderDetailTimeline();
          const summaryUncovered =
            !curSnap || statusChanged ||
            removedArr.includes(sel) ||
            subagentChanged ||
            summaryStepCount === null ||
            summaryStepCount <= 0 ||
            Boolean(selChangedItem?.waitingSteps?.length) ||
            Boolean(selChangedItem?.status && curSnap?.status && selChangedItem.status !== curSnap.status);
          if (!summaryUncovered && summaryStepCount <= getSnapshotTotalSteps(curSnap)) return;
          noteSelectedSnapshotInvalidation(sel, {
            minTotalSteps: summaryStepCount !== null && summaryStepCount > 0 ? summaryStepCount : 0,
            uncovered: summaryUncovered,
          });
          scheduleSelectedSnapshotRefresh();
        }
      }
      return;
    }

    if (kind === 'agy_queue') {
      const cid = data.cascadeId;
      if (!cid || !Array.isArray(data.queuedMessages)) return;
      if (!(state.queuedMessagesByCid instanceof Map)) state.queuedMessagesByCid = new Map();
      state.queuedMessagesByCid.set(cid, data.queuedMessages);
      onQueuedMessagesChanged?.(cid, data.queuedMessages);
      if (cid === state.selectedId) syncComposerControls();
      return;
    }

    if (kind === 'stream') {
      const cid = data.cascadeId;
      if (!cid) return;
      const prev = state.streams.get(cid);
      const prevText = typeof prev === 'string' ? prev : prev?.text ?? prev?.streamingText ?? '';
      const prevStepIdx = typeof prev === 'object' && prev ? prev.stepIdx : null;
      const incomingStepIdx = Number.isInteger(data.stepIdx) ? data.stepIdx : prevStepIdx;
      let nextText = prevText;
      let gapDetected = false;

      if (typeof data.chunk === 'string' && Number.isInteger(data.offset)) {
        const sameStep = prevStepIdx !== null && prevStepIdx === incomingStepIdx;
        if (data.reset || !sameStep) {
          if (data.offset === 0) {
            nextText = data.chunk;
          } else {
            nextText = data.chunk;
            gapDetected = true;
          }
        } else if (data.offset === prevText.length) {
          nextText = prevText + data.chunk;
        } else if (data.offset >= 0 && data.offset < prevText.length) {
          nextText = prevText.slice(0, data.offset) + data.chunk;
        } else {
          gapDetected = true;
          nextText = prevText + data.chunk;
        }
      } else if (typeof data.streamingText === 'string') {
        nextText = data.streamingText;
      } else if (typeof data.text === 'string') {
        nextText = data.text;
      }

      const nextThinking = typeof data.thinkingText === 'string' ? data.thinkingText : '';
      const stUpper = String(data.status || '').toUpperCase();
      const isFinished =
        Boolean(data.completed || data.stepDone) ||
        stUpper === 'DONE' ||
        stUpper === 'IDLE' ||
        stUpper === 'ERROR' ||
        stUpper === 'CANCELED';

      const incomingStepCount = toFiniteNonNegInt(data.stepCount);
      if (isFinished) {
        state.streams.delete(cid);
      } else {
        state.streams.set(cid, {
          stepIdx: incomingStepIdx,
          text: nextText,
          thinkingText: nextThinking,
          status: data.status || '',
          stepCount: incomingStepCount,
          updatedAt: Date.now(),
        });
      }
      if (Array.isArray(data.queuedMessages)) {
        if (!(state.queuedMessagesByCid instanceof Map)) state.queuedMessagesByCid = new Map();
        state.queuedMessagesByCid.set(cid, data.queuedMessages);
        onQueuedMessagesChanged?.(cid, data.queuedMessages);
      }
      if (cid === state.selectedId) {
        const snap = state.snapshots.get(cid);
        const snapTotalSteps = getSnapshotTotalSteps(snap);
        const snapLastStepIdx = getSnapshotLastStepIdx(snap);
        const stepCountAdvanced = incomingStepCount !== null && snap && incomingStepCount > snapTotalSteps;
        const stepIdxAdvanced =
          Number.isInteger(incomingStepIdx) && snap && snapLastStepIdx >= 0 && incomingStepIdx > snapLastStepIdx;
        const stepAdvanced = Boolean(stepCountAdvanced || stepIdxAdvanced);
        if (isFinished || Array.isArray(data.queuedMessages)) syncComposerControls();
        if (gapDetected || isFinished || stepAdvanced) {
          const demandedSteps = Math.max(
            incomingStepCount !== null ? incomingStepCount : 0,
            Number.isInteger(incomingStepIdx) ? incomingStepIdx + 1 : 0
          );
          noteSelectedSnapshotInvalidation(cid, {
            minTotalSteps: demandedSteps,
            uncovered: Boolean(gapDetected || isFinished),
          });
          scheduleSelectedSnapshotRefresh({ forceOverview: isFinished });
          if (!isFinished) scheduleStreamTimelineRender();
        } else {
          scheduleStreamTimelineRender();
        }
      }
    }
  }

  function startWorkspaceSession() {
    ensureGlobalUiListeners();
    mobileHistory.bind();
    clearStudioOverviewRetry();
    state.turboConfirmedCids = loadTurboConfirmedCids(state.identity);
    state.newChatTurboDefault = loadNewChatTurboDefault(state.identity);
    state.turboWriteConfirmed = Boolean(state.selectedId && state.turboConfirmedCids.has(state.selectedId));
    if (wsClient) {
      wsClient.dispose();
      wsClient = null;
    }
    acceptedHeadSerialByCid.clear();
    clearAllHeadRefreshes();
    cancelScheduledStreamRender();
    maxObservedConnGen = 0;
    activeDesiredCid = '';
    renderWorkspace();
    wsClient = createRemoteWsClient(state.identity, {
      initialSelectionGeneration: selectionGeneration,
      onStatus: (status, detail) => {
        state.wsStatus = status;
        state.wsDetail = detail || '';
        if (status !== 'connected') {
          state.wsRttMs = null;
          for (const entry of headRefreshByCid.values()) {
            entry.externalInFlightConnGen = null;
            entry.externalInFlightSelGen = 0;
            clearHeadTimer(entry);
          }
        } else if (activeDesiredCid && activeDesiredCid === state.selectedId) {
          const connGen = getCurrentConnectionGeneration();
          const entry = getHeadRefreshEntry(activeDesiredCid);
          clearHeadTimer(entry);
          entry.externalInFlightConnGen = connGen;
          entry.externalInFlightSelGen = selectionGeneration;
        }
        if (state.identity) {
          renderTopStatus();
          renderStudioPanels();
        }
        if (status === 'auth_expired') {
          const hasQueueModal = Boolean(typeof document !== 'undefined' && document.querySelector?.('.rc-codex-queue-modal'));
          const hasDraft = Boolean(
            state.sendBusy ||
              (state.draftText && state.draftText.trim()) ||
              state.draftMedia.length > 0 ||
              (state.codex?.draftText && state.codex.draftText.trim()) ||
              (Array.isArray(state.codex?.draftMedia) && state.codex.draftMedia.length > 0) ||
              hasQueueModal
          );
          triggerGuardedAuthReload({ hasUnsentDraft: hasDraft });
        }
      },
      onRtt: (rttMs) => {
        state.wsRttMs = rttMs;
        if (state.identity) renderTopStatus();
      },
      onHealth: (health) => {
        if (!health || typeof health !== 'object') return;
        const wasAttached = state.hostAttached;
        if ('hostAttached' in health) state.hostAttached = Boolean(health.hostAttached);
        if (health.globalPreset !== undefined) updateGlobalPreset(health.globalPreset);
        if (health.capabilities) state.capabilities = health.capabilities;
        state.source = state.hostAttached ? 'cdp' : 'disk';
        if (state.identity) {
          renderTopStatus();
          renderStudioPanels();
          if (!wasAttached && state.hostAttached) {
            refreshAllData();
          }
        }
      },
      onWelcome: (msg) => {
        state.streams.clear();
        invalidateHistory(state);
        let roleUpdated = false;
        if (msg.deviceRole && state.identity && state.identity.role !== msg.deviceRole) {
          state.identity.role = msg.deviceRole;
          roleUpdated = true;
          saveDeviceIdentity(state.identity).catch(() => {});
        }
        if (msg.health) {
          state.hostAttached = Boolean(msg.health.hostAttached);
          if (msg.health.globalPreset !== undefined) updateGlobalPreset(msg.health.globalPreset);
          state.capabilities = msg.health.capabilities ?? state.capabilities;
          if (Array.isArray(msg.health.slashCommands) && msg.health.slashCommands.length > 0) {
            state.slashCommands = msg.health.slashCommands;
          }
        }
        if (Array.isArray(msg.conversations)) {
          applyConvoListResult({
            conversations: msg.conversations,
            projects: msg.projects,
            sidebarCap: msg.sidebarCap,
            projectSortMode: msg.projectSortMode,
            source: msg.health?.hostAttached ? 'cdp' : 'disk',
            globalPreset: msg.health?.globalPreset,
          });
        } else {
          wsClient.refreshList(state.includeSubagents).then(applyConvoListResult).catch(() => {});
        }
        refreshStudioOverview(state.selectedId);
        refreshDecisionInbox();
        refreshModels(state.selectedId);
        syncNativeWatcherBinding({
          wsClient,
          identity: state.identity,
          alertsEnabled: alertManager.isEnabled(),
          alertIncludeProject: alertManager.isIncludeProjectEnabled(),
        });
        renderTopStatus();
        if (roleUpdated) {
          renderDetailTimeline();
        }
        onCodexConnected?.(msg, wsClient);
      },
      onDeltasReconnect: (msg) => {
        invalidateHistory(state);
        if (state.inboxOpen) renderDecisionInbox();
        if (getResolvedLayoutMode() === 'mobile' && state.mobileTab === 'approvals') renderSidebarList();
        onCodexReconnected?.(msg, wsClient);
      },
      onRoleChanged: (nextRole) => {
        if (!state.identity || !nextRole || state.identity.role === nextRole) return;
        state.identity.role = nextRole;
        saveDeviceIdentity(state.identity).catch(() => {});
        setActionNotice(`设备权限已更新为 ${nextRole.toUpperCase()}`);
        renderTopStatus();
        renderStudioPanels();
        renderDetailTimeline();
      },
      onEpochReset: () => refreshAllData(),
      onResyncRequired: (info) => {
        if (activeDesiredCid && activeDesiredCid === state.selectedId && (info?.source === 'welcome' || info?.source === 'deltas')) {
          const entry = getHeadRefreshEntry(activeDesiredCid);
          const connGen = Number.isInteger(info?.connectionGeneration)
            ? info.connectionGeneration
            : getCurrentConnectionGeneration();
          clearHeadTimer(entry);
          entry.externalInFlightConnGen = connGen;
          entry.externalInFlightSelGen = selectionGeneration;
        }
        refreshAllData();
      },
      onDelta: handleTapDelta,
      onSnapshot: (cid, snap, meta) => {
        const entry = headRefreshByCid.get(cid);
        const metaConnGen = Number.isInteger(meta?.connectionGeneration)
          ? meta.connectionGeneration
          : getCurrentConnectionGeneration();
        const metaSelGen = Number.isInteger(meta?.selectionGeneration) ? meta.selectionGeneration : selectionGeneration;
        clearExternalInFlight(cid, { connGen: metaConnGen, selGen: metaSelGen });
        const applied = applySnapshot(cid, snap, meta);
        if (applied && state.selectedId === cid) {
          state.snapshotLoading = false;
          cancelScheduledStreamRender();
          renderDetailTimeline();
          renderStudioPanels();
          syncComposerControls();
        }
        if (entry && entry.dirty && !isHeadRefreshActive(entry, metaConnGen, metaSelGen)) {
          maybeRunTrailingHeadRefresh(cid, entry, applied ? snap : null, {
            connGen: metaConnGen,
            selGen: metaSelGen,
          });
        }
      },
      onWatchSyncSettled: (cid, meta, info) => {
        const entry = headRefreshByCid.get(cid);
        const metaConnGen = Number.isInteger(meta?.connectionGeneration)
          ? meta.connectionGeneration
          : getCurrentConnectionGeneration();
        const metaSelGen = Number.isInteger(meta?.selectionGeneration) ? meta.selectionGeneration : selectionGeneration;
        const cleared = clearExternalInFlight(cid, { connGen: metaConnGen, selGen: metaSelGen });
        if (cleared && entry && entry.dirty && !isHeadRefreshActive(entry, metaConnGen, metaSelGen)) {
          maybeRunTrailingHeadRefresh(cid, entry, info?.applied ? state.snapshots.get(cid) || null : null, {
            connGen: metaConnGen,
            selGen: metaSelGen,
          });
        }
      },
      onError: () => {
        if (state.selectedId) {
          const entry = headRefreshByCid.get(state.selectedId);
          const connGen = getCurrentConnectionGeneration();
          if (clearExternalInFlight(state.selectedId, { connGen, selGen: selectionGeneration })) {
            if (entry && entry.dirty && !isHeadRefreshActive(entry, connGen, selectionGeneration)) {
              maybeRunTrailingHeadRefresh(state.selectedId, entry, null, {
                connGen,
                selGen: selectionGeneration,
              });
            }
          }
        }
      },
    });
  }

  function focusConversationTarget(target) {
    const cid = resolveKeepAliveFocusTarget(state, target, alertManager.getUnreadIds());
    if (!cid) {
      state.pendingFocusTarget = target;
      return false;
    }
    if (UUID_RE.test(cid)) {
      selectConversation(cid);
      return true;
    }
    return false;
  }

  function handleNativeResume() {
    wsClient?.handleNativeResume?.();
    if (state.selectedId && (getResolvedLayoutMode() === 'desktop' || state.mobileView === 'detail')) {
      if (markConversationRead(state.selectedId) && state.identity) {
        renderTopStatus();
        renderFilterChips();
        renderSidebarList();
      }
    }
    if (state.wsStatus === 'connected') {
      if (state.selectedId) scheduleSelectedSnapshotRefresh();
      if (isOverviewVisible() || Date.now() - lastOverviewRefreshAt >= 15000) {
        refreshStudioOverview(state.selectedId, { force: isOverviewVisible() });
      }
    }
  }

  return {
    getWsClient: () => wsClient,
    clearStudioOverviewRetry,
    dispose,
    applyConvoListResult,
    refreshStudioOverview,
    handleNativeResume,
    applySnapshot,
    handleLoadOlderMessages,
    fetchAndRenderSnapshot,
    scheduleSelectedSnapshotRefresh,
    selectConversation,
    markConversationRead,
    refreshAllData,
    handleTapDelta,
    startWorkspaceSession,
    focusConversationTarget,
  };
}
