/**
 * Write & interaction action handlers for Remote Tap.
 * Zero MutationObserver, zero DOM mutations.
 */
import { editQueueText, groupQueueText, isTurboPreset, validQueueImageEdit, validateMediaItems, MAX_MEDIA_ITEMS } from '../../../remote/shared/protocol.mjs';
import {
  CANONICAL_COMPACT_SLASH_INFO,
  DELIVERY_STRATEGY_NEXT_INVOCATION,
  DELIVERY_STRATEGY_WHEN_IDLE,
  MAX_FIELD_CHARS,
  buildMarkReadAnnotationPatch,
  buildMessageItemsWithSlashCommands,
  buildSlashCommandItems,
  computeWaitingStepHashAsync,
  isValidActionsCtx,
  extractPendingAgentMessageDetails,
  isSummaryTurnActive,
  normalizeSummaryStatus,
  normalizeWaitingSteps,
  toJsonSafe,
} from './remote-tap-helpers.mjs';

const PERMISSION_SCOPE_ONCE = 1;

export function decodeBase64ToBytes(b64) {
  if (typeof atob === 'function') {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  }
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(b64, 'base64'));
  }
  throw new Error('base64_decode_unavailable');
}

export function buildTapMediaObjects(rawMedia) {
  const valid = validateMediaItems(rawMedia);
  if (!valid.ok) return valid;
  if (valid.items.length === 0) return { ok: true, media: [] };
  const out = [];
  const zeroTs = typeof BigInt === 'function' ? BigInt(0) : 0;
  for (const item of valid.items) {
    const bytes = decodeBase64ToBytes(item.dataBase64);
    if (!bytes.length) return { ok: false, error: 'invalid_media_data' };
    out.push({
      $typeName: 'exa.codeium_common_pb.Media',
      mimeType: item.mimeType,
      description: item.name,
      payload: { case: 'inlineData', value: bytes },
      uri: '',
      thumbnail: bytes,
      durationSeconds: 0,
      mediaId: '',
      displayName: '',
      startTimeMs: zeroTs,
      endTimeMs: zeroTs,
      fps: 0,
      mediaResolution: 0,
      contentLayers: [],
      documentContentLayers: [],
      visibleCells: '',
      spreadsheetContentLayers: [],
    });
  }
  return { ok: true, media: out };
}

export function createTapWriteActions({
  rt,
  uuidRe,
  streams,
  locateHandles,
  safeCall,
  readPresetInfo,
  isConversationActiveInDom,
  discoverSlashCommandItems,
  flushSummaries,
  queueManager = null,
}) {
  function checkOwnsConversation(payload) {
    const cid = typeof payload?.cascadeId === 'string' ? payload.cascadeId.trim() : '';
    if (!uuidRe.test(cid)) return { ok: false, error: 'invalid_cascade_id' };
    const { store } = locateHandles();
    const st = store ? safeCall(() => store.getState()) : null;
    const owned = Boolean(st?.trajectorySummaries?.summaries?.[cid]);
    const active = Boolean(
      typeof window !== 'undefined' &&
        typeof window.location?.pathname === 'string' &&
        window.location.pathname.includes(cid)
    );
    const visible = typeof document !== 'undefined' ? !document.hidden : true;
    return { ok: true, owned, active, visible };
  }

  async function sendMessage(payload) {
    const cid = typeof payload?.cascadeId === 'string' ? payload.cascadeId.trim() : '';
    if (!uuidRe.test(cid)) return { ok: false, error: 'invalid_cascade_id' };
    if (typeof payload?.text !== 'string') return { ok: false, error: 'invalid_text' };
    const text = payload.text;
    const rawApprovedUri = typeof payload?.approvedArtifactUri === 'string' ? payload.approvedArtifactUri.trim() : '';
    if (
      rawApprovedUri &&
      (!/^file:\/\//i.test(rawApprovedUri) || rawApprovedUri.length > 1024 || /[\r\n\0]/.test(rawApprovedUri))
    ) {
      return { ok: false, error: 'invalid_artifact_uri' };
    }
    const mediaRes = buildTapMediaObjects(payload?.media);
    if (!mediaRes.ok) return { ok: false, error: mediaRes.error };
    const mediaObjs = mediaRes.media;
    if ((!text.trim() && mediaObjs.length === 0 && !rawApprovedUri) || text.length > MAX_FIELD_CHARS) {
      return { ok: false, error: 'invalid_text_length' };
    }

    let { store, lsClient, prefStore } = locateHandles();
    if (!lsClient) {
      ({ store, lsClient, prefStore } = locateHandles(true));
    }
    if (!lsClient || typeof lsClient.sendUserCascadeMessage !== 'function') {
      return { ok: false, error: 'send_not_supported' };
    }

    const st = store ? safeCall(() => store.getState()) : null;
    const { globalPreset } = readPresetInfo(st, prefStore);
    if (isTurboPreset(globalPreset) && payload?.turboWriteConfirmed !== true) {
      return { ok: false, error: 'turbo_write_confirmation_required', globalPreset: globalPreset ?? null };
    }

    try {
      const built = buildMessageItemsWithSlashCommands(text, discoverSlashCommandItems());
      const rawSendMode = typeof payload?.sendMode === 'string' ? payload.sendMode.trim().toLowerCase() : '';
      const sum = st?.trajectorySummaries?.summaries?.[cid] || null;
      const streamEntry = streams.get(cid) || null;
      const sumStatus = sum ? normalizeSummaryStatus(sum) : '';
      const isBusy = queueManager
        ? queueManager.isBusyForQueue(cid)
        : Boolean(
            (sum && (isSummaryTurnActive(sum) || sum.notFullyIdle || sumStatus === 'RUNNING' || sumStatus === 'WAITING')) ||
              streamEntry?.lastStatus === 'RUNNING' ||
              (Array.isArray(streamEntry?.lastQueuedMessages) && streamEntry.lastQueuedMessages.length > 0)
          );
      if (rawSendMode === 'queue' && isBusy && queueManager) {
        const enq = queueManager.enqueue(cid, {
          text,
          media: mediaObjs,
          turboWriteConfirmed: Boolean(payload?.turboWriteConfirmed),
        });
        if (!enq.ok) return enq;
        return {
          ok: true,
          cascadeId: cid,
          globalPreset: globalPreset ?? null,
          mediaCount: mediaObjs.length,
          deliveryStrategy: DELIVERY_STRATEGY_WHEN_IDLE,
          queued: true,
          queuedMessage: enq.item,
          queuedMessages: enq.queuedMessages,
          ...(built.matchedSlash ? { slashCommand: built.matchedSlash } : {}),
        };
      }
      let deliveryStrategy = 0;
      if (rawSendMode === 'queue') {
        deliveryStrategy = isBusy ? DELIVERY_STRATEGY_WHEN_IDLE : DELIVERY_STRATEGY_NEXT_INVOCATION;
      } else if (rawSendMode === 'steer') {
        deliveryStrategy = DELIVERY_STRATEGY_NEXT_INVOCATION;
      }
      await lsClient.sendUserCascadeMessage({
        cascadeId: cid,
        items: built.items,
        ...(mediaObjs.length ? { media: mediaObjs } : {}),
        ...(rawApprovedUri
          ? {
              artifactComments: [
                {
                  artifactUri: rawApprovedUri,
                  scope: { case: 'fullFile', value: {} },
                  approvalStatus: 1,
                  comment: '',
                },
              ],
            }
          : {}),
        ...(deliveryStrategy ? { deliveryStrategy } : {}),
      });
      if (deliveryStrategy !== DELIVERY_STRATEGY_WHEN_IDLE) {
        queueManager?.markDispatched?.(cid);
      }
      if (built.matchedSlash === 'compact' && isConversationActiveInDom(cid)) {
        safeCall(() => window.__agClaudeUxBridge?.syncCompactVisualState?.(true));
      }
      return {
        ok: true,
        cascadeId: cid,
        globalPreset: globalPreset ?? null,
        mediaCount: mediaObjs.length,
        ...(rawApprovedUri ? { approvedArtifactUri: rawApprovedUri } : {}),
        ...(deliveryStrategy ? { deliveryStrategy, queued: deliveryStrategy === DELIVERY_STRATEGY_WHEN_IDLE } : {}),
        ...(built.matchedSlash ? { slashCommand: built.matchedSlash } : {}),
      };
    } catch (err) {
      return { ok: false, error: String(err?.message || err || 'send_failed') };
    }
  }

  function readQueuedDetailsForConvo(cid) {
    const entry = streams.get(cid);
    const as = entry?.ap ? safeCall(() => entry.ap.getState()) : null;
    return as ? extractPendingAgentMessageDetails(as) : [];
  }

  async function deleteQueuedMessage(payload) {
    const cid = typeof payload?.cascadeId === 'string' ? payload.cascadeId.trim() : '';
    if (!uuidRe.test(cid)) return { ok: false, error: 'invalid_cascade_id' };
    const messageId = typeof payload?.messageId === 'string' ? payload.messageId.trim() : '';
    if (!messageId || messageId.length > 160) return { ok: false, error: 'invalid_message_id' };

    const managedDel = queueManager?.deleteManaged?.(cid, messageId);
    if (managedDel) return managedDel;

    let { lsClient } = locateHandles();
    if (!lsClient) ({ lsClient } = locateHandles(true));
    if (!lsClient || typeof lsClient.deleteAgentMessage !== 'function') {
      return { ok: false, error: 'queue_delete_not_supported' };
    }
    try {
      await lsClient.deleteAgentMessage({ messageId, recipient: cid });
      return { ok: true, cascadeId: cid, messageId };
    } catch (err) {
      return { ok: false, error: String(err?.message || err || 'queue_delete_failed') };
    }
  }

  async function updateQueuedMessage(payload) {
    const cid = typeof payload?.cascadeId === 'string' ? payload.cascadeId.trim() : '';
    if (!uuidRe.test(cid)) return { ok: false, error: 'invalid_cascade_id' };
    const messageId = typeof payload?.messageId === 'string' ? payload.messageId.trim() : '';
    if (!messageId || messageId.length > 160) return { ok: false, error: 'invalid_message_id' };
    if (typeof payload?.text !== 'string') return { ok: false, error: 'invalid_text' };
    let { store, lsClient, prefStore } = locateHandles();
    if (!lsClient) ({ store, lsClient, prefStore } = locateHandles(true));
    const st = store ? safeCall(() => store.getState()) : null;
    const { globalPreset } = readPresetInfo(st, prefStore);
    if (isTurboPreset(globalPreset) && payload?.turboWriteConfirmed !== true) {
      return { ok: false, error: 'turbo_write_confirmation_required', globalPreset: globalPreset ?? null };
    }
    const managed = queueManager?.peekManaged?.(cid, messageId);
    const native = managed ? [] : readQueuedDetailsForConvo(cid);
    const idx = native.findIndex((m) => m.id === messageId);
    const original = managed || native[idx];
    if (!original) return { ok: false, error: 'queued_message_not_found' };
    const nextText = editQueueText(original.text, payload.text, payload.replaceFiles === true);
    let media = original.media || [];
    const edit = payload.imageEdit;
    if (edit !== undefined) {
      if (!validQueueImageEdit(edit) || edit.count !== media.length) return { ok: false, error: 'queue_attachments_changed' };
      const added = buildTapMediaObjects(edit.add);
      if (!added.ok) return added;
      media = media.filter((_, i) => !edit.remove.includes(i)).concat(added.media);
      if (media.length > MAX_MEDIA_ITEMS && added.media.length) return { ok: false, error: 'too_many_media_items' };
    }
    if ((!nextText && !media.length) || nextText.length > MAX_FIELD_CHARS) return { ok: false, error: 'invalid_text_length' };
    if (managed) return queueManager.updateManaged(cid, messageId, nextText, media);
    if (!lsClient?.deleteAgentMessage || !lsClient?.sendUserCascadeMessage) return { ok: false, error: 'queue_update_not_supported' };

    // Native AGY can only append, then delete. Rotate each trailing item
    // individually, keeping its original until its replacement is accepted.
    const slashItems = discoverSlashCommandItems();
    const result = { ok: true, cascadeId: cid, messageId, text: nextText, refreshQueue: true };
    for (const item of [{ id: messageId, text: nextText, media }, ...native.slice(idx + 1)]) {
      try {
        const built = buildMessageItemsWithSlashCommands(item.text, slashItems);
        await lsClient.sendUserCascadeMessage({
          cascadeId: cid, items: built.items,
          ...(item.media?.length ? { media: item.media } : {}),
          deliveryStrategy: DELIVERY_STRATEGY_WHEN_IDLE,
        });
      } catch (err) {
        if (item.id !== messageId) return { ...result, orderChanged: true };
        return { ok: false, error: String(err?.message || err || 'queue_update_failed') };
      }
      try { await lsClient.deleteAgentMessage({ messageId: item.id, recipient: cid }); }
      catch { return { ...result, cleanupPending: true }; }
    }
    return result;
  }

  async function reorderQueuedMessages(payload) {
    const cid = typeof payload?.cascadeId === 'string' ? payload.cascadeId.trim() : '';
    if (!uuidRe.test(cid)) return { ok: false, error: 'invalid_cascade_id' };
    const messageIds = Array.isArray(payload?.messageIds)
      ? payload.messageIds.map((x) => String(x || '').trim()).filter(Boolean)
      : [];
    if (messageIds.length === 0 || messageIds.length > 50) {
      return { ok: false, error: 'invalid_message_ids' };
    }
    if (!queueManager) return { ok: false, error: 'queue_reorder_not_supported' };
    return queueManager.reorderManaged(cid, messageIds);
  }

  async function sendQueuedMessageNow(payload) {
    const cid = typeof payload?.cascadeId === 'string' ? payload.cascadeId.trim() : '';
    if (!uuidRe.test(cid)) return { ok: false, error: 'invalid_cascade_id' };
    const messageId = typeof payload?.messageId === 'string' ? payload.messageId.trim() : '';
    if (!messageId || messageId.length > 160) return { ok: false, error: 'invalid_message_id' };

    let { store, lsClient, prefStore } = locateHandles();
    if (!lsClient) ({ store, lsClient, prefStore } = locateHandles(true));
    if (!lsClient || typeof lsClient.sendUserCascadeMessage !== 'function') {
      return { ok: false, error: 'queue_send_now_not_supported' };
    }

    const st = store ? safeCall(() => store.getState()) : null;
    const { globalPreset } = readPresetInfo(st, prefStore);
    if (isTurboPreset(globalPreset) && payload?.turboWriteConfirmed !== true) {
      return { ok: false, error: 'turbo_write_confirmation_required', globalPreset: globalPreset ?? null };
    }

    const managedItem = queueManager?.peekManaged?.(cid, messageId) || null;
    if (managedItem) {
      const text = editQueueText(managedItem.text, payload.text);
      if (text.length > MAX_FIELD_CHARS) return { ok: false, error: 'invalid_text_length' };
      const media = Array.isArray(managedItem.media) ? managedItem.media : [];
      if (!text.trim() && media.length === 0) return { ok: false, error: 'queued_message_not_found' };
      try {
        const built = buildMessageItemsWithSlashCommands(text, discoverSlashCommandItems());
        await lsClient.sendUserCascadeMessage({
          cascadeId: cid,
          items: built.items,
          ...(media.length ? { media } : {}),
          deliveryStrategy: DELIVERY_STRATEGY_NEXT_INVOCATION,
        });
        queueManager.removeManagedMany(cid, new Set([messageId]));
        queueManager.markDispatched(cid);
        const queuedMessages = queueManager.emitQueueDelta(cid);
        flushSummaries?.(false);
        return { ok: true, cascadeId: cid, messageId, deliveryStrategy: DELIVERY_STRATEGY_NEXT_INVOCATION, queuedMessages };
      } catch (err) {
        return { ok: false, error: String(err?.message || err || 'queue_send_now_failed') };
      }
    }

    if (typeof lsClient.deleteAgentMessage !== 'function') {
      return { ok: false, error: 'queue_send_now_not_supported' };
    }

    const liveQueued = readQueuedDetailsForConvo(cid);
    const matched = liveQueued.find((m) => m.id === messageId) || null;
    if (!matched) return { ok: false, error: 'queued_message_not_found' };
    const text = editQueueText(matched.text, payload.text);
    if (text.length > MAX_FIELD_CHARS) return { ok: false, error: 'invalid_text_length' };
    const media = matched?.media || [];
    if (!text.trim() && media.length === 0) {
      return { ok: false, error: 'queued_message_not_found' };
    }

    try {
      const built = buildMessageItemsWithSlashCommands(text, discoverSlashCommandItems());
      await lsClient.sendUserCascadeMessage({
        cascadeId: cid,
        items: built.items,
        ...(media.length ? { media } : {}),
        deliveryStrategy: DELIVERY_STRATEGY_NEXT_INVOCATION,
      });
      queueManager?.markDispatched?.(cid);
      let cleanupPending = false;
      try { await lsClient.deleteAgentMessage({ messageId, recipient: cid }); }
      catch { cleanupPending = true; }
      return { ok: true, cascadeId: cid, messageId, cleanupPending, deliveryStrategy: DELIVERY_STRATEGY_NEXT_INVOCATION };
    } catch (err) {
      return { ok: false, error: String(err?.message || err || 'queue_send_now_failed') };
    }
  }

  async function mergeSendQueuedMessages(payload) {
    const cid = typeof payload?.cascadeId === 'string' ? payload.cascadeId.trim() : '';
    if (!uuidRe.test(cid)) return { ok: false, error: 'invalid_cascade_id' };
    const rawIds = Array.isArray(payload?.messageIds) ? payload.messageIds : [];
    const seenIds = new Set();
    const messageIds = [];
    for (const r of rawIds) {
      const id = typeof r === 'string' ? r.trim() : '';
      if (!id || id.length > 160 || seenIds.has(id)) continue;
      seenIds.add(id);
      messageIds.push(id);
    }
    if (messageIds.length === 0 || messageIds.length > 50) {
      return { ok: false, error: 'invalid_message_ids' };
    }

    let { store, lsClient, prefStore } = locateHandles();
    if (!lsClient) ({ store, lsClient, prefStore } = locateHandles(true));
    if (!lsClient || typeof lsClient.sendUserCascadeMessage !== 'function') {
      return { ok: false, error: 'queue_merge_send_not_supported' };
    }

    const st = store ? safeCall(() => store.getState()) : null;
    const { globalPreset } = readPresetInfo(st, prefStore);
    if (isTurboPreset(globalPreset) && payload?.turboWriteConfirmed !== true) {
      return { ok: false, error: 'turbo_write_confirmation_required', globalPreset: globalPreset ?? null };
    }

    const overrides = payload?.textOverrides && typeof payload.textOverrides === 'object' ? payload.textOverrides : {};
    const nativeDetails = readQueuedDetailsForConvo(cid);
    const nativeSelected = nativeDetails.filter((m) => seenIds.has(m.id));
    const managedSelected = [];
    if (queueManager) {
      const pubManaged = queueManager.getCombinedQueue(cid).filter((m) => m.source === 'managed');
      for (const pm of pubManaged) {
        if (!seenIds.has(pm.id)) continue;
        const full = queueManager.peekManaged(cid, pm.id);
        if (full) managedSelected.push(full);
      }
    }
    const orderedSelected = [...nativeSelected, ...managedSelected];
    if (orderedSelected.length !== seenIds.size || seenIds.size < 2) return { ok: false, error: 'queued_message_not_found' };
    if (nativeSelected.length && !lsClient.deleteAgentMessage) return { ok: false, error: 'queue_merge_send_not_supported' };
    const mergedMedia = [];
    const rows = [];
    for (const item of orderedSelected) {
      const text = editQueueText(item.text, overrides[item.id]);
      const media = item.media || [];
      if (!text && !media.length) return { ok: false, error: 'invalid_text_length' };
      rows.push({ text, count: media.length });
      mergedMedia.push(...media);
    }
    if (mergedMedia.length > 12) return { ok: false, error: 'too_many_media_items' };
    const mergedText = groupQueueText(rows);
    if (!mergedText.trim() || mergedText.length > MAX_FIELD_CHARS) return { ok: false, error: 'invalid_text_length' };

    try {
      const built = buildMessageItemsWithSlashCommands(mergedText, discoverSlashCommandItems());
      await lsClient.sendUserCascadeMessage({
        cascadeId: cid,
        items: built.items,
        ...(mergedMedia.length ? { media: mergedMedia } : {}),
        deliveryStrategy: DELIVERY_STRATEGY_NEXT_INVOCATION,
      });
      if (queueManager && managedSelected.length > 0) {
        queueManager.removeManagedMany(cid, new Set(managedSelected.map((m) => m.id)));
      }
      queueManager?.markDispatched?.(cid);
      let cleanupPending = false;
      for (const item of nativeSelected) {
        try { await lsClient.deleteAgentMessage({ messageId: item.id, recipient: cid }); }
        catch { cleanupPending = true; }
      }
      const queuedMessages = queueManager ? queueManager.emitQueueDelta(cid) : undefined;
      flushSummaries?.(false);
      return {
        ok: true,
        cascadeId: cid,
        cleanupPending,
        mergedCount: orderedSelected.length,
        text: mergedText,
        deliveryStrategy: DELIVERY_STRATEGY_NEXT_INVOCATION,
        queuedMessages,
      };
    } catch (err) {
      return { ok: false, error: String(err?.message || err || 'queue_merge_send_failed') };
    }
  }

  async function approveInteraction(payload) {
    const cid = typeof payload?.cascadeId === 'string' ? payload.cascadeId.trim() : '';
    if (!uuidRe.test(cid)) return { ok: false, error: 'invalid_cascade_id' };
    const decision = payload?.decision;
    const isPermDecision = decision === 'allow_once' || decision === 'deny';
    const isAskDecision = decision === 'answer_question' || decision === 'cancel_question';
    if (!isPermDecision && !isAskDecision) return { ok: false, error: 'invalid_decision' };
    const stepIndex = payload?.stepIndex;
    if (!Number.isInteger(stepIndex) || stepIndex < 0) return { ok: false, error: 'invalid_step_index' };
    const expectedHash = typeof payload?.waitingStepHash === 'string' ? payload.waitingStepHash.trim().toLowerCase() : '';
    if (!/^[0-9a-f]{16}$/.test(expectedHash)) return { ok: false, error: 'invalid_waiting_step_hash' };

    let { store, lsClient } = locateHandles();
    if (!store || !lsClient) {
      ({ store, lsClient } = locateHandles(true));
    }
    if (!store || typeof store.getState !== 'function') return { ok: false, error: 'store_unavailable' };
    if (!lsClient || typeof lsClient.handleCascadeUserInteraction !== 'function') {
      return { ok: false, error: 'approval_not_supported' };
    }

    const st = safeCall(() => store.getState());
    const sum = st?.trajectorySummaries?.summaries?.[cid] || null;
    if (!sum) return { ok: false, error: 'conversation_not_found' };

    const waiting = normalizeWaitingSteps(cid, sum.waitingSteps);
    let matched = null;
    for (const w of waiting) {
      if (w.stepIndex !== stepIndex) continue;
      const liveHash = await computeWaitingStepHashAsync(cid, w);
      if (liveHash && liveHash === expectedHash) {
        matched = w;
        break;
      }
    }
    if (!matched) {
      return { ok: false, error: 'waiting_step_mismatch' };
    }

    const formatApproveError = (err, stepIdx) => {
      const msg = String(err?.message || err || 'approve_failed');
      if (/input not registered for step/i.test(msg)) {
        return { ok: false, error: 'orphaned_waiting_step', detail: msg, stepIndex: stepIdx };
      }
      return { ok: false, error: msg };
    };

    const isAskStep = matched.interactionCase === 'askQuestion';
    if (isAskStep) {
      if (!isAskDecision) {
        return { ok: false, error: 'invalid_decision' };
      }
      const questions = Array.isArray(matched.questions) ? matched.questions : [];
      const cancelled = decision === 'cancel_question';
      const rawAnswers = Array.isArray(payload?.answers) ? payload.answers : [];
      const responses = questions.map((q, idx) => {
        if (cancelled) {
          return {
            question: q.question,
            options: q.options,
            isMultiSelect: Boolean(q.isMultiSelect),
            selectedOptionIds: [],
            writeInResponse: '',
            skipped: true,
          };
        }
        const ans = rawAnswers[idx] && typeof rawAnswers[idx] === 'object' ? rawAnswers[idx] : {};
        const validIds = new Set((q.options || []).map((o) => String(o.id)));
        const selIds = Array.isArray(ans.selectedOptionIds)
          ? ans.selectedOptionIds.map((x) => String(x)).filter((id) => (validIds.size > 0 ? validIds.has(id) : Boolean(id)))
          : [];
        const normalizedSel = q.isMultiSelect ? Array.from(new Set(selIds)) : selIds.slice(0, 1);
        const rawWriteIn = typeof ans.writeInResponse === 'string' ? ans.writeInResponse.trim().slice(0, 2000) : '';
        const writeIn = !q.isMultiSelect && normalizedSel.length > 0 ? '' : rawWriteIn;
        const skipped = Boolean(ans.skipped) || (normalizedSel.length === 0 && !writeIn);
        return {
          question: q.question,
          options: q.options,
          isMultiSelect: Boolean(q.isMultiSelect),
          selectedOptionIds: skipped ? [] : normalizedSel,
          writeInResponse: skipped ? '' : writeIn,
          skipped,
        };
      });
      try {
        await lsClient.handleCascadeUserInteraction(cid, {
          trajectoryId: matched.trajectoryId || '',
          stepIndex: matched.stepIndex,
          interaction: {
            case: 'askQuestion',
            value: {
              responses,
              cancelled,
            },
          },
        });
        return {
          ok: true,
          cascadeId: cid,
          stepIndex: matched.stepIndex,
          waitingStepHash: expectedHash,
          decision,
        };
      } catch (err) {
        return formatApproveError(err, matched.stepIndex);
      }
    }

    if (!isPermDecision) {
      return { ok: false, error: 'invalid_decision' };
    }
    if (matched.interactionCase && matched.interactionCase !== 'permission') {
      return {
        ok: false,
        error: 'unsupported_interaction_case',
        interactionCase: matched.interactionCase,
      };
    }

    try {
      await lsClient.handleCascadeUserInteraction(cid, {
        trajectoryId: matched.trajectoryId || '',
        stepIndex: matched.stepIndex,
        interaction: {
          case: 'permission',
          value: {
            allow: decision === 'allow_once',
            scope: PERMISSION_SCOPE_ONCE,
          },
        },
      });
      return {
        ok: true,
        cascadeId: cid,
        stepIndex: matched.stepIndex,
        waitingStepHash: expectedHash,
        decision,
      };
    } catch (err) {
      return formatApproveError(err, matched.stepIndex);
    }
  }

  async function cancelConversation(payload) {
    const cid = typeof payload?.cascadeId === 'string' ? payload.cascadeId.trim() : '';
    if (!uuidRe.test(cid)) return { ok: false, error: 'invalid_cascade_id' };
    let { lsClient } = locateHandles();
    if (!lsClient) {
      ({ lsClient } = locateHandles(true));
    }
    if (!lsClient || typeof lsClient.cancelCascadeInvocation !== 'function') {
      return { ok: false, error: 'cancel_not_supported' };
    }
    try {
      queueManager?.markPausedByCancel?.(cid);
      await lsClient.cancelCascadeInvocation({
        cascadeId: cid,
        killBackgroundTasks: Boolean(payload?.killBackgroundTasks),
      });
      return { ok: true, cascadeId: cid };
    } catch (err) {
      return { ok: false, error: String(err?.message || err || 'cancel_failed') };
    }
  }

  function hasActiveComposerDraftForCid(cid) {
    if (!isConversationActiveInDom(cid) || typeof document === 'undefined') return false;
    if (typeof window !== 'undefined' && typeof window.__agClaudeUxBridge?.hasLiveComposerDraft === 'function') {
      try {
        if (window.__agClaudeUxBridge.hasLiveComposerDraft()) return true;
      } catch {}
    }
    const boxes = [];
    const views = document.querySelectorAll?.('[data-testid="conversation-view"]') || [];
    for (const v of views) {
      if (v.getAttribute?.('data-cascade-id') === cid) {
        const b = v.querySelector?.('[id="antigravity.agentSidePanelInputBox"], [data-testid="agent-input-box"]');
        if (b) boxes.push(b);
      }
    }
    if (boxes.length === 0) {
      const mainBox =
        document.getElementById?.('antigravity.agentSidePanelInputBox') ||
        document.querySelector?.('[data-testid="conversation-view"] [data-testid="agent-input-box"]');
      if (mainBox) boxes.push(mainBox);
    }
    for (const box of boxes) {
      const ed = box?.querySelector?.('[data-lexical-editor="true"]');
      if (ed) {
        const txt = String(ed.textContent || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
        if (txt.length > 0) return true;
      }
      if (typeof rt?.hooks?.composerHasExistingDraft === 'function') {
        const fk = Object.keys(box).find((k) => k.startsWith('__reactFiber$'));
        let f = fk ? box[fk] : null;
        for (let i = 0; i < 45 && f; i++, f = f.return) {
          const pr = f.memoizedProps;
          if (pr?.value?.inputBoxRef && rt.hooks.composerHasExistingDraft(pr.value)) return true;
          let dep = f.dependencies?.firstContext;
          while (dep) {
            const v = dep.memoizedValue;
            if (v && typeof v === 'object' && v.inputBoxRef && rt.hooks.composerHasExistingDraft(v)) return true;
            dep = dep.next;
          }
        }
      }
    }
    return false;
  }

  async function compactConversation(payload) {
    const cid = typeof payload?.cascadeId === 'string' ? payload.cascadeId.trim() : '';
    if (!uuidRe.test(cid)) return { ok: false, error: 'invalid_cascade_id' };

    let { store, lsClient } = locateHandles();
    if (!lsClient || !store) {
      ({ store, lsClient } = locateHandles(true));
    }

    const st = store ? safeCall(() => store.getState()) : null;
    const sum = st?.trajectorySummaries?.summaries?.[cid] || null;
    if (sum) {
      const sumStatus = normalizeSummaryStatus(sum);
      const hasWaiting = Array.isArray(sum.waitingSteps) && sum.waitingSteps.length > 0;
      if (sumStatus === 'RUNNING' || sumStatus === 'WAITING' || hasWaiting) {
        return { ok: false, error: 'compact_rejected_or_busy' };
      }
    }
    const streamEntry = streams.get(cid);
    if (streamEntry && streamEntry.lastStatus === 'RUNNING') {
      return { ok: false, error: 'compact_rejected_or_busy' };
    }
    if (payload?.requireEmptyDraft === true && hasActiveComposerDraftForCid(cid)) {
      return { ok: false, error: 'composer_has_draft' };
    }

    if (lsClient && typeof lsClient.sendUserCascadeMessage === 'function') {
      const slashList = discoverSlashCommandItems();
      const compactDef = slashList.find((x) => {
        const name = String(x?.info?.name || x?.title || '').trim().toLowerCase();
        return name === 'compact';
      });
      const compactInfo = compactDef?.info || CANONICAL_COMPACT_SLASH_INFO;
      try {
        await lsClient.sendUserCascadeMessage({
          cascadeId: cid,
          items: buildSlashCommandItems(compactInfo),
        });
        if (isConversationActiveInDom(cid)) {
          safeCall(() => window.__agClaudeUxBridge?.syncCompactVisualState?.(true));
        }
        return { ok: true, cascadeId: cid, mode: 'rpc' };
      } catch (err) {
        return { ok: false, error: String(err?.message || err || 'compact_failed') };
      }
    }

    const triggerFn =
      typeof window !== 'undefined' ? window.__agClaudeUxBridge?.triggerConversationCompact : null;
    if (typeof triggerFn !== 'function') {
      return { ok: false, error: 'compact_unavailable' };
    }
    if (!isConversationActiveInDom(cid)) {
      return { ok: false, error: 'compact_requires_active_pane' };
    }
    try {
      const ok = await triggerFn({ expectedCid: cid, requireEmptyDraft: true });
      if (!ok) {
        return { ok: false, error: 'compact_rejected_or_busy' };
      }
      return { ok: true, cascadeId: cid, mode: 'dom' };
    } catch (err) {
      return { ok: false, error: String(err?.message || err || 'compact_failed') };
    }
  }

  async function createConversation(payload) {
    const text = typeof payload?.text === 'string' ? payload.text : '';
    if (!text.trim() || text.length > MAX_FIELD_CHARS) {
      return { ok: false, error: 'invalid_text_length' };
    }
    const projectId = typeof payload?.projectId === 'string' ? payload.projectId.trim() : '';
    if (projectId && !/^[A-Za-z0-9._:-]{1,128}$/.test(projectId)) {
      return { ok: false, error: 'invalid_project_id' };
    }

    let { store, prefStore } = locateHandles();
    if (!store) {
      ({ store, prefStore } = locateHandles(true));
    }
    const st = store ? safeCall(() => store.getState()) : null;
    const { globalPreset } = readPresetInfo(st, prefStore);
    if (isTurboPreset(globalPreset) && payload?.turboWriteConfirmed !== true) {
      return { ok: false, error: 'turbo_write_confirmation_required', globalPreset: globalPreset ?? null };
    }

    const starter =
      typeof rt?.hooks?.startNewChatInProjectById === 'function'
        ? rt.hooks.startNewChatInProjectById
        : typeof window !== 'undefined' && typeof window.__agClaudeUxBridge?.startNewChatInProjectById === 'function'
          ? window.__agClaudeUxBridge.startNewChatInProjectById
          : null;
    if (!starter) {
      return { ok: false, error: 'create_not_supported' };
    }

    const beforeIds = new Set(Object.keys(st?.trajectorySummaries?.summaries || {}));
    try {
      const started = starter(projectId || '', text);
      if (started === false) {
        return { ok: false, error: 'project_not_found' };
      }
    } catch (err) {
      return { ok: false, error: String(err?.message || err || 'create_failed') };
    }

    let createdCid = '';
    if (store && typeof store.getState === 'function') {
      const deadline = Date.now() + 3200;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 140));
        const cur = safeCall(() => store.getState()?.trajectorySummaries?.summaries) || {};
        for (const id of Object.keys(cur)) {
          if (uuidRe.test(id) && !beforeIds.has(id)) {
            createdCid = id;
            break;
          }
        }
        if (createdCid) break;
      }
    }

    return {
      ok: true,
      cascadeId: createdCid,
      pending: !createdCid,
      projectId,
      globalPreset: globalPreset ?? null,
    };
  }

  async function annotateConversation(payload) {
    const cid = typeof payload?.cascadeId === 'string' ? payload.cascadeId.trim() : '';
    if (!uuidRe.test(cid)) return { ok: false, error: 'invalid_cascade_id' };
    const rawPatch = payload?.patch && typeof payload.patch === 'object' && !Array.isArray(payload.patch) ? payload.patch : null;
    if (!rawPatch) return { ok: false, error: 'invalid_annotation_patch' };
    const cleanPatch = {};
    if (typeof rawPatch.pinned === 'boolean') cleanPatch.pinned = rawPatch.pinned;
    if (typeof rawPatch.archived === 'boolean') cleanPatch.archived = rawPatch.archived;
    if (typeof rawPatch.title === 'string') {
      const t = rawPatch.title.replace(/[\r\n]+/g, ' ').trim().slice(0, 160);
      if (!t) return { ok: false, error: 'invalid_title' };
      cleanPatch.title = t;
    }
    const { store } = locateHandles();
    if (rawPatch.unread === false) {
      if (store && typeof store.dispatch === 'function') {
        safeCall(() => store.dispatch({ type: 'conversation/markViewedLocally', payload: { cascadeId: cid } }));
      }
      const rawSum = store ? safeCall(() => store.getState()?.trajectorySummaries?.summaries?.[cid]) : null;
      const readPatch = buildMarkReadAnnotationPatch(rawSum);
      if (readPatch) Object.assign(cleanPatch, readPatch);
    } else if (rawPatch.unread === true) {
      cleanPatch.markedAsUnread = true;
    }
    if (Object.keys(cleanPatch).length === 0) {
      if (rawPatch.unread === false) {
        flushSummaries(false);
        return { ok: true, cascadeId: cid, patch: { unread: false }, skipped: true };
      }
      return { ok: false, error: 'invalid_annotation_patch' };
    }

    const safeResPatch = {
      ...toJsonSafe(cleanPatch),
      ...(typeof rawPatch.unread === 'boolean' ? { unread: rawPatch.unread } : {}),
    };

    try {
      if (typeof rt?.hooks?.mutateRecentConversationAnnotation === 'function') {
        const bindings = safeCall(() => rt.hooks.findSidebarBindings?.()) || null;
        const ok = await rt.hooks.mutateRecentConversationAnnotation(cid, cleanPatch, bindings);
        if (ok) {
          flushSummaries(true);
          return { ok: true, cascadeId: cid, patch: safeResPatch };
        }
      }
      let { actionsCtx } = locateHandles();
      if (!isValidActionsCtx(actionsCtx)) {
        ({ actionsCtx } = locateHandles(true));
      }
      if (!isValidActionsCtx(actionsCtx)) {
        return { ok: false, error: 'annotate_not_supported' };
      }
      await actionsCtx.updateConversationAnnotations(cid, cleanPatch, true);
      flushSummaries(true);
      return { ok: true, cascadeId: cid, patch: safeResPatch };
    } catch (err) {
      return { ok: false, error: String(err?.message || err || 'annotate_failed') };
    }
  }

  const withQueueLock = (operation) => (payload) => queueManager?.withQueueLock
    ? queueManager.withQueueLock(payload?.cascadeId, () => operation(payload))
    : operation(payload);

  return {
    checkOwnsConversation,
    sendMessage,
    updateQueuedMessage: withQueueLock(updateQueuedMessage),
    deleteQueuedMessage: withQueueLock(deleteQueuedMessage),
    reorderQueuedMessages: withQueueLock(reorderQueuedMessages),
    sendQueuedMessageNow: withQueueLock(sendQueuedMessageNow),
    mergeSendQueuedMessages: withQueueLock(mergeSendQueuedMessages),
    approveInteraction,
    cancelConversation,
    compactConversation,
    createConversation,
    annotateConversation,
  };
}
