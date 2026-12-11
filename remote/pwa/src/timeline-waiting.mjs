/**
 * AGY Studio Remote PWA — Waiting Approval, AskQuestion & Error Group Cards
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import { btn, el, formatTime } from './ui-helpers.mjs';
import { makeTrackedDetails } from './timeline-tools.mjs';

const askQuestionDrafts = new Map(); // key -> Array<{ selectedIds: Set<string>, writeIn: string }>

function getAskQuestionDraft(draftKey, count) {
  let arr = askQuestionDrafts.get(draftKey);
  if (!Array.isArray(arr) || arr.length !== count) {
    arr = Array.from({ length: count }, () => ({ selectedIds: new Set(), writeIn: '' }));
    askQuestionDrafts.set(draftKey, arr);
    if (askQuestionDrafts.size > 24) {
      const oldest = askQuestionDrafts.keys().next().value;
      if (oldest !== undefined) askQuestionDrafts.delete(oldest);
    }
  }
  return arr;
}

function renderAskQuestionCard(w, { canWrite = false, hostAttached = false, isBusy = false, onApprove = null } = {}) {
  const hash = String(w.waitingStepHash || '');
  const questions = Array.isArray(w.questions) ? w.questions : [];
  const draftKey = hash || `step:${w.stepIndex ?? 0}:${questions.length}`;
  const draft = getAskQuestionDraft(draftKey, questions.length);
  const interactive = Boolean(canWrite && hostAttached && !isBusy && hash);

  const buildAnswersPayload = () =>
    questions.map((q, idx) => {
      const d = draft[idx] || { selectedIds: new Set(), writeIn: '' };
      const selIds = Array.from(d.selectedIds);
      const writeIn = !q.isMultiSelect && selIds.length > 0 ? '' : String(d.writeIn || '').trim();
      const skipped = selIds.length === 0 && !writeIn;
      return {
        selectedOptionIds: skipped ? [] : selIds,
        writeInResponse: skipped ? '' : writeIn,
        skipped,
      };
    });

  const hasAnyAnswer = () =>
    draft.some((d) => (d.selectedIds && d.selectedIds.size > 0) || Boolean(String(d.writeIn || '').trim()));

  const submitBtn = btn(
    'rc-btn is-sm is-primary rc-ask-submit',
    isBusy ? '提交中…' : '提交回答',
    () => interactive && hasAnyAnswer() && onApprove?.(w, 'answer_question', { answers: buildAnswersPayload() }),
    { disabled: !interactive || !hasAnyAnswer() }
  );
  const cancelBtn = btn('rc-btn is-sm', '取消', () => interactive && onApprove?.(w, 'cancel_question'), { disabled: !interactive });
  const syncSubmitState = () => {
    submitBtn.disabled = !interactive || !hasAnyAnswer();
  };

  const questionNodes = questions.map((q, qIdx) => {
    const qDraft = draft[qIdx];
    const optButtons = [];
    const writeInInput = el('input.rc-ask-writein', {
      type: 'text',
      placeholder: '其他（输入自定义回答…）',
      value: qDraft.writeIn || '',
      disabled: !interactive,
      onInput: (ev) => {
        const val = String(ev.target.value || '');
        qDraft.writeIn = val;
        if (!q.isMultiSelect && val.trim()) {
          qDraft.selectedIds.clear();
          for (const b of optButtons) {
            b.classList.remove('is-selected');
            b.setAttribute('aria-pressed', 'false');
          }
        }
        syncSubmitState();
      },
    });

    for (const opt of Array.isArray(q.options) ? q.options : []) {
      const optId = String(opt.id || '');
      const rawText = String(opt.text || '');
      const isRec = /^\(Recommended\)\s*/i.test(rawText);
      const displayText = isRec ? rawText.replace(/^\(Recommended\)\s*/i, '') : rawText;
      const selected = qDraft.selectedIds.has(optId);
      const optBtn = btn(
        `rc-ask-option${selected ? ' is-selected' : ''}`,
        [
          el(`span.rc-ask-indicator${q.isMultiSelect ? '.is-multi' : ''}`),
          el('span.rc-ask-option-text', isRec ? el('span.rc-ask-rec-badge', '推荐') : null, displayText),
        ],
        () => {
          if (!interactive) return;
          if (q.isMultiSelect) {
            if (qDraft.selectedIds.has(optId)) qDraft.selectedIds.delete(optId);
            else qDraft.selectedIds.add(optId);
            const nowSel = qDraft.selectedIds.has(optId);
            optBtn.classList.toggle('is-selected', nowSel);
            optBtn.setAttribute('aria-pressed', nowSel ? 'true' : 'false');
          } else {
            qDraft.selectedIds.clear();
            qDraft.selectedIds.add(optId);
            qDraft.writeIn = '';
            writeInInput.value = '';
            for (const b of optButtons) {
              const match = b === optBtn;
              b.classList.toggle('is-selected', match);
              b.setAttribute('aria-pressed', match ? 'true' : 'false');
            }
          }
          syncSubmitState();
        },
        { 'data-option-id': optId, 'aria-pressed': selected ? 'true' : 'false', disabled: !interactive }
      );
      optButtons.push(optBtn);
    }

    return el(
      'div.rc-ask-q',
      el(
        'div.rc-ask-q-head',
        el('span.rc-ask-q-title', `${questions.length > 1 ? `${qIdx + 1}. ` : ''}${q.question}`),
        el('span.rc-pill', { 'data-tone': q.isMultiSelect ? 'info' : 'neutral' }, q.isMultiSelect ? '多选' : '单选')
      ),
      el('div.rc-ask-options', ...optButtons),
      writeInInput
    );
  });

  const footerEl = !canWrite
    ? el('div.rc-convo-meta', '只读观察模式 (observe)：如需直接在手机端选择提交，请在电脑桌面端将此设备升为协作 (steer)。')
    : !hostAttached
      ? el('div.rc-convo-meta', '宿主离线，暂无法提交回答')
      : el('div.rc-waiting-actions', submitBtn, cancelBtn);

  return el(
    'div.rc-waiting-card.rc-ask-card',
    { 'data-waiting-hash': hash },
    el('div.rc-waiting-head', el('span', `❓ 请选择方案（${questions.length} 题）`), el('span.rc-pill', { 'data-tone': 'info' }, `step #${w.stepIndex ?? '?'}`)),
    ...questionNodes,
    footerEl
  );
}

export function renderWaitingCards(waitingSteps, { canWrite = false, hostAttached = false, busyHash = '', onApprove = null } = {}) {
  if (!Array.isArray(waitingSteps) || waitingSteps.length === 0) return [];
  return waitingSteps.map((w) => {
    const hash = String(w.waitingStepHash || '');
    const isBusy = Boolean(busyHash && hash && busyHash === hash);
    if (w.interactionCase === 'askQuestion' && Array.isArray(w.questions) && w.questions.length > 0) {
      return renderAskQuestionCard(w, { canWrite, hostAttached, isBusy, onApprove });
    }
    const isPermission = !w.interactionCase || w.interactionCase === 'permission';
    const hashTail = hash ? ` · hash:${hash.slice(0, 8)}` : '';
    const dis = !hostAttached || isBusy || !hash;

    const footerEl = !canWrite
      ? el('div.rc-convo-meta', `只读观察模式 (observe)：请在电脑桌面端点击 Allow Once / Deny，或在「AGY Studio 设置 → 远程控制」中一键升为协作 (steer) / 重新配对${hashTail}`)
      : !isPermission
        ? el('div.rc-convo-meta', `该交互类型 (${w.interactionCase}) 暂请在桌面端完成${hashTail}`)
        : el(
            'div.rc-waiting-actions',
            btn('rc-btn is-sm is-primary', hostAttached && isBusy ? '提交中…' : '仅本次允许 (Allow Once)', hostAttached ? () => onApprove?.(w, 'allow_once') : null, { disabled: dis }),
            btn('rc-btn is-sm is-danger', '拒绝 (Deny)', hostAttached ? () => onApprove?.(w, 'deny') : null, { disabled: dis }),
            !hostAttached
              ? el('span.rc-convo-meta', '宿主离线，无法提交审批')
              : hash
                ? el('span.rc-mono', `hash:${hash.slice(0, 8)}`)
                : null
          );

    return el(
      'div.rc-waiting-card',
      el(
        'div.rc-waiting-head',
        el('span', `⏳ 等待审批 · ${w.toolName || w.interactionCase || '操作确认'}`),
        el('span.rc-pill', { 'data-tone': 'warn' }, `step #${w.stepIndex ?? '?'}`)
      ),
      w.commandLine ? el('pre.rc-pre', String(w.commandLine)) : null,
      w.action ? el('div.rc-mono', `动作: ${w.action}`) : null,
      footerEl
    );
  });
}

export function isErrorStep(step) {
  const t = String(step?.type || '');
  return t === 'ERROR_MESSAGE' || t === '17';
}

function extractErrorStepText(step) {
  if (!step || typeof step !== 'object') return '';
  const direct = String(step.text || '').trim();
  if (direct) return direct;
  const e = step.error;
  if (!e) return '';
  if (typeof e === 'string') return e.trim();
  return String(
    e.userErrorMessage || e.shortError || e.fullError || e.message || JSON.stringify(e, null, 2) || ''
  ).trim();
}

function summarizeErrorReason(rawText) {
  const s = String(rawText || '').trim();
  if (!s) return { summary: '', attempt: '' };
  const firstLine = s.split(/\r?\n/).find((l) => l.trim())?.trim() || s;
  const attMatch = /\battempt\s+(\d+)\b/i.exec(firstLine);
  const attempt = attMatch ? `第 ${attMatch[1]} 次` : '';
  let clean = firstLine
    .replace(/^API error(?:\s*\(attempt\s+\d+\))?\s*:\s*/i, '')
    .replace(/Post\s+"https?:\/\/[^"]+"\s*:\s*/i, '')
    .replace(/request failed\s*:\s*/i, '')
    .trim();
  if (!clean) clean = firstLine;
  if (clean.length > 68) clean = `${clean.slice(0, 67)}…`;
  return { summary: clean, attempt };
}

export function renderErrorGroup(errBatch, { cid = '', groupKey = '' } = {}) {
  const count = errBatch.length;
  const latest = errBatch[count - 1] || {};
  const first = errBatch[0] || {};
  const latestRaw = extractErrorStepText(latest) || errBatch.map(extractErrorStepText).find(Boolean) || '';
  const { summary, attempt } = summarizeErrorReason(latestRaw);
  const firstIdx = first?.idx;
  const lastIdx = latest?.idx;
  const idxSpan =
    firstIdx != null
      ? lastIdx != null && lastIdx !== firstIdx
        ? `#${firstIdx}–${lastIdx}`
        : `#${firstIdx}`
      : '';
  const tFirst = formatTime(first.createdAt);
  const tLast = formatTime(latest.createdAt);
  const timeSpan =
    tFirst && tLast && tFirst !== tLast
      ? `${tFirst}–${tLast.slice(-2)}`
      : tLast || tFirst || '';

  const fallbackSummary = idxSpan ? `详情不可用（${idxSpan}）` : '详情不可用';
  const headlineSummary = summary || fallbackSummary;
  const headline =
    count > 1
      ? `⚠ API 错误 ×${count} · ${headlineSummary}`
      : `⚠ API 错误 · ${headlineSummary}`;

  return makeTrackedDetails(
    { className: 'rc-error-group' },
    groupKey || `err:${firstIdx ?? 'x'}`,
    cid,
    el(
      'summary.rc-error-group-sum',
      el('span.rc-error-sum-main', el('span.rc-error-sum-text', headline), attempt ? el('span.rc-pill.rc-error-attempt', { 'data-tone': 'danger' }, attempt) : null),
      el('span.rc-error-sum-meta', timeSpan ? el('span.rc-error-sum-time', timeSpan) : null, el('span.rc-error-chevron', '▸'))
    ),
    () =>
      el(
        'div.rc-error-group-body',
        ...errBatch.map((s) => {
          const ts = formatTime(s?.createdAt);
          return el(
            'div.rc-error-entry',
            el('div.rc-error-entry-meta', el('span', `#${s?.idx ?? '?'}`), ts ? el('span', ts) : null),
            el('pre.rc-pre', extractErrorStepText(s) || '（错误详情未记录，无可用堆栈或消息文本）')
          );
        })
      )
  );
}
