/**
 * Per-Project Token Usage Card & Grid Badge Runtime (#agy-pd-usage-card & .ag-proj-card-usage).
 * Reuses shared aggregation/chart/tooltip core from usage-card-core.mjs with zero extra disk scans
 * and zero background polling (on-demand per open/refresh via unified daemon getUsageStats).
 */
import { markOwn, setAttr, setStyle } from '../core/dom.mjs';
import { isZhUi, L } from '../core/env.mjs';
import {
  bindWindowEvent,
  createUsageUiStateStore,
  dispatchWindowCustomEvent,
  setBoundedMapEntry,
} from '../core/ui-helpers.mjs';
import { h } from '../shared/dom-kit.mjs';
import { desktopRpc } from '../shared/rpc-client.mjs';
import {
  SPANS,
  fmtTokens,
  exact,
  localDay,
  reqFmt,
  computeTotals,
  createModelColorResolver,
  formatShareLabel,
  buildUsageBody,
  buildUsageCardHeader,
  bindUsageCardShell,
  applyUsageCardAction,
  createSharedUsageTooltip,
} from './usage-card-core.mjs';

export function classifyUsageTier(totalTokens) {
  const n = Number(totalTokens || 0);
  if (!Number.isFinite(n) || n <= 0) return 'none';
  if (n < 1_000_000) return 'light';
  if (n < 50_000_000) return 'mid';
  if (n < 500_000_000) return 'heavy';
  return 'flagship';
}

export function computeLogUsageRatio(totalTokens, maxTokens) {
  const v = Number(totalTokens || 0);
  const m = Number(maxTokens || 0);
  if (!Number.isFinite(v) || !Number.isFinite(m) || v <= 0 || m <= 0) return 0;
  const den = Math.log10(m / 1000 + 1);
  return den > 0 ? Math.max(0.08, Math.min(1, Number((Math.log10(v / 1000 + 1) / den).toFixed(3)))) : 0;
}

const parseIds = (raw) => String(raw || '').split(',').map((s) => s.trim()).filter(Boolean);

function syncBadgeNode(el, text, title = null) {
  if (!el) return;
  markOwn(el);
  if (!text) {
    el.hidden = true;
    if (el.textContent) el.textContent = '';
    return;
  }
  if (el.textContent !== text) el.textContent = text;
  if (title !== null) setAttr(el, 'title', title);
  el.hidden = false;
}

export function createProjectUsageRuntime({ motionThemes, studioPrefs } = {}) {
  const CARD_ID = 'agy-pd-usage-card';
  const SLOT_ID = 'agy-pd-usage-slot';
  const HERO_BADGE_ID = 'agy-pd-hero-usage';
  const CACHE_TTL_MS = 25000;
  const EMPTY_DATA = Object.freeze({
    ok: true,
    days: [],
    undated: { requests: 0, uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    globalTotalTokens: 0,
  });

  let disposed = false;
  let detailCardEl = null;
  let lastRenderCtx = null;
  let activeDetailKey = '';
  let activeProjectId = '';
  let gridInFlightSig = '';
  let gridReqSeq = 0;

  const detailCache = new Map();
  const detailInFlight = new Set();
  const gridCache = { byProject: Object.create(null), sigByProj: new Map(), ts: 0 };

  const colorForModel = createModelColorResolver(motionThemes);
  const tooltip = createSharedUsageTooltip();
  const { state: uiState, save: saveUiState, getDefaultPeriod } = createUsageUiStateStore({
    storageKey: 'agy_studio_project_usage_ui_v1',
    studioPrefs,
    validPeriods: SPANS,
  });
  let lastDefaultPeriod = getDefaultPeriod();
  let lastIsZh = isZhUi();

  function buildTarget(view, slot) {
    const projectId = slot.getAttribute('data-ag-pd-proj-id') || '';
    const rawChatIds = slot.getAttribute('data-ag-pd-chat-ids') || '';
    return { view, slot, projectId, rawChatIds, chatIds: parseIds(rawChatIds), cacheKey: `${projectId}|${rawChatIds}` };
  }

  function readActiveDetailTarget() {
    const view = document.getElementById('ag-claude-projects-view');
    if (!view || view.getAttribute('data-open') !== 'true') return null;
    const slot = view.querySelector(`#${SLOT_ID}`);
    return slot ? buildTarget(view, slot) : null;
  }

  function applyDetailInteraction(act) {
    const target = readActiveDetailTarget();
    applyUsageCardAction(act, uiState, saveUiState, {
      onRender: () => { if (target) renderDetailCard(target); },
      onToggleOpen: () => {
        if (!target) return;
        renderDetailCard(target);
        if (uiState.open && target.chatIds.length > 0 && !detailCache.has(target.cacheKey)) fetchDetailUsage(target, false);
      },
      onRefresh: () => { if (target) fetchDetailUsage(target, true); },
    });
  }

  function ensureDetailCard(slot) {
    if (!detailCardEl) {
      detailCardEl = document.createElement('section');
      detailCardEl.id = CARD_ID;
      detailCardEl.className = 'ag-pd-usage-card agy-usage-card';
      markOwn(detailCardEl);
      detailCardEl.setAttribute('data-ag-i18n-ignore', '1');
      bindUsageCardShell(detailCardEl, { onInteract: applyDetailInteraction, tooltip, getRenderCtx: () => lastRenderCtx });
    }
    if (detailCardEl.parentElement !== slot) {
      slot.textContent = '';
      slot.appendChild(detailCardEl);
    }
    return detailCardEl;
  }

  function syncChatUsageBadges(view, byChat) {
    if (!view) return;
    for (const badge of view.querySelectorAll('.ag-pd-chat-row [data-ag-pd-chat-usage]')) {
      const cid = badge.getAttribute('data-ag-pd-chat-usage') || '';
      const entry = cid && byChat ? byChat[cid] : null;
      syncBadgeNode(
        badge,
        entry?.totalTokens ? fmtTokens(entry.totalTokens) : '',
        entry?.totalTokens ? `${exact(entry.totalTokens)} tokens · ${reqFmt(entry.requests || 0)}` : null
      );
    }
  }

  function syncHeroBadge(view, data, totals) {
    const badge = view?.querySelector?.(`#${HERO_BADGE_ID}`);
    if (!badge) return;
    if (!data || !totals || totals.all <= 0) { syncBadgeNode(badge, ''); return; }
    const globalTotal = Number(data.globalTotalTokens || 0);
    const shareLbl = globalTotal > 0 ? formatShareLabel((totals.all / globalTotal) * 100) : '';
    syncBadgeNode(
      badge,
      `${L('用量', 'Usage')} ${fmtTokens(totals.all)}`,
      `${L('项目累计用量', 'Project total')}: ${exact(totals.all)} tokens · ${reqFmt(totals.parts.all.requests)}${shareLbl ? ` (${L('占全局', 'of all')} ${shareLbl})` : ''}`
    );
  }

  function renderDetailCard(target) {
    if (!target || disposed) return;
    tooltip.hide();
    const card = ensureDetailCard(target.slot);
    const doc = card.ownerDocument;
    const isEmptyChats = target.chatIds.length === 0;
    const data = (isEmptyChats ? EMPTY_DATA : detailCache.get(target.cacheKey)?.data) || null;
    const today = localDay();
    const totals = data ? computeTotals(data, today) : null;
    const globalTotal = Number(data?.globalTotalTokens || 0);
    const shareOfGlobalPct = data && totals && totals.all > 0 && globalTotal > 0 ? (totals.all / globalTotal) * 100 : null;

    let bodyEl = null;
    if (uiState.open) {
      const res = buildUsageBody({
        data,
        today,
        period: uiState.period,
        shift: uiState.shift,
        selectedBarIdx: uiState.selectedBarIdx,
        colorForModel,
        loadingText: L('正在汇总本项目用量…', 'Aggregating project token usage…'),
        emptyText: isEmptyChats
          ? L('本项目暂无对话用量，发起对话后将自动统计', 'No usage for this project yet. Start a chat to track tokens.')
          : L('所选对话暂无 Token 用量记录', 'No token usage recorded for this project yet.'),
        shareOfGlobalPct,
        doc,
      });
      lastRenderCtx = res.renderCtx;
      bodyEl = res.bodyEl;
    } else {
      lastRenderCtx = null;
    }

    const badgeText = !data || !totals
      ? L('读取中…', 'Loading…')
      : totals.today > 0
        ? `${L('今日', 'Today')} ${fmtTokens(totals.today)}`
        : totals.all > 0
          ? `${L('累计', 'All')} ${fmtTokens(totals.all)}`
          : L('暂无', 'Empty');
    const shareLabel = shareOfGlobalPct !== null ? formatShareLabel(shareOfGlobalPct) : '';
    const hdrEl = buildUsageCardHeader({
      doc,
      open: uiState.open,
      title: L('项目用量', 'Project Usage'),
      badgeText,
      extraRightEl: shareLabel ? h('span', { className: 'agy-usage-share-pill', doc }, shareLabel) : null,
      refreshLabel: L('刷新项目用量', 'Refresh project usage'),
      spinning: detailInFlight.has(target.cacheKey),
      showRefresh: !isEmptyChats,
    });

    setAttr(card, 'data-empty', isEmptyChats || (data && totals?.all === 0) ? 'true' : 'false');
    card.replaceChildren(...(bodyEl ? [hdrEl, bodyEl] : [hdrEl]));
    syncHeroBadge(target.view, data, totals);
    syncChatUsageBadges(target.view, data?.byChat);
  }

  function fetchDetailUsage(target, force = false) {
    if (disposed || !target || target.chatIds.length === 0 || !desktopRpc.isAvailable()) return;
    const { cacheKey, chatIds } = target;
    if (detailInFlight.has(cacheKey)) return;
    const cached = detailCache.get(cacheKey);
    if (!force && cached && Date.now() - cached.ts < CACHE_TTL_MS) return;

    detailInFlight.add(cacheKey);
    const liveBefore = readActiveDetailTarget();
    if (liveBefore?.cacheKey === cacheKey) renderDetailCard(liveBefore);

    desktopRpc.studio.usage
      .get({ conversationIds: chatIds, force, activeId: window.__ag_last_metrics?.cascadeId || '' })
      .then((res) => {
        if (!disposed && res?.ok) setBoundedMapEntry(detailCache, cacheKey, { data: res, ts: Date.now() }, 32);
      })
      .finally(() => {
        detailInFlight.delete(cacheKey);
        if (disposed) return;
        const liveAfter = readActiveDetailTarget();
        if (liveAfter?.cacheKey === cacheKey) renderDetailCard(liveAfter);
      });
  }

  function applyGridBadges(view) {
    const cards = Array.from(view.querySelectorAll('.ag-proj-card[data-ag-proj-id]'));
    let maxTokens = 0;
    let sumTokens = 0;
    for (const card of cards) {
      const tot = Number(gridCache.byProject[card.getAttribute('data-ag-proj-id') || '']?.totalTokens || 0);
      if (tot > 0) { sumTokens += tot; if (tot > maxTokens) maxTokens = tot; }
    }

    for (const card of cards) {
      const entry = gridCache.byProject[card.getAttribute('data-ag-proj-id') || ''] || null;
      const tot = Number(entry?.totalTokens || 0);
      const tier = classifyUsageTier(tot);
      setAttr(card, 'data-usage-tier', tier);
      setStyle(card, '--ag-usage-ratio', String(computeLogUsageRatio(tot, maxTokens)));

      const hasUsage = Boolean(entry && tot > 0);
      const sharePct = hasUsage && sumTokens > 0 ? (tot / sumTokens) * 100 : null;
      const pctLabel = sharePct === null ? '' : sharePct >= 10 ? `${Math.round(sharePct)}%` : sharePct >= 0.1 ? `${sharePct.toFixed(1)}%` : '<0.1%';

      const badge = card.querySelector('[data-ag-proj-usage-badge]');
      if (badge) {
        setAttr(badge, 'data-usage-tier', tier);
        const shareLbl = sharePct !== null ? formatShareLabel(sharePct) : '';
        syncBadgeNode(
          badge,
          hasUsage ? fmtTokens(tot) : '',
          hasUsage ? `${exact(tot)} tokens · ${reqFmt(entry.requests || 0)}${shareLbl ? ` (${L('占比', 'share')} ${shareLbl})` : ''}` : null
        );
      }
      syncBadgeNode(card.querySelector('[data-ag-proj-usage-share]'), hasUsage && pctLabel ? `${L('占比 ', '')}${pctLabel}` : '');
    }

    syncBadgeNode(
      view.querySelector('[data-ag-proj-total-usage]'),
      sumTokens > 0 ? `${L('累计消耗 ', 'Total ')}${fmtTokens(sumTokens)}` : '',
      sumTokens > 0 ? `${exact(sumTokens)} tokens` : null
    );
  }

  function syncGridUsage(view, now) {
    tooltip.hide();
    activeDetailKey = '';
    activeProjectId = '';

    const cards = view.querySelectorAll('.ag-proj-card[data-ag-proj-id]');
    if (!cards.length) return;

    const projectGroups = {};
    const sigParts = [];
    let hasAnyIds = false;
    let missingOrChanged = false;
    for (const card of cards) {
      const pid = card.getAttribute('data-ag-proj-id') || '';
      if (!pid) continue;
      const chatIds = parseIds(card.getAttribute('data-ag-proj-chat-ids'));
      const joined = chatIds.join(',');
      projectGroups[pid] = chatIds;
      sigParts.push(`${pid}:${joined}`);
      if (chatIds.length > 0) {
        hasAnyIds = true;
        if (gridCache.sigByProj.get(pid) !== joined) missingOrChanged = true;
      } else {
        gridCache.byProject[pid] = { totalTokens: 0, requests: 0 };
        gridCache.sigByProj.set(pid, '');
      }
    }

    applyGridBadges(view);
    if (!hasAnyIds || !desktopRpc.isAvailable() || (!missingOrChanged && now - gridCache.ts < CACHE_TTL_MS)) return;

    const sig = sigParts.sort().join('|');
    if (gridInFlightSig === sig) return;
    gridInFlightSig = sig;
    const seq = ++gridReqSeq;

    desktopRpc.studio.usage
      .get({ projectGroups, activeId: window.__ag_last_metrics?.cascadeId || '' })
      .then((res) => {
        if (disposed || seq !== gridReqSeq || !res?.ok || !res.byProject) return;
        Object.assign(gridCache.byProject, res.byProject);
        for (const [pid, ids] of Object.entries(projectGroups)) gridCache.sigByProj.set(pid, ids.join(','));
        gridCache.ts = Date.now();
        dispatchWindowCustomEvent('agy:projects-usage-updated', { byProject: { ...gridCache.byProject } });
        const curView = document.getElementById('ag-claude-projects-view');
        if (curView?.getAttribute('data-open') === 'true' && !curView.querySelector(`#${SLOT_ID}`)) applyGridBadges(curView);
      })
      .catch(() => {})
      .finally(() => {
        if (seq === gridReqSeq && gridInFlightSig === sig) gridInFlightSig = '';
      });
  }

  const offStudioPrefs = studioPrefs?.subscribe?.((nextPrefs) => {
    if (disposed) return;
    const nextDef = SPANS[nextPrefs.overviewUsageDefaultPeriod] ? nextPrefs.overviewUsageDefaultPeriod : 'day';
    let needRerender = false;
    if (nextDef !== lastDefaultPeriod) {
      lastDefaultPeriod = nextDef;
      uiState.period = nextDef;
      uiState.shift = 0;
      uiState.selectedBarIdx = null;
      saveUiState();
      needRerender = true;
    }
    const curZh = isZhUi();
    if (curZh !== lastIsZh) { lastIsZh = curZh; needRerender = true; }
    if (needRerender) {
      const target = readActiveDetailTarget();
      if (target) renderDetailCard(target);
    }
    sync();
  });

  function read(snapshot = null) {
    if (disposed) return null;
    const view = document.getElementById('ag-claude-projects-view');
    if (!view || view.getAttribute('data-open') !== 'true') return { open: false };
    const slot = view.querySelector(`#${SLOT_ID}`);
    return {
      open: true,
      view,
      slot,
      hasGrid: !slot && Boolean(view.querySelector('.ag-proj-grid')),
      curZh: snapshot ? snapshot.isZh : isZhUi(),
      now: snapshot ? snapshot.now : Date.now(),
    };
  }

  function write(snapshot = null, planArg = undefined) {
    if (disposed) return;
    const plan = planArg !== undefined ? planArg : read(snapshot);
    if (!plan) return;
    const langChanged = typeof plan.curZh === 'boolean' && plan.curZh !== lastIsZh;
    if (langChanged) lastIsZh = plan.curZh;
    if (!plan.open) {
      tooltip.hide();
      activeDetailKey = '';
      activeProjectId = '';
      return;
    }
    if (plan.slot) {
      const target = buildTarget(plan.view, plan.slot);
      if (target.projectId !== activeProjectId) {
        activeProjectId = target.projectId;
        uiState.shift = 0;
        uiState.selectedBarIdx = null;
      }
      const cached = detailCache.get(target.cacheKey);
      const needsRender =
        langChanged ||
        target.cacheKey !== activeDetailKey ||
        !detailCardEl ||
        detailCardEl.parentElement !== plan.slot ||
        !detailCardEl.isConnected;
      activeDetailKey = target.cacheKey;
      if (needsRender) renderDetailCard(target);
      else syncChatUsageBadges(plan.view, (target.chatIds.length === 0 ? EMPTY_DATA : cached?.data)?.byChat);
      if (target.chatIds.length > 0 && (!cached || plan.now - cached.ts >= CACHE_TTL_MS)) fetchDetailUsage(target, false);
      return;
    }
    if (plan.hasGrid) syncGridUsage(plan.view, plan.now);
  }

  function sync() { if (!disposed) write(null, read(null)); }

  const offProjectsRendered = bindWindowEvent('agy:projects-rendered', () => sync());
  const offProjectRefresh = bindWindowEvent('agy:project-usage-refresh', () => {
    if (disposed) return;
    const target = readActiveDetailTarget();
    if (target?.chatIds.length > 0) fetchDetailUsage(target, true);
  });

  function dispose() {
    if (disposed) return;
    disposed = true;
    gridReqSeq += 1;
    gridInFlightSig = '';
    offStudioPrefs?.();
    offProjectsRendered();
    offProjectRefresh();
    tooltip.dispose();
    if (detailCardEl) { try { detailCardEl.remove(); } catch {} detailCardEl = null; }
  }

  return { topics: ['composer', 'route', 'prefs'], read, write, sync, dispose };
}
