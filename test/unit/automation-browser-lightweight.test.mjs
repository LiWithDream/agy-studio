import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  APPROVAL_CLASSES,
  ERROR_CODES,
  RESULT_OUTCOMES,
} from '../../core/shared/automation-protocol.mjs';
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  getRuntimeStatus,
  installRuntimeBinary,
  resolveRuntimeBinary,
  resolveSlotLaunchPlan,
} from '../../core/daemon/services/automation/browser/runtime-binaries.mjs';
import { createSlotIdleReaper } from '../../core/daemon/services/automation/browser/idle-reaper.mjs';
import {
  LIGHTPANDA_CAPABILITIES,
  verifyLightpandaOwnership,
} from '../../core/daemon/services/automation/browser/lightpanda.mjs';
import { handleAutomationRpc } from '../../core/daemon/rpc/domains/automation.mjs';
import { buildCdpTextSequence } from '../../core/daemon/services/automation/browser/key-events.mjs';
import { createSlotManager } from '../../core/daemon/services/automation/browser/slots.mjs';
import { createBrowserAdapter } from '../../core/daemon/services/automation/browser/cdp.mjs';
import { createAutomationBroker } from '../../core/daemon/services/automation/broker.mjs';
import { validateBrowserToolArgs } from '../../studio/plugin/maga-browser/mcp/tools.mjs';
import { createExtensionController } from '../../studio/browser-extension/background.js';
import { sanitizeBrowserSlots } from '../../studio/shared/prefs-schema.mjs';

function makeTmpDir(prefix = 'agy-lightweight-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('P0 runtime-binaries: resolves managed headless-shell, falls back cleanly, and handles win32 Lightpanda', () => {
  const dir = makeTmpDir();
  try {
    const chsDir = path.join(dir, 'browser-runtimes', 'chrome-headless-shell', 'chrome-headless-shell-mac-arm64');
    fs.mkdirSync(chsDir, { recursive: true });
    const chsExe = path.join(chsDir, 'chrome-headless-shell');
    fs.writeFileSync(chsExe, '#!/bin/sh\n', { mode: 0o755 });

    const resolved = resolveRuntimeBinary({
      engine: 'chrome-headless-shell',
      stateDir: dir,
      platform: 'darwin',
      arch: 'arm64',
      env: { PATH: '' },
    });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.exePath, chsExe);

    // Headless auto prefers chrome-headless-shell
    const plan = resolveSlotLaunchPlan({
      meta: { mode: 'headless', engine: 'auto' },
      stateDir: dir,
      platform: 'darwin',
      arch: 'arm64',
      env: { PATH: '' },
      resolveSystemChrome: () => '/fake/Google Chrome',
    });
    assert.equal(plan.ok, true);
    assert.equal(plan.resolvedEngine, 'chrome-headless-shell');
    assert.equal(plan.headlessFlag, false);

    // Missing headless-shell falls back to system Chrome --headless=new with explicit fallbackReason
    const emptyDir = makeTmpDir();
    try {
      const fallbackPlan = resolveSlotLaunchPlan({
        meta: { mode: 'headless', engine: 'auto' },
        stateDir: emptyDir,
        platform: 'darwin',
        arch: 'arm64',
        env: { PATH: '', HOME: emptyDir },
        resolveSystemChrome: () => '/fake/Google Chrome',
      });
      assert.equal(fallbackPlan.ok, true);
      assert.equal(fallbackPlan.resolvedEngine, 'chrome');
      assert.equal(fallbackPlan.headlessFlag, true);
      assert.equal(fallbackPlan.fallbackReason, 'headless_shell_not_installed');
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }

    // win32 Lightpanda returns explicit platform_unsupported fallback (prefers chrome-headless-shell when available)
    const winPlan = resolveSlotLaunchPlan({
      meta: { mode: 'headless', engine: 'lightpanda' },
      stateDir: dir,
      platform: 'win32',
      arch: 'x64',
      env: { PATH: '', HOME: dir },
      resolveSystemChrome: () => 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    });
    assert.equal(winPlan.ok, true);
    assert.equal(winPlan.fallbackReason, 'platform_unsupported');
    assert.equal(winPlan.resolvedEngine, 'chrome-headless-shell');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0 idle-reaper: evicts idle slots, protects busy slots, and respects idleTimeoutMs=0', async () => {
  let clock = 1_000_000;
  const evicted = [];
  const reaper = createSlotIdleReaper({
    now: () => clock,
    setIntervalImpl: () => ({ unref() {} }),
    clearIntervalImpl: () => {},
    onEvict: async (slotId) => { evicted.push(slotId); },
  });

  reaper.register('slot-idle', { idleTimeoutMs: 5_000 });
  reaper.register('slot-busy', { idleTimeoutMs: 5_000 });
  reaper.register('slot-pinned', { idleTimeoutMs: 0 });
  reaper.markBusy('slot-busy', 1);

  clock += 6_000;
  await reaper.sweepNow();
  assert.deepEqual(evicted, ['slot-idle']);

  // Once slot-busy becomes idle and ages past timeout, it is evicted
  reaper.markBusy('slot-busy', -1);
  clock += 6_000;
  await reaper.sweepNow();
  assert.deepEqual(evicted, ['slot-idle', 'slot-busy']);

  // slot-pinned (idleTimeoutMs=0) is never evicted
  assert.ok(reaper.getState('slot-pinned'));
  reaper.dispose();
});

test('P1 lightpanda: enforces 3-factor ownership and refuses visual screenshot / browser_file via capability guards', async () => {
  const dir = makeTmpDir();
  try {
    const fakeBin = path.join(dir, 'lightpanda');
    fs.writeFileSync(fakeBin, '#!/bin/sh\n', { mode: 0o755 });

    const okCheck = await verifyLightpandaOwnership({
      pid: 4242,
      port: 19222,
      expectedExePath: fakeBin,
      inspectPidPort: async ({ pid, port }) => ({
        pid,
        ownsPort: port === 19222,
        executablePath: fakeBin,
      }),
    });
    assert.equal(okCheck.ok, true);

    // Regression: POSIX command-line parser stops before `--host`, including trailing ` serve`
    const okServeSubcmd = await verifyLightpandaOwnership({
      pid: 4242,
      port: 19222,
      expectedExePath: fakeBin,
      inspectPidPort: async ({ pid, port }) => ({
        pid,
        ownsPort: port === 19222,
        executablePath: `${fakeBin} serve`,
        commandLine: `${fakeBin} serve --host 127.0.0.1 --port 19222`,
      }),
    });
    assert.equal(okServeSubcmd.ok, true);

    const badExe = await verifyLightpandaOwnership({
      pid: 4242,
      port: 19222,
      expectedExePath: fakeBin,
      inspectPidPort: async ({ pid }) => ({
        pid,
        ownsPort: true,
        executablePath: '/usr/bin/other',
      }),
    });
    assert.equal(badExe.ok, false);
    assert.equal(badExe.failedFactor, 'executable_mismatch');

    // CDP adapter refuses file assignment on Lightpanda slot
    const adapter = createBrowserAdapter({
      slotManager: {
        async launchSlot() {
          return {
            ok: true,
            id: 'lp-1',
            wsUrl: 'ws://127.0.0.1:19222',
            resolvedEngine: 'lightpanda',
            capabilities: LIGHTPANDA_CAPABILITIES,
          };
        },
        onSlotStopped() {},
        touchSlot() {},
        setSlotBusy() {},
      },
      createSlotCdpClient: async () => ({
        capabilities: LIGHTPANDA_CAPABILITIES,
        async sendCdp() { return { ok: true, data: {} }; },
        async tabOp() { return { ok: true, data: {} }; },
        close() {},
      }),
    });

    const fileRes = await adapter.execute('file', {
      slotId: 'lp-1',
      tabId: 1,
      ref: '@r1:0',
      files: ['/tmp/demo.txt'],
    });
    assert.equal(fileRes.ok, false);
    assert.equal(fileRes.code, ERROR_CODES.CAPABILITY_UNAVAILABLE);

    // Lightpanda refuses proxy-configured slots rather than silently bypassing proxy
    const lpDir = path.join(dir, 'browser-runtimes', 'lightpanda');
    fs.mkdirSync(lpDir, { recursive: true });
    fs.writeFileSync(path.join(lpDir, 'lightpanda'), '#!/bin/sh\n', { mode: 0o755 });
    const mgr = createSlotManager({
      appDataDir: dir,
      platform: 'darwin',
      arch: 'arm64',
      probeTcp: async () => true,
    });
    mgr.createSlot({
      id: 'lp-proxy',
      engine: 'lightpanda',
      proxyServer: 'http://127.0.0.1:7890',
      proxyRequired: true,
    });
    const proxyRefused = await mgr.launchSlot('lp-proxy');
    assert.equal(proxyRefused.ok, false);
    assert.equal(proxyRefused.code, ERROR_CODES.PROXY_UNAVAILABLE);

    // Updating a running unproxied Lightpanda slot to proxyRequired=true must stop it & refuse relaunch
    let killedOld = false;
    const lpRunMgr = createSlotManager({
      appDataDir: dir,
      platform: 'darwin',
      arch: 'arm64',
      probeTcp: async () => true,
      allocatePort: async () => 19234,
      fetchImpl: async () => ({ ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:19234/devtools/browser/lp' }) }),
      inspectPidPort: async ({ pid, port }) => ({ pid, ownsPort: port === 19234, executablePath: path.join(lpDir, 'lightpanda') }),
      spawnImpl: () => ({ pid: 99123, kill: () => { killedOld = true; }, once: () => {} }),
    });
    lpRunMgr.createSlot({ id: 'lp-mut', engine: 'lightpanda' });
    const started = await lpRunMgr.launchSlot('lp-mut');
    assert.equal(started.ok, true);
    lpRunMgr.createSlot({ id: 'lp-mut', engine: 'lightpanda', proxyServer: 'http://127.0.0.1:7890', proxyRequired: true });
    assert.equal(killedOld, true, 'Updating running Lightpanda slot with proxyRequired must stop old instance');
    const relaunched = await lpRunMgr.launchSlot('lp-mut');
    assert.equal(relaunched.ok, false);
    assert.equal(relaunched.code, ERROR_CODES.PROXY_UNAVAILABLE);
    lpRunMgr.dispose();
    mgr.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2 MV3 extension: groups task tabs into AGY Tab Group without stealing focus and clears on revoke', async () => {
  const groupCalls = [];
  const updateGroupCalls = [];
  let nextTabId = 100;
  let nextGroupId = 700;
  const nativeMessages = [];
  const portListeners = { message: [], disconnect: [] };
  const fakeChrome = {
    storage: {
      local: {
        _data: { agyInstallationId: 'inst-tabgroup-1' },
        get: async (keys) => {
          const out = {};
          for (const k of (Array.isArray(keys) ? keys : [keys])) out[k] = fakeChrome.storage.local._data[k];
          return out;
        },
        set: async (obj) => Object.assign(fakeChrome.storage.local._data, obj),
      },
    },
    runtime: {
      id: 'test-ext-id',
      connectNative: () => ({
        postMessage: (m) => nativeMessages.push(m),
        disconnect: () => {},
        onMessage: { addListener: (fn) => portListeners.message.push(fn) },
        onDisconnect: { addListener: (fn) => portListeners.disconnect.push(fn) },
      }),
    },
    tabs: {
      query: async () => [],
      create: async ({ url, active }) => ({ id: ++nextTabId, windowId: 1, url, active: Boolean(active) }),
      remove: async () => {},
      group: async (opts) => {
        groupCalls.push(opts);
        return opts.groupId ?? ++nextGroupId;
      },
    },
    tabGroups: {
      update: async (groupId, props) => {
        updateGroupCalls.push({ groupId, props });
        return { id: groupId, ...props };
      },
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: async () => ({}),
      onDetach: { addListener: () => {} },
    },
    alarms: {
      create: () => {},
      onAlarm: { addListener: () => {} },
    },
    commands: {
      onCommand: { addListener: () => {} },
    },
  };

  const ctrl = createExtensionController({ chromeApi: fakeChrome, pingIntervalMs: 0 });
  await ctrl.start();
  try {
    // Create two background tabs -> should share the same AGY Tab Group (collapsed=true)
    for (const [reqId, url] of [['req-1', 'https://a.example'], ['req-2', 'https://b.example']]) {
      for (const fn of portListeners.message) {
        await fn({ type: 'request', requestId: reqId, operation: 'tab.create', arguments: { url, active: false } });
      }
    }
    await new Promise((r) => setTimeout(r, 10));

    const res1 = nativeMessages.find((m) => m.requestId === 'req-1');
    const res2 = nativeMessages.find((m) => m.requestId === 'req-2');
    assert.equal(res1?.data?.groupId, 701);
    assert.equal(res2?.data?.groupId, 701);
    assert.equal(groupCalls.length, 2);
    assert.equal(groupCalls[1].groupId, 701);
    assert.equal(updateGroupCalls[0]?.props?.title, 'AGY');
    assert.equal(updateGroupCalls[0]?.props?.collapsed, true);
  } finally {
    ctrl.dispose();
  }
});

test('P2 browser_batch: validates schema, runs multi-step macro + finalSnapshot, and fails fast on RED password field', async () => {
  const bad = validateBrowserToolArgs('browser_batch', { tabId: 1, steps: [{ op: 'click' }] });
  assert.equal(bad.ok, false);

  const okVal = validateBrowserToolArgs('browser_batch', {
    tabId: 1,
    slotId: 'slot-1',
    steps: [
      { op: 'fill', ref: '@r1:2', value: 'hello' },
      { op: 'click', ref: '@r1:3' },
      { op: 'wait', ms: 100 },
    ],
  });
  assert.equal(okVal.ok, true);

  const executed = [];
  const broker = createAutomationBroker({
    stateDir: makeTmpDir(),
    enableIpc: false,
    autoApproveBrowserAmber: true,
    browserAdapter: {
      async inspectTarget(op, args) {
        if (args.ref === '@r1:99') {
          return { url: 'https://example.com/login', inputType: 'password', role: 'textbox' };
        }
        return { url: 'https://example.com/form', inputType: 'text', role: 'textbox' };
      },
      async execute(op, args) {
        executed.push({ op, args });
        if (op === 'browser_observe') {
          return { ok: true, outcome: RESULT_OUTCOMES.VERIFIED, data: { docRev: '2', nodes: [] } };
        }
        return { ok: true, outcome: RESULT_OUTCOMES.VERIFIED, data: { op } };
      },
    },
  });

  // 1. Happy path: 3 steps + auto finalObserve
  const batchOk = await broker.executeOperation({
    operation: 'browser_batch',
    arguments: {
      tabId: 1,
      slotId: 'slot-1',
      steps: [
        { op: 'fill', ref: '@r1:2', value: 'hello' },
        { op: 'click', ref: '@r1:3' },
        { op: 'wait', ms: 10 },
      ],
    },
  });
  assert.equal(batchOk.ok, true);
  assert.equal(batchOk.completedSteps.length, 3);
  assert.ok(batchOk.finalSnapshot);

  // 2. Fail-fast on RED password field (step index 1): step index 2 must NOT run!
  executed.length = 0;
  const batchRed = await broker.executeOperation({
    operation: 'browser_batch',
    arguments: {
      tabId: 1,
      slotId: 'slot-1',
      steps: [
        { op: 'fill', ref: '@r1:2', value: 'user@example.com' },
        { op: 'fill', ref: '@r1:99', value: 'secret' },
        { op: 'click', ref: '@r1:3' },
      ],
    },
  });
  assert.equal(batchRed.ok, false);
  assert.equal(batchRed.outcome, RESULT_OUTCOMES.TAKEOVER_REQUIRED);
  assert.equal(batchRed.stoppedAtIndex, 1);
  assert.equal(batchRed.completedSteps.length, 1);
  assert.equal(executed.length, 1, 'Step 2 after RED password step must never execute');

  // 3. Default manual approval mode (autoApproveBrowserAmber: false) MUST still detect RED password field via inspectTarget
  const manualBroker = createAutomationBroker({
    stateDir: makeTmpDir(),
    enableIpc: false,
    autoApproveBrowserAmber: false,
    browserAdapter: {
      async inspectTarget(_op, args) {
        if (args.ref === '@r1:99') return { url: 'https://example.com/login', inputType: 'password', role: 'textbox' };
        return { url: 'https://example.com/form', inputType: 'text', role: 'textbox' };
      },
      async execute(op) {
        if (op === 'browser_observe') return { ok: false, outcome: RESULT_OUTCOMES.REFUSED, errorCode: 'tab_closed' };
        return { ok: true, outcome: RESULT_OUTCOMES.VERIFIED, data: { op } };
      },
    },
  });
  const manualRed = await manualBroker.executeOperation({
    operation: 'browser_batch',
    arguments: {
      tabId: 1,
      slotId: 'slot-1',
      steps: [{ op: 'fill', ref: '@r1:99', value: 'secret' }],
    },
  });
  assert.equal(manualRed.ok, false);
  assert.equal(manualRed.outcome, RESULT_OUTCOMES.TAKEOVER_REQUIRED);

  // 3b. Real createBrowserAdapter + manual mode: AX snapshot omits inputType (Chinese label "密码"), DOM.describeNode returns type=password -> RED takeover!
  const realAdapter = createBrowserAdapter({
    slotManager: {
      async launchSlot() { return { ok: true, id: 's-dom', wsUrl: 'ws://127.0.0.1:19222' }; },
      onSlotStopped() {},
      touchSlot() {},
      setSlotBusy() {},
    },
    createSlotCdpClient: async () => ({
      isDefaultTransport: true,
      async tabOp() { return { ok: true, data: { tabId: 1, url: 'https://example.com/signin' } }; },
      async sendCdp({ method }) {
        if (method === 'Accessibility.getFullAXTree') {
          return {
            ok: true,
            data: {
              nodes: [{ nodeId: '10', backendDOMNodeId: 10, role: { value: 'textbox' }, name: { value: '密码' } }],
            },
          };
        }
        if (method === 'DOM.describeNode') {
          return { ok: true, data: { node: { attributes: ['type', 'password', 'name', 'pwd'] } } };
        }
        return { ok: true, data: {} };
      },
      close() {},
    }),
  });
  const realManualBroker = createAutomationBroker({
    stateDir: makeTmpDir(),
    enableIpc: false,
    autoApproveBrowserAmber: false,
    browserAdapter: {
      inspectTarget: (op, args, ctx) => realAdapter.inspectTarget(op, args, ctx),
      execute: (op, args, ctx) => realAdapter.execute(op.startsWith('browser_') ? op.slice(8) : op, args, ctx),
    },
  });
  const obsReal = await realManualBroker.executeOperation({
    operation: 'browser_observe',
    arguments: { slotId: 's-dom', tabId: 1 },
  });
  assert.equal(obsReal.ok, true);
  const pwRef = obsReal.data?.items?.[0]?.ref;
  assert.ok(pwRef);
  const domRed = await realManualBroker.executeOperation({
    operation: 'browser_batch',
    arguments: {
      slotId: 's-dom',
      tabId: 1,
      steps: [{ op: 'fill', ref: pwRef, value: 's3cr3t' }],
    },
  });
  assert.equal(domRed.ok, false);
  assert.equal(domRed.outcome, RESULT_OUTCOMES.TAKEOVER_REQUIRED);

  // 4. finalObserve failure MUST NOT be swallowed as VERIFIED
  const obsFailBroker = createAutomationBroker({
    stateDir: makeTmpDir(),
    enableIpc: false,
    autoApproveBrowserAmber: true,
    browserAdapter: {
      async inspectTarget() { return { url: 'https://example.com/form', inputType: 'text', role: 'textbox' }; },
      async execute(op) {
        if (op === 'browser_observe') return { ok: false, outcome: RESULT_OUTCOMES.REFUSED, errorCode: 'tab_closed' };
        return { ok: true, outcome: RESULT_OUTCOMES.VERIFIED, data: { op } };
      },
    },
  });
  const obsFailRes = await obsFailBroker.executeOperation({
    operation: 'browser_batch',
    arguments: {
      tabId: 1,
      slotId: 'slot-1',
      steps: [{ op: 'click', ref: '@r1:2' }],
    },
  });
  assert.equal(obsFailRes.ok, false);
  assert.equal(obsFailRes.outcome, RESULT_OUTCOMES.REFUSED);
  assert.equal(obsFailRes.stoppedAtIndex, 1);

  // 5. Prefs schema sanitizes new slot fields cleanly
  const slots = sanitizeBrowserSlots([
    { id: 's1', mode: 'headed', engine: 'lightpanda', idleTimeoutMs: 60_000 },
    { id: 's2', mode: 'invalid', engine: 'bad', idleTimeoutMs: 99_999_999 },
  ]);
  assert.equal(slots[0].mode, 'headed');
  assert.equal(slots[0].engine, 'lightpanda');
  assert.equal(slots[0].idleTimeoutMs, 60_000);
  assert.equal(slots[1].mode, 'headless');
  assert.equal(slots[1].engine, 'auto');
  assert.equal(slots[1].idleTimeoutMs, 3_600_000);
  assert.equal(DEFAULT_IDLE_TIMEOUT_MS, 300_000);
});

test('P0 browserSlots.delete awaits waitForSlotStopped before rmSync', async () => {
  const dir = makeTmpDir();
  const slotDir = path.join(dir, 'browser-slots', 'del-1');
  fs.mkdirSync(slotDir, { recursive: true });
  fs.writeFileSync(path.join(slotDir, 'slot.json'), JSON.stringify({ id: 'del-1', alias: 'del-1' }));

  const order = [];
  let resolveStop;
  const stopPromise = new Promise((r) => { resolveStop = r; });
  const fakeSlotMgr = {
    slotsRoot: path.join(dir, 'browser-slots'),
    stopSlot: () => { order.push('stopSlot'); return true; },
    waitForSlotStopped: () => stopPromise.then(() => { order.push('stopResolved'); }),
    listSlots: () => [],
  };
  const wrappedFs = {
    ...fs,
    existsSync: (p) => fs.existsSync(p),
    rmSync: (p, opts) => { order.push('rmSync'); return fs.rmSync(p, opts); },
  };
  try {
    const deletePromise = handleAutomationRpc('automation.browserSlots.delete', { id: 'del-1' }, {
      stateDir: dir,
      broker: { slotManager: fakeSlotMgr },
      fsImpl: wrappedFs,
      loadPrefs: () => ({}),
      savePrefs: async () => {},
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(order, ['stopSlot'], 'rmSync must wait until stopSlot process-tree cleanup resolves');
    resolveStop();
    const res = await deletePromise;
    assert.equal(res.ok, true);
    assert.deepEqual(order, ['stopSlot', 'stopResolved', 'rmSync']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0/P2 patches: anti-throttling Chrome args, browser_key text validation, CDP sequence, and RED focused password guard', async () => {
  // 1. T1 slot launch includes all 3 Chromium background anti-throttling flags
  const dir = makeTmpDir();
  const capturedArgs = [];
  try {
    const fakeChrome = path.join(dir, 'chrome');
    fs.writeFileSync(fakeChrome, '#!/bin/sh\n', { mode: 0o755 });
    const mgr = createSlotManager({
      appDataDir: dir,
      chromeBinary: fakeChrome,
      spawnImpl: (_exe, args) => {
        capturedArgs.push(...args);
        const slotDir = path.join(dir, 'browser-slots', 'throttle-1');
        fs.writeFileSync(path.join(slotDir, 'DevToolsActivePort'), '19333\n/devtools/browser/test\n');
        return { pid: 88123, kill: () => {}, once: () => {} };
      },
      inspectPidPort: async ({ pid, port, slotDir }) => ({
        pid,
        ownsPort: port === 19333,
        executablePath: fakeChrome,
        userDataDir: slotDir,
      }),
    });
    mgr.createSlot({ id: 'throttle-1', mode: 'headed' });
    const res = await mgr.launchSlot('throttle-1');
    assert.equal(res.ok, true);
    assert.ok(capturedArgs.includes('--disable-background-timer-throttling'));
    assert.ok(capturedArgs.includes('--disable-backgrounding-occluded-windows'));
    assert.ok(capturedArgs.includes('--disable-renderer-backgrounding'));
    mgr.stopSlot('throttle-1');
    mgr.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 2. browser_key schema enforces mutual exclusivity of key vs text & 1024-char cap
  assert.equal(validateBrowserToolArgs('browser_key', { tabId: 1 }).ok, false);
  assert.equal(validateBrowserToolArgs('browser_key', { tabId: 1, key: 'Enter', text: 'hi' }).ok, false);
  assert.equal(validateBrowserToolArgs('browser_key', { tabId: 1, text: 'a'.repeat(1025) }).ok, false);
  assert.equal(validateBrowserToolArgs('browser_key', { tabId: 1, text: 'echo "hi!"\n' }).ok, true);

  // 3. buildCdpTextSequence encodes ASCII, shifted symbols, Enter/Tab via dispatchKeyEvent & non-ASCII via insertText
  const seq = buildCdpTextSequence('a!\t\n中');
  assert.ok(seq.some((c) => c.method === 'Input.dispatchKeyEvent' && c.params.key === 'a' && c.params.code === 'KeyA'));
  assert.ok(seq.some((c) => c.method === 'Input.dispatchKeyEvent' && c.params.key === '!' && c.params.code === 'Digit1' && c.params.modifiers === 8));
  assert.ok(seq.some((c) => c.method === 'Input.dispatchKeyEvent' && c.params.key === 'Tab'));
  assert.ok(seq.some((c) => c.method === 'Input.dispatchKeyEvent' && c.params.key === 'Enter'));
  assert.ok(seq.some((c) => c.method === 'Input.insertText' && c.params.text === '中'));

  // 4. browser_key({ text }) blocks focused password input with RED takeover even in manual approval mode (zero Runtime.evaluate!)
  const sentMethods = [];
  let focusedType = 'password';
  let currentUrl = 'https://vnc.example.test/console';
  const keyAdapter = createBrowserAdapter({
    slotManager: {
      async launchSlot() { return { ok: true, id: 's-key', wsUrl: 'ws://127.0.0.1:19222' }; },
      onSlotStopped() {},
      touchSlot() {},
      setSlotBusy() {},
    },
    createSlotCdpClient: async () => ({
      isDefaultTransport: true,
      async tabOp() { return { ok: true, data: { tabId: 1 } }; },
      async sendCdp({ method, params }) {
        sentMethods.push({ method, params });
        // Simulate Tab shifting focus from username -> password, or compose -> Send button
        if (method === 'Input.dispatchKeyEvent' && params?.type === 'keyUp' && params?.key === 'Tab') {
          if (focusedType === 'username') focusedType = 'password';
          else if (focusedType === 'compose') focusedType = 'send_button';
        }
        if (method === 'Accessibility.getFullAXTree') {
          const roleVal = focusedType === 'canvas' ? 'canvas' : (focusedType === 'send_button' ? 'button' : 'textbox');
          const nameVal = focusedType === 'canvas'
            ? 'noVNC'
            : (focusedType === 'username' ? 'Username' : (focusedType === 'compose' ? 'Message' : (focusedType === 'send_button' ? 'Send' : '密码')));
          return {
            ok: true,
            data: {
              nodes: [
                {
                  nodeId: '1',
                  role: { value: 'RootWebArea' },
                  name: { value: 'Console' },
                  properties: [{ name: 'url', value: { value: currentUrl } }],
                },
                {
                  nodeId: '20',
                  backendDOMNodeId: 20,
                  role: { value: roleVal },
                  name: { value: nameVal },
                  properties: [{ name: 'focused', value: { value: true } }],
                },
              ],
            },
          };
        }
        if (method === 'DOM.describeNode') {
          const typeVal = focusedType === 'password' ? 'password' : 'text';
          return {
            ok: true,
            data: { node: { attributes: focusedType === 'canvas' ? ['role', 'application'] : ['type', typeVal] } },
          };
        }
        return { ok: true, data: {} };
      },
      close() {},
    }),
  });
  const keyBroker = createAutomationBroker({
    stateDir: makeTmpDir(),
    enableIpc: false,
    autoApproveBrowserAmber: false,
    browserAdapter: {
      inspectTarget: (op, args, ctx) => keyAdapter.inspectTarget(op, args, ctx),
      execute: (op, args, ctx) => keyAdapter.execute(op.startsWith('browser_') ? op.slice(8) : op, args, ctx),
    },
  });

  const redKey = await keyBroker.executeOperation({
    operation: 'browser_key',
    arguments: { slotId: 's-key', tabId: 1, text: 'secret123' },
  });
  assert.equal(redKey.ok, false);
  assert.equal(redKey.outcome, RESULT_OUTCOMES.TAKEOVER_REQUIRED);
  assert.equal(sentMethods.some((m) => m.method === 'Input.dispatchKeyEvent'), false);
  assert.equal(sentMethods.some((m) => m.method === 'Runtime.evaluate'), false);

  // 5. Focused Canvas (noVNC) allows browser_key({ text }) and dispatches native key events without echoing raw text
  focusedType = 'canvas';
  sentMethods.length = 0;
  const autoKeyBroker = createAutomationBroker({
    stateDir: makeTmpDir(),
    enableIpc: false,
    autoApproveBrowserAmber: true,
    browserAdapter: {
      inspectTarget: (op, args, ctx) => keyAdapter.inspectTarget(op, args, ctx),
      execute: (op, args, ctx) => keyAdapter.execute(op.startsWith('browser_') ? op.slice(8) : op, args, ctx),
    },
  });
  const okKey = await autoKeyBroker.executeOperation({
    operation: 'browser_key',
    arguments: { slotId: 's-key', tabId: 1, text: 'ls -la\n' },
  });
  assert.equal(okKey.ok, true);
  assert.equal(okKey.outcome, RESULT_OUTCOMES.VERIFIED);
  assert.equal(okKey.data?.typedLength, 7);
  assert.equal(okKey.data?.text, undefined);
  assert.ok(sentMethods.filter((m) => m.method === 'Input.dispatchKeyEvent').length >= 14);

  // 6. Mid-text Tab shifting focus from username -> password MUST pause task (PAUSED_TAKEOVER), return ok:false, and block subsequent ops
  focusedType = 'username';
  sentMethods.length = 0;
  const tabTask = autoKeyBroker.grants.createTask({ taskId: 'task-tab-shift', tier: 'browser' }).task;
  const tabShiftRes = await autoKeyBroker.executeOperation({
    operation: 'browser_key',
    taskId: tabTask.taskId,
    taskGen: tabTask.taskGen,
    arguments: { slotId: 's-key', tabId: 1, text: 'alice\tsecret' },
  });
  assert.equal(tabShiftRes.ok, false);
  assert.equal(tabShiftRes.outcome, RESULT_OUTCOMES.TAKEOVER_REQUIRED);
  assert.equal(tabShiftRes.requiresBlackout, true);
  assert.equal(autoKeyBroker.grants.getTask(tabTask.taskId)?.state, 'PAUSED_TAKEOVER');
  assert.equal(
    sentMethods.some((m) => m.method === 'Input.dispatchKeyEvent' && m.params?.key === 's'),
    false,
    'Characters after Tab into password field must never be dispatched',
  );
  const blockedFollowup = await autoKeyBroker.executeOperation({
    operation: 'browser_key',
    taskId: tabTask.taskId,
    taskGen: tabTask.taskGen,
    arguments: { slotId: 's-key', tabId: 1, key: 'Enter' },
  });
  assert.equal(blockedFollowup.ok, false);

  // 7. Page redirected to protected payment host (PayPal) after observing ordinary site MUST trigger RED via live RootWebArea URL
  focusedType = 'username';
  currentUrl = 'https://example.com/start';
  await autoKeyBroker.executeOperation({ operation: 'browser_observe', arguments: { slotId: 's-key', tabId: 2 } });
  currentUrl = 'https://www.paypal.com/signin';
  sentMethods.length = 0;
  const paypalRes = await autoKeyBroker.executeOperation({
    operation: 'browser_key',
    arguments: { slotId: 's-key', tabId: 2, text: 'alice@example.com' },
  });
  assert.equal(paypalRes.ok, false);
  assert.equal(paypalRes.outcome, RESULT_OUTCOMES.TAKEOVER_REQUIRED);
  assert.equal(sentMethods.some((m) => m.method === 'Input.dispatchKeyEvent'), false);

  // 8. Cached scope.url MUST NOT be trusted if fresh AX response omits live URL (fail-closed TARGET_STALE)
  focusedType = 'username';
  currentUrl = 'https://example.com/start';
  await autoKeyBroker.executeOperation({ operation: 'browser_observe', arguments: { slotId: 's-key', tabId: 3 } });
  currentUrl = '';
  sentMethods.length = 0;
  const missingUrlRes = await autoKeyBroker.executeOperation({
    operation: 'browser_key',
    arguments: { slotId: 's-key', tabId: 3, text: 'hello' },
  });
  assert.equal(missingUrlRes.ok, false);
  assert.equal(missingUrlRes.outcome, RESULT_OUTCOMES.STALE);
  assert.equal(missingUrlRes.code || missingUrlRes.errorCode, ERROR_CODES.TARGET_STALE);
  assert.equal(sentMethods.some((m) => m.method === 'Input.dispatchKeyEvent'), false);

  // 9. Mid-text Tab shifting focus to AMBER_CONSEQUENTIAL "Send" button MUST halt before dispatching Enter
  focusedType = 'compose';
  currentUrl = 'https://example.com/compose';
  sentMethods.length = 0;
  const tabSendRes = await autoKeyBroker.executeOperation({
    operation: 'browser_key',
    arguments: { slotId: 's-key', tabId: 4, text: 'x\t\n' },
  });
  assert.equal(tabSendRes.outcome, RESULT_OUTCOMES.STALE);
  assert.equal(sentMethods.some((m) => m.method === 'Input.dispatchKeyEvent' && m.params?.key === 'Enter'), false);

  // 10. Mid-text Enter with trailing characters stops right after Enter so next call re-inspects post-submit DOM
  focusedType = 'username';
  currentUrl = 'https://example.com/step1';
  sentMethods.length = 0;
  const midEnterRes = await autoKeyBroker.executeOperation({
    operation: 'browser_key',
    arguments: { slotId: 's-key', tabId: 5, text: 'alice\nsecret' },
  });
  assert.equal(midEnterRes.ok, true);
  assert.equal(midEnterRes.data?.stoppedAt, 'enter');
  assert.equal(midEnterRes.data?.typedLength, 6);
  assert.equal(midEnterRes.data?.remainingChars, 6);
  assert.equal(sentMethods.some((m) => m.method === 'Input.dispatchKeyEvent' && m.params?.key === 's'), false);
});

test('P0 runtime-binaries win32 zip extraction: uses PowerShell ZipFile on non-ASCII paths and falls back when tar.exe fails', async () => {
  const baseDir = makeTmpDir('agy-win32-chs-');
  const asciiParent = /[^\x00-\x7F]/.test(os.tmpdir()) ? fs.mkdtempSync(path.join(process.cwd(), '.tmp-win32-chs-')) : baseDir;
  const nonAsciiStateDir = path.join(baseDir, '用户-中文', 'anti-claude');
  const asciiStateDir = path.join(asciiParent, 'ascii-user', 'anti-claude');
  fs.mkdirSync(nonAsciiStateDir, { recursive: true });
  fs.mkdirSync(asciiStateDir, { recursive: true });

  const fakeManifest = {
    channels: {
      Stable: {
        version: '146.0.7680.177',
        downloads: {
          'chrome-headless-shell': [
            { platform: 'win64', url: 'https://example.invalid/chs-win64.zip' },
          ],
        },
      },
    },
  };
  const fakeFetch = async (url) => {
    if (String(url).endsWith('.json')) {
      return { ok: true, status: 200, json: async () => fakeManifest };
    }
    return { ok: true, status: 200, arrayBuffer: async () => Buffer.from('PK\x03\x04fakezip') };
  };

  try {
    // 1. Non-ASCII stateDir skips tar.exe directly and uses powershell.exe ZipFile::ExtractToDirectory
    const nonAsciiCalls = [];
    const resNonAscii = await installRuntimeBinary({
      engine: 'chrome-headless-shell',
      stateDir: nonAsciiStateDir,
      platform: 'win32',
      arch: 'x64',
      fetchImpl: fakeFetch,
      execFileImpl: (cmd, args, opts, cb) => {
        nonAsciiCalls.push({ cmd, args });
        const cmdText = args.join(' ');
        const match = /ExtractToDirectory\('[^']+', '([^']+)'\)/.exec(cmdText);
        assert.ok(match, 'expected ExtractToDirectory target dir');
        const outDir = path.join(match[1], 'chrome-headless-shell-win64');
        fs.mkdirSync(outDir, { recursive: true });
        fs.writeFileSync(path.join(outDir, 'chrome-headless-shell.exe'), 'MZ');
        cb(null, '', '');
      },
    });
    assert.equal(resNonAscii.ok, true);
    assert.equal(nonAsciiCalls.length, 1);
    assert.equal(nonAsciiCalls[0].cmd, 'powershell.exe');
    assert.equal(path.basename(resNonAscii.exePath), 'chrome-headless-shell.exe');
    const statusAfter = getRuntimeStatus({ stateDir: nonAsciiStateDir, platform: 'win32', arch: 'x64', env: { PATH: '' } });
    assert.equal(statusAfter.runtimes['chrome-headless-shell'].ok, true);

    // 2. ASCII stateDir tries tar.exe first and falls back to powershell.exe on tar failure
    const asciiCalls = [];
    const resAscii = await installRuntimeBinary({
      engine: 'chrome-headless-shell',
      stateDir: asciiStateDir,
      platform: 'win32',
      arch: 'x64',
      fetchImpl: fakeFetch,
      execFileImpl: (cmd, args, opts, cb) => {
        asciiCalls.push(cmd);
        if (cmd === 'tar.exe') {
          cb(new Error('tar failed'));
          return;
        }
        const match = /ExtractToDirectory\('[^']+', '([^']+)'\)/.exec(args.join(' '));
        assert.ok(match);
        const outDir = path.join(match[1], 'chrome-headless-shell-win64');
        fs.mkdirSync(outDir, { recursive: true });
        fs.writeFileSync(path.join(outDir, 'chrome-headless-shell.exe'), 'MZ');
        cb(null, '', '');
      },
    });
    assert.equal(resAscii.ok, true);
    assert.deepEqual(asciiCalls, ['tar.exe', 'powershell.exe']);
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
    if (asciiParent !== baseDir) fs.rmSync(asciiParent, { recursive: true, force: true });
  }
});
