/** Reconcile the managed Fast I/O plugin with studio-prefs.json. */
import fs from 'node:fs';
import path from 'node:path';
import { STATE_DIR } from '../env.mjs';
import { isPluginInstalled, syncManagedPlugin } from './plugin-sync.mjs';

export const FAST_IO_PLUGIN_NAME = 'maga-fast-io';
export const FAST_IO_ACTIONS = new Set(['studio.fastIo.sync']);

const PLUGIN_FILES = ['plugin.json', 'rules/AGENTS.md', 'skills/execution-evidence/SKILL.md'];
const REQUIRED_PLUGIN_FILES = ['plugin.json', 'rules/AGENTS.md', 'skills/execution-evidence/SKILL.md'];
export const FAST_IO_PLUGIN_FILES = Object.freeze([...PLUGIN_FILES]);

export function isFastIoPluginInstalled(opts = {}) {
  return isPluginInstalled(FAST_IO_PLUGIN_NAME, REQUIRED_PLUGIN_FILES, opts);
}

export function syncFastIoPlugin({ remove = false } = {}, opts = {}) {
  return syncManagedPlugin(
    {
      pluginName: FAST_IO_PLUGIN_NAME,
      pluginFiles: PLUGIN_FILES,
      requiredFiles: REQUIRED_PLUGIN_FILES,
      remove,
    },
    opts
  );
}

export function inspectStudioPrefsFile(studioPrefsPath, { fsImpl = fs } = {}) {
  const prefsPath = studioPrefsPath || path.join(STATE_DIR, 'studio-prefs.json');
  try {
    if (typeof fsImpl.existsSync === 'function' && !fsImpl.existsSync(prefsPath)) {
      return { status: 'missing', prefs: null, path: prefsPath };
    }
    const text = String(fsImpl.readFileSync(prefsPath, 'utf8')).replace(/^\uFEFF/, '');
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { status: 'unreadable', prefs: null, path: prefsPath, error: 'invalid_json_object' };
    }
    return { status: 'ok', prefs: parsed, path: prefsPath };
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { status: 'missing', prefs: null, path: prefsPath };
    }
    return { status: 'unreadable', prefs: null, path: prefsPath, error: String(err?.message || err || 'read_failed') };
  }
}

export function resolveFastIoRulesEnabled({ studioPrefsPath, explicitMode, fsImpl = fs } = {}) {
  if (explicitMode === 'disable') return false;
  if (explicitMode === 'enable') return true;
  const inspected = inspectStudioPrefsFile(studioPrefsPath, { fsImpl });
  if (inspected.status === 'ok' && typeof inspected.prefs.fastIoRulesEnabled === 'boolean') {
    return inspected.prefs.fastIoRulesEnabled;
  }
  return true;
}

export function resolveInstallFastIoAction({
  skipRulesSync = false,
  enableRulesSync = false,
  stateDir = STATE_DIR,
  studioPrefsPath,
  fsImpl = fs,
} = {}) {
  const prefsPath = studioPrefsPath || path.join(stateDir, 'studio-prefs.json');
  if (!skipRulesSync && !enableRulesSync) {
    return {
      mode: 'auto',
      shouldPersist: false,
      persistValue: null,
      prefsStatus: inspectStudioPrefsFile(prefsPath, { fsImpl }).status,
    };
  }
  const inspected = inspectStudioPrefsFile(prefsPath, { fsImpl });
  const fastIoEnabled = !skipRulesSync;
  return {
    mode: skipRulesSync ? 'disable' : 'enable',
    shouldPersist: inspected.status === 'missing' || inspected.status === 'ok',
    persistValue: fastIoEnabled,
    prefsStatus: inspected.status,
  };
}

export function reconcileFastIoRules({
  mode = 'auto',
  enabled,
  pluginsDir,
  pluginSrcDir,
  studioPrefsPath,
} = {}) {
  const pluginOpts = {};
  if (pluginsDir) pluginOpts.pluginsDir = pluginsDir;
  if (pluginSrcDir) pluginOpts.pluginSrcDir = pluginSrcDir;

  const alreadyInstalled = isFastIoPluginInstalled(pluginOpts);
  const desired = mode === 'auto' && typeof enabled === 'boolean'
    ? enabled
    : resolveFastIoRulesEnabled({ studioPrefsPath, explicitMode: mode });
  const plugin = syncFastIoPlugin({ remove: !desired }, pluginOpts);
  return {
    ok: plugin.ok,
    mode,
    installed: Boolean(plugin.installed),
    ...(desired ? { keptExisting: alreadyInstalled } : { removed: alreadyInstalled, disabledByPref: mode === 'auto' }),
    plugin,
  };
}

export async function handleFastIoRpc(action, payload = {}, opts = {}) {
  switch (action) {
    case 'studio.fastIo.sync': {
      const shouldRemove = payload?.remove === true || payload?.enabled === false;
      return reconcileFastIoRules({ mode: shouldRemove ? 'disable' : 'enable', ...opts });
    }
    default:
      return { ok: false, error: `unsupported_fast_io_action:${action}` };
  }
}
