/**
 * Constrained MV3 capability adapter service worker.
 * Pure browser JS (zero Node imports). Enforces strict command allowlist,
 * local-only installationId persistence, and instant user revocation.
 */
export const NATIVE_HOST_NAME = 'dev.agystudio.browser_host';
export const DEV_EXTENSION_ID = 'kbeklfpgnhijdddadmbhadehbeipimlg';
export const AUTOMATION_PROTOCOL_VERSION = 'automation/1';
export const STORAGE_KEY_INSTALLATION_ID = 'agy_browser_installation_id';
export const STORAGE_KEY_PROFILE_ALIAS = 'agy_browser_profile_alias';
export const KEEPALIVE_ALARM_NAME = 'agy_browser_keepalive';
export const KEEPALIVE_PERIOD_MINUTES = 0.5;
export const KEEPALIVE_PING_MS = 20_000;

export const EXTENSION_CAPABILITIES = Object.freeze({
  semanticSnapshot: true,
  fullAX: true,
  trustedInput: true,
  backgroundInput: true,
  backgroundCapture: true,
  fileAssignment: true,
  console: true,
  network: true,
  foregroundRequired: false,
});

export const ALLOWED_CDP_METHODS = Object.freeze(new Set([
  'Page.navigate',
  'Page.captureScreenshot',
  'Page.getLayoutMetrics',
  'DOM.getDocument',
  'DOM.describeNode',
  'DOM.getBoxModel',
  'DOM.setFileInputFiles',
  'Accessibility.getFullAXTree',
  'Input.dispatchMouseEvent',
  'Input.dispatchKeyEvent',
  'Input.insertText',
  'Console.enable',
  'Console.disable',
  'Network.enable',
  'Network.disable',
]));

export const EXPLICITLY_BLOCKED_CDP_METHODS = Object.freeze(new Set([
  'Runtime.evaluate',
  'Runtime.callFunctionOn',
  'Network.getCookies',
  'Network.getAllCookies',
  'Storage.getCookies',
  'Network.getResponseBody',
  'Browser.close',
  'Browser.getVersion',
  'Target.createBrowserContext',
]));

export const ALLOWED_TAB_OPERATIONS = Object.freeze(new Set([
  'tab.query',
  'tab.create',
  'tab.close',
]));

const BACKOFF_MS = Object.freeze([500, 1000, 2000, 4000, 8000, 15000]);

export function isAllowedCdpMethod(method) {
  return typeof method === 'string' && ALLOWED_CDP_METHODS.has(method);
}

function defaultRandomId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `inst-${globalThis.crypto.randomUUID()}`;
  }
  const bytes = new Uint8Array(12);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return `inst-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

export function createExtensionController({
  chromeApi = globalThis.chrome,
  randomId = defaultRandomId,
  setTimeoutFn = (fn, ms) => setTimeout(fn, ms),
  clearTimeoutFn = (id) => clearTimeout(id),
  setIntervalFn = (fn, ms) => setInterval(fn, ms),
  clearIntervalFn = (id) => clearInterval(id),
} = {}) {
  let port = null;
  let connecting = false;
  let listenersBound = false;
  let installationId = '';
  let alias = '';
  let connectionStatus = 'disconnected';
  let brokerEpoch = '';
  let reconnectAttempt = 0;
  let reconnectTimer = null;
  let keepAliveTimer = null;
  let disposed = false;

  const attachedTabs = new Set();
  const brokerDetachingTabs = new Set();
  const ownedTabs = new Set();
  const taskTabGroups = new Map();
  const cancelledRequests = new Set();
  const activeRequests = new Map();
  const repliedRequests = new Set();
  const MAX_REPLIED_TRACKED = 512;

  function markCancelled(requestId) {
    if (!requestId) return;
    cancelledRequests.add(requestId);
    if (cancelledRequests.size > MAX_REPLIED_TRACKED) {
      const oldest = cancelledRequests.values().next().value;
      if (oldest !== undefined) cancelledRequests.delete(oldest);
    }
  }

  function markReplied(requestId) {
    if (!requestId) return;
    repliedRequests.add(requestId);
    if (repliedRequests.size > MAX_REPLIED_TRACKED) {
      const oldest = repliedRequests.values().next().value;
      if (oldest !== undefined) repliedRequests.delete(oldest);
    }
  }

  const clearReconnect = () => {
    if (reconnectTimer !== null) {
      clearTimeoutFn(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const stopKeepAlivePing = () => {
    if (keepAliveTimer !== null) {
      clearIntervalFn(keepAliveTimer);
      keepAliveTimer = null;
    }
  };

  const startKeepAlivePing = () => {
    stopKeepAlivePing();
    if (disposed || !port) return;
    // Periodic native ping resets MV3 idle timers and keeps the host port active.
    keepAliveTimer = setIntervalFn(() => {
      if (disposed || !port) {
        stopKeepAlivePing();
        return;
      }
      postNative({
        type: 'ping',
        version: AUTOMATION_PROTOCOL_VERSION,
        ts: Date.now(),
      });
    }, KEEPALIVE_PING_MS);
  };

  async function ensureKeepAliveAlarm() {
    if (disposed || !chromeApi?.alarms?.create) return;
    try {
      const existing = chromeApi.alarms.get
        ? await chromeApi.alarms.get(KEEPALIVE_ALARM_NAME)
        : null;
      if (!existing && !disposed) {
        await chromeApi.alarms.create(KEEPALIVE_ALARM_NAME, {
          periodInMinutes: KEEPALIVE_PERIOD_MINUTES,
        });
      }
    } catch {
      // Ignore transient alarms API failures; native ping and startup events still apply.
    }
  }

  async function ensureInstallationState() {
    if (!chromeApi?.storage?.local) {
      if (!installationId) installationId = randomId();
      return { installationId, alias };
    }
    const stored = await chromeApi.storage.local.get([
      STORAGE_KEY_INSTALLATION_ID,
      STORAGE_KEY_PROFILE_ALIAS,
    ]);
    installationId = typeof stored?.[STORAGE_KEY_INSTALLATION_ID] === 'string' && stored[STORAGE_KEY_INSTALLATION_ID]
      ? stored[STORAGE_KEY_INSTALLATION_ID]
      : randomId();
    alias = typeof stored?.[STORAGE_KEY_PROFILE_ALIAS] === 'string'
      ? stored[STORAGE_KEY_PROFILE_ALIAS]
      : '';
    if (!stored?.[STORAGE_KEY_INSTALLATION_ID]) {
      await chromeApi.storage.local.set({ [STORAGE_KEY_INSTALLATION_ID]: installationId });
    }
    return { installationId, alias };
  }

  async function getTabsSummary() {
    if (!chromeApi?.tabs?.query) return [];
    try {
      const tabs = await chromeApi.tabs.query({});
      return (Array.isArray(tabs) ? tabs : [])
        .filter((t) => ownedTabs.has(t?.id) || attachedTabs.has(t?.id))
        .slice(0, 50)
        .map((t) => ({
          tabId: t.id,
          title: String(t.title || '').slice(0, 120),
          url: String(t.url || '').slice(0, 256),
          active: Boolean(t.active),
          owned: ownedTabs.has(t.id),
        }));
    } catch {
      return [];
    }
  }

  function postNative(envelope) {
    if (!port) return false;
    try {
      port.postMessage(envelope);
      return true;
    } catch {
      return false;
    }
  }

  async function sendHello() {
    await ensureInstallationState();
    const tabs = await getTabsSummary();
    return postNative({
      type: 'hello',
      version: AUTOMATION_PROTOCOL_VERSION,
      installationId,
      extensionId: chromeApi?.runtime?.id || DEV_EXTENSION_ID,
      alias,
      capabilities: EXTENSION_CAPABILITIES,
      tabs,
    });
  }

  async function detachTab(tabId, { brokerInitiated = true } = {}) {
    if (!attachedTabs.has(tabId)) return;
    if (brokerInitiated) brokerDetachingTabs.add(tabId);
    attachedTabs.delete(tabId);
    try {
      if (chromeApi?.debugger?.detach) {
        await chromeApi.debugger.detach({ tabId });
      }
    } catch {
      // Tab may already be closed or detached.
    } finally {
      brokerDetachingTabs.delete(tabId);
    }
  }

  async function assignTabToAgyGroup(tab, { active = false } = {}) {
    if (!Number.isInteger(tab?.id) || typeof chromeApi?.tabs?.group !== 'function') return null;
    try {
      const winId = Number.isInteger(tab?.windowId) ? tab.windowId : 'default';
      const existingGroupId = taskTabGroups.get(winId);
      let groupId;
      if (Number.isInteger(existingGroupId)) {
        try {
          groupId = await chromeApi.tabs.group({ groupId: existingGroupId, tabIds: [tab.id] });
        } catch {
          taskTabGroups.delete(winId);
          groupId = await chromeApi.tabs.group({ tabIds: [tab.id] });
        }
      } else {
        groupId = await chromeApi.tabs.group({ tabIds: [tab.id] });
      }
      if (!Number.isInteger(groupId)) return null;
      taskTabGroups.set(winId, groupId);
      if (typeof chromeApi?.tabGroups?.update === 'function') {
        try {
          await chromeApi.tabGroups.update(groupId, { title: 'AGY', color: 'blue', collapsed: !active });
        } catch {
          // Ignore non-fatal tabGroups styling failures.
        }
      }
      return groupId;
    } catch {
      return null;
    }
  }

  async function detachAllTabs({ brokerInitiated = true } = {}) {
    const ids = [...attachedTabs];
    for (const tabId of ids) {
      await detachTab(tabId, { brokerInitiated });
    }
    taskTabGroups.clear();
  }

  async function ensureAttached(tabId) {
    if (attachedTabs.has(tabId)) return;
    if (!chromeApi?.debugger?.attach) {
      throw Object.assign(new Error('chrome.debugger API unavailable'), { code: 'capability_unavailable' });
    }
    await chromeApi.debugger.attach({ tabId }, '1.3');
    attachedTabs.add(tabId);
  }

  function sendResult(requestId, payload) {
    if (requestId) {
      if (repliedRequests.has(requestId)) return false;
      markReplied(requestId);
    }
    return postNative({
      type: 'result',
      version: AUTOMATION_PROTOCOL_VERSION,
      requestId,
      installationId,
      ...payload,
    });
  }

  function sendRevokedResult(requestId, reason = 'cancelled') {
    return sendResult(requestId, {
      ok: false,
      outcome: 'revoked',
      error: { code: 'revoked', message: String(reason || 'cancelled') },
    });
  }

  async function handleBrokerRequest(msg) {
    const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
    const op = String(msg.operation || '');
    const args = msg.arguments && typeof msg.arguments === 'object' ? msg.arguments : {};
    const parsedTabId = Number(args.tabId);
    const activeState = {
      tabId: Number.isInteger(parsedTabId) && parsedTabId > 0 ? parsedTabId : null,
      phase: 'init',
      cancelReason: '',
    };
    if (requestId) activeRequests.set(requestId, activeState);

    try {
      if (requestId && cancelledRequests.has(requestId)) {
        sendRevokedResult(requestId, activeState.cancelReason || 'cancelled');
        return;
      }

      if (op === 'cdp.send') {
        const method = String(args.method || '');
        if (!isAllowedCdpMethod(method)) {
          const reason = EXPLICITLY_BLOCKED_CDP_METHODS.has(method)
            ? `Blocked CDP method: ${method}`
            : `CDP method not in extension allowlist: ${method}`;
          sendResult(requestId, {
            ok: false,
            outcome: 'refused',
            error: { code: 'policy_blocked', message: reason },
          });
          return;
        }
        const tabId = parsedTabId;
        if (!Number.isInteger(tabId) || tabId <= 0) {
          sendResult(requestId, {
            ok: false,
            outcome: 'refused',
            error: { code: 'invalid_tab_id', message: 'Valid tabId is required for cdp.send' },
          });
          return;
        }
        try {
          if (requestId && cancelledRequests.has(requestId)) {
            sendRevokedResult(requestId, activeState.cancelReason || 'cancelled');
            return;
          }
          activeState.phase = 'attaching';
          await ensureAttached(tabId);
          // Re-check immediately after ensureAttached BEFORE calling chrome.debugger.sendCommand.
          if (requestId && cancelledRequests.has(requestId)) {
            await detachTab(tabId, { brokerInitiated: true });
            sendRevokedResult(requestId, activeState.cancelReason || 'cancelled');
            return;
          }
          activeState.phase = 'sending';
          const data = await chromeApi.debugger.sendCommand({ tabId }, method, args.params || {});
          if (requestId && cancelledRequests.has(requestId)) {
            if (attachedTabs.has(tabId)) await detachTab(tabId, { brokerInitiated: true });
            sendRevokedResult(requestId, activeState.cancelReason || 'cancelled');
            return;
          }
          sendResult(requestId, { ok: true, outcome: 'verified', data: data ?? {} });
        } catch (err) {
          if (requestId && cancelledRequests.has(requestId)) {
            if (attachedTabs.has(tabId)) await detachTab(tabId, { brokerInitiated: true });
            sendRevokedResult(requestId, activeState.cancelReason || 'cancelled');
            return;
          }
          sendResult(requestId, {
            ok: false,
            outcome: 'outcome_unknown',
            error: { code: err?.code || 'cdp_error', message: String(err?.message || err) },
          });
        }
        return;
      }

      if (op === 'debugger.detach') {
        const tabId = parsedTabId;
        if (Number.isInteger(tabId) && tabId > 0) await detachTab(tabId, { brokerInitiated: true });
        if (requestId && cancelledRequests.has(requestId)) {
          sendRevokedResult(requestId, activeState.cancelReason || 'cancelled');
          return;
        }
        sendResult(requestId, { ok: true, outcome: 'verified', data: { detached: true, tabId } });
        return;
      }

      if (ALLOWED_TAB_OPERATIONS.has(op)) {
        try {
          if (op === 'tab.query') {
            const tabs = await getTabsSummary();
            if (requestId && cancelledRequests.has(requestId)) {
              sendRevokedResult(requestId, activeState.cancelReason || 'cancelled');
              return;
            }
            sendResult(requestId, { ok: true, outcome: 'verified', data: { tabs } });
            return;
          }
          if (op === 'tab.create') {
            const url = typeof args.url === 'string' && args.url ? args.url : 'about:blank';
            const created = await chromeApi.tabs.create({ url, active: Boolean(args.active) });
            if (requestId && cancelledRequests.has(requestId)) {
              if (Number.isInteger(created?.id)) {
                try { await chromeApi.tabs.remove(created.id); } catch {}
              }
              sendRevokedResult(requestId, activeState.cancelReason || 'cancelled');
              return;
            }
            if (Number.isInteger(created?.id)) ownedTabs.add(created.id);
            const groupId = await assignTabToAgyGroup(created, { active: Boolean(args.active) });
            sendResult(requestId, {
              ok: true,
              outcome: 'verified',
              data: {
                tabId: created?.id,
                url: created?.url || url,
                owned: true,
                ...(Number.isInteger(groupId) ? { groupId } : {}),
              },
            });
            return;
          }
          if (op === 'tab.close') {
            const tabId = parsedTabId;
            if (!ownedTabs.has(tabId)) {
              sendResult(requestId, {
                ok: false,
                outcome: 'refused',
                error: { code: 'policy_blocked', message: 'Cannot close tab not owned by active task' },
              });
              return;
            }
            await detachTab(tabId, { brokerInitiated: true });
            if (requestId && cancelledRequests.has(requestId)) {
              sendRevokedResult(requestId, activeState.cancelReason || 'cancelled');
              return;
            }
            await chromeApi.tabs.remove(tabId);
            ownedTabs.delete(tabId);
            if (ownedTabs.size === 0) taskTabGroups.clear();
            if (requestId && cancelledRequests.has(requestId)) {
              sendRevokedResult(requestId, activeState.cancelReason || 'cancelled');
              return;
            }
            sendResult(requestId, { ok: true, outcome: 'verified', data: { closed: true, tabId } });
            return;
          }
        } catch (err) {
          if (requestId && cancelledRequests.has(requestId)) {
            sendRevokedResult(requestId, activeState.cancelReason || 'cancelled');
            return;
          }
          sendResult(requestId, {
            ok: false,
            outcome: 'outcome_unknown',
            error: { code: 'tab_error', message: String(err?.message || err) },
          });
          return;
        }
      }

      sendResult(requestId, {
        ok: false,
        outcome: 'refused',
        error: { code: 'policy_blocked', message: `Unsupported extension operation: ${op}` },
      });
    } finally {
      if (requestId) {
        activeRequests.delete(requestId);
        cancelledRequests.delete(requestId);
      }
    }
  }

  async function handleCancelMessage(msg) {
    const requestId = typeof msg.requestId === 'string' && msg.requestId ? msg.requestId : '';
    const reason = String(msg.reason || 'cancelled');
    if (requestId) {
      markCancelled(requestId);
      const active = activeRequests.get(requestId);
      if (active) {
        active.cancelReason = reason;
        // If already attached and executing a CDP command, detach to interrupt it;
        // if still mid-attach, let handleBrokerRequest unwind and ack once attach finishes.
        if (active.phase === 'sending' && active.tabId && attachedTabs.has(active.tabId)) {
          await detachTab(active.tabId, { brokerInitiated: true });
        }
        return;
      }
      if (!repliedRequests.has(requestId)) {
        const targetTab = Number(msg.tabId);
        if (Number.isInteger(targetTab) && targetTab > 0 && attachedTabs.has(targetTab)) {
          await detachTab(targetTab, { brokerInitiated: true });
        }
        sendRevokedResult(requestId, reason);
      }
      return;
    }

    for (const [reqId, active] of activeRequests.entries()) {
      cancelledRequests.add(reqId);
      active.cancelReason = reason;
    }
    await detachAllTabs({ brokerInitiated: true });
  }

  async function handleNativeMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'pong') return;
    if (msg.type === 'welcome') {
      brokerEpoch = String(msg.brokerEpoch || '');
      connectionStatus = 'connected';
      return;
    }
    if (msg.type === 'event') {
      if (msg.event === 'broker_offline') {
        connectionStatus = 'broker_offline';
        return;
      }
      if (msg.event === 'broker_online') {
        brokerEpoch = String(msg.brokerEpoch || '');
        connectionStatus = 'connected';
        await sendHello();
        return;
      }
    }
    if (msg.type === 'cancel') {
      await handleCancelMessage(msg);
      return;
    }
    if (msg.type === 'revoke') {
      await handleCancelMessage({ ...msg, requestId: '' });
      return;
    }
    if (msg.type === 'request') {
      await handleBrokerRequest(msg);
    }
  }

  function scheduleReconnect() {
    if (disposed || reconnectTimer !== null) return;
    const delay = BACKOFF_MS[Math.min(reconnectAttempt, BACKOFF_MS.length - 1)];
    reconnectAttempt += 1;
    reconnectTimer = setTimeoutFn(() => {
      reconnectTimer = null;
      connectNative();
    }, delay);
  }

  async function connectNative() {
    if (disposed || port || connecting || !chromeApi?.runtime?.connectNative) return;
    connecting = true;
    try {
      await ensureInstallationState();
      if (disposed || port) return;
      const nextPort = chromeApi.runtime.connectNative(NATIVE_HOST_NAME);
      port = nextPort;
      reconnectAttempt = 0;
      clearReconnect();
      connectionStatus = 'connected';
      startKeepAlivePing();
      nextPort.onMessage.addListener((msg) => {
        handleNativeMessage(msg);
      });
      nextPort.onDisconnect.addListener(() => {
        // Consume lastError to avoid unchecked runtime.lastError warnings in chrome://extensions.
        void chromeApi?.runtime?.lastError?.message;
        if (port === nextPort) {
          port = null;
          stopKeepAlivePing();
        }
        connectionStatus = 'disconnected';
        scheduleReconnect();
      });
      await sendHello();
    } catch {
      port = null;
      stopKeepAlivePing();
      connectionStatus = 'disconnected';
      scheduleReconnect();
    } finally {
      connecting = false;
      // Re-arm reconnect if disconnect fired and consumed the timer while sendHello() was still pending.
      if (!disposed && !port) scheduleReconnect();
    }
  }

  function handleDebuggerDetach(source, reason) {
    const tabId = source?.tabId;
    if (!Number.isInteger(tabId)) return;
    attachedTabs.delete(tabId);
    if (brokerDetachingTabs.has(tabId)) {
      brokerDetachingTabs.delete(tabId);
      return;
    }
    // User or browser detached debugger: revoke active leases immediately, never fight to reattach.
    postNative({
      type: 'event',
      version: AUTOMATION_PROTOCOL_VERSION,
      event: 'debugger_detached',
      installationId,
      tabId,
      reason: String(reason || 'canceled_by_user'),
    });
  }

  async function triggerRevoke(reason = 'user_revoke', source = 'popup') {
    await detachAllTabs({ brokerInitiated: true });
    postNative({
      type: 'revoke',
      version: AUTOMATION_PROTOCOL_VERSION,
      installationId,
      reason,
      source,
    });
    return { ok: true, installationId, reason };
  }

  async function setAlias(nextAlias) {
    alias = String(nextAlias || '').trim().slice(0, 64);
    if (chromeApi?.storage?.local) {
      await chromeApi.storage.local.set({ [STORAGE_KEY_PROFILE_ALIAS]: alias });
    }
    if (port) await sendHello();
    return { ok: true, installationId, alias };
  }

  function getStatus() {
    return {
      installationId,
      alias,
      connectionStatus,
      brokerEpoch,
      attachedTabs: [...attachedTabs],
      ownedTabs: [...ownedTabs],
    };
  }

  function bindChromeListeners() {
    if (listenersBound) return;
    listenersBound = true;
    chromeApi?.runtime?.onStartup?.addListener(() => {
      void ensureKeepAliveAlarm();
      connectNative();
    });
    chromeApi?.runtime?.onInstalled?.addListener(() => {
      void ensureKeepAliveAlarm();
      connectNative();
    });
    chromeApi?.alarms?.onAlarm?.addListener((alarm) => {
      if (alarm?.name === KEEPALIVE_ALARM_NAME && !port && !disposed) {
        connectNative();
      }
    });
    chromeApi?.debugger?.onDetach?.addListener((source, reason) => {
      handleDebuggerDetach(source, reason);
    });
    chromeApi?.commands?.onCommand?.addListener((command) => {
      if (command === 'revoke_automation') {
        triggerRevoke('user_hotkey', 'Ctrl+Shift+9');
      }
    });
    chromeApi?.runtime?.onMessage?.addListener((msg, _sender, sendResponse) => {
      if (msg?.type === 'popup.getStatus') {
        (async () => {
          await ensureInstallationState();
          if (!port && !disposed) await connectNative();
          sendResponse(getStatus());
        })();
        return true;
      }
      if (msg?.type === 'popup.setAlias') {
        setAlias(msg.alias).then((res) => sendResponse(res));
        return true;
      }
      if (msg?.type === 'popup.emergencyStop') {
        triggerRevoke('popup_stop', 'popup').then((res) => sendResponse(res));
        return true;
      }
      return false;
    });
  }

  return {
    start: async () => {
      // Register MV3 wakeup listeners synchronously before the first await.
      bindChromeListeners();
      await ensureKeepAliveAlarm();
      await ensureInstallationState();
      await connectNative();
      return getStatus();
    },
    connectNative,
    sendHello,
    handleNativeMessage,
    handleDebuggerDetach,
    triggerRevoke,
    setAlias,
    getStatus,
    dispose: () => {
      disposed = true;
      clearReconnect();
      stopKeepAlivePing();
      if (port) {
        try { port.disconnect?.(); } catch {}
        port = null;
      }
    },
  };
}

if (typeof globalThis.chrome !== 'undefined' && globalThis.chrome?.runtime?.connectNative && globalThis.chrome?.storage?.local) {
  const controller = createExtensionController({ chromeApi: globalThis.chrome });
  controller.start();
}
