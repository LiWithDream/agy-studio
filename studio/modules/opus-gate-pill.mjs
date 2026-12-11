/**
 * Headless MAGA Review Gate Controller:
 * - Single-observer MagaKernel citizen supplying active review status, pending proposals,
 *   and live per-pool quota state to `#agy-autonomy-pill` (Opus High & Codex CLI).
 */
import {
  createDismissedStore,
  createGenerationRpcGuard,
  createTimerBag,
  extractWorkspaceRootFromSummary,
  findAgentHandleSubmit,
  findComposerSendButton,
  getMainComposerBox,
  insertComposerText,
  isComposerEditorEmpty,
} from '../core/composer-dom.mjs';
import { findLiveTrajectoryStore, getActiveRouteCid, isComposerRunning, isConversationBusy, isZhUi, L } from '../core/env.mjs';
import { bindWindowEvent, createSignalEmitter, dispatchWindowCustomEvent } from '../core/ui-helpers.mjs';
import { desktopRpc } from '../shared/rpc-client.mjs';
import { dispatchNativeBoostSlash, hasNativeBoostSlashCommand } from './boost-escalate-card.mjs';

export const REVIEWER_META = Object.freeze({
  opus: Object.freeze({ key: 'opus', modelId: 'claude-opus-5-5-high', shortLabel: 'Opus High', pool: 'claude', poolLabel: 'Claude' }),
  codex: Object.freeze({ key: 'codex', modelId: 'codex-cli', shortLabel: 'Codex', pool: 'codex', poolLabel: 'Codex' }),
});

export function normalizeReviewerModel(raw, fallback = 'opus') {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'codex') return 'codex';
  if (s === 'opus' || s === 'carbon') return 'opus';
  return fallback === 'codex' ? 'codex' : 'opus';
}

const KIND_COPY = {
  debug: ['连续报错排障', 'Debug Escalation'],
  risk: ['高风险变更', 'High-Risk Diff'],
  stop: ['收尾终审', 'Final Audit'],
  plan: ['方案定型', 'Plan Review'],
};

const ACT_ZH = { merge: '合并', push: '推送', deploy: '部署' };
const REASON_ZH_RULES = [
  [/^Pre-(merge|push|deploy) high-risk changes \((.+)\)$/i, (m) => `${ACT_ZH[m[1].toLowerCase()] || m[1]}前涉及高风险文件：${m[2]}`],
  [/^Pre-(merge|push|deploy) review \((\d+) files?, (\d+) lines?\)$/i, (m) => `${ACT_ZH[m[1].toLowerCase()] || m[1]}前待审 · ${m[2]} 个文件，约 ${m[3]} 行`],
  [/^Plan artifact pending review before coding \((.+)\)$/i, (m) => `方案文档待确认：${m[1]}`],
  [/^Substantial workspace diff \((\d+) files?, (\d+) lines?\)$/i, (m) => `工作区较大改动 · ${m[1]} 个文件，约 ${m[2]} 行`],
  [/^High-risk file changes \((.+)\)$/i, (m) => `涉及高风险文件：${m[1]}`],
  [/^Consecutive command failures \((\d+)\)$/i, (m) => `命令连续失败 ${m[1]} 次`],
  [/^Plan finalized via exit_plan_mode$/i, () => '执行计划已定型'],
  [/^Plan artifact updated \((.+)\)$/i, (m) => `方案文档已更新：${m[1]}`],
  [/^Plan artifact ready for review$/i, () => '方案已就绪'],
];

export function createOpusGatePillRuntime({ studioPrefs, openSubagent, isSubagentOpen, onStateChange, onManualTrigger } = {}) {
  let disposed = false;
  let prevCid = '';
  let prevBusy = null;
  let lastQuotaState = null;
  const statusGuard = createGenerationRpcGuard({ maxSize: 48 });
  const timers = createTimerBag(() => disposed);
  const dismissed = createDismissedStore('agy_studio_opus_gate_dismissed_v1', 120);
  let boostBriefCache = { key: '', cid: '', brief: '', loading: false, error: '', ts: 0 };
  let manualTriggerHandler = typeof onManualTrigger === 'function' ? onManualTrigger : null;

  const cacheKeyForCid = (cid) => (typeof cid === 'string' ? cid : '') || '__global__';
  const getCachedEntry = (cid) => statusGuard.get(cacheKeyForCid(cid));

  function fmtCompactTok(n) {
    const v = Number(n || 0);
    if (!Number.isFinite(v) || v <= 0) return '';
    if (v >= 1e6) return `${(v / 1e6).toFixed(v >= 10e6 ? 0 : 1).replace(/\.0$/, '')}M`;
    return v >= 1e3 ? `${(v / 1e3).toFixed(1)}k` : String(Math.round(v));
  }

  const getMode = () => {
    const m = studioPrefs?.get?.()?.opusGateMode;
    return m === 'off' || m === 'semi' || m === 'auto' ? m : 'semi';
  };
  const isEnabled = () => getMode() !== 'off';
  const getDefaultReviewerModel = () => normalizeReviewerModel(studioPrefs?.get?.()?.opusGateModel, 'opus');
  const proposalKey = (cid, prop) => (cid && prop ? `${cid}:${prop.kind || 'review'}:${prop.diffHash || prop.ts || 0}` : '');

  function computeSignalSig(sig) {
    if (!sig) return '';
    const ar = sig.activeReview;
    const prop = sig.proposal;
    const qs = sig.quotaState;
    const arSig = ar ? `${ar.id}|${ar.model}|${ar.calls}|${ar.outTok}|${ar.linkedOpen ? 1 : 0}` : '';
    const propSig = prop ? `${prop.key}|${prop.kind}|${prop.recommendBoost ? 1 : 0}|${prop.quotaBlocked ? 1 : 0}|${prop.quotaText}|${prop.model}` : '';
    const qSig = qs ? `${qs.claude?.fiveHourRemainingPct ?? ''}/${qs.claude?.weeklyRemainingPct ?? ''}` : '';
    return `${sig.enabled ? 1 : 0}|${sig.mode}|${sig.cid}|${sig.defaultModel}|${sig.boostAvailable ? 1 : 0}|${arSig}|${propSig}|${qSig}|${isZhUi() ? 'zh' : 'en'}`;
  }

  const { emit: emitChange, syncSig } = createSignalEmitter({
    isDisposed: () => disposed,
    computeSig: () => computeSignalSig(getSignal()),
    onStateChange,
  });

  function resolveActiveDirPath() {
    const cid = getActiveRouteCid();
    return cid ? extractWorkspaceRootFromSummary(findLiveTrajectoryStore()?.getState?.()?.trajectorySummaries?.summaries?.[cid]) : '';
  }

  function submitPromptIntoBox(box, promptText) {
    const prompt = String(promptText || '').trim();
    if (!box || !prompt) return false;
    const handleSubmit = findAgentHandleSubmit(box);
    if (handleSubmit) {
      try {
        Promise.resolve(handleSubmit([{ chunk: { case: 'text', value: prompt } }], [], () => {})).catch(() => {});
        return true;
      } catch {}
    }
    if (!insertComposerText(box, prompt)) return false;
    timers.after(() => findComposerSendButton(box)?.click(), 60);
    return true;
  }

  function findActiveReviewChild(cid = getActiveRouteCid()) {
    const m = typeof window === 'object' ? window.__ag_last_metrics : null;
    if (!cid || !m || (m.cascadeId && m.cascadeId !== cid)) return null;
    const raw = Array.isArray(m?.stats?.children) ? m.stats.children : [];
    for (let i = raw.length - 1; i >= 0; i--) {
      const ch = raw[i];
      if (!ch?.id || ch.running !== true || ch.killed) continue;
      const rawName = String(ch.agentName || ch.role || ch.title || '').trim();
      if (!/(?:^|[\s@_-])(?:opus|codex|review)(?:[\s_-]|$)/i.test(rawName)) continue;
      const hint = `${rawName} ${ch.modelName || ''} ${ch.model || ''}`;
      const model = /codex/i.test(hint) ? 'codex' : /opus|claude/i.test(hint) ? 'opus' : getDefaultReviewerModel();
      const calls = Number(ch.calls || 0);
      const outTok = Number(ch.outTok || 0);
      const linkedOpen = Boolean(typeof isSubagentOpen === 'function' && isSubagentOpen(ch.id));
      const tipParts = [rawName || (model === 'codex' ? 'codex_review' : 'review-opus')];
      if (calls > 0) tipParts.push(L(`${calls} 次调用`, `${calls} calls`));
      const tokText = outTok > 0 ? fmtCompactTok(outTok) : '';
      if (tokText) tipParts.push(`${tokText} tok`);
      tipParts.push(linkedOpen ? L('点击收起审查侧栏', 'Click to close reviewer panel') : L('点击查看审查子代理进度', 'Click to view active reviewer'));
      return { id: ch.id, label: rawName, model, calls, outTok, linkedOpen, tip: tipParts.join(' · ') };
    }
    return null;
  }

  const kindLabel = (kind) => L(...(KIND_COPY[kind] || ['手动把关', 'On-Demand Check']));

  function formatReason(rawReason) {
    const raw = String(rawReason || '').trim();
    if (!raw) return L('对当前工作区发起只读审查', 'Run a focused read-only review');
    if (!isZhUi()) return raw;
    for (const [re, fmt] of REASON_ZH_RULES) {
      const m = raw.match(re);
      if (m) return fmt(m);
    }
    return raw;
  }

  function computeLivePoolState(modelKey, quotaState = getCachedEntry(getActiveRouteCid())?.data?.quotaState || lastQuotaState || null, prop = null) {
    const key = normalizeReviewerModel(modelKey, 'opus');
    const spec = REVIEWER_META[key];
    if (key === 'codex') return { spec, fiveHourPct: null, weeklyPct: null, quotaBlocked: false, quotaText: 'Codex CLI' };
    const prefs = studioPrefs?.get?.() || {};
    const min5h = Number(prefs.opusGateMinQuota5hPct ?? 20);
    const minWeekly = Number(prefs.opusGateMinQuotaWeeklyPct ?? 15);
    const livePool = quotaState?.[spec.pool] || null;
    const isClaudeProp = prop?.quotaPool === 'claude' || !prop?.quotaPool;
    const fiveHourPct = (livePool?.fiveHourRemainingPct ?? null) ?? (isClaudeProp ? prop?.pool5hPct : null) ?? prop?.claude5hPct ?? null;
    const weeklyPct = (livePool?.weeklyRemainingPct ?? null) ?? (isClaudeProp ? prop?.poolWeeklyPct : null) ?? prop?.claudeWeeklyPct ?? null;
    const samePoolAsProp = prop?.quotaPool ? prop.quotaPool === spec.pool : spec.pool === 'claude';
    const quotaBlocked =
      fiveHourPct !== null || weeklyPct !== null
        ? (fiveHourPct !== null && fiveHourPct < min5h) || (weeklyPct !== null && weeklyPct < minWeekly)
        : samePoolAsProp && Boolean(prop?.quotaBlocked);
    const parts = [];
    if (fiveHourPct !== null && fiveHourPct !== undefined) parts.push(`5h ${Math.round(fiveHourPct)}%`);
    if (weeklyPct !== null && weeklyPct !== undefined) parts.push(`${L('周', 'Wk')} ${Math.round(weeklyPct)}%`);
    return { spec, fiveHourPct, weeklyPct, quotaBlocked, quotaText: parts.length ? `${spec.poolLabel} ${parts.join(' · ')}` : spec.shortLabel };
  }

  const dispatchDecisionStateChanged = (action, cid = '') =>
    dispatchWindowCustomEvent('agy:decision-state-changed', { source: 'opus-gate-pill', action, cid: cid || '' });

  function dismissCurrent(cid = getActiveRouteCid(), propArg = null) {
    const cacheKey = cacheKeyForCid(cid);
    const curEntry = statusGuard.get(cacheKey);
    const prop = propArg || curEntry?.data?.proposal || null;
    if (!cid || !prop) return false;
    const key = proposalKey(cid, prop);
    const hadDismissed = Boolean(key && dismissed.has(key));
    if (key) dismissed.mark(key);
    const prevProposal = curEntry?.data?.proposal || null;
    statusGuard.patch(cacheKey, (cur) => (cur.data ? { ...cur, data: { ...cur.data, proposal: null } } : null));
    if (desktopRpc.isAvailable()) {
      const diffHash = typeof prop?.diffHash === 'string' ? prop.diffHash : '';
      const ts = Number(prop?.ts || prop?.createdAt || 0);
      desktopRpc.opus.proposal
        .dismiss({ cascadeId: cid, diffHash, ts, strictCas: Boolean(diffHash || ts > 0) })
        .then((res) => {
          if (disposed) return;
          if (!res?.ok) {
            if (key && !hadDismissed) { dismissed.delete(key); dismissed.persist(); }
            statusGuard.patch(cacheKey, (cur) => (cur.data && !cur.data.proposal && prevProposal ? { ...cur, data: { ...cur.data, proposal: prevProposal } } : null));
            emitChange(true);
            fetchStatus(cid, { force: true });
            return;
          }
          if (res.matched === false && res.currentPresent) fetchStatus(cid, { force: true });
          dispatchDecisionStateChanged('dismiss-review', cid);
        });
    } else {
      dispatchDecisionStateChanged('dismiss-review', cid);
    }
    emitChange();
    return true;
  }

  async function runReview(kind = 'review', modelOverride = null) {
    const cid = getActiveRouteCid();
    const curProp = getCachedEntry(cid)?.data?.proposal || null;
    const box = getMainComposerBox();
    if (!box || !desktopRpc.isAvailable()) return false;
    const res = await desktopRpc.opus.handoff.build({
      cascadeId: cid,
      dirPath: resolveActiveDirPath(),
      kind: kind || curProp?.kind || 'review',
      model: normalizeReviewerModel(modelOverride, getDefaultReviewerModel()),
    });
    if (disposed || !res?.ok || !res.swarmPrompt) return false;
    const ok = submitPromptIntoBox(box, res.swarmPrompt);
    if (ok && cid) {
      if (curProp) dismissCurrent(cid, curProp);
      else dispatchDecisionStateChanged('run-review', cid);
    }
    return ok;
  }

  async function fetchBoostBrief(cid = getActiveRouteCid(), { force = false } = {}) {
    if (disposed || !cid || !desktopRpc.isAvailable()) return null;
    const curProp = getCachedEntry(cid)?.data?.proposal || null;
    const cacheKey = `${cid}:${curProp?.diffHash || curProp?.ts || 0}`;
    if (!force && boostBriefCache.key === cacheKey && (boostBriefCache.loading || boostBriefCache.brief)) return boostBriefCache;
    boostBriefCache = { key: cacheKey, cid, brief: '', loading: true, error: '', ts: Date.now() };
    const res = await desktopRpc.opus.boostHandoff.build({
      cascadeId: cid,
      dirPath: resolveActiveDirPath(),
      errorSig: curProp?.errorSig || curProp?.lastErrorSig || '',
      errorSigCount: curProp?.errorSigCount || curProp?.consecutiveErrors || 0,
    });
    if (disposed || boostBriefCache.key !== cacheKey) return null;
    boostBriefCache = { key: cacheKey, cid, brief: res?.ok && res.brief ? res.brief : '', loading: false, error: '', ts: Date.now() };
    if (!disposed) emitChange(true);
    return boostBriefCache;
  }

  async function runBoost(cidArg = getActiveRouteCid(), customBrief = '') {
    const cid = cidArg || getActiveRouteCid();
    const box = getMainComposerBox();
    if (!cid || !box || !hasNativeBoostSlashCommand(box)) return false;
    const curProp = getCachedEntry(cid)?.data?.proposal || null;
    let brief = String(customBrief || '').trim();
    if (!brief) {
      const cacheKey = `${cid}:${curProp?.diffHash || curProp?.ts || 0}`;
      if (boostBriefCache.key === cacheKey && boostBriefCache.brief) brief = boostBriefCache.brief;
      else if (desktopRpc.isAvailable()) {
        const res = await desktopRpc.opus.boostHandoff.build({ cascadeId: cid, dirPath: resolveActiveDirPath() });
        if (disposed) return false;
        if (res?.ok && res.brief) brief = res.brief;
      }
    }
    if (!brief) brief = `Investigate and fix this persistent failure: ${curProp?.errorSig || curProp?.lastErrorSig || curProp?.reason || 'persistent failure'}`;
    const ok = dispatchNativeBoostSlash(box, brief);
    if (ok) {
      if (curProp) dismissCurrent(cid, curProp);
      else dispatchDecisionStateChanged('run-boost', cid);
    }
    return ok;
  }

  function openActiveReview(cid = getActiveRouteCid()) {
    const liveRev = findActiveReviewChild(cid);
    if (!liveRev || typeof openSubagent !== 'function') return false;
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
    if (disposed || !desktopRpc.isAvailable()) return;
    const normCid = typeof cid === 'string' ? cid : '';
    const cacheKey = normCid || '__global__';
    const myGen = statusGuard.begin(cacheKey, { force, ttlMs: normCid ? 4000 : 15000, extra: { key: cacheKey, cid: normCid } });
    if (!myGen) return;
    desktopRpc.opus.status
      .get({ cascadeId: normCid })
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
    const mode = getMode();
    const enabled = mode !== 'off';
    const cid = (plan ? plan.cid : cidArg) || '';
    const defaultModel = getDefaultReviewerModel();
    const entry = cid ? getCachedEntry(cid) : null;
    const quotaState = entry?.data?.quotaState || lastQuotaState;
    const box = plan ? plan.box : getMainComposerBox();
    const rawProp = cid ? entry?.data?.proposal || null : null;
    const base = {
      enabled, mode, cid, defaultModel, boostAvailable: hasNativeBoostSlashCommand(box),
      activeReview: null, proposal: null, boostBrief: null, quotaState,
      computePoolState: (modelKey) => computeLivePoolState(modelKey, quotaState, rawProp),
    };
    if (!cid) return base;

    const activeReview = findActiveReviewChild(cid);
    const running = plan ? plan.running : isComposerRunning();
    const busy = plan && plan.busy !== undefined ? Boolean(plan.busy || running) : isConversationBusy(cid, { isRunning: running });
    const editorEmpty = plan ? plan.editorEmpty : isComposerEditorEmpty(box);
    let proposal = null;
    if (enabled && !activeReview && !busy && editorEmpty && rawProp && !rawProp.dismissed) {
      const key = proposalKey(cid, rawProp);
      if (!dismissed.has(key)) {
        const live = computeLivePoolState(defaultModel, quotaState, rawProp);
        const kLbl = kindLabel(rawProp.kind);
        proposal = {
          ...rawProp,
          key,
          kindLabel: kLbl,
          formattedReason: formatReason(rawProp.reason),
          quotaBlocked: live.quotaBlocked,
          quotaText: live.quotaText,
          model: defaultModel,
          tip: `${kLbl}: ${rawProp.reason || ''} · ${live.spec.shortLabel} · ${live.quotaText}`,
        };
      }
    }
    const briefKey = proposal ? `${cid}:${proposal.diffHash || proposal.ts || 0}` : '';
    return { ...base, activeReview, proposal, boostBrief: briefKey && boostBriefCache.key === briefKey ? boostBriefCache : null };
  }

  const offStudioPrefs = studioPrefs?.subscribe?.(() => { if (!disposed) emitChange(); });

  function read(snapshot = null) {
    if (disposed) return null;
    const cid = snapshot ? snapshot.cid : getActiveRouteCid();
    const box = snapshot ? snapshot.mainBox : getMainComposerBox();
    const running = snapshot ? snapshot.isRunning : isComposerRunning();
    return {
      enabled: isEnabled(),
      cid,
      box,
      running,
      busy: snapshot ? Boolean(snapshot.isBusy || running) : isConversationBusy(cid, { isRunning: running }),
      editorEmpty: cid ? isComposerEditorEmpty(box) : true,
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
      if (cid && !busy) fetchStatus(cid, { force: true });
      else if (!lastQuotaState) fetchStatus('', { force: false });
    } else if (prevBusy === true && !busy && cid) {
      timers.schedule('settle', () => { if (!isConversationBusy(cid) && getActiveRouteCid() === cid) fetchStatus(cid, { force: true }); }, 650);
    } else if (cid && !busy && !getCachedEntry(cid)?.data && !getCachedEntry(cid)?.inFlight) {
      fetchStatus(cid);
    } else if (!cid && !lastQuotaState && !statusGuard.get('__global__')?.inFlight) {
      fetchStatus('', { force: false });
    }
    prevBusy = busy;
    syncSig(computeSignalSig(getSignal(cid, { ...plan, busy })), Boolean(snapshot));
  }

  function sync() { if (!disposed) write(null, read(null)); }
  function setManualTriggerHandler(fn) { manualTriggerHandler = typeof fn === 'function' ? fn : null; }

  const offDecisionChanged = bindWindowEvent('agy:decision-state-changed', (ev) => {
    if (disposed || ev?.detail?.source === 'opus-gate-pill') return;
    const activeCid = getActiveRouteCid();
    const targetCid = typeof ev?.detail?.cid === 'string' ? ev.detail.cid.trim() : '';
    if (targetCid && activeCid && targetCid !== activeCid) return;
    const invalidateCid = targetCid || activeCid;
    if (invalidateCid) statusGuard.delete(cacheKeyForCid(invalidateCid));
    else statusGuard.clear();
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
    topics: ['composer', 'route', 'prefs', 'metrics', 'subagent'],
    read, write, sync, dispose, getSignal, fetchStatus, fetchBoostBrief,
    runBoost, runReview, dismissProposal: dismissCurrent, openActiveReview, setManualTriggerHandler,
  };
}
