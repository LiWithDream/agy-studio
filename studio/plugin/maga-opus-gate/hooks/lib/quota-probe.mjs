/**
 * Preferences, Dual-Pool Quota Policy, Path Resolution, Atomic JSON Writes
 * and Immutable-Aware Read-Only SQLite Helpers for `maga-opus-gate`.
 * Standalone hook helper (Node built-ins + `./git-landing.mjs` only; zero external imports).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { clampInt, readJsonSafe } from './git-landing.mjs';

let DatabaseSync = null;
try {
  const req = createRequire(import.meta.url);
  ({ DatabaseSync } = req('node:sqlite'));
} catch {}

export const GATE_DEFAULT_PREFS = Object.freeze({
  opusGateMode: 'semi',
  opusGateModel: 'opus',
  opusGateCarbonFallback: false,
  opusGateMinQuota5hPct: 20,
  opusGateMinQuotaWeeklyPct: 15,
  opusGateMaxAutoPerSession: 2,
  opusGateCheckpoints: Object.freeze({ plan: true, risk: true, debug: true, stop: true }),
  fleetDelegationEnabled: true,
});
const DEFAULT_PREFS = GATE_DEFAULT_PREFS;

const REVIEWER_MODELS = Object.freeze({
  opus: Object.freeze({
    key: 'opus',
    modelId: 'claude-opus-5-5-high',
    workerName: 'review-opus',
    label: 'Claude Opus 5.5 (High)',
    pool: 'claude',
  }),
  codex: Object.freeze({
    key: 'codex',
    modelId: 'codex-cli',
    workerName: 'codex_review',
    label: 'Codex CLI (Read-Only)',
    pool: 'codex',
  }),
});

export function normalizeReviewerModel(raw) {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return s === 'codex' ? 'codex' : 'opus';
}

export function resolveReviewerSpec(rawModel) {
  return REVIEWER_MODELS[normalizeReviewerModel(rawModel)];
}

export function isSelfOrHigherModel(reviewerKey, currentModelName) {
  const key = resolveReviewerSpec(reviewerKey).key;
  if (key === 'codex') return false;
  const m = String(currentModelName || '').trim();
  if (!m) return false;
  return /opus/i.test(m);
}

const GATE_RETRY_SLEEP_BUF =
  typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

export function writeAtomicJson(filePath, obj) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
    if (process.platform === 'win32') {
      for (let attempt = 0; attempt < 6; attempt += 1) {
        try {
          fs.renameSync(tmp, filePath);
          break;
        } catch (err) {
          const code = err?.code;
          if ((code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') || attempt === 5) throw err;
          if (GATE_RETRY_SLEEP_BUF) {
            try {
              Atomics.wait(GATE_RETRY_SLEEP_BUF, 0, 0, 20);
            } catch {}
          }
        }
      }
    } else {
      fs.renameSync(tmp, filePath);
    }
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    throw err;
  }
}

export function loadPrefs(prefsPath) {
  const raw = readJsonSafe(prefsPath, {}) || {};
  const cpRaw = raw.opusGateCheckpoints && typeof raw.opusGateCheckpoints === 'object' ? raw.opusGateCheckpoints : {};
  let opusGateMode = ['off', 'semi', 'auto'].includes(raw.opusGateMode) ? raw.opusGateMode : DEFAULT_PREFS.opusGateMode;
  if (Number(raw.schema || 1) < 2 && raw.autonomyProfile === 'fleet' && opusGateMode === 'auto') {
    opusGateMode = 'semi';
  }
  return {
    opusGateMode,
    opusGateModel: normalizeReviewerModel(raw.opusGateModel),
    opusGateMinQuota5hPct: clampInt(raw.opusGateMinQuota5hPct, 5, 80, DEFAULT_PREFS.opusGateMinQuota5hPct),
    opusGateMinQuotaWeeklyPct: clampInt(raw.opusGateMinQuotaWeeklyPct, 5, 60, DEFAULT_PREFS.opusGateMinQuotaWeeklyPct),
    opusGateMaxAutoPerSession: clampInt(raw.opusGateMaxAutoPerSession, 1, 5, DEFAULT_PREFS.opusGateMaxAutoPerSession),
    opusGateCheckpoints: {
      plan: typeof cpRaw.plan === 'boolean' ? cpRaw.plan : true,
      risk: typeof cpRaw.risk === 'boolean' ? cpRaw.risk : true,
      debug: typeof cpRaw.debug === 'boolean' ? cpRaw.debug : true,
      stop: typeof cpRaw.stop === 'boolean' ? cpRaw.stop : true,
    },
    fleetDelegationEnabled:
      typeof raw.fleetDelegationEnabled === 'boolean'
        ? raw.fleetDelegationEnabled
        : DEFAULT_PREFS.fleetDelegationEnabled !== false,
  };
}

export function resolveQuotaSnapshot(quotaPath) {
  const raw = readJsonSafe(quotaPath, null);
  const claude = raw && typeof raw.claude === 'object' ? raw.claude : {};
  const gemini = raw && typeof raw.gemini === 'object' ? raw.gemini : {};
  const toPct = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : null;
  };
  return {
    claude5hPct: toPct(claude.fiveHourRemainingPct),
    claudeWeeklyPct: toPct(claude.weeklyRemainingPct),
    gemini5hPct: toPct(gemini.fiveHourRemainingPct),
    geminiWeeklyPct: toPct(gemini.weeklyRemainingPct),
  };
}

export function evaluateQuotaPolicy(prefs, quota) {
  const spec = resolveReviewerSpec(prefs.opusGateModel);
  if (spec.key === 'codex') {
    return {
      healthy: true,
      quotaBlocked: false,
      recommendedTier: 'high',
      reviewerModel: spec.key,
      effectiveModel: spec.key,
      recommendedModelId: spec.modelId,
      workerName: spec.workerName,
      label: spec.label,
      quotaPool: 'codex',
      pool5hPct: null,
      poolWeeklyPct: null,
    };
  }
  const pool5hPct = quota.claude5hPct;
  const poolWeeklyPct = quota.claudeWeeklyPct;
  const primaryHealthy =
    (pool5hPct === null || pool5hPct >= prefs.opusGateMinQuota5hPct) &&
    (poolWeeklyPct === null || poolWeeklyPct >= prefs.opusGateMinQuotaWeeklyPct);
  const quotaBlocked = !primaryHealthy;

  return {
    healthy: primaryHealthy,
    quotaBlocked,
    recommendedTier: 'high',
    reviewerModel: spec.key,
    effectiveModel: spec.key,
    recommendedModelId: spec.modelId,
    workerName: spec.workerName,
    label: spec.label,
    quotaPool: spec.pool,
    pool5hPct,
    poolWeeklyPct,
  };
}

export function resolvePaths(opts = {}) {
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
    quotaFile: opts.quotaStateFile || path.join(stateDir, 'quota-state.json'),
    proposalsDir: opts.proposalsDir || path.join(stateDir, 'opus-gate-proposals'),
    pluginDataDir: opts.pluginDataDir || process.env.PLUGIN_DATA || path.join(stateDir, 'opus-gate-data'),
  };
}

/**
 * Execute a read-only callback against a SQLite database without leaving `-wal`/`-shm`
 * sidecar files on idle DBs (uses `?immutable=1` when neither sidecar exists).
 */
export function withReadOnlySqliteImmutable(dbPath, fn, { timeout = 30 } = {}) {
  if (!DatabaseSync || !dbPath || !fs.existsSync(dbPath)) return undefined;
  const hasSidecar =
    fs.existsSync(`${dbPath}-wal`) ||
    fs.existsSync(`${dbPath}-shm`) ||
    fs.existsSync(`${dbPath}-journal`);
  const runOnce = (location) => {
    let db = null;
    try {
      db = new DatabaseSync(location, { readOnly: true, timeout });
      return fn(db);
    } finally {
      try {
        db?.close();
      } catch {}
    }
  };
  if (!hasSidecar) {
    const immLoc = pathToFileURL(dbPath);
    immLoc.searchParams.set('immutable', '1');
    try {
      return runOnce(immLoc);
    } catch {
      return runOnce(dbPath);
    }
  }
  return runOnce(dbPath);
}
