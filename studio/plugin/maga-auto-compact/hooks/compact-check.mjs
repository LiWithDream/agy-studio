/**
 * Synchronous, zero-external-dep Antigravity `Stop` Hook & CLI for MAGA Auto-Compact.
 * - Reads active work, checkpoints, child-conversation status and context usage from SQLite.
 * - Never installs a `PreToolUse` hook (zero permission-merge interference / zero write races).
 * - Writes isolated per-conversation requests (`auto-compact-requests/<cid>.json`), respecting
 *   active 30s claim leases so concurrent UI consumption never encounters CAS loss.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AUTO_COMPACT_FIXED_MIN_WAIT_SEC as FIXED_MIN_WAIT_SEC, AUTO_COMPACT_DEFAULT_THRESHOLD_PCT,
  extractToolCallFromStep, extractPlannerResponseTextFromStepPayload, hasActiveChildConversations, isDaemonCommand,
  findHallucinatedSystemTailIndex, getDatabaseSync, getSafeCid, maybeSpawnHookDaemon, parseGenMetadataContextRow,
  parseProtoFieldsLast as parseProto, parseScheduleStepPayload, readJsonSafe, readUtf8,
  resolveScheduleRemainingSec, sanitizeAutoCompactThresholds, sanitizeAutoCompactTriggers, serveHookDaemon, sha1Short, withReadOnlyDb,
  writeJsonAtomic as writeAtomicJson,
} from './core.gen.mjs';

export {
  computeMinEffectiveWaitSec, estimateCronIntervalSec, estimateNextCronRemainingSec, normalizeScheduleArgs,
  findHallucinatedSystemTailIndex, parseScheduleStepPayload, resolveScheduleRemainingSec,
} from './core.gen.mjs';

const REQUEST_TTL_MS = 5 * 60 * 1000;
const COOLDOWN_MS = 120 * 1000;
const MAX_AUTO_PER_SESSION = 12;
const MAX_DIR_FILES = 32;
const MAX_DIR_AGE_MS = 24 * 60 * 60 * 1000;
const LOCK_STALE_MS = 5000;
const SLEEP_BUF = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

function withRequestLock(reqFile, fn, { now = Date.now(), maxWaitMs = 200 } = {}) {
  if (!reqFile) return fn();
  const lockPath = `${reqFile}.lock`;
  try { fs.mkdirSync(path.dirname(reqFile), { recursive: true }); } catch { return {}; }
  let acquired = false;
  const deadline = Date.now() + maxWaitMs;
  for (let attempt = 0; attempt < 25; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try { fs.writeSync(fd, `${process.pid}:${now}\n`); } finally { fs.closeSync(fd); }
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') break;
      try {
        const st = fs.statSync(lockPath, { throwIfNoEntry: false });
        if (st && Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(lockPath, { force: true });
          continue;
        }
      } catch {}
      if (Date.now() >= deadline) break;
      if (SLEEP_BUF) {
        try { Atomics.wait(SLEEP_BUF, 0, 0, 8); } catch {}
      }
    }
  }
  if (!acquired) return {};
  try {
    return fn();
  } finally {
    try { fs.rmSync(lockPath, { force: true }); } catch {}
  }
}

export const DEFAULT_PREFS = {
  autoCompactMode: 'semi',
  autoCompactThresholdPct: AUTO_COMPACT_DEFAULT_THRESHOLD_PCT,
  autoCompactMinWaitSec: FIXED_MIN_WAIT_SEC,
  autoCompactHighWaterPct: AUTO_COMPACT_DEFAULT_THRESHOLD_PCT,
  autoCompactHighWaterTokens: 0,
  autoCompactEosLeakGuard: false,
  autoCompactTriggers: { longTimer: true, modelRequest: false, highWater: true },
};

function pruneDirFiles(dir, { maxFiles = MAX_DIR_FILES, maxAgeMs = MAX_DIR_AGE_MS, pruneNow = Date.now() } = {}) {
  try {
    if (!dir || !fs.existsSync(dir)) return;
    const alive = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      const full = path.join(dir, ent.name);
      try {
        const st = fs.statSync(full);
        if (pruneNow - st.mtimeMs > maxAgeMs) {
          fs.rmSync(full, { force: true });
        } else {
          alive.push({ full, mtimeMs: st.mtimeMs });
        }
      } catch {}
    }
    if (alive.length > maxFiles) {
      alive.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const item of alive.slice(0, alive.length - maxFiles)) {
        try { fs.rmSync(item.full, { force: true }); } catch {}
      }
    }
  } catch {}
}

function resolvePaths(opts = {}) {
  const stateDir =
    opts.stateDir || process.env.ANTI_CLAUDE_STATE_DIR ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'anti-claude');
  const conversationsDir =
    opts.conversationsDir || process.env.ANTI_CLAUDE_CONVERSATIONS_DIR ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'conversations');
  return {
    stateDir, conversationsDir,
    prefsFile: opts.studioPrefsFile || path.join(stateDir, 'studio-prefs.json'),
    userConfigFile: opts.userConfigFile || path.join(stateDir, 'user', 'config.json'),
    requestsDir: opts.requestsDir || path.join(stateDir, 'auto-compact-requests'),
    pluginDataDir: opts.pluginDataDir || process.env.PLUGIN_DATA || path.join(stateDir, 'auto-compact-data'),
  };
}

function loadPrefs(prefsFile) {
  const raw = readJsonSafe(prefsFile, {}) || {};
  return {
    ...DEFAULT_PREFS,
    autoCompactMode: ['off', 'semi', 'auto'].includes(raw.autoCompactMode)
      ? raw.autoCompactMode
      : DEFAULT_PREFS.autoCompactMode,
    ...sanitizeAutoCompactThresholds(raw, DEFAULT_PREFS),
    autoCompactTriggers: sanitizeAutoCompactTriggers(raw.autoCompactTriggers, DEFAULT_PREFS),
  };
}

function meetsUnifiedThreshold(ctxSnap, prefs) {
  return (prefs.autoCompactHighWaterTokens >= 120000 && Number(ctxSnap.ctx || 0) >= prefs.autoCompactHighWaterTokens) ||
    (prefs.autoCompactHighWaterPct >= 65 && Number(ctxSnap.ctxPct || 0) >= prefs.autoCompactHighWaterPct);
}

function readContextLimitConfig(userConfigFile) {
  const cfg = readJsonSafe(userConfigFile, null);
  const override = Number(cfg?.contextLimitOverride) > 0 ? Number(cfg.contextLimitOverride) : 0;
  const fallback = Number(cfg?.contextLimit) > 0 ? Number(cfg.contextLimit) : 256000;
  return { override, fallback };
}

/**
 * Reads active steps and context from the conversation's read-only SQLite database.
 */
export function readConversationContextSnapshot(cid, opts = {}) {
  const safeCid = getSafeCid(cid);
  if (!safeCid) return null;
  const nowMs = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const { conversationsDir, userConfigFile } = resolvePaths(opts);
  const dbPath = path.join(conversationsDir, `${safeCid}.db`);
  if (!fs.existsSync(dbPath) || !getDatabaseSync()) return null;

  try {
    return withReadOnlyDb(dbPath, (db) => {
      // 1. Child / subagent conversation exclusion (matches metrics-db.mjs:247-253)
      try {
        const trajRow = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get();
        if (trajRow?.data) {
          const meta = parseProto(trajRow.data), parentId = readUtf8(meta.get(5)).trim();
          const rootId = readUtf8(meta.get(6)).trim();
          if (parentId || (rootId && rootId !== safeCid)) return { isChild: true, alreadyCompacted: false };
        }
      } catch {}

      // 2. Checkpoint anti-loop (ignore failed checkpoints with status > 3)
      const stepStat = db
        .prepare(
          `SELECT
             MAX(CASE WHEN step_type = 23 AND status > 0 AND status <= 3 THEN idx END) AS lastValidCpIdx,
             MAX(CASE WHEN step_type = 15 THEN idx END) AS lastPlannerIdx,
             SUM(CASE WHEN step_type = 23 AND status > 0 AND status <= 3 THEN 1 ELSE 0 END) AS checkpointCount,
             SUM(CASE WHEN step_type = 23 AND status = 3 THEN 1 ELSE 0 END) AS completedCheckpointCount,
             MAX(idx) AS lastStepIdx
           FROM steps`
        )
        .get();
      const lastValidCpIdx = stepStat?.lastValidCpIdx ?? null;
      const lastPlannerIdx = stepStat?.lastPlannerIdx ?? -1;
      const checkpointCount = Number(stepStat?.checkpointCount || 0);
      const completedCheckpointCount = Number(stepStat?.completedCheckpointCount || 0);
      const lastStepIdx = Number(stepStat?.lastStepIdx ?? -1);
      if (lastValidCpIdx !== null && lastValidCpIdx > lastPlannerIdx) {
        return {
          isChild: false, alreadyCompacted: true, lastCpIdx: lastValidCpIdx, lastPlannerIdx,
          checkpointCount, completedCheckpointCount, lastStepIdx,
        };
      }

      // 3. Scan all active steps, including recurring timers from earlier turns.
      let activeTimer = null, minScheduleRemainingSec = Infinity, hasActiveWaitOrWork = false;
      const stepCols = new Set(db.prepare('PRAGMA table_info(steps)').all().map((c) => c.name));
      const hasMetadataCol = stepCols.has('metadata');
      const metadata = hasMetadataCol ? 'metadata' : 'NULL AS metadata';
      const payload = stepCols.has('step_payload') ? 'step_payload' : 'NULL AS step_payload';
      const rows = db.prepare(
        `SELECT idx, step_type, status, ${metadata}, ${payload} FROM steps WHERE status IN (1, 2, 8, 11) ORDER BY idx DESC`
      ).all();
      const sysCache = { loaded: false, rows: [] };
      for (const row of rows) {
        // Stop can run before the current planner response is marked complete.
        if (row.step_type === 15) continue;
        if (row.status === 8) {
          hasActiveWaitOrWork = true;
          continue;
        }
        const { toolName, argsObj } = extractToolCallFromStep(row.metadata, row.step_payload);
        const tool = toolName.toLowerCase();
        if (tool === 'run_command' && isDaemonCommand(argsObj)) continue;
        hasActiveWaitOrWork = true;
        if (row.step_type !== 132) continue;
        const parsed = parseScheduleStepPayload(row.step_payload);
        if (!parsed || (parsed.timerCondition && parsed.timerCondition !== 'never')) continue;
        const remainingSec = resolveScheduleRemainingSec({
          db, hasMetadataCol, stepIdx: row.idx, metadata: row.metadata, sched: parsed, cid: safeCid, nowMs,
          sysCache,
        });
        minScheduleRemainingSec = Math.min(minScheduleRemainingSec, remainingSec);
        if (!activeTimer || parsed.waitSec > activeTimer.waitSec) {
          activeTimer = { stepIdx: row.idx, ...parsed, remainingSec };
        }
      }

      hasActiveWaitOrWork ||= hasActiveChildConversations(safeCid, {
        conversationsDir, summariesDbPath: opts.summariesDbPath,
      }).active;

      // 4. Context usage from gen_metadata (inTok + cacheRead, matching metrics-db.mjs:164)
      const genRows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx DESC LIMIT 5').all();
      let matchedGen = null;
      for (const row of genRows) {
        const parsed = parseGenMetadataContextRow(row.data);
        if (parsed.ctx > 0) { matchedGen = { idx: row.idx, ...parsed }; break; }
      }
      if (!matchedGen) return null;

      const { override, fallback } = readContextLimitConfig(userConfigFile);
      const limit = override > 0 ? override : matchedGen.maxCtx > 0 ? matchedGen.maxCtx : fallback;
      const ctxPct = limit > 0 ? Math.round((matchedGen.ctx / limit) * 100) : 0;

      // 5. EOS role-crossover leak check on latest PLANNER_RESPONSE (fail-soft if step_payload column missing)
      let eosLeakDetected = false, eosLeakLines = 0;
      if (Number(lastPlannerIdx) >= 0) {
        try {
          const plannerRow = db.prepare('SELECT step_payload FROM steps WHERE idx = ? LIMIT 1')
            .get(Number(lastPlannerIdx));
          const plannerText = extractPlannerResponseTextFromStepPayload(plannerRow?.step_payload);
          if (plannerText) {
            const leak = findHallucinatedSystemTailIndex(plannerText);
            eosLeakDetected = Boolean(leak?.matched);
            eosLeakLines = Number(leak?.leakedLines || 0);
          }
        } catch {}
      }

      return {
        isChild: false, alreadyCompacted: false, ctx: matchedGen.ctx, limit, ctxPct, lastGenIdx: matchedGen.idx,
        checkpointCount, completedCheckpointCount, lastStepIdx, activeTimer, hasActiveWaitOrWork, eosLeakDetected, eosLeakLines,
        ...(Number.isFinite(minScheduleRemainingSec) ? { minScheduleRemainingSec } : {}),
      };
    }, { timeoutMs: 30 });
  } catch {
    return null;
  }
}

/* ---- Hook & CLI Evaluation ---- */

export function evaluateCompactHookEvent(payload = {}, opts = {}) {
  if (!payload || typeof payload !== 'object') return {};
  const eventName = String(payload.hookEventName || '');
  if (eventName !== 'Stop') return {};
  if (String(payload.terminationReason || '') !== 'NO_TOOL_CALL') return {};

  const cid = getSafeCid(payload.conversationId);
  if (!cid) return {};
  if (payload.isSubagent === true) return {};
  const rawParent = String(payload.parentConversationId || payload.parent_conversation_id || '').trim();
  if (rawParent && rawParent !== cid) return {};

  const { prefsFile, requestsDir } = resolvePaths(opts);
  const prefs = loadPrefs(prefsFile);
  if (prefs.autoCompactMode === 'off') return {};

  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const ctxSnap = opts.ctxSnapshot !== undefined ? opts.ctxSnapshot : readConversationContextSnapshot(cid, { ...opts, now });
  if (!ctxSnap || ctxSnap.isChild || ctxSnap.alreadyCompacted || !meetsUnifiedThreshold(ctxSnap, prefs)) return {};

  const timer = ctxSnap.activeTimer;
  const remainingSec = timer?.remainingSec ?? timer?.waitSec ?? 0;
  const effectiveRemainingSec = Math.min(remainingSec, ctxSnap.minScheduleRemainingSec ?? remainingSec);
  let kind = '', reason = '', waitSec = 0;
  if (prefs.autoCompactTriggers.longTimer && timer && timer.waitSec >= FIXED_MIN_WAIT_SEC &&
      effectiveRemainingSec >= FIXED_MIN_WAIT_SEC) {
    kind = 'long_timer';
    waitSec = timer.waitSec;
    reason = `Active ${Math.round(waitSec / 60)}m timer (${timer.kind}) at ${ctxSnap.ctxPct}% context`;
  }
  if (!kind && prefs.autoCompactTriggers.highWater && !ctxSnap.hasActiveWaitOrWork && !timer) {
    kind = 'high_water';
    const cap = prefs.autoCompactHighWaterTokens;
    reason = cap >= 120000 && Number(ctxSnap.ctx || 0) >= cap
      ? `Context reached ${Math.round(ctxSnap.ctx / 1000)}k tokens (>= ${Math.round(cap / 1000)}k cap, ${ctxSnap.ctxPct}%)`
      : `Context reached ${ctxSnap.ctxPct}% (>= ${prefs.autoCompactHighWaterPct}%)`;
  }
  if (!kind) return {};

  const reqFile = path.join(requestsDir, `${cid}.json`);
  return withRequestLock(
    reqFile,
    () => {
      const existingReq = readJsonSafe(reqFile, null);
      const open = existingReq && existingReq.consumed !== true && existingReq.dismissed !== true;
      if (open && Number(existingReq.claimExpiresAt || 0) > now) return {};
      const completedCheckpointCount = Number(ctxSnap.completedCheckpointCount || 0);
      const softHandoffGate = prefs.autoCompactMode === 'auto' && completedCheckpointCount >= 2;
      if (softHandoffGate && existingReq?.softHandoffGate &&
          existingReq.completedCheckpointCount === completedCheckpointCount) return {};
      if (existingReq?.consumed && existingReq.verified === false) return {};
      const late = existingReq?.verified === 'unconfirmed' &&
        completedCheckpointCount > Number(existingReq.preCommitCpCount || 0);
      const ledgerAutoCount = Number(existingReq?.autoCount || 0) + Number(late);
      const ledgerLastCommittedAt = Number(existingReq?.lastCommittedAt || 0);
      const ledgerBackoffUntil = Number(existingReq?.backoffUntil || 0);
      const ledgerLastCommittedGenIdx = Number(existingReq?.lastCommittedGenIdx || 0);
      if (ledgerBackoffUntil > now) return {};
      const lastGenIdx = Number(ctxSnap.lastGenIdx || 0);
      if (lastGenIdx > 0 && lastGenIdx === ledgerLastCommittedGenIdx) return {};

      const fresh = (ts, ttl) => Number(ts) > 0 && now - Number(ts) < ttl;
      const active = open && fresh(existingReq.ts, REQUEST_TTL_MS);
      const gen = Number(existingReq?.genIdx || 0);
      if (lastGenIdx > 0 && lastGenIdx === gen) {
        if (active || (existingReq.dismissed === true && fresh(existingReq.dismissedAt, REQUEST_TTL_MS))) return {};
      }
      const isRefreshingActiveReq = active && lastGenIdx > gen;
      if (!isRefreshingActiveReq && (ledgerAutoCount >= MAX_AUTO_PER_SESSION || fresh(ledgerLastCommittedAt, COOLDOWN_MS))) return {};

      const reqObj = {
        schema: 2, schemaVersion: 2, id: sha1Short(`${cid}:${kind}:${lastGenIdx}:${now}`, 16), cid, kind,
        mode: prefs.autoCompactMode, reason, ctxPct: Number(ctxSnap.ctxPct || 0),
        ctxTokens: Number(ctxSnap.ctx || 0), limitTokens: Number(ctxSnap.limit || 256000), waitSec,
        genIdx: lastGenIdx, lastStepIdx: Number(ctxSnap.lastStepIdx ?? -1),
        completedCheckpointCount, softHandoffGate,
        preCommitCpCount: Number(ctxSnap.checkpointCount || 0), autoCount: ledgerAutoCount,
        lastCommittedAt: ledgerLastCommittedAt, lastCommittedGenIdx: ledgerLastCommittedGenIdx,
        backoffUntil: ledgerBackoffUntil, blockedReason: '', ts: now, consumed: false, dismissed: false,
      };

      writeAtomicJson(reqFile, reqObj);
      pruneDirFiles(requestsDir, { maxFiles: MAX_DIR_FILES, pruneNow: now });

      return {};
    },
    { now }
  );
}

export function requestAutoCompact() {
  return { ok: true, status: 'disabled', reason: 'model_request_retired' };
}

export function clearCompactState(params = {}, opts = {}) {
  const { requestsDir, pluginDataDir } = resolvePaths(opts);
  const cid = getSafeCid(params.cid);
  if (!cid) return { ok: false, error: 'invalid_cid' };
  const reqFile = path.join(requestsDir, `${cid}.json`);
  const convFile = path.join(pluginDataDir, `${cid}.json`);
  try { fs.rmSync(reqFile, { force: true }); } catch {}
  try { fs.rmSync(convFile, { force: true }); } catch {}
  return { ok: true, cid };
}

/* ---- CLI Entrypoint ---- */

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2), next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      out[key] = next;
      i += 1;
    } else {
      out[key] = true;
    }
  }
  return out;
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const realpathNative = fs.realpathSync.native || fs.realpathSync;
  const norm = (p) => (process.platform === 'win32' ? String(p).toLowerCase() : String(p));
  const canon = (p) => {
    try { return norm(realpathNative(p)); } catch { return norm(path.resolve(p)); }
  };
  try {
    return canon(fileURLToPath(import.meta.url)) === canon(path.resolve(process.argv[1]));
  } catch {
    return false;
  }
})();
function evaluateCompactRaw(raw) {
  let payload = null;
  try { payload = String(raw || '').trim() ? JSON.parse(String(raw)) : null; } catch { payload = null; }
  const out = payload ? evaluateCompactHookEvent(payload) : {};
  return `${JSON.stringify(out)}\n`;
}

if (isMain) {
  const entryScript = fileURLToPath(import.meta.url);
  if (process.argv.includes('--daemon')) {
    serveHookDaemon({
      hookId: 'compact-check',
      entryScript,
      fingerprintFiles: [path.resolve(path.dirname(entryScript), 'core.gen.mjs')],
      evaluateRaw: evaluateCompactRaw,
    });
  } else {
    (async () => {
      const cli = parseCliArgs(process.argv.slice(2));
      if (cli.request) {
        process.stdout.write(`${JSON.stringify(requestAutoCompact())}\n`);
      } else if (cli.clear) {
        process.stdout.write(`${JSON.stringify(clearCompactState({ cid: cli.cid || '' }))}\n`);
      } else {
        let raw = '';
        for await (const chunk of process.stdin) raw += chunk;
        process.stdout.write(evaluateCompactRaw(raw));
        maybeSpawnHookDaemon({ hookId: 'compact-check', entryScript });
      }
    })();
  }
}
