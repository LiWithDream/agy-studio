/**
 * Daemon-owned persistent isolated Chrome slot manager under `<appData>/browser-slots/<immutable-id>`.
 * Direct process spawn (`shell: false`, `windowsHide: true`, never macOS LaunchServices app-open),
 * exclusive lockfile, 4-factor launch ownership verification, and strict proxy pre-flight without direct fallback.
 */
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  ERROR_CODES,
  RESULT_OUTCOMES,
  SAFE_ID_RE,
  isSafeAutomationId,
} from '../../../../shared/automation-protocol.mjs';
import { readJsonSafe, writeJsonAtomic } from '../../../../shared/fs-atomic.mjs';
import {
  isPathInsideDir,
  normalizePathForCompare,
  resolveRealPathBestEffort,
} from '../../../../shared/platform-paths.mjs';
import { createSlotIdleReaper, killProcessTree } from './idle-reaper.mjs';
import { launchLightpandaSlot } from './lightpanda.mjs';
import {
  DEFAULT_CHROME_CANDIDATES,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_SLOT_ENGINE,
  DEFAULT_SLOT_MODE,
  normalizeIdleTimeoutMs,
  normalizeSlotEngine,
  normalizeSlotMode,
  resolveSlotLaunchPlan,
} from './runtime-binaries.mjs';

export { DEFAULT_CHROME_CANDIDATES };

const RESERVED_SLOT_IDS = new Set(['personal', 'default', 'system']);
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

function canonicalizeExistingPath(rawPath, fsImpl) {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed) return '';
  const realpathNative = typeof fsImpl?.realpathSync?.native === 'function'
    ? (p) => fsImpl.realpathSync.native(p)
    : (typeof fsImpl?.realpathSync === 'function' ? (p) => fsImpl.realpathSync(p) : null);
  if (!realpathNative) return trimmed;
  try {
    return realpathNative(trimmed);
  } catch {
    return trimmed;
  }
}

function getRealpathFn(fsImpl) {
  if (typeof fsImpl?.realpathSync?.native === 'function') {
    return (p) => fsImpl.realpathSync.native(p);
  }
  return (p) => fsImpl.realpathSync(p);
}

export function parseUserDataDirFromCommandLine(commandLine) {
  const cmd = String(commandLine || '').trim();
  if (!cmd) return '';

  // Quoted whole flag: "--user-data-dir=..." or '--user-data-dir=...'
  const quotedWhole = cmd.match(/(?:^|\s)"--user-data-dir=([^"]+)"/)
    || cmd.match(/(?:^|\s)'--user-data-dir=([^']+)'/);
  if (quotedWhole) return quotedWhole[1].trim();

  // Quoted value: --user-data-dir="..." or --user-data-dir='...'
  const quotedVal = cmd.match(/(?:^|\s)--user-data-dir="([^"]+)"/)
    || cmd.match(/(?:^|\s)--user-data-dir='([^']+)'/);
  if (quotedVal) return quotedVal[1].trim();

  // Unquoted --user-data-dir=... (may contain spaces on macOS/Linux/Windows; ends at next CLI flag or trailing URL)
  const unquotedMatch = /(?:^|\s)--user-data-dir=/.exec(cmd);
  if (unquotedMatch) {
    let rest = cmd.slice(unquotedMatch.index + unquotedMatch[0].length);
    const nextFlag = /\s+--[A-Za-z0-9]/.exec(rest) || /\s+-[A-Za-z0-9]/.exec(rest);
    if (nextFlag) {
      rest = rest.slice(0, nextFlag.index);
    } else {
      const trailingUrl = /\s+(?:about:blank|https?:\/\/\S+)\s*$/.exec(rest);
      if (trailingUrl) rest = rest.slice(0, trailingUrl.index);
    }
    return rest.trim();
  }

  // Space-separated form: --user-data-dir "..." or --user-data-dir /path
  const spacedQuoted = cmd.match(/(?:^|\s)--user-data-dir\s+"([^"]+)"/)
    || cmd.match(/(?:^|\s)--user-data-dir\s+'([^']+)'/);
  if (spacedQuoted) return spacedQuoted[1].trim();

  const spacedUnquoted = /(?:^|\s)--user-data-dir\s+/.exec(cmd);
  if (spacedUnquoted) {
    let rest = cmd.slice(spacedUnquoted.index + spacedUnquoted[0].length);
    const nextFlag = /\s+--[A-Za-z0-9]/.exec(rest) || /\s+-[A-Za-z0-9]/.exec(rest);
    if (nextFlag) rest = rest.slice(0, nextFlag.index);
    else {
      const trailingUrl = /\s+(?:about:blank|https?:\/\/\S+)\s*$/.exec(rest);
      if (trailingUrl) rest = rest.slice(0, trailingUrl.index);
    }
    return rest.trim();
  }
  return '';
}

function parseExecutableFromCommandLine(commandLine) {
  const cmd = String(commandLine || '').trim();
  if (!cmd) return '';
  if (cmd.startsWith('"')) {
    const end = cmd.indexOf('"', 1);
    if (end > 1) return cmd.slice(1, end).trim();
  }
  if (cmd.startsWith("'")) {
    const end = cmd.indexOf("'", 1);
    if (end > 1) return cmd.slice(1, end).trim();
  }
  const flagMatch = /\s+--[A-Za-z0-9]/.exec(cmd) || /\s+-[A-Za-z0-9]/.exec(cmd);
  if (flagMatch) {
    return cmd.slice(0, flagMatch.index).trim();
  }
  return cmd.split(/\s+/)[0] || '';
}

export function createDefaultInspectPidPort({
  execFileImpl = execFile,
  platform = process.platform,
  fsImpl = fs,
} = {}) {
  return async function defaultInspectPidPort({ pid, port } = {}) {
    const numPid = Number(pid);
    const numPort = Number(port);
    if (!Number.isInteger(numPort) || numPort <= 0 || numPort > 65535) {
      return { pid: Number.isInteger(numPid) ? numPid : 0, ownsPort: false, executablePath: '', userDataDir: '', commandLine: '' };
    }

    if (platform === 'win32') {
      if (!Number.isInteger(numPid) || numPid <= 0) {
        return { pid: 0, ownsPort: false, executablePath: '', userDataDir: '', commandLine: '' };
      }
      const psScript = [
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
        `$conns = @(Get-NetTCPConnection -LocalPort ${numPort} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess)`,
        `$proc = Get-CimInstance Win32_Process -Filter "ProcessId=${numPid}" -ErrorAction SilentlyContinue | Select-Object ProcessId,ExecutablePath,CommandLine`,
        '[PSCustomObject]@{ owningPids = $conns; pid = if ($proc) { $proc.ProcessId } else { $null }; executablePath = if ($proc) { $proc.ExecutablePath } else { "" }; commandLine = if ($proc) { $proc.CommandLine } else { "" } } | ConvertTo-Json -Compress',
      ].join('; ');
      try {
        const { stdout } = await runExecFile(
          execFileImpl,
          'powershell.exe',
          ['-NoProfile', '-Command', psScript],
          { timeout: 12000, windowsHide: true },
        );
        const raw = stdout.trim();
        const parsed = raw ? JSON.parse(raw) : null;
        const owningRaw = parsed?.owningPids;
        const owningList = Array.isArray(owningRaw)
          ? owningRaw.map(Number).filter((n) => Number.isInteger(n) && n > 0)
          : (Number.isInteger(Number(owningRaw)) && Number(owningRaw) > 0 ? [Number(owningRaw)] : []);
        const ownsPort = owningList.includes(numPid);
        const commandLine = String(parsed?.commandLine || '').trim();
        const executablePath = String(parsed?.executablePath || '').trim() || parseExecutableFromCommandLine(commandLine);
        const userDataDir = canonicalizeExistingPath(parseUserDataDirFromCommandLine(commandLine), fsImpl);
        return {
          pid: numPid,
          ownsPort: Boolean(ownsPort),
          executablePath,
          userDataDir,
          commandLine,
        };
      } catch {
        return { pid: numPid, ownsPort: false, executablePath: '', userDataDir: '', commandLine: '' };
      }
    }

    // macOS / Linux (`darwin` / `linux`)
    const listeningPids = new Set();
    try {
      const { stdout } = await runExecFile(
        execFileImpl,
        'lsof',
        ['-nP', `-iTCP:${numPort}`, '-sTCP:LISTEN', '-F', 'p'],
        { timeout: 3000, windowsHide: true },
      );
      for (const line of stdout.split(/\r?\n/)) {
        const m = /^p(\d+)$/.exec(line.trim());
        if (m) listeningPids.add(Number(m[1]));
      }
    } catch {
      // Non-zero exit when nothing is listening on port.
    }

    const hasExpectedPid = Number.isInteger(numPid) && numPid > 0;
    const effectivePid = hasExpectedPid ? numPid : ([...listeningPids][0] || 0);
    const ownsPort = effectivePid > 0 && listeningPids.has(effectivePid);
    if (!effectivePid) {
      return { pid: 0, ownsPort: false, executablePath: '', userDataDir: '', commandLine: '' };
    }

    let commandLine = '';
    try {
      const { stdout } = await runExecFile(
        execFileImpl,
        'ps',
        ['-p', String(effectivePid), '-o', 'command='],
        { timeout: 3000, windowsHide: true },
      );
      commandLine = stdout.trim();
    } catch {
      commandLine = '';
    }

    const executablePath = parseExecutableFromCommandLine(commandLine);
    const userDataDir = canonicalizeExistingPath(parseUserDataDirFromCommandLine(commandLine), fsImpl);
    return {
      pid: effectivePid,
      ownsPort: Boolean(ownsPort),
      executablePath,
      userDataDir,
      commandLine,
    };
  };
}

export function parseProxyEndpoint(proxyServer) {
  const raw = String(proxyServer || '').trim();
  if (!raw) return null;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  try {
    const parsed = new URL(candidate);
    const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
    if (!parsed.hostname || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
    return { host: parsed.hostname, port, protocol: parsed.protocol };
  } catch {
    return null;
  }
}

function makeSlotAbortedResult(signal) {
  return {
    ok: false,
    outcome: RESULT_OUTCOMES.REVOKED,
    code: 'revoked',
    aborted: true,
    message: String(signal?.reason || 'Browser slot operation aborted'),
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
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function defaultTcpProbe({ host, port, timeoutMs = 2000, signal = null }) {
  if (signal?.aborted) {
    return Promise.resolve({ ok: false, aborted: true, code: 'revoked', message: 'Proxy probe aborted' });
  }
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.createConnection({ host, port });
    const done = (ok, message = '', extra = {}) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(ok ? { ok: true } : { ok: false, message, ...extra });
    };
    const onAbort = () => {
      socket.destroy();
      done(false, 'Proxy probe aborted', { aborted: true, code: 'revoked' });
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => {
      socket.destroy();
      done(true);
    });
    socket.once('timeout', () => {
      socket.destroy();
      done(false, `TCP timeout connecting to proxy ${host}:${port}`);
    });
    socket.once('error', (err) => {
      socket.destroy();
      done(false, `Proxy unreachable (${err?.code || err?.message || 'error'})`);
    });
  });
}

export async function checkProxyReachable({
  proxyServer,
  timeoutMs = 2000,
  probeTcp = defaultTcpProbe,
  signal = null,
} = {}) {
  if (signal?.aborted) return makeSlotAbortedResult(signal);
  const endpoint = parseProxyEndpoint(proxyServer);
  if (!endpoint) {
    return {
      ok: false,
      code: ERROR_CODES.PROXY_UNAVAILABLE,
      message: `Invalid proxy server specification: ${String(proxyServer || '')}`,
    };
  }
  const probe = await probeTcp({ host: endpoint.host, port: endpoint.port, timeoutMs, signal });
  if (signal?.aborted || probe?.aborted || probe?.code === 'revoked') {
    return makeSlotAbortedResult(signal);
  }
  if (!probe?.ok) {
    return {
      ok: false,
      code: ERROR_CODES.PROXY_UNAVAILABLE,
      message: probe?.message || `Required proxy ${endpoint.host}:${endpoint.port} is unavailable`,
      host: endpoint.host,
      port: endpoint.port,
    };
  }
  return { ok: true, host: endpoint.host, port: endpoint.port };
}

export function verifySlotOwnership({
  slotDir,
  slotsRoot,
  pid,
  expectedExePath,
  minMtimeMs = 0,
  inspectPidPort,
  fsImpl = fs,
  platform = process.platform,
} = {}) {
  const realpathFn = getRealpathFn(fsImpl);
  const canonicalSlotDir = resolveRealPathBestEffort(slotDir, realpathFn);
  const canonicalRoot = slotsRoot ? resolveRealPathBestEffort(slotsRoot, realpathFn) : '';

  // Factor 1: Fresh DevToolsActivePort file inside canonical slot directory.
  const portFile = path.join(canonicalSlotDir, 'DevToolsActivePort');
  let stat;
  let rawPortFile = '';
  try {
    stat = fsImpl.statSync(portFile);
    rawPortFile = String(fsImpl.readFileSync(portFile, 'utf8') || '').trim();
  } catch {
    return { ok: false, failedFactor: 'devtools_port_file', message: 'DevToolsActivePort file missing or unreadable' };
  }
  if (Number.isFinite(minMtimeMs) && minMtimeMs > 0 && stat.mtimeMs < minMtimeMs) {
    return { ok: false, failedFactor: 'devtools_port_stale', message: 'DevToolsActivePort predates slot launch' };
  }
  const lines = rawPortFile.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const port = Number(lines[0]);
  const wsPath = lines[1] || '';
  if (!Number.isInteger(port) || port <= 0 || port > 65535 || !wsPath.startsWith('/devtools/browser/')) {
    return { ok: false, failedFactor: 'devtools_port_format', message: 'Invalid DevToolsActivePort contents' };
  }

  // Factor 2: Spawned PID owns the loopback DevTools port.
  if (typeof inspectPidPort !== 'function') {
    return { ok: false, failedFactor: 'pid_port_inspector_missing', message: 'PID/port ownership inspector unavailable' };
  }

  const verifyWithProcInfo = (procInfo) => {
    if (!procInfo || !procInfo.ownsPort || Number(procInfo.pid ?? pid) !== Number(pid)) {
      return { ok: false, failedFactor: 'pid_port_ownership', message: `PID ${pid} does not own loopback port ${port}` };
    }

    // Factor 3: Executable path matches expected Chrome binary.
    const rawObservedExe = String(procInfo.executablePath || procInfo.exePath || '').trim();
    const observedExeCanonical = rawObservedExe ? resolveRealPathBestEffort(rawObservedExe, realpathFn) : '';
    const targetExeCanonical = expectedExePath ? resolveRealPathBestEffort(expectedExePath, realpathFn) : '';
    const observedExe = normalizePathForCompare(observedExeCanonical, platform);
    const targetExe = normalizePathForCompare(targetExeCanonical, platform);
    if (!observedExe || !targetExe || observedExe !== targetExe) {
      return {
        ok: false,
        failedFactor: 'executable_mismatch',
        message: `PID ${pid} executable mismatch (expected ${expectedExePath}, got ${rawObservedExe || 'unknown'})`,
      };
    }

    // Factor 4: Canonical profile root matches slot directory and stays inside slotsRoot.
    const rawProfileRoot = String(procInfo.userDataDir || procInfo.profileRoot || '').trim();
    const reportedProfileRoot = rawProfileRoot
      ? resolveRealPathBestEffort(rawProfileRoot, realpathFn)
      : '';
    if (
      !reportedProfileRoot ||
      normalizePathForCompare(reportedProfileRoot, platform) !== normalizePathForCompare(canonicalSlotDir, platform) ||
      (canonicalRoot && !isPathInsideDir(canonicalRoot, canonicalSlotDir, { platform }))
    ) {
      return {
        ok: false,
        failedFactor: 'profile_root_mismatch',
        message: `Canonical profile root mismatch for slot ${canonicalSlotDir}`,
      };
    }

    return {
      ok: true,
      pid,
      port,
      wsPath,
      wsUrl: `ws://127.0.0.1:${port}${wsPath}`,
      exePath: rawObservedExe,
      executablePath: rawObservedExe,
      slotDir: canonicalSlotDir,
    };
  };

  const inspected = inspectPidPort({ pid, port, slotDir: canonicalSlotDir });
  if (inspected && typeof inspected.then === 'function') {
    return inspected.then(verifyWithProcInfo, () => ({
      ok: false,
      failedFactor: 'pid_port_ownership',
      message: `PID ${pid} ownership inspection failed for port ${port}`,
    }));
  }
  return verifyWithProcInfo(inspected);
}

export function resolveChromeBinary({ chromeBinary, platform = process.platform, fsImpl = fs } = {}) {
  if (typeof chromeBinary === 'string' && chromeBinary.trim()) {
    return chromeBinary.trim();
  }
  const candidates = DEFAULT_CHROME_CANDIDATES[platform] || DEFAULT_CHROME_CANDIDATES.linux;
  for (const candidate of candidates) {
    try {
      if (fsImpl.existsSync(candidate)) return candidate;
    } catch {}
  }
  return '';
}

export function createSlotManager({
  appDataDir,
  slotsRoot,
  chromeBinary,
  spawnImpl = spawn,
  probeTcp = defaultTcpProbe,
  inspectPidPort = null,
  execFileImpl = execFile,
  fsImpl = fs,
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  fetchImpl = globalThis.fetch,
  allocatePort,
  idleCheckIntervalMs = 15_000,
  now = () => Date.now(),
} = {}) {
  const rootDir = path.resolve(slotsRoot || path.join(appDataDir || '.', 'browser-slots'));
  const running = new Map();
  const stopping = new Map();
  const stopListeners = new Set();
  const effectiveInspectPidPort = typeof inspectPidPort === 'function'
    ? inspectPidPort
    : createDefaultInspectPidPort({ execFileImpl, platform, fsImpl });
  const reaper = createSlotIdleReaper({
    onEvict: async (slotId) => {
      stopSlot(slotId, 'idle_timeout');
      if (stopping.has(slotId)) {
        try { await stopping.get(slotId); } catch {}
      }
    },
    checkIntervalMs: idleCheckIntervalMs,
    now,
  });

  function notifySlotStopped(slotId, reason = 'stopped') {
    for (const fn of stopListeners) {
      try { fn(slotId, reason); } catch {}
    }
  }

  function getSlotDir(slotId) {
    if (!isSafeAutomationId(slotId) || RESERVED_SLOT_IDS.has(slotId.toLowerCase())) {
      return null;
    }
    const candidate = path.resolve(rootDir, slotId);
    if (!isPathInsideDir(rootDir, candidate, { platform })) return null;
    return candidate;
  }

  function readSlotMeta(slotDir) {
    return readJsonSafe(path.join(slotDir, 'slot.json'), null, fsImpl);
  }

  function slotConfigMatches(record, meta) {
    if (!record || !meta) return false;
    return String(record.proxyServer || '') === String(meta.proxyServer || '')
      && Boolean(record.proxyRequired) === Boolean(meta.proxyRequired)
      && normalizeSlotMode(record.mode) === normalizeSlotMode(meta.mode)
      && normalizeSlotEngine(record.engine) === normalizeSlotEngine(meta.engine);
  }

  function createSlot({
    id,
    alias = '',
    proxyServer = '',
    proxyRequired = false,
    mode = DEFAULT_SLOT_MODE,
    engine = DEFAULT_SLOT_ENGINE,
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  } = {}) {
    if (!SAFE_ID_RE.test(String(id || '')) || RESERVED_SLOT_IDS.has(String(id || '').toLowerCase())) {
      return { ok: false, code: 'invalid_slot_id', message: `Invalid or reserved slot ID: ${String(id || '')}` };
    }
    const slotDir = getSlotDir(id);
    if (!slotDir) {
      return { ok: false, code: 'invalid_slot_id', message: 'Slot directory escapes slots root' };
    }
    if (proxyRequired && !parseProxyEndpoint(proxyServer)) {
      return { ok: false, code: ERROR_CODES.PROXY_UNAVAILABLE, message: 'proxyRequired slot must specify a valid proxyServer' };
    }
    fsImpl.mkdirSync(slotDir, { recursive: true, mode: 0o700 });
    const meta = {
      id,
      alias: String(alias || id).trim().slice(0, 64),
      proxyServer: String(proxyServer || '').trim(),
      proxyRequired: Boolean(proxyRequired),
      mode: normalizeSlotMode(mode),
      engine: normalizeSlotEngine(engine),
      idleTimeoutMs: normalizeIdleTimeoutMs(idleTimeoutMs),
      createdAt: readSlotMeta(slotDir)?.createdAt || now(),
    };
    writeJsonAtomic(path.join(slotDir, 'slot.json'), meta, { fsImpl });
    if (running.has(id) && !slotConfigMatches(running.get(id), meta)) {
      stopSlot(id, 'config_changed');
    }
    return { ok: true, slot: meta, slotDir };
  }

  function acquireSlotLock(slotDir, slotId) {
    const lockPath = path.join(slotDir, 'slot.lock');
    try {
      const fd = fsImpl.openSync(lockPath, 'wx');
      try {
        fsImpl.writeSync(fd, JSON.stringify({ slotId, ownerPid: process.pid, acquiredAt: now() }));
      } finally {
        fsImpl.closeSync(fd);
      }
      return { ok: true, lockPath };
    } catch (err) {
      if (err?.code === 'EEXIST') {
        return { ok: false, code: 'slot_locked', message: `Slot '${slotId}' already holds an exclusive lock` };
      }
      return { ok: false, code: 'slot_lock_error', message: String(err?.message || err) };
    }
  }

  function releaseSlotLock(lockPath) {
    try { fsImpl.rmSync(lockPath, { force: true }); } catch {}
  }

  function buildChromeArgs({ slotDir, proxyServer, headless = false }) {
    const args = [
      `--user-data-dir=${slotDir}`,
      '--remote-debugging-port=0',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
    ];
    if (headless) {
      args.push('--headless=new', '--disable-gpu');
    }
    if (proxyServer) {
      args.push(`--proxy-server=${proxyServer}`);
    }
    args.push('about:blank');
    return args;
  }

  function resolveLaunchPlan(meta) {
    const plan = resolveSlotLaunchPlan({
      meta,
      chromeBinary,
      stateDir: appDataDir,
      platform,
      arch,
      env,
      fsImpl,
      resolveSystemChrome: () => resolveChromeBinary({ chromeBinary, platform, fsImpl }),
    });
    if (!plan.ok && plan.code === 'capability_unavailable') {
      return { ...plan, code: ERROR_CODES.CAPABILITY_UNAVAILABLE };
    }
    return plan;
  }

  async function launchSlot(slotId, { timeoutMs = 5000, pollIntervalMs = 20, signal = null } = {}) {
    if (signal?.aborted) return makeSlotAbortedResult(signal);
    if (String(slotId || '').toLowerCase() === 'personal') {
      return {
        ok: false,
        code: ERROR_CODES.POLICY_BLOCKED,
        message: 'Named slot manager never substitutes a blank slot for personal Chrome',
      };
    }
    const slotDir = getSlotDir(slotId);
    if (!slotDir) {
      return { ok: false, code: 'invalid_slot_id', message: `Unknown or invalid slot '${slotId}'` };
    }
    const meta = readSlotMeta(slotDir);
    if (!meta) {
      return { ok: false, code: 'slot_not_found', message: `Named slot '${slotId}' does not exist` };
    }
    if (stopping.has(slotId)) {
      try { await stopping.get(slotId); } catch {}
      if (signal?.aborted) return makeSlotAbortedResult(signal);
    }
    if (running.has(slotId)) {
      if (signal?.aborted) return makeSlotAbortedResult(signal);
      if (slotConfigMatches(running.get(slotId), meta)) {
        reaper.touch(slotId);
        return { ok: true, alreadyRunning: true, ...running.get(slotId) };
      }
      stopSlot(slotId, 'config_changed');
      if (stopping.has(slotId)) {
        try { await stopping.get(slotId); } catch {}
        if (signal?.aborted) return makeSlotAbortedResult(signal);
      }
    }

    if (meta.proxyRequired) {
      if (signal?.aborted) return makeSlotAbortedResult(signal);
      const proxyCheck = await checkProxyReachable({
        proxyServer: meta.proxyServer,
        timeoutMs: Math.min(timeoutMs, 2000),
        probeTcp,
        signal,
      });
      if (signal?.aborted || proxyCheck.aborted || proxyCheck.code === 'revoked') {
        return makeSlotAbortedResult(signal);
      }
      if (!proxyCheck.ok) {
        return {
          ok: false,
          code: ERROR_CODES.PROXY_UNAVAILABLE,
          message: `${proxyCheck.message}; refusing direct fallback`,
        };
      }
    }

    if (signal?.aborted) return makeSlotAbortedResult(signal);
    const plan = resolveLaunchPlan(meta);
    if (!plan.ok) return plan;

    if (signal?.aborted) return makeSlotAbortedResult(signal);
    const lock = acquireSlotLock(slotDir, slotId);
    if (!lock.ok) return lock;

    if (signal?.aborted) {
      releaseSlotLock(lock.lockPath);
      return makeSlotAbortedResult(signal);
    }

    const idleTimeoutMs = normalizeIdleTimeoutMs(meta.idleTimeoutMs);
    if (plan.resolvedEngine === 'lightpanda') {
      if (meta.proxyRequired || meta.proxyServer) {
        releaseSlotLock(lock.lockPath);
        return {
          ok: false,
          code: ERROR_CODES.PROXY_UNAVAILABLE,
          message: 'Lightpanda engine does not support proxy-configured slots; use chrome-headless-shell or chrome',
        };
      }
      const lpRes = await launchLightpandaSlot({
        slotId,
        alias: meta.alias,
        slotDir,
        exePath: plan.exePath,
        spawnImpl,
        inspectPidPort: effectiveInspectPidPort,
        fsImpl,
        platform,
        now,
        timeoutMs,
        pollIntervalMs,
        signal,
        fetchImpl,
        ...(allocatePort ? { allocatePort } : {}),
      });
      if (!lpRes.ok) {
        releaseSlotLock(lock.lockPath);
        return lpRes;
      }
      const record = {
        ...lpRes,
        lockPath: lock.lockPath,
        proxyServer: meta.proxyServer,
        proxyRequired: meta.proxyRequired,
        mode: normalizeSlotMode(meta.mode),
        engine: normalizeSlotEngine(meta.engine),
        fallbackReason: plan.fallbackReason,
      };
      running.set(slotId, record);
      reaper.register(slotId, { idleTimeoutMs });
      record.child?.once?.('exit', () => {
        if (running.get(slotId) === record) {
          running.delete(slotId);
          reaper.unregister(slotId);
          releaseSlotLock(lock.lockPath);
          notifySlotStopped(slotId, 'process_exit');
        }
      });
      return { ok: true, ...record };
    }

    const exePath = plan.exePath;
    const launchStartedAt = now();
    const args = buildChromeArgs({ slotDir, proxyServer: meta.proxyServer, headless: plan.headlessFlag });
    let child;
    try {
      child = spawnImpl(exePath, args, {
        shell: false,
        windowsHide: true,
        detached: false,
        stdio: 'ignore',
      });
    } catch (err) {
      releaseSlotLock(lock.lockPath);
      return { ok: false, code: 'slot_spawn_failed', message: String(err?.message || err) };
    }

    const abortFreshSpawn = () => {
      try { child.kill?.('SIGKILL'); } catch {}
      releaseSlotLock(lock.lockPath);
      return makeSlotAbortedResult(signal);
    };

    if (signal?.aborted) return abortFreshSpawn();

    // Allow small Windows NTFS mtime quantum skew (~15.6ms) vs Date.now()
    const minPortMtimeMs = Math.max(0, launchStartedAt - 25);
    const defaultTimeoutMs = platform === 'win32' ? 15000 : 5000;
    const deadline = now() + Math.max(50, Number(timeoutMs) || defaultTimeoutMs);
    let verification = null;
    while (now() <= deadline) {
      if (signal?.aborted) return abortFreshSpawn();
      verification = await verifySlotOwnership({
        slotDir,
        slotsRoot: rootDir,
        pid: child.pid,
        expectedExePath: exePath,
        minMtimeMs: minPortMtimeMs,
        inspectPidPort: effectiveInspectPidPort,
        fsImpl,
        platform,
      });
      if (signal?.aborted) return abortFreshSpawn();
      if (verification.ok) break;
      if (
        verification.failedFactor !== 'devtools_port_file' &&
        verification.failedFactor !== 'devtools_port_stale' &&
        verification.failedFactor !== 'port_ownership'
      ) {
        break;
      }
      await sleepAbortable(pollIntervalMs, signal);
    }

    if (signal?.aborted) return abortFreshSpawn();

    if (!verification?.ok) {
      try { child.kill?.('SIGKILL'); } catch {}
      releaseSlotLock(lock.lockPath);
      return {
        ok: false,
        code: 'slot_verification_failed',
        failedFactor: verification?.failedFactor || 'unknown',
        message: verification?.message || 'Failed 4-factor slot launch verification',
      };
    }

    const record = {
      id: slotId,
      alias: meta.alias,
      pid: child.pid,
      port: verification.port,
      wsUrl: verification.wsUrl,
      slotDir: verification.slotDir,
      exePath,
      lockPath: lock.lockPath,
      child,
      proxyServer: meta.proxyServer,
      proxyRequired: meta.proxyRequired,
      mode: normalizeSlotMode(meta.mode),
      engine: normalizeSlotEngine(meta.engine),
      resolvedEngine: plan.resolvedEngine,
      fallbackReason: plan.fallbackReason,
      startedAt: now(),
    };
    running.set(slotId, record);
    reaper.register(slotId, { idleTimeoutMs });
    child.once?.('exit', () => {
      if (running.get(slotId) === record) {
        running.delete(slotId);
        reaper.unregister(slotId);
        releaseSlotLock(lock.lockPath);
        notifySlotStopped(slotId, 'process_exit');
      }
    });

    return { ok: true, ...record };
  }

  function stopSlot(slotId, reason = 'stopped') {
    const record = running.get(slotId);
    if (!record) return false;
    running.delete(slotId);
    reaper.unregister(slotId);
    notifySlotStopped(slotId, reason);

    const hasRealPid = Number.isInteger(Number(record.pid)) && Number(record.pid) > 0;
    const isMockChild = Boolean(record.child && typeof record.child.pid === 'number' && typeof record.child.kill === 'function' && record.child.stdin === undefined && record.child.stdout === undefined);
    if (!hasRealPid || isMockChild) {
      try { record.child?.kill?.('SIGTERM'); } catch {}
      releaseSlotLock(record.lockPath);
      return true;
    }

    const cleanupPromise = (async () => {
      try {
        await killProcessTree(record.pid, { platform, execFileImpl });
      } catch {
        try { record.child?.kill?.('SIGTERM'); } catch {}
      } finally {
        releaseSlotLock(record.lockPath);
        if (stopping.get(slotId) === cleanupPromise) stopping.delete(slotId);
      }
    })();
    stopping.set(slotId, cleanupPromise);
    return true;
  }

  function listSlots() {
    let entries = [];
    try {
      entries = fsImpl.readdirSync(rootDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const out = [];
    for (const dirent of entries) {
      if (!dirent.isDirectory()) continue;
      const slotDir = path.join(rootDir, dirent.name);
      const meta = readSlotMeta(slotDir);
      if (!meta) continue;
      const active = running.get(meta.id) || null;
      const idleState = reaper.getState(meta.id);
      out.push({
        id: meta.id,
        alias: meta.alias,
        proxyServer: meta.proxyServer,
        proxyRequired: Boolean(meta.proxyRequired),
        mode: normalizeSlotMode(meta.mode),
        engine: normalizeSlotEngine(meta.engine),
        idleTimeoutMs: normalizeIdleTimeoutMs(meta.idleTimeoutMs),
        running: Boolean(active),
        pid: active?.pid || null,
        wsUrl: active?.wsUrl || null,
        resolvedEngine: active?.resolvedEngine || null,
        fallbackReason: active?.fallbackReason || null,
        lastActivityAt: idleState?.lastActivityAt || null,
      });
    }
    return out;
  }

  function onSlotStopped(fn) {
    if (typeof fn !== 'function') return () => {};
    stopListeners.add(fn);
    return () => { stopListeners.delete(fn); };
  }

  return {
    slotsRoot: rootDir,
    inspectPidPort: effectiveInspectPidPort,
    createSlot,
    launchSlot,
    ensureSlotRunning: launchSlot,
    stopSlot,
    waitForSlotStopped: (slotId) => stopping.get(slotId) || Promise.resolve(),
    listSlots,
    onSlotStopped,
    touchSlot: (slotId) => reaper.touch(slotId),
    setSlotBusy: (slotId, busy) => reaper.markBusy(slotId, busy ? 1 : -1),
    sweepIdleSlots: () => reaper.sweepNow(),
    dispose: () => reaper.dispose(),
    getRunningSlot: (slotId) => running.get(slotId) || null,
  };
}
