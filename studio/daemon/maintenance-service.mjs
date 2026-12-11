/**
 * AGY Studio — Zero-LLM Workspace Hygiene & Maintenance Service (`studio/daemon/maintenance-service.mjs`)
 *
 * Pure acyclic L2 service (I8 hermetic DI, I10 subagent exclusion, I12 zero CoT).
 * - Canonicalizes repo identity via `git-common-dir` so sibling worktrees map cleanly to primary checkouts.
 * - Real-time deterministic `ruleHealth` cache keyed by HEAD + rule doc mtime/size + learn-state mtime.
 * - Zero network calls (`gh`) in default daily ticks unless `includeRemotePrs: true`.
 * - Tightened 72h merged-chat idle gate + dirty-worktree exclusion + squash-merge (`git cherry`) orphan detection.
 * - Server-side TOCTOU re-verified mutations: reversible archive/unarchive (24h receipts) & branch-preserving worktree removal.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  ANTIGRAVITY_BRAIN_DIR, HOME, NATIVE_PROJECTS_DIR, PROJECTS_REGISTRY_FILE, STATE_DIR, readJsonOrFallback, writeAtomicUtf8,
} from '../../core/daemon/env.mjs';
import { execGitAsync } from '../../core/daemon/git-exec.mjs';
import { resolveLocalProjectDir } from '../../core/daemon/projects.mjs';
import { resolveCanonicalRpcAction } from '../shared/rpc-contract.mjs';
import { readConversationListFromDisk } from '../../core/daemon/remote/disk-fallback.mjs';
import {
  CONV_WORKTREES_DIR, SAFE_CID_RE, extractNativeProjectFolderUris,
  invalidateWorktreeListCache, loadConversationWorktreeMap, normalizeRealPath, pruneWorktreeBindingsAsync,
} from '../../core/daemon/worktrees.mjs';
import { listRepoWorktreesPorcelainAsync, removeRepoWorktreeCore } from '../../core/shared/git-paths.mjs';
import { transcriptPaths } from '../../core/shared/transcript.mjs';
import { DEFAULT_STUDIO_PREFS, sanitizeStudioPrefs } from '../shared/prefs-schema.mjs';
import { readAuthorizedProjectCatalog } from './inbox-git-scan.mjs';
import { deriveLearnProjectKey, loadLearnProjectState } from './learn-pack-service.mjs';
import {
  adaptRawRotFindings, appendArchiveReceipt, buildProtectedBranchSet, chatFingerprint, clearArchiveReceipts,
  computeMaintenanceCatalogSig, computeRuleHealthCacheSig, countUnreleasedChangelogBullets, extractSnapshotOrphans, extractSnapshotRuleHealth,
  extractSnapshotStaleChats, getCachedMaintenanceCatalog, getCachedRuleHealth, getLatestUndoReceipt, indexConversationsByCid,
  invalidateMaintenanceCatalogCache, isArchivedConversation, isPinnedOrStarredConversation, isRunningConversation, loadArchiveReceipts,
  loadMaintenanceDismissals, mergeRuleHealthIntoLearnRadar, normalizeRuleRotFindings, parsePorcelainIgnoredStatus,
  parseTimestampMs, removeIdsFromArchiveReceipts, resolveCanonicalRepoRoot, saveMaintenanceDismissal,
  setCachedMaintenanceCatalog, setCachedRuleHealth, toLegacyRotFindings, worktreeFingerprint,
} from './maintenance-hygiene.mjs';
import { isSubagentConversationFromDb } from './opus-gate-service.mjs';
import { sanitizeInline } from './receipt-transcript.mjs';

export { invalidateMaintenanceCatalogCache, invalidateRuleHealthCache, parsePorcelainIgnoredStatus, resolveCanonicalRepoRoot } from './maintenance-hygiene.mjs';

export const SCHEMA_VERSION = 2;
export const DAILY_CADENCE_MS = 24 * 60 * 60 * 1000;
export const MERGED_CHAT_IDLE_MS = 72 * 60 * 60 * 1000;
export const WEEKLY_CADENCE_MS = 7 * 24 * 60 * 60 * 1000;
export const STALE_CHAT_AGE_MS = 14 * 24 * 60 * 60 * 1000;
export const MAX_STALE_CHATS = 25;

export const MAINTENANCE_RPC_ACTIONS = new Set([
  'getMaintenanceDigest',
  'refreshMaintenanceDigest',
  'snoozeMaintenanceDigest',
  'archiveStaleConversations',
  'unarchiveConversations',
  'removeOrphanWorktree',
  'dismissMaintenanceItem',
  'recordMaintenanceArchiveReceipt',
]);

const VALID_LOOPBACK_HOST_RE = /^127\.0\.0\.1:\d+$|^localhost:\d+$/i;
const DISABLED_RECHECK_MS = 60_000;
const CADENCE_CACHE_MAX = 32;
const inFlightTicks = new Map();
const cadenceCache = new Map();

function setCadenceCacheEntry(stateDir, entry) {
  const key = path.resolve(String(stateDir || ''));
  if (!key) return;
  if (cadenceCache.has(key)) cadenceCache.delete(key);
  if (cadenceCache.size >= CADENCE_CACHE_MAX) {
    const oldest = cadenceCache.keys().next().value;
    if (oldest !== undefined) cadenceCache.delete(oldest);
  }
  cadenceCache.set(key, entry);
}

export function invalidateMaintenanceSchedule(stateDir = '') {
  invalidateMaintenanceCatalogCache();
  if (!stateDir) {
    cadenceCache.clear();
    return;
  }
  cadenceCache.delete(path.resolve(String(stateDir)));
}

function resolveNow(opts = {}) {
  const n = Number(typeof opts.now === 'function' ? opts.now() : opts.now);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : Date.now();
}

function safeExists(fsImpl, p) {
  if (!p) return false;
  try { return Boolean(fsImpl.existsSync(p)); } catch { return false; }
}

function resolveCanon(dirPath, fsImpl = fs) {
  const raw = String(dirPath || '').trim();
  if (!raw) return { canonicalRoot: '', normKey: '', isLinkedWorktree: false };
  const c = resolveCanonicalRepoRoot(raw, { fsImpl });
  const canonicalRoot = c.canonicalRoot || raw;
  return { canonicalRoot, normKey: c.normKey || normalizeRealPath(canonicalRoot), isLinkedWorktree: Boolean(c.isLinkedWorktree) };
}

function resolvePaths(opts = {}) {
  const defaultAgDir = path.join(HOME, '.gemini', 'antigravity');
  const defaultStateDir = path.resolve(path.join(defaultAgDir, 'anti-claude'));
  const stateDir = path.resolve(opts.stateDir || process.env.ANTI_CLAUDE_STATE_DIR || STATE_DIR);
  const isCustomStateDir = path.resolve(stateDir) !== defaultStateDir;
  const antigravityDir = path.resolve(
    opts.antigravityDir || process.env.ANTI_CLAUDE_ANTIGRAVITY_DIR ||
      (opts.conversationsDir ? path.dirname(opts.conversationsDir)
        : opts.brainDir ? path.dirname(opts.brainDir)
        : isCustomStateDir ? path.dirname(stateDir) : defaultAgDir)
  );
  const brainDir = path.resolve(
    opts.brainDir || process.env.ANTI_CLAUDE_BRAIN_DIR ||
      (isCustomStateDir || opts.antigravityDir ? path.join(antigravityDir, 'brain') : ANTIGRAVITY_BRAIN_DIR)
  );
  const conversationsDir = path.resolve(opts.conversationsDir || process.env.ANTI_CLAUDE_CONVERSATIONS_DIR || path.join(antigravityDir, 'conversations'));
  const annotationsDir = path.resolve(opts.annotationsDir || process.env.ANTI_CLAUDE_ANNOTATIONS_DIR || path.join(antigravityDir, 'annotations'));
  const nativeProjectsDir = path.resolve(
    opts.nativeProjectsDir || process.env.ANTI_CLAUDE_NATIVE_PROJECTS_DIR || (isCustomStateDir ? path.join(stateDir, 'native-projects') : NATIVE_PROJECTS_DIR)
  );
  const convWtDir = path.resolve(opts.convWtDir || (isCustomStateDir ? path.join(stateDir, 'conv-worktrees') : CONV_WORKTREES_DIR));
  const evolutionDir = path.join(stateDir, 'evolution');
  return {
    stateDir, isCustomStateDir, antigravityDir, brainDir, conversationsDir, annotationsDir, nativeProjectsDir, convWtDir,
    agConfigPath: opts.agConfigPath || path.join(path.dirname(antigravityDir), 'config', 'config.json'),
    evolutionDir,
    snapshotFile: path.join(evolutionDir, 'maintenance-snapshot.json'),
    snoozeFile: path.join(evolutionDir, 'maintenance-snooze.json'),
    dismissalsFile: path.join(evolutionDir, 'maintenance-dismissals.json'),
    receiptsFile: path.join(evolutionDir, 'archive-receipts.json'),
    studioPrefsFile: opts.studioPrefsFile || path.join(stateDir, 'studio-prefs.json'),
  };
}

function readJsonWithFs(filePath, fallback, fsImpl = fs) {
  if (!fsImpl || fsImpl === fs) return readJsonOrFallback(filePath, fallback);
  try {
    return fsImpl.existsSync(filePath) ? JSON.parse(String(fsImpl.readFileSync(filePath, 'utf8') || '')) : fallback;
  } catch { return fallback; }
}

function statFileWithOpts(filePath, opts = {}, fsImpl = fs) {
  if (typeof opts.fsStatsFn === 'function') {
    try { return opts.fsStatsFn(filePath) || null; } catch { return null; }
  }
  try { return fsImpl.statSync(filePath, { throwIfNoEntry: false }) || null; } catch { return null; }
}

export function loadMergedStudioPrefs(opts = {}) {
  const fsImpl = opts.fsImpl || fs;
  if (opts.prefs && typeof opts.prefs === 'object') {
    return sanitizeStudioPrefs({ ...DEFAULT_STUDIO_PREFS, ...opts.prefs }, DEFAULT_STUDIO_PREFS);
  }
  const raw = readJsonWithFs(resolvePaths(opts).studioPrefsFile, null, fsImpl);
  return sanitizeStudioPrefs(raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : { ...DEFAULT_STUDIO_PREFS }, DEFAULT_STUDIO_PREFS);
}

function canonicalizeCatalog(baseCatalog, paths, fsImpl = fs) {
  const list = [];
  const byNorm = new Map();
  const byProjectId = new Map();
  const byCanonicalNorm = new Map();

  for (const entry of Array.isArray(baseCatalog?.list) ? baseCatalog.list : []) {
    if (!entry?.dirPath) continue;
    const canon = resolveCanon(entry.dirPath, fsImpl);
    const canonicalNorm = canon.normKey || entry.norm;
    if (!canonicalNorm) continue;

    let target = byCanonicalNorm.get(canonicalNorm) || null;
    if (!target) {
      let meta = entry;
      if (canon.isLinkedWorktree) {
        meta = baseCatalog.byNorm?.get(canonicalNorm)
          || readAuthorizedProjectCatalog({ authorizedDirs: [canon.canonicalRoot], nativeProjectsDir: paths.nativeProjectsDir })?.list?.[0]
          || entry;
      }
      target = {
        id: meta.id || entry.id,
        name: meta.name || path.basename(canon.canonicalRoot.replace(/\\/g, '/')) || entry.name || 'Project',
        dirPath: canon.canonicalRoot,
        canonicalRepoRoot: canon.canonicalRoot,
        norm: canonicalNorm,
      };
      byCanonicalNorm.set(canonicalNorm, target);
      list.push(target);
      byNorm.set(canonicalNorm, target);
      if (target.id && !byProjectId.has(target.id)) byProjectId.set(target.id, target);
    }
    if (entry.norm && !byNorm.has(entry.norm)) byNorm.set(entry.norm, target);
    if (entry.id && !byProjectId.has(entry.id)) byProjectId.set(entry.id, target);
  }
  return { list, byNorm, byProjectId };
}

function resolveCatalog(paths, opts = {}, fsImpl = fs) {
  const useCache = fsImpl === fs;
  let cacheKey = '';
  let cacheSig = '';
  if (useCache) {
    const registryFile = paths.isCustomStateDir ? path.join(paths.stateDir, 'projects-registry.json') : PROJECTS_REGISTRY_FILE;
    cacheKey = `${paths.isCustomStateDir ? 'custom' : 'default'}|${paths.stateDir}|${paths.nativeProjectsDir}|${Array.isArray(opts.authorizedDirs) ? opts.authorizedDirs.join(',') : '*'}`;
    cacheSig = computeMaintenanceCatalogSig({ registryFile, nativeProjectsDir: paths.nativeProjectsDir, authorizedDirs: Array.isArray(opts.authorizedDirs) ? opts.authorizedDirs : null });
    const cached = getCachedMaintenanceCatalog(cacheKey, cacheSig);
    if (cached) return cached;
  }
  let baseCatalog = null;
  if (Array.isArray(opts.authorizedDirs)) {
    baseCatalog = readAuthorizedProjectCatalog({ authorizedDirs: opts.authorizedDirs, nativeProjectsDir: paths.nativeProjectsDir });
  } else if (!paths.isCustomStateDir) {
    baseCatalog = readAuthorizedProjectCatalog({ nativeProjectsDir: paths.nativeProjectsDir });
  } else {
    // Hermetic isolation: never read host ~/.gemini/projects-registry.json when custom stateDir is set
    const dirs = [];
    const reg = readJsonWithFs(path.join(paths.stateDir, 'projects-registry.json'), null, fsImpl);
    for (const d of Array.isArray(reg?.dirs) ? reg.dirs : []) {
      const r = resolveLocalProjectDir(d);
      if (r) dirs.push(r);
    }
    try {
      if (fsImpl.existsSync(paths.nativeProjectsDir)) {
        for (const ent of fsImpl.readdirSync(paths.nativeProjectsDir, { withFileTypes: true })) {
          const name = typeof ent === 'string' ? ent : ent?.name;
          if (!name || !name.endsWith('.json')) continue;
          const rec = readJsonWithFs(path.join(paths.nativeProjectsDir, name), null, fsImpl);
          for (const uri of extractNativeProjectFolderUris(rec)) {
            const r = resolveLocalProjectDir(uri);
            if (r) dirs.push(r);
          }
        }
      }
    } catch {}
    baseCatalog = readAuthorizedProjectCatalog({ authorizedDirs: dirs, nativeProjectsDir: paths.nativeProjectsDir });
  }
  const result = canonicalizeCatalog(baseCatalog, paths, fsImpl);
  if (useCache) setCachedMaintenanceCatalog(cacheKey, cacheSig, result);
  return result;
}

function isChildOrSubagentConversation(cid, conv, paths, opts = {}) {
  if (conv?.isSubagent === true) return true;
  const rawParent = String(conv?.parentConversationId || conv?.parent_conversation_id || '').trim();
  if (rawParent && rawParent !== cid) return true;
  if (typeof opts.isSubagentFn === 'function') {
    try { if (opts.isSubagentFn(cid, { conversationsDir: paths.conversationsDir })) return true; } catch {}
  }
  return isSubagentConversationFromDb(cid, { conversationsDir: paths.conversationsDir });
}

function loadConversations(paths, opts = {}, includeSubagents = false) {
  if (Array.isArray(opts.conversations)) return opts.conversations;
  return readConversationListFromDisk({ includeSubagents, antigravityDir: paths.antigravityDir, agConfigPath: paths.agConfigPath })?.conversations || [];
}

function resolveConversationUpdatedAtMs(cid, conv, paths, opts = {}, fsImpl = fs) {
  let updatedAtMs = parseTimestampMs(conv?.updatedAtMs || conv?.updatedAt || conv?.lastModifiedTime);
  if (!updatedAtMs) {
    const logSt = statFileWithOpts(transcriptPaths(cid, { brainDir: paths.brainDir })?.full, opts, fsImpl);
    if (logSt?.mtimeMs) updatedAtMs = Math.floor(logSt.mtimeMs);
  }
  return updatedAtMs;
}

function resolveAnchorDataDirs(paths, opts = {}) {
  if (opts.anchorsDataDir) return [path.resolve(opts.anchorsDataDir)];
  const raw = [
    path.join(paths.stateDir, 'anchors-data'),
    path.join(paths.antigravityDir, 'plugin_data', 'maga-anchors'),
    path.join(paths.stateDir, 'plugin-data', 'maga-anchors'),
  ];
  return [...new Set(raw.map((d) => path.resolve(d)))];
}

function hasActiveStandingCron(cid, paths, fsImpl = fs, opts = {}) {
  const mergedKnown = {};
  const mergedKilled = {};
  let foundAny = false;
  let hasRetired = false;
  let retiredAt = 0;
  for (const dir of resolveAnchorDataDirs(paths, opts)) {
    const data = readJsonWithFs(path.join(dir, `${cid}.json`), null, fsImpl);
    if (!data || typeof data !== 'object') continue;
    foundAny = true;
    if (data.retiredParentSchedules?.toCid) {
      hasRetired = true;
      retiredAt = Math.max(retiredAt, Number(data.retiredParentSchedules.retiredAt) || 0);
    }
    if (data.knownCronTaskIds && typeof data.knownCronTaskIds === 'object') Object.assign(mergedKnown, data.knownCronTaskIds);
    if (data.killedCronTaskIds && typeof data.killedCronTaskIds === 'object') Object.assign(mergedKilled, data.killedCronTaskIds);
  }
  if (!foundAny) return false;
  for (const [taskId, meta] of Object.entries(mergedKnown)) {
    if (!meta || typeof meta !== 'object' || (meta.cron !== true && meta.daemon !== true)) continue;
    const bareId = taskId.includes('/') ? taskId.split('/').pop() : taskId;
    const scopedId = taskId.includes('/') ? taskId : `${cid}/${taskId}`;
    if (mergedKilled[taskId] || (bareId && mergedKilled[bareId]) || mergedKilled[scopedId]) continue;
    if (hasRetired) {
      const taskCreatedAt = Number(meta.createdAt || (meta.fromScan ? 0 : meta.recordedAt) || 0);
      if (retiredAt > 0 && taskCreatedAt > retiredAt + 500) return true;
      continue;
    }
    return true;
  }
  return false;
}

async function runGit(absDir, args, timeoutMs = 2000, opts = {}) {
  const fn = typeof opts.execGitImpl === 'function' ? opts.execGitImpl : execGitAsync;
  try {
    const res = await fn(absDir, args, timeoutMs);
    if (res === null || res === undefined) return null;
    if (typeof res === 'string') return res;
    if (typeof res === 'object') {
      if (res.ok === false || (typeof res.code === 'number' && res.code !== 0)) return null;
      return typeof res.stdout === 'string' ? res.stdout : '';
    }
    return String(res);
  } catch { return null; }
}

function createWorktreeCleanChecker(opts = {}, fsImpl = fs) {
  const cache = new Map();
  const inspectStatus = async (wtPath) => {
    const raw = String(wtPath || '').trim();
    if (!raw) return { ok: true, hasDirty: false, dirtyPaths: [], protectedIgnoredPaths: [], sampleIgnoredPaths: [] };
    const key = normalizeRealPath(raw);
    if (!cache.has(key)) {
      const statusOut = await runGit(raw, ['status', '--porcelain', '--ignored=matching'], 1500, opts);
      cache.set(
        key,
        statusOut === null
          ? { ok: false, hasDirty: true, dirtyPaths: [], protectedIgnoredPaths: [], sampleIgnoredPaths: [] }
          : { ok: true, ...parsePorcelainIgnoredStatus(statusOut) }
      );
    }
    return cache.get(key);
  };
  const isOrphanClean = async (wtPath) => {
    const st = await inspectStatus(wtPath);
    return st.ok && !st.hasDirty && st.protectedIgnoredPaths.length === 0;
  };
  const isBoundCleanOnDisk = async (wtPath) => {
    const raw = String(wtPath || '').trim();
    if (!raw || !safeExists(fsImpl, raw)) return true;
    const st = await inspectStatus(raw);
    return st.ok && !st.hasDirty;
  };
  return { inspectStatus, isOrphanClean, isBoundCleanOnDisk };
}

async function runGh(args, cwd, opts = {}) {
  const fn = typeof opts.execGhImpl === 'function'
    ? opts.execGhImpl
    : (ghArgs, ghOpts) => new Promise((resolve) => {
        execFile('gh', ghArgs, { cwd: ghOpts?.cwd, timeout: ghOpts?.timeout || 5000, maxBuffer: 256 * 1024, encoding: 'utf8', windowsHide: true },
          (err, stdout) => resolve({ ok: !err, code: err ? 1 : 0, stdout: String(stdout || '') }));
      });
  try {
    const res = await fn(args, { cwd, timeout: 5000 });
    if (res === null || res === undefined) return { ok: false, stdout: '' };
    if (typeof res === 'string') return { ok: true, stdout: res };
    const ok = res.ok !== undefined ? Boolean(res.ok) : res.code === 0 || res.status === 0;
    return { ok, stdout: String(res.stdout || '') };
  } catch { return { ok: false, stdout: '' }; }
}

async function readRepoGitInfoAsync(repoRoot, opts = {}) {
  const empty = {
    isGitRepo: false, defaultBranch: '', headSha: '', hasBranchList: false,
    existingBranches: new Set(), branchCommitMs: new Map(), mergedBranches: new Set(), latestTag: '', commitsSinceTag: 0,
  };
  if (!repoRoot) return empty;
  const refsOut = await runGit(repoRoot, ['for-each-ref', '--format=%(refname:short)\t%(committerdate:unix)', 'refs/heads'], 2000, opts);
  const existingBranches = new Set();
  const branchCommitMs = new Map();
  const hasBranchList = refsOut !== null;
  if (refsOut !== null) {
    for (const line of refsOut.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const tabIdx = trimmed.indexOf('\t');
      const name = (tabIdx >= 0 ? trimmed.slice(0, tabIdx) : trimmed).trim();
      if (!name) continue;
      existingBranches.add(name);
      if (tabIdx >= 0) {
        const unixSec = Number.parseInt(trimmed.slice(tabIdx + 1).trim(), 10);
        if (Number.isFinite(unixSec) && unixSec > 0) branchCommitMs.set(name, unixSec * 1000);
      }
    }
  }
  let defaultBranch = existingBranches.has('main') ? 'main' : existingBranches.has('master') ? 'master' : '';
  if (!defaultBranch && hasBranchList) {
    const symOut = await runGit(repoRoot, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], 1500, opts);
    defaultBranch = (symOut ? symOut.trim().replace(/^origin\//, '') : '') || existingBranches.values().next().value || 'main';
  }
  let mergedOut = null;
  if (defaultBranch) {
    mergedOut = await runGit(repoRoot, ['branch', '--merged', defaultBranch], 2000, opts);
  } else if (typeof opts.execGitImpl === 'function') {
    for (const cand of ['main', 'master']) {
      mergedOut = await runGit(repoRoot, ['branch', '--merged', cand], 2000, opts);
      if (mergedOut !== null) { defaultBranch = cand; break; }
    }
  }
  if (!hasBranchList && mergedOut === null) return empty;

  const mergedBranches = new Set();
  if (mergedOut !== null) {
    for (const line of mergedOut.split(/\r?\n/)) {
      const name = line.replace(/^[*+\s]+/, '').trim();
      if (name && name !== defaultBranch && !name.startsWith('(')) mergedBranches.add(name);
    }
  }
  const headOut = await runGit(repoRoot, ['rev-parse', 'HEAD'], 1500, opts);
  const headSha = headOut ? headOut.trim() : '';
  const tagOut = await runGit(repoRoot, ['describe', '--tags', '--abbrev=0'], 1500, opts);
  const latestTag = tagOut ? tagOut.trim() : '';
  let commitsSinceTag = 0;
  if (latestTag) {
    const cntOut = await runGit(repoRoot, ['rev-list', `${latestTag}..HEAD`, '--count'], 1500, opts);
    const n = Number.parseInt(String(cntOut || '').trim(), 10);
    if (Number.isFinite(n) && n >= 0) commitsSinceTag = n;
  }
  return {
    isGitRepo: true, defaultBranch: defaultBranch || 'main', headSha, hasBranchList,
    existingBranches, branchCommitMs, mergedBranches, latestTag, commitsSinceTag,
  };
}

// Intentional trade-off: `git cherry` only matches single-commit patch-ids; multi-commit squash merges
// safely fail-negative (leaving the worktree untouched) rather than risking false-positive removal.
async function isBranchSquashMergedAsync(repoRoot, defaultBranch, branch, opts = {}) {
  const base = String(defaultBranch || '').trim();
  const br = String(branch || '').trim();
  if (!repoRoot || !base || !br || base === br) return false;
  const cherryOut = await runGit(repoRoot, ['cherry', base, br], 2000, opts);
  if (cherryOut === null) return false;
  const lines = cherryOut.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.length > 0 && lines.every((l) => l.startsWith('- '));
}

function collectGuardFriction(paths, now, fsImpl = fs, opts = {}) {
  const deniesByCid = new Map();
  for (const anchorsDir of resolveAnchorDataDirs(paths, opts)) {
    try {
      if (!fsImpl.existsSync(anchorsDir)) continue;
      for (const ent of fsImpl.readdirSync(anchorsDir, { withFileTypes: true })) {
        const name = typeof ent === 'string' ? ent : ent?.name;
        if (!name || !name.endsWith('.json')) continue;
        const cnt = Number(readJsonWithFs(path.join(anchorsDir, name), null, fsImpl)?.zombieCronDenyCount);
        if (Number.isFinite(cnt) && cnt > 0) deniesByCid.set(name, Math.max(deniesByCid.get(name) || 0, Math.floor(cnt)));
      }
    } catch {}
  }
  let zombieCronDenies = 0;
  for (const cnt of deniesByCid.values()) zombieCronDenies += cnt;

  const cutoff24h = now - DAILY_CADENCE_MS;
  const fatigueDoc = readJsonWithFs(path.join(paths.stateDir, 'guard-fatigue-events.json'), null, fsImpl);
  const byRule = new Map();
  for (const ev of Array.isArray(fatigueDoc?.events) ? fatigueDoc.events : []) {
    const ts = Number(ev?.ts || 0);
    if (!Number.isFinite(ts) || ts < cutoff24h) continue;
    const ruleId = String(ev?.ruleId || 'force_ask').trim() || 'force_ask';
    const tool = String(ev?.tool || '').trim();
    const cur = byRule.get(ruleId) || { ruleId, count: 0, tool };
    cur.count += 1;
    if (tool) cur.tool = tool;
    byRule.set(ruleId, cur);
  }
  const recentBursts = Array.from(byRule.values())
    .filter((b) => b.count >= 3)
    .sort((a, b) => b.count - a.count || a.ruleId.localeCompare(b.ruleId));
  return { zombieCronDenies, recentBursts };
}

async function loadLearnHarvestMod(opts = {}) {
  if (opts.learnHarvestImpl) return opts.learnHarvestImpl;
  try { return await import('./learn-harvest.mjs'); } catch { return null; }
}

async function resolveRepoRuleHealthAsync(repoInfo, paths, opts = {}, fsImpl = fs) {
  const rawRoot = String(repoInfo?.canonicalRepoRoot || repoInfo?.dirPath || repoInfo?.repoRoot || '').trim();
  if (!rawRoot) return [];
  const canon = resolveCanon(rawRoot, fsImpl);
  const canonicalRepoRoot = canon.canonicalRoot;
  const canonicalNorm = String(repoInfo?.norm || canon.normKey).trim();
  const projectName = String(repoInfo?.name || repoInfo?.projectName || path.basename(canonicalRepoRoot) || '').trim();
  const projectId = String(repoInfo?.id || repoInfo?.projectId || '').trim();

  let headSha = (typeof opts.headSha === 'string' && opts.headSha.trim())
    || (typeof repoInfo?.headSha === 'string' && repoInfo.headSha.trim()) || '';
  if (!headSha) {
    const headOut = await runGit(canonicalRepoRoot, ['rev-parse', 'HEAD'], 1500, opts);
    headSha = headOut ? headOut.trim() : '';
  }

  const learnStateFile = path.join(paths.stateDir, 'learn-state', `${deriveLearnProjectKey(canonicalRepoRoot, projectId)}.json`);
  const sig = computeRuleHealthCacheSig(canonicalRepoRoot, { headSha, learnStateFile, fsImpl, fsStatsFn: opts.fsStatsFn });
  if (opts.bypassRuleHealthCache !== true) {
    const cached = getCachedRuleHealth(paths.stateDir, canonicalNorm, sig);
    if (cached !== null) return cached;
  }

  const harvestMod = await loadLearnHarvestMod(opts);
  if (typeof harvestMod?.scanRuleStructuralRot !== 'function') return [];
  let rawRot = null;
  try {
    rawRot = await harvestMod.scanRuleStructuralRot(canonicalRepoRoot, { ...opts, brainDir: paths.brainDir, fsImpl, now: resolveNow(opts) });
  } catch { return []; }
  const items = normalizeRuleRotFindings(adaptRawRotFindings(rawRot), {
    repoRoot: canonicalRepoRoot, canonicalRepoRoot, projectName, projectId,
  });
  setCachedRuleHealth(paths.stateDir, canonicalNorm, sig, items);
  return items;
}

async function collectWeeklyLearnRadar(catalog, conversations, convWtMap, ruleHealthByNorm, paths, opts, fsImpl, now) {
  const harvestMod = await loadLearnHarvestMod(opts);
  const learnRadar = [];
  const wtEntries = convWtMap?.entries || {};
  const harvestOpts = { ...opts, brainDir: paths.brainDir, fsImpl, now };

  for (const repo of catalog.list) {
    const repoRuleHealth = ruleHealthByNorm.get(repo.norm) || [];
    const repoCids = [];
    const seen = new Set();
    for (const conv of conversations) {
      const cid = String(conv?.id || conv?.cid || '').trim();
      if (!cid || seen.has(cid)) continue;
      const bind = wtEntries[cid];
      const bindNorm = resolveCanon(bind?.repoRoot || bind?.worktreePath || '', fsImpl).normKey;
      const convRepoNorm = resolveCanon(conv?.repoRoot || '', fsImpl).normKey;
      if (conv.projectId === repo.id || bindNorm === repo.norm || convRepoNorm === repo.norm) {
        seen.add(cid);
        repoCids.push(cid);
      }
    }
    for (const [cid, bind] of Object.entries(wtEntries)) {
      if (seen.has(cid) || !SAFE_CID_RE.test(cid)) continue;
      if (resolveCanon(bind?.repoRoot || bind?.worktreePath || '', fsImpl).normKey === repo.norm) {
        if (!isChildOrSubagentConversation(cid, null, paths, opts)) { seen.add(cid); repoCids.push(cid); }
      }
    }

    let correctionPairCount = 0;
    const learnState = loadLearnProjectState(deriveLearnProjectKey(repo.dirPath, repo.id), { stateDir: paths.stateDir });
    const watermarkMs = Number(learnState?.watermarkMs) || 0;
    const pairCutoffMs = Math.max(now - 14 * DAILY_CADENCE_MS, watermarkMs);
    const learnSessionSet = new Set(Array.isArray(learnState?.learnSessionCids) ? learnState.learnSessionCids : []);
    if (typeof harvestMod?.extractCorrectionOutcomePairs === 'function') {
      for (const cid of repoCids.slice(0, 20)) {
        if (learnSessionSet.has(cid)) continue;
        try {
          const rawPairs = await harvestMod.extractCorrectionOutcomePairs(cid, harvestOpts);
          const list = Array.isArray(rawPairs) ? rawPairs : Array.isArray(rawPairs?.pairs) ? rawPairs.pairs : Array.isArray(rawPairs?.items) ? rawPairs.items : null;
          if (list) {
            for (const p of list) {
              const ts = Number(p?.ts) || 0;
              if (watermarkMs > 0 ? ts > pairCutoffMs : !ts || ts > pairCutoffMs) correctionPairCount += 1;
            }
          } else if (Number.isFinite(rawPairs?.count)) {
            correctionPairCount += Number(rawPairs.count);
          }
        } catch {}
      }
    }

    learnRadar.push({
      repoRoot: repo.dirPath, canonicalRepoRoot: repo.canonicalRepoRoot || repo.dirPath,
      projectName: repo.name, projectId: repo.id, correctionPairCount,
      structuralRotCount: repoRuleHealth.length, structuralRotFindings: toLegacyRotFindings(repoRuleHealth),
    });
  }
  return learnRadar.sort((a, b) => (b.correctionPairCount + b.structuralRotCount) - (a.correctionPairCount + a.structuralRotCount));
}

export function computeActionableCount(snapshot) {
  const stale = Array.isArray(snapshot?.staleChats) ? snapshot.staleChats.length : 0;
  const orphans = Array.isArray(snapshot?.orphanWorktrees) ? snapshot.orphanWorktrees.length : 0;
  let ruleHealthCount = 0;
  if (Array.isArray(snapshot?.ruleHealth)) {
    ruleHealthCount = snapshot.ruleHealth.length;
  } else if (Array.isArray(snapshot?.learnRadar)) {
    for (const item of snapshot.learnRadar) {
      if (!item || typeof item !== 'object') continue;
      ruleHealthCount += Array.isArray(item.structuralRotFindings)
        ? item.structuralRotFindings.length
        : Math.max(0, Number(item.structuralRotCount) || 0);
    }
  }
  return stale + orphans + ruleHealthCount;
}

function buildDigest(snapshot, snooze, prefs, now, { fsImpl = fs, undoReceipt = null } = {}) {
  const snoozedUntilMs = Number(snooze?.snoozedUntilMs) > 0 ? Math.floor(Number(snooze.snoozedUntilMs)) : 0;
  const base = snapshot && typeof snapshot === 'object' ? snapshot : {};
  return {
    ok: true,
    schema: Number(base.schema) || SCHEMA_VERSION,
    enabled: prefs.maintenanceDigestEnabled !== false,
    snoozed: Boolean(snoozedUntilMs > now),
    snoozedUntilMs,
    generatedAtMs: Number(base.generatedAtMs) || 0,
    actionableCount: computeActionableCount(base),
    ruleHealth: Array.isArray(base.ruleHealth) ? base.ruleHealth : extractSnapshotRuleHealth(base, fsImpl),
    staleChats: Array.isArray(base.staleChats) ? base.staleChats : [],
    orphanWorktrees: Array.isArray(base.orphanWorktrees) ? base.orphanWorktrees : [],
    releaseRadar: Array.isArray(base.releaseRadar) ? base.releaseRadar : [],
    guardFriction: {
      zombieCronDenies: Number(base.guardFriction?.zombieCronDenies) || 0,
      recentBursts: Array.isArray(base.guardFriction?.recentBursts) ? base.guardFriction.recentBursts : [],
    },
    learnRadar: Array.isArray(base.learnRadar) ? base.learnRadar : [],
    ...(undoReceipt ? { undoReceipt } : {}),
  };
}

export function getMaintenanceDigest(opts = {}) {
  const fsImpl = opts.fsImpl || fs;
  const paths = resolvePaths(opts);
  const now = resolveNow(opts);
  const undoReceipt = getLatestUndoReceipt(paths.receiptsFile, '', now, fsImpl);
  return buildDigest(readJsonWithFs(paths.snapshotFile, null, fsImpl), readJsonWithFs(paths.snoozeFile, null, fsImpl), loadMergedStudioPrefs(opts), now, { fsImpl, undoReceipt });
}

export async function getScopedMaintenanceDigestAsync(payload = {}, opts = {}) {
  const fsImpl = opts.fsImpl || fs;
  const paths = resolvePaths(opts);
  const now = resolveNow(opts);
  const prefs = loadMergedStudioPrefs(opts);
  const snapshot = readJsonWithFs(paths.snapshotFile, null, fsImpl);
  const snooze = readJsonWithFs(paths.snoozeFile, null, fsImpl);
  const dismissedSet = new Set(Object.keys(loadMaintenanceDismissals(paths.dismissalsFile, fsImpl)));

  const rawRepoRoot = String(payload?.repoRoot || '').trim();
  const mode = rawRepoRoot ? 'repo' : 'global';
  const activeCanon = resolveCanon(rawRepoRoot, fsImpl);
  const activeCid = String(payload?.activeCid || '').trim();
  let activeWorktreeNorm = '';
  if (activeCid && SAFE_CID_RE.test(activeCid)) {
    const boundWt = loadConversationWorktreeMap({ convWtDir: paths.convWtDir })?.entries?.[activeCid]?.worktreePath || '';
    if (boundWt) activeWorktreeNorm = normalizeRealPath(boundWt);
  }

  const catalog = resolveCatalog(paths, opts, fsImpl);
  const activeCat = activeCanon.normKey ? catalog.byNorm.get(activeCanon.normKey) || null : null;
  const activeProjectName = activeCat?.name || (activeCanon.canonicalRoot ? path.basename(activeCanon.canonicalRoot) : '');
  const activeProjectId = activeCat?.id || String(payload?.projectId || '').trim();
  const undoReceipt = getLatestUndoReceipt(paths.receiptsFile, mode === 'repo' ? activeCanon.normKey : '', now, fsImpl);

  const normMemo = new Map();
  const getItemNorm = (item) => {
    const raw = String(item?.canonicalRepoRoot || item?.repoRoot || '').trim();
    if (!raw) return '';
    if (!normMemo.has(raw)) normMemo.set(raw, resolveCanon(raw, fsImpl).normKey);
    return normMemo.get(raw);
  };

  let allRuleHealth = extractSnapshotRuleHealth(snapshot, fsImpl);
  const allOrphans = extractSnapshotOrphans(snapshot, fsImpl);
  const allStaleChats = extractSnapshotStaleChats(snapshot, fsImpl);

  if (
    mode === 'repo' &&
    activeCanon.canonicalRoot &&
    (prefs.maintenanceDigestEnabled !== false || opts.force === true) &&
    (opts.learnHarvestImpl || safeExists(fsImpl, activeCanon.canonicalRoot))
  ) {
    const freshRot = await resolveRepoRuleHealthAsync(
      { dirPath: activeCanon.canonicalRoot, canonicalRepoRoot: activeCanon.canonicalRoot, norm: activeCanon.normKey, name: activeProjectName, id: activeProjectId },
      paths, opts, fsImpl
    );
    allRuleHealth = [...allRuleHealth.filter((x) => getItemNorm(x) !== activeCanon.normKey), ...freshRot];
  }

  const visibleRuleHealth = allRuleHealth.filter((x) => !dismissedSet.has(x.fingerprint));
  const visibleOrphans = allOrphans.filter((w) => !dismissedSet.has(w.fingerprint) && (!activeWorktreeNorm || normalizeRealPath(w.worktreePath) !== activeWorktreeNorm));
  const visibleStaleChats = allStaleChats.filter((c) => !dismissedSet.has(c.fingerprint) && (!activeCid || c.cid !== activeCid));

  let scoped;
  let otherWorkspaces = { repoCount: 0, itemCount: 0, repos: [] };

  if (mode === 'repo') {
    const scopedRuleHealth = visibleRuleHealth.filter((x) => getItemNorm(x) === activeCanon.normKey);
    const scopedOrphans = visibleOrphans.filter((x) => getItemNorm(x) === activeCanon.normKey);
    const scopedStaleChats = visibleStaleChats.filter((x) => getItemNorm(x) === activeCanon.normKey);
    scoped = {
      actionableCount: scopedRuleHealth.length + scopedOrphans.length + scopedStaleChats.length,
      ruleHealth: scopedRuleHealth, orphanWorktrees: scopedOrphans, staleChats: scopedStaleChats,
    };
    const othersMap = new Map();
    const recordOther = (item, field) => {
      const norm = getItemNorm(item);
      if (!norm || norm === activeCanon.normKey) return;
      const catEntry = catalog.byNorm.get(norm) || null;
      const canonRoot = catEntry?.canonicalRepoRoot || item.canonicalRepoRoot || item.repoRoot || '';
      let rec = othersMap.get(norm);
      if (!rec) {
        rec = {
          repoRoot: canonRoot, canonicalRepoRoot: canonRoot,
          projectName: catEntry?.name || item.projectName || (canonRoot ? path.basename(canonRoot) : norm),
          projectId: catEntry?.id || item.projectId || '',
          itemCount: 0, ruleHealthCount: 0, orphanWorktreeCount: 0, staleChatCount: 0,
        };
        othersMap.set(norm, rec);
      }
      rec.itemCount += 1;
      rec[field] += 1;
    };
    for (const r of visibleRuleHealth) recordOther(r, 'ruleHealthCount');
    for (const w of visibleOrphans) recordOther(w, 'orphanWorktreeCount');
    for (const c of visibleStaleChats) recordOther(c, 'staleChatCount');
    const repos = Array.from(othersMap.values()).sort((a, b) => b.itemCount - a.itemCount || a.projectName.localeCompare(b.projectName));
    otherWorkspaces = { repoCount: repos.length, itemCount: repos.reduce((sum, r) => sum + r.itemCount, 0), repos };
  } else {
    scoped = {
      actionableCount: visibleRuleHealth.length + visibleOrphans.length + visibleStaleChats.length,
      ruleHealth: visibleRuleHealth, orphanWorktrees: visibleOrphans, staleChats: visibleStaleChats,
    };
  }

  return {
    ...buildDigest(snapshot, snooze, prefs, now, { fsImpl, undoReceipt }),
    mode,
    activeRepoRoot: mode === 'repo' ? activeCanon.canonicalRoot : '',
    canonicalRepoRoot: mode === 'repo' ? activeCanon.canonicalRoot : '',
    activeProjectName: mode === 'repo' ? activeProjectName : '',
    activeProjectId: mode === 'repo' ? activeProjectId : '',
    actionableCount: scoped.actionableCount,
    globalActionableCount: visibleRuleHealth.length + visibleOrphans.length + visibleStaleChats.length,
    ruleHealth: scoped.ruleHealth,
    orphanWorktrees: scoped.orphanWorktrees,
    staleChats: scoped.staleChats,
    scoped,
    otherWorkspaces,
    undoReceipt: undoReceipt || null,
    dismissedCount: dismissedSet.size,
  };
}

export function snoozeMaintenanceDigest(payload = {}, opts = {}) {
  const paths = resolvePaths(opts);
  const now = resolveNow(opts);
  const rawDays = Number(payload?.days);
  const clear = payload?.clear === true || rawDays === 0;
  const days = clear ? 0 : Number.isFinite(rawDays) && rawDays > 0 ? Math.min(90, Math.max(1, rawDays)) : 7;
  const snoozedUntilMs = clear ? 0 : now + days * DAILY_CADENCE_MS;
  fs.mkdirSync(paths.evolutionDir, { recursive: true });
  writeAtomicUtf8(paths.snoozeFile, `${JSON.stringify({ schema: 1, snoozedUntilMs, days, updatedAt: now }, null, 2)}\n`);
  invalidateMaintenanceSchedule(paths.stateDir);
  return { ok: true, snoozed: snoozedUntilMs > now, snoozedUntilMs };
}

function writeSnapshotAtomic(paths, snapshot) {
  snapshot.actionableCount = computeActionableCount(snapshot);
  fs.mkdirSync(paths.evolutionDir, { recursive: true });
  writeAtomicUtf8(paths.snapshotFile, `${JSON.stringify(snapshot, null, 2)}\n`);
  invalidateMaintenanceSchedule(paths.stateDir);
}

function setCadenceEntry(paths, enabled, baseTimeMs, nextDueAt, opts, fsImpl) {
  setCadenceCacheEntry(paths.stateDir, {
    enabled,
    baseTimeMs,
    nextDueAt,
    prefsMtime: Number(statFileWithOpts(paths.studioPrefsFile, opts, fsImpl)?.mtimeMs) || 0,
    snapMtime: Number(statFileWithOpts(paths.snapshotFile, opts, fsImpl)?.mtimeMs) || 0,
  });
}

export async function runMaintenanceTick(opts = {}) {
  const fsImpl = opts.fsImpl || fs;
  const paths = resolvePaths(opts);
  const scopeStaleToRepos = opts.scopeStaleToRepos === true;
  const persist = opts.persist !== undefined ? Boolean(opts.persist) : !scopeStaleToRepos;
  const canUseFastCache = persist && !opts.force && !opts.forceCadence && !opts.prefs;

  if (canUseFastCache) {
    const cached = cadenceCache.get(paths.stateDir);
    if (cached) {
      const nowFast = resolveNow(opts);
      const withinWindow = nowFast < cached.nextDueAt && (opts.now === undefined || nowFast >= cached.baseTimeMs);
      if (withinWindow) {
        return cached.enabled
          ? { ok: true, skipped: 'cadence', enabled: true }
          : { ok: true, skipped: 'disabled', enabled: false };
      }
      if (!cached.enabled && nowFast >= cached.nextDueAt) {
        const prefsMtime = Number(statFileWithOpts(paths.studioPrefsFile, opts, fsImpl)?.mtimeMs) || 0;
        if (prefsMtime === cached.prefsMtime) {
          cached.baseTimeMs = nowFast;
          cached.nextDueAt = nowFast + DISABLED_RECHECK_MS;
          return { ok: true, skipped: 'disabled', enabled: false };
        }
      }
    }
  }

  const prefs = loadMergedStudioPrefs(opts);
  if (prefs.maintenanceDigestEnabled === false && opts.force !== true) {
    if (canUseFastCache) {
      const nowDisabled = resolveNow(opts);
      setCadenceEntry(paths, false, nowDisabled, nowDisabled + DISABLED_RECHECK_MS, opts, fsImpl);
    }
    return { ok: true, skipped: 'disabled', enabled: false };
  }

  const lockKey = persist ? paths.stateDir : `${paths.stateDir}:scoped:${Array.isArray(opts.authorizedDirs) ? opts.authorizedDirs.join('|') : ''}`;
  if (inFlightTicks.has(lockKey)) return inFlightTicks.get(lockKey);

  const task = (async () => {
    await Promise.resolve();
    const now = resolveNow(opts);
    const prevSnapshot = persist ? readJsonWithFs(paths.snapshotFile, null, fsImpl) : null;
    const snooze = readJsonWithFs(paths.snoozeFile, null, fsImpl);
    if (persist && !opts.force && !opts.forceCadence && prevSnapshot?.generatedAtMs > 0 && now - prevSnapshot.generatedAtMs < DAILY_CADENCE_MS) {
      if (canUseFastCache) setCadenceEntry(paths, true, prevSnapshot.generatedAtMs, prevSnapshot.generatedAtMs + DAILY_CADENCE_MS, opts, fsImpl);
      return { ok: true, skipped: 'cadence', ...buildDigest(prevSnapshot, snooze, prefs, now, { fsImpl }) };
    }

    const catalog = resolveCatalog(paths, opts, fsImpl);
    const convWtMap = loadConversationWorktreeMap({ convWtDir: paths.convWtDir });
    const rawConvs = loadConversations(paths, opts, false);

    const repoGitCache = new Map();
    const getRepoGitInfo = async (repoRoot) => {
      const canon = resolveCanon(repoRoot, fsImpl);
      if (!canon.normKey) return null;
      if (!repoGitCache.has(canon.normKey)) repoGitCache.set(canon.normKey, await readRepoGitInfoAsync(canon.canonicalRoot, opts));
      return repoGitCache.get(canon.normKey);
    };

    const { isOrphanClean, isBoundCleanOnDisk } = createWorktreeCleanChecker(opts, fsImpl);
    const runningWorktreeNorms = new Set();
    for (const conv of rawConvs) {
      if (!isRunningConversation(conv)) continue;
      const cid = String(conv?.id || conv?.cid || '').trim();
      const bindWt = cid ? convWtMap?.entries?.[cid]?.worktreePath : '';
      if (bindWt) runningWorktreeNorms.add(normalizeRealPath(bindWt));
      if (conv?.worktreePath) runningWorktreeNorms.add(normalizeRealPath(conv.worktreePath));
    }

    const catalogNorms = new Set(catalog.list.map((r) => r.norm).filter(Boolean));
    const minMergedIdleMs = opts.minMergedIdleMs !== undefined ? Math.max(0, Number(opts.minMergedIdleMs) || 0) : MERGED_CHAT_IDLE_MS;
    const topLevelConversations = [];
    const staleChats = [];

    for (const conv of rawConvs) {
      const cid = String(conv?.id || conv?.cid || '').trim();
      if (!cid || !SAFE_CID_RE.test(cid) || isChildOrSubagentConversation(cid, conv, paths, opts)) continue;
      topLevelConversations.push(conv);
      if (isArchivedConversation(cid, paths, conv, fsImpl) || isPinnedOrStarredConversation(cid, paths, conv, fsImpl) || isRunningConversation(conv) || hasActiveStandingCron(cid, paths, fsImpl, opts)) {
        continue;
      }

      const binding = convWtMap?.entries?.[cid] || null;
      if (binding?.worktreePath && !(await isBoundCleanOnDisk(binding.worktreePath))) continue;

      const projEntry = (conv?.projectId && catalog.byProjectId.get(conv.projectId)) || null;
      const rawRepoRoot = binding?.repoRoot || projEntry?.dirPath || conv?.repoRoot || binding?.worktreePath || '';
      const repoCanon = resolveCanon(rawRepoRoot, fsImpl);
      const matchedRepo = (repoCanon.normKey && catalog.byNorm.get(repoCanon.normKey)) || projEntry || null;
      if (scopeStaleToRepos && !matchedRepo && (!repoCanon.normKey || !catalogNorms.has(repoCanon.normKey))) continue;

      const effectiveRepoRoot = matchedRepo?.dirPath || repoCanon.canonicalRoot || rawRepoRoot;
      const effectiveCanonicalRoot = matchedRepo?.canonicalRepoRoot || repoCanon.canonicalRoot || effectiveRepoRoot;
      const branch = String(binding?.branch || '').trim();
      const updatedAtMs = resolveConversationUpdatedAtMs(cid, conv, paths, opts, fsImpl);
      const ageDays = updatedAtMs > 0 ? Math.max(0, Math.floor((now - updatedAtMs) / DAILY_CADENCE_MS)) : 0;

      let reason = '';
      if (branch && effectiveRepoRoot && (updatedAtMs === 0 || now - updatedAtMs >= minMergedIdleMs)) {
        const gitInfo = await getRepoGitInfo(effectiveRepoRoot);
        if (gitInfo?.isGitRepo && branch !== gitInfo.defaultBranch && branch !== 'main' && branch !== 'master') {
          const isMergedOrDeleted = gitInfo.mergedBranches.has(branch) || (gitInfo.hasBranchList && !gitInfo.existingBranches.has(branch));
          const branchTipMs = gitInfo.existingBranches.has(branch) ? gitInfo.branchCommitMs?.get(branch) || 0 : 0;
          if (isMergedOrDeleted && (branchTipMs === 0 || now - branchTipMs >= minMergedIdleMs)) reason = 'merged';
        }
      }
      if (!reason && updatedAtMs > 0 && now - updatedAtMs > STALE_CHAT_AGE_MS) reason = 'stale';
      if (reason) {
        staleChats.push({
          cid, fingerprint: chatFingerprint(cid), title: sanitizeInline(conv?.title || conv?.summary || cid, 120), reason,
          repoRoot: effectiveRepoRoot, canonicalRepoRoot: effectiveCanonicalRoot,
          projectName: matchedRepo?.name || (effectiveCanonicalRoot ? path.basename(effectiveCanonicalRoot) : ''),
          projectId: matchedRepo?.id || String(conv?.projectId || '').trim(), branch, ageDays, updatedAtMs,
        });
      }
    }
    staleChats.sort((a, b) => (a.reason === b.reason ? b.ageDays - a.ageDays : a.reason === 'merged' ? -1 : 1));
    const cappedStaleChats = staleChats.slice(0, MAX_STALE_CHATS);

    const orphanWorktrees = [];
    const releaseRadar = [];
    const ruleHealth = [];
    const ruleHealthByNorm = new Map();
    const includeRemotePrs = opts.includeRemotePrs === true;
    let ghChecked = false;
    let ghAvailable = false;

    for (const repo of catalog.list) {
      const gitInfo = await getRepoGitInfo(repo.dirPath);
      const repoRotItems = await resolveRepoRuleHealthAsync({ ...repo, headSha: gitInfo?.headSha || '' }, paths, opts, fsImpl);
      ruleHealthByNorm.set(repo.norm, repoRotItems);
      ruleHealth.push(...repoRotItems);

      const wtRes = typeof opts.listWorktreesImpl === 'function'
        ? await Promise.resolve(opts.listWorktreesImpl(repo.dirPath)).catch(() => null)
        : await listRepoWorktreesPorcelainAsync(repo.dirPath).catch(() => null);
      const worktrees = Array.isArray(wtRes) ? wtRes : wtRes?.ok && Array.isArray(wtRes.worktrees) ? wtRes.worktrees : [];
      const protectedSet = buildProtectedBranchSet(gitInfo, null, wtRes);

      for (const wt of worktrees) {
        if (!wt || wt.isMain || wt.bare || wt.prunable || wt.detached || wt.locked) continue;
        const branch = String(wt.branch || '').trim();
        const wtPath = String(wt.realPath || wt.path || wt.worktreePath || '').trim();
        if (!branch || !wtPath || wt.isProtected === true || protectedSet.has(branch)) continue;
        if (runningWorktreeNorms.has(normalizeRealPath(wtPath)) || !gitInfo?.isGitRepo) continue;

        const regularMerged = Boolean(gitInfo.mergedBranches?.has(branch));
        const squashMerged = !regularMerged && (await isBranchSquashMergedAsync(repo.dirPath, gitInfo.defaultBranch, branch, opts));
        if (!regularMerged && !squashMerged) continue;

        const aheadOut = await runGit(repo.dirPath, ['rev-list', '--count', `${gitInfo.defaultBranch}..${branch}`], 1500, opts);
        const aheadCount = aheadOut !== null ? Number.parseInt(aheadOut.trim(), 10) : Number.NaN;
        if (aheadCount === 0) {
          const wtGitSt = statFileWithOpts(path.join(wtPath, '.git'), opts, fsImpl) || statFileWithOpts(wtPath, opts, fsImpl);
          const wtCreatedMs = Math.floor(Number(wtGitSt?.mtimeMs || wtGitSt?.birthtimeMs) || 0);
          if (wtCreatedMs > 0 && now - wtCreatedMs >= -60_000 && now - wtCreatedMs < DAILY_CADENCE_MS) continue;
        }

        if (await isOrphanClean(wtPath)) {
          const headSha = String(wt.head || '').trim();
          const fp = worktreeFingerprint(wtPath, headSha);
          orphanWorktrees.push({
            id: fp, fingerprint: fp, repoRoot: repo.dirPath, canonicalRepoRoot: repo.canonicalRepoRoot || repo.dirPath,
            projectName: repo.name, projectId: repo.id, worktreePath: wtPath, branch, headSha,
            mergeKind: regularMerged ? 'merged' : 'squash',
          });
        }
      }

      let openPrs = [];
      if (includeRemotePrs) {
        if (!ghChecked) { ghChecked = true; ghAvailable = (await runGh(['auth', 'status'], repo.dirPath, opts)).ok; }
        if (ghAvailable) {
          const prRes = await runGh(['pr', 'list', '--limit', '10', '--json', 'number,title,url,updatedAt'], repo.dirPath, opts);
          if (prRes.ok && prRes.stdout.trim()) {
            try {
              const parsedPrs = JSON.parse(prRes.stdout);
              if (Array.isArray(parsedPrs)) {
                openPrs = parsedPrs.slice(0, 10).map((pr) => ({
                  number: Number(pr?.number) || 0, title: sanitizeInline(pr?.title || '', 120),
                  url: String(pr?.url || ''), updatedAt: String(pr?.updatedAt || ''),
                }));
              }
            } catch {}
          }
        }
      }
      releaseRadar.push({
        repoRoot: repo.dirPath, canonicalRepoRoot: repo.canonicalRepoRoot || repo.dirPath,
        projectName: repo.name, projectId: repo.id,
        unreleasedCount: countUnreleasedChangelogBullets(repo.dirPath, opts, fsImpl),
        commitsSinceTag: gitInfo?.commitsSinceTag || 0, latestTag: gitInfo?.latestTag || '',
        ghAvailable: includeRemotePrs ? ghAvailable : false, openPrs,
      });
    }

    const guardFriction = collectGuardFriction(paths, now, fsImpl, opts);
    const lastWeeklyAt = Number(prevSnapshot?.lastWeeklyAt) || 0;
    const shouldRunWeekly = Boolean(opts.force || opts.forceWeekly || !lastWeeklyAt || now - lastWeeklyAt >= WEEKLY_CADENCE_MS);
    const learnRadar = shouldRunWeekly
      ? await collectWeeklyLearnRadar(catalog, topLevelConversations, convWtMap, ruleHealthByNorm, paths, opts, fsImpl, now)
      : mergeRuleHealthIntoLearnRadar(prevSnapshot?.learnRadar, catalog, ruleHealthByNorm, fsImpl);

    const nextSnapshot = {
      schema: SCHEMA_VERSION, generatedAtMs: now, lastDailyAt: now, lastWeeklyAt: shouldRunWeekly ? now : lastWeeklyAt,
      ruleHealth, staleChats: cappedStaleChats, orphanWorktrees, releaseRadar, guardFriction, learnRadar,
    };
    nextSnapshot.actionableCount = computeActionableCount(nextSnapshot);
    if (persist) {
      writeSnapshotAtomic(paths, nextSnapshot);
      if (!opts.prefs) {
        const isEnabled = prefs.maintenanceDigestEnabled !== false;
        setCadenceEntry(paths, isEnabled, now, isEnabled ? now + DAILY_CADENCE_MS : now + DISABLED_RECHECK_MS, opts, fsImpl);
      } else {
        invalidateMaintenanceSchedule(paths.stateDir);
      }
    }
    return buildDigest(nextSnapshot, snooze, prefs, now, { fsImpl });
  })().finally(() => { inFlightTicks.delete(lockKey); });

  inFlightTicks.set(lockKey, task);
  return task;
}

function resolveConversationCanonicalRepo(cid, conv, binding, catalog, snapItem, receiptCanonByCid, fsImpl = fs) {
  const projEntry = (conv?.projectId && catalog?.byProjectId?.get(conv.projectId)) || null;
  const raw = binding?.repoRoot || binding?.worktreePath || projEntry?.dirPath || conv?.repoRoot
    || snapItem?.canonicalRepoRoot || snapItem?.repoRoot || receiptCanonByCid?.get(cid) || '';
  return resolveCanon(raw, fsImpl);
}

function resolveLsConfig(opts = {}) {
  const lsAddress = String(opts.lsAddress !== undefined ? opts.lsAddress : process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrfToken = String(opts.csrfToken !== undefined ? opts.csrfToken : process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  const fetchFn = opts.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  return { lsAddress, csrfToken, fetchFn, valid: Boolean(lsAddress && csrfToken && fetchFn && VALID_LOOPBACK_HOST_RE.test(lsAddress)) };
}

async function callLsUpdateArchived(ls, cid, archived) {
  try {
    const res = await ls.fetchFn(`http://${ls.lsAddress}/product.v1.ConversationService/UpdateConversation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', 'x-antigravity-csrf-token': ls.csrfToken },
      body: JSON.stringify({ conversationId: cid, annotations: { archived } }),
    });
    if (!res || !res.ok) return { ok: false, reason: `http_${res?.status || 'error'}` };
    const data = await res.json().catch(() => null);
    if (!data || typeof data !== 'object') return { ok: false, reason: 'unverified_response' };
    const isArch = data?.annotations?.archived === true || data?.conversation?.annotations?.archived === true;
    if (archived && !isArch) return { ok: false, reason: 'unverified_response' };
    if (!archived && isArch) return { ok: false, reason: 'still_archived' };
    return { ok: true };
  } catch { return { ok: false, reason: 'network_error' }; }
}

function pruneStaleChatsFromSnapshot(paths, archivedIds, fsImpl = fs) {
  const snapshot = readJsonWithFs(paths.snapshotFile, null, fsImpl);
  if (!snapshot || !Array.isArray(snapshot.staleChats)) return;
  const archivedSet = new Set(archivedIds);
  const before = snapshot.staleChats.length;
  snapshot.staleChats = snapshot.staleChats.filter((item) => !archivedSet.has(item?.cid));
  if (snapshot.staleChats.length !== before) writeSnapshotAtomic(paths, snapshot);
  else cadenceCache.delete(paths.stateDir);
}

export async function archiveStaleConversations(payload = {}, opts = {}) {
  const fsImpl = opts.fsImpl || fs;
  const paths = resolvePaths(opts);
  const now = resolveNow(opts);
  const dryRun = payload?.dryRun === true;
  const hasExplicitCids = Array.isArray(payload?.cids);
  const hasNonEmptyCids = hasExplicitCids && payload.cids.length > 0;
  const rawTargetRepo = String(payload?.repoRoot || '').trim();
  let legacyGlobalFallback = false;

  if (!hasNonEmptyCids && !rawTargetRepo) {
    if (opts.cli !== true) {
      return { ok: false, reason: 'explicit_scope_required', dryRun, candidates: [], archived: [], skipped: [] };
    }
    if (!hasExplicitCids) {
      legacyGlobalFallback = true;
      if (process.stderr?.isTTY) {
        process.stderr.write('[AGY Studio] Warning: archiving stale chats globally without --dir or explicit cids.\n');
      }
    }
  }

  const snapshot = readJsonWithFs(paths.snapshotFile, null, fsImpl);
  const snapChatByCid = new Map((Array.isArray(snapshot?.staleChats) ? snapshot.staleChats : []).filter((i) => i?.cid).map((i) => [i.cid, i]));
  const convByCid = indexConversationsByCid(loadConversations(paths, opts, true));

  const targetCanon = resolveCanon(rawTargetRepo, fsImpl);
  const scopeStaleToRepos = opts.scopeStaleToRepos === true && Array.isArray(opts.authorizedDirs);
  const catalog = scopeStaleToRepos || targetCanon.normKey ? resolveCatalog(paths, opts, fsImpl) : null;
  const scopeNorms = scopeStaleToRepos && catalog ? new Set(catalog.list.map((r) => r.norm).filter(Boolean)) : null;
  const convWtMap = loadConversationWorktreeMap({ convWtDir: paths.convWtDir });

  let rawTargets;
  if (hasExplicitCids) {
    rawTargets = payload.cids;
  } else if (targetCanon.normKey) {
    rawTargets = [];
    for (const [cid, item] of snapChatByCid.entries()) {
      const cidRepo = resolveConversationCanonicalRepo(cid, convByCid.get(cid) || null, convWtMap?.entries?.[cid] || null, catalog, item, null, fsImpl);
      if (cidRepo.normKey && cidRepo.normKey === targetCanon.normKey) rawTargets.push(cid);
    }
  } else {
    rawTargets = Array.from(snapChatByCid.keys());
  }

  const excludeSet = new Set((Array.isArray(payload?.excludeCids) ? payload.excludeCids : []).map((x) => String(x || '').trim()).filter(Boolean));
  if (payload?.activeCid) excludeSet.add(String(payload.activeCid).trim());

  const { isBoundCleanOnDisk } = createWorktreeCleanChecker(opts, fsImpl);
  const minMergedIdleMs = opts.minMergedIdleMs !== undefined ? Math.max(0, Number(opts.minMergedIdleMs) || 0) : MERGED_CHAT_IDLE_MS;
  const repoGitCache = new Map();
  const getRepoGitInfo = async (repoRoot) => {
    const canon = resolveCanon(repoRoot, fsImpl);
    if (!canon.normKey) return null;
    if (!repoGitCache.has(canon.normKey)) repoGitCache.set(canon.normKey, await readRepoGitInfoAsync(canon.canonicalRoot, opts));
    return repoGitCache.get(canon.normKey);
  };

  const candidates = [];
  const skipped = [];
  const seen = new Set();
  const candidateTitles = {};
  const candidateCanonRoots = new Map();

  for (const rawCid of rawTargets) {
    const cid = String(rawCid || '').trim();
    if (!cid || seen.has(cid)) continue;
    seen.add(cid);
    if (!SAFE_CID_RE.test(cid)) { skipped.push({ cid, reason: 'invalid_cid' }); continue; }
    if (excludeSet.has(cid)) { skipped.push({ cid, reason: 'active_window' }); continue; }

    const conv = convByCid.get(cid) || null;
    const binding = convWtMap?.entries?.[cid] || null;
    const snapItem = snapChatByCid.get(cid) || null;
    const cidRepo = resolveConversationCanonicalRepo(cid, conv, binding, catalog, snapItem, null, fsImpl);

    if (targetCanon.normKey && (!cidRepo.normKey || cidRepo.normKey !== targetCanon.normKey)) {
      skipped.push({ cid, reason: 'cross_repo' }); continue;
    }
    if (scopeStaleToRepos && catalog && scopeNorms) {
      const projEntry = (conv?.projectId && catalog.byProjectId.get(conv.projectId)) || null;
      if (!projEntry && (!cidRepo.normKey || !scopeNorms.has(cidRepo.normKey))) {
        skipped.push({ cid, reason: 'out_of_scope' }); continue;
      }
    }
    if (isChildOrSubagentConversation(cid, conv, paths, opts)) { skipped.push({ cid, reason: 'subagent' }); continue; }
    if (isArchivedConversation(cid, paths, conv, fsImpl)) { skipped.push({ cid, reason: 'already_archived' }); continue; }
    if (isPinnedOrStarredConversation(cid, paths, conv, fsImpl)) { skipped.push({ cid, reason: 'pinned_or_starred' }); continue; }
    if (isRunningConversation(conv)) { skipped.push({ cid, reason: 'running' }); continue; }
    if (hasActiveStandingCron(cid, paths, fsImpl, opts)) { skipped.push({ cid, reason: 'active_cron' }); continue; }
    if (binding?.worktreePath && !(await isBoundCleanOnDisk(binding.worktreePath))) {
      skipped.push({ cid, reason: 'dirty_worktree' }); continue;
    }

    const updatedAtMs = resolveConversationUpdatedAtMs(cid, conv, paths, opts, fsImpl);
    if (updatedAtMs > 0) {
      if (snapItem?.updatedAtMs > 0 && updatedAtMs > snapItem.updatedAtMs) {
        skipped.push({ cid, reason: 'recently_active' }); continue;
      }
      let threshold = STALE_CHAT_AGE_MS;
      if (snapItem?.reason === 'merged') {
        threshold = minMergedIdleMs;
      } else if (snapItem?.reason === 'stale') {
        threshold = STALE_CHAT_AGE_MS;
      } else {
        const branch = String(binding?.branch || '').trim();
        const effectiveRepo = cidRepo.canonicalRoot || binding?.repoRoot || conv?.repoRoot || '';
        if (branch && effectiveRepo) {
          const gitInfo = await getRepoGitInfo(effectiveRepo);
          if (gitInfo?.isGitRepo && branch !== gitInfo.defaultBranch && branch !== 'main' && branch !== 'master') {
            const isMergedOrDeleted = gitInfo.mergedBranches.has(branch) || (gitInfo.hasBranchList && !gitInfo.existingBranches.has(branch));
            if (isMergedOrDeleted) threshold = minMergedIdleMs;
          }
        }
      }
      if (now - updatedAtMs < threshold) {
        skipped.push({ cid, reason: 'recently_active' }); continue;
      }
    }

    candidates.push(cid);
    candidateTitles[cid] = sanitizeInline(conv?.title || conv?.summary || snapItem?.title || cid, 120);
    if (cidRepo.canonicalRoot) candidateCanonRoots.set(cid, cidRepo.canonicalRoot);
  }

  const fallbackMeta = legacyGlobalFallback ? { legacyGlobalFallback: true } : {};
  if (dryRun) return { ok: true, dryRun: true, candidates, archived: [], skipped, ...fallbackMeta };
  if (candidates.length === 0) return { ok: true, dryRun: false, candidates: [], archived: [], skipped, ...fallbackMeta };

  const ls = resolveLsConfig(opts);
  if (!ls.valid) return { ok: false, reason: 'needs_window', candidates, archived: [], skipped, ...fallbackMeta };

  const archived = [];
  for (const cid of candidates) {
    const res = await callLsUpdateArchived(ls, cid, true);
    if (res.ok) archived.push(cid);
    else skipped.push({ cid, reason: res.reason });
  }

  let undoReceipt = null;
  if (archived.length > 0) {
    pruneStaleChatsFromSnapshot(paths, archived, fsImpl);
    const archivedTitles = {};
    const archivedRepos = new Set();
    for (const cid of archived) {
      if (candidateTitles[cid]) archivedTitles[cid] = candidateTitles[cid];
      if (candidateCanonRoots.has(cid)) archivedRepos.add(candidateCanonRoots.get(cid));
    }
    const inferredCanonical = targetCanon.canonicalRoot || (archivedRepos.size === 1 ? Array.from(archivedRepos)[0] : '');
    undoReceipt = appendArchiveReceipt(
      paths.receiptsFile,
      { archivedIds: archived, titles: archivedTitles, repoRoot: rawTargetRepo || inferredCanonical, canonicalRepoRoot: inferredCanonical },
      now, fsImpl
    );
  }

  return {
    ok: archived.length > 0, ...(archived.length === 0 ? { reason: 'archive_failed' } : {}),
    dryRun: false, candidates, archived, skipped, ...(undoReceipt ? { undoReceipt } : {}), ...fallbackMeta,
  };
}

export async function unarchiveConversations(payload = {}, opts = {}) {
  const fsImpl = opts.fsImpl || fs;
  const paths = resolvePaths(opts);
  const now = resolveNow(opts);
  const rawTargets = Array.isArray(payload?.cids) ? payload.cids : [];
  const targetCanon = resolveCanon(payload?.repoRoot || '', fsImpl);

  let convByCid = null;
  let convWtMap = null;
  let catalog = null;
  let receiptCanonByCid = null;
  if (targetCanon.normKey) {
    convByCid = indexConversationsByCid(loadConversations(paths, opts, true));
    convWtMap = loadConversationWorktreeMap({ convWtDir: paths.convWtDir });
    catalog = resolveCatalog(paths, opts, fsImpl);
    receiptCanonByCid = new Map();
    for (const rec of loadArchiveReceipts(paths.receiptsFile, now, fsImpl)) {
      const canon = rec.canonicalRepoRoot || rec.repoRoot || '';
      if (canon) for (const id of rec.archivedIds) if (!receiptCanonByCid.has(id)) receiptCanonByCid.set(id, canon);
    }
  }

  const candidates = [];
  const skipped = [];
  const seen = new Set();
  for (const rawCid of rawTargets) {
    const cid = String(rawCid || '').trim();
    if (!cid || seen.has(cid)) continue;
    seen.add(cid);
    if (!SAFE_CID_RE.test(cid)) { skipped.push({ cid, reason: 'invalid_cid' }); continue; }
    if (targetCanon.normKey) {
      const cidRepo = resolveConversationCanonicalRepo(cid, convByCid?.get(cid) || null, convWtMap?.entries?.[cid] || null, catalog, null, receiptCanonByCid, fsImpl);
      if (!cidRepo.normKey || cidRepo.normKey !== targetCanon.normKey) { skipped.push({ cid, reason: 'cross_repo' }); continue; }
    }
    candidates.push(cid);
  }

  if (payload?.dryRun === true) return { ok: true, dryRun: true, candidates, restored: [], unarchived: [], skipped };
  if (candidates.length === 0) return { ok: true, dryRun: false, candidates: [], restored: [], unarchived: [], skipped };

  const ls = resolveLsConfig(opts);
  if (!ls.valid) return { ok: false, reason: 'needs_window', candidates, restored: [], unarchived: [], skipped };

  const restored = [];
  for (const cid of candidates) {
    const res = await callLsUpdateArchived(ls, cid, false);
    if (res.ok) restored.push(cid);
    else skipped.push({ cid, reason: res.reason });
  }
  if (restored.length > 0) {
    removeIdsFromArchiveReceipts(paths.receiptsFile, restored, now, fsImpl);
    invalidateMaintenanceSchedule(paths.stateDir);
  }
  return {
    ok: restored.length > 0, ...(restored.length === 0 ? { reason: 'unarchive_failed' } : {}),
    dryRun: false, candidates, restored, unarchived: restored, skipped,
  };
}

export async function recordMaintenanceArchiveReceipt(payload = {}, opts = {}) {
  const fsImpl = opts.fsImpl || fs;
  const paths = resolvePaths(opts);
  const now = resolveNow(opts);
  const mode = String(payload?.mode || 'archive').trim().toLowerCase();
  const rawRepoRoot = String(payload?.canonicalRepoRoot || payload?.repoRoot || '').trim();
  const targetCanon = resolveCanon(rawRepoRoot, fsImpl);

  if (mode === 'clear') {
    const receiptId = String(payload?.receiptId || '').trim();
    const cleared = clearArchiveReceipts(paths.receiptsFile, targetCanon.normKey, now, fsImpl, receiptId);
    if (cleared.clearedCount > 0) invalidateMaintenanceSchedule(paths.stateDir);
    return { ok: true, mode: 'clear', clearedCount: cleared.clearedCount, remainingReceipts: cleared.remainingReceipts };
  }

  const rawIds = Array.isArray(payload?.cids) ? payload.cids
    : Array.isArray(payload?.archivedIds) ? payload.archivedIds
    : Array.isArray(payload?.restoredIds) ? payload.restoredIds : [];
  const validCids = [...new Set(rawIds.map((x) => String(x || '').trim()).filter((x) => SAFE_CID_RE.test(x)))];

  if (mode === 'unarchive') {
    if (validCids.length === 0) return { ok: false, error: 'missing_cids' };
    const rem = removeIdsFromArchiveReceipts(paths.receiptsFile, validCids, now, fsImpl);
    invalidateMaintenanceSchedule(paths.stateDir);
    return { ok: true, mode: 'unarchive', removedIds: validCids, remainingReceipts: rem.remainingReceipts };
  }
  if (mode !== 'archive') return { ok: false, error: 'invalid_mode' };
  if (validCids.length === 0) return { ok: false, error: 'missing_cids', archived: [], skipped: [] };

  const snapshot = readJsonWithFs(paths.snapshotFile, null, fsImpl);
  const snapByCid = new Map((Array.isArray(snapshot?.staleChats) ? snapshot.staleChats : []).filter((i) => i?.cid).map((i) => [i.cid, i]));
  const convByCid = indexConversationsByCid(loadConversations(paths, opts, true));
  const convWtMap = loadConversationWorktreeMap({ convWtDir: paths.convWtDir });
  const catalog = targetCanon.normKey ? resolveCatalog(paths, opts, fsImpl) : null;

  const verified = [];
  const skipped = [];
  const mergedTitles = {};
  const verifiedRepos = new Set();

  for (const cid of validCids) {
    const conv = convByCid.get(cid) || null;
    const binding = convWtMap?.entries?.[cid] || null;
    const snapItem = snapByCid.get(cid) || null;
    const cidRepo = resolveConversationCanonicalRepo(cid, conv, binding, catalog, snapItem, null, fsImpl);
    if (targetCanon.normKey && (!cidRepo.normKey || cidRepo.normKey !== targetCanon.normKey)) {
      skipped.push({ cid, reason: 'cross_repo' }); continue;
    }
    if (!isArchivedConversation(cid, paths, conv, fsImpl)) {
      skipped.push({ cid, reason: 'not_archived' }); continue;
    }
    verified.push(cid);
    if (snapItem?.title) mergedTitles[cid] = snapItem.title;
    if (typeof payload?.titles?.[cid] === 'string' && payload.titles[cid].trim()) {
      mergedTitles[cid] = sanitizeInline(payload.titles[cid], 120);
    }
    if (cidRepo.canonicalRoot) verifiedRepos.add(cidRepo.canonicalRoot);
  }

  if (verified.length === 0) {
    return { ok: false, mode: 'archive', archived: [], skipped, undoReceipt: null };
  }

  const canonicalRepoRoot = targetCanon.canonicalRoot || (verifiedRepos.size === 1 ? Array.from(verifiedRepos)[0] : '');
  pruneStaleChatsFromSnapshot(paths, verified, fsImpl);
  const undoReceipt = appendArchiveReceipt(
    paths.receiptsFile,
    { archivedIds: verified, titles: mergedTitles, repoRoot: String(payload?.repoRoot || canonicalRepoRoot || '').trim(), canonicalRepoRoot },
    now, fsImpl
  );
  return { ok: true, mode: 'archive', archived: verified, skipped, undoReceipt };
}

export async function removeOrphanWorktree(payload = {}, opts = {}) {
  const fsImpl = opts.fsImpl || fs;
  const paths = resolvePaths(opts);
  const now = resolveNow(opts);
  const rawRepoRoot = String(payload?.repoRoot || '').trim();
  const rawWorktreePath = String(payload?.worktreePath || '').trim();
  const expectedBranch = String(payload?.branch || '').trim();
  const activeCid = String(payload?.activeCid || '').trim();

  if (!rawRepoRoot) return { ok: false, error: 'missing_repo_root' };
  if (!rawWorktreePath) return { ok: false, error: 'missing_worktree_path' };

  const repoCanon = resolveCanon(rawRepoRoot, fsImpl);
  const catalog = resolveCatalog(paths, opts, fsImpl);
  const catalogEntry = catalog.byNorm.get(repoCanon.normKey) || catalog.byNorm.get(normalizeRealPath(path.resolve(rawRepoRoot))) || null;
  if (!catalogEntry) return { ok: false, error: 'unregistered_project_dir' };
  const effectiveRepo = catalogEntry.canonicalRepoRoot || catalogEntry.dirPath || repoCanon.canonicalRoot;

  const wtRes = typeof opts.listWorktreesImpl === 'function'
    ? await Promise.resolve(opts.listWorktreesImpl(effectiveRepo)).catch(() => null)
    : await listRepoWorktreesPorcelainAsync(effectiveRepo).catch(() => null);
  const worktrees = Array.isArray(wtRes) ? wtRes : wtRes?.ok && Array.isArray(wtRes.worktrees) ? wtRes.worktrees : null;
  if (!worktrees) return { ok: false, error: 'not_git_repo' };

  const targetNorm = normalizeRealPath(rawWorktreePath);
  const entry = worktrees.find((w) => w && ((w.realPath && normalizeRealPath(w.realPath) === targetNorm) || (w.path && normalizeRealPath(w.path) === targetNorm))) || null;
  if (!entry) return { ok: false, error: 'worktree_not_found' };
  if (entry.isMain) return { ok: false, error: 'cannot_remove_main_worktree' };
  if (entry.bare) return { ok: false, error: 'worktree_bare' };
  if (entry.detached) return { ok: false, error: 'worktree_detached' };
  if (entry.prunable) return { ok: false, error: 'worktree_prunable' };
  if (entry.locked) return { ok: false, error: 'worktree_locked' };

  const entryRealPath = String(entry.realPath || entry.path || rawWorktreePath).trim();
  const liveBranch = String(entry.branch || '').trim();
  if (!liveBranch) return { ok: false, error: 'worktree_detached' };

  const gitInfo = await readRepoGitInfoAsync(effectiveRepo, opts);
  if (!gitInfo?.isGitRepo) return { ok: false, error: 'not_git_repo' };
  const mainEntry = worktrees.find((w) => w && w.isMain) || { realPath: effectiveRepo, path: effectiveRepo, branch: gitInfo.defaultBranch || 'main', isMain: true };
  if (entry.isProtected === true || buildProtectedBranchSet(gitInfo, mainEntry, wtRes).has(liveBranch)) {
    return { ok: false, error: 'protected_branch', branch: liveBranch };
  }
  if (expectedBranch && liveBranch !== expectedBranch) return { ok: false, error: 'branch_mismatch', branch: liveBranch };

  const convWtMap = loadConversationWorktreeMap({ convWtDir: paths.convWtDir });
  if (activeCid) {
    const activeBound = convWtMap?.entries?.[activeCid]?.worktreePath || '';
    if ((activeBound && normalizeRealPath(activeBound) === targetNorm) || (Array.isArray(entry.boundCids) && entry.boundCids.some((b) => String(b?.cid || '') === activeCid))) {
      return { ok: false, error: 'worktree_active_in_conversation' };
    }
  }
  for (const conv of loadConversations(paths, opts, true)) {
    if (!isRunningConversation(conv)) continue;
    const cid = String(conv?.id || conv?.cid || '').trim();
    const boundWt = cid ? convWtMap?.entries?.[cid]?.worktreePath || '' : '';
    if ((boundWt && normalizeRealPath(boundWt) === targetNorm) || (conv?.worktreePath && normalizeRealPath(conv.worktreePath) === targetNorm)) {
      return { ok: false, error: 'worktree_running_conversation' };
    }
  }

  const statusOut = await runGit(entryRealPath, ['status', '--porcelain', '--ignored=matching'], 1500, opts);
  if (statusOut === null) return { ok: false, error: 'worktree_dirty' };
  const parsedStatus = parsePorcelainIgnoredStatus(statusOut);
  if (parsedStatus.hasDirty) return { ok: false, error: 'worktree_dirty' };
  if (parsedStatus.protectedIgnoredPaths.length > 0) {
    return {
      ok: false,
      error: 'has_ignored_files',
      ignoredPaths: parsedStatus.sampleIgnoredPaths,
      detail: `Worktree contains ignored files: ${parsedStatus.sampleIgnoredPaths.join(', ')}`,
    };
  }

  const regularMerged = gitInfo.mergedBranches.has(liveBranch);
  const squashMerged = !regularMerged && (await isBranchSquashMergedAsync(effectiveRepo, gitInfo.defaultBranch, liveBranch, opts));
  if (!regularMerged && !squashMerged) return { ok: false, error: 'worktree_not_merged' };

  const removeOpts = {
    worktreePath: entryRealPath, deleteBranch: false, forceActive: false, forceDirty: false,
    callerCid: activeCid, baseBranch: gitInfo.defaultBranch || mainEntry.branch || '',
    commonDir: wtRes?.commonDir || '', protectedBranches: wtRes?.protectedBranches || null, now,
  };
  const removed = typeof opts.removeWorktreeImpl === 'function'
    ? await opts.removeWorktreeImpl(mainEntry, worktrees, removeOpts)
    : await removeRepoWorktreeCore(mainEntry, worktrees, removeOpts);
  if (!removed?.ok) {
    return { ok: false, error: removed?.error || 'git_worktree_remove_failed', ...(removed?.detail ? { detail: removed.detail } : {}) };
  }

  invalidateWorktreeListCache(effectiveRepo);
  invalidateMaintenanceCatalogCache();
  const removedPath = removed.removedPath || entryRealPath;
  await pruneWorktreeBindingsAsync([removedPath, entryRealPath, rawWorktreePath], { convWtDir: paths.convWtDir, fsImpl });
  const removedNorm = normalizeRealPath(removedPath);
  const snapshot = readJsonWithFs(paths.snapshotFile, null, fsImpl);
  if (snapshot && Array.isArray(snapshot.orphanWorktrees)) {
    const before = snapshot.orphanWorktrees.length;
    snapshot.orphanWorktrees = snapshot.orphanWorktrees.filter((w) => {
      const wn = normalizeRealPath(w?.worktreePath || '');
      return wn !== removedNorm && wn !== targetNorm;
    });
    if (snapshot.orphanWorktrees.length !== before) writeSnapshotAtomic(paths, snapshot);
    else invalidateMaintenanceSchedule(paths.stateDir);
  } else {
    invalidateMaintenanceSchedule(paths.stateDir);
  }

  return { ok: true, removedPath, branch: liveBranch, branchKept: true, mergeKind: regularMerged ? 'merged' : 'squash' };
}

export async function dismissMaintenanceItem(payload = {}, opts = {}) {
  const fsImpl = opts.fsImpl || fs;
  const paths = resolvePaths(opts);
  const now = resolveNow(opts);
  const fingerprint = String(payload?.fingerprint || payload?.id || '').trim();
  const clear = payload?.clear === true;
  const repoKey = payload?.repoRoot ? resolveCanon(payload.repoRoot, fsImpl).normKey : String(payload?.repoKey || '').trim();
  const res = saveMaintenanceDismissal(paths.dismissalsFile, fingerprint, { clear, repoKey, now, fsImpl });
  if (!res.ok) return res;
  invalidateMaintenanceSchedule(paths.stateDir);
  const digest = await getScopedMaintenanceDigestAsync({ repoRoot: payload?.repoRoot, activeCid: payload?.activeCid }, opts);
  return { ok: true, ...res, digest };
}

export async function handleMaintenanceRpc(action, payload = {}, opts = {}) {
  const canonicalAction = resolveCanonicalRpcAction(action);
  if (canonicalAction === 'maintenance.digest.get') return getScopedMaintenanceDigestAsync(payload, opts);
  if (canonicalAction === 'maintenance.digest.refresh') {
    const tickRes = await runMaintenanceTick({
      ...opts, forceCadence: true,
      ...(payload?.force === true ? { force: true } : {}),
      ...(payload?.forceWeekly === true ? { forceWeekly: true } : {}),
      ...(payload?.includeRemotePrs === true ? { includeRemotePrs: true } : {}),
    });
    const digest = await getScopedMaintenanceDigestAsync(payload, opts);
    return tickRes?.skipped === 'disabled' ? { ...digest, skipped: 'disabled' } : digest;
  }
  if (canonicalAction === 'maintenance.digest.snooze') {
    const res = snoozeMaintenanceDigest(payload, opts);
    return { ...(await getScopedMaintenanceDigestAsync(payload, opts)), ...res };
  }
  if (canonicalAction === 'maintenance.conversations.archive') return archiveStaleConversations(payload, opts);
  if (canonicalAction === 'maintenance.conversations.unarchive') return unarchiveConversations(payload, opts);
  if (canonicalAction === 'maintenance.worktree.remove') return removeOrphanWorktree(payload, opts);
  if (canonicalAction === 'maintenance.item.dismiss') return dismissMaintenanceItem(payload, opts);
  if (canonicalAction === 'maintenance.receipt.record') return recordMaintenanceArchiveReceipt(payload, opts);
  return { ok: false, error: `unknown_maintenance_action:${action}` };
}
