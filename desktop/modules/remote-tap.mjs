/** Read-only DOM access. Discover Redux and the language service from the React root only on demand. */
import {
  visitHostFibers, COLLAPSED_PROJS_KEY, loadJsonSet, providerValues, asList, asText, hasDocument, hasWindow,
  isArray, isCallable, isFiniteNumber, isRecord, isString, readText, trimText, summariesOf, summaryGet, summaryEntries,
} from '../core/env.mjs';
import { sidebarCap } from './sidebar-project-allocation.mjs';
import { pageElement, pageElements, readAttr, ATTR_CASCADE_ID, SEL_CONVERSATION_ROW_SIDEBAR_SELECTED_TRUE } from '../core/dom.mjs';
import { REMOTE_WRITE_ACTIONS, parseRemoteConversationRef } from '../../remote/shared/protocol.mjs';
import {
  buildProjectLookupFromState, computeQueuedMessagesSig, computeSummarySig, extractPendingAgentMessages,
  extractStepRecord, isSummaryBackgroundRunning, isSummaryTurnActive, isValidActionsCtx, normalizeByParent,
  normalizeGlobalPreset, normalizeIndexKeys, normalizeStepStatus, normalizeSummaryItem, normalizeSummaryStatus,
  normalizeWaitingSteps, sanitizeSlashCommands, toJsonSafe, truncateStr, errorResult,
} from './remote-tap-helpers.mjs';
import { createTapModelController } from './remote-tap-models.mjs';
import { createTapWriteActions } from './remote-tap-actions.mjs';
import { createTapQueueManager } from './remote-tap-queue.mjs';

const KEY_LS_CLIENT_UNAVAILABLE = 'ls_client_unavailable';

export function createRemoteTapModule(rt, modelApi = null) {
  const { state: rtState } = rt;
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const MAX_BFS_NODES = 2500, MAX_STREAMS = 3, MAX_STEPS_SNAPSHOT = 200;
  const INVOKE_METHODS = new Set([
    'convo.owns', 'convo.project.state', 'models.list',
    ...[
      'convo.create', 'convo.send', 'convo.queue.update', 'convo.queue.delete', 'convo.queue.reorder',
      'convo.queue.sendNow', 'convo.queue.mergeSend', 'convo.approve', 'convo.cancel', 'convo.compact', 'convo.annotate',
      'models.select',
    ].filter((m) => REMOTE_WRITE_ACTIONS.has(m)),
  ]);
  let active = false, rpcToken = '', throttleMs = 150;
  let storeUnsub = null, summaryTimer = 0, lastSummaryEmitTs = 0;
  let lastPresetSig = '', lastIndexesSig = '', lastProjectsSig = '', lastReadCtxSig = '', lastLocalViewedRef = null;
  const lastSummarySigs = new Map(), lastRawByCid = new Map();

  function readDesktopProjectOrder() {
    if (!hasWindow()) return null;
    const ord = window.__agySidebarProjectOrder;
    return isRecord(ord) ? ord : null;
  }

  function readDesktopSidebarState() {
    const rawState =
      hasWindow() && window.__agySidebarProjectState && typeof window.__agySidebarProjectState === 'object'
        ? window.__agySidebarProjectState
        : null;
    const collapsedSet = new Set(), expandedSet = new Set();
    if (rawState) {
      for (const k of asList(rawState.collapsedKeys)) { if (k) collapsedSet.add(String(k)); }
      for (const k of asList(rawState.expandedGroupKeys)) { if (k) expandedSet.add(String(k)); }
    } else { for (const key of loadJsonSet(COLLAPSED_PROJS_KEY)) if (key) collapsedSet.add(key); }
    const rootEl = hasDocument() ? document.documentElement : null;
    const rawCap = rawState?.cap && typeof rawState.cap === 'object' ? rawState.cap : null;
    const cap = sidebarCap(rootEl, rawCap);
    const allocByKey = rawState?.allocByKey && typeof rawState.allocByKey === 'object' ? rawState.allocByKey : {};
    return { collapsedSet, expandedSet, cap, allocByKey };
  }

  function enrichDesktopProjects(projects, sbState) {
    return asList(projects).map((p) => {
      if (!isRecord(p)) return p;
      const id = asText(p.id), name = asText(p.name);
      const collapsed = Boolean((id && sbState.collapsedSet.has(id)) || (name && sbState.collapsedSet.has(name)));
      const expandedMore = Boolean((id && sbState.expandedSet.has(id)) || (name && sbState.expandedSet.has(name)));
      const rawLim = id && sbState.allocByKey[id] !== undefined ? sbState.allocByKey[id] : name ? sbState.allocByKey[name] : undefined;
      const numLim = Number(rawLim);
      return {
        ...p,
        collapsed, expandedMore,
        ...(isFiniteNumber(numLim) && numLim > 0 ? { visibleLimit: Math.floor(numLim) } : {}),
      };
    });
  }
  const streams = new Map(); // cascadeId -> { refCount, ap, sub, timer, lastEmitTs, sentStepIdx, sentLen, lastText, lastThinkingLen, lastStatus, lastStepCount }

  let cachedStore = null, cachedLsClient = null, cachedPrefStore = null;
  let cachedActionsCtx = null, cachedSlashCommands = [];

  function safeCall(fn) { try { return fn(); } catch { return undefined; } }

  function isValidStore(cand) { return Boolean(isCallable(cand?.getState) && isCallable(cand.subscribe)); }

  function isValidLsClient(cand) {
    return Boolean(
      cand && typeof cand === 'object' && isCallable(cand.sendUserCascadeMessage) &&
        isCallable(cand.handleCascadeUserInteraction) &&
        isCallable(cand.createAgentStateProviderForConvo) &&
        isCallable(cand.getCascadeTrajectory)
    );
  }

  function isValidPrefStore(cand) {
    if (!cand || !isCallable(cand.getState)) return false;
    const pst = safeCall(() => cand.getState());
    return Boolean(isCallable(pst?.getPrefValue));
  }

  function locateHandles(force = false) {
    if (!force && isValidStore(cachedStore) && isValidLsClient(cachedLsClient)) {
      return { store: cachedStore, lsClient: cachedLsClient, prefStore: cachedPrefStore, actionsCtx: cachedActionsCtx };
    }
    let store = !force && isValidStore(cachedStore) ? cachedStore : null;
    let lsClient = !force && isValidLsClient(cachedLsClient) ? cachedLsClient : null;
    let prefStore = !force && isValidPrefStore(cachedPrefStore) ? cachedPrefStore : null;
    let actionsCtx = !force && isValidActionsCtx(cachedActionsCtx) ? cachedActionsCtx : null;
    if (hasDocument()) {
      const inspectCandidate = (cand) => {
        if (!isRecord(cand)) return;
        if (!store && isValidStore(cand.store)) store = cand.store;
        if (!store && isValidStore(cand) && safeCall(() => cand.getState()?.trajectorySummaries)) store = cand;
        if (!lsClient) {
          if (isValidLsClient(cand)) lsClient = cand;
          else if (isValidLsClient(cand.lsClient)) lsClient = cand.lsClient;
          else if (isValidLsClient(cand.client)) lsClient = cand.client;
        }
        if (!prefStore && isValidPrefStore(cand)) prefStore = cand;
        if (!actionsCtx) {
          if (isValidActionsCtx(cand)) actionsCtx = cand;
          else if (isValidActionsCtx(cand.sidebarActions)) actionsCtx = cand.sidebarActions;
        }
      };
      visitHostFibers(MAX_BFS_NODES, fiber => {
        for (const value of providerValues(fiber, true)) inspectCandidate(value);
        return store && lsClient && prefStore && actionsCtx;
      });
    }
    if (store) cachedStore = store;
    if (lsClient) cachedLsClient = lsClient;
    if (prefStore) cachedPrefStore = prefStore;
    if (actionsCtx) cachedActionsCtx = actionsCtx;
    return { store, lsClient, prefStore, actionsCtx };
  }

  function readPresetInfo(st, prefStore) {
    const rawPreset =
      st?.userStatus?.permissionSettings?.globalPreset ?? st?.userStatus?.permissions?.globalPreset ??
      safeCall(() => prefStore?.getState?.()?.getPrefValue?.('globalPreset')) ??
      safeCall(() => prefStore?.getState?.()?.getPrefValue?.('permissionPreset')) ??
      null;
    const globalPreset = normalizeGlobalPreset(rawPreset);
    const adminControls = toJsonSafe( st?.userStatus?.adminControls ?? st?.userStatus?.permissions?.adminControls ?? null );
    return { globalPreset, adminControls };
  }

  function isConversationActiveInDom(cid) {
    if (!cid || !hasWindow()) return false;
    if (isString(window.location?.pathname) && window.location.pathname.includes(cid)) return true;
    if (window.__ag_watched_cascade_id === cid) return true;
    if (hasDocument()) {
      const selCid = readAttr(pageElement(SEL_CONVERSATION_ROW_SIDEBAR_SELECTED_TRUE), ATTR_CASCADE_ID);
      if (selCid === cid) return true;
    }
    return false;
  }

  function emitEvent(kind, data) {
    if (!active || rtState.disposed || !rpcToken) return false;
    if (!hasWindow() || !isCallable(window.__agRemoteTapEvent)) return false;
    try { window.__agRemoteTapEvent(JSON.stringify({ token: rpcToken, kind, ts: Date.now(), data })); return true; } catch { return false; }
  }

  function collectSubagentStates(parentId, rawSummaries, byParent) {
    const parentHost = parseRemoteConversationRef(parentId)?.hostId;
    const waitingOut = [], runningOut = [], visited = new Set([parentId]);
    const queue = isArray(byParent?.[parentId]) ? [...byParent[parentId]] : [];
    while (queue.length > 0) {
      const childId = queue.shift();
      if (!childId || visited.has(childId)) continue;
      const childRef = parseRemoteConversationRef(childId);
      if (childRef?.hostId !== parentHost) continue;
      visited.add(childId);
      const childSum = summaryGet(rawSummaries, childId);
      if (childSum && !childSum.annotations?.archived) {
        const childTitle = String(childSum.annotations?.title || childSum.summary || childId).trim();
        const childStatus = normalizeSummaryStatus(childSum);
        const remoteChild = childRef ? normalizeSummaryItem(childId, childSum) : null;
        if (isArray(childSum.waitingSteps) && childSum.waitingSteps.length > 0) {
          waitingOut.push(remoteChild || { id: childId, title: childTitle, waitingSteps: normalizeWaitingSteps(childId, childSum.waitingSteps) });
        }
        if (childStatus === 'RUNNING' || childStatus === 'WAITING' || isSummaryBackgroundRunning(childSum)) {
          runningOut.push(remoteChild || { id: childId, title: childTitle, status: childStatus, stepCount: Number(childSum.stepCount || 0), });
        }
      }
      const grand = byParent?.[childId];
      if (isArray(grand)) { for (const g of grand) queue.push(g); }
    }
    return { waitingSubagents: waitingOut, runningSubagents: runningOut };
  }

  function summarySnapshot(st, prefStore) {
    const ts = st.trajectorySummaries || {}, rawSummaries = summariesOf(st);
    const { globalPreset, adminControls } = readPresetInfo(st, prefStore);
    const hasWaitingSteps = normalizeIndexKeys(ts.indexes?.hasWaitingSteps);
    const pinnedKeys = normalizeIndexKeys(ts.indexes?.pinned);
    const pinnedRankMap = new Map(pinnedKeys.map((id, idx) => [id, idx]));
    const projectCtx = buildProjectLookupFromState(st, readDesktopProjectOrder());
    const readCtx = {
      localLastViewedTimes: st.conversation?.localLastViewedTimes || null,
      activeDesktopCid: st.conversation?.convoState?.type === 'active' ? asText(st.conversation.convoState.cascadeId) : '',
      windowFocused: hasDocument() && isCallable(document.hasFocus) ? Boolean(document.hasFocus()) : false,
    };
    const sbState = readDesktopSidebarState();
    const enrichedProjects = enrichDesktopProjects(projectCtx.projects, sbState);
    const byParent = normalizeByParent(ts.indexes?.byParent);

    function itemFor(cid, raw, includeEmptyChildren = false) {
      const item = normalizeSummaryItem(cid, raw, pinnedRankMap, projectCtx, readCtx);
      const { waitingSubagents, runningSubagents } = collectSubagentStates(cid, rawSummaries, byParent);
      const clear = includeEmptyChildren && isArray(byParent[cid]) && byParent[cid].length > 0;
      if (waitingSubagents.length || clear) item.waitingSubagents = waitingSubagents;
      if (runningSubagents.length || clear) item.runningSubagents = runningSubagents;
      return item;
    }
    return { rawSummaries, globalPreset, adminControls, hasWaitingSteps, pinnedKeys, projectCtx, readCtx, sbState, enrichedProjects, byParent, itemFor };
  }

  function flushSummaries(forceAll = false) {
    if (summaryTimer) { clearTimeout(summaryTimer); summaryTimer = 0; }
    if (!active || rtState.disposed) return;
    const { store, prefStore } = locateHandles();
    if (!store) return;
    const st = safeCall(() => store.getState());
    if (!st) return;
    const { rawSummaries, globalPreset, adminControls, hasWaitingSteps, pinnedKeys, projectCtx, readCtx, sbState, enrichedProjects, byParent, itemFor } = summarySnapshot(st, prefStore);
    const presetSig = `${globalPreset ?? ''}|${JSON.stringify(adminControls)}`;
    const indexesSig = `${hasWaitingSteps.join(',')}|${pinnedKeys.join(',')}|${JSON.stringify(byParent)}`;
    const projectsSig = `${projectCtx.projectSortMode || ''}|${JSON.stringify(sbState.cap)}|${enrichedProjects
      .map((p) => `${p.id}:${p.name}:${p.collapsed ? 1 : 0}:${p.expandedMore ? 1 : 0}:${p.visibleLimit || 0}`)
      .join(',')}`;
    const readCtxSig = `${readCtx.activeDesktopCid}|${readCtx.windowFocused ? 1 : 0}`;
    const presetChanged = presetSig !== lastPresetSig, indexesChanged = indexesSig !== lastIndexesSig;
    const projectsChanged = projectsSig !== lastProjectsSig;
    const readCtxChanged = readCtxSig !== lastReadCtxSig || readCtx.localLastViewedTimes !== lastLocalViewedRef;
    if (forceAll) lastRawByCid.clear();
    const changed = [], removed = [], seen = new Set();
    const canSkip = !forceAll && !indexesChanged && !projectsChanged && !readCtxChanged;
    for (const [cid, raw] of summaryEntries(rawSummaries)) {
      if (!raw || raw.annotations?.archived) continue;
      seen.add(cid);
      if (canSkip && !(byParent[cid]?.length) && lastRawByCid.get(cid) === raw && lastSummarySigs.has(cid)) continue;
      lastRawByCid.set(cid, raw);
      const norm = itemFor(cid, raw, true), sig = computeSummarySig(norm);
      if (forceAll || lastSummarySigs.get(cid) !== sig) { lastSummarySigs.set(cid, sig); changed.push(norm); }
    }
    for (const prevId of Array.from(lastSummarySigs.keys())) {
      if (!seen.has(prevId)) { lastSummarySigs.delete(prevId); lastRawByCid.delete(prevId); removed.push(prevId); }
    }
    lastReadCtxSig = readCtxSig;
    lastLocalViewedRef = readCtx.localLastViewedTimes;
    if (forceAll || changed.length > 0 || removed.length > 0 || presetChanged || indexesChanged || projectsChanged) {
      lastPresetSig = presetSig;
      lastIndexesSig = indexesSig;
      lastProjectsSig = projectsSig;
      lastSummaryEmitTs = Date.now();
      emitEvent('summaries', {
        globalPreset, adminControls, changed, removed, hasWaitingSteps, byParent,
        ...(forceAll || projectsChanged
          ? {
              projects: enrichedProjects, sidebarCap: sbState.cap,
              ...(projectCtx.projectSortMode ? { projectSortMode: projectCtx.projectSortMode } : {}),
            }
          : {}),
      });
    }
    queueManager.observeAll();
  }

  function scheduleSummaryFlush() {
    if (!active || rtState.disposed || summaryTimer) return;
    const elapsed = Date.now() - lastSummaryEmitTs;
    const delay = elapsed >= throttleMs ? 0 : Math.max(20, throttleMs - elapsed);
    summaryTimer = setTimeout(() => { summaryTimer = 0; flushSummaries(false); }, delay);
  }

  const STREAM_CHUNK_LIMIT = 48 * 1024;

  function extractStreamState(as) {
    const steps = as?.trajectorySlice?.stepsInSlice || [];
    const last = steps.length > 0 ? steps[steps.length - 1] : null;
    const rawStepIdx = last?.metadata?.sourceTrajectoryStepInfo?.stepIndex;
    const stepIdx = Number.isInteger(Number(rawStepIdx)) ? Number(rawStepIdx) : Math.max(0, steps.length - 1);
    const stepCase = last?.step?.case || '', val = last?.step?.value || {};
    const fullText = stepCase === 'plannerResponse' ? asText(val.modifiedResponse || val.response) : '';
    const thinking = stepCase === 'plannerResponse' ? asText(val.thinking || val.rawThinking) : '';
    const queuedMessages = extractPendingAgentMessages(as);
    return {
      stepIdx, fullText, thinkingLen: thinking.length, status: normalizeStepStatus(as?.status),
      stepCount: steps.length, queuedMessages, queueSig: computeQueuedMessagesSig(queuedMessages),
    };
  }

  function flushStreamEntry(cid, entry) {
    if (entry.timer) { clearTimeout(entry.timer); entry.timer = 0; }
    if (!active || rtState.disposed || !streams.has(cid)) return;
    const as = safeCall(() => entry.ap.getState());
    if (!as) return;
    const next = extractStreamState(as), queueChanged = next.queueSig !== entry.lastQueueSig;
    const changed =
      queueChanged || next.stepIdx !== entry.sentStepIdx || next.fullText.length !== entry.sentLen ||
      next.status !== entry.lastStatus ||
      next.thinkingLen !== entry.lastThinkingLen ||
      next.stepCount !== entry.lastStepCount;
    if (!changed) return;
    const isReset = next.stepIdx !== entry.sentStepIdx || next.fullText.length < entry.sentLen;
    const baseOffset = isReset ? 0 : entry.sentLen;
    const deltaText = isReset ? next.fullText : next.fullText.slice(entry.sentLen);
    entry.sentStepIdx = next.stepIdx;
    entry.sentLen = next.fullText.length;
    entry.lastText = next.fullText;
    entry.lastStatus = next.status;
    entry.lastThinkingLen = next.thinkingLen;
    entry.lastStepCount = next.stepCount;
    entry.lastQueueSig = next.queueSig;
    entry.lastQueuedMessages = next.queuedMessages;
    entry.lastEmitTs = Date.now();
    const combinedQueue = queueChanged ? queueManager.getCombinedQueue(cid) : null;
    queueManager.observeConversation(cid);
    if (deltaText.length <= STREAM_CHUNK_LIMIT) {
      emitEvent('stream', {
        cascadeId: cid, stepIdx: next.stepIdx, offset: baseOffset, chunk: deltaText, reset: isReset,
        status: next.status, thinkingLen: next.thinkingLen, stepCount: next.stepCount,
        ...(queueChanged ? { queuedMessages: combinedQueue } : {}),
        updatedAt: entry.lastEmitTs,
      });
      return;
    }

    for (let pos = 0; pos < deltaText.length; pos += STREAM_CHUNK_LIMIT) {
      const part = deltaText.slice(pos, pos + STREAM_CHUNK_LIMIT);
      emitEvent('stream', {
        cascadeId: cid, stepIdx: next.stepIdx, offset: baseOffset + pos, chunk: part, reset: isReset && pos === 0,
        status: next.status, thinkingLen: next.thinkingLen, stepCount: next.stepCount,
        ...(queueChanged && pos === 0 ? { queuedMessages: combinedQueue } : {}),
        updatedAt: entry.lastEmitTs,
      });
    }
  }

  function disposeStreamEntry(cid) {
    const entry = streams.get(cid);
    if (!entry) return;
    if (entry.timer) { clearTimeout(entry.timer); entry.timer = 0; }
    try { entry.sub?.dispose?.(); } catch {}
    try { entry.ap?.dispose?.(); } catch {}
    streams.delete(cid);
  }

  function enable(opts = {}) {
    if (rtState.disposed) return errorResult('disposed');
    const nextToken = isString(opts?.token) ? opts.token : '';
    if (!nextToken) return errorResult('missing_token');
    const nextThrottle = Number(opts?.throttleMs);
    if (isFiniteNumber(nextThrottle)) { throttleMs = Math.max(100, Math.min(200, Math.round(nextThrottle))); }
    const { store } = locateHandles();
    if (!store) return errorResult('store_unavailable');
    rpcToken = nextToken;
    if (!active) {
      active = true;
      lastSummarySigs.clear();
      lastRawByCid.clear();
      lastPresetSig = '';
      lastIndexesSig = '';
      lastReadCtxSig = '';
      lastLocalViewedRef = null;
      try { storeUnsub = store.subscribe(() => { scheduleSummaryFlush(); }); } catch (err) {
        active = false;
        rpcToken = '';
        return errorResult(String(err?.message || err));
      }
      flushSummaries(true);
    }
    return { ok: true, active: true, activeStreams: Array.from(streams.keys()) };
  }

  function disable() {
    active = false;
    rpcToken = '';
    queueManager.clearAutoTimers?.();
    if (summaryTimer) { clearTimeout(summaryTimer); summaryTimer = 0; }
    if (isCallable(storeUnsub)) { try { storeUnsub(); } catch {} }
    storeUnsub = null;
    for (const cid of Array.from(streams.keys())) { disposeStreamEntry(cid); }
    lastSummarySigs.clear();
    lastRawByCid.clear();
    lastPresetSig = '';
    lastIndexesSig = '';
    lastProjectsSig = '';
    lastReadCtxSig = '';
    lastLocalViewedRef = null;
    return { ok: true, active: false };
  }

  function watch(cid) {
    if (rtState.disposed) return { ok: false, error: 'disposed', activeStreams: [] };
    if (!UUID_RE.test(asText(cid))) {
      return { ok: false, error: 'invalid_cascade_id', activeStreams: Array.from(streams.keys()) };
    }
    if (!active) { return { ok: false, error: 'tap_not_active', activeStreams: Array.from(streams.keys()) }; }
    const existing = streams.get(cid);
    if (existing) { existing.refCount += 1; return { ok: true, watching: true, activeStreams: Array.from(streams.keys()) }; }
    if (streams.size >= MAX_STREAMS) {
      return { ok: false, error: 'max_streams_reached', activeStreams: Array.from(streams.keys()) };
    }
    const { lsClient } = locateHandles();
    if (!lsClient) { return { ok: false, error: KEY_LS_CLIENT_UNAVAILABLE, activeStreams: Array.from(streams.keys()) }; }
    let ap = null, sub = null;
    try {
      ap = lsClient.createAgentStateProviderForConvo(cid, {});
      const entry = {
        refCount: 1, ap, sub: null, timer: 0, lastEmitTs: 0, sentStepIdx: -1, sentLen: 0, lastText: '',
        lastThinkingLen: 0, lastStatus: 'IDLE', lastStepCount: 0, lastQueueSig: '', lastQueuedMessages: [],
      };
      sub = ap.onDidChange(() => {
        if (!active || rtState.disposed || !streams.has(cid)) return;
        if (entry.timer) return;
        const elapsed = Date.now() - entry.lastEmitTs, delay = elapsed >= 100 ? 0 : 100 - elapsed;
        entry.timer = setTimeout(() => { entry.timer = 0; flushStreamEntry(cid, entry); }, delay);
      });
      entry.sub = sub;
      streams.set(cid, entry);
      flushStreamEntry(cid, entry);
      return { ok: true, watching: true, activeStreams: Array.from(streams.keys()) };
    } catch (err) {
      try { sub?.dispose?.(); } catch {}
      try { ap?.dispose?.(); } catch {}
      streams.delete(cid);
      return { ok: false, error: String(err?.message || err), activeStreams: Array.from(streams.keys()) };
    }
  }

  function unwatch(cid, force = false) {
    if (!UUID_RE.test(asText(cid))) {
      return { ok: false, error: 'invalid_cascade_id', activeStreams: Array.from(streams.keys()) };
    }
    const entry = streams.get(cid);
    if (!entry) { return { ok: true, watching: false, activeStreams: Array.from(streams.keys()) }; }
    entry.refCount -= 1;
    if (force || entry.refCount <= 0) { disposeStreamEntry(cid); }
    return { ok: true, watching: streams.has(cid), activeStreams: Array.from(streams.keys()) };
  }

  function getCapabilities() {
    if (rtState.disposed) return errorResult('disposed');
    const { store, lsClient, prefStore } = locateHandles();
    const st = store ? safeCall(() => store.getState()) : null;
    const { globalPreset, adminControls } = readPresetInfo(st, prefStore);
    const agVersion =
      hasWindow() && window.__APP_CONFIG__ && isString(window.__APP_CONFIG__.appVersion)
        ? window.__APP_CONFIG__.appVersion
        : null;
    return {
      ok: true, agVersion, globalPreset, adminControls, tapActive: active,
      activeStreams: Array.from(streams.keys()),
      capabilities: {
        reduxSummaries: Boolean(isCallable(store?.getState)),
        agentStream: Boolean(isCallable(lsClient?.createAgentStateProviderForConvo)),
        sendMessage: Boolean(isCallable(lsClient?.sendUserCascadeMessage)),
        createConversation: Boolean(
          isCallable(rt.projects?.startNewChatInProjectById) ||
            (hasWindow() && isCallable(window.__agyStudio?.startNewChatInProjectById))
        ),
        cancel: Boolean(isCallable(lsClient?.cancelCascadeInvocation)),
        approval: Boolean(isCallable(lsClient?.handleCascadeUserInteraction)),
        compact: Boolean(
          (isCallable(lsClient?.sendUserCascadeMessage)) ||
            (hasWindow() && isCallable((rt.metricsQuota ?? window.__agyStudio)?.triggerConversationCompact))
        ),
        modelSelect: Boolean(isCallable(store?.dispatch)),
        imageAttachments: Boolean(isCallable(lsClient?.sendUserCascadeMessage)), diskRead: true,
      },
      slashCommands: sanitizeSlashCommands(discoverSlashCommandItems()),
    };
  }

  function listSummaries(opts = {}) {
    if (rtState.disposed) return errorResult('disposed');
    const includeSubagents = Boolean(opts && opts.includeSubagents);
    const { store, prefStore } = locateHandles();
    if (!store) return errorResult('store_unavailable');
    const st = safeCall(() => store.getState());
    if (!st) return errorResult('state_unavailable');
    const { rawSummaries, globalPreset, adminControls, hasWaitingSteps, projectCtx, sbState, enrichedProjects, byParent, itemFor } = summarySnapshot(st, prefStore);
    const conversations = [];
    for (const [cid, sum] of summaryEntries(rawSummaries)) {
      if (!sum || sum.annotations?.archived) continue;
      if (!includeSubagents && (sum.trajectoryMetadata?.parentConversationId || sum.parentConversationId)) continue;
      conversations.push(itemFor(cid, sum));
    }
    conversations.sort((a, b) => {
      const wa = a.waitingSteps.length > 0 || (a.waitingSubagents && a.waitingSubagents.length > 0) ? 1 : 0;
      const wb = b.waitingSteps.length > 0 || (b.waitingSubagents && b.waitingSubagents.length > 0) ? 1 : 0;
      if (wa !== wb) return wb - wa;
      const pa = a.pinned ? 1 : 0, pb = b.pinned ? 1 : 0;
      if (pa !== pb) return pb - pa;
      if (pa && pb) {
        const oa = Number.isInteger(a.pinnedOrder) ? a.pinnedOrder : 9999;
        const ob = Number.isInteger(b.pinnedOrder) ? b.pinnedOrder : 9999;
        if (oa !== ob) return oa - ob;
      }
      return asText(b.lastModifiedTime).localeCompare(asText(a.lastModifiedTime));
    });

    return {
      ok: true, source: 'cdp', globalPreset, adminControls, conversations, projects: enrichedProjects,
      sidebarCap: sbState.cap,
      ...(projectCtx.projectSortMode ? { projectSortMode: projectCtx.projectSortMode } : {}),
      hasWaitingSteps, byParent,
    };
  }

  function getSummaryMeta(cid) {
    if (rtState.disposed) return errorResult('disposed');
    if (!UUID_RE.test(asText(cid))) return errorResult('invalid_cascade_id');
    const { store } = locateHandles();
    const st = store ? safeCall(() => store.getState()) : null;
    const sum = summaryGet(st, cid) || null;
    if (!sum) return errorResult('summary_not_found');
    const status = normalizeSummaryStatus(sum), turnActive = isSummaryTurnActive(sum);
    const backgroundRunning = isSummaryBackgroundRunning(sum);
    const waitingSteps = normalizeWaitingSteps(cid, sum.waitingSteps);
    const streamEntry = streams.get(cid);
    const hasStreaming = Boolean(status === 'RUNNING' && streamEntry?.lastText);
    const hasQueueInfo = Boolean(streamEntry || queueManager.hasManagedQueue(cid));
    const queuedMessages = hasQueueInfo ? queueManager.getCombinedQueue(cid) : undefined;
    return {
      ok: true, status, turnActive, backgroundRunning, stepCount: Number(sum.stepCount || 0), waitingSteps,
      hasStreaming,
      ...(hasQueueInfo ? { queuedMessages } : {}),
    };
  }

  async function getSnapshot(cid, opts = {}) {
    if (rtState.disposed) return errorResult('disposed');
    if (!UUID_RE.test(asText(cid))) return errorResult('invalid_cascade_id');
    let { store, lsClient } = locateHandles();
    if (!lsClient) { ({ store, lsClient } = locateHandles(true)); }
    if (!lsClient) return errorResult(KEY_LS_CLIENT_UNAVAILABLE);
    let traj = null;
    try { traj = await lsClient.getCascadeTrajectory({ cascadeId: cid }); } catch {
      ({ store, lsClient } = locateHandles(true));
      if (!lsClient) return errorResult(KEY_LS_CLIENT_UNAVAILABLE);
      try { traj = await lsClient.getCascadeTrajectory({ cascadeId: cid }); } catch (err) { return errorResult(String(err?.message || err || 'trajectory_fetch_failed')); }
    }
    const st = store ? safeCall(() => store.getState()) : null;
    const sum = summaryGet(st, cid) || null;
    const waitingSteps = sum ? normalizeWaitingSteps(cid, sum.waitingSteps) : [];
    const rawSteps = asList(traj?.trajectory?.steps), total = rawSteps.length;
    const beforeIdx = Number.isInteger(opts?.beforeIdx) && opts.beforeIdx >= 0 ? opts.beforeIdx : null;
    const rawLimit = Number.isInteger(Number(opts?.limit)) && Number(opts.limit) > 0 ? Number(opts.limit) : null;
    const requestedLimit = rawLimit !== null ? Math.max(20, Math.min(MAX_STEPS_SNAPSHOT, rawLimit)) : MAX_STEPS_SNAPSHOT;
    const endIdx = beforeIdx !== null ? Math.min(total, beforeIdx) : total;
    const fetchWindow =
      beforeIdx === null && rawLimit !== null && requestedLimit < MAX_STEPS_SNAPSHOT
        ? Math.min(MAX_STEPS_SNAPSHOT, Math.max(requestedLimit, 100))
        : requestedLimit;
    let startIdx = endIdx > fetchWindow ? endIdx - fetchWindow : 0;
    let steps = [];
    for (let i = startIdx; i < endIdx; i++) { steps.push(extractStepRecord(rawSteps[i], i)); }
    if (beforeIdx === null && rawLimit !== null && steps.length > requestedLimit) {
      let visibleCount = 0, cutOffset = steps.length - requestedLimit;
      for (let i = steps.length - 1; i >= 0; i--) {
        const s = steps[i], t = asText(s?.type);
        if (t === 'USER_INPUT' || t === '14' || ((t === 'PLANNER_RESPONSE' || t === '15') && trimText(s?.text))) {
          visibleCount += 1;
        }
        const count = steps.length - i;
        if ((count >= requestedLimit && visibleCount >= 3) || count >= fetchWindow) { cutOffset = i; break; }
      }
      if (cutOffset > 0) { startIdx += cutOffset; steps = steps.slice(cutOffset); }
    }
    let activeStepIndices = null;
    const activeOlderTasks = [];
    if (beforeIdx === null) {
      activeStepIndices = [];
      for (let i = 0; i < total; i++) {
        const st = normalizeStepStatus(rawSteps[i]?.status);
        if (st === 'RUNNING' || st === 'PENDING' || st === 'QUEUED' || st === 'WAITING' || /RUNNING|PENDING|QUEUED|WAITING/.test(st)) {
          activeStepIndices.push(i);
          if (i < startIdx) { const rec = extractStepRecord(rawSteps[i], i); if (rec) activeOlderTasks.push(rec); }
        }
      }
      if (activeStepIndices.length > 64) { activeStepIndices = activeStepIndices.slice(-64); }
      if (activeOlderTasks.length > 16) { activeOlderTasks.splice(0, activeOlderTasks.length - 16); }
    }
    let latestStepPlan = null;
    if (beforeIdx === null && total > 0) {
      const MAX_PLAN_LOOKBACK_STEPS = 2500; // Covers long multi-step plans; cheap pre-filter skips non-plan steps in O(1)
      const minScanIdx = Math.max(0, total - MAX_PLAN_LOOKBACK_STEPS);
      let lastUserIdx = -1;
      for (let i = total - 1; i >= minScanIdx; i--) {
        const raw = rawSteps[i];
        if (!raw) continue;
        const rawType = raw.type ?? raw.stepType;
        if (lastUserIdx < 0 && (rawType === 14 || rawType === 'USER_INPUT' || rawType === 'CORTEX_STEP_TYPE_USER_INPUT')) {
          lastUserIdx = i;
        }
        let rec = null;
        if (i >= startIdx && i < endIdx) { rec = steps[i - startIdx]; } else {
          const metaName = asText(raw?.metadata?.toolCall?.name);
          const planTcs = raw?.step?.value?.toolCalls || raw?.plannerResponse?.toolCalls;
          const maybePlan =
            /update_?steps/i.test(metaName) ||
            (isArray(planTcs) && planTcs.some((tc) => /update_?steps/i.test(asText(tc?.name))));
          if (!maybePlan) continue;
          rec = extractStepRecord(raw, i);
        }
        if (!rec) continue;
        if (lastUserIdx < 0 && (rec.type === 'USER_INPUT' || String(rec.type) === '14')) { lastUserIdx = i; }
        const tcs = asList(rec.toolCalls);
        for (let j = tcs.length - 1; j >= 0; j--) {
          const tc = tcs[j], name = trimText(tc?.name);
          if (!/^(?:.*:)?update_?steps$/i.test(name)) continue;
          try {
            const parsed = isString(tc.args) ? JSON.parse(tc.args) : tc.args;
            let arr = parsed?.steps ?? parsed?.Steps;
            if (isString(arr)) arr = JSON.parse(arr);
            if (isArray(arr) && arr.length > 0) {
              const items = arr .slice(0, 24)
                .map((x) => ({
                  title: trimText(x?.title || x?.Title || x?.description || x?.text).slice(0, 160),
                  status: String(x?.status || x?.Status || 'pending').trim().toLowerCase().slice(0, 24) || 'pending',
                }))
                .filter((x) => x.title);
              if (items.length > 0) { latestStepPlan = { stepIdx: i, items, hasLaterUserTurn: lastUserIdx > i }; break; }
            }
          } catch {}
        }
        if (latestStepPlan) break;
      }
    }
    const streamEntry = streams.get(cid);
    const status = sum
      ? normalizeSummaryStatus(sum)
      : waitingSteps.length > 0 ? 'WAITING' : traj?.status === 2 || traj?.status === 3 || traj?.status === 4 ? 'RUNNING' : 'IDLE';
    const turnActive = sum
      ? isSummaryTurnActive(sum)
      : waitingSteps.length > 0 || traj?.status === 2 || traj?.status === 3 || traj?.status === 4;
    const backgroundRunning = sum ? isSummaryBackgroundRunning(sum) : false;
    let streamingText = status === 'RUNNING' && streamEntry?.lastText ? truncateStr(streamEntry.lastText, 64 * 1024) : '';
    if (!streamingText && steps.length > 0) {
      const last = steps[steps.length - 1];
      if (last.type === 'PLANNER_RESPONSE' && last.status === 'RUNNING') { streamingText = last.text; }
    }
    const lastStepIdx = total > 0 ? total - 1 : null;
    const hasQueueInfo = Boolean(streamEntry || queueManager.hasManagedQueue(cid));
    const queuedMessages = hasQueueInfo ? queueManager.getCombinedQueue(cid) : undefined;
    return {
      ok: true, cascadeId: cid, source: 'cdp', status, turnActive, backgroundRunning, steps, totalSteps: total,
      lastStepIdx,
      ...(isArray(activeStepIndices) ? { activeStepIndices } : {}),
      ...(activeOlderTasks.length > 0 ? { activeOlderTasks } : {}),
      ...(latestStepPlan ? { latestStepPlan } : {}),
      hasMore: startIdx > 0, nextBeforeIdx: startIdx > 0 ? startIdx : null, waitingSteps, streamingText,
      ...(hasQueueInfo ? { queuedMessages } : {}),
    };
  }

  function discoverSlashCommandItems() {
    if (hasDocument()) {
      const boxes = pageElements('[id="antigravity.agentSidePanelInputBox"], [data-testid="agent-input-box"]');
      for (const box of boxes) {
        const valid = visitHostFibers(45, ({ memoizedProps: props }) => {
          if (!isCallable(props?.handleSubmit)) return;
          const items = asList(props.slashCommandItems).filter(x => isRecord(x?.info));
          if (items.length) return items;
        }, box, { ancestors: true });
        if (valid) return cachedSlashCommands = valid;
      }
    }
    return cachedSlashCommands;
  }

  const { listModels, selectModel } = createTapModelController({
    modelApi, locateHandles, safeCall, discoverSlashCommandItems, uuidRe: UUID_RE,
    onManualModelPick: ({ cascadeId, selected }) => rt.sessionModelLock?.recordManualSelection?.(cascadeId, selected),
  });
  const queueManager = createTapQueueManager({
    streams, locateHandles, safeCall, readPresetInfo, discoverSlashCommandItems, emitEvent, flushSummaries,
  });
  const {
    checkOwnsConversation, sendMessage, updateQueuedMessage, deleteQueuedMessage, reorderQueuedMessages,
    sendQueuedMessageNow, mergeSendQueuedMessages, approveInteraction, cancelConversation, compactConversation,
    createConversation, annotateConversation,
  } = createTapWriteActions({
    rt, uuidRe: UUID_RE, streams, locateHandles, safeCall, readPresetInfo, isConversationActiveInDom,
    discoverSlashCommandItems, flushSummaries, queueManager,
  });

  async function setProjectSidebarState(payload) {
    const projectKey = readText(payload?.projectKey), projectName = readText(payload?.projectName);
    if (!projectKey && !projectName) return errorResult('invalid_project_key');
    const hasCollapsed = typeof payload?.collapsed === 'boolean';
    const hasExpandedMore = typeof payload?.expandedMore === 'boolean';
    if (!hasCollapsed && !hasExpandedMore) return errorResult('invalid_project_state');
    const ctl = hasWindow() ? window.__agySidebarProjectControl : null;
    if (!isCallable(ctl?.setProjectState)) return errorResult('sidebar_project_control_unavailable');
    const res = await ctl.setProjectState({
      projectKey, projectName,
      ...(hasCollapsed ? { collapsed: payload.collapsed } : {}),
      ...(hasExpandedMore ? { expandedMore: payload.expandedMore } : {}),
    });
    if (res?.ok === false) return res;
    flushSummaries(true);
    return { ok: true, ...(isRecord(res) ? res : {}) };
  }

  async function invoke(method, payload) {
    if (rtState.disposed) return errorResult('disposed');
    if (!isString(method) || !INVOKE_METHODS.has(method)) { return errorResult('disallowed_invoke_method'); }
    if (!isRecord(payload) || isArray(payload)) { return errorResult('invalid_invoke_payload'); }
    if (payload.cascadeId && !UUID_RE.test(readText(payload.cascadeId))) return errorResult('invalid_cascade_id');
    if (method === 'convo.owns') return checkOwnsConversation(payload);
    if (method === 'convo.create') return createConversation(payload);
    if (method === 'convo.send') return sendMessage(payload);
    if (method === 'convo.queue.update') return updateQueuedMessage(payload);
    if (method === 'convo.queue.delete') return deleteQueuedMessage(payload);
    if (method === 'convo.queue.reorder') return reorderQueuedMessages(payload);
    if (method === 'convo.queue.sendNow') return sendQueuedMessageNow(payload);
    if (method === 'convo.queue.mergeSend') return mergeSendQueuedMessages(payload);
    if (method === 'convo.approve') return approveInteraction(payload);
    if (method === 'convo.cancel') return cancelConversation(payload);
    if (method === 'convo.compact') return compactConversation(payload);
    if (method === 'convo.annotate') return annotateConversation(payload);
    if (method === 'convo.project.state') return setProjectSidebarState(payload);
    if (method === 'models.list') return listModels(payload);
    if (method === 'models.select') return selectModel(payload);
    return errorResult('disallowed_invoke_method');
  }

  const api = {
    enable, disable, watch, unwatch, getCapabilities, listSummaries, getSummaryMeta, getSnapshot, invoke,
    notifyProjectOrderChanged: () => scheduleSummaryFlush(),
  };
  if (hasWindow()) { window.__agRemoteTap = api; }

  function dispose() {
    queueManager.dispose();
    disable();
    cachedStore = null;
    cachedLsClient = null;
    cachedPrefStore = null;
    cachedActionsCtx = null;
    cachedSlashCommands = [];
    if (hasWindow() && window.__agRemoteTap === api) { window.__agRemoteTap = null; }
  }

  return { dispose };
}
