import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { createCodexAdapter } from '../remote/gateway/codex-adapter.mjs';
import { discoverCodexCdpPort } from '../remote/gateway/codex-cdp-client.mjs';
import { createCodexDiskFallback } from '../remote/gateway/codex-disk-fallback.mjs';
import { createCodexInbox } from '../remote/gateway/codex-inbox.mjs';
import { writePairing } from '../remote/gateway/config.mjs';
import {
  CODEX_PINNED_SECTION_ID, inferPermissionMode, normalizeSandboxPolicy, normalizeThreadItem,
  normalizeTurnItemsToSteps, resolvePermissionSpec, truncateLargePayload,
} from '../remote/gateway/codex-normalizer.mjs';
import { CODEX_WRITE_METHODS, createCodexRpcHandler, isCodexMethod } from '../remote/gateway/codex-rpc-handler.mjs';
import { createGatewayServer } from '../remote/gateway/server.mjs';
import { seedCodexHomeSqlite, decodeWsClientFrames, pollUntil, createMockCdpServer } from './codex-gateway-fixtures.mjs';

test('resolveDownloadPath whitelists media/project, blocks secrets, and /api/files/download?inline=1 serves inline PNG vs attachment SVG/HTML', async (t) => {
  const rawTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-dl-'));
  const tmpDir = fs.realpathSync.native(rawTmpDir);
  const codexHome = path.join(tmpDir, 'codex-home');
  const projRoot = path.join(tmpDir, 'proj-dl');
  const uploadDir = path.join(projRoot, '.agy-codex-uploads', 'th-1');
  const genImgDir = path.join(codexHome, 'generated_images');
  const outsideDir = path.join(tmpDir, 'outside');
  const gwDir = path.join(tmpDir, 'gw');

  for (const d of [projRoot, path.join(projRoot, 'src'), path.join(projRoot, '.codex'), path.join(projRoot, '.gemini'), uploadDir, genImgDir, outsideDir, gwDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  seedCodexHomeSqlite(codexHome);

  // Override proj-1 rootPath to projRoot in state_5.sqlite
  const sdb = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
  try {
    sdb.prepare('UPDATE project_roots SET path = ? WHERE project_id = ?').run(projRoot, 'proj-1');
    sdb.prepare('UPDATE threads SET cwd = ? WHERE id = ?').run(projRoot, 'th-1');
  } finally {
    sdb.close();
  }

  const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const srcTs = path.join(projRoot, 'src', 'index.ts');
  const projPng = path.join(projRoot, 'preview.png');
  const projSvg = path.join(projRoot, 'diagram.svg');
  const projHtml = path.join(projRoot, 'report.html');
  const uploadPng = path.join(uploadDir, 'shot.png');
  const genWebp = path.join(genImgDir, 'gen-art.webp');
  const outsideFile = path.join(outsideDir, 'leak.txt');
  const clipTag = `codex-clipboard-${crypto.randomBytes(4).toString('hex')}`;
  const clipPng = path.join(os.tmpdir(), `${clipTag}.png`);
  const clipSvg = path.join(os.tmpdir(), `${clipTag}.svg`);

  fs.writeFileSync(srcTs, 'export const x: number = 1;\n', 'utf8');
  fs.writeFileSync(projPng, pngBytes);
  fs.writeFileSync(projSvg, '<svg onload="alert(1)"></svg>', 'utf8');
  fs.writeFileSync(projHtml, '<html><script>alert(1)</script></html>', 'utf8');
  fs.writeFileSync(uploadPng, pngBytes);
  fs.writeFileSync(genWebp, pngBytes);
  fs.writeFileSync(outsideFile, 'outside', 'utf8');
  fs.writeFileSync(clipPng, pngBytes);
  fs.writeFileSync(clipSvg, '<svg></svg>', 'utf8');

  const sensitivePaths = [
    '.env', '.env.local', 'tls.key', 'cert.pem', 'id_rsa', 'id_ed25519', 'auth.json',
    'credentials.json', '.npmrc', '.netrc', path.join('.codex', 'config.json'), path.join('.gemini', 'config.json'),
  ].map((rel) => path.join(projRoot, rel));
  for (const sp of sensitivePaths) fs.writeFileSync(sp, 'SECRET=1', 'utf8');

  const symlinkFile = path.join(projRoot, 'escape-link.txt');
  let symlinkCreated = false;
  try {
    fs.symlinkSync(outsideFile, symlinkFile);
    symlinkCreated = true;
  } catch {}

  t.after(() => {
    try { fs.unlinkSync(clipPng); } catch {}
    try { fs.unlinkSync(clipSvg); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const adapter = createCodexAdapter({
    remoteDir: path.join(tmpDir, 'remote'),
    codexHome,
    config: { mode: 'cdp', autoReconnect: false },
  });
  t.after(async () => adapter.close());

  // 1. Whitelist checks (including file:/// URI decoding & MIME inference)
  const rTs = await adapter.resolveDownloadPath({ threadId: 'th-1', filePath: pathToFileURL(srcTs).href });
  assert.equal(rTs.ok, true);
  assert.equal(rTs.scope, 'project');
  assert.equal(rTs.mimeType, 'text/typescript; charset=utf-8');

  const rUpload = await adapter.resolveDownloadPath({ threadId: 'th-1', filePath: uploadPng, inline: true });
  assert.equal(rUpload.scope, 'media');
  assert.equal(rUpload.mimeType, 'image/png');
  assert.equal(rUpload.inline, true);

  const rGen = await adapter.resolveDownloadPath({ filePath: genWebp, inline: true });
  assert.equal(rGen.scope, 'media');
  assert.equal(rGen.mimeType, 'image/webp');

  const rClip = await adapter.resolveDownloadPath({ filePath: clipPng, inline: true });
  assert.equal(rClip.scope, 'media');
  assert.equal(rClip.mimeType, 'image/png');

  // 2. Non-system host files resolve as host scope (steer/admin only); secrets, system dirs, missing & symlinks stay blocked
  for (const sp of sensitivePaths) {
    await assert.rejects(() => adapter.resolveDownloadPath({ threadId: 'th-1', filePath: sp }), (e) => e.code === 'file_path_forbidden', `must block ${sp}`);
  }
  const rOutside = await adapter.resolveDownloadPath({ threadId: 'th-1', filePath: outsideFile });
  assert.equal(rOutside.ok, true);
  assert.equal(rOutside.scope, 'host');
  const rClipSvg = await adapter.resolveDownloadPath({ filePath: clipSvg });
  assert.equal(rClipSvg.ok, true);
  assert.equal(rClipSvg.scope, 'host');
  const sysSample = process.platform === 'win32' ? 'C:\\Windows\\win.ini' : '/etc/hosts';
  if (fs.existsSync(sysSample)) {
    await assert.rejects(() => adapter.resolveDownloadPath({ threadId: 'th-1', filePath: sysSample }), (e) => e.code === 'file_path_forbidden');
  }
  await assert.rejects(() => adapter.resolveDownloadPath({ threadId: 'th-1', filePath: path.join(projRoot, 'missing.png') }), (e) => e.code === 'file_not_found');
  if (symlinkCreated) {
    await assert.rejects(() => adapter.resolveDownloadPath({ threadId: 'th-1', filePath: symlinkFile }), (e) => e.code === 'file_path_forbidden');
  }

  // 3. Real WS file.downloadTicket (codex provider) + HTTP /api/files/download?inline=1 security policy
  const gw = await createGatewayServer({
    remoteDir: gwDir,
    config: { transport: 'loopback', host: '127.0.0.1', port: 0, codex: { enabled: true, mode: 'cdp', autoStart: false } },
    codexAdapter: adapter,
  });
  t.after(async () => gw.close());

  const connectRole = async (role, code) => {
    writePairing({ code, expiresAt: Date.now() + 60_000, role, gatewayFingerprint: '' }, { remoteDir: gwDir });
    const kp = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const pairRes = await (await fetch(`http://127.0.0.1:${gw.port}/api/pair/complete`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, deviceName: role, turboAcknowledged: true, publicKeyJwk: await crypto.webcrypto.subtle.exportKey('jwk', kp.publicKey) }) })).json();
    assert.equal(pairRes.ok, true, `pairing failed: ${JSON.stringify(pairRes)}`);
    const { nonce } = await (await fetch(`http://127.0.0.1:${gw.port}/api/auth/challenge`)).json();
    const { socket, head } = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: gw.port, path: '/ws', method: 'GET', headers: { Host: `127.0.0.1:${gw.port}`, Origin: `http://127.0.0.1:${gw.port}`, Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64') } });
      req.on('upgrade', (_res, sock, hd) => resolve({ socket: sock, head: hd }));
      req.on('response', (res) => reject(new Error(`ws_upgrade_${res.statusCode}`)));
      req.on('error', reject); req.end();
    });
    const maskSend = (obj) => {
      const data = Buffer.from(JSON.stringify(obj), 'utf8'), mask = crypto.randomBytes(4);
      const hdr = data.length < 126 ? Buffer.from([0x81, 0x80 | data.length]) : Buffer.from([0x81, 0x80 | 126, (data.length >> 8) & 0xff, data.length & 0xff]);
      const masked = Buffer.allocUnsafe(data.length);
      for (let i = 0; i < data.length; i += 1) masked[i] = data[i] ^ mask[i & 3];
      socket.write(Buffer.concat([hdr, mask, masked]));
    };
    const queue = []; let rxBuf = Buffer.from(head || []);
    const pump = (chunk) => { if (chunk) rxBuf = Buffer.concat([rxBuf, chunk]); const { frames, rest } = decodeWsClientFrames(rxBuf); rxBuf = rest; for (const f of frames) if (f.opcode === 0x1) queue.push(JSON.parse(f.payload.toString('utf8'))); };
    socket.on('data', pump); pump();
    const sigBuf = await crypto.webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, new TextEncoder().encode(`maga-remote/1:hello:${nonce}:${pairRes.deviceId}:0:`));
    maskSend({ type: 'hello', protocol: 'maga-remote/1', deviceId: pairRes.deviceId, nonce, signature: Buffer.from(sigBuf).toString('base64url'), lastSeq: 0, lastEpoch: '' });
    await pollUntil(() => queue.some((m) => m.type === 'welcome'));
    return { close: () => socket.destroy(), rpc: async (reqId, method, params) => { maskSend({ type: 'req', reqId, method, params }); return pollUntil(() => queue.find((m) => m.type === 'res' && m.reqId === reqId)); } };
  };

  const obs = await connectRole('observe', 'CDXOBS01');
  const steer = await connectRole('steer', 'CDXSTR01');
  t.after(() => { obs.close(); steer.close(); });

  // observe role: blocked on project code & host files, allowed on media (generated_images & uploads)
  const obsProj = await obs.rpc('d1', 'file.downloadTicket', { provider: 'codex', cascadeId: 'th-1', filePath: srcTs });
  assert.equal(obsProj.ok, false);
  assert.equal(obsProj.error, 'forbidden_role_observe');

  const obsHost = await obs.rpc('d1b', 'file.downloadTicket', { provider: 'codex', cascadeId: 'th-1', filePath: outsideFile });
  assert.equal(obsHost.ok, false);
  assert.equal(obsHost.error, 'forbidden_role_observe');

  const obsClipSvg = await obs.rpc('d1c', 'file.downloadTicket', { provider: 'codex', filePath: clipSvg, inline: true });
  assert.equal(obsClipSvg.ok, false);
  assert.equal(obsClipSvg.error, 'forbidden_role_observe');

  const steerHost = await steer.rpc('d1d', 'file.downloadTicket', { provider: 'codex', cascadeId: 'th-1', filePath: outsideFile });
  assert.equal(steerHost.ok, true);
  const hostRes = await fetch(`http://127.0.0.1:${gw.port}${steerHost.result.url}`);
  assert.equal(hostRes.status, 200);
  assert.equal(await hostRes.text(), 'outside');

  const obsMedia = await obs.rpc('d2', 'file.downloadTicket', { provider: 'codex', filePath: genWebp, inline: true });
  assert.equal(obsMedia.ok, true);
  assert.match(obsMedia.result.url, /&inline=1$/);

  // PNG with inline=1 returns Content-Disposition: inline
  const pngTicket = await steer.rpc('d3', 'file.downloadTicket', { provider: 'codex', cascadeId: 'th-1', filePath: projPng, inline: true });
  assert.equal(pngTicket.ok, true);
  const pngRes = await fetch(`http://127.0.0.1:${gw.port}${pngTicket.result.url}`);
  assert.equal(pngRes.status, 200);
  assert.equal(pngRes.headers.get('content-type'), 'image/png');
  assert.match(pngRes.headers.get('content-disposition'), /^inline;\s*filename="preview\.png"/i);
  assert.equal(pngRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(pngRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");

  // SVG & HTML even with inline=1 MUST downgrade to attachment + application/octet-stream
  for (const [reqId, fPath] of [['d4', projSvg], ['d5', projHtml]]) {
    const tk = await steer.rpc(reqId, 'file.downloadTicket', { provider: 'codex', cascadeId: 'th-1', filePath: fPath, inline: true });
    assert.equal(tk.ok, true);
    const dlRes = await fetch(`http://127.0.0.1:${gw.port}${tk.result.url}`);
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get('content-type'), 'application/octet-stream');
    assert.match(dlRes.headers.get('content-disposition'), /^attachment;/i);
    assert.equal(dlRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(dlRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  }
});

test('Permission presets (approval vs full-access) across createThread, updateSettings, sendMessage, getThreadSnapshot, and RPC validation', async (t) => {
  assert.deepEqual(normalizeSandboxPolicy('danger-full-access'), { type: 'dangerFullAccess' });
  assert.deepEqual(normalizeSandboxPolicy('workspaceWrite'), { type: 'workspaceWrite' });
  assert.deepEqual(normalizeSandboxPolicy({ type: 'readOnly', extra: 1 }), { type: 'readOnly', extra: 1 });
  assert.equal(normalizeSandboxPolicy('invalid-box'), null);
  assert.equal(inferPermissionMode('never', 'danger-full-access'), 'full-access');
  assert.equal(inferPermissionMode('never', { type: 'dangerFullAccess' }), 'full-access');
  assert.equal(inferPermissionMode('on-request', 'workspace-write'), 'approval');
  assert.equal(inferPermissionMode('', ''), '');
  assert.deepEqual(resolvePermissionSpec({ permissionMode: 'full-access' }), {
    permissionMode: 'full-access',
    approvalPolicy: 'never',
    sandbox: 'danger-full-access',
    sandboxPolicy: { type: 'dangerFullAccess' },
  });
  assert.deepEqual(resolvePermissionSpec({ permissionMode: 'approval' }), {
    permissionMode: 'approval',
    approvalPolicy: 'on-request',
    sandbox: 'workspace-write',
    sandboxPolicy: { type: 'workspaceWrite' },
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-perm-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  seedCodexHomeSqlite(codexHome);

  const mockCdp = await createMockCdpServer({
    onRpc: (req) => {
      if (req.method === 'thread/start') {
        return { result: { thread: { id: `th-${req.params.sandbox || 'default'}`, cwd: req.params.cwd || tmpDir, status: { type: 'idle' } } } };
      }
      if (req.method === 'thread/read') {
        return { result: { thread: { id: req.params.threadId, cwd: tmpDir, status: { type: 'idle' } } } };
      }
      if (req.method === 'thread/resume') {
        return {
          result: {
            thread: { id: req.params.threadId, cwd: tmpDir, status: { type: 'idle' } },
            approvalPolicy: 'never',
            sandbox: { type: 'dangerFullAccess' },
          },
        };
      }
      if (req.method === 'thread/turns/list') return { result: { data: [], nextCursor: null } };
      if (req.method === 'thread/queue/list') return { result: { data: [] } };
      if (req.method === 'turn/start') return { result: { turn: { id: 'turn-perm-1', status: 'inProgress' } } };
      return { result: {} };
    },
  });
  t.after(async () => { await mockCdp.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'r'), codexHome, config: { cdpPort: mockCdp.port, autoReconnect: false } });
  t.after(async () => adapter.close());
  const deltas = [];
  adapter.onDelta((d) => deltas.push(d));
  await adapter.ensureStarted();
  await pollUntil(() => adapter.getStatus().lastProbeAtMs > 0);

  const fullCreated = await adapter.createThread({ cwd: tmpDir, permissionMode: 'full-access' });
  const fullStartRpc = mockCdp.rpcCalls.filter((c) => c.method === 'thread/start').pop();
  assert.equal(fullStartRpc.params.approvalPolicy, 'never');
  assert.equal(fullStartRpc.params.sandbox, 'danger-full-access');
  assert.equal(fullCreated.thread.permissionMode, 'full-access');
  assert.equal(fullCreated.thread.approvalPolicy, 'never');
  assert.deepEqual(fullCreated.thread.sandboxPolicy, { type: 'dangerFullAccess' });

  const appCreated = await adapter.createThread({ cwd: tmpDir, permissionMode: 'approval' });
  const appStartRpc = mockCdp.rpcCalls.filter((c) => c.method === 'thread/start').pop();
  assert.equal(appStartRpc.params.approvalPolicy, 'on-request');
  assert.equal(appStartRpc.params.sandbox, 'workspace-write');
  assert.equal(appCreated.thread.permissionMode, 'approval');
  assert.deepEqual(appCreated.thread.sandboxPolicy, { type: 'workspaceWrite' });

  // updateSettings MUST convert string sandboxPolicy to camelCase { type } object and update cache + emit delta
  const setRes1 = await adapter.updateSettings({ threadId: appCreated.thread.id, approvalPolicy: 'on-request', sandboxPolicy: 'workspace-write' });
  assert.equal(setRes1.ok, true);
  assert.deepEqual(setRes1.sandboxPolicy, { type: 'workspaceWrite' });
  const updRpc1 = mockCdp.rpcCalls.filter((c) => c.method === 'thread/settings/update').pop();
  assert.equal(typeof updRpc1.params.sandboxPolicy, 'object');
  assert.deepEqual({ ...updRpc1.params.sandboxPolicy }, { type: 'workspaceWrite' });

  const setRes2 = await adapter.updateSettings({ threadId: appCreated.thread.id, permissionMode: 'full-access' });
  assert.equal(setRes2.permissionMode, 'full-access');
  assert.equal(setRes2.approvalPolicy, 'never');
  assert.deepEqual(setRes2.sandboxPolicy, { type: 'dangerFullAccess' });
  assert.ok(deltas.some((d) => d.kind === 'codex_summaries' && d.data?.changed?.some((c) => c.id === appCreated.thread.id && c.permissionMode === 'full-access')));

  await adapter.sendMessage({ threadId: appCreated.thread.id, text: 'safe turn', permissionMode: 'approval', forceIgnoreDesktopDraft: true });
  const turnRpc = mockCdp.rpcCalls.filter((c) => c.method === 'turn/start').pop();
  assert.equal(turnRpc.params.approvalPolicy, 'on-request');
  assert.deepEqual({ ...turnRpc.params.sandboxPolicy }, { type: 'workspaceWrite' });

  // getThreadSnapshot triggers non-blocking background thread/resume when missing from SQLite, hydrating watchThread & follow-up snapshot
  const snap0 = await adapter.getThreadSnapshot({ threadId: 'th-resume-perm' });
  assert.equal(snap0.ok, true);
  await pollUntil(() => adapter.watchThread('th-resume-perm').then((w) => w.thread.permissionMode === 'full-access'));
  const snap = await adapter.getThreadSnapshot({ threadId: 'th-resume-perm' });
  assert.equal(snap.approvalPolicy, 'never');
  assert.deepEqual(snap.sandboxPolicy, { type: 'dangerFullAccess' });
  assert.equal(snap.permissionMode, 'full-access');
  assert.equal(snap.thread.permissionMode, 'full-access');

  // RPC validation checks
  const handler = createCodexRpcHandler({ codexAdapter: adapter });
  t.after(() => handler.close());
  const steerCtx = { device: { deviceId: 'dev-1', role: 'steer' } };
  assert.equal((await handler.handle('codex.thread.create', { cwd: tmpDir, permissionMode: 'yolo' }, steerCtx)).error, 'invalid_permission_mode');
  assert.equal((await handler.handle('codex.thread.create', { cwd: tmpDir, approvalPolicy: 'always' }, steerCtx)).error, 'invalid_approval_policy');
  assert.equal((await handler.handle('codex.thread.create', { cwd: tmpDir, sandbox: 'bad-box' }, steerCtx)).error, 'invalid_sandbox');
  assert.equal((await handler.handle('codex.thread.send', { threadId: appCreated.thread.id, text: 'hi', sandboxPolicy: 'bad' }, steerCtx)).error, 'invalid_sandbox_policy');
  assert.equal((await handler.handle('codex.thread.settings', { threadId: appCreated.thread.id, permissionMode: 'bad' }, steerCtx)).error, 'invalid_permission_mode');
  const validSettingsRpc = await handler.handle('codex.thread.settings', { threadId: appCreated.thread.id, permissionMode: 'approval' }, steerCtx);
  assert.equal(validSettingsRpc.ok, true);
  assert.equal(validSettingsRpc.result.permissionMode, 'approval');
});

test('request_user_input_async (delivery: async) enters inbox, survives turn/completed, steers or falls back to turn/start, and hydrates idempotently', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-async-q-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  const rolloutAsync = path.join(codexHome, 'sessions', 'rollout-async.jsonl');
  const { statePath, histPath } = seedCodexHomeSqlite(codexHome, {
    rolloutExtra: [
      JSON.stringify({
        timestamp: 1700000012000,
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: 'r-turn-async',
          item: {
            id: 'r-async-1',
            type: 'agent_message',
            text: 'Choose via rollout',
            delivery_mode: 'async',
            async_questions: [{ title: 'Rollout Choice', options: ['R1', 'R2'] }],
          },
        },
      }),
    ],
  });

  // Seed th-disk-async (pending async question) and th-disk-replied (userMessage after async question -> skipped)
  const sdb = new DatabaseSync(statePath);
  try {
    const insT = sdb.prepare(`
      INSERT INTO threads (id, rollout_path, created_at, updated_at, created_at_ms, updated_at_ms, recency_at, recency_at_ms, cwd, title, name, preview, first_user_message, archived, is_pinned, project_id, model, reasoning_effort, model_provider, thread_source, source, originator, git_branch, tokens_used)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insT.run('th-disk-async', rolloutAsync, 1700000005, 1700000050, 1700000005000, 1700000050000, 1700000050, 1700000050000, tmpDir, 'Disk Async', 'Disk Async', 'Pick target', 'Pick target', 0, 0, 'proj-1', 'gpt-5.3-codex', 'medium', 'openai', 'desktop', 'desktop', 'Codex Desktop', 'main', 50);
    insT.run('th-disk-replied', '', 1700000004, 1700000040, 1700000004000, 1700000040000, 1700000040, 1700000040000, tmpDir, 'Disk Replied', 'Disk Replied', 'Done', 'Done', 0, 0, 'proj-1', 'gpt-5.3-codex', 'medium', 'openai', 'desktop', 'desktop', 'Codex Desktop', 'main', 50);
  } finally { sdb.close(); }

  const hdb = new DatabaseSync(histPath);
  try {
    const insTurn = hdb.prepare('INSERT INTO thread_turns (thread_id, turn_id, rollout_ordinal, status, error_json, started_at, completed_at, duration_ms, root_turn_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const insItem = hdb.prepare('INSERT INTO thread_items (thread_id, turn_id, item_id, rollout_ordinal, created_at_ms, item_json, item_type, started_at_ms, completed_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    insTurn.run('th-disk-async', 'turn-disk-1', 1, 'completed', null, 1700000050, 1700000051, 300, 'turn-disk-1');
    insItem.run('th-disk-async', 'turn-disk-1', 'u-d1', 1, 1700000050001, JSON.stringify({ id: 'u-d1', type: 'userMessage', content: [{ type: 'text', text: 'Run deploy' }] }), 'userMessage', 1700000050001, 1700000050002);
    insItem.run('th-disk-async', 'turn-disk-1', 'a-d1', 2, 1700000050005, JSON.stringify({ id: 'a-d1', type: 'agentMessage', text: 'Pick target', delivery: 'async', questions: [{ title: 'Pick target', options: ['staging', 'prod'] }] }), 'agentMessage', 1700000050003, 1700000050005);

    insTurn.run('th-disk-replied', 'turn-rep-1', 1, 'completed', null, 1700000040, 1700000041, 300, 'turn-rep-1');
    insItem.run('th-disk-replied', 'turn-rep-1', 'u-r1', 1, 1700000040001, JSON.stringify({ id: 'u-r1', type: 'userMessage', content: [{ type: 'text', text: 'Ask me' }] }), 'userMessage', 1700000040001, 1700000040002);
    insItem.run('th-disk-replied', 'turn-rep-1', 'a-r1', 2, 1700000040003, JSON.stringify({ id: 'a-r1', type: 'agentMessage', text: 'Q', delivery: 'async', questions: [{ title: 'Old Q', options: ['A', 'B'] }] }), 'agentMessage', 1700000040002, 1700000040003);
    insItem.run('th-disk-replied', 'turn-rep-1', 'u-r2', 3, 1700000040009, JSON.stringify({ id: 'u-r2', type: 'userMessage', content: [{ type: 'text', text: 'Already replied' }] }), 'userMessage', 1700000040008, 1700000040009);
  } finally { hdb.close(); }

  const df = createCodexDiskFallback({ codexHome });
  const diskFound = df.findPendingAsyncQuestions(20);
  assert.equal(diskFound.length, 1);
  assert.equal(diskFound[0].threadId, 'th-disk-async');
  assert.equal(diskFound[0].itemId, 'a-d1');
  assert.equal(createCodexDiskFallback({ codexHome: path.join(tmpDir, 'missing') }).findPendingAsyncQuestions(20).length, 0);

  // Verify rollout snake_case async agentMessage normalization
  const rolloutSnap = df.getThreadSnapshot({ threadId: 'th-rollout', limit: 5 });
  const asyncRolloutStep = rolloutSnap.steps.find((s) => s.type === 'agentMessage' && s.isAsyncQuestion);
  assert.ok(asyncRolloutStep);
  assert.equal(asyncRolloutStep.delivery, 'async');
  assert.equal(asyncRolloutStep.questions[0].title, 'Rollout Choice');
  const snakeStep = normalizeThreadItem({ id: 'sn-1', type: 'agent_message', delivery_mode: 'async', async_questions: [{ title: 'Snake Q', options: ['X'] }], content: [{ type: 'text', text: 'Hi' }] }, { id: 't-sn' }, 'th-sn');
  assert.equal(snakeStep.type, 'agentMessage');
  assert.equal(snakeStep.isAsyncQuestion, true);
  assert.equal(snakeStep.delivery, 'async');
  assert.equal(snakeStep.questions[0].title, 'Snake Q');

  let snapshotTurns = [];
  const mockCdp = await createMockCdpServer({
    onRpc: (req) => {
      if (req.method === 'thread/read') return { result: { thread: { id: req.params.threadId, cwd: tmpDir, status: { type: 'idle' } } } };
      if (req.method === 'thread/turns/list') return { result: { data: snapshotTurns, nextCursor: null } };
      if (req.method === 'thread/queue/list') return { result: { data: [] } };
      if (req.method === 'turn/steer') return { result: { turnId: req.params.expectedTurnId } };
      if (req.method === 'turn/start') return { result: { turn: { id: 'turn-fallback-start', status: 'inProgress' } } };
      return { result: {} };
    },
  });
  t.after(async () => { await mockCdp.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'r'), codexHome, config: { cdpPort: mockCdp.port, autoReconnect: false } });
  t.after(async () => adapter.close());
  await adapter.ensureStarted();

  // 1. Live item/completed async question -> enters inbox as non-blocking question, survives turn/completed, closes on userMessage
  mockCdp.pushNotification('turn/started', { threadId: 'th-1', turn: { id: 't-async-1', status: 'inProgress' } });
  mockCdp.pushNotification('item/completed', {
    threadId: 'th-1',
    turnId: 't-async-1',
    item: { id: 'itm-async-1', type: 'agentMessage', text: 'Please pick', delivery: 'async', questions: [{ title: '选择策略', options: ['opt1', 'opt2', 'opt3'] }] },
  });
  const liveItem = await pollUntil(() => adapter.listInbox({ threadId: 'th-1' }).items.find((i) => i.itemId === 'itm-async-1'));
  assert.equal(liveItem.method, 'item/agentMessage/asyncQuestion');
  assert.equal(liveItem.kind, 'question');
  assert.equal(liveItem.isBlocking, false);
  assert.equal(liveItem.questions[0].id, 'q_0');
  assert.equal(liveItem.questions[0].question, '选择策略');
  assert.deepEqual(liveItem.questions[0].options.map((o) => o.label), ['opt1', 'opt2', 'opt3']);

  mockCdp.pushNotification('turn/completed', { threadId: 'th-1', turn: { id: 't-async-1', status: 'completed' } });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(adapter.listInbox({ threadId: 'th-1' }).items.find((i) => i.requestId === liveItem.requestId)?.state, 'pending');

  mockCdp.pushNotification('item/completed', { threadId: 'th-1', turnId: 't-async-2', item: { id: 'u-follow', type: 'userMessage', content: [{ type: 'text', text: 'Manual reply' }] } });
  await pollUntil(() => adapter.listInbox({ threadId: 'th-1' }).items.find((i) => i.requestId === liveItem.requestId)?.state === 'closed');
  assert.equal(adapter.listInbox({ threadId: 'th-1' }).items.find((i) => i.requestId === liveItem.requestId)?.closeReason, 'user_replied');

  // 2. respondInbox while sleeping -> sends via turn/steer; empty answer reverts cleanly
  mockCdp.pushNotification('turn/started', { threadId: 'th-1', turn: { id: 't-sleep-2', status: 'inProgress' } });
  mockCdp.pushNotification('item/completed', {
    threadId: 'th-1',
    turnId: 't-sleep-2',
    item: { id: 'itm-async-steer', type: 'agentMessage', text: 'Sleeping', delivery: 'async', questions: [{ title: 'Env?', options: ['dev', 'prod'] }] },
  });
  const steerItem = await pollUntil(() => adapter.listInbox({ threadId: 'th-1' }).items.find((i) => i.itemId === 'itm-async-steer'));
  const emptyRes = await adapter.respondInbox({ requestId: steerItem.requestId, threadId: 'th-1', itemId: 'itm-async-steer', answers: { q_0: { answers: ['   '] } } });
  assert.equal(emptyRes.ok, false);
  assert.equal(emptyRes.error, 'empty_answer');
  assert.equal(adapter.listInbox({ threadId: 'th-1' }).items.find((i) => i.requestId === steerItem.requestId)?.state, 'pending');

  const steerReply = await adapter.respondInbox({ requestId: steerItem.requestId, threadId: 'th-1', itemId: 'itm-async-steer', answers: { q_0: { answers: ['prod'] } } });
  assert.equal(steerReply.ok, true);
  assert.equal(steerReply.status, 'answered');
  const steerRpc = mockCdp.rpcCalls.filter((c) => c.method === 'turn/steer').pop();
  assert.equal(steerRpc.params.expectedTurnId, 't-sleep-2');
  assert.match(steerRpc.params.input[0].text, /^<send_user_message_question_reply>\n\[/);
  const steerParsed = JSON.parse(steerRpc.params.input[0].text.replace(/^<send_user_message_question_reply>\n|\n<\/send_user_message_question_reply>$/g, ''));
  assert.deepEqual(steerParsed, [{ questionItemId: JSON.stringify(['request_user_input_async', 'itm-async-steer', 0]), question: 'Env?', answer: 'prod' }]);
  assert.equal(normalizeThreadItem({ id: 'u-fmt-1', type: 'userMessage', content: [{ type: 'text', text: steerRpc.params.input[0].text }] }, { id: 't-sleep-2' }, 'th-1').text, 'prod');

  // 3. respondInbox after turn/completed -> falls back to turn/start for multi-question reply
  mockCdp.pushNotification('item/completed', {
    threadId: 'th-1',
    turnId: 't-sleep-2',
    item: { id: 'itm-async-idle', type: 'agentMessage', text: 'Multi', delivery: 'async', questions: [{ title: 'Framework', options: ['Vue', 'React'] }, { title: 'Port', options: null }] },
  });
  const idleItem = await pollUntil(() => adapter.listInbox({ threadId: 'th-1' }).items.find((i) => i.itemId === 'itm-async-idle'));
  mockCdp.pushNotification('turn/completed', { threadId: 'th-1', turn: { id: 't-sleep-2', status: 'completed' } });
  await pollUntil(() => adapter.watchThread('th-1').then((w) => w.activeTurnId === null).catch(() => false));

  const idleReply = await adapter.respondInbox({
    requestId: idleItem.requestId,
    threadId: 'th-1',
    itemId: 'itm-async-idle',
    answers: { q_0: { answers: ['React'] }, q_1: { answers: ['3000'] } },
  });
  assert.equal(idleReply.ok, true);
  const fallbackStart = mockCdp.rpcCalls.filter((c) => c.method === 'turn/start').pop();
  const multiParsed = JSON.parse(fallbackStart.params.input[0].text.replace(/^<send_user_message_question_reply>\n|\n<\/send_user_message_question_reply>$/g, ''));
  assert.deepEqual(multiParsed, [
    { questionItemId: JSON.stringify(['request_user_input_async', 'itm-async-idle', 0]), question: 'Framework', answer: 'React' },
    { questionItemId: JSON.stringify(['request_user_input_async', 'itm-async-idle', 1]), question: 'Port', answer: '3000' },
  ]);
  assert.equal(normalizeThreadItem({ id: 'u-fmt-2', type: 'userMessage', content: [{ type: 'text', text: fallbackStart.params.input[0].text }] }, { id: 't-sleep-2' }, 'th-1').text, 'Framework：React\nPort：3000');

  // 4. Snapshot + diskFallback hydration idempotency (never duplicates or resurrects answered question)
  snapshotTurns = [
    {
      id: 'turn-disk-1',
      status: 'completed',
      items: [
        { id: 'u-d1', type: 'userMessage', content: [{ type: 'text', text: 'Run deploy' }] },
        { id: 'a-d1', type: 'agentMessage', text: 'Pick target', delivery: 'async', questions: [{ title: 'Pick target', options: ['staging', 'prod'] }] },
      ],
    },
  ];
  const diskInbox1 = adapter.listInbox({ threadId: 'th-disk-async' });
  const diskEntry = diskInbox1.items.find((i) => i.threadId === 'th-disk-async' && i.itemId === 'a-d1');
  assert.ok(diskEntry);
  assert.equal(diskEntry.state, 'pending');

  const snapDisk = await adapter.getThreadSnapshot({ threadId: 'th-disk-async', limit: 10 });
  assert.equal(snapDisk.inboxItems.filter((i) => i.requestId === diskEntry.requestId).length, 1);

  const handler = createCodexRpcHandler({ codexAdapter: adapter });
  t.after(() => handler.close());
  const rpcReply = await handler.handle('codex.inbox.respond', {
    requestId: diskEntry.requestId,
    threadId: 'th-disk-async',
    itemId: 'a-d1',
    selectedOptions: ['staging'],
  }, { device: { deviceId: 'dev-1', role: 'steer' } });
  assert.equal(rpcReply.ok, true);
  assert.equal(rpcReply.result.status, 'answered');

  const diskInbox2 = adapter.listInbox({ threadId: 'th-disk-async' });
  assert.equal(diskInbox2.counts.total, 0);
  const snapDiskAfter = await adapter.getThreadSnapshot({ threadId: 'th-disk-async', limit: 10 });
  assert.equal(snapDiskAfter.inboxItems.filter((i) => i.requestId === diskEntry.requestId && i.state === 'pending').length, 0);
  assert.equal(snapDiskAfter.inboxItems.filter((i) => i.requestId === diskEntry.requestId && i.state === 'answered').length, 1);
});

test('Pin sync uses threadSection/list + thread/section/move + notifyPinnedThreadsUpdated, handles -32601 & {} fallback, merges sectionId list, updates on thread/section/changed, and reads SQLite thread_section_id offline', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-pin-sync-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  const { statePath } = seedCodexHomeSqlite(codexHome);
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // Add thread_sections + thread_section_id to SQLite and test offline fallback
  // th-1 is in stale global-state pinned-thread-ids, but thread_section_id=NULL -> MUST be unpinned
  // th-sec-pinned has is_pinned=0 and thread_section_id=CODEX_PINNED_SECTION_ID -> MUST be pinned
  const sdb = new DatabaseSync(statePath);
  try {
    sdb.exec(`
      CREATE TABLE thread_sections (id TEXT PRIMARY KEY, name TEXT, appearance TEXT);
      ALTER TABLE threads ADD COLUMN thread_section_id TEXT;
    `);
    sdb.prepare('INSERT INTO thread_sections (id, name, appearance) VALUES (?, ?, ?)').run(CODEX_PINNED_SECTION_ID, 'Pinned', null);
    sdb.prepare(`
      INSERT INTO threads (id, rollout_path, created_at, updated_at, created_at_ms, updated_at_ms, recency_at, recency_at_ms, cwd, title, name, preview, first_user_message, archived, is_pinned, thread_section_id, project_id, model, reasoning_effort, model_provider, thread_source, source, originator, git_branch, tokens_used)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('th-sec-pinned', '', 1700000002, 1700000025, 1700000002000, 1700000025000, 1700000025, 1700000025000, path.join(codexHome, 'proj-alpha'), 'Section Pinned', 'Section Pinned', 'Section Pinned', 'Section Pinned', 0, 0, CODEX_PINNED_SECTION_ID, 'proj-1', 'gpt-5.3-codex', 'high', 'openai', 'desktop', 'desktop', 'Codex Desktop', 'main', 100);
  } finally {
    sdb.close();
  }

  const df = createCodexDiskFallback({ codexHome });
  const diskList = df.listThreads();
  assert.equal(diskList.threads.find((x) => x.id === 'th-sec-pinned')?.pinned, true);
  assert.equal(diskList.threads.find((x) => x.id === 'th-1')?.pinned, false, 'stale global-state pinned-thread-ids must not override NULL thread_section_id when thread_sections exists');
  assert.equal(df.getThreadSnapshot({ threadId: 'th-sec-pinned', limit: 5 }).thread.pinned, true);
  assert.equal(df.getThreadSnapshot({ threadId: 'th-1', limit: 5 }).thread.pinned, false);

  // 1. Live CDP pin/unpin with threadSection/list + thread/section/move + notifyPinnedThreadsUpdated + sectionId merge + thread/section/changed
  const pinnedSectionObj = { id: CODEX_PINNED_SECTION_ID, name: 'Pinned', appearance: null };
  const serverSections = new Map([['th-sec-pinned', pinnedSectionObj]]);
  const mockCdp = await createMockCdpServer({
    onRpc: (req) => {
      if (req.method === 'threadSection/list') return { result: { data: [pinnedSectionObj], nextCursor: null } };
      if (req.method === 'thread/section/move') {
        const { threadId, sectionId } = req.params;
        if (sectionId) serverSections.set(threadId, pinnedSectionObj);
        else serverSections.delete(threadId);
        return { result: {} };
      }
      if (req.method === 'thread/list') {
        if (req.params?.sectionId === CODEX_PINNED_SECTION_ID) {
          const data = Array.from(serverSections.entries()).map(([id, section]) => ({
            id,
            title: id === 'th-old-pinned' ? 'Old Pinned' : id,
            cwd: tmpDir,
            status: { type: 'idle' },
            section,
          }));
          return { result: { data, nextCursor: null } };
        }
        return {
          result: {
            data: [
              // th-1 is in stale .codex-global-state.json pinned-thread-ids, but rawT.section is null -> unpinned
              { id: 'th-1', title: 'Stale Atom Thread', cwd: tmpDir, status: { type: 'idle' }, section: serverSections.get('th-1') || null },
              { id: 'th-sec-pinned', title: 'Section Pinned', cwd: tmpDir, status: { type: 'idle' }, section: serverSections.get('th-sec-pinned') || null },
            ],
            nextCursor: null,
          },
        };
      }
      return { result: {} };
    },
  });
  t.after(async () => mockCdp.close());

  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'r-live'), codexHome, config: { cdpPort: mockCdp.port, autoReconnect: false } });
  t.after(async () => adapter.close());
  const deltas = [];
  adapter.onDelta((d) => deltas.push(d));
  await adapter.ensureStarted();
  await pollUntil(() => adapter.getStatus().lastProbeAtMs > 0);

  // Add an older pinned thread NOT in default recency_at page -> must be merged from sectionId query
  serverSections.set('th-old-pinned', pinnedSectionObj);
  const list0 = await adapter.listThreads({ limit: 20 });
  assert.equal(list0.threads.find((x) => x.id === 'th-1')?.pinned, false, 'rawT.section=null must beat stale pinned-thread-ids');
  assert.equal(list0.threads.find((x) => x.id === 'th-sec-pinned')?.pinned, true);
  assert.equal(list0.threads.find((x) => x.id === 'th-old-pinned')?.pinned, true, 'older pinned thread outside top page must merge from sectionId query');
  assert.ok(mockCdp.rpcCalls.some((c) => c.method === 'thread/list' && c.params?.sectionId === CODEX_PINNED_SECTION_ID && c.params?.sortKey === 'section_position'));

  // Pin th-1 -> calls thread/section/move + dispatches pinned-threads-updated MessageEvent with origin & source
  const evBefore = mockCdp.mainVm.dispatchedEvents.length;
  await adapter.annotateThread({ threadId: 'th-1', pinned: true });
  const movePinRpc = mockCdp.rpcCalls.filter((c) => c.method === 'thread/section/move').pop();
  assert.deepEqual({ ...movePinRpc.params }, { threadId: 'th-1', sectionId: CODEX_PINNED_SECTION_ID, beforeThreadId: null });
  const pinEv = mockCdp.mainVm.dispatchedEvents.slice(evBefore).find((e) => e?.type === 'message' && e?.data?.type === 'pinned-threads-updated');
  assert.ok(pinEv, 'must dispatch pinned-threads-updated MessageEvent');
  assert.equal(pinEv.origin, 'app://-');
  assert.equal(pinEv.source, vm.runInContext('window', mockCdp.mainVm.ctx));

  // Unpin th-1 -> calls thread/section/move with sectionId: null
  await adapter.annotateThread({ threadId: 'th-1', pinned: false });
  const moveUnpinRpc = mockCdp.rpcCalls.filter((c) => c.method === 'thread/section/move').pop();
  assert.deepEqual({ ...moveUnpinRpc.params }, { threadId: 'th-1', sectionId: null, beforeThreadId: null });

  // Server-pushed thread/section/changed notification updates cache + emits codex_summaries delta
  mockCdp.pushRawMessage({ type: 'persisted-atom-updated', key: 'pinned-thread-ids', value: [] });
  deltas.length = 0;
  mockCdp.pushNotification('thread/section/changed', { threadId: 'th-1', sectionId: CODEX_PINNED_SECTION_ID });
  const pinDelta = await pollUntil(() => deltas.find((d) => d.kind === 'codex_summaries' && d.data?.changed?.some((c) => c.id === 'th-1' && c.pinned === true)));
  assert.equal(pinDelta.data.changed[0].pinned, true);
  mockCdp.pushNotification('thread/section/changed', { threadId: 'th-1', sectionId: null });
  const unpinDelta = await pollUntil(() => deltas.find((d) => d.kind === 'codex_summaries' && d.data?.changed?.some((c) => c.id === 'th-1' && c.pinned === false)));
  assert.equal(unpinDelta.data.changed[0].pinned, false);

  // 2. Fallback to syncPersistedAtom('pinned-thread-ids') on -32601 AND on non-array {} mock
  for (const mode of ['method_missing', 'non_array']) {
    const fbCdp = await createMockCdpServer({
      onRpc: (req) => {
        if (req.method === 'threadSection/list') {
          return mode === 'method_missing'
            ? { error: { code: -32601, message: 'Method not found' } }
            : { result: {} };
        }
        return { result: {} };
      },
    });
    const fbAdapter = createCodexAdapter({ remoteDir: path.join(tmpDir, `r-${mode}`), codexHome, config: { cdpPort: fbCdp.port, autoReconnect: false } });
    try {
      await fbAdapter.ensureStarted();
      await fbAdapter.annotateThread({ threadId: 'th-fb', pinned: true });
      assert.equal(fbCdp.rpcCalls.some((c) => c.method === 'thread/section/move'), false);
      assert.ok(fbCdp.mainVm.viewMessages.some((m) => m.type === 'persisted-atom-update' && m.key === 'pinned-thread-ids' && m.value.includes('th-fb')), `${mode} must fallback to pinned-thread-ids`);
    } finally {
      await fbAdapter.close();
      await fbCdp.close();
    }
  }
});

test('Desktop manual thread switch pushes activeDesktopThreadId via sidebar selection without leaking hidden response nodes', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-active-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  const mockCdp = await createMockCdpServer({
    onRpc: (req) => {
      if (req.method === 'thread/list') {
        return { result: { data: [{ id: 'th-1', title: 'One', cwd: tmpDir, status: { type: 'idle' } }, { id: 'th-2', title: 'Two', cwd: tmpDir, status: { type: 'idle' } }], nextCursor: null } };
      }
      return { result: { data: [] } };
    },
  });
  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'remote'), codexHome, config: { cdpPort: mockCdp.port, autoReconnect: false } });
  const deltas = [];
  adapter.onDelta((d) => deltas.push(d));
  t.after(async () => { await adapter.close(); await mockCdp.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

  await adapter.ensureStarted();
  assert.equal(adapter.getStatus().activeDesktopThreadId, 'th-1');

  // Switch desktop sidebar to th-2 while th-1 remains as a hidden cached [data-response-update-thread]
  deltas.length = 0;
  mockCdp.mainVm.state.selectedSidebar = { rawThreadId: 'local:th-2', hostId: 'local', title: 'Two', projectId: '' };
  mockCdp.mainVm.state.visibleResponseThreadId = '';
  mockCdp.mainVm.state.hiddenResponseThreadId = 'th-1';
  vm.runInContext('document.dispatchDocEvent("click")', mockCdp.mainVm.ctx);

  const swDelta = await pollUntil(() => deltas.find((d) => d.kind === 'codex_status' && d.data?.activeDesktopThreadId === 'th-2'), 1500);
  assert.equal(swDelta.data.activeDesktopThreadId, 'th-2');
  assert.equal(adapter.getStatus().activeDesktopThreadId, 'th-2');
  const uiNow = vm.runInContext('window.__agyCodexTap.inspectDesktopUi()', mockCdp.mainVm.ctx);
  assert.equal(uiNow.activeThreadId, 'th-2');
  assert.equal(uiNow.visibleResponseThreadId, '');

  // Switch to client-new-thread draft -> clears activeDesktopThreadId to ''
  deltas.length = 0;
  mockCdp.mainVm.state.selectedSidebar = { rawThreadId: 'local:client-new-thread:draft-1', hostId: 'local', title: 'New', projectId: '' };
  vm.runInContext('document.dispatchDocEvent("click")', mockCdp.mainVm.ctx);
  const clrDelta = await pollUntil(() => deltas.find((d) => d.kind === 'codex_status' && d.data?.activeDesktopThreadId === ''), 1500);
  assert.equal(clrDelta.data.activeDesktopThreadId, '');
  assert.equal(adapter.getStatus().activeDesktopThreadId, '');
});

test('requestUserInput defaults isBlocking=true; Manager Port bridge captures/resolves requests and routes replies with fallback', async (t) => {
  const unitInbox = createCodexInbox();
  const uReq = unitInbox.registerRequest(77, 'item/tool/requestUserInput', { threadId: 'th-b', turnId: 't-b', itemId: 'i-b', questions: [{ id: 'q1', question: 'Proceed?' }] });
  assert.equal(uReq.isBlocking, true);
  assert.equal(unitInbox.listItems().counts.blocking, 1);
  assert.equal(unitInbox.registerRequest(78, 'item/tool/requestUserInput', { threadId: 'th-b', turnId: 't-b', itemId: 'i-b2', isBlocking: false, questions: [{ id: 'q2', question: 'Optional?' }] }).isBlocking, false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-mgr-port-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  seedCodexHomeSqlite(codexHome);
  let failPickerRpc = false;
  const mgr = { recentCb: null, threadCbs: new Map(), calls: [], unsubs: 0, clientDisposed: 0, subDisposed: 0 };
  const mockCdp = await createMockCdpServer({
    onRpc: (req) => req.method === 'thread/read' ? { result: { thread: { id: req.params.threadId, cwd: tmpDir, status: { type: 'idle' } } } } : { result: {} },
  });
  t.after(async () => { await mockCdp.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

  mockCdp.mainVm.ctx.__webpack_require__ = Object.assign(() => ({}), {
    c: {
      modTdz: { exports: Object.defineProperty({}, 'bad', { enumerable: true, get() { throw new ReferenceError('tdz'); } }) },
      modRpc: {
        exports: {
          K: function mockCapnRpc(port) {
            if (false) { messagePortReadOrigin(); getRemoteMain(); }
            mgr.port1 = port;
            return {
              [Symbol.dispose]: () => { mgr.clientDisposed += 1; },
              subscribe: ({ type, key, field, listener }) => {
                if (type === 'host' && field === 'recentThreads') {
                  mgr.recentCb = listener;
                  listener([{ summary: { id: 'th-mgr', name: 'Manager Title' }, requests: [{ id: 501, method: 'item/tool/requestUserInput', params: { turnId: 't-1', itemId: 'u-1', questions: [{ id: 'q1', question: 'Confirm?' }] } }] }]);
                } else if (type === 'thread' && field === 'listState') mgr.threadCbs.set(key.threadId, listener);
                return { [Symbol.dispose]: () => { mgr.subDisposed += 1; } };
              },
              replyWithUserInputResponse: async (tid, rawId, res) => { mgr.calls.push({ fn: 'userInput', tid, rawId, res }); },
              replyWithCommandExecutionApprovalDecision: async (tid, rawId, dec) => { mgr.calls.push({ fn: 'cmd', tid, rawId, dec }); },
              replyWithOptionPickerResponse: async () => { if (failPickerRpc) throw new Error('rpc_err'); },
            };
          },
        },
      },
      modServices: { exports: { appServices: { appServerManagers: { subscribe: (_h, fn) => { fn({ status: 'ready', directPortGeneration: 'gen-1' }); return () => { mgr.unsubs += 1; }; } } } } },
    },
  });

  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'r'), codexHome, config: { cdpPort: mockCdp.port, autoReconnect: false } });
  await adapter.ensureStarted();
  await pollUntil(() => adapter.listInbox().items.some((i) => i.requestId === '501'));
  const item501 = adapter.listInbox().items.find((i) => i.requestId === '501');
  assert.equal(item501.isBlocking, true);
  assert.equal(item501.threadTitle, 'Manager Title');
  assert.equal(adapter.listInbox().counts.blocking, 1);
  assert.equal(mockCdp.mainVm.postedMessages[0]?.data?.type, 'codex_desktop:connect-app-server-manager');
  assert.equal(mockCdp.mainVm.postedMessages[0]?.data?.generation, 'gen-1');
  assert.equal(vm.runInContext('window.__agyCodexTap.getManagerStatus()', mockCdp.mainVm.ctx).connected, true);

  const r501 = await adapter.respondInbox({ requestId: '501', threadId: 'th-mgr', itemId: 'u-1', answers: { q1: { answers: ['Yes'] } } });
  assert.equal(r501.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(mgr.calls[0])), { fn: 'userInput', tid: 'th-mgr', rawId: 501, res: { answers: { q1: { answers: ['Yes'] } } } });
  assert.equal(mockCdp.mainVm.viewMessages.some((m) => m.type === 'mcp-response' && m.response?.id === 501), false);

  mgr.recentCb([{ summary: { id: 'th-mgr', name: 'Manager Title' }, requests: [{ id: 502, method: 'item/commandExecution/requestApproval', params: { turnId: 't-1', itemId: 'c-1', command: 'ls' } }, { id: 503, method: 'item/fileChange/requestApproval', params: { turnId: 't-1', itemId: 'f-1', grantRoot: tmpDir } }] }]);
  await pollUntil(() => adapter.listInbox().items.some((i) => i.requestId === '502' && i.state === 'pending'));
  await adapter.respondInbox({ requestId: '502', threadId: 'th-mgr', itemId: 'c-1', decision: 'accept' });
  assert.deepEqual(JSON.parse(JSON.stringify(mgr.calls[1])), { fn: 'cmd', tid: 'th-mgr', rawId: 502, dec: 'accept' });

  mgr.recentCb([{ summary: { id: 'th-mgr', name: 'Manager Title' }, requests: [] }]);
  await pollUntil(() => adapter.listInbox().items.find((i) => i.requestId === '503')?.state === 'closed');
  assert.equal(adapter.listInbox().items.find((i) => i.requestId === '503')?.closeReason, 'server_resolved');

  await adapter.watchThread('th-old');
  await pollUntil(() => mgr.threadCbs.has('th-old'));
  mgr.threadCbs.get('th-old')({ id: 'th-old', pendingRequest: { id: 504, method: 'item/tool/requestOptionPicker', params: { question: 'Opt?', options: ['A'] } } });
  await pollUntil(() => adapter.listInbox().items.some((i) => i.requestId === '504'));
  failPickerRpc = true;
  assert.equal((await adapter.respondInbox({ requestId: '504', threadId: 'th-old', itemId: 'picker-504', action: 'submit', selectedOptions: ['A'] })).ok, true);
  assert.ok(mockCdp.mainVm.viewMessages.some((m) => m.type === 'mcp-response' && m.response?.id === 504));

  await adapter.close();
  assert.equal(mgr.unsubs, 1);
  assert.equal(mgr.clientDisposed, 1);
  assert.ok(mgr.subDisposed >= 2);
});

test('getThreadHistoryCounts, getThreadPolicyById, chunked loadHistoryCounts, 30s TTL & rollout window retry', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-df-fast-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const bigPad = 'z'.repeat(560 * 1024);
  const { statePath } = seedCodexHomeSqlite(codexHome, {
    rolloutExtra: [
      JSON.stringify({ timestamp: 1700000010000, type: 'event_msg', payload: { type: 'item_completed', turn_id: 'r-big-1', item: { id: 'rb-1', type: 'agentMessage', text: 'Recovered 2MB rollout turn' } } }),
      JSON.stringify({ timestamp: 1700000011000, type: 'telemetry', pad: bigPad }),
    ],
  });
  const sdb = new DatabaseSync(statePath);
  try {
    sdb.exec('ALTER TABLE threads ADD COLUMN approval_mode TEXT; ALTER TABLE threads ADD COLUMN sandbox_policy TEXT;');
    sdb.prepare('UPDATE threads SET approval_mode = ?, sandbox_policy = ? WHERE id = ?').run('never', '{"type":"disabled"}', 'th-1');
    sdb.prepare('UPDATE threads SET approval_mode = ?, sandbox_policy = ? WHERE id = ?').run('on-request', JSON.stringify({ type: 'managed', file_system: { type: 'restricted', entries: [{ path: { type: 'path', path: 'C:\\repo' }, access: 'write' }] } }), 'th-rollout');
  } finally { sdb.close(); }

  let nowMs = 100_000;
  const dfMissing = createCodexDiskFallback({ codexHome: path.join(tmpDir, 'missing') });
  assert.equal(dfMissing.getThreadHistoryCounts('th-1'), null);
  assert.equal(dfMissing.getThreadPolicyById('th-1'), null);

  const df = createCodexDiskFallback({ codexHome, now: () => nowMs });
  assert.deepEqual(df.getThreadHistoryCounts('th-1'), { stepCount: 6, turnCount: 3 });
  assert.deepEqual(df.getThreadPolicyById('th-1'), { approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' }, model: 'gpt-5.3-codex', reasoningEffort: 'high' });
  assert.deepEqual(df.getThreadPolicyById('th-rollout').sandboxPolicy, { type: 'workspaceWrite' });
  assert.equal(df.getThreadPolicyById('missing-thread'), null);

  assert.equal(df.loadHistoryCounts([]).size, 0);
  const manyIds = ['th-1', ...Array.from({ length: 205 }, (_, i) => `pad-${i}`)];
  assert.deepEqual(df.loadHistoryCounts(manyIds).get('th-1'), { stepCount: 6, turnCount: 3 });
  const full1 = df.loadHistoryCounts();
  nowMs += 20_000;
  assert.equal(df.loadHistoryCounts(), full1, '30s cache TTL must stay warm at +20s when mtime matches');
  assert.equal(df.getThreadSnapshot({ threadId: 'th-rollout', limit: 5 }).steps[0]?.text, 'Recovered 2MB rollout turn');
});

test('getThreadSnapshot skips blocking thread/resume, falls back to SQLite queryHistoryTurnsPage, tightens cold queue timeout & coalesces readThreadMetaSafe', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-cold-open-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  const { statePath } = seedCodexHomeSqlite(codexHome);
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const sdb = new DatabaseSync(statePath);
  try {
    sdb.exec('ALTER TABLE threads ADD COLUMN approval_mode TEXT; ALTER TABLE threads ADD COLUMN sandbox_policy TEXT;');
    sdb.prepare('UPDATE threads SET approval_mode = ?, sandbox_policy = ? WHERE id = ?').run('never', '{"type":"disabled"}', 'th-1');
  } finally { sdb.close(); }

  const mockCdp = await createMockCdpServer({
    onRpc: (req) => {
      if (req.method === 'thread/read') { assert.equal(req.params.includeTurns, false); return { result: { thread: { id: req.params.threadId, cwd: tmpDir, status: { type: 'idle' } } } }; }
      if (req.method === 'thread/turns/list') return { error: { code: -32601, message: 'Method not found' } };
      if (req.method === 'thread/resume' || req.method === 'thread/queue/list') return { hang: true };
      return { result: {} };
    },
  });
  t.after(async () => mockCdp.close());
  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'r'), codexHome, config: { cdpPort: mockCdp.port, autoReconnect: false } });
  t.after(async () => adapter.close());
  await adapter.ensureStarted();

  const t0 = Date.now();
  const [watched, snap1] = await Promise.all([adapter.watchThread('th-1'), adapter.getThreadSnapshot({ threadId: 'th-1', limit: 2 })]);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 2600, `cold queue timeout (1500ms) + SQLite fallback should finish well under 2600ms (took ${elapsed}ms)`);
  assert.equal(mockCdp.rpcCalls.filter((c) => c.method === 'thread/read').length, 1, 'concurrent readThreadMetaSafe must coalesce');
  assert.equal(mockCdp.rpcCalls.some((c) => c.method === 'thread/resume'), false, 'must not call thread/resume when state_5.sqlite has policy');
  assert.equal(watched.thread.permissionMode, 'full-access');
  assert.equal(snap1.hostAttached, true);
  assert.equal(snap1.approvalPolicy, 'never');
  assert.equal(snap1.permissionMode, 'full-access');
  assert.equal(snap1.hasMore, true);
  assert.ok(snap1.steps.some((s) => s.text === 'Assistant reply 3'));
  const snap2 = await adapter.getThreadSnapshot({ threadId: 'th-1', cursor: snap1.nextCursor, limit: 2 });
  assert.ok(snap2.steps.some((s) => s.text === 'User turn 1'));
});

test('codex-normalizer truncateLargePayload caps >32KB command/mcp/dynamic payloads and >48KB file diffs while preserving short outputs', () => {
  assert.equal(truncateLargePayload('short output', 32_768), 'short output');
  const bigCmd = `CMD_HEAD_${'A'.repeat(40_000)}_CMD_TAIL`;
  const bigDiff = `DIFF_HEAD_${'B'.repeat(55_000)}_DIFF_TAIL`;
  const bigMcp = { ok: true, blob: `MCP_HEAD_${'C'.repeat(35_000)}_MCP_TAIL` };
  const steps = normalizeTurnItemsToSteps([{
    id: 'turn-trunc', status: 'completed',
    items: [
      { id: 'c-big', type: 'commandExecution', command: 'cat big', aggregatedOutput: bigCmd },
      { id: 'c-ok', type: 'commandExecution', command: 'echo ok', aggregatedOutput: 'ok' },
      { id: 'f-big', type: 'fileChange', changes: [{ path: 'a.txt', diff: bigDiff }, { path: 'b.txt', diff: 'small diff' }] },
      { id: 'm-big', type: 'mcpToolCall', server: 's', tool: 't', result: bigMcp, error: null },
      { id: 'd-big', type: 'dynamicToolCall', tool: 'dyn', contentItems: [{ type: 'text', text: `DYN_HEAD_${'D'.repeat(35_000)}_DYN_TAIL` }] },
    ],
  }], 'th-trunc');
  assert.match(steps[0].aggregatedOutput, /^CMD_HEAD_[\s\S]*\n\.\.\. \[truncated \d+ chars\] \.\.\.\n[\s\S]*_CMD_TAIL$/);
  assert.equal(steps[1].aggregatedOutput, 'ok');
  assert.match(steps[2].changes[0].diff, /^DIFF_HEAD_[\s\S]*_DIFF_TAIL$/);
  assert.equal(steps[2].changes[1].diff, 'small diff');
  assert.equal(typeof steps[3].result, 'string');
  assert.match(steps[3].result, /\[truncated \d+ chars\]/);
  assert.match(steps[4].contentItems[0].text, /\[truncated \d+ chars\]/);
});

test('Codex desktop thread/started publishes normalized local rows and skips hidden threads', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-live-start-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'local-project');
  const mock = await createMockCdpServer({
    onRpc: req => ({ result: { data: req.method === 'project/list' ? [{ id: 'app-p', name: 'Local', roots: [repo] }] : [] } }),
  });
  t.after(() => mock.close());
  const adapter = createCodexAdapter({ remoteDir: tmp, codexHome: tmp, config: { cdpPort: mock.port, autoReconnect: false } });
  t.after(() => adapter.close());
  const rows = [];
  adapter.onDelta(d => { if (d.kind === 'codex_summaries') rows.push(...d.data.changed); });
  await adapter.ensureStarted();
  await adapter.listProjects();
  const started = thread => mock.pushNotification('thread/started', { thread });
  started({ id: 'temp', ephemeral: true });
  started({ id: 'hidden', threadSource: 'ambient_suggestions' });
  started({ id: 'archived', archived: true });
  started({ id: 'draft' });
  started({ id: 'fresh', projectId: null, cwd: repo, name: 'New chat', status: { type: 'idle' } });
  const row = await pollUntil(() => rows.find(r => r.id === 'fresh'));
  assert.deepEqual(rows.map(r => r.id), ['draft', 'fresh']);
  assert.equal(rows[0].title, undefined);
  assert.equal(row.title, 'New chat');
  assert.equal(row.projectId, 'app-p');
  assert.equal(row.projectName, 'Local');
});

test('Sidebar project collapsed, visibleLimit, expandedMore, showMoreLabel & MutationObserver delta sync + global-state fallback', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-sidebar-proj-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  const { statePath } = seedCodexHomeSqlite(codexHome);
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const sdb = new DatabaseSync(statePath);
  try {
    sdb.prepare('INSERT INTO projects (id, name, metadata, position, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?)').run('proj-2', 'Beta Repo', '{}', 1, 1700000001000, 1700000011000);
    sdb.prepare('INSERT INTO projects (id, name, metadata, position, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?)').run('proj-3', 'Gamma', '{}', 2, 1700000002000, 1700000012000);
  } finally { sdb.close(); }

  const activeRoot = path.join(tmpDir, 'active-ws');
  fs.writeFileSync(path.join(codexHome, '.codex-global-state.json'), JSON.stringify({
    'active-workspace-roots': [activeRoot],
    'electron-owner-value:active-workspace-roots:acct-1': [activeRoot],
    'electron-owner-value:active-workspace-roots:acct-2': [path.join(tmpDir, 'other-ws')],
    'app-server-project-id-by-legacy-project-id-by-host': { local: { 'leg-1': 'proj-1', 'leg-3': 'proj-3' } },
    'electron-owner-atoms:acct-1': { 'sidebar-project-expanded-v1-codex:leg-1': false, 'sidebar-project-expanded-v1-codex:leg-3': true },
    'electron-owner-atoms:acct-2': { 'sidebar-project-expanded-v1-codex:leg-1': true, 'sidebar-project-expanded-v1-codex:leg-3': false, 'sidebar-project-expanded-v1-codex:extra': true },
    'electron-owner-atoms:signed-out': { 'sidebar-project-expanded-v1-codex:leg-1': true, 'sidebar-project-expanded-v1-codex:a': true, 'sidebar-project-expanded-v1-codex:b': true, 'sidebar-project-expanded-v1-codex:c': true },
  }), 'utf8');

  const df = createCodexDiskFallback({ codexHome });
  const gs = df.readGlobalState();
  assert.equal(gs.expandedByProjectId.get('proj-1'), false);
  assert.equal(gs.expandedByProjectId.get('leg-1'), false);
  const diskProjs = df.listProjects().projects;
  assert.equal(diskProjs.find((p) => p.id === 'proj-1')?.collapsed, true);
  assert.equal(diskProjs.find((p) => p.id === 'proj-3')?.collapsed, false);

  const liveRows = [{ id: 'proj-1', name: 'Alpha Repo', position: 0 }, { id: 'proj-2', name: 'Beta Repo', position: 1 }, { id: 'proj-3', name: 'Gamma', position: 2 }];
  let projectReads = 0;
  const mockCdp = await createMockCdpServer({
    onRpc: (req) => {
      if (req.method !== 'project/list') return { result: {} };
      projectReads++;
      return { result: { data: liveRows } };
    },
  });
  t.after(async () => mockCdp.close());
  vm.runInContext(`(() => {
    const mkNode = (attrs = {}, txt = '', h = 24, visible = true) => {
      const n = { attrs: { ...attrs }, textContent: txt, innerText: txt, style: {}, parentElement: null, children: [],
        hasAttribute: (k) => k in n.attrs, getAttribute: (k) => (k in n.attrs ? String(n.attrs[k]) : null),
        getClientRects: () => (visible ? [{ width: 100, height: h }] : []), getBoundingClientRect: () => ({ height: visible ? h : 0 }),
        contains: (c) => c === n || n.children.some((ch) => ch.contains(c)),
        closest: (sel) => { let cur = n; while (cur) { if ((sel.includes('project-row') && cur.hasAttribute('data-app-action-sidebar-project-row')) || (sel.includes('thread-id') && cur.hasAttribute('data-app-action-sidebar-thread-id'))) return cur; cur = cur.parentElement; } return null; },
        querySelectorAll: (sel) => { const out = []; const walk = (cur) => { for (const ch of cur.children) { if ((sel.includes('project-row') && ch.hasAttribute('data-app-action-sidebar-project-row')) || (sel.includes('thread-id') && ch.hasAttribute('data-app-action-sidebar-thread-id')) || (sel.includes('button') && ch.tagName === 'BUTTON')) out.push(ch); walk(ch); } }; walk(n); return out; } };
      return n;
    };
    const append = (p, c) => { c.parentElement = p; p.children.push(c); return c; };
    const sidebar = mkNode({ 'data-app-action-sidebar-scroll': '' });
    const g1 = append(sidebar, mkNode()), r1 = append(g1, mkNode({ 'data-app-action-sidebar-project-row': '', 'data-app-action-sidebar-project-id': 'leg-1', 'data-app-action-sidebar-project-label': 'Alpha Repo', 'data-app-action-sidebar-project-collapsed': 'false' }));
    for (let i = 0; i < 3; i += 1) append(g1, mkNode({ 'data-app-action-sidebar-thread-id': 'local:t1-' + i }));
    append(g1, mkNode({ 'data-app-action-sidebar-thread-id': 'local:t1-hid' }, '', 0, false));
    const b1 = append(g1, mkNode({}, '展开显示')); b1.tagName = 'BUTTON';
    const g2 = append(sidebar, mkNode()), r2 = append(g2, mkNode({ 'data-app-action-sidebar-project-row': '', 'data-app-action-sidebar-project-id': 'dom-unmapped', 'data-app-action-sidebar-project-label': 'beta repo', 'data-app-action-sidebar-project-collapsed': 'false' }));
    for (let i = 0; i < 10; i += 1) append(g2, mkNode({ 'data-app-action-sidebar-thread-id': 'local:t2-' + i }));
    const b2 = append(g2, mkNode({}, '收起')); b2.tagName = 'BUTTON';
    const g3 = append(sidebar, mkNode()); append(g3, mkNode({ 'data-app-action-sidebar-project-row': '', 'data-app-action-sidebar-project-id': 'proj-3', 'data-app-action-sidebar-project-label': 'Gamma', 'aria-expanded': 'false' }));
    window.__testSidebar = { sidebar, r1, b1, append, mkNode };
    const origQsa = document.querySelectorAll, origQs = document.querySelector;
    document.querySelector = (s) => (s.includes('sidebar-scroll') ? sidebar : origQs(s));
    document.querySelectorAll = (s) => (s.includes('project-row') ? sidebar.querySelectorAll(s) : origQsa(s));
    window.__obsState = { disconnected: false, cb: null };
    window.MutationObserver = class { constructor(cb) { window.__obsState.cb = cb; } observe() {} disconnect() { window.__obsState.disconnected = true; } };
  })()`, mockCdp.mainVm.ctx);

  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'r'), codexHome, config: { cdpPort: mockCdp.port, autoReconnect: false } });
  const deltas = [];
  adapter.onDelta((d) => deltas.push(d));
  await adapter.ensureStarted();
  await pollUntil(() => adapter.getStatus().lastProbeAtMs > 0);

  const liveProjs = (await adapter.listProjects()).projects;
  const lp1 = liveProjs.find((p) => p.id === 'proj-1');
  assert.deepEqual({ collapsed: lp1.collapsed, visibleLimit: lp1.visibleLimit, expandedMore: lp1.expandedMore, showMoreLabel: lp1.showMoreLabel, sidebarOrder: lp1.sidebarOrder },
    { collapsed: false, visibleLimit: 3, expandedMore: false, showMoreLabel: '展开显示', sidebarOrder: 0 });
  const lp2 = liveProjs.find((p) => p.id === 'proj-2');
  assert.deepEqual({ collapsed: lp2.collapsed, expandedMore: lp2.expandedMore, visibleLimit: lp2.visibleLimit, sidebarOrder: lp2.sidebarOrder },
    { collapsed: false, expandedMore: true, visibleLimit: undefined, sidebarOrder: 1 });
  assert.equal(liveProjs.find((p) => p.id === 'proj-3')?.collapsed, true);
  assert.equal(lp1.firstThreadId, 't1-0');
  // A new thread can displace the old first row without changing visibleCount.
  deltas.length = 0;
  vm.runInContext(`window.__testSidebar.r1.parentElement.children[1].attrs['data-app-action-sidebar-thread-id'] = 'local:new-chat'; window.__obsState.cb([]);`, mockCdp.mainVm.ctx);
  await pollUntil(() => deltas.some(d => d.kind === 'codex_projects' && d.data.projects.some(p => p.firstThreadId === 'new-chat')));
  const thrProjs = (await adapter.listThreads()).projects;
  assert.equal(thrProjs.find((p) => p.id === 'proj-1')?.visibleLimit, 3);
  assert.equal(thrProjs.find((p) => p.id === 'proj-2')?.expandedMore, true);

  deltas.length = 0;
  vm.runInContext(`window.__testSidebar.r1.attrs['data-app-action-sidebar-project-collapsed'] = 'true'; window.__obsState.cb([]);`, mockCdp.mainVm.ctx);
  const projDelta = await pollUntil(() => deltas.find((d) => d.kind === 'codex_projects'), { timeoutMs: 2000 });
  const dp1 = projDelta.data.projects.find((p) => p.id === 'proj-1');
  assert.equal(dp1.collapsed, true);
  assert.equal(dp1.visibleLimit, undefined);
  assert.equal(projectReads, 1, 'collapse should not refetch the project catalog');

  // A desktop-created project has no threads and uses a different DOM ID.
  liveRows.push({ id: 'app-4', name: 'New Empty Project', roots: ['C:/repo/new'] });
  vm.runInContext(`(() => {
    const { sidebar, append, mkNode } = window.__testSidebar;
    append(append(sidebar, mkNode()), mkNode({
      'data-app-action-sidebar-project-row': '', 'data-app-action-sidebar-project-id': 'leg-4',
      'data-app-action-sidebar-project-label': 'New Empty Project'
    }));
    window.__obsState.cb([]);
  })()`, mockCdp.mainVm.ctx);
  const added = await pollUntil(() => deltas.find(d => d.kind === 'codex_projects' && d.data.projects.some(p => p.id === 'app-4')));
  assert.equal(added.data.projects.find(p => p.id === 'app-4').sidebarOrder, 3);
  assert.ok((await adapter.listThreads()).projects.some(p => p.id === 'app-4'));

  deltas.length = 0;
  liveRows.pop();
  vm.runInContext('window.__testSidebar.sidebar.children.pop(); window.__obsState.cb([]);', mockCdp.mainVm.ctx);
  await pollUntil(() => deltas.some(d => d.kind === 'codex_projects' && d.data.projects.length === 3));
  assert.equal(projectReads, 3);
  assert.ok(!(await adapter.listThreads()).projects.some(p => p.id === 'app-4'));
  await adapter.close();
  assert.equal(vm.runInContext('window.__obsState.disconnected', mockCdp.mainVm.ctx), true);
});

test('Port cache hits skip discoverer PowerShell scan, cold ensureStarted unblocks probeCapabilities, warm ensureStarted returns <1ms without re-probing, and autoStart prewarms caches', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-switch-opt-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  const remoteDir = path.join(tmpDir, 'remote');
  seedCodexHomeSqlite(codexHome);

  let rpcCounts = { accountRead: 0, modelList: 0, collabList: 0, projectList: 0, threadList: 0 };
  let delayProbe = true;
  const mockCdp = await createMockCdpServer({
    onRpc: async (req) => {
      if (req.method === 'account/read') {
        rpcCounts.accountRead += 1;
        if (delayProbe) await new Promise((r) => setTimeout(r, 120));
        return { result: { account: { planType: 'pro' } } };
      }
      if (req.method === 'model/list') {
        rpcCounts.modelList += 1;
        if (delayProbe) await new Promise((r) => setTimeout(r, 120));
        return { result: { data: [{ id: 'gpt-5.4', model: 'gpt-5.4', displayName: 'GPT-5.4', isDefault: true }] } };
      }
      if (req.method === 'collaborationMode/list') {
        rpcCounts.collabList += 1;
        return { result: { data: [] } };
      }
      if (req.method === 'project/list') {
        rpcCounts.projectList += 1;
        return { result: { data: [{ id: 'proj-1', name: 'Alpha Repo', roots: [{ path: path.join(tmpDir, 'alpha') }], position: 0 }] } };
      }
      if (req.method === 'thread/list') {
        rpcCounts.threadList += 1;
        return {
          result: {
            data: [{ id: 'th-1', title: 'Fast Thread', cwd: path.join(tmpDir, 'alpha'), projectId: 'proj-1', status: { type: 'idle' } }],
            nextCursor: null,
          },
        };
      }
      return { result: {} };
    },
  });
  t.after(async () => { await mockCdp.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

  // 1. First discoverCodexCdpPort hits execFileImpl and persists codex-cdp-port.json; second skips execFileImpl via 600ms /json/version fetch
  let execCalls = 0;
  const fakeExec = (_bin, _args, _opts, cb) => {
    execCalls += 1;
    cb(null, JSON.stringify([{
      ProcessId: 4242,
      ExecutablePath: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0\\app\\ChatGPT.exe',
      CommandLine: `"ChatGPT.exe" --remote-debugging-port=${mockCdp.port}`,
    }]));
  };
  const d1 = await discoverCodexCdpPort({ platform: 'win32', remoteDir, env: {}, execFileImpl: fakeExec });
  assert.equal(d1.port, mockCdp.port);
  assert.equal(d1.source, 'process');
  assert.equal(execCalls, 1);
  const cacheFile = path.join(remoteDir, 'codex-cdp-port.json');
  assert.equal(fs.existsSync(cacheFile), true);
  assert.equal(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).port, mockCdp.port);

  const d2 = await discoverCodexCdpPort({ platform: 'win32', remoteDir, env: {}, execFileImpl: fakeExec });
  assert.equal(d2.port, mockCdp.port);
  assert.equal(d2.source, 'cache');
  assert.equal(execCalls, 1, 'cached port must skip PowerShell discoverer');

  // 2. Cold ensureStarted returns ready before 120ms background probeCapabilities finishes; listThreads runs projects+threads in parallel without blocking on inspectDesktopUi
  const adapter = createCodexAdapter({
    remoteDir,
    codexHome,
    execFileImpl: fakeExec,
    config: { mode: 'cdp', autoReconnect: false },
  });
  t.after(async () => adapter.close());

  const tCold = performance.now();
  const st1 = await adapter.ensureStarted();
  const coldElapsedMs = performance.now() - tCold;
  assert.equal(st1.state, 'ready');
  assert.equal(st1.hostAttached, true);
  assert.equal(st1.cdpPort, mockCdp.port);
  assert.equal(execCalls, 1, 'adapter cold attach must use cached port and skip execFileImpl');
  assert.ok(coldElapsedMs < 110, `ensureStarted must not block on 120ms probeCapabilities (took ${Math.round(coldElapsedMs)}ms)`);

  // listThreads runs while inspectDesktopUi isn't awaited and brings projects + threads + hostAttached + status
  const listRes = await adapter.listThreads({ limit: 50 });
  assert.equal(listRes.ok, true);
  assert.equal(listRes.hostAttached, true);
  assert.equal(listRes.status.state, 'ready');
  assert.equal(listRes.projects.length, 1);
  assert.equal(listRes.threads.length, 1);

  // Wait for background probeCapabilities to finish, then verify warm ensureStarted() returns immediately without re-probing
  await pollUntil(() => adapter.getStatus().lastProbeAtMs > 0);
  delayProbe = false;
  const beforeWarm = { ...rpcCounts };
  const tWarm = performance.now();
  const st2 = await adapter.ensureStarted();
  const warmElapsedMs = performance.now() - tWarm;
  assert.equal(st2.state, 'ready');
  assert.ok(st2.lastProbeAtMs > 0);
  assert.ok(warmElapsedMs < 20, `warm ensureStarted must return immediately (took ${Math.round(warmElapsedMs)}ms)`);
  assert.equal(rpcCounts.accountRead, beforeWarm.accountRead);
  assert.equal(rpcCounts.modelList, beforeWarm.modelList);
  assert.equal(rpcCounts.collabList, beforeWarm.collabList);

  // 3. autoStart: true prewarms listProjects + listThreads({ limit: 50 }) in background
  const prewarmRpcBefore = { ...rpcCounts };
  const autoAdapter = createCodexAdapter({
    remoteDir: path.join(tmpDir, 'remote-auto'),
    codexHome,
    config: { mode: 'cdp', cdpPort: mockCdp.port, autoStart: true, autoReconnect: false },
  });
  t.after(async () => autoAdapter.close());
  await autoAdapter.ensureStarted();
  await pollUntil(() => rpcCounts.projectList > prewarmRpcBefore.projectList && rpcCounts.threadList > prewarmRpcBefore.threadList);
  await pollUntil(() => autoAdapter.getStatus().lastProbeAtMs > 0);
});

test('codex.project.state RBAC, param validation, appServerId->legacyProjectId mapping, codex_projects delta & tap setSidebarProjectState', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-proj-state-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  seedCodexHomeSqlite(codexHome);
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const activeRoot = path.join(codexHome, 'proj-alpha');
  fs.writeFileSync(path.join(codexHome, '.codex-global-state.json'), JSON.stringify({
    'active-workspace-roots': [activeRoot],
    'electron-owner-value:active-workspace-roots:acct-1': [activeRoot],
    'app-server-project-id-by-legacy-project-id-by-host': { local: { 'leg-1': 'proj-1' } },
    'electron-owner-atoms:acct-1': { 'sidebar-project-expanded-v1-codex:leg-1': true },
  }), 'utf8');

  const mockCdp = await createMockCdpServer({
    onRpc: (req) => (req.method === 'project/list'
      ? { result: { data: [{ id: 'proj-1', name: 'Alpha Repo', position: 0 }, { id: 'proj-2', name: 'Beta Repo', position: 1 }] } }
      : { result: {} }),
  });
  t.after(async () => mockCdp.close());

  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'r'), codexHome, config: { cdpPort: mockCdp.port, autoReconnect: false } });
  t.after(async () => adapter.close());
  const deltas = [];
  adapter.onDelta((d) => deltas.push(d));
  await adapter.ensureStarted();
  await pollUntil(() => adapter.getStatus().lastProbeAtMs > 0);

  vm.runInContext(`(() => {
    const clicks = { row1: 0, more1: 0, less1: 0 };
    const mkNode = (attrs = {}, txt = '', h = 24, visible = true) => {
      const n = { attrs: { ...attrs }, textContent: txt, innerText: txt, style: {}, parentElement: null, children: [],
        _vis: visible,
        hasAttribute: (k) => k in n.attrs, getAttribute: (k) => (k in n.attrs ? String(n.attrs[k]) : null),
        getClientRects: () => (n._vis ? [{ width: 100, height: h }] : []), getBoundingClientRect: () => ({ height: n._vis ? h : 0 }),
        contains: (c) => c === n || n.children.some((ch) => ch.contains(c)),
        closest: (sel) => { let cur = n; while (cur) { if ((sel.includes('project-row') && cur.hasAttribute('data-app-action-sidebar-project-row')) || (sel.includes('thread-id') && cur.hasAttribute('data-app-action-sidebar-thread-id'))) return cur; cur = cur.parentElement; } return null; },
        querySelectorAll: (sel) => { const out = []; const walk = (cur) => { for (const ch of cur.children) { if ((sel.includes('project-row') && ch.hasAttribute('data-app-action-sidebar-project-row')) || (sel.includes('thread-id') && ch.hasAttribute('data-app-action-sidebar-thread-id')) || (sel.includes('button') && ch.tagName === 'BUTTON')) out.push(ch); walk(ch); } }; walk(n); return out; } };
      return n;
    };
    const append = (p, c) => { c.parentElement = p; p.children.push(c); return c; };
    const sidebar = mkNode({ 'data-app-action-sidebar-scroll': '' });
    const g1 = append(sidebar, mkNode());
    const r1 = append(g1, mkNode({ 'data-app-action-sidebar-project-row': '', 'data-app-action-sidebar-project-id': 'leg-1', 'data-app-action-sidebar-project-label': 'Alpha Repo', 'data-app-action-sidebar-project-collapsed': 'false' }));
    const t1 = append(g1, mkNode({ 'data-app-action-sidebar-thread-id': 'local:t1' }));
    const bMore = append(g1, mkNode({}, '展开显示', 24, true)); bMore.tagName = 'BUTTON';
    const bLess = append(g1, mkNode({}, '收起', 24, false)); bLess.tagName = 'BUTTON';
    const syncVis = () => {
      const col = r1.attrs['data-app-action-sidebar-project-collapsed'] === 'true';
      t1._vis = !col;
      bMore._vis = !col && !window.__expandedMore1;
      bLess._vis = !col && Boolean(window.__expandedMore1);
    };
    window.__expandedMore1 = false;
    r1.click = () => { clicks.row1 += 1; r1.attrs['data-app-action-sidebar-project-collapsed'] = r1.attrs['data-app-action-sidebar-project-collapsed'] === 'true' ? 'false' : 'true'; syncVis(); };
    bMore.click = () => { clicks.more1 += 1; window.__expandedMore1 = true; syncVis(); };
    bLess.click = () => { clicks.less1 += 1; window.__expandedMore1 = false; syncVis(); };
    window.__projStateTest = { clicks, r1 };
    const origQsa = document.querySelectorAll, origQs = document.querySelector;
    document.querySelector = (s) => (s.includes('sidebar-scroll') ? sidebar : origQs(s));
    document.querySelectorAll = (s) => (s.includes('project-row') ? sidebar.querySelectorAll(s) : origQsa(s));
  })()`, mockCdp.mainVm.ctx);

  // 1. Direct tap-script setSidebarProjectState behavior
  const tapCollapse = vm.runInContext(`window.__agyCodexTap.setSidebarProjectState({ projectId: 'proj-1', legacyProjectId: 'leg-1', collapsed: true })`, mockCdp.mainVm.ctx);
  assert.equal(tapCollapse.ok, true);
  assert.equal(tapCollapse.matched, true);
  assert.equal(tapCollapse.domProjectId, 'leg-1');
  assert.equal(tapCollapse.clickedCollapse, true);
  assert.equal(tapCollapse.usedAtomFallback, false);
  assert.equal(tapCollapse.sidebarProjects[0].collapsed, true);
  assert.equal(mockCdp.mainVm.viewMessages.some((m) => m.type === 'persisted-atom-update' && m.key.startsWith('sidebar-project-expanded-v1-codex:')), false);

  // Idempotent when already in target state
  const tapCollapseAgain = vm.runInContext(`window.__agyCodexTap.setSidebarProjectState({ projectId: 'proj-1', legacyProjectId: 'leg-1', collapsed: true })`, mockCdp.mainVm.ctx);
  assert.equal(tapCollapseAgain.clickedCollapse, false);
  assert.equal(vm.runInContext('window.__projStateTest.clicks.row1', mockCdp.mainVm.ctx), 1);

  // Label fallback + expandedMore true/false
  const tapExpandMore = vm.runInContext(`window.__agyCodexTap.setSidebarProjectState({ label: 'alpha repo', collapsed: false, expandedMore: true })`, mockCdp.mainVm.ctx);
  assert.equal(tapExpandMore.matched, true);
  assert.equal(tapExpandMore.clickedCollapse, true);
  assert.equal(tapExpandMore.clickedMore, true);
  assert.equal(tapExpandMore.sidebarProjects[0].hasShowLess, true);
  const tapShowLess = vm.runInContext(`window.__agyCodexTap.setSidebarProjectState({ projectId: 'proj-1', legacyProjectId: 'leg-1', expandedMore: false })`, mockCdp.mainVm.ctx);
  assert.equal(tapShowLess.clickedMore, true);
  assert.equal(tapShowLess.sidebarProjects[0].hasShowMore, true);

  // Absent DOM row falls back to syncPersistedAtom
  const tapAbsent = vm.runInContext(`window.__agyCodexTap.setSidebarProjectState({ projectId: 'proj-2', legacyProjectId: 'leg-missing', collapsed: true })`, mockCdp.mainVm.ctx);
  assert.equal(tapAbsent.matched, false);
  assert.equal(tapAbsent.usedAtomFallback, true);
  assert.ok(mockCdp.mainVm.viewMessages.some((m) => m.type === 'persisted-atom-update' && m.key === 'sidebar-project-expanded-v1-codex:leg-missing' && m.value === false));

  // 2. RPC handler RBAC + validation + adapter appServerId->legacyProjectId + codex_projects delta
  const handler = createCodexRpcHandler({ codexAdapter: adapter });
  t.after(() => handler.close());
  assert.equal(isCodexMethod('codex.project.state'), true);
  assert.equal(CODEX_WRITE_METHODS.has('codex.project.state'), true);

  const obsRes = await handler.handle('codex.project.state', { projectId: 'proj-1', collapsed: true }, { device: { deviceId: 'd1', role: 'observe' } });
  assert.equal(obsRes.ok, false);
  assert.equal(obsRes.error, 'forbidden_role_observe');

  assert.equal((await handler.handle('codex.project.state', { collapsed: true }, { device: { deviceId: 'd2', role: 'steer' } })).error, 'project_id_or_label_required');
  assert.equal((await handler.handle('codex.project.state', { projectId: 'proj-1' }, { device: { deviceId: 'd2', role: 'steer' } })).error, 'invalid_project_state_patch');
  assert.equal((await handler.handle('codex.project.state', { projectId: 'proj-1', collapsed: 'yes' }, { device: { deviceId: 'd2', role: 'steer' } })).error, 'invalid_collapsed');
  assert.equal((await handler.handle('codex.project.state', { projectId: 'proj-1', expandedMore: 1 }, { device: { deviceId: 'd2', role: 'steer' } })).error, 'invalid_expanded_more');
  assert.equal((await handler.handle('codex.project.state', { projectId: 'bad id!', collapsed: true }, { device: { deviceId: 'd2', role: 'steer' } })).error, 'invalid_project_id');

  const origSetSidebar = adapter._cdp.setSidebarProjectState;
  const spyCalls = [];
  adapter._cdp.setSidebarProjectState = async (payload) => { spyCalls.push(payload); return origSetSidebar(payload); };
  deltas.length = 0;

  const steerRes = await handler.handle('codex.project.state', { projectId: 'proj-1', collapsed: true }, { device: { deviceId: 'd2', role: 'steer' } });
  assert.equal(steerRes.ok, true);
  assert.equal(steerRes.result.matched, true);
  assert.equal(steerRes.result.collapsed, true);
  assert.equal(spyCalls.length, 1);
  assert.equal(spyCalls[0].projectId, 'proj-1');
  assert.equal(spyCalls[0].legacyProjectId, 'leg-1');
  assert.equal(spyCalls[0].label, 'Alpha Repo');
  assert.equal(spyCalls[0].collapsed, true);

  const projDelta = deltas.find((d) => d.kind === 'codex_projects');
  assert.ok(projDelta, 'expected codex_projects delta');
  assert.equal(projDelta.data.projects.find((p) => p.id === 'proj-1')?.collapsed, true);
  assert.equal(steerRes.result.projects.find((p) => p.id === 'proj-1')?.collapsed, true);
});

test('setProjectSidebarState polls inspectDesktopUi for async visibleCount updates (5 -> 15 -> end hasShowMore:false) and collapse resets to 5', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-staged-exp-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  seedCodexHomeSqlite(codexHome);
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const activeRoot = path.join(codexHome, 'proj-alpha');
  fs.writeFileSync(path.join(codexHome, '.codex-global-state.json'), JSON.stringify({
    'active-workspace-roots': [activeRoot],
    'electron-owner-value:active-workspace-roots:acct-1': [activeRoot],
    'app-server-project-id-by-legacy-project-id-by-host': { local: { 'leg-1': 'proj-1' } },
  }), 'utf8');

  const mockCdp = await createMockCdpServer({
    onRpc: (req) => (req.method === 'project/list'
      ? { result: { data: [{ id: 'proj-1', name: 'Alpha Repo', position: 0 }] } }
      : { result: {} }),
  });
  t.after(async () => mockCdp.close());

  vm.runInContext(`(() => {
    const mkNode = (attrs = {}, txt = '', h = 24, visible = true) => {
      const n = { attrs: { ...attrs }, textContent: txt, innerText: txt, style: {}, parentElement: null, children: [],
        _vis: visible,
        hasAttribute: (k) => k in n.attrs, getAttribute: (k) => (k in n.attrs ? String(n.attrs[k]) : null),
        getClientRects: () => (n._vis ? [{ width: 100, height: h }] : []), getBoundingClientRect: () => ({ height: n._vis ? h : 0 }),
        contains: (c) => c === n || n.children.some((ch) => ch.contains(c)),
        closest: (sel) => { let cur = n; while (cur) { if ((sel.includes('project-row') && cur.hasAttribute('data-app-action-sidebar-project-row')) || (sel.includes('thread-id') && cur.hasAttribute('data-app-action-sidebar-thread-id'))) return cur; cur = cur.parentElement; } return null; },
        querySelectorAll: (sel) => { const out = []; const walk = (cur) => { for (const ch of cur.children) { if ((sel.includes('project-row') && ch.hasAttribute('data-app-action-sidebar-project-row')) || (sel.includes('thread-id') && ch.hasAttribute('data-app-action-sidebar-thread-id')) || (sel.includes('button') && ch.tagName === 'BUTTON')) out.push(ch); walk(ch); } }; walk(n); return out; } };
      return n;
    };
    const append = (p, c) => { c.parentElement = p; p.children.push(c); return c; };
    const sidebar = mkNode({ 'data-app-action-sidebar-scroll': '' });
    const g1 = append(sidebar, mkNode());
    const r1 = append(g1, mkNode({ 'data-app-action-sidebar-project-row': '', 'data-app-action-sidebar-project-id': 'leg-1', 'data-app-action-sidebar-project-label': 'Alpha Repo', 'data-app-action-sidebar-project-collapsed': 'false' }));
    const threads = [];
    for (let i = 0; i < 20; i += 1) threads.push(append(g1, mkNode({ 'data-app-action-sidebar-thread-id': 'local:t-' + i }, '', 24, i < 5)));
    const bMore = append(g1, mkNode({}, '展开显示', 24, true)); bMore.tagName = 'BUTTON';
    let shown = 5;
    const syncDom = () => {
      const col = r1.attrs['data-app-action-sidebar-project-collapsed'] === 'true';
      for (let i = 0; i < threads.length; i += 1) threads[i]._vis = !col && i < shown;
      bMore._vis = !col && shown < threads.length;
    };
    r1.click = () => {
      const nextCol = r1.attrs['data-app-action-sidebar-project-collapsed'] !== 'true';
      r1.attrs['data-app-action-sidebar-project-collapsed'] = nextCol ? 'true' : 'false';
      if (nextCol) shown = 5;
      syncDom();
    };
    bMore.click = () => {
      setTimeout(() => { shown = Math.min(threads.length, shown + 10); syncDom(); }, 110);
    };
    const origQsa = document.querySelectorAll, origQs = document.querySelector;
    document.querySelector = (s) => (s.includes('sidebar-scroll') ? sidebar : origQs(s));
    document.querySelectorAll = (s) => (s.includes('project-row') ? sidebar.querySelectorAll(s) : origQsa(s));
  })()`, mockCdp.mainVm.ctx);

  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'r'), codexHome, config: { cdpPort: mockCdp.port, autoReconnect: false } });
  t.after(async () => adapter.close());
  const deltas = [];
  adapter.onDelta((d) => deltas.push(d));
  await adapter.ensureStarted();
  await pollUntil(() => adapter.getStatus().lastProbeAtMs > 0);

  const initProjs = (await adapter.listProjects()).projects;
  const pInit = initProjs.find((p) => p.id === 'proj-1');
  assert.equal(pInit.visibleLimit, 5);
  assert.equal(pInit.hasShowMore, true);
  assert.equal(pInit.hasShowLess, false);
  assert.equal(pInit.expandedMore, false);

  const handler = createCodexRpcHandler({ codexAdapter: adapter });
  t.after(() => handler.close());

  // Click #1: 5 -> 15 (async 110ms DOM render -> polling catches 15 before emitting codex_projects)
  deltas.length = 0;
  const r1 = await handler.handle('codex.project.state', { projectId: 'proj-1', expandedMore: true }, { device: { deviceId: 'd2', role: 'steer' } });
  assert.equal(r1.ok, true);
  const pStep1 = r1.result.projects.find((p) => p.id === 'proj-1');
  assert.equal(pStep1.visibleLimit, 15);
  assert.equal(pStep1.hasShowMore, true);
  assert.equal(pStep1.expandedMore, false);
  assert.equal(deltas.find((d) => d.kind === 'codex_projects')?.data?.projects?.find((p) => p.id === 'proj-1')?.visibleLimit, 15);

  // Click #2: 15 -> 20 (all visible, hasShowMore: false, visibleLimit omitted, expandedMore: true)
  deltas.length = 0;
  const r2 = await handler.handle('codex.project.state', { projectId: 'proj-1', expandedMore: true }, { device: { deviceId: 'd2', role: 'steer' } });
  assert.equal(r2.ok, true);
  const pStep2 = r2.result.projects.find((p) => p.id === 'proj-1');
  assert.equal(pStep2.visibleLimit, undefined);
  assert.equal(pStep2.hasShowMore, false);
  assert.equal(pStep2.hasShowLess, false);
  assert.equal(pStep2.expandedMore, true);
  const d2 = deltas.find((d) => d.kind === 'codex_projects')?.data?.projects?.find((p) => p.id === 'proj-1');
  assert.equal(d2.hasShowMore, false);
  assert.equal(d2.visibleLimit, undefined);

  // Collapse -> hasShowMore:false & visibleLimit omitted; Expand -> resets back to 5
  const rCol = await handler.handle('codex.project.state', { projectId: 'proj-1', collapsed: true }, { device: { deviceId: 'd2', role: 'steer' } });
  const pCol = rCol.result.projects.find((p) => p.id === 'proj-1');
  assert.equal(pCol.collapsed, true);
  assert.equal(pCol.hasShowMore, false);
  assert.equal(pCol.visibleLimit, undefined);

  const rExp = await handler.handle('codex.project.state', { projectId: 'proj-1', collapsed: false }, { device: { deviceId: 'd2', role: 'steer' } });
  const pExp = rExp.result.projects.find((p) => p.id === 'proj-1');
  assert.equal(pExp.collapsed, false);
  assert.equal(pExp.visibleLimit, 5);
  assert.equal(pExp.hasShowMore, true);
});
