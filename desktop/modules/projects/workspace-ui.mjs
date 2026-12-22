import {
  bindEvent, dropAttr, findAll, findOne, h, hasAttr, iconPendingGlyph, nearest, pageElements, readAttr, rectOf,
  setAttr, setChildren, unbindEvent, EVENT_PROJECTS_USAGE_UPDATED, ATTR_ARIA_EXPANDED, ATTR_SIDEBAR_SECTION_DROP_ID, SEL_BUTTON_PROJECT_HEADER,
  SEL_SIDEBAR_SECTION_DROP_ID, UI_AG_CLAUDE_UNREAD_DOT,
} from '../../core/dom.mjs';
import { indexesOf, summariesOf, summaryGet } from '../../core/env.mjs';
import { isSummaryDesktopUnread } from '../remote-tap-helpers.mjs';
import { rpcReady } from '../../core/ui-helpers.mjs';
import { desktopRpc } from '../../../studio/shared/rpc-client.mjs';
import {
  bulkCategorizeRoutineSeries, DEFAULT_PROJECT_HUB,
  linkProjectHubInstances, setProjectHubCategory, unlinkProjectHubGroup,
} from '../../../studio/shared/project-hub-schema.mjs';
import { isFreshReportChat } from '../../../studio/shared/project-hub-classifier.mjs';
import { formatSubchatPillTooltip } from '../../../studio/shared/subchat-tree.mjs';
import { formatRunningStatusTooltip, pickDominantRunningSubkind, renderRunningGlyphEl } from '../sidebar-status.mjs';
import { isReadOnlyProject, projectMultideviceState } from './projection.mjs';
import { buildHubDecisions } from './hub-decision-strip.mjs';
import { buildLogicalProjects, portfolioSnapshot, renderHubPortfolio, sortPortfolio, showLinkPopover } from './hub-portfolio.mjs';
import { createProjectRoomView } from './hub-room.mjs';
import { hydratePortfolioRemoteBadges } from './remote-pr-ui.mjs';
import { parseRemoteConversationRef } from '../../../remote/shared/protocol.mjs';

export function fetchProjectWorkspaceStatus(project, pState, { force = false } = {}) {
  if (!project?.dirPath || project.isRemoteHost || isReadOnlyProject(project) || !rpcReady()) return null;
  const { dirPath } = project;
  const worktreePath = pState.pdActiveWorktreeByProj?.[dirPath] || '';
  const key = worktreePath ? `${dirPath}::${worktreePath}` : dirPath;
  const previous = pState.projectsWorkspaceStatusMap[key];
  if (!force && Date.now() - previous?.fetchedAt < 15000) return previous;
  if (pState.projectsWorkspaceBusyDirs.has(key)) return previous || null;
  pState.projectsWorkspaceBusyDirs.add(key);
  return desktopRpc.project.workspace.read({ dirPath, worktreePath, force }).then(res => {
    if (!res?.ok) return null;
    const cache = pState.projectsWorkspaceStatusMap;
    if (!res.fetchedAt) res = { ...res, fetchedAt: Date.now() };
    cache[key] = res;
    if (res.activeWorktreePath) cache[dirPath + '::' + res.activeWorktreePath] = res;
    if (!worktreePath || worktreePath === dirPath || res.activeWorktreePath === dirPath) cache[dirPath] = res;
    const hasWorktrees = res.worktrees?.length > 0;
    if (hasWorktrees) {
      pState.repoWorktreesMap[dirPath] = {
        ts: Date.now(), hasStats: true,
        data: { ok: true, mainDirPath: res.mainDirPath || dirPath, worktrees: res.worktrees },
      };
    }
    const policy = res.workflowPolicy, prior = pState.pdWorkflowPolicyByProj[dirPath];
    const knownRepo = hasWorktrees || res.git || prior?.gitState === 'ready' || prior?.localGuardrailActive;
    if (policy && !(policy.gitState === 'unknown' && prior) && !(policy.gitState === 'none' && knownRepo)) {
      pState.pdWorkflowPolicyByProj[dirPath] = policy;
    }
    return res;
  }).catch(() => null).finally(() => pState.projectsWorkspaceBusyDirs.delete(key));
}

export function machineLabel(machine, L) {
  if (machine.isLocal) return L('本机', 'Local');
  const raw = String(machine.label || '').trim();
  const stripped = raw
    .replace(/^[\w.]+-(?=mac|imac|desktop|laptop|thinkpad|workstation|windows|pc\b|[a-z]+-\d)/i, '')
    .replace(/-local(?:-[a-z0-9]+){1,2}$/i, '')
    .replace(/\.local$/i, '');
  return stripped || raw;
}

export function machineDot(machine) {
  return h('span', { className: 'ag-machine-dot', 'data-offline': String(!machine.online), 'aria-hidden': true });
}

function statusGlyph(kind, subkind) {
  if (kind === 'running') return renderRunningGlyphEl(subkind);
  if (kind === 'pending') return iconPendingGlyph(subkind);
  if (kind === 'unread') return h('span', { className: UI_AG_CLAUDE_UNREAD_DOT });
  return null;
}

// Collapsed native projects share the same status glyphs and live summaries.
function restoreTitle(btn) {
  if (!hasAttr(btn, 'data-ag-folder-tip')) return;
  setAttr(btn, 'title', readAttr(btn, 'data-ag-orig-folder-title'));
  dropAttr(btn, 'data-ag-folder-tip');
  dropAttr(btn, 'data-ag-orig-folder-title');
}

export function syncFolderStatusBadges(bindings, statuses, L, ancestors) {
  if (!bindings) {
    pageElements('.ag-claude-folder-badges').forEach(el => el.remove());
    pageElements('button[data-ag-folder-tip]').forEach(restoreTitle);
    return;
  }
  for (const btn of findAll(bindings.sidebar, SEL_BUTTON_PROJECT_HEADER)) {
    const host = nearest(btn, '.group\\/header') || btn.parentElement;
    let badges = findOne(host, ':scope > .ag-claude-folder-badges');
    let id = readAttr(nearest(btn, SEL_SIDEBAR_SECTION_DROP_ID), ATTR_SIDEBAR_SECTION_DROP_ID);
    if (!id) for (const { memoizedProps: p } of ancestors(btn, 10)) {
      id = p?.projectId || p?.brandedProjectId;
      if (id) break;
    }
    const ids = readAttr(btn, ATTR_ARIA_EXPANDED) === 'false' && bindings.groupsById.get(id);
    const items = [...new Set(ids || [])].map(cid => statuses.get(cid)).filter(Boolean);
    if (!items.length) {
      badges?.remove();
      restoreTitle(btn);
      continue;
    }
    if (!badges) {
      if (!host.style.position && !host.classList.contains('relative')) host.style.position = 'relative';
      badges = h('div', { className: 'ag-claude-folder-badges', 'data-maga-own': '1', 'aria-hidden': true });
      host.appendChild(badges);
    }
    if (!hasAttr(btn, 'data-ag-folder-tip')) {
      setAttr(btn, 'data-ag-orig-folder-title', readAttr(btn, 'title'));
      setAttr(btn, 'data-ag-folder-tip', 'true');
    }
    const labels = { pending: L('待处理', 'pending'), running: L('运行中', 'running'), unread: L('已完成未读', 'unread') };
    const groups = Object.keys(labels).map(kind => items.filter(item => item.kind === kind)).filter(group => group.length);
    const counts = groups.map(group => group.length + ' ' + labels[group[0].kind]);
    const details = groups.flatMap(group => group.slice(0, 3)).slice(0, 4).map(item =>
      item.kind === 'running' ? item.title + ' · ' + formatRunningStatusTooltip(item, L) : labels[item.kind] + ' · ' + item.title);
    setAttr(btn, 'title', [counts.join(' · '), ...details].join('\n'));
    const summary = groups.slice(0, 2).map(group => {
      const { kind, subkind } = group[0];
      return [kind, kind === 'running' ? pickDominantRunningSubkind(group.map(it => it.subkind)) : subkind, group.length];
    });
    if (setAttr(badges, 'data-ag-sig', JSON.stringify(summary))) {
      setChildren(badges, summary.map(([kind, subkind, count]) => h('span', {
        className: 'ag-claude-folder-badge', 'data-kind': kind, 'data-subkind': subkind,
      }, statusGlyph(kind, subkind), count)));
    }
  }
}

const NATIVE_META_TESTIDS = new Set(['conversation-pinned-indicator']);
const NATIVE_STATUS_TESTIDS = new Set([
  'status-loading-spinner', 'status-unread-dot', 'status-task-running', 'attention-dot',
]);

function isNativeStatusNode(el) {
  if (!el || el.nodeType !== 1) return false;
  if (readAttr(el, 'data-maga-own') === '1' || el.classList?.contains('ag-row-status-glyph') ||
      el.classList?.contains('ag-standalone-host')) return false;
  const testid = readAttr(el, 'data-testid');
  if (NATIVE_META_TESTIDS.has(testid)) return false;
  if (NATIVE_STATUS_TESTIDS.has(testid) || readAttr(el, 'data-screenshot-volatile') === 'true') return true;
  if (el.querySelector?.('[data-testid="attention-dot"], [data-testid="status-loading-spinner"], [data-testid="status-unread-dot"], [data-testid="status-task-running"]')) {
    return true;
  }
  // Bare metadata icons (swords/schedule) are direct SVG children; native L0 glyphs are non-SVG or status-task-running.
  return el.tagName !== 'SVG' && el.tagName !== 'svg';
}

function restoreRowTitle(row) {
  if (!hasAttr(row, 'data-ag-row-tip')) return;
  setAttr(row, 'title', readAttr(row, 'data-ag-orig-row-title'));
  dropAttr(row, 'data-ag-row-tip');
  dropAttr(row, 'data-ag-orig-row-title');
}

export function syncSidebarRowStatuses(bindings, statuses, L, {
  environments = null, activeEnvKeys = [], subchatTreesByParent = null, subchatParentByChild = null,
} = {}) {
  if (!bindings?.sidebar) {
    pageElements('.ag-row-status-glyph[data-maga-own="1"], .ag-standalone-host[data-maga-own="1"], .ag-row-subchat-pill[data-maga-own="1"]').forEach(el => el.remove());
    pageElements('.agy-row-status[data-ag-row-status]').forEach(slot => {
      dropAttr(slot, 'data-ag-row-status');
      dropAttr(slot, 'data-ag-row-subkind');
    });
    pageElements('[data-ag-native-status-hidden="1"]').forEach(el => dropAttr(el, 'data-ag-native-status-hidden'));
    pageElements('[data-testid="conversation-row-sidebar"][data-ag-compact-standalone="1"]').forEach(row => {
      dropAttr(row, 'data-ag-compact-standalone');
    });
    pageElements('[data-testid="conversation-row-sidebar"][data-ag-subchat-child]').forEach(row => dropAttr(row, 'data-ag-subchat-child'));
    pageElements('[data-testid="conversation-row-sidebar"][data-ag-row-tip]').forEach(restoreRowTitle);
    return;
  }
  const pendingLabel = L('待处理', 'pending');
  const machineByHost = new Map();
  for (const m of environments || []) {
    if (m?.id) machineByHost.set(m.id, m);
  }
  const filteredSingleMachine = Array.isArray(activeEnvKeys) && activeEnvKeys.length > 0;
  for (const row of findAll(bindings.sidebar, '[data-testid="conversation-row-sidebar"][data-cascade-id]')) {
    const cid = readAttr(row, 'data-cascade-id');
    const slot = findOne(row, '.agy-row-status');
    // Compact standalone rows that only carry a machine subtitle (no worktree/project SVG icon)
    const sectionWrap = nearest(row, '[data-sidebar-section-id]');
    const inStandalone = readAttr(sectionWrap, 'data-sidebar-section-id') === 'standalone';
    const subtext = inStandalone ? readAttr(row, 'data-subtext') : '';
    const titleCol = inStandalone && subtext ? findOne(row, '.flex-col') : null;
    const subSpan = titleCol?.children?.length === 2 ? titleCol.children[1] : null;
    const isMachineOnlySub = Boolean(subSpan && !findOne(subSpan, 'svg') && subSpan.classList?.contains('text-muted-foreground'));
    if (isMachineOnlySub) setAttr(row, 'data-ag-compact-standalone', '1');
    else dropAttr(row, 'data-ag-compact-standalone');
    if (cid && subchatParentByChild?.has(cid)) setAttr(row, 'data-ag-subchat-child', '1');
    else dropAttr(row, 'data-ag-subchat-child');

    if (!slot) continue;
    const subTree = cid ? subchatTreesByParent?.get(cid) : null;
    let subPill = findOne(slot, ':scope > .ag-row-subchat-pill[data-maga-own="1"]');
    if (subTree?.counts?.total > 0) {
      if (!subPill) {
        subPill = h('span', { className: 'ag-row-subchat-pill', 'data-maga-own': '1', 'data-ag-i18n-ignore': '1' });
        slot.appendChild(subPill);
      }
      const txt = String(subTree.counts.total);
      if (subPill.textContent !== txt) subPill.textContent = txt;
      const activeKind = subTree.counts.pending > 0 ? 'pending' : subTree.counts.running > 0 ? 'running' : '';
      if (activeKind) setAttr(subPill, 'data-active-kind', activeKind);
      else dropAttr(subPill, 'data-active-kind');
      setAttr(subPill, 'title', formatSubchatPillTooltip(subTree.counts, L));
    } else subPill?.remove();
    let hostTag = findOne(slot, ':scope > .ag-standalone-host[data-maga-own="1"]');
    const parsedRemote = parseRemoteConversationRef(cid);
    const remoteHostId = parsedRemote?.hostId || '';
    if (isMachineOnlySub && remoteHostId && !filteredSingleMachine) {
      const hostMachine = machineByHost.get('rc~' + remoteHostId) || { id: 'rc~' + remoteHostId, label: subtext || remoteHostId, isLocal: false };
      const shortHost = machineLabel(hostMachine, L);
      if (!hostTag) {
        hostTag = h('span', { className: 'ag-standalone-host', 'data-maga-own': '1', 'data-ag-i18n-ignore': '1', title: hostMachine.label || subtext });
        slot.appendChild(hostTag);
      }
      if (hostTag.textContent !== shortHost) hostTag.textContent = shortHost;
      setAttr(hostTag, 'title', hostMachine.label || subtext);
    } else {
      hostTag?.remove();
    }

    const status = cid ? statuses.get(cid) : null;
    let own = findOne(slot, ':scope > .ag-row-status-glyph[data-maga-own="1"]');
    if (!status) {
      own?.remove();
      dropAttr(slot, 'data-ag-row-status');
      dropAttr(slot, 'data-ag-row-subkind');
      for (const child of slot.children) dropAttr(child, 'data-ag-native-status-hidden');
      if (isMachineOnlySub) {
        if (!hasAttr(row, 'data-ag-row-tip')) {
          setAttr(row, 'data-ag-orig-row-title', readAttr(row, 'title'));
          setAttr(row, 'data-ag-row-tip', '1');
        }
        const rawTitle = readAttr(row, 'data-ag-orig-row-title') || readAttr(row, 'aria-label') || '';
        const tipHost = remoteHostId ? (machineByHost.get('rc~' + remoteHostId)?.label || subtext) : L('本机', 'This computer');
        if (tipHost && rawTitle) setAttr(row, 'title', rawTitle + ' · ' + tipHost);
      } else {
        restoreRowTitle(row);
      }
      continue;
    }
    const subkind = status.subkind || '';
    setAttr(slot, 'data-ag-row-status', status.kind);
    setAttr(slot, 'data-ag-row-subkind', subkind);
    for (const child of slot.children) {
      if (child === own || child === hostTag) continue;
      if (isNativeStatusNode(child)) setAttr(child, 'data-ag-native-status-hidden', '1');
      else dropAttr(child, 'data-ag-native-status-hidden');
    }
    if (!own) {
      own = h('span', { className: 'ag-row-status-glyph', 'data-maga-own': '1', 'data-ag-i18n-ignore': '1', 'aria-hidden': 'true' });
      slot.appendChild(own);
    }
    setAttr(own, 'data-kind', status.kind);
    setAttr(own, 'data-subkind', subkind);
    const sig = status.kind + ':' + subkind;
    if (setAttr(own, 'data-ag-sig', sig)) {
      setChildren(own, statusGlyph(status.kind, subkind));
    }
    if (status.kind === 'running' || status.kind === 'pending') {
      if (!hasAttr(row, 'data-ag-row-tip')) {
        setAttr(row, 'data-ag-orig-row-title', readAttr(row, 'title'));
        setAttr(row, 'data-ag-row-tip', '1');
      }
      const nextTitle = status.kind === 'running'
        ? status.title + '\n' + formatRunningStatusTooltip(status, L)
        : pendingLabel + ' · ' + status.title;
      setAttr(row, 'title', nextTitle);
    } else {
      restoreRowTitle(row);
    }
  }
}

const button = (attrs, ...children) => h('button', { type: 'button', ...attrs }, ...children);
const DISMISS_STORAGE = 'ag_hub_dismissed_v1';
const DISMISS_TTL_MS = 7 * 86400000;

function readDismissals() {
  try {
    const saved = JSON.parse(window.localStorage.getItem(DISMISS_STORAGE));
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) return new Map(Object.entries(saved));
  } catch {}
  return new Map();
}

function attentionKeys(saved, key) {
  const now = Date.now();
  if (key) saved.set(key, now);
  const entries = [...saved].filter(([, time]) =>
    Number.isFinite(time) && time <= now && now - time <= DISMISS_TTL_MS);
  if (key || entries.length !== saved.size || entries.length > 200) {
    entries.sort((a, b) => a[1] - b[1]);
    saved.clear();
    for (const [id, time] of entries.slice(-200)) saved.set(id, time);
    try {
      window.localStorage.setItem(DISMISS_STORAGE, JSON.stringify(Object.fromEntries(saved)));
    } catch {} // Keep the in-memory dismissals when storage is restricted.
  }
  return new Set(saved.keys());
}

function diffViewedKeys(prev, next, maxKeys = 8) {
  const out = new Set();
  if (prev === next) return out;
  const prevMap = prev instanceof Map ? prev : new Map(prev && typeof prev === 'object' ? Object.entries(prev) : []);
  const nextMap = next instanceof Map ? next : new Map(next && typeof next === 'object' ? Object.entries(next) : []);
  for (const [k, v] of nextMap) {
    if (Number(prevMap.get(k)) !== Number(v)) {
      out.add(k);
      if (out.size > maxKeys) return null;
    }
  }
  for (const [k, v] of prevMap) {
    if (!nextMap.has(k) && Number(v) !== 0) {
      out.add(k);
      if (out.size > maxKeys) return null;
    }
  }
  return out;
}

export function createProjectWorkspaceUi(ctx, actions) {
  const { L, pState, classifySidebarConversation, getActiveCascadeId } = ctx;
  let search, body, pendingProjectId;
  let inputs = [], snapshot, hubSnapshot, rendered, minute;
  let activeRoomId, roomBucket, showroomScroll, toolbar, modelSelection, modelConfig;
  const collapsedTerminals = new Set();
  let dismissals, oldestFreshReport;
  let activeCategory = 'all';
  let renderedHub, renderedPicker, dismissed = false, routineOpen = false;
  const useCapsule = () => actions.studioPrefs?.()?.get()?.modelEffortPicker !== false;
  const hubPrefs = () => actions.studioPrefs?.()?.get()?.projectHub || DEFAULT_PROJECT_HUB;

  // Reuse the same projection across the sidebar, nav badge and the open view.
  function read(state, locations, force = false) {
    // The draft model can change without any project or conversation changes.
    const config = state?.userStatus?.cascadeModelConfigData;
    if (activeRoomId && (state?.modelSelection !== modelSelection || config !== modelConfig)) {
      hubRoom.syncModel(projectModel());
    }
    modelSelection = state?.modelSelection;
    modelConfig = config;
    const activeCid = getActiveCascadeId(), windowFocused = document.hasFocus?.() ?? true;
    const summaries = summariesOf(state), indexes = indexesOf(state), rawProjects = state?.sidebarProjects?.projects;
    const viewed = state?.conversation?.localLastViewedTimes, optEpoch = pState.optimisticEpoch || 0;
    const machinesKey = JSON.stringify(locations.map(
      loc => [loc?.id, loc?.kind, loc?.label, loc?.availability, loc?.online, loc?.readOnlyReason]
    ));
    const next = [summaries, indexes, rawProjects, machinesKey, optEpoch, viewed, activeCid, windowFocused];
    if (!force && next.every((item, i) => inputs[i] === item)) return snapshot;
    const structuralSame = !force && snapshot &&
      inputs[0] === next[0] && inputs[1] === next[1] && inputs[2] === next[2] && inputs[3] === next[3] && inputs[4] === next[4];
    if (structuralSame) {
      const affected = diffViewedKeys(inputs[5], viewed, 8);
      if (affected !== null) {
        if (inputs[6]) affected.add(inputs[6]);
        if (activeCid) affected.add(activeCid);
        const viewedObj = viewed instanceof Map ? Object.fromEntries(viewed) : viewed;
        let unreadFlipped = false;
        for (const cid of affected) {
          const chat = snapshot.byChatId.get(cid);
          if (!chat || chat.offlineCache || chat.waiting || chat.running) continue;
          const sum = summaryGet(state, cid);
          const cls = classifySidebarConversation?.(cid, sum, state, activeCid, windowFocused);
          if (cls) snapshot.statuses.set(cid, cls);
          else snapshot.statuses.delete(cid);
          const nextUnread = cls ? cls.kind === 'unread' : isSummaryDesktopUnread(cid, sum, {
            activeDesktopCid: activeCid, windowFocused, localLastViewedTimes: viewedObj, waitingSteps: chat.waitingSteps,
          });
          if (nextUnread !== chat.unread) {
            const delta = nextUnread ? 1 : -1;
            chat.unread = nextUnread;
            chat.statusKind = nextUnread ? 'unread' : 'idle';
            if (chat.projectInstanceKey) {
              const proj = snapshot.byProjectId.get(chat.projectInstanceKey);
              if (proj) proj.unreadCount = Math.max(0, (proj.unreadCount || 0) + delta);
            }
            const machine = snapshot.machines.find(m => m.hostId === (chat.remoteHostId || ''));
            if (machine) {
              machine.counts.unread = Math.max(0, machine.counts.unread + delta);
              machine.counts.idle = Math.max(0, machine.counts.idle - delta);
            }
            snapshot.counts.unread = Math.max(0, snapshot.counts.unread + delta);
            snapshot.counts.idle = Math.max(0, snapshot.counts.idle - delta);
            unreadFlipped = true;
          }
        }
        inputs = next;
        if (unreadFlipped) {
          const nextUnreadList = [];
          for (const c of snapshot.byChatId.values()) {
            if (c.unread) nextUnreadList.push(c);
          }
          nextUnreadList.sort((a, b) => (a.pinned ? 0 : 1) - (b.pinned ? 0 : 1) || (b.lastSec || 0) - (a.lastSec || 0));
          snapshot.triage.unread = nextUnreadList;
          hubSnapshot = null;
          rendered = null;
        }
        return snapshot;
      }
    }
    inputs = next;
    const statuses = new Map();
    snapshot = projectMultideviceState({
      state, locations, activeCid, windowFocused,
      optimisticArchivedProjectIds: pState.optimisticallyArchivedProjectIds,
      optimisticDeletedProjectIds: pState.optimisticallyDeletedProjectIds,
      optimisticProjectNames: pState.optimisticProjectNames,
      classifyConversation(id, ...args) {
        const status = classifySidebarConversation?.(id, ...args);
        if (status) statuses.set(id, status);
        return status;
      },
    });
    const byChatId = new Map();
    for (const machine of snapshot.machines) {
      for (const chat of machine.standaloneChats) byChatId.set(chat.id, chat);
      for (const project of machine.projects) {
        for (const chat of project.chats) byChatId.set(chat.id, chat);
      }
    }
    // A cached chat may identify a host before it becomes a native filter target.
    const ids = new Set(locations.filter(loc => !loc?.kind || loc.kind === 'machine').map(loc => loc?.id));
    const environments = snapshot.machines.filter(machine => machine.isLocal || ids.has(machine.id));
    snapshot = { ...snapshot, byChatId, statuses, environments, summaries, machinesKey };
    hubSnapshot = null;
    return snapshot;
  }

  function changeHub(edit, message) {
    const prefs = actions.studioPrefs();
    const before = hubPrefs();
    let next;
    try {
      next = edit(before);
    } catch {
      actions.showProjectsFloatingNotice(L('配置无效或超出容量，未更改', 'Invalid settings or size limit exceeded.'));
      return false;
    }
    prefs.patch({ projectHub: next });
    if (!message) return true;
    actions.showProjectsFloatingNotice(message, {
      actionLabel: L('撤销', 'Undo'),
      onAction() {
        // Do not undo a newer edit or a different writer's same-revision save.
        if (JSON.stringify(hubPrefs()) !== JSON.stringify(next)) {
          actions.showProjectsFloatingNotice(L('项目设置已更改', 'Project settings have changed'));
          return;
        }
        prefs.patch({ projectHub: { ...before, rev: next.rev + 1 } });
      },
    });
  }

  const categorize = series => changeHub(prefs => bulkCategorizeRoutineSeries(prefs, series),
    L('已归入例行巡检', 'Moved to routine checks'));

  function selectRoom(lp, instanceKey) {
    if (!activeRoomId) showroomScroll = body.scrollTop;
    activeRoomId = lp.logicalId;
    const list = lp.isRoutine ? 'routineProjects' : 'coreProjects';
    roomBucket = { list, instanceKey, seriesKey: lp.seriesKey, categoryKey: lp.categoryKey };
    body.scrollTop = 0;
  }

  function resolveRoom(portfolio, id) {
    // A native ID may be shared by a local project and a remote twin.
    const instance = hubSnapshot.byProjectId.get(id) ||
      hubSnapshot.projects.find(p => p.id === id && !p.isRemote) ||
      hubSnapshot.projects.find(p => p.id === id);
    const matches = lp => lp.logicalId === id || lp.instances.includes(instance);
    const match = portfolio.coreProjects.find(matches) || portfolio.routineProjects.find(matches);
    if (match) selectRoom(match, instance?.instanceKey);
  }

  function back() {
    const id = activeRoomId;
    hubRoom.leave();
    activeRoomId = null;
    draw();
    body.scrollTop = showroomScroll;
    const cards = [...findAll(body, '.ag-hub-card')].filter(card => card.dataset.logicalId === id);
    (cards.find(card => card.dataset.instanceKey === roomBucket.instanceKey) || cards[0])?.focus({ preventScroll: true });
  }

  function escape() {
    const popup = findOne(body, '.ag-hub-link-popover, .ag-hub-menu:not([hidden])');
    if (popup) {
      const trigger = findOne(popup.parentElement, '.ag-hub-menu-toggle');
      if (popup.classList.contains('ag-hub-menu')) trigger.click();
      else popup.remove();
      trigger.focus();
    } else if (activeRoomId) back();
    else return false;
    return true;
  }

  function onDecisionAction({ type, item, dismissKey }) {
    if (type === 'dismiss') return draw(dismissKey);
    actions.openConversationFromProject(item.cid);
  }

  function onOpenProjectMenu(project, trigger) {
    const bounds = rectOf(trigger);
    actions.openProjectActionMenu(project, bounds.right - 216, bounds.bottom + 6, trigger);
  }

  function openRoom(lp, instanceKey) {
    selectRoom(lp, instanceKey);
    draw();
  }

  function projectModel() {
    const prefs = actions.studioPrefs?.()?.get();
    return prefs?.newChatProjectModel || prefs?.defaultModel;
  }

  const hubRoom = createProjectRoomView({
    onRowsChanged: actions.notifyViewChange,
    formatShortHomePath: actions.formatShortHomePath,
    modelApi: ctx.modelApi, L, formatAge: actions.formatProjectTimeAgo, onBack: back, onSwitchProject: openRoom, onOpenProjectMenu,
    onOpenChat: actions.openConversationFromProject, onStartNewChat: actions.startNewChatInProject,
    onOpenDir: actions.onOpenDir, onOpenGuidelines: actions.onOpenGuidelines, onMutateChat: actions.onMutateChat,
    pState, onLaunchMaint: actions.onLaunchMaint, onOpenUrl: actions.onOpenUrl,
  });

  function onUsageUpdated(event) {
    if (!event.detail?.byProject) return;
    pState.projectsUsageMap = event.detail.byProject;
    if (body && !activeRoomId && pState.projectsSortMode === 'usage') {
      sortPortfolio(body, 'usage', pState.projectsUsageMap);
    }
  }

  function draw(dismissKey) {
    if (!body || !snapshot) return;
    renderView(dismissKey);
    actions.notifyViewChange?.();
  }

  function renderView(dismissKey) {
    rendered = snapshot;
    renderedHub = hubPrefs();
    minute = Math.floor(Date.now() / 60000);
    hubSnapshot ??= portfolioSnapshot(snapshot);
    dismissals ??= readDismissals();
    const dismissedKeys = attentionKeys(dismissals, dismissKey);
    // The unread count can change between minute ticks even on a cached snapshot.
    const nowSec = Date.now() / 1000;
    oldestFreshReport = null;
    for (const chat of hubSnapshot.triage.unread) {
      if (isFreshReportChat(chat, nowSec) && (!oldestFreshReport || chat.lastSec < oldestFreshReport.lastSec)) {
        oldestFreshReport = chat;
      }
    }
    const args = { snapshot: hubSnapshot, projectHubPrefs: renderedHub, dismissedKeys };
    const decisions = buildHubDecisions(args, Infinity);
    const portfolio = buildLogicalProjects({
      ...args, decisions,
      query: activeRoomId ? '' : search.value,
    });
    // Resolve a deep link once, against the first live projection after mount.
    if (pendingProjectId) {
      resolveRoom(portfolio, pendingProjectId);
      pendingProjectId = null;
    }
    toolbar.hidden = Boolean(activeRoomId);
    if (activeRoomId) {
      const lp = portfolio[roomBucket.list].find(project => project.logicalId === activeRoomId &&
        project.seriesKey === roomBucket.seriesKey && project.categoryKey === roomBucket.categoryKey);
      if (!lp) return back();
      renderedPicker = useCapsule();
      const room = hubRoom.render({
        logicalProject: lp, coreProjects: portfolio.coreProjects, instanceKey: roomBucket.instanceKey,
        model: projectModel(), modelEffortPicker: renderedPicker,
      });
      if (room.parentElement !== body) {
        setChildren(body, room);
        findOne(room, '.ag-pd-back')?.focus({ preventScroll: true });
      }
      return;
    }
    if (portfolio.needle && !portfolio.coreProjects.length && !portfolio.routineProjects.length) {
      setChildren(body, h('p', { className: 'ag-proj-empty', role: 'status' },
        L('没有匹配的项目或对话', 'No matching projects or chats')));
      return;
    }
    if (portfolio.needle) {
      const items = decisions.items.filter(item => [item.projectLabel, item.title]
        .some(text => text?.toLowerCase().includes(portfolio.needle)));
      portfolio.decisions = { ...decisions, items, allItems: items, totalCount: items.length };
    }
    const showroom = renderHubPortfolio({
      portfolio, L, formatAge: actions.formatProjectTimeAgo,
      sortMode: pState.projectsSortMode, usageMap: pState.projectsUsageMap,
      routineExpanded: routineOpen, collapsedTerminals, bulkDismissed: dismissed || Boolean(portfolio.needle),
      activeCategory, onFilterChange(key) { activeCategory = key; },
      actions: {
        openRoom, onOpenProjectMenu,
        onDecisionAction, onStartNewChat: actions.startNewChatInProject,
        onBulkMarkRoutine: categorize,
        onToggleRoutine() { routineOpen = !routineOpen; draw(); },
        onDismissBulk() { dismissed = true; draw(); },
        onLinkProject(lp, trigger) {
          showLinkPopover(lp, trigger, hubSnapshot, renderedHub, L, members =>
            changeHub(prefs => linkProjectHubInstances(prefs, members), L('已关联项目', 'Projects linked')));
        },
        onUnlinkGroup: id => changeHub(prefs => unlinkProjectHubGroup(prefs, id), L('已解除关联', 'Projects unlinked')),
        onToggleProjectCategory: (lp, value) => changeHub(
          prefs => setProjectHubCategory(prefs, lp.categoryScope, lp.categoryKey, value),
          value === 'routine' ? L('已归入例行巡检', 'Moved to routine checks') : L('已移回核心', 'Moved to core')),
      },
    });
    setChildren(body, showroom);
    hydratePortfolioRemoteBadges(body, portfolio.coreProjects, { pState, L });
  }

  function mount(host, projectId, translate = false) {
    if (!translate) {
      reset();
      pendingProjectId = projectId;
      bindEvent(window, EVENT_PROJECTS_USAGE_UPDATED, onUsageUpdated);
    }
    setAttr(host, 'data-ag-proj-view', 'hub');
    const query = translate ? search.value : '';
    const placeholder = L('搜索项目或对话', 'Search projects or chats');
    search = h('input', { id: 'ag-proj-search-input', type: 'search', placeholder, value: query, 'aria-label': placeholder });
    bindEvent(search, 'input', () => {
      body.scrollTop = 0;
      if (search.value.trim()) {
        collapsedTerminals.clear();
        routineOpen = true;
      }
      draw();
    });
    body = h('div', { className: 'ag-proj-body' });
    const sort = h('select', {
      id: 'ag-proj-sort', 'aria-label': L('项目排序', 'Sort projects'), value: pState.projectsSortMode || 'recent',
      onChange() {
        pState.projectsSortMode = sort.value;
        sortPortfolio(body, sort.value, pState.projectsUsageMap);
      },
    }, h('option', { value: 'recent' }, L('最近活跃', 'Recent')),
    h('option', { value: 'usage' }, L('用量', 'Usage')), h('option', { value: 'name' }, L('名称', 'Name')));
    toolbar = h('div', { className: 'ag-proj-tools' }, h('h1', null, L('项目', 'Projects')), search, sort,
      button({ className: 'ag-proj-new', 'data-ag-proj-new': '', onClick: actions.triggerNativeNewProject },
        L('+ 新建项目', '+ New project')),
      button({ 'aria-label': L('关闭', 'Close'), onClick: () => actions.closeProjectsView() }, '×'));
    setChildren(host, h('div', { className: 'ag-proj-shell' }, toolbar, body));
    rendered = null;
  }

  function reset() {
    unbindEvent(window, EVENT_PROJECTS_USAGE_UPDATED, onUsageUpdated);
    collapsedTerminals.clear();
    activeCategory = 'all';
    routineOpen = false;
    hubRoom.dispose();
    activeRoomId = roomBucket = pendingProjectId = null;
    rendered = toolbar = body = search = null;
  }

  function refresh() {
    if (snapshot !== rendered || hubPrefs() !== renderedHub || (activeRoomId && renderedPicker !== useCapsule()) ||
        minute !== Math.floor(Date.now() / 60000) ||
        (oldestFreshReport && !isFreshReportChat(oldestFreshReport))) draw();
  }

  return { read, mount, refresh, reset, escape };
}
