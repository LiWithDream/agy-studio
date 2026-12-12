/**
 * AGY Studio Remote PWA — Conversation Write & Model Action Handlers
 * Pure logic controller; avoids any HTML injection or DOM globals beyond callbacks.
 */
import { compressImageFile } from './composer-bar.mjs';
import {
  composeTextWithUploadedFiles,
  rememberQueueImages,
  isInlineImageFile,
  uploadNonImageAttachment,
} from './file-transfer.mjs';
import { formatWriteError, resolveAgyBusySendMode, saveConversationDraft } from './mobile-enhancements.mjs';
import { renderConvoActionSheet } from './studio-panel.mjs';
import { copyPlainText, isConversationTurnActive, normalizeMaxAttachments, requiresTurboAck } from './ui-helpers.mjs';

export function createConvoActionHandlers({
  state,
  getWsClient,
  canSteer,
  createIdempotencyKey,
  setActionNotice,
  syncComposerControls,
  renderDetailTimeline,
  fetchAndRenderSnapshot,
  refreshAllData,
  renderSidebar = null,
  onArchivedSelected = null,
  getActiveEngine = null,
  getCodexCtrl = null,
}) {
  let cancelConfirmTimer = null;
  const codexTarget = () => (getActiveEngine?.() === 'codex' ? getCodexCtrl?.() || null : null);

  function resetCancelConfirm() {
    state.cancelConfirmArmedCid = '';
    if (cancelConfirmTimer) {
      clearTimeout(cancelConfirmTimer);
      cancelConfirmTimer = null;
    }
  }

  async function attachImageFiles(files) {
    const codex = codexTarget();
    if (codex) return codex.attachFiles(files);
    if (!canSteer()) return;
    const list = Array.isArray(files) ? files : [];
    const wsClient = getWsClient();
    const targetCid = state.selectedId || '';
    const prevHadDraft = Boolean(String(state.draftText || '').trim()) || state.draftMedia.length > 0;
    const maxAtt = normalizeMaxAttachments(state.maxAttachments);
    for (const file of list) {
      if (state.draftMedia.length >= maxAtt) {
        state.actionError = `单次最多附带 ${maxAtt} 个附件`;
        break;
      }
      if (isInlineImageFile(file)) {
        try {
          const processed = await compressImageFile(file);
          state.draftMedia = state.draftMedia.concat(processed);
          state.draftIdempotencyKey = createIdempotencyKey();
          state.actionError = '';
        } catch (err) {
          state.actionError = formatWriteError(err);
        }
        syncComposerControls();
        continue;
      }
      // Non-image file: upload via authenticated Gateway HTTP stream to host brain/<cid>/uploads/
      const tempId = `up-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      state.draftMedia = state.draftMedia.concat({
        id: tempId,
        kind: 'file',
        name: String(file?.name || '文件'),
        mimeType: String(file?.type || 'application/octet-stream'),
        sizeBytes: Number(file?.size || 0),
        uploading: true,
      });
      state.actionError = '';
      syncComposerControls();
      try {
        const uploaded = await uploadNonImageAttachment({ wsClient, cascadeId: targetCid, file });
        if (state.selectedId === targetCid) {
          state.draftMedia = state.draftMedia.map((m) => (m.id === tempId ? uploaded : m));
          state.draftIdempotencyKey = createIdempotencyKey();
          setActionNotice(`已上传附件 ${uploaded.name}`);
        }
      } catch (err) {
        if (state.selectedId === targetCid) {
          state.draftMedia = state.draftMedia.filter((m) => m.id !== tempId);
          const code = String(err?.message || err?.code || 'upload_failed');
          state.actionError =
            code === 'file_too_large_25mb' || code === 'invalid_upload_size' || code === 'file_too_large'
              ? '单个文件不能超过 25 MB'
              : formatWriteError(err);
        }
      }
      syncComposerControls();
    }
    syncComposerControls();
    const nextHasDraft = Boolean(String(state.draftText || '').trim()) || state.draftMedia.length > 0;
    if (prevHadDraft !== nextHasDraft) renderSidebar?.();
  }

  async function handleSelectModelOption(opt) {
    const codex = codexTarget();
    if (codex) return codex.selectModelOption(opt);
    const wsClient = getWsClient();
    if (!wsClient || !canSteer() || state.modelSelectBusy || !opt) return;
    state.modelSelectBusy = true;
    state.modelPopoverOpen = false;
    state.actionError = '';
    state.actionNotice = '';
    syncComposerControls();
    try {
      const res = await wsClient.selectModel({
        cascadeId: state.selectedId || '',
        model: opt.model,
        plannerModel: opt.plannerModel ?? null,
        customLabel: opt.customLabel || '',
      });
      if (res?.catalog) {
        state.modelCatalog = res.catalog;
      } else if (res?.selected && state.modelCatalog) {
        state.modelCatalog = { ...state.modelCatalog, selected: res.selected };
      }
      state.actionNotice = '';
      setActionNotice(res?.selected?.label ? `已切换为 ${res.selected.label}` : '模型已切换');
    } catch (err) {
      state.actionError = formatWriteError(err);
    } finally {
      state.modelSelectBusy = false;
      syncComposerControls();
    }
  }

  async function handleSendDraft() {
    const codex = codexTarget();
    if (codex) return codex.sendDraft();
    const wsClient = getWsClient();
    if (!wsClient || !state.selectedId || !canSteer() || state.sendBusy) return;
    if (!state.draftText.trim() && state.draftMedia.length === 0) return;
    const turboAckShown = requiresTurboAck(state.globalPreset);
    const confirmed = Boolean(turboAckShown && state.turboWriteConfirmed);
    if (turboAckShown && !confirmed) {
      state.actionError = '请先勾选 TURBO / 未知权限高危确认框';
      state.actionNotice = '';
      syncComposerControls();
      return;
    }
    if (state.draftMedia.some((m) => m && m.uploading)) {
      state.actionError = '附件仍在上传中，请稍候再发送';
      syncComposerControls();
      return;
    }
    const targetCid = state.selectedId;
    const textSnapshot = state.draftText;
    const mediaSnapshot = state.draftMedia.slice();
    const inlineImages = mediaSnapshot.filter((m) => m && m.kind !== 'file' && m.dataBase64);
    const uploadedFiles = mediaSnapshot.filter((m) => m && m.kind === 'file' && m.hostPath);
    const finalText = composeTextWithUploadedFiles(textSnapshot, uploadedFiles);
    const keySnapshot = state.draftIdempotencyKey;
    const activeConvo = state.conversations?.find?.((c) => c && c.id === targetCid) || null;
    const activeSnap = state.snapshots?.get?.(targetCid) || null;
    const activeStream = state.streams?.get?.(targetCid) || null;
    const isBusy = isConversationTurnActive(activeConvo, activeSnap, activeStream);
    const busyMode = resolveAgyBusySendMode(state, targetCid).mode;
    const sendMode = busyMode;
    state.sendBusy = true;
    state.actionError = '';
    state.actionNotice = '';
    syncComposerControls();
    try {
      const sendRes = await wsClient.sendMessage(targetCid, finalText, {
        idempotencyKey: keySnapshot,
        turboWriteConfirmed: confirmed,
        media: inlineImages,
        sendMode,
      });
      if (sendRes?.queuedMessage?.id) rememberQueueImages(targetCid, sendRes.queuedMessage.id, inlineImages);
      if (state.selectedId === targetCid) {
        if (state.draftText === textSnapshot) {
          state.draftText = '';
          saveConversationDraft(targetCid, '');
        } else {
          saveConversationDraft(targetCid, state.draftText);
        }
        if (state.draftMedia.length === mediaSnapshot.length) {
          state.draftMedia = [];
          state.draftMediaByCid?.delete?.(targetCid);
        }
        state.draftIdempotencyKey = createIdempotencyKey();
        state.resumeState = null;
        if (Array.isArray(sendRes?.queuedMessages)) {
          ensureQueueMap().set(targetCid, sendRes.queuedMessages);
        }
        if (sendRes?.queued === true || Number(sendRes?.deliveryStrategy) === 2) {
          setActionNotice('已加入待发队列');
        } else if (isBusy && sendMode === 'steer') {
          setActionNotice(mediaSnapshot.length > 0 ? '指令与图片已立即发送' : '已立即发送至桌面端');
        } else {
          setActionNotice(mediaSnapshot.length > 0 ? '指令与图片已发送至桌面端' : '指令已发送至桌面端');
        }
      } else {
        saveConversationDraft(targetCid, '');
        state.draftMediaByCid?.delete?.(targetCid);
      }
      const sentSnap = state.snapshots?.get?.(targetCid);
      if (sentSnap) sentSnap.resumeState = null;
      renderSidebar?.();
      fetchAndRenderSnapshot(targetCid);
    } catch (err) {
      if (err?.code === 'idempotency_key_conflict' || err?.code === 'outcome_unknown') {
        state.draftIdempotencyKey = createIdempotencyKey();
        if (err?.code === 'outcome_unknown') {
          fetchAndRenderSnapshot(targetCid);
        }
      }
      if (err?.code === 'turbo_write_confirmation_required') {
        state.turboWriteConfirmed = false;
        state.turboConfirmedCids?.delete?.(targetCid);
      }
      if (state.selectedId === targetCid) {
        state.actionError = formatWriteError(err);
      }
    } finally {
      state.sendBusy = false;
      syncComposerControls();
    }
  }

  async function handleApproveStep(w, decision, extra = null) {
    const wsClient = getWsClient();
    if (!wsClient || !state.selectedId || !canSteer()) return;
    if (!(state.approvingByCid instanceof Map)) {
      state.approvingByCid = new Map();
    }
    const targetCid = state.selectedId;
    if (state.approvingByCid.has(targetCid)) return;
    const waitingHash = String(w?.waitingStepHash || '');
    const ansSig = extra?.answers ? JSON.stringify(extra.answers) : '';
    const approveMapKey = `${targetCid}:${w?.stepIndex ?? ''}:${waitingHash}:${decision}:${ansSig}`;
    let approveKey = state.pendingApproveKeys.get(approveMapKey);
    if (!approveKey) {
      approveKey = createIdempotencyKey();
      state.pendingApproveKeys.set(approveMapKey, approveKey);
    }
    state.approvingByCid.set(targetCid, waitingHash);
    state.approvingHash = waitingHash;
    state.actionError = '';
    state.actionNotice = '';
    renderDetailTimeline();
    syncComposerControls();
    try {
      await wsClient.approveWaitingStep(targetCid, {
        stepIndex: w.stepIndex,
        waitingStepHash: waitingHash,
        decision,
        answers: extra?.answers || null,
        idempotencyKey: approveKey,
      });
      state.pendingApproveKeys.delete(approveMapKey);
      if (state.selectedId === targetCid) {
        const notices = {
          allow_once: '已允许本次执行 (Allow Once)',
          answer_question: '已提交你的选择',
          cancel_question: '已取消提问',
        };
        setActionNotice(notices[decision] || '已拒绝该操作 (Deny)');
      }
      refreshAllData();
    } catch (err) {
      const code = err?.code;
      if (code === 'waiting_step_mismatch' || code === 'idempotency_key_conflict' || code === 'outcome_unknown') {
        state.pendingApproveKeys.delete(approveMapKey);
        if (code === 'waiting_step_mismatch' || code === 'outcome_unknown') {
          refreshAllData();
        }
      }
      if (state.selectedId === targetCid) {
        state.actionError = formatWriteError(err);
      }
    } finally {
      state.approvingByCid.delete(targetCid);
      if (state.selectedId === targetCid) {
        state.approvingHash = '';
      } else {
        const currentBusy = state.approvingByCid.get(state.selectedId) || '';
        state.approvingHash = currentBusy;
      }
      renderDetailTimeline();
      syncComposerControls();
    }
  }

  async function handleCancelConvo() {
    const codex = codexTarget();
    if (codex) return codex.interruptTurn();
    const wsClient = getWsClient();
    if (!wsClient || !state.selectedId || !canSteer() || state.cancelBusy) return;
    const targetCid = state.selectedId;
    if (state.cancelConfirmArmedCid !== targetCid) {
      resetCancelConfirm();
      state.cancelConfirmArmedCid = targetCid;
      cancelConfirmTimer = setTimeout(() => {
        if (state.cancelConfirmArmedCid === targetCid) {
          state.cancelConfirmArmedCid = '';
          cancelConfirmTimer = null;
          syncComposerControls();
        }
      }, 4000);
      syncComposerControls();
      return;
    }
    resetCancelConfirm();
    state.cancelBusy = true;
    state.actionError = '';
    state.actionNotice = '';
    syncComposerControls();
    try {
      await wsClient.cancelConversation(targetCid, { killBackgroundTasks: false });
      if (state.selectedId === targetCid) {
        setActionNotice('已发送停止指令');
      }
      refreshAllData();
    } catch (err) {
      if (err?.code === 'outcome_unknown') {
        refreshAllData();
      }
      if (state.selectedId === targetCid) {
        state.actionError = formatWriteError(err);
      }
    } finally {
      state.cancelBusy = false;
      syncComposerControls();
    }
  }

  async function handleResumeConvo(rs) {
    const wsClient = getWsClient();
    if (!wsClient || !state.selectedId || !canSteer() || state.resumeBusy) return;
    const targetCid = state.selectedId;
    const expectedLastIdx = rs?.lastIdx;
    if (!Number.isInteger(expectedLastIdx) || expectedLastIdx < 0) return;
    const turboAckShown = requiresTurboAck(state.globalPreset);
    const confirmed = Boolean(turboAckShown && state.turboWriteConfirmed);
    if (turboAckShown && !confirmed) {
      state.actionError = '请先勾选 TURBO / 未知权限高危确认框';
      state.actionNotice = '';
      syncComposerControls();
      return;
    }
    const mapKey = `${targetCid}:${expectedLastIdx}`;
    let idempotencyKey = state.pendingResumeKeys.get(mapKey);
    if (!idempotencyKey) {
      idempotencyKey = createIdempotencyKey();
      state.pendingResumeKeys.set(mapKey, idempotencyKey);
    }
    state.resumeBusy = true;
    state.actionError = '';
    state.actionNotice = '';
    syncComposerControls();
    try {
      await wsClient.resumeConversation(targetCid, {
        expectedLastIdx,
        turboWriteConfirmed: confirmed,
        idempotencyKey,
      });
      state.pendingResumeKeys.delete(mapKey);
      const resumedSnap = state.snapshots?.get?.(targetCid);
      if (resumedSnap) resumedSnap.resumeState = null;
      if (state.selectedId === targetCid) {
        state.resumeState = null;
        setActionNotice('已静默触发继续任务 (Resume)');
      }
      refreshAllData();
    } catch (err) {
      const code = err?.code;
      if (code === 'resume_state_changed' || code === 'idempotency_key_conflict' || code === 'outcome_unknown') {
        state.pendingResumeKeys.delete(mapKey);
        if (code === 'resume_state_changed' || code === 'outcome_unknown') {
          refreshAllData();
          wsClient
            .fetchResumeState(targetCid)
            .then((fresh) => {
              if (state.selectedId === targetCid) {
                state.resumeState = fresh;
                syncComposerControls();
              }
            })
            .catch(() => {});
        }
      }
      if (state.selectedId === targetCid) {
        state.actionError = formatWriteError(err);
      }
    } finally {
      state.resumeBusy = false;
      syncComposerControls();
    }
  }

  async function handleCompactConvo() {
    const codex = codexTarget();
    if (codex) return codex.compactThread();
    const wsClient = getWsClient();
    if (!wsClient || !state.selectedId || !canSteer() || state.compactBusy) return;
    const targetCid = state.selectedId;
    state.contextPopoverOpen = false;
    state.compactBusy = true;
    state.actionError = '';
    state.actionNotice = '';
    syncComposerControls();
    try {
      await wsClient.compactConversation(targetCid);
      if (state.selectedId === targetCid) {
        setActionNotice('已触发上下文压缩 (/compact)');
      }
      refreshAllData();
    } catch (err) {
      if (err?.code === 'outcome_unknown') refreshAllData();
      if (state.selectedId === targetCid) {
        state.actionError = formatWriteError(err);
      }
    } finally {
      state.compactBusy = false;
      syncComposerControls();
    }
  }

  function formatConversationMarkdown(convo, snap) {
    const title = convo?.title || convo?.summary || convo?.id || '对话记录';
    const lines = [`# ${title}`, ''];
    const steps = Array.isArray(snap?.steps) ? snap.steps : [];
    for (const s of steps) {
      if (!s) continue;
      const t = String(s.type || '');
      const text = String(s.text || '').trim();
      if (!text) continue;
      if (t === 'USER_INPUT' || t === '14') {
        lines.push('### 用户', '', text, '');
      } else if (t === 'PLANNER_RESPONSE' || t === '15') {
        lines.push('### 助手', '', text, '');
      }
    }
    return lines.join('\n').trim();
  }

  async function handleCopyConvoId(convo) {
    if (!convo?.id) return false;
    const isCodex = getActiveEngine?.() === 'codex';
    const ok = await copyPlainText(isCodex ? `codex://threads/${convo.id}` : convo.id);
    setActionNotice(ok ? (isCodex ? '已复制深度链接' : '已复制对话 ID') : '复制失败，请检查剪贴板权限');
    syncComposerControls();
    return ok;
  }

  async function handleCopyConvoTranscript(convo) {
    const codex = codexTarget();
    if (codex) return codex.copyTranscript(convo);
    if (!convo?.id) return false;
    const wsClient = getWsClient();
    let snap = state.snapshots?.get?.(convo.id) || null;
    if ((!snap || !Array.isArray(snap.steps) || snap.steps.length === 0) && wsClient) {
      try {
        snap = await wsClient.fetchSnapshot(convo.id);
        if (snap) state.snapshots?.set?.(convo.id, snap);
      } catch {}
    }
    const md = formatConversationMarkdown(convo, snap);
    if (!md) {
      setActionNotice('该会话暂无可复制的文本内容');
      return false;
    }
    const ok = await copyPlainText(md);
    setActionNotice(ok ? '已复制对话内容 (Markdown)' : '复制失败，请检查剪贴板权限');
    return ok;
  }

  async function handleAnnotateConvo(targetCid, patch) {
    const codex = codexTarget();
    if (codex) return codex.annotateThread(targetCid, patch);
    const wsClient = getWsClient();
    if (!wsClient || !targetCid || !canSteer() || !patch || typeof patch !== 'object') return false;
    state.actionError = '';
    try {
      await wsClient.annotateConversation(targetCid, patch, {
        idempotencyKey: createIdempotencyKey(),
      });
      if (Array.isArray(state.conversations)) {
        if (patch.archived === true) {
          saveConversationDraft(targetCid, '');
          state.draftMediaByCid?.delete?.(targetCid);
          if (state.selectedId === targetCid) { state.draftText = ''; state.draftMedia = []; }
          state.conversations = state.conversations.filter((c) => c && c.id !== targetCid);
        } else {
          state.conversations = state.conversations.map((c) => {
            if (!c || c.id !== targetCid) return c;
            return {
              ...c,
              ...(typeof patch.pinned === 'boolean' ? { pinned: patch.pinned } : {}),
              ...(typeof patch.title === 'string' ? { title: patch.title } : {}),
            };
          });
        }
      }
      if (patch.archived === true && state.selectedId === targetCid) {
        onArchivedSelected?.(targetCid);
      }
      if (typeof patch.pinned === 'boolean') {
        setActionNotice(patch.pinned ? '已置顶对话' : '已取消置顶');
      } else if (typeof patch.title === 'string') {
        setActionNotice('已重命名对话');
      } else if (patch.archived === true) {
        setActionNotice('已归档对话');
      }
      renderSidebar?.();
      renderDetailTimeline?.();
      syncComposerControls?.();
      refreshAllData?.();
      return true;
    } catch (err) {
      state.actionError = formatWriteError(err);
      syncComposerControls?.();
      return false;
    }
  }

  function ensureQueueMap() {
    if (!(state.queuedMessagesByCid instanceof Map)) state.queuedMessagesByCid = new Map();
    return state.queuedMessagesByCid;
  }

  async function handleUpdateQueuedMessage(cascadeId, item, nextText, edit) {
    const wsClient = getWsClient();
    const cid = String(cascadeId || state.selectedId || '').trim();
    const messageId = String(item?.id || '').trim();
    if (!wsClient || !cid || !messageId || !canSteer()) throw new Error('连接已断开或没有写入权限');
    const turboAckShown = requiresTurboAck(state.globalPreset);
    const confirmed = Boolean(turboAckShown && state.turboWriteConfirmed);
    if (turboAckShown && !confirmed) {
      throw new Error('请先勾选 TURBO / 未知权限高危确认框');
    }
    const res = await wsClient.updateQueuedMessage(cid, messageId, nextText, { ...edit, turboWriteConfirmed: confirmed });
    const qMap = ensureQueueMap();
    if (Array.isArray(res?.queuedMessages)) {
      qMap.set(cid, res.queuedMessages);
    } else {
      const cur = qMap.get(cid) || [];
      qMap.set(
        cid,
        cur.map((q) => (q && q.id === messageId ? { ...q, text: nextText } : q))
      );
    }
    setActionNotice(res?.cleanupPending ? '已更新，但旧消息未移除，请检查队列' : res?.orderChanged ? '已更新，请核对队列顺序' : '队列消息已更新');
    syncComposerControls();
    if (res?.refreshQueue) fetchAndRenderSnapshot(cid);
    return res;
  }

  async function handleDeleteQueuedMessage(cascadeId, item) {
    const wsClient = getWsClient();
    const cid = String(cascadeId || state.selectedId || '').trim();
    const messageId = String(item?.id || '').trim();
    if (!wsClient || !cid || !messageId || !canSteer()) throw new Error('连接已断开或没有写入权限');
    const res = await wsClient.deleteQueuedMessage(cid, messageId);
    const qMap = ensureQueueMap();
    if (Array.isArray(res?.queuedMessages)) {
      qMap.set(cid, res.queuedMessages);
    } else {
      const cur = qMap.get(cid) || [];
      qMap.set(
        cid,
        cur.filter((q) => q && q.id !== messageId)
      );
    }
    setActionNotice('已移除队列消息');
    syncComposerControls();
  }

  async function handleReorderQueuedMessages(cascadeId, messageIds, orderedList = null) {
    const wsClient = getWsClient();
    const cid = String(cascadeId || state.selectedId || '').trim();
    const ids = Array.isArray(messageIds) ? messageIds.map((x) => String(x || '').trim()).filter(Boolean) : [];
    if (!wsClient || !cid || !ids.length || !canSteer()) return;
    const res = await wsClient.reorderQueuedMessages(cid, ids);
    const qMap = ensureQueueMap();
    if (Array.isArray(res?.queuedMessages)) qMap.set(cid, res.queuedMessages);
    else if (Array.isArray(orderedList)) qMap.set(cid, orderedList);
    setActionNotice('队列顺序已更新');
    syncComposerControls();
  }

  async function handleSendQueuedMessageNow(cascadeId, item, editedText) {
    const wsClient = getWsClient();
    const cid = String(cascadeId || state.selectedId || '').trim();
    const messageId = String(item?.id || '').trim();
    if (!wsClient || !cid || !messageId || !canSteer()) throw new Error('连接已断开或没有写入权限');
    const turboAckShown = requiresTurboAck(state.globalPreset);
    const confirmed = Boolean(turboAckShown && state.turboWriteConfirmed);
    if (turboAckShown && !confirmed) {
      throw new Error('请先勾选 TURBO / 未知权限高危确认框');
    }
    const res = await wsClient.sendQueuedMessageNow(cid, messageId, {
      text: editedText,
      turboWriteConfirmed: confirmed,
    });
    const qMap = ensureQueueMap();
    if (Array.isArray(res?.queuedMessages)) {
      qMap.set(cid, res.queuedMessages);
    } else if (!res?.cleanupPending) {
      const cur = qMap.get(cid) || [];
      qMap.set(
        cid,
        cur.filter((q) => q && q.id !== messageId)
      );
    }
    setActionNotice(res?.cleanupPending ? '已发送，请检查队列并移除残留消息' : '已立即发送队列消息');
    syncComposerControls();
    fetchAndRenderSnapshot(cid);
    return res;
  }

  async function handleMergeSendQueuedMessages(cascadeId, pickedItems, _mergedText = '', textOverrides = null) {
    const wsClient = getWsClient();
    const cid = String(cascadeId || state.selectedId || '').trim();
    const ids = Array.isArray(pickedItems) ? pickedItems.map((it) => String(it?.id || '').trim()).filter(Boolean) : [];
    if (!wsClient || !cid || !ids.length || !canSteer()) throw new Error('连接已断开或没有写入权限');
    const turboAckShown = requiresTurboAck(state.globalPreset);
    const confirmed = Boolean(turboAckShown && state.turboWriteConfirmed);
    if (turboAckShown && !confirmed) {
      throw new Error('请先勾选 TURBO / 未知权限高危确认框');
    }
    const res = await wsClient.mergeSendQueuedMessages(cid, ids, {
      textOverrides,
      turboWriteConfirmed: confirmed,
    });
    const qMap = ensureQueueMap();
    if (Array.isArray(res?.queuedMessages)) {
      qMap.set(cid, res.queuedMessages);
    } else if (!res?.cleanupPending) {
      const idSet = new Set(ids);
      qMap.set(cid, (qMap.get(cid) || []).filter((q) => q && !idSet.has(q.id)));
    }
    setActionNotice(res?.cleanupPending ? '已发送，请检查队列并移除残留消息' : `已合并发送 ${ids.length} 条队列消息`);
    syncComposerControls();
    fetchAndRenderSnapshot(cid);
    return res;
  }

  async function handleProceedArtifact(cascadeId, artifact) {
    const wsClient = getWsClient();
    const targetCid = String(cascadeId || state.selectedId || '').trim();
    const uri = String(artifact?.uri || '').trim();
    if (!wsClient || !targetCid || !uri || !canSteer() || state.proceedingArtifactUri) return;
    const turboAckShown = requiresTurboAck(state.globalPreset);
    const confirmed = Boolean(turboAckShown && state.turboWriteConfirmed);
    if (turboAckShown && !confirmed) {
      state.actionError = '请先勾选 TURBO / 未知权限高危确认框';
      state.actionNotice = '';
      syncComposerControls();
      return;
    }
    state.proceedingArtifactUri = uri;
    state.actionError = '';
    state.actionNotice = '';
    renderDetailTimeline();
    try {
      await wsClient.sendMessage(targetCid, '', {
        idempotencyKey: createIdempotencyKey('proc'),
        turboWriteConfirmed: confirmed,
        approvedArtifactUri: uri,
      });
      const cachedSnap = state.snapshots?.get?.(targetCid);
      if (cachedSnap && Array.isArray(cachedSnap.pendingArtifacts)) {
        state.snapshots.set(targetCid, {
          ...cachedSnap,
          pendingArtifacts: cachedSnap.pendingArtifacts.filter((a) => a && a.uri !== uri),
        });
      }
      setActionNotice(`已确认执行「${artifact?.title || artifact?.fileName || '文档'}」`);
      fetchAndRenderSnapshot(targetCid);
    } catch (err) {
      state.actionError = formatWriteError(err);
    } finally {
      state.proceedingArtifactUri = '';
      renderDetailTimeline();
      syncComposerControls();
    }
  }

  return {
    resetCancelConfirm,
    attachImageFiles,
    handleSelectModelOption,
    handleSendDraft,
    handleProceedArtifact,
    handleUpdateQueuedMessage,
    handleDeleteQueuedMessage,
    handleReorderQueuedMessages,
    handleSendQueuedMessageNow,
    handleMergeSendQueuedMessages,
    handleApproveStep,
    handleCancelConvo,
    handleResumeConvo,
    handleCompactConvo,
    handleAnnotateConvo,
    handleCopyConvoId,
    handleCopyConvoTranscript,
  };
}

export function createConvoActionSheetController({
  state,
  getRefs,
  canSteer,
  handleAnnotateConvo,
  handleCopyConvoId,
  handleCopyConvoTranscript,
  onEnterModal = null,
  onLeaveModal = null,
  getActiveEngine = null,
  getCodexThreads = null,
  getCodexProjects = null,
  isCodexOnline = null,
  handleForkConvo = null,
  handleDeleteConvo = null,
  handleCopyCwd = null,
  isConvoUnread = null,
  handleToggleUnread = null,
  handleMoveProject = null,
}) {
  const sheet = {
    open: false,
    cid: '',
    renameMode: false,
    renameValue: '',
    moveProjectMode: false,
    confirmArchive: false,
    confirmDelete: false,
    busy: false,
  };

  function resetModes() {
    sheet.renameMode = false;
    sheet.renameValue = '';
    sheet.moveProjectMode = false;
    sheet.confirmArchive = false;
    sheet.confirmDelete = false;
    sheet.busy = false;
  }

  function getConvo() {
    if (!sheet.cid) return null;
    const list =
      getActiveEngine?.() === 'codex'
        ? (typeof getCodexThreads === 'function' ? getCodexThreads() : state.codex?.threads) || []
        : Array.isArray(state.conversations)
          ? state.conversations
          : [];
    return list.find((c) => c && c.id === sheet.cid) || null;
  }

  function close({ fromHistory = false } = {}) {
    if (!sheet.open) return;
    sheet.open = false;
    sheet.cid = '';
    resetModes();
    render();
    if (!fromHistory && typeof onLeaveModal === 'function') {
      onLeaveModal();
    }
  }

  function open(convoOrCid) {
    const cid = typeof convoOrCid === 'string' ? convoOrCid : convoOrCid?.id || '';
    if (!cid) return;
    sheet.open = true;
    sheet.cid = cid;
    resetModes();
    onEnterModal?.();
    render();
  }

  async function runSheetAction(fn) {
    if (sheet.busy || !sheet.cid || typeof fn !== 'function') return;
    sheet.busy = true;
    render();
    try {
      const ok = await fn(sheet.cid);
      if (ok) close();
    } finally {
      sheet.busy = false;
      if (sheet.open) render();
    }
  }

  function runMutate(patch) {
    return runSheetAction((cid) => handleAnnotateConvo(cid, patch));
  }

  function render() {
    const refs = getRefs();
    if (!refs?.convoActionModal) return;
    const convo = getConvo();
    if (sheet.open && !convo) { sheet.open = false; sheet.cid = ''; resetModes(); }
    const engine = getActiveEngine?.() === 'codex' ? 'codex' : 'agy', isCx = engine === 'codex';
    const copyAndClose = (fn) => () => { const cur = getConvo(); close(); if (cur) fn?.(cur); };
    const armOrRun = (key, other, fn) => () => {
      if (!sheet[key]) { sheet[key] = true; sheet[other] = false; render(); return; }
      fn();
    };
    renderConvoActionSheet(refs.convoActionModal, {
      open: sheet.open, convo, engine,
      projects: isCx ? (typeof getCodexProjects === 'function' ? getCodexProjects() : state.codex?.projects) || [] : [],
      canWrite: canSteer(),
      online: isCx ? Boolean(typeof isCodexOnline === 'function' ? isCodexOnline() : state.wsStatus === 'connected') : Boolean(state.hostAttached && state.wsStatus === 'connected'),
      busy: sheet.busy, confirmArchive: sheet.confirmArchive, confirmDelete: sheet.confirmDelete,
      isUnread: isCx && convo ? Boolean(typeof isConvoUnread === 'function' ? isConvoUnread(convo) : convo.unread) : false,
      renameMode: sheet.renameMode, renameValue: sheet.renameValue, moveProjectMode: isCx && sheet.moveProjectMode,
      onTogglePin: () => { const cur = getConvo(); if (cur) runMutate({ pinned: !cur.pinned }); },
      onToggleUnread: (next) => { const cur = getConvo(); if (!cur) return; const t = typeof next === 'boolean' ? next : !cur.unread; return typeof handleToggleUnread === 'function' ? runSheetAction((cid) => handleToggleUnread(cid, t)) : runMutate({ unread: t }); },
      onStartRename: () => { const cur = getConvo(); if (!cur) return; resetModes(); sheet.renameMode = true; sheet.renameValue = cur.title || cur.summary || ''; render(); },
      onRenameInput: (val) => { sheet.renameValue = val; const btn = refs.convoActionModal.querySelector('.rc-rename-save'); if (btn) btn.disabled = sheet.busy || !String(val || '').trim(); },
      onCommitRename: (ov) => { const clean = String(typeof ov === 'string' ? ov : sheet.renameValue || '').replace(/[\r\n]+/g, ' ').trim(); if (!clean) return; sheet.renameValue = clean; runMutate({ title: clean }); },
      onCancelRename: () => { sheet.renameMode = false; render(); },
      onStartMoveProject: () => { if (!getConvo()) return; resetModes(); sheet.moveProjectMode = true; render(); },
      onCommitMoveProject: (pid) => { const clean = String(pid || '').trim(); return typeof handleMoveProject === 'function' ? runSheetAction((cid) => handleMoveProject(cid, clean)) : runMutate({ projectId: clean }); },
      onCancelMoveProject: () => { sheet.moveProjectMode = false; render(); },
      onFork: () => (typeof handleForkConvo === 'function' ? runSheetAction((cid) => handleForkConvo(cid)) : undefined),
      onCopyId: copyAndClose(handleCopyConvoId),
      onCopyCwd: copyAndClose(handleCopyCwd),
      onCopyTranscript: copyAndClose(handleCopyConvoTranscript),
      onArchive: armOrRun('confirmArchive', 'confirmDelete', () => runMutate({ archived: true })),
      onDelete: armOrRun('confirmDelete', 'confirmArchive', () => (typeof handleDeleteConvo === 'function' ? runSheetAction((cid) => handleDeleteConvo(cid)) : undefined)),
      onClose: () => close(),
    });
  }

  return {
    isOpen: () => sheet.open,
    open,
    close,
    render,
  };
}
