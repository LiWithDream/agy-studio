/**
 * Internalized Daily & Per-Model Token Usage Card for MAGA's Right Overview Panel.
 * Slim stacked bars (14d / 12w / 12m), floating hover tooltip, and incremental SQLite usage stats.
 */
import { markOwn } from '../core/dom.mjs';
import { isZhUi, L } from '../core/env.mjs';
import {
  anchorOverviewCard,
  bindWindowEvent,
  createUsageUiStateStore,
  isOverviewPanelOpen,
} from '../core/ui-helpers.mjs';
import { desktopRpc } from '../shared/rpc-client.mjs';
import {
  SPANS,
  fmtTokens,
  localDay,
  computeTotals,
  createModelColorResolver,
  buildUsageBody,
  buildUsageCardHeader,
  bindUsageCardShell,
  applyUsageCardAction,
  createSharedUsageTooltip,
} from './usage-card-core.mjs';

export function createOverviewUsageRuntime({ motionThemes, studioPrefs } = {}) {
  const CARD_ID = 'agy-ov-usage-card';
  const CACHE_TTL_MS = 25000;

  let disposed = false;
  let cardEl = null;
  let lastRenderSig = '';
  let lastDataRef = null;
  let usageData = null;
  let fetchInFlight = false;
  let lastFetchTs = 0;
  let lastRenderCtx = null;
  const lastTurnSigByCid = new Map();
  const colorForModel = createModelColorResolver(motionThemes);
  const tooltip = createSharedUsageTooltip();
  const { state: uiState, save: saveUiState, getDefaultPeriod } = createUsageUiStateStore({
    storageKey: 'agy_studio_usage_ui_v1',
    studioPrefs,
    validPeriods: SPANS,
  });
  let lastDefaultPeriod = getDefaultPeriod();
  let lastIsZh = isZhUi();

  function removeCardElement() {
    tooltip.hide();
    if (cardEl) { try { cardEl.remove(); } catch {} cardEl = null; }
    lastRenderSig = '';
    lastDataRef = null;
    lastRenderCtx = null;
  }

  const offStudioPrefs = studioPrefs?.subscribe?.((nextPrefs) => {
    if (disposed) return;
    if (nextPrefs.overviewUsageEnabled === false) { removeCardElement(); return; }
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
    if (needRerender && cardEl) renderCard();
    sync();
  });

  function renderCard() {
    if (!cardEl) return;
    tooltip.hide();
    const doc = cardEl.ownerDocument;
    const today = localDay();
    let todayTotals = usageData ? computeTotals(usageData, today) : null;
    let bodyEl = null;
    if (uiState.open) {
      const res = buildUsageBody({
        data: usageData,
        today,
        period: uiState.period,
        shift: uiState.shift,
        selectedBarIdx: uiState.selectedBarIdx,
        colorForModel,
        doc,
      });
      todayTotals = res.totals;
      lastRenderCtx = res.renderCtx;
      bodyEl = res.bodyEl;
    }
    const dataStamp = usageData
      ? `${usageData.generatedAt || ''}:${todayTotals?.today || 0}:${todayTotals?.all || 0}:${(usageData.days || []).length}`
      : 'loading';
    const nextSig = `${today}|${isZhUi() ? 'zh' : 'en'}|${uiState.open ? 1 : 0}|${uiState.period}|${uiState.shift}|${uiState.selectedBarIdx ?? ''}|${fetchInFlight ? 1 : 0}|${dataStamp}`;
    if (nextSig === lastRenderSig && lastDataRef === usageData) return;
    lastRenderSig = nextSig;
    lastDataRef = usageData;

    const hdrEl = buildUsageCardHeader({
      doc,
      open: uiState.open,
      title: L('用量统计', 'Token Usage'),
      badgeText: usageData && todayTotals ? `${L('今日', 'Today')} ${fmtTokens(todayTotals.today)}` : L('读取中…', 'Loading…'),
      refreshLabel: L('刷新用量统计', 'Refresh usage stats'),
      spinning: fetchInFlight,
    });
    cardEl.replaceChildren(...(bodyEl ? [hdrEl, bodyEl] : [hdrEl]));
  }

  function applyInteraction(act) {
    applyUsageCardAction(act, uiState, saveUiState, {
      onRender: renderCard,
      onToggleOpen: () => { renderCard(); if (uiState.open && !usageData) fetchUsage(false); },
      onRefresh: () => fetchUsage(true),
    });
  }

  function ensureCardElement() {
    if (cardEl) return cardEl;
    cardEl = document.createElement('section');
    cardEl.id = CARD_ID;
    cardEl.className = 'ag-ov-card agy-usage-card';
    markOwn(cardEl);
    cardEl.setAttribute('data-ov-card', 'usage');
    cardEl.setAttribute('data-ag-i18n-ignore', '1');
    bindUsageCardShell(cardEl, { onInteract: applyInteraction, tooltip, getRenderCtx: () => lastRenderCtx });
    renderCard();
    return cardEl;
  }

  function setRefreshSpin(spinning) {
    const svg = cardEl?.querySelector?.('[data-agy-usage-action="refresh"] svg');
    if (svg) svg.classList.toggle('ag-ov-spinning', Boolean(spinning));
  }

  function fetchUsage(force = false) {
    if (disposed || fetchInFlight || !desktopRpc.isAvailable()) return;
    if (!force && usageData && Date.now() - lastFetchTs < CACHE_TTL_MS) return;
    fetchInFlight = true;
    const shouldSpin = force || !usageData;
    if (shouldSpin) setRefreshSpin(true);
    let dataUpdated = false;
    desktopRpc.studio.usage
      .get({ force, activeId: window.__ag_last_metrics?.cascadeId || '' })
      .then((res) => {
        if (disposed || !res?.ok) return;
        usageData = res;
        lastFetchTs = Date.now();
        dataUpdated = true;
      })
      .finally(() => {
        fetchInFlight = false;
        if (disposed) return;
        if (dataUpdated || !usageData) renderCard();
        else if (shouldSpin) setRefreshSpin(false);
      });
  }

  function anchorCardInSections(sections) {
    if (!sections) return;
    anchorOverviewCard(sections, ensureCardElement(), sections.querySelector(':scope > [data-ov-card="quota"]'));
  }

  const offOverviewRendered = bindWindowEvent('agy:overview-rendered', () => {
    if (disposed || studioPrefs?.get?.()?.overviewUsageEnabled === false) return;
    const sections = document.getElementById('ag-claude-ov-sections');
    if (sections?.isConnected) anchorCardInSections(sections);
  });

  function read(snapshot = null) {
    if (disposed) return null;
    if (studioPrefs?.get?.()?.overviewUsageEnabled === false) return { enabled: false };
    if (!isOverviewPanelOpen(snapshot)) return { enabled: true, overviewOpen: false };
    return {
      enabled: true,
      overviewOpen: true,
      sections: document.getElementById('ag-claude-ov-sections'),
      curZh: snapshot ? snapshot.isZh : isZhUi(),
      metrics: snapshot ? snapshot.metrics : (typeof window !== 'undefined' ? window.__ag_last_metrics || null : null),
      now: snapshot ? snapshot.now : Date.now(),
    };
  }

  function write(snapshot = null, planArg = undefined) {
    if (disposed) return;
    const plan = planArg !== undefined ? planArg : read(snapshot);
    if (!plan) return;
    if (!plan.enabled) { removeCardElement(); return; }
    if (!plan.overviewOpen) { tooltip.hide(); return; }
    if (plan.curZh !== lastIsZh) { lastIsZh = plan.curZh; if (cardEl) renderCard(); }
    if (!plan.sections) return;
    anchorCardInSections(plan.sections);

    const m = plan.metrics;
    let turnChanged = false;
    if (m?.hasData && m?.stats) {
      const cid = String(m.cascadeId || '_default');
      const turnSig = `${m.stats.calls || 0}:${m.stats.turns || 0}:${m.stats.childCalls || 0}`;
      const prevSig = lastTurnSigByCid.get(cid);
      if (prevSig === undefined) {
        lastTurnSigByCid.set(cid, turnSig);
        if (m.stats.calls > 0 || m.stats.turns > 0) turnChanged = !usageData;
      } else if (prevSig !== turnSig) {
        lastTurnSigByCid.set(cid, turnSig);
        turnChanged = true;
      }
    }
    if (!usageData || turnChanged || plan.now - lastFetchTs >= CACHE_TTL_MS) fetchUsage(turnChanged);
  }

  function sync() { if (!disposed) write(null, read(null)); }

  function dispose() {
    if (disposed) return;
    disposed = true;
    offStudioPrefs?.();
    offOverviewRendered();
    tooltip.dispose();
    removeCardElement();
  }

  return { topics: ['overview', 'route', 'metrics', 'prefs'], read, write, sync, dispose };
}
