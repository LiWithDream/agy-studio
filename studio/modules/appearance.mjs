/**
 * Desktop Appearance Studio Runtime (`studio/modules/appearance.mjs`).
 * Pure-DOM, zero innerHTML, zero bundled JPEG assets.
 */
import { markOwn, setAttr, setStyle } from '../core/dom.mjs';
import { h } from '../shared/dom-kit.mjs';
import { clampInt } from '../shared/prefs-schema.mjs';
import { desktopRpc } from '../shared/rpc-client.mjs';
import { APPEARANCE_RESET_PATCH } from './settings/constants.mjs';

export const APPEARANCE_BG_ID = 'agy-appearance-bg';
export const APPEARANCE_BG_IMG_ID = 'agy-appearance-bg-img';
export const APPEARANCE_BG_SCRIM_ID = 'agy-appearance-bg-scrim';

const RANGE_SPECS = {
  appearanceWallpaperOpacity: ['opacity', 0, 100, 35, (n) => (n / 100).toFixed(2)],
  appearanceWallpaperBlur: ['blur', 0, 32, 8, (n) => `${n}px`],
  appearanceWallpaperDim: ['dim', 0, 85, 35, (n) => (n / 100).toFixed(2)],
};

const VALID_WP_TONES = new Set(['dark', 'light', 'both']);
const DEFAULT_PRESET_TONES = Object.freeze({
  'wp-01': 'dark',
  'wp-02': 'both',
  'wp-03': 'dark',
  'wp-04': 'light',
  'wp-05': 'dark',
  'wp-06': 'dark',
  'wp-07': 'light',
  'wp-08': 'dark',
  'wp-09': 'dark',
  'wp-10': 'both',
});

export function setAppearanceRangeVar(el, key, val, prefix = '--agy-wp-') {
  const s = RANGE_SPECS[key];
  if (el && s) setStyle(el, `${prefix}${s[0]}`, s[4](clampInt(val, s[1], s[2], s[3])));
}

export function applyAppearanceRootTokens(doc, prefs) {
  const root = doc?.documentElement;
  if (!root) return;
  setAttr(root, 'data-agy-radius', prefs?.appearanceRadiusScale || 'default');
  setAttr(root, 'data-agy-accent', prefs?.appearanceAccent || 'default');
  for (const key of Object.keys(RANGE_SPECS)) setAppearanceRangeVar(root, key, prefs?.[key]);
}

export function createAppearanceRuntime({ studioPrefs, rpc = desktopRpc, doc: docArg } = {}) {
  let disposed = false;
  let loadSeq = 0;
  let presetPromise = null;
  let activeWp = 'none';
  let inFlightWp = '';
  const cache = new Map();
  const tones = new Map();
  const missing = new Set();
  const state = { thumbs: {}, hasCustom: false, loaded: false, loading: false };
  const getDoc = () => docArg || (typeof document === 'object' ? document : null);
  const canRpc = () => Boolean(!disposed && rpc?.isAvailable?.());
  const readPrefs = () => studioPrefs?.get?.() || {};
  const fail = (error) => ({ ok: false, error });

  const recordTone = (id, mode) => {
    if (id && VALID_WP_TONES.has(mode)) tones.set(id, mode);
  };
  const recordPresetTones = (presets) => {
    if (!Array.isArray(presets)) return;
    for (const item of presets) recordTone(item?.id, item?.mode);
  };
  const resolveTone = (wp) => {
    if (!wp || wp === 'none' || wp === 'custom') return null;
    return tones.get(wp) || DEFAULT_PRESET_TONES[wp] || null;
  };

  const setThumb = (id, url) => {
    if (!id) return;
    if (url) {
      missing.delete(id);
      cache.set(id, url);
      state.thumbs[id] = url;
    } else {
      cache.delete(id);
      delete state.thumbs[id];
    }
  };

  function ensureBg() {
    const doc = getDoc();
    if (!doc?.body) return null;
    const host = doc.getElementById(APPEARANCE_BG_ID) || h('div', { doc, id: APPEARANCE_BG_ID, 'data-ag-i18n-ignore': '1', 'aria-hidden': true });
    markOwn(host);
    let img = doc.getElementById(APPEARANCE_BG_IMG_ID);
    if (!img) {
      img = h('img', { doc, id: APPEARANCE_BG_IMG_ID, className: APPEARANCE_BG_IMG_ID, alt: '', 'aria-hidden': true, decoding: 'async' });
      host.insertBefore(img, host.firstChild);
    }
    if (!doc.getElementById(APPEARANCE_BG_SCRIM_ID)) {
      host.appendChild(h('div', { doc, id: APPEARANCE_BG_SCRIM_ID, className: APPEARANCE_BG_SCRIM_ID, 'aria-hidden': true }));
    }
    if (doc.body.firstChild !== host) {
      if (typeof doc.body.prepend === 'function') doc.body.prepend(host);
      else doc.body.insertBefore(host, doc.body.firstChild);
    }
    return img;
  }

  function disableBg() {
    const doc = getDoc();
    if (doc?.documentElement) {
      setAttr(doc.documentElement, 'data-agy-wallpaper', null);
      setAttr(doc.documentElement, 'data-agy-wp-tone', null);
    }
    const img = doc?.getElementById?.(APPEARANCE_BG_IMG_ID);
    if (img?.hasAttribute?.('src')) img.removeAttribute('src');
  }

  function mountUrl(wp, url) {
    if (disposed || activeWp !== wp) return;
    const doc = getDoc();
    if (!url || !doc?.documentElement) return disableBg();
    const img = ensureBg();
    if (!img) return;
    if (img.getAttribute('src') !== url) img.setAttribute('src', url);
    setAttr(doc.documentElement, 'data-agy-wallpaper', 'on');
    setAttr(doc.documentElement, 'data-agy-wp-tone', resolveTone(wp));
  }

  function apply(prefsInput) {
    if (disposed) return;
    const p = prefsInput || readPrefs();
    applyAppearanceRootTokens(getDoc(), p);
    const wp = typeof p.appearanceWallpaper === 'string' ? p.appearanceWallpaper : 'none';
    if (wp !== activeWp) {
      activeWp = wp;
      missing.delete(wp);
      inFlightWp = '';
    }
    if (!wp || wp === 'none') {
      loadSeq += 1;
      inFlightWp = '';
      return disableBg();
    }
    const cached = cache.get(wp);
    if (cached) return mountUrl(wp, cached);
    if (missing.has(wp) || !canRpc()) return disableBg();
    if (inFlightWp === wp) return;
    const seq = ++loadSeq;
    inFlightWp = wp;
    rpc.studio.appearance.get({ id: wp }).then((res) => {
      if (seq === loadSeq) inFlightWp = '';
      if (disposed || seq !== loadSeq || activeWp !== wp) return;
      if (typeof res?.hasCustom === 'boolean') state.hasCustom = res.hasCustom;
      recordTone(wp, res?.mode);
      recordPresetTones(res?.presets);
      if (res?.ok && res.dataUrl) {
        setThumb(wp, res.dataUrl);
        mountUrl(wp, res.dataUrl);
      } else {
        if (res && (res.ok || res.found === false || res.error === 'wallpaper_not_found' || res.error === 'invalid_wallpaper_id')) {
          missing.add(wp);
        }
        disableBg();
      }
    }).catch(() => { if (seq === loadSeq) inFlightWp = ''; });
  }

  async function loadAllPresets({ force = false } = {}) {
    if ((!force && state.loaded) || !canRpc()) return state;
    if (presetPromise && !force) return presetPromise;
    state.loading = true;
    presetPromise = rpc.studio.appearance.get({ includeAllPresets: true }).then((res) => {
      state.loading = false;
      presetPromise = null;
      if (disposed || !res?.ok) return state;
      state.hasCustom = Boolean(res.hasCustom);
      setThumb('custom', res.customDataUrl || '');
      if (!res.hasCustom && !res.customDataUrl) missing.add('custom');
      for (const item of res.presets || []) {
        recordTone(item?.id, item?.mode);
        if (item?.id && item.dataUrl) setThumb(item.id, item.dataUrl);
      }
      state.loaded = true;
      if (activeWp !== 'none' && cache.has(activeWp)) mountUrl(activeWp, cache.get(activeWp));
      return state;
    }).catch(() => {
      state.loading = false;
      presetPromise = null;
      return state;
    });
    return presetPromise;
  }

  async function uploadCustom(dataUrl, fileName = '') {
    if (!canRpc()) return fail('bridge_unavailable');
    const res = await rpc.studio.appearance.upload({ dataUrl, fileName });
    if (!res?.ok) return res || fail('upload_failed');
    const localUrl = typeof res.dataUrl === 'string' && res.dataUrl ? res.dataUrl : String(dataUrl || '');
    setThumb('custom', localUrl);
    state.hasCustom = true;
    studioPrefs?.patch?.({ appearanceWallpaper: 'custom' }, { immediate: true });
    apply(readPrefs());
    return { ...res, dataUrl: localUrl };
  }

  async function clearCustom() {
    if (!canRpc()) return fail('bridge_unavailable');
    const res = await rpc.studio.appearance.clear({});
    if (!res?.ok) return res || fail('clear_failed');
    setThumb('custom', '');
    missing.delete('custom');
    state.hasCustom = false;
    if (readPrefs().appearanceWallpaper === 'custom') studioPrefs.patch({ appearanceWallpaper: 'none' }, { immediate: true });
    apply(readPrefs());
    return res;
  }

  function resetAppearance() {
    studioPrefs?.patch?.({ ...APPEARANCE_RESET_PATCH }, { immediate: true });
    apply(studioPrefs?.get?.() || APPEARANCE_RESET_PATCH);
  }

  const write = () => { if (!disposed) apply(readPrefs()); };
  const offSub = studioPrefs?.subscribe?.((next) => { if (!disposed) apply(next); });
  apply(readPrefs());

  return {
    topics: ['prefs', 'route', 'all'],
    apply,
    write,
    sync: write,
    previewRange: (key, val) => setAppearanceRangeVar(getDoc()?.documentElement, key, val),
    loadAllPresets,
    uploadCustom,
    clearCustom,
    resetAppearance,
    getCacheState: () => ({ ...state, thumbs: { ...state.thumbs } }),
    getCachedDataUrl: (id) => cache.get(id) || '',
    dispose() {
      if (disposed) return;
      disposed = true;
      loadSeq += 1;
      inFlightWp = '';
      offSub?.();
      const doc = getDoc();
      doc?.getElementById?.(APPEARANCE_BG_ID)?.remove?.();
      const root = doc?.documentElement;
      if (root) {
        for (const a of ['data-agy-wallpaper', 'data-agy-wp-tone', 'data-agy-radius', 'data-agy-accent']) setAttr(root, a, null);
        for (const s of Object.values(RANGE_SPECS)) setStyle(root, `--agy-wp-${s[0]}`, '');
      }
      cache.clear();
      tones.clear();
      missing.clear();
    },
  };
}
