/**
 * Shared token usage aggregation, Day/Week/Month stacked chart renderer,
 * and floating hover tooltip reused by Overview Usage and Project Detail Usage cards.
 */
import { markOwn } from '../core/dom.mjs';
import { isZhUi, L } from '../core/env.mjs';
import {
  bindWindowEvent,
  buildOverviewChevronSvg as buildChevronSvg,
  buildOverviewRefreshSvg as buildRefreshIconSvg,
} from '../core/ui-helpers.mjs';
import { createDomKit } from '../shared/dom-kit.mjs';

export { buildChevronSvg, buildRefreshIconSvg };

export const TOOLTIP_ID = 'agy-usage-tooltip';
export const COUNTERS = ['uncached', 'cacheRead', 'cacheWrite', 'output'];
export const SPANS = { day: 14, week: 12, month: 12 };
export const KPI_TO_PERIOD = Object.freeze({ today: 'day', week: 'week', month: 'month' });
export const FALLBACK_PALETTE = ['#388bfd', '#e07b53', '#16a34a', '#d97706', '#8b5cf6', '#e14d67'];

const TIER_LABEL = {
  off: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium',
  high: 'High', xhigh: 'XHigh', extra: 'Extra', max: 'Max', thinking: 'Thinking',
};
const PAREN_TIER_RE = /^(.*?)\s*\((?:thinking[\s,/-]+)?(off|minimal|low|medium|high|xhigh|extra|max)(?:\s+thinking)?\)$/i;
const PAREN_THINK_RE = /^(.*?)\s*\((thinking)\)$/i;
const SLUG_TIER_RE = /^([^\s()]+?)(?:-thinking)?-(off|minimal|low|medium|high|xhigh|extra|max)(?:-thinking)?$/i;
const SLUG_THINK_RE = /^([^\s()]+)-(thinking)$/i;

export function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function fmtTokens(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v <= 0) return '0';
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
  const trimmed = String(raw || '').trim().replace(/^models\//i, '').trim();
  if (!trimmed) return { key: '', family: '', tier: '', isDisplay: false };
  let family = trimmed;
  let tier = '';
  let match = PAREN_TIER_RE.exec(trimmed) || PAREN_THINK_RE.exec(trimmed);
  if (match && match[1].trim()) {
    family = match[1].trim();
    tier = TIER_LABEL[match[2].toLowerCase()] || match[2];
  } else if (!/\s/.test(trimmed)) {
    match = SLUG_TIER_RE.exec(trimmed) || SLUG_THINK_RE.exec(trimmed);
    if (match && match[1].length >= 2) {
      family = match[1];
      tier = TIER_LABEL[match[2].toLowerCase()] || match[2];
    }
  }
  return {
    key: family.toLowerCase().replace(/[\s._-]+/g, '-'),
    family,
    tier,
    isDisplay: /\s|[A-Z]/.test(family),
  };
}

export function createModelColorResolver(motionThemes) {
  return function colorForModel(name, rankIdx) {
    try {
      const c = motionThemes().dotColorFor(name || '');
      if (c && c !== '#8e8e93') return c;
    } catch {}
    return FALLBACK_PALETTE[rankIdx % FALLBACK_PALETTE.length];
  };
}

export function computeTotals(data, today) {
  const week = weekStart(today);
  const month = today.slice(0, 7);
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
    today: tokensOf(parts.today),
    week: tokensOf(parts.week),
    month: tokensOf(parts.month),
    all: tokensOf(parts.all),
    since,
    parts,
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
    const from = addDays(last, step * (i - count + 1));
    const to = addDays(from, step - 1);
    return {
      from,
      to,
      name: from === to ? from : `${from.slice(5)} – ${to.slice(5)}`,
      fullName: from === to ? from : `${from} – ${to}`,
      label: period === 'week' ? `${Number(from.slice(5, 7))}/${Number(from.slice(8))}` : String(Number(from.slice(8))),
    };
  });
}

export function computeModelView(data, today, period, shift, colorForModel, selectedIndex = null) {
  const days = (data?.days || []).filter((d) => !(d.date > today));
  const allTime = new Map();
  const familyLabel = new Map();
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
  const MAX_SLOTS = 6;
  const slotOf = new Map(ranked.map((k, idx) => [k, Math.min(idx, MAX_SLOTS)]));

  const series = Array.from({ length: MAX_SLOTS + 1 }, (_, idx) => {
    const key = idx < MAX_SLOTS ? ranked[idx] : null;
    const name = key === null ? null : (key === undefined ? undefined : familyLabel.get(key)?.name ?? '');
    return {
      key,
      name,
      color: key === null ? 'rgba(142, 142, 147, 0.65)' : colorForModel(name, idx),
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
  if (Number.isInteger(selectedIndex) && selectedIndex >= 0 && selectedIndex < bars.length) {
    activeIndex = selectedIndex;
  } else if (safeShift === 0) {
    activeIndex = Math.max(0, bars.length - 1);
  } else {
    let rightmost = -1;
    for (let i = bars.length - 1; i >= 0; i -= 1) {
      if (bars[i].tokens > 0) { rightmost = i; break; }
    }
    activeIndex = rightmost >= 0 ? rightmost : Math.max(0, bars.length - 1);
  }

  const activeBar = bars[activeIndex] || null;
  const isCurrentBucket = safeShift === 0 && activeIndex === bars.length - 1;

  if (activeBar) {
    for (const day of days) {
      if (day.date < activeBar.from || day.date > activeBar.to) continue;
      for (const m of day.models || []) {
        const parsed = splitModelName(m.name);
        const slot = slotOf.get(parsed.key);
        if (slot === undefined) continue;
        const entry = series[slot];
        addParts(entry, m);
        if (slot < MAX_SLOTS) {
          const tb = entry.tiersMap.get(parsed.tier) || emptyParts();
          addParts(tb, m);
          entry.tiersMap.set(parsed.tier, tb);
        }
      }
    }
  }

  const models = series
    .map((e) => ({
      name: e.name,
      color: e.color,
      requests: e.requests,
      uncached: e.uncached,
      cacheRead: e.cacheRead,
      cacheWrite: e.cacheWrite,
      output: e.output,
      tokens: tokensOf(e),
      tiers: [...e.tiersMap.entries()]
        .map(([tier, b]) => ({ tier, tokens: tokensOf(b), ...b }))
        .filter((t) => t.tokens > 0)
        .sort((a, b) => b.tokens - a.tokens),
    }))
    .filter((e) => e.tokens > 0)
    .sort((a, b) => (a.name === null) - (b.name === null) || b.tokens - a.tokens);

  const first = bars[0];
  const last = bars[bars.length - 1];
  const activeParts = activeBar
    ? { requests: activeBar.requests, uncached: activeBar.uncached, cacheRead: activeBar.cacheRead, cacheWrite: activeBar.cacheWrite, output: activeBar.output }
    : emptyParts();

  return {
    bars,
    series,
    max: Math.max(...bars.map((b) => b.tokens), 0),
    activeIndex,
    activeBar,
    isCurrentBucket,
    tokens: activeBar ? activeBar.tokens : 0,
    requests: activeBar ? activeBar.requests : 0,
    parts: activeParts,
    windowTokens: tokensOf(pageParts),
    windowRequests: pageParts.requests,
    windowParts: pageParts,
    models,
    range: `${period === 'month' ? first.name : first.from.slice(5)} – ${period === 'month' ? last.name : last.to.slice(5)}`,
    older: days.length > 0 && first.from > days[0].date,
    newer: safeShift < 0,
  };
}

export function resolveUsageInteraction(targetEl, cardEl) {
  if (!targetEl || (cardEl && !cardEl.contains(targetEl))) return null;
  const btn = targetEl.closest?.('button');
  if (btn && (!cardEl || cardEl.contains(btn))) {
    const action = btn.getAttribute('data-agy-usage-action');
    if (action === 'toggle' || action === 'refresh') return { type: action };
    if (action === 'reset-current') return { type: 'reset' };
    const period = btn.getAttribute('data-agy-usage-period');
    if (period && SPANS[period]) return { type: 'period', period };
    const kpiKey = btn.getAttribute('data-agy-usage-kpi');
    if (kpiKey && KPI_TO_PERIOD[kpiKey]) return { type: 'kpi', period: KPI_TO_PERIOD[kpiKey] };
    const shiftRaw = btn.getAttribute('data-agy-usage-shift');
    if (shiftRaw !== null) {
      const delta = Number(shiftRaw);
      if (Number.isFinite(delta) && delta !== 0) return { type: 'shift', delta };
    }
    return null;
  }
  const barEl = targetEl.closest?.('[data-agy-usage-bar]');
  if (barEl && (!cardEl || cardEl.contains(barEl))) {
    const index = Number(barEl.getAttribute('data-agy-usage-bar'));
    if (Number.isInteger(index) && index >= 0) return { type: 'bar', index };
  }
  return null;
}

export function formatShareLabel(pct) {
  if (typeof pct !== 'number' || !Number.isFinite(pct) || pct <= 0) return '';
  return pct < 1 ? '<1%' : `${Math.min(100, Math.round(pct))}%`;
}

export function buildUsageCardHeader({
  doc,
  open,
  title,
  badgeText,
  extraRightEl = null,
  refreshLabel,
  spinning = false,
  showRefresh = true,
}) {
  const { h } = createDomKit(doc);
  return h(
    'div',
    { className: 'ag-ov-card-hdr' },
    h(
      'button',
      { type: 'button', className: 'ag-ov-hdr-toggle', 'data-agy-usage-action': 'toggle' },
      buildChevronSvg(open, doc),
      h('span', null, title)
    ),
    h(
      'div',
      { className: 'agy-usage-hdr-right' },
      extraRightEl,
      h('span', { className: 'ag-ov-muted ag-ov-tabular' }, badgeText),
      showRefresh
        ? h(
            'button',
            {
              type: 'button',
              className: 'ag-ov-icon-btn',
              'data-agy-usage-action': 'refresh',
              title: refreshLabel,
              'aria-label': refreshLabel,
            },
            buildRefreshIconSvg(spinning, doc)
          )
        : null
    )
  );
}

export function bindUsageCardShell(cardEl, { onInteract, tooltip, getRenderCtx }) {
  cardEl.addEventListener('click', (e) => {
    onInteract(resolveUsageInteraction(e.target, cardEl));
  });
  cardEl.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const barEl = e.target?.closest?.('[data-agy-usage-bar]');
    if (!barEl || !cardEl.contains(barEl) || e.target?.closest?.('button')) return;
    const act = resolveUsageInteraction(barEl, cardEl);
    if (act?.type === 'bar') {
      e.preventDefault();
      onInteract(act);
    }
  });
  tooltip.bindCardInteractions(cardEl, getRenderCtx);
}

export function applyUsageCardAction(act, uiState, saveUiState, { onRender, onToggleOpen, onRefresh }) {
  if (!act) return;
  if (act.type === 'toggle') {
    uiState.open = !uiState.open;
    saveUiState();
    onToggleOpen?.();
  } else if (act.type === 'refresh') {
    onRefresh?.();
  } else if (act.type === 'period' || act.type === 'kpi') {
    uiState.period = act.period;
    uiState.shift = 0;
    uiState.selectedBarIdx = null;
    saveUiState();
    onRender?.();
  } else if (act.type === 'shift') {
    uiState.shift = Math.min(0, uiState.shift + act.delta);
    uiState.selectedBarIdx = null;
    onRender?.();
  } else if (act.type === 'bar') {
    uiState.selectedBarIdx = act.index;
    onRender?.();
  } else if (act.type === 'reset') {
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
  data,
  today,
  period,
  shift,
  selectedBarIdx = null,
  colorForModel,
  emptyText,
  loadingText,
  shareOfGlobalPct = null,
  doc,
}) {
  const { h } = createDomKit(doc);
  const totals = computeTotals(data, today);
  if (!data) {
    return {
      totals,
      renderCtx: null,
      bodyEl: h('div', { className: 'ag-ov-card-body' }, h('div', { className: 'agy-usage-empty' }, loadingText || L('正在统计本机对话用量…', 'Scanning local conversations…'))),
    };
  }
  if (!(data.days || []).length && !totals.all) {
    return {
      totals,
      renderCtx: null,
      bodyEl: h('div', { className: 'ag-ov-card-body' }, h('div', { className: 'agy-usage-empty' }, emptyText || L('暂无用量记录', 'No usage recorded yet'))),
    };
  }

  const view = computeModelView(data, today, period, shift, colorForModel, selectedBarIdx);
  const nameOf = (e) => (e.name === null ? L('其他模型', 'Other') : e.name || L('未知模型', 'Unknown'));
  const renderCtx = { totals, view, nameOf };
  const zh = isZhUi();
  const pCopy = PERIOD_COPY[period] || PERIOD_COPY.day;

  const kpi = (key, label, val) =>
    h(
      'button',
      {
        type: 'button',
        className: 'agy-usage-kpi',
        'data-agy-usage-kpi': key,
        'data-agy-tip-kpi': key,
        'aria-pressed': view.isCurrentBucket && KPI_TO_PERIOD[key] === period ? 'true' : 'false',
      },
      h('span', { className: 'agy-usage-kpi-lbl' }, label),
      h('span', { className: 'agy-usage-kpi-val' }, fmtTokens(val))
    );

  const stride = period === 'week' ? 3 : 2;
  const barEls = view.bars.map((item, idx) => {
    const pct = view.max > 0 && item.tokens > 0 ? Math.max(7, Math.round((item.tokens / view.max) * 100)) : 0;
    const colEl = item.tokens
      ? h(
          'div',
          { className: 'agy-usage-bar-stack', style: { height: `${pct}%` } },
          item.parts.map((tok, sIdx) =>
            tok ? h('i', { style: { flex: `${Math.max(1, Math.round((tok / item.tokens) * 1000))} 0 0`, background: view.series[sIdx].color } }) : null
          )
        )
      : h('span', { className: 'agy-usage-bar-zero' });
    const showX = (view.bars.length - 1 - idx) % stride === 0;
    const isActive = idx === view.activeIndex;
    return h(
      'div',
      {
        className: 'agy-usage-bar',
        role: 'button',
        tabindex: '0',
        'data-agy-usage-bar': idx,
        'data-agy-tip-bar': idx,
        'aria-label': item.fullName || item.name || '',
        'aria-pressed': isActive ? 'true' : 'false',
        'data-agy-active': isActive ? '1' : null,
      },
      h('div', { className: 'agy-usage-bar-track' }, colEl),
      h('span', { className: 'agy-usage-bar-x' }, showX ? (period === 'month' && zh ? `${item.label}月` : item.label) : '')
    );
  });

  const activeBar = view.activeBar;
  let breakdownTitle = '';
  let breakdownRightEl = null;
  if (view.isCurrentBucket) {
    breakdownTitle = L(...pCopy.cur);
    const meta = activeBar ? (period === 'day' ? activeBar.from.slice(5) : activeBar.name) : '';
    if (meta) breakdownRightEl = h('span', { className: 'agy-usage-breakdown-meta' }, meta);
  } else {
    const slotTag = activeBar ? (period === 'day' ? (zh ? activeBar.from.slice(5) : activeBar.from) : activeBar.name) : '';
    breakdownTitle = slotTag ? (zh ? `${slotTag} 明细` : slotTag) : L('区间明细', 'Selection');
    breakdownRightEl = h('button', { type: 'button', className: 'agy-usage-reset-btn', 'data-agy-usage-action': 'reset-current' }, L(...pCopy.reset));
  }

  const modelsEl = view.models.length
    ? h(
        'div',
        { className: 'agy-usage-models' },
        view.models.map((entry, idx) => {
          const share = view.tokens > 0 ? Math.max(1, Math.round((entry.tokens / view.tokens) * 100)) : 0;
          return h(
            'div',
            { className: 'agy-usage-model-row', 'data-agy-tip-model': idx },
            h(
              'div',
              { className: 'agy-usage-model-top' },
              h('span', { className: 'agy-usage-model-left' }, h('span', { className: 'agy-usage-dot', style: { background: entry.color } }), h('span', { className: 'agy-usage-model-name' }, nameOf(entry))),
              h('span', { className: 'agy-usage-model-right' }, h('span', { className: 'agy-usage-model-share' }, `${share}%`), h('span', { className: 'agy-usage-model-tok' }, fmtTokens(entry.tokens)))
            ),
            h('div', { className: 'agy-usage-model-track' }, h('div', { className: 'agy-usage-model-fill', style: { width: `${share}%`, background: entry.color } }))
          );
        })
      )
    : h('div', { className: 'agy-usage-empty' }, view.isCurrentBucket ? L(...pCopy.empty) : L('该时段暂无用量', 'No usage in this slot'));

  const segBtns = [['day', L('按日', 'D')], ['week', L('按周', 'W')], ['month', L('按月', 'M')]].map(([val, lbl]) =>
    h('button', { type: 'button', 'data-agy-usage-period': val, 'aria-pressed': period === val ? 'true' : 'false' }, lbl)
  );
  const shareLbl = totals.all > 0 ? formatShareLabel(shareOfGlobalPct) : '';
  const shareEl = shareLbl ? h('span', { className: 'agy-usage-share-tag' }, ` · ${zh ? `占全局 ${shareLbl}` : `${shareLbl} of all`}`) : null;
  const footScope = view.isCurrentBucket ? L(...pCopy.foot) : L('已选', 'Selected');

  const bodyEl = h(
    'div',
    { className: 'ag-ov-card-body' },
    h('div', { className: 'agy-usage-kpi-grid' }, kpi('today', L('今日', 'Today'), totals.today), kpi('week', L('本周', 'Week'), totals.week), kpi('month', L('本月', 'Month'), totals.month)),
    h(
      'div',
      { className: 'agy-usage-toolbar' },
      h('span', { className: 'agy-usage-seg', 'data-lang': zh ? 'zh' : 'en', role: 'group' }, segBtns),
      h(
        'span',
        { className: 'agy-usage-nav' },
        h('button', { type: 'button', 'data-agy-usage-shift': '-1', 'aria-label': L('更早', 'Older'), disabled: !view.older }, '‹'),
        h('span', { className: 'agy-usage-range' }, view.range),
        h('button', { type: 'button', 'data-agy-usage-shift': '1', 'aria-label': L('更晚', 'Newer'), disabled: !view.newer }, '›')
      )
    ),
    h(
      'div',
      { className: 'agy-usage-chart', 'data-period': period },
      h('div', { className: 'agy-usage-chart-meta' }, h('span', { className: 'agy-usage-ymax' }, view.max > 0 ? fmtTokens(view.max) : '')),
      h(
        'div',
        { className: 'agy-usage-plot' },
        h('div', { className: 'agy-usage-grid', 'aria-hidden': 'true' }, h('span', { className: 'agy-usage-grid-line' }), h('span', { className: 'agy-usage-grid-line' }), h('span', { className: 'agy-usage-grid-line is-base' })),
        h('div', { className: 'agy-usage-bars' }, barEls)
      )
    ),
    h('div', { className: 'agy-usage-breakdown' }, h('div', { className: 'agy-usage-breakdown-hdr' }, h('span', { className: 'agy-usage-breakdown-title' }, breakdownTitle), breakdownRightEl), modelsEl),
    h(
      'div',
      { className: 'agy-usage-foot' },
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

  const kv = (k, v) => h('div', { className: 'agy-utt-kv' }, h('span', { className: 'agy-utt-k' }, k), h('span', { className: 'agy-utt-v' }, fmtTokens(v)));
  const tipRow = (dotStyle, name, tok, total) =>
    h(
      'div',
      { className: 'agy-utt-row' },
      h('span', { className: 'agy-utt-row-l' }, h('span', { className: 'agy-utt-dot', style: dotStyle }), h('span', { className: 'agy-utt-name' }, name)),
      h('span', { className: 'agy-utt-val' }, h('strong', null, fmtTokens(tok)), ` · ${Math.max(1, Math.round((tok / total) * 100))}%`)
    );
  const tipCard = (title, requests, tokens, rows, bucket) =>
    fragment(
      h('div', { className: 'agy-utt-hdr' }, h('span', { className: 'agy-utt-title' }, title), h('span', { className: 'agy-utt-sub' }, reqFmt(requests))),
      h('div', { className: 'agy-utt-total' }, h('b', null, fmtTokens(tokens)), h('span', { className: 'agy-utt-sub' }, `${exact(tokens)} tokens`)),
      rows?.length ? h('div', { className: 'agy-utt-list' }, rows) : null,
      h('div', { className: 'agy-utt-grid' }, kv(L('非缓存', 'Uncached'), bucket.uncached), kv(L('缓存读', 'Cache rd'), bucket.cacheRead), kv(L('缓存写', 'Cache wr'), bucket.cacheWrite), kv(L('输出', 'Output'), bucket.output))
    );

  const barIdx = targetEl.getAttribute('data-agy-tip-bar');
  if (barIdx !== null) {
    const item = view.bars[Number(barIdx)];
    if (!item) return null;
    const heading = item.fullName || item.name;
    if (!item.tokens) {
      return fragment(
        h('div', { className: 'agy-utt-hdr' }, h('span', { className: 'agy-utt-title' }, heading)),
        h('div', { className: 'agy-utt-empty' }, L('该时段无用量记录', 'No token usage recorded'))
      );
    }
    const rows = item.parts
      .map((tok, sIdx) => ({ tok, s: view.series[sIdx] }))
      .filter((x) => x.tok > 0)
      .sort((a, b) => b.tok - a.tok)
      .map(({ tok, s }) => tipRow({ background: s.color }, nameOf(s), tok, item.tokens));
    return tipCard(heading, item.requests, item.tokens, rows, item);
  }

  const kpiKey = targetEl.getAttribute('data-agy-tip-kpi');
  if (kpiKey && totals.parts[kpiKey]) {
    const titles = { today: L('今日用量', 'Today'), week: L('本周用量', 'This Week'), month: L('本月用量', 'This Month'), all: L('累计用量', 'All Time') };
    return tipCard(titles[kpiKey] || kpiKey, totals.parts[kpiKey].requests, totals[kpiKey] || 0, null, totals.parts[kpiKey]);
  }

  const modelIdx = targetEl.getAttribute('data-agy-tip-model');
  if (modelIdx !== null) {
    const entry = view.models[Number(modelIdx)];
    if (!entry) return null;
    const rows = entry.tiers
      .filter((t) => t.tier || entry.tiers.length > 1)
      .map((t) => tipRow({ background: entry.color, opacity: '.75' }, t.tier || L('默认', 'Default'), t.tokens, entry.tokens));
    return tipCard(nameOf(entry), entry.requests, entry.tokens, rows, entry);
  }
  return null;
}

export function createSharedUsageTooltip() {
  let tooltipEl = null;

  function ensureTooltipEl() {
    if (tooltipEl && tooltipEl.isConnected) return tooltipEl;
    tooltipEl = document.getElementById(TOOLTIP_ID);
    if (!tooltipEl && document.body) {
      tooltipEl = document.createElement('div');
      tooltipEl.id = TOOLTIP_ID;
      tooltipEl.setAttribute('data-ag-i18n-ignore', '1');
      document.body.appendChild(tooltipEl);
    }
    if (tooltipEl) markOwn(tooltipEl);
    return tooltipEl;
  }

  function hide() {
    const el = tooltipEl || document.getElementById(TOOLTIP_ID);
    if (el) el.removeAttribute('data-visible');
  }

  const offScroll = bindWindowEvent('scroll', hide, { capture: true, passive: true });
  const offResize = bindWindowEvent('resize', hide);

  function showFor(targetEl, renderCtx) {
    const tt = ensureTooltipEl();
    if (!tt) return;
    const frag = buildTooltipFragment(targetEl, renderCtx, tt.ownerDocument);
    if (!frag) { hide(); return; }
    tt.replaceChildren(frag);

    const r = targetEl.getBoundingClientRect();
    const ttW = tt.offsetWidth || 248;
    const ttH = tt.offsetHeight || 136;
    const margin = 12;
    const left = Math.max(margin, Math.min(Math.round(r.left + r.width / 2 - ttW / 2), window.innerWidth - ttW - margin));
    let top = Math.round(r.top - ttH - 8);
    if (top < margin) top = Math.min(window.innerHeight - ttH - margin, Math.round(r.bottom + 8));

    tt.style.setProperty('--agy-tt-x', `${left}px`);
    tt.style.setProperty('--agy-tt-y', `${top}px`);
    tt.setAttribute('data-visible', '1');
  }

  function bindCardInteractions(cardEl, getRenderCtx) {
    let activeTipTarget = null;
    cardEl.addEventListener('pointerover', (e) => {
      const target = e.target?.closest?.('[data-agy-tip-bar], [data-agy-tip-kpi], [data-agy-tip-model]');
      if (!target || !cardEl.contains(target)) {
        if (activeTipTarget) { activeTipTarget = null; hide(); }
        return;
      }
      if (target !== activeTipTarget) {
        activeTipTarget = target;
        showFor(target, getRenderCtx());
      }
    });
    cardEl.addEventListener('pointerleave', () => { activeTipTarget = null; hide(); });
  }

  function dispose() {
    offScroll();
    offResize();
    hide();
    if (tooltipEl) {
      try { tooltipEl.remove(); } catch {}
      tooltipEl = null;
    }
  }

  return { hide, showFor, bindCardInteractions, dispose };
}
