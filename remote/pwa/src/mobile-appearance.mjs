/**
 * AGY Studio Remote PWA — Storage Prefs, Theme/Palette/Liquid-Glass & Viewport Sync
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import {
  DEFAULT_PALETTE_ID,
  getThemeColorForPalette,
  normalizePaletteId,
} from './theme-palettes.mjs';

export const STORAGE_KEYS = {
  layoutPref: 'agy_remote_layout_mode',
  themePref: 'agy_remote_theme_v2',
  palettePref: 'agy_remote_palette_v1',
  liquidGlass: 'ui.liquidGlass',
  sidebarCollapsed: 'agy_remote_sidebar_collapsed',
  overviewCollapsed: 'agy_remote_overview_collapsed',
  sidebarWidth: 'agy_remote_sidebar_w',
  overviewWidth: 'agy_remote_overview_w',
  sidebarGroupBy: 'agy_remote_sidebar_group_v3',
  collapsedProjects: 'agy_remote_collapsed_projects',
  composerFooterVis: 'agy_remote_composer_footer_vis_v1',
  turboConfirmedCids: 'agy_remote_turbo_ack_cids_v1',
  newChatTurboDefault: 'agy_remote_new_chat_turbo_default_v1',
  agyBusySendMode: 'agy_remote_busy_send_mode_v1',
  agyBusySendByCid: 'agy_remote_busy_send_by_cid_v1',
};

function matchesIdentityScope(obj, identity) {
  if (!obj || !identity || !identity.deviceId) return false;
  if (String(obj.deviceId || '') !== String(identity.deviceId)) return false;
  const expectedFp = String(identity.gatewayFingerprint || '');
  if (expectedFp && String(obj.gatewayFingerprint || '') !== expectedFp) return false;
  return true;
}

export function readStoredPref(key, fallback) {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return fallback;
    const val = window.localStorage.getItem(key);
    return val === null ? fallback : val;
  } catch {
    return fallback;
  }
}

export function writeStoredPref(key, value) {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(key, String(value));
  } catch {}
}

export function readStoredJsonSet(key) {
  try {
    const raw = readStoredPref(key, '');
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? new Set(arr.map(String)) : new Set();
  } catch {
    return new Set();
  }
}

export function writeStoredJsonSet(key, setObj) {
  try {
    const arr = setObj instanceof Set ? Array.from(setObj).slice(0, 80) : [];
    writeStoredPref(key, JSON.stringify(arr));
  } catch {}
}

export function loadTurboConfirmedCids(identity) {
  if (!identity || !identity.deviceId) return new Set();
  try {
    const raw = readStoredPref(STORAGE_KEYS.turboConfirmedCids, '');
    if (!raw) return new Set();
    const obj = JSON.parse(raw);
    if (!matchesIdentityScope(obj, identity) || !Array.isArray(obj.cids)) return new Set();
    return new Set(obj.cids.map(String).filter(Boolean));
  } catch {
    return new Set();
  }
}

export function saveTurboConfirmedCid(identity, cascadeId, confirmed) {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    if (!identity?.deviceId) {
      window.localStorage.removeItem(STORAGE_KEYS.turboConfirmedCids);
      return;
    }
    const cid = String(cascadeId || '').trim();
    if (!cid) return;
    const set = loadTurboConfirmedCids(identity);
    if (confirmed) {
      set.delete(cid);
      set.add(cid);
    } else {
      set.delete(cid);
    }
    const cids = Array.from(set).slice(-120);
    writeStoredPref(
      STORAGE_KEYS.turboConfirmedCids,
      JSON.stringify({
        deviceId: String(identity.deviceId),
        gatewayFingerprint: String(identity.gatewayFingerprint || ''),
        cids,
        updatedAt: Date.now(),
      })
    );
  } catch {}
}

export function loadNewChatTurboDefault(identity) {
  if (!identity || !identity.deviceId) return false;
  try {
    const raw = readStoredPref(STORAGE_KEYS.newChatTurboDefault, '');
    if (!raw) return false;
    const obj = JSON.parse(raw);
    return Boolean(matchesIdentityScope(obj, identity) && obj.enabled === true);
  } catch {
    return false;
  }
}

export function saveNewChatTurboDefault(identity, enabled) {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    if (!identity?.deviceId) {
      window.localStorage.removeItem(STORAGE_KEYS.newChatTurboDefault);
      return;
    }
    writeStoredPref(
      STORAGE_KEYS.newChatTurboDefault,
      JSON.stringify({
        deviceId: String(identity.deviceId),
        gatewayFingerprint: String(identity.gatewayFingerprint || ''),
        enabled: Boolean(enabled),
        updatedAt: Date.now(),
      })
    );
  } catch {}
}

export function normalizeAgyBusySendMode(mode) {
  return mode === 'steer' ? 'steer' : 'queue';
}

export function loadAgyBusySendMode() {
  return normalizeAgyBusySendMode(readStoredPref(STORAGE_KEYS.agyBusySendMode, 'queue'));
}

export function saveAgyBusySendMode(mode) {
  const norm = normalizeAgyBusySendMode(mode);
  writeStoredPref(STORAGE_KEYS.agyBusySendMode, norm);
  return norm;
}

export function loadAgyBusySendByCid() {
  const out = Object.create(null);
  try {
    const raw = readStoredPref(STORAGE_KEYS.agyBusySendByCid, '');
    if (!raw) return out;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed)) {
        const cid = String(k || '').trim();
        if (cid && (v === 'queue' || v === 'steer')) out[cid] = v;
      }
    }
  } catch {}
  return out;
}

export function saveAgyBusySendForCid(mapObj, cid, mode) {
  const next = Object.create(null);
  if (mapObj && typeof mapObj === 'object') {
    for (const [k, v] of Object.entries(mapObj)) {
      if (k && (v === 'queue' || v === 'steer')) next[k] = v;
    }
  }
  const cleanCid = String(cid || '').trim();
  if (cleanCid) {
    if (mode === 'queue' || mode === 'steer') {
      delete next[cleanCid];
      next[cleanCid] = mode;
    } else {
      delete next[cleanCid];
    }
  }
  const entries = Object.entries(next).slice(-120);
  const trimmed = Object.create(null);
  for (const [k, v] of entries) trimmed[k] = v;
  try {
    writeStoredPref(STORAGE_KEYS.agyBusySendByCid, JSON.stringify(trimmed));
  } catch {}
  return trimmed;
}

export function resolveAgyBusySendMode(state, cid = '') {
  const cleanCid = String(cid || state?.selectedId || '').trim();
  const perCid = cleanCid ? state?.agyBusySendByCid?.[cleanCid] : '';
  if (perCid === 'queue' || perCid === 'steer') {
    return { mode: perCid, isSessionOverride: true };
  }
  return { mode: normalizeAgyBusySendMode(state?.agyBusySendMode), isSessionOverride: false };
}

export function loadComposerFooterVis() {
  const def = { context: true, speed: true, quota: true };
  try {
    const raw = readStoredPref(STORAGE_KEYS.composerFooterVis, '');
    if (!raw) return def;
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object') return def;
    return {
      context: obj.context !== false,
      speed: obj.speed !== false,
      quota: obj.quota !== false,
    };
  } catch {
    return def;
  }
}

export function saveComposerFooterVis(vis) {
  const clean = {
    context: vis?.context !== false,
    speed: vis?.speed !== false,
    quota: vis?.quota !== false,
  };
  writeStoredPref(STORAGE_KEYS.composerFooterVis, JSON.stringify(clean));
  return clean;
}

export function layoutButtonLabel(pref) {
  if (pref === 'desktop') return '视图: 桌面';
  if (pref === 'mobile') return '视图: 移动';
  return '视图: 自动';
}

export function themeButtonLabel(pref) {
  if (pref === 'light') return '外观: 浅色';
  if (pref === 'dark') return '外观: 深色';
  return '外观: 跟随系统';
}

export function mergeStepsByIdx(olderSteps, newerSteps) {
  const byIdx = new Map();
  for (const s of Array.isArray(olderSteps) ? olderSteps : []) {
    if (s && Number.isInteger(s.idx)) byIdx.set(s.idx, s);
  }
  for (const s of Array.isArray(newerSteps) ? newerSteps : []) {
    if (s && Number.isInteger(s.idx)) byIdx.set(s.idx, s);
  }
  return Array.from(byIdx.values()).sort((a, b) => a.idx - b.idx);
}

export function applyPalettePref(palettePref = DEFAULT_PALETTE_ID) {
  const normalized = normalizePaletteId(palettePref);
  if (typeof document === 'undefined') return normalized;
  const root = document.documentElement;
  if (root) {
    if (normalized === DEFAULT_PALETTE_ID) root.removeAttribute('data-palette');
    else root.setAttribute('data-palette', normalized);
  }
  return normalized;
}

export function isLiquidGlassSupported() {
  try {
    if (typeof CSS === 'undefined' || typeof CSS.supports !== 'function') return true;
    return CSS.supports('backdrop-filter', 'blur(1px)') || CSS.supports('-webkit-backdrop-filter', 'blur(1px)');
  } catch {
    return true;
  }
}

export function isReducedTransparencyEnabled() {
  try {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return Boolean(window.matchMedia('(prefers-reduced-transparency: reduce)')?.matches);
  } catch {
    return false;
  }
}

export function readLiquidGlassPref() {
  return readStoredPref(STORAGE_KEYS.liquidGlass, 'on') !== 'off';
}

export function applyLiquidGlassPref(wanted = undefined) {
  const wantedBool = typeof wanted === 'boolean' ? wanted : readLiquidGlassPref();
  const supported = isLiquidGlassSupported();
  const reduced = isReducedTransparencyEnabled();
  const effectiveOn = Boolean(wantedBool && supported && !reduced);
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.setAttribute('data-glass', effectiveOn ? 'on' : 'off');
  }
  return { wanted: wantedBool, on: effectiveOn, supported, reduced };
}

export function bindLiquidGlassMediaListener(onChange) {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
  try {
    const mql = window.matchMedia('(prefers-reduced-transparency: reduce)');
    if (!mql) return () => {};
    const handler = () => onChange?.();
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', handler);
      return () => mql.removeEventListener('change', handler);
    }
    if (typeof mql.addListener === 'function') {
      mql.addListener(handler);
      return () => mql.removeListener(handler);
    }
  } catch {}
  return () => {};
}

export function readInitialAppearancePrefs() {
  const rawTheme = readStoredPref(STORAGE_KEYS.themePref, 'dark');
  const themePref = rawTheme === 'light' || rawTheme === 'auto' ? rawTheme : 'dark';
  const palettePref = normalizePaletteId(readStoredPref(STORAGE_KEYS.palettePref, DEFAULT_PALETTE_ID));
  const liquidGlassPref = readLiquidGlassPref();
  return { themePref, palettePref, liquidGlassPref };
}

export function applyNativeThemeSync(state, mode, palette, onUpdated) {
  const nextMode = mode === 'light' || mode === 'dark' ? mode : 'auto';
  const nextPalette = normalizePaletteId(palette);
  state.themePref = nextMode;
  state.palettePref = nextPalette;
  writeStoredPref(STORAGE_KEYS.themePref, nextMode);
  writeStoredPref(STORAGE_KEYS.palettePref, nextPalette);
  applyThemePref(nextMode, nextPalette);
  onUpdated?.();
}

export function applyThemePref(pref = 'auto', palettePref = undefined) {
  if (typeof document === 'undefined') return 'auto';
  const normalized = pref === 'light' || pref === 'dark' ? pref : 'auto';
  const root = document.documentElement;
  if (root) {
    if (normalized === 'auto') root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', normalized);
  }
  const activePalette =
    palettePref !== undefined
      ? applyPalettePref(palettePref)
      : normalizePaletteId(root?.getAttribute('data-palette') || DEFAULT_PALETTE_ID);
  try {
    const darkMql =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)')
        : null;
    const dark = normalized === 'dark' || (normalized === 'auto' && Boolean(darkMql?.matches));
    const color = getThemeColorForPalette(activePalette, dark);
    let liveMeta = document.getElementById('rc-theme-color-live');
    if (!liveMeta && document.head) {
      liveMeta = document.createElement('meta');
      liveMeta.id = 'rc-theme-color-live';
      liveMeta.setAttribute('name', 'theme-color');
      document.head.appendChild(liveMeta);
    }
    if (liveMeta) liveMeta.setAttribute('content', color);
  } catch {}
  return normalized;
}

export function defaultOverviewCollapsed() {
  if (typeof window === 'undefined') return false;
  return window.innerWidth < 1180;
}

export function bindViewportHeightSync() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {};
  let rafId = 0;
  const apply = () => {
    rafId = 0;
    const innerH = Number(window.innerHeight || 0);
    const vvH = Number(window.visualViewport?.height || 0);
    const h = vvH > 0 && innerH > 0 ? Math.min(innerH, vvH) : vvH || innerH;
    if (h > 100) {
      document.documentElement.style.setProperty('--rc-app-h', `${Math.round(h)}px`);
    }
  };
  const schedule = () => {
    if (rafId) return;
    if (typeof window.requestAnimationFrame === 'function') {
      rafId = window.requestAnimationFrame(apply);
    } else {
      apply();
    }
  };
  const darkMql =
    typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  const syncThemeMeta = () => {
    applyThemePref(
      readStoredPref(STORAGE_KEYS.themePref, 'dark'),
      readStoredPref(STORAGE_KEYS.palettePref, DEFAULT_PALETTE_ID)
    );
  };
  apply();
  syncThemeMeta();
  window.addEventListener('resize', schedule);
  window.addEventListener('orientationchange', schedule);
  if (darkMql && typeof darkMql.addEventListener === 'function') {
    darkMql.addEventListener('change', syncThemeMeta);
  }
  if (window.visualViewport && typeof window.visualViewport.addEventListener === 'function') {
    window.visualViewport.addEventListener('resize', schedule);
  }
  return () => {
    window.removeEventListener('resize', schedule);
    window.removeEventListener('orientationchange', schedule);
    if (darkMql && typeof darkMql.removeEventListener === 'function') {
      darkMql.removeEventListener('change', syncThemeMeta);
    }
    if (window.visualViewport && typeof window.visualViewport.removeEventListener === 'function') {
      window.visualViewport.removeEventListener('resize', schedule);
    }
  };
}
