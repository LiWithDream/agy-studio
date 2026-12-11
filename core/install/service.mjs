/**
 * Cross-platform Core Daemon & macOS Auto-Update LaunchAgent service lifecycle
 * helpers extracted from `install.mjs`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import {
  disableWinCoreDaemon,
  ensureWinCoreDaemon,
  getWinShortcutPath,
  getWinStartupVbsPath,
  inspectWinCoreDaemon,
} from '../daemon/win-service.mjs';
import {
  AUTOSYNC_LABEL,
  AUTOSYNC_PLIST,
  CORE_DAEMON_SCRIPT,
  DAEMON_LABEL,
  DAEMON_LOG_FILE,
  DAEMON_PLIST,
  HOME,
  LAUNCHD_LOG_FILE,
  LEGACY_AUTOSYNC_PLIST,
  NO_LAUNCHD,
  PID_FILE,
  REPO_ROOT,
  STATE_DIR,
  USER_DIR,
  WIN_DAEMON_META_FILE,
  WIN_STOP_SIGNAL_FILE,
  isMatchingDaemonPid,
  readJsonSafe,
  readTextSafe,
  sleepSync,
  stableNodePath,
  writeFileAtomic,
  xmlEscape,
} from './paths.mjs';

function xmlUnescape(s) {
  return String(s ?? '')
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

function escapeSystemdExecArg(s) {
  return String(s ?? '')
    .replace(/[\r\n]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/%/g, '%%')
    .replace(/\$/g, '$$$$');
}

function parseStrictPid(raw) {
  const m = String(raw ?? '').trim().match(/^(\d+)$/);
  if (!m) return 0;
  const num = Number(m[1]);
  return Number.isSafeInteger(num) && num > 0 ? num : 0;
}

function isPathInsideTmp(targetPath, tmpDir = os.tmpdir()) {
  try {
    const tmpRoot = fs.realpathSync(tmpDir);
    const realTarget = fs.realpathSync(targetPath);
    const prefix = tmpRoot.endsWith(path.sep) ? tmpRoot : `${tmpRoot}${path.sep}`;
    return realTarget === tmpRoot || realTarget.startsWith(prefix);
  } catch {
    return false;
  }
}

export function getWinStartupVbsFile(home = HOME, env = process.env) {
  return getWinStartupVbsPath(home, env);
}

export function getLinuxSystemdUnitPath(home = HOME) {
  return path.join(home, '.config', 'systemd', 'user', 'anti-claude-daemon.service');
}

export function waitForActiveRelaunchWindow(
  maxWaitMs = 5000,
  { stateDir = STATE_DIR, nowFn = Date.now, sleepFn = sleepSync } = {}
) {
  const intentFile = path.join(stateDir, 'relaunch-intent.json');
  const deadline = nowFn() + maxWaitMs;
  while (nowFn() < deadline) {
    const intent = readJsonSafe(intentFile, null);
    if (!intent || typeof intent.startedAt !== 'number' || !Number.isFinite(intent.startedAt) || nowFn() - intent.startedAt > 15000) {
      return;
    }
    sleepFn(200);
  }
}

export function spawnDetachedDaemon(
  nodePath,
  { daemonLogFile = DAEMON_LOG_FILE, daemonScript = CORE_DAEMON_SCRIPT, userDir = USER_DIR, spawnFn = spawn } = {}
) {
  let logFd = null;
  let stdio = 'ignore';
  try {
    fs.mkdirSync(path.dirname(daemonLogFile), { recursive: true });
    logFd = fs.openSync(daemonLogFile, 'a');
    stdio = ['ignore', logFd, logFd];
  } catch {}
  try {
    const child = spawnFn(nodePath, [daemonScript, '--user-dir', userDir], {
      detached: true,
      windowsHide: true,
      stdio
    });
    child.on?.('error', () => {});
    child.unref?.();
    return child.pid;
  } finally {
    if (logFd !== null) {
      try {
        fs.closeSync(logFd);
      } catch {}
    }
  }
}

export function ensureCoreDaemon({
  createShortcut = true,
  platform = process.platform,
  noLaunchd = NO_LAUNCHD,
  home = HOME,
  env = process.env,
  repoRoot = REPO_ROOT,
  tmpDir = os.tmpdir(),
  stateDir = STATE_DIR,
  userDir = USER_DIR,
  pidFile = PID_FILE,
  daemonPlist = DAEMON_PLIST,
  daemonLabel = DAEMON_LABEL,
  daemonScript = CORE_DAEMON_SCRIPT,
  daemonLogFile = DAEMON_LOG_FILE,
  winStopFile = WIN_STOP_SIGNAL_FILE,
  winMetaFile = WIN_DAEMON_META_FILE,
  nodePathOverride = null,
  execFileSyncFn = execFileSync,
  spawnDetachedFn = null,
  sleepFn = sleepSync,
  nowFn = Date.now,
  uidOverride = null,
  ensureWinCoreDaemonFn = ensureWinCoreDaemon,
  isMatchingPidFn = isMatchingDaemonPid,
} = {}) {
  if (noLaunchd) return { ok: true, skipped: 'launchd_disabled' };
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(userDir, { recursive: true });
  const nodePath = nodePathOverride || stableNodePath();
  const spawnDaemon =
    spawnDetachedFn ||
    ((np) => spawnDetachedDaemon(np, { daemonLogFile, daemonScript, userDir }));

  if (platform === 'darwin') {
    if (isPathInsideTmp(repoRoot, tmpDir)) {
      const pid = spawnDaemon(nodePath);
      return { ok: true, mode: 'detached_temp', pid };
    }
    fs.mkdirSync(path.dirname(daemonPlist), { recursive: true });
    const envPath = Array.from(
      new Set(['/opt/homebrew/bin', '/usr/local/bin', path.dirname(nodePath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'])
    ).join(':');
    const plistXml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(daemonLabel)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(nodePath)}</string>
    <string>${xmlEscape(daemonScript)}</string>
    <string>--user-dir</string>
    <string>${xmlEscape(userDir)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xmlEscape(envPath)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>${xmlEscape(daemonLogFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(daemonLogFile)}</string>
</dict>
</plist>
`;
    writeFileAtomic(daemonPlist, plistXml);
    waitForActiveRelaunchWindow(5000, { stateDir, nowFn, sleepFn });
    const uid = uidOverride ?? (typeof process.getuid === 'function' ? process.getuid() : 501);
    const serviceTarget = `gui/${uid}/${daemonLabel}`;
    let hadLoaded = false;
    try {
      execFileSyncFn('launchctl', ['print', serviceTarget], { stdio: 'ignore', timeout: 2000 });
      hadLoaded = true;
    } catch {}
    if (hadLoaded) {
      try {
        execFileSyncFn('launchctl', ['bootout', `gui/${uid}`, daemonPlist], { stdio: 'ignore', timeout: 4000 });
      } catch {}
      /* Wait for launchd teardown to complete before calling bootstrap (prevents race -> Bootstrap failed: 5) */
      const teardownDeadline = nowFn() + 1800;
      while (nowFn() < teardownDeadline) {
        try {
          execFileSyncFn('launchctl', ['print', serviceTarget], { stdio: 'ignore', timeout: 1000 });
          sleepFn(120);
        } catch {
          break;
        }
      }
    }
    try {
      execFileSyncFn('launchctl', ['enable', serviceTarget], { stdio: 'ignore', timeout: 2000 });
    } catch {}
    let bootErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        execFileSyncFn('launchctl', ['bootstrap', `gui/${uid}`, daemonPlist], { stdio: 'pipe', timeout: 5000 });
        bootErr = null;
        break;
      } catch (err) {
        bootErr = err;
        const msg = String(err?.stderr || err?.message || '');
        if (/already loaded|already bootstrapped/i.test(msg)) {
          try {
            execFileSyncFn('launchctl', ['kickstart', '-k', serviceTarget], { stdio: 'ignore', timeout: 4000 });
            bootErr = null;
            break;
          } catch (kErr) {
            bootErr = kErr;
          }
        }
        if (attempt < 2) sleepFn(250 * (attempt + 1));
      }
    }
    if (bootErr) {
      const pid = spawnDaemon(nodePath);
      if (pid) {
        return {
          ok: true,
          label: daemonLabel,
          plist: daemonPlist,
          node: nodePath,
          pid,
          fallbackDetached: true,
          launchctlNote: String(bootErr?.stderr || bootErr?.message).trim()
        };
      }
      return { ok: false, reason: `launchctl_bootstrap_failed: ${String(bootErr?.stderr || bootErr?.message).trim()}`, plist: daemonPlist };
    }
    /* plist sets RunAtLoad=true + KeepAlive=true, so successful bootstrap already starts the daemon once */
    return { ok: true, label: daemonLabel, plist: daemonPlist, node: nodePath };
  }

  if (platform === 'win32') {
    return ensureWinCoreDaemonFn({
      nodePath,
      daemonScript,
      userDir,
      stateDir,
      pidFile,
      stopFile: winStopFile,
      metaFile: winMetaFile,
      vbsPath: getWinStartupVbsFile(home, env),
      shortcutPath: getWinShortcutPath(home, env),
      createShortcut,
      noLaunchd,
      spawnDetachedFn: spawnDaemon,
      isMatchingPidFn,
    });
  }

  const unitPath = getLinuxSystemdUnitPath(home);
  const unit = `[Unit]\nDescription=Anti-Claude CDP Daemon\nAfter=default.target\n\n[Service]\nExecStart="${escapeSystemdExecArg(nodePath)}" "${escapeSystemdExecArg(daemonScript)}" --user-dir "${escapeSystemdExecArg(userDir)}"\nRestart=always\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n`;
  try {
    writeFileAtomic(unitPath, unit);
    execFileSyncFn('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore', timeout: 4000 });
    execFileSyncFn('systemctl', ['--user', 'enable', '--now', 'anti-claude-daemon.service'], { stdio: 'ignore', timeout: 5000 });
    execFileSyncFn('systemctl', ['--user', 'restart', 'anti-claude-daemon.service'], { stdio: 'ignore', timeout: 5000 });
    return { ok: true, systemdUnit: unitPath };
  } catch {
    const pid = spawnDaemon(nodePath);
    return { ok: true, mode: 'detached', pid };
  }
}

export function disableCoreDaemon({
  platform = process.platform,
  noLaunchd = NO_LAUNCHD,
  home = HOME,
  env = process.env,
  pidFile = PID_FILE,
  daemonPlist = DAEMON_PLIST,
  winStopFile = WIN_STOP_SIGNAL_FILE,
  winMetaFile = WIN_DAEMON_META_FILE,
  execFileSyncFn = execFileSync,
  killFn = process.kill,
  uidOverride = null,
  disableWinCoreDaemonFn = disableWinCoreDaemon,
  isMatchingPidFn = isMatchingDaemonPid,
} = {}) {
  if (platform === 'win32') {
    return disableWinCoreDaemonFn({
      pidFile,
      stopFile: winStopFile,
      metaFile: winMetaFile,
      vbsPath: getWinStartupVbsFile(home, env),
      shortcutPath: getWinShortcutPath(home, env),
      noLaunchd,
      isMatchingPidFn,
    });
  }
  let stopped = false;
  if (platform === 'darwin') {
    if (fs.existsSync(daemonPlist)) {
      if (!noLaunchd) {
        const uid = uidOverride ?? (typeof process.getuid === 'function' ? process.getuid() : 501);
        try {
          execFileSyncFn('launchctl', ['bootout', `gui/${uid}`, daemonPlist], { stdio: 'ignore' });
        } catch {}
      }
      fs.rmSync(daemonPlist, { force: true });
      stopped = true;
    }
  } else {
    const unitPath = getLinuxSystemdUnitPath(home);
    if (fs.existsSync(unitPath)) {
      if (!noLaunchd) {
        try {
          execFileSyncFn('systemctl', ['--user', 'disable', '--now', 'anti-claude-daemon.service'], { stdio: 'ignore', timeout: 4000 });
        } catch {}
      }
      fs.rmSync(unitPath, { force: true });
      stopped = true;
    }
  }

  if (fs.existsSync(pidFile)) {
    const pid = parseStrictPid(readTextSafe(pidFile));
    if (pid > 0 && !noLaunchd && isMatchingPidFn(pid)) {
      try {
        killFn(pid, 'SIGTERM');
      } catch {}
    }
    fs.rmSync(pidFile, { force: true });
    stopped = true;
  }
  return { stopped };
}

export function inspectCoreDaemon({
  platform = process.platform,
  home = HOME,
  env = process.env,
  pidFile = PID_FILE,
  daemonPlist = DAEMON_PLIST,
  daemonLabel = DAEMON_LABEL,
  winMetaFile = WIN_DAEMON_META_FILE,
  inspectWinCoreDaemonFn = inspectWinCoreDaemon,
  isMatchingPidFn = isMatchingDaemonPid,
} = {}) {
  if (platform === 'win32') {
    return inspectWinCoreDaemonFn({
      pidFile,
      metaFile: winMetaFile,
      vbsPath: getWinStartupVbsFile(home, env),
      isMatchingPidFn,
    });
  }
  let pidAlive = false;
  let pid = null;
  if (fs.existsSync(pidFile)) {
    const parsed = parseStrictPid(readTextSafe(pidFile));
    if (parsed > 0) {
      pid = parsed;
      pidAlive = isMatchingPidFn(parsed);
    }
  }
  if (platform === 'darwin') {
    const xml = fs.existsSync(daemonPlist) ? readTextSafe(daemonPlist) : null;
    if (!xml) return { installed: false, running: pidAlive, pid };
    const m = xml.match(/<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]+)<\/string>\s*<string>([^<]+)<\/string>/);
    const nodePath = m ? xmlUnescape(m[1]) : null;
    const scriptPath = m ? xmlUnescape(m[2]) : null;
    return {
      installed: true,
      running: pidAlive,
      pid,
      label: daemonLabel,
      nodePath,
      nodeExists: Boolean(nodePath && fs.existsSync(nodePath)),
      scriptPath,
      scriptExists: Boolean(scriptPath && fs.existsSync(scriptPath))
    };
  }
  const unitPath = getLinuxSystemdUnitPath(home);
  return { installed: fs.existsSync(unitPath), running: pidAlive, pid, systemdUnit: unitPath };
}

export function enableMacAutoUpdateAgent({
  platform = process.platform,
  noLaunchd = NO_LAUNCHD,
  repoRoot = REPO_ROOT,
  tmpDir = os.tmpdir(),
  stateDir = STATE_DIR,
  autosyncPlist = AUTOSYNC_PLIST,
  legacyAutosyncPlist = LEGACY_AUTOSYNC_PLIST,
  autosyncLabel = AUTOSYNC_LABEL,
  launchdLogFile = LAUNCHD_LOG_FILE,
  nodePathOverride = null,
  execFileSyncFn = execFileSync,
  uidOverride = null,
} = {}) {
  if (platform !== 'darwin') return { ok: false, reason: 'macos_launchd_only' };
  if (noLaunchd) return { ok: false, reason: 'launchd_disabled' };
  if (isPathInsideTmp(repoRoot, tmpDir)) {
    return { ok: false, reason: 'repo_in_temp_dir: clone to a permanent path (e.g. ~/Developer) before enabling auto-update' };
  }
  fs.mkdirSync(path.dirname(autosyncPlist), { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  const nodePath = nodePathOverride || stableNodePath();
  const envPath = Array.from(
    new Set(['/opt/homebrew/bin', '/usr/local/bin', path.dirname(nodePath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'])
  ).join(':');
  const plistXml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(autosyncLabel)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(nodePath)}</string>
    <string>${xmlEscape(path.join(repoRoot, 'install.mjs'))}</string>
    <string>sync-upgrade</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xmlEscape(envPath)}</string>
  </dict>
  <key>WatchPaths</key>
  <array>
    <string>/Applications/Antigravity.app/Contents/Info.plist</string>
    <string>/Applications/Antigravity.app/Contents/Resources/app.asar</string>
  </array>
  <key>StartInterval</key>
  <integer>43200</integer>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>RunAtLoad</key>
  <false/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(launchdLogFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(launchdLogFile)}</string>
</dict>
</plist>
`;
  writeFileAtomic(autosyncPlist, plistXml);
  const uid = uidOverride ?? (typeof process.getuid === 'function' ? process.getuid() : 501);
  if (fs.existsSync(legacyAutosyncPlist)) {
    try {
      execFileSyncFn('launchctl', ['bootout', `gui/${uid}`, legacyAutosyncPlist], { stdio: 'ignore' });
    } catch {}
    fs.rmSync(legacyAutosyncPlist, { force: true });
  }
  try {
    execFileSyncFn('launchctl', ['bootout', `gui/${uid}`, autosyncPlist], { stdio: 'ignore' });
  } catch {}
  try {
    execFileSyncFn('launchctl', ['enable', `gui/${uid}/${autosyncLabel}`], { stdio: 'ignore' });
  } catch {}
  try {
    execFileSyncFn('launchctl', ['bootstrap', `gui/${uid}`, autosyncPlist], { stdio: 'pipe' });
  } catch (err) {
    return { ok: false, reason: `launchctl_bootstrap_failed: ${String(err?.stderr || err?.message).trim()}`, plist: autosyncPlist };
  }
  return { ok: true, label: autosyncLabel, plist: autosyncPlist, node: nodePath };
}

export function disableMacAutoUpdateAgent({
  platform = process.platform,
  noLaunchd = NO_LAUNCHD,
  autosyncPlist = AUTOSYNC_PLIST,
  legacyAutosyncPlist = LEGACY_AUTOSYNC_PLIST,
  autosyncLabel = AUTOSYNC_LABEL,
  execFileSyncFn = execFileSync,
  uidOverride = null,
} = {}) {
  if (platform !== 'darwin') return { removed: false };
  const uid = uidOverride ?? (typeof process.getuid === 'function' ? process.getuid() : 501);
  let removed = false;
  for (const plist of [autosyncPlist, legacyAutosyncPlist]) {
    if (!fs.existsSync(plist)) continue;
    if (!noLaunchd) {
      try {
        execFileSyncFn('launchctl', ['bootout', `gui/${uid}`, plist], { stdio: 'ignore' });
      } catch {}
    }
    fs.rmSync(plist, { force: true });
    removed = true;
  }
  return removed ? { removed: true, label: autosyncLabel } : { removed: false };
}

export function inspectAutoUpdateAgent({
  autosyncPlist = AUTOSYNC_PLIST,
  legacyAutosyncPlist = LEGACY_AUTOSYNC_PLIST,
} = {}) {
  const activePlist = fs.existsSync(autosyncPlist) ? autosyncPlist : fs.existsSync(legacyAutosyncPlist) ? legacyAutosyncPlist : null;
  const xml = activePlist ? readTextSafe(activePlist) : null;
  if (!xml) return { installed: false };
  const m = xml.match(/<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]+)<\/string>\s*<string>([^<]+)<\/string>/);
  const nodePath = m ? xmlUnescape(m[1]) : null;
  const scriptPath = m ? xmlUnescape(m[2]) : null;
  return {
    installed: true,
    legacyPlist: activePlist === legacyAutosyncPlist,
    nodePath,
    nodeExists: Boolean(nodePath && fs.existsSync(nodePath)),
    nodeVersionPinned: Boolean(nodePath && /\/Cellar\/|\/\.nvm\/versions\//.test(nodePath)),
    scriptPath,
    scriptExists: Boolean(scriptPath && fs.existsSync(scriptPath))
  };
}
