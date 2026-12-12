/**
 * AGY Studio Remote PWA — Codex Engine Overview Panel (Quota, Service Status, Projects, Active/Todo Summary)
 * Strict invariant: Pure-DOM (el/clearNode only), zero unsafe HTML sinks, zero inline style strings.
 */
import { btnSm, clearNode, createSvgIcon, div, el, formatRelativeTime, kvRow, pill, span } from './ui-helpers.mjs';

const isArr = Array.isArray, normSlash = (p) => String(p || '').trim().replace(/\\/g, '/');

function formatChineseResetCountdown(resetsAt, nowMs = Date.now()) {
  if (resetsAt == null || resetsAt === '') return '';
  let targetMs = typeof resetsAt === 'string' ? Date.parse(resetsAt) : NaN;
  if (typeof resetsAt !== 'string') {
    const n = Number(resetsAt);
    if (Number.isFinite(n) && n > 0) targetMs = n > 1e12 ? n : n > 1e9 ? n * 1000 : nowMs + n * 1000;
  }
  if (!Number.isFinite(targetMs)) return '';
  const diffSec = Math.floor((targetMs - nowMs) / 1000);
  if (diffSec <= 0) return '即将重置';
  const totalMins = Math.ceil(diffSec / 60);
  if (totalMins < 60) return `${totalMins}分钟后重置`;
  const hours = Math.floor(totalMins / 60), mins = totalMins % 60;
  if (hours < 24) return `${hours}小时${mins ? `${mins}分钟` : ''}后重置`;
  const days = Math.floor(hours / 24), remHours = hours % 24;
  return `${days}天${remHours ? `${remHours}小时` : ''}后重置`;
}

function shortenPath(rawPath) {
  const norm = normSlash(rawPath);
  if (!norm) return '';
  const parts = norm.split('/').filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : norm;
}

function buildQuotaWindowRow(win) {
  const rawPct = win?.remainingPercent ?? (win?.usedPercent !== undefined ? 100 - Number(win.usedPercent) : null);
  const valid = rawPct != null && Number.isFinite(Number(rawPct)), clamped = valid ? Math.max(0, Math.min(100, Math.round(Number(rawPct)))) : 0;
  const resetText = formatChineseResetCountdown(win?.resetsAtMs ?? win?.resetAt ?? win?.resetsAt);
  const fillEl = el('div', { className: 'rc-meter-fill', 'data-tone': valid && clamped <= 15 ? 'warn' : 'accent' });
  fillEl.style.width = `${clamped}%`;
  return div('rc-meter-row rc-codex-quota-win', div('rc-meter-top', span('rc-meter-label', String(win?.label || win?.windowKey || '额度窗口')), span('rc-meter-val', valid ? `${clamped}%${resetText ? ` · ${resetText}` : ''}` : '--')), div('rc-meter-track', fillEl));
}

const ovCard = (title, right, ...body) => el('section', { className: 'rc-ov-card' }, div('rc-ov-card-head', el('strong', { className: 'rc-ov-card-title', text: title }), right), ...body);

function renderQuotaCard(overview, onRefresh, refreshing = false) {
  const quota = overview?.quota || null, sourceStr = String(quota?.source || ''), isLoveapp = sourceStr.includes('loveapp'), isLocal = sourceStr.includes('local');
  const fetchedText = quota?.fetchedAt ? formatRelativeTime(quota.fetchedAt) : '';
  const refreshBtn = btnSm('rc-ov-refresh-btn', null, (ev) => { ev?.currentTarget?.setAttribute?.('data-spinning', 'true'); onRefresh?.(); }, { 'data-spinning': refreshing ? 'true' : 'false', 'aria-busy': refreshing ? 'true' : 'false', 'aria-label': '刷新 Codex 额度', title: '刷新 Codex 额度' }, span('rc-ov-refresh-ico', null, { 'aria-hidden': 'true' }, createSvgIcon('refresh', { size: 12 })), span('', '刷新'));
  const headRight = div('rc-dock-group', sourceStr ? pill(isLoveapp ? 'loveapp' : '本机', isLoveapp ? 'info' : 'neutral') : null, fetchedText ? span('rc-ov-muted', fetchedText) : null, refreshBtn);
  const body = div('rc-ov-card-stack'), accounts = isArr(quota?.accounts) ? quota.accounts : [], errMsg = String(overview?.quotaError || quota?.error || '').trim();
  if (errMsg && !accounts.length) body.appendChild(el('div', { className: 'rc-action-banner', 'data-tone': 'danger', text: `额度获取失败：${errMsg}` }));
  else if (!accounts.length) body.appendChild(div('rc-convo-meta', '暂未获取到 Codex 账号额度数据，可点击刷新重试。'));
  else {
    if (errMsg) body.appendChild(div('rc-ov-muted', `提示：${errMsg}`));
    for (const acct of accounts) {
      if (!acct) continue;
      const credits = Number(acct.resetCredits || 0), windows = isArr(acct.windows) ? acct.windows : [];
      const acctBadges = div('rc-studio-pills', acct.planName ? pill(String(acct.planName), 'info') : null, pill(acct.open ? '开放中' : isLocal ? '本机登录' : '未开放', acct.open ? 'ok' : isLocal ? 'info' : 'neutral'), credits > 0 ? pill(`重置券 x${credits}`, 'warn') : null);
      body.appendChild(div('rc-codex-quota-acct', div('rc-ov-card-head', el('strong', { className: 'rc-ov-pool-name', text: String(acct.customName || acct.displayName || acct.emailHint || 'Codex 账号') }), acctBadges), windows.length ? div('rc-ov-pool', ...windows.map(buildQuotaWindowRow)) : div('rc-ov-muted', '暂无有效额度窗口')));
    }
  }
  return ovCard('Codex 账号额度', headRight, body);
}

function getStatusPillMeta(codexState) {
  const attached = 'hostAttached' in (codexState || {}) ? Boolean(codexState.hostAttached) : ['running', 'ready', 'connected'].includes(String(codexState?.status || ''));
  if (attached) return { label: 'CDP 已挂载', tone: 'ok', online: true };
  if (codexState?.status === 'starting') return { label: '连接中', tone: 'warn', online: false };
  if (codexState?.status === 'error') return { label: '异常 · 只读离线', tone: 'danger', online: false };
  return { label: '只读离线', tone: 'warn', online: false };
}

function renderServiceStatusCard(codexState, role, onReconnect) {
  const stMeta = getStatusPillMeta(codexState), port = codexState?.cdpPort || codexState?.overview?.cdpPort || codexState?.desktopUi?.cdpPort || 0;
  const winTitle = String(codexState?.desktopWindowTitle || codexState?.desktopUi?.windowTitle || codexState?.overview?.windowTitle || '');
  const account = codexState?.account || codexState?.overview?.account || null, emailText = String(account?.email || account?.displayName || account?.accountId || '未登录/未知');
  const caps = codexState?.capabilities || codexState?.overview?.capabilities || {}, isOnline = stMeta.online;
  const capPills = div('rc-studio-pills', pill('项目', (caps.projectsApi ?? caps.projects) !== false && isOnline ? 'ok' : 'neutral'), pill('计划', (caps.planModeApi ?? caps.plan) !== false && (codexState?.collaborationModes?.length > 0 || isOnline) ? 'ok' : 'neutral'), pill('队列', (caps.nativeQueueApi ?? caps.queue) !== false && isOnline ? 'ok' : 'neutral'));
  const actions = (role === 'steer' || role === 'admin') && typeof onReconnect === 'function' ? div('rc-inbox-card-actions', btnSm('is-primary', '重新挂载桌面 CDP', () => onReconnect())) : null;
  return ovCard('Codex 桌面 CDP 状态', pill(stMeta.label, stMeta.tone), codexState?.statusError ? el('div', { className: 'rc-action-banner', 'data-tone': 'danger', text: String(codexState.statusError) }) : null, div('rc-ov-kv-list', kvRow('挂载端口', span('rc-mono', port ? String(port) : '--')), winTitle ? kvRow('桌面窗口', span('', winTitle)) : null, kvRow('本机账号', span('', emailText)), kvRow('能力支持', capPills)), actions);
}

function countProjectThreads(proj, threads) {
  if (Number.isInteger(proj?.threadCount)) return proj.threadCount;
  let count = 0;
  const pid = String(proj?.id || ''), roots = isArr(proj?.roots) ? proj.roots.map((r) => normSlash(r?.path || r).toLowerCase()).filter(Boolean) : proj?.path ? [normSlash(proj.path).toLowerCase()] : [];
  for (const t of threads) {
    if (!t) continue;
    if (pid && t.projectId === pid) { count += 1; continue; }
    const cwd = normSlash(t.cwd).toLowerCase();
    if (cwd && roots.some((rt) => cwd === rt || cwd.startsWith(`${rt}/`))) count += 1;
  }
  return count;
}

function renderProjectsCard(codexState, onSelectProject) {
  const projects = isArr(codexState?.projects) ? codexState.projects : [], threads = isArr(codexState?.threads) ? codexState.threads : [], selectedId = String(codexState?.selectedProjectId || '');
  const card = ovCard(`Codex 项目目录 (${projects.length})`, selectedId ? btnSm('', '清除筛选', () => onSelectProject?.('')) : null);
  if (!projects.length) { card.appendChild(div('rc-convo-meta', '暂未注册 Codex 项目目录。')); return card; }
  const list = div('rc-ov-proj-list');
  for (const proj of projects) {
    if (!proj) continue;
    const pid = String(proj.id || ''), isSelected = Boolean(selectedId && pid && selectedId === pid);
    const rawPath = proj.shortPath || proj.path || (isArr(proj.roots) ? proj.roots[0]?.path || proj.roots[0] : ''), pick = () => onSelectProject?.(isSelected ? '' : pid);
    list.appendChild(el('div', { className: 'rc-ov-proj-item', 'data-selected': isSelected ? 'true' : 'false', onClick: pick }, div('rc-convo-top', span('rc-ov-proj-name', String(proj.name || shortenPath(rawPath) || '未命名项目')), div('rc-dock-group', pill(`${countProjectThreads(proj, threads)} 会话`), btnSm('', isSelected ? '取消' : '筛选', (ev) => { ev?.stopPropagation?.(); pick(); }))), rawPath ? div('rc-mono rc-ov-muted', shortenPath(rawPath)) : null));
  }
  card.appendChild(list);
  return card;
}

function renderActiveTodoCard(codexState, onSelectThread) {
  const threads = isArr(codexState?.threads) ? codexState.threads : [], queuesByThread = codexState?.queuesByThread || {}, pendingByThread = Object.create(null);
  for (const item of isArr(codexState?.inbox?.items) ? codexState.inbox.items : []) if (item?.state === 'pending' && item.threadId) pendingByThread[item.threadId] = (pendingByThread[item.threadId] || 0) + 1;
  const rows = [];
  for (const t of threads) {
    if (!t?.id) continue;
    const isRunning = Boolean(t.turnActive || t.activeTurnId || String(t.status || '').toUpperCase() === 'RUNNING'), waiting = Math.max(Number(t.waitingCount || 0), pendingByThread[t.id] || 0), queued = isArr(queuesByThread[t.id]) ? queuesByThread[t.id].length : Number(t.queuedCount || 0);
    if (isRunning || t.backgroundRunning || waiting || queued) rows.push({ thread: t, isRunning, waiting, queued });
  }
  const card = ovCard('运行中与待办汇总', pill(`${rows.length} 项`, rows.length ? 'info' : 'neutral'));
  if (!rows.length) { card.appendChild(div('rc-convo-meta', '当前没有运行中、待办或排队中的 Codex 会话。')); return card; }
  const list = div('rc-ov-proj-list');
  for (const r of rows) {
    const t = r.thread;
    list.appendChild(el('div', { className: 'rc-ov-proj-item', onClick: () => onSelectThread?.(t.id) }, div('rc-convo-top', span('rc-ov-proj-name', String(t.title || t.preview || t.id)), btnSm('', '进入', (ev) => { ev?.stopPropagation?.(); onSelectThread?.(t.id); })), div('rc-studio-pills', r.isRunning ? pill('运行中', 'info') : null, t.backgroundRunning ? pill('后台', 'info') : null, r.waiting > 0 ? pill(`待办 ${r.waiting}`, 'danger') : null, r.queued > 0 ? pill(`排队 ${r.queued}`, 'warn') : null)));
  }
  card.appendChild(list);
  return card;
}

export function renderCodexOverviewPanel(container, { codexState = null, role = 'observe', onRefresh = null, onReconnect = null, onRestart = null, onSelectProject = null, onSelectThread = null } = {}) {
  if (!container) return;
  clearNode(container);
  container.appendChild(div('rc-overview-body', renderQuotaCard(codexState?.overview || null, onRefresh, Boolean(codexState?.overviewRefreshing)), renderServiceStatusCard(codexState, role, onReconnect || onRestart), renderProjectsCard(codexState, onSelectProject), renderActiveTodoCard(codexState, onSelectThread)));
}
