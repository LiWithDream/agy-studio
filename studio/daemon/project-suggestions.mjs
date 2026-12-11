/**
 * Daemon-side Project Cockpit AI Suggestions Service:
 * - Stores Gemini API config locally in `project-suggestions-config.json` (0o600, never exported)
 * - Dehydrates recent project conversations (tail 64 KB of transcript.jsonl + .md artifacts + worktrees)
 * - Generates 3 cold-start context handoff suggestions via Gemini 3.8 Flash (`responseSchema` JSON)
 * - Caches per-project suggestions on disk keyed by deterministic context fingerprint
 */
import { readTranscriptTailSync, transcriptPaths } from '../../core/shared/transcript.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ANTIGRAVITY_BRAIN_DIR,
  PROJECT_SUGGESTIONS_CACHE_DIR,
  PROJECT_SUGGESTIONS_CONFIG_FILE,
  UUID_RE,
  readJsonOrFallback,
  writeAtomicUtf8,
} from '../../core/daemon/env.mjs';
import { execGitAsync } from '../../core/daemon/git-exec.mjs';
import { resolveLocalProjectDir } from '../../core/daemon/projects.mjs';
import { resolveCanonicalRpcAction } from '../shared/rpc-contract.mjs';
import {
  CONV_WORKTREES_DIR,
  listRepoWorktreesAsync,
  loadConversationWorktreeMap,
  normalizeRealPath,
} from '../../core/daemon/worktrees.mjs';

export const DEFAULT_SUGGESTIONS_MODEL = 'gemini-3.8-flash';
export const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com';
export const SUGGESTIONS_PROMPT_VERSION = 2;
export const SUGGESTIONS_COOLDOWN_MS = 60_000;
export const SUGGESTIONS_TIMEOUT_MS = 25_000;
export const TRANSCRIPT_TAIL_BYTES = 262_144;
export const MAX_BRIEF_CHATS = 8;
export const MAX_RECENT_COMMITS = 15;

export function buildThinkingConfig(modelName) {
  const s = String(modelName || '').trim();
  if (/^gemini-3(?:\.|[-_]|$)/i.test(s)) return { thinkingLevel: 'LOW' };
  if (/^gemini-2\.5(?:\.|[-_]|$)/i.test(s)) return { thinkingBudget: 512 };
  return null;
}

export const PROJECT_SUGGESTIONS_ACTIONS = new Set([
  'getProjectSuggestionsConfig',
  'saveProjectSuggestionsConfig',
  'testProjectSuggestionsConfig',
  'getProjectSuggestions',
]);

const MODEL_NAME_RE = /^[a-zA-Z0-9._:/-]{2,80}$/;
const inFlightByDir = new Map();

function sanitizeModelName(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s || !MODEL_NAME_RE.test(s) || s.includes('..')) return DEFAULT_SUGGESTIONS_MODEL;
  return s;
}

function sanitizeBaseUrl(raw) {
  const s = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : '';
  if (!s) return DEFAULT_GEMINI_BASE_URL;
  try {
    const u = new URL(s);
    const isLocalHttp =
      u.protocol === 'http:' &&
      (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1' || u.hostname === '[::1]');
    if (u.protocol !== 'https:' && !isLocalHttp) return DEFAULT_GEMINI_BASE_URL;
    const cleanPath = u.pathname.replace(/\/+$/, '');
    return `${u.origin}${cleanPath}`;
  } catch {
    return DEFAULT_GEMINI_BASE_URL;
  }
}

function maskApiKey(key) {
  const s = String(key || '').trim();
  if (!s) return '';
  if (s.length >= 8) return `${s.slice(0, 4)}••••${s.slice(-4)}`;
  return '••••';
}

function collapseText(raw, maxLen) {
  const clean = String(raw || '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return '';
  return clean.length > maxLen ? `${clean.slice(0, Math.max(0, maxLen - 1))}…` : clean;
}

function collapseHeadTail(raw, maxLen = 520, headLen = 280, tailLen = 220) {
  const clean = String(raw || '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, headLen).trimEnd()} … ${clean.slice(-tailLen).trimStart()}`;
}

export function extractMergedBranchesFromCommits(commits) {
  const map = new Map();
  for (const cm of Array.isArray(commits) ? commits : []) {
    const subj = String(cm?.subject || '').trim();
    if (!subj) continue;
    let branch = '';
    const mLocal = subj.match(/^Merge branch ['"]([^'"]+)['"]/i);
    const mRemote = subj.match(/^Merge remote-tracking branch ['"](?:origin\/)?([^'"]+)['"]/i);
    const mPr = subj.match(/^Merge pull request #\d+ from [^/\s]+\/([^\s]+)/i);
    if (mLocal) branch = mLocal[1].trim();
    else if (mRemote) branch = mRemote[1].trim();
    else if (mPr) branch = mPr[1].trim();
    if (!branch || branch === 'main' || branch === 'master') continue;
    if (!map.has(branch)) {
      map.set(branch, {
        hash: String(cm.hash || '').trim(),
        subject: subj,
        relTime: String(cm.relTime || '').trim(),
      });
    }
  }
  return map;
}

function cleanUserTranscriptContent(raw) {
  let s = String(raw || '');
  s = s.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, ' ');
  const unclosedMeta = s.indexOf('<ADDITIONAL_METADATA>');
  if (unclosedMeta !== -1) s = s.slice(0, unclosedMeta);
  s = s.replace(/<\/?USER_REQUEST>/gi, ' ');
  return collapseText(s, 180);
}

export function loadProjectSuggestionsConfig(opts = {}) {
  const configFile = opts.configFile || PROJECT_SUGGESTIONS_CONFIG_FILE;
  const env = opts.env || process.env;
  const raw = readJsonOrFallback(configFile, null);
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  const storedApiKey = typeof src.apiKey === 'string' ? src.apiKey.trim() : '';
  const envApiKey = String(env.GEMINI_API_KEY || env.GOOGLE_API_KEY || '').trim();
  const apiKey = storedApiKey || envApiKey;
  const apiKeySource = storedApiKey ? 'config' : envApiKey ? 'env' : 'none';

  return {
    schema: 1,
    updatedAt: Number(src.updatedAt) > 0 ? Math.floor(Number(src.updatedAt)) : 0,
    enabled: typeof src.enabled === 'boolean' ? src.enabled : true,
    autoRefresh: typeof src.autoRefresh === 'boolean' ? src.autoRefresh : true,
    model: sanitizeModelName(src.model),
    baseUrl: sanitizeBaseUrl(src.baseUrl),
    storedApiKey,
    apiKey,
    apiKeySource,
  };
}

export function getPublicProjectSuggestionsConfig(opts = {}) {
  const cfg = loadProjectSuggestionsConfig(opts);
  return {
    ok: true,
    enabled: cfg.enabled,
    autoRefresh: cfg.autoRefresh,
    model: cfg.model,
    baseUrl: cfg.baseUrl,
    hasApiKey: Boolean(cfg.apiKey),
    apiKeySource: cfg.apiKeySource,
    apiKeyMask: maskApiKey(cfg.apiKey),
  };
}

export function saveProjectSuggestionsConfig(payload = {}, opts = {}) {
  const configFile = opts.configFile || PROJECT_SUGGESTIONS_CONFIG_FILE;
  const cur = loadProjectSuggestionsConfig(opts);
  const src = payload && typeof payload === 'object' ? payload : {};

  let nextStoredKey = cur.storedApiKey;
  if (src.clearApiKey === true) {
    nextStoredKey = '';
  } else if (typeof src.apiKey === 'string' && src.apiKey.trim()) {
    nextStoredKey = src.apiKey.trim();
  }

  const nextDoc = {
    schema: 1,
    updatedAt: Date.now(),
    enabled: typeof src.enabled === 'boolean' ? src.enabled : cur.enabled,
    autoRefresh: typeof src.autoRefresh === 'boolean' ? src.autoRefresh : cur.autoRefresh,
    model: typeof src.model === 'string' && src.model.trim() ? sanitizeModelName(src.model) : cur.model,
    baseUrl: typeof src.baseUrl === 'string' && src.baseUrl.trim() ? sanitizeBaseUrl(src.baseUrl) : cur.baseUrl,
    apiKey: nextStoredKey,
  };

  writeAtomicUtf8(configFile, `${JSON.stringify(nextDoc, null, 2)}\n`);
  try {
    fs.chmodSync(configFile, 0o600);
  } catch {}

  return getPublicProjectSuggestionsConfig(opts);
}

export function readTranscriptTailSummary(convId, brainDir = ANTIGRAVITY_BRAIN_DIR, tailBytes = TRANSCRIPT_TAIL_BYTES) {
  const out = {
    size: 0,
    mtimeMs: 0,
    lastCreatedAt: '',
    lastUserText: '',
    lastModelText: '',
    artifacts: [],
  };
  if (!convId || !UUID_RE.test(convId)) return out;

  const convBrainDir = path.join(brainDir, convId);
  const transcriptPath = transcriptPaths(convId, { brainDir }).compact;
  try {
    const st = fs.statSync(transcriptPath, { throwIfNoEntry: false });
    if (st && st.isFile() && st.size > 0) {
      out.size = st.size;
      out.mtimeMs = Math.floor(st.mtimeMs);
      for (const rec of readTranscriptTailSync(transcriptPath, { maxBytes: Math.max(1024, tailBytes) })) {
        const isUser =
          (rec.type === 'USER_INPUT' || rec.source === 'USER' || rec.source === 'USER_EXPLICIT') &&
          typeof rec.content === 'string';
        const isModel =
          rec.source === 'MODEL' && rec.type === 'PLANNER_RESPONSE' && typeof rec.content === 'string';
        if (isUser) {
          const cleaned = cleanUserTranscriptContent(rec.content);
          if (cleaned) {
            out.lastUserText = cleaned;
            if (typeof rec.created_at === 'string' && rec.created_at.trim()) {
              out.lastCreatedAt = rec.created_at.trim();
            }
          }
        } else if (isModel) {
          const cleaned = collapseHeadTail(rec.content, 520, 280, 220);
          if (cleaned) {
            out.lastModelText = cleaned;
            if (typeof rec.created_at === 'string' && rec.created_at.trim()) {
              out.lastCreatedAt = rec.created_at.trim();
            }
          }
        }
      }
    }
  } catch {}

  try {
    const entries = fs.readdirSync(convBrainDir, { withFileTypes: true });
    const mdFiles = [];
    for (const ent of entries) {
      if (!ent.isFile() || !/\.md$/i.test(ent.name)) continue;
      const abs = path.join(convBrainDir, ent.name);
      const st = fs.statSync(abs, { throwIfNoEntry: false });
      if (st && st.isFile()) {
        mdFiles.push({ name: ent.name, path: abs, mtimeMs: Math.floor(st.mtimeMs) });
      }
    }
    mdFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
    out.artifacts = mdFiles.slice(0, 3);
  } catch {}

  return out;
}

export async function collectProjectBriefAsync(
  { dirPath, chats = [], lang = 'en', model = DEFAULT_SUGGESTIONS_MODEL } = {},
  opts = {}
) {
  const resolveDir = opts.resolveDir || resolveLocalProjectDir;
  const absDir = resolveDir(dirPath);
  if (!absDir) return { ok: false, error: 'invalid_project_dir' };

  const brainDir = opts.brainDir || ANTIGRAVITY_BRAIN_DIR;
  const convWtDir = opts.convWtDir || CONV_WORKTREES_DIR;
  const normLang = String(lang || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';

  const validChats = (Array.isArray(chats) ? chats : [])
    .filter((c) => c && typeof c.id === 'string' && UUID_RE.test(c.id.trim()))
    .slice(0, MAX_BRIEF_CHATS)
    .map((c) => ({
      id: c.id.trim(),
      title: collapseText(c.title || '', 120),
      updatedAt: Number(c.updatedAt) > 0 ? Math.floor(Number(c.updatedAt)) : 0,
    }));

  const convWtMap = opts.convWorktreeMap || loadConversationWorktreeMap({ convWtDir });
  const convWtEntries = convWtMap?.entries || {};

  let wtListRes;
  if (Array.isArray(opts.worktrees)) {
    wtListRes = { ok: true, worktrees: opts.worktrees };
  } else {
    wtListRes = await listRepoWorktreesAsync(absDir, { force: false, includeStats: true, convWtDir }).catch(() => ({
      ok: false,
      worktrees: [],
    }));
  }

  let wsStatus = opts.wsStatus || null;
  if (!wsStatus) {
    if (typeof opts.readWorkspaceStatus === 'function') {
      wsStatus = await opts.readWorkspaceStatus(absDir, { force: false, convWtDir }).catch(() => null);
    } else {
      const { readProjectWorkspaceStatusAsync } = await import('../../core/daemon/overview-skills.mjs');
      wsStatus = await readProjectWorkspaceStatusAsync(absDir, { force: false, convWtDir }).catch(() => null);
    }
  }

  const rawWorktrees = (Array.isArray(wtListRes?.worktrees) ? wtListRes.worktrees : [])
    .filter((w) => w && !w.bare && !w.prunable)
    .map((w) => {
      const realPath = String(w.realPath || w.path || '').trim();
      const dirtyCount = Number(w.git?.changedFiles || 0);
      const ahead = Number(w.ahead || 0);
      const item = {
        path: realPath,
        branch: String(w.branch || '').trim(),
        isMain: Boolean(w.isMain),
        ahead,
        dirtyCount,
      };
      if (w.latestCommit && typeof w.latestCommit === 'object') {
        item.latestCommit = {
          hash: String(w.latestCommit.hash || '').trim(),
          subject: collapseText(w.latestCommit.subject || '', 100),
          relTime: String(w.latestCommit.relTime || '').trim(),
        };
      }
      return item;
    })
    .filter((w) => w.path);

  const runGit = opts.execGitAsync || execGitAsync;
  const hasGitRepo =
    opts.skipGitExec !== true && (typeof opts.execGitAsync === 'function' || fs.existsSync(path.join(absDir, '.git')));

  let gitLogOut = null;
  let revListOut = null;
  const wtLatestCommits = new Map();

  if (hasGitRepo) {
    const wtTargets = rawWorktrees.filter(
      (w) => !w.isMain && !w.latestCommit && (typeof opts.execGitAsync === 'function' || fs.existsSync(w.path))
    );
    const [logRaw, aheadRaw, ...wtLogs] = await Promise.all([
      runGit(absDir, ['log', '-n', String(MAX_RECENT_COMMITS), '--format=%h%x1f%s%x1f%cr%x1f%ct'], 1000).catch(
        () => null
      ),
      runGit(absDir, ['rev-list', '--left-right', '--count', 'HEAD...@{u}'], 800).catch(() => null),
      ...wtTargets.map((w) =>
        runGit(w.path, ['log', '-n', '1', '--format=%h%x1f%s%x1f%cr'], 800)
          .then((out) => ({ path: w.path, out }))
          .catch(() => ({ path: w.path, out: null }))
      ),
    ]);
    gitLogOut = logRaw;
    revListOut = aheadRaw;
    for (const entry of wtLogs) {
      if (!entry?.out) continue;
      const line = entry.out.trim().split(/\r?\n/)[0] || '';
      const [hash = '', subject = '', relTime = ''] = line.split('\x1f');
      if (hash.trim()) {
        wtLatestCommits.set(normalizeRealPath(entry.path), {
          hash: hash.trim(),
          subject: collapseText(subject, 100),
          relTime: relTime.trim(),
        });
      }
    }
  }

  const activeWorktrees = rawWorktrees.map((w) => {
    if (w.latestCommit) return w;
    const fetchedCommit = wtLatestCommits.get(normalizeRealPath(w.path));
    return fetchedCommit ? { ...w, latestCommit: fetchedCommit } : w;
  });

  const parsedCommits = [];
  if (typeof gitLogOut === 'string' && gitLogOut.trim()) {
    for (const line of gitLogOut.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [hash = '', subject = '', relTime = '', ctRaw = ''] = line.split('\x1f');
      if (!hash.trim()) continue;
      const commitTimeSec = Number(ctRaw) > 0 ? Math.floor(Number(ctRaw)) : 0;
      parsedCommits.push({
        hash: hash.trim(),
        subject: collapseText(subject, 100),
        relTime: relTime.trim(),
        commitTimeSec,
      });
      if (parsedCommits.length >= MAX_RECENT_COMMITS) break;
    }
  }

  const recentCommits = parsedCommits.length
    ? parsedCommits
    : (Array.isArray(wsStatus?.recentCommits) ? wsStatus.recentCommits : []).slice(0, MAX_RECENT_COMMITS).map((cm) => ({
        hash: String(cm.hash || '').trim(),
        subject: collapseText(cm.subject || '', 100),
        relTime: String(cm.relTime || '').trim(),
        commitTimeSec: Number(cm.commitTimeSec) > 0 ? Math.floor(Number(cm.commitTimeSec)) : 0,
      }));

  let aheadOfUpstream = 0;
  let behindOfUpstream = 0;
  if (typeof revListOut === 'string' && revListOut.trim()) {
    const parts = revListOut.trim().split(/\s+/);
    if (parts.length >= 2) {
      const a = Number(parts[0]);
      const b = Number(parts[1]);
      if (Number.isFinite(a) && a >= 0) aheadOfUpstream = a;
      if (Number.isFinite(b) && b >= 0) behindOfUpstream = b;
    }
  }

  const mergedMap = extractMergedBranchesFromCommits(recentCommits);
  const mergedBranches = Array.from(mergedMap.keys());

  const activeWtByPath = new Map();
  const activeWtByBranch = new Map();
  for (const wt of activeWorktrees) {
    activeWtByPath.set(normalizeRealPath(wt.path), wt);
    if (wt.branch && !activeWtByBranch.has(wt.branch)) {
      activeWtByBranch.set(wt.branch, wt);
    }
  }

  const conversations = validChats.map((c) => {
    const wtBind = convWtEntries[c.id] || null;
    const tail = readTranscriptTailSummary(c.id, brainDir, opts.tailBytes || TRANSCRIPT_TAIL_BYTES);
    const rawBranch = String(wtBind?.branch || '').trim();
    const rawWtPath = String(wtBind?.worktreePath || '').trim();
    const normWtPath = rawWtPath ? normalizeRealPath(rawWtPath) : '';

    const wtByPath = normWtPath ? activeWtByPath.get(normWtPath) || null : null;
    const wtByBranch = rawBranch ? activeWtByBranch.get(rawBranch) || null : null;
    const matchedWt = wtByBranch || (wtByPath && (!rawBranch || rawBranch === wtByPath.branch) ? wtByPath : null);

    let branchStatus = 'none';
    let mergedCommit = '';
    let resolvedWtPath = '';

    if (matchedWt) {
      resolvedWtPath = matchedWt.path;
      if (matchedWt.isMain) {
        branchStatus = 'main';
      } else if (matchedWt.dirtyCount > 0) {
        branchStatus = 'active_dirty';
      } else if (matchedWt.ahead > 0) {
        branchStatus = 'active_ahead';
      } else {
        branchStatus = 'active_clean';
      }
    } else if (rawBranch && mergedMap.has(rawBranch)) {
      branchStatus = 'already_merged_into_main';
      mergedCommit = mergedMap.get(rawBranch).hash;
    } else if (rawBranch && rawBranch !== 'main' && rawBranch !== 'master') {
      branchStatus = 'worktree_deleted';
    } else if (rawBranch) {
      branchStatus = 'main';
    }

    return {
      id: c.id,
      title: c.title,
      updatedAt: c.updatedAt,
      lastCreatedAt: tail.lastCreatedAt,
      branch: rawBranch,
      branchStatus,
      mergedCommit,
      worktreePath: resolvedWtPath,
      lastUserText: tail.lastUserText,
      lastModelText: tail.lastModelText,
      artifacts: tail.artifacts,
      _sig: [c.id, tail.size, tail.mtimeMs, branchStatus, rawBranch, tail.artifacts.map((a) => `${a.name}:${a.mtimeMs}`)],
    };
  });

  const git =
    wsStatus?.git || recentCommits.length > 0
      ? {
          branch: String(wsStatus?.git?.branch || activeWorktrees.find((w) => w.isMain)?.branch || '').trim(),
          changedFiles: Number(wsStatus?.git?.changedFiles || 0),
          aheadOfUpstream,
          behindOfUpstream,
          mergedBranches,
          recentCommits,
        }
      : null;

  const fpSource = {
    promptVersion: SUGGESTIONS_PROMPT_VERSION,
    model: sanitizeModelName(model),
    lang: normLang,
    chats: conversations.map((c) => c._sig),
    git: git
      ? {
          branch: git.branch,
          changedFiles: git.changedFiles,
          aheadOfUpstream: git.aheadOfUpstream,
          commits: git.recentCommits.map((cm) => cm.hash),
        }
      : null,
    worktrees: activeWorktrees.map((w) => [w.branch, w.ahead, w.dirtyCount, w.latestCommit?.hash || '']),
  };
  const fingerprint = crypto.createHash('sha256').update(JSON.stringify(fpSource)).digest('hex').slice(0, 20);

  return {
    ok: true,
    dirPath: absDir,
    projectName: path.basename(absDir),
    lang: normLang,
    fingerprint,
    activeWorktrees,
    git,
    conversations: conversations.map(({ _sig, ...rest }) => rest),
  };
}

function getCacheFilePath(dirPath, cacheDir = PROJECT_SUGGESTIONS_CACHE_DIR) {
  const hash = crypto.createHash('sha1').update(normalizeRealPath(dirPath)).digest('hex').slice(0, 16);
  return path.join(cacheDir, `${hash}.json`);
}

function mapGeminiHttpError(status, bodyText) {
  if (status === 401 || status === 403) return 'invalid_api_key';
  if (status === 429) return 'quota_exceeded';
  if (status === 404) return 'model_not_found';
  if (status === 400 && /api[_\s]?key/i.test(bodyText || '')) return 'invalid_api_key';
  return `http_${status || 500}`;
}

function sanitizeSuggestionsOutput(rawList, brief) {
  const validConvMap = new Map((brief.conversations || []).map((c) => [c.id, c]));
  const allowedWorktrees = new Map();
  const addAllowedWt = (p) => {
    if (!p || typeof p !== 'string') return;
    const norm = normalizeRealPath(p);
    if (!allowedWorktrees.has(norm)) allowedWorktrees.set(norm, p);
  };
  addAllowedWt(brief.dirPath);
  for (const w of brief.activeWorktrees || []) {
    addAllowedWt(w.path);
  }

  const mergedSet = new Set(brief.git?.mergedBranches || []);
  const activeBranchSet = new Set((brief.activeWorktrees || []).map((w) => w.branch).filter(Boolean));

  const allowedArtifactPaths = new Set();
  for (const c of brief.conversations || []) {
    for (const a of c.artifacts || []) {
      if (a?.path) allowedArtifactPaths.add(a.path);
    }
  }

  const out = [];
  for (const item of Array.isArray(rawList) ? rawList : []) {
    if (!item || typeof item !== 'object') continue;
    const label = collapseText(item.label, 34);
    const reason = collapseText(item.reason, 160);
    const prompt = String(item.prompt || '').replace(/\r\n/g, '\n').trim().slice(0, 1400);
    if (!label || !prompt) continue;

    const rawCid = typeof item.sourceConvId === 'string' ? item.sourceConvId.trim() : '';
    const sourceConvId = validConvMap.has(rawCid) ? rawCid : '';
    const sourceTitle = sourceConvId ? validConvMap.get(sourceConvId)?.title || '' : collapseText(item.sourceTitle, 80);

    const rawWt = typeof item.worktreePath === 'string' ? item.worktreePath.trim() : '';
    let matchedWt = rawWt ? allowedWorktrees.get(normalizeRealPath(rawWt)) || '' : '';

    let branch = collapseText(item.branch || '', 64);
    if (branch && mergedSet.has(branch) && !activeBranchSet.has(branch)) {
      branch = '';
      matchedWt = '';
    }
    const anchorFiles = [];
    for (const f of Array.isArray(item.anchorFiles) ? item.anchorFiles : []) {
      if (typeof f !== 'string') continue;
      const trimmed = f.trim();
      if (!trimmed || trimmed.length > 220) continue;
      const isKnownArtifact = allowedArtifactPaths.has(trimmed);
      const isSafeRelative = !/^\/|^[a-zA-Z]:|\.\./.test(trimmed) && !/[\r\n\0]/.test(trimmed);
      if ((isKnownArtifact || isSafeRelative) && !anchorFiles.includes(trimmed)) {
        anchorFiles.push(trimmed);
        if (anchorFiles.length >= 4) break;
      }
    }

    out.push({
      label,
      reason,
      prompt,
      sourceConvId,
      sourceTitle,
      branch,
      worktreePath: matchedWt,
      anchorFiles,
    });
    if (out.length >= 3) break;
  }
  return out;
}

const SUGGESTIONS_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  required: ['suggestions'],
  properties: {
    suggestions: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        required: ['label', 'reason', 'prompt'],
        properties: {
          label: { type: 'STRING' },
          reason: { type: 'STRING' },
          prompt: { type: 'STRING' },
          sourceConvId: { type: 'STRING' },
          sourceTitle: { type: 'STRING' },
          branch: { type: 'STRING' },
          worktreePath: { type: 'STRING' },
          anchorFiles: {
            type: 'ARRAY',
            items: { type: 'STRING' },
          },
        },
      },
    },
  },
};

export async function callGeminiSuggestions({
  brief,
  apiKey,
  model = DEFAULT_SUGGESTIONS_MODEL,
  baseUrl = DEFAULT_GEMINI_BASE_URL,
  lang = 'en',
  fetchImpl = globalThis.fetch,
  timeoutMs = SUGGESTIONS_TIMEOUT_MS,
} = {}) {
  if (!apiKey) return { ok: false, error: 'missing_api_key' };
  if (typeof fetchImpl !== 'function') return { ok: false, error: 'fetch_unavailable' };

  const cleanModel = sanitizeModelName(model);
  const cleanBase = sanitizeBaseUrl(baseUrl);
  const url = `${cleanBase}/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent`;
  const isZh = String(lang || '').toLowerCase().startsWith('zh');

  const systemText = [
    'You are a staff-level developer workspace assistant inside an AI coding IDE.',
    'Analyze the JSON snapshot of current git ground truth, active worktrees, and recent conversation tails.',
    `Return exactly 3 distinct, genuinely open next-conversation suggestions in ${isZh ? 'Simplified Chinese (简体中文)' : 'English'}.`,
    '',
    'Ground Truth & Exclusion Rules (CRITICAL):',
    '1. `git.recentCommits` (last 15 commits), `git.mergedBranches`, and `activeWorktrees` are authoritative over older conversation snippets.',
    '2. Any branch in `git.mergedBranches` or appearing in a `Merge branch ...` commit, or any conversation with `branchStatus` equal to `already_merged_into_main` or `worktree_deleted`, or whose `lastAssistant` explicitly states it was already merged, deployed, restarted, or verified on main, is COMPLETED.',
    '3. NEVER suggest merging, deploying, verifying, or finishing COMPLETED work, even if an earlier warning in chat history mentions an issue that later commits or `lastAssistant` already resolved.',
    '4. Never repeat or overlap topics across the 3 suggestions; each suggestion must be a distinct next action.',
    '',
    'Priority Order:',
    '1. Unmerged active feature worktrees in `activeWorktrees` (not main/master) with `dirtyCount > 0` or `ahead > 0` (use its `latestCommit` and matching conversation; set `branch` and `worktreePath` to that active worktree).',
    '2. Genuinely open items from `recentConversations` (explicit unexecuted next steps, open product/release/publishing decisions, unresolved bugs/TODOs not completed in `git.recentCommits`).',
    '3. High-value repository momentum grounded in real state (e.g., reviewing/pushing local commits if `git.aheadOfUpstream > 0`, release readiness, test/doc hardening, or next logical milestone).',
    '',
    'Output Formatting:',
    `- "label": ultra-concise verb-first chip title (${isZh ? 'max 11 Chinese chars' : '2-4 words, max 22 chars'}). NEVER include the branch name in "label" (the UI renders the branch badge separately).`,
    '- "reason": 1 concise line citing the specific active worktree, open conversation, or git state.',
    '- "prompt": a token-saving cold-start handoff brief (2-4 crisp sentences) naming the exact active branch/worktree if applicable, 1-sentence established baseline, key file/artifact paths, and the concrete next action so the new conversation skips exploratory turns.',
    '- Only set "sourceConvId" / "worktreePath" to exact values present in the input JSON (leave empty string if none applies; never output a deleted or already-merged worktree).',
  ].join('\n');

  const compactInput = {
    projectName: brief.projectName,
    dirPath: brief.dirPath,
    git: brief.git,
    activeWorktrees: brief.activeWorktrees,
    recentConversations: (brief.conversations || []).map((c) => ({
      id: c.id,
      title: c.title,
      branch: c.branch,
      branchStatus: c.branchStatus,
      mergedCommit: c.mergedCommit,
      worktreePath: c.worktreePath,
      lastCreatedAt: c.lastCreatedAt,
      lastUser: c.lastUserText,
      lastAssistant: c.lastModelText,
      artifacts: (c.artifacts || []).map((a) => a.path),
    })),
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  const thinkingConfig = buildThinkingConfig(cleanModel);
  const generationConfig = {
    temperature: 0.25,
    maxOutputTokens: 4096,
    responseMimeType: 'application/json',
    responseSchema: SUGGESTIONS_RESPONSE_SCHEMA,
  };
  if (thinkingConfig) {
    generationConfig.thinkingConfig = thinkingConfig;
  }

  try {
    const resp = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemText }] },
        contents: [{ role: 'user', parts: [{ text: JSON.stringify(compactInput) }] }],
        generationConfig,
      }),
      signal: controller.signal,
    });

    const rawBody = await resp.text().catch(() => '');
    if (!resp.ok) {
      return {
        ok: false,
        error: mapGeminiHttpError(resp.status, rawBody),
        status: resp.status,
        detail: rawBody.slice(0, 240),
      };
    }

    let parsedResp;
    try {
      parsedResp = JSON.parse(rawBody);
    } catch {
      return { ok: false, error: 'invalid_json_response' };
    }

    const candidate = parsedResp?.candidates?.[0];
    const candidateText =
      candidate?.content?.parts
        ?.filter((p) => p && p.thought !== true && typeof p.text === 'string')
        .map((p) => p.text)
        .join('') || '';
    let parsedJson;
    try {
      parsedJson = JSON.parse(candidateText);
    } catch {
      return {
        ok: false,
        error: 'invalid_model_json',
        detail: String(candidate?.finishReason || ''),
      };
    }

    const suggestions = sanitizeSuggestionsOutput(parsedJson?.suggestions, brief);
    if (!suggestions.length) {
      return { ok: false, error: 'empty_suggestions' };
    }
    return {
      ok: true,
      suggestions,
      usage: parsedResp?.usageMetadata || null,
    };
  } catch (err) {
    if (err && err.name === 'AbortError') return { ok: false, error: 'timeout' };
    return { ok: false, error: 'network_error', detail: String(err?.message || err).slice(0, 200) };
  } finally {
    clearTimeout(timer);
  }
}

export async function testProjectSuggestionsConfig(payload = {}, opts = {}) {
  const cfg = loadProjectSuggestionsConfig(opts);
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') return { ok: false, error: 'fetch_unavailable' };

  const rawKey = typeof payload.apiKey === 'string' ? payload.apiKey.trim() : '';
  const apiKey = rawKey || cfg.apiKey;
  if (!apiKey) return { ok: false, error: 'missing_api_key' };

  const model = typeof payload.model === 'string' && payload.model.trim() ? sanitizeModelName(payload.model) : cfg.model;
  const baseUrl =
    typeof payload.baseUrl === 'string' && payload.baseUrl.trim() ? sanitizeBaseUrl(payload.baseUrl) : cfg.baseUrl;
  const url = `${baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs || 12_000);
  timer.unref?.();
  const t0 = Date.now();
  try {
    const resp = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'Reply OK' }] }],
        generationConfig: { maxOutputTokens: 16, temperature: 0 },
      }),
      signal: controller.signal,
    });
    const rawBody = await resp.text().catch(() => '');
    if (!resp.ok) {
      return {
        ok: false,
        error: mapGeminiHttpError(resp.status, rawBody),
        status: resp.status,
        detail: rawBody.slice(0, 200),
      };
    }
    return {
      ok: true,
      model,
      latencyMs: Math.max(1, Date.now() - t0),
    };
  } catch (err) {
    if (err && err.name === 'AbortError') return { ok: false, error: 'timeout' };
    return { ok: false, error: 'network_error', detail: String(err?.message || err).slice(0, 200) };
  } finally {
    clearTimeout(timer);
  }
}

export async function getProjectSuggestions(
  { dirPath, chats = [], lang = 'en', cacheOnly = false, force = false } = {},
  opts = {}
) {
  const cfg = loadProjectSuggestionsConfig(opts);
  const brief = await collectProjectBriefAsync({ dirPath, chats, lang, model: cfg.model }, opts);
  if (!brief.ok) return brief;

  const cacheDir = opts.cacheDir || PROJECT_SUGGESTIONS_CACHE_DIR;
  const cacheFile = getCacheFilePath(brief.dirPath, cacheDir);
  const rawCached = readJsonOrFallback(cacheFile, null);
  const cached =
    rawCached && typeof rawCached === 'object' && Array.isArray(rawCached.suggestions)
      ? {
          fingerprint: String(rawCached.fingerprint || ''),
          generatedAt: Number(rawCached.generatedAt) || 0,
          model: String(rawCached.model || cfg.model),
          lang: String(rawCached.lang || brief.lang),
          suggestions: rawCached.suggestions,
        }
      : null;

  const hasApiKey = Boolean(cfg.apiKey);
  const cachedMatches = Boolean(
    cached && cached.fingerprint === brief.fingerprint && cached.lang === brief.lang && cached.suggestions.length > 0
  );
  const needsRefresh = Boolean(hasApiKey && cfg.enabled && !cachedMatches);

  const baseMeta = {
    ok: true,
    hasApiKey,
    enabled: cfg.enabled,
    autoRefresh: cfg.autoRefresh,
    model: cfg.model,
    fingerprint: brief.fingerprint,
    cachedFingerprint: cached?.fingerprint || '',
    generatedAt: cached?.generatedAt || 0,
    needsRefresh,
  };

  if (cacheOnly) {
    return {
      ...baseMeta,
      status: !hasApiKey ? 'unconfigured' : !cfg.enabled ? 'disabled' : cached?.suggestions?.length ? 'ok' : 'empty',
      fromCache: Boolean(cached?.suggestions?.length),
      suggestions: cached?.suggestions || [],
    };
  }

  if (!hasApiKey) {
    return { ...baseMeta, status: 'unconfigured', fromCache: false, suggestions: [] };
  }
  if (!cfg.enabled && !force) {
    return { ...baseMeta, status: 'disabled', fromCache: false, suggestions: [] };
  }
  if (!force && cachedMatches) {
    return {
      ...baseMeta,
      status: 'ok',
      fromCache: true,
      suggestions: cached.suggestions,
      needsRefresh: false,
    };
  }
  if (!force && !cfg.autoRefresh) {
    return {
      ...baseMeta,
      status: cached?.suggestions?.length ? 'stale_cache' : 'manual_only',
      fromCache: Boolean(cached?.suggestions?.length),
      suggestions: cached?.suggestions || [],
    };
  }

  const nowFn = opts.nowFn || (() => Date.now());
  const cooldownMs = opts.cooldownMs ?? SUGGESTIONS_COOLDOWN_MS;
  if (!force && cached && cached.generatedAt > 0 && nowFn() - cached.generatedAt < cooldownMs) {
    return {
      ...baseMeta,
      status: 'cooldown',
      cooldown: true,
      fromCache: Boolean(cached.suggestions.length),
      suggestions: cached.suggestions,
    };
  }

  const flightKey = `${normalizeRealPath(brief.dirPath)}|${brief.lang}|${cfg.model}`;
  if (inFlightByDir.has(flightKey)) {
    return inFlightByDir.get(flightKey);
  }

  const task = (async () => {
    const res = await callGeminiSuggestions({
      brief,
      apiKey: cfg.apiKey,
      model: cfg.model,
      baseUrl: cfg.baseUrl,
      lang: brief.lang,
      fetchImpl: opts.fetchImpl || globalThis.fetch,
      timeoutMs: opts.timeoutMs || SUGGESTIONS_TIMEOUT_MS,
    });
    if (!res.ok) {
      return {
        ...baseMeta,
        ok: false,
        status: 'error',
        error: res.error,
        detail: res.detail || '',
        fromCache: Boolean(cached?.suggestions?.length),
        suggestions: cached?.suggestions || [],
      };
    }

    const generatedAt = nowFn();
    const record = {
      schema: 1,
      dirPath: brief.dirPath,
      fingerprint: brief.fingerprint,
      lang: brief.lang,
      model: cfg.model,
      generatedAt,
      suggestions: res.suggestions,
    };
    writeAtomicUtf8(cacheFile, `${JSON.stringify(record, null, 2)}\n`);

    return {
      ...baseMeta,
      status: 'ok',
      fromCache: false,
      needsRefresh: false,
      cachedFingerprint: brief.fingerprint,
      generatedAt,
      suggestions: res.suggestions,
      usage: res.usage || null,
    };
  })().finally(() => {
    inFlightByDir.delete(flightKey);
  });

  inFlightByDir.set(flightKey, task);
  return task;
}

export async function handleProjectSuggestionsRpc(action, payload = {}, opts = {}) {
  const canonicalAction = resolveCanonicalRpcAction(action);
  if (canonicalAction === 'project.suggestionsConfig.get') return getPublicProjectSuggestionsConfig(opts);
  if (canonicalAction === 'project.suggestionsConfig.save') return saveProjectSuggestionsConfig(payload, opts);
  if (canonicalAction === 'project.suggestionsConfig.test') return testProjectSuggestionsConfig(payload, opts);
  if (canonicalAction === 'project.suggestions.get') return getProjectSuggestions(payload, opts);
  return { ok: false, error: `unknown_action:${action}` };
}
