/**
 * Managed `maga-fleet` Antigravity Plugin Service:
 * - Idempotently syncs/removes `maga-fleet` (rules + `maga-delegate` skill + `scout`/`runner`/`worker`/`verifier` agents).
 * - Zero hooks of its own: all escalation signals live in single-arbiter `maga-opus-gate`.
 */
import { isPluginInstalled, syncManagedPlugin } from './plugin-sync.mjs';
import { resolveCanonicalRpcAction } from '../shared/rpc-contract.mjs';

export const FLEET_PLUGIN_NAME = 'maga-fleet';

export const FLEET_PLUGIN_FILES = Object.freeze([
  'plugin.json',
  'rules/AGENTS.md',
  'skills/maga-delegate/SKILL.md',
  'agents/scout.md',
  'agents/runner.md',
  'agents/worker.md',
  'agents/verifier.md',
]);

const REQUIRED_PLUGIN_FILES = Object.freeze([
  'plugin.json',
  'rules/AGENTS.md',
  'skills/maga-delegate/SKILL.md',
  'agents/scout.md',
  'agents/runner.md',
  'agents/worker.md',
  'agents/verifier.md',
]);

export const FLEET_ACTIONS = new Set(['syncFleetPlugin']);

export function isFleetPluginInstalled(opts = {}) {
  return isPluginInstalled(FLEET_PLUGIN_NAME, REQUIRED_PLUGIN_FILES, opts);
}

export function syncFleetPlugin({ remove = false } = {}, opts = {}) {
  return syncManagedPlugin(
    {
      pluginName: FLEET_PLUGIN_NAME,
      pluginFiles: FLEET_PLUGIN_FILES,
      requiredFiles: REQUIRED_PLUGIN_FILES,
      remove,
    },
    opts
  );
}

export async function handleFleetRpc(action, payload = {}, opts = {}) {
  switch (resolveCanonicalRpcAction(action)) {
    case 'fleet.plugin.sync':
      return syncFleetPlugin(payload, opts);
    default:
      return { ok: false, error: `unsupported_fleet_action:${action}` };
  }
}
