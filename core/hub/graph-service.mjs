/**
 * Private-Cloud Hub read-only SpannerCG graph service.
 * Manages local repo registrations (`graph-repos.json`), serial local indexing,
 * and shell-free bounded `spannercg explore|impact` queries without leaking server paths.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { readJsonSafe, writeJsonAtomic } from '../shared/fs-atomic.mjs';
import { normalizeProjectId } from '../shared/hub-protocol.mjs';
import { redactSensitiveText } from '../shared/redact.mjs';
import { sanitizeInline } from '../shared/sanitize.mjs';

const MAX_GRAPH_OUTPUT_BYTES = 48 * 1024;
const GRAPH_QUERY_TIMEOUT_MS = 15_000;
const GRAPH_SYNC_TIMEOUT_MS = 120_000;
const EXEC_MAX_BUFFER = 1024 * 1024;

function truncateUtf8(text, maxBytes = MAX_GRAPH_OUTPUT_BYTES) {
  const raw = String(text ?? '');
  const buf = Buffer.from(raw, 'utf8');
  if (buf.length <= maxBytes) return { text: raw, truncated: false };
  let sliced = buf.subarray(0, maxBytes).toString('utf8');
  while (sliced.endsWith('\uFFFD')) sliced = sliced.slice(0, -1);
  return { text: sliced, truncated: true };
}

function escapeRegExp(text) {
  return String(text || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripServerRepoPath(text, repoPath) {
  let out = String(text ?? '');
  if (!out || !repoPath) return out;
  const variants = new Set([
    repoPath,
    repoPath.replace(/\\/g, '/'),
    repoPath.replace(/\//g, '\\'),
  ]);
  if (repoPath.startsWith('/private/var/') || repoPath.startsWith('/private/tmp/')) {
    variants.add(repoPath.slice('/private'.length));
  }
  if (/^[A-Za-z]:[\\/]/.test(repoPath)) {
    const flipped = (repoPath[0] === repoPath[0].toLowerCase() ? repoPath[0].toUpperCase() : repoPath[0].toLowerCase()) + repoPath.slice(1);
    variants.add(flipped);
    variants.add(flipped.replace(/\\/g, '/'));
    variants.add(flipped.replace(/\//g, '\\'));
  }
  const ordered = [...variants].filter(Boolean).sort((a, b) => b.length - a.length);
  for (const base of ordered) {
    out = out.replaceAll(`${base}/`, '').replaceAll(`${base}\\`, '').replaceAll(base, '<repo>');
  }
  return out;
}

function sanitizeGraphText(text, repoPath, maxLen = 500) {
  return sanitizeInline(redactSensitiveText(stripServerRepoPath(text, repoPath)), maxLen);
}

function commitsMatch(a, b) {
  const x = String(a || '').trim().toLowerCase();
  const y = String(b || '').trim().toLowerCase();
  if (!x || !y) return false;
  return x === y || x.startsWith(y) || y.startsWith(x);
}

function findDirtyOverlap(outputText, localDirtyFiles) {
  if (!outputText || !Array.isArray(localDirtyFiles) || localDirtyFiles.length === 0) return [];
  const normalizedOut = String(outputText).replace(/\\/g, '/');
  const overlap = [];
  const seen = new Set();

  for (const rawFile of localDirtyFiles) {
    const clean = String(rawFile || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!clean || seen.has(clean)) continue;
    const matcher = new RegExp(`(?:^|[^A-Za-z0-9_./-])${escapeRegExp(clean)}(?:$|[^A-Za-z0-9_.-])`);
    if (matcher.test(normalizedOut)) {
      seen.add(clean);
      overlap.push(clean);
    }
  }
  return overlap;
}

export function resolveWin32SpannercgScript({ env = process.env, existsSync = fs.existsSync } = {}) {
  const candidates = [];
  const pathVal = String(env?.PATH || env?.Path || '');
  for (const rawDir of pathVal.split(';')) {
    const dir = rawDir.trim().replace(/^"|"$/g, '');
    if (dir) candidates.push(path.win32.join(dir, 'node_modules', '@google-cloud', 'spannercg', 'dist', 'bin', 'codegraph.js'));
  }
  if (env?.APPDATA) {
    candidates.push(path.win32.join(String(env.APPDATA).trim(), 'npm', 'node_modules', '@google-cloud', 'spannercg', 'dist', 'bin', 'codegraph.js'));
  }
  const seen = new Set();
  for (const candidate of candidates) {
    const key = candidate.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      if (existsSync(candidate)) return candidate;
    } catch {}
  }
  return '';
}

function defaultRunner(cmd, args, opts = {}) {
  const timeout = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : GRAPH_QUERY_TIMEOUT_MS;
  const maxBuffer = Number.isFinite(opts.maxBuffer) ? opts.maxBuffer : EXEC_MAX_BUFFER;
  let execCmd = cmd;
  let execArgs = args;
  if (process.platform === 'win32' && cmd === 'spannercg') {
    const script = resolveWin32SpannercgScript();
    if (script) {
      execCmd = process.execPath;
      execArgs = [script, ...args];
    }
  }
  return new Promise((resolve) => {
    execFile(
      execCmd,
      execArgs,
      {
        cwd: opts.cwd,
        shell: false,
        timeout,
        maxBuffer,
        encoding: 'utf8',
        windowsHide: true,
      },
      (err, stdout = '', stderr = '') => {
        if (!err) {
          resolve({ ok: true, code: 0, stdout: String(stdout), stderr: String(stderr) });
          return;
        }
        resolve({
          ok: false,
          code: err.code ?? 1,
          timedOut: Boolean(err.killed && err.signal),
          stdout: String(stdout),
          stderr: String(stderr || err.message || ''),
          error: String(err.message || 'exec_failed'),
        });
      }
    );
  });
}

async function invokeRunner(runnerFn, cmd, args, opts) {
  try {
    const res = await runnerFn(cmd, args, opts);
    if (typeof res === 'string') {
      return { ok: true, code: 0, stdout: res, stderr: '', error: '' };
    }
    if (!res || typeof res !== 'object') {
      return { ok: false, code: 1, stdout: '', stderr: '', error: 'invalid_runner_result' };
    }
    const exitCode = res.code ?? res.exitCode;
    const ok = res.ok !== undefined ? Boolean(res.ok) : (exitCode === undefined || exitCode === 0);
    const stdout = typeof res.stdout === 'string' ? res.stdout : '';
    const stderr = typeof res.stderr === 'string' ? res.stderr : '';
    const error = res.error ? String(res.error) : (!ok ? (stderr.trim() || `exit_${exitCode ?? 1}`) : '');
    return { ok, code: exitCode ?? (ok ? 0 : 1), stdout, stderr, error };
  } catch (err) {
    return {
      ok: false,
      code: err?.code ?? 1,
      stdout: '',
      stderr: String(err?.stderr || ''),
      error: String(err?.message || 'runner_threw'),
    };
  }
}

export function createHubGraphService({ dataDir, runner, nowFn = () => Date.now() } = {}) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new Error('invalid_data_dir');
  }

  const registryPath = path.join(dataDir, 'graph-repos.json');
  const now = typeof nowFn === 'function' ? nowFn : () => Date.now();
  const baseRunner = typeof runner === 'function' ? runner : null;
  const syncingRepos = new Set();

  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  function loadRegistry() {
    const raw = readJsonSafe(registryPath, null);
    if (!raw || typeof raw !== 'object' || !raw.repos || typeof raw.repos !== 'object') {
      return { version: 1, repos: {} };
    }
    return { version: 1, repos: { ...raw.repos } };
  }

  function saveRegistry(reg) {
    writeJsonAtomic(registryPath, reg, { mode: 0o600, dirMode: 0o700, enforceMode: true });
  }

  function hasLocalIndex(repoPath) {
    if (!repoPath) return false;
    try {
      return fs.existsSync(path.join(repoPath, '.spannercg', 'spannercg.db'));
    } catch {
      return false;
    }
  }

  function toPublicRepo(entry) {
    const hasIndex = hasLocalIndex(entry.repoPath);
    const status = syncingRepos.has(entry.repoId)
      ? 'syncing'
      : (entry.status || (hasIndex ? 'ready' : 'pending'));
    return {
      repoId: entry.repoId,
      branch: entry.branch || 'main',
      indexedCommit: entry.indexedCommit || '',
      syncedAt: entry.syncedAt ?? null,
      status,
      hasIndex,
      lastError: entry.lastError || '',
    };
  }

  function registerRepo({ repoId: rawRepoId, repoPath: rawRepoPath, branch = 'main' } = {}) {
    const repoId = normalizeProjectId(rawRepoId);
    if (!repoId) return { ok: false, error: 'invalid_repo_id' };
    if (typeof rawRepoPath !== 'string' || !rawRepoPath.trim()) {
      return { ok: false, error: 'invalid_repo_path' };
    }

    let realRepoPath;
    try {
      realRepoPath = fs.realpathSync.native(rawRepoPath.trim());
      if (!fs.statSync(realRepoPath).isDirectory()) {
        return { ok: false, error: 'repo_path_not_directory' };
      }
    } catch {
      return { ok: false, error: 'repo_path_not_found' };
    }

    const cleanBranch = sanitizeInline(branch || 'main', 128) || 'main';
    const reg = loadRegistry();
    const prev = reg.repos[repoId];
    const samePath = prev && prev.repoPath === realRepoPath;
    const entry = {
      repoId,
      repoPath: realRepoPath,
      branch: cleanBranch,
      indexedCommit: samePath ? (prev.indexedCommit || '') : '',
      syncedAt: samePath ? (prev.syncedAt ?? null) : null,
      status: samePath ? (prev.status || (hasLocalIndex(realRepoPath) ? 'ready' : 'pending')) : (hasLocalIndex(realRepoPath) ? 'ready' : 'pending'),
      lastError: '',
    };
    reg.repos[repoId] = entry;
    saveRegistry(reg);
    return { ok: true, repo: toPublicRepo(entry) };
  }

  function listRepos() {
    const reg = loadRegistry();
    return Object.values(reg.repos)
      .filter((entry) => entry && typeof entry === 'object' && entry.repoId)
      .sort((a, b) => a.repoId.localeCompare(b.repoId))
      .map(toPublicRepo);
  }

  async function syncRepoLocal(rawRepoId, opts = {}) {
    const repoId = normalizeProjectId(rawRepoId);
    if (!repoId) return { ok: false, statusCode: 400, error: 'invalid_repo_id' };

    const reg = loadRegistry();
    const entry = reg.repos[repoId];
    if (!entry) return { ok: false, statusCode: 404, error: 'repo_not_registered' };
    if (syncingRepos.has(repoId)) {
      return { ok: false, statusCode: 409, error: 'repo_syncing', repo: toPublicRepo(entry) };
    }

    const activeRunner = typeof opts.runner === 'function' ? opts.runner : (baseRunner || defaultRunner);
    const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : GRAPH_SYNC_TIMEOUT_MS;
    syncingRepos.add(repoId);

    try {
      const headRes = await invokeRunner(
        activeRunner,
        'git',
        ['-C', entry.repoPath, 'rev-parse', 'HEAD'],
        { cwd: entry.repoPath, timeoutMs: GRAPH_QUERY_TIMEOUT_MS }
      );
      const headCommit = headRes.stdout.trim().toLowerCase();
      if (!headRes.ok || !/^[0-9a-f]{7,40}$/.test(headCommit)) {
        const lastError = sanitizeGraphText(headRes.error || headRes.stderr || 'git_rev_parse_failed', entry.repoPath);
        const latestReg = loadRegistry();
        const latestEntry = latestReg.repos[repoId] || entry;
        latestEntry.status = 'error';
        latestEntry.lastError = lastError;
        latestReg.repos[repoId] = latestEntry;
        saveRegistry(latestReg);
        syncingRepos.delete(repoId);
        return { ok: false, error: 'git_head_failed', lastError, repo: toPublicRepo(latestEntry) };
      }

      const idxRes = await invokeRunner(
        activeRunner,
        'spannercg',
        ['index', entry.repoPath],
        { cwd: entry.repoPath, timeoutMs }
      );
      if (!idxRes.ok) {
        const lastError = sanitizeGraphText(idxRes.error || idxRes.stderr || 'spannercg_index_failed', entry.repoPath);
        const latestReg = loadRegistry();
        const latestEntry = latestReg.repos[repoId] || entry;
        latestEntry.status = 'error';
        latestEntry.lastError = lastError;
        latestReg.repos[repoId] = latestEntry;
        saveRegistry(latestReg);
        syncingRepos.delete(repoId);
        return { ok: false, error: 'spannercg_index_failed', lastError, repo: toPublicRepo(latestEntry) };
      }

      const latestReg = loadRegistry();
      const latestEntry = latestReg.repos[repoId] || entry;
      latestEntry.indexedCommit = headCommit;
      latestEntry.syncedAt = now();
      latestEntry.status = 'ready';
      latestEntry.lastError = '';
      latestReg.repos[repoId] = latestEntry;
      saveRegistry(latestReg);
      syncingRepos.delete(repoId);
      return { ok: true, repo: toPublicRepo(latestEntry) };
    } finally {
      syncingRepos.delete(repoId);
    }
  }

  async function queryGraph(validatedParams, opts = {}) {
    const {
      repoId,
      mode = 'explore',
      query = '',
      symbol = '',
      maxFiles = 6,
      localHeadCommit = '',
      localDirtyFiles = [],
    } = validatedParams;

    const reg = loadRegistry();
    const entry = reg.repos[repoId];
    if (!entry) return { ok: false, statusCode: 404, error: 'repo_not_registered' };
    if (syncingRepos.has(repoId)) {
      return {
        ok: false,
        statusCode: 503,
        error: 'repo_syncing',
        repoId,
        indexedCommit: entry.indexedCommit || '',
      };
    }

    const customRunner = typeof opts.runner === 'function' ? opts.runner : baseRunner;
    if (!customRunner && !hasLocalIndex(entry.repoPath)) {
      return { ok: false, statusCode: 503, error: 'repo_not_indexed', repoId };
    }

    const args = mode === 'impact'
      ? ['impact', '-p', entry.repoPath, symbol]
      : ['explore', '--no-daemon', '-p', entry.repoPath, '--max-files', String(maxFiles), query];

    const activeRunner = customRunner || defaultRunner;
    const res = await invokeRunner(activeRunner, 'spannercg', args, {
      cwd: entry.repoPath,
      timeoutMs: Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : GRAPH_QUERY_TIMEOUT_MS,
      maxBuffer: EXEC_MAX_BUFFER,
    });

    if (!res.ok) {
      return {
        ok: false,
        statusCode: 502,
        error: 'graph_query_failed',
        detail: sanitizeGraphText(res.error || res.stderr || 'spannercg_failed', entry.repoPath),
      };
    }

    const cleanStdout = stripServerRepoPath(res.stdout, entry.repoPath);
    const { text: output, truncated } = truncateUtf8(cleanStdout, MAX_GRAPH_OUTPUT_BYTES);
    const dirtyOverlap = findDirtyOverlap(output, localDirtyFiles);
    const indexedCommit = entry.indexedCommit || '';
    const hasBaseline = Boolean(indexedCommit && localHeadCommit);

    let versionStatus = 'unknown';
    let warning = '';

    if (!hasBaseline) {
      versionStatus = 'unknown';
      warning = dirtyOverlap.length
        ? `远端索引版本或本地基线提交未知，且本地未提交修改命中图谱结果文件（${dirtyOverlap.slice(0, 5).join(', ')}），结果仅供参考。`
        : '远端索引版本或本地基线提交未知，无法校验提交一致性，图谱结果仅供参考。';
    } else if (!commitsMatch(indexedCommit, localHeadCommit)) {
      versionStatus = 'commit_drift';
      warning = dirtyOverlap.length
        ? `远端代码图谱索引提交与本地 HEAD 不一致（commit drift），且命中本地未提交修改文件（${dirtyOverlap.slice(0, 5).join(', ')}），图谱结果可能过时。`
        : '远端代码图谱索引提交与本地 HEAD 不一致（commit drift），图谱结果可能未反映最新提交。';
    } else if (dirtyOverlap.length > 0) {
      versionStatus = 'local_dirty';
      warning = `本地存在与本次图谱结果重叠的未提交改动（${dirtyOverlap.slice(0, 5).join(', ')}），相关调用链可能已变化。`;
    } else {
      versionStatus = 'exact';
    }

    return {
      ok: true,
      repoId,
      mode,
      indexedCommit,
      localHeadCommit: localHeadCommit || '',
      syncedAt: entry.syncedAt ?? null,
      versionStatus,
      dirtyOverlap,
      warning,
      truncated,
      output,
    };
  }

  return {
    registerRepo,
    listRepos,
    syncRepoLocal,
    queryGraph,
  };
}
