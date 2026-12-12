import { UUID_RE } from '../env.mjs';
import { evalOnHost, resolvePrimaryHostEntry } from '../host-tap.mjs';
import { isTurboPreset, SILENT_RESUME_PROMPT, validQueueImageEdit, validateMediaItems } from '../../../remote/shared/protocol.mjs';
import { collectResumeState } from '../../../studio/daemon/resume-detector.mjs';
import { MAX_FIELD_CHARS } from './disk-fallback.mjs';
import { isCascadeWriteRecent, withCascadeWriteLock } from './cascade-lock.mjs';
import { collectStudioOverview, getRemoteResumeState, readRemoteStudioPrefs } from './studio-bridge.mjs';

function validateRemoteMediaList(rawMedia) {
  const checked = validateMediaItems(rawMedia);
  if (!checked.ok) throw Object.assign(new Error(checked.error), { code: checked.error });
  return checked.items;
}

export function createConversationHandlers({ getBridgeState, invokeTapOnHost, resolveHostForCascade }) {
  async function handleConvoCreate(params = {}) {
    if (typeof params?.text !== 'string') {
      throw Object.assign(new Error('invalid_text'), { code: 'invalid_text' });
    }
    const text = params.text;
    if (!text.trim() || text.length > MAX_FIELD_CHARS) {
      throw Object.assign(new Error('invalid_text_length'), { code: 'invalid_text_length' });
    }
    const projectId = typeof params?.projectId === 'string' ? params.projectId.trim() : '';
    if (projectId && !/^[A-Za-z0-9._:-]{1,128}$/.test(projectId)) {
      throw Object.assign(new Error('invalid_project_id'), { code: 'invalid_project_id' });
    }

    const host = await resolvePrimaryHostEntry({ maxCacheAgeMs: 0 });
    if (!host) {
      throw Object.assign(new Error('host_offline'), { code: 'host_offline' });
    }
    const capRes = await evalOnHost(host, 'window.__agRemoteTap ? window.__agRemoteTap.getCapabilities() : null', 2000);
    const preset = capRes.ok && capRes.value && typeof capRes.value === 'object' ? capRes.value.globalPreset : null;
    if (isTurboPreset(preset) && params.turboWriteConfirmed !== true) {
      throw Object.assign(new Error('turbo_write_confirmation_required'), { code: 'turbo_write_confirmation_required' });
    }

    const r = await invokeTapOnHost(
      host,
      'convo.create',
      {
        text,
        ...(projectId ? { projectId } : {}),
        turboWriteConfirmed: Boolean(params.turboWriteConfirmed),
      },
      12_000
    );
    if (!r.ok || !r.value?.ok) {
      const errCode = r.value?.error || r.error || 'create_failed';
      throw Object.assign(new Error(errCode), { code: errCode });
    }
    return r.value;
  }

  async function handleConvoSend(params = {}) {
    const cascadeId = typeof params?.cascadeId === 'string' ? params.cascadeId.trim() : '';
    if (!UUID_RE.test(cascadeId)) {
      throw Object.assign(new Error('invalid_cascade_id'), { code: 'invalid_cascade_id' });
    }
    if (typeof params?.text !== 'string') {
      throw Object.assign(new Error('invalid_text'), { code: 'invalid_text' });
    }
    const text = params.text;
    const approvedArtifactUri =
      typeof params?.approvedArtifactUri === 'string' ? params.approvedArtifactUri.trim() : '';
    if (
      approvedArtifactUri &&
      (!/^file:\/\//i.test(approvedArtifactUri) ||
        approvedArtifactUri.length > 1024 ||
        /[\r\n\0]/.test(approvedArtifactUri) ||
        !approvedArtifactUri.toLowerCase().includes(cascadeId.toLowerCase()))
    ) {
      throw Object.assign(new Error('invalid_artifact_uri'), { code: 'invalid_artifact_uri' });
    }
    const media = validateRemoteMediaList(params?.media);
    if ((!text.trim() && media.length === 0 && !approvedArtifactUri) || text.length > MAX_FIELD_CHARS) {
      throw Object.assign(new Error('invalid_text_length'), { code: 'invalid_text_length' });
    }

    const rawSendMode = typeof params?.sendMode === 'string' ? params.sendMode.trim().toLowerCase() : '';
    const sendMode = rawSendMode === 'queue' || rawSendMode === 'steer' || rawSendMode === 'auto' ? rawSendMode : '';
    if (rawSendMode && !sendMode) {
      throw Object.assign(new Error('invalid_send_mode'), { code: 'invalid_send_mode' });
    }

    return withCascadeWriteLock(
      cascadeId,
      'remote:send',
      async () => {
        const host = await resolveHostForCascade(cascadeId);
        const capRes = await evalOnHost(host, 'window.__agRemoteTap ? window.__agRemoteTap.getCapabilities() : null', 2000);
        const preset = capRes.ok && capRes.value && typeof capRes.value === 'object' ? capRes.value.globalPreset : null;
        if (isTurboPreset(preset) && params.turboWriteConfirmed !== true) {
          throw Object.assign(new Error('turbo_write_confirmation_required'), { code: 'turbo_write_confirmation_required' });
        }

        const r = await invokeTapOnHost(
          host,
          'convo.send',
          {
            cascadeId,
            text,
            ...(media.length ? { media } : {}),
            ...(approvedArtifactUri ? { approvedArtifactUri } : {}),
            ...(sendMode ? { sendMode } : {}),
            turboWriteConfirmed: Boolean(params.turboWriteConfirmed),
          },
          media.length ? 18_000 : 10_000
        );
        if (!r.ok || !r.value?.ok) {
          const errCode = r.value?.error || r.error || 'send_failed';
          throw Object.assign(new Error(errCode), { code: errCode });
        }
        return r.value;
      },
      { markCooldownOnSuccess: true }
    );
  }

  async function handleConvoQueueDelete(params = {}) {
    const cascadeId = typeof params?.cascadeId === 'string' ? params.cascadeId.trim() : '';
    if (!UUID_RE.test(cascadeId)) {
      throw Object.assign(new Error('invalid_cascade_id'), { code: 'invalid_cascade_id' });
    }
    const messageId = typeof params?.messageId === 'string' ? params.messageId.trim() : '';
    if (!messageId || messageId.length > 160) {
      throw Object.assign(new Error('invalid_message_id'), { code: 'invalid_message_id' });
    }
    return withCascadeWriteLock(cascadeId, 'remote:queue_delete', async () => {
      const host = await resolveHostForCascade(cascadeId);
      const r = await invokeTapOnHost(host, 'convo.queue.delete', { cascadeId, messageId }, 8000);
      if (!r.ok || !r.value?.ok) {
        const errCode = r.value?.error || r.error || 'queue_delete_failed';
        throw Object.assign(new Error(errCode), { code: errCode });
      }
      return r.value;
    });
  }

  async function handleConvoQueueUpdate(params = {}) {
    const cascadeId = typeof params?.cascadeId === 'string' ? params.cascadeId.trim() : '';
    if (!UUID_RE.test(cascadeId)) {
      throw Object.assign(new Error('invalid_cascade_id'), { code: 'invalid_cascade_id' });
    }
    const messageId = typeof params?.messageId === 'string' ? params.messageId.trim() : '';
    if (!messageId || messageId.length > 160) {
      throw Object.assign(new Error('invalid_message_id'), { code: 'invalid_message_id' });
    }
    if (typeof params?.text !== 'string') {
      throw Object.assign(new Error('invalid_text'), { code: 'invalid_text' });
    }
    const text = params.text;
    const edit = params.imageEdit;
    if (edit !== undefined && !validQueueImageEdit(edit)) {
      throw Object.assign(new Error('invalid_queue_image_edit'), { code: 'invalid_queue_image_edit' });
    }
    const imageEdit = edit && { count: edit.count, remove: edit.remove, add: validateRemoteMediaList(edit.add) };
    if ((!text.trim() && !imageEdit) || text.length > MAX_FIELD_CHARS) {
      throw Object.assign(new Error('invalid_text_length'), { code: 'invalid_text_length' });
    }
    return withCascadeWriteLock(cascadeId, 'remote:queue_update', async () => {
      const host = await resolveHostForCascade(cascadeId);
      const capRes = await evalOnHost(host, 'window.__agRemoteTap ? window.__agRemoteTap.getCapabilities() : null', 2000);
      const preset = capRes.ok && capRes.value && typeof capRes.value === 'object' ? capRes.value.globalPreset : null;
      if (isTurboPreset(preset) && params.turboWriteConfirmed !== true) {
        throw Object.assign(new Error('turbo_write_confirmation_required'), { code: 'turbo_write_confirmation_required' });
      }
      const r = await invokeTapOnHost(
        host,
        'convo.queue.update',
        {
          cascadeId, messageId, text, turboWriteConfirmed: Boolean(params.turboWriteConfirmed),
          ...(imageEdit ? { imageEdit } : {}),
          ...(params.replaceFiles === true ? { replaceFiles: true } : {}),
        },
        12_000
      );
      if (!r.ok || !r.value?.ok) {
        const errCode = r.value?.error || r.error || 'queue_update_failed';
        throw Object.assign(new Error(errCode), { code: errCode });
      }
      return r.value;
    });
  }

  async function handleConvoQueueReorder(params = {}) {
    const cascadeId = typeof params?.cascadeId === 'string' ? params.cascadeId.trim() : '';
    if (!UUID_RE.test(cascadeId)) {
      throw Object.assign(new Error('invalid_cascade_id'), { code: 'invalid_cascade_id' });
    }
    const messageIds = Array.isArray(params?.messageIds)
      ? params.messageIds.map((x) => (typeof x === 'string' ? x.trim() : '')).filter((id) => id && id.length <= 160)
      : [];
    if (messageIds.length === 0 || messageIds.length > 50) {
      throw Object.assign(new Error('invalid_message_ids'), { code: 'invalid_message_ids' });
    }
    return withCascadeWriteLock(cascadeId, 'remote:queue_reorder', async () => {
      const host = await resolveHostForCascade(cascadeId);
      const r = await invokeTapOnHost(host, 'convo.queue.reorder', { cascadeId, messageIds }, 8000);
      if (!r.ok || !r.value?.ok) {
        const errCode = r.value?.error || r.error || 'queue_reorder_failed';
        throw Object.assign(new Error(errCode), { code: errCode });
      }
      return r.value;
    });
  }

  async function handleConvoQueueSendNow(params = {}) {
    const cascadeId = typeof params?.cascadeId === 'string' ? params.cascadeId.trim() : '';
    if (!UUID_RE.test(cascadeId)) {
      throw Object.assign(new Error('invalid_cascade_id'), { code: 'invalid_cascade_id' });
    }
    const messageId = typeof params?.messageId === 'string' ? params.messageId.trim() : '';
    if (!messageId || messageId.length > 160) {
      throw Object.assign(new Error('invalid_message_id'), { code: 'invalid_message_id' });
    }
    const text = typeof params?.text === 'string' ? params.text.slice(0, MAX_FIELD_CHARS) : '';
    return withCascadeWriteLock(
      cascadeId,
      'remote:queue_send_now',
      async () => {
        const host = await resolveHostForCascade(cascadeId);
        const capRes = await evalOnHost(host, 'window.__agRemoteTap ? window.__agRemoteTap.getCapabilities() : null', 2000);
        const preset = capRes.ok && capRes.value && typeof capRes.value === 'object' ? capRes.value.globalPreset : null;
        if (isTurboPreset(preset) && params.turboWriteConfirmed !== true) {
          throw Object.assign(new Error('turbo_write_confirmation_required'), { code: 'turbo_write_confirmation_required' });
        }
        const r = await invokeTapOnHost(
          host,
          'convo.queue.sendNow',
          {
            cascadeId,
            messageId,
            ...(text ? { text } : {}),
            turboWriteConfirmed: Boolean(params.turboWriteConfirmed),
          },
          12_000
        );
        if (!r.ok || !r.value?.ok) {
          const errCode = r.value?.error || r.error || 'queue_send_now_failed';
          throw Object.assign(new Error(errCode), { code: errCode });
        }
        return r.value;
      },
      { markCooldownOnSuccess: true }
    );
  }

  async function handleConvoQueueMergeSend(params = {}) {
    const cascadeId = typeof params?.cascadeId === 'string' ? params.cascadeId.trim() : '';
    if (!UUID_RE.test(cascadeId)) {
      throw Object.assign(new Error('invalid_cascade_id'), { code: 'invalid_cascade_id' });
    }
    const messageIds = Array.isArray(params?.messageIds)
      ? params.messageIds.map((x) => (typeof x === 'string' ? x.trim() : '')).filter((id) => id && id.length <= 160)
      : [];
    if (messageIds.length === 0 || messageIds.length > 50) {
      throw Object.assign(new Error('invalid_message_ids'), { code: 'invalid_message_ids' });
    }
    const textOverrides =
      params?.textOverrides && typeof params.textOverrides === 'object' && !Array.isArray(params.textOverrides)
        ? params.textOverrides
        : null;
    return withCascadeWriteLock(
      cascadeId,
      'remote:queue_merge_send',
      async () => {
        const host = await resolveHostForCascade(cascadeId);
        const capRes = await evalOnHost(host, 'window.__agRemoteTap ? window.__agRemoteTap.getCapabilities() : null', 2000);
        const preset = capRes.ok && capRes.value && typeof capRes.value === 'object' ? capRes.value.globalPreset : null;
        if (isTurboPreset(preset) && params.turboWriteConfirmed !== true) {
          throw Object.assign(new Error('turbo_write_confirmation_required'), { code: 'turbo_write_confirmation_required' });
        }
        const r = await invokeTapOnHost(
          host,
          'convo.queue.mergeSend',
          {
            cascadeId,
            messageIds,
            ...(textOverrides ? { textOverrides } : {}),
            turboWriteConfirmed: Boolean(params.turboWriteConfirmed),
          },
          15_000
        );
        if (!r.ok || !r.value?.ok) {
          const errCode = r.value?.error || r.error || 'queue_merge_send_failed';
          throw Object.assign(new Error(errCode), { code: errCode });
        }
        return r.value;
      },
      { markCooldownOnSuccess: true }
    );
  }

  function sanitizeAskQuestionAnswers(raw) {
    if (!Array.isArray(raw)) return null;
    if (raw.length > 12) return null;
    const out = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') return null;
      const sel = Array.isArray(item.selectedOptionIds)
        ? item.selectedOptionIds.slice(0, 20).map((x) => String(x || '').trim()).filter(Boolean)
        : [];
      const writeIn = typeof item.writeInResponse === 'string' ? item.writeInResponse.trim().slice(0, 2000) : '';
      out.push({
        selectedOptionIds: sel,
        writeInResponse: writeIn,
        skipped: Boolean(item.skipped),
      });
    }
    return out;
  }

  async function handleConvoApprove(params = {}) {
    const cascadeId = typeof params?.cascadeId === 'string' ? params.cascadeId.trim() : '';
    if (!UUID_RE.test(cascadeId)) {
      throw Object.assign(new Error('invalid_cascade_id'), { code: 'invalid_cascade_id' });
    }
    const decision = params?.decision;
    const validDecision =
      decision === 'allow_once' ||
      decision === 'deny' ||
      decision === 'answer_question' ||
      decision === 'cancel_question';
    if (!validDecision) {
      throw Object.assign(new Error('invalid_decision'), { code: 'invalid_decision' });
    }
    const stepIndex = params?.stepIndex;
    if (!Number.isInteger(stepIndex) || stepIndex < 0) {
      throw Object.assign(new Error('invalid_step_index'), { code: 'invalid_step_index' });
    }
    const waitingStepHash = typeof params?.waitingStepHash === 'string' ? params.waitingStepHash.trim().toLowerCase() : '';
    if (!/^[0-9a-f]{16}$/.test(waitingStepHash)) {
      throw Object.assign(new Error('invalid_waiting_step_hash'), { code: 'invalid_waiting_step_hash' });
    }
    let answers;
    if (decision === 'answer_question') {
      answers = sanitizeAskQuestionAnswers(params?.answers);
      if (!answers || answers.length === 0) {
        throw Object.assign(new Error('invalid_answers'), { code: 'invalid_answers' });
      }
    }

    return withCascadeWriteLock(cascadeId, 'remote:approve', async () => {
      const host = await resolveHostForCascade(cascadeId);
      const rpcPayload = { cascadeId, stepIndex, waitingStepHash, decision };
      if (answers) rpcPayload.answers = answers;
      const r = await invokeTapOnHost(
        host,
        'convo.approve',
        rpcPayload,
        10000
      );
      if (!r.ok || !r.value?.ok) {
        const errCode = r.value?.error || r.error || 'approve_failed';
        throw Object.assign(new Error(errCode), { code: errCode });
      }
      return r.value;
    });
  }

  async function handleConvoCancel(params = {}) {
    const cascadeId = typeof params?.cascadeId === 'string' ? params.cascadeId.trim() : '';
    if (!UUID_RE.test(cascadeId)) {
      throw Object.assign(new Error('invalid_cascade_id'), { code: 'invalid_cascade_id' });
    }
    return withCascadeWriteLock(cascadeId, 'remote:cancel', async () => {
      const host = await resolveHostForCascade(cascadeId);
      const r = await invokeTapOnHost(
        host,
        'convo.cancel',
        { cascadeId, killBackgroundTasks: Boolean(params?.killBackgroundTasks) },
        8000
      );
      if (!r.ok || !r.value?.ok) {
        const errCode = r.value?.error || r.error || 'cancel_failed';
        throw Object.assign(new Error(errCode), { code: errCode });
      }
      return r.value;
    });
  }

  async function handleConvoResumeState(params = {}) {
    const cascadeId = typeof params?.cascadeId === 'string' ? params.cascadeId.trim() : '';
    if (!UUID_RE.test(cascadeId)) {
      throw Object.assign(new Error('invalid_cascade_id'), { code: 'invalid_cascade_id' });
    }
    let liveBusy = false;
    let liveWaiting = false;
    const primary = await resolvePrimaryHostEntry();
    if (primary) {
      const r = await evalOnHost(
        primary,
        'window.__agRemoteTap ? window.__agRemoteTap.listSummaries({ includeSubagents: true }) : null',
        2500
      );
      const list = r.ok && r.value?.ok && Array.isArray(r.value.conversations) ? r.value.conversations : [];
      const sum = list.find((c) => c && c.id === cascadeId);
      if (sum) {
        liveBusy = /RUNNING|BUSY|CANCEL/i.test(String(sum.status || ''));
        liveWaiting = Array.isArray(sum.waitingSteps) && sum.waitingSteps.length > 0;
      }
    }
    return getRemoteResumeState(cascadeId, {
      liveBusy,
      liveWaiting,
      ...(getBridgeState()?.conversationsDir ? { conversationsDir: getBridgeState().conversationsDir } : {}),
    });
  }

  async function handleConvoResume(params = {}) {
    const cascadeId = typeof params?.cascadeId === 'string' ? params.cascadeId.trim() : '';
    if (!UUID_RE.test(cascadeId)) {
      throw Object.assign(new Error('invalid_cascade_id'), { code: 'invalid_cascade_id' });
    }
    const expectedLastIdx = params?.expectedLastIdx;
    if (!Number.isInteger(expectedLastIdx) || expectedLastIdx < 0) {
      throw Object.assign(new Error('invalid_expected_last_idx'), { code: 'invalid_expected_last_idx' });
    }

    return withCascadeWriteLock(
      cascadeId,
      'remote:resume',
      async () => {
        if (isCascadeWriteRecent(cascadeId)) {
          throw Object.assign(new Error('resume_state_changed'), { code: 'resume_state_changed' });
        }
        const host = await resolveHostForCascade(cascadeId);
        const capRes = await evalOnHost(host, 'window.__agRemoteTap ? window.__agRemoteTap.getCapabilities() : null', 2000);
        const preset = capRes.ok && capRes.value && typeof capRes.value === 'object' ? capRes.value.globalPreset : null;
        if (isTurboPreset(preset) && params.turboWriteConfirmed !== true) {
          throw Object.assign(new Error('turbo_write_confirmation_required'), { code: 'turbo_write_confirmation_required' });
        }

        const sumRes = await evalOnHost(
          host,
          'window.__agRemoteTap ? window.__agRemoteTap.listSummaries({ includeSubagents: true }) : null',
          2000
        );
        const sumList = sumRes.ok && sumRes.value?.ok && Array.isArray(sumRes.value.conversations) ? sumRes.value.conversations : [];
        const liveSum = sumList.find((c) => c && c.id === cascadeId);
        if (
          liveSum &&
          (/RUNNING|BUSY|CANCEL/i.test(String(liveSum.status || '')) ||
            (Array.isArray(liveSum.waitingSteps) && liveSum.waitingSteps.length > 0))
        ) {
          throw Object.assign(new Error('resume_state_changed'), { code: 'resume_state_changed' });
        }

        const st = collectResumeState(
          { cascadeId, force: true },
          getBridgeState()?.conversationsDir ? { conversationsDir: getBridgeState().conversationsDir } : undefined
        );
        if (!st?.ok || !st.interrupted || st.lastIdx !== expectedLastIdx) {
          throw Object.assign(new Error('resume_state_changed'), { code: 'resume_state_changed' });
        }

        const r = await invokeTapOnHost(
          host,
          'convo.send',
          {
            cascadeId,
            text: SILENT_RESUME_PROMPT,
            turboWriteConfirmed: Boolean(params.turboWriteConfirmed),
          },
          9000
        );
        if (!r.ok || !r.value?.ok) {
          const errCode = r.value?.error || r.error || 'resume_failed';
          throw Object.assign(new Error(errCode), { code: errCode });
        }
        return {
          ok: true,
          cascadeId,
          resumedFromIdx: expectedLastIdx,
          reason: String(st.reason || 'aborted'),
        };
      },
      { markCooldownOnSuccess: true }
    );
  }

  async function handleConvoCompact(params = {}) {
    const cascadeId = typeof params?.cascadeId === 'string' ? params.cascadeId.trim() : '';
    if (!UUID_RE.test(cascadeId)) {
      throw Object.assign(new Error('invalid_cascade_id'), { code: 'invalid_cascade_id' });
    }
    return withCascadeWriteLock(
      cascadeId,
      'remote:compact',
      async () => {
        const host = await resolveHostForCascade(cascadeId);
        const r = await invokeTapOnHost(host, 'convo.compact', { cascadeId }, 8000);
        if (!r.ok || !r.value?.ok) {
          const errCode = r.value?.error || r.error || 'compact_failed';
          throw Object.assign(new Error(errCode), { code: errCode });
        }
        return r.value;
      },
      { markCooldownOnSuccess: true }
    );
  }

  async function handleConvoAnnotate(params = {}) {
    const cascadeId = typeof params?.cascadeId === 'string' ? params.cascadeId.trim() : '';
    if (!UUID_RE.test(cascadeId)) {
      throw Object.assign(new Error('invalid_cascade_id'), { code: 'invalid_cascade_id' });
    }
    const rawPatch = params?.patch && typeof params.patch === 'object' && !Array.isArray(params.patch) ? params.patch : null;
    if (!rawPatch) {
      throw Object.assign(new Error('invalid_annotation_patch'), { code: 'invalid_annotation_patch' });
    }
    const patch = {};
    if (typeof rawPatch.pinned === 'boolean') patch.pinned = rawPatch.pinned;
    if (typeof rawPatch.archived === 'boolean') patch.archived = rawPatch.archived;
    if (typeof rawPatch.unread === 'boolean') patch.unread = rawPatch.unread;
    if (typeof rawPatch.title === 'string') {
      const clean = rawPatch.title.replace(/[\r\n]+/g, ' ').trim().slice(0, 160);
      if (!clean) throw Object.assign(new Error('invalid_title'), { code: 'invalid_title' });
      patch.title = clean;
    }
    if (Object.keys(patch).length === 0) {
      throw Object.assign(new Error('invalid_annotation_patch'), { code: 'invalid_annotation_patch' });
    }
    return withCascadeWriteLock(cascadeId, 'remote:annotate', async () => {
      const host = await resolveHostForCascade(cascadeId);
      const r = await invokeTapOnHost(host, 'convo.annotate', { cascadeId, patch }, 8000);
      if (!r.ok || !r.value?.ok) {
        const errCode = r.value?.error || r.error || 'annotate_failed';
        throw Object.assign(new Error(errCode), { code: errCode });
      }
      return r.value;
    });
  }

  async function handleStudioOverview(params = {}) {
    return collectStudioOverview(params, {
      ...(getBridgeState()?.studioOpts || {}),
      ...(getBridgeState()?.conversationsDir ? { conversationsDir: getBridgeState().conversationsDir } : {}),
    });
  }

  async function handleModelsList(params = {}) {
    const rawCid = typeof params?.cascadeId === 'string' ? params.cascadeId.trim() : '';
    if (rawCid && !UUID_RE.test(rawCid)) {
      throw Object.assign(new Error('invalid_cascade_id'), { code: 'invalid_cascade_id' });
    }
    const host = rawCid ? await resolveHostForCascade(rawCid) : await resolvePrimaryHostEntry();
    if (!host) {
      throw Object.assign(new Error('host_not_attached'), { code: 'host_not_attached' });
    }
    const r = await invokeTapOnHost(host, 'models.list', rawCid ? { cascadeId: rawCid } : {}, 5000);
    if (!r.ok || !r.value?.ok) {
      const errCode = r.value?.error || r.error || 'models_list_failed';
      throw Object.assign(new Error(errCode), { code: errCode });
    }
    return {
      ...r.value,
      studioPrefs: readRemoteStudioPrefs(getBridgeState()?.studioOpts),
    };
  }

  async function handleModelsSelect(params = {}) {
    const rawCid = typeof params?.cascadeId === 'string' ? params.cascadeId.trim() : '';
    if (rawCid && !UUID_RE.test(rawCid)) {
      throw Object.assign(new Error('invalid_cascade_id'), { code: 'invalid_cascade_id' });
    }
    const model = params?.model;
    const validModel =
      (typeof model === 'number' && Number.isFinite(model)) ||
      (typeof model === 'string' && model.trim().length > 0 && model.trim().length <= 128);
    if (!validModel) {
      throw Object.assign(new Error('invalid_model'), { code: 'invalid_model' });
    }
    const customLabel = typeof params?.customLabel === 'string' ? params.customLabel.trim().slice(0, 128) : '';
    const plannerModel = params?.plannerModel;
    const invokeSelect = async () => {
      const host = rawCid ? await resolveHostForCascade(rawCid) : await resolvePrimaryHostEntry();
      if (!host) {
        throw Object.assign(new Error('host_not_attached'), { code: 'host_not_attached' });
      }
      const r = await invokeTapOnHost(
        host,
        'models.select',
        {
          ...(rawCid ? { cascadeId: rawCid } : {}),
          model,
          ...(plannerModel !== undefined && plannerModel !== null && plannerModel !== '' ? { plannerModel } : {}),
          ...(customLabel ? { customLabel } : {}),
        },
        8000
      );
      if (!r.ok || !r.value?.ok) {
        const errCode = r.value?.error || r.error || 'model_select_failed';
        throw Object.assign(new Error(errCode), { code: errCode });
      }
      return r.value;
    };
    if (rawCid) {
      return withCascadeWriteLock(rawCid, 'remote:model_select', invokeSelect);
    }
    return invokeSelect();
  }

  return {
    handleConvoCreate,
    handleConvoSend,
    handleConvoQueueUpdate,
    handleConvoQueueDelete,
    handleConvoQueueReorder,
    handleConvoQueueSendNow,
    handleConvoQueueMergeSend,
    handleConvoApprove,
    handleConvoCancel,
    handleConvoResumeState,
    handleConvoResume,
    handleConvoCompact,
    handleConvoAnnotate,
    handleStudioOverview,
    handleModelsList,
    handleModelsSelect,
  };
}
