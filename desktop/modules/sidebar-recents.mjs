/** Native sidebar bindings, environment filters, collapsed folder badges and compact Recents. */
import {
  bindEvent, consumeAction, dropAttr, elementById, eventGroup, findAll, findOne, h, iconCloud, nearest,
  pageElement, pageElements, readAttr, rectOf, setAttr, setChildren, stopEvent, ATTR_ARIA_EXPANDED,
  ATTR_SIDEBAR_SECTION_DROP_ID, SEL_BG_SIDEBAR, SEL_BUTTON_PROJECT_HEADER, SEL_CONVERSATION_LIST_SIDEBAR,
  SEL_SIDEBAR_SECTION_DROP_ID, UI_AG_CLAUDE_RECENT_SECTION,
} from '../core/dom.mjs';
import { activeReactFiber, indexesOf, providerValues, summariesOf, summaryEntries, summaryGet } from '../core/env.mjs';
import { hasIndexKey } from '../core/runtime-ctx.mjs';
import { rpcReady } from '../core/ui-helpers.mjs';
import { desktopRpc } from '../../studio/shared/rpc-client.mjs';
import { isRemoteProjectId, sameConversationMachine } from './projects/projection.mjs';
import { machineDot, machineLabel, syncFolderStatusBadges, syncSidebarRowStatuses } from './projects/workspace-ui.mjs';
import { isSummaryDesktopUnread, toEpochSeconds as protoSeconds } from './remote-tap-helpers.mjs';
import {
  liveChildren, classifyRunningSubkind, createBgTaskStatusClient,
  pickDominantRunningSubkind, renderConversationRow, bindConversationRows, syncRowMeta,
} from './sidebar-status.mjs';
import {
  attachConversationDragTransfer as transfer, attachFileDragTransfer, extractDroppedContextMentions, hasDroppedContextPayload,
} from './sidebar-dnd.mjs';
import { bindPinnedDrag } from './sidebar/pinned-drag.mjs';
import { createSidebarRecentRowMenu } from './sidebar/recent-row-menu.mjs';
import { createSubchatUi } from './sidebar/subchat-ui.mjs';

const envBarId = 'ag-sb-env-bar';
const owned = { 'data-maga-own': '1', 'data-ag-i18n-ignore': '1' };
const isMachine = loc => loc && (!loc.kind || loc.kind === 'machine') && /^(local|rc~.+)$/.test(loc.id);
const isCloudLocation = loc => Boolean(loc && loc.kind === 'cloud' && loc.id === 'cloud');
const isSummaryPinned = (id, sum, state) => sum?.annotations?.pinned || hasIndexKey(sidebarKeys(indexesOf(state)?.pinned), id);

function* ancestors(element, depth = 36) {
  for (let fiber = activeReactFiber(element); fiber && depth--; fiber = fiber.return) yield fiber;
}

function readSidebarListControl(sidebar) {
  if (!sidebar) return null;
  for (const fiber of ancestors(sidebar, 16)) {
    const props = fiber.memoizedProps;
    if (typeof props?.onTogglePagination === 'function' && Array.isArray(props.items)) return props;
  }
  return null;
}

function resolveProjectHeaderGroupId(btn) {
  const dropId = readAttr(nearest(btn, SEL_SIDEBAR_SECTION_DROP_ID), ATTR_SIDEBAR_SECTION_DROP_ID);
  if (dropId) return dropId;
  for (const { memoizedProps: props } of ancestors(btn, 10)) {
    const id = props?.projectId || props?.brandedProjectId || props?.groupId;
    if (id) return id;
  }
  return '';
}

const isPaginationExpandedLabel = label => /^show less$|^收起$/i.test(String(label || '').trim());

function extractRawLocations(source) {
  if (!source || typeof source !== 'object') return null;
  if (Array.isArray(source)) return source;
  if (Array.isArray(source.locations)) return source.locations;
  if (Array.isArray(source.state)) return source.state;
  if (Array.isArray(source.state?.locations)) return source.state.locations;
  return null;
}

function readMachineList(source) {
  const raw = extractRawLocations(source);
  return raw && raw.some(isMachine) ? raw.filter(isMachine) : null;
}

function hasCloudInLocations(native) {
  const fromProvider = native?.locationsProvider
    ? extractRawLocations(native.locationsProvider.getState?.() ?? native.locationsProvider.state)
    : null;
  if (fromProvider?.some(isCloudLocation)) return true;
  return Boolean(native?.hasCloud);
}

function findControlsInSubtree(root, limit = 80) {
  if (!root) return null;
  const queue = [root.child];
  for (let steps = 0; queue.length && steps < limit; steps++) {
    const node = queue.shift();
    if (!node) continue;
    const props = node.memoizedProps;
    if (typeof props?.toggleFilter === 'function' && props.filterBy != null) return props;
    if (node.child) queue.push(node.child);
    if (node.sibling) queue.push(node.sibling);
  }
  return null;
}

// Nje owns the sidebar filter controls and passes them to a sibling menu subtree (Rhe),
// while the host locationsProvider lives deeper up the ancestor chain (~40 fibers, hook > 15).
let controlsCache = null;
function readSidebarControls(force = false) {
  const now = Date.now();
  if (!force && controlsCache?.anchor?.isConnected && now - controlsCache.at < 4000) return controlsCache.result;
  const result = {};
  let sidebarHostFiber = null, hitAnchor = null;
  function inspect(value) {
    if (!value || typeof value !== 'object') return;
    for (const candidate of [value, value.controls, value.props]) {
      if (typeof candidate?.toggleFilter === 'function' && candidate.filterBy != null) {
        result.controls ??= candidate;
        break;
      }
    }
    if (value.locationsProvider) result.locationsProvider ??= value.locationsProvider;
    if (!result.locations) {
      const machines = readMachineList(value);
      if (machines) result.locations = machines;
    }
    if (!result.hasCloud) {
      const raw = extractRawLocations(value);
      if (raw?.some(isCloudLocation)) result.hasCloud = true;
    }
  }
  function inspectDeep(value) {
    inspect(value);
    if (Array.isArray(value)) {
      inspect(value[0]);
      inspect(value[0]?.props);
      if (Array.isArray(value[1])) for (const dep of value[1]) {
        inspect(dep);
        if (dep?.getState && !result.locationsProvider) {
          try {
            const st = dep.getState();
            if (readMachineList(st)) result.locationsProvider = dep;
            else inspect(st);
          } catch {}
        }
      }
    }
  }
  try {
    const anchors = [
      pageElement('[data-testid="customize-sidebar-button"]'),
      pageElement(SEL_CONVERSATION_LIST_SIDEBAR),
    ].filter(Boolean);
    for (const anchor of anchors) {
      for (const fiber of ancestors(anchor, 64)) {
        const props = fiber.memoizedProps;
        if (props) inspect(props);
        if (props?.value) inspect(props.value);
        for (let dep = fiber.dependencies?.firstContext; dep; dep = dep.next) inspect(dep.memoizedValue);
        let hook = fiber.memoizedState;
        for (let i = 0; hook && i < 96; i++, hook = hook.next) {
          const val = hook.memoizedState;
          inspectDeep(val);
          if (!sidebarHostFiber && Array.isArray(val) && Array.isArray(val[0]) && Array.isArray(val[0]?.[0]?.conversationIds)) {
            sidebarHostFiber = fiber;
          }
        }
        if (!sidebarHostFiber && props && typeof props.getLeadingNavigableRows === 'function' && 'scrollElementRef' in props) {
          sidebarHostFiber = fiber;
        }
        if (!result.controls && sidebarHostFiber === fiber) {
          result.controls = findControlsInSubtree(fiber, 120);
        }
        if (result.controls && result.locationsProvider) break;
      }
      if (!result.controls) {
        let idx = 0;
        for (const fiber of ancestors(anchor, 32)) {
          if (++idx >= 8 && idx <= 28) {
            const hit = findControlsInSubtree(fiber, 80);
            if (hit) { result.controls = hit; break; }
          }
        }
      }
      if (!hitAnchor) hitAnchor = anchor;
      if (result.controls && result.locationsProvider) { hitAnchor = anchor; break; }
    }
  } catch { return {}; }
  if (hitAnchor && (result.controls || result.locationsProvider || result.locations)) {
    controlsCache = { anchor: hitAnchor, at: now, result };
  }
  return result;
}

function activeEnvironments({ filterBy }) {
  const keys = Array.isArray(filterBy) ? filterBy
    : typeof filterBy?.has === 'function' && typeof filterBy.keys === 'function' ? [...filterBy.keys()]
    : Object.keys(filterBy || {}).filter(key => filterBy[key]);
  return [...new Set(keys.filter(key => typeof key === 'string' && key.startsWith('env:')))];
}

function chooseEnvironment(target) {
  const { controls } = readSidebarControls(true);
  if (!controls) return;
  const active = activeEnvironments(controls);
  for (const key of active) {
    if (key !== target) controls.toggleFilter(key);
  }
  if (target && !active.includes(target)) controls.toggleFilter(target);
}

const SEL_SIDEBAR_CHROME =
  '[data-testid="sidebar-navigation-items"], [data-testid="automations-button"], [data-testid="new-conversation-button"], [data-testid="settings-button"]';

function hasExternalSidebarChrome(parent, sidebar) {
  if (findOne(parent, SEL_SIDEBAR_CHROME)) return true;
  const customBtn = findOne(parent, '[data-testid="customize-sidebar-button"]');
  return Boolean(customBtn && !sidebar.contains(customBtn));
}

function getSidebarListHost(sidebar) {
  if (!sidebar) return { host: null, container: null };
  const bgSidebar = sidebar.parentElement ? nearest(sidebar.parentElement, SEL_BG_SIDEBAR) : null;
  let host = sidebar;
  if (bgSidebar) {
    for (let depth = 0; host.parentElement && depth < 8; depth++) {
      const parent = host.parentElement;
      if (parent === bgSidebar || parent === document.body || hasExternalSidebarChrome(parent, sidebar)) break;
      host = parent;
    }
  } else {
    const parent = sidebar.parentElement;
    if (parent && parent !== document.body && !hasExternalSidebarChrome(parent, sidebar)) host = parent;
  }
  return { host, container: host.parentElement };
}

function pendingSubkindOf(step) {
  const tool = (step.step || step).metadata?.toolCall;
  if (/run_command|command/i.test(tool?.name)) return 'terminal';
  if (!/ask_permission$/.test(tool?.name)) return 'bell';
  try {
    const args = JSON.parse(tool.argumentsJson);
    if (args.command || args.CommandLine) return 'terminal';
  } catch {}
  return 'lock';
}

const indexSets = new WeakMap();
function sidebarKeys(index) {
  if (!index || typeof index !== 'object' || typeof index.has === 'function') return index;
  if (!indexSets.has(index)) indexSets.set(index, new Set(Array.isArray(index) ? index : Object.keys(index)));
  return indexSets.get(index);
}

function isSidebarVisibleSummary(id, sum, state) {
  const meta = sum?.trajectoryMetadata;
  if (!id || !sum || sum.annotations?.archived || meta?.isBattleModeFork || meta?.sourceMetadata?.hideFromConversationList) return false;
  const parent = meta?.parentConversationId || sum.parentConversationId;
  if ((parent && sameConversationMachine(id, parent)) || [21, 22, 23].includes(sum.trajectoryType)) return false;
  const index = sidebarKeys(indexesOf(state)?.sidebar);
  if (!index || isSummaryPinned(id, sum, state) || !summaryGet(state, id)) return true;
  return !index.size || index.has(id);
}

export function createSidebarRecentsModule(rt) {
  const { FEAT, L, CFG_UI_STATE, state: rtState, later, persistUiPrefsToDaemon, setLeafText } = rt;
  const getActiveCascadeId = () => rt.metricsQuota?.getActiveCascadeId?.() || '';
  const attachConversationDragTransfer = (dt, id, title) => transfer(dt, id, title, L('对话', 'Conversation'));
  const disposePinnedDrag = bindPinnedDrag(rt, {
    findSidebarBindings, attachConversationDragTransfer,
  });
  let cache, stopWatchingSidebar, stopHeaderClickWatch, nativeSidebar, unsubscribe, sidebarSyncTimer, envRefreshTimer = 0, controlsDirty = false, envSignature, bgDirty = false;
  let recentExpanded = false, recentItems = new Map(), dragEnd = 0, lastActiveId = '';
  const expandedPaginationGroups = new Set(), recentlyResetPagination = new Map();
  const RESET_COOLDOWN_MS = 400;
  rtState.recentCollapsed = Boolean(CFG_UI_STATE.recentCollapsed);
  rtState.subchatSectionCollapsed = Boolean(CFG_UI_STATE.subchatSectionCollapsed);
  const getSidebarActionsCtx = bindings => bindings?.actionsCtx || cache?.actionsCtx;
  const subchatUi = createSubchatUi(rt, {
    findSidebarBindings, navigateSidebarConversation, mutateRecentConversationAnnotation,
    scheduleSidebarSync, mountBeforeHost, isSidebarVisibleSummary, readSidebarListControl, classifySidebarConversation,
  });
  const menu = createSidebarRecentRowMenu(rt, {
    findSidebarBindings, getSidebarActionsCtx, openProjectsView: id => rt.projects?.openProjectsView(id),
    mutateRecentConversationAnnotation, deleteRecentConversation, syncSidebarEnhancements, subchatUi,
  });
  const { getRecentRenamingId, closeRecentRowMenu, openRecentRowMenu } = menu;
  const bgStatusClient = createBgTaskStatusClient({
    onUpdated() {
      if (rtState.disposed) return;
      bgDirty = true;
      scheduleSidebarSync();
    },
    callRpc: (action, payload, timeoutMs) => rpcReady() ? desktopRpc.call(action, payload, { timeoutMs }) : Promise.resolve(null),
  });

  function mountBeforeHost(node, before, host) {
    const prevParent = node.parentElement;
    const evacuated = Boolean(prevParent && prevParent !== host.parentElement && host.contains(prevParent));
    const wasScrolled = evacuated && host.scrollTop > 0;
    if (node.nextElementSibling !== before) host.parentElement.insertBefore(node, before);
    if (host !== nativeSidebar && !host.hasAttribute('data-sidebar-scroll-container') &&
        ((evacuated && (wasScrolled || host.scrollTop > 0)) ||
          (host.scrollHeight <= host.clientHeight + 1 && (host.scrollTop > 0 || Boolean(host.style?.maskImage))))) {
      host.scrollTop = 0;
      const Ev = host.ownerDocument?.defaultView?.Event || globalThis.Event;
      if (Ev) host.dispatchEvent(new Ev('scroll'));
    }
  }

  function closeEnvironmentMenu(restoreFocus = false) {
    const bar = elementById(envBarId);
    const trigger = bar && findOne(bar, '.ag-sb-env-trigger');
    if (!trigger || readAttr(trigger, 'aria-expanded') !== 'true') return;
    setAttr(trigger, 'aria-expanded', false);
    setAttr(findOne(bar, '.ag-sb-env-menu'), 'hidden', '');
    if (restoreFocus) trigger.focus();
  }

  function onEnvironmentKey(event) {
    if (event.key !== 'Escape' || event.isComposing ||
        !pageElement('#ag-sb-env-bar .ag-sb-env-trigger[aria-expanded="true"]')) return;
    stopEvent(event);
    closeEnvironmentMenu(true);
  }

  function onEnvironmentOutside(event) {
    if (!elementById(envBarId)?.contains(event.target)) closeEnvironmentMenu();
  }

  function syncEnvironmentBar(host, controls, machines = [], hasCloud = false) {
    let bar = elementById(envBarId);
    const active = controls ? activeEnvironments(controls) : [];
    const online = machines.filter(m => m.online);
    const selected = m => active.includes('env:' + m.id);
    const cloudSelected = hasCloud && active.includes('env:cloud');
    // Keep a way back to All while the native provider is still resolving a filter.
    const unresolved = active.some(key => !(key === 'env:cloud' && hasCloud) && !online.some(m => key === 'env:' + m.id));
    if (!host?.parentElement || !controls || (online.length + (hasCloud ? 1 : 0) < 2 && !unresolved)) {
      bar?.remove();
      return;
    }
    if (!bar) {
      bar = h('div', { id: envBarId, ...owned, role: 'group' });
      envSignature = '';
    }
    mountBeforeHost(bar, host, host);
    const signature = JSON.stringify([FEAT.i18n, active, hasCloud, online.map(m => [m.id, m.label, m.counts.waiting])]);
    if (signature === envSignature) return;
    envSignature = signature;
    const open = Boolean(findOne(bar, '.ag-sb-env-trigger[aria-expanded="true"]'));
    const all = L('全部', 'All');
    const cloudLabel = L('云端', 'Cloud');
    const current = online.find(selected);
    const title = unresolved ? L('切换终端', 'Switch terminal')
      : active.length > 1 ? L('多台终端', 'Multiple terminals')
      : cloudSelected ? cloudLabel
      : current ? machineLabel(current, L) : all;
    const alert = () => h('span', { className: 'ag-machine-dot is-waiting', 'aria-label': L('待处理', 'Pending') });
    const name = label => h('span', { className: 'ag-proj-truncate ag-sb-env-name' }, label);
    const selectEnv = key => {
      closeEnvironmentMenu(true);
      chooseEnvironment(key);
      controlsCache = null;
      controlsDirty = true;
      syncSidebarEnhancements();
      clearTimeout(envRefreshTimer);
      envRefreshTimer = later(() => {
        envRefreshTimer = 0;
        if (rtState.disposed) return;
        controlsCache = null;
        controlsDirty = true;
        syncSidebarEnhancements();
      }, 120);
    };
    const option = machine => {
      const key = machine ? 'env:' + machine.id : '';
      const checked = machine ? selected(machine) : !active.length;
      return h('button', {
        type: 'button', 'data-env': key, 'aria-pressed': checked, title: machine?.label || all,
        onClick() { selectEnv(key); },
      }, machine && machineDot(machine), name(machine ? machineLabel(machine, L) : all),
      machine?.counts.waiting > 0 && alert(), checked && '✓');
    };
    const cloudOption = () => h('button', {
      type: 'button', 'data-env': 'env:cloud', 'aria-pressed': cloudSelected, title: cloudLabel,
      onClick() { selectEnv('env:cloud'); },
    }, iconCloud(12), name(cloudLabel), cloudSelected && '✓');
    const menu = h('div', { className: 'ag-sb-env-menu' }, option(null), online.map(option), hasCloud && cloudOption());
    menu.hidden = !open;
    const trigger = h('button', {
      type: 'button', className: 'ag-sb-env-trigger', 'aria-expanded': String(open), title,
      onClick() {
        menu.hidden = !menu.hidden;
        setAttr(trigger, 'aria-expanded', !menu.hidden);
      },
    }, cloudSelected ? iconCloud(12) : current && machineDot(current), name(title),
    active.length > 0 && online.some(m => !selected(m) && m.counts.waiting > 0) && alert(), '▾');
    setAttr(bar, 'aria-label', L('终端筛选', 'Filter by terminal'));
    setChildren(bar, trigger, menu);
  }

  function resetExpandedPaginationGroup(listCtrl, groupId) {
    if (!groupId || typeof listCtrl?.onTogglePagination !== 'function') return false;
    const now = Date.now(), lastReset = recentlyResetPagination.get(groupId) || 0;
    expandedPaginationGroups.delete(groupId);
    if (now - lastReset < RESET_COOLDOWN_MS) return false;
    recentlyResetPagination.set(groupId, now);
    try { listCtrl.onTogglePagination(groupId); return true; } catch { return false; }
  }

  function syncNativePaginationReset(sidebar) {
    const listCtrl = readSidebarListControl(sidebar);
    if (!listCtrl) return;
    const now = Date.now();
    for (const [gid, ts] of recentlyResetPagination) {
      if (now - ts >= RESET_COOLDOWN_MS) recentlyResetPagination.delete(gid);
    }
    const collapsedGroupIds = new Set();
    for (const item of listCtrl.items) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'show-more' && item.groupId) {
        if (isPaginationExpandedLabel(item.label)) expandedPaginationGroups.add(item.groupId);
        else expandedPaginationGroups.delete(item.groupId);
      } else if (item.type === 'header' && item.isCollapsed) {
        const gid = item.groupId || (typeof item.id === 'string' && item.id.startsWith('header-') ? item.id.slice(7) : '');
        if (gid) collapsedGroupIds.add(gid);
      }
    }
    for (const btn of findAll(sidebar, SEL_BUTTON_PROJECT_HEADER)) {
      if (readAttr(btn, ATTR_ARIA_EXPANDED) !== 'false') continue;
      const gid = resolveProjectHeaderGroupId(btn);
      if (gid) collapsedGroupIds.add(gid);
    }
    let resetAny = false;
    for (const gid of [...expandedPaginationGroups]) {
      if (!collapsedGroupIds.has(gid)) continue;
      if (resetExpandedPaginationGroup(listCtrl, gid)) resetAny = true;
    }
    if (resetAny) scheduleSidebarSync();
  }

  function syncNativeSidebar() {
    const sidebar = pageElement(SEL_CONVERSATION_LIST_SIDEBAR);
    if (nativeSidebar === sidebar) return;
    stopWatchingSidebar?.();
    stopHeaderClickWatch?.();
    stopHeaderClickWatch = null;
    nativeSidebar = sidebar;
    cache = null;
    controlsCache = null;
    // Undo markers left by older injected bundles after a hot reload.
    elementById('ag-claude-sidebar-projects')?.remove();
    elementById('ag-sbp-sort-menu')?.remove();
    for (const node of pageElements('[data-ag-sb-hide-proj], [data-ag-sb-shift-up], [data-ag-sb-unified]')) {
      for (const attr of ['data-ag-sb-hide-proj', 'data-ag-sb-shift-up', 'data-ag-sb-unified']) dropAttr(node, attr);
      node.style.removeProperty('--ag-sb-pinned-height');
    }
    if (!sidebar) return;
    stopHeaderClickWatch = bindEvent(sidebar, 'click', event => {
      const btn = nearest(event.target, SEL_BUTTON_PROJECT_HEADER);
      if (!btn || readAttr(btn, ATTR_ARIA_EXPANDED) !== 'true') return;
      const groupId = resolveProjectHeaderGroupId(btn);
      if (!groupId) return;
      const listCtrl = readSidebarListControl(sidebar);
      if (!listCtrl) return;
      const itemExpanded = listCtrl.items.some(
        it => it?.type === 'show-more' && it.groupId === groupId && isPaginationExpandedLabel(it.label)
      );
      if (!expandedPaginationGroups.has(groupId) && !itemExpanded) return;
      expandedPaginationGroups.delete(groupId);
      const ctrl = listCtrl;
      queueMicrotask(() => {
        if (!rtState.disposed && resetExpandedPaginationGroup(ctrl, groupId)) scheduleSidebarSync();
      });
    }, true);
    stopWatchingSidebar = rt.kernel?.observeTarget?.(sidebar, {
      childList: true, subtree: true, attributes: true, attributeFilter: [ATTR_ARIA_EXPANDED],
    }, records => {
      if (records.some(m => m.type === 'attributes' ? m.target.matches(SEL_BUTTON_PROJECT_HEADER)
        : (FEAT.folderStatus || !cache) && !rt.isOwnChildListMutation(m))) rt.kernel.markDirty('sidebar', true);
    });
  }

  function findSidebarBindings() {
    const sidebar = pageElement(SEL_CONVERSATION_LIST_SIDEBAR);
    if (!sidebar) return null;
    const entry = cache?.sidebar === sidebar ? cache : { sidebar, groupsById: new Map(), projectLabels: new Map() };
    const state = entry.store?.getState();
    const row = entry.actionsCtx ? null : findOne(sidebar, '[data-testid="conversation-row-sidebar"]');
    if (state && entry.sums === summariesOf(state) && entry.index === indexesOf(state) &&
        entry.projects === state.sidebarProjects?.projects && (!row || row === entry.row)) return entry;
    entry.row = row;
    entry.groupsById.clear();
    entry.projectLabels.clear();
    for (const anchor of [sidebar.firstElementChild, sidebar, row]) {
      for (const fiber of ancestors(anchor)) {
        const props = fiber.memoizedProps;
        entry.store ||= props?.sidebarStore;
        entry.router ||= props?.sidebarRouter;
        entry.actionsCtx ||= props?.sidebarActions;
        for (const value of providerValues(fiber, true)) {
          if (!entry.store && summariesOf(value?.store?.getState?.())) entry.store = value.store;
          if (value?.navigate && value.state?.location) entry.router ||= value;
          if (value?.stepHandler?.openConversation) entry.stepHandler ||= value.stepHandler;
          if (value?.updateConversationAnnotations || value?.deleteCascadeTrajectory) entry.actionsCtx ||= value;
          const groups = value?.sidebarGroups || value;
          if (!entry.groupsById.size && Array.isArray(groups) && Array.isArray(groups[0]?.conversationIds)) {
            for (const group of groups) {
              entry.groupsById.set(group.id, group.conversationIds || []);
              entry.projectLabels.set(group.id, group.label || group.name || group.title);
            }
          }
        }
      }
    }
    if (!entry.store?.getState) return null;
    const current = entry.store.getState();
    entry.sums = summariesOf(current);
    entry.index = indexesOf(current);
    entry.projects = current?.sidebarProjects?.projects;
    for (const project of entry.projects || []) if (project?.name) entry.projectLabels.set(project.id, project.name);
    cache = entry;
    return entry;
  }

  function classifySidebarConversation(id, summary, state, activeId, hasFocus) {
    if (!summary || summary.offlineRemoteControlCache) return null;
    let step = summary.waitingSteps?.[0];
    if (!step) for (const child of liveChildren(id, state)) {
      if (child.waitingSteps?.length) { step = child.waitingSteps[0]; break; }
    }
    const title = String(summary.annotations?.title || summary.summary || id);
    if (step) return { kind: 'pending', subkind: pendingSubkindOf(step), title };
    const run = classifyRunningSubkind(id, summary, state, bgStatusClient.getCachedState(id));
    if (run) return { kind: 'running', ...run, title };
    if (isSummaryDesktopUnread(id, summary, {
      activeDesktopCid: activeId, windowFocused: hasFocus, localLastViewedTimes: state?.conversation?.localLastViewedTimes,
    })) return { kind: 'unread', subkind: 'dot', title };
    return null;
  }

  function navigateSidebarConversation(id, bindings) {
    if (!id) return;
    try {
      if (bindings?.router?.navigate) return bindings.router.navigate({ to: '/c/$cascadeId', params: { cascadeId: id } });
    } catch {}
    try {
      if (bindings?.stepHandler?.openConversation) return bindings.stepHandler.openConversation(id);
    } catch {}
    const link = [...pageElements('a[href*="/c/"]')].find(anchor => anchor.pathname === '/c/' + id);
    if (link) return link.click();
    window.history.pushState(null, '', '/c/' + encodeURIComponent(id));
    window.dispatchEvent(new window.PopStateEvent('popstate'));
  }

  async function mutateRecentConversationAnnotation(id, patch, bindings) {
    const actions = getSidebarActionsCtx(bindings);
    if (!id || isRemoteProjectId(id) || !actions?.updateConversationAnnotations) return false;
    try {
      await actions.updateConversationAnnotations(id, patch, true);
      scheduleSidebarSync();
      return true;
    } catch { return false; }
  }

  async function deleteRecentConversation(id, bindings) {
    const actions = getSidebarActionsCtx(bindings);
    if (!id || isRemoteProjectId(id) || !actions?.deleteCascadeTrajectory) return false;
    try {
      const current = getActiveCascadeId() === id;
      await actions.deleteCascadeTrajectory(id);
      if (current) {
        const button = pageElement('[data-testid="new-conversation-button"], a[href="/"]');
        if (button) button.click();
        else bindings?.router?.navigate?.({ to: '/' });
      }
      scheduleSidebarSync();
      return true;
    } catch { return false; }
  }

  function removeRecentSection() {
    closeRecentRowMenu('recent');
    menu.clearRecentRenamingId();
    elementById(UI_AG_CLAUDE_RECENT_SECTION)?.remove();
    rtState.recentLastSig = '';
    recentItems.clear();
  }

  function createRecentSection() {
    const sec = h('section', { id: UI_AG_CLAUDE_RECENT_SECTION, 'data-mode': 'compact', ...owned });
    const navigate = id => {
      closeRecentRowMenu();
      if (rtState.projectsViewOpen) rt.projects?.closeProjectsView();
      navigateSidebarConversation(id, findSidebarBindings());
      scheduleSidebarSync();
    };
    bindEvent(sec, 'click', e => {
      if (nearest(e.target, '[data-ag-recent-rename-input]')) return e.stopPropagation();
      const pin = consumeAction(e, '[data-ag-recent-pin]');
      const more = consumeAction(e, '[data-ag-recent-menu]');
      const row = nearest(e.target, '[data-ag-recent-id]');
      if (pin) {
        closeRecentRowMenu();
        mutateRecentConversationAnnotation(pin.dataset.agRecentPin, { pinned: true }, findSidebarBindings());
      } else if (more) {
        const { right, bottom } = rectOf(more);
        openRecentRowMenu(recentItems.get(more.dataset.agRecentMenu), right + 4, bottom + 4);
      } else if (row && Date.now() - dragEnd >= 260 && row.dataset.agRecentId !== getRecentRenamingId()) {
        navigate(row.dataset.agRecentId);
      }
    });
    bindEvent(sec, 'contextmenu', e => {
      const id = nearest(e.target, '[data-ag-recent-id]')?.dataset.agRecentId;
      if (!recentItems.has(id) || id === getRecentRenamingId() || isRemoteProjectId(id)) return;
      stopEvent(e);
      openRecentRowMenu(recentItems.get(id), e.clientX + 2, e.clientY + 2);
    });
    bindEvent(sec, 'keydown', e => {
      if (['Enter', ' '].includes(e.key) && nearest(e.target, '.ag-recent-act-btn')) e.stopImmediatePropagation();
    });
    bindConversationRows(sec, 'recent', {
      getItem: id => recentItems.get(id), getRenaming: getRecentRenamingId, navigate,
      commit: menu.commitRecentInlineRename, menu: openRecentRowMenu, drag: attachConversationDragTransfer,
      dragEnded: ts => { dragEnd = ts; },
    });
    rtState.recentLastSig = '';
    return sec;
  }

  function syncRecentSection(list, activeId, host) {
    if (!FEAT.recentSection || !list.length || !host?.parentElement) return removeRecentSection();
    const sec = elementById(UI_AG_CLAUDE_RECENT_SECTION) || createRecentSection();
    const before = elementById(envBarId) || host;
    mountBeforeHost(sec, before, host);
    const rename = getRecentRenamingId(), collapsed = rtState.recentCollapsed;
    if (rename && findOne(sec, '[data-ag-recent-rename-input]')) return;
    list.sort((a, b) => b.priority - a.priority || b.updatedAt - a.updatedAt);
    const items = list.slice(0, recentExpanded ? 8 : 4);
    recentItems = new Map(items.map(item => [item.id, item]));
    const ages = new Map();
    for (const item of items) {
      const diff = Date.now() / 1000 - item.updatedAt;
      const age = diff < 60 ? L('刚刚', 'now') : diff < 3600 ? Math.floor(diff / 60) + 'm'
        : diff < 86400 ? Math.floor(diff / 3600) + 'h' : Math.floor(diff / 86400) + 'd';
      ages.set(item.id, item.updatedAt && (!item.status || item.status.kind === 'unread') ? age : '');
      if (!isRemoteProjectId(item.id)) item.branch = rt.projects?.getConversationBranchBadge?.(item.id);
    }
    const signature = JSON.stringify([FEAT.i18n, collapsed, recentExpanded, rename, list.length, items]);
    const previous = lastActiveId;
    lastActiveId = activeId;
    if (rtState.recentLastSig === signature) return syncRowMeta(sec, 'recent', activeId, previous, ages, setLeafText);
    rtState.recentLastSig = signature;
    const label = L('最近对话', 'Recents');
    setAttr(sec, 'aria-label', label);
    setAttr(sec, 'data-collapsed', collapsed ? '1' : null);
    const header = h('button', {
      type: 'button', className: 'ag-recent-hdr', 'data-ag-recent-toggle': '', 'aria-expanded': !collapsed,
      onClick() {
        rtState.recentCollapsed = !collapsed;
        persistUiPrefsToDaemon({ uiState: { recentCollapsed: !collapsed } });
        syncSidebarEnhancements();
      },
    }, h('span', null, label), h('span', { className: 'ag-recent-chevron' }, '▾'));
    if (collapsed) return setChildren(sec, header);
    const rows = items.map(item => renderConversationRow(item, {
      prefix: 'recent', activeId, age: ages.get(item.id), kh: h, doc: document, L, branch: item.branch,
      renaming: rename === item.id, actions: !isRemoteProjectId(item.id),
    }));
    setChildren(sec, header, h('div', { className: 'ag-recent-list' }, rows),
      list.length > 4 && h('button', {
        type: 'button', className: 'ag-recent-more', 'data-ag-recent-more': '',
        onClick() { recentExpanded = !recentExpanded; syncSidebarEnhancements(); },
      }, recentExpanded ? L('收起', 'Show less') : L('展开更多', 'Show more')));
  }

  function scheduleSidebarSync() {
    if (rtState.disposed || sidebarSyncTimer) return;
    sidebarSyncTimer = later(() => { sidebarSyncTimer = 0; syncSidebarEnhancements(); }, 90);
  }

  function subscribe(store) {
    if (store === rtState.sidebarStoreRef) return;
    unsubscribe?.();
    rtState.sidebarStoreRef = store;
    let previous = store?.getState();
    unsubscribe = store?.subscribe?.(() => {
      const state = store.getState(), prev = previous;
      previous = state;
      if (state !== prev && summariesOf(state) === summariesOf(prev) && indexesOf(state) === indexesOf(prev) &&
          state?.sidebarProjects?.projects === prev?.sidebarProjects?.projects &&
          state?.conversation?.localLastViewedTimes === prev?.conversation?.localLastViewedTimes &&
          state?.conversation?.convoState === prev?.conversation?.convoState) return;
      if (prev === state) {
        indexSets.delete(indexesOf(state)?.sidebar);
        indexSets.delete(indexesOf(state)?.pinned);
        bgDirty = true;
      }
      scheduleSidebarSync();
    });
  }

  function syncSidebarEnhancements() {
    if (rtState.disposed) return;
    syncNativeSidebar();
    const bindings = findSidebarBindings(), state = bindings?.store.getState();
    subscribe(bindings?.store);
    const { host } = getSidebarListHost(nativeSidebar);
    const native = readSidebarControls(controlsDirty);
    controlsDirty = false;
    const activity = rt.projects?.syncProjectActivity?.(state, native, bgDirty);
    bgDirty = false;
    syncEnvironmentBar(host, native.controls, activity?.environments, hasCloudInLocations(native));
    const activeId = getActiveCascadeId(), statuses = new Map(), candidates = [], list = [];
    const focused = document.hasFocus?.() ?? true;
    if (FEAT.folderStatus || FEAT.recentSection || rtState.projectsViewOpen) {
      if (activity?.statuses && !FEAT.recentSection) {
        for (const [id, status] of activity.statuses.entries()) {
          if (!status) continue;
          statuses.set(id, status);
          if (!isRemoteProjectId(id) && status.needsBgLookup) {
            const sum = summaryGet(state, id);
            if (sum) candidates.push({ id, sig: [protoSeconds(sum.lastModifiedTime), sum.stepCount, sum.backgroundTaskCount].join(':') });
          }
        }
      } else {
        for (const [id, sum] of summaryEntries(state)) {
          if (!isSidebarVisibleSummary(id, sum, state)) continue;
          const chat = activity?.byChatId.get(id);
          if (activity && !chat) continue;
          const status = activity ? activity.statuses.get(id) : classifySidebarConversation(id, sum, state, activeId, focused);
          if (status) statuses.set(id, status);
          if (!isRemoteProjectId(id) && status?.needsBgLookup) {
            candidates.push({ id, sig: [protoSeconds(sum.lastModifiedTime), sum.stepCount, sum.backgroundTaskCount].join(':') });
          }
          if (!FEAT.recentSection || isSummaryPinned(id, sum, state)) continue;
          const title = sum.annotations?.title || sum.summary;
          if (!title && id !== activeId && !sum.stepCount && !['pending', 'running'].includes(status?.kind)) continue;
          const projectId = chat?.projectId || sum.trajectoryMetadata?.projectId || '';
          list.push({
            id, title: title || L('新对话', 'New conversation'), projectId, status,
            project: chat?.projectName || bindings?.projectLabels?.get(projectId) || '',
            updatedAt: Math.max(protoSeconds(sum.lastModifiedTime), protoSeconds(sum.createdTime)),
            priority: status?.kind === 'pending' ? 3 : status?.kind === 'running' ? 2 : 1,
          });
        }
      }
      if (activity?.statuses) {
        for (const [id, st] of activity.statuses.entries()) {
          if (!st || statuses.has(id)) continue;
          statuses.set(id, st);
          if (!isRemoteProjectId(id) && st.needsBgLookup) { const s = summaryGet(state, id); if (s) candidates.push({ id, sig: [protoSeconds(s.lastModifiedTime), s.stepCount, s.backgroundTaskCount].join(':') }); }
        }
      }
    }
    bgStatusClient.syncCandidates(candidates);
    syncNativePaginationReset(nativeSidebar);
    syncFolderStatusBadges(FEAT.folderStatus && bindings, statuses, L, ancestors);
    const subchat = subchatUi.buildTrees(state, statuses, activeId, bindings);
    const recentsList = subchat.parentByChild.size ? list.filter(it => !subchat.parentByChild.has(it.id)) : list;
    const activeEnvKeys = native.controls ? activeEnvironments(native.controls) : [];
    syncSidebarRowStatuses(FEAT.folderStatus && bindings, statuses, L, {
      environments: activity?.environments, activeEnvKeys,
      subchatTreesByParent: subchat.treeByParent, subchatParentByChild: subchat.parentByChild,
    });
    syncRecentSection(recentsList, activeId, host);
    const { visibleParentIds } = subchatUi.syncNativeRows({
      sidebar: nativeSidebar, trees: subchat.trees, treeByParent: subchat.treeByParent,
      parentByChild: subchat.parentByChild, activeId, bindings,
    });
    subchatUi.syncSidebarSection({ trees: subchat.trees, activeId, host, bindings, visibleParentIds });
    rt.projects?.syncConvProjectTopbar?.();
  }

  const events = eventGroup(() => [
    ...['focus', 'blur', 'popstate'].map(name => [window, name, scheduleSidebarSync]),
    [document, 'click', onEnvironmentOutside, true], [document, 'keydown', onEnvironmentKey, true],
  ]);
  events.start();
  elementById(UI_AG_CLAUDE_RECENT_SECTION)?.remove();
  function dispose() {
    stopWatchingSidebar?.(); stopHeaderClickWatch?.(); stopHeaderClickWatch = null;
    clearTimeout(sidebarSyncTimer); clearTimeout(envRefreshTimer); envRefreshTimer = 0; controlsDirty = false; subscribe(null); disposePinnedDrag(); events.stop();
    bgStatusClient.dispose(); syncFolderStatusBadges(null); syncSidebarRowStatuses(null);
    expandedPaginationGroups.clear(); recentlyResetPagination.clear();
    elementById(envBarId)?.remove(); subchatUi.dispose(); removeRecentSection(); menu.dispose();
    cache = controlsCache = null;
  }

  return {
    syncSidebarEnhancements, attachConversationDragTransfer, attachFileDragTransfer, hasDroppedContextPayload,
    extractDroppedContextMentions, protoSeconds, isSummaryPinned, isSidebarVisibleSummary, findSidebarBindings,
    getSidebarListHost, navigateSidebarConversation, closeRecentRowMenu, syncRecentSection, scheduleSidebarSync,
    classifySidebarConversation, pickDominantRunningSubkind, openRecentRowMenu, mutateRecentConversationAnnotation,
    readSidebarControls, activeEnvironments, subchatUi, dispose,
  };
}
