/**
 * AGY Studio — Cross-Session Learn Pack Orchestrator (`studio/daemon/learn-pack-service.mjs`)
 *
 * Zero-LLM, zero-CoT, zero-repo-pollution cross-session evidence aggregator:
 * - Discovers top-level project conversations via `readConversationListFromDisk` + worktree bindings,
 *   excluding child/subagent sessions and prior Learn Pack sessions (stateful + stateless guards).
 * - Stores watermark, issued signature ledger, learnSessionCids, and governance target SHA-256
 *   snapshots strictly under `STATE_DIR/learn-state/` (never polluting target repositories).
 * - Precomputes a `local-only` vs `git-tracked` Target Path Routing Table via read-only Git checks
 *   so approved skills/rules never hit `guard-main-branch` or get wiped on `wt:clean`.
 */
import { transcriptPaths } from '../../core/shared/transcript.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ANTIGRAVITY_BRAIN_DIR,
  HOME,
  NATIVE_PROJECTS_DIR,
  STATE_DIR,
  UUID_RE,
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
  loadConversationWorktreeMap,
  normalizeRealPath,
} from '../../core/daemon/worktrees.mjs';
import { findGitRootsNoSpawn, getRealPathPreserveCase } from '../../core/shared/git-paths.mjs';
import { getSafeCid } from '../../core/shared/proto-wire.mjs';
import { redactSensitiveText } from '../../core/shared/redact.mjs';
import { readAuthorizedProjectCatalog } from './inbox-git-scan.mjs';
import {
  DEFAULT_MAX_HARVEST_BYTES,
  DEFAULT_MAX_USER_TURNS,
  extractCorrectionOutcomePairs,
  harvestTranscriptSignals,
  isLearnEchoTranscript,
  scanRuleStructuralRot,
} from './learn-harvest.mjs';
import { renderLearnPackArchiveMarkdown, renderLearnPackPromptWithMeta } from './learn-prompt.mjs';
import {
  LINEAGE_V4_DIR_NAME,
  V4_ANCHOR_KINDS,
  computeLogicalAnchorKey,
  filterAgainstActiveWorktreeRules,
  listActiveRepoPitfalls,
  normalizeCharterInlineText,
  normalizeV4Item,
  normalizeWorktreePathForStorage,
  readRepoPitfallsSnapshotReadOnly,
  verifyPrimaryParentChat,
} from './lineage-anchors-v4.mjs';
import { isSubagentConversationFromDb } from './opus-gate-service.mjs';
import { sanitizeInline } from './receipt-transcript.mjs';

export const LEARN_PACK_ACTIONS = new Set([
  'buildLearnPack',
  'recordLearnPackSession',
  'getLearnPackStatus',
]);

export const DEFAULT_LEARN_WINDOW_DAYS = 14;
export const MAX_LEARN_CHATS = 60;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_LEARN_SESSION_CIDS = 200;
const MAX_LEARN_PACK_ARCHIVES = 20;
const MAX_ISSUED_SIGS = 500;

function resolveDirs(opts = {}) {
  const homeDir = opts.homeDir || HOME;
  const stateDir = opts.stateDir || STATE_DIR;
  const brainDir = opts.brainDir || ANTIGRAVITY_BRAIN_DIR;
  const antigravityDir = opts.antigravityDir || path.join(homeDir, '.gemini', 'antigravity');
  const conversationsDir =
    opts.conversationsDir ||
    process.env.ANTI_CLAUDE_CONVERSATIONS_DIR ||
    path.join(antigravityDir, 'conversations');
  const nativeProjectsDir = opts.nativeProjectsDir || NATIVE_PROJECTS_DIR;
  const agConfigPath = opts.agConfigPath || path.join(homeDir, '.gemini', 'config', 'config.json');
  const convWtDir = opts.convWtDir || (opts.stateDir ? path.join(stateDir, 'conv-worktrees') : CONV_WORKTREES_DIR);
  return {
    homeDir,
    stateDir,
    brainDir,
    antigravityDir,
    conversationsDir,
    nativeProjectsDir,
    agConfigPath,
    convWtDir,
  };
}

function clampDays(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_LEARN_WINDOW_DAYS;
  return Math.max(1, Math.min(90, Math.floor(n)));
}

function normalizePathKey(rawPath, platform = process.platform) {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  let real = s;
  if (platform === process.platform && fs.existsSync(s)) {
    try {
      real = getRealPathPreserveCase(s);
    } catch {}
  }
  const fwd = real.replace(/\\/g, '/').replace(/\/+$/, '');
  return platform === 'darwin' || platform === 'win32' ? fwd.toLowerCase() : fwd;
}

export function deriveLearnProjectKey(repoRoot = '', projectId = '', platform = process.platform) {
  const normRoot = normalizePathKey(repoRoot, platform);
  const seed = normRoot || String(projectId || '').trim() || 'workspace';
  return crypto.createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 16);
}

function getStateFilePath(stateDir, projectKey) {
  return path.join(stateDir, 'learn-state', `${path.basename(projectKey)}.json`);
}

export function loadLearnProjectState(projectKey, opts = {}) {
  const { stateDir } = resolveDirs(opts);
  const filePath = getStateFilePath(stateDir, projectKey);
  const raw = readJsonOrFallback(filePath, null);
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    schema: 1,
    projectKey,
    repoRoot: typeof src.repoRoot === 'string' ? src.repoRoot : '',
    watermarkMs: Number(src.watermarkMs) > 0 ? Math.floor(Number(src.watermarkMs)) : 0,
    lastPackId: typeof src.lastPackId === 'string' ? src.lastPackId : '',
    lastIssuedAt: Number(src.lastIssuedAt) > 0 ? Math.floor(Number(src.lastIssuedAt)) : 0,
    learnSessionCids: Array.isArray(src.learnSessionCids)
      ? src.learnSessionCids.filter((id) => typeof id === 'string' && SAFE_CID_RE.test(id)).slice(-MAX_LEARN_SESSION_CIDS)
      : [],
    targetHashes:
      src.targetHashes && typeof src.targetHashes === 'object' && !Array.isArray(src.targetHashes)
        ? src.targetHashes
        : {},
    issuedSigs:
      src.issuedSigs && typeof src.issuedSigs === 'object' && !Array.isArray(src.issuedSigs) ? src.issuedSigs : {},
  };
}

function saveLearnProjectState(state, opts = {}) {
  const { stateDir } = resolveDirs(opts);
  const filePath = getStateFilePath(stateDir, state.projectKey);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  writeAtomicUtf8(filePath, `${JSON.stringify(state, null, 2)}\n`);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {}
  return filePath;
}

function hashFileSha256(filePath) {
  try {
    const st = fs.statSync(filePath, { throwIfNoEntry: false });
    if (!st || !st.isFile()) return '';
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  } catch {
    return '';
  }
}

export function snapshotGovernanceTargetHashes(repoRoot = '', { homeDir = HOME } = {}) {
  const hashes = {};
  if (repoRoot && fs.existsSync(repoRoot)) {
    for (const rel of ['AGENTS.md', 'GEMINI.md', '.agents/locks.json']) {
      const h = hashFileSha256(path.join(repoRoot, rel));
      if (h) hashes[rel] = h;
    }
    const skillsDir = path.join(repoRoot, '.agents', 'skills');
    try {
      if (fs.existsSync(skillsDir)) {
        for (const ent of fs.readdirSync(skillsDir, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue;
          const rel = `.agents/skills/${ent.name}/SKILL.md`;
          const h = hashFileSha256(path.join(skillsDir, ent.name, 'SKILL.md'));
          if (h) hashes[rel] = h;
        }
      }
    } catch {}
  }

  const globalAgentsPath = path.join(homeDir, '.gemini', 'AGENTS.md');
  const gHash = hashFileSha256(globalAgentsPath);
  if (gHash) hashes['~/.gemini/AGENTS.md'] = gHash;

  return hashes;
}

export function diffTargetHashes(prevHashes = {}, curHashes = {}) {
  const prevKeys = Object.keys(prevHashes || {});
  if (prevKeys.length === 0) return { changedTargets: [] };
  const changedTargets = [];
  const allKeys = new Set([...prevKeys, ...Object.keys(curHashes || {})]);
  for (const key of Array.from(allKeys).sort()) {
    const before = prevHashes?.[key] || '';
    const after = curHashes?.[key] || '';
    if (before && after && before !== after) {
      changedTargets.push(key);
    } else if (!before && after) {
      changedTargets.push(`${key} (new)`);
    }
  }
  return { changedTargets };
}

export async function inspectGovernanceRoutingAsync(repoRoot = '', opts = {}) {
  const runGit = opts.execGitAsync || execGitAsync;
  const hasGit = Boolean(
    repoRoot && (typeof opts.execGitAsync === 'function' || fs.existsSync(path.join(repoRoot, '.git')))
  );

  let trackedSet = new Set();
  let ignoredSet = new Set();

  if (hasGit) {
    const [lsOut, ignoreOut] = await Promise.all([
      runGit(repoRoot, ['--no-optional-locks', 'ls-files', '--', 'AGENTS.md', 'GEMINI.md', '.agents', 'test'], 1500).catch(
        () => ''
      ),
      runGit(
        repoRoot,
        ['--no-optional-locks', 'check-ignore', '--', 'AGENTS.md', 'GEMINI.md', '.agents/skills', '.agents/locks.json'],
        1500
      ).catch(() => ''),
    ]);
    for (const line of String(lsOut || '').split(/\r?\n/)) {
      const clean = line.trim().replace(/\\/g, '/');
      if (clean) trackedSet.add(clean);
    }
    for (const line of String(ignoreOut || '').split(/\r?\n/)) {
      const clean = line.trim().replace(/\\/g, '/');
      if (clean) ignoredSet.add(clean);
    }
  }

  const classifyTarget = (targetRel, prefixMatches = []) => {
    const isTracked =
      trackedSet.has(targetRel) ||
      prefixMatches.some((pref) => Array.from(trackedSet).some((t) => t === pref || t.startsWith(`${pref}/`)));
    const isIgnored =
      ignoredSet.has(targetRel) ||
      prefixMatches.some((pref) => ignoredSet.has(pref));

    if (isTracked && !isIgnored) {
      return {
        target: targetRel,
        route: 'git-tracked',
        noteZh: '受 Git 追踪：审批后建 sibling worktree (`wt:new`) 编辑合并',
        noteEn: 'Git-tracked: after approval, create sibling worktree (`wt:new`) to edit & merge',
      };
    }
    return {
      target: targetRel,
      route: 'local-only',
      noteZh: '本地未追踪规则：审批后直接写主仓根目录，切勿在子 worktree 中修改（清理时会移除）',
      noteEn: 'Local-only / untracked: edit on primary checkout after approval (NEVER inside transient worktree)',
    };
  };

  const rows = [
    classifyTarget('AGENTS.md'),
    classifyTarget('.agents/skills/<name>/SKILL.md', ['.agents/skills']),
    classifyTarget('.agents/locks.json', ['.agents/locks.json']),
    {
      target: 'test/*.test.mjs',
      route: hasGit ? 'git-tracked' : 'local-only',
      noteZh: hasGit ? '受 Git 追踪：审批后走 sibling worktree (`wt:new`) 与 `npm test`' : '审批后直接更新本地单测',
      noteEn: hasGit ? 'Git-tracked: edit in sibling worktree (`wt:new`) and run `npm test`' : 'Update local tests after approval',
    },
    {
      target: '~/.gemini/AGENTS.md & ~/.gemini/config/skills/*',
      route: 'local-only',
      noteZh: '全局配置：仅限跨仓库通用约束，审批后直接更新',
      noteEn: 'Global user scope: cross-repo habits only; apply after approval',
    },
  ];

  return rows;
}

function parseTimestampAny(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  const s = String(raw || '').trim();
  if (!s) return 0;
  const p = Date.parse(s);
  return Number.isFinite(p) && p > 0 ? p : 0;
}

export function discoverProjectTopLevelChats(
  { projectId = '', repoRoot = '', callerChats = [], days = DEFAULT_LEARN_WINDOW_DAYS, excludeCids = [] } = {},
  opts = {}
) {
  const dirs = resolveDirs(opts);
  const nowMs = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const cutoffMs = nowMs - clampDays(days) * DAY_MS;

  const excludeSet = new Set(Array.isArray(excludeCids) ? excludeCids : []);
  const normRepo = normalizePathKey(repoRoot);

  let resolvedProjectId = String(projectId || '').trim();
  let resolvedProjectName = '';
  const catalog = readAuthorizedProjectCatalog({
    authorizedDirs: opts.authorizedDirs,
    nativeProjectsDir: dirs.nativeProjectsDir,
  });
  if (normRepo && catalog?.byNorm?.has(normalizeRealPath(repoRoot))) {
    const entry = catalog.byNorm.get(normalizeRealPath(repoRoot));
    if (!resolvedProjectId && entry?.id) resolvedProjectId = entry.id;
    if (entry?.name) resolvedProjectName = entry.name;
  } else if (resolvedProjectId && catalog?.byProjectId?.has(resolvedProjectId)) {
    resolvedProjectName = catalog.byProjectId.get(resolvedProjectId)?.name || '';
  }

  const convWtMap = loadConversationWorktreeMap({ convWtDir: dirs.convWtDir });
  const convWtEntries = convWtMap?.entries || {};

  const byCid = new Map();
  const addCandidate = (cid, updatedAt, title = '') => {
    const safe = typeof cid === 'string' ? cid.trim() : '';
    if (!safe || (!UUID_RE.test(safe) && !SAFE_CID_RE.test(safe))) return;
    if (excludeSet.has(safe)) return;
    const ts = parseTimestampAny(updatedAt);
    const prev = byCid.get(safe);
    if (!prev || ts > prev.updatedAt) {
      byCid.set(safe, { id: safe, updatedAt: ts, title: String(title || '').trim() });
    }
  };

  for (const c of Array.isArray(callerChats) ? callerChats : []) {
    if (c && typeof c.id === 'string') {
      addCandidate(c.id, c.updatedAt || c.lastModifiedTime, c.title || '');
    }
  }

  const diskList = readConversationListFromDisk({
    includeSubagents: false,
    antigravityDir: dirs.antigravityDir,
    agConfigPath: dirs.agConfigPath,
  });

  for (const row of diskList?.conversations || []) {
    if (!row?.id || excludeSet.has(row.id)) continue;
    const rowPid = String(row.projectId || '').trim();
    const bind = convWtEntries[row.id] || null;
    const bindNormRoot = bind?.repoRoot ? normalizePathKey(bind.repoRoot) : '';

    const matchByPid = Boolean(resolvedProjectId && rowPid === resolvedProjectId);
    const matchByWorktree = Boolean(normRepo && bindNormRoot && bindNormRoot === normRepo);
    const matchAllWhenNoFilter = Boolean(!resolvedProjectId && !normRepo);

    if (matchByPid || matchByWorktree || matchAllWhenNoFilter) {
      addCandidate(row.id, row.lastModifiedTime, row.title || '');
    }
  }

  // Fallback for tests or detached sessions recorded solely in conv-worktrees
  if (normRepo) {
    for (const [cid, bind] of Object.entries(convWtEntries)) {
      if (!bind?.repoRoot) continue;
      if (normalizePathKey(bind.repoRoot) === normRepo) {
        let ts = parseTimestampAny(bind.updatedAt);
        if (!ts) {
          try {
            const logFile = transcriptPaths(path.basename(cid), { brainDir: dirs.brainDir })?.full;
            const st = fs.statSync(logFile, { throwIfNoEntry: false });
            if (st?.mtimeMs) ts = Math.floor(st.mtimeMs);
          } catch {}
        }
        addCandidate(cid, ts, '');
      }
    }
  }

  const filtered = [];
  for (const item of byCid.values()) {
    if (item.updatedAt > 0 && item.updatedAt < cutoffMs) continue;
    if (isSubagentConversationFromDb(item.id, { conversationsDir: dirs.conversationsDir })) continue;
    filtered.push(item);
  }

  filtered.sort((a, b) => b.updatedAt - a.updatedAt);
  return {
    chats: filtered.slice(0, MAX_LEARN_CHATS),
    projectId: resolvedProjectId,
    projectName: resolvedProjectName,
  };
}

function yieldEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

function pruneOldArchiveFiles(packsDir, maxFiles = MAX_LEARN_PACK_ARCHIVES) {
  try {
    if (!fs.existsSync(packsDir)) return;
    for (const ext of ['.md', '.json']) {
      const files = fs
        .readdirSync(packsDir, { withFileTypes: true })
        .filter((ent) => ent.isFile() && ent.name.endsWith(ext))
        .map((ent) => {
          const abs = path.join(packsDir, ent.name);
          let mtimeMs = 0;
          try {
            mtimeMs = fs.statSync(abs).mtimeMs || 0;
          } catch {}
          return { abs, mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const stale of files.slice(maxFiles)) {
        try {
          fs.rmSync(stale.abs, { force: true });
        } catch {}
      }
    }
  } catch {}
}

const VALID_TIER0_KIND_SET = new Set(V4_ANCHOR_KINDS);
const MAX_DISMISSED_NEG_SIGNALS = 6;

function isDisallowedLearnTier0Item(raw) {
  if (!raw || typeof raw !== 'object') return true;
  const kind = typeof raw.kind === 'string' ? raw.kind.trim() : '';
  const source = typeof raw.source === 'string' ? raw.source.trim() : '';
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (kind === 'milestone' || source === 'update_steps' || id.startsWith('ms:')) return true;
  if (source === 'learn_pivot' || id.startsWith('v4:pivot:')) return true;
  return !VALID_TIER0_KIND_SET.has(kind);
}

function assertZeroMilestonesInLearnOutput(items) {
  for (const it of items) {
    if (!it || it.kind === 'milestone' || it.source === 'update_steps' || String(it.id || '').startsWith('ms:')) {
      throw new Error('learn_pack_invariant_violation:milestone_leaked_into_tier0');
    }
  }
}

export function collectVerifiedLineageSignalsForLearn({
  repoRoot = '',
  stateDir = '',
  windowStartMs = 0,
  nowMs = Date.now(),
  excludeCids = [],
  primaryParentCheckFn = null,
  conversationsDir = '',
} = {}) {
  const empty = {
    verifiedRepoRoot: '',
    tier0Verified: [],
    tier0Candidates: [],
    dismissedNegativeSignals: [],
    olderTier0Count: 0,
  };
  if (!repoRoot || !stateDir) return empty;
  const targetGit = findGitRootsNoSpawn(repoRoot);
  if (!targetGit?.mainRoot) return empty;
  const targetMainRoot = normalizeWorktreePathForStorage(targetGit.mainRoot);
  if (!targetMainRoot) return empty;

  const floorMs = Number(windowStartMs) > 0 ? Math.floor(Number(windowStartMs)) : 0;
  const ceilMs = Number(nowMs) > 0 ? Math.floor(Number(nowMs)) : Date.now();
  const excludeSet = new Set(
    (Array.isArray(excludeCids) ? excludeCids : []).map((x) => String(x || '').trim()).filter(Boolean)
  );
  const primaryMemo = new Map();
  const isAllowedPrimary = (rawCid) => {
    const cid = getSafeCid(rawCid);
    if (!cid || excludeSet.has(cid)) return false;
    if (primaryMemo.has(cid)) return primaryMemo.get(cid);
    let ok = false;
    if (typeof primaryParentCheckFn === 'function') {
      ok = Boolean(primaryParentCheckFn(cid));
    } else if (conversationsDir && fs.existsSync(path.join(conversationsDir, `${cid}.db`))) {
      ok = Boolean(verifyPrimaryParentChat(cid, { conversationsDir }).isPrimary);
    } else {
      ok = !isSubagentConversationFromDb(cid, { conversationsDir });
    }
    primaryMemo.set(cid, ok);
    return ok;
  };

  const negativeByLower = new Map();
  const addNegativeStatement = (rawStmt, idHint = '') => {
    if (typeof idHint === 'string' && idHint.trim().startsWith('ms:')) return;
    const clean = normalizeCharterInlineText(redactSensitiveText(String(rawStmt || '')), 200);
    if (!clean) return;
    const key = clean.toLowerCase();
    if (!negativeByLower.has(key)) negativeByLower.set(key, clean);
  };

  // 1. Read repo-pitfalls/<repoHash>.json strictly read-only (never mutate disk during Learn Pack)
  const pitSnapshot = readRepoPitfallsSnapshotReadOnly(targetGit.mainRoot, { stateDir }, { now: ceilMs });
  const activeRepoPitfalls = listActiveRepoPitfalls(targetGit.mainRoot, { stateDir }, { now: ceilMs, limit: 24, readOnly: true });
  const pitfallDismissedSet = new Set(pitSnapshot.dismissedIds || []);
  for (const dId of pitfallDismissedSet) {
    if (pitSnapshot.dismissedStatements?.[dId]) addNegativeStatement(pitSnapshot.dismissedStatements[dId], dId);
    const matchedRaw = (pitSnapshot.rawItems || []).find((it) => it && it.id === dId);
    if (matchedRaw && !isDisallowedLearnTier0Item(matchedRaw)) addNegativeStatement(matchedRaw.statement, dId);
  }

  // 2. Scan lineage-v4/<cid>--*.json docs whose verified canonical mainRoot matches target repo
  const matchedDocs = [];
  const dismissedByCid = new Map();
  const resolvedByCid = new Map();
  const knownStatementById = new Map();
  const addCidId = (map, cid, id) => {
    if (!cid || !id) return;
    let set = map.get(cid);
    if (!set) {
      set = new Set();
      map.set(cid, set);
    }
    set.add(id);
  };

  const v4Dir = path.join(stateDir, LINEAGE_V4_DIR_NAME);
  if (fs.existsSync(v4Dir)) {
    let entries = [];
    try {
      entries = fs.readdirSync(v4Dir, { withFileTypes: true });
    } catch {}
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.json') || !ent.name.includes('--')) continue;
      const base = ent.name.slice(0, -5);
      const sepIdx = base.indexOf('--');
      if (sepIdx <= 0) continue;
      const fileCid = getSafeCid(base.slice(0, sepIdx));
      if (!fileCid || !isAllowedPrimary(fileCid)) continue;
      const doc = readJsonOrFallback(path.join(v4Dir, ent.name), null);
      if (!doc || typeof doc !== 'object' || doc.schema !== 4) continue;
      const docCid = getSafeCid(doc.cid) || fileCid;
      if (docCid !== fileCid || !isAllowedPrimary(docCid)) continue;
      if (doc.rootUserGoal && isLearnEchoTranscript(doc.rootUserGoal)) continue;

      const wtCandidate = typeof doc.worktreePath === 'string' ? doc.worktreePath.trim() : '';
      const fallbackVerified = typeof doc.verifiedRepoRoot === 'string' ? doc.verifiedRepoRoot.trim() : '';
      const docGit = (wtCandidate ? findGitRootsNoSpawn(wtCandidate) : null)
        || (fallbackVerified ? findGitRootsNoSpawn(fallbackVerified) : null);
      if (!docGit?.mainRoot) continue;
      if (normalizeWorktreePathForStorage(docGit.mainRoot) !== targetMainRoot) continue;

      for (const id of Array.isArray(doc.dismissedIds) ? doc.dismissedIds : []) {
        const cleanId = typeof id === 'string' ? id.trim() : '';
        if (cleanId) addCidId(dismissedByCid, docCid, cleanId);
      }
      for (const id of Array.isArray(doc.resolvedIds) ? doc.resolvedIds : []) {
        const cleanId = typeof id === 'string' ? id.trim() : '';
        if (cleanId) addCidId(resolvedByCid, docCid, cleanId);
      }
      if (doc.dismissedStatements && typeof doc.dismissedStatements === 'object' && !Array.isArray(doc.dismissedStatements)) {
        for (const [dId, dStmt] of Object.entries(doc.dismissedStatements)) {
          addNegativeStatement(dStmt, dId);
        }
      }
      for (const raw of Array.isArray(doc.v4Items) ? doc.v4Items : []) {
        if (isDisallowedLearnTier0Item(raw)) continue;
        if (raw.id && raw.statement) knownStatementById.set(String(raw.id), String(raw.statement));
      }
      matchedDocs.push({ docCid, doc });
    }
  }

  // Surface any dismissedIds whose statement can be resolved from known sibling items
  for (const dSet of dismissedByCid.values()) {
    for (const dId of dSet) {
      if (dId.startsWith('ms:')) continue;
      if (knownStatementById.has(dId)) addNegativeStatement(knownStatementById.get(dId), dId);
    }
  }

  let olderTier0Count = 0;
  const groups = new Map(); // logicalKey -> merged group
  const absorbCandidate = (raw, fallbackCid, fromRepoPitfall = false) => {
    if (isDisallowedLearnTier0Item(raw)) return;
    const norm = normalizeV4Item(raw, fallbackCid, { includeRevisions: false });
    if (!norm || isDisallowedLearnTier0Item(norm)) return;
    const originCid = getSafeCid(norm.cid) || fallbackCid;
    if (!originCid || !isAllowedPrimary(originCid)) return;

    const allIds = [norm.id, ...(Array.isArray(raw.supersededIds) ? raw.supersededIds : [])].filter(Boolean);
    const isDismissed = allIds.some(
      (id) => pitfallDismissedSet.has(id) || dismissedByCid.get(originCid)?.has(id) || dismissedByCid.get(fallbackCid)?.has(id)
    );
    if (isDismissed) {
      addNegativeStatement(norm.statement, norm.id);
      return;
    }
    const isResolved = allIds.some(
      (id) => resolvedByCid.get(originCid)?.has(id) || resolvedByCid.get(fallbackCid)?.has(id)
    );
    if (isResolved) return;

    const itemTs = Number(norm.createdAtMs) || 0;
    if (itemTs <= 0) return;
    if (itemTs <= floorMs) {
      olderTier0Count += 1;
      return;
    }
    if (itemTs > ceilMs) return;

    const logicalKey = computeLogicalAnchorKey(norm);
    if (!logicalKey) return;
    const effectiveScope = fromRepoPitfall || norm.scope === 'repo' ? 'repo' : 'session';
    const prev = groups.get(logicalKey);
    if (!prev) {
      groups.set(logicalKey, {
        logicalKey,
        item: { ...norm, cid: originCid, scope: effectiveScope },
        originCids: new Set([originCid]),
        lastTs: itemTs,
      });
      return;
    }
    prev.originCids.add(originCid);
    if (effectiveScope === 'repo') prev.item.scope = 'repo';
    if (norm.reopenIf && !prev.item.reopenIf) prev.item.reopenIf = norm.reopenIf;
    if (norm.detail && !prev.item.detail) prev.item.detail = norm.detail;
    if (itemTs > prev.lastTs) {
      prev.lastTs = itemTs;
      prev.item = {
        ...norm,
        cid: originCid,
        scope: prev.item.scope === 'repo' || effectiveScope === 'repo' ? 'repo' : 'session',
        ...((norm.reopenIf || prev.item.reopenIf) ? { reopenIf: norm.reopenIf || prev.item.reopenIf } : {}),
        ...((norm.detail || prev.item.detail) ? { detail: norm.detail || prev.item.detail } : {}),
      };
    }
  };

  for (const pit of activeRepoPitfalls) {
    absorbCandidate(pit, getSafeCid(pit?.cid), true);
  }
  for (const { docCid, doc } of matchedDocs) {
    // Strictly read doc.v4Items ONLY — NEVER read doc.milestones!
    for (const raw of Array.isArray(doc.v4Items) ? doc.v4Items : []) {
      absorbCandidate(raw, docCid, false);
    }
  }

  const groupedItems = [...groups.values()].map((g) => ({
    ...g.item,
    logicalKey: g.logicalKey,
    cids: [...g.originCids].sort(),
    chatCount: g.originCids.size,
    createdAtMs: g.lastTs,
    lastTs: g.lastTs,
  }));

  const uncovItems = filterAgainstActiveWorktreeRules(groupedItems, repoRoot);
  const tier0Verified = [];
  const tier0Candidates = [];
  for (const it of uncovItems) {
    if (isDisallowedLearnTier0Item(it)) continue;
    if (it.kind === 'quant_anchor') {
      tier0Candidates.push({
        ...it,
        tier: 'tier0_candidate',
        classification: 'reference_metric',
        isRecurring: false,
      });
      continue;
    }
    const isRepoDeadEnd = it.kind === 'verified_dead_end' && it.scope === 'repo';
    const isCorroborated = it.chatCount >= 2;
    if (isRepoDeadEnd || isCorroborated) {
      tier0Verified.push({
        ...it,
        tier: 'tier0_verified',
        classification: isRepoDeadEnd ? 'verified_repo_dead_end' : 'corroborated_cross_session',
        isRecurring: isCorroborated,
      });
    } else if (it.kind === 'user_veto') {
      tier0Candidates.push({
        ...it,
        tier: 'tier0_candidate',
        classification: 'candidate',
        isRecurring: false,
      });
    }
  }

  assertZeroMilestonesInLearnOutput(tier0Verified);
  assertZeroMilestonesInLearnOutput(tier0Candidates);

  tier0Verified.sort(
    (a, b) =>
      ((b.kind === 'verified_dead_end' && b.scope === 'repo' ? 1 : 0) - (a.kind === 'verified_dead_end' && a.scope === 'repo' ? 1 : 0)) ||
      (b.chatCount - a.chatCount) ||
      (b.lastTs - a.lastTs) ||
      a.id.localeCompare(b.id)
  );
  tier0Candidates.sort(
    (a, b) =>
      ((a.kind === 'user_veto' ? 0 : 1) - (b.kind === 'user_veto' ? 0 : 1)) ||
      (b.lastTs - a.lastTs) ||
      a.id.localeCompare(b.id)
  );

  return {
    verifiedRepoRoot: targetMainRoot,
    tier0Verified,
    tier0Candidates,
    dismissedNegativeSignals: [...negativeByLower.values()].slice(0, MAX_DISMISSED_NEG_SIGNALS),
    olderTier0Count,
  };
}

export async function buildLearnPackAsync(payload = {}, opts = {}) {
  const dirs = resolveDirs(opts);
  const fsImpl = opts.fsImpl || fs;
  const nowMs = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const windowDays = clampDays(payload.days);
  const cutoffMs = nowMs - windowDays * DAY_MS;
  const ignoreWatermark = Boolean(payload.ignoreWatermark);
  const commitState = Boolean(payload.commitState);
  const lang = String(payload.lang || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';

  const rawDir = String(payload.dirPath || payload.repoRoot || '').trim();
  const resolvedDir = rawDir ? resolveLocalProjectDir(rawDir) || (fs.existsSync(rawDir) ? path.resolve(rawDir) : '') : '';
  const initialPid = String(payload.projectId || '').trim();

  if (!resolvedDir && !initialPid) {
    return { ok: false, error: 'missing_project_or_dir' };
  }

  const prelimKey = deriveLearnProjectKey(resolvedDir, initialPid);
  const state = loadLearnProjectState(prelimKey, opts);

  const discovery = discoverProjectTopLevelChats(
    {
      projectId: initialPid,
      repoRoot: resolvedDir,
      callerChats: payload.chats,
      days: windowDays,
      excludeCids: state.learnSessionCids,
    },
    opts
  );

  const projectId = discovery.projectId || initialPid;
  const projectName =
    String(payload.projectName || discovery.projectName || (resolvedDir ? path.basename(resolvedDir) : '') || 'Workspace').trim();
  const effectiveKey = resolvedDir ? prelimKey : deriveLearnProjectKey('', projectId);
  const activeState = effectiveKey === prelimKey ? state : loadLearnProjectState(effectiveKey, opts);

  const effectiveFloorMs = ignoreWatermark ? cutoffMs : Math.max(cutoffMs, Number(activeState.watermarkMs) || 0);

  let scannedChats = 0;
  let maxObservedTs = 0;
  let olderSignalCount = 0;

  const pivotGroups = new Map(); // sig -> { ...sample, cids: Set, count }
  const chatInterventions = [];
  const correctionOutcomePairs = [];

  for (let idx = 0; idx < discovery.chats.length; idx += 1) {
    const chat = discovery.chats[idx];
    if (idx > 0 && idx % 4 === 0) {
      await yieldEventLoop();
    }
    const harvested = harvestTranscriptSignals(chat.id, {
      brainDir: dirs.brainDir,
      fsImpl,
      maxBytes: opts.maxBytes || DEFAULT_MAX_HARVEST_BYTES,
      maxUserTurns: opts.maxUserTurns || DEFAULT_MAX_USER_TURNS,
    });
    if (!harvested.exists || harvested.skippedSelfEcho) continue;
    scannedChats += 1;

    const fallbackTs = chat.updatedAt || nowMs;
    if (harvested.lastEventMs > maxObservedTs) maxObservedTs = harvested.lastEventMs;
    if (chat.updatedAt > maxObservedTs) maxObservedTs = chat.updatedAt;

    const corrRes = extractCorrectionOutcomePairs(chat.id, {
      brainDir: dirs.brainDir,
      fsImpl,
      maxBytes: opts.maxBytes || DEFAULT_MAX_HARVEST_BYTES,
      repoRoot: resolvedDir,
    });
    for (const cp of corrRes.pairs || []) {
      const evTs = cp.ts || harvested.lastEventMs || fallbackTs;
      if (evTs > maxObservedTs) maxObservedTs = evTs;
      if (evTs <= effectiveFloorMs) {
        olderSignalCount += 1;
        continue;
      }
      correctionOutcomePairs.push(cp);
    }

    const freshPivots = [];
    for (const p of harvested.pivotPairs) {
      const evTs = p.ts || harvested.lastEventMs || fallbackTs;
      if (evTs > maxObservedTs) maxObservedTs = evTs;
      if (evTs <= effectiveFloorMs) {
        olderSignalCount += 1;
        continue;
      }
      freshPivots.push(p);
    }

    for (const p of freshPivots) {
      let group = pivotGroups.get(p.sig);
      if (!group) {
        group = {
          sig: p.sig,
          kind: p.kind,
          family: p.family,
          failedSkeleton: p.failedSkeleton,
          passedSkeleton: p.passedSkeleton,
          failedCmd: p.failedCmd,
          passedCmd: p.passedCmd,
          exitCode: p.exitCode,
          cids: new Set(),
          lastTs: p.ts || fallbackTs,
        };
        pivotGroups.set(p.sig, group);
      }
      group.cids.add(chat.id);
      if ((p.ts || fallbackTs) > group.lastTs) group.lastTs = p.ts || fallbackTs;
    }

    const freshTurns = [];
    for (const u of harvested.userInterventions) {
      const evTs = u.ts || harvested.lastEventMs || fallbackTs;
      if (evTs > maxObservedTs) maxObservedTs = evTs;
      if (evTs <= effectiveFloorMs) {
        olderSignalCount += 1;
        continue;
      }
      freshTurns.push(u);
    }

    if (freshTurns.length > 0) {
      chatInterventions.push({
        cid: chat.id,
        topicHeader: sanitizeInline(harvested.topicHeader || chat.title || '', 160),
        userInterventions: freshTurns,
      });
    }
  }

  const allPivots = Array.from(pivotGroups.values())
    .map((g) => ({
      ...g,
      cids: Array.from(g.cids),
      chatCount: g.cids.size,
    }))
    .sort((a, b) => b.chatCount - a.chatCount || b.lastTs - a.lastTs);

  const recurringPivots = allPivots.filter((p) => p.chatCount >= 2);
  const singletonPivots = allPivots.filter((p) => p.chatCount === 1);
  correctionOutcomePairs.sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0));

  let structuralRotFindings = [];
  if (resolvedDir) {
    const skipGitForNonGitMock =
      !opts.execGitImpl &&
      typeof opts.execGitAsync === 'function' &&
      !fsImpl.existsSync(path.join(resolvedDir, '.git'));
    if (!skipGitForNonGitMock) {
      const rotRes = await scanRuleStructuralRot(resolvedDir, {
        fsImpl,
        ...(typeof opts.execGitImpl === 'function' ? { execGitImpl: opts.execGitImpl } : {}),
      });
      if (rotRes.ok && Array.isArray(rotRes.findings)) {
        structuralRotFindings = rotRes.findings;
      }
    }
  }

  const verifiedAnchorsRaw = resolvedDir
    ? collectVerifiedLineageSignalsForLearn({
        repoRoot: resolvedDir,
        stateDir: dirs.stateDir,
        windowStartMs: effectiveFloorMs,
        nowMs,
        excludeCids: activeState.learnSessionCids,
        conversationsDir: dirs.conversationsDir,
        primaryParentCheckFn: opts.primaryParentCheckFn,
      })
    : {
        verifiedRepoRoot: '',
        tier0Verified: [],
        tier0Candidates: [],
        dismissedNegativeSignals: [],
        olderTier0Count: 0,
      };
  olderSignalCount += verifiedAnchorsRaw.olderTier0Count || 0;
  const verifiedAnchors = {
    tier0Verified: verifiedAnchorsRaw.tier0Verified,
    tier0Candidates: verifiedAnchorsRaw.tier0Candidates,
    dismissedNegativeSignals: verifiedAnchorsRaw.dismissedNegativeSignals,
  };
  for (const item of [...verifiedAnchors.tier0Verified, ...verifiedAnchors.tier0Candidates]) {
    const ts = Number(item?.createdAtMs || item?.lastTs) || 0;
    if (ts > maxObservedTs) maxObservedTs = ts;
  }
  const verifiedAnchorCount = verifiedAnchors.tier0Verified.length + verifiedAnchors.tier0Candidates.length;

  if (
    allPivots.length === 0 &&
    chatInterventions.length === 0 &&
    correctionOutcomePairs.length === 0 &&
    structuralRotFindings.length === 0 &&
    verifiedAnchorCount === 0
  ) {
    return {
      ok: true,
      empty: true,
      projectKey: effectiveKey,
      projectId,
      projectName,
      repoRoot: resolvedDir,
      scannedChats,
      watermarkMs: activeState.watermarkMs || 0,
      hasOlderInWindow: olderSignalCount > 0,
      correctionPairCount: 0,
      structuralRotCount: 0,
      verifiedAnchorCount: 0,
    };
  }

  const packMode =
    recurringPivots.length > 0 || verifiedAnchors.tier0Verified.length > 0 ? 'recurring' : 'singletons-only';
  const curTargetHashes = snapshotGovernanceTargetHashes(resolvedDir, { homeDir: dirs.homeDir });
  const priorPromotedDiff = diffTargetHashes(activeState.targetHashes, curTargetHashes);
  const routingTable = await inspectGovernanceRoutingAsync(resolvedDir, { execGitAsync: opts.execGitAsync });

  const packId = `lp-${nowMs}-${crypto.randomBytes(3).toString('hex')}`;
  const packsDir = path.join(dirs.stateDir, 'learn-packs');
  const archivePath = path.join(packsDir, `${effectiveKey}-${nowMs}.md`);
  const archiveJsonPath = path.join(packsDir, `${effectiveKey}-${nowMs}.json`);
  const generatedAtIso = new Date(nowMs).toISOString();

  const archiveMd = renderLearnPackArchiveMarkdown({
    packId,
    generatedAtIso,
    projectName,
    repoRoot: resolvedDir,
    windowDays,
    scannedChats,
    packMode,
    verifiedAnchors,
    recurringPivots,
    singletonPivots,
    chatInterventions,
    correctionOutcomePairs,
    structuralRotFindings,
    routingTable,
    priorPromotedDiff,
  });

  const archiveJsonPayload = {
    schema: 1,
    packId,
    generatedAtIso,
    projectKey: effectiveKey,
    projectId,
    projectName,
    repoRoot: resolvedDir,
    windowDays,
    scannedChats,
    packMode,
    verifiedAnchors,
    counts: {
      recurringCount: recurringPivots.length,
      singletonCount: singletonPivots.length,
      interventionChatCount: chatInterventions.length,
      correctionPairCount: correctionOutcomePairs.length,
      structuralRotCount: structuralRotFindings.length,
      verifiedAnchorCount,
      tier0VerifiedCount: verifiedAnchors.tier0Verified.length,
      tier0CandidateCount: verifiedAnchors.tier0Candidates.length,
    },
  };

  fs.mkdirSync(packsDir, { recursive: true });
  writeAtomicUtf8(archivePath, archiveMd);
  writeAtomicUtf8(archiveJsonPath, `${JSON.stringify(archiveJsonPayload, null, 2)}\n`);
  try {
    fs.chmodSync(archivePath, 0o600);
    fs.chmodSync(archiveJsonPath, 0o600);
  } catch {}
  pruneOldArchiveFiles(packsDir);

  const promptMeta = renderLearnPackPromptWithMeta({
    projectName,
    repoRoot: resolvedDir,
    windowDays,
    scannedChats,
    packMode,
    verifiedAnchors,
    recurringPivots,
    singletonPivots,
    chatInterventions,
    correctionOutcomePairs,
    structuralRotFindings,
    routingTable,
    priorPromotedDiff,
    archivePath,
    lang,
  });

  // Never advance watermark past omitted evidence (even older singletons trimmed ahead of newer recurring items)
  let watermarkTargetTs = maxObservedTs || nowMs;
  if (promptMeta.omittedCount > 0) {
    if (promptMeta.minOmittedTs > 0 && promptMeta.maxIncludedTs > 0) {
      watermarkTargetTs = Math.min(promptMeta.maxIncludedTs, promptMeta.minOmittedTs - 1);
    } else if (promptMeta.minOmittedTs > 0) {
      watermarkTargetTs = promptMeta.minOmittedTs - 1;
    } else if (promptMeta.maxIncludedTs > 0) {
      watermarkTargetTs = promptMeta.maxIncludedTs;
    } else {
      watermarkTargetTs = activeState.watermarkMs || 0;
    }
  }
  const nextWatermarkMs = Math.max(activeState.watermarkMs || 0, watermarkTargetTs);

  if (commitState) {
    commitLearnPackLedger(
      {
        projectKey: effectiveKey,
        repoRoot: resolvedDir,
        packId,
        watermarkMs: nextWatermarkMs,
        targetHashes: curTargetHashes,
        issuedPivots: allPivots,
      },
      opts
    );
  }

  return {
    ok: true,
    empty: false,
    packMode,
    packId,
    projectKey: effectiveKey,
    projectId,
    projectName,
    repoRoot: resolvedDir,
    archivePath,
    archiveJsonPath,
    prompt: promptMeta.prompt,
    omittedCount: promptMeta.omittedCount,
    scannedChats,
    recurringCount: recurringPivots.length,
    singletonCount: singletonPivots.length,
    interventionChatCount: chatInterventions.length,
    correctionPairCount: correctionOutcomePairs.length,
    structuralRotCount: structuralRotFindings.length,
    verifiedAnchorCount,
    tier0VerifiedCount: verifiedAnchors.tier0Verified.length,
    tier0CandidateCount: verifiedAnchors.tier0Candidates.length,
    verifiedAnchors,
    nextWatermarkMs,
    targetHashes: curTargetHashes,
    priorPromotedDiff,
    routingTable,
  };
}

function commitLearnPackLedger(
  { projectKey, repoRoot = '', cid = '', packId = '', watermarkMs = 0, targetHashes = null, issuedPivots = null } = {},
  opts = {}
) {
  const nowMs = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const state = loadLearnProjectState(projectKey, opts);
  if (repoRoot) state.repoRoot = repoRoot;
  if (packId) state.lastPackId = String(packId);
  state.lastIssuedAt = nowMs;
  if (Number(watermarkMs) > 0) {
    state.watermarkMs = Math.max(state.watermarkMs || 0, Math.floor(Number(watermarkMs)));
  }
  if (targetHashes && typeof targetHashes === 'object' && !Array.isArray(targetHashes)) {
    state.targetHashes = targetHashes;
  }
  const cleanCid = typeof cid === 'string' ? cid.trim() : '';
  if (cleanCid && SAFE_CID_RE.test(cleanCid)) {
    const nextCids = state.learnSessionCids.filter((x) => x !== cleanCid);
    nextCids.push(cleanCid);
    state.learnSessionCids = nextCids.slice(-MAX_LEARN_SESSION_CIDS);
  }
  if (Array.isArray(issuedPivots)) {
    for (const p of issuedPivots.slice(0, 80)) {
      if (!p?.sig) continue;
      const prev = state.issuedSigs[p.sig] || { count: 0, cids: [], lastIssuedAt: 0 };
      const mergedCids = Array.from(new Set([...(prev.cids || []), ...(p.cids || [])])).slice(-20);
      state.issuedSigs[p.sig] = {
        count: (Number(prev.count) || 0) + (Number(p.chatCount) || 1),
        cids: mergedCids,
        lastIssuedAt: nowMs,
      };
    }
  }
  const sigEntries = Object.entries(state.issuedSigs);
  if (sigEntries.length > MAX_ISSUED_SIGS) {
    sigEntries.sort((a, b) => Number(b[1]?.lastIssuedAt || 0) - Number(a[1]?.lastIssuedAt || 0));
    state.issuedSigs = Object.fromEntries(sigEntries.slice(0, MAX_ISSUED_SIGS));
  }
  saveLearnProjectState(state, opts);
  return state;
}

export function recordLearnPackSession(payload = {}, opts = {}) {
  const rawDir = String(payload.dirPath || payload.repoRoot || '').trim();
  const resolvedDir = rawDir ? resolveLocalProjectDir(rawDir) || (fs.existsSync(rawDir) ? path.resolve(rawDir) : '') : '';
  const projectId = String(payload.projectId || '').trim();
  const projectKey = String(payload.projectKey || '').trim() || deriveLearnProjectKey(resolvedDir, projectId);
  const dirs = resolveDirs(opts);

  const curHashes =
    payload.targetHashes && typeof payload.targetHashes === 'object'
      ? payload.targetHashes
      : snapshotGovernanceTargetHashes(resolvedDir, { homeDir: dirs.homeDir });

  const state = commitLearnPackLedger(
    {
      projectKey,
      repoRoot: resolvedDir,
      cid: payload.cid || payload.newConversationId || '',
      packId: payload.packId || '',
      watermarkMs: payload.watermarkMs || 0,
      targetHashes: curHashes,
    },
    opts
  );
  return { ok: true, projectKey, state };
}

export function getLearnPackStatus(payload = {}, opts = {}) {
  const rawDir = String(payload.dirPath || payload.repoRoot || '').trim();
  const resolvedDir = rawDir ? resolveLocalProjectDir(rawDir) || (fs.existsSync(rawDir) ? path.resolve(rawDir) : '') : '';
  const projectId = String(payload.projectId || '').trim();
  const projectKey = deriveLearnProjectKey(resolvedDir, projectId);
  const state = loadLearnProjectState(projectKey, opts);
  return { ok: true, projectKey, state };
}

export async function handleLearnPackRpc(action, payload = {}, opts = {}) {
  const canonicalAction = resolveCanonicalRpcAction(action);
  if (canonicalAction === 'project.learnPack.build') {
    return buildLearnPackAsync(payload, opts);
  }
  if (canonicalAction === 'project.learnSession.record') {
    return recordLearnPackSession(payload, opts);
  }
  if (canonicalAction === 'getLearnPackStatus') {
    return getLearnPackStatus(payload, opts);
  }
  return { ok: false, error: `unknown_learn_action:${action}` };
}
