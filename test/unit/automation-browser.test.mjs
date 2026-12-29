import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  BROWSER_TOOL_NAMES,
  ERROR_CODES,
  MAX_CONTROL_BYTES,
  MAX_OBSERVATION_PAGE_BYTES,
  RESULT_OUTCOMES,
  measureUtf8Bytes,
} from '../../core/shared/automation-protocol.mjs';
import {
  ALLOWED_CDP_METHODS,
  DEV_EXTENSION_ID,
  KEEPALIVE_ALARM_NAME,
  STORAGE_KEY_INSTALLATION_ID,
  createExtensionController,
  isAllowedCdpMethod,
} from '../../studio/browser-extension/background.js';
import { initPopup } from '../../studio/browser-extension/popup.js';
import {
  createBrowserHostBridge,
  createNativeMessageDecoder,
  encodeNativeMessage,
} from '../../studio/browser-host/host.mjs';
import {
  buildNativeHostManifest,
  registerNativeHost,
} from '../../studio/browser-host/register.mjs';
import { createExtensionRegistry } from '../../core/daemon/services/automation/browser/extension.mjs';
import {
  createDefaultInspectPidPort,
  createSlotManager,
  verifySlotOwnership,
} from '../../core/daemon/services/automation/browser/slots.mjs';
import {
  buildSemanticSnapshot,
  parseSemanticRef,
} from '../../core/daemon/services/automation/browser/semantic.mjs';
import {
  createDiagnosticsStore,
  sanitizeDiagnosticUrl,
  sanitizeNetworkEvent,
} from '../../core/daemon/services/automation/browser/diagnostics.mjs';
import {
  createBrowserAdapter,
  createDefaultSlotCdpClient,
} from '../../core/daemon/services/automation/browser/cdp.mjs';
import { createAutomationBroker } from '../../core/daemon/services/automation/index.mjs';
import { BROWSER_PLUGIN_FILES } from '../../core/daemon/services/automation/plugins.mjs';
import {
  MCP_TOOLS,
  validateBrowserToolArgs,
} from '../../studio/plugin/maga-browser/mcp/tools.mjs';
import { createBrowserMcpServer } from '../../studio/plugin/maga-browser/mcp/server.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeChromeApi() {
  const localStore = {};
  const syncStore = {};
  let syncTouched = false;
  const posted = [];
  const detachListeners = [];
  const commandListeners = [];
  const runtimeListeners = [];
  const startupListeners = [];
  const installedListeners = [];
  const alarmListeners = [];
  const alarmsStore = new Map();
  const sentCdp = [];
  const attached = new Set();
  let attachCalls = 0;
  let connectNativeCalls = 0;
  let nextTabId = 100;
  let portMsgListener = null;
  let portDisconnectListener = null;

  const port = {
    postMessage(msg) { posted.push(msg); },
    disconnect() { portDisconnectListener?.(); },
    onMessage: { addListener(fn) { portMsgListener = fn; } },
    onDisconnect: { addListener(fn) { portDisconnectListener = fn; } },
  };

  const api = {
    runtime: {
      id: DEV_EXTENSION_ID,
      connectNative: () => { connectNativeCalls += 1; return port; },
      onStartup: { addListener(fn) { startupListeners.push(fn); } },
      onInstalled: { addListener(fn) { installedListeners.push(fn); } },
      onMessage: { addListener(fn) { runtimeListeners.push(fn); } },
      sendMessage: async (msg) => new Promise((resolve) => {
        for (const fn of runtimeListeners) fn(msg, {}, resolve);
      }),
    },
    alarms: {
      onAlarm: { addListener(fn) { alarmListeners.push(fn); } },
      get: async (name) => alarmsStore.get(name),
      create: async (name, info) => { alarmsStore.set(name, { name, ...info }); },
    },
    storage: {
      local: {
        get: async (keys) => {
          const out = {};
          for (const k of keys) if (k in localStore) out[k] = localStore[k];
          return out;
        },
        set: async (obj) => { Object.assign(localStore, obj); },
      },
      sync: {
        get: async () => { syncTouched = true; return syncStore; },
        set: async () => { syncTouched = true; },
      },
    },
    debugger: {
      attach: async ({ tabId }) => { attachCalls += 1; attached.add(tabId); },
      detach: async ({ tabId }) => { attached.delete(tabId); },
      sendCommand: async ({ tabId }, method, params) => {
        sentCdp.push({ tabId, method, params });
        return { echoed: method };
      },
      onDetach: { addListener(fn) { detachListeners.push(fn); } },
    },
    tabs: {
      query: async () => [...attached].map((id) => ({ id, title: `Tab ${id}`, url: 'https://example.test/', active: true })),
      create: async ({ url }) => ({ id: nextTabId++, url }),
      remove: async () => {},
    },
    commands: {
      onCommand: { addListener(fn) { commandListeners.push(fn); } },
    },
  };

  return {
    api,
    localStore,
    posted,
    sentCdp,
    attached,
    getAttachCalls: () => attachCalls,
    getConnectNativeCalls: () => connectNativeCalls,
    getListenerCounts: () => ({
      startup: startupListeners.length,
      installed: installedListeners.length,
      alarm: alarmListeners.length,
      detach: detachListeners.length,
      command: commandListeners.length,
      message: runtimeListeners.length,
    }),
    alarmsStore,
    emitStartup: () => startupListeners.forEach((fn) => fn()),
    emitInstalled: () => installedListeners.forEach((fn) => fn()),
    emitAlarm: (name) => alarmListeners.forEach((fn) => fn({ name })),
    emitDisconnect: () => portDisconnectListener?.(),
    wasSyncTouched: () => syncTouched,
    emitNative: (msg) => portMsgListener?.(msg),
    emitDetach: (tabId, reason) => {
      attached.delete(tabId);
      detachListeners.forEach((fn) => fn({ tabId }, reason));
    },
    emitCommand: (cmd) => commandListeners.forEach((fn) => fn(cmd)),
  };
}

test('MV3 manifest has exact permissions, deterministic RSA key ID, and global revoke hotkey', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO, 'studio/browser-extension/manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.permissions, ['alarms', 'debugger', 'nativeMessaging', 'storage', 'tabGroups']);
  assert.equal(manifest.commands.revoke_automation.global, true);
  assert.equal(manifest.commands.revoke_automation.suggested_key.default, 'Ctrl+Shift+9');

  const der = Buffer.from(manifest.key, 'base64');
  const hex = crypto.createHash('sha256').update(der).digest('hex').slice(0, 32);
  const derivedId = [...hex].map((c) => String.fromCharCode('a'.charCodeAt(0) + parseInt(c, 16))).join('');
  assert.equal(derivedId, DEV_EXTENSION_ID);
});

test('MV3 extension enforces strict CDP allowlist, local-only installationId, and onDetach/hotkey revocation', async () => {
  const fake = createFakeChromeApi();
  const controller = createExtensionController({ chromeApi: fake.api });
  await controller.start();

  assert.equal(fake.wasSyncTouched(), false, 'installationId must never use chrome.storage.sync');
  assert.ok(fake.localStore[STORAGE_KEY_INSTALLATION_ID], 'installationId stored in chrome.storage.local');
  assert.equal(fake.posted[0].type, 'hello');
  assert.equal(fake.posted[0].capabilities.foregroundRequired, false);

  // Blocked methods must be rejected without touching chrome.debugger.sendCommand.
  for (const blocked of ['Runtime.evaluate', 'Network.getCookies', 'Storage.getCookies', 'Network.getResponseBody', 'Browser.close']) {
    assert.equal(isAllowedCdpMethod(blocked), false);
    await controller.handleNativeMessage({
      type: 'request',
      requestId: `req-${blocked}`,
      operation: 'cdp.send',
      arguments: { tabId: 42, method: blocked, params: {} },
    });
    const res = fake.posted.at(-1);
    assert.equal(res.type, 'result');
    assert.equal(res.ok, false);
    assert.equal(res.error.code, ERROR_CODES.POLICY_BLOCKED);
  }
  assert.equal(fake.sentCdp.length, 0);

  // Allowlisted method succeeds and attaches debugger.
  assert.equal(ALLOWED_CDP_METHODS.has('Page.navigate'), true);
  await controller.handleNativeMessage({
    type: 'request',
    requestId: 'req-nav',
    operation: 'cdp.send',
    arguments: { tabId: 42, method: 'Page.navigate', params: { url: 'https://example.test' } },
  });
  assert.equal(fake.posted.at(-1).ok, true);
  assert.equal(fake.attached.has(42), true);

  // Closing a non-owned tab is refused.
  await controller.handleNativeMessage({
    type: 'request',
    requestId: 'req-close-unowned',
    operation: 'tab.close',
    arguments: { tabId: 999 },
  });
  assert.equal(fake.posted.at(-1).ok, false);
  assert.equal(fake.posted.at(-1).error.code, ERROR_CODES.POLICY_BLOCKED);

  // User-initiated debugger detach immediately emits debugger_detached without reattaching.
  const attachesBeforeDetach = fake.getAttachCalls();
  fake.emitDetach(42, 'canceled_by_user');
  const detachEvent = fake.posted.at(-1);
  assert.equal(detachEvent.type, 'event');
  assert.equal(detachEvent.event, 'debugger_detached');
  assert.equal(detachEvent.tabId, 42);
  assert.equal(fake.attached.has(42), false);
  assert.equal(controller.getStatus().attachedTabs.includes(42), false);
  assert.equal(fake.getAttachCalls(), attachesBeforeDetach, 'Must not fight to reattach after user detach');

  // Global hotkey sends immediate revoke envelope.
  fake.emitCommand('revoke_automation');
  await new Promise((r) => setTimeout(r, 10));
  const revokeMsg = fake.posted.at(-1);
  assert.equal(revokeMsg.type, 'revoke');
  assert.equal(revokeMsg.reason, 'user_hotkey');

  // Popup renders via Pure-DOM (no innerHTML).
  const popupSrc = fs.readFileSync(path.join(REPO, 'studio/browser-extension/popup.js'), 'utf8');
  assert.doesNotMatch(popupSrc, /innerHTML|outerHTML|insertAdjacentHTML/);
  const nodes = {
    'status-badge': { attrs: {}, textContent: '', setAttribute(k, v) { this.attrs[k] = v; } },
    'installation-id': { textContent: '' },
    'alias-input': { value: '' },
    'save-alias': { addEventListener() {} },
    'emergency-stop': { addEventListener() {} },
    feedback: { textContent: '' },
  };
  const popup = initPopup({ doc: { getElementById: (id) => nodes[id] }, chromeApi: fake.api });
  await popup.refresh();
  assert.equal(nodes['status-badge'].attrs['data-state'], 'connected');
  assert.equal(nodes['installation-id'].textContent, fake.localStore[STORAGE_KEY_INSTALLATION_ID]);

  controller.dispose();
});

test('MV3 extension registers wakeup listeners synchronously, maintains ping/alarm keepalive, dedupes concurrent connects, and reconnects', async () => {
  const fake = createFakeChromeApi();
  let lastErrorReads = 0;
  let pingFn = null;
  let clearedIntervals = 0;
  Object.defineProperty(fake.api.runtime, 'lastError', { get: () => { lastErrorReads += 1; return { message: 'native host exited' }; } });
  const controller = createExtensionController({
    chromeApi: fake.api,
    setTimeoutFn: () => 0, clearTimeoutFn: () => {},
    setIntervalFn: (fn) => { pingFn = fn; return 1; },
    clearIntervalFn: () => { clearedIntervals += 1; pingFn = null; },
  });

  // Calling start() must bind all MV3 listeners synchronously BEFORE the first await.
  const startPromise = controller.start();
  assert.deepEqual(fake.getListenerCounts(), { startup: 1, installed: 1, alarm: 1, detach: 1, command: 1, message: 1 });
  fake.emitStartup(); fake.emitInstalled(); fake.emitAlarm(KEEPALIVE_ALARM_NAME);
  await startPromise;
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fake.getConnectNativeCalls(), 1);
  assert.equal(controller.getStatus().connectionStatus, 'connected');
  assert.ok(fake.alarmsStore.has(KEEPALIVE_ALARM_NAME));

  // Keepalive ping posts over native port and pong is ignored without error.
  const postedBeforePing = fake.posted.length;
  pingFn();
  assert.equal(fake.posted.length, postedBeforePing + 1);
  assert.equal(fake.posted.at(-1).type, 'ping');
  await controller.handleNativeMessage({ type: 'pong', ts: fake.posted.at(-1).ts });

  // Disconnect consumes lastError and clears ping; startup, alarm, and popup each reconnect.
  fake.emitDisconnect();
  assert.equal(lastErrorReads, 1);
  assert.ok(clearedIntervals >= 1);
  assert.equal(controller.getStatus().connectionStatus, 'disconnected');
  fake.emitStartup();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fake.getConnectNativeCalls(), 2);

  fake.emitDisconnect();
  assert.equal(lastErrorReads, 2);
  fake.emitAlarm(KEEPALIVE_ALARM_NAME);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fake.getConnectNativeCalls(), 3);

  fake.emitDisconnect();
  const status = await fake.api.runtime.sendMessage({ type: 'popup.getStatus' });
  assert.equal(fake.getConnectNativeCalls(), 4);
  assert.equal(status.connectionStatus, 'connected');

  controller.dispose();
  assert.equal(pingFn, null);
});

test('MV3 extension re-arms reconnect if disconnect and timer fire while sendHello() is still pending', async () => {
  const fake = createFakeChromeApi();
  let releaseTabsQuery;
  fake.api.tabs.query = () => new Promise((resolve) => { releaseTabsQuery = () => resolve([]); });
  const scheduled = [];
  const controller = createExtensionController({
    chromeApi: fake.api,
    setTimeoutFn: (fn) => { scheduled.push(fn); return scheduled.length; },
    clearTimeoutFn: () => {}, setIntervalFn: () => 0, clearIntervalFn: () => {},
  });

  const startPromise = controller.start();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fake.getConnectNativeCalls(), 1);
  assert.equal(typeof releaseTabsQuery, 'function');

  // Disconnect mid-handshake and fire the timer BEFORE sendHello() settles.
  fake.emitDisconnect();
  scheduled.shift()();
  assert.equal(fake.getConnectNativeCalls(), 1);

  // Once sendHello() finishes, finally must re-arm reconnect so the extension cannot stay stranded offline.
  releaseTabsQuery();
  await startPromise;
  assert.equal(scheduled.length, 1);
  assert.equal(controller.getStatus().connectionStatus, 'disconnected');

  fake.api.tabs.query = async () => [];
  scheduled.shift()();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fake.getConnectNativeCalls(), 2);
  assert.equal(controller.getStatus().connectionStatus, 'connected');

  controller.dispose();
});

test('Native Messaging host handles 4-byte LE framing, daemon restart continuity, and epoch reset without replaying mutations', () => {
  // Framing roundtrip across split chunks + oversize guard.
  const decoded = [];
  const errors = [];
  const decoder = createNativeMessageDecoder({
    maxBytes: 128,
    onMessage: (m) => decoded.push(m),
    onError: (e) => errors.push(e),
  });
  const frame = encodeNativeMessage({ type: 'hello', installationId: 'inst-1' }, { maxBytes: 128 });
  decoder.push(frame.subarray(0, 2));
  decoder.push(frame.subarray(2, 7));
  decoder.push(frame.subarray(7));
  assert.deepEqual(decoded, [{ type: 'hello', installationId: 'inst-1' }]);

  assert.throws(
    () => encodeNativeMessage({ blob: 'x'.repeat(200) }, { maxBytes: 128 }),
    (err) => err?.code === ERROR_CODES.PAYLOAD_TOO_LARGE
  );

  // Daemon-restart continuity test using injectable IPC client.
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const extReceived = [];
  const outDecoder = createNativeMessageDecoder({ onMessage: (m) => extReceived.push(m) });
  stdout.on('data', (chunk) => outDecoder.push(chunk));

  const daemonSent = [];
  let ipcCallbacks = null;
  let connected = false;
  const fakeIpc = {
    ensureConnected() {},
    isConnected: () => connected,
    send(env) { daemonSent.push(env); return connected; },
    close() { connected = false; },
  };

  const bridge = createBrowserHostBridge({
    stdin,
    stdout,
    createIpcClient(opts) {
      ipcCallbacks = opts;
      return fakeIpc;
    },
  });
  bridge.start();

  // Connect daemon epoch-1, extension sends ping (handled locally), hello + an in-flight mutation request.
  connected = true;
  ipcCallbacks.onWelcome({ type: 'welcome', brokerEpoch: 'epoch-1' });
  stdin.write(encodeNativeMessage({ type: 'ping', ts: 12345 }));
  assert.equal(daemonSent.length, 0, 'Keepalive ping must not be forwarded to broker IPC');
  assert.equal(extReceived.at(-1).type, 'pong');
  assert.equal(extReceived.at(-1).ts, 12345);
  stdin.write(encodeNativeMessage({ type: 'hello', installationId: 'inst-A', alias: 'Work', capabilities: {} }));
  stdin.write(encodeNativeMessage({ type: 'request', requestId: 'req-mut-1', operation: 'browser_click', arguments: {} }));
  assert.equal(bridge.getState().inFlightCount, 1);

  // Daemon restarts -> disconnect emits broker_offline and rejects in-flight request cleanly.
  connected = false;
  ipcCallbacks.onDisconnect({ brokerEpoch: 'epoch-1' });
  assert.equal(bridge.getState().inFlightCount, 0);
  const offlineRejection = extReceived.find((m) => m.type === 'result' && m.requestId === 'req-mut-1');
  assert.equal(offlineRejection?.ok, false);
  assert.equal(offlineRejection?.error?.code, 'broker_offline');
  assert.ok(extReceived.some((m) => m.type === 'event' && m.event === 'broker_offline'));

  // Daemon comes back with epoch-2 -> emits broker_online and re-announces installationId ONLY (no replayed req-mut-1).
  const sentBeforeReconnect = daemonSent.length;
  connected = true;
  ipcCallbacks.onWelcome({ type: 'welcome', brokerEpoch: 'epoch-2' });
  const postReconnectSent = daemonSent.slice(sentBeforeReconnect);
  assert.equal(postReconnectSent.length, 1);
  assert.equal(postReconnectSent[0].type, 'hello');
  assert.equal(postReconnectSent[0].installationId, 'inst-A');
  assert.equal(postReconnectSent[0].brokerEpoch, 'epoch-2');
  assert.equal(postReconnectSent.some((m) => m.requestId === 'req-mut-1'), false);
  assert.ok(extReceived.some((m) => m.type === 'event' && m.event === 'broker_online' && m.brokerEpoch === 'epoch-2'));

  bridge.close();
});

test('Native Messaging host registration generates macOS & Windows plans and writes cleanly in mkdtemp', () => {
  const tmp = makeTempDir('agy-nmh-');
  try {
    const winPlan = registerNativeHost({
      dryRun: true,
      platform: 'win32',
      homeDir: 'C:\\Users\\Alice',
      stateDir: 'C:\\Users\\Alice\\.gemini\\antigravity\\anti-claude',
      nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    });
    assert.equal(winPlan.ok, true);
    assert.match(winPlan.launcherPath, /run-host\.cmd$/);
    assert.equal(winPlan.registryPlan.key, 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\dev.agystudio.browser_host');
    assert.equal(winPlan.manifest.allowed_origins[0], `chrome-extension://${DEV_EXTENSION_ID}/`);

    const macRes = registerNativeHost({
      dryRun: false,
      platform: 'darwin',
      homeDir: tmp,
      stateDir: path.join(tmp, 'state'),
      nodePath: '/usr/local/bin/node',
    });
    assert.equal(fs.existsSync(macRes.manifestPath), true);
    assert.equal(fs.existsSync(macRes.launcherPath), true);
    const writtenManifest = JSON.parse(fs.readFileSync(macRes.manifestPath, 'utf8'));
    assert.equal(writtenManifest.path, macRes.launcherPath);
    assert.deepEqual(writtenManifest, buildNativeHostManifest({ hostPath: macRes.launcherPath }));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Multi-profile extension registry enforces installationId uniqueness, explicit default, routing tuple, and onboarding errors', async () => {
  const tmp = makeTempDir('agy-ext-reg-');
  try {
    const stateFile = path.join(tmp, 'profiles.json');
    const reg = createExtensionRegistry({ stateFile, hostInstalled: false, extensionInstalled: false, policyAllowPersonal: false });

    // Exact onboarding error progression.
    assert.equal(reg.resolveProfile().code, ERROR_CODES.POLICY_BLOCKED);
    reg.setOnboardingFlags({ policy: true });
    assert.equal(reg.resolveProfile().code, ERROR_CODES.HOST_MISSING);
    reg.setOnboardingFlags({ host: true });
    assert.equal(reg.resolveProfile().code, ERROR_CODES.EXTENSION_NOT_INSTALLED);

    const routedCalls = [];
    const transportA = { send: async (env) => { routedCalls.push(env); return { ok: true, outcome: 'verified', data: {} }; } };
    const transportB = { send: async (env) => { routedCalls.push(env); return { ok: true, outcome: 'verified', data: {} }; } };

    const regA = reg.registerConnection({ installationId: 'inst-alpha', transport: transportA, alias: 'Work' });
    assert.equal(regA.ok, true);

    // Reject duplicate live installationId until disconnected.
    const dup = reg.registerConnection({ installationId: 'inst-alpha', transport: transportB });
    assert.equal(dup.ok, false);
    assert.equal(dup.code, 'duplicate_installation_id');

    // Never silently picks most recently connected profile.
    reg.registerConnection({ installationId: 'inst-beta', transport: transportB, alias: 'Personal' });
    assert.equal(reg.resolveProfile().code, ERROR_CODES.PAIRING_REQUIRED);

    reg.pairProfile('inst-alpha', { alias: 'Work', setDefault: false });
    assert.equal(reg.resolveProfile().code, ERROR_CODES.PAIRING_REQUIRED, 'Must not pick paired profile implicitly without default');
    assert.equal(reg.resolveProfile({ alias: 'Work' }).ok, true);

    reg.setDefaultProfile('inst-alpha');
    const routeRes = await reg.routeCommand({ tabId: 7, frameId: 'f1', docRev: '3', method: 'Page.getLayoutMetrics' });
    assert.equal(routeRes.ok, true);
    assert.deepEqual(routeRes.routing, {
      installationId: 'inst-alpha',
      connectionGen: regA.connectionGen,
      tabId: 7,
      frameId: 'f1',
      docRev: '3',
    });

    // Disconnect -> exact profile_offline error.
    reg.disconnectConnection('inst-alpha');
    assert.equal(reg.resolveProfile().code, ERROR_CODES.PROFILE_OFFLINE);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Named Chrome slots enforce 4-factor verification, proxy-required refusal without direct fallback, and direct spawn without open -a', async () => {
  const slotsSrc = fs.readFileSync(path.join(REPO, 'core/daemon/services/automation/browser/slots.mjs'), 'utf8');
  assert.doesNotMatch(slotsSrc, /\bopen\s+-a\b/);

  const tmp = makeTempDir('agy-slots-');
  try {
    const chromeBin = path.join(tmp, 'chrome-mock');
    fs.writeFileSync(chromeBin, '#!/bin/sh\n', { mode: 0o755 });

    const spawnCalls = [];
    const manager = createSlotManager({
      appDataDir: tmp,
      chromeBinary: chromeBin,
      probeTcp: async ({ host }) => ({ ok: host !== '192.0.2.99', message: 'Proxy refused' }),
      spawnImpl(bin, args, opts) {
        spawnCalls.push({ bin, args, opts });
        const slotArg = args.find((a) => a.startsWith('--user-data-dir='));
        const dir = slotArg.slice('--user-data-dir='.length);
        fs.writeFileSync(path.join(dir, 'DevToolsActivePort'), '41234\n/devtools/browser/slot-guid\n');
        const child = new EventEmitter();
        child.pid = 54321;
        child.kill = () => child.emit('exit', 0);
        return child;
      },
      inspectPidPort: ({ pid, port, slotDir }) => ({
        pid,
        ownsPort: port === 41234,
        exePath: chromeBin,
        profileRoot: slotDir,
      }),
    });

    // Refuses substituting a blank slot for personal Chrome.
    const personalRefusal = await manager.launchSlot('personal');
    assert.equal(personalRefusal.ok, false);
    assert.equal(personalRefusal.code, ERROR_CODES.POLICY_BLOCKED);

    // proxyRequired: true refuses with proxy_unavailable without ever spawning Chrome.
    manager.createSlot({ id: 'corp-proxy', proxyServer: 'http://192.0.2.99:8080', proxyRequired: true });
    const proxyRes = await manager.launchSlot('corp-proxy');
    assert.equal(proxyRes.ok, false);
    assert.equal(proxyRes.code, ERROR_CODES.PROXY_UNAVAILABLE);
    assert.equal(spawnCalls.length, 0, 'Must never spawn Chrome directly when required proxy is unavailable');

    // Valid slot launches with direct spawn (shell: false, windowsHide: true) and passes 4-factor check.
    manager.createSlot({ id: 'research-1', alias: 'Clean Slot', proxyServer: 'http://192.0.2.10:3128', proxyRequired: true });
    const launched = await manager.launchSlot('research-1');
    assert.equal(launched.ok, true);
    assert.equal(launched.wsUrl, 'ws://127.0.0.1:41234/devtools/browser/slot-guid');
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].opts.shell, false);
    assert.equal(spawnCalls[0].opts.windowsHide, true);
    assert.ok(spawnCalls[0].args.includes('--remote-debugging-port=0'));
    assert.ok(spawnCalls[0].args.includes('--proxy-server=http://192.0.2.10:3128'));

    // 4-factor verification rejects mismatched exe / profile root / stale port file.
    const slotDir = launched.slotDir;
    const badExe = verifySlotOwnership({
      slotDir,
      slotsRoot: manager.slotsRoot,
      pid: 54321,
      expectedExePath: chromeBin,
      inspectPidPort: () => ({ pid: 54321, ownsPort: true, exePath: '/tmp/other-bin', profileRoot: slotDir }),
    });
    assert.equal(badExe.ok, false);
    assert.equal(badExe.failedFactor, 'executable_mismatch');

    const badRoot = verifySlotOwnership({
      slotDir,
      slotsRoot: manager.slotsRoot,
      pid: 54321,
      expectedExePath: chromeBin,
      inspectPidPort: () => ({ pid: 54321, ownsPort: true, exePath: chromeBin, profileRoot: tmp }),
    });
    assert.equal(badRoot.ok, false);
    assert.equal(badRoot.failedFactor, 'profile_root_mismatch');

    manager.stopSlot('research-1');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Semantic snapshot strips decorative/preload noise, assigns @r<rev>:<idx> refs, and paginates <= 48 KiB', () => {
  const bigNodes = [
    { tagName: 'script', role: 'generic', name: 'window.__preload = 1' },
    { tagName: 'link', rel: 'preload', role: 'generic', name: 'bundle.js' },
    {
      role: 'generic',
      name: '',
      children: [
        { role: 'presentation', name: '', children: [{ role: 'button', name: 'Submit Order', backendDOMNodeId: 10 }] },
      ],
    },
  ];
  for (let i = 0; i < 650; i += 1) {
    bigNodes.push({
      role: 'link',
      name: `Document Item ${i} — ${'alpha '.repeat(16)}`,
      backendDOMNodeId: 100 + i,
    });
  }

  const page1 = buildSemanticSnapshot({ nodes: bigNodes, docRev: '5', url: 'https://example.test/list', title: 'List' });
  assert.equal(page1.ok, true);
  assert.ok(page1.bytes <= MAX_OBSERVATION_PAGE_BYTES, `Page 1 (${page1.bytes}) exceeded 48 KiB`);
  assert.equal(page1.truncated, true);
  assert.ok(page1.nextCursor);
  assert.equal(page1.items[0].ref, '@r5:0');
  assert.equal(page1.items[0].role, 'button');
  assert.equal(page1.items[0].name, 'Submit Order');
  assert.deepEqual(parseSemanticRef('@r5:0'), { docRev: '5', index: 0 });

  // Continuation cursor fetches next page cleanly, and stale docRev cursor is rejected.
  const page2 = buildSemanticSnapshot({ nodes: bigNodes, docRev: '5', cursor: page1.nextCursor });
  assert.equal(page2.ok, true);
  assert.ok(page2.bytes <= MAX_OBSERVATION_PAGE_BYTES);
  assert.equal(page2.offset, page1.count);

  const stale = buildSemanticSnapshot({ nodes: bigNodes, docRev: '6', cursor: page1.nextCursor });
  assert.equal(stale.ok, false);
  assert.equal(stale.error.code, ERROR_CODES.TARGET_STALE);
});

test('Diagnostics store redacts query secrets, excludes headers/cookies/bodies, bounds ring buffer, and discloses enabledAt', () => {
  let fakeNow = 1_700_000_000_000;
  const store = createDiagnosticsStore({ maxConsole: 3, maxNetwork: 2, now: () => fakeNow });

  const cleanUrl = sanitizeDiagnosticUrl('https://alice:hunter2@api.example.test/v1/items?token=FAKE_SECRET_123&page=2&api_key=FAKE_KEY_999#frag');
  assert.equal(cleanUrl.includes('hunter2'), false);
  assert.equal(cleanUrl.includes('FAKE_SECRET_123'), false);
  assert.equal(cleanUrl.includes('FAKE_KEY_999'), false);
  assert.match(cleanUrl, /page=2/);

  const netEv = sanitizeNetworkEvent({
    requestId: 'r1',
    method: 'post',
    url: 'https://api.example.test/login?code=FAKE_AUTH_CODE',
    status: 200,
    resourceType: 'Fetch',
    headers: { Authorization: 'Bearer FAKE_BEARER_TOKEN' },
    cookies: 'sid=FAKE_COOKIE',
    requestBody: '{"password":"secret"}',
    responseBody: '{"token":"FAKE_RESP_TOKEN"}',
    durationMs: 42,
  });
  assert.equal('headers' in netEv, false);
  assert.equal('cookies' in netEv, false);
  assert.equal('requestBody' in netEv, false);
  assert.equal('responseBody' in netEv, false);
  assert.equal(JSON.stringify(netEv).includes('FAKE_AUTH_CODE'), false);

  const enabled = store.enable('slot:s1:tab:1', 'network');
  assert.equal(enabled.enabledAt, fakeNow);
  fakeNow += 100;
  store.recordNetwork('slot:s1:tab:1', { requestId: '1', url: 'https://example.test/1', status: 200 });
  store.recordNetwork('slot:s1:tab:1', { requestId: '2', url: 'https://example.test/2', status: 200 });
  store.recordNetwork('slot:s1:tab:1', { requestId: '3', url: 'https://example.test/3', status: 201 });

  const report = store.read('slot:s1:tab:1', 'network');
  assert.equal(report.enabledAt, 1_700_000_000_000);
  assert.equal(report.droppedCount, 1);
  assert.equal(report.items.length, 2);
  assert.equal(report.items[0].requestId, '2');
  assert.match(report.disclosure, /enabledAt/);
});

test('Shared browser CDP adapter verifies click/fill outcomes and surfaces typed failure codes without downgrading', async () => {
  const reg = createExtensionRegistry();
  let boxBehavior = { ok: true, data: { model: { content: [10, 10, 50, 10, 50, 30, 10, 30] } } };
  let verifyBehavior = { ok: true, data: { verified: true, value: 'hello' } };

  const transport = {
    async send(env) {
      if (env.operation === 'tab.create') return { ok: true, outcome: 'verified', data: { tabId: 5 } };
      const { method } = env.arguments;
      if (method === 'Accessibility.getFullAXTree') {
        return {
          ok: true,
          outcome: 'verified',
          data: {
            docRev: '2',
            url: 'https://example.test',
            title: 'Form',
            nodes: [
              { role: 'button', name: 'Save', backendDOMNodeId: 11 },
              { role: 'textbox', name: 'Name', backendDOMNodeId: 12 },
            ],
          },
        };
      }
      if (method === 'DOM.getBoxModel') return boxBehavior;
      if (method === 'DOM.describeNode') return verifyBehavior;
      return { ok: true, outcome: 'verified', data: {} };
    },
  };

  reg.registerConnection({ installationId: 'inst-1', transport, capabilities: { fileAssignment: true } });
  reg.pairProfile('inst-1', { alias: 'Main', setDefault: true });

  const adapter = createBrowserAdapter({ extensionRegistry: reg });
  const obs = await adapter.execute('observe', { tabId: 5 });
  assert.equal(obs.ok, true);
  assert.equal(obs.items[0].ref, '@r2:0');

  // Stale ref rejected.
  const staleClick = await adapter.execute('click', { tabId: 5, ref: '@r1:0' });
  assert.equal(staleClick.outcome, RESULT_OUTCOMES.STALE);
  assert.equal(staleClick.error.code, ERROR_CODES.TARGET_STALE);

  // Obscured target rejected.
  boxBehavior = { ok: true, data: { obscured: true } };
  const obscured = await adapter.execute('click', { tabId: 5, ref: '@r2:0' });
  assert.equal(obscured.error.code, ERROR_CODES.TARGET_OBSCURED);

  // Suspended target rejected.
  boxBehavior = { ok: true, data: { suspended: true } };
  const suspended = await adapter.execute('click', { tabId: 5, ref: '@r2:0' });
  assert.equal(suspended.error.code, ERROR_CODES.TARGET_SUSPENDED);

  // Requires foreground rejected.
  boxBehavior = { ok: true, data: { requiresForeground: true } };
  const fg = await adapter.execute('click', { tabId: 5, ref: '@r2:0' });
  assert.equal(fg.error.code, ERROR_CODES.REQUIRES_FOREGROUND);

  // Unverified post-state returns outcome_unknown.
  boxBehavior = { ok: true, data: { model: { content: [10, 10, 50, 10, 50, 30, 10, 30] } } };
  verifyBehavior = { ok: true, data: { verified: false } };
  const unknown = await adapter.execute('click', { tabId: 5, ref: '@r2:0' });
  assert.equal(unknown.outcome, RESULT_OUTCOMES.OUTCOME_UNKNOWN);
  assert.equal(unknown.error.code, ERROR_CODES.OUTCOME_UNKNOWN);

  // Verified fill succeeds cleanly.
  verifyBehavior = { ok: true, data: { verified: true, value: 'hello' } };
  const filled = await adapter.execute('fill', { tabId: 5, ref: '@r2:1', value: 'hello' });
  assert.equal(filled.ok, true);
  assert.equal(filled.outcome, RESULT_OUTCOMES.VERIFIED);
});

test('maga-browser MCP plugin has all 13 RE2-safe tools, forwards via injected IPC client, and stays domain-neutral', async () => {
  assert.deepEqual(MCP_TOOLS.map((t) => t.name), [...BROWSER_TOOL_NAMES]);

  // Verify zero RE2-incompatible lookarounds or backreferences in all schema patterns.
  const re2Forbidden = /\(\?[=!<]|\\[1-9]/;
  for (const tool of MCP_TOOLS) {
    for (const [propName, schema] of Object.entries(tool.inputSchema.properties)) {
      if (schema.pattern) {
        assert.equal(re2Forbidden.test(schema.pattern), false, `${tool.name}.${propName} uses non-RE2 pattern`);
        assert.doesNotThrow(() => new RegExp(schema.pattern));
      }
    }
  }

  // Domain neutrality check across all plugin files (Law 3).
  const denied = /srun|sbatch|latexmk|冒烟|wt:new|prefs-bundle|cdp-attach|kernel\.mjs|Developer\/MAGA|core model\/eval/i;
  for (const rel of [
    'studio/plugin/maga-browser/plugin.json',
    'studio/plugin/maga-browser/mcp_config.json',
    'studio/plugin/maga-browser/rules/AGENTS.md',
    'studio/plugin/maga-browser/skills/browser-automation/SKILL.md',
    'studio/plugin/maga-browser/mcp/tools.mjs',
    'studio/plugin/maga-browser/mcp/server.mjs',
  ]) {
    const content = fs.readFileSync(path.join(REPO, rel), 'utf8');
    assert.equal(denied.test(content), false, `${rel} must remain domain-neutral`);
  }
  assert.equal(BROWSER_PLUGIN_FILES.includes('skills/browser-automation/SKILL.md'), true);

  const invalid = validateBrowserToolArgs('browser_click', { tabId: 1, ref: 'bad-ref' });
  assert.equal(invalid.ok, false);

  const forwarded = [];
  const server = createBrowserMcpServer({
    ipcClient: {
      async request(operation, args, opts) {
        forwarded.push({ operation, args, opts });
        return { ok: true, outcome: 'verified', slots: [] };
      },
      close() {},
    },
  });

  const listRes = await server.dispatchJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(listRes.result.tools.length, 13);

  const callRes = await server.dispatchJsonRpcMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'browser_list_slots', arguments: { taskId: 'task-1' } },
  });
  assert.equal(callRes.result.isError, false);
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].operation, 'browser_list_slots');
  assert.equal(forwarded[0].opts.taskId, 'task-1');
  assert.ok(measureUtf8Bytes(callRes) < MAX_CONTROL_BYTES);
  await server.close();
});

test('Extension registry correlates async dispatchCommand/handleCommandResult and revokes leases on debugger_detached & disconnect', async () => {
  const detachEvents = [];
  const releasedLeases = [];
  const sentEnvelopes = [];

  const reg = createExtensionRegistry({
    onDetachRevoke: (ev) => detachEvents.push(ev),
    onReleaseTabLease: (ev) => releasedLeases.push(ev),
  });

  const connRes = reg.registerConnection({
    installationId: 'inst-live-1',
    clientId: 'bh-1',
    transport: {
      send(envelope) {
        sentEnvelopes.push(envelope);
        return true;
      },
    },
    alias: 'Work',
    capabilities: { semanticSnapshot: true, backgroundInput: true },
  });
  assert.equal(connRes.ok, true);
  reg.pairProfile('inst-live-1', { alias: 'Work', setDefault: true });

  // 1. Async command dispatch resolves when matching result envelope arrives via handleCommandResult.
  const cmdPromise = reg.dispatchCommand('inst-live-1', {
    operation: 'cdp.send',
    tabId: 42,
    method: 'Page.navigate',
    params: { url: 'https://example.test/docs' },
  }, { timeoutMs: 2000 });

  assert.equal(sentEnvelopes.length, 1);
  assert.equal(reg.getPendingCount(), 1);
  assert.deepEqual(reg.getActiveTabLeases('inst-live-1'), [42]);

  const correlated = reg.handleCommandResult({
    type: 'result',
    requestId: sentEnvelopes[0].requestId,
    ok: true,
    outcome: RESULT_OUTCOMES.VERIFIED,
    result: { frameId: 'f-main' },
  });
  assert.equal(correlated, true);
  const cmdRes = await cmdPromise;
  assert.equal(cmdRes.ok, true);
  assert.deepEqual(cmdRes.data, { frameId: 'f-main' });
  assert.equal(reg.getPendingCount(), 0);

  // 2. AbortSignal sends cancel envelope and rejects once remote acks (or cancelAckTimeoutMs expires).
  const ac = new AbortController();
  const countBeforeAbort = sentEnvelopes.length;
  const abortedPromise = reg.dispatchCommand('inst-live-1', {
    operation: 'cdp.send',
    tabId: 42,
    method: 'DOM.getDocument',
  }, { timeoutMs: 2000, signal: ac.signal, taskId: 'task-abort-test', cancelAckTimeoutMs: 40 });
  ac.abort('user_stop');
  const cancelEnv = sentEnvelopes.slice(countBeforeAbort).find((e) => e.type === 'cancel');
  assert.ok(cancelEnv, 'Expected dispatchCommand to send cancel envelope on AbortSignal');
  assert.equal(cancelEnv.taskId, 'task-abort-test');
  await assert.rejects(abortedPromise, (err) => err?.code === 'revoked' && err?.remoteQuiesced === false);

  // 3. Timeout rejects cleanly when no result arrives.
  const timedOutPromise = reg.dispatchCommand('inst-live-1', {
    operation: 'cdp.send',
    tabId: 42,
    method: 'DOM.getDocument',
  }, { timeoutMs: 25 });
  await assert.rejects(timedOutPromise, (err) => err?.code === 'command_timeout');

  // 4. debugger_detached marks connection offline, rejects in-flight command, releases tab leases, and fires onDetachRevoke.
  const inflightBeforeDetach = reg.dispatchCommand('inst-live-1', {
    operation: 'cdp.send',
    tabId: 42,
    method: 'Page.getLayoutMetrics',
  }, { timeoutMs: 2000 });
  reg.handleExtensionEvent({
    type: 'event',
    event: 'debugger_detached',
    installationId: 'inst-live-1',
    tabId: 42,
    reason: 'canceled_by_user',
  });
  await assert.rejects(inflightBeforeDetach, (err) => err?.code === 'revoked');
  assert.equal(reg.resolveProfile().code, ERROR_CODES.PROFILE_OFFLINE);
  assert.deepEqual(reg.getActiveTabLeases('inst-live-1'), []);
  assert.ok(releasedLeases.some((l) => l.installationId === 'inst-live-1' && l.tabId === 42));
  assert.equal(detachEvents.length, 1);
  assert.equal(detachEvents[0].installationId, 'inst-live-1');
  assert.equal(detachEvents[0].tabId, 42);
  assert.equal(detachEvents[0].reason, 'canceled_by_user');

  // 5. Reconnect & disconnectConnection also rejects pending commands, releases leases, and fires onDetachRevoke.
  assert.equal(reg.registerConnection({
    installationId: 'inst-live-1',
    clientId: 'bh-2',
    transport: { send: () => true },
  }).ok, true);
  const inflightBeforeDisconnect = reg.dispatchCommand('inst-live-1', {
    operation: 'cdp.send',
    tabId: 88,
    method: 'DOM.getDocument',
  }, { timeoutMs: 2000 });
  assert.equal(reg.disconnectConnection('inst-live-1', { reason: 'socket_closed' }), true);
  await assert.rejects(inflightBeforeDisconnect, (err) => err?.code === ERROR_CODES.PROFILE_OFFLINE);
  assert.deepEqual(reg.getActiveTabLeases('inst-live-1'), []);
  assert.equal(detachEvents.length, 2);
  assert.equal(detachEvents[1].reason, 'socket_closed');
});

test('AbortSignal and onRevokeTask cancel in-flight browser_open during proxy probe/startup without navigating and await quiescence', async () => {
  const tmp = makeTempDir('agy-abort-slot-');
  try {
    const chromeBin = path.join(tmp, 'chrome-mock');
    fs.writeFileSync(chromeBin, '#!/bin/sh\n', { mode: 0o755 });

    let probeStartedResolve;
    const probeStarted = new Promise((r) => { probeStartedResolve = r; });
    let releaseProbeCleanup;
    let probeAborted = false;
    let spawnCount = 0;
    let cdpFactoryCount = 0;
    let navDispatchCount = 0;

    const slotManager = createSlotManager({
      appDataDir: tmp,
      chromeBinary: chromeBin,
      probeTcp: ({ signal }) => new Promise((resolve) => {
        probeStartedResolve();
        const finishAfterCleanup = () => {
          probeAborted = true;
          releaseProbeCleanup = () => resolve({ ok: false, aborted: true, code: 'revoked' });
        };
        if (signal?.aborted) finishAfterCleanup();
        else signal?.addEventListener('abort', finishAfterCleanup, { once: true });
      }),
      spawnImpl() {
        spawnCount += 1;
        const child = new EventEmitter();
        child.pid = 60001;
        child.kill = () => {};
        return child;
      },
    });
    slotManager.createSlot({
      id: 'proxy-slot-1',
      proxyServer: 'http://192.0.2.50:8080',
      proxyRequired: true,
    });

    const adapter = createBrowserAdapter({
      slotManager,
      createSlotCdpClient: async () => {
        cdpFactoryCount += 1;
        return {
          sendCdp: async () => { navDispatchCount += 1; return { ok: true, data: {} }; },
          tabOp: async () => { navDispatchCount += 1; return { ok: true, data: { tabId: 1 } }; },
          close() {},
        };
      },
    });

    const broker = createAutomationBroker({
      enableIpc: false,
      browserAdapter: {
        execute: (op, args, ctx) => adapter.execute(op.replace(/^browser_/, ''), args, ctx),
        onRevokeTask: (ids, reason) => adapter.onRevokeTask(ids, reason),
        onRevokeAll: (reason) => adapter.onRevokeAll(reason),
      },
    });
    const task = broker.createTask({ grantedOrigins: ['https://example.test'] }).task;

    const openPromise = broker.executeOperation({
      operation: 'browser_open',
      taskId: task.taskId,
      arguments: { slotId: 'proxy-slot-1', url: 'https://example.test/page' },
    });

    await probeStarted;

    let stopSettled = false;
    const stopPromise = broker.stopTask(task.taskId, 'user_cancel').then((res) => {
      stopSettled = true;
      return res;
    });

    // Signal reached proxy probe immediately, but stopTask must wait until in-flight open settles.
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(probeAborted, true);
    assert.equal(stopSettled, false, 'stopTask must await in-flight browser work settlement before reporting quiescence');

    releaseProbeCleanup();
    const [stopRes, openRes] = await Promise.all([stopPromise, openPromise]);

    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.authorityRevoked, true);
    assert.equal(stopRes.executionQuiesced, true);
    assert.equal(openRes.ok, false);
    assert.equal(openRes.outcome, RESULT_OUTCOMES.REVOKED);
    assert.equal(spawnCount, 0, 'Chrome must never spawn after abort during proxy probe');
    assert.equal(cdpFactoryCount, 0, 'CDP client must never attach after abort');
    assert.equal(navDispatchCount, 0, 'Navigation must never dispatch after abort');

    // Also verify mid-startup abort during DevToolsActivePort polling terminates freshly spawned slot.
    let killedSignal = null;
    let spawnReadyResolve;
    const spawnReady = new Promise((r) => { spawnReadyResolve = r; });
    const startupManager = createSlotManager({
      appDataDir: tmp,
      chromeBinary: chromeBin,
      spawnImpl() {
        const child = new EventEmitter();
        child.pid = 60002;
        child.kill = (sig) => { killedSignal = sig; };
        spawnReadyResolve();
        return child;
      },
      inspectPidPort: () => ({ pid: 60002, ownsPort: false }),
    });
    startupManager.createSlot({ id: 'slow-slot-1' });
    const ac = new AbortController();
    const launchPromise = startupManager.ensureSlotRunning('slow-slot-1', {
      timeoutMs: 3000,
      pollIntervalMs: 50,
      signal: ac.signal,
    });
    await spawnReady;
    ac.abort('mid_startup_cancel');
    const launchRes = await launchPromise;
    assert.equal(launchRes.ok, false);
    assert.equal(launchRes.code, 'revoked');
    assert.equal(killedSignal, 'SIGKILL');
    assert.equal(fs.existsSync(path.join(tmp, 'browser-slots', 'slow-slot-1', 'slot.lock')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('createDefaultSlotCdpClient speaks CDP JSON-RPC over WebSocket and closes cleanly on AbortSignal', async () => {
  const sentFrames = [];
  let wsInstance = null;

  class FakeWebSocket extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 0;
      this.closed = false;
      wsInstance = this;
      queueMicrotask(() => {
        this.readyState = 1;
        this.dispatchEvent(new Event('open'));
      });
    }
    send(raw) {
      const parsed = JSON.parse(raw);
      sentFrames.push(parsed);
      queueMicrotask(() => {
        if (this.closed) return;
        this.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({ id: parsed.id, result: { echoed: parsed.method, params: parsed.params } }),
        }));
      });
    }
    close() {
      this.closed = true;
      this.readyState = 3;
      this.dispatchEvent(new Event('close'));
    }
  }

  const ac = new AbortController();
  const client = createDefaultSlotCdpClient('ws://127.0.0.1:41234/devtools/browser/test', {
    signal: ac.signal,
    WebSocketImpl: FakeWebSocket,
  });
  assert.equal(client.isDefaultTransport, true);

  const res = await client.send('Page.navigate', { url: 'https://example.test' });
  assert.deepEqual(res, { echoed: 'Page.navigate', params: { url: 'https://example.test' } });
  assert.equal(sentFrames[0].method, 'Page.navigate');

  ac.abort('stop_all');
  assert.equal(client.isClosed(), true);
  assert.equal(wsInstance.closed, true);
  await assert.rejects(client.send('DOM.getDocument', {}), (err) => err?.code === 'cdp_closed');
});

test('createDefaultInspectPidPort & default createSlotManager verify 4-factor ownership on macOS/Linux (spaces in paths) and Windows', async () => {
  const tmp = makeTempDir('agy-default-inspect-');
  try {
    const spacedBinDir = path.join(tmp, 'Google Chrome.app', 'Contents', 'MacOS');
    const spacedAppData = path.join(tmp, 'AGY Studio Data');
    fs.mkdirSync(spacedBinDir, { recursive: true });
    const chromeBin = path.join(spacedBinDir, 'Google Chrome');
    fs.writeFileSync(chromeBin, '#!/bin/sh\n', { mode: 0o755 });

    let fakeLsofOut = 'p77701\n';
    let fakePsOut = '';
    const execCalls = [];
    const mockExecFile = async (file, args, opts) => {
      execCalls.push({ file, args, opts });
      if (file === 'lsof') return { stdout: fakeLsofOut, stderr: '' };
      if (file === 'ps') return { stdout: fakePsOut, stderr: '' };
      throw new Error(`Unexpected command: ${file}`);
    };

    // Default createSlotManager (NO custom inspectPidPort!) uses createDefaultInspectPidPort automatically.
    const manager = createSlotManager({
      appDataDir: spacedAppData,
      chromeBinary: chromeBin,
      execFileImpl: mockExecFile,
      platform: 'darwin',
      spawnImpl(_bin, args) {
        const dir = args.find((a) => a.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
        fs.writeFileSync(path.join(dir, 'DevToolsActivePort'), '43321\n/devtools/browser/default-inspect-guid\n');
        fakePsOut = `${chromeBin} --user-data-dir=${dir} --remote-debugging-port=0 --no-first-run about:blank\n`;
        const child = new EventEmitter();
        child.pid = 77701;
        child.kill = () => child.emit('exit', 0);
        return child;
      },
    });
    assert.equal(typeof manager.inspectPidPort, 'function');
    manager.createSlot({ id: 'slot-spaced-1', alias: 'Spaced Slot' });

    // 1. PASS: spaces in both executablePath and --user-data-dir canonicalized cleanly via realpathSync.native.
    const launched = await manager.launchSlot('slot-spaced-1');
    assert.equal(launched.ok, true, launched.message);
    assert.equal(launched.wsUrl, 'ws://127.0.0.1:43321/devtools/browser/default-inspect-guid');
    assert.ok(execCalls.some((c) => c.file === 'lsof' && c.args.includes('-iTCP:43321')));
    assert.ok(execCalls.some((c) => c.file === 'ps' && c.args.includes('77701')));

    const inspector = createDefaultInspectPidPort({ execFileImpl: mockExecFile, platform: 'darwin', fsImpl: fs });
    const inspected = await inspector({ pid: 77701, port: 43321 });
    assert.equal(inspected.pid, 77701);
    assert.equal(inspected.ownsPort, true);
    assert.equal(inspected.executablePath, chromeBin);
    assert.equal(inspected.userDataDir, fs.realpathSync.native(path.join(spacedAppData, 'browser-slots', 'slot-spaced-1')));
    assert.match(inspected.commandLine, /--remote-debugging-port=0/);

    // 2. Mismatch rejections through verifySlotOwnership with createDefaultInspectPidPort.
    fakeLsofOut = 'p99999\n';
    const wrongPort = await verifySlotOwnership({
      slotDir: launched.slotDir,
      slotsRoot: manager.slotsRoot,
      pid: 77701,
      expectedExePath: chromeBin,
      inspectPidPort: inspector,
      platform: 'darwin',
    });
    assert.equal(wrongPort.ok, false);
    assert.equal(wrongPort.failedFactor, 'pid_port_ownership');

    fakeLsofOut = 'p77701\n';
    fakePsOut = `/Applications/Other Browser.app/Contents/MacOS/Other --user-data-dir=${launched.slotDir} --remote-debugging-port=0\n`;
    const wrongExe = await verifySlotOwnership({
      slotDir: launched.slotDir,
      slotsRoot: manager.slotsRoot,
      pid: 77701,
      expectedExePath: chromeBin,
      inspectPidPort: inspector,
      platform: 'darwin',
    });
    assert.equal(wrongExe.ok, false);
    assert.equal(wrongExe.failedFactor, 'executable_mismatch');

    fakePsOut = `${chromeBin} --user-data-dir=${tmp} --remote-debugging-port=0\n`;
    const wrongProfile = await verifySlotOwnership({
      slotDir: launched.slotDir,
      slotsRoot: manager.slotsRoot,
      pid: 77701,
      expectedExePath: chromeBin,
      inspectPidPort: inspector,
      platform: 'darwin',
    });
    assert.equal(wrongProfile.ok, false);
    assert.equal(wrongProfile.failedFactor, 'profile_root_mismatch');

    // 3. Windows (`win32`): PowerShell -NoProfile -Command with windowsHide: true parsing Win32_Process & Get-NetTCPConnection.
    const winCalls = [];
    const winInspector = createDefaultInspectPidPort({
      platform: 'win32',
      fsImpl: { realpathSync: { native: (p) => p } },
      execFileImpl: async (file, args, opts) => {
        winCalls.push({ file, args, opts });
        return {
          stdout: JSON.stringify({
            owningPids: [88802],
            pid: 88802,
            executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
            commandLine: '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" "--user-data-dir=C:\\Users\\Alice Smith\\AppData\\Local\\AGY\\browser-slots\\win-1" --remote-debugging-port=0 about:blank',
          }),
          stderr: '',
        };
      },
    });
    const winOk = await winInspector({ pid: 88802, port: 45555 });
    assert.equal(winOk.ownsPort, true);
    assert.equal(winOk.pid, 88802);
    assert.equal(winOk.executablePath, 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
    assert.equal(winOk.userDataDir, 'C:\\Users\\Alice Smith\\AppData\\Local\\AGY\\browser-slots\\win-1');
    assert.equal(winCalls[0].file, 'powershell.exe');
    assert.equal(winCalls[0].args[0], '-NoProfile');
    assert.equal(winCalls[0].args[1], '-Command');
    assert.equal(winCalls[0].opts.windowsHide, true);
    assert.ok(winCalls[0].opts.timeout >= 10000);
    assert.match(winCalls[0].args[2], /\[Console\]::OutputEncoding\s*=\s*\[System\.Text\.Encoding\]::UTF8/);
    assert.match(winCalls[0].args[2], /Get-NetTCPConnection -LocalPort 45555 -State Listen/);
    assert.match(winCalls[0].args[2], /Get-CimInstance Win32_Process -Filter "ProcessId=88802"/);

    const winMismatch = await winInspector({ pid: 99999, port: 45555 });
    assert.equal(winMismatch.ownsPort, false);

    manager.stopSlot('slot-spaced-1');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Named-slot bijective positive-integer tabId mapping works across browser_open, validateBrowserToolArgs, browser_observe, and browser_tabs close', async () => {
  const tmp = makeTempDir('agy-slot-tabmap-');
  try {
    const chromeBin = path.join(tmp, 'chrome-mock');
    fs.writeFileSync(chromeBin, '#!/bin/sh\n', { mode: 0o755 });

    const cdpLog = [];
    const openTargets = new Map();
    let targetSeq = 0;

    class SlotCdpFakeWebSocket extends EventTarget {
      constructor(url) {
        super();
        this.url = url;
        this.readyState = 0;
        this.closed = false;
        queueMicrotask(() => {
          this.readyState = 1;
          this.dispatchEvent(new Event('open'));
        });
      }
      send(raw) {
        const msg = JSON.parse(raw);
        cdpLog.push(msg);
        queueMicrotask(() => {
          if (this.closed) return;
          let result = {};
          if (msg.method === 'Target.createTarget') {
            const targetId = `CHROME-TARGET-${++targetSeq}`;
            openTargets.set(targetId, { targetId, type: 'page', title: 'Test Page', url: msg.params.url });
            result = { targetId };
          } else if (msg.method === 'Target.getTargets') {
            result = { targetInfos: [...openTargets.values()] };
          } else if (msg.method === 'Target.attachToTarget') {
            result = { sessionId: `sess-${msg.params.targetId}` };
          } else if (msg.method === 'Target.activateTarget') {
            result = {};
          } else if (msg.method === 'Target.closeTarget') {
            openTargets.delete(msg.params.targetId);
            result = { success: true };
          } else if (msg.method === 'Accessibility.getFullAXTree') {
            result = {
              docRev: '1',
              url: 'https://example.test/slot',
              title: 'Slot Page',
              nodes: [{ role: 'button', name: 'Launch', backendDOMNodeId: 21 }],
            };
          }
          this.dispatchEvent(new MessageEvent('message', {
            data: JSON.stringify({ id: msg.id, result }),
          }));
        });
      }
      close() {
        this.closed = true;
        this.readyState = 3;
        this.dispatchEvent(new Event('close'));
      }
    }

    const slotManager = createSlotManager({
      appDataDir: tmp,
      chromeBinary: chromeBin,
      spawnImpl(_bin, args) {
        const dir = args.find((a) => a.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
        fs.writeFileSync(path.join(dir, 'DevToolsActivePort'), '42222\n/devtools/browser/slot-tabmap\n');
        const child = new EventEmitter();
        child.pid = 77702;
        child.kill = () => child.emit('exit', 0);
        return child;
      },
      inspectPidPort: ({ pid, port, slotDir }) => ({
        pid,
        ownsPort: port === 42222,
        executablePath: chromeBin,
        userDataDir: slotDir,
      }),
    });
    slotManager.createSlot({ id: 'slot-tabs-1' });

    const adapter = createBrowserAdapter({
      slotManager,
      createSlotCdpClient: (launch, opts) => createDefaultSlotCdpClient(launch, {
        ...opts,
        WebSocketImpl: SlotCdpFakeWebSocket,
      }),
    });

    // 1. browser_open returns positive integer tabId (and string targetId metadata).
    const opened = await adapter.execute('open', { slotId: 'slot-tabs-1', url: 'https://example.test/slot' });
    assert.equal(opened.ok, true);
    assert.equal(Number.isInteger(opened.tabId) && opened.tabId >= 1, true, `Expected positive int tabId, got ${opened.tabId}`);
    assert.equal(opened.targetId, 'CHROME-TARGET-1');

    // 2. Returned tabId passes MCP validateBrowserToolArgs('browser_observe', { slotId, tabId }).
    const validated = validateBrowserToolArgs('browser_observe', { slotId: 'slot-tabs-1', tabId: opened.tabId });
    assert.equal(validated.ok, true, validated.error);

    // 3. browser_tabs list & select use positive integer handle mapped to Chrome targetId.
    const listed = await adapter.execute('tabs', { slotId: 'slot-tabs-1', action: 'list' });
    assert.equal(listed.ok, true);
    assert.equal(listed.data.tabs.length, 1);
    assert.equal(listed.data.tabs[0].tabId, opened.tabId);
    assert.equal(listed.data.tabs[0].targetId, 'CHROME-TARGET-1');

    const selected = await adapter.execute('tabs', { slotId: 'slot-tabs-1', action: 'select', tabId: opened.tabId });
    assert.equal(selected.ok, true);
    assert.ok(cdpLog.some((m) => m.method === 'Target.activateTarget' && m.params.targetId === 'CHROME-TARGET-1'));

    // 4. browser_observe resolves integer tabId -> Target.attachToTarget(CHROME-TARGET-1) -> session AX snapshot.
    const observed = await adapter.execute('observe', { slotId: 'slot-tabs-1', tabId: opened.tabId });
    assert.equal(observed.ok, true);
    assert.equal(observed.tabId, opened.tabId);
    assert.equal(observed.items[0].name, 'Launch');
    assert.ok(cdpLog.some((m) => m.method === 'Target.attachToTarget' && m.params.targetId === 'CHROME-TARGET-1'));
    assert.ok(cdpLog.some((m) => m.method === 'Accessibility.getFullAXTree' && m.sessionId === 'sess-CHROME-TARGET-1'));

    // 5. browser_tabs close resolves integer tabId -> Target.closeTarget(CHROME-TARGET-1) and prunes handle.
    const closed = await adapter.execute('tabs', { slotId: 'slot-tabs-1', action: 'close', tabId: opened.tabId });
    assert.equal(closed.ok, true);
    assert.ok(cdpLog.some((m) => m.method === 'Target.closeTarget' && m.params.targetId === 'CHROME-TARGET-1'));

    const afterClose = await adapter.execute('observe', { slotId: 'slot-tabs-1', tabId: opened.tabId });
    assert.equal(afterClose.ok, false);
    assert.equal(afterClose.error.code, ERROR_CODES.TARGET_STALE);

    await adapter.onRevokeAll('test_cleanup');
    slotManager.stopSlot('slot-tabs-1');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Remote extension cancel awaits background.js attach unwind, skips sendCommand, and reports honest executionQuiesced', async () => {
  let resolveAttach;
  let attachStartedResolve;
  const attachStarted = new Promise((r) => { attachStartedResolve = r; });
  const receivedByExtension = [];
  const detachedTabs = [];

  const fake = createFakeChromeApi();
  fake.api.debugger.attach = ({ tabId }) => new Promise((resolve) => {
    attachStartedResolve();
    resolveAttach = () => {
      fake.attached.add(tabId);
      resolve();
    };
  });
  fake.api.debugger.detach = async ({ tabId }) => {
    fake.attached.delete(tabId);
    detachedTabs.push(tabId);
  };

  const reg = createExtensionRegistry({ cancelAckTimeoutMs: 2000 });

  // Intercept native port postMessage to route extension results back into extensionRegistry.
  const origConnectNative = fake.api.runtime.connectNative;
  fake.api.runtime.connectNative = () => {
    const port = origConnectNative();
    const origPost = port.postMessage.bind(port);
    port.postMessage = (msg) => {
      origPost(msg);
      if (msg?.type === 'result') {
        reg.handleCommandResult(msg);
      }
    };
    return port;
  };

  const controller = createExtensionController({ chromeApi: fake.api });
  await controller.start();
  const installationId = controller.getStatus().installationId;

  reg.registerConnection({
    installationId,
    clientId: 'ext-cancel-client',
    transport: {
      send(envelope) {
        receivedByExtension.push(envelope);
        queueMicrotask(() => { fake.emitNative(envelope); });
        return true;
      },
    },
    alias: 'Personal',
    capabilities: { semanticSnapshot: true, backgroundInput: true },
  });
  reg.pairProfile(installationId, { alias: 'Personal', setDefault: true });

  const adapter = createBrowserAdapter({ extensionRegistry: reg });

  // Start an in-flight observe command whose chrome.debugger.attach remains pending.
  const obsPromise = adapter.execute('observe', { tabId: 42 }, { taskId: 'task-ext-cancel' });
  await attachStarted;

  const sentRequest = receivedByExtension.find((m) => m.type === 'request' && m.operation === 'cdp.send');
  assert.ok(sentRequest, 'Expected request to reach background.js');

  let revokeSettled = false;
  const revokePromise = adapter.onRevokeTask('task-ext-cancel', 'user_stop').then((res) => {
    revokeSettled = true;
    return res;
  });

  // Verify cancel reaches background.js AND onRevokeTask stays pending until attach resolves.
  await new Promise((r) => setTimeout(r, 25));
  const cancelMsg = receivedByExtension.find((m) => m.type === 'cancel' && m.requestId === sentRequest.requestId);
  assert.ok(cancelMsg, 'Expected { type: "cancel", requestId } to reach background.js');
  assert.equal(cancelMsg.taskId, 'task-ext-cancel');
  assert.equal(revokeSettled, false, 'onRevokeTask must remain pending until extension attach unwinds & acks');

  // Now resolve chrome.debugger.attach -> sendCommand must NEVER be called, tab detaches, single revoked result sent.
  resolveAttach();
  const [revokeRes, obsRes] = await Promise.all([revokePromise, obsPromise]);

  assert.equal(fake.sentCdp.length, 0, 'chrome.debugger.sendCommand must NEVER be called after cancel');
  assert.ok(detachedTabs.includes(42), 'Expected background.js to detach tab cleanly after cancelled attach');
  const resultsForReq = fake.posted.filter((m) => m.type === 'result' && m.requestId === sentRequest.requestId);
  assert.equal(resultsForReq.length, 1, 'Expected exactly one result reply per requestId');
  assert.equal(resultsForReq[0].ok, false);
  assert.equal(resultsForReq[0].outcome, RESULT_OUTCOMES.REVOKED);
  assert.equal(revokeRes.executionQuiesced, true);
  assert.equal(obsRes.ok, false);
  assert.equal(obsRes.outcome, RESULT_OUTCOMES.REVOKED);

  // Also verify honest executionQuiesced: false when a hung remote extension fails to ack cancel within cancelAckTimeoutMs.
  const hungReg = createExtensionRegistry({ cancelAckTimeoutMs: 40 });
  const hungEnvelopes = [];
  hungReg.registerConnection({
    installationId: 'inst-hung-ext',
    clientId: 'hung-1',
    transport: { send: (env) => { hungEnvelopes.push(env); return true; } },
  });
  hungReg.pairProfile('inst-hung-ext', { alias: 'Hung', setDefault: true });
  const hungAdapter = createBrowserAdapter({ extensionRegistry: hungReg });
  const hungOp = hungAdapter.execute('observe', { tabId: 9 }, { taskId: 'task-hung' });
  await new Promise((r) => setTimeout(r, 10));
  const hungRevoke = await hungAdapter.onRevokeTask('task-hung', 'user_stop');
  const hungRes = await hungOp;
  assert.ok(hungEnvelopes.some((e) => e.type === 'cancel'));
  assert.equal(hungRevoke.executionQuiesced, false);
  assert.equal(hungRes.outcome, RESULT_OUTCOMES.REVOKED);
  assert.equal(hungRes.remoteQuiesced, false);

  controller.dispose();
});
