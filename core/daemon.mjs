#!/usr/bin/env node
/**
 * Anti-Claude — core/daemon.mjs
 * Thin CDP runtime & SQLite metrics daemon entrypoint delegating to `core/daemon/*.mjs`.
 *
 * Modes:
 *   node core/daemon.mjs [--user-dir <dir>]          Continuous background daemon (2.5s heartbeat + instant hot-reload)
 *   node core/daemon.mjs --once [--user-dir <dir>]   Single injection pass then exit 0
 *   node core/daemon.mjs --verify-once               Inject & verify DOM styles on live Antigravity window, print JSON
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  DatabaseSync,
  RUN_ONCE,
  STATE_DIR,
  USER_DIR,
  VERIFY_ONCE,
  attachedTargets,
  installWinHeadlessLogTee,
  isDirectEntryExecution,
  runtimeState,
  skippedNonHostTargets
} from './daemon/env.mjs';
import { checkPidOwnership, claimPidFile, isOwnDaemonProcess } from './daemon/pid.mjs';
import { startCdpBootstrap, startMacCdpBootstrap, waitForMacRelaunchReady } from './daemon/cdp-bootstrap.mjs';
import {
  DEFAULT_STUDIO_PREFS,
  getCachedBootPayload,
  getCachedVersion,
  loadStudioPrefs,
  rebuildBundleIfNeeded,
  sanitizeStudioPrefs,
  saveStudioPrefs,
  saveUiPrefs
} from './daemon/prefs-bundle.mjs';
import {
  deleteProjectScheduledTask,
  isSafeProjectDir,
  isSensitiveSourcePath,
  saveProjectContext,
  saveProjectScheduledTask
} from './daemon/projects.mjs';
import {
  collectOverviewSnapshot,
  collectOverviewSnapshotAsync,
  createLocalAgent,
  createLocalSkill,
  readOverviewGitStatusAsync,
  readProjectWorkspaceStatusAsync
} from './daemon/overview-skills.mjs';
import {
  HOST_IDENTITY_PROBE_EXPR,
  attachTarget,
  isAllowedOrigin
} from './daemon/cdp-attach.mjs';
import { initRemoteBridge, shutdownRemoteBridgeSync } from './daemon/remote-bridge.mjs';
import { runVerifyOnce, sync } from './daemon/sync-loop.mjs';
import { createAutoCompactRunner } from '../studio/daemon/auto-compact-runner.mjs';
import { runReversibleStartupStateGc } from '../studio/daemon/state-gc.mjs';

const __filename = fileURLToPath(import.meta.url);

/* Hermetic unit-test shortcut for `--verify-once` */
if (VERIFY_ONCE && (process.env.ANTI_CLAUDE_FAKE_VERIFY_OK === '1' || process.env.ANTI_CLAUDE_FAKE_VERIFY_OK === '0')) {
  const ok = process.env.ANTI_CLAUDE_FAKE_VERIFY_OK === '1';
  console.log(
    JSON.stringify(
      {
        ok,
        fake: true,
        userDir: USER_DIR,
        themeStyle: { present: ok, length: ok ? 1024 : 0 },
        customStyle: { present: ok, length: ok ? 4096 : 0 },
        live: { reachable: ok, port: ok ? 9222 : null, targets: ok ? 1 : 0 }
      },
      null,
      2
    )
  );
  process.exit(ok ? 0 : 1);
}

runtimeState.syncFn = sync;

export {
  isOwnDaemonProcess,
  claimPidFile,
  checkPidOwnership,
  waitForMacRelaunchReady,
  saveUiPrefs,
  DEFAULT_STUDIO_PREFS,
  sanitizeStudioPrefs,
  loadStudioPrefs,
  saveStudioPrefs,
  isSensitiveSourcePath,
  isSafeProjectDir,
  saveProjectContext,
  saveProjectScheduledTask,
  deleteProjectScheduledTask,
  createLocalSkill,
  createLocalAgent,
  readOverviewGitStatusAsync,
  readProjectWorkspaceStatusAsync,
  collectOverviewSnapshot,
  collectOverviewSnapshotAsync,
  isAllowedOrigin,
  HOST_IDENTITY_PROBE_EXPR,
  attachTarget,
  attachedTargets,
  skippedNonHostTargets,
  sync,
  rebuildBundleIfNeeded,
  getCachedBootPayload
};

const isMainModule = isDirectEntryExecution(import.meta.url);

if (isMainModule) {
  if (!RUN_ONCE) installWinHeadlessLogTee();
  claimPidFile();
  startCdpBootstrap();

  if (VERIFY_ONCE) {
    await runVerifyOnce();
  } else if (RUN_ONCE) {
    await sync();
    for (const [, entry] of attachedTargets.entries()) {
      try {
        entry.ws.close();
      } catch {}
    }
    process.exit(0);
  } else {
    rebuildBundleIfNeeded();
    if (!RUN_ONCE && !VERIFY_ONCE) {
      const autoCompactRunner = createAutoCompactRunner();
      process.on('exit', () => {
        try {
          autoCompactRunner.stop();
        } catch {}
        try {
          shutdownRemoteBridgeSync();
        } catch {}
      });
      await initRemoteBridge().catch((err) => {
        console.warn(`[Anti-Claude Daemon] Remote bridge init failed: ${err?.message || err}`);
      });
      autoCompactRunner.start();
    }
    setImmediate(() => {
      try {
        const gc = runReversibleStartupStateGc({ stateDir: STATE_DIR });
        if (gc.archived.length > 0) {
          console.log(
            `[Anti-Claude Daemon] Archived ${gc.archived.length} retired state entry(s): ${gc.archived.map((e) => e.name).join(', ')}`
          );
        }
      } catch (err) {
        console.warn(`[Anti-Claude Daemon] Startup state GC skipped: ${err?.message || err}`);
      }
    });
    console.log(`[Anti-Claude Daemon] Started (${getCachedVersion()}) | userDir=${USER_DIR} | sqlite=${Boolean(DatabaseSync)}`);
    await sync();
    setInterval(sync, 2500);
  }
}
