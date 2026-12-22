import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import {
  APPROVAL_CLASSES,
  APPROVAL_TTL_MS,
  AUTOMATION_PROTOCOL_VERSION,
  ERROR_CODES,
  MAX_PREVIEW_IMAGE_BYTES,
  RESULT_OUTCOMES,
  TASK_ABS_TTL_MS,
  TASK_IDLE_TTL_MS,
  TASK_STATES,
  computeApprovalDigest,
} from '../../core/shared/automation-protocol.mjs';
import { createAutomationIpcClient } from '../../core/shared/automation-ipc.mjs';
import {
  classifyAction,
  createApprovalStore,
  createAutomationBroker,
  createBrowserAdapter,
  createExtensionRegistry,
  createGrantStore,
  createPreviewHub,
  getDefaultAutomationBroker,
  initDefaultAutomationBroker,
  shutdownDefaultAutomationBroker,
} from '../../core/daemon/services/automation/index.mjs';
import { createBrowserMcpServer } from '../../studio/plugin/maga-browser/mcp/server.mjs';
import { dispatchJsonRpcMessage as dispatchComputerJsonRpc } from '../../studio/plugin/maga-computer-use/mcp/server.mjs';

function makeClock(start = 1_700_000_000_000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms) => { t += ms; return t; },
  };
}

describe('Automation Broker — Grants, State Machine, TTLs, Leases & Child Narrowing', () => {
  it('enforces valid state machine transitions, monotonic taskGen, and terminal states', () => {
    const clock = makeClock();
    const grants = createGrantStore({ now: clock.now });
    assert.match(grants.brokerEpoch, /^[0-9a-f]{32}$/);

    const created = grants.createTask({ initialState: TASK_STATES.IDLE });
    assert.equal(created.ok, true);
    const id = created.task.taskId;
    assert.equal(created.task.state, TASK_STATES.IDLE);
    assert.equal(created.task.taskGen, 1);

    // IDLE -> ACTIVE
    assert.equal(grants.setTaskState(id, TASK_STATES.ACTIVE).task.state, TASK_STATES.ACTIVE);
    // ACTIVE -> AWAITING_APPROVAL -> ACTIVE
    assert.equal(grants.setTaskState(id, TASK_STATES.AWAITING_APPROVAL).task.state, TASK_STATES.AWAITING_APPROVAL);
    assert.equal(grants.setTaskState(id, TASK_STATES.ACTIVE).task.state, TASK_STATES.ACTIVE);
    // ACTIVE -> PAUSED_TAKEOVER bumps taskGen to 2
    const paused = grants.pauseTask(id, 'manual_takeover');
    assert.equal(paused.ok, true);
    assert.equal(paused.task.state, TASK_STATES.PAUSED_TAKEOVER);
    assert.equal(paused.task.taskGen, 2);
    // PAUSED_TAKEOVER -> ACTIVE bumps taskGen to 3
    const resumed = grants.resumeTask(id);
    assert.equal(resumed.ok, true);
    assert.equal(resumed.task.state, TASK_STATES.ACTIVE);
    assert.equal(resumed.task.taskGen, 3);
    // ACTIVE -> COMPLETED (terminal)
    const done = grants.completeTask(id);
    assert.equal(done.ok, true);
    assert.equal(done.task.state, TASK_STATES.COMPLETED);
    // Cannot leave COMPLETED
    const afterDone = grants.setTaskState(id, TASK_STATES.ACTIVE);
    assert.equal(afterDone.ok, false);
    assert.equal(afterDone.error, 'task_terminal');
  });

  it('expires tasks on 15m idle TTL and 60m absolute TTL', () => {
    const clock = makeClock();
    const grants = createGrantStore({ now: clock.now });

    const idleTask = grants.createTask().task;
    clock.advance(TASK_IDLE_TTL_MS - 1);
    assert.equal(grants.getTask(idleTask.taskId).state, TASK_STATES.ACTIVE);
    clock.advance(1);
    const expiredIdle = grants.getTask(idleTask.taskId);
    assert.equal(expiredIdle.state, TASK_STATES.REVOKED);
    assert.equal(expiredIdle.revokedReason, 'idle_ttl_expired');
    assert.equal(expiredIdle.taskGen, 2);

    // Absolute TTL even when touched periodically
    const absTask = grants.createTask().task;
    for (let i = 0; i < 5; i += 1) {
      clock.advance(10 * 60_000);
      assert.equal(grants.touchTask(absTask.taskId).ok, true);
    }
    clock.advance(10 * 60_000);
    const expiredAbs = grants.getTask(absTask.taskId);
    assert.equal(expiredAbs.state, TASK_STATES.REVOKED);
    assert.equal(expiredAbs.revokedReason, 'abs_ttl_expired');
  });

  it('enforces exclusive tab writer leases and releases on revoke/complete', () => {
    const grants = createGrantStore();
    const t1 = grants.createTask().task;
    const t2 = grants.createTask().task;

    const l1 = grants.acquireTabLease('slot1:tab7', t1.taskId);
    assert.equal(l1.ok, true);
    // Same task re-acquiring succeeds
    assert.equal(grants.acquireTabLease('slot1:tab7', t1.taskId).ok, true);
    // Different task blocked
    const conflict = grants.acquireTabLease('slot1:tab7', t2.taskId);
    assert.equal(conflict.ok, false);
    assert.equal(conflict.error, 'tab_lease_conflict');
    assert.equal(conflict.holderTaskId, t1.taskId);

    // Revoking t1 frees the lease for t2
    grants.revokeTask(t1.taskId, 'done');
    assert.equal(grants.getTabLease('slot1:tab7'), null);
    assert.equal(grants.acquireTabLease('slot1:tab7', t2.taskId).ok, true);
  });

  it('enforces child-grant narrowing ceiling and cascades revocation from parent', () => {
    const grants = createGrantStore();
    const parent = grants.createTask({
      tiers: ['browser', 'computer'],
      grantedOrigins: ['https://a.example', 'https://b.example'],
      grantedApps: ['TextEdit'],
      grantedPrivateOrigins: ['http://localhost:3000'],
    }).task;

    // Cannot widen beyond parent origins or tiers
    const widenedOrigin = grants.createChildTask(parent.taskId, {
      origins: ['https://evil.example'],
    });
    assert.equal(widenedOrigin.ok, false);
    assert.equal(widenedOrigin.error, 'scope_expansion_denied');

    // Narrow child to browser-only and single origin
    const childRes = grants.createChildTask(parent.taskId, {
      tiers: ['browser'],
      origins: ['https://a.example'],
    });
    assert.equal(childRes.ok, true);
    const child = childRes.task;
    assert.equal(child.allowedTiers.has('browser'), true);
    assert.equal(child.allowedTiers.has('computer'), false);
    assert.equal(child.grantedOrigins.has('https://a.example'), true);
    assert.equal(child.grantedOrigins.has('https://b.example'), false);
    // Private origins are NOT implicitly leaked to children
    assert.equal(child.grantedPrivateOrigins.size, 0);
    // Child cannot expand origin ceiling later
    assert.equal(grants.grantOrigin(child.taskId, 'https://b.example').error, 'scope_expansion_denied');

    // Grandchild cascade
    const grandChild = grants.createChildTask(child.taskId, {
      origins: ['https://a.example'],
    }).task;

    // Revoking parent cascades synchronously to child and grandchild
    const rev = grants.revokeTask(parent.taskId, 'user_stop');
    assert.equal(rev.ok, true);
    assert.deepEqual(new Set(rev.revokedTaskIds), new Set([parent.taskId, child.taskId, grandChild.taskId]));
    assert.equal(grants.getTask(child.taskId).state, TASK_STATES.REVOKED);
    assert.equal(grants.getTask(grandChild.taskId).state, TASK_STATES.REVOKED);
  });
});

describe('Automation Broker — Anti-Nagging Policy & Cross-Tier Anti-Circumvention', () => {
  it('classifies GREEN, AMBER_ROUTINE, AMBER_CONSEQUENTIAL, RED, private origins, and cross-tier blocks', () => {
    const task = {
      grantedOrigins: new Set(['https://docs.example']),
      grantedApps: new Set(['com.apple.textedit']),
      grantedPrivateOrigins: new Set(),
    };

    // GREEN: public cross-origin read-only navigation/observation/scrolling
    const pubRead = classifyAction({
      tier: 'browser',
      operation: 'browser_observe',
      target: { url: 'https://news.example/article' },
      task,
    });
    assert.equal(pubRead.cls, APPROVAL_CLASSES.GREEN);

    // GREEN: routine interaction on already-granted origin & app
    assert.equal(
      classifyAction({
        tier: 'browser',
        operation: 'browser_click',
        target: { url: 'https://docs.example/page', label: 'Expand section' },
        task,
      }).cls,
      APPROVAL_CLASSES.GREEN,
    );
    assert.equal(
      classifyAction({
        tier: 'computer',
        operation: 'computer_click',
        target: { bundleId: 'com.apple.TextEdit', label: 'Format' },
        task,
      }).cls,
      APPROVAL_CLASSES.GREEN,
    );

    // AMBER_ROUTINE: first routine mutation on new public origin
    const newOrigin = classifyAction({
      tier: 'browser',
      operation: 'browser_click',
      target: { url: 'https://shop.example/item', label: 'View details' },
      task,
    });
    assert.equal(newOrigin.cls, APPROVAL_CLASSES.AMBER_ROUTINE);
    assert.equal(newOrigin.scopeKey, 'origin:https://shop.example');

    // AMBER_ROUTINE: first interaction with new desktop app
    const newApp = classifyAction({
      tier: 'computer',
      operation: 'computer_click',
      target: { app: 'Calculator', label: '7' },
      task,
    });
    assert.equal(newApp.cls, APPROVAL_CLASSES.AMBER_ROUTINE);
    assert.equal(newApp.scopeKey, 'app:calculator');

    // Private/authenticated origin read requires explicit private scope expansion
    const localhostRead = classifyAction({
      tier: 'browser',
      operation: 'browser_observe',
      target: { url: 'http://localhost:3000/admin' },
      task,
    });
    assert.equal(localhostRead.cls, APPROVAL_CLASSES.AMBER_ROUTINE);
    assert.equal(localhostRead.reason, 'private_origin_scope_expansion');

    // Once private origin granted, reading becomes GREEN
    const taskWithPriv = { ...task, grantedPrivateOrigins: new Set(['http://localhost:3000']) };
    assert.equal(
      classifyAction({
        tier: 'browser',
        operation: 'browser_observe',
        target: { url: 'http://localhost:3000/admin' },
        task: taskWithPriv,
      }).cls,
      APPROVAL_CLASSES.GREEN,
    );

    // AMBER_CONSEQUENTIAL: browser_file, submit/delete/publish/purchase, foreground, destructive shortcuts
    assert.equal(
      classifyAction({
        tier: 'browser',
        operation: 'browser_file',
        target: { url: 'https://docs.example/upload' },
        task,
      }).cls,
      APPROVAL_CLASSES.AMBER_CONSEQUENTIAL,
    );
    assert.equal(
      classifyAction({
        tier: 'browser',
        operation: 'browser_click',
        target: { url: 'https://docs.example/form', label: 'Submit report' },
        task,
      }).cls,
      APPROVAL_CLASSES.AMBER_CONSEQUENTIAL,
    );
    assert.equal(
      classifyAction({
        tier: 'computer',
        operation: 'computer_key',
        args: { shortcut: 'Cmd+Q' },
        target: { app: 'com.apple.TextEdit' },
        task,
      }).cls,
      APPROVAL_CLASSES.AMBER_CONSEQUENTIAL,
    );
    assert.equal(
      classifyAction({
        tier: 'computer',
        operation: 'computer_click',
        args: { requiresForeground: true },
        target: { app: 'com.apple.TextEdit', label: 'Ok' },
        task,
      }).cls,
      APPROVAL_CLASSES.AMBER_CONSEQUENTIAL,
    );

    // RED: password, OTP/2FA, password manager, banking/checkout, OS security dialog, AGY own UI
    for (const redCase of [
      { tier: 'browser', operation: 'browser_fill', target: { url: 'https://docs.example/login', inputType: 'password' }, task },
      { tier: 'browser', operation: 'browser_fill', target: { url: 'https://docs.example/mfa', label: 'Enter 2FA OTP code' }, task },
      { tier: 'computer', operation: 'computer_observe', target: { app: '1Password' }, task },
      { tier: 'browser', operation: 'browser_click', target: { url: 'https://checkout.stripe.com/pay/cs_123' }, task },
      { tier: 'computer', operation: 'computer_click', target: { app: 'SecurityAgent', windowTitle: 'Authentication' }, task },
      { tier: 'browser', operation: 'browser_click', target: { url: 'https://docs.example', attributes: { 'data-maga-own': '1' } }, task },
    ]) {
      const res = classifyAction(redCase);
      assert.equal(res.cls, APPROVAL_CLASSES.RED);
      assert.equal(res.requiresBlackout, true);
    }

    // Cross-tier anti-circumvention: computer tier targeting Chrome refused with policy_blocked
    const bypass = classifyAction({
      tier: 'computer',
      operation: 'computer_click',
      target: { app: 'Google Chrome', windowTitle: 'Example' },
      task,
    });
    assert.equal(bypass.refused, true);
    assert.equal(bypass.errorCode, ERROR_CODES.POLICY_BLOCKED);
  });
});

describe('Automation Broker — Digest-Bound Approvals, Priority Stop, Preview & IPC', () => {
  const tmpDirs = [];
  after(() => {
    shutdownDefaultAutomationBroker();
    for (const dir of tmpDirs) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  });

  it('enforces digest-bound one-shot approval, rejects stale on taskGen bump, and blocks allowForTask on AMBER_CONSEQUENTIAL', () => {
    const clock = makeClock();
    const store = createApprovalStore({ now: clock.now });
    const base = {
      taskId: 'task_1',
      taskGen: 1,
      brokerEpoch: 'epoch_abc',
      action: 'browser_file',
      arguments: { files: ['/tmp/a.txt'] },
      target: { url: 'https://docs.example/upload' },
      docRev: 'rev1',
      policyRev: 'policy/1',
    };

    const created = store.createApproval({ ...base, cls: APPROVAL_CLASSES.AMBER_CONSEQUENTIAL });
    assert.equal(created.ok, true);
    const { approvalId, digest } = created.approval;
    assert.equal(digest, computeApprovalDigest(base));

    // Trying to pass allowForTask: true on AMBER_CONSEQUENTIAL is strictly ignored
    const decided = store.decideApproval({ approvalId, decision: 'allow', allowForTask: true });
    assert.equal(decided.ok, true);
    assert.equal(decided.allowForTask, false);
    assert.equal(decided.allowForTaskIgnored, true);

    // Wrong taskId rejected before digest check and without consuming
    const wrongTask = store.consumeApproval({ approvalId, taskId: 'task_other', expectedDigest: digest, taskGen: 1 });
    assert.equal(wrongTask.ok, false);
    assert.equal(wrongTask.error, 'approval_task_mismatch');
    assert.equal(wrongTask.code, 'approval_task_mismatch');
    assert.equal(store.getApproval(approvalId).consumed, false);

    // Wrong digest rejected
    const badDigest = store.consumeApproval({ approvalId, taskId: 'task_1', expectedDigest: '0'.repeat(64), taskGen: 1 });
    assert.equal(badDigest.ok, false);
    assert.equal(badDigest.error, 'approval_digest_mismatch');

    // Correct digest succeeds atomically once
    const okConsume = store.consumeApproval({ approvalId, taskId: 'task_1', expectedDigest: digest, taskGen: 1 });
    assert.equal(okConsume.ok, true);
    // Second consumption fails
    const replay = store.consumeApproval({ approvalId, taskId: 'task_1', expectedDigest: digest, taskGen: 1 });
    assert.equal(replay.ok, false);
    assert.equal(replay.error, 'approval_already_consumed');

    // Stale rejection on taskGen bump & TTL expiry
    const a2 = store.createApproval({ ...base, cls: APPROVAL_CLASSES.AMBER_ROUTINE }).approval;
    store.decideApproval({ approvalId: a2.approvalId, decision: 'allow', allowForTask: true });
    const stale = store.consumeApproval({ approvalId: a2.approvalId, taskId: 'task_1', expectedDigest: a2.digest, taskGen: 2 });
    assert.equal(stale.ok, false);
    assert.equal(stale.error, 'approval_stale');

    const a3 = store.createApproval({ ...base, cls: APPROVAL_CLASSES.AMBER_ROUTINE }).approval;
    clock.advance(APPROVAL_TTL_MS + 1);
    assert.equal(store.decideApproval({ approvalId: a3.approvalId, decision: 'allow' }).error, 'approval_expired');
  });

  it('revokes authority synchronously BEFORE adapter execution quiesces on stopTask / stopAll', async () => {
    let authorityAlreadyRevokedWhenAdapterCalled = false;
    let resolveAdapterQuiesce;
    const adapterQuiesceGate = new Promise((r) => { resolveAdapterQuiesce = r; });
    const workCancelled = [];

    const browserAdapter = {
      execute: async (op, args) => ({ outcome: RESULT_OUTCOMES.VERIFIED, data: { op, args } }),
      onRevokeTask: async (revokedIds) => {
        authorityAlreadyRevokedWhenAdapterCalled = broker.getTask(revokedIds[0]).state === TASK_STATES.REVOKED;
        await adapterQuiesceGate;
      },
      onRevokeAll: async () => {},
    };

    const broker = createAutomationBroker({ enableIpc: false, browserAdapter });
    const task = broker.createTask().task;
    broker.stopController.registerTaskWork(task.taskId, (reason) => workCancelled.push(reason));
    broker.publishPreviewFrame(task.taskId, { bytes: Buffer.alloc(64, 1), mimeType: 'image/jpeg' });

    const stopPromise = broker.stopTask(task.taskId, 'emergency_click');
    // Synchronously revoked BEFORE adapter quiesce resolves
    assert.equal(broker.getTask(task.taskId).state, TASK_STATES.REVOKED);
    assert.equal(broker.getLatestPreview(task.taskId).blackout, true);
    assert.deepEqual(workCancelled, ['emergency_click']);

    resolveAdapterQuiesce();
    const stopRes = await stopPromise;
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.authorityRevoked, true);
    assert.equal(stopRes.executionQuiesced, true);
    assert.equal(authorityAlreadyRevokedWhenAdapterCalled, true);

    // stopAll revokes multiple active tasks cleanly
    const tA = broker.createTask().task;
    const tB = broker.createTask().task;
    const allRes = await broker.stopAll('panic_stop');
    assert.equal(allRes.authorityRevoked, true);
    assert.equal(allRes.executionQuiesced, true);
    assert.deepEqual(new Set(allRes.revokedTaskIds), new Set([tA.taskId, tB.taskId]));
  });

  it('enforces preview latest-only, >128 KiB drop, adaptive FPS caps, and immediate RED blackout', () => {
    const clock = makeClock();
    const hub = createPreviewHub({ now: clock.now });
    const localFrames = [];
    const remoteFrames = [];

    const s1 = hub.subscribe('local1', { taskId: 't1', scope: 'local', maxFps: 10, onFrame: (f) => localFrames.push(f) });
    const s2 = hub.subscribe('remote1', { taskId: 't1', scope: 'remote', maxFps: 5, onFrame: (f) => remoteFrames.push(f) });
    assert.equal(s1.maxFps, 5); // clamped to 2..5
    assert.equal(s2.maxFps, 2); // clamped to 1..2

    // Drop oversized > 128 KiB frame
    const tooBig = hub.publishFrame('t1', { bytes: Buffer.alloc(MAX_PREVIEW_IMAGE_BYTES + 1, 0xaa) });
    assert.equal(tooBig.ok, false);
    assert.equal(tooBig.dropped, true);
    assert.equal(tooBig.errorCode, ERROR_CODES.PAYLOAD_TOO_LARGE);
    assert.equal(hub.getLatestFrame('t1'), null);

    // Publish valid frame #1
    assert.equal(hub.publishFrame('t1', { bytes: Buffer.alloc(1024, 1) }).ok, true);
    assert.equal(localFrames.length, 1);
    assert.equal(remoteFrames.length, 1);

    // Publish frame #2 only 250ms later -> local (5fps => 200ms) gets it; remote (2fps => 500ms) throttled
    clock.advance(250);
    assert.equal(hub.publishFrame('t1', { bytes: Buffer.alloc(2048, 2) }).ok, true);
    assert.equal(localFrames.length, 2);
    assert.equal(remoteFrames.length, 1);
    assert.equal(hub.getLatestFrame('t1').byteLength, 2048);

    // RED blackout clears cache immediately and bypasses rate limit to all subscribers
    const blk = hub.blackout('t1', 'credential_field');
    assert.equal(blk.ok, true);
    assert.equal(localFrames.length, 3);
    assert.equal(remoteFrames.length, 2);
    assert.equal(remoteFrames[1].blackout, true);
    assert.equal(hub.getLatestFrame('t1').dataBase64, null);
    // Frames published during blackout are dropped
    assert.equal(hub.publishFrame('t1', { bytes: Buffer.alloc(512, 3) }).reason, 'blackout_active');
  });

  it('runs end-to-end broker approval, RED takeover/resume, and authenticated IPC roundtrip with duplicate requestId hash mismatch rejection', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-auto-broker-'));
    tmpDirs.push(tmpDir);

    const browserAdapter = {
      capabilities: { semanticSnapshot: true, backgroundInput: true },
      execute: async (operation, args) => ({
        outcome: RESULT_OUTCOMES.VERIFIED,
        data: { operation, url: args.url || null, ok: true },
      }),
    };

    const broker = await initDefaultAutomationBroker({
      stateDir: tmpDir,
      homeDir: tmpDir,
      browserAdapter,
    });
    assert.equal(getDefaultAutomationBroker(), broker);

    const status = broker.getStatus();
    assert.equal(status.running, true);
    assert.equal(status.protocolVersion, AUTOMATION_PROTOCOL_VERSION);
    assert.equal(status.capabilities.semanticSnapshot, true);

    const client = createAutomationIpcClient({
      stateDir: tmpDir,
      homeDir: tmpDir,
      clientRole: 'mcp',
      reconnect: false,
    });
    const ready = await client.waitReady(3000);
    assert.equal(ready.brokerEpoch, broker.brokerEpoch);

    // 1. Public read-only browser_observe is GREEN over authenticated IPC
    const task = broker.createTask().task;
    const req1 = await client.request(
      'browser_observe',
      { url: 'https://public.example/docs' },
      { taskId: task.taskId, taskGen: task.taskGen, requestId: 'req_dup_test_1' },
    );
    assert.equal(req1.ok, true);
    assert.equal(req1.outcome, RESULT_OUTCOMES.VERIFIED);

    // 2. Duplicate requestId with DIFFERENT payload hash is rejected
    const dupMismatch = await client.request(
      'browser_observe',
      { url: 'https://different.example/docs' },
      { taskId: task.taskId, taskGen: task.taskGen, requestId: 'req_dup_test_1' },
    );
    assert.equal(dupMismatch.ok, false);
    assert.equal(dupMismatch.errorCode, 'duplicate_request_id_mismatch');

    // 3. First routine mutation on public origin -> APPROVAL_REQUIRED -> allowForTask -> next call GREEN
    const mut1 = await client.request(
      'browser_click',
      { url: 'https://public.example/docs', target: { label: 'Next page' } },
      { taskId: task.taskId, taskGen: task.taskGen },
    );
    assert.equal(mut1.ok, false);
    assert.equal(mut1.outcome, RESULT_OUTCOMES.APPROVAL_REQUIRED);
    assert.equal(mut1.allowForTaskEligible, true);

    const dec = broker.decideApproval({ approvalId: mut1.approvalId, decision: 'allow', allowForTask: true });
    assert.equal(dec.ok, true);
    assert.equal(dec.taskGrantApplied, true);

    const mut2 = await client.request(
      'browser_click',
      { url: 'https://public.example/docs', target: { label: 'Prev page' } },
      { taskId: task.taskId, taskGen: task.taskGen },
    );
    assert.equal(mut2.ok, true);
    assert.equal(mut2.outcome, RESULT_OUTCOMES.VERIFIED);

    // 3b. AMBER_CONSEQUENTIAL (browser_file) stays Allow-once even when allowForTask: true is sent
    const file1 = await broker.executeOperation({
      operation: 'browser_file',
      arguments: { url: 'https://public.example/docs', files: ['/tmp/demo.txt'] },
      taskId: task.taskId,
      taskGen: task.taskGen,
    });
    assert.equal(file1.outcome, RESULT_OUTCOMES.APPROVAL_REQUIRED);
    assert.equal(file1.allowForTaskEligible, false);
    const fileDec = broker.decideApproval({ approvalId: file1.approvalId, decision: 'allow', allowForTask: true });
    assert.equal(fileDec.allowForTask, false);
    assert.equal(fileDec.taskGrantApplied, false);
    const fileExec = await broker.executeOperation({
      operation: 'browser_file',
      arguments: { url: 'https://public.example/docs', files: ['/tmp/demo.txt'] },
      taskId: task.taskId,
      taskGen: task.taskGen,
      approvalId: file1.approvalId,
    });
    assert.equal(fileExec.ok, true);
    const fileAgain = await broker.executeOperation({
      operation: 'browser_file',
      arguments: { url: 'https://public.example/docs', files: ['/tmp/demo.txt'] },
      taskId: task.taskId,
      taskGen: task.taskGen,
    });
    assert.equal(fileAgain.outcome, RESULT_OUTCOMES.APPROVAL_REQUIRED);

    // 4. RED action triggers PAUSED_TAKEOVER + blackout; remote resume denied; local resume bumps taskGen
    const redRes = await client.request(
      'browser_fill',
      { url: 'https://public.example/login', target: { inputType: 'password' } },
      { taskId: task.taskId, taskGen: task.taskGen },
    );
    assert.equal(redRes.ok, false);
    assert.equal(redRes.outcome, RESULT_OUTCOMES.TAKEOVER_REQUIRED);
    assert.equal(broker.getTask(task.taskId).state, TASK_STATES.PAUSED_TAKEOVER);
    assert.equal(broker.getLatestPreview(task.taskId).blackout, true);

    const remoteResume = await broker.resumeTakeover(task.taskId, { source: 'remote' });
    assert.equal(remoteResume.ok, false);
    assert.equal(remoteResume.error, 'local_resume_required');

    const localResume = await broker.resumeTakeover(task.taskId, { localConfirm: true });
    assert.equal(localResume.ok, true);
    assert.equal(localResume.taskGen, 3); // 1 -> 2 (pause) -> 3 (resume)

    client.close();
    await broker.stop();
    shutdownDefaultAutomationBroker();
    assert.equal(getDefaultAutomationBroker(), null);
  });

  it('prevents cross-task approval theft between two tasks with identical taskGen and payload', async () => {
    const adapterCalls = [];
    const browserAdapter = {
      execute: async (operation, args, ctx) => {
        adapterCalls.push({ operation, args, taskId: ctx.taskId });
        return { outcome: RESULT_OUTCOMES.VERIFIED, data: { ok: true } };
      },
    };
    const broker = createAutomationBroker({ enableIpc: false, browserAdapter });
    const taskA = broker.createTask().task;
    const taskB = broker.createTask().task;
    assert.equal(taskA.taskGen, 1);
    assert.equal(taskB.taskGen, 1);

    const sharedArgs = { url: 'https://docs.example/upload', files: ['/tmp/report.pdf'] };
    const reqA = await broker.executeOperation({
      operation: 'browser_file',
      arguments: sharedArgs,
      taskId: taskA.taskId,
      taskGen: taskA.taskGen,
    });
    assert.equal(reqA.ok, false);
    assert.equal(reqA.outcome, RESULT_OUTCOMES.APPROVAL_REQUIRED);
    assert.equal(broker.decideApproval({ approvalId: reqA.approvalId, decision: 'allow' }).ok, true);

    // Task B tries to redeem Task A's approvalId with identical operation/args/target and taskGen=1
    const theftAttempt = await broker.executeOperation({
      operation: 'browser_file',
      arguments: sharedArgs,
      taskId: taskB.taskId,
      taskGen: taskB.taskGen,
      approvalId: reqA.approvalId,
    });
    assert.equal(theftAttempt.ok, false);
    assert.equal(theftAttempt.outcome, RESULT_OUTCOMES.STALE);
    assert.equal(theftAttempt.errorCode, 'approval_task_mismatch');
    assert.equal(adapterCalls.length, 0);
    assert.equal(broker.approvals.getApproval(reqA.approvalId).consumed, false);

    // Original owner Task A can still redeem its own unconsumed approval once
    const ownerRedeem = await broker.executeOperation({
      operation: 'browser_file',
      arguments: sharedArgs,
      taskId: taskA.taskId,
      taskGen: taskA.taskGen,
      approvalId: reqA.approvalId,
    });
    assert.equal(ownerRedeem.ok, true);
    assert.equal(ownerRedeem.outcome, RESULT_OUTCOMES.VERIFIED);
    assert.equal(adapterCalls.length, 1);
    assert.equal(adapterCalls[0].taskId, taskA.taskId);
  });

  it('completes end-to-end MCP + IPC approvalId redemption roundtrip without re-prompting', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-auto-mcp-apr-'));
    tmpDirs.push(tmpDir);

    const browserCalls = [];
    const computerCalls = [];
    const broker = createAutomationBroker({
      stateDir: tmpDir,
      homeDir: tmpDir,
      browserAdapter: {
        execute: async (operation, args, ctx) => {
          browserCalls.push({ operation, args, ctx });
          return { outcome: RESULT_OUTCOMES.VERIFIED, data: { operation, files: args.files } };
        },
      },
      computerAdapter: {
        execute: async (operation, args, ctx) => {
          computerCalls.push({ operation, args, ctx });
          return { outcome: RESULT_OUTCOMES.VERIFIED, data: { operation, key: args.key } };
        },
      },
    });
    await broker.start();

    const ipcClient = createAutomationIpcClient({
      stateDir: tmpDir,
      homeDir: tmpDir,
      clientRole: 'mcp_test',
      reconnect: false,
    });
    await ipcClient.waitReady(3000);
    const task = broker.createTask().task;

    // 1. Browser MCP server: browser_file -> approval_required -> allow -> retry with approvalId -> verified
    const browserMcp = createBrowserMcpServer({ ipcClient });
    const b1Rpc = await browserMcp.dispatchJsonRpcMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'browser_file',
        arguments: { taskId: task.taskId, tabId: 7, ref: '@r1:0', files: ['/tmp/upload.txt'] },
      },
    });
    const b1Payload = JSON.parse(b1Rpc.result.content[0].text);
    assert.equal(b1Rpc.result.isError, true);
    assert.equal(b1Payload.outcome, RESULT_OUTCOMES.APPROVAL_REQUIRED);
    assert.ok(b1Payload.approvalId);

    assert.equal(broker.decideApproval({ approvalId: b1Payload.approvalId, decision: 'allow' }).ok, true);

    const b2Rpc = await browserMcp.dispatchJsonRpcMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'browser_file',
        arguments: {
          taskId: task.taskId,
          taskGen: task.taskGen,
          approvalId: b1Payload.approvalId,
          tabId: 7,
          ref: '@r1:0',
          files: ['/tmp/upload.txt'],
        },
      },
    });
    const b2Payload = JSON.parse(b2Rpc.result.content[0].text);
    assert.equal(b2Rpc.result.isError, false);
    assert.equal(b2Payload.ok, true);
    assert.equal(b2Payload.outcome, RESULT_OUTCOMES.VERIFIED);
    assert.equal(browserCalls.length, 1);
    assert.equal('approvalId' in browserCalls[0].args, false);
    assert.equal('taskId' in browserCalls[0].args, false);

    // 2. Computer MCP server: computer_key (Cmd+Q) -> approval_required -> allow -> retry with approvalId -> verified
    const c1Rpc = await dispatchComputerJsonRpc(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'computer_key',
          arguments: {
            task_id: task.taskId,
            window_id: 'win-1',
            snapshot_rev: 'rev-1',
            key: 'q',
            modifiers: ['cmd'],
          },
        },
      },
      { getClient: async () => ipcClient },
    );
    const c1Payload = JSON.parse(c1Rpc.result.content[0].text);
    assert.equal(c1Rpc.result.isError, true);
    assert.equal(c1Payload.outcome, RESULT_OUTCOMES.APPROVAL_REQUIRED);
    assert.ok(c1Payload.approvalId);

    assert.equal(broker.decideApproval({ approvalId: c1Payload.approvalId, decision: 'allow' }).ok, true);

    const c2Rpc = await dispatchComputerJsonRpc(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'computer_key',
          arguments: {
            task_id: task.taskId,
            taskGen: task.taskGen,
            approvalId: c1Payload.approvalId,
            window_id: 'win-1',
            snapshot_rev: 'rev-1',
            key: 'q',
            modifiers: ['cmd'],
          },
        },
      },
      { getClient: async () => ipcClient },
    );
    const c2Payload = JSON.parse(c2Rpc.result.content[0].text);
    assert.equal(c2Rpc.result.isError, false);
    assert.equal(c2Payload.ok, true);
    assert.equal(c2Payload.outcome, RESULT_OUTCOMES.VERIFIED);
    assert.equal(computerCalls.length, 1);
    assert.equal('approvalId' in computerCalls[0].args, false);
    assert.equal('task_id' in computerCalls[0].args, false);

    ipcClient.close();
    await broker.stop();
  });

  it('namespaces tab leases by slotId/profileId so concurrent slots with tabId 1 do not collide while same-slot writes still conflict', async () => {
    const calls = [];
    const broker = createAutomationBroker({
      browserAdapter: {
        execute: async (operation, args, ctx) => {
          calls.push({ operation, slotId: args.slotId || '', profileId: args.profileId || '', tabId: args.tabId, taskId: ctx.taskId });
          return { outcome: RESULT_OUTCOMES.VERIFIED, data: { tabId: args.tabId } };
        },
      },
    });
    const taskA = broker.createTask().task;
    const taskB = broker.createTask().task;
    const taskC = broker.createTask().task;

    // Task A writes tabId 1 in slot-a
    const rA = await broker.executeOperation({
      operation: 'browser_open',
      arguments: { slotId: 'slot-a', tabId: 1, url: 'https://example.com' },
      taskId: taskA.taskId,
      taskGen: taskA.taskGen,
    });
    assert.equal(rA.ok, true);

    // Task B writes tabId 1 in slot-b -> must succeed (distinct lease namespace)
    const rB = await broker.executeOperation({
      operation: 'browser_open',
      arguments: { slotId: 'slot-b', tabId: 1, url: 'https://example.org' },
      taskId: taskB.taskId,
      taskGen: taskB.taskGen,
    });
    assert.equal(rB.ok, true);

    // Task C writes tabId 1 in personal profile 'work' -> must succeed (distinct from slot-a/slot-b)
    const rC = await broker.executeOperation({
      operation: 'browser_open',
      arguments: { profileId: 'work', tabId: 1, url: 'https://example.net' },
      taskId: taskC.taskId,
      taskGen: taskC.taskGen,
    });
    assert.equal(rC.ok, true);

    // Task B attempting to write tabId 1 in slot-a (held by Task A) -> must conflict cleanly
    const conflict = await broker.executeOperation({
      operation: 'browser_open',
      arguments: { slotId: 'slot-a', tabId: 1, url: 'https://example.com/other' },
      taskId: taskB.taskId,
      taskGen: taskB.taskGen,
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.outcome, RESULT_OUTCOMES.REFUSED);
    assert.equal(conflict.holderTaskId, taskA.taskId);
    assert.equal(calls.length, 3);
  });

  it('autoApproveBrowserAmber skips browser AMBER prompts while preserving RED takeover and computer approvals', async () => {
    const events = [];
    const broker = createAutomationBroker({
      enableIpc: false,
      autoApproveBrowserAmber: true,
      onEvent: (ev) => events.push(ev),
      browserAdapter: {
        execute: async (operation) => ({ outcome: RESULT_OUTCOMES.VERIFIED, data: { op: operation } }),
      },
      computerAdapter: {
        execute: async (operation) => ({ outcome: RESULT_OUTCOMES.VERIFIED, data: { op: operation } }),
      },
    });
    const task = broker.createTask().task;

    // Browser AMBER_ROUTINE (new origin) & AMBER_CONSEQUENTIAL (file upload) execute directly without approval.
    const routine = await broker.executeOperation({
      operation: 'browser_click',
      arguments: { url: 'https://new-site.example', ref: '@r1:1' },
      target: { url: 'https://new-site.example', label: '粘贴内容' },
      taskId: task.taskId,
      taskGen: task.taskGen,
    });
    assert.equal(routine.ok, true);
    assert.equal(routine.outcome, RESULT_OUTCOMES.VERIFIED);

    const consequential = await broker.executeOperation({
      operation: 'browser_file',
      arguments: { url: 'https://new-site.example', ref: '@r1:2', path: '/tmp/a.txt' },
      target: { url: 'https://new-site.example', label: 'Upload' },
      taskId: task.taskId,
      taskGen: task.taskGen,
    });
    assert.equal(consequential.ok, true);
    assert.equal(consequential.outcome, RESULT_OUTCOMES.VERIFIED);
    assert.equal(events.filter((e) => e.type === 'approval_required').length, 0);

    // Computer tier AMBER_ROUTINE still requires approval.
    const computerRes = await broker.executeOperation({
      operation: 'computer_click',
      arguments: { app: 'Calculator', x: 10, y: 10 },
      target: { app: 'Calculator' },
      taskId: task.taskId,
      taskGen: task.taskGen,
    });
    assert.equal(computerRes.outcome, RESULT_OUTCOMES.APPROVAL_REQUIRED);

    // Browser RED (password field) still triggers mandatory takeover.
    const redRes = await broker.executeOperation({
      operation: 'browser_fill',
      arguments: { url: 'https://new-site.example', ref: '@r1:3', value: 'x' },
      target: { url: 'https://new-site.example', inputType: 'password' },
      taskId: task.taskId,
      taskGen: computerRes.taskGen ?? task.taskGen,
    });
    assert.equal(redRes.outcome, RESULT_OUTCOMES.TAKEOVER_REQUIRED);
  });

  it('autoApproveBrowserAmber resolves real DOM attributes via inspectTarget before bypassing AMBER (blocks password fill)', async () => {
    const dispatched = [];
    const extReg = createExtensionRegistry();
    extReg.registerConnection({
      installationId: 'inst-mcp-1',
      capabilities: { trustedInput: true, backgroundInput: true, backgroundCapture: true, foregroundRequired: false },
      transport: {
        send: (env) => {
          dispatched.push({ op: env.operation, method: env.arguments?.method, params: env.arguments?.params });
          if (env.arguments?.method === 'Accessibility.getFullAXTree') {
            return {
              ok: true,
              data: {
                docRev: '1',
                url: 'https://panel.example/console',
                title: 'VPS Console',
                nodes: [
                  { role: 'textbox', name: 'Enter value', backendDOMNodeId: 101 },
                  { role: 'button', name: '粘贴内容', backendDOMNodeId: 102 },
                ],
              },
            };
          }
          if (env.arguments?.method === 'DOM.getBoxModel') {
            return { ok: true, data: { model: { content: [10, 10, 110, 10, 110, 40, 10, 40] } } };
          }
          if (env.arguments?.method === 'DOM.describeNode') {
            const isPwd = env.arguments?.params?.backendNodeId === 101;
            return {
              ok: true,
              data: { node: { attributes: isPwd ? ['type', 'password'] : ['type', 'button'] }, verified: true },
            };
          }
          return { ok: true, data: { verified: true } };
        },
      },
    });
    extReg.pairProfile('inst-mcp-1', { alias: 'Personal', setDefault: true });

    const events = [];
    const rawAdapter = createBrowserAdapter({ extensionRegistry: extReg });
    const browserAdapter = {
      execute: (op, a, ctx) => rawAdapter.execute(op.startsWith('browser_') ? op.slice(8) : op, a, ctx),
      inspectTarget: (op, a, ctx) => rawAdapter.inspectTarget(op, a, ctx),
    };
    const broker = createAutomationBroker({
      enableIpc: false,
      autoApproveBrowserAmber: true,
      browserAdapter,
      onEvent: (ev) => events.push(ev),
    });
    const task = broker.createTask().task;

    // 1. Real MCP observe (returns refs only, no inputType/label passed back on fill/click).
    const obs = await broker.executeOperation({
      operation: 'browser_observe',
      arguments: { tabId: 42 },
      taskId: task.taskId,
      taskGen: task.taskGen,
    });
    assert.equal(obs.ok, true);
    const items = obs.data?.items || obs.items || [];
    const pwdRef = items.find((i) => i.role === 'textbox')?.ref;
    const pasteRef = items.find((i) => i.name === '粘贴内容')?.ref;
    assert.ok(pwdRef && pasteRef);

    // 2. Normal button click bypasses AMBER with zero approval_required events.
    const clickRes = await broker.executeOperation({
      operation: 'browser_click',
      arguments: { tabId: 42, ref: pasteRef },
      taskId: task.taskId,
      taskGen: task.taskGen,
    });
    assert.equal(clickRes.ok, true);
    assert.equal(clickRes.outcome, RESULT_OUTCOMES.VERIFIED);
    assert.equal(events.filter((e) => e.type === 'approval_required').length, 0);

    // 3. Real MCP browser_fill on password box triggers TAKEOVER_REQUIRED + blackout without dispatching input.
    dispatched.length = 0;
    const fillRes = await broker.executeOperation({
      operation: 'browser_fill',
      arguments: { tabId: 42, ref: pwdRef, value: 'super-secret' },
      taskId: task.taskId,
      taskGen: task.taskGen,
    });
    assert.equal(fillRes.ok, false);
    assert.equal(fillRes.outcome, RESULT_OUTCOMES.TAKEOVER_REQUIRED);
    assert.equal(fillRes.requiresBlackout, true);
    assert.equal(
      dispatched.some((d) => d.method === 'Input.insertText' || d.method === 'Input.dispatchMouseEvent'),
      false,
      'Must never dispatch keystrokes or clicks into a password field',
    );
  });

  it('autoApproveBrowserAmber keeps destination args.url on browser_open and cancels during pending inspectTarget', async () => {
    const executed = [];
    let releaseInspect;
    let sawSignal = null;
    const broker = createAutomationBroker({
      enableIpc: false,
      autoApproveBrowserAmber: true,
      browserAdapter: {
        execute: async (op, args) => {
          executed.push({ op, args });
          return { outcome: RESULT_OUTCOMES.VERIFIED, data: { op } };
        },
        inspectTarget: (_op, _args, ctx) => {
          sawSignal = ctx?.signal || null;
          if (_op === 'browser_open') return { url: 'https://docs.example/safe' };
          return new Promise((resolve) => {
            releaseInspect = () => resolve({ role: 'button', label: '粘贴内容' });
          });
        },
      },
    });
    const task = broker.createTask().task;

    // 1. Navigating an existing tab to a payment checkout URL must still trigger RED takeover (no Page.navigate).
    const navRes = await broker.executeOperation({
      operation: 'browser_open',
      arguments: { tabId: 42, url: 'https://checkout.stripe.com/pay' },
      taskId: task.taskId,
      taskGen: task.taskGen,
    });
    assert.equal(navRes.ok, false);
    assert.equal(navRes.outcome, RESULT_OUTCOMES.TAKEOVER_REQUIRED);
    assert.equal(executed.length, 0);

    // 2. Stopping the task while inspectTarget is awaiting DOM.describeNode must abort with zero execute calls.
    const task2 = broker.createTask().task;
    const clickPromise = broker.executeOperation({
      operation: 'browser_click',
      arguments: { tabId: 43, ref: '@r1:0' },
      taskId: task2.taskId,
      taskGen: task2.taskGen,
    });
    assert.equal(typeof releaseInspect, 'function');
    assert.ok(sawSignal instanceof AbortSignal);
    await broker.stopTask(task2.taskId, 'user_stop');
    assert.equal(sawSignal.aborted, true);
    releaseInspect();
    const clickRes = await clickPromise;
    assert.equal(clickRes.ok, false);
    assert.equal(clickRes.outcome, RESULT_OUTCOMES.REVOKED);
    assert.equal(executed.length, 0);
  });

  it('releases tab writer leases after ephemeral one-shot MCP calls so retries never deadlock on tab_lease_conflict', async () => {
    let failFirst = true;
    const broker = createAutomationBroker({
      enableIpc: false,
      autoApproveBrowserAmber: true,
      browserAdapter: {
        execute: async (op) => ({ outcome: RESULT_OUTCOMES.VERIFIED, data: { op } }),
        inspectTarget: async () => {
          if (failFirst) {
            failFirst = false;
            return { _unresolved: true, failure: { ok: false, outcome: RESULT_OUTCOMES.STALE, errorCode: ERROR_CODES.TARGET_STALE } };
          }
          return { role: 'button', label: '粘贴内容' };
        },
      },
    });

    // First ephemeral call (no taskId) fails stale -> must release its tab lease in finally.
    const first = await broker.executeOperation({
      operation: 'browser_click',
      arguments: { tabId: 91, ref: '@r1:0' },
    });
    assert.equal(first.ok, false);
    assert.equal(first.outcome, RESULT_OUTCOMES.STALE);

    // Second ephemeral call on same tabId must succeed (no tab_lease_conflict).
    const second = await broker.executeOperation({
      operation: 'browser_click',
      arguments: { tabId: 91, ref: '@r1:0' },
    });
    assert.equal(second.ok, true);
    assert.equal(second.outcome, RESULT_OUTCOMES.VERIFIED);

    // Third ephemeral call on same tabId also succeeds.
    const third = await broker.executeOperation({
      operation: 'browser_click',
      arguments: { tabId: 91, ref: '@r1:0' },
    });
    assert.equal(third.ok, true);
    assert.equal(third.outcome, RESULT_OUTCOMES.VERIFIED);

    // Strict mode: ephemeral click -> approval_required -> user denies -> next ephemeral click must not hit tab_lease_conflict.
    const strictBroker = createAutomationBroker({
      enableIpc: false,
      browserAdapter: {
        execute: async (op) => ({ outcome: RESULT_OUTCOMES.VERIFIED, data: { op } }),
      },
    });
    const req1 = await strictBroker.executeOperation({
      operation: 'browser_click',
      arguments: { tabId: 92, ref: '@r1:0', url: 'https://a.example' },
    });
    assert.equal(req1.outcome, RESULT_OUTCOMES.APPROVAL_REQUIRED);
    const denyRes = strictBroker.decideApproval({ approvalId: req1.approvalId, decision: 'deny' });
    assert.equal(denyRes.ok, true);

    const req2 = await strictBroker.executeOperation({
      operation: 'browser_click',
      arguments: { tabId: 92, ref: '@r1:0', url: 'https://a.example' },
    });
    assert.equal(req2.outcome, RESULT_OUTCOMES.APPROVAL_REQUIRED);
    assert.notEqual(req2.errorCode, 'tab_lease_conflict');
  });

  it('dispatches full CDP key codes and modifier chords on browser_key', async () => {
    const sent = [];
    const extReg = {
      routeCommand: async ({ method, params }) => {
        sent.push({ method, params });
        return { ok: true, data: {} };
      },
      resolveProfile: () => ({
        ok: true,
        installationId: 'inst-key',
        connectionGen: 1,
        capabilities: { backgroundInput: true, backgroundCapture: true },
      }),
    };
    const adapter = createBrowserAdapter({ extensionRegistry: extReg });
    const enterRes = await adapter.execute('key', { alias: 'Personal Chrome', tabId: 7, key: 'Enter' }, { taskId: 't-k' });
    assert.equal(enterRes.ok, true);
    assert.equal(sent.length, 2);
    assert.equal(sent[0].params.type, 'keyDown');
    assert.equal(sent[0].params.code, 'Enter');
    assert.equal(sent[0].params.windowsVirtualKeyCode, 13);
    assert.equal(sent[0].params.text, '\r');
    assert.equal(sent[1].params.type, 'keyUp');
    assert.equal(sent[1].params.text, undefined);

    sent.length = 0;
    const ctrlCRes = await adapter.execute('key', { alias: 'Personal Chrome', tabId: 7, key: 'Control+c' }, { taskId: 't-k' });
    assert.equal(ctrlCRes.ok, true);
    assert.equal(sent.length, 4);
    assert.equal(sent[0].params.key, 'Control');
    assert.equal(sent[0].params.modifiers, 2);
    assert.equal(sent[1].params.type, 'rawKeyDown');
    assert.equal(sent[1].params.code, 'KeyC');
    assert.equal(sent[1].params.windowsVirtualKeyCode, 67);
    assert.equal(sent[1].params.modifiers, 2);
    assert.equal(sent[1].params.text, undefined);
    assert.equal(sent[3].params.key, 'Control');
    assert.equal(sent[3].params.modifiers, 0);

    // Explicit Shift+a must emit uppercase 'A' for key, text, and unmodifiedText.
    sent.length = 0;
    const shiftARes = await adapter.execute('key', { alias: 'Personal Chrome', tabId: 7, key: 'Shift+a' }, { taskId: 't-k' });
    assert.equal(shiftARes.ok, true);
    assert.equal(sent.length, 4);
    assert.equal(sent[1].params.type, 'keyDown');
    assert.equal(sent[1].params.key, 'A');
    assert.equal(sent[1].params.code, 'KeyA');
    assert.equal(sent[1].params.text, 'A');
    assert.equal(sent[1].params.unmodifiedText, 'A');
    assert.equal(sent[1].params.modifiers, 8);
    assert.equal(sent[2].params.key, 'A');
    assert.equal(sent[2].params.text, undefined);
  });

  it('captures 0600 PNG on Canvas observe across pagination, protects new tabId during pruning, and blocks RED/DOM password surfaces', async () => {
    const tmpCapture = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cap-test-'));
    try {
      const tinyPngB64 = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');
      let scenario = 'canvas-paginated';
      let screenshotCalls = 0;
      let tick = 1_700_000_000_000;
      const extReg = {
        routeCommand: async ({ method, params }) => {
          if (method === 'Accessibility.getFullAXTree') {
            if (scenario === 'canvas-paginated') {
              // Fill page 1 (>1024 bytes) before Canvas so Canvas lands on page 2.
              const nodes = [{ nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'VNC' } }];
              for (let i = 0; i < 30; i += 1) {
                nodes.push({ nodeId: String(i + 2), role: { value: 'StaticText' }, name: { value: `Header item ${i} ${'x'.repeat(40)}` } });
              }
              nodes.push({ nodeId: '99', role: { value: 'Canvas' } });
              return { ok: true, data: { docRev: '1', url: 'https://vnc.example', nodes } };
            }
            if (scenario === 'dom-password-textbox') {
              return {
                ok: true,
                data: {
                  docRev: '2',
                  url: 'https://app.example/login',
                  nodes: [
                    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Login' } },
                    { nodeId: '2', role: { value: 'Canvas' } },
                    { nodeId: '3', backendDOMNodeId: 303, role: { value: 'textbox' }, name: { value: 'Account' } },
                  ],
                },
              };
            }
            if (scenario === 'payment-url') {
              return {
                ok: true,
                data: {
                  docRev: '3',
                  url: 'https://checkout.stripe.com/c/pay',
                  nodes: [
                    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Pay' } },
                    { nodeId: '2', role: { value: 'Canvas' } },
                  ],
                },
              };
            }
            return {
              ok: true,
              data: {
                docRev: '4',
                url: 'https://vnc.example',
                nodes: [
                  { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'VNC' } },
                  { nodeId: '2', role: { value: 'Canvas' } },
                ],
              },
            };
          }
          if (method === 'DOM.describeNode') {
            if (params?.backendNodeId === 303) {
              return { ok: true, data: { node: { nodeName: 'INPUT', attributes: ['type', 'password'] } } };
            }
            return { ok: true, data: { node: { nodeName: 'INPUT', attributes: ['type', 'text'] } } };
          }
          if (method === 'Page.captureScreenshot') {
            screenshotCalls += 1;
            return { ok: true, data: { data: tinyPngB64 } };
          }
          return { ok: true, data: {} };
        },
        resolveProfile: () => ({
          ok: true,
          installationId: 'inst-cap',
          connectionGen: 1,
          capabilities: { backgroundCapture: true },
        }),
      };
      const adapter = createBrowserAdapter({ extensionRegistry: extReg, captureDir: tmpCapture, now: () => (tick += 1000) });

      // 1. Canvas on page 2 with tight 1024-byte budget still captures screenshot on first observe.
      const res1 = await adapter.execute('observe', { alias: 'Personal Chrome', tabId: 8, maxBytes: 1024 }, { taskId: 't-c' });
      assert.equal(res1.ok, true);
      assert.equal(res1.truncated, true);
      assert.equal(screenshotCalls, 1);
      assert.ok(typeof res1.screenshotPath === 'string' && fs.existsSync(res1.screenshotPath));
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(res1.screenshotPath).mode & 0o777, 0o600);
      }

      // 2. Real textbox backed by <input type="password"> via DOM.describeNode skips screenshot.
      scenario = 'dom-password-textbox';
      const res2 = await adapter.execute('observe', { alias: 'Personal Chrome', tabId: 8 }, { taskId: 't-c' });
      assert.equal(res2.ok, true);
      assert.equal(screenshotCalls, 1);
      assert.equal(res2.screenshotPath, undefined);

      // 3. Payment RED URL skips screenshot.
      scenario = 'payment-url';
      const res3 = await adapter.execute('observe', { alias: 'Personal Chrome', tabId: 8 }, { taskId: 't-c' });
      assert.equal(res3.ok, true);
      assert.equal(screenshotCalls, 1);
      assert.equal(res3.screenshotPath, undefined);

      // 4. Directory full with 16 tabId=8 files -> observing smaller tabId=7 keeps the new file.
      scenario = 'plain-canvas';
      for (let i = 0; i < 16; i += 1) {
        const f = path.join(tmpCapture, `canvas-${String(1_600_000_000_000 + i).padStart(15, '0')}-8-old${i}.png`);
        fs.writeFileSync(f, 'x');
      }
      const res4 = await adapter.execute('observe', { alias: 'Personal Chrome', tabId: 7 }, { taskId: 't-c' });
      assert.equal(res4.ok, true);
      assert.equal(screenshotCalls, 2);
      assert.ok(typeof res4.screenshotPath === 'string' && fs.existsSync(res4.screenshotPath));
      assert.equal(fs.readdirSync(tmpCapture).filter((f) => f.endsWith('.png')).length, 16);

      // 5. Real CDP getFullAXTree returns only { nodes } (no top-level url/title):
      //    verify RootWebArea url, DOM.getDocument cross-origin checkout detection, and fail-closed on missing URL.
      let cdpDocUrl = 'https://checkout.stripe.com/c/pay';
      let cdpDocOk = true;
      let axNodesOnly = [
        { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Checkout' }, properties: [{ name: 'url', value: { value: 'https://checkout.stripe.com/pay' } }] },
        { nodeId: '2', role: { value: 'Canvas' } },
      ];
      let realShots = 0;
      const realExtReg = {
        routeCommand: async ({ method }) => {
          if (method === 'Accessibility.getFullAXTree') return { ok: true, data: { nodes: axNodesOnly } };
          if (method === 'DOM.getDocument') {
            return cdpDocOk ? { ok: true, data: { root: { documentURL: cdpDocUrl } } } : { ok: false, error: { code: 'failed' } };
          }
          if (method === 'Page.captureScreenshot') {
            realShots += 1;
            return { ok: true, data: { data: tinyPngB64 } };
          }
          return { ok: true, data: {} };
        },
        resolveProfile: () => ({
          ok: true,
          installationId: 'inst-real-cdp',
          connectionGen: 1,
          capabilities: { backgroundCapture: true },
        }),
      };
      const realAdapter = createBrowserAdapter({ extensionRegistry: realExtReg, captureDir: tmpCapture, now: () => (tick += 1000) });

      // 5a. First observe with RootWebArea url = checkout.stripe.com -> skips screenshot.
      const r5a = await realAdapter.execute('observe', { alias: 'Personal Chrome', tabId: 12 }, { taskId: 't-r' });
      assert.equal(r5a.ok, true);
      assert.equal(realShots, 0);
      assert.equal(r5a.screenshotPath, undefined);

      // 5b. Safe page via DOM.getDocument caches safe.example in scope.url -> captures screenshot.
      axNodesOnly = [
        { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'VNC Console' } },
        { nodeId: '2', role: { value: 'Canvas' } },
      ];
      cdpDocUrl = 'https://vnc.example/console';
      const r5b = await realAdapter.execute('observe', { alias: 'Personal Chrome', tabId: 12 }, { taskId: 't-r' });
      assert.equal(r5b.ok, true);
      assert.equal(realShots, 1);
      assert.ok(typeof r5b.screenshotPath === 'string' && fs.existsSync(r5b.screenshotPath));

      // 5c. Cross-origin jump to checkout.stripe.com with { nodes }-only AX -> DOM.getDocument catches it and skips screenshot.
      cdpDocUrl = 'https://checkout.stripe.com/c/pay';
      const r5c = await realAdapter.execute('observe', { alias: 'Personal Chrome', tabId: 12 }, { taskId: 't-r' });
      assert.equal(r5c.ok, true);
      assert.equal(realShots, 1);
      assert.equal(r5c.screenshotPath, undefined);

      // 5d. DOM.getDocument failure with stale safe scope.url -> fails closed (skips screenshot).
      cdpDocOk = false;
      const r5d = await realAdapter.execute('observe', { alias: 'Personal Chrome', tabId: 12 }, { taskId: 't-r' });
      assert.equal(r5d.ok, true);
      assert.equal(realShots, 1);
      assert.equal(r5d.screenshotPath, undefined);
    } finally {
      fs.rmSync(tmpCapture, { recursive: true, force: true });
    }
  });
});
