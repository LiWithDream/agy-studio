/**
 * Sequential 1-by-1 Queue Manager for AGY Remote Tap.
 * Holds queued follow-up messages on the host PC and dispatches strictly ONE item
 * at a time whenever the conversation transitions to idle (no active run / waiting step).
 * Sending item #1 transitions the conversation to RUNNING; remaining items stay queued
 * until that turn finishes and becomes idle again.
 */
import { isTurboPreset } from '../../../remote/shared/protocol.mjs';
import {
  DELIVERY_STRATEGY_NEXT_INVOCATION,
  DELIVERY_STRATEGY_WHEN_IDLE,
  MAX_QUEUED_MESSAGES,
  buildMessageItemsWithSlashCommands,
  extractPendingAgentMessages,
  isSummaryTurnActive,
  normalizeSummaryStatus,
} from './remote-tap-helpers.mjs';

const DEFAULT_AUTO_DISPATCH_DELAY_MS = 350;
const DEFAULT_AWAIT_START_MS = 8000;

function getSharedStore(injectedStore) {
  if (injectedStore && typeof injectedStore === 'object') return injectedStore;
  if (typeof window !== 'undefined') {
    if (!window.__agRemoteAgyQueueStore || typeof window.__agRemoteAgyQueueStore !== 'object') {
      window.__agRemoteAgyQueueStore = {
        queuesByCid: new Map(),
        pausedByCancel: new Set(),
        awaitingTurnStartUntil: new Map(),
        seq: 0,
      };
    }
    return window.__agRemoteAgyQueueStore;
  }
  return {
    queuesByCid: new Map(),
    pausedByCancel: new Set(),
    awaitingTurnStartUntil: new Map(),
    seq: 0,
  };
}

export function createTapQueueManager({
  streams,
  locateHandles,
  safeCall,
  readPresetInfo,
  discoverSlashCommandItems,
  emitEvent = null,
  flushSummaries = null,
  autoDispatchDelayMs = DEFAULT_AUTO_DISPATCH_DELAY_MS,
  awaitStartMs = DEFAULT_AWAIT_START_MS,
  now = () => Date.now(),
  storeState = null,
} = {}) {
  const shared = getSharedStore(storeState);
  const { queuesByCid, pausedByCancel, awaitingTurnStartUntil } = shared;
  const dispatchingCids = new Set();
  const autoTimers = new Map();
  let disposed = false;

  const makeId = () => {
    shared.seq = (Number(shared.seq) || 0) + 1;
    return `agq-${now().toString(36)}-${shared.seq}`;
  };

  function clearTimer(cid) {
    const t = autoTimers.get(cid);
    if (t) {
      clearTimeout(t);
      autoTimers.delete(cid);
    }
  }

  function toPublicItem(item) {
    return {
      id: item.id,
      text: item.text,
      deliveryStrategy: DELIVERY_STRATEGY_WHEN_IDLE,
      mediaCount: Array.isArray(item.media) ? item.media.length : Number(item.mediaCount || 0),
      createdAt: item.createdAt || '',
      source: 'managed',
      ...(item.media?.length ? { mediaNames: item.media.map((m) => m.displayName || m.description || '图片') } : {}),
    };
  }

  function getNativeQueued(cid) {
    const streamEntry = streams?.get?.(cid);
    if (!streamEntry) return [];
    const liveAs = streamEntry.ap ? safeCall(() => streamEntry.ap.getState()) : null;
    if (liveAs) return extractPendingAgentMessages(liveAs);
    return Array.isArray(streamEntry.lastQueuedMessages) ? streamEntry.lastQueuedMessages : [];
  }

  function getManagedList(cid) {
    return queuesByCid.get(cid) || [];
  }

  function getCombinedQueue(cid) {
    const nativeItems = getNativeQueued(cid);
    const managedItems = getManagedList(cid).map(toPublicItem);
    return nativeItems.length ? [...nativeItems, ...managedItems] : managedItems;
  }

  function hasManagedQueue(cid) {
    const list = queuesByCid.get(cid);
    return Boolean(Array.isArray(list) && list.length > 0);
  }

  function emitQueueDelta(cid) {
    const queuedMessages = getCombinedQueue(cid);
    emitEvent?.('agy_queue', { cascadeId: cid, queuedMessages });
    return queuedMessages;
  }

  function readConvoRunState(cid) {
    const { store } = locateHandles();
    const st = store ? safeCall(() => store.getState()) : null;
    const sum = st?.trajectorySummaries?.summaries?.[cid] || null;
    const streamEntry = streams?.get?.(cid) || null;
    const sumStatus = sum ? normalizeSummaryStatus(sum) : '';
    const waitingCount = Array.isArray(sum?.waitingSteps) ? sum.waitingSteps.length : 0;
    const liveAs = streamEntry?.ap ? safeCall(() => streamEntry.ap.getState()) : null;
    const nativePending = liveAs
      ? extractPendingAgentMessages(liveAs)
      : Array.isArray(streamEntry?.lastQueuedMessages)
        ? streamEntry.lastQueuedMessages
        : [];
    const activeRun = Boolean(
      (sum && (isSummaryTurnActive(sum) || sum.notFullyIdle || sumStatus === 'RUNNING' || sumStatus === 'WAITING')) ||
        waitingCount > 0 ||
        streamEntry?.lastStatus === 'RUNNING'
    );
    return { st, sum, sumStatus, waitingCount, streamEntry, nativePending, activeRun };
  }

  function isAwaitingStart(cid) {
    const until = awaitingTurnStartUntil.get(cid) || 0;
    if (!until) return false;
    if (now() >= until) {
      awaitingTurnStartUntil.delete(cid);
      return false;
    }
    return true;
  }

  function isBusyForQueue(cid) {
    const rs = readConvoRunState(cid);
    if (rs.activeRun) {
      awaitingTurnStartUntil.delete(cid);
      return true;
    }
    return Boolean(
      dispatchingCids.has(cid) ||
        isAwaitingStart(cid) ||
        rs.nativePending.length > 0 ||
        hasManagedQueue(cid)
    );
  }

  function markDispatched(cid) {
    if (!cid) return;
    pausedByCancel.delete(cid);
    clearTimer(cid);
    awaitingTurnStartUntil.set(cid, now() + Math.max(500, Number(awaitStartMs) || DEFAULT_AWAIT_START_MS));
  }

  function markPausedByCancel(cid) {
    if (!cid) return;
    pausedByCancel.add(cid);
    awaitingTurnStartUntil.delete(cid);
    clearTimer(cid);
  }

  function enqueue(cid, { text = '', media = [], turboWriteConfirmed = false } = {}) {
    const list = getManagedList(cid).slice();
    if (list.length >= MAX_QUEUED_MESSAGES) {
      return { ok: false, error: 'queue_limit_reached' };
    }
    const item = {
      id: makeId(),
      text: String(text || ''),
      media: Array.isArray(media) ? media.slice() : [],
      mediaCount: Array.isArray(media) ? media.length : 0,
      turboWriteConfirmed: Boolean(turboWriteConfirmed),
      createdAt: new Date(now()).toISOString(),
    };
    list.push(item);
    queuesByCid.set(cid, list);
    pausedByCancel.delete(cid);
    const queuedMessages = emitQueueDelta(cid);
    scheduleIdleDispatch(cid);
    return { ok: true, item: toPublicItem(item), queuedMessages };
  }

  async function withQueueLock(cid, operation) {
    if (dispatchingCids.has(cid)) return { ok: false, error: 'queue_start_in_flight' };
    dispatchingCids.add(cid);
    clearTimer(cid);
    try {
      const result = await operation();
      if (result?.cleanupPending) markPausedByCancel(cid);
      return result;
    } finally {
      dispatchingCids.delete(cid);
      scheduleIdleDispatch(cid);
    }
  }

  function updateManaged(cid, messageId, nextText, media) {
    const list = getManagedList(cid);
    const idx = list.findIndex((m) => m.id === messageId);
    if (idx < 0) return null;
    const next = list.slice();
    next[idx] = { ...next[idx], text: String(nextText || ''), ...(media ? { media, mediaCount: media.length } : {}) };
    queuesByCid.set(cid, next);
    const queuedMessages = emitQueueDelta(cid);
    return { ok: true, cascadeId: cid, messageId, text: next[idx].text, queuedMessages };
  }

  function deleteManaged(cid, messageId) {
    const list = getManagedList(cid);
    if (!list.some((m) => m.id === messageId)) return null;
    const next = list.filter((m) => m.id !== messageId);
    if (next.length > 0) queuesByCid.set(cid, next);
    else {
      queuesByCid.delete(cid);
      clearTimer(cid);
    }
    const queuedMessages = emitQueueDelta(cid);
    return { ok: true, cascadeId: cid, messageId, queuedMessages };
  }

  function reorderManaged(cid, messageIds) {
    const list = getManagedList(cid);
    if (list.length === 0) return { ok: true, cascadeId: cid, queuedMessages: getCombinedQueue(cid) };
    const byId = new Map(list.map((m) => [m.id, m]));
    const seen = new Set();
    const next = [];
    for (const rawId of Array.isArray(messageIds) ? messageIds : []) {
      const id = String(rawId || '').trim();
      if (!id || seen.has(id) || !byId.has(id)) continue;
      seen.add(id);
      next.push(byId.get(id));
    }
    for (const item of list) {
      if (!seen.has(item.id)) next.push(item);
    }
    queuesByCid.set(cid, next);
    const queuedMessages = emitQueueDelta(cid);
    return { ok: true, cascadeId: cid, queuedMessages };
  }

  function peekManaged(cid, messageId) {
    return getManagedList(cid).find((m) => m.id === messageId) || null;
  }

  function removeManagedMany(cid, idSet) {
    const list = getManagedList(cid);
    if (!list.length) return [];
    const removed = [];
    const kept = [];
    for (const m of list) {
      if (idSet.has(m.id)) removed.push(m);
      else kept.push(m);
    }
    if (kept.length > 0) queuesByCid.set(cid, kept);
    else {
      queuesByCid.delete(cid);
      clearTimer(cid);
    }
    return removed;
  }

  async function tryDispatchHead(cid) {
    if (disposed || !cid || dispatchingCids.has(cid) || pausedByCancel.has(cid)) return false;
    const list = getManagedList(cid);
    if (list.length === 0) return false;
    const rs = readConvoRunState(cid);
    if (rs.activeRun) {
      awaitingTurnStartUntil.delete(cid);
      return false;
    }
    if (rs.nativePending.length > 0) return false;
    if (isAwaitingStart(cid)) {
      scheduleIdleDispatch(cid);
      return false;
    }

    let { store, lsClient, prefStore } = locateHandles();
    if (!lsClient) ({ store, lsClient, prefStore } = locateHandles(true));
    if (!lsClient || typeof lsClient.sendUserCascadeMessage !== 'function') return false;

    const head = list[0];
    const st = store ? safeCall(() => store.getState()) : null;
    const { globalPreset } = readPresetInfo(st, prefStore);
    if (isTurboPreset(globalPreset) && head.turboWriteConfirmed !== true) {
      pausedByCancel.add(cid);
      return false;
    }

    dispatchingCids.add(cid);
    try {
      const built = buildMessageItemsWithSlashCommands(head.text, discoverSlashCommandItems());
      await lsClient.sendUserCascadeMessage({
        cascadeId: cid,
        items: built.items,
        ...(head.media?.length ? { media: head.media } : {}),
        deliveryStrategy: DELIVERY_STRATEGY_NEXT_INVOCATION,
      });
      const cur = getManagedList(cid);
      const remaining = cur.filter((m) => m.id !== head.id);
      if (remaining.length > 0) queuesByCid.set(cid, remaining);
      else queuesByCid.delete(cid);
      markDispatched(cid);
      emitQueueDelta(cid);
      flushSummaries?.(false);
      return true;
    } catch {
      pausedByCancel.add(cid);
      return false;
    } finally {
      dispatchingCids.delete(cid);
    }
  }

  function scheduleIdleDispatch(cid) {
    if (disposed || !cid || !hasManagedQueue(cid) || pausedByCancel.has(cid) || dispatchingCids.has(cid)) return;
    const rs = readConvoRunState(cid);
    if (rs.activeRun) {
      awaitingTurnStartUntil.delete(cid);
      clearTimer(cid);
      return;
    }
    if (rs.nativePending.length > 0) return;
    if (autoTimers.has(cid)) return;
    const awaitUntil = awaitingTurnStartUntil.get(cid) || 0;
    const remainAwait = awaitUntil > now() ? awaitUntil - now() : 0;
    const delay = Math.max(Number(autoDispatchDelayMs) || 0, remainAwait);
    const timer = setTimeout(() => {
      autoTimers.delete(cid);
      tryDispatchHead(cid).catch(() => {});
    }, delay);
    timer?.unref?.();
    autoTimers.set(cid, timer);
  }

  function observeConversation(cid) {
    if (disposed || !cid) return;
    if (!hasManagedQueue(cid) && !awaitingTurnStartUntil.has(cid)) return;
    const rs = readConvoRunState(cid);
    if (rs.activeRun) {
      awaitingTurnStartUntil.delete(cid);
      clearTimer(cid);
      return;
    }
    if (hasManagedQueue(cid)) {
      scheduleIdleDispatch(cid);
    }
  }

  function observeAll() {
    if (disposed) return;
    const cids = new Set([...queuesByCid.keys(), ...awaitingTurnStartUntil.keys()]);
    for (const cid of cids) observeConversation(cid);
  }

  function clearAutoTimers() {
    for (const cid of Array.from(autoTimers.keys())) clearTimer(cid);
  }

  function dispose() {
    disposed = true;
    clearAutoTimers();
  }

  return {
    getCombinedQueue,
    hasManagedQueue,
    isBusyForQueue,
    markDispatched,
    markPausedByCancel,
    enqueue,
    withQueueLock,
    updateManaged,
    deleteManaged,
    reorderManaged,
    peekManaged,
    removeManagedMany,
    emitQueueDelta,
    observeConversation,
    observeAll,
    scheduleIdleDispatch,
    clearAutoTimers,
    dispose,
  };
}
