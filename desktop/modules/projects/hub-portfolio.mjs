import { h, setAttr } from '../../core/dom.mjs';
import { DEFAULT_PROJECT_HUB, parseInstanceKey } from '../../../studio/shared/project-hub-schema.mjs';
import {
  classifyHubConversation, detectRecurringRoutineSeries, projectHubSeriesKey,
} from '../../../studio/shared/project-hub-classifier.mjs';
import { isManualChat, isReadOnlyProject } from './projection.mjs';
import { buildHubDecisions, renderDecisionStrip, shortAge } from './hub-decision-strip.mjs';

const chinese = zh => zh;
const local = project => !isReadOnlyProject(project) && !project.instanceKey.startsWith('rc~');
const machineName = (machine, L) => machine.isLocal ? L('本机', 'Local') : machine.label || machine.hostId;
function finishProject(lp) {
  const { instances, chats, decisions, primaryLocalProject } = lp;
  lp.name = lp.seriesKey ? chats[0].title : (primaryLocalProject || instances[0]).name;
  lp.readOnly = !primaryLocalProject;
  lp.isLinked = Boolean(lp.groupId);
  lp.usageChatIds = [...new Set(instances.flatMap(p => p.usageChatIds || p.chats.map(c => c.cid || c.id)))];
  lp.reportCount = decisions.filter(item => item.kind === 'report').length;
  lp.waitingCount = new Set(decisions.filter(item => item.kind !== 'report').map(item => item.cid)).size;
  lp.runningCount = chats.filter(c => c.running).length;
}

function matchesQuery(lp, needle) {
  return !needle || [lp.name, ...lp.machines.map(m => machineName(m, chinese)),
    ...lp.instances.map(p => p.name), ...lp.chats.map(c => c.title)]
    .some(value => value?.toLowerCase().includes(needle));
}

// Never mutate the multi-device projection shared with the sidebar and nav.
export function portfolioSnapshot(snapshot) {
  const byProjectId = new Map(), unread = [];
  const machines = (snapshot.machines || []).filter(m => m.online).map(machine => {
    const projects = [];
    for (const project of machine.projects || []) {
      const chats = project.chats.filter(isManualChat);
      if (!chats.length && project.chats.length) continue;
      const live = chats.length === project.chats.length ? project : {
        ...project, chats, chatCount: chats.length, lastSec: chats.reduce((max, c) => Math.max(max, c.lastSec), 0),
      };
      for (const chat of chats) if (chat.unread) unread.push(chat);
      byProjectId.set(project.instanceKey, live);
      projects.push(live);
    }
    return { ...machine, projects, standaloneChats: (machine.standaloneChats || []).filter(isManualChat) };
  });
  return { machines, projects: [...byProjectId.values()], byProjectId, triage: { unread }, onlineOnly: true };
}

export function buildLogicalProjects({
  snapshot = {}, inbox, projectHubPrefs = DEFAULT_PROJECT_HUB, query = '',
  decisions,
}) {
  if (!snapshot.onlineOnly) snapshot = portfolioSnapshot(snapshot);
  const prefs = projectHubPrefs.groups && projectHubPrefs.categories
    ? projectHubPrefs : { ...DEFAULT_PROJECT_HUB, ...projectHubPrefs };
  const groups = new Map(), hosts = new Map((snapshot.machines || []).map(m => [m.id, m]));
  for (const group of prefs.groups) for (const key of group.members) groups.set(key, group.id);
  const categories = new Map(prefs.categories.map(c => [c.scope + ':' + c.key, c.value]));
  const rows = new Map(), byChat = new Map();

  for (const project of snapshot.projects || []) {
    const key = project.instanceKey, groupId = groups.get(key) || '', logicalId = groupId || key;
    const machineKey = parseInstanceKey(key)?.machineKey;
    const machine = hosts.get(machineKey);
    const instanceCategory = categories.get('instance:' + key);
    const defaultRoutine = (instanceCategory || categories.get('group:' + groupId)) === 'routine';
    const categoryScope = instanceCategory || !groupId ? 'instance' : 'group';
    const categoryKey = categoryScope === 'group' ? groupId : key;

    function row(isRoutine, seriesKey = '') {
      const bucket = isRoutine ? 'routine' : 'core';
      const id = JSON.stringify([bucket, logicalId, seriesKey || (isRoutine ? categoryKey : '')]);
      if (!rows.has(id)) {
        rows.set(id, {
          logicalId, groupId, seriesKey, isRoutine, lastSec: 0,
          categoryScope: seriesKey ? 'series' : categoryScope, categoryKey: seriesKey || categoryKey,
          instances: [], machines: [], chats: [], decisions: [], primaryLocalProject: null,
        });
      }
      const lp = rows.get(id);
      if (!lp.instances.includes(project)) {
        lp.instances.push(project);
        if (!lp.machines.some(m => m.id === machine.id)) lp.machines.push(machine);
        if (local(project)) lp.primaryLocalProject ??= project;
      }
      return lp;
    }

    if (!project.chats.length) {
      const lp = row(defaultRoutine);
      lp.lastSec = Math.max(lp.lastSec, project.lastSec || 0);
    }
    for (const chat of project.chats) {
      const category = classifyHubConversation(chat, { snapshot, projectHubPrefs: prefs });
      // Inference is a prompt only. A series override can move independently
      // from its containing project, including back to core after triage.
      const routine = category.origin === 'user' ? category.visibility === 'routine' : defaultRoutine;
      const series = routine && category.reasonCodes.includes('category_series') ? projectHubSeriesKey(chat) : '';
      const lp = row(routine, series);
      lp.chats.push(chat);
      byChat.set(chat.cid || chat.id, lp);
      lp.lastSec = Math.max(lp.lastSec, chat.lastSec || 0);
      if (chat.title && (!lp.latest || chat.lastSec > lp.latest.lastSec)) {
        lp.latest = chat;
      }
    }
  }

  decisions ??= buildHubDecisions({ snapshot, inbox, projectHubPrefs: prefs }, Infinity);
  for (const item of decisions.allItems || decisions.items) {
    const lp = byChat.get(item.cid);
    if (lp) lp.decisions.push(item);
  }

  const coreProjects = [], routineProjects = [];
  const needle = query.trim().toLowerCase();
  for (const lp of rows.values()) {
    finishProject(lp);
    if (!matchesQuery(lp, needle)) continue;
    if (lp.isRoutine) routineProjects.push(lp);
    else coreProjects.push(lp);
  }
  coreProjects.sort((a, b) => b.lastSec - a.lastSec);
  return {
    coreProjects, routineProjects, terminals: snapshot.machines, needle, decisions,
    suspectedRoutineSeries: detectRecurringRoutineSeries(snapshot, prefs),
  };
}

function button(label, onClick, attrs = {}) {
  return h('button', { type: 'button', ...attrs, onClick(event) {
    event.stopPropagation();
    onClick?.(event);
  } }, label);
}

export function showLinkPopover(lp, trigger, snapshot, prefs, L, link) {
  const source = lp.instances[0];
  const linked = new Set(prefs.groups.flatMap(group => group.members));
  const names = project => [project.name, (project.dirPath || project.remotePath)?.split(/[\\/]/).filter(Boolean).pop()]
    .filter(Boolean).map(s => s.toLowerCase().replace(/\.git$/, '').replace(/^maga$/, 'agy-studio'));
  const hints = new Set(names(source));
  const candidates = [];
  for (const machine of snapshot.machines) {
    if (!machine.online) continue;
    for (const project of machine.projects) {
      if (project === source || linked.has(project.instanceKey)) continue;
      candidates.push({ project, machine, match: names(project).some(name => hints.has(name)) });
    }
  }
  candidates.sort((a, b) => b.match - a.match || a.project.name.localeCompare(b.project.name));
  const label = L('关联为同一项目', 'Link as one project');
  const popover = h('div', {
    className: 'ag-hub-link-popover', role: 'group', 'aria-label': label, tabindex: -1,
    onFocusout(e) { if (!popover.contains(e.relatedTarget)) popover.remove(); },
  }, h('strong', null, label),
  !candidates.length && h('p', null, L('没有可关联的在线项目', 'No other online projects available')),
  candidates.map(({ project, machine }) => button([
    h('span', { className: 'ag-proj-truncate' }, project.name), h('small', null, machineName(machine, L)),
  ], () => {
    popover.remove();
    link([source.instanceKey, project.instanceKey]);
  }, { 'data-instance-key': project.instanceKey, title: project.dirPath || project.remotePath || project.id })));
  trigger.closest('.ag-hub-card-slot').append(popover);
  (popover.querySelector('button') || popover).focus();
  popover.scrollIntoView?.({ block: 'nearest' });
}

function projectMenu(lp, L, actions) {
  const project = lp.primaryLocalProject;
  function close() {
    menu.hidden = true;
    setAttr(trigger, 'aria-expanded', false);
  }
  function option(key, label, run) {
    return button(label, () => {
      close();
      run();
    }, { 'data-action': key });
  }
  const trigger = button('⋯', () => {
    menu.hidden = !menu.hidden;
    setAttr(trigger, 'aria-expanded', !menu.hidden);
    if (!menu.hidden) menu.firstElementChild.focus();
  }, {
    className: 'ag-hub-menu-toggle', 'aria-label': L('项目操作', 'Project actions'), 'aria-expanded': false,
  });
  const menu = h('div', {
    className: 'ag-hub-menu', hidden: true,
    onFocusout(event) {
      if (!menu.contains(event.relatedTarget) && event.relatedTarget !== trigger) close();
    },
    onKeydown(event) {
      if (event.key === 'Escape') { close(); trigger.focus(); }
    },
  },
  lp.isLinked
    ? option('unlink', L('解除关联', 'Unlink'), () => actions.onUnlinkGroup?.(lp.groupId))
    : option('link', L('关联为同一项目', 'Link as one project'), () => actions.onLinkProject?.(lp, trigger)),
  option('routine', L('移入例行', 'Move to routine'), () => actions.onToggleProjectCategory?.(lp, 'routine')),
  project && option('new-chat', L('新建对话', 'New chat'), () => actions.onStartNewChat?.(project)),
  project && project.id !== 'default-cli-project' &&
    option('project', L('本机项目操作', 'Local project actions'), () => actions.onOpenProjectMenu?.(project, trigger)));
  return { menu, trigger };
}

// Scope status, menu targets and actions to this instance. Navigation always
// receives the original logical project so both cards open the same room.
function instanceCard(room, project, machine) {
  if (room.instances.length === 1) return room;
  const chats = room.chats.filter(c => c.projectInstanceKey === project.instanceKey);
  const latest = chats.reduce((best, c) => !best || c.lastSec > best.lastSec ? c : best, null);
  const lp = {
    ...room, instances: [project], machines: [machine], chats, latest,
    primaryLocalProject: local(project) ? project : null, lastSec: latest?.lastSec || 0,
    decisions: room.decisions.filter(d => d.projectInstanceKey === project.instanceKey),
  };
  if (lp.categoryScope === 'instance') lp.categoryKey = project.instanceKey;
  finishProject(lp);
  return lp;
}

function projectCard(lp, room, L, formatAge, actions) {
  const { menu, trigger } = projectMenu(lp, L, actions);
  const project = lp.instances[0];
  const status = lp.waitingCount ? lp.waitingCount + L(' 待确认', ' awaiting input')
    : lp.runningCount ? lp.runningCount + L(' 运行中', ' running') : lp.reportCount ? L('新汇报', 'New report') : '';
  const open = () => actions.openRoom?.(room, lp.instances[0].instanceKey);
  const card = h('article', {
    className: 'ag-proj-card ag-hub-card', 'data-logical-id': lp.logicalId, 'data-instance-key': project.instanceKey,
    'data-ag-proj-id': project.id, 'data-last-sec': lp.lastSec,
    ...(!lp.readOnly && { 'data-ag-proj-chat-ids': lp.usageChatIds.join(','), 'data-ag-proj-dir': project.dirPath || '' }),
    tabindex: 0, 'aria-label': lp.name,
    onClick: open,
    onKeydown(event) {
      if (event.target === event.currentTarget && ['Enter', ' '].includes(event.key)) {
        event.preventDefault();
        open();
      }
    },
  },
  h('div', { className: 'ag-hub-card-head' },
    h('span', { className: 'ag-proj-avatar', 'aria-hidden': true }, Array.from(lp.name)[0]?.toUpperCase()),
    h('strong', { className: 'ag-proj-truncate', title: lp.name }, lp.name),
    !lp.readOnly && h('span', { className: 'ag-proj-card-usage', 'data-ag-proj-usage-badge': '', hidden: true }),
    trigger),
  h('div', { className: 'ag-hub-card-status' }, status && h('span', {
    className: 'ag-proj-status', 'data-status': lp.waitingCount ? 'waiting' : lp.runningCount ? 'running' : 'report',
  }, status),
  !lp.readOnly && project.dirPath && h('span', {
    className: 'ag-proj-remote-badges', 'data-ag-proj-remote-dir': project.dirPath, hidden: true,
  })),
  h('div', { className: 'ag-proj-truncate', title: lp.latest?.title }, lp.latest?.title),
  h('div', { className: 'ag-hub-card-footer' },
    [lp.lastSec && formatAge(lp.lastSec), lp.chats.length + L(' 个对话', lp.chats.length === 1 ? ' chat' : ' chats')]
      .filter(Boolean).join(' · ')));
  return h('div', { className: 'ag-hub-card-slot' }, card, menu);
}

// Each observation colors only its UTC day. Gaps are unknown, never inferred idle.
function activity14d(chats, now) {
  const cells = Array(14).fill(0);
  for (const chat of chats) {
    for (const row of [chat, ...(chat.observations || [])]) {
      if (!row || row.offlineCache || row.coverageAvailable === false || row.remoteAvailable === false) continue;
      const time = row.observedAt ?? row.ts ?? row.updatedAt ?? row.lastSec * 1000;
      const index = 13 + Math.floor(time / 86400000) - Math.floor(now / 86400000);
      if (!(time > 0 && time <= now && index >= 0)) continue;
      const status = row.statusKind || row.status;
      const rank = row.waiting || ['waiting', 'pending'].includes(status) ? 3 :
        row.running || ['running', 'active'].includes(status) ? 2 : status === 'idle' ? 1 : 0;
      cells[index] = Math.max(cells[index], rank);
    }
  }
  return cells.map(n => ['unknown', 'idle', 'active', 'waiting'][n]);
}

function routineStrip(projects, expanded, L, actions) {
  const now = Date.now();
  return h('section', { className: 'ag-hub-routine-strip' },
    button(L('例行自动化', 'Routine') + ' (' + projects.length + ')', () => actions.onToggleRoutine?.(),
      { 'aria-expanded': expanded }),
    expanded && projects.map(lp => {
      const dots = activity14d(lp.chats, now).map((state, index) => {
        const day = new Date(now - (13 - index) * 86400000).toISOString().slice(0, 10);
        return h('span', { className: 'ag-hub-activity-dot ag-hub-dot', 'data-state': state, title: day + ' · ' + state },
          { unknown: '·', idle: '○', active: '●', waiting: '◆' }[state]);
      });
      return h('div', { className: 'ag-hub-routine-row' },
        button([h('span', { className: 'ag-proj-truncate' }, lp.name), h('span', { className: 'ag-hub-dots' }, dots)],
          () => actions.openRoom?.(lp)),
        button(L('移回核心', 'Move to core'), () => actions.onToggleProjectCategory?.(lp, 'core')));
    }));
}

// Move existing slots so hydrated badges and menu focus survive usage updates.
export function sortPortfolio(view, mode, usage = {}) {
  for (const grid of view.querySelectorAll('.ag-hub-grid')) {
    const rows = [...grid.children].map(slot => {
      const card = slot.firstElementChild;
      const tokens = card.hasAttribute('data-ag-proj-dir') ? usage[card.dataset.agProjId]?.totalTokens : 0;
      return { slot, tokens: Number(tokens || 0), name: card.getAttribute('aria-label'), time: Number(card.dataset.lastSec) };
    });
    rows.sort((a, b) => (mode === 'usage' ? b.tokens - a.tokens : mode === 'name' ? a.name.localeCompare(b.name) : 0)
      || b.time - a.time);
    rows.forEach(({ slot }, index) => {
      if (grid.children[index] !== slot) grid.insertBefore(slot, grid.children[index]);
    });
  }
}

function terminalSections(portfolio, collapsed, L, formatAge, actions) {
  const sections = new Map(portfolio.terminals.map(machine => [machine.id, { machine, cards: [] }]));
  for (const room of portfolio.coreProjects) {
    for (const project of room.instances) {
      const section = sections.get(parseInstanceKey(project.instanceKey).machineKey);
      const card = instanceCard(room, project, section.machine);
      section.cards.push({ card, room });
    }
  }
  return [...sections.values()].sort((a, b) => Number(b.machine.isLocal) - Number(a.machine.isLocal))
    .map(({ machine, cards }) => {
      if (portfolio.needle && !cards.length) return null;
      const { id } = machine;
      const grid = h('div', { className: 'ag-hub-grid ag-proj-grid' },
        cards.map(({ card, room }) => projectCard(card, room, L, formatAge, actions)));
      const toggle = button([
        h('span', { className: 'ag-machine-dot', 'aria-hidden': true }),
        h('strong', null, machineName(machine, L)),
      ], () => {
        if (collapsed.has(id)) collapsed.delete(id);
        else collapsed.add(id);
        sync();
      });
      function sync() {
        const closed = collapsed.has(id);
        setAttr(toggle, 'aria-expanded', !closed);
        grid.hidden = closed;
      }
      sync();
      return h('section', { className: 'ag-hub-terminal-section', 'data-terminal-id': id },
        h('header', { className: 'ag-hub-terminal-head' }, toggle), grid);
    });
}

export function renderHubPortfolio({
  portfolio, decisions = portfolio.decisions, routineExpanded = false, collapsedTerminals = new Set(),
  activeCategory, onFilterChange, sortMode = 'recent', usageMap,
  bulkDismissed = false, L = chinese, formatAge = sec => shortAge(sec, L), actions = {},
}) {
  const series = portfolio.suspectedRoutineSeries;
  const n = series.reduce((sum, entry) => sum + entry.count, 0);
  const banner = !bulkDismissed && n > 0 && h('div', { className: 'ag-hub-routine-banner' },
    button(L('将 ' + n + ' 条疑似巡检归入例行', 'Mark ' + n + ' possible checks as routine'),
      () => actions.onBulkMarkRoutine?.(series), { 'data-routine': 'confirm' }),
    button(L('暂不处理', 'Not now'), () => actions.onDismissBulk?.(), { 'data-routine': 'dismiss' }));
  const view = h('div', { className: 'ag-hub-portfolio' },
    renderDecisionStrip({ decisions, activeCategory, onFilterChange, formatAge, L, onAction: actions.onDecisionAction }),
    terminalSections(portfolio, collapsedTerminals, L, formatAge, actions),
    banner, routineStrip(portfolio.routineProjects, routineExpanded, L, actions));
  sortPortfolio(view, sortMode, usageMap);
  return view;
}
