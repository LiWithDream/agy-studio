import os from 'node:os';
import path from 'node:path';
import { findHallucinatedSystemTailIndex } from '../../studio/shared/eos-leak-guard.mjs';
import { SAFE_CID_RE } from './cid.mjs';
import { parseProtoFields, parseProtoFieldsLast as parseProto, readUtf8 } from './proto-wire.mjs';
import { getDatabaseSync, inspectSqliteFiles, withReadOnlyDb } from './sqlite.mjs';

export { findHallucinatedSystemTailIndex };

export function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function expandCronField(expr, minVal, maxVal) {
  const raw = String(expr || '').trim();
  if (!raw) return null;
  const set = new Set();
  for (const part of raw.split(',')) {
    const seg = part.trim();
    if (!seg) return null;
    const slashParts = seg.split('/');
    if (slashParts.length > 2) return null;
    const [rangePart, stepStr] = slashParts;
    let step = 1;
    if (stepStr !== undefined) {
      if (!/^\d+$/.test(stepStr)) return null;
      step = Number(stepStr);
      if (!Number.isInteger(step) || step <= 0) return null;
    }
    let start = minVal;
    let end = maxVal;
    if (rangePart === '*') {
      start = minVal;
      end = maxVal;
    } else if (/^\d+$/.test(rangePart)) {
      start = Number(rangePart);
      end = stepStr !== undefined ? maxVal : start;
    } else {
      const m = rangePart.match(/^(\d+)-(\d+)$/);
      if (!m) return null;
      start = Number(m[1]);
      end = Number(m[2]);
    }
    if (start < minVal || end > maxVal || start > end) return null;
    for (let v = start; v <= end; v += step) {
      set.add(v);
    }
  }
  return set.size > 0 ? Array.from(set).sort((a, b) => a - b) : null;
}

function isValidCronConstraint(expr, minVal, maxVal) {
  return expandCronField(expr, minVal, maxVal) !== null;
}

/**
 * Computes minimum interval in seconds between consecutive firings of a 5-field cron expression
 * over a 24-hour wrap-around cycle (returns 0 on invalid expressions).
 */
export function estimateCronIntervalSec(expr) {
  const fields = String(expr || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (fields.length !== 5) return 0;
  const [minExpr, hourExpr, domExpr, monExpr, dowExpr] = fields;
  const mins = expandCronField(minExpr, 0, 59);
  const hours = expandCronField(hourExpr, 0, 23);
  if (!mins || !hours) return 0;
  if (
    !isValidCronConstraint(domExpr, 1, 31) ||
    !isValidCronConstraint(monExpr, 1, 12) ||
    !isValidCronConstraint(dowExpr, 0, 7)
  ) {
    return 0;
  }
  const occurrences = [];
  for (const h of hours) {
    for (const m of mins) {
      occurrences.push(h * 60 + m);
    }
  }
  if (occurrences.length === 0) return 0;
  if (occurrences.length === 1) return 86400;
  let minGapMin = 1440;
  for (let i = 1; i < occurrences.length; i++) {
    minGapMin = Math.min(minGapMin, occurrences[i] - occurrences[i - 1]);
  }
  minGapMin = Math.min(minGapMin, occurrences[0] + 1440 - occurrences[occurrences.length - 1]);
  return minGapMin > 0 ? minGapMin * 60 : 0;
}

/**
 * Computes seconds until the next local-time occurrence strictly after `nowMs`
 * for a 5-field cron expression (returns 0 on invalid expressions).
 */
export function estimateNextCronRemainingSec(expr, nowMs = Date.now()) {
  const fields = String(expr || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (fields.length !== 5) return 0;
  const [minExpr, hourExpr, domExpr, monExpr, dowExpr] = fields;
  const mins = expandCronField(minExpr, 0, 59);
  const hours = expandCronField(hourExpr, 0, 23);
  const doms = expandCronField(domExpr, 1, 31);
  const mons = expandCronField(monExpr, 1, 12);
  const dowsRaw = expandCronField(dowExpr, 0, 7);
  if (!mins || !hours || !doms || !mons || !dowsRaw) return 0;

  const domWild = domExpr === '*';
  const dowWild = dowExpr === '*';
  const domSet = new Set(doms);
  const monSet = new Set(mons);
  const dowSet = new Set(dowsRaw.map((d) => (d === 7 ? 0 : d)));

  const startDate = new Date(Number(nowMs) > 0 ? Number(nowMs) : Date.now());
  const baseMs = startDate.getTime();
  const baseYear = startDate.getFullYear();
  const baseMonth = startDate.getMonth();
  const baseDay = startDate.getDate();
  const curMinOfDay = startDate.getHours() * 60 + startDate.getMinutes();

  for (let dayOffset = 0; dayOffset <= 1462; dayOffset++) {
    const dayDate = new Date(baseYear, baseMonth, baseDay + dayOffset, 0, 0, 0, 0);
    if (!monSet.has(dayDate.getMonth() + 1)) continue;
    const dom = dayDate.getDate();
    const dow = dayDate.getDay();
    const dayMatches =
      domWild && dowWild
        ? true
        : domWild
          ? dowSet.has(dow)
          : dowWild
            ? domSet.has(dom)
            : domSet.has(dom) || dowSet.has(dow);
    if (!dayMatches) continue;
    for (const h of hours) {
      for (const m of mins) {
        if (dayOffset === 0 && h * 60 + m <= curMinOfDay) continue;
        const candMs = new Date(dayDate.getFullYear(), dayDate.getMonth(), dayDate.getDate(), h, m, 0, 0).getTime();
        if (candMs > baseMs) {
          return Math.max(1, Math.ceil((candMs - baseMs) / 1000));
        }
      }
    }
  }
  return 0;
}

export function computeMinEffectiveWaitSec(intervalSec, minWaitSec) {
  const interval = Math.max(0, Number(intervalSec) || 0);
  const minW = Math.max(0, Number(minWaitSec) || 0);
  return Math.min(interval, Math.max(minW, 360));
}

function readStepCreatedEpochSec(metadataBuf) {
  if (!(metadataBuf instanceof Uint8Array) || metadataBuf.length === 0) return 0;
  try {
    const meta = parseProto(metadataBuf);
    const tsRaw = meta.get(1);
    if (!(tsRaw instanceof Uint8Array)) return 0;
    const tsSub = parseProto(tsRaw);
    const sec = Number(tsSub.get(1) || 0);
    return Number.isFinite(sec) && sec > 0 ? sec : 0;
  } catch {
    return 0;
  }
}

function escapeRegExpStr(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findLatestTaskFireEpochSec(db, hasMetadataCol, cid, stepIdx, sysCache) {
  if (!db || !hasMetadataCol || !Number.isFinite(Number(stepIdx))) return 0;
  if (!sysCache.loaded) {
    sysCache.loaded = true;
    try {
      sysCache.rows = db
        .prepare('SELECT metadata, step_payload FROM steps WHERE step_type = 101 ORDER BY idx DESC LIMIT 40')
        .all();
    } catch {
      sysCache.rows = [];
    }
  }
  if (!sysCache.rows || sysCache.rows.length === 0) return 0;
  const idxNum = Number(stepIdx);
  const exactCidNeedle = cid ? `${cid}/task-${idxNum}` : '';
  const boundaryRe = new RegExp(`(?:^|[^A-Za-z0-9_/-])task-${escapeRegExpStr(idxNum)}(?=$|[^0-9])`);
  for (const r of sysCache.rows) {
    if (!(r?.step_payload instanceof Uint8Array)) continue;
    const text = readUtf8(r.step_payload);
    if (!text) continue;
    if ((exactCidNeedle && text.includes(exactCidNeedle)) || boundaryRe.test(text)) {
      const sec = readStepCreatedEpochSec(r.metadata);
      if (sec > 0) return sec;
    }
  }
  return 0;
}

export function resolveScheduleRemainingSec({
  db = null,
  hasMetadataCol = false,
  stepIdx = 0,
  metadata = null,
  sched = null,
  cid = '',
  nowMs = Date.now(),
  sysCache = { loaded: false, rows: [] },
} = {}) {
  if (!sched || !(Number(sched.waitSec) > 0)) return 0;
  const waitSec = Number(sched.waitSec);
  const nowSec = Math.floor((Number(nowMs) > 0 ? Number(nowMs) : Date.now()) / 1000);
  if (sched.kind === 'cron') {
    if (sched.exactTiming) {
      const rem = estimateNextCronRemainingSec(sched.cronExpression, nowMs);
      return rem > 0 ? rem : waitSec;
    }
    const lastFireSec = findLatestTaskFireEpochSec(db, hasMetadataCol, cid, stepIdx, sysCache);
    if (lastFireSec > 0 && nowSec >= lastFireSec) {
      const elapsed = nowSec - lastFireSec;
      if (elapsed < waitSec) return waitSec - elapsed;
      if (elapsed < waitSec + 120) return 0;
      const mod = elapsed % waitSec;
      return mod === 0 ? waitSec : waitSec - mod;
    }
    return waitSec;
  }
  const createdSec = readStepCreatedEpochSec(metadata);
  if (createdSec > 0 && nowSec >= createdSec) {
    return Math.max(0, Math.round(createdSec + waitSec - nowSec));
  }
  return waitSec;
}

export function sanitizeInlineText(str, maxLen = 200) {
  return String(str || '')
    .replace(/`/g, "'")
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLen);
}

export function normalizeScheduleArgs(rawArgs) {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return null;
  const lowered = {};
  for (const [k, v] of Object.entries(rawArgs)) {
    lowered[String(k || '').toLowerCase()] = v;
  }
  const cleanStr = (v) => {
    if (v === undefined || v === null) return '';
    let s = String(v).trim();
    if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
      try {
        s = JSON.parse(s);
      } catch {
        s = s.slice(1, -1);
      }
    }
    return String(s || '').trim();
  };
  const durRaw = lowered.durationseconds;
  const durNum = Number(cleanStr(durRaw));
  const durationSeconds = Number.isFinite(durNum) && durNum > 0 ? Math.round(durNum) : 0;
  const cronExpression = cleanStr(lowered.cronexpression);
  const timerCondition = cleanStr(lowered.timercondition).toLowerCase();
  const exactTiming = lowered.exacttiming === true || cleanStr(lowered.exacttiming).toLowerCase() === 'true';
  const isDaemon = lowered.isdaemon === true || cleanStr(lowered.isdaemon).toLowerCase() === 'true';
  const promptPreview = sanitizeInlineText(cleanStr(lowered.prompt), 120);
  const cronIntervalSec = cronExpression ? estimateCronIntervalSec(cronExpression) : 0;
  const waitSec = durationSeconds > 0 ? durationSeconds : cronIntervalSec;
  if (waitSec <= 0) return null;
  return {
    kind: durationSeconds > 0 ? 'timer' : 'cron',
    waitSec,
    timerCondition,
    cronExpression,
    exactTiming,
    isDaemon,
    promptPreview,
  };
}

export function parseScheduleStepPayload(buf) {
  try {
    if (!buf) return null;
    const top = parseProto(buf);
    const body = top.get(5);
    if (!(body instanceof Uint8Array)) return null;
    const f5 = parseProto(body);
    const tool = f5.get(4);
    if (!(tool instanceof Uint8Array)) return null;
    const f4 = parseProto(tool);
    const toolName = readUtf8(f4.get(2)).trim();
    if (toolName !== 'schedule') return null;

    let argsObj = null;
    const rawArgsStr = readUtf8(f4.get(3)).trim();
    if (rawArgsStr) {
      try {
        argsObj = JSON.parse(rawArgsStr);
      } catch {}
    }
    if (!argsObj) {
      const fallbackArgs = {};
      for (const val of parseProtoFields(buf).get(140) || []) {
        if (!(val instanceof Uint8Array)) continue;
        for (const subVal of parseProtoFields(val).get(1) || []) {
          if (!(subVal instanceof Uint8Array)) continue;
          const kv = parseProto(subVal);
          const k = readUtf8(kv.get(1)).trim();
          const v = readUtf8(kv.get(2)).trim();
          if (k) fallbackArgs[k] = v;
        }
      }
      if (Object.keys(fallbackArgs).length > 0) argsObj = fallbackArgs;
    }
    return normalizeScheduleArgs(argsObj);
  } catch {
    return null;
  }
}

export function parseGenMetadataContextRow(data) {
  try {
    const top = parseProto(data);
    const chatRaw = top.get(1);
    const chat = chatRaw instanceof Uint8Array ? parseProto(chatRaw) : new Map();
    const usageRaw = chat.get(4);
    const usage = usageRaw instanceof Uint8Array ? parseProto(usageRaw) : new Map();
    const chatStartRaw = chat.get(9);
    const chatStart = chatStartRaw instanceof Uint8Array ? parseProto(chatStartRaw) : new Map();
    const ctxWinRaw = chatStart.get(10);
    const ctxWin = ctxWinRaw instanceof Uint8Array ? parseProto(ctxWinRaw) : new Map();
    const inTok = usage.get(2) || 0;
    const cacheRead = usage.get(5) || 0;
    const maxCtx = ctxWin.get(4) || 0;
    return { inTok, cacheRead, ctx: inTok + cacheRead, maxCtx };
  } catch {
    return { inTok: 0, cacheRead: 0, ctx: 0, maxCtx: 0 };
  }
}

/**
 * Extracts assistant prose from a `step_type = 15` (`PLANNER_RESPONSE`) protobuf
 * `step_payload` buffer (field 20 -> sub-field 8 `modifiedResponse`, falling back
 * to sub-field 1 `response`). Never reads sub-field 3 (CoT/thinking — Invariant I12).
 */
export function extractPlannerResponseTextFromStepPayload(stepPayloadBuf) {
  if (!(stepPayloadBuf instanceof Uint8Array) || stepPayloadBuf.length === 0) return '';
  try {
    const top = parseProto(stepPayloadBuf);
    const prRaw = top.get(20);
    if (!(prRaw instanceof Uint8Array) || prRaw.length === 0) return '';
    const pr = parseProto(prRaw);
    const modified = readUtf8(pr.get(8));
    if (modified) return modified;
    return readUtf8(pr.get(1));
  } catch {
    return '';
  }
}

function parseArgsJson(rawStr) {
  const s = String(rawStr || '').trim();
  if (!s) return null;
  try {
    const parsed = JSON.parse(s);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractToolFromSubFields(toolBytes) {
  if (!(toolBytes instanceof Uint8Array)) return { toolName: '', argsObj: null };
  const tc = parseProtoFields(toolBytes);
  const rawName = readUtf8(tc.get(2)?.[0]).trim();
  const toolName = rawName ? rawName.split(':').pop().trim() : '';
  const argsObj = parseArgsJson(readUtf8(tc.get(3)?.[0]));
  return { toolName, argsObj };
}

function extractRepeatedKvArgs(stepPayloadBuf) {
  const top = parseProtoFields(stepPayloadBuf);
  const rawList = top.get(140) || [];
  if (!rawList.length) return null;
  const fallback = {};
  for (const val of rawList) {
    if (!(val instanceof Uint8Array)) continue;
    const nested = parseProtoFields(val);
    for (const subVal of nested.get(1) || []) {
      if (!(subVal instanceof Uint8Array)) continue;
      const kv = parseProtoFields(subVal);
      const k = readUtf8(kv.get(1)?.[0]).trim();
      const v = readUtf8(kv.get(2)?.[0]).trim();
      if (k) fallback[k] = v;
    }
  }
  return Object.keys(fallback).length > 0 ? fallback : null;
}

export function extractToolCallFromStep(metadataBuf, stepPayloadBuf) {
  let toolName = '';
  let argsObj = null;

  if (metadataBuf) {
    const meta = parseProtoFields(metadataBuf);
    const tcRaw = meta.get(4)?.[0];
    if (tcRaw instanceof Uint8Array) {
      const parsed = extractToolFromSubFields(tcRaw);
      toolName = parsed.toolName;
      argsObj = parsed.argsObj;
    }
  }

  if ((!toolName || !argsObj) && stepPayloadBuf) {
    const top = parseProtoFields(stepPayloadBuf);
    const body = top.get(5)?.[0];
    if (body instanceof Uint8Array) {
      const f5 = parseProtoFields(body);
      const tcRaw = f5.get(4)?.[0];
      if (tcRaw instanceof Uint8Array) {
        const parsed = extractToolFromSubFields(tcRaw);
        if (!toolName && parsed.toolName) toolName = parsed.toolName;
        if (!argsObj && parsed.argsObj) argsObj = parsed.argsObj;
      }
    }
    if (!argsObj) {
      argsObj = extractRepeatedKvArgs(stepPayloadBuf);
    }
  }

  return { toolName, argsObj };
}

function resolveConversationsDir(opts = {}) {
  return (
    opts.conversationsDir ||
    process.env.ANTI_CLAUDE_CONVERSATIONS_DIR ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'conversations')
  );
}

function cleanQuotedString(v) {
  if (v === undefined || v === null) return '';
  let s = String(v).trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      s = JSON.parse(s);
    } catch {
      s = s.slice(1, -1);
    }
  }
  return String(s || '').trim();
}

function getArgIgnoreCase(argsObj, keyLower) {
  if (!argsObj || typeof argsObj !== 'object' || Array.isArray(argsObj)) return undefined;
  for (const [k, v] of Object.entries(argsObj)) {
    if (String(k || '').toLowerCase() === keyLower) return v;
  }
  return undefined;
}

function withStepsTable(cid, opts, requireCols, fn) {
  const safeCid = typeof cid === 'string' ? cid.trim() : '';
  if (!SAFE_CID_RE.test(safeCid)) return null;
  const dbPath = path.join(resolveConversationsDir(opts), `${path.basename(safeCid)}.db`);
  const meta = inspectSqliteFiles(dbPath);
  if (!meta || !getDatabaseSync()) return null;
  try {
    return withReadOnlyDb(dbPath, (db) => {
      const hasSteps = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps' LIMIT 1").get()
      );
      if (!hasSteps) return null;
      if (requireCols) {
        const cols = new Set(db.prepare('PRAGMA table_info(steps)').all().map((c) => c.name));
        if (!cols.has('idx') || !cols.has('step_type') || !cols.has('status')) return null;
      }
      return fn(db);
    });
  } catch {
    return -1;
  }
}

/**
 * Reads valid (`status > 0 && status <= 3`) checkpoint count (`step_type = 23`) from `<cid>.db`.
 * Returns `null` when DB or `steps` table is absent (e.g., synthetic tests), `-1` on read error.
 */
export function readValidCheckpointCount(cid, opts = {}) {
  return withStepsTable(cid, opts, false, (db) => {
    const row = db
      .prepare('SELECT SUM(CASE WHEN step_type = 23 AND status > 0 AND status <= 3 THEN 1 ELSE 0 END) AS cnt FROM steps')
      .get();
    return Number(row?.cnt || 0);
  });
}

/**
 * Reads completed (`step_type = 23 AND status = 3`) checkpoint count and max `idx` from `<cid>.db`.
 * Returns `null` when DB, `steps` table, or (`idx`, `step_type`, `status`) columns are absent; `-1` on read error.
 */
export function readCompletedCheckpointWatermark(cid, opts = {}) {
  return withStepsTable(cid, opts, true, (db) => {
    const row = db
      .prepare(
        'SELECT SUM(CASE WHEN step_type = 23 AND status = 3 THEN 1 ELSE 0 END) AS cnt, MAX(CASE WHEN step_type = 23 AND status = 3 THEN idx END) AS maxIdx FROM steps'
      )
      .get();
    return {
      count: Number(row?.cnt || 0),
      maxIdx: row?.maxIdx === null || row?.maxIdx === undefined ? -1 : Number(row.maxIdx),
    };
  });
}

const SUBAGENT_BLOCK_TOOLS = new Set(['invoke_subagent', 'run_workflow', 'swarm_wait', 'swarm']);
const QUIET_BOUNDARY_CACHE_MAX = 120;
const quietBoundaryCache = new Map(); // cacheKey -> { stamp, result }

function setQuietBoundaryCache(cacheKey, stamp, result) {
  if (quietBoundaryCache.has(cacheKey)) quietBoundaryCache.delete(cacheKey);
  if (quietBoundaryCache.size >= QUIET_BOUNDARY_CACHE_MAX) {
    const oldest = quietBoundaryCache.keys().next().value;
    if (oldest !== undefined) quietBoundaryCache.delete(oldest);
  }
  quietBoundaryCache.set(cacheKey, { stamp, result });
}

/**
 * Strict fail-closed quiet-boundary classifier for Auto-Compact.
 * Allows compaction ONLY when every active step (`status IN (1, 2, 8)`) is either:
 *   1. `run_command` with `IsDaemon: true`, OR
 *   2. `schedule` with `waitSec >= minWaitSec` and unconditional `timerCondition` (`''` or `'never'`)
 * AND neither the conversation nor any non-killed child conversation is currently running/busy.
 */
export function classifyQuietBoundary(cid, prefs = {}, opts = {}) {
  const safeCid = typeof cid === 'string' ? cid.trim() : '';
  if (!SAFE_CID_RE.test(safeCid)) {
    return { quiet: false, reason: 'invalid_cid', activeCount: 0, checkpointCount: 0 };
  }
  const conversationsDir = resolveConversationsDir(opts);
  const dbPath = path.resolve(conversationsDir, `${path.basename(safeCid)}.db`);
  const meta = inspectSqliteFiles(dbPath);
  if (!meta) {
    if (opts.requireDb) {
      return { quiet: false, reason: 'db_missing', activeCount: 0, checkpointCount: 0 };
    }
    return { quiet: true, reason: 'no_db', activeCount: 0, checkpointCount: 0 };
  }
  if (!getDatabaseSync()) {
    if (opts.requireDb) {
      return { quiet: false, reason: 'sqlite_unavailable', activeCount: 0, checkpointCount: 0 };
    }
    return { quiet: true, reason: 'sqlite_unavailable', activeCount: 0, checkpointCount: 0 };
  }

  const nowMs = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const timeBucket = Math.floor(nowMs / 15_000);
  const minWaitSec = clampInt(prefs?.autoCompactMinWaitSec, 60, 3600, 300);
  const sumDbPath = path.resolve(opts.summariesDbPath || path.join(path.dirname(conversationsDir), 'conversation_summaries.db'));
  const sumMeta = inspectSqliteFiles(sumDbPath);
  const cacheKey = `${dbPath}|${sumDbPath}|${opts.requireDb ? 1 : 0}|${minWaitSec}`;
  const stamp = `${meta.stamp}||${sumMeta ? sumMeta.stamp : 'missing'}||${timeBucket}`;

  const cached = quietBoundaryCache.get(cacheKey);
  if (cached && cached.stamp === stamp) {
    quietBoundaryCache.delete(cacheKey);
    quietBoundaryCache.set(cacheKey, cached);
    return { ...cached.result };
  }

  let checkpointCount = 0;
  let activeCount = 0;

  try {
    const dbOutcome = withReadOnlyDb(dbPath, (db) => {
      const hasSteps = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps' LIMIT 1").get()
      );
      if (!hasSteps) {
        return { quiet: false, reason: 'db_unreadable', activeCount: 0, checkpointCount: 0 };
      }
      const cols = new Set(db.prepare('PRAGMA table_info(steps)').all().map((c) => c.name));
      if (!cols.has('idx') || !cols.has('step_type') || !cols.has('status')) {
        return { quiet: false, reason: 'db_unreadable', activeCount: 0, checkpointCount: 0 };
      }

      const stat = db
        .prepare(
          `SELECT
             MAX(CASE WHEN step_type = 23 AND status > 0 AND status <= 3 THEN idx END) AS lastValidCpIdx,
             MAX(CASE WHEN step_type = 15 THEN idx END) AS lastPlannerIdx,
             SUM(CASE WHEN step_type = 23 AND status > 0 AND status <= 3 THEN 1 ELSE 0 END) AS checkpointCount
           FROM steps`
        )
        .get();
      checkpointCount = Number(stat?.checkpointCount || 0);
      if (
        stat?.lastValidCpIdx !== null &&
        stat?.lastValidCpIdx !== undefined &&
        Number(stat.lastValidCpIdx) > Number(stat?.lastPlannerIdx ?? -1)
      ) {
        return { quiet: false, reason: 'already_compacted', activeCount: 0, checkpointCount };
      }

      const selectCols = [
        'idx',
        'step_type',
        'status',
        cols.has('metadata') ? 'metadata' : 'NULL AS metadata',
        cols.has('step_payload') ? 'step_payload' : 'NULL AS step_payload',
      ].join(', ');
      const rows = db
        .prepare(`SELECT ${selectCols} FROM steps WHERE status IN (1, 2, 8) ORDER BY idx DESC`)
        .all();
      activeCount = rows.length;
      const sysCache = { loaded: false, rows: [] };
      const hasMetadataCol = cols.has('metadata');

      for (const row of rows) {
        const status = Number(row.status ?? 0);
        if (status === 8) {
          return { quiet: false, reason: 'waiting_approval', blockingStepIdx: row.idx, activeCount, checkpointCount };
        }
        const stepType = Number(row.step_type ?? 0);
        const { toolName, argsObj } = extractToolCallFromStep(row.metadata, row.step_payload);
        const toolLower = String(toolName || '').trim().toLowerCase();

        if (toolLower === 'run_command') {
          const rawDaemon = getArgIgnoreCase(argsObj, 'isdaemon');
          const isDaemon = rawDaemon === true || cleanQuotedString(rawDaemon).toLowerCase() === 'true';
          if (isDaemon) continue;
          return { quiet: false, reason: 'running_command', blockingStepIdx: row.idx, activeCount, checkpointCount };
        }

        if (toolLower === 'schedule') {
          const sched = normalizeScheduleArgs(argsObj);
          if (!sched) {
            return { quiet: false, reason: 'active_unknown_step', blockingStepIdx: row.idx, activeCount, checkpointCount };
          }
          if (sched.timerCondition && sched.timerCondition !== 'never') {
            return { quiet: false, reason: 'conditioned_timer', blockingStepIdx: row.idx, activeCount, checkpointCount };
          }
          if (sched.waitSec < minWaitSec) {
            return { quiet: false, reason: 'short_timer', blockingStepIdx: row.idx, activeCount, checkpointCount };
          }
          const remainingSec = resolveScheduleRemainingSec({
            db,
            hasMetadataCol,
            stepIdx: row.idx,
            metadata: row.metadata,
            sched,
            cid: safeCid,
            nowMs,
            sysCache,
          });
          const minRem = computeMinEffectiveWaitSec(sched.waitSec, minWaitSec);
          if (remainingSec < minRem) {
            return {
              quiet: false,
              reason: sched.kind === 'cron' ? 'cron_imminent' : 'short_timer',
              blockingStepIdx: row.idx,
              activeCount,
              checkpointCount,
            };
          }
          continue;
        }

        if (stepType === 15) {
          return { quiet: false, reason: 'planner_running', blockingStepIdx: row.idx, activeCount, checkpointCount };
        }
        if (stepType === 127 || SUBAGENT_BLOCK_TOOLS.has(toolLower)) {
          return { quiet: false, reason: 'active_subagent', blockingStepIdx: row.idx, activeCount, checkpointCount };
        }
        if (toolLower === 'ask_question') {
          return { quiet: false, reason: 'waiting_question', blockingStepIdx: row.idx, activeCount, checkpointCount };
        }
        if (toolLower === 'exit_plan_mode') {
          return { quiet: false, reason: 'waiting_plan_approval', blockingStepIdx: row.idx, activeCount, checkpointCount };
        }
        return { quiet: false, reason: 'active_unknown_step', blockingStepIdx: row.idx, activeCount, checkpointCount };
      }

      return null;
    });

    if (dbOutcome) {
      if (dbOutcome.reason !== 'db_unreadable') {
        setQuietBoundaryCache(cacheKey, stamp, dbOutcome);
      }
      return { ...dbOutcome };
    }
  } catch {
    return { quiet: false, reason: 'db_unreadable', activeCount: 0, checkpointCount: 0 };
  }

  if (sumMeta) {
    try {
      const sumOutcome = withReadOnlyDb(sumDbPath, (db) => {
        const hasTbl = Boolean(
          db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_summaries' LIMIT 1").get()
        );
        if (!hasTbl) return null;
        const cols = new Set(db.prepare('PRAGMA table_info(conversation_summaries)').all().map((c) => c.name));
        if (!cols.has('conversation_id') || !cols.has('status')) return null;

        const ownSelect = [
          'status',
          cols.has('killed') ? 'killed' : '0 AS killed',
        ].join(', ');
        const ownRow = db
          .prepare(`SELECT ${ownSelect} FROM conversation_summaries WHERE conversation_id = ?`)
          .get(safeCid);
        if (
          ownRow &&
          !Number(ownRow.killed || 0) &&
          ['CASCADE_RUN_STATUS_RUNNING', 'CASCADE_RUN_STATUS_BUSY', 'CASCADE_RUN_STATUS_CANCELING'].includes(
            String(ownRow.status || '')
          )
        ) {
          return { quiet: false, reason: 'cascade_running', activeCount, checkpointCount };
        }

        if (cols.has('parent_conversation_id')) {
          const killedClause = cols.has('killed') ? 'killed = 0 AND ' : '';
          const childRow = db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM conversation_summaries WHERE parent_conversation_id = ? AND ${killedClause}status IN ('CASCADE_RUN_STATUS_RUNNING', 'CASCADE_RUN_STATUS_BUSY', 'CASCADE_RUN_STATUS_CANCELING')`
            )
            .get(safeCid);
          const runningChildren = Number(childRow?.cnt || 0);
          if (runningChildren > 0) {
            return {
              quiet: false,
              reason: 'active_child_conversation',
              runningChildren,
              activeCount,
              checkpointCount,
            };
          }
        }
        return null;
      });
      if (sumOutcome) {
        setQuietBoundaryCache(cacheKey, stamp, sumOutcome);
        return { ...sumOutcome };
      }
    } catch {
      return { quiet: false, reason: 'summaries_db_unreadable', activeCount, checkpointCount };
    }
  }

  const quietRes = { quiet: true, reason: 'quiet', activeCount, checkpointCount };
  setQuietBoundaryCache(cacheKey, stamp, quietRes);
  return { ...quietRes };
}
