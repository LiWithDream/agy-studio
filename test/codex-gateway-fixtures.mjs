import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { encodeClosePayload, encodeWsFrame } from '../remote/gateway/ws-codec.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const REPO_ROOT = path.resolve(__dirname, '..');

async function pollUntil(fn, { timeoutMs = 4000, intervalMs = 20, message = 'pollUntil timed out' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(message);
}

function decodeWsClientFrames(buf) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const b0 = buf[offset], b1 = buf[offset + 1], opcode = b0 & 0x0f, masked = Boolean(b1 & 0x80);
    let len = b1 & 0x7f, hdr = 2;
    if (len === 126) { if (offset + 4 > buf.length) break; len = buf.readUInt16BE(offset + 2); hdr = 4; }
    else if (len === 127) { if (offset + 10 > buf.length) break; len = Number(buf.readBigUInt64BE(offset + 2)); hdr = 10; }
    const maskBytes = masked ? 4 : 0;
    if (offset + hdr + maskBytes + len > buf.length) break;
    const payload = Buffer.from(buf.subarray(offset + hdr + maskBytes, offset + hdr + maskBytes + len));
    if (masked) { const mask = buf.subarray(offset + hdr, offset + hdr + 4); for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3]; }
    frames.push({ opcode, payload });
    offset += hdr + maskBytes + len;
  }
  return { frames, rest: buf.subarray(offset) };
}

function makeMockEl(props = {}) {
  const attrs = { ...(props.attrs || {}) };
  return {
    tagName: props.tagName || 'DIV', hidden: false, disabled: Boolean(props.disabled), isContentEditable: Boolean(props.isContentEditable),
    innerText: props.innerText ?? props.textContent ?? '', textContent: props.textContent ?? props.innerText ?? '', value: props.value ?? '', style: props.style || {},
    getAttribute: (k) => (k in attrs ? String(attrs[k]) : null),
    getClientRects: () => (props.hidden ? [] : [{ width: 100, height: 24 }]),
    closest: (sel) => (sel.includes('project-id') && attrs['data-app-action-sidebar-project-id'] ? { getAttribute: (k) => attrs[k] ?? null } : null),
    querySelector: (sel) => (props.hasOptions && /button|option|radio|checkbox|select/i.test(sel)) || (props.hasFreeText && /input|textarea|contenteditable/i.test(sel)) ? {} : null,
  };
}

function createTargetVm({ hasBridge = true, focused = true, uiState = null, onRpc = null } = {}) {
  const listeners = new Set(), viewMessages = [], dispatchedEvents = [], docListeners = new Map(), postedMessages = [];
  const state = uiState || {
    focused, visibilityState: 'visible',
    selectedSidebar: { rawThreadId: 'local:th-1', hostId: 'local', title: 'Alpha Thread', projectId: 'proj-1' },
    visibleResponseThreadId: 'th-1', visibleResponseTurnId: 'turn-0', composerPresent: true, draftText: '', effort: 'high', modelLabel: 'GPT-5.3-Codex', requestCards: [],
  };
  const doc = {
    hasFocus: () => Boolean(state.focused),
    get visibilityState() { return state.visibilityState || 'visible'; },
    addEventListener: (type, fn) => { if (!docListeners.has(type)) docListeners.set(type, new Set()); docListeners.get(type).add(fn); },
    removeEventListener: (type, fn) => { docListeners.get(type)?.delete(fn); },
    dispatchDocEvent: (type, ev = {}) => { for (const fn of Array.from(docListeners.get(type) || [])) { try { fn({ type, ...ev }); } catch {} } },
    querySelectorAll: (sel) => {
      if (sel.includes('data-app-action-sidebar-thread-selected')) {
        return state.selectedSidebar?.rawThreadId ? [makeMockEl({ attrs: {
          'data-app-action-sidebar-thread-selected': 'true', 'data-app-action-sidebar-thread-id': state.selectedSidebar.rawThreadId,
          'data-app-action-sidebar-thread-host-id': state.selectedSidebar.hostId || 'local', 'data-app-action-sidebar-thread-title': state.selectedSidebar.title || '',
          'data-app-action-sidebar-project-id': state.selectedSidebar.projectId || '',
        } })] : [];
      }
      if (sel === '[data-response-update-thread]') {
        const list = [];
        if (state.visibleResponseThreadId) list.push(makeMockEl({ attrs: { 'data-response-update-thread': state.visibleResponseThreadId, 'data-response-update-turn': state.visibleResponseTurnId || '' } }));
        if (state.hiddenResponseThreadId) list.push({ ...makeMockEl({ attrs: { 'data-response-update-thread': state.hiddenResponseThreadId, 'data-response-update-turn': 'turn-old' } }), getClientRects: () => [] });
        return list;
      }
      if (sel === '[data-response-update-turn]') return state.visibleResponseTurnId ? [makeMockEl({ attrs: { 'data-response-update-turn': state.visibleResponseTurnId } })] : [];
      if (sel.includes('[data-codex-composer][contenteditable="true"]')) return state.composerPresent ? [makeMockEl({ tagName: 'DIV', isContentEditable: true, innerText: state.draftText || '', textContent: state.draftText || '', attrs: { 'data-codex-composer': 'true', contenteditable: 'true' } })] : [];
      if (sel === '[data-codex-composer], [data-composer-input]') return state.composerPresent ? [makeMockEl({ attrs: { 'data-codex-composer': 'true' } })] : [];
      if (sel.includes('data-codex-composer-request')) return (state.requestCards || []).map((c) => makeMockEl({ attrs: { 'data-codex-composer-request': c.summary || 'Confirm?' }, textContent: c.summary || 'Confirm?', hasOptions: Boolean(c.hasOptions), hasFreeText: Boolean(c.hasFreeText) }));
      return [];
    },
    querySelector: (sel) => {
      if (sel.includes('data-app-action-sidebar-scroll')) return state.hasSidebar === false ? null : makeMockEl();
      if (sel.includes('data-codex-composer')) return state.composerPresent ? makeMockEl() : null;
      if (sel.includes('data-selected-reasoning-effort')) return state.effort ? makeMockEl({ attrs: { 'data-selected-reasoning-effort': state.effort } }) : null;
      if (sel.includes('data-composer-navigation-target="model"')) return state.modelLabel ? makeMockEl({ textContent: state.modelLabel }) : null;
      return null;
    },
  };
  const ctx = {
    // The manager stubs run outside the VM. Node 22 uses a realm-specific Symbol.dispose.
    Symbol, document: doc, location: { origin: 'app://-' }, MessageChannel: globalThis.MessageChannel, setTimeout, clearTimeout, console,
    MessageEvent: class MockMessageEvent { constructor(type, init = {}) { Object.assign(this, { type }, init); } },
    postMessage: (data, origin, transfer) => postedMessages.push({ data, origin, transfer }),
    addEventListener: (type, fn) => { if (type === 'message') listeners.add(fn); },
    removeEventListener: (type, fn) => { if (type === 'message') listeners.delete(fn); },
    dispatchEvent: (ev) => { dispatchedEvents.push(ev); if (ev?.type === 'message') for (const fn of Array.from(listeners)) { try { fn(ev); } catch {} } return true; },
  };
  ctx.window = ctx; ctx.globalThis = ctx;
  function dispatchWindowMessage(data) { for (const fn of Array.from(listeners)) { try { fn({ data }); } catch {} } }
  if (hasBridge) {
    ctx.electronBridge = {
      sendMessageFromView: (msg) => {
        viewMessages.push(msg);
        if (msg?.type === 'mcp-request' && msg.request && typeof onRpc === 'function') {
          Promise.resolve(onRpc(msg.request)).then((reply) => {
            if (reply && !reply.hang) dispatchWindowMessage({ type: 'mcp-response', hostId: 'local', message: { id: msg.request.id, ...reply } });
          }).catch((err) => dispatchWindowMessage({ type: 'mcp-response', hostId: 'local', message: { id: msg.request.id, error: { code: -32000, message: err?.message || 'mock_err' } } }));
        }
      },
    };
  }
  vm.createContext(ctx);
  return { ctx, state, viewMessages, dispatchedEvents, postedMessages, dispatchWindowMessage };
}

async function createMockCdpServer({ multiTarget = false, onRpc = null } = {}) {
  const rpcCalls = [];
  const mainVm = createTargetVm({
    hasBridge: true,
    focused: true,
    onRpc: async (req) => {
      rpcCalls.push({ method: req.method, params: req.params });
      return typeof onRpc === 'function' ? onRpc(req) : { result: {} };
    },
  });
  const auxVm = createTargetVm({ hasBridge: false, focused: false });

  const wsClients = new Set(), mainSockets = new Set(), targets = { port: 0 };
  const server = http.createServer((req, res) => {
    const pathname = String(req.url || '/').split('?')[0];
    if (pathname === '/json/version') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ Browser: 'Chrome/134.0 CodexDesktop', 'Protocol-Version': '1.3' })); return; }
    if (pathname === '/json/list') {
      const list = [{ id: 'blank-1', type: 'page', title: 'about:blank', url: 'about:blank', webSocketDebuggerUrl: `ws://127.0.0.1:${targets.port}/devtools/page/blank-1` }];
      if (multiTarget) list.push({ id: 'aux-1', type: 'page', title: 'Secondary Window', url: 'app://-/secondary.html', webSocketDebuggerUrl: `ws://127.0.0.1:${targets.port}/devtools/page/aux-1` });
      list.push({ id: 'main-1', type: 'page', title: 'Codex Desktop', url: 'app://-/index.html', webSocketDebuggerUrl: `ws://127.0.0.1:${targets.port}/devtools/page/main-1` });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(list));
      return;
    }
    res.writeHead(404); res.end('not_found');
  });

  server.on('upgrade', (req, socket) => {
    const pathname = String(req.url || '/').split('?')[0], isMain = !pathname.endsWith('/aux-1'), targetVm = isMain ? mainVm : auxVm;
    const accept = crypto.createHash('sha1').update(`${String(req.headers['sec-websocket-key'] || '')}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    wsClients.add(socket); if (isMain) mainSockets.add(socket);
    const sendCdp = (obj) => { if (!socket.destroyed && socket.writable) socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'))); };

    let buf = Buffer.alloc(0);
    socket.on('data', async (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const { frames, rest } = decodeWsClientFrames(buf); buf = rest;
      for (const frame of frames) {
        if (frame.opcode === 0x8) { try { socket.write(encodeWsFrame(0x8, encodeClosePayload(1000, 'close'))); } catch {} socket.end(); continue; }
        if (frame.opcode === 0x9) { socket.write(encodeWsFrame(0xA, frame.payload)); continue; }
        if (frame.opcode !== 0x1) continue;
        let msg; try { msg = JSON.parse(frame.payload.toString('utf8')); } catch { continue; }
        const { id, method, params = {} } = msg;
        if (method === 'Runtime.addBinding') {
          targetVm.ctx[params.name] = (payload) => sendCdp({ method: 'Runtime.bindingCalled', params: { name: params.name, payload: String(payload) } });
          sendCdp({ id, result: {} });
        } else if (method === 'Runtime.evaluate') {
          try {
            let val = vm.runInContext(String(params.expression || 'undefined'), targetVm.ctx);
            if (params.awaitPromise && val && typeof val.then === 'function') val = await val;
            const serialized = val === undefined ? undefined : JSON.parse(JSON.stringify(val));
            sendCdp({ id, result: { result: serialized === undefined ? { type: 'undefined' } : { type: typeof serialized, value: serialized } } });
          } catch (err) {
            sendCdp({ id, result: { exceptionDetails: { text: err?.message || 'eval_err', exception: { description: err?.message || 'eval_err' } } } });
          }
        } else sendCdp({ id, result: {} });
      }
    });
    socket.once('close', () => { wsClients.delete(socket); mainSockets.delete(socket); });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  targets.port = server.address().port;
  return {
    port: targets.port, mainVm, rpcCalls,
    pushNotification: (method, params = {}) => mainVm.dispatchWindowMessage({ type: 'mcp-notification', method, params }),
    pushServerRequest: (req) => mainVm.dispatchWindowMessage({ type: 'mcp-request', hostId: 'local', request: req }),
    pushAutoResolution: (payload) => mainVm.dispatchWindowMessage({ type: 'request-user-input-auto-resolution-changed', ...payload }),
    pushRawMessage: (data) => mainVm.dispatchWindowMessage(data),
    dropConnections: () => { for (const s of wsClients) { try { s.destroy(); } catch {} } wsClients.clear(); mainSockets.clear(); },
    close: async () => {
      for (const p of mainVm.postedMessages || []) { for (const tp of p.transfer || []) { try { tp?.close?.(); } catch {} } }
      for (const s of wsClients) { try { s.destroy(); } catch {} }
      wsClients.clear(); mainSockets.clear(); server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function seedCodexHomeSqlite(codexHome, { rolloutExtra = null } = {}) {
  fs.mkdirSync(codexHome, { recursive: true });
  const statePath = path.join(codexHome, 'state_5.sqlite');
  const histPath = path.join(codexHome, 'thread_history_1.sqlite');
  const stateDb = new DatabaseSync(statePath);
  try {
    stateDb.exec(`PRAGMA journal_mode = WAL;
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, metadata TEXT, position INTEGER, created_at_ms INTEGER, updated_at_ms INTEGER);
      CREATE TABLE project_roots (project_id TEXT, position INTEGER, path TEXT);
      CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, created_at_ms INTEGER, updated_at_ms INTEGER, recency_at INTEGER, recency_at_ms INTEGER, cwd TEXT, title TEXT, name TEXT, preview TEXT, first_user_message TEXT, archived INTEGER, is_pinned INTEGER, project_id TEXT, model TEXT, reasoning_effort TEXT, model_provider TEXT, thread_source TEXT, source TEXT, originator TEXT, git_branch TEXT, tokens_used INTEGER);
      CREATE TABLE thread_read_receipts (thread_id TEXT PRIMARY KEY, first_unread_turn TEXT, revision TEXT);`);
    const projRoot = path.join(codexHome, 'proj-alpha');
    fs.mkdirSync(projRoot, { recursive: true });
    stateDb.prepare('INSERT INTO projects (id, name, metadata, position, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?)').run('proj-1', 'Alpha Repo', '{}', 0, 1700000000000, 1700000010000);
    stateDb.prepare('INSERT INTO project_roots (project_id, position, path) VALUES (?, ?, ?)').run('proj-1', 0, projRoot);
    const rolloutMissingHist = rolloutExtra ? path.join(codexHome, 'sessions', 'rollout-fallback.jsonl') : '';
    if (rolloutMissingHist) { fs.mkdirSync(path.dirname(rolloutMissingHist), { recursive: true }); fs.writeFileSync(rolloutMissingHist, rolloutExtra.join('\n') + '\n', 'utf8'); }
    const insThread = stateDb.prepare('INSERT INTO threads (id, rollout_path, created_at, updated_at, created_at_ms, updated_at_ms, recency_at, recency_at_ms, cwd, title, name, preview, first_user_message, archived, is_pinned, project_id, model, reasoning_effort, model_provider, thread_source, source, originator, git_branch, tokens_used) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    insThread.run('th-1', '', 1700000000, 1700000020, 1700000000000, 1700000020000, 1700000020, 1700000020000, projRoot, 'Offline SQLite Title', 'Offline SQLite Title', 'Check schema parity', 'Check schema parity', 0, 0, 'proj-1', 'gpt-5.3-codex', 'high', 'openai', 'desktop', 'desktop', 'Codex Desktop', 'main', 320);
    if (rolloutMissingHist) insThread.run('th-rollout', rolloutMissingHist, 1700000001, 1700000030, 1700000001000, 1700000030000, 1700000030, 1700000030000, projRoot, 'Rollout Thread', 'Rollout Thread', 'JSONL fallback', 'JSONL fallback', 0, 0, null, 'gpt-5.3-codex', 'medium', 'openai', 'desktop', 'desktop', 'Codex Desktop', 'feat', 120);
    stateDb.prepare('INSERT INTO thread_read_receipts (thread_id, first_unread_turn, revision) VALUES (?, ?, ?)').run('th-1', 'turn-2', 'rev-9');
  } finally { stateDb.close(); }

  const histDb = new DatabaseSync(histPath);
  try {
    histDb.exec(`PRAGMA journal_mode = WAL;
      CREATE TABLE thread_turns (thread_id TEXT, turn_id TEXT, rollout_ordinal INTEGER, status TEXT, error_json TEXT, started_at INTEGER, completed_at INTEGER, duration_ms INTEGER, root_turn_id TEXT);
      CREATE TABLE thread_items (thread_id TEXT, turn_id TEXT, item_id TEXT, rollout_ordinal INTEGER, created_at_ms INTEGER, item_json TEXT, item_type TEXT, started_at_ms INTEGER, completed_at_ms INTEGER);`);
    const insTurn = histDb.prepare('INSERT INTO thread_turns (thread_id, turn_id, rollout_ordinal, status, error_json, started_at, completed_at, duration_ms, root_turn_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const insItem = histDb.prepare('INSERT INTO thread_items (thread_id, turn_id, item_id, rollout_ordinal, created_at_ms, item_json, item_type, started_at_ms, completed_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (let i = 1; i <= 3; i += 1) {
      insTurn.run('th-1', `turn-${i}`, i, 'completed', null, 1700000000 + i, 1700000001 + i, 500, `turn-${i}`);
      insItem.run('th-1', `turn-${i}`, `u-${i}`, i * 2 - 1, 1700000000000 + i * 10, JSON.stringify({ id: `u-${i}`, type: 'userMessage', content: [{ type: 'text', text: `User turn ${i}` }] }), 'userMessage', 1700000000000 + i, 1700000000001 + i);
      insItem.run('th-1', `turn-${i}`, `a-${i}`, i * 2, 1700000000005 + i * 10, JSON.stringify({ id: `a-${i}`, type: 'agentMessage', text: `Assistant reply ${i}` }), 'agentMessage', 1700000000002 + i, 1700000000005 + i);
    }
  } finally { histDb.close(); }

  fs.writeFileSync(path.join(codexHome, '.codex-global-state.json'), JSON.stringify({
    'pinned-thread-ids': ['th-1'], 'thread-project-assignments': { 'th-rollout': { projectId: 'proj-1', projectKind: 'local' } },
    'projectless-thread-ids': [], 'thread-workspace-root-hints': {},
  }), 'utf8');
  return { statePath, histPath };
}

export { __dirname, REPO_ROOT, pollUntil, decodeWsClientFrames, makeMockEl, createTargetVm, createMockCdpServer, seedCodexHomeSqlite };
