/**
 * Project Remote Sync Status, GitHub Open PR Probe & Maintenance Chat Outcome.
 * Zero-popup network Git + soft-failing GitHub CLI probes with bounded caching.
 */
import { execFile } from 'node:child_process';
import { setBounded } from '../env.mjs';
import { normalizeGitRemoteUrl, resolveLocalProjectDir } from '../projects.mjs';
import { isAuthorizedProjectDir, normalizeRealPath } from '../worktrees.mjs';
import {
  SHA40_RE, createConcurrencyLimiter, execGitStrict, parseAheadBehind, parsePorcelainZ, readGitRef,
} from '../stores/git-service.mjs';
import { collectResumeState } from './resume-detector.mjs';
import { historySource } from '../../shared/history-events.mjs';
import { sanitizeInline } from '../../shared/sanitize.mjs';
import { ANTIGRAVITY_BRAIN_DIR } from '../../shared/state-paths.mjs';
import { readTranscriptTailSync } from '../../shared/transcript.mjs';

const REMOTE_STATUS_TTL_MS = 90_000, MIN_FORCE_MS = 4_000, MAX_CACHE_ENTRIES = 32;
const LS_REMOTE_TIMEOUT_MS = 6_000, FETCH_TIMEOUT_MS = 9_000, GH_TIMEOUT_MS = 8_000;
const SAFE_CID_RE = /^[A-Za-z0-9_-]{8,128}$/, SAFE_BRANCH_RE = /^[A-Za-z0-9._/-]{1,200}$/;
const GITHUB_URL_RE = /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/i;
const GITHUB_PR_URL_RE = /^https:\/\/github\.com\//i;
const MAINT_CLEAN_MARKER = '[AGY-MAINT:CLEAN]';

const limitRemoteProbe = createConcurrencyLimiter(2);
const remoteStatusCache = new Map();
const remoteStatusInFlight = new Map();

export function resetRemotePrCache() {
  remoteStatusCache.clear();
  remoteStatusInFlight.clear();
}

function isSafeBranchRef(branch) {
  if (!branch || branch === 'HEAD' || !SAFE_BRANCH_RE.test(branch)) return false;
  return !branch.startsWith('-') && !branch.startsWith('/') && !branch.endsWith('/')
    && !branch.includes('..') && !branch.includes('//') && !branch.includes('@{') && !branch.endsWith('.lock');
}

function execOutcome(err, stdout = '', stderr = '') {
  return {
    ok: !err,
    code: !err ? 0 : typeof err.code === 'number' ? err.code : -1,
    errorCode: err && typeof err.code === 'string' ? err.code : '',
    stdout: String(stdout || ''),
    stderr: String(stderr || err?.stderr || err?.message || ''),
    timedOut: Boolean(err?.killed && (err.signal === 'SIGTERM' || err.signal === 'SIGKILL')),
  };
}

function execNoPopup(bin, args, extraEnv, { timeoutMs = FETCH_TIMEOUT_MS, maxBuffer = 512 * 1024 } = {}) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer, encoding: 'utf8', windowsHide: true, env: { ...process.env, ...extraEnv } },
      (err, stdout, stderr) => resolve(execOutcome(err, stdout, stderr)));
  });
}

function execNetGitDefault(dir, args, opts) {
  return execNoPopup('git', ['-C', dir, '-c', 'core.fsmonitor=false', ...args], {
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes -o ConnectTimeout=5',
  }, opts);
}

function execGhDefault(args, opts) {
  return execNoPopup('gh', args, {
    GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1',
  }, { timeoutMs: GH_TIMEOUT_MS, ...opts });
}

async function runSafeExec(fn, ...args) {
  try {
    const res = await fn(...args);
    return res && typeof res === 'object' ? res : { ok: false, stdout: '', stderr: 'exec_failed' };
  } catch (err) {
    return execOutcome(err);
  }
}

function parseLsRemoteSha(stdout, expectedRef) {
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (SHA40_RE.test(sha || '') && (!ref || ref === expectedRef)) return sha;
  }
  return '';
}

function parseIncomingCommits(stdout) {
  const commits = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [hash, author, subject, relTime] = line.split('\x1f');
    const cleanHash = sanitizeInline(hash, 16);
    if (!cleanHash) continue;
    commits.push({
      hash: cleanHash,
      author: sanitizeInline(author, 80),
      subject: sanitizeInline(subject, 160),
      relTime: sanitizeInline(relTime, 48),
    });
  }
  return commits;
}

function formatProbeError(res, fallback, timeoutCode) {
  return res?.timedOut ? timeoutCode : sanitizeInline(res?.stderr || fallback, 200) || fallback;
}

function buildRemoteResult(base, overrides = {}) {
  return {
    ok: true, dirPath: base.dirPath, mainDirPath: base.mainDirPath,
    hasGit: false, hasRemote: false, branch: '', remoteUrl: '', remoteLabel: '', githubRepo: '',
    dirtyCount: 0, ahead: 0, behind: 0, incomingCommits: [], staleRemote: false, probeError: '',
    prs: [], openPrCount: 0, prsAvailable: false, prReason: 'no_remote', fetchedAt: base.fetchedAt,
    ...overrides,
  };
}

async function readLocalGitState(probeDir, localGit) {
  let branch = '';
  const symRes = await localGit(probeDir, ['symbolic-ref', '--short', 'HEAD'], { timeoutMs: 2500 });
  if (symRes?.ok && symRes.stdout.trim()) {
    branch = symRes.stdout.trim();
  } else {
    const revRes = await localGit(probeDir, ['rev-parse', '--abbrev-ref', 'HEAD'], { timeoutMs: 2500 });
    if (revRes?.ok && revRes.stdout.trim()) branch = revRes.stdout.trim();
  }
  if (!branch) return { hasGit: false, branch: '', dirtyCount: 0, rawRemoteUrl: '', parsedRemote: null };

  const [statusRes, remoteRes] = await Promise.all([
    localGit(probeDir, ['status', '--porcelain=v1', '-z'], { timeoutMs: 3000 }),
    localGit(probeDir, ['config', '--get', 'remote.origin.url'], { timeoutMs: 2000 }),
  ]);
  let dirtyCount = 0;
  if (statusRes?.ok) {
    try { dirtyCount = parsePorcelainZ(statusRes.stdout).length; } catch {}
  }
  const rawRemoteUrl = remoteRes?.ok ? remoteRes.stdout.trim() : '';
  return {
    hasGit: true, branch, dirtyCount, rawRemoteUrl,
    parsedRemote: rawRemoteUrl ? normalizeGitRemoteUrl(rawRemoteUrl) : null,
  };
}

async function probeRemoteGit(probeDir, branch, mode, { localGit, netGit }) {
  if (!isSafeBranchRef(branch)) {
    return { ahead: 0, behind: 0, incomingCommits: [], staleRemote: false, probeError: '' };
  }

  const remoteHeadRef = `refs/heads/${branch}`;
  const remoteTrackingRef = `refs/remotes/origin/${branch}`;
  let staleRemote = false;
  let probeError = '';

  const [lsRemoteRes, localRemoteSha, headSha] = await Promise.all([
    runSafeExec(netGit, probeDir, ['ls-remote', '--heads', 'origin', remoteHeadRef], { timeoutMs: LS_REMOTE_TIMEOUT_MS }),
    readGitRef(probeDir, remoteTrackingRef, localGit),
    readGitRef(probeDir, 'HEAD', localGit),
  ]);

  if (lsRemoteRes.ok) {
    const remoteSha = parseLsRemoteSha(lsRemoteRes.stdout, remoteHeadRef);
    if (remoteSha && remoteSha !== localRemoteSha) {
      const fetchRes = await runSafeExec(
        netGit,
        probeDir,
        ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', 'origin', `+${remoteHeadRef}:${remoteTrackingRef}`],
        { timeoutMs: FETCH_TIMEOUT_MS },
      );
      if (!fetchRes.ok) {
        staleRemote = true;
        probeError = formatProbeError(fetchRes, 'fetch_failed', 'fetch_timeout');
      }
    }
  } else {
    staleRemote = true;
    probeError = formatProbeError(lsRemoteRes, 'ls_remote_failed', 'ls_remote_timeout');
  }

  let ahead = 0;
  let behind = 0;
  let incomingCommits = [];
  if (headSha) {
    const revRes = await localGit(probeDir, ['rev-list', '--left-right', '--count', `${remoteTrackingRef}...HEAD`], { timeoutMs: 3000 });
    if (revRes?.ok) ({ ahead, behind } = parseAheadBehind(revRes.stdout));
    if (behind > 0 && mode !== 'light') {
      const logRes = await localGit(probeDir, ['log', '-n', '5', '--format=%h%x1f%an%x1f%s%x1f%cr', `HEAD..${remoteTrackingRef}`], { timeoutMs: 3000 });
      if (logRes?.ok) incomingCommits = parseIncomingCommits(logRes.stdout);
    }
  }
  return { ahead, behind, incomingCommits, staleRemote, probeError };
}

function classifyGhError(res) {
  const errCode = String(res?.errorCode || res?.code || '');
  const stderr = String(res?.stderr || '');
  if (errCode === 'ENOENT' || /\benoent\b|command not found|not recognized/i.test(stderr)) return 'gh_missing';
  if (/not logged into|gh auth login|authentication|bad credentials|http 401|\b401\b|GH_TOKEN/i.test(stderr)) {
    return 'gh_unauthenticated';
  }
  return 'gh_failed';
}

function emptyPrState(prReason) {
  return { prs: [], openPrCount: 0, prsAvailable: false, prReason };
}

async function probeGithubPrs(githubRepo, mode, ghExec) {
  if (!githubRepo) return emptyPrState('not_github');
  const args = [
    'pr', 'list', '-R', githubRepo, '--state', 'open', '--limit', mode === 'light' ? '5' : '8',
    '--json', 'number,title,author,headRefName,baseRefName,isDraft,reviewDecision,updatedAt,url',
  ];
  const res = await runSafeExec(ghExec, args, { timeoutMs: GH_TIMEOUT_MS });
  if (!res.ok) return emptyPrState(classifyGhError(res));

  try {
    const parsed = JSON.parse(res.stdout || '[]');
    if (!Array.isArray(parsed)) return emptyPrState('gh_failed');
    const prs = [];
    for (const item of parsed) {
      const num = Number(item?.number);
      if (!Number.isFinite(num) || num <= 0) continue;
      const rawUrl = typeof item?.url === 'string' ? item.url.trim() : '';
      prs.push({
        number: Math.floor(num),
        title: sanitizeInline(item?.title || '', 160),
        author: sanitizeInline(typeof item?.author === 'string' ? item.author : item?.author?.login || '', 80),
        headRefName: sanitizeInline(item?.headRefName || '', 120),
        baseRefName: sanitizeInline(item?.baseRefName || '', 120),
        isDraft: Boolean(item?.isDraft),
        reviewDecision: sanitizeInline(item?.reviewDecision || '', 40),
        updatedAt: sanitizeInline(item?.updatedAt || '', 64),
        url: GITHUB_PR_URL_RE.test(rawUrl) ? rawUrl : '',
      });
    }
    return { prs, openPrCount: prs.length, prsAvailable: true, prReason: '' };
  } catch {
    return emptyPrState('gh_failed');
  }
}

export async function getProjectRemoteAndPrStatus(payload = {}, opts = {}) {
  const absDir = resolveLocalProjectDir(payload?.dirPath || '');
  if (!absDir) return { ok: false, error: 'invalid_directory' };
  if (opts.skipAuth !== true && !isAuthorizedProjectDir(absDir, opts)) {
    return { ok: false, error: 'unauthorized_project_dir' };
  }

  const mode = payload?.mode === 'light' ? 'light' : 'full';
  const force = payload?.force === true;
  const dirNorm = normalizeRealPath(absDir);
  const cacheKey = `${dirNorm}::${mode}`;
  const getNow = typeof opts.now === 'function' ? opts.now : Date.now;
  const cached = remoteStatusCache.get(cacheKey);
  if (cached) {
    const age = getNow() - cached.fetchedAt;
    if ((!force && age < REMOTE_STATUS_TTL_MS) || (force && age < MIN_FORCE_MS)) return cached.value;
  }
  if (force) {
    remoteStatusCache.delete(`${dirNorm}::light`);
    remoteStatusCache.delete(`${dirNorm}::full`);
  }
  if (remoteStatusInFlight.has(cacheKey)) return remoteStatusInFlight.get(cacheKey);

  const localGit = typeof opts.execLocalGit === 'function' ? opts.execLocalGit : execGitStrict;
  const netGit = typeof opts.execNetGit === 'function' ? opts.execNetGit : execNetGitDefault;
  const ghExec = typeof opts.execGh === 'function' ? opts.execGh : execGhDefault;

  const task = limitRemoteProbe(async () => {
    const local = await readLocalGitState(absDir, localGit);
    const hasRemote = Boolean(local.rawRemoteUrl);
    let value;
    if (!local.hasGit || !hasRemote) {
      value = buildRemoteResult({ dirPath: absDir, mainDirPath: absDir, fetchedAt: getNow() }, {
        hasGit: Boolean(local.branch), branch: local.branch || '', dirtyCount: local.dirtyCount,
      });
    } else {
      const githubRepo = local.parsedRemote?.url?.match(GITHUB_URL_RE)?.[1] || '';
      const [gitRemote, prState] = await Promise.all([
        probeRemoteGit(absDir, local.branch, mode, { localGit, netGit }),
        probeGithubPrs(githubRepo, mode, ghExec),
      ]);
      value = buildRemoteResult({ dirPath: absDir, mainDirPath: absDir, fetchedAt: getNow() }, {
        hasGit: true, hasRemote: true, branch: local.branch,
        remoteUrl: local.parsedRemote?.url || '', remoteLabel: local.parsedRemote?.label || '',
        githubRepo, dirtyCount: local.dirtyCount, ...gitRemote, ...prState,
      });
    }
    if (remoteStatusInFlight.get(cacheKey) === task) {
      setBounded(remoteStatusCache, cacheKey, { fetchedAt: value.fetchedAt, value }, MAX_CACHE_ENTRIES);
    }
    return value;
  }).finally(() => {
    if (remoteStatusInFlight.get(cacheKey) === task) remoteStatusInFlight.delete(cacheKey);
  });

  remoteStatusInFlight.set(cacheKey, task);
  return task;
}

export async function handleGitRemotePrRpc(action, payload = {}, opts = {}) {
  return action === 'git.remoteStatus.get' ? getProjectRemoteAndPrStatus(payload, opts) : { ok: false, error: 'unknown_action' };
}

function extractAssistantResponseText(row) {
  if (!row || typeof row !== 'object') return '';
  const isAssistant = row.type === 'PLANNER_RESPONSE' || row.type === 'MODEL_RESPONSE' || row.source === 'ASSISTANT';
  if (!isAssistant || (row.source && row.source !== 'MODEL' && row.source !== 'ASSISTANT')) return '';
  if ((Array.isArray(row.tool_calls) && row.tool_calls.length > 0) || (Array.isArray(row.toolCalls) && row.toolCalls.length > 0)) {
    return '';
  }
  const text = typeof row.content === 'string' ? row.content : typeof row.response === 'string' ? row.response : '';
  return text.trim() ? text : '';
}

export async function getMaintenanceChatOutcome(payload = {}, opts = {}) {
  const cascadeId = String(payload?.cascadeId || payload?.cid || '').trim();
  if (!SAFE_CID_RE.test(cascadeId)) return { ok: false, error: 'invalid_cascade_id' };

  // INV-09: never leak process.env.ANTIGRAVITY_LS_ADDRESS when caller passes opts.lsAddress
  const lsAddress = opts.lsAddress !== undefined ? opts.lsAddress : process.env.ANTIGRAVITY_LS_ADDRESS;
  const resumeFn = typeof opts.collectResumeState === 'function' ? opts.collectResumeState : collectResumeState;
  const resume = await resumeFn({ cascadeId }, { conversationsDir: opts.conversationsDir, lsAddress });

  if (resume?.active === true) return { ok: true, cascadeId, status: 'running', reason: resume.reason || 'active' };
  if (resume?.interrupted === true) return { ok: true, cascadeId, status: 'attention', reason: resume.reason || 'interrupted' };

  let transcriptFile = typeof opts.transcriptPath === 'string' ? opts.transcriptPath : '';
  if (!transcriptFile) {
    try { transcriptFile = historySource(cascadeId, opts.brainDir || ANTIGRAVITY_BRAIN_DIR)?.file || ''; } catch {}
  }
  if (!transcriptFile) return { ok: true, cascadeId, status: 'pending', reason: 'no_response_yet' };

  const entries = readTranscriptTailSync(transcriptFile, { maxBytes: 256 * 1024, maxLines: 120, completeLinesOnly: true });
  let lastText = '';
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const row = entries[i];
    if (!row || typeof row !== 'object') continue;
    if (row.type === 'ERROR_MESSAGE' || row.type === 'ASK_QUESTION') {
      return { ok: true, cascadeId, status: 'attention', reason: String(row.type).toLowerCase() };
    }
    if (row.type === 'USER_INPUT') {
      return { ok: true, cascadeId, status: 'pending', reason: 'awaiting_reply' };
    }
    const text = extractAssistantResponseText(row);
    if (text) { lastText = text; break; }
  }
  if (!lastText) return { ok: true, cascadeId, status: 'pending', reason: 'no_response_yet' };

  const trimmed = lastText.trim();
  const firstLine = trimmed.split(/\r?\n/, 1)[0]?.trim() || '';
  const isClean = firstLine.includes(MAINT_CLEAN_MARKER)
    && !firstLine.startsWith('⚠️') && !firstLine.startsWith('⚠') && !firstLine.startsWith('❌');
  return isClean
    ? { ok: true, cascadeId, status: 'clean', reason: 'marker_clean' }
    : { ok: true, cascadeId, status: 'attention', reason: 'needs_review' };
}
