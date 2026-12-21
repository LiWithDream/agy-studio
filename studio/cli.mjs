#!/usr/bin/env node
/**
 * MAGA (agy-studio) CLI — unified manager for daemon installation, hot-deploy, rules & diagnostics.
 *
 * Commands:
 *   node studio/cli.mjs install         Build & install daemon from this repo + deploy studio + sync plugins
 *   node studio/cli.mjs plan            Print install surface & boundary manifest without modifying files
 *   node studio/cli.mjs deploy          Rebuild & hot-deploy studio JS/CSS bundle into live user/ directory
 *   node studio/cli.mjs doctor          Verify daemon, plist, CDP, usage stats, bundle markers & config
 *   node studio/cli.mjs config          Inspect or update effective AGY Studio config (get|list|set|reset)
 *   node studio/cli.mjs rollback        Strip studio blocks, remove managed plugins & restore stock defaults
 *   node studio/cli.mjs off | on        Pause or resume AGY Studio UI injection without uninstalling
 *   node studio/cli.mjs safe-mode       Inspect or clear host-drift read-only safe mode (status|off|on)
 *   node studio/cli.mjs remote <subcmd> Manage AGY Studio Remote gateway & paired devices (on|off|status|pair|devices|revoke)
 *   node studio/cli.mjs browser <cmd>   Setup Native Messaging host or run explicit reversible Chrome migration (setup|migrate)
 *   node studio/cli.mjs computer setup  Configure bounded cua-driver capability manifest & service spec
 *   node studio/cli.mjs automation <c>  Inspect or stop Automation Broker tasks (status|stop)
 */
import { flagValue, printJson } from '../core/install/cli-utils.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  CSS_BEGIN, CSS_END, JS_BEGIN, JS_END, PREBUILT_STUDIO_ENTRY, REPO_ROOT, STUDIO_CSS_SENTINEL,
  TARGET_CUSTOM_CSS, TARGET_CUSTOM_JS, buildRemotePwa, buildStudioBundle, buildUserCustomJs, deployStudio,
  rollbackStudio,
} from './build.mjs';
import {
  DAEMON_OPTIONS_FILE, PENDING_HOST_SEED_FILE, QUOTA_STATE_FILE, STATE_DIR, discoverEndpoints,
  isDirectEntryExecution, writeAtomicUtf8,
} from '../core/daemon/env.mjs';
import { HOOK_CORE_OUTPUTS } from './hook-core/manifest.mjs';
import { collectUsageStatsAsync } from '../core/daemon/services/usage-service.mjs';
import {
  isFastIoPluginInstalled, reconcileFastIoRules, resolveInstallFastIoAction,
} from '../core/daemon/services/fast-io-service.mjs';
import { buildInstallPlan, formatInstallPlanText } from './install-manifest.mjs';
import {
  isOpusGatePluginInstalled, syncOpusGatePlugin, verifyOpusGateHookNodeRuntime,
} from '../core/daemon/services/opus-gate-service.mjs';
import {
  isAutoCompactPluginInstalled, syncAutoCompactPlugin, verifyInstalledHookNodeRuntime,
  verifyLiveScheduleStepDecoder,
} from '../core/daemon/services/auto-compact-service.mjs';
import {
  findStalePolicyProjects, isGitWorkflowPluginInstalled, loadGitWorkflowPolicy, syncGitWorkflowPlugin,
  verifyGitWorkflowHookNodeRuntime,
} from '../core/daemon/services/git-workflow-service.mjs';
import {
  isAnchorsPluginInstalled, syncAnchorsPlugin, verifyAnchorsHookNodeRuntime,
} from '../core/daemon/services/memory-rules-service.mjs';
import { isFleetPluginInstalled, syncFleetPlugin } from '../core/daemon/services/fleet-service.mjs';
import { isCodexPluginInstalled, probeLocalCodexStatus, reconcileCodexPlugin, syncCodexPlugin } from '../core/daemon/services/codex-service.mjs';
import { inspectEffectiveConfig, loadStudioPrefs, saveStudioPrefsAsync } from '../core/daemon/prefs-bundle.mjs';
import { collectWinProxyDiagnostics, inspectWinCoreDaemon } from '../core/daemon/win-service.mjs';
import { evaluateDeployGuard, readDeployMeta } from './deploy-meta.mjs';
import { readDaemonControlState, setPausedState, setSafeModeState } from '../core/daemon/services/host-tripwire.mjs';
import { VERIFIED_HOST_BASELINES, isHostVersionAboveBaseline } from './host/contracts.mjs';
import { handleConfigCommand } from './config-cli.mjs';
import { collectRemoteControlDiagnostics, handleRemoteCommand } from './remote-cli.mjs';
import {
  handleAutomationCommand,
  handleBrowserCommand,
  handleComputerCommand,
} from './automation-cli.mjs';
import {
  isBrowserPluginInstalled, isComputerUsePluginInstalled, reconcileAutomationPlugins,
  syncBrowserPlugin, syncComputerUsePlugin,
} from '../core/daemon/services/automation/plugins.mjs';
import { inspectPluginPulses } from './plugin-pulse.mjs';
import { loadAcceptanceConfig } from '../core/shared/acceptance-config.mjs';

export { collectRemoteControlDiagnostics } from './remote-cli.mjs';

const HOME = homedir();
const AGY_CONFIG_JSON = path.join(HOME, '.gemini', 'config', 'config.json');
const DAEMON_PLIST = path.join(HOME, 'Library', 'LaunchAgents', 'com.antigravity.anti-claude.daemon.plist');

function readJsonSafe(filePath) {
  if (!existsSync(filePath)) return null;
  try { return JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; }
}

function readFleetDelegationEnabled() {
  const prefs = readJsonSafe(path.join(STATE_DIR, 'studio-prefs.json'));
  return prefs?.fleetDelegationEnabled !== false;
}

function reconcileManagedPlugins({ remove = false, preview = false, prefs } = {}) {
  const apply = fn => preview ? { ok: true, skipped: true, reason: 'preview_deploy' } : fn();
  const sync = fn => apply(() => remove ? fn({ remove: true }) : fn());
  const effectivePrefs = prefs ?? loadStudioPrefs();
  const automationPlugins = preview ? null : remove
    ? { browserPlugin: syncBrowserPlugin({ remove: true }), computerUsePlugin: syncComputerUsePlugin({ remove: true }) }
    : reconcileAutomationPlugins(effectivePrefs);
  return {
    opusGatePlugin: sync(syncOpusGatePlugin), autoCompactPlugin: sync(syncAutoCompactPlugin),
    gitWorkflowPlugin: sync(syncGitWorkflowPlugin), anchorsPlugin: sync(syncAnchorsPlugin),
    fleetPlugin: apply(() => syncFleetPlugin({ remove: remove || !readFleetDelegationEnabled() })),
    codexPlugin: apply(() => remove ? syncCodexPlugin({ remove: true }) : reconcileCodexPlugin(effectivePrefs)),
    browserPlugin: automationPlugins ? automationPlugins.browserPlugin : { ok: true, skipped: true, reason: 'preview_deploy' },
    computerUsePlugin: automationPlugins ? automationPlugins.computerUsePlugin : { ok: true, skipped: true, reason: 'preview_deploy' },
  };
}

async function seedFreshInstallCollapsedSteps() {
  // Never edit ~/.gemini/config/config.json on disk. Try live host prefStore via CDP first;
  // if Antigravity is closed or pending restart, record a one-shot seed under anti-claude/
  // that studio-prefs applies once via native setPrefValue on first attach.
  let cdpApplied = false;
  try {
    const { cdpPrefs } = await import(pathToFileURL(path.join(REPO_ROOT, 'install.mjs')).href);
    if (typeof cdpPrefs === 'function') {
      const live = await cdpPrefs({ verboseConversationSteps: false });
      cdpApplied = Boolean(live?.ok);
    }
  } catch {}
  if (cdpApplied) {
    try { rmSync(PENDING_HOST_SEED_FILE, { force: true }); } catch {}
    return { applied: 'live_cdp' };
  }
  writeAtomicUtf8(
    PENDING_HOST_SEED_FILE,
    `${JSON.stringify({ verboseConversationSteps: false, createdAt: Date.now() }, null, 2)}\n`
  );
  return { applied: 'pending_first_attach' };
}

function readAutoRelaunchEnabled() { return readJsonSafe(DAEMON_OPTIONS_FILE)?.autoRelaunch !== false; }

function persistAutoRelaunchPreference(autoRelaunch) {
  const current = readJsonSafe(DAEMON_OPTIONS_FILE);
  const next = current && typeof current === 'object' && !Array.isArray(current) ? { ...current } : {};
  next.autoRelaunch = Boolean(autoRelaunch);
  next.updatedAt = Date.now();
  writeAtomicUtf8(DAEMON_OPTIONS_FILE, `${JSON.stringify(next, null, 2)}\n`);
  return { ok: true, autoRelaunch: next.autoRelaunch, path: DAEMON_OPTIONS_FILE };
}

async function prepareHookBundles() {
  // Release installs have no npm dependencies. Source checkouts rebuild before sync.
  if (existsSync(PREBUILT_STUDIO_ENTRY)) {
    for (const rel of HOOK_CORE_OUTPUTS) {
      const source = readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      if (!/^\/\/ @generated from core\/shared@[a-f0-9]{40} DO NOT EDIT\n/.test(source) || source.includes('\r')) {
        throw new Error(`Invalid prebuilt hook bundle: ${rel}`);
      }
    }
    return;
  }
  const { buildHookCore } = await import('./build-hooks.mjs');
  await buildHookCore();
}

async function runAntiClaudeInstall({ noShortcut = false, autoRelaunchMode = null } = {}) {
  const installStatePath = path.join(STATE_DIR, 'install-state.json');
  const studioPrefsPath = path.join(STATE_DIR, 'studio-prefs.json');
  const isFreshInstall = !existsSync(installStatePath) && !existsSync(studioPrefsPath);

  // Pre-build & validate all assets BEFORE touching live files so build failures abort cleanly.
  await prepareHookBundles();
  await buildUserCustomJs({ writeToRepo: true, allowPrebuilt: true });
  await buildRemotePwa({ allowPrebuilt: true });
  const prebuiltBundle = await buildStudioBundle({ allowPrebuilt: true });

  const installScript = path.join(REPO_ROOT, 'install.mjs');
  const args = [installScript, 'install', '--no-auto-update', '--no-step-unlock'];
  if (noShortcut) args.push('--no-shortcut');
  execFileSync(process.execPath, args, { stdio: 'inherit', cwd: REPO_ROOT, windowsHide: true });

  if (autoRelaunchMode === false || autoRelaunchMode === true) persistAutoRelaunchPreference(autoRelaunchMode);
  if (isFreshInstall) await seedFreshInstallCollapsedSteps();
  return { prebuiltBundle };
}

function sameNormalizedPath(aPath, bPath) {
  if (!aPath || !bPath) return false;
  try {
    const realpathNative = realpathSync.native || realpathSync, a = realpathNative(aPath);
    const b = realpathNative(bPath);
    return process.platform === 'darwin' || process.platform === 'win32'
      ? a.toLowerCase() === b.toLowerCase()
      : a === b;
  } catch {
    return path.resolve(aPath).toLowerCase() === path.resolve(bPath).toLowerCase();
  }
}

function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function isLanguageServerPid(pid, { platform = process.platform, execFileSyncFn = execFileSync } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    if (platform === 'win32') {
      const out = String(execFileSyncFn(
        'tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
        { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }
      ) || '').trim();
      return Boolean(out) && /language_server/i.test(out);
    }
    const out = String(execFileSyncFn(
      'ps', ['-p', String(pid), '-o', 'command='],
      { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }
    ) || '').trim();
    return Boolean(out) && /language_server/i.test(out);
  } catch {
    return true;
  }
}

/**
 * Inspects `hub_*.json` discovery files under `~/.gemini/antigravity/daemon`
 * to flag split-brain conflicts when multiple host apps (e.g. Antigravity.app + Gemini.app)
 * share the same app-data directory concurrently.
 */
export function collectLiveHubDiagnostics(
  daemonDir = path.join(path.dirname(STATE_DIR), 'daemon'),
  opts = {}
) {
  const hasCustomAlive = typeof opts?.isPidAliveFn === 'function';
  const isPidAliveFn = hasCustomAlive ? opts.isPidAliveFn : defaultIsPidAlive;
  const isLanguageServerPidFn = typeof opts?.isLanguageServerPidFn === 'function'
    ? opts.isLanguageServerPidFn
    : (hasCustomAlive ? () => true : isLanguageServerPid);
  const empty = { liveHubs: [], staleHubs: [], dualHubConflict: false, warning: null };
  if (!daemonDir || !existsSync(daemonDir)) return empty;
  let files = [];
  try { files = readdirSync(daemonDir).filter((f) => /^hub_.*\.json$/i.test(f)).sort(); } catch { return empty; }
  const liveHubs = [], staleHubs = [];
  for (const file of files) {
    const parsed = readJsonSafe(path.join(daemonDir, file)), pid = Number(parsed?.pid || 0);
    const entry = {
      file, pid: Number.isInteger(pid) && pid > 0 ? pid : 0,
      httpPort: Number(parsed?.httpPort || 0) || null,
      lsVersion: typeof parsed?.lsVersion === 'string' ? parsed.lsVersion : null,
    };
    if (entry.pid > 0 && isPidAliveFn(entry.pid) && isLanguageServerPidFn(entry.pid)) {
      liveHubs.push(entry);
    } else {
      staleHubs.push(entry);
    }
  }
  const dualHubConflict = liveHubs.length > 1;
  const warning = dualHubConflict
    ? `Multiple live language server hubs (${liveHubs.length}) share ~/.gemini/antigravity (${liveHubs.map((h) => `pid=${h.pid}/v${h.lsVersion || 'unknown'}`).join(', ')}), causing concurrent turn races and un-dismissable 'input not registered' approval popups. Quit the extra host app (e.g. Gemini.app) when running Antigravity unattended.`
    : null;
  return { liveHubs, staleHubs, dualHubConflict, warning };
}

export async function runDoctor(opts = {}) {
  let baseDoctor = opts.baseDoctor ?? null;
  if (!baseDoctor) {
    try {
      const out = execFileSync(process.execPath, [path.join(REPO_ROOT, 'install.mjs'), 'doctor'], {
        encoding: 'utf8', cwd: REPO_ROOT, windowsHide: true,
      });
      baseDoctor = JSON.parse(out);
    } catch (err) {
      baseDoctor = { ok: false, error: String(err?.message || err) };
    }
  }

  const expectedDaemonScript = path.join(REPO_ROOT, 'core', 'daemon.mjs');
  let pointsToStudio = false, daemonRepoDir = null;

  if (typeof opts.pointsToStudio === 'boolean') {
    pointsToStudio = opts.pointsToStudio;
    daemonRepoDir = opts.daemonRepoDir ?? REPO_ROOT;
  } else if (process.platform === 'darwin') {
    const plistText = existsSync(DAEMON_PLIST) ? readFileSync(DAEMON_PLIST, 'utf8') : '';
    pointsToStudio = plistText.includes(expectedDaemonScript);
    const plistDaemonMatch = plistText.match(/<string>([^<]*[\\/]core[\\/]daemon\.mjs)<\/string>/);
    daemonRepoDir = plistDaemonMatch ? path.dirname(path.dirname(plistDaemonMatch[1].trim())) : null;
  } else if (process.platform === 'win32') {
    const winDaemon = baseDoctor?.coreEngine?.daemon || inspectWinCoreDaemon();
    const daemonScriptPath = winDaemon?.scriptPath || null;
    pointsToStudio = Boolean(daemonScriptPath && sameNormalizedPath(daemonScriptPath, expectedDaemonScript));
    daemonRepoDir = winDaemon?.daemonRepoDir || (daemonScriptPath ? path.dirname(path.dirname(daemonScriptPath)) : null);
  } else {
    const unitPath = path.join(HOME, '.config', 'systemd', 'user', 'anti-claude-daemon.service');
    const unitText = existsSync(unitPath) ? readFileSync(unitPath, 'utf8') : '';
    const unitMatch = unitText.match(/ExecStart="[^"]+"\s+"([^"]+[\\/]core[\\/]daemon\.mjs)"/);
    const daemonScriptPath = unitMatch ? unitMatch[1].trim() : null;
    pointsToStudio = Boolean(daemonScriptPath && sameNormalizedPath(daemonScriptPath, expectedDaemonScript));
    daemonRepoDir = daemonScriptPath ? path.dirname(path.dirname(daemonScriptPath)) : null;
  }

  const customJsPath = opts.customJsPath || TARGET_CUSTOM_JS;
  const customCssPath = opts.customCssPath || TARGET_CUSTOM_CSS;
  const jsRaw = existsSync(customJsPath) ? readFileSync(customJsPath, 'utf8') : '';
  const cssRaw = existsSync(customCssPath) ? readFileSync(customCssPath, 'utf8') : '';
  const jsBeginIdx = jsRaw.indexOf(JS_BEGIN);
  const hasJsMarker = jsBeginIdx !== -1 && jsRaw.indexOf(JS_END, jsBeginIdx + JS_BEGIN.length) > jsBeginIdx;
  const cssBeginIdx = cssRaw.indexOf(CSS_BEGIN);
  const hasCssMarker = cssBeginIdx !== -1 && cssRaw.indexOf(CSS_END, cssBeginIdx + CSS_BEGIN.length) > cssBeginIdx;
  const hasCssSentinel = cssRaw.includes(STUDIO_CSS_SENTINEL);

  const rawEffectiveConfig = opts.effectiveConfig ?? inspectEffectiveConfig();
  const effectiveModules = rawEffectiveConfig?.effectiveModules || rawEffectiveConfig?.modules || {};
  const effectiveConfig = { ...rawEffectiveConfig, effectiveModules, modules: effectiveModules };
  const daemonRunning =
    typeof opts.daemonRunning === 'boolean'
      ? opts.daemonRunning
      : Boolean(baseDoctor?.coreEngine?.daemon?.running);

  const agyCfg = readJsonSafe(AGY_CONFIG_JSON), autoRelaunchEnabled = readAutoRelaunchEnabled();
  const fastIoPluginInstalled = isFastIoPluginInstalled(), studioPrefs = loadStudioPrefs();
  let codexStatus = probeLocalCodexStatus({ studioPrefs });
  if (codexStatus.codexAvailable || codexStatus.isThirdPartyRelay) {
    try {
      codexStatus = await probeLocalCodexStatus({
        studioPrefs, includeQuota: true, timeoutMs: codexStatus.isThirdPartyRelay ? 500 : 10000,
      });
    } catch {}
  }
  const codexPluginInstalled = codexStatus.pluginInstalled;
  const usage = opts.usage ?? (await collectUsageStatsAsync({ force: true }));
  const deployMeta = readDeployMeta();
  const pluginPulses =
    opts.pluginPulses ??
    inspectPluginPulses({
      deployedAt: Number(deployMeta.meta?.deployedAt || 0), requireFreshSinceDeploy: false,
      strictSharedModeOverdue: false,
    });
  const acceptanceCfg = loadAcceptanceConfig(REPO_ROOT);
  const acceptanceProbes = Array.isArray(acceptanceCfg?.probes) ? acceptanceCfg.probes : [];
  const acceptanceConfig = {
    present: Boolean(acceptanceCfg?.present),
    path: acceptanceCfg?.present ? '.agents/acceptance.json' : null, probeCount: acceptanceProbes.length,
    probeIds: acceptanceProbes.map((p) => p?.id).filter(Boolean),
    ...(acceptanceCfg?.error ? { error: acceptanceCfg.error } : {}),
  };
  const remoteControl = opts.remoteControl ?? collectRemoteControlDiagnostics();
  const controlState = opts.controlState ?? readDaemonControlState();
  const installedHostVersion = baseDoctor?.antigravityAppVersion || 'unknown';
  const hostBaseline = {
    minVerified: VERIFIED_HOST_BASELINES.minVerifiedVersion,
    latestVerified: VERIFIED_HOST_BASELINES.latestVerifiedVersion, installed: installedHostVersion,
    aboveBaseline: isHostVersionAboveBaseline(installedHostVersion),
    lastVerifiedHostCheck: controlState.lastVerifiedHostCheck,
  };
  const pausedHint = controlState.paused
    ? 'AGY Studio UI injection is currently paused (`studio:off`). Run `npm run studio:on` or `node studio/cli.mjs on` to resume.'
    : null;
  const safeModeHint = controlState.safeMode?.active
    ? `AGY Studio is in read-only safe mode (${controlState.safeMode.reason || 'host_contract_drift'} on ${controlState.safeMode.hostVersion || 'unknown'}). Run \`npm run probe:host\` and \`npm run studio:on\` after verifying.`
    : null;

  const baseDoctorOk = Boolean(
    baseDoctor && !baseDoctor.error && (baseDoctor.ok === true || baseDoctor.status === 'partial')
  );
  const devToolsPortPresent =
    typeof opts.devToolsPortPresent === 'boolean'
      ? opts.devToolsPortPresent
      : discoverEndpoints().some((ep) => Boolean(ep.portFile && existsSync(ep.portFile)));
  const cdpStatus = devToolsPortPresent ? 'ready' : 'pending_restart';
  const restartRequired = !devToolsPortPresent;
  const restartHint = restartRequired
    ? 'Antigravity is not yet exposing DevToolsActivePort. Ask the user to manually quit and reopen Antigravity once (never force-kill from inside an active Antigravity session) so the daemon can attach via CDP.'
    : null;

  let daemonAlignedWithDeploy =
    typeof opts.daemonAlignedWithDeploy === 'boolean' ? opts.daemonAlignedWithDeploy : true;
  if (
    typeof opts.daemonAlignedWithDeploy !== 'boolean' && daemonRepoDir && deployMeta.present &&
    deployMeta.meta?.worktreePath
  ) {
    daemonAlignedWithDeploy = sameNormalizedPath(deployMeta.meta.worktreePath, daemonRepoDir);
  }
  const daemonLabel =
    process.platform === 'darwin'
      ? 'LaunchAgent daemon'
      : process.platform === 'win32' ? 'Windows daemon' : 'systemd daemon';
  const daemonSplitBrainWarning =
    !daemonAlignedWithDeploy && deployMeta.meta
      ? `UI/daemon split-brain: live bundle deployed from '${deployMeta.meta.branch || 'unknown'}' (${deployMeta.meta.worktreePath}), while ${daemonLabel} runs core/daemon.mjs from '${daemonRepoDir}'.`
      : null;

  const hubDiagnostics = opts.hubDiagnostics ?? collectLiveHubDiagnostics();

  const issues = [];
  if (!baseDoctorOk) {
    issues.push(
      `Base installer doctor check failed (${baseDoctor?.error || baseDoctor?.status || 'unknown'}). Run "node studio/cli.mjs install" to repair.`
    );
  }
  if (!pointsToStudio) {
    issues.push(
      `Background ${daemonLabel} does not point to this AGY Studio checkout (${REPO_ROOT}). Run "node studio/cli.mjs install" to re-register the daemon.`
    );
  }
  if (!daemonRunning) {
    issues.push(
      `AGY Studio background daemon is not running. Run "node studio/cli.mjs install" to start the daemon.`
    );
  }
  if (!hasJsMarker || !hasCssMarker || !hasCssSentinel) {
    const missingParts = [
      ...(!hasJsMarker ? ['AGY-STUDIO JS block in user/custom.js'] : []),
      ...(!hasCssMarker || !hasCssSentinel ? ['AGY-STUDIO-CSS block / --ag-studio-css-ready sentinel in user/custom.css'] : []),
    ];
    issues.push(
      `Incomplete Studio bundle (${missingParts.join(' and ')}). Run "node studio/cli.mjs install" to restore complete UI styles and scripts.`
    );
  }
  if (controlState.paused) issues.push(pausedHint);
  if (controlState.safeMode?.active) issues.push(safeModeHint);
  if (effectiveConfig.configEnabled === false || (!effectiveConfig.enabled && !controlState.paused && !controlState.safeMode?.active)) {
    issues.push(
      'AGY Studio is disabled in studio-prefs.json (enabled: false). Run "node studio/cli.mjs config set enabled true" to re-enable.'
    );
  }
  if (effectiveModules.customCss === false) {
    issues.push(
      'AGY Studio stylesheet module is disabled (modules.customCss=false); Studio UI overlays stay off until re-enabled. Run "node studio/cli.mjs config set customCss true".'
    );
  }
  if (effectiveModules.customJs === false) {
    issues.push(
      'AGY Studio runtime script module is disabled (modules.customJs=false). Run "node studio/cli.mjs config set customJs true" to re-enable.'
    );
  }
  if (!daemonAlignedWithDeploy) {
    issues.push(
      daemonSplitBrainWarning ||
        `UI/daemon split-brain: deployed bundle does not match ${daemonLabel} checkout. Run "node studio/cli.mjs install" from the active checkout.`
    );
  }
  if (hubDiagnostics.dualHubConflict) {
    issues.push(
      hubDiagnostics.warning ||
        'Multiple live Antigravity language server hubs detected. Quit the extra host app so only one hub owns ~/.gemini/antigravity.'
    );
  }
  if (!usage?.ok) {
    issues.push('Usage statistics collector reported an error. Check ~/.gemini/antigravity/conversations access and re-run "node studio/cli.mjs doctor".');
  }
  if (!remoteControl.ok) {
    issues.push('Remote control diagnostics reported an unhealthy state. Run "node studio/cli.mjs remote status" to inspect.');
  }
  if (!pluginPulses.ok) {
    issues.push('Managed plugin pulse check failed. Run "node studio/cli.mjs install" to re-sync managed plugins.');
  }
  if (!devToolsPortPresent) issues.push(restartHint);

  const installOk = Boolean(
    baseDoctorOk && pointsToStudio && daemonRunning && hasJsMarker && hasCssMarker && hasCssSentinel && usage?.ok &&
    remoteControl.ok &&
    pluginPulses.ok &&
    effectiveConfig.enabled &&
    effectiveModules.customCss !== false &&
    effectiveModules.customJs !== false
  );
  const liveAttached = Boolean(
    devToolsPortPresent && !controlState.paused && !controlState.safeMode?.active && effectiveConfig.enabled
  );
  const status = controlState.paused
    ? 'paused'
    : controlState.safeMode?.active
      ? 'safe_mode'
      : !installOk
        ? 'failed'
        : !daemonAlignedWithDeploy || hubDiagnostics.dualHubConflict
          ? 'degraded'
          : !devToolsPortPresent ? 'needs_restart' : 'ok';
  const ok = status === 'ok';

  return {
    ok, status, installOk, liveAttached, effectiveConfig, issues, paused: controlState.paused,
    ...(pausedHint ? { pausedHint } : {}), safeMode: controlState.safeMode,
    ...(safeModeHint ? { safeModeHint } : {}), hostBaseline, cdpStatus, restartRequired,
    ...(restartHint ? { restartHint } : {}), repoRoot: REPO_ROOT, daemonRepoDir, daemonAlignedWithDeploy,
    ...(daemonSplitBrainWarning ? { daemonSplitBrainWarning } : {}), deployedFrom: deployMeta.meta,
    ...(deployMeta.nonMainWarning ? { deployedFromWarning: deployMeta.nonMainWarning } : {}),
    daemonPointsToStudio: pointsToStudio,
    ...(baseDoctor?.antigravityAppExe ? { antigravityAppExe: baseDoctor.antigravityAppExe } : {}),
    studioBundle: { jsInjected: hasJsMarker, cssInjected: hasCssMarker && hasCssSentinel, cssSentinel: hasCssSentinel },
    remoteControlEnabled: agyCfg?.userSettings?.remoteControlEnabled ?? agyCfg?.remoteControlEnabled ?? null,
    remoteControl,
    verboseConversationSteps: agyCfg?.userSettings?.verboseConversationSteps ?? null,
    orchestratorModel: agyCfg?.userSettings?.orchestratorModel ?? null,
    autoRelaunchEnabled, fastIoRulesEnabled: studioPrefs?.fastIoRulesEnabled !== false,
    fastIoRuleInstalled: fastIoPluginInstalled, fastIoPluginInstalled,
    opusGatePluginInstalled: isOpusGatePluginInstalled(),
    opusGateHookNode: verifyOpusGateHookNodeRuntime(),
    opusGateQuotaStatePresent: existsSync(QUOTA_STATE_FILE),
    autoCompactPluginInstalled: isAutoCompactPluginInstalled(),
    autoCompactHookNode: verifyInstalledHookNodeRuntime(),
    autoCompactDecoder: verifyLiveScheduleStepDecoder(),
    gitWorkflowPluginInstalled: isGitWorkflowPluginInstalled(),
    gitWorkflowHookNode: verifyGitWorkflowHookNodeRuntime(),
    anchorsPluginInstalled: isAnchorsPluginInstalled(), anchorsHookNode: verifyAnchorsHookNodeRuntime(),
    pluginPulses, acceptanceConfig, fleetDelegationEnabled: readFleetDelegationEnabled(),
    fleetPluginInstalled: isFleetPluginInstalled(), codexPluginInstalled,
    browserPluginInstalled: isBrowserPluginInstalled(),
    computerUsePluginInstalled: isComputerUsePluginInstalled(),
    codexPlugin: {
      installed: codexPluginInstalled, enabled: Boolean(studioPrefs?.codexPluginEnabled),
      execEnabled: Boolean(codexStatus.execEnabled ?? studioPrefs?.codexExecEnabled),
      codexAvailable: Boolean(codexStatus.codexAvailable),
      ...(codexStatus.codexVersion ? { codexVersion: codexStatus.codexVersion } : {}),
      ...(codexStatus.provider ? { provider: codexStatus.provider } : {}),
      isThirdPartyRelay: Boolean(codexStatus.isThirdPartyRelay),
      telemetry: {
        totalRuns: Number(codexStatus.telemetry?.totalRuns || 0),
        reviewRuns: Number(codexStatus.telemetry?.reviewRuns || 0),
        execRuns: Number(codexStatus.telemetry?.execRuns || 0),
        last7dEstimatedUsd: Number(codexStatus.telemetry?.last7dEstimatedUsd || 0),
        ...(codexStatus.telemetry?.lastRunAt ? { lastRunAt: codexStatus.telemetry.lastRunAt } : {}),
      },
      officialQuota: codexStatus.officialQuota
        ? {
            available: Boolean(codexStatus.officialQuota.available),
            ...(codexStatus.officialQuota.reason ? { reason: codexStatus.officialQuota.reason } : {}),
            ...(codexStatus.officialQuota.planType ? { planType: codexStatus.officialQuota.planType } : {}),
            ...(codexStatus.officialQuota.primary
              ? { primaryRemainingPct: codexStatus.officialQuota.primary.remainingPct }
              : {}),
            ...(codexStatus.officialQuota.secondary
              ? { secondaryRemainingPct: codexStatus.officialQuota.secondary.remainingPct }
              : {}),
          }
        : { available: false, reason: codexStatus.codexAvailable ? 'unavailable' : 'codex_unavailable' },
    },
    gitWorkflowStaleProjects: findStalePolicyProjects(loadGitWorkflowPolicy()),
    hubDiagnostics, proxyDiagnostics: collectProxyDiagnostics(),
    usageSummary: {
      daysCount: usage.days.length, unread: usage.unread, latestDay: usage.days.at(-1)?.date || null,
    },
    baseDoctor,
  };
}

function collectProxyDiagnostics() {
  const proxyKeys = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'];
  const shellProxyEnvKeys = proxyKeys.filter((k) => {
    const v = process.env[k];
    return typeof v === 'string' && v.trim().length > 0;
  });
  let systemProxy = null, hint = null;
  if (process.platform === 'darwin') {
    try {
      const raw = execFileSync('scutil', ['--proxy'], { encoding: 'utf8', timeout: 1500 });
      systemProxy = {
        httpEnabled: /\bHTTPEnable\s*:\s*1\b/.test(raw), httpsEnabled: /\bHTTPSEnable\s*:\s*1\b/.test(raw),
        socksEnabled: /\bSOCKSEnable\s*:\s*1\b/.test(raw),
        pacEnabled: /\bProxyAutoConfigEnable\s*:\s*1\b/.test(raw),
      };
      const anySysProxy = systemProxy.httpEnabled || systemProxy.httpsEnabled || systemProxy.socksEnabled || systemProxy.pacEnabled;
      if (shellProxyEnvKeys.length > 0 && !anySysProxy) {
        hint = 'Shell proxy env vars detected while macOS System Proxy is disabled; AGY Studio auto-forwards proxy env vars during CDP relaunch, and enabling System Proxy or TUN mode is recommended if Antigravity language_server reports loadCodeAssist: EOF.';
      }
    } catch {
      systemProxy = null;
    }
  } else if (process.platform === 'win32') {
    systemProxy = collectWinProxyDiagnostics();
    if (systemProxy) {
      const anySysProxy = systemProxy.httpEnabled || systemProxy.httpsEnabled || systemProxy.socksEnabled || systemProxy.pacEnabled;
      if (shellProxyEnvKeys.length > 0 && !anySysProxy) {
        hint = 'Shell proxy env vars detected while Windows System Proxy is disabled; enabling System Proxy or TUN mode is recommended if Antigravity language_server reports loadCodeAssist: EOF.';
      }
    }
  }
  return { shellProxyEnvKeys, systemProxy, hint };
}

const isMainModule = isDirectEntryExecution(import.meta.url);

if (isMainModule) {
  const [cmd = 'deploy', ...cliArgs] = process.argv.slice(2);
  const isPreviewDeploy = cliArgs.includes('--preview') || process.env.MAGA_DEPLOY_ALLOW_NON_MAIN === '1';
  const isForceDeploy = cliArgs.includes('--force');
  const allowNonMainDeploy = isPreviewDeploy || isForceDeploy;
  const skipRulesSync = cliArgs.includes('--no-rules');
  const enableRulesSync = cliArgs.includes('--with-rules');
  const skipShortcut = cliArgs.includes('--no-shortcut');
  const autoRelaunchMode = cliArgs.includes('--no-auto-relaunch')
    ? false
    : cliArgs.includes('--auto-relaunch') ? true : null;

  try {
    if (cmd === 'plan') {
      const plan = buildInstallPlan({
        platform: flagValue(cliArgs, '--platform', true) || process.platform,
        installDir: flagValue(cliArgs, '--dir', true) || REPO_ROOT,
        channel: flagValue(cliArgs, '--channel', true) || 'stable',
        mode: flagValue(cliArgs, '--mode', true) || 'source', withRules: enableRulesSync,
        noRules: skipRulesSync, noAutoRelaunch: cliArgs.includes('--no-auto-relaunch'),
        noShortcut: skipShortcut,
      });
      if (cliArgs.includes('--json')) {
        printJson(plan);
      } else {
        process.stdout.write(formatInstallPlanText(plan));
      }
    } else if (cmd === 'install') {
      const installGuard = evaluateDeployGuard(REPO_ROOT, { allowNonMain: allowNonMainDeploy, mode: 'install' });
      if (!installGuard.allowed) throw new Error(installGuard.reason);
      const { prebuiltBundle } = await runAntiClaudeInstall({ noShortcut: skipShortcut, autoRelaunchMode });
      const deployRes = await deployStudio({ allowNonMain: allowNonMainDeploy, mode: 'install', prebuiltBundle });
      if (readDaemonControlState().paused === true) setPausedState(false);
      const studioPrefsPath = path.join(STATE_DIR, 'studio-prefs.json');
      const fastIoInstallAction = resolveInstallFastIoAction({
        skipRulesSync, enableRulesSync, stateDir: STATE_DIR, studioPrefsPath,
      });
      if (fastIoInstallAction.shouldPersist && typeof fastIoInstallAction.persistValue === 'boolean') {
        const saveRes = await saveStudioPrefsAsync(
          { fastIoRulesEnabled: fastIoInstallAction.persistValue },
          { studioPrefsFile: studioPrefsPath }
        );
        if (!saveRes?.ok) {
          throw new Error(
            `Failed to persist fastIoRulesEnabled=${fastIoInstallAction.persistValue} to ${studioPrefsPath}: ${saveRes?.error || 'unknown'}`
          );
        }
      }
      const rulesRes = reconcileFastIoRules({ mode: fastIoInstallAction.mode, studioPrefsPath });
      const plugins = reconcileManagedPlugins();
      printJson({
        ok: true, command: 'install', deploy: deployRes, rules: rulesRes, fastIoPlugin: rulesRes,
        autoRelaunchEnabled: readAutoRelaunchEnabled(), ...plugins,
      });
    } else if (cmd === 'deploy') {
      await prepareHookBundles();
      const res = await deployStudio({ allowNonMain: isPreviewDeploy, force: isForceDeploy });
      const shouldSyncPlugins = Boolean(res?.ok && !isPreviewDeploy && !res?.deployedFrom?.preview);
      const studioPrefsPath = path.join(STATE_DIR, 'studio-prefs.json');
      const studioPrefs = loadStudioPrefs();
      const fastIoPluginRes = shouldSyncPlugins
        ? reconcileFastIoRules({ mode: 'auto', studioPrefsPath })
        : { ok: true, skipped: true, reason: 'preview_deploy' };
      const plugins = reconcileManagedPlugins({ preview: !shouldSyncPlugins, prefs: studioPrefs });
      printJson({ ...res, fastIoPlugin: fastIoPluginRes, ...plugins });
    } else if (cmd === 'doctor') {
      const report = await runDoctor();
      printJson(report);
      process.exit(report.ok ? 0 : 1);
    } else if (cmd === 'config') {
      const res = await handleConfigCommand(cliArgs);
      printJson(res);
      if (res && res.ok === false) process.exit(1);
    } else if (cmd === 'rollback') {
      const rollbackRes = rollbackStudio();
      try { rmSync(PENDING_HOST_SEED_FILE, { force: true }); } catch {}
      const rulesRes = reconcileFastIoRules({ mode: 'disable' });
      printJson({ ...rollbackRes, rules: rulesRes, fastIoPlugin: rulesRes, ...reconcileManagedPlugins({ remove: true }) });
    } else if (cmd === 'off') {
      const res = setPausedState(true);
      console.log(
        JSON.stringify(
          {
            ...res, command: 'off',
            note: 'AGY Studio UI injection paused without uninstalling. Run `node studio/cli.mjs on` to resume.',
          },
          null,
          2
        )
      );
    } else if (cmd === 'on') {
      let overrideHostVersion = '';
      try {
        const inst = await import(pathToFileURL(path.join(REPO_ROOT, 'install.mjs')).href);
        const fp = typeof inst?.getAntigravityAppFingerprint === 'function' ? inst.getAntigravityAppFingerprint() : null;
        if (fp?.version && fp.version !== 'unknown') overrideHostVersion = fp.version;
      } catch {}
      const res = setPausedState(false, { clearSafeMode: true, overrideHostVersion });
      printJson({ ...res, command: 'on', note: 'AGY Studio resumed.' });
    } else if (cmd === 'safe-mode') {
      const sub = cliArgs[0] || 'status';
      if (sub === 'status') {
        printJson({ ok: true, command: 'safe-mode', ...readDaemonControlState() });
      } else if (sub === 'off') {
        printJson({ ...setSafeModeState(null), command: 'safe-mode', sub: 'off' });
      } else if (sub === 'on') {
        console.log(
          JSON.stringify(
            {
              ...setSafeModeState({
                active: true, reason: 'manual_safe_mode', hostVersion: 'manual', failedContracts: [],
              }),
              command: 'safe-mode', sub: 'on',
            },
            null,
            2
          )
        );
      } else {
        console.error(`Unknown safe-mode subcommand: ${sub}\nUse: status | off | on`);
        process.exit(1);
      }
    } else if (cmd === 'remote') {
      const res = await handleRemoteCommand(cliArgs);
      printJson(res);
    } else if (cmd === 'browser') {
      const res = await handleBrowserCommand(cliArgs);
      printJson(res);
      if (res && res.ok === false) process.exit(1);
    } else if (cmd === 'computer') {
      const res = await handleComputerCommand(cliArgs);
      printJson(res);
      if (res && res.ok === false) process.exit(1);
    } else if (cmd === 'automation') {
      const res = await handleAutomationCommand(cliArgs);
      printJson(res);
      if (res && res.ok === false) process.exit(1);
    } else {
      console.error(`Unknown command: ${cmd}\nUse: install | plan | deploy | doctor | config | rollback | off | on | safe-mode | remote | browser | computer | automation`);
      process.exit(1);
    }
  } catch (err) {
    console.error('[AGY Studio]', err?.message || err);
    process.exit(1);
  }
}
