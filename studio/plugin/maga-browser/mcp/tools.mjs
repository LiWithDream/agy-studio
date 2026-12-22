/**
 * 13 RE2-safe MCP tool definitions and argument validators for `maga-browser`.
 * 100% self-contained and domain-neutral (Law 2 & Law 3).
 */
export const BROWSER_TOOL_NAMES = Object.freeze([
  'browser_list_slots',
  'browser_open',
  'browser_tabs',
  'browser_observe',
  'browser_click',
  'browser_fill',
  'browser_key',
  'browser_scroll',
  'browser_wait',
  'browser_file',
  'browser_console',
  'browser_network',
  'browser_batch',
]);

// Strictly RE2-compatible patterns (no lookarounds or backreferences).
export const SAFE_ID_PATTERN = '^[A-Za-z0-9._-]{1,128}$';
export const ALIAS_PATTERN = '^[A-Za-z0-9 ._-]{1,64}$';
export const SEMANTIC_REF_PATTERN = '^@r[A-Za-z0-9._-]+:[0-9]+$';
export const CURSOR_PATTERN = '^c:[0-9]+:[A-Za-z0-9._-]+$';
export const URL_PATTERN = '^(https?://[^\\s]{1,2048}|about:blank)$';
export const KEY_PATTERN = '^[A-Za-z0-9_+ -]{1,64}$';

const SAFE_ID_RE = new RegExp(SAFE_ID_PATTERN);
const SEMANTIC_REF_RE = new RegExp(SEMANTIC_REF_PATTERN);
const CURSOR_RE = new RegExp(CURSOR_PATTERN);
const URL_RE = new RegExp(URL_PATTERN);
const KEY_RE = new RegExp(KEY_PATTERN);

const TARGET_PROPS = {
  slotId: { type: 'string', pattern: SAFE_ID_PATTERN, maxLength: 128, description: 'Isolated named browser slot ID.' },
  profileId: { type: 'string', pattern: SAFE_ID_PATTERN, maxLength: 128, description: 'Paired personal browser installationId.' },
  alias: { type: 'string', pattern: ALIAS_PATTERN, maxLength: 64, description: 'Paired personal browser profile alias.' },
  taskId: { type: 'string', pattern: SAFE_ID_PATTERN, maxLength: 128, description: 'Optional automation task ID.' },
  taskGen: { type: 'integer', minimum: 1, description: 'Optional automation task generation.' },
  leaseId: { type: 'string', pattern: SAFE_ID_PATTERN, maxLength: 128, description: 'Optional automation lease ID.' },
  approvalId: { type: 'string', pattern: SAFE_ID_PATTERN, maxLength: 128, description: 'Optional one-shot approval ID from a prior approval_required response.' },
};

const TAB_ID_PROP = {
  tabId: { type: 'integer', minimum: 1, description: 'Target tab identifier.' },
};

function makeTool(name, description, properties, required = []) {
  return {
    name,
    description,
    inputSchema: {
      type: 'object',
      properties,
      ...(required.length ? { required } : {}),
      additionalProperties: false,
    },
  };
}

export const MCP_TOOLS = Object.freeze([
  makeTool('browser_list_slots', 'List isolated named browser slots and paired personal Chrome profiles.', {
    taskId: TARGET_PROPS.taskId,
    taskGen: TARGET_PROPS.taskGen,
    approvalId: TARGET_PROPS.approvalId,
  }),
  makeTool('browser_open', 'Open a URL in a new task-owned tab or navigate an existing tab.', {
    ...TARGET_PROPS,
    ...TAB_ID_PROP,
    url: { type: 'string', pattern: URL_PATTERN, maxLength: 2056, description: 'HTTP(S) URL or about:blank.' },
    active: { type: 'boolean', description: 'Whether to activate the created tab.' },
  }, ['url']),
  makeTool('browser_tabs', 'List task-owned tabs or close a task-owned tab.', {
    ...TARGET_PROPS,
    ...TAB_ID_PROP,
    action: { type: 'string', enum: ['list', 'close'], description: 'Tab operation (list or close).' },
  }),
  makeTool('browser_observe', 'Capture a compact paginated semantic AX/DOM snapshot with versioned @r<rev>:<idx> refs.', {
    ...TARGET_PROPS,
    ...TAB_ID_PROP,
    cursor: { type: 'string', pattern: CURSOR_PATTERN, maxLength: 160, description: 'Continuation cursor from a previous snapshot.' },
    maxBytes: { type: 'integer', minimum: 1024, maximum: 49152, description: 'Optional byte budget up to 48 KiB.' },
  }, ['tabId']),
  makeTool('browser_click', 'Click a semantic element ref and verify the resulting state.', {
    ...TARGET_PROPS,
    ...TAB_ID_PROP,
    ref: { type: 'string', pattern: SEMANTIC_REF_PATTERN, maxLength: 160, description: 'Versioned semantic ref (@r<rev>:<idx>).' },
    button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button.' },
  }, ['tabId', 'ref']),
  makeTool('browser_fill', 'Focus and fill text into a semantic input ref and verify the field value.', {
    ...TARGET_PROPS,
    ...TAB_ID_PROP,
    ref: { type: 'string', pattern: SEMANTIC_REF_PATTERN, maxLength: 160, description: 'Versioned semantic ref (@r<rev>:<idx>).' },
    value: { type: 'string', maxLength: 8192, description: 'Text to enter into the input.' },
  }, ['tabId', 'ref', 'value']),
  makeTool('browser_key', 'Dispatch a keyboard key press or literal text sequence via native CDP key events.', {
    ...TARGET_PROPS,
    ...TAB_ID_PROP,
    key: { type: 'string', pattern: KEY_PATTERN, maxLength: 64, description: 'Key name or chord (e.g. Enter, Escape, Tab, Control+c); mutually exclusive with text.' },
    text: { type: 'string', minLength: 1, maxLength: 1024, description: 'Literal text string to type via native CDP key events (1..1024 chars); mutually exclusive with key.' },
  }, ['tabId']),
  makeTool('browser_scroll', 'Scroll a target tab by delta coordinates.', {
    ...TARGET_PROPS,
    ...TAB_ID_PROP,
    x: { type: 'number', description: 'Horizontal pointer anchor.' },
    y: { type: 'number', description: 'Vertical pointer anchor.' },
    deltaX: { type: 'number', description: 'Horizontal scroll delta.' },
    deltaY: { type: 'number', description: 'Vertical scroll delta.' },
  }, ['tabId']),
  makeTool('browser_wait', 'Wait for a bounded duration in milliseconds (up to 30000 ms).', {
    ...TARGET_PROPS,
    ms: { type: 'integer', minimum: 0, maximum: 30000, description: 'Milliseconds to wait.' },
  }),
  makeTool('browser_file', 'Assign local file paths to a file input semantic ref without native dialogs.', {
    ...TARGET_PROPS,
    ...TAB_ID_PROP,
    ref: { type: 'string', pattern: SEMANTIC_REF_PATTERN, maxLength: 160, description: 'Versioned semantic ref for file input.' },
    files: {
      type: 'array',
      minItems: 1,
      maxItems: 20,
      items: { type: 'string', minLength: 1, maxLength: 1024 },
      description: 'Absolute local file paths to assign.',
    },
  }, ['tabId', 'ref', 'files']),
  makeTool('browser_console', 'Read redacted scoped console logs (discloses enabledAt timestamp).', {
    ...TARGET_PROPS,
    ...TAB_ID_PROP,
    enable: { type: 'boolean', description: 'Enable or disable console capture (default true).' },
    limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum entries to return.' },
    since: { type: 'integer', minimum: 0, description: 'Only include events with ts >= since.' },
  }, ['tabId']),
  makeTool('browser_network', 'Read redacted scoped network metadata excluding headers, cookies, and bodies.', {
    ...TARGET_PROPS,
    ...TAB_ID_PROP,
    enable: { type: 'boolean', description: 'Enable or disable network metadata capture (default true).' },
    limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum entries to return.' },
    since: { type: 'integer', minimum: 0, description: 'Only include events with ts >= since.' },
  }, ['tabId']),
  makeTool('browser_batch', 'Execute 1..8 sequential semantic browser steps on the same tab with fail-fast policy checks.', {
    ...TARGET_PROPS,
    ...TAB_ID_PROP,
    steps: {
      type: 'array',
      minItems: 1,
      maxItems: 8,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          op: { type: 'string', enum: ['click', 'fill', 'key', 'scroll', 'wait', 'observe'] },
          ref: { type: 'string', pattern: SEMANTIC_REF_PATTERN, maxLength: 160 },
          button: { type: 'string', enum: ['left', 'right', 'middle'] },
          value: { type: 'string', maxLength: 8192 },
          key: { type: 'string', pattern: KEY_PATTERN, maxLength: 64 },
          text: { type: 'string', minLength: 1, maxLength: 1024 },
          x: { type: 'number' },
          y: { type: 'number' },
          deltaX: { type: 'number' },
          deltaY: { type: 'number' },
          ms: { type: 'integer', minimum: 0, maximum: 10000 },
          cursor: { type: 'string', pattern: CURSOR_PATTERN, maxLength: 160 },
          maxBytes: { type: 'integer', minimum: 1024, maximum: 49152 },
        },
        required: ['op'],
      },
      description: 'Ordered semantic browser steps to execute sequentially (1..8).',
    },
    finalObserve: { type: 'boolean', description: 'Append a semantic snapshot after all steps succeed (default true).' },
    timeoutMs: { type: 'integer', minimum: 1000, maximum: 30000, description: 'Total wall-clock timeout for the batch in ms.' },
  }, ['tabId', 'steps']),
]);

const TOOL_MAP = new Map(MCP_TOOLS.map((t) => [t.name, t]));
const BATCH_ALLOWED_OPS = new Set(['click', 'fill', 'key', 'scroll', 'wait', 'observe']);
const BATCH_STEP_ALLOWED_KEYS = new Set([
  'op', 'ref', 'button', 'value', 'key', 'text', 'x', 'y', 'deltaX', 'deltaY', 'ms', 'cursor', 'maxBytes',
]);
const MOUSE_BUTTONS = new Set(['left', 'right', 'middle']);

function validateBatchArgs(args) {
  if (args.finalObserve !== undefined && typeof args.finalObserve !== 'boolean') {
    return { ok: false, error: 'finalObserve must be a boolean' };
  }
  if (args.timeoutMs !== undefined && (!Number.isInteger(args.timeoutMs) || args.timeoutMs < 1000 || args.timeoutMs > 30000)) {
    return { ok: false, error: 'timeoutMs must be an integer between 1000 and 30000' };
  }
  if (!Array.isArray(args.steps) || args.steps.length < 1 || args.steps.length > 8) {
    return { ok: false, error: 'steps must be an array of 1..8 step objects' };
  }
  for (let i = 0; i < args.steps.length; i += 1) {
    const step = args.steps[i];
    if (!step || typeof step !== 'object' || Array.isArray(step)) {
      return { ok: false, error: `steps[${i}] must be a plain object` };
    }
    for (const k of Object.keys(step)) {
      if (!BATCH_STEP_ALLOWED_KEYS.has(k)) {
        return { ok: false, error: `Unexpected argument '${k}' in steps[${i}]` };
      }
    }
    if (typeof step.op !== 'string' || !BATCH_ALLOWED_OPS.has(step.op)) {
      return { ok: false, error: `Invalid op in steps[${i}]` };
    }
    if (step.ref !== undefined && (typeof step.ref !== 'string' || step.ref.length > 160 || !SEMANTIC_REF_RE.test(step.ref))) {
      return { ok: false, error: `steps[${i}].ref must match @r<rev>:<idx>` };
    }
    if (step.button !== undefined && (typeof step.button !== 'string' || !MOUSE_BUTTONS.has(step.button))) {
      return { ok: false, error: `steps[${i}].button must be left, right, or middle` };
    }
    if (step.value !== undefined && (typeof step.value !== 'string' || step.value.length > 8192)) {
      return { ok: false, error: `steps[${i}].value must be a string up to 8192 chars` };
    }
    if (step.key !== undefined && (typeof step.key !== 'string' || !KEY_RE.test(step.key))) {
      return { ok: false, error: `Invalid key in steps[${i}]` };
    }
    if (step.text !== undefined && (typeof step.text !== 'string' || step.text.length < 1 || step.text.length > 1024)) {
      return { ok: false, error: `steps[${i}].text must be a string of 1..1024 chars` };
    }
    for (const numField of ['x', 'y', 'deltaX', 'deltaY']) {
      if (step[numField] !== undefined && (typeof step[numField] !== 'number' || !Number.isFinite(step[numField]))) {
        return { ok: false, error: `steps[${i}].${numField} must be a finite number` };
      }
    }
    if (step.ms !== undefined && (!Number.isInteger(step.ms) || step.ms < 0 || step.ms > 10000)) {
      return { ok: false, error: `steps[${i}].ms must be an integer between 0 and 10000` };
    }
    if (step.cursor !== undefined && (typeof step.cursor !== 'string' || step.cursor.length > 160 || !CURSOR_RE.test(step.cursor))) {
      return { ok: false, error: `steps[${i}].cursor must match c:<offset>:<rev>` };
    }
    if (step.maxBytes !== undefined && (!Number.isInteger(step.maxBytes) || step.maxBytes < 1024 || step.maxBytes > 49152)) {
      return { ok: false, error: `steps[${i}].maxBytes must be an integer between 1024 and 49152` };
    }

    if (step.op === 'click' && step.ref === undefined) {
      return { ok: false, error: `steps[${i}] (click) requires ref` };
    }
    if (step.op === 'fill' && (step.ref === undefined || step.value === undefined)) {
      return { ok: false, error: `steps[${i}] (fill) requires ref and value` };
    }
    if (step.op === 'key') {
      const hasKey = step.key !== undefined;
      const hasText = step.text !== undefined;
      if (hasKey === hasText) {
        return { ok: false, error: `steps[${i}] (key) requires exactly one of key or text` };
      }
    }
    if (step.op === 'wait' && step.ms === undefined) {
      return { ok: false, error: `steps[${i}] (wait) requires ms` };
    }
  }
  return { ok: true };
}

export function validateBrowserToolArgs(name, rawArgs = {}) {
  const spec = TOOL_MAP.get(name);
  if (!spec) {
    return { ok: false, error: `Unknown browser tool: ${String(name)}` };
  }
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  const allowedKeys = new Set(Object.keys(spec.inputSchema.properties));
  for (const key of Object.keys(args)) {
    if (!allowedKeys.has(key)) {
      return { ok: false, error: `Unexpected argument '${key}' for ${name}` };
    }
  }
  for (const req of spec.inputSchema.required || []) {
    if (args[req] === undefined || args[req] === null) {
      return { ok: false, error: `Missing required argument '${req}' for ${name}` };
    }
  }

  for (const idField of ['slotId', 'profileId', 'taskId', 'leaseId', 'approvalId']) {
    if (args[idField] !== undefined && (typeof args[idField] !== 'string' || !SAFE_ID_RE.test(args[idField]))) {
      return { ok: false, error: `Invalid ${idField}` };
    }
  }
  if (args.taskGen !== undefined && (!Number.isInteger(args.taskGen) || args.taskGen < 1)) {
    return { ok: false, error: 'taskGen must be a positive integer' };
  }
  if (args.slotId && (args.profileId || args.alias)) {
    return { ok: false, error: 'Specify either slotId or personal profileId/alias, not both' };
  }
  if (args.tabId !== undefined && (!Number.isInteger(args.tabId) || args.tabId < 1)) {
    return { ok: false, error: 'tabId must be a positive integer' };
  }
  if (args.url !== undefined && (typeof args.url !== 'string' || !URL_RE.test(args.url))) {
    return { ok: false, error: 'url must be an http(s) URL or about:blank' };
  }
  if (args.ref !== undefined && (typeof args.ref !== 'string' || !SEMANTIC_REF_RE.test(args.ref))) {
    return { ok: false, error: 'ref must match @r<rev>:<idx>' };
  }
  if (args.cursor !== undefined && (typeof args.cursor !== 'string' || !CURSOR_RE.test(args.cursor))) {
    return { ok: false, error: 'cursor must match c:<offset>:<rev>' };
  }
  if (args.key !== undefined && (typeof args.key !== 'string' || !KEY_RE.test(args.key))) {
    return { ok: false, error: 'Invalid key name' };
  }
  if (args.text !== undefined && (typeof args.text !== 'string' || args.text.length < 1 || args.text.length > 1024)) {
    return { ok: false, error: 'text must be a string of 1..1024 chars' };
  }
  if (name === 'browser_key') {
    const hasKey = args.key !== undefined;
    const hasText = args.text !== undefined;
    if (hasKey === hasText) {
      return { ok: false, error: 'browser_key requires exactly one of key or text' };
    }
  }
  if (args.files !== undefined) {
    if (!Array.isArray(args.files) || args.files.length < 1 || args.files.length > 20) {
      return { ok: false, error: 'files must be an array of 1..20 non-empty file paths' };
    }
    if (args.files.some((f) => typeof f !== 'string' || !f.trim() || f.length > 1024)) {
      return { ok: false, error: 'Each file path must be a non-empty string up to 1024 chars' };
    }
  }
  if (name === 'browser_tabs' && args.action === 'close' && !Number.isInteger(args.tabId)) {
    return { ok: false, error: 'tabId is required when closing a tab' };
  }
  if (name === 'browser_batch') {
    const batchCheck = validateBatchArgs(args);
    if (!batchCheck.ok) return batchCheck;
  }

  const { taskId, taskGen, leaseId, approvalId, ...operationArgs } = args;
  return {
    ok: true,
    operation: name,
    taskId,
    taskGen,
    leaseId,
    approvalId,
    arguments: operationArgs,
  };
}
