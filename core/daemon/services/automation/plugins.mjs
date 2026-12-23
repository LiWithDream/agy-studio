/**
 * Managed Opt-In Automation Plugins (`maga-browser` & `maga-computer-use`).
 * Follows `core/daemon/services/codex-service.mjs` + `core/daemon/services/plugin-sync.mjs`:
 * explicit file inventories, absolute pinned Node verification, and opt-in reconciliation
 * controlled by `studio-prefs.json` (`browserPluginEnabled`, `computerUsePluginEnabled`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { readJsonSafe } from '../../../shared/fs-atomic.mjs';
import {
  buildPinnedMcpConfigJson,
  getPluginTargetDir,
  isPluginInstalled,
  syncManagedPlugin,
} from '../plugin-sync.mjs';

export const BROWSER_PLUGIN_NAME = 'maga-browser';
export const COMPUTER_USE_PLUGIN_NAME = 'maga-computer-use';

export const BROWSER_PLUGIN_FILES = Object.freeze([
  'plugin.json',
  'mcp_config.json',
  'rules/AGENTS.md',
  'skills/browser-automation/SKILL.md',
  'mcp/server.mjs',
  'mcp/tools.mjs',
  'mcp/lib/core.gen.mjs',
]);

export const COMPUTER_USE_PLUGIN_FILES = Object.freeze([
  'plugin.json',
  'mcp_config.json',
  'rules/AGENTS.md',
  'agents/gui-operator.md',
  'mcp/server.mjs',
  'mcp/tools.mjs',
  'mcp/lib/core.gen.mjs',
]);

const BROWSER_EXEC_FILES = new Set(['mcp/server.mjs']);
const COMPUTER_EXEC_FILES = new Set(['mcp/server.mjs']);

export function isBrowserPluginInstalled(opts = {}) {
  return isPluginInstalled(BROWSER_PLUGIN_NAME, BROWSER_PLUGIN_FILES, opts);
}

export function isComputerUsePluginInstalled(opts = {}) {
  return isPluginInstalled(COMPUTER_USE_PLUGIN_NAME, COMPUTER_USE_PLUGIN_FILES, opts);
}

export function verifyPluginMcpNodePin(pluginName, opts = {}) {
  const fsMod = opts.fsImpl || fs;
  const targetDir = getPluginTargetDir(pluginName, opts);
  const mcpPath = path.join(targetDir, 'mcp_config.json');
  const parsed = readJsonSafe(mcpPath, null, fsMod);
  const srv = parsed?.mcpServers?.[pluginName];
  if (!srv || typeof srv !== 'object') {
    return { ok: false, pinned: false, nodeBin: '', error: 'missing_mcp_server_entry', mcpPath };
  }
  const nodeBin = typeof srv.command === 'string' ? srv.command.trim() : '';
  const args = Array.isArray(srv.args) ? srv.args.map(String) : [];
  const isWinAbs = /^[A-Za-z]:[\\/]/.test(nodeBin);
  const pinned = Boolean(nodeBin && nodeBin !== 'node' && (path.isAbsolute(nodeBin) || isWinAbs));
  const hasUnexpandedRoot = args.some((a) => a.includes('${PLUGIN_ROOT}'));
  const entryArg = args[0] || '';
  const entryExists = Boolean(entryArg && fsMod.existsSync(entryArg));
  const ok = pinned && !hasUnexpandedRoot && entryExists;
  return {
    ok,
    pinned,
    nodeBin,
    args,
    entryExists,
    hasUnexpandedRoot,
    mcpPath,
    ...(ok ? {} : {
      error: !pinned
        ? 'node_not_pinned'
        : hasUnexpandedRoot
          ? 'unexpanded_plugin_root'
          : 'missing_mcp_entry',
    }),
  };
}

function syncAutomationPlugin({ pluginName, pluginFiles, executableFiles, remove = false }, opts = {}) {
  const res = syncManagedPlugin(
    {
      pluginName,
      pluginFiles,
      requiredFiles: pluginFiles,
      executableFiles,
      remove,
    },
    opts,
  );
  if (remove || !res.ok) return res;
  const mcpPin = verifyPluginMcpNodePin(pluginName, opts);
  return {
    ...res,
    pinned: Boolean(res.pinned && mcpPin.pinned),
    mcpPin,
  };
}

export function syncBrowserPlugin({ remove = false } = {}, opts = {}) {
  return syncAutomationPlugin(
    {
      pluginName: BROWSER_PLUGIN_NAME,
      pluginFiles: BROWSER_PLUGIN_FILES,
      executableFiles: BROWSER_EXEC_FILES,
      remove,
    },
    opts,
  );
}

export function syncComputerUsePlugin({ remove = false } = {}, opts = {}) {
  return syncAutomationPlugin(
    {
      pluginName: COMPUTER_USE_PLUGIN_NAME,
      pluginFiles: COMPUTER_USE_PLUGIN_FILES,
      executableFiles: COMPUTER_EXEC_FILES,
      remove,
    },
    opts,
  );
}

function reconcileSingleOptIn({ enabled, pluginName, isInstalledFn, syncFn }, opts = {}) {
  if (enabled === true) return syncFn({ remove: false }, opts);
  const targetDir = getPluginTargetDir(pluginName, opts);
  if (isInstalledFn(opts) || fs.existsSync(targetDir)) {
    const removed = syncFn({ remove: true }, opts);
    return { ...removed, pruned: Boolean(removed?.ok), reason: 'opt_in_disabled' };
  }
  return { ok: true, skipped: true, reason: 'opt_in_disabled', installed: false };
}

export function reconcileAutomationPlugins(studioPrefs = {}, opts = {}) {
  const browserSyncFn = typeof opts.syncBrowserFn === 'function' ? opts.syncBrowserFn : syncBrowserPlugin;
  const computerSyncFn = typeof opts.syncComputerUseFn === 'function' ? opts.syncComputerUseFn : syncComputerUsePlugin;

  const browserPlugin = reconcileSingleOptIn(
    {
      enabled: studioPrefs?.browserPluginEnabled === true,
      pluginName: BROWSER_PLUGIN_NAME,
      isInstalledFn: isBrowserPluginInstalled,
      syncFn: browserSyncFn,
    },
    opts,
  );

  const computerUsePlugin = reconcileSingleOptIn(
    {
      enabled: studioPrefs?.computerUsePluginEnabled === true,
      pluginName: COMPUTER_USE_PLUGIN_NAME,
      isInstalledFn: isComputerUsePluginInstalled,
      syncFn: computerSyncFn,
    },
    opts,
  );

  return {
    ok: Boolean(browserPlugin?.ok && computerUsePlugin?.ok),
    browserPlugin,
    computerUsePlugin,
  };
}

export { buildPinnedMcpConfigJson };
