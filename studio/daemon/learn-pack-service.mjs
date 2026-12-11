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
import { getRealPathPreserveCase } from '../../core/shared/git-paths.mjs';
import { readAuthorizedProjectCatalog } from './inbox-git-scan.mjs';
import {
  DEFAULT_MAX_HARVEST_BYTES,
  DEFAULT_MAX_USER_TURNS,
  extractCorrectionOutcomePairs,
  harvestTranscriptSignals,
  scanRuleStructuralRot,
} from './learn-harvest.mjs';
import { renderLearnPackArchiveMarkdown, renderLearnPackPromptWithMeta } from './learn-prompt.mjs';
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
    const files = fs
      .readdirSync(packsDir, { withFileTypes: true })
      .filter((ent) => ent.isFile() && ent.name.endsWith('.md'))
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
  } catch {}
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

  if (
    allPivots.length === 0 &&
    chatInterventions.length === 0 &&
    correctionOutcomePairs.length === 0 &&
    structuralRotFindings.length === 0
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
    };
  }

  const packMode = recurringPivots.length > 0 ? 'recurring' : 'singletons-only';
  const curTargetHashes = snapshotGovernanceTargetHashes(resolvedDir, { homeDir: dirs.homeDir });
  const priorPromotedDiff = diffTargetHashes(activeState.targetHashes, curTargetHashes);
  const routingTable = await inspectGovernanceRoutingAsync(resolvedDir, { execGitAsync: opts.execGitAsync });

  const packId = `lp-${nowMs}-${crypto.randomBytes(3).toString('hex')}`;
  const packsDir = path.join(dirs.stateDir, 'learn-packs');
  const archivePath = path.join(packsDir, `${effectiveKey}-${nowMs}.md`);
  const generatedAtIso = new Date(nowMs).toISOString();

  const archiveMd = renderLearnPackArchiveMarkdown({
    packId,
    generatedAtIso,
    projectName,
    repoRoot: resolvedDir,
    windowDays,
    scannedChats,
    packMode,
    recurringPivots,
    singletonPivots,
    chatInterventions,
    correctionOutcomePairs,
    structuralRotFindings,
    routingTable,
    priorPromotedDiff,
  });

  fs.mkdirSync(packsDir, { recursive: true });
  writeAtomicUtf8(archivePath, archiveMd);
  try {
    fs.chmodSync(archivePath, 0o600);
  } catch {}
  pruneOldArchiveFiles(packsDir);

  const promptMeta = renderLearnPackPromptWithMeta({
    projectName,
    repoRoot: resolvedDir,
    windowDays,
    scannedChats,
    packMode,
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
    prompt: promptMeta.prompt,
    omittedCount: promptMeta.omittedCount,
    scannedChats,
    recurringCount: recurringPivots.length,
    singletonCount: singletonPivots.length,
    interventionChatCount: chatInterventions.length,
    correctionPairCount: correctionOutcomePairs.length,
    structuralRotCount: structuralRotFindings.length,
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
