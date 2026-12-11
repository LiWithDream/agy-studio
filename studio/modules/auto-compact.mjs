/**
 * Headless MAGA Auto-Compact Controller (Zero-Intervention Auto Execution & Unified Capsule Signal).
 */
import {
  createDismissedStore,
  createGenerationRpcGuard,
  createTimerBag,
  getMainComposerBox,
  isComposerEditorEmpty,
} from '../core/composer-dom.mjs';
import { getActiveRouteCid, isComposerRunning, isHandoffBusy, L } from '../core/env.mjs';
import { bindVisibilityChange, createSignalEmitter } from '../core/ui-helpers.mjs';
import { desktopRpc } from '../shared/rpc-client.mjs';

export function createAutoCompactRuntime({
  studioPrefs,
  settleDelayMs = 750,
  retryDelayMs = undefined,
  retryDelaysMs = undefined,
  commitRetryDelayMs = 150,
  onStateChange,
} = {}) {
  const retrySchedule = Array.isArray(retryDelaysMs)
    ? retryDelaysMs.map(Number).filter((n) => Number.isFinite(n) && n > 0)
    : retryDelayMs !== undefined
      ? Number(retryDelayMs) > 0 ? [Number(retryDelayMs)] : []
      : [1250, 2500];

  let disposed = false, prevCid = '', prevBusy = null, inFlightClaim = false;
  const statusGuard = createGenerationRpcGuard({ maxSize: 48 });
  const timers = createTimerBag(() => disposed);
  const handledRequestIds = new Set();
  const resyncedIds = new Set();
  const fallbackPillIds = new Set();
  const dismissed = createDismissedStore('agy_studio_auto_compact_dismissed_v1', 120);

  const computeSignalSig = (sig) =>
    sig ? `${sig.available ? 1 : 0}|${sig.mode}|${sig.cid}|${sig.key || ''}|${sig.ctxPct ?? ''}|${sig.inFlight ? 1 : 0}|${sig.label || ''}` : '';

  const { emit: emitChange, syncSig } = createSignalEmitter({
    isDisposed: () => disposed,
    computeSig: () => computeSignalSig(getSignal()),
    onStateChange,
  });

  const getLiveMode = () => {
    const m = studioPrefs?.get?.()?.autoCompactMode;
    return m === 'auto' || m === 'semi' || m === 'off' ? m : 'semi';
  };

  function isCompactGateBusy(cid, { isRunning, snapshot, plan } = {}) {
    if (plan && plan.busy !== undefined) return Boolean(plan.busy || plan.running);
    if (snapshot && snapshot.isHandoffBusy !== undefined) return Boolean(snapshot.isHandoffBusy || snapshot.isRunning);
    return isHandoffBusy(cid, { isRunning });
  }

  const requestKey = (cid, req) => (cid && req ? `${cid}:${req.id || req.ts || 0}` : '');
  const reqRpc = (op, cid, requestId, extra = null, opts = undefined) =>
    desktopRpc.compact.request[op]({ cascadeId: cid, requestId: requestId || '', ...(extra || {}) }, opts);

  function getBridgeCompactStatus(cid) {
    try {
      const fn = typeof window !== 'undefined' ? window.__agClaudeUxBridge?.detectCompactStatus : null;
      if (typeof fn === 'function') return fn(cid) || 'idle';
    } catch {}
    return 'idle';
  }

  function clearCachedRequest(cid, reqId) {
    statusGuard.patch(cid, (cur) => (cur.data?.request?.id === reqId ? { ...cur, data: { ...cur.data, request: null } } : null));
  }

  function dismissRequest(cid = getActiveRouteCid(), reqArg = null, { persist = true } = {}) {
    const req = reqArg || statusGuard.get(cid)?.data?.request || null;
    if (!cid || !req) return false;
    if (persist) dismissed.mark(requestKey(cid, req));
    clearCachedRequest(cid, req.id);
    if (desktopRpc.isAvailable()) reqRpc('dismiss', cid, req.id);
    emitChange();
    return true;
  }

  async function executeClaimAndCompact(cid = getActiveRouteCid(), reqArg = null, { requireEmptyDraft = true } = {}) {
    const req = reqArg || statusGuard.get(cid)?.data?.request || null;
    if (disposed || inFlightClaim || !cid || !req?.id || !desktopRpc.isAvailable()) return false;
    const bridgeTrigger = window.__agClaudeUxBridge?.triggerConversationCompact;
    if (typeof bridgeTrigger !== 'function') return false;

    inFlightClaim = true;
    emitChange();
    try {
      const claimRes = await reqRpc('claim', cid, req.id, null, { timeoutMs: 3000 });
      if (disposed || !claimRes?.matched || !claimRes?.claimToken) {
        clearCachedRequest(cid, req.id);
        if (!disposed && !resyncedIds.has(req.id) && !isCompactGateBusy(cid) && getActiveRouteCid() === cid) {
          if (resyncedIds.size >= 200) resyncedIds.clear();
          resyncedIds.add(req.id);
          fetchStatus(cid, { force: true, allowRetry: false });
        }
        return false;
      }

      const tok = { claimToken: claimRes.claimToken };
      if (getLiveMode() === 'off' || getBridgeCompactStatus(cid) !== 'idle') {
        await reqRpc('dismiss', cid, req.id);
        clearCachedRequest(cid, req.id);
        return false;
      }
      if (getActiveRouteCid() !== cid || isCompactGateBusy(cid)) {
        await reqRpc('release', cid, req.id, tok, { timeoutMs: 3000 });
        return false;
      }

      const submitted = await Promise.resolve(bridgeTrigger({ expectedCid: cid, requireEmptyDraft: Boolean(requireEmptyDraft) })).catch(() => false);
      if (submitted) {
        handledRequestIds.add(req.id);
        const commitRes = await reqRpc('commit', cid, req.id, tok, { timeoutMs: 3000 });
        if (!disposed && !commitRes?.matched) {
          await new Promise((r) => setTimeout(r, commitRetryDelayMs));
          if (!disposed) await reqRpc('commit', cid, req.id, tok, { timeoutMs: 3000 });
        }
        clearCachedRequest(cid, req.id);
        return true;
      }

      await reqRpc('release', cid, req.id, tok, { timeoutMs: 3000 });
      fallbackPillIds.add(req.id);
      return false;
    } finally {
      inFlightClaim = false;
      if (!disposed) emitChange();
    }
  }

  async function triggerCompactNow(cid = getActiveRouteCid()) {
    if (disposed || !cid) return false;
    const req = statusGuard.get(cid)?.data?.request || null;
    if (req && !req.consumed && !req.dismissed) return executeClaimAndCompact(cid, req, { requireEmptyDraft: false });
    const bridgeTrigger = window?.__agClaudeUxBridge?.triggerConversationCompact;
    if (typeof bridgeTrigger !== 'function') return false;
    return Boolean(await Promise.resolve(bridgeTrigger({ expectedCid: cid, requireEmptyDraft: false })).catch(() => false));
  }

  function processFetchedRequest(cid, req) {
    if (disposed || !cid || !req || req.consumed || req.dismissed) return;
    const mode = getLiveMode();
    if (mode === 'off' || getBridgeCompactStatus(cid) !== 'idle') { dismissRequest(cid, req, { persist: false }); return; }
    if (dismissed.has(requestKey(cid, req))) return;
    if (mode === 'auto' && !fallbackPillIds.has(req.id) && !handledRequestIds.has(req.id) && !inFlightClaim && getActiveRouteCid() === cid && !isCompactGateBusy(cid) && isComposerEditorEmpty()) {
      void executeClaimAndCompact(cid, req);
    }
  }

  function fetchStatus(cid, { force = false, allowRetry = false, retryIndex = 0 } = {}) {
    if (disposed || !cid || !desktopRpc.isAvailable()) return;
    const mode = getLiveMode();
    const myGen = statusGuard.begin(cid, { force, ttlMs: 8000, extra: { cid } });
    if (!myGen) return;

    desktopRpc.compact.status
      .get({ cascadeId: cid })
      .then((res) => {
        if (!statusGuard.isCurrent(cid, myGen)) return;
        statusGuard.patch(cid, { inFlight: false });
        if (disposed || !res?.ok) return;
        statusGuard.finish(cid, myGen, { ok: true, data: res });
        if (res.request) {
          timers.clear('retry');
          processFetchedRequest(cid, res.request);
        } else if (allowRetry && mode !== 'off' && res.blockedReason !== 'already_compacted' && retryIndex < retrySchedule.length && !timers.has('retry')) {
          timers.schedule('retry', () => {
            if (getLiveMode() !== 'off' && !isCompactGateBusy(cid) && getActiveRouteCid() === cid) {
              fetchStatus(cid, { force: true, allowRetry: true, retryIndex: retryIndex + 1 });
            }
          }, retrySchedule[retryIndex]);
        }
      })
      .catch(() => { statusGuard.finish(cid, myGen, { ok: false }); })
      .finally(() => {
        if (statusGuard.isCurrent(cid, myGen) && statusGuard.get(cid)?.inFlight) statusGuard.patch(cid, { inFlight: false });
        if (!disposed) emitChange();
      });
  }

  function isTokenCapHighWater(req) {
    const kind = String(req?.kind || '');
    if (kind && kind !== 'high_water') return false;
    const ctxTokens = Number(req?.ctxTokens || 0);
    return Number.isFinite(ctxTokens) && ctxTokens >= 1000 && /\b(?:cap|tokens?)\b/i.test(String(req?.reason || ''));
  }

  function formatTooltip(req) {
    const pct = Number(req?.ctxPct || 0);
    const kind = String(req?.kind || '');
    if (kind === 'eos_leak') {
      const sfx = pct > 0 ? L(`（${pct}%）`, ` (${pct}%)`) : '';
      return L(`检测到模型越界续写 <SYSTEM_MESSAGE> 幻觉${sfx}，点击立即执行 /compact 清理污染上下文`, `Detected hallucinated <SYSTEM_MESSAGE> turn-boundary leak${sfx} · click to run /compact and clear polluted context`);
    }
    if (kind === 'long_timer') {
      const min = Math.max(1, Math.round(Number(req?.waitSec || 0) / 60));
      return L(`检测到 ${min}m 长定时器且上下文已达 ${pct}%，点击趁热执行 /compact`, `Active ${min}m timer at ${pct}% context · click to run /compact while cache is warm`);
    }
    if (kind === 'model_request') {
      return L(`模型建议压缩上下文 (${pct}%)：${req?.reason || ''}`, `Agent requested /compact (${pct}%): ${req?.reason || ''}`);
    }
    if (isTokenCapHighWater(req)) {
      const tokK = Math.round(Number(req.ctxTokens) / 1000);
      return L(`上下文已达 ${tokK}k tokens（${pct}%），点击立即执行 /compact`, `Context reached ${tokK}k tokens (${pct}%) · click to run /compact`);
    }
    return L(`上下文已达 ${pct}%，点击立即执行 /compact`, `Context reached ${pct}% · click to run /compact`);
  }

  function getSignal(cidArg = getActiveRouteCid(), plan = null) {
    const mode = getLiveMode();
    const cid = (plan ? plan.cid : cidArg) || '';
    const empty = (request = null) => ({ available: false, mode, cid, request, label: '', tip: '', inFlight: inFlightClaim });
    if (mode === 'off' || !cid) return empty();
    const box = plan ? plan.box : getMainComposerBox();
    const busy = isCompactGateBusy(cid, { isRunning: plan ? plan.running : isComposerRunning(), plan });
    const editorEmpty = plan ? plan.editorEmpty : isComposerEditorEmpty(box);
    const req = statusGuard.get(cid)?.data?.request || null;
    if (busy || !editorEmpty || !req || req.consumed || req.dismissed || getBridgeCompactStatus(cid) !== 'idle') return empty();
    const key = requestKey(cid, req);
    if (dismissed.has(key)) return empty();
    if (mode === 'auto' && !fallbackPillIds.has(req.id)) return empty(req);
    const pct = Number(req.ctxPct || 0);
    const label = String(req.kind || '') === 'eos_leak'
      ? L('建议压缩 (越界清理)', 'Compact (Leak Cleanup)')
      : isTokenCapHighWater(req)
        ? L(`建议压缩 (${Math.round(Number(req.ctxTokens) / 1000)}k)`, `Compact (${Math.round(Number(req.ctxTokens) / 1000)}k)`)
        : pct > 0 ? L(`建议压缩 (${pct}%)`, `Compact (${pct}%)`) : L('建议压缩', 'Compact');
    return { available: true, mode, cid, key, request: req, ctxPct: pct, label, tip: formatTooltip(req), inFlight: inFlightClaim };
  }

  const offStudioPrefs = studioPrefs?.subscribe?.(() => {
    if (disposed) return;
    const mode = getLiveMode();
    const curCid = getActiveRouteCid();
    const curReq = statusGuard.get(curCid)?.data?.request || null;
    if (mode === 'off') {
      if (curCid && curReq) dismissRequest(curCid, curReq, { persist: false });
      else emitChange();
      return;
    }
    if (curCid && curReq) processFetchedRequest(curCid, curReq);
    emitChange();
  });

  function read(snapshot = null) {
    if (disposed) return null;
    const mode = getLiveMode();
    const enabled = mode !== 'off';
    const cid = snapshot ? snapshot.cid : getActiveRouteCid();
    const box = snapshot ? snapshot.mainBox : getMainComposerBox();
    const running = snapshot ? snapshot.isRunning : isComposerRunning();
    return { enabled, mode, cid, box, running, busy: isCompactGateBusy(cid, { isRunning: running, snapshot }), editorEmpty: enabled && cid ? isComposerEditorEmpty(box) : true };
  }

  const clearTimers = () => { timers.clear('settle'); timers.clear('retry'); };

  function write(snapshot = null, planArg = undefined) {
    if (disposed) return;
    const plan = planArg !== undefined ? planArg : read(snapshot);
    if (!plan) return;
    if (!plan.enabled) {
      clearTimers();
      syncSig(computeSignalSig(getSignal(plan.cid, plan)), Boolean(snapshot));
      return;
    }

    const { cid, running } = plan;
    const busy = isCompactGateBusy(cid, { isRunning: running, snapshot, plan });
    if (cid !== prevCid) {
      prevCid = cid;
      clearTimers();
      if (cid && !busy) fetchStatus(cid, { force: true, allowRetry: false });
    } else if (prevBusy === true && !busy && cid) {
      clearTimers();
      timers.schedule('settle', () => {
        if (getLiveMode() !== 'off' && !isCompactGateBusy(cid) && getActiveRouteCid() === cid) {
          fetchStatus(cid, { force: true, allowRetry: true });
        }
      }, settleDelayMs);
    } else if (cid && !busy) {
      const cached = statusGuard.get(cid);
      if (!cached) fetchStatus(cid, { force: false, allowRetry: false });
      else if (cached.data?.request) {
        if (getBridgeCompactStatus(cid) !== 'idle') dismissRequest(cid, cached.data.request, { persist: false });
        else processFetchedRequest(cid, cached.data.request);
      } else if (cached.data?.blocked && cached.data.blockedReason !== 'already_compacted' && !cached.inFlight && Date.now() - Number(cached.ts || 0) >= 8000) {
        fetchStatus(cid, { force: false, allowRetry: false });
      }
    }
    prevBusy = busy;
    syncSig(computeSignalSig(getSignal(cid, { ...plan, busy })), Boolean(snapshot));
  }

  function sync() { if (!disposed) write(null, read(null)); }

  const offVisibility = bindVisibilityChange(() => {
    if (disposed || document.hidden) return;
    const cid = getActiveRouteCid();
    if (cid && getLiveMode() !== 'off' && !isCompactGateBusy(cid)) {
      clearTimers();
      fetchStatus(cid, { force: true, allowRetry: true, retryIndex: 0 });
    }
  });

  function dispose() {
    if (disposed) return;
    disposed = true;
    offVisibility();
    offStudioPrefs?.();
    timers.clearAll();
    statusGuard.clear();
  }

  return {
    topics: ['composer', 'route', 'prefs', 'metrics', 'subagent'],
    read, write, sync, dispose, getSignal,
    triggerCompact: executeClaimAndCompact, triggerCompactNow, dismissCompact: dismissRequest,
  };
}
