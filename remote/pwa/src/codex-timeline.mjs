/**
 * AGY Studio Remote PWA — Codex Timeline Step Decoration & Inline Request Panels
 * Strict invariant: Pure-DOM (el/clearNode only), zero unsafe HTML sinks, zero inline style strings.
 */
import { renderCodexRequestCard } from './codex-inbox-card.mjs';
import { extractRawStepImages } from './codex-store.mjs';
import { btn, btnSm, clearNode, createSvgIcon, div, el, pill, setHidden, span } from './ui-helpers.mjs';

export function clearCodexTicketCache() {}

export function extractCodexStepImages(step) {
  return extractRawStepImages(step).map((img) => {
    const imgPath = String(img.path || img.savedPath || '');
    const src = String(img.dataUrl || (/^https?:\/\//i.test(img.url || '') ? img.url : '') || '');
    const parts = imgPath.replace(/\\/g, '/').split('/').filter(Boolean);
    return { path: imgPath, src, name: String(img.name || (parts[parts.length - 1]) || '图片'), kind: String(img.type || '') };
  });
}

function insertBeforeStepFoot(cardEl, node) {
  const foot = cardEl.querySelector?.('.rc-step-foot');
  if (foot?.parentNode === cardEl) cardEl.insertBefore(node, foot);
  else cardEl.appendChild(node);
}

function formatAsyncQuestionLine(q) {
  if (!q) return '';
  if (typeof q !== 'object') return String(q).trim();
  const hdr = String(q.header || '').trim(), body = String(q.question || q.title || q.text || q.prompt || '').trim();
  return hdr && body ? `${hdr}：${body}` : body || hdr;
}

function extractAsyncOptions(q) {
  if (!q || typeof q !== 'object' || !Array.isArray(q.options)) return [];
  return q.options.map((o) => (typeof o === 'string' ? o.trim() : String(o?.label ?? o?.title ?? o?.name ?? o?.value ?? '').trim())).filter(Boolean);
}

export function renderCodexInlinePanels({ container, threadId = '', pendingRequests = [], canWrite = false, busyIds = {}, onSubmitAnswer = null, onSubmitApproval = null } = {}) {
  if (!container) return;
  clearNode(container);
  const active = (Array.isArray(pendingRequests) ? pendingRequests : []).filter((r) => r && typeof r === 'object' && String(r.state || 'pending') === 'pending' && (!threadId || !r.threadId || r.threadId === threadId));
  if (!active.length) return setHidden(container, true);
  setHidden(container, false);
  for (const req of active) {
    const k = String(req.id || req.requestId || '');
    container.appendChild(renderCodexRequestCard(req, { canWrite, busy: Boolean(busyIds && k && busyIds[k]), compact: true, onSubmitAnswer, onSubmitApproval }));
  }
}

function extractPlanMeta(rawText) {
  const raw = String(rawText || '').trim();
  const lines = raw ? raw.replace(/\r\n?/g, '\n').split('\n') : [];
  let itemCount = 0;
  for (const ln of lines) {
    if (/^\s*(?:[-*]|\d+\.)\s+\S/.test(ln)) itemCount += 1;
  }
  const isLong = raw.length > 280 || lines.length > 9;
  return { itemCount, charCount: raw.length, isLong };
}

function formatHeartbeatTime(iso) {
  const raw = String(iso || '').trim();
  if (!raw) return '';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function decorateCodexStepCard(cardEl, step, { threadId = '', wsClient = null, pendingRequests = null, onPreviewFile = null, onDownloadFile = null, onOpenPlanDrawer = null, onOpenDiffDrawer = null, onSelectAsyncOption = null } = {}) {
  if (!cardEl || !step || typeof step !== 'object') return cardEl;

  if (step.codexKind === 'plan') {
    cardEl.classList?.add('is-codex-plan');
    if (!cardEl.querySelector?.('.rc-codex-plan-card')) {
      const clickable = typeof onOpenPlanDrawer === 'function';
      const openPlan = () => onOpenPlanDrawer?.(step);
      const { itemCount, charCount, isLong } = extractPlanMeta(step.text);
      const subText = itemCount > 0 ? `${itemCount} 项要点` : charCount > 0 ? `${charCount} 字` : 'Plan';
      const headChildren = [
        span(
          'rc-codex-plan-head-l',
          null,
          null,
          span('rc-codex-plan-ico', null, { 'aria-hidden': 'true' }, createSvgIcon('doc', { size: 13 })),
          span('rc-codex-plan-title', '实施计划'),
          span('rc-codex-plan-sub', subText)
        ),
        clickable
          ? span('rc-codex-plan-cta', null, null, span('', '查看计划'), span('rc-codex-plan-chev', '›', { 'aria-hidden': 'true' }))
          : pill('Plan', 'info'),
      ];
      const planHead = clickable
        ? btn('rc-codex-plan-head', null, openPlan, { 'aria-label': '查看完整实施计划', title: '点击查看完整计划与执行操作' }, ...headChildren)
        : div('rc-codex-plan-head', ...headChildren);
      const bodyNodes = [];
      for (const ch of Array.from(cardEl.children || [])) {
        if (ch.classList?.contains('rc-md')) bodyNodes.push(ch);
      }
      const planBody = el(
        'div',
        {
          className: `rc-codex-plan-body${isLong ? ' is-clamped' : ''}${clickable ? ' is-clickable' : ''}`,
          ...(clickable
            ? {
                onClick: (ev) => {
                  if (ev?.target?.closest?.('a, button, input, textarea, select')) return;
                  const selText = typeof window !== 'undefined' ? String(window.getSelection?.()?.toString?.() || '').trim() : '';
                  if (selText) return;
                  openPlan();
                },
              }
            : {}),
        },
        ...bodyNodes
      );
      const planFoot = clickable && isLong
        ? btn('rc-codex-plan-foot', null, openPlan, { 'aria-label': '展开完整实施计划' }, span('', `展开完整计划 · 共 ${charCount} 字`), span('rc-codex-plan-chev', '›', { 'aria-hidden': 'true' }))
        : null;
      const planCard = el('div', { className: `rc-codex-plan-card${clickable ? ' is-clickable' : ''}` }, planHead, bodyNodes.length ? planBody : null, planFoot);
      const stepHead = cardEl.querySelector?.('.rc-step-head');
      if (stepHead?.parentNode === cardEl) cardEl.insertBefore(planCard, stepHead.nextSibling);
      else insertBeforeStepFoot(cardEl, planCard);
    }
  }

  if (step.codexHeartbeat && typeof step.codexHeartbeat === 'object' && !cardEl.querySelector?.('.rc-codex-hb-card, .rc-codex-hb-trigger')) {
    const hb = step.codexHeartbeat;
    const bodyNodes = Array.from(cardEl.children || []).filter((ch) => ch.classList?.contains('rc-md'));
    const stepHead = cardEl.querySelector?.('.rc-step-head');
    if (hb.kind === 'trigger') {
      cardEl.classList?.add('is-codex-hb-trigger-step');
      const hhmm = formatHeartbeatTime(hb.currentTimeIso);
      const trigCard = el(
        'details',
        { className: 'rc-codex-hb-trigger' },
        el(
          'summary',
          { className: 'rc-codex-hb-trig-head' },
          span('rc-codex-hb-head-l', null, null, span('rc-codex-hb-ico', null, { 'aria-hidden': 'true' }, createSvgIcon('clock', { size: 12 })), span('rc-codex-hb-title', '定时任务触发'), hhmm ? span('rc-codex-hb-sub', hhmm) : null),
          span('rc-codex-qa-chev', '▾', { 'aria-hidden': 'true' })
        ),
        div('rc-codex-hb-trig-body', ...(bodyNodes.length ? bodyNodes : [div('rc-codex-hb-empty', '已按计划触发巡检')]))
      );
      if (stepHead?.parentNode === cardEl) cardEl.insertBefore(trigCard, stepHead.nextSibling);
      else insertBeforeStepFoot(cardEl, trigCard);
    } else {
      cardEl.classList?.add('is-codex-heartbeat');
      const dec = String(hb.decision || '').toUpperCase();
      const isSilent = dec === 'DONT_NOTIFY';
      const decAttr = hb.streaming ? 'STREAMING' : isSilent ? 'DONT_NOTIFY' : 'NOTIFY';
      const badgeText = hb.streaming ? '执行中' : isSilent ? '静默跳过' : '任务通知';
      const autoId = String(hb.automationId || '').trim();
      const fallbackMsg = hb.streaming ? '正在执行定时巡检…' : isSilent ? '本次定时巡检已完成，按规则无需打扰' : '定时任务已执行';
      const hbCard = el(
        'div',
        { className: 'rc-codex-hb-card', 'data-decision': decAttr },
        div(
          'rc-codex-hb-head',
          span('rc-codex-hb-head-l', null, null, span('rc-codex-hb-ico', null, { 'aria-hidden': 'true' }, createSvgIcon('clock', { size: 12 })), span('rc-codex-hb-title', '定时任务'), autoId ? span('rc-codex-hb-sub', autoId) : null),
          span('rc-codex-hb-badge', badgeText)
        ),
        div('rc-codex-hb-body', ...(bodyNodes.length ? bodyNodes : [div('rc-codex-hb-empty', fallbackMsg)]))
      );
      if (stepHead?.parentNode === cardEl) cardEl.insertBefore(hbCard, stepHead.nextSibling);
      else insertBeforeStepFoot(cardEl, hbCard);
    }
  }

  if (step.codexKind === 'userInputResponse' && Array.isArray(step.codexAnsweredQuestions) && step.codexAnsweredQuestions.length > 0) {
    cardEl.classList?.add('is-codex-qa');
    if (!cardEl.querySelector?.('.rc-codex-qa-card')) {
      const qaList = step.codexAnsweredQuestions;
      const qaCard = el(
        'details',
        { className: 'rc-codex-qa-card', open: true },
        el(
          'summary',
          { className: 'rc-codex-qa-head' },
          span(
            'rc-codex-qa-head-l',
            null,
            null,
            span('rc-codex-qa-ico', '?', { 'aria-hidden': 'true' }),
            span('rc-codex-qa-title', `已询问 ${qaList.length} 个问题`)
          ),
          span(
            'rc-codex-qa-head-r',
            null,
            null,
            span('rc-codex-qa-badge', '已回复'),
            span('rc-codex-qa-chev', '▾', { 'aria-hidden': 'true' })
          )
        ),
        div(
          'rc-codex-qa-list',
          ...qaList.map((q) => {
            const qHeader = String(q?.header || '').trim();
            const qText = String(q?.question || qHeader || '问题').trim() || '问题';
            const showTag = Boolean(qHeader && qHeader !== qText);
            const ansArr = Array.isArray(q?.answers) ? q.answers.map((a) => String(a || '').trim()).filter(Boolean) : [];
            const skipped = ansArr.length === 0;
            const aText = skipped ? '已跳过' : ansArr.join('、');
            return div(
              'rc-codex-qa-item',
              div('rc-codex-qa-qrow', showTag ? span('rc-codex-qa-tag', qHeader) : null, div('rc-codex-qa-q', qText)),
              el(
                'div',
                { className: 'rc-codex-qa-arow', ...(skipped ? { 'data-skipped': 'true' } : {}) },
                span('rc-codex-qa-mark', skipped ? '–' : '✓', { 'aria-hidden': 'true' }),
                span('rc-codex-qa-a', aText)
              )
            );
          })
        )
      );
      insertBeforeStepFoot(cardEl, qaCard);
    }
  }

  const stepImages = extractCodexStepImages(step);
  const hasUserMediaChips = Boolean(cardEl.querySelector?.('.rc-step-media-badge.is-clickable, .rc-step-img-chips'));
  if (stepImages.length > 0 && !hasUserMediaChips && !cardEl.querySelector?.('.rc-codex-img-grid')) {
    const grid = div('rc-codex-img-grid');
    stepImages.forEach((imgInfo, idx) => {
      const openPreview = () => onPreviewFile?.({ cascadeId: threadId, filePath: imgInfo.path || imgInfo.src, url: imgInfo.src || '', provider: 'codex', title: imgInfo.name });
      const label = imgInfo.name && imgInfo.name !== '图片' ? imgInfo.name : `图片 ${idx + 1}`;
      grid.appendChild(
        div(
          'rc-codex-img-chip',
          btn('rc-img-icon-btn', null, openPreview, { title: `点击预览图片 ${imgInfo.path || label}`, 'aria-label': `预览图片 ${label}` }, span('rc-img-ico-wrap', null, { 'aria-hidden': 'true' }, createSvgIcon('image', { size: 13 })), span('rc-codex-img-name', label), span('rc-img-cta', '查看 ›')),
          imgInfo.path && onDownloadFile ? btn('rc-img-icon-dl', '⬇', () => onDownloadFile(imgInfo.path), { title: `下载 ${label}`, 'aria-label': `下载 ${label}` }) : null
        )
      );
    });
    insertBeforeStepFoot(cardEl, grid);
  }

  const rawAsync = Array.isArray(step.codexAsyncQuestions) ? step.codexAsyncQuestions : step.codexAsyncQuestions ? [step.codexAsyncQuestions] : [];
  const hasLiveInbox = Boolean(step.itemId && Array.isArray(pendingRequests) && pendingRequests.some((r) => r && String(r.state || 'pending') === 'pending' && r.itemId === step.itemId && (!threadId || !r.threadId || r.threadId === threadId)));
  if (rawAsync.length > 0 && !hasLiveInbox && !cardEl.querySelector?.('.rc-codex-async-note')) {
    const qNodes = rawAsync.map((q) => {
      const line = formatAsyncQuestionLine(q), opts = extractAsyncOptions(q);
      if (!line && opts.length === 0) return null;
      return div(
        'rc-codex-async-q',
        line ? div('rc-codex-async-line', line) : null,
        opts.length > 0 ? div('rc-codex-async-opts', ...opts.map((opt) => (typeof onSelectAsyncOption === 'function' ? btn('rc-codex-async-chip', opt, () => onSelectAsyncOption(opt, q, step)) : span('rc-codex-async-chip', opt)))) : null
      );
    }).filter(Boolean);
    if (qNodes.length > 0) {
      insertBeforeStepFoot(cardEl, el('div', { className: 'rc-codex-async-note', role: 'note' }, div('rc-codex-async-head', pill('交互选项（历史记录）', 'info'), span('rc-ov-muted', '非阻塞异步提示')), ...qNodes));
    }
  }
  if (step.codexDiff && !cardEl.querySelector?.('[data-codex-diff-btn="true"]')) {
    insertBeforeStepFoot(cardEl, div('rc-inbox-card-actions', btnSm('', '查看改动 Diff', () => onOpenDiffDrawer?.(step), { 'data-codex-diff-btn': 'true' })));
  }
  return cardEl;
}
