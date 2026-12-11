/**
 * AGY Studio Remote PWA — New Chat Modal, Mobile History, Opus Gate Actions, Drafts & Slash Bar
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import { activateFocusTrap, appendNodes, clearNode, el, releaseFocusTrap } from './ui-helpers.mjs';

export function syncTurboConfirmBar(labelEl, checkboxEl, textEl, { writable = false, needTurboConfirm = false, confirmed = false, busy = false } = {}) {
  if (!labelEl || !checkboxEl) return;
  const active = Boolean(writable && needTurboConfirm);
  checkboxEl.checked = Boolean(active && confirmed);
  checkboxEl.disabled = Boolean(busy);
  if (!active) {
    labelEl.classList.add('rc-hidden');
    labelEl.setAttribute('data-confirmed', 'false');
    return;
  }
  labelEl.classList.remove('rc-hidden');
  labelEl.setAttribute('data-confirmed', confirmed ? 'true' : 'false');
  if (textEl) {
    textEl.textContent = confirmed
      ? 'TURBO 本会话已确认（点击可撤销）'
      : 'TURBO 模式：勾选允许本会话直接执行本机操作';
  }
}

const newChatModalDom = new WeakMap();

export function renderNewChatModal(
  container,
  {
    open = false,
    projects = [],
    selectedProjectId = '',
    promptText = '',
    busy = false,
    errorText = '',
    needTurboConfirm = false,
    turboConfirmed = false,
    online = false,
    onProjectChange = null,
    onPromptChange = null,
    onTurboChange = null,
    onSubmit = null,
    onClose = null,
  } = {}
) {
  if (!container) return;
  if (!open) {
    if (newChatModalDom.has(container) || container.childNodes.length > 0) {
      clearNode(container);
      newChatModalDom.delete(container);
    }
    container.classList.add('rc-hidden');
    releaseFocusTrap(container);
    return;
  }
  const prevActiveEl = container.ownerDocument?.activeElement || null;
  container.classList.remove('rc-hidden');

  let dom = newChatModalDom.get(container);
  if (!dom || !dom.backdrop || dom.backdrop.parentNode !== container) {
    const handlers = {
      busy: false,
      onProjectChange: null,
      onPromptChange: null,
      onTurboChange: null,
      onSubmit: null,
      onClose: null,
    };

    const selectEl = el('select', {
      className: 'rc-select',
      onChange: (ev) => handlers.onProjectChange?.(ev.target.value),
    });

    const textareaEl = el('textarea', {
      className: 'rc-modal-textarea',
      rows: '4',
      placeholder: '输入首条指令，直接启动新会话…',
      onInput: (ev) => handlers.onPromptChange?.(ev.target.value),
    });
    textareaEl.addEventListener('keydown', (ev) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
        ev.preventDefault();
        handlers.onSubmit?.();
      }
    });

    const turboCheckbox = el('input', {
      type: 'checkbox',
      onChange: (ev) => handlers.onTurboChange?.(Boolean(ev.target.checked)),
    });
    const turboText = el('span');
    const turboRow = el('label', { className: 'rc-turbo-inline rc-hidden' }, turboCheckbox, turboText);

    const errorEl = el('div', { className: 'rc-action-banner rc-hidden', 'data-tone': 'danger' });

    const closeBtn = el('button', {
      type: 'button',
      className: 'rc-btn is-sm is-ghost',
      text: '关闭',
      onClick: () => handlers.onClose?.(),
    });
    const cancelBtn = el('button', {
      type: 'button',
      className: 'rc-btn is-sm',
      text: '取消',
      onClick: () => handlers.onClose?.(),
    });
    const submitBtn = el('button', {
      type: 'button',
      className: 'rc-btn is-sm is-primary rc-new-chat-submit',
      text: '开始对话',
      onClick: () => handlers.onSubmit?.(),
    });

    const card = el(
      'div',
      {
        className: 'rc-modal-card',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': '新建会话',
        onClick: (ev) => ev?.stopPropagation?.(),
      },
      el('div', { className: 'rc-model-pop-head' }, el('strong', { text: '新建会话' }), closeBtn),
      el('div', { className: 'rc-modal-field' }, el('label', { className: 'rc-modal-label', text: '所属项目' }), selectEl),
      el('div', { className: 'rc-modal-field' }, el('label', { className: 'rc-modal-label', text: '首条指令' }), textareaEl),
      turboRow,
      errorEl,
      el('div', { className: 'rc-modal-actions' }, cancelBtn, submitBtn)
    );

    const backdrop = el(
      'div',
      {
        className: 'rc-modal-backdrop',
        onClick: () => {
          if (!handlers.busy) handlers.onClose?.();
        },
      },
      card
    );

    clearNode(container);
    appendNodes(container, backdrop);
    dom = {
      handlers,
      backdrop,
      card,
      selectEl,
      textareaEl,
      turboRow,
      turboCheckbox,
      turboText,
      errorEl,
      closeBtn,
      cancelBtn,
      submitBtn,
      projectsSig: null,
    };
    newChatModalDom.set(container, dom);
  }

  dom.handlers.busy = Boolean(busy);
  dom.handlers.onProjectChange = onProjectChange;
  dom.handlers.onPromptChange = onPromptChange;
  dom.handlers.onTurboChange = onTurboChange;
  dom.handlers.onSubmit = onSubmit;
  dom.handlers.onClose = onClose;

  const doc = container.ownerDocument;
  const activeEl = doc?.activeElement || null;

  const projectList = Array.isArray(projects) ? projects : [];
  const projectsSig = projectList
    .map((p) => `${String(p?.id || '')}\u0000${String(p?.name || p?.shortPath || p?.id || 'Project')}`)
    .join('\u0001');
  if (dom.projectsSig !== projectsSig && activeEl !== dom.selectEl) {
    clearNode(dom.selectEl);
    appendNodes(
      dom.selectEl,
      el('option', { value: '', text: '默认独立会话（不绑定项目）' }),
      ...projectList.map((p) =>
        el('option', {
          value: String(p.id || ''),
          text: p.name || p.shortPath || p.id || 'Project',
        })
      )
    );
    dom.projectsSig = projectsSig;
  }
  const nextProjectId = String(selectedProjectId || '');
  dom.selectEl.disabled = Boolean(busy);
  if (dom.selectEl.value !== nextProjectId && activeEl !== dom.selectEl) {
    dom.selectEl.value = nextProjectId;
  }

  const nextPrompt = String(promptText || '');
  dom.textareaEl.disabled = Boolean(busy);
  if (dom.textareaEl.value !== nextPrompt && (activeEl !== dom.textareaEl || nextPrompt === '')) {
    dom.textareaEl.value = nextPrompt;
  }

  dom.turboRow.classList.toggle('rc-hidden', !needTurboConfirm);
  dom.turboRow.setAttribute('data-confirmed', turboConfirmed ? 'true' : 'false');
  dom.turboCheckbox.checked = Boolean(needTurboConfirm && turboConfirmed);
  dom.turboCheckbox.disabled = Boolean(busy);
  const nextTurboText = turboConfirmed
    ? 'TURBO 新会话已确认'
    : 'TURBO 模式：勾选允许新会话直接执行本机操作';
  if (dom.turboText.textContent !== nextTurboText) {
    dom.turboText.textContent = nextTurboText;
  }

  const nextError = String(errorText || '');
  dom.errorEl.classList.toggle('rc-hidden', !nextError);
  if (dom.errorEl.textContent !== nextError) {
    dom.errorEl.textContent = nextError;
  }

  const submitDisabled =
    !online || busy || !nextPrompt.trim() || (needTurboConfirm && !turboConfirmed);
  dom.closeBtn.disabled = Boolean(busy);
  dom.cancelBtn.disabled = Boolean(busy);
  dom.submitBtn.disabled = submitDisabled;
  const nextSubmitText = busy ? '创建中…' : '开始对话';
  if (dom.submitBtn.textContent !== nextSubmitText) {
    dom.submitBtn.textContent = nextSubmitText;
  }
  activateFocusTrap(container, dom.card, prevActiveEl);
}

const WRITE_ERROR_MAP = {
  forbidden_role_observe: '当前设备为只读角色 (observe)，无法执行远程写操作',
  host_not_attached: 'Antigravity 桌面宿主未连接，无法执行写操作',
  host_offline: 'Antigravity 桌面宿主未连接，无法执行写操作',
  turbo_write_confirmation_required: '本机处于 TURBO 或未知权限模式，请先勾选高危确认框后再发送',
  waiting_step_mismatch: '目标审批步骤已变化或已失效，已自动刷新最新状态',
  write_rate_limited: '写操作过于频繁，请稍后再试',
  too_many_concurrent_writes: '并发写请求过多，请等待当前操作完成',
  idempotency_key_conflict: '请求幂等键冲突，已重置请求标识，请重新确认后发送',
  outcome_unknown: '远端执行结果未知（请求超时或连接中断），已自动刷新会话状态，请确认是否已生效后再决定是否重发',
  cascade_write_busy: '桌面端或另一请求正在操作该会话，请稍后再试',
  resume_state_changed: '会话状态已更新，当前无需续跑，已自动刷新状态',
  compact_requires_active_pane: '请先在桌面端激活对应会话窗口，或使用发送框触发压缩',
  compact_rejected_or_busy: '当前会话正在运行或等待审批，请稍后再压缩上下文',
  compact_unavailable: '当前宿主版本暂不支持远程触发 /compact',
  artifact_not_found: '未找到对应的文档 Artifact',
  sensitive_file_blocked: '该文件属于敏感凭据/环境变量，已按安全策略禁止查看',
  not_a_git_repo: '当前目录不是 Git 仓库',
  project_not_authorized: '该项目目录未在桌面端授权列表中',
  create_not_supported: '当前宿主版本暂不支持远程新建会话，请重启桌面端后重试',
  project_not_found: '未找到目标项目，请刷新后重试',
  model_not_found: '未找到目标模型选项，已保持当前模型',
  invalid_model: '未找到目标模型选项，已保持当前模型',
  unsupported_media_mime: '仅支持 PNG / JPEG / WebP / GIF 格式图片',
  media_payload_too_large: '图片附件体积过大，请减少张数或换小尺寸截图',
  image_too_large: '图片附件体积过大，请减少张数或换小尺寸截图',
  too_many_media_items: '单次最多附带 4 张图片',
  annotate_not_supported: '当前桌面宿主暂不支持远程修改会话属性，请重启桌面端后重试',
  invalid_title: '会话标题不能为空',
};

export function formatWriteError(err) {
  const code = String(err?.code || err?.message || '操作失败');
  return WRITE_ERROR_MAP[code] || code;
}

export function createNewChatController({
  state,
  getRefs,
  getWsClient,
  canSteer,
  isTurboPreset,
  createIdempotencyKey,
  uuidRe,
  setActionNotice,
  selectConversation,
  refreshAllData,
  onRequestClose,
  onCreatedWithTurbo = null,
}) {
  function render() {
    const refs = getRefs();
    if (!refs?.newChatModal) return;
    const online = Boolean(state.hostAttached && state.wsStatus === 'connected');
    renderNewChatModal(refs.newChatModal, {
      open: state.newChatOpen && canSteer(),
      projects: state.studioOverview?.projects || [],
      selectedProjectId: state.newChatProjectId,
      promptText: state.newChatPrompt,
      busy: state.newChatBusy,
      errorText: state.newChatError,
      needTurboConfirm: isTurboPreset(state.globalPreset),
      turboConfirmed: state.newChatTurboConfirmed,
      online,
      onProjectChange: (pid) => {
        state.newChatProjectId = pid;
      },
      onPromptChange: (txt) => {
        state.newChatPrompt = txt;
        state.newChatError = '';
        const btn = refs.newChatModal.querySelector('.rc-new-chat-submit');
        if (btn) {
          const isOnline = Boolean(state.hostAttached && state.wsStatus === 'connected');
          btn.disabled =
            !isOnline ||
            state.newChatBusy ||
            !String(txt || '').trim() ||
            (isTurboPreset(state.globalPreset) && !state.newChatTurboConfirmed);
        }
      },
      onTurboChange: (checked) => {
        state.newChatTurboConfirmed = checked;
        render();
      },
      onSubmit: submit,
      onClose: () => {
        if (state.newChatBusy) return;
        if (typeof onRequestClose === 'function') {
          onRequestClose();
          return;
        }
        state.newChatOpen = false;
        state.newChatError = '';
        render();
      },
    });
  }

  async function submit() {
    const wsClient = getWsClient();
    if (!wsClient || !canSteer() || state.newChatBusy) return;
    const text = String(state.newChatPrompt || '').trim();
    if (!text) return;
    const needTurbo = isTurboPreset(state.globalPreset);
    if (needTurbo && !state.newChatTurboConfirmed) return;
    state.newChatBusy = true;
    state.newChatError = '';
    render();
    try {
      const usedTurbo = Boolean(needTurbo && state.newChatTurboConfirmed);
      const res = await wsClient.createConversation({
        projectId: state.newChatProjectId || '',
        text,
        idempotencyKey: createIdempotencyKey(),
        turboWriteConfirmed: usedTurbo,
      });
      state.newChatOpen = false;
      state.newChatPrompt = '';
      state.newChatTurboConfirmed = Boolean(state.newChatTurboDefault);
      setActionNotice('新会话已启动');
      const hasNewCid = Boolean(res?.cascadeId && uuidRe.test(res.cascadeId));
      if (hasNewCid) {
        if (usedTurbo) onCreatedWithTurbo?.(res.cascadeId);
        selectConversation(res.cascadeId);
      } else {
        onRequestClose?.({ alreadyClosed: true });
      }
      refreshAllData();
    } catch (err) {
      state.newChatError = formatWriteError(err);
    } finally {
      state.newChatBusy = false;
      render();
    }
  }

  return { render, submit };
}

export function createMobileHistoryController({
  state,
  getLayoutMode,
  hasOpenModal = null,
  onNavigateToList,
  onNavigateToDetail,
  onCloseOverlays,
  onCloseModal,
}) {
  let bound = false;
  let suppressNextPop = '';
  let pendingReplaceDetailCid = '';
  let suppressTimer = null;

  const isMobile = () => getLayoutMode() === 'mobile';
  const hasHistory = () => typeof window !== 'undefined' && window.history && typeof window.history.pushState === 'function';

  function clearSuppressPop() {
    suppressNextPop = '';
    pendingReplaceDetailCid = '';
    if (suppressTimer) {
      clearTimeout(suppressTimer);
      suppressTimer = null;
    }
  }

  function armSuppressPop(kind, replaceDetailCid = '') {
    clearSuppressPop();
    suppressNextPop = kind;
    pendingReplaceDetailCid = replaceDetailCid;
    suppressTimer = setTimeout(() => {
      suppressTimer = null;
      suppressNextPop = '';
      pendingReplaceDetailCid = '';
    }, 500);
  }

  function ensureBaseState() {
    if (!hasHistory()) return;
    try {
      const cur = window.history.state;
      if (!cur || !cur.rcView) {
        window.history.replaceState({ rcView: 'list' }, '');
      }
    } catch {}
  }

  function enterDetail(cid) {
    if (!isMobile() || !hasHistory() || !cid) return;
    try {
      ensureBaseState();
      const cur = window.history.state;
      if (cur && cur.rcView === 'modal') {
        if (cur.fromView === 'detail') {
          armSuppressPop('modal-to-detail', cid);
          window.history.back();
        } else {
          window.history.replaceState({ rcView: 'detail', cid }, '');
        }
      } else if (cur && cur.rcView === 'detail') {
        window.history.replaceState({ rcView: 'detail', cid }, '');
      } else {
        window.history.pushState({ rcView: 'detail', cid }, '');
      }
    } catch {}
  }

  function leaveDetail() {
    onNavigateToList?.();
    if (isMobile() && hasHistory() && window.history.state?.rcView === 'detail') {
      armSuppressPop('detail');
      try {
        window.history.back();
      } catch {
        clearSuppressPop();
      }
    }
  }

  function enterModal() {
    if (!isMobile() || !hasHistory()) return;
    try {
      ensureBaseState();
      if (window.history.state?.rcView !== 'modal') {
        window.history.pushState(
          { rcView: 'modal', fromView: state.mobileView || 'list', cid: state.selectedId || '' },
          ''
        );
      }
    } catch {}
  }

  function leaveModal({ alreadyClosed = false } = {}) {
    if (!alreadyClosed) onCloseModal?.();
    if (isMobile() && hasHistory() && window.history.state?.rcView === 'modal') {
      armSuppressPop('modal');
      try {
        window.history.back();
      } catch {
        clearSuppressPop();
      }
    }
  }

  function handlePopState(ev) {
    if (suppressNextPop) {
      const cidToReplace = pendingReplaceDetailCid;
      clearSuppressPop();
      if (cidToReplace && hasHistory()) {
        try {
          window.history.replaceState({ rcView: 'detail', cid: cidToReplace }, '');
        } catch {}
      }
      return;
    }
    if (!isMobile()) return;
    const nextState = ev?.state || {};
    const hadOverlay = Boolean(state.modelPopoverOpen || state.contextPopoverOpen || state.moreMenuOpen || state.inboxOpen);

    if (hadOverlay) {
      onCloseOverlays?.();
      if (state.mobileView === 'detail' && state.selectedId && nextState.rcView !== 'detail') {
        try {
          window.history.pushState({ rcView: 'detail', cid: state.selectedId }, '');
        } catch {}
      }
      return;
    }

    const modalOpen =
      typeof hasOpenModal === 'function'
        ? Boolean(hasOpenModal())
        : Boolean(state.viewer?.open || state.newChatOpen || (typeof document !== 'undefined' && document.getElementById('project-modal')));
    if (modalOpen && nextState.rcView !== 'modal') {
      onCloseModal?.();
      return;
    }

    if (nextState.rcView === 'detail' && nextState.cid) {
      onNavigateToDetail?.(nextState.cid);
      return;
    }

    if (state.mobileView === 'detail') {
      onNavigateToList?.();
    }
  }

  function bind() {
    if (bound || typeof window === 'undefined') return;
    bound = true;
    ensureBaseState();
    window.addEventListener('popstate', handlePopState);
  }

  return {
    bind,
    enterDetail,
    leaveDetail,
    enterModal,
    leaveModal,
    handlePopState,
    closeOverlays: () => onCloseOverlays?.(),
    closeModal: () => onCloseModal?.(),
    navigateToList: () => onNavigateToList?.(),
  };
}

export function createOpusGateActions({
  state,
  getWsClient,
  canSteer,
  requiresTurboAck,
  createIdempotencyKey,
  buildPrompt,
  setActionNotice,
  syncComposerControls,
  refreshStudioOverview,
  refreshAllData,
}) {
  async function dismiss(prop) {
    const wsClient = getWsClient();
    if (!wsClient || !state.selectedId || !canSteer() || state.opusDismissBusy || !prop?.id) return;
    const targetCid = state.selectedId;
    state.opusDismissBusy = true;
    state.actionError = '';
    state.actionNotice = '';
    syncComposerControls();
    try {
      await wsClient.dismissOpusProposal(targetCid, prop.id, { ts: prop.ts });
      if (state.selectedId === targetCid) setActionNotice('已忽略 Opus Gate 检查点建议');
      refreshStudioOverview(targetCid);
    } catch (err) {
      if (state.selectedId === targetCid) state.actionError = formatWriteError(err);
    } finally {
      state.opusDismissBusy = false;
      syncComposerControls();
    }
  }

  async function triggerReview(prop, reviewerModel = 'opus') {
    const wsClient = getWsClient();
    if (!wsClient || !state.selectedId || !canSteer() || state.opusDismissBusy || !prop?.id) return;
    const targetCid = state.selectedId;
    const needTurbo = requiresTurboAck(state.globalPreset);
    const confirmed = Boolean(needTurbo && state.turboWriteConfirmed);
    if (needTurbo && !confirmed) {
      state.actionError = '请先勾选 TURBO / 未知权限高危确认框后再发起审查';
      state.actionNotice = '';
      syncComposerControls();
      return;
    }
    state.opusDismissBusy = true;
    state.actionError = '';
    state.actionNotice = '';
    syncComposerControls();
    try {
      const targetModel = String(reviewerModel || '').trim().toLowerCase() === 'codex' ? 'codex' : 'opus';
      const prompt = buildPrompt(prop, targetModel);
      await wsClient.sendMessage(targetCid, prompt, {
        turboWriteConfirmed: confirmed,
        idempotencyKey: createIdempotencyKey(),
      });
      await wsClient.dismissOpusProposal(targetCid, prop.id, { ts: prop.ts }).catch(() => {});
      if (state.selectedId === targetCid) {
        setActionNotice(targetModel === 'codex' ? '已发起 Codex 审查' : '已发起 Opus High 审查');
      }
      refreshAllData();
    } catch (err) {
      if (state.selectedId === targetCid) state.actionError = formatWriteError(err);
    } finally {
      state.opusDismissBusy = false;
      syncComposerControls();
    }
  }

  return { dismiss, triggerReview };
}

const DRAFTS_STORAGE_KEY = 'agy_remote_drafts_v1';
const MAX_SAVED_DRAFTS = 30;
const MAX_DRAFT_CHARS = 8000;
const SLASH_COMMANDS = [
  { cmd: '/compact', desc: '压缩上下文', trailingSpace: false },
  { cmd: '/plan', desc: '先规划方案', trailingSpace: true },
  { cmd: '/goal', desc: '持续执行到底', trailingSpace: true },
  { cmd: '/grill-me', desc: '交互式对齐需求', trailingSpace: true },
  { cmd: '/boost', desc: '深度分析与验证', trailingSpace: true },
  { cmd: '/teamwork', desc: '多智能体协作', trailingSpace: true },
];

function readDraftStore() {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return {};
    const raw = window.localStorage.getItem(DRAFTS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function loadConversationDraft(cascadeId) {
  if (!cascadeId) return '';
  const store = readDraftStore();
  const entry = store[cascadeId];
  return typeof entry?.text === 'string' ? entry.text : '';
}

export function saveConversationDraft(cascadeId, text) {
  if (!cascadeId) return;
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    const store = readDraftStore();
    const clean = String(text || '');
    if (!clean.trim()) {
      if (!(cascadeId in store)) return;
      delete store[cascadeId];
    } else {
      store[cascadeId] = {
        text: clean.slice(0, MAX_DRAFT_CHARS),
        ts: Date.now(),
      };
      const entries = Object.entries(store);
      if (entries.length > MAX_SAVED_DRAFTS) {
        entries.sort((a, b) => Number(b[1]?.ts || 0) - Number(a[1]?.ts || 0));
        const pruned = Object.fromEntries(entries.slice(0, MAX_SAVED_DRAFTS));
        window.localStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(pruned));
        return;
      }
    }
    window.localStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(store));
  } catch {}
}

export function renderSlashCommandBar(
  container,
  { draftText = '', slashCommands = null, writable = false, online = false, onPick = null } = {}
) {
  if (!container) return;
  const raw = String(draftText || '');
  const show = Boolean(writable && online && raw.startsWith('/') && !raw.includes('\n') && !/\s/.test(raw) && raw.length <= 48);
  if (!show) {
    if (!container.classList.contains('rc-hidden')) {
      clearNode(container);
      container.classList.add('rc-hidden');
    }
    return;
  }
  const source =
    Array.isArray(slashCommands) && slashCommands.length > 0 ? slashCommands : SLASH_COMMANDS;
  const needle = raw.trim().toLowerCase();
  const needleBare = needle.slice(1);
  const matches = source
    .filter((item) => {
      if (!item) return false;
      const cmd = String(item.cmd || (item.name ? `/${item.name}` : '')).toLowerCase();
      if (!cmd || cmd === needle) return false;
      if (!needleBare) return true;
      const desc = String(item.desc || '').toLowerCase();
      return cmd.startsWith(needle) || cmd.includes(needleBare) || desc.includes(needleBare);
    })
    .slice(0, 16);
  if (matches.length === 0) {
    clearNode(container);
    container.classList.add('rc-hidden');
    return;
  }
  clearNode(container);
  container.classList.remove('rc-hidden');
  for (const item of matches) {
    const cmdText = String(item.cmd || `/${item.name}`);
    const kindLabel = item.kind === 'skill' ? '技能' : '';
    container.appendChild(
      el(
        'button',
        {
          type: 'button',
          className: 'rc-slash-chip',
          onClick: () => onPick?.(item.trailingSpace !== false ? `${cmdText} ` : cmdText),
        },
        el('span', { className: 'rc-slash-cmd', text: cmdText }),
        kindLabel ? el('span', { className: 'rc-slash-kind', text: kindLabel }) : null,
        el('span', { className: 'rc-slash-desc', text: String(item.desc || '') })
      )
    );
  }
}
