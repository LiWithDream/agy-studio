/**
 * Parallel Headless Chrome CDP Pool (zero external deps, Node >= 22 ESM).
 * Launches `workers` headless Chrome processes (each with its own `mkdtempSync`
 * `--user-data-dir`) and schedules up to `workers * tabsPerWorker` concurrent tasks
 * across isolated incognito `BrowserContext`s over raw CDP WebSockets.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_TIMEOUT_MS = 30000;
const KEY_DEFS = Object.freeze({
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 },
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32 },
  ' ': { key: ' ', code: 'Space', windowsVirtualKeyCode: 32 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
  Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
  End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
});

const activePools = new Set();
let signalHandlersInstalled = false;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isExecutableFile(filePath) {
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    if (process.platform !== 'win32') fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch { return false; }
}

function findInPath(cmd) {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const names = process.platform === 'win32' && !/\.exe$/i.test(cmd) ? [cmd, `${cmd}.exe`] : [cmd];
  for (const dir of dirs) {
    for (const name of names) {
      const p = path.join(dir, name);
      if (isExecutableFile(p)) return p;
    }
  }
  return '';
}

function resolveCandidate(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.includes('/') || s.includes('\\') || s.startsWith('.')) {
    const abs = path.resolve(s);
    return isExecutableFile(abs) ? abs : '';
  }
  return findInPath(s);
}

/** Cross-platform Chrome / Chromium binary discovery. */
export function resolveChromeBinary(override = '') {
  const first = resolveCandidate(override) || resolveCandidate(process.env.CHROME_BIN || '');
  if (first) return first;

  const list = [];
  if (process.platform === 'darwin') {
    list.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      'google-chrome', 'chromium'
    );
  } else if (process.platform === 'win32') {
    const roots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA,
      'C:\\Program Files', 'C:\\Program Files (x86)'].filter(Boolean);
    for (const root of roots) {
      list.push(
        path.join(root, 'Google\\Chrome\\Application\\chrome.exe'),
        path.join(root, 'Chromium\\Application\\chrome.exe'),
        path.join(root, 'Microsoft\\Edge\\Application\\msedge.exe')
      );
    }
    list.push('chrome.exe', 'chromium.exe', 'msedge.exe');
  } else {
    list.push(
      'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser',
      '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'
    );
  }

  for (const candidate of new Set(list)) {
    const resolved = resolveCandidate(candidate);
    if (resolved) return resolved;
  }
  return '';
}

function isFaviconUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return false;
  try { return new URL(s).pathname.toLowerCase().endsWith('/favicon.ico'); }
  catch { return /\/favicon\.ico(?:[?#]|$)/i.test(s); }
}

function formatRemoteArg(arg) {
  if (!arg || typeof arg !== 'object') return String(arg ?? '');
  if ('value' in arg) {
    if (typeof arg.value === 'string') return arg.value;
    try { return JSON.stringify(arg.value); } catch { return String(arg.value); }
  }
  return String(arg.unserializableValue ?? arg.description ?? arg.type ?? '');
}

function resolveKeyDef(key) {
  const name = String(key || '');
  if (KEY_DEFS[name]) return { ...KEY_DEFS[name], nativeVirtualKeyCode: KEY_DEFS[name].windowsVirtualKeyCode };
  if (name.length === 1) {
    const cp = name.toUpperCase().charCodeAt(0);
    const code = cp >= 65 && cp <= 90 ? `Key${name.toUpperCase()}` : cp >= 48 && cp <= 57 ? `Digit${name}` : name;
    return { key: name, code, windowsVirtualKeyCode: cp, nativeVirtualKeyCode: cp };
  }
  return { key: name, code: name, windowsVirtualKeyCode: 0, nativeVirtualKeyCode: 0 };
}

function createCdpClient(wsUrl, { connectTimeoutMs = 10000, defaultTimeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  let ws = null;
  let nextId = 1;
  let closed = false;
  const pending = new Map();
  const listeners = new Map();

  const emit = (method, params) => {
    const set = listeners.get(method);
    if (!set) return;
    for (const fn of Array.from(set)) { try { fn(params); } catch {} }
  };

  const rejectAll = (err) => {
    for (const e of pending.values()) { clearTimeout(e.timer); e.reject(err); }
    pending.clear();
  };

  const ready = new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { ws?.close(); } catch {}
      reject(new Error(`CDP WebSocket connect timed out after ${connectTimeoutMs}ms (${wsUrl})`));
    }, connectTimeoutMs);

    try { ws = new WebSocket(wsUrl); }
    catch (err) { clearTimeout(timer); reject(err); return; }

    ws.addEventListener('open', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    });

    ws.addEventListener('message', (event) => {
      let msg;
      try {
        const raw = typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8');
        msg = JSON.parse(raw);
      } catch { return; }
      if (typeof msg.id === 'number') {
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          const extra = msg.error.data ? ` (${msg.error.data})` : '';
          entry.reject(new Error(`CDP ${entry.method} failed: ${msg.error.message || JSON.stringify(msg.error)}${extra}`));
        } else {
          entry.resolve(msg.result ?? {});
        }
      } else if (typeof msg.method === 'string') {
        emit(msg.method, msg.params ?? {});
      }
    });

    ws.addEventListener('error', (event) => {
      const err = new Error(`${event?.message || event?.error?.message || 'CDP WebSocket error'} (${wsUrl})`);
      if (!settled) { settled = true; clearTimeout(timer); reject(err); }
      rejectAll(err);
    });

    ws.addEventListener('close', () => {
      closed = true;
      const err = new Error(`CDP WebSocket closed (${wsUrl})`);
      if (!settled) { settled = true; clearTimeout(timer); reject(err); }
      rejectAll(err);
      emit('__closed__', {});
    });
  });

  const send = (method, params = {}, timeoutMs = defaultTimeoutMs) => {
    if (closed || !ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP client is closed (cannot send ${method})`));
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, method });
      try { ws.send(JSON.stringify({ id, method, params })); }
      catch (err) { clearTimeout(timer); pending.delete(id); reject(err); }
    });
  };

  const on = (eventName, handler) => {
    let set = listeners.get(eventName);
    if (!set) { set = new Set(); listeners.set(eventName, set); }
    set.add(handler);
    return () => { set.delete(handler); if (set.size === 0) listeners.delete(eventName); };
  };

  const waitForEvent = (eventName, { timeoutMs = defaultTimeoutMs, predicate = null } = {}) =>
    new Promise((resolve, reject) => {
      let done = false;
      const cleanup = () => { clearTimeout(timer); offEv(); offClose(); };
      const timer = setTimeout(() => {
        if (done) return;
        done = true; cleanup();
        reject(new Error(`Timed out waiting for CDP event ${eventName} after ${timeoutMs}ms`));
      }, timeoutMs);
      const offEv = on(eventName, (params) => {
        if (done || (predicate && !predicate(params))) return;
        done = true; cleanup(); resolve(params);
      });
      const offClose = on('__closed__', () => {
        if (done) return;
        done = true; cleanup();
        reject(new Error(`CDP connection closed while waiting for ${eventName}`));
      });
    });

  const close = () => {
    if (closed) return;
    closed = true;
    rejectAll(new Error('CDP client closed'));
    listeners.clear();
    try { if (ws && ws.readyState <= WebSocket.OPEN) ws.close(); } catch {}
  };

  return ready.then(() => ({ send, on, waitForEvent, close, isOpen: () => !closed && ws?.readyState === WebSocket.OPEN }));
}

function safeRmDir(dirPath) {
  if (!dirPath) return;
  try { fs.rmSync(dirPath, { recursive: true, force: true }); } catch {}
}

async function safeRmDirAsync(dirPath, retries = 4) {
  if (!dirPath) return;
  for (let i = 0; i < retries; i++) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
      if (!fs.existsSync(dirPath)) return;
    } catch {}
    await sleep(60 * (i + 1));
  }
}

function killChildSync(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  try { child.kill('SIGKILL'); } catch {}
}

async function terminateChild(child, graceMs = 2000) {
  if (!child || child.exitCode !== null) return;
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true; clearTimeout(graceTimer); clearTimeout(hardTimer); resolve();
    };
    child.once('exit', finish);
    try { child.kill('SIGTERM'); } catch { finish(); return; }
    const graceTimer = setTimeout(() => { if (child.exitCode === null) try { child.kill('SIGKILL'); } catch {} }, graceMs);
    const hardTimer = setTimeout(finish, graceMs + 1000);
  });
}

const handleProcessExit = () => { for (const p of activePools) p._forceSyncCleanup(); };
const makeSignalHandler = (sig) => () => {
  for (const p of Array.from(activePools)) p._forceSyncCleanup();
  uninstallSignalHandlers();
  try { process.kill(process.pid, sig); } catch { process.exit(sig === 'SIGINT' ? 130 : 143); }
};
const onSigInt = makeSignalHandler('SIGINT');
const onSigTerm = makeSignalHandler('SIGTERM');

function installSignalHandlers() {
  if (signalHandlersInstalled) return;
  signalHandlersInstalled = true;
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);
  process.on('exit', handleProcessExit);
}

function uninstallSignalHandlers() {
  if (!signalHandlersInstalled) return;
  signalHandlersInstalled = false;
  process.off('SIGINT', onSigInt);
  process.off('SIGTERM', onSigTerm);
  process.off('exit', handleProcessExit);
}

async function launchChromeWorker(chromeBin, workerIndex, defaultTimeoutMs) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ui-e2e-'));
  const args = [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-extensions', '--disable-dev-shm-usage',
    '--remote-debugging-port=0', '--window-size=1440,900', `--user-data-dir=${userDataDir}`,
    '--disable-sync', '--disable-default-apps', '--mute-audio', '--metrics-recording-only',
    '--disable-component-update', '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows',
    '--password-store=basic', '--use-mock-keychain',
  ];
  if (process.platform === 'linux' && ((typeof process.getuid === 'function' && process.getuid() === 0) || process.env.CHROME_NO_SANDBOX === '1')) {
    args.push('--no-sandbox');
  }
  args.push('about:blank');

  let child;
  try { child = spawn(chromeBin, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }); }
  catch (err) { safeRmDir(userDataDir); throw err; }

  const startupTimeoutMs = Math.max(defaultTimeoutMs, 15000);
  let browserWsUrl;
  try {
    browserWsUrl = await new Promise((resolve, reject) => {
      let settled = false;
      let stderrBuf = '';
      const finish = (err, wsUrl) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(poller);
        child.stderr?.off('data', onData);
        child.off('exit', onExit);
        child.off('error', onError);
        err ? reject(err) : resolve(wsUrl);
      };
      const onData = (chunk) => {
        stderrBuf = (stderrBuf + chunk.toString('utf8')).slice(-4000);
        const m = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) finish(null, m[1].trim());
      };
      const onExit = (code, sig) => finish(new Error(`Chrome worker #${workerIndex} exited early (code=${code}, signal=${sig}): ${stderrBuf.trim().slice(-400)}`));
      const onError = (err) => finish(new Error(`Chrome worker #${workerIndex} spawn failed: ${err.message}`));
      const portFile = path.join(userDataDir, 'DevToolsActivePort');
      const poller = setInterval(() => {
        try {
          if (!fs.existsSync(portFile)) return;
          const [portStr, wsPath] = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
          if (Number(portStr) > 0 && wsPath?.startsWith('/')) finish(null, `ws://127.0.0.1:${Number(portStr)}${wsPath.trim()}`);
        } catch {}
      }, 120);
      const timer = setTimeout(() => finish(new Error(`Chrome worker #${workerIndex} startup timed out after ${startupTimeoutMs}ms: ${stderrBuf.trim().slice(-400)}`)), startupTimeoutMs);
      child.stderr?.on('data', onData);
      child.once('exit', onExit);
      child.once('error', onError);
    });
  } catch (err) {
    await terminateChild(child, 1000);
    await safeRmDirAsync(userDataDir);
    throw err;
  }

  child.stderr?.resume();
  const parsed = new URL(browserWsUrl);
  let browserCdp;
  try {
    browserCdp = await createCdpClient(browserWsUrl, { connectTimeoutMs: startupTimeoutMs, defaultTimeoutMs });
  } catch (err) {
    await terminateChild(child, 1000);
    await safeRmDirAsync(userDataDir);
    throw err;
  }

  return {
    index: workerIndex, child, userDataDir, browserWsUrl,
    host: parsed.host, port: Number(parsed.port), browserCdp, activeTabs: 0, healthy: true,
  };
}

function createPageHandle(cdp, { defaultTimeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const diagnostics = { consoleErrors: [], consoleWarnings: [], pageErrors: [], failedRequests: [] };
  const pendingRequests = new Map();
  let domainsEnabled = false;
  let domainsPromise = null;

  cdp.on('Runtime.consoleAPICalled', (p) => {
    const type = String(p?.type || '');
    if (type !== 'error' && type !== 'assert' && type !== 'warning') return;
    const entry = { type, text: Array.isArray(p?.args) ? p.args.map(formatRemoteArg).join(' ') : '', timestamp: Number(p?.timestamp || Date.now()) };
    (type === 'warning' ? diagnostics.consoleWarnings : diagnostics.consoleErrors).push(entry);
  });

  cdp.on('Log.entryAdded', (p) => {
    const e = p?.entry;
    if (!e || e.source === 'network' || isFaviconUrl(e.url)) return;
    const item = { type: `log:${e.source || 'other'}`, text: String(e.text || ''), url: String(e.url || ''), timestamp: Number(e.timestamp || Date.now()) };
    if (e.level === 'error') diagnostics.consoleErrors.push(item);
    else if (e.level === 'warning') diagnostics.consoleWarnings.push(item);
  });

  cdp.on('Runtime.exceptionThrown', (p) => {
    const d = p?.exceptionDetails || {};
    diagnostics.pageErrors.push({
      text: String(d.text || 'Uncaught'),
      message: String(d.exception?.description || d.exception?.value || d.text || 'Uncaught exception'),
      url: String(d.url || ''),
      lineNumber: Number(d.lineNumber || 0),
      columnNumber: Number(d.columnNumber || 0),
    });
  });

  cdp.on('Network.requestWillBeSent', (p) => {
    if (!p?.requestId) return;
    if (pendingRequests.size > 500) pendingRequests.delete(pendingRequests.keys().next().value);
    pendingRequests.set(p.requestId, {
      url: String(p.request?.url || ''), method: String(p.request?.method || 'GET'), resourceType: String(p.type || ''),
    });
  });

  cdp.on('Network.loadingFailed', (p) => {
    const req = pendingRequests.get(p?.requestId) || { url: '', method: '', resourceType: String(p?.type || '') };
    pendingRequests.delete(p?.requestId);
    if (isFaviconUrl(req.url) || (p?.canceled === true && p?.errorText === 'net::ERR_ABORTED')) return;
    diagnostics.failedRequests.push({
      url: req.url, method: req.method, resourceType: req.resourceType || String(p?.type || ''),
      status: 0, errorText: String(p?.errorText || 'loadingFailed'),
    });
  });

  cdp.on('Network.responseReceived', (p) => {
    const res = p?.response;
    const req = pendingRequests.get(p?.requestId);
    pendingRequests.delete(p?.requestId);
    if (!res || Number(res.status || 0) < 400) return;
    const url = String(res.url || req?.url || '');
    if (isFaviconUrl(url)) return;
    diagnostics.failedRequests.push({
      url, method: req?.method || 'GET', resourceType: String(p?.type || req?.resourceType || ''),
      status: Number(res.status), statusText: String(res.statusText || ''),
    });
  });

  async function ensureDomainsEnabled() {
    if (domainsEnabled) return;
    if (domainsPromise) return domainsPromise;
    domainsPromise = Promise.all([
      cdp.send('Page.enable'), cdp.send('Runtime.enable'), cdp.send('Network.enable'), cdp.send('Log.enable'),
    ]).then(() => { domainsEnabled = true; }).finally(() => { domainsPromise = null; });
    return domainsPromise;
  }

  async function evalExpr(expression, { awaitPromise = true, timeoutMs = 30000 } = {}) {
    const res = await cdp.send('Runtime.evaluate', {
      expression: String(expression), returnByValue: true, awaitPromise: Boolean(awaitPromise), userGesture: true,
    }, timeoutMs);
    if (res.exceptionDetails) {
      const ex = res.exceptionDetails;
      throw new Error(`Page eval failed: ${ex.exception?.description || ex.exception?.value || ex.text || 'Runtime error'}`);
    }
    return res.result?.value;
  }

  const evalFn = (fn, ...args) => evalExpr(`(${fn.toString()})(...${JSON.stringify(args)})`);

  async function goto(url, { timeoutMs = defaultTimeoutMs, waitAfterLoadMs = 120 } = {}) {
    await ensureDomainsEnabled();
    const loadPromise = cdp.waitForEvent('Page.loadEventFired', { timeoutMs });
    loadPromise.catch(() => {});
    const navRes = await cdp.send('Page.navigate', { url: String(url) }, timeoutMs);
    if (navRes?.errorText) throw new Error(`Navigation to ${url} failed: ${navRes.errorText}`);
    if (navRes?.loaderId) await loadPromise;
    if (waitAfterLoadMs > 0) await sleep(waitAfterLoadMs);
    return { url: String(url), frameId: String(navRes?.frameId || ''), loaderId: String(navRes?.loaderId || '') };
  }

  async function setViewport({ width = 1280, height = 800, deviceScaleFactor = 2, mobile = false } = {}) {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: Math.max(1, Math.round(Number(width) || 1280)),
      height: Math.max(1, Math.round(Number(height) || 800)),
      deviceScaleFactor: Number(deviceScaleFactor) || 2,
      mobile: Boolean(mobile),
    });
  }

  async function emulateMedia({ colorScheme = '', reducedMotion = '' } = {}) {
    const features = [];
    if (colorScheme) features.push({ name: 'prefers-color-scheme', value: String(colorScheme) });
    if (reducedMotion) features.push({ name: 'prefers-reduced-motion', value: String(reducedMotion) });
    await cdp.send('Emulation.setEmulatedMedia', { features });
  }

  async function waitForSelector(selector, { timeoutMs = 8000, visible = false } = {}) {
    const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 8000);
    while (true) {
      try {
        const found = await evalFn((sel, reqVis) => {
          const el = document.querySelector(sel);
          if (!el) return false;
          if (!reqVis) return true;
          if (el.hidden) return false;
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
          const op = parseFloat(cs.opacity || '1');
          if (Number.isFinite(op) && op <= 0) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        }, String(selector), Boolean(visible));
        if (found) return true;
      } catch {}
      if (Date.now() >= deadline) return false;
      await sleep(50);
    }
  }

  async function waitForFn(fnOrExpr, { timeoutMs = 12000, intervalMs = 60, args = [] } = {}) {
    const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 12000);
    const step = Math.max(10, Number(intervalMs) || 60);
    const callArgs = Array.isArray(args) ? args : [];
    while (true) {
      try {
        const val = typeof fnOrExpr === 'function' ? await evalFn(fnOrExpr, ...callArgs) : await evalExpr(String(fnOrExpr));
        if (val) return true;
      } catch {}
      if (Date.now() >= deadline) return false;
      await sleep(step);
    }
  }

  async function click(selector, { timeoutMs = 12000 } = {}) {
    const sel = String(selector);
    if (!(await waitForSelector(sel, { timeoutMs, visible: false }))) {
      throw new Error(`click failed: element not found for selector "${sel}" within ${timeoutMs}ms`);
    }
    const box = await evalFn((s) => {
      const el = document.querySelector(s);
      if (!el) return { found: false };
      if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      return { found: true, width: r.width, height: r.height, x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }, sel);
    if (!box?.found) throw new Error(`click failed: element detached for selector "${sel}"`);
    if (!(box.width > 0 && box.height > 0)) throw new Error(`click failed: element has zero size (${box.width}x${box.height}) for selector "${sel}"`);

    const x = Math.round(box.x * 10) / 10;
    const y = Math.round(box.y * 10) / 10;
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
    return { x, y };
  }

  async function type(selector, text) {
    const sel = String(selector);
    const str = String(text ?? '');
    if (!(await waitForSelector(sel, { timeoutMs: 12000, visible: false }))) {
      throw new Error(`type failed: element not found for selector "${sel}"`);
    }
    const before = await evalFn((s) => {
      const el = document.querySelector(s);
      if (!el) return { found: false };
      if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      if (typeof el.focus === 'function') el.focus();
      const tag = String(el.tagName || '').toLowerCase();
      const isValueField = tag === 'input' || tag === 'textarea';
      return { found: true, isValueField, value: isValueField ? String(el.value ?? '') : String(el.textContent ?? '') };
    }, sel);
    if (!before?.found) throw new Error(`type failed: element detached for selector "${sel}"`);

    if (str.length > 0) await cdp.send('Input.insertText', { text: str });
    await evalFn((s, payload, prevVal, isValueField) => {
      const el = document.querySelector(s);
      if (!el) return;
      let firedInput = false;
      if (isValueField && payload.length > 0 && String(el.value ?? '') === prevVal) {
        const proto = el.tagName.toLowerCase() === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, prevVal + payload);
        else el.value = prevVal + payload;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        firedInput = true;
      }
      if (!firedInput && payload.length === 0) el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, sel, str, before.value, before.isValueField);
  }

  async function pressKey(key) {
    const def = resolveKeyDef(key);
    const base = { key: def.key, code: def.code, windowsVirtualKeyCode: def.windowsVirtualKeyCode, nativeVirtualKeyCode: def.nativeVirtualKeyCode };
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  async function screenshot(outPath, { clip = null, fullPage = false } = {}) {
    const targetPath = path.resolve(String(outPath));
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const params = { format: 'png' };
    if (clip && typeof clip === 'object') {
      params.clip = {
        x: Number(clip.x) || 0, y: Number(clip.y) || 0,
        width: Math.max(1, Number(clip.width) || 1), height: Math.max(1, Number(clip.height) || 1),
        scale: Number(clip.scale) || 1,
      };
    } else if (fullPage) {
      params.captureBeyondViewport = true;
      const metrics = await cdp.send('Page.getLayoutMetrics');
      const content = metrics?.cssContentSize || metrics?.contentSize || {};
      if (content.width > 0 && content.height > 0) {
        params.clip = { x: 0, y: 0, width: Math.max(1, Math.ceil(content.width)), height: Math.max(1, Math.ceil(content.height)), scale: 1 };
      }
    }
    const res = await cdp.send('Page.captureScreenshot', params, 35000);
    const buf = Buffer.from(String(res?.data || ''), 'base64');
    fs.writeFileSync(targetPath, buf);
    return { path: targetPath, bytes: buf.length };
  }

  const getDiagnostics = () => ({
    consoleErrors: diagnostics.consoleErrors.map((e) => ({ ...e })),
    consoleWarnings: diagnostics.consoleWarnings.map((e) => ({ ...e })),
    pageErrors: diagnostics.pageErrors.map((e) => ({ ...e })),
    failedRequests: diagnostics.failedRequests.map((e) => ({ ...e })),
  });

  const clearDiagnostics = () => {
    diagnostics.consoleErrors.length = 0;
    diagnostics.consoleWarnings.length = 0;
    diagnostics.pageErrors.length = 0;
    diagnostics.failedRequests.length = 0;
    pendingRequests.clear();
  };

  return {
    goto, setViewport, emulateMedia, eval: evalExpr, evalFn, waitForSelector, waitForFn,
    click, type, pressKey, screenshot, getDiagnostics, clearDiagnostics,
    _ensureDomainsEnabled: ensureDomainsEnabled,
  };
}

async function connectPageCdpWithRetry(wsUrl, defaultTimeoutMs, retries = 5) {
  let lastErr = null;
  for (let i = 0; i < retries; i++) {
    try { return await createCdpClient(wsUrl, { connectTimeoutMs: Math.min(defaultTimeoutMs, 8000), defaultTimeoutMs }); }
    catch (err) { lastErr = err; if (i + 1 < retries) await sleep(40 * (i + 1)); }
  }
  throw lastErr;
}

/** Launches a parallel pool of isolated headless Chrome workers. */
export async function createChromePool({
  workers = 4, tabsPerWorker = 3, chromeBin = '', defaultTimeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const binary = resolveChromeBinary(chromeBin);
  if (!binary) throw new Error('Chrome binary not found. Set CHROME_BIN or install Google Chrome / Chromium.');

  const workerCount = Math.max(1, Math.floor(Number(workers) || 4));
  const perWorkerSlots = Math.max(1, Math.floor(Number(tabsPerWorker) || 3));
  const timeoutMs = Math.max(1000, Number(defaultTimeoutMs) || DEFAULT_TIMEOUT_MS);
  const maxConcurrency = workerCount * perWorkerSlots;

  const settled = await Promise.allSettled(
    Array.from({ length: workerCount }, (_, idx) => launchChromeWorker(binary, idx, timeoutMs))
  );
  const workerList = [];
  const failures = [];
  for (const r of settled) (r.status === 'fulfilled' ? workerList : failures).push(r.status === 'fulfilled' ? r.value : r.reason);

  if (failures.length > 0) {
    await Promise.allSettled(workerList.map(async (w) => {
      w.browserCdp.close();
      await terminateChild(w.child, 1000);
      await safeRmDirAsync(w.userDataDir);
    }));
    throw new Error(`Failed to launch Chrome pool (${failures.length}/${workerCount} workers failed): ${failures[0]?.message || failures[0]}`);
  }

  let closed = false;
  let closePromise = null;
  const waitQueue = [];
  const metrics = { activeTasks: 0, peakActiveTasks: 0, tasksStarted: 0, tasksCompleted: 0, tasksFailed: 0 };
  const hasHealthyWorker = () => workerList.some((w) => w.healthy && w.browserCdp.isOpen());

  for (const w of workerList) {
    w.browserCdp.on('__closed__', () => {
      w.healthy = false;
      if (!closed && !hasHealthyWorker()) {
        while (waitQueue.length > 0) waitQueue.shift().reject(new Error('All Chrome pool workers disconnected unexpectedly'));
      }
    });
  }

  function pickLeastLoadedWorker() {
    let best = null;
    for (const w of workerList) {
      if (!w.healthy || !w.browserCdp.isOpen() || w.activeTabs >= perWorkerSlots) continue;
      if (!best || w.activeTabs < best.activeTabs) best = w;
    }
    return best;
  }

  function acquireWorker() {
    if (closed) return Promise.reject(new Error('Chrome pool is closed'));
    if (!hasHealthyWorker()) return Promise.reject(new Error('No healthy Chrome workers available in pool'));
    const candidate = pickLeastLoadedWorker();
    if (candidate) { candidate.activeTabs += 1; return Promise.resolve(candidate); }
    return new Promise((resolve, reject) => waitQueue.push({ resolve, reject }));
  }

  function releaseWorker(worker) {
    worker.activeTabs = Math.max(0, worker.activeTabs - 1);
    while (waitQueue.length > 0) {
      if (closed) { waitQueue.shift().reject(new Error('Chrome pool is closed')); continue; }
      const candidate = pickLeastLoadedWorker();
      if (!candidate) break;
      candidate.activeTabs += 1;
      waitQueue.shift().resolve(candidate);
    }
  }

  async function runTask(taskFn) {
    if (typeof taskFn !== 'function') throw new TypeError('pool.runTask requires a task function');
    const worker = await acquireWorker();
    metrics.tasksStarted += 1;
    metrics.activeTasks += 1;
    if (metrics.activeTasks > metrics.peakActiveTasks) metrics.peakActiveTasks = metrics.activeTasks;

    let browserContextId = '';
    let targetId = '';
    let pageCdp = null;
    let failed = false;

    try {
      const ctxRes = await worker.browserCdp.send('Target.createBrowserContext', { disposeOnDetach: true });
      browserContextId = String(ctxRes?.browserContextId || '');
      if (!browserContextId) throw new Error('Target.createBrowserContext did not return browserContextId');

      const targetRes = await worker.browserCdp.send('Target.createTarget', { url: 'about:blank', browserContextId });
      targetId = String(targetRes?.targetId || '');
      if (!targetId) throw new Error('Target.createTarget did not return targetId');

      pageCdp = await connectPageCdpWithRetry(`ws://${worker.host}/devtools/page/${targetId}`, timeoutMs);
      const page = createPageHandle(pageCdp, { defaultTimeoutMs: timeoutMs });
      await page._ensureDomainsEnabled();
      return await taskFn(page);
    } catch (err) {
      failed = true;
      throw err;
    } finally {
      if (pageCdp) try { pageCdp.close(); } catch {}
      if (targetId && worker.browserCdp.isOpen()) {
        try { await worker.browserCdp.send('Target.closeTarget', { targetId }, 3000); } catch {}
      }
      if (browserContextId && worker.browserCdp.isOpen()) {
        try { await worker.browserCdp.send('Target.disposeBrowserContext', { browserContextId }, 3000); } catch {}
      }
      metrics.activeTasks = Math.max(0, metrics.activeTasks - 1);
      if (failed) metrics.tasksFailed += 1;
      else metrics.tasksCompleted += 1;
      releaseWorker(worker);
    }
  }

  function forceSyncCleanup() {
    closed = true;
    for (const w of workerList) {
      try { w.browserCdp.close(); } catch {}
      killChildSync(w.child);
      safeRmDir(w.userDataDir);
    }
  }

  async function close() {
    if (closePromise) return closePromise;
    closed = true;
    while (waitQueue.length > 0) waitQueue.shift().reject(new Error('Chrome pool is closed'));
    closePromise = (async () => {
      await Promise.allSettled(workerList.map(async (w) => {
        w.healthy = false;
        try { w.browserCdp.close(); } catch {}
        await terminateChild(w.child, 2000);
        await safeRmDirAsync(w.userDataDir);
      }));
      activePools.delete(pool);
      if (activePools.size === 0) uninstallSignalHandlers();
    })();
    return closePromise;
  }

  const stats = () => ({
    workers: workerCount, tabsPerWorker: perWorkerSlots, maxConcurrency,
    activeTasks: metrics.activeTasks, peakActiveTasks: metrics.peakActiveTasks,
    tasksStarted: metrics.tasksStarted, tasksCompleted: metrics.tasksCompleted,
    tasksFailed: metrics.tasksFailed, queuedTasks: waitQueue.length, closed,
    chromeBin: binary, userDataDirs: workerList.map((w) => w.userDataDir),
  });

  const pool = { runTask, close, stats, _forceSyncCleanup: forceSyncCleanup };
  activePools.add(pool);
  installSignalHandlers();
  return pool;
}
