#!/usr/bin/env node
/**
 * Persistent Chrome-owned Native Messaging host shim (`dev.agystudio.browser_host`).
 * Translates 4-byte uint32 LE framed stdio <-> Automation Broker local IPC,
 * surviving daemon restarts cleanly without replaying stale mutations.
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  AUTOMATION_PROTOCOL_VERSION,
  ERROR_CODES,
  MAX_CONTROL_BYTES,
  MAX_DATA_ENVELOPE_BYTES,
} from '../../core/shared/automation-protocol.mjs';
import { createAutomationIpcClient } from '../../core/shared/automation-ipc.mjs';

export const NATIVE_HOST_NAME = 'dev.agystudio.browser_host';

export function encodeNativeMessage(payload, { maxBytes = MAX_DATA_ENVELOPE_BYTES } = {}) {
  const json = JSON.stringify(payload ?? null);
  const body = Buffer.from(json, 'utf8');
  if (body.length > maxBytes) {
    throw Object.assign(
      new Error(`Native message (${body.length} bytes) exceeds cap (${maxBytes} bytes)`),
      { code: ERROR_CODES.PAYLOAD_TOO_LARGE }
    );
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

export function createNativeMessageDecoder({
  onMessage,
  onError = () => {},
  maxBytes = MAX_DATA_ENVELOPE_BYTES,
} = {}) {
  let pending = Buffer.alloc(0);

  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      pending = pending.length ? Buffer.concat([pending, buf]) : buf;

      while (pending.length >= 4) {
        const len = pending.readUInt32LE(0);
        if (len === 0 || len > maxBytes) {
          pending = Buffer.alloc(0);
          onError(Object.assign(
            new Error(`Invalid native frame length: ${len} (max ${maxBytes})`),
            { code: ERROR_CODES.PAYLOAD_TOO_LARGE }
          ));
          return;
        }
        if (pending.length < 4 + len) return;
        const body = pending.subarray(4, 4 + len).toString('utf8');
        pending = pending.subarray(4 + len);
        try {
          const parsed = JSON.parse(body);
          onMessage?.(parsed);
        } catch (err) {
          onError(Object.assign(new Error(`Invalid JSON in native message: ${err.message}`), { code: 'invalid_json' }));
        }
      }
    },
    reset() {
      pending = Buffer.alloc(0);
    },
  };
}

export function createBrowserHostBridge({
  stdin = process.stdin,
  stdout = process.stdout,
  createIpcClient = createAutomationIpcClient,
  ipcOptions = {},
} = {}) {
  let lastHello = null;
  let activeBrokerEpoch = '';
  let closed = false;
  const inFlightExtensionRequests = new Set();

  function writeToExtension(envelope, maxBytes = MAX_DATA_ENVELOPE_BYTES) {
    if (closed || !stdout || stdout.destroyed) return false;
    try {
      const frame = encodeNativeMessage(envelope, { maxBytes });
      stdout.write(frame);
      return true;
    } catch {
      return false;
    }
  }

  function rejectAllInFlight(code = 'broker_offline', message = 'Automation broker disconnected') {
    for (const requestId of inFlightExtensionRequests) {
      writeToExtension({
        type: 'result',
        version: AUTOMATION_PROTOCOL_VERSION,
        requestId,
        ok: false,
        outcome: 'refused',
        error: { code, message },
      }, MAX_CONTROL_BYTES);
    }
    inFlightExtensionRequests.clear();
  }

  const ipcClient = createIpcClient({
    clientRole: 'browser_host',
    reconnect: true,
    ...ipcOptions,
    onWelcome(welcome) {
      const nextEpoch = String(welcome?.brokerEpoch || '');
      activeBrokerEpoch = nextEpoch;
      writeToExtension({
        type: 'event',
        version: AUTOMATION_PROTOCOL_VERSION,
        event: 'broker_online',
        brokerEpoch: nextEpoch,
      }, MAX_CONTROL_BYTES);
      // Re-announce extension identity to the restarted daemon without replaying old mutations.
      if (lastHello) {
        ipcClient.send({
          ...lastHello,
          brokerEpoch: nextEpoch,
          reannounced: true,
        }, MAX_CONTROL_BYTES);
      }
    },
    onDisconnect(info) {
      const prevEpoch = String(info?.brokerEpoch || activeBrokerEpoch || '');
      activeBrokerEpoch = '';
      rejectAllInFlight('broker_offline', 'Automation broker disconnected');
      writeToExtension({
        type: 'event',
        version: AUTOMATION_PROTOCOL_VERSION,
        event: 'broker_offline',
        brokerEpoch: prevEpoch,
      }, MAX_CONTROL_BYTES);
    },
    onEvent(msg) {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'result' && typeof msg.requestId === 'string') {
        inFlightExtensionRequests.delete(msg.requestId);
      }
      writeToExtension(msg, MAX_DATA_ENVELOPE_BYTES);
    },
  });

  function handleExtensionEnvelope(msg) {
    if (!msg || typeof msg !== 'object') return;
    const type = String(msg.type || '');
    const isControl = type === 'hello' || type === 'request' || type === 'cancel' || type === 'revoke' || type === 'ping';
    const budget = isControl ? MAX_CONTROL_BYTES : MAX_DATA_ENVELOPE_BYTES;

    if (Buffer.byteLength(JSON.stringify(msg), 'utf8') > budget) {
      if (typeof msg.requestId === 'string') {
        writeToExtension({
          type: 'result',
          version: AUTOMATION_PROTOCOL_VERSION,
          requestId: msg.requestId,
          ok: false,
          outcome: 'refused',
          error: { code: ERROR_CODES.PAYLOAD_TOO_LARGE, message: `Envelope exceeds ${budget} bytes` },
        }, MAX_CONTROL_BYTES);
      }
      return;
    }

    if (type === 'ping') {
      // Handle MV3 keepalive pings locally without waking or spamming the broker IPC.
      writeToExtension({
        type: 'pong',
        version: AUTOMATION_PROTOCOL_VERSION,
        ts: Number(msg.ts) || Date.now(),
      }, MAX_CONTROL_BYTES);
      return;
    }

    if (type === 'hello') {
      lastHello = {
        type: 'hello',
        version: AUTOMATION_PROTOCOL_VERSION,
        installationId: String(msg.installationId || ''),
        extensionId: String(msg.extensionId || ''),
        alias: String(msg.alias || ''),
        capabilities: msg.capabilities || {},
        tabs: Array.isArray(msg.tabs) ? msg.tabs : [],
      };
      if (ipcClient.isConnected()) {
        ipcClient.send(lastHello, MAX_CONTROL_BYTES);
      } else {
        writeToExtension({
          type: 'event',
          version: AUTOMATION_PROTOCOL_VERSION,
          event: 'broker_offline',
          brokerEpoch: '',
        }, MAX_CONTROL_BYTES);
      }
      return;
    }

    if (type === 'request') {
      const reqId = typeof msg.requestId === 'string' ? msg.requestId : '';
      if (!ipcClient.isConnected()) {
        if (reqId) {
          writeToExtension({
            type: 'result',
            version: AUTOMATION_PROTOCOL_VERSION,
            requestId: reqId,
            ok: false,
            outcome: 'refused',
            error: { code: 'broker_offline', message: 'Automation broker is offline' },
          }, MAX_CONTROL_BYTES);
        }
        return;
      }
      if (reqId) inFlightExtensionRequests.add(reqId);
      const sent = ipcClient.send({ ...msg, brokerEpoch: activeBrokerEpoch }, MAX_CONTROL_BYTES);
      if (!sent && reqId) {
        inFlightExtensionRequests.delete(reqId);
        writeToExtension({
          type: 'result',
          version: AUTOMATION_PROTOCOL_VERSION,
          requestId: reqId,
          ok: false,
          outcome: 'refused',
          error: { code: 'broker_offline', message: 'Failed to forward request to automation broker' },
        }, MAX_CONTROL_BYTES);
      }
      return;
    }

    if (ipcClient.isConnected()) {
      ipcClient.send(msg, budget);
    }
  }

  const decoder = createNativeMessageDecoder({
    maxBytes: MAX_DATA_ENVELOPE_BYTES,
    onMessage: handleExtensionEnvelope,
    onError(err) {
      writeToExtension({
        type: 'event',
        version: AUTOMATION_PROTOCOL_VERSION,
        event: 'framing_error',
        code: err?.code || 'framing_error',
        message: String(err?.message || err),
      }, MAX_CONTROL_BYTES);
    },
  });

  function start() {
    ipcClient.ensureConnected();
    stdin.on('data', (chunk) => decoder.push(chunk));
    stdin.on('end', () => close());
    stdin.on('error', () => close());
    stdout?.on?.('error', () => close());
    return api;
  }

  function close() {
    if (closed) return;
    closed = true;
    inFlightExtensionRequests.clear();
    try { ipcClient.close(); } catch {}
  }

  const api = {
    start,
    close,
    getState: () => ({
      closed,
      brokerEpoch: activeBrokerEpoch,
      connected: ipcClient.isConnected(),
      installationId: lastHello?.installationId || '',
      inFlightCount: inFlightExtensionRequests.size,
    }),
    ipcClient,
  };
  return api;
}

export function isDirectEntryExecution(moduleUrl) {
  if (!process.argv[1]) return false;
  const canonical = (file) => {
    const real = fs.realpathSync.native(file);
    return process.platform === 'win32' ? real.toLowerCase() : real;
  };
  try {
    return canonical(process.argv[1]) === canonical(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

if (isDirectEntryExecution(import.meta.url)) {
  createBrowserHostBridge().start();
}
