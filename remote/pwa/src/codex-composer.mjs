/**
 * AGY Studio Remote PWA — Codex Composer Mode/Busy Strategy Controls & Queue Manager
 * Strict invariant: Pure-DOM (el/clearNode only), zero unsafe HTML sinks, zero inline style strings.
 */
import { btn, btnSm, clearNode, div, el, pill, setHidden, span } from './ui-helpers.mjs';

import { joinQueueText, splitQueueText } from '../../shared/protocol.mjs';
import { compressImageFile } from './composer-bar.mjs';
import { isInlineImageFile, queueImagePreview, rememberQueueImages, uploadNonImageAttachment } from './file-transfer.mjs';

function queueContent(item) {
  const input = Array.isArray(item?.input) ? item.input : [];
  const images = input.filter((part) => part?.type === 'localImage' || part?.type === 'image');
  const count = Math.max(images.length, Number(item?.mediaCount || 0));
  const raw = input.filter((part) => part?.type === 'text').map((part) => part.text).join('\n') ||
    item?.text || (count ? '' : item?.previewText || item?.preview || '');
  return { ...splitQueueText(raw), images, count };
}

function extractQueueItemText(item, { includeMediaBadge = false } = {}) {
  const { text, count, files } = queueContent(item);
  if (!includeMediaBadge) return text;
  const badge = count > 1 ? '[图片 ×' + count + ']' : count ? '[图片]' : '';
  return [text, badge, ...files.map((f) => '[' + f.name + ']')].filter(Boolean).join(' ');
}

function attachmentList(item, options) {
  const { images, count, files } = queueContent(item);
  const list = [];
  for (let i = 0; i < count; i++) {
    const filePath = images[i]?.path || '';
    const src = images[i]?.url || queueImagePreview(options.cascadeId, item.id, i);
    const url = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(src) ? src : '';
    const name = item.mediaNames?.[i] || filePath.split(/[\\/]/).pop()?.replace(/^\d+-[a-f0-9]{6}-/, '') || '图片 ' + (i + 1);
    list.push({ name, filePath: filePath || url, url, image: i });
  }
  return list.concat(files.map((f, index) => ({ name: f.name, filePath: f.hostPath, file: index })));
}

const queueErrors = {
  too_many_media_items: '图片数量超限，请减少图片或分批发送',
  media_payload_too_large: '图片总大小超限，请分批添加',
  queued_message_not_found: '有消息已发出或被移除，请检查队列',
  queue_attachments_changed: '附件已变化，请刷新队列后再试',
  queue_start_in_flight: '队列正在发送，请稍后再试',
  invalid_text_length: '内容为空或文字过长，请检查后重试',
  queue_send_unconfirmed: '暂未确认是否发出，请先检查会话，避免重复发送',
};
const cleanupWarning = '已发送，但原消息未全部移除。请核对队列并删除残留消息，避免重复发送。';

function truncatePreview(text, maxLen = 36) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return '（无文本内容）';
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

export function buildCodexAttachItems({
  state = null,
  tid = '',
  canWrite = false,
  permissionMode = 'approval',
  onTogglePlanMode = null,
  onTogglePermissionMode = null,
  onToggleBusySendMode = null,
} = {}) {
  const planMap = state?.planModeByThread || {};
  const isPlan = Boolean(tid ? planMap[tid] : planMap.__draft__);
  const isFullPerm = permissionMode === 'full-access';
  const isSteer = state?.busySendMode === 'steer';
  return [
    { key: 'plan', icon: 'layers', label: '计划模式 (Plan)', valueText: isPlan ? '已开启' : '关闭', active: isPlan, disabled: !canWrite, onClick: () => onTogglePlanMode?.(!isPlan) },
    { key: 'perm', icon: 'terminal', label: '当前权限', valueText: isFullPerm ? '完全权限' : '请求批准', active: isFullPerm, disabled: !canWrite || !tid, onClick: () => onTogglePermissionMode?.(isFullPerm ? 'approval' : 'full-access') },
    { key: 'busy', icon: 'refresh', label: '忙时发送', valueText: isSteer ? '立即引导' : '排队', active: isSteer, disabled: !canWrite, onClick: () => onToggleBusySendMode?.(isSteer ? 'queue' : 'steer') },
  ];
}

export function buildCodexFooterStatusPills({
  state = null,
  tid = '',
  canWrite = false,
  onTogglePlanMode = null,
  onToggleBusySendMode = null,
} = {}) {
  const planMap = state?.planModeByThread || {};
  const isPlan = Boolean(tid ? planMap[tid] : planMap.__draft__);
  const isSteer = state?.busySendMode === 'steer';
  const pills = [];
  if (isPlan) {
    pills.push(
      btn(
        'rc-footer-pill rc-codex-state-pill is-plan',
        null,
        (ev) => { ev?.stopPropagation?.(); onTogglePlanMode?.(false); },
        { 'data-codex-state': 'plan', disabled: !canWrite, title: '当前为计划模式（点击退出计划模式）', 'aria-label': '当前状态：计划模式，点击退出计划模式' },
        span('rc-codex-state-dot', null, { 'aria-hidden': 'true' }),
        span('', '计划')
      )
    );
  }
  pills.push(
    btn(
      `rc-footer-pill rc-codex-state-pill ${isSteer ? 'is-steer' : 'is-queue'}`,
      null,
      (ev) => { ev?.stopPropagation?.(); onToggleBusySendMode?.(isSteer ? 'queue' : 'steer'); },
      {
        'data-codex-state': isSteer ? 'steer' : 'queue',
        disabled: !canWrite,
        title: isSteer ? '当前忙时发送：引导（点击切换为排队）' : '当前忙时发送：排队（点击切换为引导）',
        'aria-label': isSteer ? '当前状态：引导，点击切换为排队' : '当前状态：排队，点击切换为引导',
      },
      span('rc-codex-state-dot', null, { 'aria-hidden': 'true' }),
      span('', isSteer ? '引导' : '排队')
    )
  );
  return pills;
}

export function buildAgyAttachItems({
  mode = 'queue',
  canWrite = false,
  onToggleBusySendMode = null,
} = {}) {
  const isSteer = mode === 'steer';
  return [
    {
      key: 'busy',
      icon: 'refresh',
      label: '忙时发送',
      valueText: isSteer ? '立即发送' : '排队',
      active: isSteer,
      disabled: !canWrite,
      onClick: () => onToggleBusySendMode?.(isSteer ? 'queue' : 'steer'),
    },
  ];
}

export function buildAgyFooterStatusPills({
  mode = 'queue',
  isSessionOverride = false,
  canWrite = false,
  onToggleBusySendMode = null,
} = {}) {
  const isSteer = mode === 'steer';
  const scopeLabel = isSessionOverride ? '本会话忙时发送' : '忙时发送（默认）';
  const nextLabel = isSteer ? '排队' : '立即发送';
  const curLabel = isSteer ? '立即发送' : '排队';
  return [
    btn(
      `rc-footer-pill rc-codex-state-pill ${isSteer ? 'is-steer' : 'is-queue'}`,
      null,
      (ev) => {
        ev?.stopPropagation?.();
        onToggleBusySendMode?.(isSteer ? 'queue' : 'steer');
      },
      {
        'data-codex-state': isSteer ? 'steer' : 'queue',
        'data-agy-busy-mode': isSteer ? 'steer' : 'queue',
        'data-session-override': isSessionOverride ? 'true' : 'false',
        disabled: !canWrite,
        title: `${scopeLabel}：${curLabel}（点击为本会话切换为${nextLabel}）`,
        'aria-label': `${scopeLabel}：${curLabel}，点击切换为${nextLabel}`,
      },
      span('rc-codex-state-dot', null, { 'aria-hidden': 'true' }),
      span('', isSteer ? '立即' : '排队')
    ),
  ];
}

const queueBarCache = new WeakMap();

export function renderCodexComposerExtras({
  queueBarEl = null,
  state = null,
  items = null,
  canWrite = false,
  isBusy = false,
  allowStartWhileBusy = false,
  startLabel = '立即执行',
  activeThread = null,
  onOpenQueueSheet = null,
  onOpenMergeSheet = null,
  onStartQueued = null,
  onDeleteQueued = null,
} = {}) {
  if (!queueBarEl) return;
  const threadId = String(activeThread?.id || state?.selectedThreadId || '').trim();
  const queues = Array.isArray(items)
    ? items
    : threadId && Array.isArray(state?.queuesByThread?.[threadId])
      ? state.queuesByThread[threadId]
      : [];
  setHidden(queueBarEl, queues.length === 0);
  if (queues.length === 0) {
    if (queueBarEl.childNodes.length > 0) clearNode(queueBarEl);
    queueBarCache.delete(queueBarEl);
    return;
  }

  const head = queues[0];
  const showStart = Boolean((allowStartWhileBusy || !isBusy) && canWrite && typeof onStartQueued === 'function');
  const showMerge = Boolean(canWrite && queues.length >= 2 && typeof onOpenMergeSheet === 'function');
  const showDel = Boolean(canWrite && queues.length === 1 && typeof onDeleteQueued === 'function');
  const previewRows = queues.slice(0, 2).map((qItem) => truncatePreview(extractQueueItemText(qItem, { includeMediaBadge: true }), 80));
  const sig = `${queues.length}|${showStart ? 1 : 0}|${startLabel}|${showMerge ? 1 : 0}|${showDel ? 1 : 0}|${previewRows.join('\u0001')}`;
  const prev = queueBarCache.get(queueBarEl);
  if (prev && prev.sig === sig && queueBarEl.childNodes.length > 0) {
    prev.head = head;
    prev.onOpenQueueSheet = onOpenQueueSheet;
    prev.onOpenMergeSheet = onOpenMergeSheet;
    prev.onStartQueued = onStartQueued;
    prev.onDeleteQueued = onDeleteQueued;
    return;
  }

  const ctx = { sig, head, onOpenQueueSheet, onOpenMergeSheet, onStartQueued, onDeleteQueued };
  queueBarCache.set(queueBarEl, ctx);
  clearNode(queueBarEl);
  const rows = previewRows.map((preview, i) =>
    div('rc-codex-queue-row', span('rc-codex-q-idx', `#${i + 1}`), span('rc-codex-queue-preview', preview))
  );
  queueBarEl.appendChild(
    div(
      'rc-codex-queue-bar',
      div(
        'rc-codex-queue-head',
        div('rc-codex-queue-title-wrap', span('rc-codex-q-dot', null, { 'aria-hidden': 'true' }), span('rc-codex-q-title', '待发队列'), span('rc-codex-q-count', `${queues.length} 条`)),
        div(
          'rc-dock-group rc-codex-q-actions',
          showStart ? btnSm('is-primary', startLabel, async (ev) => {
            const button = ev.currentTarget;
            button.disabled = true;
            try { await ctx.onStartQueued?.(ctx.head); }
            finally { button.disabled = false; }
          }) : null,
          showMerge ? btnSm('', '合并发送', () => ctx.onOpenMergeSheet?.()) : null,
          btnSm('', '管理', () => ctx.onOpenQueueSheet?.()),
          showDel ? btnSm('rc-codex-q-rm', '×', () => ctx.onDeleteQueued?.(ctx.head), { title: '移除队列首条', 'aria-label': '移除队列首条' }) : null
        )
      ),
      div('rc-codex-queue-rows', ...rows, queues.length > 2 ? div('rc-codex-q-more', `还有 ${queues.length - 2} 条待发…`) : null)
    )
  );
}

export function openCodexQueueModal({
  threadTitle = '',
  items = [],
  isBusy = false,
  canWrite = false,
  allowStartWhileBusy = false,
  startLabel = '立即执行',
  dialogLabel = '待发队列管理',
  emptyText = '当前会话没有待发队列消息。',
  attachments = null,
  onUpdateItem = null,
  onDeleteItem = null,
  onReorderItems = null,
  onStartItem = null,
  onSteerItem = null,
  onMergeSendItems = null,
  initialSelectAll = false,
  onClose = null,
} = {}) {
  const doc = globalThis?.document;
  if (!doc || !doc.body) return null;

  const getItemId = (it, fallbackIdx = 0) => String(it?.id || `q-${fallbackIdx}`);
  const computeSig = (list) =>
    (Array.isArray(list) ? list : [])
      .map((it, i) => `${getItemId(it, i)}\u0000${extractQueueItemText(it)}\u0000${JSON.stringify([it.input, it.text, it.mediaNames, it.mediaCount])}`)
      .join('\u0001');

  let currentItems = Array.isArray(items) ? items.map((x) => ({ ...x })) : [];
  let currentIsBusy = Boolean(isBusy);
  let lastSig = computeSig(currentItems);
  let closed = false;
  let busyOp = false;
  let ignoreEmptyDuringOp = false;
  let pendingExternalUpdate = null;
  let downInsideCard = false;

  const draftById = new Map();
  const rowById = new Map();
  const selectedIds = new Set(
    initialSelectAll && canWrite && typeof onMergeSendItems === 'function' && currentItems.length >= 2
      ? currentItems.map((it, i) => getItemId(it, i))
      : []
  );
  const listEl = el('div', { className: 'rc-codex-queue-list' });
  const statusEl = el('div', { className: 'rc-codex-q-status rc-hidden', 'data-tone': 'info' });
  const countPillEl = span('rc-codex-q-count', `${currentItems.length} 条`);
  let emptyEl = null;

  const canMergeMode = () => Boolean(canWrite && typeof onMergeSendItems === 'function' && currentItems.length >= 2);
  const mergeInfoEl = span('rc-codex-q-merge-info', '');
  const selectAllBtn = btnSm('rc-codex-q-selall', '全选', () => {
    if (!canMergeMode() || busyOp) return;
    const allIds = currentItems.map((it, i) => getItemId(it, i));
    const allSelected = allIds.length > 0 && allIds.every((id) => selectedIds.has(id));
    selectedIds.clear();
    if (!allSelected) for (const id of allIds) selectedIds.add(id);
    syncMergeBar();
    for (const [id, entry] of rowById.entries()) {
      const checked = selectedIds.has(id);
      if (entry.checkbox) entry.checkbox.checked = checked;
      entry.rowEl.setAttribute('data-selected', checked ? 'true' : 'false');
    }
  });
  const mergeSendBtn = btnSm('rc-codex-q-merge-btn', '合并发送', () => {
    if (!canMergeMode() || busyOp) return;
    const picked = [];
    const pickedIds = new Set();
    const textParts = [];
    const textOverrides = {};
    for (let i = 0; i < currentItems.length; i += 1) {
      const it = currentItems[i];
      const id = getItemId(it, i);
      if (!selectedIds.has(id)) continue;
      const entry = rowById.get(id);
      const liveText = entry ? String(entry.editor.value || '').trim() : extractQueueItemText(it);
      picked.push(it);
      pickedIds.add(id);
      const { count, files } = queueContent(it);
      if (!liveText && !count && !files.length) return setStatus('选中的消息内容不能为空', 'danger');
      const fullText = joinQueueText(liveText, files);
      if (fullText) textParts.push(fullText);
      if (liveText !== extractQueueItemText(it)) {
        textOverrides[id] = liveText;
        draftById.set(id, liveText);
      }
    }
    if (picked.length < 2) {
      setStatus('请至少勾选 2 条排队消息再合并发送', 'danger');
      return;
    }
    const mergedText = textParts.join('\n');
    const imageCount = picked.reduce((n, item) => n + queueContent(item).count, 0);
    if (imageCount > 12) return setStatus('一次最多合并 12 张图片，请分批发送', 'danger');
    const hasAnyMedia = imageCount > 0;
    if (!mergedText && !hasAnyMedia) {
      setStatus('选中的队列消息内容均为空', 'danger');
      return;
    }
    return runOp(`正在合并发送 ${picked.length} 条消息…`, async () => {
      const result = await onMergeSendItems(picked, mergedText, textOverrides);
      if (result?.cleanupPending) return setStatus(cleanupWarning, 'danger');
      for (const id of pickedIds) {
        selectedIds.delete(id);
        draftById.delete(id);
      }
      currentItems = currentItems.filter((x, i) => !pickedIds.has(getItemId(x, i)));
      lastSig = computeSig(currentItems);
      setStatus(`已合并发送 ${picked.length} 条消息`);
      if (currentItems.length === 0) close();
    }, '合并发送失败');
  });
  const mergeBarEl = div(
    'rc-codex-q-merge-bar rc-hidden',
    div('rc-codex-q-merge-left', selectAllBtn, mergeInfoEl),
    mergeSendBtn
  );

  const syncMergeBar = () => {
    countPillEl.textContent = `${currentItems.length} 条`;
    setHidden(countPillEl, currentItems.length === 0);
    const show = canMergeMode();
    setHidden(mergeBarEl, !show);
    if (!show) return;
    const total = currentItems.length;
    const count = selectedIds.size;
    const allSelected = total > 0 && count >= total;
    mergeBarEl.setAttribute('data-has-selection', count >= 2 ? 'true' : 'false');
    selectAllBtn.textContent = allSelected ? '取消全选' : '全选';
    selectAllBtn.setAttribute('data-active', allSelected ? 'true' : 'false');
    selectAllBtn.disabled = busyOp;
    mergeInfoEl.textContent = count > 0 ? `已选 ${count}/${total} 条 · 按顺序合并` : '勾选多条可按顺序合并发送';
    mergeSendBtn.textContent = count >= 2 ? `合并发送 (${count})` : '合并发送';
    mergeSendBtn.setAttribute('data-ready', count >= 2 ? 'true' : 'false');
    mergeSendBtn.disabled = busyOp || count < 2;
  };

  const close = () => {
    if (closed) return;
    closed = true;
    doc.removeEventListener('keydown', onKeyDown, true);
    if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
    rowById.clear();
    draftById.clear();
    selectedIds.clear();
    onClose?.();
  };

  const onKeyDown = (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      close();
    }
  };

  const setStatus = (msg = '', tone = 'info') => {
    const clean = String(msg || '').trim();
    statusEl.textContent = clean;
    statusEl.setAttribute('data-tone', tone === 'danger' ? 'danger' : 'info');
    setHidden(statusEl, !clean);
  };
  const smBtn = btnSm;
  const findItemIndex = (itemId) => currentItems.findIndex((x, i) => getItemId(x, i) === itemId);

  const runOp = async (pendingMsg, fn, errPrefix, { ignoreEmpty = false } = {}) => {
    if (busyOp) return;
    busyOp = true;
    ignoreEmptyDuringOp = Boolean(ignoreEmpty);
    pendingExternalUpdate = null;
    setStatus(pendingMsg, 'info');
    reconcileRows();
    try {
      await fn();
    } catch (err) {
      const detail = queueErrors[err?.code] || queueErrors[err?.message] || err?.message || err;
      setStatus(errPrefix + '，' + detail, 'danger');
    } finally {
      const deferred = pendingExternalUpdate;
      pendingExternalUpdate = null;
      const skipEmpty = ignoreEmptyDuringOp;
      busyOp = false;
      ignoreEmptyDuringOp = false;
      if (!closed) {
        if (deferred && (!skipEmpty || deferred.items.length > 0)) {
          const nextSig = computeSig(deferred.items);
          if (nextSig !== lastSig || deferred.isBusy !== currentIsBusy) {
            currentItems = deferred.items;
            currentIsBusy = deferred.isBusy;
            lastSig = nextSig;
          }
        }
        reconcileRows();
      }
    }
  };

  const createRowEntry = (itemId, initialItem) => {
    const textVal = draftById.has(itemId) ? draftById.get(itemId) : extractQueueItemText(initialItem);
    const syncDirty = () => {
      const curIdx = findItemIndex(itemId);
      const baseText = curIdx >= 0 ? extractQueueItemText(currentItems[curIdx]) : extractQueueItemText(initialItem);
      const dirty = String(editor.value || '').trim() !== String(baseText || '').trim();
      saveBtn.setAttribute('data-dirty', dirty ? 'true' : 'false');
    };
    const editor = el('textarea', {
      className: 'rc-modal-textarea rc-codex-q-textarea',
      rows: '2',
      value: textVal,
      disabled: !canWrite || busyOp,
      onInput: () => {
        draftById.set(itemId, editor.value);
        syncDirty();
      },
    });
    editor.addEventListener('compositionend', () => {
      draftById.set(itemId, editor.value);
      syncDirty();
    });

    const moveItem = (delta) => {
      if (!canWrite) return;
      const curIdx = findItemIndex(itemId);
      const target = curIdx + delta;
      if (curIdx < 0 || target < 0 || target >= currentItems.length) return;
      const nextList = currentItems.slice();
      const [moved] = nextList.splice(curIdx, 1);
      nextList.splice(target, 0, moved);
      return runOp('正在更新排序…', async () => {
        await onReorderItems?.(nextList.map((x) => String(x?.id || '')).filter(Boolean), nextList);
        currentItems = nextList;
        lastSig = computeSig(currentItems);
        setStatus('队列顺序已更新');
      }, '排序失败', { ignoreEmpty: true });
    };

    const save = async (item, { remove, picked = [] } = {}) => {
      const { files, count } = queueContent(item);
      const keptFiles = files.filter((_, i) => i !== remove?.file);
      const removed = remove?.image != null ? [remove.image] : [];
      const add = [];
      const total = count + files.length - (remove ? 1 : 0) + picked.length;
      if (picked.length && total > attachments.max) throw new Error('每条消息最多 ' + attachments.max + ' 个附件');
      for (const file of picked) {
        if (isInlineImageFile(file)) {
          add.push(await compressImageFile(file));
        } else {
          const uploaded = await uploadNonImageAttachment({ ...attachments, file });
          const name = uploaded.name.replace(/[\r\n]/g, ' ');
          keptFiles.push({ line: '- ' + name + ': ' + uploaded.hostPath });
        }
      }
      const nextText = joinQueueText(editor.value, keptFiles);
      if (nextText.length > 16_384) throw new Error('文字和文件路径合计过长，请缩短文字或移除部分文件');
      if (!nextText && !total) throw new Error('请保留文字或附件，也可以直接删除这条消息');
      const edit = {};
      if (removed.length || add.length || !nextText) {
        edit.imageEdit = { count, remove: removed, add: add.map(({ name, mimeType, dataBase64 }) => ({ name, mimeType, dataBase64 })) };
      }
      if (remove?.file != null || keptFiles.length !== files.length) edit.replaceFiles = true;
      if (closed) return;
      const result = await onUpdateItem?.(item, nextText, edit);
      if (attachments && !attachments.provider && edit.imageEdit) {
        const previews = Array.from({ length: count }, (_, i) => ({ previewUrl: queueImagePreview(attachments.cascadeId, itemId, i) }));
        rememberQueueImages(attachments.cascadeId, itemId, previews.filter((_, i) => !removed.includes(i)).concat(add));
      }
      draftById.delete(itemId);
      const updated = result?.items || result?.queuedMessages;
      if (Array.isArray(updated)) {
        currentItems = updated;
        pendingExternalUpdate = null;
      } else {
        const pos = findItemIndex(itemId);
        if (pos >= 0) {
          const input = item.input?.filter((p) => p?.type !== 'text');
          currentItems[pos] = { ...item, text: nextText, ...(input ? { input } : {}) };
        }
      }
      lastSig = computeSig(currentItems);
      if (result?.cleanupPending) setStatus('更新已提交，但旧消息未移除，请核对队列', 'danger');
      else if (result?.orderChanged) setStatus('更新已提交，后续消息顺序有变，请核对队列', 'danger');
      else setStatus('队列消息已保存');
      return result;
    };

    const saveBtn = smBtn('rc-codex-q-save', '保存', () => {
      const item = currentItems[findItemIndex(itemId)];
      if (!canWrite || !item) return;
      draftById.set(itemId, editor.value);
      return runOp('正在保存…', () => save(item), '保存失败', { ignoreEmpty: true });
    }, { disabled: !canWrite || busyOp });

    const strip = div('rc-codex-q-attachments');
    const renderAttachments = (item) => {
      if (!attachments) return;
      clearNode(strip);
      const opts = attachments;
      const parts = attachmentList(item, opts);
      for (const part of parts) {
        const preview = smBtn('rc-codex-q-file', part.name, () => {
          if (!part.filePath) return setStatus('此图片在当前设备没有预览，发送时仍会保留');
          opts.viewer?.openFilePreview?.({
            cascadeId: opts.cascadeId, provider: opts.provider || '', filePath: part.filePath,
            ...(part.url ? { url: part.url } : {}), title: part.name,
          });
        }, { 'aria-label': '预览 ' + part.name });
        const remove = canWrite ? smBtn('rc-codex-q-unlink', '×', () =>
          runOp('正在移除附件…', () => save(item, { remove: part }), '移除失败'),
          { disabled: busyOp, 'aria-label': '移除 ' + part.name }) : null;
        strip.appendChild(div('rc-codex-q-chip', preview, remove));
      }
      if (!canWrite || parts.length >= opts.max) return;
      const picker = el('input', {
        type: 'file', multiple: true, className: 'rc-hidden', 'aria-label': '选择图片或文件',
        onChange: () => {
          const picked = Array.from(picker.files || []);
          picker.value = '';
          if (picked.length) return runOp('正在添加附件并保存…', () => save(item, { picked }), '添加失败');
        },
      });
      strip.appendChild(picker);
      strip.appendChild(smBtn('rc-codex-q-add', '＋ 附件', () => picker.click(), {
        disabled: busyOp, 'aria-label': '添加图片或文件并保存',
      }));
    };

    const delBtn = smBtn('rc-codex-q-del', '删除', () => {
      if (!canWrite) return;
      const curIdx = findItemIndex(itemId);
      const liveItem = curIdx >= 0 ? currentItems[curIdx] : initialItem;
      return runOp('正在删除…', async () => {
        await onDeleteItem?.(liveItem);
        draftById.delete(itemId);
        currentItems = currentItems.filter((x, i) => getItemId(x, i) !== itemId);
        lastSig = computeSig(currentItems);
        setStatus('已移除队列项');
      }, '删除失败');
    }, { disabled: !canWrite || busyOp });

    const upBtn =
      typeof onReorderItems === 'function'
        ? smBtn('rc-codex-q-step', '↑', () => moveItem(-1), { disabled: !canWrite || busyOp, 'aria-label': '上移' })
        : null;
    const downBtn =
      typeof onReorderItems === 'function'
        ? smBtn('rc-codex-q-step', '↓', () => moveItem(1), { disabled: !canWrite || busyOp, 'aria-label': '下移' })
        : null;
    const stepperEl = upBtn || downBtn ? div('rc-codex-q-stepper', upBtn, downBtn) : null;
    const startBtn =
      typeof onStartItem === 'function' || typeof onSteerItem === 'function'
        ? smBtn('rc-codex-q-start', startLabel, () => {
            const curIdx = findItemIndex(itemId);
            if (!canWrite || curIdx < 0) return;
            const liveItem = currentItems[curIdx];
            const steer = currentIsBusy && typeof onSteerItem === 'function';
            const text = String(editor.value || '').trim();
            const edited = text !== extractQueueItemText(liveItem);
            if (edited) draftById.set(itemId, text);
            const { count, files } = queueContent(liveItem);
            if (edited && !text && !count && !files.length) return setStatus('消息内容不能为空', 'danger');
            return runOp(steer ? '正在引导当前轮次…' : '正在发送队列消息…', async () => {
              const sendEdited = edited && attachments && !attachments.provider && (text || files.length);
              if (edited && !sendEdited && (!steer || !text)) {
                const saved = await save(liveItem);
                if (saved?.cleanupPending || saved?.orderChanged) return;
                if (saved?.refreshQueue) return setStatus('原生队列已更新，请在刷新后点击立即发送');
              }
              const result = steer ? await onSteerItem(liveItem, edited && text ? joinQueueText(text, files) : undefined)
                : await onStartItem(liveItem, sendEdited ? joinQueueText(text, files) : undefined);
              if (result?.cleanupPending) return setStatus(cleanupWarning, 'danger');
              draftById.delete(itemId);
              currentItems = currentItems.filter((x, i) => getItemId(x, i) !== itemId);
              lastSig = computeSig(currentItems);
              if (steer && currentItems.length) setStatus('已立即引导当前执行轮次');
              else close();
            }, steer ? '引导失败' : '发送失败');
          }, { disabled: busyOp })
        : null;

    const checkbox =
      typeof onMergeSendItems === 'function'
        ? el('input', {
            type: 'checkbox',
            className: 'rc-codex-q-check',
            'aria-label': '选中用于合并发送',
            checked: selectedIds.has(itemId),
            disabled: !canWrite || busyOp,
            onChange: () => {
              if (checkbox.checked) selectedIds.add(itemId);
              else selectedIds.delete(itemId);
              rowEl.setAttribute('data-selected', checkbox.checked ? 'true' : 'false');
              syncMergeBar();
            },
          })
        : null;

    const idxBadge = pill('#1 下一条发送', 'info', 'rc-codex-q-badge');
    const mediaBadge = pill('', 'neutral', 'rc-codex-q-badge rc-codex-q-media rc-hidden');
    const rowEl = el(
      'div',
      {
        className: 'rc-codex-queue-item',
        'data-queue-id': itemId,
        'data-head': 'false',
        'data-selected': selectedIds.has(itemId) ? 'true' : 'false',
      },
      div(
        'rc-codex-q-item-top',
        div('rc-codex-q-item-meta', checkbox, idxBadge, mediaBadge),
        stepperEl
      ),
      editor,
      attachments ? strip : null,
      div(
        'rc-codex-q-item-foot',
        delBtn,
        div('rc-codex-q-item-acts', saveBtn, startBtn)
      )
    );
    return { itemId, rowEl, checkbox, idxBadge, mediaBadge, stepperEl, upBtn, downBtn, startBtn, saveBtn, delBtn, editor, syncDirty, renderAttachments };
  };

  const reconcileRows = () => {
    if (closed) return;
    const activeEl = doc.activeElement || null;

    if (currentItems.length === 0) {
      for (const entry of rowById.values()) {
        if (entry.rowEl.parentNode === listEl) listEl.removeChild(entry.rowEl);
      }
      rowById.clear();
      draftById.clear();
      selectedIds.clear();
      syncMergeBar();
      if (!emptyEl) emptyEl = el('div', { className: 'rc-empty', text: emptyText });
      if (emptyEl.parentNode !== listEl) listEl.appendChild(emptyEl);
      return;
    }

    if (emptyEl && emptyEl.parentNode === listEl) {
      listEl.removeChild(emptyEl);
    }

    const nextIdSet = new Set(currentItems.map((it, i) => getItemId(it, i)));
    let focusedRemoved = false;
    for (const [id, entry] of Array.from(rowById.entries())) {
      if (!nextIdSet.has(id)) {
        if (activeEl && (activeEl === entry.editor || entry.rowEl.contains(activeEl))) {
          focusedRemoved = true;
        }
        if (entry.rowEl.parentNode === listEl) listEl.removeChild(entry.rowEl);
        rowById.delete(id);
        draftById.delete(id);
        selectedIds.delete(id);
      }
    }
    for (const sid of Array.from(selectedIds)) {
      if (!nextIdSet.has(sid)) selectedIds.delete(sid);
    }
    if (focusedRemoved && !busyOp) {
      setStatus('当前编辑的队列消息已被发出或移除');
    }

    const total = currentItems.length;
    const desiredRows = [];
    for (let idx = 0; idx < total; idx += 1) {
      const item = currentItems[idx];
      const itemId = getItemId(item, idx);
      let entry = rowById.get(itemId);
      if (!entry) {
        entry = createRowEntry(itemId, item);
        rowById.set(itemId, entry);
      }

      entry.rowEl.setAttribute('data-head', idx === 0 ? 'true' : 'false');
      entry.idxBadge.textContent = idx === 0 ? '#1 下一条发送' : `#${idx + 1} 排队中`;
      entry.idxBadge.setAttribute('data-tone', idx === 0 ? 'accent' : 'neutral');

      entry.renderAttachments(item);
      const { count, files } = queueContent(item);
      const mediaCount = count + files.length;
      if (mediaCount > 0) {
        entry.mediaBadge.textContent = [count && '图片 ×' + count, files.length && '文件 ×' + files.length].filter(Boolean).join(' · ');
        setHidden(entry.mediaBadge, false);
      } else {
        setHidden(entry.mediaBadge, true);
      }

      if (entry.stepperEl) setHidden(entry.stepperEl, total < 2 || !canWrite);
      if (entry.upBtn) entry.upBtn.disabled = !canWrite || busyOp || idx === 0;
      if (entry.downBtn) entry.downBtn.disabled = !canWrite || busyOp || idx === total - 1;
      if (entry.startBtn) {
        const steer = currentIsBusy && typeof onSteerItem === 'function';
        const showStart = canWrite && (steer || (typeof onStartItem === 'function' && (allowStartWhileBusy || !currentIsBusy)));
        entry.startBtn.textContent = steer ? '立即引导' : startLabel;
        entry.startBtn.classList.toggle('is-primary', steer);
        setHidden(entry.startBtn, !showStart);
        entry.startBtn.disabled = !showStart || busyOp;
      }
      if (entry.checkbox) {
        const showCheck = canMergeMode();
        setHidden(entry.checkbox, !showCheck);
        entry.checkbox.disabled = !canWrite || busyOp;
        const checked = showCheck && selectedIds.has(itemId);
        entry.checkbox.checked = checked;
        entry.rowEl.setAttribute('data-selected', checked ? 'true' : 'false');
      }
      entry.saveBtn.disabled = !canWrite || busyOp;
      entry.delBtn.disabled = !canWrite || busyOp;
      entry.editor.disabled = !canWrite || busyOp;

      const isEditingThis = activeEl === entry.editor || draftById.has(itemId);
      if (!isEditingThis) {
        const serverText = extractQueueItemText(item);
        if (entry.editor.value !== serverText) entry.editor.value = serverText;
      }
      entry.syncDirty();
      desiredRows.push(entry.rowEl);
    }

    // Reorder/insert without detaching the currently focused row so mobile keyboard & cursor never drop
    for (let i = 0; i < desiredRows.length; i += 1) {
      const want = desiredRows[i];
      const curAtSlot = listEl.children[i] || null;
      if (curAtSlot === want) continue;
      if (!want.parentNode) {
        listEl.insertBefore(want, curAtSlot);
      } else if (curAtSlot && activeEl && (activeEl === want || want.contains(activeEl))) {
        // Move non-focused preceding node after `want` instead of moving focused `want`
        listEl.insertBefore(curAtSlot, want.nextSibling);
      } else {
        listEl.insertBefore(want, curAtSlot);
      }
    }
    syncMergeBar();
  };

  reconcileRows();

  const card = el(
    'div',
    {
      className: 'rc-modal-card rc-codex-queue-modal',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': dialogLabel,
      onClick: (ev) => {
        downInsideCard = false;
        ev?.stopPropagation?.();
      },
    },
    div(
      'rc-codex-q-head',
      div(
        'rc-codex-q-head-info',
        div('rc-codex-q-head-title-row', el('strong', { className: 'rc-codex-q-modal-title', text: '待发队列管理' }), countPillEl),
        threadTitle ? div('rc-codex-q-sub', threadTitle) : null
      ),
      btn('rc-codex-q-close', '×', close, { 'aria-label': '关闭' })
    ),
    mergeBarEl,
    statusEl,
    listEl
  );

  const markDownOrigin = (ev) => {
    downInsideCard = ev.target !== backdrop;
  };
  const backdrop = el(
    'div',
    {
      className: 'rc-modal-backdrop',
      onPointerdown: markDownOrigin,
      onMousedown: markDownOrigin,
      onTouchstart: markDownOrigin,
      onClick: (ev) => {
        if (ev.target === backdrop && !downInsideCard) close();
        downInsideCard = false;
      },
    },
    card
  );

  doc.addEventListener('keydown', onKeyDown, true);
  doc.body.appendChild(backdrop);

  return {
    close,
    updateItems(nextItems, opts = null) {
      if (closed) return;
      const normalized = Array.isArray(nextItems) ? nextItems.map((x) => ({ ...x })) : [];
      const nextBusy = opts && typeof opts.isBusy === 'boolean' ? opts.isBusy : currentIsBusy;
      if (busyOp) {
        if (!ignoreEmptyDuringOp || normalized.length > 0) {
          pendingExternalUpdate = { items: normalized, isBusy: nextBusy };
        }
        return;
      }
      const nextSig = computeSig(normalized);
      if (nextSig === lastSig && nextBusy === currentIsBusy) return;
      currentItems = normalized;
      currentIsBusy = nextBusy;
      lastSig = nextSig;
      reconcileRows();
    },
  };
}
