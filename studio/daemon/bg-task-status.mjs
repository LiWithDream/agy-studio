/**
 * Read-Only SQLite & File-Stamp Cached Background Task Inspector (Daemon-side).
 * Inspects active steps (`WHERE status IN (1, 2, 8)`) only for `notFullyIdle` conversations
 * to classify `subagent`, `command` (`run_command`), `timer` (`schedule`), or `bg-wait`.
 */
import { homedir } from 'node:os';
import path from 'node:path';
import {
  DatabaseSync as DefaultDatabaseSync,
  inspectSqliteFiles,
  withReadOnlyDb,
} from '../../core/shared/sqlite.mjs';
import { parseProtoFields } from './lib/proto-wire.mjs';
import { extractToolCallFromStep } from '../../core/shared/auto-compact-core.mjs';

export { extractToolCallFromStep };

const CONV_DIR = path.join(homedir(), '.gemini', 'antigravity', 'conversations');
const SAFE_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const MAX_BATCH = 40;
const MAX_CACHE = 64;
const STEP_INVOKE_SUBAGENT = 127;
const SUBAGENT_TOOLS = new Set(['invoke_subagent', 'swarm_wait', 'run_workflow']);
const KIND_RANK = Object.freeze({
  'bg-wait': 0,
  timer: 1,
  command: 2,
  subagent: 3,
});

const cache = new Map();

export function resetBackgroundTaskStatusCache() {
  cache.clear();
}

function setBoundedCache(key, value) {
  if (cache.has(key)) cache.delete(key);
  if (cache.size >= MAX_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

function parsePbTimestampMs(buf) {
  if (!(buf instanceof Uint8Array) || buf.length === 0 || buf.length > 24) return 0;
  const ts = parseProtoFields(buf);
  const sec = Number(ts.get(1)?.[0] || 0);
  if (!Number.isFinite(sec) || sec < 1_500_000_000 || sec > 4_000_000_000) return 0;
  const nanos = Number(ts.get(2)?.[0] || 0);
  const msPart = Number.isFinite(nanos) && nanos >= 0 && nanos < 1e9 ? Math.floor(nanos / 1e6) : 0;
  return sec * 1000 + msPart;
}

export function extractStepTimestamps(metadataBuf) {
  if (!(metadataBuf instanceof Uint8Array) || metadataBuf.length === 0) {
    return { startedAtMs: 0, updatedAtMs: 0 };
  }
  try {
    const meta = parseProtoFields(metadataBuf);
    const createdAtMs = parsePbTimestampMs(meta.get(1)?.[0]);
    const updatedAtMs = parsePbTimestampMs(meta.get(6)?.[0]);
    return {
      startedAtMs: createdAtMs || updatedAtMs || 0,
      updatedAtMs: Math.max(createdAtMs, updatedAtMs),
    };
  } catch {
    return { startedAtMs: 0, updatedAtMs: 0 };
  }
}

function cleanSingleLine(str) {
  return String(str || '')
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateText(str, maxLen) {
  const s = String(str || '');
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function redactCommandPreview(rawCmd, maxLen = 48) {
  const single = cleanSingleLine(rawCmd);
  if (!single) return '';
  const redacted = single
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    .replace(/\b([A-Z0-9_]*(?:TOKEN|API_KEY|SECRET|PASSWORD|PASSWD|AUTH|COOKIE)[A-Z0-9_]*)\s*=\s*(?:"[^"]*"|'[^']*'|\S+)/gi, '$1=[REDACTED]')
    .replace(/(--?(?:token|api-key|secret|password|passwd|auth|cookie)(?:=|\s+))(?:"[^"]*"|'[^']*'|\S+)/gi, '$1[REDACTED]');
  return truncateText(redacted, maxLen);
}

function getCaseInsensitiveArg(argsObj, keyLower) {
  if (!argsObj || typeof argsObj !== 'object') return undefined;
  for (const [k, v] of Object.entries(argsObj)) {
    if (String(k || '').toLowerCase() === keyLower) return v;
  }
  return undefined;
}

function formatDurationCompact(seconds) {
  const n = Math.round(Number(seconds));
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 60) return `${n}s`;
  if (n < 3600) {
    const mins = Math.round(n / 60);
    return `${mins}m`;
  }
  const hrs = (n / 3600).toFixed(n % 3600 === 0 ? 0 : 1);
  return `${hrs}h`;
}

export function formatScheduleDetail(argsObj) {
  if (!argsObj) return '';
  const rawCron = cleanSingleLine(getCaseInsensitiveArg(argsObj, 'cronexpression') || '');
  if (rawCron) return `Cron: ${truncateText(rawCron, 32)}`;
  const durRaw = getCaseInsensitiveArg(argsObj, 'durationseconds');
  const durStr = formatDurationCompact(durRaw);
  return durStr ? `${durStr}` : '';
}

export function formatSubagentDetail(argsObj, toolName) {
  if (argsObj) {
    const role = cleanSingleLine(getCaseInsensitiveArg(argsObj, 'role') || '');
    if (role) return truncateText(role, 32);
    const typeName = cleanSingleLine(getCaseInsensitiveArg(argsObj, 'typename') || '');
    if (typeName) return truncateText(typeName, 32);
  }
  return cleanSingleLine(toolName || '');
}

export function inspectConversationBgState(
  cid,
  { conversationsDir = CONV_DIR, DatabaseSyncImpl = DefaultDatabaseSync } = {}
) {
  if (!cid || !SAFE_ID_RE.test(cid)) {
    return { kind: 'bg-wait', detail: '', toolName: '', count: 0, tasks: [], degraded: true };
  }
  if (!DatabaseSyncImpl) {
    return { kind: 'bg-wait', detail: '', toolName: '', count: 0, tasks: [], degraded: true };
  }

  const dbPath = path.join(conversationsDir, `${cid}.db`);
  const meta = inspectSqliteFiles(dbPath);
  if (!meta) {
    return { kind: 'bg-wait', detail: '', toolName: '', count: 0, tasks: [], degraded: true };
  }

  const cacheKey = `${conversationsDir}:${cid}`;
  const hit = cache.get(cacheKey);
  if (hit && hit.stamp === meta.stamp) {
    return hit.result;
  }

  try {
    const rows = withReadOnlyDb(
      dbPath,
      (db) => {
        const hasSteps = Boolean(
          db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps' LIMIT 1").get()
        );
        if (!hasSteps) return [];
        const cols = new Set(db.prepare('PRAGMA table_info(steps)').all().map((c) => c.name));
        if (!cols.has('idx') || !cols.has('step_type') || !cols.has('status')) return [];
        const selectCols = [
          'idx',
          'step_type',
          'status',
          cols.has('metadata') ? 'metadata' : 'NULL AS metadata',
          cols.has('step_payload') ? 'step_payload' : 'NULL AS step_payload',
        ].join(', ');
        return db
          .prepare(`SELECT ${selectCols} FROM steps WHERE status IN (1, 2, 8) ORDER BY idx DESC LIMIT 24`)
          .all();
      },
      { meta, tempCopyFallback: 'unc', DatabaseSyncImpl }
    );

    let best = null;
    let matchedCount = 0;
    const tasks = [];

    for (const row of rows) {
      const stepType = Number(row.step_type ?? 0);
      const stepIdx = Number(row.idx ?? 0);
      const { toolName, argsObj } = extractToolCallFromStep(row.metadata, row.step_payload);
      const { startedAtMs, updatedAtMs } = extractStepTimestamps(row.metadata);
      let candidate = null;

      if (stepType === STEP_INVOKE_SUBAGENT || SUBAGENT_TOOLS.has(toolName)) {
        candidate = {
          kind: 'subagent',
          detail: formatSubagentDetail(argsObj, toolName),
          toolName: toolName || 'invoke_subagent',
          stepIdx,
          notificationTimeoutSec: 0,
          isDaemon: false,
        };
      } else if (toolName === 'run_command') {
        const cmd = getCaseInsensitiveArg(argsObj, 'commandline') || getCaseInsensitiveArg(argsObj, 'command') || '';
        const rawTimeout = Number(getCaseInsensitiveArg(argsObj, 'notificationtimeoutseconds') || 0);
        const notificationTimeoutSec = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.floor(rawTimeout) : 0;
        const rawDaemon = getCaseInsensitiveArg(argsObj, 'isdaemon');
        const isDaemon = rawDaemon === true || String(rawDaemon || '').toLowerCase() === 'true';
        candidate = {
          kind: 'command',
          detail: redactCommandPreview(cmd),
          toolName: 'run_command',
          stepIdx,
          notificationTimeoutSec,
          isDaemon,
        };
      } else if (toolName === 'schedule') {
        candidate = {
          kind: 'timer',
          detail: formatScheduleDetail(argsObj),
          toolName: 'schedule',
          stepIdx,
          notificationTimeoutSec: 0,
          isDaemon: false,
        };
      }

      if (!candidate) continue;
      matchedCount += 1;
      tasks.push({
        stepIdx: candidate.stepIdx,
        kind: candidate.kind,
        toolName: candidate.toolName,
        detail: candidate.detail,
        notificationTimeoutSec: candidate.notificationTimeoutSec,
        isDaemon: candidate.isDaemon,
        ...(startedAtMs > 0 ? { startedAtMs } : {}),
        ...(updatedAtMs > 0 ? { updatedAtMs } : {}),
      });
      if (
        !best ||
        KIND_RANK[candidate.kind] > KIND_RANK[best.kind] ||
        (KIND_RANK[candidate.kind] === KIND_RANK[best.kind] && candidate.stepIdx > best.stepIdx)
      ) {
        best = candidate;
      }
    }

    tasks.sort((a, b) => (KIND_RANK[b.kind] - KIND_RANK[a.kind]) || (b.stepIdx - a.stepIdx));

    const result = best
      ? {
          kind: best.kind,
          detail: best.detail,
          toolName: best.toolName,
          stepIdx: best.stepIdx,
          count: matchedCount,
          tasks,
          ...(best.notificationTimeoutSec > 0 ? { notificationTimeoutSec: best.notificationTimeoutSec } : {}),
          ...(best.isDaemon ? { isDaemon: true } : {}),
        }
      : {
          kind: 'bg-wait',
          detail: '',
          toolName: '',
          count: rows.length,
          tasks: [],
        };

    setBoundedCache(cacheKey, { stamp: meta.stamp, result });
    return result;
  } catch {
    return { kind: 'bg-wait', detail: '', toolName: '', count: 0, tasks: [], degraded: true };
  }
}

export function collectBackgroundTaskStates(payload = {}, opts = {}) {
  const rawIds = Array.isArray(payload?.cascadeIds) ? payload.cascadeIds : [];
  const states = {};
  const seen = new Set();

  for (const raw of rawIds) {
    if (seen.size >= MAX_BATCH) break;
    const cid = typeof raw === 'string' ? raw.trim() : '';
    if (!cid || seen.has(cid) || !SAFE_ID_RE.test(cid)) continue;
    seen.add(cid);
    states[cid] = inspectConversationBgState(cid, opts);
  }

  return { ok: true, states };
}
