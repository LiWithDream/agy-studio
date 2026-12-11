/**
 * Windows Cold-Boot `--remote-debugging-port=0` Bootstrap
 * - CommandLineToArgvW-compatible tokenizer & round-trip quoter
 * - Low-CPU two-tier process probe (tasklist -> CIM query only when needed)
 * - Antigravity Desktop vs IDE disambiguation + electron child-process exclusion
 * - Graceful WM_CLOSE (`taskkill /PID`, never `/F`) + lockfile wait + breakaway relaunch
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { HOME, WIN_DAEMON_META_FILE, readJsonOrFallback, writeAtomicUtf8 } from './env.mjs';
import {
  canStartCdpBootstrap,
  decideBootstrapAutoRelaunchAction,
  execFileResult,
  filterLaunchExtraArgs,
  removeFileQuietly,
  sleep,
  startCdpBootstrapLoop,
  waitForCdpRelaunchReady,
  waitPortAndSync,
} from './cdp-bootstrap-shared.mjs';
import {
  encodePowerShellBase64,
  ensureWinStudioShortcut,
  getWinShortcutPath,
  isAntigravityDesktopExe,
  psSingleQuote,
} from './win-service.mjs';

export { decideBootstrapAutoRelaunchAction };

/**
 * Tokenize a Win32 command line following `CommandLineToArgvW` backslash/quote rules.
 * Backslashes NOT immediately preceding `"` are treated literally (so `C:\Program Files\` is preserved).
 */
export function tokenizeWinCommandLine(cmdLine) {
  const s = String(cmdLine || '');
  const tokens = [];
  const len = s.length;
  let i = 0;

  while (i < len) {
    while (i < len && (s[i] === ' ' || s[i] === '\t')) i += 1;
    if (i >= len) break;

    let arg = '';
    let inQuotes = false;

    while (i < len) {
      let bsCount = 0;
      while (i < len && s[i] === '\\') {
        bsCount += 1;
        i += 1;
      }

      if (i < len && s[i] === '"') {
        arg += '\\'.repeat(Math.floor(bsCount / 2));
        if (bsCount % 2 === 0) {
          if (inQuotes && s[i + 1] === '"') {
            arg += '"';
            i += 2;
          } else {
            inQuotes = !inQuotes;
            i += 1;
          }
        } else {
          arg += '"';
          i += 1;
        }
        continue;
      }

      if (bsCount > 0) arg += '\\'.repeat(bsCount);
      if (i >= len) break;
      if (!inQuotes && (s[i] === ' ' || s[i] === '\t')) break;
      arg += s[i];
      i += 1;
    }

    tokens.push(arg);
  }
  return tokens;
}

/**
 * Exact inverse of `tokenizeWinCommandLine` for Win32 `CreateProcess` / `Win32_Process.Create`.
 */
export function quoteWinArg(arg) {
  const s = String(arg ?? '');
  if (s.length > 0 && !/[\s\t"]/.test(s)) return s;
  let out = '"';
  let bsCount = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '\\') {
      bsCount += 1;
    } else if (ch === '"') {
      out += '\\'.repeat(bsCount * 2 + 1) + '"';
      bsCount = 0;
    } else {
      if (bsCount > 0) {
        out += '\\'.repeat(bsCount);
        bsCount = 0;
      }
      out += ch;
    }
  }
  if (bsCount > 0) out += '\\'.repeat(bsCount * 2);
  return `${out}"`;
}

export function quoteWinCommandLine(argv) {
  return (Array.isArray(argv) ? argv : []).map(quoteWinArg).join(' ');
}

export function parseWinLaunchExtraArgs(cmdLine, exePath = '') {
  const tokens = tokenizeWinCommandLine(cmdLine);
  // Even if argv[0] differs from exePath (e.g. 8.3 short path vs full path), argv[0] is still the executable token.
  void exePath;
  if (tokens.length <= 1) return { extraArgs: [], hasCustomProfile: false, hasAmbiguousArgs: false };
  return filterLaunchExtraArgs(tokens.slice(1), { caseInsensitive: true });
}

export function parseWinMainProcesses(rawJson, { nowMs = Date.now(), isDesktopExeFn = isAntigravityDesktopExe } = {}) {
  let rows = [];
  if (typeof rawJson === 'string') {
    const trimmed = rawJson.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed);
      rows = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : [];
    } catch {
      return [];
    }
  } else if (Array.isArray(rawJson)) {
    rows = rawJson;
  } else if (rawJson && typeof rawJson === 'object') {
    rows = [rawJson];
  }

  const list = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const pid = Number(row.ProcessId);
    const exePath = typeof row.ExecutablePath === 'string' ? row.ExecutablePath.trim() : '';
    const cmd = typeof row.CommandLine === 'string' ? row.CommandLine.trim() : '';
    if (!Number.isInteger(pid) || pid <= 0 || !exePath || !cmd) continue;
    if (/(?:^|\s)--type=/i.test(cmd)) continue;
    if (!isDesktopExeFn(exePath)) continue;
    const createdMs = Number(row.CreatedMs);
    const age = Number.isFinite(createdMs) && createdMs > 0 ? Math.max(0, (nowMs - createdMs) / 1000) : Infinity;
    list.push({
      pid,
      age,
      exePath,
      cmd,
      hasCdp: /--remote-debugging-port(?:=|\s|$)/i.test(cmd),
      ...parseWinLaunchExtraArgs(cmd, exePath),
    });
  }
  return list;
}

export function buildWinCimCreateScript(commandLine, workingDir) {
  return [
    `$res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${psSingleQuote(commandLine)}; CurrentDirectory = ${psSingleQuote(workingDir)} }`,
    `if ($null -eq $res -or $res.ReturnValue -ne 0) { exit 1 }`,
  ].join('; ');
}

export async function waitForWinRelaunchReady({
  hasLockfile,
  onReadyToOpen,
  pollMs = 150,
  ...rest
}) {
  return waitForCdpRelaunchReady({
    ...rest,
    hasLock: hasLockfile,
    pollMs,
    onLockFree: async () => {
      const launched = await onReadyToOpen();
      return launched === false ? { relaunched: false, reason: 'launch_failed' } : { relaunched: true };
    },
    onLockTimeout: async () => {
      // Target PID already exited after WM_CLOSE; launch anyway rather than leaving Antigravity gone.
      // Chromium single-instance lock either cleans stale lockfiles or forwards to any live holder.
      const launched = await onReadyToOpen();
      return launched === false
        ? { relaunched: false, reason: 'lockfile_held_launch_failed' }
        : { relaunched: true, reason: 'lockfile_timeout_launched' };
    },
  });
}

export function startWinCdpBootstrap() {
  if (!canStartCdpBootstrap('win32')) return;
  const appDataDir = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');
  const agyAppData = path.join(appDataDir, 'Antigravity');
  const portFile = path.join(agyAppData, 'DevToolsActivePort');
  const lockfile = path.join(agyAppData, 'lockfile');

  const hasLockfile = () => {
    try {
      return fs.existsSync(lockfile);
    } catch {
      return false;
    }
  };

  const hasTasklistAntigravity = async () => {
    const { err, stdout } = await execFileResult('tasklist', ['/FI', 'IMAGENAME eq Antigravity.exe', '/FO', 'CSV', '/NH'], {
      timeout: 2000, windowsHide: true, encoding: 'utf8',
    });
    return !err && Boolean(stdout) && /"antigravity\.exe"/i.test(stdout);
  };

  const queryMainProcs = async () => {
    if (!(await hasTasklistAntigravity())) return [];
    const ps = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      `$procs = @(Get-CimInstance Win32_Process -Filter "Name='Antigravity.exe'" | Select-Object ProcessId,ExecutablePath,CommandLine,@{N='CreatedMs';E={[int64]([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}})`,
      '$procs | ConvertTo-Json -Compress',
    ].join('; ');
    const { err, stdout } = await execFileResult('powershell', ['-NoProfile', '-EncodedCommand', encodePowerShellBase64(ps)], {
      timeout: 4500, maxBuffer: 8 * 1024 * 1024, windowsHide: true, encoding: 'utf8',
    });
    return !err && stdout ? parseWinMainProcesses(stdout) : [];
  };

  const launchWinAppBreakaway = async (exePath, extraArgs = []) => {
    removeFileQuietly(portFile);
    const cleanArgs = Array.isArray(extraArgs) ? extraArgs : [];
    const shortcutPath = getWinShortcutPath();
    let meta = readJsonOrFallback(WIN_DAEMON_META_FILE, null);
    const norm = (s) => String(s || '').replace(/\\/g, '/').toLowerCase();
    if (
      meta &&
      typeof meta.shortcutExePath === 'string' &&
      norm(meta.shortcutExePath) !== norm(exePath) &&
      fs.existsSync(meta.shortcutPath || shortcutPath)
    ) {
      const targetShortcut = meta.shortcutPath || shortcutPath;
      const refreshed = ensureWinStudioShortcut({ exePath, shortcutPath: targetShortcut, enabled: true });
      if (refreshed.ok) {
        meta = { ...meta, shortcutPath: targetShortcut, shortcutExePath: exePath, updatedAt: Date.now() };
        try {
          writeAtomicUtf8(WIN_DAEMON_META_FILE, `${JSON.stringify(meta, null, 2)}\n`);
        } catch {}
      }
    }
    const canUseShortcut =
      cleanArgs.length === 0 &&
      fs.existsSync(shortcutPath) &&
      typeof meta?.shortcutExePath === 'string' &&
      norm(meta.shortcutExePath) === norm(exePath);

    if (canUseShortcut) {
      const { err } = await execFileResult('explorer.exe', [shortcutPath], { timeout: 5000, windowsHide: true });
      // explorer.exe often exits with code 1 even after delegating shell launch; verify asynchronously below
      if (!err || err.code === 1) {
        waitPortAndSync(portFile, 45);
        return true;
      }
    }

    const cmdLine = quoteWinCommandLine([exePath, ...cleanArgs, '--remote-debugging-port=0']);
    const cimScript = buildWinCimCreateScript(cmdLine, path.dirname(exePath));
    const { err: cimErr } = await execFileResult(
      'powershell',
      ['-NoProfile', '-EncodedCommand', encodePowerShellBase64(cimScript)],
      { timeout: 6000, windowsHide: true }
    );
    if (!cimErr) {
      waitPortAndSync(portFile, 45);
      return true;
    }

    try {
      const child = spawn(exePath, [...cleanArgs, '--remote-debugging-port=0'], {
        detached: true,
        windowsHide: false,
        stdio: 'ignore',
      });
      child.unref();
      waitPortAndSync(portFile, 45);
      return Boolean(child.pid);
    } catch {
      return false;
    }
  };

  const requestWmClose = async (targetPid) => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const { err } = await execFileResult('taskkill', ['/PID', String(targetPid)], { timeout: 3000, windowsHide: true });
      if (!err) return true;
      if (attempt === 0) await sleep(600);
    }
    return false;
  };

  startCdpBootstrapLoop({
    platform: 'win32',
    portFile,
    queryMainProcs,
    matchIntent: (intent) => intent.platform === 'win32',
    recoverIntent: async (intent, extraArgs) => {
      if (typeof intent.exePath !== 'string' || !fs.existsSync(intent.exePath)) return;
      console.log(`[Anti-Claude Daemon] Recovering interrupted Windows relaunch for ${intent.exePath}`);
      await launchWinAppBreakaway(intent.exePath, extraArgs);
    },
    emptyDelays: [1500, 2500, 4000],
    activePollDelayMs: 1000,
    getYoungCandidateDelay: (age) => (age < 3 ? Math.max(700, Math.ceil((3 - age) * 1000)) : null),
    prepareCandidate: (candidate, extraArgs) => ({
      exePath: candidate.exePath,
      extraArgs,
      logDetail: `age=${candidate.age.toFixed(1)}s`,
      intentPayload: { platform: 'win32', targetPid: candidate.pid, exePath: candidate.exePath, extraArgs },
    }),
    stopProcess: requestWmClose,
    onStopFailed: (targetPid) => {
      console.warn(`[Anti-Claude Daemon] Graceful WM_CLOSE did not succeed for PID ${targetPid}; leaving Antigravity running`);
    },
    waitAndRelaunch: ({ targetPid, isProcessAlive, prep }) =>
      waitForWinRelaunchReady({
        targetPid,
        isProcessAlive,
        listMainProcs: queryMainProcs,
        hasLockfile,
        onReadyToOpen: () => launchWinAppBreakaway(prep.exePath, prep.extraArgs),
      }),
  });
}
