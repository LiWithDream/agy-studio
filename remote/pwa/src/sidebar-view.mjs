/**
 * AGY Studio Remote PWA — Sidebar Filter Chips, Approvals Queue & Conversation List
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import {
  btn,
  clearNode,
  collectPendingApprovals,
  createSvgIcon,
  div,
  el,
  filterActiveRunningSubagents,
  filterConversations,
  formatRelativeTime,
  getEffectiveWaitingCount,
  hasBackgroundTasks,
  isConversationUnread,
  isRunningStatus,
  normalizeRunStatus,
  pill,
  setHidden,
  span,
} from './ui-helpers.mjs';
import { computeRemoteInboxBadgeCount } from './inbox-view.mjs';
import { pinnedProjectsFirst } from './project-pins.mjs';

export const CODEX_INITIAL_GROUP_LIMIT = 5;
export const CODEX_SHOW_MORE_STEP = 10;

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
    out.push({ ...(ov || {}), ...tp, id: tp.id, name: tp.name || ov?.name || 'Project' });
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
  const tapById = new Map((Array.isArray(state?.tapProjects) ? state.tapProjects : []).filter((p) => p && p.id).map((p) => [p.id, p]));
  const getSidebarOrder = (g) => {
    const raw = g?.project?.sidebarOrder ?? tapById.get(g?.projectId || g?.key)?.sidebarOrder;
    const n = Number(raw);
    return raw !== undefined && raw !== null && raw !== '' && Number.isFinite(n) ? n : null;
  };
  const hasSidebarOrder = named.some((g) => getSidebarOrder(g) !== null);
  const isCodexMode = state?.hostMode === 'codex' || state?.activeEngine === 'codex';

  if (!tapSynced) {
    if (hasSidebarOrder && (isCodexMode || sortMode === 'fixed')) {
      named.sort((a, b) => ((getSidebarOrder(a) ?? 1e9) - (getSidebarOrder(b) ?? 1e9)) || (a._origIdx - b._origIdx));
    } else if (sortMode === 'name') {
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

const fallbackDesktopTrackers = new WeakMap();
const trackerPendingLinks = new WeakMap();

/** Record a temporary pending desktop sync expectation to suppress stale pre-click deltas. */
export function markPendingDesktopSync(pendingMap, keys, targetVal, ttlMs = 2500) {
  if (!(pendingMap instanceof Map) || typeof targetVal !== 'boolean') return;
  const list = Array.isArray(keys) ? keys : keys && typeof keys[Symbol.iterator] === 'function' && typeof keys !== 'string' ? Array.from(keys) : [keys];
  const until = Date.now() + Math.max(0, Number(ttlMs) || 0);
  for (const raw of list) {
    const k = String(raw || '').trim();
    if (k) pendingMap.set(k, { value: targetVal, until });
  }
}

/** Create a per-project latest-wins coalesced syncer with inFlight anti-bounce and transient retry. */
export function createProjectSidebarSyncer({
  sendFn,
  onSettledProjects = null,
  onError = null,
  pendingCollapsed = null,
  pendingExpanded = null,
  pendingLimit = null,
  retryDelayMs = 450,
  maxRetries = 2,
} = {}) {
  const slots = new Map();
  let disposed = false;
  const getPendingMap = (field, isStep = false) => {
    if (field === 'collapsed') return pendingCollapsed;
    if (field === 'visibleLimit') return pendingLimit;
    if (field === 'expandedMore') return isStep && pendingLimit instanceof Map && !(pendingExpanded instanceof Map) ? pendingLimit : pendingExpanded;
    return null;
  };
  const resolveSlot = (key, keys = []) => {
    const allKeys = Array.from(new Set([key, ...(Array.isArray(keys) ? keys : [])].map((v) => String(v || '').trim()).filter(Boolean)));
    if (allKeys.length === 0) return null;
    const matched = [];
    for (const k of allKeys) {
      const s = slots.get(k);
      if (s && !matched.includes(s)) matched.push(s);
    }
    const slot = matched[0] || { seq: 0, inFlight: false, queue: [], retryTimer: null, keys: new Set() };
    for (let i = 1; i < matched.length; i += 1) {
      const other = matched[i];
      if (other.retryTimer) { clearTimeout(other.retryTimer); other.retryTimer = null; }
      for (const ok of other.keys) slot.keys.add(ok);
      slot.seq = Math.max(slot.seq, other.seq);
      if (other.queue.length) slot.queue.push(...other.queue);
    }
    for (const k of allKeys) slot.keys.add(k);
    for (const k of slot.keys) slots.set(k, slot);
    return slot;
  };
  const setPendingForJob = (job, { inFlight, ttlMs }) => {
    const map = getPendingMap(job.field, job.isStep);
    if (!(map instanceof Map)) return;
    const until = Date.now() + ttlMs;
    for (const k of job.keys) {
      const cur = map.get(k);
      if (!cur || cur.seq !== job.seq) continue;
      map.set(k, { ...cur, value: job.targetVal, seq: job.seq, inFlight, until, ...(job.collapse ? { collapse: true } : {}) });
    }
  };
  async function flush(slot) {
    if (disposed || slot.inFlight) return;
    slot.inFlight = true;
    try {
      while (!disposed && slot.queue.length > 0) {
        const job = slot.queue.shift();
        try {
          const res = await sendFn(job.payload, job);
          if (disposed) break;
          if (slot.queue.length > 0 || slot.seq !== job.seq) continue;
          setPendingForJob(job, { inFlight: false, ttlMs: 1200 });
          onSettledProjects?.(res, job);
        } catch (err) {
          if (disposed) break;
          if (slot.queue.length > 0 || slot.seq !== job.seq) continue;
          if (job.retries < maxRetries) {
            setPendingForJob(job, { inFlight: true, ttlMs: 5000 });
            const retryJob = { ...job, retries: job.retries + 1 };
            slot.retryTimer = setTimeout(() => {
              slot.retryTimer = null;
              if (disposed || slot.seq !== job.seq) return;
              slot.queue.unshift(retryJob);
              flush(slot);
            }, retryDelayMs);
            break;
          }
          setPendingForJob(job, { inFlight: false, ttlMs: 200 });
          onError?.(err, job);
        }
      }
    } finally {
      slot.inFlight = false;
      if (!disposed && slot.queue.length > 0 && !slot.retryTimer) flush(slot);
    }
  }
  function enqueue({ key, keys = [], field = 'collapsed', targetVal, payload, isStep = false, collapse = false } = {}) {
    if (disposed || typeof sendFn !== 'function') return false;
    const slot = resolveSlot(key, keys);
    if (!slot) return false;
    if (slot.retryTimer) { clearTimeout(slot.retryTimer); slot.retryTimer = null; }
    slot.seq += 1;
    const seq = slot.seq;
    const jobKeys = Array.from(slot.keys);
    const map = getPendingMap(field, isStep);
    if (map instanceof Map) {
      const until = Date.now() + 5000;
      for (const k of jobKeys) map.set(k, { value: targetVal, seq, inFlight: true, until, ...(collapse ? { collapse: true } : {}) });
    }
    const job = { seq, keys: jobKeys, field, targetVal, payload, isStep: Boolean(isStep), collapse: Boolean(collapse), retries: 0 };
    if (!isStep) {
      slot.queue = slot.queue.filter((j) => {
        if (j.field === field) return false;
        if (field === 'collapsed' && targetVal === true && (j.field === 'expandedMore' || j.field === 'visibleLimit')) return false;
        return true;
      });
    }
    slot.queue.push(job);
    if (!slot.inFlight) flush(slot);
    return true;
  }
  function dispose() {
    disposed = true;
    for (const slot of new Set(slots.values())) {
      if (slot.retryTimer) { clearTimeout(slot.retryTimer); slot.retryTimer = null; }
      slot.queue = [];
    }
    slots.clear();
  }
  return { enqueue, dispose };
}

export function reconcileCodexVisibleLimits({
  projects,
  visibleLimitMap,
  pendingLimitMap = null,
  collapsedSet = null,
} = {}) {
  if (!(visibleLimitMap instanceof Map)) return false;
  const list = Array.isArray(projects) ? projects : [];
  const nowMs = Date.now();
  let changed = false;
  for (const proj of list) {
    if (!proj || typeof proj !== 'object') continue;
    const keys = Array.from(new Set([proj.id, proj.key, proj.name].map((v) => String(v || '').trim()).filter(Boolean)));
    if (keys.length === 0) continue;
    if (proj.collapsed === true) {
      const locallyCollapsed = collapsedSet instanceof Set ? keys.some((k) => collapsedSet.has(k)) : true;
      if (!locallyCollapsed) continue;
      for (const k of keys) {
        if (visibleLimitMap.delete(k)) changed = true;
        if (pendingLimitMap instanceof Map) pendingLimitMap.delete(k);
      }
      continue;
    }
    if (proj.collapsed === false) {
      if (collapsedSet instanceof Set && keys.some((k) => collapsedSet.has(k))) continue;
      let activePending = null;
      if (pendingLimitMap instanceof Map) {
        for (const k of keys) {
          const pend = pendingLimitMap.get(k);
          if (!pend) continue;
          if (nowMs < pend.until) {
            if (!activePending || (pend.seq || 0) > (activePending.seq || 0) || ((pend.seq || 0) === (activePending.seq || 0) && pend.value > activePending.value)) activePending = pend;
          } else {
            pendingLimitMap.delete(k);
          }
        }
      }
      if (activePending?.inFlight === true) continue;
      if (typeof proj.visibleLimit === 'number' && proj.visibleLimit > 0 && proj.hasShowMore !== false) {
        const nextLimit = Math.floor(proj.visibleLimit);
        if (activePending && (activePending.collapse === true ? nextLimit > activePending.value : nextLimit < activePending.value)) continue;
        const confirmed = Boolean(activePending && (activePending.collapse === true ? nextLimit <= activePending.value : nextLimit >= activePending.value));
        for (const k of keys) {
          if (visibleLimitMap.get(k) !== nextLimit) { visibleLimitMap.set(k, nextLimit); changed = true; }
          if (pendingLimitMap instanceof Map && confirmed) pendingLimitMap.delete(k);
        }
      } else if (proj.hasShowMore === false) {
        if (activePending && (activePending.collapse === true || (activePending.value <= CODEX_INITIAL_GROUP_LIMIT && proj.expandedMore !== true))) continue;
        for (const k of keys) {
          if (visibleLimitMap.get(k) !== Infinity) { visibleLimitMap.set(k, Infinity); changed = true; }
          if (pendingLimitMap instanceof Map) pendingLimitMap.delete(k);
        }
      }
    }
  }
  return changed;
}

export function reconcileDesktopSidebarState({
  projects,
  collapsedSet,
  expandedSet,
  lastDesktopCollapsed,
  lastDesktopExpanded,
  pendingCollapsed = null,
  pendingExpanded = null,
  visibleLimitMap = null,
  pendingLimitMap = null,
} = {}) {
  let collapsedChanged = false;
  let expandedChanged = false;
  const nowMs = Date.now();
  const list = Array.isArray(projects) ? projects : [];
  const effPendingC = pendingCollapsed instanceof Map ? pendingCollapsed : (lastDesktopCollapsed instanceof Map ? trackerPendingLinks.get(lastDesktopCollapsed) : null);
  const effPendingE = pendingExpanded instanceof Map ? pendingExpanded : (lastDesktopExpanded instanceof Map ? trackerPendingLinks.get(lastDesktopExpanded) : null);
  if (lastDesktopCollapsed instanceof Map && effPendingC instanceof Map) trackerPendingLinks.set(lastDesktopCollapsed, effPendingC);
  if (lastDesktopExpanded instanceof Map && effPendingE instanceof Map) trackerPendingLinks.set(lastDesktopExpanded, effPendingE);
  const syncField = (keys, val, targetSet, tracker, pendingMap) => {
    if (typeof val !== 'boolean' || !targetSet || !tracker) return false;
    let changed = false;
    for (const k of keys) {
      const pend = pendingMap instanceof Map ? pendingMap.get(k) : null;
      if (pend) {
        if (nowMs < pend.until) {
          if (pend.inFlight === true) continue;
          if (val !== pend.value) continue;
          pendingMap.delete(k);
        } else {
          pendingMap.delete(k);
        }
      }
      if (tracker.has(k) && tracker.get(k) === val) continue;
      if (val) {
        if (!targetSet.has(k)) { targetSet.add(k); changed = true; }
      } else if (targetSet.delete(k)) {
        changed = true;
      }
      tracker.set(k, val);
    }
    return changed;
  };
  for (const proj of list) {
    if (!proj || typeof proj !== 'object') continue;
    const keys = Array.from(new Set([proj.id, proj.name, proj.key].map((v) => String(v || '').trim()).filter(Boolean)));
    if (keys.length === 0) continue;
    if (syncField(keys, proj.collapsed, collapsedSet, lastDesktopCollapsed, effPendingC)) collapsedChanged = true;
    if (syncField(keys, proj.expandedMore, expandedSet, lastDesktopExpanded, effPendingE)) expandedChanged = true;
  }
  const limitChanged = visibleLimitMap instanceof Map
    ? reconcileCodexVisibleLimits({ projects: list, visibleLimitMap, pendingLimitMap, collapsedSet })
    : false;
  return { collapsedChanged, expandedChanged, ...(visibleLimitMap instanceof Map ? { limitChanged } : {}) };
}

function isUrgentSidebarItem(item, activeId, state) {
  if (!item) return false;
  if (activeId && item.id === activeId) return true;
  if (isRunningStatus(item.status) || Boolean(item.turnActive) || Boolean(item.isRunning)) return true;
  if (getEffectiveWaitingCount(state, item) > 0 || Boolean(item.waitingForUser) || Number(item.waitingCount || item.pendingCount || 0) > 0) return true;
  if (String(item.status || '').toUpperCase() === 'WAITING') return true;
  const kind = item.status && typeof item.status === 'object' ? item.status.kind : '';
  return kind === 'pending' || kind === 'running';
}

function selectVisibleItemsWithPriority(items, limit, activeId, state) {
  const list = Array.isArray(items) ? items : [];
  const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : list.length;
  if (cap <= 0) return [];
  if (cap >= list.length) return list.slice();
  const urgent = [];
  const rest = [];
  for (const it of list) {
    if (isUrgentSidebarItem(it, activeId, state)) urgent.push(it);
    else rest.push(it);
  }
  return urgent.concat(rest).slice(0, cap);
}

export function computeSidebarProjectAllocation(
  groups,
  { maxPerProject = 4, maxTotal = 8, activeId = '', state = null } = {}
) {
  const list = Array.isArray(groups) ? groups : [];
  const perCap = Number(maxPerProject) > 0 ? Math.floor(Number(maxPerProject)) : Infinity;
  const totCap = Number(maxTotal) > 0 ? Math.floor(Number(maxTotal)) : Infinity;
  const getKey = (g) => String(g?.key ?? g?.id ?? '');
  const getItems = (g) => (Array.isArray(g?.items) ? g.items : Array.isArray(g?.chats) ? g.chats : []);
  const eligible = list.filter((g) => !(!g || g.collapsed || g.expandedOverride || g.expandedMore) && getItems(g).length > 0);
  const allocMap = new Map();
  let used = 0;

  for (const g of eligible) {
    const k = getKey(g);
    const items = getItems(g);
    if (items.some((c) => isUrgentSidebarItem(c, activeId, state)) && (used < totCap || !allocMap.has(k))) {
      allocMap.set(k, 1);
      used += 1;
    }
  }
  for (const g of eligible) {
    if (used >= totCap) break;
    const k = getKey(g);
    if (allocMap.has(k)) continue;
    allocMap.set(k, 1);
    used += 1;
  }
  while (used < totCap) {
    let progressed = false;
    for (const g of eligible) {
      if (used >= totCap) break;
      const k = getKey(g);
      const cur = allocMap.get(k) || 0;
      const maxForProj = Math.min(getItems(g).length, perCap);
      if (cur < maxForProj) {
        allocMap.set(k, cur + 1);
        used += 1;
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  for (const g of eligible) {
    const k = getKey(g);
    if (!allocMap.has(k)) allocMap.set(k, 0);
  }

  let totalVisible = 0;
  let totalChats = 0;
  let hiddenTotal = 0;
  const items = list.map((g) => {
    const k = getKey(g);
    const raw = getItems(g);
    totalChats += raw.length;
    if (!g || g.collapsed) return { ...g, key: k, visibleItems: [], visibleChats: [], hiddenCount: 0 };
    if (g.expandedOverride || g.expandedMore) {
      totalVisible += raw.length;
      return { ...g, key: k, visibleItems: raw.slice(), visibleChats: raw.slice(), hiddenCount: 0 };
    }
    const alloc = allocMap.get(k) || 0;
    const visibleItems = selectVisibleItemsWithPriority(raw, alloc, activeId, state);
    const hiddenCount = Math.max(0, raw.length - visibleItems.length);
    totalVisible += visibleItems.length;
    hiddenTotal += hiddenCount;
    return { ...g, key: k, visibleItems, visibleChats: visibleItems, hiddenCount };
  });

  return { items, allocMap, totalVisible, totalChats, hiddenTotal };
}

function lookupProjectRecord(projects, groupKey) {
  const list = Array.isArray(projects) ? projects : [];
  const raw = String(groupKey || '').trim();
  if (!raw || raw === 'standalone') return null;
  const cleanName = raw.startsWith('name:') ? raw.slice(5).trim() : raw;
  return (
    list.find((p) => p && (p.id === raw || p.key === raw)) ||
    (cleanName && cleanName !== '独立会话' ? list.find((p) => p && (p.name === cleanName || p.label === cleanName)) : null) ||
    null
  );
}

/** Look up normalized project identifiers `{ id, key, name }` for a sidebar group key. */
export function findProjectMetaForKey(projects, groupKey) {
  const p = lookupProjectRecord(projects, groupKey);
  if (!p) return null;
  return {
    id: String(p.id || '').trim(),
    key: String(p.key || p.id || '').trim(),
    name: String(p.name || p.label || '').trim(),
  };
}

/** Toggle a local sidebar project set (collapsed or expandedMore) and arm anti-bounce tracking. */
export function applyLocalProjectSidebarToggle({
  projects,
  groupKey,
  targetSet,
  trackerMap,
  pendingMap,
  ttlMs = 2500,
  syncMaps = true,
  onPersistSet = null,
} = {}) {
  const k = String(groupKey || '').trim();
  if (!k || !(targetSet instanceof Set)) return null;
  const nextVal = !targetSet.has(k);
  const meta = findProjectMetaForKey(projects, k);
  const keys = Array.from(new Set([k, meta?.id, meta?.key, meta?.name].map((v) => String(v || '').trim()).filter(Boolean)));
  for (const keyItem of keys) {
    if (nextVal) targetSet.add(keyItem);
    else targetSet.delete(keyItem);
  }
  if (syncMaps) {
    if (pendingMap instanceof Map) markPendingDesktopSync(pendingMap, keys, nextVal, ttlMs);
    if (trackerMap instanceof Map) {
      if (pendingMap instanceof Map) trackerPendingLinks.set(trackerMap, pendingMap);
      for (const keyItem of keys) trackerMap.set(keyItem, nextVal);
    }
  }
  if (typeof onPersistSet === 'function') onPersistSet(targetSet);
  return { nextVal, meta, keys };
}

/** Step Codex sidebar visible limit forward (+10 per click: 5 -> 15 -> 25 -> ...) and arm anti-bounce. */
export function applyLocalCodexShowMoreStep({
  projects,
  groupKey,
  totalItems = 0,
  visibleLimitMap,
  pendingLimitMap,
  ttlMs = 2500,
} = {}) {
  const k = String(groupKey || '').trim();
  if (!k) return null;
  const rawProj = lookupProjectRecord(projects, k);
  const meta = findProjectMetaForKey(projects, k);
  const keys = Array.from(new Set([k, meta?.id, meta?.key, meta?.name].map((v) => String(v || '').trim()).filter(Boolean)));
  const mapVal = visibleLimitMap instanceof Map
    ? keys.map((keyItem) => visibleLimitMap.get(keyItem)).find((v) => v === Infinity || (typeof v === 'number' && v > 0))
    : undefined;
  const metaLimit = typeof rawProj?.visibleLimit === 'number' && rawProj.visibleLimit > 0 && rawProj?.hasShowMore !== false
    ? Math.floor(rawProj.visibleLimit)
    : 0;
  const cur = mapVal === Infinity ? Infinity : (typeof mapVal === 'number' ? Math.floor(mapVal) : (metaLimit || CODEX_INITIAL_GROUP_LIMIT));
  const next = Number.isFinite(cur) ? cur + CODEX_SHOW_MORE_STEP : Infinity;
  const until = Date.now() + Math.max(0, Number(ttlMs) || 0);
  for (const keyItem of keys) {
    if (visibleLimitMap instanceof Map) visibleLimitMap.set(keyItem, next);
    if (pendingLimitMap instanceof Map && Number.isFinite(next)) pendingLimitMap.set(keyItem, { value: next, until });
  }
  return { meta, keys, prevLimit: cur, nextLimit: next, totalItems: Number(totalItems) || 0 };
}

function findDesktopProjMeta(tapProjects, grp) {
  const gname = String(grp?.name || '').trim();
  return (
    lookupProjectRecord(tapProjects, grp?.key) ||
    lookupProjectRecord(tapProjects, grp?.projectId) ||
    (gname && gname !== '独立会话' ? lookupProjectRecord(tapProjects, gname) : null)
  );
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

function buildConversationRow(state, c, onSelectConversation, { showProjectSub = false, onOpenConvoActions = null, unreadSet = null, draftSet = null } = {}) {
  const waitCount = getEffectiveWaitingCount(state, c);
  const statusInfo = normalizeRunStatus(c.status);
  const fgRunning = isRunningStatus(c.status) || Boolean(c.turnActive);
  const bgActive = !fgRunning && hasBackgroundTasks(c, null, state.conversations);
  const isUnread = isConversationUnread(state, c, unreadSet);
  const hasDraft = Boolean(draftSet?.has?.(c.id));
  const dotTone = waitCount > 0 ? 'warn' : fgRunning ? 'info' : bgActive ? 'info' : isUnread ? 'unread' : statusInfo.tone === 'danger' ? 'danger' : 'neutral';
  const isSelected = state.selectedId === c.id;
  const wtMeta = state.studioOverview?.worktreeByCid?.[c.id] || null;
  const projInfo = showProjectSub ? resolveConversationProjectInfo(state, c) : null;
  const subRunningCount = filterActiveRunningSubagents(c, state.conversations).length;
  const hasRichMeta = Boolean(
    (showProjectSub && projInfo && projInfo.key !== 'standalone') || c.parentConversationId || wtMeta?.branch || c.desktopOpen
  );
  const dotEl = span('rc-convo-dot', null, {
    'data-tone': dotTone,
    'data-running': fgRunning && waitCount === 0 ? 'true' : 'false',
    'data-bg': bgActive && waitCount === 0 ? 'true' : 'false',
    'data-unread': isUnread ? 'true' : 'false',
  });
  if (fgRunning && waitCount === 0) syncAnimPhase(dotEl, 850);
  else if (bgActive && waitCount === 0) syncAnimPhase(dotEl, 2600);
  const draftBadge = hasDraft
    ? span(
        'rc-convo-draft-badge',
        null,
        { title: '有未发送的编辑草稿' },
        span('rc-convo-draft-dot', null, { 'aria-hidden': 'true' }),
        span('', '编辑中')
      )
    : null;
  const unreadBadge = isUnread && waitCount === 0 && !fgRunning ? span('rc-proj-unread-badge', '未读') : null;
  const statusPill =
    waitCount > 0 ? pill(`待审批 ${waitCount}`, 'warn', 'rc-convo-status')
    : isRunningStatus(c.status) && subRunningCount > 0 ? pill(`${subRunningCount + 1} 任务`, 'info', 'rc-convo-status')
    : bgActive ? pill(subRunningCount > 0 ? `${subRunningCount} 后台` : '后台', 'neutral', 'rc-convo-status')
    : null;
  const timeEl = c.lastModifiedTime ? span('rc-convo-time', formatRelativeTime(c.lastModifiedTime)) : null;
  const actBtnEl = onOpenConvoActions
    ? btn('rc-convo-act-btn', null, (ev) => { ev?.stopPropagation?.(); onOpenConvoActions(c, ev); }, { title: '会话操作（置顶、重命名、复制、归档）', 'aria-label': '会话操作' }, createSvgIcon('more', { size: 16 }))
    : null;
  const projSubEl = showProjectSub && projInfo && projInfo.key !== 'standalone'
    ? span('rc-convo-proj-sub', null, null, createSvgIcon('folder', { size: 12, className: 'rc-svg-icon rc-convo-proj-icon' }), span('', projInfo.name))
    : null;
  const metaTimeEl = c.lastModifiedTime ? span('rc-convo-meta-time', `· ${formatRelativeTime(c.lastModifiedTime)}`) : null;

  const rowAttrs = {
    role: 'button',
    tabindex: '0',
    className: `rc-convo-item${c.pinned ? ' is-pinned' : ''}`,
    'data-selected': isSelected ? 'true' : 'false',
    'data-waiting': waitCount > 0 ? 'true' : 'false',
    'data-pinned': c.pinned ? 'true' : 'false',
    'data-running': fgRunning && waitCount === 0 ? 'true' : 'false',
    'data-unread': isUnread ? 'true' : 'false',
    'data-has-draft': hasDraft ? 'true' : 'false',
    onClick: () => onSelectConversation?.(c.id),
    onKeydown: (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        if (ev.target && ev.target.closest?.('.rc-convo-act-btn')) return;
        ev.preventDefault();
        onSelectConversation?.(c.id);
      }
    },
  };

  const metaKids = [
    projSubEl,
    c.parentConversationId ? pill('子代理') : null,
    wtMeta?.branch ? pill(`⎇ ${wtMeta.branch}`, 'info', 'rc-convo-branch') : null,
    c.desktopOpen ? pill('桌面端停留', 'info') : null,
    span('rc-convo-steps', `${c.stepCount ?? 0} 步`),
    metaTimeEl,
  ];
  const titleEl = span('rc-convo-title', c.title || c.summary || c.id.slice(0, 8));
  if (c.pinned) {
    return el(
      'div',
      rowAttrs,
      span('rc-pinned-lead', null, { 'aria-hidden': 'true' }, createSvgIcon('pin', { size: 15, className: 'rc-svg-icon rc-pinned-ico' }), dotEl),
      div('rc-pinned-body',
        div('rc-convo-top', titleEl, timeEl, actBtnEl),
        div(`rc-convo-meta${hasRichMeta || draftBadge || unreadBadge || statusPill ? '' : ' is-steps-only'}`, ...metaKids, draftBadge || unreadBadge || statusPill ? span('rc-pinned-badges', null, null, draftBadge, unreadBadge, statusPill) : null)
      )
    );
  }
  return el('div', rowAttrs, div('rc-convo-top', dotEl, titleEl, draftBadge, statusPill, unreadBadge, timeEl, actBtnEl), div(`rc-convo-meta${hasRichMeta ? '' : ' is-steps-only'}`, ...metaKids));
}

const filterCollapseStore = new WeakMap();

function resolveFilterCollapseSet(listEl, filterKey) {
  if (!listEl) return null;
  if (!filterKey) {
    filterCollapseStore.delete(listEl);
    return null;
  }
  let rec = filterCollapseStore.get(listEl);
  if (!rec || rec.key !== filterKey) {
    rec = { key: filterKey, collapsed: new Set() };
    filterCollapseStore.set(listEl, rec);
  }
  return rec.collapsed;
}

function toUnreadSet(unreadIds, state) {
  const src = unreadIds ?? state?.unreadIds;
  return src instanceof Set ? src : new Set(Array.isArray(src) ? src : []);
}

function toDraftSet(draftIds, state) {
  const src = draftIds ?? state?.draftIds;
  return src instanceof Set ? src : new Set(Array.isArray(src) ? src : []);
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
  return span('rc-proj-running-badge', null, { title: `${count} 个进行中会话` }, syncAnimPhase(span('rc-proj-run-dot', null, { 'aria-hidden': 'true' }), 850), span('', `${count} 进行`));
}

function projectActionsButton(group, pinned, { refs, mobileHistory, onOpenNewChatInProject, onToggleProjectPin }) {
  const { projectId, name } = group;
  const label = `项目操作 · ${name}`;
  const trigger = btn('rc-proj-act-btn rc-proj-menu-btn', null, (ev) => {
    ev.stopPropagation();
    if (refs.projectActions) return;
    const doc = trigger.ownerDocument;
    const close = ({ fromHistory = false, toNewChat = false } = {}) => {
      if (refs.projectActions?.close !== close) return;
      refs.projectActions = null;
      overlay.remove();
      trigger.setAttribute('aria-expanded', 'false');
      // The new-chat dialog takes over the same mobile history entry.
      if (toNewChat) return;
      trigger.focus({ preventScroll: true });
      if (!fromHistory) mobileHistory?.leaveModal?.();
    };
    const action = (id, icon, text, handler, disabled = false) =>
      btn('rc-convo-sheet-item', null, handler, { 'data-project-action': id, disabled },
        span('rc-project-action-icon', null, null, createSvgIcon(icon, { size: 17 })),
        span('rc-convo-sheet-label', text));
    const newChat = action('new-chat', 'compose', '新会话', () => {
      close({ toNewChat: true });
      onOpenNewChatInProject(projectId);
    }, !onOpenNewChatInProject);
    const pin = action('pin', 'pin', pinned ? '取消置顶' : '项目置顶', () => {
      close();
      onToggleProjectPin(projectId);
      const next = Array.from(refs.sidebarList.querySelectorAll('.rc-proj-menu-btn'))
        .find((button) => button.dataset.projectId === projectId);
      next?.focus({ preventScroll: true });
      next?.closest('.rc-proj-group-head')?.scrollIntoView?.({ block: 'nearest' });
    }, !onToggleProjectPin);
    const dismiss = btn('rc-icon-btn', '×', () => close(), { 'aria-label': '关闭项目操作' });
    const sheet = el('div', {
      className: 'rc-convo-sheet rc-project-actions', role: 'dialog', 'aria-modal': 'true', 'aria-label': label,
      onKeydown: (event) => {
        if (event.key === 'Escape') { event.preventDefault(); close(); }
        if (event.key === 'Tab') {
          const last = pin.disabled ? newChat : pin;
          if (event.shiftKey && event.target === dismiss) { event.preventDefault(); last.focus(); }
          if (!event.shiftKey && event.target === last) { event.preventDefault(); dismiss.focus(); }
        }
      },
    },
    div('rc-convo-sheet-head', createSvgIcon('folder', { size: 17 }), span('rc-convo-sheet-title', name, { title: name }), dismiss),
    div('rc-convo-sheet-list', newChat, pin));
    const overlay = el('div', {
      className: 'rc-modal-backdrop rc-convo-sheet-backdrop',
      onClick: (event) => { if (event.target === overlay) close(); },
    }, sheet);
    refs.projectActions = { close };
    trigger.setAttribute('aria-expanded', 'true');
    (trigger.closest('.rc-app') || doc.body).appendChild(overlay);
    mobileHistory?.enterModal?.();
    (newChat.disabled ? pin : newChat).focus({ preventScroll: true });
  }, { 'data-project-id': projectId, 'aria-label': label, 'aria-haspopup': 'dialog', 'aria-expanded': 'false', title: label },
  createSvgIcon('more', { size: 18 }));
  return trigger;
}

function openProjectPickerSheet({ doc, title = '选择项目', items = [], selectedValue = '', onSelect }) {
  const root = doc?.body;
  if (!root) return null;
  root.querySelector('[data-proj-picker="true"]')?.remove();

  const close = () => {
    overlay.remove();
    doc.removeEventListener('keydown', onKeydown);
  };
  const onKeydown = (ev) => {
    if (ev.key === 'Escape') close();
  };

  const groupEl = div('rc-more-group');
  for (const item of items) {
    const active = item.value === selectedValue;
    groupEl.appendChild(
      btn('rc-more-item', null, () => { close(); onSelect?.(item.value); }, { role: 'option', 'aria-selected': active ? 'true' : 'false', 'data-project-value': item.value },
        span('rc-more-ico-badge', null, { 'data-tone': active ? 'accent' : '' }, createSvgIcon('folder', { size: 15 })),
        span('rc-more-row-main', null, null, span('rc-more-row-title', item.label), item.sub ? span('rc-more-row-desc', item.sub) : null),
        active ? span('rc-more-role-pill', '✓ 已选') : null,
        !active ? buildRunningBadge(item.runningCount) : null,
        !active && item.unreadCount > 0 ? span('rc-proj-unread-badge', `${item.unreadCount} 未读`) : null
      )
    );
  }

  const sheet = el('div', { className: 'rc-more-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': title, onClick: (ev) => ev?.stopPropagation?.() },
    div('rc-more-root-head', span('rc-more-root-title', title), btn('rc-more-close-btn', '×', close, { 'aria-label': '关闭' })),
    div('rc-more-body', groupEl)
  );
  const overlay = el('div', { className: 'rc-more-menu is-entering', 'data-proj-picker': 'true', onClick: close }, sheet);

  doc.addEventListener('keydown', onKeydown);
  root.appendChild(overlay);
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

  const unreadSet = toUnreadSet(unreadIds, state);
  const pendingCount = collectPendingApprovals(state).length;
  let allCount = 0;
  let runningCount = 0;
  let unreadCount = 0;
  for (const c of state.conversations) {
    if (!state.includeSubagents && c.parentConversationId) continue;
    allCount += 1;
    if (isRunningStatus(c.status) || hasBackgroundTasks(c, null, state.conversations)) runningCount += 1;
    if (isConversationUnread(state, c, unreadSet)) unreadCount += 1;
  }

  const inboxBadgeCount = computeRemoteInboxBadgeCount(state.inboxData, pendingCount);
  if (refs.navApprovalsBadge) {
    refs.navApprovalsBadge.textContent = String(inboxBadgeCount);
    setHidden(refs.navApprovalsBadge, inboxBadgeCount <= 0);
  }

  for (const f of [
    { id: 'all', label: `全部 (${allCount})` },
    { id: 'unread', label: `未读 (${unreadCount})` },
    { id: 'waiting', label: `待审批 (${pendingCount})` },
    { id: 'running', label: `运行中 (${runningCount})` },
  ]) {
    refs.filterRow.appendChild(btn('rc-chip', f.label, () => onSelectFilter?.(f.id), { 'data-filter': f.id, 'aria-pressed': state.filter === f.id ? 'true' : 'false' }));
  }
  refs.filterRow.appendChild(btn('rc-chip rc-mobile-only', '含子代理', () => onToggleSubagents?.(), { 'aria-pressed': state.includeSubagents ? 'true' : 'false' }));

  refs.groupRow.appendChild(span('rc-group-label', '视图'));
  for (const grp of [{ id: 'project', label: '按项目' }, { id: 'recent', label: '时间流' }]) {
    refs.groupRow.appendChild(btn('rc-chip is-compact', grp.label, () => onSelectGroupBy?.(grp.id), { 'aria-pressed': state.sidebarGroupBy === grp.id ? 'true' : 'false' }));
  }
  refs.groupRow.appendChild(btn('rc-chip is-compact rc-group-subagent', '含子代理', () => onToggleSubagents?.(), { 'aria-pressed': state.includeSubagents ? 'true' : 'false' }));

  if (refs.projFilterRow) {
    const projects = pinnedProjectsFirst(Array.isArray(state.studioOverview?.projects) ? state.studioOverview.projects : [], state.pinnedProjectIds);
    const hideRedundantSelect = state.sidebarGroupBy === 'project' && !state.selectedProjectId;
    setHidden(refs.projFilterRow, projects.length === 0 || hideRedundantSelect);
    if (projects.length === 0 || hideRedundantSelect) {
      // hidden
    } else if (state.sidebarGroupBy === 'project' && state.selectedProjectId) {
      const activeProj = projects.find((p) => p && p.id === state.selectedProjectId);
      refs.projFilterRow.appendChild(
        div('rc-active-proj-chip', createSvgIcon('folder', { size: 12 }), span('', `仅看项目：${activeProj?.name || state.selectedProjectId}`), btn('rc-active-proj-clear', '✕', () => onSelectProject?.(''), { 'aria-label': '清除项目筛选' }))
      );
    } else {
      const countByProj = new Map(), unreadByProj = new Map(), runningByProj = new Map();
      let totalCount = 0, totalUnread = 0, totalRunning = 0;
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
        const currentLabel = activeProj ? `项目：${activeProj.name || 'Project'} (${countByProj.get(activeProj.id) || 0})` : '项目：全部项目';
        const pickerItems = [
          { value: '', label: '全部项目', sub: `共 ${totalCount} 条会话`, runningCount: totalRunning, unreadCount: totalUnread },
          ...projects.map((p) => ({
            value: p.id, label: p.name || 'Project', sub: `${countByProj.get(p.id) || 0} 条会话`,
            runningCount: runningByProj.get(p.id) || 0, unreadCount: unreadByProj.get(p.id) || 0,
          })),
        ];
        refs.projFilterRow.appendChild(
          btn('rc-select rc-sidebar-proj-select', null, () => openProjectPickerSheet({
            doc: refs.projFilterRow.ownerDocument || document,
            title: '选择项目',
            items: pickerItems,
            selectedValue: state.selectedProjectId || '',
            onSelect: (val) => onSelectProject?.(val),
          }), { 'aria-label': '按项目筛选对话', 'aria-haspopup': 'listbox' }, span('rc-proj-group-name', currentLabel), span('rc-proj-chevron', '▾'))
        );
      } else {
        refs.projFilterRow.appendChild(
          el('select', { className: 'rc-select rc-sidebar-proj-select', 'aria-label': '按项目筛选对话', value: state.selectedProjectId || '', onChange: (ev) => onSelectProject?.(String(ev?.target?.value || '')) },
            el('option', { value: '', text: '项目：全部项目', ...(!state.selectedProjectId ? { selected: 'selected' } : {}) }),
            ...projects.map((p) => el('option', { value: p.id, text: `${p.name || 'Project'} (${countByProj.get(p.id) || 0})`, ...(state.selectedProjectId === p.id ? { selected: 'selected' } : {}) }))
          )
        );
      }
      if (state.selectedProjectId) {
        refs.projFilterRow.appendChild(btn('rc-chip is-compact rc-proj-reset-chip', '全部', () => onSelectProject?.(''), { title: '清除项目筛选' }));
      }
    }
  }
}

export function renderSidebarListView(viewOpts) {
  const {
    state,
    refs,
    resolvedLayoutMode,
    unreadIds = null,
    draftIds = null,
    onSelectConversation,
    onToggleCollapseProject = null,
    onToggleCollapsePinned = null,
    onExpandProjectGroup = null,
    onSelectProject = null,
    onOpenProjectGit = null,
    onOpenNewChatInProject = null,
    onOpenNewProject = null,
    onOpenConvoActions = null,
  } = viewOpts;
  const unreadSet = toUnreadSet(unreadIds, state);
  const draftSet = toDraftSet(draftIds, state);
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
      frag.appendChild(div('rc-sec-label', `待审批队列 (${pendingApprovals.length})`));
      for (const item of pendingApprovals) {
        const preview = item.commandLine || item.action || item.interactionCase || '等待确认';
        frag.appendChild(
          btn('rc-approval-item', null, () => onSelectConversation?.(item.cascadeId), null,
            div('rc-convo-top', span('rc-convo-title', item.parentTitle ? `[子代理] ${item.title}` : item.title), pill(item.toolName || '审批', 'warn')),
            div('rc-mono', preview)
          )
        );
      }
    } else if (mobileApprovalsOnly) {
      frag.appendChild(div('rc-empty', '当前没有等待审批的桌面端操作。'));
      return;
    }

    if (mobileApprovalsOnly) return;

    const searchTrim = String(state.searchQuery || '').trim();
    const hasFilter = Boolean(searchTrim || state.filter !== 'all' || state.selectedProjectId);
    const filterKey = hasFilter ? `${state.activeEngine || 'agy'}\0${state.filter || 'all'}\0${state.selectedProjectId || ''}\0${searchTrim.toLowerCase()}` : '';
    const filterCollapsed = resolveFilterCollapseSet(listEl, filterKey);
    const toggleFilterCollapse = (k) => {
      if (filterCollapsed.has(k)) filterCollapsed.delete(k);
      else filterCollapsed.add(k);
      renderSidebarListView(viewOpts);
    };

    const list = filterConversations(state, unreadSet);
    if (list.length === 0) {
      frag.appendChild(div('rc-sec-label', '会话列表 (0)'));
      frag.appendChild(div('rc-empty', '当前筛选条件下没有会话'));
      return;
    }

    const pinnedItems = list.filter((c) => Boolean(c.pinned)), regularItems = list.filter((c) => !c.pinned);
    if (pinnedItems.length > 0) {
      const isPinnedCollapsed = filterCollapsed ? filterCollapsed.has('__pinned__') : Boolean(state.pinnedCollapsed);
      const pinnedRunning = countRunningItems(state, pinnedItems), pinnedUnread = countUnreadItems(state, pinnedItems, unreadSet);
      const pinnedSec = el(
        'div',
        { className: 'rc-pinned-section', 'data-collapsed': isPinnedCollapsed ? 'true' : 'false', 'data-has-running': pinnedRunning > 0 ? 'true' : 'false', 'data-has-unread': pinnedUnread > 0 ? 'true' : 'false' },
        btn('rc-pinned-head', null, () => (filterCollapsed ? toggleFilterCollapse('__pinned__') : onToggleCollapsePinned?.()), { 'aria-expanded': isPinnedCollapsed ? 'false' : 'true' },
          span('rc-pinned-head-label', '置顶对话'),
          isPinnedCollapsed ? buildRunningBadge(pinnedRunning) : null,
          isPinnedCollapsed && pinnedUnread > 0 ? span('rc-proj-unread-badge', '未读') : null,
          span('rc-proj-chevron', isPinnedCollapsed ? '▸' : '▾')
        )
      );
      if (!isPinnedCollapsed) {
        const pinnedWrap = div('rc-pinned-items');
        for (const c of pinnedItems) pinnedWrap.appendChild(buildConversationRow(state, c, onSelectConversation, { showProjectSub: true, onOpenConvoActions, unreadSet, draftSet }));
        pinnedSec.appendChild(pinnedWrap);
      }
      frag.appendChild(pinnedSec);
    }

    if (regularItems.length === 0) return;

    if (resolveEffectiveSidebarGroupBy(state) === 'project') {
      const projects = getEffectiveSidebarProjects(state);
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
        div('rc-sec-label rc-projects-sec-label', span('', `项目 (${visibleGroups.length})${sortBadge}`), onOpenNewProject ? btn('rc-sec-action-btn', '+ 新建项目', () => onOpenNewProject(), { title: '选择电脑目录新建项目' }) : null)
      );

      const DEFAULT_GROUP_LIMIT = 5;
      const isCodexMode = state?.hostMode === 'codex' || state?.activeEngine === 'codex';
      const projAct = (cls, text, title, fn, extra) => btn(cls, text, (ev) => { ev?.stopPropagation?.(); fn(); }, { title, ...extra });
      if (Array.isArray(state?.tapProjects) && state.collapsedProjects instanceof Set && state.expandedProjectGroups instanceof Set) {
        let tr = fallbackDesktopTrackers.get(state);
        if (!tr) { tr = { c: new Map(), e: new Map() }; fallbackDesktopTrackers.set(state, tr); }
        reconcileDesktopSidebarState({
          projects: state.tapProjects,
          collapsedSet: state.collapsedProjects,
          expandedSet: state.expandedProjectGroups,
          lastDesktopCollapsed: state.lastDesktopCollapsed instanceof Map ? state.lastDesktopCollapsed : tr.c,
          lastDesktopExpanded: state.lastDesktopExpanded instanceof Map ? state.lastDesktopExpanded : tr.e,
          pendingCollapsed: state.pendingDesktopCollapsed instanceof Map ? state.pendingDesktopCollapsed : null,
          pendingExpanded: state.pendingDesktopExpanded instanceof Map ? state.pendingDesktopExpanded : null,
          ...(isCodexMode && state.visibleLimitByProject instanceof Map ? {
            visibleLimitMap: state.visibleLimitByProject,
            pendingLimitMap: state.pendingVisibleLimit instanceof Map ? state.pendingVisibleLimit : null,
          } : {}),
        });
      }
      const toggleExpandGroup = (key, opts = null) => {
        if (!key) return;
        if (opts?.collapse && typeof viewOpts.onCollapseShowMore === 'function') {
          viewOpts.onCollapseShowMore(key);
          return;
        }
        if (typeof viewOpts.onToggleExpandGroup === 'function') {
          viewOpts.onToggleExpandGroup(key, opts);
          return;
        }
        if (isCodexMode && state.visibleLimitByProject instanceof Map) {
          if (opts?.collapse) {
            state.visibleLimitByProject.set(key, CODEX_INITIAL_GROUP_LIMIT);
          } else {
            const grp = visibleGroups.find((g) => g.key === key);
            applyLocalCodexShowMoreStep({
              projects: state.tapProjects,
              groupKey: key,
              totalItems: grp?.items?.length || 0,
              visibleLimitMap: state.visibleLimitByProject,
              pendingLimitMap: state.pendingVisibleLimit instanceof Map ? state.pendingVisibleLimit : null,
            });
          }
          renderSidebarListView(viewOpts);
          return;
        }
        if (typeof onExpandProjectGroup === 'function') {
          if (state.expandedProjectGroups?.has?.(key)) {
            state.expandedProjectGroups.delete(key);
            renderSidebarListView(viewOpts);
          } else {
            onExpandProjectGroup(key);
          }
          return;
        }
        if (state.expandedProjectGroups) {
          if (state.expandedProjectGroups.has(key)) state.expandedProjectGroups.delete(key);
          else state.expandedProjectGroups.add(key);
          renderSidebarListView(viewOpts);
        }
      };
      const capInfo = state?.sidebarCap || state?.tapSidebarCap || null;
      const prefs = state?.studioPrefs || state?.studioOverview?.studioPrefs || null;
      const capConfigured = Boolean(
        capInfo ||
          typeof prefs?.sidebarProjectCapEnabled === 'boolean' ||
          Number.isFinite(Number(prefs?.sidebarProjectMaxPerProject)) ||
          Number.isFinite(Number(prefs?.sidebarProjectMaxTotal))
      );
      const capEnabled = capInfo
        ? capInfo.enabled !== false
        : typeof prefs?.sidebarProjectCapEnabled === 'boolean'
          ? prefs.sidebarProjectCapEnabled !== false
          : false;
      const maxPerProject = Number.isFinite(Number(capInfo?.maxPerProject))
        ? Number(capInfo.maxPerProject)
        : Number.isFinite(Number(prefs?.sidebarProjectMaxPerProject))
          ? Number(prefs.sidebarProjectMaxPerProject)
          : 4;
      const maxTotal = Number.isFinite(Number(capInfo?.maxTotal))
        ? Number(capInfo.maxTotal)
        : Number.isFinite(Number(prefs?.sidebarProjectMaxTotal))
          ? Number(prefs.sidebarProjectMaxTotal)
          : 8;
      const allocMap =
        !isCodexMode && capConfigured && capEnabled
          ? computeSidebarProjectAllocation(
              visibleGroups
                .filter((g) => g.key !== 'standalone')
                .map((g) => ({
                  ...g,
                  collapsed: filterCollapsed ? filterCollapsed.has(g.key) : Boolean(state.collapsedProjects?.has?.(g.key)),
                  expandedMore: hasFilter || Boolean(state.expandedProjectGroups?.has?.(g.key)),
                })),
              { maxPerProject, maxTotal, activeId: state.selectedId || '', state }
            ).allocMap
          : null;

      for (const grp of pinnedProjectsFirst(visibleGroups, state.pinnedProjectIds)) {
        const pinned = Boolean(grp.projectId && state.pinnedProjectIds?.has(grp.projectId));
        const projMeta = findDesktopProjMeta(state?.tapProjects, grp);
        const isCollapsed = filterCollapsed ? filterCollapsed.has(grp.key) : Boolean(state.collapsedProjects?.has?.(grp.key));
        let baseLimit;
        let isExpanded;
        if (isCodexMode) {
          const limitMap = state.visibleLimitByProject instanceof Map ? state.visibleLimitByProject : null;
          const mappedLimit = limitMap
            ? [grp.key, projMeta?.id, grp.name].map((k) => (k && limitMap.has(k) ? limitMap.get(k) : undefined)).find((v) => v === Infinity || (typeof v === 'number' && v > 0))
            : undefined;
          if (mappedLimit === Infinity) {
            baseLimit = Infinity;
          } else if (typeof mappedLimit === 'number' && mappedLimit > 0) {
            baseLimit = Math.floor(mappedLimit);
          } else if (typeof projMeta?.visibleLimit === 'number' && projMeta.visibleLimit > 0 && projMeta?.hasShowMore !== false) {
            baseLimit = Math.floor(projMeta.visibleLimit);
          } else if (projMeta && projMeta.collapsed === false && projMeta.hasShowMore === false) {
            baseLimit = Infinity;
          } else {
            baseLimit = CODEX_INITIAL_GROUP_LIMIT;
          }
          isExpanded = hasFilter || !Number.isFinite(baseLimit);
        } else {
          isExpanded = hasFilter || Boolean(state.expandedProjectGroups?.has?.(grp.key));
          if (typeof projMeta?.visibleLimit === 'number' && projMeta.visibleLimit > 0) {
            baseLimit = Math.floor(projMeta.visibleLimit);
          } else if (capConfigured && !capEnabled) {
            baseLimit = Infinity;
          } else if (allocMap && allocMap.has(grp.key)) {
            baseLimit = allocMap.get(grp.key);
          } else {
            baseLimit = DEFAULT_GROUP_LIMIT;
          }
        }
        const visibleItems = isCollapsed
          ? []
          : isExpanded || !Number.isFinite(baseLimit) || grp.items.length <= baseLimit
            ? grp.items
            : selectVisibleItemsWithPriority(grp.items, baseLimit, state.selectedId || '', state);
        const hiddenCount = Math.max(0, grp.items.length - visibleItems.length);
        const hasDesktopSync = Boolean(projMeta || capConfigured || isCodexMode);
        const filtered = state.selectedProjectId === grp.projectId;
        const actionChildren = [
          grp.projectId && onSelectProject ? projAct('rc-proj-act-btn rc-desktop-only', filtered ? '全部' : '仅看', filtered ? '取消仅看此项目' : '仅看此项目对话', () => onSelectProject(filtered ? '' : grp.projectId)) : null,
          grp.project?.isGitRepo && onOpenProjectGit ? projAct('rc-proj-act-btn rc-desktop-only', 'Git', '查看该项目 Git 状态与 Diff', () => onOpenProjectGit({ projectId: grp.projectId })) : null,
          grp.projectId && (onOpenNewChatInProject || viewOpts.onToggleProjectPin) ? projectActionsButton(grp, pinned, viewOpts) : null,
        ].filter(Boolean);

        const grpRunning = countRunningItems(state, grp.items), grpUnread = countUnreadItems(state, grp.items, unreadSet);
        const toggleProj = () => (filterCollapsed ? toggleFilterCollapse(grp.key) : onToggleCollapseProject?.(grp.key));
        const sectionEl = el(
          'div',
          { className: 'rc-proj-group', 'data-project-pinned': String(pinned), 'data-collapsed': isCollapsed ? 'true' : 'false', 'data-has-running': grpRunning > 0 ? 'true' : 'false', 'data-has-unread': grpUnread > 0 ? 'true' : 'false' },
          el(
            'div',
            {
              className: 'rc-proj-group-head', role: 'button', tabindex: '0', 'aria-expanded': isCollapsed ? 'false' : 'true',
              onClick: toggleProj,
              onKeydown: (ev) => { if (ev.target === ev.currentTarget && (ev.key === 'Enter' || ev.key === ' ')) { ev.preventDefault(); toggleProj(); } },
            },
            pinned
              ? span('rc-proj-pin', null, { title: '项目已置顶', 'aria-label': '项目已置顶', role: 'img' }, createSvgIcon('pin', { size: 16 }))
              : createSvgIcon('folder', { size: 14, className: 'rc-svg-icon rc-proj-folder-icon' }),
            span('rc-proj-group-main', null, null, span('rc-proj-group-name', grp.name), span('rc-proj-group-count', `${grp.items.length} 个会话`)),
            buildRunningBadge(grpRunning),
            grpUnread > 0 ? span('rc-proj-unread-badge', `${grpUnread} 未读`) : null,
            actionChildren.length > 0 ? div('rc-proj-group-actions', ...actionChildren) : null
          )
        );

        if (!isCollapsed && grp.items.length > 0) {
          const itemsWrap = div('rc-proj-group-items');
          for (const c of visibleItems) itemsWrap.appendChild(buildConversationRow(state, c, onSelectConversation, { showProjectSub: false, onOpenConvoActions, unreadSet, draftSet }));
          if (!hasFilter) {
            if (isCodexMode) {
              if (hiddenCount > 0) {
                const moreLabel = `${projMeta?.showMoreLabel || '展开显示'}（余下 ${hiddenCount} 条）`;
                itemsWrap.appendChild(btn('rc-proj-more-btn rc-proj-show-more', moreLabel, () => toggleExpandGroup(grp.key, { totalItems: grp.items.length })));
              } else if (hiddenCount === 0 && projMeta?.hasShowLess) {
                itemsWrap.appendChild(btn('rc-proj-more-btn rc-proj-show-more', '收起', () => toggleExpandGroup(grp.key, { collapse: true })));
              }
            } else if (!isExpanded && hiddenCount > 0) {
              const moreLabel = projMeta?.showMoreLabel
                ? `${projMeta.showMoreLabel}（余下 ${hiddenCount} 条）`
                : hasDesktopSync
                  ? `展开余下的 ${hiddenCount} 条`
                  : `展开其余 ${hiddenCount} 条会话`;
              itemsWrap.appendChild(btn('rc-proj-more-btn rc-proj-show-more', moreLabel, () => toggleExpandGroup(grp.key)));
            } else if (isExpanded && grp.items.length > baseLimit && Number.isFinite(baseLimit)) {
              itemsWrap.appendChild(btn('rc-proj-more-btn rc-proj-show-more', '收起', () => toggleExpandGroup(grp.key)));
            }
          }
          sectionEl.appendChild(itemsWrap);
        }
        frag.appendChild(sectionEl);
      }
      return;
    }

    frag.appendChild(div('rc-sec-label', `会话列表 (${regularItems.length})`));
    for (const c of regularItems) {
      frag.appendChild(buildConversationRow(state, c, onSelectConversation, { showProjectSub: true, onOpenConvoActions, unreadSet, draftSet }));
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
