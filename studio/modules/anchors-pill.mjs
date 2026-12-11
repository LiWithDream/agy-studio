/**
 * Headless Compaction Generation (`G`), One-Click Milestone Handoff, Async Auto-Title
 * & Lineage Controller (`studio/modules/anchors-pill.mjs`).
 */
import {
  createDismissedStore,
  createGenerationRpcGuard,
  createTimerBag,
  detectComposerWorkspaceRoot,
} from '../core/composer-dom.mjs';
import { getActiveRouteCid, isComposerRunning, isConversationBusy, isHandoffBusy, isZhUi, L } from '../core/env.mjs';
import { copyTextToClipboard, createSignalEmitter } from '../core/ui-helpers.mjs';
import { desktopRpc } from '../shared/rpc-client.mjs';

export function createAnchorsPillRuntime({ studioPrefs, onStateChange } = {}) {
  let disposed = false;
  let prevCid = '';
  let prevBusy = null;
  const statusGuard = createGenerationRpcGuard({ maxSize: 64 });
  const timers = createTimerBag(() => disposed);
  const dismissedStrips = createDismissedStore('agy_studio_handoff_strip_dismissed_v1', 120);
  let handoffInFlight = false;
  const nextStepByCid = new Map();
  const optionsByCid = new Map();
  const charterViewByCid = new Map();
  const forceCharterVisibleCids = new Set();
  let pendingExpandCharterCid = '';
  let handoffFeedback = { cid: '', tone: '', text: '' };

  const getCachedStatusData = (cid) => statusGuard.get(cid)?.data || null;
  const getBridge = () => (typeof window !== 'undefined' ? window.__agClaudeUxBridge : null);
  const getConvInfoFn = () => {
    const fn = getBridge()?.getConversationInfo;
    return typeof fn === 'function' ? fn : null;
  };
  const isEnabled = () => (studioPrefs?.get?.()?.anchorsMode || 'semi') !== 'off';
  const stripKey = (cid, targetCid) => `${cid}:${targetCid}`;
  const isStripDismissed = (cid, targetCid) => Boolean(cid && targetCid && dismissedStrips.has(stripKey(cid, targetCid)));

  function patchCachedStatusData(cid, updater) {
    statusGuard.patch(cid, (prev) => {
      if (!prev.data) return null;
      const nextData = updater(prev.data);
      return nextData ? { ...prev, data: nextData } : null;
    });
  }

  function resolveHandoffContext(cid) {
    const bridge = getBridge();
    const base = typeof bridge?.resolveActiveConversationContext === 'function' ? bridge.resolveActiveConversationContext(cid) : null;
    return {
      cid: String(base?.cid || cid || ''),
      projectId: String(base?.projectId || ''),
      projectName: String(base?.projectName || ''),
      repoRoot: String(base?.repoRoot || detectComposerWorkspaceRoot(cid) || '').trim(),
      composerDraft: String(base?.composerDraft || ''),
      title: String(base?.title || ''),
      activeModelLabel: String(base?.activeModelLabel || ''),
      activeModelId: String(base?.activeModelId || ''),
    };
  }

  function resolveCidContext(cid) {
    const cached = getCachedStatusData(cid);
    const hCtx = cid ? resolveHandoffContext(cid) : {};
    return { cached, hCtx, repoRoot: cached?.repoRoot || hCtx.repoRoot || '' };
  }

  function computeSignalSig(sig) {
    if (!sig) return '';
    const fb = sig.feedback ? `${sig.feedback.tone || ''}:${sig.feedback.text || ''}` : '';
    const tgt = sig.handoffTarget ? `${sig.handoffTarget.cid}:${sig.handoffTarget.title}` : '';
    const anc = Array.isArray(sig.ancestors) ? sig.ancestors.map((a) => `${a.cid}:${a.title || ''}`).join(',') : '';
    const drifts = Array.isArray(sig.docDrifts) ? sig.docDrifts.map((d) => d.id).join(',') : '';
    const schedCnt = Array.isArray(sig.activeParentSchedules) ? sig.activeParentSchedules.length : 0;
    const opts = sig.options || {};
    const optSig = `${opts.archiveParent !== false ? 1 : 0}:${opts.retireSchedules !== false ? 1 : 0}:${opts.syncDocDrift !== false ? 1 : 0}`;
    const meta = sig.handoffMeta ? `${sig.handoffMeta.approxKb || 0}:${sig.handoffMeta.hasCheckpoint ? 1 : 0}:${sig.handoffMeta.postTurnCount || 0}` : '';
    const s = sig.charterSummary;
    const lr = s?.latestReceipt;
    const lrSig = lr ? `${lr.id || ''}:${lr.kind || lr.type || ''}:${lr.compactionNumber ?? lr.compactionNum ?? lr.cpNum ?? 0}:${lr.escortRevision || 0}:${Array.isArray(lr.items) ? lr.items.length : lr.count ?? lr.injectedCount ?? lr.itemCount ?? 0}` : '';
    const cs = s ? `${s.revision || 0}:${s.hasSignal ? 1 : 0}:${s.milestoneCount ?? 0}:${s.artifactCount ?? 0}:${s.vetoCount ?? s.userVetoCount ?? s.guardrailCount ?? 0}:${s.deadEndCount ?? s.verifiedDeadEndCount ?? s.tombstoneCount ?? 0}:${s.quantAnchorCount ?? s.anchorCount ?? s.pinnedTargetCount ?? 0}:${lrSig}:${s.userGoalOverride || ''}:${s.rootGoal || ''}` : '';
    const pitSig = Array.isArray(sig.repoPitfalls) ? sig.repoPitfalls.map((p) => `${p?.id || ''}:${p?.escorted ? 1 : 0}:${p?.status || ''}`).join(',') : '';
    const wt = sig.workspaceTruth;
    const wtSig = wt ? `${wt.branch || ''}:${wt.branchStatus || ''}:${wt.headSha || ''}:${wt.dirtyStatus || ''}:${wt.dirtyCount ?? 'null'}:${wt.topLevel || ''}` : '';
    return `${sig.enabled ? 1 : 0}|${sig.statusReady ? 1 : 0}|${sig.cid}|${sig.compactionCount}|${sig.recommended ? 1 : 0}|${sig.handedOff ? 1 : 0}|${sig.phase || ''}|${tgt}|${anc}|${drifts}|${schedCnt}|${optSig}|${sig.parentModelLabel || ''}|${sig.activeWorktreeRoot || ''}|${sig.stripDismissed ? 1 : 0}|${meta}|${sig.repoRoot}|${sig.projectName}|${sig.composerDraft}|${sig.inFlight ? 1 : 0}|${fb}|${sig.legacyAnchorsFile || ''}|${cs}|${pitSig}|${wtSig}|${sig.charterLoading ? 1 : 0}|${sig.charterForceVisible ? 1 : 0}|${sig.charterStripDismissed ? 1 : 0}|${sig.radarStripDismissed ? 1 : 0}|${sig.charterSaveNotice || ''}|${pendingExpandCharterCid === sig.cid ? 1 : 0}`;
  }

  const { emit: emitChange, syncSig } = createSignalEmitter({
    isDisposed: () => disposed,
    computeSig: () => computeSignalSig(getSignal()),
    onStateChange,
  });

  function dismissStrip(cid = getActiveRouteCid(), targetCid = '') {
    const cleanCid = String(cid || '').trim();
    const cleanTarget = String(targetCid || resolveLiveHandoffTarget(cleanCid).target?.cid || '').trim();
    if (!cleanCid || !cleanTarget) return false;
    dismissedStrips.add(stripKey(cleanCid, cleanTarget));
    if (cleanTarget === 'charter' || cleanTarget.startsWith('anc:')) {
      forceCharterVisibleCids.delete(cleanCid);
      if (pendingExpandCharterCid === cleanCid) pendingExpandCharterCid = '';
      dismissedStrips.add(stripKey(cleanCid, 'charter'));
    }
    dismissedStrips.persist();
    emitChange(true);
    return true;
  }

  function readMetricsGenForCid(cid) {
    if (!cid || typeof window === 'undefined') return 0;
    const m = window.__ag_last_metrics;
    if (!m || (m.cascadeId && m.cascadeId !== cid)) return 0;
    return Math.max(0, Number(m.metrics?.compactionCount || m.stats?.compactions || 0));
  }

  function setHandoffFeedback(cid, tone, text, ttlMs = 5000) {
    timers.clear('feedback');
    handoffFeedback = { cid: cid || '', tone: tone || 'ok', text: text || '' };
    if (text && ttlMs > 0) {
      timers.schedule('feedback', () => { handoffFeedback = { cid: '', tone: '', text: '' }; emitChange(); }, ttlMs);
    }
    emitChange();
  }

  function getHandoffOptions(cid = getActiveRouteCid()) {
    const base = { archiveParent: true, retireSchedules: true, syncDocDrift: true };
    const cur = cid ? optionsByCid.get(cid) : null;
    return cur ? { ...base, ...cur } : base;
  }

  function patchHandoffOptions(cid = getActiveRouteCid(), patch = {}) {
    if (!cid || !patch || typeof patch !== 'object') return getHandoffOptions(cid);
    const next = { ...getHandoffOptions(cid) };
    for (const k of ['archiveParent', 'retireSchedules', 'syncDocDrift']) {
      if (patch[k] !== undefined) next[k] = Boolean(patch[k]);
    }
    optionsByCid.set(cid, next);
    emitChange(true);
    return next;
  }

  function fetchStatus(cid, force = false) {
    if (disposed || !cid || !desktopRpc.isAvailable()) return;
    const myGen = statusGuard.begin(cid, { force, ttlMs: 3500 });
    if (!myGen) return;
    desktopRpc.anchors.status
      .get({ cascadeId: cid, repoRoot: detectComposerWorkspaceRoot(cid) })
      .then((res) => {
        if (disposed || !statusGuard.isCurrent(cid, myGen)) return;
        statusGuard.finish(cid, myGen, { ok: Boolean(res?.ok), data: res });
        emitChange();
      });
  }

  const getNextStep = (cid = getActiveRouteCid()) => (cid ? nextStepByCid.get(cid) || '' : '');
  const setNextStep = (cid = getActiveRouteCid(), text = '') => { if (cid) nextStepByCid.set(cid, String(text ?? '').slice(0, 2000)); };
  function openHandoffTarget(targetCid) {
    const clean = String(targetCid || '').trim();
    if (!clean) return false;
    getBridge()?.openConversationFromProject?.(clean);
    return true;
  }

  async function renameConversationWithRetry(targetCid, nextTitle, { expectedPreviousTitle = '' } = {}) {
    const cleanCid = String(targetCid || '').trim();
    const cleanTitle = String(nextTitle || '').trim().slice(0, 120);
    const bridge = getBridge();
    if (disposed || !cleanCid || !cleanTitle || typeof bridge?.renameConversation !== 'function') return false;

    let prevWait = 0;
    for (const totalDelay of [0, 800, 2500]) {
      const delta = totalDelay - prevWait;
      prevWait = totalDelay;
      if (delta > 0) await timers.wait(delta);
      if (disposed) return false;

      const info = typeof bridge.getConversationInfo === 'function' ? bridge.getConversationInfo(cleanCid) : null;
      if (info?.storeReady) {
        if (!info.exists) continue;
        if (info.customTitle === cleanTitle) return true;
        if (info.customTitle && info.customTitle !== expectedPreviousTitle) return false;
      }

      let ok = false;
      try { ok = Boolean(await bridge.renameConversation(cleanCid, cleanTitle)); } catch { ok = false; }
      if (disposed) return false;
      if (ok) {
        const after = typeof bridge.getConversationInfo === 'function' ? bridge.getConversationInfo(cleanCid) : null;
        if (!after || after.customTitle === cleanTitle || !after.storeReady) { emitChange(true); return true; }
      }
    }
    return false;
  }

  function finalizeCreatedHandoff({ fromCid, newCid, daemonRes, currentGen, fromTitle, nextStep, lang, options = {} }) {
    if (disposed || !fromCid || !newCid || !desktopRpc.isAvailable()) return;
    const fallbackTitle = String(daemonRes?.fallbackTitle || '').trim();
    if (daemonRes?.handoffNonce) {
      desktopRpc.anchors.lineage
        .record(
          {
            fromCid,
            toCid: newCid,
            nonce: daemonRes.handoffNonce,
            title: fallbackTitle,
            fromTitle,
            compactionCountAtHandoff: currentGen,
            phase: daemonRes.phase || 'EXECUTING',
            retireParentSchedules: options.retireSchedules !== false,
            archiveParent: options.archiveParent !== false,
            activeWorktreeRoot: daemonRes.activeWorktreeRoot || '',
            mainRepoRoot: daemonRes.repoRoot || '',
          },
          { timeoutMs: 4000 }
        )
        .then((res) => {
          if (disposed || !res?.ok || !res.lineage) return;
          patchCachedStatusData(fromCid, (d) => ({ ...d, handoffLineage: res.lineage, handoffReArmed: false, handoffRecommended: false }));
          emitChange(true);
        });
    }
    if (fallbackTitle) void renameConversationWithRetry(newCid, fallbackTitle, { expectedPreviousTitle: '' });
    desktopRpc.anchors.handoffTitle
      .generate({ fromCid, toCid: newCid, oldTitle: fromTitle, nextStep, lang }, { timeoutMs: 6500 })
      .then((res) => {
        if (disposed || !res?.ok || res.source !== 'ai' || !res.title) return;
        const lin = getCachedStatusData(fromCid)?.handoffLineage;
        if (lin) {
          const patchList = (arr) => Array.isArray(arr) ? arr.map((item) => (item && (item.toCid === newCid || item.cid === newCid) ? { ...item, title: res.title } : item)) : arr;
          patchCachedStatusData(fromCid, (d) => ({
            ...d,
            handoffLineage: {
              ...lin,
              directChildren: patchList(lin.directChildren),
              chain: patchList(lin.chain),
              chainTip: lin.chainTip?.cid === newCid ? { ...lin.chainTip, title: res.title } : lin.chainTip,
            },
          }));
          emitChange(true);
        }
        if (res.title !== fallbackTitle) void renameConversationWithRetry(newCid, res.title, { expectedPreviousTitle: fallbackTitle });
      })
      .catch(() => {});
  }

  async function executeHandoff({ cid: cidArg = getActiveRouteCid(), copyOnly = false, onSuccessClose = null } = {}) {
    const cid = cidArg || getActiveRouteCid();
    if (disposed || handoffInFlight || !cid || !desktopRpc.isAvailable()) return false;
    if (!copyOnly && isComposerRunning()) {
      setHandoffFeedback(cid, 'warn', L('当前对话仍在生成中，请等待完成后再换窗。', 'Wait for the active reply to finish before handing off.'));
      return false;
    }

    const { cached, hCtx, repoRoot } = resolveCidContext(cid);
    const currentGen = Math.max(Number(cached?.compactionCount || 0), readMetricsGenForCid(cid));
    const lang = isZhUi() ? 'zh' : 'en';
    const nextStep = String(nextStepByCid.get(cid) || '').trim();
    const handoffOpts = getHandoffOptions(cid);
    const parentModelHint = String(hCtx.activeModelLabel || hCtx.activeModelId || '').trim();
    const bridge = getBridge();

    handoffInFlight = true;
    emitChange();

    const finishSuccess = (newCid, daemonRes, notice, openNew) => {
      nextStepByCid.delete(cid);
      if (newCid) {
        finalizeCreatedHandoff({ fromCid: cid, newCid, daemonRes, currentGen, fromTitle: hCtx.title || '', nextStep, lang, options: handoffOpts });
      }
      if (openNew && newCid) bridge?.openConversationFromProject?.(newCid);
      if (handoffOpts.archiveParent !== false) void bridge?.archiveConversation?.(cid, true);
      onSuccessClose?.();
      bridge?.showProjectsFloatingNotice?.(notice);
      return true;
    };

    try {
      const daemonRes = await desktopRpc.anchors.handoff.create(
        {
          cascadeId: cid,
          repoRoot,
          projectId: hCtx.projectId || '',
          fromTitle: hCtx.title || '',
          parentModelHint,
          lang,
          userInitiated: true,
          nextStep,
          archiveParent: !copyOnly && handoffOpts.archiveParent !== false,
          retireParentSchedules: !copyOnly && handoffOpts.retireSchedules !== false,
          syncDocDrift: !copyOnly && handoffOpts.syncDocDrift !== false,
          promptOnly: Boolean(copyOnly),
          preferRendererLaunch: Boolean(!copyOnly && typeof bridge?.launchMilestoneHandoffChat === 'function'),
        },
        { timeoutMs: 6000 }
      );
      if (disposed) return false;
      if (!daemonRes?.ok || !daemonRes.handoffPrompt) {
        setHandoffFeedback(cid, 'error', L(`生成交接单失败：${daemonRes?.error || 'unknown'}`, `Failed to build handoff: ${daemonRes?.error || 'unknown'}`));
        return false;
      }
      if (copyOnly) {
        const copied = await copyTextToClipboard(daemonRes.handoffPrompt);
        setHandoffFeedback(cid, copied ? 'ok' : 'warn', copied ? L('已复制交接单到剪贴板 ✓', 'Copied handoff brief to clipboard ✓') : L('交接单已生成，但剪贴板写入受限。', 'Handoff built, but clipboard write failed.'));
        return copied;
      }
      if (daemonRes.mode === 'created' && daemonRes.newConversationId) {
        await copyTextToClipboard(daemonRes.handoffPrompt);
        return finishSuccess(daemonRes.newConversationId, daemonRes, L('已完成谱系换窗交接 ✓', 'Lineage handoff chat started ✓'), true);
      }
      if (typeof bridge?.launchMilestoneHandoffChat !== 'function') {
        await copyTextToClipboard(daemonRes.handoffPrompt);
        setHandoffFeedback(cid, 'warn', L('桌面建窗桥接不可用，已复制无损交接单到剪贴板 ✓', 'Desktop launcher unavailable; copied handoff prompt ✓'));
        return false;
      }
      const launchRes = await bridge.launchMilestoneHandoffChat({
        projectId: hCtx.projectId || '',
        repoRoot: repoRoot || daemonRes.repoRoot || '',
        prompt: daemonRes.handoffPrompt,
        expectedFromCid: cid,
        modelHint: parentModelHint || daemonRes.parentModelHint || '',
      });
      if (disposed) return false;
      if (launchRes?.ok && launchRes?.status === 'created') {
        return finishSuccess(launchRes.newConversationId, daemonRes, L('已新建并切换到交接窗口 ✓', 'Switched to new handoff chat ✓'), false);
      }
      await copyTextToClipboard(daemonRes.handoffPrompt);
      if (launchRes?.status === 'uncertain') {
        setHandoffFeedback(cid, 'warn', L('交接已提交但新会话尚未确认出现，请先查看侧边栏避免重复创建；交接单已备份到剪贴板。', 'Handoff submitted; check the sidebar before pasting to avoid duplicate chats (prompt copied).'), 8000);
      } else if (launchRes?.phase === 'scope_mismatch') {
        setHandoffFeedback(cid, 'warn', L('当前会话未绑定项目（或选择器仍指向其他项目/目录），已安全中止并复制交接单到剪贴板 ✓', 'Aborted due to workspace/project scope mismatch; handoff prompt copied ✓'), 8000);
      } else {
        setHandoffFeedback(cid, 'warn', L(`自动新建未完成（${launchRes?.error || 'unknown'}），已复制交接单到剪贴板 ✓`, `Auto-launch fell back (${launchRes?.error || 'unknown'}); handoff prompt copied ✓`), 6000);
      }
      return false;
    } catch (err) {
      setHandoffFeedback(cid, 'error', L(`换窗请求失败：${String(err?.message || err)}`, `Handoff error: ${String(err?.message || err)}`));
      return false;
    } finally {
      handoffInFlight = false;
      if (!disposed) emitChange();
    }
  }

  async function cleanupLegacyAnchors(cidArg = getActiveRouteCid()) {
    if (disposed || !desktopRpc.isAvailable()) return false;
    const cid = cidArg || getActiveRouteCid();
    const { repoRoot } = resolveCidContext(cid);
    if (!cid && !repoRoot) return false;
    const res = await desktopRpc.anchors.retiredFiles.cleanup({ cascadeId: cid || '', repoRoot }, { timeoutMs: 4000 });
    if (disposed || !res?.ok) return false;
    patchCachedStatusData(cid, (d) => ({ ...d, legacyAnchorsFile: '' }));
    emitChange();
    return true;
  }

  const getCharterState = (cid = getActiveRouteCid()) =>
    charterViewByCid.get(cid) || { view: null, summary: null, loading: false, ts: 0, saveNotice: '' };

  function mergeCharterIntoStatus(cid, res, fallbackPitfallsFn = null) {
    patchCachedStatusData(cid, (d) => {
      const next = { ...d };
      if (res.summary) next.charterSummary = res.summary;
      if (Array.isArray(res.repoPitfalls)) next.repoPitfalls = res.repoPitfalls;
      else if (Array.isArray(res.view?.repoPitfalls)) next.repoPitfalls = res.view.repoPitfalls;
      else if (fallbackPitfallsFn && Array.isArray(d.repoPitfalls)) next.repoPitfalls = fallbackPitfallsFn(d.repoPitfalls);
      if (res.view?.workspaceTruth) next.workspaceTruth = res.view.workspaceTruth;
      return next;
    });
  }

  async function fetchCharterView(cidArg = getActiveRouteCid(), force = false) {
    const cid = String(cidArg || '').trim();
    if (disposed || !cid || !desktopRpc.isAvailable()) return null;
    const prev = getCharterState(cid);
    if (!force && (prev.loading || (prev.view && Date.now() - prev.ts < 2500))) {
      return prev.view ? { ok: true, view: prev.view, summary: prev.summary } : null;
    }
    charterViewByCid.set(cid, { ...prev, loading: true });
    if (!prev.view) emitChange(true);

    const { hCtx, repoRoot } = resolveCidContext(cid);
    const res = await desktopRpc.anchors.charter.get({ cascadeId: cid, repoRoot, currentTitle: hCtx.title || '' }, { timeoutMs: 4000 });
    if (disposed) return null;
    const cur = getCharterState(cid);
    if (res?.ok && res.view) {
      charterViewByCid.set(cid, { ...cur, view: res.view, summary: res.summary || cur.summary, loading: false, ts: Date.now() });
      if (res.summary || Array.isArray(res.repoPitfalls) || Array.isArray(res.view.repoPitfalls) || res.view.workspaceTruth) {
        mergeCharterIntoStatus(cid, res);
      }
      emitChange(true);
      return res;
    }
    charterViewByCid.set(cid, { ...cur, loading: false });
    emitChange(true);
    return null;
  }

  async function updateCharter(cidArg = getActiveRouteCid(), patch = {}) {
    const cid = String(cidArg || '').trim();
    if (disposed || !cid || !desktopRpc.isAvailable()) return false;
    const { cached, hCtx, repoRoot } = resolveCidContext(cid);
    const op = String(patch?.op || '').trim();
    const isRedistill = op === 'redistill';
    const isEscort = op === 'escort_repo_pitfalls';
    const isDismissPitfall = op === 'dismiss_repo_pitfall';
    const isDismissPitfalls = op === 'dismiss_repo_pitfalls';
    const isV4Op =
      isEscort ||
      isDismissPitfall ||
      isDismissPitfalls ||
      op === 'dismiss_v4_item' ||
      op === 'dismiss_v4_items' ||
      op === 'resolve_v4_item' ||
      op === 'dismiss_milestone' ||
      op === 'set_goal';
    try {
      const res = await desktopRpc.anchors.charter.update(
        { cascadeId: cid, repoRoot, currentTitle: hCtx.title || '', ...patch },
        { timeoutMs: isRedistill ? 8000 : 5000 }
      );
      if (disposed || !res?.ok) return false;
      const cur = getCharterState(cid);

      let notice = '';
      if (isRedistill) notice = L('已刷新任务谱系状态', 'Task lineage refreshed');
      else if (isEscort) {
        const prevUnescorted = (Array.isArray(cached?.repoPitfalls) ? cached.repoPitfalls : []).filter((p) => p && !p.escorted && p.status !== 'dismissed' && p.status !== 'escorted').length;
        const rawCount = Number(res.escortedCount ?? res.count ?? (Array.isArray(res.escortedIds) ? res.escortedIds.length : 0) ?? (Array.isArray(patch.ids) ? patch.ids.length : 0));
        const count = rawCount > 0 ? rawCount : prevUnescorted > 0 ? prevUnescorted : 1;
        notice = L(`已带入 ${count} 条同仓避坑，下轮生效 ✓`, `Activated ${count} repo pitfall${count > 1 ? 's' : ''}, active next turn ✓`);
        getBridge()?.showProjectsFloatingNotice?.(notice);
      } else if (isDismissPitfall) notice = L('已忽略该条同仓避坑', 'Ignored repo pitfall');
      else if (isDismissPitfalls) {
        const n = Array.isArray(patch.ids) ? patch.ids.length : Number(res.dismissedCount || 0) || 1;
        notice = L(`已清理 ${n} 条早期英文避坑`, `Ignored ${n} repo pitfall${n > 1 ? 's' : ''}`);
      } else if (op === 'dismiss_v4_item') notice = L('已忽略该条记录 · 下轮不再注入', 'Dismissed item · excluded next turn');
      else if (op === 'dismiss_v4_items') {
        const n = Array.isArray(patch.ids) ? patch.ids.length : Number(res.dismissedCount || 0) || 1;
        notice = L(`已清理 ${n} 条早期记录`, `Cleared ${n} legacy record${n > 1 ? 's' : ''}`);
      } else if (op === 'resolve_v4_item') notice = L('已标记解决 · 下轮不再注入', 'Marked resolved · excluded next turn');
      else if (op === 'dismiss_milestone') notice = L('已移除该阶段进展', 'Dismissed milestone');
      else if (op === 'set_goal') notice = String(patch.text || '').trim() ? L('已更新任务目标', 'Task goal updated') : L('已清除自定义目标', 'Custom goal cleared');
      else notice = L(`已保存 · rev ${res.revision || 1} · 下轮同步模型`, `Saved · rev ${res.revision || 1} · Synced next turn`);

      charterViewByCid.set(cid, { view: res.view || cur.view || null, summary: res.summary || cur.summary || null, loading: false, ts: Date.now(), saveNotice: notice });
      timers.schedule(`charterSave:${cid}`, () => {
        const latest = charterViewByCid.get(cid);
        if (latest) { charterViewByCid.set(cid, { ...latest, saveNotice: '' }); emitChange(true); }
      }, 4000);

      mergeCharterIntoStatus(cid, res, (list) => {
        if (isDismissPitfall && patch.id) return list.filter((p) => p && p.id !== patch.id);
        if (isDismissPitfalls && Array.isArray(patch.ids) && patch.ids.length > 0) {
          const idSet = new Set(patch.ids);
          return list.filter((p) => p && !idSet.has(p.id));
        }
        if (isEscort) {
          const targetIds = Array.isArray(patch.ids) && patch.ids.length > 0 ? new Set(patch.ids) : null;
          return list.map((p) => (p && (!targetIds || targetIds.has(p.id)) ? { ...p, escorted: true } : p));
        }
        return list;
      });
      emitChange(true);
      if (isV4Op) {
        fetchStatus(cid, true);
        if (!res.view && cur.view) void fetchCharterView(cid, true);
      }
      return true;
    } catch {}
    return false;
  }

  function escortRepoPitfalls(cidArg = getActiveRouteCid(), ids = null) {
    const patch = Array.isArray(ids) && ids.length > 0
      ? { op: 'escort_repo_pitfalls', ids, id: ids[0] }
      : typeof ids === 'string' && ids.trim()
        ? { op: 'escort_repo_pitfalls', ids: [ids.trim()], id: ids.trim() }
        : { op: 'escort_repo_pitfalls' };
    return updateCharter(cidArg, patch);
  }

  const updateCharterIdOp = (op, cidArg = getActiveRouteCid(), id = '') => {
    const cleanId = String(id || '').trim();
    return cleanId ? updateCharter(cidArg, { op, id: cleanId }) : Promise.resolve(false);
  };
  const dismissRepoPitfall = (cidArg, id) => updateCharterIdOp('dismiss_repo_pitfall', cidArg, id);
  function dismissRepoPitfalls(cidArg = getActiveRouteCid(), ids = []) {
    const cleanIds = (Array.isArray(ids) ? ids : []).map((x) => String(x || '').trim()).filter(Boolean);
    if (cleanIds.length === 0) return Promise.resolve(false);
    return updateCharter(cidArg, { op: 'dismiss_repo_pitfalls', ids: cleanIds });
  }
  const dismissV4Item = (cidArg, id) => updateCharterIdOp('dismiss_v4_item', cidArg, id);
  const resolveV4Item = (cidArg, id) => updateCharterIdOp('resolve_v4_item', cidArg, id);
  const dismissMilestone = (cidArg, id) => updateCharterIdOp('dismiss_milestone', cidArg, id);

  function dismissV4Items(cidArg = getActiveRouteCid(), ids = []) {
    const cleanIds = (Array.isArray(ids) ? ids : []).map((x) => String(x || '').trim()).filter(Boolean);
    if (cleanIds.length === 0) return Promise.resolve(false);
    return updateCharter(cidArg, { op: 'dismiss_v4_items', ids: cleanIds });
  }

  function setGoal(cidArg = getActiveRouteCid(), text = '') {
    const cleanText = String(text ?? '').trim().slice(0, 300);
    return updateCharter(cidArg, { op: 'set_goal', text: cleanText });
  }

  async function openArtifact(filePath, cidArg = getActiveRouteCid()) {
    const targetPath = String(filePath || '').trim();
    if (disposed || !targetPath || !desktopRpc.isAvailable()) return false;
    const { repoRoot } = resolveCidContext(cidArg || getActiveRouteCid());
    const res = await desktopRpc.host.file.reveal(
      { targetPath, ...(repoRoot ? { dirPath: repoRoot } : {}) },
      { timeoutMs: 5000 }
    );
    if (!disposed && res?.ok === false) {
      getBridge()?.showProjectsFloatingNotice?.(L('无法定位该文档', 'Could not reveal document'));
    }
    return Boolean(res?.ok);
  }

  function requestExpandCharter(cidArg = getActiveRouteCid()) {
    const cid = String(cidArg || '').trim();
    if (disposed || !cid) return false;
    forceCharterVisibleCids.add(cid);
    dismissedStrips.delete(stripKey(cid, 'charter'));
    const cached = getCachedStatusData(cid);
    const rawAncestors = Array.isArray(cached?.handoffLineage?.ancestors) ? cached.handoffLineage.ancestors : [];
    const parent = rawAncestors[rawAncestors.length - 1] || null;
    if (parent?.cid) dismissedStrips.delete(stripKey(cid, `anc:${parent.cid}`));
    dismissedStrips.persist();
    pendingExpandCharterCid = cid;
    emitChange(true);
    if (!cached) fetchStatus(cid, true);
    void fetchCharterView(cid, true);
    return true;
  }

  function consumeExpandCharterRequest(cidArg = getActiveRouteCid()) {
    const cid = String(cidArg || '').trim();
    if (!cid || pendingExpandCharterCid !== cid) return false;
    pendingExpandCharterCid = '';
    return true;
  }

  function resolveLiveHandoffTarget(cid) {
    const cached = getCachedStatusData(cid);
    const lineage = cached?.handoffLineage || null;
    const chain = Array.isArray(lineage?.chain) ? lineage.chain : [];
    if (!chain.length) return { target: null, reArmed: false };

    const getConvInfo = getConvInfoFn();
    let liveNode = null;
    let liveTitle = '';
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const node = chain[i];
      if (!node?.cid) continue;
      if (getConvInfo) {
        const info = getConvInfo(node.cid);
        if (info?.storeReady && (!info.exists || info.archived)) continue;
        liveTitle = String(info?.title || node.title || '').trim();
      } else {
        liveTitle = String(node.title || '').trim();
      }
      liveNode = node;
      break;
    }
    if (!liveNode) return { target: null, reArmed: false };
    const compactionCount = Math.max(Number(cached?.compactionCount || 0), readMetricsGenForCid(cid));
    return {
      target: { cid: liveNode.cid, title: liveTitle || liveNode.cid.slice(0, 8), ts: Number(liveNode.ts || 0), hops: Number(liveNode.hops || 1) },
      reArmed: Boolean(cached?.handoffReArmed) || compactionCount > Number(lineage?.latestCompactionCountAtHandoff || 0),
    };
  }

  function getSignal(cidArg = getActiveRouteCid()) {
    const enabled = isEnabled();
    const cid = cidArg || '';
    const base = {
      enabled, statusReady: false, cid, compactionCount: 0, recommended: false, handedOff: false,
      handoffTarget: null, stripDismissed: false, charterStripDismissed: false, radarStripDismissed: false,
      handoffMeta: null, repoRoot: '', projectName: '', composerDraft: '', nextStep: '', inFlight: false,
      feedback: null, repoPitfalls: [], workspaceTruth: null,
    };
    if (!enabled || !cid) return base;
    const { cached, hCtx, repoRoot } = resolveCidContext(cid);
    const statusReady = Boolean(cached);
    const compactionCount = Math.max(Number(cached?.compactionCount || 0), readMetricsGenForCid(cid));
    const { target, reArmed } = resolveLiveHandoffTarget(cid);
    const getConvInfo = getConvInfoFn();
    const ancestors = (Array.isArray(cached?.handoffLineage?.ancestors) ? cached.handoffLineage.ancestors : []).map((anc) => ({
      ...anc,
      title: String((getConvInfo ? getConvInfo(anc.cid)?.title : '') || anc.title || anc.cid.slice(0, 8)).trim(),
    }));
    const immediateParent = ancestors[ancestors.length - 1] || null;
    const charterState = charterViewByCid.get(cid) || null;
    return {
      ...base,
      statusReady,
      compactionCount,
      recommended: compactionCount >= 2 && (!target || reArmed),
      handedOff: Boolean(target && !reArmed),
      phase: cached?.handoffPhase || 'EXECUTING',
      handoffTarget: target,
      ancestors,
      hopIndex: ancestors.length,
      ancestorStripDismissed: Boolean(immediateParent && isStripDismissed(cid, `anc:${immediateParent.cid}`)),
      stripDismissed: Boolean(target && isStripDismissed(cid, target.cid)),
      charterStripDismissed: isStripDismissed(cid, 'charter'),
      radarStripDismissed: isStripDismissed(cid, 'radar'),
      charterForceVisible: Boolean(statusReady && forceCharterVisibleCids.has(cid)),
      charterSummary: statusReady ? charterState?.summary || cached?.charterSummary || null : null,
      charterView: charterState?.view || null,
      charterLoading: Boolean(charterState?.loading),
      charterSaveNotice: charterState?.saveNotice || '',
      repoPitfalls: statusReady ? (Array.isArray(cached?.repoPitfalls) ? cached.repoPitfalls : Array.isArray(charterState?.view?.repoPitfalls) ? charterState.view.repoPitfalls : []) : [],
      workspaceTruth: statusReady ? cached?.workspaceTruth || charterState?.view?.workspaceTruth || null : null,
      handoffMeta: cached?.handoffSummaryMeta || null,
      docDrifts: Array.isArray(cached?.docDrifts) ? cached.docDrifts : [],
      activeParentSchedules: Array.isArray(cached?.activeParentSchedules) ? cached.activeParentSchedules : [],
      activeWorktreeRoot: cached?.activeWorktreeRoot || '',
      parentModelLabel: hCtx.activeModelLabel || '',
      options: getHandoffOptions(cid),
      repoRoot,
      projectName: hCtx.projectName || '',
      composerDraft: hCtx.composerDraft || '',
      nextStep: nextStepByCid.get(cid) || '',
      inFlight: handoffInFlight,
      feedback: handoffFeedback.cid === cid && handoffFeedback.text ? { ...handoffFeedback } : null,
      legacyAnchorsFile: cached?.legacyAnchorsFile || '',
    };
  }

  const offStudioPrefs = studioPrefs?.subscribe?.(() => {
    if (disposed) return;
    if (isEnabled()) {
      const curCid = getActiveRouteCid();
      if (curCid && !getCachedStatusData(curCid)) fetchStatus(curCid, true);
    }
    emitChange();
  });

  function read(snapshot) {
    const cid = snapshot ? snapshot.cid : getActiveRouteCid();
    const running = snapshot ? snapshot.isRunning : isComposerRunning();
    return {
      cid,
      running,
      busy: snapshot ? Boolean(snapshot.isBusy || running) : isConversationBusy(cid, { isRunning: running }),
      handoffBusy: snapshot ? Boolean(snapshot.isHandoffBusy || running) : isHandoffBusy(cid, { isRunning: running }),
    };
  }

  function write(snapshot, planArg) {
    if (disposed) return;
    const plan = planArg !== undefined ? planArg : read(snapshot);
    if (!plan) return;
    const { cid, running } = plan;
    const handoffBusy = plan.handoffBusy !== undefined ? Boolean(plan.handoffBusy || running) : isHandoffBusy(cid, { isRunning: running });
    if (cid !== prevCid) {
      prevCid = cid;
      timers.clear('settle');
      if (cid && isEnabled()) fetchStatus(cid, true);
    } else if (prevBusy === true && handoffBusy === false && cid && isEnabled()) {
      timers.schedule('settle', () => { if (isEnabled() && !isHandoffBusy(cid)) fetchStatus(cid, true); }, 450);
    }
    prevBusy = handoffBusy;
    syncSig(computeSignalSig(getSignal(cid)), Boolean(snapshot));
  }

  function sync() { if (!disposed) write(null, read(null)); }

  function dispose() {
    if (disposed) return;
    disposed = true;
    offStudioPrefs?.();
    handoffInFlight = false;
    statusGuard.clear();
    nextStepByCid.clear();
    optionsByCid.clear();
    charterViewByCid.clear();
    forceCharterVisibleCids.clear();
    pendingExpandCharterCid = '';
    handoffFeedback = { cid: '', tone: '', text: '' };
    timers.clearAll();
  }

  return {
    topics: ['composer', 'metrics', 'route', 'prefs', 'subagent'],
    read, write, sync, dispose, getSignal, fetchStatus, getNextStep, setNextStep,
    getHandoffOptions, patchHandoffOptions, executeHandoff, openHandoffTarget,
    dismissStrip, cleanupLegacyAnchors, getCharterState, fetchCharterView, updateCharter,
    escortRepoPitfalls, dismissRepoPitfall, dismissRepoPitfalls, dismissV4Item, dismissV4Items, resolveV4Item,
    dismissMilestone, setGoal, openArtifact,
    requestExpandCharter, consumeExpandCharterRequest,
  };
}
