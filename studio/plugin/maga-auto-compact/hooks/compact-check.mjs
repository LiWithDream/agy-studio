/**
 * Synchronous, zero-external-dep Antigravity `Stop` Hook & CLI for MAGA Auto-Compact.
 * - Inspects read-only SQLite `steps` (`step_type = 132` with running `status > 0 && status < 3`)
 *   for active `schedule` timers, `step_type = 23` checkpoints, `trajectory_metadata_blob`
 *   for child-conversation exclusion, and `gen_metadata` for ring-matched `ctxPct`.
 * - Never installs a `PreToolUse` hook (zero permission-merge interference / zero write races).
 * - Writes isolated per-conversation requests (`auto-compact-requests/<cid>.json`), respecting
 *   active 30s claim leases so concurrent UI consumption never encounters CAS loss.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  clampInt,
  computeMinEffectiveWaitSec,
  extractPlannerResponseTextFromStepPayload,
  findHallucinatedSystemTailIndex,
  getDatabaseSync,
  getSafeCid,
  parseGenMetadataContextRow,
  parseProtoFieldsLast as parseProto,
  parseScheduleStepPayload,
  readJsonSafe,
  readUtf8,
  resolveScheduleRemainingSec,
  sanitizeInlineText,
  sha1Short,
  withReadOnlyDb,
  writeJsonAtomic as writeAtomicJson,
} from './core.gen.mjs';

export {
  computeMinEffectiveWaitSec,
  estimateCronIntervalSec,
  estimateNextCronRemainingSec,
  normalizeScheduleArgs,
  parseScheduleStepPayload,
  resolveScheduleRemainingSec,
} from './core.gen.mjs';

const REQUEST_TTL_MS = 5 * 60 * 1000;
const MODEL_REQUEST_TTL_MS = 10 * 60 * 1000;
const COOLDOWN_MS = 120 * 1000;
const MAX_AUTO_PER_SESSION = 12;
const MAX_DIR_FILES = 32;
const MAX_CONV_STATE_FILES = 256;
const MAX_DIR_AGE_MS = 24 * 60 * 60 * 1000;
const LOCK_STALE_MS = 5000;
const SLEEP_BUF = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

function withRequestLock(reqFile, fn, { now = Date.now(), maxWaitMs = 200 } = {}) {
  if (!reqFile) return fn();
  const lockPath = `${reqFile}.lock`;
  fs.mkdirSync(path.dirname(reqFile), { recursive: true });
  let acquired = false;
  const deadline = Date.now() + maxWaitMs;
  for (let attempt = 0; attempt < 25; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeSync(fd, `${process.pid}:${now}\n`);
      } finally {
        fs.closeSync(fd);
      }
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
        try {
          Atomics.wait(SLEEP_BUF, 0, 0, 8);
        } catch {}
      }
    }
  }
  try {
    return fn();
  } finally {
    if (acquired) {
      try {
        fs.rmSync(lockPath, { force: true });
      } catch {}
    }
  }
}

export const DEFAULT_PREFS = {
  autoCompactMode: 'semi',
  autoCompactThresholdPct: 50,
  autoCompactMinWaitSec: 300,
  autoCompactHighWaterPct: 0,
  autoCompactHighWaterTokens: 0,
  autoCompactEosLeakGuard: true,
  autoCompactTriggers: { longTimer: true, modelRequest: true, highWater: false },
};

function sanitizeHighWaterPct(val, fallback) {
  if (val === null || val === undefined || val === '') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  const rounded = Math.round(n);
  if (rounded <= 0) return 0;
  return Math.max(65, Math.min(95, rounded));
}

function sanitizeHighWaterTokens(val, fallback) {
  if (val === null || val === undefined || val === '') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  const rounded = Math.round(n);
  if (rounded <= 0) return 0;
  return Math.max(120000, Math.min(800000, rounded));
}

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
        try {
          fs.rmSync(item.full, { force: true });
        } catch {}
      }
    }
  } catch {}
}

function resolvePaths(opts = {}) {
  const stateDir =
    opts.stateDir ||
    process.env.ANTI_CLAUDE_STATE_DIR ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'anti-claude');
  const conversationsDir =
    opts.conversationsDir ||
    process.env.ANTI_CLAUDE_CONVERSATIONS_DIR ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'conversations');
  return {
    stateDir,
    conversationsDir,
    prefsFile: opts.studioPrefsFile || path.join(stateDir, 'studio-prefs.json'),
    userConfigFile: opts.userConfigFile || path.join(stateDir, 'user', 'config.json'),
    requestsDir: opts.requestsDir || path.join(stateDir, 'auto-compact-requests'),
    pluginDataDir: opts.pluginDataDir || process.env.PLUGIN_DATA || path.join(stateDir, 'auto-compact-data'),
  };
}

function loadPrefs(prefsFile) {
  const raw = readJsonSafe(prefsFile, {}) || {};
  const trRaw = raw.autoCompactTriggers && typeof raw.autoCompactTriggers === 'object' ? raw.autoCompactTriggers : {};
  return {
    autoCompactMode: ['off', 'semi', 'auto'].includes(raw.autoCompactMode)
      ? raw.autoCompactMode
      : DEFAULT_PREFS.autoCompactMode,
    autoCompactThresholdPct: clampInt(
      raw.autoCompactThresholdPct,
      25,
      85,
      DEFAULT_PREFS.autoCompactThresholdPct
    ),
    autoCompactMinWaitSec: clampInt(raw.autoCompactMinWaitSec, 60, 3600, DEFAULT_PREFS.autoCompactMinWaitSec),
    autoCompactHighWaterPct: sanitizeHighWaterPct(raw.autoCompactHighWaterPct, DEFAULT_PREFS.autoCompactHighWaterPct),
    autoCompactHighWaterTokens: sanitizeHighWaterTokens(
      raw.autoCompactHighWaterTokens,
      DEFAULT_PREFS.autoCompactHighWaterTokens
    ),
    autoCompactEosLeakGuard:
      typeof raw.autoCompactEosLeakGuard === 'boolean'
        ? raw.autoCompactEosLeakGuard
        : DEFAULT_PREFS.autoCompactEosLeakGuard,
    autoCompactTriggers: {
      longTimer: typeof trRaw.longTimer === 'boolean' ? trRaw.longTimer : true,
      modelRequest: typeof trRaw.modelRequest === 'boolean' ? trRaw.modelRequest : true,
      highWater: typeof trRaw.highWater === 'boolean' ? trRaw.highWater : false,
    },
  };
}

function defaultConvState() {
  return {
    lastRequestedGenIdx: 0,
    lastRequestedAt: 0,
    autoCount: 0,
    pendingModelRequest: null,
    eosLeakPoisonedCpCount: -1,
  };
}

function loadConvState(pluginDataDir, cid) {
  if (!cid) return { convFile: '', conv: defaultConvState() };
  const convFile = path.join(pluginDataDir, `${cid}.json`);
  const conv = { ...defaultConvState(), ...(readJsonSafe(convFile, null) || {}) };
  return { convFile, conv };
}

function persistConvState(convFile, conv, pluginDataDir, now) {
  if (!convFile) return;
  writeAtomicJson(convFile, conv);
  pruneDirFiles(pluginDataDir, { maxFiles: MAX_CONV_STATE_FILES, pruneNow: now });
}

/* ---- Cron Interval Estimation (Minimum Gap With Wrap-Around) ---- */

function readContextLimitConfig(userConfigFile) {
  const cfg = readJsonSafe(userConfigFile, null);
  const override = Number(cfg?.contextLimitOverride) > 0 ? Number(cfg.contextLimitOverride) : 0;
  const fallback = Number(cfg?.contextLimit) > 0 ? Number(cfg.contextLimit) : 256000;
  return { override, fallback };
}

/**
 * Reads child-conversation status, checkpoint state, active `schedule` timers (`status > 0 && status < 3`),
 * and latest `ctxPct` from the conversation's read-only SQLite database. Never throws.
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
          const meta = parseProto(trajRow.data);
          const parentId = readUtf8(meta.get(5)).trim();
          const rootId = readUtf8(meta.get(6)).trim();
          if (parentId || (rootId && rootId !== safeCid)) {
            return { isChild: true, alreadyCompacted: false };
          }
        }
      } catch {}

      // 2. Checkpoint anti-loop (ignore failed checkpoints with status > 3)
      const stepStat = db
        .prepare(
          `SELECT
             MAX(CASE WHEN step_type = 23 AND status > 0 AND status <= 3 THEN idx END) AS lastValidCpIdx,
             MAX(CASE WHEN step_type = 15 THEN idx END) AS lastPlannerIdx,
             SUM(CASE WHEN step_type = 23 AND status > 0 AND status <= 3 THEN 1 ELSE 0 END) AS checkpointCount,
             MAX(idx) AS lastStepIdx
           FROM steps`
        )
        .get();
      const lastValidCpIdx = stepStat?.lastValidCpIdx ?? null;
      const lastPlannerIdx = stepStat?.lastPlannerIdx ?? -1;
      const checkpointCount = Number(stepStat?.checkpointCount || 0);
      const lastStepIdx = Number(stepStat?.lastStepIdx ?? -1);
      if (lastValidCpIdx !== null && lastValidCpIdx > lastPlannerIdx) {
        return {
          isChild: false,
          alreadyCompacted: true,
          lastCpIdx: lastValidCpIdx,
          lastPlannerIdx,
          checkpointCount,
          lastStepIdx,
        };
      }

      // 3. Active ticking `schedule` steps (`status > 0 && status < 3`, no boundary filter so recurring crons stay eligible)
      let activeTimer = null;
      let minScheduleRemainingSec = Infinity;
      try {
        const stepCols = new Set(db.prepare('PRAGMA table_info(steps)').all().map((c) => c.name));
        const hasMetadataCol = stepCols.has('metadata');
        const schedCols = hasMetadataCol ? 'idx, status, metadata, step_payload' : 'idx, status, NULL AS metadata, step_payload';
        const sysCache = { loaded: false, rows: [] };
        const schedRows = db
          .prepare(
            `SELECT ${schedCols} FROM steps WHERE step_type = 132 AND status > 0 AND status < 3 ORDER BY idx DESC LIMIT 24`
          )
          .all();
        for (const row of schedRows) {
          const parsed = parseScheduleStepPayload(row.step_payload);
          if (!parsed) continue;
          if (parsed.timerCondition && parsed.timerCondition !== 'never') continue;
          const remainingSec = resolveScheduleRemainingSec({
            db,
            hasMetadataCol,
            stepIdx: row.idx,
            metadata: row.metadata,
            sched: parsed,
            cid: safeCid,
            nowMs,
            sysCache,
          });
          if (remainingSec < minScheduleRemainingSec) {
            minScheduleRemainingSec = remainingSec;
          }
          if (!activeTimer || parsed.waitSec > activeTimer.waitSec) {
            activeTimer = { stepIdx: row.idx, ...parsed, remainingSec };
          }
        }
      } catch {}

      // 4. Context usage from gen_metadata (inTok + cacheRead, matching metrics-db.mjs:164)
      const genRows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx DESC LIMIT 5').all();
      let matchedGen = null;
      for (const row of genRows) {
        const parsed = parseGenMetadataContextRow(row.data);
        if (parsed.ctx > 0) {
          matchedGen = { idx: row.idx, ...parsed };
          break;
        }
      }
      if (!matchedGen) return null;

      const { override, fallback } = readContextLimitConfig(userConfigFile);
      const limit = override > 0 ? override : matchedGen.maxCtx > 0 ? matchedGen.maxCtx : fallback;
      const ctxPct = limit > 0 ? Math.round((matchedGen.ctx / limit) * 100) : 0;

      // 5. EOS role-crossover leak check on latest PLANNER_RESPONSE (fail-soft if step_payload column missing)
      let eosLeakDetected = false;
      let eosLeakLines = 0;
      if (Number(lastPlannerIdx) >= 0) {
        try {
          const plannerRow = db
            .prepare('SELECT step_payload FROM steps WHERE idx = ? LIMIT 1')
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
        isChild: false,
        alreadyCompacted: false,
        ctx: matchedGen.ctx,
        limit,
        ctxPct,
        lastGenIdx: matchedGen.idx,
        checkpointCount,
        lastStepIdx,
        activeTimer,
        eosLeakDetected,
        eosLeakLines,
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
  if (String(payload.hookEventName || '') !== 'Stop') return {};
  if (String(payload.terminationReason || '') !== 'NO_TOOL_CALL') return {};

  const cid = getSafeCid(payload.conversationId);
  if (!cid) return {};
  if (opts.ctxSnapshot === undefined) {
    if (payload.isSubagent === true) return {};
    const rawParent = String(payload.parentConversationId || payload.parent_conversation_id || '').trim();
    if (rawParent && rawParent !== cid) return {};
  }

  const { prefsFile, requestsDir, pluginDataDir } = resolvePaths(opts);
  const prefs = loadPrefs(prefsFile);
  if (prefs.autoCompactMode === 'off') return {};

  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const { convFile, conv } = loadConvState(pluginDataDir, cid);
  const ctxSnap = opts.ctxSnapshot !== undefined ? opts.ctxSnapshot : readConversationContextSnapshot(cid, { ...opts, now });

  if (!ctxSnap || ctxSnap.isChild || ctxSnap.alreadyCompacted) {
    let convDirty = false;
    if (conv.pendingModelRequest) {
      conv.pendingModelRequest = null;
      convDirty = true;
    }
    if (ctxSnap?.alreadyCompacted && Number(conv.eosLeakPoisonedCpCount ?? -1) >= 0) {
      conv.eosLeakPoisonedCpCount = -1;
      convDirty = true;
    }
    if (convDirty) {
      persistConvState(convFile, conv, pluginDataDir, now);
    }
    return {};
  }

  const reqFile = path.join(requestsDir, `${cid}.json`);
  return withRequestLock(
    reqFile,
    () => {
      const curCpCount = Number(ctxSnap.checkpointCount || 0);
      let poisonedCp =
        typeof conv.eosLeakPoisonedCpCount === 'number' && Number.isFinite(conv.eosLeakPoisonedCpCount)
          ? Math.trunc(conv.eosLeakPoisonedCpCount)
          : -1;
      let convDirty = false;
      if (poisonedCp >= 0 && curCpCount > poisonedCp) {
        poisonedCp = -1;
        conv.eosLeakPoisonedCpCount = -1;
        convDirty = true;
      }
      if (ctxSnap.eosLeakDetected === true && poisonedCp !== curCpCount) {
        poisonedCp = curCpCount;
        conv.eosLeakPoisonedCpCount = curCpCount;
        convDirty = true;
      }
      if (convDirty) {
        persistConvState(convFile, conv, pluginDataDir, now);
      }

      const isEosLeakActive = Boolean(
        prefs.autoCompactEosLeakGuard !== false &&
          (ctxSnap.eosLeakDetected === true || (poisonedCp >= 0 && poisonedCp === curCpCount))
      );

      const existingReq = readJsonSafe(reqFile, null);
      const hasActiveLease = Boolean(
        existingReq &&
          existingReq.consumed !== true &&
          existingReq.dismissed !== true &&
          Number(existingReq.claimExpiresAt || 0) > now
      );
      if (hasActiveLease) {
        return {};
      }

      const ledgerAutoCount = Number(existingReq?.autoCount || 0);
      const ledgerLastCommittedAt = Number(existingReq?.lastCommittedAt || 0);
      const ledgerBackoffUntil = Number(existingReq?.backoffUntil || 0);
      const ledgerLastCommittedGenIdx = Number(existingReq?.lastCommittedGenIdx || 0);

      if (ledgerBackoffUntil > now) {
        return {};
      }

      const lastGenIdx = Number(ctxSnap.lastGenIdx || 0);
      if (lastGenIdx > 0 && lastGenIdx === ledgerLastCommittedGenIdx) {
        return {};
      }

      const pendingReq =
        conv.pendingModelRequest &&
        Number(conv.pendingModelRequest.ts || 0) > 0 &&
        now - Number(conv.pendingModelRequest.ts) < MODEL_REQUEST_TTL_MS
          ? conv.pendingModelRequest
          : null;

      const hasActiveExisting = Boolean(
        existingReq &&
          existingReq.consumed !== true &&
          existingReq.dismissed !== true &&
          Number(existingReq.ts || 0) > 0 &&
          now - Number(existingReq.ts) < REQUEST_TTL_MS
      );

      const canUpgradeActiveForModel = Boolean(
        prefs.autoCompactTriggers.modelRequest && pendingReq && existingReq?.kind !== 'model_request'
      );
      const canUpgradeActiveForEos = Boolean(
        isEosLeakActive && existingReq?.kind !== 'model_request' && existingReq?.kind !== 'eos_leak'
      );

      if (
        hasActiveExisting &&
        lastGenIdx > 0 &&
        lastGenIdx === Number(existingReq.genIdx || 0) &&
        !canUpgradeActiveForModel &&
        !canUpgradeActiveForEos
      ) {
        return {};
      }

      const canOverrideDismissForModel = Boolean(prefs.autoCompactTriggers.modelRequest && pendingReq);
      const canOverrideDismissForEos = Boolean(
        isEosLeakActive && ctxSnap.eosLeakDetected === true && existingReq?.kind !== 'eos_leak'
      );

      if (
        existingReq?.dismissed === true &&
        lastGenIdx > 0 &&
        lastGenIdx === Number(existingReq.genIdx || 0) &&
        Number(existingReq.dismissedAt || 0) > 0 &&
        now - Number(existingReq.dismissedAt) < REQUEST_TTL_MS &&
        !canOverrideDismissForModel &&
        !canOverrideDismissForEos
      ) {
        return {};
      }

      const isRefreshingActiveReq = Boolean(
        hasActiveExisting &&
          (lastGenIdx > Number(existingReq.genIdx || 0) || canUpgradeActiveForModel || canUpgradeActiveForEos)
      );

      if (!isRefreshingActiveReq && ledgerAutoCount >= MAX_AUTO_PER_SESSION) {
        return {};
      }
      if (!isRefreshingActiveReq && ledgerLastCommittedAt > 0 && now - ledgerLastCommittedAt < COOLDOWN_MS) {
        return {};
      }

      let kind = '';
      let reason = '';
      let waitSec = 0;

      if (prefs.autoCompactTriggers.modelRequest && pendingReq) {
        kind = 'model_request';
        reason = sanitizeInlineText(pendingReq.reason || 'Agent requested end-of-turn compaction', 180);
      } else if (isEosLeakActive) {
        kind = 'eos_leak';
        const leakLines = Number(ctxSnap.eosLeakLines || 0);
        reason = ctxSnap.eosLeakDetected
          ? leakLines > 0
            ? `Detected hallucinated system-message tail (${leakLines} lines) at ${ctxSnap.ctxPct}% context`
            : `Detected hallucinated system-message tail at ${ctxSnap.ctxPct}% context`
          : `Uncompacted context epoch after prior hallucinated system-message leak (${ctxSnap.ctxPct}% context)`;
      } else if (
        prefs.autoCompactTriggers.longTimer &&
        ctxSnap.activeTimer &&
        ctxSnap.activeTimer.waitSec >= prefs.autoCompactMinWaitSec &&
        ctxSnap.ctxPct >= prefs.autoCompactThresholdPct
      ) {
        const timerRem = Number.isFinite(ctxSnap.activeTimer.remainingSec)
          ? ctxSnap.activeTimer.remainingSec
          : ctxSnap.activeTimer.waitSec;
        const minSchedRem = Number.isFinite(ctxSnap.minScheduleRemainingSec)
          ? ctxSnap.minScheduleRemainingSec
          : timerRem;
        const effectiveRemainingSec = Math.min(timerRem, minSchedRem);
        const minEffectiveWaitSec = computeMinEffectiveWaitSec(
          ctxSnap.activeTimer.waitSec,
          prefs.autoCompactMinWaitSec
        );
        if (effectiveRemainingSec >= minEffectiveWaitSec) {
          kind = 'long_timer';
          waitSec = ctxSnap.activeTimer.waitSec;
          const waitMin = Math.max(1, Math.round(waitSec / 60));
          reason = `Active ${waitMin}m timer (${ctxSnap.activeTimer.kind}) at ${ctxSnap.ctxPct}% context`;
        }
      }
      if (!kind && prefs.autoCompactTriggers.highWater) {
        const hitPct =
          prefs.autoCompactHighWaterPct >= 65 && ctxSnap.ctxPct >= prefs.autoCompactHighWaterPct;
        const hitTokens =
          prefs.autoCompactHighWaterTokens >= 120000 &&
          Number(ctxSnap.ctx || 0) >= prefs.autoCompactHighWaterTokens;
        if (hitTokens || hitPct) {
          kind = 'high_water';
          reason = hitTokens
            ? `Context reached ${Math.round(Number(ctxSnap.ctx || 0) / 1000)}k tokens (>= ${Math.round(prefs.autoCompactHighWaterTokens / 1000)}k cap, ${ctxSnap.ctxPct}%)`
            : `Context reached ${ctxSnap.ctxPct}% (>= ${prefs.autoCompactHighWaterPct}%)`;
        }
      }

      if (!kind) {
        if (conv.pendingModelRequest && !pendingReq) {
          conv.pendingModelRequest = null;
          persistConvState(convFile, conv, pluginDataDir, now);
        }
        return {};
      }

      const reqObj = {
        schema: 2,
        schemaVersion: 2,
        id: sha1Short(`${cid}:${kind}:${lastGenIdx}:${now}`, 16),
        cid,
        kind,
        mode: prefs.autoCompactMode,
        reason,
        ctxPct: Number(ctxSnap.ctxPct || 0),
        ctxTokens: Number(ctxSnap.ctx || 0),
        limitTokens: Number(ctxSnap.limit || 256000),
        waitSec,
        genIdx: lastGenIdx,
        lastStepIdx: Number(ctxSnap.lastStepIdx ?? -1),
        preCommitCpCount: Number(ctxSnap.checkpointCount || 0),
        autoCount: ledgerAutoCount,
        lastCommittedAt: ledgerLastCommittedAt,
        lastCommittedGenIdx: ledgerLastCommittedGenIdx,
        backoffUntil: ledgerBackoffUntil,
        blockedReason: '',
        ts: now,
        consumed: false,
        dismissed: false,
      };

      writeAtomicJson(reqFile, reqObj);
      pruneDirFiles(requestsDir, { maxFiles: MAX_DIR_FILES, pruneNow: now });

      conv.lastRequestedGenIdx = lastGenIdx;
      if (conv.pendingModelRequest) {
        conv.pendingModelRequest = null;
      }
      persistConvState(convFile, conv, pluginDataDir, now);
      return {};
    },
    { now }
  );
}

export function requestAutoCompact(params = {}, opts = {}) {
  const { prefsFile, requestsDir, pluginDataDir } = resolvePaths(opts);
  const prefs = loadPrefs(prefsFile);
  if (prefs.autoCompactMode === 'off' || !prefs.autoCompactTriggers.modelRequest) {
    return {
      ok: true,
      action: 'skipped',
      reason: prefs.autoCompactMode === 'off' ? 'mode_off' : 'model_request_disabled',
    };
  }
  const cid = getSafeCid(params.cid);
  if (!cid) {
    return { ok: false, error: 'invalid_cid' };
  }
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const { convFile, conv } = loadConvState(pluginDataDir, cid);
  const reason = sanitizeInlineText(params.reason || 'Model requested end-of-turn compaction', 180);
  conv.pendingModelRequest = { reason, ts: now };
  persistConvState(convFile, conv, pluginDataDir, now);
  const existingReq = readJsonSafe(path.join(requestsDir, `${cid}.json`), null);
  const lastCommittedAt = Number(existingReq?.lastCommittedAt || 0);
  const cooldownRemainingSec =
    lastCommittedAt > 0 && now - lastCommittedAt < COOLDOWN_MS
      ? Math.ceil((COOLDOWN_MS - (now - lastCommittedAt)) / 1000)
      : 0;
  return {
    ok: true,
    action: 'queued',
    cid,
    mode: prefs.autoCompactMode,
    reason,
    ...(cooldownRemainingSec > 0 ? { cooldownRemainingSec } : {}),
  };
}

export function clearCompactState(params = {}, opts = {}) {
  const { requestsDir, pluginDataDir } = resolvePaths(opts);
  const cid = getSafeCid(params.cid);
  if (!cid) return { ok: false, error: 'invalid_cid' };
  const reqFile = path.join(requestsDir, `${cid}.json`);
  const convFile = path.join(pluginDataDir, `${cid}.json`);
  try {
    fs.rmSync(reqFile, { force: true });
  } catch {}
  try {
    fs.rmSync(convFile, { force: true });
  } catch {}
  return { ok: true, cid };
}

/* ---- CLI Entrypoint ---- */

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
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
    try {
      return norm(realpathNative(p));
    } catch {
      return norm(path.resolve(p));
    }
  };
  try {
    return canon(fileURLToPath(import.meta.url)) === canon(path.resolve(process.argv[1]));
  } catch {
    return false;
  }
})();
if (isMain) {
  (async () => {
    const cli = parseCliArgs(process.argv.slice(2));
    if (cli.request) {
      process.stdout.write(`${JSON.stringify(requestAutoCompact({ cid: cli.cid || '', reason: cli.reason || '' }))}\n`);
    } else if (cli.clear) {
      process.stdout.write(`${JSON.stringify(clearCompactState({ cid: cli.cid || '' }))}\n`);
    } else {
      let raw = '';
      for await (const chunk of process.stdin) raw += chunk;
      let payload = null;
      try {
        payload = raw.trim() ? JSON.parse(raw) : null;
      } catch {
        payload = null;
      }
      const out = payload ? evaluateCompactHookEvent(payload) : {};
      process.stdout.write(`${JSON.stringify(out)}\n`);
    }
  })();
}
