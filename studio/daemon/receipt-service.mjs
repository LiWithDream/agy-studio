/**
 * AGY Studio v2.0 — Deterministic Evidence Receipts & Headless Worktree Landing Service
 *
 * Core principles:
 * - Zero LLM tokens, zero brittle CDP, zero NLP prose matching.
 * - Strict Invariant I12 (CoT privacy): never reads, stores, displays, or transmits `thinking` / `rawThinking`.
 * - Fail-closed Git execution (`execGitStrict`) with hook-sized timeouts & `index.lock` checks.
 * - SHA-pinned CAS landing (`merge-tree --write-tree` + SHA-pinned `merge --no-ff` / `merge --squash`
 *   + atomic `update-ref -d` branch cleanup) without ever bypassing repo hooks or running `git push`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ANTIGRAVITY_BRAIN_DIR,
  HOME,
  NATIVE_PROJECTS_DIR,
  OPUS_GATE_PROPOSALS_DIR,
  STATE_DIR,
  UUID_RE,
  readJsonOrFallback,
} from '../../core/daemon/env.mjs';
import {
  parseNumstatPerFile,
  parseNumstatZ,
  parsePorcelainDirtyFiles,
} from '../../core/daemon/git-exec.mjs';
import { parseConversationMetrics } from '../../core/daemon/metrics-db.mjs';
import { resolveLocalProjectDir } from '../../core/daemon/projects.mjs';
import { resolveCanonicalRpcAction } from '../shared/rpc-contract.mjs';
import { isSensitiveRepoPath } from '../../core/daemon/remote/git-bridge.mjs';
import {
  CONV_WORKTREES_DIR,
  SAFE_CID_RE,
  collectAuthorizedWorktreeRootsAsync,
  isAuthorizedProjectDir,
  listRepoWorktreesAsync,
  loadConversationWorktreeMap,
} from '../../core/daemon/worktrees.mjs';
import {
  getRealPathPreserveCase,
  normalizeRealPath,
  resolveCommonGitDirAsync,
} from '../../core/shared/git-paths.mjs';
import {
  compileAcceptanceProbePatterns,
  loadAcceptanceConfig,
} from '../../core/shared/acceptance-config.mjs';
import { readDeployMeta } from '../deploy-meta.mjs';
import { auditTestDiffAntiCheat } from './test-anticheat.mjs';
import {
  MAX_RECEIPT_COMMANDS,
  analyzeShellCommand,
  escapeMdCell,
  evaluateVerificationState,
  formatRemoteSafePath,
  normalizeCmpPath,
  parseTranscriptEvidence,
  redactCommandText,
  sanitizeInline,
} from './receipt-transcript.mjs';

import { SHA40_RE, detectProtectedMainPreCommitHookAsync, execGitStrict, landWorktreeFromReceipt } from './receipt-landing.mjs';

export { execGitStrict, getRepoLockFilePath, landWorktreeFromReceipt, withAsyncFileLock } from './receipt-landing.mjs';
export { analyzeShellCommand, parseTranscriptEvidence, redactCommandText };

export const RECEIPT_SCHEMA_VERSION = 1;
export const RECEIPT_ACTIONS = new Set([
  'exportReceiptMarkdown',
  'landWorktreeFromReceipt',
]);

const MAX_DIFF_FILES = 40;
const MAX_DIRTY_FILES = 60;
const MAX_SCRATCH_ARTIFACT_ENTRIES = 64;
const OBSERVATION_ARTIFACT_EXT_RE = /\.(?:png|json|webp|jpe?g)$/i;
const OPUS_PROPOSAL_TTL_MS = 30 * 60 * 1000;

function loadRepoAcceptanceConfig(gitSnap, opts = {}) {
  if (opts.acceptanceConfig && typeof opts.acceptanceConfig === 'object') {
    return opts.acceptanceConfig;
  }
  const primary = String(gitSnap?.worktreePath || '').trim();
  const fallback = String(gitSnap?.repoRoot || '').trim();
  if (primary) {
    const cfg = loadAcceptanceConfig(primary);
    if (cfg.present || !fallback || fallback === primary) return cfg;
  }
  if (fallback) {
    return loadAcceptanceConfig(fallback);
  }
  return loadAcceptanceConfig('');
}

function resolveRepoDeployedAt(gitSnap, opts = {}) {
  const explicitTs = Number(opts.deployedAt || 0);
  if (Number.isFinite(explicitTs) && explicitTs > 0) return Math.floor(explicitTs);
  if (opts.deployMeta && typeof opts.deployMeta === 'object') {
    const providedTs = Number(opts.deployMeta.deployedAt ?? opts.deployMeta.meta?.deployedAt ?? 0);
    return Number.isFinite(providedTs) && providedTs > 0 ? Math.floor(providedTs) : 0;
  }
  if (opts.readDeployMeta === false) return 0;
  const platform = opts.platform || process.platform;
  const repoNorm = normalizeCmpPath(gitSnap?.repoRoot || '', platform);
  const wtNorm = normalizeCmpPath(gitSnap?.worktreePath || '', platform);
  if (!repoNorm && !wtNorm) return 0;
  const metaPath = opts.deployMetaPath || (opts.stateDir ? path.join(opts.stateDir, 'deploy-meta.json') : undefined);
  const live = readDeployMeta(metaPath);
  if (!live?.present || !live.meta || typeof live.meta !== 'object') return 0;
  const metaWtNorm = normalizeCmpPath(live.meta.worktreePath || '', platform);
  if (!metaWtNorm) return 0;
  if (metaWtNorm !== repoNorm && metaWtNorm !== wtNorm) return 0;
  const ts = Number(live.meta.deployedAt || 0);
  return Number.isFinite(ts) && ts > 0 ? Math.floor(ts) : 0;
}

function scanScratchObservationArtifacts(
  cid,
  { brainDir = ANTIGRAVITY_BRAIN_DIR, freshSinceMs = 0, probeWindows = [] } = {}
) {
  const empty = {
    latestArtifactMtimeMs: 0,
    matchedArtifactMtimeMs: 0,
    freshArtifactsCount: 0,
    matchedArtifactsCount: 0,
  };
  if (!cid || !SAFE_CID_RE.test(cid) || !brainDir) return empty;
  const scratchDir = path.join(brainDir, path.basename(cid), 'scratch');
  let entries;
  try {
    entries = fs.readdirSync(scratchDir, { withFileTypes: true });
  } catch {
    return empty;
  }
  const filtered = entries.filter(
    (entry) => entry && entry.name && !entry.isDirectory() && OBSERVATION_ARTIFACT_EXT_RE.test(entry.name)
  );
  const statted = [];
  for (const entry of filtered.slice(0, 512)) {
    const abs = path.join(scratchDir, entry.name);
    try {
      const st = fs.statSync(abs, { throwIfNoEntry: false });
      if (!st || !st.isFile()) continue;
      const mtimeMs = Math.floor(st.mtimeMs || 0);
      if (mtimeMs > 0) statted.push({ mtimeMs });
    } catch {}
  }
  statted.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let latestArtifactMtimeMs = 0;
  let matchedArtifactMtimeMs = 0;
  let freshArtifactsCount = 0;
  let matchedArtifactsCount = 0;
  for (const item of statted.slice(0, MAX_SCRATCH_ARTIFACT_ENTRIES)) {
    const { mtimeMs } = item;
    if (mtimeMs > latestArtifactMtimeMs) latestArtifactMtimeMs = mtimeMs;
    if (mtimeMs >= freshSinceMs) freshArtifactsCount += 1;
    const inProbeWindow = probeWindows.some(
      (w) => mtimeMs >= w.startedAt - 2000 && mtimeMs <= w.completedAt + 5000
    );
    if (inProbeWindow) {
      matchedArtifactsCount += 1;
      if (mtimeMs > matchedArtifactMtimeMs) matchedArtifactMtimeMs = mtimeMs;
    }
  }
  return { latestArtifactMtimeMs, matchedArtifactMtimeMs, freshArtifactsCount, matchedArtifactsCount };
}

function readOpusReviewStamp(cid, transcript, { stateDir = STATE_DIR, proposalsDir, pluginDataDir, now = Date.now() } = {}) {
  const swarmReviews = Array.isArray(transcript?.swarmReviews) ? transcript.swarmReviews : [];
  const buildReviewHistory = (convState, fallbackEntry = null) => {
    const items = [];
    const seen = new Set();
    for (const sr of swarmReviews) {
      const reviewerName = sanitizeInline(sr?.model || sr?.workerName || '', 64);
      const ts = Number(sr?.ts || 0) || null;
      const key = `swarm:${reviewerName}:${sr?.stepIndex || 0}`;
      if (!seen.has(key)) {
        seen.add(key);
        items.push({
          kind: 'swarm',
          reviewer: reviewerName,
          workerName: sanitizeInline(sr?.workerName || '', 32),
          stepIndex: Number(sr?.stepIndex || 0),
          ts,
        });
      }
    }
    if (Array.isArray(convState?.reviewHistory)) {
      for (const h of convState.reviewHistory) {
        if (!h || typeof h !== 'object') continue;
        const kind = sanitizeInline(h.kind || 'review', 32);
        const reviewerName = sanitizeInline(h.reviewer || '', 64);
        const ts = Number(h.ts || h.auditedAt || 0) || null;
        const key = `${kind}:${reviewerName}:${ts || ''}`;
        if (!seen.has(key)) {
          seen.add(key);
          items.push({
            kind,
            reviewer: reviewerName,
            verdict: sanitizeInline(h.verdict || h.status || '', 24),
            ts,
          });
        }
      }
    }
    if (items.length === 0 && fallbackEntry) {
      items.push(fallbackEntry);
    }
    return items.slice(-12);
  };

  const empty = {
    status: 'none',
    reviewer: '',
    kind: '',
    auditedAt: null,
    staleAfterEdit: false,
    pendingProposal: null,
    detail: '',
    history: [],
  };
  const cleanCid = typeof cid === 'string' ? cid.trim() : '';
  if (!cleanCid || !SAFE_CID_RE.test(cleanCid)) return empty;

  const pDir = proposalsDir || path.join(stateDir, 'opus-gate-proposals') || OPUS_GATE_PROPOSALS_DIR;
  const dDir = pluginDataDir || path.join(stateDir, 'opus-gate-data');
  const propFile = path.join(pDir, `${path.basename(cleanCid)}.json`);
  const convFile = path.join(dDir, `${path.basename(cleanCid)}.json`);

  const rawProp = readJsonOrFallback(propFile, null);
  const activeProp =
    rawProp &&
    typeof rawProp === 'object' &&
    rawProp.dismissed !== true &&
    now - Number(rawProp.ts || 0) < OPUS_PROPOSAL_TTL_MS
      ? rawProp
      : null;

  const convState = readJsonOrFallback(convFile, null);
  let convMtimeMs = 0;
  try {
    const st = fs.statSync(convFile, { throwIfNoEntry: false });
    if (st?.isFile()) convMtimeMs = Math.floor(st.mtimeMs);
  } catch {}

  const lastSwarm = swarmReviews.length > 0 ? swarmReviews[swarmReviews.length - 1] : null;
  const lastEdit =
    Array.isArray(transcript?.edits) && transcript.edits.length > 0
      ? transcript.edits[transcript.edits.length - 1]
      : null;

  const hasAuditedBaseline = Boolean(
    convState &&
      typeof convState === 'object' &&
      (convState.lastAuditedLandingHash ||
        Number(convState.lastAuditedStopFiles || 0) > 0 ||
        convState.lastAuditedRiskHash ||
        convState.lastAuditedPlanHash)
  );

  const auditedAt = hasAuditedBaseline
    ? Number(convState?.lastAuditedAt || lastSwarm?.ts || convMtimeMs || 0) || null
    : lastSwarm?.ts || null;

  const reviewer = String(
    activeProp?.recommendedModelId ||
      convState?.lastReviewerModel ||
      lastSwarm?.model ||
      (hasAuditedBaseline ? 'opus-gate' : '')
  );

  const pendingProposal = activeProp
    ? {
        kind: sanitizeInline(activeProp.kind || 'review', 32),
        reason: sanitizeInline(activeProp.reason || '', 180),
        ts: Number(activeProp.ts || 0),
      }
    : null;

  if (pendingProposal) {
    return {
      status: 'pending',
      reviewer,
      kind: pendingProposal.kind,
      auditedAt,
      staleAfterEdit: true,
      pendingProposal,
      detail: pendingProposal.reason || `Pending ${pendingProposal.kind} review`,
      history: buildReviewHistory(convState),
    };
  }

  if (hasAuditedBaseline || lastSwarm) {
    const rawVerdict = String(convState?.lastVerdict || '').trim().toUpperCase();
    let status = 'audited';
    if (rawVerdict === 'APPROVE' || rawVerdict === 'APPROVED') status = 'approved';
    else if (rawVerdict === 'REVISE' || rawVerdict === 'REVISED') status = 'revised';
    else if (rawVerdict === 'HOLD') status = 'hold';

    const staleAfterEdit = Boolean(
      lastEdit &&
        ((lastSwarm && lastEdit.stepIndex > lastSwarm.stepIndex) ||
          (auditedAt && lastEdit.ts > auditedAt + 1500))
    );
    const kind =
      convState?.lastAuditedLandingHash || Number(convState?.lastAuditedStopFiles || 0) > 0
        ? 'stop'
        : convState?.lastAuditedRiskHash
          ? 'risk'
          : convState?.lastAuditedPlanHash
            ? 'plan'
            : 'review';
    return {
      status,
      reviewer,
      kind,
      auditedAt,
      staleAfterEdit,
      pendingProposal: null,
      detail: hasAuditedBaseline ? `Audited (${kind})` : `Reviewed by ${reviewer}`,
      history: buildReviewHistory(convState, { kind, reviewer, verdict: status, ts: auditedAt }),
    };
  }

  return { ...empty, history: buildReviewHistory(convState) };
}

function readCostSnapshot(cid, { conversationsDir, parseMetricsFn = parseConversationMetrics } = {}) {
  const empty = {
    available: false,
    self: {
      turns: 0,
      calls: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      sessionCacheRate: 0,
    },
    withDescendants: {
      childCount: 0,
      childCalls: 0,
      childTotalTokens: 0,
      combinedTotalTokens: 0,
    },
    compactionCount: 0,
  };
  const cleanCid = typeof cid === 'string' ? cid.trim() : '';
  if (!cleanCid || !UUID_RE.test(cleanCid)) return empty;
  const convDir = conversationsDir || path.join(HOME, '.gemini', 'antigravity', 'conversations');
  try {
    const res = parseMetricsFn(cleanCid, convDir);
    if (!res || !res.hasData || !res.metrics) return empty;
    const m = res.metrics;
    const s = res.stats || {};
    const inputTokens = Number(m.totalIn || 0);
    const cacheReadTokens = Number(m.totalCache || 0);
    const outputTokens = Number(m.totalOut || 0);
    const selfTotal = inputTokens + cacheReadTokens + outputTokens;
    const childTotal = Number(m.childIn || 0) + Number(m.childCache || 0) + Number(m.childOut || 0);
    return {
      available: true,
      self: {
        turns: Number(s.turns || 0),
        calls: Number(s.calls || 0),
        inputTokens,
        cacheReadTokens,
        outputTokens,
        totalTokens: selfTotal,
        sessionCacheRate: Number(m.sessionCacheRate || 0),
      },
      withDescendants: {
        childCount: Number(m.childCount || 0),
        childCalls: Number(m.childCalls || 0),
        childTotalTokens: childTotal,
        combinedTotalTokens: selfTotal + childTotal,
      },
      compactionCount: Number(m.compactionCount || s.compactions || 0),
    };
  } catch {
    return empty;
  }
}

async function resolveTargetRepoAndWorktreeAsync(
  { cid = '', repoRoot = '', worktreePath = '', dirPath = '' } = {},
  opts = {}
) {
  const allowUnregistered = opts.allowUnregistered === true;
  const authOpts = {
    authorizedDirs: opts.authorizedDirs,
    nativeProjectsDir: opts.nativeProjectsDir || NATIVE_PROJECTS_DIR,
    convWtDir: opts.convWtDir || CONV_WORKTREES_DIR,
  };

  let candRepo = resolveLocalProjectDir(repoRoot || dirPath);
  let candWt = resolveLocalProjectDir(worktreePath);

  if (!candRepo && !candWt && cid && SAFE_CID_RE.test(cid)) {
    const convMap = loadConversationWorktreeMap({ convWtDir: authOpts.convWtDir });
    const rec = convMap.entries?.[cid] || null;
    if (rec) {
      if (rec.worktreePath) candWt = resolveLocalProjectDir(rec.worktreePath);
      if (rec.repoRoot) candRepo = resolveLocalProjectDir(rec.repoRoot);
    }
  }

  const probeDir = candWt || candRepo;
  if (!probeDir) return { ok: true, hasRepo: false };

  const gitCtx = await resolveCommonGitDirAsync(probeDir);
  if (!gitCtx) return { ok: true, hasRepo: false };

  const mainRootReal = getRealPathPreserveCase(gitCtx.mainRoot || gitCtx.topLevel);
  if (!allowUnregistered) {
    let authorized =
      isAuthorizedProjectDir(mainRootReal, authOpts) || isAuthorizedProjectDir(gitCtx.topLevel, authOpts);
    if (!authorized) {
      const wtRoots = Array.isArray(opts.authorizedWorktreeRoots)
        ? opts.authorizedWorktreeRoots
        : await collectAuthorizedWorktreeRootsAsync('', authOpts);
      const normTop = normalizeRealPath(gitCtx.topLevel);
      authorized = wtRoots.some((r) => normalizeRealPath(r) === normTop);
    }
    if (!authorized) return { ok: false, error: 'unregistered_project_dir' };
  }

  const listRes = await listRepoWorktreesAsync(mainRootReal, {
    force: Boolean(opts.force),
    includeStats: false,
    convWtDir: authOpts.convWtDir,
  });
  if (!listRes.ok || !Array.isArray(listRes.worktrees) || listRes.worktrees.length === 0) {
    return { ok: true, hasRepo: false };
  }

  const mainEntry = listRes.worktrees.find((w) => w.isMain) || listRes.worktrees[0];
  const targetNorm = normalizeRealPath(candWt || gitCtx.topLevel);
  const targetEntry =
    listRes.worktrees.find((w) => !w.prunable && normalizeRealPath(w.realPath) === targetNorm) || mainEntry;

  return {
    ok: true,
    hasRepo: true,
    mainEntry,
    targetEntry,
    worktrees: listRes.worktrees,
    baseBranch: listRes.baseBranch || mainEntry.branch || 'main',
    commonDir: gitCtx.commonDir,
  };
}

async function readGitEvidenceSnapshotAsync(resolved, gitExec) {
  const mainReal = getRealPathPreserveCase(resolved.mainEntry.realPath);
  const targetReal = getRealPathPreserveCase(resolved.targetEntry.realPath);
  const isLinkedWorktree = normalizeRealPath(mainReal) !== normalizeRealPath(targetReal);
  const baseBranch = resolved.baseBranch || 'main';
  const branch = resolved.targetEntry.branch || (resolved.targetEntry.detached ? 'HEAD' : '');
  const detached = Boolean(resolved.targetEntry.detached || !resolved.targetEntry.branch);

  const [headRes, headTsRes, porcelainRes, headNumstatRes, mainPorcelainRes, hasPreCommitMainGuard] = await Promise.all([
    gitExec(targetReal, ['rev-parse', 'HEAD']),
    gitExec(targetReal, ['show', '-s', '--format=%ct', 'HEAD']),
    gitExec(targetReal, ['status', '--porcelain=v1', '-z']),
    gitExec(targetReal, ['diff', 'HEAD', '--numstat', '-z']),
    isLinkedWorktree ? gitExec(mainReal, ['status', '--porcelain=v1', '-z']) : Promise.resolve(null),
    detectProtectedMainPreCommitHookAsync(mainReal, resolved.commonDir, gitExec),
  ]);

  const headSha = headRes.ok && SHA40_RE.test(headRes.stdout.trim()) ? headRes.stdout.trim() : '';
  const headShortSha = headSha ? headSha.slice(0, 7) : '';
  const rawHeadEpoch = headTsRes?.ok ? Number.parseInt(headTsRes.stdout.trim(), 10) : 0;
  const headCommitTs = Number.isFinite(rawHeadEpoch) && rawHeadEpoch > 0 ? rawHeadEpoch * 1000 : 0;

  const statusFailed = !porcelainRes.ok;
  let dirtyFiles = [];
  let dirtyCount = 0;
  if (!statusFailed) {
    dirtyCount = porcelainRes.stdout.split('\0').filter(Boolean).length;
    const numstatMap = headNumstatRes.ok ? parseNumstatPerFile(headNumstatRes.stdout) : new Map();
    dirtyFiles = parsePorcelainDirtyFiles(porcelainRes.stdout, numstatMap)
      .slice(0, MAX_DIRTY_FILES)
      .map((f) => ({
        path: f.path,
        status: f.status,
        added: Number(f.added || 0),
        deleted: Number(f.deleted || 0),
        ...(isSensitiveRepoPath(f.path) ? { sensitive: true } : {}),
      }));
  }

  let mainDirtyCount = 0;
  let mainStatusFailed = false;
  if (isLinkedWorktree) {
    if (!mainPorcelainRes || !mainPorcelainRes.ok) mainStatusFailed = true;
    else mainDirtyCount = mainPorcelainRes.stdout.split('\0').filter(Boolean).length;
  } else {
    mainDirtyCount = dirtyCount;
    mainStatusFailed = statusFailed;
  }

  let ahead = 0;
  let behind = 0;
  let committedEntries = [];
  let combinedEntries = [];
  let mergeBaseSha = '';

  const baseRef = `refs/heads/${baseBranch}`;
  const baseValidRes = await gitExec(targetReal, ['rev-parse', '--verify', '--quiet', baseRef]);
  if (headSha && baseValidRes.ok && SHA40_RE.test(baseValidRes.stdout.trim())) {
    const baseSha = baseValidRes.stdout.trim();
    const [abRes, mbRes] = await Promise.all([
      gitExec(targetReal, ['rev-list', '--left-right', '--count', `${baseSha}...${headSha}`]),
      gitExec(targetReal, ['merge-base', baseSha, headSha]),
    ]);
    if (abRes.ok) {
      const parts = abRes.stdout.trim().split(/\s+/);
      const b = Number.parseInt(parts[0], 10);
      const a = Number.parseInt(parts[1], 10);
      if (Number.isFinite(b)) behind = b;
      if (Number.isFinite(a)) ahead = a;
    }
    if (mbRes.ok && SHA40_RE.test(mbRes.stdout.trim())) mergeBaseSha = mbRes.stdout.trim();

    if (ahead > 0 && mergeBaseSha) {
      const committedRes = await gitExec(targetReal, ['diff', '--numstat', '-z', mergeBaseSha, headSha]);
      if (committedRes.ok) committedEntries = parseNumstatZ(committedRes.stdout);
    }
    if (mergeBaseSha && (ahead > 0 || dirtyCount > 0)) {
      const totalRes = await gitExec(targetReal, ['diff', '--numstat', '-z', mergeBaseSha]);
      if (totalRes.ok) combinedEntries = parseNumstatZ(totalRes.stdout);
    }
  } else if (headNumstatRes.ok) {
    combinedEntries = parseNumstatZ(headNumstatRes.stdout);
  }

  const byPath = new Map();
  for (const e of combinedEntries) {
    byPath.set(e.path, {
      path: e.path,
      added: Number(e.added || 0),
      deleted: Number(e.deleted || 0),
      ...(isSensitiveRepoPath(e.path) ? { sensitive: true } : {}),
    });
  }
  for (const d of dirtyFiles) {
    if (!byPath.has(d.path)) {
      byPath.set(d.path, {
        path: d.path,
        added: Number(d.added || 0),
        deleted: Number(d.deleted || 0),
        ...(d.sensitive ? { sensitive: true } : {}),
      });
    }
  }

  const allDiffFiles = Array.from(byPath.values());
  let added = 0;
  let deleted = 0;
  for (const f of allDiffFiles) {
    added += f.added;
    deleted += f.deleted;
  }
  let committedAdded = 0;
  let committedDeleted = 0;
  for (const f of committedEntries) {
    committedAdded += Number(f.added || 0);
    committedDeleted += Number(f.deleted || 0);
  }

  const scope =
    ahead > 0 && dirtyCount > 0
      ? 'branch_and_worktree'
      : ahead > 0
        ? 'branch_only'
        : dirtyCount > 0
          ? 'worktree_only'
          : 'none';

  const landReasons = [];
  if (!isLinkedWorktree) landReasons.push('not_linked_worktree');
  if (detached) landReasons.push('detached_head');
  if (resolved.targetEntry.isProtected) landReasons.push('protected_branch');
  if (!detached && branch === baseBranch) landReasons.push('same_branch');
  if (statusFailed) landReasons.push('git_status_failed');
  else if (dirtyCount > 0) landReasons.push('worktree_dirty');
  if (mainStatusFailed) landReasons.push('main_git_status_failed');
  else if (isLinkedWorktree && mainDirtyCount > 0) landReasons.push('main_worktree_dirty');
  if (ahead <= 0) landReasons.push('nothing_to_land');
  if (resolved.mainEntry.detached || !resolved.mainEntry.branch) landReasons.push('main_detached_head');

  let antiCheat = {
    available: false,
    passed: true,
    testFilesTouched: 0,
    assertionsAdded: 0,
    assertionsRemoved: 0,
    violations: [],
    advisories: [],
  };
  if (allDiffFiles.length > 0 && (mergeBaseSha || dirtyCount > 0)) {
    const diffBase = mergeBaseSha || 'HEAD';
    const acRes = await gitExec(
      targetReal,
      ['-c', 'core.quotePath=false', 'diff', '--unified=1', '--no-color', '-M', diffBase],
      { timeoutMs: 4_000, maxBuffer: 2 * 1024 * 1024 }
    );
    if (acRes?.ok && !acRes.timedOut && !acRes.bufferOverflow) {
      const ac = auditTestDiffAntiCheat(acRes.stdout);
      antiCheat = {
        available: true,
        passed: ac.passed,
        testFilesTouched: Number(ac.stats?.testFilesTouched || 0),
        assertionsAdded: Number(ac.stats?.assertionsAdded || 0),
        assertionsRemoved: Number(ac.stats?.assertionsRemoved || 0),
        violations: (Array.isArray(ac.violations) ? ac.violations : []).slice(0, 8).map((v) => ({
          code: String(v.code || ''),
          file: sanitizeInline(v.file || '', 180),
          detail: sanitizeInline(v.detail || '', 220),
        })),
        advisories: (Array.isArray(ac.advisories) ? ac.advisories : []).slice(0, 8).map((v) => ({
          code: String(v.code || ''),
          file: sanitizeInline(v.file || '', 180),
          detail: sanitizeInline(v.detail || '', 220),
        })),
      };
    }
  }

  return {
    repoRoot: mainReal,
    worktreePath: targetReal,
    isLinkedWorktree,
    branch,
    detached,
    baseBranch,
    headSha,
    headShortSha,
    headCommitTs,
    ahead,
    behind,
    dirtyFiles,
    dirtyCount,
    statusFailed,
    diffStat: {
      scope,
      filesChanged: allDiffFiles.length,
      added,
      deleted,
      files: allDiffFiles.slice(0, MAX_DIFF_FILES),
      committedFilesChanged: committedEntries.length,
      committedAdded,
      committedDeleted,
    },
    antiCheat,
    landEligibility: {
      canLand: landReasons.length === 0,
      reasons: landReasons,
      recommendedMode: hasPreCommitMainGuard ? 'merge' : 'squash',
      hasPreCommitMainGuard,
    },
  };
}

function computeReceiptFingerprint(parts) {
  return crypto.createHash('sha256').update(JSON.stringify(parts), 'utf8').digest('hex').slice(0, 16);
}

/**
 * Builds a canonical `ReceiptV1` object strictly from deterministic local ground truth.
 */
export async function buildEvidenceReceipt(
  { cid = '', repoRoot = '', worktreePath = '', dirPath = '', parentCid = null, raceGroupId = null, force = false } = {},
  opts = {}
) {
  const cleanCid = typeof cid === 'string' ? cid.trim() : '';
  if (cleanCid && !SAFE_CID_RE.test(cleanCid)) {
    return { ok: false, error: 'invalid_cascade_id' };
  }

  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const gitExec = opts.execGit || execGitStrict;
  const resolved = await resolveTargetRepoAndWorktreeAsync(
    { cid: cleanCid, repoRoot, worktreePath, dirPath },
    { ...opts, force }
  );
  if (!resolved.ok) {
    return { ok: false, error: resolved.error || 'unregistered_project_dir' };
  }

  const gitSnap = resolved.hasRepo
    ? await readGitEvidenceSnapshotAsync(resolved, gitExec)
    : {
        repoRoot: '',
        worktreePath: '',
        isLinkedWorktree: false,
        branch: '',
        detached: false,
        baseBranch: '',
        headSha: '',
        headShortSha: '',
        ahead: 0,
        behind: 0,
        dirtyFiles: [],
        dirtyCount: 0,
        statusFailed: false,
        diffStat: {
          scope: 'none',
          filesChanged: 0,
          added: 0,
          deleted: 0,
          files: [],
          committedFilesChanged: 0,
          committedAdded: 0,
          committedDeleted: 0,
        },
        landEligibility: {
          canLand: false,
          reasons: ['no_git_repo'],
          recommendedMode: 'merge',
          hasPreCommitMainGuard: false,
        },
        antiCheat: {
          available: false,
          passed: true,
          testFilesTouched: 0,
          assertionsAdded: 0,
          assertionsRemoved: 0,
          violations: [],
          advisories: [],
        },
      };

  const acceptanceConfig = loadRepoAcceptanceConfig(gitSnap, opts);
  const extraProbePatterns = compileAcceptanceProbePatterns(acceptanceConfig);

  const transcript = parseTranscriptEvidence(cleanCid, {
    brainDir: opts.brainDir || ANTIGRAVITY_BRAIN_DIR,
    worktreePath: gitSnap.worktreePath,
    repoRoot: gitSnap.repoRoot,
    homeDir: opts.homeDir || HOME,
    platform: opts.platform || process.platform,
    extraProbePatterns,
  });

  const verification = evaluateVerificationState(transcript, {
    worktreePath: gitSnap.worktreePath,
    dirtyFiles: gitSnap.dirtyFiles,
    checkDiskMtime: opts.checkDiskMtime !== false,
  });

  const deployedAt = resolveRepoDeployedAt(gitSnap, opts);
  const freshSinceMs = Math.max(deployedAt || 0, Number(verification.commandStats?.lastEditAt || 0));
  const passedProbeWindows = (Array.isArray(transcript?.commands) ? transcript.commands : [])
    .filter((c) => c.isObservationCommand && c.scopedToWorktree !== false && c.status === 'passed')
    .map((c) => {
      const startedAt = Number(c.startedAt || c.completedAt || 0);
      const completedAt = Number(c.completedAt || c.startedAt || 0);
      return startedAt > 0 || completedAt > 0
        ? { startedAt: startedAt || completedAt, completedAt: Math.max(startedAt, completedAt) }
        : null;
    })
    .filter(Boolean);
  const scratchObs = scanScratchObservationArtifacts(cleanCid, {
    brainDir: opts.brainDir || ANTIGRAVITY_BRAIN_DIR,
    freshSinceMs,
    probeWindows: passedProbeWindows,
  });
  const lastProbeAt = Number(verification.commandStats?.lastObservationAt || 0);
  const commandBackedAt = Math.max(lastProbeAt, scratchObs.matchedArtifactMtimeMs) || null;
  const lastObservationAt = commandBackedAt || (scratchObs.latestArtifactMtimeMs || null);
  const freshSinceDeploy =
    deployedAt > 0
      ? Boolean(commandBackedAt && commandBackedAt >= deployedAt)
      : null;
  const staleAfterEdit = Boolean(
    commandBackedAt &&
      verification.commandStats?.lastEditAt &&
      verification.commandStats.lastEditAt > commandBackedAt + 1500
  );
  let obsStatus = 'unobserved';
  if (commandBackedAt) {
    if (deployedAt > 0 && !freshSinceDeploy) obsStatus = 'stale_pre_deploy';
    else if (staleAfterEdit) obsStatus = 'stale_after_edit';
    else obsStatus = 'fresh_observed';
  } else if (scratchObs.latestArtifactMtimeMs > 0) {
    obsStatus = 'artifact_only';
  }
  const observation = {
    acceptanceConfigPresent: Boolean(acceptanceConfig?.present),
    probeCount: Array.isArray(acceptanceConfig?.probes) ? acceptanceConfig.probes.length : 0,
    probeRuns: Number(verification.commandStats?.probeRuns || 0),
    passedProbeRuns: Number(verification.commandStats?.passedProbeRuns || 0),
    lastObservationAt,
    lastObservationCommand: String(verification.commandStats?.lastObservationCommand || ''),
    freshArtifactsCount: scratchObs.freshArtifactsCount,
    matchedArtifactsCount: scratchObs.matchedArtifactsCount,
    deployedAt: deployedAt || null,
    freshSinceDeploy,
    staleAfterEdit,
    status: obsStatus,
  };

  const costSnap = readCostSnapshot(cleanCid, {
    conversationsDir: opts.conversationsDir,
    parseMetricsFn: opts.parseConversationMetrics || parseConversationMetrics,
  });

  const reviewVerdict = readOpusReviewStamp(cleanCid, transcript, {
    stateDir: opts.stateDir || STATE_DIR,
    proposalsDir: opts.proposalsDir,
    pluginDataDir: opts.pluginDataDir,
    now,
  });

  const antiCheat = gitSnap.antiCheat || {
    available: false,
    passed: true,
    testFilesTouched: 0,
    assertionsAdded: 0,
    assertionsRemoved: 0,
    violations: [],
    advisories: [],
  };
  const warnings = Array.isArray(verification.warnings) ? [...verification.warnings] : [];
  if (antiCheat.available && !antiCheat.passed && !warnings.includes('anti_cheat_violations')) {
    warnings.push('anti_cheat_violations');
  }
  if (obsStatus === 'stale_pre_deploy' && !warnings.includes('observation_stale_before_deploy')) {
    warnings.push('observation_stale_before_deploy');
  }

  const compactionGen = Math.max(Number(costSnap.compactionCount || 0), Number(transcript.checkpointCount || 0));
  const cost = { available: costSnap.available, self: costSnap.self, withDescendants: costSnap.withDescendants };

  const fingerprint = computeReceiptFingerprint({
    schema: RECEIPT_SCHEMA_VERSION,
    cid: cleanCid,
    headSha: gitSnap.headSha,
    branch: gitSnap.branch,
    baseBranch: gitSnap.baseBranch,
    ahead: gitSnap.ahead,
    behind: gitSnap.behind,
    dirty: gitSnap.dirtyFiles.map((f) => `${f.status}:${f.path}:${f.added}:${f.deleted}`).sort(),
    verificationState: verification.verificationState,
    lastTestStepIndex: verification.commandStats.lastTestStepIndex,
    lastEditStepIndex: verification.commandStats.lastEditStepIndex,
    transcriptBytes: transcript.transcriptBytes,
    reviewStatus: reviewVerdict.status,
    antiCheatPassed: antiCheat.available ? antiCheat.passed : null,
    observationStatus: obsStatus,
    freshSinceDeploy,
    compactionGen,
  });

  const summary = {
    branch: gitSnap.branch,
    baseBranch: gitSnap.baseBranch,
    headShortSha: gitSnap.headShortSha,
    ahead: gitSnap.ahead,
    behind: gitSnap.behind,
    dirtyCount: gitSnap.dirtyCount,
    filesChanged: gitSnap.diffStat.filesChanged,
    added: gitSnap.diffStat.added,
    deleted: gitSnap.diffStat.deleted,
    verificationState: verification.verificationState,
    editedAfterLastTest: verification.editedAfterLastTest,
    reviewStatus: reviewVerdict.status,
    antiCheatPassed: antiCheat.available ? antiCheat.passed : null,
    observationStatus: obsStatus,
    freshSinceDeploy,
    compactionGen,
    totalTokens: cost.self.totalTokens,
    canLand: gitSnap.landEligibility.canLand,
  };

  return {
    ok: true,
    schema: RECEIPT_SCHEMA_VERSION,
    fingerprint,
    cid: cleanCid,
    parentCid: typeof parentCid === 'string' && SAFE_CID_RE.test(parentCid.trim()) ? parentCid.trim() : null,
    raceGroupId: typeof raceGroupId === 'string' && raceGroupId.trim() ? sanitizeInline(raceGroupId, 64) : null,
    repoRoot: gitSnap.repoRoot,
    worktreePath: gitSnap.worktreePath,
    isLinkedWorktree: gitSnap.isLinkedWorktree,
    branch: gitSnap.branch,
    detached: gitSnap.detached,
    baseBranch: gitSnap.baseBranch,
    headSha: gitSnap.headSha,
    headShortSha: gitSnap.headShortSha,
    headCommitTs: Number(gitSnap.headCommitTs || 0),
    ahead: gitSnap.ahead,
    behind: gitSnap.behind,
    dirtyFiles: gitSnap.dirtyFiles,
    dirtyCount: gitSnap.dirtyCount,
    diffStat: gitSnap.diffStat,
    commands: verification.commands,
    commandStats: verification.commandStats,
    verificationState: verification.verificationState,
    editedAfterLastTest: verification.editedAfterLastTest,
    verificationReasons: verification.verificationReasons,
    warnings,
    antiCheat,
    observation,
    ...(verification.diskMtimeWarningFiles.length > 0
      ? { diskMtimeWarningFiles: verification.diskMtimeWarningFiles }
      : {}),
    cost,
    executionModel: sanitizeInline(transcript?.executionModel || '', 96),
    reviewVerdict,
    compactionGen,
    landEligibility: gitSnap.landEligibility,
    summary,
    generatedAt: now,
  };
}

/**
 * Strips absolute host filesystem paths and enforces strict read-only sanitization for Remote clients.
 * Zero thinking/CoT fields can ever pass through this explicit allowlist projection.
 */
export function sanitizeReceiptForRemote(receipt, { homeDir = HOME } = {}) {
  if (!receipt || typeof receipt !== 'object' || receipt.ok !== true) {
    return { ok: false, error: receipt?.error || 'receipt_unavailable' };
  }
  const repoName = receipt.repoRoot ? path.basename(receipt.repoRoot.replace(/\\/g, '/')) : '';
  const worktreeName = receipt.worktreePath
    ? receipt.isLinkedWorktree
      ? path.basename(receipt.worktreePath.replace(/\\/g, '/'))
      : 'main'
    : '';

  const redactFileEntry = (f) => {
    const sensitive = Boolean(f?.sensitive || isSensitiveRepoPath(f?.path || ''));
    return {
      path: sensitive ? `[sensitive:${path.basename(String(f?.path || ''))}]` : String(f?.path || ''),
      ...(f?.status ? { status: String(f.status) } : {}),
      added: Number(f?.added || 0),
      deleted: Number(f?.deleted || 0),
      ...(sensitive ? { sensitive: true } : {}),
    };
  };

  const redactAntiCheatItems = (items, fallbackLabel) =>
    (Array.isArray(items) ? items : []).slice(0, 8).map((v) => {
      const rawFile = String(v?.file || '');
      const sensitive = Boolean(rawFile && isSensitiveRepoPath(rawFile));
      const isAbsPath = path.isAbsolute(rawFile) || /^[A-Za-z]:[\\/]/.test(rawFile);
      const safeFile = sensitive
        ? `[sensitive:${path.basename(rawFile.replace(/\\/g, '/'))}]`
        : isAbsPath
          ? formatRemoteSafePath(rawFile, homeDir)
          : sanitizeInline(rawFile, 180);
      const safeDetail = sensitive
        ? sanitizeInline(`${String(v?.code || fallbackLabel)} in ${safeFile}`, 220)
        : redactCommandText(v?.detail || '', 220);
      return {
        code: String(v?.code || ''),
        file: safeFile,
        detail: safeDetail,
      };
    });

  return {
    ok: true,
    schema: RECEIPT_SCHEMA_VERSION,
    fingerprint: String(receipt.fingerprint || ''),
    cid: String(receipt.cid || ''),
    parentCid: receipt.parentCid || null,
    raceGroupId: receipt.raceGroupId || null,
    repoName,
    worktreeName,
    repoRoot: formatRemoteSafePath(receipt.repoRoot, homeDir),
    worktreePath: formatRemoteSafePath(receipt.worktreePath, homeDir),
    isLinkedWorktree: Boolean(receipt.isLinkedWorktree),
    branch: String(receipt.branch || ''),
    detached: Boolean(receipt.detached),
    baseBranch: String(receipt.baseBranch || ''),
    headSha: String(receipt.headSha || ''),
    headShortSha: String(receipt.headShortSha || ''),
    ahead: Number(receipt.ahead || 0),
    behind: Number(receipt.behind || 0),
    dirtyCount: Number(receipt.dirtyCount || 0),
    dirtyFiles: (Array.isArray(receipt.dirtyFiles) ? receipt.dirtyFiles : []).slice(0, MAX_DIRTY_FILES).map(redactFileEntry),
    diffStat: {
      scope: String(receipt.diffStat?.scope || 'none'),
      filesChanged: Number(receipt.diffStat?.filesChanged || 0),
      added: Number(receipt.diffStat?.added || 0),
      deleted: Number(receipt.diffStat?.deleted || 0),
      committedFilesChanged: Number(receipt.diffStat?.committedFilesChanged || 0),
      committedAdded: Number(receipt.diffStat?.committedAdded || 0),
      committedDeleted: Number(receipt.diffStat?.committedDeleted || 0),
      files: (Array.isArray(receipt.diffStat?.files) ? receipt.diffStat.files : []).slice(0, MAX_DIFF_FILES).map(redactFileEntry),
    },
    commands: (Array.isArray(receipt.commands) ? receipt.commands : []).slice(-MAX_RECEIPT_COMMANDS).map((c) => ({
      stepIndex: Number(c.stepIndex || 0),
      command: redactCommandText(c.command, 200),
      exitCode: c.exitCode === null || c.exitCode === undefined ? null : Number(c.exitCode),
      status: String(c.status || 'unknown'),
      isTestCommand: Boolean(c.isTestCommand),
      isObservationCommand: Boolean(c.isObservationCommand),
      scopedToWorktree: c.scopedToWorktree !== false,
      ...(c.maskedExitCode ? { maskedExitCode: true, maskedReason: String(c.maskedReason || '') } : {}),
      startedAt: Number(c.startedAt || 0),
      completedAt: Number(c.completedAt || 0),
      durationMs: c.durationMs === null || c.durationMs === undefined ? null : Number(c.durationMs),
    })),
    commandStats: {
      total: Number(receipt.commandStats?.total || 0),
      testRuns: Number(receipt.commandStats?.testRuns || 0),
      passedTests: Number(receipt.commandStats?.passedTests || 0),
      failedTests: Number(receipt.commandStats?.failedTests || 0),
      lastTestStepIndex: receipt.commandStats?.lastTestStepIndex ?? null,
      lastTestAt: receipt.commandStats?.lastTestAt ?? null,
      lastTestCommand: redactCommandText(receipt.commandStats?.lastTestCommand || '', 160),
      lastPassedTestStepIndex: receipt.commandStats?.lastPassedTestStepIndex ?? null,
      lastPassedTestAt: receipt.commandStats?.lastPassedTestAt ?? null,
      lastEditStepIndex: receipt.commandStats?.lastEditStepIndex ?? null,
      lastEditAt: receipt.commandStats?.lastEditAt ?? null,
      lastEditPath: isSensitiveRepoPath(receipt.commandStats?.lastEditPath || '')
        ? '[sensitive]'
        : sanitizeInline(receipt.commandStats?.lastEditPath || '', 180),
      probeRuns: Number(receipt.commandStats?.probeRuns || 0),
      passedProbeRuns: Number(receipt.commandStats?.passedProbeRuns || 0),
      lastObservationAt: receipt.commandStats?.lastObservationAt ?? null,
      lastObservationCommand: redactCommandText(receipt.commandStats?.lastObservationCommand || '', 160),
    },
    verificationState: String(receipt.verificationState || 'no_tests'),
    editedAfterLastTest: Boolean(receipt.editedAfterLastTest),
    verificationReasons: Array.isArray(receipt.verificationReasons) ? receipt.verificationReasons.map(String) : [],
    warnings: Array.isArray(receipt.warnings) ? receipt.warnings.map(String) : [],
    antiCheat: {
      available: Boolean(receipt.antiCheat?.available),
      passed: receipt.antiCheat?.passed !== false,
      testFilesTouched: Number(receipt.antiCheat?.testFilesTouched || 0),
      assertionsAdded: Number(receipt.antiCheat?.assertionsAdded || 0),
      assertionsRemoved: Number(receipt.antiCheat?.assertionsRemoved || 0),
      violations: redactAntiCheatItems(receipt.antiCheat?.violations, 'violation'),
      advisories: redactAntiCheatItems(receipt.antiCheat?.advisories, 'advisory'),
    },
    observation: receipt.observation
      ? {
          acceptanceConfigPresent: Boolean(receipt.observation.acceptanceConfigPresent),
          probeCount: Number(receipt.observation.probeCount || 0),
          probeRuns: Number(receipt.observation.probeRuns || 0),
          passedProbeRuns: Number(receipt.observation.passedProbeRuns || 0),
          lastObservationAt: receipt.observation.lastObservationAt ?? null,
          lastObservationCommand: redactCommandText(receipt.observation.lastObservationCommand || '', 160),
          freshArtifactsCount: Number(receipt.observation.freshArtifactsCount || 0),
          matchedArtifactsCount: Number(receipt.observation.matchedArtifactsCount || 0),
          deployedAt: receipt.observation.deployedAt ?? null,
          freshSinceDeploy:
            typeof receipt.observation.freshSinceDeploy === 'boolean'
              ? receipt.observation.freshSinceDeploy
              : null,
          staleAfterEdit: Boolean(receipt.observation.staleAfterEdit),
          status: String(receipt.observation.status || 'unobserved'),
        }
      : null,
    cost: {
      available: Boolean(receipt.cost?.available),
      self: {
        turns: Number(receipt.cost?.self?.turns || 0),
        calls: Number(receipt.cost?.self?.calls || 0),
        inputTokens: Number(receipt.cost?.self?.inputTokens || 0),
        cacheReadTokens: Number(receipt.cost?.self?.cacheReadTokens || 0),
        outputTokens: Number(receipt.cost?.self?.outputTokens || 0),
        totalTokens: Number(receipt.cost?.self?.totalTokens || 0),
        sessionCacheRate: Number(receipt.cost?.self?.sessionCacheRate || 0),
      },
      withDescendants: {
        childCount: Number(receipt.cost?.withDescendants?.childCount || 0),
        childCalls: Number(receipt.cost?.withDescendants?.childCalls || 0),
        childTotalTokens: Number(receipt.cost?.withDescendants?.childTotalTokens || 0),
        combinedTotalTokens: Number(receipt.cost?.withDescendants?.combinedTotalTokens || 0),
      },
    },
    executionModel: sanitizeInline(receipt.executionModel || '', 96),
    reviewVerdict: {
      status: String(receipt.reviewVerdict?.status || 'none'),
      reviewer: sanitizeInline(receipt.reviewVerdict?.reviewer || '', 64),
      kind: sanitizeInline(receipt.reviewVerdict?.kind || '', 32),
      auditedAt: receipt.reviewVerdict?.auditedAt ?? null,
      staleAfterEdit: Boolean(receipt.reviewVerdict?.staleAfterEdit),
      pendingProposal: receipt.reviewVerdict?.pendingProposal
        ? {
            kind: sanitizeInline(receipt.reviewVerdict.pendingProposal.kind || '', 32),
            reason: sanitizeInline(receipt.reviewVerdict.pendingProposal.reason || '', 160),
            ts: Number(receipt.reviewVerdict.pendingProposal.ts || 0),
          }
        : null,
      detail: sanitizeInline(receipt.reviewVerdict?.detail || '', 160),
      history: Array.isArray(receipt.reviewVerdict?.history)
        ? receipt.reviewVerdict.history.slice(-12).map((h) => ({
            kind: sanitizeInline(h?.kind || '', 32),
            reviewer: sanitizeInline(h?.reviewer || '', 64),
            ...(h?.workerName ? { workerName: sanitizeInline(h.workerName, 32) } : {}),
            ...(h?.verdict ? { verdict: sanitizeInline(h.verdict, 24) } : {}),
            ...(Number.isFinite(Number(h?.stepIndex)) ? { stepIndex: Number(h.stepIndex) } : {}),
            ts: h?.ts ?? null,
          }))
        : [],
    },
    compactionGen: Number(receipt.compactionGen || 0),
    landEligibility: {
      canLand: Boolean(receipt.landEligibility?.canLand),
      reasons: Array.isArray(receipt.landEligibility?.reasons) ? receipt.landEligibility.reasons.map(String) : [],
      recommendedMode: receipt.landEligibility?.recommendedMode === 'squash' ? 'squash' : 'merge',
      desktopOnly: true,
    },
    summary: receipt.summary ? { ...receipt.summary } : null,
    generatedAt: Number(receipt.generatedAt || 0),
  };
}

function fmtCompactTokens(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v <= 0) return '0';
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(Math.round(v));
}

export function formatReceiptMarkdown(receipt, { lang = 'en' } = {}) {
  if (!receipt || typeof receipt !== 'object') return '';
  const zh = /^zh/i.test(String(lang || ''));

  const vLabels = {
    passed: zh ? '✅ 已通过测试验证 (`passed`)' : '✅ Verified (`passed`)',
    failed: zh ? '❌ 最近测试失败 (`failed`)' : '❌ Tests Failed (`failed`)',
    unverified_after_edit: zh ? '⚠️ 改后未复测 (`unverified_after_edit`)' : '⚠️ Unverified After Edit (`unverified_after_edit`)',
    no_tests: zh ? '⚪ 未检测到有效测试运行 (`no_tests`)' : '⚪ No Verified Test Runs (`no_tests`)',
  };
  const vText = vLabels[receipt.verificationState] || vLabels.no_tests;

  const lines = [zh ? '## 交付回执 (Evidence Receipt)' : '## Evidence Receipt', ''];
  const branchLine = receipt.branch
    ? `\`${escapeMdCell(receipt.branch, 120)}\`${receipt.baseBranch ? ` → \`${escapeMdCell(receipt.baseBranch, 80)}\`` : ''}${
        receipt.headShortSha ? ` @ \`${receipt.headShortSha}\`` : ''
      }${receipt.ahead > 0 ? ` (+${receipt.ahead} commits)` : ''}`
    : zh
      ? '无绑定 Git 仓库'
      : 'No Git repository bound';

  lines.push(`- **${zh ? '验证状态' : 'Verification'}**: ${vText}`);
  lines.push(`- **${zh ? '分支与提交' : 'Branch / HEAD'}**: ${branchLine}`);
  if (receipt.diffStat && receipt.diffStat.scope !== 'none') {
    lines.push(
      `- **${zh ? '改动统计' : 'Diff Stat'}**: \`+${receipt.diffStat.added} / -${receipt.diffStat.deleted}\` (${receipt.diffStat.filesChanged} ${zh ? '个文件' : 'files'}${
        receipt.dirtyCount > 0 ? `, ${receipt.dirtyCount} ${zh ? '未提交' : 'dirty'}` : zh ? ', 工作区干净' : ', clean tree'
      })`
    );
  }

  const rv = receipt.reviewVerdict || {};
  const rvText =
    rv.status && rv.status !== 'none'
      ? `\`${rv.status}\`${rv.reviewer ? ` (${escapeMdCell(rv.reviewer, 64)})` : ''}${rv.staleAfterEdit ? (zh ? ' · 改后待复审' : ' · stale after edit') : ''}`
      : zh
        ? '未记录 (`none`)'
        : 'None (`none`)';
  lines.push(`- **${zh ? '审查印章' : 'Review Gate'}**: ${rvText} · **G${Number(receipt.compactionGen || 0)}**`);
  if (receipt.executionModel) {
    lines.push(`- **${zh ? '执行模型' : 'Execution Model'}**: \`${escapeMdCell(receipt.executionModel, 96)}\``);
  }
  if (receipt.antiCheat?.available) {
    const ac = receipt.antiCheat;
    const advisoryCount = Array.isArray(ac.advisories) ? ac.advisories.length : 0;
    const acText = ac.passed
      ? zh
        ? advisoryCount > 0
          ? `✅ 通过 (${advisoryCount} 项提示)`
          : '✅ 通过'
        : advisoryCount > 0
          ? `✅ Passed (${advisoryCount} advisory)`
          : '✅ Passed'
      : zh
        ? `❌ 发现 ${ac.violations?.length || 0} 项告警 (${ac.violations.map((v) => v.code).join(', ')})`
        : `❌ ${ac.violations?.length || 0} alert(s) (${ac.violations.map((v) => v.code).join(', ')})`;
    lines.push(`- **${zh ? '测试防作弊' : 'Test Anti-Cheat'}**: ${acText}`);
  }
  if (receipt.observation && typeof receipt.observation === 'object') {
    const obs = receipt.observation;
    const obsLabels = {
      fresh_observed: zh ? '✅ 已实测 (`fresh_observed`)' : '✅ Fresh Observed (`fresh_observed`)',
      artifact_only: zh ? '⚠️ 仅产物文件、无探针实跑 (`artifact_only`)' : '⚠️ Artifact Only — No Probe Run (`artifact_only`)',
      stale_pre_deploy: zh ? '⚠️ 部署前旧观测 (`stale_pre_deploy`)' : '⚠️ Stale Pre-Deploy (`stale_pre_deploy`)',
      stale_after_edit: zh ? '⚠️ 改后旧观测 (`stale_after_edit`)' : '⚠️ Stale After Edit (`stale_after_edit`)',
      unobserved: zh ? '⚪ 未观测 (`unobserved`)' : '⚪ Unobserved (`unobserved`)',
    };
    const obsBase = obsLabels[obs.status] || obsLabels.unobserved;
    const deployNote =
      obs.freshSinceDeploy === true
        ? zh
          ? ' · 部署后有效'
          : ' · fresh since deploy'
        : obs.freshSinceDeploy === false
          ? obs.lastObservationAt
            ? zh
              ? ' · 需部署后复测'
              : ' · stale before deploy'
            : zh
              ? ' · 待部署后实测'
              : ' · awaiting post-deploy observation'
          : '';
    lines.push(`- **${zh ? '实测观测' : 'Observation'}**: ${obsBase}${deployNote}`);
  }

  if (receipt.cost?.available) {
    const selfCost = receipt.cost.self || {};
    const descCost = receipt.cost.withDescendants || {};
    const childNote =
      descCost.childCount > 0 ? ` (+${descCost.childCount} sub: ${fmtCompactTokens(descCost.childTotalTokens)})` : '';
    lines.push(
      `- **${zh ? 'Token 开销' : 'Token Cost'}**: ${fmtCompactTokens(selfCost.totalTokens)} (in ${fmtCompactTokens(selfCost.inputTokens)} / cache ${fmtCompactTokens(selfCost.cacheReadTokens)} [${selfCost.sessionCacheRate || 0}%] / out ${fmtCompactTokens(selfCost.outputTokens)})${childNote}`
    );
  }
  if (receipt.cid) {
    lines.push(
      `- **${zh ? '会话 ID / 指纹' : 'Conversation / Fingerprint'}**: \`${escapeMdCell(receipt.cid, 64)}\` · \`${escapeMdCell(receipt.fingerprint || '', 24)}\``
    );
  }

  const cmds = Array.isArray(receipt.commands) ? receipt.commands : [];
  const testCmds = cmds.filter((c) => (c.isTestCommand || c.isObservationCommand) && c.scopedToWorktree !== false);
  const displayCmds = (testCmds.length > 0 ? testCmds : cmds).slice(-8);
  if (displayCmds.length > 0) {
    lines.push('', zh ? '### 实跑命令证据' : '### Executed Commands', '');
    lines.push(zh ? '| 状态 | 退出码 | 命令 |' : '| Status | Exit | Command |');
    lines.push('| --- | --- | --- |');
    for (const c of displayCmds) {
      const st = c.status === 'passed' ? 'PASS' : c.status === 'failed' ? 'FAIL' : c.status.toUpperCase();
      const rc = c.exitCode === null || c.exitCode === undefined ? '—' : String(c.exitCode);
      lines.push(`| ${st} | \`${rc}\` | \`${escapeMdCell(c.command, 140)}\` |`);
    }
  }

  const diffFiles = Array.isArray(receipt.diffStat?.files) ? receipt.diffStat.files : [];
  if (diffFiles.length > 0) {
    lines.push('', zh ? '### 变更文件摘要' : '### Changed Files', '');
    for (const f of diffFiles.slice(0, 12)) {
      lines.push(`- \`${escapeMdCell(f.path, 180)}\` (\`+${f.added} / -${f.deleted}\`)`);
    }
    if (receipt.diffStat.filesChanged > 12) {
      lines.push(`- ... (+${receipt.diffStat.filesChanged - 12} ${zh ? '个文件' : 'more files'})`);
    }
  }

  lines.push('');
  return `${lines.join('\n')}\n`;
}

export async function handleReceiptRpc(action, payload = {}, opts = {}) {
  const canonicalAction = resolveCanonicalRpcAction(action);
  if (canonicalAction === 'git.receipt.export') {
    const receipt = await buildEvidenceReceipt(
      {
        cid: payload?.cid || payload?.cascadeId || '',
        repoRoot: payload?.repoRoot || '',
        worktreePath: payload?.worktreePath || '',
        dirPath: payload?.dirPath || '',
        force: Boolean(payload?.force),
      },
      opts
    );
    if (!receipt.ok) return receipt;
    return { ok: true, markdown: formatReceiptMarkdown(receipt, { lang: payload?.lang || 'en' }), receipt };
  }
  if (canonicalAction === 'git.receipt.land') {
    return landWorktreeFromReceipt(
      {
        repoRoot: payload?.repoRoot || '',
        dirPath: payload?.dirPath || '',
        worktreePath: payload?.worktreePath || '',
        branch: payload?.branch || '',
        mode: payload?.mode || 'merge',
        commitMessage: payload?.commitMessage || '',
        deleteBranch: payload?.deleteBranch !== false,
        removeWorktree: payload?.removeWorktree !== false,
        pushOrigin: payload?.pushOrigin === true,
        cid: payload?.cid || payload?.cascadeId || '',
        expectedHeadSha: payload?.expectedHeadSha || '',
        activeConversationCids: Array.isArray(payload?.activeConversationCids) ? payload.activeConversationCids : undefined,
        force: Boolean(payload?.force),
      },
      opts
    );
  }
  return { ok: false, error: `unknown_receipt_action:${action}` };
}
