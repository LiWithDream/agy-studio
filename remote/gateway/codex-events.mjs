import {
  extractCodexReferencedFilePaths, isPinnedSection, normalizeThreadItem, normalizeThreadStatus, toMs,
} from './codex-normalizer.mjs';

export function createCodexEvents({
  visibility,
  resolveThreadCounts, seenCompletedItemsByThread, MAX_SEEN_COMPLETED_ITEMS, liveCountsByThread, threadsById,
  toCount, inbox, getThreadContext, referencedFilesByThread, toNormalizedThread, emitDelta,
  STREAM_CHANNEL_MAP, queueStreamDelta, streamsByThread, activeTurnByThread, activeTurnAtByThread, now,
  flushStreamBatch, lastPlanItemByThread, silentHeartbeatTurnByThread, setActiveTurn, turnStartWaiters,
  clearQueueAutoTimer, interruptedThreadIds, saveUnreadFallback, localReadCleared, clearActiveTurn,
  diskFallback, getSingleThreadHistCounts, queuesByThread, startedQueueIds, interruptedTurnIds,
  backgroundTasks, scheduleQueueAutoStart, tokenUsageByThread, getPinnedSectionId, getLivePinnedIds,
  syncQueueAndEmit, quotaClient,
}) {
  function recordCompletedItem(threadId, itemId) {
    let stepCount = resolveThreadCounts(threadId).stepCount;
    if (!threadId) return stepCount;
    let seen = seenCompletedItemsByThread.get(threadId);
    if (!seen) { seen = new Set(); seenCompletedItemsByThread.set(threadId, seen); }
    if (!itemId || !seen.has(itemId)) {
      if (itemId) {
        if (seen.size >= MAX_SEEN_COMPLETED_ITEMS) seen.delete(seen.values().next().value);
        seen.add(itemId);
      }
      const prev = liveCountsByThread.get(threadId);
      const cached = threadsById.get(threadId);
      stepCount = Math.max(toCount(prev?.stepCount), toCount(cached?.stepCount)) + 1;
      liveCountsByThread.set(threadId, { stepCount, turnCount: Math.max(toCount(prev?.turnCount), toCount(cached?.turnCount)) });
      if (cached) cached.stepCount = stepCount;
    }
    return stepCount;
  }

  function registerAsyncQuestionFromStep(threadId, turnId, step) {
    if (!threadId || step?.type !== 'agentMessage' || !step.isAsyncQuestion || !Array.isArray(step.questions) || step.questions.length === 0) {
      return null;
    }
    const tid = String(threadId);
    const trId = String(turnId || step.turnId || '');
    const idSuffix = String(step.itemId || trId || '');
    if (!idSuffix) return null;
    const reqId = `async:${tid}:${idSuffix}`;
    if (inbox.hasRequest?.(reqId)) return null;
    return inbox.registerRequest(
      reqId,
      'item/agentMessage/asyncQuestion',
      {
        threadId: tid,
        turnId: trId,
        itemId: step.itemId || reqId,
        questions: step.questions,
        isBlocking: false,
      },
      getThreadContext(tid)
    );
  }

  function registerPlanImplementation(threadId, turnId, { itemId = '', planContent = '' } = {}) {
    const tid = String(threadId || ''), trId = String(turnId || ''), text = String(planContent || '').trim();
    const reqId = tid && trId && text ? `implement-plan:${tid}:${trId}` : '';
    if (!reqId || inbox.hasRequest?.(reqId)) return null;
    return inbox.registerRequest(reqId, 'item/plan/requestImplementation', { threadId: tid, turnId: trId, itemId: String(itemId || reqId), planContent: text, isBlocking: false }, getThreadContext(tid));
  }

  function pickLatestTurn(turns, preferFirstOnTie = false) {
    if (!Array.isArray(turns) || turns.length === 0) return null;
    if (turns.length === 1) return turns[0];
    const first = turns[0], last = turns[turns.length - 1];
    const firstMs = toMs(first?.startedAt), lastMs = toMs(last?.startedAt);
    if (firstMs > 0 && lastMs > 0 && firstMs !== lastMs) return firstMs > lastMs ? first : last;
    const fId = String(first?.id || ''), lId = String(last?.id || '');
    if (fId !== lId && /^[0-9a-f]{8}-[0-9a-f]{4}-7/i.test(fId) && /^[0-9a-f]{8}-[0-9a-f]{4}-7/i.test(lId)) return fId > lId ? first : last;
    return preferFirstOnTie ? first : last;
  }

  function hydratePendingPlanFromSteps(threadId, turnId, turnSteps) {
    if (!threadId || !turnId || !Array.isArray(turnSteps) || turnSteps.length === 0) return null;
    if (turnSteps.some((s) => s?.type === 'planImplementation' && (s.raw?.isCompleted === true || s.raw?.is_completed === true))) return null;
    for (let i = turnSteps.length - 1; i >= 0; i -= 1) {
      const s = turnSteps[i];
      if (s?.type === 'userMessage') break;
      if (s?.type === 'plan' && String(s.text || '').trim()) return registerPlanImplementation(threadId, turnId, { itemId: s.itemId, planContent: s.text });
    }
    return null;
  }

  const recordThreadStepPaths = (threadId, stepsOrStep, baseCwd = '') => {
    const tid = String(threadId || '').trim();
    const list = tid ? (Array.isArray(stepsOrStep) ? stepsOrStep : (stepsOrStep ? [stepsOrStep] : [])) : [];
    if (!list.length) return;
    const cwd = baseCwd || threadsById.get(tid)?.cwd || '';
    let map = referencedFilesByThread.get(tid);
    for (const s of list) {
      for (const ref of extractCodexReferencedFilePaths(s, cwd)) {
        if (!map) {
          if (referencedFilesByThread.size >= 120) referencedFilesByThread.delete(referencedFilesByThread.keys().next().value);
          map = new Map();
          referencedFilesByThread.set(tid, map);
        }
        if (map.size >= 600 && !map.has(ref.key)) map.delete(map.keys().next().value);
        map.set(ref.key, ref.path);
      }
    }
  };

  const isListableThread = t => Boolean(t?.id && !visibility.observe(t));

  function handleNotification({ method, params = {} }) {
    const threadId = String(params.threadId || params.thread?.id || '');
    const turnId = String(params.turnId || params.turn?.id || '');
    const itemId = String(params.itemId || params.item?.id || '');

    if (threadId && (params.threadSource || params.thread_source || params.source)) {
      visibility.observe({ id: threadId, threadSource: params.threadSource ?? params.thread_source, source: params.source });
    }
    if (method === 'thread/started') {
      const raw = params.thread;
      if (!isListableThread(raw) || raw.archived) return;
      // A start notification may arrive before the first message or project assignment.
      // Ask clients to reconcile incomplete rows instead of displaying an empty shell.
      const complete = (raw.name || raw.preview || raw.title) && (raw.cwd || raw.projectId);
      const row = complete ? toNormalizedThread(raw) : { id: raw.id };
      return emitDelta('codex_summaries', { changed: [row] });
    }
    if (params.thread) visibility.observe(params.thread);
    if (STREAM_CHANNEL_MAP[method]) return queueStreamDelta({ threadId, turnId, itemId, channel: STREAM_CHANNEL_MAP[method], delta: params.delta, index: params.summaryIndex ?? params.contentIndex });
    if (method === 'item/reasoning/summaryPartAdded') {
      const prevText = streamsByThread.get(threadId)?.itemsById.get(itemId)?.text || '';
      if (prevText && !prevText.endsWith('\n')) return queueStreamDelta({ threadId, turnId, itemId, channel: 'reasoningSummary', delta: '\n', index: params.summaryIndex });
      return;
    }
    if (method === 'item/started' && params.item) {
      if (threadId && activeTurnByThread.has(threadId)) activeTurnAtByThread.set(threadId, now());
      const step = normalizeThreadItem(params.item, { id: turnId }, threadId);
      recordThreadStepPaths(threadId, step);
      return emitDelta('codex_item', { threadId, turnId, phase: 'started', step });
    }
    if (method === 'item/completed' && params.item) {
      flushStreamBatch();
      if (threadId && activeTurnByThread.has(threadId)) activeTurnAtByThread.set(threadId, now());
      streamsByThread.get(threadId)?.itemsById.delete(itemId);
      const stepCount = recordCompletedItem(threadId, itemId);
      const step = normalizeThreadItem(params.item, { id: turnId }, threadId);
      recordThreadStepPaths(threadId, step);
      if (step.type === 'userMessage') {
        lastPlanItemByThread.delete(threadId);
        inbox.closeAsyncByThread?.(threadId, 'user_replied');
        inbox.closePlanByThread?.(threadId, 'user_replied');
      } else if (step.type === 'agentMessage' && step.isAsyncQuestion) {
        registerAsyncQuestionFromStep(threadId, turnId, step);
      } else if (step.type === 'plan' && String(step.text || '').trim() && threadId) {
        lastPlanItemByThread.set(threadId, { turnId, itemId: step.itemId, planContent: step.text });
      }
      if (threadId && step.type === 'agentMessage') {
        if (step.heartbeat?.decision === 'DONT_NOTIFY') silentHeartbeatTurnByThread.set(threadId, turnId || '1');
        else silentHeartbeatTurnByThread.delete(threadId);
      }
      return emitDelta('codex_item', { threadId, turnId, phase: 'completed', step, stepCount });
    }
    if (method === 'turn/started' && params.turn) {
      const activeId = String(params.turn.id || turnId || '');
      if (threadId && activeId) setActiveTurn(threadId, activeId);
      const waiters = threadId ? turnStartWaiters.get(threadId) : null;
      if (waiters) { turnStartWaiters.delete(threadId); for (const fn of waiters) try { fn(params.turn); } catch {} }
      clearQueueAutoTimer(threadId);
      if (threadId) {
        interruptedThreadIds.delete(threadId);
        lastPlanItemByThread.delete(threadId);
        inbox.closePlanByThread?.(threadId, 'turn_started');
        saveUnreadFallback(threadId, false);
        localReadCleared.set(threadId, now());
        const cached = threadsById.get(threadId);
        const patch = { id: threadId, status: 'RUNNING', isRunning: true, isWaiting: false, turnActive: true, activeTurnId: activeId || 'pending', unread: false };
        if (cached) Object.assign(cached, patch);
        emitDelta('codex_summaries', { changed: [{ ...(cached || patch), unread: false, readStateCleared: true }] });
      }
      return emitDelta('codex_turn', { threadId, phase: 'started', turn: params.turn });
    }
    if (method === 'turn/completed' && params.turn) {
      flushStreamBatch();
      const t = params.turn;
      clearActiveTurn(threadId, String(t.id || turnId || ''));
      const tStream = streamsByThread.get(threadId);
      if (tStream) for (const [k, v] of tStream.itemsById) if (v.turnId === t.id) tStream.itemsById.delete(k);
      inbox.closeByTurn(threadId, t.id, t.status === 'interrupted' ? 'turn_interrupted' : 'turn_completed');
      const cachedPlan = threadId ? lastPlanItemByThread.get(threadId) : null;
      if (threadId) lastPlanItemByThread.delete(threadId);
      if (threadId && t.status === 'completed') {
        const trId = String(t.id || turnId || '');
        const planSteps = Array.isArray(t.items) ? t.items.map((it) => normalizeThreadItem(it, t, threadId)) : [];
        const hasCompletedImpl = planSteps.some((s) => s?.type === 'planImplementation' && (s.raw?.isCompleted === true || s.raw?.is_completed === true));
        if (!hasCompletedImpl) {
          const reg = hydratePendingPlanFromSteps(threadId, trId, planSteps);
          const hasPlanInTurn = planSteps.some((s) => s?.type === 'plan' && String(s.text || '').trim());
          if (!reg && !hasPlanInTurn && cachedPlan && (!cachedPlan.turnId || cachedPlan.turnId === trId)) registerPlanImplementation(threadId, trId, cachedPlan);
        }
      }
      diskFallback.invalidateCountsCache?.();
      const cached = threadsById.get(threadId);
      const minTurnCount = Math.max(toCount(cached?.turnCount), toCount(liveCountsByThread.get(threadId)?.turnCount)) + 1;
      const counts = resolveThreadCounts(threadId, getSingleThreadHistCounts(threadId), { minTurnCount });
      const pendingQueue = threadId ? (queuesByThread.get(threadId) || []).filter((q) => q?.id && !startedQueueIds.has(q.id)) : [];
      const willAutoStartQueue = Boolean(threadId && t.status === 'completed' && !interruptedTurnIds.has(t.id) && pendingQueue.length > 0);
      const hasPendingInbox = Boolean(threadId && inbox.listItems({ threadId }).counts.total > 0);
      const silentHbTurn = threadId ? silentHeartbeatTurnByThread.get(threadId) : '';
      if (threadId) silentHeartbeatTurnByThread.delete(threadId);
      const turnAgentItems = Array.isArray(t.items) ? t.items.map((it) => normalizeThreadItem(it, t, threadId)).filter((s) => s?.type === 'agentMessage') : [];
      const lastTurnAgent = turnAgentItems.length ? turnAgentItems[turnAgentItems.length - 1] : null;
      const isSilentHeartbeat = Boolean(lastTurnAgent?.heartbeat?.decision === 'DONT_NOTIFY' || (silentHbTurn && (!t.id || silentHbTurn === String(t.id) || silentHbTurn === '1')));
      const markUnreadNow = Boolean(threadId && !willAutoStartQueue && !hasPendingInbox && !isSilentHeartbeat && !visibility.isInternal(threadId));
      if (threadId) {
        liveCountsByThread.set(threadId, counts);
        if (markUnreadNow) {
          localReadCleared.delete(threadId);
          saveUnreadFallback(threadId, true);
        }
      }
      const donePatch = {
        id: threadId, stepCount: counts.stepCount, turnCount: counts.turnCount,
        isRunning: false, isWaiting: false, turnActive: false, activeTurnId: null, status: 'IDLE', unread: markUnreadNow,
      };
      if (cached) Object.assign(cached, donePatch);
      if (cached) void backgroundTasks.refresh(true).catch(() => {});
      if (threadId) {
        emitDelta('codex_summaries', {
          changed: [{ ...(cached || donePatch), ...(markUnreadNow ? { justCompleted: true } : {}), ...(isSilentHeartbeat ? { silentHeartbeat: true } : {}), unread: markUnreadNow }],
        });
      }
      emitDelta('codex_turn', {
        threadId, phase: 'completed', turn: t, stepCount: counts.stepCount, turnCount: counts.turnCount,
        ...(willAutoStartQueue ? { queueContinuing: true } : {}),
        ...(isSilentHeartbeat ? { silentHeartbeat: true } : {}),
      });
      if (t.status === 'interrupted' || interruptedTurnIds.has(t.id)) {
        if (threadId) interruptedThreadIds.add(threadId);
      } else if (t.status === 'completed') {
        scheduleQueueAutoStart(threadId);
      }
      interruptedTurnIds.delete(t.id);
      return;
    }
    if (method === 'thread/status/changed') {
      const st = normalizeThreadStatus(params.status);
      if (!st.isRunning) clearActiveTurn(threadId);
      else if (threadId) interruptedThreadIds.delete(threadId);
      const cached = threadsById.get(threadId);
      const nextActiveTurnId = st.isRunning ? (activeTurnByThread.get(threadId) ?? cached?.activeTurnId ?? null) : null;
      const clearUnread = Boolean(threadId && (st.isRunning || st.isWaiting));
      if (clearUnread) {
        saveUnreadFallback(threadId, false);
        localReadCleared.set(threadId, now());
      }
      if (cached) {
        Object.assign(cached, {
          status: st.status,
          rawStatus: params.status,
          activeFlags: st.activeFlags,
          isRunning: st.isRunning,
          isWaiting: st.isWaiting,
          turnActive: st.isRunning,
          activeTurnId: nextActiveTurnId,
          ...(clearUnread ? { unread: false } : {}),
        });
      }
      if (threadId && !st.isRunning && !st.isWaiting && !interruptedThreadIds.has(threadId) && (queuesByThread.get(threadId)?.length || 0) > 0 && inbox.listItems({ threadId }).counts.total === 0) {
        scheduleQueueAutoStart(threadId);
      }
      return emitDelta('codex_summaries', {
        changed: [{ id: threadId, ...st, turnActive: st.isRunning, activeTurnId: nextActiveTurnId, ...(clearUnread ? { unread: false, readStateCleared: true } : {}) }],
      });
    }
    if (method === 'turn/plan/updated') return emitDelta('codex_plan', { threadId, turnId, explanation: params.explanation ?? null, plan: params.plan || [] });
    if (method === 'turn/diff/updated') return emitDelta('codex_diff', { threadId, turnId, diff: params.diff || '' });
    if (method === 'thread/tokenUsage/updated') {
      if (threadId && params.tokenUsage) tokenUsageByThread.set(threadId, params.tokenUsage);
      return emitDelta('codex_usage', { threadId, turnId, tokenUsage: params.tokenUsage });
    }
    if (method === 'thread/name/updated') {
      const patch = { id: threadId, name: params.threadName ?? null, title: params.threadName || undefined };
      const cached = threadsById.get(threadId);
      if (cached && patch.title) Object.assign(cached, patch);
      return emitDelta('codex_summaries', { changed: [patch] });
    }
    if (method === 'thread/section/changed') {
      if (threadId) {
        const nextPinned = isPinnedSection(params.sectionId !== undefined ? params.sectionId : params.section, getPinnedSectionId());
        const cached = threadsById.get(threadId);
        if (cached) cached.pinned = nextPinned;
        if (getLivePinnedIds() instanceof Set) {
          if (nextPinned) getLivePinnedIds().add(threadId);
          else getLivePinnedIds().delete(threadId);
        }
        return emitDelta('codex_summaries', { changed: [{ id: threadId, pinned: nextPinned }] });
      }
      return;
    }
    if (method === 'thread/readState/changed') {
      const cached = threadsById.get(threadId);
      const isBusy = Boolean(activeTurnByThread.has(threadId) || cached?.isRunning || cached?.isWaiting || (threadId && inbox.listItems({ threadId }).counts.total > 0));
      const unread = isBusy ? false : Boolean(params.readState?.firstUnread);
      if (cached) cached.unread = unread;
      if (threadId) {
        if (unread) localReadCleared.delete(threadId);
        else localReadCleared.set(threadId, now());
        saveUnreadFallback(threadId, unread);
      }
      return emitDelta('codex_summaries', { changed: [{ id: threadId, unread, ...(!unread ? { readStateCleared: true } : {}) }] });
    }
    if (method === 'thread/queue/changed') return void syncQueueAndEmit(threadId);
    if (method === 'serverRequest/resolved') return inbox.closeRequest(params.requestId, 'server_resolved');
    if (method === 'account/rateLimits/updated') { quotaClient.clearCache(); return emitDelta('codex_usage', { rateLimits: params.rateLimits }); }
    if (method === 'error') return emitDelta('codex_error', { threadId, turnId, error: params.error, willRetry: Boolean(params.willRetry) });
  }

  return {
    registerAsyncQuestionFromStep, registerPlanImplementation, pickLatestTurn, hydratePendingPlanFromSteps,
    recordThreadStepPaths, isListableThread, handleNotification,
  };
}
