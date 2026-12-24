import test from 'node:test';
import assert, { equal, deepEqual, match, ok as check } from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { renderSidebarListView } from '../../remote/pwa/src/sidebar-view.mjs';
import { renderDetailTimeline } from '../../remote/pwa/src/timeline-view.mjs';
import { createTapSessionController } from '../../remote/pwa/src/tap-session.mjs';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import zlib from 'node:zlib';
import { readConversationSnapshotFromDisk } from '../../core/daemon/remote/disk-fallback.mjs';
import { filterSummariesDeltaForWatcher, inflateWsPayload, seedWatcherConvoSigs } from '../../remote/gateway/ws-codec.mjs';
import { createWsServer } from '../../remote/gateway/ws-server.mjs';
import { buildTimelineLoadingSkeleton, hasBackgroundTasks, mergeSummariesDelta, reconcilePreservedOlderSteps } from '../../remote/pwa/src/ui-helpers.mjs';
import { computeSummarySig } from '../../desktop/modules/remote-tap-helpers.mjs';
import { waitFor } from '../helpers/wait.mjs';
import { mountTimeline, query, queryAll, TestSocket } from '../helpers/dom.mjs';
import { makeTempDir } from '../helpers/tmp.mjs';
import { encodeLenField as encodeLen, createTrajectoryDb } from '../helpers/sqlite-proto.mjs';
import { setTimeout as delay } from 'node:timers/promises';

const makeSnap = (totalSteps) => ({
  cascadeId: CID_1, status: 'RUNNING', steps: makeTailSteps(Math.max(0, totalSteps - 60), Math.min(60, totalSteps)), totalSteps, lastStepIdx: totalSteps - 1, hasMore: totalSteps > 60,
  nextBeforeIdx: totalSteps > 60 ? totalSteps - 60 : null, waitingSteps: [], streamingText: '', resumeState: null
});

const diskStep = (stepType, stepPayload = null, metadata = null) => ({ stepType, status: 3, stepPayload, metadata });

const makeToolMeta = (id, name, args) => encodeLen(4, Buffer.concat([encodeLen(1, id), encodeLen(2, name), encodeLen(3, args)]));

function makeTapController(state, overrides = {}) {
  const noop = () => {};
  return createTapSessionController({
    state, alertManager: { observeConversations: noop, markRead: noop, isEnabled: () => false, isIncludeProjectEnabled: () => false, getUnreadIds: () => new Set() },
    mobileHistory: { bind: noop, enterDetail: noop }, getWorkspaceRefs: () => null, getResolvedLayoutMode: () => 'mobile', ensureGlobalUiListeners: noop, updateGlobalPreset: noop,
    setActionNotice: noop, resetCancelConfirm: noop, refreshModels: noop, refreshDecisionInbox: noop, renderWorkspace: noop, renderTopStatus: noop, renderStudioPanels: noop,
    renderFilterChips: noop, renderSidebarProjectsBar: noop, renderSidebarList: noop, renderDetailTimeline: noop, renderDecisionInbox: noop, renderMoreMenu: noop,
    syncComposerControls: noop, ...overrides
  });
}

function makeMaskedClientFrame(payloadBuf, rsv1 = false) {
  const mask = crypto.randomBytes(4); const masked = Buffer.allocUnsafe(payloadBuf.length); for (let i = 0; i < payloadBuf.length; i += 1) masked[i] = payloadBuf[i] ^ mask[i & 3];
  const b0 = 0x80 | (rsv1 ? 0x40 : 0) | 0x01; let hdr;
  if (payloadBuf.length < 126) { hdr = Buffer.from([b0, 0x80 | payloadBuf.length]); } else { hdr = Buffer.allocUnsafe(4); hdr[0] = b0; hdr[1] = 0x80 | 126; hdr.writeUInt16BE(payloadBuf.length, 2); }
  return Buffer.concat([hdr, mask, masked]);
}

function compressClientMsg(obj) { const raw = Buffer.from(JSON.stringify(obj), 'utf8'); const def = zlib.deflateRawSync(raw, { finishFlush: zlib.constants.Z_SYNC_FLUSH }); return def.subarray(0, def.length - 4); }

async function createMemoryWsSession(wsServer, { deflate = false } = {}) {
  let rxBuf = Buffer.alloc(0); let upgradeHeaders = ''; const parsedFrames = [];
  let notifyFrame = null;
  const drainFrames = () => {
    if (!upgradeHeaders) { const sep = rxBuf.indexOf('\r\n\r\n'); if (sep === -1) return; upgradeHeaders = rxBuf.subarray(0, sep).toString('utf8'); rxBuf = rxBuf.subarray(sep + 4); }
    while (rxBuf.length >= 2) {
      const b0 = rxBuf[0]; const b1 = rxBuf[1]; const rsv1 = (b0 & 0x40) !== 0;
      const opcode = b0 & 0x0f; let off = 2; let len = b1 & 0x7f;
      if (len === 126) { if (rxBuf.length < 4) return; len = rxBuf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (rxBuf.length < 10) return; len = Number(rxBuf.readBigUInt64BE(2)); off = 10; }
      if (rxBuf.length < off + len) return; const payload = rxBuf.subarray(off, off + len); rxBuf = rxBuf.subarray(off + len);
      if (opcode === 1) {
        const text = (rsv1 ? inflateWsPayload(payload, 2 * 1024 * 1024) : payload).toString('utf8'); parsedFrames.push({ rsv1, msg: JSON.parse(text) });
        if (notifyFrame) { const fn = notifyFrame; notifyFrame = null; fn(); }
      }
    }
  };
  class MemorySocket extends EventEmitter {
    constructor() { super(); this.destroyed = false; this.writable = true; this.writableLength = 0; this.remoteAddress = '127.0.0.1'; }
    setNoDelay() {} setKeepAlive() {}
    write(chunk, cb) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'); rxBuf = rxBuf.length > 0 ? Buffer.concat([rxBuf, buf]) : buf; drainFrames();
      if (typeof cb === 'function') cb(); return true;
    }
    end(cb) { this.writable = false; if (typeof cb === 'function') cb(); if (!this.destroyed) { this.destroyed = true; this.emit('close'); } }
    destroy() { if (this.destroyed) return; this.destroyed = true; this.writable = false; this.emit('close'); }
  }
  const socket = new MemorySocket(); const wsKey = crypto.randomBytes(16).toString('base64');
  await wsServer.handleUpgrade({
    method: 'GET', url: '/ws',
    headers: {
      host: '127.0.0.1', upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-version': '13', 'sec-websocket-key': wsKey,
      ...(deflate ? { 'sec-websocket-extensions': 'permessage-deflate; client_max_window_bits' } : {})
    },
    socket
  }, socket, Buffer.alloc(0));
  return {
    getUpgradeHeaders: () => upgradeHeaders,
    sendJson(obj, { compressed = false } = {}) { const payload = compressed ? compressClientMsg(obj) : Buffer.from(JSON.stringify(obj), 'utf8'); socket.emit('data', makeMaskedClientFrame(payload, compressed)); },
    async waitForMsg(pred, timeoutMs = 1500) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) { const found = parsedFrames.find(pred); if (found) return found; await new Promise((res) => { notifyFrame = res; setTimeout(res, 20); }); }
      throw new Error('timeout waiting for WS frame');
    },
    close() { socket.destroy(); }
  };
}

const tapMod = await import('../../desktop/modules/remote-tap.mjs');

const diskMod = await import('../../core/daemon/remote/disk-fallback.mjs');

const CID_1 = '11111111-1111-4111-8111-111111111111';

async function generateTestIdentity(deviceId = 'dev-perf-1') {
  const kp = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  return { deviceId, privateKey: kp.privateKey, publicKey: kp.publicKey, role: 'steer' };
}

function installBrowserMockEnv({ autoRespond = null, withRaf = false } = {}) {
  const keys = ['window', 'document', 'fetch', 'WebSocket', 'localStorage', 'navigator', 'requestAnimationFrame', 'cancelAnimationFrame'];
  const saved = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])); const sockets = []; let nonceSeq = 0;
  let rafSeq = 0; const rafQueue = new Map();
  class MockWs extends TestSocket {
    constructor(url) {
      super(url);
      sockets.push(this);
      setTimeout(() => { if (this.readyState === MockWs.OPEN) this.emit('open'); }, 0);
    }
    respond(msg) { autoRespond?.(this, msg); }
  }
  const lsStore = new Map();
  const mockLs = { getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null), setItem: (k, v) => lsStore.set(String(k), String(v)), removeItem: (k) => lsStore.delete(String(k)) };
  Object.defineProperty(globalThis, 'window', {
    value: { location: { protocol: 'http:', host: '127.0.0.1:18791', href: 'http://127.0.0.1:18791/' }, addEventListener: () => {}, removeEventListener: () => {} }, configurable: true,
    writable: true
  });
  Object.defineProperty(globalThis, 'document', { value: { visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {} }, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'localStorage', { value: mockLs, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'WebSocket', { value: MockWs, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'fetch', {
    value: async () => ({ ok: true, status: 200, type: 'basic', url: 'http://127.0.0.1:18791/api/auth/challenge', headers: { get: () => 'application/json' }, json: async () => ({ nonce: `n-${++nonceSeq}` }) }),
    configurable: true, writable: true
  });
  if (withRaf) {
    Object.defineProperty(globalThis, 'requestAnimationFrame', { value: (cb) => { const id = ++rafSeq; rafQueue.set(id, cb); return id; }, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'cancelAnimationFrame', { value: (id) => { rafQueue.delete(id); }, configurable: true, writable: true });
  }
  else { delete globalThis.requestAnimationFrame; delete globalThis.cancelAnimationFrame; }
  return {
    sockets, flushRaf() { const entries = Array.from(rafQueue.entries()); rafQueue.clear(); for (const [, cb] of entries) cb(Date.now()); return entries.length; },
    restore() { for (const [k, desc] of saved.entries()) { if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k]; } }
  };
}

function createSessionState(identity) {
  return {
    identity, wsStatus: 'disconnected', wsDetail: '', wsRttMs: null, hostAttached: true, source: 'cdp', globalPreset: 2, capabilities: {}, conversations: [], tapProjects: [],
    tapProjectSortMode: '', includeSubagents: false, selectedId: null, mobileView: 'list', mobileTab: 'chats', inboxOpen: false, inboxData: { items: [] }, snapshots: new Map(),
    streams: new Map(), draftText: '', draftMedia: [], draftMediaByCid: new Map(), draftIdempotencyKey: '', loadingOlderCid: '', turboConfirmedCids: new Set(), newChatTurboDefault: false,
    turboWriteConfirmed: false, resumeState: null, studioOverview: null, modelCatalog: null, modelPopoverOpen: false, contextPopoverOpen: false, streamStartedAt: 0, actionError: '',
    actionNotice: '', snapshotLoading: false, snapshotError: '', pendingFocusTarget: '', slashCommands: [], sendBusy: false
  };
}

function createControllerForTest(state, { onRenderTimeline = () => {} } = {}) {
  return makeTapController(state, { getResolvedLayoutMode: () => 'desktop', renderDetailTimeline: onRenderTimeline });
}

function makeTailSteps(startIdx, count) {
  const steps = [];
  for (let i = 0; i < count; i += 1) {
    const idx = startIdx + i; const isUser = i % 2 === 0;
    steps.push({ idx, type: isUser ? 'USER_INPUT' : 'PLANNER_RESPONSE', status: 'DONE', text: isUser ? `User prompt #${idx}` : `Assistant reply #${idx}`, toolCalls: [] });
  }
  return steps;
}

test('renderDetailTimeline renders animated shimmer skeleton during snapshotLoading and spinner on load-older', t => {
  const refs = mountTimeline(t, 'h1'); const cid = '22222222-3333-4444-8555-666666666666';
  const state = {
    selectedId: cid, snapshotLoading: true, snapshots: new Map(), streams: new Map(), conversations: [{ id: cid, title: 'Cold Session', status: 'IDLE', waitingSteps: [] }],
    identity: { role: 'steer' }, hostAttached: true, wsStatus: 'connected'
  };
  renderDetailTimeline({ state, refs, onSelectConversation: () => {} }); const shell = query(refs.timeline, '.rc-loading-shell'); check(shell);
  equal(shell.getAttribute('aria-busy'), 'true'); check(query(shell, '.rc-loading-orbit')); equal(queryAll(shell, '.rc-loading-dot').length, 3);
  equal(queryAll(shell, '.rc-skel-row').length, 4); const custom = buildTimelineLoadingSkeleton('自定义加载'); equal(query(custom, '.rc-loading-label')?.textContent, '自定义加载');
  state.snapshotLoading = false;
  state.snapshots.set(cid, {
    cascadeId: cid, source: 'disk', status: 'IDLE', steps: [{ idx: 200, type: 'PLANNER_RESPONSE', status: 'DONE', text: 'hi', toolCalls: [] }], hasMore: true, nextBeforeIdx: 200,
    waitingSteps: []
  });
  renderDetailTimeline({ state, refs, onSelectConversation: () => {}, onLoadOlder: () => {}, loadingOlder: true }); const olderBtn = query(refs.timeline, '.rc-load-older-btn');
  check(olderBtn); equal(olderBtn.getAttribute('data-loading'), 'true'); check(query(olderBtn, '.rc-mini-spinner'));
});

test('readConversationSnapshotFromDisk preserves full SQLite protobuf text over truncated transcript.jsonl and exposes totalSteps', () => {
  const tmpDir = makeTempDir('agy-disk-cold-');
  try {
    const convDir = path.join(tmpDir, 'conversations'); const cid = '33333333-4444-4555-8666-777777777777'; const logsDir = path.join(tmpDir, 'brain', cid, '.system_generated', 'logs');
    fs.mkdirSync(convDir, { recursive: true }); fs.mkdirSync(logsDir, { recursive: true }); const userCleanText = '帮我提一个 PR';
    const userInner19 = encodeLen(2, Buffer.from(userCleanText, 'utf8')); const userPayload = encodeLen(19, userInner19); const fullText = 'A'.repeat(4200);
    const truncatedTxText = 'A'.repeat(1200) + '...'; const inner20 = encodeLen(8, Buffer.from(fullText, 'utf8')); const payload = encodeLen(20, inner20);
    createTrajectoryDb(path.join(convDir, `${cid}.db`), [diskStep(14,userPayload), diskStep(15,payload),diskStep(14)]);
    fs.writeFileSync(
      path.join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 0, type: 'USER_INPUT', status: 'DONE',
          content: `<USER_REQUEST>\n${userCleanText}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-07.\n</ADDITIONAL_METADATA>`
        }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: truncatedTxText, truncated_fields: ['content'] }),
        JSON.stringify({ step_index: 2, type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n仅从日志兜底的用户消息\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nmeta\n</ADDITIONAL_METADATA>' })
      ].join('\n') + '\n',
      'utf8'
    );
    const snap = readConversationSnapshotFromDisk(cid, { antigravityDir: tmpDir }); equal(snap.totalSteps, 3); equal(snap.steps.length, 3);
    equal(snap.steps[0].text, userCleanText); equal(snap.steps[1].text.length, fullText.length); equal(snap.steps[2].text, '仅从日志兜底的用户消息');
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
});

test('readConversationSnapshotFromDisk respects adaptive limit and avoids duplicating TOOL_CALL text from transcript', () => {
  const tmpDir = makeTempDir('agy-disk-limit-');
  try {
    const convDir = path.join(tmpDir, 'conversations'); const cid = '44444444-5555-4666-8777-888888888888'; const logsDir = path.join(tmpDir, 'brain', cid, '.system_generated', 'logs');
    fs.mkdirSync(convDir, { recursive: true }); fs.mkdirSync(logsDir, { recursive: true }); const txLines = [], rows = [];
    const makeUserPayload = text => encodeLen(19,encodeLen(2,text)); const makeToolPayload = text => encodeLen(140,encodeLen(2,encodeLen(1,text)));
    for (let i = 0; i < 120; i++) {
      if (i % 15 === 0) { rows.push(diskStep(14,makeUserPayload(`msg ${i}`))); txLines.push(JSON.stringify({ step_index: i, type: 'USER_INPUT', status: 'DONE', content: `msg ${i}` })); }
      else {
        const out = `tool-output-${i}-` + 'X'.repeat(400); rows.push(diskStep(132,makeToolPayload(out),makeToolMeta(`tc-${i}`, "run_command", '{"CommandLine":"echo hi"}')));
        txLines.push(JSON.stringify({ step_index: i, type: 'TOOL_CALL', status: 'DONE', content: out }));
      }
    }
    createTrajectoryDb(path.join(convDir, `${cid}.db`),rows); fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), txLines.join('\n') + '\n', 'utf8');
    const limited = readConversationSnapshotFromDisk(cid, { antigravityDir: tmpDir, limit: 40 }); equal(limited.totalSteps, 120);
    check(limited.steps.length >= 40 && limited.steps.length <= 60, `expected adaptive window 40..60, got ${limited.steps.length}`); equal(limited.hasMore, true);
    equal(limited.nextBeforeIdx, limited.steps[0].idx); const toolStep = limited.steps.find((s) => s.type === 'TOOL_CALL'); check(toolStep && toolStep.toolCalls.length === 1);
    equal(toolStep.text, '');
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
});

test('readConversationSnapshotFromDisk recovers deep in-progress update_steps plan >400 steps behind tail even with limit=40', () => {
  const tmpDir = makeTempDir('agy-disk-deep-plan-');
  try {
    const convDir = path.join(tmpDir, 'conversations'); const cid = '66666666-7777-4888-8999-aaaaaaaaaaaa'; fs.mkdirSync(convDir, { recursive: true });
    const planArgs = JSON.stringify({ steps: [{ title: '步骤 1', status: 'done' }, { title: '步骤 2（长耗时执行中）', status: 'in_progress' }, { title: '步骤 3', status: 'pending' }] });
    const plan=makeToolMeta('tc-plan','update_steps',planArgs); const dummyMeta=makeToolMeta('tc-run','run_command','{"CommandLine":"echo ok"}');
    createTrajectoryDb(path.join(convDir,`${cid}.db`),Array.from({length:801},(_,i)=>({idx:i+50,...diskStep(132,null,i?dummyMeta:plan)})));
    const snap = readConversationSnapshotFromDisk(cid, { antigravityDir: tmpDir, limit: 40 }); check(snap.latestStepPlan); equal(snap.latestStepPlan.stepIdx, 50);
    equal(snap.latestStepPlan.items.length, 3); equal(snap.latestStepPlan.items[1].status, 'in_progress');
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
});

test('renderDetailTimeline lazily hydrates collapsed tool row details on toggle open', t => {
  const refs = mountTimeline(t, 'h1'); const cid = '55555555-6666-4777-8888-999999999999';
  const state = {
    selectedId: cid, snapshotLoading: false,
    snapshots: new Map([[
      cid,
      {
        cascadeId: cid, source: 'disk', status: 'IDLE',
        steps: [{ idx: 1, type: 'TOOL_CALL', status: 'DONE', text: '', toolCalls: [{ id: 't1', name: 'run_command', args: '{"CommandLine":"echo lazy-check"}', output: 'lazy-output-ok' }] }],
        hasMore: false, waitingSteps: []
      }
    ]]),
    streams: new Map(), conversations: [{ id: cid, title: 'Lazy Details', status: 'IDLE', waitingSteps: [] }], identity: { role: 'steer' }, hostAttached: true, wsStatus: 'connected'
  };
  renderDetailTimeline({ state, refs, onSelectConversation: () => {} }); const row = query(refs.timeline, '.rc-tool-row'); check(row);
  equal(query(row, '.rc-details-body'), null); row.open = true; row.dispatchEvent(new window.Event('toggle'));
  const body = query(row, '.rc-details-body'); check(body); match(body.textContent, /echo lazy-check/);
  match(body.textContent, /lazy-output-ok/);
});

test('ws-server dispatches READ_METHODS concurrently and supports RFC 7692 permessage-deflate', async () => {
  const tmpDir = makeTempDir('agy-ws-perf-'); let wsServer = null; let plainConn = null;
  let deflateConn = null;
  try {
    let releaseInbox = null; const inboxGate = new Promise((res) => { releaseInbox = res; });
    const fakeUds = {
      isConnected: () => true, subscribeTap: () => () => {}, subscribeConnect: () => () => {},
      request: async (method, params) => {
        if (method === 'bridge.health') { return { ok: true, hostAttached: true, source: 'cdp', globalPreset: 1, capabilities: {} }; }
        if (method === 'tap.setActive') { return { ok: true, active: Boolean(params?.active) }; } if (method === 'studio.inbox') { await inboxGate; return { ok: true, items: [] }; }
        if (method === 'convo.snapshot') {
          return { ok: true, cascadeId: params.cascadeId, limitSeen: params.limit ?? null, steps: [{ idx: 1, type: 'PLANNER_RESPONSE', status: 'DONE', text: 'A'.repeat(2400), toolCalls: [] }] };
        }
        return { ok: true };
      }
    };
    wsServer = createWsServer({
      remoteDir: tmpDir, transportGuard: { verifyUpgrade: async () => ({ ok: true, edge: 'loopback' }), getClientKey: () => '127.0.0.1' },
      auth: { verifyHello: () => ({ ok: true, device: { deviceId: 'dev-1', role: 'steer' }, lastSeq: 0, lastEpoch: '' }), getActiveDevice: () => ({ deviceId: 'dev-1', role: 'steer' }) },
      udsClient: fakeUds
    });
    plainConn = await createMemoryWsSession(wsServer, { deflate: false }); plainConn.sendJson({ type: 'hello', protocol: 'maga-remote/1', deviceId: 'dev-1', nonce: 'n', signature: 's' });
    await plainConn.waitForMsg((f) => f.msg.type === 'welcome'); plainConn.sendJson({ type: 'req', reqId: 'req-inbox', method: 'studio.inbox', params: {} });
    plainConn.sendJson({ type: 'req', reqId: 'req-snap', method: 'convo.snapshot', params: { cascadeId: '11111111-2222-4333-8444-555555555555', limit: 40 } });
    const snapFrame = await plainConn.waitForMsg((f) => f.msg.type === 'res' && f.msg.reqId === 'req-snap', 1500); equal(snapFrame.msg.ok, true); equal(snapFrame.msg.result.limitSeen, 40);
    equal(snapFrame.msg.result.steps[0].text.length, 2400); releaseInbox(); const inboxFrame = await plainConn.waitForMsg((f) => f.msg.type === 'res' && f.msg.reqId === 'req-inbox', 1500);
    equal(inboxFrame.msg.ok, true); deflateConn = await createMemoryWsSession(wsServer, { deflate: true });
    match(deflateConn.getUpgradeHeaders(), /Sec-WebSocket-Extensions: permessage-deflate/i);
    deflateConn.sendJson({ type: 'hello', protocol: 'maga-remote/1', deviceId: 'dev-1', nonce: 'n2', signature: 's2' }, { compressed: true });
    const welcomeFrame = await deflateConn.waitForMsg((f) => f.msg.type === 'welcome'); equal(welcomeFrame.msg.type, 'welcome');
    deflateConn.sendJson({ type: 'req', reqId: 'req-z1', method: 'convo.snapshot', params: { cascadeId: '11111111-2222-4333-8444-555555555555', limit: 40 } }, { compressed: true });
    const compressedSnapFrame = await deflateConn.waitForMsg((f) => f.msg.type === 'res' && f.msg.reqId === 'req-z1'); equal(compressedSnapFrame.rsv1, true);
    equal(compressedSnapFrame.msg.ok, true); equal(compressedSnapFrame.msg.result.steps[0].text.length, 2400);
  } finally { try { plainConn?.close(); } catch {} try { deflateConn?.close(); } catch {} try { wsServer?.close(); } catch {} fs.rmSync(tmpDir, { recursive: true, force: true }); }
});

test('watcher power filter drops stream chunks and pure stepCount ticks while forwarding status/approval transitions', () => {
  const sigMap = new Map(); const cid = '77777777-8888-4999-8aaa-bbbbbbbbbbbb';
  seedWatcherConvoSigs(sigMap, [{ id: cid, title: 'Long Task', status: 'RUNNING', turnActive: true, backgroundRunning: false, stepCount: 100, lastModifiedTime: '2026-12-07T12:00:00Z', waitingSteps: [] }]);
  const tickFiltered = filterSummariesDeltaForWatcher({ changed: [{ id: cid, title: 'Long Task', status: 'RUNNING', turnActive: true, backgroundRunning: false, stepCount: 101, lastModifiedTime: '2026-12-07T12:00:02Z', waitingSteps: [] }] }, sigMap);
  equal(tickFiltered, null);
  const waitFiltered = filterSummariesDeltaForWatcher({ changed: [{
    id: cid, title: 'Long Task', status: 'WAITING', turnActive: true, backgroundRunning: false, stepCount: 102,
    waitingSteps: [{ stepIndex: 102, interactionCase: 'permission', toolName: 'run_command', commandLine: 'rm -rf' }]
  }] }, sigMap);
  check(waitFiltered && waitFiltered.changed.length === 1);
  const doneFiltered = filterSummariesDeltaForWatcher({ changed: [{ id: cid, title: 'Long Task', status: 'IDLE', turnActive: false, backgroundRunning: false, stepCount: 103, waitingSteps: [] }] }, sigMap);
  check(doneFiltered && doneFiltered.changed.length === 1);
  const idleTick = filterSummariesDeltaForWatcher({ changed: [{ id: cid, title: 'Long Task', status: 'IDLE', turnActive: false, backgroundRunning: false, stepCount: 104, waitingSteps: [] }] }, sigMap);
  equal(idleTick, null);
});

test('reconcilePreservedOlderSteps clears stale RUNNING/QUEUED steps while keeping authoritative active older steps', () => {
  const prevSteps = [
    { idx: 4500, type: 'TOOL_CALL', status: 'RUNNING', toolCalls: [{ id: 'daemon-1', name: 'run_command' }] },
    { idx: 4810, type: 'TOOL_CALL', status: 'RUNNING', toolCalls: [{ id: 'old-1', name: 'run_command' }] },
    { idx: 4820, type: 'TOOL_CALL', status: 'QUEUED', toolCalls: [{ id: 'old-2', name: 'run_command' }] },
    { idx: 4830, type: 'TOOL_CALL', status: 'ERROR', toolCalls: [{ id: 'old-err', name: 'viewFile' }] },
    { idx: 5050, type: 'TOOL_CALL', status: 'RUNNING', toolCalls: [{ id: 'in-window', name: 'run_command' }] }
  ];
  const reconciled = reconcilePreservedOlderSteps(prevSteps, { nextMin: 5036, activeStepIndices: [4500, 5223, 5234] });
  deepEqual(reconciled.map((s) => ({ idx: s.idx, status: s.status })), [{ idx: 4500, status: 'RUNNING' }, { idx: 4810, status: 'DONE' }, { idx: 4820, status: 'DONE' }, { idx: 4830, status: 'ERROR' }]);
  const legacy = reconcilePreservedOlderSteps(prevSteps, { nextMin: 5036 });
  deepEqual(legacy.map((s) => ({ idx: s.idx, status: s.status })), [{ idx: 4500, status: 'DONE' }, { idx: 4810, status: 'DONE' }, { idx: 4820, status: 'DONE' }, { idx: 4830, status: 'ERROR' }]);
});

test('sliding-window snapshot reconciliation prevents zombie running task inflation and surfaces genuine activeOlderTasks', t => {
  const refs = mountTimeline(t, 'h1'); const cid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const state = {
    selectedId: cid, snapshots: new Map(), streams: new Map(),
    conversations: [{ id: cid, title: 'Long Session', status: 'IDLE', turnActive: false, backgroundRunning: true, waitingSteps: [] }], identity: { role: 'steer' }, hostAttached: true,
    wsStatus: 'connected'
  };
  const noop = () => {}; const ctl = makeTapController(state);
  const oldSteps = Array.from({ length: 7 }, (_, i) => ({ idx: 4800 + i * 10, type: 'TOOL_CALL', status: 'RUNNING', toolCalls: [{ id: `old_${i}`, name: 'run_command', args: '{"CommandLine":"echo old"}' }] }));
  ctl.applySnapshot(cid, {
    cascadeId: cid, source: 'cdp', status: 'IDLE', turnActive: false, backgroundRunning: true, steps: oldSteps, activeStepIndices: oldSteps.map((s) => s.idx), hasMore: true,
    nextBeforeIdx: 4800, waitingSteps: [], streamingText: ''
  });
  ctl.applySnapshot(cid, {
    cascadeId: cid, source: 'cdp', status: 'IDLE', turnActive: false, backgroundRunning: true,
    steps: [
      { idx: 5036, type: 'PLANNER_RESPONSE', status: 'DONE', text: 'working', toolCalls: [] },
      { idx: 5223, type: 'TOOL_CALL', status: 'RUNNING', toolCalls: [{ id: 'live_1', name: 'run_command', args: '{"CommandLine":"watch"}' }] },
      { idx: 5234, type: 'TOOL_CALL', status: 'RUNNING', toolCalls: [{ id: 'live_2', name: 'run_command', args: '{"CommandLine":"verify"}' }] }
    ],
    activeStepIndices: [5223, 5234], hasMore: true, nextBeforeIdx: 5036, waitingSteps: [], streamingText: ''
  });
  const merged = state.snapshots.get(cid); const oldMerged = merged.steps.filter((s) => s.idx < 5036); equal(oldMerged.length, 7);
  check(oldMerged.every((s) => s.status === 'DONE')); renderDetailTimeline({ state, refs, onApprove: noop, onSelectConversation: noop });
  const headline = query(refs.timeline, '.rc-live-tasks-headline')?.textContent || ''; equal(headline, '后台运行中 · 2 个任务'); state.snapshots.delete(cid);
  ctl.applySnapshot(cid, {
    cascadeId: cid, source: 'cdp', status: 'IDLE', turnActive: false, backgroundRunning: true,
    steps: [
      { idx: 5036, type: 'PLANNER_RESPONSE', status: 'DONE', text: 'working', toolCalls: [] },
      { idx: 5223, type: 'TOOL_CALL', status: 'RUNNING', toolCalls: [{ id: 'live_1', name: 'run_command', args: '{"CommandLine":"watch"}' }] },
      { idx: 5234, type: 'TOOL_CALL', status: 'RUNNING', toolCalls: [{ id: 'live_2', name: 'run_command', args: '{"CommandLine":"verify"}' }] }
    ],
    activeStepIndices: [4500, 5223, 5234],
    activeOlderTasks: [{ idx: 4500, type: 'TOOL_CALL', status: 'RUNNING', toolCalls: [{ id: 'daemon_4500', name: 'run_command', args: '{"CommandLine":"server"}' }] }], hasMore: true,
    nextBeforeIdx: 5036, waitingSteps: [], streamingText: ''
  });
  renderDetailTimeline({ state, refs, onApprove: noop, onSelectConversation: noop }); const headlineWithOlder = query(refs.timeline, '.rc-live-tasks-headline')?.textContent || '';
  equal(headlineWithOlder, '后台运行中 · 3 个任务');
});

test('readConversationSnapshotFromDisk returns activeStepIndices and activeOlderTasks for >200-step conversations', () => {
  const tmpDir = makeTempDir('agy-disk-active-');
  try {
    const convDir = path.join(tmpDir, 'conversations'); fs.mkdirSync(convDir, { recursive: true }); const cid = '11111111-2222-3333-4444-555555555555';
    const dbPath = path.join(convDir, `${cid}.db`); createTrajectoryDb(dbPath,Array.from({length:220},(_,i)=>[5,218].includes(i)?{stepType:132,status:2}:diskStep(15)));
    const snap = readConversationSnapshotFromDisk(cid, { antigravityDir: tmpDir }); equal(snap.steps.length, 200); equal(snap.steps[0].idx, 20);
    deepEqual(snap.activeStepIndices, [5, 218]); equal(snap.backgroundRunning, true); equal(snap.activeOlderTasks.length, 1);
    equal(snap.activeOlderTasks[0].idx, 5);
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
});

test('mergeSummariesDelta clears runningSubagents when child becomes IDLE and clears timeline/sidebar background badges', t => {
  const refs = mountTimeline(t, 'h1', '<div id="list"></div>'); const pid = 'aaaaaaaa-1111-4111-8111-111111111111'; const subId = 'bbbbbbbb-2222-4222-8222-222222222222';
  const prevList = [
    {
      id: pid, title: 'Parent Session', status: 'IDLE', turnActive: false, backgroundRunning: true, waitingSteps: [],
      runningSubagents: [{ id: subId, title: 'Worker Subagent', status: 'RUNNING', stepCount: 5 }]
    },
    { id: subId, parentConversationId: pid, title: 'Worker Subagent', status: 'RUNNING', backgroundRunning: false, stepCount: 5, waitingSteps: [] }
  ];
  const nextList = mergeSummariesDelta(prevList, {
    changed: [
      { id: subId, parentConversationId: pid, title: 'Worker Subagent', status: 'IDLE', backgroundRunning: false, stepCount: 9 },
      { id: pid, status: 'IDLE', turnActive: false, backgroundRunning: false }
    ],
    byParent: { [pid]: [subId] }
  });
  const parent = nextList.find((c) => c.id === pid); check(parent); deepEqual(parent.runningSubagents, []);
  equal(hasBackgroundTasks(parent, null, nextList), false);
  const state = {
    selectedId: pid, filter: 'all', searchQuery: '', includeSubagents: false, selectedProjectId: '', sidebarGroupBy: 'recent', pinnedCollapsed: false, mobileTab: 'chats',
    conversations: nextList,
    snapshots: new Map([[
      pid,
      {
        cascadeId: pid, source: 'cdp', status: 'IDLE', turnActive: false, backgroundRunning: false,
        steps: [{ idx: 1, type: 'PLANNER_RESPONSE', status: 'DONE', text: 'Done.', toolCalls: [] }], waitingSteps: [], streamingText: ''
      }
    ]]),
    streams: new Map(), identity: { role: 'steer' }, hostAttached: true, wsStatus: 'connected'
  };
  renderDetailTimeline({ state, refs, onSelectConversation: () => {} }); equal(refs.detailSub.textContent.includes('后台任务'), false);
  equal(query(refs.timeline, '.rc-live-tasks-panel'), null); equal(refs.timeline.textContent.includes('后台运行中'), false);
  const staleParent = {
    id: pid, title: 'Parent Session', status: 'IDLE', turnActive: false, backgroundRunning: false, waitingSteps: [],
    runningSubagents: [{ id: subId, title: 'Worker Subagent', status: 'RUNNING', stepCount: 5 }]
  };
  const listWithIdleChild = [staleParent, nextList.find((c) => c.id === subId)]; equal(hasBackgroundTasks(staleParent, null, listWithIdleChild), false);
  const listEl = document.getElementById('list');
  renderSidebarListView({ state: { ...state, conversations: listWithIdleChild }, refs: { sidebarList: listEl }, resolvedLayoutMode: 'mobile', onSelectConversation: () => {} });
  equal(listEl.textContent.includes('1 后台'), false);
});

test('mergeSummariesDelta cleans stale runningSubagents when parent backgroundRunning flips true -> false or explicit [] arrives', () => {
  const pid = 'cccccccc-1111-4111-8111-111111111111'; const subId = 'dddddddd-2222-4222-8222-222222222222';
  const prevHiddenSubList = [{
    id: pid, title: 'Hidden Child Parent', status: 'IDLE', turnActive: false, backgroundRunning: true, waitingSteps: [],
    runningSubagents: [{ id: subId, title: 'Hidden Worker', status: 'RUNNING', stepCount: 3 }]
  }];
  const afterFlip = mergeSummariesDelta(prevHiddenSubList, { changed: [{ id: pid, status: 'IDLE', turnActive: false, backgroundRunning: false }], byParent: { [pid]: [subId] } });
  const parentAfterFlip = afterFlip.find((c) => c.id === pid); deepEqual(parentAfterFlip.runningSubagents, []); equal(hasBackgroundTasks(parentAfterFlip, null, afterFlip), false);
  const afterExplicitEmpty = mergeSummariesDelta(prevHiddenSubList, { changed: [{ id: pid, status: 'IDLE', turnActive: false, backgroundRunning: false, runningSubagents: [] }], byParent: { [pid]: [subId] } });
  const parentAfterExplicit = afterExplicitEmpty.find((c) => c.id === pid); deepEqual(parentAfterExplicit.runningSubagents, []);
  equal(hasBackgroundTasks(parentAfterExplicit, null, afterExplicitEmpty), false);
  const prevWithChild = [...prevHiddenSubList, { id: subId, parentConversationId: pid, title: 'Hidden Worker', status: 'RUNNING', stepCount: 3, waitingSteps: [] }];
  const afterNoByParent = mergeSummariesDelta(prevWithChild, { changed: [{ id: subId, parentConversationId: pid, status: 'IDLE', backgroundRunning: false, stepCount: 6 }] });
  deepEqual(afterNoByParent.find((c) => c.id === pid).runningSubagents, []);
});

test('renderLiveExecutionPanel shows running subagent title instead of stale completed parent update_focus when parent is idle', t => {
  const refs = mountTimeline(t, 'h1'); const cid = 'eeeeeeee-1111-4111-8111-111111111111'; const subId = 'ffffffff-2222-4222-8222-222222222222';
  const state = {
    selectedId: cid,
    conversations: [{
      id: cid, title: 'Deploy Main Chat', status: 'IDLE', turnActive: false, backgroundRunning: true, waitingSteps: [],
      runningSubagents: [{ id: subId, title: 'Verify Android OTA Rollout', status: 'RUNNING', stepCount: 4 }]
    }],
    snapshots: new Map([[
      cid,
      {
        cascadeId: cid, source: 'cdp', status: 'IDLE', turnActive: false, backgroundRunning: true, waitingSteps: [], streamingText: '',
        steps: [
          { idx: 10, type: 'TOOL_CALL', status: 'DONE', toolCalls: [{ id: 'tc-foc', name: 'update_focus', args: JSON.stringify({ focus: 'Deploying previous step' }) }] },
          { idx: 11, type: 'PLANNER_RESPONSE', status: 'DONE', text: 'Parent turn finished.', toolCalls: [] }
        ]
      }
    ]]),
    streams: new Map(), identity: { role: 'steer' }, hostAttached: true, wsStatus: 'connected'
  };
  renderDetailTimeline({ state, refs, onSelectConversation: () => {} }); const panel = query(refs.timeline, '.rc-live-tasks-panel'); check(panel);
  equal(query(panel, '.rc-live-tasks-headline')?.textContent, '后台运行中 · 1 个任务'); equal(query(panel, '.rc-live-tasks-sub')?.textContent, 'Verify Android OTA Rollout');
  equal(query(panel, '.rc-live-focus-row'), null);
});

test('computeSummarySig changes when runningSubagents transitions from [sub] to []', () => {
  const base = {
    id: '11111111-1111-4111-8111-111111111111', status: 'IDLE', turnActive: false, backgroundRunning: false, stepCount: 10, lastModifiedTime: '2026-12-08T00:00:00Z', title: 'Parent',
    parentConversationId: '', projectId: 'proj-1', projectName: 'agy-studio', pinned: false, archived: false, waitingSteps: []
  };
  const withSub = { ...base, runningSubagents: [{ id: '22222222-2222-4222-8222-222222222222', title: 'Sub', status: 'RUNNING', stepCount: 3 }] };
  const emptySub = { ...base, runningSubagents: [] }; assert.notEqual(computeSummarySig(withSub), computeSummarySig(emptySub));
});

test('summaries delta and scheduleSelectedSnapshotRefresh skip renderDetailTimeline/fetchSnapshot in codex mode', () => {
  const cid = '99999999-1111-4111-8111-111111111111';
  const state = {
    selectedId: cid, snapshots: new Map(), streams: new Map(), conversations: [{ id: cid, title: 'AGY Chat', status: 'RUNNING', backgroundRunning: true, waitingSteps: [] }],
    identity: { role: 'steer' }, hostAttached: true, wsStatus: 'connected'
  };
  let engine = 'codex'; let renderDetailCalls = 0; let scheduledTimers = 0;
  const origSetTimeout = globalThis.setTimeout; const ctl = makeTapController(state, { getActiveEngine: () => engine, renderDetailTimeline: () => { renderDetailCalls += 1; } });
  globalThis.setTimeout = (...args) => { if (args[1] === 450) scheduledTimers += 1; return origSetTimeout(...args); };
  try {
    ctl.handleTapDelta({ kind: 'summaries', data: { changed: [{ id: cid, status: 'IDLE', backgroundRunning: false }], byParent: {} } }); ctl.scheduleSelectedSnapshotRefresh();
    equal(renderDetailCalls, 0); equal(scheduledTimers, 0); engine = 'agy';
    ctl.handleTapDelta({ kind: 'summaries', data: { changed: [{ id: cid, status: 'IDLE', backgroundRunning: false }], byParent: {} } }); equal(renderDetailCalls, 1);
    equal(scheduledTimers, 1);
  } finally { globalThis.setTimeout = origSetTimeout; ctl.dispose(); }
});

test('stream stepCount compares against snap.totalSteps (no snapshot storm on >40-step chats) and trusted-proxy allows dual-IP ECDSA hello', () => {
  const cid = '33333333-3333-4333-8333-333333333333'; let scheduledTimers = 0; let renderDetailCalls = 0;
  const origSetTimeout = globalThis.setTimeout;
  const state = {
    selectedId: cid, mobileView: 'detail', conversations: [{ id: cid, status: 'RUNNING', turnActive: true, stepCount: 794, waitingSteps: [] }],
    snapshots: new Map([[cid, { cascadeId: cid, status: 'RUNNING', turnActive: true, totalSteps: 794, steps: Array.from({ length: 40 }, (_, i) => ({ idx: 754 + i, type: 'TOOL_CALL', status: 'DONE' })) }]]),
    streams: new Map(), queuedMessagesByCid: new Map(), projects: [], collapsedProjects: new Set()
  };
  const ctl = makeTapController(state, { getActiveEngine: () => 'agy', renderDetailTimeline: () => { renderDetailCalls += 1; } });
  globalThis.setTimeout = (...args) => { if (args[1] === 450) scheduledTimers += 1; return origSetTimeout(...args); };
  try {
    ctl.handleTapDelta({ kind: 'stream', data: { cascadeId: cid, stepIdx: 793, offset: 0, chunk: 'hello', status: 'RUNNING', stepCount: 794 } }); equal(scheduledTimers, 0);
    equal(renderDetailCalls, 1);
    ctl.handleTapDelta({ kind: 'summaries', data: { changed: [{ id: cid, status: 'RUNNING', turnActive: true, stepCount: 794, waitingSteps: [] }], byParent: {} } });
    equal(scheduledTimers, 0); equal(renderDetailCalls, 1);
    ctl.handleTapDelta({ kind: 'stream', data: { cascadeId: cid, stepIdx: 794, offset: 0, chunk: 'next', status: 'RUNNING', stepCount: 795 } }); equal(scheduledTimers, 1);
  } finally { globalThis.setTimeout = origSetTimeout; ctl.dispose(); }
});

test('remote-tap and disk-fallback record authoritative totalSteps and lastStepIdx before tail slicing and byte budget', async () => {
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window'); const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const rawSteps = Array.from({ length: 1000 }, (_, i) => ({ status: 3, step: i % 2 === 0 ? { case: 'userInput', value: { userResponse: `u-${i}` } } : { case: 'plannerResponse', value: { response: `a-${i}` } } }));
  const mockStore = { getState: () => ({ trajectorySummaries: { summaries: { [CID_1]: { status: 2, stepCount: 1000, waitingSteps: [] } } } }), subscribe: () => () => {} };
  const mockLsClient = {
    sendUserCascadeMessage: async () => ({}), handleCascadeUserInteraction: async () => ({}),
    createAgentStateProviderForConvo: () => ({ getState: () => null, onDidChange: () => ({ dispose() {} }), dispose() {} }),
    getCascadeTrajectory: async () => ({ status: 2, trajectory: { steps: rawSteps } })
  };
  const fakeRoot = { __reactContainer$test: { memoizedProps: { store: mockStore, lsClient: mockLsClient } } };
  Object.defineProperty(globalThis, 'window', { value: {}, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', { value: { getElementById: (id) => (id === 'root' ? fakeRoot : null), querySelectorAll: () => [] }, configurable: true, writable: true });
  let mod = null;
  try {
    mod = tapMod.createRemoteTapModule({ state: { disposed: false }, hooks: {} }); const head = await globalThis.window.__agRemoteTap.getSnapshot(CID_1, { limit: 60 });
    equal(head.ok, true); equal(head.steps.length, 60); equal(head.totalSteps, 1000);
    equal(head.lastStepIdx, 999); equal(head.hasMore, true); equal(head.nextBeforeIdx, 940);
    const page = await globalThis.window.__agRemoteTap.getSnapshot(CID_1, { beforeIdx: 940, limit: 60 }); equal(page.ok, true); equal(page.steps.length, 60);
    equal(page.totalSteps, 1000); equal(page.lastStepIdx, 999); equal(page.steps[page.steps.length - 1].idx, 939);
  } finally {
    mod?.dispose(); if (prevWin) Object.defineProperty(globalThis, 'window', prevWin); else delete globalThis.window;
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc); else delete globalThis.document;
  }
  const tmpDir = makeTempDir('agy-perf-disk-');
  try {
    const user=diskStep(14,encodeLen(19,encodeLen(2,'user msg'))), assistant=diskStep(15,encodeLen(20,encodeLen(8,'assistant reply')));
    createTrajectoryDb(path.join(tmpDir,'conversations',`${CID_1}.db`),Array.from({length:1000},(_,i)=>i%2?assistant:user));
    const diskHead = diskMod.readConversationSnapshotFromDisk(CID_1, { antigravityDir: tmpDir, limit: 60 }); equal(diskHead.steps.length, 60); equal(diskHead.totalSteps, 1000);
    equal(diskHead.lastStepIdx, 999); equal(diskHead.hasMore, true); const diskPage = diskMod.readConversationSnapshotFromDisk(CID_1, { antigravityDir: tmpDir, beforeIdx: 940, limit: 60 });
    equal(diskPage.steps.length, 60); equal(diskPage.totalSteps, 1000); equal(diskPage.lastStepIdx, 999);
    const bigTail = makeTailSteps(940, 60).map((s) => ({ ...s, text: `${s.text} ${'Z'.repeat(300)}` }));
    const budgeted = diskMod.applySnapshotByteBudget({ cascadeId: CID_1, steps: bigTail, totalSteps: 1000, lastStepIdx: 999, hasMore: true, nextBeforeIdx: 940 }, 4000);
    check(budgeted.steps.length < 60); equal(budgeted.totalSteps, 1000); equal(budgeted.lastStepIdx, 999);
    equal(budgeted.hasMore, true);
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
});

test('1,000-step convo with 60-step tail receiving 100 same-step stream chunks triggers ZERO redundant convo.snapshot fetches and coalesces rAF renders', async (t) => {
  const identity = await generateTestIdentity(); const snapReqs = [];
  const env = installBrowserMockEnv({
    withRaf: true,
    autoRespond(sock, msg) {
      if (msg.type === 'hello') { sock.emitJson({ type: 'welcome', epoch: 'ep-stream', seq: 1, health: { hostAttached: true, globalPreset: 2 }, conversations: [] }); }
      else if (msg.type === 'req' && msg.method === 'convo.snapshot') { snapReqs.push({ sock, reqId: msg.reqId, params: msg.params }); }
      else if (msg.type === 'req') { sock.emitJson({ type: 'res', reqId: msg.reqId, ok: true, result: { ok: true } }); }
    }
  });
  let renderCalls = 0; const state = createSessionState(identity); const controller = createControllerForTest(state, { onRenderTimeline: () => { renderCalls += 1; } });
  try {
    controller.startWorkspaceSession(); await waitFor(() => state.wsStatus === 'connected', { timeout: 2000 }); const selP = controller.selectConversation(CID_1);
    await waitFor(() => snapReqs.length === 1, { timeout: 2000 }); const initReq = snapReqs.shift();
    initReq.sock.emitJson({ type: 'res', reqId: initReq.reqId, ok: true, result: makeSnap(1000) }); await selP; renderCalls = 0;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let offset = 0;
    for (let i = 0; i < 100; i += 1) {
      const chunk = `tok${i} `; controller.handleTapDelta({ kind: 'stream', data: { cascadeId: CID_1, stepIdx: 999, offset, chunk, reset: i === 0, status: 'RUNNING', stepCount: 1000 } });
      offset += chunk.length;
    }
    equal(renderCalls, 0); const flushed = env.flushRaf(); equal(flushed, 1);
    equal(renderCalls, 1); equal(state.streams.get(CID_1)?.text.length, offset); t.mock.timers.tick(520); await Promise.resolve();
    equal(snapReqs.length, 0);
    const legacySnap = { cascadeId: CID_1, status: 'RUNNING', steps: makeTailSteps(940, 60), hasMore: true, nextBeforeIdx: 940, waitingSteps: [], streamingText: '' };
    state.snapshots.set(CID_1, legacySnap);
    for (let i = 100; i < 120; i += 1) {
      const chunk = `leg${i} `; controller.handleTapDelta({ kind: 'stream', data: { cascadeId: CID_1, stepIdx: 999, offset, chunk, reset: false, status: 'RUNNING', stepCount: 1000 } });
      offset += chunk.length;
    }
    env.flushRaf(); t.mock.timers.tick(520); await Promise.resolve(); equal(snapReqs.length, 0);
  } finally { controller.dispose(); env.restore(); }
});

test('single in-flight head refresh coalescing + exactly 1 trailing repair on uncovered step advance (0 when covered)', async () => {
  const identity = await generateTestIdentity(); const pendingReqs = []; let inFlightCount = 0;
  let maxInFlight = 0; let totalSnapRequests = 0;
  const env = installBrowserMockEnv({ autoRespond(sock, msg) {
    if (msg.type === 'hello') {
      sock.emitJson({ type: 'welcome', epoch: 'ep-coal', seq: 1, overflow: true, resyncRequired: true, droppedFrames: 5, health: { hostAttached: true, globalPreset: 2 }, conversations: [] });
    }
    else if (msg.type === 'req' && msg.method === 'convo.snapshot') {
      totalSnapRequests += 1; inFlightCount += 1; if (inFlightCount > maxInFlight) maxInFlight = inFlightCount;
      pendingReqs.push({ sock, reqId: msg.reqId, params: msg.params, respond(result) { inFlightCount -= 1; sock.emitJson({ type: 'res', reqId: msg.reqId, ok: true, result }); } });
    }
    else if (msg.type === 'req') { sock.emitJson({ type: 'res', reqId: msg.reqId, ok: true, result: { ok: true } }); }
  } });
  const state = createSessionState(identity); const controller = createControllerForTest(state);
  try {
    controller.startWorkspaceSession(); await waitFor(() => state.wsStatus === 'connected', { timeout: 2000 }); const selP = controller.selectConversation(CID_1);
    await waitFor(() => pendingReqs.length === 1, { timeout: 2000 }); pendingReqs.shift().respond(makeSnap(1000)); await selP;
    totalSnapRequests = 0; maxInFlight = 0; env.sockets[0].close(4000, 'network_switch');
    await waitFor(() => env.sockets.length === 2 && pendingReqs.length === 1, { timeout: 3000 });
    controller.handleTapDelta({ kind: 'summaries', data: { changed: [{ id: CID_1, status: 'RUNNING', stepCount: 1002, waitingSteps: [] }] } });
    controller.handleTapDelta({ kind: 'stream', data: { cascadeId: CID_1, stepIdx: 1001, offset: 0, chunk: 'new', reset: true, status: 'RUNNING', stepCount: 1002 } });
    equal(totalSnapRequests, 1); equal(maxInFlight, 1); pendingReqs.shift().respond(makeSnap(1001));
    await waitFor(() => pendingReqs.length === 1, { timeout: 2000 }); equal(totalSnapRequests, 2); equal(maxInFlight, 1);
    controller.handleTapDelta({ kind: 'stream', data: { cascadeId: CID_1, stepIdx: 1002, offset: 0, chunk: 'covered', reset: true, status: 'RUNNING', stepCount: 1003 } });
    equal(totalSnapRequests, 2); pendingReqs.shift().respond(makeSnap(1003)); await delay(120);
    equal(totalSnapRequests, 2); equal(maxInFlight, 1); equal(state.snapshots.get(CID_1)?.totalSteps, 1003);
  } finally { controller.dispose(); env.restore(); }
});

test('startWorkspaceSession resets activeDesiredCid and overtaken syncWatchOnServer does not deadlock coalesced refreshes', async () => {
  const identity = await generateTestIdentity('dev-deadlock-fix'); const pendingReqs = []; let totalSnapRequests = 0;
  const env = installBrowserMockEnv({ autoRespond(sock, msg) {
    if (msg.type === 'hello') { sock.emitJson({ type: 'welcome', epoch: 'ep-dl', seq: 1, health: { hostAttached: true, globalPreset: 2 }, conversations: [] }); }
    else if (msg.type === 'req' && msg.method === 'convo.snapshot') { totalSnapRequests += 1; pendingReqs.push({ sock, reqId: msg.reqId, params: msg.params, respond(result) { sock.emitJson({ type: 'res', reqId: msg.reqId, ok: true, result }); } }); }
    else if (msg.type === 'req') { sock.emitJson({ type: 'res', reqId: msg.reqId, ok: true, result: { ok: true } }); }
  } });
  const state = createSessionState(identity); const controller = createControllerForTest(state);
  try {
    controller.startWorkspaceSession(); await waitFor(() => state.wsStatus === 'connected', { timeout: 2000 }); const sel1 = controller.selectConversation(CID_1);
    await waitFor(() => pendingReqs.length === 1, { timeout: 2000 }); pendingReqs.shift().respond(makeSnap(1000)); await sel1;
    totalSnapRequests = 0; controller.startWorkspaceSession(); await waitFor(() => env.sockets.length === 2 && state.wsStatus === 'connected', { timeout: 2000 });
    equal(totalSnapRequests, 0); const refreshAfterRestart = controller.refreshAllData(); await waitFor(() => pendingReqs.length === 1, { timeout: 2000 });
    equal(totalSnapRequests, 1); pendingReqs.shift().respond(makeSnap(1001)); await refreshAfterRestart;
    equal(state.snapshots.get(CID_1)?.totalSteps, 1001); const sel2 = controller.selectConversation(CID_1); await waitFor(() => pendingReqs.length === 1, { timeout: 2000 });
    pendingReqs.shift().respond(makeSnap(1002)); await sel2; totalSnapRequests = 0;
    env.sockets[1].close(4000, 'network_switch'); await waitFor(() => env.sockets.length === 3 && pendingReqs.length === 1, { timeout: 3000 }); const watchSyncReq1 = pendingReqs.shift();
    const uncoalescedP = controller.fetchAndRenderSnapshot(CID_1, { coalesce: false, showLoading: false }); await waitFor(() => pendingReqs.length === 1, { timeout: 2000 });
    const uncoalescedReq = pendingReqs.shift(); uncoalescedReq.respond(makeSnap(1005)); await uncoalescedP;
    equal(state.snapshots.get(CID_1)?.totalSteps, 1005); watchSyncReq1.respond(makeSnap(1003)); await delay(30);
    const postOvertakeRefresh = controller.refreshAllData(); await waitFor(() => pendingReqs.length === 1, { timeout: 2000 }); pendingReqs.shift().respond(makeSnap(1006));
    await postOvertakeRefresh; equal(state.snapshots.get(CID_1)?.totalSteps, 1006); env.sockets[2].close(4000, 'network_switch');
    await waitFor(() => env.sockets.length === 4 && pendingReqs.length === 1, { timeout: 3000 }); const watchSyncReq2 = pendingReqs.shift();
    const rawHeadP = controller.getWsClient().fetchSnapshot(CID_1, { trackHead: true }); await waitFor(() => pendingReqs.length === 1, { timeout: 2000 });
    pendingReqs.shift().respond(makeSnap(1008)); await rawHeadP;
    controller.handleTapDelta({ kind: 'summaries', data: { changed: [{ id: CID_1, status: 'RUNNING', stepCount: 1010, waitingSteps: [] }] } }); equal(pendingReqs.length, 0);
    watchSyncReq2.respond(makeSnap(1006)); await waitFor(() => pendingReqs.length === 1, { timeout: 2000 }); pendingReqs.shift().respond(makeSnap(1010));
    await waitFor(() => state.snapshots.get(CID_1)?.totalSteps === 1010, { timeout: 2000 });
  } finally { controller.dispose(); env.restore(); }
});

test('Remote tap keeps opaque project and subagent metadata and rejects operations on a matching local UUID', async t => {
  const { normalizeSummaryItem } = await import('../../desktop/modules/remote-tap-helpers.mjs');
  const { mountPwa } = await import('../helpers/dom.mjs');
  mountPwa(t);
  const id = 'rc~desk~' + CID_1, parent = 'rc~desk~22222222-2222-4222-8222-222222222222';
  const raw = {
    parentConversationId: parent, subagentSpec: { role: 'Reviewer' }, offlineRemoteControlCache: true,
    projectId: 'same-project', createdTime: { seconds: 1700000000 }, hasRunningSubagents: true, backgroundTaskCount: 2.9,
    trajectoryMetadata: { workspaceUris: ['file:///home/desk/Shared%20Repo'] },
    waitingSteps: [{ stepIndex: 4, step: { metadata: { toolCall: { name: 'run_command' } } } }],
  };
  const item = normalizeSummaryItem(id, raw, null, new Proxy({}, { get() { assert.fail('local project lookup'); } }));
  deepEqual([item.id, item.remoteHostId, item.remoteRef, item.status, item.subagentLabel, item.parentConversationId],
    [id, 'desk', id, 'WAITING', 'Reviewer', parent]);
  deepEqual([item.projectId, item.projectName, item.remoteProjectPath, item.remoteProjectId],
    ['', 'Shared Repo', '/home/desk/Shared Repo', 'same-project']);
  check(item.offlineCache && item.isSubagent && item.isRemote && item.readOnly && item.backgroundRunning);
  equal(item.backgroundTaskCount, 2);
  equal(item.createdTime, '2023-11-14T22:13:20.000Z');
  equal(item.capabilities.canWatch, false);
  assert.notEqual(computeSummarySig(item), computeSummarySig({ ...item, offlineCache: false }));
  for (const local of [CID_1, 'cid-pin-2']) equal(normalizeSummaryItem(local, {}).isRemote, undefined);

  const touched = [], touch = arg => touched.push(arg);
  const summaries = { [CID_1]: { summary: 'Local' }, [parent]: { status: 2 }, [id]: raw };
  const store = { subscribe: () => () => {}, getState: () => ({
    trajectorySummaries: { summaries, indexes: { byParent: { [parent]: [id], [CID_1]: [id] } } },
  }) };
  const lsClient = { sendUserCascadeMessage: touch, handleCascadeUserInteraction: touch, getCascadeTrajectory: touch,
    createAgentStateProviderForConvo: touch, cancelCascadeInvocation: touch };
  document.getElementById('root').__reactContainer$test = { memoizedProps: { store, lsClient } };
  const mod = tapMod.createRemoteTapModule({ state: { disposed: false } });
  t.after(() => mod.dispose());
  const tap = window.__agRemoteTap, list = tap.listSummaries().conversations;
  equal(list.length, 2);
  equal(list.find(c => c.id === parent).waitingSubagents[0].remoteRef, id);
  equal(list.find(c => c.id === CID_1).waitingSubagents, undefined);
  for (const read of [tap.watch, tap.unwatch, tap.getSnapshot, tap.getSummaryMeta]) equal((await read(id)).error, 'invalid_cascade_id');
  for (const method of ['owns', 'send', 'approve', 'cancel', 'compact', 'annotate', 'queue.delete']) {
    equal((await tap.invoke('convo.' + method, { cascadeId: id })).error, 'invalid_cascade_id');
  }
  const { createTapWriteActions } = await import('../../desktop/modules/remote-tap-actions.mjs');
  const { LOCAL_UUID_RE } = await import('../../remote/shared/protocol.mjs');
  const actions = createTapWriteActions({ uuidRe: LOCAL_UUID_RE, locateHandles: touch });
  for (const action of [actions.sendMessage, actions.approveInteraction, actions.cancelConversation, actions.annotateConversation]) {
    equal((await action({ cascadeId: id })).error, 'invalid_cascade_id');
  }
  deepEqual(touched, []);
});
