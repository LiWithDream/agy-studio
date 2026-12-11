import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { makeTempDir } from './helpers/tmp.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const {
  VALUE_TAKING_PROXY_FLAGS,
  canStartCdpBootstrap,
  decideBootstrapAutoRelaunchAction,
  execFileResult,
  filterLaunchExtraArgs,
  hasRecentConversationWalActivity,
  removeFileQuietly,
  sleep,
  startCdpBootstrapLoop,
  waitForCdpRelaunchReady,
  waitPortAndSync,
} = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'cdp-bootstrap-shared.mjs')).href);

const {
  HOST_IDENTITY_PROBE_EXPR,
  attachTarget,
  fetchTargets,
  getOriginKey,
  isAllowedOrigin,
  isAntigravityFallbackPort,
} = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'cdp-attach.mjs')).href);

const {
  attachedTargets,
  runtimeState,
  skippedNonHostTargets,
  targetThemeModes,
} = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'env.mjs')).href);

const { rebuildBundleIfNeeded } = await import(
  pathToFileURL(path.join(REPO, 'core', 'daemon', 'prefs-bundle.mjs')).href
);

const winSvc = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'win-service.mjs')).href);

function waitFor(pred, timeoutMs = 2000, stepMs = 10) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const check = () => {
      try {
        if (pred()) return resolve();
      } catch (err) {
        return reject(err);
      }
      if (Date.now() >= deadline) return reject(new Error('waitFor_timeout'));
      setTimeout(check, stepMs);
    };
    check();
  });
}

function buildAsarBuffer(headerObj, payloadBuf = Buffer.alloc(0)) {
  const jsonBuf = Buffer.from(JSON.stringify(headerObj), 'utf8');
  const paddedJsonLen = Math.ceil(jsonBuf.length / 4) * 4;
  const headerPickleSize = 8 + paddedJsonLen;
  const header = Buffer.alloc(16 + paddedJsonLen);
  header.writeUInt32LE(4, 0);
  header.writeUInt32LE(headerPickleSize, 4);
  header.writeUInt32LE(headerPickleSize - 4, 8);
  header.writeUInt32LE(jsonBuf.length, 12);
  jsonBuf.copy(header, 16);
  return Buffer.concat([header, payloadBuf]);
}

function createFakeFs(initialFiles = {}) {
  const files = new Map();
  const dirs = new Set();
  for (const [k, v] of Object.entries(initialFiles)) {
    files.set(k, v);
  }
  return {
    files,
    dirs,
    existsSync(p) {
      return files.has(p) || dirs.has(p);
    },
    mkdirSync(p) {
      dirs.add(p);
    },
    writeFileSync(p, content) {
      files.set(p, Buffer.isBuffer(content) ? content : String(content));
    },
    readFileSync(p) {
      if (!files.has(p)) {
        const err = new Error(`ENOENT: ${p}`);
        err.code = 'ENOENT';
        throw err;
      }
      const val = files.get(p);
      return Buffer.isBuffer(val) ? val.toString('utf8') : val;
    },
    rmSync(p) {
      files.delete(p);
      dirs.delete(p);
    },
    readdirSync(p) {
      const prefix = p.endsWith('\\') || p.endsWith('/') ? p : `${p}\\`;
      const names = new Set();
      for (const k of [...files.keys(), ...dirs]) {
        if (k.startsWith(prefix)) {
          const rest = k.slice(prefix.length).split(/[\\/]/)[0];
          if (rest) names.add(rest);
        }
      }
      return [...names].map((name) => ({ name, isDirectory: () => true }));
    },
  };
}

class FakeCdpSocket extends EventTarget {
  static OPEN = 1;
  static CLOSED = 3;
  constructor(url, behavior = {}) {
    super();
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    this.closedCount = 0;
    this._behavior = behavior;
    if (behavior.throwOnCtor) {
      throw new Error('ctor_failed');
    }
    if (behavior.emitErrorBeforeOpen) {
      queueMicrotask(() => this.dispatchEvent(new Event('error')));
    } else if (behavior.emitCloseBeforeOpen) {
      queueMicrotask(() => this.dispatchEvent(new Event('close')));
    } else if (!behavior.hangOpen) {
      queueMicrotask(() => {
        if (this.readyState === FakeCdpSocket.CLOSED) return;
        this.readyState = FakeCdpSocket.OPEN;
        this.dispatchEvent(new Event('open'));
      });
    }
  }
  emitEvent(method, params) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ method, params }) }));
  }
  emitRaw(data) {
    this.dispatchEvent(new MessageEvent('message', { data }));
  }
  send(raw) {
    if (this._behavior.throwOnSend) throw new Error('send_failed');
    const msg = JSON.parse(raw);
    this.sent.push(msg);
    const reply = (result = {}, extra = {}) => {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: msg.id, result, ...extra }) }));
    };
    if (typeof this._behavior.onSend === 'function') {
      this._behavior.onSend(msg, reply, this);
      return;
    }
    queueMicrotask(() => {
      if (msg.method === 'Page.getFrameTree') {
        reply({ frameTree: { frame: { id: 'f-main' } } });
      } else if (msg.method === 'Runtime.enable') {
        this.emitEvent('Runtime.executionContextCreated', {
          context: { id: 10, origin: 'https://127.0.0.1:60000', auxData: { frameId: 'f-main', isDefault: true } },
        });
        reply({});
      } else if (msg.method === 'Runtime.evaluate' && String(msg.params?.expression).includes("return 'swarm'")) {
        reply({ result: { value: 'host' } });
      } else if (msg.method === 'Page.addScriptToEvaluateOnNewDocument') {
        reply({ identifier: `doc-${msg.id}` });
      } else {
        reply({ result: { value: 'dark' } });
      }
    });
  }
  close() {
    if (this.readyState === FakeCdpSocket.CLOSED) return;
    this.readyState = FakeCdpSocket.CLOSED;
    this.closedCount += 1;
    this.dispatchEvent(new Event('close'));
  }
}

// ============================================================================
// 1. core/daemon/cdp-bootstrap-shared.mjs
// ============================================================================

test('cdp-bootstrap-shared: helpers, filterLaunchExtraArgs, WAL activity & decision table', async (t) => {
  const dir = makeTempDir('agy-cdp-shared-', t);
  const existingFile = path.join(dir, 'workspace-file.txt');
  fs.writeFileSync(existingFile, 'ok', 'utf8');

  await sleep(1);
  removeFileQuietly(path.join(dir, 'nonexistent-file'));
  const rmTarget = path.join(dir, 'to-remove.tmp');
  fs.writeFileSync(rmTarget, 'bye', 'utf8');
  removeFileQuietly(rmTarget);
  assert.equal(fs.existsSync(rmTarget), false);

  const okExec = await execFileResult(process.execPath, ['-e', 'process.stdout.write("pong")'], { timeout: 5000 });
  assert.equal(okExec.err, null);
  assert.equal(okExec.stdout, 'pong');
  const badExec = await execFileResult(process.execPath, ['-e', 'process.exit(2)'], { timeout: 5000 });
  assert.ok(badExec.err);

  assert.equal(canStartCdpBootstrap('darwin', { currentPlatform: 'darwin', runOnce: false, noCdpBootstrap: false }), true);
  assert.equal(canStartCdpBootstrap('win32', { currentPlatform: 'darwin', runOnce: false, noCdpBootstrap: false }), false);
  assert.equal(canStartCdpBootstrap('darwin', { currentPlatform: 'darwin', runOnce: true, noCdpBootstrap: false }), false);
  assert.equal(canStartCdpBootstrap('darwin', { currentPlatform: 'darwin', runOnce: false, noCdpBootstrap: true }), false);

  assert.equal(VALUE_TAKING_PROXY_FLAGS.has('--proxy-server'), true);

  const parsed = filterLaunchExtraArgs(
    [
      '',
      '-psn_0_12345',
      '--remote-debugging-port=9222',
      '--remote-debugging-port',
      '9333',
      '--proxy-server',
      'http://127.0.0.1:7890',
      '--proxy-bypass-list',
      '--disable-gpu',
      existingFile,
      'unknown-bare-token',
    ],
    { skipMacPsn: true }
  );
  assert.deepEqual(parsed.extraArgs, ['--proxy-server', 'http://127.0.0.1:7890', '--proxy-bypass-list', '--disable-gpu', existingFile]);
  assert.equal(parsed.hasCustomProfile, false);
  assert.equal(parsed.hasAmbiguousArgs, true);

  const winParsed = filterLaunchExtraArgs(
    ['--REMOTE-DEBUGGING-PORT=0', '--USER-DATA-DIR=C:\\Prof', '--PROXY-PAC-URL', 'http://127.0.0.1/pac'],
    { caseInsensitive: true }
  );
  assert.equal(winParsed.hasCustomProfile, true);
  assert.deepEqual(winParsed.extraArgs, ['--PROXY-PAC-URL', 'http://127.0.0.1/pac']);

  // WAL activity detection
  const convDir = path.join(dir, 'conversations');
  assert.equal(hasRecentConversationWalActivity(convDir, 5000), false);
  fs.mkdirSync(convDir, { recursive: true });
  fs.writeFileSync(path.join(convDir, 'ignore.txt'), 'abc', 'utf8');
  fs.writeFileSync(path.join(convDir, 'empty.db-wal'), '', 'utf8');
  assert.equal(hasRecentConversationWalActivity(convDir, 5000), false);
  const walFile = path.join(convDir, 'active.db-wal');
  fs.writeFileSync(walFile, 'wal-bytes', 'utf8');
  const oldTime = new Date(Date.now() - 60000);
  fs.utimesSync(walFile, oldTime, oldTime);
  assert.equal(hasRecentConversationWalActivity(convDir, 5000), false);
  const freshTime = new Date();
  fs.utimesSync(walFile, freshTime, freshTime);
  assert.equal(hasRecentConversationWalActivity(convDir, 5000), true);

  // decideBootstrapAutoRelaunchAction matrix
  assert.deepEqual(decideBootstrapAutoRelaunchAction({ enabled: false }), {
    action: 'skip_poll', delayMs: 15000, reason: 'disabled',
  });
  assert.deepEqual(decideBootstrapAutoRelaunchAction({ attachedCount: 1 }), {
    action: 'skip_poll', delayMs: 15000, reason: 'already_attached',
  });
  assert.deepEqual(decideBootstrapAutoRelaunchAction({ autoRelaunch: false, port: 0 }), {
    action: 'skip_poll', delayMs: 6000, reason: 'auto_relaunch_disabled_no_port',
  });
  assert.deepEqual(decideBootstrapAutoRelaunchAction({ autoRelaunch: true, port: 0 }), {
    action: 'probe', delayMs: null, reason: 'ready',
  });
  assert.deepEqual(decideBootstrapAutoRelaunchAction({ port: 9222, procs: [{ hasCdp: true }] }), {
    action: 'attach', delayMs: null, reason: 'cdp_ready',
  });
  assert.deepEqual(decideBootstrapAutoRelaunchAction({ port: 0, procs: [{ hasCdp: true }] }), {
    action: 'noop', delayMs: null, reason: 'cdp_present',
  });
  assert.deepEqual(decideBootstrapAutoRelaunchAction({ autoRelaunch: false, port: 9222, procs: [{ hasCdp: false }] }), {
    action: 'skip_relaunch', delayMs: 6000, reason: 'auto_relaunch_disabled',
  });
  assert.deepEqual(decideBootstrapAutoRelaunchAction({ autoRelaunch: true, port: 0, procs: [{ hasCdp: false }] }), {
    action: 'check_relaunch', delayMs: null, reason: 'relaunch_eligible',
  });
});

test('cdp-bootstrap-shared: waitForCdpRelaunchReady & waitPortAndSync cover all branches deterministically', async (t) => {
  const dir = makeTempDir('agy-cdp-wait-', t);
  const prevSyncFn = runtimeState.syncFn;
  t.after(() => {
    runtimeState.syncFn = prevSyncFn;
  });

  // 1. exit_timeout
  let clock = 1000;
  const sleepClock = async (ms) => { clock += ms; };
  const exitTimeoutRes = await waitForCdpRelaunchReady({
    targetPid: 999,
    isProcessAlive: () => true,
    listMainProcs: async () => [],
    hasLock: () => false,
    onLockFree: async () => ({ relaunched: true }),
    onLockTimeout: async () => ({ relaunched: false }),
    nowFn: () => clock,
    sleepFn: sleepClock,
    exitTimeoutMs: 250,
    pollMs: 100,
  });
  assert.deepEqual(exitTimeoutRes, { relaunched: false, reason: 'exit_timeout' });

  // 2. replaced_by_other_instance
  let aliveTicks = 0;
  const replacedRes = await waitForCdpRelaunchReady({
    targetPid: 999,
    isProcessAlive: () => ++aliveTicks < 2,
    listMainProcs: async () => [{ pid: 1001 }],
    hasLock: () => false,
    onLockFree: async () => ({ relaunched: true }),
    onLockTimeout: async () => ({ relaunched: false }),
    nowFn: () => clock,
    sleepFn: sleepClock,
    initialSettleMs: 50,
  });
  assert.deepEqual(replacedRes, { relaunched: false, reason: 'replaced_by_other_instance' });

  // 3. onLockFree
  let lockTicks = 0;
  const freeRes = await waitForCdpRelaunchReady({
    targetPid: 999,
    isProcessAlive: () => false,
    listMainProcs: async () => [],
    hasLock: () => ++lockTicks < 2,
    onLockFree: async () => ({ relaunched: true, via: 'free' }),
    onLockTimeout: async () => ({ relaunched: false }),
    nowFn: () => clock,
    sleepFn: sleepClock,
    initialSettleMs: 0,
  });
  assert.deepEqual(freeRes, { relaunched: true, via: 'free' });

  // 4. onLockTimeout
  const lockTimeoutRes = await waitForCdpRelaunchReady({
    targetPid: 999,
    isProcessAlive: () => false,
    listMainProcs: async () => [],
    hasLock: () => true,
    onLockFree: async () => ({ relaunched: true }),
    onLockTimeout: async () => ({ relaunched: false, reason: 'lock_timeout' }),
    nowFn: () => clock,
    sleepFn: sleepClock,
    lockTimeoutMs: 200,
    pollMs: 100,
  });
  assert.deepEqual(lockTimeoutRes, { relaunched: false, reason: 'lock_timeout' });

  // waitPortAndSync: immediate and retry paths
  const portFile = path.join(dir, 'DevToolsActivePort');
  let syncCalls = 0;
  runtimeState.syncFn = async () => { syncCalls += 1; };

  // retry path: file appears after first tick (generous retry budget for loaded Windows CI)
  waitPortAndSync(portFile, 50, 15);
  setTimeout(() => fs.writeFileSync(portFile, '9222\n/devtools/browser/abc\n', 'utf8'), 15);
  await waitFor(() => syncCalls >= 1, 2000, 10);
  assert.equal(syncCalls, 1);

  // immediate hit path
  waitPortAndSync(portFile, 2, 10);
  assert.equal(syncCalls, 2);

  // exhausted tries
  waitPortAndSync(path.join(dir, 'missing-port'), 0, 10);
  assert.equal(syncCalls, 2);
});

test('cdp-bootstrap-shared Bug #1: startCdpBootstrapLoop recovers busy=false after async rejection & sync throw and covers relaunch flows', async (t) => {
  const dir = makeTempDir('agy-cdp-loop-', t);
  const convDir = path.join(dir, 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  const intentFile = path.join(dir, 'relaunch-intent.json');
  const portFile = path.join(dir, 'DevToolsActivePort');

  const prevSyncFn = runtimeState.syncFn;
  const prevShuttingDown = runtimeState.shuttingDown;
  const prevActiveRelaunch = runtimeState.activeRelaunchPromise;
  const loops = [];
  t.after(() => {
    for (const l of loops) l?.stop?.();
    runtimeState.syncFn = prevSyncFn;
    runtimeState.shuttingDown = prevShuttingDown;
    runtimeState.activeRelaunchPromise = prevActiveRelaunch;
    runtimeState.wakeTestBootstrap = null;
    attachedTargets.clear();
  });

  runtimeState.shuttingDown = false;
  attachedTargets.clear();

  // Mismatched platform returns null
  assert.equal(
    startCdpBootstrapLoop({
      platform: 'win32',
      currentPlatform: 'darwin',
      portFile,
      queryMainProcs: async () => [],
      emptyDelays: [10, 20, 30],
      activePollDelayMs: 10,
      getYoungCandidateDelay: () => null,
      prepareCandidate: async () => ({}),
      stopProcess: async () => true,
      waitAndRelaunch: async () => ({ relaunched: true }),
    }),
    null
  );

  // Bug #1 regression: queryMainProcs rejects on poll 1, throws synchronously on poll 2, then succeeds on poll 3!
  let pollCount = 0;
  let syncCalls = 0;
  runtimeState.syncFn = async () => { syncCalls += 1; };
  let clock = 100_000;

  const loop1 = startCdpBootstrapLoop({
    platform: 'darwin',
    currentPlatform: 'darwin',
    portFile,
    intentFile,
    conversationsDir: convDir,
    nowFn: () => clock,
    activeConfigFn: () => ({ enabled: true, autoRelaunch: true }),
    rebuildBundleFn: () => {},
    readPortFn: () => 9222,
    emptyDelays: [10, 15, 20],
    activePollDelayMs: 10,
    wakeRuntimeKey: 'wakeTestBootstrap',
    queryMainProcs: () => {
      pollCount += 1;
      if (pollCount === 1) return Promise.reject(new Error('transient_ps_failure'));
      if (pollCount === 2) throw new Error('sync_ps_failure');
      if (pollCount <= 7) return Promise.resolve([]); // exercises emptyStreak 1..5 -> emptyDelays[0,1,2]
      return Promise.resolve([{ pid: 500, hasCdp: true, age: 5 }]); // triggers postDecision 'attach'
    },
    getYoungCandidateDelay: () => null,
    prepareCandidate: async () => ({}),
    stopProcess: async () => true,
    waitAndRelaunch: async () => ({ relaunched: true }),
  });
  loops.push(loop1);

  await waitFor(() => pollCount >= 8 && syncCalls >= 1, 2000, 10);
  assert.ok(pollCount >= 8, `loop must recover from both async reject & sync throw (polls=${pollCount})`);
  assert.ok(syncCalls >= 1, 'CDP attach sync must fire after recovering from errors');
  assert.equal(typeof runtimeState.wakeTestBootstrap, 'function');
  runtimeState.wakeTestBootstrap();
  loop1.stop();
  assert.equal(runtimeState.wakeTestBootstrap, null);

  // Intent recovery + full candidate decision branches (win32 labels, custom profile, young, WAL, stopFailed, relaunch failure & success)
  fs.writeFileSync(intentFile, JSON.stringify({ platform: 'win32', startedAt: clock - 1000, extraArgs: ['--flag'] }), 'utf8');
  const recovered = [];
  const stopFailedPids = [];
  const relaunchedPids = [];
  let step = 0;
  let cfgState = { enabled: true, autoRelaunch: true };

  // Create fresh WAL file for age > 15 check
  const walPath = path.join(convDir, 'recent.db-wal');
  fs.writeFileSync(walPath, 'active-wal', 'utf8');

  const loop2 = startCdpBootstrapLoop({
    platform: 'win32',
    currentPlatform: 'win32',
    portFile,
    intentFile,
    conversationsDir: convDir,
    nowFn: () => clock,
    activeConfigFn: () => cfgState,
    rebuildBundleFn: () => {},
    readPortFn: () => 0,
    matchIntent: (intent) => intent.platform === 'win32',
    recoverIntent: async (intent, extraArgs) => {
      recovered.push({ intent, extraArgs });
    },
    emptyDelays: [5, 5, 5],
    activePollDelayMs: 5,
    wakeRuntimeKey: 'wakeTestBootstrap',
    queryMainProcs: async () => {
      if (recovered.length === 0) return []; // allow recoverInterruptedRelaunch to run
      step += 1;
      clock += 3000; // avoid 2500ms cooldown between steps
      if (step === 1) return [{ pid: 101, hasCdp: false, age: 40 }]; // age > 35 -> skip
      if (step === 2) return [{ pid: 102, hasCdp: false, age: 5, hasCustomProfile: true }]; // custom profile
      if (step === 3) return [{ pid: 103, hasCdp: false, age: 1 }]; // young candidate
      if (step === 4) return [{ pid: 104, hasCdp: false, age: 20 }]; // age > 15 + recent WAL
      if (step === 5) {
        fs.rmSync(walPath, { force: true });
        return [{ pid: 105, hasCdp: false, age: 5, extraArgs: ['--a'] }]; // stopProcess fails
      }
      if (step === 6) return [{ pid: 106, hasCdp: false, age: 5 }]; // waitAndRelaunch returns false
      if (step === 7) return [{ pid: 107, hasCdp: false, age: 5 }]; // waitAndRelaunch succeeds
      cfgState = { enabled: false, autoRelaunch: false }; // exercises preDecision skip_poll
      return [];
    },
    getYoungCandidateDelay: (age) => (age < 2 ? 10 : null),
    prepareCandidate: async (cand, extraArgs) => ({
      logDetail: `age=${cand.age}s`,
      intentPayload: { platform: 'win32', targetPid: cand.pid, extraArgs },
    }),
    stopProcess: async (pid) => {
      clock += 3000;
      return pid !== 105;
    },
    onStopFailed: (pid) => stopFailedPids.push(pid),
    waitAndRelaunch: async ({ targetPid, isProcessAlive }) => {
      clock += targetPid === 107 ? 50000 : 3000;
      assert.equal(isProcessAlive(process.pid), true);
      assert.equal(isProcessAlive(99999999), false);
      relaunchedPids.push(targetPid);
      return targetPid === 106 ? { relaunched: false, reason: 'lock_timeout' } : { relaunched: true };
    },
  });
  loops.push(loop2);

  // Wake repeatedly while waiting so busy ticks (e.g. slower Windows disk I/O) never miss a one-shot wake
  await waitFor(() => {
    if (step >= 8 && relaunchedPids.includes(107)) return true;
    runtimeState.wakeTestBootstrap?.();
    return false;
  }, 5000, 15);
  loop2.stop();
  assert.equal(recovered.length, 1);
  assert.deepEqual(recovered[0].extraArgs, ['--flag']);
  assert.deepEqual(stopFailedPids, [105]);
  assert.deepEqual(relaunchedPids, [106, 107]);
  assert.equal(fs.existsSync(intentFile), false, 'intent file must be cleaned up after relaunch');
});

// ============================================================================
// 2. core/daemon/cdp-attach.mjs
// ============================================================================

test('cdp-attach: origin guards, HOST_IDENTITY_PROBE_EXPR, fetchTargets & isAntigravityFallbackPort', async (t) => {
  assert.equal(isAllowedOrigin(''), false);
  assert.equal(isAllowedOrigin('about:blank'), false);
  assert.equal(isAllowedOrigin('plugin://swarm--123'), true);
  assert.equal(isAllowedOrigin('vscode-file://vscode-app/index.html'), true);
  assert.equal(isAllowedOrigin('file:///Applications/Antigravity.app/Contents/index.html'), true);
  assert.equal(isAllowedOrigin('file:///C:/antigravity/resources/workbench.html'), true);
  assert.equal(isAllowedOrigin('file:///tmp/jetski'), true);
  assert.equal(isAllowedOrigin('file:///etc/passwd'), false);
  assert.equal(isAllowedOrigin('http://127.0.0.1:9222/index.html'), true);
  assert.equal(isAllowedOrigin('https://localhost:3000/c/abc'), true);
  assert.equal(isAllowedOrigin('https://example.com/'), false);
  assert.equal(isAllowedOrigin('not a url'), false);

  assert.equal(getOriginKey('https://127.0.0.1:9222/path?x=1'), 'https://127.0.0.1:9222');
  assert.equal(getOriginKey('not-a-url'), 'not-a-url');

  // Evaluate HOST_IDENTITY_PROBE_EXPR across all host identity cases
  const runProbe = (ctx) => vm.runInNewContext(HOST_IDENTITY_PROBE_EXPR, ctx);
  assert.equal(runProbe({ window: { location: { protocol: 'plugin:', hostname: 'swarm--abc' } } }), 'swarm');
  assert.equal(runProbe({ window: { location: { protocol: 'vscode-file:' } } }), 'host');
  assert.equal(
    runProbe({ window: { location: { protocol: 'file:', href: 'file:///Applications/Antigravity.app/index.html' } } }),
    'host'
  );
  assert.equal(
    runProbe({ window: { location: { protocol: 'http:' } }, navigator: { userAgent: 'Mozilla/5.0 Chrome/120' }, document: { readyState: 'complete' } }),
    'non_host'
  );
  const winHost = { location: { protocol: 'http:' } };
  const en = Object.freeze({ getZoomLevel: Object.keys, setTitleBarOverlay: Math.max, openExternal: Date.now });
  Object.defineProperty(winHost, 'electronNative', { value: en, writable: false, configurable: false });
  assert.equal(
    runProbe({ window: winHost, navigator: { userAgent: 'Electron/33.0' }, document: { readyState: 'complete' } }),
    'host'
  );
  assert.equal(
    runProbe({ window: { location: { protocol: 'http:' } }, navigator: { userAgent: 'Electron/33.0' }, document: { readyState: 'loading' } }),
    'loading'
  );

  // Real local HTTP server for fetchTargets & isAntigravityFallbackPort
  let mode = 'antigravity';
  const srv = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      if (mode === 'err') { res.writeHead(500); return res.end('err'); }
      if (mode === 'non-array') { res.writeHead(200); return res.end('{"not":"array"}'); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify([{ id: 'p1', type: 'page', url: 'https://127.0.0.1:1/' }]));
    }
    if (req.url === '/json/version') {
      if (mode === 'err') { res.writeHead(500); return res.end('err'); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (mode === 'chrome') return res.end(JSON.stringify({ Browser: 'Chrome/120', 'User-Agent': 'Chrome/120' }));
      return res.end(JSON.stringify({ Browser: 'Electron/33.2', 'User-Agent': 'Antigravity/2.0' }));
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => srv.close(resolve)));
  const { port } = srv.address();

  const okList = await fetchTargets(port);
  assert.equal(okList.ok, true);
  assert.equal(okList.targets.length, 1);
  assert.equal(await isAntigravityFallbackPort(port), true);

  mode = 'non-array';
  assert.deepEqual(await fetchTargets(port), { ok: true, targets: [] });

  mode = 'chrome';
  assert.equal(await isAntigravityFallbackPort(port), false);

  mode = 'err';
  assert.deepEqual(await fetchTargets(port), { ok: false, targets: [] });
  assert.equal(await isAntigravityFallbackPort(port), false);
});

test('cdp-attach Bug #2: bounded reverifyAfterNavigation retries, timer cleanup, and idempotent onHostTargetClosed', async (t) => {
  rebuildBundleIfNeeded();
  const prevClosed = runtimeState.onHostTargetClosed;
  const prevInjected = runtimeState.onHostTargetInjected;
  const prevWake = runtimeState.wakeMacBootstrap;
  t.after(() => {
    runtimeState.onHostTargetClosed = prevClosed;
    runtimeState.onHostTargetInjected = prevInjected;
    runtimeState.wakeMacBootstrap = prevWake;
    for (const [, e] of attachedTargets.entries()) {
      try { e.ws.close(); } catch {}
    }
    attachedTargets.clear();
    skippedNonHostTargets.clear();
    targetThemeModes.clear();
  });

  attachedTargets.clear();
  skippedNonHostTargets.clear();
  targetThemeModes.clear();

  // Case A: Bug #2A — stuck 'loading' after navigation must stop after maxReverifyRetries & close ws (never infinite loop!)
  let loadingProbes = 0;
  let navStarted = false;
  let closedEvents = [];
  let wakeCalls = 0;
  runtimeState.onHostTargetClosed = (entry) => closedEvents.push(entry.id);
  runtimeState.wakeMacBootstrap = () => { wakeCalls += 1; };

  const socketsA = [];
  class StuckLoadingSocket extends FakeCdpSocket {
    constructor(url) {
      super(url, {
        onSend(msg, reply, sock) {
          queueMicrotask(() => {
            if (msg.method === 'Page.getFrameTree') reply({ frameTree: { frame: { id: 'f-1' } } });
            else if (msg.method === 'Runtime.enable') {
              sock.emitEvent('Runtime.executionContextCreated', {
                context: { id: 1, origin: 'https://127.0.0.1:60000', auxData: { frameId: 'f-1', isDefault: true } },
              });
              reply({});
            } else if (msg.method === 'Runtime.evaluate' && String(msg.params?.expression).includes("return 'swarm'")) {
              if (navStarted) {
                loadingProbes += 1;
                reply({ result: { value: 'loading' } });
              } else {
                reply({ result: { value: 'host' } });
              }
            } else {
              reply({ result: { value: 'dark' } });
            }
          });
        },
      });
      socketsA.push(this);
    }
  }

  const pageA = {
    id: 'page-stuck-loading',
    type: 'page',
    url: 'https://127.0.0.1:60000/c/11111111-1111-1111-1111-111111111111',
    webSocketDebuggerUrl: 'ws://localhost:60000/devtools/page/stuck',
  };
  await attachTarget(pageA, { conversationsDir: os.tmpdir() }, {
    WebSocket: StuckLoadingSocket,
    maxReverifyRetries: 2,
    reverifyNavDelayMs: 5,
    reverifyRetryDelayMs: 5,
    probeLoadingDelayMs: 1,
  });
  assert.equal(attachedTargets.has(pageA.id), true);

  // Trigger navigation + simultaneously emit executionContextsCleared; then wait for bounded retry exhaustion to close ws!
  navStarted = true;
  socketsA[0].emitEvent('Page.frameNavigated', { frame: { id: 'f-1', url: 'https://127.0.0.1:60000/c/22222222-2222-2222-2222-222222222222' } });
  socketsA[0].emitEvent('Runtime.executionContextsCleared', {});

  await waitFor(() => socketsA[0].closedCount === 1 && !attachedTargets.has(pageA.id), 1500, 10);
  // 1 initial attempt + 2 retries = 3 reverify calls * 3 inner probeHostKind attempts = 9 probes exactly!
  assert.equal(loadingProbes, 9, `expected bounded 9 loading probes, got ${loadingProbes}`);
  // Bug #2B: Navigation revoke + executionContextsCleared + ws.close MUST fire onHostTargetClosed EXACTLY ONCE!
  assert.deepEqual(closedEvents, [pageA.id], 'onHostTargetClosed must be idempotent across nav + close');
  assert.equal(wakeCalls, 1, 'wakeMacBootstrap should run when last target closes');

  // Ensure no further timers fire after close
  await sleep(30);
  assert.equal(loadingProbes, 9, 'reverify timer must stay cleared after disconnect');

  // Case B: Navigation succeeds (session gen 2) -> subsequent close fires onHostTargetClosed ONCE MORE (total 2 for 2 sessions)
  closedEvents = [];
  const socketsB = [];
  let allowReconfirm = true;
  class ReconfirmSocket extends FakeCdpSocket {
    constructor(url) {
      super(url, {
        onSend(msg, reply, sock) {
          queueMicrotask(() => {
            if (msg.method === 'Page.getFrameTree') reply({ frameTree: { frame: { id: 'f-2' } } });
            else if (msg.method === 'Runtime.enable') {
              sock.emitEvent('Runtime.executionContextCreated', {
                context: { id: 20, origin: 'https://127.0.0.1:60000', auxData: { frameId: 'f-2', isDefault: true } },
              });
              reply({});
            } else if (msg.method === 'Runtime.evaluate' && String(msg.params?.expression).includes("return 'swarm'")) {
              reply({ result: { value: allowReconfirm ? 'host' : 'non_host' } });
            } else {
              reply({ result: { value: 'light' } });
            }
          });
        },
      });
      socketsB.push(this);
    }
  }

  const pageB = {
    id: 'page-reconfirm',
    type: 'page',
    url: 'https://127.0.0.1:60000/home',
    webSocketDebuggerUrl: 'ws://127.0.0.1:60000/devtools/page/reconfirm',
  };
  await attachTarget(pageB, { conversationsDir: os.tmpdir() }, {
    WebSocket: ReconfirmSocket,
    reverifyNavDelayMs: 5,
    reverifyRetryDelayMs: 5,
    probeLoadingDelayMs: 1,
  });
  const entryB = attachedTargets.get(pageB.id);
  assert.equal(entryB.hostConfirmed, true);

  // Navigate & re-confirm generation 2
  socketsB[0].emitEvent('Page.frameNavigated', { frame: { id: 'f-2', url: 'https://127.0.0.1:60000/next' } });
  assert.equal(closedEvents.length, 1, 'session gen 1 teardown fires once on navigation');
  socketsB[0].emitEvent('Runtime.executionContextCreated', {
    context: { id: 21, origin: 'https://127.0.0.1:60000', auxData: { frameId: 'f-2', isDefault: true } },
  });
  await waitFor(() => entryB.hostConfirmed === true && entryB.trustedContextId === 21, 1000, 5);

  // Now close generation 2 (twice via revoke + ws close) -> must fire exactly once for gen 2!
  entryB.revokeHostAuth();
  socketsB[0].close();
  assert.equal(closedEvents.length, 2, 'session gen 2 teardown fires exactly once despite revoke + close');
});

test('cdp-attach: full lifecycle (inject backoff, iframe theme sync, RPC/metrics bindings, docScript coalescing, errors)', async (t) => {
  rebuildBundleIfNeeded();
  const prevInjected = runtimeState.onHostTargetInjected;
  const prevClosed = runtimeState.onHostTargetClosed;
  t.after(() => {
    runtimeState.onHostTargetInjected = prevInjected;
    runtimeState.onHostTargetClosed = prevClosed;
    for (const [, e] of attachedTargets.entries()) {
      try { e.ws.close(); } catch {}
    }
    attachedTargets.clear();
    skippedNonHostTargets.clear();
    targetThemeModes.clear();
  });

  attachedTargets.clear();
  skippedNonHostTargets.clear();
  targetThemeModes.clear();

  // Edge guards: missing wsUrl, ctor throw, open error/close/timeout, loading/non_host probes
  await attachTarget({ id: 'no-ws', type: 'page', url: 'https://127.0.0.1:1/' }, {});
  await attachTarget(
    { id: 'ctor-err', type: 'page', url: 'https://127.0.0.1:1/', webSocketDebuggerUrl: 'ws://127.0.0.1:1/x' },
    {},
    { WebSocket: class extends FakeCdpSocket { constructor(u) { super(u, { throwOnCtor: true }); } } }
  );
  await attachTarget(
    { id: 'open-timeout', type: 'page', url: 'https://127.0.0.1:1/', webSocketDebuggerUrl: 'ws://127.0.0.1:1/x' },
    {},
    { WebSocket: class extends FakeCdpSocket { constructor(u) { super(u, { hangOpen: true }); } }, openTimeoutMs: 15 }
  );
  await attachTarget(
    { id: 'open-err', type: 'page', url: 'https://127.0.0.1:1/', webSocketDebuggerUrl: 'ws://127.0.0.1:1/x' },
    {},
    { WebSocket: class extends FakeCdpSocket { constructor(u) { super(u, { emitErrorBeforeOpen: true }); } } }
  );
  await attachTarget(
    { id: 'non-host', type: 'page', url: 'https://127.0.0.1:1/nh', webSocketDebuggerUrl: 'ws://127.0.0.1:1/nh' },
    {},
    {
      WebSocket: class extends FakeCdpSocket {
        constructor(u) {
          super(u, {
            onSend(msg, reply) {
              queueMicrotask(() => {
                if (msg.method === 'Runtime.evaluate') reply({ result: { value: 'non_host' } });
                else reply({});
              });
            },
          });
        }
      },
    }
  );
  assert.equal(skippedNonHostTargets.has('non-host'), true);

  await attachTarget(
    { id: 'init-loading', type: 'page', url: 'https://127.0.0.1:1/ld', webSocketDebuggerUrl: 'ws://127.0.0.1:1/ld' },
    {},
    {
      probeLoadingDelayMs: 1,
      WebSocket: class extends FakeCdpSocket {
        constructor(u) {
          super(u, {
            onSend(msg, reply) {
              queueMicrotask(() => {
                if (msg.method === 'Runtime.evaluate') reply({ result: { value: 'loading' } });
                else reply({});
              });
            },
          });
        }
      },
    }
  );
  assert.equal(skippedNonHostTargets.has('init-loading'), false);

  // Full page + iframe session with backoff, docScript coalescing, bindings & navigation rejections
  let now = 50_000;
  let bundleHash = 'hash-v1';
  let failInject = false;
  let probeMounted = true;
  let injectedCount = 0;
  runtimeState.onHostTargetInjected = () => { injectedCount += 1; };

  const pageSockets = [];
  class RichPageSocket extends FakeCdpSocket {
    constructor(url) {
      super(url, {
        onSend(msg, reply, sock) {
          queueMicrotask(() => {
            if (msg.method === 'Page.getFrameTree') reply({ frameTree: { frame: { id: 'f-root' } } });
            else if (msg.method === 'Runtime.enable') {
              sock.emitEvent('Runtime.executionContextCreated', {
                context: { id: 100, origin: 'https://127.0.0.1:60000', auxData: { frameId: 'f-root', isDefault: true } },
              });
              reply({});
            } else if (msg.method === 'Runtime.addBinding' && msg.params?.executionContextId) {
              // Force fallback addBinding without executionContextId
              reply({}, { error: { message: 'unsupported' } });
            } else if (msg.method === 'Page.addScriptToEvaluateOnNewDocument') {
              reply({ identifier: `script-${msg.id}` });
            } else if (msg.method === 'Runtime.evaluate') {
              const expr = String(msg.params?.expression || '');
              if (expr.includes("return 'swarm'")) reply({ result: { value: 'host' } });
              else if (expr === 'window.__ag_watched_cascade_id || ""') {
                reply({ result: { value: '33333333-3333-3333-3333-333333333333' } });
              } else if (expr.startsWith('Boolean(document.getElementById("ag-custom-fonts"))')) {
                reply({ result: { value: probeMounted } });
              } else if (failInject) {
                reply({ exceptionDetails: { text: 'syntax_boom' } });
              } else {
                reply({ result: { value: 'dark' } });
              }
            } else {
              reply({});
            }
          });
        },
      });
      pageSockets.push(this);
    }
  }

  const page = {
    id: 'rich-page',
    type: 'page',
    url: 'https://127.0.0.1:60000/',
    webSocketDebuggerUrl: 'ws://127.0.0.1:60000/devtools/page/rich',
  };
  await attachTarget(page, { conversationsDir: os.tmpdir() }, {
    WebSocket: RichPageSocket,
    now: () => now,
    getBundleHash: () => bundleHash,
    reverifyNavDelayMs: 5,
    probeLoadingDelayMs: 1,
    sendTimeoutMs: 50,
  });
  const entry = attachedTargets.get(page.id);
  assert.equal(entry.hostConfirmed, true);
  assert.equal(targetThemeModes.get(page.id), 'dark');
  assert.equal(injectedCount, 1);

  // Attach child iframe target to verify parent theme resolution & theme broadcast
  const iframeSockets = [];
  class IframeSocket extends FakeCdpSocket {
    constructor(url) {
      super(url);
      iframeSockets.push(this);
    }
  }
  const iframe = {
    id: 'child-iframe',
    type: 'iframe',
    parentId: page.id,
    url: 'plugin://swarm--panel',
    webSocketDebuggerUrl: 'ws://127.0.0.1:60000/devtools/page/iframe',
  };
  await attachTarget(iframe, { conversationsDir: os.tmpdir() }, { WebSocket: IframeSocket });
  assert.equal(attachedTargets.has(iframe.id), true);

  // Coalesced updateNewDocScript
  await Promise.all([entry.updateNewDocScript(), entry.updateNewDocScript()]);
  assert.ok(entry.newDocScriptId);

  // Injection failure backoff + bundle hash reset + DOM unmounted re-inject
  failInject = true;
  assert.equal(await entry.injectNow(), false);
  assert.equal(entry.injectFailCount, 1);
  assert.equal(entry.nextInjectRetryAt, now + 1000);
  // During backoff, checkAndInject returns without calling injectNow
  await entry.checkAndInject(false);
  assert.equal(entry.injectFailCount, 1);
  // Changing bundle hash resets backoff and succeeds when failInject = false
  bundleHash = 'hash-v2';
  failInject = false;
  await entry.checkAndInject(false);
  assert.equal(entry.injectFailCount, 0);
  assert.equal(entry.injectedBundleHash, 'hash-v2');
  // DOM probe returns false -> triggers re-inject
  probeMounted = false;
  await entry.checkAndInject(false);
  assert.ok(injectedCount >= 3);

  // Malformed JSON message + bindings (theme sync, unauthorized RPC, metrics request)
  pageSockets[0].emitRaw('{bad-json');
  pageSockets[0].emitEvent('Runtime.bindingCalled', {
    name: '__agSyncHostThemeMode',
    executionContextId: 100,
    payload: 'light',
  });
  assert.equal(targetThemeModes.get(page.id), 'light');
  assert.ok(
    iframeSockets[0].sent.some((m) => String(m.params?.expression || '').includes('__ag_set_host_theme_mode("light")'))
  );

  // Unauthorized __agProjectRpc resolves unauthorized_context
  pageSockets[0].emitEvent('Runtime.bindingCalled', {
    name: '__agProjectRpc',
    executionContextId: 100,
    payload: JSON.stringify({ reqId: 'r-unauth', token: 'wrong-token', action: 'daemon.status' }),
  });
  assert.ok(
    pageSockets[0].sent.some((m) => String(m.params?.expression || '').includes('unauthorized_context'))
  );

  // Valid __agProjectRpc dispatches through dispatchRpc and resolves back to page
  pageSockets[0].emitEvent('Runtime.bindingCalled', {
    name: '__agProjectRpc',
    executionContextId: 100,
    payload: JSON.stringify({ reqId: 'r-ok', token: entry.rpcToken, action: 'unknown.noop.action' }),
  });
  await waitFor(
    () => pageSockets[0].sent.some((m) => String(m.params?.expression || '').includes('"r-ok"')),
    1000,
    5
  );

  // Valid __agRemoteTapEvent & forged/malformed tap events
  const tapReceived = [];
  const prevTap = runtimeState.onRemoteTapEvent;
  runtimeState.onRemoteTapEvent = (parsed) => tapReceived.push(parsed);
  try {
    pageSockets[0].emitEvent('Runtime.bindingCalled', {
      name: '__agRemoteTapEvent',
      executionContextId: 100,
      payload: '{bad-json',
    });
    pageSockets[0].emitEvent('Runtime.bindingCalled', {
      name: '__agRemoteTapEvent',
      executionContextId: 100,
      payload: JSON.stringify({ token: 'x'.repeat(entry.rpcToken.length), kind: 'bad' }),
    });
    pageSockets[0].emitEvent('Runtime.bindingCalled', {
      name: '__agRemoteTapEvent',
      executionContextId: 100,
      payload: JSON.stringify({ token: entry.rpcToken, kind: 'ok' }),
    });
    assert.equal(tapReceived.length, 1);
    assert.equal(tapReceived[0].kind, 'ok');
  } finally {
    runtimeState.onRemoteTapEvent = prevTap;
  }

  // Valid __agRequestMetrics
  pageSockets[0].emitEvent('Runtime.bindingCalled', {
    name: '__agRequestMetrics',
    executionContextId: 100,
    payload: '44444444-4444-4444-4444-444444444444',
  });
  assert.equal(entry.watchedCascadeId, '44444444-4444-4444-4444-444444444444');

  // isAuthorizedBindingCaller fallback when trustedContextId is null
  entry.trustedContextId = null;
  assert.equal(entry.isAuthorizedBindingCaller(100), true);
  assert.equal(entry.isAuthorizedBindingCaller(999), false);
  entry.trustedContextId = 100;

  // Context destroyed revokes auth
  pageSockets[0].emitEvent('Runtime.executionContextDestroyed', { executionContextId: 100 });
  assert.equal(entry.hostConfirmed, false);

  // Navigating to disallowed origin skips & closes ws
  pageSockets[0].emitEvent('Page.frameNavigated', { frame: { id: 'f-root', url: 'https://evil.example.com/' } });
  await waitFor(() => pageSockets[0].closedCount === 1 && skippedNonHostTargets.has(page.id), 1000, 5);

  // send() on closed socket rejects with ws_not_open
  await assert.rejects(() => entry.send('Runtime.evaluate', {}), /ws_not_open/);

  // readOnly attach + navigation to non_host + send timeout + ws.send sync throw
  let roProbe = 'host';
  let hangNext = false;
  let throwSend = false;
  const roSockets = [];
  class ReadOnlySocket extends FakeCdpSocket {
    constructor(url) {
      super(url, {
        onSend(msg, reply, sock) {
          if (hangNext) return;
          queueMicrotask(() => {
            if (msg.method === 'Page.getFrameTree') reply({ frameTree: { frame: { id: 'f-ro' } } });
            else if (msg.method === 'Runtime.enable') {
              sock.emitEvent('Runtime.executionContextCreated', {
                context: { id: 55, origin: 'https://127.0.0.1:60000', auxData: { frameId: 'f-ro', isDefault: true } },
              });
              reply({});
            } else if (msg.method === 'Runtime.evaluate' && String(msg.params?.expression).includes("return 'swarm'")) {
              reply({ result: { value: roProbe } });
            } else {
              reply({});
            }
          });
        },
      });
      const origSend = this.send.bind(this);
      this.send = (raw) => {
        if (throwSend) throw new Error('ws_write_boom');
        return origSend(raw);
      };
      roSockets.push(this);
    }
  }
  const roPage = {
    id: 'ro-page',
    type: 'page',
    url: 'https://127.0.0.1:60000/ro',
    webSocketDebuggerUrl: 'ws://127.0.0.1:60000/devtools/page/ro',
  };
  await attachTarget(roPage, { conversationsDir: os.tmpdir() }, {
    WebSocket: ReadOnlySocket,
    readOnly: true,
    reverifyNavDelayMs: 5,
    probeLoadingDelayMs: 1,
    sendTimeoutMs: 25,
  });
  const roEntry = attachedTargets.get(roPage.id);
  assert.equal(roEntry.hostConfirmed, true);
  assert.equal(roEntry.rpcToken, '');

  hangNext = true;
  await assert.rejects(() => roEntry.send('Page.noop', {}, 20), /cdp_timeout:Page\.noop/);
  hangNext = false;

  throwSend = true;
  await assert.rejects(() => roEntry.send('Page.noop', {}), /ws_write_boom/);
  throwSend = false;

  // Navigation to non_host skips & closes ws
  roProbe = 'non_host';
  roSockets[0].emitEvent('Page.frameNavigated', { frame: { id: 'f-ro', url: 'https://127.0.0.1:60000/other' } });
  await waitFor(() => roSockets[0].closedCount === 1 && skippedNonHostTargets.has(roPage.id), 1000, 5);
});

// ============================================================================
// 3. core/daemon/win-service.mjs
// ============================================================================

test('win-service Bug #3A: decodeVbsExpr & parseWinStartupVbs preserve literal & in Windows paths, quotes & Chr/ChrW', () => {
  // Direct decodeVbsExpr coverage
  assert.equal(
    winSvc.decodeVbsExpr('"C:\\Users\\R&D\\node.exe" & " " & Chr(34) & "A""&""B" & ChrW( 20013 ) & Chr(38)'),
    'C:\\Users\\R&D\\node.exe "A"&"B中&'
  );
  assert.equal(winSvc.decodeVbsExpr('""'), '');
  assert.equal(winSvc.decodeVbsExpr('""""'), '"');
  assert.equal(winSvc.decodeVbsExpr('"a"&"b"'), 'ab');

  // Full buildWinStartupVbs -> parseWinStartupVbs round-trip with &, spaces, apostrophe, CJK & astral emoji
  const nodePath = 'C:\\Users\\R&D\\Program Files\\nodejs\\node.exe';
  const daemonScript = "C:\\Users\\Tom & Jerry's\\测试🚀\\agy-studio\\core\\daemon.mjs";
  const userDir = 'C:\\Users\\A & B\\anti-claude\\user';
  const vbs = winSvc.buildWinStartupVbs(nodePath, daemonScript, userDir);
  const parsed = winSvc.parseWinStartupVbs(vbs);
  assert.deepEqual(parsed, { nodePath, scriptPath: daemonScript, userDir });

  // conhost.exe --headless wrapper & malformed VBS
  const conhostVbs = 'sh.Run """C:\\Windows\\System32\\conhost.exe"" --headless ""C:\\R&D\\node.exe"" ""C:\\R&D\\daemon.mjs"" --user-dir ""C:\\R&D\\u""", 0, False';
  assert.deepEqual(winSvc.parseWinStartupVbs(conhostVbs), {
    nodePath: 'C:\\R&D\\node.exe',
    scriptPath: 'C:\\R&D\\daemon.mjs',
    userDir: 'C:\\R&D\\u',
  });
  assert.deepEqual(winSvc.parseWinStartupVbs('not a vbs file'), { nodePath: null, scriptPath: null, userDir: null });
});

test('win-service Bug #3B: TOCTOU ENOENT/EBUSY on pidFile does not crash inspectWinCoreDaemon or stopWinDaemonGracefully', () => {
  const pidFile = 'C:\\Users\\R&D\\state\\daemon.pid';
  const stopFile = 'C:\\Users\\R&D\\state\\daemon-stop.signal';
  const vbsPath = 'C:\\Users\\R&D\\Startup\\Anti-Claude-Daemon.vbs';
  const metaFile = 'C:\\Users\\R&D\\state\\win-daemon-meta.json';

  const makeToctouFs = (code) => ({
    existsSync: (p) => p === pidFile,
    readFileSync: () => {
      const err = new Error(`${code}: vanished`);
      err.code = code;
      throw err;
    },
    rmSync: () => {},
  });

  // inspectWinCoreDaemon with ENOENT & EBUSY TOCTOU
  for (const code of ['ENOENT', 'EBUSY']) {
    const info = winSvc.inspectWinCoreDaemon({
      pidFile,
      metaFile,
      vbsPath,
      fsImpl: makeToctouFs(code),
      execFileSyncFn: () => { throw new Error('no task'); },
    });
    assert.equal(info.pid, null);
    assert.equal(info.running, false);
    assert.equal(info.installed, false);
  }

  // stopWinDaemonGracefully with ENOENT TOCTOU
  const stopRes = winSvc.stopWinDaemonGracefully({
    pidFile,
    stopFile,
    fsImpl: makeToctouFs('ENOENT'),
    isMatchingPidFn: () => true,
    sleepFn: () => {},
  });
  assert.deepEqual(stopRes, { stopped: false });
});

test('win-service: ASAR parsing, Squirrel discovery, stableWinNodePath, XML, proxy reg & CIM', (t) => {
  const dir = makeTempDir('agy-win-svc-', t);

  // XML escape/unescape & Scheduled Task XML round-trip with &, ', ", <, >
  assert.equal(winSvc.xmlEscape(`a&b<c>d"e'f`), 'a&amp;b&lt;c&gt;d&quot;e&apos;f');
  assert.equal(winSvc.encodeUtf16LeWithBom('hi').subarray(0, 2).toString('hex'), 'fffe');
  assert.equal(winSvc.psSingleQuote("O'Reilly"), "'O''Reilly'");
  assert.equal(winSvc.getCurrentWinUserId({ USERDOMAIN: 'CORP', USERNAME: 'alice' }), 'CORP\\alice');
  assert.equal(winSvc.getCurrentWinUserId({ USERNAME: 'bob' }), 'bob');
  assert.ok(winSvc.getWinStartupVbsPath('C:\\Users\\u', { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }).includes('Anti-Claude-Daemon.vbs'));
  assert.ok(winSvc.getWinShortcutPath('C:\\Users\\u', { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }).includes('.lnk'));

  const taskXml = winSvc.buildWinScheduledTaskXml({
    nodePath: 'C:\\R&D\\node.exe',
    daemonScript: 'C:\\R&D\\core\\daemon.mjs',
    userDir: "C:\\R&D\\Tom's\\user",
    userId: 'CORP\\R&D',
  });
  assert.deepEqual(winSvc.parseWinScheduledTaskXml(taskXml), {
    nodePath: 'C:\\R&D\\node.exe',
    scriptPath: 'C:\\R&D\\core\\daemon.mjs',
    userDir: "C:\\R&D\\Tom's\\user",
  });
  assert.deepEqual(winSvc.parseWinScheduledTaskXml('<Task/>'), { nodePath: null, scriptPath: null, userDir: null });

  // readVersionFromAsar: packed, unpacked, corrupt magic, truncated, missing pkg
  const packedPkg = Buffer.from(JSON.stringify({ name: 'antigravity', version: '2.40.1' }), 'utf8');
  const packedAsar = path.join(dir, 'packed.asar');
  fs.writeFileSync(
    packedAsar,
    buildAsarBuffer({ files: { 'package.json': { offset: '0', size: packedPkg.length } } }, packedPkg)
  );
  assert.equal(winSvc.readVersionFromAsar(packedAsar), '2.40.1');

  const unpackedAsar = path.join(dir, 'unpacked.asar');
  fs.writeFileSync(unpackedAsar, buildAsarBuffer({ files: { 'package.json': { unpacked: true } } }));
  fs.mkdirSync(`${unpackedAsar}.unpacked`, { recursive: true });
  fs.writeFileSync(path.join(`${unpackedAsar}.unpacked`, 'package.json'), JSON.stringify({ version: '2.41.0' }), 'utf8');
  assert.equal(winSvc.readVersionFromAsar(unpackedAsar), '2.41.0');

  const badMagic = path.join(dir, 'bad.asar');
  fs.writeFileSync(badMagic, Buffer.alloc(32, 0xff));
  assert.equal(winSvc.readVersionFromAsar(badMagic), null);
  assert.equal(winSvc.readVersionFromAsar(path.join(dir, 'missing.asar')), null);

  // Squirrel version discovery & fingerprint (real temp dirs with & in path — NTFS legal!)
  const localDir = path.join(dir, 'R&D Local');
  const sqRoot = path.join(localDir, 'Antigravity');
  for (const ver of ['app-2.2.0', 'app-2.10.1']) {
    const resDir = path.join(sqRoot, ver, 'resources');
    fs.mkdirSync(resDir, { recursive: true });
    fs.writeFileSync(path.join(sqRoot, ver, 'Antigravity.exe'), 'mz', 'utf8');
    fs.writeFileSync(path.join(resDir, 'app.asar'), 'asar-content', 'utf8');
  }
  const foundExe = winSvc.findWinAntigravityDesktopExe({ home: dir, env: { LOCALAPPDATA: localDir } });
  assert.ok(foundExe.includes('app-2.10.1'), `expected newest squirrel app-2.10.1, got ${foundExe}`);
  const fp = winSvc.getWinAntigravityFingerprint({ home: dir, env: { LOCALAPPDATA: localDir } });
  assert.equal(fp.version, '2.10.1');
  assert.equal(
    winSvc.getWinAntigravityFingerprint({ home: path.join(dir, 'empty'), env: { LOCALAPPDATA: path.join(dir, 'empty') } }).asarSig,
    'missing'
  );

  // stableWinNodePath: Volta shim, fnm_multishells, NVM_SYMLINK realpath match
  assert.equal(
    winSvc.stableWinNodePath('C:\\Users\\u\\AppData\\Local\\Volta\\tools\\image\\node\\22.0.0\\node.exe', {
      env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
      existsSync: (p) => p.endsWith('Volta\\bin\\node.exe'),
    }),
    'C:\\Users\\u\\AppData\\Local\\Volta\\bin\\node.exe'
  );
  assert.equal(
    winSvc.stableWinNodePath('C:\\Users\\u\\AppData\\Local\\fnm_multishells\\123\\node.exe', {
      env: {},
      realpathSync: () => 'C:\\Users\\u\\fnm\\node-versions\\v22\\node.exe',
    }),
    'C:\\Users\\u\\fnm\\node-versions\\v22\\node.exe'
  );
  assert.equal(
    winSvc.stableWinNodePath('C:\\nvm\\v22\\node.exe', {
      env: { NVM_SYMLINK: 'C:\\Program Files\\nodejs' },
      existsSync: (p) => p === 'C:\\Program Files\\nodejs\\node.exe',
      realpathSync: () => 'C:\\nvm\\v22\\node.exe',
    }),
    'C:\\Program Files\\nodejs\\node.exe'
  );

  // Proxy diagnostics & CIM create
  const multiProxy = winSvc.parseWinInternetSettingsReg([
    '    ProxyEnable    REG_DWORD    0x1',
    '    ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7890;socks=127.0.0.1:7891',
    '    AutoConfigURL    REG_SZ    http://127.0.0.1:7890/pac.js',
  ].join('\r\n'));
  assert.deepEqual(multiProxy, {
    httpEnabled: true,
    httpsEnabled: true,
    socksEnabled: true,
    pacEnabled: true,
    proxyServer: 'http=127.0.0.1:7890;https=127.0.0.1:7890;socks=127.0.0.1:7891',
    pacUrl: 'http://127.0.0.1:7890/pac.js',
  });
  const globalProxy = winSvc.collectWinProxyDiagnostics({
    execFileSyncFn: () => 'ProxyEnable REG_DWORD 1\nProxyServer REG_SZ 127.0.0.1:8080\n',
  });
  assert.equal(globalProxy.httpEnabled, true);
  assert.equal(globalProxy.httpsEnabled, true);
  assert.equal(winSvc.collectWinProxyDiagnostics({ execFileSyncFn: () => { throw new Error('reg_fail'); } }), null);

  assert.equal(winSvc.runWindowsCimCreate('cmd', 'C:\\', { spawnSyncFn: () => ({ status: 0 }) }), true);
  assert.equal(winSvc.runWindowsCimCreate('cmd', 'C:\\', { spawnSyncFn: () => ({ status: 1 }) }), false);
});

test('win-service: ensureWinCoreDaemon, disableWinCoreDaemon, inspectWinCoreDaemon, stopWinDaemonGracefully & shortcuts', () => {
  const base = 'C:\\Users\\R&D';
  const pidFile = `${base}\\state\\daemon.pid`;
  const stopFile = `${base}\\state\\daemon-stop.signal`;
  const metaFile = `${base}\\state\\win-daemon-meta.json`;
  const vbsPath = `${base}\\Startup\\Anti-Claude-Daemon.vbs`;
  const shortcutPath = `${base}\\Programs\\Antigravity (AGY Studio).lnk`;
  const nodePath = `${base}\\node.exe`;
  const daemonScript = `${base}\\repo\\core\\daemon.mjs`;
  const userDir = `${base}\\user`;
  const stateDir = `${base}\\state`;

  // 1. ensureWinCoreDaemon skipped when noLaunchd=true
  assert.deepEqual(winSvc.ensureWinCoreDaemon({ noLaunchd: true }), { ok: true, skipped: 'launchd_disabled' });

  // 2. Host fs safety check on non-win32
  if (process.platform !== 'win32') {
    assert.throws(
      () => winSvc.ensureWinStudioShortcut({ exePath: 'C:\\App\\Antigravity.exe', shortcutPath }),
      /Refusing to write Windows path/
    );
  }

  // 3. Shortcut helpers (disabled, success, failure, remove)
  const fsMem = createFakeFs({ [nodePath]: 'bin', [daemonScript]: 'js' });
  assert.equal(winSvc.ensureWinStudioShortcut({ exePath: '', enabled: true, fsImpl: fsMem }).ok, false);
  const scOk = winSvc.ensureWinStudioShortcut({
    exePath: 'C:\\App\\Antigravity.exe',
    shortcutPath,
    fsImpl: fsMem,
    execFileSyncFn: () => { fsMem.writeFileSync(shortcutPath, 'lnk'); return ''; },
  });
  assert.equal(scOk.ok, true);
  assert.equal(winSvc.removeWinStudioShortcut({ shortcutPath, fsImpl: fsMem }).removed, true);
  assert.equal(winSvc.removeWinStudioShortcut({ shortcutPath, fsImpl: fsMem }).removed, false);
  const scFail = winSvc.ensureWinStudioShortcut({
    exePath: 'C:\\App\\Antigravity.exe',
    shortcutPath,
    fsImpl: fsMem,
    execFileSyncFn: () => { throw new Error('ps_blocked'); },
  });
  assert.equal(scFail.ok, false);
  assert.match(scFail.reason, /ps_blocked/);

  // 4. ensureWinCoreDaemon schtasks path (existing VBS removed, PID appears after /Run)
  fsMem.writeFileSync(vbsPath, 'old-vbs');
  const schCalls = [];
  const resSch = winSvc.ensureWinCoreDaemon({
    nodePath,
    daemonScript,
    userDir,
    stateDir,
    pidFile,
    stopFile,
    metaFile,
    vbsPath,
    shortcutPath,
    createShortcut: false,
    waitPidTimeoutMs: 50,
    fsImpl: fsMem,
    sleepFn: () => {},
    isMatchingPidFn: (p) => p === 7777,
    execFileSyncFn: (cmd, args) => {
      schCalls.push([cmd, args[0]]);
      if (args[0] === '/Run') fsMem.writeFileSync(pidFile, '7777\n');
      return '';
    },
  });
  assert.equal(resSch.ok, true);
  assert.equal(resSch.mode, 'schtasks');
  assert.equal(resSch.pid, 7777);
  assert.equal(fsMem.existsSync(vbsPath), false);
  assert.ok(schCalls.some(([, op]) => op === '/Create'));
  assert.ok(schCalls.some(([, op]) => op === '/Run'));

  // inspectWinCoreDaemon repairs OEM \uFFFD mojibake using win-daemon-meta.json!
  const mojibakeXml = winSvc.buildWinScheduledTaskXml({
    nodePath: 'C:\\Users\\\uFFFD\\node.exe',
    daemonScript: 'C:\\Users\\\uFFFD\\repo\\core\\daemon.mjs',
    userDir: 'C:\\Users\\\uFFFD\\user',
  });
  const inspectedSch = winSvc.inspectWinCoreDaemon({
    pidFile,
    metaFile,
    vbsPath,
    fsImpl: fsMem,
    isMatchingPidFn: (p) => p === 7777,
    execFileSyncFn: () => mojibakeXml,
  });
  assert.equal(inspectedSch.installed, true);
  assert.equal(inspectedSch.mode, 'schtasks');
  assert.equal(inspectedSch.running, true);
  assert.equal(inspectedSch.pid, 7777);
  assert.equal(inspectedSch.nodePath, nodePath);
  assert.equal(inspectedSch.scriptPath, daemonScript);

  // 5. ensureWinCoreDaemon VBS fallback path + inspectWinCoreDaemon VBS path with literal '&'
  let spawnedCount = 0;
  const resVbs = winSvc.ensureWinCoreDaemon({
    nodePath,
    daemonScript,
    userDir,
    stateDir,
    pidFile,
    stopFile,
    metaFile,
    vbsPath,
    shortcutPath,
    createShortcut: false,
    fsImpl: fsMem,
    sleepFn: () => {},
    isMatchingPidFn: () => false,
    spawnDetachedFn: () => { spawnedCount += 1; return 8888; },
    execFileSyncFn: () => { throw new Error('Access denied'); },
  });
  assert.equal(resVbs.ok, true);
  assert.equal(resVbs.mode, 'vbs');
  assert.equal(resVbs.pid, 8888);
  assert.equal(spawnedCount, 1);

  const inspectedVbs = winSvc.inspectWinCoreDaemon({
    pidFile,
    metaFile,
    vbsPath,
    fsImpl: fsMem,
    isMatchingPidFn: () => false,
    execFileSyncFn: () => { throw new Error('no task'); },
  });
  assert.equal(inspectedVbs.installed, true);
  assert.equal(inspectedVbs.mode, 'vbs');
  assert.equal(inspectedVbs.nodePath, nodePath);
  assert.equal(inspectedVbs.scriptPath, daemonScript);

  // 6. stopWinDaemonGracefully SIGTERM fallback & disableWinCoreDaemon (deterministic fake clock, zero busy-spin)
  fsMem.writeFileSync(pidFile, '9090\n');
  let killed = null;
  let stopClock = 1000;
  let sleepCalls = 0;
  const stopFallback = winSvc.stopWinDaemonGracefully({
    pidFile,
    stopFile,
    timeoutMs: 200,
    fsImpl: fsMem,
    isMatchingPidFn: (p) => p === 9090,
    killFn: (p, sig) => { killed = [p, sig]; },
    nowFn: () => stopClock,
    sleepFn: (ms) => { sleepCalls += 1; stopClock += ms; },
  });
  assert.deepEqual(stopFallback, { stopped: true });
  assert.deepEqual(killed, [9090, 'SIGTERM']);
  assert.ok(sleepCalls >= 1 && sleepCalls <= 3, `expected bounded deterministic iterations, got ${sleepCalls}`);

  const disRes = winSvc.disableWinCoreDaemon({
    pidFile,
    stopFile,
    metaFile,
    vbsPath,
    shortcutPath,
    fsImpl: fsMem,
    isMatchingPidFn: () => false,
    execFileSyncFn: () => '',
  });
  assert.equal(disRes.stopped, true);
  assert.equal(fsMem.existsSync(vbsPath), false);
  assert.equal(fsMem.existsSync(metaFile), false);
});
