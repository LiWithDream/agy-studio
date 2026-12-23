/**
 * Headless Turn-Settle Verify & Land Signal Controller (`desktop/modules/verify-land-signal.mjs`):
 * Single-observer MagaKernel citizen watching busy -> idle transitions on linked worktrees.
 */
import { detectComposerWorkspaceRoot } from '../core/composer-dom.mjs';
import { EVENT_OPEN_VERIFY_LAND_MENU, EVENT_VERIFY_LAND_STATUS } from '../core/dom.mjs';
import { getActiveRouteCid, isComposerRunning, isConversationBusy, L, asList, asText, isArray, isCallable, resolveActiveWorkspacePath, trimText } from '../core/env.mjs';
import { bindWindowEvent, createSignalEmitter, dispatchWindowCustomEvent, setBoundedMapEntry } from '../core/ui-helpers.mjs';
import { createRpcClient, desktopRpc } from '../../studio/shared/rpc-client.mjs';

const CONV_MAP_TTL_MS = 10_000, STATUS_TTL_MS = 15_000, SETTLE_DEBOUNCE_MS = 800;

const normPathKey = (p) => asText(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

function isLinkedWorktreeRecord(rec) {
  if (!rec?.worktreePath) return false;
  const branch = trimText(rec.branch);
  if (!branch || branch === 'main' || branch === 'master') return false;
  return !(rec.repoRoot && normPathKey(rec.worktreePath) === normPathKey(rec.repoRoot));
}

export function createVerifyLandSignalRuntime({ studioPrefs, onStateChange, callProject, clock, loadWorktreeBindings } = {}) {
  const nowFn = isCallable(clock?.now) ? () => clock.now() : () => Date.now();
  const rpc = isCallable(callProject) ? createRpcClient({ call: callProject }) : desktopRpc;
  let disposed = false, prevCid = '', prevBusy = null, settleTimer = 0;
  let convMapCache = { ts: 0, promise: null, entries: {} };
  const statusByCid = new Map(), inFlightCids = new Set(), genByCid = new Map();
  const pendingForceCids = new Set(), dismissedKeyByCid = new Map(), dismissedReviewKeyByCid = new Map();

  const clearSettle = () => { if (settleTimer) { clearTimeout(settleTimer); settleTimer = 0; } };
  const bumpCidGen = (cid) => { if (!cid) return 0; const n = (genByCid.get(cid) || 0) + 1; genByCid.set(cid, n); return n; };
  const getMode = () => { const m = studioPrefs?.get?.()?.fleetVerifyMode; return m === 'off' || m === 'auto' ? m : 'semi'; };

  function buildDismissKey(st) {
    const cols = isArray(st?.collisions) ? st.collisions.map((c) => `${c.otherBranch || ''}${c.hasMergeConflict ? '!' : ''}`).join(',') : '';
    const scanFail = Boolean(st?.collisionScanFailed || st?.collisionScanStatus === 'failed') ? 1 : 0;
    return `${st?.headShortSha || st?.headSha || 'nosha'}:${st?.verificationState || ''}:${st?.canLand ? 1 : 0}:${scanFail}:${cols}`;
  }

  function buildReviewDismissKey(st) {
    return `${st?.headShortSha || st?.headSha || 'nosha'}:${st?.reviewStatus || ''}:${st?.reviewVerdict || ''}:${isArray(st?.reviewFindings) ? st.reviewFindings.length : 0}:${st?.reviewReady ? 1 : 0}`;
  }

  const computeSignalSig = (sig, rev) =>
    `${sig?.active ? `${sig.cid}|${sig.statusKind}|${sig.branch}|${sig.baseBranch}|${sig.ahead}|${sig.filesChanged}|${sig.canLand ? 1 : 0}|${sig.collisionCount}|${sig.collisionScanFailed ? 1 : 0}` : '0'}#${rev?.active ? `${rev.reviewReady ? 1 : 0}|${rev.reviewStatus}|${rev.reviewVerdict}|${rev.reviewFindings?.length || 0}|${rev.reviewRunning ? 1 : 0}|${rev.reviewStaleAfterEdit ? 1 : 0}` : '0'}`;
  const { emit: emitChange, syncSig } = createSignalEmitter({
    isDisposed: () => disposed,
    computeSig: () => { const c = getActiveRouteCid(); return computeSignalSig(getSignal(c), getReviewSignal(c)); },
    onStateChange,
  });

  async function resolveConvWorktree(cid, { force = false } = {}) {
    if (!cid || disposed) return null;
    if (!force && convMapCache.ts && nowFn() - convMapCache.ts < CONV_MAP_TTL_MS) return convMapCache.entries?.[cid] || null;
    if (!convMapCache.promise || force) {
      const fetchEntries =
        isCallable(loadWorktreeBindings)
          ? loadWorktreeBindings(force)
          : rpc.git.worktreeBindings.get().then((res) => (res?.ok && res.entries && typeof res.entries === 'object' ? res.entries : null));
      const req = Promise.resolve(fetchEntries)
        .then((entries) => {
          if (convMapCache.promise === req) convMapCache.promise = null;
          if (!disposed && entries && typeof entries === 'object') { convMapCache.entries = entries; convMapCache.ts = nowFn(); }
          return convMapCache.entries;
        })
        .catch(() => { if (convMapCache.promise === req) convMapCache.promise = null; return convMapCache.entries; });
      convMapCache.promise = req;
    }
    return (await convMapCache.promise)?.[cid] || null;
  }

  async function refreshForCid(cid, { force = false } = {}) {
    if (!cid || disposed || getMode() === 'off') return null;
    const cached = statusByCid.get(cid);
    if (!force && cached && nowFn() - cached.ts < STATUS_TTL_MS) return cached.data;
    if (inFlightCids.has(cid)) { if (force) pendingForceCids.add(cid); return null; }
    const reqGen = genByCid.get(cid) || 0;
    inFlightCids.add(cid);
    try {
      const rec = await resolveConvWorktree(cid, { force });
      if (disposed || (genByCid.get(cid) || 0) !== reqGen) return null;
      const linked = isLinkedWorktreeRecord(rec);
      const fallbackCwd = linked || rec ? '' : trimText(resolveActiveWorkspacePath(cid) || detectComposerWorkspaceRoot(cid) || '');
      if (!linked && !fallbackCwd) { statusByCid.delete(cid); emitChange(); return null; }
      const reqPayload = linked
        ? { cid, repoRoot: rec.repoRoot || '', dirPath: rec.repoRoot || '', worktreePath: rec.worktreePath, force }
        : { cid, dirPath: fallbackCwd, force };
      const res = await rpc.git.landingStatus.get(reqPayload, { timeoutMs: 8000 });
      if (disposed || (genByCid.get(cid) || 0) !== reqGen) return null;
      if (!res?.ok || (!res.isLinkedWorktree && !res.repoRoot && !res.worktreePath)) {
        statusByCid.delete(cid); emitChange(); return null;
      }
      setBoundedMapEntry(statusByCid, cid, { ts: nowFn(), data: res }, 32);
      if (res.isLinkedWorktree) {
        const repoRoot = res.repoRoot || rec?.repoRoot || '';
        dispatchWindowCustomEvent(EVENT_VERIFY_LAND_STATUS, {
          dirPath: repoRoot, repoRoot, worktreePath: res.worktreePath || rec?.worktreePath || '', cid, status: res, source: 'signal',
        });
      }
      emitChange();
      return res;
    } finally {
      inFlightCids.delete(cid);
      if (!disposed && pendingForceCids.has(cid)) { pendingForceCids.delete(cid); void refreshForCid(cid, { force: true }); }
    }
  }

  const offStatusEvent = bindWindowEvent(EVENT_VERIFY_LAND_STATUS, (ev) => {
    const detail = ev?.detail;
    if (disposed || !detail || detail.source === 'signal') return;
    const targetCid = trimText(detail.cid || prevCid || getActiveRouteCid());
    if (detail.status === null) {
      if (targetCid) { bumpCidGen(targetCid); statusByCid.delete(targetCid); }
      if (detail.worktreePath) {
        const wtNorm = normPathKey(detail.worktreePath);
        for (const [k, entry] of statusByCid.entries()) {
          if (normPathKey(entry?.data?.worktreePath) === wtNorm) { bumpCidGen(k); statusByCid.delete(k); }
        }
      }
      convMapCache.ts = 0;
      emitChange(true);
    } else if (detail.status?.ok && targetCid) {
      bumpCidGen(targetCid);
      statusByCid.set(targetCid, { ts: nowFn(), data: detail.status });
      emitChange();
    }
  });
  const offPrefs = studioPrefs?.subscribe?.(() => sync());

  function getSignal(cid = getActiveRouteCid()) {
    const mode = getMode(), cleanCid = trimText(cid);
    if (!cleanCid || mode === 'off' || isConversationBusy(cleanCid)) return { active: false };
    const st = statusByCid.get(cleanCid)?.data;
    if (!st?.ok || !st.isLinkedWorktree) return { active: false };
    const collisions = asList(st.collisions), hasCollision = collisions.length > 0;
    const hasConflict = collisions.some((c) => c.hasMergeConflict);
    const collisionScanFailed = Boolean(st.collisionScanFailed || st.collisionScanStatus === 'failed');
    const isReady = Boolean(st.canLand && st.ahead > 0 && !collisionScanFailed);
    const isFleetCommitIssue = mode === 'auto' && !isReady && st.ahead > 0 && st.dirtyCount === 0 && (st.verificationState === 'failed' || st.verificationState === 'stale' || (st.antiCheatAvailable && !st.antiCheatPassed));
    if ((!hasCollision && !collisionScanFailed && !isReady && !isFleetCommitIssue) || dismissedKeyByCid.get(cleanCid) === buildDismissKey(st)) return { active: false };
    const statusKind = hasConflict || hasCollision ? 'collision' : collisionScanFailed ? 'scan_failed' : isReady ? 'ready' : 'blocked';
    const baseBranch = st.baseBranch || 'main', branch = st.branch || 'worktree';
    let pillLabel, headline, summary, badgeText;
    if (statusKind === 'collision') {
      const peers = collisions.map((c) => c.otherBranch).filter(Boolean).slice(0, 2).join(', ');
      pillLabel = badgeText = hasConflict ? L('冲突', 'Conflict') : L('重叠', 'Overlap');
      headline = L(`${peers} 改动重叠`, `Overlap with ${peers}`);
      summary = L(`${branch} 与其他 worktree 重叠，请查看顶栏雷达。`, `${branch} overlaps sibling worktrees.`);
    } else if (statusKind === 'scan_failed') {
      pillLabel = badgeText = L('未确认', 'Unverified');
      headline = L(`${branch} 碰撞检查失败`, `Scan failed: ${branch}`);
      summary = L('请打开顶栏刷新碰撞检查。', 'Refresh collision scan in Topbar.');
    } else if (statusKind === 'blocked') {
      pillLabel = st.verificationState === 'failed' ? L('测试未过', 'Tests failed') : !st.antiCheatPassed ? L('测试拦截', 'Integrity') : L('待重测', 'Retest');
      headline = L(`${branch} 待验收`, `Verify ${branch}`);
      summary = L(`${st.ahead} 提交待验收 (${st.verificationState})`, `${st.ahead} ahead (${st.verificationState})`);
      badgeText = L('需处理', 'Blocked');
    } else {
      pillLabel = badgeText = L('可合入', 'Ready');
      headline = L(`${branch} 已通过验收`, `${branch} ready`);
      summary = L(`领先 ${baseBranch} ${st.ahead} 提交 (+${st.added}/-${st.deleted})`, `${st.ahead} ahead of ${baseBranch} (+${st.added}/-${st.deleted})`);
    }

    return {
      active: true, cid: cleanCid, mode, statusKind, branch, baseBranch, ahead: Number(st.ahead || 0),
      filesChanged: Number(st.filesChanged || 0), added: Number(st.added || 0), deleted: Number(st.deleted || 0),
      canLand: Boolean(st.canLand), collisionCount: collisions.length, hasConflict, collisionScanFailed,
      repoRoot: st.repoRoot || '', worktreePath: st.worktreePath || '', pillLabel, headline, summary, badgeText,
    };
  }

  function getReviewSignal(cid = getActiveRouteCid()) {
    const cleanCid = trimText(cid);
    const st = cleanCid && getMode() !== 'off' && !isConversationBusy(cleanCid) ? statusByCid.get(cleanCid)?.data : null;
    if (!st?.ok) return { active: false };
    const reviewFindings = asList(st.reviewFindings), reviewVerdict = asText(st.reviewVerdict).toUpperCase();
    const reviewReady = Boolean(st.reviewReady), reviewStaleAfterEdit = Boolean(st.reviewStaleAfterEdit);
    const dismissed = dismissedReviewKeyByCid.get(cleanCid) === buildReviewDismissKey(st);
    return {
      active: !dismissed && (reviewReady || (!reviewStaleAfterEdit && (reviewVerdict === 'REVISE' || reviewVerdict === 'HOLD'))),
      dismissed, cid: cleanCid, reviewReady, reviewStatus: asText(st.reviewStatus) || 'none', reviewVerdict,
      reviewSummary: asText(st.reviewSummary), reviewFindings, reviewStaleAfterEdit, reviewRunning: Boolean(st.reviewRunning),
      cwd: asText(st.worktreePath || st.repoRoot), headSha: asText(st.headSha), branch: asText(st.branch), baseBranch: asText(st.baseBranch),
    };
  }

  function dismissReview(cid = getActiveRouteCid()) {
    const cleanCid = trimText(cid || getActiveRouteCid());
    const st = cleanCid ? statusByCid.get(cleanCid)?.data : null;
    if (!st) return false;
    dismissedReviewKeyByCid.set(cleanCid, buildReviewDismissKey(st));
    emitChange(true);
    return true;
  }

  function openLandMenu(cid = getActiveRouteCid()) {
    const cleanCid = trimText(cid || getActiveRouteCid()), st = statusByCid.get(cleanCid)?.data;
    return dispatchWindowCustomEvent(EVENT_OPEN_VERIFY_LAND_MENU, { cid: cleanCid, repoRoot: st?.repoRoot || '', worktreePath: st?.worktreePath || '' });
  }

  function dismiss(cid = getActiveRouteCid()) {
    const cleanCid = trimText(cid || getActiveRouteCid());
    const st = cleanCid ? statusByCid.get(cleanCid)?.data : null;
    if (!st) return false;
    dismissedKeyByCid.set(cleanCid, buildDismissKey(st));
    emitChange(true);
    return true;
  }

  function read(snapshot) {
    const cid = getActiveRouteCid();
    const running = snapshot ? Boolean(snapshot.isRunning) : isComposerRunning();
    return { cid, running, busy: snapshot?.isBusy !== undefined ? Boolean(snapshot.isBusy || running) : isConversationBusy(cid, { isRunning: running }) };
  }

  function write(snapshot, planArg) {
    if (disposed) return;
    const plan = planArg !== undefined ? planArg : read(snapshot);
    if (!plan) return;
    const { cid, busy } = plan;
    if (cid !== prevCid) {
      prevCid = cid;
      clearSettle();
      if (cid && !busy && getMode() !== 'off') {
        refreshForCid(cid, { force: false });
      }
    } else if (prevBusy === true && busy === false && cid && getMode() !== 'off') {
      clearSettle();
      settleTimer = setTimeout(() => {
        settleTimer = 0;
        if (disposed || getMode() === 'off') return;
        const cur = getActiveRouteCid();
        if (cur && cur === cid && !isConversationBusy(cur)) refreshForCid(cur, { force: true });
      }, SETTLE_DEBOUNCE_MS);
    }
    prevBusy = busy;
    syncSig(computeSignalSig(getSignal(cid), getReviewSignal(cid)), Boolean(snapshot));
  }

  function sync() { if (!disposed) { write(null, read(null)); emitChange(false); } }

  function dispose() {
    if (disposed) return;
    disposed = true;
    offPrefs?.();
    clearSettle();
    offStatusEvent();
    statusByCid.clear(); inFlightCids.clear(); genByCid.clear(); pendingForceCids.clear(); dismissedKeyByCid.clear(); dismissedReviewKeyByCid.clear();
  }

  return {
    topics: ['composer', 'route', 'prefs', 'metrics', 'subagent'], read, write, sync, dispose,
    refreshForCid, getSignal, getReviewSignal, openLandMenu, dismiss, dismissReview,
  };
}
