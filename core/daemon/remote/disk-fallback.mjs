/**
 * AGY Studio Remote Control — Read-Only Disk Fallback (SQLite + Transcript Tail + Byte Budget)
 * Pure leaf module; safe when no Electron/CDP host window is attached.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync, HOME, STATE_DIR, UUID_RE, readJsonOrFallback } from '../env.mjs';
import { isPathInsideDir } from '../projects.mjs';
import {
  ensureRemoteDir as ensureSharedRemoteDir,
  getRemotePaths as getSharedRemotePaths,
} from '../../../remote/shared/fs-paths.mjs';
import { splitHallucinatedSystemTail } from '../../../studio/shared/eos-leak-guard.mjs';

export const DEFAULT_REMOTE_CONFIG = Object.freeze({
  enabled: false,
  port: 18791,
  transport: 'loopback',
  allowedHosts: ['127.0.0.1'],
  allowedOrigins: [],
  cfAccessTeamDomain: '',
  cfAccessAud: '',
  tailscaleAllowedUsers: [],
  allowLocalPairingWithoutEdge: true
});

export const MAX_SNAPSHOT_STEPS = 200;
export const MAX_SNAPSHOT_BYTES = Math.floor(1.5 * 1024 * 1024);
export const MAX_TRANSCRIPT_TAIL_BYTES = 512 * 1024;
export const MAX_FIELD_CHARS = 16384;

export function resolveRemotePaths(env = process.env) {
  const effectiveEnv = env?.ANTI_CLAUDE_STATE_DIR ? env : { ...env, ANTI_CLAUDE_STATE_DIR: STATE_DIR };
  const { remoteDir, configFile, sockPath } = getSharedRemotePaths(null, null, { env: effectiveEnv });
  return { remoteDir, configFile, sockPath };
}

export function ensureRemoteDir(remoteDir) {
  return ensureSharedRemoteDir(remoteDir, 0o700);
}

export function truncateText(val, max = MAX_FIELD_CHARS) {
  const s = String(val ?? '');
  if (s.length <= max) return s;
  const prefix = '…(truncated)\n';
  const keep = Math.max(256, max - prefix.length);
  return `${prefix}${s.slice(-keep)}`;
}

export function normalizeGlobalPresetValue(raw) {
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

export function readDiskGlobalPreset(configPath = path.join(HOME, '.gemini', 'config', 'config.json')) {
  const cfg = readJsonOrFallback(configPath, null);
  const us = cfg && typeof cfg === 'object' ? cfg.userSettings || cfg : null;
  if (!us || typeof us !== 'object') return null;
  const raw = us.globalPreset ?? us.permissionPreset ?? null;
  return normalizeGlobalPresetValue(raw);
}

export function computeWaitingStepHash(cascadeId, step) {
  const stepIndex = Number(step?.stepIndex ?? 0);
  const trajectoryId = String(step?.trajectoryId || '');
  const interactionCase = String(step?.interactionCase || '');
  const toolName = String(step?.toolName || '');
  const action = String(step?.action || '');
  const commandLine = String(step?.commandLine || '');
  return crypto
    .createHash('sha256')
    .update(`${cascadeId}|${trajectoryId}|${stepIndex}|${interactionCase}|${toolName}|${action}|${commandLine}`)
    .digest('hex')
    .slice(0, 16);
}

export function normalizeWaitingStepsWithSha(cascadeId, list) {
  if (!Array.isArray(list) || list.length === 0) return [];
  return list.map((w) => {
    const item = {
      stepIndex: Number(w?.stepIndex ?? 0),
      waitingStepHash: computeWaitingStepHash(cascadeId, w),
      toolName: String(w?.toolName || ''),
      action: String(w?.action || ''),
      commandLine: String(w?.commandLine || ''),
      trajectoryId: String(w?.trajectoryId || ''),
      interactionCase: String(w?.interactionCase || '')
    };
    if (Array.isArray(w?.questions) && w.questions.length > 0) {
      item.questions = w.questions;
    }
    return item;
  });
}

import { parsePbMap, readUtf8 as asUtf8 } from '../../shared/proto-wire.mjs';

function decodeProtoTimestamp(buf) {
  if (!(buf instanceof Uint8Array)) return '';
  const m = parsePbMap(buf);
  const sec = m.get(1)?.[0];
  const ns = m.get(2)?.[0] || 0;
  if (!Number.isFinite(sec) || sec <= 0) return '';
  return new Date(sec * 1000 + Math.floor(ns / 1e6)).toISOString();
}

function openReadOnlySqlite(dbPath) {
  if (!DatabaseSync) return null;
  const walSt = fs.statSync(`${dbPath}-wal`, { throwIfNoEntry: false });
  const shmSt = fs.statSync(`${dbPath}-shm`, { throwIfNoEntry: false });
  const hasActiveWal = Boolean((walSt && walSt.size > 0) || (shmSt && shmSt.size > 0));
  let location = dbPath;
  if (!hasActiveWal) {
    location = pathToFileURL(dbPath);
    location.searchParams.set('immutable', '1');
  }
  const db = new DatabaseSync(location, { readOnly: true, timeout: 150 });
  if (hasActiveWal) {
    try {
      db.exec('PRAGMA busy_timeout = 150');
    } catch {}
  }
  return db;
}

function normalizeDiskDatetime(raw) {
  const s = String(raw || '').trim();
  if (!s || s.startsWith('0001-01-01')) return '';
  const isoCandidate = s.includes('T') ? s : s.replace(' ', 'T');
  const d = new Date(isoCandidate);
  return Number.isNaN(d.getTime()) ? s : d.toISOString();
}

function mapDiskSummaryStatus(row) {
  if (Number(row?.killed) === 1) return 'KILLED';
  const raw = String(row?.status || '');
  if (/RUNNING|IN_PROGRESS|ACTIVE/i.test(raw)) return 'RUNNING';
  if (/CANCEL/i.test(raw)) return 'CANCELED';
  if (/ERROR/i.test(raw)) return 'ERROR';
  return 'IDLE';
}

function mapDiskStepType(stepType, txType = '') {
  if (stepType === 14) return 'USER_INPUT';
  if (stepType === 15) return 'PLANNER_RESPONSE';
  if (stepType === 17) return 'ERROR_MESSAGE';
  if (stepType === 23) return 'CHECKPOINT';
  if (stepType === 101) return 'SYSTEM_MESSAGE';
  if (stepType === 132) return 'TOOL_CALL';
  return txType || 'GENERIC';
}

function mapDiskStepStatus(status, txStatus = '') {
  switch (status) {
    case 1:
      return 'PENDING';
    case 2:
    case 8:
      return 'RUNNING';
    case 3:
      return 'DONE';
    case 4:
    case 7:
      return 'ERROR';
    case 5:
      return 'CLEARED';
    case 6:
      return 'CANCELED';
    default:
      return txStatus || 'IDLE';
  }
}

export function decodePinnedFromRawSummary(rawSummary) {
  if (!(rawSummary instanceof Uint8Array) || rawSummary.length === 0) return false;
  const topMap = parsePbMap(rawSummary);
  const f15 = topMap.get(15)?.[0];
  if (!(f15 instanceof Uint8Array) || f15.length === 0) return false;
  const annMap = parsePbMap(f15);
  return annMap.get(12)?.[0] === 1;
}

export function readPinnedConversationSetFromDisk({
  antigravityDir = path.join(HOME, '.gemini', 'antigravity'),
} = {}) {
  const pinned = new Set();
  const sumDbPath = path.join(antigravityDir, 'conversation_summaries.db');
  if (!isPathInsideDir(antigravityDir, sumDbPath) || !fs.existsSync(sumDbPath) || !DatabaseSync) {
    return pinned;
  }
  let db = null;
  try {
    db = openReadOnlySqlite(sumDbPath);
    if (!db) return pinned;
    const rows = db
      .prepare('SELECT conversation_id, raw_summary FROM conversation_summaries WHERE raw_summary IS NOT NULL')
      .all();
    for (const row of rows) {
      const id = String(row.conversation_id || '');
      if (UUID_RE.test(id) && decodePinnedFromRawSummary(row.raw_summary)) {
        pinned.add(id);
      }
    }
  } catch {
  } finally {
    try {
      db?.close();
    } catch {}
  }
  return pinned;
}

export function readConversationListFromDisk({
  includeSubagents = false,
  antigravityDir = path.join(HOME, '.gemini', 'antigravity'),
  agConfigPath = path.join(HOME, '.gemini', 'config', 'config.json')
} = {}) {
  const globalPreset = readDiskGlobalPreset(agConfigPath);
  const sumDbPath = path.join(antigravityDir, 'conversation_summaries.db');
  if (!isPathInsideDir(antigravityDir, sumDbPath) || !fs.existsSync(sumDbPath)) {
    return { source: 'disk', globalPreset, conversations: [] };
  }
  if (!DatabaseSync) {
    return { source: 'disk', globalPreset, conversations: [], degraded: true };
  }

  let db = null;
  try {
    db = openReadOnlySqlite(sumDbPath);
    if (!db) return { source: 'disk', globalPreset, conversations: [], degraded: true };
    let rows;
    try {
      rows = db
        .prepare(
          `SELECT conversation_id, title, preview, step_count, last_modified_time, status, project_id, agent_name, parent_conversation_id, not_fully_idle, killed, raw_summary
           FROM conversation_summaries
           ORDER BY last_modified_time DESC
           LIMIT 250`
        )
        .all();
    } catch {
      rows = db
        .prepare(
          `SELECT conversation_id, title, preview, step_count, last_modified_time, status, project_id, agent_name, parent_conversation_id, not_fully_idle, killed
           FROM conversation_summaries
           ORDER BY last_modified_time DESC
           LIMIT 250`
        )
        .all();
    }
    const conversations = [];
    for (const row of rows) {
      const id = String(row.conversation_id || '');
      if (!UUID_RE.test(id)) continue;
      const parentConversationId = String(row.parent_conversation_id || '');
      if (!includeSubagents && parentConversationId) continue;
      const title = String(row.title || row.preview || id).trim();
      const pinned = decodePinnedFromRawSummary(row.raw_summary);
      const mappedStatus = mapDiskSummaryStatus(row);
      const turnActive = mappedStatus === 'RUNNING' || mappedStatus === 'WAITING';
      const backgroundRunning = Number(row?.killed) !== 1 && Number(row?.not_fully_idle) === 1;
      conversations.push({
        id,
        title,
        summary: String(row.preview || row.title || '').trim(),
        status: mappedStatus,
        turnActive,
        backgroundRunning,
        stepCount: Number(row.step_count || 0),
        lastModifiedTime: normalizeDiskDatetime(row.last_modified_time),
        projectId: String(row.project_id || ''),
        parentConversationId,
        pinned,
        waitingSteps: []
      });
    }
    return { source: 'disk', globalPreset, conversations };
  } catch {
    return { source: 'disk', globalPreset, conversations: [], degraded: true };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

function readTranscriptTailMap(transcriptPath, maxTailBytes = MAX_TRANSCRIPT_TAIL_BYTES) {
  const map = new Map();
  let st = null;
  try {
    st = fs.statSync(transcriptPath, { throwIfNoEntry: false });
  } catch {}
  if (!st || !st.isFile() || st.size === 0) return map;

  let fd = null;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    const readSize = Math.min(st.size, maxTailBytes);
    const offset = st.size - readSize;
    const buf = Buffer.allocUnsafe(readSize);
    let totalRead = 0;
    while (totalRead < readSize) {
      const n = fs.readSync(fd, buf, totalRead, readSize - totalRead, offset + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    let raw = buf.subarray(0, totalRead).toString('utf8');
    if (offset > 0) {
      const firstNl = raw.indexOf('\n');
      raw = firstNl !== -1 ? raw.slice(firstNl + 1) : '';
    }
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed);
        if (Number.isInteger(obj?.step_index)) {
          map.set(obj.step_index, obj);
        }
      } catch {}
    }
  } catch {
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
  return map;
}

function decodeProtoStepFields(row) {
  const metaMap = row.metadata ? parsePbMap(row.metadata) : new Map();
  const payloadMap = row.step_payload ? parsePbMap(row.step_payload) : new Map();
  const createdAt = decodeProtoTimestamp(metaMap.get(1)?.[0]);
  let text = '';
  let thinking = '';
  const toolCalls = [];

  if (row.step_type === 14) {
    const f19 = payloadMap.get(19)?.[0];
    if (f19 instanceof Uint8Array) {
      const m19 = parsePbMap(f19);
      const userResp = asUtf8(m19.get(2)?.[0]);
      if (userResp) {
        text = userResp;
      } else {
        const parts = [];
        for (const itemBuf of m19.get(12) || []) {
          const itemMap = parsePbMap(itemBuf);
          const txt = asUtf8(itemMap.get(1)?.[0]);
          if (txt) parts.push(txt);
        }
        text = parts.join('');
      }
    }
  } else if (row.step_type === 15) {
    const f20 = payloadMap.get(20)?.[0];
    if (f20 instanceof Uint8Array) {
      const m20 = parsePbMap(f20);
      text = asUtf8(m20.get(8)?.[0]) || asUtf8(m20.get(1)?.[0]);
      thinking = asUtf8(m20.get(3)?.[0]);
      for (const tcBuf of m20.get(7) || []) {
        const tcMap = parsePbMap(tcBuf);
        const name = asUtf8(tcMap.get(2)?.[0]);
        if (!name) continue;
        toolCalls.push({
          id: asUtf8(tcMap.get(1)?.[0]),
          name: name.includes(':') ? name.split(':').pop() : name,
          args: truncateText(asUtf8(tcMap.get(3)?.[0]), 4096)
        });
      }
    }
  } else if (row.step_type === 132) {
    const tcBuf = metaMap.get(4)?.[0];
    const tcMap = tcBuf instanceof Uint8Array ? parsePbMap(tcBuf) : new Map();
    const rawName = asUtf8(tcMap.get(2)?.[0]);
    const f140 = payloadMap.get(140)?.[0];
    const m140 = f140 instanceof Uint8Array ? parsePbMap(f140) : new Map();
    const outBuf = m140.get(2)?.[0];
    const mOut = outBuf instanceof Uint8Array ? parsePbMap(outBuf) : new Map();
    const output = asUtf8(mOut.get(1)?.[0]) || asUtf8(mOut.get(3)?.[0]);
    if (rawName || output) {
      toolCalls.push({
        id: asUtf8(tcMap.get(1)?.[0]),
        name: rawName.includes(':') ? rawName.split(':').pop() : rawName || 'tool',
        args: truncateText(asUtf8(tcMap.get(3)?.[0]), 4096),
        output: truncateText(output, 8192)
      });
    }
  } else if (row.step_type === 17) {
    const f24 = payloadMap.get(24)?.[0];
    if (f24 instanceof Uint8Array) {
      const m24 = parsePbMap(f24);
      const f3 = m24.get(3)?.[0];
      if (f3 instanceof Uint8Array) {
        const m3 = parsePbMap(f3);
        text = asUtf8(m3.get(2)?.[0]) || asUtf8(m3.get(1)?.[0]) || asUtf8(m3.get(3)?.[0]);
      }
      if (!text) {
        text = asUtf8(m24.get(2)?.[0]) || asUtf8(m24.get(1)?.[0]);
      }
    }
    if (!text) text = asUtf8(row.error_details);
  }

  let error = null;
  if (row.error_details && row.error_details.length > 0) {
    const errMap = parsePbMap(row.error_details);
    const msg = asUtf8(errMap.get(1)?.[0]) || asUtf8(errMap.get(2)?.[0]) || asUtf8(row.error_details);
    if (msg) error = { message: truncateText(msg, 2048) };
  }
  if (!error && text && row.step_type === 17) {
    error = { message: truncateText(text, 2048) };
  }

  return { createdAt, text, thinking, toolCalls, error };
}

function normalizeTranscriptToolCalls(rawList) {
  if (!Array.isArray(rawList)) return [];
  return rawList.map((tc) => ({
    id: String(tc?.id || ''),
    name: String(tc?.name || 'tool'),
    args: truncateText(typeof tc?.args === 'string' ? tc.args : JSON.stringify(tc?.args ?? {}), 4096)
  }));
}

export function applySnapshotByteBudget(snapshot, maxBytes = MAX_SNAPSHOT_BYTES) {
  if (!snapshot || !Array.isArray(snapshot.steps)) return snapshot;
  const rawLastIdx = snapshot.steps.length > 0 ? Number(snapshot.steps[snapshot.steps.length - 1]?.idx) : -1;
  const hasValidLastIdx = Number.isInteger(rawLastIdx) && rawLastIdx >= 0;
  const out = {
    ...snapshot,
    ...(Number.isInteger(snapshot.totalSteps) && snapshot.totalSteps >= 0
      ? { totalSteps: snapshot.totalSteps }
      : hasValidLastIdx
        ? { totalSteps: Math.max(snapshot.steps.length, rawLastIdx + 1) }
        : {}),
    ...(Number.isInteger(snapshot.lastStepIdx) && snapshot.lastStepIdx >= 0
      ? { lastStepIdx: snapshot.lastStepIdx }
      : hasValidLastIdx
        ? { lastStepIdx: rawLastIdx }
        : {}),
    streamingText: snapshot.streamingText ? truncateText(snapshot.streamingText, 64 * 1024) : ''
  };
  if (!out.latestStepPlan) {
    const preserved = extractLatestStepPlanFromStepsList(snapshot.steps);
    if (preserved) out.latestStepPlan = preserved;
  }
  const steps = out.steps.map((s) => ({
    ...s,
    toolCalls: Array.isArray(s.toolCalls) ? s.toolCalls.map((tc) => ({ ...tc })) : []
  }));
  out.steps = steps;
  if (Buffer.byteLength(JSON.stringify(out), 'utf8') <= maxBytes) return out;

  const recentPreserve = 10;
  const trimOlderEnd = Math.max(0, steps.length - recentPreserve);
  for (let i = 0; i < trimOlderEnd; i++) {
    const s = steps[i];
    if (s.thinking) s.thinking = '';
    for (const tc of s.toolCalls) {
      if (tc.output && tc.output.length > 512) tc.output = truncateText(tc.output, 512);
      if (tc.args && tc.args.length > 512) tc.args = truncateText(tc.args, 512);
    }
  }
  if (Buffer.byteLength(JSON.stringify(out), 'utf8') <= maxBytes) return out;

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (i < steps.length - 1 && s.thinking) s.thinking = '';
    if (i < trimOlderEnd && s.text && s.text.length > 1024) s.text = truncateText(s.text, 1024);
  }
  if (Buffer.byteLength(JSON.stringify(out), 'utf8') <= maxBytes) return out;

  // O(N) single-pass tail retention: measure envelope once, then walk newest->oldest so huge
  // snapshots never re-stringify the whole payload on every dropped step.
  out.hasMore = true;
  out.steps = [];
  const envelopeBytes = Buffer.byteLength(JSON.stringify(out), 'utf8');
  const budgetForSteps = Math.max(0, maxBytes - envelopeBytes);
  let usedBytes = 0;
  let keepFrom = steps.length - 1;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const stepBytes = Buffer.byteLength(JSON.stringify(steps[i]), 'utf8') + (i < steps.length - 1 ? 1 : 0);
    if (i < steps.length - 1 && usedBytes + stepBytes > budgetForSteps) {
      keepFrom = i + 1;
      break;
    }
    usedBytes += stepBytes;
    keepFrom = i;
  }
  const retained = steps.slice(Math.max(0, Math.min(keepFrom, steps.length - 1)));
  out.steps = retained;
  while (out.steps.length > 1 && Buffer.byteLength(JSON.stringify(out), 'utf8') > maxBytes) {
    out.steps.shift();
  }
  if (out.hasMore && out.steps.length > 0) {
    out.nextBeforeIdx = out.steps[0].idx;
  }
  return out;
}

function splitPlannerEosLeak(rawText) {
  if (!rawText) return { text: '', eosLeak: null };
  const split = splitHallucinatedSystemTail(rawText);
  if (!split.hasLeak) return { text: rawText, eosLeak: null };
  return {
    text: split.cleanText,
    eosLeak: {
      lines: Math.max(1, Number(split.leakedLines || 1)),
      preview: truncateText(split.leakedText, 2048)
    }
  };
}

function isVisibleChatStep(step) {
  if (!step) return false;
  const t = String(step.type || '');
  if (t === 'USER_INPUT' || t === '14') return true;
  if (t === 'PLANNER_RESPONSE' || t === '15') {
    return Boolean(String(step.text || '').trim() || step.eosLeak);
  }
  return false;
}

function selectAdaptiveInitialTail(steps, requestedLimit, maxExpandedLimit) {
  if (!Array.isArray(steps) || steps.length <= requestedLimit) return steps;
  const minVisible = 3;
  let visibleCount = 0;
  let cutIdx = steps.length - requestedLimit;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    if (isVisibleChatStep(steps[i])) visibleCount += 1;
    const count = steps.length - i;
    if ((count >= requestedLimit && visibleCount >= minVisible) || count >= maxExpandedLimit) {
      cutIdx = i;
      break;
    }
  }
  return steps.slice(cutIdx);
}

export function readConversationSnapshotFromDisk(
  cascadeId,
  { antigravityDir = path.join(HOME, '.gemini', 'antigravity'), beforeIdx = null, limit = null } = {}
) {
  if (!UUID_RE.test(String(cascadeId || ''))) {
    return { ok: false, error: 'invalid_cascade_id' };
  }
  const hasBefore = Number.isInteger(beforeIdx) && beforeIdx >= 0;
  const rawLimit = Number.isInteger(Number(limit)) ? Number(limit) : null;
  const requestedLimit =
    rawLimit !== null && rawLimit > 0 ? Math.max(20, Math.min(MAX_SNAPSHOT_STEPS, rawLimit)) : MAX_SNAPSHOT_STEPS;
  const adaptiveExpandCap =
    !hasBefore && rawLimit !== null && requestedLimit < MAX_SNAPSHOT_STEPS
      ? Math.min(MAX_SNAPSHOT_STEPS, Math.max(requestedLimit, 100))
      : requestedLimit;

  const convDir = path.join(antigravityDir, 'conversations');
  const brainDir = path.join(antigravityDir, 'brain');
  const dbPath = path.join(convDir, `${cascadeId}.db`);
  const transcriptPath = path.join(brainDir, cascadeId, '.system_generated', 'logs', 'transcript.jsonl');
  const safeDb = isPathInsideDir(convDir, dbPath) && fs.existsSync(dbPath);
  const safeTx = isPathInsideDir(brainDir, transcriptPath) && fs.existsSync(transcriptPath);
  let txMap = null;
  const getTxMap = () => {
    if (txMap === null) {
      txMap = safeTx ? readTranscriptTailMap(transcriptPath) : new Map();
    }
    return txMap;
  };

  let steps = [];
  let status = 'IDLE';
  let hasMore = false;
  let activeStepIndices = null;
  let activeOlderTasks = [];
  let latestStepPlan = null;
  let dbCheckedPlan = false;
  let authoritativeTotalSteps = null;
  let authoritativeLastStepIdx = null;

  if (safeDb && DatabaseSync) {
    let db = null;
    try {
      db = openReadOnlySqlite(dbPath);
      if (db) {
        const mapRowToStep = (row) => {
          const pb = decodeProtoStepFields(row);
          const stepType = mapDiskStepType(row.step_type);
          const needsTxFallback =
            (stepType === 'USER_INPUT' && !pb.text) ||
            (stepType === 'PLANNER_RESPONSE' && !pb.text && pb.toolCalls.length === 0) ||
            (stepType === 'TOOL_CALL' && pb.toolCalls.length === 0) ||
            pb.toolCalls.some((tc) => isEmptyToolArgs(tc.args)) ||
            !pb.createdAt;
          const tx = needsTxFallback && safeTx ? getTxMap().get(row.idx) : null;
          const finalType = mapDiskStepType(row.step_type, tx?.type);
          const normStatus = mapDiskStepStatus(row.status, tx?.status);
          const rawTxContent = typeof tx?.content === 'string' ? tx.content : '';
          const txContent = finalType === 'USER_INPUT' ? unwrapTranscriptUserText(rawTxContent) : rawTxContent;
          const txThinking = typeof tx?.thinking === 'string' ? tx.thinking : '';
          const txTools =
            Array.isArray(tx?.tool_calls) && tx.tool_calls.length > 0 ? normalizeTranscriptToolCalls(tx.tool_calls) : [];
          let toolCalls = pb.toolCalls;
          if (pb.toolCalls.length === 0) {
            toolCalls = txTools;
          } else if (txTools.length > 0) {
            const txById = new Map(txTools.filter((t) => t.id).map((t) => [t.id, t]));
            toolCalls = pb.toolCalls.map((tc, i) => {
              if (!isEmptyToolArgs(tc.args)) return tc;
              const match = (tc.id && txById.get(tc.id)) || txTools[i];
              return match && !isEmptyToolArgs(match.args) ? { ...tc, args: match.args } : tc;
            });
          }
          // Avoid duplicating TOOL_CALL output from transcript.jsonl into step.text when toolCalls already carry it.
          const allowTxText = finalType !== 'TOOL_CALL' || toolCalls.length === 0;
          const rawText = pb.text || (allowTxText ? txContent : '');
          const { text, eosLeak } =
            finalType === 'PLANNER_RESPONSE' ? splitPlannerEosLeak(rawText) : { text: rawText, eosLeak: null };
          const thinking = pb.thinking || txThinking;
          return {
            idx: Number(row.idx),
            type: finalType,
            status: normStatus,
            createdAt: pb.createdAt || tx?.created_at || '',
            text: truncateText(text),
            thinking: truncateText(thinking),
            toolCalls,
            ...(eosLeak ? { eosLeak } : {}),
            error: pb.error
          };
        };
        const fetchLimit = adaptiveExpandCap;
        const rows = hasBefore
          ? db
              .prepare(
                'SELECT idx, step_type, status, metadata, error_details, step_payload FROM steps WHERE idx < ? ORDER BY idx DESC LIMIT ?'
              )
              .all(beforeIdx, fetchLimit + 1)
          : db
              .prepare(
                'SELECT idx, step_type, status, metadata, error_details, step_payload FROM steps ORDER BY idx DESC LIMIT ?'
              )
              .all(fetchLimit + 1);
        const rawHasMore = rows.length > fetchLimit;
        const decodedAll = (rawHasMore ? rows.slice(0, fetchLimit) : rows).reverse().map(mapRowToStep);
        if (!hasBefore) {
          const tailIdx = decodedAll.length > 0 ? Number(decodedAll[decodedAll.length - 1].idx) : -1;
          if (Number.isInteger(tailIdx) && tailIdx >= 0) {
            authoritativeLastStepIdx = tailIdx;
            authoritativeTotalSteps = tailIdx + 1;
          } else {
            authoritativeTotalSteps = 0;
          }
        } else {
          const maxRow = db.prepare('SELECT MAX(idx) AS maxIdx FROM steps').get();
          const maxIdx = Number(maxRow?.maxIdx);
          if (Number.isInteger(maxIdx) && maxIdx >= 0) {
            authoritativeLastStepIdx = maxIdx;
            authoritativeTotalSteps = maxIdx + 1;
          } else {
            authoritativeTotalSteps = 0;
          }
        }
        if (!hasBefore && rawLimit !== null && requestedLimit < decodedAll.length) {
          steps = selectAdaptiveInitialTail(decodedAll, requestedLimit, adaptiveExpandCap);
          hasMore = rawHasMore || steps.length < decodedAll.length;
        } else {
          steps = decodedAll;
          hasMore = rawHasMore;
        }
        if (!hasBefore) {
          const minWindowIdx = steps.length > 0 ? steps[0].idx : Infinity;
          const activeRows = db
            .prepare(
              'SELECT idx, step_type, status, metadata, error_details, step_payload FROM steps WHERE status IN (1, 2, 8) ORDER BY idx DESC LIMIT 64'
            )
            .all()
            .reverse();
          activeStepIndices = activeRows.map((r) => Number(r.idx)).filter((n) => Number.isInteger(n));
          activeOlderTasks = activeRows
            .filter((r) => Number(r.idx) < minWindowIdx)
            .slice(-16)
            .map(mapRowToStep);
          latestStepPlan = extractLatestStepPlanFromStepsList(steps);
          const curMaxIdx = steps.length > 0 ? Number(steps[steps.length - 1].idx) : -1;
          if (!latestStepPlan && hasMore) {
            const cached = deepStepPlanCache.get(dbPath);
            if (cached && curMaxIdx >= 0 && cached.maxIdx >= minWindowIdx - 1 && cached.maxIdx <= curMaxIdx) {
              if (cached.plan) {
                const laterUserInTail = steps.some(
                  (s) => (s?.type === 'USER_INPUT' || String(s?.type) === '14') && Number(s.idx) > cached.plan.stepIdx
                );
                latestStepPlan = laterUserInTail
                  ? { ...cached.plan, hasLaterUserTurn: true }
                  : cached.plan;
              }
              cached.maxIdx = curMaxIdx;
            } else {
              latestStepPlan = extractLatestStepPlanFromOpenDb(db);
              if (curMaxIdx >= 0) {
                deepStepPlanCache.set(dbPath, { maxIdx: curMaxIdx, plan: latestStepPlan || null });
                if (deepStepPlanCache.size > DEEP_PLAN_CACHE_MAX) {
                  const oldestKey = deepStepPlanCache.keys().next().value;
                  if (oldestKey !== undefined) deepStepPlanCache.delete(oldestKey);
                }
              }
            }
          } else if (latestStepPlan && curMaxIdx >= 0) {
            deepStepPlanCache.set(dbPath, { maxIdx: curMaxIdx, plan: latestStepPlan });
          }
          dbCheckedPlan = true;
        }
      }
    } catch {
    } finally {
      try {
        db?.close();
      } catch {}
    }
  }

  if (steps.length === 0 && safeTx) {
    const fallbackTxMap = getTxMap();
    if (fallbackTxMap.size > 0) {
      let entries = Array.from(fallbackTxMap.values()).sort((a, b) => a.step_index - b.step_index);
      const allTxLastIdx = entries.length > 0 ? Number(entries[entries.length - 1].step_index) : -1;
      if (Number.isInteger(allTxLastIdx) && allTxLastIdx >= 0) {
        authoritativeLastStepIdx = allTxLastIdx;
        authoritativeTotalSteps = allTxLastIdx + 1;
      }
      if (hasBefore) entries = entries.filter((tx) => tx.step_index < beforeIdx);
      hasMore = entries.length > requestedLimit;
      const slice = hasMore ? entries.slice(-requestedLimit) : entries;
      steps = slice.map((tx) => {
        const stepType = String(tx.type || 'GENERIC');
        const rawContent = String(tx.content || '');
        const resolved =
          stepType === 'USER_INPUT'
            ? { text: unwrapTranscriptUserText(rawContent), eosLeak: null }
            : stepType === 'PLANNER_RESPONSE' || stepType === '15'
              ? splitPlannerEosLeak(rawContent)
              : { text: rawContent, eosLeak: null };
        return {
          idx: Number(tx.step_index),
          type: stepType,
          status: String(tx.status || 'DONE'),
          createdAt: String(tx.created_at || ''),
          text: truncateText(resolved.text),
          thinking: truncateText(tx.thinking || ''),
          toolCalls: normalizeTranscriptToolCalls(tx.tool_calls),
          ...(resolved.eosLeak ? { eosLeak: resolved.eosLeak } : {}),
          error: null
        };
      });
    }
  }

  const lastStep = steps.length > 0 ? steps[steps.length - 1] : null;
  if (lastStep && (lastStep.status === 'RUNNING' || lastStep.status === 'PENDING')) {
    status = 'RUNNING';
  }

  if (!latestStepPlan) {
    latestStepPlan = extractLatestStepPlanFromStepsList(steps);
  }
  if (!hasBefore && !latestStepPlan && hasMore && !dbCheckedPlan) {
    latestStepPlan = extractLatestStepPlanFromDisk(cascadeId, { antigravityDir });
  }

  const lastStepIdx = Number.isInteger(authoritativeLastStepIdx)
    ? authoritativeLastStepIdx
    : !hasBefore && steps.length > 0 && Number.isInteger(Number(steps[steps.length - 1].idx))
      ? Number(steps[steps.length - 1].idx)
      : null;
  const totalSteps = Number.isInteger(authoritativeTotalSteps)
    ? authoritativeTotalSteps
    : Number.isInteger(lastStepIdx)
      ? lastStepIdx + 1
      : null;

  return applySnapshotByteBudget({
    cascadeId,
    source: 'disk',
    status,
    turnActive: status === 'RUNNING' || status === 'WAITING',
    backgroundRunning: status === 'IDLE' && Array.isArray(activeStepIndices) && activeStepIndices.length > 0,
    steps,
    ...(Number.isInteger(totalSteps) ? { totalSteps } : {}),
    ...(Number.isInteger(lastStepIdx) ? { lastStepIdx } : {}),
    ...(Array.isArray(activeStepIndices) ? { activeStepIndices } : {}),
    ...(activeOlderTasks.length > 0 ? { activeOlderTasks } : {}),
    ...(latestStepPlan ? { latestStepPlan } : {}),
    hasMore,
    nextBeforeIdx: hasMore && steps.length > 0 ? steps[0].idx : null,
    waitingSteps: [],
    streamingText: ''
  });
}

function parseStepPlanItemsFromRawArgs(rawArgs) {
  if (!rawArgs) return null;
  let obj = null;
  if (typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    obj = rawArgs;
  } else if (typeof rawArgs === 'string') {
    const s = rawArgs.trim();
    if (!s || s === '{}' || s === 'null' || s === '[]') return null;
    try {
      const parsed = JSON.parse(s);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) obj = parsed;
    } catch {
      return null;
    }
  }
  if (!obj) return null;
  let rawSteps = obj.steps ?? obj.Steps;
  if (typeof rawSteps === 'string') {
    try {
      rawSteps = JSON.parse(rawSteps);
    } catch {
      rawSteps = null;
    }
  }
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return null;
  const items = [];
  for (const s of rawSteps.slice(0, 24)) {
    if (!s || typeof s !== 'object') continue;
    const title = String(s.title || s.Title || s.description || s.text || '').trim().slice(0, 160);
    const st = String(s.status || s.Status || 'pending').trim().toLowerCase().slice(0, 24);
    if (title) items.push({ title, status: st || 'pending' });
  }
  return items.length > 0 ? items : null;
}

export function extractLatestStepPlanFromStepsList(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return null;
  let lastUserIdx = -1;
  let found = null;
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
      if (!/^(?:.*:)?update_?steps$/i.test(name)) continue;
      const items = parseStepPlanItemsFromRawArgs(tc?.args);
      if (!items) continue;
      found = {
        stepIdx: idx,
        items,
        hasLaterUserTurn: lastUserIdx > idx,
      };
      break;
    }
    if (found) break;
  }
  return found;
}

export const MAX_STEP_PLAN_LOOKBACK_STEPS = 400;
export const MAX_DEEP_STEP_PLAN_LOOKBACK_STEPS = 2500;
const DEEP_PLAN_CACHE_MAX = 64;
const deepStepPlanCache = new Map(); // dbPath -> { maxIdx, plan }

function decodeStepPlanFromDbRow(row, effectiveLastUserIdx) {
  const idx = Number(row.idx);
  if (row.metadata instanceof Uint8Array) {
    const metaMap = parsePbMap(row.metadata);
    const tcBuf = metaMap.get(4)?.[0];
    if (tcBuf instanceof Uint8Array) {
      const tcMap = parsePbMap(tcBuf);
      const name = asUtf8(tcMap.get(2)?.[0]);
      if (/^(?:.*:)?update_?steps$/i.test(name.trim())) {
        const items = parseStepPlanItemsFromRawArgs(asUtf8(tcMap.get(3)?.[0]));
        if (items) {
          return { stepIdx: idx, items, hasLaterUserTurn: effectiveLastUserIdx > idx };
        }
      }
    }
  }
  if (Number(row.step_type) === 15 && row.step_payload instanceof Uint8Array) {
    const pb = decodeProtoStepFields(row);
    for (let j = pb.toolCalls.length - 1; j >= 0; j -= 1) {
      const tc = pb.toolCalls[j];
      if (!/^(?:.*:)?update_?steps$/i.test(String(tc?.name || '').trim())) continue;
      const items = parseStepPlanItemsFromRawArgs(tc?.args);
      if (items) {
        return { stepIdx: idx, items, hasLaterUserTurn: effectiveLastUserIdx > idx };
      }
    }
  }
  return null;
}

export function extractLatestStepPlanFromOpenDb(
  db,
  {
    maxLookbackSteps = MAX_STEP_PLAN_LOOKBACK_STEPS,
    deepLookbackSteps = MAX_DEEP_STEP_PLAN_LOOKBACK_STEPS,
    lastUserIdx = null,
  } = {}
) {
  if (!db || typeof db.prepare !== 'function') return null;
  const limit = Number.isInteger(maxLookbackSteps) && maxLookbackSteps > 0 ? maxLookbackSteps : MAX_STEP_PLAN_LOOKBACK_STEPS;
  const floorRow = db.prepare('SELECT idx FROM steps ORDER BY idx DESC LIMIT 1 OFFSET ?').get(limit - 1);
  const minIdx = Number.isInteger(floorRow?.idx) ? Number(floorRow.idx) : -1;
  let effectiveLastUserIdx = Number.isInteger(lastUserIdx) ? lastUserIdx : null;
  if (effectiveLastUserIdx === null) {
    const userRow = db
      .prepare('SELECT COALESCE(MAX(idx), -1) AS lastIdx FROM steps WHERE step_type = 14 AND idx >= ?')
      .get(minIdx);
    effectiveLastUserIdx = Number.isInteger(userRow?.lastIdx) ? Number(userRow.lastIdx) : -1;
  }

  // Stage 1: Recent tail (default 400 steps), checks both metadata tool calls and PLANNER_RESPONSE payloads.
  const rows = db
    .prepare(
      `SELECT idx, step_type, metadata,
              CASE WHEN step_type = 15 THEN step_payload ELSE NULL END AS step_payload
       FROM steps
       WHERE idx >= ?
         AND (
           (metadata IS NOT NULL AND (
             instr(metadata, X'7570646174655f7374657073') > 0 OR
             instr(metadata, X'7570646174655374657073') > 0
           ))
           OR
           (step_type = 15 AND step_payload IS NOT NULL AND (
             instr(step_payload, X'7570646174655f7374657073') > 0 OR
             instr(step_payload, X'7570646174655374657073') > 0
           ))
         )
       ORDER BY idx DESC
       LIMIT 12`
    )
    .all(minIdx);

  for (const row of rows) {
    const found = decodeStepPlanFromDbRow(row, effectiveLastUserIdx);
    if (found) return found;
  }

  // Stage 2: Deep metadata-only lookback (default up to 2500 steps) for long-running multi-step plans.
  // Avoids touching multi-KB step_payload blobs (~5ms even on 90MB DBs).
  const deepLimit =
    Number.isInteger(deepLookbackSteps) && deepLookbackSteps > limit ? deepLookbackSteps : 0;
  if (deepLimit > 0 && minIdx > 0) {
    const deepFloor = db.prepare('SELECT idx FROM steps ORDER BY idx DESC LIMIT 1 OFFSET ?').get(deepLimit - 1);
    const deepMinIdx = Number.isInteger(deepFloor?.idx) ? Number(deepFloor.idx) : 0;
    if (deepMinIdx < minIdx) {
      const deepRows = db
        .prepare(
          `SELECT idx, step_type, metadata
           FROM steps
           WHERE idx >= ? AND idx < ?
             AND metadata IS NOT NULL
             AND (
               instr(metadata, X'7570646174655f7374657073') > 0 OR
               instr(metadata, X'7570646174655374657073') > 0
             )
           ORDER BY idx DESC
           LIMIT 6`
        )
        .all(deepMinIdx, minIdx);
      if (deepRows.length > 0 && effectiveLastUserIdx < 0) {
        const deepUser = db
          .prepare('SELECT COALESCE(MAX(idx), -1) AS lastIdx FROM steps WHERE step_type = 14 AND idx >= ?')
          .get(deepMinIdx);
        effectiveLastUserIdx = Number.isInteger(deepUser?.lastIdx) ? Number(deepUser.lastIdx) : -1;
      }
      for (const row of deepRows) {
        const found = decodeStepPlanFromDbRow(row, effectiveLastUserIdx);
        if (found) return found;
      }
    }
  }
  return null;
}

export function extractLatestStepPlanFromDisk(
  cascadeId,
  {
    antigravityDir = path.join(HOME, '.gemini', 'antigravity'),
    maxLookbackSteps = MAX_STEP_PLAN_LOOKBACK_STEPS,
  } = {}
) {
  if (!UUID_RE.test(String(cascadeId || ''))) return null;
  const limit = Number.isInteger(maxLookbackSteps) && maxLookbackSteps > 0 ? maxLookbackSteps : MAX_STEP_PLAN_LOOKBACK_STEPS;
  const convDir = path.join(antigravityDir, 'conversations');
  const brainDir = path.join(antigravityDir, 'brain');
  const dbPath = path.join(convDir, `${cascadeId}.db`);
  const transcriptPath = path.join(brainDir, cascadeId, '.system_generated', 'logs', 'transcript.jsonl');

  let bestFromDb = null;
  if (DatabaseSync && isPathInsideDir(convDir, dbPath) && fs.existsSync(dbPath)) {
    let db = null;
    try {
      db = openReadOnlySqlite(dbPath);
      if (db) {
        bestFromDb = extractLatestStepPlanFromOpenDb(db, { maxLookbackSteps: limit });
      }
    } catch {
    } finally {
      try {
        db?.close();
      } catch {}
    }
  }
  if (bestFromDb) return bestFromDb;

  // Fallback: scan only the last `limit` transcript.jsonl entries backwards
  if (isPathInsideDir(brainDir, transcriptPath) && fs.existsSync(transcriptPath)) {
    const txMap = readTranscriptTailMap(transcriptPath, 1024 * 1024);
    const entries = Array.from(txMap.values())
      .sort((a, b) => a.step_index - b.step_index)
      .slice(-limit);
    const synth = entries.map((tx) => ({
      idx: Number(tx.step_index),
      type: String(tx.type || ''),
      toolCalls: normalizeTranscriptToolCalls(tx.tool_calls),
    }));
    return extractLatestStepPlanFromStepsList(synth);
  }
  return null;
}

function isEmptyToolArgs(raw) {
  if (typeof raw !== 'string') return true;
  const s = raw.trim();
  return !s || s === '{}' || s === 'null' || s === '[]';
}

function unwrapTranscriptUserText(raw) {
  const s = String(raw || '');
  if (!s) return '';
  const m = s.match(/<USER_REQUEST>\r?\n?([\s\S]*)\r?\n?<\/USER_REQUEST>/);
  if (m) return m[1].trim();
  return s.replace(/\s*<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>\s*$/g, '').trim();
}

export function enrichSnapshotToolArgsFromDisk(
  cascadeId,
  steps,
  { antigravityDir = path.join(HOME, '.gemini', 'antigravity') } = {}
) {
  if (!UUID_RE.test(String(cascadeId || '')) || !Array.isArray(steps) || steps.length === 0 || !DatabaseSync) {
    return steps;
  }
  const needIdxSet = new Set();
  for (const s of steps) {
    if (!s || !Number.isInteger(s.idx) || !Array.isArray(s.toolCalls)) continue;
    for (const tc of s.toolCalls) {
      if (tc && isEmptyToolArgs(tc.args)) {
        needIdxSet.add(s.idx);
        break;
      }
    }
  }
  if (needIdxSet.size === 0) return steps;

  const convDir = path.join(antigravityDir, 'conversations');
  const dbPath = path.join(convDir, `${cascadeId}.db`);
  if (!isPathInsideDir(convDir, dbPath) || !fs.existsSync(dbPath)) return steps;

  let db = null;
  try {
    db = openReadOnlySqlite(dbPath);
    if (!db) return steps;
    const idxList = Array.from(needIdxSet).slice(-80);
    const placeholders = idxList.map(() => '?').join(',');
    const rows = db
      .prepare(`SELECT idx, metadata FROM steps WHERE idx IN (${placeholders}) AND metadata IS NOT NULL`)
      .all(...idxList);
    const argsByIdx = new Map();
    for (const row of rows) {
      const metaMap = parsePbMap(row.metadata);
      const tcBuf = metaMap.get(4)?.[0];
      if (!(tcBuf instanceof Uint8Array)) continue;
      const tcMap = parsePbMap(tcBuf);
      const argsStr = asUtf8(tcMap.get(3)?.[0]);
      if (!isEmptyToolArgs(argsStr)) {
        argsByIdx.set(Number(row.idx), truncateText(argsStr, 4096));
      }
    }
    if (argsByIdx.size === 0) return steps;
    return steps.map((s) => {
      if (!s || !argsByIdx.has(s.idx) || !Array.isArray(s.toolCalls)) return s;
      const hydrated = argsByIdx.get(s.idx);
      let changed = false;
      const nextTcs = s.toolCalls.map((tc) => {
        if (tc && isEmptyToolArgs(tc.args)) {
          changed = true;
          return { ...tc, args: hydrated };
        }
        return tc;
      });
      return changed ? { ...s, toolCalls: nextTcs } : s;
    });
  } catch {
    return steps;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}
