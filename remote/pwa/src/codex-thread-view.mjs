import { getCodexVisibleSteps } from './codex-store.mjs';
import { decorateCodexStepCard, renderCodexInlinePanels } from './codex-timeline.mjs';
import { downloadRemoteFile, getCachedInlineImageUrl, resolveCachedInlineImageUrl } from './file-transfer.mjs';
import { isActivityStep, isErrorStep, renderDetailTimeline as renderTimelineView, renderSafeMarkdown } from './timeline-view.mjs';
import { div } from './ui-helpers.mjs';

export function createCodexThreadView({
  cx, sel, S, makeDoc, isArr, getWsClient, setActionNotice, state, syncComposerControls, getThread,
  isThreadBusy, adaptStep, isHiddenSystemStep, isHostAttached, getRefs, getViewerCtrl, selectThread,
  loadOlderTurns, renderMoreMenu, canEdit, applyDraftText, respondInbox, respondInboxApproval, isCodex,
}) {
  function getViewerDocs(threadId = '') {
    const c = cx(), tid = threadId || sel();
    if (!tid) return [];
    const docs = [], planSteps = getCodexVisibleSteps(c, tid).filter((s) => s?.codexKind === 'plan' && S(s.text));
    for (let i = planSteps.length - 1; i >= 0; i -= 1) docs.push(makeDoc(i === planSteps.length - 1 ? 'Plan.md' : `Plan-${i + 1}.md`, 'plan', String(planSteps[i].text)));
    const lp = c.planByThread?.[tid];
    if (isArr(lp?.plan) && lp.plan.length && !planSteps.length) docs.push(makeDoc('Plan.md', 'plan', [...(lp.explanation ? [String(lp.explanation), ''] : []), ...lp.plan.map((p) => `- [${p.status === 'completed' || p.status === 'done' ? 'x' : ' '}] ${p.step || p.title || ''}`)].join('\n')));
    const turnDiff = S(c.diffByThread?.[tid]);
    if (turnDiff) docs.push(makeDoc('TurnDiff.diff', 'diff', turnDiff));
    return docs;
  }
  const handleCodexDownload = (tid, filePath) => downloadRemoteFile({ wsClient: getWsClient(), cascadeId: tid || sel(), filePath, provider: 'codex', setActionNotice, setActionError: (msg) => { state.actionError = msg; syncComposerControls(); } });
  function buildTimelineProxy(tid) {
    const c = cx(), rawSnap = tid ? c.snapshots?.[tid] || null : null, activeThread = getThread(tid);
    const busy = Boolean(tid && isThreadBusy(activeThread, tid)), adaptedSteps = tid ? getCodexVisibleSteps(c, tid).map(adaptStep) : [];
    const hasVisibleSteps = adaptedSteps.some((s) => s && !isHiddenSystemStep(s));
    const showLoadingSkeleton = Boolean(tid && c.loadingSnapshot && !rawSnap?.hydrated && !hasVisibleSteps);
    const omitSnap = Boolean(tid && !rawSnap?.hydrated && !hasVisibleSteps && (c.loadingSnapshot || c.snapshotError));
    const st = busy ? 'RUNNING' : (rawSnap?.status || activeThread?.status || 'IDLE');
    return {
      proxyState: {
        selectedId: tid || null, activeEngine: 'codex', identity: state.identity, wsStatus: state.wsStatus, hostAttached: isHostAttached(),
        snapshotLoading: Boolean(c.loadingSnapshot), snapshotError: c.snapshotError || '',
        tapProjects: c.projects,
        conversations: tid ? [{ id: tid, projectId: activeThread?.projectId, projectName: activeThread?.projectName, title: activeThread?.title || activeThread?.preview || tid, summary: activeThread?.preview || '', status: st, turnActive: busy, backgroundRunning: Boolean(activeThread?.backgroundRunning), backgroundTasks: activeThread?.backgroundTasks || [], stepCount: adaptedSteps.length, waitingSteps: [] }] : [],
        snapshots: new Map(tid && !omitSnap ? [[tid, { cascadeId: tid, source: 'codex', status: st, turnActive: busy, hasMore: Boolean(rawSnap?.hasMore && rawSnap?.backwardsCursor), nextBeforeIdx: rawSnap?.hasMore && rawSnap?.backwardsCursor ? Math.max(1, adaptedSteps.length) : null, steps: adaptedSteps, waitingSteps: [] }]] : []),
        streams: new Map(), studioOverview: { studioPrefs: { hideThinkingProse: !c.showThinking }, worktreeByCid: {} },
      },
      adaptedSteps,
      showLoadingSkeleton,
    };
  }
  function renderTimeline() {
    const refs = getRefs(), c = cx(), tid = sel();
    if (!refs) return;
    const tl = refs.timeline, activeEl = tl?.ownerDocument?.activeElement || null;
    const pendingSig = tid ? (c.inbox?.items || []).filter((r) => r && String(r.state || 'pending') === 'pending' && (!r.threadId || r.threadId === tid)).map((r) => String(r.id || r.requestId || '')).join('|') : '';
    const prevInline = tl.querySelector('.rc-codex-inline-host');
    const isTypingInInline = Boolean(activeEl && prevInline?.contains(activeEl) && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.isContentEditable));
    if (tid && isTypingInInline && tl.getAttribute('data-rendered-cid') === tid && prevInline?.dataset?.pendingSig === pendingSig) return;
    const prevCid = tl.getAttribute('data-rendered-cid'), sameThread = Boolean(tid && prevCid === tid);
    const prevScrollTop = sameThread ? (tl.scrollTop || 0) : 0;
    const nearBottom = !sameThread || tl.scrollHeight - prevScrollTop - tl.clientHeight < 110;
    let scrollAnchor = null;
    if (sameThread && !nearBottom && typeof tl.getBoundingClientRect === 'function') {
      const tlTop = tl.getBoundingClientRect().top;
      for (const ch of Array.from((tl.querySelector('.rc-timeline-history') || tl).children || [])) {
        const sk = ch.getAttribute?.('data-codex-step-key') || ch.getAttribute?.('data-detail-key');
        if (!sk || typeof ch.getBoundingClientRect !== 'function') continue;
        const r = ch.getBoundingClientRect();
        if (r.height > 0 && r.bottom > tlTop) { scrollAnchor = { key: sk, relTop: r.top - tlTop }; break; }
      }
    }
    const { proxyState, adaptedSteps, showLoadingSkeleton } = buildTimelineProxy(tid), viewer = getViewerCtrl();
    renderTimelineView({
      state: proxyState, refs,
      onSelectConversation: (nextTid) => selectThread(nextTid),
      onDownloadFile: (href) => handleCodexDownload(tid, href),
      onPreviewFile: (href, label) => viewer?.openFilePreview?.({ cascadeId: tid, filePath: href, provider: 'codex', title: label || '' }),
      getCachedImageUrl: (href) => getCachedInlineImageUrl({ cascadeId: tid, filePath: href, provider: 'codex' }),
      resolveImageUrl: getWsClient()
        ? (href) => resolveCachedInlineImageUrl({ wsClient: getWsClient(), cascadeId: tid, filePath: href, provider: 'codex' })
        : null,
      onOpenGitDiff: ({ cascadeId, projectId }) => viewer?.openGit({ threadId: cascadeId || tid, projectId }),
      onLoadOlder: () => loadOlderTurns(tid), loadingOlder: Boolean(c.loadingOlder),
      onTapConnStatus: () => { state.moreMenuOpen = !state.moreMenuOpen; renderMoreMenu(); },
      onTapProject: (name) => { setActionNotice(name); syncComposerControls(); },
    });
    if (!tid) { const et = tl.querySelector('.rc-empty-title'); if (et) et.textContent = 'Codex Remote 工作台'; return; }
    if (showLoadingSkeleton) return;
    const planSteps = adaptedSteps.filter((s) => s?.codexKind === 'plan' && S(s.text));
    const resolvePlanDocName = (targetStep) => {
      if (!targetStep || !planSteps.length) return 'Plan.md';
      const idx = planSteps.findIndex((p) => (targetStep.itemId && p.itemId === targetStep.itemId) || p.text === targetStep.text);
      return idx < 0 || idx === planSteps.length - 1 ? 'Plan.md' : `Plan-${idx + 1}.md`;
    };
    const openDiffDrawer = (s) => viewer?.openArtifacts(tid, 'StepDiff.diff', { overrideDoc: makeDoc('StepDiff.diff', 'diff', String(s?.codexDiff || '')) });
    const stepDecoOpts = {
      threadId: tid, wsClient: getWsClient(), pendingRequests: c.inbox?.items || [],
      onOpenPlanDrawer: (targetStep) => viewer?.openArtifacts(tid, resolvePlanDocName(targetStep)), onOpenDiffDrawer: openDiffDrawer,
      onDownloadFile: (fp) => handleCodexDownload(tid, fp),
      onPreviewFile: (opts) => viewer?.openFilePreview?.({ cascadeId: tid, provider: 'codex', ...opts }),
      onSelectAsyncOption: canEdit() ? (opt) => applyDraftText(tid, opt, true) : null,
    };
    const directCards = Array.from((tl.querySelector('.rc-timeline-history') || tl).children || []).filter((ch) => ch.classList?.contains('rc-step') || ch.classList?.contains('rc-checkpoint-divider'));
    adaptedSteps.filter((s) => s && !isHiddenSystemStep(s) && !isActivityStep(s) && !isErrorStep(s)).forEach((step, i) => {
      const card = directCards[i];
      if (!card) return;
      const sk = String(step.itemId || (step.turnId ? `${step.turnId}:${step.type || ''}:${i}` : '')).trim();
      if (sk) card.setAttribute?.('data-codex-step-key', sk);
      decorateCodexStepCard(card, step, stepDecoOpts);
    });
    const toolRows = Array.from(tl.querySelectorAll('.rc-activity-group .rc-tool-row, .rc-activity-group.rc-tool-row'));
    adaptedSteps.filter((s) => s && isActivityStep(s) && ((isArr(s.toolCalls) && s.toolCalls.length) || (s.type === 'TOOL_CALL' && s.text))).forEach((step, i) => { if ((step.codexDiff || (isArr(step.images) && step.images.length)) && toolRows[i]) decorateCodexStepCard(toolRows[i], step, stepDecoOpts); });
    prevInline?.remove();
    const inlineHost = div('rc-codex-inline-host rc-hidden');
    if (inlineHost.dataset) inlineHost.dataset.pendingSig = pendingSig;
    tl.appendChild(inlineHost);
    renderCodexInlinePanels({ container: inlineHost, threadId: tid, steps: adaptedSteps, pendingRequests: c.inbox?.items || [], canWrite: canEdit(), busyIds: c.inboxBusyIds, onOpenDiffDrawer: openDiffDrawer, onSubmitAnswer: (it, ans) => respondInbox(it, { answers: ans }), onSubmitApproval: (it, ch) => respondInboxApproval(it, ch) });
    if (nearBottom) {
      tl.scrollTop = tl.scrollHeight;
    } else if (sameThread) {
      let anchored = false;
      if (scrollAnchor?.key && typeof tl.getBoundingClientRect === 'function') {
        const tlTop = tl.getBoundingClientRect().top;
        for (const ch of Array.from((tl.querySelector('.rc-timeline-history') || tl).children || [])) {
          const sk = ch.getAttribute?.('data-codex-step-key') || ch.getAttribute?.('data-detail-key');
          if (sk === scrollAnchor.key && typeof ch.getBoundingClientRect === 'function') {
            const r = ch.getBoundingClientRect();
            if (r.height > 0) { tl.scrollTop = Math.max(0, (tl.scrollTop || 0) + (r.top - tlTop) - scrollAnchor.relTop); anchored = true; }
            break;
          }
        }
      }
      if (!anchored) tl.scrollTop = prevScrollTop;
    }
  }
  function patchStreamCardInPlace(tid, data) {
    if (!isCodex() || !tid || tid !== sel() || data?.channel !== 'agent_text' || !data?.itemId) return false;
    const refs = getRefs(), tl = refs?.timeline, c = cx();
    if (!tl || tl.getAttribute('data-rendered-cid') !== tid) return false;
    const live = c.streams?.[tid]?.itemsById?.[data.itemId];
    if (!live || !live.text) return false;
    let card = null;
    for (const ch of Array.from((tl.querySelector('.rc-timeline-history') || tl).children || [])) {
      if (ch.getAttribute?.('data-codex-step-key') === data.itemId) { card = ch; break; }
    }
    if (!card || !card.classList?.contains('rc-step') || card.classList.contains('is-codex-plan') || card.classList.contains('is-codex-heartbeat') || /<heartbeat\b/i.test(String(live.text || ''))) return false;
    const oldMd = card.querySelector?.('.rc-md');
    if (!oldMd || oldMd.parentNode !== card) return false;
    const nearBottom = tl.scrollHeight - (tl.scrollTop || 0) - tl.clientHeight < 110;
    const viewer = getViewerCtrl();
    const nextMd = renderSafeMarkdown(String(live.text), {
      onSelectConversation: (nextTid) => selectThread(nextTid),
      onDownloadFile: (href) => handleCodexDownload(tid, href),
      onPreviewFile: (href, label) => viewer?.openFilePreview?.({ cascadeId: tid, filePath: href, provider: 'codex', title: label || '' }),
      getCachedImageUrl: (href) => getCachedInlineImageUrl({ cascadeId: tid, filePath: href, provider: 'codex' }),
      resolveImageUrl: getWsClient()
        ? (href) => resolveCachedInlineImageUrl({ wsClient: getWsClient(), cascadeId: tid, filePath: href, provider: 'codex' })
        : null,
    });
    card.replaceChild(nextMd, oldMd);
    if (nearBottom) tl.scrollTop = tl.scrollHeight;
    return true;
  }

  return {
    getViewerDocs, renderTimeline, patchStreamCardInPlace,
  };
}
