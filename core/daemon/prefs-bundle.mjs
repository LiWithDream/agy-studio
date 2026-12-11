/**
 * 3. Config, Studio Prefs & Bundle Hot-Reload Compiler
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomicAsync } from '../shared/fs-atomic.mjs';
import { withFileLock, withFileLockAsync } from '../shared/git-paths.mjs';
import {
  DEFAULT_STUDIO_PREFS,
  STUDIO_PREFS_SCHEMA_VERSION,
  migratePrefsToV3,
  sanitizeStudioPrefs,
  sanitizeUiPrefsPatch,
} from '../../studio/shared/prefs-schema.mjs';
import {
  BASE_CONFIG_FILE,
  CORE_BASE_CSS_FILE,
  CORE_I18N_FILE,
  CORE_RUNTIME_FILE,
  DAEMON_OPTIONS_FILE,
  PENDING_HOST_SEED_FILE,
  PKG_FILE,
  STUDIO_PREFS_FILE,
  UI_PREFS_FILE,
  USER_DIR,
  discoverEndpoints,
  readJsonOrFallback,
  readTextOrEmpty,
  renameWithWinRetry,
  statSig,
  writeAtomicUtf8
} from './env.mjs';

let lastBundleFilesSig = '';
let cachedRuntimeTemplate = '';
let cachedBootPayloadBase = null;
let cachedBundleHash = '';
let cachedVersion = '3.0.2';
let activeConfig = {
  enabled: true,
  paused: false,
  safeModeActive: false,
  autoRelaunch: true,
  contextLimit: 256000,
  contextLimitOverride: 0,
  modules: {},
  endpoints: []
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

function resolveEffectiveUserConfig(userConfigFile, rawCfg, prefs) {
  const baseObj = rawCfg && typeof rawCfg === 'object' && !Array.isArray(rawCfg) ? rawCfg : {};
  const uiPrefsUpdatedAt = prefs.uiPrefsUpdatedAt || 0;
  let preferConfig = uiPrefsUpdatedAt === 0;
  if (!preferConfig) {
    try {
      const st = fs.statSync(userConfigFile, { throwIfNoEntry: false });
      if (st && st.mtimeMs > uiPrefsUpdatedAt + 500) {
        const userRaw = readTextOrEmpty(userConfigFile);
        preferConfig = Boolean(userRaw && userRaw !== readTextOrEmpty(BASE_CONFIG_FILE));
      }
    } catch {}
  }

  const configModules = baseObj.modules && typeof baseObj.modules === 'object' ? baseObj.modules : {};
  const configUiState = baseObj.uiState && typeof baseObj.uiState === 'object' ? baseObj.uiState : {};
  return {
    ...baseObj,
    modules: preferConfig
      ? { ...prefs.uiModules, ...configModules }
      : { ...configModules, ...prefs.uiModules },
    cjkFontScale: (preferConfig && baseObj.cjkFontScale) || prefs.cjkFontScale || baseObj.cjkFontScale || null,
    uiState: { ...configUiState, ...prefs.uiState },
    uiPrefsUpdatedAt,
  };
}

export { DEFAULT_STUDIO_PREFS, sanitizeStudioPrefs };

function getPrefsPaths(opts) {
  const studioPrefsFile = opts.studioPrefsFile || STUDIO_PREFS_FILE;
  const uiPrefsFile = opts.uiPrefsFile || (opts.studioPrefsFile
    ? path.join(path.dirname(studioPrefsFile), 'ui-prefs.json')
    : UI_PREFS_FILE);
  const userConfigFile = opts.userConfigFile || (opts.studioPrefsFile
    ? path.join(path.dirname(studioPrefsFile), 'user', 'config.json')
    : path.join(USER_DIR, 'config.json'));
  return { studioPrefsFile, uiPrefsFile, userConfigFile };
}

function readLegacyUiPrefs(uiPrefsFile) {
  let raw;
  try {
    raw = fs.readFileSync(uiPrefsFile, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  let prefs = null;
  try {
    prefs = JSON.parse(raw);
  } catch {}
  return { raw, prefs };
}

function readConfigModules(userConfigFile) {
  const config = readJsonOrFallback(userConfigFile, null);
  return sanitizeUiPrefsPatch({ uiModules: config?.modules }).uiModules;
}

function isManualConfigNewerThan(userConfigFile, uiUpdatedAt) {
  if (!(Number(uiUpdatedAt) > 0)) return false;
  try {
    const st = fs.statSync(userConfigFile, { throwIfNoEntry: false });
    if (st && st.mtimeMs > Number(uiUpdatedAt) + 500) {
      const userRaw = readTextOrEmpty(userConfigFile);
      const baseRaw = readTextOrEmpty(BASE_CONFIG_FILE);
      if (userRaw && userRaw !== baseRaw) return true;
    }
  } catch {}
  return false;
}

function loadPrefs(paths, studioPrefs, migrateOnDisk) {
  if (studioPrefs?.schemaVersion === STUDIO_PREFS_SCHEMA_VERSION) return sanitizeStudioPrefs(studioPrefs);
  const { studioPrefsFile, uiPrefsFile, userConfigFile } = paths;
  const legacy = readLegacyUiPrefs(uiPrefsFile);
  const configModules = readConfigModules(userConfigFile);
  const manualConfigNewer = Boolean(legacy?.prefs && isManualConfigNewerThan(userConfigFile, legacy.prefs.updatedAt));
  let effectiveLegacyUi = legacy?.prefs || null;
  if (manualConfigNewer && effectiveLegacyUi) {
    const mergedMods = {
      ...(effectiveLegacyUi.modules && typeof effectiveLegacyUi.modules === 'object' ? effectiveLegacyUi.modules : {}),
      ...configModules,
    };
    const cfg = readJsonOrFallback(userConfigFile, null);
    effectiveLegacyUi = {
      ...effectiveLegacyUi,
      modules: mergedMods,
      ...(cfg?.cjkFontScale ? { cjkFontScale: cfg.cjkFontScale } : {}),
    };
  }
  const baseline = legacy?.prefs ? {
    ...studioPrefs,
    uiModules: { ...configModules, ...studioPrefs?.uiModules },
  } : studioPrefs;
  const { prefs, report } = migratePrefsToV3({ studioPrefs: baseline, uiPrefs: effectiveLegacyUi });
  if (!migrateOnDisk || !legacy) return prefs;

  // Keep the original until both the backup and the v3 document have committed.
  const backup = `${uiPrefsFile}.v2.bak`;
  if (!fs.existsSync(backup)) writeAtomicUtf8(backup, legacy.raw);
  if (
    !manualConfigNewer &&
    (report.includes('step_unfold_default_applied') || (report.includes('ui_prefs_merged') && !prefs.uiPrefsUpdatedAt))
  ) {
    prefs.uiPrefsUpdatedAt = Math.max(Date.now(), (prefs.uiPrefsUpdatedAt || 0) + 1);
  }
  writeAtomicUtf8(studioPrefsFile, `${JSON.stringify(prefs, null, 2)}\n`);
  renameWithWinRetry(uiPrefsFile, `${uiPrefsFile}.migrated-v3`);
  return prefs;
}

export function loadStudioPrefs(opts = {}) {
  const paths = getPrefsPaths(opts);
  const existing = readJsonOrFallback(paths.studioPrefsFile, null);
  if (existing?.schemaVersion === STUDIO_PREFS_SCHEMA_VERSION) {
    return sanitizeStudioPrefs(existing);
  }
  if (!fs.existsSync(paths.uiPrefsFile)) {
    return migratePrefsToV3({ studioPrefs: existing, uiPrefs: null }).prefs;
  }
  if (opts.migrate === false) {
    return loadPrefs(paths, existing, false);
  }
  const locked = withFileLock(paths.studioPrefsFile, () =>
    loadPrefs(paths, readJsonOrFallback(paths.studioPrefsFile, null), true), { busyError: 'prefs_locked' });
  if (locked.ok) return locked.value;
  return loadPrefs(paths, readJsonOrFallback(paths.studioPrefsFile, null), false);
}

function updateStudioPrefs(opts, update) {
  const paths = getPrefsPaths(opts);
  const locked = withFileLock(paths.studioPrefsFile, () => {
    const current = loadPrefs(paths, readJsonOrFallback(paths.studioPrefsFile, null), true);
    const next = update(current, paths.userConfigFile);
    writeAtomicUtf8(paths.studioPrefsFile, `${JSON.stringify(next, null, 2)}\n`);
    return next;
  }, { busyError: 'prefs_locked' });
  return locked.ok ? { ok: true, prefs: locked.value } : locked;
}

async function updateStudioPrefsAsync(opts, update) {
  const paths = getPrefsPaths(opts);
  const locked = await withFileLockAsync(
    paths.studioPrefsFile,
    async () => {
      const current = loadPrefs(paths, readJsonOrFallback(paths.studioPrefsFile, null), true);
      const next = update(current, paths.userConfigFile);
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

function mergeUiPrefs(current, patch, userConfigFile) {
  // A first UI write may contain only one setting. Preserve other explicit config choices.
  const configModules = current.uiPrefsUpdatedAt ? {} : readConfigModules(userConfigFile);
  return {
    uiModules: { ...current.uiModules, ...configModules, ...patch.uiModules },
    cjkFontScale: Object.hasOwn(patch, 'cjkFontScale') ? patch.cjkFontScale : current.cjkFontScale,
    uiState: { ...current.uiState, ...patch.uiState },
    uiPrefsUpdatedAt: current.uiPrefsUpdatedAt,
  };
}

function nextTimestamp(current, incoming) {
  const timestamp = Number(incoming);
  return Math.max(Date.now(), (current || 0) + 1, Number.isFinite(timestamp) ? Math.floor(timestamp) : 0);
}

function buildUiPrefsUpdate(payload) {
  const patch = sanitizeUiPrefsPatch({ ...payload, uiModules: payload?.modules });
  return (cur, userConfigFile) => ({
    ...cur,
    ...mergeUiPrefs(cur, patch, userConfigFile),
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
  return (cur, userConfigFile) => {
    const raw = src.reset === true ? {} : src.replace === true ? (src.prefs ?? src) : src;
    const incomingUiTs = Number(raw?.uiPrefsUpdatedAt ?? src.uiPrefsUpdatedAt ?? 0);
    const preserveNewerUi =
      src.replace === true &&
      cur.uiPrefsUpdatedAt > 0 &&
      (!Number.isFinite(incomingUiTs) || incomingUiTs < cur.uiPrefsUpdatedAt);
    const patch = preserveNewerUi ? { uiModules: {}, uiState: {} } : sanitizeUiPrefsPatch(raw);
    const hasUiWrite =
      !preserveNewerUi &&
      (Object.keys(patch.uiModules).length > 0 || Object.keys(patch.uiState).length > 0 || 'cjkFontScale' in patch);
    const updatedAt = nextTimestamp(cur.updatedAt, src.updatedAt);
    const baseRaw = preserveNewerUi ? { ...raw } : raw;
    if (preserveNewerUi) {
      delete baseRaw.uiModules;
      delete baseRaw.cjkFontScale;
      delete baseRaw.uiState;
      delete baseRaw.uiPrefsUpdatedAt;
    }
    const merged = {
      ...(src.reset === true || src.replace === true ? {} : cur),
      ...baseRaw,
      ...mergeUiPrefs(cur, patch, userConfigFile),
      updatedAt,
    };
    if (hasUiWrite) {
      merged.uiPrefsUpdatedAt = nextTimestamp(cur.uiPrefsUpdatedAt, src.updatedAt);
    }
    return sanitizeStudioPrefs(merged);
  };
}

export function saveStudioPrefs(payload, opts = {}) {
  return updateStudioPrefs(opts, buildStudioPrefsUpdate(payload));
}

export async function saveStudioPrefsAsync(payload, opts = {}) {
  return updateStudioPrefsAsync(opts, buildStudioPrefsUpdate(payload));
}

export function rebuildBundleIfNeeded() {
  const userConfigFile = path.join(USER_DIR, 'config.json');
  const userCssFile = path.join(USER_DIR, 'custom.css');
  const userJsFile = path.join(USER_DIR, 'custom.js');
  const userI18nFile = path.join(USER_DIR, 'i18n.override.json');

  const computeFilesSig = () => [
    statSig(PKG_FILE),
    statSig(CORE_BASE_CSS_FILE),
    statSig(CORE_I18N_FILE),
    statSig(CORE_RUNTIME_FILE),
    statSig(userConfigFile),
    statSig(STUDIO_PREFS_FILE),
    statSig(UI_PREFS_FILE),
    statSig(DAEMON_OPTIONS_FILE),
    statSig(PENDING_HOST_SEED_FILE),
    statSig(userCssFile),
    statSig(userJsFile),
    statSig(userI18nFile)
  ].join('|');

  const filesSig = computeFilesSig();

  const endpoints = discoverEndpoints();
  activeConfig.endpoints = endpoints;

  if (filesSig === lastBundleFilesSig && cachedBootPayloadBase) {
    return false;
  }
  const studioPrefs = loadStudioPrefs();
  lastBundleFilesSig = computeFilesSig();

  const pkg = readJsonOrFallback(PKG_FILE, {});
  cachedVersion = pkg?.version ? `anti-claude-${pkg.version}` : 'anti-claude-3.0.2';

  const diskCfg = readJsonOrFallback(userConfigFile, {});
  const rawCfg = resolveEffectiveUserConfig(userConfigFile, diskCfg, studioPrefs);
  const daemonOptions = readJsonOrFallback(DAEMON_OPTIONS_FILE, null);
  const paused = daemonOptions?.paused === true;
  const safeModeActive = daemonOptions?.safeMode?.active === true;
  const enabled = !paused && !safeModeActive && rawCfg?.enabled !== false;
  const autoRelaunch =
    daemonOptions && typeof daemonOptions.autoRelaunch === 'boolean'
      ? daemonOptions.autoRelaunch
      : rawCfg?.autoRelaunch !== false;
  const modules = Object.assign(
    {
      i18n: false,
      metrics: true,
      zoomShortcuts: true,
      customCss: true,
      customJs: true
    },
    rawCfg?.modules || {}
  );
  const themeVars = rawCfg?.themeVars && typeof rawCfg.themeVars === 'object' ? rawCfg.themeVars : {};
  const darkThemeVars = rawCfg?.darkThemeVars && typeof rawCfg.darkThemeVars === 'object' ? rawCfg.darkThemeVars : {};

  const coreDict = readJsonOrFallback(CORE_I18N_FILE, {});
  const overrideDict = readJsonOrFallback(userI18nFile, {});
  const mergedDict = Object.assign({}, coreDict, overrideDict);
  delete mergedDict._comment;

  const baseCss = readTextOrEmpty(CORE_BASE_CSS_FILE);
  const customCss = readTextOrEmpty(userCssFile);
  const customJs = readTextOrEmpty(userJsFile);
  cachedRuntimeTemplate = readTextOrEmpty(CORE_RUNTIME_FILE);

  activeConfig = {
    enabled,
    paused,
    safeModeActive,
    autoRelaunch,
    contextLimit: Number(rawCfg?.contextLimit) > 0 ? Number(rawCfg.contextLimit) : 256000,
    contextLimitOverride: Number(rawCfg?.contextLimitOverride) > 0 ? Number(rawCfg.contextLimitOverride) : 0,
    modules,
    cjkFontScale: rawCfg.cjkFontScale,
    uiState: rawCfg.uiState,
    endpoints
  };

  cachedBootPayloadBase = {
    version: cachedVersion,
    platform: process.platform,
    enabled,
    config: rawCfg || {},
    modules,
    studioPrefs,
    pendingHostSeed: readJsonOrFallback(PENDING_HOST_SEED_FILE, null),
    themeVars,
    darkThemeVars,
    cssText: baseCss,
    customCss,
    customJs,
    dict: mergedDict
  };

  cachedBundleHash = crypto
    .createHash('sha1')
    .update(JSON.stringify(cachedBootPayloadBase))
    .update(cachedRuntimeTemplate)
    .digest('hex')
    .slice(0, 12);

  return true;
}

export function buildRuntimeScript(hostThemeMode = null, rpcToken = '', rpcSessionId = '') {
  if (!cachedRuntimeTemplate || !cachedBootPayloadBase) return '';
  const extra = {};
  if (hostThemeMode) extra.hostThemeMode = hostThemeMode;
  if (rpcToken) extra.rpcToken = rpcToken;
  if (rpcSessionId) extra.rpcSessionId = rpcSessionId;
  const payload = Object.keys(extra).length > 0 ? Object.assign({}, cachedBootPayloadBase, extra) : cachedBootPayloadBase;
  return cachedRuntimeTemplate.replace('(__AG_BOOT_PAYLOAD__);', () => `(${JSON.stringify(payload)});`);
}
