/**
 * Persistent per-conversation model lock & synced Orchestrator executor model state.
 * Stored atomically at `<stateDir>/session-model-state.json` (shared read-only by plugin hooks).
 */
import fs from 'node:fs';
import path from 'node:path';
import { getSafeCid } from '../../shared/cid.mjs';
import { readJsonSafe, writeJsonAtomic } from '../../shared/fs-atomic.mjs';
import { ANTIGRAVITY_BRAIN_DIR, STATE_DIR } from '../../shared/state-paths.mjs';
import { transcriptPaths } from '../stores/transcript-store.mjs';

export const SESSION_MODEL_STATE_FILENAME = 'session-model-state.json';
export const DEFAULT_EXECUTOR_MODEL = 'gemini-4-neon-high';
export const MAX_SESSION_MODEL_LOCKS = 200;

const SAFE_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const OPUS_MODEL_RE = /claude[-_\s]?opus|\bopus\b/i;
const TRANSCRIPT_HEAD_BYTES = 64 * 1024;
const SETTINGS_MODEL_RE = /changed setting `Model Selection` from (?:None|[^.]+?) to ([^.\r\n]+?)\./i;
const SETTINGS_NONE_RE = /changed setting `Model Selection` from None to ([^.\r\n]+?)\./i;
const VALID_LOCK_SOURCES = new Set(['init', 'manual', 'handoff', 'spawn', 'init_transcript']);

function resolveStateDir(opts = {}) {
  const dir = opts.stateDir !== undefined ? String(opts.stateDir || '').trim() : STATE_DIR;
  return dir || STATE_DIR;
}

export function resolveSessionModelStatePath(opts = {}) {
  return path.join(resolveStateDir(opts), SESSION_MODEL_STATE_FILENAME);
}

function resolveBrainDir(opts = {}) {
  return opts.brainDir !== undefined ? String(opts.brainDir || '').trim() : ANTIGRAVITY_BRAIN_DIR;
}

function resolveNow(opts = {}) {
  return Number.isFinite(opts.now) && opts.now > 0 ? Math.floor(opts.now) : Date.now();
}

function cleanText(raw, maxLen = 128) {
  return typeof raw === 'string' ? raw.replace(/[\r\n\0]+/g, ' ').trim().slice(0, maxLen) : '';
}

export function sanitizeExecutorModelId(raw) {
  const id = typeof raw === 'string' ? raw.trim() : '';
  if (!id || !SAFE_MODEL_ID_RE.test(id)) return '';
  if (id.toLowerCase() === 'pro' || OPUS_MODEL_RE.test(id)) return '';
  return id;
}

export function sanitizeLockEntry(raw, fallbackTs = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const isOrchestrator = Boolean(raw.isOrchestrator);
  const modelId = cleanText(raw.modelId, 128);
  const label = cleanText(raw.label, 128);
  const customLabel = cleanText(raw.customLabel, 128);
  const plannerModelId = isOrchestrator ? cleanText(raw.plannerModelId, 128) : '';
  const plannerLabel = isOrchestrator ? cleanText(raw.plannerLabel, 128) : '';
  const modelValue = raw.modelValue !== undefined && raw.modelValue !== null && raw.modelValue !== ''
    ? (typeof raw.modelValue === 'number' && Number.isFinite(raw.modelValue) ? raw.modelValue : cleanText(String(raw.modelValue), 64))
    : null;
  const plannerValue = isOrchestrator && raw.plannerValue !== undefined && raw.plannerValue !== null && raw.plannerValue !== ''
    ? (typeof raw.plannerValue === 'number' && Number.isFinite(raw.plannerValue) ? raw.plannerValue : cleanText(String(raw.plannerValue), 64))
    : null;
  if (!modelId && !label && modelValue === null) return null;
  const source = VALID_LOCK_SOURCES.has(raw.source) ? raw.source : 'init';
  const updatedAt = Number.isFinite(Number(raw.updatedAt)) && Number(raw.updatedAt) > 0
    ? Math.floor(Number(raw.updatedAt))
    : Math.floor(fallbackTs);
  return {
    isOrchestrator, modelId, modelValue, label, customLabel,
    plannerModelId, plannerValue, plannerLabel, source, updatedAt,
  };
}

function emptyState() {
  return {
    version: 1,
    executorModelId: '',
    executorModelLabel: '',
    executorUpdatedAt: 0,
    locks: {},
  };
}

function pruneLocks(locksMap) {
  const entries = Object.entries(locksMap || {});
  if (entries.length <= MAX_SESSION_MODEL_LOCKS) return locksMap || {};
  entries.sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
  return Object.fromEntries(entries.slice(0, MAX_SESSION_MODEL_LOCKS));
}

export function readSessionModelState(opts = {}) {
  const filePath = resolveSessionModelStatePath(opts);
  const raw = readJsonSafe(filePath, null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyState();
  const executorModelId = sanitizeExecutorModelId(raw.executorModelId);
  const executorModelLabel = executorModelId ? cleanText(raw.executorModelLabel, 128) : '';
  const executorUpdatedAt = Number.isFinite(Number(raw.executorUpdatedAt)) && Number(raw.executorUpdatedAt) > 0
    ? Math.floor(Number(raw.executorUpdatedAt))
    : 0;
  const locks = {};
  if (raw.locks && typeof raw.locks === 'object' && !Array.isArray(raw.locks)) {
    for (const [key, val] of Object.entries(raw.locks)) {
      const cid = getSafeCid(key);
      if (!cid) continue;
      const entry = sanitizeLockEntry(val, 0);
      if (entry) locks[cid] = entry;
    }
  }
  return { version: 1, executorModelId, executorModelLabel, executorUpdatedAt, locks: pruneLocks(locks) };
}

function writeSessionModelState(state, opts = {}) {
  const filePath = resolveSessionModelStatePath(opts);
  writeJsonAtomic(filePath, {
    version: 1,
    executorModelId: sanitizeExecutorModelId(state.executorModelId),
    executorModelLabel: cleanText(state.executorModelLabel, 128),
    executorUpdatedAt: Number(state.executorUpdatedAt) || 0,
    locks: pruneLocks(state.locks || {}),
  });
}

function readTranscriptHeadText(filePath) {
  let fd = -1;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(TRANSCRIPT_HEAD_BYTES);
    const n = fs.readSync(fd, buf, 0, TRANSCRIPT_HEAD_BYTES, 0);
    return n > 0 ? buf.subarray(0, n).toString('utf8') : '';
  } catch {
    return '';
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export function extractInitialModelFromTranscript(cid, opts = {}) {
  const safeCid = getSafeCid(cid);
  const brainDir = resolveBrainDir(opts);
  if (!safeCid || !brainDir) return null;
  const paths = transcriptPaths(safeCid, { brainDir });
  const file = [paths.compact, paths.full]
    .find((fp) => { try { return fp && fs.statSync(fp).isFile(); } catch { return false; } });
  if (!file) return null;
  const head = readTranscriptHeadText(file);
  if (!head) return null;
  let initialLabel = '';
  let firstModelId = '';
  for (const line of head.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let row = null;
    try { row = JSON.parse(trimmed); } catch { continue; }
    if (!row || typeof row !== 'object') continue;
    if (!initialLabel && row.type === 'USER_INPUT' && typeof row.content === 'string') {
      const m = row.content.match(SETTINGS_NONE_RE) || (row.step_index === 0 ? row.content.match(SETTINGS_MODEL_RE) : null);
      if (m && m[1]) initialLabel = cleanText(m[1], 128);
    }
    if (!firstModelId && row.type === 'PLANNER_RESPONSE' && typeof row.model === 'string') {
      const m = cleanText(row.model, 128);
      if (m && m.toLowerCase() !== 'pro') firstModelId = m;
    }
    if (initialLabel && firstModelId) break;
  }
  if (!initialLabel && !firstModelId) return null;
  const isOrchestrator = /^orchestrator\b|编排器/i.test(initialLabel);
  return sanitizeLockEntry({
    isOrchestrator,
    modelId: firstModelId,
    label: initialLabel || firstModelId,
    plannerModelId: isOrchestrator ? firstModelId : '',
    plannerLabel: isOrchestrator ? initialLabel : '',
    source: 'init_transcript',
    updatedAt: resolveNow(opts),
  }, resolveNow(opts));
}

export function saveExecutorModel(payload = {}, opts = {}) {
  const executorModelId = sanitizeExecutorModelId(payload.executorModelId || payload.modelId);
  if (!executorModelId) return { ok: false, error: 'invalid_executor_model_id' };
  const executorModelLabel = cleanText(payload.executorModelLabel || payload.label, 128);
  const state = readSessionModelState(opts);
  const now = resolveNow(opts);
  if (state.executorModelId === executorModelId && state.executorModelLabel === executorModelLabel) {
    return {
      ok: true, changed: false,
      executorModelId: state.executorModelId, executorModelLabel: state.executorModelLabel,
      executorUpdatedAt: state.executorUpdatedAt,
    };
  }
  state.executorModelId = executorModelId;
  state.executorModelLabel = executorModelLabel;
  state.executorUpdatedAt = now;
  writeSessionModelState(state, opts);
  return {
    ok: true, changed: true,
    executorModelId, executorModelLabel, executorUpdatedAt: now,
  };
}

export function saveConversationModelLock(payload = {}, opts = {}) {
  const cid = getSafeCid(payload.cascadeId || payload.cid);
  if (!cid) return { ok: false, error: 'missing_cid' };
  const now = resolveNow(opts);
  const entry = sanitizeLockEntry(payload.lock || payload, now);
  if (!entry) return { ok: false, error: 'invalid_lock' };
  const overwrite = payload.overwrite === true && entry.source === 'manual';
  const state = readSessionModelState(opts);
  const existing = state.locks[cid] || null;
  // Replace a historical hint in the same read/modify/write as initialization.
  const replaceHint = existing?.source === 'init_transcript' && entry.source !== 'init_transcript';
  if (existing && !overwrite && !replaceHint) {
    return { ok: true, saved: false, lock: existing, executorModelId: state.executorModelId || DEFAULT_EXECUTOR_MODEL };
  }
  state.locks[cid] = entry;
  writeSessionModelState(state, opts);
  return { ok: true, saved: true, lock: entry, executorModelId: state.executorModelId || DEFAULT_EXECUTOR_MODEL };
}

export function getConversationModelLock(payload = {}, opts = {}) {
  const cid = getSafeCid(payload.cascadeId || payload.cid);
  const state = readSessionModelState(opts);
  const effectiveExecutor = state.executorModelId || DEFAULT_EXECUTOR_MODEL;
  if (!cid) {
    return {
      ok: true,
      executorModelId: state.executorModelId,
      effectiveExecutorModelId: effectiveExecutor,
      executorModelLabel: state.executorModelLabel,
      executorUpdatedAt: state.executorUpdatedAt,
      lock: null,
      ...(payload.includeAll === true ? { locks: state.locks } : {}),
    };
  }
  let lock = state.locks[cid] || null;
  let seeded = false;
  if (!lock && payload.seedFromTranscript === true) {
    const initial = extractInitialModelFromTranscript(cid, opts);
    if (initial) {
      // Transcript hints are returned on request only. Never promote one to a lock.
      lock = initial;
      seeded = true;
    }
  }
  return {
    ok: true,
    cascadeId: cid,
    executorModelId: state.executorModelId,
    effectiveExecutorModelId: effectiveExecutor,
    executorModelLabel: state.executorModelLabel,
    executorUpdatedAt: state.executorUpdatedAt,
    lock,
    seeded,
  };
}

export function handleSessionModelRpc(action, payload = {}, opts = {}) {
  if (action === 'studio.modelState.get') return getConversationModelLock(payload, opts);
  if (action === 'studio.modelState.setExecutor') return saveExecutorModel(payload, opts);
  if (action === 'studio.modelState.setLock') return saveConversationModelLock(payload, opts);
  return { ok: false, error: 'unknown_action', action };
}
