/**
 * AGY Studio — Topbar Verify & Land Status Service (Acyclic Cache Layer)
 *
 * Bridges deterministic Evidence Receipt checks with cached cross-worktree Collision Radar
 * (`scanInboxGitLayerAsync`) without introducing cycles between `receipt-service.mjs`
 * and `inbox-git-scan.mjs`. Never executes shell tests synchronously.
 */
import { scanInboxGitLayerAsync } from './inbox-git-scan.mjs';
import { buildEvidenceReceipt } from './receipt-service.mjs';
import { normalizeRealPath } from '../../shared/git-paths.mjs';

export const VERIFY_LAND_CACHE_TTL_MS = 15_000;
export const VERIFY_LAND_ACTIONS = new Set(['git.landingStatus.get']);

const statusCache = new Map(); // key -> { ts, repoNorm, data }

export function resetVerifyLandCache() {
  statusCache.clear();
}

export function invalidateVerifyLandCache(repoRoot = '') {
  const norm = normalizeRealPath(repoRoot || '');
  if (!norm) {
    statusCache.clear();
    return;
  }
  for (const [k, entry] of statusCache.entries()) {
    if (entry?.repoNorm === norm) statusCache.delete(k);
  }
}

function buildCacheKey({ cid = '', repoRoot = '', dirPath = '', worktreePath = '' } = {}) {
  const r = normalizeRealPath(repoRoot || dirPath || '');
  const w = normalizeRealPath(worktreePath || '');
  const c = String(cid || '').trim();
  if (!r && !w && !c) return '';
  return `${r}::${w}::${c}`;
}

function extractWorktreeCollisions(scanRes, receipt) {
  const repoNorm = normalizeRealPath(receipt?.repoRoot || '');
  const curBranch = String(receipt?.branch || '').trim();
  const curWtNorm = normalizeRealPath(receipt?.worktreePath || '');
  const clusters = Array.isArray(scanRes?.collisions) ? scanRes.collisions : [];
  const byBranch = new Map();

  for (const col of clusters) {
    if (!col || typeof col !== 'object') continue;
    if (repoNorm && col.repoRoot && normalizeRealPath(col.repoRoot) !== repoNorm) continue;
    const branches = Array.isArray(col.collisionBranches) ? col.collisionBranches : [];
    const pairs = Array.isArray(col.collisionPairs) ? col.collisionPairs : [];
    const colWtNorm = normalizeRealPath(col.worktreePath || '');
    const involvesBranch = Boolean(curBranch && branches.includes(curBranch));
    const involvesWt = Boolean(curWtNorm && colWtNorm && curWtNorm === colWtNorm);
    if (!involvesBranch && !involvesWt) continue;

    const files = Array.isArray(col.collisionFiles) ? col.collisionFiles.slice(0, 24) : [];
    const otherBranches = new Set();
    let hasMergeConflict = col.collisionMode === 'merge_conflict' || col.collisionMode === 'mixed';
    for (const p of pairs) {
      if (!p || !Array.isArray(p.branches) || !curBranch || !p.branches.includes(curBranch)) continue;
      if (p.hasMergeConflict) hasMergeConflict = true;
      for (const b of p.branches) {
        if (b && b !== curBranch) otherBranches.add(b);
      }
    }
    if (otherBranches.size === 0) {
      for (const b of branches) {
        if (b && b !== curBranch) otherBranches.add(b);
      }
    }

    for (const otherBranch of otherBranches) {
      const existing = byBranch.get(otherBranch);
      if (existing) {
        const mergedFiles = Array.from(new Set([...existing.files, ...files])).slice(0, 24);
        existing.files = mergedFiles;
        existing.hasMergeConflict = existing.hasMergeConflict || hasMergeConflict;
      } else {
        byBranch.set(otherBranch, {
          otherBranch,
          worktreePath: col.worktreePath || '',
          files,
          hasMergeConflict,
        });
      }
    }
  }

  return Array.from(byBranch.values());
}

/**
 * Computes cached Topbar Verify & Land summary + cross-worktree Collision Radar.
 */
export async function getTopbarVerifyLandStatus(payload = {}, opts = {}) {
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const force = Boolean(payload?.force);
  const key = buildCacheKey(payload);
  if (!force && key && statusCache.has(key)) {
    const cached = statusCache.get(key);
    if (now - cached.ts < VERIFY_LAND_CACHE_TTL_MS) {
      return { ...cached.data, fromCache: true };
    }
  }

  const receipt = await buildEvidenceReceipt(
    {
      cid: payload?.cid || payload?.cascadeId || '',
      repoRoot: payload?.repoRoot || '',
      worktreePath: payload?.worktreePath || '',
      dirPath: payload?.dirPath || '',
      force,
    },
    opts
  );
  if (!receipt?.ok) {
    return { ok: false, error: receipt?.error || 'receipt_failed' };
  }

  let collisions = [];
  const worktreeListFailed = Boolean(receipt.worktreeListFailed);
  let collisionScanStatus = worktreeListFailed
    ? 'failed'
    : receipt.repoRoot && receipt.isLinkedWorktree
      ? 'ok'
      : 'not_applicable';
  let collisionScanError = worktreeListFailed ? 'worktree_list_failed' : '';
  if (!worktreeListFailed && receipt.repoRoot && receipt.isLinkedWorktree) {
    try {
      const scanRes = await scanInboxGitLayerAsync({
        authorizedDirs: opts.authorizedDirs || [receipt.repoRoot],
        nativeProjectsDir: opts.nativeProjectsDir,
        convWtDir: opts.convWtDir,
        stateDir: opts.stateDir,
        brainDir: opts.brainDir,
        conversationsDir: opts.conversationsDir,
        execGit: opts.execGit,
        force,
        minForceIntervalMs: force ? 0 : undefined,
        now,
      });
      collisions = extractWorktreeCollisions(scanRes, receipt);
      if (scanRes?.scanFailed) {
        const repoNorm = normalizeRealPath(receipt.repoRoot);
        const failedRepos = Array.isArray(scanRes.failedRepos) ? scanRes.failedRepos : [];
        const matched = failedRepos.find((f) => {
          const fNorm = f?.norm || normalizeRealPath(f?.repoRoot || '');
          return Boolean(repoNorm && fNorm && fNorm === repoNorm);
        });
        if (failedRepos.length === 0 || matched) {
          collisionScanStatus = 'failed';
          collisionScanError = matched?.error || 'collision_scan_failed';
        }
      }
    } catch (err) {
      collisions = [];
      collisionScanStatus = 'failed';
      collisionScanError = String(err?.message || 'collision_scan_failed').slice(0, 120);
    }
  }

  const collisionScanFailed = collisionScanStatus === 'failed';
  const antiCheatViolations = Array.isArray(receipt.antiCheat?.violations) ? receipt.antiCheat.violations : [];
  const antiCheatPassed = receipt.antiCheat?.available ? Boolean(receipt.antiCheat.passed) : true;
  const blockReasons = Array.isArray(receipt.landEligibility?.reasons) ? [...receipt.landEligibility.reasons] : [];
  if (collisionScanFailed) {
    const scanReason = collisionScanError || 'collision_scan_failed';
    if (!blockReasons.includes(scanReason)) {
      blockReasons.push(scanReason);
    }
  }
  const reviewStatus = receipt.reviewVerdict?.status || 'none';
  const reviewVerdict = receipt.reviewVerdict?.verdict || '';
  const reviewSummary = receipt.reviewVerdict?.summary || '';
  const reviewFindings = Array.isArray(receipt.reviewVerdict?.findings) ? receipt.reviewVerdict.findings : [];
  const reviewStaleAfterEdit = Boolean(receipt.reviewVerdict?.staleAfterEdit);
  const reviewRunning = Boolean(receipt.reviewVerdict?.running);
  const filesChanged = Number(receipt.diffStat?.filesChanged || 0);
  const dirtyCount = Number(receipt.dirtyCount || 0);
  const reviewReady = Boolean(
    receipt.verificationState === 'passed' &&
    (filesChanged > 0 || dirtyCount > 0) &&
    !(reviewStatus === 'approved' && !reviewStaleAfterEdit)
  );
  const out = {
    ok: true,
    cid: receipt.cid || '',
    isLinkedWorktree: Boolean(receipt.isLinkedWorktree),
    repoRoot: receipt.repoRoot || '',
    worktreePath: receipt.worktreePath || '',
    branch: receipt.branch || '',
    baseBranch: receipt.baseBranch || '',
    headSha: receipt.headSha || '',
    headShortSha: receipt.headShortSha || '',
    dirtyCount,
    ahead: Number(receipt.ahead || 0),
    behind: Number(receipt.behind || 0),
    filesChanged,
    added: Number(receipt.diffStat?.added || 0),
    deleted: Number(receipt.diffStat?.deleted || 0),
    verificationState: receipt.verificationState || 'no_tests',
    editedAfterLastTest: Boolean(receipt.editedAfterLastTest),
    lastTestCommand: receipt.commandStats?.lastTestCommand || '',
    antiCheatAvailable: Boolean(receipt.antiCheat?.available),
    antiCheatPassed,
    antiCheatViolations,
    reviewStatus,
    reviewVerdict,
    reviewSummary,
    reviewFindings,
    reviewStaleAfterEdit,
    reviewRunning,
    reviewReady,
    canLand: Boolean(receipt.landEligibility?.canLand) && !collisionScanFailed,
    recommendedMode: receipt.landEligibility?.recommendedMode === 'squash' ? 'squash' : 'merge',
    blockReasons,
    collisions,
    collisionScanStatus,
    collisionScanFailed,
    ...(collisionScanError ? { collisionScanError } : {}),
    updatedAt: Number(receipt.generatedAt || now),
    fromCache: false,
  };

  if (key) {
    if (collisionScanFailed) {
      statusCache.delete(key);
    } else {
      statusCache.set(key, {
        ts: now,
        repoNorm: normalizeRealPath(receipt.repoRoot || receipt.worktreePath || ''),
        data: out,
      });
      if (statusCache.size > 48) {
        const oldest = statusCache.keys().next().value;
        if (oldest !== undefined) statusCache.delete(oldest);
      }
    }
  }
  return out;
}

export async function handleVerifyLandRpc(action, payload = {}, opts = {}) {
  if (action === 'git.landingStatus.get') {
    return getTopbarVerifyLandStatus(payload, opts);
  }
  return { ok: false, error: `unknown_verify_land_action:${action}` };
}
