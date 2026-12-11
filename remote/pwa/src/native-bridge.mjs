/**
 * AGY Studio Remote PWA — Native Android Shell Bridge (`window.__agyNative`).
 * No-ops gracefully when running in normal web / PWA browsers.
 */
export function getNativeBridge() {
  try {
    if (typeof window !== 'undefined' && window.__agyNative && typeof window.__agyNative.isNative === 'function') {
      return window.__agyNative;
    }
  } catch {}
  return null;
}

function callNative(method, invoke, fallback = false) {
  const b = getNativeBridge();
  if (!b || typeof b[method] !== 'function') return fallback;
  try {
    return invoke(b);
  } catch {
    return fallback;
  }
}

export const isNativeAndroidApp = () => callNative('isNative', (b) => Boolean(b.isNative()));

export const sendNativeNotification = ({ title = '', body = '', tag = '', category = 'completed', cascadeId = '' } = {}) =>
  callNative('notify', (b) => {
    b.notify(String(title || ''), String(body || ''), String(tag || ''), String(category || ''), String(cascadeId || ''));
    return true;
  });

export const vibrateNative = (pattern) =>
  callNative('vibrate', (b) => {
    const arr = Array.isArray(pattern) ? pattern : [Number(pattern) || 35];
    b.vibrate(JSON.stringify(arr));
    return true;
  });

export const requestNativeNotificationPermission = () =>
  callNative('requestNotificationPermission', (b) => (b.requestNotificationPermission(), true));

export const openNativeSettingsDialog = () =>
  callNative('openNativeSettings', (b) => (b.openNativeSettings(), true));

export const syncNativeAppTheme = (mode, palette) =>
  callNative('setAppTheme', (b) => {
    b.setAppTheme(mode === 'auto' ? 'system' : String(mode || 'system'), String(palette || 'default'));
    return true;
  });

export const getNativeAppVersion = () =>
  callNative('getAppVersion', (b) => String(b.getAppVersion() || '').trim(), '');

export const isNativeKeepAliveEnabled = () =>
  callNative('isKeepAliveEnabled', (b) => Boolean(b.isKeepAliveEnabled()));

let lastKeepAliveBridgeRef = null;
let lastKeepAliveStatusText = '';
let lastKeepAliveStateJson = '';

export function setNativeKeepAliveEnabled(enabled) {
  lastKeepAliveStatusText = '';
  lastKeepAliveStateJson = '';
  return callNative('setKeepAliveEnabled', (b) => Boolean(b.setKeepAliveEnabled(Boolean(enabled))));
}

export function updateNativeKeepAliveStatus(text) {
  const b = getNativeBridge();
  const clean = String(text || '').trim().slice(0, 120);
  if (!clean || !b || typeof b.updateKeepAliveStatus !== 'function' || !isNativeKeepAliveEnabled()) return false;
  if (b === lastKeepAliveBridgeRef && clean === lastKeepAliveStatusText) return false;
  lastKeepAliveBridgeRef = b;
  lastKeepAliveStatusText = clean;
  try {
    b.updateKeepAliveStatus(clean);
    return true;
  } catch {
    return false;
  }
}

export function updateNativeKeepAliveState(payload) {
  const b = getNativeBridge();
  if (!b || !payload || typeof payload !== 'object' || !isNativeKeepAliveEnabled()) return false;
  const json = JSON.stringify(payload);
  if (b === lastKeepAliveBridgeRef && json === lastKeepAliveStateJson) return false;
  lastKeepAliveBridgeRef = b;
  lastKeepAliveStateJson = json;
  try {
    if (typeof b.updateKeepAliveState === 'function') {
      b.updateKeepAliveState(json);
      return true;
    }
    if (typeof b.updateKeepAliveStatus === 'function' && payload.statusText) {
      lastKeepAliveStatusText = String(payload.statusText).trim().slice(0, 120);
      b.updateKeepAliveStatus(lastKeepAliveStatusText);
      return true;
    }
  } catch {}
  return false;
}

export const checkNativeAppUpdate = (silent = false) =>
  callNative('checkForUpdate', (b) => (b.checkForUpdate(Boolean(silent)), true));

export function downloadNativeFile(url, fileName = '', mimeType = 'application/octet-stream') {
  const cleanUrl = String(url || '').trim();
  if (!cleanUrl) return false;
  return callNative('downloadFile', (b) =>
    Boolean(b.downloadFile(cleanUrl, String(fileName || ''), String(mimeType || 'application/octet-stream')))
  );
}

export const getNativeWatcherPublicKeyJwk = () =>
  callNative(
    'getWatcherPublicKeyJwk',
    (b) => {
      const raw = String(b.getWatcherPublicKeyJwk() || '').trim();
      if (!raw) return null;
      const jwk = JSON.parse(raw);
      return jwk && jwk.kty === 'EC' && jwk.crv === 'P-256' && jwk.x && jwk.y ? jwk : null;
    },
    null
  );

export const syncNativeWatcherConfig = (cfg = {}) =>
  callNative('syncWatcherConfig', (b) => (b.syncWatcherConfig(JSON.stringify(cfg)), true));

export function markNativeConversationRead(cid) {
  const id = String(cid || '').trim();
  if (!id) return false;
  return callNative('markConversationRead', (b) => (b.markConversationRead(id), true));
}

let boundWatcherDeviceId = '';
export async function syncNativeWatcherBinding({ wsClient, identity, alertsEnabled = true, alertIncludeProject = true } = {}) {
  if (!isNativeAndroidApp() || !identity?.deviceId) return false;
  const baseCfg = {
    deviceId: String(identity.deviceId),
    alertsEnabled: Boolean(alertsEnabled),
    alertIncludeProject: Boolean(alertIncludeProject),
  };
  syncNativeWatcherConfig(baseCfg);
  if (!wsClient || typeof wsClient.bindNativeWatcher !== 'function') return false;
  if (boundWatcherDeviceId === identity.deviceId) return true;
  const jwk = getNativeWatcherPublicKeyJwk();
  if (!jwk) return false;
  try {
    await wsClient.bindNativeWatcher(jwk);
    boundWatcherDeviceId = identity.deviceId;
    syncNativeWatcherConfig({ ...baseCfg, bound: true });
    return true;
  } catch {
    return false;
  }
}

export function applyNativeInsets(insets) {
  if (typeof document === 'undefined' || !insets || typeof insets !== 'object') return;
  const root = document.documentElement;
  for (const side of ['top', 'bottom', 'left', 'right']) {
    root.style.setProperty(`--rc-inset-${side}`, `${Math.max(0, Math.round(Number(insets[side]) || 0))}px`);
  }
  root.setAttribute('data-native-android', '1');
}

export function bindNativeAndroidBridge({
  state,
  canSteer,
  createIdempotencyKey,
  uuidRe,
  selectConversation,
  onFocusTarget,
  syncComposerControls,
  setActionNotice,
  isConvoActionOpen,
  onCloseOverlays,
  onCloseModal,
  onNavigateToList,
  onNativeResume,
  onNativeNetworkChange,
  onNativeKeepAliveChanged,
  onNativeThemeChanged,
} = {}) {
  if (typeof window === 'undefined') return () => {};
  const native = getNativeBridge();
  if (native && typeof document !== 'undefined') {
    document.documentElement.setAttribute('data-native-android', '1');
  }
  const safeCall = (fn) => (...args) => {
    try {
      fn?.(...args);
      return true;
    } catch {
      return false;
    }
  };

  const bindings = {
    __agyApplyNativeInsets: (insets) => applyNativeInsets(insets),
    __agyNativeKeepAliveChanged: (enabled) => {
      lastKeepAliveStatusText = '';
      lastKeepAliveStateJson = '';
      return safeCall(onNativeKeepAliveChanged)(Boolean(enabled));
    },
    __agyNativeThemeSync: safeCall(onNativeThemeChanged),
    __agyNativeResume: safeCall(onNativeResume),
    __agyNativeNetworkChange: (info) =>
      safeCall(onNativeNetworkChange)(info && typeof info === 'object' ? info : { online: true }),
    __agyNativeBack: () => {
      if (!state) return false;
      if (state.modelPopoverOpen || state.contextPopoverOpen || state.moreMenuOpen || state.inboxOpen) {
        onCloseOverlays?.();
        return true;
      }
      const projectModalEl = typeof document !== 'undefined' ? document.getElementById('project-modal') : null;
      if (projectModalEl) {
        if (projectModalEl.dataset?.busy === '1') return true;
        if (typeof onCloseModal === 'function') onCloseModal();
        else projectModalEl.remove();
        return true;
      }
      if (typeof isConvoActionOpen === 'function' && isConvoActionOpen()) {
        onCloseModal?.();
        return true;
      }
      if (state.viewer?.open || state.newChatOpen) {
        if (state.newChatOpen && state.newChatBusy) return true;
        onCloseModal?.();
        return true;
      }
      if (state.mobileView === 'detail') {
        onNavigateToList?.();
        return true;
      }
      return false;
    },
    __agyFocusConversation: (cid) => {
      const id = String(cid || '').trim();
      if (!id) return false;
      if (id === '__first__' || id === '__first_running__' || id === '__first_unread__') {
        if (typeof onFocusTarget !== 'function') return false;
        onFocusTarget(id);
        return true;
      }
      if (uuidRe && !uuidRe.test(id)) return false;
      selectConversation?.(id);
      return true;
    },
    __agyReceiveSharedMedia: (items) => {
      if (!state || !Array.isArray(items) || items.length === 0) return 0;
      if (typeof canSteer === 'function' && !canSteer()) {
        setActionNotice?.('当前为只读模式，无法附带分享图片');
        return 0;
      }
      const existing = Array.isArray(state.draftMedia) ? state.draftMedia : [];
      const remain = Math.max(0, 4 - existing.length);
      if (remain <= 0) {
        setActionNotice?.('单次最多附带 4 张图片');
        return 0;
      }
      const added = [];
      for (const raw of items.slice(0, remain)) {
        const dataUrl = String(raw?.dataUrl || '');
        const m = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/i.exec(dataUrl);
        if (!m) continue;
        const mimeType = m[1].toLowerCase();
        const base64Data = m[2];
        const approxBytes = Math.floor((base64Data.length * 3) / 4);
        added.push({
          id: `share_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          name: String(raw?.name || 'shared-image.jpg').slice(0, 80),
          mimeType,
          dataUrl,
          previewUrl: dataUrl,
          dataBase64: base64Data,
          base64Data,
          size: approxBytes,
          sizeBytes: approxBytes,
        });
      }
      if (added.length > 0) {
        state.draftMedia = existing.concat(added);
        if (typeof createIdempotencyKey === 'function') state.draftIdempotencyKey = createIdempotencyKey();
        state.actionError = '';
        setActionNotice?.(`已接收 ${added.length} 张系统分享图片`);
        syncComposerControls?.();
      }
      return added.length;
    },
  };

  Object.assign(window, bindings);
  try {
    if (native && typeof native.onWebReady === 'function') native.onWebReady();
  } catch {}

  return () => {
    for (const k of Object.keys(bindings)) delete window[k];
  };
}
