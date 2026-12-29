/**
 * Single Source of Truth for AGY Studio (`agy-studio`) Preferences Schema & Sanitization.
 * Pure ESM safe for both Node (daemon/build) and Browser (esbuild bundle).
 */
import { REMOTE_HOST_ID_RE } from '../../remote/shared/protocol.mjs';

const synthesisOff = Object.freeze({ provider: 'disabled', baseUrl: '', model: '' });
export const DEFAULT_PROJECT_HUB = Object.freeze({
  v: 1, rev: 0, groups: Object.freeze([]), categories: Object.freeze([]), synthesis: synthesisOff,
});

// Persist only the endpoint and model. Gemini credentials belong to the
// running renderer, and its endpoint is always selected by the daemon.
function cleanSynthesis(raw = synthesisOff) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { provider, baseUrl = '', model = '' } = raw;
  if (provider === 'disabled') return { ...synthesisOff };
  if (provider === 'gemini') return { provider, baseUrl: '', model: 'gemini-3.8-flash' };
  if (provider !== 'openai-compatible' || typeof model !== 'string' || model.length > 120 ||
      !/^[a-z0-9][a-z0-9._:-]*(?:\/[a-z0-9][a-z0-9._:-]*)*$/i.test(model) ||
      model.includes('..') || /^[a-z]:\/|^(?:sk-|AIza)/i.test(model) ||
      typeof baseUrl !== 'string' || baseUrl.length > 512 || !/^https?:\/\/[^/]/i.test(baseUrl) ||
      /[\s\\?#@%\x00-\x1f\x7f]|\/\.{1,2}(?:\/|$)|\/(?:sk-|AIza)/i.test(baseUrl)) return null;
  try {
    const url = new URL(baseUrl);
    if (url.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return null;
  } catch { return null; }
  return { provider, baseUrl, model };
}

const validText = s => typeof s === 'string' && s.length > 0 && s === s.trim() && !/[\x00-\x1f\x7f]/.test(s);

export function canonicalInstanceKey(machineKey, nativeProjectId) {
  if (machineKey !== 'local') {
    const host = typeof machineKey === 'string' && machineKey.startsWith('rc~') && machineKey.slice(3);
    if (!host || !REMOTE_HOST_ID_RE.test(host) || host.includes('..')) return '';
  }
  // Host IDs may contain colons, including the separator. Native IDs remain opaque.
  return validText(nativeProjectId) ? machineKey.replaceAll(':', '%3A') + '::' + nativeProjectId : '';
}

export function parseInstanceKey(key) {
  const split = typeof key === 'string' ? key.indexOf('::') : -1;
  if (split < 1) return null;
  const machineKey = key.slice(0, split).replaceAll('%3A', ':');
  const nativeProjectId = key.slice(split + 2);
  return canonicalInstanceKey(machineKey, nativeProjectId) === key ? { machineKey, nativeProjectId } : null;
}

export const isValidInstanceKey = key => Boolean(parseInstanceKey(key));

// Reads can fall back to defaults. Writes must reject the entire invalid change.
export function validateProjectHubPrefs(raw) {
  if (raw?.v !== 1 || !Number.isSafeInteger(raw.rev) || raw.rev < 0 ||
      !Array.isArray(raw.groups) || raw.groups.length > 128 ||
      !Array.isArray(raw.categories) || raw.categories.length > 512) return null;
  const groups = [], categories = [];
  const ids = new Set(), memberships = new Set(), overrides = new Set();
  for (const group of raw.groups) {
    const { id, members } = group || {};
    if (!validText(id) || ids.has(id) || !Array.isArray(members) ||
        members.length < 2 || memberships.size + members.length > 512) return null;
    ids.add(id);
    for (const member of members) {
      if (!isValidInstanceKey(member) || memberships.has(member)) return null;
      memberships.add(member);
    }
    groups.push({ id, members: [...members] });
  }
  for (const category of raw.categories) {
    const { scope, key, value } = category || {};
    if (!['group', 'instance', 'series'].includes(scope) || !validText(key) ||
        (scope === 'instance' && !isValidInstanceKey(key)) ||
        (scope === 'group' && !ids.has(key)) || !['core', 'routine'].includes(value)) return null;
    const token = scope + ':' + key;
    if (overrides.has(token)) return null;
    overrides.add(token);
    categories.push({ scope, key, value });
  }
  const synthesis = cleanSynthesis(raw.synthesis);
  if (!synthesis) return null;
  const clean = { v: 1, rev: raw.rev, groups, categories, synthesis };
  const json = JSON.stringify(clean);
  if (json.length > 65536) return null;
  const bytes = typeof TextEncoder === 'function' ? new TextEncoder().encode(json).length
    : encodeURIComponent(json).replace(/%../g, '_').length;
  return bytes <= 65536 ? clean : null;
}

export function sanitizeProjectHubPrefs(raw) {
  return validateProjectHubPrefs(raw) || validateProjectHubPrefs(DEFAULT_PROJECT_HUB);
}

export const AUTONOMY_PROFILE_PRESETS = Object.freeze({
  solo: Object.freeze({
    opusGateMode: 'off',
    autoCompactMode: 'semi',
    autoCompactHighWaterPct: 80,
    autoCompactThresholdPct: 80,
    autoCompactTriggers: Object.freeze({ longTimer: true, modelRequest: false, highWater: false }),
    fleetVerifyMode: 'off',
  }),
  guarded: Object.freeze({
    opusGateMode: 'on',
    autoCompactMode: 'semi',
    autoCompactHighWaterPct: 80,
    autoCompactThresholdPct: 80,
    autoCompactTriggers: Object.freeze({ longTimer: true, modelRequest: false, highWater: true }),
    fleetVerifyMode: 'semi',
  }),
  fleet: Object.freeze({
    opusGateMode: 'on',
    autoCompactMode: 'auto',
    autoCompactHighWaterPct: 80,
    autoCompactThresholdPct: 80,
    autoCompactTriggers: Object.freeze({ longTimer: true, modelRequest: false, highWater: true }),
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
  claudeUxStepUnfold: false,
  claudeUxCodeFold: true,
  claudeUxHideSidebarProjects: false,
  claudeUxContextRing: true,
  claudeUxProjects: true,
  claudeUxCustomizations: true,
  metrics: true,
  composerWaxSeal: false,
  deadlockHealer: true,
  coldBootHealer: true,
  zoomShortcuts: true,
  customCss: true,
  customJs: true,
  claudeUxCollapseAnimation: true,
  claudeUxRunningTimer: true,
  claudeUxInlineUndo: true,
  claudeUxFolderStatus: true,
  claudeUxRecentSection: true,
  claudeUxOverviewPanel: true,
});

export const UI_MODULE_KEYS = Object.freeze(Object.keys(DEFAULT_UI_MODULES));
export const VALID_CJK_SCALES = new Set(['94.5', '95', '100']);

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
  enabled: true,
  contextLimit: 256000,
  contextLimitOverride: 0,
  // Models & Thinking
  modelEffortPicker: true,
  showEffortBar: true,
  showModelDots: true,
  hideModelTags: true,
  hideDefaultEffort: true,
  customizeModelList: false,
  hiddenModels: [],
  defaultTierByFamily: { 'Gemini 4 Neon': 'high' },
  newChatProjectModel: 'orchestrator:gemini-4-neon-xhigh',
  newChatStandaloneModel: 'gemini-4-hydrogen-high',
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
  showPlanModeMarkers: true,
  phaseAutoFold: true,
  quarantineEosLeaks: true,
  autoFoldEvidence: true,
  resumeBannerEnabled: true,
  // Workspace & Panels
  overviewUsageEnabled: true,
  overviewUsageDefaultPeriod: 'day',
  quotaDisplayMode: 'used',
  subagentFooterEnabled: true,
  sidebarProjectCapEnabled: false,
  sidebarProjectMaxPerProject: 4,
  sidebarProjectMaxTotal: 8,
  sidebarProjectSortMode: 'recent',
  sidebarProjectSortCooldownSec: 300,
  // Review Gate (Opus High / Codex)
  opusGateMode: 'on',
  opusGateModel: 'opus',
  opusGateMinQuota5hPct: 0,
  opusGateMinQuotaWeeklyPct: 0,
  opusGateMaxAutoPerSession: 2,
  opusGateCheckpoints: { plan: true, risk: true, stop: true },
  // Optional Codex CLI Plugin (Review & Phase 2 Worktree Exec)
  codexPluginEnabled: false,
  codexExecEnabled: false,
  codexExecMinQuotaPct: 5,
  codexRelayAllowedRepos: [],
  // Opt-In Automation Broker Plugins (Browser & Computer Use)
  browserPluginEnabled: false,
  computerUsePluginEnabled: false,
  browserProfiles: [],
  browserDefaultProfileId: '',
  browserSlots: [],
  cuaRuntime: { mode: 'bounded', allowedApps: [] },
  // Auto-Compact
  autoCompactMode: 'semi',
  autoCompactThresholdPct: 80,
  autoCompactMinWaitSec: 360,
  autoCompactHighWaterPct: 80,
  autoCompactHighWaterTokens: 0,
  autoCompactEosLeakGuard: false,
  autoCompactTriggers: { longTimer: true, modelRequest: false, highWater: true },
  // Compaction Handoff, Unified Memory/Rules Tree & Deterministic Locks
  anchorsMode: 'semi',
  conversationMemoryEnabled: true,
  // Fleet Delegation & Verify/Land Signal
  fleetDelegationEnabled: true,
  fastIoRulesEnabled: true,
  fleetVerifyMode: 'semi',
  commandGuardMode: 'catastrophic',
  // Appearance & Motion
  motionLevel: 'full',
  appearanceWallpaper: 'none',
  appearanceWallpaperOpacity: 35,
  appearanceWallpaperBlur: 8,
  appearanceWallpaperDim: 35,
  appearanceRadiusScale: 'default',
  appearanceAccent: 'default',
  uiModules: DEFAULT_UI_MODULES,
  cjkFontScale: '95',
  uiState: Object.freeze({}),
  projectHub: DEFAULT_PROJECT_HUB,
  installEpoch: '',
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
  opusGateMode: new Set(['off', 'on']),
  opusGateModel: new Set(['opus', 'codex', 'split']),
  autoCompactMode: new Set(['off', 'semi', 'auto']),
  anchorsMode: new Set(['off', 'semi']),
  fleetVerifyMode: new Set(['off', 'semi', 'auto']),
  commandGuardMode: new Set(['off', 'catastrophic', 'strict']),
  motionLevel: new Set(['full', 'reduced', 'off']),
  appearanceWallpaper: new Set(APPEARANCE_WALLPAPER_IDS),
  appearanceRadiusScale: new Set(APPEARANCE_RADIUS_SCALES),
  appearanceAccent: new Set(APPEARANCE_ACCENT_IDS),
};

export const VALID_EFFORT_TIERS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'extra', 'max']);

export function normalizeOpusGateMode(raw, fallback = 'on') {
  if (raw === false) return 'off';
  if (raw === true) return 'on';
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'off') return 'off';
  if (s === 'on' || s === 'semi' || s === 'auto') return 'on';
  return fallback === 'off' ? 'off' : 'on';
}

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

// A zero percentage means token-only compaction. Older files disabled both limits.
export function sanitizeAutoCompactThresholds(src, defaults = DEFAULT_STUDIO_PREFS) {
  const fallback = DEFAULT_STUDIO_PREFS.autoCompactHighWaterPct;
  const tokens = sanitizeHighWaterTokens(src.autoCompactHighWaterTokens, defaults.autoCompactHighWaterTokens ?? 0);
  let pct = sanitizeHighWaterPct(src.autoCompactHighWaterPct, defaults.autoCompactHighWaterPct ?? fallback);
  // Clamping a small positive token value up to 120k must not disable the percentage.
  if (pct === 0 && (tokens === 0 || Number(src.autoCompactHighWaterTokens) < 120000)) pct = fallback;
  return {
    autoCompactHighWaterTokens: tokens,
    autoCompactHighWaterPct: pct,
    autoCompactThresholdPct: pct >= 65 ? pct : fallback,
  };
}

export function sanitizeOpusCheckpoints(raw, defaults = DEFAULT_STUDIO_PREFS) {
  const def = defaults?.opusGateCheckpoints || DEFAULT_STUDIO_PREFS.opusGateCheckpoints;
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    plan: typeof src.plan === 'boolean' ? src.plan : def.plan !== false,
    risk: typeof src.risk === 'boolean' ? src.risk : def.risk !== false,
    stop: typeof src.stop === 'boolean' ? src.stop : def.stop !== false,
  };
}

export function sanitizeAutoCompactTriggers(raw, defaults = DEFAULT_STUDIO_PREFS) {
  const def = defaults?.autoCompactTriggers || DEFAULT_STUDIO_PREFS.autoCompactTriggers;
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    longTimer: typeof src.longTimer === 'boolean' ? src.longTimer : def.longTimer !== false,
    modelRequest: false,
    highWater: typeof src.highWater === 'boolean' ? src.highWater : def.highWater !== false,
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
    patch.autoCompactHighWaterPct = preset.autoCompactHighWaterPct;
    patch.autoCompactThresholdPct = preset.autoCompactThresholdPct;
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

export function resolveAutonomyProfileState(prefs) {
  const src = prefs && typeof prefs === 'object' ? prefs : DEFAULT_STUDIO_PREFS;
  const baseProfile = STUDIO_PREFS_ENUMS.autonomyProfile.has(src.autonomyProfile)
    ? src.autonomyProfile
    : DEFAULT_STUDIO_PREFS.autonomyProfile;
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

const AUTOMATION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const RESERVED_BROWSER_SLOT_IDS = new Set(['personal', 'default', 'system']);
const BROWSER_SLOT_MODES = new Set(['headless', 'headed']);
const BROWSER_SLOT_ENGINES = new Set(['auto', 'chrome-headless-shell', 'chrome', 'lightpanda']);
const DEFAULT_BROWSER_SLOT_IDLE_TIMEOUT_MS = 300_000;
const MAX_BROWSER_SLOT_IDLE_TIMEOUT_MS = 3_600_000;

function sanitizeAutomationStr(raw, maxLen = 128) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, '').trim();
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

export function sanitizeBrowserProfiles(raw, fallback = DEFAULT_STUDIO_PREFS.browserProfiles) {
  const list = Array.isArray(raw) ? raw : Array.isArray(fallback) ? fallback : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const installationId = sanitizeAutomationStr(item.installationId, 128);
    if (!AUTOMATION_ID_RE.test(installationId) || seen.has(installationId)) continue;
    seen.add(installationId);
    out.push({
      installationId,
      alias: sanitizeAutomationStr(item.alias, 64),
      paired: item.paired !== false,
    });
    if (out.length >= 32) break;
  }
  return out;
}

export function sanitizeBrowserDefaultProfileId(raw, fallback = DEFAULT_STUDIO_PREFS.browserDefaultProfileId) {
  const candidate = typeof raw === 'string' ? raw.trim() : typeof fallback === 'string' ? fallback.trim() : '';
  return AUTOMATION_ID_RE.test(candidate) ? candidate : '';
}

export function sanitizeBrowserSlots(raw, fallback = DEFAULT_STUDIO_PREFS.browserSlots) {
  const list = Array.isArray(raw) ? raw : Array.isArray(fallback) ? fallback : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const id = sanitizeAutomationStr(item.id, 128);
    if (!AUTOMATION_ID_RE.test(id) || RESERVED_BROWSER_SLOT_IDS.has(id.toLowerCase()) || seen.has(id)) continue;
    seen.add(id);
    const rawMode = typeof item.mode === 'string' ? item.mode.trim().toLowerCase() : '';
    const mode = BROWSER_SLOT_MODES.has(rawMode) ? rawMode : 'headless';
    const rawEngine = typeof item.engine === 'string' ? item.engine.trim().toLowerCase() : '';
    const engine = BROWSER_SLOT_ENGINES.has(rawEngine) ? rawEngine : 'auto';
    const rawTimeout = typeof item.idleTimeoutMs === 'number'
      ? item.idleTimeoutMs
      : (typeof item.idleTimeoutMs === 'string' && item.idleTimeoutMs.trim() !== '' ? Number(item.idleTimeoutMs) : NaN);
    const idleTimeoutMs = Number.isFinite(rawTimeout)
      ? Math.max(0, Math.min(MAX_BROWSER_SLOT_IDLE_TIMEOUT_MS, Math.round(rawTimeout)))
      : DEFAULT_BROWSER_SLOT_IDLE_TIMEOUT_MS;
    out.push({
      id,
      alias: sanitizeAutomationStr(item.alias || id, 64),
      proxyServer: sanitizeAutomationStr(item.proxyServer, 256),
      proxyRequired: Boolean(item.proxyRequired),
      mode,
      engine,
      idleTimeoutMs,
    });
    if (out.length >= 32) break;
  }
  return out;
}

export function sanitizeCuaRuntime(raw, fallback = DEFAULT_STUDIO_PREFS.cuaRuntime) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? raw
    : (fallback && typeof fallback === 'object' && !Array.isArray(fallback) ? fallback : {});
  const rawApps = Array.isArray(src.allowedApps) ? src.allowedApps : [];
  const allowedApps = [];
  const seen = new Set();
  for (const entry of rawApps) {
    if (typeof entry === 'string') {
      const appId = sanitizeAutomationStr(entry, 128);
      if (!appId || seen.has(`s:${appId}`)) continue;
      seen.add(`s:${appId}`);
      allowedApps.push(appId);
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const cleaned = {};
      for (const k of ['appId', 'bundleId', 'executableName', 'displayName']) {
        const v = sanitizeAutomationStr(entry[k], 128);
        if (v) cleaned[k] = v;
      }
      const key = JSON.stringify(cleaned);
      if (Object.keys(cleaned).length > 0 && !seen.has(key)) {
        seen.add(key);
        allowedApps.push(cleaned);
      }
    }
    if (allowedApps.length >= 64) break;
  }
  return { mode: 'bounded', allowedApps };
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
    uiState: pickBooleans(raw?.uiState, ['recentCollapsed', 'subchatSectionCollapsed', 'recentSectionDefaultMigrated']),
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

function sanitizeMetaString(raw, fallback = '') {
  const pick = typeof raw === 'string' ? raw : typeof fallback === 'string' ? fallback : '';
  const cleaned = pick.replace(/[\x00-\x1f\x7f]/g, '').trim();
  return cleaned.length > 64 ? cleaned.slice(0, 64) : cleaned;
}

export function sanitizeNewChatModelPref(raw, fallback = '') {
  const pick = typeof raw === 'string' ? raw : typeof fallback === 'string' ? fallback : '';
  const cleaned = pick.replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!cleaned) return '';
  if (/^orchestrator\s*:/i.test(cleaned)) {
    const rest = cleaned.replace(/^orchestrator\s*:/i, '').trim();
    const normalized = `orchestrator:${rest || 'default'}`;
    return normalized.length > 96 ? normalized.slice(0, 96) : normalized;
  }
  return cleaned.length > 96 ? cleaned.slice(0, 96) : cleaned;
}

export function parseNewChatModelPref(raw) {
  const value = sanitizeNewChatModelPref(raw, '');
  if (!value) return { enabled: false, orchestrator: false, target: '' };
  if (value.startsWith('orchestrator:')) {
    const target = value.slice('orchestrator:'.length).trim();
    return { enabled: true, orchestrator: true, target: target || 'default' };
  }
  return { enabled: true, orchestrator: false, target: value };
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
  const opusGateMode = normalizeOpusGateMode(src.opusGateMode, normalizeOpusGateMode(def.opusGateMode, 'on'));
  const autoCompactMode = enumOr('autoCompactMode', def.autoCompactMode);
  const autoCompactTriggers = sanitizeAutoCompactTriggers(src.autoCompactTriggers, def);
  const anchorsMode = enumOr('anchorsMode', def.anchorsMode ?? 'semi');
  const autonomyProfile = enumOr('autonomyProfile', def.autonomyProfile ?? 'guarded');
  const fleetVerifyMode = enumOr('fleetVerifyMode', AUTONOMY_PROFILE_PRESETS[autonomyProfile]?.fleetVerifyMode ?? 'semi');

  return {
    schema: STUDIO_PREFS_SCHEMA_VERSION,
    schemaVersion: STUDIO_PREFS_SCHEMA_VERSION,
    enabled: boolOr('enabled', def.enabled !== false),
    contextLimit: Number.isSafeInteger(src.contextLimit) && src.contextLimit > 0 ? src.contextLimit : DEFAULT_STUDIO_PREFS.contextLimit,
    contextLimitOverride: Number.isSafeInteger(src.contextLimitOverride) && src.contextLimitOverride > 0 ? src.contextLimitOverride : 0,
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
    newChatProjectModel: sanitizeNewChatModelPref(
      src.newChatProjectModel,
      typeof def.newChatProjectModel === 'string' ? def.newChatProjectModel : DEFAULT_STUDIO_PREFS.newChatProjectModel
    ),
    newChatStandaloneModel: sanitizeNewChatModelPref(
      src.newChatStandaloneModel,
      typeof def.newChatStandaloneModel === 'string' ? def.newChatStandaloneModel : DEFAULT_STUDIO_PREFS.newChatStandaloneModel
    ),
    effortTheme: enumOr('effortTheme', def.effortTheme),
    geminiTheme: enumOr('geminiTheme', def.geminiTheme),
    claudeTheme: enumOr('claudeTheme', def.claudeTheme),
    codexTheme: enumOr('codexTheme', def.codexTheme),
    effortTicks: enumOr('effortTicks', def.effortTicks),
    orchestratorMode: enumOr('orchestratorMode', def.orchestratorMode),
    orchestrator3dStyle: enumOr('orchestrator3dStyle', STUDIO_PREFS_ENUMS.orchestrator3dStyle.has(def.orchestrator3dStyle)
      ? def.orchestrator3dStyle : DEFAULT_STUDIO_PREFS.orchestrator3dStyle),
    orchestratorIcon: enumOr('orchestratorIcon', def.orchestratorIcon),
    hideThinkingProse: boolOr('hideThinkingProse', def.hideThinkingProse),
    collapseToolDetails: boolOr('collapseToolDetails', def.collapseToolDetails),
    stepPlanDockEnabled: boolOr('stepPlanDockEnabled', def.stepPlanDockEnabled),
    showPlanModeMarkers: boolOr('showPlanModeMarkers', def.showPlanModeMarkers !== false),
    phaseAutoFold: boolOr('phaseAutoFold', def.phaseAutoFold !== false),
    quarantineEosLeaks: boolOr('quarantineEosLeaks', def.quarantineEosLeaks !== false),
    autoFoldEvidence: boolOr('autoFoldEvidence', def.autoFoldEvidence !== false),
    resumeBannerEnabled,
    overviewUsageEnabled: boolOr('overviewUsageEnabled', def.overviewUsageEnabled),
    overviewUsageDefaultPeriod: enumOr('overviewUsageDefaultPeriod', def.overviewUsageDefaultPeriod),
    quotaDisplayMode: enumOr('quotaDisplayMode', def.quotaDisplayMode ?? 'used'),
    subagentFooterEnabled: boolOr('subagentFooterEnabled', def.subagentFooterEnabled),
    sidebarProjectCapEnabled: false,
    sidebarProjectMaxPerProject: sanitizeSidebarCapInt(src.sidebarProjectMaxPerProject, 1, 20, def.sidebarProjectMaxPerProject),
    sidebarProjectMaxTotal: sanitizeSidebarCapInt(src.sidebarProjectMaxTotal, 2, 40, def.sidebarProjectMaxTotal),
    sidebarProjectSortMode: enumOr('sidebarProjectSortMode', def.sidebarProjectSortMode ?? 'recent'),
    sidebarProjectSortCooldownSec: sanitizeSidebarSortCooldownSec(
      src.sidebarProjectSortCooldownSec,
      def.sidebarProjectSortCooldownSec ?? 300
    ),
    opusGateMode,
    opusGateModel: enumOr('opusGateModel', STUDIO_PREFS_ENUMS.opusGateModel.has(def.opusGateModel)
      ? def.opusGateModel : DEFAULT_STUDIO_PREFS.opusGateModel),
    opusGateMinQuota5hPct: clampInt(src.opusGateMinQuota5hPct, 0, 80, def.opusGateMinQuota5hPct),
    opusGateMinQuotaWeeklyPct: clampInt(src.opusGateMinQuotaWeeklyPct, 0, 60, def.opusGateMinQuotaWeeklyPct),
    opusGateMaxAutoPerSession: clampInt(src.opusGateMaxAutoPerSession, 1, 5, def.opusGateMaxAutoPerSession),
    opusGateCheckpoints: sanitizeOpusCheckpoints(src.opusGateCheckpoints, def),
    codexPluginEnabled: boolOr('codexPluginEnabled', Boolean(def.codexPluginEnabled)),
    codexExecEnabled: boolOr('codexExecEnabled', Boolean(def.codexExecEnabled)),
    codexExecMinQuotaPct: clampInt(src.codexExecMinQuotaPct, 0, 80, def.codexExecMinQuotaPct ?? 5),
    codexRelayAllowedRepos: sanitizeCodexRelayAllowedRepos(src.codexRelayAllowedRepos, def.codexRelayAllowedRepos),
    browserPluginEnabled: boolOr('browserPluginEnabled', Boolean(def.browserPluginEnabled)),
    computerUsePluginEnabled: boolOr('computerUsePluginEnabled', Boolean(def.computerUsePluginEnabled)),
    browserProfiles: sanitizeBrowserProfiles(src.browserProfiles, def.browserProfiles),
    browserDefaultProfileId: sanitizeBrowserDefaultProfileId(src.browserDefaultProfileId, def.browserDefaultProfileId),
    browserSlots: sanitizeBrowserSlots(src.browserSlots, def.browserSlots),
    cuaRuntime: sanitizeCuaRuntime(src.cuaRuntime, def.cuaRuntime),
    autoCompactMode,
    ...sanitizeAutoCompactThresholds(src, def),
    autoCompactMinWaitSec: DEFAULT_STUDIO_PREFS.autoCompactMinWaitSec,
    autoCompactEosLeakGuard: false,
    autoCompactTriggers,
    anchorsMode,
    conversationMemoryEnabled: boolOr('conversationMemoryEnabled', def.conversationMemoryEnabled !== false),
    fleetDelegationEnabled: boolOr('fleetDelegationEnabled', def.fleetDelegationEnabled !== false),
    fastIoRulesEnabled: boolOr('fastIoRulesEnabled', def.fastIoRulesEnabled !== false),
    fleetVerifyMode,
    commandGuardMode: enumOr('commandGuardMode', def.commandGuardMode ?? 'catastrophic'),
    motionLevel: enumOr('motionLevel', def.motionLevel),
    appearanceWallpaper: enumOr('appearanceWallpaper', def.appearanceWallpaper ?? 'none'),
    appearanceWallpaperOpacity: clampOptInt(src.appearanceWallpaperOpacity, 0, 100, def.appearanceWallpaperOpacity ?? 35),
    appearanceWallpaperBlur: clampOptInt(src.appearanceWallpaperBlur, 0, 32, def.appearanceWallpaperBlur ?? 8),
    appearanceWallpaperDim: clampOptInt(src.appearanceWallpaperDim, 0, 85, def.appearanceWallpaperDim ?? 35),
    appearanceRadiusScale: enumOr('appearanceRadiusScale', def.appearanceRadiusScale ?? 'default'),
    appearanceAccent: enumOr('appearanceAccent', def.appearanceAccent ?? 'default'),
    uiModules: {
      ...DEFAULT_UI_MODULES, ...pickBooleans(def.uiModules, UI_MODULE_KEYS), ...ui.uiModules,
      claudeUxHideSidebarProjects: false,
    },
    cjkFontScale: ui.cjkFontScale ?? DEFAULT_STUDIO_PREFS.cjkFontScale,
    uiState: ui.uiState,
    projectHub: sanitizeProjectHubPrefs(src.projectHub),
    installEpoch: sanitizeMetaString(src.installEpoch, def.installEpoch ?? ''),
    ...(uiPrefsUpdatedAt > 0 ? { uiPrefsUpdatedAt } : {}),
  };
}
