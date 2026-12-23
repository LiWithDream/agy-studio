import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHubClient } from '../../core/daemon/services/hub-client-service.mjs';
import { resolveWin32SpannercgScript } from '../../core/hub/graph-service.mjs';
import { createHubServer, createHubTokenEntry, revokeHubToken } from '../../core/hub/server.mjs';
import { runHubCli } from '../../studio/hub-cli.mjs';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function commandExists(cmd) {
  try {
    execFileSync(cmd, ['--version'], { stdio: 'ignore', timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

test('Private-Cloud Hub enforces Bearer auth, scopes, device anti-spoofing, and rejects remote graph writes', async (t) => {
  const tmp = makeTmpDir('agy-hub-auth-');
  const dataDir = path.join(tmp, 'hub-data');
  const server = await createHubServer({ dataDir, host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const tokA = createHubTokenEntry({ dataDir, deviceId: 'mac-m4', scopes: ['memory:write', 'memory:read', 'graph:read'] });
  const tokReadOnly = createHubTokenEntry({ dataDir, deviceId: 'reader-1', scopes: ['memory:read'] });

  const healthRes = await fetch(`${server.url}/health`);
  assert.equal(healthRes.status, 200);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.ok, true);

  const unauthRes = await fetch(`${server.url}/graph/repos`);
  assert.equal(unauthRes.status, 401);

  const spoofRes = await fetch(`${server.url}/memory/ingest`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${tokA.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      deviceId: 'home-5080',
      projectId: 'liwithdream/agy-studio',
      events: [{ eventId: 'e1', conversationId: 'conv_1001', step: 1, kind: 'answer', sourceSeq: 1, body: 'hi' }],
    }),
  });
  assert.equal(spoofRes.status, 403);
  assert.equal((await spoofRes.json()).error, 'device_mismatch');

  const clientRO = createHubClient({ baseUrl: server.url, token: tokReadOnly.token, deviceId: 'reader-1', stateDir: path.join(tmp, 'ro') });
  const forbiddenWrite = await clientRO.enqueueHistoryEvents('liwithdream/agy-studio', [
    { eventId: 'e2', conversationId: 'conv_1001', step: 1, kind: 'answer', sourceSeq: 1, body: 'hi' },
  ]);
  assert.equal(forbiddenWrite.ok, true);
  const flushRO = await clientRO.flushOutbox();
  assert.equal(flushRO.ok, false);
  assert.equal(flushRO.status, 403);

  const remoteWriteGraph = await fetch(`${server.url}/graph/index`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${tokA.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ repoId: 'liwithdream/agy-studio' }),
  });
  assert.equal(remoteWriteGraph.status, 404);

  const revoked = revokeHubToken({ dataDir, tokenId: tokReadOnly.id });
  assert.equal(revoked.revoked, 1);
  const afterRevoke = await fetch(`${server.url}/memory/search`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${tokReadOnly.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectId: 'liwithdream/agy-studio', query: 'hi' }),
  });
  assert.equal(afterRevoke.status, 401);
});

test('Private-Cloud Hub handles cross-device history, watermarks, non-resurrecting tombstones, offline outbox, CAS anchors & ledger', async (t) => {
  const tmp = makeTmpDir('agy-hub-flow-');
  const dataDir = path.join(tmp, 'hub-data');
  const stateMac = path.join(tmp, 'state-mac');
  const stateWin = path.join(tmp, 'state-win');
  fs.mkdirSync(stateMac, { recursive: true });
  fs.mkdirSync(stateWin, { recursive: true });

  let server = await createHubServer({ dataDir, host: '127.0.0.1', port: 0 });
  const closeCurrent = async () => { await server?.close(); };
  t.after(async () => {
    await closeCurrent();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const tokMac = createHubTokenEntry({ dataDir, deviceId: 'mac-m4' });
  const tokWin = createHubTokenEntry({ dataDir, deviceId: 'home-5080' });

  let clientMac = createHubClient({ baseUrl: server.url, token: tokMac.token, deviceId: 'mac-m4', stateDir: stateMac });
  let clientWin = createHubClient({ baseUrl: server.url, token: tokWin.token, deviceId: 'home-5080', stateDir: stateWin });

  const secret = ['sk', 'prod', 'HUBSECRET1234567890ABCD'].join('-');
  assert.equal(clientMac.enqueueHistoryEvents('liwithdream/agy-studio', [
    { eventId: 'mac-1', conversationId: 'conv_cross_1', step: 1, kind: 'prompt', sourceSeq: 1, body: `Check auth with ${secret}`, ts: 1798000001000 },
    { eventId: 'mac-2', conversationId: 'conv_cross_1', step: 2, kind: 'answer', sourceSeq: 2, body: 'Fixed cross-device token isolation bug', ts: 1798000002000 },
  ]).ok, true);
  assert.equal((await clientMac.flushOutbox()).flushed, 2);

  assert.equal(clientWin.enqueueHistoryEvents('liwithdream/agy-studio', [
    { eventId: 'win-1', conversationId: 'conv_cross_1', step: 3, kind: 'tool_result', sourceSeq: 1, body: 'win32 PowerShell service check verified clean', ts: 1798000003000 },
  ]).ok, true);
  assert.equal((await clientWin.flushOutbox()).flushed, 1);

  const searchRes = await clientMac.searchHistory({ projectId: 'liwithdream/agy-studio', query: 'cross-device' });
  assert.equal(searchRes.ok, true);
  assert.equal(searchRes.items.length >= 1, true);
  assert.equal(searchRes.watermarks.length, 2);

  const readRes = await clientWin.readHistory({ projectId: 'liwithdream/agy-studio', conversationId: 'conv_cross_1' });
  assert.equal(readRes.ok, true);
  assert.equal(readRes.items.length, 3);
  assert.equal(readRes.items[0].body.includes(secret), false);

  // Higher-seq upsert after tombstone must NOT resurrect deleted history
  clientMac.enqueueHistoryEvents('liwithdream/agy-studio', [
    { eventId: 'mac-2', conversationId: 'conv_cross_1', step: 2, kind: 'answer', operation: 'tombstone', sourceSeq: 5, body: '' },
  ]);
  await clientMac.flushOutbox();
  clientMac.enqueueHistoryEvents('liwithdream/agy-studio', [
    { eventId: 'mac-2', conversationId: 'conv_cross_1', step: 2, kind: 'answer', operation: 'upsert', sourceSeq: 3, body: 'stale zombie resurrection' },
    { eventId: 'mac-2', conversationId: 'conv_cross_1', step: 2, kind: 'answer', operation: 'upsert', sourceSeq: 6, body: 'higher seq phoenix resurrection' },
  ]);
  await clientMac.flushOutbox();
  const afterTombstoneOld = await clientMac.searchHistory({ projectId: 'liwithdream/agy-studio', query: 'isolation' });
  const afterTombstoneNew = await clientMac.searchHistory({ projectId: 'liwithdream/agy-studio', query: 'phoenix' });
  const readAfterTombstone = await clientMac.readHistory({ projectId: 'liwithdream/agy-studio', conversationId: 'conv_cross_1' });
  assert.equal(afterTombstoneOld.items.length, 0);
  assert.equal(afterTombstoneNew.items.length, 0);
  assert.equal(readAfterTombstone.items.some((ev) => ev.eventId === 'mac-2'), false);

  // Offline queue buffering -> restart Hub -> drain cleanly
  const portUsed = server.port;
  await server.close();
  server = null;

  clientMac.enqueueHistoryEvents('liwithdream/agy-studio', [
    { eventId: 'mac-offline-1', conversationId: 'conv_cross_1', step: 4, kind: 'answer', sourceSeq: 6, body: 'offline buffered telemetry note', ts: 1798000004000 },
  ]);
  const offlineFlush = await clientMac.flushOutbox();
  assert.equal(offlineFlush.ok, false);
  assert.equal(offlineFlush.offline, true);
  assert.equal(clientMac.getOutboxStats().totalQueued, 1);

  server = await createHubServer({ dataDir, host: '127.0.0.1', port: portUsed });
  clientMac = createHubClient({ baseUrl: server.url, token: tokMac.token, deviceId: 'mac-m4', stateDir: stateMac });
  clientWin = createHubClient({ baseUrl: server.url, token: tokWin.token, deviceId: 'home-5080', stateDir: stateWin });

  const onlineFlush = await clientMac.flushOutbox();
  assert.equal(onlineFlush.ok, true);
  assert.equal(onlineFlush.flushed, 1);
  assert.equal(clientMac.getOutboxStats().totalQueued, 0);
  const offlineHit = await clientWin.searchHistory({ projectId: 'liwithdream/agy-studio', query: 'offline buffered' });
  assert.equal(offlineHit.items.length, 1);

  // CAS Anchor Handoff
  const lease1 = await clientMac.handoffAnchors({
    projectId: 'liwithdream/agy-studio',
    conversationId: 'conv_cross_1',
    toDeviceId: 'mac-m4',
    expectedRevision: 0,
    anchors: [{ kind: 'veto', text: 'Never skip win32 check before main merge' }],
  });
  assert.equal(lease1.ok, true);
  assert.equal(lease1.lease.revision, 1);

  const lease2 = await clientWin.handoffAnchors({
    projectId: 'liwithdream/agy-studio',
    conversationId: 'conv_cross_1',
    toDeviceId: 'home-5080',
    expectedRevision: 1,
    anchors: [{ kind: 'veto', text: 'Never skip win32 check before main merge' }],
  });
  assert.equal(lease2.ok, true);
  assert.equal(lease2.lease.revision, 2);
  assert.equal(lease2.lease.ownerDeviceId, 'home-5080');

  const staleMac = await clientMac.handoffAnchors({
    projectId: 'liwithdream/agy-studio',
    conversationId: 'conv_cross_1',
    toDeviceId: 'mac-m4',
    expectedRevision: 1,
    anchors: [],
  });
  assert.equal(staleMac.ok, false);
  assert.equal(staleMac.conflict, true);
  assert.equal(staleMac.current.ownerDeviceId, 'home-5080');
  assert.equal(staleMac.current.revision, 2);

  // Cross-device anchor handoff MUST reject spoofing toDeviceId != token.deviceId
  const spoofAnchor = await clientMac.handoffAnchors({
    projectId: 'liwithdream/agy-studio',
    conversationId: 'conv_cross_1',
    toDeviceId: 'home-5080',
    expectedRevision: 2,
    anchors: [{ kind: 'veto', text: 'spoofed owner' }],
  });
  assert.equal(spoofAnchor.ok, false);
  assert.equal(spoofAnchor.status, 403);
  const leaseCheck = await clientWin.getAnchorLease({ projectId: 'liwithdream/agy-studio', conversationId: 'conv_cross_1' });
  assert.equal(leaseCheck.lease.ownerDeviceId, 'home-5080');
  assert.equal(leaseCheck.lease.revision, 2);

  // Verification Ledger
  const macRec = await clientMac.recordVerification({
    projectId: 'liwithdream/agy-studio',
    commitSha: '1111aaaa2222bbbb',
    branch: 'dev',
    platform: 'darwin',
    command: 'npm run test:invariants',
    status: 'pass',
    summary: '38/38 pass',
  });
  assert.equal(macRec.ok, true);

  const statusSameCommit = await clientWin.queryVerifications({
    projectId: 'liwithdream/agy-studio',
    commitSha: '1111aaaa2222bbbb',
  });
  assert.equal(statusSameCommit.latestByPlatform.darwin.status, 'pass');
  assert.equal(statusSameCommit.latestByPlatform.darwin.stale, false);
  assert.equal(statusSameCommit.missingPlatforms.includes('win32'), true);

  const statusNewerCommit = await clientWin.queryVerifications({
    projectId: 'liwithdream/agy-studio',
    commitSha: '3333cccc4444dddd',
  });
  assert.equal(statusNewerCommit.latestByPlatform.darwin.stale, true);
});

test('Private-Cloud Hub code graph proxy detects commit/dirty drift, hides server paths, and passes real spannercg E3 CLI flow', async (t) => {
  const tmp = makeTmpDir('agy-hub-graph-');
  const dataDir = path.join(tmp, 'hub-data');
  const stateCli = path.join(tmp, 'state-cli');
  const repoDir = path.join(tmp, 'sample-repo');
  fs.mkdirSync(stateCli, { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });

  fs.writeFileSync(
    path.join(repoDir, 'src', 'billing.js'),
    'export function computeTax(amount) { return amount * 0.1; }\nexport function checkout(price) { return price + computeTax(price); }\n',
    'utf8'
  );
  execFileSync('git', ['init', '-q'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: repoDir });
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

  // Part 1: Deterministic mock runner verifies path redaction, dirtyOverlap & commit_drift
  const fakeRunner = async (cmd, args) => {
    if (cmd === 'git') return { ok: true, code: 0, stdout: `${headSha}\n`, stderr: '' };
    if (cmd === 'spannercg' && args[0] === 'index') return { ok: true, code: 0, stdout: 'indexed', stderr: '' };
    return {
      ok: true,
      code: 0,
      stdout: `File: ${repoDir}/src/billing.js\n1 export function computeTax(amount) { return amount * 0.1; }`,
      stderr: '',
    };
  };
  const mockServer = await createHubServer({ dataDir, host: '127.0.0.1', port: 0, runner: fakeRunner });
  t.after(async () => {
    await mockServer.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const tok = createHubTokenEntry({ dataDir, deviceId: 'mac-m4' });
  const client = createHubClient({ baseUrl: mockServer.url, token: tok.token, deviceId: 'mac-m4', stateDir: stateCli });

  assert.equal((await client.queryGraph({ repoId: 'sample/repo', query: 'computeTax' })).status, 404);
  mockServer.graphService.registerRepo({ repoId: 'sample/repo', repoPath: repoDir, branch: 'main' });
  await mockServer.graphService.syncRepoLocal('sample/repo');

  const reposList = await client.listGraphRepos();
  assert.equal(reposList.ok, true);
  assert.equal(JSON.stringify(reposList).includes(repoDir), false);

  const exactRes = await client.queryGraph({
    repoId: 'sample/repo',
    query: 'computeTax',
    localHeadCommit: headSha,
    localDirtyFiles: [],
  });
  assert.equal(exactRes.ok, true);
  assert.equal(exactRes.versionStatus, 'exact');
  assert.equal(exactRes.output.includes(repoDir), false);
  assert.equal(exactRes.output.includes('src/billing.js'), true);

  const dirtyRes = await client.queryGraph({
    repoId: 'sample/repo',
    query: 'computeTax',
    localHeadCommit: headSha,
    localDirtyFiles: ['src/billing.js'],
  });
  assert.equal(dirtyRes.versionStatus, 'local_dirty');
  assert.deepEqual(dirtyRes.dirtyOverlap, ['src/billing.js']);

  const driftRes = await client.queryGraph({
    repoId: 'sample/repo',
    query: 'computeTax',
    localHeadCommit: 'deadbeef0000',
    localDirtyFiles: [],
  });
  assert.equal(driftRes.versionStatus, 'commit_drift');

  // Part 2: Real E3 check using CLI `runHubCli` + real `spannercg` SQLite index if installed on PATH
  if (!commandExists('spannercg')) return;
  const realDataDir = path.join(tmp, 'real-hub-data');
  const realStateCli = path.join(tmp, 'real-state-cli');
  await runHubCli(['init', '--data-dir', realDataDir]);
  const addedTok = await runHubCli(['token', 'add', '--data-dir', realDataDir, '--device', 'mac-e3']);
  assert.equal(addedTok.ok, true);
  const regRes = await runHubCli(['repo', 'register', 'sample/real', repoDir, '--data-dir', realDataDir, '--branch', 'main']);
  assert.equal(regRes.ok, true);
  const syncRes = await runHubCli(['repo', 'sync', 'sample/real', '--data-dir', realDataDir]);
  assert.equal(syncRes.ok, true);
  assert.equal(fs.existsSync(path.join(repoDir, '.spannercg', 'spannercg.db')), true);

  const realServe = await runHubCli(['serve', '--data-dir', realDataDir, '--host', '127.0.0.1', '--port', '0'], { waitForSignal: false });
  t.after(async () => { await realServe.server.close(); });

  const connRes = await runHubCli(['connect', '--url', realServe.url, '--token', addedTok.token, '--device', 'mac-e3', '--state-dir', realStateCli]);
  assert.equal(connRes.ok, true);
  const exploreRes = await runHubCli(['graph', 'explore', 'sample/real', 'checkout', 'computeTax', '--cwd', repoDir, '--state-dir', realStateCli]);
  assert.equal(exploreRes.ok, true);
  assert.equal(exploreRes.versionStatus, 'exact');
  assert.match(exploreRes.output, /computeTax/);
  assert.match(exploreRes.output, /checkout/);

  const impactRes = await runHubCli(['graph', 'impact', 'sample/real', 'computeTax', '--cwd', repoDir, '--state-dir', realStateCli]);
  assert.equal(impactRes.ok, true);
  assert.match(impactRes.output, /checkout/);
});

test('Private-Cloud Hub client splits >1 MiB offline batches, isolates device switch outbox, and prevents cross-URL token leakage', async (t) => {
  const largeTmp = makeTmpDir('agy-hub-large-');
  const largeDataDir = path.join(largeTmp, 'hub');
  const largeStateDir = path.join(largeTmp, 'state');
  const largeServer = await createHubServer({ dataDir: largeDataDir, host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await largeServer.close();
    fs.rmSync(largeTmp, { recursive: true, force: true });
  });
  const tokLgA = createHubTokenEntry({ dataDir: largeDataDir, deviceId: 'dev-a' });
  const tokLgB = createHubTokenEntry({ dataDir: largeDataDir, deviceId: 'dev-b' });
  const body15k = 'L'.repeat(15 * 1024);
  const batch72 = Array.from({ length: 72 }, (_, i) => ({
    eventId: `lg-${i}`, conversationId: 'conv_lg_1', step: i + 1, kind: 'answer', sourceSeq: i + 1, body: `bulkmsg-${i} ${body15k}`,
  }));
  const cA = createHubClient({ baseUrl: largeServer.url, token: tokLgA.token, deviceId: 'dev-a', stateDir: largeStateDir });
  cA.enqueueHistoryEvents('bulk/repo', batch72);
  const largeFlush = await cA.flushOutbox();
  assert.equal(largeFlush.ok, true);
  assert.equal(largeFlush.flushed, 72);
  assert.equal(cA.getOutboxStats().totalQueued, 0);

  // Switch identity on same stateDir: old dev-a queued batch stays preserved without spoofing as dev-b
  cA.enqueueHistoryEvents('bulk/repo', [{ eventId: 'lg-a-only', conversationId: 'conv_lg_1', step: 80, kind: 'answer', sourceSeq: 80, body: 'queued by a only' }]);
  const cB = createHubClient({ baseUrl: largeServer.url, token: tokLgB.token, deviceId: 'dev-b', stateDir: largeStateDir });
  cB.enqueueHistoryEvents('bulk/repo', [{ eventId: 'lg-b-only', conversationId: 'conv_lg_1', step: 81, kind: 'answer', sourceSeq: 81, body: 'queued by b only' }]);
  const bFlush = await cB.flushOutbox();
  assert.equal(bFlush.ok, true);
  assert.equal(bFlush.flushed, 1);
  assert.equal(bFlush.mismatchSkipped, 1);
  assert.equal(cB.getOutboxStats().totalQueued, 1);
  const seenByA = await cA.searchHistory({ projectId: 'bulk/repo', query: 'queued by a' });
  assert.equal(seenByA.items.length, 0);

  // Switching --url to another server must NOT leak Hub A's saved Bearer token to Hub B
  const connOk = await runHubCli(['connect', '--url', largeServer.url, '--token', tokLgA.token, '--device', 'dev-a', '--state-dir', largeStateDir]);
  assert.equal(connOk.ok, true);
  let foreignSeenAuth = null;
  const foreignRes = await runHubCli(['status', '--url', 'http://127.0.0.1:9999', '--state-dir', largeStateDir], {
    fetchImpl: async (_u, init) => {
      foreignSeenAuth = init?.headers?.Authorization || null;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  assert.equal(foreignRes.ok, false);
  assert.equal(foreignRes.error, 'hub_not_configured');
  assert.equal(foreignSeenAuth, null);
});

test('resolveWin32SpannercgScript locates codegraph.js from PATH or APPDATA without shell', () => {
  const pathHit = 'C:\\Users\\demo\\AppData\\Roaming\\npm\\node_modules\\@google-cloud\\spannercg\\dist\\bin\\codegraph.js';
  assert.equal(
    resolveWin32SpannercgScript({
      env: { PATH: '"C:\\Users\\demo\\AppData\\Roaming\\npm";C:\\Windows\\System32' },
      existsSync: (p) => p === pathHit,
    }),
    pathHit
  );
  const appDataHit = 'C:\\Users\\demo\\AppData\\Roaming\\npm\\node_modules\\@google-cloud\\spannercg\\dist\\bin\\codegraph.js';
  assert.equal(
    resolveWin32SpannercgScript({
      env: { PATH: 'C:\\Windows\\System32', APPDATA: 'C:\\Users\\demo\\AppData\\Roaming' },
      existsSync: (p) => p === appDataHit,
    }),
    appDataHit
  );
  assert.equal(
    resolveWin32SpannercgScript({
      env: { PATH: 'C:\\Windows\\System32', APPDATA: 'C:\\Users\\demo\\AppData\\Roaming' },
      existsSync: () => false,
    }),
    ''
  );
});
