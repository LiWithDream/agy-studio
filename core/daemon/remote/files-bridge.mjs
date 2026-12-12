/**
 * AGY Studio Remote Control — Sandboxed Host Directory Browser, Native Project Creator,
 * and File Upload/Download Target Resolver.
 * Zero third-party dependencies (Node >= 22 built-ins only).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getDownloadLimitBytes } from '../../../remote/shared/protocol.mjs';
import {
  ANTIGRAVITY_BRAIN_DIR,
  HOME,
  NATIVE_PROJECTS_DIR,
  UUID_RE,
  readJsonOrFallback,
  writeAtomicUtf8,
} from '../env.mjs';
import { isPathInsideDir, isSafeProjectDir, isSensitiveSourcePath } from '../projects.mjs';
import { extractNativeProjectFolderUris, getAuthorizedProjectDirs } from '../worktrees.mjs';
import { isSensitiveRepoPath } from './git-bridge.mjs';

export const MAX_DOWNLOAD_BYTES = getDownloadLimitBytes('agy');
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const MAX_DIR_ENTRIES = 120;

const SKIP_DIR_NAMES = new Set([
  '.git',
  'node_modules',
  '$recycle.bin',
  'system volume information',
  'windows',
  'program files',
  'program files (x86)',
  'programdata',
  'recovery',
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '__pycache__',
]);

const MIME_BY_EXT = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.ts': 'text/typescript; charset=utf-8',
  '.tsx': 'text/typescript; charset=utf-8',
  '.py': 'text/x-python; charset=utf-8',
  '.java': 'text/x-java-source; charset=utf-8',
  '.kt': 'text/plain; charset=utf-8',
  '.go': 'text/plain; charset=utf-8',
  '.rs': 'text/plain; charset=utf-8',
  '.c': 'text/plain; charset=utf-8',
  '.cpp': 'text/plain; charset=utf-8',
  '.h': 'text/plain; charset=utf-8',
  '.sh': 'text/plain; charset=utf-8',
  '.ps1': 'text/plain; charset=utf-8',
  '.sql': 'text/plain; charset=utf-8',
  '.zip': 'application/zip',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.7z': 'application/x-7z-compressed',
  '.apk': 'application/vnd.android.package-archive',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
});

export function inferMimeType(fileName) {
  const ext = path.extname(String(fileName || '')).toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

export function sanitizeUploadFileName(rawName) {
  const raw = String(rawName || '')
    .replace(/[\r\n\0]/g, '')
    .trim();
  const baseOnly = path.basename(raw.replace(/\\/g, '/'));
  let cleaned = baseOnly
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/^\.+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    cleaned = 'attachment.bin';
  }
  if (cleaned.length > 120) {
    const ext = path.extname(cleaned).slice(0, 16);
    const stem = cleaned.slice(0, Math.max(1, 120 - ext.length));
    cleaned = `${stem}${ext}`;
  }
  return cleaned;
}

function stripWinExtendedDrivePrefix(rawPath) {
  const s = String(rawPath || '').trim();
  if (/^[\\/]{2}\?[\\/][A-Za-z]:/.test(s)) return s.slice(4);
  return s;
}

export function isUncOrDevicePath(rawPath, { platform = process.platform } = {}) {
  const s = String(rawPath || '').trim();
  if (!s) return false;
  if (/^[\\/]{2}\?[\\/]UNC[\\/]/i.test(s)) return true;
  if (/^[\\/]{2}\?[\\/][A-Za-z]:/.test(s)) return false;
  if (/^[\\/]{2}/.test(s)) return true;
  if (/^file:\/\//i.test(s)) {
    if (/^file:\/\/\/[\\/]*\\|^file:\/\/localhost[\\/]{2}/i.test(s)) return true;
    try {
      const u = new URL(s);
      const host = String(u.hostname || '').trim().toLowerCase();
      if (host && host !== 'localhost') return true;
      const decodedPath = decodeURIComponent(u.pathname || '');
      if (/^\/\\|^\\/.test(decodedPath)) return true;
      if (/^[\\/]{2}/.test(decodedPath) && platform === 'win32') return true;
    } catch {
      return true;
    }
  }
  return false;
}

export function decodeFileUriOrPath(rawPath) {
  let s = String(rawPath || '').trim();
  if (!s || s.includes('\0') || s.length > 1024 || isUncOrDevicePath(s)) return '';
  if (/^file:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      let p = decodeURIComponent(u.pathname);
      if (process.platform === 'win32' && isUncOrDevicePath(p)) return '';
      if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(p)) {
        p = p.slice(1);
      }
      return path.resolve(stripWinExtendedDrivePrefix(p));
    } catch {
      return '';
    }
  }
  // Strip optional markdown line range suffix like #L10-L20
  s = stripWinExtendedDrivePrefix(s.replace(/#L\d+(?:-L?\d+)?$/i, '').trim());
  if (!s || isUncOrDevicePath(s)) return '';
  return path.isAbsolute(s) ? path.resolve(s) : s;
}

function toAntigravityFolderUri(absDir) {
  const url = pathToFileURL(path.resolve(absDir));
  let href = url.href.replace(/\/+$/, '');
  if (process.platform === 'win32') {
    href = href.replace(/^file:\/\/\/([A-Za-z]):/, (_, drive) => `file:///${drive.toLowerCase()}%3A`);
  }
  return href;
}

function detectGitDefaultBranch(absDir) {
  try {
    const headPath = path.join(absDir, '.git', 'HEAD');
    const st = fs.lstatSync(headPath);
    if (!st.isFile() || st.isSymbolicLink()) return 'main';
    const content = fs.readFileSync(headPath, 'utf8').trim();
    const m = /^ref:\s*refs\/heads\/([^\s]+)$/.exec(content);
    if (m && m[1]) return m[1].slice(0, 64);
  } catch {}
  return 'main';
}

const BLOCKED_SYSTEM_TOP_DIRS = new Set([
  '$recycle.bin',
  'system volume information',
  'recovery',
  'windows',
  'program files',
  'program files (x86)',
  'programdata',
]);

export function isBlockedSystemTopDir(absPath) {
  const raw = String(absPath || '').trim();
  if (isUncOrDevicePath(raw)) return true;
  const clean = stripWinExtendedDrivePrefix(raw);
  const norm = /^[A-Za-z]:[\\/]/.test(clean)
    ? clean.replace(/^[A-Za-z]:[\\/]+/, '')
    : path.resolve(clean).replace(/^[A-Za-z]:[\\/]+/, '').replace(/^\/+/, '');
  const firstSeg = norm.split(/[\\/]/)[0]?.toLowerCase() || '';
  return BLOCKED_SYSTEM_TOP_DIRS.has(firstSeg);
}

function isBlockedHomeDotPath(absPath, opts = {}) {
  const homeDir = path.resolve(stripWinExtendedDrivePrefix(opts.homeDir || HOME || os.homedir()));
  const realHome = bestEffortRealPath(homeDir);
  const homeCandidates = homeDir === realHome ? [homeDir] : [homeDir, realHome];
  const resolved = path.resolve(stripWinExtendedDrivePrefix(absPath));
  const realResolved = bestEffortRealPath(resolved);
  for (const cand of [resolved, realResolved]) {
    for (const h of homeCandidates) {
      if (isPathInsideDir(h, cand)) {
        const rel = path.relative(h, cand);
        const segs = rel.split(/[\\/]/).filter(Boolean);
        if (segs[0]?.startsWith('.') || segs.slice(0, -1).some((seg) => seg.startsWith('.'))) {
          return true;
        }
      }
    }
  }
  return false;
}

const EXTRA_BLOCKED_SYSTEM_PREFIXES = [
  '/proc',
  '/sys',
  '/dev',
  '/boot',
  '/root',
  '/var/log',
  '/private/var/log',
  '/var/root',
  '/private/var/root',
  '/var/db',
  '/private/var/db',
  '/var/run',
  '/private/var/run',
  '/var/spool',
  '/private/var/spool',
  'C:\\ProgramData',
];

function normCmpPath(p) {
  const resolved = path.resolve(String(p || ''));
  return process.platform === 'darwin' || process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function bestEffortRealPath(absPath) {
  const resolved = path.resolve(String(absPath || ''));
  try {
    return fs.realpathSync(resolved);
  } catch {}
  const suffix = [];
  let cur = resolved;
  while (cur && cur !== path.dirname(cur)) {
    try {
      const realBase = fs.realpathSync(cur);
      return suffix.length ? path.join(realBase, ...suffix.reverse()) : realBase;
    } catch {}
    suffix.push(path.basename(cur));
    cur = path.dirname(cur);
  }
  return resolved;
}

export function isBlockedRemoteDir(absDir, opts = {}) {
  const cleanDir = stripWinExtendedDrivePrefix(absDir);
  if (!cleanDir || isUncOrDevicePath(absDir) || !path.isAbsolute(cleanDir)) return true;
  const resolved = path.resolve(cleanDir);
  const realResolved = bestEffortRealPath(resolved);
  if (isSensitiveSourcePath(resolved) || isSensitiveSourcePath(realResolved)) {
    return true;
  }

  const homeDir = path.resolve(opts.homeDir || HOME || os.homedir());
  const realHome = bestEffortRealPath(homeDir);
  const homeCandidates = homeDir === realHome ? [homeDir] : [homeDir, realHome];

  const blockedExactOrSubtree = [
    ...EXTRA_BLOCKED_SYSTEM_PREFIXES,
    opts.brainDir || ANTIGRAVITY_BRAIN_DIR,
    opts.nativeProjectsDir || NATIVE_PROJECTS_DIR,
  ];
  for (const h of homeCandidates) {
    blockedExactOrSubtree.push(
      path.join(h, '.gemini'),
      path.join(h, 'Library'),
      path.join(h, 'AppData')
    );
  }

  for (const cand of [resolved, realResolved]) {
    if (isBlockedSystemTopDir(cand)) return true;
    const normCand = normCmpPath(cand);
    for (const blocked of blockedExactOrSubtree) {
      if (!blocked) continue;
      const normBlocked = normCmpPath(blocked);
      if (normCand === normBlocked || isPathInsideDir(normBlocked, normCand)) {
        return true;
      }
    }
    // Block any hidden dot-directory inside user HOME (e.g. ~/.config, ~/.docker, ~/.local)
    for (const h of homeCandidates) {
      if (isPathInsideDir(h, cand)) {
        const rel = path.relative(h, cand);
        const segs = rel.split(/[\\/]/).filter(Boolean);
        if (segs.some((seg) => seg.startsWith('.'))) {
          return true;
        }
      }
    }
  }
  return false;
}

function isHomeOrAncestorOfHome(absDir, opts = {}) {
  if (!absDir || !path.isAbsolute(absDir)) return true;
  const resolved = path.resolve(absDir);
  const realResolved = bestEffortRealPath(resolved);
  const homeDir = path.resolve(opts.homeDir || HOME || os.homedir());
  const realHome = bestEffortRealPath(homeDir);
  const homeCandidates = homeDir === realHome ? [homeDir] : [homeDir, realHome];
  for (const cand of [resolved, realResolved]) {
    const normCand = normCmpPath(cand);
    for (const h of homeCandidates) {
      if (normCand === normCmpPath(h) || isPathInsideDir(cand, h)) {
        return true;
      }
    }
  }
  return false;
}

export function isForbiddenProjectRoot(absDir, opts = {}) {
  return isBlockedRemoteDir(absDir, opts) || isHomeOrAncestorOfHome(absDir, opts);
}

function isDirBlockedForBrowse(absDir, opts = {}) {
  if (!absDir || !path.isAbsolute(absDir)) return true;
  const resolved = path.resolve(absDir);
  if (path.dirname(resolved) === resolved) {
    // Allow drive roots like C:\ or / for browsing top-level folders
    return false;
  }
  return isBlockedRemoteDir(resolved, opts);
}

function collectBrowseRoots(opts = {}) {
  const roots = [];
  const seen = new Set();
  const addRoot = (label, absPath) => {
    if (!absPath) return;
    const resolved = path.resolve(absPath);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) return;
    try {
      const st = fs.statSync(resolved);
      if (!st.isDirectory()) return;
      seen.add(key);
      roots.push({ label, path: resolved });
    } catch {}
  };

  const homeDir = opts.homeDir || HOME || os.homedir();
  const nativeProjectsDir = opts.nativeProjectsDir || NATIVE_PROJECTS_DIR;
  const projectDirs = Array.isArray(opts.authorizedDirs)
    ? opts.authorizedDirs
    : getAuthorizedProjectDirs({ nativeProjectsDir });

  // Add unique parent directories of existing projects first (most convenient!)
  for (const pd of projectDirs) {
    const parent = path.dirname(pd);
    if (parent && parent !== pd && !isDirBlockedForBrowse(parent, opts)) {
      addRoot(path.basename(parent) || parent, parent);
    }
  }

  addRoot('主目录 (~)', homeDir);
  addRoot('文档', path.join(homeDir, 'Documents'));
  addRoot('桌面', path.join(homeDir, 'Desktop'));

  if (process.platform === 'win32') {
    for (const letter of ['C', 'D', 'E', 'F']) {
      addRoot(`${letter}: 盘`, `${letter}:\\`);
    }
  } else {
    addRoot('根目录 (/)', '/');
  }

  return roots.slice(0, 12);
}

export function listHostDirectories(params = {}, opts = {}) {
  const roots = collectBrowseRoots(opts);
  const rawDir = typeof params?.dirPath === 'string' ? params.dirPath.trim() : '';
  const homeDir = opts.homeDir || HOME || os.homedir();
  const targetRaw = rawDir || (roots[0]?.path || homeDir);

  if (!targetRaw || targetRaw.includes('\0') || targetRaw.length > 512 || isUncOrDevicePath(targetRaw)) {
    throw Object.assign(new Error('invalid_dir_path'), { code: 'invalid_dir_path' });
  }
  const absDir = path.resolve(targetRaw);
  if (isDirBlockedForBrowse(absDir, opts)) {
    throw Object.assign(new Error('dir_path_forbidden'), { code: 'dir_path_forbidden' });
  }

  let st;
  try {
    st = fs.lstatSync(absDir);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw Object.assign(new Error('dir_not_found'), { code: 'dir_not_found' });
    }
    throw Object.assign(new Error('dir_access_denied'), { code: 'dir_access_denied' });
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw Object.assign(new Error('dir_not_found'), { code: 'dir_not_found' });
  }

  const realDir = fs.realpathSync(absDir);
  if (isDirBlockedForBrowse(realDir, opts)) {
    throw Object.assign(new Error('dir_path_forbidden'), { code: 'dir_path_forbidden' });
  }

  let rawEntries = [];
  try {
    rawEntries = fs.readdirSync(realDir, { withFileTypes: true });
  } catch {
    throw Object.assign(new Error('dir_access_denied'), { code: 'dir_access_denied' });
  }

  const entries = [];
  for (const ent of rawEntries) {
    if (entries.length >= MAX_DIR_ENTRIES) break;
    const name = String(ent.name || '');
    if (!name || name.startsWith('.')) continue;
    if (SKIP_DIR_NAMES.has(name.toLowerCase())) continue;
    if (!ent.isDirectory()) continue;
    const childPath = path.join(realDir, name);
    try {
      const childLst = fs.lstatSync(childPath);
      if (childLst.isSymbolicLink() || !childLst.isDirectory()) continue;
      if (isBlockedRemoteDir(childPath, opts)) continue;
      let isGitRepo = false;
      try {
        isGitRepo = fs.existsSync(path.join(childPath, '.git'));
      } catch {}
      entries.push({
        name,
        path: childPath,
        isGitRepo,
      });
    } catch {}
  }

  entries.sort((a, b) => {
    if (a.isGitRepo !== b.isGitRepo) return a.isGitRepo ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });

  const parentDir = path.dirname(realDir);
  const parentPath = parentDir && parentDir !== realDir ? parentDir : '';

  return {
    ok: true,
    currentPath: realDir,
    parentPath,
    canCreateHere: isSafeProjectDir(realDir) && !isForbiddenProjectRoot(realDir, opts),
    roots,
    entries,
  };
}

export function createHostProject(params = {}, opts = {}) {
  const rawName = typeof params?.name === 'string' ? params.name.replace(/[\r\n\0]+/g, ' ').trim() : '';
  const rawFolder = typeof params?.folderPath === 'string' ? params.folderPath.trim() : '';
  const rawSubdir = typeof params?.createSubdir === 'string' ? params.createSubdir.trim() : '';

  if (!rawName || rawName.length > 80) {
    throw Object.assign(new Error('invalid_project_name'), { code: 'invalid_project_name' });
  }
  if (!rawFolder || rawFolder.includes('\0') || rawFolder.length > 512 || isUncOrDevicePath(rawFolder)) {
    throw Object.assign(new Error('invalid_folder_path'), { code: 'invalid_folder_path' });
  }

  const baseAbs = path.resolve(rawFolder);
  if (isDirBlockedForBrowse(baseAbs, opts)) {
    throw Object.assign(new Error('folder_path_forbidden'), { code: 'folder_path_forbidden' });
  }

  let baseLst;
  try {
    baseLst = fs.lstatSync(baseAbs);
  } catch {
    throw Object.assign(new Error('folder_not_found'), { code: 'folder_not_found' });
  }
  if (baseLst.isSymbolicLink() || !baseLst.isDirectory()) {
    throw Object.assign(new Error('folder_not_found'), { code: 'folder_not_found' });
  }
  const baseReal = fs.realpathSync(baseAbs);
  if (isDirBlockedForBrowse(baseReal, opts)) {
    throw Object.assign(new Error('folder_path_forbidden'), { code: 'folder_path_forbidden' });
  }

  let targetDir = baseReal;
  if (rawSubdir) {
    if (
      rawSubdir.length > 80 ||
      rawSubdir === '.' ||
      rawSubdir === '..' ||
      rawSubdir.startsWith('.') ||
      /[<>:"/\\|?*\x00-\x1f]/.test(rawSubdir)
    ) {
      throw Object.assign(new Error('invalid_subdir_name'), { code: 'invalid_subdir_name' });
    }
    const candidate = path.join(baseReal, rawSubdir);
    if (!isPathInsideDir(baseReal, candidate) || !isSafeProjectDir(candidate) || isForbiddenProjectRoot(candidate, opts)) {
      throw Object.assign(new Error('folder_path_forbidden'), { code: 'folder_path_forbidden' });
    }
    try {
      const subSt = fs.lstatSync(candidate);
      if (subSt.isSymbolicLink() || !subSt.isDirectory()) {
        throw Object.assign(new Error('subdir_conflict'), { code: 'subdir_conflict' });
      }
    } catch (err) {
      if (err?.code === 'ENOENT') {
        fs.mkdirSync(candidate, { recursive: false });
      } else {
        throw err;
      }
    }
    targetDir = fs.realpathSync(candidate);
  }

  if (!isSafeProjectDir(targetDir) || isForbiddenProjectRoot(targetDir, opts)) {
    throw Object.assign(new Error('folder_path_forbidden'), { code: 'folder_path_forbidden' });
  }

  const nativeProjectsDir = opts.nativeProjectsDir || NATIVE_PROJECTS_DIR;
  fs.mkdirSync(nativeProjectsDir, { recursive: true });

  const id = crypto.randomUUID();
  const folderUri = toAntigravityFolderUri(targetDir);
  const defaultBranch = detectGitDefaultBranch(targetDir);

  const projectRecord = {
    id,
    name: rawName,
    projectResources: {
      resources: [
        {
          gitFolder: {
            folderUri,
            defaultBranch,
          },
        },
      ],
    },
    permissionGrants: {
      v2Migrated: true,
    },
    settings: {},
    isWorkspaceOnly: false,
  };

  const filePath = path.join(nativeProjectsDir, `${id}.json`);
  writeAtomicUtf8(filePath, `${JSON.stringify(projectRecord, null, 2)}\n`);

  return {
    ok: true,
    project: {
      id,
      name: rawName,
      folderPath: targetDir,
      folderUri,
      defaultBranch,
    },
  };
}

export function readNativeProjectsList(opts = {}) {
  const nativeProjectsDir = opts.nativeProjectsDir || NATIVE_PROJECTS_DIR;
  const out = [];
  try {
    const entries = fs.readdirSync(nativeProjectsDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isFile() || ent.isSymbolicLink() || !ent.name.endsWith('.json')) continue;
      const rec = readJsonOrFallback(path.join(nativeProjectsDir, ent.name), null);
      if (!rec || typeof rec !== 'object' || rec.archived) continue;
      const id = String(rec.id || ent.name.slice(0, -'.json'.length)).trim();
      const name = String(rec.name || rec.title || '').trim();
      if (!id || !name) continue;
      const uris = extractNativeProjectFolderUris(rec);
      out.push({
        id,
        name,
        folderPath: uris[0] ? decodeFileUriOrPath(uris[0]) : '',
      });
    }
  } catch {}
  return out;
}

function resolveAuthorizedRootForFile(realTarget, cascadeId, opts = {}) {
  const brainDir = opts.brainDir || ANTIGRAVITY_BRAIN_DIR;
  const nativeProjectsDir = opts.nativeProjectsDir || NATIVE_PROJECTS_DIR;

  // 1. Check conversation brain directory first (current conversation -> 'brain', other valid UUID brain -> 'brain-peer')
  try {
    const brainLst = fs.lstatSync(brainDir);
    if (!brainLst.isSymbolicLink() && brainLst.isDirectory()) {
      const brainReal = fs.realpathSync(brainDir);
      if (cascadeId && UUID_RE.test(cascadeId)) {
        try {
          const convoDir = path.join(brainReal, cascadeId);
          const convoLst = fs.lstatSync(convoDir);
          if (!convoLst.isSymbolicLink() && convoLst.isDirectory()) {
            const convoReal = fs.realpathSync(convoDir);
            if (isPathInsideDir(brainReal, convoReal) && isPathInsideDir(convoReal, realTarget)) {
              return { root: convoReal, scope: 'brain' };
            }
          }
        } catch {}
      }
      if (isPathInsideDir(brainReal, realTarget)) {
        const relFromBrain = path.relative(brainReal, realTarget);
        const segs = relFromBrain.split(/[\\/]/).filter(Boolean);
        const peerId = segs[0] || '';
        const underSystemGen = segs.slice(1).some((seg) => seg.startsWith('.'));
        if (UUID_RE.test(peerId) && !underSystemGen) {
          const peerDir = path.join(brainReal, peerId);
          const peerLst = fs.lstatSync(peerDir);
          if (!peerLst.isSymbolicLink() && peerLst.isDirectory()) {
            const peerReal = fs.realpathSync(peerDir);
            if (isPathInsideDir(brainReal, peerReal) && isPathInsideDir(peerReal, realTarget)) {
              return { root: peerReal, scope: 'brain-peer' };
            }
          }
        }
      }
    }
  } catch {}

  // 2. Check authorized project directories
  const projectDirs = Array.isArray(opts.authorizedDirs)
    ? opts.authorizedDirs
    : getAuthorizedProjectDirs({ nativeProjectsDir });

  for (const pd of projectDirs) {
    try {
      const pdReal = fs.realpathSync(pd);
      if (isPathInsideDir(pdReal, realTarget)) {
        return { root: pdReal, scope: 'project' };
      }
    } catch {}
  }

  // 3. Fallback: allow any readable non-system host path (enforced against OS system dirs & credentials below)
  return { root: path.dirname(realTarget), scope: 'host' };
}

export function resolveDownloadableFile(params = {}, opts = {}) {
  const cascadeId = typeof params?.cascadeId === 'string' ? params.cascadeId.trim() : '';
  if (cascadeId && !UUID_RE.test(cascadeId)) {
    throw Object.assign(new Error('invalid_cascade_id'), { code: 'invalid_cascade_id' });
  }
  const rawPath = typeof params?.filePath === 'string' ? params.filePath.trim() : '';
  if (!rawPath) {
    throw Object.assign(new Error('invalid_file_path'), { code: 'invalid_file_path' });
  }
  if (isUncOrDevicePath(rawPath)) {
    throw Object.assign(new Error('file_path_forbidden'), { code: 'file_path_forbidden' });
  }

  let candidateAbs = decodeFileUriOrPath(rawPath);
  if (!candidateAbs) {
    throw Object.assign(new Error('invalid_file_path'), { code: 'invalid_file_path' });
  }

  // If relative path and cascadeId given, resolve inside conversation brain dir
  if (!path.isAbsolute(candidateAbs)) {
    if (!cascadeId) {
      throw Object.assign(new Error('invalid_file_path'), { code: 'invalid_file_path' });
    }
    const brainDir = opts.brainDir || ANTIGRAVITY_BRAIN_DIR;
    candidateAbs = path.resolve(brainDir, cascadeId, candidateAbs);
  }

  let lst;
  try {
    lst = fs.lstatSync(candidateAbs);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw Object.assign(new Error('file_not_found'), { code: 'file_not_found' });
    }
    throw Object.assign(new Error('file_access_denied'), { code: 'file_access_denied' });
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw Object.assign(new Error('file_path_forbidden'), { code: 'file_path_forbidden' });
  }

  const realTarget = fs.realpathSync(candidateAbs);
  try {
    fs.accessSync(realTarget, fs.constants.R_OK);
  } catch {
    throw Object.assign(new Error('file_access_denied'), { code: 'file_access_denied' });
  }
  const authRoot = resolveAuthorizedRootForFile(realTarget, cascadeId, opts);
  const checkRelPath =
    authRoot.scope === 'host'
      ? realTarget.replace(/^[A-Za-z]:[\\/]+/, '')
      : path.relative(authRoot.root, realTarget);
  if (
    isSensitiveRepoPath(checkRelPath, realTarget) ||
    isSensitiveSourcePath(realTarget) ||
    (authRoot.scope !== 'brain' &&
      authRoot.scope !== 'brain-peer' &&
      (isBlockedRemoteDir(path.dirname(realTarget), opts) || isBlockedHomeDotPath(realTarget, opts)))
  ) {
    throw Object.assign(new Error('file_path_forbidden'), { code: 'file_path_forbidden' });
  }

  const maxBytes = Number.isInteger(opts.maxDownloadBytes) && opts.maxDownloadBytes > 0
    ? opts.maxDownloadBytes
    : MAX_DOWNLOAD_BYTES;
  if (lst.size > maxBytes) {
    throw Object.assign(new Error('file_too_large'), { code: 'file_too_large' });
  }

  const fileName = path.basename(realTarget);
  return {
    ok: true,
    absPath: realTarget,
    fileName,
    mimeType: inferMimeType(fileName),
    bytes: lst.size,
    scope: authRoot.scope,
  };
}

export function prepareUploadTarget(params = {}, opts = {}) {
  const cascadeId = typeof params?.cascadeId === 'string' ? params.cascadeId.trim() : '';
  if (!UUID_RE.test(cascadeId)) {
    throw Object.assign(new Error('invalid_cascade_id'), { code: 'invalid_cascade_id' });
  }
  const sizeBytes = Number(params?.sizeBytes);
  const maxBytes = Number.isInteger(opts.maxUploadBytes) && opts.maxUploadBytes > 0
    ? opts.maxUploadBytes
    : MAX_UPLOAD_BYTES;
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > maxBytes) {
    throw Object.assign(new Error('invalid_upload_size'), { code: 'invalid_upload_size' });
  }

  const brainDir = opts.brainDir || ANTIGRAVITY_BRAIN_DIR;
  fs.mkdirSync(brainDir, { recursive: true });
  const brainLst = fs.lstatSync(brainDir);
  if (brainLst.isSymbolicLink() || !brainLst.isDirectory()) {
    throw Object.assign(new Error('upload_dir_forbidden'), { code: 'upload_dir_forbidden' });
  }
  const brainReal = fs.realpathSync(brainDir);

  const convoDir = path.join(brainReal, cascadeId);
  if (!isPathInsideDir(brainReal, convoDir)) {
    throw Object.assign(new Error('upload_dir_forbidden'), { code: 'upload_dir_forbidden' });
  }
  fs.mkdirSync(convoDir, { recursive: true });
  const convoLst = fs.lstatSync(convoDir);
  if (convoLst.isSymbolicLink() || !convoLst.isDirectory()) {
    throw Object.assign(new Error('upload_dir_forbidden'), { code: 'upload_dir_forbidden' });
  }
  const convoReal = fs.realpathSync(convoDir);
  if (!isPathInsideDir(brainReal, convoReal)) {
    throw Object.assign(new Error('upload_dir_forbidden'), { code: 'upload_dir_forbidden' });
  }

  const uploadsDir = path.join(convoReal, 'uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });
  const upLst = fs.lstatSync(uploadsDir);
  if (upLst.isSymbolicLink() || !upLst.isDirectory()) {
    throw Object.assign(new Error('upload_dir_forbidden'), { code: 'upload_dir_forbidden' });
  }
  const uploadsReal = fs.realpathSync(uploadsDir);
  if (!isPathInsideDir(convoReal, uploadsReal)) {
    throw Object.assign(new Error('upload_dir_forbidden'), { code: 'upload_dir_forbidden' });
  }

  let safeName = sanitizeUploadFileName(params?.fileName);
  let destPath = path.join(uploadsReal, safeName);
  if (fs.existsSync(destPath)) {
    const ext = path.extname(safeName);
    const stem = ext ? safeName.slice(0, -ext.length) : safeName;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const tag = crypto.randomBytes(4).toString('hex');
      const candName = `${stem.slice(0, Math.max(1, 108 - ext.length))}_${tag}${ext}`;
      const candPath = path.join(uploadsReal, candName);
      if (!fs.existsSync(candPath)) {
        safeName = candName;
        destPath = candPath;
        break;
      }
    }
  }
  if (!isPathInsideDir(uploadsReal, destPath)) {
    throw Object.assign(new Error('upload_dir_forbidden'), { code: 'upload_dir_forbidden' });
  }

  const rawMime = typeof params?.mimeType === 'string' ? params.mimeType.trim().slice(0, 128) : '';
  const mimeType = rawMime && /^[a-z0-9.+-]+\/[a-z0-9.+-]+/i.test(rawMime) ? rawMime : inferMimeType(safeName);

  return {
    ok: true,
    destPath,
    fileName: safeName,
    mimeType,
    maxBytes: Math.min(maxBytes, Math.ceil(sizeBytes) + 64 * 1024),
  };
}
