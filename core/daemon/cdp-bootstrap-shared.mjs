/**
 * Shared platform-neutral cold-boot `--remote-debugging-port=0` bootstrap helpers
 * and polling/relaunch orchestration used by both macOS and Windows bootstraps.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import {
  HOME,
  NO_CDP_BOOTSTRAP,
  RELAUNCH_INTENT_FILE,
  RUN_ONCE,
  attachedTargets,
  readJsonOrFallback,
  readPort,
  runtimeState,
  writeAtomicUtf8,
} from './env.mjs';
import { getActiveConfig, rebuildBundleIfNeeded } from './prefs-bundle.mjs';

export const VALUE_TAKING_PROXY_FLAGS = new Set([
  '--proxy-server',
  '--proxy-bypass-list',
  '--proxy-pac-url',
  '--host-resolver-rules',
  '--ignore-certificate-errors-spki-list',
]);

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function removeFileQuietly(filePath) {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {}
}

export function execFileResult(file, args, options) {
  return new Promise((resolve) => {
    execFile(file, args, options, (err, stdout, stderr) => resolve({ err: err || null, stdout, stderr }));
  });
}

export function canStartCdpBootstrap(
  platform,
  { currentPlatform = process.platform, runOnce = RUN_ONCE, noCdpBootstrap = NO_CDP_BOOTSTRAP } = {}
) {
  return currentPlatform === platform && !runOnce && !noCdpBootstrap;
}

export function filterLaunchExtraArgs(tokens, { caseInsensitive = false, skipMacPsn = false } = {}) {
  const extraArgs = [];
  let hasCustomProfile = false;
  let hasAmbiguousArgs = false;
  const debugPortRe = caseInsensitive ? /^--remote-debugging-port(?:=|$)/i : /^--remote-debugging-port(?:=|$)/;
  const profileRe = caseInsensitive
    ? /^--(user-data-dir|extensions-dir|profile-directory)(?:=|$)/i
    : /^--(user-data-dir|extensions-dir|profile-directory)(?:=|$)/;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok || (skipMacPsn && /^-psn_/.test(tok))) continue;
    if (debugPortRe.test(tok)) {
      if (!tok.includes('=') && i + 1 < tokens.length && /^\d+$/.test(tokens[i + 1])) i += 1;
      continue;
    }
    if (profileRe.test(tok)) {
      hasCustomProfile = true;
      continue;
    }
    const key = caseInsensitive ? tok.toLowerCase() : tok;
    if (VALUE_TAKING_PROXY_FLAGS.has(key) && i + 1 < tokens.length && !tokens[i + 1].startsWith('-')) {
      extraArgs.push(tok, tokens[i + 1]);
      i += 1;
      continue;
    }
    if (tok.startsWith('-') || fs.existsSync(tok)) extraArgs.push(tok);
    else hasAmbiguousArgs = true;
  }
  return { extraArgs, hasCustomProfile, hasAmbiguousArgs };
}

export function hasRecentConversationWalActivity(conversationsDir, withinMs = 15000) {
  try {
    if (!fs.existsSync(conversationsDir)) return false;
    const now = Date.now();
    for (const name of fs.readdirSync(conversationsDir)) {
      if (!name.endsWith('.db-wal')) continue;
      const st = fs.statSync(path.join(conversationsDir, name), { throwIfNoEntry: false });
      if (st && st.size > 0 && now - st.mtimeMs < withinMs) return true;
    }
  } catch {}
  return false;
}

export function decideBootstrapAutoRelaunchAction({
  enabled = true,
  autoRelaunch = true,
  port = 0,
  attachedCount = 0,
  procs = null,
} = {}) {
  if (!enabled) return { action: 'skip_poll', delayMs: 15000, reason: 'disabled' };
  if (attachedCount > 0) return { action: 'skip_poll', delayMs: 15000, reason: 'already_attached' };

  if (!Array.isArray(procs)) {
    if (autoRelaunch === false && port <= 0) {
      return { action: 'skip_poll', delayMs: 6000, reason: 'auto_relaunch_disabled_no_port' };
    }
    return { action: 'probe', delayMs: null, reason: 'ready' };
  }

  if (procs.some((p) => p?.hasCdp)) {
    return port > 0 && attachedCount === 0
      ? { action: 'attach', delayMs: null, reason: 'cdp_ready' }
      : { action: 'noop', delayMs: null, reason: 'cdp_present' };
  }

  if (autoRelaunch === false) {
    return { action: 'skip_relaunch', delayMs: 6000, reason: 'auto_relaunch_disabled' };
  }

  return { action: 'check_relaunch', delayMs: null, reason: 'relaunch_eligible' };
}

/**
 * Wait for a terminated Antigravity process to exit and release its single-instance lock,
 * checking both lock release and replacement processes across bounded retries.
 */
export async function waitForCdpRelaunchReady({
  targetPid,
  isProcessAlive,
  listMainProcs,
  hasLock,
  onLockFree,
  onLockTimeout,
  nowFn = () => Date.now(),
  sleepFn = sleep,
  exitTimeoutMs = 8000,
  lockTimeoutMs = 6000,
  pollMs = 120,
  initialSettleMs = 350,
}) {
  const exitDeadline = nowFn() + exitTimeoutMs;
  await sleepFn(pollMs);
  while (isProcessAlive(targetPid)) {
    if (nowFn() >= exitDeadline) return { relaunched: false, reason: 'exit_timeout' };
    await sleepFn(pollMs);
  }
  if (initialSettleMs > 0) await sleepFn(initialSettleMs);

  const lockDeadline = nowFn() + lockTimeoutMs;
  while (true) {
    const afterProcs = await listMainProcs();
    if (Array.isArray(afterProcs) && afterProcs.length > 0) {
      return { relaunched: false, reason: 'replaced_by_other_instance' };
    }
    if (!hasLock()) return onLockFree();
    if (nowFn() >= lockDeadline) return onLockTimeout();
    await sleepFn(pollMs);
  }
}

export function waitPortAndSync(portFile, triesLeft = 40, retryMs = 150) {
  if (readPort(portFile) > 0) {
    runtimeState.syncFn?.().catch(() => {});
    return;
  }
  if (triesLeft > 0) setTimeout(() => waitPortAndSync(portFile, triesLeft - 1, retryMs), retryMs).unref();
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function startCdpBootstrapLoop({
  platform,
  portFile,
  queryMainProcs,
  matchIntent,
  recoverIntent,
  emptyDelays,
  activePollDelayMs,
  wakeRuntimeKey = null,
  getYoungCandidateDelay,
  prepareCandidate,
  stopProcess,
  onStopFailed,
  waitAndRelaunch,
  intentFile = RELAUNCH_INTENT_FILE,
  conversationsDir = path.join(HOME, '.gemini', 'antigravity', 'conversations'),
  currentPlatform = process.platform,
  nowFn = Date.now,
  activeConfigFn = getActiveConfig,
  rebuildBundleFn = rebuildBundleIfNeeded,
  readPortFn = readPort,
}) {
  if (!canStartCdpBootstrap(platform, { currentPlatform })) return null;
  const convDir = conversationsDir;
  const isWin = platform === 'win32';
  const skipLabel = isWin ? 'Skipping Windows auto-relaunch' : 'Skipping auto-relaunch';
  const targetLabel = isWin ? 'fresh Windows Antigravity' : 'fresh Antigravity';
  const failedLabel = isWin ? 'Windows relaunch did not complete' : 'Relaunch did not complete';

  let stopped = false;
  let busy = false;
  let lastAttemptAt = 0;
  const attemptedPids = new Map();
  let recentAttempts = [];
  let emptyStreak = 0;
  let pollTimer = null;

  const scheduleNext = (delayMs) => {
    if (stopped || runtimeState.shuttingDown) return;
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = setTimeout(checkFreshLaunch, delayMs);
    pollTimer.unref?.();
  };

  let wakeFn = null;
  if (wakeRuntimeKey) {
    wakeFn = () => {
      emptyStreak = 0;
      if (!stopped && !busy && !runtimeState.shuttingDown) scheduleNext(activePollDelayMs);
    };
    runtimeState[wakeRuntimeKey] = wakeFn;
  }

  const computeNextDelay = (procs) => {
    const activeConfig = activeConfigFn();
    if (!activeConfig.enabled || attachedTargets.size > 0) return 15000;
    if (activeConfig.autoRelaunch === false) return 6000;
    if (procs.some((p) => p.hasCdp)) return 6000;
    if (procs.length === 0) {
      emptyStreak = Math.min(emptyStreak + 1, 6);
      if (emptyStreak <= 2) return emptyDelays[0];
      if (emptyStreak <= 4) return emptyDelays[1];
      return emptyDelays[2];
    }
    emptyStreak = 0;
    return activePollDelayMs;
  };

  const recoverInterruptedRelaunch = async () => {
    const intent = readJsonOrFallback(intentFile, null);
    if (!intent || typeof intent.startedAt !== 'number') return;
    if (matchIntent && !matchIntent(intent)) return;
    removeFileQuietly(intentFile);
    if (nowFn() - intent.startedAt > 30000) return;
    const existing = await queryMainProcs();
    if (Array.isArray(existing) && existing.length > 0) return;
    await recoverIntent(intent, Array.isArray(intent.extraArgs) ? intent.extraArgs : []);
  };

  const checkFreshLaunch = () => {
    if (stopped || busy || runtimeState.shuttingDown) return;
    rebuildBundleFn();
    const activeConfig = activeConfigFn();
    const preDecision = decideBootstrapAutoRelaunchAction({
      enabled: activeConfig.enabled,
      autoRelaunch: activeConfig.autoRelaunch,
      port: readPortFn(portFile),
      attachedCount: attachedTargets.size,
    });
    if (preDecision.action === 'skip_poll') return scheduleNext(preDecision.delayMs);

    const now = nowFn();
    if (now - lastAttemptAt < 2500) return scheduleNext(1000);
    for (const [pid, ts] of attemptedPids.entries()) {
      if (now - ts > 120000) attemptedPids.delete(pid);
    }
    recentAttempts = recentAttempts.filter((ts) => now - ts < 45000);
    if (recentAttempts.length >= 3) return scheduleNext(5000);

    busy = true;
    let nextDelay = (Array.isArray(emptyDelays) && emptyDelays[0]) || activePollDelayMs || 1500;
    Promise.resolve()
      .then(() => queryMainProcs())
      .then(async (rawProcs) => {
        if (stopped || runtimeState.shuttingDown) return;
        const procs = Array.isArray(rawProcs) ? rawProcs : [];
        nextDelay = computeNextDelay(procs);
        const postDecision = decideBootstrapAutoRelaunchAction({
          enabled: activeConfig.enabled,
          autoRelaunch: activeConfig.autoRelaunch,
          port: readPortFn(portFile),
          attachedCount: attachedTargets.size,
          procs,
        });
        if (postDecision.action === 'attach') {
          runtimeState.syncFn?.().catch(() => {});
          return;
        }
        if (postDecision.action === 'noop') return;
        if (postDecision.action === 'skip_relaunch') {
          nextDelay = postDecision.delayMs;
          return;
        }
        if (procs.some((p) => !p.hasCdp && p.age > 35)) {
          nextDelay = 10000;
          return;
        }

        const candidate = procs.find((p) => !p.hasCdp && !attemptedPids.has(p.pid) && p.age <= 35);
        if (!candidate) return;
        if (candidate.hasCustomProfile || candidate.hasAmbiguousArgs) {
          attemptedPids.set(candidate.pid, nowFn());
          console.log(`[Anti-Claude Daemon] ${skipLabel} for PID ${candidate.pid} (custom launch arguments detected)`);
          return;
        }
        const youngDelay = getYoungCandidateDelay(candidate.age);
        if (youngDelay != null) {
          nextDelay = youngDelay;
          return;
        }
        if (candidate.age > 15 && hasRecentConversationWalActivity(convDir, 8000)) return;

        const targetPid = candidate.pid;
        const extraArgs = Array.isArray(candidate.extraArgs) ? candidate.extraArgs : [];
        const prep = await prepareCandidate(candidate, extraArgs);
        const startTs = nowFn();
        lastAttemptAt = startTs;
        attemptedPids.set(targetPid, startTs);
        recentAttempts.push(startTs);
        console.log(
          `[Anti-Claude Daemon] Relaunching ${targetLabel} (PID ${targetPid}, ${prep.logDetail}) with --remote-debugging-port=0`
        );

        const doRelaunch = async () => {
          try {
            writeAtomicUtf8(intentFile, `${JSON.stringify({ ...prep.intentPayload, startedAt: nowFn() })}\n`);
          } catch {}

          try {
            if (!(await stopProcess(targetPid))) {
              onStopFailed?.(targetPid);
              return;
            }

            const outcome = await waitAndRelaunch({ targetPid, isProcessAlive: isPidAlive, prep });
            if (!outcome?.relaunched) {
              console.warn(`[Anti-Claude Daemon] ${failedLabel} for PID ${targetPid} (reason=${outcome?.reason || 'unknown'})`);
            }
          } finally {
            removeFileQuietly(intentFile);
          }
        };

        runtimeState.activeRelaunchPromise = doRelaunch().finally(() => {
          runtimeState.activeRelaunchPromise = null;
        });
        await runtimeState.activeRelaunchPromise;
        nextDelay = 1200;
      })
      .catch((err) => {
        console.warn(`[Anti-Claude Daemon] CDP bootstrap poll error: ${err?.message || err}`);
      })
      .finally(() => {
        busy = false;
        scheduleNext(nextDelay);
      });
  };

  recoverInterruptedRelaunch()
    .catch(() => {})
    .finally(() => checkFreshLaunch());

  return {
    stop() {
      stopped = true;
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      if (wakeRuntimeKey && runtimeState[wakeRuntimeKey] === wakeFn) {
        runtimeState[wakeRuntimeKey] = null;
      }
    },
  };
}
