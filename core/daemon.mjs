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
import { checkPidOwnership, claimPidFile, isOwnDaemonProcess, registerShutdownHook } from './daemon/pid.mjs';
import { startDefaultHistoryService } from './daemon/services/history-index-service.mjs';
import { startHistoryIpcServer } from './daemon/services/history-ipc.mjs';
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
import { createAutoCompactRunner } from './daemon/services/auto-compact-runner.mjs';
import {
  initDefaultCodexMcpJobsBroker,
  shutdownDefaultCodexMcpJobsBroker,
} from './daemon/services/codex-mcp-jobs.mjs';
import {
  initDefaultCodexReviewRunner,
  shutdownDefaultCodexReviewRunner,
} from './daemon/services/codex-review-runner.mjs';
import {
  initDefaultAutomationBroker,
  shutdownDefaultAutomationBroker,
} from './daemon/services/automation/index.mjs';
import { runReversibleStartupStateGc } from './daemon/services/state-gc.mjs';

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
      let historyServer;
      const history = startDefaultHistoryService(() => {
        historyServer ??= startHistoryIpcServer({ stateDir: STATE_DIR, service: history }).catch(err => {
          historyServer = undefined;
          console.warn('[Anti-Claude Daemon] History IPC unavailable', err.message);
        });
      });
      registerShutdownHook(async () => {
        const stopping = history.close();
        await (await historyServer)?.close();
        await stopping;
      });
      process.on('exit', () => {
        try {
          autoCompactRunner.stop();
        } catch {}
        try {
          shutdownDefaultCodexReviewRunner();
        } catch {}
        try {
          shutdownDefaultCodexMcpJobsBroker();
        } catch {}
        try {
          shutdownDefaultAutomationBroker();
        } catch {}
        try {
          shutdownRemoteBridgeSync();
        } catch {}
      });
      const codexJobsBroker = await initDefaultCodexMcpJobsBroker({
        stateDir: STATE_DIR,
        onChange: () => {
          for (const entry of attachedTargets.values()) {
            if (entry.hostConfirmed && entry.type === 'page') entry.notifyCodexJobsChanged?.();
          }
        },
      }).catch((err) => {
        console.warn(`[Anti-Claude Daemon] Codex MCP jobs broker init failed: ${err?.message || err}`);
        return null;
      });
      initDefaultCodexReviewRunner({ stateDir: STATE_DIR, codexJobs: codexJobsBroker });
      await initDefaultAutomationBroker({
        stateDir: STATE_DIR,
        autoApproveBrowserAmber: true,
      }).catch((err) => {
        console.warn(`[Anti-Claude Daemon] Automation broker init failed: ${err?.message || err}`);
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
