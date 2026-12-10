import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateFleetPreInvocationNudge } from '../lib/fleet-nudges.mjs';

const DEFAULT_FLEET_PLUGIN_JSON = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'maga-fleet',
  'plugin.json'
);

export function isFleetPluginActive(opts = {}) {
  if (opts?.fleetEnabled === false) return false;
  if (opts?.fleetEnabled === true) return true;
  if (typeof opts?.pluginsDir === 'string') {
    const dir = opts.pluginsDir.trim();
    return Boolean(dir && fs.existsSync(path.join(dir, 'maga-fleet', 'plugin.json')));
  }
  return fs.existsSync(DEFAULT_FLEET_PLUGIN_JSON);
}

export function evaluate(event, ctx) {
  if (event !== 'PreInvocation' || !ctx.fleetActive || ctx.escalationHint) return null;
  let stateChanged = false;
  const nudge = evaluateFleetPreInvocationNudge(ctx.conv, ctx.payload.transcriptPath, {
    cwd: ctx.payload?.cwd || '',
    onStateChange: () => {
      stateChanged = true;
    },
  });
  if (nudge || stateChanged) ctx.persistAfterInvocation = true;
  return nudge;
}
