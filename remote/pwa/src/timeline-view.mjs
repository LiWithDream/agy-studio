/**
 * AGY Studio Remote PWA — Conversation Timeline, Step Cards & Waiting Step Cards
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import { SILENT_RESUME_SENTINEL } from '../../shared/protocol.mjs';
import { splitHallucinatedSystemTail } from '../../../studio/shared/eos-leak-guard.mjs';
import {
  appendNodes,
  btn,
  buildTimelineLoadingSkeleton,
  clearNode,
  copyTextWithFeedback,
  el,
  findConversationMeta,
  formatTime,
  hasBackgroundTasks,
  isConversationTurnActive,
  normalizeRunStatus,
  normalizeStepStatus,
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
  isVisibleActivityStep,
  makeTrackedDetails,
  renderActivityGroup,
  renderLiveExecutionPanel,
} from './timeline-tools.mjs';
import { isErrorStep, renderErrorGroup, renderWaitingCards } from './timeline-waiting.mjs';

export { renderSafeMarkdown, renderWaitingCards };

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

function patchStreamSlot(streamEl, cache, { cid, hasLiveStreamCard, visibleStreamText, visibleStreamThinking, streamLeak }) {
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
      const nextMd = renderSafeMarkdown(visibleStreamText);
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

const STEP_ROLE_MAP = {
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
  { hideThinkingProse = false, compact = false, onOpenArtifact = null, onDownloadFile = null, cid = '', execById = null, planArgsById = null } = {}
) {
  const typeStr = String(step.type || 'STEP');
  const statusInfo = normalizeStepStatus(step.status);
  const [roleLabel, roleAttr] = Object.hasOwn(STEP_ROLE_MAP, typeStr) ? STEP_ROLE_MAP[typeStr] : [typeStr, 'system'];

  if (roleAttr === 'checkpoint' && compact) {
    return el('div.rc-checkpoint-divider', { 'data-type': typeStr, 'data-role': 'checkpoint' }, el('span.rc-checkpoint-label', '上下文已压缩 (/compact)'));
  }
  if (roleAttr === 'user' && compact && String(step.text || '').startsWith(SILENT_RESUME_SENTINEL)) {
    return el('div.rc-checkpoint-divider', { 'data-type': typeStr, 'data-role': 'user' }, el('span.rc-checkpoint-label', '已触发静默续跑'));
  }

  const isDoneStep = statusInfo.label === 'DONE';
  const hasVisibleErrorBody = Boolean(
    String(step.text || '').trim() ||
      step.error ||
      (step.thinking && !hideThinkingProse) ||
      (Array.isArray(step.toolCalls) && step.toolCalls.length > 0) ||
      step.mediaCount > 0
  );
  const card = el('article.rc-step', {
    'data-type': typeStr,
    'data-role': roleAttr,
    ...(compact ? { 'data-compact': 'true' } : {}),
    ...(compact && roleAttr === 'error' && !hasVisibleErrorBody ? { 'data-empty': 'true' } : {}),
  });

  const useCompactChatBubble = compact && (roleAttr === 'user' || roleAttr === 'assistant');
  if (!useCompactChatBubble) {
    card.appendChild(
      el(
        'div.rc-step-head',
        el('span.rc-step-role', `${roleLabel} #${step.idx ?? '?'}`),
        el(
          'div.rc-dock-group',
          step.createdAt ? el('span.rc-step-time', formatTime(step.createdAt)) : null,
          !isDoneStep || !compact
            ? el(`span.rc-pill.rc-step-status-pill${isDoneStep ? '.is-done' : ''}`, { 'data-tone': statusInfo.tone }, statusInfo.label)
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
        el(compact ? 'summary.rc-activity-summary' : 'summary', compact ? `思考过程 (${thinkingText.length} 字)` : `Thinking 思考过程 (${thinkingText.length} 字符，点击展开)`),
        el(compact ? 'div.rc-activity-body' : 'div.rc-details-body', el('pre.rc-pre', thinkingText))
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

  if (step.mediaCount > 0) {
    const namesHint = Array.isArray(step.mediaNames) && step.mediaNames.length > 0 ? step.mediaNames.join(', ') : '';
    card.appendChild(el('div.rc-step-media-badge', namesHint ? { title: namesHint } : {}, `🖼 附带 ${step.mediaCount} 张图片`));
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
    card.appendChild(renderSafeMarkdown(displayText, onOpenArtifact || onDownloadFile ? { onOpenArtifact, onDownloadFile } : null));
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
    card.appendChild(el('pre.rc-pre', typeof step.error === 'string' ? step.error : JSON.stringify(step.error, null, 2)));
  }

  const showAssistantCopy = useCompactChatBubble && roleAttr === 'assistant' && Boolean(String(displayText || '').trim());
  if (useCompactChatBubble && (step.createdAt || !isDoneStep || showAssistantCopy)) {
    const copyReplyBtn = showAssistantCopy
      ? btn('rc-step-copy', '复制', () => copyTextWithFeedback(copyReplyBtn, displayText), { title: '复制整条回复' })
      : null;
    card.appendChild(
      el(
        'div.rc-step-foot',
        copyReplyBtn,
        !isDoneStep ? el('span.rc-pill.rc-step-status-pill', { 'data-tone': statusInfo.tone }, statusInfo.label) : null,
        step.createdAt ? el('span.rc-step-time', formatTime(step.createdAt)) : null
      )
    );
  }

  return card;
}

export function renderDetailTimeline({
  state,
  refs,
  onSelectConversation,
  onApprove = null,
  onOpenArtifact = null,
  onDownloadFile = null,
  onOpenGitDiff = null,
  onLoadOlder = null,
  loadingOlder = false,
  onTapConnStatus = null,
}) {
  const cid = state.selectedId;
  const convo = findConversationMeta(state, cid);
  const snap = cid ? state.snapshots.get(cid) : null;
  const streamEntry = cid ? state.streams.get(cid) : null;
  const streamText =
    typeof streamEntry === 'string'
      ? streamEntry
      : streamEntry?.text ?? streamEntry?.streamingText ?? snap?.streamingText ?? '';
  const streamThinking = typeof streamEntry === 'object' && streamEntry ? streamEntry.thinkingText || '' : '';

  const cache = getTimelineCache(refs.timeline);
  cache.callbacks = {
    onSelectConversation,
    onApprove,
    onOpenArtifact,
    onDownloadFile,
    onOpenGitDiff,
    onLoadOlder,
    onTapConnStatus,
  };

  if (!cid) {
    refs.detailTitle.textContent = '请选择一个会话';
    clearNode(refs.detailSub);
    refs.timeline.removeAttribute('data-rendered-cid');
    clearNode(refs.timeline);
    resetTimelineSlots(cache);
    cache.mode = 'empty';
    cache.cid = '';
    cache.headerSig = '';
    refs.timeline.appendChild(
      el(
        'div.rc-empty.rc-empty-card',
        el('div.rc-empty-title', 'AGY Studio Remote 工作台'),
        el('div', '从左侧选择一个会话以查看消息时间线、工具调用与实时流。'),
        el(
          'div.rc-empty-shortcuts.rc-desktop-only',
          ...[
            ['⌘K', '搜索会话'],
            ['⌘B', '切换侧栏'],
            ['⌘.', '切换概览'],
          ].map(([k, lbl]) => el('span.rc-kbd-hint', el('kbd.rc-kbd', k), lbl))
        )
      )
    );
    return;
  }

  const titleText = convo?.title || convo?.summary || cid;
  if (refs.detailTitle.textContent !== titleText) refs.detailTitle.textContent = titleText;
  const turnActive = isConversationTurnActive(convo, snap, streamEntry);
  const bgActive = !turnActive && hasBackgroundTasks(convo, snap);
  const runInfo = bgActive ? { label: '后台任务', tone: 'info' } : normalizeRunStatus(snap?.status ?? convo?.status);
  const wtMeta = state.studioOverview?.worktreeByCid?.[cid] || null;
  const connBadge =
    state.wsStatus === 'connected'
      ? state.hostAttached
        ? { tone: 'ok', text: '在线' }
        : { tone: 'warn', text: '仅历史' }
      : state.wsStatus === 'connecting' || state.wsStatus === 'reconnecting'
        ? { tone: 'warn', text: '重连中' }
        : { tone: 'danger', text: '离线' };
  cache.cid = cid;
  cache.wtProjectId = wtMeta?.projectId || '';
  const headerSig = `${cid}|${runInfo.tone}|${runInfo.label}|${connBadge.tone}|${connBadge.text}|${wtMeta?.branch || ''}|${cache.wtProjectId}|${onOpenGitDiff ? 1 : 0}|${snap?.source || ''}`;
  if (cache.headerSig !== headerSig || !refs.detailSub.firstChild) {
    clearNode(refs.detailSub);
    appendNodes(
      refs.detailSub,
      el('span.rc-pill', { 'data-tone': runInfo.tone }, runInfo.label),
      btn('rc-pill rc-detail-conn-pill rc-mobile-only', connBadge.text, (ev) => cache.callbacks.onTapConnStatus?.(ev), {
        'data-tone': connBadge.tone,
        title: '连接与宿主状态',
      }),
      el('span.rc-mono.rc-detail-cid', cid.slice(0, 13)),
      wtMeta?.branch
        ? onOpenGitDiff
          ? btn(
              'rc-pill rc-branch-pill is-clickable',
              el('span.rc-branch-pill-label', `⎇ ${wtMeta.branch}`),
              () => cache.callbacks.onOpenGitDiff?.({ cascadeId: cache.cid, projectId: cache.wtProjectId }),
              { 'data-tone': 'info', title: '查看当前分支 Git 变更与 Diff' }
            )
          : el('span.rc-pill.rc-branch-pill', { 'data-tone': 'info' }, el('span.rc-branch-pill-label', `⎇ ${wtMeta.branch}`))
        : null,
      snap?.source ? el('span.rc-detail-source', `来源: ${snap.source}`) : null
    );
    cache.headerSig = headerSig;
  }

  const prevCid = refs.timeline.getAttribute('data-rendered-cid');
  const prevScrollTop = prevCid === cid ? refs.timeline.scrollTop : 0;
  const wasNearBottom = prevCid !== cid || refs.timeline.scrollHeight - refs.timeline.scrollTop - refs.timeline.clientHeight < 110;

  const activeEl = refs.timeline.ownerDocument?.activeElement || null;
  if (activeEl?.classList?.contains('rc-ask-writein') && refs.timeline.contains(activeEl) && prevCid === cid) return;
  refs.timeline.setAttribute('data-rendered-cid', cid);

  if (state.snapshotLoading && !snap) {
    if (cache.mode !== 'loading' || prevCid !== cid || !refs.timeline.firstChild) {
      clearNode(refs.timeline);
      resetTimelineSlots(cache);
      cache.mode = 'loading';
      refs.timeline.appendChild(buildTimelineLoadingSkeleton());
    }
    return;
  }

  if (state.snapshotError && !snap) {
    clearNode(refs.timeline);
    resetTimelineSlots(cache);
    cache.mode = 'error';
    refs.timeline.appendChild(el('div.rc-error-banner', state.snapshotError));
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
    const delegatedOpenArtifact = onOpenArtifact ? (c, f) => cache.callbacks.onOpenArtifact?.(c, f) : null;
    const delegatedDownloadFile = onDownloadFile ? (h) => cache.callbacks.onDownloadFile?.(h) : null;

    if (snap?.hasMore && nextBeforeIdxVal > 0 && onLoadOlder) {
      histFrag.appendChild(
        el(
          'div.rc-load-older-wrap',
          btn(
            'rc-btn is-sm rc-load-older-btn',
            [
              loadingOlder ? el('span.rc-mini-spinner', { 'aria-hidden': 'true' }) : null,
              el('span', loadingOlder ? '正在加载更早消息…' : `加载更早消息（步骤 #${nextBeforeIdxVal} 之前）`),
            ],
            () => cache.callbacks.onLoadOlder?.(cache.cid, cache.nextBeforeIdx),
            { 'data-loading': loadingOlder ? 'true' : 'false', disabled: Boolean(loadingOlder) }
          )
        )
      );
    }

    if (showEmptyPlaceholder) {
      histFrag.appendChild(el('div.rc-empty', '该会话暂无可显示步骤。'));
    } else if (steps.length > 0) {
      let activityBatch = [];
      let errorBatch = [];
      const flushActivity = () => {
        if (activityBatch.length === 0) return;
        const firstIdx = activityBatch[0]?.idx ?? 'x';
        const groupEl = renderActivityGroup(activityBatch, {
          hideThinkingProse,
          execById,
          planArgsById,
          cid,
          groupKey: `act:${firstIdx}`,
        });
        if (groupEl) histFrag.appendChild(groupEl);
        activityBatch = [];
      };
      const flushErrors = () => {
        if (errorBatch.length === 0) return;
        const firstIdx = errorBatch[0]?.idx ?? 'x';
        histFrag.appendChild(renderErrorGroup(errorBatch, { cid, groupKey: `err:${firstIdx}` }));
        errorBatch = [];
      };

      for (const step of steps) {
        if (!step) continue;
        if (isInternalSystemStep(step)) {
          continue;
        }
        if (!step.eosLeak && isActivityStep(step)) {
          if (!isVisibleActivityStep(step, hideThinkingProse)) {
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
            onOpenArtifact: delegatedOpenArtifact,
            onDownloadFile: delegatedDownloadFile,
            cid,
            execById,
            planArgsById,
          })
        );
      }
      flushActivity();
      flushErrors();
    }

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

  patchStreamSlot(streamEl, cache, {
    cid,
    hasLiveStreamCard,
    visibleStreamText,
    visibleStreamThinking,
    streamLeak,
  });

  const hostOnline = Boolean(state.hostAttached && state.wsStatus === 'connected');
  const busyHash =
    (state.approvingByCid instanceof Map ? state.approvingByCid.get(cid) : '') || state.approvingHash || '';
  const waitingSig = waiting.map((w) => `${w?.waitingStepHash || ''}:${w?.stepIndex ?? ''}`).join(',');
  const subWaitingSig = subWaitingList
    .map((s) => `${s?.id || ''}:${Array.isArray(s?.waitingSteps) ? s.waitingSteps.length : 0}:${s?.waitingSteps?.[0]?.commandLine || ''}`)
    .join(',');
  const runningSubSig = Array.isArray(convo?.runningSubagents)
    ? convo.runningSubagents.map((s) => `${s?.id || ''}:${s?.status || ''}:${s?.stepCount ?? ''}`).join(',')
    : '';
  const activeOlderLen = Array.isArray(snap?.activeOlderTasks) ? snap.activeOlderTasks.length : 0;
  const activeIdxLen = Array.isArray(snap?.activeStepIndices) ? snap.activeStepIndices.length : 0;
  const planSig = snap?.latestStepPlan
    ? `${snap.latestStepPlan.stepIdx}:${snap.latestStepPlan.hasLaterUserTurn ? 1 : 0}:${snap.latestStepPlan.items?.length || 0}`
    : '';
  const liveSig = [
    historySig,
    isLiveRunning ? 1 : 0,
    hasLiveStreamCard ? 1 : 0,
    bgActive ? 1 : 0,
    canWrite ? 1 : 0,
    hostOnline ? 1 : 0,
    busyHash,
    waitingSig,
    subWaitingSig,
    runningSubSig,
    activeOlderLen,
    activeIdxLen,
    planSig,
  ].join('|');

  const liveChanged =
    historyChanged || cache.lastSnapRef !== snap || cache.lastConvsRef !== state.conversations || cache.liveSig !== liveSig;

  if (liveChanged) {
    if (prevCid === cid) {
      captureOpenDetailsFromDom(liveEl, cid);
    }
    const liveFrag = document.createDocumentFragment();
    const delegatedSelect = (targetCid, opts) => cache.callbacks.onSelectConversation?.(targetCid, opts);
    const delegatedApprove = (w, dec, extra) => cache.callbacks.onApprove?.(w, dec, extra);

    const liveExec = collectLiveExecutionState({ steps, snap, execById, planArgsById, state, convo, cid });
    const livePanel = renderLiveExecutionPanel({
      cid,
      isLiveRunning: isLiveRunning && !hasLiveStreamCard && waiting.length === 0,
      backgroundRunning: bgActive,
      lastToolCategory,
      runningTasks: liveExec.runningTasks,
      runningSubagents: liveExec.runningSubagents,
      latestFocus: liveExec.latestFocus,
      latestChecklist: liveExec.latestChecklist,
      onSelectConversation: delegatedSelect,
    });
    if (livePanel) {
      liveFrag.appendChild(livePanel);
    }

    for (const card of renderWaitingCards(waiting, {
      canWrite,
      hostAttached: hostOnline,
      busyHash,
      onApprove: delegatedApprove,
    })) {
      liveFrag.appendChild(card);
    }

    for (const sub of subWaitingList) {
      if (!sub?.id || !Array.isArray(sub.waitingSteps) || sub.waitingSteps.length === 0) continue;
      const firstW = sub.waitingSteps[0];
      liveFrag.appendChild(
        el(
          'div.rc-waiting-card',
          el(
            'div.rc-waiting-head',
            el('span', `⏳ 子代理等待审批 · ${sub.title || sub.summary || sub.id.slice(0, 8)}`),
            el('span.rc-pill', { 'data-tone': 'warn' }, `${sub.waitingSteps.length} 项`)
          ),
          firstW?.commandLine ? el('pre.rc-pre', String(firstW.commandLine)) : null,
          el('div.rc-dock-group', btn('rc-btn is-sm', '查看并实时跟踪该子代理', () => delegatedSelect(sub.id)))
        )
      );
    }

    clearNode(liveEl);
    liveEl.appendChild(liveFrag);
    cache.liveSig = liveSig;
    cache.lastSnapRef = snap;
    cache.lastConvsRef = state.conversations;
  }

  if (wasNearBottom) {
    refs.timeline.scrollTop = refs.timeline.scrollHeight;
  } else if (prevCid === cid) {
    refs.timeline.scrollTop = prevScrollTop;
  }
}
