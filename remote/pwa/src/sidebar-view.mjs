/**
 * AGY Studio Remote PWA — Sidebar Filter Chips, Approvals Queue & Conversation List
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import {
  activateFocusTrap,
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
  const dotEl = el('span', {
    className: 'rc-convo-dot',
    'data-tone': dotTone,
    'data-running': fgRunning && waitCount === 0 ? 'true' : 'false',
    'data-bg': bgActive && waitCount === 0 ? 'true' : 'false',
    'data-unread': isUnread ? 'true' : 'false',
  });
  if (fgRunning && waitCount === 0) syncAnimPhase(dotEl, 850);
  else if (bgActive && waitCount === 0) syncAnimPhase(dotEl, 2600);
  const unreadBadge =
    c.pinned && isUnread && waitCount === 0 && !fgRunning
      ? el('span', { className: 'rc-proj-unread-badge', text: '未读' })
      : null;
  const statusPill =
    waitCount > 0
      ? el('span', { className: 'rc-pill rc-convo-status', 'data-tone': 'warn', text: `待审批 ${waitCount}` })
      : isRunningStatus(c.status) && subRunningCount > 0
        ? el('span', { className: 'rc-pill rc-convo-status', 'data-tone': 'info', text: `${subRunningCount + 1} 任务` })
        : bgActive
          ? el('span', {
              className: 'rc-pill rc-convo-status',
              'data-tone': 'neutral',
              text: subRunningCount > 0 ? `${subRunningCount} 后台` : '后台',
            })
          : null;
  const timeEl = c.lastModifiedTime
    ? el('span', { className: 'rc-convo-time', text: formatRelativeTime(c.lastModifiedTime) })
    : null;
  const actBtnEl = onOpenConvoActions
    ? el(
        'button',
        {
          type: 'button',
          className: 'rc-convo-act-btn',
          title: '会话操作（置顶、重命名、复制、归档）',
          'aria-label': '会话操作',
          onClick: (ev) => {
            ev?.stopPropagation?.();
            onOpenConvoActions(c, ev);
          },
        },
        createSvgIcon('more', { size: 16 })
      )
    : null;
  const projSubEl =
    showProjectSub && projInfo && projInfo.key !== 'standalone'
      ? el(
          'span',
          { className: 'rc-convo-proj-sub' },
          createSvgIcon('folder', { size: 12, className: 'rc-svg-icon rc-convo-proj-icon' }),
          el('span', { text: projInfo.name })
        )
      : null;
  const metaTimeEl = c.lastModifiedTime
    ? el('span', { className: 'rc-convo-meta-time', text: `· ${formatRelativeTime(c.lastModifiedTime)}` })
    : null;

  const titleText = c.title || c.summary || c.id.slice(0, 8);
  const titleEl = el('span', {
    className: 'rc-convo-title',
    role: 'button',
    tabindex: '0',
    'aria-current': isSelected ? 'true' : null,
    text: titleText,
    onKeydown: (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        onSelectConversation?.(c.id);
      }
    },
  });

  const rowAttrs = {
    className: `rc-convo-item${c.pinned ? ' is-pinned' : ''}`,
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
      'div',
      rowAttrs,
      el(
        'span',
        { className: 'rc-pinned-lead', 'aria-hidden': 'true' },
        createSvgIcon('pin', { size: 15, className: 'rc-svg-icon rc-pinned-ico' }),
        dotEl
      ),
      el(
        'div',
        { className: 'rc-pinned-body' },
        el(
          'div',
          { className: 'rc-convo-top' },
          titleEl,
          timeEl,
          actBtnEl
        ),
        el(
          'div',
          { className: `rc-convo-meta${hasRichMeta || unreadBadge || statusPill ? '' : ' is-steps-only'}` },
          projSubEl,
          c.parentConversationId ? el('span', { className: 'rc-pill', text: '子代理' }) : null,
          wtMeta?.branch ? el('span', { className: 'rc-pill rc-convo-branch', 'data-tone': 'info', text: `⎇ ${wtMeta.branch}` }) : null,
          el('span', { className: 'rc-convo-steps', text: `${c.stepCount ?? 0} 步` }),
          metaTimeEl,
          unreadBadge || statusPill ? el('span', { className: 'rc-pinned-badges' }, unreadBadge, statusPill) : null
        )
      )
    );
  }

  return el(
    'div',
    rowAttrs,
    el(
      'div',
      { className: 'rc-convo-top' },
      dotEl,
      titleEl,
      statusPill,
      timeEl,
      actBtnEl
    ),
    el(
      'div',
      { className: `rc-convo-meta${hasRichMeta ? '' : ' is-steps-only'}` },
      projSubEl,
      c.parentConversationId ? el('span', { className: 'rc-pill', text: '子代理' }) : null,
      wtMeta?.branch ? el('span', { className: 'rc-pill rc-convo-branch', 'data-tone': 'info', text: `⎇ ${wtMeta.branch}` }) : null,
      el('span', { className: 'rc-convo-steps', text: `${c.stepCount ?? 0} 步` }),
      metaTimeEl
    )
  );
}

function toUnreadSet(unreadIds, state) {
  const src = unreadIds ?? state?.unreadIds;
  return src instanceof Set ? src : new Set(Array.isArray(src) ? src : []);
}

function isConversationUnread(state, c, unreadSet) {
  if (!c || !c.id) return false;
  if (getEffectiveWaitingCount(state, c) > 0) return true;
  if (isRunningStatus(c.status)) return false;
  return Boolean(unreadSet?.has?.(c.id));
}

function isConversationRunning(state, c) {
  if (!c || !c.id) return false;
  return getEffectiveWaitingCount(state, c) === 0 && isRunningStatus(c.status);
}

function countUnreadItems(state, items, unreadSet) {
  let n = 0;
  for (const c of items) {
    if (isConversationUnread(state, c, unreadSet)) n += 1;
  }
  return n;
}

function countRunningItems(state, items) {
  let n = 0;
  for (const c of items) {
    if (isConversationRunning(state, c)) n += 1;
  }
  return n;
}

function buildRunningBadge(count) {
  if (!count || count <= 0) return null;
  return el(
    'span',
    { className: 'rc-proj-running-badge', title: `${count} 个进行中会话` },
    syncAnimPhase(el('span', { className: 'rc-proj-run-dot', 'aria-hidden': 'true' }), 850),
    el('span', { text: `${count} 进行` })
  );
}

function openProjectPickerSheet({ doc, title = '选择项目', items = [], selectedValue = '', onSelect }) {
  const root = doc?.body;
  if (!root) return null;
  const prevActiveEl = doc.activeElement || null;
  const existing = root.querySelector('[data-proj-picker="true"]');
  if (existing) {
    releaseFocusTrap(existing, false);
    existing.remove();
  }

  const close = () => {
    overlay.remove();
    doc.removeEventListener('keydown', onKeydown);
    releaseFocusTrap(overlay);
  };
  const onKeydown = (ev) => {
    if (ev.key === 'Escape') close();
  };

  const groupEl = el('div', { className: 'rc-more-group' });
  for (const item of items) {
    const active = item.value === selectedValue;
    groupEl.appendChild(
      el(
        'button',
        {
          type: 'button',
          className: 'rc-more-item',
          role: 'option',
          'aria-selected': active ? 'true' : 'false',
          'data-project-value': item.value,
          onClick: () => {
            close();
            onSelect?.(item.value);
          },
        },
        el('span', { className: 'rc-more-ico-badge', 'data-tone': active ? 'accent' : '' }, createSvgIcon('folder', { size: 15 })),
        el(
          'span',
          { className: 'rc-more-row-main' },
          el('span', { className: 'rc-more-row-title', text: item.label }),
          item.sub ? el('span', { className: 'rc-more-row-desc', text: item.sub }) : null
        ),
        active
          ? el('span', { className: 'rc-more-role-pill', text: '✓ 已选' })
          : null,
        !active ? buildRunningBadge(item.runningCount) : null,
        !active && item.unreadCount > 0
          ? el('span', { className: 'rc-proj-unread-badge', text: `${item.unreadCount} 未读` })
          : null
      )
    );
  }

  const sheet = el(
    'div',
    {
      className: 'rc-more-sheet',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': title,
      onClick: (ev) => ev?.stopPropagation?.(),
    },
    el(
      'div',
      { className: 'rc-more-root-head' },
      el('span', { className: 'rc-more-root-title', text: title }),
      el('button', {
        type: 'button',
        className: 'rc-more-close-btn',
        'aria-label': '关闭',
        text: '×',
        onClick: close,
      })
    ),
    el('div', { className: 'rc-more-body' }, groupEl)
  );

  const overlay = el(
    'div',
    {
      className: 'rc-more-menu is-entering',
      'data-proj-picker': 'true',
      onClick: close,
    },
    sheet
  );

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
  const runningCount = state.conversations.filter(
    (c) => (state.includeSubagents || !c.parentConversationId) && (isRunningStatus(c.status) || hasBackgroundTasks(c))
  ).length;

  const inboxBadgeCount = computeRemoteInboxBadgeCount(state.inboxData, pendingCount);
  if (refs.navApprovalsBadge) {
    refs.navApprovalsBadge.textContent = String(inboxBadgeCount);
    if (inboxBadgeCount > 0) {
      refs.navApprovalsBadge.classList.remove('rc-hidden');
    } else {
      refs.navApprovalsBadge.classList.add('rc-hidden');
    }
  }

  const filters = [
    { id: 'all', label: `全部 (${state.conversations.filter((c) => state.includeSubagents || !c.parentConversationId).length})` },
    { id: 'waiting', label: `待审批 (${pendingCount})` },
    { id: 'running', label: `运行中 (${runningCount})` },
  ];

  for (const f of filters) {
    refs.filterRow.appendChild(
      el('button', {
        type: 'button',
        className: 'rc-chip',
        'aria-pressed': state.filter === f.id ? 'true' : 'false',
        text: f.label,
        onClick: () => onSelectFilter?.(f.id),
      })
    );
  }
  refs.filterRow.appendChild(
    el('button', {
      type: 'button',
      className: 'rc-chip rc-mobile-only',
      'aria-pressed': state.includeSubagents ? 'true' : 'false',
      text: '含子代理',
      onClick: () => onToggleSubagents?.(),
    })
  );

  refs.groupRow.appendChild(el('span', { className: 'rc-group-label', text: '视图' }));
  for (const grp of [
    { id: 'project', label: '按项目' },
    { id: 'recent', label: '时间流' },
  ]) {
    refs.groupRow.appendChild(
      el('button', {
        type: 'button',
        className: 'rc-chip is-compact',
        'aria-pressed': state.sidebarGroupBy === grp.id ? 'true' : 'false',
        text: grp.label,
        onClick: () => onSelectGroupBy?.(grp.id),
      })
    );
  }

  refs.groupRow.appendChild(
    el('button', {
      type: 'button',
      className: 'rc-chip is-compact rc-group-subagent',
      'aria-pressed': state.includeSubagents ? 'true' : 'false',
      text: '含子代理',
      onClick: () => onToggleSubagents?.(),
    })
  );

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
          'div',
          { className: 'rc-active-proj-chip' },
          createSvgIcon('folder', { size: 12 }),
          el('span', { text: `仅看项目：${activeProj?.name || state.selectedProjectId}` }),
          el('button', {
            type: 'button',
            className: 'rc-active-proj-clear',
            'aria-label': '清除项目筛选',
            text: '✕',
            onClick: () => onSelectProject?.(''),
          })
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
      for (const c of state.conversations) {
        if (!state.includeSubagents && c.parentConversationId) continue;
        totalCount += 1;
        const running = isConversationRunning(state, c);
        const unread = isConversationUnread(state, c, unreadSet);
        if (running) totalRunning += 1;
        if (unread) totalUnread += 1;
        const info = resolveConversationProjectInfo(state, c);
        if (info.projectId) {
          countByProj.set(info.projectId, (countByProj.get(info.projectId) || 0) + 1);
          if (running) runningByProj.set(info.projectId, (runningByProj.get(info.projectId) || 0) + 1);
          if (unread) unreadByProj.set(info.projectId, (unreadByProj.get(info.projectId) || 0) + 1);
        }
      }
      if (resolvedLayoutMode === 'mobile') {
        const activeProj = projects.find((p) => p && p.id === state.selectedProjectId);
        const currentLabel = activeProj
          ? `项目：${activeProj.name || 'Project'} (${countByProj.get(activeProj.id) || 0})`
          : '项目：全部项目';
        const pickerItems = [
          { value: '', label: '全部项目', sub: `共 ${totalCount} 条会话`, runningCount: totalRunning, unreadCount: totalUnread },
          ...projects.map((p) => {
            const n = countByProj.get(p.id) || 0;
            return {
              value: p.id,
              label: p.name || 'Project',
              sub: `${n} 条会话`,
              runningCount: runningByProj.get(p.id) || 0,
              unreadCount: unreadByProj.get(p.id) || 0,
            };
          }),
        ];
        refs.projFilterRow.appendChild(
          el(
            'button',
            {
              type: 'button',
              className: 'rc-select rc-sidebar-proj-select',
              'aria-label': '按项目筛选对话',
              'aria-haspopup': 'listbox',
              onClick: () =>
                openProjectPickerSheet({
                  doc: refs.projFilterRow.ownerDocument || document,
                  title: '选择项目',
                  items: pickerItems,
                  selectedValue: state.selectedProjectId || '',
                  onSelect: (val) => onSelectProject?.(val),
                }),
            },
            el('span', { className: 'rc-proj-group-name', text: currentLabel }),
            el('span', { className: 'rc-proj-chevron', text: '▾' })
          )
        );
      } else {
        const projSelect = el(
          'select',
          {
            className: 'rc-select rc-sidebar-proj-select',
            'aria-label': '按项目筛选对话',
            value: state.selectedProjectId || '',
            onChange: (ev) => onSelectProject?.(String(ev?.target?.value || '')),
          },
          el('option', {
            value: '',
            text: '项目：全部项目',
            ...(!state.selectedProjectId ? { selected: 'selected' } : {}),
          }),
          ...projects.map((p) => {
            const n = countByProj.get(p.id) || 0;
            const active = state.selectedProjectId === p.id;
            return el('option', {
              value: p.id,
              text: `${p.name || 'Project'} (${n})`,
              ...(active ? { selected: 'selected' } : {}),
            });
          })
        );
        refs.projFilterRow.appendChild(projSelect);
      }
      if (state.selectedProjectId) {
        refs.projFilterRow.appendChild(
          el('button', {
            type: 'button',
            className: 'rc-chip is-compact rc-proj-reset-chip',
            title: '清除项目筛选',
            text: '全部',
            onClick: () => onSelectProject?.(''),
          })
        );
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
      frag.appendChild(
        el('div', { className: 'rc-sec-label', text: `待审批队列 (${pendingApprovals.length})` })
      );
      for (const item of pendingApprovals) {
        const preview = item.commandLine || item.action || item.interactionCase || '等待确认';
        frag.appendChild(
          el(
            'button',
            {
              type: 'button',
              className: 'rc-approval-item',
              onClick: () => onSelectConversation?.(item.cascadeId),
            },
            el(
              'div',
              { className: 'rc-convo-top' },
              el('span', {
                className: 'rc-convo-title',
                text: item.parentTitle ? `[子代理] ${item.title}` : item.title,
              }),
              el('span', { className: 'rc-pill', 'data-tone': 'warn', text: item.toolName || '审批' })
            ),
            el('div', { className: 'rc-mono', text: preview })
          )
        );
      }
    } else if (mobileApprovalsOnly) {
      frag.appendChild(
        el('div', { className: 'rc-empty', text: '当前没有等待审批的桌面端操作。' })
      );
      return;
    }

    if (mobileApprovalsOnly) {
      return;
    }

    const list = filterConversations(state);
    if (list.length === 0) {
      frag.appendChild(
        el('div', { className: 'rc-sec-label', text: '会话列表 (0)' })
      );
      frag.appendChild(
        el('div', { className: 'rc-empty', text: '当前筛选条件下没有会话' })
      );
      return;
    }

    const pinnedItems = list.filter((c) => Boolean(c.pinned));
    const regularItems = list.filter((c) => !c.pinned);

    if (pinnedItems.length > 0) {
      const isPinnedCollapsed = Boolean(state.pinnedCollapsed) && !String(state.searchQuery || '').trim();
      const pinnedRunning = countRunningItems(state, pinnedItems);
      const pinnedUnread = countUnreadItems(state, pinnedItems, unreadSet);
      const pinnedSec = el(
        'div',
        {
          className: 'rc-pinned-section',
          'data-collapsed': isPinnedCollapsed ? 'true' : 'false',
          'data-has-running': pinnedRunning > 0 ? 'true' : 'false',
          'data-has-unread': pinnedUnread > 0 ? 'true' : 'false',
        },
        el(
          'button',
          {
            type: 'button',
            className: 'rc-pinned-head',
            'aria-expanded': isPinnedCollapsed ? 'false' : 'true',
            onClick: () => onToggleCollapsePinned?.(),
          },
          el('span', { className: 'rc-pinned-head-label', text: '置顶对话' }),
          isPinnedCollapsed ? buildRunningBadge(pinnedRunning) : null,
          isPinnedCollapsed && pinnedUnread > 0
            ? el('span', { className: 'rc-proj-unread-badge', text: '未读' })
            : null,
          el('span', { className: 'rc-proj-chevron', text: isPinnedCollapsed ? '▸' : '▾' })
        )
      );
      if (!isPinnedCollapsed) {
        const pinnedWrap = el('div', { className: 'rc-pinned-items' });
        for (const c of pinnedItems) {
          pinnedWrap.appendChild(buildConversationRow(state, c, onSelectConversation, { showProjectSub: true, onOpenConvoActions, unreadSet }));
        }
        pinnedSec.appendChild(pinnedWrap);
      }
      frag.appendChild(pinnedSec);
    }

    if (regularItems.length === 0) {
      return;
    }

    if (resolveEffectiveSidebarGroupBy(state) === 'project') {
      const projects = getEffectiveSidebarProjects(state);
      const hasFilter = Boolean(String(state.searchQuery || '').trim() || state.filter !== 'all' || state.selectedProjectId);
      const groups = new Map();

      // Seed groups in exact desktop project order so directory hierarchy & project names match desktop
      for (const p of projects) {
        if (!p || !p.id) continue;
        if (state.selectedProjectId && p.id !== state.selectedProjectId) continue;
        groups.set(p.id, {
          key: p.id,
          projectId: p.id,
          name: p.name || 'Project',
          project: p,
          items: [],
        });
      }

      for (const c of regularItems) {
        const info = resolveConversationProjectInfo(state, c);
        if (!groups.has(info.key)) {
          groups.set(info.key, { ...info, items: [] });
        }
        const g = groups.get(info.key);
        g.items.push(c);
      }

      const rawVisibleGroups = Array.from(groups.values()).filter((g) => (hasFilter ? g.items.length > 0 : true));
      if (rawVisibleGroups.length === 0) {
        return;
      }
      for (const g of rawVisibleGroups) {
        g.items.sort((a, b) => String(b.lastModifiedTime || '').localeCompare(String(a.lastModifiedTime || '')));
      }
      const visibleGroups = sortSidebarProjectGroups(rawVisibleGroups, state);
      const activeSortMode = resolveEffectiveProjectSortMode(state);
      const hasDesktopSort = Boolean(state?.tapProjectSortMode || state?.studioOverview?.studioPrefs?.sidebarProjectSortMode);
      const sortBadge = hasDesktopSort && PROJECT_SORT_LABELS[activeSortMode] ? ` · ${PROJECT_SORT_LABELS[activeSortMode]}` : '';

      frag.appendChild(
        el(
          'div',
          { className: 'rc-sec-label rc-projects-sec-label' },
          el('span', { text: `项目 (${visibleGroups.length})${sortBadge}` }),
          onOpenNewProject
            ? el('button', {
                type: 'button',
                className: 'rc-sec-action-btn',
                title: '选择电脑目录新建项目',
                text: '+ 新建项目',
                onClick: () => onOpenNewProject(),
              })
            : null
        )
      );

      const forceShowAll = Boolean(String(state.searchQuery || '').trim() || state.selectedProjectId);
      const DEFAULT_GROUP_LIMIT = 5;

      for (const grp of visibleGroups) {
        const isCollapsed = !forceShowAll && Boolean(state.collapsedProjects?.has?.(grp.key));
        const isExpanded = forceShowAll || Boolean(state.expandedProjectGroups?.has?.(grp.key));
        const visibleItems = isCollapsed
          ? []
          : isExpanded || grp.items.length <= DEFAULT_GROUP_LIMIT
            ? grp.items
            : grp.items.slice(0, DEFAULT_GROUP_LIMIT);

        const actionChildren = [];
        if (grp.projectId && onSelectProject) {
          const filtered = state.selectedProjectId === grp.projectId;
          actionChildren.push(
            el('button', {
              type: 'button',
              className: 'rc-proj-act-btn rc-desktop-only',
              title: filtered ? '取消仅看此项目' : '仅看此项目对话',
              text: filtered ? '全部' : '仅看',
              onClick: (ev) => {
                ev?.stopPropagation?.();
                onSelectProject(filtered ? '' : grp.projectId);
              },
            })
          );
        }
        if (grp.project?.isGitRepo && onOpenProjectGit) {
          actionChildren.push(
            el('button', {
              type: 'button',
              className: 'rc-proj-act-btn rc-desktop-only',
              title: '查看该项目 Git 状态与 Diff',
              text: 'Git',
              onClick: (ev) => {
                ev?.stopPropagation?.();
                onOpenProjectGit({ projectId: grp.projectId });
              },
            })
          );
        }
        if (grp.projectId && onOpenNewChatInProject) {
          actionChildren.push(
            el('button', {
              type: 'button',
              className: 'rc-proj-act-btn rc-proj-add-btn',
              title: `在 ${grp.name} 下新建会话`,
              'aria-label': `在 ${grp.name} 下新建会话`,
              text: '+',
              onClick: (ev) => {
                ev?.stopPropagation?.();
                onOpenNewChatInProject(grp.projectId);
              },
            })
          );
        }

        const grpRunning = countRunningItems(state, grp.items);
        const grpUnread = countUnreadItems(state, grp.items, unreadSet);
        const sectionEl = el(
          'div',
          {
            className: 'rc-proj-group',
            'data-collapsed': isCollapsed ? 'true' : 'false',
            'data-has-running': grpRunning > 0 ? 'true' : 'false',
            'data-has-unread': grpUnread > 0 ? 'true' : 'false',
          },
          el(
            'div',
            {
              className: 'rc-proj-group-head',
              onClick: (ev) => {
                if (ev?.target?.closest?.('.rc-proj-group-actions, button')) return;
                onToggleCollapseProject?.(grp.key);
              },
            },
            createSvgIcon('folder', { size: 14, className: 'rc-svg-icon rc-proj-folder-icon' }),
            el(
              'span',
              {
                className: 'rc-proj-group-main',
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
              el('span', { className: 'rc-proj-group-name', text: grp.name }),
              el('span', { className: 'rc-proj-group-count', text: `${grp.items.length} 个会话` })
            ),
            buildRunningBadge(grpRunning),
            grpUnread > 0 ? el('span', { className: 'rc-proj-unread-badge', text: `${grpUnread} 未读` }) : null,
            actionChildren.length > 0 ? el('div', { className: 'rc-proj-group-actions' }, ...actionChildren) : null
          )
        );

        if (!isCollapsed && grp.items.length > 0) {
          const itemsWrap = el('div', { className: 'rc-proj-group-items' });
          for (const c of visibleItems) {
            itemsWrap.appendChild(buildConversationRow(state, c, onSelectConversation, { showProjectSub: false, onOpenConvoActions, unreadSet }));
          }
          if (grp.items.length > visibleItems.length) {
            const restCount = grp.items.length - visibleItems.length;
            itemsWrap.appendChild(
              el('button', {
                type: 'button',
                className: 'rc-proj-more-btn',
                text: `展开其余 ${restCount} 条会话`,
                onClick: () => onExpandProjectGroup?.(grp.key),
              })
            );
          }
          sectionEl.appendChild(itemsWrap);
        }
        frag.appendChild(sectionEl);
      }
      return;
    }

    frag.appendChild(
      el('div', { className: 'rc-sec-label', text: `会话列表 (${regularItems.length})` })
    );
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
