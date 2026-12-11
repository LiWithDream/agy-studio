/**
 * AGY Studio Remote Control — Step 1A Correctness Regression Tests
 * Covers:
 * 1. P0 reconnect snapshot cross-conversation attribution race & cascadeId mismatch rejection
 * 2. Rapid A -> B -> A selection switch (selectionGeneration guard)
 * 3. Out-of-order same-CID head snapshots (requestSerial guard) + pagination independence
 * 4. Socket replacement (connectionGeneration bump) invalidating pending snapshots & probe timers
 * 5. Gateway ws-server welcome-buffer >512 overflow signaling + ws-client bounded resync
 * 6. Single liveness probe per socket generation (4 lifecycle events coalesced, inbound proof-of-life)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { waitFor } from './helpers/wait.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GW_DIR = path.join(REPO, 'remote', 'gateway');
const PWA_DIR = path.join(REPO, 'remote', 'pwa');

const configMod = await import(pathToFileURL(path.join(GW_DIR, 'config.mjs')).href);
const serverMod = await import(pathToFileURL(path.join(GW_DIR, 'server.mjs')).href);
const wsClientMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'ws-client.mjs')).href);
const tapSessionMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'tap-session.mjs')).href);

const CID_A = '11111111-1111-4111-8111-111111111111';
const CID_B = '22222222-2222-4222-8222-222222222222';

async function generateTestIdentity(deviceId = 'dev-correctness-1') {
  const kp = await crypto.webcrypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign', 'verify']
  );
  return { deviceId, privateKey: kp.privateKey, publicKey: kp.publicKey, role: 'steer' };
}

async function signHello(privateKey, { nonce, deviceId, lastSeq = 0, lastEpoch = '' }) {
  const payload = `maga-remote/1:hello:${nonce}:${deviceId}:${lastSeq ?? 0}:${lastEpoch || ''}`;
  const sigBuf = await crypto.webcrypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    privateKey,
    new TextEncoder().encode(payload)
  );
  return Buffer.from(sigBuf).toString('base64url');
}

function makeMaskedClientFrame(opcode, payloadBuf = Buffer.alloc(0)) {
  const mask = crypto.randomBytes(4);
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | len]);
  } else if (len <= 0xffff) {
    header = Buffer.from([0x80 | opcode, 0x80 | 126, (len >>> 8) & 0xff, len & 0xff]);
  } else {
    header = Buffer.allocUnsafe(10);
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
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/ws',
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key,
        ...headers,
      },
    });
    req.on('upgrade', (res, socket, head) => resolve({ status: res.statusCode, socket, head }));
    req.on('error', reject);
    req.end();
  });
}

function readServerFrames(socket, initialBuf = Buffer.alloc(0)) {
  let buf = Buffer.from(initialBuf);
  const queue = [];
  const waiters = [];

  const pump = () => {
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const len7 = b1 & 0x7f;
      let off = 2;
      let len = len7;
      if (len7 === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len7 === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      if (buf.length < off + len) return;
      const payload = buf.subarray(off, off + len);
      buf = buf.subarray(off + len);
      const frame = { opcode: b0 & 0x0f, payload };
      if (waiters.length > 0) {
        waiters.shift()(frame);
      } else {
        queue.push(frame);
      }
    }
  };

  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    pump();
  });
  pump();

  return {
    nextFrame(timeoutMs = 3000) {
      if (queue.length > 0) return Promise.resolve(queue.shift());
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => {
          const idx = waiters.indexOf(onFrame);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error('ws_read_timeout'));
        }, timeoutMs);
        const onFrame = (f) => {
          clearTimeout(t);
          resolve(f);
        };
        waiters.push(onFrame);
      });
    },
  };
}

function installBrowserMockEnv({ autoRespond = null } = {}) {
  const keys = ['window', 'document', 'fetch', 'WebSocket', 'localStorage', 'navigator'];
  const saved = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));

  const winListeners = new Map();
  const docListeners = new Map();
  const sockets = [];
  let nonceSeq = 0;

  const addListener = (map, ev, fn) => {
    if (!map.has(ev)) map.set(ev, new Set());
    map.get(ev).add(fn);
  };
  const removeListener = (map, ev, fn) => {
    map.get(ev)?.delete(fn);
  };

  class ControllableMockWs {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    constructor(url) {
      this.url = url;
      this.readyState = ControllableMockWs.OPEN;
      this._handlers = new Map();
      this.sent = [];
      this.closeEvents = [];
      sockets.push(this);
      setTimeout(() => {
        if (this.readyState === ControllableMockWs.OPEN) {
          this.emit('open', {});
        }
      }, 0);
    }

    addEventListener(ev, fn) {
      if (!this._handlers.has(ev)) this._handlers.set(ev, new Set());
      this._handlers.get(ev).add(fn);
    }

    emit(ev, payload) {
      for (const fn of Array.from(this._handlers.get(ev) || [])) {
        fn(payload);
      }
    }

    emitJson(obj) {
      this.emit('message', { data: JSON.stringify(obj) });
    }

    send(raw) {
      const msg = JSON.parse(raw);
      this.sent.push(msg);
      autoRespond?.(this, msg);
    }

    close(code = 1000, reason = '') {
      if (this.readyState === ControllableMockWs.CLOSED) return;
      this.readyState = ControllableMockWs.CLOSED;
      this.closeEvents.push({ code, reason });
      this.emit('close', { code, reason });
    }
  }

  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      location: { protocol: 'https:', host: 'remote.example.test' },
      addEventListener: (ev, fn) => addListener(winListeners, ev, fn),
      removeEventListener: (ev, fn) => removeListener(winListeners, ev, fn),
    },
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    writable: true,
    value: {
      visibilityState: 'visible',
      addEventListener: (ev, fn) => addListener(docListeners, ev, fn),
      removeEventListener: (ev, fn) => removeListener(docListeners, ev, fn),
    },
  });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    value: { onLine: true },
  });
  const storage = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
  });
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    writable: true,
    value: async () => {
      nonceSeq += 1;
      return { ok: true, status: 200, json: async () => ({ nonce: `n-${nonceSeq}` }) };
    },
  });
  Object.defineProperty(globalThis, 'WebSocket', {
    configurable: true,
    writable: true,
    value: ControllableMockWs,
  });

  return {
    sockets,
    dispatchWindow(ev) {
      for (const fn of Array.from(winListeners.get(ev) || [])) fn();
    },
    dispatchDocument(ev) {
      for (const fn of Array.from(docListeners.get(ev) || [])) fn();
    },
    restore() {
      for (const [k, desc] of saved.entries()) {
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete globalThis[k];
      }
    },
  };
}

function createHarnessState(identity) {
  return {
    identity,
    wsStatus: 'disconnected',
    wsDetail: '',
    wsRttMs: null,
    hostAttached: true,
    source: 'cdp',
    capabilities: {},
    conversations: [],
    tapProjects: [],
    tapProjectSortMode: 'recent',
    selectedId: '',
    mobileView: 'list',
    mobileTab: 'chats',
    inboxOpen: false,
    inboxData: null,
    includeSubagents: false,
    snapshots: new Map(),
    streams: new Map(),
    draftText: '',
    draftMedia: [],
    draftMediaByCid: new Map(),
    draftIdempotencyKey: '',
    loadingOlderCid: '',
    turboConfirmedCids: new Set(),
    newChatTurboDefault: false,
    turboWriteConfirmed: false,
    resumeState: null,
    studioOverview: null,
    modelCatalog: null,
    modelPopoverOpen: false,
    contextPopoverOpen: false,
    streamStartedAt: 0,
    actionError: '',
    actionNotice: '',
    snapshotLoading: false,
    snapshotError: '',
    pendingFocusTarget: '',
    slashCommands: [],
    sendBusy: false,
  };
}

function createControllerForTest(state) {
  const noop = () => {};
  return tapSessionMod.createTapSessionController({
    state,
    alertManager: {
      observeConversations: noop,
      markRead: noop,
      isEnabled: () => false,
      isIncludeProjectEnabled: () => false,
      getUnreadIds: () => new Set(),
    },
    mobileHistory: { bind: noop, enterDetail: noop },
    getWorkspaceRefs: () => null,
    getResolvedLayoutMode: () => 'desktop',
    ensureGlobalUiListeners: noop,
    updateGlobalPreset: noop,
    setActionNotice: noop,
    resetCancelConfirm: noop,
    refreshModels: noop,
    refreshDecisionInbox: noop,
    renderWorkspace: noop,
    renderTopStatus: noop,
    renderStudioPanels: noop,
    renderFilterChips: noop,
    renderSidebarProjectsBar: noop,
    renderSidebarList: noop,
    renderDetailTimeline: noop,
    renderDecisionInbox: noop,
    renderMoreMenu: noop,
    syncComposerControls: noop,
  });
}

test('P0: delayed reconnect snapshot for A arriving after selecting B leaves B completely uncontaminated', async () => {
  const identity = await generateTestIdentity();
  const pendingSnapReqs = [];
  const env = installBrowserMockEnv({
    autoRespond(sock, msg) {
      if (msg.type === 'hello') {
        sock.emitJson({
          type: 'welcome',
          epoch: 'ep-1',
          seq: 1,
          health: { hostAttached: true, globalPreset: 2 },
          conversations: [],
        });
      } else if (msg.type === 'req' && msg.method === 'convo.snapshot') {
        pendingSnapReqs.push({ sock, reqId: msg.reqId, params: msg.params });
      } else if (msg.type === 'req') {
        sock.emitJson({ type: 'res', reqId: msg.reqId, ok: true, result: { ok: true } });
      }
    },
  });

  const state = createHarnessState(identity);
  const controller = createControllerForTest(state);
  try {
    controller.startWorkspaceSession();
    await waitFor(() => env.sockets.length === 1 && state.wsStatus === 'connected', { timeout: 2000 });

    // Initial selection of A completes cleanly
    const selA = controller.selectConversation(CID_A);
    await waitFor(() => pendingSnapReqs.length >= 1, { timeout: 2000 });
    const initA = pendingSnapReqs.shift();
    initA.sock.emitJson({
      type: 'res',
      reqId: initA.reqId,
      ok: true,
      result: {
        cascadeId: CID_A,
        status: 'IDLE',
        steps: [{ idx: 0, type: 'USER_INPUT', status: 'DONE', text: 'Initial A' }],
        waitingSteps: [],
        streamingText: '',
        resumeState: null,
      },
    });
    await selA;

    // Trigger reconnect: socket 1 closes with network_switch -> socket 2 connects and dispatches syncWatchOnServer(A)
    env.sockets[0].close(4000, 'network_switch');
    await waitFor(
      () => env.sockets.length >= 2 && pendingSnapReqs.some((r) => r.sock === env.sockets[1] && r.params.cascadeId === CID_A),
      { timeout: 3000 }
    );
    const reconnectSnapA = pendingSnapReqs.find((r) => r.sock === env.sockets[1] && r.params.cascadeId === CID_A);

    // While reconnect snapshot for A is still in flight, user switches to B
    const selB = controller.selectConversation(CID_B);
    await waitFor(
      () => pendingSnapReqs.some((r) => r.sock === env.sockets[1] && r.params.cascadeId === CID_B),
      { timeout: 2000 }
    );
    const snapBReq = pendingSnapReqs.find((r) => r.sock === env.sockets[1] && r.params.cascadeId === CID_B);

    // B resolves cleanly first
    snapBReq.sock.emitJson({
      type: 'res',
      reqId: snapBReq.reqId,
      ok: true,
      result: {
        cascadeId: CID_B,
        status: 'IDLE',
        steps: [{ idx: 0, type: 'USER_INPUT', status: 'DONE', text: 'Only B message' }],
        waitingSteps: [],
        streamingText: '',
        resumeState: null,
      },
    });
    await selB;

    // Now the delayed reconnect snapshot for A finally arrives (with stream, waiting card, and resumeState!)
    reconnectSnapA.sock.emitJson({
      type: 'res',
      reqId: reconnectSnapA.reqId,
      ok: true,
      result: {
        cascadeId: CID_A,
        status: 'RUNNING',
        steps: [
          { idx: 0, type: 'USER_INPUT', status: 'DONE', text: 'A secret prompt' },
          { idx: 1, type: 'PLANNER_RESPONSE', status: 'RUNNING', text: 'A partial reply' },
        ],
        waitingSteps: [{ stepIndex: 1, title: 'A approval card', waitingStepHash: 'sha-a' }],
        streamingText: 'A live stream text',
        resumeState: { ok: true, interrupted: true, lastIdx: 1, reason: 'aborted' },
      },
    });
    await new Promise((r) => setTimeout(r, 25));

    // Assert B has ZERO steps/stream/resume/waiting cards from A
    assert.equal(state.selectedId, CID_B);
    const bSnap = state.snapshots.get(CID_B);
    assert.equal(bSnap.steps.length, 1);
    assert.equal(bSnap.steps[0].text, 'Only B message');
    assert.deepEqual(bSnap.waitingSteps, []);
    assert.equal(state.streams.has(CID_B), false);
    assert.equal(state.resumeState, null);

    // Also verify applySnapshot directly rejects mismatched snap.cascadeId
    const rejected = controller.applySnapshot(CID_B, {
      cascadeId: CID_A,
      status: 'RUNNING',
      steps: [{ idx: 0, text: 'spoofed' }],
    });
    assert.equal(rejected, false);
    assert.equal(state.snapshots.get(CID_B).steps[0].text, 'Only B message');
  } finally {
    controller.dispose();
    env.restore();
  }
});

test('P0: rapid A -> B -> A switch rejects stale A reply from earlier selectionGeneration', async () => {
  const identity = await generateTestIdentity();
  const snapReqs = [];
  const env = installBrowserMockEnv({
    autoRespond(sock, msg) {
      if (msg.type === 'hello') {
        sock.emitJson({
          type: 'welcome',
          epoch: 'ep-aba',
          seq: 1,
          health: { hostAttached: true, globalPreset: 2 },
          conversations: [],
        });
      } else if (msg.type === 'req' && msg.method === 'convo.snapshot') {
        snapReqs.push({ sock, reqId: msg.reqId, params: msg.params });
      } else if (msg.type === 'req') {
        sock.emitJson({ type: 'res', reqId: msg.reqId, ok: true, result: { ok: true } });
      }
    },
  });

  const state = createHarnessState(identity);
  const controller = createControllerForTest(state);
  try {
    controller.startWorkspaceSession();
    await waitFor(() => state.wsStatus === 'connected', { timeout: 2000 });

    const pA1 = controller.selectConversation(CID_A);
    const pB = controller.selectConversation(CID_B);
    const pA2 = controller.selectConversation(CID_A);
    await waitFor(() => snapReqs.length === 3, { timeout: 2000 });

    const [reqA1, reqB, reqA2] = snapReqs;
    assert.equal(reqA1.params.cascadeId, CID_A);
    assert.equal(reqB.params.cascadeId, CID_B);
    assert.equal(reqA2.params.cascadeId, CID_A);

    // Resolve OLD A (selectionGeneration 1) BEFORE fresh A (selectionGeneration 3)
    reqA1.sock.emitJson({
      type: 'res',
      reqId: reqA1.reqId,
      ok: true,
      result: {
        cascadeId: CID_A,
        status: 'IDLE',
        steps: [{ idx: 0, type: 'USER_INPUT', status: 'DONE', text: 'STALE A GEN 1' }],
        waitingSteps: [],
        streamingText: '',
        resumeState: { ok: true, interrupted: true, lastIdx: 0 },
      },
    });
    await pA1;

    // Stale A reply must be rejected even though state.selectedId === CID_A
    assert.equal(state.snapshots.has(CID_A), false);
    assert.equal(state.resumeState, null);
    assert.equal(state.snapshotLoading, true);

    // Resolve B (superseded) — must also not pollute anything
    reqB.sock.emitJson({
      type: 'res',
      reqId: reqB.reqId,
      ok: true,
      result: { cascadeId: CID_B, status: 'IDLE', steps: [{ idx: 0, text: 'OLD B' }], waitingSteps: [] },
    });
    await pB;
    assert.equal(state.snapshots.has(CID_B), false);

    // Resolve FRESH A (selectionGeneration 3) -> accepted!
    reqA2.sock.emitJson({
      type: 'res',
      reqId: reqA2.reqId,
      ok: true,
      result: {
        cascadeId: CID_A,
        status: 'IDLE',
        steps: [{ idx: 0, type: 'USER_INPUT', status: 'DONE', text: 'FRESH A GEN 3' }],
        waitingSteps: [],
        streamingText: '',
        resumeState: null,
      },
    });
    await pA2;

    assert.equal(state.selectedId, CID_A);
    assert.equal(state.snapshotLoading, false);
    assert.equal(state.snapshots.get(CID_A)?.steps?.[0]?.text, 'FRESH A GEN 3');
  } finally {
    controller.dispose();
    env.restore();
  }
});

test('P0: out-of-order same-CID head snapshots ignore stale serial 1 while keeping older-page pagination intact', async () => {
  const identity = await generateTestIdentity();
  const snapReqs = [];
  const env = installBrowserMockEnv({
    autoRespond(sock, msg) {
      if (msg.type === 'hello') {
        sock.emitJson({
          type: 'welcome',
          epoch: 'ep-ooo',
          seq: 1,
          health: { hostAttached: true, globalPreset: 2 },
          conversations: [],
        });
      } else if (msg.type === 'req' && msg.method === 'convo.snapshot') {
        snapReqs.push({ sock, reqId: msg.reqId, params: msg.params });
      } else if (msg.type === 'req') {
        sock.emitJson({ type: 'res', reqId: msg.reqId, ok: true, result: { ok: true } });
      }
    },
  });

  const state = createHarnessState(identity);
  const controller = createControllerForTest(state);
  try {
    controller.startWorkspaceSession();
    await waitFor(() => state.wsStatus === 'connected', { timeout: 2000 });

    // Select A and immediately fire a second head refresh so two head requests are in flight
    const head1 = controller.selectConversation(CID_A);
    const head2 = controller.fetchAndRenderSnapshot(CID_A);
    await waitFor(() => snapReqs.length === 2, { timeout: 2000 });
    const [req1, req2] = snapReqs;

    // Resolve serial 2 FIRST
    req2.sock.emitJson({
      type: 'res',
      reqId: req2.reqId,
      ok: true,
      result: {
        cascadeId: CID_A,
        status: 'IDLE',
        steps: [
          { idx: 10, type: 'USER_INPUT', status: 'DONE', text: 'HEAD-2-10' },
          { idx: 11, type: 'PLANNER_RESPONSE', status: 'DONE', text: 'HEAD-2-11' },
        ],
        hasMore: true,
        nextBeforeIdx: 10,
        waitingSteps: [],
        streamingText: '',
        resumeState: null,
      },
    });
    await head2;
    assert.deepEqual(
      state.snapshots.get(CID_A).steps.map((s) => s.text),
      ['HEAD-2-10', 'HEAD-2-11']
    );

    // Resolve serial 1 SECOND -> MUST be ignored
    req1.sock.emitJson({
      type: 'res',
      reqId: req1.reqId,
      ok: true,
      result: {
        cascadeId: CID_A,
        status: 'IDLE',
        steps: [{ idx: 10, type: 'USER_INPUT', status: 'DONE', text: 'STALE-HEAD-1' }],
        hasMore: true,
        nextBeforeIdx: 10,
        waitingSteps: [],
        streamingText: '',
        resumeState: null,
      },
    });
    await head1;
    assert.deepEqual(
      state.snapshots.get(CID_A).steps.map((s) => s.text),
      ['HEAD-2-10', 'HEAD-2-11']
    );

    // Start older-page pagination (beforeIdx: 10), and while it's in flight accept a newer head snapshot (serial 3)
    const pagePromise = controller.handleLoadOlderMessages(CID_A, 10);
    const head3Promise = controller.fetchAndRenderSnapshot(CID_A);
    await waitFor(() => snapReqs.length === 4, { timeout: 2000 });
    const pageReq = snapReqs[2];
    const head3Req = snapReqs[3];
    assert.equal(pageReq.params.beforeIdx, 10);
    assert.equal(head3Req.params.beforeIdx, undefined);

    // Head serial 3 resolves BEFORE older page
    head3Req.sock.emitJson({
      type: 'res',
      reqId: head3Req.reqId,
      ok: true,
      result: {
        cascadeId: CID_A,
        status: 'IDLE',
        steps: [
          { idx: 10, type: 'USER_INPUT', status: 'DONE', text: 'HEAD-3-10' },
          { idx: 11, type: 'PLANNER_RESPONSE', status: 'DONE', text: 'HEAD-3-11' },
          { idx: 12, type: 'PLANNER_RESPONSE', status: 'DONE', text: 'HEAD-3-12' },
        ],
        hasMore: true,
        nextBeforeIdx: 10,
        waitingSteps: [],
        streamingText: '',
        resumeState: null,
      },
    });
    await head3Promise;

    // Now older page resolves — MUST NOT be discarded by head serial 3!
    pageReq.sock.emitJson({
      type: 'res',
      reqId: pageReq.reqId,
      ok: true,
      result: {
        cascadeId: CID_A,
        status: 'IDLE',
        steps: [
          { idx: 8, type: 'USER_INPUT', status: 'DONE', text: 'OLDER-8' },
          { idx: 9, type: 'PLANNER_RESPONSE', status: 'DONE', text: 'OLDER-9' },
        ],
        hasMore: false,
        nextBeforeIdx: null,
      },
    });
    await pagePromise;

    assert.deepEqual(
      state.snapshots.get(CID_A).steps.map((s) => s.idx),
      [8, 9, 10, 11, 12]
    );
    assert.equal(state.snapshots.get(CID_A).hasMore, false);
  } finally {
    controller.dispose();
    env.restore();
  }
});

test('P0/P1: socket replacement (connectionGeneration bump) invalidates old pending snapshot & old probe timer', async () => {
  const identity = await generateTestIdentity();
  const snapshotsDelivered = [];
  const snapReqs = [];
  const env = installBrowserMockEnv({
    autoRespond(sock, msg) {
      if (msg.type === 'hello') {
        sock.emitJson({
          type: 'welcome',
          epoch: 'ep-gen',
          seq: 1,
          health: { hostAttached: true },
          conversations: [],
        });
      } else if (msg.type === 'req' && msg.method === 'convo.snapshot') {
        snapReqs.push({ sock, reqId: msg.reqId, params: msg.params });
      } else if (msg.type === 'req') {
        sock.emitJson({ type: 'res', reqId: msg.reqId, ok: true, result: { ok: true } });
      }
    },
  });

  let client = null;
  try {
    client = wsClientMod.createRemoteWsClient(identity, {
      resumeProbeMs: 45,
      onSnapshot: (cid, snap, meta) => snapshotsDelivered.push({ cid, snap, meta }),
    });
    await waitFor(() => env.sockets.length === 1 && client.getStats().connected, { timeout: 2000 });
    const sock1 = env.sockets[0];
    const gen1 = client.getStats().connectionGeneration;

    // Start a pending watch snapshot and an active liveness probe on Socket 1
    const watch1 = client.watchConversation(CID_A).catch(() => null);
    await waitFor(() => snapReqs.length === 1, { timeout: 2000 });
    const sock1SnapReq = snapReqs[0];
    env.dispatchWindow('focus');
    assert.equal(client.getStats().probeInFlight, true);

    // Replace Socket 1 before either the snapshot or the 45ms probe timer completes
    sock1.close(4000, 'network_switch');
    await watch1;

    await waitFor(() => env.sockets.length === 2 && client.getStats().connected, { timeout: 3000 });
    const sock2 = env.sockets[1];
    const gen2 = client.getStats().connectionGeneration;
    assert.ok(gen2 > gen1, 'replacement socket must have strictly higher connectionGeneration');

    // Attempt to emit a late response on closed Socket 1 -> must be ignored
    sock1.emitJson({
      type: 'res',
      reqId: sock1SnapReq.reqId,
      ok: true,
      result: { cascadeId: CID_A, status: 'IDLE', steps: [{ idx: 0, text: 'STALE SOCK1' }] },
    });

    // Wait well past Socket 1's 45ms probe timeout -> Socket 2 must stay OPEN & connected
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(sock2.readyState, 1, 'stale probe timer from socket 1 must NOT close socket 2');
    assert.equal(client.getStats().connected, true);

    // Socket 2's reconnect snapshot resolves cleanly with gen2 metadata
    const sock2SnapReq = snapReqs.find((r) => r.sock === sock2 && r.params.cascadeId === CID_A);
    assert.ok(sock2SnapReq, 'socket 2 should dispatch syncWatchOnServer snapshot for CID_A');
    sock2.emitJson({
      type: 'res',
      reqId: sock2SnapReq.reqId,
      ok: true,
      result: { cascadeId: CID_A, status: 'IDLE', steps: [{ idx: 0, text: 'FRESH SOCK2' }] },
    });
    await waitFor(() => snapshotsDelivered.length === 1, { timeout: 2000 });
    assert.equal(snapshotsDelivered[0].cid, CID_A);
    assert.equal(snapshotsDelivered[0].meta.connectionGeneration, gen2);
    assert.equal(snapshotsDelivered[0].meta.requestedCid, CID_A);
    assert.equal(snapshotsDelivered[0].snap.steps[0].text, 'FRESH SOCK2');
  } finally {
    client?.dispose();
    env.restore();
  }
});

test('P1: ws-server welcome-buffer overflow (>512 frames) surfaces overflow/resyncRequired & ws-client triggers bounded resync', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-rem-ovf-'));
  const remoteDir = path.join(tmpRoot, 'remote');
  const distDir = path.join(tmpRoot, 'dist');
  fs.mkdirSync(remoteDir, { recursive: true });
  fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><html><body>ok</body></html>');

  let gw = null;
  const openSockets = [];
  try {
    let tapListener = null;
    let releaseList = null;
    let releaseHealth = null;
    let holdHealth = false;
    const mockUds = {
      onTap: (fn) => {
        tapListener = fn;
        return () => {
          tapListener = null;
        };
      },
      onConnect: () => () => {},
      request: async (method) => {
        if (method === 'convo.list') {
          await new Promise((r) => {
            releaseList = r;
          });
          return { source: 'cdp', globalPreset: 2, conversations: [{ id: CID_A, title: 'A', status: 'IDLE' }] };
        }
        if (method === 'bridge.health') {
          if (holdHealth) {
            await new Promise((r) => {
              releaseHealth = r;
            });
          }
          return { ok: true, hostAttached: true, globalPreset: 2, capabilities: {} };
        }
        return { ok: true };
      },
      close: () => {},
    };

    gw = await serverMod.createGatewayServer({
      remoteDir,
      pwaDistDir: distDir,
      udsClient: mockUds,
      port: 0,
      writePid: false,
      pingIntervalMs: 60_000,
    });

    const id = await generateTestIdentity('dev-overflow');
    const publicKeyJwk = await crypto.webcrypto.subtle.exportKey('jwk', id.publicKey);
    configMod.writePairing(
      { code: 'OVF123', expiresAt: Date.now() + 60_000, role: 'steer', gatewayFingerprint: gw.gatewayFingerprint },
      { remoteDir }
    );
    const pairRes = await (
      await fetch(`http://127.0.0.1:${gw.port}/api/pair/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'OVF123', deviceName: 'OverflowTest', publicKeyJwk, turboAcknowledged: true }),
      })
    ).json();
    assert.equal(pairRes.ok, true);

    // 1. Test `welcome` path overflow (>512 buffered tap frames while convo.list is in flight)
    const ch1 = await (await fetch(`http://127.0.0.1:${gw.port}/api/auth/challenge`)).json();
    const sig1 = await signHello(id.privateKey, { nonce: ch1.nonce, deviceId: pairRes.deviceId, lastSeq: 0, lastEpoch: '' });
    const ws1 = await rawWsUpgrade(gw.port);
    openSockets.push(ws1.socket);
    const reader1 = readServerFrames(ws1.socket, ws1.head);
    ws1.socket.write(
      makeMaskedClientFrame(
        0x1,
        Buffer.from(
          JSON.stringify({
            type: 'hello',
            protocol: 'maga-remote/1',
            deviceId: pairRes.deviceId,
            nonce: ch1.nonce,
            signature: sig1,
            lastSeq: 0,
            lastEpoch: '',
          })
        )
      )
    );
    await waitFor(() => typeof releaseList === 'function', { timeout: 2000 });

    // Push 530 frames (>512 default cap) while welcome buffering is active
    for (let i = 0; i < 530; i += 1) {
      tapListener({ kind: 'stream', ts: Date.now(), data: { cascadeId: CID_A, chunk: `c${i}`, offset: i } });
    }
    releaseList();

    const welcomeMsg = JSON.parse((await reader1.nextFrame()).payload.toString('utf8'));
    assert.equal(welcomeMsg.type, 'welcome');
    assert.equal(welcomeMsg.overflow, true, 'welcome must surface overflow: true when >512 frames buffered');
    assert.equal(welcomeMsg.resyncRequired, true, 'welcome must surface resyncRequired: true');
    assert.equal(welcomeMsg.droppedFrames, 18, '530 - 512 = 18 dropped frames');

    // Push one live post-welcome frame and verify truncated buffer was NOT flushed before it
    tapListener({ kind: 'summaries', ts: Date.now(), data: { changed: [{ id: CID_A, title: 'Live After Overflow' }] } });
    const nextAfterWelcome = JSON.parse((await reader1.nextFrame()).payload.toString('utf8'));
    assert.equal(nextAfterWelcome.type, 'delta');
    assert.equal(nextAfterWelcome.kind, 'summaries');
    assert.equal(nextAfterWelcome.data.changed[0].title, 'Live After Overflow');
    const replaySeq = nextAfterWelcome.seq;
    const replayEpoch = welcomeMsg.epoch;
    ws1.socket.destroy();

    // 2. Test `deltas` replay path overflow (>512 buffered frames while bridge.health is in flight)
    holdHealth = true;
    const ch2 = await (await fetch(`http://127.0.0.1:${gw.port}/api/auth/challenge`)).json();
    const sig2 = await signHello(id.privateKey, {
      nonce: ch2.nonce,
      deviceId: pairRes.deviceId,
      lastSeq: replaySeq,
      lastEpoch: replayEpoch,
    });
    const ws2 = await rawWsUpgrade(gw.port);
    openSockets.push(ws2.socket);
    const reader2 = readServerFrames(ws2.socket, ws2.head);
    ws2.socket.write(
      makeMaskedClientFrame(
        0x1,
        Buffer.from(
          JSON.stringify({
            type: 'hello',
            protocol: 'maga-remote/1',
            deviceId: pairRes.deviceId,
            nonce: ch2.nonce,
            signature: sig2,
            lastSeq: replaySeq,
            lastEpoch: replayEpoch,
          })
        )
      )
    );
    await waitFor(() => typeof releaseHealth === 'function', { timeout: 2000 });
    for (let i = 0; i < 520; i += 1) {
      tapListener({ kind: 'stream', ts: Date.now(), data: { cascadeId: CID_A, chunk: `d${i}`, offset: i } });
    }
    releaseHealth();
    const deltasMsg = JSON.parse((await reader2.nextFrame()).payload.toString('utf8'));
    assert.equal(deltasMsg.type, 'deltas');
    assert.equal(deltasMsg.overflow, true);
    assert.equal(deltasMsg.resyncRequired, true);
    assert.equal(deltasMsg.droppedFrames, 8);
    ws2.socket.destroy();

    // 3. Verify ws-client triggers bounded resync (once per connectionGeneration) on overflow signal
    const resyncEvents = [];
    const env = installBrowserMockEnv({
      autoRespond(sock, msg) {
        if (msg.type === 'hello') {
          sock.emitJson({
            type: 'welcome',
            epoch: 'ep-ovf-client',
            seq: 1,
            overflow: true,
            resyncRequired: true,
            droppedFrames: 18,
            health: { hostAttached: true },
            conversations: [],
          });
        }
      },
    });
    let client = null;
    try {
      client = wsClientMod.createRemoteWsClient(id, {
        onResyncRequired: (info) => resyncEvents.push(info),
      });
      await waitFor(() => resyncEvents.length === 1, { timeout: 2000 });
      // A second overflow flag on the same socket generation is bounded to 1 resync
      env.sockets[0].emitJson({
        type: 'deltas',
        epoch: 'ep-ovf-client',
        seq: 2,
        items: [],
        overflow: true,
        resyncRequired: true,
        droppedFrames: 5,
      });
      assert.equal(resyncEvents.length, 1, 'resync per socket generation must be bounded');
      assert.equal(resyncEvents[0].reason, 'welcome_buffer_overflow');
      assert.equal(resyncEvents[0].droppedFrames, 18);
    } finally {
      client?.dispose();
      env.restore();
    }
  } finally {
    for (const s of openSockets) {
      try {
        s.destroy();
      } catch {}
    }
    await gw?.close().catch(() => {});
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('P1: 4 lifecycle events coalesce into a single liveness probe, clear on inbound activity, and respect server heartbeat freshness', async () => {
  const identity = await generateTestIdentity();
  const env = installBrowserMockEnv({
    autoRespond(sock, msg) {
      if (msg.type === 'hello') {
        sock.emitJson({
          type: 'welcome',
          epoch: 'ep-probe',
          seq: 1,
          health: { hostAttached: true },
          conversations: [],
        });
      }
    },
  });

  let client = null;
  try {
    client = wsClientMod.createRemoteWsClient(identity, {
      resumeProbeMs: 60,
      pingIntervalMs: 35,
      inboundGraceMs: 250,
    });
    await waitFor(() => env.sockets.length === 1 && client.getStats().connected, { timeout: 2000 });
    const sock = env.sockets[0];

    // Clear initial welcome RTT ping from recorded log
    sock.sent.length = 0;

    // Fire all 4 lifecycle events synchronously in one turn
    env.dispatchWindow('online');
    env.dispatchWindow('pageshow');
    env.dispatchWindow('focus');
    env.dispatchDocument('visibilitychange');

    const pingsSent = sock.sent.filter((m) => m.type === 'ping');
    assert.equal(pingsSent.length, 1, '4 simultaneous lifecycle events must coalesce into exactly 1 probe ping');
    assert.equal(client.getStats().probeInFlight, true);

    // Inbound server ping proves liveness -> clears active probe timer and replies pong
    sock.emitJson({ type: 'ping', ts: Date.now() });
    assert.equal(client.getStats().probeInFlight, false);
    assert.equal(sock.sent.filter((m) => m.type === 'pong').length, 1);

    // Wait past both resumeProbeMs (60ms) and 2 heartbeat intervals (70ms < inboundGraceMs 250ms):
    // 1. Socket stays OPEN (probe timer was cleanly cleared by inbound activity)
    // 2. Zero redundant client pings sent because recent server heartbeat is proof of life
    await new Promise((r) => setTimeout(r, 95));
    assert.equal(sock.readyState, 1, 'socket must remain open after probe cleared by inbound activity');
    assert.equal(
      sock.sent.filter((m) => m.type === 'ping').length,
      1,
      'recent inbound server heartbeat must suppress redundant periodic client pings'
    );

    // Now verify that an unanswered probe DOES close with resume_probe_timeout
    env.dispatchWindow('focus');
    assert.equal(client.getStats().probeInFlight, true);
    assert.equal(sock.sent.filter((m) => m.type === 'ping').length, 2);
    await waitFor(() => sock.readyState === 3, { timeout: 1000, label: 'unanswered probe closes socket' });
    assert.equal(sock.closeEvents[0]?.code, 4000);
    assert.equal(sock.closeEvents[0]?.reason, 'resume_probe_timeout');
  } finally {
    client?.dispose();
    env.restore();
  }
});
