/**
 * Lean, fileStamp-cached SQLite metrics reader for side-panel subagent conversations.
 * Extracts model/effort, context ratio, generation tok/s, TTFT/Hold, and liveness-verified 4-state telemetry.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withReadOnlyDb } from '../../core/shared/sqlite.mjs';
import { fileStamp } from '../../vendor/agy-capsule/sqlite_cache.mjs';
import { inspectConversationBgState } from './bg-task-status.mjs';
import { parsePbMap } from './lib/proto-wire.mjs';

const HOME = os.homedir();
const ANTIGRAVITY_DIR = path.join(HOME, '.gemini', 'antigravity');
const CONVERSATIONS_DIR = path.join(ANTIGRAVITY_DIR, 'conversations');
const BRAIN_DIR = path.join(ANTIGRAVITY_DIR, 'brain');
const SUMMARIES_DB_PATH = path.join(ANTIGRAVITY_DIR, 'conversation_summaries.db');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAREN_TIER_RE = /^(.*?)\s*\((?:thinking[\s,/-]+)?(off|minimal|low|medium|high|xhigh|extra|max)(?:\s+thinking)?\)$/i;
const TIER_LABEL = {
  off: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium',
  high: 'High', xhigh: 'XHigh', extra: 'Extra', max: 'Max',
};
const DEFAULT_STALL_THRESHOLD_MS = 180_000;
const MAX_EFFECTIVE_STALL_MS = 300_000;
const ORPHAN_QUIET_MS = 15_000;
const ACTIVE_CACHE_TTL_MS = 1000;

const cache = new Map();

export function resetSubagentMetricsCache() {
  cache.clear();
}

export function readConversationSummaryLiveness(cascadeId, summariesDbPath = SUMMARIES_DB_PATH) {
  if (!cascadeId || !summariesDbPath || !UUID_RE.test(cascadeId)) return null;
  const st = statSync(summariesDbPath, { throwIfNoEntry: false });
  if (!st || !st.isFile()) return null;
  try {
    return withReadOnlyDb(summariesDbPath, (db) => {
      const hasTable = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_summaries'").get()
      );
      if (!hasTable) return null;
      const cols = new Set(db.prepare('PRAGMA table_info(conversation_summaries)').all().map((c) => c.name));
      if (!cols.has('conversation_id')) return null;

      const selectCols = [
        cols.has('status') ? 'status' : "'' AS status",
        cols.has('not_fully_idle') ? 'not_fully_idle' : '0 AS not_fully_idle',
        cols.has('killed') ? 'killed' : '0 AS killed',
      ].join(', ');

      const row = db
        .prepare(`SELECT ${selectCols} FROM conversation_summaries WHERE conversation_id = ?`)
        .get(cascadeId);
      if (!row) return null;

      const killed = Boolean(Number(row.killed || 0));
      const notFullyIdle = Boolean(Number(row.not_fully_idle || 0));
      const statusStr = String(row.status || '');
      const isRunningStatus = !killed && /RUNNING|BUSY|CANCELING/i.test(statusStr);
      return { killed, notFullyIdle, isRunningStatus };
    }, { tempCopyFallback: 'unc' });
  } catch {
    return null;
  }
}

export function inspectTaskLogActivity(cascadeId, brainDir = BRAIN_DIR, targetStepIndices = null) {
  const empty = { latestMtimeMs: 0, earliestBirthMs: 0, logCount: 0, byStep: new Map(), stampSig: '0:0:0' };
  if (!cascadeId || !brainDir || !UUID_RE.test(cascadeId)) return empty;
  const tasksDir = path.join(brainDir, cascadeId, '.system_generated', 'tasks');
  try {
    if (!existsSync(tasksDir)) return empty;
    const byStep = new Map();
    const targets = Array.isArray(targetStepIndices)
      ? targetStepIndices.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0)
      : [];
    for (const idx of targets) {
      const st = statSync(path.join(tasksDir, `task-${idx}.log`), { throwIfNoEntry: false });
      if (!st || !st.isFile()) continue;
      const mtimeMs = Math.floor(st.mtimeMs || 0);
      const birthMs = Math.floor(st.birthtimeMs || st.ctimeMs || st.mtimeMs || 0);
      byStep.set(idx, { birthMs, mtimeMs });
    }
    const names = readdirSync(tasksDir);
    let latestMtimeMs = 0;
    let earliestBirthMs = 0;
    let logCount = 0;
    for (const name of names) {
      if (!name.startsWith('task-') || !name.endsWith('.log')) continue;
      const st = statSync(path.join(tasksDir, name), { throwIfNoEntry: false });
      if (!st || !st.isFile()) continue;
      logCount += 1;
      const mtime = Math.floor(st.mtimeMs || 0);
      const birth = Math.floor(st.birthtimeMs || st.ctimeMs || st.mtimeMs || 0);
      if (mtime > latestMtimeMs) latestMtimeMs = mtime;
      if (birth > 0 && (earliestBirthMs === 0 || birth < earliestBirthMs)) {
        earliestBirthMs = birth;
      }
      const m = /^task-(\d+)\.log$/.exec(name);
      if (m) {
        const idx = Number(m[1]);
        if (!byStep.has(idx)) byStep.set(idx, { birthMs: birth, mtimeMs: mtime });
      }
    }
    const targetSig = targets
      .map((idx) => {
        const entry = byStep.get(idx);
        return entry ? `${idx}:${entry.birthMs}:${entry.mtimeMs}` : `${idx}:none`;
      })
      .join(',');
    const stampSig = `${logCount}:${latestMtimeMs}:${earliestBirthMs}|${targetSig}`;
    return { latestMtimeMs, earliestBirthMs, logCount, byStep, stampSig };
  } catch {
    return empty;
  }
}

function asBytes(v) {
  return v instanceof Uint8Array
    ? Buffer.from(v.buffer, v.byteOffset, v.byteLength)
    : Buffer.alloc(0);
}

function parseDurationSec(chat, field) {
  if (!chat.has(field)) return null;
  const f = parsePbMap(asBytes(chat.get(field)[0]));
  return (f.get(1)?.[0] || 0) + (f.get(2)?.[0] || 0) / 1e9;
}

function splitModelDisplay(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return { modelName: '', effort: '' };
  const m = PAREN_TIER_RE.exec(trimmed);
  if (m && m[1].trim()) {
    return {
      modelName: m[1].trim(),
      effort: TIER_LABEL[m[2].toLowerCase()] || m[2],
    };
  }
  return { modelName: trimmed, effort: '' };
}

function inferDefaultLimit(modelName) {
  const lower = String(modelName || '').toLowerCase();
  if (lower.includes('claude') || lower.includes('opus') || lower.includes('sonnet') || lower.includes('haiku')) return 200_000;
  if (lower.includes('flash')) return 1_000_000;
  if (lower.includes('gpt')) return 128_000;
  return 512_000;
}

function readDbSnapshot(dbPath) {
  return withReadOnlyDb(dbPath, (db) => {
    const hasGen = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='gen_metadata'").get());
    const hasSteps = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='steps'").get());

    let running = false;
    if (hasSteps) {
      const lastStep = db.prepare('SELECT status FROM steps ORDER BY idx DESC LIMIT 1').get();
      if (lastStep && (lastStep.status === 2 || lastStep.status === 8)) {
        running = true;
      }
    }

    if (!hasGen) return { hasData: false, running };
    const rows = db.prepare('SELECT data FROM gen_metadata ORDER BY idx ASC').all();
    if (!rows.length) return { hasData: false, running };

    let latest = null;
    let maxCtxLimit = 0;
    let calls = 0;

    for (const row of rows) {
      const top = parsePbMap(asBytes(row.data));
      if (!top.has(1)) continue;
      const chat = parsePbMap(asBytes(top.get(1)[0]));
      const usage = parsePbMap(asBytes(chat.get(4)?.[0]));

      const uncached = usage.get(2)?.[0] || 0;
      const cached = usage.get(5)?.[0] || 0;
      const totalOut = usage.get(3)?.[0] || 0;
      const contextTokens = uncached + cached;

      if (chat.has(9)) {
        const m9 = parsePbMap(asBytes(chat.get(9)[0]));
        if (m9.has(10)) {
          const m10 = parsePbMap(asBytes(m9.get(10)[0]));
          const lim = m10.get(4)?.[0] || 0;
          if (lim > maxCtxLimit) maxCtxLimit = lim;
        }
      }

      const rawModel = asBytes(chat.get(21)?.[0]).toString('utf8').trim()
        || asBytes(chat.get(19)?.[0]).toString('utf8').trim();
      const ttft = parseDurationSec(chat, 11);
      const streaming = parseDurationSec(chat, 12);

      if (contextTokens > 0 || totalOut > 0 || rawModel) {
        calls++;
        latest = {
          rawModel,
          contextTokens,
          totalOut,
          ttft,
          streaming,
        };
      }
    }

    if (!latest) return { hasData: false, running };

    const { modelName, effort } = splitModelDisplay(latest.rawModel);
    const maxContextTokens = maxCtxLimit > 0 ? maxCtxLimit : inferDefaultLimit(modelName);
    const pct = maxContextTokens > 0
      ? Math.max(0, Math.min(100, Math.round((latest.contextTokens / maxContextTokens) * 100)))
      : 0;

    const useStream = latest.streaming !== null && latest.streaming >= 0.15 && latest.totalOut > 0;
    const totDur = (latest.ttft || 0) + (latest.streaming || 0);
    let tps = null;
    if (useStream) {
      tps = latest.totalOut / latest.streaming;
    } else if (totDur > 0 && latest.totalOut > 0) {
      tps = latest.totalOut / totDur;
    }

    return {
      hasData: true,
      model: latest.rawModel,
      modelName,
      effort,
      contextTokens: latest.contextTokens,
      maxContextTokens,
      pct,
      tps: Number.isFinite(tps) && tps > 0 ? Math.round(tps * 10) / 10 : null,
      ttft: latest.ttft !== null ? Math.round(latest.ttft * 10) / 10 : null,
      isHold: !useStream && latest.ttft !== null,
      calls,
      running,
    };
  }, { tempCopyFallback: 'unc' });
}

export function collectSubagentMetrics(payload = {}, opts = {}) {
  const cascadeId = typeof payload?.cascadeId === 'string' ? payload.cascadeId.trim() : '';
  if (!UUID_RE.test(cascadeId)) {
    return { ok: false, error: 'invalid_cascade_id' };
  }
  const conversationsDir = opts.conversationsDir || CONVERSATIONS_DIR;
  const brainDir = 'brainDir' in opts ? opts.brainDir : BRAIN_DIR;
  const summariesDbPath = 'summariesDbPath' in opts ? opts.summariesDbPath : SUMMARIES_DB_PATH;
  const nowMs = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const stallThresholdMs =
    Number(opts.stallThresholdMs) > 0 ? Number(opts.stallThresholdMs) : DEFAULT_STALL_THRESHOLD_MS;

  const dbPath = path.join(conversationsDir, `${cascadeId}.db`);
  const dbStamp = fileStamp(dbPath);
  if (!dbStamp || dbStamp.size === 0n) {
    return {
      ok: true,
      cascadeId,
      hasData: false,
      running: false,
      llmRunning: false,
      state: 'done',
      activeBgCount: 0,
      silentMs: 0,
      bgTasks: [],
    };
  }
  const walStamp = fileStamp(`${dbPath}-wal`);
  const sumStamp = summariesDbPath ? fileStamp(summariesDbPath) : null;
  const sumWalStamp = summariesDbPath ? fileStamp(`${summariesDbPath}-wal`) : null;
  const bgState = inspectConversationBgState(cascadeId, { conversationsDir });
  const rawBgTasks = !bgState?.degraded && Array.isArray(bgState?.tasks)
    ? bgState.tasks.filter((t) => t && t.isDaemon !== true && t.kind !== 'timer')
    : [];
  const targetStepIndices = rawBgTasks.map((t) => t.stepIdx);
  const logActivity = inspectTaskLogActivity(cascadeId, brainDir, targetStepIndices);

  const stampKey = [
    dbStamp.key,
    walStamp && walStamp.size > 0n ? walStamp.key : 'no-wal',
    sumStamp ? sumStamp.key : 'no-sum',
    sumWalStamp && sumWalStamp.size > 0n ? sumWalStamp.key : 'no-sum-wal',
    logActivity.stampSig,
    stallThresholdMs,
  ].join('|');

  const cacheKey = `${conversationsDir}|${brainDir || ''}|${summariesDbPath || ''}|${cascadeId}`;
  const cached = cache.get(cacheKey);
  const activeExpired =
    cached?.value?.activeBgCount > 0 && Math.abs(nowMs - cached.cachedAtNow) >= ACTIVE_CACHE_TTL_MS;
  if (cached && cached.key === stampKey && !activeExpired) {
    return cached.value;
  }

  try {
    const snap = readDbSnapshot(dbPath);
    const summary = readConversationSummaryLiveness(cascadeId, summariesDbPath);

    const llmRunning = Boolean(snap.running && !summary?.killed);
    const dbMtimeMs = Math.floor(dbStamp.mtimeMs || 0);
    const walMtimeMs = walStamp && walStamp.size > 0n ? Math.floor(walStamp.mtimeMs || 0) : 0;
    const lastDbOrWalMtimeMs = Math.max(dbMtimeMs, walMtimeMs);
    const isOrphaned = Boolean(
      !llmRunning &&
      rawBgTasks.length > 0 &&
      summary &&
      (summary.killed || (!summary.notFullyIdle && !summary.isRunningStatus && (nowMs - lastDbOrWalMtimeMs) > ORPHAN_QUIET_MS))
    );

    let liveBgTasks = [];
    if (!summary?.killed && !isOrphaned && rawBgTasks.length > 0) {
      liveBgTasks = rawBgTasks.map((task) => {
        const stepLog = logActivity.byStep.get(task.stepIdx) || null;
        const singleFallbackBirth = !stepLog && rawBgTasks.length === 1 && logActivity.logCount === 1
          ? logActivity.earliestBirthMs
          : 0;
        const startedAtMs = Number(task.startedAtMs || 0)
          || stepLog?.birthMs
          || singleFallbackBirth
          || dbMtimeMs
          || nowMs;
        const taskLogMtimeMs = stepLog
          ? stepLog.mtimeMs
          : (logActivity.byStep.size === 0 ? logActivity.latestMtimeMs : (rawBgTasks.length === 1 && logActivity.logCount === 1 ? logActivity.latestMtimeMs : 0));
        const lastActivityMs = Math.max(
          lastDbOrWalMtimeMs,
          Number(task.updatedAtMs || 0),
          taskLogMtimeMs || 0,
        );
        const silentMs = Math.max(0, nowMs - lastActivityMs);
        const elapsedMs = Math.max(0, nowMs - startedAtMs);
        const timeoutMs = Number(task.notificationTimeoutSec || 0) * 1000;
        const effectiveStaleMs = Math.min(Math.max(stallThresholdMs, timeoutMs), MAX_EFFECTIVE_STALL_MS);
        const isStale = silentMs >= effectiveStaleMs;
        return {
          stepIdx: task.stepIdx,
          kind: task.kind,
          toolName: task.toolName,
          detail: task.detail,
          notificationTimeoutSec: task.notificationTimeoutSec || 0,
          startedAtMs,
          lastActivityMs,
          elapsedMs,
          silentMs,
          effectiveStaleMs,
          isStale,
        };
      });
    }

    const state = llmRunning
      ? 'running'
      : liveBgTasks.some((t) => t.isStale)
        ? 'stale'
        : liveBgTasks.length > 0
          ? 'bg-running'
          : 'done';
    const running = state === 'running' || state === 'bg-running';
    const maxSilentMs = liveBgTasks.length > 0 ? Math.max(...liveBgTasks.map((t) => t.silentMs)) : 0;
    const hasData = Boolean(snap.hasData || state !== 'done');

    const value = {
      ok: true,
      cascadeId,
      ...snap,
      hasData,
      running,
      llmRunning,
      state,
      activeBgCount: liveBgTasks.length,
      silentMs: maxSilentMs,
      serverNowMs: nowMs,
      bgTasks: liveBgTasks,
    };
    cache.delete(cacheKey);
    cache.set(cacheKey, { key: stampKey, cachedAtNow: nowMs, value });
    if (cache.size > 24) cache.delete(cache.keys().next().value);
    return value;
  } catch (err) {
    return cached?.value || { ok: false, error: String(err?.message || err) };
  }
}
