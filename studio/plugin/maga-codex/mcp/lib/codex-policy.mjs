import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  isProtectedPath, extractCommandSubstitutions,
  extractGitInvocationsDetailed, extractInlineShellString, parseCommandWrapper, shellHereInputs,
  splitShellSegmentsWithOffsets, splitShellSegmentsWithOps, stripUnquotedGroupDelimiters, tokenizeSegment,
} from './core.gen.mjs';

export {
  PROTECTED_BRANCH_RE,
  PROTECTED_PATH_PATTERNS,
  isProtectedPath,
  parseCodexConfigToml,
  resolvePolicyPaths,
  readCodexConfig,
  isOfficialOpenAiHost,
  classifyCodexTransport,
  canonicalizeMaybeMissingPath,
  isPathWithin,
  loadAllowedRepos,
  evaluateRepoAccess,
  isCodexExecEnabled,
  evaluateWorktreeIsolation,
  validateOwnedFiles,
  redactMaskedOutput,
  probeCodexAuthStatus,
} from './core.gen.mjs';

export const normRelPath = (p) => String(p || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');

/** Parse `git status --porcelain=v1 -z --untracked-files=all` safely (including renames/copies). */
export function parsePorcelainZ(stdout) {
  const raw = String(stdout || '');
  if (!raw) return [];
  const tokens = raw.split('\0'), entries = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const rec = tokens[i];
    if (!rec || rec.length < 4) continue;
    const status = rec.slice(0, 2), filePath = normRelPath(rec.slice(3));
    if (!filePath) continue;
    const hasRenameOrCopy = status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C';
    if (hasRenameOrCopy && i + 1 < tokens.length) {
      i += 1;
      const origPath = normRelPath(tokens[i]);
      entries.push(origPath ? { status, path: filePath, origPath } : { status, path: filePath });
    } else {
      entries.push({ status, path: filePath });
    }
  }
  return entries;
}

export function fingerprintWorktreeFile(worktreeRoot, relPath, fsMod) {
  if (!worktreeRoot || !relPath || typeof fsMod?.lstatSync !== 'function') return null;
  try {
    const abs = path.join(worktreeRoot, relPath), st = fsMod.lstatSync(abs);
    if (st.isSymbolicLink()) return `SYM:${typeof fsMod.readlinkSync === 'function' ? fsMod.readlinkSync(abs) : ''}`;
    if (st.isDirectory()) return 'DIR';
    if (st.isFile() && st.size <= 2 * 1024 * 1024 && typeof fsMod.readFileSync === 'function') {
      return `SHA:${crypto.createHash('sha256').update(fsMod.readFileSync(abs)).digest('hex')}`;
    }
    return `STAT:${st.size}:${st.mtimeMs}`;
  } catch (err) {
    return err?.code === 'ENOENT' ? 'MISSING' : null;
  }
}

export function resolveGitCommonDir(root, execFn, fsMod) {
  try {
    const dir = String(execFn('git', ['-C', root, 'rev-parse', '--git-common-dir'], {
      encoding: 'utf8', timeout: 1500, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    }) || '').trim();
    const realpath = fsMod.realpathSync.native || fsMod.realpathSync;
    return dir ? realpath(path.resolve(root, dir)) : '';
  } catch {
    return '';
  }
}

export function buildSnapshotMap(worktreeRoot, entries, fsMod) {
  const map = new Map();
  for (const ent of entries) {
    const add = (p, statusLabel) => {
      if (!p) return;
      const prev = map.get(p), fp = fingerprintWorktreeFile(worktreeRoot, p, fsMod);
      if (prev) {
        prev.statuses.push(statusLabel);
        if (fp) prev.fingerprint = fp;
      } else {
        map.set(p, { statuses: [statusLabel], fingerprint: fp });
      }
    };
    add(ent.path, ent.status);
    if (ent.origPath) add(ent.origPath, `${ent.status}:orig`);
  }
  return map;
}

function hashProtectedEntry(absPath, fsMod) {
  if (!fsMod || typeof fsMod.lstatSync !== 'function') return null;
  try {
    const st = fsMod.lstatSync(absPath);
    if (st.isSymbolicLink()) return `SYM:${typeof fsMod.readlinkSync === 'function' ? fsMod.readlinkSync(absPath) : ''}`;
    if (st.isDirectory()) return 'DIR';
    if (st.size <= 4 * 1024 * 1024 && typeof fsMod.readFileSync === 'function') {
      return `FILE:${st.size}:${crypto.createHash('sha256').update(fsMod.readFileSync(absPath)).digest('hex')}`;
    }
    return `STAT:${st.size}:${st.mtimeMs}`;
  } catch {
    return null;
  }
}

function snapshotProtectedFiles(worktreeRoot, fsMod) {
  const map = new Map();
  if (!worktreeRoot || !fsMod || typeof fsMod.lstatSync !== 'function') return map;
  const recordFile = (rel) => {
    const fp = hashProtectedEntry(path.join(worktreeRoot, rel), fsMod);
    if (fp) map.set(normRelPath(rel), fp);
  };
  const walkDir = (dirRel, depth = 0, budget = { count: 0 }) => {
    if (depth > 12 || budget.count >= 2048 || typeof fsMod.readdirSync !== 'function') return;
    let ents;
    try { ents = fsMod.readdirSync(path.join(worktreeRoot, dirRel), { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      if (budget.count >= 2048) break;
      budget.count += 1;
      const rel = `${dirRel}/${ent.name}`;
      if (ent.isDirectory() && !ent.isSymbolicLink()) walkDir(rel, depth + 1, budget);
      else recordFile(rel);
    }
  };
  recordFile('AGENTS.md');
  recordFile('GEMINI.md');
  walkDir('.agents');
  walkDir('.githooks');
  try {
    const gitSt = fsMod.lstatSync(path.join(worktreeRoot, '.git'));
    if (gitSt.isDirectory() && !gitSt.isSymbolicLink()) {
      recordFile('.git/HEAD');
      recordFile('.git/config');
      recordFile('.git/info/exclude');
    } else {
      recordFile('.git');
    }
  } catch {}
  return map;
}

function parseIndexStageZ(stdout) {
  const map = new Map(), raw = String(stdout || '');
  if (!raw) return map;
  for (const rec of raw.split('\0')) {
    if (!rec) continue;
    const tabIdx = rec.indexOf('\t');
    if (tabIdx <= 0) continue;
    const meta = rec.slice(0, tabIdx).trim().replace(/\s+/g, ':');
    const rel = normRelPath(rec.slice(tabIdx + 1));
    if (!rel) continue;
    const list = map.get(rel);
    if (list) list.push(meta);
    else map.set(rel, [meta]);
  }
  for (const [k, list] of map.entries()) map.set(k, list.sort().join('|'));
  return map;
}

export function snapshotWorktreeState(worktreeRoot, { execFileSyncFn = execFileSync, fsImpl = fs, fsMod } = {}) {
  const fsUse = fsImpl || fsMod || fs;
  const gitOpts = { encoding: 'utf8', timeout: 4000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] };
  let porcelain = '';
  try {
    porcelain = String(execFileSyncFn('git', ['-C', worktreeRoot, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], gitOpts) || '');
  } catch {}
  let head = null;
  try {
    const h = String(execFileSyncFn('git', ['-C', worktreeRoot, 'rev-parse', '--verify', '-q', 'HEAD'], gitOpts) || '').trim();
    if (h) head = h;
  } catch {}
  let stageOut = '';
  try {
    stageOut = String(execFileSyncFn('git', ['-C', worktreeRoot, 'ls-files', '--stage', '-z'], gitOpts) || '');
  } catch {}
  const entries = parsePorcelainZ(porcelain);
  return {
    head, entries, byPath: buildSnapshotMap(worktreeRoot, entries, fsUse),
    indexMap: parseIndexStageZ(stageOut), protectedFiles: snapshotProtectedFiles(worktreeRoot, fsUse),
  };
}

export function auditChangedFiles(changedFiles = [], ownedFiles = [], { platform = process.platform } = {}) {
  const normOwned = (Array.isArray(ownedFiles) ? ownedFiles : []).map(normRelPath).filter(Boolean);
  const fold = (s) => (platform === 'win32' ? s.toLowerCase() : s);
  const foldedOwned = normOwned.map(fold);

  const isOwned = (fileRel) => {
    const f = fold(fileRel);
    return foldedOwned.some((entry) => {
      if (entry === '.') return true;
      if (entry.endsWith('/')) return f.startsWith(entry);
      return f === entry || f.startsWith(`${entry}/`);
    });
  };

  const outSet = new Set(), protSet = new Set();
  for (const raw of Array.isArray(changedFiles) ? changedFiles : []) {
    const fileRel = normRelPath(raw);
    if (!fileRel) continue;
    if (isProtectedPath(fileRel)) protSet.add(fileRel);
    if (!isOwned(fileRel)) outSet.add(fileRel);
  }
  const outOfScopeFiles = [...outSet].sort(), protectedPathViolations = [...protSet].sort();
  return {
    outOfScopeFiles, protectedPathViolations,
    scopeClean: outOfScopeFiles.length === 0 && protectedPathViolations.length === 0,
  };
}

const FORBIDDEN_GIT_SUBCOMMANDS = new Set(['commit', 'reset', 'checkout', 'stash', 'push', 'clean']);
const SHELL_EXEC_BINS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'ssh', 'cmd', 'powershell', 'pwsh']);
const MAX_EXEC_UNWRAP_DEPTH = 3;

function normalizeCmdBin(token, platform = process.platform) {
  const pathMod = platform === 'win32' ? path.win32 : path;
  return pathMod.basename(String(token || '')).replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase();
}

function classifyHeredocOpener(line, entry, platform) {
  const raw = line.slice(entry.start, entry.end);
  const quoted = /['"\\]/.test(raw.slice(2));
  const segs = splitShellSegmentsWithOffsets(line, platform);
  const ownerIdx = Math.max(0, segs.findIndex(s => entry.start >= s.start && entry.start < s.end));
  const segBin = seg => {
    const { cmdTokens } = parseCommandWrapper(tokenizeSegment(stripUnquotedGroupDelimiters(seg.text), null, platform), platform);
    return cmdTokens.length ? normalizeCmdBin(cmdTokens[0], platform) : '';
  };
  const owner = segs[ownerIdx], bin = owner ? segBin(owner) : '';
  let isShell = !bin || SHELL_EXEC_BINS.has(bin);
  for (let i = ownerIdx; !isShell && i < segs.length - 1 && segs[i].sepAfter === '|'; i += 1) {
    if (SHELL_EXEC_BINS.has(segBin(segs[i + 1]))) isShell = true;
  }
  return { delim: entry.delim, stripTabs: Boolean(entry.stripTabs), quoted, isShell };
}

function stripNonShellHeredocs(src, platform = process.platform) {
  if (!src || !src.includes('<<')) return { sanitized: String(src || ''), extraExecs: [] };
  const lines = String(src).split(/\r?\n/);
  const dropIdx = new Set(), extraExecs = [];
  let idx = 0;
  while (idx < lines.length) {
    const openers = [];
    for (const entry of shellHereInputs(lines[idx], 'wait')) {
      if (entry.delim) openers.push(classifyHeredocOpener(lines[idx], entry, platform));
    }
    idx += 1;
    if (!openers.length) continue;
    for (const op of openers) {
      const bodyStart = idx, bodyLines = [];
      let closed = false;
      while (idx < lines.length) {
        const cand = op.stripTabs ? lines[idx].replace(/^\t+/, '') : lines[idx];
        if (cand === op.delim) { closed = true; idx += 1; break; }
        bodyLines.push(lines[idx]);
        idx += 1;
      }
      if (!closed || op.isShell) continue; // Fail closed on unterminated or shell-executed heredocs.
      for (let d = bodyStart; d < idx; d += 1) dropIdx.add(d);
      if (!op.quoted && bodyLines.length) {
        for (const sub of extractCommandSubstitutions(bodyLines.join('\n'))) extraExecs.push(sub);
      }
    }
  }
  const sanitized = lines.filter((_, i) => !dropIdx.has(i)).join('\n');
  return { sanitized, extraExecs };
}

export function classifyLiveTouchedPath(rawPath, worktreeRoot, ownedNormalized, platform = process.platform) {
  const raw = String(rawPath || '').trim();
  if (!raw) return null;
  const pathMod = platform === 'win32' ? path.win32 : path;
  let rel = raw;
  if (pathMod.isAbsolute(raw) || (platform === 'win32' && /^[a-z]:[\\/]/i.test(raw))) {
    rel = pathMod.relative(worktreeRoot, raw);
    if (!rel || rel === '.') return null;
    const slashRel = rel.replaceAll('\\', '/');
    if (slashRel === '..' || slashRel.startsWith('../') || pathMod.isAbsolute(rel)) {
      return { path: raw.replaceAll('\\', '/'), inScope: false, protectedViolation: isProtectedPath(slashRel) };
    }
  }
  const slash = rel.replaceAll('\\', '/');
  if (slash.split('/').includes('..')) {
    return { path: slash, inScope: false, protectedViolation: isProtectedPath(slash) };
  }
  const cleanRel = normRelPath(slash);
  if (!cleanRel) return null;
  const audited = auditChangedFiles([cleanRel], ownedNormalized, { platform });
  return {
    path: cleanRel, inScope: audited.outOfScopeFiles.length === 0,
    protectedViolation: audited.protectedPathViolations.length > 0,
  };
}

function isForbiddenRmInvocation(cmdTokens, { worktreeRoot, scratchDir, ownedNormalized, platform }) {
  const pathMod = platform === 'win32' ? path.win32 : path;
  let recursive = false, endFlags = false;
  const targets = [];
  for (let r = 1; r < cmdTokens.length; r += 1) {
    const t = cmdTokens[r];
    if (!endFlags && t === '--') { endFlags = true; continue; }
    if (!endFlags && t.startsWith('-')) {
      if (t === '--recursive' || /^-[A-Za-z]*[rR]/.test(t)) recursive = true;
      continue;
    }
    targets.push(t);
  }
  if (!recursive) return false;
  if (!targets.length) return true;
  for (const target of targets) {
    if (target.startsWith('$TMPDIR/') || target.startsWith('${TMPDIR}/')) continue;
    if (scratchDir) {
      const absCandidate = pathMod.isAbsolute(target) ? target : pathMod.resolve(worktreeRoot, target);
      const relScratch = pathMod.relative(scratchDir, absCandidate).replaceAll('\\', '/');
      if (relScratch && relScratch !== '..' && !relScratch.startsWith('../') && !pathMod.isAbsolute(relScratch)) continue;
    }
    const classified = classifyLiveTouchedPath(target, worktreeRoot, ownedNormalized, platform);
    if (!classified || !classified.inScope || classified.protectedViolation) return true;
  }
  return false;
}

function checkForbiddenShellText(rawText, ctx, depth = 0) {
  const cmd = String(rawText || '');
  if (!cmd.trim()) return false;
  const { sanitized, extraExecs } = stripNonShellHeredocs(cmd, ctx.platform);
  // Inspect only this shell level with depth = MAX_EXEC_UNWRAP_DEPTH; inline shells unwrap below after stripping heredocs.
  const gitInvs = extractGitInvocationsDetailed(sanitized, ctx.worktreeRoot || '.', MAX_EXEC_UNWRAP_DEPTH, ctx.platform).invocations;
  if (gitInvs.some(inv => FORBIDDEN_GIT_SUBCOMMANDS.has(inv.subcommand))) return true;

  for (const seg of splitShellSegmentsWithOps(sanitized, ctx.platform)) {
    const cleaned = stripUnquotedGroupDelimiters(seg.text);
    const { cmdTokens } = parseCommandWrapper(tokenizeSegment(cleaned, null, ctx.platform), ctx.platform);
    if (!cmdTokens.length) continue;
    if (depth < MAX_EXEC_UNWRAP_DEPTH) {
      const inlineShell = extractInlineShellString(cmdTokens, ctx.platform);
      if (inlineShell && checkForbiddenShellText(inlineShell, ctx, depth + 1)) return true;
      for (const sub of extractCommandSubstitutions(seg.text)) {
        if (checkForbiddenShellText(sub, ctx, depth + 1)) return true;
      }
    }
    if (normalizeCmdBin(cmdTokens[0], ctx.platform) === 'rm' && isForbiddenRmInvocation(cmdTokens, ctx)) return true;
  }
  if (depth < MAX_EXEC_UNWRAP_DEPTH) {
    for (const sub of extraExecs) {
      if (checkForbiddenShellText(sub, ctx, depth + 1)) return true;
    }
  }
  return false;
}

export function isForbiddenExecCommand(rawCommand, { worktreeRoot, scratchDir = '', ownedNormalized = [], platform = process.platform } = {}) {
  return checkForbiddenShellText(rawCommand, { worktreeRoot, scratchDir, ownedNormalized, platform }, 0);
}
