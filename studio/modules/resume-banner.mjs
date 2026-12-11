/**
 * Headless Interrupted-Task Resume Controller & Subtle Timeline Divider:
 * 1. Detects when the active main conversation terminated abnormally mid-task via daemon
 *    RPC `getResumeState` and exposes live signal state to `#agy-autonomy-pill`.
 * 2. Suppresses false positives during intentional waiting states (subagents, timers,
 *    swarm_wait, user approval) via live DOM status, subagent metrics, and React store.
 * 3. Eliminates missed detections via busy->idle settle retries, pendingForce queueing,
 *    store subscription, metrics change detection, and visibilitychange recovery.
 * 4. Silent submit & Style B timeline divider (`─── ▸ Resumed ───`).
 */
import {
  createDismissedStore,
  createGenerationRpcGuard,
  createTimerBag,
  findAgentHandleSubmit,
  findComposerSendButton,
  getMainComposerBox,
  insertComposerText,
  isComposerEditorEmpty,
} from '../core/composer-dom.mjs';
import { setAttr } from '../core/dom.mjs';
import {
  findLiveTrajectoryStore,
  getActiveRouteCid,
  hasRunningSubagentFromMetrics,
  hasVisibleIdleStatusText,
  isComposerRunning,
  isZhUi,
  L,
  readLiveSummaryFromStore,
} from '../core/env.mjs';
import { desktopRpc } from '../shared/rpc-client.mjs';

const ABNORMAL_TERM_REASONS = new Set([1, 2, 3, 6, 11]);

export function createResumeBannerRuntime({ studioPrefs, onStateChange } = {}) {
  const RESUME_SENTINEL = '\u2063\u200B\u2063';
  const LEGACY_RESUME_RE = /^(?:\u2063\u200B\u2063)?(?:请从上次中断处继续完成剩余任务|Please resume from where the task was interrupted)/;

  let disposed = false;
  let prevCid = '';
  let prevBusy = null;
  let lastMetricsSig = '';
  let lastLiveSig = '';
  let lastSubStoreSig = '';
  let lastEmittedSignalSig = '';
  let kernelMarkDirty = null;
  let subscribedStore = null;
  let unsubStore = null;
  let visibilityBound = false;
  const stateGuard = createGenerationRpcGuard({ maxSize: 48 });
  const timers = createTimerBag(() => disposed);
  const dismissed = createDismissedStore('agy_studio_resume_dismissed_v1', 120);
  const scannedSteps = new WeakSet();

  const isEnabled = () => studioPrefs?.get?.()?.resumeBannerEnabled !== false;

  function emitChange(force = false) {
    if (disposed) return;
    const sig = computeSignalSig(getSignal());
    if (!force && sig === lastEmittedSignalSig) return;
    lastEmittedSignalSig = sig;
    try {
      onStateChange?.();
    } catch {}
  }

  const offStudioPrefs = studioPrefs?.subscribe?.(() => {
    if (disposed) return;
    emitChange();
  });

  function readLiveConversationSummary(cid) {
    if (!cid) return null;
    const store = subscribedStore || findLiveTrajectoryStore();
    return readLiveSummaryFromStore(store, cid);
  }

  function ensureStoreSubscription() {
    if (disposed) return;
    const store = findLiveTrajectoryStore();
    if (!store || typeof store.subscribe !== 'function') return;
    if (subscribedStore === store && unsubStore) return;
    unsubStore?.();
    unsubStore = null;
    subscribedStore = store;
    lastSubStoreSig = '';
    try {
      const maybeUnsub = store.subscribe(() => {
        if (disposed) return;
        const curCid = getActiveRouteCid();
        if (!curCid) return;
        const summary = readLiveSummaryFromStore(store, curCid);
        const sig = summary ? `${curCid}:${summary.sig}` : `${curCid}:none`;
        if (sig !== lastSubStoreSig) {
          lastSubStoreSig = sig;
          if (kernelMarkDirty) kernelMarkDirty(['composer'], true);
          else sync();
        }
      });
      if (typeof maybeUnsub === 'function') unsubStore = maybeUnsub;
    } catch {}
  }

  function getMetricsSig(cid) {
    if (typeof window === 'undefined' || !cid) return '';
    const m = window.__ag_last_metrics;
    if (!m || (m.cascadeId && m.cascadeId !== cid)) return '';
    const st = m.stats || {};
    const mk = m.metrics || {};
    const children = Array.isArray(st.children) ? st.children : [];
    const runningCnt = children.filter((c) => c && c.running && !c.killed).length;
    if (!m.hasData && children.length === 0 && st.turns == null && st.calls == null && mk.genIdx == null) return '';
    return `${st.turns ?? ''}|${st.calls ?? ''}|${mk.genIdx ?? ''}|${children.length}|${runningCnt}`;
  }

  function getLiveBusyFlags(cid = getActiveRouteCid()) {
    const running = isComposerRunning();
    const idleStatusWaiting = hasVisibleIdleStatusText();
    const subagentRunning = hasRunningSubagentFromMetrics(cid);
    const liveSummary = cid ? readLiveConversationSummary(cid) : null;
    const busy = Boolean(running || idleStatusWaiting || subagentRunning || liveSummary?.isBusy);
    const liveIdle = Boolean(!running && !idleStatusWaiting && !subagentRunning && liveSummary?.isFullyIdle);
    return { running, idleStatusWaiting, subagentRunning, liveSummary, busy, liveIdle };
  }

  function reasonText(reason) {
    switch (reason) {
      case 'aborted':
        return L('上次任务在运行中意外中断', 'Previous task was interrupted mid-run');
      case 'mid_tool':
        return L('上次工具执行后未继续完成', 'Interrupted right after a tool step');
      case 'canceled':
        return L('上次执行被暂停', 'Previous run was stopped');
      case 'interrupted':
        return L('上次执行被中断', 'Previous run was interrupted');
      case 'error':
        return L('上次执行遇到错误而停止', 'Previous run stopped due to an error');
      case 'max_steps':
        return L('上次任务达到步数或额度上限而停止', 'Previous run stopped at step/budget limit');
      case 'unanswered':
        return L('上一条指令尚未得到回复', 'Last message did not receive a reply');
      default:
        return L('检测到未完成任务，点击继续', 'Unfinished task detected — click to resume');
    }
  }

  function dismissCurrent(cid = getActiveRouteCid(), lastIdxArg = null) {
    const curData = stateGuard.get(cid)?.data || null;
    const lastIdx = lastIdxArg !== null && lastIdxArg !== undefined ? lastIdxArg : curData?.lastIdx;
    if (!cid || lastIdx == null || lastIdx < 0) return false;
    dismissed.mark(`${cid}:${lastIdx}`);
    emitChange(true);
    return true;
  }

  function submitViaEditorFallback(box, prompt) {
    const editor = insertComposerText(box, prompt);
    if (!editor) return;

    const clickSend = (attempt = 0) => {
      if (disposed || isComposerRunning(box) || isComposerEditorEmpty(box)) return;
      const sendBtn = findComposerSendButton(box, { allowFallback: true });
      if (sendBtn) {
        sendBtn.click();
        return;
      }
      if (attempt >= 12) {
        try {
          editor.focus();
          editor.dispatchEvent(
            new KeyboardEvent('keydown', {
              key: 'Enter',
              code: 'Enter',
              keyCode: 13,
              which: 13,
              bubbles: true,
              cancelable: true,
            })
          );
        } catch {}
        return;
      }
      timers.after(() => clickSend(attempt + 1), 45);
    };
    timers.after(() => clickSend(0), 60);
  }

  function triggerResume(cidArg = getActiveRouteCid(), lastIdxArg = null) {
    const cid = cidArg || getActiveRouteCid();
    const curData = stateGuard.get(cid)?.data || null;
    const lastIdx = lastIdxArg !== null && lastIdxArg !== undefined ? lastIdxArg : curData?.lastIdx;
    const box = getMainComposerBox();
    if (!box || !cid || lastIdx == null || lastIdx < 0) return false;

    dismissCurrent(cid, lastIdx);

    const prompt = `${RESUME_SENTINEL}Please resume from where the task was interrupted — quickly verify the current state and continue the remaining steps.`;

    const handleSubmit = findAgentHandleSubmit(box, 8);
    if (handleSubmit) {
      try {
        const res = handleSubmit(
          [{ chunk: { case: 'text', value: prompt } }],
          [],
          () => {},
          undefined,
          undefined,
          undefined
        );
        Promise.resolve(res).catch(() => {});
        timers.after(() => {
          if (!isComposerRunning() && getActiveRouteCid() === cid) {
            submitViaEditorFallback(box, prompt);
          }
        }, 450);
        return true;
      } catch {}
    }

    submitViaEditorFallback(box, prompt);
    return true;
  }

  function getSignal(cidArg = getActiveRouteCid(), plan = null) {
    const enabled = isEnabled();
    const cid = plan ? plan.cid : cidArg;
    if (!enabled || !cid) {
      return { enabled, available: false, cid: cid || '', lastIdx: -1, reason: '', reasonText: '', tip: '' };
    }
    const box = plan ? plan.box : getMainComposerBox();
    const busy = plan ? plan.busy : getLiveBusyFlags(cid).busy;
    const editorEmpty = plan ? plan.editorEmpty : isComposerEditorEmpty(box);
    const data = stateGuard.get(cid)?.data || null;
    if (busy || !editorEmpty || !data || !data.interrupted) {
      return { enabled, available: false, cid, lastIdx: -1, reason: '', reasonText: '', tip: '' };
    }
    const key = `${cid}:${data.lastIdx}`;
    if (dismissed.has(key)) {
      return { enabled, available: false, cid, lastIdx: Number(data.lastIdx ?? -1), reason: '', reasonText: '', tip: '' };
    }
    const rText = reasonText(data.reason);
    return {
      enabled,
      available: true,
      cid,
      key,
      lastIdx: Number(data.lastIdx ?? -1),
      reason: String(data.reason || ''),
      reasonText: rText,
      tip: `${rText} · ${L('点击自动续跑', 'Click to resume')}`,
    };
  }

  function computeSignalSig(sig) {
    if (!sig || !sig.available) return `${sig?.enabled ? 1 : 0}|0|${sig?.cid || ''}`;
    return `1|1|${sig.cid}|${sig.lastIdx}|${sig.reason}|${isZhUi() ? 'zh' : 'en'}`;
  }

  function readStepTags() {
    const steps = document.querySelectorAll('[data-testid="conversation-view"] [data-testid="user-input-step"]');
    const dividerLabel = L('已从中断处继续', 'Resumed');
    const updates = [];
    for (const step of steps) {
      if (scannedSteps.has(step)) continue;
      if (step.getAttribute('data-agy-resumed-step') === '1') {
        updates.push({ step, label: dividerLabel });
        continue;
      }
      const content = step.querySelector('[data-testid="user-message-content"]');
      if (!content) continue;
      const txt = content.textContent || '';
      if (txt.startsWith(RESUME_SENTINEL) || LEGACY_RESUME_RE.test(txt.trim())) {
        updates.push({ step, label: dividerLabel });
      } else if (txt.trim()) {
        scannedSteps.add(step);
      }
    }
    return updates;
  }

  function writeStepTags(updates) {
    if (!updates || !updates.length) return;
    for (const { step, label } of updates) {
      setAttr(step, 'data-agy-resumed-step', '1');
      setAttr(step, 'data-agy-resumed-label', label);
    }
  }

  function scheduleSettleRetry(cid, delayMs, nextRetryLeft, retryOnClean = false) {
    if (disposed || !cid) return;
    timers.schedule(
      'settle',
      () => {
        if (!isEnabled() || getActiveRouteCid() !== cid) return;
        const flags = getLiveBusyFlags(cid);
        if (!flags.busy) {
          fetchResumeState(cid, {
            force: true,
            liveIdle: flags.liveIdle,
            retryLeft: nextRetryLeft,
            retryOnClean,
          });
        }
      },
      delayMs
    );
  }

  function fetchResumeState(cid, { force = false, supersede = false, liveIdle = false, retryLeft = 0, retryOnClean = false } = {}) {
    if (!cid || disposed || !desktopRpc.isAvailable()) return;
    const prev = stateGuard.get(cid);
    if (!force && prev && (prev.inFlight || Date.now() - prev.ts < 3500)) return;
    if (prev?.inFlight && !supersede) {
      if (force) {
        stateGuard.patch(cid, {
          pendingForce: true,
          pendingOpts: {
            liveIdle: Boolean(liveIdle || prev.pendingOpts?.liveIdle),
            retryLeft: Math.max(retryLeft, prev.pendingOpts?.retryLeft || 0),
            retryOnClean: Boolean(retryOnClean || prev.pendingOpts?.retryOnClean),
          },
        });
      }
      return;
    }

    const myGen = stateGuard.begin(cid, {
      force: true,
      extra: { pendingForce: false, pendingOpts: null },
    });
    if (!myGen) return;

    let resolvedRes = null;
    const rpcPayload = liveIdle ? { cascadeId: cid, liveIdle: true } : { cascadeId: cid };
    desktopRpc.conversation.resumeState
      .get(rpcPayload)
      .then((res) => {
        if (disposed || !stateGuard.isCurrent(cid, myGen)) return;
        resolvedRes = res;
        if (res && res.ok && !getLiveBusyFlags(cid).busy) {
          stateGuard.patch(cid, { data: res, ts: Date.now() });
        }
      })
      .finally(() => {
        const cur = stateGuard.get(cid);
        if (!cur || cur.reqGen !== myGen) return;
        const { pendingForce, pendingOpts } = cur;
        stateGuard.patch(cid, { inFlight: false, pendingForce: false, pendingOpts: null });
        if (disposed) return;

        if (pendingForce && getActiveRouteCid() === cid) {
          const flags = getLiveBusyFlags(cid);
          if (!flags.busy) {
            fetchResumeState(cid, {
              force: true,
              liveIdle: Boolean(pendingOpts?.liveIdle || flags.liveIdle),
              retryLeft: pendingOpts?.retryLeft ?? retryLeft,
              retryOnClean: Boolean(pendingOpts?.retryOnClean),
            });
          }
          emitChange();
          return;
        }

        if (retryLeft > 0 && getActiveRouteCid() === cid && isEnabled()) {
          const flags = getLiveBusyFlags(cid);
          if (!flags.busy) {
            const res = resolvedRes;
            const needRetry =
              !res ||
              !res.ok ||
              res.active === true ||
              (!res.interrupted &&
                flags.liveSummary &&
                (flags.liveSummary.stepCount > (res.lastIdx ?? -1) + 1 ||
                  flags.liveSummary.interrupted ||
                  ABNORMAL_TERM_REASONS.has(flags.liveSummary.termReason))) ||
              (!res.interrupted && retryOnClean);
            if (needRetry) {
              scheduleSettleRetry(cid, retryLeft >= 2 ? 750 : 1500, retryLeft - 1, false);
            }
          }
        }

        emitChange();
      });
  }

  const onVisibilityChange = () => {
    if (disposed || typeof document === 'undefined' || document.hidden) return;
    const cid = getActiveRouteCid();
    if (!cid || !isEnabled()) return;
    if (kernelMarkDirty) {
      kernelMarkDirty(['composer'], true);
    } else {
      const flags = getLiveBusyFlags(cid);
      if (!flags.busy) fetchResumeState(cid, { force: true, liveIdle: flags.liveIdle, retryLeft: 1 });
    }
  };

  function mount({ markDirty } = {}) {
    if (disposed) return;
    if (typeof markDirty === 'function') kernelMarkDirty = markDirty;
    if (!visibilityBound && typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange);
      visibilityBound = true;
    }
    ensureStoreSubscription();
  }

  function read(snapshot = null) {
    if (disposed) return null;
    const topics = snapshot?.topics;
    const shouldScanSteps =
      !topics || topics.has('all') || topics.has('stream') || topics.has('route') || topics.has('prefs');
    const stepTags = shouldScanSteps ? readStepTags() : null;
    const enabled = isEnabled();
    const cid = snapshot ? snapshot.cid : getActiveRouteCid();
    const box = snapshot ? snapshot.mainBox : getMainComposerBox();
    const running = snapshot ? snapshot.isRunning : isComposerRunning();
    const idleStatusWaiting = hasVisibleIdleStatusText();
    const subagentRunning = hasRunningSubagentFromMetrics(cid);
    const liveSummary = cid ? readLiveConversationSummary(cid) : null;
    const busy = Boolean(running || idleStatusWaiting || subagentRunning || liveSummary?.isBusy);
    const liveIdle = Boolean(!running && !idleStatusWaiting && !subagentRunning && liveSummary?.isFullyIdle);
    const metricsSig = getMetricsSig(cid);
    const liveSig = liveSummary?.sig || '';
    const editorEmpty = enabled && cid ? isComposerEditorEmpty(box) : true;
    return {
      enabled,
      cid,
      box,
      running,
      busy,
      liveIdle,
      metricsSig,
      liveSig,
      editorEmpty,
      stepTags,
    };
  }

  function write(snapshot = null, planArg = undefined) {
    if (disposed) return;
    const plan = planArg !== undefined ? planArg : read(snapshot);
    if (!plan) return;
    writeStepTags(plan.stepTags);
    ensureStoreSubscription();

    const autonomyRunsInFlush = Boolean(
      snapshot &&
        (!snapshot.topics ||
          snapshot.topics.has('all') ||
          snapshot.topics.has('composer') ||
          snapshot.topics.has('route') ||
          snapshot.topics.has('prefs') ||
          snapshot.topics.has('metrics') ||
          snapshot.topics.has('subagent'))
    );

    if (!plan.enabled) {
      timers.clear('settle');
      const nextSig = computeSignalSig(getSignal(plan.cid, plan));
      if (autonomyRunsInFlush) lastEmittedSignalSig = nextSig;
      else emitChange();
      return;
    }

    const { cid, busy, liveIdle, metricsSig, liveSig } = plan;
    if (cid !== prevCid) {
      prevCid = cid;
      prevBusy = null;
      lastMetricsSig = '';
      lastLiveSig = '';
      timers.clear('settle');
      if (cid && busy) {
        stateGuard.invalidate(cid, { pendingForce: false, pendingOpts: null });
      } else if (cid && !busy) {
        fetchResumeState(cid, { force: true, supersede: true, liveIdle, retryLeft: 1 });
      }
    } else if (busy) {
      timers.clear('settle');
      stateGuard.invalidate(cid, { pendingForce: false, pendingOpts: null });
    } else if (prevBusy === true && !busy && cid) {
      scheduleSettleRetry(cid, 350, 2, true);
    } else if (cid && !busy) {
      const cur = stateGuard.get(cid);
      if (!cur) {
        fetchResumeState(cid, { force: true, liveIdle, retryLeft: 1 });
      } else if (!timers.has('settle') && ((metricsSig && metricsSig !== lastMetricsSig) || (liveSig && liveSig !== lastLiveSig))) {
        fetchResumeState(cid, { force: true, liveIdle, retryLeft: 1 });
      }
    }

    prevBusy = busy;
    lastMetricsSig = metricsSig;
    lastLiveSig = liveSig;
    if (autonomyRunsInFlush) {
      lastEmittedSignalSig = computeSignalSig(getSignal(cid, plan));
    } else {
      emitChange();
    }
  }

  function sync() {
    if (disposed) return;
    write(null, read(null));
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    stateGuard.clear();
    offStudioPrefs?.();
    unsubStore?.();
    unsubStore = null;
    subscribedStore = null;
    if (visibilityBound && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      visibilityBound = false;
    }
    timers.clearAll();
    document.querySelectorAll('[data-agy-resumed-step="1"]').forEach((el) => {
      el.removeAttribute('data-agy-resumed-step');
      el.removeAttribute('data-agy-resumed-label');
    });
  }

  return {
    topics: ['composer', 'stream', 'route', 'metrics', 'subagent', 'prefs'],
    mount,
    read,
    write,
    sync,
    dispose,
    getSignal,
    triggerResume,
    dismissResume: dismissCurrent,
  };
}
