/** Pure L0 helpers for sidebar environment filters, location classification, and pending step subkinds. */

export function isMachine(loc) {
  return Boolean(loc && (!loc.kind || loc.kind === 'machine') && /^(local|rc~.+)$/.test(loc.id));
}

export function isCloudLocation(loc) {
  return Boolean(loc && loc.kind === 'cloud' && loc.id === 'cloud');
}

export function isPaginationExpandedLabel(label) {
  return /^show less$|^收起$/i.test(String(label || '').trim());
}

export function extractRawLocations(source) {
  if (!source || typeof source !== 'object') return null;
  if (Array.isArray(source)) return source;
  if (Array.isArray(source.locations)) return source.locations;
  if (Array.isArray(source.state)) return source.state;
  if (Array.isArray(source.state?.locations)) return source.state.locations;
  return null;
}

export function readMachineList(source) {
  const raw = extractRawLocations(source);
  return raw && raw.some(isMachine) ? raw.filter(isMachine) : null;
}

export function hasCloudInLocations(native) {
  const fromProvider = native?.locationsProvider
    ? extractRawLocations(native.locationsProvider.getState?.() ?? native.locationsProvider.state)
    : null;
  if (fromProvider?.some(isCloudLocation)) return true;
  return Boolean(native?.hasCloud);
}

export function activeEnvironments({ filterBy } = {}) {
  const keys = Array.isArray(filterBy) ? filterBy
    : typeof filterBy?.has === 'function' && typeof filterBy.keys === 'function' ? [...filterBy.keys()]
    : Object.keys(filterBy || {}).filter(key => filterBy[key]);
  return [...new Set(keys.filter(key => typeof key === 'string' && key.startsWith('env:')))];
}

export function recentProgressPriority(statusKind) {
  if (statusKind === 'pending') return 4;
  if (statusKind === 'unread') return 3;
  if (statusKind === 'running') return 2;
  return 1;
}

export function parseRemoteConversationHost(id) {
  const match = typeof id === 'string' && /^rc~([A-Za-z0-9][A-Za-z0-9._:-]{0,63})~[^\s~]+$/i.exec(id.trim());
  return match ? match[1] : '';
}

export function isCloudConversationSummary(sum) {
  return [sum, sum?.trajectoryMetadata].some(
    o => Boolean(o && (o.isCloud || o.cloudSessionId || o.locationId === 'cloud' || o.environment === 'cloud'))
  );
}

export function matchesActiveEnvironments(activeEnvKeys, { id = '', remoteHostId = '', isRemote = false, summary = null } = {}) {
  if (!Array.isArray(activeEnvKeys) || activeEnvKeys.length === 0) return true;
  const host = remoteHostId || parseRemoteConversationHost(id);
  if (host || isRemote || /^rc~/i.test(String(id || ''))) {
    return Boolean(host && activeEnvKeys.includes('env:rc~' + host));
  }
  if (isCloudConversationSummary(summary)) {
    return activeEnvKeys.includes('env:cloud');
  }
  return activeEnvKeys.includes('env:local');
}

export function formatRecentAge(updatedAt, nowSec, nowLabel) {
  if (!updatedAt) return '';
  const diff = nowSec - updatedAt;
  if (diff < 60) return nowLabel;
  if (diff < 3600) return Math.floor(diff / 60) + 'm';
  if (diff < 86400) return Math.floor(diff / 3600) + 'h';
  return Math.floor(diff / 86400) + 'd';
}

const PSEUDO_PROJECT_RE = /^(?:outside[-_ ]of[-_ ]project|项目外)$/i;

export function buildRecentEntry({
  id, sum, chat, status, activeId, activeEnvKeys, projectLabels, defaultTitle, updatedAt,
}) {
  if (chat?.offlineCache || sum?.offlineRemoteControlCache) return null;
  if (!matchesActiveEnvironments(activeEnvKeys, {
    id, remoteHostId: chat?.remoteHostId || '', isRemote: Boolean(chat?.isRemote), summary: sum,
  })) return null;
  const title = sum?.annotations?.title || sum?.summary;
  if (!title && id !== activeId && !sum?.stepCount && !['pending', 'running'].includes(status?.kind)) return null;
  const rawPid = chat?.projectId || sum?.trajectoryMetadata?.projectId || '';
  const projectId = PSEUDO_PROJECT_RE.test(String(rawPid).trim()) ? '' : rawPid;
  const rawProj = projectId ? (chat?.projectName || projectLabels?.get(projectId) || '') : '';
  const project = PSEUDO_PROJECT_RE.test(String(rawProj).trim()) ? '' : rawProj;
  return {
    id, title: title || defaultTitle, projectId, status, project,
    updatedAt, priority: recentProgressPriority(status?.kind),
  };
}

export function pendingSubkindOf(step) {
  const tool = (step?.step || step)?.metadata?.toolCall;
  if (/run_command|command/i.test(tool?.name)) return 'terminal';
  if (!/ask_permission$/.test(tool?.name)) return 'bell';
  try {
    const args = JSON.parse(tool.argumentsJson);
    if (args.command || args.CommandLine) return 'terminal';
  } catch {}
  return 'lock';
}

export function computeEnvBarModel({ active = [], machines = [], hasCloud = false, labels, formatMachineLabel }) {
  const online = machines.filter(m => m.online);
  const isSelected = m => active.includes('env:' + m.id);
  const cloudSelected = Boolean(hasCloud && active.includes('env:cloud'));
  // Keep a way back to All while the native provider is still resolving a filter.
  const unresolved = active.some(key => !(key === 'env:cloud' && hasCloud) && !online.some(m => key === 'env:' + m.id));
  const visible = online.length + (hasCloud ? 1 : 0) >= 2 || unresolved;
  const current = online.find(isSelected) || null;
  const title = unresolved ? labels.switchTerminal
    : active.length > 1 ? labels.multipleTerminals
    : cloudSelected ? labels.cloud
    : current ? formatMachineLabel(current) : labels.all;
  const hasOtherWaiting = active.length > 0 && online.some(m => !isSelected(m) && m.counts.waiting > 0);
  return { online, isSelected, cloudSelected, unresolved, visible, current, title, hasOtherWaiting };
}
