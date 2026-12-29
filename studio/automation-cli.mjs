/**
 * AGY Studio Automation CLI & Explicit Reversible Migration Services.
 * Supports:
 *   node studio/cli.mjs browser setup [--dry-run] [--extension-id <id>] [--enable-plugin]
 *   node studio/cli.mjs browser runtime status
 *   node studio/cli.mjs browser runtime install <headless-shell|lightpanda>
 *   node studio/cli.mjs browser migrate [--apply] [--rollback <backupDir>]
 *   node studio/cli.mjs computer setup [--apply] [--mode bounded] [--allow-app <app>] [--doctor]
 *   node studio/cli.mjs automation status
 *   node studio/cli.mjs automation stop [--task <taskId>] [--reason <reason>]
 *
 * Migration is strictly opt-in, defaults to read-only dry-run, NEVER runs during
 * daemon startup/install/deploy, and NEVER modifies `~/.gemini/config/config.json`.
 */
import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { flagValue } from '../core/install/cli-utils.mjs';
import { stableNodePath } from '../core/install/paths.mjs';
import { HOME, REPO_ROOT, STATE_DIR } from '../core/daemon/env.mjs';
import { loadStudioPrefs, saveStudioPrefsAsync } from '../core/daemon/prefs-bundle.mjs';
import {
  DEV_EXTENSION_ID,
  NATIVE_HOST_NAME,
  registerNativeHost,
} from './browser-host/register.mjs';
import {
  createAutomationIpcClient,
  resolveAutomationIpcPaths,
} from '../core/shared/automation-ipc.mjs';
import { ERROR_CODES } from '../core/shared/automation-protocol.mjs';
import { readJsonSafe, writeAtomicUtf8, writeJsonAtomic } from '../core/shared/fs-atomic.mjs';
import { isPathInsideDir } from '../core/shared/platform-paths.mjs';
import { createExtensionRegistry } from '../core/daemon/services/automation/browser/extension.mjs';
import { createSlotManager } from '../core/daemon/services/automation/browser/slots.mjs';
import {
  getRuntimeStatus,
  installRuntimeBinary,
} from '../core/daemon/services/automation/browser/runtime-binaries.mjs';
import {
  PINNED_CUA_DRIVER_RELEASE,
  PINNED_CUA_DRIVER_VERSION,
  buildBoundedCapabilityManifest,
  buildMacCuaLaunchAgentPlist,
  buildWinCuaScheduledTaskSpec,
  createCuaRuntimeSupervisor,
  resolveStudioCuaPaths,
  serializeCuaDriverManifest,
} from '../core/daemon/services/automation/computer/runtime.mjs';
import {
  isBrowserPluginInstalled,
  isComputerUsePluginInstalled,
  syncBrowserPlugin,
} from '../core/daemon/services/automation/plugins.mjs';

const execFileAsync = promisify(execFile);

export const LEGACY_MAC_LAUNCH_AGENTS = Object.freeze([
  Object.freeze({
    label: 'com.miracleli.chrome-agy',
    filename: 'com.miracleli.chrome-agy.plist',
    argPatterns: [/--user-data-dir=[^\s<]*Chrome-AGY/i, /--remote-debugging-port=9223/i],
  }),
  Object.freeze({
    label: 'com.miracleli.chrome-agy-sync',
    filename: 'com.miracleli.chrome-agy-sync.plist',
    argPatterns: [/chrome-agy-sync/i],
  }),
]);

export const LEGACY_MAC_SCRIPTS = Object.freeze([
  Object.freeze({
    name: 'chrome-agy-sync',
    relPath: '.local/bin/chrome-agy-sync',
    contentPattern: /(?:chrome-agy|Chrome-AGY|9223|chrome-has-window|Google Chrome)/i,
  }),
  Object.freeze({
    name: 'chrome-has-window',
    relPath: '.local/bin/chrome-has-window',
    contentPattern: /(?:chrome-agy|Chrome-AGY|Google Chrome|osascript|chrome-has-window)/i,
  }),
]);

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function readTextSafe(filePath, fsImpl = fs) {
  try {
    return fsImpl.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function copyDirRecursive(srcDir, destDir, fsImpl = fs) {
  fsImpl.mkdirSync(destDir, { recursive: true });
  const entries = fsImpl.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`Refusing to copy symlink entry during migration: ${srcPath}`);
    }
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath, fsImpl);
    } else if (entry.isFile()) {
      fsImpl.writeFileSync(destPath, fsImpl.readFileSync(srcPath));
    } else {
      throw new Error(`Unsupported filesystem entry during migration: ${srcPath}`);
    }
  }
}

function isLegacyMcpEntry(serverName, entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const cmd = String(entry.command || '');
  const args = Array.isArray(entry.args) ? entry.args.map(String) : [];
  const combined = `${cmd} ${args.join(' ')}`;
  if (!/chrome-devtools-mcp/i.test(combined)) return false;
  return serverName === 'chrome-devtools' || /chrome-devtools-mcp/i.test(combined);
}

export function inspectLegacyChromeSetup({
  homeDir = HOME,
  platform = process.platform,
  fsImpl = fs,
} = {}) {
  const resolvedHome = path.resolve(homeDir);
  const launchAgents = [];
  const launchAgentsDir = path.join(resolvedHome, 'Library', 'LaunchAgents');

  for (const spec of LEGACY_MAC_LAUNCH_AGENTS) {
    const filePath = path.join(launchAgentsDir, spec.filename);
    const exists = fsImpl.existsSync(filePath);
    if (!exists) {
      launchAgents.push({ label: spec.label, path: filePath, exists: false, confirmedLegacy: false, reason: 'not_found' });
      continue;
    }
    const content = readTextSafe(filePath, fsImpl) || '';
    const labelRe = new RegExp(`<key>Label</key>\\s*<string>\\s*${escapeRegExp(spec.label)}\\s*</string>`);
    const labelMatches = labelRe.test(content);
    const argsMatch = spec.argPatterns.some((re) => re.test(content));
    const confirmedLegacy = Boolean(labelMatches && argsMatch);
    launchAgents.push({
      label: spec.label,
      path: filePath,
      exists: true,
      labelMatches,
      argsMatch,
      confirmedLegacy,
      reason: confirmedLegacy ? 'confirmed_legacy_launch_agent' : 'signature_mismatch_preserved',
    });
  }

  const scripts = [];
  for (const spec of LEGACY_MAC_SCRIPTS) {
    const filePath = path.join(resolvedHome, ...spec.relPath.split('/'));
    if (!fsImpl.existsSync(filePath)) {
      scripts.push({ name: spec.name, path: filePath, exists: false, confirmedLegacy: false, reason: 'not_found' });
      continue;
    }
    let isDir = false;
    try { isDir = fsImpl.lstatSync(filePath).isDirectory(); } catch {}
    if (isDir) {
      scripts.push({ name: spec.name, path: filePath, exists: true, confirmedLegacy: false, reason: 'unexpected_directory' });
      continue;
    }
    const content = readTextSafe(filePath, fsImpl) || '';
    const confirmedLegacy = spec.contentPattern.test(content);
    scripts.push({
      name: spec.name,
      path: filePath,
      exists: true,
      confirmedLegacy,
      reason: confirmedLegacy ? 'confirmed_legacy_script' : 'signature_mismatch_preserved',
    });
  }

  const mcpConfigPath = path.join(resolvedHome, '.gemini', 'config', 'mcp_config.json');
  const mcpExists = fsImpl.existsSync(mcpConfigPath);
  const mcpDoc = mcpExists ? readJsonSafe(mcpConfigPath, null, fsImpl) : null;
  const mcpServers = mcpDoc?.mcpServers && typeof mcpDoc.mcpServers === 'object' && !Array.isArray(mcpDoc.mcpServers)
    ? mcpDoc.mcpServers
    : {};
  const matchedMcpServers = [];
  const preservedMcpServers = [];
  for (const [key, value] of Object.entries(mcpServers)) {
    if (isLegacyMcpEntry(key, value)) {
      matchedMcpServers.push({
        name: key,
        command: String(value.command || ''),
        args: Array.isArray(value.args) ? value.args.map(String) : [],
      });
    } else {
      preservedMcpServers.push(key);
    }
  }

  const legacyPlugins = [];
  const chromeDevtoolsPluginDir = path.join(resolvedHome, '.gemini', 'config', 'plugins', 'chrome-devtools-plugin');
  if (fsImpl.existsSync(chromeDevtoolsPluginDir)) {
    let isDir = false;
    try { isDir = fsImpl.lstatSync(chromeDevtoolsPluginDir).isDirectory(); } catch {}
    const pluginManifest = isDir ? readJsonSafe(path.join(chromeDevtoolsPluginDir, 'plugin.json'), null, fsImpl) : null;
    const confirmedLegacy = Boolean(isDir && pluginManifest?.name === 'chrome-devtools-plugin');
    legacyPlugins.push({
      name: 'chrome-devtools-plugin',
      path: chromeDevtoolsPluginDir,
      exists: true,
      confirmedLegacy,
      reason: confirmedLegacy ? 'confirmed_legacy_plugin' : 'signature_mismatch_preserved',
    });
  }

  return {
    platform,
    homeDir: resolvedHome,
    launchAgents,
    scripts,
    legacyPlugins,
    mcpConfig: {
      path: mcpConfigPath,
      exists: mcpExists,
      validJson: Boolean(mcpDoc && typeof mcpDoc === 'object'),
      matchedServers: matchedMcpServers,
      preservedServers: preservedMcpServers,
    },
    untouchedGuaranteed: [path.join(resolvedHome, '.gemini', 'config', 'config.json')],
  };
}

function unloadMacLaunchAgent(label, plistPath, { uid, execFileSyncImpl = execFileSync } = {}) {
  const domainTarget = `gui/${uid}/${label}`;
  try {
    execFileSyncImpl('launchctl', ['bootout', domainTarget], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 5000,
    });
    return { ok: true, method: 'bootout', target: domainTarget };
  } catch {
    try {
      execFileSyncImpl('launchctl', ['unload', plistPath], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 5000,
      });
      return { ok: true, method: 'unload', target: plistPath };
    } catch (err) {
      return { ok: false, method: 'not_loaded_or_skipped', target: domainTarget, message: String(err?.message || err) };
    }
  }
}

function reloadMacLaunchAgent(plistPath, { uid, execFileSyncImpl = execFileSync } = {}) {
  const domain = `gui/${uid}`;
  try {
    execFileSyncImpl('launchctl', ['bootstrap', domain, plistPath], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 5000,
    });
    return { ok: true, method: 'bootstrap', target: plistPath };
  } catch (err) {
    return { ok: false, method: 'bootstrap_skipped', target: plistPath, message: String(err?.message || err) };
  }
}

export function rollbackBrowserMigration({
  rollbackDir,
  platform = process.platform,
  uid = typeof process.getuid === 'function' ? process.getuid() : 501,
  fsImpl = fs,
  execFileSyncImpl = execFileSync,
} = {}) {
  if (!rollbackDir || typeof rollbackDir !== 'string') {
    return { ok: false, error: 'missing_rollback_dir', message: 'Provide --rollback <backupDir>' };
  }
  const resolvedBackupDir = path.resolve(rollbackDir);
  const manifestPath = path.join(resolvedBackupDir, 'manifest.json');
  const manifest = readJsonSafe(manifestPath, null, fsImpl);
  if (!manifest || manifest.kind !== 'agy-browser-migration-backup' || !Array.isArray(manifest.files)) {
    return {
      ok: false,
      error: 'invalid_backup_manifest',
      message: `Invalid or missing migration backup manifest at ${manifestPath}`,
    };
  }

  const restoredFiles = [];
  const reloadedLaunchAgents = [];

  for (const item of manifest.files) {
    const srcPath = path.resolve(resolvedBackupDir, item.backupRelPath);
    if (!isPathInsideDir(resolvedBackupDir, srcPath, { platform })) {
      return {
        ok: false,
        error: 'unsafe_backup_path',
        message: `Backup entry escapes backupDir: ${item.backupRelPath}`,
      };
    }
    if (item.kind === 'plugin_dir') {
      let srcIsDir = false;
      try { srcIsDir = fsImpl.existsSync(srcPath) && fsImpl.lstatSync(srcPath).isDirectory(); } catch {}
      if (!srcIsDir) {
        return {
          ok: false,
          error: 'missing_backup_source',
          message: `Backup plugin directory missing or invalid: ${srcPath}`,
        };
      }
      const parentDir = path.dirname(item.originalPath);
      fsImpl.mkdirSync(parentDir, { recursive: true });
      const nonce = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
      const stageDir = `${item.originalPath}.agy-restore-${nonce}`;
      const prevDir = `${item.originalPath}.agy-prev-${nonce}`;
      let movedPrev = false;
      try {
        copyDirRecursive(srcPath, stageDir, fsImpl);
        if (fsImpl.existsSync(item.originalPath)) {
          fsImpl.renameSync(item.originalPath, prevDir);
          movedPrev = true;
        }
        fsImpl.renameSync(stageDir, item.originalPath);
        if (movedPrev) {
          try { fsImpl.rmSync(prevDir, { recursive: true, force: true }); } catch {}
        }
      } catch (err) {
        if (movedPrev && !fsImpl.existsSync(item.originalPath) && fsImpl.existsSync(prevDir)) {
          try { fsImpl.renameSync(prevDir, item.originalPath); } catch {}
        }
        try { fsImpl.rmSync(stageDir, { recursive: true, force: true }); } catch {}
        throw err;
      }
      restoredFiles.push({ path: item.originalPath, kind: item.kind });
      continue;
    }
    const content = fsImpl.readFileSync(srcPath);
    const mode = item.kind === 'script' ? 0o755 : 0o644;
    fsImpl.mkdirSync(path.dirname(item.originalPath), { recursive: true });
    writeAtomicUtf8(item.originalPath, content, {
      fsImpl,
      platform,
      mode: platform === 'win32' ? undefined : mode,
      enforceMode: platform !== 'win32',
    });
    restoredFiles.push({ path: item.originalPath, kind: item.kind });
    if (item.kind === 'launch_agent' && platform === 'darwin') {
      const reload = reloadMacLaunchAgent(item.originalPath, { uid, execFileSyncImpl });
      reloadedLaunchAgents.push({ label: item.label || '', path: item.originalPath, ...reload });
    }
  }

  return {
    ok: true,
    command: 'browser migrate',
    mode: 'rollback',
    backupDir: resolvedBackupDir,
    restoredFiles,
    reloadedLaunchAgents,
  };
}

export function runBrowserMigration({
  apply = false,
  rollbackDir = '',
  homeDir = HOME,
  stateDir = STATE_DIR,
  platform = process.platform,
  uid = typeof process.getuid === 'function' ? process.getuid() : 501,
  fsImpl = fs,
  execFileSyncImpl = execFileSync,
  now = () => Date.now(),
} = {}) {
  if (rollbackDir) {
    return rollbackBrowserMigration({ rollbackDir, platform, uid, fsImpl, execFileSyncImpl });
  }

  const inventory = inspectLegacyChromeSetup({ homeDir, platform, fsImpl });
  const confirmedAgents = inventory.launchAgents.filter((a) => a.confirmedLegacy);
  const confirmedScripts = inventory.scripts.filter((s) => s.confirmedLegacy);
  const confirmedPlugins = (inventory.legacyPlugins || []).filter((p) => p.confirmedLegacy);
  const matchedMcp = inventory.mcpConfig.matchedServers;

  const actions = [
    ...confirmedAgents.map((a) => ({ action: 'unload_and_remove_launch_agent', label: a.label, path: a.path })),
    ...confirmedScripts.map((s) => ({ action: 'remove_legacy_script', name: s.name, path: s.path })),
    ...confirmedPlugins.map((p) => ({ action: 'remove_legacy_plugin', name: p.name, path: p.path })),
    ...matchedMcp.map((m) => ({ action: 'remove_mcp_server_entry', name: m.name, path: inventory.mcpConfig.path })),
  ];

  if (!apply) {
    return {
      ok: true,
      command: 'browser migrate',
      mode: 'dry_run',
      apply: false,
      hasLegacyTargets: actions.length > 0,
      inventory,
      actions,
      untouchedGuaranteed: inventory.untouchedGuaranteed,
      hint: actions.length > 0
        ? 'Dry-run only (no files changed). Re-run with `--apply` to create a timestamped backup and migrate confirmed legacy entries.'
        : 'No confirmed legacy Chrome automation targets found.',
    };
  }

  const resolvedState = path.resolve(stateDir);
  const ts = new Date(now()).toISOString().replace(/[:.]/g, '-');
  const suffix = crypto.randomBytes(3).toString('hex');
  const backupDir = path.join(resolvedState, 'automation', 'migrations', `browser-migrate-${ts}-${suffix}`);
  const backupFilesDir = path.join(backupDir, 'files');
  const backedUpFiles = [];

  const backupOne = (originalPath, kind, extra = {}) => {
    const relName = `${kind}-${backedUpFiles.length}-${path.basename(originalPath)}`;
    const backupRelPath = path.join('files', relName);
    const dest = path.join(backupFilesDir, relName);
    fsImpl.mkdirSync(path.dirname(dest), { recursive: true });
    fsImpl.writeFileSync(dest, fsImpl.readFileSync(originalPath));
    backedUpFiles.push({
      originalPath,
      backupRelPath,
      kind,
      ...extra,
    });
  };

  for (const a of confirmedAgents) backupOne(a.path, 'launch_agent', { label: a.label });
  for (const s of confirmedScripts) backupOne(s.path, 'script', { name: s.name });
  for (const p of confirmedPlugins) {
    const relName = `plugin_dir-${backedUpFiles.length}-${path.basename(p.path)}`;
    const backupRelPath = path.join('files', relName);
    const dest = path.join(backupFilesDir, relName);
    copyDirRecursive(p.path, dest, fsImpl);
    backedUpFiles.push({ originalPath: p.path, backupRelPath, kind: 'plugin_dir', name: p.name });
  }
  if (matchedMcp.length > 0 && inventory.mcpConfig.exists) {
    backupOne(inventory.mcpConfig.path, 'mcp_config', {
      removedServers: matchedMcp.map((m) => m.name),
    });
  }

  const manifestPath = path.join(backupDir, 'manifest.json');
  fsImpl.mkdirSync(backupDir, { recursive: true });
  writeJsonAtomic(
    manifestPath,
    {
      kind: 'agy-browser-migration-backup',
      version: 1,
      createdAt: new Date(now()).toISOString(),
      homeDir: inventory.homeDir,
      platform,
      files: backedUpFiles,
    },
    { fsImpl },
  );

  const removedLaunchAgents = [];
  for (const a of confirmedAgents) {
    const unload = platform === 'darwin'
      ? unloadMacLaunchAgent(a.label, a.path, { uid, execFileSyncImpl })
      : { ok: true, method: 'non_darwin_skipped' };
    fsImpl.rmSync(a.path, { force: true });
    removedLaunchAgents.push({ label: a.label, path: a.path, unload });
  }

  const removedScripts = [];
  for (const s of confirmedScripts) {
    fsImpl.rmSync(s.path, { force: true });
    removedScripts.push({ name: s.name, path: s.path });
  }

  const removedPlugins = [];
  for (const p of confirmedPlugins) {
    fsImpl.rmSync(p.path, { recursive: true, force: true });
    removedPlugins.push({ name: p.name, path: p.path });
  }

  const removedMcpServers = [];
  if (matchedMcp.length > 0 && inventory.mcpConfig.exists) {
    const parsed = readJsonSafe(inventory.mcpConfig.path, null, fsImpl);
    if (parsed && typeof parsed === 'object' && parsed.mcpServers && typeof parsed.mcpServers === 'object') {
      const nextServers = { ...parsed.mcpServers };
      for (const m of matchedMcp) {
        if (Object.prototype.hasOwnProperty.call(nextServers, m.name)) {
          delete nextServers[m.name];
          removedMcpServers.push(m.name);
        }
      }
      const nextDoc = { ...parsed, mcpServers: nextServers };
      writeAtomicUtf8(inventory.mcpConfig.path, `${JSON.stringify(nextDoc, null, 2)}\n`, {
        fsImpl,
        platform,
        mode: platform === 'win32' ? undefined : 0o644,
      });
    }
  }

  return {
    ok: true,
    command: 'browser migrate',
    mode: 'applied',
    apply: true,
    backupDir,
    manifestPath,
    removedLaunchAgents,
    removedScripts,
    removedPlugins,
    removedMcpServers,
    preservedMcpServers: inventory.mcpConfig.preservedServers,
    untouchedGuaranteed: inventory.untouchedGuaranteed,
    rollbackCommand: `node studio/cli.mjs browser migrate --rollback "${backupDir}"`,
  };
}

export async function runBrowserSetup({
  dryRun = false,
  extensionIds = [DEV_EXTENSION_ID],
  enablePlugin = false,
  homeDir = HOME,
  stateDir = STATE_DIR,
  pluginsDir,
  studioPrefsFile,
  platform = process.platform,
  nodePath = stableNodePath(process.execPath),
  fsImpl = fs,
  execFileSyncImpl = execFileSync,
} = {}) {
  const registration = registerNativeHost({
    dryRun,
    platform,
    homeDir,
    stateDir,
    nodePath,
    extensionIds,
    fsImpl,
    execFileSyncImpl,
  });

  let pluginSync = null;
  if (enablePlugin && !dryRun) {
    await saveStudioPrefsAsync(
      { browserPluginEnabled: true },
      studioPrefsFile ? { studioPrefsFile } : { stateDir },
    );
    pluginSync = syncBrowserPlugin({ remove: false }, pluginsDir ? { pluginsDir } : {});
  }

  return {
    ok: Boolean(registration.ok && (!pluginSync || pluginSync.ok)),
    command: 'browser setup',
    dryRun: Boolean(dryRun),
    nativeHostName: NATIVE_HOST_NAME,
    extensionDir: path.join(REPO_ROOT, 'studio', 'browser-extension'),
    extensionIds,
    registration,
    ...(pluginSync ? { pluginSync } : {}),
    nextSteps: [
      `Load unpacked Chrome extension from ${path.join(REPO_ROOT, 'studio', 'browser-extension')} in chrome://extensions`,
      'Open the AGY Studio extension popup to view your local installationId and pair the profile',
      'Enable the maga-browser plugin in Studio Settings (or pass --enable-plugin)',
    ],
  };
}

export async function runComputerSetup({
  apply = false,
  mode = 'bounded',
  allowedApps = [],
  doctor = false,
  homeDir = HOME,
  stateDir = STATE_DIR,
  platform = process.platform,
  sessionContext,
  userId = '',
  fsImpl = fs,
  execFileImpl = execFileAsync,
} = {}) {
  if (mode !== 'bounded') {
    return {
      ok: false,
      code: ERROR_CODES.POLICY_BLOCKED,
      message: `Unsupported mode "${String(mode)}": only "bounded" mode is permitted`,
    };
  }
  const paths = resolveStudioCuaPaths({ stateDir, homeDir, platform, fsImpl });
  const manifest = buildBoundedCapabilityManifest({ allowedApps, mode: 'bounded' });
  const serviceSpec = platform === 'win32'
    ? buildWinCuaScheduledTaskSpec({ stateDir, homeDir, userId, sessionContext, manifestPath: paths.manifestPath })
    : buildMacCuaLaunchAgentPlist({ stateDir, homeDir, manifestPath: paths.manifestPath, fsImpl });

  const binaryPresent = fsImpl.existsSync(paths.appBinaryPath);
  const written = [];

  if (apply) {
    fsImpl.mkdirSync(paths.runtimeDir, { recursive: true, mode: 0o700 });
    writeAtomicUtf8(paths.manifestPath, `${JSON.stringify(serializeCuaDriverManifest(manifest), null, 2)}\n`, {
      fsImpl,
      platform,
      mode: platform === 'win32' ? undefined : 0o600,
      enforceMode: platform !== 'win32',
    });
    written.push(paths.manifestPath);
    if (platform === 'darwin' && serviceSpec.plistPath && serviceSpec.plistXml) {
      fsImpl.mkdirSync(path.dirname(serviceSpec.plistPath), { recursive: true });
      writeAtomicUtf8(serviceSpec.plistPath, serviceSpec.plistXml, {
        fsImpl,
        platform,
        mode: 0o644,
      });
      written.push(serviceSpec.plistPath);
    }
  }

  let doctorReport = null;
  if (doctor && binaryPresent) {
    const supervisor = createCuaRuntimeSupervisor({ stateDir, homeDir, platform, fsImpl, execFileImpl });
    doctorReport = await supervisor.runDoctor();
  }

  return {
    ok: true,
    command: 'computer setup',
    apply: Boolean(apply),
    platform,
    pinnedDriverVersion: PINNED_CUA_DRIVER_VERSION,
    release: PINNED_CUA_DRIVER_RELEASE,
    binaryPresent,
    paths,
    manifest,
    serviceSpec,
    written,
    ...(doctorReport ? { doctor: doctorReport } : {}),
  };
}

async function runBrowserPair({
  action = 'pair',
  installationId = '',
  alias = '',
  setDefault = false,
  stateDir = STATE_DIR,
  homeDir = HOME,
  platform = process.platform,
  persistPrefs = true,
  createIpcClient = createAutomationIpcClient,
} = {}) {
  const client = createIpcClient({ clientRole: 'cli', reconnect: false, stateDir, homeDir, platform });
  try {
    await client.waitReady(1200);
    let targetId = String(installationId || '').trim();
    let effectiveDefault = Boolean(setDefault);
    if (action === 'pair' && !targetId) {
      const live = await client.request('cli.status', {}, { timeoutMs: 1200 });
      const allProfiles = Array.isArray(live?.browser?.profiles) ? live.browser.profiles : [];
      const onlineProfiles = allProfiles.filter((p) => p.online);
      if (onlineProfiles.length !== 1) {
        return {
          ok: false,
          command: 'browser pair',
          error: 'profile_selection_required',
          message: onlineProfiles.length === 0
            ? 'No live Chrome extension connected; load studio/browser-extension first'
            : 'Multiple live Chrome profiles connected; specify --id <installationId>',
          profiles: allProfiles,
        };
      }
      targetId = onlineProfiles[0].installationId;
      if (!live?.browser?.defaultProfileId) effectiveDefault = true;
    }
    const res = await client.request('cli.browser.pair', {
      action,
      installationId: targetId,
      alias: String(alias || '').trim(),
      setDefault: effectiveDefault,
    }, { timeoutMs: 1200 });
    if (res?.ok && persistPrefs !== false) {
      try {
        await saveStudioPrefsAsync({
          browserProfiles: (res.profiles || []).filter((p) => p.paired).map((p) => ({
            installationId: p.installationId,
            alias: p.alias,
            paired: true,
          })),
          browserDefaultProfileId: res.defaultProfileId || '',
        }, { stateDir });
      } catch {}
    }
    return { ...res, command: `browser ${action}` };
  } catch (err) {
    return { ok: false, command: `browser ${action}`, error: 'broker_unavailable', message: String(err?.message || err) };
  } finally {
    client.close();
  }
}

async function runComputerPermissions({
  grant = false,
  homeDir = HOME,
  stateDir = STATE_DIR,
  platform = process.platform,
  fsImpl = fs,
  execFileImpl = execFileAsync,
  execFileSyncImpl = execFileSync,
} = {}) {
  const paths = resolveStudioCuaPaths({ stateDir, homeDir, platform, fsImpl });
  if (!fsImpl.existsSync(paths.appBinaryPath)) {
    return { ok: false, command: 'computer permissions', error: 'binary_missing', appBinaryPath: paths.appBinaryPath };
  }
  if (grant) {
    execFileSyncImpl(paths.appBinaryPath, ['permissions', 'grant'], { stdio: 'inherit' });
    return { ok: true, command: 'computer permissions', grant: true, appBinaryPath: paths.appBinaryPath };
  }
  const { stdout } = await execFileImpl(paths.appBinaryPath, ['permissions', 'status', '--json'], { timeout: 10_000, windowsHide: true });
  let permissions = null;
  try { permissions = JSON.parse(String(stdout || '').trim()); } catch {}
  return { ok: true, command: 'computer permissions', appBinaryPath: paths.appBinaryPath, permissions };
}

const RUNTIME_ENGINE_ALIASES = Object.freeze({
  'headless-shell': 'chrome-headless-shell',
  'chrome-headless-shell': 'chrome-headless-shell',
  lightpanda: 'lightpanda',
});

function resolveRuntimeTarget(args = []) {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '--state-dir' || token === '--home-dir') { i += 1; continue; }
    if (token.startsWith('--')) continue;
    return token;
  }
  return '';
}

export async function handleBrowserCommand(subArgs = [], opts = {}) {
  const [sub = 'setup', ...rest] = subArgs;
  if (sub === 'setup') {
    const dryRun = rest.includes('--dry-run');
    const enablePlugin = rest.includes('--enable-plugin');
    const extId = flagValue(rest, '--extension-id', true);
    const homeDir = flagValue(rest, '--home-dir', true) || opts.homeDir || HOME;
    const stateDir = flagValue(rest, '--state-dir', true) || opts.stateDir || STATE_DIR;
    return runBrowserSetup({
      dryRun,
      enablePlugin,
      extensionIds: extId ? [extId] : [DEV_EXTENSION_ID],
      homeDir,
      stateDir,
      ...opts,
    });
  }
  if (sub === 'pair' || sub === 'unpair') {
    return runBrowserPair({
      action: sub,
      installationId: flagValue(rest, '--id', true) || '',
      alias: flagValue(rest, '--alias', true) || '',
      setDefault: rest.includes('--default'),
      homeDir: flagValue(rest, '--home-dir', true) || opts.homeDir || HOME,
      stateDir: flagValue(rest, '--state-dir', true) || opts.stateDir || STATE_DIR,
      ...opts,
    });
  }
  if (sub === 'migrate') {
    const apply = rest.includes('--apply');
    const rollbackDir = flagValue(rest, '--rollback', true) || '';
    const homeDir = flagValue(rest, '--home-dir', true) || opts.homeDir || HOME;
    const stateDir = flagValue(rest, '--state-dir', true) || opts.stateDir || STATE_DIR;
    return runBrowserMigration({
      apply,
      rollbackDir,
      homeDir,
      stateDir,
      ...opts,
    });
  }
  if (sub === 'runtime') {
    const [action = 'status', ...runtimeRest] = rest;
    const stateDir = flagValue(runtimeRest, '--state-dir', true) || opts.stateDir || STATE_DIR;
    const platform = opts.platform || process.platform;
    if (action === 'status') {
      const status = await getRuntimeStatus({
        stateDir,
        platform,
        ...(opts.fsImpl ? { fsImpl: opts.fsImpl } : {}),
      });
      return { ok: true, command: 'browser runtime status', ...status };
    }
    if (action === 'install') {
      const rawTarget = resolveRuntimeTarget(runtimeRest);
      const engine = RUNTIME_ENGINE_ALIASES[String(rawTarget || '').trim().toLowerCase()];
      if (!engine) {
        return {
          ok: false,
          command: 'browser runtime install',
          error: 'invalid_runtime_engine',
          message: 'Specify runtime engine: headless-shell | chrome-headless-shell | lightpanda',
        };
      }
      const res = await installRuntimeBinary({
        engine,
        stateDir,
        platform,
        force: runtimeRest.includes('--force'),
        ...(opts.fsImpl ? { fsImpl: opts.fsImpl } : {}),
      });
      return { command: 'browser runtime install', engine, ...res };
    }
    throw new Error(`Unknown browser runtime subcommand: ${action}\nUse: status | install <headless-shell|lightpanda>`);
  }
  throw new Error(`Unknown browser subcommand: ${sub}\nUse: setup | pair | unpair | migrate | runtime`);
}

export async function handleComputerCommand(subArgs = [], opts = {}) {
  const [sub = 'setup', ...rest] = subArgs;
  if (sub === 'setup') {
    const apply = rest.includes('--apply');
    const doctor = rest.includes('--doctor');
    const mode = flagValue(rest, '--mode', true) || 'bounded';
    const rawApps = flagValue(rest, '--allow-app', true);
    const allowedApps = rawApps ? rawApps.split(',').map((s) => s.trim()).filter(Boolean) : [];
    const homeDir = flagValue(rest, '--home-dir', true) || opts.homeDir || HOME;
    const stateDir = flagValue(rest, '--state-dir', true) || opts.stateDir || STATE_DIR;
    return runComputerSetup({
      apply,
      doctor,
      mode,
      allowedApps,
      homeDir,
      stateDir,
      ...opts,
    });
  }
  if (sub === 'permissions') {
    return runComputerPermissions({
      grant: rest.includes('--grant'),
      homeDir: flagValue(rest, '--home-dir', true) || opts.homeDir || HOME,
      stateDir: flagValue(rest, '--state-dir', true) || opts.stateDir || STATE_DIR,
      ...opts,
    });
  }
  throw new Error(`Unknown computer subcommand: ${sub}\nUse: setup | permissions`);
}

export async function handleAutomationCommand(subArgs = [], opts = {}) {
  const [sub = 'status', ...rest] = subArgs;
  const stateDir = flagValue(rest, '--state-dir', true) || opts.stateDir || STATE_DIR;
  const homeDir = flagValue(rest, '--home-dir', true) || opts.homeDir || HOME;
  const ipcPaths = resolveAutomationIpcPaths({ stateDir, homeDir, platform: opts.platform });

  if (sub === 'status') {
    const prefs = loadStudioPrefs({ stateDir });
    const extReg = createExtensionRegistry({ stateFile: path.join(stateDir, 'automation', 'browser-profiles.json') });
    const slotMgr = createSlotManager({ appDataDir: stateDir, platform: opts.platform });
    let brokerOnline = false;
    let brokerEpoch = null;
    let liveBrowser = null;
    if (opts.probeIpc !== false) {
      const client = (opts.createIpcClient || createAutomationIpcClient)({
        clientRole: 'cli',
        reconnect: false,
        stateDir,
        homeDir,
        platform: opts.platform,
      });
      try {
        const ready = await client.waitReady(800);
        brokerOnline = true;
        brokerEpoch = ready?.brokerEpoch || null;
        const live = await client.request('cli.status', {}, { timeoutMs: 1200 }).catch(() => null);
        if (live?.ok && live.browser) liveBrowser = live.browser;
      } catch {} finally {
        client.close();
      }
    }
    return {
      ok: true,
      command: 'automation status',
      brokerOnline,
      brokerEpoch,
      ipcPaths,
      plugins: {
        browser: { enabled: Boolean(prefs.browserPluginEnabled), installed: isBrowserPluginInstalled(opts) },
        computerUse: { enabled: Boolean(prefs.computerUsePluginEnabled), installed: isComputerUsePluginInstalled(opts) },
      },
      browser: liveBrowser || {
        profiles: extReg.listProfiles(),
        defaultProfileId: extReg.getDefaultProfileId(),
        slots: slotMgr.listSlots(),
      },
      computer: {
        mode: prefs.cuaRuntime?.mode || 'bounded',
        pinnedDriverVersion: PINNED_CUA_DRIVER_VERSION,
        paths: resolveStudioCuaPaths({ stateDir, homeDir, platform: opts.platform, fsImpl: opts.fsImpl }),
      },
    };
  }

  if (sub === 'stop') {
    const taskId = flagValue(rest, '--task', true) || null;
    const reason = flagValue(rest, '--reason', true) || 'cli_stop';
    const client = createAutomationIpcClient({
      clientRole: 'cli',
      reconnect: false,
      stateDir,
      homeDir,
      platform: opts.platform,
    });
    try {
      await client.waitReady(1200);
      const sent = client.send({
        type: 'revoke',
        ...(taskId ? { taskId } : {}),
        reason,
      });
      return { ok: Boolean(sent), command: 'automation stop', scope: taskId ? 'task' : 'all', taskId, reason };
    } catch (err) {
      return {
        ok: false,
        command: 'automation stop',
        error: 'broker_unavailable',
        message: String(err?.message || err),
      };
    } finally {
      client.close();
    }
  }

  throw new Error(`Unknown automation subcommand: ${sub}\nUse: status | stop`);
}
