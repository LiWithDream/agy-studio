/**
 * Daemon-side Opus Gate Service:
 * - Persists sanitized dual-pool quota snapshots (`quota-state.json`) synced from UI
 * - Reads/CAS-dismisses per-conversation Opus checkpoint proposals (`opus-gate-proposals/<cid>.json`)
 * - Builds compact, evidence-first Swarm briefs
 * - Idempotently syncs/removes the native `maga-opus-gate` Antigravity plugin
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  HOME,
  OPUS_GATE_PROPOSALS_DIR,
  QUOTA_STATE_FILE,
  STATE_DIR,
  readJsonOrFallback,
  writeAtomicUtf8,
} from '../../core/daemon/env.mjs';
import {
  DatabaseSync,
  inspectSqliteFiles,
  withReadOnlySqlite,
} from '../../core/shared/sqlite-readonly.mjs';
import { checkOpusBudget } from './opus-budget.mjs';
import { resolveCanonicalRpcAction } from '../shared/rpc-contract.mjs';
import { auditTestDiffAntiCheat } from './test-anticheat.mjs';
import { parseProtoFieldsLast as parseProtoFields } from './lib/proto-wire.mjs';
import {
  formatV4WorkingMemoryLines,
  loadStoredV4ItemsForBrief,
  selectDiffScopedV4Claims,
} from './lineage-anchors-v4.mjs';

const subagentDbCache = new Map(); // dbPath -> { stamp, value }
const MAX_SUBAGENT_DB_CACHE = 256;

export function clearSubagentDbCache() {
  subagentDbCache.clear();
}

/**
 * Checks whether a conversation ID belongs to a child/subagent session by inspecting
 * its read-only SQLite `trajectory_metadata_blob` (`parentId` field 5 / `rootId` field 6).
 * Uses UNC-safe read-only SQLite access and an mtime/sidecar-stamped LRU cache (including
 * non-transient negative reads) so repeated maintenance/inbox ticks avoid re-opening unchanged DBs.
 */
export function isSubagentConversationFromDb(cid, opts = {}) {
  const safeCid = typeof cid === 'string' ? cid.trim() : '';
  const dbCtor = opts.DatabaseSyncImpl || DatabaseSync;
  if (!safeCid || !SAFE_CID_RE.test(safeCid) || !dbCtor) return false;
  const conversationsDir =
    opts.conversationsDir ||
    process.env.ANTI_CLAUDE_CONVERSATIONS_DIR ||
    path.join(HOME, '.gemini', 'antigravity', 'conversations');
  const dbPath = path.join(conversationsDir, `${path.basename(safeCid)}.db`);
  const meta = inspectSqliteFiles(dbPath);
  if (!meta) {
    subagentDbCache.delete(dbPath);
    return false;
  }
  const cached = subagentDbCache.get(dbPath);
  if (cached && cached.stamp === meta.stamp) {
    subagentDbCache.delete(dbPath);
    subagentDbCache.set(dbPath, cached);
    return cached.value;
  }

  let isChild = false;
  let cacheable = true;
  try {
    isChild = withReadOnlySqlite(
      dbPath,
      (db) => {
        const row = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get();
        if (!row?.data) return false;
        const metaFields = parseProtoFields(row.data);
        const parentVal = metaFields.get(5);
        const rootVal = metaFields.get(6);
        const parentId = parentVal instanceof Uint8Array ? Buffer.from(parentVal).toString('utf8').trim() : '';
        const rootId = rootVal instanceof Uint8Array ? Buffer.from(rootVal).toString('utf8').trim() : '';
        return Boolean(parentId || (rootId && rootId !== safeCid));
      },
      {
        timeoutMs: 30,
        platform: opts.platform,
        forceTempCopy: opts.forceTempCopy,
        DatabaseSyncImpl: dbCtor,
      }
    );
  } catch (err) {
    const msg = String(err?.message || '').toLowerCase();
    const code = String(err?.code || '').toUpperCase();
    if (code === 'ERR_SQLITE_BUSY' || /database is locked|busy/i.test(msg)) {
      cacheable = false;
    }
    isChild = false;
  }

  if (cacheable) {
    subagentDbCache.delete(dbPath);
    subagentDbCache.set(dbPath, { stamp: meta.stamp, value: isChild });
    if (subagentDbCache.size > MAX_SUBAGENT_DB_CACHE) {
      const oldest = subagentDbCache.keys().next().value;
      if (oldest !== undefined) subagentDbCache.delete(oldest);
    }
  }
  return isChild;
}
import {
  buildPinnedHooksJsonForPlugin,
  extractPluginHookNodeBin,
  getPluginTargetDir as resolveManagedPluginTargetDir,
  isPluginInstalled,
  syncManagedPlugin,
  verifyPluginHookNodeRuntime,
} from './plugin-sync.mjs';
import { loadStudioPrefs } from '../../core/daemon/prefs-bundle.mjs';
import { resolveLocalProjectDir } from '../../core/daemon/projects.mjs';

const SAFE_CID_RE = /^[A-Za-z0-9_-]{4,128}$/;
const PROPOSAL_TTL_MS = 30 * 60 * 1000;
const MAX_PROPOSAL_FILES = 32;
const MAX_PROPOSAL_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_DIFF_SNIPPET_LINES = 250;
const MAX_DIFF_SNIPPET_CHARS = 12_000;
const PLUGIN_NAME = 'maga-opus-gate';
const REQUIRED_PLUGIN_FILES = [
  'plugin.json',
  'hooks.json',
  'hooks/gate-check.mjs',
  'hooks/lib/git-landing.mjs',
  'hooks/lib/core.gen.mjs',
  'hooks/lib/escalation.mjs',
  'hooks/lib/fleet-nudges.mjs',
  'hooks/lib/child-budget.mjs',
  'hooks/lib/quota-probe.mjs',
  'hooks/lib/proposal-builder.mjs',
  'hooks/lib/conversation-state.mjs',
  'hooks/lib/gate-preflight.mjs',
  'hooks/roles/review-gate.mjs',
  'hooks/roles/fleet-nudges.mjs',
  'hooks/roles/escalation.mjs',
  'hooks/roles/subagent-wait.mjs',
  'hooks/roles/swarm-model-guard.mjs',
  'hooks/roles/plan-license.mjs',
  'hooks/roles/fleet-guards.mjs',
];
const OPUS_GATE_PLUGIN_FILES = [...REQUIRED_PLUGIN_FILES, 'rules/AGENTS.md', 'skills/opus-gate/SKILL.md'];
const EXECUTABLE_PLUGIN_FILES = new Set(['hooks/gate-check.mjs']);

export const OPUS_GATE_ACTIONS = new Set([
  'saveQuotaState',
  'getOpusGateStatus',
  'dismissOpusGateProposal',
  'buildOpusHandoffBrief',
  'buildBoostHandoffBrief',
  'syncOpusGatePlugin',
]);

function clampPct(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n * 10) / 10));
}

function cleanSec(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

function sanitizePool(rawPool, includeResets = false) {
  const src = rawPool && typeof rawPool === 'object' ? rawPool : {};
  const base = {
    fiveHourRemainingPct: clampPct(src.fiveHourRemainingPct),
    weeklyRemainingPct: clampPct(src.weeklyRemainingPct),
  };
  if (includeResets) {
    base.fiveHourResetSec = cleanSec(src.fiveHourResetSec);
    base.weeklyResetSec = cleanSec(src.weeklyResetSec);
  }
  return base;
}

function sanitizeInlineText(str, maxLen = 220) {
  return String(str || '')
    .replace(/`/g, "'")
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLen);
}

function sanitizePathSafe(str) {
  return String(str || '')
    .replace(/\\/g, '/')
    .replace(/[`'"\r\n\t\u0000-\u001F\u007F]/g, '')
    .replace(/[^\w./@:+-]/g, '_')
    .slice(0, 220);
}

export function sanitizeQuotaState(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    schema: 1,
    updatedAt: Number(src.updatedAt) > 0 ? Math.floor(Number(src.updatedAt)) : Date.now(),
    tierName: typeof src.tierName === 'string' ? src.tierName.trim().slice(0, 64) : '',
    claude: sanitizePool(src.claude, true),
    gemini: sanitizePool(src.gemini, true),
    codex: sanitizePool(src.codex, true),
    codexPlanType: typeof src.codexPlanType === 'string' ? src.codexPlanType.trim().slice(0, 32) : '',
  };
}

export function loadQuotaState(opts = {}) {
  const quotaFile = opts.quotaStateFile || QUOTA_STATE_FILE;
  const raw = readJsonOrFallback(quotaFile, null);
  return raw ? sanitizeQuotaState(raw) : null;
}

export function saveQuotaState(payload, opts = {}) {
  const quotaFile = opts.quotaStateFile || QUOTA_STATE_FILE;
  const next = sanitizeQuotaState(payload);
  fs.mkdirSync(path.dirname(quotaFile), { recursive: true });
  writeAtomicUtf8(quotaFile, `${JSON.stringify(next, null, 2)}\n`);
  return { ok: true, quotaState: next };
}

function getProposalsDir(opts = {}) {
  return opts.proposalsDir || OPUS_GATE_PROPOSALS_DIR;
}

function getProposalFilePath(cid, opts = {}) {
  const safe = typeof cid === 'string' ? cid.trim() : '';
  if (!SAFE_CID_RE.test(safe)) return '';
  return path.join(getProposalsDir(opts), `${path.basename(safe)}.json`);
}

function pruneProposalsDir(dir) {
  try {
    if (!dir || !fs.existsSync(dir)) return;
    const now = Date.now();
    const alive = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      const full = path.join(dir, ent.name);
      try {
        const st = fs.statSync(full);
        if (now - st.mtimeMs > MAX_PROPOSAL_AGE_MS) {
          fs.rmSync(full, { force: true });
        } else {
          alive.push({ full, mtimeMs: st.mtimeMs });
        }
      } catch {}
    }
    if (alive.length > MAX_PROPOSAL_FILES) {
      alive.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const item of alive.slice(0, alive.length - MAX_PROPOSAL_FILES)) {
        try {
          fs.rmSync(item.full, { force: true });
        } catch {}
      }
    }
  } catch {}
}

export function readOpusGateProposal(cid, opts = {}) {
  const filePath = getProposalFilePath(cid, opts);
  if (!filePath) return null;
  const raw = readJsonOrFallback(filePath, null);
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
}

export function writeOpusGateProposal(cid, proposal, opts = {}) {
  const filePath = getProposalFilePath(cid, opts);
  if (!filePath || !proposal || typeof proposal !== 'object') return false;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  writeAtomicUtf8(filePath, `${JSON.stringify(proposal, null, 2)}\n`);
  pruneProposalsDir(path.dirname(filePath));
  return true;
}

function readActiveProposal(cid, opts = {}, now = Date.now()) {
  const entry = readOpusGateProposal(cid, opts);
  if (!entry || entry.dismissed === true) return null;
  if (now - Number(entry.ts || 0) >= PROPOSAL_TTL_MS) return null;
  return entry;
}

function getPluginTargetDir(opts = {}) {
  return resolveManagedPluginTargetDir(PLUGIN_NAME, opts);
}

export function isOpusGatePluginInstalled(opts = {}) {
  return isPluginInstalled(PLUGIN_NAME, REQUIRED_PLUGIN_FILES, opts);
}

export function buildPinnedOpusGateHooksJson(rawText, nodeBin = process.execPath) {
  return buildPinnedHooksJsonForPlugin(PLUGIN_NAME, rawText, nodeBin);
}

export function extractOpusGateHookNodeBin(hooksObj) {
  return extractPluginHookNodeBin(PLUGIN_NAME, hooksObj);
}

export function verifyOpusGateHookNodeRuntime(opts = {}) {
  return verifyPluginHookNodeRuntime(PLUGIN_NAME, {}, opts);
}

export function syncOpusGatePlugin({ remove = false } = {}, opts = {}) {
  return syncManagedPlugin(
    {
      pluginName: PLUGIN_NAME,
      pluginFiles: OPUS_GATE_PLUGIN_FILES,
      requiredFiles: REQUIRED_PLUGIN_FILES,
      executableFiles: EXECUTABLE_PLUGIN_FILES,
      remove,
    },
    opts
  );
}

export function getOpusGateStatus(payload = {}, opts = {}) {
  const cid = typeof payload?.cascadeId === 'string' ? payload.cascadeId.trim() : '';
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const prefs = opts.studioPrefs || loadStudioPrefs(opts);
  const pluginDir = getPluginTargetDir(opts);
  const pluginInstalled = isOpusGatePluginInstalled(opts);
  const quotaState = loadQuotaState(opts);
  const isSubagent =
    Boolean(payload?.isSubagent) ||
    Boolean(typeof payload?.parentConversationId === 'string' && payload.parentConversationId.trim()) ||
    Boolean(cid && SAFE_CID_RE.test(cid) && isSubagentConversationFromDb(cid, opts));
  const rawProp = !isSubagent && cid && SAFE_CID_RE.test(cid) ? readActiveProposal(cid, opts, now) : null;
  const claudeBudget = checkOpusBudget(quotaState, {
    minWeeklyFloorPct: prefs?.opusGateMinQuotaWeeklyPct ?? 15,
  });
  const primaryLive = evaluateLivePoolQuota(prefs, quotaState, prefs?.opusGateModel);
  let proposal = rawProp;
  if (rawProp) {
    const isCodex = primaryLive.reviewerModel === 'codex';
    const live = primaryLive;
    const hasLivePool = !isCodex && (live.fiveHourPct !== null || live.weeklyPct !== null);
    const pool5hPct = isCodex
      ? null
      : live.fiveHourPct ??
        (rawProp.quotaPool === live.quotaPool ? rawProp.pool5hPct : null) ??
        rawProp.claude5hPct ??
        null;
    const poolWeeklyPct = isCodex
      ? null
      : live.weeklyPct ??
        (rawProp.quotaPool === live.quotaPool ? rawProp.poolWeeklyPct : null) ??
        rawProp.claudeWeeklyPct ??
        null;
    const quotaBlocked = isCodex
      ? false
      : hasLivePool
        ? live.quotaBlocked
        : rawProp.quotaPool === live.quotaPool
          ? Boolean(rawProp.quotaBlocked)
          : false;
    proposal = {
      ...rawProp,
      escalationRung: Number(rawProp.escalationRung || 0),
      recommendBoost: Boolean(rawProp.recommendBoost),
      errorSig: rawProp.errorSig || rawProp.lastErrorSig || '',
      errorSigCount: Number(rawProp.errorSigCount || rawProp.consecutiveErrors || 0),
      reviewerModel: live.reviewerModel,
      effectiveModel: live.reviewerModel,
      recommendedModelId: live.recommendedModelId,
      recommendedTier: 'high',
      workerName: live.workerName,
      quotaPool: live.quotaPool,
      pool5hPct,
      poolWeeklyPct,
      claude5hPct: quotaState?.claude?.fiveHourRemainingPct ?? rawProp.claude5hPct ?? null,
      claudeWeeklyPct: quotaState?.claude?.weeklyRemainingPct ?? rawProp.claudeWeeklyPct ?? null,
      gemini5hPct: quotaState?.gemini?.fiveHourRemainingPct ?? rawProp.gemini5hPct ?? null,
      geminiWeeklyPct: quotaState?.gemini?.weeklyRemainingPct ?? rawProp.geminiWeeklyPct ?? null,
      quotaBlocked,
      useFallback: false,
      fallbackAvailable: false,
      fallbackModel: null,
      fallbackModelId: '',
      fallbackWorkerName: '',
      fallbackFrom: '',
    };
  }
  return {
    ok: true,
    pluginInstalled,
    pluginDir,
    quotaState,
    budgetAdvice: {
      claudeBudget,
      carbonAvailable: false,
      useFallback: false,
      fallbackModel: null,
      effectiveModel: primaryLive.reviewerModel,
      quotaBlocked: primaryLive.reviewerModel === 'opus' ? primaryLive.quotaBlocked : false,
      recommendedModelId: primaryLive.recommendedModelId,
    },
    proposal,
  };
}

export function dismissOpusGateProposal(payload = {}, opts = {}) {
  const cid = typeof payload?.cascadeId === 'string' ? payload.cascadeId.trim() : '';
  if (!cid || !SAFE_CID_RE.test(cid)) {
    return { ok: false, error: 'invalid_cascade_id' };
  }
  const cur = readOpusGateProposal(cid, opts);
  if (!cur) {
    return { ok: true, cascadeId: cid, matched: false, currentPresent: false };
  }
  const curHash = String(cur.diffHash || '').trim();
  const curTs = Number(cur.ts || 0);
  const expectedHash = typeof payload?.diffHash === 'string' ? payload.diffHash.trim() : '';
  const expectedTs = Number(payload?.ts || 0);
  const currentActive = cur.dismissed !== true;
  if (expectedHash) {
    if (curHash !== expectedHash) {
      return { ok: true, cascadeId: cid, matched: false, currentPresent: currentActive };
    }
    if (expectedTs > 0 && curTs > 0 && curTs !== expectedTs) {
      return { ok: true, cascadeId: cid, matched: false, currentPresent: currentActive };
    }
  } else if (expectedTs > 0) {
    if (curTs !== expectedTs) {
      return { ok: true, cascadeId: cid, matched: false, currentPresent: currentActive };
    }
  } else if (payload?.strictCas) {
    if (curHash || curTs > 0) {
      return { ok: true, cascadeId: cid, matched: false, currentPresent: currentActive };
    }
  }
  writeOpusGateProposal(
    cid,
    {
      ...cur,
      dismissed: true,
      dismissedDiffHash: curHash || expectedHash || '',
    },
    opts
  );
  return { ok: true, cascadeId: cid, matched: true };
}

function execGitBriefAsync(absDir, args) {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-C', absDir, ...args],
      {
        timeout: 1500,
        maxBuffer: 192 * 1024,
        windowsHide: true,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
        encoding: 'utf8',
      },
      (err, stdout) => resolve(err ? '' : String(stdout || '').trim())
    );
  });
}

const REVIEWER_MODELS = Object.freeze({
  opus: Object.freeze({
    key: 'opus',
    modelId: 'claude-opus-5-5-high',
    workerName: 'review-opus',
    label: 'Claude Opus 5.5 (High)',
    shortLabel: 'Opus High',
    pool: 'claude',
    poolLabel: 'Claude',
  }),
  codex: Object.freeze({
    key: 'codex',
    modelId: 'codex-cli',
    workerName: 'codex_review',
    label: 'Codex CLI (Read-Only)',
    shortLabel: 'Codex',
    pool: 'codex',
    poolLabel: 'Codex',
  }),
});

export function normalizeReviewerModel(raw, fallback = 'opus') {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'codex') return 'codex';
  if (s === 'opus' || s === 'carbon') return 'opus';
  return fallback === 'codex' ? 'codex' : 'opus';
}

export function resolveReviewerSpec(rawModel) {
  return REVIEWER_MODELS[normalizeReviewerModel(rawModel, 'opus')];
}

function evaluateLivePoolQuota(prefs, quotaState, reviewerKey) {
  const spec = resolveReviewerSpec(reviewerKey);
  if (spec.key === 'codex') {
    return {
      reviewerModel: spec.key,
      recommendedModelId: spec.modelId,
      recommendedTier: 'high',
      workerName: spec.workerName,
      quotaPool: spec.pool,
      fiveHourPct: null,
      weeklyPct: null,
      quotaBlocked: false,
    };
  }
  const poolObj = quotaState?.[spec.pool] || null;
  const fiveHourPct = poolObj?.fiveHourRemainingPct ?? null;
  const weeklyPct = poolObj?.weeklyRemainingPct ?? null;
  const min5h = Number(prefs?.opusGateMinQuota5hPct ?? 20);
  const minWeekly = Number(prefs?.opusGateMinQuotaWeeklyPct ?? 15);
  const quotaBlocked =
    (fiveHourPct !== null && fiveHourPct < min5h) ||
    (weeklyPct !== null && weeklyPct < minWeekly);
  return {
    reviewerModel: spec.key,
    recommendedModelId: spec.modelId,
    recommendedTier: 'high',
    workerName: spec.workerName,
    quotaPool: spec.pool,
    fiveHourPct,
    weeklyPct,
    quotaBlocked,
  };
}

function resolveVerifiedWorkspaceDir(candidate, allowAnyDir = false) {
  const s = typeof candidate === 'string' ? candidate.trim() : '';
  if (!s) return '';
  return resolveLocalProjectDir(s) || (allowAnyDir && fs.existsSync(s) ? path.resolve(s) : '');
}

function boundDiffSnippet(rawDiff) {
  if (!rawDiff) return '';
  const lines = String(rawDiff).split(/\r?\n/).slice(0, MAX_DIFF_SNIPPET_LINES);
  let joined = lines.join('\n');
  if (joined.length > MAX_DIFF_SNIPPET_CHARS) {
    joined = `${joined.slice(0, MAX_DIFF_SNIPPET_CHARS)}\n... [truncated]`;
  }
  return joined.replace(/```/g, "'''");
}

export async function buildOpusHandoffBrief(payload = {}, opts = {}) {
  const cid = typeof payload?.cascadeId === 'string' ? payload.cascadeId.trim() : '';
  const rawKind = typeof payload?.kind === 'string' ? payload.kind.trim().toLowerCase() : '';
  const note = sanitizeInlineText(payload?.note || '', 500);
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const prefs = opts.studioPrefs || loadStudioPrefs(opts);
  const quotaState = loadQuotaState(opts);
  const prop = cid && SAFE_CID_RE.test(cid) ? readActiveProposal(cid, opts, now) : null;

  const kind = rawKind || prop?.kind || 'review';
  const defaultModel = normalizeReviewerModel(prefs?.opusGateModel, 'opus');
  const claudeBudget = checkOpusBudget(quotaState, {
    minWeeklyFloorPct: prefs?.opusGateMinQuotaWeeklyPct ?? 15,
  });
  const selectedModel = normalizeReviewerModel(payload?.model, defaultModel);
  const spec = resolveReviewerSpec(selectedModel);
  const liveSelected = evaluateLivePoolQuota(prefs, quotaState, selectedModel);
  const recommendedTier = 'high';
  const recommendedModelId = spec.modelId;

  const absDir =
    resolveVerifiedWorkspaceDir(prop?.worktreeRoot, opts.allowAnyDir) ||
    resolveVerifiedWorkspaceDir(payload?.dirPath, opts.allowAnyDir) ||
    '';

  const safeHighRisk = Array.isArray(prop?.highRiskFiles)
    ? prop.highRiskFiles.map((f) => sanitizePathSafe(f)).filter(Boolean).slice(0, 8)
    : [];
  const safePlanFiles = Array.isArray(prop?.planFiles)
    ? prop.planFiles.map((f) => sanitizePathSafe(f)).filter(Boolean).slice(0, 5)
    : [];

  let statusText = '';
  let diffStat = '';
  let diffSnippet = '';
  let baseRef = '';
  if (absDir) {
    const safeRelPaths = safeHighRisk.filter((p) => !path.isAbsolute(p) && !p.startsWith('..'));
    const diffArgs = safeRelPaths.length
      ? ['diff', 'HEAD', '-U3', '--', ...safeRelPaths]
      : ['diff', 'HEAD', '-U3'];
    const [curBranch, headSha, st, ds, dSnip] = await Promise.all([
      execGitBriefAsync(absDir, ['rev-parse', '--abbrev-ref', 'HEAD']),
      execGitBriefAsync(absDir, ['rev-parse', '--verify', '--quiet', 'HEAD']),
      execGitBriefAsync(absDir, ['status', '--short']),
      execGitBriefAsync(absDir, ['diff', 'HEAD', '--stat']),
      execGitBriefAsync(absDir, diffArgs),
    ]);
    statusText = st;
    diffStat = ds;
    diffSnippet = dSnip;
    const candidates =
      curBranch && curBranch !== 'main' && curBranch !== 'master'
        ? ['main', 'master', '@{upstream}']
        : ['@{upstream}'];
    for (const cand of candidates) {
      const sha = await execGitBriefAsync(absDir, ['rev-parse', '--verify', '--quiet', cand]);
      if (sha && (!headSha || sha !== headSha)) {
        baseRef = cand;
        break;
      }
    }
    if (!diffSnippet && baseRef) {
      const branchRange = `${baseRef}...HEAD`;
      const branchDiffArgs = safeRelPaths.length
        ? ['diff', '-U3', branchRange, '--', ...safeRelPaths]
        : ['diff', '-U3', branchRange, '--'];
      const [branchStat, branchSnippet] = await Promise.all([
        execGitBriefAsync(absDir, ['diff', '--stat', branchRange, '--']),
        execGitBriefAsync(absDir, branchDiffArgs),
      ]);
      if (!diffStat && branchStat) diffStat = branchStat;
      if (branchSnippet) diffSnippet = branchSnippet;
    }
  }

  let antiCheatDiff = '';
  if (absDir) {
    let antiCheatBase = 'HEAD';
    if (baseRef) {
      const mb = await execGitBriefAsync(absDir, ['merge-base', baseRef, 'HEAD']);
      if (mb) antiCheatBase = mb;
    }
    antiCheatDiff = await execGitBriefAsync(absDir, [
      '-c',
      'core.quotePath=false',
      'diff',
      antiCheatBase,
      '-U1',
      '--no-color',
      '-M',
      '--',
      ':(glob)**/*.test.*',
      ':(glob)**/*.spec.*',
      '.githooks',
      '.agents',
      'studio/plugin/maga-git-workflow',
      'AGENTS.md',
      'GEMINI.md',
    ]);
  }
  if (!antiCheatDiff) antiCheatDiff = diffSnippet;

  const antiCheat = antiCheatDiff
    ? auditTestDiffAntiCheat(antiCheatDiff)
    : { ok: true, passed: true, stats: { assertionsAdded: 0, assertionsRemoved: 0, testFilesTouched: 0 }, violations: [] };

  const scopeLines = [];
  if (absDir) scopeLines.push(`- Active Worktree: \`${sanitizePathSafe(absDir)}\``);
  scopeLines.push(
    `- Gate Kind: \`${sanitizeInlineText(kind, 32)}\` (target model: \`${spec.modelId}\`)`
  );
  if (prop?.reason) scopeLines.push(`- Trigger Reason: ${sanitizeInlineText(prop.reason, 220)}`);
  if (safeHighRisk.length > 0) {
    scopeLines.push(`- High-Risk Files: ${safeHighRisk.map((f) => `\`${f}\``).join(', ')}`);
  }
  if (safePlanFiles.length > 0) {
    scopeLines.push(`- Plan / Design Artifacts: ${safePlanFiles.map((f) => `\`${f}\``).join(', ')}`);
  }
  if (antiCheat && !antiCheat.passed) {
    const summaryAlerts = antiCheat.violations
      .slice(0, 6)
      .map((v) => `[${v.code}] ${sanitizeInlineText(v.detail, 120)}`)
      .join(' | ');
    scopeLines.push(`- Test Anti-Cheat Alerts (${antiCheat.violations.length}): ${summaryAlerts}`);
  }
  if (Number(prop?.consecutiveErrors) > 0) {
    const safeSig = prop?.lastErrorSig ? ` (${sanitizeInlineText(prop.lastErrorSig, 160)})` : '';
    scopeLines.push(`- Consecutive Tool Errors: ${prop.consecutiveErrors}${safeSig}`);
  }
  if (note) scopeLines.push(`- User Note: ${note}`);
  if (statusText) {
    scopeLines.push(`- Git Status:\n\`\`\`text\n${statusText.split(/\r?\n/).slice(0, 20).join('\n')}\n\`\`\``);
  }
  if (diffStat) {
    scopeLines.push(`- Diff Summary:\n\`\`\`text\n${diffStat.split(/\r?\n/).slice(0, 20).join('\n')}\n\`\`\``);
  }
  const boundedDiff = boundDiffSnippet(diffSnippet);
  if (boundedDiff) {
    scopeLines.push(`- Diff Snippet (<= ${MAX_DIFF_SNIPPET_LINES} lines):\n\`\`\`diff\n${boundedDiff}\n\`\`\``);
  }
  const scopeBlock = scopeLines.join('\n');

  let relatedClaimsBlock = '';
  if (cid && SAFE_CID_RE.test(cid) && (safeHighRisk.length > 0 || diffStat)) {
    try {
      const stateDir = opts.stateDir || STATE_DIR;
      const storedClaims = loadStoredV4ItemsForBrief(cid, { stateDir, worktreePath: absDir });
      const matchedClaims = selectDiffScopedV4Claims(storedClaims, {
        highRiskFiles: safeHighRisk,
        diffStat,
        maxItems: 3,
      });
      const claimLines = formatV4WorkingMemoryLines(matchedClaims, { maxItems: 3, maxChars: 900 });
      if (claimLines.length > 0) {
        relatedClaimsBlock = [
          '',
          '## Related Prior Session Claims (Verify Independently Against Diff)',
          'Prior-session claims below are NOT authoritative conclusions; verify each independently against the raw diff above.',
          ...claimLines,
        ].join('\n');
      }
    } catch {}
  }

  const falsificationBullet =
    `- Prioritize: (a) what real-environment observation would falsify the riskiest boundary assumption, (b) silent outside-diff host/data omissions, and (c) inspecting live probe/screenshot/pulse evidence when present rather than relying only on diff and unit-test counts.`;
  const swarmPrompt =
    spec.key === 'codex'
      ? [
          `[MAGA Review Gate · ${sanitizeInlineText(kind, 32)}] Please invoke the read-only \`codex_review\` MCP tool from \`maga-codex\` (NOT \`swarm\`) to perform a ${spec.label} checkpoint review.`,
          `- Pass concise goal/diff context, keep the review strictly read-only, and verify findings directly against raw diff & test output.`,
          falsificationBullet,
          `- Summarize the returned Verdict (\`APPROVE\` / \`REVISE\` / \`HOLD\`) and P0/P1/P2 findings (\`file:line\`).`,
          '',
          '### Gate Context',
          scopeBlock,
          relatedClaimsBlock,
        ]
          .filter(Boolean)
          .join('\n')
      : [
          `[MAGA Review Gate · ${sanitizeInlineText(kind, 32)}] Please load the \`opus-gate\` skill and delegate a compact, read-only ${spec.label} checkpoint review via \`swarm\` using worker \`${spec.workerName}\` with \`model: "${spec.modelId}"\`.`,
          `- Only use \`fork: "coordinator"\` if \`${sanitizeInlineText(kind, 32)}\` is \`debug\` escalation; otherwise omit \`fork\` to keep context compact.`,
          `- Instruct \`${spec.workerName}\` to inspect read-only using batched parallel reads/checks within **<= 3 turns**, keep output under **500 words**, verify directly against raw diff & test output (Escape Valve: read at most <= 2 extra files ONLY if claims contradict raw diff), and post \`@coordinator [done]\` with Verdict (\`APPROVE\` / \`REVISE\` / \`HOLD\`) and P0/P1/P2 findings (\`file:line\`).`,
          falsificationBullet,
          '',
          '### Gate Context',
          scopeBlock,
          relatedClaimsBlock,
        ]
          .filter(Boolean)
          .join('\n');

  return {
    ok: true,
    kind,
    reviewerModel: spec.key,
    effectiveModel: spec.key,
    workerName: spec.workerName,
    quotaPool: spec.pool,
    recommendedTier,
    recommendedModelId,
    quotaBlocked: liveSelected.quotaBlocked,
    useFallback: false,
    fallbackModel: null,
    fallbackFrom: '',
    antiCheat: { available: Boolean(antiCheatDiff), ...antiCheat },
    budgetDecision: claudeBudget,
    quotaState,
    swarmPrompt,
  };
}

function resolveLineageRootFromStore(lineage, cid) {
  const safeCid = typeof cid === 'string' && SAFE_CID_RE.test(cid) ? path.basename(cid) : '';
  if (!safeCid || !lineage || typeof lineage !== 'object') return safeCid;
  const byTo = lineage.byTo && typeof lineage.byTo === 'object' ? lineage.byTo : null;
  const byFrom = lineage.byFrom && typeof lineage.byFrom === 'object' ? lineage.byFrom : null;
  let rootCid = safeCid;
  let matched = false;
  if (byTo || byFrom) {
    const visited = new Set([safeCid]);
    let cur = safeCid;
    for (let hop = 0; hop < 32; hop += 1) {
      const parentEdge = byTo?.[cur];
      const parentCid =
        typeof parentEdge?.fromCid === 'string' && SAFE_CID_RE.test(parentEdge.fromCid.trim())
          ? path.basename(parentEdge.fromCid.trim())
          : '';
      if (!parentCid || visited.has(parentCid)) break;
      matched = true;
      visited.add(parentCid);
      cur = parentCid;
    }
    rootCid = cur;
    if (!matched && Array.isArray(byFrom?.[safeCid]) && byFrom[safeCid].length > 0) {
      matched = true;
    }
  }
  if (!matched && Array.isArray(lineage.edges)) {
    const match = lineage.edges.find((e) => e && (e.toCid === safeCid || e.fromCid === safeCid));
    if (match) {
      const cand = typeof match.rootCid === 'string' ? match.rootCid.trim() : typeof match.fromCid === 'string' ? match.fromCid.trim() : '';
      if (cand && SAFE_CID_RE.test(cand)) rootCid = path.basename(cand);
    }
  }
  return rootCid;
}

function readLatestLineageV4Docs(stateDir, candidateCids) {
  if (!stateDir || !Array.isArray(candidateCids) || candidateCids.length === 0) return [];
  const targets = [];
  for (const raw of candidateCids) {
    const safe = typeof raw === 'string' && SAFE_CID_RE.test(raw.trim()) ? path.basename(raw.trim()) : '';
    if (safe && !targets.includes(safe)) targets.push(safe);
  }
  if (targets.length === 0) return [];
  const v4Dir = path.join(stateDir, 'lineage-v4');
  let entries;
  try {
    entries = fs.readdirSync(v4Dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const docs = [];
  for (const targetId of targets) {
    const exact = `${targetId}.json`;
    const prefix = `${targetId}--`;
    const names = entries
      .filter((ent) => ent.isFile() && (ent.name === exact || (ent.name.startsWith(prefix) && ent.name.endsWith('.json'))))
      .map((ent) => ent.name)
      .slice(0, 32);
    if (names.length === 0) continue;
    const files =
      names.length === 1
        ? [{ fp: path.join(v4Dir, names[0]), mtimeMs: 0 }]
        : names
            .map((name) => {
              const fp = path.join(v4Dir, name);
              return { fp, mtimeMs: fs.statSync(fp, { throwIfNoEntry: false })?.mtimeMs || 0 };
            })
            .sort((a, b) => b.mtimeMs - a.mtimeMs || b.fp.localeCompare(a.fp));
    let best = null;
    for (const { fp, mtimeMs } of files) {
      if (best && mtimeMs < best.mtimeMs) break;
      const doc = readJsonOrFallback(fp, null);
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) continue;
      if (doc.schema !== undefined && doc.schema !== 4) continue;
      const docCid = typeof doc.cid === 'string' && SAFE_CID_RE.test(doc.cid.trim()) ? path.basename(doc.cid.trim()) : '';
      if (docCid && docCid !== targetId) continue;
      const stamp = Number(doc.updatedAtMs) || 0;
      const rev = Number(doc.revision) || 0;
      const ver = Number(doc.version) || 0;
      if (
        !best ||
        mtimeMs > best.mtimeMs ||
        (mtimeMs === best.mtimeMs && (stamp > best.stamp || (stamp === best.stamp && (rev > best.rev || ver > best.ver))))
      ) {
        best = { doc, mtimeMs, stamp, rev, ver };
      }
    }
    if (best) docs.push(best.doc);
  }
  return docs;
}

/**
 * Distills a clean, zero-CoT `/boost` handoff brief from active failure signature,
 * Lineage Charter goals/guardrails, and bounded workspace diff stat.
 */
export async function buildBoostHandoffBrief(payload = {}, opts = {}) {
  const cid = typeof payload?.cascadeId === 'string' ? payload.cascadeId.trim() : '';
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const prop = cid && SAFE_CID_RE.test(cid) ? readActiveProposal(cid, opts, now) : null;
  const stateDir = opts.stateDir || STATE_DIR;

  const absDir =
    resolveVerifiedWorkspaceDir(prop?.worktreeRoot, opts.allowAnyDir) ||
    resolveVerifiedWorkspaceDir(payload?.dirPath, opts.allowAnyDir) ||
    '';
  const errorSig = sanitizeInlineText(
    payload?.errorSig || prop?.errorSig || prop?.lastErrorSig || prop?.reason || '',
    180
  );
  const errorSigCount = Math.max(
    0,
    Number(payload?.errorSigCount ?? prop?.errorSigCount ?? prop?.consecutiveErrors ?? 0) || 0
  );
  const note = sanitizeInlineText(payload?.note || '', 320);

  let rootGoal = '';
  let guardrails = [];
  if (cid && stateDir) {
    const lineage = readJsonOrFallback(path.join(stateDir, 'handoff-lineage.json'), null);
    const rootCid = resolveLineageRootFromStore(lineage, cid);
    for (const v4Doc of readLatestLineageV4Docs(stateDir, [cid, rootCid])) {
      if (!rootGoal) {
        rootGoal = sanitizeInlineText(
          v4Doc.derivedSummary?.goal ||
            v4Doc.userGoalOverride ||
            v4Doc.rootUserGoal ||
            v4Doc.rootGoal ||
            v4Doc.goal ||
            v4Doc.cachedStatusPreview?.summary?.goal ||
            '',
          220
        );
      }
      if (guardrails.length === 0) {
        const rawGuardrails =
          Array.isArray(v4Doc.derivedSummary?.guardrails) && v4Doc.derivedSummary.guardrails.length > 0
            ? v4Doc.derivedSummary.guardrails
            : Array.isArray(v4Doc.guardrails) && v4Doc.guardrails.length > 0
              ? v4Doc.guardrails
              : Array.isArray(v4Doc.userGuardrails) && v4Doc.userGuardrails.length > 0
                ? v4Doc.userGuardrails
                : Array.isArray(v4Doc.v4Items)
                  ? v4Doc.v4Items.filter((it) => it && it.kind === 'user_veto')
                  : [];
        guardrails = rawGuardrails
          .map((g) => sanitizeInlineText(typeof g === 'string' ? g : g?.rule || g?.text || g?.statement || '', 120))
          .filter(Boolean)
          .slice(0, 3);
      }
      if (rootGoal && guardrails.length > 0) break;
    }
  }

  let diffStat = '';
  if (absDir) {
    diffStat = await execGitBriefAsync(absDir, ['diff', 'HEAD', '--stat']);
  }

  const lines = ['Investigate and fix this persistent failure cleanly with verification tests:'];
  if (rootGoal) lines.push(`- Goal: ${rootGoal}`);
  if (errorSig) {
    lines.push(`- Failure (${errorSigCount > 0 ? `${errorSigCount}x` : 'repeated'}): ${errorSig}`);
  } else {
    lines.push('- Failure: persistent command/test loop');
  }
  if (absDir) lines.push(`- Worktree: ${sanitizePathSafe(absDir)}`);
  const touched = Array.isArray(prop?.highRiskFiles)
    ? prop.highRiskFiles.map((f) => sanitizePathSafe(f)).filter(Boolean).slice(0, 6)
    : [];
  if (touched.length > 0) lines.push(`- Key Files: ${touched.join(', ')}`);
  if (diffStat) {
    const compactStat = diffStat
      .split(/\r?\n/)
      .slice(0, 6)
      .map((l) => sanitizeInlineText(l, 100))
      .filter(Boolean)
      .join(' | ');
    if (compactStat) lines.push(`- Diff Stat: ${compactStat}`);
  }
  if (guardrails.length > 0) lines.push(`- Guardrails: ${guardrails.join(' ; ')}`);
  if (note) lines.push(`- Focus Note: ${note}`);

  let brief = lines.join('\n');
  if (brief.length > 1600) brief = `${brief.slice(0, 1597)}...`;

  return {
    ok: true,
    cascadeId: cid,
    brief,
    errorSig,
    errorSigCount,
    worktreeRoot: absDir ? sanitizePathSafe(absDir) : '',
  };
}

export async function handleOpusGateRpc(action, payload = {}, opts = {}) {
  switch (resolveCanonicalRpcAction(action)) {
    case 'opus.quota.save':
      return saveQuotaState(payload, opts);
    case 'opus.status.get':
      return getOpusGateStatus(payload, opts);
    case 'opus.proposal.dismiss':
      return dismissOpusGateProposal(payload, opts);
    case 'opus.handoff.build':
      return buildOpusHandoffBrief(payload, opts);
    case 'opus.boostHandoff.build':
      return buildBoostHandoffBrief(payload, opts);
    case 'opus.plugin.sync':
      return syncOpusGatePlugin(payload, opts);
    default:
      return { ok: false, error: 'unknown_opus_gate_action' };
  }
}
