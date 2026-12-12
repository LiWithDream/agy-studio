import {
  applyCodexSnapshotByteBudget, inferPermissionMode, mergeAnsweredQuestionsIntoSteps, normalizeSandboxPolicy,
  normalizeTurnItemsToSteps,
} from './codex-normalizer.mjs';

export function createCodexSnapshots({
  diskFallback, ensureOnline, threadsById, hydratePendingPlanFromSteps, inbox, recordThreadStepPaths,
  cdpClient, readThreadMetaSafe, queuesByThread, isMethodMissing, capabilities, activeTurnByThread,
  liveAnsweredQaByThread, registerAsyncQuestionFromStep, streamsByThread, setActiveTurn, clearActiveTurn,
  pickLatestTurn, loadUnreadSet, toNormalizedThread, getSingleThreadHistCounts, triggerBackgroundThreadResume,
  backgroundTasks, tokenUsageByThread, isTerminalTurnSt, now, activeTurnAtByThread,
}) {
  function resolveThreadPolicyWithDisk(threadId, res, cached) {
    let approvalPolicy = res?.approvalPolicy ?? res?.thread?.approvalPolicy ?? cached?.approvalPolicy ?? '';
    let sandboxPolicy = normalizeSandboxPolicy(res?.sandboxPolicy ?? res?.sandbox ?? res?.thread?.sandboxPolicy ?? res?.thread?.sandbox ?? cached?.sandboxPolicy);
    let diskPolicy = null;
    if (!approvalPolicy || !sandboxPolicy) {
      diskPolicy = diskFallback.getThreadPolicyById?.(threadId) || null;
      if (diskPolicy) {
        if (!approvalPolicy && diskPolicy.approvalPolicy) approvalPolicy = diskPolicy.approvalPolicy;
        if (!sandboxPolicy && diskPolicy.sandboxPolicy) sandboxPolicy = normalizeSandboxPolicy(diskPolicy.sandboxPolicy);
      }
    }
    const permissionMode = String(res?.permissionMode ?? res?.thread?.permissionMode ?? '').trim() || inferPermissionMode(approvalPolicy, sandboxPolicy) || cached?.permissionMode || '';
    return { approvalPolicy, sandboxPolicy, permissionMode, diskPolicy };
  }

  async function getThreadSnapshot({ threadId, cursor = '', limit = 15 } = {}) {
    if (!(await ensureOnline())) {
      const prevCached = threadsById.get(threadId) || null;
      const snap = diskFallback.getThreadSnapshot({ threadId, cursor, limit });
      if (!cursor && Array.isArray(snap?.steps) && snap.steps.length > 0) {
        const lastStep = snap.steps[snap.steps.length - 1];
        if (lastStep?.turnId && lastStep.turnStatus === 'completed') hydratePendingPlanFromSteps(threadId, lastStep.turnId, snap.steps.filter((s) => s.turnId === lastStep.turnId));
      }
      const diskInbox = inbox.listItems({ threadId });
      if (snap?.thread) {
        if (diskInbox.counts.total > 0) { snap.thread.pendingCount = diskInbox.counts.total; snap.thread.blockingCount = diskInbox.counts.blocking; snap.thread.unread = false; }
        for (const k of ['approvalPolicy', 'sandboxPolicy', 'permissionMode']) if (!snap.thread[k] && prevCached?.[k]) snap.thread[k] = prevCached[k];
        threadsById.set(threadId, snap.thread);
      }
      const diskSteps = applyCodexSnapshotByteBudget(Array.isArray(snap?.steps) ? snap.steps : []);
      recordThreadStepPaths(threadId, snap?.steps, snap?.thread?.cwd || '');
      return {
        ...snap, steps: diskSteps, inboxItems: diskInbox.items, source: 'disk', hostAttached: false,
        ...(snap?.thread?.approvalPolicy ? { approvalPolicy: snap.thread.approvalPolicy } : {}),
        ...(snap?.thread?.sandboxPolicy ? { sandboxPolicy: snap.thread.sandboxPolicy } : {}),
        ...(snap?.thread?.permissionMode ? { permissionMode: snap.thread.permissionMode } : {}),
      };
    }
    Promise.resolve(cdpClient.watchManagerThread?.(threadId)).catch(() => {});
    const pageLimit = Math.min(50, Math.max(1, Number(limit) || 15));
    const queueTimeoutMs = 1200;
    const [metaSettled, turnsSettled, queueSettled] = await Promise.allSettled([
      readThreadMetaSafe(threadId),
      cdpClient.rpc('thread/turns/list', { threadId, itemsView: 'full', limit: pageLimit, sortDirection: 'desc', ...(cursor ? { cursor } : {}) }, { timeoutMs: 8000 }),
      cursor ? Promise.resolve({ data: queuesByThread.get(threadId) || [] }) : cdpClient.rpc('thread/queue/list', { threadId }, { timeoutMs: queueTimeoutMs }),
    ]);
    if (metaSettled.status === 'rejected') throw metaSettled.reason;
    const res = metaSettled.value;
    const turnsVal = turnsSettled.status === 'fulfilled' ? turnsSettled.value : null;
    if (turnsSettled.status === 'rejected' && isMethodMissing(turnsSettled.reason)) capabilities.timelinePaginationApi = false;

    let turns = Array.isArray(turnsVal?.data) ? turnsVal.data : null;
    let fallbackCursor = null;
    let usedFallbackTurns = false;
    const isSqlCursor = !cursor || cursor.startsWith('ord:') || cursor.startsWith('off:');
    const isNonPaginatedEmpty = Array.isArray(turns) && turns.length === 0 && res?.thread?.historyMode && res.thread.historyMode !== 'paginated';
    if (turnsSettled.status === 'rejected' || (!cursor && isNonPaginatedEmpty) || ((cursor.startsWith('ord:') || cursor.startsWith('off:')) && isNonPaginatedEmpty)) {
      let fallbackTurns = Array.isArray(res?.thread?.turns) && res.thread.turns.length > 0 ? res.thread.turns : null;
      if (!fallbackTurns && isSqlCursor && typeof diskFallback.queryHistoryTurnsPage === 'function') {
        const dbPage = diskFallback.queryHistoryTurnsPage(threadId, { cursor, limit: pageLimit });
        if (dbPage && Array.isArray(dbPage.turns) && dbPage.turns.length > 0) {
          fallbackTurns = dbPage.turns;
          fallbackCursor = dbPage.nextCursor ?? null;
        }
      }
      if (!fallbackTurns && !cursor) {
        try {
          const fullRead = await cdpClient.rpc('thread/read', { threadId, includeTurns: true }, { timeoutMs: 8000 });
          if (Array.isArray(fullRead?.thread?.turns)) fallbackTurns = fullRead.thread.turns;
        } catch {}
      }
      if (fallbackTurns) { turns = fallbackTurns; usedFallbackTurns = true; }
      else if (turnsSettled.status === 'rejected' && !isMethodMissing(turnsSettled.reason) && !activeTurnByThread.has(threadId)) throw turnsSettled.reason;
    }

    const finalTurns = Array.isArray(turns) ? turns : [];
    const queueList = queueSettled.status === 'fulfilled' && Array.isArray(queueSettled.value?.data) ? queueSettled.value.data : [];
    queuesByThread.set(threadId, queueList);
    const rawSteps = mergeAnsweredQuestionsIntoSteps(
      normalizeTurnItemsToSteps(finalTurns, threadId),
      [...(diskFallback.getThreadAnsweredQuestions?.(threadId) || []), ...(liveAnsweredQaByThread.get(threadId) || [])]
    );
    recordThreadStepPaths(threadId, rawSteps, res?.thread?.cwd || res?.cwd || threadsById.get(threadId)?.cwd || '');
    if (!cursor) {
      let lastUserIdx = -1;
      for (let i = rawSteps.length - 1; i >= 0; i -= 1) {
        if (rawSteps[i]?.type === 'userMessage') { lastUserIdx = i; break; }
      }
      for (let i = lastUserIdx + 1; i < rawSteps.length; i += 1) {
        const s = rawSteps[i];
        if (s?.type === 'agentMessage' && s.isAsyncQuestion) {
          registerAsyncQuestionFromStep(threadId, s.turnId, s);
        }
      }
    }
    const stepItemIds = new Set(rawSteps.map((s) => s.itemId));
    const streamItems = Array.from(streamsByThread.get(threadId)?.itemsById.values() || []).filter((s) => !stepItemIds.has(s.itemId));
    const activeTurn = finalTurns.find((t) => t?.status === 'inProgress');
    if (activeTurn?.id) setActiveTurn(threadId, activeTurn.id);
    else if (res?.thread?.status?.type === 'idle' || res?.thread?.status?.type === 'notLoaded') clearActiveTurn(threadId);
    if (!cursor && !activeTurn && res?.thread?.status?.type !== 'active') {
      const latestTurn = pickLatestTurn(finalTurns, !usedFallbackTurns);
      const latestTurnId = String(latestTurn?.id || '');
      if (latestTurnId && latestTurn?.status === 'completed') {
        if (activeTurnByThread.get(threadId) === latestTurnId) clearActiveTurn(threadId, latestTurnId);
        if (!activeTurnByThread.has(threadId)) hydratePendingPlanFromSteps(threadId, latestTurnId, rawSteps.filter((s) => s.turnId === latestTurnId));
      }
    }

    const cached = threadsById.get(threadId) || null;
    const { approvalPolicy: snapApproval, sandboxPolicy: snapSandboxPolicy, permissionMode: snapPermMode, diskPolicy } = resolveThreadPolicyWithDisk(threadId, res, cached);
    const needBgResume = !snapApproval && !snapSandboxPolicy;
    const snapUnread = res?.readState && typeof res.readState === 'object' ? Boolean(res.readState.firstUnread)
      : (typeof res?.thread?.unread === 'boolean' ? res.thread.unread : (loadUnreadSet().has(threadId) || Boolean(cached?.unread)));
    const thread = toNormalizedThread(
      {
        ...(res?.thread || {}),
        model: res?.model || res?.thread?.model || diskPolicy?.model || undefined,
        reasoningEffort: res?.reasoningEffort || res?.thread?.reasoningEffort || diskPolicy?.reasoningEffort || undefined,
      },
      {
        histCounts: getSingleThreadHistCounts(threadId),
        unreadOverride: snapUnread,
        minStepCount: rawSteps.length,
        minTurnCount: finalTurns.length,
        extra: {
          ...(snapApproval ? { approvalPolicy: snapApproval } : {}),
          ...(snapSandboxPolicy ? { sandboxPolicy: snapSandboxPolicy } : {}),
          ...(snapPermMode ? { permissionMode: snapPermMode } : {}),
        },
      }
    );
    if (needBgResume) triggerBackgroundThreadResume(threadId);
    if (!cursor) void backgroundTasks.refresh().catch(() => {});
    const steps = applyCodexSnapshotByteBudget(rawSteps);
    const olderCursor = fallbackCursor ?? (turnsSettled.status === 'fulfilled' ? (turnsVal?.nextCursor ?? null) : null);
    return {
      ok: true, source: 'cdp', hostAttached: true, thread, steps, streamItems, queue: queueList,
      inboxItems: inbox.listItems({ threadId }).items, backwardsCursor: olderCursor, nextCursor: olderCursor, hasMore: Boolean(olderCursor),
      stepCount: thread.stepCount, turnCount: thread.turnCount, activeTurnId: activeTurnByThread.get(threadId) ?? null,
      model: thread.model, reasoningEffort: thread.reasoningEffort, collaborationMode: res?.collaborationMode ?? null,
      ...(thread.approvalPolicy ? { approvalPolicy: thread.approvalPolicy } : {}),
      ...(thread.sandboxPolicy ? { sandboxPolicy: thread.sandboxPolicy } : {}),
      ...(thread.permissionMode ? { permissionMode: thread.permissionMode } : {}),
      tokenUsage: tokenUsageByThread.get(threadId) ?? diskFallback.getThreadTokenUsage?.(threadId) ?? null, activeWriterExternal: false,
    };
  }

  async function watchThread(threadId) {
    if (!(await ensureOnline())) {
      const snap = diskFallback.getThreadSnapshot({ threadId, limit: 1 });
      if (snap?.thread) threadsById.set(threadId, snap.thread);
      return { ok: true, source: 'disk', hostAttached: false, thread: snap.thread, activeTurnId: null, activeWriterExternal: false };
    }
    Promise.resolve(cdpClient.watchManagerThread?.(threadId)).catch(() => {});
    const res = await readThreadMetaSafe(threadId);
    const curWatchTurn = activeTurnByThread.get(threadId);
    if (curWatchTurn && (res?.thread?.status?.type === 'idle' || res?.thread?.status?.type === 'notLoaded')) {
      const diskSt = diskFallback.loadTurnStatuses?.([{ threadId, turnId: curWatchTurn }])?.get(`${threadId}:${curWatchTurn}`);
      if (isTerminalTurnSt(diskSt) || now() - (activeTurnAtByThread.get(threadId) || 0) > 15_000) clearActiveTurn(threadId, isTerminalTurnSt(diskSt) ? curWatchTurn : '');
    }
    const cached = threadsById.get(threadId) || null;
    const unread = cached?.unread ?? (res?.readState && typeof res.readState === 'object' ? Boolean(res.readState.firstUnread) : (typeof res?.thread?.unread === 'boolean' ? res.thread.unread : loadUnreadSet().has(threadId)));
    const { approvalPolicy, sandboxPolicy, permissionMode } = resolveThreadPolicyWithDisk(threadId, res, cached);
    const thread = toNormalizedThread(res?.thread || {}, {
      histCounts: getSingleThreadHistCounts(threadId),
      unreadOverride: unread,
      extra: {
        ...(approvalPolicy ? { approvalPolicy } : {}),
        ...(sandboxPolicy ? { sandboxPolicy } : {}),
        ...(permissionMode ? { permissionMode } : {}),
      },
    });
    void backgroundTasks.refresh().catch(() => {});
    return { ok: true, source: 'cdp', hostAttached: true, thread, activeTurnId: activeTurnByThread.get(threadId) ?? null, activeWriterExternal: false };
  }

  return {
    getThreadSnapshot, watchThread,
  };
}
