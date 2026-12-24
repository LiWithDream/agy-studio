import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { maybeSpawnHookDaemon, parseProtoFieldsLast as parseProtoFields, serveHookDaemon, touchPluginPulse } from './lib/core.gen.mjs';
import { getSafeCid, loadReviewGateConfig, resolveEffectiveGateMode } from './lib/git-landing.mjs';
import { isSelfOrHigherModel, loadPrefs, resolvePaths, resolveQuotaSnapshot, withReadOnlySqliteImmutable } from './lib/quota-probe.mjs';
import { FILE_EDIT_TOOLS_SET, forwardDelegatedEdit, loadConvState } from './lib/conversation-state.mjs';

export { isSelfOrHigherModel, resolveEffectiveGateMode };
export { detectLandingAction, isComplexPlanText, isVersionOnlyPackageJsonDiff } from './lib/git-landing.mjs';
export { GATE_DEFAULT_PREFS, isUiOnlyRelPaths, normalizeReviewerModel, resolveCheckpointReviewer, resolveReviewerSpec } from './lib/quota-probe.mjs';
const VALID_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'Stop']);
const PRE_TOOL_CANDIDATES = new Set(['swarm', 'exit_plan_mode', 'invoke_subagent', 'send_message', 'run_command', ...FILE_EDIT_TOOLS_SET]);
const HOOKS_JSON_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks.json');
const DEFAULT_FLEET_PLUGIN_JSON = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'maga-fleet', 'plugin.json');
const req = createRequire(import.meta.url);
const modCache = new Map();
const MODULES = {
  'review-gate': ['./roles/review-gate.mjs', () => import('./roles/review-gate.mjs')],
  'fleet-guards': ['./roles/fleet-guards.mjs', () => import('./roles/fleet-guards.mjs')],
  'subagent-wait': ['./roles/subagent-wait.mjs', () => import('./roles/subagent-wait.mjs')],
  'swarm-model-guard': ['./roles/swarm-model-guard.mjs', () => import('./roles/swarm-model-guard.mjs')],
  'plan-license': ['./roles/plan-license.mjs', () => import('./roles/plan-license.mjs')],
  'gate-preflight': ['./lib/gate-preflight.mjs', () => import('./lib/gate-preflight.mjs')],
  'proposal-builder': ['./lib/proposal-builder.mjs', () => import('./lib/proposal-builder.mjs')],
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
export function isFleetPluginActive(opts = {}) {
  if (opts?.fleetEnabled === false) return false;
  if (opts?.fleetEnabled === true) return true;
  if (typeof opts?.pluginsDir === 'string') {
    const dir = opts.pluginsDir.trim();
    return Boolean(dir && fs.existsSync(path.join(dir, 'maga-fleet', 'plugin.json')));
  }
  return fs.existsSync(DEFAULT_FLEET_PLUGIN_JSON);
}
export const computeAttributionHash = (attr) => loadModSync('proposal-builder').computeAttributionHash(attr);
export const evaluateCodexCompletion = (params) => loadModSync('proposal-builder').evaluateCodexCompletion(params);
export const clearGateState = (params = {}, opts = {}) => loadModSync('gate-preflight').clearGateState(params, opts);
export const evaluateSwarmModelDecl = (args) => loadModSync('swarm-model-guard').evaluateSwarmModelDecl(args);
export function resolveChildContext(cid, payload = null, opts = {}) {
  const safeCid = getSafeCid(cid);
  if (!safeCid) return { isChild: false, parentId: '', typeName: '' };
  let isChild = false, parentId = '', typeName = '';
  if (payload && typeof payload === 'object') {
    if (payload.isSubagent === true) isChild = true;
    const rawParent = String(payload.parentConversationId || payload.parent_conversation_id || '').trim();
    if (rawParent && rawParent !== safeCid) { parentId = rawParent; isChild = true; }
    typeName = String(payload.typeName || payload.agentName || payload.subagentSpec?.typeName || '').trim();
  }
  if (isChild && (!opts.includeMeta || (parentId && typeName))) return { isChild, parentId, typeName };
  const dbPath = path.join(resolvePaths(opts).conversationsDir, `${safeCid}.db`);
  if (!fs.existsSync(dbPath)) return { isChild, parentId, typeName };
  try {
    withReadOnlySqliteImmutable(dbPath, (db) => {
      const row = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get();
      if (!row?.data) return;
      const meta = parseProtoFields(row.data);
      const pVal = meta.get(5), rVal = meta.get(6), subVal = meta.get(8);
      const dbParent = pVal instanceof Uint8Array ? Buffer.from(pVal).toString('utf8').trim() : '';
      const dbRoot = rVal instanceof Uint8Array ? Buffer.from(rVal).toString('utf8').trim() : '';
      if (dbParent && dbParent !== safeCid && !parentId) parentId = dbParent;
      if ((dbParent && dbParent !== safeCid) || (dbRoot && dbRoot !== safeCid)) isChild = true;
      if (!typeName && subVal instanceof Uint8Array) {
        const tVal = parseProtoFields(subVal).get(1);
        if (tVal instanceof Uint8Array) typeName = Buffer.from(tVal).toString('utf8').trim();
      }
    });
  } catch {}
  return { isChild, parentId, typeName };
}
export function isChildConversation(cid, payload = null, opts = {}) {
  return resolveChildContext(cid, payload, opts).isChild;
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
function selectParentRoles(event, tool, opusReviewEnabled, fleetActive) {
  if (event === 'Stop') return opusReviewEnabled ? ['review-gate'] : [];
  if (event === 'PostToolUse') {
    if (tool === 'run_command' || (!opusReviewEnabled && !fleetActive)) return [];
    return ['review-gate'];
  }
  if (tool === 'exit_plan_mode') return ['plan-license'];
  if (tool === 'invoke_subagent' && fleetActive) return ['fleet-guards'];
  if (tool === 'run_command') return opusReviewEnabled ? ['fleet-guards', 'review-gate'] : ['fleet-guards'];
  return opusReviewEnabled && FILE_EDIT_TOOLS_SET.has(tool) ? ['review-gate'] : [];
}
function prepareDispatch(payload, opts) {
  const event = String(payload?.hookEventName || '');
  const fallback = event === 'PreToolUse' ? { decision: 'allow' } : {};
  if (!payload || typeof payload !== 'object' || !VALID_EVENTS.has(event)) return { done: true, result: fallback };

  const toolName = String(payload.toolCall?.name || '').trim(), lowerTool = toolName.toLowerCase();
  if (event === 'PreToolUse' && !PRE_TOOL_CANDIDATES.has(lowerTool) && !isFleetPluginActive(opts)) return { done: true, result: fallback };
  if (event === 'PostToolUse' && lowerTool === 'run_command') return { done: true, result: fallback };

  const cid = getSafeCid(payload.conversationId);
  if (!cid && !(event === 'PreToolUse' && lowerTool === 'swarm')) return { done: true, result: fallback };

  const args = payload.toolCall?.args && typeof payload.toolCall.args === 'object' ? payload.toolCall.args : {};
  const paths = resolvePaths(opts), basePrefs = loadPrefs(paths.prefsFile);
  const fleetPrefEnabled = opts.fleetEnabled === true || basePrefs.fleetDelegationEnabled !== false;
  const fleetActive = isFleetPluginActive(opts) && fleetPrefEnabled;
  const ctx = { payload, toolName, args, opts, fleetActive };
  if (event === 'PreToolUse' && lowerTool === 'swarm') {
    if (isChildConversation(cid, payload, paths)) return { done: true, result: fallback };
    return { event, fallback, ctx, roles: ['swarm-model-guard'] };
  }
  const childCtx = resolveChildContext(cid, payload, { conversationsDir: paths.conversationsDir, includeMeta: true });
  if (childCtx.isChild) {
    if (event === 'PostToolUse') {
      const role = childCtx.typeName.toLowerCase();
      const parentId = getSafeCid(childCtx.parentId);
      if ((role === 'worker' || role === 'runner') && parentId && parentId !== cid) {
        try {
          forwardDelegatedEdit(ctx, paths, parentId, cid, role);
        } catch {} // Missing or unwritable parent storage must never fail a child tool.
      }
      return { done: true, result: fallback };
    }
    if (!fleetActive || event !== 'PreToolUse') return { done: true, result: fallback };
    return { event, fallback, ctx, roles: ['subagent-wait'], swallowErrors: true };
  }
  if (event === 'PreToolUse' && (!PRE_TOOL_CANDIDATES.has(lowerTool) || lowerTool === 'send_message' || (lowerTool === 'invoke_subagent' && !fleetActive))) {
    return { done: true, result: fallback };
  }
  if ((event === 'Stop' || (event === 'PreToolUse' && FILE_EDIT_TOOLS_SET.has(lowerTool))) && basePrefs.opusGateMode === 'off') {
    return { done: true, result: fallback };
  }
  const effectiveGate = resolveEffectiveGateMode(basePrefs, payload.cwd || '', paths.stateDir);
  const opusReviewEnabled = basePrefs.opusGateMode !== 'off' && effectiveGate.mode !== 'off' && (basePrefs.opusGateModel === 'split' || !isSelfOrHigherModel(basePrefs.opusGateModel, payload.modelName));
  const roles = selectParentRoles(event, lowerTool, opusReviewEnabled, fleetActive);
  if (!roles.length) return { done: true, result: fallback };
  touchPluginPulse(paths.pluginDataDir, HOOKS_JSON_PATH);
  ctx.stateDir = paths.stateDir;
  if (toolName === 'exit_plan_mode') return { event, fallback, ctx: { ...ctx, cid, prefs: basePrefs }, roles };
  if (roles.length === 1 && roles[0] === 'fleet-guards') return { event, fallback, ctx, roles };
  return { event, fallback, ctx, roles, loadState: { paths, cid, basePrefs, effectiveGate, opusReviewEnabled } };
}
function attachConvContext(plan) {
  const { paths, cid, basePrefs, effectiveGate, opusReviewEnabled } = plan.loadState;
  Object.assign(plan.ctx, paths, loadConvState(paths.pluginDataDir, cid), {
    cid, opusReviewEnabled,
    prefs: effectiveGate.mode === basePrefs.opusGateMode ? basePrefs : { ...basePrefs, opusGateMode: effectiveGate.mode },
    repoPolicy: plan.ctx.toolName === 'run_command' ? loadReviewGateConfig(plan.ctx.payload.cwd || '') : null,
    now: Number(plan.ctx.opts.now) > 0 ? Number(plan.ctx.opts.now) : Date.now(),
    quota: resolveQuotaSnapshot(paths.quotaFile),
  });
}
/** Evaluate a lifecycle hook synchronously, lazily loading only the active event's role(s). */
export function evaluateHookEvent(payload = {}, opts = {}) {
  const plan = prepareDispatch(payload, opts);
  if (plan.done) return plan.result;
  if (plan.loadState) attachConvContext(plan);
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
  return winner || plan.fallback;
}
/** Evaluate a lifecycle hook asynchronously with dynamic `import()` of only the active role(s). */
export async function evaluateHookEventAsync(payload = {}, opts = {}) {
  const plan = prepareDispatch(payload, opts);
  if (plan.done) return plan.result;
  if (plan.loadState) attachConvContext(plan);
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
  return winner || plan.fallback;
}
function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = String(argv[i] || '');
    if (!tok.startsWith('--') || tok === '--preflight' || tok === '--clear') continue;
    const eq = tok.indexOf('='), key = (eq !== -1 ? tok.slice(2, eq) : tok.slice(2)).trim();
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
async function evalGateRaw(raw) {
  const trimmed = String(raw || '').trim();
  try { return `${JSON.stringify(await evaluateHookEventAsync(trimmed ? JSON.parse(trimmed) : {}))}\n`; }
  catch { return `${JSON.stringify(/PreToolUse/.test(trimmed) ? { decision: 'allow' } : {})}\n`; }
}
if (isDirectCli()) {
  const entryScript = fileURLToPath(import.meta.url);
  if (process.argv.includes('--daemon')) {
    serveHookDaemon({ hookId: 'gate-check', entryScript, fingerprintFiles: [path.resolve(path.dirname(entryScript), 'lib', 'core.gen.mjs')], evaluateRaw: evalGateRaw });
  } else (async () => {
    const isClear = process.argv.includes('--clear'), isPreflight = process.argv.includes('--preflight');
    if (isClear || isPreflight) {
      let result = {};
      try {
        const a = parseCliArgs(process.argv.slice(2));
        result = isClear
          ? (await loadModAsync('gate-preflight')).clearGateState({ cid: a.cid, dir: a.dir, verdict: a.verdict, reviewer: a.reviewer, reviewRoundId: a['round-id'] || a.roundId, diffBase: a.base || a['diff-base'] || '', files: a.files || '' })
          : (await loadModAsync('gate-preflight')).evaluatePreflight({ kind: a.kind, explicitlyRequested: Object.hasOwn(a, 'explicit') && a.explicit !== 'false', reason: a.reason, cid: a.cid, files: a.files, model: a.model, cwd: a.cwd || process.cwd(), auditSubtype: a.subtype || a['audit-subtype'] }, {}, isChildConversation);
      } catch { result = isClear ? { ok: false, error: 'error' } : { action: 'skip', reason: 'error' }; }
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } else {
      let raw = '';
      try { raw = fs.readFileSync(0, 'utf8'); } catch {}
      process.stdout.write(await evalGateRaw(raw));
      maybeSpawnHookDaemon({ hookId: 'gate-check', entryScript });
    }
  })();
}
