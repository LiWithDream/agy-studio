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
import { RECEIPT_SCHEMA_VERSION, MAX_DIFF_FILES, MAX_DIRTY_FILES, formatReceiptMarkdown } from './receipt-format.mjs';
export { RECEIPT_SCHEMA_VERSION, formatReceiptMarkdown, sanitizeReceiptForRemote } from './receipt-format.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ANTIGRAVITY_BRAIN_DIR, HOME, NATIVE_PROJECTS_DIR,
  STATE_DIR, UUID_RE, readJsonOrFallback,
} from '../env.mjs';
import { parseNumstatPerFile, parseNumstatZ } from '../git-exec.mjs';
import { parseConversationMetrics } from '../metrics-db.mjs';
import { resolveLocalProjectDir } from '../projects.mjs';
import { isSensitiveRepoPath } from '../remote/git-bridge.mjs';
import {
  CONV_WORKTREES_DIR, SAFE_CID_RE, collectAuthorizedWorktreeRootsAsync, isAuthorizedProjectDir,
  listRepoWorktreesAsync, loadConversationWorktreeMap,
} from '../worktrees.mjs';
import { getRealPathPreserveCase, normalizeRealPath } from '../../shared/git-paths.mjs';
import { readDaemonReviewResults, verdictToReviewStatus } from '../../shared/codex-review-core.mjs';
import { compileAcceptanceProbePatterns, loadAcceptanceConfig } from '../../shared/acceptance-config.mjs';
import { readDeployMeta } from '../../../studio/deploy-meta.mjs';
import { auditTestDiffAntiCheat } from './test-anticheat.mjs';
import {
  analyzeShellCommand, evaluateVerificationState, normalizeCmpPath, parseTranscriptEvidence,
  redactCommandText, sanitizeInline,
} from './receipt-transcript.mjs';

import {
  SHA40_RE, execGitStrict, findWorktree, parseAheadBehind, parsePorcelainDirtyFiles, readGitRef, readGitStatus, resolveCommonGitDir,
} from '../stores/git-service.mjs';
import { detectProtectedMainPreCommitHookAsync, landWorktreeFromReceipt } from './receipt-landing.mjs';

export { execGitStrict };
export { getRepoLockFilePath, landWorktreeFromReceipt, withAsyncFileLock } from './receipt-landing.mjs';
export { analyzeShellCommand, parseTranscriptEvidence, redactCommandText };

export const RECEIPT_ACTIONS = new Set([ 'git.receipt.export', 'git.receipt.land' ]);

const MAX_SCRATCH_ARTIFACT_ENTRIES = 64;
const OBSERVATION_ARTIFACT_EXT_RE = /\.(?:png|json|webp|jpe?g)$/i;

function loadRepoAcceptanceConfig(gitSnap, opts = {}) {
  if (opts.acceptanceConfig && typeof opts.acceptanceConfig === 'object') return opts.acceptanceConfig;
  const worktreeDir = String(gitSnap?.worktreePath || '').trim();
  const repoDir = String(gitSnap?.repoRoot || '').trim();
  const repoCfg = repoDir ? loadAcceptanceConfig(repoDir) : loadAcceptanceConfig('');
  if (worktreeDir && worktreeDir !== repoDir) {
    const wtCfg = loadAcceptanceConfig(worktreeDir);
    if (wtCfg.present) {
      // Trust boundary: a linked worktree must never self-grant testRefactor pruning via an
      // untracked/git-excluded .agents/acceptance.json; anchor testRefactor strictly to repoRoot.
      return { ...wtCfg, testRefactor: repoCfg.testRefactor || { allowPruneOnPureTestDiff: false } };
    }
  }
  if (repoCfg.present || !worktreeDir) return repoCfg;
  return loadAcceptanceConfig(worktreeDir);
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
    latestArtifactMtimeMs: 0, matchedArtifactMtimeMs: 0, freshArtifactsCount: 0,
    matchedArtifactsCount: 0,
  };
  if (!cid || !SAFE_CID_RE.test(cid) || !brainDir) return empty;
  const scratchDir = path.join(brainDir, path.basename(cid), 'scratch');
  let entries;
  try { entries = fs.readdirSync(scratchDir, { withFileTypes: true }); } catch { return empty; }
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

function readOpusReviewStamp(cid, transcript, { stateDir = STATE_DIR, pluginDataDir, headSha = '' } = {}) {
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
          kind: 'swarm', reviewer: reviewerName,
          workerName: sanitizeInline(sr?.workerName || '', 32), stepIndex: Number(sr?.stepIndex || 0),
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
            kind, reviewer: reviewerName,
            verdict: sanitizeInline(h.verdict || h.status || '', 24), ts,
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
    status: 'none', verdict: '', summary: '', findings: [], reviewer: '', kind: '',
    auditedAt: null, reviewedAt: null, staleAfterEdit: false, running: false,
    pendingProposal: null, detail: '', history: [],
  };
  const cleanCid = typeof cid === 'string' ? cid.trim() : '';
  if (!cleanCid || !SAFE_CID_RE.test(cleanCid)) return empty;

  const dDir = pluginDataDir || path.join(stateDir, 'opus-gate-data');
  const convFile = path.join(dDir, `${path.basename(cleanCid)}.json`);

  const convState = readJsonOrFallback(convFile, null);
  let convMtimeMs = 0;
  try {
    const st = fs.statSync(convFile, { throwIfNoEntry: false });
    if (st?.isFile()) convMtimeMs = Math.floor(st.mtimeMs);
  } catch {}

  const daemonReview = readDaemonReviewResults(stateDir).entries?.[cleanCid] || null;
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

  const opusAuditedAt = hasAuditedBaseline
    ? Number(convState?.lastAuditedAt || lastSwarm?.ts || convMtimeMs || 0) || null
    : lastSwarm?.ts || null;

  const daemonReviewedAt = Number(daemonReview?.reviewedAt || daemonReview?.updatedAt || 0) || null;
  const useDaemon = Boolean(
    daemonReview &&
      daemonReview.verdict &&
      (!opusAuditedAt || (daemonReviewedAt && daemonReviewedAt >= opusAuditedAt))
  );

  if (useDaemon) {
    const verdict = String(daemonReview.verdict || '').trim().toUpperCase();
    const status = daemonReview.status || verdictToReviewStatus(verdict);
    const staleAfterEdit = Boolean(
      daemonReview.staleAfterEdit ||
      (headSha && daemonReview.headSha && headSha !== daemonReview.headSha) ||
      (lastEdit && daemonReviewedAt && lastEdit.ts > daemonReviewedAt + 1500)
    );
    const reviewer = sanitizeInline(daemonReview.reviewer || 'codex', 64);
    const findings = Array.isArray(daemonReview.findings) ? daemonReview.findings.slice(0, 20) : [];
    const summary = sanitizeInline(daemonReview.summary || '', 600);
    return {
      status, verdict, summary, findings, reviewer, kind: 'daemon_codex',
      auditedAt: daemonReviewedAt, reviewedAt: daemonReviewedAt, staleAfterEdit,
      running: Boolean(daemonReview.running), pendingProposal: null,
      detail: summary || `Reviewed by ${reviewer} (${verdict})`,
      history: buildReviewHistory(convState, { kind: 'daemon_codex', reviewer, verdict, ts: daemonReviewedAt }),
    };
  }

  const auditedAt = opusAuditedAt;
  const reviewer = String(
    convState?.lastReviewerModel ||
      lastSwarm?.model ||
      (hasAuditedBaseline ? 'opus-gate' : '')
  );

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
          : convState?.lastAuditedPlanHash ? 'plan' : 'review';
    return {
      status, verdict: rawVerdict, summary: '', findings: [], reviewer, kind,
      auditedAt, reviewedAt: auditedAt, staleAfterEdit, running: false, pendingProposal: null,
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
      turns: 0, calls: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0,
      totalTokens: 0, sessionCacheRate: 0,
    },
    withDescendants: { childCount: 0, childCalls: 0, childTotalTokens: 0, combinedTotalTokens: 0 },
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
        turns: Number(s.turns || 0), calls: Number(s.calls || 0), inputTokens, cacheReadTokens,
        outputTokens, totalTokens: selfTotal,
        sessionCacheRate: Number(m.sessionCacheRate || 0),
      },
      withDescendants: {
        childCount: Number(m.childCount || 0), childCalls: Number(m.childCalls || 0),
        childTotalTokens: childTotal, combinedTotalTokens: selfTotal + childTotal,
      },
      compactionCount: Number(m.compactionCount || s.compactions || 0),
    };
  } catch { return empty; }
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

  const gitCtx = resolveCommonGitDir(probeDir);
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
    force: true, includeStats: false, convWtDir: authOpts.convWtDir,
  });
  const gitListFailed = Boolean(!listRes?.ok || listRes?.gitListFailed);
  const listEntries = Array.isArray(listRes?.worktrees) ? listRes.worktrees : [];
  if (listEntries.length === 0) {
    if (!gitListFailed) return { ok: true, hasRepo: false };
    const targetPathReal = getRealPathPreserveCase(candWt || gitCtx.topLevel || mainRootReal);
    const isLinked = normalizeRealPath(mainRootReal) !== normalizeRealPath(targetPathReal);
    const mainEntry = { path: mainRootReal, realPath: mainRootReal, branch: '', detached: false, isMain: true, isProtected: true };
    const targetEntry = isLinked
      ? { path: targetPathReal, realPath: targetPathReal, branch: '', detached: false, isMain: false, isProtected: false }
      : mainEntry;
    return {
      ok: true, hasRepo: true, gitListFailed: true, mainEntry, targetEntry, worktrees: [],
      baseBranch: 'main', commonDir: gitCtx.commonDir,
    };
  }

  const mainEntry = listEntries.find((w) => w.isMain) || listEntries[0];
  const targetEntry = findWorktree(listEntries, candWt || gitCtx.topLevel) || mainEntry;

  return {
    ok: true, hasRepo: true, gitListFailed, mainEntry, targetEntry, worktrees: listEntries,
    baseBranch: listRes.baseBranch || mainEntry.branch || 'main', commonDir: gitCtx.commonDir,
  };
}

function emptyAudit() {
  return {
    available: false, passed: true, testFilesTouched: 0, assertionsAdded: 0,
    assertionsRemoved: 0, violations: [], advisories: [],
  };
}

function summarizeFindings(items) {
  return (Array.isArray(items) ? items : []).slice(0, 8).map((v) => ({
    code: String(v.code || ''), file: sanitizeInline(v.file || '', 180), detail: sanitizeInline(v.detail || '', 220),
  }));
}

async function readGitEvidenceSnapshotAsync(resolved, gitExec, acceptanceConfig = null) {
  const mainReal = getRealPathPreserveCase(resolved.mainEntry.realPath);
  const targetReal = getRealPathPreserveCase(resolved.targetEntry.realPath);
  const isLinkedWorktree = normalizeRealPath(mainReal) !== normalizeRealPath(targetReal);
  const baseBranch = resolved.baseBranch || 'main';
  const branch = resolved.targetEntry.branch || (resolved.targetEntry.detached ? 'HEAD' : '');
  const detached = Boolean(resolved.targetEntry.detached || !resolved.targetEntry.branch);

  const [headSha, headTsRes, porcelainRes, headNumstatRes, mainPorcelainRes, hasPreCommitMainGuard] = await Promise.all([
    readGitRef(targetReal, 'HEAD', gitExec),
    gitExec(targetReal, ['show', '-s', '--format=%ct', 'HEAD']),
    readGitStatus(targetReal, gitExec),
    gitExec(targetReal, ['diff', 'HEAD', '--numstat', '-z']),
    isLinkedWorktree ? readGitStatus(mainReal, gitExec) : Promise.resolve(null),
    detectProtectedMainPreCommitHookAsync(mainReal, resolved.commonDir, gitExec),
  ]);

  const headShortSha = headSha ? headSha.slice(0, 7) : '';
  const rawHeadEpoch = headTsRes?.ok ? Number.parseInt(headTsRes.stdout.trim(), 10) : 0;
  const headCommitTs = Number.isFinite(rawHeadEpoch) && rawHeadEpoch > 0 ? rawHeadEpoch * 1000 : 0;

  const statusFailed = !porcelainRes.ok;
  let dirtyFiles = [];
  let dirtyCount = 0;
  if (!statusFailed) {
    dirtyCount = porcelainRes.files.length;
    const numstatMap = headNumstatRes.ok ? parseNumstatPerFile(headNumstatRes.stdout) : new Map();
    dirtyFiles = parsePorcelainDirtyFiles(porcelainRes.files, numstatMap, MAX_DIRTY_FILES)
      .map((f) => ({
        path: f.path, status: f.status, added: Number(f.added || 0), deleted: Number(f.deleted || 0),
        ...(isSensitiveRepoPath(f.path) ? { sensitive: true } : {}),
      }));
  }

  let mainDirtyCount = 0;
  let mainStatusFailed = false;
  if (isLinkedWorktree) {
    if (!mainPorcelainRes || !mainPorcelainRes.ok) mainStatusFailed = true;
    else mainDirtyCount = mainPorcelainRes.files.length;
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
  const baseSha = await readGitRef(targetReal, baseRef, gitExec);
  if (headSha && baseSha) {
    const [abRes, mbRes] = await Promise.all([
      gitExec(targetReal, ['rev-list', '--left-right', '--count', `${baseSha}...${headSha}`]),
      gitExec(targetReal, ['merge-base', baseSha, headSha]),
    ]);
    if (abRes.ok) ({ ahead, behind } = parseAheadBehind(abRes.stdout));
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
      path: e.path, added: Number(e.added || 0), deleted: Number(e.deleted || 0),
      ...(isSensitiveRepoPath(e.path) ? { sensitive: true } : {}),
    });
  }
  for (const d of dirtyFiles) {
    if (!byPath.has(d.path)) {
      byPath.set(d.path, {
        path: d.path, added: Number(d.added || 0), deleted: Number(d.deleted || 0),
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
        : dirtyCount > 0 ? 'worktree_only' : 'none';

  const landReasons = [];
  if (resolved.gitListFailed) landReasons.push('worktree_list_failed');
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

  let antiCheat = emptyAudit();
  if (allDiffFiles.length > 0 && (mergeBaseSha || dirtyCount > 0)) {
    const diffBase = mergeBaseSha || 'HEAD';
    const acRes = await gitExec(
      targetReal,
      ['-c', 'core.quotePath=false', 'diff', '--unified=1', '--no-color', '-M', diffBase],
      { timeoutMs: 4_000, maxBuffer: 2 * 1024 * 1024 }
    );
    if (acRes?.ok && !acRes.timedOut && !acRes.bufferOverflow) {
      const ac = auditTestDiffAntiCheat(acRes.stdout, {
        allowTestRefactor: acceptanceConfig?.testRefactor?.allowPruneOnPureTestDiff === true,
      });
      antiCheat = {
        available: true, passed: ac.passed,
        testFilesTouched: Number(ac.stats?.testFilesTouched || 0),
        assertionsAdded: Number(ac.stats?.assertionsAdded || 0),
        assertionsRemoved: Number(ac.stats?.assertionsRemoved || 0),
        violations: summarizeFindings(ac.violations), advisories: summarizeFindings(ac.advisories),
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
    worktreeListFailed: Boolean(resolved.gitListFailed),
    diffStat: {
      scope, filesChanged: allDiffFiles.length, added, deleted,
      files: allDiffFiles.slice(0, MAX_DIFF_FILES), committedFilesChanged: committedEntries.length,
      committedAdded, committedDeleted,
    },
    antiCheat,
    landEligibility: {
      canLand: landReasons.length === 0, reasons: landReasons,
      recommendedMode: hasPreCommitMainGuard ? 'merge' : 'squash', hasPreCommitMainGuard,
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
  { cid = '', repoRoot = '', worktreePath = '', dirPath = '', parentCid = null, raceGroupId = null } = {},
  opts = {}
) {
  const cleanCid = typeof cid === 'string' ? cid.trim() : '';
  if (cleanCid && !SAFE_CID_RE.test(cleanCid)) return { ok: false, error: 'invalid_cascade_id' };

  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const gitExec = opts.execGit || execGitStrict;
  const resolved = await resolveTargetRepoAndWorktreeAsync(
    { cid: cleanCid, repoRoot, worktreePath, dirPath },
    opts
  );
  if (!resolved.ok) return { ok: false, error: resolved.error || 'unregistered_project_dir' };

  const acceptanceConfig = loadRepoAcceptanceConfig(
    resolved.hasRepo
      ? {
          repoRoot: getRealPathPreserveCase(resolved.mainEntry.realPath),
          worktreePath: getRealPathPreserveCase(resolved.targetEntry.realPath),
        }
      : { repoRoot: '', worktreePath: '' },
    opts
  );

  const gitSnap = resolved.hasRepo
    ? await readGitEvidenceSnapshotAsync(resolved, gitExec, acceptanceConfig)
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
        worktreeListFailed: false,
        diffStat: {
          scope: 'none', filesChanged: 0, added: 0, deleted: 0, files: [], committedFilesChanged: 0,
          committedAdded: 0, committedDeleted: 0,
        },
        landEligibility: {
          canLand: false, reasons: ['no_git_repo'], recommendedMode: 'merge', hasPreCommitMainGuard: false,
        },
        antiCheat: emptyAudit(),
      };

  const extraProbePatterns = compileAcceptanceProbePatterns(acceptanceConfig);

  const transcript = parseTranscriptEvidence(cleanCid, {
    brainDir: opts.brainDir || ANTIGRAVITY_BRAIN_DIR, worktreePath: gitSnap.worktreePath,
    repoRoot: gitSnap.repoRoot, homeDir: opts.homeDir || HOME, platform: opts.platform || process.platform,
    extraProbePatterns,
  });

  const verification = evaluateVerificationState(transcript, {
    worktreePath: gitSnap.worktreePath, dirtyFiles: gitSnap.dirtyFiles,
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
    brainDir: opts.brainDir || ANTIGRAVITY_BRAIN_DIR, freshSinceMs, probeWindows: passedProbeWindows,
  });
  const lastProbeAt = Number(verification.commandStats?.lastObservationAt || 0);
  const commandBackedAt = Math.max(lastProbeAt, scratchObs.matchedArtifactMtimeMs) || null;
  const lastObservationAt = commandBackedAt || (scratchObs.latestArtifactMtimeMs || null);
  const freshSinceDeploy =
    deployedAt > 0 ? Boolean(commandBackedAt && commandBackedAt >= deployedAt) : null;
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
    matchedArtifactsCount: scratchObs.matchedArtifactsCount, deployedAt: deployedAt || null,
    freshSinceDeploy, staleAfterEdit, status: obsStatus,
  };

  const costSnap = readCostSnapshot(cleanCid, {
    conversationsDir: opts.conversationsDir,
    parseMetricsFn: opts.parseConversationMetrics || parseConversationMetrics,
  });

  const reviewVerdict = readOpusReviewStamp(cleanCid, transcript, {
    stateDir: opts.stateDir || STATE_DIR, pluginDataDir: opts.pluginDataDir, headSha: gitSnap.headSha,
  });

  const antiCheat = gitSnap.antiCheat || emptyAudit();
  const warnings = Array.isArray(verification.warnings) ? [...verification.warnings] : [];
  for (const [condition, warning] of [
    [antiCheat.available && !antiCheat.passed, 'anti_cheat_violations'],
    [obsStatus === 'stale_pre_deploy', 'observation_stale_before_deploy'],
    [gitSnap.worktreeListFailed, 'worktree_list_failed'],
  ]) {
    if (condition && !warnings.includes(warning)) warnings.push(warning);
  }

  const compactionGen = Math.max(Number(costSnap.compactionCount || 0), Number(transcript.checkpointCount || 0));
  const cost = { available: costSnap.available, self: costSnap.self, withDescendants: costSnap.withDescendants };

  const fingerprint = computeReceiptFingerprint({
    schema: RECEIPT_SCHEMA_VERSION, cid: cleanCid, headSha: gitSnap.headSha,
    branch: gitSnap.branch, baseBranch: gitSnap.baseBranch, ahead: gitSnap.ahead,
    behind: gitSnap.behind,
    dirty: gitSnap.dirtyFiles.map((f) => `${f.status}:${f.path}:${f.added}:${f.deleted}`).sort(),
    verificationState: verification.verificationState,
    lastTestStepIndex: verification.commandStats.lastTestStepIndex,
    lastEditStepIndex: verification.commandStats.lastEditStepIndex,
    transcriptBytes: transcript.transcriptBytes, reviewStatus: reviewVerdict.status,
    antiCheatPassed: antiCheat.available ? antiCheat.passed : null, observationStatus: obsStatus,
    freshSinceDeploy, compactionGen,
  });

  const summary = {
    branch: gitSnap.branch, baseBranch: gitSnap.baseBranch, headShortSha: gitSnap.headShortSha,
    ahead: gitSnap.ahead, behind: gitSnap.behind, dirtyCount: gitSnap.dirtyCount,
    filesChanged: gitSnap.diffStat.filesChanged, added: gitSnap.diffStat.added,
    deleted: gitSnap.diffStat.deleted,
    verificationState: verification.verificationState,
    editedAfterLastTest: verification.editedAfterLastTest, reviewStatus: reviewVerdict.status,
    antiCheatPassed: antiCheat.available ? antiCheat.passed : null, observationStatus: obsStatus,
    freshSinceDeploy, compactionGen, totalTokens: cost.self.totalTokens,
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
    worktreeListFailed: Boolean(gitSnap.worktreeListFailed),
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

export async function handleReceiptRpc(action, payload = {}, opts = {}) {
  if (action === 'git.receipt.export') {
    const receipt = await buildEvidenceReceipt(
      {
        cid: payload?.cid || payload?.cascadeId || '', repoRoot: payload?.repoRoot || '',
        worktreePath: payload?.worktreePath || '', dirPath: payload?.dirPath || '',
        force: Boolean(payload?.force),
      },
      opts
    );
    if (!receipt.ok) return receipt;
    return { ok: true, markdown: formatReceiptMarkdown(receipt, { lang: payload?.lang || 'en' }), receipt };
  }
  if (action === 'git.receipt.land') {
    return landWorktreeFromReceipt(
      {
        repoRoot: payload?.repoRoot || '', dirPath: payload?.dirPath || '',
        worktreePath: payload?.worktreePath || '', branch: payload?.branch || '',
        mode: payload?.mode || 'merge', commitMessage: payload?.commitMessage || '',
        deleteBranch: payload?.deleteBranch !== false,
        removeWorktree: payload?.removeWorktree !== false, pushOrigin: payload?.pushOrigin === true,
        cid: payload?.cid || payload?.cascadeId || '', expectedHeadSha: payload?.expectedHeadSha || '',
        activeConversationCids: Array.isArray(payload?.activeConversationCids) ? payload.activeConversationCids : undefined,
        force: Boolean(payload?.force),
      },
      opts
    );
  }
  return { ok: false, error: `unknown_receipt_action:${action}` };
}
