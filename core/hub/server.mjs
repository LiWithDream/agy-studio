/**
 * Private-Cloud Hub HTTP server and Bearer token manager (`tokens.json` mode 0o600).
 * Exposes authenticated memory, read-only graph, and verification ledger routes.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { getSafeCid } from '../shared/cid.mjs';
import { readJsonSafe, withFileLock, writeJsonAtomic } from '../shared/fs-atomic.mjs';
import {
  HUB_PROTOCOL_VERSION,
  HUB_SCOPES,
  MAX_HUB_BODY_BYTES,
  hashHubToken,
  normalizeDeviceId,
  normalizeProjectId,
  validateAnchorHandoffPayload,
  validateGraphQueryParams,
  validateHistoryIngestBatch,
  validateHistoryReadParams,
  validateHistorySearchParams,
  validateLedgerQuery,
  validateLedgerRecord,
  verifyHubToken,
} from '../shared/hub-protocol.mjs';
import { sanitizeInline } from '../shared/sanitize.mjs';
import { createHubGraphService } from './graph-service.mjs';
import { createHubMemoryStore } from './memory-store.mjs';

const VALID_SCOPE_SET = new Set(HUB_SCOPES);

function resolveTokenOpts(arg1, arg2) {
  if (typeof arg1 === 'string') return { dataDir: arg1, ...(arg2 || {}) };
  return arg1 && typeof arg1 === 'object' ? arg1 : {};
}

function readTokenRecords(tokensPath) {
  const raw = readJsonSafe(tokensPath, null);
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.tokens)) return [];
  return raw.tokens.filter(
    (item) =>
      item && typeof item === 'object' &&
      typeof item.tokenHash === 'string' && item.tokenHash &&
      typeof item.deviceId === 'string' && Array.isArray(item.scopes)
  );
}

function writeTokenRecords(tokensPath, tokens) {
  writeJsonAtomic(tokensPath, { version: 1, tokens }, { mode: 0o600, dirMode: 0o700, enforceMode: true });
}

export function createHubTokenEntry(arg1, arg2) {
  const { dataDir, deviceId: rawDeviceId, scopes, label = '', nowFn = () => Date.now() } = resolveTokenOpts(arg1, arg2);
  if (typeof dataDir !== 'string' || !dataDir.trim()) throw new Error('invalid_data_dir');
  const deviceId = normalizeDeviceId(rawDeviceId, { allowWildcard: true });
  if (!deviceId) throw new Error('invalid_device_id');

  const scopeList = scopes === undefined ? [...HUB_SCOPES] : scopes;
  if (!Array.isArray(scopeList)) throw new Error('invalid_scopes');
  const cleanScopes = [];
  for (const s of scopeList) {
    const clean = typeof s === 'string' ? s.trim() : '';
    if (!VALID_SCOPE_SET.has(clean)) throw new Error(`invalid_scope:${clean}`);
    if (!cleanScopes.includes(clean)) cleanScopes.push(clean);
  }

  const tokensPath = path.join(dataDir, 'tokens.json');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  const tokenId = `tok_${crypto.randomBytes(6).toString('hex')}`;
  const token = `agyhub_${crypto.randomBytes(24).toString('base64url')}`;
  const tokenHash = hashHubToken(token);
  const createdAt = typeof nowFn === 'function' ? nowFn() : Date.now();
  const cleanLabel = label ? sanitizeInline(label, 64) : '';

  const lockRes = withFileLock(tokensPath, () => {
    const existing = readTokenRecords(tokensPath);
    existing.push({ id: tokenId, tokenHash, deviceId, scopes: cleanScopes, label: cleanLabel, createdAt });
    writeTokenRecords(tokensPath, existing);
  });
  if (!lockRes.ok) throw new Error(lockRes.error || 'token_lock_failed');

  return { id: tokenId, tokenId, deviceId, scopes: cleanScopes, label: cleanLabel, createdAt, token };
}

export function listHubTokens(arg1) {
  const { dataDir } = resolveTokenOpts(arg1);
  if (typeof dataDir !== 'string' || !dataDir.trim()) return [];
  return readTokenRecords(path.join(dataDir, 'tokens.json')).map((entry) => ({
    id: entry.id || '',
    tokenId: entry.id || '',
    deviceId: entry.deviceId,
    scopes: [...entry.scopes],
    label: entry.label || '',
    createdAt: entry.createdAt ?? null,
  }));
}

export function revokeHubToken(arg1, arg2) {
  const { dataDir, tokenId, id, deviceId, token } = resolveTokenOpts(arg1, arg2);
  if (typeof dataDir !== 'string' || !dataDir.trim()) throw new Error('invalid_data_dir');
  const targetId = tokenId || id || '';
  const targetHash = token ? hashHubToken(token) : '';
  const tokensPath = path.join(dataDir, 'tokens.json');
  if (!fs.existsSync(tokensPath)) return { ok: true, revoked: 0, remaining: 0 };

  const lockRes = withFileLock(tokensPath, () => {
    const existing = readTokenRecords(tokensPath);
    const next = existing.filter((entry) => {
      if (targetId && entry.id === targetId) return false;
      if (targetHash && entry.tokenHash === targetHash) return false;
      if (!targetId && !targetHash && deviceId && entry.deviceId === deviceId) return false;
      return true;
    });
    const revoked = existing.length - next.length;
    if (revoked > 0) writeTokenRecords(tokensPath, next);
    return { ok: true, revoked, remaining: next.length };
  });
  if (!lockRes.ok) throw new Error(lockRes.error || 'token_lock_failed');
  return lockRes.value;
}

function sendJson(res, statusCode, payload, { closeConnection = false, headers = null, req = null } = {}) {
  const body = JSON.stringify(payload);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (headers) {
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  }
  res.setHeader('Content-Length', Buffer.byteLength(body, 'utf8'));

  if (closeConnection || statusCode === 413) {
    res.setHeader('Connection', 'close');
    res.end(body, () => {
      const sock = res.socket || req?.socket;
      const destroyBoth = () => {
        try { req?.destroy?.(); } catch {}
        try { if (sock && !sock.destroyed) sock.destroy(); } catch {}
      };
      if (!sock || sock.destroyed) { destroyBoth(); return; }
      const timer = setTimeout(destroyBoth, 100);
      timer.unref?.();
      sock.once('close', () => clearTimeout(timer));
      sock.once('end', () => { clearTimeout(timer); destroyBoth(); });
      try { sock.end(); } catch { clearTimeout(timer); destroyBoth(); }
    });
    return;
  }
  res.end(body);
}

function readJsonBody(req, maxBytes = MAX_HUB_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers?.['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.pause();
      const err = new Error('payload_too_large');
      err.statusCode = 413;
      reject(err);
      return;
    }

    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (message, statusCode) => {
      if (settled) return;
      settled = true;
      const err = new Error(message);
      err.statusCode = statusCode;
      reject(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) { req.pause(); fail('payload_too_large', 413); return; }
      chunks.push(chunk);
    });
    req.once('error', () => fail('request_stream_error', 400));
    req.once('aborted', () => fail('request_aborted', 400));
    req.once('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks, total).toString('utf8').trim();
      if (!raw) { resolve({}); return; }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('invalid_json_object');
          err.statusCode = 400;
          reject(err);
          return;
        }
        resolve(parsed);
      } catch {
        const err = new Error('invalid_json');
        err.statusCode = 400;
        reject(err);
      }
    });
  });
}

function authenticateRequest(req, tokensPath) {
  const match = /^Bearer\s+(\S+)$/i.exec(String(req.headers?.authorization || '').trim());
  if (!match) return { ok: false, statusCode: 401, error: 'unauthorized' };
  const presented = match[1];
  for (const entry of readTokenRecords(tokensPath)) {
    if (verifyHubToken(presented, entry.tokenHash)) return { ok: true, token: entry };
  }
  return { ok: false, statusCode: 401, error: 'invalid_token' };
}

function pickQueryParams(sp, keys, { ints = [], bools = [] } = {}) {
  const out = {};
  const intSet = new Set(ints);
  const boolSet = new Set(bools);
  for (const k of keys) {
    if (!sp.has(k)) continue;
    const raw = sp.get(k);
    if (intSet.has(k)) out[k] = Number(raw);
    else if (boolSet.has(k)) out[k] = raw !== 'false' && raw !== '0';
    else out[k] = raw;
  }
  return out;
}

export async function createHubServer({
  dataDir,
  memoryStore: externalMemoryStore = null,
  graphService: externalGraphService = null,
  host = '127.0.0.1',
  port = 0,
  listen = true,
  runner,
  nowFn = () => Date.now(),
} = {}) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) throw new Error('invalid_data_dir');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const tokensPath = path.join(dataDir, 'tokens.json');
  const now = typeof nowFn === 'function' ? nowFn : () => Date.now();
  const memoryStore = externalMemoryStore || createHubMemoryStore({ dataDir, nowFn: now });
  const graphService = externalGraphService || createHubGraphService({ dataDir, runner, nowFn: now });

  function readAnchorLeaseRoute(res, rawProjectId, rawConversationId) {
    const projectId = normalizeProjectId(rawProjectId);
    if (!projectId) return sendJson(res, 400, { ok: false, error: 'invalid_project_id' });
    const conversationId = getSafeCid(rawConversationId);
    if (!conversationId) return sendJson(res, 400, { ok: false, error: 'invalid_conversation_id' });
    return sendJson(res, 200, memoryStore.getAnchorLease({ projectId, conversationId }));
  }

  async function readPayload(req, sp, method, querySpec) {
    const payload = method === 'POST' ? await readJsonBody(req) : pickQueryParams(sp, querySpec.keys, querySpec);
    if (querySpec?.stripEmptyDevice && payload.deviceId === '') delete payload.deviceId;
    return payload;
  }

  function runValidated(res, validator, payload, onValid) {
    const valid = validator(payload);
    if (!valid.ok) return sendJson(res, 400, { ok: false, error: valid.error });
    return onValid(valid.value);
  }

  const routes = new Map([
    ['/memory/ingest', {
      methods: ['POST'], scope: 'memory:write',
      handler: async (req, res, tokenEntry) => runValidated(res, validateHistoryIngestBatch, await readJsonBody(req), (v) => {
        if (tokenEntry.deviceId !== '*' && tokenEntry.deviceId !== v.deviceId) return sendJson(res, 403, { ok: false, error: 'device_mismatch' });
        return sendJson(res, 200, memoryStore.ingestHistoryBatch(v, { now: now() }));
      }),
    }],
    ['/memory/search', {
      methods: ['GET', 'POST'], scope: 'memory:read',
      handler: async (req, res, _t, sp, m) => runValidated(
        res, validateHistorySearchParams,
        await readPayload(req, sp, m, { keys: ['projectId', 'deviceId', 'kind', 'query', 'limit', 'offset', 'recencyDecay'], ints: ['limit', 'offset'], bools: ['recencyDecay'], stripEmptyDevice: true }),
        (v) => sendJson(res, 200, memoryStore.searchHistory(v, { now: now() }))
      ),
    }],
    ['/memory/read', {
      methods: ['GET', 'POST'], scope: 'memory:read',
      handler: async (req, res, _t, sp, m) => runValidated(
        res, validateHistoryReadParams,
        await readPayload(req, sp, m, { keys: ['projectId', 'conversationId', 'deviceId', 'step', 'limit'], ints: ['step', 'limit'], stripEmptyDevice: true }),
        (v) => sendJson(res, 200, memoryStore.readHistory(v))
      ),
    }],
    ['/memory/anchors', {
      methods: ['GET'], scope: 'memory:read',
      handler: async (_req, res, _t, sp) => readAnchorLeaseRoute(res, sp.get('projectId'), sp.get('conversationId')),
    }],
    ['/memory/anchors/get', {
      methods: ['POST'], scope: 'memory:read',
      handler: async (req, res) => { const b = await readJsonBody(req); return readAnchorLeaseRoute(res, b.projectId, b.conversationId); },
    }],
    ['/memory/anchors/handoff', {
      methods: ['POST'], scope: 'memory:write',
      handler: async (req, res, tokenEntry) => runValidated(res, validateAnchorHandoffPayload, await readJsonBody(req), (v) => {
        if (tokenEntry.deviceId !== '*' && tokenEntry.deviceId !== v.toDeviceId) return sendJson(res, 403, { ok: false, error: 'device_mismatch' });
        const result = memoryStore.handoffAnchorLease(v, { now: now() });
        return sendJson(res, result.ok ? 200 : 409, result);
      }),
    }],
    ['/graph/repos', {
      methods: ['GET'], scope: 'graph:read',
      handler: async (_req, res) => sendJson(res, 200, { ok: true, repos: graphService.listRepos() }),
    }],
    ['/graph/query', {
      methods: ['POST'], scope: 'graph:read',
      handler: async (req, res) => runValidated(res, validateGraphQueryParams, await readJsonBody(req), async (v) => {
        const result = await graphService.queryGraph(v);
        return sendJson(res, result.ok ? 200 : (result.statusCode || 500), result);
      }),
    }],
    ['/ledger/record', {
      methods: ['POST'], scope: 'ledger:write',
      handler: async (req, res, tokenEntry) => runValidated(res, validateLedgerRecord, await readJsonBody(req), (v) => {
        if (tokenEntry.deviceId !== '*' && tokenEntry.deviceId !== v.deviceId) return sendJson(res, 403, { ok: false, error: 'device_mismatch' });
        return sendJson(res, 200, memoryStore.recordVerification(v, { now: now() }));
      }),
    }],
    ['/ledger/query', {
      methods: ['GET', 'POST'], scope: 'ledger:read',
      handler: async (req, res, _t, sp, m) => runValidated(
        res, validateLedgerQuery,
        await readPayload(req, sp, m, { keys: ['projectId', 'commitSha', 'platform', 'limit'], ints: ['limit'] }),
        (v) => sendJson(res, 200, memoryStore.queryVerifications(v))
      ),
    }],
  ]);

  async function handleRequest(req, res) {
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      return sendJson(res, 400, { ok: false, error: 'invalid_url' });
    }
    const { pathname, searchParams } = parsedUrl;
    const method = String(req.method || 'GET').toUpperCase();

    if (pathname === '/health') {
      if (method !== 'GET') {
        return sendJson(res, 405, { ok: false, error: 'method_not_allowed' }, { headers: { Allow: 'GET' } });
      }
      return sendJson(res, 200, { ok: true, version: HUB_PROTOCOL_VERSION, capabilities: ['memory', 'graph', 'ledger'] });
    }

    const auth = authenticateRequest(req, tokensPath);
    if (!auth.ok) return sendJson(res, auth.statusCode, { ok: false, error: auth.error });

    const route = routes.get(pathname);
    if (!route) return sendJson(res, 404, { ok: false, error: 'not_found' });
    if (!route.methods.includes(method)) {
      return sendJson(res, 405, { ok: false, error: 'method_not_allowed' }, { headers: { Allow: route.methods.join(', ') } });
    }
    if (!Array.isArray(auth.token.scopes) || !auth.token.scopes.includes(route.scope)) {
      return sendJson(res, 403, { ok: false, error: 'forbidden_scope' });
    }
    return route.handler(req, res, auth.token, searchParams, method);
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      if (res.headersSent) { try { res.destroy(err); } catch {} return; }
      const status = err?.statusCode === 413 ? 413 : (err?.statusCode === 400 ? 400 : 500);
      sendJson(res, status, { ok: false, error: err?.statusCode ? err.message : 'internal_error' }, { closeConnection: status === 413, req });
    });
  });

  let boundPort = null;
  let closed = false;

  async function listenServer(listenPort = port, listenHost = host) {
    if (closed) throw new Error('hub_server_closed');
    if (boundPort !== null) return { port: boundPort, host: listenHost };
    await new Promise((resolve, reject) => {
      const onError = (err) => reject(err);
      server.once('error', onError);
      server.listen(listenPort, listenHost, () => { server.off('error', onError); resolve(); });
    });
    const addr = server.address();
    boundPort = addr && typeof addr === 'object' ? addr.port : listenPort;
    return { port: boundPort, host: listenHost };
  }

  async function close() {
    if (closed) return;
    closed = true;
    try {
      if (server.listening) {
        await new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); });
      }
    } finally {
      try { memoryStore?.close?.(); } catch {}
    }
  }

  if (listen) {
    try {
      await listenServer(port, host);
    } catch (err) {
      await close();
      throw err;
    }
  }

  return {
    server,
    host,
    get port() { return boundPort; },
    get url() { return boundPort === null ? '' : `http://${host}:${boundPort}`; },
    memoryStore,
    graphService,
    listen: listenServer,
    close,
  };
}
