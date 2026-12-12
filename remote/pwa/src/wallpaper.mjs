/**
 * AGY Studio Remote PWA — Adaptive Background Wallpaper & Contrast Calibration
 * Pure-DOM, zero inline style: strings (CSP style-src 'self' & img-src 'self' data: compliant).
 */
import { DEFAULT_MAX_ATTACHMENTS, MAX_MAX_ATTACHMENTS, MIN_MAX_ATTACHMENTS, btn, div, el, normalizeMaxAttachments, setHidden, span } from './ui-helpers.mjs';
import { syncNativeAppBrightness } from './native-bridge.mjs';
export { DEFAULT_MAX_ATTACHMENTS, MAX_MAX_ATTACHMENTS, MIN_MAX_ATTACHMENTS, normalizeMaxAttachments };
const stopEv = (fn) => (ev) => { ev?.stopPropagation?.(); fn?.(); };

export const WALLPAPER_STORAGE_KEYS = Object.freeze({
  id: 'ui.wallpaper',
  tone: 'ui.wallpaperTone',
  opacity: 'ui.wallpaperOpacity',
  blur: 'ui.wallpaperBlur',
  radius: 'ui.cardRadius',
  surfaceAlpha: 'ui.surfaceAlpha',
  custom: 'ui.wallpaperCustom',
  projectGap: 'ui.projectGap',
  customThemes: 'ui.customThemes',
  activeCustomTheme: 'ui.activeCustomTheme',
  glassLevel: 'ui.liquidGlassLevel',
  brightnessMode: 'ui.brightnessMode',
  brightnessDelta: 'ui.brightnessDelta',
  brightnessFixed: 'ui.brightnessFixed',
  brightnessDarkOnly: 'ui.brightnessDarkOnly',
  maxAttachments: 'ui.maxAttachments',
});
export const MAX_CUSTOM_THEMES = 12;
export const DEFAULT_GLASS_LEVEL = 'medium';
export const GLASS_LEVELS = Object.freeze([
  { id: 'low', label: '低', blurPx: 8, satPct: 125, hint: '低 · 8px 省电' },
  { id: 'medium', label: '中', blurPx: 16, satPct: 150, hint: '中 · 16px 均衡' },
  { id: 'high', label: '高', blurPx: 26, satPct: 170, hint: '高 · 26px 极致' },
]);
export const BRIGHTNESS_MODES = Object.freeze([
  { id: 'system', label: '跟随系统' },
  { id: 'delta', label: '跟随 + 偏移' },
  { id: 'fixed', label: '固定亮度' },
]);
export const DEFAULT_BRIGHTNESS_MODE = 'system';
export const DEFAULT_BRIGHTNESS_DELTA = 15;
export const MIN_BRIGHTNESS_DELTA = -30;
export const MAX_BRIGHTNESS_DELTA = 50;
export const DEFAULT_BRIGHTNESS_FIXED = 45;
export const MIN_BRIGHTNESS_FIXED = 5;
export const MAX_BRIGHTNESS_FIXED = 100;
export const DEFAULT_BRIGHTNESS_DARK_ONLY = true;

export const VISUAL_THEME_PACKS = Object.freeze(
  [
    ['classic', '经典默认', '原生液态玻璃', 'auto', 'default', 'none', 82, 0, 18, 64],
    ['azure-breeze', '澄澈海风', '浅色 · 青蓝雾感', 'light', 'slate-cobalt', 'wp-04', 48, 4, 20, 54],
    ['morning-moss', '晨光花房', '浅色 · 松烟护眼', 'light', 'moss-studio', 'wp-07', 52, 4, 20, 56],
    ['sakura-warm', '樱雨黄昏', '浅色 · 暖陶柔焦', 'light', 'claude-warm', 'wp-02', 52, 4, 20, 56],
    ['amber-cafe', '琥珀咖啡', '浅色 · 暖阳拿铁', 'light', 'graphite-amber', 'wp-10', 48, 4, 22, 56],
    ['lavender-glow', '雾紫晴光', '浅色 · 流光星紫', 'light', 'nebula-iris', 'wp-11', 44, 3, 22, 54],
    ['cozy-amber', '静谧书屋', '深色 · 琥珀暖灯', 'dark', 'graphite-amber', 'wp-03', 68, 0, 18, 48],
    ['cyber-iris', '星夜霓虹', '深色 · 星岚赛博', 'dark', 'nebula-iris', 'wp-01', 66, 0, 18, 46],
    ['starlight-mono', '银河列车', '深色 · 极简深空', 'dark', 'monochrome', 'wp-09', 70, 0, 18, 50],
    ['wisteria-moon', '紫藤月影', '深色 · 紫藤月夜', 'dark', 'nebula-iris', 'wp-05', 64, 0, 20, 46],
    ['aurora-snow', '极光雪境', '深色 · 极光冰蓝', 'dark', 'slate-cobalt', 'wp-06', 66, 0, 20, 48],
    ['crimson-bamboo', '绯红竹林', '深色 · 幽篁绯灯', 'dark', 'moss-studio', 'wp-08', 66, 0, 18, 48],
  ].map(([id, name, desc, mode, palette, wallpaper, opacity, blur, radius, surfaceAlpha]) => ({
    id,
    name,
    desc,
    mode,
    theme: mode,
    palette,
    wallpaper,
    opacity,
    blur,
    radius,
    surfaceAlpha,
  }))
);

export const BUILTIN_WALLPAPERS = Object.freeze(
  [
    ['wp-01', '星夜霓虹', 'dark'],
    ['wp-02', '樱雨黄昏', 'both'],
    ['wp-03', '静谧书屋', 'dark'],
    ['wp-04', '澄澈海风', 'light'],
    ['wp-05', '紫藤月影', 'dark'],
    ['wp-06', '极光雪境', 'dark'],
    ['wp-07', '晨光花房', 'light'],
    ['wp-08', '绯红竹林', 'dark'],
    ['wp-09', '银河列车', 'dark'],
    ['wp-10', '琥珀咖啡馆', 'both'],
    ['wp-11', '雾紫晴光', 'light'],
  ].map(([id, name, mode]) => ({ id, name, src: `/wallpapers/${id}.jpg`, mode }))
);

export const WALLPAPER_TONES = Object.freeze([
  { id: 'vivid', label: '清透', opacity: 56 },
  { id: 'balanced', label: '均衡', opacity: 82 },
  { id: 'soft', label: '柔和护眼', opacity: 100 },
]);

export const DEFAULT_PROJECT_GAP_PX = 6;
export const DEFAULT_WALLPAPER_BLUR_PX = 0;
export const MIN_WALLPAPER_BLUR_PX = 0;
export const MAX_WALLPAPER_BLUR_PX = 16;
export const DEFAULT_CARD_RADIUS_PX = 18;
export const MIN_CARD_RADIUS_PX = 10;
export const MAX_CARD_RADIUS_PX = 26;
export const DEFAULT_SURFACE_ALPHA = 64;
export const MIN_SURFACE_ALPHA = 12;
export const MAX_SURFACE_ALPHA = 95;
export const MIN_WALLPAPER_OPACITY = 20;
export const MAX_WALLPAPER_OPACITY = 100;

const SAFE_DATA_IMG_RE = /^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i;
const VALID_TONES = new Set(WALLPAPER_TONES.map((t) => t.id));
const TONE_TO_OPACITY = new Map(WALLPAPER_TONES.map((t) => [t.id, t.opacity]));
const BUILTIN_BY_ID = new Map(BUILTIN_WALLPAPERS.map((w) => [w.id, w]));
const THEME_PACK_BY_ID = new Map(VISUAL_THEME_PACKS.map((p) => [p.id, p]));

export function getVisualThemePack(id) {
  return THEME_PACK_BY_ID.get(String(id || '').trim()) || null;
}

export function matchVisualThemePack({ themePref = 'auto', palettePref = 'default', wallpaperId = 'none' } = {}) {
  const wp = String(wallpaperId || 'none');
  const pal = String(palettePref || 'default');
  const th = String(themePref || 'auto');
  for (const p of VISUAL_THEME_PACKS) {
    if (p.wallpaper !== wp || p.palette !== pal) continue;
    if (p.id === 'classic' || p.theme === th) return p.id;
  }
  return '';
}

const CUSTOM_THEME_SCALAR_KEYS = Object.freeze([
  'theme',
  'palette',
  'listStyle',
  'layout',
  'glass',
  'glassLevel',
  'wallpaper',
  'opacity',
  'blur',
  'radius',
  'surfaceAlpha',
  'projectGap',
  'brightnessMode',
  'brightnessDelta',
  'brightnessFixed',
  'brightnessDarkOnly',
  'maxAttachments',
]);

export function normalizeListStyle(raw) {
  return raw === 'project' || raw === 'recent' ? raw : 'auto';
}

export function normalizeLayoutPref(raw) {
  return raw === 'desktop' || raw === 'mobile' ? raw : 'auto';
}

export function normalizeBrightnessMode(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return s === 'delta' || s === 'fixed' ? s : DEFAULT_BRIGHTNESS_MODE;
}

export function normalizeBrightnessDelta(val) {
  return clampInt(val, MIN_BRIGHTNESS_DELTA, MAX_BRIGHTNESS_DELTA, DEFAULT_BRIGHTNESS_DELTA);
}

export function normalizeBrightnessFixed(val) {
  return clampInt(val, MIN_BRIGHTNESS_FIXED, MAX_BRIGHTNESS_FIXED, DEFAULT_BRIGHTNESS_FIXED);
}

export function normalizeBrightnessDarkOnly(val) {
  if (val === false || val === 'false' || val === '0' || val === 0) return false;
  return DEFAULT_BRIGHTNESS_DARK_ONLY;
}

export function formatBrightnessDelta(val) {
  const d = normalizeBrightnessDelta(val);
  return d > 0 ? `+${d}%` : `${d}%`;
}

export function resolveDarkTheme(themePref = 'auto') {
  if (themePref === 'dark') return true;
  if (themePref === 'light') return false;
  try {
    return Boolean(typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)')?.matches);
  } catch {
    return false;
  }
}

export function readInitialBrightnessPrefs() {
  const rawDelta = safeReadLs(WALLPAPER_STORAGE_KEYS.brightnessDelta, '');
  const rawFixed = safeReadLs(WALLPAPER_STORAGE_KEYS.brightnessFixed, '');
  const rawDarkOnly = safeReadLs(WALLPAPER_STORAGE_KEYS.brightnessDarkOnly, '');
  return {
    brightnessMode: normalizeBrightnessMode(safeReadLs(WALLPAPER_STORAGE_KEYS.brightnessMode, DEFAULT_BRIGHTNESS_MODE)),
    brightnessDelta: normalizeBrightnessDelta(rawDelta === '' ? DEFAULT_BRIGHTNESS_DELTA : Number(rawDelta)),
    brightnessFixed: normalizeBrightnessFixed(rawFixed === '' ? DEFAULT_BRIGHTNESS_FIXED : Number(rawFixed)),
    brightnessDarkOnly: rawDarkOnly === '' ? DEFAULT_BRIGHTNESS_DARK_ONLY : normalizeBrightnessDarkOnly(rawDarkOnly),
  };
}

export function writeBrightnessPrefs({ brightnessMode, brightnessDelta, brightnessFixed, brightnessDarkOnly } = {}) {
  if (brightnessMode !== undefined) safeWriteLs(WALLPAPER_STORAGE_KEYS.brightnessMode, normalizeBrightnessMode(brightnessMode));
  if (brightnessDelta !== undefined) safeWriteLs(WALLPAPER_STORAGE_KEYS.brightnessDelta, String(normalizeBrightnessDelta(brightnessDelta)));
  if (brightnessFixed !== undefined) safeWriteLs(WALLPAPER_STORAGE_KEYS.brightnessFixed, String(normalizeBrightnessFixed(brightnessFixed)));
  if (brightnessDarkOnly !== undefined) safeWriteLs(WALLPAPER_STORAGE_KEYS.brightnessDarkOnly, normalizeBrightnessDarkOnly(brightnessDarkOnly) ? 'true' : 'false');
}

export function applyBrightnessPrefs(prefs = {}, themePref = 'auto') {
  const mode = normalizeBrightnessMode(prefs.brightnessMode ?? prefs.mode);
  const delta = normalizeBrightnessDelta(prefs.brightnessDelta ?? prefs.delta);
  const fixed = normalizeBrightnessFixed(prefs.brightnessFixed ?? prefs.fixed);
  const darkOnly = normalizeBrightnessDarkOnly(prefs.brightnessDarkOnly ?? prefs.darkOnly);
  const isDark = typeof prefs.isDark === 'boolean' ? prefs.isDark : resolveDarkTheme(themePref);
  syncNativeAppBrightness({ mode, delta, fixed, darkOnly, isDark });
  return { brightnessMode: mode, brightnessDelta: delta, brightnessFixed: fixed, brightnessDarkOnly: darkOnly };
}

export function readMaxAttachments() {
  const raw = safeReadLs(WALLPAPER_STORAGE_KEYS.maxAttachments, '');
  return normalizeMaxAttachments(raw === '' ? DEFAULT_MAX_ATTACHMENTS : Number(raw));
}

export function writeMaxAttachments(val) {
  const norm = normalizeMaxAttachments(val);
  safeWriteLs(WALLPAPER_STORAGE_KEYS.maxAttachments, String(norm));
  return norm;
}

export function normalizeComposerFooter(raw) {
  const o = raw && typeof raw === 'object' ? raw : {};
  return {
    context: o.context !== false,
    speed: o.speed !== false,
    quota: o.quota !== false,
  };
}

export function normalizeCustomTheme(raw, idx = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const nm = String(raw.name || '').trim().slice(0, 24) || `我的主题 ${idx + 1}`;
  const id = String(raw.id || '').trim().slice(0, 48) || `ct-${Date.now().toString(36)}-${idx}`;
  const th = raw.theme === 'light' || raw.theme === 'dark' ? raw.theme : 'auto';
  const pal = String(raw.palette || 'default').trim() || 'default';
  const cu = sanitizeCustomWallpaperUrl(raw.customUrl || '');
  const wp = normalizeWallpaperId(raw.wallpaper || 'none', cu);
  return {
    id,
    name: nm,
    theme: th,
    palette: pal,
    listStyle: normalizeListStyle(raw.listStyle),
    layout: normalizeLayoutPref(raw.layout),
    glass: raw.glass !== false,
    glassLevel: normalizeGlassLevel(raw.glassLevel),
    wallpaper: wp,
    customUrl: wp === 'custom' ? cu : '',
    opacity: normalizeWallpaperOpacity(raw.opacity),
    blur: normalizeWallpaperBlurPx(raw.blur),
    radius: normalizeCardRadiusPx(raw.radius),
    surfaceAlpha: normalizeSurfaceAlpha(raw.surfaceAlpha),
    projectGap: normalizeProjectGapPx(raw.projectGap),
    brightnessMode: normalizeBrightnessMode(raw.brightnessMode),
    brightnessDelta: normalizeBrightnessDelta(raw.brightnessDelta),
    brightnessFixed: normalizeBrightnessFixed(raw.brightnessFixed),
    brightnessDarkOnly: normalizeBrightnessDarkOnly(raw.brightnessDarkOnly),
    composerFooter: normalizeComposerFooter(raw.composerFooter),
    maxAttachments: normalizeMaxAttachments(raw.maxAttachments),
  };
}

export function readCustomThemes() {
  try {
    const raw = safeReadLs(WALLPAPER_STORAGE_KEYS.customThemes, '');
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    const out = [];
    const seen = new Set();
    for (let i = 0; i < arr.length && out.length < MAX_CUSTOM_THEMES; i += 1) {
      const t = normalizeCustomTheme(arr[i], out.length);
      if (t && !seen.has(t.id)) {
        seen.add(t.id);
        out.push(t);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function backfillCustomThemes(currentSnapshot = {}) {
  try {
    const rawStr = safeReadLs(WALLPAPER_STORAGE_KEYS.customThemes, '');
    if (!rawStr) return { list: [], changed: false };
    const arr = JSON.parse(rawStr);
    if (!Array.isArray(arr)) return { list: [], changed: false };
    const snap = currentSnapshot && typeof currentSnapshot === 'object' ? currentSnapshot : {};
    const snapFooter = normalizeComposerFooter(snap.composerFooter ?? snap.composerFooterVis);
    const snapValues = {
      theme: snap.theme ?? snap.themePref,
      palette: snap.palette ?? snap.palettePref,
      listStyle: snap.listStyle ?? snap.sidebarGroupBy,
      layout: snap.layout ?? snap.layoutPref,
      glass: snap.glass ?? snap.liquidGlassPref,
      glassLevel: snap.glassLevel ?? snap.liquidGlassLevel,
      wallpaper: snap.wallpaper ?? snap.wallpaperId,
      opacity: snap.opacity ?? snap.wallpaperOpacity,
      blur: snap.blur ?? snap.wallpaperBlurPx,
      radius: snap.radius ?? snap.cardRadiusPx,
      surfaceAlpha: snap.surfaceAlpha,
      projectGap: snap.projectGap ?? snap.projectGapPx,
      brightnessMode: snap.brightnessMode,
      brightnessDelta: snap.brightnessDelta,
      brightnessFixed: snap.brightnessFixed,
      brightnessDarkOnly: snap.brightnessDarkOnly,
    };
    const out = [];
    const seen = new Set();
    let changed = false;
    for (let i = 0; i < arr.length && out.length < MAX_CUSTOM_THEMES; i += 1) {
      const raw = arr[i];
      if (!raw || typeof raw !== 'object') continue;
      const merged = { ...raw };
      for (const k of CUSTOM_THEME_SCALAR_KEYS) {
        if (!Object.prototype.hasOwnProperty.call(raw, k) || raw[k] === undefined || raw[k] === null) {
          if (snapValues[k] !== undefined) {
            merged[k] = snapValues[k];
            if (k === 'wallpaper' && snapValues[k] === 'custom' && (raw.customUrl === undefined || raw.customUrl === null)) {
              merged.customUrl = snap.customUrl ?? snap.wallpaperCustomUrl ?? '';
            }
          }
          changed = true;
        }
      }
      if (!raw.composerFooter || typeof raw.composerFooter !== 'object') {
        merged.composerFooter = { ...snapFooter };
        changed = true;
      } else {
        const cf = { ...raw.composerFooter };
        for (const sk of ['context', 'speed', 'quota']) {
          if (
            !Object.prototype.hasOwnProperty.call(raw.composerFooter, sk) ||
            raw.composerFooter[sk] === undefined ||
            raw.composerFooter[sk] === null
          ) {
            cf[sk] = snapFooter[sk];
            changed = true;
          }
        }
        merged.composerFooter = cf;
      }
      const norm = normalizeCustomTheme(merged, out.length);
      if (norm && !seen.has(norm.id)) {
        seen.add(norm.id);
        out.push(norm);
      }
    }
    if (changed) {
      safeWriteLs(WALLPAPER_STORAGE_KEYS.customThemes, out.length ? JSON.stringify(out) : '');
    }
    return { list: out, changed };
  } catch {
    return { list: readCustomThemes(), changed: false };
  }
}

export function saveCustomTheme(entry, existing = undefined) {
  const cur = Array.isArray(existing) ? existing.slice() : readCustomThemes();
  const baseName = String(entry?.name || '').trim().slice(0, 24) || `我的主题 ${cur.length + 1}`;
  const key = baseName.toLowerCase();
  const hitIdx = cur.findIndex((t) => (entry?.id && t.id === entry.id) || t.name.toLowerCase() === key);
  const norm = normalizeCustomTheme(
    { ...entry, name: baseName, id: hitIdx >= 0 ? cur[hitIdx].id : `ct-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}` },
    cur.length
  );
  if (!norm) return { ok: false, reason: 'invalid', list: cur };
  const next = hitIdx >= 0 ? cur.map((t, i) => (i === hitIdx ? norm : t)) : [norm, ...cur].slice(0, MAX_CUSTOM_THEMES);
  const saved = safeWriteLs(WALLPAPER_STORAGE_KEYS.customThemes, JSON.stringify(next));
  return saved ? { ok: true, theme: norm, list: next, updated: hitIdx >= 0 } : { ok: false, reason: 'quota', list: cur };
}

export function deleteCustomTheme(id, existing = undefined) {
  const cur = Array.isArray(existing) ? existing.slice() : readCustomThemes();
  const hit = cur.find((t) => t.id === id) || null;
  if (!hit) return { ok: false, removed: null, list: cur };
  const next = cur.filter((t) => t.id !== id);
  safeWriteLs(WALLPAPER_STORAGE_KEYS.customThemes, next.length ? JSON.stringify(next) : '');
  return { ok: true, removed: hit, list: next };
}

export function formatCustomThemeDesc(t) {
  const mode = normalizeBrightnessMode(t?.brightnessMode);
  const br =
    mode === 'delta'
      ? `·亮${formatBrightnessDelta(t?.brightnessDelta)}`
      : mode === 'fixed'
        ? `·亮${normalizeBrightnessFixed(t?.brightnessFixed)}%`
        : '';
  return `透${t.surfaceAlpha}%·圆${t.radius}${t.blur ? `·柔${t.blur}` : ''}${br}`;
}

export function readActiveCustomThemeId(list = undefined) {
  const raw = String(safeReadLs(WALLPAPER_STORAGE_KEYS.activeCustomTheme, '') || '').trim();
  if (!raw) return '';
  const themes = Array.isArray(list) ? list : readCustomThemes();
  return themes.some((t) => t.id === raw) ? raw : '';
}

export function writeActiveCustomThemeId(id) {
  const clean = String(id || '').trim();
  safeWriteLs(WALLPAPER_STORAGE_KEYS.activeCustomTheme, clean);
  return clean;
}

export function matchCustomTheme(s = {}, list = []) {
  const th = s.themePref === 'light' || s.themePref === 'dark' ? s.themePref : 'auto';
  const pal = String(s.palettePref || 'default');
  const ls = normalizeListStyle(s.listStyle ?? s.sidebarGroupBy);
  const ly = normalizeLayoutPref(s.layoutPref ?? s.layout);
  const gl = s.liquidGlassPref !== false;
  const gll = normalizeGlassLevel(s.liquidGlassLevel ?? s.glassLevel);
  const wp = String(s.wallpaperId || 'none');
  const cu = wp === 'custom' ? sanitizeCustomWallpaperUrl(s.wallpaperCustomUrl || '') : '';
  const op = normalizeWallpaperOpacity(s.wallpaperOpacity);
  const bl = normalizeWallpaperBlurPx(s.wallpaperBlurPx);
  const rd = normalizeCardRadiusPx(s.cardRadiusPx);
  const al = normalizeSurfaceAlpha(s.surfaceAlpha);
  const gp = normalizeProjectGapPx(s.projectGapPx);
  const bm = normalizeBrightnessMode(s.brightnessMode);
  const bd = normalizeBrightnessDelta(s.brightnessDelta);
  const bf = normalizeBrightnessFixed(s.brightnessFixed);
  const bdo = normalizeBrightnessDarkOnly(s.brightnessDarkOnly);
  const cf = normalizeComposerFooter(s.composerFooterVis ?? s.composerFooter);
  for (const t of Array.isArray(list) ? list : []) {
    const tcf = normalizeComposerFooter(t.composerFooter);
    if (
      t.theme === th &&
      t.palette === pal &&
      normalizeListStyle(t.listStyle) === ls &&
      normalizeLayoutPref(t.layout) === ly &&
      Boolean(t.glass) === gl &&
      normalizeGlassLevel(t.glassLevel) === gll &&
      t.wallpaper === wp &&
      (wp !== 'custom' || t.customUrl === cu) &&
      t.opacity === op &&
      t.blur === bl &&
      t.radius === rd &&
      t.surfaceAlpha === al &&
      t.projectGap === gp &&
      normalizeBrightnessMode(t.brightnessMode) === bm &&
      normalizeBrightnessDelta(t.brightnessDelta) === bd &&
      normalizeBrightnessFixed(t.brightnessFixed) === bf &&
      normalizeBrightnessDarkOnly(t.brightnessDarkOnly) === bdo &&
      tcf.context === cf.context &&
      tcf.speed === cf.speed &&
      tcf.quota === cf.quota
    ) {
      return t.id;
    }
  }
  return '';
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (Number.isFinite(n) && val !== '' && val !== null && val !== undefined) {
    return Math.max(min, Math.min(max, Math.round(n)));
  }
  return fallback;
}

export function normalizeWallpaperBlurPx(val) {
  return clampInt(val, MIN_WALLPAPER_BLUR_PX, MAX_WALLPAPER_BLUR_PX, DEFAULT_WALLPAPER_BLUR_PX);
}

export function normalizeCardRadiusPx(val) {
  return clampInt(val, MIN_CARD_RADIUS_PX, MAX_CARD_RADIUS_PX, DEFAULT_CARD_RADIUS_PX);
}

export function normalizeSurfaceAlpha(val) {
  return clampInt(val, MIN_SURFACE_ALPHA, MAX_SURFACE_ALPHA, DEFAULT_SURFACE_ALPHA);
}

function safeReadLs(key, fallback = '') {
  try {
    const v = typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
    return v === null ? fallback : v;
  } catch {
    return fallback;
  }
}

function safeWriteLs(key, value) {
  try {
    if (typeof localStorage === 'undefined') return false;
    if (!value) localStorage.removeItem(key);
    else localStorage.setItem(key, String(value));
    return true;
  } catch {
    return false;
  }
}

export function normalizeWallpaperTone(tone) {
  const t = String(tone || '').trim().toLowerCase();
  return VALID_TONES.has(t) ? t : 'balanced';
}

export function normalizeWallpaperOpacity(opacity, fallbackTone = 'balanced') {
  const n = Number(opacity);
  if (Number.isFinite(n) && opacity !== '' && opacity !== null && opacity !== undefined) {
    return Math.max(MIN_WALLPAPER_OPACITY, Math.min(MAX_WALLPAPER_OPACITY, Math.round(n)));
  }
  return TONE_TO_OPACITY.get(normalizeWallpaperTone(fallbackTone)) ?? 82;
}

export function matchWallpaperToneForOpacity(opacity) {
  const op = normalizeWallpaperOpacity(opacity);
  const hit = WALLPAPER_TONES.find((t) => t.opacity === op);
  return hit ? hit.id : '';
}

export function normalizeProjectGapPx(gap) {
  const n = Number(gap);
  if (Number.isFinite(n) && gap !== '' && gap !== null && gap !== undefined) {
    return Math.max(0, Math.min(20, Math.round(n)));
  }
  return DEFAULT_PROJECT_GAP_PX;
}

export function readInitialAppearanceTuning() {
  const rawGap = safeReadLs(WALLPAPER_STORAGE_KEYS.projectGap, '');
  const rawBlur = safeReadLs(WALLPAPER_STORAGE_KEYS.blur, '');
  const rawRadius = safeReadLs(WALLPAPER_STORAGE_KEYS.radius, '');
  const rawAlpha = safeReadLs(WALLPAPER_STORAGE_KEYS.surfaceAlpha, '');
  return {
    projectGapPx: normalizeProjectGapPx(rawGap === '' ? DEFAULT_PROJECT_GAP_PX : Number(rawGap)),
    wallpaperBlurPx: normalizeWallpaperBlurPx(rawBlur === '' ? DEFAULT_WALLPAPER_BLUR_PX : Number(rawBlur)),
    cardRadiusPx: normalizeCardRadiusPx(rawRadius === '' ? DEFAULT_CARD_RADIUS_PX : Number(rawRadius)),
    surfaceAlpha: normalizeSurfaceAlpha(rawAlpha === '' ? DEFAULT_SURFACE_ALPHA : Number(rawAlpha)),
  };
}

export function writeAppearanceTuning({ wallpaperBlurPx, cardRadiusPx, surfaceAlpha, projectGapPx } = {}) {
  if (wallpaperBlurPx !== undefined) safeWriteLs(WALLPAPER_STORAGE_KEYS.blur, String(normalizeWallpaperBlurPx(wallpaperBlurPx)));
  if (cardRadiusPx !== undefined) safeWriteLs(WALLPAPER_STORAGE_KEYS.radius, String(normalizeCardRadiusPx(cardRadiusPx)));
  if (surfaceAlpha !== undefined) safeWriteLs(WALLPAPER_STORAGE_KEYS.surfaceAlpha, String(normalizeSurfaceAlpha(surfaceAlpha)));
  if (projectGapPx !== undefined) safeWriteLs(WALLPAPER_STORAGE_KEYS.projectGap, String(normalizeProjectGapPx(projectGapPx)));
}

export function applyAppearanceTuning({ wallpaperBlurPx, cardRadiusPx, surfaceAlpha, projectGapPx } = {}) {
  const out = {};
  const style = typeof document !== 'undefined' ? document.documentElement?.style : null;
  if (wallpaperBlurPx !== undefined) {
    const b = normalizeWallpaperBlurPx(wallpaperBlurPx);
    out.wallpaperBlurPx = b;
    if (style) {
      style.setProperty('--wp-blur', `${b}px`);
      style.setProperty('--wp-scale', b > 0 ? '1.07' : '1');
    }
  }
  if (cardRadiusPx !== undefined) {
    const r = normalizeCardRadiusPx(cardRadiusPx);
    out.cardRadiusPx = r;
    if (style) style.setProperty('--rc-card-r', `${r}px`);
  }
  if (surfaceAlpha !== undefined) {
    const a = normalizeSurfaceAlpha(surfaceAlpha);
    out.surfaceAlpha = a;
    if (style) style.setProperty('--rc-glass-a', String(a / 100));
  }
  if (projectGapPx !== undefined) {
    const g = normalizeProjectGapPx(projectGapPx);
    out.projectGapPx = g;
    if (style) style.setProperty('--rc-proj-gap', `${g}px`);
  }
  return out;
}

export function readInitialProjectGap() {
  return readInitialAppearanceTuning().projectGapPx;
}

export function writeProjectGap(gap) {
  const norm = normalizeProjectGapPx(gap);
  writeAppearanceTuning({ projectGapPx: norm });
  return norm;
}

export function applyProjectGapPref(gap) {
  return applyAppearanceTuning({ projectGapPx: gap }).projectGapPx;
}

export function normalizeGlassLevel(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return s === 'low' || s === 'high' ? s : DEFAULT_GLASS_LEVEL;
}

export function readLiquidGlassLevel() {
  return normalizeGlassLevel(safeReadLs(WALLPAPER_STORAGE_KEYS.glassLevel, DEFAULT_GLASS_LEVEL));
}

export function writeLiquidGlassLevel(level) {
  const norm = normalizeGlassLevel(level);
  safeWriteLs(WALLPAPER_STORAGE_KEYS.glassLevel, norm);
  return norm;
}

export function applyLiquidGlassLevel(level) {
  const norm = normalizeGlassLevel(level);
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.setAttribute('data-glass-level', norm);
  }
  return norm;
}

export function sanitizeCustomWallpaperUrl(url) {
  const s = String(url || '').trim();
  if (!s || s.length > 2_800_000) return '';
  return SAFE_DATA_IMG_RE.test(s) ? s : '';
}

export function normalizeWallpaperId(id, customUrl = '') {
  const v = String(id || '').trim();
  if (!v || v === 'none') return 'none';
  if (BUILTIN_BY_ID.has(v)) return v;
  if (v === 'custom' && sanitizeCustomWallpaperUrl(customUrl)) return 'custom';
  return 'none';
}

export function resolveWallpaperSrc(id, customUrl = '') {
  const normId = normalizeWallpaperId(id, customUrl);
  if (normId === 'none') return '';
  if (normId === 'custom') return sanitizeCustomWallpaperUrl(customUrl);
  return BUILTIN_BY_ID.get(normId)?.src || '';
}

export function getWallpaperSummaryLabel(id) {
  if (!id || id === 'none') return '默认背景';
  if (id === 'custom') return '自定义壁纸';
  return BUILTIN_BY_ID.get(id)?.name || '默认背景';
}

export function getWallpaperToneLabel(tone, opacity = undefined) {
  if (opacity !== undefined && opacity !== null) {
    const op = normalizeWallpaperOpacity(opacity, tone);
    const matched = matchWallpaperToneForOpacity(op);
    if (matched) return WALLPAPER_TONES.find((t) => t.id === matched)?.label || `${op}%`;
    return `自定义 ${op}%`;
  }
  const norm = normalizeWallpaperTone(tone);
  return WALLPAPER_TONES.find((t) => t.id === norm)?.label || '均衡';
}

export function readInitialWallpaperPrefs() {
  const customUrl = sanitizeCustomWallpaperUrl(safeReadLs(WALLPAPER_STORAGE_KEYS.custom, ''));
  const id = normalizeWallpaperId(safeReadLs(WALLPAPER_STORAGE_KEYS.id, 'none'), customUrl);
  const rawTone = safeReadLs(WALLPAPER_STORAGE_KEYS.tone, 'balanced');
  const rawOp = safeReadLs(WALLPAPER_STORAGE_KEYS.opacity, '');
  const opacity = normalizeWallpaperOpacity(rawOp === '' ? undefined : Number(rawOp), rawTone);
  const matchedTone = matchWallpaperToneForOpacity(opacity);
  return {
    wallpaperId: id,
    wallpaperTone: matchedTone || 'custom',
    wallpaperOpacity: opacity,
    wallpaperCustomUrl: customUrl,
  };
}

export function writeWallpaperPrefs({ id, tone, opacity, customUrl } = {}) {
  let ok = true;
  if (customUrl !== undefined) {
    const clean = sanitizeCustomWallpaperUrl(customUrl);
    if (customUrl && !clean) return false;
    ok = safeWriteLs(WALLPAPER_STORAGE_KEYS.custom, clean) && ok;
  }
  if (id !== undefined) {
    const effectiveCustom = customUrl !== undefined ? customUrl : safeReadLs(WALLPAPER_STORAGE_KEYS.custom, '');
    ok = safeWriteLs(WALLPAPER_STORAGE_KEYS.id, normalizeWallpaperId(id, effectiveCustom)) && ok;
  }
  if (opacity !== undefined) {
    const normOp = normalizeWallpaperOpacity(opacity, tone);
    const matched = matchWallpaperToneForOpacity(normOp);
    ok = safeWriteLs(WALLPAPER_STORAGE_KEYS.opacity, String(normOp)) && ok;
    ok = safeWriteLs(WALLPAPER_STORAGE_KEYS.tone, matched || 'custom') && ok;
  } else if (tone !== undefined) {
    const normTone = normalizeWallpaperTone(tone);
    const presetOp = TONE_TO_OPACITY.get(normTone) ?? 82;
    ok = safeWriteLs(WALLPAPER_STORAGE_KEYS.tone, normTone) && ok;
    ok = safeWriteLs(WALLPAPER_STORAGE_KEYS.opacity, String(presetOp)) && ok;
  }
  return ok;
}

export function applyWallpaperPrefs({ id = 'none', tone = 'balanced', opacity = undefined, customUrl = '' } = {}) {
  const normOp = normalizeWallpaperOpacity(opacity, tone);
  const matchedTone = matchWallpaperToneForOpacity(normOp);
  const effectiveTone = matchedTone || 'custom';
  const src = resolveWallpaperSrc(id, customUrl);
  const active = Boolean(src);
  if (typeof document === 'undefined') {
    return { active, id: active ? id : 'none', tone: effectiveTone, opacity: normOp, src };
  }
  const root = document.documentElement;
  root.setAttribute('data-wallpaper', active ? 'on' : 'off');
  root.setAttribute('data-wp-tone', effectiveTone);
  if (root.style) root.style.setProperty('--wp-op', String(normOp / 100));

  const body = document.body;
  if (!body) return { active, id: active ? id : 'none', tone: effectiveTone, opacity: normOp, src };

  let layer = document.getElementById('rc-wp-layer');
  if (!active) {
    if (layer) layer.remove();
    return { active: false, id: 'none', tone: effectiveTone, opacity: normOp, src: '' };
  }
  if (!layer) {
    layer = el(
      'div',
      { id: 'rc-wp-layer', className: 'rc-wp-layer', 'aria-hidden': 'true' },
      el('img', { className: 'rc-wp-img', alt: '' }),
      el('div', { className: 'rc-wp-scrim' })
    );
    body.insertBefore(layer, body.firstChild);
  }
  const img = layer.querySelector('.rc-wp-img');
  if (img && img.getAttribute('src') !== src) {
    img.setAttribute('src', src);
  }
  return { active: true, id: normalizeWallpaperId(id, customUrl), tone: effectiveTone, opacity: normOp, src };
}

export function compressCustomWallpaperFile(file, { maxEdge = 1080, quality = 0.8 } = {}) {
  return new Promise((resolve, reject) => {
    if (!file || typeof FileReader === 'undefined') {
      reject(new Error('当前环境不支持读取本地图片'));
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.onload = () => {
      const rawUrl = typeof reader.result === 'string' ? reader.result : '';
      if (!rawUrl.startsWith('data:image/')) {
        reject(new Error('请选择有效的图片文件'));
        return;
      }
      if (typeof Image === 'undefined' || typeof document === 'undefined') {
        resolve(rawUrl);
        return;
      }
      const img = new Image();
      img.onerror = () => reject(new Error('图片解码失败'));
      img.onload = () => {
        try {
          const w = img.naturalWidth || img.width || 1;
          const h = img.naturalHeight || img.height || 1;
          const scale = Math.min(1, maxEdge / Math.max(w, h));
          const tw = Math.max(1, Math.round(w * scale));
          const th = Math.max(1, Math.round(h * scale));
          const canvas = document.createElement('canvas');
          canvas.width = tw;
          canvas.height = th;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            resolve(rawUrl);
            return;
          }
          ctx.drawImage(img, 0, 0, tw, th);
          const out = canvas.toDataURL('image/jpeg', quality);
          resolve(out);
        } catch {
          resolve(rawUrl);
        }
      };
      img.src = rawUrl;
    };
    reader.readAsDataURL(file);
  });
}

export function buildWallpaperPickerGroups({
  wallpaperId = 'none',
  wallpaperTone = 'balanced',
  wallpaperOpacity = undefined,
  wallpaperBlurPx = DEFAULT_WALLPAPER_BLUR_PX,
  wallpaperCustomUrl = '',
  onSelectWallpaper = null,
  onSelectTone = null,
  onSelectOpacity = null,
  onSelectBlur = null,
  onPickCustomFile = null,
} = {}) {
  const normId = normalizeWallpaperId(wallpaperId, wallpaperCustomUrl);
  const normOp = normalizeWallpaperOpacity(wallpaperOpacity, wallpaperTone);
  const matchedTone = matchWallpaperToneForOpacity(normOp);
  const customSafe = sanitizeCustomWallpaperUrl(wallpaperCustomUrl);
  const groups = [];

  if (onSelectTone || onSelectOpacity || onSelectBlur) {
    const tuningItems = [buildAppearancePreviewBlock({ wallpaperId: normId, wallpaperCustomUrl: customSafe })];
    if (onSelectTone || onSelectOpacity) {
      const segBtns = WALLPAPER_TONES.map((t) =>
        btn('rc-theme-seg-btn', t.label, stopEv(() => (onSelectTone ? onSelectTone(t.id) : onSelectOpacity?.(t.opacity, { commit: true }))), { role: 'radio', 'aria-checked': matchedTone === t.id ? 'true' : 'false', 'data-wp-tone-opt': t.id })
      );

      const valPill = span('rc-range-val', `${normOp}%`);
      const syncOpacityUi = (nextOp) => {
        const hit = matchWallpaperToneForOpacity(nextOp);
        valPill.textContent = `${nextOp}%`;
        for (const b of segBtns) b.setAttribute('aria-checked', b.getAttribute('data-wp-tone-opt') === hit ? 'true' : 'false');
      };
      const slider = createScrollSafeRange({
        min: MIN_WALLPAPER_OPACITY, max: MAX_WALLPAPER_OPACITY, value: normOp, ariaLabel: '背景遮罩浓度', normalize: normalizeWallpaperOpacity,
        onLive: (nextOp) => { syncOpacityUi(nextOp); onSelectOpacity?.(nextOp, { commit: false }); },
        onCommit: (nextOp) => { syncOpacityUi(nextOp); onSelectOpacity?.(nextOp, { commit: true }); },
      });

      tuningItems.push(
        div('rc-more-seg-block',
          div('rc-range-head', span('rc-more-row-title', '背景遮罩浓度'), valPill),
          el('div', { className: 'rc-theme-seg', role: 'radiogroup', 'aria-label': '背景通透度预设' }, ...segBtns),
          div('rc-range-row', span('rc-range-end', '更清透'), slider, span('rc-range-end', '更护眼'))
        )
      );
    }
    if (onSelectBlur) {
      tuningItems.push(buildRangeSliderBlock({ title: '背景模糊度 (Blur)', ariaLabel: '背景模糊度', min: MIN_WALLPAPER_BLUR_PX, max: MAX_WALLPAPER_BLUR_PX, value: normalizeWallpaperBlurPx(wallpaperBlurPx), unit: 'px', lowLabel: '清晰', highLabel: '柔焦', normalize: normalizeWallpaperBlurPx, onSelect: onSelectBlur }));
    }
    tuningItems.push(div('rc-more-card-note', '模糊与遮罩仅作用于底层壁纸，确保前景文字与代码 100% 锐利清晰；浅色下建议开启 3–6px 柔焦。'));
    groups.push(tuningItems);
  }

  const fileInput = onPickCustomFile
    ? el('input', { type: 'file', accept: 'image/*', className: 'rc-hidden', onChange: (ev) => { const f = ev?.target?.files?.[0]; if (ev?.target) ev.target.value = ''; if (f) onPickCustomFile(f); } })
    : null;

  const mkTile = ({ id, name, badge = '', isDefault = false, isUpload = false, src = '', onClick }) => {
    const selected = normId === id && !isUpload;
    return btn(
      `rc-wp-tile${isDefault ? ' is-default' : ''}${isUpload ? ' is-upload' : ''}`,
      null,
      stopEv(onClick),
      { 'data-wp-id': id, 'aria-pressed': selected ? 'true' : 'false' },
      src ? el('img', { className: 'rc-wp-thumb', src, alt: name, loading: 'lazy' }) : span('rc-wp-placeholder', isUpload ? '+' : '✦', { 'aria-hidden': 'true' }),
      badge ? span('rc-wp-mode-tag', badge) : null,
      selected ? span('rc-wp-check', '✓', { 'aria-hidden': 'true' }) : null,
      span('rc-wp-label', name)
    );
  };

  const tiles = [mkTile({ id: 'none', name: '默认背景', isDefault: true, onClick: () => onSelectWallpaper?.('none') })];
  if (customSafe) tiles.push(mkTile({ id: 'custom', name: '我的壁纸', src: customSafe, onClick: () => onSelectWallpaper?.('custom') }));
  if (fileInput) tiles.push(mkTile({ id: 'upload', name: customSafe ? '更换相册图' : '相册上传', isUpload: true, onClick: () => fileInput.click() }));
  for (const wp of BUILTIN_WALLPAPERS) tiles.push(mkTile({ id: wp.id, name: wp.name, badge: wp.mode === 'light' ? '浅' : wp.mode === 'dark' ? '深' : '通', src: wp.src, onClick: () => onSelectWallpaper?.(wp.id) }));

  groups.push([div('rc-wp-grid-wrap', fileInput, div('rc-wp-grid', ...tiles))]);
  return groups;
}

function createScrollSafeRange({ min, max, value, ariaLabel, normalize, onLive, onCommit }) {
  let curVal = String(normalize(value));
  let tActive = false;
  let tAxis = '';
  let tStartX = 0;
  let tStartY = 0;
  let tStartScroll = 0;
  let tMovedVal = null;
  let tGuardUntil = 0;

  const mapTouchX = (sl, clientX) => {
    const rect = sl.getBoundingClientRect?.();
    if (rect && rect.width > 0) {
      const pad = Math.min(10, rect.width * 0.1);
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left - pad) / Math.max(1, rect.width - pad * 2)));
      return normalize(min + ratio * (max - min));
    }
    return normalize(sl.value);
  };

  let sl = null;
  const finishTouch = (ev) => {
    if (!tActive) return;
    const committed = ev?.type !== 'touchcancel' && tAxis === 'x' && tMovedVal !== null;
    const hadLive = tMovedVal !== null;
    const finalVal = tMovedVal;
    tActive = false;
    tAxis = '';
    tMovedVal = null;
    tGuardUntil = Date.now() + 350;
    if (committed) {
      curVal = String(finalVal);
      if (sl) sl.value = curVal;
      onCommit?.(finalVal);
    } else {
      if (sl) sl.value = curVal;
      if (hadLive) onLive?.(normalize(curVal));
    }
  };

  sl = el('input', {
    type: 'range',
    className: 'rc-range',
    min: String(min),
    max: String(max),
    step: '1',
    value: curVal,
    'aria-label': ariaLabel,
    onClick: (ev) => ev?.stopPropagation?.(),
    onPointerDown: (ev) => {
      if (ev?.pointerType === 'touch') {
        tActive = true;
        tAxis = '';
        tMovedVal = null;
        sl.value = curVal;
      }
    },
    onPointerCancel: (ev) => {
      if (ev?.pointerType === 'touch') finishTouch({ type: 'touchcancel' });
    },
    onInput: (ev) => {
      ev?.stopPropagation?.();
      if (tActive || Date.now() < tGuardUntil) {
        if (tAxis !== 'x') sl.value = curVal;
        return;
      }
      const v = normalize(ev?.target?.value);
      curVal = String(v);
      onLive?.(v);
    },
    onChange: (ev) => {
      ev?.stopPropagation?.();
      if (tActive || Date.now() < tGuardUntil) {
        if (tAxis !== 'x') sl.value = curVal;
        return;
      }
      const v = normalize(ev?.target?.value);
      curVal = String(v);
      onCommit?.(v);
    },
  });

  sl.addEventListener(
    'touchstart',
    (ev) => {
      const t = ev.touches?.[0];
      if (!t) return;
      tActive = true;
      tAxis = '';
      tMovedVal = null;
      tStartX = t.clientX;
      tStartY = t.clientY;
      tStartScroll = sl.closest?.('.rc-more-body')?.scrollTop || 0;
      sl.value = curVal;
    },
    { passive: true }
  );

  sl.addEventListener(
    'touchmove',
    (ev) => {
      if (!tActive) return;
      const t = ev.touches?.[0];
      if (!t) return;
      const dx = Math.abs(t.clientX - tStartX);
      const dy = Math.abs(t.clientY - tStartY);
      const ds = Math.abs((sl.closest?.('.rc-more-body')?.scrollTop || 0) - tStartScroll);
      if (!tAxis) {
        if (ds > 2 || (dy > 6 && dy >= dx * 0.85)) {
          tAxis = 'y';
        } else if (dx >= 8 && dx > dy * 1.35) {
          tAxis = 'x';
        }
      }
      if (tAxis === 'x') {
        if (ev.cancelable) ev.preventDefault();
        const v = mapTouchX(sl, t.clientX);
        sl.value = String(v);
        if (v !== tMovedVal) {
          tMovedVal = v;
          onLive?.(v);
        }
      } else {
        sl.value = curVal;
      }
    },
    { passive: false }
  );

  sl.addEventListener('touchend', finishTouch, { passive: true });
  sl.addEventListener('touchcancel', finishTouch, { passive: true });
  return sl;
}

function buildRangeSliderBlock(o) {
  if (!o.onSelect) return null;
  const u = o.unit || '';
  const fmt = typeof o.formatValue === 'function' ? o.formatValue : (v) => `${v}${u}`;
  const cur = o.normalize(o.value);
  const vp = el('span', { className: 'rc-range-val', text: fmt(cur) });
  const sl = createScrollSafeRange({
    min: o.min,
    max: o.max,
    value: cur,
    ariaLabel: o.ariaLabel || o.title,
    normalize: o.normalize,
    onLive: (v) => {
      vp.textContent = fmt(v);
      o.onSelect(v, { commit: false });
    },
    onCommit: (v) => {
      vp.textContent = fmt(v);
      o.onSelect(v, { commit: true });
    },
  });
  return el(
    'div',
    { className: 'rc-more-seg-block' },
    el('div', { className: 'rc-range-head' }, el('span', { className: 'rc-more-row-title', text: o.title }), vp),
    el('div', { className: 'rc-range-row' }, el('span', { className: 'rc-range-end', text: o.lowLabel || '' }), sl, el('span', { className: 'rc-range-end', text: o.highLabel || '' }))
  );
}

export function buildCustomThemeBlock({
  customThemes = [],
  activeCustomId = '',
  onApplyCustomTheme = null,
  onSaveCustomTheme = null,
  onDeleteCustomTheme = null,
} = {}) {
  if (!onSaveCustomTheme && !onApplyCustomTheme) return null;
  const list = Array.isArray(customThemes) ? customThemes : [];
  const activeTheme = activeCustomId ? list.find((t) => t.id === activeCustomId) || null : null;
  const addLabel = activeTheme ? '+ 另存为' : '+ 保存当前';
  const inp = el('input', {
    type: 'text',
    className: 'rc-ct-input',
    maxLength: 24,
    placeholder: `主题名称（默认：我的主题 ${list.length + 1}）`,
    'aria-label': '自定义主题名称',
    onClick: (ev) => ev?.stopPropagation?.(),
    onKeyDown: (ev) => {
      ev?.stopPropagation?.();
      if (ev.key === 'Enter') {
        ev.preventDefault();
        submit();
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        toggleForm(false);
      }
    },
  });
  const form = el('div', { className: 'rc-ct-form rc-hidden', onClick: (ev) => ev?.stopPropagation?.() });
  const addBtn = onSaveCustomTheme
    ? btn('rc-ct-add', addLabel, stopEv(() => toggleForm(form.classList.contains('rc-hidden'))), { 'data-save-custom-theme-open': 'true' })
    : null;
  const toggleForm = (show) => {
    setHidden(form, !show);
    if (addBtn) addBtn.textContent = show ? '收起' : addLabel;
    if (show) { inp.value = ''; setTimeout(() => inp.focus?.(), 0); }
  };
  const submit = () => { const nm = inp.value.trim(); toggleForm(false); onSaveCustomTheme?.(nm); };
  form.append(
    inp,
    btn('rc-ct-btn is-primary', '保存', stopEv(submit), { 'data-save-custom-theme-confirm': 'true' }),
    btn('rc-ct-btn', '取消', stopEv(() => toggleForm(false)))
  );

  const cards = list.map((t) => {
    const active = activeCustomId === t.id;
    const src = resolveWallpaperSrc(t.wallpaper, t.customUrl);
    const mt = t.theme === 'light' ? '浅' : t.theme === 'dark' ? '深' : '自';
    const desc = formatCustomThemeDesc(t);
    const cardBtn = el(
      'button',
      {
        type: 'button',
        className: `rc-tp-card${src ? '' : ' is-classic'}`,
        'data-custom-theme': t.id,
        'aria-pressed': active ? 'true' : 'false',
        onClick: (ev) => {
          ev?.stopPropagation?.();
          onApplyCustomTheme?.(t.id);
        },
      },
      src ? el('img', { className: 'rc-tp-bg', src, alt: t.name, loading: 'lazy' }) : null,
      el('span', { className: 'rc-tp-scrim', 'data-mode': t.theme, 'aria-hidden': 'true' }),
      el('span', { className: 'rc-wp-mode-tag', text: active ? `${mt} ✓` : mt }),
      el(
        'span',
        { className: 'rc-tp-meta' },
        el('span', { className: 'rc-tp-name', text: t.name }),
        el('span', { className: 'rc-tp-desc', text: desc })
      )
    );
    let delArmed = false;
    const delBtn = onDeleteCustomTheme
      ? el('button', {
          type: 'button',
          className: 'rc-ct-del',
          'data-del-custom-theme': t.id,
          'aria-label': `删除主题 ${t.name}`,
          text: '×',
          onClick: (ev) => {
            ev?.stopPropagation?.();
            if (!delArmed) {
              delArmed = true;
              delBtn.textContent = '删?';
              delBtn.setAttribute('data-confirm', 'true');
              return;
            }
            onDeleteCustomTheme(t.id);
          },
        })
      : null;
    return el('div', { className: 'rc-tp-wrap' }, cardBtn, delBtn);
  });

  return el(
    'div',
    { className: 'rc-more-seg-block' },
    el(
      'div',
      { className: 'rc-range-head' },
      el('span', { className: 'rc-more-row-title', text: list.length ? `我的自定义主题 (${list.length})` : '我的自定义主题' }),
      addBtn
    ),
    form,
    list.length
      ? el('div', { className: 'rc-tp-strip' }, ...cards)
      : el('div', { className: 'rc-ct-empty', text: '调好本页所有显示与界面配置（外观、配色、列表、视图、亮度、玻璃、壁纸与底栏）后，点「+ 保存当前」即可存为专属主题。' }),
    activeTheme
      ? el('div', { className: 'rc-ct-empty', text: `正在使用「${activeTheme.name}」，修改本页任意显示配置将自动更新保存。` })
      : null
  );
}

export function buildThemePackStrip({ activePackId = '', onApplyThemePack = null } = {}) {
  if (!onApplyThemePack) return null;
  const cards = VISUAL_THEME_PACKS.map((pack) => {
    const active = activePackId === pack.id;
    const wpSrc = pack.wallpaper && pack.wallpaper !== 'none' ? BUILTIN_BY_ID.get(pack.wallpaper)?.src || '' : '';
    const modeTag = pack.mode === 'light' ? '浅' : pack.mode === 'dark' ? '深' : '默认';
    return el(
      'button',
      {
        type: 'button',
        className: `rc-tp-card${pack.id === 'classic' ? ' is-classic' : ''}`,
        'data-theme-pack': pack.id,
        'aria-pressed': active ? 'true' : 'false',
        onClick: (ev) => {
          ev?.stopPropagation?.();
          onApplyThemePack(pack.id);
        },
      },
      wpSrc
        ? el('img', { className: 'rc-tp-bg', src: wpSrc, alt: pack.name, loading: 'lazy' })
        : el('span', { className: 'rc-tp-classic-orb', 'aria-hidden': 'true' }),
      el('span', { className: 'rc-tp-scrim', 'data-mode': pack.mode, 'aria-hidden': 'true' }),
      el('span', { className: 'rc-wp-mode-tag', text: modeTag }),
      active ? el('span', { className: 'rc-wp-check', text: '✓', 'aria-hidden': 'true' }) : null,
      el(
        'span',
        { className: 'rc-tp-meta' },
        el('span', { className: 'rc-tp-name', text: pack.name }),
        el('span', { className: 'rc-tp-desc', text: pack.desc })
      )
    );
  });
  return el(
    'div',
    { className: 'rc-more-seg-block' },
    el(
      'div',
      { className: 'rc-range-head' },
      el('span', { className: 'rc-more-row-title', text: '一键视觉主题' }),
      el('span', { className: 'rc-range-end', text: '联动外观·配色·壁纸' })
    ),
    el('div', { className: 'rc-tp-strip' }, ...cards)
  );
}

export function buildAppearancePreviewBlock({ wallpaperId = 'none', wallpaperCustomUrl = '' } = {}) {
  const src = resolveWallpaperSrc(wallpaperId, wallpaperCustomUrl);
  const card = (n, bc, bt, sub) =>
    div('rc-tune-pv-card', div('rc-tune-pv-head', span('rc-tune-pv-ico', null, { 'aria-hidden': 'true' }), span('rc-tune-pv-name', n), span(bc, bt)), sub ? div('rc-tune-pv-row', span('rc-tune-pv-dot', null, { 'aria-hidden': 'true' }), span('rc-tune-pv-sub', sub)) : null);
  return div(
    'rc-more-seg-block',
    div('rc-range-head', span('rc-more-row-title', '实时效果示例'), span('rc-range-end', '拖动滑块即时生效')),
    el(
      'div',
      { className: `rc-tune-pv${src ? '' : ' is-orb'}`, 'aria-hidden': 'true' },
      src ? el('img', { className: 'rc-wp-img', src, alt: '' }) : null,
      src ? div('rc-wp-scrim') : null,
      div('rc-tune-pv-stack', card('gemini-test', 'rc-proj-running-badge', '1 进行', 'app优化 · 刚刚'), card('agy-studio', 'rc-proj-unread-badge', '2 未读'))
    )
  );
}

export function buildAppearanceTuningBlocks({
  wallpaperId = 'none',
  wallpaperCustomUrl = '',
  cardRadiusPx = DEFAULT_CARD_RADIUS_PX,
  surfaceAlpha = DEFAULT_SURFACE_ALPHA,
  projectGapPx = DEFAULT_PROJECT_GAP_PX,
  onSelectCardRadius = null,
  onSelectSurfaceAlpha = null,
  onSelectProjectGap = null,
} = {}) {
  const sliders = [
    buildRangeSliderBlock({
      title: '卡片圆角',
      ariaLabel: '卡片圆角',
      min: MIN_CARD_RADIUS_PX,
      max: MAX_CARD_RADIUS_PX,
      value: cardRadiusPx,
      unit: 'px',
      lowLabel: '利落',
      highLabel: '圆润',
      normalize: normalizeCardRadiusPx,
      onSelect: onSelectCardRadius,
    }),
    buildRangeSliderBlock({
      title: '卡片通透度',
      ariaLabel: '卡片通透度',
      min: MIN_SURFACE_ALPHA,
      max: MAX_SURFACE_ALPHA,
      value: surfaceAlpha,
      unit: '%',
      lowLabel: '极透',
      highLabel: '磨砂',
      normalize: normalizeSurfaceAlpha,
      onSelect: onSelectSurfaceAlpha,
    }),
    buildRangeSliderBlock({
      title: '主页项目间距',
      ariaLabel: '项目卡片间距',
      min: 0,
      max: 20,
      value: projectGapPx,
      unit: 'px',
      lowLabel: '紧凑',
      highLabel: '宽松',
      normalize: normalizeProjectGapPx,
      onSelect: onSelectProjectGap,
    }),
  ].filter(Boolean);
  if (!sliders.length) return [];
  return [buildAppearancePreviewBlock({ wallpaperId, wallpaperCustomUrl }), ...sliders];
}

export function buildMaxAttachmentsBlock({
  maxAttachments = DEFAULT_MAX_ATTACHMENTS,
  onSelectMaxAttachments = null,
} = {}) {
  if (!onSelectMaxAttachments) return null;
  return buildRangeSliderBlock({
    title: '单次附件数量上限',
    ariaLabel: '单次附件数量上限',
    min: MIN_MAX_ATTACHMENTS,
    max: MAX_MAX_ATTACHMENTS,
    value: normalizeMaxAttachments(maxAttachments),
    unit: ' 个',
    lowLabel: `${MIN_MAX_ATTACHMENTS} 个`,
    highLabel: `${MAX_MAX_ATTACHMENTS} 个`,
    normalize: normalizeMaxAttachments,
    onSelect: onSelectMaxAttachments,
  });
}

export function buildAppBrightnessBlocks({
  brightnessMode = DEFAULT_BRIGHTNESS_MODE,
  brightnessDelta = DEFAULT_BRIGHTNESS_DELTA,
  brightnessFixed = DEFAULT_BRIGHTNESS_FIXED,
  brightnessDarkOnly = DEFAULT_BRIGHTNESS_DARK_ONLY,
  isDarkTheme = true,
  systemBrightnessPct = -1,
  systemBrightnessAutomatic = false,
  onSelectMode = null,
  onSelectDelta = null,
  onSelectFixed = null,
  onToggleDarkOnly = null,
} = {}) {
  if (!onSelectMode) return [];
  const mode = normalizeBrightnessMode(brightnessMode);
  const delta = normalizeBrightnessDelta(brightnessDelta);
  const fixed = normalizeBrightnessFixed(brightnessFixed);
  const darkOnly = normalizeBrightnessDarkOnly(brightnessDarkOnly);
  const sysPct = Number.isFinite(Number(systemBrightnessPct)) && Number(systemBrightnessPct) >= 0 ? Math.round(Number(systemBrightnessPct)) : -1;
  const pausedByLight = mode !== 'system' && darkOnly && !isDarkTheme;

  const badgeTextFor = (d, f) => {
    if (mode === 'system') return '跟随系统';
    if (pausedByLight) return '浅色已暂停';
    return mode === 'delta' ? formatBrightnessDelta(d) : `${f}%`;
  };
  const noteTextFor = (d, f) => {
    if (mode === 'system') return '仅作用于当前 App 前台窗口，切出或锁屏自动恢复系统亮度；配置会随自定义主题保存。';
    if (pausedByLight) return '当前为浅色主题，亮度增强已暂停（切至深色或关闭上方开关后立即生效）。';
    if (mode === 'delta') {
      if (d === 0) return '当前偏移为 0%，与手机系统亮度一致；拖动滑块可即时预览。';
      if (systemBrightnessAutomatic) {
        return `手机已开启自动亮度，屏幕随环境光调节。仅调整 App 画面亮度 ${formatBrightnessDelta(d)}。`;
      }
      if (sysPct >= 0) {
        const eff = Math.max(2, Math.min(100, sysPct + d));
        return `跟随手机亮度实时微调（当前系统 ${sysPct}% → App ${eff}%），切出 App 自动恢复。`;
      }
      return `在手机当前亮度基础上实时偏移 ${formatBrightnessDelta(d)}，切出 App 或锁屏自动恢复。`;
    }
    return `App 前台固定为 ${f}% 亮度，切出或锁屏自动恢复系统亮度；配置会随自定义主题保存。`;
  };

  const statusPill = span('rc-range-val', badgeTextFor(delta, fixed));
  const noteEl = div('rc-more-card-note', noteTextFor(delta, fixed));

  const modeBlock = div(
    'rc-more-seg-block',
    div('rc-range-head', span('rc-more-row-title', 'App 屏幕亮度'), statusPill),
    el(
      'div',
      { className: 'rc-theme-seg', role: 'radiogroup', 'aria-label': 'App 屏幕亮度模式' },
      ...BRIGHTNESS_MODES.map((opt) =>
        btn('rc-theme-seg-btn', opt.label, stopEv(() => onSelectMode(opt.id)), {
          role: 'radio',
          'aria-checked': mode === opt.id ? 'true' : 'false',
          'data-brightness-mode-opt': opt.id,
        })
      )
    )
  );

  const items = [modeBlock];
  if (mode === 'delta' && onSelectDelta) {
    items.push(
      buildRangeSliderBlock({
        title: '相对系统亮度偏移',
        ariaLabel: '相对系统亮度偏移',
        min: MIN_BRIGHTNESS_DELTA,
        max: MAX_BRIGHTNESS_DELTA,
        value: delta,
        lowLabel: `${MIN_BRIGHTNESS_DELTA}%`,
        highLabel: `+${MAX_BRIGHTNESS_DELTA}%`,
        normalize: normalizeBrightnessDelta,
        formatValue: formatBrightnessDelta,
        onSelect: (v, opts) => {
          statusPill.textContent = badgeTextFor(v, fixed);
          noteEl.textContent = noteTextFor(v, fixed);
          onSelectDelta(v, opts);
        },
      })
    );
  } else if (mode === 'fixed' && onSelectFixed) {
    items.push(
      buildRangeSliderBlock({
        title: '固定屏幕亮度',
        ariaLabel: '固定屏幕亮度',
        min: MIN_BRIGHTNESS_FIXED,
        max: MAX_BRIGHTNESS_FIXED,
        value: fixed,
        unit: '%',
        lowLabel: `${MIN_BRIGHTNESS_FIXED}%`,
        highLabel: `${MAX_BRIGHTNESS_FIXED}%`,
        normalize: normalizeBrightnessFixed,
        onSelect: (v, opts) => {
          statusPill.textContent = badgeTextFor(delta, v);
          noteEl.textContent = noteTextFor(delta, v);
          onSelectFixed(v, opts);
        },
      })
    );
  }

  if (mode !== 'system' && onToggleDarkOnly) {
    items.push(
      btn(
        'rc-more-item rc-more-row',
        null,
        stopEv(() => onToggleDarkOnly()),
        { role: 'switch', 'aria-checked': darkOnly ? 'true' : 'false', 'data-brightness-dark-only': 'true' },
        span(
          'rc-more-row-main',
          null,
          null,
          span('rc-more-row-title', '仅深色主题生效'),
          span('rc-more-row-desc', '浅色主题自动恢复系统亮度，避免刺眼')
        ),
        span('rc-switch', null, { 'data-checked': darkOnly ? 'true' : 'false', 'aria-hidden': 'true' }, span('rc-switch-thumb'))
      )
    );
  }

  items.push(noteEl);
  return items.filter(Boolean);
}
