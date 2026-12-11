import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

import { dispatchRpc } from '../core/daemon/rpc/dispatch.mjs';
import { resolveRpc } from '../core/daemon/rpc/registry.mjs';
import { STYLE_FILES } from '../studio/build.mjs';
import { OWN_HOST_IDS } from '../studio/core/dom.mjs';
import {
  BUILTIN_WALLPAPER_PRESETS,
  DEFAULT_WALLPAPERS_DIR,
  MAX_WALLPAPER_BYTES,
  clearAppearanceCache,
  clearCustomWallpaper,
  detectImageMagic,
  getAppearanceWallpaper,
  handleAppearanceRpc,
  uploadCustomWallpaper,
} from '../studio/daemon/appearance-service.mjs';
import { STATE_REGISTRY } from '../studio/daemon/state-gc.mjs';
import {
  APPEARANCE_BG_ID,
  APPEARANCE_BG_IMG_ID,
  APPEARANCE_BG_SCRIM_ID,
  applyAppearanceRootTokens,
  createAppearanceRuntime,
} from '../studio/modules/appearance.mjs';
import { APPEARANCE_RESET_PATCH } from '../studio/modules/settings/constants.mjs';
import { bindSettingsRootEvents, loadAppearancePresetsIfNeeded } from '../studio/modules/settings/events.mjs';
import {
  getAccentLabel,
  getAppearanceEntrySummary,
  getWallpaperLabel,
  renderL3AppearanceStudio,
} from '../studio/modules/settings/views-appearance.mjs';
import { getViewMeta, renderL2Appearance, renderSettingsViewBody } from '../studio/modules/settings/views.mjs';
import {
  APPEARANCE_ACCENT_IDS,
  APPEARANCE_RADIUS_SCALES,
  APPEARANCE_WALLPAPER_IDS,
  DEFAULT_STUDIO_PREFS,
  STUDIO_PREFS_ENUMS,
  migratePrefsToV3,
  sanitizeStudioPrefs,
} from '../studio/shared/prefs-schema.mjs';
import { createRpcClient } from '../studio/shared/rpc-client.mjs';
import { RPC_CONTRACT } from '../studio/shared/rpc-contract.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function waitFor(predicate, timeoutMs = 200) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
}

function makePngBuffer(size = 32) {
  const buf = Buffer.alloc(Math.max(12, size), 0x11);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  return buf;
}

function makeJpegBuffer(size = 32) {
  const buf = Buffer.alloc(Math.max(12, size), 0x22);
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]).copy(buf, 0);
  buf[buf.length - 2] = 0xff;
  buf[buf.length - 1] = 0xd9;
  return buf;
}

function makeWebpBuffer(size = 32) {
  const buf = Buffer.alloc(Math.max(12, size), 0x33);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(buf.length - 8, 4);
  buf.write('WEBP', 8, 'ascii');
  return buf;
}

function makeMockStudioPrefs(initial = {}) {
  let current = sanitizeStudioPrefs(initial);
  const listeners = new Set();
  const patches = [];
  return {
    get: () => current,
    patch: (delta, opts) => {
      patches.push({ delta, opts });
      current = sanitizeStudioPrefs({ ...current, ...delta });
      for (const fn of listeners) fn(current);
      return current;
    },
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    getPatches: () => patches,
  };
}

function withDomGlobals(dom, fn) {
  const keys = ['window', 'document', 'HTMLElement', 'Node', 'Event', 'CustomEvent', 'FileReader'];
  const saved = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const k of keys) {
    if (dom.window[k] !== undefined) {
      Object.defineProperty(globalThis, k, { value: dom.window[k], configurable: true, writable: true });
    }
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [k, desc] of saved) {
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete globalThis[k];
      }
      dom.window.close();
    });
}

test('prefs-schema: appearance defaults, clamping (opacity/blur/dim), enum validation, and v3 migration', () => {
  assert.equal(DEFAULT_STUDIO_PREFS.appearanceWallpaper, 'none');
  assert.equal(DEFAULT_STUDIO_PREFS.appearanceWallpaperOpacity, 35);
  assert.equal(DEFAULT_STUDIO_PREFS.appearanceWallpaperBlur, 8);
  assert.equal(DEFAULT_STUDIO_PREFS.appearanceWallpaperDim, 35);
  assert.equal(DEFAULT_STUDIO_PREFS.appearanceRadiusScale, 'default');
  assert.equal(DEFAULT_STUDIO_PREFS.appearanceAccent, 'default');

  assert.equal(APPEARANCE_WALLPAPER_IDS.length, 12);
  assert.deepEqual([...APPEARANCE_RADIUS_SCALES], ['compact', 'default', 'rounded']);
  assert.deepEqual([...APPEARANCE_ACCENT_IDS], ['default', 'terracotta', 'indigo', 'emerald', 'rose', 'amber', 'mono']);
  assert.equal(STUDIO_PREFS_ENUMS.appearanceWallpaper.size, 12);
  assert.equal(STUDIO_PREFS_ENUMS.appearanceRadiusScale.size, 3);
  assert.equal(STUDIO_PREFS_ENUMS.appearanceAccent.size, 7);

  // Exact boundaries and rounding
  const lowBound = sanitizeStudioPrefs({
    appearanceWallpaper: 'wp-01',
    appearanceWallpaperOpacity: 0,
    appearanceWallpaperBlur: 0,
    appearanceWallpaperDim: 0,
    appearanceRadiusScale: 'compact',
    appearanceAccent: 'terracotta',
  });
  assert.equal(lowBound.appearanceWallpaper, 'wp-01');
  assert.equal(lowBound.appearanceWallpaperOpacity, 0);
  assert.equal(lowBound.appearanceWallpaperBlur, 0);
  assert.equal(lowBound.appearanceWallpaperDim, 0);
  assert.equal(lowBound.appearanceRadiusScale, 'compact');
  assert.equal(lowBound.appearanceAccent, 'terracotta');

  const highClamp = sanitizeStudioPrefs({
    appearanceWallpaper: 'custom',
    appearanceWallpaperOpacity: 250,
    appearanceWallpaperBlur: 99,
    appearanceWallpaperDim: 100,
    appearanceRadiusScale: 'rounded',
    appearanceAccent: 'mono',
  });
  assert.equal(highClamp.appearanceWallpaper, 'custom');
  assert.equal(highClamp.appearanceWallpaperOpacity, 100);
  assert.equal(highClamp.appearanceWallpaperBlur, 32);
  assert.equal(highClamp.appearanceWallpaperDim, 85);
  assert.equal(highClamp.appearanceRadiusScale, 'rounded');
  assert.equal(highClamp.appearanceAccent, 'mono');

  const negAndFloat = sanitizeStudioPrefs({
    appearanceWallpaperOpacity: -12,
    appearanceWallpaperBlur: 12.6,
    appearanceWallpaperDim: -1,
  });
  assert.equal(negAndFloat.appearanceWallpaperOpacity, 0);
  assert.equal(negAndFloat.appearanceWallpaperBlur, 13);
  assert.equal(negAndFloat.appearanceWallpaperDim, 0);

  // Null, empty string, booleans, NaN, and invalid enums fall back cleanly to defaults
  for (const badVal of [null, undefined, '', true, false, 'not-a-num', Number.NaN, Number.POSITIVE_INFINITY]) {
    const res = sanitizeStudioPrefs({
      appearanceWallpaper: '../etc/passwd',
      appearanceWallpaperOpacity: badVal,
      appearanceWallpaperBlur: badVal,
      appearanceWallpaperDim: badVal,
      appearanceRadiusScale: 'giant',
      appearanceAccent: 'neon-pink',
    });
    assert.equal(res.appearanceWallpaper, 'none');
    assert.equal(res.appearanceWallpaperOpacity, 35);
    assert.equal(res.appearanceWallpaperBlur, 8);
    assert.equal(res.appearanceWallpaperDim, 35);
    assert.equal(res.appearanceRadiusScale, 'default');
    assert.equal(res.appearanceAccent, 'default');
  }

  // Legacy v2 -> v3 migration preserves valid appearance fields and defaults missing ones
  const migrated = migratePrefsToV3({
    studioPrefs: { schemaVersion: 2, appearanceWallpaper: 'wp-10', appearanceAccent: 'indigo', appearanceWallpaperBlur: 20 },
  });
  assert.equal(migrated.prefs.appearanceWallpaper, 'wp-10');
  assert.equal(migrated.prefs.appearanceAccent, 'indigo');
  assert.equal(migrated.prefs.appearanceWallpaperBlur, 20);
  assert.equal(migrated.prefs.appearanceWallpaperOpacity, 35);
  assert.equal(migrated.prefs.appearanceRadiusScale, 'default');
});

test('appearance-service: curated presets wp-01..wp-10, magic-byte validation, atomic upload/replace, rejection & clear', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-appearance-svc-'));
  const emptyBuiltinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-appearance-empty-'));
  clearAppearanceCache();
  t.after(() => {
    clearAppearanceCache();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(emptyBuiltinDir, { recursive: true, force: true });
  });

  // 1. All 10 curated built-in wallpapers exist and load cleanly from DEFAULT_WALLPAPERS_DIR
  assert.equal(BUILTIN_WALLPAPER_PRESETS.length, 10);
  const allRes = getAppearanceWallpaper({ includeAllPresets: true }, { stateDir });
  assert.equal(allRes.ok, true);
  assert.equal(allRes.hasCustom, false);
  assert.equal(allRes.customDataUrl, '');
  assert.equal(allRes.presets.length, 10);
  for (let i = 1; i <= 10; i += 1) {
    const id = `wp-${String(i).padStart(2, '0')}`;
    const item = allRes.presets[i - 1];
    assert.equal(item.id, id);
    assert.equal(item.available, true, `${id}.jpg must exist in ${DEFAULT_WALLPAPERS_DIR}`);
    assert.ok(item.bytes > 1000, `${id}.jpg must be non-empty`);
    assert.ok(item.dataUrl.startsWith('data:image/jpeg;base64,'), `${id} must return JPEG dataUrl`);
  }

  const singleWp = getAppearanceWallpaper({ id: 'wp-04' }, { stateDir });
  assert.equal(singleWp.ok, true);
  assert.equal(singleWp.id, 'wp-04');
  assert.equal(singleWp.mime, 'image/jpeg');
  assert.ok(singleWp.dataUrl.startsWith('data:image/jpeg;base64,'));

  const noneRes = getAppearanceWallpaper({ id: 'none' }, { stateDir });
  assert.equal(noneRes.ok, true);
  assert.equal(noneRes.id, 'none');
  assert.equal(noneRes.dataUrl, '');
  assert.equal(noneRes.hasCustom, false);

  const missingPreset = getAppearanceWallpaper({ id: 'wp-01' }, { stateDir, wallpapersDir: emptyBuiltinDir });
  assert.deepEqual(missingPreset, { ok: false, error: 'wallpaper_not_found', id: 'wp-01', found: false, hasCustom: false });

  for (const badId of ['wp-00', 'wp-11', '../package.json', 'wp-01.jpg', 'custom.png']) {
    assert.deepEqual(getAppearanceWallpaper({ id: badId }, { stateDir }), {
      ok: false,
      error: 'invalid_wallpaper_id',
    });
  }

  // 2. detectImageMagic accepts PNG, JPEG, WebP and rejects HTML/SVG/GIF/short buffers
  const pngBuf = makePngBuffer(64);
  const jpgBuf = makeJpegBuffer(64);
  const webpBuf = makeWebpBuffer(64);
  assert.deepEqual(detectImageMagic(pngBuf), { ext: 'png', mime: 'image/png' });
  assert.deepEqual(detectImageMagic(jpgBuf), { ext: 'jpg', mime: 'image/jpeg' });
  assert.deepEqual(detectImageMagic(webpBuf), { ext: 'webp', mime: 'image/webp' });
  assert.equal(detectImageMagic(Buffer.from('<html><body>xss</body></html>')), null);
  assert.equal(detectImageMagic(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), null);
  assert.equal(detectImageMagic(Buffer.from('GIF89a0123456789')), null);
  assert.equal(detectImageMagic(Buffer.from([0x89, 0x50, 0x4e, 0x47])), null);

  // 3. Upload PNG -> saves custom.png atomically and returns compact metadata (no multi-MB dataUrl echo)
  const largePngBuf = makePngBuffer(256 * 1024);
  const upPng = await uploadCustomWallpaper(
    { dataUrl: `data:image/png;base64,${largePngBuf.toString('base64')}` },
    { stateDir }
  );
  assert.equal(upPng.ok, true);
  assert.equal(upPng.ext, 'png');
  assert.equal(upPng.mime, 'image/png');
  assert.equal(upPng.bytes, largePngBuf.byteLength);
  assert.equal(upPng.hasCustom, true);
  assert.equal(typeof upPng.updatedAt, 'number');
  assert.equal('dataUrl' in upPng, false, 'upload response must not echo multi-MB dataUrl back over CDP');
  assert.ok(JSON.stringify(upPng).length < 512, 'upload response JSON must stay compact');
  const wpDir = path.join(stateDir, 'wallpapers');
  assert.deepEqual(fs.readdirSync(wpDir), ['custom.png']);
  assert.deepEqual(fs.readFileSync(path.join(wpDir, 'custom.png')), largePngBuf);

  // 4. Upload JPEG via raw dataBase64 -> saves custom.jpg and cleans stale custom.png
  const upJpg = await uploadCustomWallpaper({ dataBase64: jpgBuf.toString('base64') }, { stateDir });
  assert.equal(upJpg.ok, true);
  assert.equal(upJpg.ext, 'jpg');
  assert.equal(upJpg.mime, 'image/jpeg');
  assert.deepEqual(fs.readdirSync(wpDir), ['custom.jpg']);

  // 5. Upload WebP -> saves custom.webp and cleans stale custom.jpg
  const upWebp = await uploadCustomWallpaper(
    { dataUrl: `data:image/webp;base64,${webpBuf.toString('base64')}` },
    { stateDir }
  );
  assert.equal(upWebp.ok, true);
  assert.equal(upWebp.ext, 'webp');
  assert.equal(upWebp.mime, 'image/webp');
  assert.deepEqual(fs.readdirSync(wpDir), ['custom.webp']);

  const fetchedCustom = getAppearanceWallpaper({ id: 'custom' }, { stateDir });
  assert.equal(fetchedCustom.ok, true);
  assert.equal(fetchedCustom.hasCustom, true);
  assert.equal(fetchedCustom.mime, 'image/webp');
  assert.equal(fetchedCustom.dataUrl, `data:image/webp;base64,${webpBuf.toString('base64')}`);

  // 6. Reject HTML, SVG (both raw & spoofed PNG data URL), invalid base64, empty, and >8MB oversized payloads
  const htmlB64 = Buffer.from('<!doctype html><script>alert(1)</script>').toString('base64');
  const svgB64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>').toString('base64');
  const gifB64 = Buffer.from('GIF89a0123456789abcdef').toString('base64');

  assert.deepEqual(
    await uploadCustomWallpaper({ dataUrl: `data:text/html;base64,${htmlB64}` }, { stateDir }),
    { ok: false, error: 'invalid_data_url' }
  );
  assert.deepEqual(
    await uploadCustomWallpaper({ dataUrl: `data:image/svg+xml;base64,${svgB64}` }, { stateDir }),
    { ok: false, error: 'invalid_data_url' }
  );
  assert.deepEqual(
    await uploadCustomWallpaper({ dataUrl: `data:image/png;base64,${htmlB64}` }, { stateDir }),
    { ok: false, error: 'unsupported_image_format' }
  );
  assert.deepEqual(
    await uploadCustomWallpaper({ dataUrl: `data:image/webp;base64,${svgB64}` }, { stateDir }),
    { ok: false, error: 'unsupported_image_format' }
  );
  assert.deepEqual(
    await uploadCustomWallpaper({ dataBase64: gifB64 }, { stateDir }),
    { ok: false, error: 'unsupported_image_format' }
  );
  assert.deepEqual(await uploadCustomWallpaper({}, { stateDir }), { ok: false, error: 'empty_image' });
  assert.deepEqual(
    await uploadCustomWallpaper({ dataBase64: 'not*valid*base64!' }, { stateDir }),
    { ok: false, error: 'invalid_base64' }
  );

  const oversizedBuf = makePngBuffer(MAX_WALLPAPER_BYTES + 1);
  const oversizedRes = await uploadCustomWallpaper(
    { dataBase64: oversizedBuf.toString('base64') },
    { stateDir }
  );
  assert.deepEqual(oversizedRes, { ok: false, error: 'image_too_large', maxBytes: MAX_WALLPAPER_BYTES });

  // Rejected uploads must never clobber the valid persisted custom.webp
  assert.deepEqual(fs.readdirSync(wpDir), ['custom.webp']);
  assert.deepEqual(fs.readFileSync(path.join(wpDir, 'custom.webp')), webpBuf);

  // 7. Clear custom wallpaper removes file & cache; second clear is idempotent
  const cleared1 = await clearCustomWallpaper({ stateDir });
  assert.deepEqual(cleared1, { ok: true, cleared: true, hasCustom: false });
  assert.deepEqual(fs.readdirSync(wpDir), []);
  const cleared2 = await clearCustomWallpaper({ stateDir });
  assert.deepEqual(cleared2, { ok: true, cleared: false, hasCustom: false });

  const afterClear = getAppearanceWallpaper({ id: 'custom' }, { stateDir });
  assert.equal(afterClear.ok, true);
  assert.equal(afterClear.found, false);
  assert.equal(afterClear.hasCustom, false);
  assert.equal(afterClear.dataUrl, '');

  // 8. handleAppearanceRpc routes all 3 actions and rejects unknown action
  const rpcGet = await handleAppearanceRpc('studio.appearance.get', { id: 'wp-01' }, { stateDir });
  assert.equal(rpcGet.ok, true);
  assert.equal(rpcGet.id, 'wp-01');
  const rpcUp = await handleAppearanceRpc('studio.appearance.upload', { dataBase64: pngBuf.toString('base64') }, { stateDir });
  assert.equal(rpcUp.ok, true);
  assert.equal(rpcUp.ext, 'png');
  const rpcClr = await handleAppearanceRpc('studio.appearance.clear', {}, { stateDir });
  assert.deepEqual(rpcClr, { ok: true, cleared: true, hasCustom: false });
  const rpcBad = await handleAppearanceRpc('studio.appearance.bogus', {}, { stateDir });
  assert.deepEqual(rpcBad, { ok: false, error: 'unknown_action', action: 'studio.appearance.bogus' });
});

test('appearance runtime: Pure-DOM mount/update/race-guard/preview/upload/clear/reset/dispose + CSS win32 & token guards', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root">app</div></body></html>');
  const doc = dom.window.document;
  const rootEl = doc.documentElement;
  const studioPrefs = makeMockStudioPrefs();

  const pngUrl = `data:image/png;base64,${makePngBuffer(24).toString('base64')}`;
  const wp2Url = `data:image/jpeg;base64,${makeJpegBuffer(24).toString('base64')}`;
  const wp3Url = `data:image/jpeg;base64,${makeJpegBuffer(28).toString('base64')}`;
  const wp4Url = `data:image/jpeg;base64,${makeJpegBuffer(32).toString('base64')}`;

  let resolveWp3;
  const wp3Promise = new Promise((resolve) => {
    resolveWp3 = resolve;
  });

  const rpcCalls = [];
  const rpc = createRpcClient({
    call: async (action, payload) => {
      rpcCalls.push({ action, payload });
      if (action === 'studio.appearance.get') {
        if (payload.includeAllPresets) {
          return { ok: true, hasCustom: false, customDataUrl: '', presets: [{ id: 'wp-02', dataUrl: wp2Url }] };
        }
        if (payload.id === 'wp-02') return { ok: true, id: 'wp-02', dataUrl: wp2Url, hasCustom: false };
        if (payload.id === 'wp-03') return wp3Promise;
        if (payload.id === 'wp-04') return { ok: true, id: 'wp-04', dataUrl: wp4Url, hasCustom: false };
        return { ok: true, id: payload.id, dataUrl: '', hasCustom: false };
      }
      if (action === 'studio.appearance.upload') {
        // Real daemon returns compact metadata only (no multi-MB dataUrl echo)
        return { ok: true, id: 'custom', ext: 'png', mime: 'image/png', bytes: 24, updatedAt: Date.now(), hasCustom: true };
      }
      if (action === 'studio.appearance.clear') {
        return { ok: true, cleared: true, hasCustom: false };
      }
      return { ok: false, error: 'unknown_action' };
    },
  });

  try {
    // Direct helper check
    applyAppearanceRootTokens(doc, {
      appearanceRadiusScale: 'compact',
      appearanceAccent: 'rose',
      appearanceWallpaperOpacity: 60,
      appearanceWallpaperBlur: 14,
      appearanceWallpaperDim: 50,
    });
    assert.equal(rootEl.getAttribute('data-agy-radius'), 'compact');
    assert.equal(rootEl.getAttribute('data-agy-accent'), 'rose');
    assert.equal(rootEl.style.getPropertyValue('--agy-wp-opacity'), '0.60');
    assert.equal(rootEl.style.getPropertyValue('--agy-wp-blur'), '14px');
    assert.equal(rootEl.style.getPropertyValue('--agy-wp-dim'), '0.50');

    const rt = createAppearanceRuntime({ studioPrefs, rpc, doc });

    // Initial default state: solid canvas, no wallpaper host mounted yet
    assert.equal(rootEl.getAttribute('data-agy-wallpaper'), null);
    assert.equal(rootEl.getAttribute('data-agy-radius'), 'default');
    assert.equal(rootEl.getAttribute('data-agy-accent'), 'default');
    assert.equal(doc.getElementById(APPEARANCE_BG_ID), null);

    // Select wp-02 -> mounts behind #root as firstChild with own-host marker
    studioPrefs.patch({
      appearanceWallpaper: 'wp-02',
      appearanceRadiusScale: 'rounded',
      appearanceAccent: 'emerald',
    });
    await new Promise((r) => setTimeout(r, 10));

    const host = doc.getElementById(APPEARANCE_BG_ID);
    const img = doc.getElementById(APPEARANCE_BG_IMG_ID);
    const scrim = doc.getElementById(APPEARANCE_BG_SCRIM_ID);
    assert.ok(host && img && scrim, 'wallpaper host, img, and scrim must mount');
    assert.equal(doc.body.firstChild, host, '#agy-appearance-bg must be body.firstChild');
    assert.equal(doc.body.firstElementChild, host, '#agy-appearance-bg must be body.firstElementChild');
    assert.equal(host.nextElementSibling, doc.getElementById('root'), '#agy-appearance-bg must mount strictly before #root');
    assert.equal(host.getAttribute('data-maga-own'), '1');

    // Regression: if host DOM re-appends #agy-appearance-bg after #root, apply() prepends it back before #root
    doc.body.appendChild(host);
    assert.notEqual(doc.body.firstElementChild, host);
    rt.apply();
    assert.equal(doc.body.firstElementChild, host, 'apply() must prepend #agy-appearance-bg back before #root');
    assert.equal(host.nextElementSibling, doc.getElementById('root'));
    assert.equal(img.getAttribute('src'), wp2Url);
    assert.equal(rootEl.getAttribute('data-agy-wallpaper'), 'on');
    assert.equal(rootEl.getAttribute('data-agy-radius'), 'rounded');
    assert.equal(rootEl.getAttribute('data-agy-accent'), 'emerald');

    // Light / Dark attributes coexist cleanly with appearance attributes
    rootEl.setAttribute('data-ag-theme-mode', 'dark');
    studioPrefs.patch({ appearanceAccent: 'amber' });
    assert.equal(rootEl.getAttribute('data-ag-theme-mode'), 'dark');
    assert.equal(rootEl.getAttribute('data-agy-accent'), 'amber');
    assert.equal(rootEl.getAttribute('data-agy-wallpaper'), 'on');

    // Stale async response guard: wp-03 starts first, wp-04 wins; late wp-03 resolution must not overwrite
    studioPrefs.patch({ appearanceWallpaper: 'wp-03' });
    studioPrefs.patch({ appearanceWallpaper: 'wp-04' });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(img.getAttribute('src'), wp4Url);
    resolveWp3({ ok: true, id: 'wp-03', dataUrl: wp3Url, hasCustom: false });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(img.getAttribute('src'), wp4Url, 'stale wp-03 response must not clobber active wp-04');

    // Live slider preview updates root CSS vars without mutating studioPrefs
    rt.previewRange('appearanceWallpaperOpacity', 80);
    rt.previewRange('appearanceWallpaperBlur', 20);
    rt.previewRange('appearanceWallpaperDim', 999);
    assert.equal(rootEl.style.getPropertyValue('--agy-wp-opacity'), '0.80');
    assert.equal(rootEl.style.getPropertyValue('--agy-wp-blur'), '20px');
    assert.equal(rootEl.style.getPropertyValue('--agy-wp-dim'), '0.85');
    assert.equal(studioPrefs.get().appearanceWallpaperOpacity, 35);

    // Missing custom wallpaper caches negative miss and stops polling across repeated kernel ticks
    studioPrefs.patch({ appearanceWallpaper: 'custom' });
    await new Promise((r) => setTimeout(r, 10));
    const customGetCountBefore = rpcCalls.filter((c) => c.action === 'studio.appearance.get' && c.payload?.id === 'custom').length;
    assert.equal(customGetCountBefore, 1, 'missing custom wallpaper must query daemon once');
    assert.equal(rootEl.getAttribute('data-agy-wallpaper'), null);
    for (let tick = 0; tick < 5; tick += 1) {
      rt.write();
      rt.sync();
      rt.apply();
    }
    await new Promise((r) => setTimeout(r, 10));
    const customGetCountAfter = rpcCalls.filter((c) => c.action === 'studio.appearance.get' && c.payload?.id === 'custom').length;
    assert.equal(customGetCountAfter, 1, 'subsequent 15s kernel ticks must NOT re-poll missing custom wallpaper');

    // uploadCustom -> mounts local dataUrl immediately even when daemon omits dataUrl echo (zero extra get RPC)
    const upRes = await rt.uploadCustom(pngUrl, 'my.png');
    assert.equal(upRes.ok, true);
    assert.equal(studioPrefs.get().appearanceWallpaper, 'custom');
    assert.equal(rt.getCacheState().hasCustom, true);
    assert.equal(img.getAttribute('src'), pngUrl);
    assert.equal(
      rpcCalls.filter((c) => c.action === 'studio.appearance.get' && c.payload?.id === 'custom').length,
      1,
      'uploadCustom must cache local dataUrl without an extra get RPC'
    );

    // clearCustom -> removes custom wallpaper & switches pref back to 'none'
    const clrRes = await rt.clearCustom();
    assert.equal(clrRes.ok, true);
    assert.equal(studioPrefs.get().appearanceWallpaper, 'none');
    assert.equal(rt.getCacheState().hasCustom, false);
    assert.equal(rootEl.getAttribute('data-agy-wallpaper'), null);
    assert.equal(img.hasAttribute('src'), false);

    // resetAppearance restores all 6 prefs and root tokens
    studioPrefs.patch({
      appearanceWallpaper: 'wp-02',
      appearanceWallpaperOpacity: 75,
      appearanceWallpaperBlur: 24,
      appearanceWallpaperDim: 60,
      appearanceRadiusScale: 'compact',
      appearanceAccent: 'indigo',
    });
    rt.resetAppearance();
    for (const [k, v] of Object.entries(APPEARANCE_RESET_PATCH)) {
      assert.equal(studioPrefs.get()[k], v, `resetAppearance must restore ${k}`);
    }
    assert.equal(rootEl.getAttribute('data-agy-wallpaper'), null);
    assert.equal(rootEl.getAttribute('data-agy-radius'), 'default');
    assert.equal(rootEl.getAttribute('data-agy-accent'), 'default');

    // dispose removes DOM node & cleans attributes/vars
    rt.dispose();
    assert.equal(doc.getElementById(APPEARANCE_BG_ID), null);
    assert.equal(rootEl.getAttribute('data-agy-radius'), null);
    assert.equal(rootEl.getAttribute('data-agy-accent'), null);
    assert.equal(rootEl.style.getPropertyValue('--agy-wp-blur'), '');
  } finally {
    dom.window.close();
  }

  // Verify OWN_HOST_IDS, CSS invariants (zero :has(), specificity, contrast, win32 zero backdrop-filter blur, tokens), and zero innerHTML
  assert.equal(OWN_HOST_IDS.has(APPEARANCE_BG_ID), true);
  assert.equal(OWN_HOST_IDS.has(APPEARANCE_BG_IMG_ID), true);
  assert.equal(OWN_HOST_IDS.has(APPEARANCE_BG_SCRIM_ID), true);
  assert.equal(STYLE_FILES.includes('appearance.css'), true);

  const appearanceCss = fs.readFileSync(path.join(REPO, 'studio', 'styles', 'appearance.css'), 'utf8');
  const tokensCss = fs.readFileSync(path.join(REPO, 'studio', 'styles', '00-tokens.css'), 'utf8');
  assert.equal(appearanceCss.includes(':has('), false, 'appearance.css must contain zero :has()');
  assert.equal(tokensCss.includes(':has('), false, '00-tokens.css must contain zero :has()');

  // Regression: no reliance on unset [data-ag-preset]; beat body[data-agy-theme] & .dark in Light & Dark
  assert.equal(appearanceCss.includes('[data-ag-preset]'), false, 'appearance.css must not rely on unset [data-ag-preset]');
  assert.ok(appearanceCss.includes('html[data-agy-wallpaper="on"] body[data-agy-theme],'));
  assert.ok(appearanceCss.includes('html[data-agy-wallpaper="on"] body[data-agy-theme].dark'));
  assert.ok(appearanceCss.includes('html[data-agy-wallpaper="on"]:not([data-ag-theme-mode="dark"]):not(.dark) body:not(.dark)'));

  // Regression: narrow host stacking rule to #root/#app only (never broad body > div) with explicit z-index: 1 above bg (z-index: 0)
  assert.equal(appearanceCss.includes('body > div:not('), false, 'must not apply position:relative to arbitrary body > div portals');
  assert.match(
    appearanceCss,
    /html\[data-agy-wallpaper="on"\]\s+body\s*>\s*#root,\s*\nhtml\[data-agy-wallpaper="on"\]\s+body\s*>\s*#app\s*\{[^}]*position\s*:\s*relative\s*;[^}]*z-index\s*:\s*1\s*;/,
    'appearance.css must give body > #root and body > #app position: relative and explicit z-index: 1 above #agy-appearance-bg'
  );

  // Regression: composer (#antigravity.agentSidePanelInputBox), Overview panel & Autonomy Pill selectors win cleanly
  assert.ok(appearanceCss.includes('html[data-agy-wallpaper="on"] :is(#antigravity\\.agentSidePanelInputBox'));
  assert.ok(appearanceCss.includes('html[data-agy-radius="compact"] :is(#antigravity\\.agentSidePanelInputBox'));
  assert.ok(appearanceCss.includes('html[data-agy-radius="compact"] #agy-autonomy-pill#agy-autonomy-pill'));
  assert.ok(
    appearanceCss.includes('html[data-agy-wallpaper="on"]:not([data-ag-theme-mode="dark"]):not(.dark) body:not(.dark) [data-testid="overview-panel"][data-ag-ov-enhanced="1"]')
  );
  assert.ok(
    appearanceCss.includes('html[data-agy-accent]:not([data-agy-accent="default"]):not([data-ag-theme-mode="dark"]):not(.dark) body:not(.dark) [data-testid="overview-panel"][data-ag-ov-enhanced="1"]')
  );

  // Regression: Dark mono & all dark accents define accessible --agy-accent-fg (>= 4.5:1 WCAG AA) consumed by primary buttons & pills
  const relLum = (hex) => {
    const n = parseInt(hex.slice(1), 16);
    const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  };
  const contrastRatio = (a, b) => {
    const [hi, lo] = [relLum(a), relLum(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  for (const accent of APPEARANCE_ACCENT_IDS.filter((id) => id !== 'default')) {
    const darkRe = new RegExp(`html\\[data-agy-accent="${accent}"\\]\\[data-ag-theme-mode="dark"\\][^{]*\\{([^}]+)\\}`);
    const m = darkRe.exec(tokensCss);
    assert.ok(m, `00-tokens.css missing dark palette block for ${accent}`);
    const bgHex = /--agy-accent:\s*(#[0-9A-Fa-f]{6})/.exec(m[1])?.[1];
    const fgHex = /--agy-accent-fg:\s*(#[0-9A-Fa-f]{6})/.exec(m[1])?.[1];
    assert.ok(bgHex && fgHex, `00-tokens.css dark ${accent} must define both --agy-accent and --agy-accent-fg`);
    const ratio = contrastRatio(bgHex, fgHex);
    assert.ok(ratio >= 4.5, `dark ${accent} contrast (${bgHex} vs ${fgHex} = ${ratio.toFixed(2)}:1) must be >= 4.5:1`);
  }
  assert.ok(appearanceCss.includes('--primary-foreground: var(--agy-accent-fg, #FFFFFF) !important;'));
  assert.ok(appearanceCss.includes('.agy-ms-btn.is-primary'));
  assert.ok(appearanceCss.includes('color: var(--agy-accent-fg, #FFFFFF);'));

  // Every backdrop-filter blur rule must exclude win32 on every selector branch, never blur the composer (fixed-popup safety), and win32 must explicitly disable backdrop-filter
  const blurBlocks = [...appearanceCss.matchAll(/([^{}]+)\{[^}]*backdrop-filter\s*:\s*blur\([^}]*\}/g)];
  assert.ok(blurBlocks.length >= 1, 'expected non-Windows backdrop-filter blur rule in appearance.css');
  for (const [, selector] of blurBlocks) {
    assert.equal(
      /agentSidePanelInputBox|surface-composer/.test(selector),
      false,
      `composer must not receive backdrop-filter blur (prevents position:fixed containing block trapping @// popups): ${selector.trim()}`
    );
    const topBranches = selector.split(/,\s*(?=html)/);
    for (const branch of topBranches) {
      assert.ok(
        branch.includes(':not([data-agy-platform="win32"])'),
        `every backdrop-filter blur selector branch must exclude win32: ${branch.trim()}`
      );
    }
  }
  assert.match(
    appearanceCss,
    /html\[data-agy-platform="win32"\][^{]*\.bg-sidebar[\s\S]*?\[data-testid="overview-panel-host-sibling"\][\s\S]*?\[data-testid="overview-panel"\][\s\S]*?#agy-maga-settings-drawer\s*\{[^}]*backdrop-filter\s*:\s*none\s*;/,
    'appearance.css must explicitly set backdrop-filter: none on win32 across all blurred surfaces'
  );

  // Regression (True-Glass v2): intermediate structural shells & nested sidebar/overview layers stay transparent under data-agy-wallpaper="on"
  assert.match(
    appearanceCss,
    /html\[data-agy-wallpaper="on"\][^{]*\.agy-shell,[\s\S]*?\.agy-inset-shell,[\s\S]*?\.agy-sheet\[data-sheet-inset\]\s*\{[^}]*--shell-canvas\s*:\s*transparent\s*;[^}]*background-color\s*:\s*transparent\s*;/,
    'intermediate structural shells (.agy-shell, .agy-inset-shell, .agy-sheet[data-sheet-inset]) must neutralize --shell-canvas and background-color to transparent'
  );
  assert.match(
    appearanceCss,
    /html\[data-agy-wallpaper="on"\][^{]*\.bg-sidebar:not\(\[data-has-browser-hole="true"\]\)\s*\{[^}]*background-color\s*:\s*var\(--agy-wp-sidebar\)\s*!important\s*;/,
    'outer .bg-sidebar must bind directly to --agy-wp-sidebar (immune to host --sidebar: var(--shell-canvas) re-binding)'
  );
  assert.match(
    appearanceCss,
    /html\[data-agy-wallpaper="on"\][^{]*\.bg-sidebar\s+\.bg-sidebar[^{]*\{[^}]*background-color\s*:\s*transparent\s*!important\s*;[^}]*backdrop-filter\s*:\s*none\s*;/,
    'nested .bg-sidebar section/project headers must stay transparent with backdrop-filter: none so opacity/blur never stack'
  );
  assert.match(
    appearanceCss,
    /html\[data-agy-wallpaper="on"\][^{]*\[data-main-content-header\]\s*\{[^}]*background-color\s*:\s*var\(--agy-wp-header\)\s*;/,
    'topbar [data-main-content-header] must receive its own non-overlapping single-layer tint'
  );
  assert.match(
    appearanceCss,
    /html\[data-agy-wallpaper="on"\]\s+\[data-testid="overview-panel-host-sibling"\]\s*\{[^}]*background-color\s*:\s*var\(--agy-wp-panel\)\s*;/,
    'Overview panel outer host-sibling must paint single translucent wash'
  );
  assert.match(
    appearanceCss,
    /\[data-testid="overview-panel"\]\[data-ag-ov-enhanced="1"\]\s*\{[^}]*background-color\s*:\s*transparent\s*;[^}]*backdrop-filter\s*:\s*none\s*;/,
    'inner enhanced overview-panel must stay transparent with backdrop-filter: none to avoid double-layer compounding'
  );
  assert.match(
    appearanceCss,
    /html\[data-agy-wallpaper="on"\]\s+:is\(\[data-ag-code-wrap="true"\][^{]*\)\s*\{[^}]*background-color\s*:\s*var\(--agy-wp-code\)\s*;/,
    'code blocks must maintain a crisp high-contrast surface over translucent chat canvas'
  );

  // Regression (True-Glass v2): floating dialogs, menus, listboxes & Radix poppers stay high-opacity (>= 0.94)
  assert.match(
    appearanceCss,
    /html\[data-agy-wallpaper="on"\]\s+:is\(\[role="dialog"\]:not\(#agy-maga-settings-drawer\)[^)]*\[role="menu"\][^)]*\[role="listbox"\][^)]*\[data-radix-popper-content-wrapper\][^)]*\)\s*\{[^}]*--background\s*:\s*var\(--agy-wp-floating\)\s*;[^}]*--color-background\s*:\s*var\(--agy-wp-floating\)\s*;[^}]*--card\s*:\s*var\(--agy-wp-floating\)\s*;[^}]*--color-card\s*:\s*var\(--agy-wp-floating\)\s*;[^}]*--popover\s*:\s*var\(--agy-wp-floating\)\s*;/,
    'floating dialogs/menus/listboxes/poppers must re-scope --background/--color-background/--card/--color-card/--popover to --agy-wp-floating'
  );

  // Regression (True-Glass v2): calibrated single-layer region alphas stay truly translucent while floating overlays stay opaque-like
  const parseTokenAlphas = (token) =>
    [...appearanceCss.matchAll(new RegExp(`${token}\\s*:\\s*rgba\\([^,]+,[^,]+,[^,]+,\\s*([0-9.]+)\\s*\\)`, 'g'))].map((m) => Number(m[1]));
  const bgAlphas = parseTokenAlphas('--agy-wp-bg');
  const sbAlphas = parseTokenAlphas('--agy-wp-sidebar');
  const floatingAlphas = parseTokenAlphas('--agy-wp-floating');
  const codeAlphas = parseTokenAlphas('--agy-wp-code');
  assert.equal(bgAlphas.length, 2, 'expected Light and Dark --agy-wp-bg alpha definitions');
  assert.equal(sbAlphas.length, 2, 'expected Light and Dark --agy-wp-sidebar alpha definitions');
  assert.equal(floatingAlphas.length, 2, 'expected Light and Dark --agy-wp-floating alpha definitions');
  assert.equal(codeAlphas.length, 2, 'expected Light and Dark --agy-wp-code alpha definitions');
  for (const a of bgAlphas) assert.ok(a > 0 && a <= 0.45, `--agy-wp-bg alpha (${a}) must remain calibrated single-layer translucent (<= 0.45)`);
  for (const a of sbAlphas) assert.ok(a > 0 && a <= 0.45, `--agy-wp-sidebar alpha (${a}) must remain calibrated single-layer translucent (<= 0.45)`);
  for (const a of floatingAlphas) assert.ok(a >= 0.94 && a <= 0.99, `--agy-wp-floating alpha (${a}) must remain crisp high-opacity (0.94..0.99)`);
  for (const a of codeAlphas) assert.ok(a >= 0.88, `--agy-wp-code alpha (${a}) must remain high-contrast (>= 0.88)`);

  // Regression (True-Glass v2): wallpaper <img> overrides Tailwind max-width: 100% so blur overdraw fills full viewport width
  assert.match(
    appearanceCss,
    /#agy-appearance-bg-img\s*\{[^}]*max-width\s*:\s*none\s*;[^}]*max-height\s*:\s*none\s*;/,
    '#agy-appearance-bg-img must disable max-width/max-height caps so calc(100% + 72px) fills edge-to-edge'
  );
  assert.match(
    appearanceCss,
    /\.agy-ap-preview-img\s*\{[^}]*max-width\s*:\s*none\s*;[^}]*max-height\s*:\s*none\s*;/,
    '.agy-ap-preview-img must disable max-width/max-height caps'
  );

  // All radius scales & accent palettes defined in 00-tokens.css
  assert.ok(tokensCss.includes('html[data-agy-radius="compact"]'));
  assert.ok(tokensCss.includes('html[data-agy-radius="rounded"]'));
  for (const accent of APPEARANCE_ACCENT_IDS.filter((id) => id !== 'default')) {
    assert.ok(tokensCss.includes(`html[data-agy-accent="${accent}"]`), `00-tokens.css missing accent ${accent}`);
  }

  // Zero innerHTML/outerHTML/insertAdjacentHTML in appearance runtime & settings sub-view
  for (const rel of ['studio/modules/appearance.mjs', 'studio/modules/settings/views-appearance.mjs']) {
    const code = fs
      .readFileSync(path.join(REPO, rel), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '');
    assert.equal(/\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/.test(code), false, `${rel} must be Pure-DOM`);
  }
});

test('views-appearance + events: L2/L3 settings rendering, preset selection, live slider preview/commit, upload & reset', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="settings-root"></div></body></html>');
  await withDomGlobals(dom, async () => {
    const doc = dom.window.document;
    const root = doc.getElementById('settings-root');
    const L = (_zh, en) => en;

    assert.equal(getViewMeta('appearance-studio', L).title, 'Desktop Appearance Studio');
    assert.equal(getWallpaperLabel('none', L), 'Default Solid');
    assert.equal(getWallpaperLabel('wp-01', L), 'Starlight Neon');
    assert.equal(getAccentLabel('emerald', L), 'Emerald');
    assert.equal(
      getAppearanceEntrySummary({ appearanceWallpaper: 'wp-02', appearanceAccent: 'rose', appearanceRadiusScale: 'default' }, L),
      'Sakura Dusk · Rose'
    );
    assert.equal(
      getAppearanceEntrySummary({ appearanceWallpaper: 'none', appearanceAccent: 'default', appearanceRadiusScale: 'rounded' }, L),
      'Solid · Rounded'
    );

    // L2 Appearance exposes drill-down entry to 'appearance-studio'
    const l2Frag = renderL2Appearance(DEFAULT_STUDIO_PREFS, { modules: {}, cjkFontScale: '95' }, { L, doc });
    const l2Host = doc.createElement('div');
    l2Host.appendChild(l2Frag);
    assert.ok(l2Host.querySelector('[data-ms-nav="appearance-studio"]'), 'L2 Appearance must expose appearance-studio drill row');

    // Mock appearance runtime & studioPrefs wired into settings events
    const studioPrefs = makeMockStudioPrefs({
      appearanceWallpaper: 'wp-01',
      appearanceWallpaperOpacity: 40,
      appearanceWallpaperBlur: 10,
      appearanceWallpaperDim: 30,
      appearanceRadiusScale: 'default',
      appearanceAccent: 'terracotta',
    });
    const fakeThumb = `data:image/jpeg;base64,${makeJpegBuffer(20).toString('base64')}`;
    const fakeCustom = `data:image/png;base64,${makePngBuffer(20).toString('base64')}`;
    const previewEvents = [];
    let resetCalls = 0;
    let clearCalls = 0;
    const uploadCalls = [];
    const cacheState = { thumbs: { 'wp-01': fakeThumb, custom: fakeCustom }, hasCustom: true, loaded: false, loading: false };
    const appearance = {
      getCacheState: () => ({ ...cacheState, thumbs: { ...cacheState.thumbs } }),
      getCachedDataUrl: (id) => cacheState.thumbs[id] || '',
      previewRange: (key, val) => previewEvents.push([key, val]),
      loadAllPresets: async () => {
        cacheState.loaded = true;
        cacheState.thumbs['wp-02'] = fakeThumb;
        return { ...cacheState, thumbs: { ...cacheState.thumbs } };
      },
      uploadCustom: async (dataUrl, fileName) => {
        uploadCalls.push({ dataUrl, fileName });
        cacheState.hasCustom = true;
        cacheState.thumbs.custom = dataUrl;
        studioPrefs.patch({ appearanceWallpaper: 'custom' }, { immediate: true });
        return { ok: true, id: 'custom', dataUrl, hasCustom: true };
      },
      clearCustom: async () => {
        clearCalls += 1;
        cacheState.hasCustom = false;
        delete cacheState.thumbs.custom;
        return { ok: true, cleared: true, hasCustom: false };
      },
      resetAppearance: () => {
        resetCalls += 1;
        studioPrefs.patch({ ...APPEARANCE_RESET_PATCH }, { immediate: true });
      },
    };

    const state = {};
    const toasts = [];
    let renders = 0;
    const render = () => {
      renders += 1;
      root.replaceChildren(
        renderSettingsViewBody('appearance-studio', {
          p: studioPrefs.get(),
          base: { modules: {}, cjkFontScale: '95' },
          catalog: {},
          state,
          viewCtx: { state, appearance, L, doc },
        })
      );
    };

    bindSettingsRootEvents(root, {
      studioPrefs,
      state,
      appearance,
      pushView: () => {},
      popView: () => {},
      closeDrawer: () => {},
      renderActiveHost: () => render(),
      flashToast: (zh, en, tone = 'ok') => toasts.push({ zh, en, tone }),
    });

    // loadAppearancePresetsIfNeeded loads thumbnails for appearance-studio view and triggers callback
    let loadedCb = 0;
    loadAppearancePresetsIfNeeded(state, 'appearance-studio', appearance, () => {
      loadedCb += 1;
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(loadedCb, 1);
    assert.equal(state.appearanceCache?.loaded, true);

    render();

    // Verify rendered structure: none + custom + 10 curated presets = 12 tiles, 3 sliders, 3 radius opts, 7 accent swatches
    assert.equal(root.querySelectorAll('[data-ms-wp]').length, 12);
    assert.equal(root.querySelectorAll('input[data-ms-ap-range]').length, 3);
    assert.equal(root.querySelectorAll('[data-ms-seg-key="appearanceRadiusScale"]').length, 3);
    assert.equal(root.querySelectorAll('[data-ms-seg-key="appearanceAccent"]').length, 7);
    assert.ok(root.querySelector('[data-ap-preview="1"]'));
    assert.ok(root.querySelector('[data-ms-action="appearance-clear-custom"]'));
    assert.equal(root.querySelectorAll('[data-ms-action="appearance-reset"]').length, 1, 'only one Reset button must render');

    // Click wallpaper preset wp-05 -> patches pref & flashes toast
    root.querySelector('[data-ms-wp="wp-05"]').click();
    assert.equal(studioPrefs.get().appearanceWallpaper, 'wp-05');
    assert.equal(toasts.at(-1)?.en, '✓ Wallpaper updated');

    // Live slider input updates readout + preview CSS var + calls appearance.previewRange without patching prefs
    const blurInput = root.querySelector('input[data-ms-ap-range="appearanceWallpaperBlur"]');
    const blurVal = root.querySelector('[data-ms-ap-val="appearanceWallpaperBlur"]');
    const previewEl = root.querySelector('[data-ap-preview="1"]');
    blurInput.value = '18';
    blurInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.equal(blurVal.textContent, '18px');
    assert.equal(previewEl.style.getPropertyValue('--agy-ap-pv-blur'), '18px');
    assert.deepEqual(previewEvents.at(-1), ['appearanceWallpaperBlur', 18]);
    assert.equal(studioPrefs.get().appearanceWallpaperBlur, 10, 'input event must not commit prefs before change');

    // Slider change commits pref
    blurInput.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.equal(studioPrefs.get().appearanceWallpaperBlur, 18);

    // Click radius scale 'rounded' and accent 'indigo' (delegated click handler is async)
    root.querySelector('[data-ms-seg-key="appearanceRadiusScale"][data-ms-seg-val="rounded"]').click();
    root.querySelector('[data-ms-seg-key="appearanceAccent"][data-ms-seg-val="indigo"]').click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(studioPrefs.get().appearanceRadiusScale, 'rounded');
    assert.equal(studioPrefs.get().appearanceAccent, 'indigo');

    // Client-side file validation rejects >8MB and SVG before FileReader / RPC
    const fileInput = root.querySelector('input[data-ms-ap-file]');
    const triggerFileChange = async (fileObj) => {
      Object.defineProperty(fileInput, 'files', { value: [fileObj], configurable: true });
      fileInput.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 15));
    };

    await triggerFileChange({ name: 'huge.png', size: MAX_WALLPAPER_BYTES + 10, type: 'image/png' });
    assert.equal(toasts.at(-1)?.tone, 'error');
    assert.equal(uploadCalls.length, 0);

    await triggerFileChange({ name: 'bad.svg', size: 128, type: 'image/svg+xml' });
    assert.equal(toasts.at(-1)?.tone, 'error');
    assert.equal(uploadCalls.length, 0);

    // Valid PNG upload reads via FileReader and invokes appearance.uploadCustom
    const pngFile = new dom.window.File([makePngBuffer(32)], 'desk.png', { type: 'image/png' });
    await triggerFileChange(pngFile);
    await waitFor(() => uploadCalls.length === 1);
    assert.equal(uploadCalls.length, 1);
    assert.equal(uploadCalls[0].fileName, 'desk.png');
    assert.ok(uploadCalls[0].dataUrl.startsWith('data:image/png;base64,'));
    assert.equal(studioPrefs.get().appearanceWallpaper, 'custom');

    // Clear custom button invokes appearance.clearCustom and switches active wallpaper off 'custom'
    root.querySelector('[data-ms-action="appearance-clear-custom"]').click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(clearCalls, 1);
    assert.equal(studioPrefs.get().appearanceWallpaper, 'none');

    // Reset button invokes appearance.resetAppearance & restores all defaults
    const rendersBeforeReset = renders;
    root.querySelector('[data-ms-action="appearance-reset"]').click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(resetCalls, 1);
    assert.ok(renders > rendersBeforeReset);
    for (const [k, v] of Object.entries(APPEARANCE_RESET_PATCH)) {
      assert.equal(studioPrefs.get()[k], v);
    }

    // Direct renderL3AppearanceStudio check after reset: solid canvas & no clear-custom button
    const resetFrag = renderL3AppearanceStudio(studioPrefs.get(), { state, appearance, L, doc });
    const resetWrap = doc.createElement('div');
    resetWrap.appendChild(resetFrag);
    assert.equal(resetWrap.querySelectorAll('[data-ms-wp]').length, 11, 'none + 10 presets when hasCustom is false');
    assert.equal(resetWrap.querySelector('[data-ms-action="appearance-clear-custom"]'), null);
  });
});

test('RPC contract, typed client, state-gc registry, and studio domain dispatcher wire studio.appearance.{get,upload,clear}', async () => {
  // 1. Canonical-only contract entries & timeouts
  assert.deepEqual(RPC_CONTRACT['studio.appearance.get'], { legacy: [], timeoutMs: 8000 });
  assert.deepEqual(RPC_CONTRACT['studio.appearance.upload'], { legacy: [], timeoutMs: 15000 });
  assert.deepEqual(RPC_CONTRACT['studio.appearance.clear'], { legacy: [], timeoutMs: 5000 });

  // 2. Typed client exposes rpc.studio.appearance.{get,upload,clear}
  const seenCalls = [];
  const client = createRpcClient({
    call: async (action, payload, timeoutMs) => {
      seenCalls.push({ action, payload, timeoutMs });
      return { ok: true, action };
    },
  });
  await client.studio.appearance.get({ id: 'wp-01' });
  await client.studio.appearance.upload({ dataUrl: 'data:image/png;base64,AAAA' });
  await client.studio.appearance.clear({});
  assert.deepEqual(seenCalls, [
    { action: 'studio.appearance.get', payload: { id: 'wp-01' }, timeoutMs: 8000 },
    { action: 'studio.appearance.upload', payload: { dataUrl: 'data:image/png;base64,AAAA' }, timeoutMs: 15000 },
    { action: 'studio.appearance.clear', payload: {}, timeoutMs: 5000 },
  ]);

  // 3. Domain registry wires all 3 actions to studio.mjs handler
  for (const name of ['studio.appearance.get', 'studio.appearance.upload', 'studio.appearance.clear']) {
    const entry = resolveRpc(name);
    assert.ok(entry, `${name} must be registered in RPC registry`);
    assert.equal(entry.canonicalName, name);
  }

  // 4. Live dispatchRpc handles read-only preset fetch and input validation without mutating user stateDir
  const wpRes = await dispatchRpc({ reqId: 'ap-get-1', action: 'studio.appearance.get', payload: { id: 'wp-01' } });
  assert.equal(wpRes.reqId, 'ap-get-1');
  assert.equal(wpRes.result.ok, true);
  assert.equal(wpRes.result.id, 'wp-01');
  assert.ok(wpRes.result.dataUrl.startsWith('data:image/jpeg;base64,'));

  const badIdRes = await dispatchRpc({ reqId: 'ap-get-bad', action: 'studio.appearance.get', payload: { id: '../evil' } });
  assert.deepEqual(badIdRes, { reqId: 'ap-get-bad', result: { ok: false, error: 'invalid_wallpaper_id' } });

  const badUploadRes = await dispatchRpc({
    reqId: 'ap-up-bad',
    action: 'studio.appearance.upload',
    payload: { dataUrl: 'data:text/html;base64,PGgxPmhpPC9oMT4=' },
  });
  assert.deepEqual(badUploadRes, { reqId: 'ap-up-bad', result: { ok: false, error: 'invalid_data_url' } });

  // 5. STATE_REGISTRY registers wallpapers directory as active under appearance-service.mjs
  const wpState = STATE_REGISTRY.find((entry) => entry.name === 'wallpapers');
  assert.ok(wpState, 'STATE_REGISTRY must declare wallpapers dir');
  assert.equal(wpState.kind, 'dir');
  assert.equal(wpState.status, 'active');
  assert.equal(wpState.owner, 'studio/daemon/appearance-service.mjs');
});

test('v3 polish: preset mode/tone propagation, adaptive contrast scrim, accent unification & focus-visible CSS', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ap-v3-tone-'));
  clearAppearanceCache();
  t.after(() => {
    clearAppearanceCache();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  // 1. Daemon single-preset & all-presets responses expose backward-compatible mode metadata
  assert.equal(getAppearanceWallpaper({ id: 'wp-01' }, { stateDir }).mode, 'dark');
  assert.equal(getAppearanceWallpaper({ id: 'wp-02' }, { stateDir }).mode, 'both');
  assert.equal(getAppearanceWallpaper({ id: 'wp-04' }, { stateDir }).mode, 'light');
  assert.equal(getAppearanceWallpaper({ id: 'wp-07' }, { stateDir }).mode, 'light');
  const allPresets = getAppearanceWallpaper({ includeAllPresets: true }, { stateDir });
  assert.equal(allPresets.presets.every((p) => ['dark', 'light', 'both'].includes(p.mode)), true);

  // 2. Runtime sets data-agy-wp-tone for presets and removes it for custom / none / reset / dispose
  const dom = new JSDOM('<!doctype html><html><body><div id="root">app</div></body></html>');
  const doc = dom.window.document;
  const rootEl = doc.documentElement;
  const studioPrefs = makeMockStudioPrefs();
  const imgUrl = `data:image/jpeg;base64,${makeJpegBuffer(24).toString('base64')}`;
  const customPng = `data:image/png;base64,${makePngBuffer(24).toString('base64')}`;
  const rpc = createRpcClient({
    call: async (action, payload) => {
      if (action === 'studio.appearance.get') {
        if (payload.id === 'wp-04') return { ok: true, id: 'wp-04', mode: 'light', dataUrl: imgUrl, hasCustom: false };
        if (payload.id === 'wp-01') return { ok: true, id: 'wp-01', mode: 'dark', dataUrl: imgUrl, hasCustom: false };
        if (payload.id === 'wp-02') return { ok: true, id: 'wp-02', mode: 'both', dataUrl: imgUrl, hasCustom: false };
      }
      if (action === 'studio.appearance.upload') {
        return { ok: true, id: 'custom', ext: 'png', mime: 'image/png', bytes: 24, updatedAt: Date.now(), hasCustom: true };
      }
      if (action === 'studio.appearance.clear') return { ok: true, cleared: true, hasCustom: false };
      return { ok: false, error: 'unknown' };
    },
  });

  try {
    const rt = createAppearanceRuntime({ studioPrefs, rpc, doc });
    assert.equal(rootEl.getAttribute('data-agy-wp-tone'), null);

    studioPrefs.patch({ appearanceWallpaper: 'wp-04' });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(rootEl.getAttribute('data-agy-wp-tone'), 'light');

    studioPrefs.patch({ appearanceWallpaper: 'wp-01' });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(rootEl.getAttribute('data-agy-wp-tone'), 'dark');

    studioPrefs.patch({ appearanceWallpaper: 'wp-02' });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(rootEl.getAttribute('data-agy-wp-tone'), 'both');

    await rt.uploadCustom(customPng, 'desk.png');
    assert.equal(rootEl.getAttribute('data-agy-wallpaper'), 'on');
    assert.equal(rootEl.getAttribute('data-agy-wp-tone'), null, 'custom wallpaper must clear data-agy-wp-tone');

    studioPrefs.patch({ appearanceWallpaper: 'wp-04' });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(rootEl.getAttribute('data-agy-wp-tone'), 'light');

    studioPrefs.patch({ appearanceWallpaper: 'none' });
    assert.equal(rootEl.getAttribute('data-agy-wp-tone'), null, 'none wallpaper must remove data-agy-wp-tone');

    studioPrefs.patch({ appearanceWallpaper: 'wp-01' });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(rootEl.getAttribute('data-agy-wp-tone'), 'dark');
    rt.dispose();
    assert.equal(rootEl.getAttribute('data-agy-wp-tone'), null, 'dispose must remove data-agy-wp-tone');
  } finally {
    dom.window.close();
  }

  // 3. appearance.css adaptive contrast scrim, drop-active ring & :focus-visible rules
  const appearanceCss = fs.readFileSync(path.join(REPO, 'studio', 'styles', 'appearance.css'), 'utf8');
  assert.match(
    appearanceCss,
    /#agy-appearance-bg-scrim\s*\{[^}]*clamp\(\s*var\(--agy-wp-dim-min,\s*0\),\s*calc\(var\(--agy-wp-dim,\s*0\.35\)\s*\+\s*var\(--agy-wp-dim-boost,\s*0\)\),\s*var\(--agy-wp-dim-max,\s*0\.85\)\s*\)/,
    'scrim must clamp user --agy-wp-dim with adaptive tone boost/floor/ceiling'
  );
  assert.match(
    appearanceCss,
    /html\[data-agy-wallpaper="on"\]\[data-ag-theme-mode="dark"\]\[data-agy-wp-tone="light"\][^{]*\{[^}]*--agy-wp-dim-min\s*:\s*0\.\d+[^}]*--agy-wp-dim-boost\s*:\s*0\.\d+/,
    'light wallpaper in dark mode must lift scrim floor & boost'
  );
  assert.match(
    appearanceCss,
    /html\[data-agy-wallpaper="on"\]:not\(\[data-ag-theme-mode="dark"\]\):not\(\.dark\)\[data-agy-wp-tone="dark"\][^{]*\{[^}]*--agy-wp-dim-min\s*:\s*0\.\d+[^}]*--agy-wp-dim-boost\s*:\s*0\.\d+/,
    'dark wallpaper in light mode must lift scrim floor & boost'
  );
  assert.match(
    appearanceCss,
    /\.agy-ap-preview\.agy-ap-drop-active,\s*\n\.agy-ap-grid\.agy-ap-drop-active\s*\{[^}]*var\(--agy-accent,\s*#2F75C3\)/,
    'drop-active highlight ring must use --agy-accent'
  );
  assert.match(
    appearanceCss,
    /\.agy-ap-tile:focus-visible,[\s\S]*?\.agy-ap-swatch:focus-visible,[\s\S]*?\.agy-ap-range:focus-visible,[\s\S]*?\.agy-ms-seg-btn:focus-visible,[\s\S]*?\.agy-ms-btn:focus-visible\s*\{[^}]*outline\s*:\s*2px\s+solid\s+var\(--agy-accent,\s*#2F75C3\)\s*;[^}]*outline-offset\s*:\s*2px\s*;/,
    'appearance.css must declare :focus-visible accent outlines on tiles, swatches, sliders, radius segs & action buttons'
  );

  // 4. sidebar-projects.css & composer-bar-undo.css unify interactive accent blues onto --agy-accent* vars
  for (const rel of ['studio/styles/sidebar-projects.css', 'studio/styles/composer-bar-undo.css']) {
    const css = fs.readFileSync(path.join(REPO, rel), 'utf8');
    assert.equal(css.includes(':has('), false, `${rel} must contain zero :has()`);
    assert.ok(css.includes('var(--agy-accent'), `${rel} must consume canonical --agy-accent* custom properties`);
    // Strip fallback values inside var(--agy-accent*, ...) and verify no standalone hardcoded accent blues remain
    const withoutAccentVarFallbacks = css.replace(/var\(--agy-accent(?:-[a-z]+)?,\s*[^)]+\)/g, 'var(--agy-accent)');
    assert.equal(
      /#(?:2F75C3|2F71E3|1D5AA8|60A5FA|7BB7F8|7CB4F5)\b|rgba\(\s*(?:47,\s*117,\s*195|96,\s*165,\s*250)\s*,/i.test(
        withoutAccentVarFallbacks
      ),
      false,
      `${rel} must not retain standalone hardcoded accent blues outside --agy-accent* var fallbacks`
    );
  }
});

test('v3 polish: drag-and-drop upload, non-image drop rejection, scoped clipboard paste & radiogroup keyboard nav', async () => {
  const dom = new JSDOM(
    '<!doctype html><html><body><aside id="agy-maga-settings-drawer" data-open="1"><div id="agy-maga-settings-root"></div></aside><input id="unrelated-input" type="text" /></body></html>'
  );
  await withDomGlobals(dom, async () => {
    const doc = dom.window.document;
    const drawer = doc.getElementById('agy-maga-settings-drawer');
    const root = doc.getElementById('agy-maga-settings-root');
    const unrelatedInput = doc.getElementById('unrelated-input');
    const L = (_zh, en) => en;

    const studioPrefs = makeMockStudioPrefs({
      appearanceWallpaper: 'wp-01',
      appearanceRadiusScale: 'default',
      appearanceAccent: 'default',
    });
    const uploadCalls = [];
    const cacheState = { thumbs: {}, hasCustom: false, loaded: true, loading: false };
    const appearance = {
      getCacheState: () => ({ ...cacheState, thumbs: { ...cacheState.thumbs } }),
      getCachedDataUrl: (id) => cacheState.thumbs[id] || '',
      uploadCustom: async (dataUrl, fileName) => {
        uploadCalls.push({ dataUrl, fileName });
        cacheState.hasCustom = true;
        cacheState.thumbs.custom = dataUrl;
        studioPrefs.patch({ appearanceWallpaper: 'custom' }, { immediate: true });
        return { ok: true, id: 'custom', dataUrl, hasCustom: true };
      },
    };
    const state = {};
    const toasts = [];
    const render = () => {
      root.replaceChildren(
        renderSettingsViewBody('appearance-studio', {
          p: studioPrefs.get(),
          base: { modules: {}, cjkFontScale: '95' },
          catalog: {},
          state,
          viewCtx: { state, appearance, L, doc },
        })
      );
    };
    // Mirror live studio-settings behavior: prefs patch triggers DOM replaceChildren re-render
    studioPrefs.subscribe(() => render());

    const disposeEvents = bindSettingsRootEvents(root, {
      studioPrefs,
      state,
      appearance,
      pushView: () => {},
      popView: () => {},
      closeDrawer: () => {},
      renderActiveHost: () => render(),
      flashToast: (zh, en, tone = 'ok') => toasts.push({ zh, en, tone }),
    });
    render();

    // 1. Localized drag/paste hints (EN & ZH)
    assert.equal(root.querySelector('[data-ap-drop-hint]')?.textContent, 'Drop / Paste image');
    const zhFrag = renderL3AppearanceStudio(studioPrefs.get(), { state, appearance, L: (zh) => zh, doc });
    const zhWrap = doc.createElement('div');
    zhWrap.appendChild(zhFrag);
    assert.equal(zhWrap.querySelector('[data-ap-drop-hint]')?.textContent, '拖拽 / 粘贴图片');

    // 2. Dragenter / dragover / dragleave highlight & child-target flicker guard on .agy-ap-preview
    const preview = root.querySelector('.agy-ap-preview');
    const previewCard = root.querySelector('.agy-ap-preview-card');
    preview.dispatchEvent(new dom.window.Event('dragenter', { bubbles: true, cancelable: true }));
    assert.equal(preview.classList.contains('agy-ap-drop-active'), true);
    const innerLeave = new dom.window.Event('dragleave', { bubbles: true, cancelable: true });
    Object.defineProperty(innerLeave, 'relatedTarget', { value: previewCard });
    preview.dispatchEvent(innerLeave);
    assert.equal(preview.classList.contains('agy-ap-drop-active'), true, 'moving into child must not clear drop highlight');
    preview.dispatchEvent(new dom.window.Event('dragleave', { bubbles: true, cancelable: true }));
    assert.equal(preview.classList.contains('agy-ap-drop-active'), false);

    // 3. Non-image drop rejection (text file & empty transfer) on .agy-ap-grid
    const grid = root.querySelector('.agy-ap-grid');
    grid.dispatchEvent(new dom.window.Event('dragover', { bubbles: true, cancelable: true }));
    assert.equal(grid.classList.contains('agy-ap-drop-active'), true);
    const badDrop = new dom.window.Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(badDrop, 'dataTransfer', {
      value: { files: [new dom.window.File(['hello'], 'notes.txt', { type: 'text/plain' })] },
    });
    grid.dispatchEvent(badDrop);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(grid.classList.contains('agy-ap-drop-active'), false);
    assert.equal(uploadCalls.length, 0);
    assert.equal(toasts.at(-1)?.tone, 'error');

    const emptyDrop = new dom.window.Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(emptyDrop, 'dataTransfer', { value: { files: [], items: [{ kind: 'string', type: 'text/plain' }] } });
    preview.dispatchEvent(emptyDrop);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(uploadCalls.length, 0);
    assert.equal(toasts.at(-1)?.tone, 'error');

    // 4. Valid PNG drop on .agy-ap-preview uploads custom wallpaper
    const goodDrop = new dom.window.Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(goodDrop, 'dataTransfer', {
      value: { files: [new dom.window.File([makePngBuffer(32)], 'drop.png', { type: 'image/png' })] },
    });
    preview.dispatchEvent(goodDrop);
    await waitFor(() => uploadCalls.length === 1);
    assert.equal(uploadCalls.length, 1);
    assert.equal(uploadCalls[0].fileName, 'drop.png');
    assert.ok(uploadCalls[0].dataUrl.startsWith('data:image/png;base64,'));
    assert.equal(studioPrefs.get().appearanceWallpaper, 'custom');

    // 5. Clipboard paste: uploads WebP blob when Appearance Studio active; ignores unrelated text input, plain text, closed drawer & disposed root
    const dispatchPaste = (target, clipboardData) => {
      const ev = new dom.window.Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'clipboardData', { value: clipboardData });
      target.dispatchEvent(ev);
      return ev;
    };

    const webpBlob = new dom.window.Blob([makeWebpBuffer(32)], { type: 'image/webp' });
    const pasteOk = dispatchPaste(doc.body, { items: [{ kind: 'file', type: 'image/webp', getAsFile: () => webpBlob }] });
    await waitFor(() => uploadCalls.length === 2);
    assert.equal(pasteOk.defaultPrevented, true);
    assert.equal(uploadCalls.length, 2);
    assert.ok(uploadCalls[1].dataUrl.startsWith('data:image/webp;base64,'));

    // Plain-text paste must pass through untouched (no preventDefault, no error toast)
    const toastCountBeforeText = toasts.length;
    const textPaste = dispatchPaste(doc.body, { files: [], items: [{ kind: 'string', type: 'text/plain' }] });
    assert.equal(textPaste.defaultPrevented, false);
    assert.equal(toasts.length, toastCountBeforeText);

    // Focus inside unrelated text input must NOT be intercepted
    unrelatedInput.focus();
    const inputPaste = dispatchPaste(unrelatedInput, { files: [new dom.window.File([makePngBuffer(24)], 'in.png', { type: 'image/png' })] });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(inputPaste.defaultPrevented, false);
    assert.equal(uploadCalls.length, 2);
    unrelatedInput.blur();

    // Closed drawer must NOT intercept paste
    drawer.removeAttribute('data-open');
    const closedPaste = dispatchPaste(doc.body, { files: [new dom.window.File([makePngBuffer(24)], 'closed.png', { type: 'image/png' })] });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(closedPaste.defaultPrevented, false);
    assert.equal(uploadCalls.length, 2);
    drawer.setAttribute('data-open', '1');

    // 6. Radiogroup keyboard nav (ArrowRight/Down/Left/Up, Home, End, wrap & live re-render focus preservation)
    const pressKey = (el, key) => {
      el.focus();
      const ev = new dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      el.dispatchEvent(ev);
      return ev;
    };

    // Wallpaper tiles: currently 'custom' (index 1 of 12); ArrowRight -> wp-01, Home -> none, ArrowLeft wraps -> wp-10, End -> wp-10
    pressKey(root.querySelector('[data-ms-wp="custom"]'), 'ArrowRight');
    assert.equal(studioPrefs.get().appearanceWallpaper, 'wp-01');
    assert.equal(doc.activeElement?.getAttribute('data-ms-wp'), 'wp-01');

    pressKey(doc.activeElement, 'Home');
    assert.equal(studioPrefs.get().appearanceWallpaper, 'none');
    assert.equal(doc.activeElement?.getAttribute('data-ms-wp'), 'none');

    pressKey(doc.activeElement, 'ArrowLeft');
    assert.equal(studioPrefs.get().appearanceWallpaper, 'wp-10');
    assert.equal(doc.activeElement?.getAttribute('data-ms-wp'), 'wp-10');

    pressKey(doc.activeElement, 'ArrowDown');
    assert.equal(studioPrefs.get().appearanceWallpaper, 'none', 'ArrowDown from last tile wraps to first');
    assert.equal(doc.activeElement?.getAttribute('data-ms-wp'), 'none');

    pressKey(doc.activeElement, 'End');
    assert.equal(studioPrefs.get().appearanceWallpaper, 'wp-10');
    assert.equal(doc.activeElement?.getAttribute('data-ms-wp'), 'wp-10');

    // Corner radius radiogroup: compact -> default -> rounded (wraps cleanly)
    pressKey(root.querySelector('[data-ms-seg-key="appearanceRadiusScale"][data-ms-seg-val="default"]'), 'ArrowRight');
    assert.equal(studioPrefs.get().appearanceRadiusScale, 'rounded');
    assert.equal(doc.activeElement?.getAttribute('data-ms-seg-val'), 'rounded');

    pressKey(doc.activeElement, 'ArrowRight');
    assert.equal(studioPrefs.get().appearanceRadiusScale, 'compact');
    assert.equal(doc.activeElement?.getAttribute('data-ms-seg-val'), 'compact');

    pressKey(doc.activeElement, 'ArrowUp');
    assert.equal(studioPrefs.get().appearanceRadiusScale, 'rounded');
    assert.equal(doc.activeElement?.getAttribute('data-ms-seg-val'), 'rounded');

    // Accent swatches radiogroup: default -> terracotta -> ... -> mono
    pressKey(root.querySelector('[data-ms-seg-key="appearanceAccent"][data-ms-seg-val="default"]'), 'ArrowRight');
    assert.equal(studioPrefs.get().appearanceAccent, 'terracotta');
    assert.equal(doc.activeElement?.getAttribute('data-ms-seg-val'), 'terracotta');

    pressKey(doc.activeElement, 'End');
    assert.equal(studioPrefs.get().appearanceAccent, 'mono');
    assert.equal(doc.activeElement?.getAttribute('data-ms-seg-val'), 'mono');

    pressKey(doc.activeElement, 'Home');
    assert.equal(studioPrefs.get().appearanceAccent, 'default');
    assert.equal(doc.activeElement?.getAttribute('data-ms-seg-val'), 'default');

    // Teardown detaches document paste listener cleanly
    disposeEvents();
    const afterDispose = dispatchPaste(doc.body, { files: [new dom.window.File([makePngBuffer(24)], 'after.png', { type: 'image/png' })] });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(afterDispose.defaultPrevented, false);
    assert.equal(uploadCalls.length, 2);
  });
});
