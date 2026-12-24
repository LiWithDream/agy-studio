import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { makeTmpDir, rawWsUpgrade, readServerFrames, sendWsJson, createIsolatedHome, createMockHttpServer, createTrajectoryDb } from '../helpers/index.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createWsRpcRouter } from '../../remote/gateway/ws-router.mjs';
import { isTurboPreset } from '../../remote/shared/protocol.mjs';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const GW_DIR = path.join(REPO, 'remote', 'gateway');
const PWA_DIR = path.join(REPO, 'remote', 'pwa');
const configMod = await import(pathToFileURL(path.join(GW_DIR, 'config.mjs')).href);
const transportMod = await import(pathToFileURL(path.join(GW_DIR, 'transport.mjs')).href);
const serverMod = await import(pathToFileURL(path.join(GW_DIR, 'server.mjs')).href);

async function getFreePort(t) { const { port, close } = await createMockHttpServer(t); await close(); return port; }

async function signHello(privateKey, { nonce, deviceId, lastSeq = 0, lastEpoch = '' }) {
  const payload = `maga-remote/1:hello:${nonce}:${deviceId}:${lastSeq ?? 0}:${lastEpoch || ''}`;
  const sigBuf = await crypto.webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, new TextEncoder().encode(payload));
  return Buffer.from(sigBuf).toString('base64url');
}

async function createFakeUdsServer(remoteDir, options) {
  configMod.ensureRemoteDir(remoteDir);
  const sockPath = configMod.resolveSockPath(remoteDir);
  const calls = [], sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket); socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    const rl = createInterface({ input: socket });
    rl.on('error', () => {});
    rl.on('line', async line => {
      const req = JSON.parse(line); calls.push(req);
      const send = data => { if (!socket.destroyed && socket.writable) socket.write(JSON.stringify({ id: req.id, ...data }) + '\n', () => {}); };
      try {
        const result = await handle(req);
        if (result?.ok === false) send({ ok: false, error: result.error });
        else send({ ok: true, result });
      } catch (error) { send({ ok: false, error: error.code || error.message }); }
    });
  });
  async function handle(req) {
    const { method, params } = req;
    if (method === 'bridge.health') {
      if (options.healthDelayMs) await delay(options.healthDelayMs);
      return { ok: true, hostAttached: true, hostCount: 1, globalPreset: options.globalPreset, tapActive: false, activeStreams: 0,
        capabilities: { reduxSummaries: true, agentStream: true, sendMessage: true, approval: true, cancel: true, diskRead: true } };
    }
    if (method === 'convo.list') {
      options.onListStart?.(); await delay(options.listDelayMs || 0);
      return { source: 'cdp', globalPreset: options.globalPreset,
        conversations: [{ id: '11111111-1111-4111-8111-111111111111', title: 'Remote Task', status: 'IDLE', waitingSteps: [] }] };
    }
    if (method === 'convo.watch') {
      if (params.watch) await delay(options.watchDelayMs || 0);
      return { ok: true, watching: params.watch, activeStreams: Number(params.watch) };
    }
    if (method === 'tap.setActive') return { ok: true, active: params.active };
    if (!['convo.send', 'convo.approve', 'convo.cancel'].includes(method)) throw Error('method_not_supported');
    if (options.expectedUdsToken && req.udsToken !== options.expectedUdsToken) throw Error('uds_unauthorized');
    if (method === 'convo.send' && isTurboPreset(options.globalPreset) && params?.turboWriteConfirmed !== true) {
      throw Error('turbo_write_confirmation_required');
    }
    await delay(options.writeDelayMs || 0); return options.onWrite(req);
  }
  server.listen(sockPath); await once(server, 'listening');
  const destroySockets = () => sockets.forEach(s => s.destroy());
  return { calls, options, destroySockets,
    pushTap(payload) { for (const s of sockets) if (!s.destroyed && s.writable) s.write(JSON.stringify({ event: 'tap', payload }) + '\n', () => {}); },
    close() { destroySockets(); return new Promise(resolve => server.close(resolve)); },
  };
}

async function udsRpcCall(sockPath, method, params = {}, udsToken) {
  const socket = net.createConnection(sockPath); socket.setTimeout(3000, () => socket.destroy(Error('timeout ' + method)));
  try {
    socket.write(JSON.stringify({ id: 'test-1', method, params, udsToken }) + '\n');
    const [line] = await once(createInterface({ input: socket }), 'line'); return JSON.parse(line);
  } finally { socket.destroy(); }
}

function pair(gw, code, publicKeyJwk, turboAcknowledged, deviceName = 'Phone') {
  return fetch(`http://127.0.0.1:${gw.port}/api/pair/complete`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, deviceName, publicKeyJwk, turboAcknowledged }) });
}
async function enroll(gw, role, name, ack = true) {
  const code = 'PAIR_' + name, kp = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  configMod.writePairing({ code, expiresAt: Date.now() + 60_000, role, gatewayFingerprint: gw.gatewayFingerprint }, { remoteDir: gw.paths.remoteDir });
  const res = await (await pair(gw, code, await crypto.webcrypto.subtle.exportKey('jwk', kp.publicKey), ack, name)).json(); assert.equal(res.ok, true);
  return { deviceId: res.deviceId, kp };
}
async function hello(openSockets, { port }, { kp, deviceId }, lastSeq = 0, lastEpoch = '', headers = {}) {
  const { nonce } = await (await fetch(`http://127.0.0.1:${port}/api/auth/challenge`)).json();
  const signature = await signHello(kp.privateKey, { nonce, deviceId, lastSeq, lastEpoch }); const ws = await rawWsUpgrade(port, headers);
  assert.equal(ws.status, 101);
  openSockets.push(ws.socket);
  const reader = readServerFrames(ws.socket, ws.head);
  sendWsJson(ws.socket, { type: 'hello', protocol: 'maga-remote/1', deviceId, nonce, signature, lastSeq, lastEpoch });
  return { ws, reader, welcome: await readJson(reader) };
}
async function connectClient(sockets, gw, device, headers) {
  const client = await hello(sockets, gw, device, 0, '', headers); assert.equal(client.welcome.type, 'welcome'); return client;
}
async function expectClose(reader, code) {
  for (let i = 0; i < 6; i++) {
    const frame = await reader.nextFrame();
    if (frame.opcode === 8) return assert.equal(frame.payload.readUInt16BE(0), code);
  }
  assert.fail('Missing WebSocket close ' + code);
}
function request(client, reqId, method, params) {
  sendWsJson(client.ws.socket, { type: 'req', reqId, method, params }); return readJson(client.reader);
}

async function readJson(reader) { return JSON.parse((await reader.nextFrame()).payload); }

test('Gateway STRICT_CSP enforces self-only policy and blocks ws:/wss: schemes', () => {
  assert.equal(
    transportMod.STRICT_CSP,
    "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'"
  );
  assert.deepEqual([transportMod.STRICT_CSP.includes('ws:'), transportMod.STRICT_CSP.includes('wss:')], [false, false]);
});

test('In-memory WebSocket router preserves media, turbo, idempotency and private upload RPC frames', async (t) => {
  const remoteDir = makeTmpDir(t, 'router-rpc-'), device = { deviceId: 'device-one', role: 'steer' }, frames = [], writes = []; let globalPreset = 3;
  const route = createWsRpcRouter({
    remoteDir, maxWritesPerMinute: 20, maxConcurrentWrites: 4, idempotencyTtlMs: 600_000, now: Date.now, verifyClientDeviceLive: () => device,
    udsClient: { async request(method, params, opts) {
      if (method === 'bridge.health') return { globalPreset };
      if (method === 'convo.send' && isTurboPreset(globalPreset) && params?.turboWriteConfirmed !== true) {
        throw Object.assign(new Error('turbo_write_confirmation_required'), { code: 'turbo_write_confirmation_required' });
      }
      writes.push({ method, params, opts }); return { sent: true };
    } },
  });
  const client = { sendJson: (frame) => frames.push(frame) }, cascadeId = '11111111-1111-4111-8111-111111111111';
  const req = (reqId, method, params) => route(client, { type: 'req', reqId, method, params });
  const params = { cascadeId, text: '', idempotencyKey: 'media-once', media: [{ mimeType: ' IMAGE/PNG ', dataBase64: ' AA== ' }] };
  await req(1, 'convo.send', { ...params, media: [{ mimeType: 'text/plain', dataBase64: 'AA==' }] }); await req(2, 'convo.send', params); globalPreset = '2';
  await req(3, 'convo.send', params); await req(4, 'convo.send', params); await req(5, 'file.prepareUpload', { cascadeId });
  assert.deepEqual(frames, [
    { type: 'res', reqId: 1, ok: false, error: 'unsupported_media_mime' },
    { type: 'res', reqId: 2, ok: false, error: 'turbo_write_confirmation_required' },
    { type: 'res', reqId: 3, ok: true, result: { sent: true } },
    { type: 'res', reqId: 4, ok: true, result: { sent: true }, replayed: true },
    { type: 'res', reqId: 5, ok: false, error: 'method_not_supported' },
  ]);
  assert.deepEqual([writes.length, writes[0].method], [1, 'convo.send']);
  assert.deepEqual([writes[0].params.media, writes[0].opts.write], [[{ name: 'remote-image.png', mimeType: 'image/png', dataBase64: 'AA==' }], true]);
});

test('Gateway enforces 127.0.0.1 bind, >95B UDS path fallback, Host/Origin checks, CSP, traversal defense & query-stripped audit', async (t) => {
  const tmpRoot = makeTmpDir(t, 'maga-rem-sec-'); let gw = null;
  try {
    const nonLoopbackDir = path.join(tmpRoot, 'non-loopback');
    await assert.rejects(() => serverMod.createGatewayServer({ remoteDir: nonLoopbackDir, host: '0.0.0.0', port: 0 }), /refusing_non_loopback_bind/);
    configMod.ensureRemoteDir(nonLoopbackDir); configMod.writeJsonAtomic(path.join(nonLoopbackDir, 'config.json'), { host: '0.0.0.0', port: 18791 });
    await assert.rejects(() => serverMod.createGatewayServer({ remoteDir: nonLoopbackDir, port: 0 }), /refusing_non_loopback_bind/);
    const longDir = path.join(tmpRoot, 'nested-' + 'x'.repeat(100)), degradedSock = configMod.resolveSockPath(longDir);
    if (process.platform === 'win32') {
      assert.ok(configMod.isWindowsNamedPipe(degradedSock)); assert.ok(degradedSock.startsWith('\\\\.\\pipe\\maga-rem-'));
    } else {
      assert.ok(degradedSock.startsWith(os.tmpdir())); assert.ok(path.basename(degradedSock).startsWith('maga-rem-'));
      assert.ok(Buffer.byteLength(degradedSock, 'utf8') <= 95);
    }
    const remoteDir = path.join(tmpRoot, 'static'), distDir = path.join(tmpRoot, 'dist'), secretFile = path.join(tmpRoot, 'outside.txt');
    fs.mkdirSync(distDir, { recursive: true }); fs.writeFileSync(secretFile, 'SECRET_OUTSIDE_DIST');
    fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><html><body>OK</body></html>');
    let symlinkEscapeCreated = false;
    try { fs.symlinkSync(secretFile, path.join(distDir, 'escape.txt')); symlinkEscapeCreated = true; } catch (err) { if (process.platform !== 'win32' || err?.code !== 'EPERM') throw err; }
    gw = await serverMod.createGatewayServer({ remoteDir, pwaDistDir: distDir, port: 0, writePid: true });
    if (configMod.isPosixPermsEnforced()) {
      assert.deepEqual([fs.statSync(remoteDir).mode & 0o777, fs.statSync(gw.paths.identityFile).mode & 0o777], [0o700, 0o600]);
      assert.deepEqual([fs.statSync(gw.paths.pidFile).mode & 0o777, fs.statSync(gw.paths.auditFile).mode & 0o777], [0o600, 0o600]);
    }
    const idDoc = JSON.parse(fs.readFileSync(gw.paths.identityFile, 'utf8')); assert.deepEqual([idDoc.publicKeyJwk?.kty, idDoc.privateKeyJwk?.kty], ['EC', 'EC']);
    const indexRes = await fetch(`http://127.0.0.1:${gw.port}/`);
    assert.equal(indexRes.status, 200); assert.equal(indexRes.headers.get('content-security-policy'), transportMod.STRICT_CSP);
    assert.deepEqual([indexRes.headers.get('x-content-type-options'), indexRes.headers.get('referrer-policy')], ['nosniff', 'no-referrer']);
    for (const [url, headers] of [['/%2e%2e/outside.txt', {}], ['/api/health', { Host: 'attacker.example' }]]) {
      const status = await new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: gw.port, path: url, headers }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject);
      });
      assert.equal(status, 403, url);
    }
    if (symlinkEscapeCreated) assert.equal((await fetch(`http://127.0.0.1:${gw.port}/escape.txt`)).status, 403);
    await fetch(`http://127.0.0.1:${gw.port}/?pair=SENSITIVE_PAIR_CODE`, { headers: { 'X-Forwarded-For': '9.9.9.9' } });
    const denyEvt = gw.audit.readTail(20).filter((e) => e.event === 'http_access_denied' && e.url).at(-1);
    assert.deepEqual([denyEvt.url, JSON.stringify(gw.audit.readTail(20)).includes('SENSITIVE_PAIR_CODE')], ['/', false]);
    for (const Origin of ['https://evil.example', 'null']) assert.equal((await rawWsUpgrade(gw.port, { Origin })).status, 403);
  } finally { await gw?.close().catch(() => {}); }
});

test('Self-hosted proxy pairs and authenticates a WebSocket at an exact HTTPS domain and port', async (t) => {
  const { saveRemoteControlConfig, createRemotePairing } = await import('../../core/daemon/remote/settings-rpc.mjs');
  const remoteDir = makeTmpDir(t, 'agy-proxy-'), opts = { remoteDir, hostCount: 0, onConfigChanged() {} }, publicUrl = 'https://agy.example.com:38443';
  const proxyToken = crypto.randomBytes(32).toString('hex'), settings = { transport: 'trusted-proxy', enabled: true, publicUrl, proxyToken };
  for (const [invalid, error] of [
    [{ publicUrl: 'http://agy.example.com:38443' }, 'invalid_proxy_origin'],
    [{ proxyListenIp: '0.0.0.0' }, 'invalid_proxy_ip'],
    [{ proxyPeerIp: 'any' }, 'invalid_proxy_ip'],
    [{ proxyToken: '' }, 'invalid_proxy_token'],
  ]) { assert.equal((await saveRemoteControlConfig({ ...settings, ...invalid }, opts)).error, error); }
  const saved = await saveRemoteControlConfig(settings, opts); assert.equal(saved.publicBaseUrl, publicUrl);
  const diskConfig = configMod.loadRemoteConfig({ remoteDir });
  const nas = configMod.validateAndNormalizeConfig(diskConfig, { proxy: { ...diskConfig.proxy, listenIp: 'fd00::20', peerIp: 'fd00::30' } });
  assert.deepEqual([nas.host, nas.proxy.peerIp, configMod.validateAndNormalizeConfig(nas)], ['fd00::20', 'fd00::30', nas]);
  assert.equal(saved.config.proxyTokenConfigured, true); assert.ok(!fs.readFileSync(path.join(remoteDir, 'config.json'), 'utf8').includes(proxyToken));
  assert.equal((await saveRemoteControlConfig({ proxyToken: '' }, opts)).saved, true);
  const pair = await createRemotePairing({ role: 'observe' }, opts); assert.equal(pair.pairingUrl, publicUrl + '/#pair=' + pair.code);
  const gw = await serverMod.createGatewayServer({ remoteDir, port: 0, udsClient: { request: async () => ({ globalPreset: 2, conversations: [] }) } });
  t.after(() => gw.close());
  const headers = { Host: new URL(publicUrl).host, Origin: publicUrl, 'X-AGY-Proxy-Token': proxyToken, 'X-Forwarded-Proto': 'https', 'X-Real-IP': '192.0.2.5' };
  for (const bad of [{ Host: 'agy.example.com' }, { Origin: 'https://agy.example.com:38444' }, { Origin: 'http://agy.example.com:38443' }, { 'X-AGY-Proxy-Token': '' }, { 'X-Forwarded-Proto': 'http' }]) { assert.equal((await rawWsUpgrade(gw.port, { ...headers, ...bad })).status, 403); }
  const guard = transportMod.createTransportGuard({ config: gw.config });
  const peerCheck = await guard.verifyEdgeTransport({ socket: { remoteAddress: 'fd00::99' }, headers: {} });
  assert.equal(peerCheck.error, 'untrusted_proxy_peer');
  function requestJson(url, body, reqHeaders = headers) {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: gw.port, path: url, method: body ? 'POST' : 'GET', headers: reqHeaders }, res => {
        let data = ''; res.setEncoding('utf8');
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(data) }));
      });
      req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
    });
  }
  assert.equal((await requestJson('/api/health', null, { ...headers, 'X-AGY-Proxy-Token': '' })).status, 403);
  const keys = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const device = { deviceName: 'Phone', publicKeyJwk: await crypto.webcrypto.subtle.exportKey('jwk', keys.publicKey) };
  assert.equal((await requestJson('/api/pair/complete', { ...device, code: 'incorrect' })).status, 401);
  const paired = await requestJson('/api/pair/complete', { ...device, code: pair.code }); assert.equal(paired.status, 200);
  const { nonce } = (await requestJson('/api/auth/challenge')).json, { deviceId } = paired.json, ws = await rawWsUpgrade(gw.port, headers);
  assert.equal(ws.status, 101);
  const reader = readServerFrames(ws.socket, ws.head);
  try {
    const signature = await signHello(keys.privateKey, { nonce, deviceId });
    sendWsJson(ws.socket, { type: 'hello', protocol: 'maga-remote/1', deviceId, nonce, signature, lastSeq: 0, lastEpoch: '' });
    assert.equal((await readJson(reader)).type, 'welcome');
  } finally { ws.socket.destroy(); }
});

test('Gateway file transfer enforces observe-brain RBAC, single-use GET tickets, download CSP/MIME & upload non-overwrite', async (t) => {
  const tmpRoot = makeTmpDir(t, 'agy-files-gw-'), remoteDir = path.join(tmpRoot, 'remote'), brainFile = path.join(tmpRoot, 'page.html');
  const projFile = path.join(tmpRoot, 'secret-proj.txt'), largeFile = path.join(tmpRoot, 'release.apk'), uploadDest = path.join(tmpRoot, 'upload.txt');
  fs.writeFileSync(brainFile, '<script>alert(1)</script>', 'utf8'); fs.writeFileSync(projFile, 'project data', 'utf8');
  fs.writeFileSync(uploadDest, 'original-content', 'utf8');
  const gw = await serverMod.createGatewayServer({ remoteDir, port: 0, writePid: false,
    udsClient: { onTap: () => () => {},
      onConnect: () => () => {},
      request: async (method, params) => {
        if (method === 'bridge.health') return { ok: true, hostAttached: true, globalPreset: 2, capabilities: {} };
        if (method === 'convo.list') return { source: 'cdp', globalPreset: 2, conversations: [] };
        if (method === 'file.resolveDownload') {
          if (params.filePath === largeFile) {
            return { ok: true, absPath: fs.realpathSync(largeFile), fileName: 'release.apk', bytes: fs.statSync(largeFile).size, scope: 'project' };
          }
          if (params.filePath === brainFile) {
            return { ok: true, absPath: fs.realpathSync(brainFile), fileName: 'page.html', mimeType: 'text/html; charset=utf-8', bytes: 25, scope: 'brain' };
          }
          return { ok: true, absPath: fs.realpathSync(projFile), fileName: 'secret-proj.txt', mimeType: 'text/plain; charset=utf-8', bytes: 12, scope: 'project' };
        }
        if (method === 'file.prepareUpload') { return { ok: true, destPath: uploadDest, fileName: 'upload.txt', mimeType: 'text/plain', maxBytes: 1024 }; }
        return { ok: true };
      }, close: () => {} },
  });
  t.after(() => gw.close());
  const pairAndConnect = async (role, code) => {
    const { ws, reader } = await connectClient([], gw, await enroll(gw, role, code, false), { Origin: `http://127.0.0.1:${gw.port}` });
    return { ws,
      rpc: async (reqId, method, params) => {
        sendWsJson(ws.socket, { type: 'req', reqId, method, params });
        while (true) { const msg = await readJson(reader); if (msg.type === 'res' && msg.reqId === reqId) return msg; }
      } };
  };
  const obs = await pairAndConnect('observe', 'OBSFILE1'), steer = await pairAndConnect('steer', 'STRFILE1');
  t.after(() => { obs.ws.socket.destroy(); steer.ws.socket.destroy(); });
  const projDeny = await obs.rpc('r1', 'file.downloadTicket', { filePath: projFile });
  assert.deepEqual([projDeny.ok, projDeny.error], [false, 'forbidden_role_observe']);
  const brainAllow = await obs.rpc('r2', 'file.downloadTicket', { cascadeId: '11111111-1111-4111-8111-111111111111', filePath: brainFile });
  assert.equal(brainAllow.ok, true);
  const dlUrl = `http://127.0.0.1:${gw.port}${brainAllow.result.url}`, headRes = await fetch(dlUrl, { method: 'HEAD' });
  assert.equal(headRes.status, 200);
  const get1 = await fetch(dlUrl); assert.deepEqual([get1.status, get1.headers.get('content-type')], [200, 'application/octet-stream']);
  assert.equal(get1.headers.get('content-security-policy'), "default-src 'none'; sandbox"); assert.equal(await get1.text(), '<script>alert(1)</script>');
  const get2 = await fetch(dlUrl); assert.equal(get2.status, 403, 'download ticket must be single-use on GET'); const limit = 500 * 1024 * 1024;
  fs.writeFileSync(largeFile, ''); fs.truncateSync(largeFile, limit);
  const preview = await steer.rpc('dl-preview', 'file.downloadTicket', { filePath: largeFile, inline: true }); assert.equal(preview.error, 'file_too_large');
  const large = await steer.rpc('dl-large', 'file.downloadTicket', { filePath: largeFile }); assert.equal(large.result.bytes, limit);
  const largeUrl = `http://127.0.0.1:${gw.port}${large.result.url}`, largeHead = await fetch(largeUrl, { method: 'HEAD' });
  assert.equal(largeHead.status, 200); assert.equal(Number(largeHead.headers.get('content-length')), limit);
  fs.truncateSync(largeFile, limit + 1); assert.equal((await fetch(largeUrl)).status, 413);
  assert.equal((await steer.rpc('dl-over', 'file.downloadTicket', { filePath: largeFile })).error, 'file_too_large');
  const upTicket = await steer.rpc('u1', 'file.uploadTicket', { cascadeId: '11111111-1111-4111-8111-111111111111', fileName: 'upload.txt', sizeBytes: 11 });
  assert.equal(upTicket.ok, true);
  const upRes = await (await fetch(`http://127.0.0.1:${gw.port}${upTicket.result.url}`, { method: 'POST', body: 'new-content' })).json();
  assert.equal(upRes.ok, true); assert.notEqual(upRes.hostPath, uploadDest);
  assert.deepEqual([fs.readFileSync(uploadDest, 'utf8'), fs.readFileSync(upRes.hostPath, 'utf8')], ['original-content', 'new-content']);
});

test('Gateway enforces fail-closed edge authentication and rejects cloudflare-mtls or unknown transports', async (t) => {
  const tmpRoot = makeTmpDir(t, 'maga-rem-edge-'), servers = [];
  try {
    assert.throws(() => configMod.validateAndNormalizeConfig({ transport: 'cloudflare-mtls' }), /invalid_transport/);
    assert.throws(() => configMod.validateAndNormalizeConfig({ transport: 'custom-untrusted' }), /invalid_transport/);
    await assert.rejects(
      () => serverMod.createGatewayServer({ remoteDir: path.join(tmpRoot, 'mtls'), port: 0, writePid: false, config: { transport: 'cloudflare-mtls' } }),
      /invalid_transport/);
    const mtlsGuard = transportMod.createTransportGuard({ config: { transport: 'cloudflare-mtls', allowedHosts: ['127.0.0.1'] } });
    const mtlsCheck = await mtlsGuard.verifyEdgeTransport({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-client-cert-fingerprint': 'aa'.repeat(32) } });
    assert.deepEqual([mtlsCheck.ok, mtlsCheck.error], [false, 'unsupported_transport']);
    const gwLoop = await serverMod.createGatewayServer({ remoteDir: path.join(tmpRoot, 'loop'), port: 0, writePid: false }); servers.push(gwLoop);
    assert.equal((await fetch(`http://127.0.0.1:${gwLoop.port}/api/health`)).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${gwLoop.port}/api/health`, { headers: { 'X-Forwarded-For': '1.2.3.4' } })).status, 403);
    assert.equal((await fetch(`http://127.0.0.1:${gwLoop.port}/api/health`, { headers: { 'CF-Connecting-IP': '1.2.3.4' } })).status, 403);
    const gwTs = await serverMod.createGatewayServer({ remoteDir: path.join(tmpRoot, 'ts'), port: 0, writePid: false,
      config: { transport: 'tailscale-serve', tailscaleAllowedUsers: ['owner@example.com'] },
    });
    servers.push(gwTs);
    assert.equal((await fetch(`http://127.0.0.1:${gwTs.port}/api/health`)).status, 401);
    assert.equal((await fetch(`http://127.0.0.1:${gwTs.port}/api/health`, { headers: { 'Tailscale-User-Login': 'intruder@example.com' } })).status, 403);
    assert.equal((await fetch(`http://127.0.0.1:${gwTs.port}/api/health`, { headers: { 'Tailscale-User-Login': 'Owner@Example.com' } })).status, 200);
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rsaJwk = { ...publicKey.export({ format: 'jwk' }), kid: 'cf-key-1', alg: 'RS256', use: 'sig' }, fakeNowMs = 1_700_000_000_000;
    const nowSec = Math.floor(fakeNowMs / 1000);
    const signJwt = (hdr, payload) => {
      const h = Buffer.from(JSON.stringify(hdr)).toString('base64url'), p = Buffer.from(JSON.stringify(payload)).toString('base64url');
      const sig = crypto.sign('sha256', Buffer.from(`${h}.${p}`), privateKey).toString('base64url'); return `${h}.${p}.${sig}`;
    };
    const gwCf = await serverMod.createGatewayServer({ remoteDir: path.join(tmpRoot, 'cf'), port: 0, writePid: false, now: () => fakeNowMs,
      config: { transport: 'cloudflare-access', cfAccessTeamDomain: 'team.cloudflareaccess.com', cfAccessAud: 'aud-maga-1' },
      jwksFetcher: async () => ({ keys: [rsaJwk] }),
    });
    servers.push(gwCf);
    assert.equal((await fetch(`http://127.0.0.1:${gwCf.port}/api/health`)).status, 401);
    const goodJwt = signJwt(
      { alg: 'RS256', kid: 'cf-key-1' },
      { aud: ['aud-maga-1'], iss: 'https://team.cloudflareaccess.com', exp: nowSec + 120, nbf: nowSec - 5, email: 'owner@example.com' }
    );
    const badAudJwt = signJwt({ alg: 'RS256', kid: 'cf-key-1' }, { aud: ['wrong-aud'], exp: nowSec + 120 });
    const expiredJwt = signJwt({ alg: 'RS256', kid: 'cf-key-1' }, { aud: ['aud-maga-1'], exp: nowSec - 1 });
    assert.equal((await fetch(`http://127.0.0.1:${gwCf.port}/api/health`, { headers: { 'Cf-Access-Jwt-Assertion': goodJwt } })).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${gwCf.port}/api/health`, { headers: { 'Cf-Access-Jwt-Assertion': badAudJwt } })).status, 401);
    assert.equal((await fetch(`http://127.0.0.1:${gwCf.port}/api/health`, { headers: { 'Cf-Access-Jwt-Assertion': expiredJwt } })).status, 401);
  } finally { await Promise.allSettled(servers.map((s) => s.close())); }
});

test('Pairing TURBO fail-closed, 5-failure lockout, domain-separated hello, epoch/seq0 zero-race, stream non-ring, live revocation 4001 & watch leak guard', async (t) => {
  const tmpRoot = makeTmpDir(t, 'maga-rem-ws-'), remoteDir = path.join(tmpRoot, 'remote');
  let udsServer = null, gw = null, gwRestarted = null; const openSockets = [];
  try {
    const kp = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const publicKeyJwk = await crypto.webcrypto.subtle.exportKey('jwk', kp.publicKey); let clockMs = 1_700_000_000_000;
    const gwNoUds = await serverMod.createGatewayServer({
      remoteDir: path.join(tmpRoot, 'no-uds'), sockPath: configMod.resolveSockPath(path.join(tmpRoot, 'no-uds-missing')), port: 0, now: () => clockMs,
      writePid: false,
    });
    try {
      configMod.writePairing(
        { code: 'NO-UDS-CODE', role: 'observe', gatewayFingerprint: gwNoUds.gatewayFingerprint, createdAt: clockMs, expiresAt: clockMs + 60_000 },
        { remoteDir: gwNoUds.paths.remoteDir });
      const noAck = await pair(gwNoUds, 'NO-UDS-CODE', publicKeyJwk, false); assert.equal(noAck.status, 400);
      assert.equal((await noAck.json()).error, 'turbo_acknowledgement_required');
    } finally { await gwNoUds.close(); }
    configMod.ensureRemoteDir(remoteDir);
    let emitDuringWelcome = true;
    udsServer = await createFakeUdsServer(remoteDir, { globalPreset: 3, hostAttached: true, listDelayMs: 50, watchDelayMs: 60,
      onListStart: () => {
        if (!emitDuringWelcome) return;
        emitDuringWelcome = false;
        setTimeout(() => { udsServer.pushTap({ kind: 'summaries', ts: clockMs, data: { duringWelcome: true } }); }, 15);
      } });
    gw = await serverMod.createGatewayServer({
      remoteDir, port: 0, now: () => clockMs, helloTimeoutMs: 120, tapDeactivateDelayMs: 70, revocationCheckMs: 50,
    });
    configMod.writePairing(
      { code: 'ONCE-PAIR-CODE', role: 'steer', gatewayFingerprint: gw.gatewayFingerprint, createdAt: clockMs, expiresAt: clockMs + 60_000 },
      { remoteDir });
    assert.equal((await pair(gw, 'ONCE-PAIR-CODE', publicKeyJwk, false)).status, 400);
    const pairedRes = await pair(gw, 'ONCE-PAIR-CODE', publicKeyJwk, true); assert.equal(pairedRes.status, 200); const paired = await pairedRes.json();
    assert.equal(paired.ok, true); assert.equal(fs.existsSync(gw.paths.pairingFile), false, 'pairing code consumed immediately');
    fs.writeFileSync(gw.paths.devicesLockFile, JSON.stringify({ pid: 999999, ts: Date.now() - 10_000 }));
    let lockCallbackRan = false;
    await configMod.withDevicesLock(() => { lockCallbackRan = true; }, { remoteDir, staleMs: 5000 });
    assert.deepEqual([lockCallbackRan, fs.existsSync(gw.paths.devicesLockFile)], [true, false]);
    for (const status of [401, 401, 401, 401, 401, 429]) assert.equal((await pair(gw, 'BAD', publicKeyJwk, true)).status, status);
    clockMs += 60_001;
    const chBad = await (await fetch(`http://127.0.0.1:${gw.port}/api/auth/challenge`)).json();
    const legacySig = Buffer.from(await crypto.webcrypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, new TextEncoder().encode(`${chBad.nonce}:${paired.deviceId}:0`)
      )
    ).toString('base64url');
    const wsBad = await rawWsUpgrade(gw.port, { Origin: `http://127.0.0.1:${gw.port}` });
    openSockets.push(wsBad.socket);
    const rBad = readServerFrames(wsBad.socket, wsBad.head);
    sendWsJson(wsBad.socket, {
            type: 'hello', protocol: 'maga-remote/1', deviceId: paired.deviceId, nonce: chBad.nonce, signature: legacySig, lastSeq: 0, lastEpoch: '',
          });
    assert.equal((await readJson(rBad)).error, 'invalid_signature');
    wsBad.socket.destroy();
    const devicesRawBeforeHello = fs.readFileSync(gw.paths.devicesFile, 'utf8'); const device = { kp, deviceId: paired.deviceId };
    const { ws: ws1, reader: r1, welcome } = await connectClient(openSockets, gw, device, { Origin: `http://127.0.0.1:${gw.port}` });
    assert.equal(welcome.epoch, gw.epoch); assert.deepEqual([welcome.seq, welcome.conversations.length], [0, 1]);
    const bufferedDelta = await readJson(r1); assert.deepEqual([bufferedDelta.type, bufferedDelta.seq, bufferedDelta.data.duringWelcome], ['delta', 1, true]);
    assert.equal(fs.readFileSync(gw.paths.devicesFile, 'utf8'), devicesRawBeforeHello); assert.equal(fs.existsSync(gw.paths.deviceLastSeenFile), true);
    assert.ok(configMod.readDeviceLastSeen({ remoteDir })[paired.deviceId] > 0);
    const cid = '11111111-1111-4111-8111-111111111111';
    sendWsJson(ws1.socket, { type: 'req', reqId: 'w2', method: 'convo.send', params: { cascadeId: cid, text: 'hi', idempotencyKey: 'k-turbo-0001' } });
    const forbid = await readJson(r1); assert.deepEqual([forbid.ok, forbid.error], [false, 'turbo_write_confirmation_required']);
    udsServer.pushTap({ kind: 'stream', ts: clockMs, data: { cascadeId: cid, stepIdx: 1, offset: 0, chunk: 'stream-part-1', reset: true } });
    const streamMsg = await readJson(r1);
    assert.deepEqual([streamMsg.type, streamMsg.kind, streamMsg.data.chunk, streamMsg.seq], ['delta', 'stream', 'stream-part-1', undefined]);
    sendWsJson(ws1.socket, { type: 'req', reqId: 'w1', method: 'convo.watch', params: { cascadeId: cid, watch: true } }); await delay(15); ws1.socket.destroy();
    await delay(130); assert.ok(udsServer.calls.some((c) => c.method === 'convo.watch' && c.params.cascadeId === cid && c.params.watch === false));
    assert.ok(udsServer.calls.some((c) => c.method === 'tap.setActive' && c.params.active === false));
    for (let i = 0; i < 600; i += 1) {
      udsServer.pushTap({ kind: 'stream', ts: clockMs + i, data: { cascadeId: cid, stepIdx: 1, offset: i, chunk: 'x', reset: false } });
    }
    udsServer.pushTap({ kind: 'summaries', ts: clockMs + 601, data: { n: 2 } }); await delay(40);
    const { ws: ws2, reader: r2, welcome: deltas } = await hello(openSockets, gw, device, 1, gw.epoch); assert.equal(deltas.type, 'deltas');
    assert.equal(deltas.epoch, gw.epoch); assert.deepEqual(deltas.items.map((x) => x.seq), [2]);
    sendWsJson(ws2.socket, { type: 'req', reqId: 'w-live', method: 'convo.watch', params: { cascadeId: cid, watch: true } });
    assert.equal((await readJson(r2)).ok, true);
    const callsBeforeRevoke = udsServer.calls.length;
    await configMod.withDevicesLock(() => {
      const devs = configMod.readDevices({ remoteDir }); devs[0].revokedAt = clockMs; configMod.writeDevices(devs, { remoteDir });
    }, { remoteDir });
    await expectClose(r2, 4001); await delay(30);
    assert.ok(
      udsServer.calls.slice(callsBeforeRevoke).some((c) => c.method === 'convo.watch' && c.params.cascadeId === cid && c.params.watch === false),
      'kicking revoked client releases active watch');
    ws2.socket.destroy();
    await configMod.withDevicesLock(() => {
      const devs = configMod.readDevices({ remoteDir }); devs[0].revokedAt = null; configMod.writeDevices(devs, { remoteDir });
    }, { remoteDir });
    const oldEpoch = gw.epoch; await gw.close(); gw = null;
    gwRestarted = await serverMod.createGatewayServer({ remoteDir, port: 0, now: () => clockMs, writePid: false });
    assert.notEqual(gwRestarted.epoch, oldEpoch);
    const { welcome: restartWelcome } = await hello(openSockets, gwRestarted, device, 1, oldEpoch);
    assert.equal(restartWelcome.type, 'welcome', 'gateway restart with new epoch forces full welcome'); assert.equal(restartWelcome.epoch, gwRestarted.epoch);
  } finally {
    for (const s of openSockets) { try { s.destroy(); } catch {} }
    await gw?.close().catch(() => {});
    await gwRestarted?.close().catch(() => {});
    await udsServer?.close().catch(() => {});
  } });

test('remote-bridge enforces UUID whitelist, DESC LIMIT pagination, >1.5MB budget, transcript tailing, and daemon --once safety', async (t) => {
  const tmpRoot = makeTmpDir(t, 'maga-rem-bridge-'), bridgeMod = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'remote-bridge.mjs')).href);
  const remoteDir = path.join(tmpRoot, 'remote'), sockPath = configMod.resolveSockPath(remoteDir);
  try {
    await bridgeMod.initRemoteBridge({
      env: { MAGA_REMOTE_STATE_DIR: remoteDir }, gatewayScript: path.join(tmpRoot, 'nonexistent-gateway.mjs'),
    });
    const badSnap = await udsRpcCall(sockPath, 'convo.snapshot', { cascadeId: '../bad-id' });
    assert.deepEqual([badSnap.ok, badSnap.error], [false, 'invalid_cascade_id']);
    const badWatch = await udsRpcCall(sockPath, 'convo.watch', { cascadeId: 'not-a-uuid', watch: true });
    assert.deepEqual([badWatch.ok, badWatch.error], [false, 'invalid_cascade_id']);
    const badMethod = await udsRpcCall(sockPath, 'convo.unknownMethod', { cascadeId: '11111111-1111-4111-8111-111111111111' });
    assert.deepEqual([badMethod.ok, badMethod.error], [false, 'method_not_supported']);
    await bridgeMod.shutdownRemoteBridge();
    const agDir = path.join(tmpRoot, 'antigravity'), cid = '22222222-2222-4222-8222-222222222222', convDir = path.join(agDir, 'conversations');
    const txDir = path.join(agDir, 'brain', cid, '.system_generated', 'logs'); fs.mkdirSync(convDir, { recursive: true });
    fs.mkdirSync(txDir, { recursive: true });
    const agConfigPath = path.join(tmpRoot, 'ag-config.json'); fs.writeFileSync(agConfigPath, JSON.stringify({ userSettings: { globalPreset: 2 } }));
    const sumDb = new DatabaseSync(path.join(agDir, 'conversation_summaries.db'));
    sumDb.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, step_count INTEGER, last_modified_time TEXT, status TEXT,
      project_id TEXT, agent_name TEXT, parent_conversation_id TEXT, not_fully_idle INTEGER, killed INTEGER)`);
    sumDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(cid, 'Disk Paginated Convo', 'Preview text', 260, '2026-11-26T00:00:00.000Z', 'IDLE', 'proj-1', '', '', 0, 0);
    sumDb.close(); createTrajectoryDb(path.join(convDir, `${cid}.db`), Array.from({ length: 260 }, (_, idx) => ({ stepType: idx % 2 ? 15 : 14, status: 3 })));
    const txLines = [];
    for (let i = 0; i < 260; i += 1) {
      const pad = i < 60 ? 'OLD_'.repeat(600) : 'NEW_'.repeat(2500); // Newest 200 steps exceed 1.5MB before budget trimming
      txLines.push(JSON.stringify({
          step_index: i, type: i % 2 === 0 ? 'USER_INPUT' : 'PLANNER_RESPONSE', status: 'DONE', content: `step-${i}-${pad}`,
          thinking: `think-${i}-${'T'.repeat(2000)}`, created_at: '2026-11-26T00:00:01Z' }));
    }
    const txPayload = txLines.join('\n') + '\n'; assert.ok(Buffer.byteLength(txPayload, 'utf8') > 600 * 1024);
    fs.writeFileSync(path.join(txDir, 'transcript.jsonl'), txPayload);
    const diskList = bridgeMod.readConversationListFromDisk({ antigravityDir: agDir, agConfigPath });
    assert.deepEqual([diskList.source, diskList.globalPreset], ['disk', 2]); assert.equal(diskList.conversations[0].id, cid);
    const page1 = bridgeMod.readConversationSnapshotFromDisk(cid, { antigravityDir: agDir }); assert.deepEqual([page1.source, page1.hasMore], ['disk', true]);
    assert.ok(Number.isInteger(page1.nextBeforeIdx) && page1.nextBeforeIdx > 0);
    assert.equal(page1.steps.at(-1).idx, 259, 'DESC LIMIT returns latest steps up to 259');
    assert.ok(Buffer.byteLength(JSON.stringify(page1), 'utf8') <= Math.floor(1.5 * 1024 * 1024));
    const page2 = bridgeMod.readConversationSnapshotFromDisk(cid, { antigravityDir: agDir, beforeIdx: page1.nextBeforeIdx }); assert.equal(page2.source, 'disk');
    assert.ok(page2.steps.length > 0); assert.ok(page2.steps.every((s) => s.idx < page1.nextBeforeIdx));
    const badDisk = bridgeMod.readConversationSnapshotFromDisk('../../etc/passwd', { antigravityDir: agDir });
    assert.deepEqual([badDisk.ok, badDisk.error], [false, 'invalid_cascade_id']);
    const onceStateDir = path.join(tmpRoot, 'daemon-once-state'), onceUserDir = path.join(tmpRoot, 'daemon-once-user');
    const onceRemoteDir = path.join(tmpRoot, 'daemon-once-remote'), onceSock = configMod.resolveSockPath(onceRemoteDir); configMod.ensureRemoteDir(onceRemoteDir);
    configMod.saveRemoteConfig({ enabled: true, port: 18995 }, { remoteDir: onceRemoteDir });
    const out = execFileSync(process.execPath, [path.join(REPO, 'core', 'daemon.mjs'), '--once', '--user-dir', onceUserDir], {
      encoding: 'utf8', timeout: 8000,
      env: {
        ...process.env, HOME: tmpRoot, ANTI_CLAUDE_STATE_DIR: onceStateDir, ANTI_CLAUDE_USER_DIR: onceUserDir, ANTI_CLAUDE_NO_CDP_BOOTSTRAP: '1',
        MAGA_REMOTE_STATE_DIR: onceRemoteDir, MAGA_REMOTE_SOCK_PATH: onceSock },
    });
    assert.equal(typeof out, 'string'); assert.equal(fs.existsSync(onceSock), false, 'daemon --once must not start UDS bridge');
    assert.equal(fs.existsSync(path.join(onceRemoteDir, 'gateway.pid')), false, 'daemon --once must not spawn gateway');
  } finally { await bridgeMod.shutdownRemoteBridge().catch(() => {}); }
});

test('buildRemotePwa(), CLI remote lifecycle (#pair=, live revoke kick 4001), and doctor localhost/cloudflare-mtls checks', async (t) => {
  const tmpRoot = makeTmpDir(t, 'maga-rem-cli-'), tmpDist = path.join(tmpRoot, 'pwa-dist'), tmpStateDir = path.join(tmpRoot, 'anti-claude-state');
  const tmpRemoteDir = path.join(tmpRoot, 'remote-state'), tmpSockPath = configMod.resolveSockPath(path.join(tmpRoot, 'missing-bridge')); let childGw = null;
  const openSockets = [];
  try {
    const { buildRemotePwa } = await import(pathToFileURL(path.join(REPO, 'studio', 'build.mjs')).href), buildRes = await buildRemotePwa({ outDir: tmpDist });
    assert.equal(buildRes.ok, true);
    for (const f of ['app.js', 'styles.css', 'index.html', 'manifest.webmanifest', 'sw.js']) { assert.equal(fs.existsSync(path.join(tmpDist, f)), true, `Missing built PWA file ${f}`); }
    const freePort = await getFreePort(t);
    const cliEnv = { ...process.env, ANTI_CLAUDE_STATE_DIR: tmpStateDir, MAGA_REMOTE_STATE_DIR: tmpRemoteDir, MAGA_REMOTE_SOCK_PATH: tmpSockPath };
    const runCli = (args, { allowNonZero = false } = {}) =>
      new Promise((resolve, reject) => {
        execFile(process.execPath, [path.join(REPO, 'studio', 'cli.mjs'), ...args], { encoding: 'utf8', env: cliEnv }, (err, stdout, stderr) => {
          if (err && !allowNonZero) { err.stderr = stderr; err.stdout = stdout; reject(err); return; }
          resolve({ exitCode: err ? err.code || 1 : 0, json: stdout ? JSON.parse(stdout) : null, stderr });
        });
      });
    configMod.ensureRemoteDir(tmpRemoteDir);
    configMod.writeJsonAtomic(path.join(tmpRemoteDir, 'config.json'), { enabled: true, port: freePort, host: 'localhost', transport: 'cloudflare-mtls' });
    const badStatus = await runCli(['remote', 'status']), issueCodes = badStatus.json.diagnostics.dangerousIssues.map((x) => x.code);
    assert.equal(badStatus.json.diagnostics.ok, false); assert.ok(issueCodes.includes('non_loopback_bind')); assert.ok(issueCodes.includes('invalid_transport'));
    fs.rmSync(path.join(tmpRemoteDir, 'config.json'), { force: true });
    const onRes = (await runCli(['remote', 'on', '--port', String(freePort), '--transport', 'loopback'])).json;
    assert.deepEqual([onRes.ok, onRes.config.enabled], [true, true]); assert.equal(onRes.config.port, freePort);
    if (configMod.isPosixPermsEnforced()) {
      assert.deepEqual([fs.statSync(tmpRemoteDir).mode & 0o777, fs.statSync(path.join(tmpRemoteDir, 'config.json')).mode & 0o777], [0o700, 0o600]);
    }
    childGw = spawn(process.execPath, [path.join(GW_DIR, 'server.mjs')], { env: cliEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise((resolve, reject) => {
      let buf = ''; const t = setTimeout(() => reject(new Error('gateway_spawn_timeout')), 4000);
      childGw.stdout.on('data', (d) => { buf += d.toString('utf8'); if (buf.includes('maga_remote_gateway_listening')) { clearTimeout(t); resolve(); } });
      childGw.once('exit', (code) => { clearTimeout(t); reject(new Error(`gateway_exited_${code}`)); });
    });
    const statusRes = (await runCli(['remote', 'status'])).json;
    assert.deepEqual([statusRes.ok, statusRes.gateway.running, statusRes.gateway.healthStatus], [true, true, 'ok']);
    const pairRes = (await runCli(['remote', 'pair', '--role', 'observe', '--ttl', '60'])).json; assert.equal(pairRes.ok, true);
    assert.ok(pairRes.localUrl.includes(`/#pair=${encodeURIComponent(pairRes.code)}`)); assert.equal(pairRes.localUrl.includes('?pair='), false);
    const kp = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const publicKeyJwk = await crypto.webcrypto.subtle.exportKey('jwk', kp.publicKey);
    const complete = await (
      await fetch(`http://127.0.0.1:${freePort}/api/pair/complete`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: pairRes.code, deviceName: 'CLI Test Device', publicKeyJwk, turboAcknowledged: true }) })
    ).json();
    assert.equal(complete.ok, true);
    const { reader } = await connectClient(openSockets, { port: freePort }, { kp, deviceId: complete.deviceId });
    const revRes = (await runCli(['remote', 'revoke', complete.deviceId])).json; assert.equal(revRes.ok, true); assert.ok(revRes.revokedAt);
    await expectClose(reader, 4001); const devsAfter = (await runCli(['remote', 'devices'])).json; assert.deepEqual([devsAfter.active, devsAfter.revoked], [0, 1]);
    const offRes = (await runCli(['remote', 'off'])).json;
    assert.deepEqual([offRes.ok, offRes.enabled, offRes.stopped, fs.existsSync(path.join(tmpRemoteDir, 'gateway.pid'))], [true, false, true, false]);
  } finally {
    for (const s of openSockets) { try { s.destroy(); } catch {} }
    if (childGw && childGw.exitCode === null) { try { childGw.kill('SIGKILL'); } catch {} }
  } });

test('Phase 1 Gateway Write Security: RBAC, demotion 4003, TURBO recheck, durable idempotency, non-blocking ping, rate limit & non-loopback Origin', async (t) => {
  const tmpRoot = makeTmpDir(t, 'maga-rem-p1gw-'), openSockets = [], servers = []; let udsServer = null;
  try {
    const tsCfg = configMod.validateAndNormalizeConfig({ transport: 'tailscale-serve', tailscaleAllowedUsers: ['owner@example.com'] });
    assert.equal(tsCfg.allowLocalPairingWithoutEdge, false);
    const gwTs = await serverMod.createGatewayServer({ remoteDir: path.join(tmpRoot, 'ts-gw'), port: 0, writePid: false,
      config: { transport: 'tailscale-serve', tailscaleAllowedUsers: ['owner@example.com'] },
    });
    servers.push(gwTs);
    const noOriginUpgrade = await rawWsUpgrade(gwTs.port, { 'Tailscale-User-Login': 'owner@example.com' });
    assert.equal(noOriginUpgrade.status, 403, 'non-loopback transport must reject WS upgrade missing Origin');
    const withOriginUpgrade = await rawWsUpgrade(gwTs.port, { 'Tailscale-User-Login': 'owner@example.com', Origin: `http://127.0.0.1:${gwTs.port}` });
    assert.equal(withOriginUpgrade.status, 101);
    openSockets.push(withOriginUpgrade.socket); await gwTs.close();
    const remoteDir = path.join(tmpRoot, 'gw-writes'), writeToken = 'uds-boot-token-0123456789abcdef';
    const writeCalls = []; let writeDelayMs = 0;
    udsServer = await createFakeUdsServer(remoteDir, { globalPreset: 3, expectedUdsToken: writeToken,
      onWrite: async (req) => {
        if (writeDelayMs > 0) await delay(writeDelayMs);
        writeCalls.push({ method: req.method, params: req.params }); return { ok: true, cascadeId: req.params.cascadeId, method: req.method };
      } });
    let gw = await serverMod.createGatewayServer({
      remoteDir, port: 0, writePid: false, udsWriteToken: writeToken, maxWritesPerMinute: 3, maxConcurrentWrites: 4,
    });
    servers.push(gw);
    const devObs = await enroll(gw, 'observe', 'Observer'), devSteer1 = await enroll(gw, 'steer', 'Steer-1');
    const devSteer2 = await enroll(gw, 'steer', 'Steer-2'), cObs = await connectClient(openSockets, gw, devObs), c1 = await connectClient(openSockets, gw, devSteer1);
    const c2 = await connectClient(openSockets, gw, devSteer2); assert.equal(c1.welcome.deviceRole, 'steer'); const cid = '33333333-3333-4333-8333-333333333333';
    const send = (client, id, text, idempotencyKey, turboWriteConfirmed) =>
      request(client, id, 'convo.send', { cascadeId: cid, text, idempotencyKey, turboWriteConfirmed });
    const obsRes = await send(cObs, 'obs-send', 'hello', 'k-obs-1111', true); assert.deepEqual([obsRes.ok, obsRes.error], [false, 'forbidden_role_observe']);
    for (const preset of [3, null]) {
      udsServer.options.globalPreset = preset;
      const reply = await send(c1, 'turbo-' + preset, 'unconfirmed', 'k-turbo-001', false); assert.equal(reply.error, 'turbo_write_confirmation_required');
    }
    const secretPrompt = 'TOP_SECRET_PROMPT_DO_NOT_LOG_12345'; const persist = (client, id) => send(client, id, secretPrompt, 'k-send-persist-1', true);
    const sendOk = await persist(c1, 'send-ok'); assert.deepEqual([sendOk.ok, writeCalls.length], [true, 1]);
    const auditRaw = fs.readFileSync(gw.paths.auditFile, 'utf8');
    assert.equal(auditRaw.includes(secretPrompt), false, 'audit.jsonl must never log plaintext prompt text');
    const writeEvt = gw.audit.readTail(10).find((e) => e.event === 'remote_write');
    assert.equal(writeEvt.textSha256, crypto.createHash('sha256').update(secretPrompt, 'utf8').digest('hex'));
    const c1Re = await connectClient(openSockets, gw, devSteer1); const rep1 = await persist(c1Re, 'send-replay-1');
    assert.deepEqual([rep1.ok, rep1.replayed, writeCalls.length], [true, true, 1]);
    const oldEpoch = gw.epoch; await gw.close();
    gw = await serverMod.createGatewayServer({
      remoteDir, port: 0, writePid: false, udsWriteToken: writeToken, maxWritesPerMinute: 3, maxConcurrentWrites: 4,
    });
    servers.push(gw); assert.notEqual(gw.epoch, oldEpoch);
    const c1Restart = await connectClient(openSockets, gw, devSteer1), c2Restart = await connectClient(openSockets, gw, devSteer2);
    const rep2 = await persist(c1Restart, 'send-replay-2'); assert.deepEqual([rep2.ok, rep2.replayed, writeCalls.length], [true, true, 1]); writeDelayMs = 180;
    sendWsJson(c1Restart.ws.socket, {
        type: 'req', reqId: 'slow-approve', method: 'convo.approve',
        params: { cascadeId: cid, stepIndex: 2, waitingStepHash: 'abcdef0123456789', decision: 'allow_once', idempotencyKey: 'k-app-slow-1' },
      });
    sendWsJson(c1Restart.ws.socket, { type: 'ping', ts: 98765 });
    const firstFrame = await readJson(c1Restart.reader); assert.equal(firstFrame.type, 'pong', 'ping/pong must bypass in-flight slow write');
    assert.equal(firstFrame.ts, 98765);
    const appRes = await readJson(c1Restart.reader); assert.equal(appRes.ok, true); writeDelayMs = 0;
    for (const [client, id, allowed] of [[c1Restart, 'c1-2', true], [c1Restart, 'c1-3', true], [c1Restart, 'c1-4', false], [c2Restart, 'c2-1', true]]) {
      const result = await request(client, id, 'convo.cancel', { cascadeId: cid, idempotencyKey: 'cancel-' + id });
      if (allowed) assert.equal(result.ok, true);
      else assert.equal(result.error, 'write_rate_limited');
    }
    await configMod.withDevicesLock(() => {
      const devs = configMod.readDevices({ remoteDir }), target = devs.find((d) => d.deviceId === devSteer2.deviceId); target.role = 'observe';
      configMod.writeDevices(devs, { remoteDir });
    }, { remoteDir });
    await expectClose(c2Restart.reader, 4003);
  } finally {
    for (const s of openSockets) { try { s.destroy(); } catch {} }
    for (const srv of servers) { await srv.close().catch(() => {}); }
    await udsServer?.close().catch(() => {});
  } });

test('Phase 1 Bridge & Tap: per-boot UDS token, zero-disk-write, multi-window convo.owns routing & Tap invoke CAS/ONCE/TURBO', async (t) => {
  const tmpRoot = makeTmpDir(t, 'maga-rem-p1br-'), bridgeMod = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'remote-bridge.mjs')).href);
  const { attachedTargets } = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'env.mjs')).href);
  const { createRemoteTapModule } = await import(pathToFileURL(path.join(REPO, 'desktop', 'modules', 'remote-tap.mjs')).href);
  const cid1 = '44444444-4444-4444-8444-444444444441', cid2 = '55555555-5555-4555-8555-555555555552', remoteDir = path.join(tmpRoot, 'remote');
  const sockPath = configMod.resolveSockPath(remoteDir), bootToken = 'bridge-boot-secret-token-9988', prevTargets = Array.from(attachedTargets.entries());
  try {
    attachedTargets.clear();
    await bridgeMod.initRemoteBridge({
      env: { MAGA_REMOTE_STATE_DIR: remoteDir, MAGA_REMOTE_UDS_TOKEN: bootToken },
      gatewayScript: path.join(tmpRoot, 'missing-gw.mjs'),
    });
    for (const token of [undefined, 'wrong-token']) assert.equal((await udsRpcCall(sockPath, 'convo.send', { cascadeId: cid1, text: 'hi' }, token)).error, 'uds_unauthorized');
    const noHost = await udsRpcCall(sockPath, 'convo.send', { cascadeId: cid1, text: 'hi' }, bootToken);
    assert.deepEqual([noHost.ok, noHost.error], [false, 'host_not_attached']);
    const hostACalls = [], hostBCalls = [];
    const makeMockEntry = (id, ownedCid, score, callLog) => ({ id, type: 'page', hostConfirmed: true, trustedContextId: 1, ws: { readyState: 1 },
      _remoteCap: { ok: true, globalPreset: 2, capabilities: { reduxSummaries: true, sendMessage: true, approval: true, cancel: true } },
      _remoteCapScore: score,
      async send(method, params) {
        if (method === 'Runtime.evaluate') {
          const expr = String(params.expression || '');
          if (expr.includes('getCapabilities')) { return { result: { result: { value: { ok: true, globalPreset: 2 } } } }; }
          if (expr.includes('"convo.owns"')) {
            return { result: { result: { value: { ok: true, owned: expr.includes(ownedCid), active: expr.includes(ownedCid) } } } };
          }
          callLog.push(expr); return { result: { result: { value: { ok: true, routedTo: id } } } };
        }
        return {};
      } });
    attachedTargets.set('host-A', makeMockEntry('host-A', cid1, 10, hostACalls)); attachedTargets.set('host-B', makeMockEntry('host-B', cid2, 20, hostBCalls));
    const route1 = await udsRpcCall(sockPath, 'convo.send', { cascadeId: cid1, text: 'to-A' }, bootToken);
    assert.deepEqual([route1.ok, route1.result.routedTo, hostACalls.length, hostBCalls.length], [true, 'host-A', 1, 0]);
    const route2 = await udsRpcCall(sockPath, 'convo.cancel', { cascadeId: cid2 }, bootToken);
    assert.deepEqual([route2.ok, route2.result.routedTo, hostBCalls.length], [true, 'host-B', 1]);
    await bridgeMod.shutdownRemoteBridge(); const { JSDOM } = await import('jsdom');
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: `https://127.0.0.1:60000/c/${cid1}` });
    const keys = ['window', 'document'], prevGlobals = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
    globalThis.window = dom.window; globalThis.document = dom.window.document;
    let currentPreset = 3; // TURBO
    const stepObj = { stepIndex: 4, trajectoryId: 'traj-live-1', interactionCase: 'permission', toolName: 'run_command', action: 'permission',
      commandLine: 'rm ' + '-rf ./tmp-build',
    };
    const lsCalls = [];
    const mockStore = { subscribe: () => () => {},
      getState: () => ({ userStatus: { permissionSettings: { globalPreset: currentPreset } },
        trajectorySummaries: { summaries: { [cid1]: { summary: 'Live Tap Convo',
              waitingSteps: [{ stepIndex: stepObj.stepIndex,
                  step: { metadata: {
                      sourceTrajectoryStepInfo: { trajectoryId: stepObj.trajectoryId, stepIndex: stepObj.stepIndex },
                      toolCall: { name: `tool:${stepObj.toolName}` },
                    }, requestedInteraction: { interaction: { case: 'permission', value: { commandLine: stepObj.commandLine } } },
                    step: { case: 'runCommand', value: { commandLine: stepObj.commandLine } } } }] } } } }),
    };
    const mockLsClient = { sendUserCascadeMessage: async (arg) => lsCalls.push({ fn: 'send', arg }),
      handleCascadeUserInteraction: async (cidArg, intArg) => lsCalls.push({ fn: 'interact', cidArg, intArg }),
      cancelCascadeInvocation: async (arg) => lsCalls.push({ fn: 'cancel', arg }),
      createAgentStateProviderForConvo: () => ({ getState: () => null, onDidChange: () => ({ dispose: () => {} }), dispose: () => {} }),
      getCascadeTrajectory: async () => ({ trajectory: { steps: [] } }),
    };
    const rootEl = dom.window.document.getElementById('root');
    rootEl.__reactContainer$test = { memoizedProps: { store: mockStore, lsClient: mockLsClient }, child: null, sibling: null };
    const tap = createRemoteTapModule({ state: { disposed: false } });
    try {
      const api = dom.window.__agRemoteTap; assert.equal((await api.invoke('eval.arbitrary', { cascadeId: cid1 })).error, 'disallowed_invoke_method');
      const owns = await api.invoke('convo.owns', { cascadeId: cid1 });
      assert.deepEqual(owns, { ok: true, owned: true, active: true, visible: !dom.window.document.hidden });
      const turboBlocked = await api.invoke('convo.send', { cascadeId: cid1, text: 'hello' }); assert.equal(turboBlocked.error, 'turbo_write_confirmation_required');
      const sent = await api.invoke('convo.send', { cascadeId: cid1, text: 'hello', turboWriteConfirmed: true });
      assert.deepEqual([sent.ok, lsCalls.at(-1)], [true, { fn: 'send', arg: { cascadeId: cid1, items: [{ chunk: { case: 'text', value: 'hello' } }] } }]);
      const staleApp = await api.invoke('convo.approve', { cascadeId: cid1, stepIndex: 4, waitingStepHash: '0000000000000000', decision: 'allow_once' });
      assert.equal(staleApp.error, 'waiting_step_mismatch');
      const sumList = api.listSummaries(), normalizedFromTap = sumList.conversations[0].waitingSteps[0];
      const expectedHash = bridgeMod.computeWaitingStepHash(cid1, normalizedFromTap); assert.equal(expectedHash, bridgeMod.computeWaitingStepHash(cid1, stepObj));
      const okApp = await api.invoke('convo.approve', { cascadeId: cid1, stepIndex: 4, waitingStepHash: expectedHash, decision: 'allow_once' });
      assert.equal(okApp.ok, true);
      assert.deepEqual(lsCalls.at(-1), { fn: 'interact', cidArg: cid1,
        intArg: { trajectoryId: 'traj-live-1', stepIndex: 4, interaction: { case: 'permission', value: { allow: true, scope: 1 } } },
      });
      const canceled = await api.invoke('convo.cancel', { cascadeId: cid1, killBackgroundTasks: true });
      assert.deepEqual([canceled.ok, lsCalls.at(-1)], [true, { fn: 'cancel', arg: { cascadeId: cid1, killBackgroundTasks: true } }]);
      const hashActA = bridgeMod.computeWaitingStepHash(cid1, { ...stepObj, action: 'actA', commandLine: '' });
      const hashActB = bridgeMod.computeWaitingStepHash(cid1, { ...stepObj, action: 'actB', commandLine: '' });
      assert.notEqual(hashActA, hashActB, 'computeWaitingStepHash must include action when commandLine is empty');
      const denyApp = await api.invoke('convo.approve', { cascadeId: cid1, stepIndex: 4, waitingStepHash: expectedHash, decision: 'deny' });
      assert.equal(denyApp.ok, true);
      assert.deepEqual(lsCalls.at(-1), { fn: 'interact', cidArg: cid1,
        intArg: { trajectoryId: 'traj-live-1', stepIndex: 4, interaction: { case: 'permission', value: { allow: false, scope: 1 } } },
      });
      for (const unsafePreset of [0, '', false, null, undefined, 3]) {
        currentPreset = unsafePreset;
        const blocked = await api.invoke('convo.send', { cascadeId: cid1, text: 'check-unsafe' }); assert.equal(blocked.error, 'turbo_write_confirmation_required');
      }
      currentPreset = 1;
      const safeSend = await api.invoke('convo.send', { cascadeId: cid1, text: 'check-safe-1' }); assert.equal(safeSend.ok, true);
    } finally {
      tap.dispose(); dom.window.close();
      for (const [k, desc] of prevGlobals.entries()) { if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k]; }
    }
  } finally {
    attachedTargets.clear();
    for (const [k, v] of prevTargets) attachedTargets.set(k, v);
    await bridgeMod.shutdownRemoteBridge().catch(() => {});
  } });

test('Phase 1 Red-Team regressions: same-key race, semaphore cap, payload hash conflict, outcome_unknown persistence, preset allowlist & health consistency', async (t) => {
  const tmpRoot = makeTmpDir(t, 'maga-rem-p1rt-'), openSockets = [], servers = []; let udsServer = null;
  try {
    const remoteDir = path.join(tmpRoot, 'remote'), writeToken = 'rt-uds-token-0123456789abcdef';
    const writeCalls = [];
    let writeHandler = async (req) => { writeCalls.push(req); return { ok: true, cascadeId: req.params.cascadeId, method: req.method }; };
    udsServer = await createFakeUdsServer(remoteDir, {
      globalPreset: 2, expectedUdsToken: writeToken, healthDelayMs: 60, writeDelayMs: 20, onWrite: async (req) => writeHandler(req),
    });
    let gw = await serverMod.createGatewayServer({
      remoteDir, port: 0, writePid: false, udsWriteToken: writeToken, maxWritesPerMinute: 30, maxConcurrentWrites: 2,
    });
    servers.push(gw);
    const devSteer = await enroll(gw, 'steer', 'RT-Steer'), devObs = await enroll(gw, 'observe', 'RT-Obs'), cSteer = await connectClient(openSockets, gw, devSteer);
    const cObs = await connectClient(openSockets, gw, devObs), cidA = '66666666-6666-4666-8666-666666666661', cidB = '77777777-7777-4777-8777-777777777772';
    const sendFrame = (client, frame) => { sendWsJson(client.ws.socket, frame); };
    const nextResFrames = async (reader, count) => {
      const map = new Map();
      for (let i = 0; i < count; i += 1) { const msg = await readJson(reader); map.set(msg.reqId, msg); }
      return map;
    };
    writeCalls.length = 0; const payload = { cascadeId: cidA, text: 'same payload', idempotencyKey: 'k-race-same-1' };
    for (const reqId of ['race-1', 'race-2']) sendFrame(cSteer, { type: 'req', reqId, method: 'convo.send', params: payload });
    const raceMap = await nextResFrames(cSteer.reader, 2);
    assert.deepEqual([raceMap.get('race-1').ok, raceMap.get('race-2').ok, raceMap.get('race-2').replayed], [true, true, true]);
    assert.equal(writeCalls.length, 1, 'same-key concurrent sends must deduplicate before bridge.health await');
    for (const [id, change] of [['cid', { cascadeId: cidB }], ['text', { text: 'different payload' }]]) {
      const reply = await request(cSteer, 'conflict-' + id, 'convo.send', { ...payload, ...change });
      assert.deepEqual([reply.ok, reply.error], [false, 'idempotency_key_conflict']);
    }
    writeCalls.length = 0; udsServer.options.writeDelayMs = 80;
    for (let i = 1; i <= 4; i += 1) {
      sendFrame(cSteer, {
        type: 'req', reqId: `sem-${i}`, method: 'convo.send', params: { cascadeId: cidA, text: `msg-${i}`, idempotencyKey: `k-sem-000${i}` },
      });
    }
    const semMap = await nextResFrames(cSteer.reader, 4), semOk = [...semMap.values()].filter((m) => m.ok);
    const semTooMany = [...semMap.values()].filter((m) => m.error === 'too_many_concurrent_writes'); assert.deepEqual([semOk.length, semTooMany.length], [2, 2]);
    assert.equal(writeCalls.length, 2, 'maxConcurrentWrites must enforce before bridge.health await');
    udsServer.options.healthDelayMs = 0; udsServer.options.writeDelayMs = 0;
    for (const p of [0, '', false, null, 3]) {
      udsServer.options.globalPreset = p;
      sendFrame(cSteer, {
        type: 'req', reqId: `preset-deny-${String(p)}`, method: 'convo.send',
        params: { cascadeId: cidA, text: 'unsafe check', idempotencyKey: `k-pd-${String(p || 'empty')}-1234`, turboWriteConfirmed: false },
      });
      const denyRes = await readJson(cSteer.reader); assert.equal(denyRes.error, 'turbo_write_confirmation_required');
    }
    udsServer.options.globalPreset = 1;
    sendFrame(cSteer, {
      type: 'req', reqId: 'preset-allow-1', method: 'convo.send',
      params: { cascadeId: cidA, text: 'safe 1', idempotencyKey: 'k-safe-preset-1', turboWriteConfirmed: false },
    });
    assert.equal((await readJson(cSteer.reader)).ok, true);
    let failNotFound = true; writeCalls.length = 0;
    writeHandler = async (req) => {
      writeCalls.push(req);
      if (req.params.waitingStepHash === '1111111111111111') { udsServer.destroySockets(); await delay(30); return { ok: true }; }
      if (req.params.waitingStepHash === '2222222222222222' && failNotFound) { return { ok: false, error: 'conversation_not_found' }; }
      return { ok: true, cascadeId: req.params.cascadeId };
    };
    const approve = (client, id, stepIndex) => request(client, id, 'convo.approve', {
      cascadeId: cidA, stepIndex, waitingStepHash: String(stepIndex).repeat(16), decision: 'allow_once',
      idempotencyKey: stepIndex === 1 ? 'k-unk-1111' : 'k-trans-1111',
    });
    const unkRes = await approve(cSteer, 'unk-1', 1); assert.deepEqual([unkRes.ok, unkRes.error], [false, 'outcome_unknown']); await gw.close();
    gw = await serverMod.createGatewayServer({
      remoteDir, port: 0, writePid: false, udsWriteToken: writeToken, maxWritesPerMinute: 3, maxConcurrentWrites: 2,
    });
    servers.push(gw);
    const cSteerRestart = await connectClient(openSockets, gw, devSteer), cObsRestart = await connectClient(openSockets, gw, devObs), callsBeforeReplayUnk = writeCalls.length;
    const unkReplay = await approve(cSteerRestart, 'unk-replay', 1);
    assert.deepEqual([unkReplay.ok, unkReplay.error, unkReplay.replayed], [false, 'outcome_unknown', true]);
    assert.equal(writeCalls.length, callsBeforeReplayUnk, 'outcome_unknown must remain durable and block retry re-execution');
    assert.equal((await approve(cSteerRestart, 'transient-1', 2)).error, 'conversation_not_found');
    failNotFound = false; assert.equal((await approve(cSteerRestart, 'transient-2', 2)).ok, true, 'conversation_not_found must not be cached');
    for (let i = 1; i <= 5; i += 1) {
      sendFrame(cObsRestart, {
        type: 'req', reqId: `obs-spam-${i}`, method: 'convo.send', params: { cascadeId: cidA, text: 'spam', idempotencyKey: `k-obs-spam-${i}` },
      });
    }
    const obsSpamMap = await nextResFrames(cObsRestart.reader, 5);
    assert.deepEqual([obsSpamMap.get('obs-spam-1').error, obsSpamMap.get('obs-spam-3').error], ['forbidden_role_observe', 'forbidden_role_observe']);
    assert.deepEqual([obsSpamMap.get('obs-spam-4').error, obsSpamMap.get('obs-spam-5').error], ['write_rate_limited', 'write_rate_limited']);
    const obsRlAudits = gw.audit.readTail(50).filter((e) => e.event === 'ws_write_rate_limited' && e.deviceId === devObs.deviceId);
    assert.equal(obsRlAudits.length, 1, 'rate-limit audit events must be throttled per device');
    const { homeDir: fakeHome, env } = createIsolatedHome(t); fs.mkdirSync(path.join(fakeHome, '.gemini', 'config'), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, '.gemini', 'config', 'config.json'), JSON.stringify({ userSettings: { globalPreset: 2 } }));
    const probeScript = `
      import assert from 'node:assert/strict';
      const bridgeMod = await import(${JSON.stringify(pathToFileURL(path.join(REPO, 'core', 'daemon', 'remote-bridge.mjs')).href)});
      const { attachedTargets } = await import(${JSON.stringify(pathToFileURL(path.join(REPO, 'core', 'daemon', 'env.mjs')).href)});
      assert.equal(bridgeMod.readDiskGlobalPreset(), 2);
      const capabilities = { reduxSummaries: true, sendMessage: true, approval: true, cancel: true };
      attachedTargets.set('host-null-preset', { id: 'host-null-preset', type: 'page', hostConfirmed: true, trustedContextId: 1,
        ws: { readyState: 1 }, async send() { return { result: { result: { value: { ok: true, globalPreset: null, capabilities } } } }; } });
      const probed = await bridgeMod.probeRemoteCapabilities();
      assert.equal(probed.hostAttached, true);
      assert.equal(probed.globalPreset, null, 'attached host with globalPreset=null must stay null rather than stale diskPreset');
    `;
    execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], { env, stdio: 'pipe' });
  } finally {
    for (const s of openSockets) { try { s.destroy(); } catch {} }
    for (const srv of servers) { await srv.close().catch(() => {}); }
    await udsServer?.close().catch(() => {});
  } });
