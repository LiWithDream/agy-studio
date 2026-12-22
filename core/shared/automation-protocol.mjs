/**
 * Shared L1 Automation Protocol (`automation/1`) constants, budgets,
 * canonical hashing, and envelope validation. Pure Node built-ins only.
 */
import crypto from 'node:crypto';

export const AUTOMATION_PROTOCOL_VERSION = 'automation/1';

export const MAX_CONTROL_BYTES = 16 * 1024;
export const MAX_OBSERVATION_PAGE_BYTES = 48 * 1024;
export const MAX_DATA_ENVELOPE_BYTES = 192 * 1024;
export const MAX_PREVIEW_IMAGE_BYTES = 128 * 1024;
export const MAX_AUTOMATION_IPC_LINE_BYTES = 256 * 1024;

export const TASK_STATES = Object.freeze({
  IDLE: 'IDLE',
  ACTIVE: 'ACTIVE',
  AWAITING_APPROVAL: 'AWAITING_APPROVAL',
  PAUSED_TAKEOVER: 'PAUSED_TAKEOVER',
  COMPLETED: 'COMPLETED',
  REVOKED: 'REVOKED',
});

export const APPROVAL_CLASSES = Object.freeze({
  GREEN: 'GREEN',
  AMBER_ROUTINE: 'AMBER_ROUTINE',
  AMBER_CONSEQUENTIAL: 'AMBER_CONSEQUENTIAL',
  RED: 'RED',
});

export const TASK_IDLE_TTL_MS = 15 * 60_000;
export const TASK_ABS_TTL_MS = 60 * 60_000;
export const APPROVAL_TTL_MS = 60_000;

export const CAPABILITY_KEYS = Object.freeze([
  'semanticSnapshot',
  'fullAX',
  'trustedInput',
  'backgroundInput',
  'backgroundCapture',
  'fileAssignment',
  'console',
  'network',
  'foregroundRequired',
]);

export const RESULT_OUTCOMES = Object.freeze({
  VERIFIED: 'verified',
  REFUSED: 'refused',
  APPROVAL_REQUIRED: 'approval_required',
  TAKEOVER_REQUIRED: 'takeover_required',
  STALE: 'stale',
  OUTCOME_UNKNOWN: 'outcome_unknown',
  REVOKED: 'revoked',
});

export const ERROR_CODES = Object.freeze({
  EXTENSION_NOT_INSTALLED: 'extension_not_installed',
  HOST_MISSING: 'host_missing',
  PAIRING_REQUIRED: 'pairing_required',
  PROFILE_OFFLINE: 'profile_offline',
  POLICY_BLOCKED: 'policy_blocked',
  REQUIRES_FOREGROUND: 'requires_foreground',
  TARGET_STALE: 'target_stale',
  TARGET_OBSCURED: 'target_obscured',
  TARGET_SUSPENDED: 'target_suspended',
  OUTCOME_UNKNOWN: 'outcome_unknown',
  PROXY_UNAVAILABLE: 'proxy_unavailable',
  ELEVATION_REFUSED: 'elevation_refused',
  USER_TAKEOVER_PAUSED: 'user_takeover_paused',
  CAPABILITY_UNAVAILABLE: 'capability_unavailable',
  PAYLOAD_TOO_LARGE: 'payload_too_large',
});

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

export const COMPUTER_TOOL_NAMES = Object.freeze([
  'computer_apps',
  'computer_windows',
  'computer_observe',
  'computer_click',
  'computer_type',
  'computer_key',
  'computer_scroll',
  'computer_drag',
  'computer_menu',
  'computer_wait',
  'computer_release',
]);

export const ENVELOPE_TYPES = Object.freeze([
  'hello',
  'welcome',
  'request',
  'result',
  'event',
  'cancel',
  'revoke',
]);

const ENVELOPE_TYPE_SET = new Set(ENVELOPE_TYPES);

/** RE2-safe identifier pattern (no lookarounds or backreferences). */
export const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export function isSafeAutomationId(value) {
  return typeof value === 'string' && SAFE_ID_RE.test(value);
}

function normalizeForCanonical(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(normalizeForCanonical);
  const keys = Object.keys(value).sort();
  const out = {};
  for (const k of keys) {
    const v = value[k];
    if (v !== undefined) out[k] = normalizeForCanonical(v);
  }
  return out;
}

export function canonicalStringify(value) {
  return JSON.stringify(normalizeForCanonical(value ?? null));
}

export function computePayloadHash(value) {
  return crypto.createHash('sha256').update(canonicalStringify(value), 'utf8').digest('hex');
}

export function computeApprovalDigest({
  brokerEpoch = '',
  taskId = '',
  taskGen = 0,
  action = '',
  arguments: args = {},
  target = {},
  docRev = '',
  policyRev = '',
} = {}) {
  return computePayloadHash({
    brokerEpoch: String(brokerEpoch || ''),
    taskId: String(taskId || ''),
    taskGen: Number(taskGen) || 0,
    action: String(action || ''),
    arguments: args ?? {},
    target: target ?? {},
    docRev: String(docRev || ''),
    policyRev: String(policyRev || ''),
  });
}

export function measureUtf8Bytes(value) {
  const str = typeof value === 'string' ? value : JSON.stringify(value ?? null);
  return Buffer.byteLength(str, 'utf8');
}

export function normalizeCapabilities(raw = {}) {
  const out = {};
  for (const key of CAPABILITY_KEYS) {
    out[key] = Boolean(raw && typeof raw === 'object' && raw[key]);
  }
  return out;
}

export function validateAutomationEnvelope(envelope, { maxBytes } = {}) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return { ok: false, code: 'invalid_envelope', message: 'Envelope must be an object' };
  }
  const type = envelope.type;
  if (!ENVELOPE_TYPE_SET.has(type)) {
    return { ok: false, code: 'invalid_envelope_type', message: `Unsupported envelope type: ${String(type)}` };
  }
  if (envelope.version !== undefined && envelope.version !== AUTOMATION_PROTOCOL_VERSION) {
    return { ok: false, code: 'unsupported_version', message: `Unsupported version: ${String(envelope.version)}` };
  }
  const effectiveMax = Number.isFinite(maxBytes)
    ? maxBytes
    : (type === 'request' || type === 'cancel' || type === 'revoke' || type === 'hello'
      ? MAX_CONTROL_BYTES
      : MAX_DATA_ENVELOPE_BYTES);
  const bytes = measureUtf8Bytes(envelope);
  if (bytes > effectiveMax) {
    return {
      ok: false,
      code: ERROR_CODES.PAYLOAD_TOO_LARGE,
      message: `Envelope (${bytes} bytes) exceeds budget (${effectiveMax} bytes)`,
      bytes,
      maxBytes: effectiveMax,
    };
  }
  if (type === 'request') {
    if (!isSafeAutomationId(envelope.requestId)) {
      return { ok: false, code: 'invalid_request_id', message: 'requestId must match SAFE_ID_RE' };
    }
    if (typeof envelope.operation !== 'string' || !envelope.operation.trim()) {
      return { ok: false, code: 'invalid_operation', message: 'operation is required' };
    }
    if (envelope.taskId !== undefined && envelope.taskId !== null && !isSafeAutomationId(envelope.taskId)) {
      return { ok: false, code: 'invalid_task_id', message: 'taskId must match SAFE_ID_RE' };
    }
    if (envelope.approvalId !== undefined && envelope.approvalId !== null && !isSafeAutomationId(envelope.approvalId)) {
      return { ok: false, code: 'invalid_approval_id', message: 'approvalId must match SAFE_ID_RE' };
    }
    if (envelope.timeoutMs !== undefined && (!Number.isFinite(envelope.timeoutMs) || envelope.timeoutMs <= 0)) {
      return { ok: false, code: 'invalid_timeout', message: 'timeoutMs must be positive finite number' };
    }
  }
  return { ok: true, bytes };
}
