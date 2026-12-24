/**
 * 6. Main Sync Loop & `--verify-once` Live Inspector
 */
import {
  RUN_ONCE,
  USER_DIR,
  attachedTargets,
  fallbackBackoffUntil,
  readPort,
  runtimeState,
  skippedNonHostTargets,
  targetThemeModes
} from './env.mjs';
import { checkPidOwnership } from './pid.mjs';
import {
  getActiveConfig,
  getCachedVersion,
  rebuildBundleIfNeeded
} from './prefs-bundle.mjs';
import {
  attachTarget,
  fetchTargets,
  getOriginKey,
  isAllowedOrigin,
  isAntigravityFallbackPort
} from './cdp-attach.mjs';
import { createHostDriftMonitor } from './services/host-tripwire.mjs';
import { closeLineageWatcher } from './metrics-db.mjs';

let isSyncing = false;
let syncTickCount = 0;
let lastPidCheckAtMs = 0;
const PID_CHECK_INTERVAL_MS = 10_000;
const endpointConsecutiveFailures = new Map();
const hostDriftMonitor = createHostDriftMonitor();

export function resetSyncLoopStateForTest() {
  isSyncing = false;
  syncTickCount = 0;
  lastPidCheckAtMs = 0;
  endpointConsecutiveFailures.clear();
  closeLineageWatcher();
}

export async function sync(opts = {}) {
  const readOnly = Boolean(opts && opts.readOnly);
  if (!readOnly && runtimeState.shuttingDown) {
    closeLineageWatcher();
    return;
  }
  const deps = opts._deps || {};
  const nowFn = deps.nowFn || Date.now;
  const runOnceFlag = typeof deps.runOnce === 'boolean' ? deps.runOnce : RUN_ONCE;
  const checkPidOwnershipFn = deps.checkPidOwnership || checkPidOwnership;
  const rebuildBundleIfNeededFn = deps.rebuildBundleIfNeeded || rebuildBundleIfNeeded;
  const getActiveConfigFn = deps.getActiveConfig || getActiveConfig;
  const readPortFn = deps.readPort || readPort;
  const fetchTargetsFn = deps.fetchTargets || fetchTargets;
  const isAntigravityFallbackPortFn = deps.isAntigravityFallbackPort || isAntigravityFallbackPort;
  const attachTargetFn = deps.attachTarget || attachTarget;
  const hostDriftMonitorInst = deps.hostDriftMonitor || hostDriftMonitor;

  const pidNowMs = nowFn();
  if (
    !readOnly &&
    (opts?.forcePidCheck === true || lastPidCheckAtMs === 0 || pidNowMs - lastPidCheckAtMs >= PID_CHECK_INTERVAL_MS)
  ) {
    lastPidCheckAtMs = pidNowMs;
    checkPidOwnershipFn();
  }
  if (isSyncing) return;
  isSyncing = true;
  syncTickCount = (syncTickCount + 1) % 6000;
  try {
    const bundleChanged = rebuildBundleIfNeededFn();
    const activeConfig = getActiveConfigFn();
    if (!readOnly && !activeConfig.enabled) targetThemeModes.clear();
    const shouldHeartbeatCheck = !readOnly && (bundleChanged || syncTickCount % 6 === 1);

    const activeTargetIds = new Set();
    const seenRawTargetIds = new Set();
    const authoritativeChannels = new Set();
    const pendingPages = [];
    const pendingIframes = [];
    const probedPorts = new Set();
    const nowMs = nowFn();

    for (const endpoint of activeConfig.endpoints) {
      const port = readPortFn(endpoint.portFile);
      let targets = [];
      let querySucceeded = false;
      let usedPort = 0;
      if (port && !probedPorts.has(port)) {
        probedPorts.add(port);
        const res = await Promise.resolve()
          .then(() => fetchTargetsFn(port))
          .catch(() => ({ ok: false, targets: [] }));
        if (res?.ok) {
          querySucceeded = true;
          targets = Array.isArray(res.targets) ? res.targets : [];
          if (targets.length > 0) usedPort = port;
        }
      }
      if (
        targets.length === 0 &&
        endpoint.fallbackPort &&
        !probedPorts.has(endpoint.fallbackPort) &&
        (runOnceFlag || nowMs >= (fallbackBackoffUntil.get(endpoint.fallbackPort) || 0))
      ) {
        probedPorts.add(endpoint.fallbackPort);
        const isAgPort = await Promise.resolve()
          .then(() => isAntigravityFallbackPortFn(endpoint.fallbackPort))
          .catch(() => false);
        if (isAgPort) {
          const res = await Promise.resolve()
            .then(() => fetchTargetsFn(endpoint.fallbackPort))
            .catch(() => ({ ok: false, targets: [] }));
          if (res?.ok) {
            querySucceeded = true;
            targets = Array.isArray(res.targets) ? res.targets : [];
          }
        }
        if (targets.length === 0) {
          fallbackBackoffUntil.set(endpoint.fallbackPort, nowMs + 10000);
        } else {
          fallbackBackoffUntil.delete(endpoint.fallbackPort);
          usedPort = endpoint.fallbackPort;
        }
      }
      if (querySucceeded) {
        endpointConsecutiveFailures.delete(endpoint.channel);
        authoritativeChannels.add(endpoint.channel);
      } else {
        endpointConsecutiveFailures.set(endpoint.channel, (endpointConsecutiveFailures.get(endpoint.channel) || 0) + 1);
      }
      if (targets.length === 0) continue;
      runtimeState.lastReachablePort = usedPort;

      for (const t of targets) {
        if (!t?.id) continue;
        seenRawTargetIds.add(t.id);
        const skipped = skippedNonHostTargets.get(t.id);
        if (
          skipped &&
          (!isAllowedOrigin(t.url) ||
            getOriginKey(t.url) !== skipped.origin ||
            (typeof skipped.expiresAt === 'number' && nowMs >= skipped.expiresAt))
        ) {
          skippedNonHostTargets.delete(t.id);
        }
      }

      const candidates = targets.filter(
        (t) =>
          (t.type === 'page' || (t.type === 'iframe' && String(t.url || '').startsWith('plugin://swarm--'))) &&
          t.webSocketDebuggerUrl &&
          !String(t.url || '').startsWith('devtools://') &&
          isAllowedOrigin(t.url) &&
          !String(t.title || '').includes('Launchpad') &&
          skippedNonHostTargets.get(t.id)?.origin !== getOriginKey(t.url)
      );

      for (const page of candidates) {
        activeTargetIds.add(page.id);
        if (page.type === 'iframe') pendingIframes.push({ page, endpoint });
        else pendingPages.push({ page, endpoint });
      }
    }

    const syncBatch = async (items) => {
      const attaches = [];
      for (const { page, endpoint } of items) {
        if (!attachedTargets.has(page.id)) {
          attaches.push(Promise.resolve().then(() => attachTargetFn(page, endpoint, { readOnly })));
        } else if (!readOnly) {
          const entry = attachedTargets.get(page.id);
          entry.endpoint = endpoint;
          entry.parentId = page.parentId || entry.parentId || null;
          try {
            entry.updateTargetUrl(page.url);
            if (entry.hostConfirmed) {
              if (bundleChanged) await entry.updateNewDocScript();
              if (shouldHeartbeatCheck) await entry.checkAndInject(bundleChanged);
              await entry.syncMetricsForSession(bundleChanged);
            }
          } catch {}
        }
      }
      if (attaches.length > 0) await Promise.allSettled(attaches);
    };

    await syncBatch(pendingPages);
    await syncBatch(pendingIframes);

    for (const [id, entry] of attachedTargets.entries()) {
      if (activeTargetIds.has(id)) continue;
      const ch = entry.endpoint?.channel;
      const wsDead = entry.ws?.readyState !== WebSocket.OPEN;
      const fails = ch ? endpointConsecutiveFailures.get(ch) || 0 : 0;
      if (!wsDead && ch && !authoritativeChannels.has(ch) && fails < 3) {
        continue;
      }
      try {
        entry.ws.close();
      } catch {}
      if (attachedTargets.get(id) === entry) {
        attachedTargets.delete(id);
        targetThemeModes.delete(id);
      }
    }
    if (seenRawTargetIds.size > 0) {
      for (const id of skippedNonHostTargets.keys()) {
        if (!seenRawTargetIds.has(id)) skippedNonHostTargets.delete(id);
      }
    }
    if (!readOnly && !runOnceFlag && !runtimeState.shuttingDown) {
      Promise.resolve()
        .then(() => hostDriftMonitorInst.tick({ cdpReachable: pendingPages.length > 0 || attachedTargets.size > 0 }))
        .catch(() => {});
    }
  } catch (err) {
    console.warn(`[Anti-Claude Daemon] Sync tick error: ${err?.message || err}`);
  } finally {
    isSyncing = false;
  }
}

export async function runVerifyOnce(opts = {}) {
  const deps = opts._deps || {};
  const syncFn = deps.sync || sync;
  const getActiveConfigFn = deps.getActiveConfig || getActiveConfig;
  const getCachedVersionFn = deps.getCachedVersion || getCachedVersion;
  const sleepFn = deps.sleepFn || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const retryDelayMs = typeof deps.retryDelayMs === 'number' ? deps.retryDelayMs : 350;
  const logFn = deps.logFn || console.log;
  const exitFn = deps.exitFn || process.exit;

  await syncFn({ readOnly: true });
  const activeConfig = getActiveConfigFn();
  const inspectLiveStyles = async () => {
    let themeStyle = { present: false, length: 0 };
    let customStyle = { present: false, length: 0 };
    let studioCssReady;
    let customJsMounted;
    let hostPages = 0;

    for (const [, entry] of attachedTargets.entries()) {
      if (!entry.hostConfirmed || entry.type !== 'page') continue;
      hostPages += 1;
      const r = await entry
        .send('Runtime.evaluate', {
          expression: `(function () {
            const s1 = document.getElementById('ag-custom-fonts');
            const s2 = document.getElementById('antigravity-user-custom-style');
            return {
              themeStyle: { present: Boolean(s1), length: s1 ? (s1.textContent || '').length : 0 },
              customStyle: { present: Boolean(s2), length: s2 ? (s2.textContent || '').length : 0 },
              studioCssReady: typeof window.__ag_studio_css_ready === 'boolean' ? window.__ag_studio_css_ready : undefined,
              customJsMounted: typeof window.__ag_custom_js_mounted === 'boolean' ? window.__ag_custom_js_mounted : undefined
            };
          })()`,
          returnByValue: true
        })
        .catch(() => null);
      const val = r?.result?.result?.value;
      if (val?.themeStyle?.present) themeStyle = val.themeStyle;
      if (val?.customStyle?.present) customStyle = val.customStyle;
      if (typeof val?.studioCssReady === 'boolean') {
        studioCssReady = studioCssReady === undefined ? val.studioCssReady : studioCssReady && val.studioCssReady;
      }
      if (typeof val?.customJsMounted === 'boolean') {
        customJsMounted = customJsMounted === undefined ? val.customJsMounted : customJsMounted && val.customJsMounted;
      }
    }
    return { themeStyle, customStyle, studioCssReady, customJsMounted, hostPages };
  };

  const paused = activeConfig.paused === true;
  const safeModeActive = activeConfig.safeModeActive === true;
  const modules = activeConfig.modules || {};
  const customCssDisabledWithJs = modules.customCss === false && modules.customJs !== false;

  let { themeStyle, customStyle, studioCssReady, customJsMounted, hostPages } = await inspectLiveStyles();
  const stylesReady = () =>
    themeStyle.present &&
    (modules.customCss === false || customStyle.present) &&
    !customCssDisabledWithJs &&
    studioCssReady !== false &&
    (modules.customJs === false || customJsMounted !== false);
  if (hostPages > 0 && activeConfig.enabled && !paused && !safeModeActive && !customCssDisabledWithJs && !stylesReady()) {
    for (let i = 0; i < 4 && !stylesReady(); i++) {
      await sleepFn(retryDelayMs);
      ({ themeStyle, customStyle, studioCssReady, customJsMounted, hostPages } = await inspectLiveStyles());
    }
    if (!stylesReady()) {
      for (const [, entry] of attachedTargets.entries()) {
        if (entry.hostConfirmed && entry.type === 'page') {
          await Promise.resolve()
            .then(() => entry.injectNow(false))
            .catch(() => {});
        }
      }
      ({ themeStyle, customStyle, studioCssReady, customJsMounted, hostPages } = await inspectLiveStyles());
    }
  }

  for (const [, entry] of attachedTargets.entries()) {
    try {
      entry.ws.close();
    } catch {}
  }
  closeLineageWatcher();

  const reachable = hostPages > 0;
  const ok =
    reachable &&
    !paused &&
    !safeModeActive &&
    (!activeConfig.enabled || stylesReady());

  const report = {
    ok,
    version: getCachedVersionFn(),
    userDir: USER_DIR,
    paused,
    safeModeActive,
    themeStyle,
    customStyle,
    studioCssReady: typeof studioCssReady === 'boolean' ? studioCssReady : null,
    customJsMounted: typeof customJsMounted === 'boolean' ? customJsMounted : null,
    live: {
      reachable,
      port: runtimeState.lastReachablePort || null,
      targets: hostPages
    }
  };
  logFn(JSON.stringify(report, null, 2));
  exitFn(ok ? 0 : 1);
  return report;
}
