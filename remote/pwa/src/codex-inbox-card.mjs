import { appendHistory } from './inbox-history.mjs';
/**
 * AGY Studio Remote PWA — Codex Independent Inbox & Inline Request Card Renderer
 * Strict invariant: Pure-DOM (el/clearNode only), zero unsafe HTML sinks, zero inline style strings.
 */
import { isCodexQuestion } from './codex-store.mjs';
import { codexInboxFilter } from './inbox-filters.mjs';
import { btn, btnSm, clearNode, div, el, formatRelativeTime, pill, span } from './ui-helpers.mjs';

const isArr = Array.isArray, S = (v) => String(v ?? '').trim();

const INBOX_FILTERS = codexInboxFilter.options;
const DECISION_LABELS = { accept: { label: '仅本次允许', cls: 'is-primary' }, acceptForSession: { label: '本会话允许', cls: '' }, decline: { label: '拒绝', cls: 'is-danger' }, cancel: { label: '取消', cls: '' } };
const requestDrafts = new Map();

function getRequestDraft(reqKey, questions) {
  let rec = requestDrafts.get(reqKey);
  if (!rec || rec.qCount !== questions.length) {
    rec = { qCount: questions.length, byId: Object.create(null) };
    for (let i = 0; i < questions.length; i += 1) rec.byId[String(questions[i]?.id || `q_${i}`)] = { selectedLabel: '', writeIn: '', revealSecret: false };
    requestDrafts.set(reqKey, rec);
    if (requestDrafts.size > 48) requestDrafts.delete(requestDrafts.keys().next().value);
  }
  return rec;
}

const isPlanImplMethod = (method) => String(method || '') === 'item/plan/requestImplementation';
const isUserInputMethod = (method, item) => isCodexQuestion({ method, kind: item?.kind }) || isPlanImplMethod(method);

function formatAutoResolveHint(item) {
  if (String(item?.state || 'pending') !== 'pending') return '';
  const at = Number(item?.autoResolveAtMs || 0), dur = Number(item?.autoResolutionMs || 0);
  if (!(at > 0) && !(dur > 0)) return '';
  const remSec = at > 0 ? Math.max(0, Math.ceil((at - Date.now()) / 1000)) : Math.max(1, Math.ceil(dur / 1000));
  return remSec > 0 ? `约 ${remSec}s 后桌面自动关闭` : '桌面即将自动关闭';
}

function getRequestStatusBadge(item) {
  const st = String(item?.state || 'pending');
  if (st === 'answered') return { label: '已回答', tone: 'ok' };
  if (st === 'closed') return { label: '已关闭', tone: 'neutral' };
  if (isPlanImplMethod(item?.method) && st === 'pending') return { label: '确认计划', tone: 'info' };
  if (isUserInputMethod(item?.method, item)) return item?.isBlocking === false || String(item?.method || '').includes('asyncQuestion') ? { label: '可补充回答', tone: 'info' } : { label: '等待你回答', tone: 'danger' };
  return { label: '待审批', tone: 'warn' };
}

function formatPermissionsSummary(perms) {
  if (!perms || typeof perms !== 'object') return '申请额外运行权限';
  const parts = [], fs = perms.fileSystem;
  if (fs && typeof fs === 'object') {
    if (isArr(fs.read) && fs.read.length) parts.push(`读取: ${fs.read.join(', ')}`);
    if (isArr(fs.write) && fs.write.length) parts.push(`写入: ${fs.write.join(', ')}`);
    if (isArr(fs.entries) && fs.entries.length) parts.push(`目录规则: ${fs.entries.length} 项`);
  }
  if (perms.network?.enabled) parts.push('网络访问: 允许');
  return parts.length ? parts.join(' · ') : JSON.stringify(perms);
}

const formatCommandText = (cmd) => (isArr(cmd) ? cmd.join(' ') : S(cmd));

function renderDecisionButton(decision, { dis, busy, onChoose }) {
  if (typeof decision === 'string') {
    const meta = DECISION_LABELS[decision] || { label: decision, cls: '' };
    return btnSm(meta.cls, busy && decision === 'accept' ? '处理中…' : meta.label, () => onChoose(decision), { disabled: dis });
  }
  if (decision && typeof decision === 'object') {
    return btnSm('', decision.acceptWithExecpolicyAmendment ? '允许并记住命令策略' : decision.applyNetworkPolicyAmendment ? '应用网络策略' : '允许', () => onChoose(decision), { disabled: dis });
  }
  return null;
}

function renderUserInputForm(item, { dis, busy, canWrite, state, onSubmitAnswer }) {
  const questions = isArr(item?.questions) && item.questions.length ? item.questions : isArr(item?.options) && item.options.length ? [{ id: String(item.optionId || item.questionId || 'choice'), header: item.header || '选项选择', question: item.question || item.prompt || item.title || item.summary || '请选择一项', options: item.options, isOther: Boolean(item.isOther), otherPlaceholder: item.otherPlaceholder }] : [];
  if (!questions.length) return div('rc-inbox-card-summary', item?.summary || '等待用户输入');
  const reqKey = String(item?.id || item?.requestId || `${item?.threadId || 't'}:${item?.itemId || 'i'}`), draft = getRequestDraft(reqKey, questions);
  const qVal = (qid) => { const e = draft.byId[qid]; return e ? (S(e.writeIn) || S(e.selectedLabel)) : ''; };
  const hasAny = () => questions.some((q, idx) => Boolean(qVal(String(q?.id || `q_${idx}`))));
  const buildAnswers = () => { const out = {}; questions.forEach((q, i) => { const qid = String(q?.id || `q_${i}`), v = qVal(qid); if (v) out[qid] = { answers: [v] }; }); return out; };
  const isPlanImpl = isPlanImplMethod(item?.method);
  const getSubmitLabel = () => {
    if (busy) return '提交中…';
    if (!isPlanImpl) return '提交回答';
    const hasWriteIn = questions.some((q, idx) => Boolean(S(draft.byId[String(q?.id || `q_${idx}`)]?.writeIn)));
    if (hasWriteIn) return '发送修改意见';
    const hasImplement = questions.some((q, idx) => S(draft.byId[String(q?.id || `q_${idx}`)]?.selectedLabel) === '是，实施此计划');
    return hasImplement ? '开始实施' : '确认提交';
  };
  const submitBtn = btnSm('is-primary', getSubmitLabel(), () => { if (!dis && hasAny()) onSubmitAnswer?.(item, buildAnswers()); }, { disabled: dis || !hasAny() });
  const updateUi = () => { submitBtn.disabled = dis || !hasAny(); submitBtn.textContent = getSubmitLabel(); };
  const isAsyncQ = String(item?.method || '').includes('asyncQuestion') || item?.isBlocking === false;
  const qBlocks = questions.map((q, qIdx) => {
    const qid = String(q?.id || `q_${qIdx}`), entry = (draft.byId[qid] ||= { selectedLabel: '', writeIn: '', revealSecret: false }), opts = isArr(q?.options) ? q.options : [], isSecret = Boolean(q?.isSecret), optButtons = [];
    let writeInput = null;
    if (Boolean(q?.isOther) || !opts.length || ((isAsyncQ || isPlanImpl) && q?.isOther !== false)) {
      writeInput = el('input', {
        type: isSecret && !entry.revealSecret ? 'password' : 'text', className: 'rc-rename-input', placeholder: q?.otherPlaceholder || (isPlanImpl ? '否，告诉 Codex 应该如何调整计划…' : isSecret ? '输入敏感内容…' : '输入自填回答…'), value: entry.writeIn || '', disabled: dis,
        onInput: (ev) => { entry.writeIn = String(ev.target.value || ''); if (entry.writeIn.trim()) { entry.selectedLabel = ''; for (const b of optButtons) b.setAttribute('aria-pressed', 'false'); } updateUi(); },
      });
    }
    for (const opt of opts) {
      const optLabel = typeof opt === 'string' ? opt : String(opt?.label ?? opt?.title ?? opt?.name ?? opt?.value ?? ''), optDesc = typeof opt === 'object' && opt ? String(opt.description || '') : '';
      if (!optLabel) continue;
      const btnEl = btn('rc-codex-opt-btn', null, () => {
        if (dis) return;
        entry.selectedLabel = entry.selectedLabel === optLabel ? '' : optLabel;
        if (entry.selectedLabel) { entry.writeIn = ''; if (writeInput) writeInput.value = ''; }
        for (const b of optButtons) b.setAttribute('aria-pressed', b === btnEl && entry.selectedLabel === optLabel ? 'true' : 'false');
        updateUi();
      }, { 'aria-pressed': entry.selectedLabel === optLabel && !S(entry.writeIn) ? 'true' : 'false', disabled: dis }, el('strong', { text: optLabel }), optDesc ? span('rc-ov-muted', optDesc) : null);
      optButtons.push(btnEl);
    }
    let inputRow = writeInput;
    if (writeInput && isSecret) {
      const toggleBtn = btnSm('', entry.revealSecret ? '隐藏' : '显示', () => { entry.revealSecret = !entry.revealSecret; writeInput.type = entry.revealSecret ? 'text' : 'password'; toggleBtn.textContent = entry.revealSecret ? '隐藏' : '显示'; }, { disabled: dis });
      inputRow = div('rc-codex-secret-row', writeInput, toggleBtn);
    }
    return div('rc-codex-req-q', div('rc-inbox-card-top', q?.header ? span('rc-inbox-tag', String(q.header), { 'data-tone': 'info' }) : null, isSecret ? span('rc-inbox-tag', '敏感输入', { 'data-tone': 'warn' }) : null), div('rc-inbox-card-title', String(q?.question || q?.title || q?.text || q?.prompt || '')), optButtons.length ? div('rc-codex-opt-list', ...optButtons) : null, inputRow);
  });
  const footerEl = state === 'answered' ? div('rc-convo-meta', '该问题已完成提交并写回 Codex。') : state === 'closed' ? div('rc-convo-meta', '该请求已关闭或已取消，无法再提交。') : div('rc-inbox-card-actions', submitBtn, !canWrite ? span('rc-convo-meta', '只读模式 (observe)，仅协作/管理员可提交回答') : null);
  return div('rc-codex-req-form', ...qBlocks, footerEl);
}

function renderApprovalBody(item, { dis, busy, canWrite, state, onSubmitApproval }) {
  const method = String(item?.method || ''), details = [];
  if (method.includes('commandExecution')) { const cmdStr = formatCommandText(item?.command); if (cmdStr) details.push(el('pre', { className: 'rc-pre', text: cmdStr })); }
  else if (method.includes('fileChange')) { if (item?.grantRoot) details.push(div('rc-mono rc-ov-muted', `授权根目录: ${item.grantRoot}`)); }
  else if (method.includes('permissions')) details.push(div('rc-inbox-card-summary', formatPermissionsSummary(item?.permissions)));
  else if (item?.summary) details.push(div('rc-inbox-card-summary', String(item.summary)));
  if (item?.cwd && (method.includes('commandExecution') || method.includes('permissions'))) details.push(div('rc-mono rc-ov-muted', `目录: ${item.cwd}`));
  if (item?.reason && /commandExecution|fileChange|permissions/.test(method)) details.push(div(method.includes('permissions') ? 'rc-convo-meta' : 'rc-inbox-card-summary', String(item.reason)));

  let actionsEl;
  if (state === 'answered') actionsEl = div('rc-convo-meta', '已完成审批回执。');
  else if (state === 'closed') actionsEl = div('rc-convo-meta', '该审批已关闭，操作已禁用。');
  else if (method.includes('permissions')) {
    const perms = item?.permissions || {};
    actionsEl = div('rc-inbox-card-actions', ...[['is-primary', busy ? '处理中…' : '本次批准(turn)', 'accept', 'turn', perms], ['', '本会话批准(session)', 'acceptForSession', 'session', perms], ['is-danger', '拒绝', 'decline', 'turn', {}]].map(([cls, text, decision, scope, permissions]) => btnSm(cls, text, () => onSubmitApproval?.(item, { decision, scope, permissions }), { disabled: dis })));
  } else {
    const decisions = isArr(item?.availableDecisions) && item.availableDecisions.length ? item.availableDecisions : ['accept', 'acceptForSession', 'decline', 'cancel'];
    actionsEl = div('rc-inbox-card-actions', ...decisions.map((d) => renderDecisionButton(d, { dis, busy, onChoose: (choice) => onSubmitApproval?.(item, choice) })));
  }
  if (state === 'pending' && !canWrite) details.push(div('rc-convo-meta', '只读模式 (observe)，无法执行审批操作'));
  return div('rc-codex-req-form', ...details, actionsEl);
}

export function renderCodexRequestCard(item, { canWrite = false, busy = false, compact = false, onSubmitAnswer = null, onSubmitApproval = null, onJumpToThread = null } = {}) {
  const state = String(item?.state || 'pending'), dis = !(state === 'pending' && canWrite) || busy, badge = getRequestStatusBadge(item), projectLabel = S(item?.projectName || item?.project), threadLabel = String(item?.threadTitle || item?.title || item?.threadId || 'Codex 会话');
  const topRow = div('rc-inbox-card-top', span('rc-inbox-kind-pill', badge.label, { 'data-tone': badge.tone }), span('rc-inbox-tag', 'Codex', { 'data-tone': 'info' }), projectLabel ? span('rc-inbox-tag', projectLabel) : null, item?.updatedAt || item?.createdAt ? span('rc-inbox-time', formatRelativeTime(item.updatedAt || item.createdAt)) : null);
  const autoHint = formatAutoResolveHint(item), bodyNode = isUserInputMethod(item?.method, item) ? renderUserInputForm(item, { dis, busy, canWrite, state, onSubmitAnswer }) : renderApprovalBody(item, { dis, busy, canWrite, state, onSubmitApproval });
  const jumpBtn = !compact && item?.threadId && typeof onJumpToThread === 'function' ? div('rc-inbox-card-actions', btn('rc-btn is-sm', '回到会话', () => onJumpToThread(item.threadId, item))) : null;
  return el('article', { className: compact ? 'rc-inbox-card is-compact' : 'rc-inbox-card', 'data-codex-req-id': String(item?.id || item?.requestId || ''), 'data-req-state': state }, topRow, div('rc-inbox-card-title', threadLabel), autoHint ? div('rc-convo-meta', autoHint) : null, bodyNode, jumpBtn);
}

export function renderCodexInboxListView(container, { inbox = null, history = null, canWrite = false, busyIds = {}, activeFilter = 'all', onSelectFilter = null, onSubmitAnswer = null, onSubmitApproval = null, onJumpToThread = null, onRefresh = null } = {}) {
  if (!container) return;
  clearNode(container);
  const items = isArr(inbox?.items) ? inbox.items.filter((it) => it && !(history?.ready && ['answered','closed'].includes(it.state))) : [];
  const past = history?.ready ? history.total : 0;
  const counts = { all: items.length + past, pending: 0, question: 0, approval: 0, handled: past };
  const filtered = [];
  for (const it of items) {
    const pending = it.state === 'pending';
    const kind = pending ? (isUserInputMethod(it?.method, it) ? 'question' : 'approval') : (it.state === 'answered' || it.state === 'closed' ? 'handled' : '');
    if (kind) counts[kind] += 1;
    if (pending) counts.pending += 1;
    if (activeFilter === 'all' || kind === activeFilter || (activeFilter === 'pending' && pending)) filtered.push(it);
  }
  const filterBar = el('div', { className: 'rc-inbox-filters', role: 'tablist' }, ...INBOX_FILTERS.map((f) => btn('rc-chip is-compact', `${f.label} (${counts[f.id] || 0})`, () => onSelectFilter?.(f.id), { role: 'tab', 'aria-pressed': activeFilter === f.id ? 'true' : 'false', 'aria-selected': activeFilter === f.id ? 'true' : 'false' })));
  const listWrap = div('rc-inbox-list');
  if (!filtered.length && !(history && (activeFilter === 'handled' || (activeFilter === 'all' && (past || history.loading))))) listWrap.appendChild(div('rc-empty rc-inbox-empty', div('rc-inbox-empty-text', '暂无待处理提问或审批')));
  else for (const item of filtered) { const reqKey = String(item.id || item.requestId || ''); listWrap.appendChild(renderCodexRequestCard(item, { canWrite, busy: Boolean(busyIds && reqKey && busyIds[reqKey]), compact: false, onSubmitAnswer, onSubmitApproval, onJumpToThread })); }
  appendHistory(listWrap, history, activeFilter, onJumpToThread);
  container.appendChild(el('section', { className: 'rc-inbox-inline', role: 'region', 'aria-label': 'Codex 收件箱' }, div('rc-inbox-head', div('rc-inbox-head-l', el('strong', { className: 'rc-inbox-title', text: 'Codex 收件箱' }), pill(`${counts.question + counts.approval} 待处理`, counts.question + counts.approval > 0 ? 'warn' : 'info')), div('rc-inbox-head-r', btnSm('', '↻ 刷新', () => { history?.refresh(); onRefresh?.(); }))), filterBar, listWrap));
}
