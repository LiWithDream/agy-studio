/**
 * Shared filesystem paths, environment flags, and low-level I/O / process
 * primitives for AGY Studio's installer (`install.mjs`) and `core/install/*`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { renameWithWinRetry } from '../daemon/env.mjs';
import { stableWinNodePath } from '../daemon/win-service.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const REPO_ROOT = path.resolve(__dirname, '..', '..');
export const HOME = os.homedir();
export const GEMINI_DIR = path.join(HOME, '.gemini');
export const AGY_DIR = path.join(GEMINI_DIR, 'antigravity');
export const AGENTS_MD = path.join(GEMINI_DIR, 'AGENTS.md');
export const AGY_CLI_DIR = path.join(GEMINI_DIR, 'antigravity-cli');
export const AGY_CLI_SETTINGS_JSON = path.join(AGY_CLI_DIR, 'settings.json');
export const AGY_CLI_STATUSLINE_NAME = 'anti-claude-statusline.mjs';
export const AGY_CLI_STATUSLINE_FILE = path.join(AGY_CLI_DIR, AGY_CLI_STATUSLINE_NAME);

export const STATE_DIR = path.join(AGY_DIR, 'anti-claude');
export const USER_DIR = path.join(STATE_DIR, 'user');
export const STATE_FILE = path.join(STATE_DIR, 'install-state.json');
export const PID_FILE = path.join(STATE_DIR, 'daemon.pid');
export const PROJECTS_REGISTRY_FILE = path.join(STATE_DIR, 'projects-registry.json');
export const UI_PREFS_FILE = path.join(STATE_DIR, 'ui-prefs.json');
export const BACKUP_DIR = path.join(STATE_DIR, 'backup');
export const BASE_DIR = path.join(STATE_DIR, 'base');
export const INCOMING_DIR = path.join(STATE_DIR, 'incoming');
export const LOCAL_SAVE_DIR = path.join(STATE_DIR, 'local-saves');
export const SYNC_LOG_FILE = path.join(STATE_DIR, 'auto-sync.log');
export const LAUNCHD_LOG_FILE = path.join(STATE_DIR, 'launchd.log');
export const DAEMON_LOG_FILE = path.join(STATE_DIR, 'daemon.log');
export const CORE_DAEMON_SCRIPT = path.join(REPO_ROOT, 'core', 'daemon.mjs');
export const SIDECARS_DIR = path.join(GEMINI_DIR, 'config', 'sidecars');
export const PROJECT_RULE_BEGIN = '<!-- BEGIN anti-claude-project -->';
export const PROJECT_RULE_END = '<!-- END anti-claude-project -->';

/* Own LaunchAgent / background service identifiers */
export const DAEMON_LABEL = 'com.antigravity.anti-claude.daemon';
export const DAEMON_PLIST = path.join(HOME, 'Library', 'LaunchAgents', `${DAEMON_LABEL}.plist`);
export const AUTOSYNC_LABEL = 'com.antigravity.anti-claude.autosync';
export const AUTOSYNC_PLIST = path.join(HOME, 'Library', 'LaunchAgents', `${AUTOSYNC_LABEL}.plist`);
export const WIN_STOP_SIGNAL_FILE = path.join(STATE_DIR, 'daemon-stop.signal');
export const WIN_DAEMON_META_FILE = path.join(STATE_DIR, 'win-daemon-meta.json');

/* Legacy paths (v1, pre-rename claude-ux, and retired upstream theme-patch) — migrated & cleaned up automatically */
export const LEGACY_V2_STATE_DIR = path.join(AGY_DIR, 'claude-ux');
export const LEGACY_V2_STATE_FILE = path.join(LEGACY_V2_STATE_DIR, 'install-state.json');
export const LEGACY_THEME_PATCH_DIR = path.join(AGY_DIR, 'theme-patch');
export const LEGACY_THEME_USER_DIR = path.join(LEGACY_THEME_PATCH_DIR, 'user');
export const LEGACY_BACKUP_DIR = path.join(LEGACY_THEME_USER_DIR, '.backup-before-claude-ux');
export const LEGACY_SYNC_STATE_FILE = path.join(LEGACY_THEME_USER_DIR, '.claude-ux-sync-state.json');
export const LEGACY_SYNC_LOG_FILE = path.join(LEGACY_THEME_USER_DIR, 'auto-sync.log');
export const LEGACY_AUTOSYNC_LABEL = 'com.antigravity.claude-ux.autosync';
export const LEGACY_AUTOSYNC_PLIST = path.join(HOME, 'Library', 'LaunchAgents', `${LEGACY_AUTOSYNC_LABEL}.plist`);
export const LEGACY_THEME_DAEMON_LABEL = 'com.antigravity.theme';
export const LEGACY_THEME_DAEMON_PLIST = path.join(HOME, 'Library', 'LaunchAgents', `${LEGACY_THEME_DAEMON_LABEL}.plist`);
export const LEGACY_DAEMON_WRAPPER_FILE = path.join(AGY_DIR, 'scripts', 'antigravity-font-daemon.mjs');
export const LEGACY_AG2_SYNC_SCRIPT = path.join(AGY_DIR, 'scripts', 'sync-antigravity-2.mjs');

export const SELF_REPO = 'https://github.com/LiWithDream/agy-studio.git';
export const FAST_IO_RULE_BEGIN = '<!-- BEGIN agy-fast-io-pruned -->';
export const RULE_BEGIN = '<!-- BEGIN anti-claude -->';
export const RULE_END = '<!-- END anti-claude -->';
export const LEGACY_RULE_BEGIN = '<!-- BEGIN antigravity-claude-ux -->';
export const LEGACY_RULE_END = '<!-- END antigravity-claude-ux -->';
export const USER_LAYER_FILES = ['config.json', 'custom.css', 'custom.js', 'i18n.override.json'];
export const STUB_CONTENT = { 'custom.css': '/* user/custom.css */\n', 'custom.js': '/* user/custom.js */\n' };

export const REMOTE_CHECK_INTERVAL_MS = 11 * 3600 * 1000; // < launchd StartInterval (12h)
export const NO_NETWORK = process.env.ANTI_CLAUDE_NO_NETWORK === '1' || process.env.CLAUDE_UX_NO_NETWORK === '1';
export const NO_LAUNCHD = process.env.ANTI_CLAUDE_NO_LAUNCHD === '1' || process.env.CLAUDE_UX_NO_LAUNCHD === '1';
export const NO_CDP = process.env.ANTI_CLAUDE_NO_CDP === '1' || process.env.CLAUDE_UX_NO_CDP === '1';
export const NO_FONTS = process.env.ANTI_CLAUDE_NO_FONTS === '1' || process.env.CLAUDE_UX_NO_FONTS === '1';
export const NO_CLI = process.env.ANTI_CLAUDE_NO_CLI === '1' || process.env.CLAUDE_UX_NO_CLI === '1';
export const CDP_TIMEOUT_MS = Number(process.env.ANTI_CLAUDE_CDP_TIMEOUT_MS || process.env.CLAUDE_UX_CDP_TIMEOUT_MS) || 5000;
export const STATE_SCHEMA = 2;

export function readTextSafe(p) {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}

export function readJsonSafe(p, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return arguments.length >= 2 ? fallback : null;
  }
}

export function readProcessCommandLineSync(pid) {
  if (process.platform === 'linux') {
    try {
      const raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      if (raw) return raw.replace(/\0+/g, ' ').trim();
    } catch {}
  }
  if (process.platform === 'win32') {
    try {
      const ps = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; (Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`;
      return execFileSync(
        'powershell',
        ['-NoProfile', '-Command', ps],
        { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
      ).trim();
    } catch {
      return '';
    }
  }
  try {
    return execFileSync('ps', ['-ww', '-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
  } catch {
    return '';
  }
}

/** Check whether `pid` is alive and its command line matches our core daemon entrypoint. */
export function isMatchingDaemonPid(
  pid,
  pattern = /(?:^|[\\/ "'])daemon\.mjs(?:\s|$|["'])|anti-claude[\\/]+core[\\/]+daemon\.mjs/i,
  { commandReader = readProcessCommandLineSync, killProbe = process.kill } = {}
) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0 || num === process.pid) return false;
  try {
    killProbe(num, 0);
  } catch {
    return false;
  }
  const cmd = String(commandReader(num) || '');
  return Boolean(cmd && pattern.test(cmd));
}

export function resolveAtomicWriteTarget(p) {
  try {
    const lst = fs.lstatSync(p);
    if (lst.isSymbolicLink()) {
      try {
        return fs.realpathSync(p);
      } catch {
        return path.resolve(path.dirname(p), fs.readlinkSync(p));
      }
    }
  } catch {}
  return p;
}

export function writeFileAtomic(p, content) {
  const target = resolveAtomicWriteTarget(p);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  let prevMode = null;
  try {
    const st = fs.statSync(target, { throwIfNoEntry: false });
    if (st && st.isFile()) prevMode = st.mode & 0o777;
  } catch {}
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, content, prevMode !== null ? { encoding: 'utf8', mode: prevMode } : 'utf8');
    if (prevMode !== null) {
      try {
        fs.chmodSync(tmp, prevMode);
      } catch {}
    }
    renameWithWinRetry(tmp, target);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    throw err;
  }
}

export function writeJsonAtomic(p, obj) {
  writeFileAtomic(p, `${JSON.stringify(obj, null, 2)}\n`);
}

export function sha256Text(t) {
  return t === null || t === undefined ? '' : crypto.createHash('sha256').update(t).digest('hex');
}

export function sha256File(p) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  } catch {
    return '';
  }
}

export function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function appendSyncLog(msg) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const line = `[${new Date().toISOString()}] ${msg}`;
    const prev = readTextSafe(SYNC_LOG_FILE);
    const lines = prev ? prev.trim().split('\n').slice(-199) : [];
    lines.push(line);
    writeFileAtomic(SYNC_LOG_FILE, `${lines.join('\n')}\n`);
  } catch {}
}

export function removeDirIfEmpty(dirPath) {
  try {
    if (fs.existsSync(dirPath) && fs.readdirSync(dirPath).length === 0) {
      fs.rmdirSync(dirPath);
    }
  } catch {}
}

export function sleepSync(ms) {
  if (ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

export function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
}

export function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

/** Prefer a version-independent node path so `brew upgrade node` does not break LaunchAgents or plugin hooks. */
export function stableNodePath(
  execPath = process.execPath,
  { platform = process.platform, fsImpl = fs } = {}
) {
  if (platform === 'win32') {
    return stableWinNodePath(execPath);
  }
  const candidates = ['/opt/homebrew/bin/node', '/usr/local/bin/node'];
  let realExec = execPath;
  try {
    realExec = fsImpl.realpathSync(execPath);
  } catch {}
  for (const c of candidates) {
    try {
      if (fsImpl.realpathSync(c) === realExec) return c;
    } catch {}
  }
  if (/\/Cellar\/node(@[\d.]+)?\//.test(execPath)) {
    for (const c of candidates) if (fsImpl.existsSync(c)) return c;
  }
  return execPath;
}
