/**
 * Desktop Appearance Studio Daemon Service (`studio/daemon/appearance-service.mjs`).
 *
 * Serves curated built-in wallpapers from `remote/pwa/wallpapers/wp-01.jpg..wp-10.jpg`
 * as validated base64 data URLs with in-memory caching, and manages atomic persistence
 * of user-uploaded custom wallpapers under `<stateDir>/wallpapers/custom.<ext>`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STATE_DIR } from '../../core/daemon/env.mjs';
import { writeFileAtomicAsync } from '../../core/shared/fs-atomic.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_WALLPAPERS_DIR = path.resolve(__dirname, '..', '..', 'remote', 'pwa', 'wallpapers');
export const MAX_WALLPAPER_BYTES = 8 * 1024 * 1024;

export const BUILTIN_WALLPAPER_PRESETS = Object.freeze([
  Object.freeze({ id: 'wp-01', nameZh: '星夜霓虹', nameEn: 'Starlight Neon', mode: 'dark' }),
  Object.freeze({ id: 'wp-02', nameZh: '樱雨黄昏', nameEn: 'Sakura Dusk', mode: 'both' }),
  Object.freeze({ id: 'wp-03', nameZh: '静谧书屋', nameEn: 'Quiet Study', mode: 'dark' }),
  Object.freeze({ id: 'wp-04', nameZh: '澄澈海风', nameEn: 'Azure Breeze', mode: 'light' }),
  Object.freeze({ id: 'wp-05', nameZh: '紫藤月影', nameEn: 'Wisteria Moon', mode: 'dark' }),
  Object.freeze({ id: 'wp-06', nameZh: '极光雪境', nameEn: 'Aurora Snow', mode: 'dark' }),
  Object.freeze({ id: 'wp-07', nameZh: '晨光花房', nameEn: 'Morning Moss', mode: 'light' }),
  Object.freeze({ id: 'wp-08', nameZh: '绯红竹林', nameEn: 'Crimson Bamboo', mode: 'dark' }),
  Object.freeze({ id: 'wp-09', nameZh: '银河列车', nameEn: 'Galaxy Express', mode: 'dark' }),
  Object.freeze({ id: 'wp-10', nameZh: '琥珀咖啡馆', nameEn: 'Amber Cafe', mode: 'both' }),
]);

const BUILTIN_ID_SET = new Set(BUILTIN_WALLPAPER_PRESETS.map((p) => p.id));
const BUILTIN_BY_ID = new Map(BUILTIN_WALLPAPER_PRESETS.map((p) => [p.id, p]));
const CUSTOM_EXTS = Object.freeze(['png', 'jpg', 'jpeg', 'webp']);
const MAX_CACHE_ENTRIES = 24;
const dataUrlCache = new Map();

export function clearAppearanceCache() {
  dataUrlCache.clear();
}

function setCacheEntry(key, val) {
  if (dataUrlCache.has(key)) dataUrlCache.delete(key);
  dataUrlCache.set(key, val);
  while (dataUrlCache.size > MAX_CACHE_ENTRIES) {
    const first = dataUrlCache.keys().next().value;
    if (first === undefined) break;
    dataUrlCache.delete(first);
  }
}

/**
 * Validates raw image bytes strictly via magic headers (never trusts filename/MIME alone).
 * Supports PNG, JPEG, and WebP.
 */
export function detectImageMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.byteLength < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { ext: 'png', mime: 'image/png' };
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  // WEBP: RIFF....WEBP
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

function extractBase64Body(payload) {
  const rawDataUrl = typeof payload?.dataUrl === 'string' ? payload.dataUrl.trim() : '';
  if (rawDataUrl) {
    const match = /^data:image\/(?:png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/i.exec(rawDataUrl);
    if (!match) return { ok: false, error: 'invalid_data_url' };
    return { ok: true, base64: match[1].replace(/\s+/g, '') };
  }
  const rawB64 = typeof payload?.dataBase64 === 'string' ? payload.dataBase64.replace(/\s+/g, '') : '';
  if (!rawB64) return { ok: false, error: 'empty_image' };
  return { ok: true, base64: rawB64 };
}

function readCachedImageFile(filePath, cacheKey) {
  let st;
  try {
    st = fs.statSync(filePath);
  } catch {
    return null;
  }
  if (!st.isFile() || st.size <= 0 || st.size > MAX_WALLPAPER_BYTES) return null;
  const sig = `${filePath}:${st.size}:${Math.floor(st.mtimeMs)}`;
  const cached = dataUrlCache.get(cacheKey);
  if (cached && cached.sig === sig) {
    return cached;
  }
  const buf = fs.readFileSync(filePath);
  const magic = detectImageMagic(buf);
  if (!magic) return null;
  const entry = {
    sig,
    ext: magic.ext,
    mime: magic.mime,
    bytes: buf.byteLength,
    dataUrl: `data:${magic.mime};base64,${buf.toString('base64')}`,
  };
  setCacheEntry(cacheKey, entry);
  return entry;
}

function resolveCustomDir(opts) {
  const stateDir = typeof opts?.stateDir === 'string' && opts.stateDir.trim() ? opts.stateDir : STATE_DIR;
  return path.join(stateDir, 'wallpapers');
}

function resolveBuiltinDir(opts) {
  return typeof opts?.wallpapersDir === 'string' && opts.wallpapersDir.trim()
    ? opts.wallpapersDir
    : DEFAULT_WALLPAPERS_DIR;
}

function findCustomWallpaperFile(customDir) {
  let best = null;
  for (const ext of CUSTOM_EXTS) {
    const candidate = path.join(customDir, `custom.${ext}`);
    try {
      const st = fs.statSync(candidate);
      if (st.isFile() && st.size > 0 && st.size <= MAX_WALLPAPER_BYTES) {
        if (!best || st.mtimeMs > best.mtimeMs) {
          best = { filePath: candidate, ext, mtimeMs: st.mtimeMs };
        }
      }
    } catch {}
  }
  return best;
}

function loadCustomEntry(customDir) {
  const hit = findCustomWallpaperFile(customDir);
  if (!hit) return null;
  return readCachedImageFile(hit.filePath, `custom:${customDir}`);
}

function loadPresetEntry(builtinDir, id) {
  if (!BUILTIN_ID_SET.has(id)) return null;
  const filePath = path.join(builtinDir, `${id}.jpg`);
  return readCachedImageFile(filePath, `preset:${builtinDir}:${id}`);
}

export function getAppearanceWallpaper(payload = {}, opts = {}) {
  const builtinDir = resolveBuiltinDir(opts);
  const customDir = resolveCustomDir(opts);
  const customEntry = loadCustomEntry(customDir);
  const hasCustom = Boolean(customEntry);

  const includeAllPresets = Boolean(payload?.includeAllPresets);
  if (includeAllPresets) {
    const presets = BUILTIN_WALLPAPER_PRESETS.map((meta) => {
      const entry = loadPresetEntry(builtinDir, meta.id);
      return {
        ...meta,
        available: Boolean(entry),
        dataUrl: entry?.dataUrl || '',
        bytes: entry?.bytes || 0,
      };
    });
    return {
      ok: true,
      hasCustom,
      customDataUrl: customEntry?.dataUrl || '',
      customMime: customEntry?.mime || '',
      customBytes: customEntry?.bytes || 0,
      presets,
    };
  }

  const rawId = typeof payload?.id === 'string' ? payload.id.trim() : 'none';
  if (!rawId || rawId === 'none') {
    return {
      ok: true,
      id: 'none',
      dataUrl: '',
      mime: '',
      bytes: 0,
      hasCustom,
      ...(payload?.includeCustom ? { customDataUrl: customEntry?.dataUrl || '' } : {}),
      presets: BUILTIN_WALLPAPER_PRESETS,
    };
  }

  if (rawId === 'custom') {
    return {
      ok: true,
      id: 'custom',
      found: hasCustom,
      dataUrl: customEntry?.dataUrl || '',
      mime: customEntry?.mime || '',
      bytes: customEntry?.bytes || 0,
      hasCustom,
      presets: BUILTIN_WALLPAPER_PRESETS,
    };
  }

  if (!BUILTIN_ID_SET.has(rawId)) {
    return { ok: false, error: 'invalid_wallpaper_id' };
  }

  const entry = loadPresetEntry(builtinDir, rawId);
  if (!entry) {
    return { ok: false, error: 'wallpaper_not_found', id: rawId, found: false, hasCustom };
  }
  const presetMeta = BUILTIN_BY_ID.get(rawId);
  return {
    ok: true,
    id: rawId,
    found: true,
    mode: presetMeta?.mode || 'both',
    dataUrl: entry.dataUrl,
    mime: entry.mime,
    bytes: entry.bytes,
    hasCustom,
    presets: BUILTIN_WALLPAPER_PRESETS,
  };
}

export async function uploadCustomWallpaper(payload = {}, opts = {}) {
  const extracted = extractBase64Body(payload);
  if (!extracted.ok) {
    return { ok: false, error: extracted.error };
  }
  const b64 = extracted.base64;
  if (!b64 || b64.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
    return { ok: false, error: 'invalid_base64' };
  }
  const maxB64Len = Math.ceil((MAX_WALLPAPER_BYTES * 4) / 3) + 16;
  if (b64.length > maxB64Len) {
    return { ok: false, error: 'image_too_large', maxBytes: MAX_WALLPAPER_BYTES };
  }

  const buf = Buffer.from(b64, 'base64');
  if (buf.byteLength === 0) {
    return { ok: false, error: 'empty_image' };
  }
  if (buf.byteLength > MAX_WALLPAPER_BYTES) {
    return { ok: false, error: 'image_too_large', maxBytes: MAX_WALLPAPER_BYTES };
  }

  const magic = detectImageMagic(buf);
  if (!magic) {
    return { ok: false, error: 'unsupported_image_format' };
  }

  const customDir = resolveCustomDir(opts);
  const targetPath = path.join(customDir, `custom.${magic.ext}`);
  await writeFileAtomicAsync(targetPath, buf);

  // Remove any previously saved custom.<otherExt> after the new file commits atomically
  for (const ext of CUSTOM_EXTS) {
    if (ext === magic.ext) continue;
    const stalePath = path.join(customDir, `custom.${ext}`);
    try {
      fs.rmSync(stalePath, { force: true });
    } catch {}
  }

  dataUrlCache.delete(`custom:${customDir}`);
  readCachedImageFile(targetPath, `custom:${customDir}`);

  return {
    ok: true,
    id: 'custom',
    ext: magic.ext,
    mime: magic.mime,
    bytes: buf.byteLength,
    updatedAt: Date.now(),
    hasCustom: true,
  };
}

export async function clearCustomWallpaper(opts = {}) {
  const customDir = resolveCustomDir(opts);
  let cleared = false;
  for (const ext of CUSTOM_EXTS) {
    const filePath = path.join(customDir, `custom.${ext}`);
    try {
      if (fs.existsSync(filePath)) {
        fs.rmSync(filePath, { force: true });
        cleared = true;
      }
    } catch {}
  }
  dataUrlCache.delete(`custom:${customDir}`);
  return { ok: true, cleared, hasCustom: false };
}

export async function handleAppearanceRpc(action, payload = {}, opts = {}) {
  if (action === 'studio.appearance.get') {
    return getAppearanceWallpaper(payload, opts);
  }
  if (action === 'studio.appearance.upload') {
    return uploadCustomWallpaper(payload, opts);
  }
  if (action === 'studio.appearance.clear') {
    return clearCustomWallpaper(opts);
  }
  return { ok: false, error: 'unknown_action', action };
}
