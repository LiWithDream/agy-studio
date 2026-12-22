/**
 * Headless MAGA Review Gate Controller:
 * - Single-observer MagaKernel citizen supplying active review status and live per-pool quota state
 *   to `#agy-autonomy-pill` (Opus High, Carbon & Codex CLI).
 */
import {
  formatSmallTokenCount, findLiveTrajectoryStore, getActiveRouteCid, isComposerRunning, isConversationBusy, isZhUi, L,
  asList, isArray, isCallable, isString, lowerText, readText, trimText,
} from '../core/env.mjs';
import {
  createGenerationRpcGuard, createTimerBag, extractWorkspaceRootFromSummary, getMainComposerBox,
} from '../core/composer-dom.mjs';
import { bindWindowEvent, createSignalEmitter, dispatchWindowCustomEvent, rpcReady } from '../core/ui-helpers.mjs';
import { desktopRpc } from '../../studio/shared/rpc-client.mjs';
import { dispatchNativeBoostSlash, hasNativeBoostSlashCommand } from './boost-escalate-card.mjs';

const KEY_CODEX_AUTHORED = 'codex_authored';

export const REVIEWER_META = Object.freeze({
  opus: Object.freeze({
    key: 'opus', modelId: 'claude-opus-5-5-high', workerName: 'review-opus', label: 'Claude Opus 5.5 (High)',
    shortLabel: 'Opus High', pool: 'claude', poolLabel: 'Claude',
  }),
  carbon: Object.freeze({
    key: 'carbon', modelId: 'gemini-4-carbon-high', workerName: 'review-carbon', label: 'Gemini 4 Carbon (High)',
    shortLabel: 'Carbon', pool: 'gemini', poolLabel: 'Gemini',
  }),
  codex: Object.freeze({
    key: 'codex', modelId: 'codex-cli', workerName: 'codex_review', label: 'Codex CLI (Read-Only)', shortLabel: 'Codex',
    pool: 'codex', poolLabel: 'Codex',
  }),
});

const SPLIT_CODEX_RE = /^(?:risk|debug|diff|release|code_audit)$/;
const SPLIT_OPUS_RE = /^(?:plan|brainstorm|architect|ui-review)$/;
const SPLIT_SUB_RE = /^(?:risk|diff|release|code_audit)$/;
const UI_ONLY_EXT_RE = /\.(?:css|scss|sass|less|styl|tsx|jsx|vue|svelte|html)$/i;

const isCodexAuthoredProp = (prop) => Boolean(prop && (prop.authorOverride === KEY_CODEX_AUTHORED || prop.codexAuthored === true));

export function normalizeReviewerModel(raw, fallback = 'opus') {
  const s = isString(raw) ? raw.trim().toLowerCase() : '';
  return s === 'codex' ? 'codex' : s === 'opus' ? 'opus' : fallback === 'codex' ? 'codex' : 'opus';
}

export function normalizeConcreteReviewerModel(raw) {
  const s = isString(raw) ? raw.trim().toLowerCase() : '';
  return Object.hasOwn(REVIEWER_META, s) ? s : '';
}

const normConcrete = normalizeConcreteReviewerModel;

export function resolveAlternateReviewerModel(modelKey, prop = null) {
  const cur = normConcrete(modelKey) || 'opus';
  if (cur === 'carbon' || cur === 'codex') return 'opus';
  return isCodexAuthoredProp(prop) ? null : 'codex';
}

export function resolveProposalReviewerModel(cfgRaw, prop = null, kindOverride = '', preferProp = false) {
  const cfg = isString(cfgRaw) ? cfgRaw.trim().toLowerCase() : '';
  const ko = isString(kindOverride) ? kindOverride.trim().toLowerCase() : '';
  const pk = lowerText(prop?.kind), sameKind = (!ko || ko === pk) && Boolean(prop);
  const kind = ko || pk || 'review';
  const deadlock = Boolean(sameKind && (prop.codexEscalationRequired === true || Number(prop.consecutiveCodexRevises || 0) >= 2));
  const uiOnlyRisk = Boolean(
    sameKind && kind === 'risk' && isArray(prop.changedRelPaths) && prop.changedRelPaths.length > 0 &&
    prop.changedRelPaths.every((p) => UI_ONLY_EXT_RE.test(trimText(p)))
  );
  const propModel = sameKind
    ? normConcrete(prop.reviewerModel) || normConcrete(prop.effectiveModel) || normConcrete(prop.model)
    : '';
  if (preferProp && propModel) {
    if (cfg === 'split') {
      if (deadlock || SPLIT_OPUS_RE.test(kind) || uiOnlyRisk) return 'opus';
      if (prop.authorOverride === KEY_CODEX_AUTHORED) return 'carbon';
      return propModel;
    }
    if (propModel === 'carbon') { return !cfg && !SPLIT_OPUS_RE.test(kind) && !deadlock && !uiOnlyRisk ? 'carbon' : 'opus'; }
    return propModel;
  }
  if (cfg !== 'split') return cfg === 'codex' ? 'codex' : 'opus';
  if (deadlock || SPLIT_OPUS_RE.test(kind) || uiOnlyRisk) return 'opus';
  if (sameKind && prop.authorOverride === KEY_CODEX_AUTHORED) return 'carbon';
  if (propModel) return propModel;
  const codexAuthored = Boolean(sameKind && isCodexAuthoredProp(prop));
  if (SPLIT_CODEX_RE.test(kind)) return codexAuthored ? 'carbon' : 'codex';
  const sub = lowerText(prop?.auditSubtype);
  if ((!kind || kind === 'review' || kind === 'stop') && SPLIT_SUB_RE.test(sub)) { return codexAuthored ? 'carbon' : 'codex'; }
  return 'opus';
}

export function computeReviewerPoolState(modelKey, quotaState = null, prop = null, _prefs = null, zh = isZhUi()) {
  const rawKey = lowerText(modelKey);
  const key = rawKey === 'split'
    ? resolveProposalReviewerModel('split', prop)
    : normConcrete(rawKey) || normalizeReviewerModel(rawKey, 'opus');
  const spec = REVIEWER_META[key] || REVIEWER_META.opus, isCodex = key === 'codex';
  const pool = quotaState?.[spec.pool] || null;
  const inferredPropPool =
    prop?.quotaPool || REVIEWER_META[normConcrete(prop?.reviewerModel || prop?.effectiveModel || prop?.model)]?.pool || 'claude';
  const samePool = Boolean(prop) && inferredPropPool === spec.pool;
  const h5 = (pool?.fiveHourRemainingPct ?? null) ?? (samePool ? prop?.pool5hPct : null) ?? prop?.[`${spec.pool}5hPct`] ?? null;
  const wk = (pool?.weeklyRemainingPct ?? null) ?? (samePool ? prop?.poolWeeklyPct : null) ?? prop?.[`${spec.pool}WeeklyPct`] ?? null;
  const parts = [];
  if (h5 != null) parts.push(`5h ${Math.round(h5)}%`);
  if (wk != null) parts.push(`${zh ? '周' : 'Wk'} ${Math.round(wk)}%`);
  return {
    spec, fiveHourPct: h5, weeklyPct: wk, quotaBlocked: false,
    quotaText: parts.length ? `${spec.poolLabel} ${parts.join(' · ')}` : isCodex ? 'Codex CLI' : spec.shortLabel,
  };
}

export function createOpusGatePillRuntime({ studioPrefs, openSubagent, isSubagentOpen, onStateChange, onManualTrigger } = {}) {
  let disposed = false, prevCid = '', prevBusy = null;
  let lastQuotaState = null;
  const statusGuard = createGenerationRpcGuard({ maxSize: 48 });
  const timers = createTimerBag(() => disposed);
  let boostBriefCache = { key: '', cid: '', brief: '', loading: false, error: '', ts: 0 };
  let manualTriggerHandler = isCallable(onManualTrigger) ? onManualTrigger : null;

  const cacheKeyForCid = (cid) => (isString(cid) ? cid : '') || '__global__';
  const getCachedEntry = (cid) => statusGuard.get(cacheKeyForCid(cid));

  const fmtCompactTok = n => formatSmallTokenCount(n, '');

  const getMode = () => (studioPrefs?.get?.()?.opusGateMode === 'off' ? 'off' : 'on');
  const isEnabled = () => getMode() !== 'off';
  const getCfgModel = () => {
    const s = lowerText(studioPrefs?.get?.()?.opusGateModel);
    return s === 'codex' || s === 'split' ? s : 'opus';
  };
  const getDefaultReviewerModel = () => normalizeReviewerModel(studioPrefs?.get?.()?.opusGateModel, 'opus');

  function computeSignalSig(sig) {
    if (!sig) return '';
    const ar = sig.activeReview, qs = sig.quotaState;
    const arSig = ar ? `${ar.id}|${ar.model}|${ar.calls}|${ar.outTok}|${ar.linkedOpen ? 1 : 0}` : '';
    const qSig = qs
      ? `${qs.claude?.fiveHourRemainingPct ?? ''}/${qs.claude?.weeklyRemainingPct ?? ''}|${qs.gemini?.fiveHourRemainingPct ?? ''}/${qs.gemini?.weeklyRemainingPct ?? ''}|${qs.codex?.fiveHourRemainingPct ?? ''}/${qs.codex?.weeklyRemainingPct ?? ''}`
      : '';
    return `${sig.enabled ? 1 : 0}|${sig.mode}|${sig.cid}|${sig.configuredModel || sig.defaultModel}|${sig.defaultModel}|${sig.boostAvailable ? 1 : 0}|${arSig}|${qSig}|${isZhUi() ? 'zh' : 'en'}`;
  }

  const { emit: emitChange, syncSig } = createSignalEmitter({
    isDisposed: () => disposed, computeSig: () => computeSignalSig(getSignal()), onStateChange,
  });

  function resolveActiveDirPath() {
    const cid = getActiveRouteCid();
    return cid ? extractWorkspaceRootFromSummary(findLiveTrajectoryStore()?.getState?.()?.trajectorySummaries?.summaries?.[cid]) : '';
  }

  function findActiveReviewChild(cid = getActiveRouteCid()) {
    const m = typeof window === 'object' ? window.__ag_last_metrics : null;
    if (!cid || !m || (m.cascadeId && m.cascadeId !== cid)) return null;
    const raw = asList(m?.stats?.children);
    for (let i = raw.length - 1; i >= 0; i--) {
      const ch = raw[i];
      if (!ch?.id || ch.running !== true || ch.killed) continue;
      const rawName = trimText(ch.agentName || ch.role || ch.title);
      if (!/(?:^|[\s@_-])(?:opus|carbon|codex|review)(?:[\s_-]|$)/i.test(rawName)) continue;
      const detectModel = (s) => /carbon/i.test(s) ? 'carbon' : /codex/i.test(s) ? 'codex' : /opus|claude/i.test(s) ? 'opus' : '';
      const idHint = `${ch.agentName || ''} ${ch.role || ''} ${ch.modelName || ''} ${ch.model || ''}`.trim() || rawName;
      const model = detectModel(idHint) || detectModel(rawName) || getDefaultReviewerModel();
      const shortLabel = model === 'codex' ? 'Codex' : model === 'carbon' ? 'Carbon' : 'Opus';
      const calls = Number(ch.calls || 0), outTok = Number(ch.outTok || 0);
      const linkedOpen = Boolean(isCallable(isSubagentOpen) && isSubagentOpen(ch.id));
      const tipParts = [rawName || REVIEWER_META[model]?.workerName || 'review-opus'];
      if (calls > 0) tipParts.push(L(`${calls} 次调用`, `${calls} calls`));
      const tokText = outTok > 0 ? fmtCompactTok(outTok) : '';
      if (tokText) tipParts.push(`${tokText} tok`);
      tipParts.push(linkedOpen ? L('点击收起审查侧栏', 'Click to close reviewer panel') : L('点击查看审查子代理进度', 'Click to view active reviewer'));
      return { id: ch.id, label: rawName, shortLabel, model, calls, outTok, linkedOpen, tip: tipParts.join(' · ') };
    }
    return null;
  }

  function computeLivePoolState(modelKey, quotaState = getCachedEntry(getActiveRouteCid())?.data?.quotaState || lastQuotaState || null, prop = null) {
    return computeReviewerPoolState(modelKey, quotaState, prop, studioPrefs?.get?.() || {}, isZhUi());
  }

  const dispatchDecisionStateChanged = (action, cid = '') =>
    dispatchWindowCustomEvent('agy:decision-state-changed', { source: 'opus-gate-pill', action, cid: cid || '' });

  async function fetchBoostBrief(cid = getActiveRouteCid(), { force = false } = {}) {
    if (disposed || !cid || !rpcReady()) return null;
    const cacheKey = `${cid}:boost`;
    if (!force && boostBriefCache.key === cacheKey && (boostBriefCache.loading || boostBriefCache.brief)) return boostBriefCache;
    boostBriefCache = { key: cacheKey, cid, brief: '', loading: true, error: '', ts: Date.now() };
    const res = await desktopRpc.opus.boostHandoff.build({
      cascadeId: cid, dirPath: resolveActiveDirPath(), errorSig: '', errorSigCount: 0,
    });
    if (disposed || boostBriefCache.key !== cacheKey) return null;
    boostBriefCache = { key: cacheKey, cid, brief: res?.ok && res.brief ? res.brief : '', loading: false, error: '', ts: Date.now() };
    if (!disposed) emitChange(true);
    return boostBriefCache;
  }

  async function runBoost(cidArg = getActiveRouteCid(), customBrief = '') {
    const cid = cidArg || getActiveRouteCid(), box = getMainComposerBox();
    if (!cid || !box || !hasNativeBoostSlashCommand(box)) return false;
    let brief = trimText(customBrief);
    if (!brief) {
      const cacheKey = `${cid}:boost`;
      if (boostBriefCache.key === cacheKey && boostBriefCache.brief) brief = boostBriefCache.brief;
      else if (rpcReady()) {
        const res = await desktopRpc.opus.boostHandoff.build({ cascadeId: cid, dirPath: resolveActiveDirPath() });
        if (disposed) return false;
        if (res?.ok && res.brief) brief = res.brief;
      }
    }
    if (!brief) brief = 'Investigate and fix this persistent failure';
    const ok = dispatchNativeBoostSlash(box, brief);
    if (ok) dispatchDecisionStateChanged('run-boost', cid);
    return ok;
  }

  function openActiveReview(cid = getActiveRouteCid()) {
    const liveRev = findActiveReviewChild(cid);
    if (!liveRev || !isCallable(openSubagent)) return false;
    openSubagent(liveRev.id, liveRev.label);
    return true;
  }

  function openManualMenu(kind = 'manual') {
    if (disposed) return;
    fetchStatus(getActiveRouteCid() || '', { force: false });
    manualTriggerHandler?.({ kind, section: 'review' });
  }
  if (typeof window === 'object' && window) window.__agyOpusGateTrigger = openManualMenu;

  function fetchStatus(cid = '', { force = false } = {}) {
    if (disposed || !rpcReady()) return;
    const normCid = isString(cid) ? cid : '', cacheKey = normCid || '__global__';
    const myGen = statusGuard.begin(cacheKey, { force, ttlMs: normCid ? 4000 : 15000, extra: { key: cacheKey, cid: normCid } });
    if (!myGen) return;
    desktopRpc.opus.status .get({ cascadeId: normCid })
      .then((res) => {
        if (disposed || !statusGuard.isCurrent(cacheKey, myGen) || !res?.ok) return;
        if (res.quotaState) lastQuotaState = res.quotaState;
        statusGuard.finish(cacheKey, myGen, { ok: true, data: res });
      })
      .catch(() => {})
      .finally(() => {
        if (statusGuard.isCurrent(cacheKey, myGen) && statusGuard.get(cacheKey)?.inFlight) statusGuard.patch(cacheKey, { inFlight: false });
        if (!disposed) emitChange();
      });
  }

  function getSignal(cidArg = getActiveRouteCid(), plan = null) {
    const mode = getMode(), enabled = mode !== 'off', cid = (plan ? plan.cid : cidArg) || '';
    const configuredModel = getCfgModel(), defaultModel = getDefaultReviewerModel();
    const entry = cid ? getCachedEntry(cid) : null;
    const quotaState = entry?.data?.quotaState || lastQuotaState;
    const box = plan ? plan.box : getMainComposerBox();
    const base = {
      enabled, mode, cid, configuredModel, defaultModel, boostAvailable: hasNativeBoostSlashCommand(box),
      activeReview: null, proposal: null, boostBrief: null, quotaState,
      computePoolState: (modelKey) => computeLivePoolState(modelKey, quotaState, null),
    };
    if (!cid) return base;
    const activeReview = findActiveReviewChild(cid);
    const briefKey = `${cid}:boost`;
    return { ...base, activeReview, proposal: null, boostBrief: boostBriefCache.key === briefKey ? boostBriefCache : null };
  }

  const offStudioPrefs = studioPrefs?.subscribe?.(() => { if (!disposed) emitChange(); });

  function read(snapshot = null) {
    if (disposed) return null;
    const cid = snapshot ? snapshot.cid : getActiveRouteCid();
    const box = snapshot ? snapshot.mainBox : getMainComposerBox();
    const running = snapshot ? snapshot.isRunning : isComposerRunning();
    return {
      enabled: isEnabled(), cid, box, running,
      busy: snapshot ? Boolean(snapshot.isBusy || running) : isConversationBusy(cid, { isRunning: running }),
    };
  }

  function write(snapshot = null, planArg = undefined) {
    if (disposed) return;
    const plan = planArg !== undefined ? planArg : read(snapshot);
    if (!plan) return;
    const { cid, running } = plan;
    const busy = plan.busy !== undefined ? Boolean(plan.busy || running) : isConversationBusy(cid, { isRunning: running });
    if (cid !== prevCid) {
      prevCid = cid;
      timers.clear('settle');
      if (cid && !busy) fetchStatus(cid, { force: true }); else if (!lastQuotaState) fetchStatus('', { force: false });
    } else if (prevBusy === true && !busy && cid) {
      timers.schedule('settle', () => { if (!isConversationBusy(cid) && getActiveRouteCid() === cid) fetchStatus(cid, { force: true }); }, 650);
    } else if (cid && !busy && !getCachedEntry(cid)?.data && !getCachedEntry(cid)?.inFlight) { fetchStatus(cid); } else if (!cid && !lastQuotaState && !statusGuard.get('__global__')?.inFlight) {
      fetchStatus('', { force: false });
    }
    prevBusy = busy;
    syncSig(computeSignalSig(getSignal(cid, { ...plan, busy })), Boolean(snapshot));
  }

  function sync() { if (!disposed) write(null, read(null)); }
  function setManualTriggerHandler(fn) { manualTriggerHandler = isCallable(fn) ? fn : null; }

  const offDecisionChanged = bindWindowEvent('agy:decision-state-changed', (ev) => {
    if (disposed || ev?.detail?.source === 'opus-gate-pill') return;
    const activeCid = getActiveRouteCid(), targetCid = readText(ev?.detail?.cid);
    if (targetCid && activeCid && targetCid !== activeCid) return;
    const invalidateCid = targetCid || activeCid;
    if (invalidateCid) statusGuard.delete(cacheKeyForCid(invalidateCid)); else statusGuard.clear();
    emitChange(true);
    if (activeCid && !isConversationBusy(activeCid)) fetchStatus(activeCid, { force: true });
  });

  function dispose() {
    if (disposed) return;
    disposed = true;
    statusGuard.clear();
    offStudioPrefs?.();
    offDecisionChanged();
    timers.clearAll();
    if (typeof window === 'object' && window.__agyOpusGateTrigger === openManualMenu) window.__agyOpusGateTrigger = null;
  }

  return {
    topics: ['composer', 'route', 'prefs', 'metrics', 'subagent'], read, write, sync, dispose, getSignal, fetchStatus, fetchBoostBrief, runBoost, openActiveReview, setManualTriggerHandler,
  };
}
