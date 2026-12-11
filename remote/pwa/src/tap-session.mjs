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
import { UUID_RE, isRunningStatus, mergeSummariesDelta, reconcilePreservedOlderSteps } from './ui-helpers.mjs';
import { createIdempotencyKey, createRemoteWsClient } from './ws-client.mjs';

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
}) {
  let wsClient = null;
  let snapshotRefreshTimer = null;
  let pendingForceOverview = false;
  let studioOverviewSeq = 0;
  let lastOverviewRefreshAt = 0;
  let lastBgInboxRefreshAt = 0;
  let studioOverviewRetryTimer = null;
  let selectionGeneration = 0;
  let maxObservedConnGen = 0;
  const acceptedHeadSerialByCid = new Map();

  function getCurrentConnectionGeneration() {
    const gen = wsClient?.getStats?.()?.connectionGeneration;
    return Number.isInteger(gen) ? gen : null;
  }

  function clearStudioOverviewRetry() {
    if (studioOverviewRetryTimer) {
      clearTimeout(studioOverviewRetryTimer);
      studioOverviewRetryTimer = null;
    }
  }

  function dispose() {
    clearStudioOverviewRetry();
    if (snapshotRefreshTimer) {
      clearTimeout(snapshotRefreshTimer);
      snapshotRefreshTimer = null;
    }
    pendingForceOverview = false;
    studioOverviewSeq += 1;
    selectionGeneration += 1;
    maxObservedConnGen = 0;
    acceptedHeadSerialByCid.clear();
    if (wsClient) {
      wsClient.dispose();
      wsClient = null;
    }
  }

  function applyConvoListResult(result) {
    if (!result || typeof result !== 'object') return;
    if (result.source) state.source = result.source;
    if (result.globalPreset !== undefined) updateGlobalPreset(result.globalPreset);
    if (Array.isArray(result.projects) && result.projects.length > 0) {
      state.tapProjects = result.projects;
    }
    if (typeof result.projectSortMode === 'string' && result.projectSortMode) {
      state.tapProjectSortMode = result.projectSortMode;
    }
    if (Array.isArray(result.conversations)) {
      state.conversations = result.conversations;
      alertManager.observeConversations(state.conversations);
      if (state.pendingFocusTarget && result.conversations.length > 0) {
        const target = state.pendingFocusTarget;
        state.pendingFocusTarget = '';
        if (focusConversationTarget(target)) return;
      }
      if (!state.selectedId && result.conversations.length > 0 && getResolvedLayoutMode() === 'desktop') {
        const firstTop = result.conversations.find((c) => !c.parentConversationId) || result.conversations[0];
        if (firstTop && UUID_RE.test(firstTop.id)) {
          selectConversation(firstTop.id);
          return;
        }
      }
    }
    renderWorkspace();
  }

  function refreshStudioOverview(cascadeId = state.selectedId) {
    if (!wsClient) return;
    lastOverviewRefreshAt = Date.now();
    const reqSeq = ++studioOverviewSeq;
    const reqCid = cascadeId || '';
    wsClient
      .fetchStudioOverview(reqCid)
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
        state.studioOverview = ov;
        if (state.identity) {
          renderStudioPanels();
          renderFilterChips();
          renderSidebarList();
          if (timelineImpactChanged) {
            renderDetailTimeline();
          }
          renderMoreMenu();
          syncComposerControls();
        }
      })
      .catch(() => {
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
    if (state.selectedId === cascadeId) {
      state.resumeState = nextSnap.resumeState ?? null;
    }
    if (isRunningStatus(nextSnap.status) && typeof nextSnap.streamingText === 'string' && nextSnap.streamingText) {
      const steps = Array.isArray(nextSnap.steps) ? nextSnap.steps : [];
      const lastIdx = steps.length > 0 ? steps[steps.length - 1].idx : 0;
      state.streams.set(cascadeId, {
        stepIdx: lastIdx,
        text: nextSnap.streamingText,
        thinkingText: '',
        status: nextSnap.status || '',
        stepCount: steps.length,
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
      state.snapshots.set(cascadeId, {
        ...(cur || older),
        cascadeId,
        steps: mergedSteps,
        hasMore: Boolean(older?.hasMore),
        nextBeforeIdx: older?.hasMore && Number.isInteger(older?.nextBeforeIdx) ? older.nextBeforeIdx : null,
      });
      state.loadingOlderCid = '';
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

  async function fetchAndRenderSnapshot(cascadeId) {
    if (!wsClient || !cascadeId) return;
    const selGen = selectionGeneration;
    const connGen = getCurrentConnectionGeneration();
    let snapMeta = null;
    state.snapshotLoading = true;
    state.snapshotError = '';
    if (state.selectedId === cascadeId) renderDetailTimeline();
    try {
      const snap = await wsClient.fetchSnapshot(cascadeId, {
        limit: 40,
        trackHead: true,
        onMeta: (m) => {
          snapMeta = m;
        },
      });
      const meta = snapMeta || {
        ...(connGen !== null ? { connectionGeneration: connGen } : {}),
        selectionGeneration: selGen,
        requestedCid: cascadeId,
      };
      applySnapshot(cascadeId, snap, meta);
    } catch (err) {
      if (
        state.selectedId === cascadeId &&
        selGen === selectionGeneration &&
        (connGen === null || connGen === getCurrentConnectionGeneration())
      ) {
        state.snapshotError = String(err?.message || '获取会话快照失败');
      }
    } finally {
      if (
        state.selectedId === cascadeId &&
        selGen === selectionGeneration &&
        (connGen === null || connGen === getCurrentConnectionGeneration())
      ) {
        state.snapshotLoading = false;
        renderDetailTimeline();
        renderStudioPanels();
        syncComposerControls();
      }
    }
  }

  function scheduleSelectedSnapshotRefresh({ forceOverview = false } = {}) {
    if (!state.selectedId) return;
    if (forceOverview) pendingForceOverview = true;
    if (snapshotRefreshTimer) return;
    snapshotRefreshTimer = setTimeout(() => {
      snapshotRefreshTimer = null;
      const forceOv = pendingForceOverview;
      pendingForceOverview = false;
      if (state.selectedId && wsClient) {
        const targetId = state.selectedId;
        const selGen = selectionGeneration;
        const connGen = getCurrentConnectionGeneration();
        let snapMeta = null;
        if (forceOv || Date.now() - lastOverviewRefreshAt > 1200) refreshStudioOverview(targetId);
        wsClient
          .fetchSnapshot(targetId, {
            limit: 60,
            trackHead: true,
            onMeta: (m) => {
              snapMeta = m;
            },
          })
          .then((snap) => {
            const meta = snapMeta || {
              ...(connGen !== null ? { connectionGeneration: connGen } : {}),
              selectionGeneration: selGen,
              requestedCid: targetId,
            };
            if (applySnapshot(targetId, snap, meta) && state.selectedId === targetId && selGen === selectionGeneration) {
              state.snapshotLoading = false;
              renderDetailTimeline();
              syncComposerControls();
            }
          })
          .catch(() => {});
      }
    }, 450);
  }

  async function selectConversation(cascadeId, { skipHistoryPush = false } = {}) {
    if (!cascadeId || !UUID_RE.test(cascadeId)) return;
    if (state.selectedId !== cascadeId) {
      if (state.selectedId) {
        saveConversationDraft(state.selectedId, state.draftText);
        if (Array.isArray(state.draftMedia) && state.draftMedia.length > 0) {
          state.draftMediaByCid.set(state.selectedId, state.draftMedia.slice(0, 4));
        } else {
          state.draftMediaByCid.delete(state.selectedId);
        }
      }
      state.draftText = loadConversationDraft(cascadeId);
      state.draftIdempotencyKey = createIdempotencyKey();
      const restoredMedia = state.draftMediaByCid.get(cascadeId);
      state.draftMedia = Array.isArray(restoredMedia) ? restoredMedia.slice(0, 4) : [];
      state.loadingOlderCid = '';
      state.turboWriteConfirmed = state.turboConfirmedCids.has(cascadeId);
      state.resumeState = null;
      state.modelPopoverOpen = false;
      state.contextPopoverOpen = false;
      state.streamStartedAt = 0;
      state.actionError = '';
      state.actionNotice = '';
      resetCancelConfirm();
    }
    selectionGeneration += 1;
    const selGen = selectionGeneration;
    state.selectedId = cascadeId;
    state.mobileView = 'detail';
    alertManager.markRead(cascadeId);
    if (!skipHistoryPush) mobileHistory.enterDetail(cascadeId);
    state.snapshotError = '';
    state.snapshotLoading = !state.snapshots.has(cascadeId);
    renderWorkspace();

    if (!wsClient) return;
    const connGen = getCurrentConnectionGeneration();
    let watchMeta = null;
    // Dispatch snapshot & watch FIRST so timeline payload is never queued behind secondary metadata RPCs
    const watchPromise = wsClient.watchConversation(cascadeId, {
      selectionGeneration: selGen,
      onMeta: (m) => {
        watchMeta = m;
      },
    });
    refreshStudioOverview(cascadeId);
    refreshModels(cascadeId);
    try {
      const snap = await watchPromise;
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
        if (applied) {
          state.snapshotLoading = false;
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
        renderDetailTimeline();
      }
    }
  }

  function refreshAllData({ manual = false } = {}) {
    if (!wsClient) return Promise.resolve(false);
    if (manual && state.wsStatus !== 'connected') {
      wsClient.reconnectNow();
      return Promise.resolve(true);
    }
    const jobs = [
      wsClient.refreshList(state.includeSubagents).then(applyConvoListResult).catch(() => {}),
    ];
    refreshStudioOverview(state.selectedId);
    refreshDecisionInbox({ force: Boolean(manual) });
    refreshModels(state.selectedId);
    if (state.selectedId) {
      jobs.push(fetchAndRenderSnapshot(state.selectedId).catch(() => {}));
    }
    return Promise.allSettled(jobs).then(() => true);
  }

  function handleTapDelta(delta) {
    const { kind, data } = delta;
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
      if (Array.isArray(data.projects) && data.projects.length > 0) state.tapProjects = data.projects;
      if (typeof data.projectSortMode === 'string' && data.projectSortMode) {
        state.tapProjectSortMode = data.projectSortMode;
      }
      state.conversations = mergeSummariesDelta(state.conversations, data);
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
        refreshDecisionInbox({ force: false });
      } else {
        renderDecisionInbox();
      }
      if (state.selectedId) {
        const sel = state.selectedId;
        const changedArr = Array.isArray(data.changed) ? data.changed : [];
        const removedArr = Array.isArray(data.removed) ? data.removed : [];
        const summariesObj = data.summaries && typeof data.summaries === 'object' ? data.summaries : null;
        const affectsSelected =
          changedArr.some((c) => c && (c.id === sel || c.parentConversationId === sel)) ||
          removedArr.includes(sel) ||
          Boolean(summariesObj && (sel in summariesObj || Object.values(summariesObj).some((p) => p?.parentConversationId === sel)));
        if (affectsSelected) {
          scheduleSelectedSnapshotRefresh();
        }
      }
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

      if (isFinished) {
        state.streams.delete(cid);
      } else {
        state.streams.set(cid, {
          stepIdx: incomingStepIdx,
          text: nextText,
          thinkingText: nextThinking,
          status: data.status || '',
          stepCount: Number.isFinite(Number(data.stepCount)) ? Number(data.stepCount) : null,
          updatedAt: Date.now(),
        });
      }
      if (cid === state.selectedId) {
        const snap = state.snapshots.get(cid);
        const stepAdvanced = Number.isFinite(Number(data.stepCount)) && snap && data.stepCount > (snap.steps?.length || 0);
        if (isFinished) syncComposerControls();
        if (gapDetected || isFinished || stepAdvanced) {
          scheduleSelectedSnapshotRefresh({ forceOverview: isFinished });
        } else {
          renderDetailTimeline();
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
    maxObservedConnGen = 0;
    renderWorkspace();
    wsClient = createRemoteWsClient(state.identity, {
      initialSelectionGeneration: selectionGeneration,
      onStatus: (status, detail) => {
        state.wsStatus = status;
        state.wsDetail = detail || '';
        if (status !== 'connected') state.wsRttMs = null;
        if (state.identity) {
          renderTopStatus();
          renderStudioPanels();
        }
        if (status === 'auth_expired') {
          const hasDraft = Boolean(
            state.sendBusy || (state.draftText && state.draftText.trim()) || state.draftMedia.length > 0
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
            projectSortMode: msg.projectSortMode,
            source: msg.health?.hostAttached ? 'cdp' : 'disk',
            globalPreset: msg.health?.globalPreset,
          });
        } else {
          wsClient.refreshList(state.includeSubagents).then(applyConvoListResult).catch(() => {});
        }
        refreshStudioOverview(state.selectedId);
        refreshDecisionInbox({ force: false });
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
      onResyncRequired: () => refreshAllData(),
      onDelta: handleTapDelta,
      onSnapshot: (cid, snap, meta) => {
        if (!applySnapshot(cid, snap, meta)) return;
        if (state.selectedId === cid) {
          state.snapshotLoading = false;
          renderDetailTimeline();
          renderStudioPanels();
          syncComposerControls();
        }
      },
      onError: () => {},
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

  return {
    getWsClient: () => wsClient,
    clearStudioOverviewRetry,
    dispose,
    applyConvoListResult,
    refreshStudioOverview,
    applySnapshot,
    handleLoadOlderMessages,
    fetchAndRenderSnapshot,
    scheduleSelectedSnapshotRefresh,
    selectConversation,
    refreshAllData,
    handleTapDelta,
    startWorkspaceSession,
    focusConversationTarget,
  };
}
