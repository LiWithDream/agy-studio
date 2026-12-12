/**
 * Dormant-by-default Renderer Tap for MAGA Remote Control.
 * Zero MutationObserver, zero DOM mutations. Discovers Redux store & lsClient
 * via duck-typed BFS from #root only when queried or enabled.
 */
import { REMOTE_WRITE_ACTIONS } from '../../../remote/shared/protocol.mjs';
import {
  buildProjectLookupFromState,
  computeQueuedMessagesSig,
  computeSummarySig,
  extractPendingAgentMessages,
  extractStepRecord,
  isSummaryBackgroundRunning,
  isSummaryTurnActive,
  isValidActionsCtx,
  normalizeByParent,
  normalizeGlobalPreset,
  normalizeIndexKeys,
  normalizeStepStatus,
  normalizeSummaryItem,
  normalizeSummaryStatus,
  normalizeWaitingSteps,
  sanitizeSlashCommands,
  toJsonSafe,
  truncateStr,
} from './remote-tap-helpers.mjs';
import { createTapModelController } from './remote-tap-models.mjs';
import { createTapWriteActions } from './remote-tap-actions.mjs';
import { createTapQueueManager } from './remote-tap-queue.mjs';

export function createRemoteTapModule(rt, modelApi = null) {
  const { state: rtState } = rt;
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const MAX_BFS_NODES = 2500;
  const MAX_STREAMS = 3;
  const MAX_STEPS_SNAPSHOT = 200;
  const INVOKE_METHODS = new Set([
    'convo.owns',
    'convo.project.state',
    'models.list',
    ...[
      'convo.create',
      'convo.send',
      'convo.queue.update',
      'convo.queue.delete',
      'convo.queue.reorder',
      'convo.queue.sendNow',
      'convo.queue.mergeSend',
      'convo.approve',
      'convo.cancel',
      'convo.compact',
      'convo.annotate',
      'models.select',
    ].filter((m) => REMOTE_WRITE_ACTIONS.has(m)),
  ]);

  let active = false;
  let rpcToken = '';
  let throttleMs = 150;
  let storeUnsub = null;
  let summaryTimer = 0;
  let lastSummaryEmitTs = 0;
  let lastPresetSig = '';
  let lastIndexesSig = '';
  let lastProjectsSig = '';
  const lastSummarySigs = new Map();

  function readDesktopProjectOrder() {
    if (typeof window === 'undefined') return null;
    const ord = window.__agySidebarProjectOrder;
    return ord && typeof ord === 'object' ? ord : null;
  }

  function readDesktopSidebarState() {
    const rawState =
      typeof window !== 'undefined' && window.__agySidebarProjectState && typeof window.__agySidebarProjectState === 'object'
        ? window.__agySidebarProjectState
        : null;
    const collapsedSet = new Set();
    const expandedSet = new Set();
    if (rawState) {
      for (const k of Array.isArray(rawState.collapsedKeys) ? rawState.collapsedKeys : []) {
        if (k) collapsedSet.add(String(k));
      }
      for (const k of Array.isArray(rawState.expandedGroupKeys) ? rawState.expandedGroupKeys : []) {
        if (k) expandedSet.add(String(k));
      }
    } else {
      try {
        const raw = typeof localStorage === 'object' && localStorage ? localStorage.getItem('agy_sbp_collapsed_v1') : null;
        const arr = raw ? JSON.parse(raw) : [];
        if (Array.isArray(arr)) {
          for (const k of arr) if (typeof k === 'string' && k) collapsedSet.add(k);
        }
      } catch {}
    }
    const rootEl = typeof document !== 'undefined' ? document.documentElement : null;
    const rawCap = rawState?.cap && typeof rawState.cap === 'object' ? rawState.cap : null;
    const attrOn = rootEl?.getAttribute?.('data-agy-sb-cap');
    const rawPer = rootEl?.getAttribute?.('data-agy-sb-cap-per');
    const rawTot = rootEl?.getAttribute?.('data-agy-sb-cap-total');
    const parseNonNeg = (v, def) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Math.max(0, Math.round(Number(v))) : def);
    const cap = rawCap
      ? {
          enabled: rawCap.enabled !== false,
          maxPerProject: parseNonNeg(rawCap.maxPerProject, 4),
          maxTotal: parseNonNeg(rawCap.maxTotal, 8),
        }
      : {
          enabled: attrOn !== '0',
          maxPerProject: parseNonNeg(rawPer, 4),
          maxTotal: parseNonNeg(rawTot, 8),
        };
    const allocByKey = rawState?.allocByKey && typeof rawState.allocByKey === 'object' ? rawState.allocByKey : {};
    return { collapsedSet, expandedSet, cap, allocByKey };
  }

  function enrichDesktopProjects(projects, sbState) {
    return (Array.isArray(projects) ? projects : []).map((p) => {
      if (!p || typeof p !== 'object') return p;
      const id = String(p.id || '');
      const name = String(p.name || '');
      const collapsed = Boolean((id && sbState.collapsedSet.has(id)) || (name && sbState.collapsedSet.has(name)));
      const expandedMore = Boolean((id && sbState.expandedSet.has(id)) || (name && sbState.expandedSet.has(name)));
      const rawLim = id && sbState.allocByKey[id] !== undefined ? sbState.allocByKey[id] : name ? sbState.allocByKey[name] : undefined;
      const numLim = Number(rawLim);
      return {
        ...p,
        collapsed,
        expandedMore,
        ...(Number.isFinite(numLim) && numLim > 0 ? { visibleLimit: Math.floor(numLim) } : {}),
      };
    });
  }
  const streams = new Map(); // cascadeId -> { refCount, ap, sub, timer, lastEmitTs, sentStepIdx, sentLen, lastText, lastThinkingLen, lastStatus, lastStepCount }

  let cachedStore = null;
  let cachedLsClient = null;
  let cachedPrefStore = null;
  let cachedActionsCtx = null;
  let cachedSlashCommands = [];

  function safeCall(fn) {
    try {
      return fn();
    } catch {
      return undefined;
    }
  }

  function isValidStore(cand) {
    return Boolean(cand && typeof cand.getState === 'function' && typeof cand.subscribe === 'function');
  }

  function isValidLsClient(cand) {
    return Boolean(
      cand &&
        typeof cand === 'object' &&
        typeof cand.sendUserCascadeMessage === 'function' &&
        typeof cand.handleCascadeUserInteraction === 'function' &&
        typeof cand.createAgentStateProviderForConvo === 'function' &&
        typeof cand.getCascadeTrajectory === 'function'
    );
  }

  function isValidPrefStore(cand) {
    if (!cand || typeof cand.getState !== 'function') return false;
    const pst = safeCall(() => cand.getState());
    return Boolean(pst && typeof pst.getPrefValue === 'function');
  }

  function locateHandles(force = false) {
    if (!force && isValidStore(cachedStore) && isValidLsClient(cachedLsClient)) {
      return { store: cachedStore, lsClient: cachedLsClient, prefStore: cachedPrefStore, actionsCtx: cachedActionsCtx };
    }
    let store = !force && isValidStore(cachedStore) ? cachedStore : null;
    let lsClient = !force && isValidLsClient(cachedLsClient) ? cachedLsClient : null;
    let prefStore = !force && isValidPrefStore(cachedPrefStore) ? cachedPrefStore : null;
    let actionsCtx = !force && isValidActionsCtx(cachedActionsCtx) ? cachedActionsCtx : null;

    if (typeof document !== 'undefined') {
      const root = document.getElementById('root') || (document.body && document.body.firstElementChild);
      const fk = root && Object.keys(root).find((k) => k.startsWith('__reactContainer') || k.startsWith('__reactFiber'));
      const start = fk ? root[fk] : null;
      if (start) {
        const queue = [start];
        const seen = new Set();
        const inspectCandidate = (cand) => {
          if (!cand || typeof cand !== 'object') return;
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

        while (queue.length && seen.size < MAX_BFS_NODES) {
          const f = queue.shift();
          if (!f || seen.has(f)) continue;
          seen.add(f);

          const mp = f.memoizedProps;
          if (mp) {
            inspectCandidate(mp);
            if (mp.value) inspectCandidate(mp.value);
          }
          for (let dep = f.dependencies && f.dependencies.firstContext; dep; dep = dep.next) {
            inspectCandidate(dep.memoizedValue);
          }
          if (f.memoizedState) {
            let s = f.memoizedState;
            for (let k = 0; k < 15 && s; k++, s = s.next) {
              inspectCandidate(s.memoizedState);
            }
          }
          if (store && lsClient && prefStore && actionsCtx) break;
          if (f.child) queue.push(f.child);
          if (f.sibling) queue.push(f.sibling);
        }
      }
    }

    if (store) cachedStore = store;
    if (lsClient) cachedLsClient = lsClient;
    if (prefStore) cachedPrefStore = prefStore;
    if (actionsCtx) cachedActionsCtx = actionsCtx;
    return { store, lsClient, prefStore, actionsCtx };
  }

  function readPresetInfo(st, prefStore) {
    const rawPreset =
      st?.userStatus?.permissionSettings?.globalPreset ??
      st?.userStatus?.permissions?.globalPreset ??
      safeCall(() => prefStore?.getState?.()?.getPrefValue?.('globalPreset')) ??
      safeCall(() => prefStore?.getState?.()?.getPrefValue?.('permissionPreset')) ??
      null;
    const globalPreset = normalizeGlobalPreset(rawPreset);
    const adminControls = toJsonSafe(
      st?.userStatus?.adminControls ?? st?.userStatus?.permissions?.adminControls ?? null
    );
    return { globalPreset, adminControls };
  }

  function isConversationActiveInDom(cid) {
    if (!cid || typeof window === 'undefined') return false;
    if (typeof window.location?.pathname === 'string' && window.location.pathname.includes(cid)) return true;
    if (window.__ag_watched_cascade_id === cid) return true;
    if (typeof document !== 'undefined') {
      const selCid = document
        .querySelector('[data-testid="conversation-row-sidebar"][data-selected="true"]')
        ?.getAttribute('data-cascade-id');
      if (selCid === cid) return true;
    }
    return false;
  }

  function emitEvent(kind, data) {
    if (!active || rtState.disposed || !rpcToken) return false;
    if (typeof window === 'undefined' || typeof window.__agRemoteTapEvent !== 'function') return false;
    try {
      window.__agRemoteTapEvent(
        JSON.stringify({
          token: rpcToken,
          kind,
          ts: Date.now(),
          data,
        })
      );
      return true;
    } catch {
      return false;
    }
  }

  function collectSubagentStates(parentId, rawSummaries, byParent) {
    const waitingOut = [];
    const runningOut = [];
    const visited = new Set([parentId]);
    const queue = Array.isArray(byParent?.[parentId]) ? [...byParent[parentId]] : [];
    while (queue.length > 0) {
      const childId = queue.shift();
      if (!childId || visited.has(childId)) continue;
      visited.add(childId);
      const childSum = rawSummaries?.[childId];
      if (childSum && !childSum.annotations?.archived) {
        const childTitle = String(childSum.annotations?.title || childSum.summary || childId).trim();
        const childStatus = normalizeSummaryStatus(childSum);
        if (Array.isArray(childSum.waitingSteps) && childSum.waitingSteps.length > 0) {
          waitingOut.push({
            id: childId,
            title: childTitle,
            waitingSteps: normalizeWaitingSteps(childId, childSum.waitingSteps),
          });
        }
        if (childStatus === 'RUNNING' || childStatus === 'WAITING' || isSummaryBackgroundRunning(childSum)) {
          runningOut.push({
            id: childId,
            title: childTitle,
            status: childStatus,
            stepCount: Number(childSum.stepCount || 0),
          });
        }
      }
      const grand = byParent?.[childId];
      if (Array.isArray(grand)) {
        for (const g of grand) queue.push(g);
      }
    }
    return { waitingSubagents: waitingOut, runningSubagents: runningOut };
  }

  function flushSummaries(forceAll = false) {
    if (summaryTimer) {
      clearTimeout(summaryTimer);
      summaryTimer = 0;
    }
    if (!active || rtState.disposed) return;
    const { store, prefStore } = locateHandles();
    if (!store) return;
    const st = safeCall(() => store.getState());
    if (!st) return;

    const ts = st.trajectorySummaries || {};
    const rawSummaries = ts.summaries || {};
    const { globalPreset, adminControls } = readPresetInfo(st, prefStore);
    const hasWaitingSteps = normalizeIndexKeys(ts.indexes?.hasWaitingSteps);
    const pinnedKeys = normalizeIndexKeys(ts.indexes?.pinned);
    const pinnedRankMap = new Map(pinnedKeys.map((id, idx) => [id, idx]));
    const projectCtx = buildProjectLookupFromState(st, readDesktopProjectOrder());
    const readCtx = {
      localLastViewedTimes: st.conversation?.localLastViewedTimes || null,
      activeDesktopCid: st.conversation?.convoState?.type === 'active' ? String(st.conversation.convoState.cascadeId || '') : '',
      windowFocused: typeof document !== 'undefined' && typeof document.hasFocus === 'function' ? Boolean(document.hasFocus()) : false,
    };
    const sbState = readDesktopSidebarState();
    const enrichedProjects = enrichDesktopProjects(projectCtx.projects, sbState);
    const byParent = normalizeByParent(ts.indexes?.byParent);

    const presetSig = `${globalPreset ?? ''}|${JSON.stringify(adminControls)}`;
    const indexesSig = `${hasWaitingSteps.join(',')}|${pinnedKeys.join(',')}|${JSON.stringify(byParent)}`;
    const projectsSig = `${projectCtx.projectSortMode || ''}|${JSON.stringify(sbState.cap)}|${enrichedProjects
      .map((p) => `${p.id}:${p.name}:${p.collapsed ? 1 : 0}:${p.expandedMore ? 1 : 0}:${p.visibleLimit || 0}`)
      .join(',')}`;
    const changed = [];
    const removed = [];
    const seen = new Set();

    for (const cid of Object.keys(rawSummaries)) {
      const raw = rawSummaries[cid];
      if (!raw || raw.annotations?.archived) continue;
      seen.add(cid);
      const norm = normalizeSummaryItem(cid, raw, pinnedRankMap, projectCtx, readCtx);
      const { waitingSubagents, runningSubagents } = collectSubagentStates(cid, rawSummaries, byParent);
      const hasChildren = Array.isArray(byParent[cid]) && byParent[cid].length > 0;
      if (waitingSubagents.length > 0 || hasChildren) norm.waitingSubagents = waitingSubagents;
      if (runningSubagents.length > 0 || hasChildren) norm.runningSubagents = runningSubagents;
      const sig = computeSummarySig(norm);
      if (forceAll || lastSummarySigs.get(cid) !== sig) {
        lastSummarySigs.set(cid, sig);
        changed.push(norm);
      }
    }
    for (const prevId of Array.from(lastSummarySigs.keys())) {
      if (!seen.has(prevId)) {
        lastSummarySigs.delete(prevId);
        removed.push(prevId);
      }
    }

    const presetChanged = presetSig !== lastPresetSig;
    const indexesChanged = indexesSig !== lastIndexesSig;
    const projectsChanged = projectsSig !== lastProjectsSig;
    if (forceAll || changed.length > 0 || removed.length > 0 || presetChanged || indexesChanged || projectsChanged) {
      lastPresetSig = presetSig;
      lastIndexesSig = indexesSig;
      lastProjectsSig = projectsSig;
      lastSummaryEmitTs = Date.now();
      emitEvent('summaries', {
        globalPreset,
        adminControls,
        changed,
        removed,
        hasWaitingSteps,
        byParent,
        ...(forceAll || projectsChanged
          ? {
              projects: enrichedProjects,
              sidebarCap: sbState.cap,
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
    summaryTimer = setTimeout(() => {
      summaryTimer = 0;
      flushSummaries(false);
    }, delay);
  }

  const STREAM_CHUNK_LIMIT = 48 * 1024;

  function extractStreamState(as) {
    const steps = as?.trajectorySlice?.stepsInSlice || [];
    const last = steps.length > 0 ? steps[steps.length - 1] : null;
    const rawStepIdx = last?.metadata?.sourceTrajectoryStepInfo?.stepIndex;
    const stepIdx = Number.isInteger(Number(rawStepIdx)) ? Number(rawStepIdx) : Math.max(0, steps.length - 1);
    const stepCase = last?.step?.case || '';
    const val = last?.step?.value || {};
    const fullText = stepCase === 'plannerResponse' ? String(val.modifiedResponse || val.response || '') : '';
    const thinking = stepCase === 'plannerResponse' ? String(val.thinking || val.rawThinking || '') : '';
    const queuedMessages = extractPendingAgentMessages(as);
    return {
      stepIdx,
      fullText,
      thinkingLen: thinking.length,
      status: normalizeStepStatus(as?.status),
      stepCount: steps.length,
      queuedMessages,
      queueSig: computeQueuedMessagesSig(queuedMessages),
    };
  }

  function flushStreamEntry(cid, entry) {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = 0;
    }
    if (!active || rtState.disposed || !streams.has(cid)) return;
    const as = safeCall(() => entry.ap.getState());
    if (!as) return;
    const next = extractStreamState(as);
    const queueChanged = next.queueSig !== entry.lastQueueSig;
    const changed =
      queueChanged ||
      next.stepIdx !== entry.sentStepIdx ||
      next.fullText.length !== entry.sentLen ||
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
        cascadeId: cid,
        stepIdx: next.stepIdx,
        offset: baseOffset,
        chunk: deltaText,
        reset: isReset,
        status: next.status,
        thinkingLen: next.thinkingLen,
        stepCount: next.stepCount,
        ...(queueChanged ? { queuedMessages: combinedQueue } : {}),
        updatedAt: entry.lastEmitTs,
      });
      return;
    }

    for (let pos = 0; pos < deltaText.length; pos += STREAM_CHUNK_LIMIT) {
      const part = deltaText.slice(pos, pos + STREAM_CHUNK_LIMIT);
      emitEvent('stream', {
        cascadeId: cid,
        stepIdx: next.stepIdx,
        offset: baseOffset + pos,
        chunk: part,
        reset: isReset && pos === 0,
        status: next.status,
        thinkingLen: next.thinkingLen,
        stepCount: next.stepCount,
        ...(queueChanged && pos === 0 ? { queuedMessages: combinedQueue } : {}),
        updatedAt: entry.lastEmitTs,
      });
    }
  }

  function disposeStreamEntry(cid) {
    const entry = streams.get(cid);
    if (!entry) return;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = 0;
    }
    try {
      entry.sub?.dispose?.();
    } catch {}
    try {
      entry.ap?.dispose?.();
    } catch {}
    streams.delete(cid);
  }

  function enable(opts = {}) {
    if (rtState.disposed) return { ok: false, error: 'disposed' };
    const nextToken = typeof opts?.token === 'string' ? opts.token : '';
    if (!nextToken) return { ok: false, error: 'missing_token' };
    const nextThrottle = Number(opts?.throttleMs);
    if (Number.isFinite(nextThrottle)) {
      throttleMs = Math.max(100, Math.min(200, Math.round(nextThrottle)));
    }

    const { store } = locateHandles();
    if (!store) return { ok: false, error: 'store_unavailable' };

    rpcToken = nextToken;
    if (!active) {
      active = true;
      lastSummarySigs.clear();
      lastPresetSig = '';
      lastIndexesSig = '';
      try {
        storeUnsub = store.subscribe(() => {
          scheduleSummaryFlush();
        });
      } catch (err) {
        active = false;
        rpcToken = '';
        return { ok: false, error: String(err?.message || err) };
      }
      flushSummaries(true);
    }
    return {
      ok: true,
      active: true,
      activeStreams: Array.from(streams.keys()),
    };
  }

  function disable() {
    active = false;
    rpcToken = '';
    queueManager.clearAutoTimers?.();
    if (summaryTimer) {
      clearTimeout(summaryTimer);
      summaryTimer = 0;
    }
    if (typeof storeUnsub === 'function') {
      try {
        storeUnsub();
      } catch {}
    }
    storeUnsub = null;
    for (const cid of Array.from(streams.keys())) {
      disposeStreamEntry(cid);
    }
    lastSummarySigs.clear();
    lastPresetSig = '';
    lastIndexesSig = '';
    lastProjectsSig = '';
    return { ok: true, active: false };
  }

  function watch(cid) {
    if (rtState.disposed) return { ok: false, error: 'disposed', activeStreams: [] };
    if (!UUID_RE.test(String(cid || ''))) {
      return { ok: false, error: 'invalid_cascade_id', activeStreams: Array.from(streams.keys()) };
    }
    if (!active) {
      return { ok: false, error: 'tap_not_active', activeStreams: Array.from(streams.keys()) };
    }
    const existing = streams.get(cid);
    if (existing) {
      existing.refCount += 1;
      return { ok: true, watching: true, activeStreams: Array.from(streams.keys()) };
    }
    if (streams.size >= MAX_STREAMS) {
      return { ok: false, error: 'max_streams_reached', activeStreams: Array.from(streams.keys()) };
    }

    const { lsClient } = locateHandles();
    if (!lsClient) {
      return { ok: false, error: 'ls_client_unavailable', activeStreams: Array.from(streams.keys()) };
    }

    let ap = null;
    let sub = null;
    try {
      ap = lsClient.createAgentStateProviderForConvo(cid, {});
      const entry = {
        refCount: 1,
        ap,
        sub: null,
        timer: 0,
        lastEmitTs: 0,
        sentStepIdx: -1,
        sentLen: 0,
        lastText: '',
        lastThinkingLen: 0,
        lastStatus: 'IDLE',
        lastStepCount: 0,
        lastQueueSig: '',
        lastQueuedMessages: [],
      };
      sub = ap.onDidChange(() => {
        if (!active || rtState.disposed || !streams.has(cid)) return;
        if (entry.timer) return;
        const elapsed = Date.now() - entry.lastEmitTs;
        const delay = elapsed >= 100 ? 0 : 100 - elapsed;
        entry.timer = setTimeout(() => {
          entry.timer = 0;
          flushStreamEntry(cid, entry);
        }, delay);
      });
      entry.sub = sub;
      streams.set(cid, entry);
      flushStreamEntry(cid, entry);
      return { ok: true, watching: true, activeStreams: Array.from(streams.keys()) };
    } catch (err) {
      try {
        sub?.dispose?.();
      } catch {}
      try {
        ap?.dispose?.();
      } catch {}
      streams.delete(cid);
      return { ok: false, error: String(err?.message || err), activeStreams: Array.from(streams.keys()) };
    }
  }

  function unwatch(cid, force = false) {
    if (!UUID_RE.test(String(cid || ''))) {
      return { ok: false, error: 'invalid_cascade_id', activeStreams: Array.from(streams.keys()) };
    }
    const entry = streams.get(cid);
    if (!entry) {
      return { ok: true, watching: false, activeStreams: Array.from(streams.keys()) };
    }
    entry.refCount -= 1;
    if (force || entry.refCount <= 0) {
      disposeStreamEntry(cid);
    }
    return { ok: true, watching: streams.has(cid), activeStreams: Array.from(streams.keys()) };
  }

  function getCapabilities() {
    if (rtState.disposed) return { ok: false, error: 'disposed' };
    const { store, lsClient, prefStore } = locateHandles();
    const st = store ? safeCall(() => store.getState()) : null;
    const { globalPreset, adminControls } = readPresetInfo(st, prefStore);
    const agVersion =
      typeof window !== 'undefined' && window.__APP_CONFIG__ && typeof window.__APP_CONFIG__.appVersion === 'string'
        ? window.__APP_CONFIG__.appVersion
        : null;
    return {
      ok: true,
      agVersion,
      globalPreset,
      adminControls,
      tapActive: active,
      activeStreams: Array.from(streams.keys()),
      capabilities: {
        reduxSummaries: Boolean(store && typeof store.getState === 'function'),
        agentStream: Boolean(lsClient && typeof lsClient.createAgentStateProviderForConvo === 'function'),
        sendMessage: Boolean(lsClient && typeof lsClient.sendUserCascadeMessage === 'function'),
        createConversation: Boolean(
          typeof rt?.hooks?.startNewChatInProjectById === 'function' ||
            (typeof window !== 'undefined' && typeof window.__agClaudeUxBridge?.startNewChatInProjectById === 'function')
        ),
        cancel: Boolean(lsClient && typeof lsClient.cancelCascadeInvocation === 'function'),
        approval: Boolean(lsClient && typeof lsClient.handleCascadeUserInteraction === 'function'),
        compact: Boolean(
          (lsClient && typeof lsClient.sendUserCascadeMessage === 'function') ||
            (typeof window !== 'undefined' &&
              typeof window.__agClaudeUxBridge?.triggerConversationCompact === 'function')
        ),
        modelSelect: Boolean(store && typeof store.dispatch === 'function'),
        imageAttachments: Boolean(lsClient && typeof lsClient.sendUserCascadeMessage === 'function'),
        diskRead: true,
      },
      slashCommands: sanitizeSlashCommands(discoverSlashCommandItems()),
    };
  }

  function listSummaries(opts = {}) {
    if (rtState.disposed) return { ok: false, error: 'disposed' };
    const includeSubagents = Boolean(opts && opts.includeSubagents);
    const { store, prefStore } = locateHandles();
    if (!store) return { ok: false, error: 'store_unavailable' };
    const st = safeCall(() => store.getState());
    if (!st) return { ok: false, error: 'state_unavailable' };
    const { globalPreset, adminControls } = readPresetInfo(st, prefStore);
    const rawSummaries = st.trajectorySummaries?.summaries || {};
    const pinnedKeys = normalizeIndexKeys(st.trajectorySummaries?.indexes?.pinned);
    const pinnedRankMap = new Map(pinnedKeys.map((id, idx) => [id, idx]));
    const projectCtx = buildProjectLookupFromState(st, readDesktopProjectOrder());
    const readCtx = {
      localLastViewedTimes: st.conversation?.localLastViewedTimes || null,
      activeDesktopCid: st.conversation?.convoState?.type === 'active' ? String(st.conversation.convoState.cascadeId || '') : '',
      windowFocused: typeof document !== 'undefined' && typeof document.hasFocus === 'function' ? Boolean(document.hasFocus()) : false,
    };
    const sbState = readDesktopSidebarState();
    const enrichedProjects = enrichDesktopProjects(projectCtx.projects, sbState);
    const byParent = normalizeByParent(st.trajectorySummaries?.indexes?.byParent);
    const conversations = [];

    for (const cid of Object.keys(rawSummaries)) {
      const sum = rawSummaries[cid];
      if (!sum || sum.annotations?.archived) continue;
      if (!includeSubagents && sum.trajectoryMetadata?.parentConversationId) continue;
      const item = normalizeSummaryItem(cid, sum, pinnedRankMap, projectCtx, readCtx);
      const { waitingSubagents, runningSubagents } = collectSubagentStates(cid, rawSummaries, byParent);
      if (waitingSubagents.length > 0) item.waitingSubagents = waitingSubagents;
      if (runningSubagents.length > 0) item.runningSubagents = runningSubagents;
      conversations.push(item);
    }

    conversations.sort((a, b) => {
      const wa = a.waitingSteps.length > 0 || (a.waitingSubagents && a.waitingSubagents.length > 0) ? 1 : 0;
      const wb = b.waitingSteps.length > 0 || (b.waitingSubagents && b.waitingSubagents.length > 0) ? 1 : 0;
      if (wa !== wb) return wb - wa;
      const pa = a.pinned ? 1 : 0;
      const pb = b.pinned ? 1 : 0;
      if (pa !== pb) return pb - pa;
      if (pa && pb) {
        const oa = Number.isInteger(a.pinnedOrder) ? a.pinnedOrder : 9999;
        const ob = Number.isInteger(b.pinnedOrder) ? b.pinnedOrder : 9999;
        if (oa !== ob) return oa - ob;
      }
      return String(b.lastModifiedTime || '').localeCompare(String(a.lastModifiedTime || ''));
    });

    return {
      ok: true,
      source: 'cdp',
      globalPreset,
      adminControls,
      conversations,
      projects: enrichedProjects,
      sidebarCap: sbState.cap,
      ...(projectCtx.projectSortMode ? { projectSortMode: projectCtx.projectSortMode } : {}),
      hasWaitingSteps: normalizeIndexKeys(st.trajectorySummaries?.indexes?.hasWaitingSteps),
      byParent,
    };
  }

  function getSummaryMeta(cid) {
    if (rtState.disposed) return { ok: false, error: 'disposed' };
    if (!UUID_RE.test(String(cid || ''))) return { ok: false, error: 'invalid_cascade_id' };
    const { store } = locateHandles();
    const st = store ? safeCall(() => store.getState()) : null;
    const sum = st?.trajectorySummaries?.summaries?.[cid] || null;
    if (!sum) return { ok: false, error: 'summary_not_found' };
    const status = normalizeSummaryStatus(sum);
    const turnActive = isSummaryTurnActive(sum);
    const backgroundRunning = isSummaryBackgroundRunning(sum);
    const waitingSteps = normalizeWaitingSteps(cid, sum.waitingSteps);
    const streamEntry = streams.get(cid);
    const hasStreaming = Boolean(status === 'RUNNING' && streamEntry?.lastText);
    const hasQueueInfo = Boolean(streamEntry || queueManager.hasManagedQueue(cid));
    const queuedMessages = hasQueueInfo ? queueManager.getCombinedQueue(cid) : undefined;
    return {
      ok: true,
      status,
      turnActive,
      backgroundRunning,
      stepCount: Number(sum.stepCount || 0),
      waitingSteps,
      hasStreaming,
      ...(hasQueueInfo ? { queuedMessages } : {}),
    };
  }

  async function getSnapshot(cid, opts = {}) {
    if (rtState.disposed) return { ok: false, error: 'disposed' };
    if (!UUID_RE.test(String(cid || ''))) return { ok: false, error: 'invalid_cascade_id' };
    let { store, lsClient } = locateHandles();
    if (!lsClient) {
      ({ store, lsClient } = locateHandles(true));
    }
    if (!lsClient) return { ok: false, error: 'ls_client_unavailable' };

    let traj = null;
    try {
      traj = await lsClient.getCascadeTrajectory({ cascadeId: cid });
    } catch {
      ({ store, lsClient } = locateHandles(true));
      if (!lsClient) return { ok: false, error: 'ls_client_unavailable' };
      try {
        traj = await lsClient.getCascadeTrajectory({ cascadeId: cid });
      } catch (err) {
        return { ok: false, error: String(err?.message || err || 'trajectory_fetch_failed') };
      }
    }

    const st = store ? safeCall(() => store.getState()) : null;
    const sum = st?.trajectorySummaries?.summaries?.[cid] || null;
    const waitingSteps = sum ? normalizeWaitingSteps(cid, sum.waitingSteps) : [];

    const rawSteps = Array.isArray(traj?.trajectory?.steps) ? traj.trajectory.steps : [];
    const total = rawSteps.length;
    const beforeIdx = Number.isInteger(opts?.beforeIdx) && opts.beforeIdx >= 0 ? opts.beforeIdx : null;
    const rawLimit = Number.isInteger(Number(opts?.limit)) && Number(opts.limit) > 0 ? Number(opts.limit) : null;
    const requestedLimit =
      rawLimit !== null ? Math.max(20, Math.min(MAX_STEPS_SNAPSHOT, rawLimit)) : MAX_STEPS_SNAPSHOT;
    const endIdx = beforeIdx !== null ? Math.min(total, beforeIdx) : total;
    const fetchWindow =
      beforeIdx === null && rawLimit !== null && requestedLimit < MAX_STEPS_SNAPSHOT
        ? Math.min(MAX_STEPS_SNAPSHOT, Math.max(requestedLimit, 100))
        : requestedLimit;
    let startIdx = endIdx > fetchWindow ? endIdx - fetchWindow : 0;
    let steps = [];
    for (let i = startIdx; i < endIdx; i++) {
      steps.push(extractStepRecord(rawSteps[i], i));
    }
    if (beforeIdx === null && rawLimit !== null && steps.length > requestedLimit) {
      let visibleCount = 0;
      let cutOffset = steps.length - requestedLimit;
      for (let i = steps.length - 1; i >= 0; i--) {
        const s = steps[i];
        const t = String(s?.type || '');
        if (t === 'USER_INPUT' || t === '14' || ((t === 'PLANNER_RESPONSE' || t === '15') && String(s?.text || '').trim())) {
          visibleCount += 1;
        }
        const count = steps.length - i;
        if ((count >= requestedLimit && visibleCount >= 3) || count >= fetchWindow) {
          cutOffset = i;
          break;
        }
      }
      if (cutOffset > 0) {
        startIdx += cutOffset;
        steps = steps.slice(cutOffset);
      }
    }

    let activeStepIndices = null;
    const activeOlderTasks = [];
    if (beforeIdx === null) {
      activeStepIndices = [];
      for (let i = 0; i < total; i++) {
        const st = normalizeStepStatus(rawSteps[i]?.status);
        if (st === 'RUNNING' || st === 'PENDING' || st === 'QUEUED' || st === 'WAITING' || /RUNNING|PENDING|QUEUED|WAITING/.test(st)) {
          activeStepIndices.push(i);
          if (i < startIdx) {
            const rec = extractStepRecord(rawSteps[i], i);
            if (rec) activeOlderTasks.push(rec);
          }
        }
      }
      if (activeStepIndices.length > 64) {
        activeStepIndices = activeStepIndices.slice(-64);
      }
      if (activeOlderTasks.length > 16) {
        activeOlderTasks.splice(0, activeOlderTasks.length - 16);
      }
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
        if (i >= startIdx && i < endIdx) {
          rec = steps[i - startIdx];
        } else {
          const metaName = String(raw?.metadata?.toolCall?.name || '');
          const planTcs = raw?.step?.value?.toolCalls || raw?.plannerResponse?.toolCalls;
          const maybePlan =
            /update_?steps/i.test(metaName) ||
            (Array.isArray(planTcs) && planTcs.some((tc) => /update_?steps/i.test(String(tc?.name || ''))));
          if (!maybePlan) continue;
          rec = extractStepRecord(raw, i);
        }
        if (!rec) continue;
        if (lastUserIdx < 0 && (rec.type === 'USER_INPUT' || String(rec.type) === '14')) {
          lastUserIdx = i;
        }
        const tcs = Array.isArray(rec.toolCalls) ? rec.toolCalls : [];
        for (let j = tcs.length - 1; j >= 0; j--) {
          const tc = tcs[j];
          const name = String(tc?.name || '').trim();
          if (!/^(?:.*:)?update_?steps$/i.test(name)) continue;
          try {
            const parsed = typeof tc.args === 'string' ? JSON.parse(tc.args) : tc.args;
            let arr = parsed?.steps ?? parsed?.Steps;
            if (typeof arr === 'string') arr = JSON.parse(arr);
            if (Array.isArray(arr) && arr.length > 0) {
              const items = arr
                .slice(0, 24)
                .map((x) => ({
                  title: String(x?.title || x?.Title || x?.description || x?.text || '').trim().slice(0, 160),
                  status: String(x?.status || x?.Status || 'pending').trim().toLowerCase().slice(0, 24) || 'pending',
                }))
                .filter((x) => x.title);
              if (items.length > 0) {
                latestStepPlan = { stepIdx: i, items, hasLaterUserTurn: lastUserIdx > i };
                break;
              }
            }
          } catch {}
        }
        if (latestStepPlan) break;
      }
    }

    const streamEntry = streams.get(cid);
    const status = sum
      ? normalizeSummaryStatus(sum)
      : waitingSteps.length > 0
        ? 'WAITING'
        : traj?.status === 2 || traj?.status === 3 || traj?.status === 4
          ? 'RUNNING'
          : 'IDLE';
    const turnActive = sum
      ? isSummaryTurnActive(sum)
      : waitingSteps.length > 0 || traj?.status === 2 || traj?.status === 3 || traj?.status === 4;
    const backgroundRunning = sum ? isSummaryBackgroundRunning(sum) : false;

    let streamingText =
      status === 'RUNNING' && streamEntry?.lastText ? truncateStr(streamEntry.lastText, 64 * 1024) : '';
    if (!streamingText && steps.length > 0) {
      const last = steps[steps.length - 1];
      if (last.type === 'PLANNER_RESPONSE' && last.status === 'RUNNING') {
        streamingText = last.text;
      }
    }

    const lastStepIdx = total > 0 ? total - 1 : null;
    const hasQueueInfo = Boolean(streamEntry || queueManager.hasManagedQueue(cid));
    const queuedMessages = hasQueueInfo ? queueManager.getCombinedQueue(cid) : undefined;

    return {
      ok: true,
      cascadeId: cid,
      source: 'cdp',
      status,
      turnActive,
      backgroundRunning,
      steps,
      totalSteps: total,
      lastStepIdx,
      ...(Array.isArray(activeStepIndices) ? { activeStepIndices } : {}),
      ...(activeOlderTasks.length > 0 ? { activeOlderTasks } : {}),
      ...(latestStepPlan ? { latestStepPlan } : {}),
      hasMore: startIdx > 0,
      nextBeforeIdx: startIdx > 0 ? startIdx : null,
      waitingSteps,
      streamingText,
      ...(hasQueueInfo ? { queuedMessages } : {}),
    };
  }

  function discoverSlashCommandItems() {
    if (typeof document !== 'undefined') {
      const boxes = document.querySelectorAll(
        '[id="antigravity.agentSidePanelInputBox"], [data-testid="agent-input-box"]'
      );
      for (const box of boxes) {
        const fk = Object.keys(box).find((k) => k.startsWith('__reactFiber$'));
        let f = fk ? box[fk] : null;
        for (let i = 0; i < 45 && f; i++, f = f.return) {
          const pr = f.memoizedProps;
          if (pr && typeof pr.handleSubmit === 'function' && Array.isArray(pr.slashCommandItems)) {
            const valid = pr.slashCommandItems.filter((x) => x && x.info && typeof x.info === 'object');
            if (valid.length > 0) {
              cachedSlashCommands = valid;
              return valid;
            }
          }
        }
      }
    }
    return cachedSlashCommands;
  }

  const { listModels, selectModel } = createTapModelController({
    modelApi,
    locateHandles,
    safeCall,
    discoverSlashCommandItems,
    uuidRe: UUID_RE,
  });

  const queueManager = createTapQueueManager({
    streams,
    locateHandles,
    safeCall,
    readPresetInfo,
    discoverSlashCommandItems,
    emitEvent,
    flushSummaries,
  });

  const {
    checkOwnsConversation,
    sendMessage,
    updateQueuedMessage,
    deleteQueuedMessage,
    reorderQueuedMessages,
    sendQueuedMessageNow,
    mergeSendQueuedMessages,
    approveInteraction,
    cancelConversation,
    compactConversation,
    createConversation,
    annotateConversation,
  } = createTapWriteActions({
    rt,
    uuidRe: UUID_RE,
    streams,
    locateHandles,
    safeCall,
    readPresetInfo,
    isConversationActiveInDom,
    discoverSlashCommandItems,
    flushSummaries,
    queueManager,
  });

  async function setProjectSidebarState(payload) {
    const projectKey = typeof payload?.projectKey === 'string' ? payload.projectKey.trim() : '';
    const projectName = typeof payload?.projectName === 'string' ? payload.projectName.trim() : '';
    if (!projectKey && !projectName) return { ok: false, error: 'invalid_project_key' };
    const hasCollapsed = typeof payload?.collapsed === 'boolean';
    const hasExpandedMore = typeof payload?.expandedMore === 'boolean';
    if (!hasCollapsed && !hasExpandedMore) return { ok: false, error: 'invalid_project_state' };

    const ctl = typeof window !== 'undefined' ? window.__agySidebarProjectControl : null;
    if (ctl && typeof ctl.setProjectState === 'function') {
      const res = await ctl.setProjectState({
        projectKey,
        projectName,
        ...(hasCollapsed ? { collapsed: payload.collapsed } : {}),
        ...(hasExpandedMore ? { expandedMore: payload.expandedMore } : {}),
      });
      if (res && res.ok === false) return res;
      flushSummaries(true);
      return { ok: true, ...(res && typeof res === 'object' ? res : {}) };
    }

    let resolvedPid = projectKey || projectName;
    const { store } = locateHandles();
    const st = store ? safeCall(() => store.getState()) : null;
    if (st) {
      const projs = buildProjectLookupFromState(st, readDesktopProjectOrder()).projects || [];
      const hit =
        (projectKey && projs.find((p) => p && p.id === projectKey)) ||
        (projectName && projs.find((p) => p && p.name === projectName)) ||
        (projectKey && projs.find((p) => p && p.name === projectKey));
      if (hit?.id) resolvedPid = String(hit.id);
    }

    if (hasCollapsed && typeof localStorage === 'object' && localStorage) {
      try {
        const raw = localStorage.getItem('agy_sbp_collapsed_v1');
        const arr = raw ? JSON.parse(raw) : [];
        const set = new Set(Array.isArray(arr) ? arr.filter((x) => typeof x === 'string') : []);
        if (payload.collapsed) set.add(resolvedPid);
        else set.delete(resolvedPid);
        localStorage.setItem('agy_sbp_collapsed_v1', JSON.stringify(Array.from(set)));
      } catch {}
    }
    const rawState =
      typeof window !== 'undefined' && window.__agySidebarProjectState && typeof window.__agySidebarProjectState === 'object'
        ? window.__agySidebarProjectState
        : null;
    if (rawState) {
      if (hasCollapsed) {
        const cSet = new Set(Array.isArray(rawState.collapsedKeys) ? rawState.collapsedKeys : []);
        if (payload.collapsed) cSet.add(resolvedPid);
        else cSet.delete(resolvedPid);
        rawState.collapsedKeys = Array.from(cSet);
      }
      if (hasExpandedMore) {
        const eSet = new Set(Array.isArray(rawState.expandedGroupKeys) ? rawState.expandedGroupKeys : []);
        if (payload.expandedMore) eSet.add(resolvedPid);
        else eSet.delete(resolvedPid);
        rawState.expandedGroupKeys = Array.from(eSet);
      }
    }
    flushSummaries(true);
    return {
      ok: true,
      projectKey: resolvedPid,
      ...(hasCollapsed ? { collapsed: payload.collapsed } : {}),
      ...(hasExpandedMore ? { expandedMore: payload.expandedMore } : {}),
    };
  }

  async function invoke(method, payload) {
    if (rtState.disposed) return { ok: false, error: 'disposed' };
    if (typeof method !== 'string' || !INVOKE_METHODS.has(method)) {
      return { ok: false, error: 'disallowed_invoke_method' };
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return { ok: false, error: 'invalid_invoke_payload' };
    }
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
    return { ok: false, error: 'disallowed_invoke_method' };
  }

  const api = {
    enable,
    disable,
    watch,
    unwatch,
    getCapabilities,
    listSummaries,
    getSummaryMeta,
    getSnapshot,
    invoke,
    notifyProjectOrderChanged: () => scheduleSummaryFlush(),
  };

  if (typeof window !== 'undefined') {
    window.__agRemoteTap = api;
  }

  function dispose() {
    queueManager.dispose();
    disable();
    cachedStore = null;
    cachedLsClient = null;
    cachedPrefStore = null;
    cachedActionsCtx = null;
    cachedSlashCommands = [];
    if (typeof window !== 'undefined' && window.__agRemoteTap === api) {
      window.__agRemoteTap = null;
    }
  }

  return { dispose };
}
