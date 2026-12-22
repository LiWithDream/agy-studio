/**
 * Git Diff Inspection, Landing Command Detection (`git merge` / `git push` / `npm run deploy`),
 * and Worktree Root Attribution Helpers for `maga-opus-gate`.
 * Zero third-party dependencies (Node >= 22 built-ins only).
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ENV_ASSIGNMENT_RE as ENV_ASSIGN_RE, findGitRootsNoSpawn, findMatchingProjectEntry, normalizePolicyKey,
  parseGitArguments, readJsonSafe, resolveCdTarget, resolveDirectoryChange, resolveProjectGates, sha1Short as hashShort,
  shellHereInputs, skipOptions, splitShellSegmentsWithOffsets, tokenizeSegment, tokenizeSimpleShell,
} from './core.gen.mjs';

export { readJsonSafe };

const SAFE_CID_RE = /^[A-Za-z0-9_-]{4,128}$/;

export function getSafeCid(raw) {
  const cid = typeof raw === 'string' ? raw.trim() : '';
  return SAFE_CID_RE.test(cid) ? path.basename(cid) : '';
}

// Ignore partial or malformed JSONL entries without discarding the remaining rows.
export function* jsonRows(lines) {
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line.trim());
      if (row && typeof row === 'object') yield row;
    } catch {}
  }
}

export function sha1Short(text) { return hashShort(text || '', 16); }

export const HIGH_RISK_PATH_RE =
  /(?:^|[\\/])(?:auth|security|migration|schema|daemon|build|cli)\.(?:m?js|ts|sql)$|package\.json$|package-lock\.json$|pnpm-lock\.yaml$|yarn\.lock$|hooks\.json$/i;
const GIT_DEADLINE_MS = 3000;
const realpathNative = fs.realpathSync.native || fs.realpathSync;

export function normFsPathKey(p) {
  const s = String(p || '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

export function realpathSafe(p) {
  if (!p) return '';
  try { return realpathNative(p); } catch { return path.resolve(p); }
}

export function resolveAbsPath(rawPath, cwd = '') {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  const candidate = path.isAbsolute(s) ? path.normalize(s) : path.resolve(cwd || process.cwd(), s);
  try {
    if (fs.existsSync(candidate)) return realpathNative(candidate);
  } catch {}
  let cur = path.dirname(candidate);
  const tail = [path.basename(candidate)];
  while (cur) {
    try {
      if (fs.existsSync(cur)) return path.join(realpathNative(cur), ...tail);
    } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  return candidate;
}

export function findGitRootSync(startPath) {
  if (!startPath) return '';
  let cur = path.resolve(startPath);
  try {
    if (fs.existsSync(cur) && fs.statSync(cur).isFile()) cur = path.dirname(cur);
    else if (!fs.existsSync(cur)) cur = path.dirname(cur);
  } catch {
    cur = path.dirname(cur);
  }
  for (let i = 0; i < 24 && cur; i++) {
    try {
      if (fs.existsSync(path.join(cur, '.git'))) return realpathSafe(cur);
    } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return '';
}

function configStrings(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string').map((item) => item.trim()).filter(Boolean) : [];
}

/** Repo-relative paths/globs and deployment command prefixes. */
export function loadReviewGateConfig(cwd) {
  const root = typeof cwd === 'string' ? findGitRootSync(cwd) : '';
  const config = root ? readJsonSafe(path.join(root, '.agents', 'review-gate.json'), null) : null;
  return {
    highRiskPaths: configStrings(config?.highRiskPaths).map((p) => p.replace(/\\/g, '/').replace(/^\.\//, '')),
    deployCommands: configStrings(config?.deployCommands),
  };
}

export function isHighRiskPath(relPath, config) {
  if (HIGH_RISK_PATH_RE.test(relPath)) return true;
  const normalized = relPath.replace(/\\/g, '/');
  return config?.highRiskPaths.some((pattern) => normalized === pattern || path.posix.matchesGlob?.(normalized, pattern)) || false;
}

function parsePorcelainZ(bufText) {
  const rels = [], parts = String(bufText || '').split('\0');
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i];
    if (!rec || rec.length < 4) continue;
    const status = rec.slice(0, 2), rel = rec.slice(3);
    if (rel) rels.push(rel);
    if ((status[0] === 'R' || status[0] === 'C') && i + 1 < parts.length) i += 1;
  }
  return rels;
}

function parseNumstatLines(text) {
  const byRel = new Map();
  let total = 0;
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line) continue;
    const cols = line.split('\t');
    if (cols.length < 3) continue;
    const a = parseInt(cols[0], 10), d = parseInt(cols[1], 10);
    const sum = (Number.isFinite(a) ? a : 0) + (Number.isFinite(d) ? d : 0);
    total += sum;
    const rel = cols.slice(2).join('\t').trim();
    if (rel) byRel.set(rel, (byRel.get(rel) || 0) + sum);
  }
  return { byRel, total };
}

const GIT_MERGE_VALUE_FLAGS = new Set([
  '-m', '--message', '-F', '--file', '-s', '--strategy', '-X', '--strategy-option', '--into-name',
  '--cleanup',
]);

function stripHeredocBodies(cmd) {
  const src = String(cmd || '');
  if (!src.includes('<<')) return src;
  const lines = src.split(/\r?\n/), out = [], pendingDelims = [];

  for (const line of lines) {
    if (pendingDelims.length > 0) {
      const cur = pendingDelims[0], check = cur.stripTabs ? line.replace(/^\t+/, '') : line;
      if (check === cur.delim) pendingDelims.shift();
      continue;
    }
    out.push(line);
    for (const input of shellHereInputs(line, 'landing')) pendingDelims.push(input);
  }
  return out.join('\n');
}

function tokenizeLandingSegment(segText, platform = process.platform) {
  let tokens = platform === 'win32'
    ? tokenizeSimpleShell(segText, platform)
    : tokenizeSegment(segText, null, platform, false);
  let idx = 0;
  while (idx < tokens.length && ENV_ASSIGN_RE.test(tokens[idx])) idx += 1;
  while (idx < tokens.length && (tokens[idx] === 'env' || tokens[idx] === 'command' || tokens[idx] === 'exec')) {
    idx += 1;
    while (idx < tokens.length && (ENV_ASSIGN_RE.test(tokens[idx]) || tokens[idx] === '-u')) {
      if (tokens[idx] === '-u') idx += 1;
      idx += 1;
    }
  }
  return tokens.slice(idx);
}

function normalizeCmdBase(rawToken, isWin) {
  const rawBase = isWin ? path.win32.basename(rawToken) : path.basename(rawToken);
  return isWin ? rawBase.replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase() : rawBase;
}

/**
 * Inspect a shell command string for high-impact landing operations (`git merge`, `git push`, `npm run deploy`).
 */
export function detectLandingAction(commandLine, fallbackCwd = '', platform = process.platform, repoPolicy) {
  const raw = String(commandLine || '');
  if (!raw.trim()) return null;
  const isWin = platform === 'win32';
  let curDir =
    isWin && /^[A-Za-z]:[\\/]/.test(String(fallbackCwd || ''))
      ? path.win32.normalize(fallbackCwd)
      : fallbackCwd ? resolveAbsPath(fallbackCwd) || fallbackCwd : '';
  const segs = splitShellSegmentsWithOffsets(stripHeredocBodies(raw), platform, 'landing');
  const startDir = curDir, initialPolicy = repoPolicy || loadReviewGateConfig(startDir);

  for (const seg of segs) {
    const tokens = tokenizeLandingSegment(seg.text, platform);
    if (tokens.length === 0) continue;

    const cmdBase = normalizeCmdBase(tokens[0], isWin);
    const change = resolveDirectoryChange([cmdBase, ...tokens.slice(1)], curDir, curDir, { platform, landing: true });
    if (change) { curDir = change.nextDir; continue; }

    const policy = curDir === startDir ? initialPolicy : loadReviewGateConfig(curDir);
    const configured = policy.deployCommands.find((command) => {
      const prefix = tokenizeSimpleShell(command, platform);
      return prefix.length > 0 && prefix.every((token, index) => token === tokens[index]);
    });
    if (configured) return { action: 'deploy', repoDir: curDir, sourceRef: '', label: configured };

    if (cmdBase === 'git') {
      const { targetDir: repoDir, subcommand, subArgs } = parseGitArguments(tokens, curDir, platform, { landing: true });
      const subNorm = isWin ? subcommand.toLowerCase() : subcommand;
      if (subNorm === 'merge') {
        if (subArgs.includes('--abort') || subArgs.includes('--quit')) continue;
        const ref = subArgs[skipOptions(subArgs, 0, GIT_MERGE_VALUE_FLAGS)] || '';
        const sourceRef = ref.startsWith('-') ? '' : ref;
        return { action: 'merge', repoDir, sourceRef, label: 'git merge' };
      }
      if (subNorm === 'push') {
        if (subArgs.includes('--dry-run') || subArgs.includes('-n')) continue;
        return { action: 'push', repoDir, sourceRef: '', label: 'git push' };
      }
      continue;
    }

    if (cmdBase === 'npm' || cmdBase === 'pnpm' || cmdBase === 'yarn' || cmdBase === 'bun') {
      let deployDir = curDir;
      const pos = [];
      for (let i = 1; i < tokens.length; i++) {
        const tok = tokens[i];
        if ((tok === '--prefix' || tok === '-C' || tok === '--cwd') && i + 1 < tokens.length) {
          deployDir = resolveCdTarget(curDir, tokens[++i], platform);
          continue;
        }
        if (tok.startsWith('--prefix=')) {
          deployDir = resolveCdTarget(curDir, tok.slice('--prefix='.length), platform);
          continue;
        }
        if (tok === '--') break;
        if (tok.startsWith('-')) continue;
        pos.push(tok);
      }
      const p0 = isWin ? (pos[0] || '').toLowerCase() : pos[0];
      const p1 = isWin ? (pos[1] || '').toLowerCase() : pos[1];
      if ((p0 === 'run' && p1 === 'deploy') || p0 === 'deploy') {
        const label =
          cmdBase === 'npm' && p0 === 'run'
            ? 'npm run deploy'
            : `${cmdBase} ${p0 === 'run' ? 'run deploy' : 'deploy'}`;
        return { action: 'deploy', repoDir: deployDir, sourceRef: '', label };
      }
    }
  }
  return null;
}

export function getGitCommonDirNoSpawn(dir) {
  const root = findGitRootSync(dir);
  if (!root) return '';
  const dotGit = path.join(root, '.git');
  try {
    const st = fs.lstatSync(dotGit);
    if (st.isDirectory()) return realpathSafe(dotGit);
    if (st.isFile()) {
      const content = fs.readFileSync(dotGit, 'utf8'), m = content.match(/^gitdir:\s*(.+)$/m);
      if (m && m[1]) {
        const gitdir = path.resolve(root, m[1].trim());
        const commondirFile = path.join(gitdir, 'commondir');
        try {
          if (fs.existsSync(commondirFile)) {
            const relCommon = fs.readFileSync(commondirFile, 'utf8').trim();
            if (relCommon) return realpathSafe(path.resolve(gitdir, relCommon));
          }
        } catch {}
        const wtMatch = gitdir.match(/^(.*[/\\]\.git)[/\\]worktrees[/\\][^/\\]+[/\\]?$/);
        if (wtMatch) return realpathSafe(wtMatch[1]);
        return realpathSafe(gitdir);
      }
    }
  } catch {}
  return '';
}

export function resolveEffectiveGitRoot(touchedAbsFiles, fallbackCwd = '') {
  if (Array.isArray(touchedAbsFiles)) {
    for (let i = touchedAbsFiles.length - 1; i >= 0; i--) {
      const p = touchedAbsFiles[i];
      if (!p) continue;
      const root = findGitRootSync(p);
      if (root) return root;
    }
  }
  return findGitRootSync(fallbackCwd || '');
}

export function resolveLandingGitRoot(touchedAbsFiles, landingRepoDir, fallbackCwd = '') {
  const landingRoot = findGitRootSync(landingRepoDir || fallbackCwd || '');
  if (landingRoot) {
    const landingCommon = normFsPathKey(getGitCommonDirNoSpawn(landingRoot));
    if (landingCommon && Array.isArray(touchedAbsFiles)) {
      for (let i = touchedAbsFiles.length - 1; i >= 0; i--) {
        const p = touchedAbsFiles[i];
        if (!p) continue;
        const root = findGitRootSync(p);
        if (root && normFsPathKey(getGitCommonDirNoSpawn(root)) === landingCommon) return root;
      }
    }
    return landingRoot;
  }
  return resolveEffectiveGitRoot(touchedAbsFiles, fallbackCwd);
}

export function inspectGitSummary(
  gitRoot,
  { includeBranchDiff = false, mergeRepoDir = '', mergeSourceRef = '', includeUpstreamOnMain = false } = {}
) {
  if (!gitRoot || !fs.existsSync(gitRoot)) {
    return {
      gitRoot: '', changedAbsFiles: [], changedRelByAbs: {}, perFileLines: {}, changedFiles: 0, changedLines: 0,
      gitHighRisk: [], diffHash: sha1Short(''),
    };
  }
  const repoPolicy = loadReviewGateConfig(gitRoot), deadline = Date.now() + GIT_DEADLINE_MS;
  const gitEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  const execGitIn = (dir, args) => {
    const rem = deadline - Date.now();
    if (rem < 150 || !dir || !fs.existsSync(dir)) return null;
    try {
      return execFileSync('git', ['-C', dir, ...args], {
        encoding: 'utf8', timeout: Math.min(1500, rem), maxBuffer: 256 * 1024, windowsHide: true, env: gitEnv,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      return null;
    }
  };
  const execGit = (args) => execGitIn(gitRoot, args);

  const statusZ = execGit(['status', '--porcelain', '-z']);
  if (statusZ === null) {
    return {
      gitRoot, changedAbsFiles: [], changedRelByAbs: {}, perFileLines: {}, changedFiles: 0, changedLines: 0,
      gitHighRisk: [], diffHash: sha1Short('git-timeout'),
    };
  }

  let numstat = execGit(['diff', 'HEAD', '--numstat']);
  if (numstat === null) numstat = execGit(['diff', '--cached', '--numstat']) || '';

  const relList = parsePorcelainZ(statusZ);
  let branchNumstat = '', branchMeta = '';
  if (includeBranchDiff) {
    const safeRef =
      typeof mergeSourceRef === 'string' && mergeSourceRef && !/^-/.test(mergeSourceRef) &&
      !/[\u0000-\u001F\s]/.test(mergeSourceRef)
        ? mergeSourceRef
        : '';
    if (safeRef) {
      const targetRepo = mergeRepoDir && fs.existsSync(mergeRepoDir) ? mergeRepoDir : gitRoot;
      const headSha = (execGitIn(targetRepo, ['rev-parse', '--verify', '--quiet', 'HEAD']) || '').trim();
      const srcSha = (execGitIn(targetRepo, ['rev-parse', '--verify', '--quiet', safeRef]) || '').trim();
      const wtHeadSha = (execGit(['rev-parse', '--verify', '--quiet', 'HEAD']) || '').trim();
      let handledUnified = false;
      if (statusZ && wtHeadSha && srcSha && wtHeadSha === srcSha && headSha) {
        const mb = (execGit(['merge-base', headSha, 'HEAD']) || '').trim();
        const unified = mb ? execGit(['diff', '--numstat', mb, '--']) : null;
        if (unified !== null) {
          numstat = unified;
          branchMeta = `${mb}..wt(${srcSha})`;
          handledUnified = true;
        }
      }
      if (!handledUnified) {
        if (headSha && srcSha) {
          branchNumstat = execGitIn(targetRepo, ['diff', '--numstat', `${headSha}...${srcSha}`, '--']) || '';
          branchMeta = `${headSha}..${srcSha}`;
        } else if (srcSha) {
          branchNumstat = execGitIn(targetRepo, ['diff', '--numstat', `HEAD...${safeRef}`, '--']) || '';
          branchMeta = safeRef;
        }
      }
    } else {
      const curBranch = (execGit(['rev-parse', '--abbrev-ref', 'HEAD']) || '').trim();
      const headSha = (execGit(['rev-parse', '--verify', '--quiet', 'HEAD']) || '').trim();
      let baseRef = '';
      if (curBranch && curBranch !== 'main' && curBranch !== 'master') {
        for (const cand of ['main', 'master', '@{upstream}']) {
          const sha = (execGit(['rev-parse', '--verify', '--quiet', cand]) || '').trim();
          if (sha && (!headSha || sha !== headSha)) { baseRef = cand; break; }
        }
      } else if ((curBranch === 'main' || curBranch === 'master') && includeUpstreamOnMain) {
        const upSha = (execGit(['rev-parse', '--verify', '--quiet', '@{upstream}']) || '').trim();
        if (upSha && (!headSha || upSha !== headSha)) baseRef = '@{upstream}';
      }
      if (baseRef) {
        const mb = (execGit(['merge-base', baseRef, 'HEAD']) || '').trim();
        const unified = mb ? execGit(['diff', '--numstat', mb, '--']) : null;
        if (unified !== null) {
          numstat = unified;
          branchMeta = `${baseRef}@${mb}..wt`;
        } else {
          branchNumstat = execGit(['diff', '--numstat', `${baseRef}...HEAD`, '--']) || '';
          branchMeta = `${baseRef}..${headSha}`;
        }
      }
    }
  }

  const { byRel } = parseNumstatLines(numstat);
  const { byRel: branchByRel } = parseNumstatLines(branchNumstat);

  const changedAbsFiles = [], changedRelByAbs = {}, perFileLines = {};
  const gitHighRisk = [], seenAbs = new Set();

  for (const rel of relList) {
    const abs = realpathSafe(path.join(gitRoot, rel));
    if (!seenAbs.has(abs)) {
      seenAbs.add(abs);
      changedAbsFiles.push(abs);
    }
    const cleanRel = rel.split(path.sep).join('/');
    changedRelByAbs[abs] = cleanRel;
    if (byRel.has(rel)) perFileLines[abs] = byRel.get(rel);
    if (isHighRiskPath(cleanRel, repoPolicy) && !gitHighRisk.includes(cleanRel)) gitHighRisk.push(cleanRel);
  }
  for (const [rel, lines] of byRel.entries()) {
    const abs = realpathSafe(path.join(gitRoot, rel));
    perFileLines[abs] = Math.max(perFileLines[abs] || 0, lines);
    const cleanRel = rel.split(path.sep).join('/');
    if (!seenAbs.has(abs)) {
      seenAbs.add(abs);
      changedAbsFiles.push(abs);
      changedRelByAbs[abs] = cleanRel;
    }
    if (isHighRiskPath(cleanRel, repoPolicy) && !gitHighRisk.includes(cleanRel)) gitHighRisk.push(cleanRel);
  }
  for (const [rel, lines] of branchByRel.entries()) {
    const abs = realpathSafe(path.join(gitRoot, rel));
    perFileLines[abs] = Math.max(perFileLines[abs] || 0, lines);
    const cleanRel = rel.split(path.sep).join('/');
    if (!seenAbs.has(abs)) {
      seenAbs.add(abs);
      changedAbsFiles.push(abs);
      changedRelByAbs[abs] = cleanRel;
    }
    if (isHighRiskPath(cleanRel, repoPolicy) && !gitHighRisk.includes(cleanRel)) gitHighRisk.push(cleanRel);
  }

  let total = 0;
  for (const lines of Object.values(perFileLines)) total += Number(lines || 0);

  return {
    gitRoot, changedAbsFiles, changedRelByAbs, perFileLines, changedFiles: changedAbsFiles.length,
    changedLines: total, gitHighRisk,
    diffHash: sha1Short(
      branchNumstat || branchMeta
        ? `${statusZ}\n--\n${numstat}\n--\n${branchMeta}\n${branchNumstat}`
        : `${statusZ}\n--\n${numstat}`
    ),
  };
}

const VERSION_ONLY_PKG_LINE_RE = /^[+-]\s*"version"\s*:\s*"[^"]+"\s*,?\s*$/;
const RECEIPT_GIT_TIMEOUT_MS = 3000;
const RECEIPT_GIT_MAX_BUFFER = 2 * 1024 * 1024;
const UNTRACKED_DIGEST_MAX_BYTES = 64 * 1024;
const UNTRACKED_DIGEST_MAX_FILES = 256;

function isSafeGitRef(ref) {
  return typeof ref === 'string' && Boolean(ref) && !/^-/.test(ref) && !/[\u0000-\u001F\s]/.test(ref);
}

function digestUntrackedFile(absPath) {
  try {
    const st = fs.lstatSync(absPath);
    if (st.isSymbolicLink()) return `L:${fs.readlinkSync(absPath)}`;
    if (st.isDirectory()) return 'D';
    const size = Number.isFinite(st.size) ? st.size : 0;
    const toRead = Math.min(size, UNTRACKED_DIGEST_MAX_BYTES);
    let chunk = Buffer.alloc(0);
    if (toRead > 0) {
      const fd = fs.openSync(absPath, 'r');
      try {
        const buf = Buffer.alloc(toRead);
        chunk = buf.subarray(0, fs.readSync(fd, buf, 0, toRead, 0));
      } finally {
        try { fs.closeSync(fd); } catch {}
      }
    }
    return `F:${size}:${crypto.createHash('sha1').update(chunk).digest('hex')}`;
  } catch {
    return 'U';
  }
}

/**
 * Compute deterministic HEAD SHA + 16-char sha1 worktree fingerprint matching
 * `maga-codex`'s `computeReviewRepoFingerprint` byte-for-byte so stale Codex
 * review receipts cannot approve post-review edits or commits.
 */
export function computeWorktreeRepoFingerprint(cwd) {
  const root = findGitRootSync(cwd) || (cwd && fs.existsSync(cwd) ? realpathSafe(cwd) : '');
  if (!root || !fs.existsSync(root)) return { canonical_cwd: '', head_sha: '', content_fingerprint: '' };
  const gitEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  const execGit = (args) => {
    try {
      return execFileSync('git', ['-C', root, ...args], {
        encoding: 'utf8', timeout: RECEIPT_GIT_TIMEOUT_MS, maxBuffer: RECEIPT_GIT_MAX_BUFFER,
        windowsHide: true, env: gitEnv, stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      return null;
    }
  };
  let gitRoot = '';
  const top = (execGit(['rev-parse', '--show-toplevel']) || '').trim();
  if (top) gitRoot = realpathSafe(top);
  if (!gitRoot) return { canonical_cwd: root, head_sha: '', content_fingerprint: '' };

  const headSha = (execGit(['rev-parse', 'HEAD']) || '').trim();
  const statusOut = execGit(['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (statusOut === null) return { canonical_cwd: gitRoot, head_sha: headSha, content_fingerprint: '' };

  let diffOut = execGit(['diff', ...(headSha ? ['HEAD'] : []), '--no-color']);
  if (diffOut === null) diffOut = execGit(['diff', ...(headSha ? ['HEAD'] : []), '--raw', '--no-color']) || '';

  const hash = crypto.createHash('sha1');
  hash.update('status\0');
  hash.update(statusOut);
  hash.update('\0diff\0');
  hash.update(diffOut);
  hash.update('\0untracked\0');

  const isNul = statusOut.includes('\0');
  const records = isNul ? statusOut.split('\0') : statusOut.split(/\r?\n/), untracked = [];
  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i];
    if (!rec || rec.length < 4) continue;
    if (isNul && (rec[0] === 'R' || rec[0] === 'C' || rec[1] === 'R' || rec[1] === 'C')) {
      i += 1;
      continue;
    }
    if (rec.startsWith('?? ')) {
      const rel = rec.slice(3);
      if (rel) untracked.push(rel);
    }
  }
  untracked.sort();
  for (const rel of untracked.slice(0, UNTRACKED_DIGEST_MAX_FILES)) {
    hash.update(`${rel}=${digestUntrackedFile(path.join(gitRoot, rel))}\0`);
  }
  if (untracked.length > UNTRACKED_DIGEST_MAX_FILES) hash.update(`overflow=${untracked.length}\0`);

  return { canonical_cwd: gitRoot, head_sha: headSha, content_fingerprint: hash.digest('hex').slice(0, 16) };
}

export function computeWorktreeContentFingerprint(gitRoot) {
  return computeWorktreeRepoFingerprint(gitRoot).content_fingerprint;
}

/**
 * Return true strictly when `relPath` is `package.json`, is NOT explicitly opted into
 * repo `.agents/review-gate.json` `highRiskPaths`, and its bounded git diff modifies
 * ONLY `"version": "..."` line(s). Fail-closed on empty/unreadable diffs or any other edit.
 */
export function isVersionOnlyPackageJsonDiff(gitRoot, relPath, opts = {}) {
  const normalizedRel = String(relPath || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalizedRel || path.posix.basename(normalizedRel) !== 'package.json') return false;

  const repoPolicy = opts.repoPolicy || (gitRoot ? loadReviewGateConfig(gitRoot) : null);
  const explicitlyHighRisk =
    repoPolicy?.highRiskPaths?.some(
      (pattern) => normalizedRel === pattern || path.posix.matchesGlob?.(normalizedRel, pattern)
    ) || false;
  if (explicitlyHighRisk) return false;

  let diffText = typeof opts.diffText === 'string'
    ? opts.diffText
    : typeof opts.packageJsonDiff === 'string' ? opts.packageJsonDiff : null;

  if (diffText === null) {
    if (!gitRoot || !fs.existsSync(gitRoot)) return false;
    const gitEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
    const execGitIn = (dir, args) => {
      if (!dir || !fs.existsSync(dir)) return null;
      try {
        return execFileSync('git', ['-C', dir, ...args], {
          encoding: 'utf8', timeout: 1000, maxBuffer: 64 * 1024, windowsHide: true, env: gitEnv,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
      } catch {
        return null;
      }
    };
    const execGit = (args) => execGitIn(gitRoot, args);

    if (isSafeGitRef(opts.baseRef)) {
      const mb = (execGit(['merge-base', opts.baseRef, 'HEAD']) || '').trim();
      diffText = mb
        ? execGit(['diff', '--unified=0', '--no-color', mb, '--', normalizedRel])
        : execGit(['diff', '--unified=0', '--no-color', `${opts.baseRef}...HEAD`, '--', normalizedRel]);
    } else if (opts.includeBranchDiff) {
      const safeMergeRef = isSafeGitRef(opts.mergeSourceRef) ? opts.mergeSourceRef : '';
      if (safeMergeRef) {
        const targetRepo = opts.mergeRepoDir && fs.existsSync(opts.mergeRepoDir) ? opts.mergeRepoDir : gitRoot;
        const headSha = (execGitIn(targetRepo, ['rev-parse', '--verify', '--quiet', 'HEAD']) || '').trim();
        const srcSha = (execGitIn(targetRepo, ['rev-parse', '--verify', '--quiet', safeMergeRef]) || '').trim();
        const wtHeadSha = (execGit(['rev-parse', '--verify', '--quiet', 'HEAD']) || '').trim();
        if (headSha && srcSha && wtHeadSha && wtHeadSha === srcSha) {
          const mb = (execGit(['merge-base', headSha, 'HEAD']) || '').trim();
          diffText = mb ? execGit(['diff', '--unified=0', '--no-color', mb, '--', normalizedRel]) : null;
        }
        if (diffText === null && headSha && srcSha) {
          diffText = execGitIn(targetRepo, ['diff', '--unified=0', '--no-color', `${headSha}...${srcSha}`, '--', normalizedRel]);
        }
      } else {
        const curBranch = (execGit(['rev-parse', '--abbrev-ref', 'HEAD']) || '').trim();
        const headSha = (execGit(['rev-parse', '--verify', '--quiet', 'HEAD']) || '').trim();
        let baseRef = '';
        if (curBranch && curBranch !== 'main' && curBranch !== 'master') {
          for (const cand of ['main', 'master', '@{upstream}']) {
            const sha = (execGit(['rev-parse', '--verify', '--quiet', cand]) || '').trim();
            if (sha && (!headSha || sha !== headSha)) { baseRef = cand; break; }
          }
        } else if ((curBranch === 'main' || curBranch === 'master') && opts.includeUpstreamOnMain) {
          const upSha = (execGit(['rev-parse', '--verify', '--quiet', '@{upstream}']) || '').trim();
          if (upSha && (!headSha || upSha !== headSha)) baseRef = '@{upstream}';
        }
        if (baseRef) {
          const mb = (execGit(['merge-base', baseRef, 'HEAD']) || '').trim();
          diffText = mb
            ? execGit(['diff', '--unified=0', '--no-color', mb, '--', normalizedRel])
            : execGit(['diff', '--unified=0', '--no-color', `${baseRef}...HEAD`, '--', normalizedRel]);
        }
      }
      if (diffText === null) diffText = execGit(['diff', '--unified=0', '--no-color', 'HEAD', '--', normalizedRel]);
    } else {
      diffText = execGit(['diff', '--unified=0', '--no-color', 'HEAD', '--', normalizedRel]);
    }
    if (diffText === null) diffText = execGit(['diff', '--cached', '--unified=0', '--no-color', '--', normalizedRel]);
  }

  if (typeof diffText !== 'string' || !diffText.trim()) return false;
  let changedLines = 0;
  for (const rawLine of diffText.split(/\r?\n/)) {
    if (!rawLine) continue;
    if (
      rawLine.startsWith('new file mode ') || rawLine.startsWith('deleted file mode ') ||
      rawLine.startsWith('Binary files ') ||
      rawLine.startsWith('rename from ') ||
      rawLine.startsWith('rename to ')
    ) {
      return false;
    }
    if (rawLine.startsWith('+++') || rawLine.startsWith('---') || rawLine.startsWith('@@')) continue;
    if (rawLine.startsWith('+') || rawLine.startsWith('-')) {
      changedLines += 1;
      if (!VERSION_ONLY_PKG_LINE_RE.test(rawLine)) return false;
    }
  }
  return changedLines > 0;
}

export function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function normalizeRelPath(absPath, rootDir) {
  if (!absPath || !rootDir) return '';
  const rootReal = realpathSafe(rootDir), absReal = realpathSafe(absPath);
  const rel = path.relative(rootReal, absReal);
  if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return '';
  return rel.split(path.sep).join('/');
}

export function sanitizePromptText(str, maxLen = 200) {
  return String(str || '').replace(/`/g, "'").replace(/[\r\n\t]+/g, ' ').replace(/[\u0000-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLen);
}

export function sanitizePathDisplay(str) {
  return String(str || '').replace(/\\/g, '/').replace(/[`'"\r\n\t\u0000-\u001F\u007F]/g, '')
    .replace(/[^\p{L}\p{N}_./@:+() -]/gu, '_')
    .slice(0, 220);
}

export function pruneDirFiles(dir, { maxFiles = 32, maxAgeMs = 24 * 60 * 60 * 1000, pruneNow = Date.now() } = {}) {
  try {
    if (!dir || !fs.existsSync(dir)) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true }), alive = [];
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      if (!/\.(?:json|log|md)$/i.test(ent.name)) continue;
      const full = path.join(dir, ent.name);
      try {
        const st = fs.statSync(full);
        if (pruneNow - st.mtimeMs > maxAgeMs) {
          fs.rmSync(full, { force: true });
        } else {
          alive.push({ full, mtimeMs: st.mtimeMs });
        }
      } catch {}
    }
    if (alive.length > maxFiles) {
      alive.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const item of alive.slice(0, alive.length - maxFiles)) {
        try { fs.rmSync(item.full, { force: true }); } catch {}
      }
    }
  } catch {}
}

/**
 * Structural complexity filter for `exit_plan_mode` payloads.
 * Passes trivial follow-ups while catching architectural / multi-file plans.
 */
export function isComplexPlanText(rawPlan, exitPlanCalls = 0) {
  const text = typeof rawPlan === 'string' ? rawPlan.trim() : '';
  if (!text) return false;
  if (Number(exitPlanCalls) > 0 && text.length < 600) return false;
  if (text.length > 1200) return true;
  const pathMatches = text.match(/(?:[A-Za-z]:[\\/]|[./~])?(?:[\w.-]+[\\/])+[\w.-]+\.[A-Za-z0-9]{1,8}\b/g) || [];
  const distinctPaths = new Set(pathMatches.map((p) => p.replace(/\\/g, '/').toLowerCase()));
  if (distinctPaths.size >= 3) return true;
  if (/^#{1,4}\s+\S/m.test(text) && (text.match(/^\s*(?:\d+[.)]|[-*])\s+\S/gm) || []).length >= 4) return true;
  return false;
}

export function normalizeGateMode(value) {
  return value === false || value === 'off' ? 'off' : 'on';
}

/** Resolve the project review policy against the global Opus Gate mode. */
export function resolveEffectiveGateMode(basePrefs, cwd, stateDir) {
  const globalMode = normalizeGateMode(basePrefs?.opusGateMode);
  const fallback = { mode: globalMode, source: 'global', projectMode: '' };
  if (globalMode === 'off' || !cwd || !stateDir) return fallback;

  const policy = readJsonSafe(path.join(stateDir, 'git-workflow-policy.json'));
  if (!policy?.projects || typeof policy.projects !== 'object') return fallback;
  const roots = findGitRootsNoSpawn(cwd);
  if (!roots) return fallback;

  const { entry } = findMatchingProjectEntry(policy.projects, roots);
  if (!entry) {
    const rootKey = normalizePolicyKey(roots.mainRoot);
    const researchKey = normalizePolicyKey(path.join(os.homedir(), 'Research'));
    if (rootKey === researchKey || rootKey.startsWith(`${researchKey}/`)) {
      return { mode: 'off', source: 'project', projectMode: 'off' };
    }
    return fallback;
  }
  const raw = entry.gates?.review;
  const review = raw === 'on' || typeof raw === 'boolean' ? raw : resolveProjectGates(entry).review;
  return review === 'inherit' ? fallback : { mode: normalizeGateMode(review), source: 'project', projectMode: normalizeGateMode(review) };
}
