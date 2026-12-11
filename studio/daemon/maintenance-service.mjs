/**
 * AGY Studio — Zero-LLM Daily Maintenance & Weekly Evolution Digest Service
 * (`studio/daemon/maintenance-service.mjs`)
 *
 * Pure acyclic leaf module (I8 hermetic DI, I10 subagent exclusion, I12 zero CoT).
 * Never mutates Antigravity internal state except reversible `UpdateConversation(archived: true)`
 * on explicit apply with host-provided `lsAddress` & `csrfToken`, and NEVER deletes worktrees or chats.
 */
import { transcriptPaths } from '../../core/shared/transcript.mjs';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  ANTIGRAVITY_BRAIN_DIR,
  HOME,
  NATIVE_PROJECTS_DIR,
  STATE_DIR,
  readJsonOrFallback,
  writeAtomicUtf8,
} from '../../core/daemon/env.mjs';
import { execGitAsync } from '../../core/daemon/git-exec.mjs';
import { resolveLocalProjectDir } from '../../core/daemon/projects.mjs';
import { resolveCanonicalRpcAction } from '../shared/rpc-contract.mjs';
import { readConversationListFromDisk } from '../../core/daemon/remote/disk-fallback.mjs';
import {
  CONV_WORKTREES_DIR,
  SAFE_CID_RE,
  extractNativeProjectFolderUris,
  loadConversationWorktreeMap,
  normalizeRealPath,
} from '../../core/daemon/worktrees.mjs';
import { listRepoWorktreesPorcelainAsync } from '../../core/shared/git-paths.mjs';
import { DEFAULT_STUDIO_PREFS, sanitizeStudioPrefs } from '../shared/prefs-schema.mjs';
import { readAuthorizedProjectCatalog } from './inbox-git-scan.mjs';
import { deriveLearnProjectKey, loadLearnProjectState } from './learn-pack-service.mjs';
import { isSubagentConversationFromDb } from './opus-gate-service.mjs';
import { sanitizeInline } from './receipt-transcript.mjs';

export const DAILY_CADENCE_MS = 24 * 60 * 60 * 1000;
export const WEEKLY_CADENCE_MS = 7 * 24 * 60 * 60 * 1000;
export const STALE_CHAT_AGE_MS = 14 * 24 * 60 * 60 * 1000;
export const MAX_STALE_CHATS = 25;

export const MAINTENANCE_RPC_ACTIONS = new Set([
  'getMaintenanceDigest',
  'refreshMaintenanceDigest',
  'snoozeMaintenanceDigest',
  'archiveStaleConversations',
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
  if (!stateDir) {
    cadenceCache.clear();
    return;
  }
  cadenceCache.delete(path.resolve(String(stateDir)));
}

function resolveNow(opts = {}) {
  const raw = typeof opts.now === 'function' ? opts.now() : opts.now;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : Date.now();
}

function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  const s = String(raw || '').trim();
  if (!s) return 0;
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

function resolvePaths(opts = {}) {
  const defaultAgDir = path.join(HOME, '.gemini', 'antigravity');
  const defaultStateDir = path.resolve(path.join(defaultAgDir, 'anti-claude'));
  const stateDir = path.resolve(opts.stateDir || process.env.ANTI_CLAUDE_STATE_DIR || STATE_DIR);
  const isCustomStateDir = path.resolve(stateDir) !== defaultStateDir;
  const antigravityDir = path.resolve(
    opts.antigravityDir ||
      process.env.ANTI_CLAUDE_ANTIGRAVITY_DIR ||
      (opts.conversationsDir
        ? path.dirname(opts.conversationsDir)
        : opts.brainDir
          ? path.dirname(opts.brainDir)
          : isCustomStateDir
            ? path.dirname(stateDir)
            : defaultAgDir)
  );
  const brainDir = path.resolve(
    opts.brainDir ||
      process.env.ANTI_CLAUDE_BRAIN_DIR ||
      (isCustomStateDir || opts.antigravityDir ? path.join(antigravityDir, 'brain') : ANTIGRAVITY_BRAIN_DIR)
  );
  const conversationsDir = path.resolve(
    opts.conversationsDir || process.env.ANTI_CLAUDE_CONVERSATIONS_DIR || path.join(antigravityDir, 'conversations')
  );
  const annotationsDir = path.resolve(
    opts.annotationsDir || process.env.ANTI_CLAUDE_ANNOTATIONS_DIR || path.join(antigravityDir, 'annotations')
  );
  const nativeProjectsDir = path.resolve(
    opts.nativeProjectsDir ||
      process.env.ANTI_CLAUDE_NATIVE_PROJECTS_DIR ||
      (isCustomStateDir ? path.join(stateDir, 'native-projects') : NATIVE_PROJECTS_DIR)
  );
  const convWtDir = path.resolve(
    opts.convWtDir || (isCustomStateDir ? path.join(stateDir, 'conv-worktrees') : CONV_WORKTREES_DIR)
  );
  const evolutionDir = path.join(stateDir, 'evolution');
  return {
    stateDir,
    isCustomStateDir,
    antigravityDir,
    brainDir,
    conversationsDir,
    annotationsDir,
    nativeProjectsDir,
    convWtDir,
    agConfigPath: opts.agConfigPath || path.join(path.dirname(antigravityDir), 'config', 'config.json'),
    evolutionDir,
    snapshotFile: path.join(evolutionDir, 'maintenance-snapshot.json'),
    snoozeFile: path.join(evolutionDir, 'maintenance-snooze.json'),
    studioPrefsFile: opts.studioPrefsFile || path.join(stateDir, 'studio-prefs.json'),
  };
}

function readJsonWithFs(filePath, fallback, fsImpl = fs) {
  if (!fsImpl || fsImpl === fs) return readJsonOrFallback(filePath, fallback);
  try {
    if (!fsImpl.existsSync(filePath)) return fallback;
    return JSON.parse(String(fsImpl.readFileSync(filePath, 'utf8') || ''));
  } catch {
    return fallback;
  }
}

function statFileWithOpts(filePath, opts = {}, fsImpl = fs) {
  if (typeof opts.fsStatsFn === 'function') {
    try {
      return opts.fsStatsFn(filePath) || null;
    } catch {
      return null;
    }
  }
  try {
    return fsImpl.statSync(filePath, { throwIfNoEntry: false }) || null;
  } catch {
    return null;
  }
}

export function loadMergedStudioPrefs(opts = {}) {
  const fsImpl = opts.fsImpl || fs;
  if (opts.prefs && typeof opts.prefs === 'object') {
    return sanitizeStudioPrefs({ ...DEFAULT_STUDIO_PREFS, ...opts.prefs }, DEFAULT_STUDIO_PREFS);
  }
  const paths = resolvePaths(opts);
  const raw = readJsonWithFs(paths.studioPrefsFile, null, fsImpl);
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return sanitizeStudioPrefs(raw, DEFAULT_STUDIO_PREFS);
  }
  return sanitizeStudioPrefs({ ...DEFAULT_STUDIO_PREFS }, DEFAULT_STUDIO_PREFS);
}

function resolveCatalog(paths, opts = {}, fsImpl = fs) {
  if (Array.isArray(opts.authorizedDirs)) {
    return readAuthorizedProjectCatalog({
      authorizedDirs: opts.authorizedDirs,
      nativeProjectsDir: paths.nativeProjectsDir,
    });
  }
  if (!paths.isCustomStateDir) {
    return readAuthorizedProjectCatalog({ nativeProjectsDir: paths.nativeProjectsDir });
  }
  // Hermetic isolation: never read host ~/.gemini/projects-registry.json when custom stateDir is set
  const dirs = [];
  const reg = readJsonWithFs(path.join(paths.stateDir, 'projects-registry.json'), null, fsImpl);
  if (Array.isArray(reg?.dirs)) {
    for (const d of reg.dirs) {
      const resolved = resolveLocalProjectDir(d);
      if (resolved) dirs.push(resolved);
    }
  }
  try {
    if (fsImpl.existsSync(paths.nativeProjectsDir)) {
      for (const ent of fsImpl.readdirSync(paths.nativeProjectsDir, { withFileTypes: true })) {
        const name = typeof ent === 'string' ? ent : ent?.name;
        if (!name || !name.endsWith('.json')) continue;
        const rec = readJsonWithFs(path.join(paths.nativeProjectsDir, name), null, fsImpl);
        for (const uri of extractNativeProjectFolderUris(rec)) {
          const resolved = resolveLocalProjectDir(uri);
          if (resolved) dirs.push(resolved);
        }
      }
    }
  } catch {}
  return readAuthorizedProjectCatalog({ authorizedDirs: dirs, nativeProjectsDir: paths.nativeProjectsDir });
}

function isArchivedConversation(cid, paths, conv, fsImpl = fs) {
  if (conv?.archived === true) return true;
  const pbPath = path.join(paths.annotationsDir, `${cid}.pbtxt`);
  try {
    if (fsImpl.existsSync(pbPath)) {
      const txt = String(fsImpl.readFileSync(pbPath, 'utf8') || '');
      if (/\barchived\s*:\s*true\b/i.test(txt)) return true;
    }
  } catch {}
  const jsonPath = path.join(paths.annotationsDir, `${cid}.json`);
  try {
    if (fsImpl.existsSync(jsonPath)) {
      const parsed = JSON.parse(String(fsImpl.readFileSync(jsonPath, 'utf8') || '{}'));
      if (parsed?.archived === true) return true;
    }
  } catch {}
  return false;
}

function isPinnedOrStarredConversation(cid, paths, conv, fsImpl = fs) {
  if (conv?.pinned === true || conv?.starred === true) return true;
  const pbPath = path.join(paths.annotationsDir, `${cid}.pbtxt`);
  try {
    if (fsImpl.existsSync(pbPath)) {
      const txt = String(fsImpl.readFileSync(pbPath, 'utf8') || '');
      if (/\b(?:pinned|starred)\s*:\s*true\b/i.test(txt)) return true;
    }
  } catch {}
  const jsonPath = path.join(paths.annotationsDir, `${cid}.json`);
  try {
    if (fsImpl.existsSync(jsonPath)) {
      const parsed = JSON.parse(String(fsImpl.readFileSync(jsonPath, 'utf8') || '{}'));
      if (parsed?.pinned === true || parsed?.starred === true) return true;
    }
  } catch {}
  return false;
}

function isChildOrSubagentConversation(cid, conv, paths, opts = {}) {
  if (conv?.isSubagent === true) return true;
  const rawParent = String(conv?.parentConversationId || conv?.parent_conversation_id || '').trim();
  if (rawParent && rawParent !== cid) return true;
  if (typeof opts.isSubagentFn === 'function') {
    try {
      if (opts.isSubagentFn(cid, { conversationsDir: paths.conversationsDir })) return true;
    } catch {}
  }
  return isSubagentConversationFromDb(cid, { conversationsDir: paths.conversationsDir });
}

function isRunningConversation(conv) {
  const rs = String(conv?.runState || '').trim();
  const st = String(conv?.status || '').trim().toUpperCase();
  return rs === 'RUN_STATE_RUNNING' || st === 'RUNNING' || conv?.turnActive === true || conv?.backgroundRunning === true;
}

function resolveAnchorDataDirs(paths, opts = {}) {
  if (opts.anchorsDataDir) return [path.resolve(opts.anchorsDataDir)];
  const raw = [
    path.join(paths.stateDir, 'anchors-data'),
    path.join(paths.antigravityDir, 'plugin_data', 'maga-anchors'),
    path.join(paths.stateDir, 'plugin-data', 'maga-anchors'),
  ];
  const seen = new Set();
  const out = [];
  for (const d of raw) {
    const resolved = path.resolve(d);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      out.push(resolved);
    }
  }
  return out;
}

function hasActiveStandingCron(cid, paths, fsImpl = fs, opts = {}) {
  const dirs = resolveAnchorDataDirs(paths, opts);
  const mergedKnown = {};
  const mergedKilled = {};
  let foundAny = false;
  let hasRetired = false;
  let retiredAt = 0;
  for (const dir of dirs) {
    const data = readJsonWithFs(path.join(dir, `${cid}.json`), null, fsImpl);
    if (!data || typeof data !== 'object') continue;
    foundAny = true;
    if (data.retiredParentSchedules?.toCid) {
      hasRetired = true;
      const rAt = Number(data.retiredParentSchedules.retiredAt) || 0;
      if (rAt > retiredAt) retiredAt = rAt;
    }
    if (data.knownCronTaskIds && typeof data.knownCronTaskIds === 'object') {
      Object.assign(mergedKnown, data.knownCronTaskIds);
    }
    if (data.killedCronTaskIds && typeof data.killedCronTaskIds === 'object') {
      Object.assign(mergedKilled, data.killedCronTaskIds);
    }
  }
  if (!foundAny) return false;
  for (const [taskId, meta] of Object.entries(mergedKnown)) {
    if (!meta || typeof meta !== 'object') continue;
    if (meta.cron !== true && meta.daemon !== true) continue;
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
  } catch {
    return null;
  }
}

async function runGh(args, cwd, opts = {}) {
  const fn =
    typeof opts.execGhImpl === 'function'
      ? opts.execGhImpl
      : (ghArgs, ghOpts) =>
          new Promise((resolve) => {
            execFile(
              'gh',
              ghArgs,
              { cwd: ghOpts?.cwd, timeout: ghOpts?.timeout || 5000, maxBuffer: 256 * 1024, encoding: 'utf8', windowsHide: true },
              (err, stdout) => {
                resolve({ ok: !err, code: err ? 1 : 0, stdout: String(stdout || '') });
              }
            );
          });
  try {
    const res = await fn(args, { cwd, timeout: 5000 });
    if (res === null || res === undefined) return { ok: false, stdout: '' };
    if (typeof res === 'string') return { ok: true, stdout: res };
    const ok = res.ok !== undefined ? Boolean(res.ok) : res.code === 0 || res.status === 0;
    return { ok, stdout: String(res.stdout || '') };
  } catch {
    return { ok: false, stdout: '' };
  }
}

async function readRepoGitInfoAsync(repoRoot, opts = {}) {
  const empty = { isGitRepo: false, defaultBranch: '', hasBranchList: false, existingBranches: new Set(), mergedBranches: new Set(), latestTag: '', commitsSinceTag: 0 };
  if (!repoRoot) return empty;
  const refsOut = await runGit(repoRoot, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], 2000, opts);
  const existingBranches = new Set();
  const hasBranchList = refsOut !== null;
  if (refsOut !== null) {
    for (const line of refsOut.split(/\r?\n/)) {
      const name = line.trim();
      if (name) existingBranches.add(name);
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
      if (mergedOut !== null) {
        defaultBranch = cand;
        break;
      }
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
  const tagOut = await runGit(repoRoot, ['describe', '--tags', '--abbrev=0'], 1500, opts);
  const latestTag = tagOut ? tagOut.trim() : '';
  let commitsSinceTag = 0;
  if (latestTag) {
    const cntOut = await runGit(repoRoot, ['rev-list', `${latestTag}..HEAD`, '--count'], 1500, opts);
    const n = Number.parseInt(String(cntOut || '').trim(), 10);
    if (Number.isFinite(n) && n >= 0) commitsSinceTag = n;
  }
  return { isGitRepo: true, defaultBranch: defaultBranch || 'main', hasBranchList, existingBranches, mergedBranches, latestTag, commitsSinceTag };
}

function countUnreleasedChangelogBullets(repoRoot, opts, fsImpl = fs) {
  const clPath = path.join(repoRoot, 'CHANGELOG.md');
  try {
    if (!fsImpl.existsSync(clPath)) return 0;
    const st = statFileWithOpts(clPath, opts, fsImpl);
    if (st && st.isFile && !st.isFile()) return 0;
    const lines = String(fsImpl.readFileSync(clPath, 'utf8') || '').split(/\r?\n/);
    let inUnreleased = false;
    let count = 0;
    for (const line of lines) {
      if (/^##\s+\[Unreleased\]/i.test(line)) {
        inUnreleased = true;
        continue;
      }
      if (inUnreleased && /^##\s+/.test(line)) break;
      if (inUnreleased && /^\s*[-*]\s+\S/.test(line)) count += 1;
    }
    return count;
  } catch {
    return 0;
  }
}

function collectGuardFriction(paths, now, fsImpl = fs, opts = {}) {
  const deniesByCid = new Map();
  for (const anchorsDir of resolveAnchorDataDirs(paths, opts)) {
    try {
      if (!fsImpl.existsSync(anchorsDir)) continue;
      for (const ent of fsImpl.readdirSync(anchorsDir, { withFileTypes: true })) {
        const name = typeof ent === 'string' ? ent : ent?.name;
        if (!name || !name.endsWith('.json')) continue;
        const parsed = readJsonWithFs(path.join(anchorsDir, name), null, fsImpl);
        const cnt = Number(parsed?.zombieCronDenyCount);
        if (Number.isFinite(cnt) && cnt > 0) {
          const prev = deniesByCid.get(name) || 0;
          deniesByCid.set(name, Math.max(prev, Math.floor(cnt)));
        }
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

async function collectWeeklyLearnRadar(catalog, conversations, convWtMap, paths, opts, fsImpl, now) {
  let harvestMod = opts.learnHarvestImpl || null;
  if (!harvestMod) {
    try {
      harvestMod = await import('./learn-harvest.mjs');
    } catch {
      harvestMod = null;
    }
  }
  const learnRadar = [];
  const wtEntries = convWtMap?.entries || {};
  const harvestOpts = { ...opts, brainDir: paths.brainDir, fsImpl, now };

  for (const repo of catalog.list) {
    let structuralRotFindings = [];
    let structuralRotCount = 0;
    if (typeof harvestMod?.scanRuleStructuralRot === 'function') {
      try {
        const rawRot = await harvestMod.scanRuleStructuralRot(repo.dirPath, harvestOpts);
        const list = Array.isArray(rawRot)
          ? rawRot
          : Array.isArray(rawRot?.findings)
            ? rawRot.findings
            : Array.isArray(rawRot?.items)
              ? rawRot.items
              : [];
        structuralRotFindings = list.slice(0, 20);
        structuralRotCount = Number.isFinite(rawRot?.count) ? Number(rawRot.count) : list.length;
      } catch {}
    }

    const repoCids = [];
    const seen = new Set();
    for (const conv of conversations) {
      const cid = String(conv?.id || conv?.cid || '').trim();
      if (!cid || seen.has(cid)) continue;
      const bind = wtEntries[cid];
      const bindNorm = bind?.repoRoot ? normalizeRealPath(bind.repoRoot) : '';
      const convRepoNorm = conv?.repoRoot ? normalizeRealPath(conv.repoRoot) : '';
      if (conv.projectId === repo.id || bindNorm === repo.norm || convRepoNorm === repo.norm) {
        seen.add(cid);
        repoCids.push(cid);
      }
    }
    for (const [cid, bind] of Object.entries(wtEntries)) {
      if (seen.has(cid) || !SAFE_CID_RE.test(cid)) continue;
      if (bind?.repoRoot && normalizeRealPath(bind.repoRoot) === repo.norm) {
        if (!isChildOrSubagentConversation(cid, null, paths, opts)) {
          seen.add(cid);
          repoCids.push(cid);
        }
      }
    }

    let correctionPairCount = 0;
    const learnKey = deriveLearnProjectKey(repo.dirPath, repo.id);
    const learnState = loadLearnProjectState(learnKey, { stateDir: paths.stateDir });
    const watermarkMs = Number(learnState?.watermarkMs) || 0;
    const pairCutoffMs = Math.max(now - 14 * DAILY_CADENCE_MS, watermarkMs);
    const learnSessionSet = new Set(Array.isArray(learnState?.learnSessionCids) ? learnState.learnSessionCids : []);
    if (typeof harvestMod?.extractCorrectionOutcomePairs === 'function') {
      for (const cid of repoCids.slice(0, 20)) {
        if (learnSessionSet.has(cid)) continue;
        try {
          const rawPairs = await harvestMod.extractCorrectionOutcomePairs(cid, harvestOpts);
          const list = Array.isArray(rawPairs)
            ? rawPairs
            : Array.isArray(rawPairs?.pairs)
              ? rawPairs.pairs
              : Array.isArray(rawPairs?.items)
                ? rawPairs.items
                : null;
          if (list) {
            for (const p of list) {
              const ts = Number(p?.ts) || 0;
              if (watermarkMs > 0 ? ts > pairCutoffMs : (!ts || ts > pairCutoffMs)) {
                correctionPairCount += 1;
              }
            }
          } else if (Number.isFinite(rawPairs?.count)) {
            correctionPairCount += Number(rawPairs.count);
          }
        } catch {}
      }
    }

    learnRadar.push({
      repoRoot: repo.dirPath,
      projectName: repo.name,
      projectId: repo.id,
      correctionPairCount,
      structuralRotCount,
      structuralRotFindings,
    });
  }
  learnRadar.sort(
    (a, b) => (b.correctionPairCount + b.structuralRotCount) - (a.correctionPairCount + a.structuralRotCount)
  );
  return learnRadar;
}

export function computeActionableCount(snapshot) {
  const stale = Array.isArray(snapshot?.staleChats) ? snapshot.staleChats.length : 0;
  const orphans = Array.isArray(snapshot?.orphanWorktrees) ? snapshot.orphanWorktrees.length : 0;
  const learn = Array.isArray(snapshot?.learnRadar)
    ? snapshot.learnRadar.filter((l) => Number(l?.correctionPairCount || 0) > 0 || Number(l?.structuralRotCount || 0) > 0).length
    : 0;
  return stale + orphans + learn;
}

function buildDigest(snapshot, snooze, prefs, now) {
  const snoozedUntilMs = Number(snooze?.snoozedUntilMs) > 0 ? Math.floor(Number(snooze.snoozedUntilMs)) : 0;
  const base = snapshot && typeof snapshot === 'object' ? snapshot : {};
  return {
    ok: true,
    enabled: prefs.maintenanceDigestEnabled !== false,
    snoozed: Boolean(snoozedUntilMs > now),
    snoozedUntilMs,
    generatedAtMs: Number(base.generatedAtMs) || 0,
    actionableCount: computeActionableCount(base),
    staleChats: Array.isArray(base.staleChats) ? base.staleChats : [],
    orphanWorktrees: Array.isArray(base.orphanWorktrees) ? base.orphanWorktrees : [],
    releaseRadar: Array.isArray(base.releaseRadar) ? base.releaseRadar : [],
    guardFriction: {
      zombieCronDenies: Number(base.guardFriction?.zombieCronDenies) || 0,
      recentBursts: Array.isArray(base.guardFriction?.recentBursts) ? base.guardFriction.recentBursts : [],
    },
    learnRadar: Array.isArray(base.learnRadar) ? base.learnRadar : [],
  };
}

export function getMaintenanceDigest(opts = {}) {
  const fsImpl = opts.fsImpl || fs;
  const paths = resolvePaths(opts);
  const now = resolveNow(opts);
  const prefs = loadMergedStudioPrefs(opts);
  const snapshot = readJsonWithFs(paths.snapshotFile, null, fsImpl);
  const snooze = readJsonWithFs(paths.snoozeFile, null, fsImpl);
  return buildDigest(snapshot, snooze, prefs, now);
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

export async function runMaintenanceTick(opts = {}) {
  const fsImpl = opts.fsImpl || fs;
  const paths = resolvePaths(opts);
  const scopeStaleToRepos = opts.scopeStaleToRepos === true;
  const persist = opts.persist !== undefined ? Boolean(opts.persist) : !scopeStaleToRepos;
  const canUseFastCache =
    persist &&
    !opts.force &&
    !opts.forceCadence &&
    !opts.prefs;

  if (canUseFastCache) {
    const cached = cadenceCache.get(paths.stateDir);
    if (cached) {
      const nowFast = resolveNow(opts);
      const withinWindow =
        nowFast < cached.nextDueAt &&
        (opts.now === undefined || nowFast >= cached.baseTimeMs);
      if (withinWindow) {
        return cached.enabled
          ? { ok: true, skipped: 'cadence', enabled: true }
          : { ok: true, skipped: 'disabled', enabled: false };
      }
      if (!cached.enabled && nowFast >= cached.nextDueAt) {
        const prefsSt = statFileWithOpts(paths.studioPrefsFile, opts, fsImpl);
        const prefsMtime = Number(prefsSt?.mtimeMs) || 0;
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
      const prefsSt = statFileWithOpts(paths.studioPrefsFile, opts, fsImpl);
      const snapSt = statFileWithOpts(paths.snapshotFile, opts, fsImpl);
      setCadenceCacheEntry(paths.stateDir, {
        enabled: false,
        baseTimeMs: nowDisabled,
        nextDueAt: nowDisabled + DISABLED_RECHECK_MS,
        prefsMtime: Number(prefsSt?.mtimeMs) || 0,
        snapMtime: Number(snapSt?.mtimeMs) || 0,
      });
    }
    return { ok: true, skipped: 'disabled', enabled: false };
  }
  const lockKey = persist
    ? paths.stateDir
    : `${paths.stateDir}:scoped:${Array.isArray(opts.authorizedDirs) ? opts.authorizedDirs.join('|') : ''}`;
  if (inFlightTicks.has(lockKey)) return inFlightTicks.get(lockKey);

  const task = (async () => {
    await Promise.resolve();
    const now = resolveNow(opts);
    const prevSnapshot = persist ? readJsonWithFs(paths.snapshotFile, null, fsImpl) : null;
    const snooze = readJsonWithFs(paths.snoozeFile, null, fsImpl);
    if (
      persist &&
      !opts.force &&
      !opts.forceCadence &&
      prevSnapshot?.generatedAtMs > 0 &&
      now - prevSnapshot.generatedAtMs < DAILY_CADENCE_MS
    ) {
      if (canUseFastCache) {
        const prefsSt = statFileWithOpts(paths.studioPrefsFile, opts, fsImpl);
        const snapSt = statFileWithOpts(paths.snapshotFile, opts, fsImpl);
        setCadenceCacheEntry(paths.stateDir, {
          enabled: true,
          baseTimeMs: prevSnapshot.generatedAtMs,
          nextDueAt: prevSnapshot.generatedAtMs + DAILY_CADENCE_MS,
          prefsMtime: Number(prefsSt?.mtimeMs) || 0,
          snapMtime: Number(snapSt?.mtimeMs) || 0,
        });
      }
      return { ok: true, skipped: 'cadence', ...buildDigest(prevSnapshot, snooze, prefs, now) };
    }

    const catalog = resolveCatalog(paths, opts, fsImpl);
    const convWtMap = loadConversationWorktreeMap({ convWtDir: paths.convWtDir });
    const rawConvs = Array.isArray(opts.conversations)
      ? opts.conversations
      : readConversationListFromDisk({ includeSubagents: false, antigravityDir: paths.antigravityDir, agConfigPath: paths.agConfigPath })
          ?.conversations || [];

    const repoGitCache = new Map();
    const getRepoGitInfo = async (repoRoot) => {
      const key = repoRoot ? normalizeRealPath(repoRoot) : '';
      if (!key) return null;
      if (!repoGitCache.has(key)) repoGitCache.set(key, await readRepoGitInfoAsync(repoRoot, opts));
      return repoGitCache.get(key);
    };

    const catalogNorms = new Set(catalog.list.map((r) => r.norm).filter(Boolean));
    const minMergedIdleMs =
      opts.minMergedIdleMs !== undefined ? Math.max(0, Number(opts.minMergedIdleMs) || 0) : DAILY_CADENCE_MS;
    const topLevelConversations = [];
    const staleChats = [];
    for (const conv of rawConvs) {
      const cid = String(conv?.id || conv?.cid || '').trim();
      if (!cid || !SAFE_CID_RE.test(cid)) continue;
      if (isChildOrSubagentConversation(cid, conv, paths, opts)) continue;
      topLevelConversations.push(conv);
      if (isArchivedConversation(cid, paths, conv, fsImpl)) continue;
      if (isPinnedOrStarredConversation(cid, paths, conv, fsImpl)) continue;
      if (isRunningConversation(conv)) continue;
      if (hasActiveStandingCron(cid, paths, fsImpl, opts)) continue;

      const binding = convWtMap?.entries?.[cid] || null;
      const projEntry = (conv?.projectId && catalog.byProjectId.get(conv.projectId)) || null;
      const repoRoot = binding?.repoRoot || projEntry?.dirPath || conv?.repoRoot || '';
      const repoNorm = repoRoot ? normalizeRealPath(repoRoot) : '';
      if (scopeStaleToRepos && !projEntry && (!repoNorm || !catalogNorms.has(repoNorm))) {
        continue;
      }
      const branch = String(binding?.branch || '').trim();
      let updatedAtMs = parseTimestampMs(conv?.updatedAtMs || conv?.updatedAt || conv?.lastModifiedTime);
      if (!updatedAtMs) {
        const logSt = statFileWithOpts(transcriptPaths(cid, { brainDir: paths.brainDir })?.full, opts, fsImpl);
        if (logSt?.mtimeMs) updatedAtMs = Math.floor(logSt.mtimeMs);
      }
      const ageDays = updatedAtMs > 0 ? Math.max(0, Math.floor((now - updatedAtMs) / DAILY_CADENCE_MS)) : 0;

      let reason = '';
      if (branch && repoRoot && (updatedAtMs === 0 || now - updatedAtMs >= minMergedIdleMs)) {
        const gitInfo = await getRepoGitInfo(repoRoot);
        if (gitInfo?.isGitRepo && branch !== gitInfo.defaultBranch && branch !== 'main' && branch !== 'master') {
          if (gitInfo.mergedBranches.has(branch) || (gitInfo.hasBranchList && !gitInfo.existingBranches.has(branch))) {
            reason = 'merged';
          }
        }
      }
      if (!reason && updatedAtMs > 0 && now - updatedAtMs > STALE_CHAT_AGE_MS) {
        reason = 'stale';
      }
      if (reason) {
        staleChats.push({
          cid,
          title: sanitizeInline(conv?.title || conv?.summary || cid, 120),
          reason,
          repoRoot,
          branch,
          ageDays,
        });
      }
    }
    staleChats.sort((a, b) => (a.reason === b.reason ? b.ageDays - a.ageDays : a.reason === 'merged' ? -1 : 1));
    const cappedStaleChats = staleChats.slice(0, MAX_STALE_CHATS);

    const orphanWorktrees = [];
    const releaseRadar = [];
    let ghChecked = false;
    let ghAvailable = false;

    for (const repo of catalog.list) {
      const gitInfo = await getRepoGitInfo(repo.dirPath);
      const wtRes =
        typeof opts.listWorktreesImpl === 'function'
          ? await Promise.resolve(opts.listWorktreesImpl(repo.dirPath)).catch(() => null)
          : await listRepoWorktreesPorcelainAsync(repo.dirPath).catch(() => null);
      const worktrees = Array.isArray(wtRes) ? wtRes : wtRes?.ok && Array.isArray(wtRes.worktrees) ? wtRes.worktrees : [];

      for (const wt of worktrees) {
        if (!wt || wt.isMain || wt.bare || wt.prunable || wt.detached) continue;
        const branch = String(wt.branch || '').trim();
        const wtPath = String(wt.realPath || wt.path || wt.worktreePath || '').trim();
        if (!branch || !wtPath) continue;
        if (branch === 'main' || branch === 'master' || (gitInfo?.defaultBranch && branch === gitInfo.defaultBranch)) continue;
        if (!gitInfo?.mergedBranches?.has(branch)) continue;
        const statusOut = await runGit(wtPath, ['status', '--porcelain'], 1500, opts);
        if (statusOut !== null && statusOut.trim() === '') {
          orphanWorktrees.push({ repoRoot: repo.dirPath, worktreePath: wtPath, branch });
        }
      }

      if (!ghChecked) {
        ghChecked = true;
        const authRes = await runGh(['auth', 'status'], repo.dirPath, opts);
        ghAvailable = authRes.ok;
      }
      let openPrs = [];
      if (ghAvailable) {
        const prRes = await runGh(['pr', 'list', '--limit', '10', '--json', 'number,title,url,updatedAt'], repo.dirPath, opts);
        if (prRes.ok && prRes.stdout.trim()) {
          try {
            const parsedPrs = JSON.parse(prRes.stdout);
            if (Array.isArray(parsedPrs)) {
              openPrs = parsedPrs.slice(0, 10).map((pr) => ({
                number: Number(pr?.number) || 0,
                title: sanitizeInline(pr?.title || '', 120),
                url: String(pr?.url || ''),
                updatedAt: String(pr?.updatedAt || ''),
              }));
            }
          } catch {}
        }
      }
      releaseRadar.push({
        repoRoot: repo.dirPath,
        projectName: repo.name,
        unreleasedCount: countUnreleasedChangelogBullets(repo.dirPath, opts, fsImpl),
        commitsSinceTag: gitInfo?.commitsSinceTag || 0,
        latestTag: gitInfo?.latestTag || '',
        ghAvailable,
        openPrs,
      });
    }

    const guardFriction = collectGuardFriction(paths, now, fsImpl, opts);
    const lastWeeklyAt = Number(prevSnapshot?.lastWeeklyAt) || 0;
    const shouldRunWeekly = Boolean(opts.force || opts.forceWeekly || !lastWeeklyAt || now - lastWeeklyAt >= WEEKLY_CADENCE_MS);
    const learnRadar = shouldRunWeekly
      ? await collectWeeklyLearnRadar(catalog, topLevelConversations, convWtMap, paths, opts, fsImpl, now)
      : Array.isArray(prevSnapshot?.learnRadar)
        ? prevSnapshot.learnRadar
        : [];

    const nextSnapshot = {
      schema: 1,
      generatedAtMs: now,
      lastDailyAt: now,
      lastWeeklyAt: shouldRunWeekly ? now : lastWeeklyAt,
      staleChats: cappedStaleChats,
      orphanWorktrees,
      releaseRadar,
      guardFriction,
      learnRadar,
    };
    nextSnapshot.actionableCount = computeActionableCount(nextSnapshot);
    if (persist) {
      fs.mkdirSync(paths.evolutionDir, { recursive: true });
      writeAtomicUtf8(paths.snapshotFile, `${JSON.stringify(nextSnapshot, null, 2)}\n`);
      if (!opts.prefs) {
        const prefsSt = statFileWithOpts(paths.studioPrefsFile, opts, fsImpl);
        const snapSt = statFileWithOpts(paths.snapshotFile, opts, fsImpl);
        const isEnabled = prefs.maintenanceDigestEnabled !== false;
        setCadenceCacheEntry(paths.stateDir, {
          enabled: isEnabled,
          baseTimeMs: now,
          nextDueAt: isEnabled ? now + DAILY_CADENCE_MS : now + DISABLED_RECHECK_MS,
          prefsMtime: Number(prefsSt?.mtimeMs) || 0,
          snapMtime: Number(snapSt?.mtimeMs) || 0,
        });
      } else {
        invalidateMaintenanceSchedule(paths.stateDir);
      }
    }
    return buildDigest(nextSnapshot, snooze, prefs, now);
  })().finally(() => {
    inFlightTicks.delete(lockKey);
  });

  inFlightTicks.set(lockKey, task);
  return task;
}

export async function archiveStaleConversations(payload = {}, opts = {}) {
  const fsImpl = opts.fsImpl || fs;
  const paths = resolvePaths(opts);
  const snapshot = readJsonWithFs(paths.snapshotFile, null, fsImpl);
  const rawTargets = Array.isArray(payload?.cids)
    ? payload.cids
    : Array.isArray(snapshot?.staleChats)
      ? snapshot.staleChats.map((c) => c?.cid).filter(Boolean)
      : [];

  const convSource = Array.isArray(opts.conversations)
    ? opts.conversations
    : readConversationListFromDisk({ includeSubagents: true, antigravityDir: paths.antigravityDir, agConfigPath: paths.agConfigPath })
        ?.conversations || [];
  const convByCid = new Map();
  for (const c of convSource) {
    const id = String(c?.id || c?.cid || '').trim();
    if (id) convByCid.set(id, c);
  }

  const scopeStaleToRepos = opts.scopeStaleToRepos === true && Array.isArray(opts.authorizedDirs);
  const scopeCatalog = scopeStaleToRepos ? resolveCatalog(paths, opts, fsImpl) : null;
  const scopeNorms = scopeCatalog ? new Set(scopeCatalog.list.map((r) => r.norm).filter(Boolean)) : null;
  const convWtMap = scopeStaleToRepos ? loadConversationWorktreeMap({ convWtDir: paths.convWtDir }) : null;
  const excludeSet = new Set(
    Array.isArray(payload?.excludeCids) ? payload.excludeCids.map((x) => String(x || '').trim()).filter(Boolean) : []
  );

  const candidates = [];
  const skipped = [];
  const seen = new Set();
  for (const rawCid of rawTargets) {
    const cid = String(rawCid || '').trim();
    if (!cid || seen.has(cid)) continue;
    seen.add(cid);
    if (!SAFE_CID_RE.test(cid)) {
      skipped.push({ cid, reason: 'invalid_cid' });
      continue;
    }
    if (excludeSet.has(cid)) {
      skipped.push({ cid, reason: 'active_window' });
      continue;
    }
    const conv = convByCid.get(cid) || null;
    if (scopeStaleToRepos && scopeCatalog && scopeNorms) {
      const binding = convWtMap?.entries?.[cid] || null;
      const projEntry = (conv?.projectId && scopeCatalog.byProjectId.get(conv.projectId)) || null;
      const repoRoot = binding?.repoRoot || projEntry?.dirPath || conv?.repoRoot || '';
      const repoNorm = repoRoot ? normalizeRealPath(repoRoot) : '';
      if (!projEntry && (!repoNorm || !scopeNorms.has(repoNorm))) {
        skipped.push({ cid, reason: 'out_of_scope' });
        continue;
      }
    }
    if (isChildOrSubagentConversation(cid, conv, paths, opts)) {
      skipped.push({ cid, reason: 'subagent' });
      continue;
    }
    if (isArchivedConversation(cid, paths, conv, fsImpl)) {
      skipped.push({ cid, reason: 'already_archived' });
      continue;
    }
    if (isPinnedOrStarredConversation(cid, paths, conv, fsImpl)) {
      skipped.push({ cid, reason: 'pinned_or_starred' });
      continue;
    }
    if (isRunningConversation(conv)) {
      skipped.push({ cid, reason: 'running' });
      continue;
    }
    if (hasActiveStandingCron(cid, paths, fsImpl, opts)) {
      skipped.push({ cid, reason: 'active_cron' });
      continue;
    }
    candidates.push(cid);
  }

  if (payload?.dryRun === true) {
    return { ok: true, dryRun: true, candidates, archived: [], skipped };
  }
  if (candidates.length === 0) {
    return { ok: true, dryRun: false, candidates: [], archived: [], skipped };
  }

  const rawLs = opts.lsAddress !== undefined ? opts.lsAddress : process.env.ANTIGRAVITY_LS_ADDRESS;
  const rawCsrf = opts.csrfToken !== undefined ? opts.csrfToken : process.env.ANTIGRAVITY_CSRF_TOKEN;
  const lsAddress = String(rawLs || '').trim();
  const csrfToken = String(rawCsrf || '').trim();
  const fetchFn = opts.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  if (!lsAddress || !csrfToken || !fetchFn || !VALID_LOOPBACK_HOST_RE.test(lsAddress)) {
    return { ok: false, reason: 'needs_window', candidates, archived: [], skipped };
  }

  const archived = [];
  for (const cid of candidates) {
    try {
      const res = await fetchFn(`http://${lsAddress}/product.v1.ConversationService/UpdateConversation`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrfToken,
        },
        body: JSON.stringify({ conversationId: cid, annotations: { archived: true } }),
      });
      if (!res || !res.ok) {
        skipped.push({ cid, reason: `http_${res?.status || 'error'}` });
        continue;
      }
      const data = await res.json().catch(() => null);
      if (data?.annotations?.archived !== true && data?.conversation?.annotations?.archived !== true) {
        skipped.push({ cid, reason: 'unverified_response' });
        continue;
      }
      archived.push(cid);
    } catch {
      skipped.push({ cid, reason: 'network_error' });
    }
  }

  if (archived.length > 0 && snapshot && Array.isArray(snapshot.staleChats)) {
    const archivedSet = new Set(archived);
    snapshot.staleChats = snapshot.staleChats.filter((item) => !archivedSet.has(item?.cid));
    snapshot.actionableCount = computeActionableCount(snapshot);
    fs.mkdirSync(paths.evolutionDir, { recursive: true });
    writeAtomicUtf8(paths.snapshotFile, `${JSON.stringify(snapshot, null, 2)}\n`);
    invalidateMaintenanceSchedule(paths.stateDir);
  }

  return {
    ok: archived.length > 0,
    ...(archived.length === 0 ? { reason: 'archive_failed' } : {}),
    dryRun: false,
    candidates,
    archived,
    skipped,
  };
}

export async function handleMaintenanceRpc(action, payload = {}, opts = {}) {
  const canonicalAction = resolveCanonicalRpcAction(action);
  if (canonicalAction === 'maintenance.digest.get') return getMaintenanceDigest(opts);
  if (canonicalAction === 'maintenance.digest.refresh') {
    const tickRes = await runMaintenanceTick({
      ...opts,
      forceCadence: true,
      ...(payload?.force === true ? { force: true } : {}),
      ...(payload?.forceWeekly === true ? { forceWeekly: true } : {}),
    });
    const digest = getMaintenanceDigest(opts);
    return tickRes?.skipped === 'disabled' ? { ...digest, skipped: 'disabled' } : digest;
  }
  if (canonicalAction === 'maintenance.digest.snooze') {
    const res = snoozeMaintenanceDigest(payload, opts);
    return { ...getMaintenanceDigest(opts), ...res };
  }
  if (canonicalAction === 'maintenance.conversations.archive') {
    return archiveStaleConversations(payload, opts);
  }
  return { ok: false, error: `unknown_maintenance_action:${action}` };
}
