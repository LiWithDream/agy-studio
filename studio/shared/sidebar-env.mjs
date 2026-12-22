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
