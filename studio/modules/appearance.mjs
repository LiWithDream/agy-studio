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

export function applyAppearanceRootTokens(doc, prefs) {
  const root = doc?.documentElement;
  if (!root) return;
  setAttr(root, 'data-agy-radius', prefs?.appearanceRadiusScale || 'default');
  setAttr(root, 'data-agy-accent', prefs?.appearanceAccent || 'default');
  setStyle(root, '--agy-wp-opacity', (clampInt(prefs?.appearanceWallpaperOpacity, 0, 100, 35) / 100).toFixed(2));
  setStyle(root, '--agy-wp-blur', `${clampInt(prefs?.appearanceWallpaperBlur, 0, 32, 8)}px`);
  setStyle(root, '--agy-wp-dim', (clampInt(prefs?.appearanceWallpaperDim, 0, 85, 35) / 100).toFixed(2));
}

export function createAppearanceRuntime({ studioPrefs, rpc = desktopRpc, doc: docArg } = {}) {
  let disposed = false;
  let loadSeq = 0;
  let presetPromise = null;
  let activeWp = 'none';
  const cache = new Map();
  const state = { thumbs: {}, hasCustom: false, loaded: false, loading: false };
  const getDoc = () => docArg || (typeof document === 'object' ? document : null);

  function ensureBg() {
    const doc = getDoc();
    if (!doc?.body) return null;
    let host = doc.getElementById(APPEARANCE_BG_ID);
    if (!host) {
      host = h('div', { doc, id: APPEARANCE_BG_ID, 'data-ag-i18n-ignore': '1', 'aria-hidden': 'true' });
    }
    markOwn(host);
    let img = host.querySelector?.(`#${APPEARANCE_BG_IMG_ID}`);
    if (!img) {
      img = h('img', { doc, id: APPEARANCE_BG_IMG_ID, className: 'agy-appearance-bg-img', alt: '', 'aria-hidden': 'true', decoding: 'async' });
      host.insertBefore(img, host.firstChild);
    }
    let scrim = host.querySelector?.(`#${APPEARANCE_BG_SCRIM_ID}`);
    if (!scrim) {
      scrim = h('div', { doc, id: APPEARANCE_BG_SCRIM_ID, className: 'agy-appearance-bg-scrim', 'aria-hidden': 'true' });
      host.appendChild(scrim);
    }
    if (doc.body.firstChild !== host) doc.body.insertBefore(host, doc.body.firstChild);
    return { host, img, scrim };
  }

  function disableBg() {
    const doc = getDoc();
    if (doc?.documentElement) setAttr(doc.documentElement, 'data-agy-wallpaper', null);
    const img = doc?.getElementById?.(APPEARANCE_BG_ID)?.querySelector?.(`#${APPEARANCE_BG_IMG_ID}`);
    if (img?.hasAttribute?.('src')) img.removeAttribute('src');
  }

  function mountUrl(wp, url) {
    if (disposed || activeWp !== wp) return;
    const doc = getDoc();
    if (!url || !doc?.documentElement) return disableBg();
    const nodes = ensureBg();
    if (!nodes) return;
    if (nodes.img.getAttribute('src') !== url) nodes.img.setAttribute('src', url);
    setAttr(doc.documentElement, 'data-agy-wallpaper', 'on');
  }

  function apply(prefsInput) {
    if (disposed) return;
    const p = prefsInput || studioPrefs?.get?.() || {};
    applyAppearanceRootTokens(getDoc(), p);
    const wp = typeof p.appearanceWallpaper === 'string' ? p.appearanceWallpaper : 'none';
    activeWp = wp;
    if (!wp || wp === 'none') {
      loadSeq += 1;
      return disableBg();
    }
    const cached = cache.get(wp);
    if (cached) return mountUrl(wp, cached);
    if (!rpc?.isAvailable?.()) return disableBg();
    const seq = ++loadSeq;
    rpc.studio.appearance.get({ id: wp }).then((res) => {
      if (disposed || seq !== loadSeq || activeWp !== wp) return;
      if (typeof res?.hasCustom === 'boolean') state.hasCustom = res.hasCustom;
      if (res?.ok && res.dataUrl) {
        cache.set(wp, res.dataUrl);
        state.thumbs[wp] = res.dataUrl;
        mountUrl(wp, res.dataUrl);
      } else {
        disableBg();
      }
    }).catch(() => {});
  }

  function previewRange(key, val) {
    const root = getDoc()?.documentElement;
    if (!root) return;
    if (key === 'appearanceWallpaperOpacity') setStyle(root, '--agy-wp-opacity', (clampInt(val, 0, 100, 35) / 100).toFixed(2));
    else if (key === 'appearanceWallpaperBlur') setStyle(root, '--agy-wp-blur', `${clampInt(val, 0, 32, 8)}px`);
    else if (key === 'appearanceWallpaperDim') setStyle(root, '--agy-wp-dim', (clampInt(val, 0, 85, 35) / 100).toFixed(2));
  }

  async function loadAllPresets({ force = false } = {}) {
    if (disposed || (!force && state.loaded) || !rpc?.isAvailable?.()) return state;
    if (presetPromise && !force) return presetPromise;
    state.loading = true;
    presetPromise = rpc.studio.appearance.get({ includeAllPresets: true }).then((res) => {
      state.loading = false;
      presetPromise = null;
      if (disposed || !res?.ok) return state;
      state.hasCustom = Boolean(res.hasCustom);
      if (res.customDataUrl) {
        cache.set('custom', res.customDataUrl);
        state.thumbs.custom = res.customDataUrl;
      } else {
        cache.delete('custom');
        delete state.thumbs.custom;
      }
      for (const item of res.presets || []) {
        if (item?.id && item.dataUrl) {
          cache.set(item.id, item.dataUrl);
          state.thumbs[item.id] = item.dataUrl;
        }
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
    if (disposed || !rpc?.isAvailable?.()) return { ok: false, error: 'bridge_unavailable' };
    const res = await rpc.studio.appearance.upload({ dataUrl, fileName });
    if (res?.ok && res.dataUrl) {
      cache.set('custom', res.dataUrl);
      state.thumbs.custom = res.dataUrl;
      state.hasCustom = true;
      studioPrefs?.patch?.({ appearanceWallpaper: 'custom' }, { immediate: true });
      apply(studioPrefs?.get?.() || { appearanceWallpaper: 'custom' });
    }
    return res || { ok: false, error: 'upload_failed' };
  }

  async function clearCustom() {
    if (disposed || !rpc?.isAvailable?.()) return { ok: false, error: 'bridge_unavailable' };
    const res = await rpc.studio.appearance.clear({});
    if (res?.ok) {
      cache.delete('custom');
      delete state.thumbs.custom;
      state.hasCustom = false;
      if (studioPrefs?.get?.()?.appearanceWallpaper === 'custom') {
        studioPrefs.patch({ appearanceWallpaper: 'none' }, { immediate: true });
      }
      apply(studioPrefs?.get?.() || { appearanceWallpaper: 'none' });
    }
    return res || { ok: false, error: 'clear_failed' };
  }

  function resetAppearance() {
    studioPrefs?.patch?.({ ...APPEARANCE_RESET_PATCH }, { immediate: true });
    apply(studioPrefs?.get?.() || APPEARANCE_RESET_PATCH);
  }

  const write = () => { if (!disposed) apply(studioPrefs?.get?.()); };
  const offSub = studioPrefs?.subscribe?.((next) => { if (!disposed) apply(next); });
  apply(studioPrefs?.get?.());

  return {
    topics: ['prefs', 'route', 'all'],
    apply,
    write,
    sync: write,
    previewRange,
    loadAllPresets,
    uploadCustom,
    clearCustom,
    resetAppearance,
    getCacheState: () => ({ thumbs: { ...state.thumbs }, hasCustom: state.hasCustom, loaded: state.loaded, loading: state.loading }),
    getCachedDataUrl: (id) => cache.get(id) || '',
    dispose() {
      if (disposed) return;
      disposed = true;
      loadSeq += 1;
      offSub?.();
      const doc = getDoc();
      doc?.getElementById?.(APPEARANCE_BG_ID)?.remove?.();
      const root = doc?.documentElement;
      if (root) {
        for (const a of ['data-agy-wallpaper', 'data-agy-radius', 'data-agy-accent']) setAttr(root, a, null);
        for (const v of ['--agy-wp-opacity', '--agy-wp-blur', '--agy-wp-dim']) setStyle(root, v, '');
      }
      cache.clear();
    },
  };
}
