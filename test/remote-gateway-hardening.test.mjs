/**
 * Regression suite for Remote Gateway, PWA & Android client hardening:
 * 1. HTTP 413 keep-alive socket close (JSON + upload streaming) & download ticket Range/retry safety
 * 2. WS handshake initial-sync ordering (welcome before post-auth req) & graceful close-frame flush
 * 3. Mobile network handoff auth resilience (challenge_client_mismatch anti-replay + ws-client 1008 fresh retry)
 * 4. PWA SW update persistent banner + reload button & Android Back overlay/history coordination
 * 5. Dead-parameter cleanup & watcher replay filtering
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PWA_DIR = path.join(REPO, 'remote', 'pwa');

const authMod = await import(pathToFileURL(path.join(REPO, 'remote', 'gateway', 'auth.mjs')).href);
const configMod = await import(pathToFileURL(path.join(REPO, 'remote', 'gateway', 'config.mjs')).href);
const serverMod = await import(pathToFileURL(path.join(REPO, 'remote', 'gateway', 'server.mjs')).href);

function makeMaskedClientFrame(opcode, payloadBuf = Buffer.alloc(0)) {
  const mask = crypto.randomBytes(4);
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | len]);
  } else if (len <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) masked[i] = payloadBuf[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

function rawWsUpgrade(port, headers = {}) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const reqLines = [
      'GET /ws HTTP/1.1',
      `Host: ${headers.Host || `127.0.0.1:${port}`}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`,
      'Sec-WebSocket-Version: 13',
    ];
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === 'host') continue;
      reqLines.push(`${k}: ${v}`);
    }
    reqLines.push('', '');
    socket.once('error', reject);
    socket.once('connect', () => socket.write(reqLines.join('\r\n')));
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx === -1) return;
      socket.off('data', onData);
      const headerText = buf.subarray(0, idx).toString('utf8');
      const head = buf.subarray(idx + 4);
      const status = Number((headerText.split('\r\n')[0].match(/\s(\d{3})\s/) || [])[1] || 0);
      resolve({ status, socket, head });
    };
    socket.on('data', onData);
  });
}

function readServerFrames(socket, initialBuf = Buffer.alloc(0)) {
  let buf = Buffer.from(initialBuf);
  const queue = [];
  const waiters = [];
  let eof = false;
  let socketErr = null;
  const wake = () => {
    while (waiters.length > 0 && (queue.length > 0 || eof || socketErr)) {
      const w = waiters.shift();
      if (queue.length > 0) w.resolve(queue.shift());
      else if (socketErr) w.reject(socketErr);
      else w.resolve(null);
    }
  };
  const drain = () => {
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      let offset = 2;
      let len = buf[1] & 0x7f;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      if (buf.length < offset + len) return;
      const payload = buf.subarray(offset, offset + len);
      buf = buf.subarray(offset + len);
      queue.push({ opcode, payload });
    }
    wake();
  };
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    drain();
  });
  socket.once('end', () => {
    eof = true;
    wake();
  });
  socket.once('close', () => {
    eof = true;
    wake();
  });
  socket.once('error', (err) => {
    socketErr = err;
    wake();
  });
  drain();
  return {
    nextFrame(timeoutMs = 3000) {
      if (queue.length > 0) return Promise.resolve(queue.shift());
      if (socketErr) return Promise.reject(socketErr);
      if (eof) return Promise.resolve(null);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const i = waiters.indexOf(entry);
          if (i >= 0) waiters.splice(i, 1);
          reject(new Error('frame_timeout'));
        }, timeoutMs);
        const entry = {
          resolve: (v) => {
            clearTimeout(timer);
            resolve(v);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        };
        waiters.push(entry);
      });
    },
  };
}

async function signHello(privateKey, { nonce, deviceId, lastSeq = 0, lastEpoch = '' }) {
  const payload = `maga-remote/1:hello:${nonce}:${deviceId}:${lastSeq ?? 0}:${lastEpoch || ''}`;
  const sig = await crypto.webcrypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    privateKey,
    new TextEncoder().encode(payload)
  );
  return Buffer.from(sig).toString('base64url');
}

async function pairDevice(gw, remoteDir, { role = 'steer', code = 'HARDEN01' } = {}) {
  configMod.writePairing({ code, expiresAt: Date.now() + 60_000, role, gatewayFingerprint: gw.gatewayFingerprint }, { remoteDir });
  const kp = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const res = await fetch(`http://127.0.0.1:${gw.port}/api/pair/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code,
      deviceName: 'HardenTest',
      publicKeyJwk: await crypto.webcrypto.subtle.exportKey('jwk', kp.publicKey),
      turboAcknowledged: true,
    }),
  });
  const paired = await res.json();
  assert.equal(paired.ok, true);
  return { kp, deviceId: paired.deviceId };
}

test('Gateway HTTP 413 closes keep-alive sockets cleanly (JSON + upload) and download ticket supports Range without breaking single-use', async (t) => {
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-rem-413-')));
  const remoteDir = path.join(tmpDir, 'remote');
  const brainDir = path.join(tmpDir, 'brain');
  const uploadDir = path.join(tmpDir, 'uploads');
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(uploadDir, { recursive: true });
  const sampleFile = path.join(brainDir, 'sample.txt');
  const sampleBody = '0123456789abcdefghij';
  fs.writeFileSync(sampleFile, sampleBody, 'utf8');
  const uploadDest = path.join(uploadDir, 'small.bin');

  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const mockUds = {
    onTap: () => () => {},
    onConnect: () => () => {},
    async request(method) {
      if (method === 'bridge.health') return { ok: true, hostAttached: true, globalPreset: 2, capabilities: {} };
      if (method === 'convo.list') return { ok: true, conversations: [] };
      if (method === 'file.resolveDownload') {
        return { ok: true, absPath: sampleFile, fileName: 'sample.txt', mimeType: 'text/plain', bytes: sampleBody.length, maxBytes: 1024 * 1024 };
      }
      if (method === 'file.prepareUpload') {
        return { ok: true, destPath: uploadDest, fileName: 'small.bin', mimeType: 'application/octet-stream', maxBytes: 64 };
      }
      return { ok: true };
    },
  };

  const gw = await serverMod.createGatewayServer({
    remoteDir,
    port: 0,
    writePid: false,
    enableCompanionSocket: false,
    udsClient: mockUds,
  });
  t.after(() => gw.close());

  // 1. Oversized chunked JSON body on keep-alive agent gets 413 + Connection: close and closes socket cleanly
  const agent = new http.Agent({ keepAlive: true, maxSockets: 2 });
  t.after(() => agent.destroy());

  const json413 = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: gw.port,
        path: '/api/pair/complete',
        method: 'POST',
        agent,
        headers: { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked', Connection: 'keep-alive' },
      },
      (res) => {
        let body = '';
        let closed = false;
        res.socket.once('close', () => {
          closed = true;
        });
        res.on('data', (c) => {
          body += c.toString('utf8');
        });
        res.on('end', () => {
          setTimeout(() => resolve({ status: res.statusCode, conn: res.headers.connection, body, closed }), 150);
        });
      }
    );
    req.on('error', () => {});
    req.write('{"pad":"' + 'x'.repeat(24 * 1024) + '"}');
    req.end();
  });
  assert.equal(json413.status, 413);
  assert.equal(String(json413.conn || '').toLowerCase(), 'close', '413 JSON response must send Connection: close');
  assert.equal(json413.closed, true, '413 keep-alive socket must close instead of stalling');

  // Verify gateway remains healthy on subsequent requests through the same keep-alive agent
  const healthRes = await fetch(`http://127.0.0.1:${gw.port}/api/health`);
  assert.equal(healthRes.status, 200);

  // 2. Oversized upload stream gets 413 + Connection: close and removes temp files
  const { kp, deviceId } = await pairDevice(gw, remoteDir);
  const { nonce } = await (await fetch(`http://127.0.0.1:${gw.port}/api/auth/challenge`)).json();
  const ws = await rawWsUpgrade(gw.port, { Origin: `http://127.0.0.1:${gw.port}` });
  t.after(() => ws.socket.destroy());
  const reader = readServerFrames(ws.socket, ws.head);
  const sig = await signHello(kp.privateKey, { nonce, deviceId });
  ws.socket.write(makeMaskedClientFrame(1, Buffer.from(JSON.stringify({
    type: 'hello', protocol: 'maga-remote/1', deviceId, nonce, signature: sig, lastSeq: 0, lastEpoch: '',
  }))));
  assert.equal(JSON.parse((await reader.nextFrame()).payload).type, 'welcome');

  const rpc = async (reqId, method, params) => {
    ws.socket.write(makeMaskedClientFrame(1, Buffer.from(JSON.stringify({ type: 'req', reqId, method, params }))));
    while (true) {
      const m = JSON.parse((await reader.nextFrame()).payload);
      if (m.type === 'res' && m.reqId === reqId) return m;
    }
  };

  const upTicket = await rpc('u1', 'file.uploadTicket', {
    cascadeId: '11111111-1111-4111-8111-111111111111',
    fileName: 'small.bin',
    sizeBytes: 32,
  });
  assert.equal(upTicket.ok, true);

  const up413 = await new Promise((resolve) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: gw.port,
        path: upTicket.result.url,
        method: 'POST',
        agent,
        headers: { 'Transfer-Encoding': 'chunked', Connection: 'keep-alive' },
      },
      (res) => {
        let closed = false;
        res.socket.once('close', () => { closed = true; });
        let body = '';
        res.on('data', (c) => { body += c.toString('utf8'); });
        res.on('end', () => {
          setTimeout(() => resolve({ status: res.statusCode, conn: res.headers.connection, body, closed }), 150);
        });
      }
    );
    req.on('error', () => {});
    req.write(Buffer.alloc(4096, 0x41));
    req.end();
  });
  assert.equal(up413.status, 413);
  assert.equal(String(up413.conn || '').toLowerCase(), 'close');
  assert.equal(up413.closed, true);
  assert.deepEqual(fs.readdirSync(uploadDir), [], 'oversized upload must leave zero temp files');

  // 3. Download ticket supports HTTP Range (206) without premature burn, handles 416 cleanly, and consumes on final range
  const dlTicket = await rpc('d1', 'file.downloadTicket', {
    cascadeId: '11111111-1111-4111-8111-111111111111',
    filePath: sampleFile,
  });
  assert.equal(dlTicket.ok, true);
  const dlUrl = `http://127.0.0.1:${gw.port}${dlTicket.result.url}`;

  const badRange = await fetch(dlUrl, { headers: { Range: 'bytes=999-1000' } });
  assert.equal(badRange.status, 416, 'unsatisfiable range must return 416 without burning ticket');

  const part1 = await fetch(dlUrl, { headers: { Range: 'bytes=0-9' } });
  assert.equal(part1.status, 206);
  assert.equal(part1.headers.get('accept-ranges'), 'bytes');
  assert.equal(part1.headers.get('content-range'), `bytes 0-9/${sampleBody.length}`);
  assert.equal(await part1.text(), '0123456789');

  const part2 = await fetch(dlUrl, { headers: { Range: 'bytes=10-19' } });
  assert.equal(part2.status, 206);
  assert.equal(await part2.text(), 'abcdefghij');

  // Final range completed -> ticket consumed -> replay rejected with 403
  const replay = await fetch(dlUrl);
  assert.equal(replay.status, 403, 'download ticket must be consumed once final range finishes');
});

test('WS handshake serializes post-auth requests behind sendInitialSync and flushes custom close codes cleanly', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-rem-wsord-'));
  const remoteDir = path.join(tmpDir, 'remote');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  let releaseList = null;
  let tapHandler = null;
  const mockUds = {
    onTap: (fn) => {
      tapHandler = fn;
      return () => { tapHandler = null; };
    },
    onConnect: () => () => {},
    async request(method) {
      if (method === 'bridge.health') return { ok: true, hostAttached: true, globalPreset: 2, capabilities: {} };
      if (method === 'convo.list') {
        await new Promise((r) => { releaseList = r; });
        return { ok: true, conversations: [] };
      }
      if (method === 'models.list') return { ok: true, families: [] };
      return { ok: true };
    },
  };

  const gw = await serverMod.createGatewayServer({
    remoteDir,
    port: 0,
    writePid: false,
    enableCompanionSocket: false,
    udsClient: mockUds,
  });
  t.after(() => gw.close());

  const { kp, deviceId } = await pairDevice(gw, remoteDir);
  const { nonce } = await (await fetch(`http://127.0.0.1:${gw.port}/api/auth/challenge`)).json();
  const ws = await rawWsUpgrade(gw.port, { Origin: `http://127.0.0.1:${gw.port}` });
  t.after(() => ws.socket.destroy());
  const reader = readServerFrames(ws.socket, ws.head);

  // Pipeline hello + fast-path read request in the exact same write while convo.list is still pending!
  const sig = await signHello(kp.privateKey, { nonce, deviceId });
  const helloFrame = makeMaskedClientFrame(1, Buffer.from(JSON.stringify({
    type: 'hello', protocol: 'maga-remote/1', deviceId, nonce, signature: sig, lastSeq: 0, lastEpoch: '',
  })));
  const readReqFrame = makeMaskedClientFrame(1, Buffer.from(JSON.stringify({
    type: 'req', reqId: 'early-1', method: 'models.list', params: {},
  })));
  ws.socket.write(Buffer.concat([helloFrame, readReqFrame]));

  // Wait for convo.list to be entered, then wait 30ms to prove early-1 does NOT overtake welcome
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(typeof releaseList, 'function', 'convo.list should be in flight');
  releaseList();

  const first = JSON.parse((await reader.nextFrame()).payload.toString('utf8'));
  const second = JSON.parse((await reader.nextFrame()).payload.toString('utf8'));
  assert.equal(first.type, 'welcome', 'welcome must ALWAYS arrive before any post-auth RPC response');
  assert.equal(second.type, 'res');
  assert.equal(second.reqId, 'early-1');
  assert.equal(second.ok, true);

  // Also test watcher incremental replay filtering on reconnect
  const watcherKp = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const wPub = watcherKp.publicKey.export({ format: 'jwk' });
  await gw.auth.bindWatcherKey(deviceId, { kty: wPub.kty, crv: wPub.crv, x: wPub.x, y: wPub.y });
  const cid = '22222222-2222-4222-8222-222222222222';
  // Emit two summaries with identical alert-relevant signature (only stepCount differs)
  tapHandler({ kind: 'summaries', ts: Date.now(), data: { changed: [{ id: cid, title: 'T', status: 'RUNNING', stepCount: 1 }] } });
  tapHandler({ kind: 'summaries', ts: Date.now(), data: { changed: [{ id: cid, title: 'T', status: 'RUNNING', stepCount: 2 }] } });

  const { nonce: wn } = await (await fetch(`http://127.0.0.1:${gw.port}/api/auth/challenge`)).json();
  const wSig = crypto
    .sign('sha256', Buffer.from(`maga-remote/1:hello:${wn}:${deviceId}:1:${gw.epoch}`, 'utf8'), {
      key: watcherKp.privateKey,
      dsaEncoding: 'ieee-p1363',
    })
    .toString('base64url');
  const wWs = await rawWsUpgrade(gw.port, { Origin: `http://127.0.0.1:${gw.port}` });
  t.after(() => wWs.socket.destroy());
  const wReader = readServerFrames(wWs.socket, wWs.head);
  wWs.socket.write(makeMaskedClientFrame(1, Buffer.from(JSON.stringify({
    type: 'hello', protocol: 'maga-remote/1', deviceId, nonce: wn, signature: wSig, lastSeq: 1, lastEpoch: gw.epoch, watcher: true,
  }))));
  const replayMsg = JSON.parse((await wReader.nextFrame()).payload.toString('utf8'));
  assert.equal(replayMsg.type, 'deltas');
  assert.equal(replayMsg.epoch, gw.epoch);
  assert.equal(replayMsg.items.length, 1, 'watcher replay must include seq>1 summaries and seed sigs');

  // Verify custom close code 1008 flushes cleanly before EOF (no premature RST)
  const badWs = await rawWsUpgrade(gw.port, { Origin: `http://127.0.0.1:${gw.port}` });
  t.after(() => badWs.socket.destroy());
  const badReader = readServerFrames(badWs.socket, badWs.head);
  badWs.socket.write(makeMaskedClientFrame(1, Buffer.from(JSON.stringify({
    type: 'hello', protocol: 'maga-remote/1', deviceId, nonce: 'bogus-nonce', signature: 'AA', lastSeq: 0, lastEpoch: '',
  }))));
  const errFrame = await badReader.nextFrame();
  assert.equal(errFrame.opcode, 0x1);
  assert.equal(JSON.parse(errFrame.payload.toString('utf8')).error, 'invalid_or_expired_nonce');
  const closeFrame = await badReader.nextFrame();
  assert.equal(closeFrame.opcode, 0x8, 'server must flush close frame before closing TCP socket');
  assert.equal(closeFrame.payload.readUInt16BE(0), 1008);
  assert.equal(closeFrame.payload.subarray(2).toString('utf8'), 'invalid_or_expired_nonce');
  const eofFrame = await badReader.nextFrame();
  assert.equal(eofFrame, null, 'socket must end cleanly with EOF after close frame');
});

test('WS pipelined convo.send never executes after a mid-sync disconnect', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-rem-midsync-'));
  const remoteDir = path.join(tmpDir, 'remote');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  let releaseList = null;
  let sendCalls = 0;
  const mockUds = {
    onTap: () => () => {},
    onConnect: () => () => {},
    async request(method) {
      if (method === 'bridge.health') return { ok: true, hostAttached: true, globalPreset: 2, capabilities: {} };
      if (method === 'convo.list') {
        await new Promise((r) => { releaseList = r; });
        return { ok: true, conversations: [] };
      }
      if (method === 'convo.send') {
        sendCalls += 1;
        return { ok: true };
      }
      return { ok: true };
    },
  };

  const gw = await serverMod.createGatewayServer({
    remoteDir,
    port: 0,
    writePid: false,
    enableCompanionSocket: false,
    udsClient: mockUds,
  });
  t.after(() => gw.close());

  const { kp, deviceId } = await pairDevice(gw, remoteDir, { role: 'steer', code: 'MIDSYNC1' });
  const { nonce } = await (await fetch(`http://127.0.0.1:${gw.port}/api/auth/challenge`)).json();
  const ws = await rawWsUpgrade(gw.port, { Origin: `http://127.0.0.1:${gw.port}` });
  t.after(() => ws.socket.destroy());

  const sig = await signHello(kp.privateKey, { nonce, deviceId });
  const helloFrame = makeMaskedClientFrame(1, Buffer.from(JSON.stringify({
    type: 'hello', protocol: 'maga-remote/1', deviceId, nonce, signature: sig, lastSeq: 0, lastEpoch: '',
  })));
  const sendFrame = makeMaskedClientFrame(1, Buffer.from(JSON.stringify({
    type: 'req',
    reqId: 'send-after-close',
    method: 'convo.send',
    params: {
      cascadeId: '44444444-4444-4444-8444-444444444444',
      text: 'should not dispatch after disconnect',
      idempotencyKey: 'idem-mid-sync-1',
    },
  })));
  ws.socket.write(Buffer.concat([helloFrame, sendFrame]));

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(typeof releaseList, 'function', 'convo.list should be in flight');
  // Disconnect client mid-sync before convo.list resolves
  ws.socket.destroy();
  await new Promise((r) => setTimeout(r, 30));
  releaseList();
  await new Promise((r) => setTimeout(r, 60));

  assert.equal(sendCalls, 0, 'pipelined convo.send must NEVER execute after a mid-sync disconnect');
});

test('Mobile handoff auth resilience: challenge_client_mismatch avoids lockout while ws-client retries 1008 with fresh challenge', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-rem-handoff-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const auth = authMod.createAuthManager({ remoteDir: tmpDir });

  // 1. Valid unexpired nonce presented from a new clientKey (Wi-Fi -> 5G handoff) is rejected AND consumed
  //    without tripping the 5-failure brute-force lockout!
  for (let i = 0; i < 6; i += 1) {
    const ch = auth.issueChallenge('wifi-ip');
    assert.equal(ch.ok, true);
    const res = auth.verifyHello(
      { type: 'hello', protocol: 'maga-remote/1', deviceId: 'dev-1', nonce: ch.nonce, signature: 'sig', lastSeq: 0, lastEpoch: '' },
      { clientKey: 'cell-ip' }
    );
    assert.equal(res.ok, false);
    assert.equal(res.error, 'invalid_or_expired_nonce');
  }
  // cell-ip must NOT be locked out after legitimate handoff mismatches
  const freshCh = auth.issueChallenge('cell-ip');
  assert.equal(freshCh.ok, true, 'valid-nonce clientKey mismatch must not lock out mobile handoff client');

  // Replaying an already-consumed or invalid nonce STILL increments lockout and trips 429 after 5 tries
  for (let i = 0; i < 5; i += 1) {
    const r = auth.verifyHello(
      { type: 'hello', protocol: 'maga-remote/1', deviceId: 'dev-1', nonce: 'bogus-replay', signature: 'sig', lastSeq: 0, lastEpoch: '' },
      { clientKey: 'attacker-ip' }
    );
    assert.equal(r.ok, false);
  }
  const locked = auth.issueChallenge('attacker-ip');
  assert.equal(locked.ok, false);
  assert.equal(locked.status, 429);

  // 2. ws-client retries once quickly with a brand-new /api/auth/challenge on 1008 invalid_or_expired_nonce
  const wsClientMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'ws-client.mjs')).href);
  const kp = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);

  const prevFetch = globalThis.fetch;
  const prevWs = globalThis.WebSocket;
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  let challengeFetches = 0;
  const sentHellos = [];
  const statuses = [];
  let client = null;
  try {
    Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'window', {
      value: {
        location: { protocol: 'https:', host: 'agy.example.test' },
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      configurable: true,
      writable: true,
    });
    globalThis.fetch = async () => {
      challengeFetches += 1;
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({ ok: true, nonce: `nonce-${challengeFetches}` }),
      };
    };
    class FakeWs {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      constructor() {
        this.readyState = FakeWs.CONNECTING;
        this.listeners = new Map();
        setTimeout(() => {
          this.readyState = FakeWs.OPEN;
          this.emit('open', {});
        }, 5);
      }
      addEventListener(ev, fn) {
        if (!this.listeners.has(ev)) this.listeners.set(ev, []);
        this.listeners.get(ev).push(fn);
      }
      emit(ev, data) {
        for (const fn of this.listeners.get(ev) || []) fn(data);
      }
      send(raw) {
        const msg = JSON.parse(raw);
        if (msg.type === 'hello') {
          sentHellos.push(msg.nonce);
          if (sentHellos.length === 1) {
            setTimeout(() => {
              this.emit('message', { data: JSON.stringify({ type: 'error', error: 'invalid_or_expired_nonce' }) });
              this.readyState = FakeWs.CLOSED;
              this.emit('close', { code: 1008, reason: 'invalid_or_expired_nonce' });
            }, 5);
          } else {
            setTimeout(() => {
              this.emit('message', { data: JSON.stringify({ type: 'welcome', epoch: 'ep-1', seq: 3, conversations: [], health: { hostAttached: true } }) });
            }, 5);
          }
        }
      }
      close() {
        this.readyState = FakeWs.CLOSED;
      }
    }
    globalThis.WebSocket = FakeWs;

    client = wsClientMod.createRemoteWsClient(
      { deviceId: 'dev-handoff-1', privateKey: kp.privateKey },
      { onStatus: (st, detail) => statuses.push({ st, detail }) }
    );
    await new Promise((r) => setTimeout(r, 420));
    assert.equal(challengeFetches, 2, 'must fetch a fresh challenge on 1008 invalid_or_expired_nonce');
    assert.deepEqual(sentHellos, ['nonce-1', 'nonce-2'], 'retry must sign and send the brand-new nonce');
    assert.equal(client.getStats().connected, true, 'bounded retry must establish connection cleanly');
  } finally {
    client?.dispose();
    globalThis.fetch = prevFetch;
    globalThis.WebSocket = prevWs;
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else delete globalThis.window;
    if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav);
    else delete globalThis.navigator;
  }
});

test('PWA SW update banner renders persistent reload control & Android Back coordinates overlays, modals, and history cleanly', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://127.0.0.1/' });
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;

  try {
    const alertsMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'mobile-alerts.mjs')).href);
    const nativeMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'native-bridge.mjs')).href);
    const sheetsMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'mobile-sheets.mjs')).href);
    const convoMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'convo-actions.mjs')).href);
    const projMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'project-modal.mjs')).href);

    // 1. SW update banner renders visible notice + 立即刷新 button
    const noticeBar = dom.window.document.createElement('div');
    alertsMod.renderConnectionNoticeBar(noticeBar, {
      state: { wsStatus: 'connected', hostAttached: true, swUpdateAvailable: true },
    });
    assert.equal(noticeBar.classList.contains('rc-hidden'), false, 'SW update notice bar must be visible');
    assert.equal(noticeBar.getAttribute('data-tone'), 'info');
    const reloadBtn = noticeBar.querySelector('button');
    assert.ok(reloadBtn && /刷新/.test(reloadBtn.textContent), 'SW update notice bar must render a reload button');

    // Verify app.mjs controllerchange wires persistent notice + renderTopStatus + dead params removed
    const appSrc = fs.readFileSync(path.join(PWA_DIR, 'src', 'app.mjs'), 'utf8');
    const wsSrc = fs.readFileSync(path.join(PWA_DIR, 'src', 'ws-client.mjs'), 'utf8');
    assert.match(appSrc, /state\.swUpdateAvailable\s*=\s*true;[\s\S]{0,200}renderTopStatus\(\)/);
    assert.doesNotMatch(appSrc, /fetchDecisionInbox\(\{\s*force:/, 'dead force param must be removed');
    assert.doesNotMatch(wsSrc, /createIdempotencyKey\(['"](?:ann|proj)['"]\)/, 'dead prefix args must be removed');

    // 2. Android Back closes inboxOpen, #project-modal, convoActionSheet, and detail while popping pushState cleanly
    const waitForHistoryView = async (expected, timeoutMs = 1500) => {
      const deadline = Date.now() + timeoutMs;
      while (dom.window.history.state?.rcView !== expected && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      return dom.window.history.state?.rcView;
    };
    let backCalls = 0;
    const origBack = dom.window.history.back.bind(dom.window.history);
    dom.window.history.back = () => {
      backCalls += 1;
      origBack();
    };

    const convoModalHost = dom.window.document.createElement('div');
    const state = {
      wsStatus: 'connected',
      hostAttached: true,
      selectedId: '33333333-3333-4333-8333-333333333333',
      conversations: [{ id: '33333333-3333-4333-8333-333333333333', title: 'Demo' }],
      mobileView: 'detail',
      modelPopoverOpen: false,
      contextPopoverOpen: false,
      moreMenuOpen: false,
      inboxOpen: true,
      viewer: { open: false },
      newChatOpen: false,
      newChatBusy: false,
    };

    let activeProj = null;
    const sheet = convoMod.createConvoActionSheetController({
      state,
      getRefs: () => ({ convoActionModal: convoModalHost }),
      canSteer: () => true,
      handleAnnotateConvo: async () => true,
      handleCopyConvoId: () => {},
      handleCopyConvoTranscript: () => {},
      onEnterModal: () => hist.enterModal(),
      onLeaveModal: () => hist.leaveModal({ alreadyClosed: true }),
    });

    const hist = sheetsMod.createMobileHistoryController({
      state,
      getLayoutMode: () => 'mobile',
      hasOpenModal: () => Boolean(activeProj || sheet.isOpen() || state.viewer.open || state.newChatOpen),
      onNavigateToList: () => { state.mobileView = 'list'; },
      onNavigateToDetail: () => { state.mobileView = 'detail'; },
      onCloseOverlays: () => {
        state.modelPopoverOpen = state.contextPopoverOpen = state.moreMenuOpen = state.inboxOpen = false;
      },
      onCloseModal: () => {
        if (activeProj) {
          const m = activeProj;
          activeProj = null;
          m.close({ fromHistory: true });
          return;
        }
        if (sheet.isOpen()) {
          sheet.close({ fromHistory: true });
          return;
        }
      },
    });
    hist.bind();
    hist.enterDetail(state.selectedId);

    const unbind = nativeMod.bindNativeAndroidBridge({
      state,
      isConvoActionOpen: () => sheet.isOpen(),
      onCloseOverlays: hist.closeOverlays,
      onCloseModal: hist.leaveModal,
      onNavigateToList: hist.leaveDetail,
    });

    // Back #1: closes state.inboxOpen
    assert.equal(dom.window.__agyNativeBack(), true);
    assert.equal(state.inboxOpen, false);

    // Open #project-modal -> Back #2 closes it and pops modal history entry
    activeProj = projMod.openNewProjectModal({
      wsClient: { listHostDirs: async () => ({ currentPath: '/tmp', parentPath: '/', canCreateHere: true, roots: [], entries: [] }) },
      canWrite: true,
      onEnterModal: () => hist.enterModal(),
      onLeaveModal: () => {
        activeProj = null;
        hist.leaveModal({ alreadyClosed: true });
      },
    });
    assert.ok(dom.window.document.getElementById('project-modal'), '#project-modal must mount');
    assert.equal(dom.window.history.state?.rcView, 'modal');
    assert.equal(dom.window.__agyNativeBack(), true);
    assert.equal(dom.window.document.getElementById('project-modal'), null, 'Back must dismiss #project-modal');
    assert.equal(backCalls, 1, 'dismissing project modal must pop pushState entry');
    await waitForHistoryView('detail');
    assert.equal(dom.window.history.state?.rcView, 'detail', 'history must return cleanly to detail');

    // Open convoActionSheet -> Back #3 closes it and pops modal history entry
    sheet.open(state.selectedId);
    assert.equal(sheet.isOpen(), true);
    assert.equal(dom.window.history.state?.rcView, 'modal');
    assert.equal(dom.window.__agyNativeBack(), true);
    assert.equal(sheet.isOpen(), false, 'Back must dismiss convoActionSheet');
    assert.equal(backCalls, 2);
    await waitForHistoryView('detail');
    assert.equal(dom.window.history.state?.rcView, 'detail');

    // Back #4 leaves detail -> list and pops detail history entry
    assert.equal(dom.window.__agyNativeBack(), true);
    assert.equal(state.mobileView, 'list');
    assert.equal(backCalls, 3);
    await waitForHistoryView('list');
    assert.equal(dom.window.history.state?.rcView, 'list');

    // Back #5 on list returns false (clean exit delegation)
    assert.equal(dom.window.__agyNativeBack(), false);

    // 3. newChatCtrl.submit() cleans up modal history state (no stale rcView: 'modal' beneath detail)
    const newCid = '55555555-5555-4555-8555-555555555555';
    const newChatHost = dom.window.document.createElement('div');
    let createResult = { cascadeId: newCid };
    const newChat = sheetsMod.createNewChatController({
      state,
      getRefs: () => ({ newChatModal: newChatHost }),
      getWsClient: () => ({ createConversation: async () => createResult }),
      canSteer: () => true,
      isTurboPreset: () => false,
      createIdempotencyKey: () => 'idem-newchat-1',
      uuidRe: /^[0-9a-f-]{36}$/i,
      setActionNotice: () => {},
      selectConversation: (cid) => {
        state.selectedId = cid;
        state.mobileView = 'detail';
        hist.enterDetail(cid);
      },
      refreshAllData: () => {},
      onRequestClose: (opts) => hist.leaveModal(opts),
    });

    // Case A: open newChat from list -> submit with cascadeId -> replaces modal with detail (back returns to list)
    state.mobileView = 'list';
    state.newChatOpen = true;
    state.newChatPrompt = 'hello from list';
    hist.enterModal();
    assert.equal(dom.window.history.state?.rcView, 'modal');
    await newChat.submit();
    assert.equal(state.newChatOpen, false);
    assert.equal(dom.window.history.state?.rcView, 'detail');
    assert.equal(dom.window.history.state?.cid, newCid);
    assert.equal(dom.window.__agyNativeBack(), true);
    await waitForHistoryView('list');
    assert.equal(dom.window.history.state?.rcView, 'list', 'Back after newChat submit must land on list, never stale modal');

    // Case B: submit without cascadeId -> calls leaveModal() and pops modal back to list
    createResult = {};
    state.newChatOpen = true;
    state.newChatPrompt = 'hello without cid';
    hist.enterModal();
    assert.equal(dom.window.history.state?.rcView, 'modal');
    await newChat.submit();
    await waitForHistoryView('list');
    assert.equal(dom.window.history.state?.rcView, 'list', 'newChat submit without cid must pop modal history entry');

    unbind();
  } finally {
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else delete globalThis.window;
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else delete globalThis.document;
  }
});

test('Concurrent partial Range requests succeed on same ticket without rejected requests burning rangeCount', async (t) => {
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-rem-range-conc-')));
  const remoteDir = path.join(tmpDir, 'remote');
  const brainDir = path.join(tmpDir, 'brain');
  fs.mkdirSync(brainDir, { recursive: true });
  const bigFile = path.join(brainDir, 'stream.bin');
  const totalBytes = 2 * 1024 * 1024;
  const bigBuf = Buffer.allocUnsafe(totalBytes);
  for (let i = 0; i < totalBytes; i += 1) bigBuf[i] = i & 0xff;
  fs.writeFileSync(bigFile, bigBuf);

  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const mockUds = {
    onTap: () => () => {},
    onConnect: () => () => {},
    async request(method) {
      if (method === 'bridge.health') return { ok: true, hostAttached: true, globalPreset: 2, capabilities: {} };
      if (method === 'convo.list') return { ok: true, conversations: [] };
      if (method === 'file.resolveDownload') {
        return {
          ok: true,
          absPath: bigFile,
          fileName: 'stream.bin',
          mimeType: 'application/octet-stream',
          bytes: totalBytes,
          maxBytes: 4 * 1024 * 1024,
        };
      }
      return { ok: true };
    },
  };

  const gw = await serverMod.createGatewayServer({
    remoteDir,
    port: 0,
    writePid: false,
    enableCompanionSocket: false,
    udsClient: mockUds,
  });
  t.after(() => gw.close());

  const { kp, deviceId } = await pairDevice(gw, remoteDir, { role: 'steer', code: 'RANGE001' });
  const { nonce } = await (await fetch(`http://127.0.0.1:${gw.port}/api/auth/challenge`)).json();
  const ws = await rawWsUpgrade(gw.port, { Origin: `http://127.0.0.1:${gw.port}` });
  t.after(() => ws.socket.destroy());
  const reader = readServerFrames(ws.socket, ws.head);
  const sig = await signHello(kp.privateKey, { nonce, deviceId });
  ws.socket.write(makeMaskedClientFrame(1, Buffer.from(JSON.stringify({
    type: 'hello', protocol: 'maga-remote/1', deviceId, nonce, signature: sig, lastSeq: 0, lastEpoch: '',
  }))));
  assert.equal(JSON.parse((await reader.nextFrame()).payload).type, 'welcome');

  const rpc = async (reqId, method, params) => {
    ws.socket.write(makeMaskedClientFrame(1, Buffer.from(JSON.stringify({ type: 'req', reqId, method, params }))));
    while (true) {
      const m = JSON.parse((await reader.nextFrame()).payload);
      if (m.type === 'res' && m.reqId === reqId) return m;
    }
  };

  const openPausedGet = (reqPath, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: gw.port, path: reqPath, method: 'GET', headers }, (res) => {
        res.pause();
        const chunks = [];
        const done = new Promise((resEnd, rejEnd) => {
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resEnd(Buffer.concat(chunks)));
          res.on('error', rejEnd);
        });
        resolve({ status: res.statusCode, headers: res.headers, resume: () => res.resume(), done });
      });
      req.on('error', reject);
      req.end();
    });

  // 1. Two simultaneous partial Range GETs BOTH succeed; 70 rejected concurrent final-range GETs do NOT burn the 64-range budget
  const dl1 = await rpc('dl-conc-1', 'file.downloadTicket', {
    cascadeId: '11111111-1111-4111-8111-111111111111',
    filePath: bigFile,
  });
  assert.equal(dl1.ok, true);
  const dl1Path = dl1.result.url;
  const dl1Url = `http://127.0.0.1:${gw.port}${dl1Path}`;

  // Hold partial Range #1 (1.5MB) paused in flight so activeShared === 1 server-side
  const firstPartial = await openPausedGet(dl1Path, { Range: 'bytes=0-1500000' });
  assert.equal(firstPartial.status, 206);

  // Simultaneous partial Range #2 on the SAME ticket must succeed (no 403)
  const secondPartial = await fetch(dl1Url, { headers: { Range: 'bytes=16-79' } });
  assert.equal(secondPartial.status, 206, 'simultaneous partial Range GET must succeed while another partial Range is in flight');
  assert.deepEqual(Buffer.from(await secondPartial.arrayBuffer()), bigBuf.subarray(16, 80));

  // Send 70 rejected non-partial Range requests while partial #1 is active -> all 403, ZERO rangeCount burned
  const rejectedStatuses = await Promise.all(
    Array.from({ length: 70 }, () =>
      fetch(dl1Url, { headers: { Range: `bytes=${totalBytes - 64}-${totalBytes - 1}` } }).then((r) => r.status)
    )
  );
  assert.ok(rejectedStatuses.every((s) => s === 403), 'exclusive final-range GETs must be rejected while partial Range is in flight');

  // Resume & finish partial #1 cleanly
  firstPartial.resume();
  const firstBuf = await firstPartial.done;
  assert.equal(firstBuf.length, 1500001);
  assert.deepEqual(firstBuf.subarray(0, 64), bigBuf.subarray(0, 64));

  // Ticket must STILL have budget remaining (if the 70 rejected requests had burned rangeCount, this would 403)
  const thirdPartial = await fetch(dl1Url, { headers: { Range: 'bytes=80-143' } });
  assert.equal(thirdPartial.status, 206, 'rejected Range requests must NOT burn the 64-request rangeCount budget');
  assert.deepEqual(Buffer.from(await thirdPartial.arrayBuffer()), bigBuf.subarray(80, 144));

  // Final range completes and consumes ticket
  const finalRange = await fetch(dl1Url, { headers: { Range: `bytes=${totalBytes - 32}-${totalBytes - 1}` } });
  assert.equal(finalRange.status, 206);
  assert.deepEqual(Buffer.from(await finalRange.arrayBuffer()), bigBuf.subarray(totalBytes - 32));
  assert.equal((await fetch(dl1Url)).status, 403, 'ticket must be consumed after final range completes');

  // 2. Exclusive full non-range GET still blocks concurrent requests (single-use semantics preserved)
  const dl2 = await rpc('dl-conc-2', 'file.downloadTicket', {
    cascadeId: '11111111-1111-4111-8111-111111111111',
    filePath: bigFile,
  });
  assert.equal(dl2.ok, true);
  const fullPaused = await openPausedGet(dl2.result.url);
  assert.equal(fullPaused.status, 200);

  const concurrentWhileFull = await fetch(`http://127.0.0.1:${gw.port}${dl2.result.url}`, {
    headers: { Range: 'bytes=0-31' },
  });
  assert.equal(concurrentWhileFull.status, 403, 'full non-range download must hold exclusive inFlight claim');

  fullPaused.resume();
  const fullBuf = await fullPaused.done;
  assert.equal(fullBuf.length, totalBytes);
  assert.equal((await fetch(`http://127.0.0.1:${gw.port}${dl2.result.url}`)).status, 403);
});
