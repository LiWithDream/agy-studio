/**
 * 2. macOS 2.33+ Cold-Boot `--remote-debugging-port=0` Bootstrap
 */
import fs from 'node:fs';
import path from 'node:path';
import { HOME } from './env.mjs';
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
import { startWinCdpBootstrap } from './cdp-bootstrap-win.mjs';

export { decideBootstrapAutoRelaunchAction };

export const PRESERVED_RELAUNCH_ENV_KEYS = Object.freeze([
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'GRPC_PROXY_EXP',
  'grpc_proxy',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'REQUESTS_CA_BUNDLE',
  'CURL_CA_BUNDLE'
]);
const PRESERVED_RELAUNCH_ENV_SET = new Set(PRESERVED_RELAUNCH_ENV_KEYS);

export function sanitizePreservedEnv(envObj) {
  if (!envObj || typeof envObj !== 'object') return {};
  const out = {};
  for (const [k, rawVal] of Object.entries(envObj)) {
    if (!PRESERVED_RELAUNCH_ENV_SET.has(k)) continue;
    if (typeof rawVal !== 'string' || /[\0\r\n]/.test(rawVal)) continue;
    const trimmed = rawVal.trim();
    if (!trimmed) continue;
    out[k] = trimmed;
  }
  return out;
}

export function stripCredentialEnvForDisk(envObj) {
  const clean = sanitizePreservedEnv(envObj);
  const out = {};
  for (const [k, v] of Object.entries(clean)) {
    if (/^[a-z][a-z0-9+.-]*:\/\/[^/\s]*@/i.test(v)) continue;
    out[k] = v;
  }
  return out;
}

export function extractPreservedEnvFromPsOutput(psEwwOutput, commandLine = '') {
  let raw = String(psEwwOutput || '').trim();
  if (!raw) return {};
  const trimmedCmd = String(commandLine || '').trim();
  if (trimmedCmd && raw.startsWith(trimmedCmd)) {
    const nextCh = raw.charAt(trimmedCmd.length);
    if (!nextCh || /\s/.test(nextCh)) {
      raw = raw.slice(trimmedCmd.length).trim();
    }
  }
  if (!raw) return {};
  const re = /(?:^|\s)([A-Za-z_][A-Za-z0-9_]*)=/g;
  const matches = [];
  let m;
  while ((m = re.exec(raw)) !== null) {
    matches.push({ key: m[1], valStart: m.index + m[0].length, matchStart: m.index });
  }
  if (matches.length === 0) return {};
  const extracted = {};
  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i];
    const end = i + 1 < matches.length ? matches[i + 1].matchStart : raw.length;
    extracted[cur.key] = raw.slice(cur.valStart, end).trim();
  }
  return sanitizePreservedEnv(extracted);
}

export function parseLaunchExtraArgs(cmd, mainBin = '') {
  const rawCmd = String(cmd || '');
  const rest = (mainBin && rawCmd.startsWith(mainBin) ? rawCmd.slice(mainBin.length) : rawCmd).trim();
  if (!rest) return { extraArgs: [], hasCustomProfile: false, hasAmbiguousArgs: false };
  return filterLaunchExtraArgs(rest.split(/\s+/).filter(Boolean), { skipMacPsn: true });
}

export function buildMacOpenArgs(appBundle, extraArgs = [], extraEnv = {}, useNewInstance = true) {
  const argv = useNewInstance ? ['-n', '-a', appBundle] : ['-a', appBundle];
  const cleanEnv = sanitizePreservedEnv(extraEnv);
  for (const [k, v] of Object.entries(cleanEnv)) {
    argv.push('--env', `${k}=${v}`);
  }
  argv.push('--args', ...(Array.isArray(extraArgs) ? extraArgs : []), '--remote-debugging-port=0');
  return argv;
}

/**
 * Wait for a terminated Antigravity process to exit and release its Electron `SingletonLock`,
 * checking both lock release and replacement processes across bounded retries so delayed lock
 * cleanup (e.g. ~900ms) never leaves the app closed.
 */
export async function waitForMacRelaunchReady({
  targetPid,
  hasLock,
  tryClearStaleLock = () => false,
  onReadyToOpen,
  pollMs = 120,
  ...rest
}) {
  return waitForCdpRelaunchReady({
    ...rest,
    targetPid,
    hasLock,
    pollMs,
    onLockFree: async () => {
      await onReadyToOpen();
      return { relaunched: true };
    },
    onLockTimeout: async () => {
      if (tryClearStaleLock(targetPid) && !hasLock()) {
        await onReadyToOpen();
        return { relaunched: true, staleLockCleared: true };
      }
      return { relaunched: false, reason: 'singleton_lock_held' };
    },
  });
}

export function startMacCdpBootstrap() {
  if (!canStartCdpBootstrap('darwin')) return;
  const appDataDir = path.join(HOME, 'Library', 'Application Support', 'Antigravity');
  const portFile = path.join(appDataDir, 'DevToolsActivePort');
  const singletonLock = path.join(appDataDir, 'SingletonLock');
  const candidateApps = [
    '/Applications/Antigravity.app',
    path.join(HOME, 'Applications', 'Antigravity.app'),
  ];

  const parseEtimeSec = (raw) => {
    const s = String(raw || '').trim();
    let days = 0;
    let rest = s;
    if (s.includes('-')) {
      const [d, r] = s.split('-', 2);
      days = parseInt(d, 10) || 0;
      rest = r;
    }
    const parts = rest.split(':').map((x) => parseInt(x, 10) || 0);
    if (parts.length === 3) return days * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return days * 86400 + parts[0] * 60 + parts[1];
    return Infinity;
  };

  const parseMainProcesses = (stdout) => {
    const list = [];
    for (const line of String(stdout || '').split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(\S+)\s+(.+)$/);
      if (!m) continue;
      const pid = Number(m[1]);
      const age = parseEtimeSec(m[2]);
      const cmd = m[3];
      for (const appBundle of candidateApps) {
        const mainBin = path.join(appBundle, 'Contents', 'MacOS', 'Antigravity');
        if (cmd === mainBin || cmd.startsWith(mainBin + ' ')) {
          list.push({
            pid,
            age,
            appBundle,
            cmd,
            hasCdp: cmd.includes('--remote-debugging-port'),
            ...parseLaunchExtraArgs(cmd, mainBin),
          });
          break;
        }
      }
    }
    return list;
  };

  const hasSingletonLock = () => {
    try {
      fs.lstatSync(singletonLock);
      return true;
    } catch {
      return false;
    }
  };

  const tryClearStaleSingletonLock = (expectedDeadPid) => {
    try {
      const m = String(fs.readlinkSync(singletonLock) || '').match(/-(\d+)$/);
      const lockPid = m ? Number(m[1]) : 0;
      if (!lockPid) return false;
      if (lockPid !== expectedDeadPid) {
        try {
          process.kill(lockPid, 0);
          return false;
        } catch {}
      }
      fs.rmSync(singletonLock, { force: true });
      return true;
    } catch {
      return false;
    }
  };

  const psEnv = Object.assign({}, process.env);
  delete psEnv.COLUMNS;

  const queryMainProcs = async () => {
    const { err, stdout } = await execFileResult('ps', ['-axww', '-o', 'pid=,etime=,command='], {
      timeout: 2500, maxBuffer: 16 * 1024 * 1024, env: psEnv,
    });
    return !err && stdout ? parseMainProcesses(stdout) : [];
  };

  const queryProcessPreservedEnv = async (pid, commandLine = '') => {
    if (!pid) return {};
    const { err, stdout } = await execFileResult('ps', ['eww', '-p', String(pid), '-o', 'command='], {
      timeout: 1500, maxBuffer: 4 * 1024 * 1024, env: psEnv,
    });
    return !err && stdout ? extractPreservedEnvFromPsOutput(stdout, commandLine) : {};
  };

  const openAppWithRetry = async (appBundle, extraArgs = [], extraEnv = {}) => {
    removeFileQuietly(portFile);
    const sanitizedEnv = sanitizePreservedEnv(extraEnv);
    const hasExtraEnv = Object.keys(sanitizedEnv).length > 0;
    const openEnv = hasExtraEnv ? { ...process.env, ...sanitizedEnv } : process.env;
    const attempts = [true, true, false];
    for (let i = 0; i < attempts.length; i++) {
      const useNewInstance = attempts[i];
      let { err, stderr } = await execFileResult(
        '/usr/bin/open',
        buildMacOpenArgs(appBundle, extraArgs, sanitizedEnv, useNewInstance),
        { timeout: 10000, env: openEnv }
      );
      if (err && hasExtraEnv && /(?:unrecognized|unknown|illegal)\s+option/i.test(`${stderr || err.stderr || ''} ${err.message || ''}`)) {
        ({ err } = await execFileResult('/usr/bin/open', buildMacOpenArgs(appBundle, extraArgs, {}, useNewInstance), {
          timeout: 10000, env: openEnv,
        }));
      }
      if (!err) {
        waitPortAndSync(portFile, 40);
        return true;
      }
      console.warn(`[Anti-Claude Daemon] open attempt ${i + 1} failed for ${appBundle}: ${err.message || err}`);
      if (i < attempts.length - 1) await sleep(800);
    }
    return false;
  };

  startCdpBootstrapLoop({
    platform: 'darwin',
    portFile,
    queryMainProcs,
    recoverIntent: async (intent, extraArgs) => {
      const bundle =
        (typeof intent.appBundle === 'string' && fs.existsSync(intent.appBundle) && intent.appBundle) ||
        candidateApps.find((p) => fs.existsSync(p)) ||
        candidateApps[0];
      console.log(`[Anti-Claude Daemon] Recovering interrupted relaunch for ${bundle}`);
      await openAppWithRetry(bundle, extraArgs, sanitizePreservedEnv(intent.extraEnv));
    },
    emptyDelays: [1200, 2200, 3500],
    activePollDelayMs: 750,
    wakeRuntimeKey: 'wakeMacBootstrap',
    getYoungCandidateDelay: (age) => (age < 1 ? 900 : null),
    prepareCandidate: async (candidate, extraArgs) => {
      const appBundle = candidate.appBundle || candidateApps.find((p) => fs.existsSync(p)) || candidateApps[0];
      const extraEnv = await queryProcessPreservedEnv(candidate.pid, candidate.cmd);
      const preservedEnvKeys = Object.keys(extraEnv);
      const envNote = preservedEnvKeys.length > 0 ? `, preserving env keys=[${preservedEnvKeys.join(', ')}]` : '';
      const persistedEnv = stripCredentialEnvForDisk(extraEnv);
      return {
        appBundle,
        extraArgs,
        extraEnv,
        logDetail: `age=${candidate.age}s${envNote}`,
        intentPayload: {
          targetPid: candidate.pid,
          appBundle,
          extraArgs,
          ...(Object.keys(persistedEnv).length > 0 ? { extraEnv: persistedEnv } : {}),
        },
      };
    },
    stopProcess: (targetPid) => {
      try {
        process.kill(targetPid, 'SIGTERM');
        return true;
      } catch {
        return false;
      }
    },
    waitAndRelaunch: async ({ targetPid, isProcessAlive, prep }) => {
      let outcome = await waitForMacRelaunchReady({
        targetPid,
        isProcessAlive,
        listMainProcs: queryMainProcs,
        hasLock: hasSingletonLock,
        tryClearStaleLock: tryClearStaleSingletonLock,
        onReadyToOpen: () => openAppWithRetry(prep.appBundle, prep.extraArgs, prep.extraEnv),
      });

      if (!outcome.relaunched && (outcome.reason === 'exit_timeout' || outcome.reason === 'singleton_lock_held')) {
        const isExitTimeout = outcome.reason === 'exit_timeout';
        await sleep(1500);
        if ((!isExitTimeout || !isProcessAlive(targetPid)) && (await queryMainProcs()).length === 0) {
          if (isExitTimeout && hasSingletonLock()) tryClearStaleSingletonLock(targetPid);
          if ((isExitTimeout || tryClearStaleSingletonLock(targetPid)) && !hasSingletonLock()) {
            await openAppWithRetry(prep.appBundle, prep.extraArgs, prep.extraEnv);
            outcome = isExitTimeout
              ? { relaunched: true, lateExitRecovered: true }
              : { relaunched: true, staleLockCleared: true };
          }
        }
      }
      return outcome;
    },
  });
}

export function startCdpBootstrap() {
  if (process.platform === 'darwin') return startMacCdpBootstrap();
  if (process.platform === 'win32') return startWinCdpBootstrap();
}
