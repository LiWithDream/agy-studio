/**
 * Private-Cloud Hub client: config persistence, bounded offline outbox, and HTTP transport.
 */
import os from 'node:os';
import path from 'node:path';
import { readJsonSafe, withFileLock, writeJsonAtomic } from '../../shared/fs-atomic.mjs';
import {
  MAX_INGEST_BATCH, normalizeDeviceId, normalizeProjectId,
  validateAnchorHandoffPayload, validateGraphQueryParams, validateHistoryIngestBatch,
  validateHistoryReadParams, validateHistorySearchParams, validateLedgerQuery, validateLedgerRecord,
} from '../../shared/hub-protocol.mjs';
import { redactSensitiveText } from '../../shared/redact.mjs';
import { STATE_DIR } from '../../shared/state-paths.mjs';

const CONFIG_FILE = 'hub-client.json';
const OUTBOX_FILE = 'hub-outbox.json';
const DEFAULT_TIMEOUT_MS = 4000;
const MAX_OUTBOX_EVENTS = 2000;
const MAX_BATCH_PAYLOAD_BYTES = 700 * 1024;
const SAFE_CID_RE = /^[A-Za-z0-9_-]{4,128}$/;
const PRIVATE_FILE_OPTS = Object.freeze({ mode: 0o600, dirMode: 0o700, enforceMode: true });

const resolveStateDir = (dir = STATE_DIR) => (typeof dir === 'string' ? dir.trim() : '') || STATE_DIR;
const redactError = (msg, fallback = 'hub_error') =>
  (redactSensitiveText(typeof msg === 'string' ? msg : '').replace(/[\r\n]+/g, ' ').trim() || fallback).slice(0, 400);

function normalizeBaseUrl(raw) {
  if (raw == null || raw === '') return { ok: true, value: '' };
  if (typeof raw !== 'string' || /[\r\n"'\u0000-\u001f\u007f]/.test(raw)) return { ok: false, error: 'invalid_base_url' };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: '' };
  if (/[\s"'\\]/.test(trimmed)) return { ok: false, error: 'invalid_base_url' };
  try {
    const u = new URL(trimmed);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname || u.username || u.password || u.search || u.hash) {
      return { ok: false, error: 'invalid_base_url' };
    }
    return { ok: true, value: `${u.origin}${u.pathname.replace(/\/+$/, '')}` };
  } catch { return { ok: false, error: 'invalid_base_url' }; }
}

function normalizeToken(raw) {
  if (raw == null || raw === '') return { ok: true, value: '' };
  if (typeof raw !== 'string') return { ok: false, error: 'invalid_token' };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: '' };
  return /[\s\u0000-\u001f\u007f]/.test(trimmed) || trimmed.length > 4096
    ? { ok: false, error: 'invalid_token' }
    : { ok: true, value: trimmed };
}

function normalizeTimeoutMs(raw, fallback = DEFAULT_TIMEOUT_MS) {
  if (raw == null || raw === '') return { ok: true, value: fallback };
  const n = Number(raw);
  return Number.isFinite(n) && n > 0
    ? { ok: true, value: Math.min(120_000, Math.max(10, Math.floor(n))) }
    : { ok: false, error: 'invalid_timeout_ms' };
}

function resolveDefaultDeviceId() {
  const host = String(os.hostname() || '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+|[-_.]+$/g, '').slice(0, 64);
  return normalizeDeviceId(host) || 'local-device';
}

function normalizeConfigDoc(raw, { strict = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return strict ? { ok: false, error: 'invalid_config' }
      : { ok: true, value: { baseUrl: '', deviceId: '', token: '', enabled: false, timeoutMs: DEFAULT_TIMEOUT_MS } };
  }
  const urlRes = normalizeBaseUrl(raw.baseUrl);
  if (!urlRes.ok && strict) return urlRes;
  const rawDev = raw.deviceId == null ? '' : String(raw.deviceId).trim();
  const deviceId = rawDev ? normalizeDeviceId(rawDev) : '';
  if (rawDev && !deviceId && strict) return { ok: false, error: 'invalid_device_id' };
  const tokenRes = normalizeToken(raw.token);
  if (!tokenRes.ok && strict) return tokenRes;
  const timeoutRes = normalizeTimeoutMs(raw.timeoutMs);
  if (!timeoutRes.ok && strict) return timeoutRes;
  const baseUrl = urlRes.ok ? urlRes.value : '';
  const token = tokenRes.ok ? tokenRes.value : '';
  const timeoutMs = timeoutRes.ok ? timeoutRes.value : DEFAULT_TIMEOUT_MS;
  const enabled = raw.enabled == null ? Boolean(baseUrl && token) : Boolean(raw.enabled);
  return { ok: true, value: { baseUrl, deviceId, token, enabled, timeoutMs } };
}

export function loadHubClientConfig({ stateDir = STATE_DIR } = {}) {
  return normalizeConfigDoc(readJsonSafe(path.join(resolveStateDir(stateDir), CONFIG_FILE), null)).value;
}

export function saveHubClientConfig(config, { stateDir = STATE_DIR } = {}) {
  const normalized = normalizeConfigDoc(config, { strict: true });
  if (!normalized.ok) return normalized;
  const filePath = path.join(resolveStateDir(stateDir), CONFIG_FILE);
  writeJsonAtomic(filePath, normalized.value, PRIVATE_FILE_OPTS);
  return { ok: true, config: normalized.value, path: filePath };
}

function normalizeOutboxDoc(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const entries = (Array.isArray(src.entries) ? src.entries : []).flatMap((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const projectId = normalizeProjectId(item.projectId);
    const events = Array.isArray(item.events) ? item.events.filter((ev) => ev && typeof ev === 'object' && !Array.isArray(ev)) : [];
    if (!projectId || events.length === 0) return [];
    return [{
      projectId,
      deviceId: normalizeDeviceId(item.deviceId) || '',
      deviceLabel: typeof item.deviceLabel === 'string' ? item.deviceLabel : '',
      deviceOs: typeof item.deviceOs === 'string' ? item.deviceOs : '',
      enqueuedAt: Number.isInteger(item.enqueuedAt) && item.enqueuedAt > 0 ? item.enqueuedAt : Date.now(),
      events,
    }];
  });
  const droppedCount = Number.isInteger(src.droppedCount) && src.droppedCount >= 0 ? src.droppedCount : 0;
  const lastError = src.lastError && typeof src.lastError === 'object' && !Array.isArray(src.lastError) ? src.lastError : null;
  return { schema: 1, droppedCount, lastError, entries };
}

const countOutboxEvents = (outbox) => outbox.entries.reduce((sum, e) => sum + e.events.length, 0);
const readOutbox = (outboxPath) => normalizeOutboxDoc(readJsonSafe(outboxPath, null));
const eventMatchKey = (ev) => `${ev?.conversationId || ''}\0${ev?.eventId || ''}\0${ev?.sourceSeq ?? ''}`;

function withOutboxMutation(outboxPath, mutator) {
  return withFileLock(outboxPath, () => {
    const outbox = readOutbox(outboxPath);
    const value = mutator(outbox);
    writeJsonAtomic(outboxPath, outbox, PRIVATE_FILE_OPTS);
    return value;
  });
}

function consumeOutboxEvents(outboxPath, deviceId, projectId, sentEvents, lastError) {
  const counts = new Map();
  for (const ev of sentEvents) counts.set(eventMatchKey(ev), (counts.get(eventMatchKey(ev)) || 0) + 1);
  const locked = withOutboxMutation(outboxPath, (outbox) => {
    outbox.entries = outbox.entries.flatMap((entry) => {
      if (entry.projectId !== projectId || (entry.deviceId || '') !== (deviceId || '')) return [entry];
      const kept = entry.events.filter((ev) => {
        const key = eventMatchKey(ev);
        const left = counts.get(key) || 0;
        if (left > 0) { counts.set(key, left - 1); return false; }
        return true;
      });
      return kept.length > 0 ? [{ ...entry, events: kept }] : [];
    });
    if (lastError !== undefined) outbox.lastError = lastError;
    return countOutboxEvents(outbox);
  });
  return locked.ok ? locked.value : -1;
}

function buildOutboxBatches(outbox, fallbackDeviceId, maxBatchBytes = MAX_BATCH_PAYLOAD_BYTES) {
  const groups = new Map();
  for (const entry of outbox.entries) {
    const entryDev = entry.deviceId || '';
    const key = `${entryDev}\0${entry.projectId}`;
    const g = groups.get(key) || {
      projectId: entry.projectId,
      deviceId: entryDev || fallbackDeviceId,
      rawDeviceId: entryDev,
      deviceLabel: '',
      deviceOs: '',
      events: [],
    };
    if (entry.deviceLabel) g.deviceLabel = entry.deviceLabel;
    if (entry.deviceOs) g.deviceOs = entry.deviceOs;
    g.events.push(...entry.events);
    groups.set(key, g);
  }
  const batches = [];
  for (const g of groups.values()) {
    const osName = g.deviceOs || process.platform;
    let chunk = [];
    let chunkBytes = Buffer.byteLength(JSON.stringify({ projectId: g.projectId, deviceId: g.deviceId, deviceLabel: g.deviceLabel, deviceOs: osName, events: [] }), 'utf8');
    const pushChunk = () => {
      if (chunk.length > 0) {
        batches.push({ projectId: g.projectId, deviceId: g.deviceId, rawDeviceId: g.rawDeviceId, deviceLabel: g.deviceLabel, deviceOs: osName, events: chunk });
        chunk = [];
        chunkBytes = Buffer.byteLength(JSON.stringify({ projectId: g.projectId, deviceId: g.deviceId, deviceLabel: g.deviceLabel, deviceOs: osName, events: [] }), 'utf8');
      }
    };
    for (const ev of g.events) {
      const evBytes = Buffer.byteLength(JSON.stringify(ev), 'utf8') + 2;
      if (chunk.length > 0 && (chunk.length >= MAX_INGEST_BATCH || chunkBytes + evBytes > maxBatchBytes)) {
        pushChunk();
      }
      chunk.push(ev);
      chunkBytes += evBytes;
    }
    pushChunk();
  }
  return batches;
}

async function readResponseBody(res) {
  if (!res) return null;
  if (typeof res.text === 'function') {
    try {
      const raw = await res.text();
      if (!raw) return null;
      try { return JSON.parse(raw); } catch { return { message: raw }; }
    } catch { return null; }
  }
  if (typeof res.json === 'function') { try { return await res.json(); } catch { return null; } }
  return null;
}

export function createHubClient(options = {}) {
  const stateDir = resolveStateDir(options.stateDir);
  const outboxPath = path.join(stateDir, OUTBOX_FILE);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  let activeFlush = null;

  function resolveSettings() {
    const hasUrl = options.baseUrl !== undefined;
    const hasToken = options.token !== undefined;
    const hasDev = options.deviceId !== undefined;
    const hasTimeout = options.timeoutMs !== undefined;
    const stored = (!hasUrl || !hasToken || !hasDev || !hasTimeout) ? loadHubClientConfig({ stateDir }) : null;

    const urlRes = normalizeBaseUrl(hasUrl ? options.baseUrl : stored.baseUrl);
    const sameTargetUrl = !hasUrl || !stored?.baseUrl || (urlRes.ok && urlRes.value === normalizeBaseUrl(stored.baseUrl).value);
    const tokenRes = normalizeToken(hasToken ? options.token : (sameTargetUrl ? stored.token : ''));
    const timeoutRes = normalizeTimeoutMs(hasTimeout ? options.timeoutMs : stored.timeoutMs);
    const rawDev = hasDev ? options.deviceId : stored.deviceId;
    const baseUrl = urlRes.ok ? urlRes.value : '';
    const token = tokenRes.ok ? tokenRes.value : '';
    const timeoutMs = timeoutRes.ok ? timeoutRes.value : DEFAULT_TIMEOUT_MS;
    const configuredDeviceId = normalizeDeviceId(rawDev);
    const deviceId = hasDev ? configuredDeviceId : (configuredDeviceId || resolveDefaultDeviceId());
    const enabled = (hasUrl && hasToken) ? true : (sameTargetUrl ? Boolean(stored?.enabled) : Boolean(baseUrl && token));
    return { baseUrl, token, deviceId, hasConfiguredDeviceId: Boolean(configuredDeviceId), timeoutMs, hasExplicitTimeout: hasTimeout, configured: Boolean(enabled && baseUrl && token) };
  }

  async function requestJson(method, endpoint, body, reqOpts = {}) {
    const { baseUrl, token, timeoutMs, hasExplicitTimeout, configured } = resolveSettings();
    if (!configured) return { ok: false, offline: true, error: 'hub_not_configured' };
    if (typeof fetchImpl !== 'function') return { ok: false, offline: true, error: 'hub_unreachable' };

    const effectiveTimeoutMs = hasExplicitTimeout ? timeoutMs : Math.max(timeoutMs, Number(reqOpts?.minTimeoutMs) || 0);
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
    const init = { method, headers, signal: AbortSignal.timeout(effectiveTimeoutMs) };
    if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }

    let onAbort, timer;
    const abortPromise = new Promise((resolve) => {
      onAbort = () => resolve({ ok: false, offline: true, error: 'hub_unreachable' });
      if (init.signal.aborted) { onAbort(); return; }
      init.signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(onAbort, effectiveTimeoutMs);
    });

    try {
      const res = await Promise.race([fetchImpl(`${baseUrl}${endpoint}`, init), abortPromise]);
      if (res && res.ok === false && res.offline === true && res.status === undefined) return res;
      const status = typeof res?.status === 'number' ? res.status : (typeof res?.ok === 'boolean' ? (res.ok ? 200 : 500) : null);
      if (status === null) return { ok: false, offline: true, error: 'hub_unreachable' };

      const data = await readResponseBody(res);
      const base = data && typeof data === 'object' && !Array.isArray(data) ? data : null;
      if (status >= 200 && status < 300) return base ? ('ok' in base ? base : { ok: true, ...base }) : (data == null ? { ok: true } : { ok: true, data });
      if (status === 409) {
        return { ...(base || {}), ok: false, status: 409, conflict: true, error: redactError(base?.error || base?.message, 'revision_conflict'), current: base?.current ?? null };
      }
      return { ok: false, offline: status >= 500, status, error: redactError(base?.error || base?.message, `http_${status}`) };
    } catch { return { ok: false, offline: true, error: 'hub_unreachable' }; }
    finally { clearTimeout(timer); init.signal.removeEventListener('abort', onAbort); }
  }

  const remainingCount = () => countOutboxEvents(readOutbox(outboxPath));
  const validatedPost = (validator, endpoint, payload, reqOpts) => {
    const checked = validator(payload);
    return checked.ok ? requestJson('POST', endpoint, checked.value, reqOpts) : Promise.resolve(checked);
  };

  function enqueueHistoryEvents(projectId, events, meta = {}) {
    const m = meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : {};
    const checked = validateHistoryIngestBatch({ deviceId: resolveSettings().deviceId, projectId, deviceLabel: m.deviceLabel ?? '', deviceOs: m.deviceOs ?? process.platform, events });
    if (!checked.ok) return checked;
    const saved = withOutboxMutation(outboxPath, (outbox) => {
      outbox.entries.push({ ...checked.value, enqueuedAt: Date.now() });
      let total = countOutboxEvents(outbox);
      while (total > MAX_OUTBOX_EVENTS && outbox.entries.length > 0) {
        const drop = Math.min(outbox.entries[0].events.length, total - MAX_OUTBOX_EVENTS);
        outbox.entries[0].events.splice(0, drop);
        if (outbox.entries[0].events.length === 0) outbox.entries.shift();
        outbox.droppedCount += drop;
        total -= drop;
      }
      return { totalQueued: total, droppedCount: outbox.droppedCount };
    });
    return saved.ok ? { ok: true, queued: checked.value.events.length, ...saved.value } : { ok: false, error: saved.error };
  }

  function getOutboxStats() {
    const outbox = readOutbox(outboxPath);
    const projects = {};
    for (const e of outbox.entries) projects[e.projectId] = (projects[e.projectId] || 0) + e.events.length;
    return { ok: true, totalQueued: countOutboxEvents(outbox), entryCount: outbox.entries.length, droppedCount: outbox.droppedCount, maxEvents: MAX_OUTBOX_EVENTS, projects, lastError: outbox.lastError };
  }

  async function doFlushOutbox() {
    const initial = readOutbox(outboxPath);
    const totalInitial = countOutboxEvents(initial);
    if (totalInitial === 0) return { ok: true, flushed: 0, remaining: 0 };
    const { configured, deviceId, hasConfiguredDeviceId } = resolveSettings();
    if (!configured) return { ok: false, offline: true, flushed: 0, remaining: totalInitial, error: 'hub_not_configured' };

    let flushed = 0, rejected = 0, mismatchSkipped = 0;
    const errors = [];
    const dropRejected = (batch, status, error) => {
      const errInfo = { projectId: batch.projectId, deviceId: batch.deviceId, status, count: batch.events.length, error, at: Date.now() };
      errors.push(errInfo);
      rejected += batch.events.length;
      consumeOutboxEvents(outboxPath, batch.rawDeviceId, batch.projectId, batch.events, errInfo);
    };

    const maxBatchBytes = Number.isFinite(options.maxBatchBytes) ? Math.max(512, Math.floor(options.maxBatchBytes)) : MAX_BATCH_PAYLOAD_BYTES;
    const queue = buildOutboxBatches(initial, deviceId, maxBatchBytes);
    while (queue.length > 0) {
      const batch = queue.shift();
      if (hasConfiguredDeviceId && batch.rawDeviceId && batch.rawDeviceId !== deviceId) {
        mismatchSkipped += batch.events.length;
        continue;
      }
      const checked = validateHistoryIngestBatch(batch);
      if (!checked.ok) { dropRejected(batch, 400, checked.error); continue; }
      const res = await requestJson('POST', '/memory/ingest', checked.value);
      if (res.ok) {
        flushed += checked.value.events.length;
        consumeOutboxEvents(outboxPath, batch.rawDeviceId, checked.value.projectId, batch.events, errors.length ? errors.at(-1) : null);
        continue;
      }
      if (res.offline) return { ok: false, offline: true, flushed, remaining: remainingCount(), error: res.error || 'hub_unreachable' };
      const status = res.status || 400;
      if (status === 413 && batch.events.length > 1) {
        const mid = Math.ceil(batch.events.length / 2);
        queue.unshift(
          { ...batch, events: batch.events.slice(0, mid) },
          { ...batch, events: batch.events.slice(mid) }
        );
        continue;
      }
      const errText = res.error || `http_${status}`;
      if (status === 401 || status === 403 || status === 429) {
        withOutboxMutation(outboxPath, (outbox) => { outbox.lastError = { projectId: batch.projectId, deviceId: batch.deviceId, status, count: batch.events.length, error: errText, at: Date.now() }; });
        return { ok: false, offline: false, status, flushed, remaining: remainingCount(), error: errText };
      }
      dropRejected(batch, status, errText);
    }
    const remaining = remainingCount();
    if (mismatchSkipped > 0 && errors.length === 0) {
      return { ok: true, flushed, remaining, mismatchSkipped };
    }
    return errors.length > 0
      ? { ok: false, offline: false, status: errors[0].status, flushed, rejected, mismatchSkipped, remaining, error: errors[0].error, errors }
      : { ok: true, flushed, remaining };
  }

  return {
    health: () => requestJson('GET', '/health'),
    enqueueHistoryEvents,
    getOutboxStats,
    flushOutbox: () => (activeFlush ??= doFlushOutbox().finally(() => { activeFlush = null; })),
    searchHistory: (params) => validatedPost(validateHistorySearchParams, '/memory/search', params),
    readHistory: (params) => validatedPost(validateHistoryReadParams, '/memory/read', params),
    getAnchorLease: async (params) => {
      if (!params || typeof params !== 'object' || Array.isArray(params)) return { ok: false, error: 'invalid_payload' };
      const projectId = normalizeProjectId(params.projectId);
      if (!projectId) return { ok: false, error: 'invalid_project_id' };
      const conversationId = typeof params.conversationId === 'string' ? params.conversationId.trim() : '';
      return SAFE_CID_RE.test(conversationId) ? requestJson('POST', '/memory/anchors/get', { projectId, conversationId }) : { ok: false, error: 'invalid_conversation_id' };
    },
    handoffAnchors: (payload) => validatedPost(validateAnchorHandoffPayload, '/memory/anchors/handoff', payload),
    recordVerification: (payload) => {
      const input = payload && typeof payload === 'object' && !Array.isArray(payload)
        ? { ...payload, deviceId: payload.deviceId !== undefined ? payload.deviceId : resolveSettings().deviceId, platform: payload.platform !== undefined ? payload.platform : process.platform }
        : payload;
      return validatedPost(validateLedgerRecord, '/ledger/record', input);
    },
    queryVerifications: (payload) => validatedPost(validateLedgerQuery, '/ledger/query', payload),
    listGraphRepos: () => requestJson('GET', '/graph/repos'),
    queryGraph: (payload) => validatedPost(validateGraphQueryParams, '/graph/query', payload, { minTimeoutMs: 18_000 }),
  };
}
