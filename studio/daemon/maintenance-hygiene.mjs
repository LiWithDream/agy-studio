/**
 * AGY Studio — Workspace Hygiene Helpers (`studio/daemon/maintenance-hygiene.mjs`)
 *
 * Pure L2 helper module:
 * - Canonical repo root resolution via `git-common-dir` (maps sibling worktrees back to primary repo)
 * - Stable per-item fingerprints (`chat:`, `wt:`, `rot:`)
 * - Persistent per-item dismissal ledger (`maintenance-dismissals.json`)
 * - 24h reversible archive receipt ledger (`archive-receipts.json`)
 * - Real-time deterministic `structuralRot` cache keyed by HEAD + rule doc mtime/size + learn-state mtime
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readJsonOrFallback, writeAtomicUtf8 } from '../../core/daemon/env.mjs';
import {
  LOCAL_GOVERNANCE_ALLOWLIST,
  findGitRootsNoSpawn,
  getRealPathPreserveCase,
  normalizeRealPath,
} from '../../core/shared/git-paths.mjs';

export const ARCHIVE_RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_DISMISSAL_ENTRIES = 500;
export const MAX_ARCHIVE_RECEIPTS = 20;
export const SAFE_FINGERPRINT_RE = /^(?:chat|wt|rot):[A-Za-z0-9._:-]{4,140}$/;

const RULE_HEALTH_CACHE_MAX = 64;
const ruleHealthCache = new Map();
const CANON_ROOT_CACHE_MAX = 128;
const CANON_SUBDIR_TTL_MS = 5_000;
const canonicalRepoRootCache = new Map();
const CATALOG_CACHE_MAX = 32;
const maintenanceCatalogCache = new Map();

function fastFsStamp(filePath) {
  if (!filePath) return 'none';
  try {
    const st = fs.statSync(filePath, { throwIfNoEntry: false });
    if (!st) return 'missing';
    return `${st.isDirectory() ? 'd' : 'f'}:${Math.trunc(st.mtimeMs)}:${st.size}:${st.ino || 0}`;
  } catch {
    return 'err';
  }
}

export function invalidateMaintenanceCatalogCache() {
  canonicalRepoRootCache.clear();
  maintenanceCatalogCache.clear();
}

export function computeMaintenanceCatalogSig({ registryFile = '', nativeProjectsDir = '', authorizedDirs = null } = {}) {
  const parts = [];
  if (Array.isArray(authorizedDirs)) {
    const authNorm = authorizedDirs
      .map((d) => String(d || '').trim())
      .filter(Boolean)
      .map((d) => `${d}=${fastFsStamp(d)}|${fastFsStamp(path.join(d, '.git'))}`);
    parts.push(`auth:${authNorm.join(',')}`);
  } else {
    parts.push(`reg:${registryFile}:${fastFsStamp(registryFile)}`);
  }
  const dirStamp = fastFsStamp(nativeProjectsDir);
  parts.push(`ndir:${nativeProjectsDir}:${dirStamp}`);
  if (nativeProjectsDir && dirStamp !== 'missing' && dirStamp !== 'err' && dirStamp !== 'none') {
    try {
      const files = fs
        .readdirSync(nativeProjectsDir, { withFileTypes: true })
        .filter((e) => (e.isFile() || e.isSymbolicLink()) && e.name.endsWith('.json'))
        .map((e) => e.name)
        .sort();
      for (const name of files) {
        parts.push(`${name}:${fastFsStamp(path.join(nativeProjectsDir, name))}`);
      }
    } catch {
      parts.push('ndir:readerr');
    }
  }
  return parts.join('|');
}

export function getCachedMaintenanceCatalog(cacheKey, sig) {
  const hit = maintenanceCatalogCache.get(cacheKey);
  if (!hit || hit.sig !== sig) return null;
  for (const [dirPath, dirStamp, gitStamp] of hit.entryStamps) {
    if (fastFsStamp(dirPath) !== dirStamp || fastFsStamp(path.join(dirPath, '.git')) !== gitStamp) {
      maintenanceCatalogCache.delete(cacheKey);
      return null;
    }
  }
  maintenanceCatalogCache.delete(cacheKey);
  maintenanceCatalogCache.set(cacheKey, hit);
  return hit.value;
}

export function setCachedMaintenanceCatalog(cacheKey, sig, value) {
  if (!cacheKey || !sig || !value) return;
  const entryStamps = (Array.isArray(value.list) ? value.list : []).map((entry) => [
    entry.dirPath,
    fastFsStamp(entry.dirPath),
    fastFsStamp(path.join(entry.dirPath, '.git')),
  ]);
  maintenanceCatalogCache.delete(cacheKey);
  if (maintenanceCatalogCache.size >= CATALOG_CACHE_MAX) {
    const oldest = maintenanceCatalogCache.keys().next().value;
    if (oldest !== undefined) maintenanceCatalogCache.delete(oldest);
  }
  maintenanceCatalogCache.set(cacheKey, { sig, entryStamps, value });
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

function statWithFs(filePath, fsImpl = fs, fsStatsFn = null) {
  if (typeof fsStatsFn === 'function') {
    try {
      return fsStatsFn(filePath) || null;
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

export function sha1Short(input) {
  return crypto.createHash('sha1').update(String(input || ''), 'utf8').digest('hex').slice(0, 12);
}

/**
 * Canonicalize any repo or sibling worktree directory back to its primary checkout root
 * via zero-spawn `.git` / `gitdir` / `commondir` inspection.
 */
export function resolveCanonicalRepoRoot(dirPath, { fsImpl = fs } = {}) {
  const raw = String(dirPath || '').trim();
  if (!raw) return { canonicalRoot: '', normKey: '', isLinkedWorktree: false };
  const resolved = path.resolve(raw);
  const useCache = fsImpl === fs;
  const dotGitPath = path.join(resolved, '.git');
  let dirStamp = '';
  let dotGitStamp = '';
  if (useCache) {
    dirStamp = fastFsStamp(resolved);
    dotGitStamp = fastFsStamp(dotGitPath);
    const cached = canonicalRepoRootCache.get(resolved);
    if (cached && cached.dirStamp === dirStamp && cached.dotGitStamp === dotGitStamp) {
      const canonGitOk = !cached.canonGitPath || fastFsStamp(cached.canonGitPath) === cached.canonGitStamp;
      const ttlOk = dotGitStamp !== 'missing' || Date.now() - cached.ts <= CANON_SUBDIR_TTL_MS;
      if (canonGitOk && ttlOk) {
        canonicalRepoRootCache.delete(resolved);
        canonicalRepoRootCache.set(resolved, cached);
        return cached.value;
      }
    }
  }

  let value;
  let canonGitPath = '';
  try {
    const roots = findGitRootsNoSpawn(resolved, { fsImpl });
    if (roots?.mainRoot) {
      const canonicalRoot = getRealPathPreserveCase(roots.mainRoot);
      canonGitPath = path.join(canonicalRoot, '.git');
      value = {
        canonicalRoot,
        normKey: normalizeRealPath(canonicalRoot),
        isLinkedWorktree: Boolean(roots.isLinkedWorktree),
      };
    }
  } catch {}
  if (!value) {
    const fallbackRoot = getRealPathPreserveCase(resolved);
    value = {
      canonicalRoot: fallbackRoot,
      normKey: normalizeRealPath(fallbackRoot),
      isLinkedWorktree: false,
    };
  }

  if (useCache) {
    canonicalRepoRootCache.delete(resolved);
    if (canonicalRepoRootCache.size >= CANON_ROOT_CACHE_MAX) {
      const oldest = canonicalRepoRootCache.keys().next().value;
      if (oldest !== undefined) canonicalRepoRootCache.delete(oldest);
    }
    canonicalRepoRootCache.set(resolved, {
      dirStamp,
      dotGitStamp,
      canonGitPath,
      canonGitStamp: canonGitPath ? fastFsStamp(canonGitPath) : '',
      ts: Date.now(),
      value,
    });
  }
  return value;
}

export function chatFingerprint(cid) {
  return `chat:${String(cid || '').trim()}`;
}

export function worktreeFingerprint(worktreePath, headSha = '') {
  const normWt = normalizeRealPath(String(worktreePath || '').trim());
  return `wt:${sha1Short(`${normWt}@${String(headSha || '').trim()}`)}`;
}

export function ruleRotFingerprint(doc, line, target) {
  const docKey = String(doc || '').trim().replace(/\\/g, '/');
  const lineNum = Number(line) || 0;
  const targetKey = String(target || '').trim().replace(/\\/g, '/');
  return `rot:${sha1Short(`${docKey}:${lineNum}:${targetKey}`)}`;
}

export function normalizeRuleRotFindings(rawFindings, repoMeta = {}) {
  const list = Array.isArray(rawFindings)
    ? rawFindings
    : Array.isArray(rawFindings?.findings)
      ? rawFindings.findings
      : Array.isArray(rawFindings?.items)
        ? rawFindings.items
        : [];
  const repoRoot = String(repoMeta.repoRoot || '').trim();
  const canonicalRepoRoot = String(repoMeta.canonicalRepoRoot || repoRoot).trim();
  const projectName = String(repoMeta.projectName || (repoRoot ? path.basename(repoRoot) : '')).trim();
  const projectId = String(repoMeta.projectId || '').trim();
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const doc = String(item.doc || item.ruleFile || item.ruleDoc || item.sourceFile || item.file || '').trim().replace(/\\/g, '/');
    const line = Number(item.line || item.lineNumber || 0) || 0;
    const target = String(item.target || item.missingPath || item.relPath || item.path || '').trim().replace(/\\/g, '/');
    if (!doc || !target) continue;
    const fp = ruleRotFingerprint(doc, line, target);
    if (seen.has(fp)) continue;
    seen.add(fp);
    out.push({
      id: fp,
      fingerprint: fp,
      doc,
      line,
      target,
      repoRoot,
      canonicalRepoRoot,
      projectName,
      projectId,
    });
    if (out.length >= 20) break;
  }
  return out;
}

/**
 * Compute deterministic filesystem signature for a repo's rule docs, HEAD, and learn-state.
 * Any edit to AGENTS.md/GEMINI.md/SKILL.md, HEAD movement, or Learn Pack completion invalidates immediately.
 */
export function computeRuleHealthCacheSig(repoRoot, { headSha = '', learnStateFile = '', fsImpl = fs, fsStatsFn = null } = {}) {
  const parts = [`head:${String(headSha || '').trim()}`];
  if (repoRoot) {
    const docRels = ['AGENTS.md', 'GEMINI.md'];
    const skillsRoot = path.join(repoRoot, '.agents', 'skills');
    try {
      if (fsImpl.existsSync(skillsRoot)) {
        const entries = fsImpl
          .readdirSync(skillsRoot, { withFileTypes: true })
          .filter((ent) => ent && (typeof ent.isDirectory === 'function' ? ent.isDirectory() : true))
          .map((ent) => String(ent.name || '').trim())
          .filter((n) => n && !n.startsWith('.'))
          .sort();
        for (const name of entries.slice(0, 25)) {
          docRels.push(`.agents/skills/${name}/SKILL.md`);
        }
      }
    } catch {}
    for (const rel of docRels) {
      const abs = path.join(repoRoot, ...rel.split('/'));
      const st = statWithFs(abs, fsImpl, fsStatsFn);
      if (st && (!st.isFile || st.isFile())) {
        parts.push(`${rel}:${Math.floor(Number(st.mtimeMs) || 0)}:${Number(st.size) || 0}`);
      } else {
        parts.push(`${rel}:absent`);
      }
    }
  }
  if (learnStateFile) {
    const lsSt = statWithFs(learnStateFile, fsImpl, fsStatsFn);
    if (lsSt) {
      parts.push(`learn:${Math.floor(Number(lsSt.mtimeMs) || 0)}:${Number(lsSt.size) || 0}`);
    } else {
      parts.push('learn:absent');
    }
  }
  return parts.join('|');
}

export function getCachedRuleHealth(stateDir, canonicalNormKey, sig) {
  const key = `${normalizeRealPath(stateDir)}::${canonicalNormKey}`;
  const entry = ruleHealthCache.get(key);
  if (entry && entry.sig === sig) return entry.items;
  return null;
}

export function setCachedRuleHealth(stateDir, canonicalNormKey, sig, items) {
  const key = `${normalizeRealPath(stateDir)}::${canonicalNormKey}`;
  if (ruleHealthCache.size >= RULE_HEALTH_CACHE_MAX && !ruleHealthCache.has(key)) {
    const oldest = ruleHealthCache.keys().next().value;
    if (oldest !== undefined) ruleHealthCache.delete(oldest);
  }
  ruleHealthCache.set(key, { sig, items: Array.isArray(items) ? items : [] });
}

export function invalidateRuleHealthCache(stateDir = '', canonicalNormKey = '') {
  if (!stateDir && !canonicalNormKey) {
    ruleHealthCache.clear();
    return;
  }
  const sdPrefix = stateDir ? `${normalizeRealPath(stateDir)}::` : '';
  for (const k of Array.from(ruleHealthCache.keys())) {
    if (sdPrefix && !k.startsWith(sdPrefix)) continue;
    if (canonicalNormKey && !k.endsWith(`::${canonicalNormKey}`)) continue;
    ruleHealthCache.delete(k);
  }
}

/* ---------- Per-Item Dismissal Ledger ---------- */

export function loadMaintenanceDismissals(dismissalsFile, fsImpl = fs) {
  const raw = readJsonWithFs(dismissalsFile, null, fsImpl);
  const entries = raw && typeof raw === 'object' && raw.entries && typeof raw.entries === 'object' ? raw.entries : {};
  const out = {};
  for (const [fp, rec] of Object.entries(entries)) {
    if (!SAFE_FINGERPRINT_RE.test(fp) || !rec || typeof rec !== 'object') continue;
    out[fp] = {
      dismissedAtMs: Number(rec.dismissedAtMs) || 0,
      kind: String(rec.kind || fp.split(':')[0] || '').slice(0, 16),
      repoKey: String(rec.repoKey || '').slice(0, 260),
    };
  }
  return out;
}

export function saveMaintenanceDismissal(dismissalsFile, fingerprint, { clear = false, repoKey = '', now = Date.now(), fsImpl = fs } = {}) {
  const fp = String(fingerprint || '').trim();
  if (!SAFE_FINGERPRINT_RE.test(fp)) {
    return { ok: false, error: 'invalid_fingerprint' };
  }
  const entries = loadMaintenanceDismissals(dismissalsFile, fsImpl);
  if (clear) {
    delete entries[fp];
  } else {
    entries[fp] = {
      dismissedAtMs: Math.floor(Number(now) || Date.now()),
      kind: fp.split(':')[0],
      repoKey: String(repoKey || '').slice(0, 260),
    };
  }
  const sortedKeys = Object.keys(entries).sort((a, b) => (entries[b].dismissedAtMs || 0) - (entries[a].dismissedAtMs || 0));
  const bounded = {};
  for (const k of sortedKeys.slice(0, MAX_DISMISSAL_ENTRIES)) bounded[k] = entries[k];
  fs.mkdirSync(path.dirname(dismissalsFile), { recursive: true });
  writeAtomicUtf8(dismissalsFile, `${JSON.stringify({ schema: 1, updatedAtMs: now, entries: bounded }, null, 2)}\n`);
  return { ok: true, fingerprint: fp, dismissed: !clear, count: Object.keys(bounded).length };
}

/* ---------- 24h Reversible Archive Receipt Ledger ---------- */

export function loadArchiveReceipts(receiptsFile, now = Date.now(), fsImpl = fs) {
  const raw = readJsonWithFs(receiptsFile, null, fsImpl);
  const list = Array.isArray(raw?.receipts) ? raw.receipts : [];
  const alive = [];
  for (const r of list) {
    if (!r || typeof r !== 'object') continue;
    const expiresAtMs = Number(r.expiresAtMs) || 0;
    const archivedIds = Array.isArray(r.archivedIds) ? r.archivedIds.map((x) => String(x || '').trim()).filter(Boolean) : [];
    if (archivedIds.length === 0 || (expiresAtMs > 0 && now > expiresAtMs)) continue;
    alive.push({
      id: String(r.id || '').trim() || `rcpt-${Number(r.archivedAtMs) || now}`,
      repoRoot: String(r.repoRoot || '').trim(),
      canonicalRepoRoot: String(r.canonicalRepoRoot || r.repoRoot || '').trim(),
      archivedIds,
      titles: r.titles && typeof r.titles === 'object' && !Array.isArray(r.titles) ? r.titles : {},
      archivedAtMs: Number(r.archivedAtMs) || now,
      expiresAtMs: expiresAtMs || now + ARCHIVE_RECEIPT_TTL_MS,
    });
  }
  return alive.slice(0, MAX_ARCHIVE_RECEIPTS);
}

function writeArchiveReceipts(receiptsFile, receipts, now) {
  fs.mkdirSync(path.dirname(receiptsFile), { recursive: true });
  writeAtomicUtf8(
    receiptsFile,
    `${JSON.stringify({ schema: 1, updatedAtMs: now, receipts: receipts.slice(0, MAX_ARCHIVE_RECEIPTS) }, null, 2)}\n`
  );
}

export function appendArchiveReceipt(
  receiptsFile,
  { archivedIds = [], titles = {}, repoRoot = '', canonicalRepoRoot = '' } = {},
  now = Date.now(),
  fsImpl = fs
) {
  const cleanIds = [...new Set((Array.isArray(archivedIds) ? archivedIds : []).map((x) => String(x || '').trim()).filter(Boolean))];
  if (cleanIds.length === 0) return null;
  const existing = loadArchiveReceipts(receiptsFile, now, fsImpl);
  const cleanTitles = {};
  if (titles && typeof titles === 'object') {
    for (const cid of cleanIds) {
      if (typeof titles[cid] === 'string' && titles[cid].trim()) {
        cleanTitles[cid] = titles[cid].trim().slice(0, 120);
      }
    }
  }
  const canon = canonicalRepoRoot || (repoRoot ? resolveCanonicalRepoRoot(repoRoot, { fsImpl }).canonicalRoot : '');
  const receipt = {
    id: `arch-${now}-${sha1Short(`${canon}|${cleanIds.join(',')}`).slice(0, 6)}`,
    repoRoot: String(repoRoot || canon || '').trim(),
    canonicalRepoRoot: String(canon || repoRoot || '').trim(),
    archivedIds: cleanIds,
    titles: cleanTitles,
    archivedAtMs: now,
    expiresAtMs: now + ARCHIVE_RECEIPT_TTL_MS,
  };
  writeArchiveReceipts(receiptsFile, [receipt, ...existing].slice(0, MAX_ARCHIVE_RECEIPTS), now);
  return receipt;
}

export function removeIdsFromArchiveReceipts(receiptsFile, restoredIds = [], now = Date.now(), fsImpl = fs) {
  const restoredSet = new Set((Array.isArray(restoredIds) ? restoredIds : []).map((x) => String(x || '').trim()).filter(Boolean));
  if (restoredSet.size === 0) return { ok: true, remainingReceipts: loadArchiveReceipts(receiptsFile, now, fsImpl).length };
  const existing = loadArchiveReceipts(receiptsFile, now, fsImpl);
  const next = [];
  for (const r of existing) {
    const remainingIds = r.archivedIds.filter((id) => !restoredSet.has(id));
    if (remainingIds.length === 0) continue;
    const nextTitles = {};
    for (const id of remainingIds) {
      if (r.titles?.[id]) nextTitles[id] = r.titles[id];
    }
    next.push({ ...r, archivedIds: remainingIds, titles: nextTitles });
  }
  writeArchiveReceipts(receiptsFile, next, now);
  return { ok: true, remainingReceipts: next.length };
}

export function getLatestUndoReceipt(receiptsFile, canonicalNormKey = '', now = Date.now(), fsImpl = fs) {
  const list = loadArchiveReceipts(receiptsFile, now, fsImpl);
  if (!canonicalNormKey) return list[0] || null;
  for (const r of list) {
    const recCanon = r.canonicalRepoRoot ? resolveCanonicalRepoRoot(r.canonicalRepoRoot, { fsImpl }).normKey : '';
    if (recCanon && recCanon === canonicalNormKey) return r;
  }
  return null;
}

export function clearArchiveReceipts(receiptsFile, canonicalNormKey = '', now = Date.now(), fsImpl = fs, receiptId = '') {
  const existing = loadArchiveReceipts(receiptsFile, now, fsImpl);
  const targetReceiptId = String(receiptId || '').trim();
  if (!canonicalNormKey && !targetReceiptId) {
    return { ok: true, clearedCount: 0, remainingReceipts: existing.length };
  }
  const next = existing.filter((r) => {
    if (targetReceiptId && r.id === targetReceiptId) return false;
    if (!canonicalNormKey) return true;
    const recCanon = r.canonicalRepoRoot || r.repoRoot
      ? resolveCanonicalRepoRoot(r.canonicalRepoRoot || r.repoRoot, { fsImpl }).normKey
      : '';
    return !recCanon || recCanon !== canonicalNormKey;
  });
  if (next.length !== existing.length) {
    writeArchiveReceipts(receiptsFile, next, now);
  }
  return { ok: true, clearedCount: existing.length - next.length, remainingReceipts: next.length };
}

/* ---------- Git Porcelain + Ignored Data Guard ---------- */
// Note: `--ignored=matching` collapses ignored root dirs (e.g. `dist/`) as a single entry;
// root `dist/` is allowlisted as a disposable build output while `outputs/`, `checkpoints/`, `.env` remain protected.

const SAFE_GOVERNANCE_ENTRIES = LOCAL_GOVERNANCE_ALLOWLIST.map((p) =>
  String(p || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
).filter(Boolean);

function unquoteGitPath(raw) {
  const s = String(raw || '').replace(/\r$/, '');
  if (!s) return '';
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    const inner = s.slice(1, -1);
    const bytes = [];
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i];
      if (ch === '\\' && i + 1 < inner.length) {
        const next = inner[i + 1];
        if (next >= '0' && next <= '7') {
          const oct = inner.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)?.[0] || next;
          bytes.push(Number.parseInt(oct, 8) & 0xff);
          i += oct.length;
          continue;
        }
        const escMap = { '\\': 0x5c, '"': 0x22, n: 0x0a, r: 0x0d, t: 0x09, b: 0x08, f: 0x0c, a: 0x07, v: 0x0b };
        if (escMap[next] !== undefined) {
          bytes.push(escMap[next]);
          i += 1;
          continue;
        }
      }
      const cp = inner.codePointAt(i);
      const charStr = String.fromCodePoint(cp);
      if (cp > 0xffff) i += 1;
      for (const b of Buffer.from(charStr, 'utf8')) bytes.push(b);
    }
    return Buffer.from(bytes).toString('utf8').replace(/\\/g, '/').replace(/^\.\//, '');
  }
  return s.replace(/\\/g, '/').replace(/^\.\//, '');
}

function isSafeDisposableIgnoredPath(normPath) {
  const norm = String(normPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  const noSlash = norm.replace(/\/+$/, '');
  if (!noSlash) return true;
  if (/(?:^|\/)node_modules(?:\/|$)/.test(norm)) return true;
  if (noSlash === '.DS_Store' || noSlash.endsWith('/.DS_Store')) return true;
  if (noSlash === 'dist' || norm.startsWith('dist/')) return true;
  if (noSlash === '.cache' || norm.startsWith('.cache/')) return true;
  if (/(?:^|\/)__pycache__(?:\/|$)/.test(norm)) return true;
  for (const gov of SAFE_GOVERNANCE_ENTRIES) {
    if (noSlash === gov || norm.startsWith(`${gov}/`)) return true;
  }
  return false;
}

/**
 * Parse `git status --porcelain --ignored=matching` output into dirty paths vs protected gitignored paths.
 * Disposable build/dependency caches and MAGA local governance symlinks are allowlisted; everything else
 * (e.g. `.env`, ML checkpoints, datasets) is flagged as protected so worktree removal never destroys data.
 */
export function parsePorcelainIgnoredStatus(rawStdout) {
  const dirtyPaths = [];
  const protectedIgnoredPaths = [];
  for (const line of String(rawStdout || '').split(/\r?\n/)) {
    if (!line || !line.trim()) continue;
    if (line.startsWith('!! ')) {
      const ignored = unquoteGitPath(line.slice(3));
      if (ignored && !isSafeDisposableIgnoredPath(ignored)) {
        protectedIgnoredPaths.push(ignored);
      }
      continue;
    }
    const rawPath = line.length > 3 && line[2] === ' ' ? line.slice(3) : line.trim();
    const dirty = unquoteGitPath(rawPath);
    if (dirty) dirtyPaths.push(dirty);
  }
  return {
    hasDirty: dirtyPaths.length > 0,
    dirtyPaths,
    protectedIgnoredPaths,
    sampleIgnoredPaths: protectedIgnoredPaths.slice(0, 3),
  };
}

/* ---------- Pure Maintenance Snapshot & Conversation Helpers ---------- */

export function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  const s = String(raw || '').trim();
  if (!s) return 0;
  const n = /^\d+$/.test(s) ? Number(s) : Date.parse(s);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export function hasAnnotationFlag(cid, paths, conv, keys, pbRe, fsImpl = fs) {
  if (keys.some((k) => conv?.[k] === true)) return true;
  const pbPath = path.join(paths.annotationsDir, `${cid}.pbtxt`);
  try {
    if (fsImpl.existsSync(pbPath) && pbRe.test(String(fsImpl.readFileSync(pbPath, 'utf8') || ''))) return true;
  } catch {}
  const jsonPath = path.join(paths.annotationsDir, `${cid}.json`);
  try {
    if (fsImpl.existsSync(jsonPath)) {
      const parsed = JSON.parse(String(fsImpl.readFileSync(jsonPath, 'utf8') || '{}'));
      if (keys.some((k) => parsed?.[k] === true)) return true;
    }
  } catch {}
  return false;
}

export const isArchivedConversation = (cid, paths, conv, fsImpl = fs) =>
  hasAnnotationFlag(cid, paths, conv, ['archived'], /\barchived\s*:\s*true\b/i, fsImpl);

export const isPinnedOrStarredConversation = (cid, paths, conv, fsImpl = fs) =>
  hasAnnotationFlag(cid, paths, conv, ['pinned', 'starred'], /\b(?:pinned|starred)\s*:\s*true\b/i, fsImpl);

export function isRunningConversation(conv) {
  const rs = String(conv?.runState || '').trim();
  const st = String(conv?.status || '').trim().toUpperCase();
  return rs === 'RUN_STATE_RUNNING' || st === 'RUNNING' || conv?.turnActive === true || conv?.backgroundRunning === true;
}

export function indexConversationsByCid(list) {
  const map = new Map();
  for (const c of Array.isArray(list) ? list : []) {
    const id = String(c?.id || c?.cid || '').trim();
    if (id) map.set(id, c);
  }
  return map;
}

export function buildProtectedBranchSet(gitInfo, mainEntry, wtRes) {
  const set = new Set(['main', 'master']);
  if (gitInfo?.defaultBranch) set.add(gitInfo.defaultBranch);
  if (mainEntry?.branch) set.add(mainEntry.branch);
  for (const b of Array.isArray(wtRes?.protectedBranches) ? wtRes.protectedBranches : []) {
    if (b) set.add(String(b));
  }
  return set;
}

export function countUnreleasedChangelogBullets(repoRoot, opts = {}, fsImpl = fs) {
  const clPath = path.join(repoRoot, 'CHANGELOG.md');
  try {
    if (!fsImpl.existsSync(clPath)) return 0;
    const st = statWithFs(clPath, fsImpl, opts.fsStatsFn);
    if (st && st.isFile && !st.isFile()) return 0;
    let inUnreleased = false;
    let count = 0;
    for (const line of String(fsImpl.readFileSync(clPath, 'utf8') || '').split(/\r?\n/)) {
      if (/^##\s+\[Unreleased\]/i.test(line)) { inUnreleased = true; continue; }
      if (inUnreleased && /^##\s+/.test(line)) break;
      if (inUnreleased && /^\s*[-*]\s+\S/.test(line)) count += 1;
    }
    return count;
  } catch { return 0; }
}

export function adaptRawRotFindings(rawRot) {
  const rawList = Array.isArray(rawRot) ? rawRot
    : Array.isArray(rawRot?.findings) ? rawRot.findings
    : Array.isArray(rawRot?.items) ? rawRot.items : [];
  return rawList.map((item) => (!item || typeof item !== 'object' ? item : {
    ...item,
    doc: item.doc || item.ruleDoc || item.ruleFile || item.sourceFile || item.file || '',
    line: Number(item.line || item.lineNumber || 0) || 0,
    target: item.target || item.missingPath || item.relPath || item.path || item.detail || '',
  }));
}

export const toLegacyRotFindings = (items) =>
  (Array.isArray(items) ? items : []).map((f) => ({ ...f, ruleFile: f.doc, missingPath: f.target, lineNumber: f.line }));

function resolveCanonQuick(dirPath, fsImpl = fs) {
  const raw = String(dirPath || '').trim();
  if (!raw) return { canonicalRoot: '', normKey: '' };
  const c = resolveCanonicalRepoRoot(raw, { fsImpl });
  const canonicalRoot = c.canonicalRoot || raw;
  return { canonicalRoot, normKey: c.normKey || normalizeRealPath(canonicalRoot) };
}

export function mergeRuleHealthIntoLearnRadar(prevLearnRadar, catalog, ruleHealthByNorm, fsImpl = fs) {
  const byNorm = new Map();
  const out = [];
  for (const item of Array.isArray(prevLearnRadar) ? prevLearnRadar : []) {
    if (!item || typeof item !== 'object') continue;
    const canon = resolveCanonQuick(item.canonicalRepoRoot || item.repoRoot || '', fsImpl);
    const updated = { ...item, ...(canon.canonicalRoot ? { canonicalRepoRoot: canon.canonicalRoot } : {}) };
    if (canon.normKey && ruleHealthByNorm.has(canon.normKey)) {
      const items = ruleHealthByNorm.get(canon.normKey) || [];
      updated.structuralRotCount = items.length;
      updated.structuralRotFindings = toLegacyRotFindings(items);
    }
    if (canon.normKey) byNorm.set(canon.normKey, updated);
    out.push(updated);
  }
  for (const repo of catalog.list) {
    if (byNorm.has(repo.norm)) continue;
    const items = ruleHealthByNorm.get(repo.norm) || [];
    if (items.length === 0) continue;
    out.push({
      repoRoot: repo.dirPath, canonicalRepoRoot: repo.canonicalRepoRoot || repo.dirPath,
      projectName: repo.name, projectId: repo.id, correctionPairCount: 0,
      structuralRotCount: items.length, structuralRotFindings: toLegacyRotFindings(items),
    });
  }
  return out.sort((a, b) => (Number(b.correctionPairCount || 0) + Number(b.structuralRotCount || 0)) - (Number(a.correctionPairCount || 0) + Number(a.structuralRotCount || 0)));
}

export function extractSnapshotRuleHealth(snapshot, fsImpl = fs) {
  const out = [];
  if (Array.isArray(snapshot?.ruleHealth)) {
    for (const item of snapshot.ruleHealth) {
      if (!item || typeof item !== 'object') continue;
      const canon = resolveCanonQuick(item.canonicalRepoRoot || item.repoRoot || '', fsImpl);
      const norm = normalizeRuleRotFindings(adaptRawRotFindings([item]), {
        repoRoot: item.repoRoot || canon.canonicalRoot, canonicalRepoRoot: canon.canonicalRoot || item.canonicalRepoRoot || item.repoRoot || '',
        projectName: item.projectName || '', projectId: item.projectId || '',
      });
      if (norm[0]) out.push(norm[0]);
    }
    return out;
  }
  for (const lr of Array.isArray(snapshot?.learnRadar) ? snapshot.learnRadar : []) {
    if (!lr || !Array.isArray(lr.structuralRotFindings) || !lr.structuralRotFindings.length) continue;
    const canon = resolveCanonQuick(lr.canonicalRepoRoot || lr.repoRoot || '', fsImpl);
    out.push(...normalizeRuleRotFindings(adaptRawRotFindings(lr.structuralRotFindings), {
      repoRoot: lr.repoRoot || canon.canonicalRoot, canonicalRepoRoot: canon.canonicalRoot || lr.canonicalRepoRoot || lr.repoRoot || '',
      projectName: lr.projectName || '', projectId: lr.projectId || '',
    }));
  }
  return out;
}

export function extractSnapshotOrphans(snapshot, fsImpl = fs) {
  const out = [];
  for (const wt of Array.isArray(snapshot?.orphanWorktrees) ? snapshot.orphanWorktrees : []) {
    const wtPath = String(wt?.worktreePath || '').trim();
    if (!wtPath) continue;
    const canon = resolveCanonQuick(wt.canonicalRepoRoot || wt.repoRoot || '', fsImpl);
    const headSha = String(wt.headSha || '').trim();
    const fp = String(wt.fingerprint || wt.id || '').trim() || worktreeFingerprint(wtPath, headSha);
    out.push({
      id: fp, fingerprint: fp, repoRoot: wt.repoRoot || canon.canonicalRoot,
      canonicalRepoRoot: canon.canonicalRoot || wt.canonicalRepoRoot || wt.repoRoot || '',
      projectName: String(wt.projectName || (canon.canonicalRoot ? path.basename(canon.canonicalRoot) : '')).trim(),
      projectId: String(wt.projectId || '').trim(), worktreePath: wtPath,
      branch: String(wt.branch || '').trim(), headSha, mergeKind: wt.mergeKind === 'squash' ? 'squash' : 'merged',
    });
  }
  return out;
}

export function extractSnapshotStaleChats(snapshot, fsImpl = fs) {
  const out = [];
  for (const c of Array.isArray(snapshot?.staleChats) ? snapshot.staleChats : []) {
    const cid = String(c?.cid || '').trim();
    if (!cid) continue;
    const canon = resolveCanonQuick(c.canonicalRepoRoot || c.repoRoot || '', fsImpl);
    out.push({
      cid, fingerprint: String(c.fingerprint || '').trim() || chatFingerprint(cid),
      title: String(c.title || cid), reason: String(c.reason || 'stale'),
      repoRoot: c.repoRoot || canon.canonicalRoot, canonicalRepoRoot: canon.canonicalRoot || c.canonicalRepoRoot || c.repoRoot || '',
      projectName: String(c.projectName || (canon.canonicalRoot ? path.basename(canon.canonicalRoot) : '')).trim(),
      projectId: String(c.projectId || '').trim(), branch: String(c.branch || '').trim(),
      ageDays: Number(c.ageDays) || 0, updatedAtMs: Number(c.updatedAtMs) || 0,
    });
  }
  return out;
}
