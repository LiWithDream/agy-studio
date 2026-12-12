import { editQueueText, groupQueueText } from '../shared/protocol.mjs';

export function createCodexQueue({
  isHostAttached, fail, cdpClient, queuesByThread, emitDelta, activeTurnByThread, interruptedThreadIds,
  queueStartLocks, inbox, startedQueueIds, withThreadLoaded, clearQueueAutoTimer, queueAutoTimers,
  autoStartQueueDelayMs, requireDesktop, buildUserInput, clearActiveTurn, completedTurnIds, startTurn,
}) {
  async function syncQueueAndEmit(threadId, { strict = false } = {}) {
    if (!isHostAttached()) {
      if (strict) throw fail('codex_not_connected');
      return [];
    }
    const qRes = await cdpClient.rpc('thread/queue/list', { threadId }, { timeoutMs: 4000 }).catch((err) => {
      if (strict) throw err;
      return null;
    });
    if (!Array.isArray(qRes?.data)) {
      if (strict) throw fail('queue_list_failed');
      return queuesByThread.get(threadId) || [];
    }
    const items = qRes.data;
    queuesByThread.set(threadId, items);
    emitDelta('codex_queue', { threadId, items });
    return items;
  }

  async function isThreadIdleOnServer(threadId) {
    try {
      const r = await cdpClient.rpc('thread/read', { threadId, includeTurns: false }, { timeoutMs: 4000 });
      return r?.thread?.status?.type !== 'active';
    } catch { return !activeTurnByThread.has(threadId); }
  }

  async function tryAutoStartNextQueued(threadId) {
    if (!isHostAttached() || activeTurnByThread.has(threadId) || interruptedThreadIds.has(threadId)) return;
    // A turn can complete while a queued steer is still being acknowledged.
    if (queueStartLocks.has(threadId)) return scheduleQueueAutoStart(threadId);
    if (inbox.listItems({ threadId }).counts.total > 0) return;
    queueStartLocks.add(threadId);
    let headId = '';
    try {
      if (!(await isThreadIdleOnServer(threadId)) || activeTurnByThread.has(threadId) || interruptedThreadIds.has(threadId)) return;
      const head = (await syncQueueAndEmit(threadId, { strict: true }))[0];
      if (!head?.id || startedQueueIds.has(head.id)) return;
      headId = head.id;
      startedQueueIds.add(headId);
      await withThreadLoaded(threadId, () => cdpClient.rpc('thread/queue/start', { threadId, queuedSubmissionId: headId }, { timeoutMs: 8000 }));
      await syncQueueAndEmit(threadId);
    } catch {
      if (headId) startedQueueIds.delete(headId);
    } finally { queueStartLocks.delete(threadId); }
  }

  function scheduleQueueAutoStart(threadId) {
    clearQueueAutoTimer(threadId);
    const timer = setTimeout(() => { queueAutoTimers.delete(threadId); tryAutoStartNextQueued(threadId).catch(() => {}); }, autoStartQueueDelayMs);
    timer.unref?.();
    queueAutoTimers.set(threadId, timer);
  }

  async function queueRpc(rpcMethod, body) {
    await requireDesktop();
    if (rpcMethod !== 'thread/queue/update' && queueStartLocks.has(body.threadId)) throw fail('queue_start_in_flight');
    const res = await withThreadLoaded(body.threadId, () => cdpClient.rpc(rpcMethod, body, { timeoutMs: 6000 }));
    return { ok: true, ...(res || {}), items: await syncQueueAndEmit(body.threadId) };
  }

  function queueParts(item) {
    const raw = Array.isArray(item.input) ? item.input : [];
    const parts = raw.filter((p) => p?.type && p.type !== 'text');
    const text = raw.filter((p) => p?.type === 'text').map((p) => p.text).join('\n') ||
      item.text || (parts.length ? '' : item.previewText || item.preview || '');
    if (Number(item.mediaCount || 0) > parts.filter(isQueueImage).length) throw fail('queue_attachments_changed');
    return { text, parts };
  }

  function isQueueImage(p) {
    return p.type === 'localImage' || p.type === 'image';
  }

  async function queueUpdate({ threadId, queuedSubmissionId, text, imageEdit, replaceFiles }) {
    await requireDesktop();
    if (queueStartLocks.has(threadId)) throw fail('queue_start_in_flight');
    queueStartLocks.add(threadId);
    try {
      const list = await syncQueueAndEmit(threadId, { strict: true });
      const item = list.find((q) => q.id === queuedSubmissionId);
      if (!item || startedQueueIds.has(item.id)) throw fail('queued_message_not_found');
      const original = queueParts(item);
      const content = editQueueText(original.text, text, replaceFiles);
      let parts = original.parts;
      if (imageEdit) {
        if (imageEdit.count !== parts.filter(isQueueImage).length) throw fail('queue_attachments_changed');
        let index = 0;
        parts = parts.filter((p) => !isQueueImage(p) || !imageEdit.remove.includes(index++));
        if (imageEdit.add.length) parts.push(...await buildUserInput(threadId, { media: imageEdit.add }));
      }
      if ((!content && !parts.length) || content.length > 16_384) throw fail('invalid_text_length');
      const input = content ? [{ type: 'text', text: content }, ...parts] : parts;
      return await queueRpc('thread/queue/update', { threadId, queuedSubmissionId, input });
    } finally { queueStartLocks.delete(threadId); }
  }

  async function queueStart({ threadId, queuedSubmissionId = '' }) {
    await requireDesktop();
    if (queueStartLocks.has(threadId)) throw fail('queue_start_in_flight');
    let reserved = false;
    queueStartLocks.add(threadId);
    try {
      if (!queuedSubmissionId) queuedSubmissionId = (await syncQueueAndEmit(threadId, { strict: true }))[0]?.id;
      if (!queuedSubmissionId || startedQueueIds.has(queuedSubmissionId)) throw fail('queued_message_not_found');
      interruptedThreadIds.delete(threadId);
      startedQueueIds.add(queuedSubmissionId);
      reserved = true;
      const res = await withThreadLoaded(threadId, () => cdpClient.rpc('thread/queue/start', { threadId, ...(queuedSubmissionId ? { queuedSubmissionId } : {}) }, { timeoutMs: 8000 }));
      return { ok: true, ...(res || {}), items: await syncQueueAndEmit(threadId) };
    } catch (err) {
      if (reserved) startedQueueIds.delete(queuedSubmissionId);
      throw err;
    } finally { queueStartLocks.delete(threadId); }
  }

  async function steerTurn(threadId, expectedTurnId, input, clientUserMessageId, fromInbox = false) {
    if (!expectedTurnId) throw fail('turn_already_ended');
    try {
      const res = await cdpClient.rpc('turn/steer', { threadId, expectedTurnId, input, ...(clientUserMessageId ? { clientUserMessageId } : {}) }, { timeoutMs: 8000 });
      if (!fromInbox) {
        inbox.closeAsyncByThread?.(threadId, 'user_replied');
        inbox.closePlanByThread?.(threadId, 'user_replied');
      }
      return { ok: true, mode: 'steered', turnId: res?.turnId || expectedTurnId };
    } catch (err) {
      if (await isThreadIdleOnServer(threadId) || /completed|ended|not active|no active turn|invalid expected/i.test(String(err?.message || ''))) {
        if (activeTurnByThread.get(threadId) === expectedTurnId) clearActiveTurn(threadId, expectedTurnId);
        throw fail('turn_already_ended');
      }
      throw err;
    }
  }

  async function queueSteer({ threadId, queuedSubmissionId, expectedTurnId, text }) {
    await requireDesktop();
    const target = expectedTurnId || activeTurnByThread.get(threadId);
    if (!target) throw fail('turn_already_ended');
    if (queueStartLocks.has(threadId)) throw fail('queue_start_in_flight');
    if (startedQueueIds.has(queuedSubmissionId)) throw fail('queued_message_not_found');
    queueStartLocks.add(threadId);
    try {
      const list = await syncQueueAndEmit(threadId, { strict: true });
      const item = list.find((q) => q.id === queuedSubmissionId);
      if (!item) throw fail('queued_message_not_found');
      const active = activeTurnByThread.get(threadId);
      if ((active && active !== target) || completedTurnIds.has(target)) throw fail('turn_already_ended');
      const original = queueParts(item);
      const content = editQueueText(original.text, text);
      if (content.length > 16_384 || (!content && !original.parts.length)) throw fail('invalid_text_length');
      const input = text === undefined && item.input?.length ? item.input
        : [...(content ? [{ type: 'text', text: content }] : []), ...original.parts];
      // Keep the native submission queued until the running turn accepts it.
      const result = await steerTurn(threadId, target, input, item.clientUserMessageId);
      return { ...result, ...await cleanupAccepted(threadId, list, [item]) };
    } finally { queueStartLocks.delete(threadId); }
  }

  async function cleanupAccepted(threadId, list, selected) {
    const deleted = new Set();
    for (const item of selected) startedQueueIds.add(item.id);
    for (const { id: queuedSubmissionId } of selected) {
      try {
        const res = await withThreadLoaded(threadId, () => cdpClient.rpc('thread/queue/delete', { threadId, queuedSubmissionId }, { timeoutMs: 6000 }));
        if (res?.deleted !== false) deleted.add(queuedSubmissionId);
      } catch { /* Never retry an accepted send because cleanup failed. */ }
    }
    const items = await syncQueueAndEmit(threadId, { strict: true }).catch(() => {
      const remaining = (queuesByThread.get(threadId) || list).filter((q) => !deleted.has(q.id));
      queuesByThread.set(threadId, remaining);
      emitDelta('codex_queue', { threadId, items: remaining });
      return remaining;
    });
    return { items, cleanupPending: items.some((q) => selected.some((x) => x.id === q.id)) };
  }

  async function queueMergeSend({ threadId, queuedSubmissionIds = [], textOverrides = null } = {}) {
    await requireDesktop();
    const ids = new Set(queuedSubmissionIds);
    if (ids.size < 2) throw fail('invalid_queued_submission_ids');
    if (queueStartLocks.has(threadId)) throw fail('queue_start_in_flight');
    queueStartLocks.add(threadId);
    try {
      const list = await syncQueueAndEmit(threadId, { strict: true });
      const selected = list.filter((q) => ids.has(q.id));
      if (selected.length !== ids.size || selected.some((q) => startedQueueIds.has(q.id))) throw fail('queued_message_not_found');
      const parts = [];
      const rows = selected.map((item) => {
        const original = queueParts(item);
        const text = editQueueText(original.text, textOverrides?.[item.id]);
        if (!text && !original.parts.length) throw fail('invalid_text_length');
        parts.push(...original.parts);
        return { text, count: original.parts.filter(isQueueImage).length };
      });
      if (parts.filter(isQueueImage).length > 12) throw fail('too_many_media_items');
      const text = groupQueueText(rows);
      if (text.length > 16_384) throw fail('invalid_text_length');
      const input = [{ type: 'text', text }, ...parts];
      const active = activeTurnByThread.get(threadId);
      let result;
      if (active) {
        try {
          const reply = await cdpClient.rpc('turn/steer', { threadId, expectedTurnId: active, input }, { timeoutMs: 8000 });
          result = { mode: 'steered', turnId: reply?.turnId || active };
        } catch (err) {
          // A transport error does not prove rejection. Never replay an ambiguous send.
          if (!/turn.*(?:completed|ended|not active)|no active turn|invalid expected/i.test(String(err?.message || ''))) throw err;
          if (activeTurnByThread.get(threadId) === active) clearActiveTurn(threadId, active);
          if (activeTurnByThread.has(threadId)) throw err;
        }
      }
      if (!result) {
        const turn = await startTurn(threadId, input);
        if (!turn?.id) throw fail('queue_send_unconfirmed');
        result = { mode: 'turn_started', turn };
      }
      interruptedThreadIds.delete(threadId);
      clearQueueAutoTimer(threadId);
      inbox.closeAsyncByThread?.(threadId, 'user_replied');
      inbox.closePlanByThread?.(threadId, 'user_replied');
      const cleanup = await cleanupAccepted(threadId, list, selected);
      if (!activeTurnByThread.has(threadId) && cleanup.items.length) scheduleQueueAutoStart(threadId);
      return { ok: true, ...result, mergedCount: rows.length, text, ...cleanup };
    } finally { queueStartLocks.delete(threadId); }
  }

  return {
    syncQueueAndEmit, scheduleQueueAutoStart, queueRpc, queueUpdate, queueStart, steerTurn, queueSteer,
    queueMergeSend,
  };
}
