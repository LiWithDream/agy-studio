import { Worker } from 'node:worker_threads';
import { STATE_DIR, ANTIGRAVITY_BRAIN_DIR } from '../../shared/state-paths.mjs';
import { HISTORY_OPS } from '../../shared/history-ipc.mjs';

const unavailable = () => ({ ok: false, error: 'unavailable' });

export function createHistoryIndexService({
  stateDir = STATE_DIR, brainDir = ANTIGRAVITY_BRAIN_DIR, summariesDbPath,
  intervalMs = 30_000, timeoutMs = 4500, onReady,
} = {}) {
  let worker, timer, starting, closing, restart, nextId = 0;
  const requests = new Map();

  function send(op, params, binding, timeout = timeoutMs) {
    if (!worker || requests.size >= 64) return Promise.resolve(unavailable());
    const id = ++nextId;
    return new Promise(resolve => {
      const expiry = setTimeout(() => finish(unavailable()), timeout);
      function finish(result) {
        requests.delete(id);
        clearTimeout(expiry);
        resolve(result);
      }
      requests.set(id, finish);
      try { worker.postMessage({ id, op, params, binding }); }
      catch { finish(unavailable()); }
    });
  }

  function launch() {
    const current = worker = new Worker(new URL('./history-index-worker.mjs', import.meta.url), {
      workerData: { stateDir, brainDir, summariesDbPath },
    });
    current.on('message', ({ id, result }) => requests.get(id)?.(result));
    current.once('error', err => {
      console.warn('[History] worker stopped', err.code || err.name);
    });
    // Wait for the old worker to release the writer lock before restarting.
    current.once('exit', () => {
      if (current !== worker) return;
      worker = null;
      starting = null;
      for (const finish of requests.values()) finish(unavailable());
      if (!closing) {
        restart = setTimeout(start, 5000);
        restart.unref();
      }
    });
    return send('sync', {}, {}, 15_000).then(result => {
      if (current === worker && !closing) {
        if (result.ok) onReady?.();
        else void current.terminate();
      }
      return result;
    });
  }

  function start() {
    if (closing) return Promise.resolve(unavailable());
    if (!starting) {
      clearTimeout(restart);
      starting = launch();
      timer ??= setInterval(() => {
        if (!closing && worker && !requests.size) void send('sync');
      }, intervalMs);
      timer.unref();
    }
    return starting;
  }

  async function request(op, params = {}, binding = {}) {
    if (!HISTORY_OPS.includes(op) || !params || typeof params !== 'object' || Array.isArray(params)) {
      return { ok: false, error: 'invalid_request' };
    }
    if (!binding?.workspaceRoot && !binding?.currentCid) return { ok: false, error: 'forbidden' };
    if (closing || (restart && !worker)) return unavailable();
    if (!worker) start();
    return send(op, params, { workspaceRoot: binding.workspaceRoot, currentCid: binding.currentCid });
  }

  function close() {
    return closing ??= (async () => {
      clearTimeout(restart);
      clearInterval(timer);
      const current = worker;
      if (current) {
        await send('close', {}, {}, 1500);
        await current.terminate();
      }
    })();
  }

  return { start, request, close };
}

let activeService;

export function startDefaultHistoryService(onReady) {
  activeService = createHistoryIndexService({ onReady });
  void activeService.start();
  return activeService;
}

export function handleHistoryRpc(op, payload, caller) {
  if (!caller?.hostConfirmed || caller.type !== 'page' || !caller.watchedCascadeId) {
    return { ok: false, error: 'forbidden' };
  }
  return activeService?.request(op, payload, { currentCid: caller.watchedCascadeId }) ?? unavailable();
}
