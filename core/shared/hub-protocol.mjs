/**
 * Shared L1 contract for the Private-Cloud Hub (`/memory`, `/ledger`, `/graph`).
 * Pure Node + core/shared utilities only; zero network, SQLite, or daemon imports.
 */
import crypto from 'node:crypto';
import { getSafeCid } from './cid.mjs';
import { redactSensitiveText } from './redact.mjs';
import { clampNonNegInt, sanitizeInline } from './sanitize.mjs';

export const HUB_PROTOCOL_VERSION = 1;
export const DEFAULT_HUB_PORT = 39871;
export const MAX_HUB_BODY_BYTES = 1024 * 1024;
export const MAX_INGEST_BATCH = 200;
export const MAX_EVENT_BODY_BYTES = 16384;

export const HUB_SCOPES = Object.freeze([
  'memory:write',
  'memory:read',
  'graph:read',
  'ledger:write',
  'ledger:read',
]);

const VALID_KINDS = new Set(['prompt', 'answer', 'tool_call', 'tool_result', 'system']);
const VALID_OPS = new Set(['upsert', 'tombstone']);
const VALID_PLATFORMS = new Set(['darwin', 'win32', 'linux']);
const VALID_STATUSES = new Set(['pass', 'fail', 'skipped']);
const VALID_ANCHOR_KINDS = new Set(['veto', 'dead_end', 'quant']);
const DEVICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PROJECT_ID_RE = /^[a-z0-9][a-z0-9._/-]{0,127}$/;
const EVENT_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

/**
 * Normalize a git remote URL or slug into a safe lowercase `org/repo` or `slug` identifier.
 * Rejects traversal, backslashes, and Windows drive prefixes.
 */
export function normalizeProjectId(raw) {
  if (typeof raw !== 'string') return '';
  let text = raw.trim();
  if (!text || text.includes('\\') || /^[A-Za-z]:/.test(text)) return '';

  const sshMatch = text.match(/^(?:ssh:\/\/)?[^@\s]+@[^:\s/]+[:/](.+)$/i);
  if (sshMatch) {
    text = sshMatch[1];
  } else if (/^https?:\/\//i.test(text)) {
    try {
      text = new URL(text).pathname;
    } catch {
      return '';
    }
  }

  text = text.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').toLowerCase();
  if (!text || text.includes('..') || text.includes('//') || !PROJECT_ID_RE.test(text)) {
    return '';
  }
  return text;
}

/** Validate and normalize a device identifier (or `*` when explicitly permitted). */
export function normalizeDeviceId(raw, { allowWildcard = false } = {}) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (allowWildcard && trimmed === '*') return '*';
  return DEVICE_ID_RE.test(trimmed) ? trimmed : '';
}

export function hashHubToken(token) {
  if (typeof token !== 'string' || !token) return '';
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export function verifyHubToken(presented, storedHash) {
  if (typeof presented !== 'string' || typeof storedHash !== 'string' || !presented || !storedHash) {
    return false;
  }
  const actual = Buffer.from(hashHubToken(presented), 'utf8');
  const expected = Buffer.from(storedHash.trim().toLowerCase(), 'utf8');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function truncateUtf8(str, maxBytes) {
  const buf = Buffer.from(String(str ?? ''), 'utf8');
  if (buf.length <= maxBytes) return buf.toString('utf8');
  let sliced = buf.subarray(0, maxBytes).toString('utf8');
  while (sliced.endsWith('\uFFFD')) sliced = sliced.slice(0, -1);
  return sliced;
}

function normalizeRelativeFilePath(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = sanitizeInline(redactSensitiveText(raw), 512).replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('\0') || cleaned.includes('..') || /^[A-Za-z]:/.test(cleaned)) return '';
  return cleaned;
}

function normalizeEvent(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'invalid_event' };
  const eventId = typeof raw.eventId === 'string' ? raw.eventId.trim() : '';
  if (!EVENT_ID_RE.test(eventId)) return { ok: false, error: 'invalid_event_id' };

  const conversationId = getSafeCid(raw.conversationId);
  if (!conversationId) return { ok: false, error: 'invalid_conversation_id' };

  if (!Number.isInteger(raw.step) || raw.step < 0) return { ok: false, error: 'invalid_step' };
  const kind = typeof raw.kind === 'string' ? raw.kind.trim() : '';
  if (!VALID_KINDS.has(kind)) return { ok: false, error: 'invalid_kind' };

  const operation = typeof raw.operation === 'string' ? raw.operation.trim() : 'upsert';
  if (!VALID_OPS.has(operation)) return { ok: false, error: 'invalid_operation' };

  if (!Number.isInteger(raw.sourceSeq) || raw.sourceSeq < 0) return { ok: false, error: 'invalid_source_seq' };
  const ts = Number.isInteger(raw.ts) && raw.ts > 0 ? raw.ts : Date.now();

  const body = operation === 'tombstone'
    ? ''
    : truncateUtf8(redactSensitiveText(typeof raw.body === 'string' ? raw.body : ''), MAX_EVENT_BODY_BYTES);
  const title = raw.title ? sanitizeInline(redactSensitiveText(raw.title), 300) : '';
  const parentCid = raw.parentCid ? getSafeCid(raw.parentCid) : '';

  const files = [];
  if (Array.isArray(raw.files)) {
    for (const f of raw.files.slice(0, 64)) {
      const clean = normalizeRelativeFilePath(f);
      if (clean) files.push(clean);
    }
  }

  return {
    ok: true,
    value: {
      eventId,
      conversationId,
      step: raw.step,
      kind,
      operation,
      sourceSeq: raw.sourceSeq,
      ts,
      body,
      title,
      parentCid,
      files,
    },
  };
}

export function validateHistoryIngestBatch(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'invalid_payload' };
  }
  const deviceId = normalizeDeviceId(payload.deviceId);
  if (!deviceId) return { ok: false, error: 'invalid_device_id' };
  const projectId = normalizeProjectId(payload.projectId);
  if (!projectId) return { ok: false, error: 'invalid_project_id' };
  if (!Array.isArray(payload.events) || payload.events.length === 0 || payload.events.length > MAX_INGEST_BATCH) {
    return { ok: false, error: 'invalid_events_batch' };
  }

  const events = [];
  for (const item of payload.events) {
    const res = normalizeEvent(item);
    if (!res.ok) return res;
    events.push(res.value);
  }
  return {
    ok: true,
    value: {
      deviceId,
      projectId,
      deviceLabel: payload.deviceLabel ? sanitizeInline(payload.deviceLabel, 64) : '',
      deviceOs: payload.deviceOs ? sanitizeInline(payload.deviceOs, 32) : '',
      events,
    },
  };
}

export function validateHistorySearchParams(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'invalid_payload' };
  }
  const projectId = normalizeProjectId(payload.projectId);
  if (!projectId) return { ok: false, error: 'invalid_project_id' };
  const rawDev = payload.deviceId == null ? '' : String(payload.deviceId).trim();
  const deviceId = rawDev ? normalizeDeviceId(rawDev) : '';
  if (rawDev && !deviceId) return { ok: false, error: 'invalid_device_id' };
  const kind = payload.kind !== undefined ? String(payload.kind).trim() : '';
  if (kind && !VALID_KINDS.has(kind)) return { ok: false, error: 'invalid_kind' };

  const query = typeof payload.query === 'string' ? sanitizeInline(payload.query, 512) : '';
  const limit = Math.min(50, Math.max(1, clampNonNegInt(payload.limit ?? 10) || 10));
  const offset = Math.min(500, clampNonNegInt(payload.offset ?? 0));
  const recencyDecay = payload.recencyDecay !== false;

  return { ok: true, value: { projectId, deviceId, kind, query, limit, offset, recencyDecay } };
}

export function validateHistoryReadParams(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'invalid_payload' };
  }
  const projectId = normalizeProjectId(payload.projectId);
  if (!projectId) return { ok: false, error: 'invalid_project_id' };
  const conversationId = getSafeCid(payload.conversationId);
  if (!conversationId) return { ok: false, error: 'invalid_conversation_id' };
  const rawDev = payload.deviceId == null ? '' : String(payload.deviceId).trim();
  const deviceId = rawDev ? normalizeDeviceId(rawDev) : '';
  if (rawDev && !deviceId) return { ok: false, error: 'invalid_device_id' };
  const step = payload.step === undefined ? undefined : clampNonNegInt(payload.step);
  const limit = Math.min(100, Math.max(1, clampNonNegInt(payload.limit ?? 20) || 20));
  return { ok: true, value: { projectId, conversationId, deviceId, step, limit } };
}

export function validateAnchorHandoffPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'invalid_payload' };
  }
  const projectId = normalizeProjectId(payload.projectId);
  if (!projectId) return { ok: false, error: 'invalid_project_id' };
  const conversationId = getSafeCid(payload.conversationId);
  if (!conversationId) return { ok: false, error: 'invalid_conversation_id' };
  const toDeviceId = normalizeDeviceId(payload.toDeviceId);
  if (!toDeviceId) return { ok: false, error: 'invalid_device_id' };
  if (!Number.isInteger(payload.expectedRevision) || payload.expectedRevision < 0) {
    return { ok: false, error: 'invalid_expected_revision' };
  }
  if (!Array.isArray(payload.anchors) || payload.anchors.length > 12) {
    return { ok: false, error: 'invalid_anchors' };
  }
  const anchors = [];
  for (const a of payload.anchors) {
    if (!a || typeof a !== 'object' || Array.isArray(a)) return { ok: false, error: 'invalid_anchor_item' };
    const kind = typeof a.kind === 'string' ? a.kind.trim() : '';
    const text = sanitizeInline(redactSensitiveText(a.text), 600);
    if (!VALID_ANCHOR_KINDS.has(kind) || !text) return { ok: false, error: 'invalid_anchor_item' };
    const when = a.when ? sanitizeInline(redactSensitiveText(a.when), 300) : '';
    anchors.push(when ? { kind, text, when } : { kind, text });
  }
  return {
    ok: true,
    value: { projectId, conversationId, toDeviceId, expectedRevision: payload.expectedRevision, anchors },
  };
}

export function validateLedgerRecord(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'invalid_payload' };
  }
  const projectId = normalizeProjectId(payload.projectId);
  if (!projectId) return { ok: false, error: 'invalid_project_id' };
  const commitSha = typeof payload.commitSha === 'string' ? payload.commitSha.trim().toLowerCase() : '';
  if (!COMMIT_SHA_RE.test(commitSha)) return { ok: false, error: 'invalid_commit_sha' };
  const platform = typeof payload.platform === 'string' ? payload.platform.trim().toLowerCase() : '';
  if (!VALID_PLATFORMS.has(platform)) return { ok: false, error: 'invalid_platform' };
  const deviceId = normalizeDeviceId(payload.deviceId);
  if (!deviceId) return { ok: false, error: 'invalid_device_id' };
  const command = sanitizeInline(redactSensitiveText(payload.command), 400);
  if (!command) return { ok: false, error: 'invalid_command' };
  const status = typeof payload.status === 'string' ? payload.status.trim().toLowerCase() : '';
  if (!VALID_STATUSES.has(status)) return { ok: false, error: 'invalid_status' };

  return {
    ok: true,
    value: {
      projectId,
      commitSha,
      branch: payload.branch ? sanitizeInline(payload.branch, 128) : '',
      platform,
      deviceId,
      hostVersion: payload.hostVersion ? sanitizeInline(payload.hostVersion, 64) : '',
      diffHash: payload.diffHash ? sanitizeInline(payload.diffHash, 64) : '',
      command,
      status,
      summary: payload.summary ? sanitizeInline(redactSensitiveText(payload.summary), 500) : '',
      artifactRef: payload.artifactRef ? sanitizeInline(redactSensitiveText(payload.artifactRef), 400) : '',
      ts: Number.isInteger(payload.ts) && payload.ts > 0 ? payload.ts : Date.now(),
    },
  };
}

export function validateLedgerQuery(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'invalid_payload' };
  }
  const projectId = normalizeProjectId(payload.projectId);
  if (!projectId) return { ok: false, error: 'invalid_project_id' };
  const commitSha = payload.commitSha ? String(payload.commitSha).trim().toLowerCase() : '';
  if (commitSha && !COMMIT_SHA_RE.test(commitSha)) return { ok: false, error: 'invalid_commit_sha' };
  const platform = payload.platform ? String(payload.platform).trim().toLowerCase() : '';
  if (platform && !VALID_PLATFORMS.has(platform)) return { ok: false, error: 'invalid_platform' };
  const limit = Math.min(100, Math.max(1, clampNonNegInt(payload.limit ?? 20) || 20));
  return { ok: true, value: { projectId, commitSha, platform, limit } };
}

export function validateGraphQueryParams(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'invalid_payload' };
  }
  const repoId = normalizeProjectId(payload.repoId);
  if (!repoId) return { ok: false, error: 'invalid_repo_id' };
  const mode = payload.mode === 'impact' ? 'impact' : payload.mode === 'explore' || payload.mode === undefined ? 'explore' : '';
  if (!mode) return { ok: false, error: 'invalid_graph_mode' };

  const query = typeof payload.query === 'string' ? sanitizeInline(payload.query, 400) : '';
  const symbol = typeof payload.symbol === 'string' ? sanitizeInline(payload.symbol, 200) : '';
  if (mode === 'explore' && !query) return { ok: false, error: 'missing_query' };
  if (mode === 'impact' && !symbol) return { ok: false, error: 'missing_symbol' };

  const maxFiles = Math.min(12, Math.max(1, clampNonNegInt(payload.maxFiles ?? 6) || 6));
  const localHeadCommit = payload.localHeadCommit ? String(payload.localHeadCommit).trim().toLowerCase() : '';
  if (localHeadCommit && !COMMIT_SHA_RE.test(localHeadCommit)) return { ok: false, error: 'invalid_commit_sha' };

  const localDirtyFiles = [];
  if (Array.isArray(payload.localDirtyFiles)) {
    for (const f of payload.localDirtyFiles.slice(0, 200)) {
      const clean = normalizeRelativeFilePath(f);
      if (clean) localDirtyFiles.push(clean);
    }
  }
  return {
    ok: true,
    value: { repoId, mode, query, symbol, maxFiles, localHeadCommit, localDirtyFiles },
  };
}
