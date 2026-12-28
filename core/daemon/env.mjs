/**
 * Core Daemon Environment, Paths, Atomic File I/O & Endpoint Discovery
 */
import { readJsonFile, renameWithWinRetry as renameAtomic, writeAtomicUtf8 as writeAtomic } from '../shared/fs-atomic.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { HOME, STATE_DIR, STUDIO_PREFS_FILE, ANTIGRAVITY_BRAIN_DIR, NATIVE_PROJECTS_DIR } from '../shared/state-paths.mjs';
export { HOME, STATE_DIR, STUDIO_PREFS_FILE, ANTIGRAVITY_BRAIN_DIR, NATIVE_PROJECTS_DIR };

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const CORE_DIR = path.resolve(__dirname, '..');
export const REPO_ROOT = path.resolve(__dirname, '..', '..');

/* Optional built-in node:sqlite (Node >= 22.5 / unflagged in >= 22.13) */
let loadedDatabaseSync = null;
try {
  const req = createRequire(import.meta.url);
  ({ DatabaseSync: loadedDatabaseSync } = req('node:sqlite'));
} catch {}
export const DatabaseSync = loadedDatabaseSync;

/* CLI arguments */
export const argv = process.argv.slice(2);
export const VERIFY_ONCE = argv.includes('--verify-once');
export const RUN_ONCE = VERIFY_ONCE || argv.includes('--once');
export const NO_CDP_BOOTSTRAP = process.env.ANTI_CLAUDE_NO_CDP_BOOTSTRAP === '1';

export function resolveArgValue(flag) {
  const idx = argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < argv.length) return argv[idx + 1];
  return null;
}

export const USER_DIR = path.resolve(
  resolveArgValue('--user-dir') || process.env.ANTI_CLAUDE_USER_DIR || path.join(STATE_DIR, 'user')
);
export const PID_FILE = path.join(STATE_DIR, 'daemon.pid');
export const STOP_SIGNAL_FILE = path.join(STATE_DIR, 'daemon-stop.signal');
export const DAEMON_LOG_FILE = path.join(STATE_DIR, 'daemon.log');
export const WIN_DAEMON_META_FILE = path.join(STATE_DIR, 'win-daemon-meta.json');
export const RELAUNCH_INTENT_FILE = path.join(STATE_DIR, 'relaunch-intent.json');
export const DAEMON_OPTIONS_FILE = path.join(STATE_DIR, 'daemon-options.json');
export const PENDING_HOST_SEED_FILE = path.join(STATE_DIR, 'pending-host-seed.json');
export const QUOTA_STATE_FILE = path.join(STATE_DIR, 'quota-state.json');
export const AUTO_COMPACT_REQUESTS_DIR = path.join(STATE_DIR, 'auto-compact-requests');
export const GIT_WORKFLOW_POLICY_FILE = path.join(STATE_DIR, 'git-workflow-policy.json');
export const GIT_WORKFLOW_EVENTS_FILE = path.join(STATE_DIR, 'git-workflow-events.json');
export const PROJECT_SUGGESTIONS_CONFIG_FILE = path.join(STATE_DIR, 'project-suggestions-config.json');
export const PROJECT_SUGGESTIONS_CACHE_DIR = path.join(STATE_DIR, 'project-suggestions-cache');
export const PLAN_DIGEST_CACHE_DIR = path.join(STATE_DIR, 'plan-digest-cache');
export const PROJECTS_REGISTRY_FILE = path.join(STATE_DIR, 'projects-registry.json');
export const CORE_BASE_CSS_FILE = path.join(CORE_DIR, 'base.css');
export const CORE_I18N_FILE = path.join(CORE_DIR, 'i18n.json');
export const CORE_RUNTIME_FILE = path.join(CORE_DIR, 'runtime.js');
export const PKG_FILE = path.join(REPO_ROOT, 'package.json');
export const GLOBAL_PLUGINS_DIR = path.resolve(
  process.env.ANTI_CLAUDE_PLUGINS_DIR || path.join(HOME, '.gemini', 'config', 'plugins')
);

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const DB_FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.db$/i;
export const PROJECT_RULE_BEGIN = '<!-- BEGIN anti-claude-project -->';
export const PROJECT_RULE_END = '<!-- END anti-claude-project -->';
export const PROJECT_META_REL = path.join('.anti-claude', 'project-context.json');
export const PROJECT_FILES_REL = path.join('.anti-claude', 'files');
export const SIDECARS_DIR = path.resolve(
  process.env.ANTI_CLAUDE_SIDECARS_DIR || path.join(HOME, '.gemini', 'config', 'sidecars')
);
export const GLOBAL_SKILLS_DIR = path.resolve(
  process.env.ANTI_CLAUDE_SKILLS_DIR || path.join(HOME, '.gemini', 'config', 'skills')
);
export const GLOBAL_AGENTS_DIR = path.resolve(
  process.env.ANTI_CLAUDE_AGENTS_DIR || path.join(HOME, '.gemini', 'config', 'agents')
);
export const RESERVED_AGENT_NAMES = new Set(['self', 'browser', 'research', 'deepagent', 'review-agent', 'image-generator']);
export const ALLOWED_AGENT_TOOLS = ['read_file', 'edit_file', 'write_file', 'run_command', 'manage_task', 'search_web'];
export const INLINE_TEXT_EXTS = new Set([
  '.md', '.markdown', '.txt', '.json', '.yaml', '.yml', '.toml', '.csv', '.tsv', '.xml',
  '.html', '.htm', '.css', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.go',
  '.rs', '.java', '.kt', '.swift', '.c', '.h', '.cpp', '.hpp', '.sql', '.sh', '.zsh',
  '.ini', '.conf', '.cfg', '.tex', '.rtf'
]);
export const MAX_INLINE_FILE_BYTES = 12 * 1024;
export const MAX_INLINE_TOTAL_BYTES = 18 * 1024;

/* Shared daemon runtime state maps & lifecycle hooks (breaks circular module dependencies) */
export const attachedTargets = new Map();
export const skippedNonHostTargets = new Map();
export const targetThemeModes = new Map();
export const fallbackBackoffUntil = new Map();
export const runtimeState = {
  activeRelaunchPromise: null, wakeMacBootstrap: null, shuttingDown: false,
  lastReachablePort: 0, syncFn: null,
};

export function statSig(p) {
  try {
    const st = fs.statSync(p, { throwIfNoEntry: false });
    return st ? `${st.size}:${Math.floor(st.mtimeMs)}` : 'missing';
  } catch { return 'missing'; }
}

export function readTextOrEmpty(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch { return ''; }
}

export function readJsonOrFallback(p, fallback) {
  return readJsonFile(p, fallback, fs, true);
}

export function resolveNow(opts = {}) {
  if (typeof opts?.now === 'function') return opts.now();
  return Number(opts?.now) > 0 ? Number(opts.now) : Date.now();
}

export function setBounded(map, key, val, max = 128) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > max) {
    const first = map.keys().next().value;
    if (first === undefined) break;
    map.delete(first);
  }
}

export function resolveAtomicWriteTarget(filePath) {
  try {
    const lst = fs.lstatSync(filePath);
    if (lst.isSymbolicLink()) {
      try { return fs.realpathSync(filePath); } catch {
        return path.resolve(path.dirname(filePath), fs.readlinkSync(filePath));
      }
    }
  } catch {}
  return filePath;
}

export function renameWithWinRetry(
  src, dst, { platform = process.platform, maxAttempts = 10, backoffMs = 20, renameFn = fs.renameSync } = {}
) {
  renameAtomic(src, dst, { platform, maxAttempts, backoffMs, renameFn, backoffFactor: 1.6 });
}

/**
 * Copy a file or directory recursively via readdirSync + copyFileSync (avoids Node 22 fs.cpSync EIO on Windows non-ASCII paths).
 */
export function copyPathRecursiveSync(src, dst, { force = true, filter = null, fsImpl = fs } = {}) {
  const realpathNative =
    (fsImpl.realpathSync && (fsImpl.realpathSync.native || fsImpl.realpathSync)) ||
    ((p) => path.resolve(p));
  const normCmp = (p) => (process.platform === 'win32' ? String(p).toLowerCase() : String(p));
  const safeReal = (p) => {
    try { return realpathNative(p); } catch { return path.resolve(p); }
  };
  const resolveWithExistingAncestor = (p) => {
    const abs = path.resolve(p);
    if (fsImpl.existsSync?.(abs)) return safeReal(abs);
    const tail = [];
    let cur = abs;
    while (cur) {
      if (fsImpl.existsSync?.(cur)) return path.join(safeReal(cur), ...tail);
      const parent = path.dirname(cur);
      if (parent === cur) break;
      tail.unshift(path.basename(cur));
      cur = parent;
    }
    return abs;
  };
  const assertNotSelfDescendant = (srcDir, dstDir) => {
    const srcKey = normCmp(resolveWithExistingAncestor(srcDir));
    const prefix = srcKey.endsWith(path.sep) ? srcKey : `${srcKey}${path.sep}`;
    const dstKey = normCmp(resolveWithExistingAncestor(dstDir));
    if (dstKey === srcKey || dstKey.startsWith(prefix)) {
      throw new Error(`cannot_copy_dir_into_self: ${srcDir} -> ${dstDir}`);
    }
  };

  const copyFileNode = (srcFile, dstFile) => {
    if (!force && fsImpl.existsSync?.(dstFile)) return;
    fsImpl.mkdirSync(path.dirname(dstFile), { recursive: true });
    const flags = force ? 0 : (fs.constants?.COPYFILE_EXCL ?? 1);
    try { fsImpl.copyFileSync(srcFile, dstFile, flags); } catch (err) {
      if (!force && err?.code === 'EEXIST') return;
      throw err;
    }
  };

  const copyDirNode = (srcDir, dstDir, visitedDirs) => {
    assertNotSelfDescendant(srcDir, dstDir);
    const dirKey = normCmp(safeReal(srcDir));
    if (visitedDirs.has(dirKey)) return;
    visitedDirs.add(dirKey);
    try {
      fsImpl.mkdirSync(dstDir, { recursive: true });
      const entries = fsImpl.readdirSync(srcDir, { withFileTypes: true });
      for (const ent of entries) {
        const name = typeof ent === 'string' ? ent : ent?.name;
        if (!name) continue;
        copyNode(path.join(srcDir, name), path.join(dstDir, name), visitedDirs);
      }
    } finally { visitedDirs.delete(dirKey); }
  };

  const copyNode = (curSrc, curDst, visitedDirs) => {
    if (typeof filter === 'function' && !filter(curSrc, curDst)) return;
    const lst = fsImpl.lstatSync(curSrc);
    if (!lst.isDirectory() && fsImpl.existsSync?.(curDst) && normCmp(safeReal(curSrc)) === normCmp(safeReal(curDst))) {
      return;
    }
    if (lst.isSymbolicLink()) {
      if (!force && fsImpl.existsSync?.(curDst)) return;
      if (typeof fsImpl.readlinkSync === 'function' && typeof fsImpl.symlinkSync === 'function') {
        try {
          const linkTarget = fsImpl.readlinkSync(curSrc);
          let winSymType;
          if (process.platform === 'win32') {
            try { if (fsImpl.statSync(curSrc).isDirectory()) winSymType = 'dir'; } catch {}
          }
          if (force) {
            try {
              fsImpl.lstatSync(curDst);
              fsImpl.rmSync(curDst, { recursive: true, force: true });
            } catch {}
          }
          fsImpl.mkdirSync(path.dirname(curDst), { recursive: true });
          if (winSymType) fsImpl.symlinkSync(linkTarget, curDst, winSymType);
          else fsImpl.symlinkSync(linkTarget, curDst);
          return;
        } catch {
          /* Fall through to dereferenced copy (e.g. Windows EPERM without symlink privilege) */
        }
      }
      const st = fsImpl.statSync(curSrc);
      if (st.isDirectory()) copyDirNode(curSrc, curDst, visitedDirs);
      else if (st.isFile()) copyFileNode(curSrc, curDst);
      return;
    }
    if (lst.isDirectory()) {
      copyDirNode(curSrc, curDst, visitedDirs);
      return;
    }
    if (lst.isFile()) {
      copyFileNode(curSrc, curDst);
    }
  };

  copyNode(src, dst, new Set());
}

/**
 * Determine whether a module was invoked directly as CLI entrypoint, normalizing Windows 8.3 short paths and drive-letter case.
 */
export function isDirectEntryExecution(
  importMetaUrl,
  argv1 = process.argv[1],
  { platform = process.platform, realpathFn = null, resolveFn = null } = {}
) {
  if (!argv1 || !importMetaUrl) return false;
  try {
    const realpathNative = realpathFn || fs.realpathSync.native || fs.realpathSync;
    const resolvePath = resolveFn || (platform === 'win32' ? path.win32.resolve : path.resolve);
    const norm = (p) => (platform === 'win32' ? String(p).toLowerCase() : String(p));
    const canonical = (p) => {
      try { return norm(realpathNative(p)); } catch { return norm(resolvePath(p)); }
    };
    let metaPath = String(importMetaUrl);
    if (metaPath.startsWith('file:')) {
      const raw = fileURLToPath(metaPath);
      metaPath =
        platform === 'win32' && /^\/[A-Za-z]:\//.test(raw) ? raw.slice(1).replace(/\//g, '\\') : raw;
    }
    return canonical(metaPath) === canonical(resolvePath(argv1));
  } catch { return false; }
}

let logTeeInstalled = false;

/** Tee console output to STATE_DIR/daemon.log on Windows (conhost --headless sets stdout.isTTY=true). */
export function installWinHeadlessLogTee({
  platform = process.platform, logFile = DAEMON_LOG_FILE, maxBytes = 512 * 1024,
  targetConsole = console, force = false,
} = {}) {
  const useGlobal = targetConsole === console;
  if ((!force && useGlobal && logTeeInstalled) || platform !== 'win32') return false;
  if (useGlobal) logTeeInstalled = true;
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    if (fs.existsSync(logFile)) {
      const st = fs.statSync(logFile);
      if (st.size > maxBytes) {
        const prev = `${logFile}.prev`;
        try { fs.rmSync(prev, { force: true }); } catch {}
        renameWithWinRetry(logFile, prev, { platform });
      }
    }
  } catch {}

  const appendLine = (level, args) => {
    try {
      const msg = args
        .map((a) => (a instanceof Error ? a.stack || a.message : typeof a === 'string' ? a : JSON.stringify(a)))
        .join(' ');
      fs.appendFileSync(logFile, `[${new Date().toISOString()}] [${level}] ${msg}\n`, 'utf8');
    } catch {}
  };

  for (const [method, level] of [ ['log', 'INFO'], ['warn', 'WARN'], ['error', 'ERROR'] ]) {
    const orig = typeof targetConsole[method] === 'function' ? targetConsole[method].bind(targetConsole) : () => {};
    targetConsole[method] = (...args) => {
      appendLine(level, args);
      return orig(...args);
    };
  }
  return true;
}

export function writeAtomicUtf8(filePath, content) {
  writeAtomic(resolveAtomicWriteTarget(filePath), content, { preserveMode: true, rename: renameWithWinRetry });
}

export function writeJsonAtomic(filePath, value) {
  writeAtomicUtf8(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export function isWsl() {
  if (process.platform !== 'linux') return false;
  try {
    return /microsoft|wsl/i.test(os.release()) || fs.existsSync('/proc/sys/fs/binfmt_misc/WSLInterop');
  } catch { return false; }
}

export function isUncPath(p) {
  const s = String(p || '');
  return s.startsWith('\\\\') || s.startsWith('//') || s.startsWith('/mnt/');
}

export function getDevToolsPortFile() {
  if (process.platform === 'darwin') {
    return path.join(HOME, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort');
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');
    return path.join(appData, 'Antigravity', 'DevToolsActivePort');
  }
  return path.join(HOME, '.config', 'Antigravity', 'DevToolsActivePort');
}

export function discoverEndpoints() {
  const endpoints = [];
  const defaultConvDir = path.join(HOME, '.gemini', 'antigravity', 'conversations');

  const channel = ['darwin', 'win32'].includes(process.platform) ? process.platform : 'linux';
  endpoints.push({ channel, portFile: getDevToolsPortFile(), fallbackPort: 9222, conversationsDir: defaultConvDir });
  if (channel === 'linux' && isWsl()) {
    try {
      const usersDir = '/mnt/c/Users';
      if (fs.existsSync(usersDir)) {
        for (const u of fs.readdirSync(usersDir)) {
          if (/^(Public|Default|Default User|All Users)$/i.test(u)) continue;
          const winPort = path.join(usersDir, u, 'AppData', 'Roaming', 'Antigravity', 'DevToolsActivePort');
          if (fs.existsSync(path.dirname(winPort))) {
            const winConv = path.join(usersDir, u, '.gemini', 'antigravity', 'conversations');
            endpoints.push({
              channel: `wsl:${u}`, portFile: winPort, fallbackPort: 9222,
              conversationsDir: fs.existsSync(winConv) ? winConv : defaultConvDir,
            });
          }
        }
      }
    } catch {}
  }
  return endpoints;
}

export function readPort(portFile) {
  try {
    if (!portFile || !fs.existsSync(portFile)) return 0;
    const first = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/)[0];
    const p = parseInt(first, 10);
    return p > 0 && p < 65536 ? p : 0;
  } catch { return 0; }
}
