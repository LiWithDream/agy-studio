import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeTempDir } from './helpers/tmp.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const { ALLOWED_COMPANION_TOOLS, createCompanionRpcBridge } = await import(
  pathToFileURL(path.join(REPO, 'remote', 'gateway', 'companion-rpc.mjs')).href
);
const { createUdsClient } = await import(
  pathToFileURL(path.join(REPO, 'remote', 'gateway', 'uds-client.mjs')).href
);
const { createAutonomyFxController } = await import(
  pathToFileURL(path.join(REPO, 'studio', 'modules', 'autonomy', 'fx.mjs')).href
);

function makeShortSockPath(dir, name) {
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\agy-test-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}-${name}`;
  }
  return path.join(dir, name);
}

function sendRawCompanionLine(sockPath, rawText, { chunkSize = 0, timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(sockPath);
    let buf = '';
    const timer = setTimeout(() => {
      conn.destroy();
      reject(new Error('companion_reply_timeout'));
    }, timeoutMs);
    conn.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    conn.once('connect', () => {
      if (chunkSize > 0) {
        let off = 0;
        const pump = () => {
          if (off >= rawText.length) return;
          conn.write(rawText.slice(off, off + chunkSize));
          off += chunkSize;
          if (off < rawText.length) setTimeout(pump, 2);
        };
        pump();
      } else {
        conn.write(rawText);
      }
    });
    conn.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        clearTimeout(timer);
        conn.end();
        resolve(JSON.parse(buf.slice(0, nl).trim()));
      }
    });
  });
}

function waitFor(pred, timeoutMs = 2000, stepMs = 10) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (pred()) return resolve();
      if (Date.now() >= deadline) return reject(new Error('waitFor_timeout'));
      setTimeout(tick, stepMs);
    };
    tick();
  });
}

// ============================================================================
// 1. remote/gateway/companion-rpc.mjs
// ============================================================================

test('companion-rpc Bug #4: start() resets server on async error & sync listen throw so retries succeed, plus Windows pipe support', async (t) => {
  const dir = makeTempDir('agy-comp-bug4-', t);

  // 1. Async 'error' event on listen() followed by successful retry via injected netImpl
  let attempt = 0;
  const closedServers = [];
  const fakeNet = {
    createServer(handler) {
      attempt += 1;
      const srv = new EventEmitter();
      srv._attempt = attempt;
      srv._handler = handler;
      srv.listen = () => {
        if (srv._attempt === 1) {
          queueMicrotask(() => srv.emit('error', Object.assign(new Error('EADDRINUSE'), { code: 'EADDRINUSE' })));
        } else if (srv._attempt === 2) {
          throw new Error('sync_listen_boom');
        } else {
          queueMicrotask(() => srv.emit('listening'));
        }
      };
      srv.close = (cb) => {
        closedServers.push(srv._attempt);
        // Verify P2 guard: emitting a late error during close must never throw unhandled error
        if (srv._attempt === 1) srv.emit('error', new Error('late_close_error'));
        cb?.();
      };
      return srv;
    },
  };

  const pipePath = '\\\\.\\pipe\\agy-unit-retry-pipe';
  const bridge = createCompanionRpcBridge({
    sockPath: pipePath,
    getClients: () => [],
    platform: 'win32',
    netImpl: fakeNet,
  });
  t.after(() => bridge.close());

  // Attempt 1: async error -> rejects, server reset to null
  await assert.rejects(() => bridge.start(), /EADDRINUSE/);
  // Attempt 2: sync throw -> rejects, server reset to null
  await assert.rejects(() => bridge.start(), /sync_listen_boom/);
  // Attempt 3: succeeds! (previously would have silently no-op'd!)
  await bridge.start();
  assert.equal(attempt, 3, 'third start() must actually retry instead of silent no-op');
  assert.deepEqual(closedServers, [1, 2], 'failed server instances must be closed and cleaned up');
  // Calling start() when already started is a safe no-op
  await bridge.start();
  assert.equal(attempt, 3);

  // Close mid-startup rejects cleanly
  let releaseListen = null;
  const slowNet = {
    createServer() {
      const srv = new EventEmitter();
      srv.listen = () => {
        releaseListen = () => srv.emit('listening');
      };
      srv.close = (cb) => cb?.();
      return srv;
    },
  };
  const midCloseBridge = createCompanionRpcBridge({
    sockPath: '\\\\.\\pipe\\agy-mid-close',
    getClients: () => [],
    platform: 'win32',
    netImpl: slowNet,
  });
  const startP = midCloseBridge.start();
  // Concurrent start() deduplicates to same in-flight promise
  const startP2 = midCloseBridge.start();
  await midCloseBridge.close();
  releaseListen();
  await assert.rejects(() => startP, /closed during startup/);
  await assert.rejects(() => startP2, /closed during startup/);

  // Empty sockPath is a safe no-op
  const noopBridge = createCompanionRpcBridge({ sockPath: '', getClients: () => [] });
  await noopBridge.start();
  await noopBridge.close();

  // Real POSIX filesystem listen() failure (existing directory at sockPath -> EISDIR/EADDRINUSE) then retry after rmdir!
  if (process.platform !== 'win32') {
    const conflictPath = path.join(dir, 'conflict.sock');
    fs.mkdirSync(conflictPath);
    const realBridge = createCompanionRpcBridge({ sockPath: conflictPath, getClients: () => [] });
    t.after(() => realBridge.close());
    await assert.rejects(() => realBridge.start());
    fs.rmdirSync(conflictPath);
    await realBridge.start();
    const status = await sendRawCompanionLine(conflictPath, `${JSON.stringify({ id: 'ok1', tool: 'bridge.status' })}\n`);
    assert.equal(status.ok, true);
    assert.equal(status.result.online_count, 0);
  }
});

test('companion-rpc: full request routing, RBAC/L2 block, chunked framing, limits, disconnect, timeout & audit', async (t) => {
  const dir = makeTempDir('agy-comp-full-', t);
  const sockPath = makeShortSockPath(dir, 'comp.sock');
  let now = 10_000;
  const auditEvents = [];
  let throwAudit = false;

  const sent1 = [];
  const sent2 = [];
  const client1 = {
    closed: false,
    companionCapable: true,
    watcherOnly: true,
    device: { deviceId: 'dev-1', deviceName: 'Phone One', role: 'observe' },
    sendJson(msg) { sent1.push(msg); },
  };
  const client2 = {
    closed: false,
    companionCapable: true,
    watcherOnly: false,
    device: { deviceId: 'dev-2', label: 'Phone Two', role: 'steer' },
    sendJson(msg) { sent2.push(msg); },
  };
  const nonCompanion = { closed: false, companionCapable: false, device: { deviceId: 'dev-3' }, sendJson() {} };
  const closedClient = { closed: true, companionCapable: true, device: { deviceId: 'dev-4' }, sendJson() {} };
  let clients = [nonCompanion, closedClient, client1, client2];

  const bridge = createCompanionRpcBridge({
    sockPath,
    getClients: () => clients,
    requestTimeoutMs: 10000,
    now: () => now,
    audit: {
      append(kind, data) {
        if (throwAudit) throw new Error('audit_disk_full');
        auditEvents.push({ kind, ...data });
      },
    },
  });
  await bridge.start();
  t.after(() => bridge.close());

  assert.equal(ALLOWED_COMPANION_TOOLS.has('health.ping'), true);

  // bridge.status lists only open companionCapable devices
  const st = await sendRawCompanionLine(sockPath, `${JSON.stringify({ id: 7, tool: 'bridge.status' })}\n`, { chunkSize: 5 });
  assert.equal(st.ok, true);
  assert.equal(st.id, '7');
  assert.equal(st.result.online_count, 2);
  assert.deepEqual(
    st.result.devices.map((d) => [d.deviceId, d.label, d.watcherOnly]),
    [['dev-1', 'Phone One', true], ['dev-2', 'Phone Two', false]]
  );

  // Validation error paths
  assert.equal((await sendRawCompanionLine(sockPath, 'not-json\n')).error_code, 'E_BAD_REQUEST');
  assert.equal((await sendRawCompanionLine(sockPath, '[1,2]\n')).error_code, 'E_BAD_REQUEST');
  assert.equal((await sendRawCompanionLine(sockPath, '   \n')).error_code, 'E_BAD_REQUEST');
  assert.equal((await sendRawCompanionLine(sockPath, `${'x'.repeat(260 * 1024)}\n`)).error_code, 'E_BAD_REQUEST');
  assert.equal((await sendRawCompanionLine(sockPath, `${JSON.stringify({ id: 'u1', tool: 'shell.exec' })}\n`)).error_code, 'E_UNKNOWN_TOOL');
  assert.equal(
    (await sendRawCompanionLine(sockPath, `${JSON.stringify({ id: 'l2', tool: 'decision.create', args: { level: ' l2 ' } })}\n`)).error_code,
    'E_L2_FORBIDDEN_ON_SIDEKEYS'
  );
  assert.equal(
    (await sendRawCompanionLine(sockPath, `${JSON.stringify({ id: 'miss', tool: 'health.ping', deviceId: 'dev-missing' })}\n`)).error_code,
    'E_NO_COMPANION_ONLINE'
  );

  // Explicit deviceId routing + cross-client spoofing rejection + success reply
  const req1P = sendRawCompanionLine(
    sockPath,
    `${JSON.stringify({ id: 'r1', tool: 'decision.create', deviceId: 'dev-1', args: { level: 'L1' } })}\n`
  );
  await waitFor(() => sent1.length === 1);
  const reqId1 = sent1[0].reqId;
  // Ignored bogus/spoofed responses
  bridge.handleClientResponse(client1, null);
  bridge.handleClientResponse(client1, { reqId: '' });
  bridge.handleClientResponse(client2, { reqId: reqId1, ok: true, result: { spoof: true } });
  now += 42;
  bridge.handleClientResponse(client1, { reqId: reqId1, ok: true, result: { accepted: true } });
  const resp1 = await req1P;
  assert.deepEqual(resp1, { id: 'r1', ok: true, result: { accepted: true } });
  assert.equal(auditEvents.at(-1).latencyMs, 42);

  // Default latest client + non-object ok result normalized to {} + error response fallback E_ROOTD
  const req2P = sendRawCompanionLine(sockPath, `${JSON.stringify({ id: 'r2', tool: 'health.ping' })}\n`);
  await waitFor(() => sent2.length === 1);
  bridge.handleClientResponse(client2, { reqId: sent2[0].reqId, ok: true, result: 'non-obj' });
  assert.deepEqual(await req2P, { id: 'r2', ok: true, result: {} });

  const req3P = sendRawCompanionLine(sockPath, `${JSON.stringify({ id: 'r3', tool: 'net.status' })}\n`);
  await waitFor(() => sent2.length === 2);
  bridge.handleClientResponse(client2, { reqId: sent2[1].reqId, ok: false });
  assert.deepEqual(await req3P, { id: 'r3', ok: false, error_code: 'E_ROOTD', error: 'E_ROOTD' });

  // sendJson throw immediately settles E_COMPANION_DISCONNECTED (and throwing audit is swallowed)
  throwAudit = true;
  const throwingClient = {
    closed: false,
    companionCapable: true,
    device: { deviceId: 'dev-throw' },
    sendJson() { throw new Error('ws_broken'); },
  };
  clients = [throwingClient];
  const throwResp = await sendRawCompanionLine(sockPath, `${JSON.stringify({ id: 'rt', tool: 'health.ping' })}\n`);
  assert.equal(throwResp.error_code, 'E_COMPANION_DISCONNECTED');
  throwAudit = false;

  // handleClientDisconnect settles only disconnected client's pending RPCs
  clients = [client1, client2];
  const discP = sendRawCompanionLine(sockPath, `${JSON.stringify({ id: 'rd', tool: 'sensor.status', deviceId: 'dev-1' })}\n`);
  await waitFor(() => sent1.length === 2);
  bridge.handleClientDisconnect(null);
  bridge.handleClientDisconnect(client1);
  assert.equal((await discP).error_code, 'E_COMPANION_DISCONNECTED');

  // Timeout path on a dedicated short-timeout bridge (500ms floor) so it never races the 64-pending cap test
  const timeoutSockPath = makeShortSockPath(dir, 'comp-timeout.sock');
  const timeoutBridge = createCompanionRpcBridge({
    sockPath: timeoutSockPath,
    getClients: () => [client2],
    requestTimeoutMs: 500,
    now: () => now,
  });
  await timeoutBridge.start();
  t.after(() => timeoutBridge.close());
  const timeoutP = sendRawCompanionLine(timeoutSockPath, `${JSON.stringify({ id: 'to', tool: 'otp.latest' })}\n`);
  assert.equal((await timeoutP).error_code, 'E_TIMEOUT');
  await timeoutBridge.close();

  // Pending cap (64) -> pace in batches of 4 (Windows Named Pipe pending_instances=4 friendly) with generous timeout
  const sentBeforeCap = sent2.length;
  const pendingPromises = [];
  for (let batchStart = 0; batchStart < 64; batchStart += 4) {
    const batchEnd = Math.min(64, batchStart + 4);
    for (let i = batchStart; i < batchEnd; i += 1) {
      pendingPromises.push(
        sendRawCompanionLine(
          sockPath,
          `${JSON.stringify({ id: `p-${i}`, tool: 'health.ping' })}\n`,
          { timeoutMs: 10000 }
        )
      );
    }
    await waitFor(() => sent2.length >= sentBeforeCap + batchEnd, 5000, 5);
  }
  const overflowResp = await sendRawCompanionLine(
    sockPath,
    `${JSON.stringify({ id: 'p-65', tool: 'health.ping' })}\n`,
    { timeoutMs: 10000 }
  );
  assert.equal(overflowResp.error_code, 'E_TOO_MANY_PENDING');

  await bridge.close();
  // Second close is idempotent
  await bridge.close();
  const settled = await Promise.all(pendingPromises);
  assert.ok(settled.every((r) => r.ok === false && r.error_code === 'E_BRIDGE_UNAVAILABLE'));
});

// ============================================================================
// 2. remote/gateway/uds-client.mjs
// ============================================================================

test('uds-client: real UDS NDJSON RPC, write tokens, tap events, chunked/malformed framing, maxLineBytes, timeout & reconnect', async (t) => {
  const dir = makeTempDir('agy-uds-real-', t);
  const sockPath = makeShortSockPath(dir, 'bridge.sock');
  const receivedFrames = [];
  const serverConns = new Set();

  const startServer = () =>
    new Promise((resolve) => {
      const srv = net.createServer((conn) => {
        serverConns.add(conn);
        conn.on('close', () => serverConns.delete(conn));
        let buf = '';
        conn.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          let nl;
          while ((nl = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            const frame = JSON.parse(line);
            receivedFrames.push(frame);
            if (frame.method === 'echo') {
              // Chunked reply + blank line + malformed line + tap event
              conn.write('\nnot-json\n{"event":"tap","payload":{"k":1}}\n');
              const reply = `${JSON.stringify({ id: frame.id, ok: true, result: { got: frame.params, token: frame.udsToken || '' } })}\n`;
              conn.write(reply.slice(0, 12));
              setTimeout(() => conn.write(reply.slice(12)), 5);
            } else if (frame.method === 'convo.send') {
              conn.write(`${JSON.stringify({ id: frame.id, ok: true, result: { token: frame.udsToken || '' } })}\n`);
            } else if (frame.method === 'fail.str') {
              conn.write(`${JSON.stringify({ id: frame.id, ok: false, error: 'boom_code' })}\n`);
            } else if (frame.method === 'fail.obj') {
              conn.write(`${JSON.stringify({ id: frame.id, ok: false, error: { message: 'obj_err' } })}\n`);
            } else if (frame.method === 'oversize') {
              conn.write(`${'a'.repeat(600)}\n`);
            } else if (frame.method === 'hang') {
              // intentionally no reply
            }
          }
        });
      });
      srv.listen(sockPath, () => resolve(srv));
    });

  let srv = await startServer();
  t.after(() => {
    for (const c of serverConns) c.destroy();
    if (srv) srv.close();
  });

  const client = createUdsClient({
    sockPath,
    autoConnect: false,
    udsWriteToken: 'fake-test-uds-token-1',
    maxLineBytes: 512,
    initialReconnectMs: 25,
    maxReconnectMs: 100,
    requestTimeoutMs: 500,
  });
  t.after(() => client.close());

  const taps = [];
  const connects = [];
  const disconnects = [];
  const offTap = client.onTap((p) => taps.push(p));
  const offThrowTap = client.onTap(() => { throw new Error('listener_err'); });
  const offConn = client.onConnect(() => connects.push(1));
  const offDisc = client.onDisconnect((r) => disconnects.push(r));
  // Non-function listener returns safe no-op unsubscribe
  client.onTap(null)();
  client.onConnect(null)();
  client.onDisconnect(null)();

  await client.connect();
  assert.equal(client.isConnected(), true);
  assert.equal(connects.length, 1);

  // Read request omits udsToken; tap event & chunked reply handled
  const echoRes = await client.request('echo', { hi: true });
  assert.deepEqual(echoRes, { got: { hi: true }, token: '' });
  assert.deepEqual(taps, [{ k: 1 }]);
  offThrowTap();
  offTap();

  // Write action (from REMOTE_WRITE_ACTIONS) attaches udsWriteToken; explicit opts.udsToken overrides
  const writeRes = await client.request('convo.send', { text: 'hello' });
  assert.equal(writeRes.token, 'fake-test-uds-token-1');
  const overrideRes = await client.request('echo', {}, { write: true, udsToken: 'fake-override-tok' });
  assert.equal(overrideRes.token, 'fake-override-tok');

  // RPC error paths
  await assert.rejects(() => client.request('fail.str'), (err) => err.code === 'boom_code');
  await assert.rejects(() => client.request('fail.obj'), (err) => err.code === 'obj_err');

  // Timeout path
  await assert.rejects(() => client.request('hang', {}, { timeoutMs: 30 }), /uds_timeout:hang/);

  // Oversize line triggers disconnect & rejects pending
  await assert.rejects(() => client.request('oversize'), /uds_line_too_large|uds_disconnected/);
  await waitFor(() => disconnects.length >= 1);

  // Auto-reconnect restores connection cleanly
  await waitFor(() => client.isConnected() && connects.length >= 2, 1500, 10);

  // During backoff after server closes, normal request throws uds_unavailable
  for (const c of serverConns) c.destroy();
  await new Promise((resolve) => srv.close(resolve));
  srv = null;
  await waitFor(() => !client.isConnected());
  await assert.rejects(() => client.request('echo'), /uds_unavailable/);

  offConn();
  offDisc();
  client.close();
  client.close(); // idempotent
  await assert.rejects(() => client.connect(), /uds_closed/);
  await assert.rejects(() => client.request('echo'), /uds_closed/);
});

test('uds-client Bug #6: stale socket races, sync createConnection throw, connect timeout & write errors', async () => {
  class FakeNetSocket extends EventEmitter {
    constructor() {
      super();
      this.destroyed = false;
      this.writes = [];
      this.writeMode = 'ok';
    }
    write(payload, _enc, cb) {
      this.writes.push(payload);
      if (this.writeMode === 'sync-throw') throw new Error('sync_write_err');
      if (this.writeMode === 'async-err') {
        queueMicrotask(() => cb?.(new Error('async_write_err')));
        return false;
      }
      queueMicrotask(() => cb?.(null));
      return true;
    }
    destroy(err) {
      this.destroyed = true;
      this.destroyErr = err || null;
    }
  }

  let createCount = 0;
  const sockets = [];
  const fakeNet = {
    createConnection() {
      createCount += 1;
      if (createCount === 1) throw new Error('sync_connect_boom');
      const s = new FakeNetSocket();
      sockets.push(s);
      return s;
    },
  };

  const client = createUdsClient({
    sockPath: '/fake/uds.sock',
    autoConnect: false,
    connectTimeoutMs: 25,
    initialReconnectMs: 5000,
    netImpl: fakeNet,
  });

  const disconnects = [];
  client.onDisconnect((r) => disconnects.push(r));

  // 1. Sync throw on createConnection does NOT leave connectPromise stuck
  await assert.rejects(() => client.connect(), /sync_connect_boom/);

  // 2. Connect timeout on sockets[0] clears socket so forceReconnect creates sockets[1]
  // Keep event loop ref'd briefly because connTimer is unref()'d and FakeNetSocket has no OS handle.
  const keepAlive = setTimeout(() => {}, 200);
  try {
    await assert.rejects(() => client.connect(), /uds_connect_timeout/);
  } finally {
    clearTimeout(keepAlive);
  }
  const staleSock = sockets[0];
  assert.equal(staleSock.destroyed, true);

  // 3. Reconnect creates sockets[1] and connects cleanly
  const conn2P = client.connect();
  const activeSock = sockets[1];
  activeSock.emit('connect');
  await conn2P;
  assert.equal(client.isConnected(), true);

  // 4. Late events on staleSock (error, close, data, connect) MUST NOT corrupt activeSock!
  const pendingReqP = client.request('ping', {});
  staleSock.emit('data', Buffer.from('{"id":"1","ok":false,"error":"stale"}\n'));
  staleSock.emit('error', new Error('late_stale_err'));
  staleSock.emit('close');
  staleSock.emit('connect');
  assert.equal(client.isConnected(), true, 'stale socket events must not disconnect active socket');
  assert.equal(disconnects.length, 0, 'stale socket must not trigger disconnectListeners');

  // Respond on activeSock -> succeeds!
  activeSock.emit('data', Buffer.from('{"id":"1","ok":true,"result":{"ok":true}}\n'));
  assert.deepEqual(await pendingReqP, { ok: true });

  // 5. Write sync-throw and async callback error reject cleanly
  activeSock.writeMode = 'sync-throw';
  await assert.rejects(() => client.request('m1'), /sync_write_err/);
  activeSock.writeMode = 'async-err';
  await assert.rejects(() => client.request('m2'), /async_write_err/);
  activeSock.writeMode = 'ok';

  // 6. error + close on activeSock fires disconnectListeners EXACTLY ONCE!
  activeSock.emit('error', Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
  activeSock.emit('close');
  assert.deepEqual(disconnects, ['ECONNRESET']);

  // 7. close() while connect is in flight rejects late connect with uds_closed
  const conn3P = client.connect();
  const inFlightSock = sockets[2];
  client.close();
  inFlightSock.emit('connect');
  await assert.rejects(() => conn3P, /uds_closed/);
});

// ============================================================================
// 3. studio/modules/autonomy/fx.mjs
// ============================================================================

test('autonomy/fx Bug #5: !canvas.isConnected clears fxTickFn so reconnecting canvas resumes animation cleanly', async (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  const prevRO = globalThis.ResizeObserver;

  const visListeners = new Set();
  const rootAttrs = new Map();
  const rootClasses = new Set();
  const bodyClasses = new Set();

  let hidden = false;
  let reducedMedia = false;
  let dpr = 2.5;
  let nextRafId = 1;
  const rafQueue = new Map();
  const roInstances = [];
  let roThrow = false;

  globalThis.document = {
    get hidden() { return hidden; },
    documentElement: {
      getAttribute: (k) => rootAttrs.get(k) ?? null,
      classList: { contains: (c) => rootClasses.has(c) },
    },
    body: {
      classList: { contains: (c) => bodyClasses.has(c) },
    },
    addEventListener(ev, fn) { if (ev === 'visibilitychange') visListeners.add(fn); },
    removeEventListener(ev, fn) { if (ev === 'visibilitychange') visListeners.delete(fn); },
  };
  globalThis.window = {
    get devicePixelRatio() { return dpr; },
    matchMedia: () => ({ matches: reducedMedia }),
  };
  globalThis.requestAnimationFrame = (fn) => {
    const id = nextRafId++;
    rafQueue.set(id, fn);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    rafQueue.delete(id);
  };
  globalThis.ResizeObserver = class FakeRO {
    constructor(cb) {
      if (roThrow) throw new Error('ro_unsupported');
      this.cb = cb;
      this.disconnected = false;
      this.observed = [];
      roInstances.push(this);
    }
    observe(el) { this.observed.push(el); }
    disconnect() { this.disconnected = true; }
  };

  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
    globalThis.ResizeObserver = prevRO;
  });

  const flushRaf = (ts) => {
    const entries = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, fn] of entries) fn(ts);
  };

  const emitVisibility = (nextHidden) => {
    hidden = nextHidden;
    for (const fn of [...visListeners]) fn();
  };

  let prefs = { motionLevel: 'full', claudeTheme: 'matrix' };
  let disposed = false;
  const paints = [];
  const motionThemesObj = {
    CLAUDE_PALETTES: { opus: { speedMul: 1.5 } },
    paintClaudeSlider(ctx, pal, theme, w, h, flow, clock, alpha, opts) {
      paints.push({ kind: 'claude', theme, w, h, flow, clock, isLight: opts.isLight });
    },
    paintCodexSlider(ctx, w, h, flow, clock) {
      paints.push({ kind: 'codex', w, h, flow, clock });
    },
  };

  const makeCanvas = ({ parentW = 140, parentH = 30, connected = true } = {}) => {
    const transforms = [];
    return {
      isConnected: connected,
      width: 0,
      height: 0,
      clientWidth: 0,
      clientHeight: 0,
      parentElement: { clientWidth: parentW, clientHeight: parentH, getBoundingClientRect: () => ({ width: 120, height: 26 }) },
      getBoundingClientRect: () => ({ width: 0, height: 0 }),
      getContext: (kind) => (kind === '2d' ? { setTransform: (...a) => transforms.push(a) } : null),
      _transforms: transforms,
    };
  };

  const ctl = createAutonomyFxController({
    studioPrefs: { get: () => prefs },
    motionThemes: () => motionThemesObj,
    isDisposed: () => disposed,
  });
  t.after(() => ctl.dispose());

  // 1. Bug #5 core regression: disconnect during fxDelayTimer wait -> must NOT stall after reconnect!
  const canvas = makeCanvas();
  ctl.startFxLoop(canvas, 'opus');
  assert.equal(paints.length, 1);
  assert.equal(canvas.width, 280); // 140 * clamped dpr 2
  assert.equal(paints[0].isLight, true);
  assert.equal(rafQueue.size, 1);

  // Run first rAF tick -> paints frame 2 and schedules fxDelayTimer (~33ms)
  flushRaf(100);
  assert.equal(paints.length, 2);
  assert.equal(rafQueue.size, 0);

  // Disconnect canvas BEFORE fxDelayTimer fires
  canvas.isConnected = false;
  await waitFor(() => roInstances[0].disconnected === true, 1000, 10);
  assert.equal(rafQueue.size, 0, 'disconnected canvas must not queue rAF');

  // Reconnect canvas and call startFxLoop with SAME canvas & model -> MUST resume cleanly!
  canvas.isConnected = true;
  ctl.startFxLoop(canvas, 'opus');
  assert.equal(paints.length, 3, 'reconnected canvas must paint immediately on restart');
  assert.equal(rafQueue.size, 1, 'reconnected canvas must resume rAF instead of stalling');

  // 2. ResizeObserver updates cached dimensions & throttling defers early rAF (< minInterval)
  roInstances.at(-1).cb([{ contentRect: { width: 160.4, height: 32.2 } }]);
  flushRaf(200);
  assert.equal(paints.at(-1).w, 160);
  assert.equal(paints.at(-1).h, 32);

  // 3. Codex model + dark theme detection (data-ag-theme-mode, html.dark, body.dark) + win32/reduced 48ms interval
  rootAttrs.set('data-ag-theme-mode', 'dark');
  rootAttrs.set('data-agy-platform', 'win32');
  prefs = { motionLevel: 'reduced', claudeTheme: 'pulse' };
  ctl.startFxLoop(canvas, 'codex');
  assert.equal(paints.at(-1).kind, 'codex');
  flushRaf(500);
  const countBeforeEarly = paints.length;
  // Wait for 48ms delayTimer to schedule next rAF, then fire with early ts (< 48ms delta) -> defers without painting
  await waitFor(() => rafQueue.size === 1, 1000, 10);
  flushRaf(510);
  assert.equal(paints.length, countBeforeEarly, 'early rAF before minInterval must defer without repaint');

  // 4. Visibility change: pause on hidden, resume on visible, disconnect while hidden tears down
  emitVisibility(true);
  assert.equal(rafQueue.size, 0);
  // Calling startFxLoop while hidden for same canvas+model stays paused without janking
  const paintsWhileHidden = paints.length;
  ctl.startFxLoop(canvas, 'codex');
  assert.equal(paints.length, paintsWhileHidden);
  emitVisibility(false);
  assert.equal(rafQueue.size, 1, 'visibilitychange to visible must resume rAF');

  // Disconnect while hidden -> returning visible must tear down cleanly so later reconnect resumes
  emitVisibility(true);
  canvas.isConnected = false;
  emitVisibility(false);
  assert.equal(rafQueue.size, 0);
  canvas.isConnected = true;
  ctl.startFxLoop(canvas, 'codex');
  assert.equal(rafQueue.size, 1);

  // 5. Static mode ('off' & prefers-reduced-motion) + switching motionLevel='off' while hidden
  emitVisibility(true);
  prefs = { motionLevel: 'off', claudeTheme: 'matrix' };
  emitVisibility(false); // paints static and stops loop
  assert.equal(rafQueue.size, 0);

  prefs = { motionLevel: 'full', claudeTheme: 'matrix' };
  rootAttrs.clear();
  rootClasses.add('dark');
  ctl.startFxLoop(canvas, 'opus');
  assert.equal(paints.at(-1).isLight, false);
  // Flipping to staticOnly while running stops loop & repaints static
  reducedMedia = true;
  ctl.startFxLoop(canvas, 'opus');
  assert.equal(rafQueue.size, 0);

  // 6. Edge fallbacks: ResizeObserver throw, rect fallback to 116x28, null ctx, throwing motionThemes, dispose()
  reducedMedia = false;
  roThrow = true;
  rootClasses.clear();
  bodyClasses.add('dark');
  const bareCanvas = makeCanvas({ parentW: 0, parentH: 0 });
  bareCanvas.parentElement = null;
  ctl.startFxLoop(bareCanvas, 'opus');
  assert.equal(paints.at(-1).w, 116);
  assert.equal(paints.at(-1).h, 28);
  assert.equal(paints.at(-1).isLight, false);

  // tickFx sees !canvas.isConnected directly
  bareCanvas.isConnected = false;
  flushRaf(0); // exercises fallback to performance.now() or early exit
  assert.equal(rafQueue.size, 0);

  // Throwing motionThemes & null 2d context
  const badCtl = createAutonomyFxController({
    motionThemes: () => { throw new Error('mt_err'); },
  });
  badCtl.startFxLoop(canvas, 'opus');
  badCtl.dispose();

  const noCtxCanvas = { ...makeCanvas(), getContext: () => { throw new Error('no_ctx'); } };
  ctl.startFxLoop(noCtxCanvas, 'opus');

  // dispose() removes visibility listener and blocks further starts
  disposed = true;
  ctl.dispose();
  assert.equal(visListeners.size, 0);
  const finalPaints = paints.length;
  ctl.startFxLoop(canvas, 'opus');
  assert.equal(paints.length, finalPaints);
});
