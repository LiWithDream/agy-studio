/**
 * AGY Studio Remote PWA — Adaptive Background Wallpaper & Contrast Calibration
 * Pure-DOM, zero inline style: strings (CSP style-src 'self' & img-src 'self' data: compliant).
 */
import { btn, el, readFileAsDataUrl, renderScaledCanvas } from './ui-helpers.mjs';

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
});
export const MAX_CUSTOM_THEMES = 12;
export const DEFAULT_GLASS_LEVEL = 'medium';
export const GLASS_LEVELS = Object.freeze([
  { id: 'low', label: '低', blurPx: 8, satPct: 125, hint: '低 · 8px 省电' },
  { id: 'medium', label: '中', blurPx: 16, satPct: 150, hint: '中 · 16px 均衡' },
  { id: 'high', label: '高', blurPx: 26, satPct: 170, hint: '高 · 26px 极致' },
]);

export const VISUAL_THEME_PACKS = Object.freeze(
  [
    ['classic', '经典默认', '原生液态玻璃', 'auto', 'default', 'none', 82, 0, 18, 64],
    ['azure-breeze', '澄澈海风', '浅色 · 青蓝雾感', 'light', 'slate-cobalt', 'wp-04', 48, 4, 20, 54],
    ['morning-moss', '晨光花房', '浅色 · 松烟护眼', 'light', 'moss-studio', 'wp-07', 52, 4, 20, 56],
    ['sakura-warm', '樱雨黄昏', '浅色 · 暖陶柔焦', 'light', 'claude-warm', 'wp-02', 52, 4, 20, 56],
    ['cozy-amber', '静谧书屋', '深色 · 琥珀暖灯', 'dark', 'graphite-amber', 'wp-03', 68, 0, 18, 48],
    ['cyber-iris', '星夜霓虹', '深色 · 星岚赛博', 'dark', 'nebula-iris', 'wp-01', 66, 0, 18, 46],
    ['starlight-mono', '银河列车', '深色 · 极简深空', 'dark', 'monochrome', 'wp-09', 70, 0, 18, 50],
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
]);

export function normalizeListStyle(raw) {
  return raw === 'project' || raw === 'recent' ? raw : 'auto';
}

export function normalizeLayoutPref(raw) {
  return raw === 'desktop' || raw === 'mobile' ? raw : 'auto';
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
    composerFooter: normalizeComposerFooter(raw.composerFooter),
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
  return `透${t.surfaceAlpha}%·圆${t.radius}${t.blur ? `·柔${t.blur}` : ''}`;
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
  return Number.isFinite(n) && val !== '' && val !== null && val !== undefined
    ? Math.max(min, Math.min(max, Math.round(n)))
    : fallback;
}

export const normalizeWallpaperBlurPx = (val) => clampInt(val, MIN_WALLPAPER_BLUR_PX, MAX_WALLPAPER_BLUR_PX, DEFAULT_WALLPAPER_BLUR_PX);
export const normalizeCardRadiusPx = (val) => clampInt(val, MIN_CARD_RADIUS_PX, MAX_CARD_RADIUS_PX, DEFAULT_CARD_RADIUS_PX);
export const normalizeSurfaceAlpha = (val) => clampInt(val, MIN_SURFACE_ALPHA, MAX_SURFACE_ALPHA, DEFAULT_SURFACE_ALPHA);
export const normalizeProjectGapPx = (gap) => clampInt(gap, 0, 20, DEFAULT_PROJECT_GAP_PX);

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
  return clampInt(
    opacity,
    MIN_WALLPAPER_OPACITY,
    MAX_WALLPAPER_OPACITY,
    TONE_TO_OPACITY.get(normalizeWallpaperTone(fallbackTone)) ?? 82
  );
}

export function matchWallpaperToneForOpacity(opacity) {
  const op = normalizeWallpaperOpacity(opacity);
  return WALLPAPER_TONES.find((t) => t.opacity === op)?.id || '';
}

const TUNING_SPECS = [
  [
    'wallpaperBlurPx',
    'blur',
    DEFAULT_WALLPAPER_BLUR_PX,
    normalizeWallpaperBlurPx,
    (s, v) => {
      s.setProperty('--wp-blur', `${v}px`);
      s.setProperty('--wp-scale', v > 0 ? '1.07' : '1');
    },
  ],
  ['cardRadiusPx', 'radius', DEFAULT_CARD_RADIUS_PX, normalizeCardRadiusPx, (s, v) => s.setProperty('--rc-card-r', `${v}px`)],
  ['surfaceAlpha', 'surfaceAlpha', DEFAULT_SURFACE_ALPHA, normalizeSurfaceAlpha, (s, v) => s.setProperty('--rc-glass-a', String(v / 100))],
  ['projectGapPx', 'projectGap', DEFAULT_PROJECT_GAP_PX, normalizeProjectGapPx, (s, v) => s.setProperty('--rc-proj-gap', `${v}px`)],
];

export function readInitialAppearanceTuning() {
  const out = {};
  for (const [prop, lsKey, defVal, norm] of TUNING_SPECS) {
    const raw = safeReadLs(WALLPAPER_STORAGE_KEYS[lsKey], '');
    out[prop] = norm(raw === '' ? defVal : Number(raw));
  }
  return out;
}

export function writeAppearanceTuning(opts = {}) {
  for (const [prop, lsKey, , norm] of TUNING_SPECS) {
    if (opts[prop] !== undefined) safeWriteLs(WALLPAPER_STORAGE_KEYS[lsKey], String(norm(opts[prop])));
  }
}

export function applyAppearanceTuning(opts = {}) {
  const out = {};
  const style = typeof document !== 'undefined' ? document.documentElement?.style : null;
  for (const [prop, , , norm, applyCss] of TUNING_SPECS) {
    if (opts[prop] !== undefined) {
      const v = norm(opts[prop]);
      out[prop] = v;
      if (style) applyCss(style, v);
    }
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
      'div.rc-wp-layer',
      { id: 'rc-wp-layer', 'aria-hidden': 'true' },
      el('img.rc-wp-img', { alt: '' }),
      el('div.rc-wp-scrim')
    );
    body.insertBefore(layer, body.firstChild);
  }
  const img = layer.querySelector('.rc-wp-img');
  if (img && img.getAttribute('src') !== src) img.setAttribute('src', src);
  return { active: true, id: normalizeWallpaperId(id, customUrl), tone: effectiveTone, opacity: normOp, src };
}

export async function compressCustomWallpaperFile(file, { maxEdge = 1080, quality = 0.8 } = {}) {
  const rawUrl = await readFileAsDataUrl(file, {
    unavailableErr: '当前环境不支持读取本地图片',
    readErr: '读取图片失败',
  });
  if (!rawUrl.startsWith('data:image/')) throw new Error('请选择有效的图片文件');
  if (typeof Image === 'undefined' || typeof document === 'undefined') return rawUrl;
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onerror = () => reject(new Error('图片解码失败'));
    img.onload = () => {
      try {
        const canvas = renderScaledCanvas(img, img.naturalWidth || img.width, img.naturalHeight || img.height, maxEdge);
        resolve(canvas ? canvas.toDataURL('image/jpeg', quality) : rawUrl);
      } catch {
        resolve(rawUrl);
      }
    };
    img.src = rawUrl;
  });
}

const stopClick = (fn) => (ev) => {
  ev?.stopPropagation?.();
  fn?.();
};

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
        btn(
          'rc-theme-seg-btn',
          t.label,
          stopClick(() => (onSelectTone ? onSelectTone(t.id) : onSelectOpacity?.(t.opacity, { commit: true }))),
          { role: 'radio', 'aria-checked': matchedTone === t.id ? 'true' : 'false', 'data-wp-tone-opt': t.id }
        )
      );
      const valPill = el('span.rc-range-val', `${normOp}%`);
      const syncOpacityUi = (nextOp) => {
        const hit = matchWallpaperToneForOpacity(nextOp);
        valPill.textContent = `${nextOp}%`;
        for (const b of segBtns) b.setAttribute('aria-checked', b.getAttribute('data-wp-tone-opt') === hit ? 'true' : 'false');
      };
      const slider = createScrollSafeRange({
        min: MIN_WALLPAPER_OPACITY,
        max: MAX_WALLPAPER_OPACITY,
        value: normOp,
        ariaLabel: '背景遮罩浓度',
        normalize: normalizeWallpaperOpacity,
        onLive: (nextOp) => {
          syncOpacityUi(nextOp);
          onSelectOpacity?.(nextOp, { commit: false });
        },
        onCommit: (nextOp) => {
          syncOpacityUi(nextOp);
          onSelectOpacity?.(nextOp, { commit: true });
        },
      });
      tuningItems.push(
        el(
          'div.rc-more-seg-block',
          el('div.rc-range-head', el('span.rc-more-row-title', '背景遮罩浓度'), valPill),
          el('div.rc-theme-seg', { role: 'radiogroup', 'aria-label': '背景通透度预设' }, ...segBtns),
          el('div.rc-range-row', el('span.rc-range-end', '更清透'), slider, el('span.rc-range-end', '更护眼'))
        )
      );
    }
    if (onSelectBlur) {
      tuningItems.push(
        buildRangeSliderBlock({
          title: '背景模糊度 (Blur)',
          ariaLabel: '背景模糊度',
          min: MIN_WALLPAPER_BLUR_PX,
          max: MAX_WALLPAPER_BLUR_PX,
          value: normalizeWallpaperBlurPx(wallpaperBlurPx),
          unit: 'px',
          lowLabel: '清晰',
          highLabel: '柔焦',
          normalize: normalizeWallpaperBlurPx,
          onSelect: onSelectBlur,
        })
      );
    }
    tuningItems.push(
      el('div.rc-more-card-note', '模糊与遮罩仅作用于底层壁纸，确保前景文字与代码 100% 锐利清晰；浅色下建议开启 3–6px 柔焦。')
    );
    groups.push(tuningItems);
  }

  const fileInput = onPickCustomFile
    ? el('input.rc-hidden', {
        type: 'file',
        accept: 'image/*',
        onChange: (ev) => {
          const f = ev?.target?.files?.[0];
          if (ev?.target) ev.target.value = '';
          if (f) onPickCustomFile(f);
        },
      })
    : null;

  const mkTile = ({ id, name, badge = '', isDefault = false, isUpload = false, src = '', onClick }) => {
    const selected = normId === id && !isUpload;
    return btn(
      `rc-wp-tile${isDefault ? ' is-default' : ''}${isUpload ? ' is-upload' : ''}`,
      [
        src
          ? el('img.rc-wp-thumb', { src, alt: name, loading: 'lazy' })
          : el('span.rc-wp-placeholder', { 'aria-hidden': 'true' }, isUpload ? '+' : '✦'),
        badge ? el('span.rc-wp-mode-tag', badge) : null,
        selected ? el('span.rc-wp-check', { 'aria-hidden': 'true' }, '✓') : null,
        el('span.rc-wp-label', name),
      ],
      stopClick(onClick),
      { 'data-wp-id': id, 'aria-pressed': selected ? 'true' : 'false' }
    );
  };

  const tiles = [
    mkTile({ id: 'none', name: '默认背景', isDefault: true, onClick: () => onSelectWallpaper?.('none') }),
    ...(customSafe ? [mkTile({ id: 'custom', name: '我的壁纸', src: customSafe, onClick: () => onSelectWallpaper?.('custom') })] : []),
    ...(fileInput
      ? [mkTile({ id: 'upload', name: customSafe ? '更换相册图' : '相册上传', isUpload: true, onClick: () => fileInput.click() })]
      : []),
    ...BUILTIN_WALLPAPERS.map((wp) =>
      mkTile({
        id: wp.id,
        name: wp.name,
        badge: wp.mode === 'light' ? '浅' : wp.mode === 'dark' ? '深' : '通',
        src: wp.src,
        onClick: () => onSelectWallpaper?.(wp.id),
      })
    ),
  ];

  groups.push([el('div.rc-wp-grid-wrap', fileInput, el('div.rc-wp-grid', ...tiles))]);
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
  let sl = null;

  const mapTouchX = (clientX) => {
    const rect = sl.getBoundingClientRect?.();
    if (rect && rect.width > 0) {
      const pad = Math.min(10, rect.width * 0.1);
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left - pad) / Math.max(1, rect.width - pad * 2)));
      return normalize(min + ratio * (max - min));
    }
    return normalize(sl.value);
  };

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

  const handleRange = (cb) => (ev) => {
    ev?.stopPropagation?.();
    if (tActive || Date.now() < tGuardUntil) {
      if (tAxis !== 'x') sl.value = curVal;
      return;
    }
    const v = normalize(ev?.target?.value);
    curVal = String(v);
    cb?.(v);
  };

  sl = el('input.rc-range', {
    type: 'range',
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
    onInput: handleRange(onLive),
    onChange: handleRange(onCommit),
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
        if (ds > 2 || (dy > 6 && dy >= dx * 0.85)) tAxis = 'y';
        else if (dx >= 8 && dx > dy * 1.35) tAxis = 'x';
      }
      if (tAxis === 'x') {
        if (ev.cancelable) ev.preventDefault();
        const v = mapTouchX(t.clientX);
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
  const cur = o.normalize(o.value);
  const vp = el('span.rc-range-val', `${cur}${u}`);
  const update = (commit) => (v) => {
    vp.textContent = `${v}${u}`;
    o.onSelect(v, { commit });
  };
  const sl = createScrollSafeRange({
    min: o.min,
    max: o.max,
    value: cur,
    ariaLabel: o.ariaLabel || o.title,
    normalize: o.normalize,
    onLive: update(false),
    onCommit: update(true),
  });
  return el(
    'div.rc-more-seg-block',
    el('div.rc-range-head', el('span.rc-more-row-title', o.title), vp),
    el('div.rc-range-row', el('span.rc-range-end', o.lowLabel || ''), sl, el('span.rc-range-end', o.highLabel || ''))
  );
}

function mkThemeCard({ isClassic, attr, id, active, src, fallbackBg, mode, modeTag, showCheck, name, desc, onClick }) {
  return btn(
    `rc-tp-card${isClassic ? ' is-classic' : ''}`,
    [
      src ? el('img.rc-tp-bg', { src, alt: name, loading: 'lazy' }) : fallbackBg,
      el('span.rc-tp-scrim', { 'data-mode': mode, 'aria-hidden': 'true' }),
      el('span.rc-wp-mode-tag', modeTag),
      showCheck ? el('span.rc-wp-check', { 'aria-hidden': 'true' }, '✓') : null,
      el('span.rc-tp-meta', el('span.rc-tp-name', name), el('span.rc-tp-desc', desc)),
    ],
    stopClick(onClick),
    { [attr]: id, 'aria-pressed': active ? 'true' : 'false' }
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
  const inp = el('input.rc-ct-input', {
    type: 'text',
    maxLength: 24,
    placeholder: `主题名称（默认：我的主题 ${list.length + 1}）`,
    'aria-label': '自定义主题名称',
    onClick: (ev) => ev?.stopPropagation?.(),
    onKeydown: (ev) => {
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
  const form = el('div.rc-ct-form.rc-hidden', { onClick: (ev) => ev?.stopPropagation?.() });
  const addBtn = onSaveCustomTheme
    ? btn('rc-ct-add', addLabel, stopClick(() => toggleForm(form.classList.contains('rc-hidden'))), { 'data-save-custom-theme-open': 'true' })
    : null;
  const toggleForm = (show) => {
    form.classList.toggle('rc-hidden', !show);
    if (addBtn) addBtn.textContent = show ? '收起' : addLabel;
    if (show) {
      inp.value = '';
      setTimeout(() => inp.focus?.(), 0);
    }
  };
  const submit = () => {
    const nm = inp.value.trim();
    toggleForm(false);
    onSaveCustomTheme?.(nm);
  };
  form.append(
    inp,
    btn('rc-ct-btn is-primary', '保存', stopClick(submit), { 'data-save-custom-theme-confirm': 'true' }),
    btn('rc-ct-btn', '取消', stopClick(() => toggleForm(false)))
  );

  const cards = list.map((t) => {
    const active = activeCustomId === t.id;
    const src = resolveWallpaperSrc(t.wallpaper, t.customUrl);
    const mt = t.theme === 'light' ? '浅' : t.theme === 'dark' ? '深' : '自';
    let delArmed = false;
    const delBtn = onDeleteCustomTheme
      ? btn(
          'rc-ct-del',
          '×',
          stopClick(() => {
            if (!delArmed) {
              delArmed = true;
              delBtn.textContent = '删?';
              delBtn.setAttribute('data-confirm', 'true');
              return;
            }
            onDeleteCustomTheme(t.id);
          }),
          { 'data-del-custom-theme': t.id, 'aria-label': `删除主题 ${t.name}` }
        )
      : null;
    return el(
      'div.rc-tp-wrap',
      mkThemeCard({
        isClassic: !src,
        attr: 'data-custom-theme',
        id: t.id,
        active,
        src,
        fallbackBg: null,
        mode: t.theme,
        modeTag: active ? `${mt} ✓` : mt,
        showCheck: false,
        name: t.name,
        desc: formatCustomThemeDesc(t),
        onClick: () => onApplyCustomTheme?.(t.id),
      }),
      delBtn
    );
  });

  return el(
    'div.rc-more-seg-block',
    el('div.rc-range-head', el('span.rc-more-row-title', list.length ? `我的自定义主题 (${list.length})` : '我的自定义主题'), addBtn),
    form,
    list.length
      ? el('div.rc-tp-strip', ...cards)
      : el('div.rc-ct-empty', '调好本页所有显示与界面配置（外观、配色、列表、视图、玻璃、壁纸与底栏）后，点「+ 保存当前」即可存为专属主题。'),
    activeTheme ? el('div.rc-ct-empty', `正在使用「${activeTheme.name}」，修改本页任意显示配置将自动更新保存。`) : null
  );
}

export function buildThemePackStrip({ activePackId = '', onApplyThemePack = null } = {}) {
  if (!onApplyThemePack) return null;
  const cards = VISUAL_THEME_PACKS.map((pack) => {
    const active = activePackId === pack.id;
    const wpSrc = pack.wallpaper && pack.wallpaper !== 'none' ? BUILTIN_BY_ID.get(pack.wallpaper)?.src || '' : '';
    return mkThemeCard({
      isClassic: pack.id === 'classic',
      attr: 'data-theme-pack',
      id: pack.id,
      active,
      src: wpSrc,
      fallbackBg: el('span.rc-tp-classic-orb', { 'aria-hidden': 'true' }),
      mode: pack.mode,
      modeTag: pack.mode === 'light' ? '浅' : pack.mode === 'dark' ? '深' : '默认',
      showCheck: active,
      name: pack.name,
      desc: pack.desc,
      onClick: () => onApplyThemePack(pack.id),
    });
  });
  return el(
    'div.rc-more-seg-block',
    el('div.rc-range-head', el('span.rc-more-row-title', '一键视觉主题'), el('span.rc-range-end', '联动外观·配色·壁纸')),
    el('div.rc-tp-strip', ...cards)
  );
}

export function buildAppearancePreviewBlock({ wallpaperId = 'none', wallpaperCustomUrl = '' } = {}) {
  const src = resolveWallpaperSrc(wallpaperId, wallpaperCustomUrl);
  const s = (c, text) => (text !== undefined ? el(`span.${c}`, text) : el(`span.${c}`, { 'aria-hidden': 'true' }));
  const card = (n, bc, bt, sub) =>
    el(
      'div.rc-tune-pv-card',
      el('div.rc-tune-pv-head', s('rc-tune-pv-ico'), s('rc-tune-pv-name', n), s(bc, bt)),
      sub ? el('div.rc-tune-pv-row', s('rc-tune-pv-dot'), s('rc-tune-pv-sub', sub)) : null
    );
  return el(
    'div.rc-more-seg-block',
    el('div.rc-range-head', s('rc-more-row-title', '实时效果示例'), s('rc-range-end', '拖动滑块即时生效')),
    el(
      `div.rc-tune-pv${src ? '' : '.is-orb'}`,
      { 'aria-hidden': 'true' },
      src ? el('img.rc-wp-img', { src, alt: '' }) : null,
      src ? el('div.rc-wp-scrim') : null,
      el('div.rc-tune-pv-stack', card('gemini-test', 'rc-proj-running-badge', '1 进行', 'app优化 · 刚刚'), card('agy-studio', 'rc-proj-unread-badge', '2 未读'))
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
  const specs = [
    ['卡片圆角', '卡片圆角', MIN_CARD_RADIUS_PX, MAX_CARD_RADIUS_PX, cardRadiusPx, 'px', '利落', '圆润', normalizeCardRadiusPx, onSelectCardRadius],
    ['卡片通透度', '卡片通透度', MIN_SURFACE_ALPHA, MAX_SURFACE_ALPHA, surfaceAlpha, '%', '极透', '磨砂', normalizeSurfaceAlpha, onSelectSurfaceAlpha],
    ['主页项目间距', '项目卡片间距', 0, 20, projectGapPx, 'px', '紧凑', '宽松', normalizeProjectGapPx, onSelectProjectGap],
  ];
  const sliders = specs
    .map(([title, ariaLabel, min, max, value, unit, lowLabel, highLabel, normalize, onSelect]) =>
      buildRangeSliderBlock({ title, ariaLabel, min, max, value, unit, lowLabel, highLabel, normalize, onSelect })
    )
    .filter(Boolean);
  return sliders.length ? [buildAppearancePreviewBlock({ wallpaperId, wallpaperCustomUrl }), ...sliders] : [];
}
