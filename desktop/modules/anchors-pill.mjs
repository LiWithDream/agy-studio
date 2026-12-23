/* Compaction generation and one-click handoff to a new chat. */
import { copyTextToClipboard, createSignalEmitter, setBoundedMapEntry, rpcReady } from '../core/ui-helpers.mjs';
import { createGenerationRpcGuard, createTimerBag, detectComposerWorkspaceRoot } from '../core/composer-dom.mjs';
import {
  getActiveRouteCid, isComposerRunning, isHandoffBusy, isZhUi, L, asText, hasWindow, isCallable, trimText,
} from '../core/env.mjs';
import { desktopRpc } from '../../studio/shared/rpc-client.mjs';

const DISMISS_KEY = 'agy_studio_handoff_dismissed_v1';
const DISMISS_LIMIT = 64;

export function createAnchorsPillRuntime({ desktop, studioPrefs, onStateChange } = {}) {
  let disposed = false, prevCid = '', prevBusy = null, handoffInFlight = false;
  const statusGuard = createGenerationRpcGuard({ maxSize: 64 });
  const timers = createTimerBag(() => disposed);

  const dismissedHandoffByCid = new Map();
  try {
    const saved = JSON.parse(window.localStorage.getItem(DISMISS_KEY) || '{}');
    for (const [cid, gen] of Object.entries(saved).slice(-DISMISS_LIMIT)) {
      if (cid && Number.isSafeInteger(gen) && gen > 0) dismissedHandoffByCid.set(cid, gen);
    }
  } catch { /* Storage may be unavailable or malformed. */ }

  const getCachedStatusData = (cid) => statusGuard.get(cid)?.data || null;
  const getBridge = () => desktop ?? globalThis.window?.__agyStudio;
  const isEnabled = () => (studioPrefs?.get?.()?.anchorsMode || 'semi') !== 'off';
  let wasEnabled = isEnabled();

  function resolveHandoffContext(cid, { includeModel = false } = {}) {
    const b = isCallable(getBridge()?.resolveActiveConversationContext)
      ? getBridge().resolveActiveConversationContext(cid, { includeModel }) : null;
    return { cid: asText(b?.cid || cid), projectId: asText(b?.projectId), projectName: asText(b?.projectName), repoRoot: trimText(b?.repoRoot || detectComposerWorkspaceRoot(cid)), title: asText(b?.title), activeModelLabel: asText(b?.activeModelLabel), activeModelId: asText(b?.activeModelId) };
  }

  function readMetricsGenForCid(cid) {
    const m = cid && hasWindow() ? window.__ag_last_metrics : null;
    return !m || !m.cascadeId || m.cascadeId !== cid ? 0 : Math.max(0, Number(m.metrics?.compactionCount || m.stats?.compactions || 0));
  }

  function getCompactionCount(cid = getActiveRouteCid()) {
    return cid ? Math.max(0, Number(getCachedStatusData(cid)?.compactionCount || 0), readMetricsGenForCid(cid)) : 0;
  }

  const computeSignalSig = (s) => !s ? '' : `${s.enabled ? 1 : 0}|${s.statusReady ? 1 : 0}|${s.cid}|${s.compactionCount}|${s.repoRoot}|${s.projectName}|${s.inFlight ? 1 : 0}|${s.recommended ? 1 : 0}|${s.dismissedGen || 0}|${s.activeAnchors?.length || 0}`;
  const { emit: emitChange, syncSig } = createSignalEmitter({ isDisposed: () => disposed, computeSig: () => computeSignalSig(getSignal()), onStateChange });

  const toast = (msg) => { if (msg) getBridge()?.showProjectsFloatingNotice?.(msg); };

  function fetchStatus(cid, force = false) {
    if (disposed || !cid || !rpcReady()) return null;
    const myGen = statusGuard.begin(cid, { force, ttlMs: 3500 });
    if (!myGen) return null;
    return desktopRpc.anchors.status.get({ cascadeId: cid, repoRoot: detectComposerWorkspaceRoot(cid) }).then((res) => {
      if (disposed || !statusGuard.isCurrent(cid, myGen)) return null;
      statusGuard.finish(cid, myGen, { ok: Boolean(res?.ok), data: res });
      emitChange();
      return res;
    });
  }

  async function renameConversationWithRetry(targetCid, nextTitle) {
    const cleanCid = trimText(targetCid), cleanTitle = trimText(nextTitle).slice(0, 120), bridge = getBridge();
    if (disposed || !cleanCid || !cleanTitle || !isCallable(bridge?.renameConversation)) return false;
    for (const delay of [0, 800, 1700]) {
      if (delay > 0) await timers.wait(delay);
      if (disposed) return false;
      try { if (await bridge.renameConversation(cleanCid, cleanTitle)) { emitChange(true); return true; } } catch {}
    }
    return false;
  }

  async function executeHandoff({ cid: cidArg = getActiveRouteCid(), copyOnly = false, onSuccessClose = null } = {}) {
    const cid = cidArg || getActiveRouteCid();
    if (disposed || handoffInFlight || !cid || !rpcReady()) return false;
    if (!copyOnly && isHandoffBusy(cid)) { toast(L('当前对话仍在执行中，请等待完成后再继续。', 'Wait for active tasks to finish before continuing in a new chat.')); return false; }
    const cached = getCachedStatusData(cid), hCtx = resolveHandoffContext(cid, { includeModel: true }), repoRoot = hCtx.repoRoot || cached?.repoRoot || '';
    const archiveParent = !copyOnly, parentModelHint = trimText(hCtx.activeModelLabel || hCtx.activeModelId), bridge = getBridge();
    handoffInFlight = true; emitChange();

    const nonceWarning = (res) => res?.handoffNonceWriteFailed === true
      ? L('，锚点继承写入失败', ', anchor inheritance write failed') : '';
    const finishSuccess = async (newCid, daemonRes, baseZh, baseEn, openNew) => {
      const cleanNewCid = trimText(newCid);
      if (!cleanNewCid) return false;
      const nextTitle = trimText(daemonRes?.title || daemonRes?.fallbackTitle);
      if (nextTitle) void renameConversationWithRetry(cleanNewCid, nextTitle);
      if (openNew) bridge?.openConversationFromProject?.(cleanNewCid);
      let archiveNotice = '';
      if (archiveParent) {
        let archivedOk = daemonRes?.parentArchived === true;
        if (!archivedOk && isCallable(bridge?.archiveConversation)) {
          try { archivedOk = Boolean(await bridge.archiveConversation(cid, true)); } catch { archivedOk = false; }
        }
        archiveNotice = archivedOk ? L('（已归档原对话）', ' (parent archived)') : L('（原对话未归档）', ' (parent not archived)');
      }
      onSuccessClose?.();
      toast(L(baseZh, baseEn) + archiveNotice + nonceWarning(daemonRes));
      fetchStatus(cid, true);
      return true;
    };

    try {
      const daemonRes = await desktopRpc.anchors.handoff.create({
        cascadeId: cid, repoRoot, projectId: hCtx.projectId || '', fromTitle: hCtx.title || '', parentModelHint,
        lang: isZhUi() ? 'zh' : 'en', userInitiated: true, nextStep: '', archiveParent,
        promptOnly: Boolean(copyOnly), preferRendererLaunch: Boolean(!copyOnly && isCallable(bridge?.launchMilestoneHandoffChat)),
      }, { timeoutMs: 6000 });
      if (disposed) return false;
      const promptText = daemonRes?.handoffPrompt || '';
      if (!daemonRes?.ok || !promptText) { toast(L(`生成交接摘要失败：${daemonRes?.error || 'unknown'}`, `Failed to build handoff brief: ${daemonRes?.error || 'unknown'}`)); return false; }
      const createdCid = trimText(daemonRes.newConversationId);
      if (!copyOnly && createdCid) {
        await copyTextToClipboard(promptText);
        return await finishSuccess(createdCid, daemonRes, '已在新对话继续', 'Continued in new chat', true);
      }
      let fallback = '';
      if (!copyOnly && isCallable(bridge?.launchMilestoneHandoffChat)) {
        let launchRes;
        try {
          launchRes = await bridge.launchMilestoneHandoffChat({
            projectId: hCtx.projectId || '', repoRoot: repoRoot || daemonRes.repoRoot || '', prompt: promptText,
            expectedFromCid: cid, modelHint: parentModelHint || daemonRes.parentModelHint || '', matchToken: daemonRes.handoffNonce || '',
          });
        } catch (err) {
          launchRes = { error: err?.message || 'launch_failed' };
        }
        if (disposed) return false;
        const created = launchRes?.ok && launchRes?.status === 'created';
        const launchedCid = trimText(launchRes?.newConversationId);
        if (created && launchedCid) {
          return await finishSuccess(launchedCid, daemonRes, '已新建并切换到新对话', 'Switched to new chat', false);
        }
        const reason = created ? 'missing_conversation_id' : launchRes?.error || 'unknown';
        fallback = L(`自动新建未完成（${reason}），`, `Auto-launch failed (${reason}). `);
      } else if (!copyOnly) {
        fallback = L('桌面建窗不可用，', 'Desktop launcher unavailable. ');
      }
      const copied = await copyTextToClipboard(promptText);
      const copyNotice = copied === true ? L('已复制交接摘要到剪贴板 ✓', 'Copied handoff brief to clipboard ✓')
        : L('剪贴板写入失败', 'Clipboard write failed');
      toast(fallback + copyNotice + nonceWarning(daemonRes));
      return copyOnly && copied === true;
    } catch (err) {
      toast(L(`新建对话失败：${String(err?.message || err)}`, `Handoff error: ${String(err?.message || err)}`));
      return false;
    } finally { handoffInFlight = false; if (!disposed) emitChange(); }
  }

  function dismissHandoff(cidArg = getActiveRouteCid()) {
    const cid = trimText(cidArg);
    if (disposed || !cid) return false;
    const gen = Math.max(Number(getCachedStatusData(cid)?.compactionCount || 0), readMetricsGenForCid(cid));
    const dismissedGen = Math.max(gen, Number(dismissedHandoffByCid.get(cid) || 0));
    setBoundedMapEntry(dismissedHandoffByCid, cid, dismissedGen, DISMISS_LIMIT);
    try {
      window.localStorage.setItem(DISMISS_KEY, JSON.stringify(Object.fromEntries(dismissedHandoffByCid)));
    } catch { /* Keep the dismissal in memory when storage is restricted. */ }
    emitChange(true);
    return true;
  }

  function getSignal(cidArg = getActiveRouteCid()) {
    const enabled = isEnabled(), cid = cidArg || '';
    const base = {
      enabled, statusReady: false, cid, compactionCount: 0, recommended: false, dismissedGen: 0,
      repoRoot: '', projectName: '', inFlight: false, activeAnchors: [], lastReanchor: null,
    };
    if (!enabled || !cid) return base;
    const cached = getCachedStatusData(cid), hCtx = resolveHandoffContext(cid, { includeModel: false }), compactionCount = Math.max(Number(cached?.compactionCount || 0), readMetricsGenForCid(cid));
    const dismissedGen = Number(dismissedHandoffByCid.get(cid) || 0);
    const recommended = Boolean(enabled && cid && compactionCount >= 3 && !(dismissedGen > 0 && compactionCount <= dismissedGen));
    const activeAnchors = Array.isArray(cached?.activeAnchors) ? cached.activeAnchors : [];
    return {
      ...base, statusReady: Boolean(cached), compactionCount, recommended, dismissedGen,
      repoRoot: cached?.repoRoot || hCtx.repoRoot || '', projectName: hCtx.projectName || '',
      inFlight: handoffInFlight, activeAnchors, lastReanchor: cached?.lastReanchor || null,
    };
  }

  const offStudioPrefs = studioPrefs?.subscribe?.(() => {
    if (disposed) return;
    const enabled = isEnabled();
    if (!wasEnabled && enabled) fetchStatus(getActiveRouteCid(), true);
    if (!enabled) timers.clear('settle');
    wasEnabled = enabled;
    emitChange();
  });

  function read(snapshot) {
    const cid = snapshot ? snapshot.cid : getActiveRouteCid(), running = snapshot ? snapshot.isRunning : isComposerRunning();
    return { cid, running, handoffBusy: snapshot ? Boolean(snapshot.isHandoffBusy || running) : isHandoffBusy(cid, { isRunning: running }) };
  }

  function write(snapshot, planArg) {
    if (disposed) return;
    const plan = planArg !== undefined ? planArg : read(snapshot);
    if (!plan) return;
    const { cid, running } = plan;
    const handoffBusy = plan.handoffBusy !== undefined
      ? Boolean(plan.handoffBusy || running)
      : isHandoffBusy(cid, { isRunning: running });
    if (cid !== prevCid) {
      prevCid = cid;
      timers.clear('settle');
      if (cid && isEnabled()) fetchStatus(cid, true);
    } else if (prevBusy && !handoffBusy && cid && isEnabled()) {
      timers.schedule('settle', () => {
        if (isEnabled() && !isHandoffBusy(cid)) fetchStatus(cid, true);
      }, 450);
    }
    prevBusy = handoffBusy;
    syncSig(computeSignalSig(getSignal(cid)), Boolean(snapshot));
  }

  const sync = () => { if (!disposed) write(null, read(null)); };
  function dispose() {
    if (disposed) return;
    disposed = true;
    offStudioPrefs?.();
    handoffInFlight = false;
    statusGuard.clear();
    dismissedHandoffByCid.clear();
    timers.clearAll();
  }

  return { topics: ['composer', 'metrics', 'route', 'prefs', 'subagent'], read, write, sync, dispose, getSignal, getCompactionCount, fetchStatus, dismissHandoff, executeHandoff };
}
