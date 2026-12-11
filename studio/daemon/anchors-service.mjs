/**
 * Daemon-side Compaction Generation, Deterministic Locks & Milestone Handoff Service
 * (`studio/daemon/anchors-service.mjs`):
 * - Syncs/verifies managed `maga-anchors` plugin (`~/.gemini/config/plugins/maga-anchors`)
 * - Serves per-conversation compaction generation `G` & repo context
 * - Detects/cleans retired Pillar 2 state caches & reports legacy `.agents/rules/anchors.local.md` files
 * - Executes user-click-only Milestone Handoff (`ConversationService/CreateConversation` with
 *   sanitized `<untrusted_reference>` wrapping and HTTP 200 + `conversation.id` read-back verification)
 */
import { transcriptPaths } from '../../core/shared/transcript.mjs';
import { redactSensitiveText } from '../../core/shared/redact.mjs';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readJsonOrFallback, writeAtomicUtf8 } from '../../core/daemon/env.mjs';
import { withReadOnlyDb } from '../../core/shared/sqlite.mjs';
import { resolveCanonicalRpcAction } from '../shared/rpc-contract.mjs';
import {
  isPluginInstalled,
  syncManagedPlugin,
  verifyPluginHookNodeRuntime,
} from './plugin-sync.mjs';
import {
  readCompactionGenerationCount,
  resolveAnchorPaths,
} from '../../core/shared/anchor-paths.mjs';
import {
  buildFallbackHandoffTitle,
  generateHandoffTitle,
  recordHandoffLineage,
  registerPendingHandoffNonce,
  resolveHandoffLineageForCid,
} from './handoff-lineage.mjs';
import {
  extractLosslessHandoffTranscript,
  getCachedHandoffSummaryMeta,
  sanitizeUntrustedSummaryBlock,
} from './handoff-transcript.mjs';
import {
  buildCharterViewModel,
  filterEscortReceiptByActiveState,
  hasStoredCharterForCid,
  readCachedLineageCharterPreview,
  redistillLineageCharter,
  runSerializedCharterOp,
  syncAndBuildLineageCharter,
  syncAndBuildLineageCharterSerialized,
  updateLineageCharterSerialized,
} from './lineage-charter.mjs';
import {
  buildWorkspaceTruthFast,
  hasV4ArtifactForCid,
  listActiveRepoPitfalls,
  readEscortReceipts,
} from './lineage-anchors-v4.mjs';

const PLUGIN_NAME = 'maga-anchors';
const REQUIRED_PLUGIN_FILES = [
  'plugin.json',
  'hooks.json',
  'mcp_config.json',
  'rules/AGENTS.md',
  'mcp/anchors-mcp-server.mjs',
  'hooks/anchor-guard.mjs',
  'hooks/lib/anchor-paths.mjs',
  'hooks/lib/pulse-adoption.mjs',
  'hooks/lib/reanchor.mjs',
  'hooks/lib/core.gen.mjs',
];
const PLUGIN_FILES = [...REQUIRED_PLUGIN_FILES, 'skills/anchors/SKILL.md'];
const EXECUTABLE_PLUGIN_FILES = new Set(['hooks/anchor-guard.mjs', 'mcp/anchors-mcp-server.mjs']);
const SAFE_CID_RE = /^[A-Za-z0-9_-]{4,128}$/;
const LEGACY_ANCHORS_MARKER = '<!-- BEGIN maga-anchors-local -->';
const realpathNative = fs.realpathSync.native || fs.realpathSync;

const RETIRED_PROPOSAL_ACTIONS = new Set([
  'acceptAnchorProposal',
  'rejectAnchorProposal',
  'removeActiveAnchor',
]);

export function isAnchorsPluginInstalled(opts = {}) {
  return isPluginInstalled(PLUGIN_NAME, REQUIRED_PLUGIN_FILES, opts);
}

export function verifyAnchorsHookNodeRuntime(opts = {}) {
  return verifyPluginHookNodeRuntime(PLUGIN_NAME, { requireSqlite: false }, opts);
}

/**
 * Inspects a repo for a leftover AGY-generated `.agents/rules/anchors.local.md` file from
 * retired Pillar 2 so doctor/status can warn the user without silently mutating repo rules.
 */
export function inspectLegacyLocalAnchorsFile(repoRoot) {
  if (!repoRoot || typeof repoRoot !== 'string') return '';
  const targetMd = path.join(repoRoot, '.agents', 'rules', 'anchors.local.md');
  try {
    if (!fs.existsSync(targetMd)) return '';
    const content = fs.readFileSync(targetMd, 'utf8');
    if (content.includes(LEGACY_ANCHORS_MARKER)) return targetMd;
  } catch {}
  return '';
}

/**
 * Explicitly removes retired AGY-generated `.agents/rules/anchors.local.md` (only when carrying
 * `LEGACY_ANCHORS_MARKER`) and `.agents/rules/.anchors-meta.json` while keeping `.git/info/exclude` intact.
 */
export function cleanupRetiredLocalAnchors(repoRoot) {
  if (!repoRoot || typeof repoRoot !== 'string') return { ok: false, removed: [] };
  const removed = [];
  const targetMd = inspectLegacyLocalAnchorsFile(repoRoot);
  if (targetMd) {
    try {
      fs.rmSync(targetMd, { force: true });
      removed.push(targetMd);
    } catch {}
  }
  const metaJson = path.join(repoRoot, '.agents', 'rules', '.anchors-meta.json');
  try {
    if (fs.existsSync(metaJson)) {
      fs.rmSync(metaJson, { force: true });
      removed.push(metaJson);
    }
  } catch {}
  return { ok: true, removed };
}

function pruneRetiredStateDirs(opts = {}) {
  const paths = resolveAnchorPaths(opts);
  const removedDirs = [];
  for (const dir of [paths.proposalsDir, paths.pendingWritesDir]) {
    if (!dir) continue;
    try {
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
        removedDirs.push(dir);
      }
    } catch {}
  }
  return removedDirs;
}

export function syncAnchorsPlugin({ remove = false } = {}, opts = {}) {
  const res = syncManagedPlugin(
    {
      pluginName: PLUGIN_NAME,
      pluginFiles: PLUGIN_FILES,
      requiredFiles: REQUIRED_PLUGIN_FILES,
      executableFiles: EXECUTABLE_PLUGIN_FILES,
      remove,
    },
    opts
  );
  if (res?.ok && !remove) {
    const pruned = pruneRetiredStateDirs(opts);
    if (pruned.length > 0) {
      return { ...res, prunedRetiredDirs: pruned };
    }
  }
  return res;
}

function getSafeCid(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return SAFE_CID_RE.test(s) ? path.basename(s) : '';
}

function resolveRepoGitRoots(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return null;
  let cur;
  try {
    const st = fs.statSync(dirPath, { throwIfNoEntry: false });
    if (!st) return null;
    cur = realpathNative(st.isDirectory() ? dirPath : path.dirname(dirPath));
  } catch {
    return null;
  }
  for (let depth = 0; depth < 64; depth += 1) {
    const dotGit = path.join(cur, '.git');
    try {
      const gst = fs.statSync(dotGit, { throwIfNoEntry: false });
      if (gst) {
        if (gst.isDirectory()) {
          const commonDir = realpathNative(dotGit);
          return { topLevel: cur, commonDir, mainRoot: cur };
        }
        if (gst.isFile()) {
          const ptr = fs.readFileSync(dotGit, 'utf8').trim();
          const m = ptr.match(/^gitdir:\s*(.+)$/im);
          if (!m || !m[1]) return null;
          const gitDirRaw = path.resolve(cur, m[1].trim());
          const gitDir = fs.existsSync(gitDirRaw) ? realpathNative(gitDirRaw) : gitDirRaw;
          let commonDir = gitDir;
          const commonFile = path.join(gitDir, 'commondir');
          try {
            if (fs.existsSync(commonFile)) {
              const relCommon = fs.readFileSync(commonFile, 'utf8').trim();
              if (relCommon) {
                const resolvedCommon = path.resolve(gitDir, relCommon);
                commonDir = fs.existsSync(resolvedCommon) ? realpathNative(resolvedCommon) : resolvedCommon;
              }
            }
          } catch {}
          const mainRoot = path.basename(commonDir) === '.git' ? path.dirname(commonDir) : cur;
          return { topLevel: cur, commonDir, mainRoot };
        }
      }
    } catch {}
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return null;
}

function readJsonSafeOrNull(filePath) {
  return readJsonOrFallback(filePath, null);
}

const COMPACTION_COUNT_CACHE_MAX = 120;
const compactionCountCache = new Map(); // canonical dbPath -> { stamp, count }

function readSqliteStampPart(filePath) {
  try {
    const st = fs.statSync(filePath, { throwIfNoEntry: false });
    return st && st.isFile() ? `${st.mtimeMs}:${st.size}` : '';
  } catch {
    return '';
  }
}

function computeSqliteFileStamp(dbPath) {
  const mainPart = readSqliteStampPart(dbPath);
  if (!mainPart) return '';
  return `${mainPart}|${readSqliteStampPart(`${dbPath}-wal`)}|${readSqliteStampPart(`${dbPath}-shm`)}`;
}

function readCachedCompactionGenerationCount(cid, paths, opts) {
  if (!cid) return 0;
  const dbPath = path.resolve(paths.conversationsDir, `${cid}.db`);
  const stamp = computeSqliteFileStamp(dbPath);
  if (!stamp) {
    compactionCountCache.delete(dbPath);
    return 0;
  }
  const cached = compactionCountCache.get(dbPath);
  if (cached && cached.stamp === stamp) {
    compactionCountCache.delete(dbPath);
    compactionCountCache.set(dbPath, cached);
    return cached.count;
  }
  const count = readCompactionGenerationCount(cid, opts);
  if (compactionCountCache.size >= COMPACTION_COUNT_CACHE_MAX) {
    const oldestKey = compactionCountCache.keys().next().value;
    if (oldestKey !== undefined) compactionCountCache.delete(oldestKey);
  }
  compactionCountCache.set(dbPath, { stamp, count });
  return count;
}

function resolveCharterGitRoots(cid, rawRepoRoot, paths) {
  let inferredRepoRoot = typeof rawRepoRoot === 'string' ? rawRepoRoot.trim() : '';
  if (cid && !inferredRepoRoot) {
    const convWt = readJsonSafeOrNull(path.join(paths.stateDir, 'conv-worktrees', `${cid}.json`));
    if (convWt?.repoRoot || convWt?.mainRoot || convWt?.worktreePath) {
      inferredRepoRoot = convWt.repoRoot || convWt.mainRoot || convWt.worktreePath;
    }
  }
  const gitRoots = inferredRepoRoot ? resolveRepoGitRoots(inferredRepoRoot) : null;
  const canonicalRepo = gitRoots?.mainRoot || gitRoots?.topLevel || inferredRepoRoot;
  return { inferredRepoRoot, gitRoots, canonicalRepo };
}

const pendingCharterProjections = new Map(); // charterFile -> timer

function scheduleBackgroundCharterProjection(charterFile, cid, paths, gitRoots, opts = {}) {
  if (!charterFile || pendingCharterProjections.has(charterFile)) return false;
  const timer = setTimeout(() => {
    pendingCharterProjections.delete(charterFile);
    void runSerializedCharterOp(charterFile, () => {
      if (!paths?.stateDir || !fs.existsSync(paths.stateDir)) return;
      try {
        syncAndBuildLineageCharter(cid, paths, { gitRoots, persist: true, opts });
      } catch {}
    }).catch(() => {});
  }, 0);
  if (typeof timer?.unref === 'function') timer.unref();
  pendingCharterProjections.set(charterFile, timer);
  return true;
}

function buildFastPendingV4Preview(cid, paths, { cached, gitRoots, handoffLineage, repoPitfalls }) {
  const diskDoc = cached?.charterFile ? readJsonSafeOrNull(cached.charterFile) : null;
  const validV4 = Boolean(diskDoc && typeof diskDoc === 'object' && diskDoc.schema === 4);
  const dismissedSet = new Set(validV4 && Array.isArray(diskDoc.dismissedIds) ? diskDoc.dismissedIds : []);
  const resolvedSet = new Set(validV4 && Array.isArray(diskDoc.resolvedIds) ? diskDoc.resolvedIds : []);
  const v4Items = (validV4 && Array.isArray(diskDoc.v4Items) ? diskDoc.v4Items : []).filter(
    (it) =>
      it &&
      it.id &&
      it.source !== 'learn_pivot' &&
      !String(it.id).startsWith('v4:pivot:') &&
      !dismissedSet.has(it.id) &&
      !resolvedSet.has(it.id)
  );
  const vetoCount = v4Items.filter((it) => it.kind === 'user_veto').length;
  const deadEndCount = v4Items.filter((it) => it.kind === 'verified_dead_end').length;
  const quantAnchorCount = v4Items.filter((it) => it.kind === 'quant_anchor').length;
  const agreementCount = vetoCount + quantAnchorCount;
  const milestones = (validV4 && Array.isArray(diskDoc.milestones) ? diskDoc.milestones : []).filter(
    (m) => m && m.id && !dismissedSet.has(m.id)
  );
  const milestoneCount = milestones.length;
  const milestoneDoneCount = milestones.filter((m) => m.status === 'done').length;
  const rawReceipt = readEscortReceipts(cid, paths).latestReceipt || null;
  const blockedIds = new Set([...dismissedSet, ...resolvedSet]);
  const activePitfallIds = Array.isArray(repoPitfalls)
    ? new Set(repoPitfalls.map((p) => (p && typeof p.id === 'string' ? p.id.trim() : '')).filter(Boolean))
    : null;
  const latestReceipt = filterEscortReceiptByActiveState(rawReceipt, blockedIds, activePitfallIds);
  const hopIndex = Array.isArray(handoffLineage?.ancestors) ? handoffLineage.ancestors.length : 0;
  const hopCount = Math.max(hopIndex + 1, Array.isArray(handoffLineage?.chain) ? handoffLineage.chain.length : 1);
  const revision = validV4 ? Number(diskDoc.revision) || 0 : 0;
  const phase = (validV4 && typeof diskDoc.phaseOverride === 'string' && diskDoc.phaseOverride) || 'EXECUTING';
  const rootGoalRaw = validV4 ? String(diskDoc.userGoalOverride || diskDoc.rootUserGoal || '') : '';
  const activeWorktreeRoot = gitRoots?.topLevel || cached?.worktreePath || '';
  return {
    phase,
    docDrifts: [],
    activeSubWorktree: null,
    activeWorktreeRoot,
    workspaceTruth: buildWorkspaceTruthFast(gitRoots, activeWorktreeRoot),
    summary: {
      schema: 4,
      rootCid: (validV4 && diskDoc.rootCid) || handoffLineage?.rootCid || cid,
      tipCid: (validV4 && diskDoc.tipCid) || handoffLineage?.chainTip?.cid || cid,
      isAncestorView: Boolean(handoffLineage?.chainTip?.cid && handoffLineage.chainTip.cid !== cid),
      cid,
      storageKey: cached?.storageKey || '',
      version: validV4 ? Number(diskDoc.version) || 0 : 0,
      revision,
      hopIndex,
      hopCount,
      rootGoal: rootGoalRaw.length > 140 ? `${rootGoalRaw.slice(0, 139)}…` : rootGoalRaw,
      artifactCount: 0,
      phase,
      hasUserEdits: Boolean(revision > 0 || (validV4 && diskDoc.userGoalOverride)),
      v4ItemCount: v4Items.length,
      vetoCount,
      deadEndCount,
      quantAnchorCount,
      agreementCount,
      milestoneCount,
      milestoneDoneCount,
      latestReceipt,
      repoPitfallCount: Array.isArray(repoPitfalls) ? repoPitfalls.length : 0,
      hasSignal: Boolean(v4Items.length > 0 || milestoneCount > 0 || latestReceipt || hopCount >= 2 || revision > 0),
      pending: true,
    },
  };
}

function readMergedConvAnchorState(cid, paths) {
  if (!cid || !paths) return { transcriptCheckpoints: 0, lastAnchorRecordEpoch: -1 };
  const candidates = [];
  const seen = new Set();
  const push = (fp) => {
    if (!fp) return;
    const key = path.resolve(fp);
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(fp);
  };
  if (paths.antigravityDir) push(path.join(paths.antigravityDir, 'plugin_data', PLUGIN_NAME, `${cid}.json`));
  if (paths.pluginDataDir) push(path.join(paths.pluginDataDir, `${cid}.json`));
  if (paths.anchorsDataDir) push(path.join(paths.anchorsDataDir, `${cid}.json`));

  let transcriptCheckpoints = 0;
  let lastAnchorRecordEpoch = -1;
  for (const fp of candidates) {
    const raw = readJsonSafeOrNull(fp);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const txCp = Number(raw.transcriptCheckpoints);
    if (Number.isFinite(txCp) && txCp > transcriptCheckpoints) transcriptCheckpoints = txCp;
    const epoch = raw.lastAnchorRecordEpoch;
    if (epoch !== null && epoch !== undefined && epoch !== '' && Number.isFinite(Number(epoch))) {
      lastAnchorRecordEpoch = Math.max(lastAnchorRecordEpoch, Number(epoch));
    }
  }
  return { transcriptCheckpoints, lastAnchorRecordEpoch };
}

export function getAnchorsStatus(payload = {}, opts = {}) {
  const paths = resolveAnchorPaths(opts);
  const cid = getSafeCid(payload.cascadeId || payload.cid);
  const pluginInstalled = isAnchorsPluginInstalled(opts);
  const convState = cid ? readMergedConvAnchorState(cid, paths) : { transcriptCheckpoints: 0, lastAnchorRecordEpoch: -1 };
  const compactionCount = cid
    ? Math.max(readCachedCompactionGenerationCount(cid, paths, opts), convState.transcriptCheckpoints)
    : 0;

  const { gitRoots, canonicalRepo } = resolveCharterGitRoots(cid, payload.repoRoot, paths);
  const nowMs = Number(opts.now) > 0 ? Math.floor(Number(opts.now)) : Date.now();
  const repoPitfalls = canonicalRepo
    ? listActiveRepoPitfalls(canonicalRepo, paths, { excludeCid: cid, now: nowMs })
    : [];
  const legacyAnchorsFile = canonicalRepo ? inspectLegacyLocalAnchorsFile(canonicalRepo) : '';
  const handoffLineage = cid ? resolveHandoffLineageForCid(cid, opts) : null;
  const hasStoredCharter = Boolean(cid && hasStoredCharterForCid(cid, paths, { gitRoots }));
  const hasV4Signal = Boolean(
    cid && (hasV4ArtifactForCid(cid, paths) || convState.lastAnchorRecordEpoch >= 0)
  );
  const shouldInspectHandoffContext = Boolean(
    cid &&
      !opts.skipCharterSync &&
      (compactionCount >= 1 || handoffLineage?.chainTip || handoffLineage?.handedOffFrom || hasStoredCharter || hasV4Signal)
  );
  const handoffSummaryMeta = shouldInspectHandoffContext ? getCachedHandoffSummaryMeta(cid, paths) : null;
  let charterPreview = null;
  if (shouldInspectHandoffContext) {
    if (opts.syncImmediate === true) {
      charterPreview = syncAndBuildLineageCharter(cid, paths, {
        gitRoots,
        persist: opts.persist !== false,
        opts,
      });
    } else {
      const cached = readCachedLineageCharterPreview(cid, paths, { gitRoots, worktreePath: opts.worktreePath || '' });
      if (cached.hit && cached.preview) {
        charterPreview = cached.preview;
        if (!cached.fresh && opts.persist !== false) {
          scheduleBackgroundCharterProjection(cached.charterFile, cid, paths, gitRoots, opts);
        }
      } else {
        charterPreview = buildFastPendingV4Preview(cid, paths, {
          cached,
          gitRoots,
          handoffLineage,
          repoPitfalls,
        });
        if (opts.persist !== false && cached.charterFile) {
          scheduleBackgroundCharterProjection(cached.charterFile, cid, paths, gitRoots, opts);
        }
      }
    }
  }
  const activeParentSchedules = shouldInspectHandoffContext ? readActiveParentSchedules(cid, paths) : [];
  const handoffReArmed = Boolean(
    handoffLineage?.chainTip &&
      compactionCount > Number(handoffLineage.latestCompactionCountAtHandoff || 0)
  );
  const handoffRecommended = compactionCount >= 2 && (!handoffLineage?.chainTip || handoffReArmed);

  const activeWorktreeRoot =
    charterPreview?.activeSubWorktree?.topLevel || charterPreview?.activeWorktreeRoot || gitRoots?.topLevel || '';
  const workspaceTruth =
    charterPreview?.workspaceTruth ||
    buildWorkspaceTruthFast(gitRoots, activeWorktreeRoot);

  return {
    ok: true,
    pluginInstalled,
    cascadeId: cid,
    compactionCount,
    handoffRecommended,
    handoffReArmed,
    handoffLineage,
    handoffSummaryMeta,
    handoffPhase: charterPreview?.phase || 'EXECUTING',
    docDrifts: [],
    charterSummary: charterPreview?.summary || null,
    activeParentSchedules,
    activeWorktreeRoot,
    repoRoot: canonicalRepo || '',
    repoPitfalls,
    workspaceTruth,
    // Keep empty `proposals` array so untouched callers such as `remote/studio-bridge.mjs` remain compatible
    proposals: [],
    ...(legacyAnchorsFile ? { legacyAnchorsFile } : {}),
  };
}

export function getLineageCharter(payload = {}, opts = {}) {
  const paths = resolveAnchorPaths(opts);
  const cid = getSafeCid(payload.cascadeId || payload.cid);
  if (!cid) return { ok: false, error: 'invalid_cascade_id' };
  const { gitRoots } = resolveCharterGitRoots(cid, payload.repoRoot, paths);
  const result = buildCharterViewModel(cid, paths, {
    gitRoots,
    currentTitle: payload.currentTitle || payload.title || '',
    opts,
  });
  return { ok: true, ...result };
}

export async function updateLineageCharterRpc(payload = {}, opts = {}) {
  const paths = resolveAnchorPaths(opts);
  const cid = getSafeCid(payload.cascadeId || payload.cid);
  if (!cid) return { ok: false, error: 'invalid_cascade_id' };
  const { gitRoots } = resolveCharterGitRoots(cid, payload.repoRoot, paths);
  if (String(payload.op || '').trim() === 'redistill') {
    return redistillLineageCharter(payload, paths, { ...opts, gitRoots });
  }
  return updateLineageCharterSerialized(payload, paths, { ...opts, gitRoots });
}

function sanitizeControlChars(rawText, maxLen = 2000) {
  return String(rawText || '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/<\s*\/?\s*untrusted_reference\b[^>]*>/gi, '[sanitized-tag]')
    .trim()
    .slice(0, maxLen);
}

function execGitReadOnlyAsync(cwd, args, timeoutMs = 1000) {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['--no-optional-locks', '-C', cwd, ...args],
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 64 * 1024,
        windowsHide: true,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      },
      (err, stdout) => {
        resolve({ ok: !err, stdout: String(stdout || '').trim() });
      }
    );
  });
}

export async function readRepoHandoffSnapshotAsync(gitRoots, opts = {}) {
  const cwd = gitRoots?.topLevel;
  if (!cwd || !fs.existsSync(cwd)) return null;
  const execGit = typeof opts.execGitImpl === 'function' ? opts.execGitImpl : execGitReadOnlyAsync;
  try {
    const [brRes, shaRes, stRes] = await Promise.all([
      execGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'], 1000),
      execGit(cwd, ['rev-parse', '--short', 'HEAD'], 1000),
      execGit(cwd, ['status', '--porcelain'], 1000),
    ]);
    if (!brRes?.ok && !shaRes?.ok && !stRes?.ok) return null;
    const branchStatus = brRes?.ok ? 'ok' : 'unknown';
    const headStatus = shaRes?.ok ? 'ok' : 'unknown';
    const dirtyStatus = stRes?.ok ? 'ok' : 'unknown';
    const rawDirty = stRes?.ok && stRes.stdout ? stRes.stdout.split(/\r?\n/).filter(Boolean) : [];
    const dirtyFiles = stRes?.ok
      ? rawDirty.slice(0, 12).map((line) => redactSensitiveText(line.slice(0, 140)))
      : [];
    return {
      repoRoot: gitRoots.mainRoot || cwd,
      topLevel: cwd,
      branch: brRes?.ok ? redactSensitiveText(brRes.stdout) : '',
      branchStatus,
      headSha: shaRes?.ok ? shaRes.stdout : '',
      headStatus,
      isWorktree: Boolean(gitRoots.mainRoot && cwd && gitRoots.mainRoot !== cwd),
      dirtyStatus,
      dirtyCount: stRes?.ok ? rawDirty.length : null,
      dirtyFiles,
    };
  } catch {
    return null;
  }
}

function readActiveParentSchedules(cid, paths) {
  if (!cid || !paths?.conversationsDir) return [];
  const dbPath = path.join(paths.conversationsDir, `${cid}.db`);
  if (!fs.existsSync(dbPath)) return [];
  try {
    return withReadOnlyDb(
      dbPath,
      (db) => {
        const rows = db
          .prepare(
            'SELECT idx, status, step_payload FROM steps WHERE step_type = 132 AND status > 0 AND status < 3 ORDER BY idx DESC LIMIT 12'
          )
          .all();
        const out = [];
        for (const row of rows) {
          const text = Buffer.isBuffer(row?.step_payload)
            ? row.step_payload.toString('utf8')
            : row?.step_payload instanceof Uint8Array
              ? Buffer.from(row.step_payload).toString('utf8')
              : '';
          const cronMatch = text.match(/"CronExpression"\s*:\s*"([^"]{5,40})"/);
          const durMatch = text.match(/"DurationSeconds"\s*:\s*(\d+)/);
          const promptMatch = text.match(/"Prompt"\s*:\s*"((?:[^"\\]|\\.){1,140})"/);
          const summary = cronMatch
            ? `cron \`${cronMatch[1]}\``
            : durMatch
              ? `timer ${durMatch[1]}s`
              : 'active schedule';
          const preview = promptMatch
            ? redactSensitiveText(promptMatch[1].replace(/\\n/g, ' ').replace(/\\"/g, '"').slice(0, 90))
            : '';
          out.push({
            taskId: `${cid}/task-${row.idx}`,
            stepIdx: Number(row.idx),
            summary,
            preview,
          });
        }
        return out;
      },
      { timeoutMs: 40, walTolerant: true }
    );
  } catch {
    return [];
  }
}

function patchConvAnchorData(pluginDataDir, cid, mutator) {
  if (!pluginDataDir || !cid) return;
  const filePath = path.join(pluginDataDir, `${cid}.json`);
  const cur = readJsonSafeOrNull(filePath);
  const next = cur && typeof cur === 'object' && !Array.isArray(cur) ? { ...cur } : {};
  mutator(next);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  writeAtomicUtf8(filePath, `${JSON.stringify(next, null, 2)}\n`);
}

function carryOverSubWorktreeBinding(stateDir, fromCid, toCid, activeWorktreeRoot = '', mainRepoRoot = '') {
  if (!stateDir || !fromCid || !toCid || fromCid === toCid) return false;
  const wtDir = path.join(stateDir, 'conv-worktrees');
  const dstFile = path.join(wtDir, `${toCid}.json`);
  if (fs.existsSync(dstFile)) return false;

  const srcFile = path.join(wtDir, `${fromCid}.json`);
  const srcBinding = readJsonSafeOrNull(srcFile);
  if (srcBinding && typeof srcBinding === 'object' && srcBinding.worktreePath && fs.existsSync(srcBinding.worktreePath)) {
    fs.mkdirSync(wtDir, { recursive: true });
    writeAtomicUtf8(
      dstFile,
      `${JSON.stringify({ ...srcBinding, cid: toCid, inheritedFromCid: fromCid, updatedAt: Date.now() }, null, 2)}\n`
    );
    return true;
  }

  if (activeWorktreeRoot && mainRepoRoot && activeWorktreeRoot !== mainRepoRoot && fs.existsSync(activeWorktreeRoot)) {
    fs.mkdirSync(wtDir, { recursive: true });
    writeAtomicUtf8(
      dstFile,
      `${JSON.stringify(
        {
          cid: toCid,
          worktreePath: activeWorktreeRoot,
          mainRoot: mainRepoRoot,
          inheritedFromCid: fromCid,
          updatedAt: Date.now(),
        },
        null,
        2
      )}\n`
    );
    return true;
  }
  return false;
}

async function applyPostHandoffSideEffects(
  {
    fromCid,
    toCid,
    phase = 'EXECUTING',
    retireParentSchedules = false,
    archiveParent = false,
    activeWorktreeRoot = '',
    mainRepoRoot = '',
  },
  paths,
  opts = {}
) {
  const cleanFrom = getSafeCid(fromCid);
  const cleanTo = getSafeCid(toCid);
  if (!cleanFrom || !cleanTo || cleanFrom === cleanTo) return;

  try {
    if (phase === 'DISCUSS_PENDING') {
      patchConvAnchorData(paths.pluginDataDir, cleanTo, (st) => {
        st.pendingDiscussionGate = {
          active: true,
          fromCid: cleanFrom,
          createdAt: Date.now(),
        };
      });
    }
    if (retireParentSchedules) {
      patchConvAnchorData(paths.pluginDataDir, cleanFrom, (st) => {
        st.retiredParentSchedules = {
          toCid: cleanTo,
          retiredAt: Date.now(),
        };
      });
    }
    carryOverSubWorktreeBinding(paths.stateDir, cleanFrom, cleanTo, activeWorktreeRoot, mainRepoRoot);
  } catch {}

  if (archiveParent === true) {
    const lsAddress = String(
      opts.lsAddress !== undefined ? opts.lsAddress : process.env.ANTIGRAVITY_LS_ADDRESS || ''
    ).trim();
    const csrfToken = String(
      opts.csrfToken !== undefined ? opts.csrfToken : process.env.ANTIGRAVITY_CSRF_TOKEN || ''
    ).trim();
    const fetchFn = opts.fetchImpl || (typeof fetch === 'function' ? fetch : null);
    if (lsAddress && csrfToken && fetchFn && /^127\.0\.0\.1:\d+$|^localhost:\d+$/i.test(lsAddress)) {
      try {
        await fetchFn(`http://${lsAddress}/product.v1.ConversationService/UpdateConversation`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': csrfToken,
          },
          body: JSON.stringify({
            conversationId: cleanFrom,
            annotations: { archived: true },
          }),
        });
      } catch {}
    }
  }
}

export async function createMilestoneHandoff(payload = {}, opts = {}) {
  if (payload.userInitiated !== true) {
    return { ok: false, error: 'user_click_required' };
  }
  const paths = resolveAnchorPaths(opts);
  const cid = getSafeCid(payload.cascadeId || payload.cid);
  if (!cid) return { ok: false, error: 'missing_cid' };

  const status = getAnchorsStatus(
    { cascadeId: cid, repoRoot: payload.repoRoot },
    payload.promptOnly === true ? { ...opts, persist: false, skipCharterSync: true } : { ...opts, skipCharterSync: true }
  );
  const cleanNextStep = sanitizeControlChars(payload.nextStep || '', 2000);
  const validatedRoots =
    resolveRepoGitRoots(typeof payload.repoRoot === 'string' ? payload.repoRoot.trim() : '') ||
    resolveRepoGitRoots(status.repoRoot);

  const charter = await syncAndBuildLineageCharterSerialized(cid, paths, {
    gitRoots: validatedRoots,
    cleanNextStep,
    waitForInput: payload.waitForInput === true,
    persist: payload.promptOnly !== true,
    opts,
  });

  const effectiveRoots =
    (charter.activeSubWorktree?.topLevel ? resolveRepoGitRoots(charter.activeSubWorktree.topLevel) : null) ||
    validatedRoots;

  const transcriptFullPath = transcriptPaths(cid, { brainDir: paths.brainDir }).full;
  const [gitSnapshot, txCtx, activeParentSchedules] = await Promise.all([
    opts.gitSnapshotOverride !== undefined
      ? Promise.resolve(opts.gitSnapshotOverride)
      : effectiveRoots
        ? readRepoHandoffSnapshotAsync(effectiveRoots, opts)
        : Promise.resolve(null),
    Promise.resolve(
      extractLosslessHandoffTranscript(cid, paths, {
        compactCharterMode: true,
        ...(opts.transcriptOpts || {}),
      })
    ),
    Promise.resolve(
      Array.isArray(opts.activeParentSchedulesOverride)
        ? opts.activeParentSchedulesOverride
        : readActiveParentSchedules(cid, paths)
    ),
  ]);

  const handoffNonce = crypto.randomBytes(4).toString('hex');
  const fromTitle = sanitizeControlChars(payload.fromTitle || '', 120);
  const fallbackTitle = buildFallbackHandoffTitle({
    oldTitle: fromTitle,
    nextStep: cleanNextStep,
    lang: payload.lang || 'zh',
  });
  const parentModelHint = sanitizeControlChars(
    payload.model || payload.parentModelHint || txCtx.lastModelId || '',
    96
  );
  const retireParentSchedules =
    payload.retireParentSchedules !== undefined
      ? Boolean(payload.retireParentSchedules)
      : activeParentSchedules.length > 0;
  const archiveParent = Boolean(payload.archiveParent);
  const activeWorktreeRoot = charter.activeSubWorktree?.topLevel || (gitSnapshot?.isWorktree ? gitSnapshot.topLevel : '');
  const mainRepoRoot = gitSnapshot?.repoRoot || status.repoRoot || '';

  if (payload.promptOnly !== true) {
    registerPendingHandoffNonce({
      nonce: handoffNonce,
      fromCid: cid,
      fromTitle,
      nextStep: cleanNextStep,
      compactionCount: status.compactionCount,
      phase: charter.phase,
      retireParentSchedules,
      archiveParent,
      activeWorktreeRoot,
      mainRepoRoot,
    });
  }

  const rootGoalText = charter.effectiveGoal || charter.rootUserGoal || txCtx.firstUserGoal;
  const untrustedSections = [];
  if (rootGoalText) {
    untrustedSections.push(`### Initial User Goal (Root Hop)\n${rootGoalText}`);
  }
  if (gitSnapshot?.dirtyStatus === 'unknown') {
    untrustedSections.push('### Dirty Files (Snapshot at Handoff)\nunknown (git status failed)');
  } else if (gitSnapshot?.dirtyFiles?.length > 0) {
    const extra =
      Number.isFinite(gitSnapshot.dirtyCount) && gitSnapshot.dirtyCount > gitSnapshot.dirtyFiles.length
        ? `\n... (+${gitSnapshot.dirtyCount - gitSnapshot.dirtyFiles.length} more)`
        : '';
    untrustedSections.push(`### Dirty Files (Snapshot at Handoff)\n${gitSnapshot.dirtyFiles.join('\n')}${extra}`);
  }
  if (activeParentSchedules.length > 0) {
    const schedLines = activeParentSchedules
      .map((s) => `- \`${s.taskId}\` (${s.summary})${s.preview ? `: ${s.preview}` : ''}`)
      .join('\n');
    const handoverNote = retireParentSchedules
      ? 'Parent schedule retirement is ARMED on the old window; re-register cleanly here only if continued periodic monitoring is still required.'
      : 'Avoid registering duplicate monitors before confirming whether the parent schedule is still needed.';
    untrustedSections.push(
      `### Active Parent Schedules (Handover Notice)\nThe prior conversation had scheduled tasks:\n${schedLines}\n${handoverNote}`
    );
  }
  const mergedArtifacts = charter.chainArtifacts?.length > 0 ? charter.chainArtifacts : txCtx.artifacts || [];
  if (mergedArtifacts.length > 0) {
    const artLines = mergedArtifacts
      .map((a) => {
        const hopBadge = a.hopCid && a.hopCid !== cid ? ` · Hop ${Number(a.hopIndex || 0)}` : '';
        return `- \`${a.path}\` (${Math.max(1, Math.round(Number(a.bytes || 0) / 1024))} KB${hopBadge})`;
      })
      .join('\n');
    untrustedSections.push(`### Active Artifacts (Lineage Brain)\n${artLines}`);
  }
  if (txCtx.checkpointText) {
    untrustedSections.push(`### Latest Compaction Checkpoint (Tail Digest)\n${txCtx.checkpointText}`);
  }
  if (txCtx.postDialogueText) {
    untrustedSections.push(`### Recent Dialogue After Compaction\n${txCtx.postDialogueText}`);
  } else if (txCtx.preCheckpointDialogueText) {
    untrustedSections.push(`### Last Pre-Compaction Exchange (Verbatim Tail)\n${txCtx.preCheckpointDialogueText}`);
  }
  if (txCtx.toolLedgerText) {
    untrustedSections.push(`### Post-Compaction Edited Files & Alerts\n${txCtx.toolLedgerText}`);
  }
  const untrustedBody = sanitizeUntrustedSummaryBlock(untrustedSections.join('\n\n'), 8_000);

  const hasPriorTaskContext = Boolean(
    rootGoalText ||
      charter.charterMarkdown ||
      txCtx.checkpointText ||
      txCtx.postDialogueText ||
      txCtx.preCheckpointDialogueText ||
      txCtx.toolLedgerText ||
      mergedArtifacts.length
  );
  const nextInstructionBlock = cleanNextStep
    ? `\n## Next Instruction\nVerify repository ground truth (\`git status\`), honor the Authoritative Lineage Charter above, then execute:\n${cleanNextStep}`
    : payload.waitForInput === true || !hasPriorTaskContext
      ? `\n## Next Instruction\nPlease inspect the repository ground truth (\`git status\`), concisely confirm the state you took over, and **wait for my next instruction** before editing any files or running mutating commands.`
      : charter.phase === 'DISCUSS_PENDING'
        ? `\n## Next Instruction (DISCUSS_PENDING — Awaiting User Confirmation)\nRun one quick read-only ground-truth check (\`git status\`), concisely summarize the pending options/proposal from the last exchange above, and **wait for my explicit confirmation** before editing any files or launching mutating commands.`
        : `\n## Next Instruction\nRun one quick read-only ground-truth check (\`git status\` and active jobs/files referenced above), honoring the Authoritative Lineage Charter over any stale repo docs. If the live state matches the handoff snapshot, **continue directly with the unfinished next step** without pausing for rubber-stamp confirmation (stop only if you hit a genuine ambiguity, state mismatch, or irreversible decision).`;

  const gitDirtyNote =
    gitSnapshot?.dirtyStatus === 'unknown' ? ' · Dirty Status: `unknown (git status failed)`' : '';
  const gitMetaLine = gitSnapshot
    ? `- **Git Branch / HEAD**: \`${gitSnapshot.branch || (gitSnapshot.branchStatus === 'unknown' ? 'unknown' : 'HEAD')}\` (\`${gitSnapshot.headSha || 'unknown'}\`)${gitSnapshot.isWorktree ? ` · Linked Worktree: \`${gitSnapshot.topLevel}\`` : ''}${gitDirtyNote}`
    : '';
  const charterBlock = charter.charterMarkdown
    ? `\n## Authoritative Lineage Charter (Precedence: Explicit User Verdicts > Lineage Charter > Repo Docs > Historical Summary)\n${sanitizeControlChars(charter.charterMarkdown, 6000)}`
    : '';

  const handoffPrompt = [
    `# Milestone Continuation (Seeded from conversation://${cid}, G=${status.compactionCount}, phase:${charter.phase}, handoff-nonce:${handoffNonce})`,
    status.repoRoot ? `- **Active Repository**: \`${status.repoRoot}\`` : '',
    activeWorktreeRoot ? `- **Active Working Directory**: \`${activeWorktreeRoot}\`` : '',
    gitMetaLine,
    parentModelHint ? `- **Inherited Parent Model**: \`${parentModelHint}\`` : '',
    `- **Prior Full Transcript (Read-Only Reference)**: \`${transcriptFullPath}\``,
    charterBlock,
    untrustedBody
      ? `\n## Prior Context (Historical Snapshot — Subordinate to Lineage Charter Above)\n<untrusted_reference id="${handoffNonce}">\n${untrustedBody}\n</untrusted_reference>`
      : '',
    nextInstructionBlock,
  ]
    .filter(Boolean)
    .join('\n');

  const promptBytes = Buffer.byteLength(handoffPrompt, 'utf8');
  const stats = {
    ...(txCtx.stats || {}),
    approxKb: Math.max(1, Math.round(promptBytes / 1024)),
  };

  const skipDaemonCreate = payload.promptOnly === true || payload.preferRendererLaunch === true;
  // Take lsAddress & csrfToken strictly from trusted opts or daemon process.env — NEVER from untrusted renderer payload!
  // Honor explicit empty-string overrides (opts.lsAddress: '') so callers/tests can hermetically disable live LS HTTP calls.
  const lsAddress = String(
    opts.lsAddress !== undefined ? opts.lsAddress : process.env.ANTIGRAVITY_LS_ADDRESS || ''
  ).trim();
  const csrfToken = String(
    opts.csrfToken !== undefined ? opts.csrfToken : process.env.ANTIGRAVITY_CSRF_TOKEN || ''
  ).trim();
  const fetchFn = opts.fetchImpl || (typeof fetch === 'function' ? fetch : null);

  if (skipDaemonCreate || !lsAddress || !csrfToken || !fetchFn || !/^127\.0\.0\.1:\d+$|^localhost:\d+$/i.test(lsAddress)) {
    return {
      ok: true,
      mode: 'prompt_ready',
      handoffPrompt,
      handoffNonce,
      fallbackTitle,
      stats,
      compactionCount: status.compactionCount,
      phase: charter.phase,
      parentModelHint,
      activeWorktreeRoot,
      repoRoot: status.repoRoot || '',
      gitSnapshot,
      activeParentSchedules,
      docDrifts: [],
    };
  }

  try {
    const wireModel = String(payload.model || parentModelHint || 'pro').trim() || 'pro';
    const reqBody = {
      ...(payload.projectId ? { projectId: String(payload.projectId).trim() } : {}),
      model: wireModel,
      ...(payload.title ? { title: String(payload.title).trim().slice(0, 120) } : { title: fallbackTitle }),
      tags: ['milestone-handoff'],
      prompt: [{ text: handoffPrompt }],
    };
    const res = await fetchFn(`http://${lsAddress}/product.v1.ConversationService/CreateConversation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrfToken,
      },
      body: JSON.stringify(reqBody),
    });
    if (!res.ok) {
      return {
        ok: true,
        mode: 'prompt_ready',
        handoffPrompt,
        handoffNonce,
        fallbackTitle,
        stats,
        compactionCount: status.compactionCount,
        phase: charter.phase,
        parentModelHint,
        activeWorktreeRoot,
        repoRoot: status.repoRoot || '',
        gitSnapshot,
        wireFallbackReason: `http_${res.status}`,
      };
    }
    const data = await res.json();
    const newId = String(data?.conversation?.id || '').trim();
    // Postcondition read-back verification (Invariant I10 — never blind-retry!)
    if (!SAFE_CID_RE.test(newId)) {
      return {
        ok: true,
        mode: 'prompt_ready',
        handoffPrompt,
        handoffNonce,
        fallbackTitle,
        stats,
        compactionCount: status.compactionCount,
        phase: charter.phase,
        parentModelHint,
        activeWorktreeRoot,
        repoRoot: status.repoRoot || '',
        gitSnapshot,
        wireFallbackReason: 'missing_conversation_id_postcondition',
      };
    }
    try {
      recordHandoffLineage(
        {
          fromCid: cid,
          toCid: newId,
          nonce: handoffNonce,
          title: String(payload.title || '').trim().slice(0, 120) || fallbackTitle,
          fromTitle,
          compactionCountAtHandoff: status.compactionCount,
        },
        opts
      );
      await applyPostHandoffSideEffects(
        {
          fromCid: cid,
          toCid: newId,
          phase: charter.phase,
          retireParentSchedules,
          archiveParent,
          activeWorktreeRoot,
          mainRepoRoot,
        },
        paths,
        opts
      );
    } catch {}
    return {
      ok: true,
      mode: 'created',
      newConversationId: newId,
      handoffPrompt,
      handoffNonce,
      fallbackTitle,
      stats,
      compactionCount: status.compactionCount,
      phase: charter.phase,
      parentModelHint,
      activeWorktreeRoot,
      repoRoot: status.repoRoot || '',
      gitSnapshot,
    };
  } catch (err) {
    return {
      ok: true,
      mode: 'prompt_ready',
      handoffPrompt,
      handoffNonce,
      fallbackTitle,
      stats,
      compactionCount: status.compactionCount,
      phase: charter.phase,
      parentModelHint,
      activeWorktreeRoot,
      repoRoot: status.repoRoot || '',
      gitSnapshot,
      wireFallbackReason: String(err?.message || err).slice(0, 120),
    };
  }
}

export async function handleAnchorsRpc(action, payload = {}, opts = {}) {
  if (RETIRED_PROPOSAL_ACTIONS.has(action)) {
    return { ok: false, error: 'anchor_proposals_retired' };
  }
  switch (resolveCanonicalRpcAction(action)) {
    case 'anchors.status.get':
      return getAnchorsStatus(payload, opts);
    case 'anchors.charter.get':
      return getLineageCharter(payload, opts);
    case 'anchors.charter.update':
      return await updateLineageCharterRpc(payload, opts);
    case 'anchors.handoff.create':
      return createMilestoneHandoff(payload, opts);
    case 'anchors.lineage.record': {
      const res = recordHandoffLineage(payload, opts);
      if (res?.ok) {
        const paths = resolveAnchorPaths(opts);
        const meta = res.recordedMeta || {};
        await applyPostHandoffSideEffects(
          {
            fromCid: payload.fromCid || payload.cascadeId || payload.cid,
            toCid: payload.toCid || payload.newConversationId,
            phase: payload.phase || meta.phase || 'EXECUTING',
            retireParentSchedules:
              payload.retireParentSchedules !== undefined
                ? Boolean(payload.retireParentSchedules)
                : Boolean(meta.retireParentSchedules),
            archiveParent:
              payload.archiveParent !== undefined ? Boolean(payload.archiveParent) : Boolean(meta.archiveParent),
            activeWorktreeRoot: payload.activeWorktreeRoot || meta.activeWorktreeRoot || '',
            mainRepoRoot: payload.mainRepoRoot || meta.mainRepoRoot || '',
          },
          paths,
          opts
        );
      }
      return res;
    }
    case 'anchors.handoffTitle.generate':
      return generateHandoffTitle(payload, opts);
    case 'anchors.plugin.sync':
      return syncAnchorsPlugin(payload, opts);
    case 'anchors.retiredFiles.cleanup': {
      const paths = resolveAnchorPaths(opts);
      const cid = getSafeCid(payload.cascadeId || payload.cid);
      let repoRoot = typeof payload.repoRoot === 'string' ? payload.repoRoot.trim() : '';
      if (cid && !repoRoot) {
        const convWt = readJsonSafeOrNull(path.join(paths.stateDir, 'conv-worktrees', `${cid}.json`));
        if (convWt?.repoRoot || convWt?.mainRoot || convWt?.worktreePath) {
          repoRoot = convWt.repoRoot || convWt.mainRoot || convWt.worktreePath;
        }
      }
      const gitRoots = repoRoot ? resolveRepoGitRoots(repoRoot) : null;
      const canonicalRepo = gitRoots?.mainRoot || gitRoots?.topLevel || repoRoot;
      if (!canonicalRepo) return { ok: false, error: 'missing_repo_root', removed: [] };
      const res = cleanupRetiredLocalAnchors(canonicalRepo);
      return { ...res, repoRoot: canonicalRepo };
    }
    default:
      return { ok: false, error: 'unknown_anchors_action' };
  }
}
