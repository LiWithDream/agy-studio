import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseProtoFieldsLast as parseProtoFields } from './lib/core.gen.mjs';
import { loadReviewGateConfig, resolveEffectiveGateMode } from './lib/git-landing.mjs';
import { isSelfOrHigherModel, loadPrefs, resolvePaths, resolveQuotaSnapshot, withReadOnlySqliteImmutable } from './lib/quota-probe.mjs';
import { persistConvState } from './lib/proposal-builder.mjs';
import { getSafeCid, loadConvState } from './lib/conversation-state.mjs';
import { clearGateState, evaluatePreflight as runPreflight } from './lib/gate-preflight.mjs';
import { evaluate as reviewGate } from './roles/review-gate.mjs';
import { evaluate as fleetNudges, isFleetPluginActive } from './roles/fleet-nudges.mjs';
import { evaluate as fleetGuards } from './roles/fleet-guards.mjs';
import { evaluate as escalation } from './roles/escalation.mjs';
import { evaluate as subagentWait } from './roles/subagent-wait.mjs';
import { evaluate as swarmModelGuard } from './roles/swarm-model-guard.mjs';
import { evaluate as planLicense } from './roles/plan-license.mjs';

export { clearGateState, isFleetPluginActive, isSelfOrHigherModel, resolveEffectiveGateMode };
export { detectLandingAction, isComplexPlanText } from './lib/git-landing.mjs';
export { GATE_DEFAULT_PREFS, normalizeReviewerModel, resolveReviewerSpec } from './lib/quota-probe.mjs';
export { computeAttributionHash } from './lib/proposal-builder.mjs';
export { evaluateSwarmModelDecl } from './roles/swarm-model-guard.mjs';

export function isChildConversation(cid, payload = null, opts = {}) {
  const safeCid = getSafeCid(cid);
  if (!safeCid) return false;
  if (payload && typeof payload === 'object') {
    if (payload.isSubagent === true) return true;
    const rawParent = String(payload.parentConversationId || payload.parent_conversation_id || '').trim();
    if (rawParent && rawParent !== safeCid) return true;
  }
  const { conversationsDir } = resolvePaths(opts);
  const dbPath = path.join(conversationsDir, `${safeCid}.db`);
  if (!fs.existsSync(dbPath)) return false;
  try {
    return Boolean(
      withReadOnlySqliteImmutable(dbPath, (db) => {
        const row = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get();
        if (!row?.data) return false;
        const meta = parseProtoFields(row.data);
        const parentVal = meta.get(5);
        const rootVal = meta.get(6);
        const parentId = parentVal instanceof Uint8Array ? Buffer.from(parentVal).toString('utf8').trim() : '';
        const rootId = rootVal instanceof Uint8Array ? Buffer.from(rootVal).toString('utf8').trim() : '';
        return Boolean(parentId || (rootId && rootId !== safeCid));
      })
    );
  } catch {
    return false;
  }
}

export function evaluatePreflight(params = {}, opts = {}) {
  return runPreflight(params, opts, isChildConversation);
}

const parentRoles = [escalation, fleetNudges, fleetGuards, reviewGate, planLicense, swarmModelGuard];

function decisionRank(result) {
  if (!result) return 0;
  if (['block', 'deny'].includes(result.decision)) return 4;
  if (['ask', 'force_ask'].includes(result.decision)) return 3;
  if (result.overwrite || result.injectSteps || result.systemMessage !== undefined || result.metadata ||
      ['overwrite', 'inject', 'continue'].includes(result.decision)) return 2;
  return 1;
}

function evaluateRoles(roles, event, ctx) {
  let winner = null;
  for (const role of roles) {
    const result = role(event, ctx);
    if (decisionRank(result) > decisionRank(winner)) winner = result;
  }
  return winner;
}

/** Evaluate a lifecycle hook synchronously, sharing one conversation state across roles. */
export function evaluateHookEvent(payload = {}, opts = {}) {
  const event = String(payload?.hookEventName || '');
  const fallback = event === 'PreToolUse' ? { decision: 'allow' } : {};
  if (!payload || typeof payload !== 'object') return fallback;

  const toolName = String(payload.toolCall?.name || '').trim();
  const args = payload.toolCall?.args && typeof payload.toolCall.args === 'object' ? payload.toolCall.args : {};
  const ctx = { payload, toolName, args, opts, fleetActive: isFleetPluginActive(opts) };
  if (event === 'PreToolUse' && toolName.toLowerCase() === 'swarm') {
    return swarmModelGuard(event, ctx) || fallback;
  }

  const paths = resolvePaths(opts);
  const cid = getSafeCid(payload.conversationId);
  if (!cid) return fallback;

  if (isChildConversation(cid, payload, { conversationsDir: paths.conversationsDir })) {
    if (!ctx.fleetActive || (event !== 'PreToolUse' && event !== 'PreInvocation')) return fallback;
    try {
      ctx.cid = cid;
      ctx.pluginDataDir = paths.pluginDataDir;
      ctx.now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
      ctx.repoPolicy = event === 'PreToolUse' ? loadReviewGateConfig(payload.cwd || '') : null;
      return subagentWait(event, ctx) || fallback;
    } catch {
      return fallback;
    }
  }
  if (event === 'PreToolUse' && toolName.toLowerCase() === 'manage_task') return fallback;

  const basePrefs = loadPrefs(paths.prefsFile);
  const effectiveGate = resolveEffectiveGateMode(basePrefs, payload.cwd || '', paths.stateDir);
  const opusReviewEnabled = basePrefs.opusGateMode !== 'off' && effectiveGate.mode !== 'off' &&
    !isSelfOrHigherModel(basePrefs.opusGateModel, payload.modelName);
  if (!opusReviewEnabled && !ctx.fleetActive) return evaluateRoles([fleetGuards, swarmModelGuard], event, ctx) || fallback;

  Object.assign(ctx, paths, loadConvState(paths.pluginDataDir, cid), {
    cid,
    basePrefs,
    prefs: effectiveGate.mode === basePrefs.opusGateMode ? basePrefs : { ...basePrefs, opusGateMode: effectiveGate.mode },
    opusReviewEnabled,
    active: true,
    repoPolicy: loadReviewGateConfig(payload.cwd || ''),
    now: Number(opts.now) > 0 ? Number(opts.now) : Date.now(),
    quota: resolveQuotaSnapshot(paths.quotaFile),
  });
  const result = evaluateRoles(parentRoles, event, ctx);
  if (ctx.persistAfterInvocation) persistConvState(ctx.convFile, ctx.conv, ctx.touchLogFile, ctx.pluginDataDir);
  return result || fallback;
}

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = String(argv[i] || '');
    if (!tok.startsWith('--') || tok === '--preflight' || tok === '--clear') continue;
    const eq = tok.indexOf('=');
    let key = '';
    let val = '';
    if (eq !== -1) {
      key = tok.slice(2, eq).trim();
      val = tok.slice(eq + 1);
    } else {
      key = tok.slice(2).trim();
      if (i + 1 < argv.length && !String(argv[i + 1] || '').startsWith('--')) {
        val = argv[++i];
      }
    }
    if (key) out[key] = val;
  }
  return out;
}

function isDirectCli() {
  if (!process.argv[1]) return false;
  const realpathNative = fs.realpathSync.native || fs.realpathSync;
  const norm = (p) => (process.platform === 'win32' ? String(p).toLowerCase() : String(p));
  const canon = (p) => {
    try {
      return norm(realpathNative(p));
    } catch {
      return norm(path.resolve(p));
    }
  };
  try {
    return canon(fileURLToPath(import.meta.url)) === canon(path.resolve(process.argv[1]));
  } catch {
    return false;
  }
}

if (isDirectCli()) {
  const isClear = process.argv.includes('--clear');
  const isPreflight = process.argv.includes('--preflight');
  let rawStdin = '';
  let result = {};
  try {
    if (isClear) {
      const args = parseCliArgs(process.argv.slice(2));
      result = clearGateState({ cid: args.cid, dir: args.dir });
    } else if (isPreflight) {
      const args = parseCliArgs(process.argv.slice(2));
      result = evaluatePreflight({
        kind: args.kind,
        reason: args.reason,
        cid: args.cid,
        files: args.files,
        model: args.model,
        cwd: args.cwd || process.cwd(),
      });
    } else {
      rawStdin = fs.readFileSync(0, 'utf8').trim();
      const payload = rawStdin ? JSON.parse(rawStdin) : {};
      result = evaluateHookEvent(payload);
    }
  } catch {
    result = isClear
      ? { ok: false, error: 'error' }
      : isPreflight
        ? { action: 'skip', reason: 'error' }
        : /PreToolUse/.test(rawStdin)
          ? { decision: 'allow' }
          : {};
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
