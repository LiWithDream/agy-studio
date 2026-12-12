import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import vm from 'node:vm';
import { createAuditLogger } from '../remote/gateway/audit.mjs';
import { createCodexAdapter } from '../remote/gateway/codex-adapter.mjs';
import { filterCodexWatcherFrame } from '../remote/gateway/codex-thread-visibility.mjs';
import { createBackgroundTasks, terminalTitle } from '../remote/gateway/codex-background-tasks.mjs';
import { discoverCodexCdpPort } from '../remote/gateway/codex-cdp-client.mjs';
import { createCodexDiskFallback } from '../remote/gateway/codex-disk-fallback.mjs';
import { normalizePathKey, normalizeTurnItemsToSteps, stripWinExtendedPrefix } from '../remote/gateway/codex-normalizer.mjs';
import { createCodexRpcHandler, isCodexMethod } from '../remote/gateway/codex-rpc-handler.mjs';
import { CODEX_TAP_VERSION, buildCodexTapScript } from '../remote/gateway/codex-tap-script.mjs';
import {
  applyCodexItemEvent, applyCodexStreamDelta, applyCodexTurnEvent, createInitialCodexState,
  getCodexVisibleSteps,
} from '../remote/pwa/src/codex-store.mjs';
import { createGatewayServer } from '../remote/gateway/server.mjs';
import { createTargetVm, seedCodexHomeSqlite, createMockCdpServer, pollUntil, REPO_ROOT } from './codex-gateway-fixtures.mjs';

test('Codex tap awaits appServices, accepts direct and window responses and never retries rejected writes', async (t) => {
  const target = createTargetVm();
  const calls = [];
  const abandoned = [];
  const appServer = {
    async request({ hostId, request }) {
      assert.equal(hostId, 'local');
      calls.push(request.method);
      const message = { id: request.id, result: { data: [request.method] } };
      if (request.method === 'thread/list') return { type: 'mcp-response', message };
      if (request.method === 'project/list') target.dispatchWindowMessage({ type: 'mcp-response', message });
      if (request.method === 'turn/start') throw new Error('dispatch rejected');
    },
    abandon(hostId, id) { abandoned.push({ hostId, id }); },
    async respond(reply) { calls.push(reply.response.id); },
  };
  target.ctx.__webpack_require__ = Object.assign(() => ({}), {
    c: { services: { exports: { appServices: { appServer } } } },
  });
  vm.runInContext(buildCodexTapScript(), target.ctx);
  const tap = target.ctx.__agyCodexTap;
  t.after(() => tap.dispose());
  assert.deepEqual((await tap.rpc('thread/list')).data, ['thread/list']);
  assert.deepEqual((await tap.rpc('project/list')).data, ['project/list']);
  await assert.rejects(tap.rpc('turn/start', {}, 500), /dispatch rejected/);
  await assert.rejects(tap.rpc('thread/read', {}, 20), /codex_request_timeout/);
  assert.equal(abandoned.length, 1);
  assert.equal(abandoned[0].hostId, 'local');
  assert.match(abandoned[0].id, /^agy-cdp-/);
  await tap.respondServerRequest({ id: 42, result: { decision: 'accept' } });
  assert.deepEqual(calls, ['thread/list', 'project/list', 'turn/start', 'thread/read', 42]);
  assert.equal(target.viewMessages.length, 0);
});

test('Win32 CDP port discovery prefers non-type main process and enforces loopback security', async () => {
  const procRows = [
    { ProcessId: 101, ExecutablePath: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0\\app\\ChatGPT.exe', CommandLine: '"ChatGPT.exe" --type=renderer --remote-debugging-port=39991' },
    { ProcessId: 88, ExecutablePath: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0\\app\\ChatGPT.exe', CommandLine: '"ChatGPT.exe" --remote-debugging-port=39252' },
    { ProcessId: 50, ExecutablePath: 'C:\\Other\\ChatGPT.exe', CommandLine: '"ChatGPT.exe" --remote-debugging-port=40001' },
  ];
  const discovered = await discoverCodexCdpPort({
    platform: 'win32',
    env: {},
    execFileImpl: (_bin, _args, _opts, cb) => cb(null, JSON.stringify(procRows)),
  });
  assert.equal(discovered.port, 39252);
  assert.equal(discovered.pid, 88);
  assert.equal(discovered.source, 'process');

  const singleObj = await discoverCodexCdpPort({
    platform: 'win32',
    env: {},
    execFileImpl: (_bin, _args, _opts, cb) => cb(null, JSON.stringify(procRows[1])),
  });
  assert.equal(singleObj.port, 39252);
  assert.equal((await discoverCodexCdpPort({ cdpPort: 45123, env: {} })).port, 45123);
  assert.equal((await discoverCodexCdpPort({ cdpUrl: 'http://127.0.0.1:46001', env: {} })).port, 46001);
  assert.equal((await discoverCodexCdpPort({ env: { AGY_CODEX_CDP_PORT: '47002' }, platform: 'linux' })).port, 47002);

  await assert.rejects(() => discoverCodexCdpPort({ cdpHost: '203.0.113.50' }), (err) => err.code === 'refusing_non_loopback_cdp');
});

test('Multi-target CDP probe selects main window, installs non-enumerable tap, and supports read/write RPCs', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-cdp-main-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  const projRoot = path.join(tmpDir, 'repo-main');
  fs.mkdirSync(path.join(projRoot, '.git', 'info'), { recursive: true });
  seedCodexHomeSqlite(codexHome);

  let createdThreadId = 'th-created-1';
  const mockCdp = await createMockCdpServer({
    multiTarget: true,
    onRpc: (req) => {
      if (req.method === 'project/list') return { result: { data: [{ id: 'proj-1', name: 'Alpha Repo', roots: [{ path: projRoot }], position: 0 }] } };
      if (req.method === 'model/list') return { result: { data: [{ id: 'gpt-5.3-codex', model: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }] } };
      if (req.method === 'collaborationMode/list') return { result: { data: [{ mode: 'plan', model: 'gpt-5.3-codex', settings: { model: 'gpt-5.3-codex', reasoningEffort: 'high' } }] } };
      if (req.method === 'account/read') return { result: { account: { email: 'user@example.invalid', planType: 'pro' } } };
      if (req.method === 'thread/list') {
        return { result: { data: [{ id: 'th-1', title: 'Alpha Thread', cwd: projRoot, model: 'gpt-5.3-codex', status: { type: 'idle' }, projectId: 'proj-1' }], nextCursor: null, readStates: { 'th-1': { firstUnread: false } } } };
      }
      if (req.method === 'thread/read') {
        return { result: { thread: { id: req.params.threadId, title: 'Alpha Thread', cwd: projRoot, model: 'gpt-5.3-codex', status: { type: 'idle' }, turns: [] }, readState: { firstUnread: false, revision: 'rev-1' } } };
      }
      if (req.method === 'thread/turns/list') return { result: { data: [{ id: 't-1', status: 'completed', items: [{ id: 'i-1', type: 'agentMessage', text: 'ready' }] }], nextCursor: null } };
      if (req.method === 'thread/queue/list') return { result: { data: [] } };
      if (req.method === 'thread/start') {
        assert.equal(req.params.sandbox, 'workspace-write');
        return { result: { thread: { id: createdThreadId, cwd: projRoot, projectId: 'proj-1', model: 'gpt-5.3-codex', status: { type: 'idle' } } } };
      }
      if (req.method === 'turn/start') return { result: { turn: { id: 'turn-start-1', status: 'inProgress', items: [] } } };
      if (req.method === 'project/create') return { result: { project: { id: 'proj-new', name: req.params.name, roots: req.params.roots, position: 1 } } };
      if (req.method === 'slow/method') return { hang: true };
      return { result: {} };
    },
  });
  t.after(async () => { await mockCdp.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

  const adapter = createCodexAdapter({
    remoteDir: path.join(tmpDir, 'remote'),
    codexHome,
    config: { mode: 'cdp', cdpPort: mockCdp.port, defaultSandboxPolicy: 'workspace-write', autoReconnect: false },
  });
  t.after(async () => adapter.close());

  const status = await adapter.ensureStarted();
  assert.equal(status.state, 'ready');
  assert.equal(status.hostAttached, true);
  assert.equal(status.source, 'cdp');
  assert.equal(status.cdpPort, mockCdp.port);
  assert.equal(status.activeDesktopThreadId, 'th-1');

  // Verify window.__agyCodexTap is non-enumerable & hot-swap re-eval disposes cleanly without breaking bridge
  assert.equal(vm.runInContext('Object.keys(window).includes("__agyCodexTap")', mockCdp.mainVm.ctx), false);
  assert.equal(vm.runInContext('window.__agyCodexTap.version', mockCdp.mainVm.ctx), CODEX_TAP_VERSION);
  const reeval = vm.runInContext(buildCodexTapScript(), mockCdp.mainVm.ctx);
  assert.equal(reeval.hasBridge, true);

  const threadsRes = await adapter.listThreads({ projectId: 'proj-1' });
  assert.equal(threadsRes.source, 'cdp');
  assert.equal(threadsRes.threads[0].isDesktopActive, true);
  assert.equal(threadsRes.threads[0].pinned, true);

  const created = await adapter.createThread({ projectId: 'proj-1', text: 'hello' });
  assert.equal(created.ok, true);
  assert.equal(created.thread.id, createdThreadId);
  assert.ok(mockCdp.mainVm.viewMessages.some((m) => m.type === 'open-in-main-window' && m.threadId === createdThreadId && m.path === `/local/${createdThreadId}`));

  // Verify request timeout triggers mcp-request-abandon with requestId
  await assert.rejects(() => adapter._cdp.rpc('slow/method', {}, { timeoutMs: 40 }), (e) => e.code === 'codex_request_timeout');
  assert.ok(mockCdp.mainVm.viewMessages.some((m) => m.type === 'mcp-request-abandon' && typeof m.requestId === 'string'));

  // Verify upload attachment dir updates .git/info/exclude & prepareUploadPath
  const prep = await adapter.prepareUploadPath({ threadId: 'th-1', fileName: 'notes.txt', mimeType: 'text/plain', sizeBytes: 128 });
  assert.ok(prep.destPath.includes('.agy-codex-uploads'));
  assert.match(fs.readFileSync(path.join(projRoot, '.git', 'info', 'exclude'), 'utf8'), /\.agy-codex-uploads\//);
});

test('Desktop draft guard ignores only unaccepted Codex suggestions and preserves real input', async (t) => {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<div class="ProseMirror" data-codex-composer contenteditable="true"></div>');
  t.after(() => dom.window.close());
  const editor = dom.window.document.querySelector('.ProseMirror');
  editor.getClientRects = () => [{ width: 400, height: 40 }];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-suggestion-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const mock = await createMockCdpServer({ onRpc: req => {
    if (req.method === 'thread/read') return { result: { thread: { id: 'th-1', cwd: tmp, status: { type: 'idle' } } } };
    if (req.method === 'turn/start') return { result: { turn: { id: 'turn-1', status: 'inProgress' } } };
    return { result: {} };
  } });
  t.after(() => mock.close());
  const doc = mock.mainVm.ctx.document, query = doc.querySelectorAll;
  doc.querySelectorAll = sel => sel.includes('[data-codex-composer][contenteditable="true"]') ? [editor] : query(sel);
  const adapter = createCodexAdapter({ remoteDir: tmp, codexHome: tmp, config: { cdpPort: mock.port, autoReconnect: false } });
  t.after(() => adapter.close());
  const suggestion = '<span class="ProseMirror-widget" data-cumberbatch inert aria-hidden="true" contenteditable="false">'
    + '<span class="cumberbatch-content"><p>自动建议</p></span><span contenteditable="false">按 Tab 键接受</span></span>';
  const paragraph = editor.ownerDocument.createElement('p');
  paragraph.setAttribute('data-empty-paragraph', 'true');
  paragraph.innerHTML = '\u200b' + suggestion + '<br class="ProseMirror-trailingBreak">';
  editor.append(paragraph);
  const original = editor.innerHTML;
  await adapter.ensureStarted();
  const inspect = async () => (await adapter._cdp.inspectDesktopUi()).composer;
  assert.equal((await inspect()).hasUnsentDraft, false);
  assert.equal((await inspect()).draftText, '');
  assert.equal(editor.innerHTML, original);

  paragraph.prepend('用户草稿');
  await assert.rejects(() => adapter.sendMessage({ threadId: 'th-1', text: 'mobile' }),
    err => err.code === 'desktop_has_unsent_draft' && err.detail === '用户草稿');
  assert.equal(mock.rpcCalls.some(c => c.method === 'turn/start'), false);
  assert.ok(editor.querySelector('[data-cumberbatch]'), 'inspecting the preview must not mutate the editor');

  editor.textContent = '自动建议 按 Tab 键接受';
  assert.equal((await inspect()).hasUnsentDraft, true, 'typed or accepted text is real input');
  editor.innerHTML = '<span contenteditable="false">@file</span>' + suggestion;
  assert.equal((await inspect()).draftText, '@file');
  // Restore the actual nodes. Parsing nested editor paragraphs as HTML changes their hierarchy.
  paragraph.firstChild.remove();
  editor.replaceChildren(paragraph);
  assert.equal((await adapter.sendMessage({ threadId: 'th-1', text: 'mobile' })).mode, 'turn_started');
  assert.equal(mock.rpcCalls.filter(c => c.method === 'turn/start').length, 1);
  assert.equal(editor.innerHTML, original);
});

test('Unsent draft guard blocks conflicting thread send unless forceIgnoreDesktopDraft=true; strict steer semantics', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-draft-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  seedCodexHomeSqlite(codexHome);

  let failSteerAsCompleted = false;
  const mockCdp = await createMockCdpServer({
    onRpc: (req) => {
      if (req.method === 'thread/read') return { result: { thread: { id: req.params.threadId, cwd: tmpDir, status: { type: 'idle' } } } };
      if (req.method === 'turn/start') return { result: { turn: { id: 'turn-started-9', status: 'inProgress' } } };
      if (req.method === 'turn/steer') {
        if (failSteerAsCompleted) throw new Error('Turn already completed');
        return { result: { turnId: req.params.expectedTurnId } };
      }
      return { result: {} };
    },
  });
  t.after(async () => { await mockCdp.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'r'), codexHome, config: { cdpPort: mockCdp.port, autoReconnect: false } });
  t.after(async () => adapter.close());
  await adapter.ensureStarted();

  // Desktop views th-1 with unsent composer draft (and preview dialog must NOT trigger activeRequestCards)
  mockCdp.mainVm.state.visibleResponseThreadId = 'th-1';
  mockCdp.mainVm.state.draftText = 'unsubmitted desktop prompt text';
  const uiInfo = await adapter._cdp.inspectDesktopUi();
  assert.equal(uiInfo.composer.hasUnsentDraft, true);
  assert.equal(uiInfo.activeRequestCards.length, 0);

  await assert.rejects(
    () => adapter.sendMessage({ threadId: 'th-1', text: 'mobile msg' }),
    (err) => err.code === 'desktop_has_unsent_draft' && err.detail === 'unsubmitted desktop prompt text'
  );
  assert.equal(mockCdp.rpcCalls.some((c) => c.method === 'turn/start'), false);

  // Sending to a different thread th-2 does NOT block even with draft in th-1
  const diffRes = await adapter.sendMessage({ threadId: 'th-2', text: 'other thread' });
  assert.equal(diffRes.ok, true);
  assert.equal(diffRes.mode, 'turn_started');

  // Sending to th-1 WITH forceIgnoreDesktopDraft=true overrides draft guard
  const forced = await adapter.sendMessage({ threadId: 'th-1', text: 'override draft', forceIgnoreDesktopDraft: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.mode, 'turn_started');

  // Active request card strictly scanned via [data-codex-composer-request]
  mockCdp.mainVm.state.requestCards = [{ summary: 'Approve shell run?', hasOptions: true, hasFreeText: false }];
  assert.equal((await adapter._cdp.inspectDesktopUi()).activeRequestCards[0].hasOptions, true);

  // Strict steer semantics: never auto-fallback to turn/start when no turn or steer fails
  mockCdp.pushNotification('turn/completed', { threadId: 'th-1', turn: { id: 'turn-started-9', status: 'completed' } });
  await pollUntil(() => adapter.watchThread('th-1').then((w) => w.activeTurnId === null).catch(() => false));
  mockCdp.mainVm.state.draftText = '';
  const startCountBefore = mockCdp.rpcCalls.filter((c) => c.method === 'turn/start').length;
  await assert.rejects(() => adapter.sendMessage({ threadId: 'th-1', text: 'steer when idle', sendMode: 'steer' }), (e) => e.code === 'turn_already_ended');

  mockCdp.pushNotification('turn/started', { threadId: 'th-1', turn: { id: 'turn-live-1', status: 'inProgress' } });
  await pollUntil(() => adapter.watchThread('th-1').then((w) => w.activeTurnId === 'turn-live-1').catch(() => false));
  failSteerAsCompleted = true;
  await assert.rejects(() => adapter.sendMessage({ threadId: 'th-1', text: 'late steer', sendMode: 'steer' }), (e) => e.code === 'turn_already_ended');
  assert.equal(mockCdp.rpcCalls.filter((c) => c.method === 'turn/start').length, startCountBefore);
});

test('Manager timeline keeps mobile messages visible after turn completion without reloading the thread', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-live-'));
  const mock = await createMockCdpServer();
  const subscriptions = [];
  let connect;
  function managerFactory() {
    if (false) { messagePortReadOrigin(); getRemoteMain(); }
    return {
      subscribe({ type, methods, listener }) {
        if (type !== 'notification') return () => {};
        const sub = { methods, listener, onRpcBroken(fn) { this.breakConnection = fn; }, dispose() { this.closed = true; } };
        subscriptions.push(sub);
        return Promise.resolve(sub);
      },
    };
  }
  const appServices = {
    appServer: { request: async ({ request }) => ({ type: 'mcp-response', message: { id: request.id, result: {} } }) },
    appServerManagers: { subscribe(host, fn) { connect = (generation) => fn({ status: 'ready', directPortGeneration: generation }); connect(1); } },
  };
  mock.mainVm.ctx.__webpack_require__ = Object.assign(() => ({}), {
    c: { services: { exports: { appServices, managerFactory } } },
  });
  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'r'), codexHome: tmpDir, config: { cdpPort: mock.port, autoReconnect: false } });
  t.after(async () => {
    await adapter.close();
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  const state = createInitialCodexState();
  const handlers = { codex_turn: applyCodexTurnEvent, codex_item: applyCodexItemEvent, codex_stream: applyCodexStreamDelta };
  const turns = [];
  adapter.onDelta(({ kind, data }) => {
    handlers[kind]?.(state, data);
    if (kind === 'codex_turn') turns.push(data.phase);
  });
  await adapter.ensureStarted();
  const ready = () => mock.mainVm.ctx.__agyCodexTap.getManagerStatus().timelineConnected;
  await pollUntil(ready);
  const threadId = 'th-mobile', turnId = 'turn-mobile';
  const visible = () => getCodexVisibleSteps(state, threadId).map((step) => step.text);
  function push(method, payload, mirror = false) {
    const params = { threadId, turnId, ...payload };
    const sub = subscriptions.at(-1);
    assert.ok(sub.methods.includes(method));
    if (mirror) mock.pushNotification(method, params);
    sub.listener({ method, params });
  }
  push('turn/started', { turn: { id: turnId, status: 'inProgress' } }, true);
  const user = { id: 'user', type: 'userMessage', content: [{ type: 'text', text: 'Hello' }] };
  push('item/started', { item: user }, true);
  push('item/completed', { item: user });
  push('item/started', { item: { id: 'agent', type: 'agentMessage', text: '' } }, true);
  push('item/agentMessage/delta', { itemId: 'agent', delta: 'Hi' }, true);
  await pollUntil(() => visible()[1]);
  assert.deepEqual(visible(), ['Hello', 'Hi']);
  push('item/completed', { item: { id: 'agent', type: 'agentMessage', text: 'Hi there' } });
  push('turn/completed', { turn: { id: turnId, status: 'completed', items: [] } }, true);
  await pollUntil(() => turns.includes('completed'));
  assert.deepEqual(turns, ['started', 'completed']);
  assert.deepEqual(visible(), ['Hello', 'Hi there']);
  connect(2);
  await pollUntil(ready);
  assert.equal(subscriptions[0].closed, true);
  subscriptions[0].listener({ method: 'turn/started', params: { threadId, turn: { id: 'stale' } } });
  subscriptions[1].breakConnection();
  assert.equal(ready(), false);
  mock.pushNotification('turn/started', { threadId, turn: { id: 'fallback' } });
  await pollUntil(() => state.streams[threadId].activeTurnId === 'fallback');
  assert.deepEqual(turns, ['started', 'completed', 'started']);
});

test('Stream 30ms batching, item completion dedupe, busy queue auto-start, and interrupted skip', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-stream-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  seedCodexHomeSqlite(codexHome);

  const queueItems = [];
  let idleOnServer = false;
  const mockCdp = await createMockCdpServer({
    onRpc: (req) => {
      if (req.method === 'thread/read') return { result: { thread: { id: req.params.threadId, cwd: tmpDir, status: { type: idleOnServer ? 'idle' : 'active' } } } };
      if (req.method === 'thread/queue/add') {
        const sub = { id: `q-${queueItems.length + 1}`, previewText: req.params.input?.[0]?.text || '' };
        queueItems.push(sub);
        return { result: { queuedSubmission: sub } };
      }
      if (req.method === 'thread/queue/list') return { result: { data: [...queueItems] } };
      if (req.method === 'thread/queue/start') {
        const idx = queueItems.findIndex((q) => q.id === req.params.queuedSubmissionId);
        if (idx >= 0) queueItems.splice(idx, 1);
        return { result: { started: true } };
      }
      if (req.method === 'turn/interrupt') { idleOnServer = true; return { result: {} }; }
      return { result: {} };
    },
  });
  t.after(async () => { await mockCdp.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

  const adapter = createCodexAdapter({
    remoteDir: path.join(tmpDir, 'r'),
    codexHome,
    config: { cdpPort: mockCdp.port, streamBatchDelayMs: 25, autoStartQueueDelayMs: 40, autoReconnect: false },
  });
  t.after(async () => adapter.close());
  const deltas = [];
  adapter.onDelta((d) => deltas.push(d));
  await adapter.ensureStarted();
  await pollUntil(() => adapter.getStatus().lastProbeAtMs > 0);

  mockCdp.pushNotification('turn/started', { threadId: 'th-1', turn: { id: 't-1', status: 'inProgress' } });
  mockCdp.pushNotification('item/agentMessage/delta', { threadId: 'th-1', turnId: 't-1', itemId: 'itm-1', delta: 'Hello ' });
  mockCdp.pushNotification('item/agentMessage/delta', { threadId: 'th-1', turnId: 't-1', itemId: 'itm-1', delta: 'CDP!' });

  await pollUntil(() => deltas.some((d) => d.kind === 'codex_stream'));
  const streamDeltas = deltas.filter((d) => d.kind === 'codex_stream');
  assert.equal(streamDeltas.length, 1);
  assert.equal(streamDeltas[0].data.delta, 'Hello CDP!');

  // Reasoning summaryPartAdded inserts newline separator between multi-part summaryTextDelta streams (never before first)
  deltas.length = 0;
  mockCdp.pushNotification('item/reasoning/summaryPartAdded', { threadId: 'th-1', turnId: 't-1', itemId: 'rs-part', summaryIndex: 0 });
  mockCdp.pushNotification('item/reasoning/summaryTextDelta', { threadId: 'th-1', turnId: 't-1', itemId: 'rs-part', summaryIndex: 0, delta: 'Part A' });
  await pollUntil(() => deltas.some((d) => d.kind === 'codex_stream' && d.data?.itemId === 'rs-part'));
  mockCdp.pushNotification('item/reasoning/summaryPartAdded', { threadId: 'th-1', turnId: 't-1', itemId: 'rs-part', summaryIndex: 1 });
  mockCdp.pushNotification('item/reasoning/summaryTextDelta', { threadId: 'th-1', turnId: 't-1', itemId: 'rs-part', summaryIndex: 1, delta: 'Part B' });
  await pollUntil(() => deltas.filter((d) => d.kind === 'codex_stream' && d.data?.itemId === 'rs-part').map((d) => d.data.delta).join('').includes('Part B'));
  const combinedReasoning = deltas.filter((d) => d.kind === 'codex_stream' && d.data?.itemId === 'rs-part').map((d) => d.data.delta).join('');
  assert.equal(combinedReasoning, 'Part A\nPart B');

  // Duplicate item/completed for same itemId should only increment stepCount once
  mockCdp.pushNotification('item/completed', { threadId: 'th-1', turnId: 't-1', item: { id: 'itm-1', type: 'agentMessage', text: 'Hello CDP!' } });
  mockCdp.pushNotification('item/completed', { threadId: 'th-1', turnId: 't-1', item: { id: 'itm-1', type: 'agentMessage', text: 'Hello CDP!' } });
  await pollUntil(() => deltas.filter((d) => d.kind === 'codex_item').length >= 2);
  const completedItems = deltas.filter((d) => d.kind === 'codex_item');
  assert.equal(completedItems[0].data.stepCount, completedItems[1].data.stepCount);

  // Busy queue add + auto-start after completed
  const qRes = await adapter.sendMessage({ threadId: 'th-1', text: 'queued followup', sendMode: 'queue' });
  assert.equal(qRes.mode, 'queued');
  idleOnServer = true;
  mockCdp.pushNotification('turn/completed', { threadId: 'th-1', turn: { id: 't-1', status: 'completed' } });
  await pollUntil(() => mockCdp.rpcCalls.some((c) => c.method === 'thread/queue/start'));

  // Interrupted turn MUST NOT auto-start remaining queue
  idleOnServer = false;
  await adapter.sendMessage({ threadId: 'th-1', text: 'stay queued', sendMode: 'queue' });
  mockCdp.pushNotification('turn/started', { threadId: 'th-1', turn: { id: 't-2', status: 'inProgress' } });
  await pollUntil(() => adapter.watchThread('th-1').then((w) => w.activeTurnId === 't-2').catch(() => false));
  const startsBefore = mockCdp.rpcCalls.filter((c) => c.method === 'thread/queue/start').length;
  await adapter.interruptTurn({ threadId: 'th-1' });
  mockCdp.pushNotification('turn/completed', { threadId: 'th-1', turn: { id: 't-2', status: 'interrupted' } });
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(mockCdp.rpcCalls.filter((c) => c.method === 'thread/queue/start').length, startsBefore);
});

test('Codex queueSteer targets only the running turn and removes the submission only after acceptance', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-qsteer-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  seedCodexHomeSqlite(codexHome);
  const image = { type: 'localImage', path: 'a.png' };
  const queue = [{ id: 'qs-1', input: [{ type: 'text', text: '原文' }, image] }];
  let rejectSteer = true;
  const mock = await createMockCdpServer({
    onRpc: ({ method, params }) => {
      if (method === 'thread/read') return { result: { thread: { id: params.threadId, cwd: tmpDir, status: { type: 'active' } } } };
      if (method === 'thread/queue/list') return { result: { data: [...queue] } };
      if (method === 'turn/steer') return rejectSteer
        ? { error: { code: -32000, message: 'steer rejected' } }
        : { result: { turnId: params.expectedTurnId } };
      if (method === 'thread/queue/delete') {
        if (params.queuedSubmissionId === 'qs-2') return { error: { code: -32000, message: 'delete rejected' } };
        queue.splice(0, 1);
        return { result: { deleted: true } };
      }
      return { result: {} };
    },
  });
  t.after(async () => { await mock.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });
  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'r'), codexHome, config: { cdpPort: mock.port, autoReconnect: false } });
  t.after(() => adapter.close());
  await adapter.ensureStarted();
  await pollUntil(() => adapter.getStatus().lastProbeAtMs > 0);
  mock.pushNotification('turn/started', { threadId: 'th-1', turn: { id: 't-live', status: 'inProgress' } });
  await pollUntil(() => adapter.watchThread('th-1').then((w) => w.activeTurnId === 't-live'));
  const handler = createCodexRpcHandler({ codexAdapter: adapter });
  t.after(() => handler.close());
  const steer = (extra = {}, role = 'steer') => handler.handle('codex.thread.queue.steer',
    { threadId: 'th-1', queuedSubmissionId: 'qs-1', expectedTurnId: 't-live', ...extra }, { device: { role } });
  assert.equal((await steer({}, 'observe')).error, 'forbidden_role_observe');
  assert.equal((await steer({ expectedTurnId: 't-old' })).error, 'turn_already_ended');
  assert.equal((await steer()).ok, false);
  assert.equal(queue.length, 1);
  rejectSteer = false;
  const res = await steer({ text: '新内容' });
  assert.equal(res.result?.mode, 'steered');
  assert.deepEqual(res.result.items, []);
  assert.equal((await steer()).error, 'queued_message_not_found');
  const ops = mock.rpcCalls.filter((c) => ['turn/start', 'turn/steer', 'thread/queue/delete', 'thread/queue/start'].includes(c.method));
  assert.deepEqual(ops.map((c) => c.method), ['turn/steer', 'turn/steer', 'thread/queue/delete']);
  assert.deepEqual(JSON.parse(JSON.stringify(ops[0].params.input)), [{ type: 'text', text: '原文' }, image]);
  assert.deepEqual(JSON.parse(JSON.stringify(ops[1].params.input)), [{ type: 'text', text: '新内容' }, image]);
  assert.equal(ops[1].params.expectedTurnId, 't-live');
  queue.push({ id: 'qs-2', input: [image] });
  const cleanup = await steer({ queuedSubmissionId: 'qs-2' });
  assert.equal(cleanup.result?.mode, 'steered');
  assert.equal(cleanup.result.cleanupPending, true);
  assert.equal((await steer({ queuedSubmissionId: 'qs-2' })).ok, false);
  assert.equal(mock.rpcCalls.filter((c) => c.method === 'turn/steer').length, 3);
});

test('Codex queue attachments survive edits, failed merges, image-only sends and incomplete cleanup', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-queue-media-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  seedCodexHomeSqlite(codexHome);
  const file = '[已上传附件]\n- a.log: C:\\work\\a.log';
  const image = { type: 'localImage', path: 'a.png' };
  const queue = [
    { id: 'q1', preview: 'truncated', input: [{ type: 'text', text: '原文\n\n' + file }, image] },
    { id: 'q2', input: [{ type: 'localImage', path: 'b.png' }] },
  ];
  const originalIds = ['q1', 'q2'];
  let rejected = true;
  const mock = await createMockCdpServer({
    onRpc: ({ method, params }) => {
      if (method === 'thread/read') return { result: { thread: { id: params.threadId, cwd: tmpDir, status: { type: 'idle' } } } };
      if (method === 'thread/queue/list') return { result: { data: queue } };
      if (method === 'thread/queue/update') queue.find((q) => q.id === params.queuedSubmissionId).input = params.input;
      if (method === 'turn/start') return rejected ? { error: { code: -32000, message: 'disconnected' } }
        : { result: { turn: { id: 't-ok', status: 'inProgress' } } };
      if (method === 'thread/queue/delete') {
        if (params.queuedSubmissionId === 'q2') return { error: { code: -32000, message: 'cannot delete' } };
        queue.splice(0, 1);
      }
      return { result: {} };
    },
  });
  t.after(async () => { await mock.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });
  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'r'), codexHome, config: { cdpPort: mock.port, autoReconnect: false } });
  t.after(() => adapter.close());
  await adapter.ensureStarted();
  await pollUntil(() => adapter.getStatus().lastProbeAtMs > 0);
  const handler = createCodexRpcHandler({ codexAdapter: adapter });
  t.after(() => handler.close());
  const update = (extra) => handler.handle('codex.thread.queue.update',
    { threadId: 'th-1', queuedSubmissionId: 'q1', text: '改后', ...extra }, { device: { role: 'steer', deviceId: 'dev-1' } });
  assert.equal((await update({})).ok, true);
  assert.equal(queue[0].input[0].text, '改后\n\n' + file);
  assert.equal(queue[0].input[1].path, 'a.png');
  assert.equal((await update({ imageEdit: { count: 1, remove: [1], add: [] } })).ok, false);
  const add = [{ name: 'new.png', mimeType: 'image/png', dataBase64: 'AQID' }];
  assert.equal((await update({ imageEdit: { count: 1, remove: [0], add } })).ok, true);
  const uploaded = queue[0].input[1].path;
  assert.match(uploaded, /new\.png$/);
  assert.deepEqual([...fs.readFileSync(uploaded)], [1, 2, 3]);
  const merge = (ids) => adapter.queueMergeSend({ threadId: 'th-1', queuedSubmissionIds: ids, textOverrides: { q1: '说明' } });
  await assert.rejects(merge(['q1', 'missing']));
  await assert.rejects(merge(originalIds));
  assert.deepEqual(queue.map((q) => q.id), originalIds);
  assert.equal(mock.rpcCalls.some((c) => c.method === 'thread/queue/delete'), false);
  rejected = false;
  const res = await merge(['q2', 'q1']);
  assert.equal(res.cleanupPending, true);
  assert.equal(res.text, '【任务 1】\n说明\n\n' + file + '\n关联图片：图片1\n\n【任务 2】\n关联图片：图片2');
  const sent = mock.rpcCalls.filter((c) => c.method === 'turn/start').at(-1).params.input;
  assert.deepEqual(Array.from(sent.slice(1), (p) => p.path), [uploaded, 'b.png']);
  assert.deepEqual(queue.map((q) => q.id), ['q2']);
  await assert.rejects(adapter.queueStart({ threadId: 'th-1', queuedSubmissionId: 'q2' }));
});

test('Codex queueMergeSend groups selected items, preserves media & unselected items, and recovers auto-start after transient error', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-qmerge-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  seedCodexHomeSqlite(codexHome);

  const queueItems = [
    { id: 'qs-1', input: [{ type: 'text', text: '第一件事' }, { type: 'localImage', path: 'a.png' }] },
    { id: 'qs-2', input: [{ type: 'text', text: '第二件事（保留）' }] },
    { id: 'qs-3', input: [{ type: 'text', text: '第三件事' }] },
  ];
  let idleOnServer = false;
  let failStartOnce = true;
  const mockCdp = await createMockCdpServer({
    onRpc: (req) => {
      if (req.method === 'thread/read') return { result: { thread: { id: req.params.threadId, cwd: tmpDir, status: { type: idleOnServer ? 'idle' : 'active' } } } };
      if (req.method === 'thread/queue/list') return { result: { data: [...queueItems] } };
      if (req.method === 'thread/queue/delete') {
        const idx = queueItems.findIndex((q) => q.id === req.params.queuedSubmissionId);
        if (idx >= 0) queueItems.splice(idx, 1);
        return { result: { deleted: true } };
      }
      if (req.method === 'thread/queue/start') {
        if (failStartOnce) { failStartOnce = false; return { error: { code: -32000, message: 'transient_retry' } }; }
        const idx = queueItems.findIndex((q) => q.id === req.params.queuedSubmissionId);
        if (idx >= 0) queueItems.splice(idx, 1);
        return { result: { started: true } };
      }
      if (req.method === 'turn/steer') return { result: { turnId: req.params.expectedTurnId } };
      if (req.method === 'turn/start') return { result: { turn: { id: 't-merged', status: 'inProgress' } } };
      return { result: {} };
    },
  });
  t.after(async () => { await mockCdp.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

  const adapter = createCodexAdapter({
    remoteDir: path.join(tmpDir, 'r'),
    codexHome,
    config: { cdpPort: mockCdp.port, autoStartQueueDelayMs: 35, autoReconnect: false },
  });
  t.after(async () => adapter.close());
  await adapter.ensureStarted();
  await pollUntil(() => adapter.getStatus().lastProbeAtMs > 0);

  // 1. Busy merge-send steers with merged text + localImage and leaves qs-2 queued
  mockCdp.pushNotification('turn/started', { threadId: 'th-1', turn: { id: 't-busy', status: 'inProgress' } });
  await pollUntil(() => adapter.watchThread('th-1').then((w) => w.activeTurnId === 't-busy').catch(() => false));
  const mergeRes = await adapter.queueMergeSend({
    threadId: 'th-1',
    queuedSubmissionIds: ['qs-1', 'qs-3'],
    textOverrides: { 'qs-3': '第三件事（修改）' },
  });
  assert.equal(mergeRes.ok, true);
  assert.equal(mergeRes.mode, 'steered');
  assert.equal(mergeRes.mergedCount, 2);
  assert.equal(mergeRes.text, '【任务 1】\n第一件事\n关联图片：图片1\n\n【任务 2】\n第三件事（修改）');
  assert.deepEqual(mergeRes.items.map((x) => x.id), ['qs-2']);
  const steerCall = mockCdp.rpcCalls.find((c) => c.method === 'turn/steer');
  assert.deepEqual(JSON.parse(JSON.stringify(steerCall?.params?.input)), [
    { type: 'text', text: '【任务 1】\n第一件事\n关联图片：图片1\n\n【任务 2】\n第三件事（修改）' },
    { type: 'localImage', path: 'a.png' },
  ]);

  // 2. First auto-start fails transiently; subsequent thread/status/changed -> idle retries and succeeds!
  idleOnServer = true;
  mockCdp.pushNotification('turn/completed', { threadId: 'th-1', turn: { id: 't-busy', status: 'completed' } });
  await pollUntil(() => mockCdp.rpcCalls.filter((c) => c.method === 'thread/queue/start').length === 1);
  assert.equal(queueItems.length, 1, 'qs-2 still in queue after transient start error');
  mockCdp.pushNotification('thread/status/changed', { threadId: 'th-1', status: { type: 'idle' } });
  await pollUntil(() => mockCdp.rpcCalls.filter((c) => c.method === 'thread/queue/start').length === 2);
  assert.equal(queueItems.length, 0, 'qs-2 auto-started on retry without being poisoned');
});

test('Downlink option picker, secret requestUserInput redaction, and autoResolution countdown updates', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-inbox-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  seedCodexHomeSqlite(codexHome);
  const audit = createAuditLogger({ auditFile: path.join(tmpDir, 'audit.jsonl') });

  const mockCdp = await createMockCdpServer();
  t.after(async () => { await mockCdp.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'r'), codexHome, audit, config: { cdpPort: mockCdp.port, autoReconnect: false } });
  t.after(async () => adapter.close());
  await adapter.ensureStarted();

  // 1. requestUserInput with isSecret + autoResolutionMs
  mockCdp.pushServerRequest({
    id: 101,
    method: 'item/tool/requestUserInput',
    params: {
      threadId: 'th-1', turnId: 't-1', itemId: 'call-secret', autoResolutionMs: 15000,
      questions: [{ id: 'api_key', header: 'API Key', question: 'Enter token', isSecret: true }],
    },
  });
  await pollUntil(() => adapter.listInbox().items.length === 1);
  const qItem = adapter.listInbox().items[0];
  assert.equal(qItem.isBlocking, true);
  assert.equal(adapter.listInbox().counts.blocking, 1);
  assert.equal(qItem.questions[0].isSecret, true);
  assert.ok(qItem.autoResolveAtMs > Date.now());

  const ansSecret = await adapter.respondInbox({ requestId: '101', threadId: 'th-1', itemId: 'call-secret', answers: { api_key: { answers: ['super-secret-value'] } } });
  assert.equal(ansSecret.ok, true);
  assert.ok(mockCdp.mainVm.viewMessages.some((m) => m.type === 'mcp-response' && m.response?.id === 101 && m.response?.result?.answers?.api_key?.answers?.[0] === 'super-secret-value'));
  assert.equal(fs.readFileSync(path.join(tmpDir, 'audit.jsonl'), 'utf8').includes('super-secret-value'), false);

  // 2. requestOptionPicker (without itemId -> synthetic picker-<id>) + autoResolution-changed + serverRequest/resolved
  mockCdp.pushServerRequest({
    id: 'req-pick-1',
    method: 'item/tool/requestOptionPicker',
    params: {
      threadId: 'th-1', turnId: 't-1', question: 'Pick mode',
      options: [{ id: 'optA', label: 'Fast' }, { id: 'optB', label: 'Safe' }],
      allowMultiple: false,
    },
  });
  await pollUntil(() => adapter.listInbox().items.some((i) => i.requestId === 'req-pick-1'));
  const pickItem = adapter.listInbox().items.find((i) => i.requestId === 'req-pick-1');
  assert.equal(pickItem.itemId, 'picker-req-pick-1');
  assert.equal(pickItem.kind, 'question');
  assert.equal(pickItem.method, 'item/tool/requestOptionPicker');

  mockCdp.pushAutoResolution({
    change: { kind: 'updated', conversationId: 'th-1', requestId: 'req-pick-1', timeoutMs: 25000, resolutionState: { status: 'countdown', deadlineMs: Date.now() + 25000 } },
  });
  await pollUntil(() => adapter.listInbox().items.find((i) => i.requestId === 'req-pick-1')?.autoResolutionMs === 25000);

  const pickReply = await adapter.respondInbox({ requestId: 'req-pick-1', threadId: 'th-1', itemId: 'picker-req-pick-1', action: 'submit', selectedOptions: ['optB'] });
  assert.equal(pickReply.ok, true);
  assert.ok(mockCdp.mainVm.viewMessages.some((m) => m.type === 'mcp-response' && m.response?.result?.action === 'submit' && m.response?.result?.selectedOptions?.[0] === 'optB'));

  // 3. serverRequest/resolved closes desktop-resolved requests
  mockCdp.pushServerRequest({ id: 202, method: 'item/commandExecution/requestApproval', params: { threadId: 'th-1', turnId: 't-1', itemId: 'cmd-1', command: 'npm test' } });
  await pollUntil(() => adapter.listInbox().items.some((i) => i.requestId === '202' && i.state === 'pending'));
  mockCdp.pushNotification('serverRequest/resolved', { threadId: 'th-1', requestId: 202 });
  await pollUntil(() => adapter.listInbox().counts.total === 0);
  const closed202 = adapter.listInbox().items.find((i) => i.requestId === '202');
  assert.equal(closed202?.state, 'closed');
  assert.equal(closed202?.closeReason, 'server_resolved');
});

test('CDP drop closes inbox, degrades cleanly to read-only SQLite + rollout fallback, blocks writes, and reconnects', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-offline-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  const { statePath } = seedCodexHomeSqlite(codexHome, {
    rolloutExtra: [
      JSON.stringify({ timestamp: 1700000010000, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'From rollout jsonl' }] } }),
      JSON.stringify({ timestamp: 1700000012000, type: 'event_msg', payload: { type: 'item_completed', turn_id: 'r-turn-1', item: { id: 'r-item-1', type: 'agentMessage', text: 'Rollout assistant answer' }, started_at_ms: 1700000011000, completed_at_ms: 1700000012000 } }),
    ],
  });

  // Mock loveapp quota server
  let quotaPort = 0;
  const quotaSrv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (String(req.url || '').includes('/api/codeplan/dashboard')) {
      res.end(JSON.stringify({ accounts: [{ id: 'acct-1', providerCode: 'codex-team', displayName: 'Demo', planName: 'pro', open: true, windows: [{ key: 'FIVE_HOUR', usedPercent: 18 }] }] }));
      return;
    }
    res.end(JSON.stringify({ ok: false }));
  });
  await new Promise((resolve) => quotaSrv.listen(0, '127.0.0.1', resolve));
  quotaPort = quotaSrv.address().port;
  t.after(async () => { quotaSrv.closeAllConnections?.(); await new Promise((r) => quotaSrv.close(r)); });

  const mockCdp = await createMockCdpServer();
  let cdpOnline = true;
  t.after(async () => { await mockCdp.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

  const adapter = createCodexAdapter({
    remoteDir: path.join(tmpDir, 'remote'),
    codexHome,
    cdpDiscoverer: async () => (cdpOnline ? { host: '127.0.0.1', port: mockCdp.port } : null),
    config: { mode: 'cdp', autoReconnect: false, loveappUrl: `http://127.0.0.1:${quotaPort}` },
  });
  t.after(async () => adapter.close());

  await adapter.ensureStarted();
  assert.equal(adapter.getStatus().hostAttached, true);
  mockCdp.pushServerRequest({ id: 303, method: 'item/commandExecution/requestApproval', params: { threadId: 'th-1', turnId: 't-1', itemId: 'cmd-3', command: 'echo hi' } });
  await pollUntil(() => adapter.listInbox().items.some((i) => i.requestId === '303'));

  // Drop desktop CDP
  cdpOnline = false;
  mockCdp.dropConnections();
  await pollUntil(() => adapter.getStatus().hostAttached === false && adapter.listInbox().counts.total === 0);
  const closed303 = adapter.listInbox().items.find((i) => i.requestId === '303');
  assert.equal(closed303?.state, 'closed');
  assert.equal(closed303?.closeReason, 'desktop_offline');
  assert.equal(adapter.getStatus().source, 'disk');
  assert.equal(adapter.getStatus().state, 'offline');

  // Read-only SQLite fallback: projects, threads, paginated turns DESC cursor, rollout JSONL, and loveapp quota!
  const projectsRes = await adapter.listProjects();
  assert.equal(projectsRes.source, 'disk');
  assert.equal(projectsRes.projects[0].name, 'Alpha Repo');

  const threadsRes = await adapter.listThreads();
  assert.equal(threadsRes.source, 'disk');
  assert.equal(threadsRes.threads.length, 2);
  const t1 = threadsRes.threads.find((x) => x.id === 'th-1');
  assert.equal(t1.pinned, true);
  assert.equal(t1.unread, true);
  assert.equal(t1.stepCount, 6);
  assert.equal(t1.turnCount, 3);
  assert.equal(threadsRes.threads.find((x) => x.id === 'th-rollout').projectId, 'proj-1');

  const page1 = await adapter.getThreadSnapshot({ threadId: 'th-1', limit: 2 });
  assert.equal(page1.source, 'disk');
  assert.equal(page1.hasMore, true);
  assert.ok(page1.steps.some((s) => s.text === 'Assistant reply 3'));
  const page2 = await adapter.getThreadSnapshot({ threadId: 'th-1', cursor: page1.nextCursor, limit: 2 });
  assert.equal(page2.hasMore, false);
  assert.ok(page2.steps.some((s) => s.text === 'User turn 1'));

  const rolloutSnap = await adapter.getThreadSnapshot({ threadId: 'th-rollout', limit: 10 });
  assert.ok(rolloutSnap.steps.some((s) => s.text === 'Rollout assistant answer'));

  const overview = await adapter.getOverview({ force: true });
  assert.equal(overview.source, 'disk');
  assert.equal(overview.quota.accounts.length, 1);

  // All write operations cleanly fail with codex_desktop_offline & WAL/SQLite untouched
  await assert.rejects(() => adapter.sendMessage({ threadId: 'th-1', text: 'offline write' }), (e) => e.code === 'codex_desktop_offline');
  await assert.rejects(() => adapter.createThread({ projectId: 'proj-1', text: 'new' }), (e) => e.code === 'codex_desktop_offline');
  await assert.rejects(() => adapter.annotateThread({ threadId: 'th-1', pinned: false }), (e) => e.code === 'codex_desktop_offline');
  assert.equal(fs.existsSync(statePath), true);

  // Reconnect recovers read/write without re-sending aborted writes
  cdpOnline = true;
  const reStatus = await adapter.reconnect();
  assert.equal(reStatus.hostAttached, true);
  assert.equal(reStatus.source, 'cdp');
});

test('annotateThread syncs persisted-atoms without touching global-state.json; fork/delete & RBAC WS handler', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-rbac-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  seedCodexHomeSqlite(codexHome);
  const globalStateFile = path.join(codexHome, '.codex-global-state.json');
  const initialGlobalRaw = fs.readFileSync(globalStateFile, 'utf8');

  const mockCdp = await createMockCdpServer({
    onRpc: (req) => {
      if (req.method === 'threadSection/list') return { result: { data: [{ id: 'pinned', name: 'Pinned' }] } };
      if (req.method === 'thread/fork') return { result: { thread: { id: 'th-fork-1', cwd: tmpDir, projectId: 'proj-1' } } };
      if (req.method === 'thread/read') return { result: { thread: { id: req.params.threadId, cwd: tmpDir }, readState: { revision: 'rev-1', firstUnread: false } } };
      return { result: {} };
    },
  });
  t.after(async () => { await mockCdp.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'r'), codexHome, config: { cdpPort: mockCdp.port, autoReconnect: false } });
  t.after(async () => adapter.close());
  await adapter.ensureStarted();

  // Annotate uses persisted-atom-update, never mutating ~/.codex/.codex-global-state.json directly
  await adapter.annotateThread({ threadId: 'th-1', pinned: false, projectId: 'proj-2', unread: true });
  assert.equal(fs.readFileSync(globalStateFile, 'utf8'), initialGlobalRaw);
  assert.ok(mockCdp.mainVm.viewMessages.some((m) => m.type === 'persisted-atom-update' && m.key === 'pinned-thread-ids'));
  assert.ok(mockCdp.mainVm.viewMessages.some((m) => m.type === 'persisted-atom-update' && m.key === 'thread-project-assignments'));

  const forked = await adapter.forkThread({ threadId: 'th-1' });
  assert.equal(forked.thread.id, 'th-fork-1');
  await adapter.deleteThread({ threadId: 'th-fork-1' });
  assert.ok(mockCdp.rpcCalls.some((c) => c.method === 'thread/delete' && c.params.threadId === 'th-fork-1'));

  // Test codex-rpc-handler RBAC, codex.reconnect, forceIgnoreDesktopDraft & draft detail propagation
  const handler = createCodexRpcHandler({ codexAdapter: adapter });
  t.after(() => handler.close());
  assert.equal(isCodexMethod('codex.reconnect'), true);

  mockCdp.mainVm.state.visibleResponseThreadId = 'th-1';
  mockCdp.mainVm.state.draftText = 'desktop draft preview';
  const obsSend = await handler.handle('codex.thread.send', { threadId: 'th-1', text: 'hi' }, { device: { deviceId: 'd1', role: 'observe' } });
  assert.equal(obsSend.error, 'forbidden_role_observe');
  const steerReconn = await handler.handle('codex.reconnect', {}, { device: { deviceId: 'd2', role: 'steer' } });
  assert.equal(steerReconn.error, 'forbidden_role_admin');
  const draftErr = await handler.handle('codex.thread.send', { threadId: 'th-1', text: 'hi' }, { device: { deviceId: 'd2', role: 'steer' } });
  assert.equal(draftErr.ok, false);
  assert.match(draftErr.error, /^desktop_has_unsent_draft/);
  assert.equal(draftErr.detail, 'desktop draft preview');

  const forcedRpc = await handler.handle('codex.thread.send', { threadId: 'th-1', text: 'hi', forceIgnoreDesktopDraft: true }, { device: { deviceId: 'd2', role: 'steer' } });
  assert.equal(forcedRpc.ok, true);
  const adminReconn = await handler.handle('codex.reconnect', {}, { device: { deviceId: 'd3', role: 'admin' } });
  assert.equal(adminReconn.ok, true);
  assert.equal(adminReconn.result.hostAttached, true);

  // Verify codex-process.mjs is gone & createGatewayServer /api/health reports CDP codex status
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'remote', 'gateway', 'codex-process.mjs')), false);
  const gwRawDir = path.join(tmpDir, 'gw');
  fs.mkdirSync(gwRawDir, { recursive: true });
  const gwDir = fs.realpathSync.native(gwRawDir);
  const gw = await createGatewayServer({
    remoteDir: gwDir,
    config: { transport: 'loopback', host: '127.0.0.1', port: 0, codex: { enabled: true, mode: 'cdp', autoStart: false } },
    codexAdapter: adapter,
  });
  t.after(async () => gw.close());
  const healthRes = await fetch(`http://127.0.0.1:${gw.port}/api/health`).then((r) => r.json());
  assert.equal(healthRes.ok, true);
  assert.equal(healthRes.codex.mode, 'cdp');
  assert.equal(healthRes.codex.hostAttached, true);
  assert.equal(healthRes.codex.source, 'cdp');
});

test('SQLite disk fallback matches Windows verbatim \\\\?\\ cwd paths against project_roots', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-win-prefix-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  fs.mkdirSync(codexHome, { recursive: true });
  const stateDb = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
  try {
    stateDb.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, metadata TEXT, position INTEGER, created_at_ms INTEGER, updated_at_ms INTEGER);
      CREATE TABLE project_roots (project_id TEXT, position INTEGER, path TEXT);
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER,
        created_at_ms INTEGER, updated_at_ms INTEGER, recency_at INTEGER, recency_at_ms INTEGER,
        cwd TEXT, title TEXT, name TEXT, preview TEXT, first_user_message TEXT, archived INTEGER,
        is_pinned INTEGER, project_id TEXT, model TEXT, reasoning_effort TEXT,
        model_provider TEXT, thread_source TEXT, source TEXT, originator TEXT, git_branch TEXT, tokens_used INTEGER
      );
      CREATE TABLE thread_read_receipts (thread_id TEXT PRIMARY KEY, first_unread_turn TEXT, revision TEXT);
    `);
    stateDb.prepare('INSERT INTO projects (id, name, metadata, position, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?)').run('proj-win', 'gemini', '{}', 0, 1700000000000, 1700000010000);
    stateDb.prepare('INSERT INTO project_roots (project_id, position, path) VALUES (?, ?, ?)').run('proj-win', 0, 'C:\\soft\\gemini');
    stateDb.prepare(`
      INSERT INTO threads (id, rollout_path, created_at, updated_at, created_at_ms, updated_at_ms, recency_at, recency_at_ms, cwd, title, name, preview, first_user_message, archived, is_pinned, project_id, model, reasoning_effort, model_provider, thread_source, source, originator, git_branch, tokens_used)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('th-win-1', '', 1700000000, 1700000020, 1700000000000, 1700000020000, 1700000020, 1700000020000, '\\\\?\\C:\\soft\\gemini', 'Win Verbatim CWD', null, 'Win Verbatim CWD', 'Win Verbatim CWD', 0, 0, null, 'gpt-5.3-codex', 'high', 'openai', 'desktop', 'desktop', 'Codex Desktop', 'main', 10);
  } finally {
    stateDb.close();
  }

  assert.equal(stripWinExtendedPrefix('\\\\?\\C:\\soft\\gemini'), 'C:\\soft\\gemini');
  assert.equal(stripWinExtendedPrefix('\\\\?\\UNC\\server\\share\\repo'), '\\\\server\\share\\repo');
  assert.equal(normalizePathKey('\\\\?\\C:\\soft\\gemini'), normalizePathKey('C:\\soft\\gemini'));

  const df = createCodexDiskFallback({ codexHome });
  const listRes = df.listThreads();
  assert.equal(listRes.threads.length, 1);
  assert.equal(listRes.threads[0].projectId, 'proj-win');
  assert.equal(listRes.threads[0].projectName, 'gemini');
  assert.equal(listRes.threads[0].cwd, 'C:\\soft\\gemini');

  const snap = df.getThreadSnapshot({ threadId: 'th-win-1', limit: 5 });
  assert.equal(snap.thread.projectId, 'proj-win');
  assert.equal(snap.thread.cwd, 'C:\\soft\\gemini');
});

test('createThread skips redundant desktop probes, non-blocks openThreadInDesktop, and marks turnActive=true RUNNING immediately', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-create-fast-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  const projRoot = path.join(tmpDir, 'proj-fast');
  fs.mkdirSync(projRoot, { recursive: true });
  seedCodexHomeSqlite(codexHome);

  let returnEmptyTurn = false;
  const mockCdp = await createMockCdpServer({
    onRpc: (req) => {
      if (req.method === 'project/list') return { result: { data: [] } };
      if (req.method === 'model/list') return { result: { data: [] } };
      if (req.method === 'collaborationMode/list') return { result: { data: [] } };
      if (req.method === 'account/read') return { result: { account: null } };
      if (req.method === 'thread/start') {
        const id = returnEmptyTurn ? 'th-fast-pending' : 'th-fast-1';
        return { result: { thread: { id, cwd: req.params.cwd || projRoot, projectId: req.params.projectId || '', status: { type: 'idle' } } } };
      }
      if (req.method === 'turn/start') {
        return returnEmptyTurn ? { result: {} } : { result: { turn: { id: 'turn-fast-1', status: 'inProgress' } } };
      }
      return { result: {} };
    },
  });
  t.after(async () => { await mockCdp.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

  const adapter = createCodexAdapter({
    remoteDir: path.join(tmpDir, 'r'),
    codexHome,
    config: { cdpPort: mockCdp.port, autoReconnect: false },
  });
  t.after(async () => adapter.close());

  const deltas = [];
  adapter.onDelta((d) => deltas.push(d));
  await adapter.ensureStarted();
  await pollUntil(() => adapter.getStatus().lastProbeAtMs > 0);

  // Instrument tap inside VM: make openThreadInDesktop stall for 1800ms and count inspectDesktopUi calls
  vm.runInContext(`(() => {
    window.__testInspectCalls = 0;
    const origInspect = window.__agyCodexTap.inspectDesktopUi;
    window.__agyCodexTap.inspectDesktopUi = function () { window.__testInspectCalls += 1; return origInspect.apply(this, arguments); };
    window.__agyCodexTap.openThreadInDesktop = function () { return new Promise((r) => setTimeout(() => r({ ok: true }), 1800)); };
  })()`, mockCdp.mainVm.ctx);

  const rpcCountBefore = mockCdp.rpcCalls.length;
  const t0 = Date.now();
  const res = await adapter.createThread({ projectId: 'proj-unlisted', cwd: projRoot, text: 'Fast launch!' });
  const elapsedMs = Date.now() - t0;

  assert.ok(elapsedMs < 900, `createThread should not block on 1800ms openThreadInDesktop (took ${elapsedMs}ms)`);
  assert.equal(res.ok, true);
  assert.equal(res.thread.status, 'RUNNING');
  assert.equal(res.thread.isRunning, true);
  assert.equal(res.thread.turnActive, true);
  assert.equal(res.thread.activeTurnId, 'turn-fast-1');

  const newRpcs = mockCdp.rpcCalls.slice(rpcCountBefore).map((c) => c.method);
  assert.deepEqual(newRpcs, ['thread/start', 'turn/start'], 'must skip project/list when cwd provided and skip thread/read + thread/resume');
  assert.equal(vm.runInContext('window.__testInspectCalls', mockCdp.mainVm.ctx), 0, 'must skip inspectDesktopUi on createThread with initial prompt');

  const sumDelta = deltas.find((d) => d.kind === 'codex_summaries' && d.data?.changed?.some((c) => c.id === 'th-fast-1'));
  assert.ok(sumDelta);
  assert.equal(sumDelta.data.changed[0].turnActive, true);
  assert.equal(sumDelta.data.changed[0].status, 'RUNNING');

  // Verify fallback activeTurnId='pending' when turn/start returns no turn object
  returnEmptyTurn = true;
  const resPending = await adapter.createThread({ cwd: projRoot, text: 'Pending turn id' });
  assert.equal(resPending.thread.activeTurnId, 'pending');
  assert.equal(resPending.thread.status, 'RUNNING');
  assert.equal(resPending.thread.turnActive, true);
});

test('Live Codex terminals ignore transient commands and stale replies across reconnects', async () => {
  const thread = { id: 'one', isRunning: true };
  const threads = new Map([[thread.id, thread]]);
  let time = 0, loaded = true, missing = false, reply, reads = 0;
  const client = {
    async rpc(method, params) {
      reads++;
      if (missing) throw Object.assign(new Error('unsupported'), { rpcCode: -32601 });
      if (method === 'thread/loaded/list') return { data: loaded ? ['one'] : [] };
      if (reply) return reply;
      if (params.cursor) return { data: [{ itemId: 'dup', command: 'npm run dev -- private' }] };
      return { data: [{ itemId: 'dup', command: 'npm run dev -- private' }], nextCursor: 'next' };
    },
  };
  const bg = createBackgroundTasks({ client, threads, isOnline: () => true, emit: () => {}, now: () => time });
  await Promise.all([bg.refresh(), bg.refresh(true)]);
  assert.equal(reads, 3);
  assert.equal(thread.backgroundTasks, undefined);
  time += 20000;
  await bg.refresh();
  assert.deepEqual(thread.backgroundTasks, [{ id: 'dup', title: 'npm run dev' }]);
  loaded = false;
  await bg.refresh(true);
  assert.equal(thread.backgroundRunning, false);
  loaded = true;
  thread.isRunning = false;
  let resolve;
  reply = new Promise((r) => { resolve = r; });
  const pending = bg.refresh(true);
  await new Promise((r) => setImmediate(r));
  bg.reset();
  resolve({ data: [{ itemId: 'stale', command: 'python secret.py' }] });
  await pending;
  assert.equal(thread.backgroundRunning, false);
  missing = true;
  await bg.refresh(true);
  const attempts = reads;
  await bg.refresh(true);
  assert.equal(reads, attempts);
  assert.equal(terminalTitle('# task: 神魔中控监听\npython -X utf8 tools/agent/watch.py --loop'), '神魔中控监听');
  assert.equal(terminalTitle('python -X utf8 tools/agent/dispatch.py start --task T-0334 --foreground'), 'dispatch.py T-0334');
  assert.equal(terminalTitle('TOKEN=secret npm run dev'), '后台终端');
});

test('Codex background terminals are scoped to loaded conversations, stripped of arguments and cleared on exit', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-terminals-'));
  const queries = [];
  let terminals = [{ itemId: 'exec-1', command: 'python -X utf8 tools/agent/watch.py --loop --password secret', cwd: 'C:/private', osPid: 8123 }];
  const mockCdp = await createMockCdpServer({
    onRpc(req) {
      if (req.method === 'thread/list') return { result: { data: [{ id: 'th-test', cwd: tmpDir, status: { type: 'idle' } }] } };
      if (req.method === 'thread/loaded/list') return { result: { data: ['th-test', 'not-on-phone'] } };
      if (req.method === 'thread/backgroundTerminals/list') {
        queries.push(req.params.threadId);
        return { result: { data: terminals } };
      }
      if (req.method === 'thread/read') return { result: { thread: { id: 'th-test', cwd: tmpDir, status: { type: 'idle' } } } };
      return { result: { data: [] } };
    },
  });
  const adapter = createCodexAdapter({
    remoteDir: path.join(tmpDir, 'remote'), codexHome: path.join(tmpDir, 'codex'),
    config: { cdpPort: mockCdp.port, autoReconnect: false },
  });
  t.after(async () => {
    await adapter.close();
    await mockCdp.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  const changes = [];
  adapter.onDelta(({ kind, data }) => {
    if (kind === 'codex_summaries') changes.push(...data.changed.filter((x) => x.backgroundTasks));
  });
  await adapter.ensureStarted();
  await adapter.listThreads();
  await adapter.refreshBackgroundTasks();
  const tasks = [{ id: 'exec-1', title: 'watch.py --loop' }];
  assert.deepEqual(changes, [{ id: 'th-test', backgroundRunning: true, backgroundTasks: tasks }]);
  assert.deepEqual(queries, ['th-test']);
  assert.deepEqual((await adapter.listThreads()).threads[0].backgroundTasks, tasks);
  assert.deepEqual((await adapter.watchThread('th-test')).thread.backgroundTasks, tasks);
  await adapter.refreshBackgroundTasks(true);
  assert.equal(changes.length, 1);
  terminals = [];
  await adapter.refreshBackgroundTasks(true);
  assert.deepEqual(changes[1], { id: 'th-test', backgroundRunning: false, backgroundTasks: [] });
  assert.equal((await adapter.listThreads()).threads[0].isRunning, false);
});

test('Running green dot survives stale listThreads, turn/completed marks unread, and state_5.sqlite receipts merge with localReadCleared', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-green-unread-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  seedCodexHomeSqlite(codexHome);

  // Add th-sqlite-unread (unread in SQLite) and th-read (already read) to state_5.sqlite
  const db = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
  try {
    db.prepare('INSERT INTO thread_read_receipts (thread_id, first_unread_turn, revision) VALUES (?, ?, ?)').run('th-sqlite-unread', 'turn-8', 'rev-8');
    db.prepare('INSERT INTO thread_read_receipts (thread_id, first_unread_turn, revision) VALUES (?, ?, ?)').run('th-read', '', 'rev-2');
  } finally {
    db.close();
  }

  let sqliteUnreadUpdatedMs = 1700000010000;
  const mockCdp = await createMockCdpServer({
    onRpc: (req) => {
      if (req.method === 'project/list') return { result: { data: [] } };
      if (req.method === 'thread/list') {
        return {
          result: {
            data: [
              { id: 'th-run', title: 'Running Thread', cwd: tmpDir, status: { type: 'notLoaded' }, updatedAtMs: 1700000020000 },
              { id: 'th-sqlite-unread', title: 'SQLite Unread', cwd: tmpDir, status: { type: 'idle' }, updatedAtMs: sqliteUnreadUpdatedMs },
              { id: 'th-read', title: 'Read Thread', cwd: tmpDir, status: { type: 'idle' }, updatedAtMs: 1700000005000 },
            ],
            nextCursor: null,
            readStates: {
              'th-run': { firstUnread: false },
              'th-sqlite-unread': { firstUnread: false },
              'th-read': { firstUnread: false },
            },
          },
        };
      }
      if (req.method === 'thread/read') {
        return { result: { thread: { id: req.params.threadId, cwd: tmpDir, status: { type: 'idle' } }, readState: { firstUnread: false, revision: 'rev-1' } } };
      }
      if (req.method === 'thread/readState/update') return { result: { ok: true } };
      return { result: {} };
    },
  });
  t.after(async () => { await mockCdp.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

  const df = createCodexDiskFallback({ codexHome });
  const diskUnread = df.readUnreadThreadIds();
  assert.equal(diskUnread.has('th-1'), true);
  assert.equal(diskUnread.has('th-sqlite-unread'), true);
  assert.equal(diskUnread.has('th-read'), false);
  assert.equal(createCodexDiskFallback({ codexHome: path.join(tmpDir, 'missing') }).readUnreadThreadIds().size, 0);

  const adapter = createCodexAdapter({
    remoteDir: path.join(tmpDir, 'remote'),
    codexHome,
    config: { cdpPort: mockCdp.port, autoReconnect: false },
  });
  t.after(async () => adapter.close());
  const deltas = [];
  adapter.onDelta((d) => deltas.push(d));
  await adapter.ensureStarted();
  await pollUntil(() => adapter.getStatus().lastProbeAtMs > 0);

  // Seed cache via initial listThreads
  const list0 = await adapter.listThreads();
  assert.equal(list0.threads.find((x) => x.id === 'th-sqlite-unread').unread, true, 'must merge SQLite thread_read_receipts unread');
  assert.equal(list0.threads.find((x) => x.id === 'th-read').unread, false);

  // 1. turn/started updates cache & emits codex_summaries RUNNING; stale thread/list cannot clear green dot
  mockCdp.pushNotification('turn/started', { threadId: 'th-run', turn: { id: 'turn-live-9', status: 'inProgress' } });
  await pollUntil(() => deltas.some((d) => d.kind === 'codex_summaries' && d.data?.changed?.some((c) => c.id === 'th-run' && c.turnActive === true)));

  const listWhileRunning = await adapter.listThreads();
  const runningT = listWhileRunning.threads.find((x) => x.id === 'th-run');
  assert.equal(runningT.status, 'RUNNING');
  assert.equal(runningT.isRunning, true);
  assert.equal(runningT.turnActive, true);
  assert.equal(runningT.activeTurnId, 'turn-live-9');

  // 2. annotateThread({ unread: true }) keeps localUnread even when thread/readState/update succeeds
  await adapter.annotateThread({ threadId: 'th-read', unread: true });
  const listAfterMarkUnread = await adapter.listThreads();
  assert.equal(listAfterMarkUnread.threads.find((x) => x.id === 'th-read').unread, true);

  // 3. annotateThread({ unread: false }) suppresses stale SQLite receipt while updatedAtMs <= clearedAt, then invalidates on newer update
  await adapter.annotateThread({ threadId: 'th-sqlite-unread', unread: false });
  const listAfterClear = await adapter.listThreads();
  assert.equal(listAfterClear.threads.find((x) => x.id === 'th-sqlite-unread').unread, false);

  sqliteUnreadUpdatedMs = Date.now() + 60_000;
  const listAfterNewMsg = await adapter.listThreads();
  assert.equal(listAfterNewMsg.threads.find((x) => x.id === 'th-sqlite-unread').unread, true, 'newer updatedAtMs must invalidate localReadCleared');

  // 4. turn/completed clears activeTurn, sets IDLE + unread:true, and broadcasts codex_summaries with justCompleted:true
  mockCdp.pushNotification('turn/completed', { threadId: 'th-run', turn: { id: 'turn-live-9', status: 'completed' } });
  const doneDelta = await pollUntil(() => deltas.find((d) => d.kind === 'codex_summaries' && d.data?.changed?.some((c) => c.id === 'th-run' && c.justCompleted === true)));
  const doneEntry = doneDelta.data.changed.find((c) => c.id === 'th-run');
  assert.equal(doneEntry.status, 'IDLE');
  assert.equal(doneEntry.isRunning, false);
  assert.equal(doneEntry.turnActive, false);
  assert.equal(doneEntry.unread, true);
  assert.equal(doneEntry.justCompleted, true);

  const listAfterDone = await adapter.listThreads();
  const finishedT = listAfterDone.threads.find((x) => x.id === 'th-run');
  assert.equal(finishedT.isRunning, false);
  assert.equal(finishedT.turnActive, false);
  assert.equal(finishedT.unread, true);

  // 5. Starting a new turn clears stale unread on backend & emits readStateCleared:true; listThreads reports unread:false while running
  const deltasBeforeRestart = deltas.length;
  mockCdp.pushNotification('turn/started', { threadId: 'th-run', turn: { id: 'turn-live-10', status: 'inProgress' } });
  const startDelta = await pollUntil(() =>
    deltas.slice(deltasBeforeRestart).find((d) => d.kind === 'codex_summaries' && d.data?.changed?.some((c) => c.id === 'th-run' && c.turnActive === true))
  );
  const startEntry = startDelta.data.changed.find((c) => c.id === 'th-run');
  assert.equal(startEntry.unread, false, 'turn/started must clear stale unread');
  assert.equal(startEntry.readStateCleared, true, 'turn/started must emit readStateCleared:true');
  const listWhileRunning2 = await adapter.listThreads();
  assert.equal(listWhileRunning2.threads.find((x) => x.id === 'th-run').unread, false, 'running thread must never report unread:true');

  // Complete turn-live-10, then desktop readState/changed(firstUnread:null) must emit readStateCleared:true
  mockCdp.pushNotification('turn/completed', { threadId: 'th-run', turn: { id: 'turn-live-10', status: 'completed' } });
  await pollUntil(() => deltas.some((d) => d.kind === 'codex_turn' && d.data?.turn?.id === 'turn-live-10' && d.data?.phase === 'completed'));
  const deltasBeforeRead = deltas.length;
  mockCdp.pushNotification('thread/readState/changed', { threadId: 'th-run', readState: { firstUnread: null, revision: 'rev-11' } });
  const readDelta = await pollUntil(() =>
    deltas.slice(deltasBeforeRead).find((d) => d.kind === 'codex_summaries' && d.data?.changed?.some((c) => c.id === 'th-run' && c.unread === false))
  );
  assert.equal(readDelta.data.changed.find((c) => c.id === 'th-run').readStateCleared, true, 'desktop readState clear must emit readStateCleared:true');
});

test('normalizeTurnItemsToSteps extracts standard images[] for userMessage, imageGeneration, and imageView', () => {
  const bigB64 = 'A'.repeat(460 * 1024);
  const steps = normalizeTurnItemsToSteps([{
    id: 'turn-img-1', status: 'completed', startedAt: 1700000001000,
    items: [
      { id: 'u-img', type: 'userMessage', content: [{ type: 'text', text: 'Inspect these images' }, { type: 'localImage', path: '\\\\?\\C:\\tmp\\clip.png' }, { type: 'image', url: 'https://example.invalid/ref.webp', name: 'ref.webp' }] },
      { id: 'g-saved', type: 'imageGeneration', status: 'completed', revisedPrompt: 'A crisp blueprint', savedPath: '\\\\?\\C:\\Users\\demo\\.codex\\generated_images\\gen-1.png', result: bigB64 },
      { id: 'g-inline-small', type: 'imageGeneration', status: 'completed', generationId: 'gen-small', revisedPrompt: 'Small preview', result: 'iVBORw0KGgo=' },
      { id: 'g-inline-big', type: 'imageGeneration', status: 'completed', generationId: 'gen-big', revisedPrompt: 'Large output', result: bigB64 },
      { id: 'v-img', type: 'imageView', path: '\\\\?\\C:\\repo\\assets\\arch.jpg' },
    ],
  }], 'th-img');
  assert.equal(steps.length, 5);
  assert.equal(steps[0].text, 'Inspect these images');
  assert.equal(steps[0].images.length, 2);
  assert.deepEqual(steps[0].images[0], { type: 'localImage', kind: 'localImage', path: 'C:\\tmp\\clip.png', url: '', name: 'clip.png' });
  assert.equal(steps[0].images[1].kind, 'image');
  assert.equal(steps[0].images[1].url, 'https://example.invalid/ref.webp');
  assert.equal(steps[0].images[1].name, 'ref.webp');
  assert.equal(steps[1].savedPath, 'C:\\Users\\demo\\.codex\\generated_images\\gen-1.png');
  assert.equal(steps[1].revisedPrompt, 'A crisp blueprint');
  assert.equal(steps[1].hasInlineData, false);
  assert.equal(steps[1].dataUrl, undefined);
  assert.deepEqual(steps[1].images, [{ path: 'C:\\Users\\demo\\.codex\\generated_images\\gen-1.png', url: '', name: 'gen-1.png', kind: 'imageGeneration', revisedPrompt: 'A crisp blueprint' }]);
  assert.equal(steps[2].hasInlineData, true);
  assert.equal(steps[2].dataUrl, 'data:image/png;base64,iVBORw0KGgo=');
  assert.equal(steps[2].revisedPrompt, 'Small preview');
  assert.equal(steps[2].images[0].dataUrl, 'data:image/png;base64,iVBORw0KGgo=');
  assert.equal(steps[2].images[0].kind, 'imageGeneration');
  assert.equal(steps[3].hasInlineData, true);
  assert.equal(steps[3].dataUrl, undefined, 'oversized base64 (>=450KB) must not inline dataUrl');
  assert.equal(steps[3].images[0].hasInlineData, true);
  assert.equal(steps[3].images[0].url, '');
  assert.deepEqual(steps[4].images, [{ path: 'C:\\repo\\assets\\arch.jpg', url: '', name: 'arch.jpg', kind: 'imageView' }]);
});

test('Codex subagents stay silent across starts, ID-only turns, disk fallback and watcher replay', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-alerts-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { statePath } = seedCodexHomeSqlite(tmp);
  const db = new DatabaseSync(statePath);
  try {
    const add = db.prepare('INSERT INTO threads (id,thread_source,source,archived) VALUES (?,?,?,0)');
    add.run('existing-child', 'subagent', 'desktop');
    add.run('json-child', null, JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: 'parent' } } }));
    add.run('parent', 'agent_created_thread', 'vscode');
  } finally { db.close(); }

  const mock = await createMockCdpServer();
  t.after(() => mock.close());
  const adapter = createCodexAdapter({ remoteDir: tmp, codexHome: tmp, config: { cdpPort: mock.port, autoReconnect: false } });
  t.after(() => adapter.close());
  const diskIds = adapter._diskFallback.listThreads().threads.map((row) => row.id);
  assert.ok(diskIds.includes('parent'));
  assert.ok(!diskIds.includes('existing-child') && !diskIds.includes('json-child'));
  const alerts = [];
  adapter.onDelta(({ kind, data }) => {
    if (kind === 'codex_turn') alerts.push([data.threadId, data.phase]);
    if (kind === 'codex_summaries') for (const row of data.changed) alerts.push([row.id, 'summary']);
  });
  await adapter.ensureStarted();
  for (const thread of [
    { id: 'live-child', threadSource: 'subagent' },
    { id: 'object-child', source: { subAgent: { thread_spawn: {} } } },
    { id: 'ephemeral', ephemeral: true },
    { id: 'suggestion', threadSource: 'ambient_suggestions' },
  ]) mock.pushNotification('thread/started', { thread });
  const hidden = ['existing-child', 'json-child', 'live-child', 'object-child', 'ephemeral', 'suggestion'];
  for (const threadId of [...hidden, 'parent', 'standalone']) {
    const id = 'turn-' + threadId;
    mock.pushNotification('turn/started', { threadId, turn: { id, status: 'inProgress' } });
    mock.pushNotification('thread/status/changed', { threadId, status: { type: 'idle' } });
    mock.pushNotification('turn/completed', { threadId, turn: { id, status: 'completed' } });
  }
  await pollUntil(() => alerts.some(([id, phase]) => id === 'standalone' && phase === 'completed'));
  assert.deepEqual(alerts.filter(([id]) => hidden.includes(id)), []);
  assert.ok(alerts.some(([id, phase]) => id === 'parent' && phase === 'completed'));
  const prefs = JSON.parse(fs.readFileSync(path.join(tmp, 'codex-prefs.json'), 'utf8'));
  assert.deepEqual(prefs.unreadThreadIds.sort(), ['parent', 'standalone']);
  const frame = { kind: 'codex_inbox', data: { items: [{ threadId: 'existing-child' }, { threadId: 'parent' }] } };
  assert.deepEqual(filterCodexWatcherFrame(frame, adapter.isInternalThread).data.items, [{ threadId: 'parent' }]);
  assert.equal(frame.data.items.length, 2, 'manual inbox is unchanged');
});
