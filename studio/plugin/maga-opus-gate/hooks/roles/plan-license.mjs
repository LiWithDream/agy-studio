import { executorContext, FAST_CONTRACT, isFastExecutorModel } from '../lib/conversation-state.mjs';

const NO_DELEGATION_RE =
  /(?:do not|don't|never|without|no)\s+(?:use\s+|spawn\s+|invoke\s+)?(?:sub-?agents?|invoke_subagent|delegat\w*|workers?|runners?|scouts?)|不(?:要|用|得|需)(?:使用|派发|调用)?子代理|无需子代理/i;

const EXECUTION_LICENSE =
  'Execution license: Resolve routine path, directory, command, and harness errors locally within approved scope (<=2 attempts). ' +
  'Call `enter_plan_mode` only when scope, acceptance criteria, safety, or a material assumption changes, or after 2 failed approaches.';

export function buildPlanDelegationOverwrite(rawPlan, ctx = {}) {
  const { fleetActive, prefs } = ctx;
  const fast = isFastExecutorModel(ctx.activeModel || executorContext(ctx).model);
  const trimmed = typeof rawPlan === 'string' ? rawPlan.trim() : '';
  if (!trimmed || /^Execution license:/im.test(trimmed)) return null;
  let plan = rawPlan + '\n\n' + (fast ? 'Execution license: ' + FAST_CONTRACT : EXECUTION_LICENSE);
  if (fleetActive && !NO_DELEGATION_RE.test(trimmed)) {
    const codexEnabled = prefs?.codexPluginEnabled !== false && prefs?.codexExecEnabled === true;
    const agent = '`invoke_subagent` (2-6 parallel `worker`/`scout` slices or `runner` loops)';
    plan += '\nAuthorized delegation: ' + (codexEnabled
      ? '`codex_exec` (bounded non-UI logic, single writer per worktree) and ' + agent + ' count as executing this plan.'
      : agent + ' counts as executing this plan.');
  }
  return { plan };
}

export function evaluate(event, ctx) {
  if (event !== 'PreToolUse' || ctx.toolName !== 'exit_plan_mode') return null;
  const overwrite = buildPlanDelegationOverwrite(ctx.args.plan, ctx);
  return overwrite ? { decision: 'allow', overwrite } : null;
}
