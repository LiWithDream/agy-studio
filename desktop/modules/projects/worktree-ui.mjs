/** Worktree switcher and cached conversation branch badges without per-row RPCs. */
import {
  consumeAction, appendNode, bindEvent, elementById, findOne, nearest, newElement, pageElement, readAttr, rectOf,
  stopEvent, unbindEvent, actionButton, classDiv, classSpan, ATTR_AG_I18N_IGNORE, ATTR_MAGA_OWN, EVENT_OPEN_REVIEW_POPOVER, EVENT_VERIFY_LAND_STATUS,
  UI_AGY_WT_MENU, UI_AG_CPB_MENU_SEP, h, setChildren, strokeSvg,
} from '../../core/dom.mjs';
import { dispatchWindowCustomEvent, rpcReady } from '../../core/ui-helpers.mjs';
import { asList, asText, hasWindow, isArray, isCallable, isRecord, isString, lowerText, trimText, summaryGet } from '../../core/env.mjs';
import { desktopRpc } from '../../../studio/shared/rpc-client.mjs';

const WT_MENU_ID = UI_AGY_WT_MENU, CONV_MAP_TTL_MS = 8000, REPO_WT_TTL_MS = 10000;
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

function normPathKey(p) { return asText(p).replace(/[\\/]+$/, '').toLowerCase(); }

export function createWorktreeUiController(ctx) {
  const { L, FILE_MANAGER_ZH, FILE_MANAGER_EN, rtState, pState, pHooks, scheduleSidebarSync = () => {}, } = ctx;

  const formatShortHomePath = (...args) => pHooks.formatShortHomePath?.(...args) || asText(args[0]);
  const resolveProjectsStoreAndBindings = (...args) => pHooks.resolveProjectsStoreAndBindings?.(...args) || {};
  const showProjectsFloatingNotice = (...args) => pHooks.showProjectsFloatingNotice?.(...args);
  const invalidateOverviewSnapshotCache = (...args) => ctx.invalidateOverviewSnapshotCache?.(...args);
  let menuOpen = false, menuDocBound = false, activeMenuContext = null;
  let lastMenuPos = null;
  const verifyLandCache = new Map(), verifyLandInFlight = new Set();
  function refreshOpenMenu() {
    if (menuOpen && activeMenuContext) renderTopbarWorktreeMenu(activeMenuContext.anchorEl, activeMenuContext);
  }
  let pushOriginPref = false, landBusy = false, verifyEventBound = false;
  let menuCreateOpen = false, menuCreateBusy = false, menuConfirmRemovePath = '';
  let menuRemoveBusyPath = '', convWorktreeMapPromise = null;

  function buildVerifyCacheKey(projectDir, wtPath, cid) {
    return `${normPathKey(projectDir)}::${normPathKey(wtPath)}::${trimText(cid)}`;
  }

  function getCachedVerifyEntry(projectDir, wtPath, cid) {
    const wtKey = normPathKey(wtPath);
    if (!wtKey) return null;
    const exactKey = buildVerifyCacheKey(projectDir, wtPath, cid);
    const exact = verifyLandCache.get(exactKey);
    if (exact) return exact;
    const repoKey = normPathKey(projectDir), cleanCid = trimText(cid);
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
    const repoKey = normPathKey(projectDir), wtKey = normPathKey(wtPath);
    for (const [k, entry] of verifyLandCache.entries()) {
      const d = entry?.data;
      if (wtKey && d?.worktreePath && normPathKey(d.worktreePath) === wtKey) {
        verifyLandCache.delete(k);
        continue;
      }
      if (repoKey && d?.repoRoot && normPathKey(d.repoRoot) === repoKey) { verifyLandCache.delete(k); }
    }
  }

  function storeVerifyLandStatus(projectDir, wtPath, cid, data) {
    const targetRepo = data?.repoRoot || projectDir || '', targetWt = data?.worktreePath || wtPath || '';
    const targetCid = trimText(data?.cid || cid);
    const key = buildVerifyCacheKey(targetRepo, targetWt, targetCid);
    const sig = JSON.stringify(data || null), changed = verifyLandCache.get(key)?.sig !== sig;
    verifyLandCache.set(key, { ts: Date.now(), data, sig });
    if (verifyLandCache.size > 32) verifyLandCache.delete(verifyLandCache.keys().next().value);
    return changed;
  }

  function onExternalVerifyLandStatus(ev) {
    if (rtState.disposed) return;
    const detail = ev?.detail;
    if (!isRecord(detail)) return;
    if (detail.source === 'topbar') return;
    if (detail.status === null) {
      clearVerifyCacheForRepo(detail.repoRoot || detail.dirPath || '', detail.worktreePath || '');
      pState.convWorktreeMapFetchedAt = 0;
      notifyWorktreeChanged();
      refreshOpenMenu();
      return;
    }
    if (!detail.status?.ok) return;
    const changed = storeVerifyLandStatus(
      detail.dirPath || detail.repoRoot || '', detail.worktreePath || '', detail.cid || '', detail.status
    );
    if (changed) notifyWorktreeChanged();
    if (menuOpen && activeMenuContext) {
      const curRepo = normPathKey(activeMenuContext.project?.dirPath);
      const evRepo = normPathKey(detail.status.repoRoot || detail.dirPath || detail.repoRoot);
      if (!curRepo || !evRepo || curRepo === evRepo) { refreshOpenMenu(); }
    }
  }

  if (hasWindow() && isCallable(window.addEventListener)) {
    bindEvent(window, EVENT_VERIFY_LAND_STATUS, onExternalVerifyLandStatus);
    verifyEventBound = true;
  }

  function dispatchVerifyEvent(detail) {
    if (!hasWindow() || !isCallable(window.dispatchEvent)) return;
    const EventCtor =
      isCallable(window.CustomEvent) ? window.CustomEvent : typeof CustomEvent === 'function' ? CustomEvent : null;
    if (!EventCtor) return;
    try { window.dispatchEvent(new EventCtor(EVENT_VERIFY_LAND_STATUS, { detail })); } catch {}
  }

  function warmVerifyLandStatus(dirPath, wtPath, cid, { force = false } = {}) {
    if (rtState.disposed || !dirPath || !wtPath || !rpcReady()) return;
    const key = buildVerifyCacheKey(dirPath, wtPath, cid), cached = getCachedVerifyEntry(dirPath, wtPath, cid);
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
          refreshOpenMenu();
        }
      });
  }

  function notifyWorktreeChanged() { pHooks.onWorktreeMapChanged?.(); scheduleSidebarSync(); }

  function loadConvWorktreeMap(force = false) {
    if (rtState.disposed || !rpcReady()) return Promise.resolve(null);
    const now = Date.now();
    if (!force && pState.convWorktreeMapFetchedAt && now - pState.convWorktreeMapFetchedAt < CONV_MAP_TTL_MS) {
      return Promise.resolve(pState.convWorktreeMap || {});
    }
    if (!force && convWorktreeMapPromise) return convWorktreeMapPromise;
    pState.convWorktreeMapInFlight = true;
    const req = desktopRpc.git.worktreeBindings .get()
      .then((res) => {
        if (convWorktreeMapPromise === req) { convWorktreeMapPromise = null; pState.convWorktreeMapInFlight = false; }
        if (rtState.disposed || !res || !res.ok) return null;
        const entries = res.entries && typeof res.entries === 'object' ? res.entries : {};
        pState.convWorktreeMapFetchedAt = Date.now();
        const sig = JSON.stringify(entries);
        if (sig !== pState.convWorktreeMapSig) {
          pState.convWorktreeMapSig = sig;
          pState.convWorktreeMap = entries;
          notifyWorktreeChanged();
        }
        return pState.convWorktreeMap;
      })
      .catch(() => {
        if (convWorktreeMapPromise === req) { convWorktreeMapPromise = null; pState.convWorktreeMapInFlight = false; }
        return null;
      });
    convWorktreeMapPromise = req;
    return req;
  }

  function warmConvWorktreeMap(force = false) { void loadConvWorktreeMap(force); }

  function warmRepoWorktrees(dirPath, { includeStats = false, force = false } = {}) {
    if (rtState.disposed || !dirPath || !rpcReady()) return;
    const cached = pState.repoWorktreesMap[dirPath], now = Date.now();
    if (!force && cached && (!includeStats || cached.hasStats) && now - cached.ts < REPO_WT_TTL_MS) { return; }
    const busyKey = `${dirPath}|${includeStats ? 1 : 0}`;
    if (pState.repoWorktreesBusyKeys.has(busyKey)) return;
    pState.repoWorktreesBusyKeys.add(busyKey);
    desktopRpc.git.worktree .list({ dirPath, includeStats, force })
      .then((res) => {
        pState.repoWorktreesBusyKeys.delete(busyKey);
        if (rtState.disposed || !res || !res.ok) return;
        const prevStr = JSON.stringify(cached?.data?.worktrees || null);
        const nextStr = JSON.stringify(res.worktrees || null);
        pState.repoWorktreesMap[dirPath] = { ts: Date.now(), hasStats: includeStats || Boolean(cached?.hasStats), data: res, };
        if (force || prevStr !== nextStr) {
          notifyWorktreeChanged();
          if (menuOpen && activeMenuContext && activeMenuContext.project?.dirPath === dirPath) {
            refreshOpenMenu();
          }
        }
      });
  }

  function getConversationBranchBadge(cid) {
    if (!cid) return '';
    warmConvWorktreeMap(false);
    const rec = pState.convWorktreeMap && pState.convWorktreeMap[cid];
    const branch = rec && isString(rec.branch) ? rec.branch.trim() : '';
    if (!branch || branch === 'main' || branch === 'master') return '';
    return branch;
  }

  function filterAdvisoryCollisions(rawCids, curCid) {
    if (!isArray(rawCids) || rawCids.length < 2) return [];
    const { store } = resolveProjectsStoreAndBindings();
    const state = isCallable(store?.getState) ? store.getState() : null;
    const curSum = summaryGet(state, curCid);
    const curParent = (curSum && (curSum.parentConversationId || curSum.trajectoryMetadata?.parentConversationId)) || '';
    return rawCids.filter((otherCid) => {
      if (!otherCid || otherCid === curCid) return false;
      if (curParent && otherCid === curParent) return false;
      const otherSum = summaryGet(state, otherCid);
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
    const worktrees = isArray(repoData?.worktrees) ? repoData.worktrees.filter((w) => !w.prunable) : [];
    const mainWt = worktrees.find((w) => w.isMain) || worktrees[0] || null;
    const convRec = cid && pState.convWorktreeMap ? pState.convWorktreeMap[cid] || null : null;
    let matchedWt = null;
    if (convRec && convRec.worktreePath) {
      if (worktrees.length > 0) {
        const wanted = normPathKey(convRec.worktreePath);
        matchedWt = worktrees.find((w) => normPathKey(w.realPath || w.path) === wanted) || null;
      } else {
        matchedWt = {
          realPath: convRec.worktreePath, path: convRec.worktreePath, branch: convRec.branch || '', isMain: false,
          isProtected: convRec.branch === 'main' || convRec.branch === 'master', collisionCids: [],
        };
      }
    }
    const activeWt = matchedWt || mainWt;
    const branch = trimText((activeWt && activeWt.branch) || (convRec && convRec.branch));
    const worktreePath = trimText((activeWt && (activeWt.realPath || activeWt.path)) || projectDir);
    const isWorktree = Boolean(activeWt && !activeWt.isMain && worktreePath && normPathKey(worktreePath) !== normPathKey(projectDir));
    const isProtected = branch === 'main' || branch === 'master';
    const collisionCids = activeWt && !activeWt.isMain ? filterAdvisoryCollisions(activeWt.collisionCids, cid) : [];
    const verifyEntry = isWorktree && projectDir ? getCachedVerifyEntry(projectDir, worktreePath, cid) : null;
    const verifyStatus = verifyEntry?.data?.ok ? verifyEntry.data : null;
    const verifyCollisions = asList(verifyStatus?.collisions);
    const verifyCollisionScanFailed = Boolean(verifyStatus?.collisionScanFailed || verifyStatus?.collisionScanStatus === 'failed');
    const verifyReady = Boolean(verifyStatus && verifyStatus.canLand && verifyCollisions.length === 0 && !verifyCollisionScanFailed);
    return {
      branch, worktreePath, mainDirPath: (repoData && repoData.mainDirPath) || projectDir || '', isWorktree,
      isProtected, source: convRec ? convRec.source : 'default', worktreeCount: worktrees.length, collisionCids,
      worktrees, verifyStatus, verifyReady, verifyCollisions, verifyCollisionScanFailed,
    };
  }

  function resolveLiveAnchorEl(anchorEl) {
    if (anchorEl && anchorEl.isConnected) return anchorEl;
    return pageElement('#agy-conv-project-bar [data-ag-cpb-act="open-wt-menu"]') || null;
  }

  function closeWorktreeMenu() {
    menuOpen = false;
    activeMenuContext = null;
    lastMenuPos = null;
    menuCreateOpen = false;
    menuCreateBusy = false;
    menuConfirmRemovePath = '';
    menuRemoveBusyPath = '';
    const menu = elementById(WT_MENU_ID);
    if (menu) menu.remove();
    if (menuDocBound) {
      unbindEvent(document, 'mousedown', onDocMouseDown, true);
      unbindEvent(document, 'keydown', onDocKeyDown, true);
      unbindEvent(window, 'resize', closeWorktreeMenu);
      menuDocBound = false;
    }
  }

  function onDocMouseDown(ev) {
    const t = ev && ev.target;
    if (nearest(t, `#${WT_MENU_ID}, #agy-conv-project-bar [data-ag-cpb-act="open-wt-menu"]`)) return;
    closeWorktreeMenu();
  }

  function onDocKeyDown(ev) {
    if (ev && ev.key === 'Escape') {
      stopEvent(ev);
      if (menuCreateOpen && activeMenuContext) {
        menuCreateOpen = false;
        refreshOpenMenu();
        return;
      }
      closeWorktreeMenu();
    }
  }

  function bindConvToWorktree(projectDir, cid, worktreePath, onAfterChange) {
    if (!projectDir || !cid || !rpcReady()) return;
    desktopRpc.git.worktreeBinding .set({ dirPath: projectDir, cid, worktreePath })
      .then((res) => {
        if (rtState.disposed || !res || !res.ok) return;
        const nextMap = { ...pState.convWorktreeMap };
        if (!worktreePath) { delete nextMap[cid]; } else {
          nextMap[cid] = {
            cid, worktreePath: res.worktreePath || worktreePath, branch: res.branch || '', repoRoot: projectDir,
            source: 'manual', updatedAt: Date.now(),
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
          menuOpen && activeMenuContext && normPathKey(activeMenuContext.project?.dirPath) === normPathKey(projectDir)
        ) {
          refreshOpenMenu();
          const nextDisplay = resolveConvWorktreeDisplay(projectDir, cid);
          if (nextDisplay.isWorktree) { warmVerifyLandStatus(projectDir, nextDisplay.worktreePath, cid, { force: true }); }
        }
      })
      .catch(() => {});
  }

  function renderTopbarWorktreeMenu(anchorEl, opts) {
    const { project, curCid, onAfterChange } = opts;
    if (!project?.dirPath || !document.body) { closeWorktreeMenu(); return; }
    const liveAnchor = resolveLiveAnchorEl(anchorEl);
    if (liveAnchor && activeMenuContext) { activeMenuContext.anchorEl = liveAnchor; }
    if (!liveAnchor && !lastMenuPos) { closeWorktreeMenu(); return; }
    const display = resolveConvWorktreeDisplay(project.dirPath, curCid);
    const worktrees = display.worktrees || [], activeNorm = normPathKey(display.worktreePath);
    let menu = elementById(WT_MENU_ID);
    if (!menu) {
      menu = newElement('div', { id: WT_MENU_ID, [ATTR_MAGA_OWN]: '1', [ATTR_AG_I18N_IGNORE]: '1', 'role': 'menu' });
      bindEvent(menu, 'change', (ev) => {
        const pushToggle = nearest(ev.target, '[data-ag-wt-push-toggle]');
        if (pushToggle && activeMenuContext) {
          pushOriginPref = Boolean(pushToggle.checked);
          refreshOpenMenu();
        }
      });
      menu.addEventListener('submit', (ev) => {
        const form = nearest(ev.target, '[data-ag-wt-create-form]');
        if (!form) return;
        stopEvent(ev);
        const curCtx = activeMenuContext || opts, curProj = curCtx?.project || project;
        const curConvId = curCtx?.curCid ?? curCid, curOnAfter = curCtx?.onAfterChange || onAfterChange;
        if (!curProj?.dirPath || menuCreateBusy || !rpcReady()) return;
        const type = findOne(form, '[data-ag-wt-create-type]')?.value || 'feat';
        const slug = lowerText(findOne(form, '[data-ag-wt-create-slug]')?.value);
        if (!slug) { showProjectsFloatingNotice(L('请输入有效的分支名', 'Enter a branch slug')); return; }
        menuCreateBusy = true;
        renderTopbarWorktreeMenu(curCtx.anchorEl, curCtx);
        desktopRpc.git.worktree .create({ dirPath: curProj.dirPath, type, slug })
          .then((res) => {
            menuCreateBusy = false;
            if (rtState.disposed) return;
            if (!res || !res.ok) {
              showProjectsFloatingNotice(res?.detail || res?.error || L('创建工作树失败', 'Failed to create worktree'));
              refreshOpenMenu();
              return;
            }
            menuCreateOpen = false;
            showProjectsFloatingNotice(L(`已创建 ${res.branch}`, `Created ${res.branch}`));
            warmRepoWorktrees(curProj.dirPath, { includeStats: true, force: true });
            if (curConvId && res.worktreePath) { bindConvToWorktree(curProj.dirPath, curConvId, res.worktreePath, curOnAfter); } else {
              curOnAfter?.();
              refreshOpenMenu();
            }
          })
          .catch(() => {
            menuCreateBusy = false;
            if (!rtState.disposed && menuOpen && activeMenuContext) {
              refreshOpenMenu();
            }
          });
      });
      bindEvent(menu, 'click', (ev) => {
        if (nearest(ev.target, '[data-ag-wt-push-toggle], .ag-wt-push-row, [data-ag-wt-create-type], [data-ag-wt-create-slug]')) {
          ev.stopPropagation();
          return;
        }
        const curCtx = activeMenuContext || opts, curProj = curCtx?.project || project;
        const curConvId = curCtx?.curCid ?? curCid, curOnAfter = curCtx?.onAfterChange || onAfterChange;
        const curDisplay = resolveConvWorktreeDisplay(curProj.dirPath, curConvId);
        if (consumeAction(ev, '[data-ag-wt-verify-refresh]')) {
          if (curDisplay.isWorktree) {
            warmVerifyLandStatus(curProj.dirPath, curDisplay.worktreePath, curConvId, { force: true });
          }
          return;
        }
        if (consumeAction(ev, '[data-ag-wt-review]')) {
          closeTopbarWorktreeMenu();
          dispatchWindowCustomEvent(EVENT_OPEN_REVIEW_POPOVER, {
            cid: curConvId || '', cwd: curDisplay.worktreePath || curProj.dirPath || '',
          });
          return;
        }
        if (consumeAction(ev, '[data-ag-wt-pr-summary]')) {
          if (!rpcReady()) return;
          desktopRpc.git.receipt
            .export(
              {
                dirPath: curProj.dirPath, repoRoot: curDisplay.verifyStatus?.repoRoot || curProj.dirPath,
                worktreePath: curDisplay.worktreePath, cid: curConvId || '', lang: L('zh', 'en'),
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
        if (consumeAction(ev, '[data-ag-wt-land]')) {
          const st = curDisplay.verifyStatus;
          if (landBusy || !st?.ok || !st.canLand || !rpcReady()) return;
          landBusy = true;
          renderTopbarWorktreeMenu(curCtx.anchorEl, curCtx);
          const wantedPush = Boolean(pushOriginPref);
          desktopRpc.git.receipt
            .land(
              {
                repoRoot: st.repoRoot || curProj.dirPath, dirPath: curProj.dirPath,
                worktreePath: curDisplay.worktreePath, branch: st.branch || curDisplay.branch,
                cid: curConvId || '', mode: st.recommendedMode === 'squash' ? 'squash' : 'merge',
                expectedHeadSha: st.headSha || '', deleteBranch: true, removeWorktree: true,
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
                  dirPath: curProj.dirPath, repoRoot: st.repoRoot || curProj.dirPath,
                  worktreePath: curDisplay.worktreePath, cid: curConvId || '', status: null, landed: res,
                });
                closeWorktreeMenu();
                invalidateOverviewSnapshotCache();
                warmConvWorktreeMap(true);
                warmRepoWorktrees(curProj.dirPath, { includeStats: true, force: true });
                notifyWorktreeChanged();
                curOnAfter?.();
                const sha = res.landedShortSha || '', base = res.baseBranch || st.baseBranch || 'main';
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
                refreshOpenMenu();
              }
            });
          return;
        }
        if (consumeAction(ev, '[data-ag-wt-auto]')) {
          bindConvToWorktree(curProj.dirPath, curConvId, '', curOnAfter);
          return;
        }
        const finderBtn = consumeAction(ev, '[data-ag-wt-finder]');
        if (finderBtn) {
          const targetPath = readAttr(finderBtn, 'data-ag-wt-finder') || '';
          closeWorktreeMenu();
          if (targetPath && rpcReady()) {
            desktopRpc.host.file.reveal({ dirPath: curProj.dirPath, targetPath, openFolder: true }, { timeoutMs: 5000 });
          }
          return;
        }
        const copyBtn = consumeAction(ev, '[data-ag-wt-copy]');
        if (copyBtn) {
          const targetPath = readAttr(copyBtn, 'data-ag-wt-copy') || '';
          closeWorktreeMenu();
          if (targetPath && navigator.clipboard?.writeText) {
            navigator.clipboard.writeText(targetPath).then(
              () => showProjectsFloatingNotice(L('已复制工作树路径', 'Worktree path copied')), () => {}
            );
          }
          return;
        }
        const pickBtn = consumeAction(ev, '[data-ag-wt-bind]');
        if (pickBtn) {
          const targetPath = readAttr(pickBtn, 'data-ag-wt-bind') || '';
          if (targetPath && curConvId) { bindConvToWorktree(curProj.dirPath, curConvId, targetPath, curOnAfter); }
          return;
        }
        const removeBtn = consumeAction(ev, '[data-ag-wt-remove]');
        if (removeBtn) {
          menuConfirmRemovePath = readAttr(removeBtn, 'data-ag-wt-remove') || '';
          renderTopbarWorktreeMenu(curCtx.anchorEl, curCtx);
          return;
        }
        if (consumeAction(ev, '[data-ag-wt-remove-cancel]')) {
          menuConfirmRemovePath = '';
          renderTopbarWorktreeMenu(curCtx.anchorEl, curCtx);
          return;
        }
        const removeConfirmBtn = consumeAction(ev, '[data-ag-wt-remove-confirm]');
        if (removeConfirmBtn) {
          const targetPath = readAttr(removeConfirmBtn, 'data-ag-wt-remove-confirm') || '';
          if (!targetPath || menuRemoveBusyPath || !rpcReady()) return;
          menuRemoveBusyPath = targetPath;
          renderTopbarWorktreeMenu(curCtx.anchorEl, curCtx);
          desktopRpc.git.worktree
            .remove(
              { dirPath: curProj.dirPath, worktreePath: targetPath, deleteBranch: true }, { timeoutMs: 10000 }
            )
            .then((res) => {
              menuRemoveBusyPath = '';
              menuConfirmRemovePath = '';
              if (rtState.disposed) return;
              if (!res || !res.ok) {
                showProjectsFloatingNotice(res?.detail || res?.error || L('移除工作树失败（可能存在未提交修改）', 'Failed to remove worktree'));
                refreshOpenMenu();
                return;
              }
              clearVerifyCacheForRepo(curProj.dirPath, targetPath);
              invalidateOverviewSnapshotCache();
              warmConvWorktreeMap(true);
              warmRepoWorktrees(curProj.dirPath, { includeStats: true, force: true });
              notifyWorktreeChanged();
              curOnAfter?.();
              showProjectsFloatingNotice(L(`已移除 ${res.branch || '工作树'}`, `Removed ${res.branch || 'worktree'}`));
              refreshOpenMenu();
            })
            .catch(() => {
              menuRemoveBusyPath = '';
              menuConfirmRemovePath = '';
              if (!rtState.disposed && menuOpen && activeMenuContext) {
                refreshOpenMenu();
              }
            });
          return;
        }
        if (consumeAction(ev, '[data-ag-wt-create-toggle]')) {
          menuCreateOpen = true;
          menuConfirmRemovePath = '';
          renderTopbarWorktreeMenu(curCtx.anchorEl, curCtx);
          findOne(menu, '[data-ag-wt-create-slug]')?.focus?.();
          return;
        }
        if (consumeAction(ev, '[data-ag-wt-create-cancel]')) {
          menuCreateOpen = false;
          renderTopbarWorktreeMenu(curCtx.anchorEl, curCtx);
        }
      });
      appendNode(document.body, menu);
    }
    const doc = menu.ownerDocument || document;
    const autoBtnNode =
      curCid && display.source === 'manual'
        ? actionButton(h, { doc, className: 'ag-wt-auto-btn', 'data-ag-wt-auto': 'true', title: L('恢复按工具调用自动追踪', 'Restore automatic hook tracking') }, L('自动追踪', 'Auto'))
        : null;
    const nowMs = Date.now();
    const rowNodes = worktrees.length
      ? worktrees.map((wt) => {
          const wtPath = wt.realPath || wt.path, isCur = normPathKey(wtPath) === activeNorm;
          const branchLabel = wt.branch || (wt.detached ? 'HEAD' : 'detached');
          const dirtyCount = Number(wt.git?.changedFiles || 0);
          const boundCount = isArray(wt.boundCids) ? wt.boundCids.length : 0;
          const hasRecentBound = isArray(wt.boundCids) && wt.boundCids.some((b) => b.updatedAt > 0 && nowMs - b.updatedAt <= 600000);
          const canRemove = !wt.isMain && !wt.locked && !hasRecentBound;
          const isConfirming = Boolean(menuConfirmRemovePath && normPathKey(menuConfirmRemovePath) === normPathKey(wtPath));
          const isRemoving = Boolean(menuRemoveBusyPath && normPathKey(menuRemoveBusyPath) === normPathKey(wtPath));
          const metaParts = [formatShortHomePath(wtPath)];
          if (wt.isProtected) metaParts.push(L('受保护主干', 'protected'));
          if (dirtyCount > 0) metaParts.push(L(`${dirtyCount} 修改`, `${dirtyCount} dirty`));
          if (wt.ahead > 0) metaParts.push(`↑${wt.ahead}`);
          if (boundCount > 0) metaParts.push(L(`${boundCount} 对话`, `${boundCount} chat${boundCount > 1 ? 's' : ''}`));
          const revealLbl = L(`在${FILE_MANAGER_ZH}中打开`, `Reveal in ${FILE_MANAGER_EN}`);
          const removeNodes = !canRemove
            ? []
            : isConfirming
              ? [
                  actionButton(h, { doc, className: 'ag-wt-del-confirm', 'data-ag-wt-remove-confirm': wtPath, disabled: isRemoving, title: L('确认移除此工作树', 'Confirm remove worktree') }, isRemoving ? '…' : L('确认删', 'Confirm')),
                  actionButton(h, { doc, className: 'ag-wt-act', 'data-ag-wt-remove-cancel': 'true', title: L('取消', 'Cancel'), 'aria-label': L('取消', 'Cancel') }, '×'),
                ]
              : [actionButton(h, { doc, className: 'ag-wt-act ag-wt-del', 'data-ag-wt-remove': wtPath, title: L('移除工作树', 'Remove worktree'), 'aria-label': L('移除工作树', 'Remove worktree') }, '×')];
          return h(
            'div',
            { doc, className: 'ag-wt-row', 'data-current': isCur ? 'true' : 'false', 'data-protected': wt.isProtected ? 'true' : 'false' },
            actionButton(h, { doc, className: 'ag-wt-main', 'data-ag-wt-bind': wtPath, role: 'menuitem', disabled: !curCid },
              classSpan(h, 'ag-wt-ico', doc, iconWtBranch(doc)),
              classSpan(h, 'ag-wt-info', doc, classSpan(h, 'ag-wt-branch', doc, branchLabel), classSpan(h, 'ag-wt-meta', doc, metaParts.join(' · '))),
              isCur && classSpan(h, 'ag-wt-check', doc, iconWtCheck(doc))
            ),
            actionButton(h, { doc, className: 'ag-wt-act', 'data-ag-wt-finder': wtPath, title: revealLbl, 'aria-label': revealLbl }, iconWtFinder(doc)),
            actionButton(h, { doc, className: 'ag-wt-act', 'data-ag-wt-copy': wtPath, title: L('复制路径', 'Copy path'), 'aria-label': L('复制路径', 'Copy path') }, iconWtCopy(doc)),
            ...removeNodes
          );
        })
      : [classDiv(h, 'ag-wt-empty', doc, L('正在读取 Git Worktrees…', 'Loading Git worktrees…'))];
    const collisionBannerNode = display.collisionCids.length
      ? classDiv(h, 'ag-wt-warn', doc, L('提示：另一场近期对话也在操作同一 worktree', 'Advisory: another active conversation shares this worktree'))
      : null;

    const formatVerifyReason = (code) => {
      const map = {
        dirty_worktree: L('工作区有未提交修改', 'Uncommitted changes in worktree'),
        worktree_dirty: L('工作区有未提交修改', 'Uncommitted changes in worktree'),
        main_worktree_dirty: L('主工作区有未提交修改', 'Uncommitted changes in main worktree'),
        stale_tests: L('测试后存在新修改', 'Edited after last tests'), failed_tests: L('最近测试未通过', 'Last test run failed'),
        anticheat_violation: L('测试完整性拦截', 'Test anti-cheat blocked'),
        behind_base: L('落后基准分支，需先同步', 'Behind base branch'),
        protected_branch: L('受保护分支禁止直接合入', 'Protected branch'),
        not_linked_worktree: L('非独立 Worktree 无法直接合入', 'Not a linked worktree'),
        main_worktree_not_landable: L('主工作区无需合入', 'Main worktree'),
        zero_ahead_commits: L('无领先提交可合入', 'No commits ahead to land'),
        nothing_to_land: L('暂无领先提交可合入', 'No commits ahead to land'),
        same_branch: L('当前分支与目标基准相同', 'Same branch as base'), detached_head: L('当前处于游离 HEAD 状态', 'Detached HEAD'),
        main_detached_head: L('主仓处于游离 HEAD 状态', 'Main repo in detached HEAD'),
        git_status_failed: L('工作区 Git 状态检查失败', 'Git status check failed'),
        main_git_status_failed: L('主工作区 Git 状态检查失败', 'Main git status check failed'),
      };
      return map[code] || code;
    };
    const verifyLandNodes = [];
    if (display.isWorktree) {
      const st = display.verifyStatus, baseName = st?.baseBranch || 'main';
      const cols = display.verifyCollisions || [];
      const hasConflict = cols.some((c) => c.hasMergeConflict);
      let badgeState = 'loading', badgeLabel = L('检测中…', 'Checking…');
      if (st?.ok) {
        if (hasConflict) { badgeState = 'collision'; badgeLabel = L('冲突拦截', 'Conflict'); } else if (display.verifyCollisionScanFailed) { badgeState = 'blocked'; badgeLabel = L('检查失败', 'Scan failed'); } else if (st.canLand && cols.length === 0) { badgeState = 'ready'; badgeLabel = L('可合入', 'Ready'); } else if (st.canLand && cols.length > 0) { badgeState = 'collision'; badgeLabel = L('重叠提醒', 'Overlap'); } else { badgeState = 'blocked'; badgeLabel = L('需处理', 'Blocked'); }
      }
      const bodyNodes = [];
      if (!st?.ok) {
        bodyNodes.push(classDiv(h, 'ag-wt-v-loading', doc, L('正在读取验证回执与碰撞雷达…', 'Loading verification receipt & collision radar…')));
      } else {
        const diffMeta = `+${st.added}/-${st.deleted} (${st.filesChanged}${L(' 文件', 'f')})`;
        const dirtyMeta = st.dirtyCount > 0 ? L(`${st.dirtyCount} 未提交`, `${st.dirtyCount} dirty`) : L('工作区干净', 'Clean');
        const aheadMeta = st.ahead > 0 ? `↑${st.ahead}` : '';
        const behindMeta = st.behind > 0 ? L(`落后 ${st.behind}`, `-${st.behind} behind`) : '';
        const testLabels = {
          passed: L('测试通过', 'Tests passed'), stale: L('测后有新改', 'Tests stale'),
          unverified_after_edit: L('测后有新改', 'Edited after tests'), failed: L('测试失败', 'Tests failed'),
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
              classDiv(h, 'ag-wt-radar-title', doc, L('跨 Worktree 碰撞雷达', 'Cross-Worktree Collision Radar')),
              cols.slice(0, 3).map((c) => {
                const tag = c.hasMergeConflict ? L('合并冲突', 'conflict') : L(`${c.files?.length || 0} 重叠`, `${c.files?.length || 0} shared`);
                const filesPreview = isArray(c.files) && c.files.length ? `: ${c.files.slice(0, 3).join(', ')}${c.files.length > 3 ? '…' : ''}` : '';
                return classDiv(h, 'ag-wt-radar-item', doc, `${c.otherBranch} (${tag})${filesPreview}`);
              })
            )
          : display.verifyCollisionScanFailed
            ? h(
                'div',
                { doc, className: 'ag-wt-radar', 'data-conflict': 'true', 'data-scan-failed': 'true' },
                classDiv(h, 'ag-wt-radar-title', doc, L('跨 Worktree 碰撞雷达', 'Cross-Worktree Collision Radar')),
                classDiv(h, 'ag-wt-radar-item', doc, L('碰撞检查失败：无法确认其他工作树是否存在冲突，请点击刷新重试', 'Collision check failed: could not verify sibling worktrees. Refresh to retry.'))
              )
            : classDiv(h, 'ag-wt-radar-clear', doc, L('碰撞雷达：无其他 worktree 重叠改动', 'Collision Radar: clear'));

        const landLabel = landBusy
          ? L('合入中…', 'Landing…')
          : pushOriginPref
            ? L(`合入 ${baseName} + push 并清理`, `Land → ${baseName} + Push`)
            : L(`合入 ${baseName} 并清理`, `Land → ${baseName}`);
        bodyNodes.push(
          classDiv(h, 'ag-wt-v-meta', doc, [diffMeta, aheadMeta, behindMeta].filter(Boolean).join(' · ')),
          classDiv(h, 'ag-wt-v-checks', doc, checkChips), radarNode,
          !st.canLand && isArray(st.blockReasons) && st.blockReasons.length && classDiv(h, 'ag-wt-v-reasons', doc, st.blockReasons.map(formatVerifyReason).join(' · ')),
          h('label', { doc, className: 'ag-wt-push-row' }, h('input', { doc, type: 'checkbox', 'data-ag-wt-push-toggle': 'true', checked: pushOriginPref }), h('span', { doc }, L('合入后同步 push origin', 'Also push origin after landing'))),
          classDiv(h, 'ag-wt-land-actions', doc,
            actionButton(h, { doc, className: 'ag-wt-land-btn', 'data-ag-wt-land': 'true', disabled: !st.canLand || landBusy }, landLabel),
            actionButton(h, { doc, className: 'ag-wt-pr-btn', 'data-ag-wt-review': 'true', title: L('跨模型代码审查', 'Cross-model review') }, L('跨模型 Review', 'Review')),
            actionButton(h, { doc, className: 'ag-wt-pr-btn', 'data-ag-wt-pr-summary': 'true', title: L('复制 Markdown PR 摘要', 'Copy Markdown PR summary') }, L('复制 PR 摘要', 'Copy PR Summary'))
          )
        );
      }
      const refLbl = L('刷新验收状态', 'Refresh verification status');
      verifyLandNodes.push(
        h(
          'div', { doc, className: 'ag-wt-verify', 'data-state': badgeState },
          classDiv(h, 'ag-wt-v-hdr', doc,
            classSpan(h, 'ag-wt-v-title', doc, L(`验收与合入 · ${display.branch || 'wt'} → ${baseName}`, `Verify & Land · ${display.branch || 'wt'} → ${baseName}`)),
            classSpan(h, 'ag-wt-v-hdr-right', doc,
              h('span', { doc, className: 'ag-wt-v-badge', 'data-state': badgeState }, badgeLabel),
              actionButton(h, { doc, className: 'ag-wt-v-ref', 'data-ag-wt-verify-refresh': 'true', title: refLbl, 'aria-label': refLbl }, iconWtRefresh(doc))
            )
          ),
          bodyNodes
        ),
        classDiv(h, UI_AG_CPB_MENU_SEP, doc)
      );
    }

    const footerNode = menuCreateOpen
      ? h(
          'form', { doc, className: 'ag-wt-create-form', 'data-ag-wt-create-form': 'true' },
          h(
            'select',
            { doc, className: 'ag-wt-create-type', 'data-ag-wt-create-type': 'true', 'aria-label': L('分支前缀', 'Branch type'), disabled: menuCreateBusy },
            ['feat', 'fix', 'perf', 'refactor', 'docs', 'chore'].map((t) => h('option', { doc, value: t }, `${t}/`))
          ),
          h('input', { doc, type: 'text', className: 'ag-wt-create-slug', 'data-ag-wt-create-slug': 'true', placeholder: L('分支名（如 auth-fix）', 'branch-slug'), maxlength: '48', disabled: menuCreateBusy }),
          h('button', { doc, type: 'submit', className: 'ag-wt-create-submit', disabled: menuCreateBusy }, menuCreateBusy ? L('创建中…', 'Creating…') : L('创建', 'Create')),
          actionButton(h, { doc, className: 'ag-wt-create-cancel', 'data-ag-wt-create-cancel': 'true', disabled: menuCreateBusy }, L('取消', 'Cancel'))
        )
      : actionButton(h, { doc, className: 'ag-cpb-menu-footer ag-wt-create-toggle', 'data-ag-wt-create-toggle': 'true' }, L('+ 新建工作树…', '+ New worktree…'));

    setChildren(
      menu,
      classDiv(h, 'ag-wt-hdr', doc, h('span', { doc }, L('切换工作树 (Worktree)', 'Worktrees')), autoBtnNode),
      collisionBannerNode, verifyLandNodes, classDiv(h, 'ag-wt-list', doc, rowNodes),
      classDiv(h, UI_AG_CPB_MENU_SEP, doc), footerNode
    );
    const r = rectOf(liveAnchor) || null;
    const hasValidRect = Boolean(r && (r.width > 0 || r.height > 0 || r.left > 0 || r.top > 0));
    if (hasValidRect) {
      const vw = window.innerWidth || 1200, menuW = Math.max(menu.offsetWidth || 0, 340);
      const left = Math.round(Math.min(Math.max(8, r.left), Math.max(8, vw - menuW - 8)));
      const top = Math.max(38, Math.round(r.bottom + 6));
      lastMenuPos = { left, top };
    }
    const pos = lastMenuPos || { left: 8, top: 38 };
    menu.style.left = `${pos.left}px`;
    menu.style.top = `${pos.top}px`;
    if (!menuDocBound) {
      bindEvent(document, 'mousedown', onDocMouseDown, true);
      bindEvent(document, 'keydown', onDocKeyDown, true);
      bindEvent(window, 'resize', closeWorktreeMenu);
      menuDocBound = true;
    }
  }

  function openTopbarWorktreeMenu(anchorEl, opts) {
    if (!anchorEl || !opts?.project?.dirPath) return;
    if (menuOpen && !opts?.keepOpen) { closeWorktreeMenu(); return; }
    menuOpen = true;
    activeMenuContext = { anchorEl, ...opts };
    renderTopbarWorktreeMenu(anchorEl, opts);
    warmRepoWorktrees(opts.project.dirPath, { includeStats: true, force: true });
    const display = resolveConvWorktreeDisplay(opts.project.dirPath, opts.curCid);
    if (display.isWorktree) { warmVerifyLandStatus(opts.project.dirPath, display.worktreePath, opts.curCid, { force: true }); }
  }

  function teardown() {
    closeWorktreeMenu();
    if (verifyEventBound && hasWindow() && isCallable(window.removeEventListener)) {
      unbindEvent(window, EVENT_VERIFY_LAND_STATUS, onExternalVerifyLandStatus);
      verifyEventBound = false;
    }
    verifyLandCache.clear();
    verifyLandInFlight.clear();
    pushOriginPref = false;
    landBusy = false;
    pState.repoWorktreesBusyKeys?.clear?.();
    convWorktreeMapPromise = null;
    pState.convWorktreeMapInFlight = false;
  }

  return {
    loadConvWorktreeMap, warmConvWorktreeMap, warmRepoWorktrees, getConversationBranchBadge, resolveConvWorktreeDisplay,
    openTopbarWorktreeMenu, closeWorktreeMenu, teardown,
  };
}
