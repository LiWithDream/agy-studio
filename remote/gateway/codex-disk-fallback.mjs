/**
 * MAGA Remote Gateway — Read-Only Disk Fallback for Codex (~/.codex/ SQLite + global-state + rollout JSONL)
 * Zero third-party dependencies (Node >= 22 built-ins: node:sqlite, node:fs, node:path, node:os).
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isInternalCodexThread } from './codex-thread-visibility.mjs';
import {
  BLOCKED_BROWSE_NAMES, CODEX_PINNED_SECTION_ID, SENSITIVE_GIT_FILE_RE, buildProjectPathIndex,
  extractCodexReferencedFilePaths, formatShortPath, isBlockedSystemDir, isPathInsideDir, isPinnedSection,
  isUncOrDevicePath, matchProjectByCwd, matchReferencedFilePath, mergeAnsweredQuestionsIntoSteps, normalizePathKey,
  normalizeSandboxPolicy, normalizeSqlProjectRow, normalizeSqlThreadRow, normalizeSqlTurnRow, normalizeThread,
  normalizeTurnItemsToSteps, parseGitStatusAndLog,
} from './codex-normalizer.mjs';
import {
  readJsonFileSafe, readRolloutTurnsTail, findRolloutUnderSessions, parseRolloutAnsweredQuestions,
  parseRolloutTokenUsageTail,
} from './codex-rollouts.mjs';

const MAX_ROLLOUT_QA_BYTES = 32 * 1024 * 1024;
const MAX_ROLLOUT_QA_CACHE = 64;
const HISTORY_COUNTS_CACHE_TTL_MS = 30_000;
const PENDING_SCAN_CACHE_TTL_MS = 30_000;
const EXPANDED_PROJECT_PREFIX = 'sidebar-project-expanded-v1-codex:';
const THREAD_COLS = [
  'id', 'rollout_path', 'created_at', 'updated_at', 'created_at_ms', 'updated_at_ms',
  'recency_at', 'recency_at_ms', 'cwd', 'title', 'name', 'preview', 'first_user_message',
  'archived', 'is_pinned', 'thread_section_id', 'project_id', 'model', 'reasoning_effort', 'model_provider',
  'thread_source', 'source', 'originator', 'git_branch', 'tokens_used', 'ephemeral',
];

const toCount = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : 0);

export function resolveCodexHome({ codexHome = '', env = process.env } = {}) {
  const explicit = typeof codexHome === 'string' ? codexHome.trim() : '';
  if (explicit) return path.resolve(explicit);
  const fromEnv = typeof env?.CODEX_HOME === 'string' ? env.CODEX_HOME.trim() : '';
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(os.homedir(), '.codex');
}

function openReadOnlySqlite(dbPath) {
  if (!dbPath) return null;
  const st = fs.statSync(dbPath, { throwIfNoEntry: false });
  if (!st || !st.isFile()) return null;
  const lst = fs.lstatSync(dbPath);
  if (lst.isSymbolicLink()) return null;
  // Never pass ?immutable=1 when -wal may be active; open strictly { readOnly: true }.
  return new DatabaseSync(dbPath, { readOnly: true, timeout: 250 });
}

function getTableColumns(db, tableName) {
  try {
    const rows = db.prepare(`PRAGMA table_info(${tableName})`).all();
    return new Set(rows.map((r) => String(r?.name || '')).filter(Boolean));
  } catch {
    return new Set();
  }
}

export function ensureGitExclude(projectCwd, uploadSubdir) {
  try {
    const dotGit = path.join(projectCwd, '.git');
    if (!fs.existsSync(dotGit)) return;
    const st = fs.lstatSync(dotGit);
    const gitDir = st.isFile()
      ? path.resolve(projectCwd, (/^gitdir:\s*(.+)$/im.exec(fs.readFileSync(dotGit, 'utf8'))?.[1] || '').trim())
      : (st.isDirectory() ? dotGit : '');
    if (!gitDir) return;
    const infoDir = path.join(gitDir, 'info');
    fs.mkdirSync(infoDir, { recursive: true });
    const excludeFile = path.join(infoDir, 'exclude');
    const rule = `${String(uploadSubdir || '.agy-codex-uploads').replace(/[\\/]+/g, '').trim()}/`;
    const cur = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
    if (!cur.split(/\r?\n/).some((l) => l.trim() === rule || l.trim() === `/${rule}`)) {
      fs.appendFileSync(excludeFile, `${cur && !cur.endsWith('\n') ? '\n' : ''}${rule}\n`, 'utf8');
    }
  } catch {}
}

export function prepareThreadUploadDir(threadId, projectCwd, uploadSubdir = '.agy-codex-uploads') {
  if (!projectCwd) throw Object.assign(new Error('thread_cwd_missing'), { code: 'thread_cwd_missing' });
  const cwdReal = fs.realpathSync(path.resolve(projectCwd));
  const uploadRoot = path.join(cwdReal, uploadSubdir);
  fs.mkdirSync(uploadRoot, { recursive: true });
  if (fs.lstatSync(uploadRoot).isSymbolicLink()) throw Object.assign(new Error('upload_dir_forbidden'), { code: 'upload_dir_forbidden' });
  const threadDir = path.join(uploadRoot, String(threadId).replace(/[^A-Za-z0-9._-]/g, '_'));
  fs.mkdirSync(threadDir, { recursive: true });
  if (fs.lstatSync(threadDir).isSymbolicLink()) throw Object.assign(new Error('upload_dir_forbidden'), { code: 'upload_dir_forbidden' });
  const threadDirReal = fs.realpathSync(threadDir);
  if (!isPathInsideDir(cwdReal, threadDirReal)) throw Object.assign(new Error('upload_dir_forbidden'), { code: 'upload_dir_forbidden' });
  ensureGitExclude(cwdReal, uploadSubdir);
  return threadDirReal;
}

export function createCodexPrefsStore(prefsFile, readJsonSafeFn, writeJsonAtomicFn) {
  const readPrefsSafe = () => {
    const raw = readJsonSafeFn(prefsFile, {});
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  };
  const writePrefsPatch = (mutator) => {
    try {
      const next = { ...readPrefsSafe() };
      mutator(next);
      writeJsonAtomicFn(prefsFile, next, { mode: 0o600, dirMode: 0o700 });
      return true;
    } catch { return false; }
  };
  return {
    readPrefsSafe,
    loadUnreadSet: () => {
      const p = readPrefsSafe();
      return new Set(Array.isArray(p.unreadThreadIds) ? p.unreadThreadIds.map(String) : []);
    },
    saveUnreadFallback: (threadId, unread) => {
      const tid = String(threadId || '').trim();
      if (!tid) return;
      writePrefsPatch((p) => {
        const cur = Array.isArray(p.unreadThreadIds) ? p.unreadThreadIds.map(String) : [];
        p.unreadThreadIds = [...cur.filter((id) => id !== tid), ...(unread ? [tid] : [])];
      });
    },
  };
}

export function createCodexDiskFallback({
  codexHome = '',
  env = process.env,
  now = Date.now,
} = {}) {
  const makePendingCache = () => ({ path: '', mtimeMs: 0, size: 0, walMtimeMs: 0, walSize: 0, limit: 0, checkedAt: 0, data: null, byThread: new Map() });
  let countsCache = { path: '', mtimeMs: 0, walMtimeMs: 0, checkedAt: 0, data: new Map() };
  let asyncCache = makePendingCache();
  let planCache = makePendingCache();
  let hintsCache = { path: '', mtimeMs: 0, checkedAt: 0, data: null };
  const rolloutQaCache = new Map();
  const rolloutUsageCache = new Map();
  const threadRefVerifyCache = new Map();

  const getHome = () => resolveCodexHome({ codexHome, env });
  const getStateDbPath = () => path.join(getHome(), 'state_5.sqlite');
  const getHistoryDbPath = () => path.join(getHome(), 'thread_history_1.sqlite');
  const getGlobalStatePath = () => path.join(getHome(), '.codex-global-state.json');

  function invalidateCountsCache() {
    countsCache = { path: '', mtimeMs: 0, walMtimeMs: 0, checkedAt: 0, data: new Map() };
    asyncCache = makePendingCache();
    planCache = makePendingCache();
    rolloutQaCache.clear();
    rolloutUsageCache.clear();
  }

  function invalidateGlobalStateCache() {
    hintsCache = { path: '', mtimeMs: 0, checkedAt: 0, raw: null };
  }

  function readGlobalState(knownProjectIds = null) {
    const empty = {
      pinnedIds: new Set(),
      assignedByThread: new Map(),
      projectlessIds: new Set(),
      rootHintByThread: new Map(),
      legacyToApp: new Map(),
      expandedByProjectId: new Map(),
      raw: null,
    };
    const stateFile = getGlobalStatePath();
    const ts = now();
    const st = fs.statSync(stateFile, { throwIfNoEntry: false });
    if (!st || !st.isFile()) return empty;

    let raw;
    if (
      hintsCache.path === stateFile &&
      hintsCache.mtimeMs === Number(st.mtimeMs || 0) &&
      ts - hintsCache.checkedAt < 5000 &&
      hintsCache.raw
    ) {
      raw = hintsCache.raw;
    } else {
      raw = readJsonFileSafe(stateFile);
      if (!raw) return empty;
      hintsCache = { path: stateFile, mtimeMs: Number(st.mtimeMs || 0), checkedAt: ts, raw };
    }

    const pinnedIds = new Set(Array.isArray(raw['pinned-thread-ids']) ? raw['pinned-thread-ids'].map(String) : []);
    const legacyToAppServer = new Map();
    const mapByHost = raw['app-server-project-id-by-legacy-project-id-by-host'];
    if (mapByHost && typeof mapByHost === 'object') {
      for (const hostMap of Object.values(mapByHost)) {
        if (!hostMap || typeof hostMap !== 'object') continue;
        for (const [legacyId, appId] of Object.entries(hostMap)) {
          if (legacyId && typeof appId === 'string' && appId.trim()) legacyToAppServer.set(legacyId, appId.trim());
        }
      }
    }

    const assignedByThread = new Map();
    const rawAssigns = raw['thread-project-assignments'];
    if (rawAssigns && typeof rawAssigns === 'object') {
      for (const [tid, assign] of Object.entries(rawAssigns)) {
        if (!tid || !assign || typeof assign !== 'object') continue;
        if (assign.projectKind && assign.projectKind !== 'local') continue;
        const rawPid = String(assign.projectId || '').trim();
        if (!rawPid) continue;
        const resolvedPid = legacyToAppServer.get(rawPid) || rawPid;
        if (!knownProjectIds || knownProjectIds.size === 0 || knownProjectIds.has(resolvedPid)) {
          assignedByThread.set(tid, resolvedPid);
        }
      }
    }

    const projectlessIds = new Set(Array.isArray(raw['projectless-thread-ids']) ? raw['projectless-thread-ids'].map(String) : []);
    const rootHintByThread = new Map();
    const rawHints = raw['thread-workspace-root-hints'];
    if (rawHints && typeof rawHints === 'object') {
      for (const [tid, p] of Object.entries(rawHints)) {
        if (tid && typeof p === 'string' && p.trim()) rootHintByThread.set(tid, p.trim());
      }
    }

    const topRootsSet = new Set(
      (Array.isArray(raw['active-workspace-roots']) ? raw['active-workspace-roots'] : [])
        .map(normalizePathKey)
        .filter(Boolean)
    );
    const activeOwnerId = typeof raw['electron-renderer-content-owner'] === 'string'
      ? raw['electron-renderer-content-owner'].trim()
      : '';
    const ownerCandidates = [];
    for (const [k, v] of Object.entries(raw)) {
      if (!k.startsWith('electron-owner-atoms:') || !v || typeof v !== 'object' || Array.isArray(v)) continue;
      const ownerId = k.slice('electron-owner-atoms:'.length);
      let sidebarCount = 0;
      for (const sk of Object.keys(v)) {
        if (sk.startsWith(EXPANDED_PROJECT_PREFIX)) sidebarCount += 1;
      }
      const ownerRootsRaw = Array.isArray(v['active-workspace-roots'])
        ? v['active-workspace-roots']
        : raw[`electron-owner-value:active-workspace-roots:${ownerId}`];
      const ownerRoots = Array.isArray(ownerRootsRaw) ? ownerRootsRaw.map(normalizePathKey).filter(Boolean) : [];
      const matchesRoots = topRootsSet.size > 0 && ownerRoots.some((r) => topRootsSet.has(r));
      const matchesOwner = Boolean(activeOwnerId && ownerId === activeOwnerId);
      ownerCandidates.push({ ownerId, atoms: v, sidebarCount, matchesRoots, matchesOwner });
    }
    const accountOwners = ownerCandidates.filter((c) => c.ownerId !== 'signed-out');
    const pool = accountOwners.length > 0 ? accountOwners : ownerCandidates;
    pool.sort((a, b) => {
      if (a.matchesRoots !== b.matchesRoots) return Number(b.matchesRoots) - Number(a.matchesRoots);
      if (a.matchesOwner !== b.matchesOwner) return Number(b.matchesOwner) - Number(a.matchesOwner);
      return b.sidebarCount - a.sidebarCount;
    });
    const chosenAtoms = pool[0]?.atoms || null;
    const expandedByProjectId = new Map();
    if (chosenAtoms) {
      for (const [sk, sv] of Object.entries(chosenAtoms)) {
        if (!sk.startsWith(EXPANDED_PROJECT_PREFIX) || typeof sv !== 'boolean') continue;
        const legacyId = sk.slice(EXPANDED_PROJECT_PREFIX.length).trim();
        if (!legacyId) continue;
        expandedByProjectId.set(legacyId, sv);
        const appId = legacyToAppServer.get(legacyId);
        if (appId) expandedByProjectId.set(appId, sv);
      }
    }

    return {
      pinnedIds,
      assignedByThread,
      projectlessIds,
      rootHintByThread,
      legacyToApp: legacyToAppServer,
      expandedByProjectId,
      raw,
    };
  }

  function getThreadHistoryCounts(threadId) {
    const tid = String(threadId || '').trim();
    if (!tid) return null;
    const dbPath = getHistoryDbPath();
    let db = null;
    try {
      const dbSt = fs.statSync(dbPath, { throwIfNoEntry: false });
      if (!dbSt || !dbSt.isFile()) return null;
      db = openReadOnlySqlite(dbPath);
      if (!db) return null;
      let stepCount = 0;
      let turnCount = 0;
      try {
        let row = null;
        try {
          row = db.prepare('SELECT COUNT(*) AS c FROM thread_items INDEXED BY idx_thread_items_page WHERE thread_id = ?').get(tid);
        } catch {
          row = db.prepare('SELECT COUNT(*) AS c FROM thread_items WHERE thread_id = ?').get(tid);
        }
        stepCount = toCount(row?.c);
      } catch {}
      try {
        const row = db.prepare('SELECT COUNT(*) AS c FROM thread_turns WHERE thread_id = ?').get(tid);
        turnCount = toCount(row?.c);
      } catch {}
      return { stepCount, turnCount };
    } catch {
      return null;
    } finally {
      try { db?.close(); } catch {}
    }
  }

  function loadHistoryCounts(threadIds = null) {
    const dbPath = getHistoryDbPath();
    const ts = now();
    let db = null;
    try {
      const dbSt = fs.statSync(dbPath, { throwIfNoEntry: false });
      if (!dbSt || !dbSt.isFile()) {
        if (countsCache.path === dbPath) invalidateCountsCache();
        return new Map();
      }
      const walSt = fs.statSync(`${dbPath}-wal`, { throwIfNoEntry: false });
      const mtimeMs = Number(dbSt.mtimeMs || 0);
      const walMtimeMs = walSt && walSt.isFile() ? Number(walSt.mtimeMs || 0) : 0;
      const cacheFresh = (
        countsCache.path === dbPath &&
        countsCache.checkedAt > 0 &&
        ts - countsCache.checkedAt < HISTORY_COUNTS_CACHE_TTL_MS &&
        countsCache.mtimeMs === mtimeMs &&
        countsCache.walMtimeMs === walMtimeMs
      );

      if (Array.isArray(threadIds)) {
        const uniqueIds = Array.from(new Set(threadIds.map((id) => String(id || '').trim()).filter(Boolean)));
        if (uniqueIds.length === 0) return new Map();
        if (cacheFresh) {
          const subset = new Map();
          for (const tid of uniqueIds) {
            const hit = countsCache.data.get(tid);
            if (hit) subset.set(tid, { ...hit });
          }
          return subset;
        }
        db = openReadOnlySqlite(dbPath);
        if (!db) return new Map();
        const data = new Map();
        const CHUNK_SIZE = 200;
        for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
          const batch = uniqueIds.slice(i, i + CHUNK_SIZE);
          const ph = batch.map(() => '?').join(', ');
          try {
            for (const row of db.prepare(`SELECT thread_id, COUNT(*) AS step_count FROM thread_items WHERE thread_id IN (${ph}) GROUP BY thread_id`).all(...batch)) {
              const tid = String(row?.thread_id || '');
              if (tid) data.set(tid, { stepCount: toCount(row?.step_count), turnCount: 0 });
            }
          } catch {}
          try {
            for (const row of db.prepare(`SELECT thread_id, COUNT(*) AS turn_count FROM thread_turns WHERE thread_id IN (${ph}) GROUP BY thread_id`).all(...batch)) {
              const tid = String(row?.thread_id || '');
              if (!tid) continue;
              const cur = data.get(tid);
              const turnCount = toCount(row?.turn_count);
              if (cur) cur.turnCount = turnCount;
              else data.set(tid, { stepCount: 0, turnCount });
            }
          } catch {}
        }
        return data;
      }

      if (cacheFresh) return countsCache.data;
      db = openReadOnlySqlite(dbPath);
      if (!db) return new Map();
      const data = new Map();
      try {
        for (const row of db.prepare('SELECT thread_id, COUNT(*) AS step_count FROM thread_items GROUP BY thread_id').all()) {
          const tid = String(row?.thread_id || '');
          if (tid) data.set(tid, { stepCount: toCount(row?.step_count), turnCount: 0 });
        }
      } catch {}
      try {
        for (const row of db.prepare('SELECT thread_id, COUNT(*) AS turn_count FROM thread_turns GROUP BY thread_id').all()) {
          const tid = String(row?.thread_id || '');
          if (!tid) continue;
          const cur = data.get(tid);
          const turnCount = toCount(row?.turn_count);
          if (cur) cur.turnCount = turnCount;
          else data.set(tid, { stepCount: 0, turnCount });
        }
      } catch {}
      countsCache = { path: dbPath, mtimeMs, walMtimeMs, checkedAt: ts, data };
      return data;
    } catch {
      return new Map();
    } finally {
      try { db?.close(); } catch {}
    }
  }

  function listProjects() {
    const projects = [];
    let db = null;
    try {
      db = openReadOnlySqlite(getStateDbPath());
      if (db) {
        const rootsByProj = new Map();
        try {
          for (const r of db.prepare('SELECT project_id, position, path FROM project_roots ORDER BY project_id ASC, position ASC').all()) {
            const pid = String(r?.project_id || '');
            if (!pid || !r?.path) continue;
            if (!rootsByProj.has(pid)) rootsByProj.set(pid, []);
            rootsByProj.get(pid).push(r);
          }
        } catch {}

        try {
          const rows = db
            .prepare('SELECT id, name, metadata, position, created_at_ms, updated_at_ms FROM projects ORDER BY position ASC, created_at_ms ASC')
            .all();
          rows.forEach((row, idx) => {
            const norm = normalizeSqlProjectRow(row, rootsByProj.get(String(row.id || '')) || [], idx);
            if (norm.id) projects.push(norm);
          });
        } catch {}

        if (projects.length === 0) {
          try {
            const tmpMap = new Map();
            let tmpIdx = [];
            for (const row of db.prepare('SELECT cwd, created_at, updated_at FROM threads').all()) {
              const cwd = String(row?.cwd || '').trim();
              if (!cwd || matchProjectByCwd(cwd, tmpMap, tmpIdx)) continue;
              const id = `proj-${crypto.createHash('sha1').update(normalizePathKey(cwd)).digest('hex').slice(0, 12)}`;
              const p = normalizeSqlProjectRow({
                id,
                name: path.basename(cwd.replace(/[\\/]+$/, '')) || id,
                position: projects.length,
                created_at_ms: row.created_at,
                updated_at_ms: row.updated_at,
              }, [{ path: cwd }], projects.length);
              projects.push(p);
              tmpMap.set(p.id, p);
              tmpIdx = buildProjectPathIndex(projects);
            }
          } catch {}
        }
      }
    } catch {
    } finally {
      try { db?.close(); } catch {}
    }

    const gs = readGlobalState();
    const expanded = gs.expandedByProjectId instanceof Map ? gs.expandedByProjectId : null;
    if (expanded && expanded.size > 0) {
      for (const proj of projects) {
        const metaLegacy = String(proj.metadata?.legacyProjectId || proj.metadata?.legacyId || '').trim();
        const key = [proj.id, metaLegacy, proj.name].find((k) => k && expanded.has(k));
        if (key) proj.collapsed = !expanded.get(key);
      }
    }

    return {
      ok: true,
      source: 'disk',
      hostAttached: false,
      projects,
      projectsApi: projects.length > 0,
    };
  }

  function buildProjectMaps() {
    const { projects } = listProjects();
    const projectsById = new Map();
    for (const p of projects) if (p?.id) projectsById.set(p.id, p);
    const projectPathIndex = buildProjectPathIndex(projects);
    return { projects, projectsById, projectPathIndex };
  }

  function readPinnedSectionIdsFromDb(db) {
    const ids = new Set([CODEX_PINNED_SECTION_ID]);
    let hasPinnedSectionRow = false;
    try {
      const secRows = db.prepare('SELECT id, name FROM thread_sections').all();
      for (const s of secRows) {
        if (isPinnedSection(s)) {
          if (s?.id) ids.add(String(s.id));
          hasPinnedSectionRow = true;
        }
      }
    } catch {}
    return { pinnedSectionIds: ids, hasPinnedSectionRow };
  }

  function readThreadsAndReceipts() {
    let db = null;
    const rows = [];
    const receipts = new Map();
    let pinnedSectionIds = new Set([CODEX_PINNED_SECTION_ID]);
    let hasPinnedSectionRow = false;
    try {
      db = openReadOnlySqlite(getStateDbPath());
      if (!db) return { rows, receipts, pinnedSectionIds, hasPinnedSectionRow };
      const cols = getTableColumns(db, 'threads');
      const selectCols = THREAD_COLS.filter((c) => cols.size === 0 || cols.has(c));
      if (selectCols.length > 0) {
        rows.push(...db.prepare(`SELECT ${selectCols.join(', ')} FROM threads`).all());
      }
      ({ pinnedSectionIds, hasPinnedSectionRow } = readPinnedSectionIdsFromDb(db));
      try {
        for (const r of db.prepare('SELECT thread_id, first_unread_turn, revision FROM thread_read_receipts').all()) {
          if (r?.thread_id) receipts.set(String(r.thread_id), r);
        }
      } catch {}
    } catch {
    } finally {
      try { db?.close(); } catch {}
    }
    return { rows, receipts, pinnedSectionIds, hasPinnedSectionRow };
  }

  function readUnreadThreadIds() {
    const unread = new Set();
    let db = null;
    try {
      db = openReadOnlySqlite(getStateDbPath());
      if (!db) return unread;
      const rows = db.prepare("SELECT thread_id FROM thread_read_receipts WHERE first_unread_turn IS NOT NULL AND first_unread_turn != ''").all();
      for (const r of rows) {
        if (r?.thread_id) unread.add(String(r.thread_id));
      }
    } catch {
    } finally {
      try { db?.close(); } catch {}
    }
    return unread;
  }

  function listThreads({ projectId = '', archived, searchTerm = '', cursor = '', limit = 50 } = {}) {
    const { projects, projectsById, projectPathIndex } = buildProjectMaps();
    const hints = readGlobalState(projectsById);
    const { rows, receipts, pinnedSectionIds, hasPinnedSectionRow } = readThreadsAndReceipts();

    const wantArchived = typeof archived === 'boolean' ? archived : false;
    const filterPid = String(projectId || '').trim();
    const q = String(searchTerm || '').trim().toLowerCase();
    const pageLimit = Math.min(100, Math.max(1, Number(limit) || 50));

    const all = [];
    for (const row of rows) {
      if (!row?.id) continue;
      if (isInternalCodexThread(row)) continue;
      if (Boolean(row.archived) !== wantArchived) continue;
      const tid = String(row.id);
      const receipt = receipts.get(tid);
      const rowSecId = String(row.thread_section_id || '').trim();
      const rowPinned = Boolean(row.is_pinned) || (Boolean(rowSecId) && pinnedSectionIds.has(rowSecId));
      const t = normalizeSqlThreadRow(row, projectsById, projectPathIndex, {
        assignedProjectId: hints.assignedByThread.get(tid) || '',
        isProjectless: hints.projectlessIds.has(tid),
        workspaceRootHint: hints.rootHintByThread.get(tid) || '',
        pinned: rowPinned || (!hasPinnedSectionRow && hints.pinnedIds.has(tid)),
        unread: Boolean(receipt?.first_unread_turn),
        stepCount: 0,
        turnCount: 0,
        isDesktopActive: false,
      });
      if (filterPid && t.projectId !== filterPid) continue;
      if (q) {
        const hay = `${t.title}\n${t.preview}\n${t.cwd}\n${t.projectName}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      all.push(t);
    }

    all.sort((a, b) => (b.recencyAtMs || b.updatedAtMs || b.createdAtMs) - (a.recencyAtMs || a.updatedAtMs || a.createdAtMs));

    let offset = 0;
    if (typeof cursor === 'string' && cursor.startsWith('disk:')) {
      const parsed = Number(cursor.slice(5));
      if (Number.isInteger(parsed) && parsed >= 0) offset = parsed;
    }
    const threads = all.slice(offset, offset + pageLimit);
    const pageThreadIds = threads.map((t) => t.id).filter(Boolean);
    const histCounts = loadHistoryCounts(pageThreadIds);
    for (const t of threads) {
      const counts = histCounts.get(t.id);
      if (counts) {
        t.stepCount = counts.stepCount || 0;
        t.turnCount = counts.turnCount || 0;
      }
    }
    const nextOffset = offset + threads.length;
    const nextCursor = nextOffset < all.length ? `disk:${nextOffset}` : null;

    return {
      ok: true,
      source: 'disk',
      hostAttached: false,
      threads,
      nextCursor,
      backwardsCursor: null,
      projects,
    };
  }

  function parseSqlSandboxPolicy(raw) {
    if (raw === null || raw === undefined || raw === '') return null;
    let obj = raw;
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (!trimmed) return null;
      const direct = normalizeSandboxPolicy(trimmed);
      if (direct) return direct;
      try { obj = JSON.parse(trimmed); } catch { return null; }
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    const directObj = normalizeSandboxPolicy(obj);
    if (directObj) return directObj;
    if (obj.type === 'disabled') return { type: 'dangerFullAccess' };
    if (obj.type === 'managed') {
      if (obj.file_system?.type === 'unrestricted') return { type: 'dangerFullAccess' };
      const entries = Array.isArray(obj.file_system?.entries) ? obj.file_system.entries : [];
      const hasWrite = entries.some((e) => e?.access === 'write' && e?.path?.type !== 'special');
      return hasWrite ? { type: 'workspaceWrite' } : { type: 'readOnly' };
    }
    return null;
  }

  function getThreadOrigin(threadId) {
    let db;
    try {
      db = openReadOnlySqlite(getStateDbPath());
      if (!db) return null;
      const cols = getTableColumns(db, 'threads');
      const fields = ['thread_source', 'source', 'ephemeral'].filter((col) => cols.has(col));
      if (!fields.length) return null;
      return db.prepare(`SELECT ${fields.join(', ')} FROM threads WHERE id = ? LIMIT 1`).get(threadId) ?? null;
    } catch {
      return null;
    } finally {
      try { db?.close(); } catch {}
    }
  }

  function getThreadPolicyById(threadId) {
    const tid = String(threadId || '').trim();
    if (!tid) return null;
    let db = null;
    try {
      db = openReadOnlySqlite(getStateDbPath());
      if (!db) return null;
      const cols = getTableColumns(db, 'threads');
      const selectCols = ['approval_mode', 'sandbox_policy', 'model', 'reasoning_effort']
        .filter((c) => cols.size === 0 || cols.has(c));
      if (selectCols.length === 0) return null;
      const row = db.prepare(`SELECT ${selectCols.join(', ')} FROM threads WHERE id = ? LIMIT 1`).get(tid) || null;
      if (!row) return null;
      return {
        approvalPolicy: typeof row.approval_mode === 'string' ? row.approval_mode.trim() : '',
        sandboxPolicy: parseSqlSandboxPolicy(row.sandbox_policy),
        model: row.model ?? null,
        reasoningEffort: row.reasoning_effort ?? null,
      };
    } catch {
      return null;
    } finally {
      try { db?.close(); } catch {}
    }
  }

  function queryThreadRowById(threadId) {
    let db = null;
    try {
      db = openReadOnlySqlite(getStateDbPath());
      if (!db) return { row: null, receipt: null, pinnedSectionIds: new Set([CODEX_PINNED_SECTION_ID]), hasPinnedSectionRow: false };
      const cols = getTableColumns(db, 'threads');
      const selectCols = THREAD_COLS.filter((c) => cols.size === 0 || cols.has(c));
      const row = selectCols.length > 0
        ? db.prepare(`SELECT ${selectCols.join(', ')} FROM threads WHERE id = ? LIMIT 1`).get(threadId) || null
        : null;
      const { pinnedSectionIds, hasPinnedSectionRow } = readPinnedSectionIdsFromDb(db);
      let receipt = null;
      try {
        receipt = db.prepare('SELECT thread_id, first_unread_turn, revision FROM thread_read_receipts WHERE thread_id = ? LIMIT 1').get(threadId) || null;
      } catch {}
      return { row, receipt, pinnedSectionIds, hasPinnedSectionRow };
    } catch {
      return { row: null, receipt: null, pinnedSectionIds: new Set([CODEX_PINNED_SECTION_ID]), hasPinnedSectionRow: false };
    } finally {
      try { db?.close(); } catch {}
    }
  }

  function queryHistoryTurnsPage(threadId, { cursor = '', limit = 15 } = {}) {
    let db = null;
    try {
      db = openReadOnlySqlite(getHistoryDbPath());
      if (!db) return { turns: [], nextCursor: null, hasAnyTurns: false };

      let hasAnyTurns = false;
      try {
        const cntRow = db.prepare('SELECT COUNT(*) AS c FROM thread_turns WHERE thread_id = ?').get(threadId);
        hasAnyTurns = Number(cntRow?.c || 0) > 0;
      } catch {
        return { turns: [], nextCursor: null, hasAnyTurns: false };
      }
      if (!hasAnyTurns) return { turns: [], nextCursor: null, hasAnyTurns: false };

      let turnRows = [];
      let hasMore = false;
      let nextCursor = null;

      if (cursor.startsWith('ord:')) {
        const beforeOrd = Number(cursor.slice(4));
        const fetched = db
          .prepare(
            `SELECT thread_id, turn_id, rollout_ordinal, status, error_json, started_at, completed_at, duration_ms, root_turn_id
             FROM thread_turns
             WHERE thread_id = ? AND rollout_ordinal < ?
             ORDER BY rollout_ordinal DESC, started_at DESC, turn_id DESC
             LIMIT ?`
          )
          .all(threadId, beforeOrd, limit + 1);
        hasMore = fetched.length > limit;
        turnRows = fetched.slice(0, limit);
        if (hasMore && turnRows.length > 0) {
          const oldestShown = turnRows[turnRows.length - 1];
          const nextOlder = fetched[limit];
          if (Number(nextOlder.rollout_ordinal) < Number(oldestShown.rollout_ordinal)) {
            nextCursor = `ord:${oldestShown.rollout_ordinal}`;
          }
        }
      } else {
        const offset = cursor.startsWith('off:') ? Math.max(0, Number(cursor.slice(4)) || 0) : 0;
        const fetched = db
          .prepare(
            `SELECT thread_id, turn_id, rollout_ordinal, status, error_json, started_at, completed_at, duration_ms, root_turn_id
             FROM thread_turns
             WHERE thread_id = ?
             ORDER BY rollout_ordinal DESC, started_at DESC, turn_id DESC
             LIMIT ? OFFSET ?`
          )
          .all(threadId, limit + 1, offset);
        hasMore = fetched.length > limit;
        turnRows = fetched.slice(0, limit);
        if (hasMore && turnRows.length > 0) {
          const oldestShown = turnRows[turnRows.length - 1];
          const nextOlder = fetched[limit];
          nextCursor = Number(nextOlder.rollout_ordinal) < Number(oldestShown.rollout_ordinal)
            ? `ord:${oldestShown.rollout_ordinal}`
            : `off:${offset + turnRows.length}`;
        }
      }

      if (turnRows.length === 0) return { turns: [], nextCursor: null, hasAnyTurns: true };

      const turnIds = turnRows.map((r) => String(r.turn_id));
      const itemsByTurn = new Map();
      try {
        // Per-turn equality hits idx_thread_items_by_turn_page(thread_id, turn_id, rollout_ordinal),
        // avoiding a full-thread scan on multi-hundred-MB threads that `turn_id IN (...) ORDER BY rollout_ordinal` triggers.
        const itemStmt = db.prepare(
          `SELECT thread_id, turn_id, item_id, rollout_ordinal, created_at_ms, item_json, item_type, started_at_ms, completed_at_ms
           FROM thread_items
           WHERE thread_id = ? AND turn_id = ?
           ORDER BY rollout_ordinal ASC`
        );
        for (const turnId of turnIds) {
          const rows = itemStmt.all(threadId, turnId);
          if (rows.length > 0) {
            rows.sort(
              (a, b) =>
                (Number(a.rollout_ordinal || 0) - Number(b.rollout_ordinal || 0)) ||
                (Number(a.created_at_ms || 0) - Number(b.created_at_ms || 0))
            );
            itemsByTurn.set(turnId, rows);
          }
        }
      } catch {}

      const chronologicalTurns = turnRows.slice().reverse().map((tr) => normalizeSqlTurnRow(tr, itemsByTurn.get(String(tr.turn_id)) || []));
      return { turns: chronologicalTurns, nextCursor, hasAnyTurns: true };
    } catch {
      return { turns: [], nextCursor: null, hasAnyTurns: false };
    } finally {
      try { db?.close(); } catch {}
    }
  }

  function lookupThreadRolloutPath(threadId) {
    let db = null;
    let rawPath = '';
    try {
      db = openReadOnlySqlite(getStateDbPath());
      if (db) {
        const cols = getTableColumns(db, 'threads');
        if (cols.size === 0 || cols.has('rollout_path')) {
          const row = db.prepare('SELECT rollout_path FROM threads WHERE id = ? LIMIT 1').get(threadId);
          rawPath = typeof row?.rollout_path === 'string' ? row.rollout_path.trim() : '';
        }
      }
    } catch {
      rawPath = '';
    } finally {
      try { db?.close(); } catch {}
    }

    if (rawPath) {
      const resolved = path.isAbsolute(rawPath) ? rawPath : path.resolve(getHome(), rawPath);
      const st = fs.lstatSync(resolved, { throwIfNoEntry: false });
      if (st && !st.isSymbolicLink() && st.isFile()) return resolved;
    }
    return findRolloutUnderSessions(path.join(getHome(), 'sessions'), threadId);
  }

  function getThreadAnsweredQuestions(threadId, { turnIds = null } = {}) {
    const tid = String(threadId || '').trim();
    if (!tid) return [];
    const rolloutPath = lookupThreadRolloutPath(tid);
    if (!rolloutPath) return [];

    let st;
    try {
      st = fs.lstatSync(rolloutPath, { throwIfNoEntry: false });
    } catch {
      return [];
    }
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > MAX_ROLLOUT_QA_BYTES) {
      return [];
    }

    const sig = `${rolloutPath}\0${Number(st.mtimeMs || 0)}\0${Number(st.size || 0)}`;
    const cached = rolloutQaCache.get(tid);
    let items;
    if (cached && cached.sig === sig) {
      rolloutQaCache.delete(tid);
      rolloutQaCache.set(tid, cached);
      items = cached.items;
    } else {
      items = parseRolloutAnsweredQuestions(rolloutPath, tid);
      if (rolloutQaCache.has(tid)) rolloutQaCache.delete(tid);
      while (rolloutQaCache.size >= MAX_ROLLOUT_QA_CACHE) {
        const oldestKey = rolloutQaCache.keys().next().value;
        if (oldestKey === undefined) break;
        rolloutQaCache.delete(oldestKey);
      }
      rolloutQaCache.set(tid, { sig, items });
    }

    const turnSet = turnIds instanceof Set
      ? turnIds
      : (Array.isArray(turnIds) ? new Set(turnIds.map(String)) : null);
    return turnSet ? items.filter((item) => turnSet.has(item.turnId)) : items.slice();
  }

  function getThreadTokenUsage(threadId) {
    const tid = String(threadId || '').trim();
    if (!tid) return null;
    const rolloutPath = lookupThreadRolloutPath(tid);
    if (!rolloutPath) return null;

    let st;
    try {
      st = fs.lstatSync(rolloutPath, { throwIfNoEntry: false });
    } catch {
      return null;
    }
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size <= 0) return null;

    const sig = `${rolloutPath}\0${Number(st.mtimeMs || 0)}\0${Number(st.size || 0)}`;
    const cached = rolloutUsageCache.get(tid);
    if (cached && cached.sig === sig) {
      rolloutUsageCache.delete(tid);
      rolloutUsageCache.set(tid, cached);
      return cached.usage;
    }
    const usage = parseRolloutTokenUsageTail(rolloutPath, st.size);
    if (rolloutUsageCache.has(tid)) rolloutUsageCache.delete(tid);
    while (rolloutUsageCache.size >= MAX_ROLLOUT_QA_CACHE) {
      const oldestKey = rolloutUsageCache.keys().next().value;
      if (oldestKey === undefined) break;
      rolloutUsageCache.delete(oldestKey);
    }
    rolloutUsageCache.set(tid, { sig, usage });
    return usage;
  }

  function getThreadSnapshot({ threadId, cursor = '', limit = 15 } = {}) {
    const tid = String(threadId || '').trim();
    if (!tid) throw Object.assign(new Error('invalid_thread_id'), { code: 'invalid_thread_id' });
    const pageLimit = Math.min(50, Math.max(1, Number(limit) || 15));
    const { projectsById, projectPathIndex } = buildProjectMaps();
    const hints = readGlobalState(projectsById);
    const counts = getThreadHistoryCounts(tid);
    const { row: threadRow, receipt, pinnedSectionIds, hasPinnedSectionRow } = queryThreadRowById(tid);

    let turns = [];
    let nextCursor = null;
    let totalRolloutTurns = 0;
    if (!cursor.startsWith('rollout:')) {
      const dbPage = queryHistoryTurnsPage(tid, { cursor, limit: pageLimit });
      if (dbPage.hasAnyTurns) {
        turns = dbPage.turns;
        nextCursor = dbPage.nextCursor;
      }
    }

    if (turns.length === 0 && (!cursor || cursor.startsWith('rollout:')) && threadRow?.rollout_path) {
      const allRolloutTurns = readRolloutTurnsTail(threadRow.rollout_path);
      totalRolloutTurns = allRolloutTurns.length;
      if (allRolloutTurns.length > 0) {
        const offset = cursor.startsWith('rollout:') ? Math.max(0, Number(cursor.slice(8)) || 0) : 0;
        const end = Math.max(0, allRolloutTurns.length - offset);
        const start = Math.max(0, end - pageLimit);
        turns = allRolloutTurns.slice(start, end);
        if (start > 0) nextCursor = `rollout:${offset + turns.length}`;
      }
    }

    if (!threadRow && turns.length === 0) {
      throw Object.assign(new Error('thread_not_found'), { code: 'thread_not_found' });
    }

    const rawSteps = normalizeTurnItemsToSteps(turns, tid);
    const steps = mergeAnsweredQuestionsIntoSteps(rawSteps, getThreadAnsweredQuestions(tid));
    const rowSecId = String(threadRow?.thread_section_id || '').trim();
    const rowPinned = Boolean(threadRow?.is_pinned) || (Boolean(rowSecId) && pinnedSectionIds.has(rowSecId));
    const extras = {
      assignedProjectId: hints.assignedByThread.get(tid) || '',
      isProjectless: hints.projectlessIds.has(tid),
      workspaceRootHint: hints.rootHintByThread.get(tid) || '',
      pinned: rowPinned || (!hasPinnedSectionRow && hints.pinnedIds.has(tid)),
      unread: Boolean(receipt?.first_unread_turn),
      stepCount: Math.max(toCount(counts?.stepCount), steps.length),
      turnCount: Math.max(toCount(counts?.turnCount), totalRolloutTurns, turns.length),
      isDesktopActive: false,
    };
    const thread = threadRow
      ? normalizeSqlThreadRow(threadRow, projectsById, projectPathIndex, extras)
      : normalizeThread({ id: tid, status: { type: 'idle' } }, projectsById, projectPathIndex, extras);

    return {
      ok: true,
      source: 'disk',
      hostAttached: false,
      thread,
      steps,
      streamItems: [],
      queue: [],
      inboxItems: [],
      backwardsCursor: nextCursor,
      nextCursor,
      hasMore: Boolean(nextCursor),
      stepCount: thread.stepCount,
      turnCount: thread.turnCount,
      activeTurnId: null,
      model: thread.model,
      reasoningEffort: thread.reasoningEffort,
      collaborationMode: null,
      tokenUsage: getThreadTokenUsage(tid),
      activeWriterExternal: false,
    };
  }

  function execGit(cwd, args, maxBuffer = 512 * 1024) {
    return new Promise((resolve) => {
      execFile('git', args, { cwd, encoding: 'utf8', maxBuffer, timeout: 8000, windowsHide: true }, (err, stdout) => {
        resolve(err ? '' : String(stdout || ''));
      });
    });
  }

  function listHostDirs(dirPath = '', knownProjects = []) {
    const raw = typeof dirPath === 'string' ? dirPath.trim() : '';
    if (raw.includes('\0') || raw.length > 512 || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(raw) || isUncOrDevicePath(raw)) {
      throw Object.assign(new Error('invalid_dir_path'), { code: 'invalid_dir_path' });
    }
    const roots = [];
    const seen = new Set();
    const addRoot = (label, p) => {
      try {
        const res = path.resolve(p);
        const key = normalizePathKey(res);
        if (!seen.has(key) && fs.statSync(res).isDirectory()) {
          seen.add(key);
          roots.push({ label, path: res });
        }
      } catch {}
    };
    for (const proj of knownProjects) {
      if (proj?.rootPath) addRoot(path.basename(path.dirname(proj.rootPath)) || proj.name, path.dirname(proj.rootPath));
    }
    const home = os.homedir();
    addRoot('主目录 (~)', home);
    addRoot('文档', path.join(home, 'Documents'));
    addRoot('桌面', path.join(home, 'Desktop'));
    if (process.platform === 'win32') for (const d of ['C', 'D', 'E', 'F', 'G']) addRoot(`${d}: 盘`, `${d}:\\`);
    else addRoot('根目录 (/)', '/');

    const absDir = path.resolve(raw || roots[0]?.path || home);
    if (path.dirname(absDir) !== absDir && isBlockedSystemDir(absDir)) {
      throw Object.assign(new Error('dir_path_forbidden'), { code: 'dir_path_forbidden' });
    }
    const st = fs.lstatSync(absDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw Object.assign(new Error('dir_not_found'), { code: 'dir_not_found' });
    }
    const realDir = fs.realpathSync(absDir);
    if (path.dirname(realDir) !== realDir && isBlockedSystemDir(realDir)) {
      throw Object.assign(new Error('dir_path_forbidden'), { code: 'dir_path_forbidden' });
    }
    const entries = [];
    for (const ent of fs.readdirSync(realDir, { withFileTypes: true })) {
      if (entries.length >= 120) break;
      const name = String(ent.name || '');
      if (!name || name.startsWith('.') || BLOCKED_BROWSE_NAMES.has(name.toLowerCase()) || !ent.isDirectory()) continue;
      const childPath = path.join(realDir, name);
      try {
        const childLst = fs.lstatSync(childPath);
        if (!childLst.isSymbolicLink() && childLst.isDirectory() && !isBlockedSystemDir(childPath)) {
          entries.push({ name, path: childPath, isGitRepo: fs.existsSync(path.join(childPath, '.git')) });
        }
      } catch {}
    }
    entries.sort((a, b) => (a.isGitRepo !== b.isGitRepo ? (a.isGitRepo ? -1 : 1) : a.name.localeCompare(b.name)));
    const parent = path.dirname(realDir);
    return { ok: true, currentPath: realDir, parentPath: parent && parent !== realDir ? parent : '', canCreateHere: !isBlockedSystemDir(realDir), roots: roots.slice(0, 12), entries };
  }

  async function resolveGitRepoRoot(rawCwd) {
    if (!rawCwd) throw Object.assign(new Error('git_root_not_found'), { code: 'git_root_not_found' });
    const top = (await execGit(rawCwd, ['rev-parse', '--show-toplevel'])).trim();
    if (!top) throw Object.assign(new Error('not_a_git_repo'), { code: 'not_a_git_repo' });
    return fs.realpathSync(top);
  }

  async function getGitStatus({ rawCwd = '', projectId = '' } = {}) {
    const repoRoot = await resolveGitRepoRoot(rawCwd);
    const [branchOut, porcelainZ, logOut] = await Promise.all([
      execGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']),
      execGit(repoRoot, ['status', '--porcelain=v1', '-z']),
      execGit(repoRoot, ['log', '-n10', '--format=%H%x1f%h%x1f%s%x1f%an%x1f%cI']),
    ]);
    const { dirtyFiles, commits } = parseGitStatusAndLog(porcelainZ, logOut);
    return {
      ok: true,
      projectId,
      repoName: path.basename(repoRoot),
      shortPath: formatShortPath(repoRoot),
      branch: branchOut.trim() || 'HEAD',
      dirtyCount: dirtyFiles.length,
      dirtyFiles,
      commits,
    };
  }

  async function getGitDiff({ rawCwd = '', projectId = '', filePath = '', maxDiffBytes = 180 * 1024 } = {}) {
    const repoRoot = await resolveGitRepoRoot(rawCwd);
    const normRel = String(filePath || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
    if (!normRel || normRel.startsWith('-') || normRel.includes('\0') || normRel.split('/').includes('..')) {
      throw Object.assign(new Error('invalid_file_path'), { code: 'invalid_file_path' });
    }
    if (SENSITIVE_GIT_FILE_RE.test(normRel)) {
      throw Object.assign(new Error('sensitive_file_blocked'), { code: 'sensitive_file_blocked' });
    }
    const raw =
      (await execGit(repoRoot, ['diff', '--no-ext-diff', '--no-textconv', '-U3', 'HEAD', '--', normRel])) ||
      (await execGit(repoRoot, ['diff', '--no-ext-diff', '--no-textconv', '--cached', '-U3', '--', normRel]));
    const truncated = Buffer.byteLength(raw, 'utf8') > maxDiffBytes;
    return {
      ok: true,
      projectId,
      filePath: normRel,
      diff: truncated ? Buffer.from(raw, 'utf8').subarray(0, maxDiffBytes).toString('utf8') : raw,
      truncated,
    };
  }

  function readRecentThreadIds(limitThreads = 20) {
    const ids = [];
    let stateDb = null;
    try {
      stateDb = openReadOnlySqlite(getStateDbPath());
      if (!stateDb) return ids;
      const cols = getTableColumns(stateDb, 'threads');
      const filters = [];
      if (cols.has('archived')) filters.push('COALESCE(archived, 0) = 0');
      if (cols.has('ephemeral')) filters.push('COALESCE(ephemeral, 0) = 0');
      if (cols.has('thread_source')) filters.push("(thread_source IS NULL OR thread_source != 'ambient_suggestions')");
      const orderCols = ['recency_at_ms', 'updated_at_ms', 'updated_at', 'created_at_ms', 'created_at'].filter((c) => cols.size === 0 || cols.has(c));
      const orderExpr = orderCols.length > 0 ? `ORDER BY COALESCE(${orderCols.join(', ')}, 0) DESC` : '';
      const whereExpr = filters.length > 0 ? `WHERE ${filters.join(' AND ')}` : '';
      const rows = stateDb.prepare(`SELECT id FROM threads ${whereExpr} ${orderExpr} LIMIT ?`).all(limitThreads);
      for (const r of rows) {
        if (r?.id) ids.push(String(r.id));
      }
    } catch {
      return [];
    } finally {
      try { stateDb?.close(); } catch {}
    }
    return ids;
  }

  function parseSqlItemJson(raw) {
    if (!raw) return null;
    try {
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  function findLastUserMessageIndex(itemRows) {
    for (let i = itemRows.length - 1; i >= 0; i -= 1) {
      const r = itemRows[i];
      const rawType = String(r?.item_type || '');
      if (rawType === 'userMessage' || rawType === 'user_message') return i;
      if (!rawType) {
        const p = parseSqlItemJson(r?.item_json);
        if (p?.type === 'userMessage' || p?.type === 'user_message') return i;
      }
    }
    return -1;
  }

  function normalizePendingScanArgs(limitOrOpts = 20, maybeOpts = {}) {
    if (limitOrOpts && typeof limitOrOpts === 'object') {
      return {
        maxThreads: Math.min(100, Math.max(1, Number(limitOrOpts.limitThreads ?? limitOrOpts.limit) || 20)),
        threadId: typeof limitOrOpts.threadId === 'string' ? limitOrOpts.threadId.trim() : '',
      };
    }
    if (typeof limitOrOpts === 'string' && !/^\d+$/.test(limitOrOpts.trim())) {
      const optLimit = maybeOpts && typeof maybeOpts === 'object' ? (maybeOpts.limitThreads ?? maybeOpts.limit) : maybeOpts;
      return {
        maxThreads: Math.min(100, Math.max(1, Number(optLimit) || 20)),
        threadId: limitOrOpts.trim(),
      };
    }
    const tid = typeof maybeOpts === 'string'
      ? maybeOpts.trim()
      : (maybeOpts && typeof maybeOpts === 'object' && typeof maybeOpts.threadId === 'string' ? maybeOpts.threadId.trim() : '');
    return {
      maxThreads: Math.min(100, Math.max(1, Number(limitOrOpts) || 20)),
      threadId: tid,
    };
  }

  function scanLatestTurnOfRecentThreads(limitOrOpts, maybeOpts, cacheObj, setCache, { requireCompleted = false } = {}, onLatestTurn) {
    const { maxThreads, threadId: targetThreadId } = normalizePendingScanArgs(limitOrOpts, maybeOpts);
    const dbPath = getHistoryDbPath();
    const ts = now();
    const results = [];
    let histDb = null;
    try {
      const dbSt = fs.statSync(dbPath, { throwIfNoEntry: false });
      if (!dbSt || !dbSt.isFile()) return results;
      const walSt = fs.statSync(`${dbPath}-wal`, { throwIfNoEntry: false });
      const mtimeMs = Number(dbSt.mtimeMs || 0);
      const size = Number(dbSt.size || 0);
      const walMtimeMs = walSt && walSt.isFile() ? Number(walSt.mtimeMs || 0) : 0;
      const walSize = walSt && walSt.isFile() ? Number(walSt.size || 0) : 0;
      const sigValid = (
        cacheObj.path === dbPath &&
        cacheObj.checkedAt > 0 &&
        ts - cacheObj.checkedAt < PENDING_SCAN_CACHE_TTL_MS &&
        cacheObj.mtimeMs === mtimeMs &&
        cacheObj.size === size &&
        cacheObj.walMtimeMs === walMtimeMs &&
        cacheObj.walSize === walSize
      );

      if (sigValid) {
        if (targetThreadId) {
          const hit = cacheObj.byThread?.get(targetThreadId);
          if (hit) return hit.slice();
        } else if (cacheObj.limit === maxThreads && Array.isArray(cacheObj.data)) {
          return cacheObj.data.slice();
        }
      }

      histDb = openReadOnlySqlite(dbPath);
      if (!histDb) return results;

      let threadIds;
      if (targetThreadId) {
        threadIds = [targetThreadId];
      } else {
        threadIds = readRecentThreadIds(maxThreads);
        if (threadIds.length === 0) {
          try {
            const rows = histDb
              .prepare('SELECT thread_id, MAX(COALESCE(started_at, rollout_ordinal, 0)) AS max_ts FROM thread_turns GROUP BY thread_id ORDER BY max_ts DESC LIMIT ?')
              .all(maxThreads);
            threadIds = rows.map((r) => String(r?.thread_id || '')).filter(Boolean);
          } catch {
            return results;
          }
        }
      }
      if (threadIds.length === 0) return results;

      const latestTurnStmt = histDb.prepare(
        `SELECT turn_id, status
         FROM thread_turns
         WHERE thread_id = ?
         ORDER BY rollout_ordinal DESC, started_at DESC, turn_id DESC
         LIMIT 1`
      );
      const turnItemsStmt = histDb.prepare(
        `SELECT item_id, item_type, item_json, rollout_ordinal, created_at_ms
         FROM thread_items
         WHERE thread_id = ? AND turn_id = ?
         ORDER BY rollout_ordinal ASC`
      );

      const nextByThread = sigValid && cacheObj.byThread instanceof Map ? cacheObj.byThread : new Map();
      for (const tid of threadIds) {
        const perThreadResults = [];
        let turnRow;
        try { turnRow = latestTurnStmt.get(tid); } catch { continue; }
        const turnId = turnRow?.turn_id ? String(turnRow.turn_id) : '';
        const turnStatus = String(turnRow?.status || '').trim();
        if (turnId && (!requireCompleted || turnStatus === 'completed')) {
          let itemRows;
          try { itemRows = turnItemsStmt.all(tid, turnId); } catch { itemRows = null; }
          if (Array.isArray(itemRows) && itemRows.length > 0) {
            if (itemRows.length > 1) {
              itemRows.sort(
                (a, b) =>
                  (Number(a.rollout_ordinal || 0) - Number(b.rollout_ordinal || 0)) ||
                  (Number(a.created_at_ms || 0) - Number(b.created_at_ms || 0))
              );
            }
            const lastUserIdx = findLastUserMessageIndex(itemRows);
            onLatestTurn({ tid, turnId, turnStatus, itemRows, lastUserIdx, results: perThreadResults });
          }
        }
        if (nextByThread.size >= 200 && !nextByThread.has(tid)) {
          const oldestKey = nextByThread.keys().next().value;
          if (oldestKey !== undefined) nextByThread.delete(oldestKey);
        }
        nextByThread.set(tid, perThreadResults.slice());
        results.push(...perThreadResults);
      }

      if (targetThreadId) {
        setCache({
          path: dbPath,
          mtimeMs,
          size,
          walMtimeMs,
          walSize,
          limit: sigValid ? cacheObj.limit : 0,
          checkedAt: sigValid ? cacheObj.checkedAt : ts,
          data: sigValid ? cacheObj.data : null,
          byThread: nextByThread,
        });
      } else {
        setCache({
          path: dbPath,
          mtimeMs,
          size,
          walMtimeMs,
          walSize,
          limit: maxThreads,
          checkedAt: ts,
          data: results.slice(),
          byThread: nextByThread,
        });
      }
      return results;
    } catch {
      return [];
    } finally {
      try { histDb?.close(); } catch {}
    }
  }

  function findPendingAsyncQuestions(limitOrOpts = 20, maybeOpts = {}) {
    return scanLatestTurnOfRecentThreads(
      limitOrOpts,
      maybeOpts,
      asyncCache,
      (c) => { asyncCache = c; },
      {},
      ({ tid, turnId, itemRows, lastUserIdx, results }) => {
        for (let i = lastUserIdx + 1; i < itemRows.length; i += 1) {
          const r = itemRows[i];
          const rawType = String(r?.item_type || '');
          if (rawType && rawType !== 'agentMessage' && rawType !== 'agent_message') continue;
          const parsed = parseSqlItemJson(r?.item_json);
          if (!parsed) continue;
          const pType = String(parsed.type || rawType || '');
          if (pType !== 'agentMessage' && pType !== 'agent_message') continue;
          const delivery = parsed.delivery ?? parsed.delivery_mode ?? null;
          const rawQs = parsed.questions ?? parsed.async_questions ?? null;
          if (delivery === 'async' && Array.isArray(rawQs) && rawQs.length > 0) {
            results.push({
              threadId: tid,
              turnId,
              itemId: String(parsed.id || parsed.item_id || r.item_id || ''),
              questions: rawQs,
            });
          }
        }
      }
    );
  }

  function findPendingPlanImplementations(limitOrOpts = 20, maybeOpts = {}) {
    return scanLatestTurnOfRecentThreads(
      limitOrOpts,
      maybeOpts,
      planCache,
      (c) => { planCache = c; },
      { requireCompleted: true },
      ({ tid, turnId, itemRows, lastUserIdx, results }) => {
        for (const r of itemRows) {
          const rawType = String(r?.item_type || '');
          if (rawType && rawType !== 'planImplementation' && rawType !== 'plan_implementation') continue;
          const parsed = parseSqlItemJson(r?.item_json);
          const pType = String(parsed?.type || rawType || '');
          if ((pType === 'planImplementation' || pType === 'plan_implementation') && (parsed?.isCompleted === true || parsed?.is_completed === true)) {
            return;
          }
        }
        for (let i = itemRows.length - 1; i > lastUserIdx; i -= 1) {
          const r = itemRows[i];
          const rawType = String(r?.item_type || '');
          if (rawType && rawType !== 'plan') continue;
          const parsed = parseSqlItemJson(r?.item_json);
          if (!parsed) continue;
          const pType = String(parsed.type || rawType || '');
          if (pType !== 'plan') continue;
          const planContent = String(parsed.text || '').trim();
          if (!planContent) continue;
          results.push({
            threadId: tid,
            turnId,
            itemId: String(parsed.id || parsed.item_id || r.item_id || ''),
            planContent,
          });
          return;
        }
      }
    );
  }

  function loadTurnStatuses(threadTurnPairs = []) {
    const pairs = Array.isArray(threadTurnPairs)
      ? threadTurnPairs.filter((p) => p && typeof p.threadId === 'string' && p.threadId && typeof p.turnId === 'string' && p.turnId)
      : [];
    const out = new Map();
    if (!pairs.length) return out;
    let db = null;
    try {
      db = openReadOnlySqlite(getHistoryDbPath());
      if (!db) return out;
      const stmt = db.prepare('SELECT status FROM thread_turns WHERE thread_id = ? AND turn_id = ? LIMIT 1');
      for (const { threadId, turnId } of pairs) {
        const row = stmt.get(threadId, turnId);
        if (row?.status) out.set(`${threadId}:${turnId}`, String(row.status).trim().toLowerCase());
      }
    } catch {} finally { try { db?.close(); } catch {} }
    return out;
  }

  function findThreadReferencedFile(threadId, realPath, baseCwd = '') {
    const tid = String(threadId || '').trim();
    const realKey = normalizePathKey(realPath);
    if (!tid || !realKey) return '';
    const cacheKey = `${tid}\0${realKey}`;
    const cached = threadRefVerifyCache.get(cacheKey);
    if (cached) return cached;
    const remember = (scope) => {
      if (!scope) return '';
      if (threadRefVerifyCache.size >= 256) threadRefVerifyCache.delete(threadRefVerifyCache.keys().next().value);
      threadRefVerifyCache.set(cacheKey, scope);
      return scope;
    };

    const base = path.basename(realPath);
    const baseLower = base.toLowerCase();
    const encLower = encodeURIComponent(base).toLowerCase();
    const hasEncDiff = Boolean(encLower && encLower !== baseLower);

    let db = null;
    try {
      const histPath = getHistoryDbPath();
      const st = fs.statSync(histPath, { throwIfNoEntry: false });
      if (st && st.isFile()) {
        db = openReadOnlySqlite(histPath);
        if (db) {
          const itemTypes = `'imageView','image_view','imageGeneration','image_generation','userMessage','user_message','fileChange','file_change','agentMessage','agent_message','plan'`;
          const matchCond = hasEncDiff ? '(instr(lower(item_json), ?) > 0 OR instr(lower(item_json), ?) > 0)' : 'instr(lower(item_json), ?) > 0';
          const runQuery = (limit) => {
            const args = hasEncDiff ? [tid, baseLower, encLower] : [tid, baseLower];
            try {
              return db.prepare(`SELECT item_type, item_json FROM thread_items INDEXED BY idx_thread_items_page WHERE thread_id = ? AND item_type IN (${itemTypes}) AND ${matchCond} ORDER BY rollout_ordinal DESC LIMIT ${limit}`).all(...args);
            } catch {
              return db.prepare(`SELECT item_type, item_json FROM thread_items WHERE thread_id = ? AND item_type IN (${itemTypes}) AND ${matchCond} ORDER BY rollout_ordinal DESC LIMIT ${limit}`).all(...args);
            }
          };
          const checkRows = (rows) => {
            for (const r of rows) {
              const parsed = parseSqlItemJson(r?.item_json);
              if (!parsed) continue;
              if (!parsed.type && r?.item_type) parsed.type = r.item_type;
              const hit = matchReferencedFilePath(extractCodexReferencedFilePaths(parsed, baseCwd), realPath, fs.realpathSync);
              if (hit) return hit;
            }
            return '';
          };
          const firstRows = runQuery(1);
          const firstHit = checkRows(firstRows);
          if (firstHit) return remember(firstHit);
          if (firstRows.length > 0) {
            const moreHit = checkRows(runQuery(30).slice(1));
            if (moreHit) return remember(moreHit);
          }
        }
      }
    } catch {
    } finally {
      try { db?.close(); } catch {}
    }

    const rolloutPath = lookupThreadRolloutPath(tid);
    if (!rolloutPath) return '';
    try {
      const st = fs.lstatSync(rolloutPath, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > MAX_ROLLOUT_QA_BYTES) return '';
      const raw = fs.readFileSync(rolloutPath, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        if (!line) continue;
        const low = line.toLowerCase();
        if (!low.includes(baseLower) && (!hasEncDiff || !low.includes(encLower))) continue;
        let obj;
        try { obj = JSON.parse(line); } catch { continue; }
        const p = obj?.payload;
        if (!p || typeof p !== 'object') continue;
        const candidates = [];
        if (obj.type === 'response_item' && p.type === 'function_call' && p.name === 'view_image' && typeof p.arguments === 'string') {
          try {
            const args = JSON.parse(p.arguments);
            if (args?.path) candidates.push({ type: 'imageView', path: args.path });
          } catch {}
        } else if (obj.type === 'event_msg' && (p.type === 'user_message' || p.type === 'agent_message' || p.type === 'view_image' || p.type === 'image_view')) {
          candidates.push(p);
        } else if (obj.type === 'response_item' && p.type === 'message') {
          candidates.push({ type: p.role === 'user' ? 'userMessage' : 'agentMessage', content: p.content });
        }
        for (const cand of candidates) {
          const hit = matchReferencedFilePath(extractCodexReferencedFilePaths(cand, baseCwd), realPath, fs.realpathSync);
          if (hit) return remember(hit);
        }
      }
    } catch {}
    return '';
  }

  return {
    get codexHome() { return getHome(); },
    readGlobalState,
    invalidateGlobalStateCache,
    getThreadHistoryCounts,
    getThreadOrigin,
    getThreadPolicyById,
    queryHistoryTurnsPage,
    loadHistoryCounts,
    loadTurnStatuses,
    invalidateCountsCache,
    listProjects,
    listThreads,
    readUnreadThreadIds,
    getThreadAnsweredQuestions,
    getThreadTokenUsage,
    getThreadSnapshot,
    findPendingAsyncQuestions,
    findPendingPlanImplementations,
    findThreadReferencedFile,
    listHostDirs,
    getGitStatus,
    getGitDiff,
  };
}
