/**
 * AGY Studio Remote Gateway — Zero-Trust Companion RPC Bridge
 * Routes strictly allowlisted typed companion primitives between a local 0600 UDS /
 * Windows Named Pipe and authenticated companion-capable WebSocket watcher devices.
 * Never logs arguments, results, SMS text, or OTP plaintext.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  ensureRemoteDir,
  isPosixPermsEnforced,
  isWindowsNamedPipe,
  rejectIfSymlink,
} from '../shared/fs-paths.mjs';

export const ALLOWED_COMPANION_TOOLS = new Set([
  'health.ping',
  'otp.latest',
  'notif.query',
  'media.since',
  'net.status',
  'sensor.status',
  'rear.show',
  'rear.clear',
  'rear.get_png',
  'decision.create',
  'decision.status',
  'decision.cancel',
]);

const MAX_LINE_BYTES = 256 * 1024;
const MAX_PENDING_RPCS = 64;

function writeLineAndEnd(conn, payload) {
  if (!conn || conn.destroyed) return;
  try {
    conn.end(`${JSON.stringify(payload)}\n`);
  } catch {}
}

export function createCompanionRpcBridge({
  sockPath,
  getClients,
  audit = null,
  requestTimeoutMs = 12000,
  platform = process.platform,
  now = Date.now,
  netImpl = net,
} = {}) {
  let server = null;
  let startingPromise = null;
  let closed = false;
  const pending = new Map();

  function recordAudit(deviceId, tool, ok, errorCode, latencyMs) {
    try {
      audit?.append('companion_rpc', {
        deviceId: String(deviceId || ''),
        tool: String(tool || ''),
        ok: Boolean(ok),
        ...(errorCode ? { errorCode: String(errorCode) } : {}),
        latencyMs: Math.max(0, Number(latencyMs) || 0),
      });
    } catch {}
  }

  function settlePending(reqId, payload, errorCode = '') {
    const entry = pending.get(reqId);
    if (!entry) return;
    pending.delete(reqId);
    clearTimeout(entry.timer);
    const latencyMs = Math.max(0, now() - entry.startedAt);
    recordAudit(entry.deviceId, entry.tool, Boolean(payload?.ok), errorCode, latencyMs);
    writeLineAndEnd(entry.conn, payload);
  }

  function getActiveCompanionClients() {
    const list = typeof getClients === 'function' ? getClients() : [];
    return Array.isArray(list) ? list.filter((c) => c && !c.closed && c.companionCapable) : [];
  }

  function pickClient(clients, requestedDeviceId) {
    const wanted = typeof requestedDeviceId === 'string' ? requestedDeviceId.trim() : '';
    if (wanted) {
      return clients.find((c) => c.device?.deviceId === wanted) || null;
    }
    return clients.length > 0 ? clients[clients.length - 1] : null;
  }

  function handleLocalRequest(conn, line) {
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      writeLineAndEnd(conn, { id: '', ok: false, error_code: 'E_BAD_REQUEST', error: 'Invalid JSON' });
      return;
    }

    if (!req || typeof req !== 'object' || Array.isArray(req)) {
      writeLineAndEnd(conn, { id: '', ok: false, error_code: 'E_BAD_REQUEST', error: 'Invalid request object' });
      return;
    }

    const id = req.id !== undefined && req.id !== null ? String(req.id) : '';
    const tool = typeof req.tool === 'string' ? req.tool.trim() : '';
    const args = req.args && typeof req.args === 'object' && !Array.isArray(req.args) ? req.args : {};
    const requestedDeviceId = typeof req.deviceId === 'string' ? req.deviceId.trim() : '';

    if (tool === 'bridge.status') {
      const devices = getActiveCompanionClients().map((c) => ({
        deviceId: c.device?.deviceId || '',
        label: c.device?.deviceName || c.device?.label || c.device?.name || '',
        role: c.device?.role || '',
        watcherOnly: Boolean(c.watcherOnly),
      }));
      writeLineAndEnd(conn, {
        id,
        ok: true,
        result: {
          devices,
          online_count: devices.length,
        },
      });
      return;
    }

    if (!ALLOWED_COMPANION_TOOLS.has(tool)) {
      recordAudit(requestedDeviceId, tool, false, 'E_UNKNOWN_TOOL', 0);
      writeLineAndEnd(conn, {
        id,
        ok: false,
        error_code: 'E_UNKNOWN_TOOL',
        error: `Unsupported companion tool: ${tool}`,
      });
      return;
    }

    if (tool === 'decision.create') {
      const level = String(args.level ?? '').toUpperCase().trim();
      if (level === 'L2') {
        recordAudit(requestedDeviceId, tool, false, 'E_L2_FORBIDDEN_ON_SIDEKEYS', 0);
        writeLineAndEnd(conn, {
          id,
          ok: false,
          error_code: 'E_L2_FORBIDDEN_ON_SIDEKEYS',
          error: 'L2 irreversible actions cannot be triggered via side keys',
        });
        return;
      }
    }

    if (closed) {
      writeLineAndEnd(conn, {
        id,
        ok: false,
        error_code: 'E_BRIDGE_UNAVAILABLE',
        error: 'Companion bridge is closed',
      });
      return;
    }

    const clients = getActiveCompanionClients();
    const targetClient = pickClient(clients, requestedDeviceId);
    if (!targetClient) {
      recordAudit(requestedDeviceId, tool, false, 'E_NO_COMPANION_ONLINE', 0);
      writeLineAndEnd(conn, {
        id,
        ok: false,
        error_code: 'E_NO_COMPANION_ONLINE',
        error: 'No online companion-capable remote device',
      });
      return;
    }

    if (pending.size >= MAX_PENDING_RPCS) {
      recordAudit(targetClient.device?.deviceId, tool, false, 'E_TOO_MANY_PENDING', 0);
      writeLineAndEnd(conn, {
        id,
        ok: false,
        error_code: 'E_TOO_MANY_PENDING',
        error: 'Too many concurrent companion RPC requests',
      });
      return;
    }

    const reqId = `cr_${crypto.randomBytes(8).toString('hex')}`;
    const deviceId = targetClient.device?.deviceId || '';
    const startedAt = now();
    const timer = setTimeout(() => {
      settlePending(
        reqId,
        {
          id,
          ok: false,
          error_code: 'E_TIMEOUT',
          error: `Companion RPC timed out (${tool})`,
        },
        'E_TIMEOUT'
      );
    }, Math.max(500, requestTimeoutMs));
    timer.unref?.();

    pending.set(reqId, {
      id,
      tool,
      client: targetClient,
      deviceId,
      startedAt,
      conn,
      timer,
    });

    try {
      targetClient.sendJson({
        type: 'companion.req',
        reqId,
        tool,
        args,
      });
    } catch {
      settlePending(
        reqId,
        {
          id,
          ok: false,
          error_code: 'E_COMPANION_DISCONNECTED',
          error: 'Failed to send companion request to device',
        },
        'E_COMPANION_DISCONNECTED'
      );
    }
  }

  function attachLocalConnection(conn) {
    let rxBuf = Buffer.alloc(0);
    let handled = false;

    conn.on('error', () => {});
    conn.on('data', (chunk) => {
      if (handled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      rxBuf = rxBuf.length > 0 ? Buffer.concat([rxBuf, buf]) : buf;
      if (rxBuf.length > MAX_LINE_BYTES) {
        handled = true;
        writeLineAndEnd(conn, {
          id: '',
          ok: false,
          error_code: 'E_BAD_REQUEST',
          error: 'Companion request line exceeds limit',
        });
        return;
      }
      const nl = rxBuf.indexOf(0x0a);
      if (nl === -1) return;
      handled = true;
      const line = rxBuf.subarray(0, nl).toString('utf8').trim();
      rxBuf = Buffer.alloc(0);
      if (!line) {
        writeLineAndEnd(conn, { id: '', ok: false, error_code: 'E_BAD_REQUEST', error: 'Empty request' });
        return;
      }
      handleLocalRequest(conn, line);
    });
  }

  function handleClientResponse(client, msg) {
    if (!msg || typeof msg !== 'object') return;
    const reqId = typeof msg.reqId === 'string' ? msg.reqId.trim() : '';
    if (!reqId) return;
    const entry = pending.get(reqId);
    if (!entry || entry.client !== client) return;

    if (Boolean(msg.ok)) {
      const result = msg.result && typeof msg.result === 'object' && !Array.isArray(msg.result) ? msg.result : {};
      settlePending(reqId, { id: entry.id, ok: true, result }, '');
    } else {
      const code = typeof msg.error_code === 'string' && msg.error_code.trim() ? msg.error_code.trim() : 'E_ROOTD';
      const errMsg = typeof msg.error === 'string' && msg.error.trim() ? msg.error.trim() : code;
      settlePending(reqId, { id: entry.id, ok: false, error_code: code, error: errMsg }, code);
    }
  }

  function handleClientDisconnect(client) {
    if (!client) return;
    for (const [reqId, entry] of Array.from(pending.entries())) {
      if (entry.client === client) {
        settlePending(
          reqId,
          {
            id: entry.id,
            ok: false,
            error_code: 'E_COMPANION_DISCONNECTED',
            error: 'Companion device disconnected',
          },
          'E_COMPANION_DISCONNECTED'
        );
      }
    }
  }

  async function start() {
    if (server || !sockPath) return;
    if (startingPromise) return startingPromise;
    closed = false;
    const isPipe = isWindowsNamedPipe(sockPath);

    const runStart = async () => {
      if (!isPipe) {
        ensureRemoteDir(path.dirname(sockPath), 0o700, { platform });
        rejectIfSymlink(sockPath);
        try {
          fs.rmSync(sockPath, { force: true });
        } catch {}
      }

      const candidate = netImpl.createServer(attachLocalConnection);
      const cleanupFailedServer = () => {
        if (server === candidate) server = null;
        try {
          candidate.removeAllListeners?.();
          candidate.on?.('error', () => {});
        } catch {}
        try {
          candidate.close?.();
        } catch {}
        if (!isPipe) {
          try {
            rejectIfSymlink(sockPath);
            fs.rmSync(sockPath, { force: true });
          } catch {}
        }
      };

      await new Promise((resolve, reject) => {
        let settled = false;
        const onErr = (err) => {
          if (settled) return;
          settled = true;
          candidate.off?.('listening', onListening);
          cleanupFailedServer();
          reject(err);
        };
        const onListening = () => {
          if (settled) return;
          settled = true;
          candidate.off?.('error', onErr);
          if (closed) {
            cleanupFailedServer();
            reject(new Error('Companion bridge closed during startup'));
            return;
          }
          if (!isPipe && isPosixPermsEnforced(platform)) {
            try {
              fs.chmodSync(sockPath, 0o600);
            } catch {}
          }
          candidate.on?.('error', () => {});
          server = candidate;
          resolve();
        };
        candidate.once('error', onErr);
        candidate.once('listening', onListening);
        try {
          candidate.listen(sockPath);
        } catch (err) {
          onErr(err);
        }
      });
    };

    startingPromise = runStart().finally(() => {
      startingPromise = null;
    });
    return startingPromise;
  }

  async function close() {
    if (closed) return;
    closed = true;
    for (const reqId of Array.from(pending.keys())) {
      const entry = pending.get(reqId);
      settlePending(
        reqId,
        {
          id: entry?.id || '',
          ok: false,
          error_code: 'E_BRIDGE_UNAVAILABLE',
          error: 'Companion bridge closed',
        },
        'E_BRIDGE_UNAVAILABLE'
      );
    }
    if (server) {
      const activeServer = server;
      server = null;
      await new Promise((resolve) => {
        try {
          activeServer.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }
    if (sockPath && !isWindowsNamedPipe(sockPath)) {
      try {
        rejectIfSymlink(sockPath);
        fs.rmSync(sockPath, { force: true });
      } catch {}
    }
  }

  return {
    sockPath,
    start,
    close,
    handleClientResponse,
    handleClientDisconnect,
  };
}
