/**
 * Fail-fast sequential batch runner for `browser_batch`.
 * Every sub-step is delegated back through the broker's `executeSingleStep`
 * so full policy classification, approvals, tab leases, and stop controls apply.
 * L2 Daemon module: pure Node built-ins + L1 only.
 */
import { RESULT_OUTCOMES } from '../../../../shared/automation-protocol.mjs';

export const BATCH_ALLOWED_OPS = Object.freeze([
  'click',
  'fill',
  'key',
  'scroll',
  'wait',
  'observe',
]);

export const MAX_BATCH_STEPS = 8;
export const DEFAULT_BATCH_TIMEOUT_MS = 25_000;
export const MAX_BATCH_TIMEOUT_MS = 30_000;

const ALLOWED_OP_SET = new Set(BATCH_ALLOWED_OPS);

function extractTargetRouting(args) {
  const routing = {};
  if (args.slotId !== undefined) routing.slotId = args.slotId;
  if (args.profileId !== undefined) routing.profileId = args.profileId;
  if (args.alias !== undefined) routing.alias = args.alias;
  if (args.tabId !== undefined) routing.tabId = args.tabId;
  return routing;
}

export async function executeBrowserBatch({
  args = {},
  baseRequest = {},
  executeSingleStep,
  now = () => Date.now(),
} = {}) {
  if (typeof executeSingleStep !== 'function') {
    return {
      ok: false,
      outcome: RESULT_OUTCOMES.REFUSED,
      errorCode: 'invalid_batch_executor',
      message: 'executeSingleStep must be a function',
    };
  }

  const steps = args?.steps;
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > MAX_BATCH_STEPS) {
    return {
      ok: false,
      outcome: RESULT_OUTCOMES.REFUSED,
      errorCode: 'invalid_batch_steps',
      message: `steps must be an array of 1..${MAX_BATCH_STEPS} operations`,
      ...(baseRequest.taskId !== undefined ? { taskId: baseRequest.taskId } : {}),
      ...(baseRequest.taskGen !== undefined ? { taskGen: baseRequest.taskGen } : {}),
    };
  }

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (!step || typeof step !== 'object' || Array.isArray(step) || !ALLOWED_OP_SET.has(step.op)) {
      return {
        ok: false,
        outcome: RESULT_OUTCOMES.REFUSED,
        errorCode: 'invalid_batch_step',
        message: `Unsupported or malformed step at index ${i}`,
        stoppedAtIndex: i,
        totalSteps: steps.length,
        ...(baseRequest.taskId !== undefined ? { taskId: baseRequest.taskId } : {}),
        ...(baseRequest.taskGen !== undefined ? { taskGen: baseRequest.taskGen } : {}),
      };
    }
  }

  const timeoutMs = Math.min(
    MAX_BATCH_TIMEOUT_MS,
    Math.max(1000, Number(args.timeoutMs) || DEFAULT_BATCH_TIMEOUT_MS),
  );
  const deadline = now() + timeoutMs;
  const routing = extractTargetRouting(args);

  const completedSteps = [];
  let lastTaskId = baseRequest.taskId ?? null;
  let lastTaskGen = baseRequest.taskGen;

  for (let i = 0; i < steps.length; i += 1) {
    if (now() >= deadline) {
      return {
        ok: false,
        outcome: RESULT_OUTCOMES.OUTCOME_UNKNOWN,
        errorCode: 'batch_timeout',
        taskId: lastTaskId,
        taskGen: lastTaskGen,
        stoppedAtIndex: i,
        completedSteps,
        totalSteps: steps.length,
      };
    }

    const { op, ...stepFields } = steps[i];
    const stepArgs = { ...routing, ...stepFields };

    const stepRes = await executeSingleStep({
      ...baseRequest,
      ...(lastTaskId !== null ? { taskId: lastTaskId } : {}),
      ...(lastTaskGen !== undefined ? { taskGen: lastTaskGen } : {}),
      operation: `browser_${op}`,
      arguments: stepArgs,
      approvalId: i === 0 ? (baseRequest.approvalId ?? null) : null,
    });

    if (!stepRes?.ok || stepRes.outcome !== RESULT_OUTCOMES.VERIFIED) {
      return {
        ok: false,
        outcome: stepRes?.outcome || RESULT_OUTCOMES.REFUSED,
        errorCode: stepRes?.errorCode || stepRes?.code || stepRes?.error?.code,
        taskId: stepRes?.taskId ?? lastTaskId ?? baseRequest.taskId,
        taskGen: stepRes?.taskGen ?? lastTaskGen ?? baseRequest.taskGen,
        stoppedAtIndex: i,
        completedSteps,
        totalSteps: steps.length,
        stopResult: stepRes,
      };
    }

    if (stepRes.taskId !== undefined) lastTaskId = stepRes.taskId;
    if (stepRes.taskGen !== undefined) lastTaskGen = stepRes.taskGen;

    completedSteps.push({
      index: i,
      op,
      outcome: stepRes.outcome,
      ...(stepRes.data ? { data: stepRes.data } : {}),
    });
  }

  let finalSnapshot = null;
  const lastOp = steps[steps.length - 1]?.op;
  if (args.finalObserve !== false && lastOp !== 'observe') {
    if (now() >= deadline) {
      return {
        ok: false,
        outcome: RESULT_OUTCOMES.OUTCOME_UNKNOWN,
        errorCode: 'batch_timeout',
        taskId: lastTaskId,
        taskGen: lastTaskGen,
        stoppedAtIndex: steps.length,
        completedSteps,
        totalSteps: steps.length,
      };
    }
    const obsRes = await executeSingleStep({
      ...baseRequest,
      ...(lastTaskId !== null ? { taskId: lastTaskId } : {}),
      ...(lastTaskGen !== undefined ? { taskGen: lastTaskGen } : {}),
      operation: 'browser_observe',
      arguments: { ...routing },
      approvalId: null,
    });
    if (!obsRes?.ok || obsRes.outcome !== RESULT_OUTCOMES.VERIFIED) {
      return {
        ok: false,
        outcome: obsRes?.outcome || RESULT_OUTCOMES.REFUSED,
        errorCode: obsRes?.errorCode || obsRes?.code || obsRes?.error?.code || 'observe_failed',
        taskId: obsRes?.taskId ?? lastTaskId,
        taskGen: obsRes?.taskGen ?? lastTaskGen,
        stoppedAtIndex: steps.length,
        completedSteps,
        totalSteps: steps.length,
        stopResult: obsRes,
      };
    }
    if (obsRes.taskId !== undefined) lastTaskId = obsRes.taskId;
    if (obsRes.taskGen !== undefined) lastTaskGen = obsRes.taskGen;
    finalSnapshot = obsRes.data !== undefined ? obsRes.data : obsRes;
  }

  return {
    ok: true,
    outcome: RESULT_OUTCOMES.VERIFIED,
    taskId: lastTaskId,
    taskGen: lastTaskGen,
    completedSteps,
    totalSteps: steps.length,
    ...(finalSnapshot ? { finalSnapshot } : {}),
  };
}
