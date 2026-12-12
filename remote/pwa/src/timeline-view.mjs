/**
 * AGY Studio Remote PWA — Conversation Timeline, Step Cards & Waiting Step Cards
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import { SILENT_RESUME_SENTINEL } from '../../shared/protocol.mjs';
import { splitHallucinatedSystemTail } from '../../../studio/shared/eos-leak-guard.mjs';
import { resolveConversationProjectInfo } from './sidebar-view.mjs';
import {
  appendNodes,
  btn,
  btnSm,
  buildTimelineLoadingSkeleton,
  clearNode,
  copyTextWithFeedback,
  createSvgIcon,
  div,
  el,
  findConversationMeta,
  formatTime,
  hasBackgroundTasks,
  isConversationTurnActive,
  normalizeRunStatus,
  normalizeStepStatus,
  pill,
  span,
  syncEngineBadgeEl,
} from './ui-helpers.mjs';
import { renderSafeMarkdown } from './timeline-markdown.mjs';
import {
  buildToolDetailsRow,
  buildToolExecutionIndex,
  captureOpenDetailsFromDom,
  collectLiveExecutionState,
  humanizeToolCategory,
  isActivityStep,
  isInternalSystemStep,
  isThinkingOnlyStep,
  isVisibleActivityStep,
  makeTrackedDetails,
  renderActivityGroup,
  renderLiveExecutionPanel,
} from './timeline-tools.mjs';
import { isErrorStep, renderErrorGroup, renderWaitingCards } from './timeline-waiting.mjs';

export { isActivityStep, isErrorStep, renderSafeMarkdown, renderWaitingCards };

const timelineCacheMap = new WeakMap();

const SLOT_RESET = {
  historyEl: null,
  streamEl: null,
  liveEl: null,
  historySig: '',
  lastStepsRef: null,
  execById: null,
  planArgsById: null,
  lastPlannerText: '',
  lastToolCategory: '',
  hasLiveStreamCard: false,
  streamCid: '',
  streamText: '',
  streamThinking: '',
  streamLeakLines: 0,
  streamLeakPreview: '',
  streamNodes: null,
  liveSig: '',
  lastSnapRef: null,
  lastConvsRef: null,
};

function makeTimelineSlot(name) {
  const slot = el(`div.rc-timeline-${name}`, { 'data-timeline-slot': name });
  if (slot.style) slot.style.display = 'contents';
  return slot;
}

function getTimelineCache(timelineEl) {
  let cache = timelineCacheMap.get(timelineEl);
  if (!cache) {
    cache = { mode: '', cid: '', nextBeforeIdx: null, wtProjectId: '', headerSig: '', callbacks: {}, ...SLOT_RESET };
    timelineCacheMap.set(timelineEl, cache);
  }
  return cache;
}

const resetTimelineSlots = (cache) => Object.assign(cache, SLOT_RESET);

function ensureTimelineSlots(timelineEl, cache) {
  if (
    cache.mode === 'ready' &&
    cache.historyEl?.parentNode === timelineEl &&
    cache.streamEl?.parentNode === timelineEl &&
    cache.liveEl?.parentNode === timelineEl
  ) {
    return { historyEl: cache.historyEl, streamEl: cache.streamEl, liveEl: cache.liveEl };
  }
  clearNode(timelineEl);
  resetTimelineSlots(cache);
  const historyEl = makeTimelineSlot('history');
  const streamEl = makeTimelineSlot('stream');
  const liveEl = makeTimelineSlot('live');
  appendNodes(timelineEl, historyEl, streamEl, liveEl);
  Object.assign(cache, { mode: 'ready', historyEl, streamEl, liveEl });
  return { historyEl, streamEl, liveEl };
}

function buildStepTailSig(steps) {
  const n = steps.length;
  if (n === 0) return '0';
  const first = steps[0];
  const last = steps[n - 1];
  const lEos = last?.eosLeak ? `${last.eosLeak.lines || 1}:${String(last.eosLeak.preview || '').length}` : '';
  return `${n}|${first?.idx ?? ''}:${first?.status ?? ''}:${first?.text ? String(first.text).length : 0}|${last?.idx ?? ''}:${last?.type ?? ''}:${last?.status ?? ''}:${last?.text ? String(last.text).length : 0}:${last?.thinking ? String(last.thinking).length : 0}:${Array.isArray(last?.toolCalls) ? last.toolCalls.length : 0}:${lEos}:${last?.error ? 1 : 0}`;
}

function patchStreamSlot(streamEl, cache, { cid, hasLiveStreamCard, visibleStreamText, visibleStreamThinking, streamLeak, streamMdOpts }) {
  if (!hasLiveStreamCard) {
    if (cache.hasLiveStreamCard || streamEl.firstChild) {
      if (cache.streamCid) captureOpenDetailsFromDom(streamEl, cache.streamCid);
      clearNode(streamEl);
    }
    Object.assign(cache, { hasLiveStreamCard: false, streamCid: cid, streamText: '', streamThinking: '', streamLeakLines: 0, streamLeakPreview: '', streamNodes: null });
    return;
  }

  const leakLines = streamLeak ? streamLeak.lines : 0;
  const leakPreview = streamLeak ? streamLeak.preview : '';
  if (
    cache.hasLiveStreamCard &&
    cache.streamCid === cid &&
    cache.streamNodes?.card.parentNode === streamEl &&
    cache.streamText === visibleStreamText &&
    cache.streamThinking === visibleStreamThinking &&
    cache.streamLeakLines === leakLines &&
    cache.streamLeakPreview === leakPreview
  ) {
    return;
  }

  if (!cache.streamNodes || cache.streamCid !== cid || cache.streamNodes.card.parentNode !== streamEl) {
    if (cache.streamCid) captureOpenDetailsFromDom(streamEl, cache.streamCid);
    clearNode(streamEl);
    const head = el('div.rc-stream-head', el('span.rc-pulse'), el('span', '实时生成流'));
    const card = el('div.rc-stream-card', head);
    streamEl.appendChild(card);
    cache.streamNodes = { card, head, thinkingEl: null, thinkingSummary: null, thinkingPre: null, mdNode: null, leakEl: null, leakSummary: null, leakPre: null };
    Object.assign(cache, { streamText: '', streamThinking: '', streamLeakLines: 0, streamLeakPreview: '' });
  }

  const sn = cache.streamNodes;
  if (visibleStreamThinking) {
    const thinkLbl = `实时思考 (${visibleStreamThinking.length} 字)`;
    if (!sn.thinkingEl) {
      sn.thinkingSummary = el('summary.rc-activity-summary', thinkLbl);
      sn.thinkingPre = el('pre.rc-pre', visibleStreamThinking);
      sn.thinkingEl = makeTrackedDetails({ className: 'rc-activity-group' }, 'stream-thinking', cid, sn.thinkingSummary, el('div.rc-activity-body', sn.thinkingPre));
      sn.card.insertBefore(sn.thinkingEl, sn.head.nextSibling);
    } else if (visibleStreamThinking !== cache.streamThinking) {
      sn.thinkingSummary.textContent = thinkLbl;
      sn.thinkingPre.textContent = visibleStreamThinking;
    }
  } else if (sn.thinkingEl) {
    sn.thinkingEl.remove();
    sn.thinkingEl = sn.thinkingSummary = sn.thinkingPre = null;
  }

  if (visibleStreamText) {
    if (visibleStreamText !== cache.streamText || !sn.mdNode) {
      const nextMd = renderSafeMarkdown(visibleStreamText, streamMdOpts);
      if (sn.mdNode?.parentNode === sn.card) sn.card.replaceChild(nextMd, sn.mdNode);
      else sn.card.insertBefore(nextMd, sn.leakEl || null);
      sn.mdNode = nextMd;
    }
  } else if (sn.mdNode) {
    sn.mdNode.remove();
    sn.mdNode = null;
  }

  if (streamLeak) {
    const leakLbl = `已自动折叠模型越界续写片段（约 ${leakLines} 行）`;
    if (!sn.leakEl) {
      sn.leakSummary = el('summary.rc-activity-summary', leakLbl);
      sn.leakPre = el('pre.rc-pre', leakPreview);
      sn.leakEl = makeTrackedDetails({ className: 'rc-activity-group rc-eos-leak-fold' }, 'eosleak:stream', cid, sn.leakSummary, el('div.rc-activity-body', sn.leakPre));
      sn.card.appendChild(sn.leakEl);
    } else {
      if (leakLines !== cache.streamLeakLines) sn.leakSummary.textContent = leakLbl;
      if (leakPreview !== cache.streamLeakPreview) sn.leakPre.textContent = leakPreview;
    }
  } else if (sn.leakEl) {
    sn.leakEl.remove();
    sn.leakEl = sn.leakSummary = sn.leakPre = null;
  }

  Object.assign(cache, { hasLiveStreamCard: true, streamCid: cid, streamText: visibleStreamText, streamThinking: visibleStreamThinking, streamLeakLines: leakLines, streamLeakPreview: leakPreview });
}

const isPlannerType = (t) => t === 'PLANNER_RESPONSE' || t === '15';
const preEl = (text, cls = 'rc-pre') => el('pre', { className: cls, text });
const mkCopyBtn = (text, cls = 'rc-code-copy', extra) => {
  const b = btn(cls, '复制', () => copyTextWithFeedback(b, text), extra);
  return b;
};
const mkImgIcoBadge = (size = 13) =>
  span('rc-img-ico-wrap', null, { 'aria-hidden': 'true' }, createSvgIcon('image', { size }));

const STEP_ROLES = {
  USER_INPUT: ['用户', 'user'],
  14: ['用户', 'user'],
  PLANNER_RESPONSE: ['助手', 'assistant'],
  15: ['助手', 'assistant'],
  TOOL_CALL: ['工具调用', 'tool'],
  GENERIC: ['工具调用', 'tool'],
  132: ['工具调用', 'tool'],
  ERROR_MESSAGE: ['错误', 'error'],
  17: ['错误', 'error'],
  CHECKPOINT: ['上下文已压缩', 'checkpoint'],
  23: ['上下文已压缩', 'checkpoint'],
  SYSTEM_MESSAGE: ['系统', 'system'],
  101: ['系统', 'system'],
};

export function renderStepCard(
  step,
  {
    hideThinkingProse = false,
    compact = false,
    onOpenArtifact = null,
    onDownloadFile = null,
    onPreviewFile = null,
    resolveImageUrl = null,
    getCachedImageUrl = null,
    onSelectConversation = null,
    cid = '',
    execById = null,
    planArgsById = null,
  } = {}
) {
  const typeStr = String(step.type || 'STEP');
  const statusInfo = normalizeStepStatus(step.status);
  const [roleLabel, roleAttr] = STEP_ROLES[typeStr] || [typeStr, 'system'];

  if (roleAttr === 'checkpoint' && compact) {
    return el(
      'div',
      { className: 'rc-checkpoint-divider', 'data-type': typeStr, 'data-role': 'checkpoint' },
      span('rc-checkpoint-label', '上下文已压缩 (/compact)')
    );
  }
  if (roleAttr === 'user' && compact && String(step.text || '').startsWith(SILENT_RESUME_SENTINEL)) {
    return el(
      'div',
      { className: 'rc-checkpoint-divider', 'data-type': typeStr, 'data-role': 'user' },
      span('rc-checkpoint-label', '已触发静默续跑')
    );
  }

  const artifactFeedback =
    roleAttr === 'user' && Array.isArray(step.artifactFeedback)
      ? step.artifactFeedback.filter((x) => x && (x.fileName || x.title || x.uri))
      : [];
  const isPureProceedStep =
    roleAttr === 'user' &&
    artifactFeedback.length > 0 &&
    !String(step.text || '').trim() &&
    Number(step.mediaCount || 0) === 0 &&
    !(Array.isArray(step.images) && step.images.length > 0);

  const isDoneStep = statusInfo.label === 'DONE';
  const hasVisibleErrorBody = Boolean(
    String(step.text || '').trim() ||
      step.error ||
      (step.thinking && !hideThinkingProse) ||
      (Array.isArray(step.toolCalls) && step.toolCalls.length > 0) ||
      step.mediaCount > 0 ||
      artifactFeedback.length > 0
  );
  const card = el('article', {
    className: 'rc-step',
    'data-type': typeStr,
    'data-role': roleAttr,
    ...(compact ? { 'data-compact': 'true' } : {}),
    ...(isPureProceedStep ? { 'data-proceed': 'true' } : {}),
    ...(compact && roleAttr === 'error' && !hasVisibleErrorBody ? { 'data-empty': 'true' } : {}),
  });
  const useCompactChatBubble = compact && (roleAttr === 'user' || roleAttr === 'assistant');

  if (!useCompactChatBubble) {
    card.appendChild(
      div(
        'rc-step-head',
        span('rc-step-role', `${roleLabel} #${step.idx ?? '?'}`),
        div(
          'rc-dock-group',
          step.createdAt ? span('rc-step-time', formatTime(step.createdAt)) : null,
          !isDoneStep || !compact
            ? pill(statusInfo.label, statusInfo.tone, `rc-step-status-pill${isDoneStep ? ' is-done' : ''}`)
            : null
        )
      )
    );
  }

  if (step.thinking && !hideThinkingProse) {
    const thinkingText = String(step.thinking);
    card.appendChild(
      makeTrackedDetails(
        { className: compact ? 'rc-activity-group' : 'rc-details' },
        `think:${step.idx ?? 'x'}`,
        cid,
        el('summary', {
          className: compact ? 'rc-activity-summary' : undefined,
          text: compact ? `思考过程 (${thinkingText.length} 字)` : `Thinking 思考过程 (${thinkingText.length} 字符，点击展开)`,
        }),
        div(compact ? 'rc-activity-body' : 'rc-details-body', preEl(thinkingText))
      )
    );
  }

  if (compact && roleAttr === 'assistant' && Array.isArray(step.toolCalls) && step.toolCalls.length > 0) {
    const inlineGroup = renderActivityGroup([{ ...step, thinking: '' }], {
      hideThinkingProse: true,
      execById,
      planArgsById,
      cid,
      groupKey: `inline:${step.idx ?? 'x'}`,
    });
    if (inlineGroup) card.appendChild(inlineGroup);
  }

  const stepImgs = Array.isArray(step.images)
    ? step.images
        .map((it, idx) => {
          const o = typeof it === 'string' ? { path: it } : it || {};
          const target = String(
            o.path || o.savedPath || o.dataUrl || (/^https?:\/\//i.test(o.url || '') ? o.url : '') || ''
          ).trim();
          if (!target) return null;
          const fb = Array.isArray(step.mediaNames) && step.mediaNames[idx] ? step.mediaNames[idx] : `图片 ${idx + 1}`;
          return { target, name: String(o.name || fb) };
        })
        .filter(Boolean)
    : [];
  const mediaCount = Math.max(Number(step.mediaCount || 0), roleAttr === 'user' ? stepImgs.length : 0);
  if (mediaCount > 0) {
    const namesHint = Array.isArray(step.mediaNames) && step.mediaNames.length > 0 ? step.mediaNames.join(', ') : '';
    if (onPreviewFile && stepImgs.length === 1) {
      const im = stepImgs[0];
      card.appendChild(
        btn(
          'rc-step-media-badge is-clickable',
          null,
          () => onPreviewFile(im.target, im.name),
          { title: `点击预览图片${namesHint ? `：${namesHint}` : ''}`, 'aria-label': `预览附带的 ${mediaCount} 张图片` },
          mkImgIcoBadge(13),
          span('rc-step-media-txt', `附带 ${mediaCount} 张图片`),
          span('rc-img-cta', '查看 ›')
        )
      );
    } else if (onPreviewFile && stepImgs.length > 1) {
      const row = div('rc-step-img-chips');
      stepImgs.forEach((im, idx) => {
        row.appendChild(
          btn(
            'rc-img-icon-btn',
            null,
            () => onPreviewFile(im.target, im.name),
            { title: `点击预览 ${im.name}`, 'aria-label': `预览图片 ${idx + 1}` },
            mkImgIcoBadge(12),
            span('', `图 ${idx + 1}`),
            span('rc-img-chev', '›')
          )
        );
      });
      card.appendChild(
        div(
          'rc-step-media-box',
          el(
            'div',
            { className: 'rc-step-media-badge is-header', ...(namesHint ? { title: namesHint } : {}) },
            span('rc-step-media-txt', `附带 ${mediaCount} 张图片`),
            span('rc-img-hint', '点击查看')
          ),
          row
        )
      );
    } else {
      card.appendChild(
        el(
          'div',
          { className: 'rc-step-media-badge', ...(namesHint ? { title: namesHint } : {}) },
          mkImgIcoBadge(13),
          span('rc-step-media-txt', `附带 ${mediaCount} 张图片`)
        )
      );
    }
  }

  if (artifactFeedback.length > 0) {
    const allApproved = artifactFeedback.every((af) => af.approved !== false);
    const chips = artifactFeedback.map((af) => {
      const label = af.title || af.fileName || '文档';
      const openFn = () => {
        if (onOpenArtifact && cid && af.fileName && /\.md$/i.test(af.fileName)) {
          onOpenArtifact(cid, af.fileName);
        } else if (onPreviewFile && (af.path || af.uri)) {
          onPreviewFile(af.path || af.uri, af.fileName || label);
        }
      };
      return btn(
        'rc-artifact-chip',
        null,
        openFn,
        { title: `打开文档 ${af.fileName || label}` },
        createSvgIcon('doc', { size: 13 }),
        span('', label)
      );
    });
    const commentLines = artifactFeedback
      .map((af) => String(af.comment || '').trim())
      .filter(Boolean);
    card.appendChild(
      div(
        'rc-artifact-proceeded',
        div(
          'rc-artifact-proceeded-row',
          span('rc-artifact-proceeded-ico', '✓', { 'aria-hidden': 'true' }),
          span('rc-artifact-proceeded-lbl', allApproved ? '已确认执行' : '已提交文档反馈'),
          ...chips
        ),
        ...commentLines.map((cm) => div('rc-artifact-proceeded-cm', cm))
      )
    );
  }

  let displayText = step.text ? String(step.text) : '';
  let displayEosLeak = roleAttr === 'assistant' ? step.eosLeak || null : null;
  if (roleAttr === 'assistant' && !displayEosLeak && displayText) {
    const split = splitHallucinatedSystemTail(displayText);
    if (split.hasLeak) {
      displayText = split.cleanText;
      displayEosLeak = { lines: Math.max(1, Number(split.leakedLines || 1)), preview: split.leakedText.slice(0, 2048) };
    }
  }

  if (displayText) {
    const mdOpts =
      onOpenArtifact || onDownloadFile || onPreviewFile || resolveImageUrl || getCachedImageUrl || onSelectConversation
        ? { onOpenArtifact, onDownloadFile, onPreviewFile, resolveImageUrl, getCachedImageUrl, onSelectConversation }
        : null;
    card.appendChild(renderSafeMarkdown(String(displayText), mdOpts));
  }
  if (roleAttr === 'assistant' && displayEosLeak) {
    const leakLines = Math.max(1, Number(displayEosLeak.lines || 1));
    card.appendChild(
      makeTrackedDetails(
        { className: 'rc-activity-group rc-eos-leak-fold' },
        `eosleak:${step.idx ?? 'x'}`,
        cid,
        el('summary.rc-activity-summary', `已自动折叠模型越界续写片段（约 ${leakLines} 行）`),
        el(compact ? 'div.rc-activity-body' : 'div.rc-details-body', el('pre.rc-pre', String(displayEosLeak.preview || '')))
      )
    );
  }

  if ((!compact || roleAttr !== 'assistant') && Array.isArray(step.toolCalls) && step.toolCalls.length > 0) {
    for (const tc of step.toolCalls) card.appendChild(buildToolDetailsRow(tc));
  }
  if (step.error) {
    card.appendChild(preEl(typeof step.error === 'string' ? step.error : JSON.stringify(step.error, null, 2)));
  }

  const showStepCopy =
    useCompactChatBubble && (roleAttr === 'assistant' || roleAttr === 'user') && Boolean(String(displayText || '').trim());
  if (useCompactChatBubble && (step.createdAt || !isDoneStep || showStepCopy)) {
    card.appendChild(
      div(
        'rc-step-foot',
        showStepCopy
          ? mkCopyBtn(String(displayText), 'rc-step-copy', {
              title: roleAttr === 'user' ? '复制用户输入' : '复制整条回复',
            })
          : null,
        !isDoneStep ? pill(statusInfo.label, statusInfo.tone, 'rc-step-status-pill') : null,
        step.createdAt ? span('rc-step-time', formatTime(step.createdAt)) : null
      )
    );
  }
  return card;
}

export function syncDetailProject(refs, state, convo = findConversationMeta(state, state.selectedId)) {
  const node = refs.detailSub?.querySelector('.rc-detail-project');
  if (!node || !state.selectedId) return;
  let project = resolveConversationProjectInfo(state, convo || { id: state.selectedId });
  if (project.key === 'standalone' && convo?.parentConversationId) {
    const parent = findConversationMeta(state, convo.parentConversationId);
    if (parent) project = resolveConversationProjectInfo(state, parent);
  }
  if (node.textContent !== project.name) node.textContent = node.title = project.name;
}

export function syncDetailConnection(refs, wsStatus, attached) {
  const button = refs.detailSub?.querySelector('.rc-detail-conn');
  if (!button) return;
  const online = wsStatus === 'connected' && attached;
  const label = online ? '在线' : wsStatus === 'connected' ? '宿主离线，仅历史'
    : wsStatus === 'connecting' || wsStatus === 'reconnecting' ? '重连中' : '离线';
  button.firstElementChild.setAttribute('data-state', online ? 'connected' : 'error');
  button.title = `${label} · 查看连接与宿主状态`;
  button.setAttribute('aria-label', button.title);
}

export function renderDetailTimeline({
  state,
  refs,
  onSelectConversation,
  onApprove = null,
  onProceedArtifact = null,
  onOpenArtifact = null,
  onDownloadFile = null,
  onPreviewFile = null,
  resolveImageUrl = null,
  getCachedImageUrl = null,
  onOpenGitDiff = null,
  onLoadOlder = null,
  loadingOlder = false,
  onTapConnStatus = null,
  onTapProject = null,
}) {
  const cid = state.selectedId;
  const convo = findConversationMeta(state, cid);
  const snap = cid ? state.snapshots.get(cid) : null;
  const streamEntry = cid ? state.streams.get(cid) : null;
  const streamText =
    typeof streamEntry === 'string' ? streamEntry : streamEntry?.text ?? streamEntry?.streamingText ?? snap?.streamingText ?? '';
  const streamThinking = typeof streamEntry === 'object' && streamEntry ? streamEntry.thinkingText || '' : '';
  const tl = refs.timeline;

  if (refs.detailEngineBadge) {
    syncEngineBadgeEl(refs.detailEngineBadge, state.activeEngine);
  }
  if (!cid) {
    refs.detailTitle.textContent = '请选择一个会话';
    clearNode(refs.detailSub);
    if (refs.detailEngineBadge) refs.detailSub.appendChild(refs.detailEngineBadge);
    resetTimelineSlots(getTimelineCache(tl));
    clearNode(tl);
    tl.appendChild(
      div(
        'rc-empty rc-empty-card',
        div('rc-empty-title', 'AGY Studio Remote 工作台'),
        div('', '从左侧选择一个会话以查看消息时间线、工具调用与实时流。'),
        div(
          'rc-empty-shortcuts rc-desktop-only',
          ...[
            ['⌘K', '搜索会话'],
            ['⌘B', '切换侧栏'],
            ['⌘.', '切换概览'],
          ].map(([k, l]) => span('rc-kbd-hint', null, null, el('kbd', { className: 'rc-kbd', text: k }), l))
        )
      )
    );
    return;
  }

  refs.detailTitle.textContent = convo?.title || convo?.summary || cid;
  clearNode(refs.detailSub);
  const turnActive = isConversationTurnActive(convo, snap, streamEntry);
  const bgActive = !turnActive && hasBackgroundTasks(convo, snap, state.conversations);
  const runInfo = bgActive ? { label: '后台任务', tone: 'info' } : normalizeRunStatus(snap?.status ?? convo?.status);
  const wtMeta = state.studioOverview?.worktreeByCid?.[cid] || null;
  appendNodes(
    refs.detailSub,
    refs.detailEngineBadge || null,
    pill(runInfo.label, runInfo.tone),
    btn('rc-detail-conn rc-mobile-only', null, onTapConnStatus, {}, span('rc-brand-dot', null, { 'aria-hidden': 'true' })),
    btn('rc-detail-project rc-mobile-only', null, (ev) => onTapProject?.(ev.currentTarget.textContent), { dir: 'auto' }),
    span('rc-mono rc-detail-cid', cid.slice(0, 13)),
    wtMeta?.branch
      ? onOpenGitDiff
        ? btn(
            'rc-pill rc-branch-pill is-clickable',
            null,
            () => onOpenGitDiff({ cascadeId: cid, projectId: wtMeta?.projectId || '' }),
            { 'data-tone': 'info', title: '查看当前分支 Git 变更与 Diff', 'aria-label': `查看 Git 变更 · ${wtMeta.branch}` },
            createSvgIcon('git', { size: 12 }), span('', wtMeta.branch)
          )
        : pill(`⎇ ${wtMeta.branch}`, 'info', 'rc-branch-pill')
      : null,
    snap?.source ? span('rc-detail-source', `来源: ${snap.source}`) : null
  );

  syncDetailProject(refs, state, convo);
  syncDetailConnection(refs, state.wsStatus, state.hostAttached);
  const cache = getTimelineCache(tl);
  const prevCid = tl.getAttribute('data-rendered-cid');
  const prevScrollTop = prevCid === cid ? tl.scrollTop : 0;
  if (prevCid === cid) captureOpenDetailsFromDom(tl, cid);
  const wasNearBottom = prevCid !== cid || tl.scrollHeight - tl.scrollTop - tl.clientHeight < 110;
  const activeEl = tl.ownerDocument?.activeElement || null;
  if (activeEl && activeEl.classList?.contains('rc-ask-writein') && tl.contains(activeEl) && prevCid === cid) return;
  tl.setAttribute('data-rendered-cid', cid);

  if (state.snapshotLoading && !snap && !streamText && !streamThinking) {
    clearNode(tl);
    resetTimelineSlots(cache);
    tl.appendChild(buildTimelineLoadingSkeleton());
    return;
  }
  if (state.snapshotError && !snap) {
    clearNode(tl);
    resetTimelineSlots(cache);
    tl.appendChild(div('rc-error-banner', state.snapshotError));
    return;
  }

  const { historyEl, streamEl, liveEl } = ensureTimelineSlots(refs.timeline, cache);

  const role = state.identity?.role || 'observe';
  const canWrite = role === 'steer' || role === 'admin';
  const waiting = snap?.waitingSteps?.length ? snap.waitingSteps : convo?.waitingSteps || [];
  const subWaitingList = Array.isArray(convo?.waitingSubagents) ? convo.waitingSubagents : [];

  const studioPrefs = state.studioOverview?.studioPrefs || state.modelCatalog?.studioPrefs || {};
  const hideThinkingProse = studioPrefs.hideThinkingProse !== false;
  const quarantineEosLeaks = studioPrefs.quarantineEosLeaks !== false;

  const steps = Array.isArray(snap?.steps) ? snap.steps : [];
  const showEmptyPlaceholder = steps.length === 0 && !streamText && waiting.length === 0 && subWaitingList.length === 0;
  const nextBeforeIdxVal = Number.isInteger(snap?.nextBeforeIdx) ? snap.nextBeforeIdx : -1;
  cache.nextBeforeIdx = nextBeforeIdxVal > 0 ? nextBeforeIdxVal : null;

  const historySig = [
    cid,
    state.activeEngine || 'agy',
    snap?.rev ?? '',
    Number.isInteger(snap?.totalSteps) ? snap.totalSteps : '',
    Number.isInteger(snap?.lastStepIdx) ? snap.lastStepIdx : '',
    buildStepTailSig(steps),
    snap?.hasMore ? 1 : 0,
    nextBeforeIdxVal,
    onLoadOlder ? 1 : 0,
    loadingOlder ? 1 : 0,
    onOpenArtifact ? 1 : 0,
    onDownloadFile ? 1 : 0,
    hideThinkingProse ? 1 : 0,
    quarantineEosLeaks ? 1 : 0,
    state.themePref || '',
    state.palettePref || '',
    showEmptyPlaceholder ? 1 : 0,
  ].join('|');

  const historyChanged = cache.lastStepsRef !== steps || cache.historySig !== historySig;
  let execById = cache.execById;
  let planArgsById = cache.planArgsById;
  let lastPlannerText = cache.lastPlannerText;
  let lastToolCategory = cache.lastToolCategory;

  if (historyChanged) {
    if (prevCid === cid) {
      captureOpenDetailsFromDom(historyEl, cid);
    }
    const idxRes = buildToolExecutionIndex(steps);
    execById = idxRes.execById;
    planArgsById = idxRes.planArgsById;

    lastPlannerText = '';
    lastToolCategory = '';
    for (let i = steps.length - 1; i >= 0; i--) {
      const s = steps[i];
      if (!lastPlannerText && (s?.type === 'PLANNER_RESPONSE' || s?.type === '15')) {
        const rawLast = String(s.text || '');
        lastPlannerText = (!s.eosLeak && rawLast ? splitHallucinatedSystemTail(rawLast).cleanText : rawLast).trim();
      }
      if (!lastToolCategory && Array.isArray(s?.toolCalls) && s.toolCalls.length > 0) {
        const tc = s.toolCalls[s.toolCalls.length - 1];
        lastToolCategory = humanizeToolCategory(tc?.name || tc?.toolName);
      }
      if (lastPlannerText && lastToolCategory) break;
    }
    const histFrag = document.createDocumentFragment();
    const tailCommands = new Set();

    if (snap?.hasMore && Number.isInteger(snap?.nextBeforeIdx) && snap.nextBeforeIdx > 0 && onLoadOlder) {
      histFrag.appendChild(
        div(
          'rc-load-older-wrap',
          btnSm(
            'rc-load-older-btn',
            null,
            () => onLoadOlder(cid, snap.nextBeforeIdx),
            { 'data-loading': loadingOlder ? 'true' : 'false', disabled: Boolean(loadingOlder) },
            loadingOlder ? span('rc-mini-spinner', null, { 'aria-hidden': 'true' }) : null,
            span('', loadingOlder ? '正在加载更早消息…' : `加载更早消息（步骤 #${snap.nextBeforeIdx} 之前）`)
          )
        )
      );
    }

    if (!steps.length && !streamText && !waiting.length && !subWaitingList.length) {
      histFrag.appendChild(div('rc-empty', '该会话暂无可显示步骤。'));
    } else {
      let activityBatch = [];
      let errorBatch = [];
      const flushActivity = () => {
        if (!activityBatch.length) return;
        const g = renderActivityGroup(activityBatch, {
          hideThinkingProse,
          execById,
          planArgsById,
          cid,
          groupKey: `act:${activityBatch[0]?.idx ?? 'x'}`,
        });
        if (g) histFrag.appendChild(g);
        activityBatch = [];
      };
      const flushErrors = () => {
        if (!errorBatch.length) return;
        histFrag.appendChild(renderErrorGroup(errorBatch, { cid, groupKey: `err:${errorBatch[0]?.idx ?? 'x'}` }));
        errorBatch = [];
      };
      for (const step of steps) {
        if (!step || isInternalSystemStep(step)) continue;
        if (!step.eosLeak && isActivityStep(step)) {
          if (!isVisibleActivityStep(step, hideThinkingProse)) continue;
          if (isThinkingOnlyStep(step)) {
            flushActivity();
            flushErrors();
            const thinkGroup = renderActivityGroup([step], {
              hideThinkingProse,
              execById,
              planArgsById,
              cid,
              groupKey: `think:${step.itemId || (step.idx ?? 'x')}`,
            });
            if (thinkGroup) histFrag.appendChild(thinkGroup);
            continue;
          }
          flushErrors();
          activityBatch.push(step);
          continue;
        }
        if (isErrorStep(step)) {
          flushActivity();
          errorBatch.push(step);
          continue;
        }
        flushActivity();
        flushErrors();
        histFrag.appendChild(
          renderStepCard(step, {
            hideThinkingProse,
            compact: true,
            onOpenArtifact,
            onDownloadFile,
            onPreviewFile,
            resolveImageUrl,
            getCachedImageUrl,
            onSelectConversation,
            cid,
            execById,
            planArgsById,
          })
        );
      }
      if (state.activeEngine === 'codex' && activityBatch.length) {
        const calls = activityBatch.flatMap((s) => s.toolCalls || []);
        for (const tc of calls) if (tc?.id && tc.name === 'commandExecution') tailCommands.add(String(tc.id));
      }
      flushActivity();
      flushErrors();
    }

    cache.tailCommands = tailCommands;
    clearNode(historyEl);
    historyEl.appendChild(histFrag);
    cache.lastStepsRef = steps;
    cache.historySig = historySig;
    cache.execById = execById;
    cache.planArgsById = planArgsById;
    cache.lastPlannerText = lastPlannerText;
    cache.lastToolCategory = lastToolCategory;
  }

  const isLiveRunning = turnActive;
  const rawStreamText = String(streamText || '');
  const splitStream = rawStreamText ? splitHallucinatedSystemTail(rawStreamText) : null;
  const visibleStreamText = splitStream ? splitStream.cleanText : '';
  const streamLeak = splitStream?.hasLeak
    ? { lines: Math.max(1, Number(splitStream.leakedLines || 1)), preview: splitStream.leakedText.slice(0, 2048) }
    : null;
  const duplicatesLastStep =
    Boolean(rawStreamText) &&
    Boolean(lastPlannerText) &&
    (rawStreamText.trim() === lastPlannerText || (Boolean(visibleStreamText) && visibleStreamText.trim() === lastPlannerText));
  const visibleStreamThinking = hideThinkingProse ? '' : streamThinking;

  const hasLiveStreamCard = Boolean(
    isLiveRunning && (visibleStreamText || streamLeak || visibleStreamThinking) && !duplicatesLastStep
  );

  const streamMdOpts =
    onOpenArtifact || onDownloadFile || onPreviewFile || onSelectConversation
      ? { onOpenArtifact, onDownloadFile, onPreviewFile, onSelectConversation }
      : null;
  patchStreamSlot(streamEl, cache, {
    cid,
    hasLiveStreamCard,
    visibleStreamText,
    visibleStreamThinking,
    streamLeak, streamMdOpts,
  });

  const frag = document.createDocumentFragment();
  const tailCommands = cache.tailCommands || new Set();
  const liveExec = collectLiveExecutionState({ steps, snap, execById, planArgsById, state, convo, cid });
  // The last command card already exposes its progress and expandable output.
  const alreadyShown = !hasLiveStreamCard && !liveExec.runningSubagents.length && !liveExec.latestChecklist &&
    !liveExec.latestFocus && !liveExec.isThinking && liveExec.runningTasks.length > 0 &&
    liveExec.runningTasks.every((task) => !task.terminalTitle && tailCommands.has(task.key));
  const livePanel = !alreadyShown && renderLiveExecutionPanel({
    cid,
    isLiveRunning: turnActive && !hasLiveStreamCard && !waiting.length,
    backgroundRunning: bgActive,
    lastToolCategory,
    ...liveExec,
    onSelectConversation,
  });
  if (livePanel) frag.appendChild(livePanel);

  const pendingArtifacts = Array.isArray(snap?.pendingArtifacts)
    ? snap.pendingArtifacts.filter((a) => a && (a.fileName || a.title || a.uri))
    : [];
  const hostOnline = Boolean(state.hostAttached && state.wsStatus === 'connected');
  const canShowProceed = Boolean(!turnActive && waiting.length === 0);
  const busyProceedUri = String(state.proceedingArtifactUri || '');
  for (const art of pendingArtifacts) {
    const title = art.title || art.fileName || '文档';
    const openArt = () => {
      if (onOpenArtifact && cid && art.fileName && /\.md$/i.test(art.fileName)) {
        onOpenArtifact(cid, art.fileName);
      } else if (onPreviewFile && (art.path || art.uri)) {
        onPreviewFile(art.path || art.uri, art.fileName || title);
      }
    };
    const showProceedBtn = Boolean(art.requestFeedback && canShowProceed);
    const isBusyThis = Boolean(busyProceedUri && busyProceedUri === art.uri);
    const disableProceed = Boolean(!canWrite || !hostOnline || !onProceedArtifact || Boolean(busyProceedUri));
    frag.appendChild(
      el(
        'div',
        { className: 'rc-artifact-card', 'data-request-feedback': art.requestFeedback ? 'true' : 'false' },
        el(
          'button',
          {
            type: 'button',
            className: 'rc-artifact-card-body',
            onClick: openArt,
            title: `查看文档 ${art.fileName || title}`,
          },
          div(
            'rc-artifact-card-head',
            span('rc-artifact-card-title', null, null, createSvgIcon('doc', { size: 15 }), span('', title)),
            span('rc-artifact-card-open', '查看 ›')
          ),
          art.summary ? div('rc-artifact-card-sum', art.summary) : null
        ),
        showProceedBtn
          ? div(
              'rc-artifact-card-foot',
              btn(
                'rc-artifact-proceed-btn',
                null,
                () => onProceedArtifact?.(cid, art),
                { disabled: disableProceed, 'data-busy': isBusyThis ? 'true' : 'false' },
                isBusyThis ? span('rc-mini-spinner', null, { 'aria-hidden': 'true' }) : null,
                span('', isBusyThis ? '正在确认执行…' : '确认执行')
              ),
              !canWrite
                ? span('rc-artifact-card-hint', '只读模式无法执行')
                : !hostOnline
                  ? span('rc-artifact-card-hint', '桌面端离线')
                  : null
            )
          : null
      )
    );
  }

  for (const card of renderWaitingCards(waiting, {
    canWrite,
    hostAttached: Boolean(state.hostAttached && state.wsStatus === 'connected'),
    busyHash: (state.approvingByCid instanceof Map ? state.approvingByCid.get(cid) : '') || state.approvingHash || '',
    onApprove,
  })) {
    frag.appendChild(card);
  }
  for (const sub of subWaitingList) {
    if (!sub?.id || !Array.isArray(sub.waitingSteps) || !sub.waitingSteps.length) continue;
    frag.appendChild(
      div(
        'rc-waiting-card',
        div(
          'rc-waiting-head',
          span('', `⏳ 子代理等待审批 · ${sub.title || sub.summary || sub.id.slice(0, 8)}`),
          pill(`${sub.waitingSteps.length} 项`, 'warn')
        ),
        sub.waitingSteps[0]?.commandLine ? preEl(String(sub.waitingSteps[0].commandLine)) : null,
        div('rc-dock-group', btnSm('', '查看并实时跟踪该子代理', () => onSelectConversation(sub.id)))
      )
    );
  }

  clearNode(liveEl);
  liveEl.appendChild(frag);
  if (wasNearBottom) tl.scrollTop = tl.scrollHeight;
  else if (prevCid === cid) tl.scrollTop = prevScrollTop;
}
