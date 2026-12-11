/**
 * Worktree UI Controller for Topbar Switcher (#agy-wt-menu), Cockpit Worktrees Strip,
 * and Cached Per-Conversation Branch Badges (Zero per-row RPCs).
 */
import { desktopRpc } from '../../../../studio/shared/rpc-client.mjs';
import { h, setChildren, strokeSvg } from '../../core/dom-svg.mjs';

const WT_MENU_ID = 'agy-wt-menu';
const CONV_MAP_TTL_MS = 8000;
const REPO_WT_TTL_MS = 10000;
const VERIFY_LAND_UI_TTL_MS = 15000;

const iconWtBranch = (doc) =>
  strokeSvg(12, [['circle', { cx: 5, cy: 4.2, r: 1.7 }], ['circle', { cx: 5, cy: 11.8, r: 1.7 }], ['circle', { cx: 11.5, cy: 6.2, r: 1.7 }], 'M5 5.9v4.2M11.5 7.9c0 2-1.5 2.4-3.8 2.4H6.7'], { 'stroke-width': '1.5' }, '0 0 16 16', doc);
const iconWtCheck = (doc) => strokeSvg(12, ['M3.2 8.4l3.1 3.1 6.5-6.8'], { 'stroke-width': '1.8' }, '0 0 16 16', doc);
const iconWtCopy = (doc) =>
  strokeSvg(12, [['rect', { x: 5.5, y: 5.5, width: 8, height: 8, rx: 1.6 }], 'M10.5 5.5V3.9A1.4 1.4 0 0 0 9.1 2.5H3.9A1.4 1.4 0 0 0 2.5 3.9v5.2a1.4 1.4 0 0 0 1.4 1.4h1.6'], { 'stroke-width': '1.35' }, '0 0 16 16', doc);
const iconWtFinder = (doc) =>
  strokeSvg(12, ['M2 4.3a1.1 1.1 0 0 1 1.1-1.1h3.2l1.2 1.3h5.4A1.1 1.1 0 0 1 14 5.6v6.1a1.1 1.1 0 0 1-1.1 1.1H3.1A1.1 1.1 0 0 1 2 11.7V4.3z'], { 'stroke-width': '1.4' }, '0 0 16 16', doc);
const iconWtRefresh = (doc) =>
  strokeSvg(11, ['M13.2 7.2a5.2 5.2 0 1 0-1.1 4.1', 'M13.5 3.8v3.6H9.9'], { 'stroke-width': '1.5' }, '0 0 16 16', doc);

function normPathKey(p) {
  return String(p || '').replace(/[\\/]+$/, '').toLowerCase();
}

export function createWorktreeUiController(ctx) {
  const {
    L,
    FILE_MANAGER_ZH,
    FILE_MANAGER_EN,
    rtState,
    pState,
    pHooks,
    escapeHtml,
    hooks,
  } = ctx;

  const formatShortHomePath = (...args) => pHooks.formatShortHomePath?.(...args) || String(args[0] || '');
  const resolveProjectsStoreAndBindings = (...args) => pHooks.resolveProjectsStoreAndBindings?.(...args) || {};
  const showProjectsFloatingNotice = (...args) => pHooks.showProjectsFloatingNotice?.(...args);
  const invalidateOverviewSnapshotCache = (...args) => ctx.invalidateOverviewSnapshotCache?.(...args);
  const scheduleSidebarSync = (...args) => hooks?.scheduleSidebarSync?.(...args);

  let menuOpen = false;
  let menuDocBound = false;
  let activeMenuContext = null;
  let lastMenuPos = null;
  const verifyLandCache = new Map();
  const verifyLandInFlight = new Set();
  const verifyLandSigs = new Map();
  let pushOriginPref = false;
  let landBusy = false;
  let verifyEventBound = false;

  function buildVerifyCacheKey(projectDir, wtPath, cid) {
    return `${normPathKey(projectDir)}::${normPathKey(wtPath)}::${String(cid || '').trim()}`;
  }

  function getCachedVerifyEntry(projectDir, wtPath, cid) {
    const wtKey = normPathKey(wtPath);
    if (!wtKey) return null;
    const exactKey = buildVerifyCacheKey(projectDir, wtPath, cid);
    const exact = verifyLandCache.get(exactKey);
    if (exact) return exact;
    const repoKey = normPathKey(projectDir);
    const cleanCid = String(cid || '').trim();
    for (const entry of verifyLandCache.values()) {
      const d = entry?.data;
      if (!d) continue;
      if (repoKey && d.repoRoot && normPathKey(d.repoRoot) !== repoKey) continue;
      if (d.worktreePath && normPathKey(d.worktreePath) !== wtKey) continue;
      if (cleanCid && d.cid && d.cid !== cleanCid) continue;
      return entry;
    }
    return null;
  }

  function clearVerifyCacheForRepo(projectDir, wtPath = '') {
    const repoKey = normPathKey(projectDir);
    const wtKey = normPathKey(wtPath);
    for (const [k, entry] of verifyLandCache.entries()) {
      const d = entry?.data;
      if (wtKey && d?.worktreePath && normPathKey(d.worktreePath) === wtKey) {
        verifyLandCache.delete(k);
        verifyLandSigs.delete(k);
        continue;
      }
      if (repoKey && d?.repoRoot && normPathKey(d.repoRoot) === repoKey) {
        verifyLandCache.delete(k);
        verifyLandSigs.delete(k);
      }
    }
  }

  function storeVerifyLandStatus(projectDir, wtPath, cid, data) {
    const targetRepo = data?.repoRoot || projectDir || '';
    const targetWt = data?.worktreePath || wtPath || '';
    const targetCid = String(data?.cid || cid || '').trim();
    const key = buildVerifyCacheKey(targetRepo, targetWt, targetCid);
    const sig = JSON.stringify(data || null);
    const changed = verifyLandSigs.get(key) !== sig;
    verifyLandSigs.set(key, sig);
    verifyLandCache.set(key, { ts: Date.now(), data });
    if (verifyLandCache.size > 32) {
      const oldest = verifyLandCache.keys().next().value;
      if (oldest !== undefined) {
        verifyLandCache.delete(oldest);
        verifyLandSigs.delete(oldest);
      }
    }
    return changed;
  }

  function onExternalVerifyLandStatus(ev) {
    if (rtState.disposed) return;
    const detail = ev?.detail;
    if (!detail || typeof detail !== 'object') return;
    if (detail.source === 'topbar') return;
    if (detail.status === null) {
      clearVerifyCacheForRepo(detail.repoRoot || detail.dirPath || '', detail.worktreePath || '');
      notifyWorktreeChanged();
      if (menuOpen && activeMenuContext) renderTopbarWorktreeMenu(activeMenuContext.anchorEl, activeMenuContext);
      return;
    }
    if (!detail.status?.ok) return;
    const changed = storeVerifyLandStatus(
      detail.dirPath || detail.repoRoot || '',
      detail.worktreePath || '',
      detail.cid || '',
      detail.status
    );
    if (changed) notifyWorktreeChanged();
    if (menuOpen && activeMenuContext) {
      const curRepo = normPathKey(activeMenuContext.project?.dirPath);
      const evRepo = normPathKey(detail.status.repoRoot || detail.dirPath || detail.repoRoot);
      if (!curRepo || !evRepo || curRepo === evRepo) {
        renderTopbarWorktreeMenu(activeMenuContext.anchorEl, activeMenuContext);
      }
    }
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('agy:verify-land-status', onExternalVerifyLandStatus);
    verifyEventBound = true;
  }

  function dispatchVerifyEvent(detail) {
    if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
    const EventCtor =
      typeof window.CustomEvent === 'function'
        ? window.CustomEvent
        : typeof CustomEvent === 'function'
          ? CustomEvent
          : null;
    if (!EventCtor) return;
    try {
      window.dispatchEvent(new EventCtor('agy:verify-land-status', { detail }));
    } catch {}
  }

  function warmVerifyLandStatus(dirPath, wtPath, cid, { force = false } = {}) {
    if (rtState.disposed || !dirPath || !wtPath || !desktopRpc.isAvailable()) return;
    const key = buildVerifyCacheKey(dirPath, wtPath, cid);
    const cached = getCachedVerifyEntry(dirPath, wtPath, cid);
    if (!force && cached && Date.now() - cached.ts < VERIFY_LAND_UI_TTL_MS) return;
    if (verifyLandInFlight.has(key)) return;
    verifyLandInFlight.add(key);

    desktopRpc.git.landingStatus
      .get(
        { dirPath, repoRoot: dirPath, worktreePath: wtPath, cid: cid || '', force },
        { timeoutMs: 8000 }
      )
      .then((res) => {
        verifyLandInFlight.delete(key);
        if (rtState.disposed || !res || !res.ok) return;
        const changed = storeVerifyLandStatus(dirPath, wtPath, cid, res);
        dispatchVerifyEvent({ dirPath, worktreePath: wtPath, cid: cid || '', status: res, source: 'topbar' });
        if (changed) notifyWorktreeChanged();
        if (menuOpen && activeMenuContext && normPathKey(activeMenuContext.project?.dirPath) === normPathKey(dirPath)) {
          renderTopbarWorktreeMenu(activeMenuContext.anchorEl, activeMenuContext);
        }
      });
  }

  function notifyWorktreeChanged() {
    pHooks.onWorktreeMapChanged?.();
    scheduleSidebarSync();
  }

  function warmConvWorktreeMap(force = false) {
    if (rtState.disposed || !desktopRpc.isAvailable()) return;
    const now = Date.now();
    if (!force && pState.convWorktreeMapFetchedAt && now - pState.convWorktreeMapFetchedAt < CONV_MAP_TTL_MS) return;
    if (pState.convWorktreeMapInFlight) return;
    pState.convWorktreeMapInFlight = true;
    desktopRpc.git.worktreeBindings
      .get()
      .then((res) => {
        pState.convWorktreeMapInFlight = false;
        if (rtState.disposed || !res || !res.ok) return;
        const entries = res.entries && typeof res.entries === 'object' ? res.entries : {};
        pState.convWorktreeMapFetchedAt = Date.now();
        const sig = JSON.stringify(entries);
        if (sig !== pState.convWorktreeMapSig) {
          pState.convWorktreeMapSig = sig;
          pState.convWorktreeMap = entries;
          notifyWorktreeChanged();
        }
      });
  }

  function warmRepoWorktrees(dirPath, { includeStats = false, force = false } = {}) {
    if (rtState.disposed || !dirPath || !desktopRpc.isAvailable()) return;
    const cached = pState.repoWorktreesMap[dirPath];
    const now = Date.now();
    if (!force && cached && (!includeStats || cached.hasStats) && now - cached.ts < REPO_WT_TTL_MS) {
      return;
    }
    const busyKey = `${dirPath}|${includeStats ? 1 : 0}`;
    if (pState.repoWorktreesBusyKeys.has(busyKey)) return;
    pState.repoWorktreesBusyKeys.add(busyKey);

    desktopRpc.git.worktree
      .list({ dirPath, includeStats, force })
      .then((res) => {
        pState.repoWorktreesBusyKeys.delete(busyKey);
        if (rtState.disposed || !res || !res.ok) return;
        const prevStr = JSON.stringify(cached?.data?.worktrees || null);
        const nextStr = JSON.stringify(res.worktrees || null);
        pState.repoWorktreesMap[dirPath] = {
          ts: Date.now(),
          hasStats: includeStats || Boolean(cached?.hasStats),
          data: res,
        };
        if (force || prevStr !== nextStr) {
          notifyWorktreeChanged();
          if (menuOpen && activeMenuContext && activeMenuContext.project?.dirPath === dirPath) {
            renderTopbarWorktreeMenu(activeMenuContext.anchorEl, activeMenuContext);
          }
        }
      });
  }

  function getConversationBranchBadge(cid) {
    if (!cid) return '';
    warmConvWorktreeMap(false);
    const rec = pState.convWorktreeMap && pState.convWorktreeMap[cid];
    const branch = rec && typeof rec.branch === 'string' ? rec.branch.trim() : '';
    if (!branch || branch === 'main' || branch === 'master') return '';
    return branch;
  }

  function filterAdvisoryCollisions(rawCids, curCid) {
    if (!Array.isArray(rawCids) || rawCids.length < 2) return [];
    const { store } = resolveProjectsStoreAndBindings();
    const state = store && typeof store.getState === 'function' ? store.getState() : null;
    const summaries = (state && state.trajectorySummaries && state.trajectorySummaries.summaries) || {};
    const curSum = curCid ? summaries[curCid] : null;
    const curParent =
      (curSum && (curSum.parentConversationId || curSum.trajectoryMetadata?.parentConversationId)) || '';

    return rawCids.filter((otherCid) => {
      if (!otherCid || otherCid === curCid) return false;
      if (curParent && otherCid === curParent) return false;
      const otherSum = summaries[otherCid];
      const otherParent =
        (otherSum && (otherSum.parentConversationId || otherSum.trajectoryMetadata?.parentConversationId)) || '';
      if (otherParent && (otherParent === curCid || (curParent && otherParent === curParent))) return false;
      return true;
    });
  }

  function resolveConvWorktreeDisplay(projectDir, cid) {
    warmConvWorktreeMap(false);
    if (projectDir) warmRepoWorktrees(projectDir, { includeStats: false });

    const repoData = projectDir ? pState.repoWorktreesMap[projectDir]?.data || null : null;
    const worktrees = Array.isArray(repoData?.worktrees) ? repoData.worktrees.filter((w) => !w.prunable) : [];
    const mainWt = worktrees.find((w) => w.isMain) || worktrees[0] || null;
    const convRec = cid && pState.convWorktreeMap ? pState.convWorktreeMap[cid] || null : null;

    let matchedWt = null;
    if (convRec && convRec.worktreePath) {
      if (worktrees.length > 0) {
        const wanted = normPathKey(convRec.worktreePath);
        matchedWt = worktrees.find((w) => normPathKey(w.realPath || w.path) === wanted) || null;
      } else {
        matchedWt = {
          realPath: convRec.worktreePath,
          path: convRec.worktreePath,
          branch: convRec.branch || '',
          isMain: false,
          isProtected: convRec.branch === 'main' || convRec.branch === 'master',
          collisionCids: [],
        };
      }
    }

    const activeWt = matchedWt || mainWt;
    const branch = String((activeWt && activeWt.branch) || (convRec && convRec.branch) || '').trim();
    const worktreePath = String((activeWt && (activeWt.realPath || activeWt.path)) || projectDir || '').trim();
    const isWorktree = Boolean(activeWt && !activeWt.isMain && worktreePath && normPathKey(worktreePath) !== normPathKey(projectDir));
    const isProtected = branch === 'main' || branch === 'master';
    const collisionCids = activeWt && !activeWt.isMain ? filterAdvisoryCollisions(activeWt.collisionCids, cid) : [];
    const verifyEntry = isWorktree && projectDir ? getCachedVerifyEntry(projectDir, worktreePath, cid) : null;
    const verifyStatus = verifyEntry?.data?.ok ? verifyEntry.data : null;
    const verifyCollisions = Array.isArray(verifyStatus?.collisions) ? verifyStatus.collisions : [];
    const verifyReady = Boolean(verifyStatus && verifyStatus.canLand && verifyCollisions.length === 0);

    return {
      branch,
      worktreePath,
      mainDirPath: (repoData && repoData.mainDirPath) || projectDir || '',
      isWorktree,
      isProtected,
      source: convRec ? convRec.source : 'default',
      worktreeCount: worktrees.length,
      collisionCids,
      worktrees,
      verifyStatus,
      verifyReady,
      verifyCollisions,
    };
  }

  function resolveLiveAnchorEl(anchorEl) {
    if (anchorEl && anchorEl.isConnected) return anchorEl;
    return document.querySelector('#agy-conv-project-bar [data-ag-cpb-act="open-wt-menu"]') || null;
  }

  function closeWorktreeMenu() {
    menuOpen = false;
    activeMenuContext = null;
    lastMenuPos = null;
    const menu = document.getElementById(WT_MENU_ID);
    if (menu) menu.remove();
    if (menuDocBound) {
      document.removeEventListener('mousedown', onDocMouseDown, true);
      document.removeEventListener('keydown', onDocKeyDown, true);
      window.removeEventListener('resize', closeWorktreeMenu);
      menuDocBound = false;
    }
  }

  function onDocMouseDown(ev) {
    const t = ev && ev.target;
    if (t && t.closest && t.closest(`#${WT_MENU_ID}, #agy-conv-project-bar [data-ag-cpb-act="open-wt-menu"]`)) return;
    closeWorktreeMenu();
  }

  function onDocKeyDown(ev) {
    if (ev && ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      closeWorktreeMenu();
    }
  }

  function bindConvToWorktree(projectDir, cid, worktreePath, onAfterChange) {
    if (!projectDir || !cid || !desktopRpc.isAvailable()) return;
    desktopRpc.git.worktreeBinding
      .set({ dirPath: projectDir, cid, worktreePath })
      .then((res) => {
        if (rtState.disposed || !res || !res.ok) return;
        const nextMap = { ...pState.convWorktreeMap };
        if (!worktreePath) {
          delete nextMap[cid];
        } else {
          nextMap[cid] = {
            cid,
            worktreePath: res.worktreePath || worktreePath,
            branch: res.branch || '',
            repoRoot: projectDir,
            source: 'manual',
            updatedAt: Date.now(),
          };
        }
        pState.convWorktreeMap = nextMap;
        pState.convWorktreeMapSig = JSON.stringify(nextMap);
        pState.convWorktreeMapFetchedAt = Date.now();
        invalidateOverviewSnapshotCache();
        notifyWorktreeChanged();
        warmConvWorktreeMap(true);
        warmRepoWorktrees(projectDir, { includeStats: true, force: true });
        onAfterChange?.();
        if (
          menuOpen &&
          activeMenuContext &&
          normPathKey(activeMenuContext.project?.dirPath) === normPathKey(projectDir)
        ) {
          renderTopbarWorktreeMenu(activeMenuContext.anchorEl, activeMenuContext);
          const nextDisplay = resolveConvWorktreeDisplay(projectDir, cid);
          if (nextDisplay.isWorktree) {
            warmVerifyLandStatus(projectDir, nextDisplay.worktreePath, cid, { force: true });
          }
        }
      })
      .catch(() => {});
  }

  function renderTopbarWorktreeMenu(anchorEl, opts) {
    const { project, curCid, onAfterChange } = opts;
    if (!project?.dirPath || !document.body) {
      closeWorktreeMenu();
      return;
    }
    const liveAnchor = resolveLiveAnchorEl(anchorEl);
    if (liveAnchor && activeMenuContext) {
      activeMenuContext.anchorEl = liveAnchor;
    }
    if (!liveAnchor && !lastMenuPos) {
      closeWorktreeMenu();
      return;
    }

    const display = resolveConvWorktreeDisplay(project.dirPath, curCid);
    const worktrees = display.worktrees || [];
    const activeNorm = normPathKey(display.worktreePath);

    let menu = document.getElementById(WT_MENU_ID);
    if (!menu) {
      menu = document.createElement('div');
      menu.id = WT_MENU_ID;
      menu.setAttribute('data-maga-own', '1');
      menu.setAttribute('data-ag-i18n-ignore', '1');
      menu.setAttribute('role', 'menu');
      menu.addEventListener('change', (ev) => {
        const pushToggle = ev.target?.closest?.('[data-ag-wt-push-toggle]');
        if (pushToggle && activeMenuContext) {
          pushOriginPref = Boolean(pushToggle.checked);
          renderTopbarWorktreeMenu(activeMenuContext.anchorEl, activeMenuContext);
        }
      });
      menu.addEventListener('click', (ev) => {
        if (ev.target?.closest?.('[data-ag-wt-push-toggle], .ag-wt-push-row')) {
          ev.stopPropagation();
          return;
        }
        const curCtx = activeMenuContext || opts;
        const curProj = curCtx?.project || project;
        const curConvId = curCtx?.curCid ?? curCid;
        const curOnAfter = curCtx?.onAfterChange || onAfterChange;
        const curDisplay = resolveConvWorktreeDisplay(curProj.dirPath, curConvId);

        const refreshVerifyBtn = ev.target?.closest?.('[data-ag-wt-verify-refresh]');
        if (refreshVerifyBtn) {
          ev.preventDefault();
          ev.stopPropagation();
          if (curDisplay.isWorktree) {
            warmVerifyLandStatus(curProj.dirPath, curDisplay.worktreePath, curConvId, { force: true });
          }
          return;
        }
        const prSummaryBtn = ev.target?.closest?.('[data-ag-wt-pr-summary]');
        if (prSummaryBtn) {
          ev.preventDefault();
          ev.stopPropagation();
          if (!desktopRpc.isAvailable()) return;
          desktopRpc.git.receipt
            .export(
              {
                dirPath: curProj.dirPath,
                repoRoot: curDisplay.verifyStatus?.repoRoot || curProj.dirPath,
                worktreePath: curDisplay.worktreePath,
                cid: curConvId || '',
                lang: L('zh', 'en'),
              },
              { timeoutMs: 8000 }
            )
            .then((res) => {
              if (rtState.disposed) return;
              if (res?.ok && res.markdown && navigator.clipboard?.writeText) {
                navigator.clipboard.writeText(res.markdown).then(
                  () => showProjectsFloatingNotice(L('已复制 PR 验证摘要', 'PR verification summary copied')),
                  () => {}
                );
              } else {
                showProjectsFloatingNotice(L(`生成 PR 摘要失败：${res?.error || 'unknown'}`, `Failed: ${res?.error || 'unknown'}`), 'error');
              }
            });
          return;
        }
        const landBtn = ev.target?.closest?.('[data-ag-wt-land]');
        if (landBtn) {
          ev.preventDefault();
          ev.stopPropagation();
          const st = curDisplay.verifyStatus;
          if (landBusy || !st?.ok || !st.canLand || !desktopRpc.isAvailable()) return;
          landBusy = true;
          renderTopbarWorktreeMenu(curCtx.anchorEl, curCtx);
          const wantedPush = Boolean(pushOriginPref);
          desktopRpc.git.receipt
            .land(
              {
                repoRoot: st.repoRoot || curProj.dirPath,
                dirPath: curProj.dirPath,
                worktreePath: curDisplay.worktreePath,
                branch: st.branch || curDisplay.branch,
                cid: curConvId || '',
                mode: st.recommendedMode === 'squash' ? 'squash' : 'merge',
                expectedHeadSha: st.headSha || '',
                deleteBranch: true,
                removeWorktree: true,
                pushOrigin: wantedPush,
              },
              { timeoutMs: 15000 }
            )
            .then((res) => {
              landBusy = false;
              if (rtState.disposed) return;
              if (res?.ok) {
                clearVerifyCacheForRepo(st.repoRoot || curProj.dirPath, curDisplay.worktreePath);
                dispatchVerifyEvent({
                  dirPath: curProj.dirPath,
                  repoRoot: st.repoRoot || curProj.dirPath,
                  worktreePath: curDisplay.worktreePath,
                  cid: curConvId || '',
                  status: null,
                  landed: res,
                });
                closeWorktreeMenu();
                invalidateOverviewSnapshotCache();
                warmConvWorktreeMap(true);
                warmRepoWorktrees(curProj.dirPath, { includeStats: true, force: true });
                notifyWorktreeChanged();
                curOnAfter?.();
                const sha = res.landedShortSha || '';
                const base = res.baseBranch || st.baseBranch || 'main';
                let msg = L(`已合入 ${base} 并清理工作树 (${sha})`, `Landed into ${base} (${sha})`);
                if (wantedPush && res.pushed) {
                  msg = L(`已合入 ${base}、push origin 并清理 (${sha})`, `Landed into ${base} & pushed origin (${sha})`);
                } else if (wantedPush && res.pushError) {
                  msg = L(`已本地合入 ${base}，但 push 失败：${res.pushError}`, `Landed locally into ${base}, push failed: ${res.pushError}`);
                }
                showProjectsFloatingNotice(msg, wantedPush && res.pushError ? 'error' : 'info');
              } else {
                const err = res?.error || res?.message || 'land_failed';
                showProjectsFloatingNotice(L(`合入失败：${err}`, `Land failed: ${err}`), 'error');
                warmVerifyLandStatus(curProj.dirPath, curDisplay.worktreePath, curConvId, { force: true });
                if (menuOpen && activeMenuContext) renderTopbarWorktreeMenu(activeMenuContext.anchorEl, activeMenuContext);
              }
            });
          return;
        }
        const autoBtn = ev.target?.closest?.('[data-ag-wt-auto]');
        if (autoBtn) {
          ev.preventDefault();
          ev.stopPropagation();
          bindConvToWorktree(curProj.dirPath, curConvId, '', curOnAfter);
          return;
        }
        const finderBtn = ev.target?.closest?.('[data-ag-wt-finder]');
        if (finderBtn) {
          ev.preventDefault();
          ev.stopPropagation();
          const targetPath = finderBtn.getAttribute('data-ag-wt-finder') || '';
          closeWorktreeMenu();
          if (targetPath && desktopRpc.isAvailable()) {
            desktopRpc.host.file.reveal(
              { dirPath: curProj.dirPath, targetPath, openFolder: true },
              { timeoutMs: 5000 }
            );
          }
          return;
        }
        const copyBtn = ev.target?.closest?.('[data-ag-wt-copy]');
        if (copyBtn) {
          ev.preventDefault();
          ev.stopPropagation();
          const targetPath = copyBtn.getAttribute('data-ag-wt-copy') || '';
          closeWorktreeMenu();
          if (targetPath && navigator.clipboard?.writeText) {
            navigator.clipboard.writeText(targetPath).then(
              () => showProjectsFloatingNotice(L('已复制工作树路径', 'Worktree path copied')),
              () => {}
            );
          }
          return;
        }
        const pickBtn = ev.target?.closest?.('[data-ag-wt-bind]');
        if (pickBtn) {
          ev.preventDefault();
          ev.stopPropagation();
          const targetPath = pickBtn.getAttribute('data-ag-wt-bind') || '';
          if (targetPath && curConvId) {
            bindConvToWorktree(curProj.dirPath, curConvId, targetPath, curOnAfter);
          }
          return;
        }
        const cockpitBtn = ev.target?.closest?.('[data-ag-wt-cockpit]');
        if (cockpitBtn) {
          ev.preventDefault();
          ev.stopPropagation();
          closeWorktreeMenu();
          pHooks.openProjectsView?.(curProj.id);
        }
      });
      document.body.appendChild(menu);
    }

    const doc = menu.ownerDocument || document;
    const autoBtnNode =
      curCid && display.source === 'manual'
        ? h('button', { doc, type: 'button', className: 'ag-wt-auto-btn', 'data-ag-wt-auto': 'true', title: L('恢复按工具调用自动追踪', 'Restore automatic hook tracking') }, L('自动追踪', 'Auto'))
        : null;

    const rowNodes = worktrees.length
      ? worktrees.map((wt) => {
          const wtPath = wt.realPath || wt.path;
          const isCur = normPathKey(wtPath) === activeNorm;
          const branchLabel = wt.branch || (wt.detached ? 'HEAD' : 'detached');
          const dirtyCount = Number(wt.git?.changedFiles || 0);
          const boundCount = Array.isArray(wt.boundCids) ? wt.boundCids.length : 0;
          const metaParts = [formatShortHomePath(wtPath)];
          if (wt.isProtected) metaParts.push(L('受保护主干', 'protected'));
          if (dirtyCount > 0) metaParts.push(L(`${dirtyCount} 修改`, `${dirtyCount} dirty`));
          if (wt.ahead > 0) metaParts.push(`↑${wt.ahead}`);
          if (boundCount > 0) metaParts.push(L(`${boundCount} 对话`, `${boundCount} chat${boundCount > 1 ? 's' : ''}`));
          const revealLbl = L(`在${FILE_MANAGER_ZH}中打开`, `Reveal in ${FILE_MANAGER_EN}`);
          return h(
            'div',
            { doc, className: 'ag-wt-row', 'data-current': isCur ? 'true' : 'false', 'data-protected': wt.isProtected ? 'true' : 'false' },
            h(
              'button',
              { doc, type: 'button', className: 'ag-wt-main', 'data-ag-wt-bind': wtPath, role: 'menuitem', disabled: !curCid },
              h('span', { doc, className: 'ag-wt-ico' }, iconWtBranch(doc)),
              h('span', { doc, className: 'ag-wt-info' }, h('span', { doc, className: 'ag-wt-branch' }, branchLabel), h('span', { doc, className: 'ag-wt-meta' }, metaParts.join(' · '))),
              isCur && h('span', { doc, className: 'ag-wt-check' }, iconWtCheck(doc))
            ),
            h('button', { doc, type: 'button', className: 'ag-wt-act', 'data-ag-wt-finder': wtPath, title: revealLbl, 'aria-label': revealLbl }, iconWtFinder(doc)),
            h('button', { doc, type: 'button', className: 'ag-wt-act', 'data-ag-wt-copy': wtPath, title: L('复制路径', 'Copy path'), 'aria-label': L('复制路径', 'Copy path') }, iconWtCopy(doc))
          );
        })
      : [h('div', { doc, className: 'ag-wt-empty' }, L('正在读取 Git Worktrees…', 'Loading Git worktrees…'))];

    const collisionBannerNode = display.collisionCids.length
      ? h('div', { doc, className: 'ag-wt-warn' }, L('提示：另一场近期对话也在操作同一 worktree', 'Advisory: another active conversation shares this worktree'))
      : null;

    const formatVerifyReason = (code) => {
      const map = {
        dirty_worktree: L('工作区有未提交修改', 'Uncommitted changes in worktree'),
        worktree_dirty: L('工作区有未提交修改', 'Uncommitted changes in worktree'),
        main_worktree_dirty: L('主工作区有未提交修改', 'Uncommitted changes in main worktree'),
        stale_tests: L('测试后存在新修改', 'Edited after last tests'),
        failed_tests: L('最近测试未通过', 'Last test run failed'),
        anticheat_violation: L('测试完整性拦截', 'Test anti-cheat blocked'),
        behind_base: L('落后基准分支，需先同步', 'Behind base branch'),
        protected_branch: L('受保护分支禁止直接合入', 'Protected branch'),
        not_linked_worktree: L('非独立 Worktree 无法直接合入', 'Not a linked worktree'),
        main_worktree_not_landable: L('主工作区无需合入', 'Main worktree'),
        zero_ahead_commits: L('无领先提交可合入', 'No commits ahead to land'),
        nothing_to_land: L('暂无领先提交可合入', 'No commits ahead to land'),
        same_branch: L('当前分支与目标基准相同', 'Same branch as base'),
        detached_head: L('当前处于游离 HEAD 状态', 'Detached HEAD'),
        main_detached_head: L('主仓处于游离 HEAD 状态', 'Main repo in detached HEAD'),
        git_status_failed: L('工作区 Git 状态检查失败', 'Git status check failed'),
        main_git_status_failed: L('主工作区 Git 状态检查失败', 'Main git status check failed'),
      };
      return map[code] || code;
    };

    const verifyLandNodes = [];
    if (display.isWorktree) {
      const st = display.verifyStatus;
      const baseName = st?.baseBranch || 'main';
      const cols = display.verifyCollisions || [];
      const hasConflict = cols.some((c) => c.hasMergeConflict);
      let badgeState = 'loading';
      let badgeLabel = L('检测中…', 'Checking…');
      if (st?.ok) {
        if (hasConflict) {
          badgeState = 'collision';
          badgeLabel = L('冲突拦截', 'Conflict');
        } else if (st.canLand && cols.length === 0) {
          badgeState = 'ready';
          badgeLabel = L('可合入', 'Ready');
        } else if (st.canLand && cols.length > 0) {
          badgeState = 'collision';
          badgeLabel = L('重叠提醒', 'Overlap');
        } else {
          badgeState = 'blocked';
          badgeLabel = L('需处理', 'Blocked');
        }
      }

      const bodyNodes = [];
      if (!st?.ok) {
        bodyNodes.push(h('div', { doc, className: 'ag-wt-v-loading' }, L('正在读取验证回执与碰撞雷达…', 'Loading verification receipt & collision radar…')));
      } else {
        const diffMeta = `+${st.added}/-${st.deleted} (${st.filesChanged}${L(' 文件', 'f')})`;
        const dirtyMeta = st.dirtyCount > 0 ? L(`${st.dirtyCount} 未提交`, `${st.dirtyCount} dirty`) : L('工作区干净', 'Clean');
        const aheadMeta = st.ahead > 0 ? `↑${st.ahead}` : '';
        const behindMeta = st.behind > 0 ? L(`落后 ${st.behind}`, `-${st.behind} behind`) : '';
        const testLabels = {
          passed: L('测试通过', 'Tests passed'),
          stale: L('测后有新改', 'Tests stale'),
          unverified_after_edit: L('测后有新改', 'Edited after tests'),
          failed: L('测试失败', 'Tests failed'),
          no_tests: L('无测试记录', 'No tests'),
        };
        const testLabel = testLabels[st.verificationState] || st.verificationState;
        const testKind = st.verificationState === 'passed' ? 'ok' : st.verificationState === 'failed' || st.verificationState === 'stale' || st.verificationState === 'unverified_after_edit' ? 'warn' : 'muted';
        const antiLabel = !st.antiCheatAvailable
          ? ''
          : st.antiCheatPassed
            ? L('反作弊通过', 'Integrity ok')
            : L(`反作弊告警 (${st.antiCheatViolations?.length || 1})`, `Integrity flagged (${st.antiCheatViolations?.length || 1})`);

        const checkChips = [
          h('span', { doc, className: 'ag-wt-v-chip', 'data-kind': testKind }, testLabel),
          antiLabel && h('span', { doc, className: 'ag-wt-v-chip', 'data-kind': st.antiCheatPassed ? 'ok' : 'warn' }, antiLabel),
          h('span', { doc, className: 'ag-wt-v-chip', 'data-kind': st.dirtyCount > 0 ? 'warn' : 'ok' }, dirtyMeta),
        ];

        const radarNode = cols.length
          ? h(
              'div',
              { doc, className: 'ag-wt-radar', 'data-conflict': hasConflict ? 'true' : 'false' },
              h('div', { doc, className: 'ag-wt-radar-title' }, L('跨 Worktree 碰撞雷达', 'Cross-Worktree Collision Radar')),
              cols.slice(0, 3).map((c) => {
                const tag = c.hasMergeConflict ? L('合并冲突', 'conflict') : L(`${c.files?.length || 0} 重叠`, `${c.files?.length || 0} shared`);
                const filesPreview = Array.isArray(c.files) && c.files.length ? `: ${c.files.slice(0, 3).join(', ')}${c.files.length > 3 ? '…' : ''}` : '';
                return h('div', { doc, className: 'ag-wt-radar-item' }, `${c.otherBranch} (${tag})${filesPreview}`);
              })
            )
          : h('div', { doc, className: 'ag-wt-radar-clear' }, L('碰撞雷达：无其他 worktree 重叠改动', 'Collision Radar: clear'));

        const landLabel = landBusy
          ? L('合入中…', 'Landing…')
          : pushOriginPref
            ? L(`合入 ${baseName} + push 并清理`, `Land → ${baseName} + Push`)
            : L(`合入 ${baseName} 并清理`, `Land → ${baseName}`);

        bodyNodes.push(
          h('div', { doc, className: 'ag-wt-v-meta' }, [diffMeta, aheadMeta, behindMeta].filter(Boolean).join(' · ')),
          h('div', { doc, className: 'ag-wt-v-checks' }, checkChips),
          radarNode,
          !st.canLand && Array.isArray(st.blockReasons) && st.blockReasons.length && h('div', { doc, className: 'ag-wt-v-reasons' }, st.blockReasons.map(formatVerifyReason).join(' · ')),
          h('label', { doc, className: 'ag-wt-push-row' }, h('input', { doc, type: 'checkbox', 'data-ag-wt-push-toggle': 'true', checked: pushOriginPref }), h('span', { doc }, L('合入后同步 push origin', 'Also push origin after landing'))),
          h(
            'div',
            { doc, className: 'ag-wt-land-actions' },
            h('button', { doc, type: 'button', className: 'ag-wt-land-btn', 'data-ag-wt-land': 'true', disabled: !st.canLand || landBusy }, landLabel),
            h('button', { doc, type: 'button', className: 'ag-wt-pr-btn', 'data-ag-wt-pr-summary': 'true', title: L('复制 Markdown PR 摘要', 'Copy Markdown PR summary') }, L('复制 PR 摘要', 'Copy PR Summary'))
          )
        );
      }

      const refLbl = L('刷新验收状态', 'Refresh verification status');
      verifyLandNodes.push(
        h(
          'div',
          { doc, className: 'ag-wt-verify', 'data-state': badgeState },
          h(
            'div',
            { doc, className: 'ag-wt-v-hdr' },
            h('span', { doc, className: 'ag-wt-v-title' }, L(`验收与合入 · ${display.branch || 'wt'} → ${baseName}`, `Verify & Land · ${display.branch || 'wt'} → ${baseName}`)),
            h(
              'span',
              { doc, className: 'ag-wt-v-hdr-right' },
              h('span', { doc, className: 'ag-wt-v-badge', 'data-state': badgeState }, badgeLabel),
              h('button', { doc, type: 'button', className: 'ag-wt-v-ref', 'data-ag-wt-verify-refresh': 'true', title: refLbl, 'aria-label': refLbl }, iconWtRefresh(doc))
            )
          ),
          bodyNodes
        ),
        h('div', { doc, className: 'ag-cpb-menu-sep' })
      );
    }

    setChildren(
      menu,
      h('div', { doc, className: 'ag-wt-hdr' }, h('span', { doc }, L('切换工作树 (Worktree)', 'Worktrees')), autoBtnNode),
      collisionBannerNode,
      verifyLandNodes,
      h('div', { doc, className: 'ag-wt-list' }, rowNodes),
      h('div', { doc, className: 'ag-cpb-menu-sep' }),
      h('button', { doc, type: 'button', className: 'ag-cpb-menu-footer', 'data-ag-wt-cockpit': 'true' }, L('在项目驾驶舱管理 Worktrees…', 'Manage in Project Cockpit…'))
    );

    const r = liveAnchor?.getBoundingClientRect?.() || null;
    const hasValidRect = Boolean(r && (r.width > 0 || r.height > 0 || r.left > 0 || r.top > 0));
    if (hasValidRect) {
      const vw = window.innerWidth || 1200;
      const menuW = Math.max(menu.offsetWidth || 0, 340);
      const left = Math.round(Math.min(Math.max(8, r.left), Math.max(8, vw - menuW - 8)));
      const top = Math.max(38, Math.round(r.bottom + 6));
      lastMenuPos = { left, top };
    }
    const pos = lastMenuPos || { left: 8, top: 38 };
    menu.style.left = `${pos.left}px`;
    menu.style.top = `${pos.top}px`;

    if (!menuDocBound) {
      document.addEventListener('mousedown', onDocMouseDown, true);
      document.addEventListener('keydown', onDocKeyDown, true);
      window.addEventListener('resize', closeWorktreeMenu);
      menuDocBound = true;
    }
  }

  function openTopbarWorktreeMenu(anchorEl, opts) {
    if (!anchorEl || !opts?.project?.dirPath) return;
    if (menuOpen && !opts?.keepOpen) {
      closeWorktreeMenu();
      return;
    }
    menuOpen = true;
    activeMenuContext = { anchorEl, ...opts };
    renderTopbarWorktreeMenu(anchorEl, opts);
    warmRepoWorktrees(opts.project.dirPath, { includeStats: true, force: true });
    const display = resolveConvWorktreeDisplay(opts.project.dirPath, opts.curCid);
    if (display.isWorktree) {
      warmVerifyLandStatus(opts.project.dirPath, display.worktreePath, opts.curCid, { force: true });
    }
  }

  function buildCockpitPolicyBar({ project, wsStatus }) {
    if (!project?.dirPath) return null;
    const busy = Boolean(pState.pdWtBusyKey === project.dirPath);
    const wfPolicy = pState.pdWorkflowPolicyByProj?.[project.dirPath] || wsStatus?.workflowPolicy || null;
    const curMode = wfPolicy?.mode || 'observe';
    const localGuard = Boolean(wfPolicy?.localGuardrailActive);
    return h(
      'div',
      { className: 'ag-pd-wt-policy-row', 'data-ag-pd-wf-policy': 'true' },
      h('span', { className: 'ag-pd-wt-policy-lbl' }, L('护栏策略', 'Guard')),
      h(
        'div',
        { className: 'ag-pd-wt-policy-acts' },
        localGuard
          ? h('span', { className: 'ag-pd-wt-policy-lock', title: L('由仓库 .agents/hooks.json 接管强制保护', 'Enforced by repository .agents/hooks.json') }, L('工作树 · 仓库护栏', 'Worktree · Repo Guard'))
          : h(
              'div',
              { className: 'ag-pd-wt-policy-seg', role: 'radiogroup', 'aria-label': L('Git 工作流保护级别', 'Git Workflow tier') },
              [
                ['observe', L('观察', 'Observe')],
                ['protect-main', L('护主干', 'Protect Main')],
                ['worktree-only', L('工作树', 'Worktree')],
              ].map(([m, lbl]) =>
                h('button', { type: 'button', className: 'ag-pd-wt-policy-btn', role: 'radio', 'data-ag-pd-wf-mode': m, 'aria-checked': curMode === m ? 'true' : 'false', disabled: busy }, lbl)
              )
            ),
        h('button', { type: 'button', className: 'ag-pd-wt-policy-custom', 'data-ag-pd-gov-customize': 'true', title: L('通过对话定制本项目协作与保护规则', 'Customize project governance via chat') }, L('对话定制', 'Customize'))
      )
    );
  }

  function buildCockpitWorktreeStrip({ project, wsStatus }) {
    if (!project?.dirPath) return null;
    const repoCached = pState.repoWorktreesMap[project.dirPath]?.data;
    const worktrees = (
      Array.isArray(wsStatus?.worktrees) && wsStatus.worktrees.length
        ? wsStatus.worktrees
        : Array.isArray(repoCached?.worktrees)
          ? repoCached.worktrees
          : []
    ).filter((w) => !w.prunable);
    if (!worktrees.length) return null;

    const activePath = pState.pdActiveWorktreeByProj[project.dirPath] || wsStatus?.activeWorktreePath || project.dirPath;
    const activeNorm = normPathKey(activePath);
    const createOpen = Boolean(pState.pdWtCreateOpenByProj[project.dirPath]);
    const busy = Boolean(pState.pdWtBusyKey === project.dirPath);

    const chipNodes = worktrees.map((wt) => {
      const wtPath = wt.realPath || wt.path;
      const isSel = normPathKey(wtPath) === activeNorm;
      const label = wt.branch || (wt.detached ? 'HEAD' : 'detached');
      const dirty = Number(wt.git?.changedFiles || 0);
      const ahead = Number(wt.ahead || 0);
      const boundCnt = Array.isArray(wt.boundCids) ? wt.boundCids.length : 0;
      const now = Date.now();
      const hasRecentBound = Array.isArray(wt.boundCids) && wt.boundCids.some((b) => b.updatedAt > 0 && now - b.updatedAt <= 600000);
      const canRemove = !wt.isMain && !wt.locked && !hasRecentBound;
      const isConfirming = pState.pdWtConfirmRemovePath && normPathKey(pState.pdWtConfirmRemovePath) === normPathKey(wtPath);

      const removeNodes = !canRemove
        ? []
        : isConfirming
          ? [
              h('button', { type: 'button', className: 'ag-pd-wt-del-confirm', 'data-ag-pd-wt-del-confirm': wtPath, title: L('确认删除此干净 worktree', 'Confirm remove clean worktree'), disabled: busy }, L('确认删', 'Confirm')),
              h('button', { type: 'button', className: 'ag-pd-wt-del-cancel', 'data-ag-pd-wt-del-cancel': 'true', title: L('取消', 'Cancel') }, '×'),
            ]
          : [h('button', { type: 'button', className: 'ag-pd-wt-del', 'data-ag-pd-wt-del': wtPath, title: L('清理此 worktree', 'Remove worktree'), 'aria-label': L('清理 worktree', 'Remove worktree') }, '×')];

      return h(
        'div',
        { className: 'ag-pd-wt-chip-wrap', 'data-active': isSel ? 'true' : 'false' },
        h(
          'button',
          { type: 'button', className: 'ag-pd-wt-chip', 'data-ag-pd-wt-select': wtPath, 'data-active': isSel ? 'true' : 'false', title: wtPath },
          iconWtBranch(),
          h('span', null, label),
          dirty > 0 && h('span', { className: 'ag-pd-wt-dirty' }, String(dirty)),
          ahead > 0 && h('span', { className: 'ag-pd-wt-ahead' }, `↑${ahead}`),
          boundCnt > 0 && h('span', { className: 'ag-pd-wt-bound' }, `${boundCnt}c`)
        ),
        removeNodes
      );
    });

    const createFormNode = createOpen
      ? h(
          'form',
          { className: 'ag-pd-wt-create', 'data-ag-pd-wt-form': 'true' },
          h(
            'select',
            { className: 'ag-pd-wt-type', 'data-ag-pd-wt-type': 'true', 'aria-label': 'Worktree branch type' },
            ['feat', 'fix', 'perf', 'refactor', 'docs', 'chore'].map((t) => h('option', { value: t }, `${t}/`))
          ),
          h('input', { type: 'text', className: 'ag-pd-wt-slug', 'data-ag-pd-wt-slug': 'true', placeholder: L('输入分支 slug（如 auth-fix）', 'branch-slug'), maxlength: '48' }),
          h('button', { type: 'submit', className: 'ag-pd-git-act-btn is-primary', disabled: busy }, busy ? L('创建中…', 'Creating…') : L('创建', 'Create')),
          h('button', { type: 'button', className: 'ag-pd-git-act-btn', 'data-ag-pd-wt-create-cancel': 'true' }, L('取消', 'Cancel'))
        )
      : null;

    const wfPolicy = pState.pdWorkflowPolicyByProj?.[project.dirPath] || wsStatus?.workflowPolicy || null;
    const curMode = wfPolicy?.mode || 'observe';
    const localGuard = Boolean(wfPolicy?.localGuardrailActive);
    const hasPendingGovCard = Boolean(
      (wfPolicy?.gitState === 'none' && wfPolicy?.recommendation && !pState.pdGovDismissedFpByProj?.[project.dirPath]) ||
        (wfPolicy?.gitState === 'ready' && wfPolicy?.source === 'project' && wfPolicy?.evolution && !pState.pdGovDismissedFpByProj?.[project.dirPath])
    );
    const showNudge = !hasPendingGovCard && !localGuard && curMode === 'observe' && worktrees.length >= 2 && !pState.pdWtNudgeDismissedByProj?.[project.dirPath];
    const nudgeNode = showNudge
      ? h(
          'div',
          { className: 'ag-pd-wt-nudge', 'data-ag-pd-wf-nudge': 'true' },
          h('span', { className: 'ag-pd-wt-nudge-txt' }, L('检测到多个并行 Worktree，建议开启护主干防误改', 'Multiple worktrees detected — protect main from accidental edits?')),
          h(
            'div',
            { className: 'ag-pd-wt-nudge-acts' },
            h('button', { type: 'button', className: 'ag-pd-wt-nudge-btn', 'data-ag-pd-wf-mode': 'protect-main' }, L('护主干', 'Protect Main')),
            h('button', { type: 'button', className: 'ag-pd-wt-nudge-btn is-strong', 'data-ag-pd-wf-mode': 'worktree-only' }, L('工作树隔离', 'Worktree-Only')),
            h('button', { type: 'button', className: 'ag-pd-wt-nudge-close', 'data-ag-pd-wf-nudge-dismiss': 'true', 'aria-label': L('忽略提示', 'Dismiss') }, '×')
          )
        )
      : null;

    return h(
      'div',
      { className: 'ag-pd-wt-wrap', 'data-ag-pd-wt-wrap': 'true' },
      h(
        'div',
        { className: 'ag-pd-wt-bar' },
        chipNodes,
        h('button', { type: 'button', className: 'ag-pd-wt-add', 'data-ag-pd-wt-create-toggle': 'true', title: L('新建隔离 worktree', 'New isolated worktree') }, '+ Worktree')
      ),
      buildCockpitPolicyBar({ project, wsStatus }),
      nudgeNode,
      createFormNode
    );
  }

  function bindCockpitWorktreeEvents({ el, project, onRefreshStatus }) {
    if (!el || !project?.dirPath) return;

    el.querySelectorAll('[data-ag-pd-wt-select]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const wtPath = btn.getAttribute('data-ag-pd-wt-select') || '';
        if (!wtPath) return;
        pState.pdActiveWorktreeByProj[project.dirPath] = wtPath;
        pState.pdDirtyExpanded = false;
        pState.pdExpandedCommitHash = '';
        pState.pdWtConfirmRemovePath = '';
        pHooks.renderProjectsView?.();
        onRefreshStatus?.(wtPath, true);
      });
    });

    const toggleCreate = el.querySelector('[data-ag-pd-wt-create-toggle]');
    if (toggleCreate) {
      toggleCreate.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        pState.pdWtCreateOpenByProj[project.dirPath] = !pState.pdWtCreateOpenByProj[project.dirPath];
        pState.pdWtConfirmRemovePath = '';
        pHooks.renderProjectsView?.();
        if (pState.pdWtCreateOpenByProj[project.dirPath]) {
          el.querySelector('[data-ag-pd-wt-slug]')?.focus?.();
        }
      });
    }

    const cancelCreate = el.querySelector('[data-ag-pd-wt-create-cancel]');
    if (cancelCreate) {
      cancelCreate.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        pState.pdWtCreateOpenByProj[project.dirPath] = false;
        pHooks.renderProjectsView?.();
      });
    }

    const createForm = el.querySelector('[data-ag-pd-wt-form]');
    if (createForm) {
      createForm.addEventListener('submit', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (pState.pdWtBusyKey || !desktopRpc.isAvailable()) return;
        const type = createForm.querySelector('[data-ag-pd-wt-type]')?.value || 'feat';
        const slug = String(createForm.querySelector('[data-ag-pd-wt-slug]')?.value || '').trim().toLowerCase();
        if (!slug) {
          showProjectsFloatingNotice(L('请输入有效的分支 slug', 'Enter a branch slug'));
          return;
        }
        pState.pdWtBusyKey = project.dirPath;
        pHooks.renderProjectsView?.();
        desktopRpc.git.worktree
          .create({ dirPath: project.dirPath, type, slug })
          .then((res) => {
            pState.pdWtBusyKey = '';
            if (rtState.disposed) return;
            if (!res || !res.ok) {
              showProjectsFloatingNotice(res?.detail || res?.error || L('创建 worktree 失败', 'Failed to create worktree'));
              pHooks.renderProjectsView?.();
              return;
            }
            pState.pdWtCreateOpenByProj[project.dirPath] = false;
            pState.pdActiveWorktreeByProj[project.dirPath] = res.worktreePath;
            showProjectsFloatingNotice(L(`已创建 ${res.branch}`, `Created ${res.branch}`));
            warmRepoWorktrees(project.dirPath, { includeStats: true, force: true });
            onRefreshStatus?.(res.worktreePath, true);
            pHooks.renderProjectsView?.();
          });
      });
    }

    el.querySelectorAll('[data-ag-pd-wt-del]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        pState.pdWtConfirmRemovePath = btn.getAttribute('data-ag-pd-wt-del') || '';
        pHooks.renderProjectsView?.();
      });
    });

    el.querySelectorAll('[data-ag-pd-wt-del-cancel]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        pState.pdWtConfirmRemovePath = '';
        pHooks.renderProjectsView?.();
      });
    });

    el.querySelectorAll('[data-ag-pd-wf-mode]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const mode = btn.getAttribute('data-ag-pd-wf-mode') || '';
        if (!mode || pState.pdWtBusyKey || !desktopRpc.isAvailable()) return;
        pState.pdWtBusyKey = project.dirPath;
        pHooks.renderProjectsView?.();
        desktopRpc.git.policy
          .set({ dirPath: project.dirPath, mode }, { timeoutMs: 5000 })
          .then((res) => {
            pState.pdWtBusyKey = '';
            if (rtState.disposed) return;
            if (!res || !res.ok) {
              const errMsg =
                res?.error === 'policy_locked' || res?.retryable
                  ? L('策略配置正忙（锁冲突），请重试', 'Policy busy (locked), please retry')
                  : res?.error || L('切换工作流策略失败', 'Failed to update workflow mode');
              showProjectsFloatingNotice(errMsg);
              pHooks.renderProjectsView?.();
              return;
            }
            pState.pdWorkflowPolicyByProj[project.dirPath] = {
              gitState: 'ready',
              mode,
              source: 'project',
              localGuardrailActive: false,
            };
            const modeLbl =
              mode === 'worktree-only'
                ? L('工作树隔离', 'Worktree-Only')
                : mode === 'protect-main'
                  ? L('护主干', 'Protect Main')
                  : L('观察', 'Observe');
            showProjectsFloatingNotice(L(`Git 护栏：${modeLbl}`, `Git guard: ${modeLbl}`));
            onRefreshStatus?.('', true);
            pHooks.renderProjectsView?.();
          });
      });
    });

    el.querySelectorAll('[data-ag-pd-wf-nudge-dismiss]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        pState.pdWtNudgeDismissedByProj[project.dirPath] = true;
        pHooks.renderProjectsView?.();
      });
    });

    el.querySelectorAll('[data-ag-pd-wt-del-confirm]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const wtPath = btn.getAttribute('data-ag-pd-wt-del-confirm') || '';
        if (!wtPath || pState.pdWtBusyKey || !desktopRpc.isAvailable()) return;
        pState.pdWtBusyKey = project.dirPath;
        pHooks.renderProjectsView?.();
        desktopRpc.git.worktree
          .remove(
            { dirPath: project.dirPath, worktreePath: wtPath, deleteBranch: true },
            { timeoutMs: 10000 }
          )
          .then((res) => {
            pState.pdWtBusyKey = '';
            pState.pdWtConfirmRemovePath = '';
            if (rtState.disposed) return;
            if (!res || !res.ok) {
              showProjectsFloatingNotice(res?.detail || res?.error || L('删除 worktree 失败（可能存在未提交改动）', 'Failed to remove worktree'));
              pHooks.renderProjectsView?.();
              return;
            }
            if (normPathKey(pState.pdActiveWorktreeByProj[project.dirPath]) === normPathKey(wtPath)) {
              delete pState.pdActiveWorktreeByProj[project.dirPath];
            }
            showProjectsFloatingNotice(L(`已移除 ${res.branch || 'worktree'}`, `Removed ${res.branch || 'worktree'}`));
            warmRepoWorktrees(project.dirPath, { includeStats: true, force: true });
            onRefreshStatus?.(project.dirPath, true);
            pHooks.renderProjectsView?.();
          })
          .catch(() => {
            pState.pdWtBusyKey = '';
            pState.pdWtConfirmRemovePath = '';
            pHooks.renderProjectsView?.();
          });
      });
    });
  }

  function teardown() {
    closeWorktreeMenu();
    if (verifyEventBound && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('agy:verify-land-status', onExternalVerifyLandStatus);
      verifyEventBound = false;
    }
    verifyLandCache.clear();
    verifyLandInFlight.clear();
    verifyLandSigs.clear();
    pushOriginPref = false;
    landBusy = false;
    pState.repoWorktreesBusyKeys?.clear?.();
    pState.convWorktreeMapInFlight = false;
    pState.pdWtBusyKey = '';
    pState.pdWtConfirmRemovePath = '';
  }

  return {
    warmConvWorktreeMap,
    warmRepoWorktrees,
    getConversationBranchBadge,
    resolveConvWorktreeDisplay,
    openTopbarWorktreeMenu,
    closeWorktreeMenu,
    buildCockpitPolicyBar,
    buildCockpitWorktreeStrip,
    bindCockpitWorktreeEvents,
    teardown,
  };
}
