/**
 * Cross-platform process-tree terminator and idle-slot reaper for `maga-browser`.
 * Pure Node built-ins only.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsyncDefault = promisify(execFile);

async function runExecFile(execFileImpl, file, args, options = {}) {
  if (execFileImpl === execFile) {
    const res = await execFileAsyncDefault(file, args, options);
    return { stdout: String(res?.stdout ?? ''), stderr: String(res?.stderr ?? '') };
  }
  if (typeof execFileImpl === 'function' && execFileImpl.length >= 4) {
    return new Promise((resolve, reject) => {
      execFileImpl(file, args, options, (err, stdout, stderr) => {
        if (err) reject(err);
        else resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      });
    });
  }
  const out = await execFileImpl(file, args, options);
  if (typeof out === 'string') return { stdout: out, stderr: '' };
  return { stdout: String(out?.stdout ?? ''), stderr: String(out?.stderr ?? '') };
}

function safeKill(killImpl, pid, signal) {
  try {
    killImpl(pid, signal);
    return true;
  } catch (err) {
    if (err?.code === 'ESRCH' || err?.code === 'EPERM') return false;
    return false;
  }
}

function isAlive(killImpl, pid) {
  try {
    killImpl(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t?.unref?.();
  });
}

function collectDescendants(rootPid, psOutput) {
  const childrenByParent = new Map();
  for (const line of String(psOutput || '').split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    let list = childrenByParent.get(ppid);
    if (!list) {
      list = [];
      childrenByParent.set(ppid, list);
    }
    list.push(pid);
  }
  const visited = new Set([rootPid]);
  const ordered = [rootPid];
  const queue = [rootPid];
  while (queue.length > 0) {
    const cur = queue.shift();
    const kids = childrenByParent.get(cur) || [];
    for (const kid of kids) {
      if (!visited.has(kid)) {
        visited.add(kid);
        ordered.push(kid);
        queue.push(kid);
      }
    }
  }
  return ordered;
}

export async function killProcessTree(pid, {
  platform = process.platform,
  execFileImpl = execFile,
  killImpl = (p, sig) => process.kill(p, sig),
  graceMs = 1500,
} = {}) {
  const rootPid = Number(pid);
  if (!Number.isInteger(rootPid) || rootPid <= 0) {
    return { ok: false, killed: [] };
  }

  if (platform === 'win32') {
    try {
      await runExecFile(execFileImpl, 'taskkill', ['/PID', String(rootPid), '/T', '/F'], {
        windowsHide: true,
        timeout: 5000,
      });
    } catch {
      safeKill(killImpl, rootPid, 'SIGKILL');
    }
    return { ok: true, killed: [rootPid] };
  }

  let psOut = '';
  try {
    const res = await runExecFile(execFileImpl, 'ps', ['-axo', 'pid=,ppid='], {
      windowsHide: true,
      timeout: 3000,
    });
    psOut = res.stdout;
  } catch {
    psOut = '';
  }

  const targets = collectDescendants(rootPid, psOut).reverse();
  const signaled = [];
  for (const targetPid of targets) {
    if (safeKill(killImpl, targetPid, 'SIGTERM')) {
      signaled.push(targetPid);
    }
  }

  const effectiveGrace = Math.max(0, Number(graceMs) || 0);
  if (signaled.length > 0 && effectiveGrace > 0) {
    const deadline = Date.now() + effectiveGrace;
    while (Date.now() < deadline) {
      const survivors = signaled.filter((p) => isAlive(killImpl, p));
      if (survivors.length === 0) break;
      await sleep(Math.min(50, Math.max(1, deadline - Date.now())));
    }
  }

  for (const targetPid of signaled) {
    if (effectiveGrace === 0 || isAlive(killImpl, targetPid)) {
      safeKill(killImpl, targetPid, 'SIGKILL');
    }
  }

  return { ok: true, killed: targets };
}

export function createSlotIdleReaper({
  onEvict,
  checkIntervalMs = 15_000,
  now = () => Date.now(),
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
} = {}) {
  const entries = new Map();
  let timer = null;
  let disposed = false;

  function ensureTimer() {
    if (disposed || timer || checkIntervalMs <= 0 || entries.size === 0) return;
    timer = setIntervalImpl(() => {
      sweepNow();
    }, checkIntervalMs);
    timer?.unref?.();
  }

  function stopTimerIfEmpty() {
    if (timer && entries.size === 0) {
      clearIntervalImpl(timer);
      timer = null;
    }
  }

  function register(slotId, { idleTimeoutMs = 300_000 } = {}) {
    if (disposed || !slotId) return;
    const normalized = Math.max(0, Number(idleTimeoutMs) || 0);
    entries.set(slotId, {
      idleTimeoutMs: normalized,
      lastActivityAt: now(),
      busyCount: 0,
    });
    ensureTimer();
  }

  function unregister(slotId) {
    entries.delete(slotId);
    stopTimerIfEmpty();
  }

  function touch(slotId) {
    const entry = entries.get(slotId);
    if (!entry) return;
    entry.lastActivityAt = now();
  }

  function markBusy(slotId, delta) {
    const entry = entries.get(slotId);
    if (!entry) return;
    entry.busyCount = Math.max(0, entry.busyCount + (Number(delta) || 0));
    entry.lastActivityAt = now();
  }

  function sweepNow() {
    if (disposed) return [];
    const current = now();
    const evicted = [];
    for (const [slotId, entry] of Array.from(entries.entries())) {
      if (entry.idleTimeoutMs <= 0 || entry.busyCount > 0) continue;
      if (current - entry.lastActivityAt >= entry.idleTimeoutMs) {
        entries.delete(slotId);
        evicted.push(slotId);
        try {
          onEvict?.(slotId, {
            idleMs: current - entry.lastActivityAt,
            idleTimeoutMs: entry.idleTimeoutMs,
          });
        } catch {}
      }
    }
    stopTimerIfEmpty();
    return evicted;
  }

  function getState(slotId) {
    const entry = entries.get(slotId);
    return entry ? { ...entry } : null;
  }

  function dispose() {
    disposed = true;
    if (timer) {
      clearIntervalImpl(timer);
      timer = null;
    }
    entries.clear();
  }

  return {
    register,
    unregister,
    touch,
    markBusy,
    sweepNow,
    getState,
    dispose,
  };
}
