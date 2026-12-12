import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseProtoFieldsLast as parseProtoFields } from './lib/core.gen.mjs';
import { loadReviewGateConfig, resolveEffectiveGateMode } from './lib/git-landing.mjs';
import { isSelfOrHigherModel, loadPrefs, resolvePaths, resolveQuotaSnapshot, withReadOnlySqliteImmutable } from './lib/quota-probe.mjs';
import { persistConvState } from './lib/proposal-builder.mjs';

export { isSelfOrHigherModel, resolveEffectiveGateMode };
export { detectLandingAction, isComplexPlanText } from './lib/git-landing.mjs';
export { GATE_DEFAULT_PREFS, normalizeReviewerModel, resolveReviewerSpec } from './lib/quota-probe.mjs';
export { computeAttributionHash } from './lib/proposal-builder.mjs';

const SAFE_CID_RE = /^[A-Za-z0-9_-]{4,128}$/;
const VALID_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'PreInvocation', 'Stop']);
const DEFAULT_FLEET_PLUGIN_JSON = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'maga-fleet', 'plugin.json');
const req = createRequire(import.meta.url);
const modCache = new Map();
const MODULES = {
  'review-gate': ['./roles/review-gate.mjs', () => import('./roles/review-gate.mjs')],
  'fleet-nudges': ['./roles/fleet-nudges.mjs', () => import('./roles/fleet-nudges.mjs')],
  'fleet-guards': ['./roles/fleet-guards.mjs', () => import('./roles/fleet-guards.mjs')],
  escalation: ['./roles/escalation.mjs', () => import('./roles/escalation.mjs')],
  'subagent-wait': ['./roles/subagent-wait.mjs', () => import('./roles/subagent-wait.mjs')],
  'swarm-model-guard': ['./roles/swarm-model-guard.mjs', () => import('./roles/swarm-model-guard.mjs')],
  'plan-license': ['./roles/plan-license.mjs', () => import('./roles/plan-license.mjs')],
  'conversation-state': ['./lib/conversation-state.mjs', () => import('./lib/conversation-state.mjs')],
  'gate-preflight': ['./lib/gate-preflight.mjs', () => import('./lib/gate-preflight.mjs')],
};

function loadModSync(key) {
  let mod = modCache.get(key);
  if (!mod) modCache.set(key, (mod = req(MODULES[key][0])));
  return mod;
}
async function loadModAsync(key) {
  let mod = modCache.get(key);
  if (!mod) modCache.set(key, (mod = await MODULES[key][1]()));
  return mod;
}
function getSafeCid(raw) {
  const cid = typeof raw === 'string' ? raw.trim() : '';
  return SAFE_CID_RE.test(cid) ? path.basename(cid) : '';
}
export function isFleetPluginActive(opts = {}) {
  if (opts?.fleetEnabled === false) return false;
  if (opts?.fleetEnabled === true) return true;
  if (typeof opts?.pluginsDir === 'string') {
    const dir = opts.pluginsDir.trim();
    return Boolean(dir && fs.existsSync(path.join(dir, 'maga-fleet', 'plugin.json')));
  }
  return fs.existsSync(DEFAULT_FLEET_PLUGIN_JSON);
}
export function clearGateState(params = {}, opts = {}) {
  return loadModSync('gate-preflight').clearGateState(params, opts);
}
export function evaluateSwarmModelDecl(args, opts) {
  return loadModSync('swarm-model-guard').evaluateSwarmModelDecl(args, opts);
}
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
        const pVal = meta.get(5), rVal = meta.get(6);
        const parentId = pVal instanceof Uint8Array ? Buffer.from(pVal).toString('utf8').trim() : '';
        const rootId = rVal instanceof Uint8Array ? Buffer.from(rVal).toString('utf8').trim() : '';
        return Boolean(parentId || (rootId && rootId !== safeCid));
      })
    );
  } catch {
    return false;
  }
}
export function evaluatePreflight(params = {}, opts = {}) {
  return loadModSync('gate-preflight').evaluatePreflight(params, opts, isChildConversation);
}
function decisionRank(result) {
  if (!result) return 0;
  if (['block', 'deny'].includes(result.decision)) return 4;
  if (['ask', 'force_ask'].includes(result.decision)) return 3;
  if (result.overwrite || result.injectSteps || result.systemMessage !== undefined || result.metadata ||
      ['overwrite', 'inject', 'continue'].includes(result.decision)) return 2;
  return 1;
}
function selectParentRoles(event, lowerTool, opusReviewEnabled, fleetActive) {
  if (event === 'PreInvocation') return fleetActive ? ['escalation', 'fleet-nudges'] : ['escalation'];
  if (event === 'Stop') return opusReviewEnabled ? ['review-gate'] : ['escalation'];
  if (event === 'PreToolUse') {
    if (lowerTool === 'exit_plan_mode') return ['plan-license'];
    const roles = [];
    if (fleetActive || lowerTool === 'run_command') roles.push('fleet-guards');
    if (opusReviewEnabled) roles.push('review-gate');
    return roles;
  }
  if (event === 'PostToolUse') {
    if (lowerTool === 'run_command') return ['escalation'];
    if (lowerTool === 'swarm') return ['review-gate', 'swarm-model-guard'];
    return ['review-gate'];
  }
  return [];
}
function prepareDispatch(payload, opts) {
  const event = String(payload?.hookEventName || '');
  const fallback = event === 'PreToolUse' ? { decision: 'allow' } : {};
  if (!payload || typeof payload !== 'object' || !VALID_EVENTS.has(event)) return { done: true, result: fallback };

  const paths = resolvePaths(opts);
  const basePrefs = loadPrefs(paths.prefsFile);
  const fleetPrefEnabled = opts?.fleetEnabled === true ? true : basePrefs.fleetDelegationEnabled !== false;
  const fleetActive = isFleetPluginActive(opts) && fleetPrefEnabled;
  const toolName = String(payload.toolCall?.name || '').trim();
  const lowerTool = toolName.toLowerCase();
  const args = payload.toolCall?.args && typeof payload.toolCall.args === 'object' ? payload.toolCall.args : {};
  const ctx = { payload, toolName, args, opts, fleetActive, fleetPrefEnabled };
  if (event === 'PreToolUse' && lowerTool === 'swarm') return { event, fallback, ctx, roles: ['swarm-model-guard'] };
  const cid = getSafeCid(payload.conversationId);
  if (!cid) return { done: true, result: fallback };
  if (isChildConversation(cid, payload, { conversationsDir: paths.conversationsDir })) {
    if (!ctx.fleetActive || (event !== 'PreToolUse' && event !== 'PreInvocation')) return { done: true, result: fallback };
    Object.assign(ctx, { cid, pluginDataDir: paths.pluginDataDir, now: Number(opts.now) > 0 ? Number(opts.now) : Date.now(), repoPolicy: event === 'PreToolUse' ? loadReviewGateConfig(payload.cwd || '') : null });
    return { event, fallback, ctx, roles: ['subagent-wait'], swallowErrors: true };
  }
  if (event === 'PreToolUse' && lowerTool === 'manage_task') return { done: true, result: fallback };
  const effectiveGate = resolveEffectiveGateMode(basePrefs, payload.cwd || '', paths.stateDir);
  const opusReviewEnabled = basePrefs.opusGateMode !== 'off' && effectiveGate.mode !== 'off' && !isSelfOrHigherModel(basePrefs.opusGateModel, payload.modelName);
  if (!opusReviewEnabled && !ctx.fleetActive) {
    const roles = event === 'PreToolUse' && lowerTool === 'run_command' ? ['fleet-guards'] : event === 'PostToolUse' && lowerTool === 'swarm' ? ['swarm-model-guard'] : [];
    return roles.length ? { event, fallback, ctx, roles } : { done: true, result: fallback };
  }
  const roles = selectParentRoles(event, lowerTool, opusReviewEnabled, ctx.fleetActive);
  if (!roles.length) return { done: true, result: fallback };
  return { event, fallback, ctx, roles, loadState: { paths, cid, basePrefs, effectiveGate, opusReviewEnabled } };
}
function attachConvContext(plan, convState) {
  const { paths, cid, basePrefs, effectiveGate, opusReviewEnabled } = plan.loadState;
  if (convState?.conv && typeof convState.conv === 'object') Object.defineProperty(convState.conv, '__cid', { value: cid, configurable: true });
  Object.assign(plan.ctx, paths, convState, {
    cid, basePrefs, opusReviewEnabled, active: true,
    prefs: effectiveGate.mode === basePrefs.opusGateMode ? basePrefs : { ...basePrefs, opusGateMode: effectiveGate.mode },
    repoPolicy: loadReviewGateConfig(plan.ctx.payload.cwd || ''),
    now: Number(plan.ctx.opts.now) > 0 ? Number(plan.ctx.opts.now) : Date.now(),
    quota: resolveQuotaSnapshot(paths.quotaFile),
  });
  if (plan.event === 'PreToolUse' && !opusReviewEnabled && plan.ctx.hadLog) plan.ctx.persistAfterInvocation = true;
}
/** Evaluate a lifecycle hook synchronously, lazily loading only the active event's role(s). */
export function evaluateHookEvent(payload = {}, opts = {}) {
  const plan = prepareDispatch(payload, opts);
  if (plan.done) return plan.result;
  if (plan.loadState) attachConvContext(plan, loadModSync('conversation-state').loadConvState(plan.loadState.paths.pluginDataDir, plan.loadState.cid));
  let winner = null;
  try {
    for (const name of plan.roles) {
      const res = loadModSync(name).evaluate(plan.event, plan.ctx);
      if (decisionRank(res) > decisionRank(winner)) winner = res;
    }
  } catch (err) {
    if (plan.swallowErrors) return plan.fallback;
    throw err;
  }
  if (plan.ctx.persistAfterInvocation) persistConvState(plan.ctx.convFile, plan.ctx.conv, plan.ctx.touchLogFile, plan.ctx.pluginDataDir);
  return winner || plan.fallback;
}
/** Evaluate a lifecycle hook asynchronously with dynamic `import()` of only the active role(s). */
export async function evaluateHookEventAsync(payload = {}, opts = {}) {
  const plan = prepareDispatch(payload, opts);
  if (plan.done) return plan.result;
  if (plan.loadState) attachConvContext(plan, (await loadModAsync('conversation-state')).loadConvState(plan.loadState.paths.pluginDataDir, plan.loadState.cid));
  let winner = null;
  try {
    for (const name of plan.roles) {
      const res = (await loadModAsync(name)).evaluate(plan.event, plan.ctx);
      if (decisionRank(res) > decisionRank(winner)) winner = res;
    }
  } catch (err) {
    if (plan.swallowErrors) return plan.fallback;
    throw err;
  }
  if (plan.ctx.persistAfterInvocation) persistConvState(plan.ctx.convFile, plan.ctx.conv, plan.ctx.touchLogFile, plan.ctx.pluginDataDir);
  return winner || plan.fallback;
}
function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = String(argv[i] || '');
    if (!tok.startsWith('--') || tok === '--preflight' || tok === '--clear') continue;
    const eq = tok.indexOf('=');
    const key = (eq !== -1 ? tok.slice(2, eq) : tok.slice(2)).trim();
    const val = eq !== -1 ? tok.slice(eq + 1) : (i + 1 < argv.length && !String(argv[i + 1] || '').startsWith('--') ? argv[++i] : '');
    if (key) out[key] = val;
  }
  return out;
}
function isDirectCli() {
  if (!process.argv[1]) return false;
  const realpathNative = fs.realpathSync.native || fs.realpathSync;
  const canon = (p) => { try { return (process.platform === 'win32' ? String(realpathNative(p)).toLowerCase() : String(realpathNative(p))); } catch { return (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p)); } };
  try { return canon(fileURLToPath(import.meta.url)) === canon(path.resolve(process.argv[1])); } catch { return false; }
}
if (isDirectCli()) {
  (async () => {
    const isClear = process.argv.includes('--clear');
    const isPreflight = process.argv.includes('--preflight');
    let rawStdin = '', result = {};
    try {
      if (isClear) {
        const a = parseCliArgs(process.argv.slice(2));
        result = (await loadModAsync('gate-preflight')).clearGateState({ cid: a.cid, dir: a.dir });
      } else if (isPreflight) {
        const a = parseCliArgs(process.argv.slice(2));
        result = (await loadModAsync('gate-preflight')).evaluatePreflight({ kind: a.kind, reason: a.reason, cid: a.cid, files: a.files, model: a.model, cwd: a.cwd || process.cwd() }, {}, isChildConversation);
      } else {
        rawStdin = fs.readFileSync(0, 'utf8').trim();
        result = await evaluateHookEventAsync(rawStdin ? JSON.parse(rawStdin) : {});
      }
    } catch {
      result = isClear ? { ok: false, error: 'error' } : isPreflight ? { action: 'skip', reason: 'error' } : /PreToolUse/.test(rawStdin) ? { decision: 'allow' } : {};
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
  })();
}
