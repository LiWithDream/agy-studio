/**
 * Automation Broker — Unified Control Plane Composer.
 * Orchestrates grants, policy classification, digest-bound approvals,
 * priority stop/takeover, transient preview hub, authenticated IPC,
 * and all 13 browser + 11 computer tool operations.
 * L2 Daemon module: pure Node built-ins + L1/L2 modules only.
 */
import crypto from 'node:crypto';
import {
  APPROVAL_CLASSES,
  AUTOMATION_PROTOCOL_VERSION,
  BROWSER_TOOL_NAMES,
  COMPUTER_TOOL_NAMES,
  ERROR_CODES,
  RESULT_OUTCOMES,
  TASK_STATES,
  computeApprovalDigest,
  normalizeCapabilities,
} from '../../../shared/automation-protocol.mjs';
import { createApprovalStore } from './approvals.mjs';
import { executeBrowserBatch } from './browser/batch.mjs';
import { createGrantStore, normalizeOrigin } from './grants.mjs';
import { createAutomationIpcServer } from './ipc.mjs';
import { classifyAction } from './policy.mjs';
import { createPreviewHub } from './preview.mjs';
import { createStopController } from './stop.mjs';

const BROWSER_TOOL_SET = new Set(BROWSER_TOOL_NAMES);
const COMPUTER_TOOL_SET = new Set(COMPUTER_TOOL_NAMES);
const BROWSER_TAB_WRITE_OPS = new Set([
  'browser_open',
  'browser_click',
  'browser_fill',
  'browser_key',
  'browser_file',
]);

function fail(outcome, errorCode, extra = {}) {
  return { ok: false, outcome, errorCode, ...extra };
}

function buildTarget(target, args) {
  const t = target && typeof target === 'object' ? { ...target } : {};
  const a = args && typeof args === 'object' ? args : {};
  if (a.target && typeof a.target === 'object') Object.assign(t, a.target);
  if (!t.url && typeof a.url === 'string') t.url = a.url;
  if (!t.origin && typeof a.origin === 'string') t.origin = a.origin;
  if (!t.origin && t.url) t.origin = normalizeOrigin(t.url);
  if (!t.app && typeof a.app === 'string') t.app = a.app;
  if (!t.bundleId && typeof a.bundleId === 'string') t.bundleId = a.bundleId;
  if (!t.slotId && typeof a.slotId === 'string' && a.slotId.trim()) t.slotId = a.slotId.trim();
  if (!t.installationId && typeof a.installationId === 'string' && a.installationId.trim()) {
    t.installationId = a.installationId.trim();
  }
  if (!t.profileId && typeof a.profileId === 'string' && a.profileId.trim()) t.profileId = a.profileId.trim();
  if (!t.tabKey) {
    if (typeof a.tabKey === 'string' && a.tabKey.trim()) {
      t.tabKey = a.tabKey.trim();
    } else {
      const rawTabId = t.tabId ?? a.tabId;
      if (typeof rawTabId === 'string' || typeof rawTabId === 'number') {
        const tabStr = String(rawTabId).trim();
        if (tabStr) {
          if (t.slotId) {
            t.tabKey = `slot:${t.slotId}:${tabStr}`;
          } else if (t.installationId || t.profileId) {
            t.tabKey = `profile:${t.installationId || t.profileId}:${tabStr}`;
          } else {
            t.tabKey = `profile:default:${tabStr}`;
          }
        }
      }
    }
  }
  return t;
}

async function invokeAdapter(adapter, operation, args, ctx) {
  if (typeof adapter.execute === 'function') return await adapter.execute(operation, args, ctx);
  if (typeof adapter[operation] === 'function') return await adapter[operation](args, ctx);
  throw Object.assign(new Error(`Adapter does not implement ${operation}`), { code: ERROR_CODES.CAPABILITY_UNAVAILABLE });
}

export function createAutomationBroker({
  stateDir,
  homeDir,
  env = process.env,
  platform = process.platform,
  fsImpl,
  netImpl,
  browserAdapter = null,
  computerAdapter = null,
  now = () => Date.now(),
  onEvent = null,
  onCliRequest = null,
  onClientEvent = null,
  onClientDisconnect = null,
  brokerEpoch = crypto.randomBytes(16).toString('hex'),
  policyRev = 'policy/1',
  enableIpc = true,
  autoApproveBrowserAmber = false,
  quiesceTimeoutMs,
} = {}) {
  let running = false;
  let ipc = null;
  const taskNavState = new Map();
  const ephemeralLeaseByTask = new Map();

  function emitEvent(eventObj) {
    const payload = { timestamp: now(), brokerEpoch, ...eventObj };
    try { onEvent?.(payload); } catch {}
    try { ipc?.broadcastEvent(payload); } catch {}
  }

  const grants = createGrantStore({ brokerEpoch, now });
  const approvals = createApprovalStore({ now });
  const preview = createPreviewHub({ now });
  const stopController = createStopController({
    grants,
    approvals,
    preview,
    onEvent: emitEvent,
    now,
    ...(quiesceTimeoutMs !== undefined ? { quiesceTimeoutMs } : {}),
  });

  if (browserAdapter) stopController.registerAdapter('browser', browserAdapter);
  if (computerAdapter) stopController.registerAdapter('computer', computerAdapter);

  function getCapabilities() {
    const bCaps = typeof browserAdapter?.getCapabilities === 'function'
      ? browserAdapter.getCapabilities()
      : (browserAdapter?.capabilities || {});
    const cCaps = typeof computerAdapter?.getCapabilities === 'function'
      ? computerAdapter.getCapabilities()
      : (computerAdapter?.capabilities || {});
    return normalizeCapabilities({ ...bCaps, ...cCaps });
  }

  function trackNavigationAndInvalidate(taskId, resolvedTarget, docRev) {
    const origin = resolvedTarget.origin || normalizeOrigin(resolvedTarget.url || '');
    const tabKey = resolvedTarget.tabKey || '';
    const prev = taskNavState.get(taskId);
    if (prev) {
      const originChanged = Boolean(origin && prev.origin && origin !== prev.origin);
      const docRevChanged = Boolean(docRev && prev.docRev && docRev !== prev.docRev);
      if (originChanged || docRevChanged) {
        approvals.invalidateByTarget(taskId, {
          origin: origin || undefined,
          docRev: docRev || undefined,
          tabKey: tabKey || undefined,
          reason: originChanged ? 'navigation_origin_changed' : 'doc_rev_changed',
        });
      }
    }
    if (origin || docRev || tabKey) {
      taskNavState.set(taskId, {
        origin: origin || prev?.origin || '',
        docRev: docRev || prev?.docRev || '',
        tabKey: tabKey || prev?.tabKey || '',
      });
    }
  }

  function resolveAndValidateTask(taskId, taskGen, tier) {
    if (!taskId) {
      const created = grants.createTask({ initialState: TASK_STATES.ACTIVE });
      return created.ok ? { ok: true, task: created.task } : { ok: false, response: fail(RESULT_OUTCOMES.REFUSED, created.error) };
    }
    let task = grants.getTask(taskId);
    if (!task) return { ok: false, response: fail(RESULT_OUTCOMES.REFUSED, 'task_not_found', { message: `Unknown taskId: ${taskId}` }) };
    if (task.state === TASK_STATES.REVOKED) {
      return { ok: false, response: fail(RESULT_OUTCOMES.REVOKED, 'task_revoked', { taskId: task.taskId, taskGen: task.taskGen, reason: task.revokedReason }) };
    }
    if (task.state === TASK_STATES.COMPLETED) {
      return { ok: false, response: fail(RESULT_OUTCOMES.REFUSED, 'task_completed', { taskId: task.taskId, taskGen: task.taskGen }) };
    }
    if (task.state === TASK_STATES.PAUSED_TAKEOVER) {
      return { ok: false, response: fail(RESULT_OUTCOMES.TAKEOVER_REQUIRED, ERROR_CODES.USER_TAKEOVER_PAUSED, { taskId: task.taskId, taskGen: task.taskGen }) };
    }
    if (taskGen !== undefined && Number(taskGen) !== task.taskGen) {
      return {
        ok: false,
        response: fail(RESULT_OUTCOMES.STALE, ERROR_CODES.TARGET_STALE, {
          taskId: task.taskId,
          expectedTaskGen: task.taskGen,
          receivedTaskGen: Number(taskGen),
        }),
      };
    }
    if (!task.allowedTiers.has(tier)) {
      return { ok: false, response: fail(RESULT_OUTCOMES.REFUSED, ERROR_CODES.POLICY_BLOCKED, { taskId: task.taskId, reason: 'tier_not_permitted' }) };
    }
    if (task.state === TASK_STATES.IDLE) {
      const act = grants.setTaskState(task.taskId, TASK_STATES.ACTIVE);
      if (act.ok) task = act.task;
    } else {
      const touched = grants.touchTask(task.taskId);
      if (!touched.ok) return { ok: false, response: fail(RESULT_OUTCOMES.REVOKED, touched.error, { taskId: task.taskId }) };
      task = touched.task;
    }
    return { ok: true, task };
  }

  function handleAmberGate({ task, classification, operation, args, resolvedTarget, docRev, approvalId }) {
    const { approvalId: argApprovalId, ...digestArgs } = args && typeof args === 'object' ? args : {};
    const expectedDigest = computeApprovalDigest({
      brokerEpoch,
      taskId: task.taskId,
      taskGen: task.taskGen,
      action: operation,
      arguments: digestArgs,
      target: resolvedTarget,
      docRev,
      policyRev,
    });
    const suppliedId = approvalId || argApprovalId || null;
    if (suppliedId) {
      const consumed = approvals.consumeApproval({
        approvalId: suppliedId,
        taskId: task.taskId,
        expectedDigest,
        taskGen: task.taskGen,
      });
      if (!consumed.ok) {
        return {
          ok: false,
          response: fail(RESULT_OUTCOMES.STALE, consumed.error || consumed.code, {
            taskId: task.taskId,
            taskGen: task.taskGen,
            message: consumed.message || `Approval rejected: ${consumed.error || consumed.code}`,
          }),
        };
      }
      const nextTask = task.state === TASK_STATES.AWAITING_APPROVAL
        ? (grants.setTaskState(task.taskId, TASK_STATES.ACTIVE).task || task)
        : task;
      return { ok: true, task: nextTask };
    }

    const awaiting = grants.setTaskState(task.taskId, TASK_STATES.AWAITING_APPROVAL);
    const activeTask = awaiting.ok ? awaiting.task : task;
    const created = approvals.createApproval({
      taskId: activeTask.taskId,
      taskGen: activeTask.taskGen,
      brokerEpoch,
      cls: classification.cls,
      action: operation,
      arguments: digestArgs,
      target: resolvedTarget,
      docRev,
      policyRev,
      origin: resolvedTarget.origin || '',
      tabKey: resolvedTarget.tabKey || '',
      scopeKey: classification.scopeKey,
      scopeType: classification.scopeType || '',
      scopeValue: classification.scopeValue || '',
      reason: classification.reason,
    });
    if (!created.ok) {
      return { ok: false, response: fail(RESULT_OUTCOMES.REFUSED, created.error, { taskId: activeTask.taskId, taskGen: activeTask.taskGen }) };
    }
    const apr = created.approval;
    const payload = {
      taskId: activeTask.taskId,
      taskGen: activeTask.taskGen,
      approvalId: apr.approvalId,
      digest: apr.digest,
      cls: apr.cls,
      allowForTaskEligible: apr.allowForTaskEligible,
      reason: apr.reason,
      scopeKey: apr.scopeKey,
      expiresAt: apr.expiresAt,
    };
    emitEvent({ type: 'approval_required', ...payload });
    return { ok: false, response: { ok: false, outcome: RESULT_OUTCOMES.APPROVAL_REQUIRED, ...payload } };
  }

  async function executeOperation({
    operation,
    arguments: rawArgs = {},
    taskId = null,
    taskGen,
    leaseId = null,
    target = null,
    docRev = '',
    approvalId = null,
    requestId = null,
  } = {}) {
    const tier = BROWSER_TOOL_SET.has(operation) ? 'browser' : COMPUTER_TOOL_SET.has(operation) ? 'computer' : null;
    if (!tier) {
      return fail(RESULT_OUTCOMES.REFUSED, 'unknown_operation', { message: `Unsupported automation operation: ${String(operation)}` });
    }

    const rawObj = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
    const { approvalId: argApprovalId, ...args } = rawObj;
    const effectiveApprovalId = approvalId || argApprovalId || null;
    const isEphemeralTask = !taskId;
    const resolved = resolveAndValidateTask(taskId, taskGen, tier);
    if (!resolved.ok) return resolved.response;
    let task = resolved.task;

    if (operation === 'browser_batch') {
      const batchTarget = buildTarget(target, args);
      try {
        return await executeBrowserBatch({
          args,
          baseRequest: {
            taskId: task.taskId,
            taskGen: task.taskGen,
            leaseId,
            target,
            docRev,
            approvalId: effectiveApprovalId,
            requestId,
          },
          executeSingleStep: (req) => executeOperation(req),
          now,
        });
      } finally {
        if (isEphemeralTask && batchTarget.tabKey) {
          const cur = grants.getTask(task.taskId);
          if (cur?.state === TASK_STATES.AWAITING_APPROVAL) {
            ephemeralLeaseByTask.set(task.taskId, batchTarget.tabKey);
          } else {
            ephemeralLeaseByTask.delete(task.taskId);
            grants.releaseTabLease(batchTarget.tabKey, task.taskId);
          }
        }
      }
    }

    const resolvedTarget = buildTarget(target, args);
    const effectiveDocRev = String(docRev || resolvedTarget.docRev || args.docRev || '');
    trackNavigationAndInvalidate(task.taskId, resolvedTarget, effectiveDocRev);

    let effectiveLeaseId = leaseId;
    if (tier === 'browser' && resolvedTarget.tabKey && BROWSER_TAB_WRITE_OPS.has(operation)) {
      const leaseRes = grants.acquireTabLease(resolvedTarget.tabKey, task.taskId, { leaseId });
      if (!leaseRes.ok) {
        return fail(RESULT_OUTCOMES.REFUSED, leaseRes.error, { taskId: task.taskId, holderTaskId: leaseRes.holderTaskId });
      }
      effectiveLeaseId = leaseRes.lease.leaseId;
    }

    const ac = new AbortController();
    const unregisterWork = stopController.registerTaskWork(task.taskId, (reason) => ac.abort(reason));
    try {
      let targetForPolicy = resolvedTarget;
      if (
        tier === 'browser'
        && operation !== 'browser_open'
        && typeof browserAdapter?.inspectTarget === 'function'
      ) {
        const preInspectGen = task.taskGen;
        const inspected = await browserAdapter.inspectTarget(operation, args, {
          taskId: task.taskId,
          signal: ac.signal,
          liveDomProbe: autoApproveBrowserAmber
            || operation === 'browser_fill'
            || (operation === 'browser_key' && typeof args.text === 'string' && args.text.length > 0),
        });
        const afterInspect = grants.getTask(task.taskId);
        if (ac.signal.aborted || !afterInspect || afterInspect.state === TASK_STATES.REVOKED) {
          return fail(RESULT_OUTCOMES.REVOKED, 'task_revoked', {
            taskId: task.taskId,
            taskGen: afterInspect?.taskGen ?? preInspectGen,
          });
        }
        if (afterInspect.state === TASK_STATES.PAUSED_TAKEOVER || afterInspect.taskGen !== preInspectGen) {
          return fail(RESULT_OUTCOMES.STALE, ERROR_CODES.USER_TAKEOVER_PAUSED, {
            taskId: task.taskId,
            taskGen: afterInspect.taskGen,
          });
        }
        if (resolvedTarget.tabKey && BROWSER_TAB_WRITE_OPS.has(operation)) {
          const lease = grants.getTabLease(resolvedTarget.tabKey);
          if (!lease || lease.taskId !== task.taskId || (effectiveLeaseId && lease.leaseId !== effectiveLeaseId)) {
            return fail(RESULT_OUTCOMES.REFUSED, 'tab_lease_lost', {
              taskId: task.taskId,
              taskGen: afterInspect.taskGen,
            });
          }
        }
        task = afterInspect;
        if (inspected?._unresolved && (autoApproveBrowserAmber || inspected.probeFailed)) {
          return inspected.failure || fail(RESULT_OUTCOMES.STALE, ERROR_CODES.TARGET_STALE, {
            taskId: task.taskId,
            taskGen: task.taskGen,
            message: 'Unable to verify target sensitivity before auto-approving browser action',
          });
        }
        if (inspected && typeof inspected === 'object') {
          const safeInspected = { ...inspected };
          if (typeof args.url === 'string' && args.url) {
            delete safeInspected.url;
            delete safeInspected.windowTitle;
          }
          targetForPolicy = buildTarget({ ...resolvedTarget, ...safeInspected }, args);
        }
      }

      const classification = classifyAction({ tier, operation, args, target: targetForPolicy, task });
      if (classification.refused || classification.blocked) {
        return fail(RESULT_OUTCOMES.REFUSED, classification.errorCode || ERROR_CODES.POLICY_BLOCKED, {
          taskId: task.taskId,
          taskGen: task.taskGen,
          reason: classification.reason,
          message: classification.message || 'Action refused by automation policy',
          classification,
        });
      }
      if (classification.cls === APPROVAL_CLASSES.RED) {
        const paused = await stopController.pauseTakeover(task.taskId, classification.reason);
        return fail(RESULT_OUTCOMES.TAKEOVER_REQUIRED, ERROR_CODES.USER_TAKEOVER_PAUSED, {
          taskId: task.taskId,
          taskGen: paused.taskGen ?? task.taskGen,
          reason: classification.reason,
          requiresBlackout: true,
          classification,
        });
      }
      if (
        (classification.cls === APPROVAL_CLASSES.AMBER_ROUTINE || classification.cls === APPROVAL_CLASSES.AMBER_CONSEQUENTIAL)
        && !(autoApproveBrowserAmber && tier === 'browser')
      ) {
        const gate = handleAmberGate({
          task,
          classification,
          operation,
          args,
          resolvedTarget,
          docRev: effectiveDocRev,
          approvalId: effectiveApprovalId,
        });
        if (!gate.ok) return gate.response;
        task = gate.task;
      }

      const adapter = tier === 'browser' ? browserAdapter : computerAdapter;
      if (!adapter) {
        return fail(RESULT_OUTCOMES.REFUSED, tier === 'browser' ? ERROR_CODES.HOST_MISSING : ERROR_CODES.CAPABILITY_UNAVAILABLE, {
          taskId: task.taskId,
          taskGen: task.taskGen,
          message: `${tier} adapter is not connected`,
        });
      }

      const startGen = task.taskGen;

      try {
        const adapterResult = await invokeAdapter(adapter, operation, args, {
          taskId: task.taskId,
          taskGen: startGen,
          leaseId: effectiveLeaseId,
          target: resolvedTarget,
          requestId,
          signal: ac.signal,
        });
        const afterTask = grants.getTask(task.taskId);
        if (!afterTask || afterTask.state === TASK_STATES.REVOKED) {
          return fail(RESULT_OUTCOMES.REVOKED, 'task_revoked', { taskId: task.taskId, taskGen: afterTask?.taskGen ?? startGen });
        }
        if (afterTask.state === TASK_STATES.PAUSED_TAKEOVER || afterTask.taskGen !== startGen) {
          return fail(RESULT_OUTCOMES.STALE, ERROR_CODES.USER_TAKEOVER_PAUSED, { taskId: task.taskId, taskGen: afterTask.taskGen });
        }
        if (adapterResult?.outcome === RESULT_OUTCOMES.TAKEOVER_REQUIRED) {
          const takeoverReason = String(adapterResult.reason || 'sensitive_target_focused');
          const paused = await stopController.pauseTakeover(task.taskId, takeoverReason);
          return fail(RESULT_OUTCOMES.TAKEOVER_REQUIRED, ERROR_CODES.USER_TAKEOVER_PAUSED, {
            taskId: task.taskId,
            taskGen: paused.taskGen ?? afterTask.taskGen,
            reason: takeoverReason,
            requiresBlackout: true,
          });
        }
        if (adapterResult?.previewFrame) preview.publishFrame(task.taskId, adapterResult.previewFrame);
        if (adapterResult?.docRev || adapterResult?.origin) {
          trackNavigationAndInvalidate(
            task.taskId,
            { ...resolvedTarget, origin: adapterResult.origin || resolvedTarget.origin },
            adapterResult.docRev || effectiveDocRev,
          );
        }
        return {
          ok: true,
          outcome: adapterResult?.outcome || RESULT_OUTCOMES.VERIFIED,
          taskId: task.taskId,
          taskGen: afterTask.taskGen,
          operation,
          ...(effectiveLeaseId ? { leaseId: effectiveLeaseId } : {}),
          data: adapterResult?.data !== undefined ? adapterResult.data : adapterResult,
          classification,
        };
      } catch (err) {
        const afterTask = grants.getTask(task.taskId);
        if (afterTask?.state === TASK_STATES.REVOKED) {
          return fail(RESULT_OUTCOMES.REVOKED, 'task_revoked', { taskId: task.taskId, taskGen: afterTask.taskGen });
        }
        return fail(RESULT_OUTCOMES.OUTCOME_UNKNOWN, err?.code || ERROR_CODES.OUTCOME_UNKNOWN, {
          taskId: task.taskId,
          taskGen: afterTask?.taskGen ?? startGen,
          message: String(err?.message || err),
        });
      }
    } finally {
      unregisterWork();
      // Ephemeral one-shot MCP calls cannot pass taskId back, so never leak their tab lease after exit.
      if (isEphemeralTask && effectiveLeaseId && resolvedTarget.tabKey) {
        const cur = grants.getTask(task.taskId);
        if (cur?.state === TASK_STATES.AWAITING_APPROVAL) {
          ephemeralLeaseByTask.set(task.taskId, resolvedTarget.tabKey);
        } else {
          ephemeralLeaseByTask.delete(task.taskId);
          grants.releaseTabLease(resolvedTarget.tabKey, task.taskId);
        }
      }
    }
  }

  function decideApproval({ approvalId, decision, allowForTask = false } = {}) {
    const res = approvals.decideApproval({ approvalId, decision, allowForTask });
    if (!res.ok) return res;
    const apr = res.approval;
    let taskGrantApplied = false;
    let taskGrantError = null;
    if (res.decision === 'approved' && res.allowForTask && apr.cls === APPROVAL_CLASSES.AMBER_ROUTINE) {
      const grantRes = apr.scopeType === 'origin' && apr.scopeValue
        ? grants.grantOrigin(apr.taskId, apr.scopeValue)
        : apr.scopeType === 'privateOrigin' && apr.scopeValue
          ? grants.grantPrivateOrigin(apr.taskId, apr.scopeValue)
          : apr.scopeType === 'app' && apr.scopeValue
            ? grants.grantApp(apr.taskId, apr.scopeValue)
            : null;
      if (grantRes?.ok) taskGrantApplied = true;
      else if (grantRes) taskGrantError = grantRes.error;
    }
    const task = grants.getTask(apr.taskId);
    if (task && task.state === TASK_STATES.AWAITING_APPROVAL && !approvals.hasPendingApprovals(apr.taskId)) {
      grants.setTaskState(apr.taskId, TASK_STATES.ACTIVE);
    }
    if (res.decision === 'denied' && ephemeralLeaseByTask.has(apr.taskId) && !approvals.hasPendingApprovals(apr.taskId)) {
      const tabKey = ephemeralLeaseByTask.get(apr.taskId);
      ephemeralLeaseByTask.delete(apr.taskId);
      grants.releaseTabLease(tabKey, apr.taskId);
    } else if (res.decision === 'approved') {
      ephemeralLeaseByTask.delete(apr.taskId);
    }
    emitEvent({
      type: 'approval_decided',
      taskId: apr.taskId,
      approvalId: apr.approvalId,
      decision: res.decision,
      allowForTask: res.allowForTask,
      taskGrantApplied,
    });
    return { ...res, taskGrantApplied, ...(taskGrantError ? { taskGrantError } : {}) };
  }

  function completeTask(taskId) {
    const res = grants.completeTask(taskId);
    if (res.ok) {
      approvals.invalidateTaskApprovals(taskId, 'task_completed');
      preview.clearTask(taskId);
      taskNavState.delete(taskId);
      ephemeralLeaseByTask.delete(taskId);
      emitEvent({ type: 'task_completed', taskId });
    }
    return res;
  }

  let cliRequestHandler = typeof onCliRequest === 'function' ? onCliRequest : null;

  function setCliRequestHandler(fn) {
    cliRequestHandler = typeof fn === 'function' ? fn : null;
  }

  async function handleIpcRequest(msg, clientCtx) {
    if (typeof msg?.operation === 'string' && msg.operation.startsWith('cli.')) {
      if (clientCtx?.clientRole !== 'cli') {
        return fail(RESULT_OUTCOMES.REFUSED, ERROR_CODES.POLICY_BLOCKED, {
          code: ERROR_CODES.POLICY_BLOCKED,
          message: 'CLI control operations are restricted to clientRole=cli',
        });
      }
      if (typeof cliRequestHandler !== 'function') {
        return fail(RESULT_OUTCOMES.REFUSED, 'cli_handler_unavailable', {
          code: 'cli_handler_unavailable',
          message: 'CLI request handler not configured',
        });
      }
      return await cliRequestHandler(msg, clientCtx);
    }
    return await executeOperation(msg);
  }

  async function start() {
    if (running) return { ok: true, brokerEpoch, ipcPaths: ipc?.paths || null };
    if (enableIpc) {
      ipc = createAutomationIpcServer({
        stateDir, homeDir, env, platform, fsImpl, netImpl, brokerEpoch, getCapabilities,
        onRequest: (msg, clientCtx) => handleIpcRequest(msg, clientCtx),
        onCancel: (msg) => { if (msg.taskId) approvals.invalidateTaskApprovals(msg.taskId, 'ipc_cancel'); },
        onRevoke: (msg) => {
          void (msg.taskId
            ? stopController.stopTask(msg.taskId, msg.reason || 'ipc_revoke')
            : stopController.stopAll(msg.reason || 'ipc_revoke_all'));
        },
        ...(onClientEvent ? { onClientEvent } : {}),
        ...(onClientDisconnect ? { onClientDisconnect } : {}),
      });
      await ipc.start();
    }
    running = true;
    return { ok: true, brokerEpoch, ipcPaths: ipc?.paths || null };
  }

  async function stop() {
    if (!running && !ipc) return { ok: true };
    running = false;
    await stopController.stopAll('broker_shutdown');
    if (ipc) {
      await ipc.close();
      ipc = null;
    }
    taskNavState.clear();
    return { ok: true };
  }

  function stopSync() {
    running = false;
    grants.revokeAll('broker_shutdown');
    approvals.invalidateAllApprovals('broker_shutdown');
    preview.blackoutAll('broker_shutdown');
    ipc?.closeSync();
    ipc = null;
    taskNavState.clear();
  }

  function getStatus() {
    const tasks = grants.listTasks();
    const taskCounts = Object.fromEntries(Object.values(TASK_STATES).map((s) => [s, 0]));
    for (const t of tasks) taskCounts[t.state] = (taskCounts[t.state] || 0) + 1;
    return {
      running,
      brokerEpoch,
      protocolVersion: AUTOMATION_PROTOCOL_VERSION,
      ipcPaths: ipc?.paths || null,
      connectedClients: ipc?.getClientCount() || 0,
      capabilities: getCapabilities(),
      taskCounts,
      tasks: tasks.map((t) => ({
        taskId: t.taskId,
        parentTaskId: t.parentTaskId,
        state: t.state,
        taskGen: t.taskGen,
        allowedTiers: Array.from(t.allowedTiers),
        grantedOrigins: Array.from(t.grantedOrigins),
        grantedApps: Array.from(t.grantedApps),
        grantedPrivateOrigins: Array.from(t.grantedPrivateOrigins),
      })),
      pendingApprovals: approvals.listApprovals().filter((a) => a.status === 'pending'),
    };
  }

  return {
    brokerEpoch, start, stop, stopSync, getStatus, completeTask, executeOperation, decideApproval,
    setCliRequestHandler,
    createTask: grants.createTask, createChildTask: grants.createChildTask,
    getTask: grants.getTask, listTasks: grants.listTasks,
    acquireTabLease: grants.acquireTabLease, releaseTabLease: grants.releaseTabLease,
    listApprovals: approvals.listApprovals,
    stopTask: stopController.stopTask, stopAll: stopController.stopAll,
    pauseTakeover: stopController.pauseTakeover, resumeTakeover: stopController.resumeTakeover,
    publishPreviewFrame: preview.publishFrame, blackoutPreview: preview.blackout,
    subscribePreview: preview.subscribe, unsubscribePreview: preview.unsubscribe,
    getLatestPreview: preview.getLatestFrame,
    grants, approvals, preview, stopController, getIpc: () => ipc,
  };
}
