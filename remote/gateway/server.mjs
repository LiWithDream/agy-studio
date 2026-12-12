/**
 * MAGA Remote Gateway — HTTP + WebSocket Gateway Entrypoint
 * Uses loopback by default or an explicitly configured private interface behind a trusted reverse proxy.
 * Zero third-party dependencies (Node >= 22 built-ins only).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { getDownloadLimitBytes } from '../shared/protocol.mjs';

import { createCodexAdapter } from './codex-adapter.mjs';
import { createCompanionRpcBridge } from './companion-rpc.mjs';
import { createAuditLogger } from './audit.mjs';
import { createAuthManager } from './auth.mjs';
import {
  MAX_TICKETS_PER_DEVICE,
  getRemotePaths,
  loadRemoteConfig,
  removeGatewayPid,
  writeGatewayPid,
} from './config.mjs';
import {
  applySecurityHeaders,
  createTransportGuard,
  resolveStaticFile,
} from './transport.mjs';
import { createUdsClient } from './uds-client.mjs';
import { createWsServer } from './ws-server.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PWA_DIST_DIR = path.resolve(__dirname, '..', 'pwa', 'dist');
const MAX_JSON_BODY_BYTES = 16 * 1024;
const ANDROID_APK_FILENAME = 'AGY-Studio-Remote.apk';
const ANDROID_META_FILENAME = 'android-latest.json';
const MAX_FILE_TICKETS = 128;
const DEFAULT_FILE_TICKET_TTL_MS = 60 * 1000;
const ACTIVE_DOWNLOAD_MIME_RE = /^(?:text\/html|image\/svg\+xml|(?:text|application)\/(?:javascript|ecmascript|xml)|application\/xhtml\+xml)/i;
const ACTIVE_DOWNLOAD_EXT_RE = /\.(?:html?|svg|m?js|xml|xhtml)$/i;
const SAFE_INLINE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

function createFileTicketStore(now = Date.now) {
  const map = new Map();
  const prune = () => {
    const t = now();
    for (const [k, v] of map) {
      if (!v || t >= v.expiresAt) map.delete(k);
    }
  };
  return {
    countForDevice(deviceId) {
      prune();
      if (!deviceId) return 0;
      let count = 0;
      for (const v of map.values()) {
        if (v.deviceId === deviceId) count += 1;
      }
      return count;
    },
    issue(kind, payload, ttlMs = DEFAULT_FILE_TICKET_TTL_MS) {
      prune();
      if (payload?.deviceId) {
        let devCount = 0;
        for (const v of map.values()) {
          if (v.deviceId === payload.deviceId) devCount += 1;
        }
        if (devCount >= MAX_TICKETS_PER_DEVICE) return '';
      }
      while (map.size >= MAX_FILE_TICKETS) {
        const oldest = map.keys().next().value;
        if (!oldest) break;
        map.delete(oldest);
      }
      const ticket = crypto.randomBytes(24).toString('base64url');
      map.set(ticket, { ...payload, kind, expiresAt: now() + ttlMs });
      return ticket;
    },
    peek(ticket, kind) {
      prune();
      const key = typeof ticket === 'string' ? ticket.trim() : '';
      if (!key) return null;
      const entry = map.get(key) || null;
      if (!entry || entry.kind !== kind || now() >= entry.expiresAt) return null;
      return entry;
    },
    consume(ticket, kind) {
      const entry = this.peek(ticket, kind);
      if (entry) map.delete(String(ticket).trim());
      return entry;
    },
    claim(ticket, kind, { shared = false } = {}) {
      const entry = this.peek(ticket, kind);
      if (!entry || entry.inFlight) return null;
      if (shared) {
        entry.activeShared = (entry.activeShared || 0) + 1;
        return entry;
      }
      if ((entry.activeShared || 0) > 0) return null;
      entry.inFlight = true;
      return entry;
    },
    release(ticket, { shared = false } = {}) {
      const key = typeof ticket === 'string' ? ticket.trim() : '';
      const entry = key ? map.get(key) : null;
      if (!entry) return;
      if (shared) {
        entry.activeShared = Math.max(0, (entry.activeShared || 0) - 1);
      } else {
        entry.inFlight = false;
      }
    },
    clear() {
      map.clear();
    },
  };
}

function parseByteRange(rangeHeader, totalSize) {
  if (!rangeHeader || typeof rangeHeader !== 'string') return null;
  const trimmed = rangeHeader.trim();
  if (!trimmed) return null;
  const m = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!m) return { unsatisfiable: true };
  if (totalSize <= 0) return { unsatisfiable: true };
  const [, rawStart, rawEnd] = m;
  if (!rawStart && !rawEnd) return { unsatisfiable: true };
  let start;
  let end;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isInteger(suffix) || suffix <= 0) return { unsatisfiable: true };
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : totalSize - 1;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= totalSize || start > end) {
      return { unsatisfiable: true };
    }
    end = Math.min(end, totalSize - 1);
  }
  return { start, end, unsatisfiable: false };
}

function formatContentDisposition(fileName, disposition = 'attachment') {
  const raw = String(fileName || 'download.bin').replace(/[\r\n"]/g, '_');
  const ascii = raw.replace(/[^\x20-\x7e]/g, '_') || 'download.bin';
  const encoded = encodeURIComponent(raw).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const disp = disposition === 'inline' ? 'inline' : 'attachment';
  return `${disp}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function publishUniqueUploadFile(tmpPath, destPath) {
  const dir = path.dirname(destPath);
  const ext = path.extname(destPath);
  const stem = path.basename(destPath, ext);
  for (let i = 0; i < 8; i += 1) {
    const candidateName = i === 0 ? path.basename(destPath) : `${stem.slice(0, Math.max(1, 108 - ext.length))}_${crypto.randomBytes(3).toString('hex')}${ext}`;
    const candidatePath = path.join(dir, candidateName);
    try {
      fs.linkSync(tmpPath, candidatePath);
      try {
        fs.unlinkSync(tmpPath);
      } catch {}
      return { destPath: candidatePath, fileName: candidateName };
    } catch (err) {
      if (err?.code === 'EEXIST') continue;
      if (err?.code === 'EXDEV' || err?.code === 'EPERM' || err?.code === 'ENOSYS') {
        if (!fs.existsSync(candidatePath)) {
          fs.renameSync(tmpPath, candidatePath);
          return { destPath: candidatePath, fileName: candidateName };
        }
        continue;
      }
      throw err;
    }
  }
  throw Object.assign(new Error('upload_name_conflict'), { status: 409 });
}

function streamRequestToFile(req, destPath, maxBytes) {
  return new Promise((resolve, reject) => {
    const declaredLen = Number(req.headers?.['content-length']);
    if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
      req.pause();
      reject(Object.assign(new Error('file_too_large'), { status: 413 }));
      return;
    }
    const tmpPath = `${destPath}.tmp.${crypto.randomBytes(6).toString('hex')}`;
    const ws = fs.createWriteStream(tmpPath, { flags: 'wx', mode: 0o600 });
    let bytes = 0;
    let settled = false;
    let publishedOk = false;

    const cleanupTmp = () => {
      if (publishedOk) return;
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {}
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      try {
        ws.destroy();
      } catch {}
      cleanupTmp();
      reject(err);
    };

    ws.once('open', () => {
      if (settled) {
        try {
          ws.destroy();
        } catch {}
        cleanupTmp();
      }
    });
    ws.once('close', () => {
      if (settled) cleanupTmp();
    });
    ws.on('error', fail);
    req.on('error', fail);
    req.on('aborted', () => fail(Object.assign(new Error('upload_aborted'), { status: 400 })));

    req.on('data', (chunk) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > maxBytes) {
        req.pause();
        fail(Object.assign(new Error('file_too_large'), { status: 413 }));
        return;
      }
      if (!ws.write(chunk)) {
        req.pause();
        ws.once('drain', () => {
          if (!settled) req.resume();
        });
      }
    });

    req.once('end', () => {
      if (settled) return;
      if (bytes <= 0) {
        fail(Object.assign(new Error('empty_upload'), { status: 400 }));
        return;
      }
      ws.end();
    });

    ws.once('finish', () => {
      if (settled) return;
      try {
        const published = publishUniqueUploadFile(tmpPath, destPath);
        publishedOk = true;
        settled = true;
        resolve({ bytes, destPath: published.destPath, fileName: published.fileName });
      } catch (err) {
        fail(err);
      }
    });
  });
}

function readAndroidLatestInfo(remoteDir) {
  try {
    const metaPath = path.join(remoteDir, ANDROID_META_FILENAME);
    const apkPath = path.join(remoteDir, ANDROID_APK_FILENAME);
    if (!fs.existsSync(metaPath) || !fs.existsSync(apkPath)) return null;
    const metaStat = fs.lstatSync(metaPath);
    const apkStat = fs.lstatSync(apkPath);
    if (!metaStat.isFile() || metaStat.isSymbolicLink() || !apkStat.isFile() || apkStat.isSymbolicLink()) {
      return null;
    }
    const raw = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const versionCode = Number(raw?.versionCode);
    const versionName = typeof raw?.versionName === 'string' ? raw.versionName.trim().slice(0, 32) : '';
    const sha256 =
      typeof raw?.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(raw.sha256) ? raw.sha256.toLowerCase() : '';
    if (!Number.isInteger(versionCode) || versionCode <= 0 || !versionName || !sha256) return null;
    if (Number(raw?.bytes) !== apkStat.size) return null;
    return {
      versionCode,
      versionName,
      filename: ANDROID_APK_FILENAME,
      bytes: apkStat.size,
      sha256,
      builtAt: typeof raw?.builtAt === 'string' ? raw.builtAt : '',
      apkPath,
    };
  } catch {
    return null;
  }
}

function sendJson(res, status, data, { closeConnection = false, req = null } = {}) {
  applySecurityHeaders(res);
  const body = JSON.stringify(data);
  const shouldClose = Boolean(closeConnection || status === 413);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', Buffer.byteLength(body, 'utf8'));
  if (shouldClose) {
    res.setHeader('Connection', 'close');
    res.end(body, () => {
      const sock = res.socket || req?.socket;
      const destroyBoth = () => {
        try {
          req?.destroy?.();
        } catch {}
        try {
          if (sock && !sock.destroyed) sock.destroy();
        } catch {}
      };
      if (!sock || sock.destroyed) {
        destroyBoth();
        return;
      }
      const timer = setTimeout(destroyBoth, 100);
      timer.unref?.();
      sock.once('close', () => clearTimeout(timer));
      sock.once('end', () => {
        clearTimeout(timer);
        destroyBoth();
      });
      try {
        sock.end();
      } catch {
        clearTimeout(timer);
        destroyBoth();
      }
    });
    return;
  }
  res.end(body);
}

function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const declaredLen = Number(req.headers?.['content-length']);
    if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
      req.pause();
      const err = new Error('payload_too_large');
      err.status = 413;
      reject(err);
      return;
    }
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        req.pause();
        const err = new Error('payload_too_large');
        err.status = 413;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });

    req.once('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks, total).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('invalid_json_object');
          err.status = 400;
          reject(err);
          return;
        }
        resolve(parsed);
      } catch {
        const err = new Error('invalid_json');
        err.status = 400;
        reject(err);
      }
    });

    req.once('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

export async function createGatewayServer(options = {}) {
  const {
    remoteDir = null,
    sockPath = null,
    pwaDistDir = DEFAULT_PWA_DIST_DIR,
    config: configOverrides = {},
    port: portOverride = undefined,
    host: hostOverride = undefined,
    udsClient: injectedUdsClient = null,
    codexAdapter: injectedCodexAdapter = null,
    udsWriteToken = undefined,
    jwks = null,
    jwksFetcher = null,
    requireWsOrigin = undefined,
    helloTimeoutMs = 5000,
    tapDeactivateDelayMs = 30_000,
    pingIntervalMs = 25_000,
    revocationCheckMs = 2000,
    maxWriteBufferBytes = 1024 * 1024,
    maxWritesPerMinute = undefined,
    maxConcurrentWrites = undefined,
    idempotencyTtlMs = undefined,
    now = Date.now,
    writePid = true,
    enableCompanionSocket = true,
  } = options;

  const mergedOverrides = { ...(configOverrides || {}) };
  if (portOverride !== undefined) mergedOverrides.port = portOverride;
  if (hostOverride !== undefined) mergedOverrides.host = hostOverride;

  const config = loadRemoteConfig({ remoteDir, overrides: mergedOverrides });

  const paths = getRemotePaths(remoteDir, sockPath);
  const audit = createAuditLogger({ remoteDir: paths.remoteDir, auditFile: paths.auditFile, now });
  const ownsUdsClient = !injectedUdsClient;
  const udsClient =
    injectedUdsClient ||
    createUdsClient({
      sockPath: paths.sockPath,
      udsWriteToken: udsWriteToken !== undefined ? udsWriteToken : process.env.MAGA_REMOTE_UDS_TOKEN || '',
      autoConnect: true,
    });

  async function queryBridgeHealth({ fresh = false } = {}) {
    try {
      return await udsClient.request(
        'bridge.health',
        fresh ? { fresh: true } : {},
        { timeoutMs: fresh ? 6000 : 5000 }
      );
    } catch {
      return null;
    }
  }

  const auth = createAuthManager({
    remoteDir: paths.remoteDir,
    audit,
    getHealth: () => queryBridgeHealth({ fresh: true }),
    now,
  });

  let boundPort = config.port;
  const effectiveRequireWsOrigin = requireWsOrigin !== undefined ? Boolean(requireWsOrigin) : config.transport !== 'loopback';
  const transportGuard = createTransportGuard({
    config,
    boundPort,
    jwks,
    jwksFetcher,
    requireWsOrigin: effectiveRequireWsOrigin,
    now,
  });

  const fileTickets = createFileTicketStore(now);
  let wsServer = null;
  const companionBridge = enableCompanionSocket
    ? createCompanionRpcBridge({
        sockPath: paths.companionSockPath,
        getClients: () => wsServer?.getCompanionClients?.() || [],
        audit,
        now,
      })
    : null;

  const ownsCodexAdapter = !injectedCodexAdapter && config.codex?.enabled !== false;
  const codexAdapter = injectedCodexAdapter || (config.codex?.enabled !== false
    ? createCodexAdapter({ remoteDir: paths.remoteDir, config: config.codex, audit, now })
    : null);
  if (ownsCodexAdapter && config.codex?.autoStart) {
    codexAdapter.ensureStarted().catch(() => {});
  }

  wsServer = createWsServer({
    remoteDir: paths.remoteDir,
    transportGuard,
    auth,
    udsClient,
    codexAdapter,
    audit,
    fileTickets,
    companionBridge,
    helloTimeoutMs,
    tapDeactivateDelayMs,
    pingIntervalMs,
    revocationCheckMs,
    maxWriteBufferBytes,
    ...(maxWritesPerMinute !== undefined ? { maxWritesPerMinute } : {}),
    ...(maxConcurrentWrites !== undefined ? { maxConcurrentWrites } : {}),
    ...(idempotencyTtlMs !== undefined ? { idempotencyTtlMs } : {}),
    now,
    getActivePort: () => boundPort,
  });

  const server = http.createServer(async (req, res) => {
    try {
      const check = await transportGuard.verifyHttp(req, { activePort: boundPort });
      if (!check.ok) {
        audit.append('http_access_denied', {
          error: check.error,
          method: req.method,
          url: String(req.url || '/').split('?')[0],
          remoteAddr: req.socket?.remoteAddress,
        });
        sendJson(res, check.status || 403, { ok: false, error: check.error });
        return;
      }

      const clientKey = transportGuard.getClientKey(req, check.edge);
      const rawReqPath = String(req.url || '/').split('?')[0];
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const method = String(req.method || 'GET').toUpperCase();

      if (url.pathname === '/api/health') {
        if (method !== 'GET') {
          sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          return;
        }
        const health = await queryBridgeHealth();
        sendJson(res, 200, {
          ok: true,
          protocol: 'maga-remote/1',
          transport: config.transport,
          hostAttached: Boolean(health?.hostAttached),
          capabilities: health?.capabilities || {},
          globalPreset: health?.globalPreset ?? null,
          gatewayFingerprint: auth.gatewayFingerprint,
          codex: codexAdapter ? codexAdapter.getStatus() : { state: 'disabled' },
        });
        return;
      }

      if (url.pathname === '/api/auth/challenge') {
        if (method !== 'GET') {
          sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          return;
        }
        const challenge = auth.issueChallenge(clientKey);
        if (!challenge.ok) {
          sendJson(res, challenge.status || 429, {
            ok: false,
            error: challenge.error,
            retryAfterSec: challenge.retryAfterSec,
          });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          nonce: challenge.nonce,
          expiresAt: challenge.expiresAt,
        });
        return;
      }

      if (url.pathname === '/api/pair/complete') {
        if (method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          return;
        }
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          sendJson(
            res,
            err?.status || 400,
            { ok: false, error: err?.message || 'invalid_body' },
            { closeConnection: err?.status === 413, req }
          );
          return;
        }
        const result = await auth.completePairing(body, { clientKey, config });
        if (!result.ok) {
          sendJson(res, result.status || 400, {
            ok: false,
            error: result.error,
            ...(result.retryAfterSec ? { retryAfterSec: result.retryAfterSec } : {}),
          });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          deviceId: result.deviceId,
          role: result.role,
          gatewayFingerprint: result.gatewayFingerprint,
        });
        return;
      }

      if (url.pathname === '/api/android/latest') {
        if (method !== 'GET') {
          sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          return;
        }
        const info = readAndroidLatestInfo(paths.remoteDir);
        if (!info) {
          sendJson(res, 200, { ok: true, available: false });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          available: true,
          versionCode: info.versionCode,
          versionName: info.versionName,
          filename: info.filename,
          bytes: info.bytes,
          sha256: info.sha256,
          builtAt: info.builtAt,
          downloadPath: '/api/android/apk',
        });
        return;
      }

      if (url.pathname === '/api/android/apk') {
        if (method !== 'GET' && method !== 'HEAD') {
          sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          return;
        }
        const info = readAndroidLatestInfo(paths.remoteDir);
        if (!info) {
          sendJson(res, 404, { ok: false, error: 'apk_not_available' });
          return;
        }
        applySecurityHeaders(res);
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/vnd.android.package-archive');
        res.setHeader('Content-Disposition', `attachment; filename="${info.filename}"`);
        res.setHeader('Content-Length', info.bytes);
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-APK-SHA256', info.sha256);
        if (method === 'HEAD') {
          res.end();
          return;
        }
        const apkStream = fs.createReadStream(info.apkPath);
        pipeline(apkStream, res, (err) => {
          if (err && !res.headersSent) {
            sendJson(res, 500, { ok: false, error: 'apk_read_error' });
          }
        });
        return;
      }

      if (url.pathname === '/api/files/download') {
        if (method !== 'GET' && method !== 'HEAD') {
          sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          return;
        }
        const ticket = url.searchParams.get('ticket') || '';
        const entry = fileTickets.peek(ticket, 'download');
        if (!entry) {
          sendJson(res, 403, { ok: false, error: 'invalid_or_expired_ticket' });
          return;
        }
        const liveDev = typeof auth.getActiveDevice === 'function' ? auth.getActiveDevice(entry.deviceId) : { deviceId: entry.deviceId };
        if (!liveDev) {
          fileTickets.consume(ticket, 'download');
          sendJson(res, 403, { ok: false, error: 'device_revoked' });
          return;
        }
        let st;
        let realTarget = '';
        try {
          st = fs.lstatSync(entry.absPath);
          if (!st.isSymbolicLink() && st.isFile()) {
            realTarget = fs.realpathSync(entry.absPath);
          }
        } catch (err) {
          if (method === 'GET') fileTickets.consume(ticket, 'download');
          if (err?.code === 'ENOENT') {
            sendJson(res, 404, { ok: false, error: 'file_not_found' });
            return;
          }
          sendJson(res, 403, { ok: false, error: 'file_path_forbidden' });
          return;
        }
        if (st.isSymbolicLink() || !st.isFile() || !realTarget || realTarget !== entry.absPath) {
          if (method === 'GET') fileTickets.consume(ticket, 'download');
          sendJson(res, 403, { ok: false, error: 'file_path_forbidden' });
          return;
        }
        const limit = getDownloadLimitBytes(entry.provider, entry.inline);
        const maxDownloadBytes = Number.isInteger(entry.maxBytes) && entry.maxBytes > 0 ? Math.min(entry.maxBytes, limit) : limit;
        if (st.size > maxDownloadBytes) {
          if (method === 'GET') fileTickets.consume(ticket, 'download');
          sendJson(res, 413, { ok: false, error: 'file_too_large' });
          return;
        }
        const rawMime = String(entry.mimeType || 'application/octet-stream').split(';')[0].trim();
        const safeMime =
          ACTIVE_DOWNLOAD_MIME_RE.test(rawMime) || ACTIVE_DOWNLOAD_EXT_RE.test(String(entry.fileName || ''))
            ? 'application/octet-stream'
            : (entry.mimeType || 'application/octet-stream');
        const safeMimeBase = String(safeMime).split(';')[0].trim().toLowerCase();
        const allowInline = url.searchParams.get('inline') === '1' && entry.inline === true && SAFE_INLINE_IMAGE_MIMES.has(safeMimeBase);
        if (method === 'HEAD') {
          applySecurityHeaders(res);
          res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
          res.statusCode = 200;
          res.setHeader('Content-Type', safeMime);
          res.setHeader('Content-Disposition', formatContentDisposition(entry.fileName, allowInline ? 'inline' : 'attachment'));
          res.setHeader('Accept-Ranges', 'bytes');
          res.setHeader('Content-Length', st.size);
          res.setHeader('Cache-Control', 'no-store');
          res.end();
          return;
        }
        const rangeReq = parseByteRange(req.headers.range, st.size);
        if (rangeReq?.unsatisfiable) {
          applySecurityHeaders(res);
          res.statusCode = 416;
          res.setHeader('Content-Range', `bytes */${st.size}`);
          res.setHeader('Cache-Control', 'no-store');
          res.end();
          return;
        }
        const isPartialRange = Boolean(rangeReq && rangeReq.end < st.size - 1);
        const claimed = fileTickets.claim(ticket, 'download', { shared: isPartialRange });
        if (!claimed) {
          sendJson(res, 403, { ok: false, error: 'invalid_or_expired_ticket' });
          return;
        }
        if (rangeReq) {
          const maxRanges = Math.min(2048, Math.max(64, Math.ceil((Number(st.size) || 0) / (256 * 1024)) + 16));
          if ((claimed.rangeCount || 0) >= maxRanges) {
            fileTickets.release(ticket, { shared: isPartialRange });
            fileTickets.consume(ticket, 'download');
            sendJson(res, 403, { ok: false, error: 'invalid_or_expired_ticket' });
            return;
          }
          claimed.rangeCount = (claimed.rangeCount || 0) + 1;
        }
        let settled = false;
        const releaseClaim = () => {
          if (settled) return;
          settled = true;
          fileTickets.release(ticket, { shared: isPartialRange });
        };
        const consumeClaim = () => {
          if (settled) return;
          settled = true;
          fileTickets.release(ticket, { shared: isPartialRange });
          fileTickets.consume(ticket, 'download');
        };
        const dlStream = rangeReq
          ? fs.createReadStream(realTarget, { start: rangeReq.start, end: rangeReq.end })
          : fs.createReadStream(realTarget);
        const startDownloadStream = () => {
          applySecurityHeaders(res);
          res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
          res.setHeader('Content-Type', safeMime);
          res.setHeader('Content-Disposition', formatContentDisposition(entry.fileName, allowInline ? 'inline' : 'attachment'));
          res.setHeader('Accept-Ranges', 'bytes');
          res.setHeader('Cache-Control', 'no-store');
          if (rangeReq) {
            res.statusCode = 206;
            res.setHeader('Content-Range', `bytes ${rangeReq.start}-${rangeReq.end}/${st.size}`);
            res.setHeader('Content-Length', rangeReq.end - rangeReq.start + 1);
          } else {
            res.statusCode = 200;
            res.setHeader('Content-Length', st.size);
          }
          audit.append('file_download', {
            deviceId: entry.deviceId,
            fileName: entry.fileName,
            bytes: rangeReq ? rangeReq.end - rangeReq.start + 1 : st.size,
            ...(rangeReq ? { range: `${rangeReq.start}-${rangeReq.end}` } : {}),
          });
          // Settle the ticket claim as soon as the HTTP response finishes flushing, rather than waiting
          // for pipeline()'s async fs.close() on dlStream (prevents rapid sequential Range requests from
          // racing against a lingering activeShared count and getting a spurious 403).
          res.once('finish', () => {
            if (dlStream.errored || res.errored) return;
            if (isPartialRange) {
              releaseClaim();
            } else {
              consumeClaim();
            }
          });
          pipeline(dlStream, res, (err) => {
            if (err) {
              if (!res.headersSent) {
                releaseClaim();
                sendJson(res, 500, { ok: false, error: 'file_read_error' });
                return;
              }
              entry.retries = (entry.retries || 0) + 1;
              if (entry.retries <= 1) {
                releaseClaim();
              } else {
                consumeClaim();
              }
              return;
            }
            if (isPartialRange) {
              releaseClaim();
            } else {
              consumeClaim();
            }
          });
        };
        dlStream.once('open', startDownloadStream);
        dlStream.once('error', () => {
          if (!res.headersSent) {
            releaseClaim();
            sendJson(res, 500, { ok: false, error: 'file_read_error' });
          }
        });
        return;
      }

      if (url.pathname === '/api/files/upload') {
        if (method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          return;
        }
        const ticket = url.searchParams.get('ticket') || '';
        const entry = fileTickets.consume(ticket, 'upload');
        if (!entry) {
          sendJson(res, 403, { ok: false, error: 'invalid_or_expired_ticket' });
          return;
        }
        const liveDev = typeof auth.getActiveDevice === 'function' ? auth.getActiveDevice(entry.deviceId) : { deviceId: entry.deviceId, role: 'steer' };
        if (!liveDev || (liveDev.role !== 'steer' && liveDev.role !== 'admin')) {
          sendJson(res, 403, { ok: false, error: 'forbidden_role_observe' });
          return;
        }
        try {
          const uploaded = await streamRequestToFile(req, entry.destPath, entry.maxBytes);
          audit.append('file_upload', { deviceId: entry.deviceId, fileName: uploaded.fileName, bytes: uploaded.bytes });
          sendJson(res, 200, {
            ok: true,
            hostPath: uploaded.destPath,
            fileName: uploaded.fileName,
            bytes: uploaded.bytes,
            mimeType: entry.mimeType,
          });
        } catch (err) {
          sendJson(
            res,
            err?.status || 500,
            { ok: false, error: err?.message || 'upload_failed' },
            { closeConnection: err?.status === 413, req }
          );
        }
        return;
      }

      if (url.pathname.startsWith('/api/') || url.pathname === '/ws') {
        sendJson(res, 404, { ok: false, error: 'not_found' });
        return;
      }

      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return;
      }

      if (/(?:^|\/)\.\.(?:\/|$)|%2e%2e|%5c|\\|%00/i.test(rawReqPath)) {
        sendJson(res, 403, { ok: false, error: 'path_traversal_blocked' });
        return;
      }

      const resolved = resolveStaticFile(url.pathname, pwaDistDir);
      if (!resolved.ok) {
        sendJson(res, resolved.status || 404, { ok: false, error: resolved.error });
        return;
      }

      applySecurityHeaders(res);
      res.statusCode = 200;
      res.setHeader('Content-Type', resolved.contentType);
      res.setHeader('Content-Length', resolved.size);
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      if (method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fs.createReadStream(resolved.filePath);
      stream.on('error', () => {
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: 'static_read_error' });
        } else {
          res.destroy();
        }
      });
      stream.pipe(res);
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: 'internal_error' });
      } else {
        try {
          res.destroy(err);
        } catch {}
      }
    }
  });

  server.on('upgrade', (req, socket, head) => {
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname !== '/ws') {
      try {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      } catch {}
      socket.destroy();
      return;
    }
    wsServer.handleUpgrade(req, socket, head).catch(() => {
      try {
        socket.destroy();
      } catch {}
    });
  });

  await new Promise((resolve, reject) => {
    const onErr = (err) => reject(err);
    server.once('error', onErr);
    server.listen(config.port, config.host, () => {
      server.off('error', onErr);
      resolve();
    });
  });

  const addr = server.address();
  boundPort = addr && typeof addr === 'object' ? addr.port : config.port;

  if (companionBridge) {
    await companionBridge.start();
  }

  if (writePid) {
    writeGatewayPid({ remoteDir: paths.remoteDir, port: boundPort, startedAt: now() });
  }
  audit.append('gateway_start', { port: boundPort, transport: config.transport, epoch: wsServer.epoch });

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    fileTickets.clear();
    if (companionBridge) {
      await companionBridge.close();
    }
    wsServer.close();
    if (ownsCodexAdapter && codexAdapter) {
      await codexAdapter.close().catch(() => {});
    }
    if (ownsUdsClient) {
      udsClient.close();
    }
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    if (writePid) {
      removeGatewayPid({ remoteDir: paths.remoteDir });
    }
    audit.append('gateway_stop', { port: boundPort, epoch: wsServer.epoch });
  }

  return {
    server,
    port: boundPort,
    host: config.host,
    epoch: wsServer.epoch,
    config,
    paths,
    gatewayFingerprint: auth.gatewayFingerprint,
    auth,
    audit,
    udsClient,
    codexAdapter,
    wsServer,
    companionBridge,
    companionSockPath: companionBridge ? paths.companionSockPath : null,
    close,
  };
}

const isMainModule = (() => {
  if (!process.argv[1]) return false;
  const realpathNative = fs.realpathSync.native || fs.realpathSync;
  const norm = (p) => (process.platform === 'win32' ? String(p).toLowerCase() : String(p));
  const canon = (p) => {
    try {
      return norm(realpathNative(p));
    } catch {
      return norm(path.resolve(p));
    }
  };
  try {
    return canon(fileURLToPath(import.meta.url)) === canon(path.resolve(process.argv[1]));
  } catch {
    return false;
  }
})();

if (isMainModule) {
  let gw = null;
  let shuttingDown = false;

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    setTimeout(() => process.exit(0), 2000).unref();
    try {
      await gw?.close();
    } catch {}
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown());
  process.on('SIGTERM', () => shutdown());
  process.on('disconnect', () => shutdown());
  process.on('message', (msg) => {
    if (msg && msg.type === 'shutdown') shutdown();
  });

  try {
    gw = await createGatewayServer();
    console.log(
      JSON.stringify({
        ok: true,
        event: 'maga_remote_gateway_listening',
        host: gw.host,
        port: gw.port,
        epoch: gw.epoch,
        transport: gw.config.transport,
        gatewayFingerprint: gw.gatewayFingerprint,
      })
    );
  } catch (err) {
    console.error('[maga-remote-gateway]', err?.message || err);
    process.exit(1);
  }
}
