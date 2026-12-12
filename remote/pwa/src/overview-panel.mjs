/**
 * AGY Studio Remote PWA — Right Overview Panel (Studio Workbench + Mobile Overview Tab)
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import { formatCompactTokens } from './studio-panel.mjs';
import {
  appendNodes,
  btn,
  btnSm,
  clearNode,
  copyTextWithFeedback,
  createSvgIcon,
  div,
  el,
  formatPresetBadge,
  formatResetCountdown,
  kvRow,
  normalizeRunStatus,
  normalizeWsStatus,
  pill,
  span,
} from './ui-helpers.mjs';

const cardEl = (title, ...headRight) => (
  (...body) => el('section', { className: 'rc-ov-card' }, div('rc-ov-card-head', el('strong', { className: 'rc-ov-card-title', text: title }), ...headRight), ...body)
);

function buildMeterRow(label, pct, { resetSec = null, tone = 'blue', fillColor = '' } = {}) {
  const validPct = pct !== null && pct !== undefined && Number.isFinite(Number(pct));
  const clamped = validPct ? Math.max(0, Math.min(100, Math.round(Number(pct)))) : 0;
  const resetText = formatResetCountdown(resetSec);
  const metaText = validPct ? `${clamped}%${resetText ? ` · ${resetText}` : ''}` : '--';
  const isLow = validPct && clamped <= 15;
  const fillStyle = !isLow && fillColor ? { width: `${clamped}%`, backgroundColor: fillColor } : { width: `${clamped}%` };

  return div(
    'rc-meter-row',
    div('rc-meter-top', span('rc-meter-label', label), span('rc-meter-val', metaText)),
    div('rc-meter-track', el('div', { className: 'rc-meter-fill', 'data-tone': isLow ? 'warn' : tone, style: fillStyle }))
  );
}

function hasFiniteQuotaPool(pool) {
  return Boolean(
    pool &&
      typeof pool === 'object' &&
      ((pool.fiveHourRemainingPct !== null &&
        pool.fiveHourRemainingPct !== undefined &&
        Number.isFinite(Number(pool.fiveHourRemainingPct))) ||
        (pool.weeklyRemainingPct !== null &&
          pool.weeklyRemainingPct !== undefined &&
          Number.isFinite(Number(pool.weeklyRemainingPct))))
  );
}

function formatCodexPoolLabel(codexPlanType) {
  const raw = typeof codexPlanType === 'string' ? codexPlanType.trim() : '';
  return raw ? `GPT (${raw.charAt(0).toUpperCase()}${raw.slice(1).toLowerCase()})` : 'GPT (Codex)';
}

function renderQuotaCard(quota) {
  const body = div('rc-ov-card-stack');
  const pools = [
    ['Claude', quota?.claude, 'accent', ''],
    ['Gemini', quota?.gemini, 'blue', ''],
    [formatCodexPoolLabel(quota?.codexPlanType), quota?.codex, 'ok', '#10A37F'],
  ];
  for (const [name, pool, tone, fillColor] of pools) {
    if (hasFiniteQuotaPool(pool)) {
      body.appendChild(
        div(
          'rc-ov-pool',
          div('rc-ov-pool-name', name),
          buildMeterRow('5 小时剩余', pool.fiveHourRemainingPct, { resetSec: pool.fiveHourResetSec, tone, fillColor }),
          buildMeterRow('周配额剩余', pool.weeklyRemainingPct, { resetSec: pool.weeklyResetSec, tone, fillColor })
        )
      );
    }
  }
  if (body.childNodes.length === 0) body.appendChild(div('rc-convo-meta', '等待宿主同步模型配额…'));
  return cardEl('配额与窗口', quota?.tierName ? pill(quota.tierName, 'info') : null)(body);
}

function renderUsageCard(todayUsage, { usageDays = [], usageRange = 'day', onChangeUsageRange = null, onRefresh = null, refreshing = false } = {}) {
  const days = Array.isArray(usageDays) ? usageDays : [];
  const mode = usageRange === '30d' ? '30d' : usageRange === '7d' ? '7d' : 'day';
  const sliced = mode === '30d' ? days.slice(-30) : mode === '7d' ? days.slice(-7) : [];

  let totalTokens = Number(todayUsage?.totalTokens || 0), requests = Number(todayUsage?.requests || 0);
  let uncached = Number(todayUsage?.uncached || 0), cacheRead = Number(todayUsage?.cacheRead || 0), output = Number(todayUsage?.output || 0);
  if (mode !== 'day' && sliced.length > 0) {
    totalTokens = requests = uncached = cacheRead = output = 0;
    for (const d of sliced) {
      totalTokens += Number(d?.totalTokens || 0); requests += Number(d?.requests || 0);
      uncached += Number(d?.uncached || 0); cacheRead += Number(d?.cacheRead || 0); output += Number(d?.output || 0);
    }
  }

  const inputTotal = uncached + cacheRead;
  const hitPct = inputTotal > 0 ? Math.round((cacheRead / inputTotal) * 100) : 0;
  const denom = Math.max(1, uncached + cacheRead + output);
  const cacheWidth = Math.round((cacheRead / denom) * 100), uncachedWidth = Math.round((uncached / denom) * 100), outputWidth = Math.max(0, 100 - cacheWidth - uncachedWidth);

  const rangeButtons = days.length > 1 && onChangeUsageRange
    ? div('rc-usage-tabs', ...[['day', '今日'], ['7d', '7天'], ['30d', '30天']].map(([id, label]) => btn('rc-usage-tab', label, () => onChangeUsageRange(id), { 'aria-pressed': mode === id ? 'true' : 'false' })))
    : span('rc-ov-muted', todayUsage?.date || '今天');

  const kpiValEl = span('rc-ov-kpi', `${formatCompactTokens(totalTokens)} tok`);
  const kpiMetaEl = span('rc-ov-muted', `${requests} req${inputTotal > 0 ? ` · 缓存 ${hitPct}%` : ''}`);
  const legendCacheText = el('span', { text: `缓存读 ${formatCompactTokens(cacheRead)}` });
  const legendUncachedText = el('span', { text: `未缓存 ${formatCompactTokens(uncached)}` });
  const legendOutputText = el('span', { text: `输出 ${formatCompactTokens(output)}` });

  const setSummaryMetrics = ({ labelPrefix = '', tot = totalTokens, req = requests, c = cacheRead, u = uncached, o = output }) => {
    const inp = c + u, hit = inp > 0 ? Math.round((c / inp) * 100) : 0;
    kpiValEl.textContent = `${formatCompactTokens(tot)} tok`;
    kpiMetaEl.textContent = `${labelPrefix ? `${labelPrefix} · ` : ''}${req} req${inp > 0 ? ` · 缓存 ${hit}%` : ''}`;
    legendCacheText.textContent = `缓存读 ${formatCompactTokens(c)}`;
    legendUncachedText.textContent = `未缓存 ${formatCompactTokens(u)}`;
    legendOutputText.textContent = `输出 ${formatCompactTokens(o)}`;
  };

  let trendChart = null;
  if (mode !== 'day' && sliced.length > 0) {
    const maxDayTok = Math.max(1, ...sliced.map((d) => Number(d?.totalTokens || 0)));
    const gridEl = el('div', { className: 'rc-usage-grid', 'aria-hidden': 'true' }, div('rc-usage-grid-line'), div('rc-usage-grid-line'), div('rc-usage-grid-line'), div('rc-usage-grid-line is-base'), span('rc-usage-max-tick', formatCompactTokens(maxDayTok)));
    const barsRow = el('div', { className: 'rc-usage-bars', 'data-range': mode }), colNodes = [];
    const clearActiveCol = () => { for (const n of colNodes) n.removeAttribute('data-active'); setSummaryMetrics({}); };

    for (const d of sliced) {
      const tok = Number(d?.totalTokens || 0), reqs = Number(d?.requests || 0), heightPct = tok > 0 ? Math.max(4, Math.round((tok / maxDayTok) * 100)) : 0;
      const dCache = Number(d?.cacheRead || 0), dUncached = Number(d?.uncached || 0), dOutput = Number(d?.output || 0), dDenom = Math.max(1, dCache + dUncached + dOutput);
      const cPct = Math.round((dCache / dDenom) * 100), uPct = Math.round((dUncached / dDenom) * 100), oPct = Math.max(0, 100 - cPct - uPct), label = String(d?.date || '').slice(5);
      const colNode = el(
        'div',
        { className: 'rc-usage-col', tabindex: '0', role: 'button', 'aria-label': `${d?.date || ''}: ${formatCompactTokens(tok)} tok, ${reqs} req` },
        div('rc-usage-col-track', tok > 0
          ? el('div', { className: 'rc-usage-col-bar', style: { height: `${heightPct}%` } },
              el('div', { className: 'rc-usage-col-seg is-output', style: { height: `${oPct}%` } }),
              el('div', { className: 'rc-usage-col-seg is-uncached', style: { height: `${uPct}%` } }),
              el('div', { className: 'rc-usage-col-seg is-cache', style: { height: `${cPct}%` } })
            )
          : div('rc-usage-col-zero')),
        mode === '7d' ? span('rc-usage-col-label', label) : null
      );
      const activateCol = () => {
        for (const n of colNodes) if (n === colNode) n.setAttribute('data-active', 'true'); else n.removeAttribute('data-active');
        setSummaryMetrics({ labelPrefix: label || d?.date || '', tot: tok, req: reqs, c: dCache, u: dUncached, o: dOutput });
      };
      for (const evName of ['pointerenter', 'focus', 'click']) colNode.addEventListener(evName, activateCol);
      colNodes.push(colNode); barsRow.appendChild(colNode);
    }

    const chartWrap = el('div', { className: 'rc-usage-chart', 'data-range': mode }, gridEl, barsRow);
    chartWrap.addEventListener('pointerleave', clearActiveCol);
    chartWrap.addEventListener('focusout', (ev) => { if (!chartWrap.contains(ev?.relatedTarget)) clearActiveCol(); });
    trendChart = chartWrap;
  }

  const refreshBtn = typeof onRefresh === 'function'
    ? btnSm('rc-ov-refresh-btn', null, (ev) => { ev?.currentTarget?.setAttribute?.('data-spinning', 'true'); onRefresh(); }, { 'data-spinning': refreshing ? 'true' : 'false', 'aria-busy': refreshing ? 'true' : 'false', 'aria-label': '刷新用量与配额', title: '刷新用量与配额' }, span('rc-ov-refresh-ico', null, { 'aria-hidden': 'true' }, createSvgIcon('refresh', { size: 13 })))
    : null;
  const headRight = refreshBtn ? div('rc-dock-group', rangeButtons, refreshBtn) : rangeButtons;
  return cardEl(mode === 'day' ? '今日用量' : mode === '7d' ? '近 7 天用量' : '近 30 天用量', headRight)(
    div('rc-ov-kpi-row', kpiValEl, kpiMetaEl),
    trendChart || div('rc-usage-bar',
      el('div', { className: 'rc-usage-seg is-cache', style: { width: `${totalTokens > 0 ? cacheWidth : 0}%` } }),
      el('div', { className: 'rc-usage-seg is-uncached', style: { width: `${totalTokens > 0 ? uncachedWidth : 0}%` } }),
      el('div', { className: 'rc-usage-seg is-output', style: { width: `${totalTokens > 0 ? outputWidth : 0}%` } })
    ),
    div('rc-ov-legend',
      ...[['is-cache', legendCacheText], ['is-uncached', legendUncachedText], ['is-output', legendOutputText]].map(([cls, node]) =>
        span('rc-ov-legend-item', null, null, span(`rc-ov-legend-dot ${cls}`), node)
      )
    )
  );
}

function renderActiveSessionCard({ overview, selectedConvo, snapshot, wsStatus, hostAttached, globalPreset, deviceName, role, onCopyId, onOpenProjectGit = null }) {
  const cid = selectedConvo?.id || snapshot?.cascadeId || '';
  if (!cid) {
    const wsInfo = normalizeWsStatus(wsStatus), presetInfo = formatPresetBadge(globalPreset);
    return cardEl('终端连接与宿主', pill(wsInfo.label, wsInfo.tone))(
      div('rc-ov-kv-list',
        kvRow('宿主', span('', hostAttached ? 'CDP 在线' : '磁盘只读'), 'rc-ov-kv', ''),
        kvRow('权限策略', span('', presetInfo.label), 'rc-ov-kv', ''),
        kvRow('本机角色', span('', `${deviceName || '已配对设备'} (${role || 'observe'})`), 'rc-ov-kv', '')
      )
    );
  }

  const runInfo = normalizeRunStatus(snapshot?.status ?? selectedConvo?.status), wtMeta = overview?.worktreeByCid?.[cid] || null;
  const activeMeta = overview?.activeCascade?.cascadeId === cid ? overview.activeCascade : null;
  const stepsCount = Math.max(Number(selectedConvo?.stepCount || 0), Array.isArray(snapshot?.steps) ? snapshot.steps.length : 0);
  const ctxPct = activeMeta?.metrics?.ctxLimit > 0 ? Math.round(Number(activeMeta.metrics.ctxPct || 0)) : null;

  const copyBtn = btn('rc-code-copy', '复制 ID', () => {
    if (typeof onCopyId === 'function') onCopyId(cid, copyBtn);
    else copyTextWithFeedback(copyBtn, cid, { idleText: '复制 ID', doneText: '已复制' });
  });

  const pills = div(
    'rc-studio-pills',
    pill(runInfo.label, runInfo.tone),
    pill(`${stepsCount} 步`),
    ctxPct !== null ? pill(`上下文 ${ctxPct}%`) : null,
    wtMeta?.branch ? pill(`⎇ ${wtMeta.branch}`, 'info') : null,
    activeMeta?.opusGate?.proposal ? pill('Opus Gate 待核', 'warn') : null,
    activeMeta?.autoCompact?.pending ? pill('待 Compact', 'warn') : null
  );

  const nameMatches = !wtMeta?.projectId && wtMeta?.repoName && Array.isArray(overview?.projects) ? overview.projects.filter((p) => p && p.name === wtMeta.repoName) : [];
  const matchedRepoId = wtMeta?.projectId || (nameMatches.length === 1 ? nameMatches[0].id || '' : '');
  const repoNode = wtMeta?.repoName
    ? onOpenProjectGit && matchedRepoId
      ? btn('rc-ov-session-repo', `仓库: ${wtMeta.repoName} · Git →`, () => onOpenProjectGit({ projectId: matchedRepoId }), { title: '查看该仓库 Git 状态与 Diff' })
      : div('rc-convo-meta', `仓库: ${wtMeta.repoName}`)
    : null;

  return cardEl('当前会话', copyBtn)(div('rc-ov-session-title', selectedConvo?.title || selectedConvo?.summary || cid), div('rc-mono rc-ov-muted', cid.slice(0, 18)), pills, repoNode);
}

function renderProjectsOverviewCard({ overview, selectedProjectId = '', onSelectProject, onOpenProjectGit = null }) {
  const projects = Array.isArray(overview?.projects) ? overview.projects : [];
  const card = cardEl(`项目与 Worktree (${projects.length})`, selectedProjectId ? btnSm('', '清除筛选', () => onSelectProject?.('')) : null)();

  if (projects.length === 0) { card.appendChild(div('rc-convo-meta', '暂未发现已授权项目目录。')); return card; }

  const list = div('rc-ov-proj-list');
  for (const proj of projects) {
    const isSelected = Boolean(selectedProjectId && selectedProjectId === proj.id), wtList = Array.isArray(proj.worktrees) ? proj.worktrees : [];
    const wtChips = div('rc-studio-pills', ...wtList.slice(0, 4).map((wt) => {
      const label = wt.branch || wt.name || 'worktree';
      return pill(wt.isMain ? (label === 'main' ? 'main' : `${label} (main)`) : label, wt.isMain ? 'neutral' : 'info');
    }), wtList.length > 4 ? pill(`+${wtList.length - 4}`) : null);

    list.appendChild(
      el(
        'div',
        { className: 'rc-ov-proj-item', 'data-selected': isSelected ? 'true' : 'false' },
        div('rc-convo-top', span('rc-ov-proj-name', proj.name || 'Project'), div('rc-dock-group',
          proj.isGitRepo && onOpenProjectGit ? btnSm('', 'Git', () => onOpenProjectGit({ projectId: proj.id }), { title: '查看该项目 Git 状态与 Diff' }) : null,
          btnSm('', isSelected ? '取消' : '筛选', () => onSelectProject?.(isSelected ? '' : proj.id))
        )),
        proj.shortPath ? div('rc-mono rc-ov-muted', proj.shortPath) : null,
        wtList.length > 0 ? wtChips : null
      )
    );
  }
  card.appendChild(list);
  return card;
}

export function renderOverviewPanel(container, { overview = null, selectedConvo = null, snapshot = null, wsStatus = 'disconnected', hostAttached = false, globalPreset = null, deviceName = '', role = 'observe', selectedProjectId = '', usageRange = 'day', onChangeUsageRange = null, onRefresh = null, refreshing = false, onSelectProject = null, onOpenProjectGit = null, onCopyId = null } = {}) {
  if (!container) return;
  clearNode(container);
  const body = div('rc-overview-body');
  appendNodes(body, renderQuotaCard(overview?.quota || null), renderUsageCard(overview?.todayUsage || null, { usageDays: overview?.usageDays || [], usageRange, onChangeUsageRange, onRefresh, refreshing }), renderActiveSessionCard({ overview, selectedConvo, snapshot, wsStatus, hostAttached, globalPreset, deviceName, role, onCopyId, onOpenProjectGit }), renderProjectsOverviewCard({ overview, selectedProjectId, onSelectProject, onOpenProjectGit }));
  container.appendChild(body);
}
