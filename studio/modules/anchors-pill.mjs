/**
 * Headless Compaction Generation (`G`), One-Click Milestone Handoff, Async Auto-Title
 * & Lineage Controller (`studio/modules/anchors-pill.mjs`):
 * - Single-observer MagaKernel citizen (zero standalone Row-1 pill, zero Pillar 2 proposal cards).
 * - Tracks per-conversation compaction generation `G`, lossless context summary meta, and
 *   durable handoff lineage (`fromCid -> toCid` chain resolution with deleted/archived pruning).
 * - Launches deterministic lossless Milestone Handoffs without blocking on AI, then persists
 *   lineage, sets an immediate fallback title, and refines the title asynchronously.
 * - Intentionally retained under this filename/kernel ID as a headless state controller;
 *   legacy Row-1 pill DOM cleanup is owned centrally by `cleanupLegacyRow1Pills` in `autonomy-pill.mjs`.
 */
import { getActiveRouteCid, isComposerRunning, isConversationBusy, isHandoffBusy, isZhUi, L } from '../core/env.mjs';
import { desktopRpc } from '../shared/rpc-client.mjs';

export function createAnchorsPillRuntime({ studioPrefs, onStateChange } = {}) {
  const STRIP_DISMISS_STORAGE_KEY = 'agy_studio_handoff_strip_dismissed_v1';
  const MAX_DISMISSED_STRIPS = 120;
  const MAX_STATUS_CACHE = 64;

  let disposed = false;
  let prevCid = '';
  let prevBusy = null;
  let settleTimer = 0;
  const statusByCid = new Map();
  let reqSeq = 0;
  let handoffInFlight = false;
  const nextStepByCid = new Map();
  const optionsByCid = new Map();
  const charterViewByCid = new Map();
  const forceCharterVisibleCids = new Set();
  let pendingExpandCharterCid = '';
  const activeTimers = new Set();
  let handoffFeedback = { cid: '', tone: '', text: '' };
  let handoffFeedbackTimer = 0;
  let lastEmittedSignalSig = '';

  function setBounded(map, key, val, max = MAX_STATUS_CACHE) {
    if (!key) return;
    if (map.has(key)) map.delete(key);
    map.set(key, val);
    if (map.size > max) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
  }

  function getCachedStatusData(cid) {
    return cid ? statusByCid.get(cid)?.data || null : null;
  }

  function patchCachedStatusData(cid, updater) {
    if (!cid) return;
    const prev = statusByCid.get(cid);
    if (!prev?.data) return;
    const nextData = updater(prev.data);
    if (!nextData) return;
    setBounded(statusByCid, cid, { ...prev, data: nextData });
  }

  const dismissedStripKeys = new Set();
  try {
    const raw =
      typeof localStorage === 'object' && localStorage ? localStorage.getItem(STRIP_DISMISS_STORAGE_KEY) : null;
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const k of parsed) {
          if (typeof k === 'string' && k) dismissedStripKeys.add(k);
        }
      }
    }
  } catch {}

  function persistDismissedStrips() {
    try {
      if (typeof localStorage !== 'object' || !localStorage) return;
      const arr = Array.from(dismissedStripKeys);
      const trimmed = arr.length > MAX_DISMISSED_STRIPS ? arr.slice(-MAX_DISMISSED_STRIPS) : arr;
      localStorage.setItem(STRIP_DISMISS_STORAGE_KEY, JSON.stringify(trimmed));
    } catch {}
  }

  function stripKey(cid, targetCid) {
    return `${cid}:${targetCid}`;
  }

  function isStripDismissed(cid, targetCid) {
    if (!cid || !targetCid) return false;
    return dismissedStripKeys.has(stripKey(cid, targetCid));
  }

  function dismissStrip(cid = getActiveRouteCid(), targetCid = '') {
    const cleanCid = String(cid || '').trim();
    const cleanTarget = String(targetCid || resolveLiveHandoffTarget(cleanCid).target?.cid || '').trim();
    if (!cleanCid || !cleanTarget) return false;
    dismissedStripKeys.add(stripKey(cleanCid, cleanTarget));
    if (cleanTarget === 'charter' || cleanTarget.startsWith('anc:')) {
      forceCharterVisibleCids.delete(cleanCid);
      if (pendingExpandCharterCid === cleanCid) pendingExpandCharterCid = '';
      dismissedStripKeys.add(stripKey(cleanCid, 'charter'));
    }
    persistDismissedStrips();
    emitChange(true);
    return true;
  }

  const isEnabled = () => (studioPrefs?.get?.()?.anchorsMode || 'semi') !== 'off';

  function trackWait(ms) {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      if (disposed) {
        resolve();
        return;
      }
      const id = setTimeout(() => {
        activeTimers.delete(id);
        resolve();
      }, ms);
      activeTimers.add(id);
    });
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
    const meta = sig.handoffMeta
      ? `${sig.handoffMeta.approxKb || 0}:${sig.handoffMeta.hasCheckpoint ? 1 : 0}:${sig.handoffMeta.postTurnCount || 0}`
      : '';
    const cs = sig.charterSummary
      ? (() => {
          const s = sig.charterSummary;
          const lr = s.latestReceipt;
          const lrSig = lr
            ? `${lr.id || ''}:${lr.kind || lr.type || ''}:${lr.compactionNumber ?? lr.compactionNum ?? lr.cpNum ?? 0}:${lr.escortRevision || 0}:${Array.isArray(lr.items) ? lr.items.length : lr.count ?? lr.injectedCount ?? lr.itemCount ?? 0}`
            : '';
          return `${s.revision || 0}:${s.hasSignal ? 1 : 0}:${s.vetoCount ?? s.userVetoCount ?? s.guardrailCount ?? 0}:${s.deadEndCount ?? s.verifiedDeadEndCount ?? s.tombstoneCount ?? 0}:${s.quantAnchorCount ?? s.anchorCount ?? s.pinnedTargetCount ?? 0}:${lrSig}:${s.rootGoal || ''}`;
        })()
      : '';
    const pitSig = Array.isArray(sig.repoPitfalls)
      ? sig.repoPitfalls.map((p) => `${p?.id || ''}:${p?.escorted ? 1 : 0}:${p?.status || ''}`).join(',')
      : '';
    const wt = sig.workspaceTruth;
    const wtSig = wt
      ? `${wt.branch || ''}:${wt.branchStatus || ''}:${wt.headSha || ''}:${wt.dirtyStatus || ''}:${wt.dirtyCount ?? 'null'}:${wt.topLevel || ''}`
      : '';
    return `${sig.enabled ? 1 : 0}|${sig.statusReady ? 1 : 0}|${sig.cid}|${sig.compactionCount}|${sig.recommended ? 1 : 0}|${sig.handedOff ? 1 : 0}|${sig.phase || ''}|${tgt}|${anc}|${drifts}|${schedCnt}|${optSig}|${sig.parentModelLabel || ''}|${sig.activeWorktreeRoot || ''}|${sig.stripDismissed ? 1 : 0}|${meta}|${sig.repoRoot}|${sig.projectName}|${sig.composerDraft}|${sig.inFlight ? 1 : 0}|${fb}|${sig.legacyAnchorsFile || ''}|${cs}|${pitSig}|${wtSig}|${sig.charterLoading ? 1 : 0}|${sig.charterForceVisible ? 1 : 0}|${sig.charterStripDismissed ? 1 : 0}|${sig.radarStripDismissed ? 1 : 0}|${sig.charterSaveNotice || ''}|${pendingExpandCharterCid === sig.cid ? 1 : 0}`;
  }

  function emitChange(force = false, precomputedSig = null) {
    if (disposed) return;
    const sig = precomputedSig !== null ? precomputedSig : computeSignalSig(getSignal());
    if (!force && sig === lastEmittedSignalSig) return;
    lastEmittedSignalSig = sig;
    try {
      onStateChange?.();
    } catch {}
  }

  function readMetricsGenForCid(cid) {
    if (!cid || typeof window === 'undefined') return 0;
    const m = window.__ag_last_metrics;
    if (!m || (m.cascadeId && m.cascadeId !== cid)) return 0;
    return Math.max(0, Number(m.metrics?.compactionCount || m.stats?.compactions || 0));
  }

  function getMainBox() {
    return (
      document.getElementById('antigravity.agentSidePanelInputBox') ||
      document.querySelector('[data-testid="conversation-view"] [data-testid="agent-input-box"]')
    );
  }

  function decodeFileUri(uri) {
    const s = String(uri || '').trim();
    if (!s) return '';
    if (!/^file:\/\//i.test(s)) return s;
    try {
      let p = decodeURIComponent(new URL(s).pathname);
      if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
      return p;
    } catch {
      return '';
    }
  }

  function detectActiveWorkspaceRoot(cid) {
    const box = getMainBox();
    if (!box) return '';
    const fk = Object.keys(box).find((k) => k.startsWith('__reactFiber$'));
    let cur = fk ? box[fk] : null;
    for (let d = 0; d < 32 && cur; d += 1, cur = cur.return) {
      for (let dep = cur.dependencies?.firstContext; dep; dep = dep.next) {
        const st = dep.memoizedValue?.store?.getState?.();
        const sum = st?.trajectorySummaries?.summaries?.[cid];
        const wsList = (sum?.workspaces || []).concat(sum?.trajectoryMetadata?.workspaces || []);
        for (const ws of wsList) {
          const rawUri = ws?.workspaceFolderAbsoluteUri || ws?.uri || ws;
          if (typeof rawUri === 'string' && rawUri.trim()) {
            const decoded = decodeFileUri(rawUri);
            if (decoded) return decoded;
          }
        }
      }
    }
    return '';
  }

  function setHandoffFeedback(cid, tone, text, ttlMs = 5000) {
    if (handoffFeedbackTimer) {
      clearTimeout(handoffFeedbackTimer);
      handoffFeedbackTimer = 0;
    }
    handoffFeedback = { cid: cid || '', tone: tone || 'ok', text: text || '' };
    if (text && ttlMs > 0) {
      handoffFeedbackTimer = setTimeout(() => {
        handoffFeedbackTimer = 0;
        handoffFeedback = { cid: '', tone: '', text: '' };
        emitChange();
      }, ttlMs);
    }
    emitChange();
  }

  function resolveHandoffContext(cid) {
    const base =
      typeof window !== 'undefined' && typeof window.__agClaudeUxBridge?.resolveActiveConversationContext === 'function'
        ? window.__agClaudeUxBridge.resolveActiveConversationContext(cid)
        : null;
    const repoRoot = String(base?.repoRoot || detectActiveWorkspaceRoot(cid) || '').trim();
    return {
      cid: String(base?.cid || cid || ''),
      projectId: String(base?.projectId || ''),
      projectName: String(base?.projectName || ''),
      repoRoot,
      composerDraft: String(base?.composerDraft || ''),
      title: String(base?.title || ''),
      activeModelLabel: String(base?.activeModelLabel || ''),
      activeModelId: String(base?.activeModelId || ''),
    };
  }

  function getHandoffOptions(cid = getActiveRouteCid()) {
    const base = { archiveParent: true, retireSchedules: true, syncDocDrift: true };
    if (!cid) return base;
    const cur = optionsByCid.get(cid);
    return cur ? { ...base, ...cur } : base;
  }

  function patchHandoffOptions(cid = getActiveRouteCid(), patch = {}) {
    if (!cid || !patch || typeof patch !== 'object') return getHandoffOptions(cid);
    const next = { ...getHandoffOptions(cid) };
    if (patch.archiveParent !== undefined) next.archiveParent = Boolean(patch.archiveParent);
    if (patch.retireSchedules !== undefined) next.retireSchedules = Boolean(patch.retireSchedules);
    if (patch.syncDocDrift !== undefined) next.syncDocDrift = Boolean(patch.syncDocDrift);
    optionsByCid.set(cid, next);
    emitChange(true);
    return next;
  }

  function fetchStatus(cid, force = false) {
    if (disposed || !cid || !desktopRpc.isAvailable()) return;
    const now = Date.now();
    const prev = statusByCid.get(cid) || null;
    if (!force && prev && (prev.inFlight || now - prev.ts < 3500)) return;
    const myGen = ++reqSeq;
    setBounded(statusByCid, cid, {
      ts: prev?.ts || 0,
      inFlight: true,
      reqGen: myGen,
      data: prev?.data || null,
    });
    const repoRoot = detectActiveWorkspaceRoot(cid);
    desktopRpc.anchors.status
      .get({ cascadeId: cid, repoRoot })
      .then((res) => {
        const cur = statusByCid.get(cid);
        if (disposed || !cur || cur.reqGen !== myGen) return;
        const nextData = res?.ok ? res : cur.data || null;
        setBounded(statusByCid, cid, {
          ts: res?.ok ? Date.now() : cur.ts,
          inFlight: false,
          reqGen: myGen,
          data: nextData,
        });
        emitChange();
      });
  }

  function getNextStep(cid = getActiveRouteCid()) {
    return cid ? nextStepByCid.get(cid) || '' : '';
  }

  function setNextStep(cid = getActiveRouteCid(), text = '') {
    if (!cid) return;
    nextStepByCid.set(cid, String(text ?? '').slice(0, 2000));
  }

  function openHandoffTarget(targetCid) {
    const clean = String(targetCid || '').trim();
    if (!clean) return false;
    window.__agClaudeUxBridge?.openConversationFromProject?.(clean);
    return true;
  }

  async function renameConversationWithRetry(targetCid, nextTitle, { expectedPreviousTitle = '' } = {}) {
    const cleanCid = String(targetCid || '').trim();
    const cleanTitle = String(nextTitle || '').trim().slice(0, 120);
    if (disposed || !cleanCid || !cleanTitle) return false;
    const bridge = typeof window !== 'undefined' ? window.__agClaudeUxBridge : null;
    if (typeof bridge?.renameConversation !== 'function') return false;

    const retryDelays = [0, 800, 2500];
    let prevWait = 0;
    for (const totalDelay of retryDelays) {
      const delta = totalDelay - prevWait;
      prevWait = totalDelay;
      if (delta > 0) await trackWait(delta);
      if (disposed) return false;

      const info = typeof bridge.getConversationInfo === 'function' ? bridge.getConversationInfo(cleanCid) : null;
      if (info?.storeReady) {
        if (!info.exists) continue;
        if (info.customTitle === cleanTitle) return true;
        if (info.customTitle && info.customTitle !== expectedPreviousTitle) {
          // User already gave this conversation a custom title; never overwrite it.
          return false;
        }
      }

      let ok = false;
      try {
        ok = Boolean(await bridge.renameConversation(cleanCid, cleanTitle));
      } catch {
        ok = false;
      }
      if (disposed) return false;
      if (ok) {
        const after = typeof bridge.getConversationInfo === 'function' ? bridge.getConversationInfo(cleanCid) : null;
        if (!after || after.customTitle === cleanTitle || !after.storeReady) {
          emitChange(true);
          return true;
        }
      }
    }
    return false;
  }

  function finalizeCreatedHandoff({
    fromCid,
    newCid,
    daemonRes,
    currentGen,
    fromTitle,
    nextStep,
    lang,
    options = {},
  }) {
    if (disposed || !fromCid || !newCid || !desktopRpc.isAvailable()) return;
    const fallbackTitle = String(daemonRes?.fallbackTitle || '').trim();
    const shouldArchiveParent = options.archiveParent !== false;
    const shouldRetireSchedules = options.retireSchedules !== false;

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
            retireParentSchedules: shouldRetireSchedules,
            archiveParent: shouldArchiveParent,
            activeWorktreeRoot: daemonRes.activeWorktreeRoot || '',
            mainRepoRoot: daemonRes.repoRoot || '',
          },
          { timeoutMs: 4000 }
        )
        .then((res) => {
          if (disposed || !res?.ok || !res.lineage) return;
          patchCachedStatusData(fromCid, (d) => ({
            ...d,
            handoffLineage: res.lineage,
            handoffReArmed: false,
            handoffRecommended: false,
          }));
          emitChange(true);
        });
    }

    if (fallbackTitle) {
      void renameConversationWithRetry(newCid, fallbackTitle, { expectedPreviousTitle: '' });
    }

    desktopRpc.anchors.handoffTitle
      .generate(
        {
          fromCid,
          toCid: newCid,
          oldTitle: fromTitle,
          nextStep,
          lang,
        },
        { timeoutMs: 6500 }
      )
      .then((res) => {
        if (disposed || !res?.ok || res.source !== 'ai' || !res.title) return;
        const cachedFrom = getCachedStatusData(fromCid);
        if (cachedFrom?.handoffLineage) {
          const lin = cachedFrom.handoffLineage;
          const patchList = (arr) =>
            Array.isArray(arr)
              ? arr.map((item) => (item && (item.toCid === newCid || item.cid === newCid) ? { ...item, title: res.title } : item))
              : arr;
          patchCachedStatusData(fromCid, (d) => ({
            ...d,
            handoffLineage: {
              ...lin,
              directChildren: patchList(lin.directChildren),
              chain: patchList(lin.chain),
              chainTip:
                lin.chainTip && lin.chainTip.cid === newCid ? { ...lin.chainTip, title: res.title } : lin.chainTip,
            },
          }));
          emitChange(true);
        }
        if (res.title !== fallbackTitle) {
          void renameConversationWithRetry(newCid, res.title, { expectedPreviousTitle: fallbackTitle });
        }
      })
      .catch(() => {});
  }

  async function executeHandoff({ cid: cidArg = getActiveRouteCid(), copyOnly = false, onSuccessClose = null } = {}) {
    const cid = cidArg || getActiveRouteCid();
    if (disposed || handoffInFlight || !cid || !desktopRpc.isAvailable()) return false;
    const runningNow = !copyOnly && isComposerRunning();
    if (runningNow) {
      setHandoffFeedback(
        cid,
        'warn',
        L('当前对话仍在生成中，请等待完成后再换窗。', 'Wait for the active reply to finish before handing off.')
      );
      return false;
    }

    const hCtx = resolveHandoffContext(cid);
    const cached = getCachedStatusData(cid);
    const repoRoot = cached?.repoRoot || hCtx.repoRoot || '';
    const currentGen = Math.max(Number(cached?.compactionCount || 0), readMetricsGenForCid(cid));
    const lang = isZhUi() ? 'zh' : 'en';

    handoffInFlight = true;
    emitChange();

    const nextStep = String(nextStepByCid.get(cid) || '').trim();
    const handoffOpts = getHandoffOptions(cid);
    const parentModelHint = String(hCtx.activeModelLabel || hCtx.activeModelId || '').trim();
    const copyToClipboard = async (text) => {
      if (!text || !navigator?.clipboard?.writeText) return false;
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        return false;
      }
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
          preferRendererLaunch: Boolean(
            !copyOnly && typeof window.__agClaudeUxBridge?.launchMilestoneHandoffChat === 'function'
          ),
        },
        { timeoutMs: 6000 }
      );
      if (disposed) return false;
      if (!daemonRes?.ok || !daemonRes.handoffPrompt) {
        setHandoffFeedback(
          cid,
          'error',
          L(
            `生成交接单失败：${daemonRes?.error || 'unknown'}`,
            `Failed to build handoff: ${daemonRes?.error || 'unknown'}`
          )
        );
        return false;
      }

      if (copyOnly) {
        const copied = await copyToClipboard(daemonRes.handoffPrompt);
        setHandoffFeedback(
          cid,
          copied ? 'ok' : 'warn',
          copied
            ? L('已复制交接单到剪贴板 ✓', 'Copied handoff brief to clipboard ✓')
            : L('交接单已生成，但剪贴板写入受限。', 'Handoff built, but clipboard write failed.')
        );
        return copied;
      }

      if (daemonRes.mode === 'created' && daemonRes.newConversationId) {
        nextStepByCid.delete(cid);
        await copyToClipboard(daemonRes.handoffPrompt);
        finalizeCreatedHandoff({
          fromCid: cid,
          newCid: daemonRes.newConversationId,
          daemonRes,
          currentGen,
          fromTitle: hCtx.title || '',
          nextStep,
          lang,
          options: handoffOpts,
        });
        window.__agClaudeUxBridge?.openConversationFromProject?.(daemonRes.newConversationId);
        if (handoffOpts.archiveParent !== false) {
          void window.__agClaudeUxBridge?.archiveConversation?.(cid, true);
        }
        window.__agClaudeUxBridge?.showProjectsFloatingNotice?.(
          L('已完成谱系换窗交接 ✓', 'Lineage handoff chat started ✓')
        );
        onSuccessClose?.();
        return true;
      }

      const launcher = window.__agClaudeUxBridge?.launchMilestoneHandoffChat;
      if (typeof launcher !== 'function') {
        await copyToClipboard(daemonRes.handoffPrompt);
        setHandoffFeedback(
          cid,
          'warn',
          L(
            '桌面建窗桥接不可用，已复制无损交接单到剪贴板 ✓',
            'Desktop launcher unavailable; copied handoff prompt ✓'
          )
        );
        return false;
      }

      const launchRes = await launcher({
        projectId: hCtx.projectId || '',
        repoRoot: repoRoot || daemonRes.repoRoot || '',
        prompt: daemonRes.handoffPrompt,
        expectedFromCid: cid,
        modelHint: parentModelHint || daemonRes.parentModelHint || '',
      });
      if (disposed) return false;

      if (launchRes?.ok && launchRes?.status === 'created') {
        nextStepByCid.delete(cid);
        if (launchRes.newConversationId) {
          finalizeCreatedHandoff({
            fromCid: cid,
            newCid: launchRes.newConversationId,
            daemonRes,
            currentGen,
            fromTitle: hCtx.title || '',
            nextStep,
            lang,
            options: handoffOpts,
          });
        }
        if (handoffOpts.archiveParent !== false) {
          void window.__agClaudeUxBridge?.archiveConversation?.(cid, true);
        }
        onSuccessClose?.();
        window.__agClaudeUxBridge?.showProjectsFloatingNotice?.(
          L('已新建并切换到交接窗口 ✓', 'Switched to new handoff chat ✓')
        );
        return true;
      }

      await copyToClipboard(daemonRes.handoffPrompt);
      if (launchRes?.status === 'uncertain') {
        setHandoffFeedback(
          cid,
          'warn',
          L(
            '交接已提交但新会话尚未确认出现，请先查看侧边栏避免重复创建；交接单已备份到剪贴板。',
            'Handoff submitted; check the sidebar before pasting to avoid duplicate chats (prompt copied).'
          ),
          8000
        );
      } else if (launchRes?.phase === 'scope_mismatch') {
        setHandoffFeedback(
          cid,
          'warn',
          L(
            '当前会话未绑定项目（或选择器仍指向其他项目/目录），已安全中止并复制交接单到剪贴板 ✓',
            'Aborted due to workspace/project scope mismatch; handoff prompt copied ✓'
          ),
          8000
        );
      } else {
        setHandoffFeedback(
          cid,
          'warn',
          L(
            `自动新建未完成（${launchRes?.error || 'unknown'}），已复制交接单到剪贴板 ✓`,
            `Auto-launch fell back (${launchRes?.error || 'unknown'}); handoff prompt copied ✓`
          ),
          6000
        );
      }
      return false;
    } catch (err) {
      setHandoffFeedback(
        cid,
        'error',
        L(`换窗请求失败：${String(err?.message || err)}`, `Handoff error: ${String(err?.message || err)}`)
      );
      return false;
    } finally {
      handoffInFlight = false;
      if (!disposed) emitChange();
    }
  }

  async function cleanupLegacyAnchors(cidArg = getActiveRouteCid()) {
    if (disposed || !desktopRpc.isAvailable()) return false;
    const cid = cidArg || getActiveRouteCid();
    const cached = getCachedStatusData(cid);
    const hCtx = cid ? resolveHandoffContext(cid) : {};
    const repoRoot = cached?.repoRoot || hCtx.repoRoot || '';
    if (!cid && !repoRoot) return false;
    const res = await desktopRpc.anchors.retiredFiles.cleanup({ cascadeId: cid || '', repoRoot }, { timeoutMs: 4000 });
    if (disposed) return false;
    if (res?.ok) {
      patchCachedStatusData(cid, (d) => ({ ...d, legacyAnchorsFile: '' }));
      emitChange();
      return true;
    }
    return false;
  }

  function getCharterState(cid = getActiveRouteCid()) {
    return charterViewByCid.get(cid) || { view: null, summary: null, loading: false, ts: 0, saveNotice: '', saveTimer: 0 };
  }

  async function fetchCharterView(cidArg = getActiveRouteCid(), force = false) {
    const cid = String(cidArg || '').trim();
    if (disposed || !cid || !desktopRpc.isAvailable()) return null;
    const prev = getCharterState(cid);
    const now = Date.now();
    if (!force && (prev.loading || (prev.view && now - prev.ts < 2500))) {
      return prev.view ? { ok: true, view: prev.view, summary: prev.summary } : null;
    }
    const nextState = { ...prev, loading: true };
    charterViewByCid.set(cid, nextState);
    if (!prev.view) emitChange(true);

    const hCtx = resolveHandoffContext(cid);
    const cached = getCachedStatusData(cid);
    const repoRoot = cached?.repoRoot || hCtx.repoRoot || '';
    const res = await desktopRpc.anchors.charter.get(
      { cascadeId: cid, repoRoot, currentTitle: hCtx.title || '' },
      { timeoutMs: 4000 }
    );
    if (disposed) return null;
    const cur = getCharterState(cid);
    if (res?.ok && res.view) {
      charterViewByCid.set(cid, {
        ...cur,
        view: res.view,
        summary: res.summary || cur.summary,
        loading: false,
        ts: Date.now(),
      });
      if (res.summary || Array.isArray(res.repoPitfalls) || Array.isArray(res.view.repoPitfalls) || res.view.workspaceTruth) {
        patchCachedStatusData(cid, (d) => ({
          ...d,
          ...(res.summary ? { charterSummary: res.summary } : {}),
          ...(Array.isArray(res.repoPitfalls)
            ? { repoPitfalls: res.repoPitfalls }
            : Array.isArray(res.view.repoPitfalls)
              ? { repoPitfalls: res.view.repoPitfalls }
              : {}),
          ...(res.view.workspaceTruth ? { workspaceTruth: res.view.workspaceTruth } : {}),
        }));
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
    const hCtx = resolveHandoffContext(cid);
    const cached = getCachedStatusData(cid);
    const repoRoot = cached?.repoRoot || hCtx.repoRoot || '';
    const op = String(patch?.op || '').trim();
    const isRedistill = op === 'redistill';
    const isEscortPitfalls = op === 'escort_repo_pitfalls';
    const isDismissPitfall = op === 'dismiss_repo_pitfall';
    const isV4Op = isEscortPitfalls || isDismissPitfall || op === 'dismiss_v4_item' || op === 'resolve_v4_item';
    const timeoutMs = isRedistill ? 8000 : 5000;
    try {
      const res = await desktopRpc.anchors.charter.update(
        { cascadeId: cid, repoRoot, currentTitle: hCtx.title || '', ...patch },
        { timeoutMs }
      );
      if (disposed) return false;
      if (res?.ok) {
        const cur = getCharterState(cid);
        if (cur.saveTimer) {
          clearTimeout(cur.saveTimer);
          activeTimers.delete(cur.saveTimer);
        }

        let notice = '';
        if (isRedistill) {
          notice = L('已刷新本地谱系状态', 'Local lineage state refreshed');
        } else if (isEscortPitfalls) {
          const prevPitfalls = Array.isArray(cached?.repoPitfalls) ? cached.repoPitfalls : [];
          const prevUnescorted = prevPitfalls.filter((p) => p && !p.escorted && p.status !== 'dismissed' && p.status !== 'escorted').length;
          const rawCount = Number(
            res.escortedCount ??
              res.count ??
              (Array.isArray(res.escortedIds) ? res.escortedIds.length : 0) ??
              (Array.isArray(patch.ids) ? patch.ids.length : 0)
          );
          const count = rawCount > 0 ? rawCount : prevUnescorted > 0 ? prevUnescorted : 1;
          notice = L(
            `已挂载 ${count} 条同仓实测死路，下轮生效 ✓`,
            `Escorted ${count} repo dead-end${count > 1 ? 's' : ''}, active next turn ✓`
          );
          window.__agClaudeUxBridge?.showProjectsFloatingNotice?.(notice);
        } else if (isDismissPitfall) {
          notice = L('已忽略该条同仓死路', 'Dismissed repo pitfall');
        } else if (op === 'dismiss_v4_item') {
          notice = L('已划掉该条硬事实 · 下轮不再注入', 'Dismissed hard fact · excluded next turn');
        } else if (op === 'resolve_v4_item') {
          notice = L('已标记解决 · 下轮不再注入', 'Marked resolved · excluded next turn');
        } else {
          notice = L(
            `已保存 · rev ${res.revision || 1} · 下轮同步模型`,
            `Saved · rev ${res.revision || 1} · Synced next turn`
          );
        }

        const timerId = setTimeout(() => {
          activeTimers.delete(timerId);
          const latest = charterViewByCid.get(cid);
          if (!disposed && latest && latest.saveTimer === timerId) {
            charterViewByCid.set(cid, { ...latest, saveNotice: '', saveTimer: 0 });
            emitChange(true);
          }
        }, 4000);
        activeTimers.add(timerId);

        const nextView = res.view || cur.view || null;
        const nextSummary = res.summary || cur.summary || null;
        charterViewByCid.set(cid, {
          view: nextView,
          summary: nextSummary,
          loading: false,
          ts: Date.now(),
          saveNotice: notice,
          saveTimer: timerId,
        });

        patchCachedStatusData(cid, (d) => {
          const next = { ...d };
          if (res.summary) next.charterSummary = res.summary;
          if (Array.isArray(res.repoPitfalls)) {
            next.repoPitfalls = res.repoPitfalls;
          } else if (Array.isArray(res.view?.repoPitfalls)) {
            next.repoPitfalls = res.view.repoPitfalls;
          } else if (isDismissPitfall && patch.id && Array.isArray(d.repoPitfalls)) {
            next.repoPitfalls = d.repoPitfalls.filter((p) => p && p.id !== patch.id);
          } else if (isEscortPitfalls && Array.isArray(d.repoPitfalls)) {
            const targetIds = Array.isArray(patch.ids) && patch.ids.length > 0 ? new Set(patch.ids) : null;
            next.repoPitfalls = d.repoPitfalls.map((p) =>
              p && (!targetIds || targetIds.has(p.id)) ? { ...p, escorted: true } : p
            );
          }
          if (res.view?.workspaceTruth) next.workspaceTruth = res.view.workspaceTruth;
          return next;
        });

        emitChange(true);
        if (isV4Op) {
          fetchStatus(cid, true);
          if (!res.view && cur.view) {
            void fetchCharterView(cid, true);
          }
        }
        return true;
      }
    } catch {}
    return false;
  }

  function escortRepoPitfalls(cidArg = getActiveRouteCid(), ids = null) {
    const patch =
      Array.isArray(ids) && ids.length > 0
        ? { op: 'escort_repo_pitfalls', ids, id: ids[0] }
        : typeof ids === 'string' && ids.trim()
          ? { op: 'escort_repo_pitfalls', ids: [ids.trim()], id: ids.trim() }
          : { op: 'escort_repo_pitfalls' };
    return updateCharter(cidArg, patch);
  }

  function dismissRepoPitfall(cidArg = getActiveRouteCid(), id = '') {
    const cleanId = String(id || '').trim();
    if (!cleanId) return Promise.resolve(false);
    return updateCharter(cidArg, { op: 'dismiss_repo_pitfall', id: cleanId });
  }

  function dismissV4Item(cidArg = getActiveRouteCid(), id = '') {
    const cleanId = String(id || '').trim();
    if (!cleanId) return Promise.resolve(false);
    return updateCharter(cidArg, { op: 'dismiss_v4_item', id: cleanId });
  }

  function resolveV4Item(cidArg = getActiveRouteCid(), id = '') {
    const cleanId = String(id || '').trim();
    if (!cleanId) return Promise.resolve(false);
    return updateCharter(cidArg, { op: 'resolve_v4_item', id: cleanId });
  }

  function requestExpandCharter(cidArg = getActiveRouteCid()) {
    const cid = String(cidArg || '').trim();
    if (disposed || !cid) return false;
    forceCharterVisibleCids.add(cid);
    dismissedStripKeys.delete(stripKey(cid, 'charter'));
    const cached = getCachedStatusData(cid);
    const rawAncestors = Array.isArray(cached?.handoffLineage?.ancestors) ? cached.handoffLineage.ancestors : [];
    const parent = rawAncestors.length > 0 ? rawAncestors[rawAncestors.length - 1] : null;
    if (parent?.cid) dismissedStripKeys.delete(stripKey(cid, `anc:${parent.cid}`));
    persistDismissedStrips();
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

    const getConvInfo =
      typeof window !== 'undefined' && typeof window.__agClaudeUxBridge?.getConversationInfo === 'function'
        ? window.__agClaudeUxBridge.getConversationInfo
        : null;

    let liveNode = null;
    let liveTitle = '';
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const node = chain[i];
      if (!node?.cid) continue;
      if (getConvInfo) {
        const info = getConvInfo(node.cid);
        if (info?.storeReady && (!info.exists || info.archived)) {
          continue;
        }
        liveTitle = String(info?.title || node.title || '').trim();
      } else {
        liveTitle = String(node.title || '').trim();
      }
      liveNode = node;
      break;
    }

    if (!liveNode) return { target: null, reArmed: false };

    const compactionCount = Math.max(Number(cached?.compactionCount || 0), readMetricsGenForCid(cid));
    const atHandoff = Number(lineage?.latestCompactionCountAtHandoff || 0);
    const reArmed = Boolean(cached?.handoffReArmed) || compactionCount > atHandoff;
    return {
      target: {
        cid: liveNode.cid,
        title: liveTitle || liveNode.cid.slice(0, 8),
        ts: Number(liveNode.ts || 0),
        hops: Number(liveNode.hops || 1),
      },
      reArmed,
    };
  }

  function getSignal(cidArg = getActiveRouteCid()) {
    const enabled = isEnabled();
    const cid = cidArg || '';
    if (!enabled || !cid) {
      return {
        enabled,
        statusReady: false,
        cid,
        compactionCount: 0,
        recommended: false,
        handedOff: false,
        handoffTarget: null,
        stripDismissed: false,
        charterStripDismissed: false,
        radarStripDismissed: false,
        handoffMeta: null,
        repoRoot: '',
        projectName: '',
        composerDraft: '',
        nextStep: '',
        inFlight: false,
        feedback: null,
        repoPitfalls: [],
        workspaceTruth: null,
      };
    }
    const cached = getCachedStatusData(cid);
    const statusReady = Boolean(cached);
    const metricsGen = readMetricsGenForCid(cid);
    const compactionCount = Math.max(Number(cached?.compactionCount || 0), metricsGen);
    const hCtx = resolveHandoffContext(cid);
    const repoRoot = cached?.repoRoot || hCtx.repoRoot || '';
    const { target, reArmed } = resolveLiveHandoffTarget(cid);
    const handedOff = Boolean(target && !reArmed);
    const rawAncestors = Array.isArray(cached?.handoffLineage?.ancestors) ? cached.handoffLineage.ancestors : [];
    const getConvInfo =
      typeof window !== 'undefined' && typeof window.__agClaudeUxBridge?.getConversationInfo === 'function'
        ? window.__agClaudeUxBridge.getConversationInfo
        : null;
    const ancestors = rawAncestors.map((anc) => {
      const liveInfo = getConvInfo ? getConvInfo(anc.cid) : null;
      return {
        ...anc,
        title: String(liveInfo?.title || anc.title || anc.cid.slice(0, 8)).trim(),
      };
    });
    const immediateParent = ancestors.length > 0 ? ancestors[ancestors.length - 1] : null;
    const charterState = charterViewByCid.get(cid) || null;
    const charterSummary = statusReady ? charterState?.summary || cached?.charterSummary || null : null;
    const charterForceVisible = Boolean(statusReady && forceCharterVisibleCids.has(cid));
    const repoPitfalls = statusReady
      ? Array.isArray(cached?.repoPitfalls)
        ? cached.repoPitfalls
        : Array.isArray(charterState?.view?.repoPitfalls)
          ? charterState.view.repoPitfalls
          : []
      : [];
    const workspaceTruth = statusReady ? cached?.workspaceTruth || charterState?.view?.workspaceTruth || null : null;
    return {
      enabled,
      statusReady,
      cid,
      compactionCount,
      recommended: compactionCount >= 2 && (!target || reArmed),
      handedOff,
      phase: cached?.handoffPhase || 'EXECUTING',
      handoffTarget: target,
      ancestors,
      hopIndex: ancestors.length,
      ancestorStripDismissed: Boolean(immediateParent && isStripDismissed(cid, `anc:${immediateParent.cid}`)),
      stripDismissed: Boolean(target && isStripDismissed(cid, target.cid)),
      charterStripDismissed: isStripDismissed(cid, 'charter'),
      radarStripDismissed: isStripDismissed(cid, 'radar'),
      charterForceVisible,
      charterSummary,
      charterView: charterState?.view || null,
      charterLoading: Boolean(charterState?.loading),
      charterSaveNotice: charterState?.saveNotice || '',
      repoPitfalls,
      workspaceTruth,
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
    const busy = snapshot ? Boolean(snapshot.isBusy || running) : isConversationBusy(cid, { isRunning: running });
    const handoffBusy = snapshot
      ? Boolean(snapshot.isHandoffBusy || running)
      : isHandoffBusy(cid, { isRunning: running });
    return { cid, running, busy, handoffBusy };
  }

  function write(snapshot, planArg) {
    if (disposed) return;
    const plan = planArg !== undefined ? planArg : read(snapshot);
    if (!plan) return;
    const { cid, running } = plan;
    const handoffBusy =
      plan.handoffBusy !== undefined ? Boolean(plan.handoffBusy || running) : isHandoffBusy(cid, { isRunning: running });
    if (cid !== prevCid) {
      prevCid = cid;
      if (settleTimer) {
        clearTimeout(settleTimer);
        settleTimer = 0;
      }
      if (cid && isEnabled()) fetchStatus(cid, true);
    } else if (prevBusy === true && handoffBusy === false && cid && isEnabled()) {
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        settleTimer = 0;
        if (!disposed && isEnabled() && !isHandoffBusy(cid)) fetchStatus(cid, true);
      }, 450);
    }
    prevBusy = handoffBusy;
    const nextSig = computeSignalSig(getSignal(cid));
    if (snapshot) lastEmittedSignalSig = nextSig;
    else emitChange(false, nextSig);
  }

  function sync() {
    if (disposed) return;
    write(null, read(null));
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    offStudioPrefs?.();
    handoffInFlight = false;
    reqSeq += 1;
    statusByCid.clear();
    nextStepByCid.clear();
    optionsByCid.clear();
    charterViewByCid.clear();
    forceCharterVisibleCids.clear();
    pendingExpandCharterCid = '';
    handoffFeedback = { cid: '', tone: '', text: '' };
    if (handoffFeedbackTimer) clearTimeout(handoffFeedbackTimer);
    if (settleTimer) clearTimeout(settleTimer);
    for (const tid of activeTimers) clearTimeout(tid);
    activeTimers.clear();
  }

  return {
    topics: ['composer', 'metrics', 'route', 'prefs', 'subagent'],
    read,
    write,
    sync,
    dispose,
    getSignal,
    fetchStatus,
    getNextStep,
    setNextStep,
    getHandoffOptions,
    patchHandoffOptions,
    executeHandoff,
    openHandoffTarget,
    dismissStrip,
    cleanupLegacyAnchors,
    getCharterState,
    fetchCharterView,
    updateCharter,
    escortRepoPitfalls,
    dismissRepoPitfall,
    dismissV4Item,
    resolveV4Item,
    requestExpandCharter,
    consumeExpandCharterRequest,
  };
}
