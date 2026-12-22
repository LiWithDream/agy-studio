/**
 * Lightpanda CDP slot launcher and 3-factor ownership verification.
 * Pure Node built-ins + L1/L0 only.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import { RESULT_OUTCOMES } from '../../../../shared/automation-protocol.mjs';
import {
  normalizePathForCompare,
  resolveRealPathBestEffort,
} from '../../../../shared/platform-paths.mjs';

export const LIGHTPANDA_CAPABILITIES = Object.freeze({
  semanticSnapshot: true,
  fullAX: true,
  trustedInput: false,
  backgroundInput: true,
  backgroundCapture: false,
  visualRender: false,
  fileAssignment: false,
  console: true,
  network: true,
  foregroundRequired: false,
});

function getRealpathFn(fsImpl) {
  if (typeof fsImpl?.realpathSync?.native === 'function') {
    return (p) => fsImpl.realpathSync.native(p);
  }
  return (p) => fsImpl.realpathSync(p);
}

function makeAbortedResult(signal) {
  return {
    ok: false,
    outcome: RESULT_OUTCOMES.REVOKED,
    code: 'revoked',
    aborted: true,
    message: String(signal?.reason || 'Lightpanda slot operation aborted'),
  };
}

function sleepAbortable(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer?.unref?.();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function defaultAllocatePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref?.();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function probeLoopbackTcp(port, timeoutMs = 400) {
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const done = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

export function verifyLightpandaOwnership({
  pid,
  port,
  expectedExePath,
  inspectPidPort,
  fsImpl = fs,
  platform = process.platform,
} = {}) {
  const numPort = Number(port);
  if (!Number.isInteger(numPort) || numPort <= 0 || numPort > 65535) {
    return { ok: false, failedFactor: 'loopback_port_invalid', message: `Invalid loopback port: ${port}` };
  }
  if (typeof inspectPidPort !== 'function') {
    return { ok: false, failedFactor: 'pid_port_inspector_missing', message: 'PID/port ownership inspector unavailable' };
  }

  const realpathFn = getRealpathFn(fsImpl);
  const verifyWithProcInfo = (procInfo) => {
    if (!procInfo || !procInfo.ownsPort || Number(procInfo.pid ?? pid) !== Number(pid)) {
      return { ok: false, failedFactor: 'pid_port_ownership', message: `PID ${pid} does not own loopback port ${numPort}` };
    }
    let rawObservedExe = String(procInfo.executablePath || procInfo.exePath || '').trim();
    const cmdLine = String(procInfo.commandLine || '');
    if (rawObservedExe.endsWith(' serve') && (!cmdLine || /\bserve\b/.test(cmdLine))) {
      const stripped = rawObservedExe.slice(0, -' serve'.length).trim();
      const rawExists = typeof fsImpl?.existsSync === 'function' ? fsImpl.existsSync(rawObservedExe) : false;
      const strippedExists = stripped && typeof fsImpl?.existsSync === 'function' ? fsImpl.existsSync(stripped) : false;
      if (!rawExists && strippedExists) {
        rawObservedExe = stripped;
      }
    }
    const observedCanonical = rawObservedExe ? resolveRealPathBestEffort(rawObservedExe, realpathFn) : '';
    const expectedCanonical = expectedExePath ? resolveRealPathBestEffort(expectedExePath, realpathFn) : '';
    const observedNorm = normalizePathForCompare(observedCanonical, platform);
    const expectedNorm = normalizePathForCompare(expectedCanonical, platform);
    if (!observedNorm || !expectedNorm || observedNorm !== expectedNorm) {
      return {
        ok: false,
        failedFactor: 'executable_mismatch',
        message: `PID ${pid} executable mismatch (expected ${expectedExePath}, got ${rawObservedExe || 'unknown'})`,
      };
    }
    return {
      ok: true,
      pid,
      port: numPort,
      exePath: rawObservedExe,
      executablePath: rawObservedExe,
    };
  };

  const inspected = inspectPidPort({ pid, port: numPort });
  if (inspected && typeof inspected.then === 'function') {
    return inspected.then(verifyWithProcInfo, () => ({
      ok: false,
      failedFactor: 'pid_port_ownership',
      message: `PID ${pid} ownership inspection failed for port ${numPort}`,
    }));
  }
  return verifyWithProcInfo(inspected);
}

async function resolveLightpandaWsUrl(port, fetchImpl, signal) {
  if (typeof fetchImpl === 'function') {
    try {
      const resp = await fetchImpl(`http://127.0.0.1:${port}/json/version`, signal ? { signal } : undefined);
      if (resp?.ok) {
        const data = await resp.json();
        const ws = String(data?.webSocketDebuggerUrl || '').trim();
        if (ws.startsWith('ws://') || ws.startsWith('wss://')) {
          return ws;
        }
      }
    } catch {
      // Fall through to TCP readiness fallback.
    }
  }
  const tcpOk = await probeLoopbackTcp(port, 400);
  if (tcpOk) return `ws://127.0.0.1:${port}`;
  return '';
}

export async function launchLightpandaSlot({
  slotId,
  alias = '',
  slotDir = '',
  exePath,
  spawnImpl = spawn,
  inspectPidPort,
  fsImpl = fs,
  platform = process.platform,
  now = () => Date.now(),
  timeoutMs = 5000,
  pollIntervalMs = 20,
  signal = null,
  fetchImpl = globalThis.fetch,
  allocatePort = defaultAllocatePort,
} = {}) {
  if (signal?.aborted) return makeAbortedResult(signal);
  if (!exePath) {
    return { ok: false, code: 'slot_spawn_failed', message: 'Lightpanda executable path is required' };
  }

  let port;
  try {
    port = await allocatePort();
  } catch (err) {
    return { ok: false, code: 'slot_spawn_failed', message: `Failed to allocate loopback port: ${err?.message || err}` };
  }
  if (signal?.aborted) return makeAbortedResult(signal);

  const args = ['serve', '--host', '127.0.0.1', '--port', String(port)];
  let child;
  try {
    child = spawnImpl(exePath, args, {
      shell: false,
      windowsHide: true,
      detached: false,
      stdio: 'ignore',
      env: {
        ...process.env,
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
      },
    });
  } catch (err) {
    return { ok: false, code: 'slot_spawn_failed', message: String(err?.message || err) };
  }

  const abortFreshSpawn = () => {
    try { child.kill?.('SIGKILL'); } catch {}
    return makeAbortedResult(signal);
  };
  if (signal?.aborted) return abortFreshSpawn();

  const deadline = now() + Math.max(50, Number(timeoutMs) || 5000);
  let verification = null;
  let wsUrl = '';
  while (now() <= deadline) {
    if (signal?.aborted) return abortFreshSpawn();
    verification = await verifyLightpandaOwnership({
      pid: child.pid,
      port,
      expectedExePath: exePath,
      inspectPidPort,
      fsImpl,
      platform,
    });
    if (signal?.aborted) return abortFreshSpawn();
    if (verification.ok) {
      wsUrl = await resolveLightpandaWsUrl(port, fetchImpl, signal);
      if (signal?.aborted) return abortFreshSpawn();
      if (wsUrl) break;
    } else if (
      verification.failedFactor !== 'pid_port_ownership'
    ) {
      break;
    }
    await sleepAbortable(pollIntervalMs, signal);
  }

  if (signal?.aborted) return abortFreshSpawn();

  if (!verification?.ok || !wsUrl) {
    try { child.kill?.('SIGKILL'); } catch {}
    return {
      ok: false,
      code: 'slot_verification_failed',
      failedFactor: verification?.ok ? 'cdp_endpoint_unavailable' : (verification?.failedFactor || 'unknown'),
      message: verification?.ok
        ? `Lightpanda on 127.0.0.1:${port} did not expose a reachable CDP endpoint`
        : (verification?.message || 'Failed 3-factor Lightpanda ownership verification'),
    };
  }

  return {
    ok: true,
    id: slotId,
    alias: alias || slotId,
    pid: child.pid,
    port,
    wsUrl,
    slotDir,
    exePath,
    child,
    resolvedEngine: 'lightpanda',
    capabilities: LIGHTPANDA_CAPABILITIES,
    startedAt: now(),
  };
}
