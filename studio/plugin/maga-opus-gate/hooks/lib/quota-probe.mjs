/**
 * Preferences, Reviewer Quota Policy, Path Resolution, Atomic JSON Writes
 * and Immutable-Aware Read-Only SQLite Helpers for `maga-opus-gate`.
 * Standalone hook helper (Node built-ins + `./git-landing.mjs` only; zero external imports).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { clampInt, normalizeGateMode, readJsonSafe } from './git-landing.mjs';

let DatabaseSync = null;
try { const req = createRequire(import.meta.url); ({ DatabaseSync } = req('node:sqlite')); } catch {}

export const GATE_DEFAULT_PREFS = Object.freeze({
  opusGateMode: 'on', opusGateModel: 'opus', opusGateMinQuota5hPct: 0,
  opusGateMinQuotaWeeklyPct: 0, opusGateMaxAutoPerSession: 2,
  opusGateCheckpoints: Object.freeze({ plan: true, risk: true, stop: true }),
  fleetDelegationEnabled: true, codexPluginEnabled: true, codexExecEnabled: false,
});
const DEFAULT_PREFS = GATE_DEFAULT_PREFS;

const REVIEWER_MODELS = Object.freeze({
  opus: Object.freeze({
    key: 'opus', modelId: 'claude-opus-5-5-high', workerName: 'review-opus',
    label: 'Claude Opus 5.5 (High)', pool: 'claude',
  }),
  carbon: Object.freeze({
    key: 'carbon', modelId: 'gemini-4-carbon-high', workerName: 'review-carbon',
    label: 'Gemini 4 Carbon (High)', pool: 'gemini',
  }),
  codex: Object.freeze({
    key: 'codex', modelId: 'codex-cli', workerName: 'codex_review', label: 'Codex CLI (Read-Only)',
    pool: 'codex',
  }),
});

const UI_ONLY_EXT_RE = /\.(?:css|scss|sass|less|styl|tsx|jsx|vue|svelte|html)$/i;
const OPUS_SPLIT_KINDS = new Set(['plan', 'brainstorm', 'architect', 'ui-review']);
const CODEX_SPLIT_KINDS = new Set(['risk', 'debug', 'diff', 'release', 'code_audit']);
const CODEX_AUDIT_SUBTYPES = new Set(['diff', 'release', 'code_audit', 'risk']);

export function normalizeReviewerModel(raw) {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return s === 'codex' || s === 'split' ? s : 'opus';
}

export function normalizeConcreteReviewerModel(raw) {
  const key = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return Object.hasOwn(REVIEWER_MODELS, key) ? key : '';
}

export function isCodexDeadlock(state) {
  return state?.codexEscalationRequired === true || state?.consecutiveCodexRevises >= 2;
}

export function isUiOnlyRelPaths(relPaths = []) {
  if (!Array.isArray(relPaths) || relPaths.length === 0) return false;
  const cleaned = relPaths.map((p) => String(p || '').trim()).filter(Boolean);
  if (cleaned.length === 0) return false;
  return cleaned.every((p) => UI_ONLY_EXT_RE.test(p));
}

export function resolveEffectiveCheckpointKind(configuredModel, kind = 'review', opts = {}) {
  const normModel = normalizeReviewerModel(configuredModel);
  const normKind = String(kind || 'review').trim().toLowerCase() || 'review';
  if (normModel === 'split' && normKind === 'risk' && isUiOnlyRelPaths(opts?.changedRelPaths)) return 'ui-review';
  return normKind;
}

export function resolveCheckpointReviewer(configuredModel, kind = 'review', opts = {}) {
  const normModel = normalizeReviewerModel(configuredModel);
  if (normModel !== 'split') return normModel;
  const override = normalizeConcreteReviewerModel(opts?.overrideModel);
  if (isCodexDeadlock(opts) || override === 'opus') return 'opus';
  const effectiveKind = resolveEffectiveCheckpointKind(normModel, kind, opts);
  if (OPUS_SPLIT_KINDS.has(effectiveKind)) return 'opus';
  if (override) return override;
  const subtype = String(opts?.auditSubtype || '').trim().toLowerCase();
  const codeAudit = (effectiveKind === 'review' || effectiveKind === 'stop') && CODEX_AUDIT_SUBTYPES.has(subtype);
  if (CODEX_SPLIT_KINDS.has(effectiveKind) || codeAudit) return opts?.codexAuthored === true ? 'carbon' : 'codex';
  return 'opus';
}

export function resolveReviewerSpec(rawModel) {
  const norm = normalizeConcreteReviewerModel(rawModel);
  return REVIEWER_MODELS[norm] || REVIEWER_MODELS.opus;
}

export function isSelfOrHigherModel(reviewerKey, currentModelName) {
  // Gemini coordinators may dispatch an independent read-only Carbon worker.
  const norm = normalizeConcreteReviewerModel(reviewerKey) || normalizeReviewerModel(reviewerKey);
  if (norm === 'codex' || norm === 'split') return false;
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
    const attempts = process.platform === 'win32' ? 6 : 1;
    for (let i = 1; i <= attempts; i++) {
      try { return void fs.renameSync(tmp, filePath); }
      catch (err) {
        if (i === attempts || !['EPERM', 'EBUSY', 'EACCES'].includes(err?.code)) throw err;
        if (GATE_RETRY_SLEEP_BUF) {
          try { Atomics.wait(GATE_RETRY_SLEEP_BUF, 0, 0, 20); } catch {}
        }
      }
    }
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

export function loadPrefs(prefsPath) {
  const raw = readJsonSafe(prefsPath, {}) || {};
  const cpRaw = raw.opusGateCheckpoints && typeof raw.opusGateCheckpoints === 'object' ? raw.opusGateCheckpoints : {};
  const opusGateMode = normalizeGateMode(raw.opusGateMode);
  return {
    opusGateMode, opusGateModel: normalizeReviewerModel(raw.opusGateModel),
    opusGateMinQuota5hPct: clampInt(raw.opusGateMinQuota5hPct, 0, 80, DEFAULT_PREFS.opusGateMinQuota5hPct),
    opusGateMinQuotaWeeklyPct: clampInt(raw.opusGateMinQuotaWeeklyPct, 0, 60, DEFAULT_PREFS.opusGateMinQuotaWeeklyPct),
    opusGateMaxAutoPerSession: clampInt(raw.opusGateMaxAutoPerSession, 1, 5, DEFAULT_PREFS.opusGateMaxAutoPerSession),
    opusGateCheckpoints: Object.fromEntries(Object.entries(DEFAULT_PREFS.opusGateCheckpoints)
      .map(([key, fallback]) => [key, typeof cpRaw[key] === 'boolean' ? cpRaw[key] : fallback])),
    fleetDelegationEnabled: typeof raw.fleetDelegationEnabled === 'boolean'
      ? raw.fleetDelegationEnabled : DEFAULT_PREFS.fleetDelegationEnabled !== false,
    codexPluginEnabled: raw.codexPluginEnabled !== false, codexExecEnabled: raw.codexExecEnabled === true,
  };
}

export function resolveQuotaSnapshot(quotaPath) {
  const raw = readJsonSafe(quotaPath, null), claude = raw?.claude ?? {}, gemini = raw?.gemini ?? {};
  const codex = raw?.codex ?? {};
  const toPct = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : null;
  };
  const codexFiveHourPct = toPct(codex.fiveHourRemainingPct);
  const codexWeeklyPct = toPct(codex.weeklyRemainingPct);
  return {
    codexPlanType: typeof raw?.codexPlanType === 'string' ? raw.codexPlanType.trim() || null : null,
    updatedAt: Number.isFinite(raw?.updatedAt) && raw.updatedAt > 0 ? raw.updatedAt : null,
    claude5hPct: toPct(claude.fiveHourRemainingPct), claudeWeeklyPct: toPct(claude.weeklyRemainingPct),
    gemini5hPct: toPct(gemini.fiveHourRemainingPct), geminiWeeklyPct: toPct(gemini.weeklyRemainingPct),
    codex5hPct: codexFiveHourPct, codexFiveHourPct, codexWeeklyPct,
  };
}

export function evaluateQuotaPolicy(prefs, quota, opts = {}) {
  const configuredModel = normalizeReviewerModel(prefs?.opusGateModel);
  const effectiveKind = resolveEffectiveCheckpointKind(configuredModel, opts?.kind, opts);
  const rawOverride = normalizeConcreteReviewerModel(opts?.overrideModel);
  const targetModel = configuredModel === 'split'
    ? resolveCheckpointReviewer(configuredModel, effectiveKind, opts)
    : rawOverride || configuredModel;
  const codexAuthored = opts?.codexAuthored === true;
  const baseSplitTarget =
    configuredModel === 'split' && targetModel === 'carbon'
      ? resolveCheckpointReviewer(configuredModel, effectiveKind, { auditSubtype: opts?.auditSubtype })
      : '';
  const authorOverride =
    baseSplitTarget === 'codex' && targetModel === 'carbon' && codexAuthored ? 'codex_authored' : '';
  const codexAuthoredFiles =
    codexAuthored && Array.isArray(opts?.codexAuthoredFiles) ? opts.codexAuthoredFiles.slice(0, 10) : [];
  const spec = resolveReviewerSpec(targetModel);
  const dispatchTool = spec.key === 'codex' ? 'codex_review' : 'swarm';

  // Snapshots are for display only. The selected reviewer reports runtime errors.
  const pool5hPct = spec.pool === 'codex'
    ? quota?.codexFiveHourPct ?? quota?.codex5hPct ?? null
    : quota?.[`${spec.pool}5hPct`] ?? null;
  const poolWeeklyPct = quota?.[`${spec.pool}WeeklyPct`] ?? null;

  return {
    healthy: true, quotaBlocked: false, useFallback: false, configuredModel, effectiveKind,
    ...(authorOverride ? { authorOverride } : {}),
    ...(codexAuthored ? { codexAuthored: true, codexAuthoredFiles } : {}),
    recommendedTier: 'high', reviewerModel: spec.key, effectiveModel: spec.key,
    recommendedModelId: spec.modelId, workerName: spec.workerName, dispatchTool, label: spec.label,
    quotaPool: spec.pool, pool5hPct, poolWeeklyPct,
  };
}

export function resolvePaths(opts = {}) {
  const antigravityDir = opts.antigravityDir || path.join(os.homedir(), '.gemini', 'antigravity');
  const stateDir =
    opts.stateDir || process.env.ANTI_CLAUDE_STATE_DIR ||
    path.join(antigravityDir, 'anti-claude');
  const conversationsDir =
    opts.conversationsDir || process.env.ANTI_CLAUDE_CONVERSATIONS_DIR ||
    path.join(antigravityDir, 'conversations');
  const explicitStateDir = Boolean(opts.stateDir || process.env.ANTI_CLAUDE_STATE_DIR);
  const hostPluginDataDir = path.join(antigravityDir, 'plugin_data', 'maga-opus-gate');
  const defaultPluginDataDir =
    !explicitStateDir && fs.existsSync(hostPluginDataDir)
      ? hostPluginDataDir
      : path.join(stateDir, 'opus-gate-data');
  return {
    stateDir, conversationsDir,
    prefsFile: opts.studioPrefsFile || path.join(stateDir, 'studio-prefs.json'),
    quotaFile: opts.quotaStateFile || path.join(stateDir, 'quota-state.json'),
    proposalsDir: opts.proposalsDir || path.join(stateDir, 'opus-gate-proposals'),
    pluginDataDir: opts.pluginDataDir || process.env.PLUGIN_DATA || defaultPluginDataDir,
  };
}

/**
 * Execute a read-only callback against a SQLite database without leaving `-wal`/`-shm`
 * sidecar files on idle DBs (uses `?immutable=1` when neither sidecar exists).
 */
export function withReadOnlySqliteImmutable(dbPath, fn, { timeout = 30 } = {}) {
  if (!DatabaseSync || !dbPath || !fs.existsSync(dbPath)) return undefined;
  const hasSidecar =
    fs.existsSync(`${dbPath}-wal`) || fs.existsSync(`${dbPath}-shm`) || fs.existsSync(`${dbPath}-journal`);
  const runOnce = (location) => {
    let db = null;
    try {
      db = new DatabaseSync(location, { readOnly: true, timeout });
      return fn(db);
    } finally {
      try { db?.close(); } catch {}
    }
  };
  if (!hasSidecar) {
    const immLoc = pathToFileURL(dbPath);
    immLoc.searchParams.set('immutable', '1');
    try { return runOnce(immLoc); } catch { return runOnce(dbPath); }
  }
  return runOnce(dbPath);
}
