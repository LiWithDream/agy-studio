/** Project and conversation identity is scoped to a machine. Only local paths are join keys. */
import { asList, decodeFileUri, indexesOf, summariesOf, summaryEntries, trimText } from '../../core/env.mjs';
import { canonicalInstanceKey } from '../../../studio/shared/project-hub-schema.mjs';
import { resolveSubchatParentId } from '../../../studio/shared/subchat-tree.mjs';
import { conversationWorkspaceUris } from '../../core/runtime-ctx.mjs';
import {
  isRemoteConversationRef, parseRemoteConversationRef, REMOTE_HOST_ID_RE, REMOTE_READONLY_CAPABILITIES,
} from '../../../remote/shared/protocol.mjs';
import {
  isSummaryBackgroundRunning, isSummaryDesktopUnread, isSummaryTurnActive, normalizeByParent, normalizeIndexKeys,
  normalizeSummaryStatus, normalizeWaitingSteps, toEpochSeconds,
} from '../remote-tap-helpers.mjs';

export const isRemoteProjectId = id => typeof id === 'string' && /^rc~/i.test(id.trim());

export function parseRemoteProjectRef(projectId) {
  const match = typeof projectId === 'string' && /^rc~([A-Za-z0-9][A-Za-z0-9._:-]{0,63})~([^\s~]+)$/.exec(projectId.trim());
  return match ? { ref: match[0], hostId: match[1], remoteProjectId: match[2] } : null;
}

export function extractRemoteDisplayPath(folderUris) {
  const uri = asList(folderUris).find(value => typeof value === 'string' && value.trim());
  let path = trimText(uri).replace(/^file:\/\//i, '');
  try { path = decodeURIComponent(path); } catch {}
  return path.replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim();
}

function locationHost(id) {
  if (!isRemoteProjectId(id)) return '';
  const host = id.trim().slice(3);
  return REMOTE_HOST_ID_RE.test(host) ? host : '';
}

export function isReadOnlyProject(project) {
  return isRemoteProjectId(project?.id) || isRemoteProjectId(project?.locationId) ||
    Boolean(project?.remoteHostId) || project?.isRemoteHost || project?.readOnly || project?.dirPath === null;
}

export function projectIdentity(p) {
  if (isReadOnlyProject(p)) {
    const ref = parseRemoteProjectRef(p.id);
    const remoteHostId = ref?.hostId || locationHost(p.locationId) ||
      (REMOTE_HOST_ID_RE.test(p.remoteHostId || '') && p.remoteHostId) || 'unknown';
    return {
      instanceKey: canonicalInstanceKey('rc~' + remoteHostId, p.id),
      id: p.id, dirPath: null, shortPath: '', isRemote: true, isRemoteHost: true, readOnly: true, remoteHostId,
      remoteProjectId: ref?.remoteProjectId || p.id, remotePath: extractRemoteDisplayPath(p.folderUris),
      capabilities: { ...REMOTE_READONLY_CAPABILITIES },
    };
  }
  const uri = asList(p.folderUris).find(value => /^(file:\/\/|\/|[A-Za-z]:[\\/])/i.test(trimText(value)));
  return {
    id: p.id, instanceKey: canonicalInstanceKey('local', p.id), dirPath: decodeFileUri(uri),
    isRemoteHost: false, isRemote: false, readOnly: false,
  };
}

export function sameConversationMachine(a, b) {
  const remote = parseRemoteConversationRef(a);
  if (remote) return remote.hostId === parseRemoteConversationRef(b)?.hostId;
  return !isRemoteProjectId(a) && !isRemoteProjectId(b);
}

export function isAgentOrHiddenSummary(id, sum) {
  const meta = sum.trajectoryMetadata;
  const root = meta?.rootConversationId || sum.rootConversationId;
  return Boolean(sum.parentId ||
    sum.agentInitiated || sum.isAgentInitiated || sum.sourceMetadata?.agentInitiated ||
    meta?.agentInitiated || meta?.isAgentInitiated || meta?.sourceMetadata?.agentInitiated ||
    sum.sourceMetadata?.hideFromConversationList || meta?.hideFromConversationList || sum.isSubagent || sum.subagentSpec || sum.agentScript ||
    sum.hideFromConversationList || sum.isBattleModeFork || Number(sum.nestingDepth) > 0 ||
    meta?.subagentSpec || meta?.agentScript || meta?.sourceMetadata?.hideFromConversationList ||
    meta?.isBattleModeFork || Number(meta?.nestingDepth) > 0 ||
    (root && root !== id && sameConversationMachine(id, root)) || [21, 22, 23].includes(sum.trajectoryType));
}

export function isManualChat(chat) {
  const id = chat?.cid || chat?.id;
  return Boolean(id && !chat.archived && !chat.annotations?.archived && !chat.offlineCache &&
    chat.statusKind !== 'offline' && !chat.parentConversationId && !chat.trajectoryMetadata?.parentConversationId &&
    !isAgentOrHiddenSummary(id, chat));
}

const indexKeys = value => value instanceof Map ? value.keys() : normalizeIndexKeys(value);
const normDir = path => trimText(path).replace(/\\/g, '/').replace(/\/+$/, '');

function projectLookup(projects, byProject) {
  const byId = new Map(), byDir = new Map(), indexed = new Map();
  for (const project of projects) {
    if (isReadOnlyProject(project)) {
      const ref = parseRemoteProjectRef(project.id);
      const host = ref?.hostId || project.remoteHostId || locationHost(project.locationId);
      if (host) byId.set('rc~' + host + '~' + (ref?.remoteProjectId || project.id), { host, project });
    } else {
      byId.set(project.id, { host: '', project });
      const dir = normDir(project.dirPath);
      if (dir && !byDir.has(dir)) byDir.set(dir, project);
    }
  }
  function resolveId(pid, host) {
    if (!pid || pid === 'outside-of-project') return;
    const key = host && !isRemoteProjectId(pid) ? 'rc~' + host + '~' + pid : pid;
    const match = byId.get(key);
    if (match?.host === host) return match.project;
  }
  for (const [pid, ids] of byProject instanceof Map ? byProject : Object.entries(byProject || {})) {
    for (const cid of indexKeys(ids)) {
      if (isRemoteProjectId(cid) && !isRemoteConversationRef(cid)) continue;
      const project = resolveId(pid, parseRemoteConversationRef(cid)?.hostId || '');
      if (project && !indexed.has(cid)) indexed.set(cid, project);
    }
  }
  function lookup(cid, sum, host) {
    const project = resolveId(sum.projectId, host) || resolveId(sum.trajectoryMetadata?.projectId, host) || indexed.get(cid);
    if (project || host) return project;
    for (const uri of [sum.workspaceUri, sum.trajectoryMetadata?.workspaceUri,
      ...asList(sum.workspaceUris), ...conversationWorkspaceUris(sum)]) {
      const match = byDir.get(normDir(decodeFileUri(uri)));
      if (match) return match;
    }
  }
  return { lookup, indexed };
}

// A child has at most one parent. Follow each edge once, cutting the back edge of any cycle.
// Iterative traversal keeps even a deeply nested agent tree off the call stack.
function linkChildren(nodes, byParent) {
  const parents = byParent instanceof Map ? Object.fromEntries(byParent) : byParent;
  for (const [parentId, children] of Object.entries(normalizeByParent(parents))) {
    const parent = nodes.get(parentId);
    if (!parent) continue;
    for (const id of children) {
      const child = nodes.get(id);
      if (child && child.host === parent.host && !child.parent) { child.parent = parent; child.nativeParent = true; }
    }
  }
  for (const node of nodes.values()) {
    const nativeId = node.sum.trajectoryMetadata?.parentConversationId || node.sum.parentConversationId || node.sum.parentId;
    const id = nativeId || resolveSubchatParentId(node.id, node.sum);
    if (id && sameConversationMachine(node.id, id)) {
      node.parent = nodes.get(id);
      node.nativeParent = Boolean(nativeId);
      if (nativeId) node.orphan = !node.parent;
    }
  }
  const order = [];
  for (const start of nodes.values()) {
    if (start.visited) continue;
    const chain = [];
    let node = start;
    while (node && !node.visited) {
      node.visited = true;
      chain.push(node);
      if (node.parent?.visited && !node.parent.done) node.parent = null;
      node = node.parent;
    }
    while (chain.length) {
      const next = chain.pop();
      next.done = true;
      order.push(next);
    }
  }
  return order.reverse();
}

export function buildSummariesProjectIndex(state, projects, {
  activeCid = '', windowFocused = false, localLastViewedTimes = null, classifyConversation = null,
  machineFor = null,
} = {}) {
  const indexes = indexesOf(state);
  const { lookup, indexed } = projectLookup(projects, indexes?.byProject);
  const pinned = new Set(indexKeys(indexes?.pinned));
  const nodes = new Map(), chatsByProject = new Map(), standaloneChats = [];
  const parentEdges = [], childNodes = [];
  const viewed = localLastViewedTimes || state?.conversation?.localLastViewedTimes;
  const readContext = {
    activeDesktopCid: activeCid, windowFocused, localLastViewedTimes: viewed instanceof Map ? Object.fromEntries(viewed) : viewed,
  };
  for (const [id, sum] of summaryEntries(summariesOf(state))) {
    if (!id || !sum) continue;
    const archived = sum.archived || sum.annotations?.archived;
    const host = parseRemoteConversationRef(id)?.hostId || (isRemoteProjectId(id) ? 'unknown' : '');
    const machine = !archived && machineFor?.(host);
    const offlineCache = Boolean(sum.offlineRemoteControlCache || (host && machine?.availability === 'offline'));
    const project = !host || isRemoteConversationRef(id) ? lookup(id, sum, host) : null;
    nodes.set(id, { id, sum, host, offlineCache, archived, project });
  }
  // Archived conversations may survive only in the native project index.
  for (const [id, project] of indexed) {
    if (!nodes.has(id)) nodes.set(id, {
      id, project, sum: {}, archived: true, host: parseRemoteConversationRef(id)?.hostId || '',
    });
  }
  // Attribute history before filtering the visible roots. Parents precede their
  // descendants in this pass, so even an archived tree needs only one walk.
  const orderedNodes = linkChildren(nodes, indexes?.byParent);
  const usageByProject = new Map(projects.map(project => [project, new Set()]));
  for (let i = orderedNodes.length - 1; i >= 0; i--) {
    const node = orderedNodes[i];
    const root = nodes.get(node.sum.trajectoryMetadata?.rootConversationId || node.sum.rootConversationId);
    node.project ??= node.parent?.project || (root?.host === node.host ? root.project : undefined);
    usageByProject.get(node.project)?.add(node.id);
  }
  for (const node of orderedNodes) {
    const { id, sum, host, offlineCache, parent } = node;
    if (node.archived || parent?.archived || node.orphan || (!parent && isAgentOrHiddenSummary(id, sum))) continue;
    const title = trimText(sum.annotations?.title || sum.summary) || id;
    const lastSec = toEpochSeconds(sum.lastModifiedTime || sum.createdTime);
    const children = node.children || [];
    const cls = !offlineCache && (!parent || !node.nativeParent) && classifyConversation?.(id, sum, state, activeCid, windowFocused);
    const ownWaiting = !offlineCache && (cls?.kind === 'pending' || cls?.kind === 'waiting' ||
      normalizeSummaryStatus(sum) === 'WAITING');
    const turnActive = isSummaryTurnActive(sum);
    const ownRunning = !offlineCache && !ownWaiting && Boolean(cls?.kind === 'running' ||
      turnActive || isSummaryBackgroundRunning(sum));
    const waiting = !offlineCache && (ownWaiting || Boolean(node.childWaiting));
    const running = !offlineCache && !waiting && (ownRunning || Boolean(node.childRunning));
    const waitingSteps = ownWaiting ? normalizeWaitingSteps(id, sum.waitingSteps) : [];
    if (parent) {
      // Keep the child's own state separate from the rolled-up activity of its subtree.
      const child = {
        id, parentId: parent.id, title, lastSec, waiting: ownWaiting, waitingSteps, running: ownRunning,
        statusKind: offlineCache ? 'offline' : ownWaiting ? 'pending' : ownRunning ? 'running' : 'idle',
        children, childCount: children.length,
      };
      (parent.children ??= []).push(child);
      childNodes.push(child);
      parentEdges.push({ parentId: parent.id, childId: id });
      parent.childWaiting ||= waiting;
      parent.childRunning ||= running;
      continue;
    }
    const unread = !offlineCache && !waiting && !running && (cls ? cls.kind === 'unread' :
      isSummaryDesktopUnread(id, sum, { ...readContext, waitingSteps }));
    const project = node.project;
    const subagent = node.childRunning || sum.hasRunningSubagents || sum.hasActiveChildren;
    const chat = {
      id, cid: id, title, lastSec, children, childCount: children.length,
      projectId: project?.id || '', projectInstanceKey: project?.instanceKey || '',
      projectName: project?.name || '', remoteHostId: host, isRemote: Boolean(host),
      ...(host ? { readOnly: true, capabilities: { ...REMOTE_READONLY_CAPABILITIES } } : {}),
      pinned: Boolean(sum.annotations?.pinned || pinned.has(id)),
      waiting, waitingSteps, running, unread, offlineCache, waitingSubkind: ownWaiting ? cls?.subkind : null,
      runningSubkind: running ? cls?.subkind || (turnActive ? 'orbit' : subagent ? 'subagent' : 'bg-wait') : '',
      runningDetail: running ? cls?.detail || '' : '',
      statusKind: offlineCache ? 'offline' : waiting ? 'pending' : running ? 'running' : unread ? 'unread' : 'idle',
    };
    if (!project) standaloneChats.push(chat);
    else {
      if (!chatsByProject.has(project)) chatsByProject.set(project, []);
      chatsByProject.get(project).push(chat);
    }
  }
  return { chatsByProject, usageByProject, standaloneChats, parentEdges, childNodes };
}

const emptyCounts = () => ({ total: 0, waiting: 0, running: 0, unread: 0, idle: 0, offlineCached: 0 });

// Stable radix order keeps large triage queues linear, including fractional protobuf times.
// Each bucket has at most 256 distinct next bytes. Prefixes precede longer labels.
function ordered(items, keyFor) {
  if (items.length < 2) return items;
  const result = [], stack = [{ rows: items.map(item => ({ item, key: keyFor(item) })), offset: 0 }];
  while (stack.length) {
    const { rows, offset } = stack.pop();
    const buckets = new Map();
    for (const row of rows) {
      if (rows.length === 1 || offset === row.key.length) {
        result.push(row.item);
        continue;
      }
      const byte = row.key[offset];
      if (!buckets.has(byte)) buckets.set(byte, []);
      buckets.get(byte).push(row);
    }
    for (const byte of [...buckets.keys()].sort((a, b) => b - a)) {
      stack.push({ rows: buckets.get(byte), offset: offset + 1 });
    }
  }
  return result;
}

const PRIORITY_TEXT_ENCODER = typeof TextEncoder === 'function' ? new TextEncoder() : null;

function priorityKey(group, score, label = '') {
  const suffix = label && PRIORITY_TEXT_ENCODER ? PRIORITY_TEXT_ENCODER.encode(label.toLowerCase()) : [];
  const key = new Uint8Array(9 + suffix.length);
  key[0] = group;
  // Nonnegative IEEE-754 numbers in big-endian order increase bytewise. Invert for newest first.
  new DataView(key.buffer).setFloat64(1, score);
  for (let i = 1; i <= 8; i++) key[i] ^= 255;
  key.set(suffix, 9);
  return key;
}

export function projectMultideviceState({
  state, locations = [], activeCid = '', windowFocused = false, localLastViewedTimes = null,
  optimisticArchivedProjectIds = null, optimisticDeletedProjectIds = null, optimisticProjectNames = null,
  nowMs = Date.now(), classifyConversation = null,
} = {}) {
  const counts = { ...emptyCounts(), localTotal: 0, remoteTotal: 0 };
  const triage = { waiting: [], running: [], unread: [] };
  const hosts = new Map(), projects = [], byProjectId = new Map();
  function machineFor(hostId, location) {
    if (!hosts.has(hostId)) {
      const isLocal = !hostId;
      hosts.set(hostId, {
        id: isLocal ? 'local' : 'rc~' + hostId, hostId, isLocal, label: hostId || 'This computer',
        online: isLocal, availability: isLocal ? 'online' : 'unknown',
        readOnlyReason: '', projects: [], standaloneChats: [], counts: emptyCounts(),
      });
    }
    const machine = hosts.get(hostId);
    if (!location) return machine;
    if (location.label) machine.label = trimText(location.label) || machine.label;
    // Legacy native location lists omit availability for connected machines.
    const availability = location.availability ?? (location.online === false ? 'offline' : 'online');
    machine.availability = ['online', 'offline'].includes(availability) ? availability : 'unknown';
    if (location.readOnlyReason) machine.readOnlyReason = location.readOnlyReason;
    machine.online = machine.availability === 'online';
    return machine;
  }
  machineFor('');
  for (const loc of asList(locations)) {
    if (!loc || (loc.kind && loc.kind !== 'machine')) continue;
    const host = locationHost(loc.id);
    if (host || loc.id === 'local') machineFor(host, loc);
  }
  for (const p of asList(state?.sidebarProjects?.projects)) {
    if (!p?.id || p.archived || p.id === 'outside-of-project') continue;
    const identity = projectIdentity(p);
    const { instanceKey } = identity;
    if (!instanceKey || byProjectId.has(instanceKey) || identity.remoteProjectId === 'outside-of-project') continue;
    // Native optimistic mutations target local IDs. Never mask a remote twin.
    const maskKey = identity.isRemoteHost && !isRemoteProjectId(p.id) ? instanceKey : p.id;
    if (optimisticDeletedProjectIds?.has(maskKey)) continue;
    if (optimisticArchivedProjectIds?.has(maskKey)) {
      const since = optimisticArchivedProjectIds.get?.(maskKey);
      if (typeof since !== 'number' || nowMs - since < 10000) continue;
    }
    const project = {
      ...identity, name: optimisticProjectNames?.get(maskKey) || trimText(p.name) || p.id,
      chats: [], chatCount: 0, waitingCount: 0, runningCount: 0, unreadCount: 0, lastSec: 0,
    };
    machineFor(project.remoteHostId || '').projects.push(project);
    projects.push(project);
    byProjectId.set(instanceKey, project);
  }
  const index = buildSummariesProjectIndex(state, projects, {
    activeCid, windowFocused, localLastViewedTimes, classifyConversation, machineFor,
  });
  function count(chat) {
    const machine = hosts.get(chat.remoteHostId);
    const key = chat.offlineCache ? 'offlineCached' : chat.waiting ? 'waiting' :
      chat.running ? 'running' : chat.unread ? 'unread' : 'idle';
    machine.counts.total++;
    machine.counts[key]++;
    counts.total++;
    counts[key]++;
    counts[machine.isLocal ? 'localTotal' : 'remoteTotal']++;
    triage[key]?.push(chat);
    if (!chat.projectId) machine.standaloneChats.push(chat);
  }
  for (const project of projects) {
    project.chats = index.chatsByProject.get(project) || [];
    project.chatCount = project.chats.length;
    project.usageChatIds = [...index.usageByProject.get(project)];
    for (const chat of project.chats) {
      count(chat);
      if (chat.waiting) project.waitingCount++;
      if (chat.running) project.runningCount++;
      if (chat.unread) project.unreadCount++;
      project.lastSec = Math.max(project.lastSec, chat.lastSec);
    }
  }
  for (const chat of index.standaloneChats) count(chat);
  for (const key of Object.keys(triage)) {
    triage[key] = ordered(triage[key], chat => priorityKey(chat.pinned ? 0 : 1, chat.lastSec));
  }
  const machines = ordered([...hosts.values()], machine => priorityKey(
    machine.isLocal ? 0 : machine.online ? 1 : 2, machine.counts.waiting + machine.counts.running, machine.label
  ));
  return { counts, triage, machines, projects, byProjectId, parentEdges: index.parentEdges, childNodes: index.childNodes };
}
