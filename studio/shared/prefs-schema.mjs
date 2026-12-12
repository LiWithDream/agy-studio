/**
 * Single Source of Truth for AGY Studio (`agy-studio`) Preferences Schema & Sanitization.
 * Pure zero-dependency ESM safe for both Node (daemon/build) and Browser (esbuild bundle).
 */

export const AUTONOMY_PROFILE_PRESETS = Object.freeze({
  solo: Object.freeze({
    opusGateMode: 'off',
    autoCompactMode: 'semi',
    autoCompactTriggers: Object.freeze({ longTimer: true, modelRequest: false, highWater: false }),
    fleetVerifyMode: 'off',
  }),
  guarded: Object.freeze({
    opusGateMode: 'semi',
    autoCompactMode: 'semi',
    autoCompactTriggers: Object.freeze({ longTimer: true, modelRequest: true, highWater: false }),
    fleetVerifyMode: 'semi',
  }),
  fleet: Object.freeze({
    opusGateMode: 'semi',
    autoCompactMode: 'auto',
    autoCompactTriggers: Object.freeze({ longTimer: true, modelRequest: true, highWater: true }),
    fleetVerifyMode: 'auto',
  }),
});

export const AUTONOMY_PROFILE_KEYS = Object.freeze([
  'opusGateMode',
  'autoCompactMode',
  'autoCompactTriggers',
  'fleetVerifyMode',
]);

export const STUDIO_PREFS_SCHEMA_VERSION = 3;

const DEFAULT_UI_MODULES = Object.freeze({
  i18n: false,
  claudeUxStepUnfold: true,
  claudeUxCodeFold: true,
  claudeUxHideSidebarProjects: false,
  claudeUxContextRing: true,
  claudeUxProjects: true,
  claudeUxCustomizations: true,
});

const UI_MODULE_KEYS = [
  ...Object.keys(DEFAULT_UI_MODULES),
  'metrics', 'composerWaxSeal', 'deadlockHealer', 'coldBootHealer', 'zoomShortcuts',
  'customCss', 'customJs', 'claudeUxCollapseAnimation', 'claudeUxRunningTimer',
  'claudeUxInlineUndo', 'claudeUxFolderStatus', 'claudeUxRecentSection', 'claudeUxOverviewPanel',
];
const VALID_CJK_SCALES = new Set(['94.5', '95', '100']);
const LEGACY_ORCHESTRATOR_STYLES = new Set(['c-matrix', 'c-louver', 'c-spark', 'nebula', 'beam', 'orb']);

export const APPEARANCE_WALLPAPER_IDS = Object.freeze([
  'none',
  'wp-01',
  'wp-02',
  'wp-03',
  'wp-04',
  'wp-05',
  'wp-06',
  'wp-07',
  'wp-08',
  'wp-09',
  'wp-10',
  'custom',
]);

export const APPEARANCE_RADIUS_SCALES = Object.freeze(['compact', 'default', 'rounded']);

export const APPEARANCE_ACCENT_IDS = Object.freeze([
  'default',
  'terracotta',
  'indigo',
  'emerald',
  'rose',
  'amber',
  'mono',
]);

export const DEFAULT_STUDIO_PREFS = Object.freeze({
  // Models & Thinking
  modelEffortPicker: true,
  showEffortBar: true,
  showModelDots: true,
  hideModelTags: true,
  hideDefaultEffort: true,
  customizeModelList: false,
  hiddenModels: [],
  defaultTierByFamily: { 'Gemini 4 Neon': 'high' },
  // Effort Bar & Orchestrator Visual Themes
  effortTheme: 'auto',
  geminiTheme: 'physical',
  claudeTheme: 'matrix',
  codexTheme: 'nebula',
  effortTicks: 'highlight',
  orchestratorMode: 'dock',
  orchestrator3dStyle: 'helix',
  orchestratorIcon: 'prism',
  // Autonomy Profile (First-Class Preset Anchor)
  autonomyProfile: 'guarded',
  // Conversation & Stream
  hideThinkingProse: true,
  collapseToolDetails: true,
  stepPlanDockEnabled: true,
  quarantineEosLeaks: true,
  resumeBannerEnabled: true,
  // Workspace & Panels
  overviewUsageEnabled: true,
  overviewUsageDefaultPeriod: 'day',
  quotaDisplayMode: 'used',
  subagentFooterEnabled: true,
  sidebarProjectCapEnabled: true,
  sidebarProjectMaxPerProject: 4,
  sidebarProjectMaxTotal: 8,
  sidebarProjectSortMode: 'recent',
  sidebarProjectSortCooldownSec: 300,
  // Review Gate (Opus High / Codex)
  opusGateMode: 'semi',
  opusGateModel: 'opus',
  opusGateCarbonFallback: false,
  opusGateMinQuota5hPct: 20,
  opusGateMinQuotaWeeklyPct: 15,
  opusGateMaxAutoPerSession: 2,
  opusGateCheckpoints: { plan: true, risk: true, debug: true, stop: true },
  // Optional Codex CLI Plugin (Review & Phase 2 Worktree Exec)
  codexPluginEnabled: false,
  codexExecEnabled: false,
  codexRelayAllowedRepos: [],
  // Auto-Compact
  autoCompactMode: 'semi',
  autoCompactThresholdPct: 50,
  autoCompactMinWaitSec: 300,
  autoCompactHighWaterPct: 0,
  autoCompactHighWaterTokens: 0,
  autoCompactEosLeakGuard: true,
  autoCompactTriggers: { longTimer: true, modelRequest: true, highWater: false },
  // Compaction Handoff & Deterministic Locks
  anchorsMode: 'semi',
  // Fleet Delegation & Verify/Land Signal
  fleetDelegationEnabled: true,
  fleetVerifyMode: 'semi',
  // Minimal Maintenance & Evolution
  maintenanceDigestEnabled: true,
  // Appearance & Motion
  motionLevel: 'full',
  appearanceWallpaper: 'none',
  appearanceWallpaperOpacity: 35,
  appearanceWallpaperBlur: 8,
  appearanceWallpaperDim: 35,
  appearanceRadiusScale: 'default',
  appearanceAccent: 'default',
  uiModules: DEFAULT_UI_MODULES,
  cjkFontScale: null,
  uiState: Object.freeze({}),
});

export const STUDIO_PREFS_ENUMS = {
  autonomyProfile: new Set(['solo', 'guarded', 'fleet']),
  effortTheme: new Set(['auto', 'gemini', 'claude', 'codex']),
  geminiTheme: new Set(['physical', 'ribbon', 'nebula']),
  claudeTheme: new Set(['matrix', 'bars', 'spark']),
  codexTheme: new Set(['nebula', 'beam', 'orb']),
  effortTicks: new Set(['highlight', 'dim', 'hidden']),
  orchestratorMode: new Set(['follow', 'dock', 'custom3d']),
  orchestrator3dStyle: new Set(['chamber', 'helix', 'orbital']),
  orchestratorIcon: new Set(['prism', 'gravity', 'semicircle', 'none']),
  overviewUsageDefaultPeriod: new Set(['day', 'week', 'month']),
  quotaDisplayMode: new Set(['used', 'remaining']),
  sidebarProjectSortMode: new Set(['recent', 'fixed', 'name', 'usage']),
  opusGateMode: new Set(['off', 'semi', 'auto']),
  opusGateModel: new Set(['opus', 'codex']),
  autoCompactMode: new Set(['off', 'semi', 'auto']),
  anchorsMode: new Set(['off', 'semi']),
  fleetVerifyMode: new Set(['off', 'semi', 'auto']),
  motionLevel: new Set(['full', 'reduced', 'off']),
  appearanceWallpaper: new Set(APPEARANCE_WALLPAPER_IDS),
  appearanceRadiusScale: new Set(APPEARANCE_RADIUS_SCALES),
  appearanceAccent: new Set(APPEARANCE_ACCENT_IDS),
};

export const VALID_EFFORT_TIERS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'extra', 'max']);

export function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function clampOptInt(val, min, max, fallback) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return fallback;
  return clampInt(val, min, max, fallback);
}

export function sanitizeSidebarCapInt(val, min, max, fallback) {
  if (val === null || val === undefined || val === '') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  const rounded = Math.round(n);
  if (rounded <= 0) return 0;
  return Math.max(min, Math.min(max, rounded));
}

const VALID_SIDEBAR_SORT_COOLDOWN_SEC = new Set([0, 60, 300]);

export function sanitizeSidebarSortCooldownSec(val, fallback = 300) {
  if (val === null || val === undefined || val === '') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  const rounded = Math.round(n);
  return VALID_SIDEBAR_SORT_COOLDOWN_SEC.has(rounded) ? rounded : fallback;
}

export function sanitizeHighWaterPct(val, fallback) {
  if (val === null || val === undefined || val === '') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  const rounded = Math.round(n);
  if (rounded <= 0) return 0;
  return Math.max(65, Math.min(95, rounded));
}

export function sanitizeHighWaterTokens(val, fallback) {
  if (val === null || val === undefined || val === '') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  const rounded = Math.round(n);
  if (rounded <= 0) return 0;
  return Math.max(120000, Math.min(800000, rounded));
}

export function sanitizeOpusCheckpoints(raw, defaults = DEFAULT_STUDIO_PREFS) {
  const def = defaults?.opusGateCheckpoints || DEFAULT_STUDIO_PREFS.opusGateCheckpoints;
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    plan: typeof src.plan === 'boolean' ? src.plan : def.plan !== false,
    risk: typeof src.risk === 'boolean' ? src.risk : def.risk !== false,
    debug: typeof src.debug === 'boolean' ? src.debug : def.debug !== false,
    stop: typeof src.stop === 'boolean' ? src.stop : def.stop !== false,
  };
}

export function sanitizeAutoCompactTriggers(raw, defaults = DEFAULT_STUDIO_PREFS) {
  const def = defaults?.autoCompactTriggers || DEFAULT_STUDIO_PREFS.autoCompactTriggers;
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    longTimer: typeof src.longTimer === 'boolean' ? src.longTimer : def.longTimer !== false,
    modelRequest: typeof src.modelRequest === 'boolean' ? src.modelRequest : def.modelRequest !== false,
    highWater: typeof src.highWater === 'boolean' ? src.highWater : Boolean(def.highWater),
  };
}

export function buildAutonomyProfilePatch(profile, currentPrefs = null) {
  const key = STUDIO_PREFS_ENUMS.autonomyProfile.has(profile) ? profile : 'guarded';
  const preset = AUTONOMY_PROFILE_PRESETS[key];
  const patch = {
    autonomyProfile: key,
    opusGateMode: preset.opusGateMode,
    autoCompactMode: preset.autoCompactMode,
    autoCompactTriggers: { ...preset.autoCompactTriggers },
    fleetVerifyMode: preset.fleetVerifyMode,
  };
  if (key === 'fleet' && Number(currentPrefs?.autoCompactHighWaterPct || 0) <= 0) {
    patch.autoCompactHighWaterPct = 80;
  }
  if (key === 'fleet' && Number(currentPrefs?.autoCompactHighWaterTokens || 0) <= 0) {
    patch.autoCompactHighWaterTokens = 300000;
  }
  return patch;
}

export function diffAutonomyProfileOverrides(prefs, baseProfileArg = null) {
  const src = prefs && typeof prefs === 'object' ? prefs : DEFAULT_STUDIO_PREFS;
  const baseProfile = STUDIO_PREFS_ENUMS.autonomyProfile.has(baseProfileArg)
    ? baseProfileArg
    : STUDIO_PREFS_ENUMS.autonomyProfile.has(src.autonomyProfile)
      ? src.autonomyProfile
      : 'guarded';
  const preset = AUTONOMY_PROFILE_PRESETS[baseProfile];
  const overridden = [];
  for (const key of AUTONOMY_PROFILE_KEYS) {
    if (key === 'autoCompactTriggers') {
      const curTr = sanitizeAutoCompactTriggers(src.autoCompactTriggers, DEFAULT_STUDIO_PREFS);
      const preTr = preset.autoCompactTriggers;
      if (
        curTr.longTimer !== preTr.longTimer ||
        curTr.modelRequest !== preTr.modelRequest ||
        curTr.highWater !== preTr.highWater
      ) {
        overridden.push(key);
      }
      continue;
    }
    const curVal = src[key] !== undefined ? src[key] : DEFAULT_STUDIO_PREFS[key];
    if (curVal !== preset[key]) {
      overridden.push(key);
    }
  }
  return overridden;
}

export function inferLegacyAutonomyProfile(sanitizedFields) {
  const hasFleetVerify = STUDIO_PREFS_ENUMS.fleetVerifyMode.has(sanitizedFields?.fleetVerifyMode);
  for (const candidate of ['guarded', 'solo', 'fleet']) {
    const candidateFields = hasFleetVerify
      ? sanitizedFields
      : { ...sanitizedFields, fleetVerifyMode: AUTONOMY_PROFILE_PRESETS[candidate].fleetVerifyMode };
    if (diffAutonomyProfileOverrides(candidateFields, candidate).length === 0) {
      return candidate;
    }
  }
  // Recognize v2.0 persisted Fleet configs (`opusGateMode: 'auto'` + `autoCompactMode: 'auto'` + `highWater: true`)
  const tr = sanitizeAutoCompactTriggers(sanitizedFields?.autoCompactTriggers, DEFAULT_STUDIO_PREFS);
  if (
    sanitizedFields?.opusGateMode === 'auto' &&
    sanitizedFields?.autoCompactMode === 'auto' &&
    tr.longTimer &&
    tr.modelRequest &&
    tr.highWater
  ) {
    return 'fleet';
  }
  return 'guarded';
}

export function resolveAutonomyProfileState(prefs) {
  const src = prefs && typeof prefs === 'object' ? prefs : DEFAULT_STUDIO_PREFS;
  const baseProfile = STUDIO_PREFS_ENUMS.autonomyProfile.has(src.autonomyProfile)
    ? src.autonomyProfile
    : inferLegacyAutonomyProfile(src);
  const overriddenKeys = diffAutonomyProfileOverrides(src, baseProfile);
  const isCustom = overriddenKeys.length > 0;
  return {
    baseProfile,
    effectiveProfile: isCustom ? 'custom' : baseProfile,
    isCustom,
    overriddenKeys,
  };
}

export function normalizeRepoAllowlistPath(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim();
  if (!s) return '';
  if (s.length > 1 && !/^[A-Za-z]:[\\/]$/.test(s)) {
    s = s.replace(/[\\/]+$/, '');
  }
  return s;
}

export function isSameRepoAllowlistPath(a, b) {
  const na = normalizeRepoAllowlistPath(a);
  const nb = normalizeRepoAllowlistPath(b);
  if (!na || !nb) return false;
  if (/^[A-Za-z]:/.test(na) || /^[A-Za-z]:/.test(nb)) {
    return na.replace(/\//g, '\\').toLowerCase() === nb.replace(/\//g, '\\').toLowerCase();
  }
  return na === nb;
}

export function sanitizeCodexRelayAllowedRepos(raw, fallback = DEFAULT_STUDIO_PREFS.codexRelayAllowedRepos) {
  const list = Array.isArray(raw) ? raw : Array.isArray(fallback) ? fallback : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const s = normalizeRepoAllowlistPath(item);
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= 32) break;
  }
  return out;
}

function pickBooleans(raw, keys) {
  const picked = {};
  for (const key of keys) {
    if (typeof raw?.[key] === 'boolean') picked[key] = raw[key];
  }
  return picked;
}

export function sanitizeUiPrefsPatch(raw = {}) {
  const patch = {
    uiModules: pickBooleans(raw?.uiModules, UI_MODULE_KEYS),
    uiState: pickBooleans(raw?.uiState, ['recentCollapsed', 'unifiedRecentCollapsed']),
  };
  const scale = String(raw?.cjkFontScale ?? '').trim().replace(/%$/, '');
  if (VALID_CJK_SCALES.has(scale)) patch.cjkFontScale = scale;
  else if (raw?.cjkFontScale === null) patch.cjkFontScale = null;
  return patch;
}

function prefsTimestamp(value) {
  const timestamp = Number(value);
  return Number.isFinite(timestamp) && timestamp > 0 ? Math.floor(timestamp) : 0;
}

export function migratePrefsToV3({ studioPrefs, uiPrefs } = {}) {
  if (studioPrefs?.schemaVersion === STUDIO_PREFS_SCHEMA_VERSION) {
    return { prefs: studioPrefs, report: [] };
  }
  const report = ['schema_upgraded'];
  const next = { ...studioPrefs };
  if (uiPrefs && typeof uiPrefs === 'object' && !Array.isArray(uiPrefs)) {
    const legacy = sanitizeUiPrefsPatch({ ...uiPrefs, uiModules: uiPrefs.modules });
    next.uiModules = { ...next.uiModules, ...legacy.uiModules };
    next.uiState = { ...next.uiState, ...legacy.uiState };
    if ('cjkFontScale' in legacy) next.cjkFontScale = legacy.cjkFontScale;
    next.uiPrefsUpdatedAt = Math.max(prefsTimestamp(next.uiPrefsUpdatedAt), prefsTimestamp(uiPrefs.updatedAt));
    report.push('ui_prefs_merged');
    if (uiPrefs.stepUnfoldDefaultMigrated !== true) {
      next.uiModules.claudeUxStepUnfold = true;
      report.push('step_unfold_default_applied');
    }
  }
  if (Object.hasOwn(next, 'effortMotion')) report.push('effort_motion_removed');
  if (LEGACY_ORCHESTRATOR_STYLES.has(next.orchestrator3dStyle)) report.push('orchestrator_style_normalized');
  return { prefs: sanitizeStudioPrefs(next), report };
}

export function sanitizeStudioPrefs(raw, defaults = DEFAULT_STUDIO_PREFS) {
  const def = defaults && typeof defaults === 'object' ? defaults : DEFAULT_STUDIO_PREFS;
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const boolOr = (k, fallback) => (typeof src[k] === 'boolean' ? src[k] : fallback);
  const enumOr = (k, fallback) => (STUDIO_PREFS_ENUMS[k].has(src[k]) ? src[k] : fallback);

  const hiddenModels = [];
  if (Array.isArray(src.hiddenModels)) {
    const seen = new Set();
    for (const item of src.hiddenModels) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      hiddenModels.push(trimmed);
      if (hiddenModels.length >= 200) break;
    }
  }

  let defaultTierByFamily = { ...(def.defaultTierByFamily || DEFAULT_STUDIO_PREFS.defaultTierByFamily) };
  if (src.defaultTierByFamily && typeof src.defaultTierByFamily === 'object' && !Array.isArray(src.defaultTierByFamily)) {
    const cleaned = {};
    for (const [k, v] of Object.entries(src.defaultTierByFamily)) {
      const fam = String(k || '').trim();
      const tier = String(v || '').trim().toLowerCase();
      if (fam && VALID_EFFORT_TIERS.has(tier)) {
        cleaned[fam] = tier;
      }
    }
    defaultTierByFamily = cleaned;
  }

  const updatedAt = prefsTimestamp(src.updatedAt);
  const uiPrefsUpdatedAt = prefsTimestamp(src.uiPrefsUpdatedAt);
  const ui = sanitizeUiPrefsPatch(src);

  const resumeBannerEnabled = boolOr('resumeBannerEnabled', def.resumeBannerEnabled);
  let opusGateMode = enumOr('opusGateMode', def.opusGateMode);
  const autoCompactMode = enumOr('autoCompactMode', def.autoCompactMode);
  const autoCompactTriggers = sanitizeAutoCompactTriggers(src.autoCompactTriggers, def);
  const anchorsMode = enumOr('anchorsMode', def.anchorsMode ?? 'semi');
  const hasExplicitFleetVerify = STUDIO_PREFS_ENUMS.fleetVerifyMode.has(src.fleetVerifyMode);

  const autonomyProfile = STUDIO_PREFS_ENUMS.autonomyProfile.has(src.autonomyProfile)
    ? src.autonomyProfile
    : inferLegacyAutonomyProfile({
        resumeBannerEnabled,
        opusGateMode,
        autoCompactMode,
        autoCompactTriggers,
        anchorsMode,
        ...(hasExplicitFleetVerify ? { fleetVerifyMode: src.fleetVerifyMode } : {}),
      });

  // Seed missing `fleetVerifyMode` for legacy persisted prefs from the matched/inferred profile preset
  const fleetVerifyMode = hasExplicitFleetVerify
    ? src.fleetVerifyMode
    : def.fleetVerifyMode && def.fleetVerifyMode !== DEFAULT_STUDIO_PREFS.fleetVerifyMode
      ? def.fleetVerifyMode
      : AUTONOMY_PROFILE_PRESETS[autonomyProfile]?.fleetVerifyMode || def.fleetVerifyMode || 'semi';

  // One-time migration for persisted v2.0 `schema: 1` `fleet` configs (`opusGateMode: 'auto'`) -> non-blocking `'semi'`.
  // Once at `schema: 2`, an explicit user override to `'auto'` under `fleet` is respected and persisted cleanly.
  const inputSchema = Number(src.schemaVersion ?? src.schema ?? 1);
  if (inputSchema < 2 && autonomyProfile === 'fleet' && opusGateMode === 'auto') {
    opusGateMode = 'semi';
  }

  return {
    schema: STUDIO_PREFS_SCHEMA_VERSION,
    schemaVersion: STUDIO_PREFS_SCHEMA_VERSION,
    updatedAt,
    autonomyProfile,
    modelEffortPicker: boolOr('modelEffortPicker', def.modelEffortPicker),
    showEffortBar: boolOr('showEffortBar', def.showEffortBar),
    showModelDots: boolOr('showModelDots', def.showModelDots),
    hideModelTags: boolOr('hideModelTags', def.hideModelTags),
    hideDefaultEffort: boolOr('hideDefaultEffort', def.hideDefaultEffort),
    customizeModelList: boolOr('customizeModelList', def.customizeModelList),
    hiddenModels,
    defaultTierByFamily,
    effortTheme: enumOr('effortTheme', def.effortTheme),
    geminiTheme: enumOr('geminiTheme', def.geminiTheme),
    claudeTheme: enumOr('claudeTheme', def.claudeTheme),
    codexTheme: enumOr('codexTheme', def.codexTheme),
    effortTicks: enumOr('effortTicks', def.effortTicks),
    orchestratorMode: enumOr('orchestratorMode', def.orchestratorMode),
    orchestrator3dStyle: LEGACY_ORCHESTRATOR_STYLES.has(src.orchestrator3dStyle)
      ? 'helix'
      : enumOr('orchestrator3dStyle', STUDIO_PREFS_ENUMS.orchestrator3dStyle.has(def.orchestrator3dStyle)
        ? def.orchestrator3dStyle : DEFAULT_STUDIO_PREFS.orchestrator3dStyle),
    orchestratorIcon: enumOr('orchestratorIcon', def.orchestratorIcon),
    hideThinkingProse: boolOr('hideThinkingProse', def.hideThinkingProse),
    collapseToolDetails: boolOr('collapseToolDetails', def.collapseToolDetails),
    stepPlanDockEnabled: boolOr('stepPlanDockEnabled', def.stepPlanDockEnabled),
    quarantineEosLeaks: boolOr('quarantineEosLeaks', def.quarantineEosLeaks !== false),
    resumeBannerEnabled,
    overviewUsageEnabled: boolOr('overviewUsageEnabled', def.overviewUsageEnabled),
    overviewUsageDefaultPeriod: enumOr('overviewUsageDefaultPeriod', def.overviewUsageDefaultPeriod),
    quotaDisplayMode: enumOr('quotaDisplayMode', def.quotaDisplayMode ?? 'used'),
    subagentFooterEnabled: boolOr('subagentFooterEnabled', def.subagentFooterEnabled),
    sidebarProjectCapEnabled: boolOr('sidebarProjectCapEnabled', def.sidebarProjectCapEnabled),
    sidebarProjectMaxPerProject: sanitizeSidebarCapInt(src.sidebarProjectMaxPerProject, 1, 20, def.sidebarProjectMaxPerProject),
    sidebarProjectMaxTotal: sanitizeSidebarCapInt(src.sidebarProjectMaxTotal, 2, 40, def.sidebarProjectMaxTotal),
    sidebarProjectSortMode: enumOr('sidebarProjectSortMode', def.sidebarProjectSortMode ?? 'recent'),
    sidebarProjectSortCooldownSec: sanitizeSidebarSortCooldownSec(
      src.sidebarProjectSortCooldownSec,
      def.sidebarProjectSortCooldownSec ?? 300
    ),
    opusGateMode,
    opusGateModel: enumOr(
      'opusGateModel',
      STUDIO_PREFS_ENUMS.opusGateModel.has(def.opusGateModel) ? def.opusGateModel : DEFAULT_STUDIO_PREFS.opusGateModel
    ),
    opusGateCarbonFallback: false,
    opusGateMinQuota5hPct: clampInt(src.opusGateMinQuota5hPct, 5, 80, def.opusGateMinQuota5hPct),
    opusGateMinQuotaWeeklyPct: clampInt(src.opusGateMinQuotaWeeklyPct, 5, 60, def.opusGateMinQuotaWeeklyPct),
    opusGateMaxAutoPerSession: clampInt(src.opusGateMaxAutoPerSession, 1, 5, def.opusGateMaxAutoPerSession),
    opusGateCheckpoints: sanitizeOpusCheckpoints(src.opusGateCheckpoints, def),
    codexPluginEnabled: boolOr('codexPluginEnabled', Boolean(def.codexPluginEnabled)),
    codexExecEnabled: boolOr('codexExecEnabled', Boolean(def.codexExecEnabled)),
    codexRelayAllowedRepos: sanitizeCodexRelayAllowedRepos(src.codexRelayAllowedRepos, def.codexRelayAllowedRepos),
    autoCompactMode,
    autoCompactThresholdPct: clampInt(src.autoCompactThresholdPct, 25, 85, def.autoCompactThresholdPct),
    autoCompactMinWaitSec: clampInt(src.autoCompactMinWaitSec, 60, 3600, def.autoCompactMinWaitSec),
    autoCompactHighWaterPct: sanitizeHighWaterPct(src.autoCompactHighWaterPct, def.autoCompactHighWaterPct),
    autoCompactHighWaterTokens: sanitizeHighWaterTokens(
      src.autoCompactHighWaterTokens,
      def.autoCompactHighWaterTokens ?? 0
    ),
    autoCompactEosLeakGuard: boolOr('autoCompactEosLeakGuard', def.autoCompactEosLeakGuard !== false),
    autoCompactTriggers,
    anchorsMode,
    fleetDelegationEnabled: boolOr('fleetDelegationEnabled', def.fleetDelegationEnabled !== false),
    fleetVerifyMode,
    maintenanceDigestEnabled: boolOr('maintenanceDigestEnabled', def.maintenanceDigestEnabled !== false),
    motionLevel: enumOr('motionLevel', def.motionLevel),
    appearanceWallpaper: enumOr('appearanceWallpaper', def.appearanceWallpaper ?? 'none'),
    appearanceWallpaperOpacity: clampOptInt(src.appearanceWallpaperOpacity, 0, 100, def.appearanceWallpaperOpacity ?? 35),
    appearanceWallpaperBlur: clampOptInt(src.appearanceWallpaperBlur, 0, 32, def.appearanceWallpaperBlur ?? 8),
    appearanceWallpaperDim: clampOptInt(src.appearanceWallpaperDim, 0, 85, def.appearanceWallpaperDim ?? 35),
    appearanceRadiusScale: enumOr('appearanceRadiusScale', def.appearanceRadiusScale ?? 'default'),
    appearanceAccent: enumOr('appearanceAccent', def.appearanceAccent ?? 'default'),
    uiModules: { ...DEFAULT_UI_MODULES, ...pickBooleans(def.uiModules, UI_MODULE_KEYS), ...ui.uiModules },
    cjkFontScale: ui.cjkFontScale ?? null,
    uiState: ui.uiState,
    ...(uiPrefsUpdatedAt > 0 ? { uiPrefsUpdatedAt } : {}),
  };
}
