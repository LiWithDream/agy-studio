/** Overview panel with live workspace, context, quota and connector data. */
import {
  consumeAction, appendNode, bindEvent, dropAttr, elementById, findOne, hasAttr, nearest, newElement, pageElement,
  pageElements, readAttr, stopEvent, unbindEvent, writeAttr, actionButton, classDiv, classSpan, setAttr,
  ATTR_AG_I18N_IGNORE, ATTR_ARIA_HIDDEN, ATTR_STATE, EVENT_OVERVIEW_RENDERED,
  SEL_BUTTON_MODEL_SELECTOR_TRIGGER, SEL_OVERVIEW_PANEL, UI_AG_CLAUDE_OV_SECTIONS, UI_AG_OV_QUICK_BAR,
  UI_AG_OV_CARD, UI_AG_OV_CARD_BODY, UI_AG_OV_CARD_HDR, UI_AG_OV_HDR_TOGGLE, UI_AG_OV_MUTED_AG_OV_TABULAR,
  UI_AG_OV_SPINNING, setChildren, strokeSvg, renderIcon,
} from '../core/dom.mjs';
import { loadJson, saveJson, asList, asText, isArray, isCallable, isFiniteNumber, isString, lowerText, trimText, isRecord, summariesOf, summaryGet } from '../core/env.mjs';
import { rpcReady } from '../core/ui-helpers.mjs';
import { isRemoteCascadeId, toSafeTokenCount } from '../../studio/shared/context-limit.mjs';
import { createOverviewQuickBar } from './overview-quick-bar.mjs';
import { patchQuotaCardInPlace } from './overview-quota-patch.mjs';
import { contextMessage, quotaLabels, sortBuckets } from './quota-popover.mjs';
import { desktopRpc } from '../../studio/shared/rpc-client.mjs';
import { createDomKit } from '../../studio/shared/dom-kit.mjs';

const ATTR_AG_OV_ENHANCED = 'data-ag-ov-enhanced';
const ATTR_AG_OV_NATIVE_ARTIFACT = 'data-ag-ov-native-artifact';
const ATTR_AG_OV_NATIVE_TAIL = 'data-ag-ov-native-tail', ATTR_AG_OV_SHORTCUTS = 'data-ag-ov-shortcuts';
const ATTR_RENDER_SIG = 'data-render-sig', KEY_REVEAL_PATH = 'reveal-path';
const UI_AG_OV_EMPTY_INLINE = 'ag-ov-empty-inline', UI_AG_OV_INV_ITEMS = 'ag-ov-inv-items';
const UI_AG_OV_INV_LINK = 'ag-ov-inv-link', UI_AG_OV_MUTED = 'ag-ov-muted';
const UI_AG_OV_ROW_LEFT = 'ag-ov-row-left';

export function createOverviewPanelModule(rt, metricsQuota) {
  const { FEAT, L, FILE_MANAGER_EN, state: rtState, frame, later, cancelLater, setLeafText } = rt;
  const {
    SVG_COMPACT_ICON, SVG_COMPACT_DONE, detectCompactStatus, triggerConversationCompact, fmtCompactTokens,
    getActiveCascadeId, isPaneCurrentlyRunning, extractCompactLabels, discoverQuotaService, isOverviewPanelVisible,
    scheduleAutoQuotaRefresh, fetchQuotaSummary, formatResetLabel, localizeGroupShortName, detectDefaultGroupIndex,
    getQuotaDisplayMode,
  } = metricsQuota;

  const resolveProjectsStoreAndBindings = (...args) => rt.projects?.resolveProjectsStoreAndBindings?.(...args) || {};
  const collectNativeProjects = (...args) => rt.projects?.collectNativeProjects?.(...args) || [];
  const decodeFileUriToPath = (...args) => rt.projects?.decodeFileUriToPath?.(...args) || '';
  const formatShortHomePath = (...args) => rt.projects?.formatShortHomePath?.(...args) || '';
  const showProjectsFloatingNotice = (...args) => rt.projects?.showProjectsFloatingNotice?.(...args);
  const openProjectsView = (...args) => rt.projects?.openProjectsView?.(...args);

  const quickBar = createOverviewQuickBar(rt, {
    getActiveCascadeId, resolveActiveOverviewWorkspace, showNotice: showProjectsFloatingNotice,
    openProjectDocModal: (...args) => rt.projects?.openProjectDocModal?.(...args),
    openCurationChatInProject: (...args) => rt.projects?.openCurationChatInProject?.(...args),
  });

  const OV_COLLAPSE_STORAGE_KEY = 'ag_claude_ov_collapse_v2';
  const OV_DEFAULT_OPEN = {
    environment: true, context: true, quota: true, otherPools: true, connectors: false,
    invSkills: false, invAgents: false, connectorsExtra: false,
  };
  const persisted = loadJson(OV_COLLAPSE_STORAGE_KEY);
  const ovCollapseState = { ...OV_DEFAULT_OPEN, ...(isRecord(persisted) ? persisted : {}) };
  const persistOvCollapseState = () => saveJson(OV_COLLAPSE_STORAGE_KEY, ovCollapseState);
  const ovSnapshotCache = new Map(); // dirKey -> { ts, data }
  const ovSnapshotInFlight = new Map(); // dirKey -> Promise
  let ovLastQuotaAutoTryTs = 0, ovQuotaSpinTimer = 0, ovRefreshSpinUntil = 0;
  let ovMinuteTickerId = null, ovWorkspaceMemo = { ts: 0, key: '', value: null };
  let ovCompactMemo = { ts: 0, key: '', status: 'idle' }, lastCardSigs = null, lastOverviewSectionsEl = null;

  function invalidateOverviewSnapshotCache() {
    ovSnapshotCache.clear();
    ovWorkspaceMemo = { ts: 0, key: '', value: null };
    lastCardSigs = null;
    lastOverviewSectionsEl = null;
    if (!rtState.disposed && FEAT.overviewPanel) {
      const sec = elementById(UI_AG_CLAUDE_OV_SECTIONS);
      if (sec) dropAttr(sec, ATTR_RENDER_SIG);
      renderOverviewPanel(true);
    }
  }

  function fmtOvTokens(n) {
    const v = Number(n) || 0;
    if (!isFiniteNumber(v) || v <= 0) return '0';
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
    if (v >= 1000) return fmtCompactTokens(v);
    return String(Math.round(v));
  }

  function ovQuotaUsedColor(usedPct, groupOrName = '') {
    if (usedPct >= 90) return '#DC2626';
    if (usedPct >= 75) return '#D97706';
    const g = isRecord(groupOrName) ? groupOrName : null;
    const dn = String(g ? g.displayName : groupOrName || '').trim();
    if (g?.source === 'codex' || /^gpt\b|\bcodex\b/i.test(dn)) { return '#10A37F'; }
    if (/claude|opus|sonnet/i.test(dn)) { return 'var(--ag-ov-claude, #D97757)'; }
    return 'var(--ag-ov-blue, #2F75C3)';
  }

  function isCoreQuotaPool(groupOrName) {
    const g = isRecord(groupOrName) ? groupOrName : null;
    if (g?.source === 'codex') return true;
    const dn = String(g ? g.displayName : groupOrName || '').trim();
    return ( /^gemini(?:\s+models?)?$/i.test(dn) || /claude|opus|sonnet/i.test(dn) || /^gpt(?:\s*\(|$)|\bcodex\b/i.test(dn) );
  }

  function localizeQuotaWindowTag(rawWin, fallbackName = '') {
    const win = lowerText(rawWin);
    if (win === '5h') return L('5 小时', '5h');
    if (win === 'weekly') return L('每周', 'Weekly');
    if (win === 'daily') return L('每日', 'Daily');
    return fallbackName || L('配额', 'Quota');
  }

  function readOverviewModelLabel() {
    const inputBox = elementById('antigravity.agentSidePanelInputBox');
    const trigger = inputBox && findOne(inputBox, SEL_BUTTON_MODEL_SELECTOR_TRIGGER);
    return ((trigger ? trigger.textContent : '') || '').trim();
  }

  function computeWindowElapsedPct(bucket, usedPct) {
    const win = lowerText(bucket?.window);
    if (win === '5h' && usedPct === 0 && !bucket?.description) return null;
    const secStr = bucket?.resetTime && bucket.resetTime.seconds !== undefined ? String(bucket.resetTime.seconds) : '';
    const resetSec = secStr ? Number(secStr) : 0;
    if (!resetSec || Number.isNaN(resetSec)) return null;
    const totalSec = win === '5h' ? 5 * 3600 : win === 'daily' ? 86400 : win === 'weekly' ? 7 * 86400 : 0;
    if (!totalSec) return null;
    const nowSec = Math.floor(Date.now() / 1000);
    const remSec = Math.max(0, Math.min(totalSec, resetSec - nowSec));
    const elapsedFrac = Math.max(0, Math.min(1, 1 - remSec / totalSec));
    return Math.round(elapsedFrac * 100);
  }

  function resolveActiveOverviewWorkspace(force = false) {
    const curCid = getActiveCascadeId(), locSearch = asText(window.location.search);
    const memoKey = `${curCid}|${locSearch}`, now = Date.now();
    if (!force && ovWorkspaceMemo.value && ovWorkspaceMemo.key === memoKey && now - ovWorkspaceMemo.ts < 400) {
      return ovWorkspaceMemo.value;
    }
    let urlPid = '';
    try { urlPid = new URLSearchParams(locSearch).get('project') || ''; } catch {}
    const { store } = resolveProjectsStoreAndBindings();
    const state = isCallable(store?.getState) ? store.getState() : null;
    const summaries = summariesOf(state), sum = summaryGet(summaries, curCid);
    if (/^rc~/i.test(curCid)) return { cid: curCid, dirPath: '', project: null, state, summaries };
    const projects = isCallable(collectNativeProjects) ? collectNativeProjects({ includeConversations: false }) : [];
    const norm = (p) => asText(p).replace(/\/+$/, '').toLowerCase();
    const pid = (sum && (sum.projectId || (sum.trajectoryMetadata && sum.trajectoryMetadata.projectId))) || urlPid || '';
    let wsDir = '';
    let matchedProj = pid ? projects.find((p) => p.id === pid) : null;
    if (sum && !matchedProj?.isRemoteHost) {
      const wsList = (sum.workspaces || []).concat(sum.trajectoryMetadata?.workspaces || []);
      for (const ws of wsList) {
        const rawUri = ws && (ws.workspaceFolderAbsoluteUri || ws.uri || ws);
        if (isString(rawUri) && rawUri.trim()) {
          const decoded = decodeFileUriToPath(rawUri).replace(/\/+$/, '');
          if (decoded) { wsDir = decoded; break; }
        }
      }
    }
    if (!matchedProj && wsDir) { matchedProj = projects.find((p) => norm(p.dirPath) === norm(wsDir)) || null; }
    const dirPath = (matchedProj && matchedProj.dirPath) || wsDir || '';
    const project = matchedProj || (dirPath ? { id: '', name: dirPath.split(/[\\/]/).filter(Boolean).pop() || dirPath, dirPath } : null);
    const result = { cid: curCid, dirPath, project, state, summaries };
    ovWorkspaceMemo = { ts: now, key: memoKey, value: result };
    return result;
  }

  function getOverviewCompactStatus(curCid, force = false) {
    const key = `${curCid}|${rtState.manualCompactPending.cascadeId}:${rtState.manualCompactPending.startedAt}`;
    const now = Date.now();
    if (!force && ovCompactMemo.key === key && now - ovCompactMemo.ts < 350) { return ovCompactMemo.status; }
    const status = detectCompactStatus(curCid);
    ovCompactMemo = { ts: now, key, status };
    return status;
  }

  function getSnapshotCacheKey(dirPath, cid = '') { return `${trimText(dirPath) || '__global__'}::${trimText(cid)}`; }

  function resolveEffectiveOverviewDir(ws) {
    const snap = ovSnapshotCache.get(getSnapshotCacheKey(ws?.dirPath, ws?.cid))?.data || null;
    return (snap?.workspace?.worktreePath) || (ws && ws.dirPath) || '';
  }

  function ensureOverviewSnapshot(dirPath, cid = '', force = false) {
    if (!rpcReady()) return null;
    const key = getSnapshotCacheKey(dirPath, cid), now = Date.now(), cached = ovSnapshotCache.get(key);
    if (!force && cached && now - cached.ts < 15000) return cached.data;
    if (!ovSnapshotInFlight.has(key)) {
      const p = desktopRpc.studio.overview .get({ dirPath: dirPath || '', cid: cid || '', force: Boolean(force) })
        .then((res) => {
          if (rtState.disposed || !res || !res.ok) return;
          ovSnapshotCache.set(key, { ts: Date.now(), data: res });
          if (FEAT.overviewPanel) renderOverviewPanel(false);
        })
        .finally(() => { ovSnapshotInFlight.delete(key); });
      ovSnapshotInFlight.set(key, p);
    }
    return cached ? cached.data : null;
  }

  function buildOvChevronSvg(isOpen, doc) {
    return strokeSvg(
      12, ['M6 4l4 4-4 4'],
      { class: 'ag-ov-chev', 'data-open': isOpen ? 'true' : 'false', 'stroke-width': '1.8' },
      '0 0 16 16', doc
    );
  }

  function onOverviewSectionsClick(e) {
    if (rtState.disposed || !FEAT.overviewPanel) return;
    const collapseBtn = consumeAction(e, '[data-ag-ov-collapse]');
    if (collapseBtn) {
      const key = readAttr(collapseBtn, 'data-ag-ov-collapse');
      if (key) {
        ovCollapseState[key] = !ovCollapseState[key];
        persistOvCollapseState();
        renderOverviewPanel(true);
      }
      return;
    }
    const actionEl = nearest(e.target, '[data-ag-ov-action]');
    if (!actionEl) return;
    stopEvent(e);
    const action = readAttr(actionEl, 'data-ag-ov-action'), ws = resolveActiveOverviewWorkspace(true);
    if (action === 'open-project') { if (ws.project && ws.project.id && FEAT.projects) { openProjectsView(ws.project.id); } } else if (action === 'finder') {
      const effectiveDir = resolveEffectiveOverviewDir(ws);
      if (effectiveDir && rpcReady()) {
        desktopRpc.host.file.reveal(
          { targetPath: effectiveDir, dirPath: ws.dirPath || effectiveDir, openFolder: true },
          { timeoutMs: 5000 }
        );
      }
    } else if (action === 'copy-path') {
      const effectiveDir = resolveEffectiveOverviewDir(ws);
      if (effectiveDir && navigator.clipboard && isCallable(navigator.clipboard.writeText)) {
        navigator.clipboard.writeText(effectiveDir).then(
          () => showProjectsFloatingNotice(L('已复制工作区路径', 'Workspace path copied')), () => {}
        );
      }
    } else if (action === 'compact') {
      if (!actionEl.disabled) { ovCompactMemo = { ts: 0, key: '', status: 'idle' }; triggerConversationCompact(); }
    } else if (action === 'refresh-quota') {
      quickBar.refreshMemory(true);
      ovRefreshSpinUntil = Date.now() + 600;
      const icon = findOne(actionEl, 'svg');
      if (icon) {
        if (icon.classList.contains(UI_AG_OV_SPINNING)) {
          icon.classList.remove(UI_AG_OV_SPINNING);
          const restartSpin = () => {
            if (!rtState.disposed && icon.isConnected && ovRefreshSpinUntil > Date.now()) {
              icon.classList.add(UI_AG_OV_SPINNING);
            }
          };
          if (isCallable(frame)) frame(restartSpin);
          else if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restartSpin);
          else icon.classList.add(UI_AG_OV_SPINNING);
        } else { icon.classList.add(UI_AG_OV_SPINNING); }
      }
      cancelLater(ovQuotaSpinTimer);
      ovQuotaSpinTimer = later(() => {
        ovQuotaSpinTimer = 0;
        ovRefreshSpinUntil = 0;
        const curIcon = pageElement('#ag-claude-ov-sections [data-ag-ov-action="refresh-quota"] svg');
        if (curIcon) curIcon.classList.remove(UI_AG_OV_SPINNING);
      }, 620);
      discoverQuotaService(true);
      fetchQuotaSummary(true);
    } else if (action === KEY_REVEAL_PATH) {
      const targetPath = readAttr(actionEl, 'data-path') || '';
      if (targetPath && rpcReady()) {
        const effectiveDir = resolveEffectiveOverviewDir(ws);
        desktopRpc.host.file.reveal({ targetPath, dirPath: ws.dirPath || effectiveDir || '' }, { timeoutMs: 5000 });
      }
    } else if (action === 'open-plugins') {
      const pluginsBtn = pageElement('button[data-testid="overview-panel-row-plugins"]');
      if (pluginsBtn) pluginsBtn.click();
    } else if (action === 'open-skills-dir') { if (rpcReady()) { desktopRpc.host.skills.open(); } } else if (action === 'open-agents-dir') { if (rpcReady()) { desktopRpc.host.agents.open(); } } else if (action === 'toggle-connectors-more') {
      ovCollapseState.connectorsExtra = !ovCollapseState.connectorsExtra;
      persistOvCollapseState();
      renderOverviewPanel(true);
    }
  }

  let lastOvPaneCid = '';

  function renderOverviewPanel(force = false) {
    if (rtState.disposed || !FEAT.overviewPanel) return;
    const sectionsEl = elementById(UI_AG_CLAUDE_OV_SECTIONS);
    if (!sectionsEl) return;
    const ws = resolveActiveOverviewWorkspace(force), curCid = ws.cid;
    const snap = ensureOverviewSnapshot(ws.dirPath, curCid, false);
    const rawM = window.__ag_last_metrics;
    const stats = curCid && !isRemoteCascadeId(curCid) && rawM?.hasData && (!rawM.cascadeId || rawM.cascadeId === curCid)
      ? rawM.stats : null;
    const ctx = rtState.latestCtxState;
    const live = !stats && curCid && ctx.cascadeId === curCid && ctx.hasData ? ctx : null;
    const hasCtx = Boolean(stats || live);
    const breakdown = stats || (live?.hasLimit && live.limitTokens > 0 &&
      live.cacheReadTokens != null && live.inputTokens != null);
    const compactStatus = getOverviewCompactStatus(curCid, force);
    const paneRunning = isPaneCurrentlyRunning();
    if (curCid !== lastOvPaneCid) { lastOvPaneCid = curCid; rtState.wasOvPaneGenerating = paneRunning; } else if (rtState.wasOvPaneGenerating && !paneRunning) {
      scheduleAutoQuotaRefresh(500, 3000);
      rtState.wasOvPaneGenerating = paneRunning;
    } else { rtState.wasOvPaneGenerating = paneRunning; }
    const { preUsed, limitLabel, summaryLabel, summaryPct } = extractCompactLabels(rtState.latestCtxState, curCid);
    const groups = rtState.cachedQuotaGroups || [], curModelLabel = readOverviewModelLabel();
    const ovPrimaryIdx = groups.length > 0 ? detectDefaultGroupIndex(groups) : 0;
    const minuteBucket = Math.floor(Date.now() / 60000), langKey = FEAT.i18n ? 'zh' : 'en';
    const git = snap?.workspace?.git ? snap.workspace.git : null;
    const isWt = Boolean(snap?.workspace?.isWorktree);
    const effectiveDir = (snap?.workspace?.worktreePath) || ws.dirPath || '';
    const gitAdded = Number(git?.added) || 0, gitDeleted = Number(git?.deleted) || 0;
    const gitChangedFiles = Number(git?.changedFiles) || 0;
    const gitBranch = isString(git?.branch) ? git.branch : '';
    const dirName = ws.project?.name || (snap?.workspace?.name) || '';
    const envSig = [
      langKey, ovCollapseState.environment ? 1 : 0, FEAT.projects ? 1 : 0, FILE_MANAGER_EN || '',
      ws.dirPath || '', ws.project?.id || '', ws.project?.dirPath || '', dirName, effectiveDir, isWt ? 1 : 0, gitBranch, gitAdded, gitDeleted, gitChangedFiles,
    ].join('|');

    /* ---- Context derived live metrics ---- */
    const safeCtx = stats ? stats.ctx : live?.ctxTokens, safeLimit = stats ? stats.limit : live?.limitTokens;
    const cachedNum = toSafeTokenCount(stats ? stats.cached : live?.cacheReadTokens) || 0;
    const uncachedNum = toSafeTokenCount(stats ? stats.uncached : live?.inputTokens) || 0;
    const ctxNum = toSafeTokenCount(safeCtx) ?? cachedNum + uncachedNum;
    const limitTok = toSafeTokenCount(safeLimit) || 0;
    const rawPct = stats ? stats.pct : live?.pct;
    const derivedPct = isFiniteNumber(rawPct) && rawPct >= 0 ? rawPct
      : limitTok && toSafeTokenCount(safeCtx) !== null ? Math.round(ctxNum / limitTok * 100) : null;
    const pctNum = Math.min(100, derivedPct ?? 0);
    const safeLimitStr = stats?.limitStr || (limitTok ? fmtOvTokens(limitTok) : '—');
    const cacheText = value => isFiniteNumber(value) && value >= 0 ? value + '%' : '—';
    const lastCacheText = cacheText(stats?.lastCacheRate), sessionCacheText = cacheText(stats?.sessionCacheRate);
    const safeTurns = toSafeTokenCount(stats?.turns) || 0, safeCalls = toSafeTokenCount(stats?.calls) || 0;
    const safeSummaryPct = summaryPct ?? 0;
    const known = stats ? derivedPct !== null : live?.hasLimit;
    let topPctText = known ? pctNum + '% ' + L('已用', 'used') : '—';
    let topRatioText = stats ? fmtOvTokens(ctxNum) + ' / ' + safeLimitStr
      : known ? live.usedLabel + ' / ' + live.limitLabel : contextMessage(live, L);
    let topPctLevel = pctNum >= 90 ? 'crit' : pctNum >= 75 ? 'warn' : '';
    const remainNum = toSafeTokenCount(stats?.remain) ?? Math.max(0, limitTok - ctxNum);
    const shareDenom = Math.max(limitTok, ctxNum, cachedNum + uncachedNum, 1);
    let cachedBarW = breakdown ? Math.min(100, (cachedNum / shareDenom) * 100) : 0;
    let uncachedBarW = breakdown ? Math.min(100 - cachedBarW, (uncachedNum / shareDenom) * 100) : 0;
    if (compactStatus === 'compacting') {
      topPctText = preUsed ? L(`正在压缩 ${preUsed}…`, `Compacting ${preUsed}…`) : L('正在压缩…', 'Compacting…');
      topRatioText = '';
      topPctLevel = '';
      cachedBarW = 14;
      uncachedBarW = 0;
    } else if (compactStatus === 'compacted') {
      topPctText = summaryLabel && limitLabel ? `${safeSummaryPct}% ${L('已用', 'used')}` : L('已完成压缩', 'Compacted');
      topRatioText = summaryLabel && limitLabel ? `${summaryLabel} / ${limitLabel}` : L('下轮刷新', 'Next turn');
      topPctLevel = '';
      cachedBarW = safeSummaryPct > 0 ? Math.max(2, safeSummaryPct) : 0;
      uncachedBarW = 0;
    }
    const readyUrgent =
      compactStatus !== 'compacting' && compactStatus !== 'compacted' && hasCtx && !paneRunning
        ? pctNum >= 85 ? 'crit' : pctNum >= 70 ? 'warn' : ''
        : '';
    const cachedPctStr = breakdown ? ((cachedNum / shareDenom) * 100).toFixed(1) : '0.0';
    const uncachedPctStr = breakdown ? ((uncachedNum / shareDenom) * 100).toFixed(1) : '0.0';
    const freePctVal = breakdown ? Math.max(0, 100 - Number(cachedPctStr) - Number(uncachedPctStr)) : 100;
    const freePctStr = freePctVal.toFixed(1), cachedBarWStr = `${cachedBarW.toFixed(2)}%`;
    const uncachedBarWStr = `${uncachedBarW.toFixed(2)}%`, cachedValText = fmtOvTokens(cachedNum);
    const uncachedValText = fmtOvTokens(uncachedNum), freeValText = fmtOvTokens(remainNum);
    const sessionCacheLine = stats ? `${L('· 累计', '· avg')} ${sessionCacheText}` : '—';
    const outputSplitText = stats ? `${L('思考', 'Think')} ${fmtOvTokens(stats.totalThink)} · ${L('正文', 'Resp')} ${fmtOvTokens(stats.totalResp)}` : '';
    const turnsCallsText = stats ? `${safeTurns} ${L('轮', 'turns')} · ${safeCalls} ${L('次调用', 'calls')}` : '';
    const ctxStructSig = `${langKey}|${ovCollapseState.context ? 1 : 0}|${hasCtx ? 1 : 0}|${breakdown ? 1 : 0}|${compactStatus}|${paneRunning ? 1 : 0}|${topRatioText ? 1 : 0}`;
    const ctxLiveSig = `${topPctText}|${topPctLevel}|${topRatioText}|${cachedBarWStr}|${uncachedBarWStr}|${cachedValText}|${cachedPctStr}|${uncachedValText}|${uncachedPctStr}|${freeValText}|${freePctStr}|${lastCacheText}|${sessionCacheText}|${outputSplitText}|${turnsCallsText}|${readyUrgent}`;
    const quotaDisplayMode = isCallable(getQuotaDisplayMode) ? getQuotaDisplayMode() : 'used';
    const isRemainingMode = quotaDisplayMode === 'remaining';
    const isQuotaSpinning = Date.now() < ovRefreshSpinUntil;
    const quotaEmptyLoading = groups.length === 0 && rtState.quotaFetchInFlight ? 1 : 0;
    const quotaStructSig = `${langKey}|${ovCollapseState.quota ? 1 : 0}|${ovCollapseState.otherPools ? 1 : 0}|${quotaEmptyLoading}|${quotaDisplayMode}|${rtState.cachedUserTierName}|${ovPrimaryIdx}|${curModelLabel}|${groups
      .map((g) => `${g.source || ''}:${g.displayName}:${(g.buckets || []).map((b) => `${b.window}=${b.remaining?.value ?? b.remainingFraction}:${b.resetTime?.seconds ?? ''}`).join(',')}`)
      .join(';')}`;
    const quotaLiveSig = `${isQuotaSpinning ? 1 : 0}|m${minuteBucket}`;
    const rawSkills = (snap && snap.skills) || {}, skillsItems = asList(rawSkills.items);
    const skillsData = {
      total: isFiniteNumber(Number(rawSkills.total)) ? Number(rawSkills.total) : skillsItems.length,
      userCount: isFiniteNumber(Number(rawSkills.userCount)) ? Number(rawSkills.userCount) : 0,
      items: skillsItems,
    };
    const rawAgents = (snap && snap.agents) || {}, agentsItems = asList(rawAgents.items);
    const agentsData = {
      total: isFiniteNumber(Number(rawAgents.total)) ? Number(rawAgents.total) : agentsItems.length,
      items: agentsItems,
    };
    const connList = (isArray(snap?.connectors) && snap.connectors) || [];
    const shownConns = ovCollapseState.connectorsExtra ? connList : connList.slice(0, 5);
    const hiddenConnCount = Math.max(0, connList.length - 5);
    const connSig = [
      langKey, ovCollapseState.connectors ? 1 : 0, ovCollapseState.invSkills ? 1 : 0, ovCollapseState.invAgents ? 1 : 0, ovCollapseState.connectorsExtra ? 1 : 0,
      skillsData.total, skillsData.items.slice(0, 12).map((s) => `${s.name || ''}:${s.path || ''}`).join(','),
      agentsData.total, agentsData.items.map((a) => `${a.name || ''}:${a.path || ''}`).join(','), connList.length, shownConns.map((c) => c.name || c.id || '').join(','),
    ].join('|');
    const renderSig = `${curCid}||${envSig}||${ctxStructSig}||${ctxLiveSig}||${quotaStructSig}||${quotaLiveSig}||${connSig}`;
    if (!force && sectionsEl === lastOverviewSectionsEl && lastCardSigs && readAttr(sectionsEl, ATTR_RENDER_SIG) === renderSig) return;
    writeAttr(sectionsEl, ATTR_RENDER_SIG, renderSig);
    const doc = sectionsEl.ownerDocument || document;
    const { h: kh } = createDomKit(doc);

    /* ---- 1. Environment Card ---- */
    const buildEnvCard = () => {
      const gitPillEl = git && gitBranch
        ? classSpan(kh, 'ag-ov-git-pill', null, isWt && classSpan(kh, 'ag-ov-wt-tag', null, 'wt'), gitBranch,
            gitAdded > 0 || gitDeleted > 0
              ? [' · ', classSpan(kh, 'ag-ov-git-add', null, `+${gitAdded}`), ' ', classSpan(kh, 'ag-ov-git-del', null, `-${gitDeleted}`)]
              : gitChangedFiles > 0 ? [' · ', classSpan(kh, UI_AG_OV_MUTED, null, `${gitChangedFiles} ${L('变更', 'chg')}`)] : null)
        : null;
      const shortDir = effectiveDir ? formatShortHomePath(effectiveDir) : '';
      const folderRowEl = effectiveDir
        ? actionButton(kh, { className: 'ag-ov-row-btn ag-ov-folder-btn', 'data-ag-ov-action': 'copy-path', title: effectiveDir },
            classSpan(kh, UI_AG_OV_ROW_LEFT, null,
              strokeSvg(13, ['M2 4.2a1 1 0 0 1 1-1h3.5l1.3 1.4H13a1 1 0 0 1 1 1v6.2a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4.2z'], { 'stroke-width': '1.4', 'stroke-linecap': null, 'stroke-linejoin': null }, '0 0 16 16', doc),
              classSpan(kh, 'ag-ov-row-title', null, dirName)),
            classSpan(kh, 'ag-ov-mono-muted', null, shortDir))
        : classDiv(kh, 'ag-ov-empty-inline ag-ov-env-pad', null, L('未绑定项目目录', 'No workspace folder bound'));
      return kh('section', { className: UI_AG_OV_CARD, 'data-ov-card': 'environment' },
        classDiv(kh, UI_AG_OV_CARD_HDR, null,
          actionButton(kh, { className: UI_AG_OV_HDR_TOGGLE, 'data-ag-ov-collapse': 'environment' }, buildOvChevronSvg(ovCollapseState.environment, doc), kh('span', null, L('工作环境', 'Environment'))),
          classDiv(kh, 'ag-ov-hdr-actions', null,
            ws.project && ws.project.id && FEAT.projects && actionButton(kh, { className: 'ag-ov-hdr-action', 'data-ag-ov-action': 'open-project' }, L('项目页 ↗', 'Project ↗')),
            ws.dirPath && actionButton(kh, { className: 'ag-ov-hdr-action', 'data-ag-ov-action': 'finder' }, `${FILE_MANAGER_EN || 'Finder'} ↗`))),
        ovCollapseState.environment && kh('div', { className: 'ag-ov-card-body ag-ov-env-body' },
          classDiv(kh, 'ag-ov-kv-row ag-ov-env-pad', null,
            classSpan(kh, UI_AG_OV_ROW_LEFT, null,
              strokeSvg(13, [['rect', { x: 1.8, y: 2.5, width: 12.4, height: 8.5, rx: 1.4 }], 'M5.5 13.5h5M8 11v2.5'], { 'stroke-width': '1.4', 'stroke-linejoin': null }, '0 0 16 16', doc),
              kh('span', null, L('本机工作区', 'This computer'))),
            gitPillEl),
          folderRowEl));
    };

    /* ---- 2. Context Card (T3 Style, zero-churn in-place live patching) ---- */
    const buildCtxCard = () => {
      const makeCompactBtn = (state, label, icon, extra) =>
        kh('button', { type: 'button', className: 'ag-ov-compact-btn', 'data-ag-ov-action': 'compact', 'data-state': state, ...extra }, renderIcon(icon, doc), kh('span', null, label));
      const compactBtnEl =
        compactStatus === 'compacting' ? makeCompactBtn('compacting', L('压缩中…', 'Compacting…'), SVG_COMPACT_ICON, { disabled: true })
          : compactStatus === 'compacted' ? makeCompactBtn('compacted', L('已压缩', 'Compacted'), SVG_COMPACT_DONE, { disabled: true })
            : !hasCtx ? makeCompactBtn('empty', L('压缩', 'Compact'), SVG_COMPACT_ICON, { disabled: true })
              : paneRunning ? makeCompactBtn('busy', L('压缩', 'Compact'), SVG_COMPACT_ICON, { disabled: true, title: L('请等待当前回复结束后压缩', 'Wait for response to finish') })
                : makeCompactBtn('ready', L('压缩', 'Compact'), SVG_COMPACT_ICON, { ...(readyUrgent ? { 'data-urgent': readyUrgent } : {}), title: L('立即执行 /compact 压缩上下文', 'Run /compact') });
      const bdRow = (dotCls, lbl, valKey, val, pctKey, pct, muted) =>
        classDiv(kh, 'ag-ov-bd-row', null,
          classSpan(kh, 'ag-ov-bd-lbl', null, kh('i', { className: `ag-ov-dot ${dotCls}` }), kh('span', muted ? { className: UI_AG_OV_MUTED } : null, lbl)),
          classSpan(kh, muted ? 'ag-ov-bd-vals ag-ov-muted' : 'ag-ov-bd-vals', null, kh('span', { 'data-ov-field': valKey }, val), kh('span', { className: muted ? 'ag-ov-pct-w' : 'ag-ov-muted ag-ov-pct-w', 'data-ov-field': pctKey }, `${pct}%`)));
      return kh('section', { className: UI_AG_OV_CARD, 'data-ov-card': 'context' },
        classDiv(kh, UI_AG_OV_CARD_HDR, null,
          actionButton(kh, { className: UI_AG_OV_HDR_TOGGLE, 'data-ag-ov-collapse': 'context' }, buildOvChevronSvg(ovCollapseState.context, doc), kh('span', null, L('上下文', 'Context'))),
          classDiv(kh, 'ag-ov-ctx-hdr-meta', null,
            kh('span', { className: 'ag-ov-ctx-pct', 'data-ov-field': 'pct', 'data-level': topPctLevel }, topPctText),
            topRatioText && kh('span', { className: UI_AG_OV_MUTED, 'data-ov-field': 'ratio' }, topRatioText))),
        ovCollapseState.context && kh('div', { className: UI_AG_OV_CARD_BODY },
          classDiv(kh, 'ag-ov-stacked-bar', null,
            kh('div', { className: 'ag-ov-bar-cached', 'data-ov-field': 'bar-cached', style: { width: cachedBarWStr } }),
            kh('div', { className: 'ag-ov-bar-uncached', 'data-ov-field': 'bar-uncached', style: { width: uncachedBarWStr } })),
          breakdown
            ? [
                classDiv(kh, 'ag-ov-breakdown', null,
                  bdRow('ag-ov-dot-blue', L('缓存上下文', 'Cached context'), 'cached-val', cachedValText, 'cached-pct', cachedPctStr, false),
                  bdRow('ag-ov-dot-amber', L('新增上下文', 'Uncached context'), 'uncached-val', uncachedValText, 'uncached-pct', uncachedPctStr, false),
                  bdRow('ag-ov-dot-free', L('剩余空间', 'Free space'), 'free-val', freeValText, 'free-pct', freePctStr, true)),
                classDiv(kh, 'ag-ov-submetrics', null,
                  classDiv(kh, 'ag-ov-kv-row', null, classSpan(kh, UI_AG_OV_MUTED, null, L('缓存命中率', 'Prompt cache')), kh('span', null, kh('strong', { className: 'ag-ov-blue-txt', 'data-ov-field': 'last-cache' }, lastCacheText), ' ', kh('span', { className: UI_AG_OV_MUTED, 'data-ov-field': 'session-cache' }, sessionCacheLine))),
                  classDiv(kh, 'ag-ov-kv-row', null, classSpan(kh, UI_AG_OV_MUTED, null, L('累计输出', 'Output split')), kh('span', { 'data-ov-field': 'output-split' }, outputSplitText))),
              ]
            : null,
          classDiv(kh, 'ag-ov-ctx-footer', null, kh('span', { className: UI_AG_OV_MUTED, 'data-ov-field': 'turns-calls' }, turnsCallsText), compactBtnEl)));
    };

    const patchCtxCardInPlace = (card) => {
      const putText = (field, txt) => {
        const el = findOne(card, `[data-ov-field="${field}"]`);
        if (!el) return null;
        if (setLeafText) setLeafText(el, txt); else if (el.textContent !== txt) el.textContent = txt;
        return el;
      };
      const pctEl = putText('pct', topPctText);
      if (pctEl && readAttr(pctEl, 'data-level') !== topPctLevel) writeAttr(pctEl, 'data-level', topPctLevel);
      if (topRatioText) putText('ratio', topRatioText);
      const setW = (f, w) => { const el = findOne(card, `[data-ov-field="${f}"]`); if (el && el.style.width !== w) el.style.width = w; };
      setW('bar-cached', cachedBarWStr);
      setW('bar-uncached', uncachedBarWStr);
      if (breakdown) {
        putText('cached-val', cachedValText); putText('cached-pct', `${cachedPctStr}%`);
        putText('uncached-val', uncachedValText); putText('uncached-pct', `${uncachedPctStr}%`);
        putText('free-val', freeValText); putText('free-pct', `${freePctStr}%`);
        putText('last-cache', lastCacheText); putText('session-cache', sessionCacheLine);
        putText('output-split', outputSplitText);
      }
      putText('turns-calls', turnsCallsText);
      const compactBtn = findOne(card, '[data-ag-ov-action="compact"]');
      if (compactBtn && readAttr(compactBtn, ATTR_STATE) === 'ready') {
        if (readyUrgent) { setAttr(compactBtn, 'data-urgent', readyUrgent); }
        else if (hasAttr(compactBtn, 'data-urgent')) dropAttr(compactBtn, 'data-urgent');
      }
    };

    /* ---- 3. Quota Card ---- */
    const pIdx = ovPrimaryIdx >= 0 && ovPrimaryIdx < groups.length ? ovPrimaryIdx : 0;
    const featuredIndices = groups.length > 0 ? [pIdx] : [];
    if (groups.length > 0) {
      groups.forEach((g, idx) => { if (idx !== pIdx && isCoreQuotaPool(g)) featuredIndices.push(idx); });
    }
    const bucketView = (grp, b) => {
      const view = quotaLabels(b, isRemainingMode, L, true);
      return {
        ...view, winTag: localizeQuotaWindowTag(b.window, b.displayName || ''),
        col: ovQuotaUsedColor(view.usedRaw, grp), resetTxt: formatResetLabel(b, view.usedRaw),
      };
    };
    const buildQuotaCard = () => {
      const tierDisplay = rtState.cachedUserTierName ? rtState.cachedUserTierName.trim() : '';
      let quotaInnerNodes = [];
      if (groups.length === 0) {
        quotaInnerNodes = [classDiv(kh, UI_AG_OV_EMPTY_INLINE, null, rtState.quotaFetchInFlight ? L('正在读取实时套餐限额…', 'Loading plan quotas…') : L('点击右上角刷新读取实时配额', 'Click refresh to load plan quotas'))];
      } else {
        const featuredSet = new Set(featuredIndices);
        const renderQuotaBoxes = (grp) => {
          const gShort = localizeGroupShortName(grp.displayName);
          return sortBuckets(grp.buckets).map((b) => {
            const v = bucketView(grp, b);
            const litCount = v.barRaw <= 0 ? 0 : Math.min(20, Math.max(1, Math.round(v.barRaw / 5)));
            const segs = Array.from({ length: 20 }, (_, i) => kh('span', { className: 'ag-ov-seg', style: { background: i < litCount ? v.col : 'var(--ag-ov-track)' } }));
            const elapsedPct = computeWindowElapsedPct(b, v.usedRaw);
            const cursorEl = elapsedPct !== null
              ? kh('div', { className: 'ag-ov-time-track', title: L(`窗口时间已流逝 ${elapsedPct}%`, `Window elapsed ${elapsedPct}%`) },
                  kh('div', { className: 'ag-ov-time-fill', style: { width: `${elapsedPct}%` } }),
                  kh('span', { className: 'ag-ov-time-cursor', style: { left: `${elapsedPct}%` } }))
              : null;
            return kh('div', { className: 'ag-ov-quota-box', 'data-ov-qkey': `${grp.source || ''}:${grp.displayName}:${b.window || ''}`, title: v.tipBase },
              classDiv(kh, 'ag-ov-kv-row', null,
                classSpan(kh, UI_AG_OV_ROW_LEFT, null, kh('i', { className: 'ag-ov-qdot', style: { background: v.col } }), classSpan(kh, 'ag-ov-qtitle', null, `${gShort} · ${v.winTag}`)),
                classSpan(kh, 'ag-ov-qpct', null, v.pctLabel)),
              classDiv(kh, 'ag-ov-seg-bar', null, segs), cursorEl,
              v.resetTxt && classDiv(kh, 'ag-ov-reset-txt', null, v.resetTxt));
          });
        };
        const primaryNodes = featuredIndices.flatMap((idx, pos) => [pos > 0 && classDiv(kh, 'ag-ov-pool-sep', null), ...renderQuotaBoxes(groups[idx])]);
        const otherRows = [];
        groups.forEach((g, idx) => {
          if (featuredSet.has(idx)) return;
          const gShort = localizeGroupShortName(g.displayName);
          for (const b of sortBuckets(g.buckets)) {
            const v = bucketView(g, b);
            otherRows.push(kh('div', { className: 'ag-ov-other-pool-row', title: v.resetTxt ? `${v.tipBase} · ${v.resetTxt}` : v.tipBase },
              classSpan(kh, 'ag-ov-muted ag-ov-trunc', null, `${gShort}${v.winTag ? ` · ${v.winTag}` : ''}`),
              classSpan(kh, 'ag-ov-mini-meter-wrap', null,
                classSpan(kh, 'ag-ov-mini-track', null, kh('span', { className: 'ag-ov-mini-fill', style: { width: `${v.barRaw.toFixed(1)}%`, background: v.col } })),
                classSpan(kh, 'ag-ov-mini-pct', null, `${v.displayPctStr}%`))));
          }
        });
        const otherEl = otherRows.length > 0
          ? kh('div', { className: 'ag-ov-other-pools' },
              actionButton(kh, { className: 'ag-ov-sub-toggle', 'data-ag-ov-collapse': 'otherPools' },
                classSpan(kh, UI_AG_OV_ROW_LEFT, null, buildOvChevronSvg(ovCollapseState.otherPools, doc), classSpan(kh, UI_AG_OV_MUTED, null, L('其他模型池', 'Other model pools'))),
                classSpan(kh, UI_AG_OV_MUTED, null, String(otherRows.length))),
              ovCollapseState.otherPools && classDiv(kh, 'ag-ov-other-pools-list', null, otherRows))
          : null;
        quotaInnerNodes = [...primaryNodes, otherEl];
      }
      return kh('section', { className: UI_AG_OV_CARD, 'data-ov-card': 'quota' },
        classDiv(kh, UI_AG_OV_CARD_HDR, null,
          actionButton(kh, { className: UI_AG_OV_HDR_TOGGLE, 'data-ag-ov-collapse': 'quota' }, buildOvChevronSvg(ovCollapseState.quota, doc), kh('span', null, 'Antigravity'), tierDisplay && classSpan(kh, 'ag-ov-tier-pill', null, tierDisplay)),
          classDiv(kh, 'ag-ov-hdr-actions', null,
            actionButton(kh, { className: 'ag-ov-icon-btn', 'data-ag-ov-action': 'refresh-quota', title: L('刷新实时配额', 'Refresh quota'), 'aria-label': L('刷新配额', 'Refresh quota') },
              strokeSvg(13, ['M13.2 8a5.2 5.2 0 1 1-1.4-3.55', 'M13.4 2.5v2.6h-2.6'], { class: isQuotaSpinning ? UI_AG_OV_SPINNING : '' }, '0 0 16 16', doc)))),
        ovCollapseState.quota && classDiv(kh, 'ag-ov-card-body ag-ov-quota-body', null, quotaInnerNodes));
    };

    /* ---- 4. Connectors & Inventory ---- */
    const buildConnCard = () => {
      const invToggle = (key, label, count) =>
        actionButton(kh, { className: 'ag-ov-inv-toggle', 'data-ag-ov-collapse': key },
          classSpan(kh, UI_AG_OV_ROW_LEFT, null, buildOvChevronSvg(ovCollapseState[key], doc), kh('span', null, label)),
          classSpan(kh, UI_AG_OV_MUTED_AG_OV_TABULAR, null, String(count)));
      return kh('section', { className: UI_AG_OV_CARD, 'data-ov-card': 'connectors' },
        classDiv(kh, UI_AG_OV_CARD_HDR, null,
          actionButton(kh, { className: UI_AG_OV_HDR_TOGGLE, 'data-ag-ov-collapse': 'connectors' }, buildOvChevronSvg(ovCollapseState.connectors, doc), kh('span', null, L('连接器与能力', 'Connectors & Skills'))),
          classSpan(kh, UI_AG_OV_MUTED_AG_OV_TABULAR, null, L(`${connList.length} MCP · ${skillsData.total} 技能`, `${connList.length} MCP · ${skillsData.total} Skills`))),
        ovCollapseState.connectors && kh('div', { className: 'ag-ov-card-body ag-ov-conn-wrap' },
          classDiv(kh, 'ag-ov-inv-group', null,
            invToggle('invSkills', L('技能清单', 'Skills'), skillsData.total),
            ovCollapseState.invSkills && classDiv(kh, UI_AG_OV_INV_ITEMS, null,
              skillsData.items.slice(0, 12).map((s) => actionButton(kh, { className: UI_AG_OV_INV_LINK, 'data-ag-ov-action': KEY_REVEAL_PATH, 'data-path': s.path, title: s.source }, s.name)),
              skillsData.total > 12 && actionButton(kh, { className: 'ag-ov-inv-more', 'data-ag-ov-action': 'open-skills-dir' }, L(`… 其余 ${skillsData.total - 12} 项（打开技能目录）`, `… ${skillsData.total - 12} more (open folder)`))),
            invToggle('invAgents', L('自定义子 Agent', 'Custom agents'), agentsData.total),
            ovCollapseState.invAgents && classDiv(kh, UI_AG_OV_INV_ITEMS, null,
              agentsData.items.length > 0
                ? agentsData.items.map((a) => actionButton(kh, { className: UI_AG_OV_INV_LINK, 'data-ag-ov-action': KEY_REVEAL_PATH, 'data-path': a.path }, a.name))
                : actionButton(kh, { className: 'ag-ov-inv-more', 'data-ag-ov-action': 'open-agents-dir' }, L('暂无自定义 Agent · 打开目录', 'None yet · open folder')))),
          kh('div', { className: 'ag-ov-conn-sub' },
            classDiv(kh, 'ag-ov-conn-title', null, L('已连接服务', 'Connectors')),
            shownConns.length > 0
              ? shownConns.map((c) => {
                  const mono = (String(c.name || c.id || 'M').match(/[A-Za-z0-9]/) || ['M'])[0].toUpperCase();
                  return actionButton(kh, { className: 'ag-ov-conn-row', 'data-ag-ov-action': 'open-plugins', title: L('打开扩展插件管理', 'Open Extensions & Plugins') },
                    classSpan(kh, UI_AG_OV_ROW_LEFT, null, classSpan(kh, 'ag-ov-monogram', null, mono), classSpan(kh, 'ag-ov-trunc', null, c.name)),
                    kh('i', { className: 'ag-ov-dot ag-ov-dot-green' }));
                })
              : classDiv(kh, UI_AG_OV_EMPTY_INLINE, null, L('暂无已配置的 MCP 连接器', 'No MCP connectors configured')),
            hiddenConnCount > 0 && actionButton(kh, { className: 'ag-ov-show-more', 'data-ag-ov-action': 'toggle-connectors-more' }, ovCollapseState.connectorsExtra ? L('收起', 'Show less') : L(`展开更多 (${hiddenConnCount})`, `Show more (${hiddenConnCount})`)))));
    };

    const findCard = (name) => {
      for (let ch = sectionsEl.firstElementChild; ch; ch = ch.nextElementSibling) {
        if (ch.getAttribute && readAttr(ch, 'data-ov-card') === name) return ch;
      }
      return null;
    };
    const existingEnv = findCard('environment'), existingCtx = findCard('context');
    const existingQuota = findCard('quota'), existingConn = findCard('connectors');
    const nextCardSigs = { envSig, ctxStructSig, ctxLiveSig, quotaStructSig, quotaLiveSig, connSig };
    let dispatchedRender = false;
    if (!existingEnv || !existingCtx || !existingQuota || !existingConn) {
      setChildren(sectionsEl, buildEnvCard(), buildCtxCard(), buildQuotaCard(), buildConnCard());
      dispatchedRender = true;
    } else {
      const prev = sectionsEl === lastOverviewSectionsEl ? lastCardSigs : null;
      if (!prev || envSig !== prev.envSig) { existingEnv.replaceWith(buildEnvCard()); dispatchedRender = true; }
      if (!prev || ctxStructSig !== prev.ctxStructSig) { existingCtx.replaceWith(buildCtxCard()); dispatchedRender = true; } else if (ctxLiveSig !== prev.ctxLiveSig || force) { patchCtxCardInPlace(existingCtx); }
      if (!prev || quotaStructSig !== prev.quotaStructSig) { existingQuota.replaceWith(buildQuotaCard()); dispatchedRender = true; } else if (quotaLiveSig !== prev.quotaLiveSig || force) {
        patchQuotaCardInPlace(existingQuota, {
          isQuotaSpinning, groups, featuredIndices, isRemainingMode, sortBuckets, bucketView,
          computeWindowElapsedPct, L, setLeafText, findOne, readAttr, writeAttr,
        });
      }
      if (!prev || connSig !== prev.connSig) { existingConn.replaceWith(buildConnCard()); dispatchedRender = true; }
    }
    lastOverviewSectionsEl = sectionsEl;
    lastCardSigs = nextCardSigs;
    if (dispatchedRender && isCallable(window.dispatchEvent) && typeof CustomEvent === 'function') {
      try { window.dispatchEvent(new CustomEvent(EVENT_OVERVIEW_RENDERED)); } catch {}
    }
  }

  function isNativeArtifactOverviewBlock(el) {
    if (!el || !el.querySelector) return false;
    if (findOne(el, '[data-testid="artifact-row"], [data-testid*="artifact"]')) return true;
    const hdrLbl = findOne(el, 'span.agy-hover-label'), txt = hdrLbl ? trimText(hdrLbl.textContent) : '';
    return /^(?:artifacts?|产物)$/i.test(txt);
  }

  const OV_LIVE_POLL_MS = 12000;

  function onQuotaVisibilityOrFocus() {
    if (rtState.disposed) return;
    if (isString(document.visibilityState) && document.visibilityState === 'hidden') return;
    if ((isOverviewPanelVisible() || rtState.quotaPopoverOpen) && Date.now() - rtState.lastForceQuotaFetchTs >= 5000) {
      scheduleAutoQuotaRefresh(150, 4000);
    }
  }
  function onQuotaDisplayModeChanged() { if (!rtState.disposed && FEAT.overviewPanel) renderOverviewPanel(true); }
  bindEvent(window, 'focus', onQuotaVisibilityOrFocus);
  bindEvent(document, 'visibilitychange', onQuotaVisibilityOrFocus);

  function stopOverviewMinuteTicker() { if (ovMinuteTickerId) { clearInterval(ovMinuteTickerId); ovMinuteTickerId = null; } }

  function ensureOverviewMinuteTicker() {
    if (ovMinuteTickerId || rtState.disposed) return;
    ovMinuteTickerId = setInterval(() => {
      if (rtState.disposed || !FEAT.overviewPanel || !isOverviewPanelVisible()) { stopOverviewMinuteTicker(); return; }
      if (
        (!isString(document.visibilityState) || document.visibilityState !== 'hidden') &&
        Date.now() - rtState.lastForceQuotaFetchTs >= OV_LIVE_POLL_MS
      ) { if (discoverQuotaService(false)) fetchQuotaSummary(true); }
      quickBar.refreshMemory();
      renderOverviewPanel(false);
    }, OV_LIVE_POLL_MS);
    if (isCallable(ovMinuteTickerId?.unref)) { ovMinuteTickerId.unref(); }
  }

  function syncOverviewPanel(force = false) {
    if (rtState.disposed || !FEAT.overviewPanel) { teardownOverviewPanel(); return; }
    const panel = pageElement(SEL_OVERVIEW_PANEL);
    if (!panel || panel.hidden || readAttr(panel, ATTR_ARIA_HIDDEN) === 'true') { stopOverviewMinuteTicker(); return; }
    if (readAttr(panel, ATTR_AG_OV_ENHANCED) !== '1') { writeAttr(panel, ATTR_AG_OV_ENHANCED, '1'); }
    const scrollBody =
      Array.from(panel.children).find((ch) => ch.classList && ch.classList.contains('overflow-y-auto')) || panel.children[1];
    if (!scrollBody) return;
    let sectionsEl = elementById(UI_AG_CLAUDE_OV_SECTIONS);
    if (sectionsEl && sectionsEl.parentElement !== scrollBody) { sectionsEl.remove(); sectionsEl = null; }
    for (const child of Array.from(scrollBody.children)) {
      if (child.id === UI_AG_CLAUDE_OV_SECTIONS || child.id === UI_AG_OV_QUICK_BAR) continue;
      if (child.querySelector && findOne(child, 'button[data-testid^="overview-panel-row-"]')) {
        setAttr(child, ATTR_AG_OV_SHORTCUTS, '1');
        if (hasAttr(child, ATTR_AG_OV_NATIVE_ARTIFACT)) dropAttr(child, ATTR_AG_OV_NATIVE_ARTIFACT);
        if (hasAttr(child, ATTR_AG_OV_NATIVE_TAIL)) dropAttr(child, ATTR_AG_OV_NATIVE_TAIL);
      } else if (isNativeArtifactOverviewBlock(child)) {
        setAttr(child, ATTR_AG_OV_NATIVE_ARTIFACT, '1');
        if (hasAttr(child, ATTR_AG_OV_SHORTCUTS)) dropAttr(child, ATTR_AG_OV_SHORTCUTS);
        if (hasAttr(child, ATTR_AG_OV_NATIVE_TAIL)) dropAttr(child, ATTR_AG_OV_NATIVE_TAIL);
      } else {
        setAttr(child, ATTR_AG_OV_NATIVE_TAIL, '1');
        if (hasAttr(child, ATTR_AG_OV_SHORTCUTS)) dropAttr(child, ATTR_AG_OV_SHORTCUTS);
        if (hasAttr(child, ATTR_AG_OV_NATIVE_ARTIFACT)) dropAttr(child, ATTR_AG_OV_NATIVE_ARTIFACT);
      }
    }
    if (!sectionsEl) {
      sectionsEl = newElement('div', { id: UI_AG_CLAUDE_OV_SECTIONS, [ATTR_AG_I18N_IGNORE]: '1' });
      bindEvent(sectionsEl, 'click', onOverviewSectionsClick);
    }
    if (scrollBody.lastElementChild !== sectionsEl) appendNode(scrollBody, sectionsEl);
    quickBar.sync(scrollBody, sectionsEl, getActiveCascadeId(), force);
    ensureOverviewMinuteTicker();
    const now = Date.now();
    if ((!rtState.cachedQuotaGroups || now - rtState.lastForceQuotaFetchTs >= OV_LIVE_POLL_MS) && now - ovLastQuotaAutoTryTs > 4000) {
      ovLastQuotaAutoTryTs = now;
      if (discoverQuotaService(false)) fetchQuotaSummary(true);
    }
    renderOverviewPanel(force);
  }

  function teardownOverviewPanel() {
    quickBar.teardown();
    stopOverviewMinuteTicker();
    if (ovQuotaSpinTimer) { cancelLater(ovQuotaSpinTimer); ovQuotaSpinTimer = 0; }
    ovRefreshSpinUntil = 0;
    ovSnapshotCache.clear();
    ovWorkspaceMemo = { ts: 0, key: '', value: null };
    ovCompactMemo = { ts: 0, key: '', status: 'idle' };
    lastCardSigs = null;
    lastOverviewSectionsEl = null;
    const sectionsEl = elementById(UI_AG_CLAUDE_OV_SECTIONS);
    if (sectionsEl) sectionsEl.remove();
    pageElements('[data-ag-ov-enhanced]').forEach((el) => dropAttr(el, ATTR_AG_OV_ENHANCED));
    pageElements('[data-ag-ov-shortcuts]').forEach((el) => dropAttr(el, ATTR_AG_OV_SHORTCUTS));
    pageElements('[data-ag-ov-native-artifact]').forEach((el) => dropAttr(el, ATTR_AG_OV_NATIVE_ARTIFACT));
    pageElements('[data-ag-ov-native-tail]').forEach((el) => dropAttr(el, ATTR_AG_OV_NATIVE_TAIL));
  }

  function dispose() {
    unbindEvent(window, 'focus', onQuotaVisibilityOrFocus);
    unbindEvent(document, 'visibilitychange', onQuotaVisibilityOrFocus);
    teardownOverviewPanel();
    quickBar.dispose();
  }

  return {
    onQuotaDisplayModeChanged, invalidateOverviewSnapshotCache, renderOverviewPanel, syncOverviewPanel,
    teardownOverviewPanel, dispose,
  };
}
