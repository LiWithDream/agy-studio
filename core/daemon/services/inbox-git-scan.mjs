/**
 * AGY Studio v2.0 — Daemon-Wide Cached Git Scan Layer for Decision Inbox
 *
 * Responsibilities:
 * - Bounded concurrency (`MAX_GIT_CONCURRENCY = 4`) read-only Git execution (`--no-optional-locks`
 *   + `GIT_OPTIONAL_LOCKS=0`) so inbox polling never competes for `.git/index.lock`.
 * - Daemon-wide 20s TTL cache + shared in-flight coalescing keyed by authorized repo set and
 *   fast stat-based worktree HEAD/index signatures (invalidated immediately on land/dismiss).
 * - Multi-worktree file collision detection (diverging committed diffs + live dirty files).
 * - Landable worktree queue enriched with deterministic `buildEvidenceReceipt()` summaries.
 * - Primary-checkout `.agents/locks.json` reader & waiting-step lock verifier (anti-spoofing).
 */
import { sha1Short as hashPrefix } from '../../shared/cid.mjs';
import {
  SHA40_RE, collectBoundCidsForWorktree, computeRepoFastSignature, createConcurrencyLimiter,
  execGitStrict, readAuthorizedProjectCatalog, readGitRef, readGitStatus, resolveCommonGitDir,
} from '../stores/git-service.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { NATIVE_PROJECTS_DIR, readJsonOrFallback } from '../env.mjs';
import {
  CONV_WORKTREES_DIR, listRepoWorktreesAsync, loadConversationWorktreeMap,
  normalizeRealPath,
} from '../worktrees.mjs';
import {
  getProtectedBranchesForRepo, getRealPathPreserveCase, CASE_INSENSITIVE_FS,
} from '../../shared/git-paths.mjs';
import { INBOX_SCHEMA_VERSION, VALID_COLLISION_MODES, formatCollisionBranchesSummary } from './inbox-format.mjs';
import { buildEvidenceReceipt } from './receipt-service.mjs';
import { redactCommandText } from './receipt-transcript.mjs';
import { sanitizeInline } from '../../shared/sanitize.mjs';

export const GIT_SCAN_TTL_MS = 20_000;
export const CLEAN_SIGNATURE_TTL_MS = 60_000;
export const GIT_SCAN_FAILED_BACKOFF_MS = 15_000;
export const MIN_FORCE_SCAN_INTERVAL_MS = 5_000;
export const MAX_GIT_CONCURRENCY = 4;
export const MAX_SCAN_REPOS = 12;
export const MAX_WORKTREES_PER_REPO = 8;
export const MAX_LANDABLE_RECEIPTS = 12;
const gitScanCache = new Map(); // cacheKey -> { ts, signature, data, isFailedCache?, execGitRef? }
const gitScanInFlight = new Map(); // inFlightKey -> Promise

export function resetInboxGitCache() {
  gitScanCache.clear();
  gitScanInFlight.clear();
}

export function invalidateInboxGitCache(repoRoot = '') {
  if (!repoRoot) {
    gitScanCache.clear();
    return;
  }
  const norm = normalizeRealPath(repoRoot);
  if (!norm) {
    gitScanCache.clear();
    return;
  }
  for (const key of Array.from(gitScanCache.keys())) {
    if (key.includes(norm)) gitScanCache.delete(key);
  }
}

export { createConcurrencyLimiter, readAuthorizedProjectCatalog };
export const sha1Short = (text, len = 16) => hashPrefix(text, len);

const defaultGitLimiter = createConcurrencyLimiter(MAX_GIT_CONCURRENCY);

export function formatDeliverableBrief(rawText, maxLen = 140) {
  if (typeof rawText !== 'string' || maxLen <= 0) return '';
  const prose = rawText.slice(0, 8192)
    .replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, ' ')
    .split(/^[ \t]*#{1,6}[ \t]*(?:凭据|evidence\b)/im, 1)[0]
    .replace(/`+[^`\n]*(?:`+|$)/gm, ' ')
    .replace(/\[([^\]\n]+)\]\([^)\n]*\)/g, '$1')
    .replace(/(?:file:\/\/|https?:\/\/|[a-z]:[\\/]|~?\/(?:Users|home|private|var|tmp|opt)\/|(?:^|[\s(])\/)[^\s，。；！？)）]*/gim, ' ')
    .replace(/\+\d+\s*\/\s*-\d+|\b\d+\s+(?:ahead|files?)\b|\bno_tests\b/gi, '')
    .replace(/\(\s*\)|\*\*|^[ \t]*(?:#{1,6}|[-*>]|\d+[.)])\s+/gm, '')
    .split(/\r?\n/).map(line => line.replace(/^[\s·|]+|[\s·|]+$/g, ''))
    .filter(line => /[\p{L}\p{N}]/u.test(line)).join(' ')
    .replace(/\s+/g, ' ').replace(/ +([，。！？])/g, '$1');
  const sentences = prose.split(/(?<=[。！？])|(?<=[.!?])(?=\s)/u, 2);
  return redactCommandText(sentences.join(''), maxLen);
}

async function commitBrief(readGit, dir, unapplied, base) {
  // Restrict log to '+' commits so a newer cherry-picked subject cannot mask the actual change.
  const log = await readGit(dir, ['log', '-n', '2', '--format=%s', '--no-walk=unsorted', ...unapplied.slice(-2).reverse()]);
  const subjects = log.ok ? log.stdout.split('\n') : [];
  const subject = subjects.map(text => formatDeliverableBrief(
    text.replace(/^[a-z]+(?:\([^)]+\))?!?:\s*/i, ''), 96
  )).find(Boolean);
  return (subject ? `已完成：${subject}，` : '改动已就绪，') + '等待确认合入 ' + sanitizeInline(base, 30);
}

function statMtimeMs(filePath) {
  try {
    const st = fs.statSync(filePath, { throwIfNoEntry: false });
    if (st && Number.isFinite(st.mtimeMs) && st.mtimeMs > 0) return Math.floor(st.mtimeMs);
  } catch {}
  return 0;
}

function parseNullPaths(stdout) {
  if (!stdout) return [];
  return String(stdout)
    .split('\0')
    .map((p) => p.trim().replace(/\\/g, '/').replace(/^\.\//, ''))
    .filter(Boolean);
}

const ZERO_SHA40 = '0'.repeat(40);

export function parseDiffRawZ(stdout) {
  const map = new Map();
  if (!stdout) return map;
  const tokens = String(stdout).split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok || !tok.startsWith(':')) continue;
    const fields = tok.slice(1).trim().split(/\s+/);
    if (fields.length < 5) continue;
    const newSha = String(fields[3] || '').trim().toLowerCase();
    const statusRaw = String(fields[4] || '').trim().toUpperCase();
    const status = statusRaw[0] || 'M';
    if (status === 'R' || status === 'C') {
      const srcPath = String(tokens[i + 1] || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
      const dstPath = String(tokens[i + 2] || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
      i += 2;
      if (status === 'R' && srcPath) {
        map.set(srcPath, { status: 'D', newSha: ZERO_SHA40 });
      }
      if (dstPath) {
        map.set(dstPath, { status, newSha });
      }
    } else {
      const filePath = String(tokens[i + 1] || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
      i += 1;
      if (filePath) {
        map.set(filePath, { status, newSha });
      }
    }
  }
  return map;
}

export function parseMergeTreeConflictPaths(stdout) {
  const tokens = String(stdout || '').split('\0');
  if (tokens.length === 0 || !SHA40_RE.test(tokens[0].trim())) return null;
  const out = [];
  const seen = new Set();
  for (let i = 1; i < tokens.length; i += 1) {
    const raw = tokens[i];
    if (raw === '') break;
    const filePath = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (filePath && !seen.has(filePath)) {
      seen.add(filePath);
      out.push(filePath);
    }
  }
  return out;
}

function buildCollisionClusters(rawPairs, valid, { mainReal, repoEntry, now }) {
  if (!Array.isArray(rawPairs) || rawPairs.length === 0) return [];

  // Disjoint-set union over worktree indices so overlapping worktrees in the same repo
  // collapse into 1 connected collision cluster instead of O(N^2) pairwise alerts.
  const parent = new Map();
  const find = (x) => {
    let cur = x;
    while (parent.get(cur) !== cur) cur = parent.get(cur);
    let walk = x;
    while (parent.get(walk) !== cur) {
      const next = parent.get(walk);
      parent.set(walk, cur);
      walk = next;
    }
    return cur;
  };
  const union = (a, b) => {
    if (!parent.has(a)) parent.set(a, a);
    if (!parent.has(b)) parent.set(b, b);
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };

  for (const p of rawPairs) {
    union(p.idxA, p.idxB);
  }

  const groups = new Map();
  for (const p of rawPairs) {
    const root = find(p.idxA);
    let grp = groups.get(root);
    if (!grp) {
      grp = { memberIndices: new Set(), pairs: [] };
      groups.set(root, grp);
    }
    grp.memberIndices.add(p.idxA);
    grp.memberIndices.add(p.idxB);
    grp.pairs.push(p);
  }

  const repoNorm = normalizeRealPath(mainReal);
  const collisions = [];

  for (const grp of groups.values()) {
    const members = Array.from(grp.memberIndices)
      .map((idx) => valid[idx])
      .filter(Boolean);
    if (members.length < 2) continue;

    const branchLabel = (m) => m.branch || path.basename(m.realPath);
    const sortedBranches = Array.from(new Set(members.map(branchLabel))).sort();

    // Rank overlapping files by how many colliding pairs/branches touch them, then alphabetically
    const fileBranches = new Map();
    let hasDirty = false;
    let hasMergeConflict = false;
    const pairSummaries = [];

    for (const p of grp.pairs) {
      if (p.hasDirtyOverlap) hasDirty = true;
      if (p.hasMergeConflict) hasMergeConflict = true;
      const bA = branchLabel(p.a);
      const bB = branchLabel(p.b);
      const sortedPairBranches = [bA, bB].sort();
      pairSummaries.push({
        branches: sortedPairBranches, fileCount: p.overlap.length, hasDirty: Boolean(p.hasDirtyOverlap),
        hasMergeConflict: Boolean(p.hasMergeConflict),
      });
      for (const f of p.overlap) {
        let set = fileBranches.get(f);
        if (!set) {
          set = new Set();
          fileBranches.set(f, set);
        }
        set.add(bA);
        set.add(bB);
      }
    }

    const sortedFiles = Array.from(fileBranches.entries())
      .sort((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0]))
      .map(([f]) => f);
    if (sortedFiles.length === 0) continue;

    pairSummaries.sort(
      (a, b) =>
        b.fileCount - a.fileCount ||
        a.branches[0].localeCompare(b.branches[0]) ||
        a.branches[1].localeCompare(b.branches[1])
    );

    // Prefer the most recently active linked worktree as primary anchor
    const linkedMembers = members
      .filter((m) => !m.isMain)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || branchLabel(a).localeCompare(branchLabel(b)));
    const primary = linkedMembers[0] || members[0];

    const boundCidSet = new Set();
    for (const m of [...linkedMembers, ...members.filter((x) => x.isMain)]) {
      for (const c of m.boundCids || []) boundCidSet.add(c);
    }
    const collisionBoundCids = Array.from(boundCidSet);

    const clusterKey = `${repoNorm}::${sortedBranches.join('<->')}`;
    const id = `swarm_alert:collision:${sha1Short(clusterKey, 16)}`;
    const fingerprint = sha1Short(`${clusterKey}::${sortedFiles.slice(0, 64).join('|')}`, 16);
    const updatedAt = Math.max(...members.map((m) => Number(m.updatedAt || 0)), 0) || now;
    const collisionMode =
      hasDirty && hasMergeConflict ? 'mixed' : hasMergeConflict ? 'merge_conflict' : 'live_dirty';

    collisions.push({
      id, fingerprint, repoRoot: mainReal, project: repoEntry.name, projectId: repoEntry.id,
      worktreePath: primary.realPath, branch: primary.branch,
      cid: primary.boundCid || collisionBoundCids[0] || '', boundCids: collisionBoundCids,
      collisionBranches: sortedBranches, collisionFiles: sortedFiles.slice(0, 64),
      collisionPairCount: grp.pairs.length, collisionPairs: pairSummaries.slice(0, 8),
      collisionMode, updatedAt,
    });
  }

  collisions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || a.id.localeCompare(b.id));
  return collisions;
}

// Resolve the active conversation at projection time, outside the shared Git cache.
export function buildCollisionItems(gitScan, convoById, activeConversationCids, now) {
  const items = [];

  for (const col of gitScan?.collisions || []) {
    const branches = Array.isArray(col.collisionBranches) ? col.collisionBranches : [];
    const shown = col.collisionFiles.slice(0, 4);
    const more = col.collisionFiles.length > 4 ? ` +${col.collisionFiles.length - 4}` : '';
    const branchesTxt = formatCollisionBranchesSummary(branches);
    const colBoundCids = Array.isArray(col.boundCids) ? col.boundCids : [];
    const activeColCid = colBoundCids.find((id) => activeConversationCids.has(id)) || '';
    const resolvedCid = activeColCid || col.cid || colBoundCids[0] || '';
    const convo = resolvedCid ? convoById.get(resolvedCid) : null;
    const titleSuffix = branches.length > 2 ? ` (${branches.length} branches)` : '';
    items.push({
      schema: INBOX_SCHEMA_VERSION,
      id: col.id,
      fingerprint: col.fingerprint,
      kind: 'swarm_alert',
      priority: 78,
      cid: resolvedCid,
      parentCid: convo?.parentConversationId || '',
      title: `${col.project || 'Repo'} · Worktree Collision${titleSuffix}`,
      project: col.project || '',
      repoRoot: col.repoRoot || '',
      worktreePath: col.worktreePath || '',
      branch: col.branch || '',
      summary: `${branchesTxt} overlap on ${shown.join(', ')}${more}`,
      receiptSummary: null,
      updatedAt: col.updatedAt || now,
      actions: [
        ...(resolvedCid ? [{ id: 'jump', label: 'Open Chat', shortcut: 'Enter' }] : []),
        { id: 'receipt', label: 'Receipt', shortcut: 'r' },
        { id: 'dismiss', label: 'Dismiss', shortcut: 'd' },
      ],
      meta: {
        alertType: 'collision',
        collisionBranches: branches.slice(0, 12),
        collisionFiles: col.collisionFiles.slice(0, 16),
        ...(Number(col.collisionPairCount) > 0 ? { collisionPairCount: Number(col.collisionPairCount) } : {}),
        ...(Array.isArray(col.collisionPairs) && col.collisionPairs.length > 0
          ? { collisionPairs: col.collisionPairs.slice(0, 8) }
          : {}),
        ...(VALID_COLLISION_MODES.has(col.collisionMode) ? { collisionMode: col.collisionMode } : {}),
        ...(col.projectId ? { projectId: col.projectId } : {}),
      },
    });
  }

  return items;
}

const MEMOIZABLE_GIT_SUBCOMMANDS = new Set([
  'status', 'rev-parse', 'merge-base', 'diff', 'rev-list',
  'show', 'config', 'cherry', 'log', 'worktree',
]);
const READ_ONLY_CONFIG_FLAGS = new Set(['--get', '--get-all', '--get-regexp', '--list', '-l']);

function parseMemoizableGitArgs(args) {
  if (!Array.isArray(args) || args.length === 0) return null;
  const normalized = [];
  let i = 0;
  let subcmd = '';
  while (i < args.length) {
    const tok = String(args[i]);
    if (tok === '--no-optional-locks') {
      i += 1;
      continue;
    }
    if (tok === '-c' && i + 1 < args.length) {
      normalized.push(tok, String(args[i + 1]));
      i += 2;
      continue;
    }
    if (tok.startsWith('-')) return null;
    subcmd = tok;
    for (let j = i; j < args.length; j += 1) normalized.push(String(args[j]));
    break;
  }
  if (!subcmd || !MEMOIZABLE_GIT_SUBCOMMANDS.has(subcmd)) return null;
  const subArgs = normalized.slice(normalized.indexOf(subcmd) + 1);
  if (subcmd === 'config' && !subArgs.some((a) => READ_ONLY_CONFIG_FLAGS.has(a))) return null;
  if (subcmd === 'worktree' && subArgs[0] !== 'list') return null;
  return normalized;
}

function createMemoizedReadOnlyExecGit(baseExecGit = execGitStrict) {
  const memo = new Map();
  return function memoizedExecGit(absDir, args, execOpts) {
    const normalized = parseMemoizableGitArgs(args);
    if (!normalized) return baseExecGit(absDir, args, execOpts);
    const normDir = normalizeRealPath(absDir) || String(absDir || '');
    const key = `${normDir}\0${normalized.join('\0')}`;
    if (memo.has(key)) return memo.get(key);
    const hasNoOptLocks = Array.isArray(args) && args.includes('--no-optional-locks');
    const callArgs = hasNoOptLocks ? args : ['--no-optional-locks', ...normalized];
    const callOpts = execOpts
      ? { optionalLocks: true, disableFsMonitor: true, ...execOpts }
      : { optionalLocks: true, disableFsMonitor: true };
    const promise = Promise.resolve(baseExecGit(absDir, callArgs, callOpts)).catch((err) => {
      memo.delete(key);
      throw err;
    });
    memo.set(key, promise);
    return promise;
  };
}

function runReadOnlyGit(absDir, args, { execGit = execGitStrict, limiter = defaultGitLimiter, timeoutMs = 2500 } = {}) {
  return limiter(() =>
    execGit(absDir, ['--no-optional-locks', ...args], {
      timeoutMs, optionalLocks: true, disableFsMonitor: true,
    })
  );
}

function resolveWorktreeActivityMeta(wtReal) {
  const wtGitDir = resolveCommonGitDir(wtReal)?.gitDir;
  const logHeadMs = wtGitDir ? statMtimeMs(path.join(wtGitDir, 'logs', 'HEAD')) : 0;
  const indexMs = wtGitDir ? statMtimeMs(path.join(wtGitDir, 'index')) : 0;
  const dirMs = statMtimeMs(wtReal);
  const recentWriteMs = Math.max(logHeadMs, indexMs);
  const updatedAt = Math.max(logHeadMs, indexMs, dirMs);
  return { updatedAt, recentWriteMs };
}

async function scanSingleRepoAsync(repoEntry, convWtMap, opts = {}) {
  const {
    execGit = execGitStrict, limiter = defaultGitLimiter, listWorktreesFn = listRepoWorktreesAsync,
    buildReceiptFn = buildEvidenceReceipt,
    receiptBudgetRef = { remaining: MAX_LANDABLE_RECEIPTS }, convWtDir = CONV_WORKTREES_DIR,
    now = Date.now(),
  } = opts;

  let scanFailed = false;
  let scanError = '';

  const listRes = await limiter(() =>
    listWorktreesFn(repoEntry.dirPath, {
      // scanInboxGitLayerAsync already gates re-scans via fast stat signature + 20s TTL,
      // so whenever scanSingleRepoAsync runs we need a fresh worktree list & HEAD SHAs.
      force: true,
      includeStats: false,
      convWtDir,
    })
  );
  if (!listRes?.ok || listRes.gitListFailed) {
    return { collisions: [], landables: [], scanFailed: true, scanError: listRes?.error || 'worktree_list_failed' };
  }
  if (!Array.isArray(listRes.worktrees) || listRes.worktrees.length === 0) {
    return { collisions: [], landables: [] };
  }

  const activeWts = listRes.worktrees.filter((w) => w && !w.bare && !w.prunable);
  const mainWt = activeWts.find((w) => w.isMain) || null;
  if (!mainWt) return { collisions: [], landables: [] };

  const mainReal = getRealPathPreserveCase(mainWt.realPath || mainWt.path || repoEntry.dirPath);
  const baseBranch = String(mainWt.branch || '').trim();
  const gitCtx = resolveCommonGitDir(mainReal);
  const protectedBranches = gitCtx?.commonDir ? getProtectedBranchesForRepo(gitCtx.commonDir) : new Set(['main', 'master']);

  const linkedWts = activeWts.filter((w) => !w.isMain).slice(0, MAX_WORKTREES_PER_REPO);
  if (linkedWts.length === 0) return { collisions: [], landables: [] };

  // Inspect dirty files for main (for main-vs-worktree collision detection) and dirty + committed diff + ahead for linked worktrees
  const inspectTargets = [
    { wt: mainWt, isMain: true, realPath: mainReal },
    ...linkedWts.map((w) => ({
      wt: w, isMain: false,
      realPath: getRealPathPreserveCase(w.realPath || w.path || ''),
    })),
  ];

  const readGit = (dir, args) => runReadOnlyGit(dir, args, { execGit, limiter });
  const inspected = await Promise.all(
    inspectTargets.map(async (target) => {
      if (!target.realPath) return null;
      const statusRes = await readGitStatus(target.realPath, readGit);
      const statusFailed = !statusRes?.ok;
      const dirtyPaths = statusRes.files.map((file) => file.path.replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean);
      const dirtySet = new Set(dirtyPaths);
      let headSha = SHA40_RE.test(String(target.wt.head || '').trim())
        ? String(target.wt.head).trim().toLowerCase()
        : '';
      let committedPaths = [];
      let ahead = 0;
      let diffFailed = false;

      if (!target.isMain && baseBranch && !target.wt.detached && target.wt.branch) {
        const jobs = [
          runReadOnlyGit(target.realPath, ['diff', '--name-only', '-z', `${baseBranch}...HEAD`], { execGit, limiter }),
          runReadOnlyGit(mainReal, ['rev-list', '--count', `refs/heads/${baseBranch}..refs/heads/${target.wt.branch}`], {
            execGit,
            limiter,
          }),
        ];
        if (!headSha) {
          jobs.push(readGitRef(target.realPath, 'HEAD', readGit));
        }
        const [diffRes, aheadRes, headRes] = await Promise.all(jobs);
        diffFailed = Boolean(diffRes && !diffRes.ok);
        if (diffRes?.ok) committedPaths = parseNullPaths(diffRes.stdout);
        if (aheadRes?.ok) {
          const parsedAhead = Number.parseInt(aheadRes.stdout.trim(), 10);
          if (Number.isFinite(parsedAhead) && parsedAhead > 0) ahead = parsedAhead;
        }
        if (headRes) headSha = headRes.toLowerCase();
      }

      const touchedSet = new Set();
      for (const p of dirtyPaths) touchedSet.add(p);
      if (!target.isMain) {
        for (const p of committedPaths) touchedSet.add(p);
      }

      const boundCids = collectBoundCidsForWorktree(target.wt, convWtMap);
      const actMeta = resolveWorktreeActivityMeta(target.realPath);

      return {
        isMain: target.isMain, wt: target.wt, realPath: target.realPath, headSha,
        branch: String(target.wt.branch || (target.wt.detached ? 'detached' : '')),
        dirtyPaths, dirtySet, dirtyCount: dirtyPaths.length, committedPaths, touchedSet,
        ahead, statusFailed, diffFailed, boundCids, boundCid: boundCids[0] || '',
        updatedAt: actMeta.updatedAt, recentWriteMs: actMeta.recentWriteMs,
      };
    })
  );

  const valid = inspected.filter(Boolean);
  const anyStatusFailed = valid.some((item) => item.statusFailed);
  const anyDiffFailed = valid.some((item) => item.diffFailed);
  if (anyStatusFailed || anyDiffFailed) {
    scanFailed = true;
    scanError = scanError || (anyStatusFailed ? 'git_status_failed' : 'git_diff_failed');
  }

  // Per-scan memoized Git topology helpers (bounded by MAX_GIT_CONCURRENCY)
  const mergeBaseMemo = new Map();
  const diffRawMemo = new Map();
  let mergeTreeSupported = true;

  const getMergeBaseAsync = async (shaA, shaB) => {
    if (!shaA || !shaB) return '';
    if (shaA === shaB) return shaA;
    const key = shaA < shaB ? `${shaA}:${shaB}` : `${shaB}:${shaA}`;
    if (mergeBaseMemo.has(key)) return mergeBaseMemo.get(key);
    const p = runReadOnlyGit(mainReal, ['merge-base', shaA, shaB], { execGit, limiter }).then((res) => {
      if (!res.ok) return '';
      const mb = res.stdout.trim().toLowerCase();
      return SHA40_RE.test(mb) ? mb : '';
    });
    mergeBaseMemo.set(key, p);
    return p;
  };

  const getDiffRawAsync = async (baseSha, headSha) => {
    if (!baseSha || !headSha || baseSha === headSha) return new Map();
    const key = `${baseSha}..${headSha}`;
    if (diffRawMemo.has(key)) return diffRawMemo.get(key);
    const p = runReadOnlyGit(mainReal, ['diff', '--raw', '--no-abbrev', '-z', key], { execGit, limiter }).then(
      (res) => (res.ok ? parseDiffRawZ(res.stdout) : null)
    );
    diffRawMemo.set(key, p);
    return p;
  };

  const verifyMergeTreeConflictsAsync = async (shaA, shaB) => {
    if (!mergeTreeSupported || !shaA || !shaB || shaA === shaB) {
      return { supported: false, conflicted: null };
    }
    const res = await runReadOnlyGit(
      mainReal,
      ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', shaA, shaB],
      { execGit, limiter, timeoutMs: 3500 }
    );
    if (res.ok) {
      const parsed = parseMergeTreeConflictPaths(res.stdout);
      if (parsed !== null) return { supported: true, conflicted: [] };
      return { supported: false, conflicted: null };
    }
    if (res.code === 1) {
      const parsed = parseMergeTreeConflictPaths(res.stdout);
      if (parsed !== null && parsed.length > 0) return { supported: true, conflicted: parsed };
      return { supported: false, conflicted: null };
    }
    // Exit 129 = unknown option (Git < 2.38): disable merge-tree for rest of this scan
    if (res.code === 129) {
      mergeTreeSupported = false;
    }
    return { supported: false, conflicted: null };
  };

  // Step 1: Collect broad candidate pairs whose touched sets intersect
  const candidatePairs = [];
  for (let i = 0; i < valid.length; i += 1) {
    const a = valid[i];
    if (a.touchedSet.size === 0) continue;
    for (let j = i + 1; j < valid.length; j += 1) {
      const b = valid[j];
      if (b.touchedSet.size === 0) continue;
      if (a.isMain && b.isMain) continue;

      const broadOverlap = [];
      for (const filePath of a.touchedSet) {
        if (b.touchedSet.has(filePath)) broadOverlap.push(filePath);
      }
      if (broadOverlap.length === 0) continue;
      candidatePairs.push({ idxA: i, idxB: j, a, b, broadOverlap });
    }
  }

  // Step 2: Refine each candidate pair using true merge-base topology, blob SHA equality,
  // and in-memory `git merge-tree --write-tree` conflict verification.
  const refinedPairs = await Promise.all(
    candidatePairs.map(async ({ idxA, idxB, a, b, broadOverlap }) => {
      const dirtyPair = (paths) => paths.length ? {
        idxA, idxB, a, b, overlap: paths.sort(), hasDirtyOverlap: true, hasMergeConflict: false,
      } : null;
      if (a.isMain || b.isMain) return dirtyPair([...broadOverlap]);

      const headA = a.headSha;
      const headB = b.headSha;
      if (headA && headA === headB) {
        // At the same commit only concurrent dirty edits can collide.
        return dirtyPair([...a.dirtySet].filter((file) => b.dirtySet.has(file)));
      }
      // Missing HEAD or unrelated histories leave only the live dirty overlap.
      const mb = headA && headB && await getMergeBaseAsync(headA, headB);
      if (!mb) return dirtyPair(broadOverlap.filter((file) => a.dirtySet.has(file) || b.dirtySet.has(file)));

      // Ancestor/stacked fast-path: if one branch is a direct ancestor of the other AND clean,
      // it has ZERO independent edits relative to its descendant -> no collision!
      if (mb === headA && a.dirtySet.size === 0) return null;
      if (mb === headB && b.dirtySet.size === 0) return null;

      const [diffMapA, diffMapB] = await Promise.all([
        mb === headA ? Promise.resolve(new Map()) : getDiffRawAsync(mb, headA),
        mb === headB ? Promise.resolve(new Map()) : getDiffRawAsync(mb, headB),
      ]);

      const independentFiles = (item, diff) => {
        const paths = new Set(item.dirtySet);
        const changed = diff ? diff.keys() : mb !== item.headSha ? item.committedPaths : [];
        for (const file of changed) paths.add(file);
        return paths;
      };
      const indepA = independentFiles(a, diffMapA);
      const indepB = independentFiles(b, diffMapB);

      const dirtyOverlap = [];
      const committedOverlap = [];
      for (const filePath of indepA) {
        if (!indepB.has(filePath)) continue;
        if (a.dirtySet.has(filePath) || b.dirtySet.has(filePath)) {
          dirtyOverlap.push(filePath);
          continue;
        }
        const recA = diffMapA?.get(filePath) || null;
        const recB = diffMapB?.get(filePath) || null;
        // Identical blob & status after fork (cherry-pick / squash-merge / mutual delete) -> zero conflict
        if (recA && recB && recA.newSha && recA.newSha === recB.newSha && recA.status === recB.status) {
          continue;
        }
        committedOverlap.push(filePath);
      }

      let verifiedCommitted = committedOverlap;
      let hasMergeConflict = false;
      if (committedOverlap.length > 0 && mb !== headA && mb !== headB) {
        const mt = await verifyMergeTreeConflictsAsync(headA, headB);
        if (mt.supported) {
          verifiedCommitted = mt.conflicted;
          hasMergeConflict = mt.conflicted.length > 0;
        } else {
          // Git < 2.38 fallback: keep merge-base + blob-SHA filtered overlaps
          hasMergeConflict = committedOverlap.length > 0;
        }
      }

      const finalSet = new Set([...dirtyOverlap, ...verifiedCommitted]);
      if (finalSet.size === 0) return null;
      const overlap = Array.from(finalSet).sort();
      return { idxA, idxB, a, b, overlap, hasDirtyOverlap: dirtyOverlap.length > 0, hasMergeConflict };
    })
  );

  // Step 3: Aggregate connected colliding worktrees into minimal per-repo cluster cards
  const collisions = buildCollisionClusters(refinedPairs.filter(Boolean), valid, {
    mainReal, repoEntry, now,
  });

  // Landable linked worktrees (clean, non-protected, ahead > 0, verified via buildEvidenceReceipt)
  const landables = [];
  const mainDirty = valid.find((v) => v.isMain)?.dirtyCount > 0;
  for (const item of valid) {
    if (item.isMain) continue;
    if (receiptBudgetRef.remaining <= 0) break;
    if (item.wt.locked || item.wt.detached || !item.branch) continue;
    if (item.wt.isProtected || protectedBranches.has(item.branch) || item.branch === baseBranch) continue;
    if (item.statusFailed || item.dirtyCount > 0 || item.ahead <= 0 || !item.committedPaths.length) continue;

    // Pre-filter already-merged/squashed worktrees BEFORE invoking buildEvidenceReceipt (12+ git spawns).
    let preChecked = false;
    let preUnapplied = [];
    if (baseBranch && SHA40_RE.test(item.headSha)) {
      const preBaseRef = 'refs/heads/' + baseBranch;
      const preCherry = await readGit(mainReal, ['cherry', preBaseRef, item.headSha]);
      if (!preCherry.ok) {
        scanFailed = true;
        scanError ||= 'git_cherry_failed';
        continue;
      }
      preUnapplied = Array.from(preCherry.stdout.matchAll(/^\+ ([a-f0-9]{40})$/gm), (match) => match[1]);
      if (!preUnapplied.length) continue;
      // A squash may have different patch IDs yet leave the two tip trees identical.
      const preDiff = await readGit(mainReal, ['diff', '--quiet', preBaseRef, item.headSha, '--']);
      if (preDiff.ok) continue;
      if (preDiff.code !== 1) {
        scanFailed = true;
        scanError ||= 'git_diff_failed';
        continue;
      }
      preChecked = true;
    }

    receiptBudgetRef.remaining -= 1;
    let receipt = null;
    try {
      receipt = await limiter(() =>
        buildReceiptFn(
          { cid: item.boundCid, repoRoot: mainReal, worktreePath: item.realPath },
          {
            allowUnregistered: opts.allowUnregistered === true, authorizedDirs: opts.authorizedDirs,
            nativeProjectsDir: opts.nativeProjectsDir || NATIVE_PROJECTS_DIR, convWtDir,
            conversationsDir: opts.conversationsDir, brainDir: opts.brainDir, stateDir: opts.stateDir,
            proposalsDir: opts.proposalsDir, pluginDataDir: opts.pluginDataDir, execGit,
            now,
          }
        )
      );
    } catch { receipt = null; }

    if (!receipt?.ok) continue;
    if (!receipt.landEligibility?.canLand) continue;
    const receiptHeadSha = String(receipt.headSha || '').toLowerCase();
    if (!SHA40_RE.test(receiptHeadSha)) continue;

    const base = receipt.baseBranch || baseBranch;
    const baseRef = 'refs/heads/' + base;
    let unapplied = preUnapplied;
    if (!preChecked || base !== baseBranch || receiptHeadSha !== item.headSha) {
      const cherry = await readGit(mainReal, ['cherry', baseRef, receipt.headSha]);
      if (!cherry.ok) {
        scanFailed = true;
        scanError ||= 'git_cherry_failed';
        continue;
      }
      unapplied = Array.from(cherry.stdout.matchAll(/^\+ ([a-f0-9]{40})$/gm), (match) => match[1]);
      if (!unapplied.length) continue;
      // A squash may have different patch IDs yet leave the two tip trees identical.
      if (receipt.behind > 0) {
        const diff = await readGit(mainReal, ['diff', '--quiet', baseRef, receipt.headSha, '--']);
        if (diff.ok) continue;
        if (diff.code !== 1) {
          scanFailed = true;
          scanError ||= 'git_diff_failed';
          continue;
        }
      }
    }

    const wtNorm = normalizeRealPath(item.realPath);
    const id = `landable:${sha1Short(`${normalizeRealPath(mainReal)}::${wtNorm}`, 16)}`;
    const fingerprint = sha1Short(
      `${receipt.headSha}:${receipt.verificationState}:${receipt.reviewVerdict?.status || 'none'}`,
      16
    );
    const receiptSummary = {
      branch: String(receipt.branch || item.branch),
      baseBranch: String(receipt.baseBranch || baseBranch), headSha: String(receipt.headSha),
      headShortSha: String(receipt.headShortSha || receipt.headSha.slice(0, 7)),
      headCommitTs: Number(receipt.headCommitTs || 0), ahead: Number(receipt.ahead || item.ahead || 0),
      behind: Number(receipt.behind || 0), dirtyCount: Number(receipt.dirtyCount || 0),
      filesChanged: Number(receipt.diffStat?.filesChanged || 0),
      added: Number(receipt.diffStat?.added || 0), deleted: Number(receipt.diffStat?.deleted || 0),
      verificationState: String(receipt.verificationState || 'no_tests'),
      editedAfterLastTest: Boolean(receipt.editedAfterLastTest),
      reviewStatus: String(receipt.reviewVerdict?.status || 'none'),
      compactionGen: Number(receipt.compactionGen || 0),
      canLand: Boolean(receipt.landEligibility?.canLand && !mainDirty),
      recommendedMode: receipt.landEligibility?.recommendedMode === 'squash' ? 'squash' : 'merge',
    };

    const allBoundCids = Array.from(
      new Set([...(item.boundCids || []), ...(receipt.cid ? [String(receipt.cid)] : [])])
    );

    landables.push({
      id, fingerprint, cid: String(receipt.cid || item.boundCid || ''), boundCids: allBoundCids,
      recentWriteMs: Number(item.recentWriteMs || 0), project: repoEntry.name,
      projectId: repoEntry.id, repoRoot: mainReal, worktreePath: item.realPath,
      branch: receiptSummary.branch, receiptSummary,
      deliverableSummary: await commitBrief(readGit, mainReal, unapplied, base),
      updatedAt: Number(receipt.headCommitTs || item.updatedAt || 0),
    });
  }

  return { collisions, landables, ...(scanFailed ? { scanFailed: true, scanError } : {}) };
}

/**
 * Daemon-wide cached Git Layer scan (collisions + landable worktrees).
 * Keyed by authorized repo set + stat-based worktree HEAD/index signature, TTL = 20s,
 * with shared in-flight coalescing across Desktop & Remote callers.
 */
export async function scanInboxGitLayerAsync(opts = {}) {
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const force = Boolean(opts.force);
  const hasExplicitTtl = opts.gitCacheTtlMs !== undefined && Number(opts.gitCacheTtlMs) >= 0;
  const ttlMs = hasExplicitTtl ? Number(opts.gitCacheTtlMs) : GIT_SCAN_TTL_MS;
  const failedBackoffMs = hasExplicitTtl
    ? Math.min(ttlMs, GIT_SCAN_FAILED_BACKOFF_MS)
    : GIT_SCAN_FAILED_BACKOFF_MS;
  const minForceIntervalMs =
    Number(opts.minForceIntervalMs) >= 0 ? Number(opts.minForceIntervalMs) : MIN_FORCE_SCAN_INTERVAL_MS;
  const nativeProjectsDir = opts.nativeProjectsDir || NATIVE_PROJECTS_DIR;
  const convWtDir = opts.convWtDir || CONV_WORKTREES_DIR;
  const catalog = opts.projectCatalog || readAuthorizedProjectCatalog({ authorizedDirs: opts.authorizedDirs, nativeProjectsDir });

  const targetRepos = catalog.list.slice(0, MAX_SCAN_REPOS);
  if (targetRepos.length === 0) {
    return { collisions: [], landables: [], scannedAt: now, fromCache: false, scanFailed: false };
  }

  const repoKey = targetRepos.map((r) => r.norm).sort().join('\n');
  const signature = targetRepos.map((r) => computeRepoFastSignature(r.dirPath)).join('||');
  const cacheKey = `${repoKey}::${convWtDir}`;
  const inFlightKey = `${cacheKey}::${signature}`;
  const execGitRef = opts.execGit && opts.execGit !== execGitStrict ? opts.execGit : null;

  const cached = gitScanCache.get(cacheKey);
  if (cached && cached.signature === signature) {
    const ageMs = now - cached.ts;
    if (cached.isFailedCache) {
      if (cached.execGitRef === execGitRef) {
        if (opts.fastOnly === true && failedBackoffMs > 0 && ageMs < failedBackoffMs) {
          return { ...cached.data, fromCache: true };
        }
        if (!force && failedBackoffMs > 0 && ageMs < failedBackoffMs) {
          return { ...cached.data, fromCache: true };
        }
        if (force && minForceIntervalMs > 0 && ageMs < minForceIntervalMs) {
          return { ...cached.data, fromCache: true };
        }
      }
    } else {
      if (opts.fastOnly === true) return { ...cached.data, fromCache: true };
      const effectiveTtlMs = hasExplicitTtl ? ttlMs : CLEAN_SIGNATURE_TTL_MS;
      if (!force && effectiveTtlMs > 0 && ageMs < effectiveTtlMs) {
        return { ...cached.data, fromCache: true };
      }
      if (force && minForceIntervalMs > 0 && ageMs < minForceIntervalMs) {
        return { ...cached.data, fromCache: true };
      }
    }
  }

  if (gitScanInFlight.has(inFlightKey)) return gitScanInFlight.get(inFlightKey);

  const convWtMap = loadConversationWorktreeMap({ convWtDir });
  const limiter = opts.limiter || defaultGitLimiter;
  const receiptBudgetRef = { remaining: MAX_LANDABLE_RECEIPTS };
  const memoExecGit = createMemoizedReadOnlyExecGit(opts.execGit || execGitStrict);

  const task = (async () => {
    const collisions = [];
    const landables = [];
    const failedRepos = [];
    const settled = await Promise.allSettled(
      targetRepos.map((repoEntry) =>
        scanSingleRepoAsync(repoEntry, convWtMap, {
          ...opts, execGit: memoExecGit, limiter, receiptBudgetRef, convWtDir, now,
        })
      )
    );
    for (let i = 0; i < settled.length; i += 1) {
      const r = settled[i];
      if (r.status === 'rejected') {
        const error = String(r.reason?.message || r.reason || 'repo_scan_rejected').slice(0, 120);
        failedRepos.push({
          repoRoot: targetRepos[i]?.dirPath || '', norm: targetRepos[i]?.norm || '',
          error,
        });
        continue;
      }
      if (!r.value) continue;
      if (r.value.scanFailed === true) {
        const error = String(r.value.scanError || 'repo_scan_failed').slice(0, 120);
        failedRepos.push({
          repoRoot: targetRepos[i]?.dirPath || '', norm: targetRepos[i]?.norm || '',
          error,
        });
      }
      if (Array.isArray(r.value.collisions)) collisions.push(...r.value.collisions);
      if (Array.isArray(r.value.landables)) landables.push(...r.value.landables);
    }
    const result = {
      collisions, landables, scannedAt: now, fromCache: false, scanFailed: failedRepos.length > 0,
      ...(failedRepos.length > 0 ? { failedRepos } : {}),
    };
    gitScanCache.set(cacheKey, {
      ts: now, signature, data: result, isFailedCache: failedRepos.length > 0, execGitRef,
    });
    if (gitScanCache.size > 16) {
      const oldest = gitScanCache.keys().next().value;
      if (oldest !== undefined) gitScanCache.delete(oldest);
    }
    return result;
  })().finally(() => {
    gitScanInFlight.delete(inFlightKey);
  });

  gitScanInFlight.set(inFlightKey, task);
  return task;
}

/* ---- Primary-Checkout `.agents/locks.json` Reader & Waiting-Step Verifier (P1-2) ---- */

function isSafeBoundedRegex(pattern) {
  if (typeof pattern !== 'string' || !pattern || pattern.length > 384) return false;
  if (/\([^)]*[+*][^)]*\)[+*?]/.test(pattern)) return false;
  return true;
}

export function loadPrimaryRepoLocks(repoRoot) {
  if (!repoRoot || typeof repoRoot !== 'string') return null;
  const mainRoot = resolveCommonGitDir(repoRoot)?.mainRoot || getRealPathPreserveCase(repoRoot);
  if (!mainRoot) return null;
  const locksFile = path.join(mainRoot, '.agents', 'locks.json');
  const raw = readJsonOrFallback(locksFile, null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const lockedFiles = [
    ...(Array.isArray(raw.lockedFiles) ? raw.lockedFiles : []),
    ...(Array.isArray(raw.locked_files) ? raw.locked_files : []),
  ];
  const paramLocks = [
    ...(Array.isArray(raw.paramLocks) ? raw.paramLocks : []),
    ...(Array.isArray(raw.param_locks) ? raw.param_locks : []),
  ];
  const rawBanned = [
    ...(Array.isArray(raw.bannedPatterns) ? raw.bannedPatterns : []),
    ...(Array.isArray(raw.tombstone_rules) ? raw.tombstone_rules : []),
  ];
  const bannedPatterns = rawBanned.map((b) => {
    const scope = typeof b?.scope === 'string' ? b.scope.trim() : '';
    const defaultApplies = scope && /sanitization/i.test(scope) ? ['file'] : ['shell'];
    const appliesTo = Array.isArray(b?.appliesTo)
      ? b.appliesTo.map((x) => String(x || '').toLowerCase())
      : Array.isArray(b?.applies_to)
        ? b.applies_to.map((x) => String(x || '').toLowerCase())
        : defaultApplies;
    return {
      id: String(b?.id || ''), appliesTo, pattern: String(b?.pattern || ''), flags: String(b?.flags || ''),
      quote: String(b?.quote || b?.message || ''), source: String(b?.source || b?.provenance || ''),
    };
  });

  return { mainRoot, locksFile, lockedFiles, paramLocks, bannedPatterns };
}

function normalizeRelCompare(rawTarget, roots) {
  const s = String(rawTarget || '').trim();
  if (!s) return [];
  const normList = new Set();
  const slash = s.replace(/\\/g, '/').replace(/^\/+/, '');
  normList.add(CASE_INSENSITIVE_FS ? slash.toLowerCase() : slash);

  if (path.isAbsolute(s)) {
    for (const root of roots) {
      if (!root) continue;
      const rel = path.relative(root, s).replace(/\\/g, '/');
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        normList.add(CASE_INSENSITIVE_FS ? rel.toLowerCase() : rel);
      }
    }
  }
  return Array.from(normList);
}

/**
 * Verifies whether a waiting step genuinely matches a rule in the primary repo's `.agents/locks.json`.
 * Never trusts untrusted text markers like `[AGY Studio Lock Guard]` without verifying against `locks.json`.
 */
export function verifyWaitingStepAgainstLocks(step, repoRoot, { worktreePath = '' } = {}) {
  if (!step || typeof step !== 'object' || !repoRoot) return { matched: false };
  const loaded = loadPrimaryRepoLocks(repoRoot);
  if (!loaded) return { matched: false };

  const toolName = String(step.toolName || '').trim().toLowerCase();
  const commandLine = String(step.commandLine || '');
  const actionText = String(step.action || '');
  const roots = [loaded.mainRoot, repoRoot, worktreePath].filter(Boolean);

  // 1. Locked files check (against explicit file path / action / command target)
  const fileCandidates = [];
  if (typeof step.targetPath === 'string' && step.targetPath.trim()) fileCandidates.push(step.targetPath.trim());
  const quotedPaths = `${actionText} ${commandLine}`.match(/['"`]?([A-Za-z0-9._/@\\-]+\.[A-Za-z0-9]{1,12})['"`]?/g) || [];
  for (const raw of quotedPaths.slice(0, 12)) {
    fileCandidates.push(raw.replace(/^['"`]|['"`]$/g, ''));
  }

  for (const entry of loaded.lockedFiles) {
    const lockRelRaw = typeof entry?.path === 'string' ? entry.path.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') : '';
    if (!lockRelRaw) continue;
    const cmpLock = CASE_INSENSITIVE_FS ? lockRelRaw.toLowerCase() : lockRelRaw;
    for (const cand of fileCandidates) {
      for (const rel of normalizeRelCompare(cand, roots)) {
        if (rel === cmpLock || rel.startsWith(`${cmpLock}/`) || rel.endsWith(`/${cmpLock}`)) {
          return {
            matched: true, lockType: 'locked_file', label: lockRelRaw,
            quote: sanitizeInline(entry.quote || `Locked file '${lockRelRaw}'`, 180),
            source: sanitizeInline(entry.source || '.agents/locks.json', 48),
          };
        }
      }
    }
  }

  // 2. Parameter locks & shell tombstone patterns (on commandLine)
  if (commandLine) {
    for (const p of loaded.paramLocks) {
      const key = typeof p?.key === 'string' ? p.key.trim() : '';
      const expected = p?.expected !== undefined && p?.expected !== null ? String(p.expected).trim() : '';
      if (!key || !expected || !/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(key)) continue;
      const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const kebab = key.toLowerCase().replace(/_/g, '-').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const envAssignRe = new RegExp(`(?:^|[\\s;"'&|])${escapedKey}=([^\\s;"'&|]+)`, 'g');
      const flagAssignRe = new RegExp(`(?:^|[\\s;"'])--${kebab}(?:=|\\s+)([^\\s;"'&|]+)`, 'gi');
      for (const re of [envAssignRe, flagAssignRe]) {
        let m = null;
        while ((m = re.exec(commandLine)) !== null) {
          const actual = String(m[1] || '').replace(/^['"]|['"]$/g, '').trim();
          if (actual && actual !== expected) {
            return {
              matched: true, lockType: 'param_lock', label: `${key}=${actual} (locked: ${expected})`,
              quote: sanitizeInline(p.quote || `${key} is locked to ${expected}`, 180),
              source: sanitizeInline(p.source || '.agents/locks.json', 48),
            };
          }
        }
      }
    }

    for (const b of loaded.bannedPatterns) {
      if (!b.appliesTo.includes('shell') || !isSafeBoundedRegex(b.pattern)) continue;
      try {
        const re = new RegExp(b.pattern, b.flags && /^[im]{0,2}$/.test(b.flags) ? b.flags : '');
        if (re.test(commandLine)) {
          return {
            matched: true, lockType: 'banned_pattern', label: sanitizeInline(b.id || b.pattern, 64),
            quote: sanitizeInline(b.quote || 'Matches locked dead-end pattern', 180),
            source: sanitizeInline(b.source || '.agents/locks.json', 48),
          };
        }
      } catch {}
    }
  }

  // 3. File-scoped bannedPatterns (only if tool is file edit & action explicitly references rule id present in locks.json)
  if (/edit|write|replace/.test(toolName) && actionText) {
    for (const b of loaded.bannedPatterns) {
      if (!b.appliesTo.includes('file') || !b.id) continue;
      if (actionText.includes(`'${b.id}'`) || actionText.includes(`"${b.id}"`)) {
        return {
          matched: true, lockType: 'file_guard', label: sanitizeInline(b.id, 64),
          quote: sanitizeInline(b.quote || 'Matches locked file guard rule', 180),
          source: sanitizeInline(b.source || '.agents/locks.json', 48),
        };
      }
    }
  }

  return { matched: false };
}
