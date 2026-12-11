/**
 * AGY Studio Remote Control — Gateway Child Process Supervisor & Orphan Reclaim
 */
import { fork } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT, readJsonOrFallback } from '../env.mjs';
import { DEFAULT_REMOTE_CONFIG } from './disk-fallback.mjs';
import { readProcessCommandLineAsync } from '../../../remote/shared/fs-paths.mjs';

const GATEWAY_RESTART_BACKOFF_MS = [1000, 2000, 4000, 8000, 15000];

function readRemoteConfigSig(configFile) {
  try {
    return fs.readFileSync(configFile, 'utf8');
  } catch {
    return '';
  }
}

function clearRestartTimer(state) {
  if (state?.restartTimer) {
    clearTimeout(state.restartTimer);
    state.restartTimer = 0;
  }
}

function terminateChildSync(child, platform = process.platform) {
  if (!child) return;
  try {
    if (!child.killed && child.exitCode === null) {
      let ipcSent = false;
      if (child.connected) {
        try {
          child.send({ type: 'shutdown' });
          ipcSent = true;
        } catch {}
      }
      if (platform !== 'win32' || !ipcSent) {
        child.kill('SIGTERM');
      }
    }
  } catch {}
}

export function stopGatewayChildSync(state, { platform = process.platform } = {}) {
  if (!state) return;
  clearRestartTimer(state);
  const child = state.gatewayChild;
  state.gatewayChild = null;
  const stopping = state.stoppingChild;
  state.stoppingChild = null;
  terminateChildSync(child, platform);
  if (stopping && stopping !== child) {
    terminateChildSync(stopping, platform);
  }
}

export async function stopGatewayChildGracefully(
  state,
  { termDelayMs = 1500, killDelayMs = 3000, unrefTimers = true } = {}
) {
  if (!state) return;
  clearRestartTimer(state);
  const child = state.gatewayChild;
  state.gatewayChild = null;
  if (!child) {
    if (state.stoppingPromise) await state.stoppingPromise;
    return;
  }
  if (child.killed || child.exitCode !== null) return;
  const stopTask = new Promise((resolve) => {
    let done = false;
    let termTimer = null;
    let killTimer = null;
    const finish = () => {
      if (done) return;
      done = true;
      if (termTimer) clearTimeout(termTimer);
      if (killTimer) clearTimeout(killTimer);
      child.off?.('exit', finish);
      resolve();
    };
    child.once('exit', finish);
    killTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      finish();
    }, killDelayMs);
    if (unrefTimers) killTimer.unref?.();
    let ipcSent = false;
    if (child.connected) {
      try {
        child.send({ type: 'shutdown' });
        ipcSent = true;
      } catch {}
    }
    if (ipcSent) {
      termTimer = setTimeout(() => {
        try {
          if (!child.killed && child.exitCode === null) {
            child.kill('SIGTERM');
          }
        } catch {
          finish();
        }
      }, termDelayMs);
      if (unrefTimers) termTimer.unref?.();
    } else {
      try {
        child.kill('SIGTERM');
      } catch {
        finish();
      }
    }
  }).finally(() => {
    if (state.stoppingChild === child) state.stoppingChild = null;
    if (state.stoppingPromise === stopTask) state.stoppingPromise = null;
  });
  state.stoppingChild = child;
  state.stoppingPromise = stopTask;
  await stopTask;
}

export function reconcileGatewayProcess(
  state,
  {
    forkFn = fork,
    backoffMs = GATEWAY_RESTART_BACKOFF_MS,
    stableResetMs = 10000,
    nowFn = Date.now,
    termDelayMs = 1500,
    killDelayMs = 3000,
  } = {}
) {
  if (!state || state.shuttingDown) return;
  const rawConfig = readRemoteConfigSig(state.paths.configFile);
  let cfg = DEFAULT_REMOTE_CONFIG;
  if (rawConfig) {
    try {
      const parsed = JSON.parse(rawConfig);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) cfg = parsed;
    } catch {}
  }
  const enabled = Boolean(cfg && cfg.enabled === true);
  const gatewayScript = state.gatewayScript;

  if (!enabled || !fs.existsSync(gatewayScript)) {
    state.lastConfigRaw = rawConfig;
    clearRestartTimer(state);
    if (state.gatewayChild) {
      stopGatewayChildGracefully(state, { termDelayMs, killDelayMs }).catch(() => {});
    }
    state.backoffIdx = 0;
    return;
  }

  if (state.gatewayChild && state.lastConfigRaw && rawConfig !== state.lastConfigRaw) {
    state.lastConfigRaw = rawConfig;
    state.backoffIdx = 0;
    stopGatewayChildGracefully(state, { termDelayMs, killDelayMs })
      .then(() => reconcileGatewayProcess(state, { forkFn, backoffMs, stableResetMs, nowFn, termDelayMs, killDelayMs }))
      .catch(() => {});
    return;
  }

  if (state.gatewayChild || state.restartTimer || state.stoppingPromise) return;
  state.lastConfigRaw = rawConfig;

  try {
    const child = forkFn(gatewayScript, [], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        MAGA_REMOTE_STATE_DIR: state.paths.remoteDir,
        MAGA_REMOTE_SOCK_PATH: state.paths.sockPath,
        ...(state.udsWriteToken ? { MAGA_REMOTE_UDS_TOKEN: state.udsWriteToken } : {})
      },
      windowsHide: true,
      stdio: ['ignore', 'inherit', 'inherit', 'ipc']
    });
    const startedAt = nowFn();
    state.gatewayChild = child;

    const scheduleRestart = () => {
      if (!state || state.gatewayChild !== child) return;
      state.gatewayChild = null;
      if (state.shuttingDown) return;
      const latest = readJsonOrFallback(state.paths.configFile, DEFAULT_REMOTE_CONFIG);
      if (!latest || latest.enabled !== true) {
        state.backoffIdx = 0;
        return;
      }
      if (nowFn() - startedAt > stableResetMs) state.backoffIdx = 0;
      const delay = backoffMs[Math.min(state.backoffIdx, backoffMs.length - 1)];
      state.backoffIdx += 1;
      state.restartTimer = setTimeout(() => {
        if (!state || state.shuttingDown) return;
        state.restartTimer = 0;
        reconcileGatewayProcess(state, { forkFn, backoffMs, stableResetMs, nowFn, termDelayMs, killDelayMs });
      }, delay);
      state.restartTimer.unref?.();
    };

    child.on?.('error', (err) => {
      console.warn(`[Anti-Claude RemoteBridge] Gateway child error: ${err?.message || err}`);
      if (!child.pid && child.exitCode === null) {
        scheduleRestart();
      }
    });
    child.once('exit', scheduleRestart);
  } catch (err) {
    console.warn(`[Anti-Claude RemoteBridge] Failed to fork gateway: ${err?.message || err}`);
  }
}

export async function reclaimOrphanGateway(
  remoteDir,
  {
    readCmdFn = readProcessCommandLineAsync,
    killFn = process.kill,
    sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
    nowFn = Date.now,
    timeoutMs = 1800,
    pollMs = 100,
  } = {}
) {
  const pidFile = path.join(remoteDir, 'gateway.pid');
  const pidObj = readJsonOrFallback(pidFile, null);
  const pid = Number(pidObj?.pid);
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
  try {
    killFn(pid, 0);
  } catch {
    return;
  }
  const cmd = await readCmdFn(pid);
  if (!cmd || !/remote[\\/]+gateway[\\/]+server\.mjs/i.test(cmd)) return;
  try {
    killFn(pid, 'SIGTERM');
  } catch {
    return;
  }
  const deadline = nowFn() + timeoutMs;
  while (nowFn() < deadline) {
    await sleepFn(pollMs);
    try {
      killFn(pid, 0);
    } catch {
      return;
    }
  }
  try {
    killFn(pid, 'SIGKILL');
  } catch {}
}
