/**
 * AGY Studio Remote — L0 Isomorphic Step, Tool-Args, Preset & Step-Plan Normalization.
 * Strictly pure JS: zero `node:*`, zero DOM side effects, zero external imports.
 */
export const MAX_FIELD_CHARS = 16384;
export const UPDATE_STEPS_TOOL_RE = /^(?:.*:)?update_?steps$/i;

export const CHECKLIST_STATUS_ICONS = Object.freeze({
  done: '✓',
  in_progress: '●',
  failed: '✕',
  skipped: '–',
});

export function getChecklistStatusIcon(status) {
  return Object.hasOwn(CHECKLIST_STATUS_ICONS, status) ? CHECKLIST_STATUS_ICONS[status] : '○';
}

export function truncateText(val, max = MAX_FIELD_CHARS) {
  const s = String(val ?? '');
  if (s.length <= max) return s;
  const prefix = '…(truncated)\n';
  const keep = Math.max(256, max - prefix.length);
  return `${prefix}${s.slice(-keep)}`;
}

export function normalizeGlobalPreset(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const s = String(raw).trim();
  if (/^\d+$/.test(s)) return Number(s);
  if (/TURBO/i.test(s)) return 3;
  if (/REQUEST_REVIEW|REVIEW/i.test(s)) return 2;
  if (/AUTO|SAFE|DEFAULT/i.test(s)) return 1;
  if (/OFF|READ_ONLY|NONE/i.test(s)) return 0;
  return null;
}

const STEP_CASE_TYPE_MAP = Object.freeze({
  userInput: 'USER_INPUT',
  plannerResponse: 'PLANNER_RESPONSE',
  errorMessage: 'ERROR_MESSAGE',
  systemMessage: 'SYSTEM_MESSAGE',
  checkpoint: 'CHECKPOINT',
  runCommand: 'TOOL_CALL',
  generic: 'TOOL_CALL',
});

const STEP_NUM_TYPE_MAP = Object.freeze({
  14: 'USER_INPUT',
  15: 'PLANNER_RESPONSE',
  17: 'ERROR_MESSAGE',
  23: 'CHECKPOINT',
  101: 'SYSTEM_MESSAGE',
  132: 'TOOL_CALL',
});

export function normalizeStepType(rawType, stepCase = '', fallback = 'GENERIC') {
  if (stepCase && Object.hasOwn(STEP_CASE_TYPE_MAP, stepCase)) return STEP_CASE_TYPE_MAP[stepCase];
  if (typeof rawType === 'number' && Object.hasOwn(STEP_NUM_TYPE_MAP, rawType)) return STEP_NUM_TYPE_MAP[rawType];
  return typeof rawType === 'string' ? rawType : fallback || 'GENERIC';
}

const STEP_NUM_STATUS_MAP = Object.freeze({
  1: 'PENDING',
  2: 'RUNNING',
  3: 'DONE',
  4: 'ERROR',
  5: 'CLEARED',
  6: 'CANCELED',
  7: 'ERROR',
  8: 'RUNNING',
});

export function normalizeStepStatus(rawStatus, fallback = 'IDLE') {
  if (typeof rawStatus === 'string') return rawStatus.toUpperCase();
  if (typeof rawStatus === 'number' && Object.hasOwn(STEP_NUM_STATUS_MAP, rawStatus)) {
    return STEP_NUM_STATUS_MAP[rawStatus];
  }
  return typeof fallback === 'string' && fallback ? fallback : 'IDLE';
}

export function buildWaitingStepCanonicalKey(cascadeId, step) {
  const stepIndex = Number(step?.stepIndex ?? 0);
  const trajectoryId = String(step?.trajectoryId || '');
  const interactionCase = String(step?.interactionCase || '');
  const toolName = String(step?.toolName || '');
  const action = String(step?.action || '');
  const commandLine = String(step?.commandLine || '');
  return `${cascadeId}|${trajectoryId}|${stepIndex}|${interactionCase}|${toolName}|${action}|${commandLine}`;
}

export function unwrapNestedString(val) {
  if (typeof val !== 'string') return '';
  let s = val.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const unq = JSON.parse(s);
      if (typeof unq === 'string') s = unq.trim();
    } catch {}
  }
  return s;
}

export function isNonEmptyToolArgs(raw) {
  if (!raw) return false;
  if (typeof raw === 'object') return Object.keys(raw).length > 0;
  const s = String(raw).trim();
  return Boolean(s && s !== '{}' && s !== 'null' && s !== '[]');
}

export function parseToolArgsObject(rawArgs) {
  if (!rawArgs) return null;
  if (typeof rawArgs === 'object' && !Array.isArray(rawArgs)) return rawArgs;
  if (typeof rawArgs !== 'string') return null;
  const trimmed = rawArgs.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function parseStepPlanItemsFromRawArgs(
  rawArgs,
  { maxItems = 24, maxTitleLen = 160, maxStatusLen = 24 } = {}
) {
  const obj = parseToolArgsObject(rawArgs);
  if (!obj || Array.isArray(obj)) return null;
  let rawSteps = obj.steps ?? obj.Steps;
  if (typeof rawSteps === 'string') {
    try {
      rawSteps = JSON.parse(rawSteps);
    } catch {
      rawSteps = null;
    }
  }
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return null;
  const list = maxItems > 0 ? rawSteps.slice(0, maxItems) : rawSteps;
  const items = [];
  for (const s of list) {
    if (!s || typeof s !== 'object') continue;
    let title = unwrapNestedString(String(s.title || s.Title || s.description || s.text || '')).trim();
    let status = unwrapNestedString(String(s.status || s.Status || 'pending')).toLowerCase();
    if (maxTitleLen > 0) title = title.slice(0, maxTitleLen);
    if (maxStatusLen > 0) status = status.slice(0, maxStatusLen);
    if (title) items.push({ title, status: status || 'pending' });
  }
  return items.length > 0 ? items : null;
}

export function buildStepPlanSummary(items) {
  if (!Array.isArray(items) || items.length === 0) return null;
  let done = 0;
  let inProgress = 0;
  let failed = 0;
  let skipped = 0;
  let activeInProgress = null;
  let firstPending = null;
  for (const x of items) {
    if (x.status === 'done') done += 1;
    else if (x.status === 'in_progress') {
      inProgress += 1;
      if (!activeInProgress) activeInProgress = x;
    } else if (x.status === 'failed') failed += 1;
    else if (x.status === 'skipped') skipped += 1;
    else if (x.status === 'pending' && !firstPending) firstPending = x;
  }
  const activeItem = activeInProgress || firstPending;
  return {
    items,
    done,
    inProgress,
    failed,
    skipped,
    total: items.length,
    activeTitle: activeItem ? activeItem.title : '',
    allDone: done + skipped === items.length && failed === 0,
    signature: items.map((x) => `${x.status}:${x.title}`).join('|'),
  };
}

export function parseChecklistSteps(parsed) {
  const items = parseStepPlanItemsFromRawArgs(parsed, { maxItems: 0, maxTitleLen: 0, maxStatusLen: 0 });
  return items ? buildStepPlanSummary(items) : null;
}

export function extractLatestStepPlanFromStepsList(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return null;
  let lastUserIdx = -1;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const s = steps[i];
    if (!s) continue;
    const idx = Number.isInteger(s.idx) ? s.idx : i;
    const t = String(s.type || '');
    if (lastUserIdx < 0 && (t === 'USER_INPUT' || t === '14')) {
      lastUserIdx = idx;
    }
    const tcs = Array.isArray(s.toolCalls) ? s.toolCalls : [];
    for (let j = tcs.length - 1; j >= 0; j -= 1) {
      const tc = tcs[j];
      const name = String(tc?.name || tc?.toolName || '').trim();
      if (!UPDATE_STEPS_TOOL_RE.test(name)) continue;
      const items = parseStepPlanItemsFromRawArgs(tc?.args);
      if (!items) continue;
      return {
        stepIdx: idx,
        items,
        hasLaterUserTurn: lastUserIdx > idx,
      };
    }
  }
  return null;
}
