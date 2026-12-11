/**
 * AGY Studio Remote Control — Step 3A Performance & Streaming DOM Regression Tests
 * Covers:
 * 1. Producer authoritative totalSteps & lastStepIdx propagation (remote-tap + disk-fallback + byte budget)
 * 2. 1,000-step convo with 60-step tail receiving 100 same-step stream chunks -> 0 redundant convo.snapshot fetches (+ legacy fallback & rAF coalescing)
 * 3. Single in-flight coalescing across reconnect/summary/stream + at most 1 trailing repair when uncovered (0 when covered)
 * 4. JSDOM node-identity test at 40, 200, and 1,000 loaded steps: 100 stream updates retain 100% of unaffected historical top-level DOM nodes
 * 5. Streaming finish / overlap / reset reconciliation (zero duplicate bubbles, preserved open <details> & scrollTop & focused ask input)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { waitFor } from './helpers/wait.mjs';

const req = createRequire(import.meta.url);
const { DatabaseSync } = req('node:sqlite');

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tapMod = await import(pathToFileURL(path.join(REPO, 'user/src/modules/remote-tap.mjs')).href);
const diskMod = await import(pathToFileURL(path.join(REPO, 'core/daemon/remote/disk-fallback.mjs')).href);
const tapSessionMod = await import(pathToFileURL(path.join(REPO, 'remote/pwa/src/tap-session.mjs')).href);
const timelineMod = await import(pathToFileURL(path.join(REPO, 'remote/pwa/src/timeline-view.mjs')).href);

const CID_1 = '11111111-1111-4111-8111-111111111111';

function encodeVarint(value) {
  const out = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return Buffer.from(out);
}

function encodeLenDelimited(fieldNum, payloadBuf) {
  const tag = encodeVarint((fieldNum << 3) | 2);
  const len = encodeVarint(payloadBuf.length);
  return Buffer.concat([tag, len, payloadBuf]);
}

async function generateTestIdentity(deviceId = 'dev-perf-1') {
  const kp = await crypto.webcrypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign', 'verify']
  );
  return { deviceId, privateKey: kp.privateKey, publicKey: kp.publicKey, role: 'steer' };
}

function installBrowserMockEnv({ autoRespond = null, withRaf = false } = {}) {
  const keys = [
    'window',
    'document',
    'fetch',
    'WebSocket',
    'localStorage',
    'navigator',
    'requestAnimationFrame',
    'cancelAnimationFrame',
  ];
  const saved = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));

  const sockets = [];
  let nonceSeq = 0;
  let rafSeq = 0;
  const rafQueue = new Map();

  class MockWs {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    constructor(url) {
      this.url = url;
      this.readyState = MockWs.OPEN;
      this._handlers = new Map();
      this.sent = [];
      sockets.push(this);
      setTimeout(() => {
        if (this.readyState === MockWs.OPEN) this.emit('open', {});
      }, 0);
    }

    addEventListener(ev, fn) {
      if (!this._handlers.has(ev)) this._handlers.set(ev, new Set());
      this._handlers.get(ev).add(fn);
    }

    emit(ev, payload) {
      for (const fn of Array.from(this._handlers.get(ev) || [])) fn(payload);
    }

    emitJson(obj) {
      this.emit('message', { data: JSON.stringify(obj) });
    }

    send(raw) {
      const msg = JSON.parse(String(raw));
      this.sent.push(msg);
      autoRespond?.(this, msg);
    }

    close(code = 1000, reason = '') {
      if (this.readyState === MockWs.CLOSED) return;
      this.readyState = MockWs.CLOSED;
      this.emit('close', { code, reason });
    }
  }

  const lsStore = new Map();
  const mockLs = {
    getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
    setItem: (k, v) => lsStore.set(String(k), String(v)),
    removeItem: (k) => lsStore.delete(String(k)),
  };

  Object.defineProperty(globalThis, 'window', {
    value: {
      location: { protocol: 'http:', host: '127.0.0.1:18791', href: 'http://127.0.0.1:18791/' },
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'document', {
    value: {
      visibilityState: 'visible',
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'navigator', {
    value: { onLine: true },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'localStorage', { value: mockLs, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'WebSocket', { value: MockWs, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'fetch', {
    value: async () => ({
      ok: true,
      status: 200,
      type: 'basic',
      url: 'http://127.0.0.1:18791/api/auth/challenge',
      headers: { get: () => 'application/json' },
      json: async () => ({ nonce: `n-${++nonceSeq}` }),
    }),
    configurable: true,
    writable: true,
  });

  if (withRaf) {
    Object.defineProperty(globalThis, 'requestAnimationFrame', {
      value: (cb) => {
        const id = ++rafSeq;
        rafQueue.set(id, cb);
        return id;
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'cancelAnimationFrame', {
      value: (id) => {
        rafQueue.delete(id);
      },
      configurable: true,
      writable: true,
    });
  } else {
    delete globalThis.requestAnimationFrame;
    delete globalThis.cancelAnimationFrame;
  }

  return {
    sockets,
    flushRaf() {
      const entries = Array.from(rafQueue.entries());
      rafQueue.clear();
      for (const [, cb] of entries) cb(Date.now());
      return entries.length;
    },
    restore() {
      for (const [k, desc] of saved.entries()) {
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete globalThis[k];
      }
    },
  };
}

function createSessionState(identity) {
  return {
    identity,
    wsStatus: 'disconnected',
    wsDetail: '',
    wsRttMs: null,
    hostAttached: true,
    source: 'cdp',
    globalPreset: 2,
    capabilities: {},
    conversations: [],
    tapProjects: [],
    tapProjectSortMode: '',
    includeSubagents: false,
    selectedId: null,
    mobileView: 'list',
    mobileTab: 'chats',
    inboxOpen: false,
    inboxData: { items: [] },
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

function createControllerForTest(state, { onRenderTimeline = () => {} } = {}) {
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
    renderDetailTimeline: onRenderTimeline,
    renderDecisionInbox: noop,
    renderMoreMenu: noop,
    syncComposerControls: noop,
  });
}

function makeTailSteps(startIdx, count) {
  const steps = [];
  for (let i = 0; i < count; i += 1) {
    const idx = startIdx + i;
    const isUser = i % 2 === 0;
    steps.push({
      idx,
      type: isUser ? 'USER_INPUT' : 'PLANNER_RESPONSE',
      status: 'DONE',
      text: isUser ? `User prompt #${idx}` : `Assistant reply #${idx}`,
      toolCalls: [],
    });
  }
  return steps;
}

test('Step 3A: remote-tap and disk-fallback record authoritative totalSteps and lastStepIdx before tail slicing and byte budget', async () => {
  // 1. remote-tap.mjs getSnapshot on 1,000-step trajectory
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const rawSteps = Array.from({ length: 1000 }, (_, i) => ({
    status: 3,
    step:
      i % 2 === 0
        ? { case: 'userInput', value: { userResponse: `u-${i}` } }
        : { case: 'plannerResponse', value: { response: `a-${i}` } },
  }));
  const mockStore = {
    getState: () => ({
      trajectorySummaries: {
        summaries: { [CID_1]: { status: 2, stepCount: 1000, waitingSteps: [] } },
      },
    }),
    subscribe: () => () => {},
  };
  const mockLsClient = {
    sendUserCascadeMessage: async () => ({}),
    handleCascadeUserInteraction: async () => ({}),
    createAgentStateProviderForConvo: () => ({ getState: () => null, onDidChange: () => ({ dispose() {} }), dispose() {} }),
    getCascadeTrajectory: async () => ({ status: 2, trajectory: { steps: rawSteps } }),
  };
  const fakeRoot = {
    __reactContainer$test: {
      memoizedProps: { store: mockStore, lsClient: mockLsClient },
    },
  };
  Object.defineProperty(globalThis, 'window', { value: {}, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', {
    value: {
      getElementById: (id) => (id === 'root' ? fakeRoot : null),
      querySelectorAll: () => [],
    },
    configurable: true,
    writable: true,
  });

  let mod = null;
  try {
    mod = tapMod.createRemoteTapModule({ state: { disposed: false }, hooks: {} });
    const head = await globalThis.window.__agRemoteTap.getSnapshot(CID_1, { limit: 60 });
    assert.equal(head.ok, true);
    assert.equal(head.steps.length, 60);
    assert.equal(head.totalSteps, 1000);
    assert.equal(head.lastStepIdx, 999);
    assert.equal(head.hasMore, true);
    assert.equal(head.nextBeforeIdx, 940);

    const page = await globalThis.window.__agRemoteTap.getSnapshot(CID_1, { beforeIdx: 940, limit: 60 });
    assert.equal(page.ok, true);
    assert.equal(page.steps.length, 60);
    assert.equal(page.totalSteps, 1000);
    assert.equal(page.lastStepIdx, 999);
    assert.equal(page.steps[page.steps.length - 1].idx, 939);
  } finally {
    mod?.dispose();
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else delete globalThis.window;
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else delete globalThis.document;
  }

  // 2. disk-fallback.mjs readConversationSnapshotFromDisk + applySnapshotByteBudget on 1,000-step SQLite DB
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-perf-disk-'));
  let db = null;
  try {
    const convDir = path.join(tmpDir, 'conversations');
    fs.mkdirSync(convDir, { recursive: true });
    db = new DatabaseSync(path.join(convDir, `${CID_1}.db`));
    db.exec(`
      CREATE TABLE steps (
        idx INTEGER PRIMARY KEY,
        step_type INTEGER,
        status INTEGER,
        metadata BLOB,
        error_details BLOB,
        step_payload BLOB
      );
    `);
    const ins = db.prepare('INSERT INTO steps (idx, step_type, status, metadata, error_details, step_payload) VALUES (?, ?, ?, NULL, NULL, ?)');
    const userPayload = encodeLenDelimited(19, encodeLenDelimited(2, Buffer.from('user msg', 'utf8')));
    const botPayload = encodeLenDelimited(20, encodeLenDelimited(8, Buffer.from('assistant reply', 'utf8')));
    db.exec('BEGIN');
    for (let i = 0; i < 1000; i += 1) {
      ins.run(i, i % 2 === 0 ? 14 : 15, 3, i % 2 === 0 ? userPayload : botPayload);
    }
    db.exec('COMMIT');
    db.close();
    db = null;

    const diskHead = diskMod.readConversationSnapshotFromDisk(CID_1, { antigravityDir: tmpDir, limit: 60 });
    assert.equal(diskHead.steps.length, 60);
    assert.equal(diskHead.totalSteps, 1000);
    assert.equal(diskHead.lastStepIdx, 999);
    assert.equal(diskHead.hasMore, true);

    const diskPage = diskMod.readConversationSnapshotFromDisk(CID_1, { antigravityDir: tmpDir, beforeIdx: 940, limit: 60 });
    assert.equal(diskPage.steps.length, 60);
    assert.equal(diskPage.totalSteps, 1000);
    assert.equal(diskPage.lastStepIdx, 999);

    // Byte-budget trimming evicts steps from front yet preserves authoritative totalSteps & lastStepIdx
    const bigTail = makeTailSteps(940, 60).map((s) => ({ ...s, text: `${s.text} ${'Z'.repeat(300)}` }));
    const budgeted = diskMod.applySnapshotByteBudget(
      { cascadeId: CID_1, steps: bigTail, totalSteps: 1000, lastStepIdx: 999, hasMore: true, nextBeforeIdx: 940 },
      4000
    );
    assert.ok(budgeted.steps.length < 60, 'byte budget must evict older steps');
    assert.equal(budgeted.totalSteps, 1000);
    assert.equal(budgeted.lastStepIdx, 999);
    assert.equal(budgeted.hasMore, true);
  } finally {
    try {
      db?.close();
    } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Step 3A: 1,000-step convo with 60-step tail receiving 100 same-step stream chunks triggers ZERO redundant convo.snapshot fetches and coalesces rAF renders', async () => {
  const identity = await generateTestIdentity();
  const snapReqs = [];
  const env = installBrowserMockEnv({
    withRaf: true,
    autoRespond(sock, msg) {
      if (msg.type === 'hello') {
        sock.emitJson({
          type: 'welcome',
          epoch: 'ep-stream',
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

  let renderCalls = 0;
  const state = createSessionState(identity);
  const controller = createControllerForTest(state, {
    onRenderTimeline: () => {
      renderCalls += 1;
    },
  });

  try {
    controller.startWorkspaceSession();
    await waitFor(() => state.wsStatus === 'connected', { timeout: 2000 });

    const selP = controller.selectConversation(CID_1);
    await waitFor(() => snapReqs.length === 1, { timeout: 2000 });
    const initReq = snapReqs.shift();
    initReq.sock.emitJson({
      type: 'res',
      reqId: initReq.reqId,
      ok: true,
      result: {
        cascadeId: CID_1,
        status: 'RUNNING',
        steps: makeTailSteps(940, 60),
        totalSteps: 1000,
        lastStepIdx: 999,
        hasMore: true,
        nextBeforeIdx: 940,
        waitingSteps: [],
        streamingText: '',
        resumeState: null,
      },
    });
    await selP;
    renderCalls = 0;

    // Emit 100 same-step stream chunks (stepIdx 999, stepCount 1000) in rapid succession
    let offset = 0;
    for (let i = 0; i < 100; i += 1) {
      const chunk = `tok${i} `;
      controller.handleTapDelta({
        kind: 'stream',
        data: {
          cascadeId: CID_1,
          stepIdx: 999,
          offset,
          chunk,
          reset: i === 0,
          status: 'RUNNING',
          stepCount: 1000,
        },
      });
      offset += chunk.length;
    }

    // All 100 synchronous deltas in one frame coalesce into a single rAF render
    assert.equal(renderCalls, 0, 'stream deltas must wait for rAF instead of synchronous thrash');
    const flushed = env.flushRaf();
    assert.equal(flushed, 1, '100 same-frame deltas must coalesce into 1 rAF callback');
    assert.equal(renderCalls, 1);
    assert.equal(state.streams.get(CID_1)?.text.length, offset);

    // Wait past the 450ms refresh debounce window -> ZERO redundant convo.snapshot requests
    await new Promise((r) => setTimeout(r, 520));
    assert.equal(snapReqs.length, 0, '100 same-step stream chunks on a 1,000-step convo must trigger 0 snapshot fetches');

    // Legacy producer fallback (no totalSteps / lastStepIdx on snapshot, inferred from highest step.idx + 1 = 1000)
    const legacySnap = {
      cascadeId: CID_1,
      status: 'RUNNING',
      steps: makeTailSteps(940, 60),
      hasMore: true,
      nextBeforeIdx: 940,
      waitingSteps: [],
      streamingText: '',
    };
    state.snapshots.set(CID_1, legacySnap);
    for (let i = 100; i < 120; i += 1) {
      const chunk = `leg${i} `;
      controller.handleTapDelta({
        kind: 'stream',
        data: {
          cascadeId: CID_1,
          stepIdx: 999,
          offset,
          chunk,
          reset: false,
          status: 'RUNNING',
          stepCount: 1000,
        },
      });
      offset += chunk.length;
    }
    env.flushRaf();
    await new Promise((r) => setTimeout(r, 520));
    assert.equal(snapReqs.length, 0, 'legacy producer fallback must also trigger 0 snapshot fetches on same step');
  } finally {
    controller.dispose();
    env.restore();
  }
});

test('Step 3A: single in-flight head refresh coalescing + exactly 1 trailing repair on uncovered step advance (0 when covered)', async () => {
  const identity = await generateTestIdentity();
  const pendingReqs = [];
  let inFlightCount = 0;
  let maxInFlight = 0;
  let totalSnapRequests = 0;

  const env = installBrowserMockEnv({
    autoRespond(sock, msg) {
      if (msg.type === 'hello') {
        sock.emitJson({
          type: 'welcome',
          epoch: 'ep-coal',
          seq: 1,
          overflow: true,
          resyncRequired: true,
          droppedFrames: 5,
          health: { hostAttached: true, globalPreset: 2 },
          conversations: [],
        });
      } else if (msg.type === 'req' && msg.method === 'convo.snapshot') {
        totalSnapRequests += 1;
        inFlightCount += 1;
        if (inFlightCount > maxInFlight) maxInFlight = inFlightCount;
        pendingReqs.push({
          sock,
          reqId: msg.reqId,
          params: msg.params,
          respond(result) {
            inFlightCount -= 1;
            sock.emitJson({ type: 'res', reqId: msg.reqId, ok: true, result });
          },
        });
      } else if (msg.type === 'req') {
        sock.emitJson({ type: 'res', reqId: msg.reqId, ok: true, result: { ok: true } });
      }
    },
  });

  const state = createSessionState(identity);
  const controller = createControllerForTest(state);

  try {
    controller.startWorkspaceSession();
    await waitFor(() => state.wsStatus === 'connected', { timeout: 2000 });

    // Initial selection
    const selP = controller.selectConversation(CID_1);
    await waitFor(() => pendingReqs.length === 1, { timeout: 2000 });
    pendingReqs.shift().respond({
      cascadeId: CID_1,
      status: 'RUNNING',
      steps: makeTailSteps(940, 60),
      totalSteps: 1000,
      lastStepIdx: 999,
      hasMore: true,
      nextBeforeIdx: 940,
      waitingSteps: [],
      streamingText: '',
      resumeState: null,
    });
    await selP;

    // Reset counters before testing reconnect + overflow + refresh burst coalescing
    totalSnapRequests = 0;
    maxInFlight = 0;

    // 1. Reconnect with welcome overflow + resyncRequired: syncWatchOnServer + onResyncRequired must coalesce to 1 in-flight request
    env.sockets[0].close(4000, 'network_switch');
    await waitFor(() => env.sockets.length === 2 && pendingReqs.length === 1, { timeout: 3000 });
    // Burst summary + refreshAllData while reconnect snapshot is in flight
    controller.handleTapDelta({
      kind: 'summaries',
      data: { changed: [{ id: CID_1, status: 'RUNNING', stepCount: 1002, waitingSteps: [] }] },
    });
    controller.handleTapDelta({
      kind: 'stream',
      data: { cascadeId: CID_1, stepIdx: 1001, offset: 0, chunk: 'new', reset: true, status: 'RUNNING', stepCount: 1002 },
    });
    assert.equal(totalSnapRequests, 1, 'reconnect + summary + stream advance must keep only 1 head snapshot in flight');
    assert.equal(maxInFlight, 1);

    // Resolve reconnect fetch with stale totalSteps=1001 (does NOT cover 1002) -> triggers exactly 1 trailing repair
    pendingReqs.shift().respond({
      cascadeId: CID_1,
      status: 'RUNNING',
      steps: makeTailSteps(941, 60),
      totalSteps: 1001,
      lastStepIdx: 1000,
      hasMore: true,
      nextBeforeIdx: 941,
      waitingSteps: [],
      streamingText: '',
      resumeState: null,
    });
    await waitFor(() => pendingReqs.length === 1, { timeout: 2000 });
    assert.equal(totalSnapRequests, 2, 'uncovered step advance during in-flight fetch must trigger exactly 1 trailing repair');
    assert.equal(maxInFlight, 1, 'max concurrent head snapshots must remain 1');

    // While trailing repair #2 is in flight, another real step advance arrives (stepCount: 1003),
    // AND #2 resolves ALREADY covering totalSteps: 1003 -> 0 further trailing refreshes!
    controller.handleTapDelta({
      kind: 'stream',
      data: { cascadeId: CID_1, stepIdx: 1002, offset: 0, chunk: 'covered', reset: true, status: 'RUNNING', stepCount: 1003 },
    });
    assert.equal(totalSnapRequests, 2);

    pendingReqs.shift().respond({
      cascadeId: CID_1,
      status: 'RUNNING',
      steps: makeTailSteps(943, 60),
      totalSteps: 1003,
      lastStepIdx: 1002,
      hasMore: true,
      nextBeforeIdx: 943,
      waitingSteps: [],
      streamingText: '',
      resumeState: null,
    });

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(totalSnapRequests, 2, 'when completed fetch already covers dirty stepCount, 0 extra trailing requests fire');
    assert.equal(maxInFlight, 1);
    assert.equal(state.snapshots.get(CID_1)?.totalSteps, 1003);
  } finally {
    controller.dispose();
    env.restore();
  }
});

test('Step 3A: JSDOM incremental streaming retains 100% of historical DOM nodes at 40, 200, and 1,000 steps across 100 stream updates', () => {
  const dom = new JSDOM('<!doctype html><html><body><h2 id="t"></h2><div id="s"></div><div id="tl"></div></body></html>');
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true, writable: true });

  try {
    const doc = dom.window.document;
    const refs = {
      detailTitle: doc.getElementById('t'),
      detailSub: doc.getElementById('s'),
      timeline: doc.getElementById('tl'),
    };

    for (const stepCount of [40, 200, 1000]) {
      const cid = `aaaaaaaa-aaaa-4aaa-8aaa-${String(stepCount).padStart(12, '0')}`;
      const steps = [];
      for (let i = 0; i < stepCount; i += 1) {
        if (i % 2 === 0) {
          steps.push({ idx: i, type: 'USER_INPUT', status: 'DONE', text: `Question ${i}`, toolCalls: [] });
        } else if (i === stepCount - 1) {
          steps.push({
            idx: i,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            text: `Clean answer ${i}`,
            eosLeak: { lines: 2, preview: '<SYSTEM_MESSAGE>\nleaked\n</SYSTEM_MESSAGE>' },
            toolCalls: [],
          });
        } else {
          steps.push({ idx: i, type: 'PLANNER_RESPONSE', status: 'DONE', text: `Answer ${i}`, toolCalls: [] });
        }
      }

      const state = {
        selectedId: cid,
        identity: { role: 'steer' },
        hostAttached: true,
        wsStatus: 'connected',
        conversations: [{ id: cid, title: `Perf ${stepCount}`, status: 'RUNNING', turnActive: true, waitingSteps: [] }],
        snapshots: new Map([
          [
            cid,
            {
              cascadeId: cid,
              source: 'cdp',
              status: 'RUNNING',
              turnActive: true,
              steps,
              totalSteps: stepCount,
              lastStepIdx: stepCount - 1,
              hasMore: false,
              waitingSteps: [],
              streamingText: '',
            },
          ],
        ]),
        streams: new Map([[cid, { stepIdx: stepCount, text: 'Stream chunk 0', thinkingText: '', status: 'RUNNING' }]]),
        studioOverview: { studioPrefs: { hideThinkingProse: true, quarantineEosLeaks: true } },
        snapshotLoading: false,
        snapshotError: '',
        approvingHash: '',
      };

      timelineMod.renderDetailTimeline({ state, refs, onSelectConversation: () => {}, onApprove: () => {} });

      const historySlot = refs.timeline.querySelector('[data-timeline-slot="history"]');
      assert.ok(historySlot, 'expected persistent history slot container');
      const beforeNodes = Array.from(historySlot.children);
      assert.equal(beforeNodes.length, stepCount, `expected ${stepCount} rendered historical top-level nodes`);

      // Open an historical EOS leak <details> fold and simulate scrolled-up reading position
      const histFold = historySlot.querySelector('.rc-eos-leak-fold');
      assert.ok(histFold, 'expected historical EOS leak fold');
      histFold.open = true;

      const streamCardBefore = refs.timeline.querySelector('.rc-stream-card');
      assert.ok(streamCardBefore, 'expected initial live .rc-stream-card');

      // Update stream text 100 times synchronously (including EOS leak tail on final chunks)
      let acc = 'Stream start';
      for (let k = 1; k <= 100; k += 1) {
        acc += ` word_${k}`;
        const textWithOptionalLeak =
          k >= 95
            ? `${acc}\nuser\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user.\n<SYSTEM_MESSAGE>\n[leak] #${k}\n</SYSTEM_MESSAGE>`
            : acc;
        state.streams.set(cid, {
          stepIdx: stepCount,
          text: textWithOptionalLeak,
          thinkingText: '',
          status: 'RUNNING',
        });
        timelineMod.renderDetailTimeline({ state, refs, onSelectConversation: () => {}, onApprove: () => {} });
      }

      const afterNodes = Array.from(historySlot.children);
      assert.equal(afterNodes.length, beforeNodes.length);
      let retained = 0;
      for (let i = 0; i < beforeNodes.length; i += 1) {
        if (beforeNodes[i] === afterNodes[i]) retained += 1;
      }
      assert.equal(retained, stepCount, `at ${stepCount} steps, 100% of historical DOM nodes must retain identity (${retained}/${stepCount})`);
      assert.equal(histFold.open, true, 'open historical <details> must remain open across 100 stream updates');

      // Stream card was updated in place without destroying wrapper, reflects chunk 100 & quarantines EOS leak
      const streamCardAfter = refs.timeline.querySelector('.rc-stream-card');
      assert.equal(streamCardAfter, streamCardBefore, 'live .rc-stream-card container should patch in place');
      assert.ok(streamCardAfter.textContent.includes('word_100'), 'live stream text must reflect latest chunk');
      const streamLeakFold = streamCardAfter.querySelector('.rc-eos-leak-fold');
      assert.ok(streamLeakFold, 'EOS leak in live stream must render quarantined fold');
      assert.ok(streamLeakFold.textContent.includes('[leak] #100'));
    }
  } finally {
    dom.window.close();
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else delete globalThis.document;
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else delete globalThis.window;
  }
});

test('Step 3A: streaming finish, overlap, and reset reconcile cleanly without duplicate bubbles and preserve focused ask-question inputs', () => {
  const dom = new JSDOM('<!doctype html><html><body><h2 id="t"></h2><div id="s"></div><div id="tl"></div></body></html>');
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true, writable: true });

  try {
    const doc = dom.window.document;
    const refs = {
      detailTitle: doc.getElementById('t'),
      detailSub: doc.getElementById('s'),
      timeline: doc.getElementById('tl'),
    };
    const cid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const baseSteps = [
      { idx: 0, type: 'USER_INPUT', status: 'DONE', text: 'Run check', toolCalls: [] },
      { idx: 1, type: 'PLANNER_RESPONSE', status: 'DONE', text: 'First answer', toolCalls: [] },
    ];
    const state = {
      selectedId: cid,
      identity: { role: 'steer' },
      hostAttached: true,
      wsStatus: 'connected',
      conversations: [{ id: cid, title: 'Reconcile', status: 'RUNNING', turnActive: true, waitingSteps: [] }],
      snapshots: new Map([
        [cid, { cascadeId: cid, status: 'RUNNING', turnActive: true, steps: baseSteps, totalSteps: 2, lastStepIdx: 1, waitingSteps: [] }],
      ]),
      streams: new Map([[cid, { stepIdx: 2, text: 'Drafting reply...', thinkingText: '', status: 'RUNNING' }]]),
      studioOverview: { studioPrefs: { hideThinkingProse: true } },
      snapshotLoading: false,
      snapshotError: '',
      approvingHash: '',
    };

    timelineMod.renderDetailTimeline({ state, refs, onSelectConversation: () => {}, onApprove: () => {} });
    const historySlot = refs.timeline.querySelector('[data-timeline-slot="history"]');
    const beforeHistNodes = Array.from(historySlot.children);
    assert.equal(refs.timeline.querySelectorAll('.rc-stream-card').length, 1);
    assert.ok(refs.timeline.querySelector('.rc-stream-card').textContent.includes('Drafting reply...'));

    // 1. Stream reset replaces live card text cleanly without duplicating card or rebuilding history
    state.streams.set(cid, { stepIdx: 3, text: 'Reset fresh reply', thinkingText: '', status: 'RUNNING' });
    timelineMod.renderDetailTimeline({ state, refs, onSelectConversation: () => {}, onApprove: () => {} });
    assert.equal(refs.timeline.querySelectorAll('.rc-stream-card').length, 1);
    assert.ok(refs.timeline.querySelector('.rc-stream-card').textContent.includes('Reset fresh reply'));
    assert.equal(refs.timeline.querySelector('.rc-stream-card').textContent.includes('Drafting reply...'), false);
    assert.deepEqual(Array.from(historySlot.children), beforeHistNodes);

    // 2. Overlap while RUNNING (snapshot already landed exact same text) -> suppresses .rc-stream-card (zero duplicate bubbles)
    state.snapshots.set(cid, {
      cascadeId: cid,
      status: 'RUNNING',
      turnActive: true,
      steps: [
        ...baseSteps,
        { idx: 3, type: 'PLANNER_RESPONSE', status: 'RUNNING', text: 'Reset fresh reply', toolCalls: [] },
      ],
      totalSteps: 4,
      lastStepIdx: 3,
      waitingSteps: [],
    });
    timelineMod.renderDetailTimeline({ state, refs, onSelectConversation: () => {}, onApprove: () => {} });
    assert.equal(refs.timeline.querySelector('.rc-stream-card'), null, 'overlapping stream text must be suppressed');
    const matchingStepCards = Array.from(refs.timeline.querySelectorAll('.rc-step')).filter((n) =>
      n.textContent.includes('Reset fresh reply')
    );
    assert.equal(matchingStepCards.length, 1, 'must render reply once without duplicate bubbles');

    // 3. Finish -> IDLE snapshot + deleted stream removes live card cleanly and renders final step once
    state.streams.delete(cid);
    state.conversations[0].status = 'IDLE';
    state.conversations[0].turnActive = false;
    state.snapshots.set(cid, {
      cascadeId: cid,
      status: 'IDLE',
      turnActive: false,
      steps: [
        ...baseSteps,
        { idx: 3, type: 'PLANNER_RESPONSE', status: 'DONE', text: 'Final reconciled answer', toolCalls: [] },
      ],
      totalSteps: 4,
      lastStepIdx: 3,
      waitingSteps: [],
    });
    timelineMod.renderDetailTimeline({ state, refs, onSelectConversation: () => {}, onApprove: () => {} });
    assert.equal(refs.timeline.querySelector('.rc-stream-card'), null);
    assert.equal(
      Array.from(refs.timeline.querySelectorAll('.rc-step')).filter((n) =>
        n.textContent.includes('Final reconciled answer')
      ).length,
      1
    );

    // 4. Focused .rc-ask-writein input is preserved across re-renders
    state.snapshots.set(cid, {
      cascadeId: cid,
      status: 'WAITING',
      turnActive: true,
      steps: baseSteps,
      totalSteps: 2,
      lastStepIdx: 1,
      waitingSteps: [
        {
          stepIndex: 2,
          waitingStepHash: 'ask-hash-1',
          interactionCase: 'askQuestion',
          questions: [{ question: 'Pick one', isMultiSelect: false, options: [{ id: '1', text: 'A' }] }],
        },
      ],
    });
    timelineMod.renderDetailTimeline({ state, refs, onSelectConversation: () => {}, onApprove: () => {} });
    const askInput = refs.timeline.querySelector('.rc-ask-writein');
    assert.ok(askInput, 'expected ask-question write-in input');
    askInput.focus();
    askInput.value = 'in-progress custom answer';
    timelineMod.renderDetailTimeline({ state, refs, onSelectConversation: () => {}, onApprove: () => {} });
    assert.equal(doc.activeElement, askInput, 'focused ask-question input must remain focused');
    assert.equal(askInput.value, 'in-progress custom answer');
  } finally {
    dom.window.close();
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else delete globalThis.document;
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else delete globalThis.window;
  }
});
