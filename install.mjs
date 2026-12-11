#!/usr/bin/env node
/**
 * Standalone AGY Studio installer, daemon manager, updater, and uninstaller (Node.js >= 22).
 *
 * Commands:
 *   node install.mjs install [--cli] [--cli-only] [--no-cli] [--no-cli-statusline] [--no-auto-update] [--no-step-unlock] [--no-agents-rule] [--overwrite-local]
 *   node install.mjs sync-upgrade [--force] [--overwrite-local]
 *   node install.mjs auto-update-on | auto-update-off
 *   node install.mjs doctor
 *   node install.mjs sync-fonts
 *   node install.mjs uninstall          Idempotent: a second run is a no-op
 *
 * Installs runtime files and stores backups under ~/.gemini/antigravity/anti-claude/.
 * Legacy theme installations are retired during install or sync-upgrade.
 * Exit codes: 0 = ok / partial (see "status"), 1 = failed.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { copyPathRecursiveSync, isDirectEntryExecution } from './core/daemon/env.mjs';
import { buildWinStartupVbs, getWinAntigravityFingerprint } from './core/daemon/win-service.mjs';
import {
  AGY_CLI_STATUSLINE_NAME,
  AGY_DIR,
  AGENTS_MD,
  BACKUP_DIR,
  BASE_DIR,
  CDP_TIMEOUT_MS,
  CORE_DAEMON_SCRIPT,
  DAEMON_LOG_FILE,
  FAST_IO_RULE_BEGIN,
  GEMINI_DIR,
  HOME,
  INCOMING_DIR,
  LAUNCHD_LOG_FILE,
  LEGACY_AUTOSYNC_PLIST,
  LEGACY_BACKUP_DIR,
  LEGACY_RULE_BEGIN,
  LEGACY_RULE_END,
  LEGACY_SYNC_LOG_FILE,
  LEGACY_THEME_DAEMON_PLIST,
  LEGACY_THEME_PATCH_DIR,
  LEGACY_V2_STATE_DIR,
  LEGACY_V2_STATE_FILE,
  LOCAL_SAVE_DIR,
  NO_CDP,
  NO_CLI,
  NO_FONTS,
  NO_LAUNCHD,
  NO_NETWORK,
  PID_FILE,
  PROJECT_RULE_BEGIN,
  PROJECT_RULE_END,
  PROJECTS_REGISTRY_FILE,
  REMOTE_CHECK_INTERVAL_MS,
  RULE_BEGIN,
  RULE_END,
  SIDECARS_DIR,
  STATE_DIR,
  STATE_FILE,
  STUB_CONTENT,
  SYNC_LOG_FILE,
  UI_PREFS_FILE,
  USER_DIR,
  USER_LAYER_FILES,
  WIN_DAEMON_META_FILE,
  WIN_STOP_SIGNAL_FILE,
  appendSyncLog,
  clone,
  deepEqual,
  isMatchingDaemonPid,
  isPlainObject,
  readJsonSafe,
  readTextSafe,
  removeDirIfEmpty,
  sha256Text,
  stableNodePath,
  writeFileAtomic,
  writeJsonAtomic,
} from './core/install/paths.mjs';
import {
  buildCliStatusLineCommand,
  detectAntigravityCli,
  installCliLayer,
  restoreCliLayer,
} from './core/install/cli-layer.mjs';
import { loadState, newState, retireLegacyThemePatch, saveState } from './core/install/state.mjs';
import {
  disableCoreDaemon,
  disableMacAutoUpdateAgent,
  enableMacAutoUpdateAgent,
  ensureCoreDaemon,
  inspectAutoUpdateAgent,
  inspectCoreDaemon,
} from './core/install/service.mjs';

export { buildCliStatusLineCommand, buildWinStartupVbs, isMatchingDaemonPid, stableNodePath };

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const AGY_STATE_PBTXT = path.join(AGY_DIR, 'antigravity_state.pbtxt');
const AGY_CONFIG_JSON = path.join(GEMINI_DIR, 'config', 'config.json');

// Generic helpers

/**
 * 3-way JSON merge: base = template we deployed last time, local = live file, remote = new template.
 * User changes (local vs base) always win; template changes the user did not touch are applied.
 */
export function threeWayMergeJson(base, local, remote) {
  if (deepEqual(local, base)) return clone(remote);
  if (deepEqual(remote, base)) return clone(local);
  if (!isPlainObject(base) || !isPlainObject(local) || !isPlainObject(remote)) return clone(local);
  const out = {};
  const keys = [...new Set([...Object.keys(remote), ...Object.keys(local)])];
  for (const k of keys) {
    const inB = Object.prototype.hasOwnProperty.call(base, k);
    const inL = Object.prototype.hasOwnProperty.call(local, k);
    const inR = Object.prototype.hasOwnProperty.call(remote, k);
    if (inB && !inL) continue;
    if (inB && !inR) {
      if (inL && !deepEqual(local[k], base[k])) out[k] = clone(local[k]);
      continue;
    }
    if (!inB) {
      if (inL && inR) out[k] = threeWayMergeJson({}, local[k], remote[k]);
      else out[k] = clone(inL ? local[k] : remote[k]);
      continue;
    }
    out[k] = threeWayMergeJson(base[k], local[k], remote[k]);
  }
  return out;
}

/** Parse the last top-level JSON object printed to stdout. */
export function parseTrailingJson(text) {
  if (!text) return null;
  const s = String(text);
  const starts = [];
  if (s.startsWith('{')) starts.push(0);
  for (let i = s.indexOf('\n{'); i !== -1; i = s.indexOf('\n{', i + 1)) starts.push(i + 1);
  for (let j = starts.length - 1; j >= 0; j--) {
    try {
      return JSON.parse(s.slice(starts[j]).trim());
    } catch {}
  }
  return null;
}

export function compareSemver(a, b) {
  const pa = String(a || '0').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '0').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

export function shouldCheckRemote(sync, { now = Date.now(), force = false, appChanged = false } = {}) {
  if (force || appChanged) return true;
  const last = Number(sync && sync.lastRemoteCheckAt) || 0;
  return now - last >= REMOTE_CHECK_INTERVAL_MS;
}

function finalize(report, { critical = [], warnings = [] } = {}) {
  const status = critical.length ? 'failed' : warnings.length ? 'partial' : 'ok';
  const out = Object.assign({ ok: status === 'ok', status }, report);
  if (critical.length) out.errors = critical;
  if (warnings.length) out.warnings = warnings;
  console.log(JSON.stringify(out, null, 2));
  if (status === 'failed') process.exitCode = 1;
  return out;
}

// Environment probes
export function getAntigravityAppFingerprint() {
  if (process.platform === 'darwin') {
    const plist = '/Applications/Antigravity.app/Contents/Info.plist';
    const asar = '/Applications/Antigravity.app/Contents/Resources/app.asar';
    let version = 'unknown';
    try {
      version = execFileSync('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', plist], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore']
      }).trim();
    } catch {}
    let asarSig = 'missing';
    let changedAtMs = 0;
    try {
      const st = fs.statSync(asar);
      changedAtMs = Math.max(st.mtimeMs, st.ctimeMs);
      asarSig = `${st.size}:${Math.floor(st.mtimeMs)}`;
    } catch {}
    return { version, asarSig, changedAtMs, sig: `${version}|${asarSig}` };
  }
  if (process.platform === 'win32') {
    return getWinAntigravityFingerprint({ home: HOME });
  }
  return { version: 'unknown', asarSig: 'unknown', changedAtMs: 0, sig: process.platform };
}

function getDevToolsPortFile() {
  if (process.platform === 'darwin') {
    return path.join(HOME, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort');
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');
    return path.join(appData, 'Antigravity', 'DevToolsActivePort');
  }
  return path.join(HOME, '.config', 'Antigravity', 'DevToolsActivePort');
}

function getUserFontsDir() {
  if (process.platform === 'darwin') return path.join(HOME, 'Library', 'Fonts');
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
    return path.join(localAppData, 'Microsoft', 'Windows', 'Fonts');
  }
  return path.join(HOME, '.local', 'share', 'fonts');
}

function checkFontsInstalled() {
  const dir = getUserFontsDir();
  try {
    const files = fs.readdirSync(dir);
    return {
      dir,
      hasAnthropicSans: files.some((f) => /AnthropicSans/i.test(f)),
      hasAnthropicSerif: files.some((f) => /AnthropicSerif/i.test(f))
    };
  } catch {
    return { dir, hasAnthropicSans: false, hasAnthropicSerif: false };
  }
}

function syncFontsFromLocalClaudeApp(state = null) {
  if (process.platform !== 'darwin') return { synced: false, reason: 'not_macos' };
  const claudeFontsDir = '/Applications/Claude.app/Contents/Resources/fonts';
  if (!fs.existsSync(claudeFontsDir)) return { synced: false, reason: 'claude_app_not_installed' };
  const destDir = getUserFontsDir();
  fs.mkdirSync(destDir, { recursive: true });
  const copied = [];
  for (const name of fs.readdirSync(claudeFontsDir)) {
    if (/^Anthropic.*\.(ttf|otf)$/i.test(name)) {
      const dst = path.join(destDir, name);
      if (!fs.existsSync(dst)) {
        fs.copyFileSync(path.join(claudeFontsDir, name), dst);
        copied.push(name);
      }
    }
  }
  if (state && copied.length > 0) {
    const prev = Array.isArray(state.fontsCopied) ? state.fontsCopied : [];
    state.fontsCopied = Array.from(new Set([...prev, ...copied]));
  }
  return { synced: true, copied, note: 'Fonts are copied from your own local Claude.app for personal use only.' };
}

// Source validation & git self-pull
const JSON_INVALID = Symbol('json_invalid');

export function validateSourceRoot(root = __dirname) {
  const problems = [];
  for (const rel of ['install.mjs', 'core/daemon.mjs', 'core/runtime.js', 'user/custom.js', 'cli/statusline.mjs']) {
    let targetRel = rel;
    let abs = path.join(root, rel);
    if (rel === 'user/custom.js' && !fs.existsSync(abs) && fs.existsSync(path.join(root, 'user', 'src', 'entry.mjs'))) {
      targetRel = 'user/src/entry.mjs';
      abs = path.join(root, targetRel);
    }
    if (!fs.existsSync(abs)) {
      problems.push(`${rel}: missing`);
      continue;
    }
    try {
      execFileSync(process.execPath, ['--check', abs], { stdio: 'pipe', windowsHide: true });
    } catch (err) {
      problems.push(`${targetRel}: ${String(err.stderr || err.message).split('\n')[0]}`);
    }
  }
  for (const rel of ['core/i18n.json', 'user/config.json', 'user/i18n.override.json']) {
    const parsed = readJsonSafe(path.join(root, rel), JSON_INVALID);
    if (parsed === JSON_INVALID || !isPlainObject(parsed)) {
      problems.push(`${rel}: invalid or missing JSON object`);
    }
  }
  if (!fs.existsSync(path.join(root, 'core', 'base.css'))) problems.push('core/base.css missing');
  return { ok: problems.length === 0, problems };
}

function pullSelfRepoIfGit() {
  if (!fs.existsSync(path.join(__dirname, '.git'))) return { pulled: false, reason: 'not_git_checkout' };
  try {
    const headShort = () => execFileSync('git', ['-C', __dirname, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim();
    const headFull = () => execFileSync('git', ['-C', __dirname, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim();
    const beforeHead = headShort();
    const beforeFullHead = headFull();
    execFileSync('git', ['-C', __dirname, 'pull', '--ff-only', '--quiet'], { stdio: 'pipe', timeout: 20000, windowsHide: true });
    const afterHead = headShort();
    return { pulled: true, updated: beforeHead !== afterHead, beforeHead, beforeFullHead, afterHead };
  } catch (err) {
    return { pulled: false, error: String(err?.stderr || err?.message || err).split('\n')[0] };
  }
}

function rollbackSelfRepo(targetSha) {
  if (!targetSha || !/^[0-9a-f]{7,40}$/i.test(targetSha)) return false;
  try {
    execFileSync('git', ['-C', __dirname, 'reset', '--hard', targetSha], { stdio: 'pipe', timeout: 10000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

// Live CDP (with per-request deadline and close/error handling)
function rankCdpPageTarget(t) {
  const url = String(t?.url || '');
  const title = String(t?.title || '');
  if (url.startsWith('vscode-file://')) return 0;
  if (/Antigravity/i.test(title) || /workbench|jetski/i.test(url)) return 1;
  if (url.includes('127.0.0.1:')) return 2;
  if (url.includes('localhost:')) return 3;
  return 9;
}

export async function withCdpPage(fn, { timeoutMs = CDP_TIMEOUT_MS } = {}) {
  if (NO_CDP) return { ok: false, reason: 'cdp_disabled', appRunning: false };
  const raw = readTextSafe(getDevToolsPortFile());
  if (!raw) return { ok: false, reason: 'app_not_running', appRunning: false };
  const [port] = raw.trim().split(/\r?\n/);
  if (!port) return { ok: false, reason: 'empty_port' };

  let candidates = [];
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
    const list = await res.json();
    candidates = (Array.isArray(list) ? list : [])
      .filter(
        (x) =>
          x &&
          x.type === 'page' &&
          x.webSocketDebuggerUrl &&
          !String(x.url || '').startsWith('devtools://') &&
          !String(x.title || '').includes('Launchpad') &&
          rankCdpPageTarget(x) < 9
      )
      .sort((a, b) => rankCdpPageTarget(a) - rankCdpPageTarget(b));
  } catch (err) {
    return { ok: false, reason: String(err?.message || err) };
  }
  if (!candidates.length) return { ok: false, reason: 'main_page_not_found' };

  let lastResult = { ok: false, reason: 'main_page_not_found' };
  for (let idx = 0; idx < candidates.length; idx++) {
    const target = candidates[idx];
    let ws;
    try {
      ws = new WebSocket(target.webSocketDebuggerUrl);
      const pending = new Map();
      let closedReason = null;
      const failAll = (reason) => {
        closedReason = closedReason || reason;
        for (const [, p] of pending) p.reject(new Error(reason));
        pending.clear();
      };
      ws.addEventListener('message', (ev) => {
        let d;
        try {
          d = JSON.parse(ev.data);
        } catch {
          return;
        }
        const p = pending.get(d.id);
        if (p) {
          pending.delete(d.id);
          p.resolve(d);
        }
      });
      ws.addEventListener('close', () => failAll('ws_closed'));
      ws.addEventListener('error', () => failAll('ws_error'));

      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('ws_open_timeout')), 2500);
        ws.addEventListener('open', () => (clearTimeout(t), resolve()), { once: true });
        ws.addEventListener('close', () => (clearTimeout(t), reject(new Error('ws_closed'))), { once: true });
        ws.addEventListener('error', () => (clearTimeout(t), reject(new Error('ws_error'))), { once: true });
      });

      let nextId = 1;
      const send = (method, params = {}) =>
        new Promise((resolve, reject) => {
          if (closedReason) return reject(new Error(closedReason));
          const id = nextId++;
          const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error('cdp_timeout'));
          }, timeoutMs);
          pending.set(id, {
            resolve: (v) => (clearTimeout(timer), resolve(v)),
            reject: (e) => (clearTimeout(timer), reject(e))
          });
          try {
            ws.send(JSON.stringify({ id, method, params }));
          } catch (err) {
            pending.delete(id);
            clearTimeout(timer);
            reject(err);
          }
        });
      lastResult = await fn(send);
      if (lastResult?.ok || lastResult?.reason !== 'pref_store_not_found' || idx === candidates.length - 1) {
        return lastResult;
      }
    } catch (err) {
      lastResult = { ok: false, reason: String(err?.message || err) };
      if (idx === candidates.length - 1) return lastResult;
    } finally {
      try {
        ws?.close();
      } catch {}
    }
  }
  return lastResult;
}

/** Read (and optionally set) Antigravity preference values through the live React pref store. */
export async function cdpPrefs(setMap, extraKeys = []) {
  const keys = Array.from(new Set([
    'project4kMode',
    'verboseConversationSteps',
    ...(Array.isArray(extraKeys) ? extraKeys : []),
    ...Object.keys(setMap || {}),
  ]));
  const pageFn = async function (keys, setMap) {
    let prefStore = null;
    for (const el of document.querySelectorAll('#root *')) {
      const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
      if (!key) continue;
      for (let f = el[key]; f && !prefStore; f = f.return) {
        for (let d = f.dependencies?.firstContext; d; d = d.next) {
          const v = d.memoizedValue;
          if (v && typeof v.getState === 'function') {
            const st = v.getState();
            if (st && typeof st.setPrefValue === 'function' && typeof st.getPrefValue === 'function') {
              prefStore = v;
              break;
            }
          }
        }
      }
      if (prefStore) break;
    }
    if (!prefStore) return { found: false };
    const read = () => Object.fromEntries(keys.map((k) => [k, prefStore.getState().getPrefValue(k)]));
    const before = read();
    if (setMap) {
      for (const [k, v] of Object.entries(setMap)) await prefStore.getState().setPrefValue(k, v);
    }
    return { found: true, before, after: read() };
  };
  return withCdpPage(async (send) => {
    const r = await send('Runtime.evaluate', {
      expression: `(${pageFn.toString()})(${JSON.stringify(keys)}, ${JSON.stringify(setMap || null)})`,
      awaitPromise: true,
      returnByValue: true
    });
    if (r.error) return { ok: false, reason: `cdp_error: ${r.error.message || JSON.stringify(r.error)}` };
    if (r.result?.exceptionDetails) {
      const ex = r.result.exceptionDetails;
      return { ok: false, reason: `eval_exception: ${ex.exception?.description || ex.text || 'unknown'}` };
    }
    const v = r.result?.result?.value;
    if (!v || !v.found) return { ok: false, reason: 'pref_store_not_found' };
    const applied = !setMap || Object.entries(setMap).every(([k, val]) => v.after[k] === val);
    return { ok: applied, reason: applied ? undefined : 'pref_not_applied', before: v.before, after: v.after };
  });
}

// Legacy step-stream rollback (host config files are strictly read-only now)
/**
 * LEGACY_HOST_FILE_RESTORE_ALLOWLIST
 * Rollback-only helper for pre-v2.0 `install-state.json` records where older
 * installers wrote `antigravity_state.pbtxt` or `~/.gemini/config/config.json`.
 * New installs and upgrades never write either host file; scheduled for removal in 3.x.
 */
async function revertStepUnlock(state) {
  const settings = state.settings || {};
  const out = { live: null, files: [] };
  const recorded = Boolean(settings.live?.captured || settings.pbtxt?.changed || settings.verbose?.changed);
  if (settings.legacyUnknown && !recorded) {
    out.note = 'installed by v1, previous settings unknown: step settings left as-is';
    return out;
  }
  const liveBefore = settings.live?.captured ? settings.live.before : null;
  const restoreLive = {};
  if (liveBefore) {
    for (const [k, v] of Object.entries(liveBefore)) {
      if (v !== undefined && v !== null) restoreLive[k] = v;
    }
  }
  if (Object.keys(restoreLive).length) out.live = await cdpPrefs(restoreLive);

  if (settings.pbtxt?.changed && fs.existsSync(AGY_STATE_PBTXT)) {
    const content = fs.readFileSync(AGY_STATE_PBTXT, 'utf8');
    if (/product_skin:\s*PRODUCT_SKIN_DEVELOPER/.test(content)) {
      writeFileAtomic(AGY_STATE_PBTXT, content.replace(/product_skin:\s*PRODUCT_SKIN_DEVELOPER/g, `product_skin: ${settings.pbtxt.before}`));
      out.files.push('pbtxt_restored');
    }
  }
  if (settings.verbose?.changed && fs.existsSync(AGY_CONFIG_JSON)) {
    const cfg = readJsonSafe(AGY_CONFIG_JSON, null);
    if (cfg?.userSettings && cfg.userSettings.verboseConversationSteps === true) {
      if (settings.verbose.hadKey) cfg.userSettings.verboseConversationSteps = settings.verbose.before;
      else delete cfg.userSettings.verboseConversationSteps;
      writeJsonAtomic(AGY_CONFIG_JSON, cfg);
      out.files.push('verbose_restored');
    }
  }
  return out;
}

// AGENTS.md rule
function findMarkedRuleSpan(text) {
  for (const [bTag, eTag] of [
    [RULE_BEGIN, RULE_END],
    [LEGACY_RULE_BEGIN, LEGACY_RULE_END]
  ]) {
    const begin = text.indexOf(bTag);
    const end = begin !== -1 ? text.indexOf(eTag, begin) : -1;
    if (begin !== -1 && end > begin) return { begin, end: end + eTag.length };
  }
  return null;
}

function retireLegacyAgentsMdRule() {
  return removeAgentsMdRule() ? 'retired_legacy_block' : 'absent_respected';
}

function removeAgentsMdRule() {
  const existing = readTextSafe(AGENTS_MD);
  if (!existing) return false;
  const span = findMarkedRuleSpan(existing);
  if (!span) return false;
  let tail = existing.slice(span.end);
  tail = tail.replace(/^\s*(?:---\s*)?/, '');
  const head = existing.slice(0, span.begin);
  writeFileAtomic(AGENTS_MD, (head + tail).replace(/^\s+/, ''));
  return true;
}

// User layer deploy / restore (`~/.gemini/antigravity/anti-claude/user/`)
function deployFile(f, text, state) {
  writeFileAtomic(path.join(USER_DIR, f), text);
  writeFileAtomic(path.join(BASE_DIR, f), text);
  state.files[f].deployedSha = sha256Text(text);
  fs.rmSync(path.join(INCOMING_DIR, f), { force: true });
}

function installUserLayer(state, { sourceRoot = __dirname, overwriteLocal = false } = {}) {
  fs.mkdirSync(USER_DIR, { recursive: true });
  const result = { created: [], updated: [], merged: [], conflicts: [], unchanged: [] };
  for (const f of USER_LAYER_FILES) {
    const src = path.join(sourceRoot, 'user', f);
    const srcText = readTextSafe(src);
    if (srcText === null) continue;
    const dst = path.join(USER_DIR, f);
    const localText = readTextSafe(dst);
    let entry = state.files[f];

    if (!entry) {
      const bakPath = path.join(BACKUP_DIR, f);
      const baseText = readTextSafe(path.join(BASE_DIR, f));
      const bakAlreadyExists = fs.existsSync(bakPath);
      if (bakAlreadyExists || baseText !== null) {
        /* Never overwrite an existing pre-install backup or treat our own deployed base as a user backup */
        entry = state.files[f] = {
          existedBefore: bakAlreadyExists,
          deployedSha: baseText !== null ? sha256Text(baseText) : ''
        };
      } else {
        if (localText !== null) {
          fs.mkdirSync(BACKUP_DIR, { recursive: true });
          fs.writeFileSync(bakPath, localText, 'utf8');
        }
        entry = state.files[f] = { existedBefore: localText !== null, deployedSha: '' };
        deployFile(f, srcText, state);
        result.created.push(f);
        continue;
      }
    }
    if (localText === null) {
      deployFile(f, srcText, state);
      result.updated.push(f);
      continue;
    }
    if (localText === srcText) {
      if (readTextSafe(path.join(BASE_DIR, f)) !== srcText) deployFile(f, srcText, state);
      result.unchanged.push(f);
      continue;
    }
    const baseText = readTextSafe(path.join(BASE_DIR, f));
    const localUntouched = baseText !== null ? localText === baseText : sha256Text(localText) === entry.deployedSha;
    if (localUntouched) {
      deployFile(f, srcText, state);
      result.updated.push(f);
      continue;
    }
    if (overwriteLocal) {
      writeFileAtomic(path.join(LOCAL_SAVE_DIR, `${new Date().toISOString().replace(/[:.]/g, '-')}-${f}`), localText);
      deployFile(f, srcText, state);
      result.updated.push(`${f} (local edits saved to local-saves/)`);
      continue;
    }
    if (f.endsWith('.json') && baseText !== null) {
      try {
        const merged = threeWayMergeJson(JSON.parse(baseText), JSON.parse(localText), JSON.parse(srcText));
        const mergedText = `${JSON.stringify(merged, null, 2)}\n`;
        if (mergedText !== localText) writeFileAtomic(dst, mergedText);
        writeFileAtomic(path.join(BASE_DIR, f), srcText);
        entry.deployedSha = sha256Text(mergedText);
        result.merged.push(f);
        continue;
      } catch {}
    }
    if (baseText === srcText) {
      result.unchanged.push(`${f} (local edits kept)`);
      continue;
    }
    writeFileAtomic(path.join(INCOMING_DIR, f), srcText);
    result.conflicts.push(f);
  }
  return result;
}

function restoreUserLayer(state, saveDir) {
  const out = { restored: [], removed: [], stubbed: [], kept: [], savedLocalEdits: [] };
  for (const f of USER_LAYER_FILES) {
    const entry = state.files?.[f];
    if (!entry) continue;
    const dst = path.join(USER_DIR, f);
    const cur = readTextSafe(dst);
    const base = readTextSafe(path.join(BASE_DIR, f));
    const hasEdits =
      cur !== null &&
      (base !== null ? cur !== base : Boolean(entry.deployedSha) ? sha256Text(cur) !== entry.deployedSha : true);
    if (hasEdits) {
      fs.mkdirSync(saveDir, { recursive: true });
      fs.writeFileSync(path.join(saveDir, f), cur, 'utf8');
      out.savedLocalEdits.push(path.join(saveDir, f));
    }
    const bak = path.join(BACKUP_DIR, f);
    if (entry.existedBefore === true && fs.existsSync(bak)) {
      fs.mkdirSync(USER_DIR, { recursive: true });
      fs.copyFileSync(bak, dst);
      out.restored.push(f);
    } else if (entry.existedBefore === false) {
      fs.rmSync(dst, { force: true });
      out.removed.push(f);
    } else if (STUB_CONTENT[f]) {
      writeFileAtomic(dst, STUB_CONTENT[f]);
      out.stubbed.push(f);
    } else {
      out.kept.push(f);
    }
  }
  return out;
}

function preservePreviousLocalSaves(saveDir) {
  const preserved = [];
  if (!fs.existsSync(LOCAL_SAVE_DIR)) return preserved;
  try {
    const entries = fs.readdirSync(LOCAL_SAVE_DIR);
    if (!entries.length) return preserved;
    const targetSubdir = path.join(saveDir, 'local-saves');
    fs.mkdirSync(targetSubdir, { recursive: true });
    for (const name of entries) {
      const src = path.join(LOCAL_SAVE_DIR, name);
      const dst = path.join(targetSubdir, name);
      copyPathRecursiveSync(src, dst);
      preserved.push(dst);
    }
  } catch {}
  return preserved;
}

function cleanupUninstallExtras(state) {
  const fontsRemoved = [];
  if (Array.isArray(state?.fontsCopied) && state.fontsCopied.length > 0) {
    const fontsDir = getUserFontsDir();
    for (const fname of state.fontsCopied) {
      if (typeof fname !== 'string' || !/^Anthropic.*\.(ttf|otf)$/i.test(path.basename(fname))) continue;
      const fp = path.join(fontsDir, path.basename(fname));
      if (fs.existsSync(fp)) {
        try {
          fs.rmSync(fp, { force: true });
          fontsRemoved.push(fp);
        } catch {}
      }
    }
  }

  const sidecarsRemoved = [];
  if (fs.existsSync(SIDECARS_DIR)) {
    try {
      for (const entry of fs.readdirSync(SIDECARS_DIR, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const scDir = path.join(SIDECARS_DIR, entry.name);
        const sc = readJsonSafe(path.join(scDir, 'sidecar.json'), null);
        if (sc?.created_by === 'anti-claude' || typeof sc?.anti_claude_project_dir === 'string') {
          fs.rmSync(scDir, { recursive: true, force: true });
          sidecarsRemoved.push(entry.name);
        }
      }
    } catch {}
  }

  const projectsCleaned = [];
  const reg = readJsonSafe(PROJECTS_REGISTRY_FILE, null);
  if (Array.isArray(reg?.dirs)) {
    for (const rawDir of reg.dirs) {
      if (typeof rawDir !== 'string' || !path.isAbsolute(rawDir) || !fs.existsSync(rawDir)) continue;
      const agentsPath = path.join(rawDir, 'AGENTS.md');
      const existing = readTextSafe(agentsPath);
      let touched = false;
      if (existing) {
        const bIdx = existing.indexOf(PROJECT_RULE_BEGIN);
        const eIdx = bIdx !== -1 ? existing.indexOf(PROJECT_RULE_END, bIdx) : -1;
        if (bIdx !== -1 && eIdx > bIdx) {
          let before = existing.slice(0, bIdx).replace(/\s+$/, '');
          let after = existing.slice(eIdx + PROJECT_RULE_END.length).replace(/^\s+/, '');
          if (!before) after = after.replace(/^---(?:\r?\n)+/, '').replace(/^---\s*$/, '').replace(/^\s+/, '');
          else if (!after) before = before.replace(/(?:\r?\n)+---$/, '').replace(/\s+$/, '');
          const rest = [before, after].filter(Boolean).join('\n\n').trim();
          if (rest) writeFileAtomic(agentsPath, `${rest}\n`);
          else fs.rmSync(agentsPath, { force: true });
          touched = true;
        }
      }
      const acDir = path.join(rawDir, '.anti-claude');
      if (fs.existsSync(acDir)) {
        try {
          fs.rmSync(acDir, { recursive: true, force: true });
          touched = true;
        } catch {}
      }
      if (touched) projectsCleaned.push(rawDir);
    }
  }

  return { fontsRemoved, sidecarsRemoved, projectsCleaned };
}

function runLiveVerify() {
  const fakeEnv = process.env.ANTI_CLAUDE_FAKE_VERIFY_OK ?? process.env.FAKE_VERIFY_OK;
  if (NO_CDP && fakeEnv === undefined) {
    return { ok: true, skipped: 'cdp_disabled' };
  }
  if (!fs.existsSync(CORE_DAEMON_SCRIPT)) {
    return { ok: false, reason: 'core_daemon_missing' };
  }
  let stdout = '';
  let exitStatus = 0;
  const env = Object.assign({}, process.env);
  if (fakeEnv !== undefined) env.ANTI_CLAUDE_FAKE_VERIFY_OK = String(fakeEnv);
  try {
    stdout = execFileSync(process.execPath, [CORE_DAEMON_SCRIPT, '--verify-once', '--user-dir', USER_DIR], {
      encoding: 'utf8',
      timeout: 20000,
      windowsHide: true,
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch (err) {
    stdout = String(err?.stdout || '');
    exitStatus = typeof err?.status === 'number' ? err.status : -1;
    if (!stdout) return { ok: false, exitStatus, reason: String(err?.message || err).split('\n')[0] };
  }
  const parsed = parseTrailingJson(stdout);
  if (!parsed) return { ok: false, exitStatus, reason: 'verify_output_unparseable' };
  const ok = exitStatus === 0 && parsed.ok === true;
  return {
    ok,
    exitStatus,
    themeStyle: parsed.themeStyle ?? null,
    customStyle: parsed.customStyle ?? null,
    reachable: parsed.live?.reachable ?? null,
    reason: ok ? undefined : parsed.live?.reachable === false ? 'app_not_running_or_unreachable' : 'verify_reported_not_ok'
  };
}

function runLiveTeardownOnce() {
  if (NO_CDP || !fs.existsSync(CORE_DAEMON_SCRIPT)) return { skipped: true };
  const tmpTeardownDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-claude-teardown-'));
  try {
    fs.writeFileSync(path.join(tmpTeardownDir, 'config.json'), JSON.stringify({ enabled: false }), 'utf8');
    execFileSync(process.execPath, [CORE_DAEMON_SCRIPT, '--once', '--user-dir', tmpTeardownDir], {
      timeout: 8000,
      windowsHide: true,
      stdio: 'ignore'
    });
    return { ok: true };
  } catch {
    return { ok: false };
  } finally {
    fs.rmSync(tmpTeardownDir, { recursive: true, force: true });
  }
}

// Commands
async function cmdDoctor() {
  const state = readJsonSafe(STATE_FILE, null);
  const pbtxt = readTextSafe(AGY_STATE_PBTXT) || '';
  const cfg = readJsonSafe(AGY_CONFIG_JSON, null);
  const agentsRaw = readTextSafe(AGENTS_MD) || '';
  const incoming = fs.existsSync(INCOMING_DIR) ? fs.readdirSync(INCOMING_DIR) : [];
  const daemon = inspectCoreDaemon();
  const agent = inspectAutoUpdateAgent();
  const antigravityCli = detectAntigravityCli();
  const pkgVersion = readJsonSafe(path.join(__dirname, 'package.json'), {})?.version || null;
  const legacyThemePatchPresent = fs.existsSync(LEGACY_THEME_PATCH_DIR) || fs.existsSync(LEGACY_THEME_DAEMON_PLIST);
  const mode = state
    ? state.options?.desktop === false
      ? 'cli-only'
      : state.options?.cli
        ? 'desktop+cli'
        : 'desktop'
    : null;
  const warnings = [];
  if (daemon.installed && daemon.nodeExists === false) warnings.push('core daemon LaunchAgent points to a missing node binary: run `install` again');
  if (daemon.installed && daemon.scriptExists === false) warnings.push('core daemon LaunchAgent points to a missing core/daemon.mjs');
  if (agent.installed && !agent.nodeExists) warnings.push('auto-update LaunchAgent points to a missing node binary: run auto-update-on again');
  if (agent.installed && !agent.scriptExists) warnings.push('auto-update LaunchAgent points to a missing install.mjs');
  if (incoming.length) warnings.push(`template updates held back because of local edits: ${incoming.join(', ')} (see ${INCOMING_DIR})`);
  if (!state && (fs.existsSync(LEGACY_V2_STATE_FILE) || fs.existsSync(LEGACY_BACKUP_DIR))) {
    warnings.push('legacy claude-ux install detected: run `install` once to migrate the install state to anti-claude');
  }
  if (legacyThemePatchPresent) {
    warnings.push('legacy theme-patch installation detected: run `install` once to migrate customizations and retire theme-patch');
  }
  if (agent.legacyPlist) warnings.push('legacy claude-ux LaunchAgent detected: run `install` or `auto-update-on` to migrate to com.antigravity.anti-claude.autosync');
  const fp = getAntigravityAppFingerprint();
  return finalize(
    {
      platform: process.platform,
      node: process.version,
      version: pkgVersion,
      mode,
      antigravityAppVersion: fp.version,
      ...(fp.exePath ? { antigravityAppExe: fp.exePath } : {}),
      antigravityCli,
      coreEngine: {
        standalone: true,
        scriptExists: fs.existsSync(CORE_DAEMON_SCRIPT),
        userDir: USER_DIR,
        daemon
      },
      legacyThemePatchPresent,
      installState: state ? { installedAt: state.installedAt, options: state.options, files: Object.keys(state.files || {}) } : null,
      userLayerInstalled: (readTextSafe(path.join(USER_DIR, 'custom.js')) || '').includes('__agClaudeUxDispose'),
      autoUpdate: agent,
      lastSync: state?.sync || null,
      fonts: checkFontsInstalled(),
      developerStepSkinUnlocked: pbtxt.includes('PRODUCT_SKIN_DEVELOPER'),
      verboseConversationSteps: cfg?.userSettings?.verboseConversationSteps ?? null,
      agentsRuleConfigured: agentsRaw.includes(FAST_IO_RULE_BEGIN)
    },
    { warnings }
  );
}

async function cmdInstall(flags) {
  const critical = [];
  const warnings = [];
  const validation = validateSourceRoot();
  if (!validation.ok) {
    return finalize({ validation }, { critical: ['source validation failed, nothing deployed'] });
  }

  const cliOnly = flags.has('--cli-only');
  const explicitCli = flags.has('--cli') || cliOnly;
  const noCli = flags.has('--no-cli') || (NO_CLI && !explicitCli);
  const antigravityCli = detectAntigravityCli();

  const existingState = loadState();
  const desktopAlreadyInstalled = Boolean(
    existingState &&
      (existingState.options?.desktop === true || Object.keys(existingState.files || {}).length > 0)
  );
  const wasPureCliOnly = Boolean(existingState && existingState.options?.desktop === false && !desktopAlreadyInstalled);
  const state = existingState || newState();

  /* Keep installed component state separate from single-invocation `--cli-only` scope so an existing
     Desktop installation stays upgradable by `sync-upgrade` even after `install --cli-only`. */
  if (cliOnly) {
    state.options.desktop = desktopAlreadyInstalled;
  } else {
    state.options.desktop = true;
  }
  state.options.cli = !noCli && (explicitCli || antigravityCli.detected || Boolean(existingState?.options?.cli && !flags.has('--no-cli')));

  if (flags.has('--no-cli-statusline')) state.options.cliStatusLine = false;
  else if (flags.has('--cli-statusline') || state.options.cliStatusLine === undefined) state.options.cliStatusLine = true;

  if (flags.has('--no-step-unlock')) state.options.stepUnlock = false;
  else if (flags.has('--step-unlock') || (!cliOnly && wasPureCliOnly)) state.options.stepUnlock = true;
  else if (cliOnly && !desktopAlreadyInstalled) state.options.stepUnlock = false;

  if (flags.has('--no-agents-rule')) state.options.agentsRule = false;
  else if (flags.has('--agents-rule')) state.options.agentsRule = true;

  if (flags.has('--no-auto-update')) state.options.autoUpdate = false;
  else if (flags.has('--auto-update') || (!cliOnly && wasPureCliOnly)) state.options.autoUpdate = true;
  else if (cliOnly && !desktopAlreadyInstalled) state.options.autoUpdate = false;

  if (cliOnly) {
    const cliLayer = installCliLayer(state, { overwriteLocal: flags.has('--overwrite-local'), allowSettingsEnable: true });
    if (cliLayer.error) critical.push(`cli layer deploy failed: ${cliLayer.error}`);
    if (cliLayer.settings?.error) warnings.push(`cli settings (${cliLayer.settings.path}): ${cliLayer.settings.error}`);
    if (cliLayer.conflict) {
      warnings.push(`local edits kept, new version saved to ${INCOMING_DIR}: ${AGY_CLI_STATUSLINE_NAME} (use --overwrite-local to replace)`);
    }
    const ruleStatus = state.options.agentsRule ? retireLegacyAgentsMdRule() : 'disabled_by_option';
    state.sync = Object.assign({}, state.sync, { cliVersion: antigravityCli.version, lastAppliedAt: Date.now() });
    saveState(state);
    return finalize(
      { mode: desktopAlreadyInstalled ? 'desktop+cli' : 'cli-only', scope: 'cli-only', antigravityCli: detectAntigravityCli(), cliLayer, ruleStatus },
      { critical, warnings }
    );
  }

  /* Migrate any user overrides from legacy theme-patch/user and retire upstream theme-patch */
  const legacyMigration = retireLegacyThemePatch(state);
  if (legacyMigration.backupDir) {
    warnings.push(`standalone theme-patch archived to ${legacyMigration.backupDir}`);
  }

  const fontsBefore = checkFontsInstalled();
  const fontSync = fontsBefore.hasAnthropicSans || NO_FONTS ? null : syncFontsFromLocalClaudeApp(state);

  let layer;
  try {
    layer = installUserLayer(state, { overwriteLocal: flags.has('--overwrite-local') });
  } catch (err) {
    saveState(state);
    return finalize({}, { critical: [`user layer deploy failed: ${err?.message || err}`] });
  }
  if (layer.conflicts.length) warnings.push(`local edits kept, new versions saved to ${INCOMING_DIR}: ${layer.conflicts.join(', ')} (use --overwrite-local to replace)`);
  saveState(state);

  const coreDaemon = ensureCoreDaemon({ createShortcut: !flags.has('--no-shortcut') });
  if (!coreDaemon.ok) warnings.push(`core daemon: ${coreDaemon.reason}`);
  else if (coreDaemon.fallbackDetached) {
    warnings.push(`core daemon fell back to detached process (no launchd KeepAlive): ${coreDaemon.launchctlNote || 'launchctl failed'}`);
  }

  const stepUnlock = { skipped: state.options.stepUnlock ? 'host_files_read_only' : 'disabled_by_option' };
  const ruleStatus = state.options.agentsRule ? retireLegacyAgentsMdRule() : 'disabled_by_option';

  let cliLayer = { skipped: noCli ? 'disabled_by_option' : 'agy_cli_not_detected' };
  if (state.options.cli) {
    cliLayer = installCliLayer(state, { overwriteLocal: flags.has('--overwrite-local'), allowSettingsEnable: true });
    if (cliLayer.error) warnings.push(`cli layer: ${cliLayer.error}`);
    if (cliLayer.settings?.error) warnings.push(`cli settings (${cliLayer.settings.path}): ${cliLayer.settings.error}`);
    if (cliLayer.conflict) {
      warnings.push(`local edits kept, new version saved to ${INCOMING_DIR}: ${AGY_CLI_STATUSLINE_NAME} (use --overwrite-local to replace)`);
    }
  }

  const verify = runLiveVerify();
  if (!verify.ok) warnings.push(`live verify: ${verify.reason}`);

  const fp = getAntigravityAppFingerprint();
  state.sync = Object.assign({}, state.sync, { appVersion: fp.version, appSig: fp.sig, cliVersion: antigravityCli.version, lastAppliedAt: Date.now() });
  saveState(state);

  let autoUpdate = { skipped: true };
  if (state.options.autoUpdate && process.platform === 'darwin') {
    autoUpdate = enableMacAutoUpdateAgent();
    if (!autoUpdate.ok && autoUpdate.reason !== 'launchd_disabled') warnings.push(`auto-update: ${autoUpdate.reason}`);
  } else if (!state.options.autoUpdate) {
    autoUpdate = disableMacAutoUpdateAgent();
  }

  return finalize(
    {
      mode: state.options.cli ? 'desktop+cli' : 'desktop',
      antigravityVersion: fp.version,
      antigravityCli: detectAntigravityCli(),
      legacyMigration,
      fontSync,
      userLayer: layer,
      cliLayer,
      coreDaemon,
      stepUnlock,
      ruleStatus,
      autoUpdate,
      verify
    },
    { critical, warnings }
  );
}

async function cmdSyncUpgrade(flags) {
  const force = flags.has('--force');
  const afterPull = flags.has('--after-pull');
  const state = loadState();
  if (!state) return finalize({ noop: true, reason: 'not_installed' });

  const isDesktop = state.options?.desktop !== false;
  const fp = isDesktop ? getAntigravityAppFingerprint() : { version: 'none', sig: 'cli-only', changedAtMs: 0 };
  if (isDesktop && fp.changedAtMs > 0 && Date.now() - fp.changedAtMs < 12000) {
    await new Promise((r) => setTimeout(r, 4500));
  }
  const warnings = [];
  const appChanged = isDesktop && state.sync?.appSig !== fp.sig;
  const now = Date.now();

  let selfPull = { skipped: true };
  if (!afterPull && !NO_NETWORK && shouldCheckRemote(state.sync, { now, force, appChanged })) {
    state.sync = Object.assign({}, state.sync, { lastRemoteCheckAt: now });
    selfPull = pullSelfRepoIfGit();
    if (selfPull.error) warnings.push(`self pull: ${selfPull.error}`);
    if (selfPull.updated) {
      const v = validateSourceRoot();
      if (!v.ok) {
        const rolledBack = rollbackSelfRepo(selfPull.beforeFullHead);
        saveState(state);
        return finalize(
          { selfPull, rolledBack, validation: v },
          {
            critical: [
              rolledBack
                ? 'pulled code failed validation; repository rolled back to previous healthy commit'
                : 'pulled code failed validation; automatic git rollback failed, inspect repository'
            ]
          }
        );
      }
      state.sync.lastRemoteCheckOk = true;
      saveState(state);
      const args = [path.join(__dirname, 'install.mjs'), 'sync-upgrade', '--after-pull', ...[...flags].filter((f) => f !== '--after-pull')];
      try {
        execFileSync(process.execPath, args, { stdio: 'inherit', timeout: 180000 });
      } catch (err) {
        process.exitCode = typeof err?.status === 'number' ? err.status : 1;
      }
      return null;
    }
    state.sync.lastRemoteCheckOk = !selfPull.error;
  }

  const validation = validateSourceRoot();
  if (!validation.ok) {
    saveState(state);
    return finalize({ validation }, { critical: ['source validation failed; live files left untouched'] });
  }

  let cliLayer = { skipped: 'disabled_by_option' };
  if (state.options?.cli) {
    cliLayer = installCliLayer(state, { overwriteLocal: flags.has('--overwrite-local'), allowSettingsEnable: false });
    if (cliLayer.error) warnings.push(`cli layer: ${cliLayer.error}`);
    if (cliLayer.settings?.error) warnings.push(`cli settings (${cliLayer.settings.path}): ${cliLayer.settings.error}`);
    if (cliLayer.conflict) warnings.push(`local edits kept, new version in ${INCOMING_DIR}: ${AGY_CLI_STATUSLINE_NAME}`);
  }

  const ruleStatus = state.options.agentsRule ? retireLegacyAgentsMdRule() : 'disabled_by_option';

  if (!isDesktop) {
    const antigravityCli = detectAntigravityCli();
    state.sync = Object.assign({}, state.sync, { cliVersion: antigravityCli.version, lastAppliedAt: now });
    saveState(state);
    const summary = `sync-upgrade | mode=cli-only | agyCli=${antigravityCli.version || 'unknown'} | remoteChecked=${!selfPull.skipped} | cliScript=${cliLayer.script || 'skipped'}`;
    appendSyncLog(summary);
    return finalize({ mode: 'cli-only', summary, selfPull, cliLayer, ruleStatus }, { warnings });
  }

  const legacyMigration = retireLegacyThemePatch(state);
  const layer = installUserLayer(state, { overwriteLocal: flags.has('--overwrite-local') });
  if (layer.conflicts.length) warnings.push(`local edits kept, new versions in ${INCOMING_DIR}: ${layer.conflicts.join(', ')}`);

  const coreDaemon = ensureCoreDaemon({ createShortcut: !flags.has('--no-shortcut') });
  if (!coreDaemon.ok) warnings.push(`core daemon: ${coreDaemon.reason}`);
  else if (coreDaemon.fallbackDetached) {
    warnings.push(`core daemon fell back to detached process (no launchd KeepAlive): ${coreDaemon.launchctlNote || 'launchctl failed'}`);
  }

  const stepUnlock = {
    skipped: appChanged ? (state.options.stepUnlock ? 'host_files_read_only' : 'disabled_by_option') : 'app_unchanged'
  };
  if (state.options.autoUpdate && process.platform === 'darwin' && !NO_LAUNCHD && fs.existsSync(LEGACY_AUTOSYNC_PLIST)) {
    enableMacAutoUpdateAgent();
  }

  let verify = { skipped: true };
  const changed = layer.created.length + layer.updated.length + layer.merged.length > 0;
  if (force || appChanged || afterPull || changed || legacyMigration.removedDir) {
    verify = runLiveVerify();
    if (!verify.ok) warnings.push(`live verify: ${verify.reason}`);
  }

  state.sync = Object.assign({}, state.sync, { appVersion: fp.version, appSig: fp.sig, lastAppliedAt: now });
  saveState(state);
  const summary = `sync-upgrade | agy=${fp.version} | appChanged=${appChanged} | remoteChecked=${!selfPull.skipped} | updated=${layer.updated.length + layer.merged.length} | conflicts=${layer.conflicts.length}`;
  appendSyncLog(summary);
  return finalize({ summary, selfPull, legacyMigration, userLayer: layer, cliLayer, coreDaemon, stepUnlock, ruleStatus, verify }, { warnings });
}

async function cmdUninstall() {
  const state = loadState();
  if (!state) {
    const autoUpdateRemoved = disableMacAutoUpdateAgent();
    const daemonStopped = disableCoreDaemon();
    return finalize({ noop: true, reason: 'not_installed', autoUpdateRemoved, daemonStopped });
  }
  const warnings = [];
  const saveDir = path.join(AGY_DIR, `anti-claude-uninstall-saved-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  const isDesktop = state.options?.desktop !== false || Object.keys(state.files || {}).length > 0;
  const autoUpdateRemoved = disableMacAutoUpdateAgent();
  const daemonStopped = isDesktop ? disableCoreDaemon() : { stopped: false };
  const liveTeardown = isDesktop ? runLiveTeardownOnce() : { skipped: 'cli_only' };
  const settings = isDesktop ? await revertStepUnlock(state) : { skipped: 'cli_only' };
  if (settings.live && !settings.live.ok && settings.live.appRunning !== false) warnings.push(`live settings revert: ${settings.live.reason}`);
  const files = isDesktop ? restoreUserLayer(state, saveDir) : { restored: [], removed: [], stubbed: [], kept: [], savedLocalEdits: [] };
  const preservedOverwrites = preservePreviousLocalSaves(saveDir);
  if (preservedOverwrites.length) {
    files.savedLocalEdits.push(...preservedOverwrites);
  }
  if (files.savedLocalEdits.length) warnings.push(`your post-install edits were saved: ${files.savedLocalEdits.join(', ')}`);
  const cli = restoreCliLayer(state, saveDir);
  if (cli.savedLocalEdits.length) warnings.push(`your post-install CLI edits were saved: ${cli.savedLocalEdits.join(', ')}`);
  const ruleRemoved = removeAgentsMdRule();
  const extras = cleanupUninstallExtras(state);

  /* Remove owned state artifacts while preserving USER_DIR if pre-existing user files were restored into it */
  for (const p of [
    STATE_FILE,
    PID_FILE,
    WIN_STOP_SIGNAL_FILE,
    WIN_DAEMON_META_FILE,
    PROJECTS_REGISTRY_FILE,
    UI_PREFS_FILE,
    BACKUP_DIR,
    BASE_DIR,
    INCOMING_DIR,
    LOCAL_SAVE_DIR,
    SYNC_LOG_FILE,
    LAUNCHD_LOG_FILE,
    DAEMON_LOG_FILE
  ]) {
    fs.rmSync(p, { recursive: true, force: true });
  }
  removeDirIfEmpty(USER_DIR);
  removeDirIfEmpty(STATE_DIR);
  fs.rmSync(LEGACY_V2_STATE_DIR, { recursive: true, force: true });
  fs.rmSync(LEGACY_SYNC_LOG_FILE, { force: true });

  return finalize({ autoUpdateRemoved, daemonStopped, liveTeardown, settings, files, cli, ruleRemoved, extras }, { warnings });
}

async function main(argv) {
  const sub = argv[0] || 'doctor';
  const flags = new Set(argv.slice(1));
  if (sub === 'install') return cmdInstall(flags);
  if (sub === 'sync-upgrade') return cmdSyncUpgrade(flags);
  if (sub === 'auto-update-on') {
    const state = loadState();
    if (state) {
      state.options.autoUpdate = true;
      saveState(state);
    }
    return console.log(JSON.stringify(enableMacAutoUpdateAgent(), null, 2));
  }
  if (sub === 'auto-update-off') {
    const state = loadState();
    if (state) {
      state.options.autoUpdate = false;
      saveState(state);
    }
    return console.log(JSON.stringify(disableMacAutoUpdateAgent(), null, 2));
  }
  if (sub === 'uninstall') return cmdUninstall();
  if (sub === 'sync-fonts') {
    const state = loadState();
    const res = syncFontsFromLocalClaudeApp(state);
    if (state && res?.copied?.length) saveState(state);
    return console.log(JSON.stringify(res, null, 2));
  }
  if (sub === 'doctor') return cmdDoctor();
  if (sub === '--help' || sub === '-h' || sub === 'help') {
    return console.log(
      JSON.stringify(
        {
          ok: true,
          commands: ['install', 'sync-upgrade', 'doctor', 'uninstall', 'auto-update-on', 'auto-update-off', 'sync-fonts']
        },
        null,
        2
      )
    );
  }
  return finalize(
    { subcommand: sub },
    {
      critical: [
        `unknown command: ${sub} (expected: install | sync-upgrade | doctor | uninstall | auto-update-on | auto-update-off | sync-fonts)`
      ]
    }
  );
}

const isMain = isDirectEntryExecution(import.meta.url);

if (isMain) {
  try {
    await main(process.argv.slice(2));
  } catch (err) {
    finalize({}, { critical: [String(err?.stack || err)] });
  }
}
