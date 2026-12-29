import { setTimeout as delay } from 'node:timers/promises';
import { makeTmpDir, rawWsUpgrade, readServerFrames, sendWsJson, createTrajectoryDb } from '../helpers/index.mjs';
import { after, test } from 'node:test';
import { closeLineageWatcher } from '../../core/daemon/metrics-db.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const GW_DIR = path.join(REPO, 'remote', 'gateway');
const PWA_DIR = path.join(REPO, 'remote', 'pwa');
const configMod = await import(pathToFileURL(path.join(GW_DIR, 'config.mjs')).href);
const serverMod = await import(pathToFileURL(path.join(GW_DIR, 'server.mjs')).href);
const lockMod = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'remote', 'cascade-lock.mjs')).href);
const studioBridgeMod = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'remote', 'studio-bridge.mjs')).href);
const opusService = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'services', 'opus-gate-service.mjs')).href);
const acService = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'services', 'auto-compact-service.mjs')).href);
after(() => closeLineageWatcher());

function writeInterruptedConvDb(convDir, cid, { lastIdx = 4, stepType = 15, status = 8 } = {}) {
  createTrajectoryDb(path.join(convDir, `${cid}.db`), [{ stepType: 14, status: 3 }, { idx: lastIdx, stepType, status }]);
}

async function enroll(gw, openSockets, role, name, code = 'P2_' + name) {
  configMod.writePairing({ code, expiresAt: Date.now() + 60_000, role, gatewayFingerprint: gw.gatewayFingerprint }, { remoteDir: gw.paths.remoteDir });
  const kp = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const publicKeyJwk = await crypto.webcrypto.subtle.exportKey('jwk', kp.publicKey), url = `http://127.0.0.1:${gw.port}`;
  const pairRes = await (await fetch(url + '/api/pair/complete', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, deviceName: name, publicKeyJwk, turboAcknowledged: true }) })).json();
  assert.equal(pairRes.ok, true);
  const { deviceId } = pairRes, { nonce } = await (await fetch(url + '/api/auth/challenge')).json();
  const payload = `maga-remote/1:hello:${nonce}:${deviceId}:0:`;
  const sig = await crypto.webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, Buffer.from(payload));
  const ws = await rawWsUpgrade(gw.port), reader = readServerFrames(ws.socket, ws.head);
  openSockets.push(ws.socket);
  sendWsJson(ws.socket, { type: 'hello', protocol: 'maga-remote/1', deviceId, nonce, signature: Buffer.from(sig).toString('base64url'), lastSeq: 0, lastEpoch: '' });
  const welcome = await readJson(reader);
  assert.equal(welcome.type, 'welcome');
  return { ws, reader, kp, pairRes, welcome };
}

async function readJson(reader) { return JSON.parse((await reader.nextFrame()).payload); }

test('Phase 2 cascade-lock enforces single writer per cascade and suppresses desktop getResumeState during cooldown', async () => {
  lockMod.resetCascadeWriteLocksForTest();
  const cid1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', cid2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
  const { handleProjectRpcRequest } = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'overview-skills.mjs')).href);
  try {
    let releaseFirst;
    const gate = new Promise((r) => { releaseFirst = r; });
    const p1 = lockMod.withCascadeWriteLock(cid1, 'writer-1', async () => { await gate; return 'done-1'; }, { markCooldownOnSuccess: true });
    await assert.rejects(() => lockMod.withCascadeWriteLock(cid1, 'writer-2', async () => 'should-fail'), (err) => err?.code === 'cascade_write_busy');
    const p2 = await lockMod.withCascadeWriteLock(cid2, 'other-cascade', async () => 'ok-2'); assert.equal(p2, 'ok-2');
    const duringActive = await handleProjectRpcRequest(
      JSON.stringify({ reqId: 'rpc-1', token: 'tok-1', action: 'conversation.resumeState.get', payload: { cascadeId: cid1 } }),
      { rpcToken: 'tok-1', hostConfirmed: true });
    assert.deepEqual([duringActive.result.ok, duringActive.result.interrupted, duringActive.result.active], [true, false, true]);
    assert.equal(duringActive.result.reason, 'remote_write_active');
    releaseFirst(); assert.equal(await p1, 'done-1'); assert.equal(lockMod.isCascadeWriteActive(cid1), false);
    assert.equal(lockMod.isCascadeWriteActiveOrRecent(cid1), true, '3s cooldown should hold after write');
    const duringCooldown = await handleProjectRpcRequest(
      JSON.stringify({ reqId: 'rpc-2', token: 'tok-1', action: 'conversation.resumeState.get', payload: { cascadeId: cid1 } }),
      { rpcToken: 'tok-1', hostConfirmed: true });
    assert.deepEqual([duringCooldown.result.reason, duringCooldown.result.interrupted], ['remote_write_active', false]);
  } finally { lockMod.resetCascadeWriteLocksForTest(); }
});

test('Phase 2 studio-bridge aggregates resumeState, sanitized overview & Opus Gate proposal dismissal', async (t) => {
  lockMod.resetCascadeWriteLocksForTest();
  const tmpRoot = makeTmpDir(t, 'maga-rem-p2br-');
  try {
    const convDir = path.join(tmpRoot, 'conversations'), stateDir = path.join(tmpRoot, 'state'), nativeProjectsDir = path.join(tmpRoot, 'projects');
    const convWtDir = path.join(tmpRoot, 'conv-worktrees'), projDir = path.join(tmpRoot, 'demo-repo');
    const proposalsDir = path.join(stateDir, 'opus-gate-proposals'), requestsDir = path.join(stateDir, 'auto-compact-requests');
    const quotaStateFile = path.join(stateDir, 'quota-state.json'); fs.mkdirSync(nativeProjectsDir, { recursive: true });
    fs.mkdirSync(convWtDir, { recursive: true }); fs.mkdirSync(projDir, { recursive: true });
    const cid = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'; writeInterruptedConvDb(convDir, cid, { lastIdx: 6, stepType: 15, status: 8 });
    assert.equal(studioBridgeMod.getRemoteResumeState('bad-id').error, 'invalid_cascade_id');
    assert.equal(studioBridgeMod.getRemoteResumeState(cid, { liveBusy: true }).interrupted, false);
    assert.equal(studioBridgeMod.getRemoteResumeState(cid, { liveWaiting: true }).reason, 'waiting_user');
    const rs = studioBridgeMod.getRemoteResumeState(cid, { conversationsDir: convDir });
    assert.deepEqual([rs.ok, rs.interrupted, rs.lastIdx, rs.reason], [true, true, 6, 'aborted']);
    fs.writeFileSync(
      path.join(nativeProjectsDir, 'proj-demo.json'), JSON.stringify({ id: 'proj-demo', name: 'Demo Repo', folderUris: [pathToFileURL(projDir).href] })
    );
    fs.writeFileSync(
      path.join(convWtDir, `${cid}.json`),
      JSON.stringify({ worktreePath: path.join(tmpRoot, 'MAGA-wt', 'remote'), branch: 'feat/remote-control', repoRoot: projDir, updatedAt: Date.now() })
    );
    opusService.saveQuotaState({
        tierName: 'Pro', claude: { fiveHourRemainingPct: 82, weeklyRemainingPct: 91, fiveHourResetSec: 1795784590, weeklyResetSec: 1796266576 },
        gemini: { fiveHourRemainingPct: 100, weeklyRemainingPct: 100, fiveHourResetSec: 1795784511, weeklyResetSec: 1796281311 } },
      { quotaStateFile });
    const nowTs = Date.now();
    acService.writeAutoCompactRequest(cid, { requestId: 'ac-1', reason: 'context_high', ctxPct: 92, ts: nowTs }, { requestsDir });
    const d = new Date(nowTs), todayStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const overview = await studioBridgeMod.collectStudioOverview(
      { cascadeId: cid },
      {
        authorizedDirs: [projDir], nativeProjectsDir, convWtDir, now: nowTs, quotaOpts: { quotaStateFile }, opusOpts: { quotaStateFile },
        compactOpts: { requestsDir },
        listRepoWorktreesAsync: async () => ({ ok: true,
          worktrees: [
            { realPath: projDir, branch: 'main', isMain: true },
            { realPath: path.join(tmpRoot, 'MAGA-wt', 'remote'), branch: 'feat/remote-control', isMain: false }] }),
        collectUsageStatsAsync: async () => ({
          ok: true, days: [{ date: todayStr, requests: 5, uncached: 1200, cacheRead: 8000, cacheWrite: 500, output: 300 }] }) });
    assert.deepEqual([overview.ok, overview.projects.length, overview.projects[0].name, overview.projects[0].worktreeCount], [true, 1, 'Demo Repo', 2]);
    assert.deepEqual([overview.worktreeByCid[cid].branch, overview.worktreeByCid[cid].projectId], ['feat/remote-control', 'proj-demo']);
    assert.deepEqual([overview.quota.claude.fiveHourRemainingPct, overview.quota.gemini.fiveHourResetSec], [82, 1795784511]);
    assert.deepEqual([overview.quota.gemini.weeklyResetSec, overview.todayUsage.totalTokens], [1796281311, 10_000]);
    assert.deepEqual([overview.activeCascade.opusGate.proposal, overview.activeCascade.autoCompact.pending.ctxPct], [null, 92]);
    const dismissed = studioBridgeMod.handleRemoteOpusDismiss({ cascadeId: cid, proposalId: 'abc123def456' });
    assert.deepEqual([dismissed.ok, dismissed.matched], [true, false]);
    assert.equal(opusService.getOpusGateStatus({ cascadeId: cid }, { quotaStateFile }).proposal, null);
  } finally { lockMod.resetCascadeWriteLocksForTest(); }
});

test('Phase 2 End-to-End (Gateway + Bridge + Tap): studio.overview, convo.resume, convo.compact & opus.dismiss', async (t) => {
  lockMod.resetCascadeWriteLocksForTest();
  const tmpRoot = makeTmpDir(t, 'maga-rem-p2e2e-'), remoteDir = path.join(tmpRoot, 'remote'), stateDir = path.join(tmpRoot, 'state');
  const convDir = path.join(tmpRoot, 'conversations'), bootToken = 'phase2-boot-token-0123456789abcd';
  const bridgeMod = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'remote-bridge.mjs')).href);
  const { attachedTargets } = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'env.mjs')).href);
  const { createRemoteTapModule } = await import(pathToFileURL(path.join(REPO, 'desktop', 'modules', 'remote-tap.mjs')).href);
  const prevTargets = Array.from(attachedTargets.entries()), openSockets = []; let gw = null; const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'https://127.0.0.1:60000/c/dddddddd-dddd-4ddd-8ddd-ddddddddddd4' });
  const keys = ['window', 'document'], prevGlobals = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])); let tap = null;
  try {
    const cid = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd4', otherCid = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee5';
    writeInterruptedConvDb(convDir, cid, { lastIdx: 4, stepType: 15, status: 8 });
    globalThis.window = dom.window; globalThis.document = dom.window.document;
    let currentPreset = 3; // TURBO
    let hasDraft = false, cidStatus = 1, cidWaitingSteps = []; const sentMessages = [], compactCalls = [];
    dom.window.__agyStudio = { async triggerConversationCompact(opts) { compactCalls.push(opts); if (hasDraft) return false; return true; } };
    const mockStore = { subscribe: () => () => {},
      getState: () => ({ userStatus: { permissionSettings: { globalPreset: currentPreset } },
        trajectorySummaries: { summaries: { [cid]: { summary: 'Interrupted Task', status: cidStatus, waitingSteps: cidWaitingSteps },
            [otherCid]: { summary: 'Background Chat', status: 1, waitingSteps: [] },
            ['rc~desk~' + cid]: { summary: 'Other machine', status: 2, offlineRemoteControlCache: true } } } }),
    };
    const mockLsClient = { sendUserCascadeMessage: async (arg) => sentMessages.push(arg), handleCascadeUserInteraction: async () => {},
      cancelCascadeInvocation: async () => {},
      createAgentStateProviderForConvo: () => ({ getState: () => null, onDidChange: () => ({ dispose: () => {} }), dispose: () => {} }),
      getCascadeTrajectory: async () => ({ trajectory: { steps: [] } }),
    };
    dom.window.document.getElementById('root').__reactContainer$p2 = { memoizedProps: { store: mockStore, lsClient: mockLsClient }, child: null, sibling: null };
    tap = createRemoteTapModule({ state: { disposed: false } });
    const tapApi = dom.window.__agRemoteTap; assert.equal(tapApi.getCapabilities().capabilities.compact, true); attachedTargets.clear();
    attachedTargets.set('p2-host', { id: 'p2-host', type: 'page', hostConfirmed: true, trustedContextId: 1, ws: { readyState: 1 },
      async send(method, params) {
        if (method === 'Runtime.evaluate') {
          const val = await dom.window.eval(String(params.expression || 'null')); return { result: { result: { value: val } } };
        }
        return {};
      } });
    await bridgeMod.initRemoteBridge({ env: { ANTI_CLAUDE_STATE_DIR: stateDir, ANTI_CLAUDE_BRAIN_DIR: path.join(tmpRoot, 'brain'),
        ANTI_CLAUDE_NATIVE_PROJECTS_DIR: path.join(tmpRoot, 'projects'), MAGA_REMOTE_STATE_DIR: remoteDir,
        MAGA_REMOTE_UDS_TOKEN: bootToken, MAGA_REMOTE_CONV_DIR: convDir,
      }, gatewayScript: path.join(tmpRoot, 'missing-gw.mjs'),
    });
    gw = await serverMod.createGatewayServer({ remoteDir, port: 0, writePid: false, udsWriteToken: bootToken });
    const callRpc = async (c, reqId, method, params) => { sendWsJson(c.ws.socket, { type: 'req', reqId, method, params }); return await readJson(c.reader); };
    const cObs = await enroll(gw, openSockets, 'observe', 'ObsP2'), cSteer = await enroll(gw, openSockets, 'steer', 'SteerP2');
    const remoteId = 'rc~desk~' + cid;
    const list = (await callRpc(cObs, 'rc-list', 'convo.list', {})).result;
    assert.deepEqual(list.conversations.map(c => c.id).sort(), [cid, otherCid]);
    assert.deepEqual(list.remoteConversations.map(c => c.id), [remoteId]);
    const inbox = (await callRpc(cObs, 'rc-inbox', 'studio.inbox', {})).result;
    assert.deepEqual(inbox.remoteItems.map(c => c.cid), [remoteId]);
    assert.ok(inbox.items.every(item => item.cid !== remoteId));
    const ovObs = await callRpc(cObs, 'o-1', 'studio.overview', { cascadeId: cid });
    assert.deepEqual([ovObs.ok, ovObs.result.activeCascade.opusGate.proposal], [true, null]);
    const rsObs = await callRpc(cObs, 'o-2', 'convo.resumeState', { cascadeId: cid });
    assert.deepEqual([rsObs.ok, rsObs.result.interrupted, rsObs.result.lastIdx], [true, true, 4]);
    assert.equal(
      (await callRpc(cObs, 'o-3', 'convo.resume', { cascadeId: cid, expectedLastIdx: 4, idempotencyKey: 'k-obs-res-1', turboWriteConfirmed: true })).error,
      'forbidden_role_observe');
    assert.equal((await callRpc(cObs, 'o-4', 'convo.compact', { cascadeId: cid, idempotencyKey: 'k-obs-cmp-1' })).error, 'forbidden_role_observe');
    assert.equal(
      (await callRpc(cObs, 'o-5', 'opus.dismiss', { cascadeId: cid, proposalId: 'planhash0001', idempotencyKey: 'k-obs-dis-1' })).error,
      'forbidden_role_observe');
    assert.equal(
      (await callRpc(cSteer, 's-1', 'convo.resume', { cascadeId: cid, expectedLastIdx: 4, idempotencyKey: 'k-st-res-noack', turboWriteConfirmed: false })).error,
      'turbo_write_confirmation_required');
    assert.equal(
      (await callRpc(cSteer, 's-2', 'convo.resume', { cascadeId: cid, expectedLastIdx: 99, idempotencyKey: 'k-st-res-stale', turboWriteConfirmed: true })).error,
      'resume_state_changed');
    let relLock;
    const holdPromise = lockMod.withCascadeWriteLock(cid, 'desktop-writer', () => new Promise((r) => { relLock = r; }));
    const busyRes = await callRpc(cSteer, 's-3', 'convo.resume', { cascadeId: cid, expectedLastIdx: 4, idempotencyKey: 'k-st-res-busy', turboWriteConfirmed: true });
    assert.deepEqual([busyRes.ok, busyRes.error], [false, 'cascade_write_busy']);
    relLock(); await holdPromise;
    const okRes = await callRpc(cSteer, 's-4', 'convo.resume', { cascadeId: cid, expectedLastIdx: 4, idempotencyKey: 'k-st-res-busy', turboWriteConfirmed: true });
    assert.deepEqual([okRes.ok, okRes.result.resumedFromIdx, sentMessages.length], [true, 4, 1]);
    assert.ok(sentMessages[0].items[0].chunk.value.startsWith(studioBridgeMod.SILENT_RESUME_SENTINEL));
    const afterCooldownRs = await callRpc(cSteer, 's-5', 'convo.resumeState', { cascadeId: cid });
    assert.deepEqual([afterCooldownRs.result.interrupted, afterCooldownRs.result.reason], [false, 'remote_write_active']);
    const sentBeforeCompact = sentMessages.length;
    const cmpBgOk = await callRpc(cSteer, 's-6', 'convo.compact', { cascadeId: otherCid, idempotencyKey: 'k-cmp-bg-rpc' });
    assert.deepEqual([cmpBgOk.ok, cmpBgOk.result.mode], [true, 'rpc']); assert.equal(sentMessages.length, sentBeforeCompact + 1);
    assert.equal(sentMessages.at(-1).cascadeId, otherCid); assert.equal(sentMessages.at(-1).items[0].chunk.value.scopeItem.case, 'slashCommand');
    assert.equal(sentMessages.at(-1).items[0].chunk.value.scopeItem.value.info.name, 'compact');
    cidStatus = 2;
    assert.equal((await callRpc(cSteer, 's-7', 'convo.compact', { cascadeId: cid, idempotencyKey: 'k-cmp-running' })).error, 'compact_rejected_or_busy');
    cidStatus = 1; hasDraft = true;
    const cmpOk = await callRpc(cSteer, 's-8', 'convo.compact', { cascadeId: cid, idempotencyKey: 'k-cmp-ok-1' });
    assert.deepEqual([cmpOk.ok, cmpOk.result.mode], [true, 'rpc']);
    assert.equal(compactCalls.length, 0, 'native RPC compact should not touch desktop DOM composer');
    hasDraft = false;
    const disMismatch = await callRpc(cSteer, 's-9a', 'opus.dismiss', { cascadeId: cid, proposalId: 'planhash0001', ts: 123456, idempotencyKey: 'k-opus-dis-ts' });
    assert.deepEqual([disMismatch.ok, disMismatch.result.matched], [true, false]);
    const disConflict = await callRpc(cSteer, 's-9b', 'opus.dismiss', { cascadeId: cid, proposalId: 'planhash0001', ts: 999999, idempotencyKey: 'k-opus-dis-ts' });
    assert.deepEqual([disConflict.ok, disConflict.error], [false, 'idempotency_key_conflict']);
    const disOk = await callRpc(cSteer, 's-9', 'opus.dismiss', { cascadeId: cid, proposalId: 'planhash0001', idempotencyKey: 'k-opus-dis-1' });
    assert.deepEqual([disOk.ok, disOk.result.matched], [true, false]);
    const ovAfterDis = await callRpc(cSteer, 's-10', 'studio.overview', { cascadeId: cid }); assert.equal(ovAfterDis.result.activeCascade.opusGate.proposal, null);
    assert.equal(
      (await callRpc(cSteer, 's-11', 'convo.resume', { cascadeId: cid, expectedLastIdx: 4, idempotencyKey: 'k-st-res-cool', turboWriteConfirmed: true })).error,
      'resume_state_changed');
    lockMod.resetCascadeWriteLocksForTest(); cidStatus = 2; // RUNNING
    assert.equal(
      (await callRpc(cSteer, 's-12', 'convo.resume', { cascadeId: cid, expectedLastIdx: 4, idempotencyKey: 'k-st-res-live-run', turboWriteConfirmed: true })).error,
      'resume_state_changed');
    cidStatus = 1; cidWaitingSteps = [{ stepIndex: 4, case: 'permission' }];
    assert.equal(
      (await callRpc(cSteer, 's-13', 'convo.resume', { cascadeId: cid, expectedLastIdx: 4, idempotencyKey: 'k-st-res-live-wait', turboWriteConfirmed: true })).error,
      'resume_state_changed');
    cidWaitingSteps = [];
  } finally {
    for (const s of openSockets) { try { s.destroy(); } catch {} }
    await gw?.close().catch(() => {});
    tap?.dispose(); dom.window.close();
    for (const [k, desc] of prevGlobals.entries()) { if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k]; }
    attachedTargets.clear();
    for (const [k, v] of prevTargets) attachedTargets.set(k, v);
    await bridgeMod.shutdownRemoteBridge().catch(() => {});
    lockMod.resetCascadeWriteLocksForTest();
  } });

test('Phase 2 Carbon P1 regressions: compat opus.dismiss no-op, projectResources/hashed projId', async (t) => {
  const tmpRoot = makeTmpDir(t, 'maga-rem-p2reg-'), cid = 'ffffffff-ffff-4fff-8fff-fffffffffff6';
  const nativeProjectsDir = path.join(tmpRoot, 'projects'), projKnown = path.join(tmpRoot, 'secret-user-path', 'known-repo');
  const projUnmatched = path.join(tmpRoot, 'secret-user-path', 'unmatched-repo'); fs.mkdirSync(nativeProjectsDir, { recursive: true });
  fs.mkdirSync(projKnown, { recursive: true }); fs.mkdirSync(projUnmatched, { recursive: true });
  assert.throws(() => studioBridgeMod.handleRemoteOpusDismiss({ cascadeId: 'bad-id', proposalId: 'active' }), (err) => err?.code === 'invalid_cascade_id');
  assert.throws(() => studioBridgeMod.handleRemoteOpusDismiss({ cascadeId: cid, proposalId: '../bad' }), (err) => err?.code === 'invalid_proposal_id');
  assert.deepEqual(studioBridgeMod.handleRemoteOpusDismiss({ cascadeId: cid, proposalId: 'ts-20002' }), { ok: true, cascadeId: cid, proposalId: 'ts-20002', matched: false });
  fs.writeFileSync(
    path.join(nativeProjectsDir, 'p-res.json'),
    JSON.stringify({
      id: 'proj-from-resources', name: 'Resources Repo', projectResources: { resources: [{ workspaceFolderAbsoluteUri: pathToFileURL(projKnown).href }] },
    }));
  let wtStarted = false, usageStarted = false, bothConcurrent = false, relWt; let relUsage;
  const overviewPromise = studioBridgeMod.collectStudioOverview(
    {},
    { authorizedDirs: [projKnown, projUnmatched], nativeProjectsDir, listRepoWorktreesAsync: () =>
        new Promise((resolve) => {
          wtStarted = true;
          if (usageStarted) bothConcurrent = true;
          const done = () => resolve({ ok: true, worktrees: [] });
          if (relWt) done(); else relWt = done;
        }),
      collectUsageStatsAsync: () =>
        new Promise((resolve) => {
          usageStarted = true;
          if (wtStarted) bothConcurrent = true;
          const done = () => resolve({ ok: true, days: [] });
          if (relUsage) done(); else relUsage = done;
        }) });
  await delay(20); relWt?.(); relUsage?.();
  const overview = await overviewPromise; assert.equal(bothConcurrent, true, 'collectUsageStatsAsync must run concurrently with listRepoWorktreesAsync');
  assert.equal(overview.projects[0].id, 'proj-from-resources'); assert.match(overview.projects[1].id, /^proj-[0-9a-f]{12}$/);
  assert.equal(overview.projects[1].id.includes('secret-user-path'), false);
});

test('Android OTA Gateway Endpoints & Native Keep-Alive / Update Bridge', async (t) => {
  const tmpRoot = makeTmpDir(t, 'maga-rem-ota-'), remoteDir = path.join(tmpRoot, 'remote'), distDir = path.join(tmpRoot, 'dist');
  fs.mkdirSync(remoteDir, { recursive: true }); fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><html><body>ok</body></html>');
  const { JSDOM } = await import('jsdom'), dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/' });
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document'), prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true, writable: true });
  let gw = null;
  try {
    const mockUds = { onTap: () => () => {},
      onConnect: () => () => {},
      request: async (method) => (method === 'bridge.health' ? { ok: true, hostAttached: true, globalPreset: 2 } : { ok: true }), close: () => {},
    };
    gw = await serverMod.createGatewayServer({ remoteDir, pwaDistDir: distDir, udsClient: mockUds, port: 0, writePid: false });
    const baseUrl = `http://127.0.0.1:${gw.port}`, missMeta = await (await fetch(`${baseUrl}/api/android/latest`)).json();
    assert.deepEqual(missMeta, { ok: true, available: false });
    const missApk = await fetch(`${baseUrl}/api/android/apk`); assert.equal(missApk.status, 404);
    const badMethod = await fetch(`${baseUrl}/api/android/latest`, { method: 'POST' }); assert.equal(badMethod.status, 405);
    const fakeApkBytes = Buffer.from('PK\x03\x04-fake-signed-android-apk-payload-1.4.0');
    const apkSha = crypto.createHash('sha256').update(fakeApkBytes).digest('hex'), apkPath = path.join(remoteDir, 'AGY-Studio-Remote.apk');
    const metaPath = path.join(remoteDir, 'android-latest.json'); fs.writeFileSync(apkPath, fakeApkBytes);
    fs.writeFileSync(metaPath,
      JSON.stringify({
        schema: 1, versionCode: 10400, versionName: '1.4.0', filename: 'AGY-Studio-Remote.apk', bytes: fakeApkBytes.length, sha256: apkSha,
        builtAt: '2026-11-27T14:40:00.000Z' }));
    const latestRes = await (await fetch(`${baseUrl}/api/android/latest`)).json();
    assert.deepEqual([latestRes.ok, latestRes.available, latestRes.versionCode, latestRes.versionName], [true, true, 10400, '1.4.0']);
    assert.equal(latestRes.bytes, fakeApkBytes.length); assert.equal(latestRes.sha256, apkSha); assert.equal(latestRes.downloadPath, '/api/android/apk');
    const headRes = await fetch(`${baseUrl}/api/android/apk`, { method: 'HEAD' });
    assert.deepEqual([headRes.status, headRes.headers.get('content-type')], [200, 'application/vnd.android.package-archive']);
    assert.equal(headRes.headers.get('x-apk-sha256'), apkSha);
    const dlRes = await fetch(`${baseUrl}/api/android/apk`); assert.equal(dlRes.status, 200); const dlBuf = Buffer.from(await dlRes.arrayBuffer());
    assert.equal(Buffer.compare(dlBuf, fakeApkBytes), 0);
    fs.writeFileSync(metaPath, JSON.stringify({ versionCode: 10400, versionName: '1.4.0', bytes: fakeApkBytes.length + 10, sha256: apkSha }));
    const mismatchRes = await (await fetch(`${baseUrl}/api/android/latest`)).json(); assert.deepEqual(mismatchRes, { ok: true, available: false });
    assert.equal((await fetch(`${baseUrl}/api/android/apk`)).status, 404);
    let keepAliveFlag = false; const statusUpdates = [], updateChecks = [];
    dom.window.__agyNative = { isNative: () => true, getAppVersion: () => '1.4.0', isKeepAliveEnabled: () => keepAliveFlag,
      setKeepAliveEnabled: (v) => { keepAliveFlag = Boolean(v); return keepAliveFlag; },
      updateKeepAliveStatus: (txt) => statusUpdates.push(txt), checkForUpdate: (silent) => updateChecks.push(Boolean(silent)),
      openNativeSettings: () => {},
    };
    const nativeBridgeMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'native-bridge.mjs')).href);
    const mobileEnhMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'mobile-enhancements.mjs')).href);
    const moreMenuMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'more-menu.mjs')).href);
    const studioPanelMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'studio-panel.mjs')).href);
    assert.deepEqual([nativeBridgeMod.getNativeAppVersion(), nativeBridgeMod.isNativeKeepAliveEnabled()], ['1.4.0', false]);
    const noticeHost = dom.window.document.createElement('div'), connState = { wsStatus: 'connected', wsRttMs: 28, hostAttached: true, conversations: [] };
    mobileEnhMod.renderConnectionNoticeBar(noticeHost, { state: connState });
    assert.equal(statusUpdates.length, 0, 'does not emit keep-alive status while service disabled');
    assert.deepEqual([nativeBridgeMod.setNativeKeepAliveEnabled(true), nativeBridgeMod.isNativeKeepAliveEnabled()], [true, true]);
    nativeBridgeMod.checkNativeAppUpdate(false); assert.deepEqual(updateChecks, [false]); mobileEnhMod.renderConnectionNoticeBar(noticeHost, { state: connState });
    mobileEnhMod.renderConnectionNoticeBar(noticeHost, { state: connState });
    assert.equal(statusUpdates.length, 1, 'identical keep-alive status must be deduplicated while enabled'); assert.match(statusUpdates[0], /进行中 0 · 未读 0/);
    mobileEnhMod.renderConnectionNoticeBar(noticeHost, { state: { wsStatus: 'connected', wsRttMs: 28, hostAttached: true,
        conversations: [{ id: 'c1', status: 'IDLE' }, { id: 'c2', waitingSteps: [{ stepIndex: 1 }, { stepIndex: 2 }] }],
      }, alertManager: { getUnreadIds: () => ['c1', 'c2'] },
    });
    assert.equal(statusUpdates.length, 2); assert.match(statusUpdates[1], /进行中 0 · 未读 1/);
    const menuEl = dom.window.document.createElement('div'), notices = [];
    const menuCtrl = moreMenuMod.createMoreMenuController({ state: {
        moreMenuOpen: true, wsStatus: 'connected', wsRttMs: 28, hostAttached: true, source: 'cdp', identity: { role: 'steer' }, globalPreset: 2,
      }, getMenuEl: () => menuEl, getWsClient: () => null, renderMenu: studioPanelMod.renderMobileMoreMenu,
      formatPresetBadge: () => ({ label: 'REVIEW (2)' }),
      alertManager: { getAlertLabel: () => '提醒：开', toggleAlerts: () => true }, setActionNotice: (msg) => notices.push(msg),
      applyLayoutAttrs: () => {},
      renderStudioPanels: () => {},
      refreshAllData: () => {},
      handleUnpairDevice: () => {},
    });
    menuCtrl.render(); menuEl.querySelector('[data-more-section="native"]')?.click();
    let btns = Array.from(menuEl.querySelectorAll('button.rc-more-item'));
    const kaBtn = btns.find((b) => /后台常驻监听/.test(b.textContent || '') && b.getAttribute('aria-checked') === 'true');
    const updBtn = btns.find((b) => /检查 App 更新/.test(b.textContent || '') && /v1\.4\.0/.test(b.textContent || ''));
    assert.ok(kaBtn, 'more menu must show keep-alive toggle inside native APK'); assert.ok(updBtn, 'more menu must show check-update button with current version');
    kaBtn.click(); assert.equal(keepAliveFlag, false);
    dom.window.__agyNative.setKeepAliveEnabled = () => { keepAliveFlag = false; return false; };
    btns = Array.from(menuEl.querySelectorAll('button.rc-more-item'));
    const kaOffBtn = btns.find((b) => /后台常驻监听/.test(b.textContent || '') && b.getAttribute('aria-checked') === 'false'); assert.ok(kaOffBtn); kaOffBtn.click();
    assert.match(notices[notices.length - 1], /系统当前限制开启后台常驻监听/);
    dom.window.__agyNative.setKeepAliveEnabled = (v) => { keepAliveFlag = Boolean(v); return keepAliveFlag; };
    Array.from(menuEl.querySelectorAll('button.rc-more-item')).find((b) => /后台常驻监听/.test(b.textContent || '')).click(); assert.equal(statusUpdates.length, 3);
    assert.match(statusUpdates[2], /进行中 0 · 未读 0/);
    updBtn.click(); assert.deepEqual(updateChecks, [false, false]); delete dom.window.__agyNative;
  } finally {
    await gw?.close().catch(() => {});
    dom.window.close();
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc); else delete globalThis.document;
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin); else delete globalThis.window;
  } });

test('Phase 2 v1.4.1 state-sync: resume/draft cleanup, per-cid approval locks, native keep-alive sync', async () => {
  const { JSDOM } = await import('jsdom'), dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/' });
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document'), prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true, writable: true });
  try {
    const actionsMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'convo-actions.mjs')).href);
    const nativeBridgeMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'native-bridge.mjs')).href);
    const mobileEnhMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'mobile-enhancements.mjs')).href), cidA = '11111111-1111-4111-8111-111111111111';
    const cidB = '22222222-2222-4222-8222-222222222222';
    const state = {
      selectedId: cidA, globalPreset: 2, draftText: 'first message', draftMedia: [], draftIdempotencyKey: 'k-init', turboWriteConfirmed: false,
      resumeState: { cascadeId: cidA, interrupted: true, active: false, lastIdx: 4, reason: 'interrupted' },
      snapshots: new Map([[cidA, { status: 'IDLE', resumeState: { cascadeId: cidA, interrupted: true, active: false, lastIdx: 4 } }]]),
      pendingApproveKeys: new Map(), pendingResumeKeys: new Map(), approvingByCid: new Map(), approvingHash: '', cancelConfirmArmedCid: '',
      sendBusy: false, resumeBusy: false, actionError: '', actionNotice: '',
    };
    let releaseFirstSend, releaseFirstApprove; const approveStarted = [];
    const mockWs = { async sendMessage() { await new Promise((r) => { releaseFirstSend = r; }); return { ok: true }; },
      async resumeConversation() { return { ok: true }; },
      async approveWaitingStep(cid) {
        approveStarted.push(cid);
        if (cid === cidA) { await new Promise((r) => { releaseFirstApprove = r; }); }
        return { ok: true };
      } };
    let keySeq = 0;
    const actions = actionsMod.createConvoActionHandlers({
      state, getWsClient: () => mockWs, canSteer: () => true, createIdempotencyKey: () => `k-sync-${++keySeq}`,
      setActionNotice: (msg) => { state.actionNotice = msg; },
      syncComposerControls: () => {},
      renderDetailTimeline: () => {},
      fetchAndRenderSnapshot: () => {},
      refreshAllData: () => {},
    });
    await actions.handleResumeConvo(state.resumeState); assert.deepEqual([state.resumeState, state.snapshots.get(cidA)?.resumeState], [null, null]);
    const sendPromise = actions.handleSendDraft(); state.draftText = 'typed while sending'; releaseFirstSend();
    await sendPromise; assert.deepEqual([state.draftText, mobileEnhMod.loadConversationDraft(cidA)], ['typed while sending', 'typed while sending']);
    const pAppA = actions.handleApproveStep({ stepIndex: 1, waitingStepHash: 'h-a' }, 'allow_once'); assert.equal(state.approvingByCid.get(cidA), 'h-a');
    state.selectedId = cidB; await actions.handleApproveStep({ stepIndex: 2, waitingStepHash: 'h-b' }, 'allow_once');
    assert.deepEqual([approveStarted, state.approvingByCid.has(cidB), state.approvingByCid.has(cidA)], [[cidA, cidB], false, true]);
    releaseFirstApprove(); await pAppA; assert.equal(state.approvingByCid.has(cidA), false);
    let keepAliveEnabled = true; const sentStatus = [], kaChangedEvents = [];
    dom.window.__agyNative = { isNative: () => true, isKeepAliveEnabled: () => keepAliveEnabled, updateKeepAliveStatus: (txt) => sentStatus.push(txt) };
    const cleanupNative = nativeBridgeMod.bindNativeAndroidBridge({ onNativeKeepAliveChanged: (val) => kaChangedEvents.push(val) });
    assert.equal(nativeBridgeMod.updateNativeKeepAliveStatus('已连接 · 20ms'), true);
    assert.equal(nativeBridgeMod.updateNativeKeepAliveStatus('已连接 · 20ms'), false, 'dedup skips identical text');
    keepAliveEnabled = false; assert.deepEqual([dom.window.__agyNativeKeepAliveChanged(false), kaChangedEvents], [true, [false]]); keepAliveEnabled = true;
    assert.equal(
      nativeBridgeMod.updateNativeKeepAliveStatus('已连接 · 20ms'), true, 'after __agyNativeKeepAliveChanged cleared cache, status re-emits when re-enabled'
    );
    cleanupNative(); delete dom.window.__agyNative;
  } finally {
    dom.window.close();
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc); else delete globalThis.document;
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin); else delete globalThis.window;
  } });

test('Phase 2 v1.4.1 live role promotion push (ws-server -> ws-client) and epoch reset callback', async (t) => {
  const tmpRoot = makeTmpDir(t, 'maga-rem-rolepush-'), remoteDir = path.join(tmpRoot, 'remote'), distDir = path.join(tmpRoot, 'dist');
  fs.mkdirSync(remoteDir, { recursive: true }); fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><html><body></body></html>');
  let gw = null; const openSockets = [], origWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, 'document'), origFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  const origWs = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket'), origLs = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  let activeClient = null;
  try {
    const mockUds = { onTap: () => () => {},
      onConnect: () => () => {},
      request: async (method) => {
        if (method === 'bridge.health') { return { ok: true, hostAttached: true, globalPreset: 2, capabilities: { sendMessage: true } }; }
        if (method === 'convo.list') return { source: 'cdp', globalPreset: 2, conversations: [] };
        return { ok: true };
      }, close: () => {},
    };
    gw = await serverMod.createGatewayServer({ remoteDir, pwaDistDir: distDir, udsClient: mockUds, port: 0, writePid: false, revocationCheckMs: 30 });
    const { kp, pairRes, ws, reader, welcome } = await enroll(gw, openSockets, 'observe', 'ObsPhone', 'PROMO1');
    assert.deepEqual([pairRes.role, welcome.deviceRole], ['observe', 'observe']);
    let closedByServer = false;
    ws.socket.once('close', () => { closedByServer = true; });
    const devs = configMod.readDevices({ remoteDir });
    configMod.writeDevices(devs.map((d) => (d.deviceId === pairRes.deviceId ? { ...d, role: 'steer' } : d)), { remoteDir });
    const roleMsg = await readJson(reader); assert.deepEqual([roleMsg.type, roleMsg.role], ['role_changed', 'steer']);
    assert.equal(closedByServer, false, 'role promotion must keep existing WebSocket connected');
    ws.socket.destroy();
    const rolesSeen = [], epochsSeen = [];
    globalThis.localStorage = { getItem: () => null, setItem: () => {} };
    globalThis.window = { location: { protocol: 'https:', host: 'remote.example.com' }, addEventListener: () => {}, removeEventListener: () => {} };
    globalThis.document = { visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {} };
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ nonce: 'mock-n1' }) });
    let sockRef = null;
    globalThis.WebSocket = class {
      static OPEN = 1;
      static CONNECTING = 0;
      constructor() { this.readyState = 1; this._h = new Map(); sockRef = this; setTimeout(() => this._h.get('open')?.(), 0); }
      addEventListener(ev, fn) { this._h.set(ev, fn); }
      send() {}
      close() { this.readyState = 3; }
      emitJson(obj) { this._h.get('message')?.({ data: JSON.stringify(obj) }); }
    };
    const wsClientMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'ws-client.mjs')).href);
    activeClient = wsClientMod.createRemoteWsClient(
      { deviceId: pairRes.deviceId, privateKey: kp.privateKey },
      { onRoleChanged: (r) => rolesSeen.push(r), onEpochReset: (ep) => epochsSeen.push(ep) });
    await delay(30); sockRef.emitJson({ type: 'welcome', epoch: 'ep-1', seq: 1, health: { hostAttached: true }, conversations: [] });
    sockRef.emitJson({ type: 'role_changed', role: 'steer' });
    sockRef.emitJson({ type: 'delta', epoch: 'ep-2', seq: 1, kind: 'summaries', data: { upserts: [] } });
    sockRef.emitJson({ type: 'deltas', epoch: 'ep-3', seq: 1, items: [] }); assert.deepEqual([rolesSeen, epochsSeen], [['steer'], ['ep-2', 'ep-3']]);
  } finally {
    activeClient?.dispose();
    const restore = (k, desc) => { if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k]; };
    restore('window', origWindow); restore('document', origDoc); restore('fetch', origFetch);
    restore('WebSocket', origWs); restore('localStorage', origLs);
    for (const s of openSockets) s.destroy();
    await gw?.close().catch(() => {});
  } });

test('Legacy list and delta isolate remote summaries before caps and studio.inbox keeps local counts', async t => {
  const { partitionTapSummaries, projectTapSummaryDelta } = await import('../../core/daemon/remote-bridge.mjs');
  const root = makeTmpDir(t, 'rc-delta-'), id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const remote = { id: 'rc~pc~' + id, waitingSteps: [{ stepIndex: 1, toolName: 'run_command' }] };
  const local = { id, waitingSteps: [{ stepIndex: 2 }], waitingSubagents: [remote] };
  const list = partitionTapSummaries([
    local, ...Array.from({ length: 1535 }, (_, n) => ({ id: 'rc~host' + n + '~' + id, lastModifiedTime: Date.now() })),
    remote,
  ]);
  assert.equal(list.remoteConversations.length, 200);
  assert.equal(list.remoteConversations[0].id, remote.id);
  assert.equal(list.remoteConversations[0].capabilities.canSend, false);
  assert.deepEqual(list.conversations, [{ ...local, waitingSubagents: [] }]);
  const ids = [id, remote.id];
  const delta = projectTapSummaryDelta({ changed: [remote, local], removed: ids, hasWaitingSteps: ids, byParent: { [id]: ids, [remote.id]: ids } });
  const { remoteChanged, remoteRemoved, ...legacy } = delta;
  assert.doesNotMatch(JSON.stringify(legacy), /rc~/);
  assert.equal(remoteChanged[0].id, remote.id);
  assert.deepEqual(remoteRemoved, [remote.id]);
  const inbox = await studioBridgeMod.getRemoteDecisionInbox({}, {
    getLiveConversations: async () => [...list.conversations, ...list.remoteConversations],
    stateDir: root, nativeProjectsDir: root, convWtDir: root, conversationsDir: root, brainDir: root,
    authorizedDirs: [], quotaOpts: { quotaStateFile: path.join(root, 'quota.json') }, skipGitScan: true,
  });
  assert.deepEqual(inbox.items.map(row => row.cid), [id]);
  assert.equal(inbox.counts.blocking, 1);
  assert.deepEqual(inbox.remoteItems.map(row => row.cid), [remote.id]);
  assert.notEqual(inbox.remoteItems[0].meta.waitingStepHash, inbox.items[0].meta.waitingStepHash);
});
