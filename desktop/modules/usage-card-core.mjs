/**
 * Shared token usage aggregation, Day/Week/Month stacked chart renderer,
 * and floating hover tooltip reused by Overview Usage and Project Detail Usage cards.
 */
import {
  markOwn, appendNode, bindEvent, dropAttr, elementById, nearest, newElement, readAttr, rectOf, writeAttr, actionButton,
  classDiv, classSpan, ATTR_AG_I18N_IGNORE, ATTR_VISIBLE, UI_AG_OV_CARD_BODY, UI_AG_OV_CARD_HDR, UI_AG_OV_HDR_TOGGLE,
  UI_AG_OV_MUTED_AG_OV_TABULAR,
} from '../core/dom.mjs';
import { isZhUi, L, isFiniteNumber, isNumeric, trimText } from '../core/env.mjs';
import { bindWindowEvent, createUsageUiStateStore, buildOverviewChevronSvg as buildChevronSvg, buildOverviewRefreshSvg as buildRefreshIconSvg } from '../core/ui-helpers.mjs';
import { createDomKit } from '../../studio/shared/dom-kit.mjs';

const UI_AGY_USAGE_EMPTY = 'agy-usage-empty';

export { buildChevronSvg, buildRefreshIconSvg };

export const TOOLTIP_ID = 'agy-usage-tooltip';
export const COUNTERS = ['uncached', 'cacheRead', 'cacheWrite', 'output'];
export const SPANS = { day: 14, week: 12, month: 12 };
export const KPI_TO_PERIOD = Object.freeze({ today: 'day', week: 'week', month: 'month' });
export const FALLBACK_PALETTE = ['#388bfd', '#e07b53', '#16a34a', '#d97706', '#8b5cf6', '#e14d67'];

const TIER_LABEL = {
  off: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', extra: 'Extra', max: 'Max', persistent: 'Persistent', thinking: 'Thinking',
};
const PAREN_TIER_RE = /^(.*?)\s*\((?:thinking[\s,/-]+)?(off|minimal|low|medium|high|xhigh|extra|max|persistent)(?:\s+thinking)?\)$/i;
const PAREN_THINK_RE = /^(.*?)\s*\((thinking)\)$/i;
const SLUG_TIER_RE = /^([^\s()]+?)(?:-thinking)?-(off|minimal|low|medium|high|xhigh|extra|max|persistent)(?:-thinking)?$/i;
const SLUG_THINK_RE = /^([^\s()]+)-(thinking)$/i;

export { escapeHtml as esc } from '../core/dom.mjs';

export function fmtTokens(n) {
  const v = Number(n || 0);
  if (!isFiniteNumber(v) || v <= 0) return '0';
  if (v >= 1e9) return `${(v / 1e9).toFixed(v >= 10e9 ? 1 : 2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(v >= 100e6 ? 0 : v >= 10e6 ? 1 : 2)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(v >= 100e3 ? 0 : 1)}k`;
  return String(Math.round(v));
}

export const exact = (v) => Number(v || 0).toLocaleString('en-US');
const pad = (v) => String(v).padStart(2, '0');
const toDate = (day) => new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10))));
const toDay = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const addDays = (day, n) => { const d = toDate(day); d.setUTCDate(d.getUTCDate() + n); return toDay(d); };
const addMonths = (month, n) => { const d = toDate(`${month}-01`); d.setUTCMonth(d.getUTCMonth() + n); return toDay(d).slice(0, 7); };
const weekStart = (day) => addDays(day, -((toDate(day).getUTCDay() + 6) % 7));
export const localDay = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const emptyParts = () => ({ requests: 0, uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
const addParts = (t, s = {}) => { t.requests += s.requests || 0; for (const k of COUNTERS) t[k] += s[k] || 0; };
export const tokensOf = (b = {}) => (b.uncached || 0) + (b.cacheRead || 0) + (b.cacheWrite || 0) + (b.output || 0);
export const reqFmt = (n) => (isZhUi() ? `${exact(n)} 次请求` : `${exact(n)} req`);

export function splitModelName(raw) {
  const trimmed = trimText(raw).replace(/^models\//i, '').trim();
  if (!trimmed) return { key: '', family: '', tier: '', isDisplay: false };
  let family = trimmed, tier = '';
  let match = PAREN_TIER_RE.exec(trimmed) || PAREN_THINK_RE.exec(trimmed);
  if (match && match[1].trim()) { family = match[1].trim(); tier = TIER_LABEL[match[2].toLowerCase()] || match[2]; } else if (!/\s/.test(trimmed)) {
    match = SLUG_TIER_RE.exec(trimmed) || SLUG_THINK_RE.exec(trimmed);
    if (match && match[1].length >= 2) { family = match[1]; tier = TIER_LABEL[match[2].toLowerCase()] || match[2]; }
  }
  return { key: family.toLowerCase().replace(/[\s._-]+/g, '-'), family, tier, isDisplay: /\s|[A-Z]/.test(family), };
}

export function createModelColorResolver(motionThemes) {
  return function colorForModel(name, rankIdx) {
    try { const c = motionThemes().dotColorFor(name || ''); if (c && c !== '#8e8e93') return c; } catch {}
    return FALLBACK_PALETTE[rankIdx % FALLBACK_PALETTE.length];
  };
}

export function computeTotals(data, today) {
  const week = weekStart(today), month = today.slice(0, 7);
  const parts = { today: emptyParts(), week: emptyParts(), month: emptyParts(), all: emptyParts() };
  if (data?.undated) addParts(parts.all, data.undated);
  let since = '';
  for (const day of data?.days || []) {
    addParts(parts.all, day);
    since ||= day.date;
    if (day.date > today) continue;
    if (day.date === today) addParts(parts.today, day);
    if (day.date >= week) addParts(parts.week, day);
    if (day.date.slice(0, 7) === month) addParts(parts.month, day);
  }
  return {
    today: tokensOf(parts.today), week: tokensOf(parts.week), month: tokensOf(parts.month), all: tokensOf(parts.all),
    since, parts,
  };
}

export function buildPeriodSpans(today, period, shift) {
  const count = SPANS[period] || 14;
  if (period === 'month') {
    const last = addMonths(today.slice(0, 7), count * shift);
    return Array.from({ length: count }, (_, i) => {
      const m = addMonths(last, i - count + 1);
      return { from: `${m}-01`, to: addDays(`${addMonths(m, 1)}-01`, -1), name: m, label: `${Number(m.slice(5))}` };
    });
  }
  const step = period === 'week' ? 7 : 1;
  const last = addDays(period === 'week' ? weekStart(today) : today, step * count * shift);
  return Array.from({ length: count }, (_, i) => {
    const from = addDays(last, step * (i - count + 1)), to = addDays(from, step - 1);
    return {
      from, to, name: from === to ? from : `${from.slice(5)} – ${to.slice(5)}`,
      fullName: from === to ? from : `${from} – ${to}`,
      label: period === 'week' ? `${Number(from.slice(5, 7))}/${Number(from.slice(8))}` : String(Number(from.slice(8))),
    };
  });
}

export function computeModelView(data, today, period, shift, colorForModel, selectedIndex = null) {
  const days = (data?.days || []).filter((d) => !(d.date > today));
  const allTime = new Map(), familyLabel = new Map();
  for (const day of days) {
    for (const m of day.models || []) {
      const parsed = splitModelName(m.name);
      allTime.set(parsed.key, (allTime.get(parsed.key) || 0) + tokensOf(m));
      const prev = familyLabel.get(parsed.key);
      if (!prev || (parsed.isDisplay && !prev.isDisplay) || (parsed.isDisplay === prev.isDisplay && parsed.family < prev.family)) {
        familyLabel.set(parsed.key, { name: parsed.family, isDisplay: parsed.isDisplay });
      }
    }
  }
  const ranked = [...allTime].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1)).map(([k]) => k);
  const slotOf = new Map(ranked.map((k, idx) => [k, idx]));
  const series = ranked.map((key, idx) => {
    const name = familyLabel.get(key)?.name ?? '';
    return {
      key, name,
      color: colorForModel(name, idx),
      ...emptyParts(),
      tiersMap: new Map(),
    };
  });
  const safeShift = Math.min(0, Number(shift) || 0);
  const bars = buildPeriodSpans(today, period, safeShift).map((s) => ({
    ...s,
    tokens: 0,
    ...emptyParts(),
    parts: series.map(() => 0),
  }));
  const pageParts = emptyParts();
  for (const day of days) {
    const bar = bars.find((b) => b.from <= day.date && day.date <= b.to);
    if (!bar) continue;
    for (const m of day.models || []) {
      const slot = slotOf.get(splitModelName(m.name).key);
      if (slot === undefined) continue;
      const tok = tokensOf(m);
      bar.parts[slot] += tok;
      bar.tokens += tok;
      addParts(bar, m);
      addParts(pageParts, m);
    }
  }
  let activeIndex;
  if (Number.isInteger(selectedIndex) && selectedIndex >= 0 && selectedIndex < bars.length) { activeIndex = selectedIndex; } else if (safeShift === 0) { activeIndex = Math.max(0, bars.length - 1); } else {
    let rightmost = -1;
    for (let i = bars.length - 1; i >= 0; i -= 1) { if (bars[i].tokens > 0) { rightmost = i; break; } }
    activeIndex = rightmost >= 0 ? rightmost : Math.max(0, bars.length - 1);
  }
  const activeBar = bars[activeIndex] || null;
  const isCurrentBucket = safeShift === 0 && activeIndex === bars.length - 1;
  if (activeBar) {
    for (const day of days) {
      if (day.date < activeBar.from || day.date > activeBar.to) continue;
      for (const m of day.models || []) {
        const parsed = splitModelName(m.name), slot = slotOf.get(parsed.key);
        if (slot === undefined) continue;
        const entry = series[slot];
        addParts(entry, m);
        const tb = entry.tiersMap.get(parsed.tier) || emptyParts();
        addParts(tb, m);
        entry.tiersMap.set(parsed.tier, tb);
      }
    }
  }

  const models = series
    .map((e) => ({
      name: e.name, color: e.color, requests: e.requests, uncached: e.uncached, cacheRead: e.cacheRead,
      cacheWrite: e.cacheWrite, output: e.output, tokens: tokensOf(e),
      tiers: [...e.tiersMap.entries()] .map(([tier, b]) => ({ tier, tokens: tokensOf(b), ...b })) .filter((t) => t.tokens > 0)
        .sort((a, b) => b.tokens - a.tokens),
    }))
    .filter((e) => e.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens);
  const first = bars[0], last = bars[bars.length - 1];
  const activeParts = activeBar
    ? { requests: activeBar.requests, uncached: activeBar.uncached, cacheRead: activeBar.cacheRead, cacheWrite: activeBar.cacheWrite, output: activeBar.output }
    : emptyParts();
  return {
    bars, series, max: Math.max(...bars.map((b) => b.tokens), 0), activeIndex, activeBar, isCurrentBucket,
    tokens: activeBar ? activeBar.tokens : 0, requests: activeBar ? activeBar.requests : 0, parts: activeParts,
    windowTokens: tokensOf(pageParts), windowRequests: pageParts.requests, windowParts: pageParts, models,
    range: `${period === 'month' ? first.name : first.from.slice(5)} – ${period === 'month' ? last.name : last.to.slice(5)}`,
    older: days.length > 0 && first.from > days[0].date, newer: safeShift < 0,
  };
}

export function resolveUsageInteraction(targetEl, cardEl) {
  if (!targetEl || (cardEl && !cardEl.contains(targetEl))) return null;
  const btn = nearest(targetEl, 'button');
  if (btn && (!cardEl || cardEl.contains(btn))) {
    const action = readAttr(btn, 'data-agy-usage-action');
    if (action === 'toggle' || action === 'refresh') return { type: action };
    if (action === 'reset-current') return { type: 'reset' };
    const period = readAttr(btn, 'data-agy-usage-period');
    if (period && SPANS[period]) return { type: 'period', period };
    const kpiKey = readAttr(btn, 'data-agy-usage-kpi');
    if (kpiKey && KPI_TO_PERIOD[kpiKey]) return { type: 'kpi', period: KPI_TO_PERIOD[kpiKey] };
    const shiftRaw = readAttr(btn, 'data-agy-usage-shift');
    if (shiftRaw !== null) {
      const delta = Number(shiftRaw);
      if (isFiniteNumber(delta) && delta !== 0) return { type: 'shift', delta };
    }
    return null;
  }
  const barEl = nearest(targetEl, '[data-agy-usage-bar]');
  if (barEl && (!cardEl || cardEl.contains(barEl))) {
    const index = Number(readAttr(barEl, 'data-agy-usage-bar'));
    if (Number.isInteger(index) && index >= 0) return { type: 'bar', index };
  }
  return null;
}

export function formatShareLabel(pct) {
  if (!isNumeric(pct) || !isFiniteNumber(pct) || pct <= 0) return '';
  return pct < 1 ? '<1%' : `${Math.min(100, Math.round(pct))}%`;
}

export function buildUsageCardHeader({
  doc, open, title, badgeText, extraRightEl = null, refreshLabel, spinning = false, showRefresh = true,
}) {
  const { h } = createDomKit(doc);
  return classDiv(h, UI_AG_OV_CARD_HDR, null,
    actionButton(h, { className: UI_AG_OV_HDR_TOGGLE, 'data-agy-usage-action': 'toggle' },
      buildChevronSvg(open, doc), h('span', null, title)
    ),
    classDiv(h, 'agy-usage-hdr-right', null, extraRightEl,
      classSpan(h, UI_AG_OV_MUTED_AG_OV_TABULAR, null, badgeText),
      showRefresh
        ? actionButton(h, { className: 'ag-ov-icon-btn', 'data-agy-usage-action': 'refresh', title: refreshLabel, 'aria-label': refreshLabel },
            buildRefreshIconSvg(spinning, doc)
          )
        : null
    )
  );
}

export function bindUsageCardShell(cardEl, { onInteract, tooltip, getRenderCtx }) {
  bindEvent(cardEl, 'click', (e) => { onInteract(resolveUsageInteraction(e.target, cardEl)); });
  bindEvent(cardEl, 'keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const barEl = nearest(e.target, '[data-agy-usage-bar]');
    if (!barEl || !cardEl.contains(barEl) || nearest(e.target, 'button')) return;
    const act = resolveUsageInteraction(barEl, cardEl);
    if (act?.type === 'bar') { e.preventDefault(); onInteract(act); }
  });
  tooltip.bindCardInteractions(cardEl, getRenderCtx);
}

export function applyUsageCardAction(act, uiState, saveUiState, { onRender, onToggleOpen, onRefresh }) {
  if (!act) return;
  if (act.type === 'toggle') {
    uiState.open = !uiState.open;
    saveUiState();
    onToggleOpen?.();
  } else if (act.type === 'refresh') { onRefresh?.(); } else if (act.type === 'period' || act.type === 'kpi') {
    uiState.period = act.period;
    uiState.shift = 0;
    uiState.selectedBarIdx = null;
    saveUiState();
    onRender?.();
  } else if (act.type === 'shift') {
    uiState.shift = Math.min(0, uiState.shift + act.delta);
    uiState.selectedBarIdx = null;
    onRender?.();
  } else if (act.type === 'bar') { uiState.selectedBarIdx = act.index; onRender?.(); } else if (act.type === 'reset') {
    uiState.shift = 0;
    uiState.selectedBarIdx = null;
    onRender?.();
  }
}

const PERIOD_COPY = {
  day: { cur: ['今日明细', 'Today'], reset: ['回到今日', 'Today'], empty: ['今日暂无用量', 'No usage today'], foot: ['今日', 'Today'] },
  week: { cur: ['本周明细', 'This Week'], reset: ['回到本周', 'This week'], empty: ['本周暂无用量', 'No usage this week'], foot: ['本周', 'Week'] },
  month: { cur: ['本月明细', 'This Month'], reset: ['回到本月', 'This month'], empty: ['本月暂无用量', 'No usage this month'], foot: ['本月', 'Month'] },
};

export function buildUsageBody({
  data, today, period, shift, selectedBarIdx = null, colorForModel, emptyText, loadingText, shareOfGlobalPct = null, doc,
}) {
  const { h } = createDomKit(doc);
  const totals = computeTotals(data, today);
  if (!data) {
    return {
      totals, renderCtx: null,
      bodyEl: classDiv(h, UI_AG_OV_CARD_BODY, null, classDiv(h, UI_AGY_USAGE_EMPTY, null, loadingText || L('正在统计本机对话用量…', 'Scanning local conversations…'))),
    };
  }
  if (!(data.days || []).length && !totals.all) {
    return {
      totals, renderCtx: null,
      bodyEl: classDiv(h, UI_AG_OV_CARD_BODY, null, classDiv(h, UI_AGY_USAGE_EMPTY, null, emptyText || L('暂无用量记录', 'No usage recorded yet'))),
    };
  }
  const view = computeModelView(data, today, period, shift, colorForModel, selectedBarIdx);
  const nameOf = (e) => e.name || L('未知模型', 'Unknown');
  const renderCtx = { totals, view, nameOf }, zh = isZhUi(), pCopy = PERIOD_COPY[period] || PERIOD_COPY.day;

  const kpi = (key, label, val) =>
    h(
      'button',
      {
        type: 'button', className: 'agy-usage-kpi', 'data-agy-usage-kpi': key, 'data-agy-tip-kpi': key,
        'aria-pressed': view.isCurrentBucket && KPI_TO_PERIOD[key] === period ? 'true' : 'false',
      },
      classSpan(h, 'agy-usage-kpi-lbl', null, label), classSpan(h, 'agy-usage-kpi-val', null, fmtTokens(val))
    );
  const stride = period === 'week' ? 3 : 2;
  const barEls = view.bars.map((item, idx) => {
    const pct = view.max > 0 && item.tokens > 0 ? Math.max(7, Math.round((item.tokens / view.max) * 100)) : 0;
    const colEl = item.tokens
      ? h(
          'div', { className: 'agy-usage-bar-stack', style: { height: `${pct}%` } },
          item.parts.map((tok, sIdx) =>
            tok ? h('i', { style: { flex: `${Math.max(1, Math.round((tok / item.tokens) * 1000))} 0 0`, background: view.series[sIdx].color } }) : null
          )
        )
      : classSpan(h, 'agy-usage-bar-zero', null);
    const showX = (view.bars.length - 1 - idx) % stride === 0, isActive = idx === view.activeIndex;
    return h(
      'div',
      {
        className: 'agy-usage-bar', role: 'button', tabindex: '0', 'data-agy-usage-bar': idx,
        'data-agy-tip-bar': idx, 'aria-label': item.fullName || item.name || '',
        'aria-pressed': isActive ? 'true' : 'false', 'data-agy-active': isActive ? '1' : null,
      },
      classDiv(h, 'agy-usage-bar-track', null, colEl),
      classSpan(h, 'agy-usage-bar-x', null, showX ? (period === 'month' && zh ? `${item.label}月` : item.label) : '')
    );
  });
  const activeBar = view.activeBar;
  let breakdownTitle = '', breakdownRightEl = null;
  if (view.isCurrentBucket) {
    breakdownTitle = L(...pCopy.cur);
    const meta = activeBar ? (period === 'day' ? activeBar.from.slice(5) : activeBar.name) : '';
    if (meta) breakdownRightEl = classSpan(h, 'agy-usage-breakdown-meta', null, meta);
  } else {
    const slotTag = activeBar ? (period === 'day' ? (zh ? activeBar.from.slice(5) : activeBar.from) : activeBar.name) : '';
    breakdownTitle = slotTag ? (zh ? `${slotTag} 明细` : slotTag) : L('区间明细', 'Selection');
    breakdownRightEl = actionButton(h, { className: 'agy-usage-reset-btn', 'data-agy-usage-action': 'reset-current' }, L(...pCopy.reset));
  }

  const modelsEl = view.models.length
    ? h(
        'div', { className: 'agy-usage-models' },
        view.models.map((entry, idx) => {
          const share = view.tokens > 0 ? Math.max(1, Math.round((entry.tokens / view.tokens) * 100)) : 0;
          return h(
            'div', { className: 'agy-usage-model-row', 'data-agy-tip-model': idx },
            classDiv(h, 'agy-usage-model-top', null,
              classSpan(h, 'agy-usage-model-left', null, h('span', { className: 'agy-usage-dot', style: { background: entry.color } }), classSpan(h, 'agy-usage-model-name', null, nameOf(entry))),
              classSpan(h, 'agy-usage-model-right', null, classSpan(h, 'agy-usage-model-share', null, `${share}%`), classSpan(h, 'agy-usage-model-tok', null, fmtTokens(entry.tokens)))
            ),
            classDiv(h, 'agy-usage-model-track', null, h('div', { className: 'agy-usage-model-fill', style: { width: `${share}%`, background: entry.color } }))
          );
        })
      )
    : classDiv(h, UI_AGY_USAGE_EMPTY, null, view.isCurrentBucket ? L(...pCopy.empty) : L('该时段暂无用量', 'No usage in this slot'));
  const segBtns = [['day', L('按日', 'D')], ['week', L('按周', 'W')], ['month', L('按月', 'M')]].map(([val, lbl]) =>
    actionButton(h, { 'data-agy-usage-period': val, 'aria-pressed': period === val ? 'true' : 'false' }, lbl)
  );
  const shareLbl = totals.all > 0 ? formatShareLabel(shareOfGlobalPct) : '';
  const shareEl = shareLbl ? classSpan(h, 'agy-usage-share-tag', null, ` · ${zh ? `占全局 ${shareLbl}` : `${shareLbl} of all`}`) : null;
  const footScope = view.isCurrentBucket ? L(...pCopy.foot) : L('已选', 'Selected');
  const bodyEl = h(
    'div', { className: UI_AG_OV_CARD_BODY },
    classDiv(h, 'agy-usage-kpi-grid', null, kpi('today', L('今日', 'Today'), totals.today), kpi('week', L('本周', 'Week'), totals.week), kpi('month', L('本月', 'Month'), totals.month)),
    classDiv(h, 'agy-usage-toolbar', null,
      h('span', { className: 'agy-usage-seg', 'data-lang': zh ? 'zh' : 'en', role: 'group' }, segBtns),
      classSpan(h, 'agy-usage-nav', null,
        actionButton(h, { 'data-agy-usage-shift': '-1', 'aria-label': L('更早', 'Older'), disabled: !view.older }, '‹'),
        classSpan(h, 'agy-usage-range', null, view.range),
        actionButton(h, { 'data-agy-usage-shift': '1', 'aria-label': L('更晚', 'Newer'), disabled: !view.newer }, '›')
      )
    ),
    h(
      'div', { className: 'agy-usage-chart', 'data-period': period },
      classDiv(h, 'agy-usage-chart-meta', null, classSpan(h, 'agy-usage-ymax', null, view.max > 0 ? fmtTokens(view.max) : '')),
      classDiv(h, 'agy-usage-plot', null,
        h('div', { className: 'agy-usage-grid', 'aria-hidden': 'true' }, classSpan(h, 'agy-usage-grid-line', null), classSpan(h, 'agy-usage-grid-line', null), classSpan(h, 'agy-usage-grid-line is-base', null)),
        classDiv(h, 'agy-usage-bars', null, barEls)
      )
    ),
    classDiv(h, 'agy-usage-breakdown', null, classDiv(h, 'agy-usage-breakdown-hdr', null, classSpan(h, 'agy-usage-breakdown-title', null, breakdownTitle), breakdownRightEl), modelsEl),
    classDiv(h, 'agy-usage-foot', null,
      h('span', null, `${footScope} ${fmtTokens(view.tokens)} · ${reqFmt(view.requests)}`),
      h('span', { 'data-agy-tip-kpi': 'all' }, `${L('累计', 'All')} ${fmtTokens(totals.all)}`, shareEl)
    )
  );
  return { totals, renderCtx, bodyEl };
}

function buildTooltipFragment(targetEl, renderCtx, doc) {
  if (!renderCtx) return null;
  const { h, fragment } = createDomKit(doc);
  const { totals, view, nameOf } = renderCtx;

  const kv = (k, v) => classDiv(h, 'agy-utt-kv', null, classSpan(h, 'agy-utt-k', null, k), classSpan(h, 'agy-utt-v', null, fmtTokens(v)));
  const tipRow = (dotStyle, name, tok, total) =>
    classDiv(h, 'agy-utt-row', null,
      classSpan(h, 'agy-utt-row-l', null, h('span', { className: 'agy-utt-dot', style: dotStyle }), classSpan(h, 'agy-utt-name', null, name)),
      classSpan(h, 'agy-utt-val', null, h('strong', null, fmtTokens(tok)), ` · ${Math.max(1, Math.round((tok / total) * 100))}%`)
    );
  const tipCard = (title, requests, tokens, rows, bucket) =>
    fragment(
      classDiv(h, 'agy-utt-hdr', null, classSpan(h, 'agy-utt-title', null, title), classSpan(h, 'agy-utt-sub', null, reqFmt(requests))),
      classDiv(h, 'agy-utt-total', null, h('b', null, fmtTokens(tokens)), classSpan(h, 'agy-utt-sub', null, `${exact(tokens)} tokens`)),
      rows?.length ? classDiv(h, 'agy-utt-list', null, rows) : null,
      classDiv(h, 'agy-utt-grid', null, kv(L('非缓存', 'Uncached'), bucket.uncached), kv(L('缓存读', 'Cache rd'), bucket.cacheRead), kv(L('缓存写', 'Cache wr'), bucket.cacheWrite), kv(L('输出', 'Output'), bucket.output))
    );
  const barIdx = readAttr(targetEl, 'data-agy-tip-bar');
  if (barIdx !== null) {
    const item = view.bars[Number(barIdx)];
    if (!item) return null;
    const heading = item.fullName || item.name;
    if (!item.tokens) {
      return fragment(
        classDiv(h, 'agy-utt-hdr', null, classSpan(h, 'agy-utt-title', null, heading)),
        classDiv(h, 'agy-utt-empty', null, L('该时段无用量记录', 'No token usage recorded'))
      );
    }
    const rows = item.parts .map((tok, sIdx) => ({ tok, s: view.series[sIdx] })) .filter((x) => x.tok > 0)
      .sort((a, b) => b.tok - a.tok)
      .map(({ tok, s }) => tipRow({ background: s.color }, nameOf(s), tok, item.tokens));
    return tipCard(heading, item.requests, item.tokens, rows, item);
  }
  const kpiKey = readAttr(targetEl, 'data-agy-tip-kpi');
  if (kpiKey && totals.parts[kpiKey]) {
    const titles = { today: L('今日用量', 'Today'), week: L('本周用量', 'This Week'), month: L('本月用量', 'This Month'), all: L('累计用量', 'All Time') };
    return tipCard(titles[kpiKey] || kpiKey, totals.parts[kpiKey].requests, totals[kpiKey] || 0, null, totals.parts[kpiKey]);
  }
  const modelIdx = readAttr(targetEl, 'data-agy-tip-model');
  if (modelIdx !== null) {
    const entry = view.models[Number(modelIdx)];
    if (!entry) return null;
    const rows = entry.tiers .filter((t) => t.tier || entry.tiers.length > 1)
      .map((t) => tipRow({ background: entry.color, opacity: '.75' }, t.tier || L('默认', 'Default'), t.tokens, entry.tokens));
    return tipCard(nameOf(entry), entry.requests, entry.tokens, rows, entry);
  }
  return null;
}

export function createSharedUsageTooltip() {
  let tooltipEl = null;

  function ensureTooltipEl() {
    if (tooltipEl && tooltipEl.isConnected) return tooltipEl;
    tooltipEl = elementById(TOOLTIP_ID);
    if (!tooltipEl && document.body) {
      tooltipEl = newElement('div', { id: TOOLTIP_ID, [ATTR_AG_I18N_IGNORE]: '1' });
      appendNode(document.body, tooltipEl);
    }
    if (tooltipEl) markOwn(tooltipEl);
    return tooltipEl;
  }

  function hide() { const el = tooltipEl || elementById(TOOLTIP_ID); if (el) dropAttr(el, ATTR_VISIBLE); }

  const offScroll = bindWindowEvent('scroll', hide, { capture: true, passive: true });
  const offResize = bindWindowEvent('resize', hide);

  function showFor(targetEl, renderCtx) {
    const tt = ensureTooltipEl();
    if (!tt) return;
    const frag = buildTooltipFragment(targetEl, renderCtx, tt.ownerDocument);
    if (!frag) { hide(); return; }
    tt.replaceChildren(frag);
    const r = rectOf(targetEl), ttW = tt.offsetWidth || 248, ttH = tt.offsetHeight || 136;
    const margin = 12;
    const left = Math.max(margin, Math.min(Math.round(r.left + r.width / 2 - ttW / 2), window.innerWidth - ttW - margin));
    let top = Math.round(r.top - ttH - 8);
    if (top < margin) top = Math.min(window.innerHeight - ttH - margin, Math.round(r.bottom + 8));
    tt.style.setProperty('--agy-tt-x', `${left}px`);
    tt.style.setProperty('--agy-tt-y', `${top}px`);
    writeAttr(tt, ATTR_VISIBLE, '1');
  }

  function bindCardInteractions(cardEl, getRenderCtx) {
    let activeTipTarget = null;
    bindEvent(cardEl, 'pointerover', (e) => {
      const target = nearest(e.target, '[data-agy-tip-bar], [data-agy-tip-kpi], [data-agy-tip-model]');
      if (!target || !cardEl.contains(target)) { if (activeTipTarget) { activeTipTarget = null; hide(); } return; }
      if (target !== activeTipTarget) { activeTipTarget = target; showFor(target, getRenderCtx()); }
    });
    bindEvent(cardEl, 'pointerleave', () => { activeTipTarget = null; hide(); });
  }

  function dispose() {
    offScroll();
    offResize();
    hide();
    if (tooltipEl) { try { tooltipEl.remove(); } catch {} tooltipEl = null; }
  }

  return { hide, showFor, bindCardInteractions, dispose };
}

export function usagePreferences(storageKey, studioPrefs) {
  const { state, save, getDefaultPeriod } = createUsageUiStateStore({ storageKey, studioPrefs, validPeriods: SPANS });
  let lastDefault = getDefaultPeriod();
  function updatePeriod(prefs) {
    const next = SPANS[prefs.overviewUsageDefaultPeriod] ? prefs.overviewUsageDefaultPeriod : 'day';
    if (next === lastDefault) return false;
    lastDefault = state.period = next;
    state.shift = 0;
    state.selectedBarIdx = null;
    save();
    return true;
  }
  return { state, save, updatePeriod };
}

export function createUsageSection(id, className, shell, overview = false) {
  const card = document.createElement('section');
  card.id = id;
  card.className = className + ' agy-usage-card';
  markOwn(card);
  if (overview) card.setAttribute('data-ov-card', 'usage');
  card.setAttribute(ATTR_AG_I18N_IGNORE, '1');
  bindUsageCardShell(card, shell);
  return card;
}
