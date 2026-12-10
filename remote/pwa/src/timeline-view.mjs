/**
 * AGY Studio Remote PWA — Conversation Timeline, Step Cards & Waiting Step Cards
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import { SILENT_RESUME_SENTINEL } from '../../shared/protocol.mjs';
import { splitHallucinatedSystemTail } from '../../../studio/shared/eos-leak-guard.mjs';
import {
  appendNodes,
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

export function renderStepCard(
  step,
  { hideThinkingProse = false, compact = false, onOpenArtifact = null, onDownloadFile = null, cid = '', execById = null, planArgsById = null } = {}
) {
  const typeStr = String(step.type || 'STEP');
  const statusInfo = normalizeStepStatus(step.status);

  let roleLabel = typeStr;
  let roleAttr = 'system';
  if (typeStr === 'USER_INPUT' || typeStr === '14') {
    roleLabel = '用户';
    roleAttr = 'user';
  } else if (typeStr === 'PLANNER_RESPONSE' || typeStr === '15') {
    roleLabel = '助手';
    roleAttr = 'assistant';
  } else if (typeStr === 'TOOL_CALL' || typeStr === 'GENERIC' || typeStr === '132') {
    roleLabel = '工具调用';
    roleAttr = 'tool';
  } else if (typeStr === 'ERROR_MESSAGE' || typeStr === '17') {
    roleLabel = '错误';
    roleAttr = 'error';
  } else if (typeStr === 'CHECKPOINT' || typeStr === '23') {
    roleLabel = '上下文已压缩';
    roleAttr = 'checkpoint';
  } else if (typeStr === 'SYSTEM_MESSAGE' || typeStr === '101') {
    roleLabel = '系统';
    roleAttr = 'system';
  }

  if (roleAttr === 'checkpoint' && compact) {
    return el(
      'div',
      { className: 'rc-checkpoint-divider', 'data-type': typeStr, 'data-role': 'checkpoint' },
      el('span', { className: 'rc-checkpoint-label', text: '上下文已压缩 (/compact)' })
    );
  }

  if (roleAttr === 'user' && compact && String(step.text || '').startsWith(SILENT_RESUME_SENTINEL)) {
    return el(
      'div',
      { className: 'rc-checkpoint-divider', 'data-type': typeStr, 'data-role': 'user' },
      el('span', { className: 'rc-checkpoint-label', text: '已触发静默续跑' })
    );
  }

  const isDoneStep = statusInfo.label === 'DONE';
  const hasVisibleErrorBody = Boolean(
    String(step.text || '').trim() ||
      step.error ||
      (step.thinking && !hideThinkingProse) ||
      (Array.isArray(step.toolCalls) && step.toolCalls.length > 0) ||
      step.mediaCount > 0
  );
  const isCompactEmptyError = compact && roleAttr === 'error' && !hasVisibleErrorBody;
  const card = el('article', {
    className: 'rc-step',
    'data-type': typeStr,
    'data-role': roleAttr,
    ...(compact ? { 'data-compact': 'true' } : {}),
    ...(isCompactEmptyError ? { 'data-empty': 'true' } : {}),
  });

  const useCompactChatBubble = compact && (roleAttr === 'user' || roleAttr === 'assistant');

  if (!useCompactChatBubble) {
    card.appendChild(
      el(
        'div',
        { className: 'rc-step-head' },
        el('span', { className: 'rc-step-role', text: `${roleLabel} #${step.idx ?? '?'}` }),
        el(
          'div',
          { className: 'rc-dock-group' },
          step.createdAt ? el('span', { className: 'rc-step-time', text: formatTime(step.createdAt) }) : null,
          !isDoneStep || !compact
            ? el('span', {
                className: `rc-pill rc-step-status-pill${isDoneStep ? ' is-done' : ''}`,
                'data-tone': statusInfo.tone,
                text: statusInfo.label,
              })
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
        el(
          'div',
          { className: compact ? 'rc-activity-body' : 'rc-details-body' },
          el('pre', { className: 'rc-pre', text: thinkingText })
        )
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
    card.appendChild(
      el('div', {
        className: 'rc-step-media-badge',
        ...(namesHint ? { title: namesHint } : {}),
        text: `🖼 附带 ${step.mediaCount} 张图片`,
      })
    );
  }

  let displayText = step.text ? String(step.text) : '';
  let displayEosLeak = roleAttr === 'assistant' ? step.eosLeak || null : null;
  if (roleAttr === 'assistant' && !displayEosLeak && displayText) {
    const split = splitHallucinatedSystemTail(displayText);
    if (split.hasLeak) {
      displayText = split.cleanText;
      displayEosLeak = {
        lines: Math.max(1, Number(split.leakedLines || 1)),
        preview: split.leakedText.slice(0, 2048),
      };
    }
  }

  if (displayText) {
    const mdOpts = onOpenArtifact || onDownloadFile ? { onOpenArtifact, onDownloadFile } : null;
    card.appendChild(renderSafeMarkdown(displayText, mdOpts));
  }

  if (roleAttr === 'assistant' && displayEosLeak) {
    const leakLines = Math.max(1, Number(displayEosLeak.lines || 1));
    const leakPreview = String(displayEosLeak.preview || '');
    card.appendChild(
      makeTrackedDetails(
        { className: 'rc-activity-group rc-eos-leak-fold' },
        `eosleak:${step.idx ?? 'x'}`,
        cid,
        el('summary', {
          className: 'rc-activity-summary',
          text: `已自动折叠模型越界续写片段（约 ${leakLines} 行）`,
        }),
        el(
          'div',
          { className: compact ? 'rc-activity-body' : 'rc-details-body' },
          el('pre', { className: 'rc-pre', text: leakPreview })
        )
      )
    );
  }

  if ((!compact || roleAttr !== 'assistant') && Array.isArray(step.toolCalls) && step.toolCalls.length > 0) {
    for (const tc of step.toolCalls) {
      card.appendChild(buildToolDetailsRow(tc));
    }
  }

  if (step.error) {
    const errText = typeof step.error === 'string' ? step.error : JSON.stringify(step.error, null, 2);
    card.appendChild(el('pre', { className: 'rc-pre', text: errText }));
  }

  const showAssistantCopy =
    useCompactChatBubble && roleAttr === 'assistant' && Boolean(String(displayText || '').trim());
  if (useCompactChatBubble && (step.createdAt || !isDoneStep || showAssistantCopy)) {
    const copyReplyBtn = showAssistantCopy
      ? el('button', {
          type: 'button',
          className: 'rc-step-copy',
          title: '复制整条回复',
          text: '复制',
          onClick: () => copyTextWithFeedback(copyReplyBtn, displayText),
        })
      : null;
    card.appendChild(
      el(
        'div',
        { className: 'rc-step-foot' },
        copyReplyBtn,
        !isDoneStep
          ? el('span', {
              className: 'rc-pill rc-step-status-pill',
              'data-tone': statusInfo.tone,
              text: statusInfo.label,
            })
          : null,
        step.createdAt ? el('span', { className: 'rc-step-time', text: formatTime(step.createdAt) }) : null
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

  if (!cid) {
    refs.detailTitle.textContent = '请选择一个会话';
    clearNode(refs.detailSub);
    clearNode(refs.timeline);
    refs.timeline.appendChild(
      el(
        'div',
        { className: 'rc-empty rc-empty-card' },
        el('div', { className: 'rc-empty-title', text: 'AGY Studio Remote 工作台' }),
        el('div', { text: '从左侧选择一个会话以查看消息时间线、工具调用与实时流。' }),
        el(
          'div',
          { className: 'rc-empty-shortcuts rc-desktop-only' },
          el('span', { className: 'rc-kbd-hint' }, el('kbd', { className: 'rc-kbd', text: '⌘K' }), '搜索会话'),
          el('span', { className: 'rc-kbd-hint' }, el('kbd', { className: 'rc-kbd', text: '⌘B' }), '切换侧栏'),
          el('span', { className: 'rc-kbd-hint' }, el('kbd', { className: 'rc-kbd', text: '⌘.' }), '切换概览')
        )
      )
    );
    return;
  }

  refs.detailTitle.textContent = convo?.title || convo?.summary || cid;
  clearNode(refs.detailSub);
  const turnActive = isConversationTurnActive(convo, snap, streamEntry);
  const bgActive = !turnActive && hasBackgroundTasks(convo, snap);
  const runInfo = bgActive ? { label: '后台任务', tone: 'info' } : normalizeRunStatus(snap?.status ?? convo?.status);
  const wtMeta = state.studioOverview?.worktreeByCid?.[cid] || null;
  const connBadge = (() => {
    if (state.wsStatus === 'connected' && state.hostAttached) return { tone: 'ok', text: '在线' };
    if (state.wsStatus === 'connected' && !state.hostAttached) return { tone: 'warn', text: '仅历史' };
    if (state.wsStatus === 'connecting' || state.wsStatus === 'reconnecting') return { tone: 'warn', text: '重连中' };
    return { tone: 'danger', text: '离线' };
  })();
  appendNodes(
    refs.detailSub,
    el('span', { className: 'rc-pill', 'data-tone': runInfo.tone, text: runInfo.label }),
    el('button', {
      type: 'button',
      className: 'rc-pill rc-detail-conn-pill rc-mobile-only',
      'data-tone': connBadge.tone,
      title: '连接与宿主状态',
      text: connBadge.text,
      onClick: (ev) => onTapConnStatus?.(ev),
    }),
    el('span', { className: 'rc-mono rc-detail-cid', text: cid.slice(0, 13) }),
    wtMeta?.branch
      ? onOpenGitDiff
        ? el('button', {
            type: 'button',
            className: 'rc-pill rc-branch-pill is-clickable',
            'data-tone': 'info',
            title: '查看当前分支 Git 变更与 Diff',
            text: `⎇ ${wtMeta.branch}`,
            onClick: () => onOpenGitDiff({ cascadeId: cid, projectId: wtMeta?.projectId || '' }),
          })
        : el('span', { className: 'rc-pill rc-branch-pill', 'data-tone': 'info', text: `⎇ ${wtMeta.branch}` })
      : null,
    snap?.source ? el('span', { className: 'rc-detail-source', text: `来源: ${snap.source}` }) : null
  );

  const prevCid = refs.timeline.getAttribute('data-rendered-cid');
  const prevScrollTop = prevCid === cid ? refs.timeline.scrollTop : 0;
  if (prevCid === cid) {
    captureOpenDetailsFromDom(refs.timeline, cid);
  }
  const wasNearBottom =
    prevCid !== cid ||
    refs.timeline.scrollHeight - refs.timeline.scrollTop - refs.timeline.clientHeight < 110;

  const activeEl = refs.timeline.ownerDocument?.activeElement || null;
  if (
    activeEl &&
    activeEl.classList?.contains('rc-ask-writein') &&
    refs.timeline.contains(activeEl) &&
    prevCid === cid
  ) {
    return;
  }
  refs.timeline.setAttribute('data-rendered-cid', cid);
  clearNode(refs.timeline);

  if (state.snapshotLoading && !snap) {
    refs.timeline.appendChild(buildTimelineLoadingSkeleton());
    return;
  }

  if (state.snapshotError && !snap) {
    refs.timeline.appendChild(el('div', { className: 'rc-error-banner', text: state.snapshotError }));
    return;
  }

  const role = state.identity?.role || 'observe';
  const canWrite = role === 'steer' || role === 'admin';
  const waiting = snap?.waitingSteps?.length ? snap.waitingSteps : convo?.waitingSteps || [];
  const subWaitingList = Array.isArray(convo?.waitingSubagents) ? convo.waitingSubagents : [];

  const studioPrefs = state.studioOverview?.studioPrefs || state.modelCatalog?.studioPrefs || {};
  const hideThinkingProse = studioPrefs.hideThinkingProse !== false;

  const steps = Array.isArray(snap?.steps) ? snap.steps : [];
  const { execById, planArgsById } = buildToolExecutionIndex(steps);
  const frag = document.createDocumentFragment();

  if (snap?.hasMore && Number.isInteger(snap?.nextBeforeIdx) && snap.nextBeforeIdx > 0 && onLoadOlder) {
    frag.appendChild(
      el(
        'div',
        { className: 'rc-load-older-wrap' },
        el(
          'button',
          {
            type: 'button',
            className: 'rc-btn is-sm rc-load-older-btn',
            'data-loading': loadingOlder ? 'true' : 'false',
            disabled: Boolean(loadingOlder),
            onClick: () => onLoadOlder(cid, snap.nextBeforeIdx),
          },
          loadingOlder ? el('span', { className: 'rc-mini-spinner', 'aria-hidden': 'true' }) : null,
          el('span', { text: loadingOlder ? '正在加载更早消息…' : `加载更早消息（步骤 #${snap.nextBeforeIdx} 之前）` })
        )
      )
    );
  }

  if (steps.length === 0 && !streamText && waiting.length === 0 && subWaitingList.length === 0) {
    frag.appendChild(el('div', { className: 'rc-empty', text: '该会话暂无可显示步骤。' }));
  } else {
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
      if (groupEl) frag.appendChild(groupEl);
      activityBatch = [];
    };
    const flushErrors = () => {
      if (errorBatch.length === 0) return;
      const firstIdx = errorBatch[0]?.idx ?? 'x';
      frag.appendChild(renderErrorGroup(errorBatch, { cid, groupKey: `err:${firstIdx}` }));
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
      frag.appendChild(
        renderStepCard(step, { hideThinkingProse, compact: true, onOpenArtifact, onDownloadFile, cid, execById, planArgsById })
      );
    }
    flushActivity();
    flushErrors();
  }

  const isLiveRunning = turnActive;
  let lastPlannerText = '';
  let lastToolCategory = '';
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
  if (hasLiveStreamCard) {
    frag.appendChild(
      el(
        'div',
        { className: 'rc-stream-card' },
        el(
          'div',
          { className: 'rc-stream-head' },
          el('span', { className: 'rc-pulse' }),
          el('span', { text: '实时生成流' })
        ),
        visibleStreamThinking
          ? makeTrackedDetails(
              { className: 'rc-activity-group' },
              'stream-thinking',
              cid,
              el('summary', { className: 'rc-activity-summary', text: `实时思考 (${visibleStreamThinking.length} 字)` }),
              el('div', { className: 'rc-activity-body' }, el('pre', { className: 'rc-pre', text: visibleStreamThinking }))
            )
          : null,
        visibleStreamText ? renderSafeMarkdown(visibleStreamText) : null,
        streamLeak
          ? makeTrackedDetails(
              { className: 'rc-activity-group rc-eos-leak-fold' },
              'eosleak:stream',
              cid,
              el('summary', {
                className: 'rc-activity-summary',
                text: `已自动折叠模型越界续写片段（约 ${streamLeak.lines} 行）`,
              }),
              el('div', { className: 'rc-activity-body' }, el('pre', { className: 'rc-pre', text: streamLeak.preview }))
            )
          : null
      )
    );
  }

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
    onSelectConversation,
  });
  if (livePanel) {
    frag.appendChild(livePanel);
  }

  for (const card of renderWaitingCards(waiting, {
    canWrite,
    hostAttached: Boolean(state.hostAttached && state.wsStatus === 'connected'),
    busyHash:
      (state.approvingByCid instanceof Map ? state.approvingByCid.get(cid) : '') || state.approvingHash || '',
    onApprove,
  })) {
    frag.appendChild(card);
  }

  for (const sub of subWaitingList) {
    if (!sub || !sub.id || !Array.isArray(sub.waitingSteps) || sub.waitingSteps.length === 0) continue;
    const firstW = sub.waitingSteps[0];
    frag.appendChild(
      el(
        'div',
        { className: 'rc-waiting-card' },
        el(
          'div',
          { className: 'rc-waiting-head' },
          el('span', { text: `⏳ 子代理等待审批 · ${sub.title || sub.summary || sub.id.slice(0, 8)}` }),
          el('span', { className: 'rc-pill', 'data-tone': 'warn', text: `${sub.waitingSteps.length} 项` })
        ),
        firstW?.commandLine ? el('pre', { className: 'rc-pre', text: String(firstW.commandLine) }) : null,
        el(
          'div',
          { className: 'rc-dock-group' },
          el('button', {
            type: 'button',
            className: 'rc-btn is-sm',
            text: '查看并实时跟踪该子代理',
            onClick: () => onSelectConversation(sub.id),
          })
        )
      )
    );
  }

  refs.timeline.appendChild(frag);

  if (wasNearBottom) {
    refs.timeline.scrollTop = refs.timeline.scrollHeight;
  } else if (prevCid === cid) {
    refs.timeline.scrollTop = prevScrollTop;
  }
}
