/**
 * 3. Config, Studio Prefs & Bundle Hot-Reload Compiler
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomicAsync } from '../shared/fs-atomic.mjs';
import { withFileLock, withFileLockAsync } from '../shared/git-paths.mjs';
import { validateProjectHubPrefs } from '../../studio/shared/project-hub-schema.mjs';
import {
  DEFAULT_STUDIO_PREFS, UI_MODULE_KEYS, sanitizeStudioPrefs, sanitizeUiPrefsPatch,
} from '../../studio/shared/prefs-schema.mjs';
import {
  CORE_BASE_CSS_FILE, CORE_I18N_FILE, CORE_RUNTIME_FILE, DAEMON_OPTIONS_FILE,
  PENDING_HOST_SEED_FILE, PKG_FILE, STATE_DIR, STUDIO_PREFS_FILE, USER_DIR,
  argv, discoverEndpoints, readJsonOrFallback, readTextOrEmpty, statSig, writeJsonAtomic,
} from './env.mjs';

let lastBundleFilesSig = '';
let cachedRuntimeTemplate = '';
let cachedBootPayloadBase = null;
let cachedBundleHash = '';
let cachedVersion = '3.0.2';
let activeConfig = {
  enabled: true, paused: false, safeModeActive: false, autoRelaunch: true,
  contextLimit: 256000, contextLimitOverride: 0, modules: {}, endpoints: [],
};

export function getActiveConfig() {
  return activeConfig;
}

export function getBundleHash() {
  return cachedBundleHash;
}

export function getCachedVersion() {
  return cachedVersion;
}

export function getCachedBootPayload() {
  return cachedBootPayloadBase;
}

const freshEpochByStateDir = new Map();

function computeFreshInstallEpoch(stateDir) {
  const resolvedDir = stateDir ? path.resolve(stateDir) : STATE_DIR;
  const installState = readJsonOrFallback(path.join(resolvedDir, 'install-state.json'), null);
  const installedAt = installState?.installedAt;
  if (installedAt !== undefined && installedAt !== null && String(installedAt).trim()) {
    const digest = crypto
      .createHash('sha256')
      .update(`install:${String(installedAt).trim()}`)
      .digest('hex')
      .slice(0, 12);
    return `ep_${digest}`;
  }
  let cached = freshEpochByStateDir.get(resolvedDir);
  if (!cached) {
    cached = `ep_${crypto.randomBytes(6).toString('hex')}`;
    if (freshEpochByStateDir.size >= 64) {
      const first = freshEpochByStateDir.keys().next().value;
      if (first !== undefined) freshEpochByStateDir.delete(first);
    }
    freshEpochByStateDir.set(resolvedDir, cached);
  }
  return cached;
}

export { DEFAULT_STUDIO_PREFS, sanitizeStudioPrefs };

function getPrefsPaths({ stateDir, studioPrefsFile, daemonOptionsFile } = {}) {
  const file = studioPrefsFile || (stateDir ? path.resolve(stateDir, 'studio-prefs.json') : STUDIO_PREFS_FILE);
  return {
    studioPrefsFile: file,
    daemonOptionsFile: daemonOptionsFile || path.join(path.dirname(file), 'daemon-options.json'),
  };
}

export function loadStudioPrefs(opts = {}) {
  const { studioPrefsFile } = getPrefsPaths(opts);
  const raw = readJsonOrFallback(studioPrefsFile, null);
  const prefs = sanitizeStudioPrefs(raw);
  if (!prefs.installEpoch) prefs.installEpoch = computeFreshInstallEpoch(path.dirname(studioPrefsFile));
  const needsRecentDefaultMigration = Boolean(
    raw && typeof raw === 'object' &&
    raw.uiModules?.claudeUxRecentSection === false &&
    raw.uiState?.recentSectionDefaultMigrated !== true
  );
  if (needsRecentDefaultMigration) {
    prefs.uiModules.claudeUxRecentSection = true;
    prefs.uiState.recentSectionDefaultMigrated = true;
  }
  if (
    needsRecentDefaultMigration ||
    raw?.sidebarProjectCapEnabled === true ||
    raw?.uiModules?.claudeUxHideSidebarProjects === true
  ) {
    // Keep the native sidebar active in memory even on a read-only profile.
    try { writeJsonAtomic(studioPrefsFile, prefs); } catch {}
  }
  if (!fs.existsSync(studioPrefsFile)) prefs.freshDiskDefault = true;
  return prefs;
}

function runtimeControls(prefs, options) {
  const paused = options?.paused === true;
  const safeModeActive = options?.safeMode?.active === true;
  return {
    paused, safeModeActive,
    enabled: prefs.enabled && !paused && !safeModeActive, autoRelaunch: options?.autoRelaunch !== false,
  };
}

export function inspectEffectiveConfig(opts = {}) {
  const paths = getPrefsPaths(opts);
  const prefs = loadStudioPrefs(paths);
  const controls = runtimeControls(prefs, readJsonOrFallback(paths.daemonOptionsFile, null));
  const source = prefs.freshDiskDefault ? 'default' : 'studio-prefs.json';
  const sources = Object.fromEntries(UI_MODULE_KEYS.map((key) => [key, source]));
  sources.cjkFontScale = source;
  sources.enabled = controls.paused ? 'daemon-options.json (paused)'
    : controls.safeModeActive ? 'daemon-options.json (safeMode)' : source;
  return {
    ...controls, configEnabled: prefs.enabled, effectiveModules: prefs.uiModules,
    cjkFontScale: prefs.cjkFontScale, uiState: prefs.uiState,
    uiPrefsUpdatedAt: prefs.uiPrefsUpdatedAt || 0, installEpoch: prefs.installEpoch,
    freshDiskDefault: Boolean(prefs.freshDiskDefault), sources, paths,
  };
}

function updateStudioPrefs(opts, update) {
  const paths = getPrefsPaths(opts);
  const locked = withFileLock(paths.studioPrefsFile, () => {
    const next = update(loadStudioPrefs(paths));
    writeJsonAtomic(paths.studioPrefsFile, next);
    return next;
  }, { busyError: 'prefs_locked' });
  return locked.ok ? { ok: true, prefs: locked.value } : locked;
}

async function updateStudioPrefsAsync(opts, update) {
  const paths = getPrefsPaths(opts);
  const locked = await withFileLockAsync(
    paths.studioPrefsFile,
    async () => {
      const next = update(loadStudioPrefs(paths));
      await writeFileAtomicAsync(paths.studioPrefsFile, `${JSON.stringify(next, null, 2)}\n`, {
        followSymlink: true,
        preserveMode: true,
      });
      return next;
    },
    { busyError: 'prefs_locked' }
  );
  return locked.ok ? { ok: true, prefs: locked.value } : locked;
}

function mergeUiPrefs(current, patch) {
  return {
    uiModules: { ...current.uiModules, ...patch.uiModules },
    cjkFontScale: 'cjkFontScale' in patch ? patch.cjkFontScale : current.cjkFontScale,
    uiState: { ...current.uiState, ...patch.uiState }, uiPrefsUpdatedAt: current.uiPrefsUpdatedAt,
  };
}

function nextTimestamp(current, incoming) {
  const timestamp = Number(incoming);
  return Math.max(Date.now(), (current || 0) + 1, Number.isFinite(timestamp) ? Math.floor(timestamp) : 0);
}

function buildUiPrefsUpdate(payload) {
  const patch = sanitizeUiPrefsPatch({ ...payload, uiModules: payload?.modules ?? payload?.uiModules });
  if (Object.hasOwn(patch.uiModules, 'claudeUxRecentSection')) {
    patch.uiState.recentSectionDefaultMigrated = true;
  }
  return (cur) => sanitizeStudioPrefs({
    ...cur, ...mergeUiPrefs(cur, patch),
    uiPrefsUpdatedAt: nextTimestamp(cur.uiPrefsUpdatedAt, payload?.updatedAt),
  });
}

function formatUiPrefsSaveResult(res) {
  if (!res.ok) return res;
  const { uiModules: modules, cjkFontScale, uiState, uiPrefsUpdatedAt: updatedAt } = res.prefs;
  return { ok: true, updatedAt, modules, cjkFontScale, uiState };
}

export function saveUiPrefs(payload, opts = {}) {
  return formatUiPrefsSaveResult(updateStudioPrefs(opts, buildUiPrefsUpdate(payload)));
}

export async function saveUiPrefsAsync(payload, opts = {}) {
  return formatUiPrefsSaveResult(await updateStudioPrefsAsync(opts, buildUiPrefsUpdate(payload)));
}

function buildStudioPrefsUpdate(payload) {
  const src = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const raw = src.replace === true ? (src.prefs ?? src) : src;
  const incoming = validateProjectHubPrefs(raw.projectHub);
  if (!src.reset && Object.hasOwn(raw, 'projectHub') && !incoming) return null;
  return (cur) => {
    const updatedAt = nextTimestamp(cur.updatedAt, src.updatedAt);
    if (src.reset === true) {
      return sanitizeStudioPrefs({ updatedAt, installEpoch: `ep_${crypto.randomBytes(6).toString('hex')}` });
    }
    // A missing, old or competing same-revision snapshot cannot overwrite a committed change.
    const projectHub = incoming && incoming.rev > cur.projectHub.rev ? incoming : cur.projectHub;
    // A delayed full snapshot must not roll back a more recent UI patch.
    const staleUi = src.replace === true && cur.uiPrefsUpdatedAt > 0 &&
      !(Number(raw.uiPrefsUpdatedAt) >= cur.uiPrefsUpdatedAt);
    const patch = sanitizeUiPrefsPatch(staleUi ? {} : raw);
    if (Object.hasOwn(patch.uiModules, 'claudeUxRecentSection')) {
      patch.uiState.recentSectionDefaultMigrated = true;
    }
    const ui = mergeUiPrefs(cur, patch);
    if (Object.keys(patch.uiModules).length || Object.keys(patch.uiState).length || 'cjkFontScale' in patch) {
      ui.uiPrefsUpdatedAt = nextTimestamp(cur.uiPrefsUpdatedAt, src.updatedAt);
    }
    return sanitizeStudioPrefs({
      ...(src.replace === true ? {} : cur), ...raw, ...ui, projectHub, installEpoch: cur.installEpoch,
      updatedAt,
    });
  };
}

export function saveStudioPrefs(payload, opts = {}) {
  const update = buildStudioPrefsUpdate(payload);
  return update ? updateStudioPrefs(opts, update) : { ok: false, error: 'invalid_project_hub' };
}

export async function saveStudioPrefsAsync(payload, opts = {}) {
  const update = buildStudioPrefsUpdate(payload);
  return update ? updateStudioPrefsAsync(opts, update) : { ok: false, error: 'invalid_project_hub' };
}

export function rebuildBundleIfNeeded() {
  const userCssFile = path.join(USER_DIR, 'custom.css');
  const userJsFile = path.join(USER_DIR, 'custom.js');
  const userI18nFile = path.join(USER_DIR, 'i18n.override.json');

  const computeFilesSig = () => [
    statSig(PKG_FILE),
    statSig(CORE_BASE_CSS_FILE),
    statSig(CORE_I18N_FILE),
    statSig(CORE_RUNTIME_FILE),
    statSig(STUDIO_PREFS_FILE),
    statSig(path.join(STATE_DIR, 'install-state.json')),
    statSig(DAEMON_OPTIONS_FILE),
    statSig(PENDING_HOST_SEED_FILE),
    statSig(userCssFile),
    statSig(userJsFile),
    statSig(userI18nFile)
  ].join('|');

  const filesSig = computeFilesSig();

  const endpoints = discoverEndpoints();
  activeConfig.endpoints = endpoints;

  if (filesSig === lastBundleFilesSig && cachedBootPayloadBase) return false;
  const studioPrefs = loadStudioPrefs();
  lastBundleFilesSig = filesSig;

  const pkg = readJsonOrFallback(PKG_FILE, {});
  cachedVersion = pkg?.version ? `anti-claude-${pkg.version}` : 'anti-claude-3.0.2';

  const controls = runtimeControls(studioPrefs, readJsonOrFallback(DAEMON_OPTIONS_FILE, null));
  const teardown = argv.includes('--once') && argv.includes('--teardown');
  const enabled = controls.enabled && !teardown;
  const { uiModules: modules, cjkFontScale, uiState, contextLimit, contextLimitOverride } = studioPrefs;
  const config = {
    enabled, modules, cjkFontScale, uiState, contextLimit, contextLimitOverride,
    uiPrefsUpdatedAt: studioPrefs.uiPrefsUpdatedAt || 0,
    installEpoch: studioPrefs.installEpoch,
    selectors: {
      excludeI18n: '[data-testid="permissions-selector-trigger"], [data-testid="model-selector-trigger"], [data-ag-i18n-ignore="1"]',
    },
    ...(teardown && argv.includes('--purge-local-storage') ? { purgeLocalStorage: true } : {}),
  };

  const coreDict = readJsonOrFallback(CORE_I18N_FILE, {});
  const overrideDict = readJsonOrFallback(userI18nFile, {});
  const mergedDict = Object.assign({}, coreDict, overrideDict);
  delete mergedDict._comment;

  const baseCss = readTextOrEmpty(CORE_BASE_CSS_FILE);
  const customCss = readTextOrEmpty(userCssFile);
  const desktop = enabled && modules.customJs !== false ? readTextOrEmpty(userJsFile) : '';
  cachedRuntimeTemplate = prepareRuntimeTemplate(readTextOrEmpty(CORE_RUNTIME_FILE), desktop);

  activeConfig = { ...controls, ...config, endpoints, hasStudioDesktop: desktop.includes('__agyStudio') };

  cachedBootPayloadBase = {
    version: cachedVersion, platform: process.platform, enabled, config, modules,
    studioPrefs,
    pendingHostSeed: readJsonOrFallback(PENDING_HOST_SEED_FILE, null), cssText: baseCss,
    customCss, dict: mergedDict,
  };

  cachedBundleHash = crypto
    .createHash('sha1')
    .update(JSON.stringify(cachedBootPayloadBase))
    .update(cachedRuntimeTemplate)
    .digest('hex')
    .slice(0, 12);

  return true;
}

// Keep executable source out of serialized preferences and outside the RPC token closure.
export function prepareRuntimeTemplate(runtime, desktop) {
  if (!String(desktop || '').trim()) return runtime;
  return runtime.replace('(__AG_BOOT_PAYLOAD__);', () =>
    '(__AG_BOOT_PAYLOAD__, (ctx) => {\n' + desktop + '\n});'
  );
}

export function buildRuntimeScript(hostThemeMode = null, rpcToken = '', rpcSessionId = '') {
  if (!cachedRuntimeTemplate || !cachedBootPayloadBase) return '';
  const extra = {};
  if (hostThemeMode) extra.hostThemeMode = hostThemeMode;
  if (rpcToken) extra.rpcToken = rpcToken;
  if (rpcSessionId) extra.rpcSessionId = rpcSessionId;
  const payload = Object.keys(extra).length > 0 ? Object.assign({}, cachedBootPayloadBase, extra) : cachedBootPayloadBase;
  return cachedRuntimeTemplate.replace('__AG_BOOT_PAYLOAD__', () => JSON.stringify(payload));
}
