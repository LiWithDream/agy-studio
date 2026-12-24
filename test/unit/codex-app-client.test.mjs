import test from 'node:test';
import assert, { equal, deepEqual, ok as check } from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { EventEmitter } from 'node:events';
import vm from 'node:vm';
import { createCodexAdapter } from '../../remote/gateway/codex-adapter.mjs';
import { createCodexCdpClient } from '../../remote/gateway/codex-cdp-client.mjs';
import { normalizeThreadItem } from '../../remote/gateway/codex-normalizer.mjs';
import { seedCodexHomeSqlite, pollUntil, createTargetVm } from '../helpers/codex-gateway-fixtures.mjs';
import { PassThrough } from 'node:stream';
import { runCodexSessionCliAction } from '../../core/shared/codex-process.mjs';
import { ALLOWED_APP_SERVER_NOTIFICATIONS, parseUnifiedDiffPaths, normalizeAppServerTokenUsage, sanitizeAppServerNotification, createCodexAppWorker, createCodexAppPool } from '../../core/shared/codex-app-client.mjs';
import { TestSocket } from '../helpers/dom.mjs';
import { makeTempDir } from '../helpers/tmp.mjs';
import { setTimeout as delay } from 'node:timers/promises';

function createFakeAppServerProcess({ pid = 41001, onRequest, failInitialize = null } = {}) {
  const child = new EventEmitter(); child.pid = pid; child.stdin = new PassThrough();
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.killedSignals = [];
  child.kill = (sig = 'SIGTERM') => { child.killedSignals.push(sig); queueMicrotask(() => { child.emit('exit', 0, sig); child.emit('close', 0, sig); }); return true; };
  let inBuf = ''; const sentMessages = []; child.sentMessages = sentMessages;
  child.pushWire = (obj) => { child.stdout.write(`${JSON.stringify(obj)}\n`); };
  child.stdin.on('data', (chunk) => {
    inBuf += chunk.toString('utf8'); const lines = inBuf.split('\n'); inBuf = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue; const msg = JSON.parse(line); sentMessages.push(msg);
      if (msg.id !== undefined && msg.method === 'initialize') {
        if (failInitialize) { child.pushWire({ jsonrpc: '2.0', id: msg.id, error: failInitialize }); }
        else { child.pushWire({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-test/0.177.3', platformFamily: 'unix' } }); }
        continue;
      }
      if (onRequest && msg.method) { onRequest(msg, child); }
    }
  });
  return child;
}

function desktop({ onRpc }) {
  const rpcCalls = []; const mainVm = createTargetVm({ async onRpc(req) { rpcCalls.push({ method: req.method, params: req.params }); return onRpc(req); } });
  const { ctx } = mainVm;
  const transport = {
    config: { cdpPort: 9223, autoReconnect: false }, cdpDiscoverer: async () => ({ port: 9223, versionInfo: { Browser: 'Chrome/134.0 CodexDesktop' } }),
    httpGetJson: async () => [{ type: 'page', id: 'main-1', title: 'Codex Desktop', url: 'app://-/index.html', webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/page/main-1' }],
    wsFactory: url => new class extends TestSocket {
      async respond({ id, method, params }) {
        let result = {};
        if (method === 'Runtime.addBinding') { const name = params.name; ctx[name] = payload => this.emitJson({ method: 'Runtime.bindingCalled', params: { name, payload } }); }
        if (method === 'Runtime.evaluate') {
          try { let value = vm.runInContext(params.expression, ctx); if (params.awaitPromise) value = await value; result = { result: { type: typeof value, value } }; } catch (error) { result = { exceptionDetails: { text: error.message } }; }
        }
        this.emitJson({ id, result });
      }
    }(url)
  };
  return {
    transport, mainVm, rpcCalls, pushNotification: (method, params) => mainVm.dispatchWindowMessage({ type: 'mcp-notification', method, params }),
    close() { for (const msg of mainVm.postedMessages) for (const port of msg.transfer || []) port.close?.(); }
  };
}

test('parseUnifiedDiffPaths extracts normalized worktree-relative paths without a/ b/ or /dev/null', () => {
  const diff = [
    'diff --git a/src/alpha.mjs b/src/alpha.mjs', '--- a/src/alpha.mjs', '+++ b/src/alpha.mjs', '@@ -1 +1 @@', '-old', '+new', 'diff --git a/dev/null b/studio/new-file.mjs',
    '--- /dev/null', '+++ b/studio/new-file.mjs'
  ].join('\n');
  deepEqual(parseUnifiedDiffPaths(diff), ['src/alpha.mjs', 'studio/new-file.mjs']); deepEqual(parseUnifiedDiffPaths(''), []);
});

test('normalizeAppServerTokenUsage maps camelCase total/last payloads safely', () => {
  const usage = normalizeAppServerTokenUsage({ total: { totalTokens: 25484, inputTokens: 25423, cachedInputTokens: 12658, outputTokens: 61, reasoningOutputTokens: 19 } });
  deepEqual(usage, { input_tokens: 25423, cached_input_tokens: 12658, output_tokens: 61, reasoning_output_tokens: 19 });
  deepEqual(normalizeAppServerTokenUsage(null), { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 });
});

test('sanitizeAppServerNotification enforces fail-closed I12 allowlist and strips reasoning items', () => {
  equal(ALLOWED_APP_SERVER_NOTIFICATIONS.has('item/reasoning/textDelta'), false); equal(ALLOWED_APP_SERVER_NOTIFICATIONS.has('item/reasoning/summaryTextDelta'), false);
  equal(sanitizeAppServerNotification({ method: 'item/reasoning/textDelta', params: { delta: 'secret chain of thought' } }), null);
  equal(sanitizeAppServerNotification({ method: 'unknown/futureNotification', params: { secret: 'hidden' } }), null);
  equal(sanitizeAppServerNotification({ method: 'item/completed', params: { threadId: 'th-1', turnId: 'tu-1', item: { id: 'it-r', type: 'reasoning', summary: ['secret thought'], text: 'secret' } } }), null);
  const cmdEv = sanitizeAppServerNotification({
    method: 'item/started',
    params: { threadId: 'th-1', turnId: 'tu-1', item: { id: 'it-cmd', type: 'commandExecution', command: '/bin/zsh -lc "npm test"', reasoning: 'must-not-forward' } }
  });
  check(cmdEv); equal(cmdEv.method, 'item/started'); equal(cmdEv.itemType, 'commandExecution');
  equal(cmdEv.command, '/bin/zsh -lc "npm test"'); equal('reasoning' in cmdEv, false);
});

test('createCodexAppWorker runs handshake, extracts last agentMessage outputSchema JSON, supports steer & auto-declines unexpected ServerRequests', async () => {
  const observedEvents = []; let activeHandle = null;
  const fakeChild = createFakeAppServerProcess({ onRequest(msg, proc) {
    if (msg.method === 'thread/start') {
      equal(msg.params.approvalPolicy, 'never'); equal(msg.params.approvalsReviewer, 'user');
      proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: '01a27533-aaaa-7111-8111-111111111111' } } });
      proc.pushWire({ jsonrpc: '2.0', method: 'thread/started', params: { thread: { id: '01a27533-aaaa-7111-8111-111111111111' } } });
    }
    else if (msg.method === 'turn/start') {
      equal(msg.params.summary, 'none'); deepEqual(msg.params.sandboxPolicy, { type: 'workspaceWrite', writableRoots: ['/repo/wt', '/tmp/scratch'], networkAccess: false });
      proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-101', status: 'inProgress' } } });
      proc.pushWire({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: msg.params.threadId, turn: { id: 'turn-101', status: 'inProgress' } } });
      proc.pushWire({ jsonrpc: '2.0', method: 'item/reasoning/textDelta', params: { delta: 'TOP_SECRET_COT_TOKEN' } });
      proc.pushWire({
        jsonrpc: '2.0', method: 'item/completed',
        params: { threadId: msg.params.threadId, turnId: 'turn-101', item: { id: 'm1', type: 'agentMessage', text: 'Let me check tests first.' } }
      });
      proc.pushWire({
        jsonrpc: '2.0', method: 'item/started',
        params: { threadId: msg.params.threadId, turnId: 'turn-101', item: { id: 'c1', type: 'commandExecution', command: 'node --test a.mjs' } }
      });
      proc.pushWire({
        jsonrpc: '2.0', method: 'item/completed',
        params: { threadId: msg.params.threadId, turnId: 'turn-101', item: { id: 'c1', type: 'commandExecution', command: 'node --test a.mjs', exitCode: 0 } }
      });
      proc.pushWire({
        jsonrpc: '2.0', method: 'turn/diff/updated',
        params: { threadId: msg.params.threadId, turnId: 'turn-101', diff: '--- a/src/ok.mjs\n+++ b/src/ok.mjs\n@@ -1 +1 @@\n-1\n+2\n' }
      });
      proc.pushWire({ jsonrpc: '2.0', id: 9001, method: 'item/fileChange/requestApproval', params: { threadId: msg.params.threadId, turnId: 'turn-101', itemId: 'fc-1', startedAtMs: 1000 } });
    }
    else if (msg.method === 'turn/steer') {
      proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { turnId: 'turn-101' } });
      proc.pushWire({
        jsonrpc: '2.0', method: 'item/completed',
        params: { threadId: msg.params.threadId, turnId: 'turn-101', item: { id: 'm2', type: 'agentMessage', text: '{"status":"DONE","summary":"steered ok"}' } }
      });
      proc.pushWire({
        jsonrpc: '2.0', method: 'thread/tokenUsage/updated',
        params: { threadId: msg.params.threadId, tokenUsage: { total: { totalTokens: 500, inputTokens: 400, cachedInputTokens: 300, outputTokens: 100, reasoningOutputTokens: 0 } } }
      });
      proc.pushWire({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: 'turn-101', status: 'completed' } } });
    }
  } });
  const worker = await createCodexAppWorker({ spawnFn: () => fakeChild, killFn: () => {}, killGraceMs: 10, platform: 'darwin' }); let cmdCompletedCount = 0;
  const turnPromise = worker.runTurn({
    cwd: '/repo/wt', model: 'gpt-6.3-astra', effort: 'high', sandbox: 'workspace-write', writableRoots: ['/repo/wt', '/tmp/scratch'], ephemeral: false, prompt: 'Fix module',
    outputSchema: { type: 'object' }
  }, {
    onEvent: (ev) => observedEvents.push(ev), onCommandCompleted: () => { cmdCompletedCount += 1; },
    onTurnActive: async (handle) => {
      activeHandle = handle; const mismatch = await handle.steer('wrong turn', 'stale-turn-id'); equal(mismatch.ok, false);
      equal(mismatch.code, 'turn_id_mismatch'); const okSteer = await handle.steer('Use helper X', 'turn-101'); equal(okSteer.ok, true);
    }
  });
  const outcome = await turnPromise; equal(outcome.ok, true); equal(outcome.threadId, '01a27533-aaaa-7111-8111-111111111111');
  equal(outcome.turnId, 'turn-101'); equal(outcome.finalText, '{"status":"DONE","summary":"steered ok"}'); deepEqual(outcome.commands_run, ['node --test a.mjs']);
  deepEqual(outcome.diffPaths, ['src/ok.mjs']); equal(outcome.usage.input_tokens, 400); equal(outcome.usage.cached_input_tokens, 300);
  equal(cmdCompletedCount, 1); check(activeHandle); const approvalReply = fakeChild.sentMessages.find((m) => m.id === 9001);
  deepEqual(approvalReply?.result, { decision: 'decline' }); const serialized = JSON.stringify(observedEvents); equal(serialized.includes('TOP_SECRET_COT_TOKEN'), false);
  await worker.close();
});

test('Archived -32600 resume unarchives and retries the same thread before one turn/start', async t => {
  const threadId = 'thr-resume';
  let archived = true;
  const child = createFakeAppServerProcess({ onRequest({ id, method }, proc) {
    if (method === 'thread/resume' && archived) {
      proc.pushWire({ id, error: { code: -32600, message: 'session thr-resume is archived. Run `codex unarchive thr-resume` first.' } });
    } else if (method === 'thread/unarchive' || method === 'thread/resume') {
      archived = false;
      proc.pushWire({ id, result: { thread: { id: threadId } } });
    } else if (method === 'turn/start') {
      const turn = { id: 'turn-1', status: 'completed' };
      proc.pushWire({ id, result: { turn } });
      proc.pushWire({ method: 'turn/completed', params: { threadId, turn } });
    }
  } });
  const worker = await createCodexAppWorker({ spawnFn: () => child, platform: 'darwin', killFn: () => {}, killGraceMs: 1 });
  t.after(() => worker.close());
  const pending = worker.runTurn({ resumeThreadId: threadId, prompt: 'Continue' });
  deepEqual(await worker.archiveThread(threadId), { ok: false });
  equal((await pending).ok, true);
  deepEqual(child.sentMessages.slice(2).map(m => [m.method, m.params.threadId]), [
    ['thread/resume', threadId], ['thread/unarchive', threadId], ['thread/resume', threadId], ['turn/start', threadId],
  ]);
});

test('archiveThread tolerates unsupported RPC and timeout and keeps the worker usable', async () => {
  const child = createFakeAppServerProcess({ onRequest({ id, method, params }, proc) {
    if (method !== 'thread/archive') return;
    if (params.threadId === 'unsupported') proc.pushWire({ id, error: { code: -32601, message: 'Method not found' } });
    if (params.threadId === 'supported') proc.pushWire({ id, result: {} });
  } });
  const worker = await createCodexAppWorker({ spawnFn: () => child, platform: 'darwin', killFn: () => {}, killGraceMs: 1 });
  deepEqual(await worker.archiveThread(''), { ok: false });
  const unsupported = await worker.archiveThread('unsupported');
  equal(unsupported.ok, false);
  equal(unsupported.error.message, 'Method not found');
  equal((await worker.archiveThread('slow', { timeoutMs: 5 })).error.timedOut, true);
  equal(worker.isHealthy(), true);
  deepEqual(await worker.archiveThread('supported'), { ok: true });
  await worker.close();
  deepEqual(await worker.archiveThread('closed'), { ok: false });
  deepEqual(child.sentMessages.slice(2).map(m => m.params.threadId), ['unsupported', 'slow', 'supported']);
});

test('runCodexSessionCliAction validates IDs, resolves Windows cmd shims and absorbs CLI errors', async () => {
  const calls = [];
  const execFileFn = (bin, args, opts, cb) => { calls.push({ bin, args, opts }); cb(null); };
  const opts = { platform: 'darwin', env: { CODEX_BIN: '/opt/codex' }, codexHome: '/home/test', execFileFn };
  deepEqual(await runCodexSessionCliAction('archive', 'thr:1', opts), { ok: true });
  deepEqual(calls[0], {
    bin: '/opt/codex', args: ['archive', 'thr:1'],
    opts: { env: { ...opts.env, CODEX_HOME: '/home/test' }, timeout: 5000, windowsHide: true },
  });
  deepEqual(await runCodexSessionCliAction('unarchive', 'thr-2', {
    platform: 'win32', env: { PATH: 'C:\\My Tools' }, timeoutMs: 123, execFileFn,
    fsMod: { existsSync: file => file === 'C:\\My Tools\\codex.cmd' },
  }), { ok: true });
  equal(calls[1].bin, 'cmd.exe');
  deepEqual(calls[1].args, ['/d', '/s', '/c', '""C:\\My Tools\\codex.cmd" unarchive thr-2"']);
  equal(calls[1].opts.windowsVerbatimArguments, true);
  equal(calls[1].opts.timeout, 123);
  for (const id of ['', null, '-help', 'id&cmd', 'a'.repeat(129)]) {
    equal((await runCodexSessionCliAction('archive', id, opts)).ok, false);
  }
  equal((await runCodexSessionCliAction('exec', 'thr-1', opts)).ok, false);
  equal(calls.length, 2);
  const error = new Error('command failed');
  for (const fail of [(_bin, _args, _opts, cb) => cb(error), () => { throw error; }]) {
    deepEqual(await runCodexSessionCliAction('archive', 'thr-1', { ...opts, execFileFn: fail }), { ok: false, error });
  }
});

test('createCodexAppWorker marks initialize incompatibility as preSubmission=true and never marks post-turn/start failure as preSubmission', async () => {
  const incompatibleChild = createFakeAppServerProcess({ failInitialize: { code: -32601, message: 'Method not found' } });
  await assert.rejects(() => createCodexAppWorker({ spawnFn: () => incompatibleChild, killFn: () => {}, killGraceMs: 0, platform: 'darwin' }), (err) => err && err.preSubmission === true && err.code === 'app_server_incompatible');
  const crashAfterSubmitChild = createFakeAppServerProcess({ onRequest(msg, proc) {
    if (msg.method === 'thread/start') { proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'th-crash' } } }); }
    else if (msg.method === 'turn/start') {
      proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'tu-crash', status: 'inProgress' } } });
      queueMicrotask(() => { proc.emit('exit', 1, null); proc.emit('close', 1, null); });
    }
  } });
  const worker = await createCodexAppWorker({ spawnFn: () => crashAfterSubmitChild, killFn: () => {}, killGraceMs: 0, platform: 'darwin' });
  const res = await worker.runTurn({ cwd: '/repo', model: 'gpt-6.3-astra', prompt: 'run' }); equal(res.ok, false); equal(res.preSubmission, false);
  equal(res.workerDied, true);
});

test('createCodexAppPool reuses warm workers, enforces maxWorkers=2, and drains stale configFingerprint workers', async () => {
  let pidSeq = 51000; const createdChildren = [];
  const pool = createCodexAppPool({
    maxWorkers: 2, idleTtlMs: 60_000, platform: 'darwin', killFn: () => {}, killGraceMs: 0,
    spawnFn: () => {
      const c = createFakeAppServerProcess({
        pid: ++pidSeq,
        onRequest(msg, proc) {
          if (msg.method === 'thread/start') { proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: `th-${proc.pid}` } } }); }
          else if (msg.method === 'turn/start') {
            proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: `tu-${proc.pid}`, status: 'inProgress' } } });
            proc.pushWire({
              jsonrpc: '2.0', method: 'item/completed',
              params: { threadId: `th-${proc.pid}`, turnId: `tu-${proc.pid}`, item: { id: 'm', type: 'agentMessage', text: '{"ok":1}' } }
            });
            proc.pushWire({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: `th-${proc.pid}`, turn: { id: `tu-${proc.pid}`, status: 'completed' } } });
          }
        }
      });
      createdChildren.push(c); return c;
    }
  });
  const lease1 = await pool.acquire({ configFingerprint: 'fp-v1' }); const pid1 = lease1.worker.pid;
  const r1 = await lease1.worker.runTurn({ cwd: '/repo', model: 'gpt-6.3-astra', prompt: 't1' }); equal(r1.ok, true); lease1.release();
  const lease2 = await pool.acquire({ configFingerprint: 'fp-v1' }); equal(lease2.worker.pid, pid1); equal(createdChildren.length, 1);
  lease2.release(); const lease3 = await pool.acquire({ configFingerprint: 'fp-v2' }); assert.notEqual(lease3.worker.pid, pid1);
  equal(createdChildren.length, 2); lease3.release(); await pool.closeAll();
});

test('listThreads & watchThread clear stale activeTurnByThread via SQLite terminal turn status or >15s CDP thread/read', async (t) => {
  const tmpDir = makeTempDir('codex-stale-turn-'); const codexHome = path.join(tmpDir, 'codex-home'); seedCodexHomeSqlite(codexHome);
  const hdb = new DatabaseSync(path.join(codexHome, 'thread_history_1.sqlite'));
  try {
    hdb.prepare('INSERT OR REPLACE INTO thread_turns (thread_id, turn_id, status, started_at, completed_at) VALUES (?, ?, ?, ?, ?)').run('th-sql', 'turn-sql-done', 'completed', 1700000001, 1700000010);
  } finally { hdb.close(); }
  let clockMs = 1_700_000_000_000; let readCalls = 0;
  const mockCdp = desktop({ onRpc: (req) => {
    if (req.method === 'project/list') return { result: { data: [] } };
    if (req.method === 'thread/list') {
      return { result: {
        data: [
          { id: 'th-sql', title: 'SQLite Done Thread', cwd: tmpDir, status: { type: 'idle' }, updatedAtMs: clockMs },
          { id: 'th-cdp', title: 'Silent Idle Thread', cwd: tmpDir, status: { type: 'idle' }, updatedAtMs: clockMs }
        ],
        nextCursor: null
      } };
    }
    if (req.method === 'thread/read') {
      readCalls += 1;
      return { result: { thread: { id: req.params.threadId, cwd: tmpDir, status: { type: 'idle' }, turns: [{ id: 'turn-cdp-done', status: 'completed', items: [] }] } } };
    }
    return { result: {} };
  } });
  t.after(async () => { await mockCdp.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });
  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'remote'), codexHome, ...mockCdp.transport, now: () => clockMs }); t.after(async () => adapter.close());
  await adapter.ensureStarted(); mockCdp.pushNotification('turn/started', { threadId: 'th-sql', turn: { id: 'turn-sql-done', status: 'inProgress' } });
  mockCdp.pushNotification('turn/started', { threadId: 'th-cdp', turn: { id: 'turn-cdp-done', status: 'inProgress' } }); await delay(40);
  const listImmediate = await adapter.listThreads(); equal(listImmediate.threads.find((x) => x.id === 'th-sql')?.isRunning, false);
  equal(listImmediate.threads.find((x) => x.id === 'th-cdp')?.isRunning, true); clockMs += 20_000; const listAfterTimeout = await adapter.listThreads();
  check(readCalls >= 1); equal(listAfterTimeout.threads.find((x) => x.id === 'th-cdp')?.isRunning, false);
  equal(listAfterTimeout.threads.find((x) => x.id === 'th-cdp')?.activeTurnId, null);
  mockCdp.pushNotification('turn/started', { threadId: 'th-cdp', turn: { id: 'turn-watch-stale', status: 'inProgress' } }); await delay(30); clockMs += 20_000;
  const watched = await adapter.watchThread('th-cdp'); equal(watched.activeTurnId, null); equal(watched.thread.isRunning, false);
});

test('codex createProject uses native Desktop appServices.projects.createLocal, resolves sidebar order, emits delta, and handles cancel/fallback', async (t) => {
  const tmpDir = makeTempDir('codex-create-proj-'); const codexHome = path.join(tmpDir, 'codex-home'); fs.mkdirSync(codexHome, { recursive: true });
  const workspaceBase = path.join(tmpDir, 'ws'); fs.mkdirSync(workspaceBase, { recursive: true }); t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const rpcProjects = [{ id: 'app-old', name: 'OldProj', position: 0, roots: [{ path: path.join(tmpDir, 'old') }] }];
  const mockCdp = desktop({ onRpc: (req) => {
    if (req.method === 'project/list') return { result: { data: rpcProjects } };
    if (req.method === 'project/create') {
      const created = { id: 'app-rpc-fallback', name: req.params.name, position: rpcProjects.length, roots: req.params.roots }; rpcProjects.push(created);
      return { result: { project: created } };
    }
    return { result: {} };
  } });
  t.after(async () => mockCdp.close()); const newFolder = fs.realpathSync(workspaceBase); const subFolder = path.join(newFolder, 'native-app');
  vm.runInContext(
    `(() => {
    const state = { mode: 'ok', calls: [], sidebarRows: [{ id: 'leg-old', label: 'OldProj', collapsed: true }] };
    window.__projTestState = state;
    const mkRow = (r) => ({
      hasAttribute: (k) => k === 'data-app-action-sidebar-project-row',
      getAttribute: (k) => k === 'data-app-action-sidebar-project-id' ? r.id : k === 'data-app-action-sidebar-project-label' ? r.label : k === 'data-app-action-sidebar-project-collapsed' ? String(Boolean(r.collapsed)) : null,
      getClientRects: () => [{ width: 100, height: 24 }],
      getBoundingClientRect: () => ({ height: 24 }),
      parentElement: null,
      querySelectorAll: () => [],
    });
    const origQsa = document.querySelectorAll;
    document.querySelectorAll = (sel) => sel.includes('data-app-action-sidebar-project-row') ? state.sidebarRows.map(mkRow) : origQsa(sel);
    const req = () => {};
    req.c = {
      svc: {
        exports: {
          appServices: {
            projects: {
              createLocal: async (opts) => {
                state.calls.push(opts);
                if (state.mode === 'cancel') return null;
                if (state.mode === 'ok') {
                  state.sidebarRows.unshift({ id: 'leg-native-1', label: opts.name, collapsed: false });
                  return { projectId: 'leg-native-1' };
                }
                return null;
              },
            },
          },
        },
      },
    };
    window.__webpack_require__ = req;
  })()`,
    mockCdp.mainVm.ctx
  );
  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'r'), codexHome, ...mockCdp.transport }); const deltas = []; adapter.onDelta((d) => deltas.push(d));
  t.after(async () => adapter.close()); await adapter.ensureStarted(); rpcProjects.push({ id: 'app-native-1', name: 'NativeApp', position: 1, roots: [{ path: subFolder }] });
  fs.writeFileSync(path.join(codexHome, '.codex-global-state.json'), JSON.stringify({ 'app-server-project-id-by-legacy-project-id-by-host': { local: { 'leg-old': 'app-old', 'leg-native-1': 'app-native-1' } } }), 'utf8');
  const res = await adapter.createProject({ name: 'NativeApp', folderPath: newFolder, createSubdir: 'native-app' }); equal(res.ok, true); equal(res.via, 'desktop');
  equal(res.project.id, 'app-native-1'); equal(res.project.sidebarOrder, 0); equal(mockCdp.rpcCalls.some((c) => c.method === 'project/create'), false);
  check(deltas.some((d) => d.kind === 'codex_projects' && d.data.projects.some((p) => p.id === 'app-native-1' && p.sidebarOrder === 0)));
  vm.runInContext(`window.__projTestState.mode = 'cancel';`, mockCdp.mainVm.ctx);
  await assert.rejects(() => adapter.createProject({ name: 'CanceledApp', folderPath: newFolder, createSubdir: 'canceled-app' }), (err) => err?.code === 'project_creation_canceled');
  equal(mockCdp.rpcCalls.some((c) => c.method === 'project/create'), false);
  vm.runInContext(`window.__webpack_require__.c.svc.exports.appServices.projects = null;`, mockCdp.mainVm.ctx);
  const prevDeltaCount = deltas.filter((d) => d.kind === 'codex_projects').length;
  const fbRes = await adapter.createProject({ name: 'FallbackApp', folderPath: newFolder, createSubdir: 'fallback-app' }); equal(fbRes.ok, true); equal(fbRes.via, 'rpc');
  equal(fbRes.project.id, 'app-rpc-fallback'); check(deltas.filter((d) => d.kind === 'codex_projects').length > prevDeltaCount);
});

test('resolveDownloadPath allows thread-referenced Temp/external images, linked reports & worktrees while strictly blocking secrets and unreferenced files', async (t) => {
  const rawTmp = makeTempDir('codex-thread-ref-'); const tmpDir = fs.realpathSync.native(rawTmp); const codexHome = path.join(tmpDir, '.codex');
  const projRoot = path.join(tmpDir, 'proj'); const auditDir = path.join(tmpDir, '外部报告 (x64)'); const extUnicodeDir = path.join(tmpDir, '外部同步', '运维');
  const wtDir = path.join(codexHome, 'worktrees', 'wt-1', 'src'); const unrefDir = path.join(tmpDir, 'unreferenced');
  for (const d of [codexHome, projRoot, auditDir, extUnicodeDir, wtDir, unrefDir]) fs.mkdirSync(d, { recursive: true });
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true })); const { statePath } = seedCodexHomeSqlite(codexHome);
  const historyPath = path.join(codexHome, 'thread_history_1.sqlite'); const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const overviewJpg = path.join(auditDir, 'overview4.jpg'); const unicodeJpg = path.join(extUnicodeDir, 'Image_运维_01.jpg');
  const rolloutPng = path.join(auditDir, 'rollout-shot.png'); const reportMd = path.join(auditDir, '审计报告.md'); const wtTs = path.join(wtDir, 'app.ts');
  const secretEnv = path.join(auditDir, '.env'); const codexConfig = path.join(codexHome, 'config.toml'); const unrefJpg = path.join(unrefDir, 'random.jpg');
  fs.writeFileSync(overviewJpg, pngBytes); fs.writeFileSync(unicodeJpg, pngBytes); fs.writeFileSync(rolloutPng, pngBytes);
  fs.writeFileSync(reportMd, '# Report\n', 'utf8'); fs.writeFileSync(wtTs, 'export const ok = true;\n', 'utf8'); fs.writeFileSync(secretEnv, 'TOKEN=1\n', 'utf8');
  fs.writeFileSync(codexConfig, 'model = "gpt-5"\n', 'utf8'); fs.writeFileSync(unrefJpg, pngBytes); const rolloutPath = path.join(codexHome, 'sessions', 'rollout-th-1.jsonl');
  fs.mkdirSync(path.dirname(rolloutPath), { recursive: true });
  fs.writeFileSync(rolloutPath, `${JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'view_image', arguments: JSON.stringify({ path: rolloutPng }) } })}\n`, 'utf8');
  const sdb = new DatabaseSync(statePath);
  try {
    sdb.prepare('UPDATE project_roots SET path = ? WHERE project_id = ?').run(projRoot, 'proj-1');
    sdb.prepare('UPDATE threads SET cwd = ?, rollout_path = ? WHERE id = ?').run(projRoot, rolloutPath, 'th-1');
  } finally { sdb.close(); }
  const hdb = new DatabaseSync(historyPath);
  try {
    hdb.prepare('INSERT INTO thread_items (thread_id, turn_id, item_id, item_type, item_json, rollout_ordinal, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)').run('th-1', 'turn-1', 'iv-1', 'imageView', JSON.stringify({ type: 'imageView', id: 'iv-1', path: overviewJpg }), 10, Date.now());
    hdb.prepare('INSERT INTO thread_items (thread_id, turn_id, item_id, item_type, item_json, rollout_ordinal, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)').run('th-1', 'turn-1', 'iv-2', 'imageView', JSON.stringify({ type: 'imageView', id: 'iv-2', path: unicodeJpg }), 11, Date.now());
    hdb.prepare('INSERT INTO thread_items (thread_id, turn_id, item_id, item_type, item_json, rollout_ordinal, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'th-1', 'turn-1', 'am-1', 'agentMessage',
      JSON.stringify({ type: 'agentMessage', id: 'am-1', text: `已生成 [审计报告](${pathToFileURL(reportMd).href})，同时提到 ${secretEnv} 和 ${codexConfig} 和 ${statePath}` }), 12,
      Date.now()
    );
  } finally { hdb.close(); }
  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'remote'), codexHome, cdpDiscoverer: async () => null, config: { mode: 'cdp', autoReconnect: false } });
  t.after(async () => adapter.close()); const r1 = await adapter.resolveDownloadPath({ threadId: 'th-1', filePath: overviewJpg, inline: true }); equal(r1.ok, true);
  equal(r1.scope, 'media'); equal(r1.mimeType, 'image/jpeg'); const r2 = await adapter.resolveDownloadPath({ threadId: 'th-1', filePath: unicodeJpg, inline: true });
  equal(r2.ok, true); equal(r2.scope, 'media'); const r3 = await adapter.resolveDownloadPath({ threadId: 'th-1', filePath: rolloutPng, inline: true });
  equal(r3.ok, true); equal(r3.scope, 'media'); const rMd = await adapter.resolveDownloadPath({ threadId: 'th-1', filePath: reportMd });
  equal(rMd.ok, true); equal(rMd.scope, 'project'); const rWt = await adapter.resolveDownloadPath({ threadId: 'th-1', filePath: wtTs });
  equal(rWt.ok, true); equal(rWt.scope, 'project');
  for (const blocked of [secretEnv, codexConfig, statePath]) {
    await assert.rejects(() => adapter.resolveDownloadPath({ threadId: 'th-1', filePath: blocked }), (e) => e.code === 'file_path_forbidden', `must keep blocking ${blocked}`);
  }
  const sysSample = process.platform === 'win32' ? 'C:\\Windows\\win.ini' : '/etc/hosts';
  if (fs.existsSync(sysSample)) { await assert.rejects(() => adapter.resolveDownloadPath({ threadId: 'th-1', filePath: sysSample }), (e) => e.code === 'file_path_forbidden'); }
  const rOther = await adapter.resolveDownloadPath({ threadId: 'other-thread', filePath: overviewJpg }); equal(rOther.ok, true); equal(rOther.scope, 'host');
  const globalStateFile = path.join(codexHome, '.codex-global-state.json');
  fs.writeFileSync(globalStateFile, JSON.stringify({ 'electron-saved-workspace-roots': [os.homedir(), os.tmpdir()], 'local-projects': { p0: { id: 'p0', name: 'home', rootPaths: [os.homedir(), os.tmpdir()] } } }), 'utf8');
  adapter._diskFallback.invalidateGlobalStateCache?.(); const rUnref = await adapter.resolveDownloadPath({ threadId: 'other-thread', filePath: unrefJpg });
  equal(rUnref.ok, true); equal(rUnref.scope, 'host');
  await assert.rejects(() => adapter.resolveDownloadPath({ threadId: 'other-thread', filePath: globalStateFile }), (e) => e.code === 'file_path_forbidden');
});

test('Codex adapter auto-resumes cold notLoaded threads on write RPCs (proactive + reactive thread not found retry)', async (t) => {
  const tmpDir = makeTempDir('codex-auto-resume-'); const codexHome = path.join(tmpDir, 'codex-home'); seedCodexHomeSqlite(codexHome);
  const loaded = new Set(); const rpcLog = [];
  const mockCdp = desktop({ onRpc: (req) => {
    rpcLog.push(req.method); const tid = String(req.params?.threadId || '');
    if (req.method === 'thread/read') {
      const isCold = tid === 'th-cold-proactive'; return { result: { thread: { id: tid, cwd: tmpDir, status: { type: isCold && !loaded.has(tid) ? 'notLoaded' : 'idle' } } } };
    }
    if (req.method === 'thread/resume') {
      if (tid === 'th-cold-fallback' && req.params?.excludeTurns === true) { return { error: { code: -32602, message: 'invalid params: unexpected excludeTurns' } }; }
      loaded.add(tid); return { result: { thread: { id: tid, cwd: tmpDir, status: { type: 'idle' } }, model: 'gpt-5.3-codex' } };
    }
    if (['turn/start', 'thread/settings/update', 'thread/compact/start'].includes(req.method)) {
      if (!loaded.has(tid)) return { error: { code: -32600, message: `thread not found: ${tid}` } };
      if (req.method === 'turn/start') return { result: { turn: { id: `turn-${tid}`, status: 'inProgress' } } }; return { result: { ok: true } };
    }
    return { result: {} };
  } });
  t.after(async () => { await mockCdp.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });
  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'r'), codexHome, ...mockCdp.transport }); t.after(async () => adapter.close());
  await adapter.ensureStarted(); const r1 = await adapter.sendMessage({ threadId: 'th-cold-proactive', text: 'hello cold', forceIgnoreDesktopDraft: true });
  equal(r1.ok, true); equal(r1.turn.id, 'turn-th-cold-proactive');
  equal(mockCdp.rpcCalls.filter((c) => c.method === 'thread/resume' && c.params?.threadId === 'th-cold-proactive').length, 1);
  equal(mockCdp.rpcCalls.filter((c) => c.method === 'turn/start' && c.params?.threadId === 'th-cold-proactive').length, 1);
  const r2 = await adapter.sendMessage({ threadId: 'th-cold-fallback', text: 'wake up', forceIgnoreDesktopDraft: true }); equal(r2.ok, true);
  equal(r2.turn.id, 'turn-th-cold-fallback'); const fbResumes = mockCdp.rpcCalls.filter((c) => c.method === 'thread/resume' && c.params?.threadId === 'th-cold-fallback');
  equal(fbResumes.length, 2); equal(fbResumes[1].params.excludeTurns, undefined);
  const rSet = await adapter.updateSettings({ threadId: 'th-cold-settings', model: 'gpt-5.3-codex', effort: 'high' }); equal(rSet.ok, true);
  equal(loaded.has('th-cold-settings'), true); const rCmp = await adapter.compactThread({ threadId: 'th-cold-compact' }); equal(rCmp.ok, true);
  equal(loaded.has('th-cold-compact'), true);
});

test('Codex normalizer strips <heartbeat> XML for automation replies/triggers and suppresses unread on DONT_NOTIFY turns', async (t) => {
  const hbRaw = '<heartbeat>\n  <automation_id>automation-3</automation_id>\n  <decision>DONT_NOTIFY</decision>\n  <message>本次触发时间已过北京时间 08:00，按要求跳过，不补发。</message>\n</heartbeat>';
  const stepSilent = normalizeThreadItem({ id: 'hb-1', type: 'agentMessage', text: hbRaw }, { id: 't-hb-1' }, 'th-hb');
  equal(stepSilent.text, '本次触发时间已过北京时间 08:00，按要求跳过，不补发。'); equal(stepSilent.text.includes('<heartbeat>'), false);
  deepEqual(stepSilent.heartbeat, { kind: 'reply', automationId: 'automation-3', decision: 'DONT_NOTIFY', message: '本次触发时间已过北京时间 08:00，按要求跳过，不补发。', hasProse: false });
  const stepNotify = normalizeThreadItem({
    id: 'hb-2', type: 'agentMessage',
    text: '```xml\n<heartbeat><automation_id>automation-9</automation_id><decision>NOTIFY</decision><message>检测到异常已恢复</message></heartbeat>\n```'
  }, { id: 't-hb-2' }, 'th-hb');
  equal(stepNotify.text, '检测到异常已恢复'); equal(stepNotify.heartbeat?.decision, 'NOTIFY');
  const stepBare = normalizeThreadItem({ id: 'hb-3', type: 'agentMessage', text: 'DONT_NOTIFY' }, { id: 't-hb-3' }, 'th-hb'); equal(stepBare.text, '');
  equal(stepBare.heartbeat?.decision, 'DONT_NOTIFY');
  const stepTrig = normalizeThreadItem({
    id: 'hb-u1', type: 'userMessage',
    content: [{ type: 'text', text: '<heartbeat><current_time_iso>2026-12-09T15:59:18.828Z</current_time_iso><instructions>检查服务状态</instructions></heartbeat>' }]
  }, { id: 't-hb-1' }, 'th-hb');
  equal(stepTrig.text, '检查服务状态'); equal(stepTrig.heartbeat?.kind, 'trigger'); equal(stepTrig.heartbeat?.currentTimeIso, '2026-12-09T15:59:18.828Z');
  const tmpDir = makeTempDir('codex-hb-unread-'); const codexHome = path.join(tmpDir, 'codex-home'); seedCodexHomeSqlite(codexHome);
  const mockCdp = desktop({ onRpc: () => ({ result: {} }) }); t.after(async () => { await mockCdp.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });
  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'r'), codexHome, ...mockCdp.transport }); t.after(async () => adapter.close()); const deltas = [];
  adapter.onDelta((d) => deltas.push(d)); await adapter.ensureStarted();
  mockCdp.pushNotification('turn/started', { threadId: 'th-hb', turn: { id: 't-hb-live', status: 'inProgress' } });
  mockCdp.pushNotification('item/completed', { threadId: 'th-hb', turnId: 't-hb-live', item: { id: 'a-hb-live', type: 'agentMessage', text: hbRaw } });
  mockCdp.pushNotification('turn/completed', { threadId: 'th-hb', turn: { id: 't-hb-live', status: 'completed' } });
  const doneTurn = await pollUntil(() => deltas.find((d) => d.kind === 'codex_turn' && d.data?.phase === 'completed' && d.data?.threadId === 'th-hb'));
  equal(doneTurn.data.silentHeartbeat, true);
  const doneSum = deltas.filter((d) => d.kind === 'codex_summaries').flatMap((d) => d.data?.changed || []).filter((c) => c?.id === 'th-hb').pop();
  equal(doneSum?.unread, false); equal(doneSum?.silentHeartbeat, true);
});

test('Codex CDP client self-heals from tap_disposed/missing on rpc() and guards close() by ownerId', async (t) => {
  const mockCdp = desktop({ onRpc: (req) => { if (req.method === 'thread/read') return { result: { thread: { id: req.params.threadId, status: { type: 'idle' } } } }; return { result: { ok: true } }; } });
  t.after(async () => mockCdp.close()); const clientA = createCodexCdpClient({ ...mockCdp.transport }); t.after(async () => clientA.close());
  await clientA.ensureConnected(); mockCdp.mainVm.ctx.__agyCodexTap.dispose(); equal(mockCdp.mainVm.ctx.__agyCodexTap, undefined);
  const resAfterDispose = await clientA.rpc('thread/read', { threadId: 'th-heal', includeTurns: false }); equal(resAfterDispose.thread.id, 'th-heal');
  check(mockCdp.mainVm.ctx.__agyCodexTap && !mockCdp.mainVm.ctx.__agyCodexTap.disposed); const clientB = createCodexCdpClient({ ...mockCdp.transport });
  t.after(async () => clientB.close()); await clientB.ensureConnected(); const ownerB = mockCdp.mainVm.ctx.__agyCodexTap.ownerId;
  check(ownerB); await clientA.close(); equal(mockCdp.mainVm.ctx.__agyCodexTap?.ownerId, ownerB);
  equal(mockCdp.mainVm.ctx.__agyCodexTap?.disposed, false); const resB = await clientB.rpc('thread/read', { threadId: 'th-still-alive', includeTurns: false });
  equal(resB.thread.id, 'th-still-alive');
});
