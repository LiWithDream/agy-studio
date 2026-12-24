import fs from 'node:fs';
import path from 'node:path';
import {
  REMOTE_WRITE_ACTIONS, MCP_JOB_WRITES,
  AUTOMATION_TASK_ID_RE, isAutomationPriorityStopMethod, MAX_AUTOMATION_PREVIEW_REMOTE_FPS,
} from '../shared/protocol.mjs';
import {
  CODEX_ID_RE, CODEX_SPECS, ROLE_RANK, failure, success, forbidden, subscribeCodex, validateCodexParams, invokeCodex,
} from './codex-rpc-handler.mjs';
import { writeAtomicFile } from './config.mjs';
import { issueFileTicket } from './file-transfer.mjs';
import { withNotifications } from './notifications.mjs';
import { READ_PASSTHROUGH_SPECS, UUID_RE, validateAndBuildWriteSpec, trim, sha256Hex } from './ws-rpc-specs.mjs';

export { ROLE_RANK };
export const UI_STATE_WRITE_METHODS = new Set(['convo.project.state', 'codex.project.state']);
export const WRITE_METHODS = new Set([...REMOTE_WRITE_ACTIONS, ...MCP_JOB_WRITES]);
WRITE_METHODS.delete('file.prepareUpload');
export const isWsWriteMethod = method =>
  WRITE_METHODS.has(method) || CODEX_SPECS.get(method)?.write === true || isAutomationPriorityStopMethod(method);

const IDEMPOTENCY_MAX_ENTRIES = 2048;
const IDEMPOTENCY_COMPACT_LINES = IDEMPOTENCY_MAX_ENTRIES * 2;
const timeouts = { 'convo.create': 20000, 'convo.send': 20000, 'convo.resume': 20000,
  'convo.approve': 18000, 'models.select': 12000, 'opus.dismiss': 10000 };
const durableErrors = new Set(['outcome_unknown', 'waiting_step_mismatch', 'unsupported_interaction_case', 'resume_state_changed']);
const ambiguous = /outcome_unknown|timeout|uds_|deadline_exceeded|target[_ ]closed|socket[_ ]closed|websocket[_ ]closed|host[_ ]disconnected/i;

function buildJob(method, p) {
  const instanceId = trim(p.instanceId), jobId = trim(p.jobId);
  if (!CODEX_ID_RE.test(instanceId)) return failure('invalid_instance_id');
  if (!CODEX_ID_RE.test(jobId)) return failure('invalid_job_id');
  const rpcParams = { instanceId, jobId };
  if (method === 'codex.mcpJobs.steer') {
    const expectedTurnId = trim(p.expectedTurnId);
    if (!expectedTurnId || expectedTurnId.length > 128) return failure('invalid_turn_id');
    if (!trim(p.text) || p.text.length > 4000) return failure('invalid_steer_text');
    Object.assign(rpcParams, { expectedTurnId, text: p.text.trim() });
    if (CODEX_ID_RE.test(trim(p.threadId))) rpcParams.threadId = p.threadId.trim();
  } else if (trim(p.reason)) rpcParams.reason = trim(p.reason).slice(0, 120);
  return { rpcParams, auditMeta: { instanceId, jobId } };
}

export function dropWatch(client, counts, cid) {
  if (client.watchedCids.delete(cid)) {
    const left = (counts.get(cid) || 1) - 1;
    if (left) counts.set(cid, left);
    else counts.delete(cid);
  }
  return !counts.has(cid);
}

export function dropPreviewSub(client, subscribers, counts, key) {
  if (!client.previewSubs?.delete(key)) return false;
  if (client.previewSubs.size === 0) subscribers?.delete(client);
  const left = (counts.get(key) || 1) - 1;
  if (left > 0) counts.set(key, left);
  else counts.delete(key);
  return !counts.has(key);
}

export function releaseClientPreviewSubs(client, subscribers, counts, udsClient) {
  if (!client.previewSubs?.size) return;
  for (const key of Array.from(client.previewSubs.keys())) {
    if (dropPreviewSub(client, subscribers, counts, key)) {
      udsClient?.request('automation.preview.unsubscribe', key === '*' ? {} : { taskId: key }).catch(() => {});
    }
  }
}

export function createWsRpcRouter({
  remoteDir, auth, udsClient, inboxHistory, codexAdapter, audit, fileTickets, companionBridge, watchRefCounts,
  previewSubscribers = new Set(), previewRefCounts = new Map(),
  verifyClientDeviceLive, broadcastDelta, maxWritesPerMinute, maxConcurrentWrites, idempotencyTtlMs, now = Date.now,
}) {
  const file = path.join(remoteDir, 'write-idempotency.json');
  const cache = new Map();
  let persistedLines = 0, needsCompaction = false, dirEnsured = false;
  (function loadIdempotency() {
    let raw = '';
    try { raw = fs.readFileSync(file, 'utf8'); } catch { return; }
    if (!raw.trim()) return;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries)) {
        for (const [k, v] of Object.entries(parsed.entries)) {
          if (k && v && typeof v === 'object') cache.set(k, v);
        }
        needsCompaction = true;
        return;
      }
    } catch {}
    if (!raw.endsWith('\n')) needsCompaction = true;
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let rec;
      try { rec = JSON.parse(trimmed); } catch { needsCompaction = true; continue; }
      if (!rec || typeof rec !== 'object') continue;
      if (typeof rec.k === 'string' && rec.k && rec.v && typeof rec.v === 'object') {
        cache.set(rec.k, rec.v);
        persistedLines += 1;
      } else if (rec.entries && typeof rec.entries === 'object' && !Array.isArray(rec.entries)) {
        for (const [k, v] of Object.entries(rec.entries)) {
          if (k && v && typeof v === 'object') cache.set(k, v);
        }
        needsCompaction = true;
      }
    }
  }());
  const pending = new Map(), counts = new Map(), timestamps = new Map(), lastAudit = new Map();
  function prune() {
    const ts = now();
    for (const [key, entry] of cache) if (!(ts < Number(entry?.expiresAt))) cache.delete(key);
    while (cache.size > IDEMPOTENCY_MAX_ENTRIES) cache.delete(cache.keys().next().value);
  }
  function persistIdempotency(k, v) {
    try {
      if (needsCompaction || persistedLines >= IDEMPOTENCY_COMPACT_LINES) {
        let body = '';
        for (const [ek, ev] of cache) body += `${JSON.stringify({ k: ek, v: ev })}\n`;
        writeAtomicFile(file, body, { mode: 0o600, dirMode: 0o700 });
        persistedLines = cache.size;
        needsCompaction = false;
        dirEnsured = true;
        return;
      }
      if (!dirEnsured) {
        fs.mkdirSync(remoteDir, { recursive: true, mode: 0o700 });
        dirEnsured = true;
      }
      fs.appendFileSync(file, `${JSON.stringify({ k, v })}\n`, { encoding: 'utf8', mode: 0o600 });
      persistedLines += 1;
    } catch {}
  }
  prune();
  function rate({ deviceId, method, clientKey }) {
    if (UI_STATE_WRITE_METHODS.has(method)) return;
    const ts = now(), recent = (timestamps.get(deviceId) || []).filter(t => t > ts - 60000);
    timestamps.set(deviceId, recent);
    if (recent.length >= maxWritesPerMinute) {
      if (ts - (lastAudit.get(deviceId) || 0) >= 15000) {
        lastAudit.set(deviceId, ts);
        audit?.append('ws_write_rate_limited', { deviceId, method, clientKey });
      }
      return failure('write_rate_limited');
    }
    recent.push(ts);
  }
  async function execute(spec, ctx, built) {
    const { method, deviceId, role, client } = ctx;
    const { rpcParams, auditMeta } = built;
    let out, originalError;
    try {
      if (spec.codex) out = await invokeCodex(codexAdapter, spec, built.params);
      else if (spec.run) out = await spec.run(ctx);
      else {
        const options = {
          timeoutMs: spec.timeoutMs,
          ...(spec.write ? { write: true } : {}),
          ...(spec.priorityStop ? { priority: true, forceReconnect: true } : {}),
        };
        const result = await udsClient.request(method, rpcParams || built.params, options);
        out = spec.job && result?.ok === false ? {
          ...failure(result.error || 'codex_error'),
          ...(result.activeTurnId !== undefined ? { activeTurnId: result.activeTurnId } : {}),
          ...(result.message ? { detail: String(result.message).slice(0, 240) } : {}),
        } : success(result);
      }
      if (out?.ok) {
        const { result } = out;
        if (method === 'convo.approve' && result?.ok === true) inboxHistory?.agyAnswer(rpcParams);
        if (method === 'studio.inbox') inboxHistory?.agySnapshot(result, built.params.projectId);
        if (method === 'codex.inbox.list') inboxHistory?.codex(result?.items);
        if (result?.source === 'cdp' && method === 'convo.list') inboxHistory?.agyConversations(result.conversations);
        if (result?.source === 'cdp' && method === 'convo.snapshot')
          inboxHistory?.agyConversations([{ id: trim(ctx.params.cascadeId), waitingSteps: result.waitingSteps }]);
        out.result = withNotifications(method, result, codexAdapter?.isInternalThread);
      }
    } catch (err) {
      const code = String(err?.code || err?.message || 'uds_error');
      if (code === 'turbo_write_confirmation_required') {
        audit?.append('ws_send_rejected_turbo', { deviceId, cascadeId: built.cascadeId, method, globalPreset: null });
        return failure('turbo_write_confirmation_required');
      }
      if (spec.udsWrite && !spec.job && code !== 'uds_unauthorized' && ambiguous.test(code)) originalError = code;
      out = failure(originalError ? 'outcome_unknown' : code);
    }
    if (spec.write) audit?.append(spec.codex ? 'codex_write' : 'remote_write', {
      deviceId, role, method, ...auditMeta, ...(out.ok ? { ok: true } : out), ...(originalError ? { originalError } : {}),
    });
    return out;
  }
  async function dispatch(ctx) {
    const { method, deviceId, role, params, clientKey } = ctx;
    const spec = registry.get(method);
    if (!spec) {
      audit?.append('ws_forbidden_method', { deviceId, method, clientKey });
      return failure('method_not_supported');
    }
    if (spec.codex && !codexAdapter) return failure('codex_disabled');
    if (spec.ticket && !fileTickets) return failure('file_transfer_unavailable');
    const isPriorityStop = Boolean(spec.priorityStop || isAutomationPriorityStopMethod(method));
    const denied = forbidden(role, spec.minRole);
    if (denied) {
      if (spec.udsWrite) {
        if (!isPriorityStop) {
          const limited = rate(ctx);
          if (limited) return limited;
        }
        audit?.append('ws_write_forbidden_role', { deviceId, role, method, clientKey });
      }
      if (spec.codex) audit?.append('codex_rpc_forbidden', { deviceId, role, method });
      return denied;
    }
    const built = spec.build?.(params) || {};
    if (built.error) return (spec.write && !spec.job && !isPriorityStop && rate(ctx)) || failure(built.error);
    const key = !isPriorityStop && built.idempotencyKey ? deviceId + ':' + method + ':' + built.idempotencyKey : '';
    const { payloadHash } = built;
    if (key) {
      prune();
      const entry = cache.get(key) || pending.get(key);
      if (entry) {
        if (!entry.payloadHash || entry.payloadHash !== payloadHash) return failure('idempotency_key_conflict');
        const out = entry.promise ? await entry.promise : entry;
        return { ...(out.ok ? success(out.result) : failure(out.error)), replayed: true };
      }
    }
    const reserve = spec.write && !UI_STATE_WRITE_METHODS.has(method) && !isPriorityStop, count = counts.get(deviceId) || 0;
    if (reserve && count >= maxConcurrentWrites) return failure('too_many_concurrent_writes');
    if ((spec.write || spec.upload) && !isPriorityStop) {
      const limited = rate(ctx);
      if (limited) return limited;
    }
    // Reserve both slots synchronously before the first health check or adapter call.
    if (reserve) counts.set(deviceId, count + 1);
    const promise = Promise.resolve().then(() => execute(spec, ctx, built));
    if (key) pending.set(key, { promise, payloadHash });
    try {
      const out = await promise;
      if (key && (out.ok || durableErrors.has(out.error))) {
        const entry = { ...out, payloadHash, createdAt: now(), expiresAt: now() + idempotencyTtlMs };
        cache.set(key, entry);
        prune();
        persistIdempotency(key, entry);
      }
      return out;
    } finally {
      if (key) pending.delete(key);
      if (reserve) {
        const left = counts.get(deviceId) - 1;
        if (left) counts.set(deviceId, left);
        else counts.delete(deviceId);
      }
    }
  }
  async function watch({ client, params }) {
    const cascadeId = trim(params.cascadeId);
    if (!UUID_RE.test(cascadeId) || typeof params.watch !== 'boolean') return failure('invalid_watch_params');
    const request = watch => udsClient.request('convo.watch', { cascadeId, watch });
    if (!params.watch) return success(dropWatch(client, watchRefCounts, cascadeId)
      ? await request(false) : { ok: true, watching: false, activeStreams: [...watchRefCounts.keys()] });
    if (client.closed || client.socketDestroyed()) return;
    const result = await request(true);
    if (client.closed || client.socketDestroyed()) {
      if (!watchRefCounts.has(cascadeId)) request(false).catch(() => {});
      return;
    }
    if (!client.watchedCids.has(cascadeId)) {
      client.watchedCids.add(cascadeId);
      watchRefCounts.set(cascadeId, (watchRefCounts.get(cascadeId) || 0) + 1);
    }
    return success(result);
  }
  function history(ctx) {
    const { params, client, role, method, deviceId } = ctx;
    const { engine, projectId = '', before = null } = params;
    if (!inboxHistory) return failure('inbox_history_unavailable');
    if (!['agy', 'codex'].includes(engine) || typeof projectId !== 'string' || projectId.length > 128 ||
        (engine === 'codex' && projectId) || (before !== null && (!Number.isSafeInteger(before?.handledAt) ||
          typeof before.id !== 'string' || !/^[a-f0-9]{64}$/.test(before.id)))) return failure('invalid_history_scope');
    const denied = forbidden(role, 'steer');
    try {
      if (method === 'inbox.history.clear') {
        if (denied) return denied;
        if (params.confirm !== true || before) return failure('confirmation_required');
        const limited = rate(ctx);
        if (limited) return limited;
        inboxHistory.clear(engine, projectId);
        audit?.append('inbox_history_cleared', { deviceId, engine, projectScoped: Boolean(projectId) });
      }
      const result = inboxHistory.page(engine, { projectId, before });
      (client.historyEngines ??= new Set()).add(engine);
      if (denied) for (const item of result.items) item.outcome = '';
      return success(result);
    } catch { return failure('inbox_history_unavailable'); }
  }
  async function previewSubscribe({ client, params }) {
    const rawTaskId = params.taskId == null ? '' : trim(params.taskId);
    if (rawTaskId && !AUTOMATION_TASK_ID_RE.test(rawTaskId)) return failure('invalid_task_id');
    const taskId = rawTaskId || null;
    const rawFps = params.maxFps == null ? 1 : Number(params.maxFps);
    if (!Number.isFinite(rawFps) || rawFps <= 0) return failure('invalid_max_fps');
    const maxFps = Math.min(MAX_AUTOMATION_PREVIEW_REMOTE_FPS, Math.max(1, rawFps));
    if (client.closed || client.socketDestroyed()) return;
    client.previewSubs ??= new Map();
    const key = taskId || '*', hadKey = client.previewSubs.has(key), prevSub = client.previewSubs.get(key);
    client.previewSubs.set(key, { taskId, maxFps, minIntervalMs: Math.ceil(1000 / maxFps), lastSentAt: prevSub?.lastSentAt ?? null });
    previewSubscribers.add(client);
    if (!hadKey) previewRefCounts.set(key, (previewRefCounts.get(key) || 0) + 1);
    let upstreamFps = maxFps;
    for (const c of previewSubscribers) {
      const s = c.previewSubs?.get(key);
      if (s && s.maxFps > upstreamFps) upstreamFps = s.maxFps;
    }
    try {
      await udsClient.request('automation.preview.subscribe', { ...(taskId ? { taskId } : {}), maxFps: upstreamFps });
      if (client.closed || client.socketDestroyed()) {
        if (dropPreviewSub(client, previewSubscribers, previewRefCounts, key)) {
          udsClient.request('automation.preview.unsubscribe', taskId ? { taskId } : {}).catch(() => {});
        }
        return;
      }
      return success({ ok: true, subscribed: true, taskId, maxFps });
    } catch (err) {
      if (!hadKey) {
        if (dropPreviewSub(client, previewSubscribers, previewRefCounts, key)) {
          udsClient.request('automation.preview.unsubscribe', taskId ? { taskId } : {}).catch(() => {});
        }
      } else if (prevSub) client.previewSubs.set(key, prevSub);
      throw err;
    }
  }
  async function previewUnsubscribe({ client, params }) {
    const rawTaskId = params.taskId == null ? '' : trim(params.taskId);
    if (rawTaskId && !AUTOMATION_TASK_ID_RE.test(rawTaskId)) return failure('invalid_task_id');
    const keys = rawTaskId ? [rawTaskId] : Array.from(client.previewSubs?.keys() || []);
    for (const key of keys) {
      if (dropPreviewSub(client, previewSubscribers, previewRefCounts, key)) {
        await udsClient.request('automation.preview.unsubscribe', key === '*' ? {} : { taskId: key }).catch(() => {});
      }
    }
    return success({ ok: true, subscribed: false, taskId: rawTaskId || null });
  }
  const read = fn => ({ run: async ({ params }) => success(await fn(params)) });
  const conversation = (optional, fn) => ({ run: async ({ params }) => {
    const cascadeId = trim(params.cascadeId);
    if ((!optional || cascadeId) && !UUID_RE.test(cascadeId)) return failure('invalid_cascade_id');
    return success(await fn(cascadeId ? { cascadeId } : {}, params));
  } });
  const ticket = upload => ({ ticket: true, upload, minRole: upload ? 'steer' : 'observe',
    run: ctx => issueFileTicket(ctx, { fileTickets, codexAdapter, udsClient, upload }) });
  const registry = new Map(Object.entries({
    ...READ_PASSTHROUGH_SPECS,
    'inbox.history.list': { run: history }, 'inbox.history.clear': { run: history },
    'file.uploadTicket': ticket(true), 'file.downloadTicket': ticket(false),
    'watcher.bind': { run: async ({ deviceId, params }) => {
      if (typeof auth.bindWatcherKey !== 'function') return failure('watcher_bind_unsupported');
      const res = await auth.bindWatcherKey(deviceId, params.publicKeyJwk);
      return res?.ok ? success({ bound: true }) : failure(res?.error || 'watcher_bind_failed');
    } },
    'codex.mcpJobs.list': { timeoutMs: 5000, build: p => {
      const cwd = trim(p.cwd);
      return cwd.length > 512 || cwd.includes('\0') ? failure('invalid_cwd') : { params: cwd ? { cwd } : {} };
    } },
    'convo.watch': { run: watch },
    'convo.list': read(p => udsClient.request('convo.list', { includeSubagents: Boolean(p.includeSubagents) })),
    'convo.snapshot': conversation(false, (args, { beforeIdx, limit }) => {
      if (Number.isInteger(beforeIdx) && beforeIdx >= 0) args.beforeIdx = beforeIdx;
      if (Number.isInteger(limit) && limit >= 10 && limit <= 200) args.limit = limit;
      return udsClient.request('convo.snapshot', args);
    }),
    'convo.resumeState': conversation(false, args => udsClient.request('convo.resumeState', args, { timeoutMs: 6500 })),
    'studio.overview': conversation(true, (args, p) => udsClient.request('studio.overview',
      { ...args, ...(p.force ? { force: true } : {}) }, { timeoutMs: 8500 })),
    'models.list': conversation(true, args => udsClient.request('models.list', args, { timeoutMs: 6500 })),
    'automation.status.get': { timeoutMs: 5000, build: () => ({ params: {} }) },
    'automation.preview.subscribe': { run: previewSubscribe },
    'automation.preview.unsubscribe': { run: previewUnsubscribe },
    'automation.task.stop': {
      write: true, udsWrite: true, priorityStop: true, minRole: 'steer', timeoutMs: 10_000,
      build(p) {
        const taskId = trim(p.taskId);
        if (!AUTOMATION_TASK_ID_RE.test(taskId)) return failure('invalid_task_id');
        const reason = trim(p.reason).slice(0, 120);
        return {
          rpcParams: { taskId, ...(reason ? { reason } : {}) },
          auditMeta: { taskId, ...(reason ? { reason } : {}) },
        };
      },
    },
    'automation.task.stopAll': {
      write: true, udsWrite: true, priorityStop: true, minRole: 'steer', timeoutMs: 10_000,
      build(p) {
        const reason = trim(p.reason).slice(0, 120);
        return {
          rpcParams: reason ? { reason } : {},
          auditMeta: reason ? { reason } : {},
        };
      },
    },
  }));
  for (const method of WRITE_METHODS) {
    const job = MCP_JOB_WRITES.has(method);
    registry.set(method, { write: true, udsWrite: true, minRole: 'steer', job,
      timeoutMs: job ? 8000 : timeouts[method] || 15000,
      build: p => job ? buildJob(method, p) : validateAndBuildWriteSpec(method, p) });
  }
  for (const [method, spec] of CODEX_SPECS) {
    registry.set(method, { ...spec, codex: true, build(p) {
      const built = validateCodexParams(method, p);
      if (built.params?.idempotencyKey) {
        built.idempotencyKey = built.params.idempotencyKey;
        built.payloadHash = sha256Hex(JSON.stringify(built.params));
      }
      return built;
    } });
  }
  async function handle(client, msg) {
    const invalid = error => client.sendJson({ type: 'error', error });
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return invalid('invalid_message_json');
    if (msg.type === 'ping' || msg.type === 'pong') {
      client.markAlive();
      if (msg.type === 'ping') client.sendJson({ type: 'pong', ts: Number.isFinite(msg.ts) ? msg.ts : now() });
      return;
    }
    const device = verifyClientDeviceLive(client);
    if (!device) return;
    if (msg.type === 'companion.res' && companionBridge && client.companionCapable)
      return companionBridge.handleClientResponse(client, msg);
    if (msg.type !== 'req') return invalid('unsupported_message_type');
    const { reqId } = msg;
    if (!['string', 'number'].includes(typeof reqId)) return invalid('missing_req_id');
    const params = msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params) ? msg.params : {};
    const method = trim(msg.method);
    const out = client.watcherOnly ? failure('watcher_read_only') : await dispatch({
      client, deviceId: device.deviceId, role: String(device.role || 'observe'), clientKey: client.clientKey,
      method, params,
    });
    if (out && !client.closed) {
      client.sendJson({ type: 'res', reqId, ...out }, isAutomationPriorityStopMethod(method) ? { priority: true } : undefined);
    }
  }
  handle.close = subscribeCodex(codexAdapter, broadcastDelta);
  return handle;
}
