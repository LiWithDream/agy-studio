#!/usr/bin/env node
/**
 * MAGA (agy-studio) CLI — unified manager for daemon installation, hot-deploy, rules & diagnostics.
 *
 * Commands:
 *   node studio/cli.mjs install         Build & install daemon from this repo + deploy studio + sync plugins
 *   node studio/cli.mjs plan            Print install surface & boundary manifest without modifying files
 *   node studio/cli.mjs deploy          Rebuild & hot-deploy studio JS/CSS bundle into live user/ directory
 *   node studio/cli.mjs doctor          Verify daemon, plist, CDP, usage stats, bundle markers & config
 *   node studio/cli.mjs rollback        Strip studio blocks, remove managed plugins & restore stock defaults
 *   node studio/cli.mjs off | on        Pause or resume AGY Studio UI injection without uninstalling
 *   node studio/cli.mjs safe-mode       Inspect or clear host-drift read-only safe mode (status|off|on)
 *   node studio/cli.mjs learn           Distill cross-session pivots & mid-chat corrections into a Learn Pack
 *   node studio/cli.mjs maintain        Inspect daily/weekly maintenance digest or safely archive stale/merged chats
 *   node studio/cli.mjs remote <subcmd> Manage AGY Studio Remote gateway & paired devices (on|off|status|pair|devices|revoke)
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  CSS_BEGIN,
  JS_BEGIN,
  REPO_ROOT,
  TARGET_CONFIG_JSON,
  TARGET_CUSTOM_CSS,
  TARGET_CUSTOM_JS,
  buildUserCustomJs,
  deployStudio,
  rollbackStudio,
  stripStudioBlocksOnly,
} from './build.mjs';
import {
  DAEMON_OPTIONS_FILE,
  PENDING_HOST_SEED_FILE,
  QUOTA_STATE_FILE,
  STATE_DIR,
  discoverEndpoints,
  isDirectEntryExecution,
  writeAtomicUtf8,
} from '../core/daemon/env.mjs';
import { collectUsageStatsAsync } from './daemon/usage-service.mjs';
import {
  hasLegacyFastIoAgentsMdRule,
  isFastIoPluginInstalled,
  reconcileFastIoRules,
} from './daemon/fast-io-service.mjs';
import { buildInstallPlan, formatInstallPlanText } from './install-manifest.mjs';
import {
  isOpusGatePluginInstalled,
  syncOpusGatePlugin,
  verifyOpusGateHookNodeRuntime,
} from './daemon/opus-gate-service.mjs';
import {
  isAutoCompactPluginInstalled,
  syncAutoCompactPlugin,
  verifyInstalledHookNodeRuntime,
  verifyLiveScheduleStepDecoder,
} from './daemon/auto-compact-service.mjs';
import {
  findStalePolicyProjects,
  isGitWorkflowPluginInstalled,
  loadGitWorkflowPolicy,
  syncGitWorkflowPlugin,
  verifyGitWorkflowHookNodeRuntime,
} from './daemon/git-workflow-service.mjs';
import {
  inspectLegacyLocalAnchorsFile,
  isAnchorsPluginInstalled,
  syncAnchorsPlugin,
  verifyAnchorsHookNodeRuntime,
} from './daemon/anchors-service.mjs';
import { isFleetPluginInstalled, syncFleetPlugin } from './daemon/fleet-service.mjs';
import { isCodexPluginInstalled, probeLocalCodexStatus, reconcileCodexPlugin, syncCodexPlugin } from './daemon/codex-service.mjs';
import { loadStudioPrefs } from '../core/daemon/prefs-bundle.mjs';
import { collectWinProxyDiagnostics, inspectWinCoreDaemon } from '../core/daemon/win-service.mjs';
import { evaluateDeployGuard, readDeployMeta } from './deploy-meta.mjs';
import { readDaemonControlState, setPausedState, setSafeModeState } from './daemon/host-tripwire.mjs';
import { VERIFIED_HOST_BASELINES, isHostVersionAboveBaseline } from './host/contracts.mjs';
import { collectRemoteControlDiagnostics, handleRemoteCommand } from './remote-cli.mjs';
import { inspectPluginPulses } from './plugin-pulse.mjs';
import { loadAcceptanceConfig } from '../core/shared/acceptance-config.mjs';

export { collectRemoteControlDiagnostics } from './remote-cli.mjs';

const HOME = homedir();
const AGENTS_MD = path.join(HOME, '.gemini', 'AGENTS.md');
const AGY_CONFIG_JSON = path.join(HOME, '.gemini', 'config', 'config.json');
const DAEMON_PLIST = path.join(HOME, 'Library', 'LaunchAgents', 'com.antigravity.anti-claude.daemon.plist');

function readJsonSafe(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function readFleetDelegationEnabled() {
  const prefs = readJsonSafe(path.join(STATE_DIR, 'studio-prefs.json'));
  return prefs?.fleetDelegationEnabled !== false;
}

function getArgValue(args, flag) {
  const idx = args.indexOf(flag);
  if (idx !== -1 && idx + 1 < args.length) return args[idx + 1];
  const prefix = `${flag}=`;
  const hit = args.find((a) => typeof a === 'string' && a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : '';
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
    try {
      rmSync(PENDING_HOST_SEED_FILE, { force: true });
    } catch {}
    return { applied: 'live_cdp' };
  }
  writeAtomicUtf8(
    PENDING_HOST_SEED_FILE,
    `${JSON.stringify({ verboseConversationSteps: false, createdAt: Date.now() }, null, 2)}\n`
  );
  return { applied: 'pending_first_attach' };
}

function readAutoRelaunchEnabled() {
  const daemonOpts = readJsonSafe(DAEMON_OPTIONS_FILE);
  if (daemonOpts && typeof daemonOpts.autoRelaunch === 'boolean') {
    return daemonOpts.autoRelaunch;
  }
  const userCfg = readJsonSafe(TARGET_CONFIG_JSON);
  return userCfg?.autoRelaunch !== false;
}

function persistAutoRelaunchPreference(autoRelaunch) {
  const current = readJsonSafe(DAEMON_OPTIONS_FILE);
  const next = current && typeof current === 'object' && !Array.isArray(current) ? { ...current } : {};
  next.autoRelaunch = Boolean(autoRelaunch);
  next.updatedAt = Date.now();
  writeAtomicUtf8(DAEMON_OPTIONS_FILE, `${JSON.stringify(next, null, 2)}\n`);
  return { ok: true, autoRelaunch: next.autoRelaunch, path: DAEMON_OPTIONS_FILE };
}

async function runAntiClaudeInstall({ noShortcut = false, autoRelaunchMode = null } = {}) {
  const installStatePath = path.join(STATE_DIR, 'install-state.json');
  const studioPrefsPath = path.join(STATE_DIR, 'studio-prefs.json');
  const isFreshInstall = !existsSync(installStatePath) && !existsSync(studioPrefsPath);

  await buildUserCustomJs({ writeToRepo: true, allowPrebuilt: true });
  // Strip studio blocks before base install so base custom.{js,css} installs cleanly
  stripStudioBlocksOnly();
  const installScript = path.join(REPO_ROOT, 'install.mjs');
  const args = [installScript, 'install', '--no-auto-update', '--no-agents-rule', '--no-step-unlock'];
  if (noShortcut) args.push('--no-shortcut');
  execFileSync(process.execPath, args, { stdio: 'inherit', cwd: REPO_ROOT, windowsHide: true });

  if (autoRelaunchMode === false || autoRelaunchMode === true) {
    persistAutoRelaunchPreference(autoRelaunchMode);
  }
  if (isFreshInstall) {
    await seedFreshInstallCollapsedSteps();
  }
}

function sameNormalizedPath(aPath, bPath) {
  if (!aPath || !bPath) return false;
  try {
    const realpathNative = realpathSync.native || realpathSync;
    const a = realpathNative(aPath);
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

/**
 * Inspects `hub_*.json` discovery files under `~/.gemini/antigravity/daemon`
 * to flag split-brain conflicts when multiple host apps (e.g. Antigravity.app + Gemini.app)
 * share the same app-data directory concurrently.
 */
export function collectLiveHubDiagnostics(
  daemonDir = path.join(path.dirname(STATE_DIR), 'daemon'),
  { isPidAliveFn = defaultIsPidAlive } = {}
) {
  const empty = { liveHubs: [], staleHubs: [], dualHubConflict: false, warning: null };
  if (!daemonDir || !existsSync(daemonDir)) return empty;
  let files = [];
  try {
    files = readdirSync(daemonDir).filter((f) => /^hub_.*\.json$/i.test(f)).sort();
  } catch {
    return empty;
  }
  const liveHubs = [];
  const staleHubs = [];
  for (const file of files) {
    const parsed = readJsonSafe(path.join(daemonDir, file));
    const pid = Number(parsed?.pid || 0);
    const entry = {
      file,
      pid: Number.isInteger(pid) && pid > 0 ? pid : 0,
      httpPort: Number(parsed?.httpPort || 0) || null,
      lsVersion: typeof parsed?.lsVersion === 'string' ? parsed.lsVersion : null,
    };
    if (entry.pid > 0 && isPidAliveFn(entry.pid)) {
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

export async function runDoctor() {
  let baseDoctor = null;
  try {
    const out = execFileSync(process.execPath, [path.join(REPO_ROOT, 'install.mjs'), 'doctor'], {
      encoding: 'utf8',
      cwd: REPO_ROOT,
      windowsHide: true,
    });
    baseDoctor = JSON.parse(out);
  } catch (err) {
    baseDoctor = { ok: false, error: String(err?.message || err) };
  }

  const expectedDaemonScript = path.join(REPO_ROOT, 'core', 'daemon.mjs');
  let pointsToStudio = false;
  let daemonRepoDir = null;

  if (process.platform === 'darwin') {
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

  const hasJsMarker = existsSync(TARGET_CUSTOM_JS) && readFileSync(TARGET_CUSTOM_JS, 'utf8').includes(JS_BEGIN);
  const hasCssMarker = existsSync(TARGET_CUSTOM_CSS) && readFileSync(TARGET_CUSTOM_CSS, 'utf8').includes(CSS_BEGIN);
  const agyCfg = readJsonSafe(AGY_CONFIG_JSON);
  const autoRelaunchEnabled = readAutoRelaunchEnabled();
  const fastIoPluginInstalled = isFastIoPluginInstalled();
  const fastIoLegacyRulePresent = hasLegacyFastIoAgentsMdRule(AGENTS_MD);
  const hasFastIo = fastIoPluginInstalled || fastIoLegacyRulePresent;
  const studioPrefs = loadStudioPrefs({ migrate: false });
  let codexStatus = probeLocalCodexStatus({ studioPrefs });
  if (codexStatus.codexAvailable || codexStatus.isThirdPartyRelay) {
    try {
      codexStatus = await probeLocalCodexStatus({
        studioPrefs,
        includeQuota: true,
        timeoutMs: codexStatus.isThirdPartyRelay ? 500 : 10000,
      });
    } catch {}
  }
  const codexPluginInstalled = codexStatus.pluginInstalled;
  const usage = await collectUsageStatsAsync({ force: true });
  const deployMeta = readDeployMeta();
  const pluginPulses = inspectPluginPulses({
    deployedAt: Number(deployMeta.meta?.deployedAt || 0),
    requireFreshSinceDeploy: false,
    strictSharedModeOverdue: false,
  });
  const acceptanceCfg = loadAcceptanceConfig(REPO_ROOT);
  const acceptanceProbes = Array.isArray(acceptanceCfg?.probes) ? acceptanceCfg.probes : [];
  const acceptanceConfig = {
    present: Boolean(acceptanceCfg?.present),
    path: acceptanceCfg?.present ? '.agents/acceptance.json' : null,
    probeCount: acceptanceProbes.length,
    probeIds: acceptanceProbes.map((p) => p?.id).filter(Boolean),
    ...(acceptanceCfg?.error ? { error: acceptanceCfg.error } : {}),
  };
  const remoteControl = collectRemoteControlDiagnostics();
  const controlState = readDaemonControlState();
  const installedHostVersion = baseDoctor?.antigravityAppVersion || 'unknown';
  const hostBaseline = {
    minVerified: VERIFIED_HOST_BASELINES.minVerifiedVersion,
    latestVerified: VERIFIED_HOST_BASELINES.latestVerifiedVersion,
    installed: installedHostVersion,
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
  const devToolsPortPresent = discoverEndpoints().some((ep) => Boolean(ep.portFile && existsSync(ep.portFile)));
  const cdpStatus = devToolsPortPresent ? 'ready' : 'pending_restart';
  const restartRequired = !devToolsPortPresent;
  const restartHint = restartRequired
    ? 'Antigravity is not yet exposing DevToolsActivePort. Ask the user to manually quit and reopen Antigravity once (never force-kill from inside an active Antigravity session) so the daemon can attach via CDP.'
    : null;

  let daemonAlignedWithDeploy = true;
  if (daemonRepoDir && deployMeta.present && deployMeta.meta?.worktreePath) {
    daemonAlignedWithDeploy = sameNormalizedPath(deployMeta.meta.worktreePath, daemonRepoDir);
  }
  const daemonLabel =
    process.platform === 'darwin'
      ? 'LaunchAgent daemon'
      : process.platform === 'win32'
        ? 'Windows daemon'
        : 'systemd daemon';
  const daemonSplitBrainWarning =
    !daemonAlignedWithDeploy && deployMeta.meta
      ? `UI/daemon split-brain: live bundle deployed from '${deployMeta.meta.branch || 'unknown'}' (${deployMeta.meta.worktreePath}), while ${daemonLabel} runs core/daemon.mjs from '${daemonRepoDir}'.`
      : null;

  return {
    ok: Boolean(
      baseDoctorOk &&
      pointsToStudio &&
      hasJsMarker &&
      hasCssMarker &&
      usage?.ok &&
      remoteControl.ok &&
      !controlState.safeMode?.active &&
      pluginPulses.ok
    ),
    paused: controlState.paused,
    ...(pausedHint ? { pausedHint } : {}),
    safeMode: controlState.safeMode,
    ...(safeModeHint ? { safeModeHint } : {}),
    hostBaseline,
    cdpStatus,
    restartRequired,
    ...(restartHint ? { restartHint } : {}),
    repoRoot: REPO_ROOT,
    daemonRepoDir,
    daemonAlignedWithDeploy,
    ...(daemonSplitBrainWarning ? { daemonSplitBrainWarning } : {}),
    deployedFrom: deployMeta.meta,
    ...(deployMeta.nonMainWarning ? { deployedFromWarning: deployMeta.nonMainWarning } : {}),
    daemonPointsToStudio: pointsToStudio,
    ...(baseDoctor?.antigravityAppExe ? { antigravityAppExe: baseDoctor.antigravityAppExe } : {}),
    studioBundle: { jsInjected: hasJsMarker, cssInjected: hasCssMarker },
    remoteControlEnabled: agyCfg?.userSettings?.remoteControlEnabled ?? agyCfg?.remoteControlEnabled ?? null,
    remoteControl,
    verboseConversationSteps: agyCfg?.userSettings?.verboseConversationSteps ?? null,
    orchestratorModel: agyCfg?.userSettings?.orchestratorModel ?? null,
    autoRelaunchEnabled,
    fastIoRuleInstalled: hasFastIo,
    fastIoPluginInstalled,
    fastIoLegacyRulePresent,
    opusGatePluginInstalled: isOpusGatePluginInstalled(),
    opusGateHookNode: verifyOpusGateHookNodeRuntime(),
    opusGateQuotaStatePresent: existsSync(QUOTA_STATE_FILE),
    autoCompactPluginInstalled: isAutoCompactPluginInstalled(),
    autoCompactHookNode: verifyInstalledHookNodeRuntime(),
    autoCompactDecoder: verifyLiveScheduleStepDecoder(),
    gitWorkflowPluginInstalled: isGitWorkflowPluginInstalled(),
    gitWorkflowHookNode: verifyGitWorkflowHookNodeRuntime(),
    anchorsPluginInstalled: isAnchorsPluginInstalled(),
    anchorsHookNode: verifyAnchorsHookNodeRuntime(),
    pluginPulses,
    acceptanceConfig,
    fleetDelegationEnabled: readFleetDelegationEnabled(),
    fleetPluginInstalled: isFleetPluginInstalled(),
    codexPluginInstalled,
    codexPlugin: {
      installed: codexPluginInstalled,
      enabled: Boolean(studioPrefs?.codexPluginEnabled),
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
    ...(inspectLegacyLocalAnchorsFile(REPO_ROOT)
      ? {
          legacyLocalAnchorsFile: inspectLegacyLocalAnchorsFile(REPO_ROOT),
          legacyLocalAnchorsHint:
            'Retired Pillar 2 rule file detected (.agents/rules/anchors.local.md). Review and remove it if no longer needed so Antigravity stops re-reading stale rules.',
        }
      : {}),
    gitWorkflowStaleProjects: findStalePolicyProjects(loadGitWorkflowPolicy()),
    hubDiagnostics: collectLiveHubDiagnostics(),
    proxyDiagnostics: collectProxyDiagnostics(),
    usageSummary: {
      daysCount: usage.days.length,
      unread: usage.unread,
      latestDay: usage.days.at(-1)?.date || null,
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
  let systemProxy = null;
  let hint = null;
  if (process.platform === 'darwin') {
    try {
      const raw = execFileSync('scutil', ['--proxy'], { encoding: 'utf8', timeout: 1500 });
      systemProxy = {
        httpEnabled: /\bHTTPEnable\s*:\s*1\b/.test(raw),
        httpsEnabled: /\bHTTPSEnable\s*:\s*1\b/.test(raw),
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
  const allowNonMainDeploy =
    cliArgs.includes('--preview') ||
    cliArgs.includes('--force') ||
    process.env.MAGA_DEPLOY_ALLOW_NON_MAIN === '1';
  const skipRulesSync = cliArgs.includes('--no-rules');
  const enableRulesSync = cliArgs.includes('--with-rules');
  const skipShortcut = cliArgs.includes('--no-shortcut');
  const autoRelaunchMode = cliArgs.includes('--no-auto-relaunch')
    ? false
    : cliArgs.includes('--auto-relaunch')
      ? true
      : null;

  try {
    if (cmd === 'plan') {
      const plan = buildInstallPlan({
        platform: getArgValue(cliArgs, '--platform') || process.platform,
        installDir: getArgValue(cliArgs, '--dir') || REPO_ROOT,
        channel: getArgValue(cliArgs, '--channel') || 'stable',
        mode: getArgValue(cliArgs, '--mode') || 'source',
        withRules: enableRulesSync,
        noRules: skipRulesSync,
        noAutoRelaunch: cliArgs.includes('--no-auto-relaunch'),
        noShortcut: skipShortcut,
      });
      if (cliArgs.includes('--json')) {
        console.log(JSON.stringify(plan, null, 2));
      } else {
        process.stdout.write(formatInstallPlanText(plan));
      }
    } else if (cmd === 'install') {
      const installGuard = evaluateDeployGuard(REPO_ROOT, { allowNonMain: allowNonMainDeploy, mode: 'install' });
      if (!installGuard.allowed) {
        throw new Error(installGuard.reason);
      }
      await runAntiClaudeInstall({ noShortcut: skipShortcut, autoRelaunchMode });
      const deployRes = await deployStudio({ allowNonMain: allowNonMainDeploy, mode: 'install' });
      const rulesMode = skipRulesSync ? 'disable' : enableRulesSync ? 'enable' : 'auto';
      const rulesRes = reconcileFastIoRules({ mode: rulesMode, agentsMdPath: AGENTS_MD });
      const pluginRes = syncOpusGatePlugin();
      const compactPluginRes = syncAutoCompactPlugin();
      const gitWorkflowPluginRes = syncGitWorkflowPlugin();
      const anchorsPluginRes = syncAnchorsPlugin();
      const fleetPluginRes = syncFleetPlugin({ remove: !readFleetDelegationEnabled() });
      const studioPrefs = loadStudioPrefs({ migrate: false });
      const codexPluginRes = reconcileCodexPlugin(studioPrefs);
      console.log(JSON.stringify({ ok: true, command: 'install', deploy: deployRes, rules: rulesRes, fastIoPlugin: rulesRes, autoRelaunchEnabled: readAutoRelaunchEnabled(), opusGatePlugin: pluginRes, autoCompactPlugin: compactPluginRes, gitWorkflowPlugin: gitWorkflowPluginRes, anchorsPlugin: anchorsPluginRes, fleetPlugin: fleetPluginRes, codexPlugin: codexPluginRes }, null, 2));
    } else if (cmd === 'deploy') {
      const res = await deployStudio({ allowNonMain: allowNonMainDeploy });
      const shouldSyncPlugins = Boolean(res?.ok && !allowNonMainDeploy && !res?.deployedFrom?.preview);
      const studioPrefs = loadStudioPrefs({ migrate: false });
      const fastIoPluginRes = shouldSyncPlugins
        ? reconcileFastIoRules({ mode: 'auto', agentsMdPath: AGENTS_MD })
        : { ok: true, skipped: true, reason: 'preview_deploy' };
      const opusGatePluginRes = shouldSyncPlugins
        ? syncOpusGatePlugin()
        : { ok: true, skipped: true, reason: 'preview_deploy' };
      const compactPluginRes = shouldSyncPlugins
        ? syncAutoCompactPlugin()
        : { ok: true, skipped: true, reason: 'preview_deploy' };
      const gitWorkflowPluginRes = shouldSyncPlugins
        ? syncGitWorkflowPlugin()
        : { ok: true, skipped: true, reason: 'preview_deploy' };
      const anchorsPluginRes = shouldSyncPlugins
        ? syncAnchorsPlugin()
        : { ok: true, skipped: true, reason: 'preview_deploy' };
      const fleetPluginRes = shouldSyncPlugins
        ? syncFleetPlugin({ remove: !readFleetDelegationEnabled() })
        : { ok: true, skipped: true, reason: 'preview_deploy' };
      const codexPluginRes = shouldSyncPlugins
        ? reconcileCodexPlugin(studioPrefs)
        : { ok: true, skipped: true, reason: 'preview_deploy' };
      console.log(JSON.stringify({ ...res, fastIoPlugin: fastIoPluginRes, opusGatePlugin: opusGatePluginRes, autoCompactPlugin: compactPluginRes, gitWorkflowPlugin: gitWorkflowPluginRes, anchorsPlugin: anchorsPluginRes, fleetPlugin: fleetPluginRes, codexPlugin: codexPluginRes }, null, 2));
    } else if (cmd === 'doctor') {
      const report = await runDoctor();
      console.log(JSON.stringify(report, null, 2));
      process.exit(report.ok ? 0 : 1);
    } else if (cmd === 'rollback') {
      const rollbackRes = rollbackStudio();
      try {
        rmSync(PENDING_HOST_SEED_FILE, { force: true });
      } catch {}
      const rulesRes = reconcileFastIoRules({ mode: 'disable', agentsMdPath: AGENTS_MD });
      const pluginRes = syncOpusGatePlugin({ remove: true });
      const compactPluginRes = syncAutoCompactPlugin({ remove: true });
      const gitWorkflowPluginRes = syncGitWorkflowPlugin({ remove: true });
      const anchorsPluginRes = syncAnchorsPlugin({ remove: true });
      const fleetPluginRes = syncFleetPlugin({ remove: true });
      const codexPluginRes = syncCodexPlugin({ remove: true });
      console.log(JSON.stringify({ ...rollbackRes, rules: rulesRes, fastIoPlugin: rulesRes, opusGatePlugin: pluginRes, autoCompactPlugin: compactPluginRes, gitWorkflowPlugin: gitWorkflowPluginRes, anchorsPlugin: anchorsPluginRes, fleetPlugin: fleetPluginRes, codexPlugin: codexPluginRes }, null, 2));
    } else if (cmd === 'off') {
      const res = setPausedState(true);
      console.log(
        JSON.stringify(
          {
            ...res,
            command: 'off',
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
      console.log(
        JSON.stringify(
          {
            ...res,
            command: 'on',
            note: 'AGY Studio resumed.',
          },
          null,
          2
        )
      );
    } else if (cmd === 'safe-mode') {
      const sub = cliArgs[0] || 'status';
      if (sub === 'status') {
        console.log(JSON.stringify({ ok: true, command: 'safe-mode', ...readDaemonControlState() }, null, 2));
      } else if (sub === 'off') {
        console.log(JSON.stringify({ ...setSafeModeState(null), command: 'safe-mode', sub: 'off' }, null, 2));
      } else if (sub === 'on') {
        console.log(
          JSON.stringify(
            {
              ...setSafeModeState({
                active: true,
                reason: 'manual_safe_mode',
                hostVersion: 'manual',
                failedContracts: [],
              }),
              command: 'safe-mode',
              sub: 'on',
            },
            null,
            2
          )
        );
      } else {
        console.error(`Unknown safe-mode subcommand: ${sub}\nUse: status | off | on`);
        process.exit(1);
      }
    } else if (cmd === 'learn') {
      const { buildLearnPackAsync } = await import('./daemon/learn-pack-service.mjs');
      const targetDir = getArgValue(cliArgs, '--dir') || process.cwd();
      const daysRaw = getArgValue(cliArgs, '--days');
      const days = daysRaw ? Number(daysRaw) : 14;
      const ignoreWatermark = cliArgs.includes('--all');
      const dryRun = cliArgs.includes('--dry-run');
      const langFlag = getArgValue(cliArgs, '--lang');
      const lang = langFlag || (/^zh/i.test(process.env.LANG || '') ? 'zh' : 'en');
      const res = await buildLearnPackAsync({
        dirPath: targetDir,
        days,
        ignoreWatermark,
        commitState: !dryRun,
        lang,
      });
      if (cliArgs.includes('--json')) {
        console.log(JSON.stringify(res, null, 2));
      } else if (!res.ok) {
        console.error('[AGY Studio] Learn Pack failed:', res.error || 'unknown');
        process.exit(1);
      } else if (res.empty) {
        console.log(
          res.hasOlderInWindow
            ? `[AGY Studio] No new signals after watermark (scanned ${res.scannedChats} chats). Re-run with --all to scan full ${days}d window.`
            : `[AGY Studio] No command pivots or mid-chat corrections found in ${res.scannedChats} recent chats.`
        );
      } else {
        console.log(
          `[AGY Studio] Learn Pack ready (${res.packMode}) | scanned=${res.scannedChats} recurring=${res.recurringCount} singleton=${res.singletonCount} interventions=${res.interventionChatCount}`
        );
        console.log(`[AGY Studio] Archive: ${res.archivePath}\n`);
        console.log(res.prompt);
      }
    } else if (cmd === 'maintain') {
      const {
        archiveStaleConversations,
        computeActionableCount,
        getMaintenanceDigest,
        getScopedMaintenanceDigestAsync,
        runMaintenanceTick,
        unarchiveConversations,
      } = await import('./daemon/maintenance-service.mjs');
      const dirFlag = getArgValue(cliArgs, '--dir');
      const refresh = cliArgs.includes('--refresh');
      const includePrs = cliArgs.includes('--include-prs');
      const archiveMerged = cliArgs.includes('--archive-merged');
      const undo = cliArgs.includes('--undo');
      const apply = cliArgs.includes('--apply');
      const dryRunFlag = cliArgs.includes('--dry-run');
      const asJson = cliArgs.includes('--json');
      const scoped = Boolean(dirFlag);
      const resolvedDir = scoped ? path.resolve(dirFlag) : '';
      const maintOpts = {
        ...(scoped ? { authorizedDirs: [resolvedDir], scopeStaleToRepos: true, persist: false } : {}),
        ...(includePrs ? { includeRemotePrs: true } : {}),
      };
      if (undo) {
        const effectiveDryRun = dryRunFlag || !apply;
        const scopedDigest = await getScopedMaintenanceDigestAsync(
          scoped ? { repoRoot: resolvedDir } : {},
          maintOpts
        );
        const receipt = scopedDigest?.undoReceipt || null;
        const undoResult =
          receipt && Array.isArray(receipt.archivedIds) && receipt.archivedIds.length > 0
            ? await unarchiveConversations(
                {
                  cids: receipt.archivedIds,
                  ...(scoped ? { repoRoot: resolvedDir } : {}),
                  dryRun: effectiveDryRun,
                },
                maintOpts
              )
            : {
                ok: true,
                dryRun: effectiveDryRun,
                candidates: [],
                restored: [],
                unarchived: [],
                skipped: [],
                reason: 'no_undo_receipt',
              };
        const out = {
          ...scopedDigest,
          dryRun: effectiveDryRun,
          undo: undoResult,
          undoReceipt: receipt,
        };
        if (asJson) {
          console.log(JSON.stringify(out, null, 2));
        } else if (!receipt || !receipt.archivedIds?.length) {
          console.log('[AGY Studio] No archive receipt within 24h to undo.');
        } else {
          console.log(
            `[AGY Studio] Maintenance Undo (${undoResult.dryRun ? 'dry-run' : 'apply'}): candidates=${undoResult.candidates?.length || 0} restored=${undoResult.restored?.length || 0} skipped=${undoResult.skipped?.length || 0}${undoResult.reason ? ` (${undoResult.reason})` : ''}`
          );
        }
        if (!undoResult.dryRun && undoResult.ok === false) {
          process.exit(1);
        }
      } else {
        let tickResult = null;
        let digest = null;
        if (scoped) {
          // Scoped `--dir` runs never read unrelated global snapshots and never overwrite global maintenance-snapshot.json
          tickResult = await runMaintenanceTick({ ...maintOpts, force: true });
          digest = tickResult;
        } else {
          if (refresh || includePrs) {
            tickResult = await runMaintenanceTick({ ...maintOpts, force: true });
          }
          digest = getMaintenanceDigest(maintOpts);
          if (archiveMerged && !refresh && !includePrs && !digest.generatedAtMs) {
            tickResult = await runMaintenanceTick(maintOpts);
            digest = getMaintenanceDigest(maintOpts);
          }
        }
        let archiveResult = null;
        const effectiveDryRun = archiveMerged ? (dryRunFlag || !apply) : !apply;
        if (archiveMerged) {
          const mergedCids = (digest.staleChats || [])
            .filter((c) => c.reason === 'merged')
            .map((c) => c.cid);
          archiveResult = await archiveStaleConversations(
            {
              cids: mergedCids,
              ...(scoped ? { repoRoot: resolvedDir } : {}),
              dryRun: effectiveDryRun,
            },
            { ...maintOpts, cli: true }
          );
          if (archiveResult?.archived?.length > 0) {
            if (scoped) {
              const archivedSet = new Set(archiveResult.archived);
              const remainingStale = (digest.staleChats || []).filter((c) => !archivedSet.has(c?.cid));
              digest = {
                ...digest,
                staleChats: remainingStale,
                actionableCount: computeActionableCount({ ...digest, staleChats: remainingStale }),
              };
            } else {
              digest = getMaintenanceDigest(maintOpts);
            }
          }
        }
        const out = {
          ...digest,
          dryRun: effectiveDryRun,
          ...(tickResult?.skipped ? { skipped: tickResult.skipped } : {}),
          ...(archiveResult ? { archive: archiveResult } : {}),
        };
        if (asJson) {
          console.log(JSON.stringify(out, null, 2));
        } else {
          console.log(
            `[AGY Studio] Maintenance Digest | enabled=${digest.enabled} snoozed=${digest.snoozed} actionable=${digest.actionableCount}`
          );
          console.log(
            `  ruleHealth=${digest.ruleHealth?.length || 0} staleChats=${digest.staleChats.length} orphanWorktrees=${digest.orphanWorktrees.length} releaseRadar=${digest.releaseRadar.length} bursts=${digest.guardFriction.recentBursts.length} learnRadar=${digest.learnRadar.length}`
          );
          if (archiveResult) {
            console.log(
              `  archive (${archiveResult.dryRun ? 'dry-run' : 'apply'}): candidates=${archiveResult.candidates?.length || 0} archived=${archiveResult.archived?.length || 0} skipped=${archiveResult.skipped?.length || 0}${archiveResult.reason ? ` (${archiveResult.reason})` : ''}`
            );
          }
        }
        if (archiveResult && !archiveResult.dryRun && archiveResult.ok === false) {
          process.exit(1);
        }
      }
    } else if (cmd === 'remote') {
      const res = await handleRemoteCommand(cliArgs);
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.error(`Unknown command: ${cmd}\nUse: install | plan | deploy | doctor | rollback | off | on | safe-mode | learn | maintain | remote`);
      process.exit(1);
    }
  } catch (err) {
    console.error('[AGY Studio]', err?.message || err);
    process.exit(1);
  }
}
