/**
 * Hardened Git Worktree Discovery, Per-Conversation Pinning & Lifecycle Service.
 * Delegates pure Git worktree operations to `../shared/git-paths.mjs`
 * while managing daemon authorization, caches, stats gating, and per-conversation bindings.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  NATIVE_PROJECTS_DIR,
  STATE_DIR,
  readJsonOrFallback,
  setBounded,
  writeAtomicUtf8,
} from './env.mjs';
import {
  execGitAsync,
  invalidateOverviewGitCache,
  readOverviewGitStatusAsync,
} from './git-exec.mjs';
import {
  getRegisteredProjectDirs,
  resolveLocalProjectDir,
} from './projects.mjs';
import { resolveCanonicalRpcAction } from '../../studio/shared/rpc-contract.mjs';
import {
  ACTIVE_CID_TTL_MS,
  ALLOWED_WORKTREE_TYPES,
  WORKTREE_CID_RE as SAFE_CID_RE,
  SAFE_SLUG_RE,
  createRepoWorktreeCore,
  execGitAsyncWithRaw,
  getProtectedBranchesForRepo,
  findGitRootsNoSpawn,
  getRealPathPreserveCase,
  normalizeRealPath,
  parseWorktreeListPorcelainZ,
  removeRepoWorktreeCore,
  withFileLockAsync,
} from '../shared/git-paths.mjs';

export const CONV_WORKTREES_DIR = path.join(STATE_DIR, 'conv-worktrees');
export const PINS_FILE_NAME = 'pins.json';
export {
  ALLOWED_WORKTREE_TYPES,
  SAFE_CID_RE,
  SAFE_SLUG_RE,
  getRealPathPreserveCase,
  normalizeRealPath,
  parseWorktreeListPorcelainZ,
};

const MAX_HOOK_FILES = 64;
const WORKTREE_CACHE_TTL_MS = 5000;
const STATS_CONCURRENCY = 3;

const worktreeListCache = new Map();
const worktreeListInFlight = new Map();
const worktreeAheadCache = new Map();

function getPinsFilePath(convWtDir = CONV_WORKTREES_DIR) {
  return path.join(convWtDir, PINS_FILE_NAME);
}

function normalizePathBestEffort(p) {
  const raw = String(p || '').trim();
  if (!raw) return '';
  const resolved = path.resolve(raw);
  const realpathNative = fs.realpathSync.native || fs.realpathSync;
  const ci = process.platform === 'darwin' || process.platform === 'win32';
  try {
    const real = realpathNative(resolved);
    return ci ? real.toLowerCase() : real;
  } catch {}
  const suffix = [];
  let cur = resolved;
  while (cur && cur !== path.dirname(cur)) {
    try {
      const realBase = realpathNative(cur);
      const joined = suffix.length ? path.join(realBase, ...suffix.reverse()) : realBase;
      return ci ? joined.toLowerCase() : joined;
    } catch {}
    suffix.push(path.basename(cur));
    cur = path.dirname(cur);
  }
  return normalizeRealPath(resolved);
}

function buildTargetNormSet(paths) {
  const list = Array.isArray(paths) ? paths : [paths];
  const norms = new Set();
  for (const item of list) {
    const raw = String(item || '').trim();
    if (!raw) continue;
    const n1 = normalizeRealPath(raw);
    const n2 = normalizePathBestEffort(raw);
    if (n1) norms.add(n1);
    if (n2) norms.add(n2);
  }
  return norms;
}

function matchesTargetNormSet(candidatePath, targetNorms) {
  const raw = String(candidatePath || '').trim();
  if (!raw || targetNorms.size === 0) return false;
  return targetNorms.has(normalizeRealPath(raw)) || targetNorms.has(normalizePathBestEffort(raw));
}

export async function pruneWorktreeBindingsAsync(
  removedPaths,
  { convWtDir = CONV_WORKTREES_DIR, fsImpl = fs } = {}
) {
  const targetNorms = buildTargetNormSet(removedPaths);
  if (!convWtDir || targetNorms.size === 0) {
    return { ok: true, prunedPins: 0, prunedBindings: 0 };
  }
  try {
    if (!fsImpl.existsSync(convWtDir)) {
      return { ok: true, prunedPins: 0, prunedBindings: 0 };
    }
  } catch {
    return { ok: true, prunedPins: 0, prunedBindings: 0 };
  }

  let prunedPins = 0;
  let prunedBindings = 0;
  const readJson = (filePath) => {
    if (!fsImpl || fsImpl === fs) return readJsonOrFallback(filePath, null);
    try {
      return fsImpl.existsSync(filePath) ? JSON.parse(String(fsImpl.readFileSync(filePath, 'utf8') || '')) : null;
    } catch {
      return null;
    }
  };

  const pinsFile = getPinsFilePath(convWtDir);
  let hasPinsFile = false;
  try {
    hasPinsFile = Boolean(fsImpl.existsSync(pinsFile));
  } catch {}
  if (hasPinsFile) {
    try {
      await withFileLockAsync(
        pinsFile,
        async () => {
          const pinsDoc = readJson(pinsFile);
          if (!pinsDoc || typeof pinsDoc.pins !== 'object' || !pinsDoc.pins) return;
          let changed = false;
          const nextPins = { ...pinsDoc.pins };
          for (const [cidKey, pin] of Object.entries(nextPins)) {
            if (pin && pin.worktreePath && matchesTargetNormSet(pin.worktreePath, targetNorms)) {
              delete nextPins[cidKey];
              changed = true;
              prunedPins += 1;
            }
          }
          if (changed) {
            writeAtomicUtf8(pinsFile, `${JSON.stringify({ schema: 1, pins: nextPins }, null, 2)}\n`);
          }
        },
        { maxWaitMs: 1500, staleMs: 5000, busyError: 'pins_file_locked' }
      );
    } catch {}
  }

  try {
    const dirEntries = fsImpl.readdirSync(convWtDir, { withFileTypes: true });
    for (const ent of dirEntries) {
      const name = typeof ent === 'string' ? ent : ent?.name;
      if (!name || !name.endsWith('.json') || name === PINS_FILE_NAME) continue;
      if (typeof ent === 'object' && typeof ent.isFile === 'function' && !ent.isFile()) continue;
      const cid = name.slice(0, -'.json'.length);
      if (!SAFE_CID_RE.test(cid)) continue;
      const filePath = path.join(convWtDir, name);
      const data = readJson(filePath);
      if (data && typeof data === 'object' && typeof data.worktreePath === 'string' && matchesTargetNormSet(data.worktreePath, targetNorms)) {
        try {
          fsImpl.rmSync(filePath, { force: true });
          prunedBindings += 1;
        } catch {}
      }
    }
  } catch {}

  return { ok: true, prunedPins, prunedBindings };
}

export function extractNativeProjectFolderUris(record) {
  const uris = [];
  if (!record || typeof record !== 'object') return uris;
  if (Array.isArray(record.folderUris)) uris.push(...record.folderUris);
  const resources = Array.isArray(record.projectResources?.resources) ? record.projectResources.resources : [];
  for (const res of resources) {
    if (!res || typeof res !== 'object') continue;
    for (const candidate of [res, res.gitFolder, res.folder, res.workspace]) {
      if (!candidate || typeof candidate !== 'object') continue;
      for (const key of ['folderUri', 'workspaceFolderAbsoluteUri', 'uri', 'dirPath', 'path']) {
        if (typeof candidate[key] === 'string' && candidate[key].trim()) {
          uris.push(candidate[key].trim());
        }
      }
    }
  }
  return uris;
}

export function getAuthorizedProjectDirs({ nativeProjectsDir = NATIVE_PROJECTS_DIR } = {}) {
  const byNorm = new Map();
  const addDir = (raw) => {
    const resolved = resolveLocalProjectDir(raw);
    if (!resolved) return;
    const norm = normalizeRealPath(resolved);
    if (!byNorm.has(norm)) byNorm.set(norm, getRealPathPreserveCase(resolved));
  };

  for (const d of getRegisteredProjectDirs()) {
    addDir(d);
  }

  try {
    const entries = fs.readdirSync(nativeProjectsDir, { withFileTypes: true });
    for (const ent of entries) {
      if ((!ent.isFile() && !ent.isSymbolicLink()) || !ent.name.endsWith('.json')) continue;
      const rec = readJsonOrFallback(path.join(nativeProjectsDir, ent.name), null);
      for (const uri of extractNativeProjectFolderUris(rec)) {
        addDir(uri);
      }
    }
  } catch {}

  return Array.from(byNorm.values());
}

export function isAuthorizedProjectDir(absDir, opts = {}) {
  if (!absDir) return false;
  if (Array.isArray(opts.authorizedDirs)) {
    const targetNorm = normalizeRealPath(absDir);
    return opts.authorizedDirs.some((d) => normalizeRealPath(d) === targetNorm);
  }
  const targetNorm = normalizeRealPath(absDir);
  return getAuthorizedProjectDirs(opts).some((d) => normalizeRealPath(d) === targetNorm);
}

export function loadConversationWorktreeMap({ convWtDir = CONV_WORKTREES_DIR } = {}) {
  const hooksByCid = {};
  const pinsByCid = {};
  const entries = {};
  const hookFiles = [];

  try {
    const dirEntries = fs.readdirSync(convWtDir, { withFileTypes: true });
    for (const ent of dirEntries) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      if (ent.name === PINS_FILE_NAME) continue;
      const cid = ent.name.slice(0, -'.json'.length);
      if (!SAFE_CID_RE.test(cid)) continue;
      const filePath = path.join(convWtDir, ent.name);
      const data = readJsonOrFallback(filePath, null);
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(filePath).mtimeMs || 0;
      } catch {}
      if (!data || typeof data !== 'object' || typeof data.worktreePath !== 'string' || !data.worktreePath.trim()) {
        continue;
      }
      const updatedAt = Number(data.updatedAt) || Math.floor(mtimeMs) || 0;
      const rec = {
        cid,
        worktreePath: data.worktreePath.trim(),
        branch: String(data.branch || '').trim(),
        repoRoot: String(data.repoRoot || '').trim(),
        source: 'hook',
        updatedAt,
      };
      hooksByCid[cid] = rec;
      entries[cid] = rec;
      hookFiles.push({ filePath, sortTs: updatedAt || mtimeMs });
    }
  } catch {}

  if (hookFiles.length > MAX_HOOK_FILES) {
    hookFiles.sort((a, b) => a.sortTs - b.sortTs);
    const excess = hookFiles.length - MAX_HOOK_FILES;
    for (let i = 0; i < excess; i += 1) {
      try {
        fs.rmSync(hookFiles[i].filePath, { force: true });
      } catch {}
    }
  }

  const pinsDoc = readJsonOrFallback(getPinsFilePath(convWtDir), null);
  const rawPins = pinsDoc && typeof pinsDoc.pins === 'object' && pinsDoc.pins ? pinsDoc.pins : {};
  for (const [cid, pin] of Object.entries(rawPins)) {
    if (!SAFE_CID_RE.test(cid)) continue;
    if (!pin || typeof pin !== 'object' || typeof pin.worktreePath !== 'string' || !pin.worktreePath.trim()) {
      continue;
    }
    const rec = {
      cid,
      worktreePath: pin.worktreePath.trim(),
      branch: String(pin.branch || '').trim(),
      repoRoot: String(pin.repoRoot || '').trim(),
      source: 'manual',
      updatedAt: Number(pin.updatedAt) || 0,
    };
    pinsByCid[cid] = rec;
    entries[cid] = rec;
  }

  return { ok: true, entries, hooksByCid, pinsByCid };
}

async function mapWithConcurrency(items, limit, fn) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

async function readAheadBehindAsync(wtDir, baseBranch, { force = false } = {}) {
  if (!wtDir || !baseBranch) return { ahead: 0, behind: 0 };
  const key = `${normalizeRealPath(wtDir)}::${baseBranch}`;
  const now = Date.now();
  const cached = worktreeAheadCache.get(key);
  if (!force && cached && now - cached.ts < WORKTREE_CACHE_TTL_MS) {
    return cached.val;
  }
  const prevGood = cached?.val || { ahead: 0, behind: 0 };
  const out = await execGitAsync(wtDir, ['rev-list', '--left-right', '--count', `${baseBranch}...HEAD`], 1000);
  if (out !== null) {
    const parts = out.trim().split(/\s+/);
    const behind = parseInt(parts[0], 10);
    const ahead = parseInt(parts[1], 10);
    const val = {
      ahead: Number.isFinite(ahead) ? ahead : 0,
      behind: Number.isFinite(behind) ? behind : 0,
    };
    setBounded(worktreeAheadCache, key, { ts: Date.now(), val }, 64);
    return val;
  }
  return prevGood;
}

async function fetchBaseWorktreeListAsync(absDir, { force = false } = {}) {
  const repoKey = normalizeRealPath(absDir);
  if (!force) {
    const cached = worktreeListCache.get(repoKey);
    if (cached && Date.now() - cached.ts < WORKTREE_CACHE_TTL_MS) {
      return cached.entries;
    }
  }
  if (worktreeListInFlight.has(repoKey)) {
    return worktreeListInFlight.get(repoKey);
  }
  const prevGood = worktreeListCache.get(repoKey)?.entries || null;

  const task = (async () => {
    let entries = [];
    const fsGit = findGitRootsNoSpawn(absDir);
    const out = await execGitAsync(absDir, ['worktree', 'list', '--porcelain', '-z'], 2500);
    if (out !== null) {
      const prot = getProtectedBranchesForRepo(fsGit?.commonDir || '');
      entries = parseWorktreeListPorcelainZ(out, prot);
      setBounded(worktreeListCache, repoKey, { ts: Date.now(), entries }, 32);
    } else if (prevGood && prevGood.length > 0) {
      entries = prevGood;
      setBounded(worktreeListCache, repoKey, { ts: Date.now(), entries }, 32);
    } else if (!fsGit) {
      setBounded(worktreeListCache, repoKey, { ts: Date.now(), entries }, 32);
    }
    return entries;
  })().finally(() => {
    worktreeListInFlight.delete(repoKey);
  });

  worktreeListInFlight.set(repoKey, task);
  return task;
}

export function invalidateWorktreeListCache(dirPath = '') {
  if (dirPath) {
    worktreeListCache.delete(normalizeRealPath(dirPath));
  } else {
    worktreeListCache.clear();
  }
}

const runningStatsLists = new Map();

export async function listRepoWorktreesAsync(rawDir, options = {}) {
  const absDir = resolveLocalProjectDir(rawDir);
  if (!absDir) {
    return { ok: false, error: 'invalid_project_dir', mainDirPath: '', baseBranch: '', worktrees: [] };
  }
  if (!options.includeStats) return buildWorktreeList(absDir, options);
  const key = JSON.stringify([absDir, options.convWtDir || CONV_WORKTREES_DIR, Boolean(options.force)]);
  if (runningStatsLists.has(key)) return runningStatsLists.get(key);
  const task = buildWorktreeList(absDir, options).finally(() => runningStatsLists.delete(key));
  runningStatsLists.set(key, task);
  return task;
}

async function buildWorktreeList(absDir, { force = false, includeStats = false, activeWorktreePath = '', convWtDir = CONV_WORKTREES_DIR }) {
  const baseEntries = await fetchBaseWorktreeListAsync(absDir, { force });
  const mainEntry = baseEntries.find((w) => w.isMain) || baseEntries[0] || null;
  const mainDirPath = mainEntry ? mainEntry.realPath : getRealPathPreserveCase(absDir);
  const baseBranch = mainEntry && mainEntry.branch && !mainEntry.detached ? mainEntry.branch : 'main';

  const convMap = loadConversationWorktreeMap({ convWtDir });
  const now = Date.now();

  const boundByNorm = new Map();
  for (const rec of Object.values(convMap.entries)) {
    const wtNorm = normalizeRealPath(rec.worktreePath);
    if (!boundByNorm.has(wtNorm)) boundByNorm.set(wtNorm, []);
    boundByNorm.get(wtNorm).push({
      cid: rec.cid,
      source: rec.source,
      updatedAt: rec.updatedAt || 0,
      branch: rec.branch || '',
    });
  }

  const activeNorm = activeWorktreePath ? normalizeRealPath(activeWorktreePath) : '';

  const enriched = baseEntries.map((entry) => {
    const norm = normalizeRealPath(entry.realPath);
    const bound = boundByNorm.get(norm) || [];
    const recentNonMain =
      !entry.isMain
        ? bound.filter((b) => b.updatedAt > 0 && now - b.updatedAt <= ACTIVE_CID_TTL_MS).map((b) => b.cid)
        : [];
    const collisionCids = recentNonMain.length >= 2 ? recentNonMain : [];
    return Object.assign({}, entry, {
      boundCids: bound,
      collisionCids,
      git: null,
      ahead: 0,
      behind: 0,
    });
  });

  const targetsForStats = enriched.filter((w) => {
    if (w.bare || w.prunable) return false;
    if (includeStats) return true;
    return Boolean(activeNorm && normalizeRealPath(w.realPath) === activeNorm);
  });

  if (targetsForStats.length > 0) {
    await mapWithConcurrency(targetsForStats, STATS_CONCURRENCY, async (wt) => {
      const git = await readOverviewGitStatusAsync(wt.realPath, { force });
      wt.git = git || null;
      if (includeStats && !wt.isMain && wt.branch && baseBranch && wt.branch !== baseBranch) {
        const { ahead, behind } = await readAheadBehindAsync(wt.realPath, baseBranch, { force });
        wt.ahead = ahead;
        wt.behind = behind;
      }
    });
  }

  return {
    ok: true,
    mainDirPath,
    baseBranch,
    worktrees: enriched,
  };
}

export async function resolveConversationWorktreeAsync(
  projectDir,
  cid,
  { force = false, convWtDir = CONV_WORKTREES_DIR } = {}
) {
  const absDir = resolveLocalProjectDir(projectDir);
  if (!absDir) {
    return {
      ok: false,
      worktreePath: '',
      branch: '',
      isWorktree: false,
      source: 'default',
      mainDirPath: '',
      worktreeCount: 0,
      collisionCids: [],
    };
  }

  const listRes = await listRepoWorktreesAsync(absDir, { force, includeStats: false, convWtDir });
  const mainEntry = listRes.worktrees.find((w) => w.isMain) || listRes.worktrees[0] || null;
  const mainDirPath = listRes.mainDirPath || getRealPathPreserveCase(absDir);
  const worktreeCount = listRes.worktrees.length;

  const cleanCid = String(cid || '').trim();
  if (!SAFE_CID_RE.test(cleanCid)) {
    return {
      ok: true,
      worktreePath: mainDirPath,
      branch: mainEntry?.branch || '',
      isWorktree: false,
      source: 'default',
      mainDirPath,
      worktreeCount,
      collisionCids: [],
    };
  }

  const convMap = loadConversationWorktreeMap({ convWtDir });
  for (const rec of [convMap.pinsByCid?.[cleanCid], convMap.hooksByCid?.[cleanCid]]) {
    if (!rec || !rec.worktreePath) continue;
    const recNorm = normalizeRealPath(rec.worktreePath);
    const matched = listRes.worktrees.find((w) => !w.prunable && normalizeRealPath(w.realPath) === recNorm);
    if (matched) {
      return {
        ok: true,
        worktreePath: matched.realPath,
        branch: matched.branch || (matched.detached ? 'HEAD' : '') || rec.branch || '',
        isWorktree: !matched.isMain,
        source: rec.source,
        mainDirPath,
        worktreeCount,
        collisionCids: matched.collisionCids.filter((id) => id !== cleanCid),
      };
    }
  }

  return {
    ok: true,
    worktreePath: mainDirPath,
    branch: mainEntry?.branch || '',
    isWorktree: false,
    source: 'default',
    mainDirPath,
    worktreeCount,
    collisionCids: [],
  };
}

export async function setConversationWorktreeBindingAsync(
  projectDir,
  cid,
  worktreePath = '',
  { convWtDir = CONV_WORKTREES_DIR } = {}
) {
  const cleanCid = String(cid || '').trim();
  if (!SAFE_CID_RE.test(cleanCid)) {
    return { ok: false, error: 'invalid_conversation_id' };
  }
  const absDir = resolveLocalProjectDir(projectDir);
  if (!absDir) {
    return { ok: false, error: 'invalid_project_dir' };
  }

  const pinsFile = getPinsFilePath(convWtDir);
  const rawTarget = String(worktreePath || '').trim();
  if (!rawTarget) {
    const locked = await withFileLockAsync(
      pinsFile,
      async () => {
        const existingDoc = readJsonOrFallback(pinsFile, null);
        const pins = existingDoc && typeof existingDoc.pins === 'object' && existingDoc.pins ? { ...existingDoc.pins } : {};
        delete pins[cleanCid];
        writeAtomicUtf8(pinsFile, `${JSON.stringify({ schema: 1, pins }, null, 2)}\n`);
      },
      { maxWaitMs: 1500, staleMs: 5000, busyError: 'pins_file_locked' }
    );
    if (!locked.ok) return { ok: false, error: locked.error || 'pins_file_locked' };
    return { ok: true, cid: cleanCid, mode: 'auto', worktreePath: '' };
  }

  const listRes = await listRepoWorktreesAsync(absDir, { force: true, convWtDir });
  const targetNorm = normalizeRealPath(rawTarget);
  const matched = listRes.worktrees.find((w) => !w.prunable && normalizeRealPath(w.realPath) === targetNorm);
  if (!matched) {
    return { ok: false, error: 'worktree_not_found' };
  }

  const resolvedBranch = matched.branch || (matched.detached ? 'HEAD' : '');
  const repoRoot = listRes.mainDirPath || getRealPathPreserveCase(absDir);
  const locked = await withFileLockAsync(
    pinsFile,
    async () => {
      const existingDoc = readJsonOrFallback(pinsFile, null);
      const pins = existingDoc && typeof existingDoc.pins === 'object' && existingDoc.pins ? { ...existingDoc.pins } : {};
      pins[cleanCid] = {
        worktreePath: matched.realPath,
        branch: resolvedBranch,
        repoRoot,
        updatedAt: Date.now(),
      };
      writeAtomicUtf8(pinsFile, `${JSON.stringify({ schema: 1, pins }, null, 2)}\n`);
    },
    { maxWaitMs: 1500, staleMs: 5000, busyError: 'pins_file_locked' }
  );
  if (!locked.ok) return { ok: false, error: locked.error || 'pins_file_locked' };
  return {
    ok: true,
    cid: cleanCid,
    mode: 'manual',
    worktreePath: matched.realPath,
    branch: resolvedBranch,
  };
}

export async function createRepoWorktreeAsync(
  projectDir,
  {
    type = 'feat',
    slug = '',
    branch = '',
    baseBranch = '',
    cid = '',
    allowGenericBranch = false,
    allowUnregistered = false,
    authorizedDirs = null,
    nativeProjectsDir = NATIVE_PROJECTS_DIR,
    convWtDir = CONV_WORKTREES_DIR,
  } = {}
) {
  const absProj = resolveLocalProjectDir(projectDir);
  if (!absProj) return { ok: false, error: 'invalid_project_dir' };
  if (!allowUnregistered && !isAuthorizedProjectDir(absProj, { authorizedDirs, nativeProjectsDir })) {
    return { ok: false, error: 'unregistered_project_dir' };
  }

  const listRes = await listRepoWorktreesAsync(absProj, { force: true, convWtDir });
  const mainEntry = listRes.worktrees.find((w) => w.isMain) || null;
  if (!mainEntry) return { ok: false, error: 'not_git_repo' };
  const mainReal = getRealPathPreserveCase(mainEntry.realPath);

  const created = await createRepoWorktreeCore(mainEntry, {
    type,
    slug,
    branch,
    baseBranch,
    allowGenericBranch,
  });
  if (!created.ok) return created;

  invalidateWorktreeListCache(mainReal);
  invalidateOverviewGitCache(created.worktreePath);

  if (SAFE_CID_RE.test(String(cid || '').trim())) {
    await setConversationWorktreeBindingAsync(mainReal, cid, created.worktreePath, { convWtDir });
  }

  return created;
}

export async function removeRepoWorktreeAsync(
  projectDir,
  {
    worktreePath = '',
    deleteBranch = false,
    forceActive = false,
    forceDirty = false,
    callerCid = '',
    allowUnregistered = false,
    authorizedDirs = null,
    nativeProjectsDir = NATIVE_PROJECTS_DIR,
    convWtDir = CONV_WORKTREES_DIR,
  } = {}
) {
  const absProj = resolveLocalProjectDir(projectDir);
  if (!absProj) return { ok: false, error: 'invalid_project_dir' };
  if (!allowUnregistered && !isAuthorizedProjectDir(absProj, { authorizedDirs, nativeProjectsDir })) {
    return { ok: false, error: 'unregistered_project_dir' };
  }

  const listRes = await listRepoWorktreesAsync(absProj, { force: true, convWtDir });
  const mainEntry = listRes.worktrees.find((w) => w.isMain) || null;
  if (!mainEntry) return { ok: false, error: 'not_git_repo' };
  const mainReal = getRealPathPreserveCase(mainEntry.realPath);

  const removed = await removeRepoWorktreeCore(mainEntry, listRes.worktrees, {
    worktreePath,
    deleteBranch,
    forceActive,
    forceDirty: Boolean(forceDirty),
    callerCid,
    baseBranch: listRes.baseBranch || '',
  });
  if (!removed.ok) return removed;

  // Clean up any manual pins and hook bindings pointing to the removed worktree
  await pruneWorktreeBindingsAsync([removed.removedPath, worktreePath], { convWtDir });

  invalidateWorktreeListCache(mainReal);
  invalidateOverviewGitCache(removed.removedPath);

  return removed;
}

export async function collectAuthorizedWorktreeRootsAsync(extraProjectDir = '', opts = {}) {
  const roots = new Set();
  const dirs = getAuthorizedProjectDirs(opts);
  if (extraProjectDir && isAuthorizedProjectDir(extraProjectDir, opts)) {
    dirs.push(extraProjectDir);
  }
  for (const d of dirs) {
    const listRes = await listRepoWorktreesAsync(d, { includeStats: false, convWtDir: opts.convWtDir });
    if (!listRes.ok) continue;
    for (const wt of listRes.worktrees) {
      if (wt.realPath && !wt.prunable) roots.add(wt.realPath);
    }
  }
  return Array.from(roots);
}

export async function isAuthorizedWorktreePathAsync(candidateDir, opts = {}) {
  if (!candidateDir) return false;
  const candNorm = normalizeRealPath(candidateDir);
  const roots = await collectAuthorizedWorktreeRootsAsync('', opts);
  return roots.some((r) => normalizeRealPath(r) === candNorm);
}

export async function handleWorktreeRpc(action, payload = {}, opts = {}) {
  const canonicalAction = resolveCanonicalRpcAction(action);
  if (canonicalAction === 'git.worktree.list') {
    return listRepoWorktreesAsync(payload?.dirPath, {
      force: Boolean(payload?.force),
      includeStats: Boolean(payload?.includeStats),
      activeWorktreePath: typeof payload?.activeWorktreePath === 'string' ? payload.activeWorktreePath : '',
      convWtDir: opts.convWtDir || CONV_WORKTREES_DIR,
    });
  }
  if (canonicalAction === 'git.worktreeBindings.get') {
    return loadConversationWorktreeMap({ convWtDir: opts.convWtDir || CONV_WORKTREES_DIR });
  }
  if (canonicalAction === 'git.worktreeBinding.set') {
    return setConversationWorktreeBindingAsync(payload?.dirPath, payload?.cid, payload?.worktreePath || '', {
      convWtDir: opts.convWtDir || CONV_WORKTREES_DIR,
    });
  }
  if (canonicalAction === 'git.worktree.create') {
    return createRepoWorktreeAsync(payload?.dirPath, {
      type: payload?.type,
      slug: payload?.slug,
      branch: payload?.branch,
      baseBranch: payload?.baseBranch,
      cid: payload?.cid,
      allowUnregistered: false,
      authorizedDirs: opts.authorizedDirs || null,
      nativeProjectsDir: opts.nativeProjectsDir || NATIVE_PROJECTS_DIR,
      convWtDir: opts.convWtDir || CONV_WORKTREES_DIR,
    });
  }
  if (canonicalAction === 'git.worktree.remove') {
    return removeRepoWorktreeAsync(payload?.dirPath, {
      worktreePath: payload?.worktreePath,
      deleteBranch: Boolean(payload?.deleteBranch),
      forceActive: false,
      callerCid: payload?.cid || '',
      allowUnregistered: false,
      authorizedDirs: opts.authorizedDirs || null,
      nativeProjectsDir: opts.nativeProjectsDir || NATIVE_PROJECTS_DIR,
      convWtDir: opts.convWtDir || CONV_WORKTREES_DIR,
    });
  }
  return null;
}
