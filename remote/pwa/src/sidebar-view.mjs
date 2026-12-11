/**
 * AGY Studio Remote PWA — Sidebar Filter Chips, Approvals Queue & Conversation List
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import {
  activateFocusTrap,
  btn,
  clearNode,
  collectPendingApprovals,
  createSvgIcon,
  el,
  filterConversations,
  formatRelativeTime,
  getEffectiveWaitingCount,
  hasBackgroundTasks,
  isRunningStatus,
  normalizeRunStatus,
  releaseFocusTrap,
} from './ui-helpers.mjs';
import { computeRemoteInboxBadgeCount } from './inbox-view.mjs';

export function getEffectiveSidebarProjects(state) {
  const tapList = Array.isArray(state?.tapProjects) ? state.tapProjects : [];
  const ovList = Array.isArray(state?.studioOverview?.projects) ? state.studioOverview.projects : [];
  const ovById = new Map(ovList.filter((p) => p && p.id).map((p) => [p.id, p]));
  const ovByName = new Map(ovList.filter((p) => p && p.name).map((p) => [p.name, p]));
  const out = [];
  const seenIds = new Set();
  for (const tp of tapList) {
    if (!tp || !tp.id || seenIds.has(tp.id)) continue;
    seenIds.add(tp.id);
    const ov = ovById.get(tp.id) || ovByName.get(tp.name) || null;
    out.push({ ...(ov || {}), id: tp.id, name: tp.name || ov?.name || 'Project' });
  }
  for (const op of ovList) {
    if (!op || !op.id || seenIds.has(op.id)) continue;
    seenIds.add(op.id);
    out.push(op);
  }
  return out;
}

const VALID_PROJECT_SORT_MODES = new Set(['recent', 'fixed', 'name', 'usage']);
const PROJECT_SORT_LABELS = {
  recent: '最近活跃',
  fixed: '固定顺序',
  name: '按名称',
  usage: '按用量',
};

export function resolveEffectiveProjectSortMode(state) {
  const tapMode = String(state?.tapProjectSortMode || '').trim();
  if (VALID_PROJECT_SORT_MODES.has(tapMode)) return tapMode;
  const prefMode = String(state?.studioOverview?.studioPrefs?.sidebarProjectSortMode || '').trim();
  if (VALID_PROJECT_SORT_MODES.has(prefMode)) return prefMode;
  return 'fixed';
}

function getLatestGroupTimestampMs(grp) {
  let maxMs = 0;
  for (const item of Array.isArray(grp?.items) ? grp.items : []) {
    const raw = item?.lastModifiedTime;
    if (!raw) continue;
    const ms = typeof raw === 'number' ? raw : Date.parse(String(raw));
    if (Number.isFinite(ms) && ms > maxMs) maxMs = ms;
  }
  return maxMs;
}

export function sortSidebarProjectGroups(groups, state) {
  const list = Array.isArray(groups) ? groups.map((g, idx) => ({ ...g, _origIdx: idx })) : [];
  const standalone = [];
  const named = [];
  for (const g of list) {
    if (g.key === 'standalone') standalone.push(g);
    else named.push(g);
  }
  const sortMode = resolveEffectiveProjectSortMode(state);
  const tapSynced =
    Boolean(state?.tapProjectSortMode) &&
    state.tapProjectSortMode === sortMode &&
    Array.isArray(state?.tapProjects) &&
    state.tapProjects.length > 0;

  if (!tapSynced) {
    if (sortMode === 'name') {
      named.sort(
        (a, b) =>
          String(a.name || '').localeCompare(String(b.name || ''), 'zh-Hans-CN') ||
          a._origIdx - b._origIdx
      );
    } else if (sortMode === 'recent') {
      named.sort((a, b) => {
        const tb = getLatestGroupTimestampMs(b);
        const ta = getLatestGroupTimestampMs(a);
        if (tb !== ta) return tb - ta;
        return a._origIdx - b._origIdx;
      });
    } else {
      named.sort((a, b) => a._origIdx - b._origIdx);
    }
  }
  return named.concat(standalone);
}

export function resolveEffectiveSidebarGroupBy(state) {
  const pref = state?.sidebarGroupBy;
  if (pref === 'project') return 'project';
  if (pref === 'recent' || pref === 'flat') return 'recent';
  const desk = state?.studioOverview?.studioPrefs?.desktopSidebarListStyle;
  return desk === 'flat' ? 'recent' : 'project';
}

export function resolveConversationProjectInfo(state, c) {
  const wtMeta = state?.studioOverview?.worktreeByCid?.[c.id] || null;
  const projects = getEffectiveSidebarProjects(state);
  const rawPid = String(c.projectId || wtMeta?.projectId || '').trim();
  const pid = rawPid === 'outside-of-project' ? '' : rawPid;
  const matchedById = pid ? projects.find((p) => p && p.id === pid) || null : null;
  if (matchedById) {
    return {
      key: matchedById.id,
      projectId: matchedById.id,
      name: matchedById.name || c.projectName || wtMeta?.repoName || 'Project',
      project: matchedById,
    };
  }
  const directName = String(c.projectName || wtMeta?.repoName || '').trim();
  if (directName) {
    const byName = projects.filter((p) => p && p.name === directName);
    const uniqueProj = byName.length === 1 ? byName[0] : null;
    return {
      key: uniqueProj?.id || pid || `name:${directName}`,
      projectId: uniqueProj?.id || pid || '',
      name: directName,
      project: uniqueProj,
    };
  }
  if (pid) {
    return { key: pid, projectId: pid, name: pid, project: null };
  }
  return { key: 'standalone', projectId: '', name: '独立会话', project: null };
}

function syncAnimPhase(node, periodMs) {
  if (node?.style?.setProperty) node.style.setProperty('animation-delay', `-${Date.now() % periodMs}ms`);
  return node;
}

function buildConversationRow(state, c, onSelectConversation, { showProjectSub = false, onOpenConvoActions = null, unreadSet = null } = {}) {
  const waitCount = getEffectiveWaitingCount(state, c);
  const statusInfo = normalizeRunStatus(c.status);
  const fgRunning = isRunningStatus(c.status);
  const bgActive = !fgRunning && hasBackgroundTasks(c);
  const isUnread = !fgRunning && waitCount === 0 && Boolean(unreadSet?.has?.(c.id));
  const dotTone = waitCount > 0 ? 'warn' : fgRunning ? 'info' : isUnread ? 'unread' : bgActive ? 'info' : statusInfo.tone === 'danger' ? 'danger' : 'neutral';
  const isSelected = state.selectedId === c.id;
  const wtMeta = state.studioOverview?.worktreeByCid?.[c.id] || null;
  const projInfo = showProjectSub ? resolveConversationProjectInfo(state, c) : null;
  const subRunningCount = Array.isArray(c.runningSubagents) ? c.runningSubagents.length : 0;
  const hasRichMeta = Boolean(
    (showProjectSub && projInfo && projInfo.key !== 'standalone') || c.parentConversationId || wtMeta?.branch
  );
  const dotEl = el('span.rc-convo-dot', {
    'data-tone': dotTone,
    'data-running': fgRunning && waitCount === 0 ? 'true' : 'false',
    'data-bg': bgActive && waitCount === 0 ? 'true' : 'false',
    'data-unread': isUnread ? 'true' : 'false',
  });
  if (fgRunning && waitCount === 0) syncAnimPhase(dotEl, 850);
  else if (bgActive && waitCount === 0) syncAnimPhase(dotEl, 2600);
  const unreadBadge = c.pinned && isUnread && waitCount === 0 && !fgRunning ? el('span.rc-proj-unread-badge', '未读') : null;
  const statusPill =
    waitCount > 0
      ? el('span.rc-pill.rc-convo-status', { 'data-tone': 'warn' }, `待审批 ${waitCount}`)
      : fgRunning && subRunningCount > 0
        ? el('span.rc-pill.rc-convo-status', { 'data-tone': 'info' }, `${subRunningCount + 1} 任务`)
        : bgActive
          ? el('span.rc-pill.rc-convo-status', { 'data-tone': 'neutral' }, subRunningCount > 0 ? `${subRunningCount} 后台` : '后台')
          : null;
  const timeEl = c.lastModifiedTime ? el('span.rc-convo-time', formatRelativeTime(c.lastModifiedTime)) : null;
  const actBtnEl = onOpenConvoActions
    ? btn(
        'rc-convo-act-btn',
        createSvgIcon('more', { size: 16 }),
        (ev) => {
          ev?.stopPropagation?.();
          onOpenConvoActions(c, ev);
        },
        { title: '会话操作（置顶、重命名、复制、归档）', 'aria-label': '会话操作' }
      )
    : null;
  const projSubEl =
    showProjectSub && projInfo && projInfo.key !== 'standalone'
      ? el('span.rc-convo-proj-sub', createSvgIcon('folder', { size: 12, className: 'rc-svg-icon rc-convo-proj-icon' }), el('span', projInfo.name))
      : null;
  const metaKids = [
    projSubEl,
    c.parentConversationId ? el('span.rc-pill', '子代理') : null,
    wtMeta?.branch ? el('span.rc-pill.rc-convo-branch', { 'data-tone': 'info' }, `⎇ ${wtMeta.branch}`) : null,
    el('span.rc-convo-steps', `${c.stepCount ?? 0} 步`),
    c.lastModifiedTime ? el('span.rc-convo-meta-time', `· ${formatRelativeTime(c.lastModifiedTime)}`) : null,
  ];

  const titleEl = el(
    'span.rc-convo-title',
    {
      role: 'button',
      tabindex: '0',
      'aria-current': isSelected ? 'true' : null,
      onKeydown: (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          onSelectConversation?.(c.id);
        }
      },
    },
    c.title || c.summary || c.id.slice(0, 8)
  );

  const rowAttrs = {
    'data-selected': isSelected ? 'true' : 'false',
    'data-waiting': waitCount > 0 ? 'true' : 'false',
    'data-pinned': c.pinned ? 'true' : 'false',
    'data-running': fgRunning && waitCount === 0 ? 'true' : 'false',
    'data-unread': isUnread ? 'true' : 'false',
    onClick: (ev) => {
      if (ev?.target?.closest?.('.rc-convo-act-btn')) return;
      onSelectConversation?.(c.id);
    },
  };

  if (c.pinned) {
    return el(
      'div.rc-convo-item.is-pinned',
      rowAttrs,
      el('span.rc-pinned-lead', { 'aria-hidden': 'true' }, createSvgIcon('pin', { size: 15, className: 'rc-svg-icon rc-pinned-ico' }), dotEl),
      el(
        'div.rc-pinned-body',
        el('div.rc-convo-top', titleEl, timeEl, actBtnEl),
        el(
          `div.rc-convo-meta${hasRichMeta || unreadBadge || statusPill ? '' : '.is-steps-only'}`,
          ...metaKids,
          unreadBadge || statusPill ? el('span.rc-pinned-badges', unreadBadge, statusPill) : null
        )
      )
    );
  }

  return el(
    'div.rc-convo-item',
    rowAttrs,
    el('div.rc-convo-top', dotEl, titleEl, statusPill, timeEl, actBtnEl),
    el(`div.rc-convo-meta${hasRichMeta ? '' : '.is-steps-only'}`, ...metaKids)
  );
}

function toUnreadSet(unreadIds, state) {
  const src = unreadIds ?? state?.unreadIds;
  return src instanceof Set ? src : new Set(Array.isArray(src) ? src : []);
}

function isConversationUnread(state, c, unreadSet) {
  if (!c || !c.id) return false;
  if (getEffectiveWaitingCount(state, c) > 0) return true;
  return !isRunningStatus(c.status) && Boolean(unreadSet?.has?.(c.id));
}

function isConversationRunning(state, c) {
  return Boolean(c?.id) && getEffectiveWaitingCount(state, c) === 0 && isRunningStatus(c.status);
}

const countUnreadItems = (state, items, unreadSet) => items.filter((c) => isConversationUnread(state, c, unreadSet)).length;
const countRunningItems = (state, items) => items.filter((c) => isConversationRunning(state, c)).length;

function buildRunningBadge(count) {
  if (!count || count <= 0) return null;
  return el(
    'span.rc-proj-running-badge',
    { title: `${count} 个进行中会话` },
    syncAnimPhase(el('span.rc-proj-run-dot', { 'aria-hidden': 'true' }), 850),
    el('span', `${count} 进行`)
  );
}

function openProjectPickerSheet({ doc, title = '选择项目', items = [], selectedValue = '', onSelect }) {
  const root = doc?.body;
  if (!root) return null;
  const prevActiveEl = doc.activeElement || null;
  const existing = root.querySelector('[data-proj-picker="true"]');
  if (existing) {
    if (typeof existing.__rcClose === 'function') existing.__rcClose({ restoreFocus: false });
    else {
      releaseFocusTrap(existing, false);
      existing.remove();
    }
  }

  const close = (opts) => {
    overlay.remove();
    doc.removeEventListener('keydown', onKeydown);
    releaseFocusTrap(overlay, opts?.restoreFocus !== false);
  };
  const onKeydown = (ev) => {
    if (ev.key === 'Escape') close();
  };

  const groupEl = el(
    'div.rc-more-group',
    ...items.map((item) => {
      const active = item.value === selectedValue;
      return btn(
        'rc-more-item',
        [
          el('span.rc-more-ico-badge', { 'data-tone': active ? 'accent' : '' }, createSvgIcon('folder', { size: 15 })),
          el('span.rc-more-row-main', el('span.rc-more-row-title', item.label), item.sub ? el('span.rc-more-row-desc', item.sub) : null),
          active ? el('span.rc-more-role-pill', '✓ 已选') : null,
          !active ? buildRunningBadge(item.runningCount) : null,
          !active && item.unreadCount > 0 ? el('span.rc-proj-unread-badge', `${item.unreadCount} 未读`) : null,
        ],
        () => {
          close();
          onSelect?.(item.value);
        },
        { role: 'option', 'aria-selected': active ? 'true' : 'false', 'data-project-value': item.value }
      );
    })
  );

  const sheet = el(
    'div.rc-more-sheet',
    { role: 'dialog', 'aria-modal': 'true', 'aria-label': title, onClick: (ev) => ev?.stopPropagation?.() },
    el('div.rc-more-root-head', el('span.rc-more-root-title', title), btn('rc-more-close-btn', '×', close, { 'aria-label': '关闭' })),
    el('div.rc-more-body', groupEl)
  );
  const overlay = el('div.rc-more-menu.is-entering', { 'data-proj-picker': 'true', onClick: close }, sheet);
  overlay.__rcClose = close;

  doc.addEventListener('keydown', onKeydown);
  root.appendChild(overlay);
  activateFocusTrap(overlay, sheet, prevActiveEl);
  return overlay;
}

export function renderFilterChipsView({
  state,
  refs,
  resolvedLayoutMode = 'desktop',
  unreadIds = null,
  onSelectFilter,
  onSelectGroupBy,
  onToggleSubagents,
  onSelectProject = null,
}) {
  clearNode(refs.filterRow);
  clearNode(refs.groupRow);
  if (refs.projFilterRow) clearNode(refs.projFilterRow);

  const pendingCount = collectPendingApprovals(state).length;
  const visibleConvos = state.conversations.filter((c) => state.includeSubagents || !c.parentConversationId);
  const runningCount = visibleConvos.filter((c) => isRunningStatus(c.status) || hasBackgroundTasks(c)).length;

  const inboxBadgeCount = computeRemoteInboxBadgeCount(state.inboxData, pendingCount);
  if (refs.navApprovalsBadge) {
    refs.navApprovalsBadge.textContent = String(inboxBadgeCount);
    refs.navApprovalsBadge.classList.toggle('rc-hidden', inboxBadgeCount <= 0);
  }

  const mkChip = (cls, label, pressed, onClick) => btn(cls, label, onClick, { 'aria-pressed': pressed ? 'true' : 'false' });

  for (const [id, label] of [
    ['all', `全部 (${visibleConvos.length})`],
    ['waiting', `待审批 (${pendingCount})`],
    ['running', `运行中 (${runningCount})`],
  ]) {
    refs.filterRow.appendChild(mkChip('rc-chip', label, state.filter === id, () => onSelectFilter?.(id)));
  }
  refs.filterRow.appendChild(mkChip('rc-chip rc-mobile-only', '含子代理', state.includeSubagents, () => onToggleSubagents?.()));

  refs.groupRow.appendChild(el('span.rc-group-label', '视图'));
  for (const [id, label] of [
    ['project', '按项目'],
    ['recent', '时间流'],
  ]) {
    refs.groupRow.appendChild(mkChip('rc-chip is-compact', label, state.sidebarGroupBy === id, () => onSelectGroupBy?.(id)));
  }
  refs.groupRow.appendChild(mkChip('rc-chip is-compact rc-group-subagent', '含子代理', state.includeSubagents, () => onToggleSubagents?.()));

  if (refs.projFilterRow) {
    const projects = Array.isArray(state.studioOverview?.projects) ? state.studioOverview.projects : [];
    const hideRedundantSelect = state.sidebarGroupBy === 'project' && !state.selectedProjectId;
    if (projects.length === 0 || hideRedundantSelect) {
      refs.projFilterRow.classList.add('rc-hidden');
    } else if (state.sidebarGroupBy === 'project' && state.selectedProjectId) {
      refs.projFilterRow.classList.remove('rc-hidden');
      const activeProj = projects.find((p) => p && p.id === state.selectedProjectId);
      refs.projFilterRow.appendChild(
        el(
          'div.rc-active-proj-chip',
          createSvgIcon('folder', { size: 12 }),
          el('span', `仅看项目：${activeProj?.name || state.selectedProjectId}`),
          btn('rc-active-proj-clear', '✕', () => onSelectProject?.(''), { 'aria-label': '清除项目筛选' })
        )
      );
    } else {
      refs.projFilterRow.classList.remove('rc-hidden');
      const unreadSet = toUnreadSet(unreadIds, state);
      const countByProj = new Map();
      const unreadByProj = new Map();
      const runningByProj = new Map();
      let totalCount = 0;
      let totalUnread = 0;
      let totalRunning = 0;
      const bump = (m, k) => m.set(k, (m.get(k) || 0) + 1);
      for (const c of visibleConvos) {
        totalCount += 1;
        const running = isConversationRunning(state, c);
        const unread = isConversationUnread(state, c, unreadSet);
        if (running) totalRunning += 1;
        if (unread) totalUnread += 1;
        const info = resolveConversationProjectInfo(state, c);
        if (info.projectId) {
          bump(countByProj, info.projectId);
          if (running) bump(runningByProj, info.projectId);
          if (unread) bump(unreadByProj, info.projectId);
        }
      }
      if (resolvedLayoutMode === 'mobile') {
        const activeProj = projects.find((p) => p && p.id === state.selectedProjectId);
        const currentLabel = activeProj ? `项目：${activeProj.name || 'Project'} (${countByProj.get(activeProj.id) || 0})` : '项目：全部项目';
        const pickerItems = [
          { value: '', label: '全部项目', sub: `共 ${totalCount} 条会话`, runningCount: totalRunning, unreadCount: totalUnread },
          ...projects.map((p) => ({
            value: p.id,
            label: p.name || 'Project',
            sub: `${countByProj.get(p.id) || 0} 条会话`,
            runningCount: runningByProj.get(p.id) || 0,
            unreadCount: unreadByProj.get(p.id) || 0,
          })),
        ];
        refs.projFilterRow.appendChild(
          btn(
            'rc-select rc-sidebar-proj-select',
            [el('span.rc-proj-group-name', currentLabel), el('span.rc-proj-chevron', '▾')],
            () =>
              openProjectPickerSheet({
                doc: refs.projFilterRow.ownerDocument || document,
                title: '选择项目',
                items: pickerItems,
                selectedValue: state.selectedProjectId || '',
                onSelect: (val) => onSelectProject?.(val),
              }),
            { 'aria-label': '按项目筛选对话', 'aria-haspopup': 'listbox' }
          )
        );
      } else {
        refs.projFilterRow.appendChild(
          el(
            'select.rc-select.rc-sidebar-proj-select',
            {
              'aria-label': '按项目筛选对话',
              value: state.selectedProjectId || '',
              onChange: (ev) => onSelectProject?.(String(ev?.target?.value || '')),
            },
            el('option', { value: '', ...(!state.selectedProjectId ? { selected: 'selected' } : {}) }, '项目：全部项目'),
            ...projects.map((p) =>
              el(
                'option',
                { value: p.id, ...(state.selectedProjectId === p.id ? { selected: 'selected' } : {}) },
                `${p.name || 'Project'} (${countByProj.get(p.id) || 0})`
              )
            )
          )
        );
      }
      if (state.selectedProjectId) {
        refs.projFilterRow.appendChild(btn('rc-chip is-compact rc-proj-reset-chip', '全部', () => onSelectProject?.(''), { title: '清除项目筛选' }));
      }
    }
  }
}

export function renderSidebarListView({
  state,
  refs,
  resolvedLayoutMode,
  unreadIds = null,
  onSelectConversation,
  onToggleCollapseProject = null,
  onToggleCollapsePinned = null,
  onExpandProjectGroup = null,
  onSelectProject = null,
  onOpenProjectGit = null,
  onOpenNewChatInProject = null,
  onOpenNewProject = null,
  onOpenConvoActions = null,
}) {
  const unreadSet = toUnreadSet(unreadIds, state);
  const listEl = refs.sidebarList;
  const prevTab = listEl.dataset?.sidebarTab || '';
  const curTab = resolvedLayoutMode === 'mobile' ? String(state.mobileTab || 'chats') : 'desktop';
  const prevScrollTop = !prevTab || prevTab === curTab ? (listEl.scrollTop || 0) : 0;
  const doc = listEl.ownerDocument || document;
  const frag = doc.createDocumentFragment();
  try {
    const pendingApprovals = collectPendingApprovals(state);
    const mobileApprovalsOnly = resolvedLayoutMode === 'mobile' && state.mobileTab === 'approvals';

    if (pendingApprovals.length > 0) {
      frag.appendChild(el('div.rc-sec-label', `待审批队列 (${pendingApprovals.length})`));
      for (const item of pendingApprovals) {
        frag.appendChild(
          btn(
            'rc-approval-item',
            [
              el(
                'div.rc-convo-top',
                el('span.rc-convo-title', item.parentTitle ? `[子代理] ${item.title}` : item.title),
                el('span.rc-pill', { 'data-tone': 'warn' }, item.toolName || '审批')
              ),
              el('div.rc-mono', item.commandLine || item.action || item.interactionCase || '等待确认'),
            ],
            () => onSelectConversation?.(item.cascadeId)
          )
        );
      }
    } else if (mobileApprovalsOnly) {
      frag.appendChild(el('div.rc-empty', '当前没有等待审批的桌面端操作。'));
      return;
    }

    if (mobileApprovalsOnly) return;

    const list = filterConversations(state);
    if (list.length === 0) {
      frag.appendChild(el('div.rc-sec-label', '会话列表 (0)'));
      frag.appendChild(el('div.rc-empty', '当前筛选条件下没有会话'));
      return;
    }

    const pinnedItems = list.filter((c) => Boolean(c.pinned));
    const regularItems = list.filter((c) => !c.pinned);

    if (pinnedItems.length > 0) {
      const isPinnedCollapsed = Boolean(state.pinnedCollapsed) && !String(state.searchQuery || '').trim();
      const pinnedRunning = countRunningItems(state, pinnedItems);
      const pinnedUnread = countUnreadItems(state, pinnedItems, unreadSet);
      const pinnedSec = el(
        'div.rc-pinned-section',
        {
          'data-collapsed': isPinnedCollapsed ? 'true' : 'false',
          'data-has-running': pinnedRunning > 0 ? 'true' : 'false',
          'data-has-unread': pinnedUnread > 0 ? 'true' : 'false',
        },
        btn(
          'rc-pinned-head',
          [
            el('span.rc-pinned-head-label', '置顶对话'),
            isPinnedCollapsed ? buildRunningBadge(pinnedRunning) : null,
            isPinnedCollapsed && pinnedUnread > 0 ? el('span.rc-proj-unread-badge', '未读') : null,
            el('span.rc-proj-chevron', isPinnedCollapsed ? '▸' : '▾'),
          ],
          () => onToggleCollapsePinned?.(),
          { 'aria-expanded': isPinnedCollapsed ? 'false' : 'true' }
        ),
        !isPinnedCollapsed
          ? el('div.rc-pinned-items', ...pinnedItems.map((c) => buildConversationRow(state, c, onSelectConversation, { showProjectSub: true, onOpenConvoActions, unreadSet })))
          : null
      );
      frag.appendChild(pinnedSec);
    }

    if (regularItems.length === 0) return;

    if (resolveEffectiveSidebarGroupBy(state) === 'project') {
      const projects = getEffectiveSidebarProjects(state);
      const hasFilter = Boolean(String(state.searchQuery || '').trim() || state.filter !== 'all' || state.selectedProjectId);
      const groups = new Map();

      for (const p of projects) {
        if (!p || !p.id || (state.selectedProjectId && p.id !== state.selectedProjectId)) continue;
        groups.set(p.id, { key: p.id, projectId: p.id, name: p.name || 'Project', project: p, items: [] });
      }
      for (const c of regularItems) {
        const info = resolveConversationProjectInfo(state, c);
        if (!groups.has(info.key)) groups.set(info.key, { ...info, items: [] });
        groups.get(info.key).items.push(c);
      }

      const rawVisibleGroups = Array.from(groups.values()).filter((g) => (hasFilter ? g.items.length > 0 : true));
      if (rawVisibleGroups.length === 0) return;
      for (const g of rawVisibleGroups) {
        g.items.sort((a, b) => String(b.lastModifiedTime || '').localeCompare(String(a.lastModifiedTime || '')));
      }
      const visibleGroups = sortSidebarProjectGroups(rawVisibleGroups, state);
      const activeSortMode = resolveEffectiveProjectSortMode(state);
      const hasDesktopSort = Boolean(state?.tapProjectSortMode || state?.studioOverview?.studioPrefs?.sidebarProjectSortMode);
      const sortBadge = hasDesktopSort && PROJECT_SORT_LABELS[activeSortMode] ? ` · ${PROJECT_SORT_LABELS[activeSortMode]}` : '';

      frag.appendChild(
        el(
          'div.rc-sec-label.rc-projects-sec-label',
          el('span', `项目 (${visibleGroups.length})${sortBadge}`),
          onOpenNewProject ? btn('rc-sec-action-btn', '+ 新建项目', () => onOpenNewProject(), { title: '选择电脑目录新建项目' }) : null
        )
      );

      const forceShowAll = Boolean(String(state.searchQuery || '').trim() || state.selectedProjectId);
      const DEFAULT_GROUP_LIMIT = 5;
      const mkProjAct = (cls, label, title, fn, aria) =>
        btn(
          `rc-proj-act-btn ${cls}`,
          label,
          (ev) => {
            ev?.stopPropagation?.();
            fn();
          },
          { title, ...(aria ? { 'aria-label': aria } : {}) }
        );

      for (const grp of visibleGroups) {
        const isCollapsed = !forceShowAll && Boolean(state.collapsedProjects?.has?.(grp.key));
        const isExpanded = forceShowAll || Boolean(state.expandedProjectGroups?.has?.(grp.key));
        const visibleItems = isCollapsed
          ? []
          : isExpanded || grp.items.length <= DEFAULT_GROUP_LIMIT
            ? grp.items
            : grp.items.slice(0, DEFAULT_GROUP_LIMIT);

        const filtered = state.selectedProjectId === grp.projectId;
        const actionChildren = [
          grp.projectId && onSelectProject
            ? mkProjAct('rc-desktop-only', filtered ? '全部' : '仅看', filtered ? '取消仅看此项目' : '仅看此项目对话', () => onSelectProject(filtered ? '' : grp.projectId))
            : null,
          grp.project?.isGitRepo && onOpenProjectGit
            ? mkProjAct('rc-desktop-only', 'Git', '查看该项目 Git 状态与 Diff', () => onOpenProjectGit({ projectId: grp.projectId }))
            : null,
          grp.projectId && onOpenNewChatInProject
            ? mkProjAct('rc-proj-add-btn', '+', `在 ${grp.name} 下新建会话`, () => onOpenNewChatInProject(grp.projectId), `在 ${grp.name} 下新建会话`)
            : null,
        ].filter(Boolean);

        const grpRunning = countRunningItems(state, grp.items);
        const grpUnread = countUnreadItems(state, grp.items, unreadSet);
        const restCount = grp.items.length - visibleItems.length;
        frag.appendChild(
          el(
            'div.rc-proj-group',
            {
              'data-collapsed': isCollapsed ? 'true' : 'false',
              'data-has-running': grpRunning > 0 ? 'true' : 'false',
              'data-has-unread': grpUnread > 0 ? 'true' : 'false',
            },
            el(
              'div.rc-proj-group-head',
              {
                onClick: (ev) => {
                  if (ev?.target?.closest?.('.rc-proj-group-actions, button')) return;
                  onToggleCollapseProject?.(grp.key);
                },
              },
              createSvgIcon('folder', { size: 14, className: 'rc-svg-icon rc-proj-folder-icon' }),
              el(
                'span.rc-proj-group-main',
                {
                  role: 'button',
                  tabindex: '0',
                  'aria-expanded': isCollapsed ? 'false' : 'true',
                  'aria-label': `${grp.name}（${grp.items.length} 个会话）`,
                  onKeydown: (ev) => {
                    if (ev.key === 'Enter' || ev.key === ' ') {
                      ev.preventDefault();
                      onToggleCollapseProject?.(grp.key);
                    }
                  },
                },
                el('span.rc-proj-group-name', grp.name),
                el('span.rc-proj-group-count', `${grp.items.length} 个会话`)
              ),
              buildRunningBadge(grpRunning),
              grpUnread > 0 ? el('span.rc-proj-unread-badge', `${grpUnread} 未读`) : null,
              actionChildren.length > 0 ? el('div.rc-proj-group-actions', ...actionChildren) : null
            ),
            !isCollapsed && grp.items.length > 0
              ? el(
                  'div.rc-proj-group-items',
                  ...visibleItems.map((c) => buildConversationRow(state, c, onSelectConversation, { showProjectSub: false, onOpenConvoActions, unreadSet })),
                  restCount > 0 ? btn('rc-proj-more-btn', `展开其余 ${restCount} 条会话`, () => onExpandProjectGroup?.(grp.key)) : null
                )
              : null
          )
        );
      }
      return;
    }

    frag.appendChild(el('div.rc-sec-label', `会话列表 (${regularItems.length})`));
    for (const c of regularItems) {
      frag.appendChild(buildConversationRow(state, c, onSelectConversation, { showProjectSub: true, onOpenConvoActions, unreadSet }));
    }
  } finally {
    if (listEl.dataset) listEl.dataset.sidebarTab = curTab;
    if (typeof listEl.replaceChildren === 'function') listEl.replaceChildren(frag);
    else {
      clearNode(listEl);
      listEl.appendChild(frag);
    }
    if (prevScrollTop > 0) listEl.scrollTop = prevScrollTop;
  }
}
