import path from 'node:path';
import { getDownloadLimitBytes, isTurboPreset, REMOTE_WRITE_ACTIONS } from '../shared/protocol.mjs';
import { CODEX_ID_RE, createCodexRpcHandler, isCodexMethod } from './codex-rpc-handler.mjs';
import { MAX_TICKETS_PER_DEVICE, readJsonSafe, writeJsonAtomic } from './config.mjs';
import { READ_METHODS, READ_PASSTHROUGH_SPECS, UUID_RE, validateAndBuildWriteSpec } from './ws-rpc-specs.mjs';

const MAX_IDEMPOTENCY_ENTRIES = 2048;
export const ROLE_RANK = Object.freeze({ observe: 0, steer: 1, admin: 2 });
export const UI_STATE_WRITE_METHODS = new Set(['convo.project.state', 'codex.project.state']);
export const WRITE_METHODS = new Set([
  ...Array.from(REMOTE_WRITE_ACTIONS).filter((m) => m !== 'file.prepareUpload'),
  'convo.project.state',
]);

// Upload preparation is internal. Clients obtain upload access through file.uploadTicket.
export function isWsWriteMethod(method) {
  return WRITE_METHODS.has(method);
}

function isAmbiguousWriteError(errCode) {
  if (!errCode || errCode === 'uds_unauthorized') return false;
  return (
    errCode === 'outcome_unknown' ||
    errCode === 'uds_timeout' ||
    errCode === 'uds_disconnected' ||
    errCode === 'uds_not_connected' ||
    errCode === 'uds_closed' ||
    errCode === 'uds_error' ||
    errCode === 'cdp_timeout' ||
    errCode === 'eval_timeout' ||
    /timeout|uds_|deadline_exceeded|target[_ ]closed|socket[_ ]closed|websocket[_ ]closed|host[_ ]disconnected/i.test(errCode)
  );
}

export function createWsRpcRouter({
  remoteDir, auth, udsClient, inboxHistory = null, codexAdapter = null, audit, fileTickets, companionBridge, watchRefCounts,
  verifyClientDeviceLive, broadcastDelta = null, maxWritesPerMinute, maxConcurrentWrites, idempotencyTtlMs, now,
}) {
  const writeIdempotencyFile = path.join(remoteDir, 'write-idempotency.json');
  const inFlightWritesByDevice = new Map();
  const writeTimestampsByDevice = new Map();
  const lastRateLimitAuditByDevice = new Map();
  const idempotencyInFlight = new Map();
  const idempotencyCache = new Map();

  function pruneIdempotencyCache() {
    const ts = now();
    for (const [k, entry] of idempotencyCache.entries()) {
      if (!entry || typeof entry !== 'object' || ts >= Number(entry.expiresAt || 0)) {
        idempotencyCache.delete(k);
      }
    }
    while (idempotencyCache.size > MAX_IDEMPOTENCY_ENTRIES) {
      const oldest = idempotencyCache.keys().next().value;
      if (oldest === undefined) break;
      idempotencyCache.delete(oldest);
    }
  }

  function loadIdempotencyCache() {
    const saved = readJsonSafe(writeIdempotencyFile, null);
    const entries = saved && typeof saved === 'object' && saved.entries && typeof saved.entries === 'object' ? saved.entries : null;
    if (!entries) return;
    const ts = now();
    for (const [k, entry] of Object.entries(entries)) {
      if (entry && typeof entry === 'object' && ts < Number(entry.expiresAt || 0)) {
        idempotencyCache.set(k, entry);
      }
    }
    pruneIdempotencyCache();
  }

  function persistIdempotencyCache() {
    pruneIdempotencyCache();
    try {
      writeJsonAtomic(writeIdempotencyFile, { entries: Object.fromEntries(idempotencyCache.entries()) }, { mode: 0o600, dirMode: 0o700 });
    } catch {}
  }

  loadIdempotencyCache();

  function checkAndRecordWriteRate(deviceId, method = '') {
    if (UI_STATE_WRITE_METHODS.has(method)) return true;
    const ts = now();
    const cutoff = ts - 60_000;
    const prev = (writeTimestampsByDevice.get(deviceId) || []).filter((t) => t > cutoff);
    if (prev.length >= maxWritesPerMinute) {
      writeTimestampsByDevice.set(deviceId, prev);
      return false;
    }
    prev.push(ts);
    writeTimestampsByDevice.set(deviceId, prev);
    return true;
  }

  function auditRateLimitedWrite(deviceId, method, clientKey) {
    const ts = now();
    const lastAt = lastRateLimitAuditByDevice.get(deviceId) || 0;
    if (ts - lastAt >= 15_000) {
      lastRateLimitAuditByDevice.set(deviceId, ts);
      audit?.append('ws_write_rate_limited', { deviceId, method, clientKey });
    }
  }

  const codexRpcHandler = codexAdapter
    ? createCodexRpcHandler({
        codexAdapter,
        roleRank: ROLE_RANK,
        checkWriteGuard: (client, method, _params, dev) => {
          if (checkAndRecordWriteRate(dev?.deviceId, method)) return { ok: true };
          auditRateLimitedWrite(dev?.deviceId, method, client?.clientKey);
          return { ok: false, error: 'write_rate_limited' };
        },
        recordAudit: (ev, meta) => audit?.append(ev, meta),
        broadcastDelta,
      })
    : null;

  async function handleWriteRpc(client, reqId, method, params, liveDevice) {
    const deviceId = liveDevice.deviceId;
    const role = String(liveDevice.role || 'observe');
    if ((ROLE_RANK[role] ?? 0) < ROLE_RANK.steer) {
      if (!checkAndRecordWriteRate(deviceId, method)) {
        auditRateLimitedWrite(deviceId, method, client.clientKey);
        if (!client.closed) {
          client.sendJson({ type: 'res', reqId, ok: false, error: 'write_rate_limited' });
        }
        return;
      }
      audit?.append('ws_write_forbidden_role', {
        deviceId,
        role,
        method,
        clientKey: client.clientKey,
      });
      if (!client.closed) {
        client.sendJson({ type: 'res', reqId, ok: false, error: 'forbidden_role_observe' });
      }
      return;
    }

    const spec = validateAndBuildWriteSpec(method, params);
    if (!spec.ok) {
      if (!checkAndRecordWriteRate(deviceId, method)) {
        auditRateLimitedWrite(deviceId, method, client.clientKey);
        if (!client.closed) {
          client.sendJson({ type: 'res', reqId, ok: false, error: 'write_rate_limited' });
        }
        return;
      }
      if (!client.closed) {
        client.sendJson({ type: 'res', reqId, ok: false, error: spec.error });
      }
      return;
    }

    const cacheKey = spec.idempotencyKey ? `${deviceId}:${method}:${spec.idempotencyKey}` : '';
    if (cacheKey) {
      pruneIdempotencyCache();
      const cached = idempotencyCache.get(cacheKey);
      if (cached && now() < Number(cached.expiresAt || 0)) {
        if (!cached.payloadHash || cached.payloadHash !== spec.payloadHash) {
          if (!client.closed) {
            client.sendJson({ type: 'res', reqId, ok: false, error: 'idempotency_key_conflict' });
          }
          return;
        }
        if (!client.closed) {
          client.sendJson({
            type: 'res',
            reqId,
            ok: Boolean(cached.ok),
            ...(cached.ok ? { result: cached.result } : { error: cached.error }),
            replayed: true,
          });
        }
        return;
      }
      const existingFlight = idempotencyInFlight.get(cacheKey);
      if (existingFlight) {
        if (existingFlight.payloadHash !== spec.payloadHash) {
          if (!client.closed) {
            client.sendJson({ type: 'res', reqId, ok: false, error: 'idempotency_key_conflict' });
          }
          return;
        }
        const outcome = await existingFlight.promise;
        if (!client.closed) {
          client.sendJson({
            type: 'res',
            reqId,
            ok: Boolean(outcome.ok),
            ...(outcome.ok ? { result: outcome.result } : { error: outcome.error }),
            replayed: true,
          });
        }
        return;
      }
    }

    const isUi = UI_STATE_WRITE_METHODS.has(method);
    if (!isUi) {
      const currentInFlight = inFlightWritesByDevice.get(deviceId) || 0;
      if (currentInFlight >= maxConcurrentWrites) {
        if (!client.closed) {
          client.sendJson({ type: 'res', reqId, ok: false, error: 'too_many_concurrent_writes' });
        }
        return;
      }

      if (!checkAndRecordWriteRate(deviceId, method)) {
        auditRateLimitedWrite(deviceId, method, client.clientKey);
        if (!client.closed) {
          client.sendJson({ type: 'res', reqId, ok: false, error: 'write_rate_limited' });
        }
        return;
      }

      // Synchronously reserve concurrency slot and in-flight key BEFORE any await
      inFlightWritesByDevice.set(deviceId, currentInFlight + 1);
    }
    const execPromise = (async () => {
      try {
        if (
          method === 'convo.create' ||
          method === 'convo.send' ||
          method === 'convo.resume' ||
          method === 'convo.queue.update' ||
          method === 'convo.queue.sendNow' ||
          method === 'convo.queue.mergeSend'
        ) {
          const health = await udsClient.request('bridge.health', {}, { timeoutMs: 2000 }).catch(() => null);
          const stillLive = verifyClientDeviceLive(client);
          if (!stillLive) {
            return { ok: false, error: 'device_revoked' };
          }
          if ((ROLE_RANK[String(stillLive.role || 'observe')] ?? 0) < ROLE_RANK.steer) {
            return { ok: false, error: 'forbidden_role_observe' };
          }
          if (!health || isTurboPreset(health.globalPreset)) {
            if (spec.rpcParams.turboWriteConfirmed !== true) {
              audit?.append('ws_send_rejected_turbo', {
                deviceId,
                cascadeId: spec.cascadeId,
                method,
                globalPreset: health?.globalPreset ?? null,
              });
              return { ok: false, error: 'turbo_write_confirmation_required' };
            }
          }
        }

        const timeoutMs =
          method === 'convo.create' || method === 'convo.send' || method === 'convo.resume'
            ? 20_000
            : method === 'convo.approve'
              ? 18_000
              : method === 'models.select'
                ? 12_000
                : method === 'opus.dismiss'
                  ? 10_000
                  : 15_000;
        const result = await udsClient.request(method, spec.rpcParams, { timeoutMs, write: true });
        if (method === 'convo.approve' && result?.ok === true) inboxHistory?.agyAnswer(spec.rpcParams);
        audit?.append('remote_write', {
          deviceId,
          role,
          method,
          ...spec.auditMeta,
          ok: true,
        });
        const outcome = { ok: true, result };
        if (cacheKey) {
          idempotencyCache.set(cacheKey, {
            ...outcome,
            payloadHash: spec.payloadHash,
            createdAt: now(),
            expiresAt: now() + idempotencyTtlMs,
          });
          persistIdempotencyCache();
        }
        return outcome;
      } catch (err) {
        const errCode = String(err?.code || err?.message || 'uds_error');
        if (isAmbiguousWriteError(errCode)) {
          audit?.append('remote_write', {
            deviceId,
            role,
            method,
            ...spec.auditMeta,
            ok: false,
            error: 'outcome_unknown',
            originalError: errCode,
          });
          const outcome = { ok: false, error: 'outcome_unknown' };
          if (cacheKey) {
            idempotencyCache.set(cacheKey, {
              ...outcome,
              payloadHash: spec.payloadHash,
              createdAt: now(),
              expiresAt: now() + idempotencyTtlMs,
            });
            persistIdempotencyCache();
          }
          return outcome;
        }

        audit?.append('remote_write', {
          deviceId,
          role,
          method,
          ...spec.auditMeta,
          ok: false,
          error: errCode,
        });
        const outcome = { ok: false, error: errCode };
        const deterministicFailure =
          errCode === 'waiting_step_mismatch' ||
          errCode === 'unsupported_interaction_case' ||
          errCode === 'resume_state_changed';
        if (cacheKey && deterministicFailure) {
          idempotencyCache.set(cacheKey, {
            ...outcome,
            payloadHash: spec.payloadHash,
            createdAt: now(),
            expiresAt: now() + idempotencyTtlMs,
          });
          persistIdempotencyCache();
        }
        return outcome;
      }
    })().finally(() => {
      if (!isUi) {
        const cur = inFlightWritesByDevice.get(deviceId) || 1;
        if (cur <= 1) inFlightWritesByDevice.delete(deviceId);
        else inFlightWritesByDevice.set(deviceId, cur - 1);
      }
      if (cacheKey) idempotencyInFlight.delete(cacheKey);
    });

    if (cacheKey) {
      idempotencyInFlight.set(cacheKey, { promise: execPromise, payloadHash: spec.payloadHash });
    }

    const outcome = await execPromise;
    if (!client.closed) {
      client.sendJson({
        type: 'res',
        reqId,
        ok: Boolean(outcome.ok),
        ...(outcome.ok ? { result: outcome.result } : { error: outcome.error }),
      });
    }
  }

  async function handleAuthenticatedMessage(client, msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      client.sendJson({ type: 'error', error: 'invalid_message_json' });
      return;
    }

    if (msg.type === 'ping') {
      client.markAlive();
      client.sendJson({ type: 'pong', ts: typeof msg.ts === 'number' && Number.isFinite(msg.ts) ? msg.ts : now() });
      return;
    }

    if (msg.type === 'pong') {
      client.markAlive();
      return;
    }

    // Re-check both revocation and live role demotion before processing any RPC request
    const liveDevice = verifyClientDeviceLive(client);
    if (!liveDevice) {
      return;
    }

    if (msg.type === 'companion.res' && companionBridge && client.companionCapable) {
      companionBridge.handleClientResponse(client, msg);
      return;
    }

    if (msg.type !== 'req') {
      client.sendJson({ type: 'error', error: 'unsupported_message_type' });
      return;
    }

    const reqId = msg.reqId;
    if (reqId === undefined || reqId === null || (typeof reqId !== 'string' && typeof reqId !== 'number')) {
      client.sendJson({ type: 'error', error: 'missing_req_id' });
      return;
    }

    const method = typeof msg.method === 'string' ? msg.method.trim() : '';
    const params = msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params) ? msg.params : {};

    if (client.watcherOnly) {
      client.sendJson({ type: 'res', reqId, ok: false, error: 'watcher_read_only' });
      return;
    }

    if (method === 'inbox.history.list' || method === 'inbox.history.clear') {
      const { engine, projectId = '', before = null } = params;
      const reject = (error) => client.sendJson({ type: 'res', reqId, ok: false, error });
      if (!inboxHistory) return reject('inbox_history_unavailable');
      if (!['agy', 'codex'].includes(engine) || typeof projectId !== 'string' || projectId.length > 128 ||
          (engine === 'codex' && projectId) || (before !== null && (!Number.isSafeInteger(before?.handledAt) ||
            typeof before.id !== 'string' || !/^[a-f0-9]{64}$/.test(before.id)))) return reject('invalid_history_scope');
      const writable = (ROLE_RANK[liveDevice.role] ?? 0) >= ROLE_RANK.steer;
      try {
        if (method === 'inbox.history.clear') {
          if (!writable) return reject('forbidden_role_observe');
          if (params.confirm !== true || before) return reject('confirmation_required');
          if (!checkAndRecordWriteRate(liveDevice.deviceId, method)) return reject('write_rate_limited');
          inboxHistory.clear(engine, projectId);
          audit?.append('inbox_history_cleared', { deviceId: liveDevice.deviceId, engine, projectScoped: Boolean(projectId) });
        }
        const result = inboxHistory.page(engine, { projectId, before });
        (client.historyEngines ??= new Set()).add(engine);
        if (!writable) for (const item of result.items) item.outcome = '';
        client.sendJson({ type: 'res', reqId, ok: true, result });
      } catch { return reject('inbox_history_unavailable'); }
      return;
    }

    if (method === 'watcher.bind') {
      if (typeof auth.bindWatcherKey !== 'function') {
        client.sendJson({ type: 'res', reqId, ok: false, error: 'watcher_bind_unsupported' });
        return;
      }
      const bindRes = await auth.bindWatcherKey(liveDevice.deviceId, params.publicKeyJwk);
      client.sendJson({
        type: 'res',
        reqId,
        ok: Boolean(bindRes?.ok),
        ...(bindRes?.ok ? { result: { bound: true } } : { error: bindRes?.error || 'watcher_bind_failed' }),
      });
      return;
    }

    if (isCodexMethod(method)) {
      if (!codexRpcHandler) {
        client.sendJson({ type: 'res', reqId, ok: false, error: 'codex_disabled' });
        return;
      }
      const out = await codexRpcHandler.handle(method, params, { client, device: liveDevice });
      if (out?.ok && method === 'codex.inbox.list') inboxHistory?.codex(out.result?.items);
      if (!client.closed) {
        client.sendJson({
          type: 'res',
          reqId,
          ok: Boolean(out?.ok),
          ...(out?.ok
            ? { result: out.result }
            : { error: out?.error || 'codex_error', ...(out?.detail !== undefined ? { detail: out.detail } : {}) }),
        });
      }
      return;
    }

    if (isWsWriteMethod(method)) {
      await handleWriteRpc(client, reqId, method, params, liveDevice);
      return;
    }

    if (!READ_METHODS.has(method)) {
      audit?.append('ws_forbidden_method', {
        deviceId: client.device?.deviceId,
        method,
        clientKey: client.clientKey,
      });
      client.sendJson({
        type: 'res',
        reqId,
        ok: false,
        error: 'method_not_supported',
      });
      return;
    }

    const readSpec = READ_PASSTHROUGH_SPECS[method];
    if (readSpec) {
      if (readSpec.minRole && (ROLE_RANK[liveDevice.role] ?? 0) < (ROLE_RANK[readSpec.minRole] ?? 0)) {
        client.sendJson({ type: 'res', reqId, ok: false, error: 'forbidden_role_observe' });
        return;
      }
      const built = readSpec.build(params);
      if (built.error) {
        client.sendJson({ type: 'res', reqId, ok: false, error: built.error });
        return;
      }
      try {
        const result = await udsClient.request(method, built.params, { timeoutMs: readSpec.timeoutMs });
        if (method === 'studio.inbox') inboxHistory?.agySnapshot(result, built.params?.projectId);
        if (!client.closed) client.sendJson({ type: 'res', reqId, ok: true, result });
      } catch (err) {
        if (!client.closed) {
          client.sendJson({ type: 'res', reqId, ok: false, error: err?.code || err?.message || 'uds_error' });
        }
      }
      return;
    }

    if (method === 'file.downloadTicket' || method === 'file.uploadTicket') {
      if (!fileTickets) {
        client.sendJson({ type: 'res', reqId, ok: false, error: 'file_transfer_unavailable' });
        return;
      }
      const isUpload = method === 'file.uploadTicket';
      if (isUpload) {
        if ((ROLE_RANK[liveDevice.role] ?? 0) < ROLE_RANK.steer) {
          client.sendJson({ type: 'res', reqId, ok: false, error: 'forbidden_role_observe' });
          return;
        }
        if (!checkAndRecordWriteRate(liveDevice.deviceId, method)) {
          auditRateLimitedWrite(liveDevice.deviceId, method, client.clientKey);
          client.sendJson({ type: 'res', reqId, ok: false, error: 'write_rate_limited' });
          return;
        }
      }
      if (typeof fileTickets.countForDevice === 'function' && fileTickets.countForDevice(liveDevice.deviceId) >= MAX_TICKETS_PER_DEVICE) {
        client.sendJson({ type: 'res', reqId, ok: false, error: 'too_many_file_tickets' });
        return;
      }
      const isCodexFile = params.provider === 'codex';
      const cid = typeof params.cascadeId === 'string'
        ? params.cascadeId.trim()
        : (typeof params.threadId === 'string' ? params.threadId.trim() : '');
      if (isCodexFile) {
        if (!codexAdapter) {
          client.sendJson({ type: 'res', reqId, ok: false, error: 'codex_disabled' });
          return;
        }
        if ((isUpload && !CODEX_ID_RE.test(cid)) || (cid && !CODEX_ID_RE.test(cid))) {
          client.sendJson({ type: 'res', reqId, ok: false, error: 'invalid_thread_id' });
          return;
        }
      } else if ((isUpload && !UUID_RE.test(cid)) || (cid && !UUID_RE.test(cid))) {
        client.sendJson({ type: 'res', reqId, ok: false, error: 'invalid_cascade_id' });
        return;
      }
      try {
        if (isUpload) {
          const fileName = typeof params.fileName === 'string' ? params.fileName.trim().slice(0, 180) : '';
          const mimeType = typeof params.mimeType === 'string' ? params.mimeType.trim().slice(0, 128) : '';
          const sizeBytes = Number(params.sizeBytes);
          const prep = isCodexFile
            ? await codexAdapter.prepareUploadPath({ threadId: cid, fileName, mimeType, sizeBytes })
            : await udsClient.request(
                'file.prepareUpload',
                { cascadeId: cid, fileName, mimeType, sizeBytes },
                { timeoutMs: 6500, write: true }
              );
          const ticket = fileTickets.issue('upload', { ...prep, deviceId: liveDevice.deviceId }, 120_000);
          if (!ticket) {
            if (!client.closed) client.sendJson({ type: 'res', reqId, ok: false, error: 'too_many_file_tickets' });
            return;
          }
          if (!client.closed) {
            client.sendJson({
              type: 'res',
              reqId,
              ok: true,
              result: { ok: true, ticket, url: `/api/files/upload?ticket=${encodeURIComponent(ticket)}`, fileName: prep.fileName, mimeType: prep.mimeType, maxBytes: prep.maxBytes },
            });
          }
        } else {
          const filePath = typeof params.filePath === 'string' ? params.filePath.trim() : '';
          if (!filePath || filePath.length > 1024 || filePath.includes('\0')) {
            client.sendJson({ type: 'res', reqId, ok: false, error: 'invalid_file_path' });
            return;
          }
          const inline = Boolean(params.inline);
          const resolved = isCodexFile
            ? await codexAdapter.resolveDownloadPath({ threadId: cid, filePath, role: liveDevice.role, inline })
            : await udsClient.request('file.resolveDownload', { ...(cid ? { cascadeId: cid } : {}), filePath }, { timeoutMs: 6500 });
          if ((ROLE_RANK[liveDevice.role] ?? 0) < ROLE_RANK.steer && resolved?.scope !== 'brain' && resolved?.scope !== 'media') {
            if (!client.closed) client.sendJson({ type: 'res', reqId, ok: false, error: 'forbidden_role_observe' });
            return;
          }
          const provider = isCodexFile ? 'codex' : 'agy';
          const maxBytes = getDownloadLimitBytes(provider, inline);
          if (resolved.bytes > maxBytes) {
            if (!client.closed) client.sendJson({ type: 'res', reqId, ok: false, error: 'file_too_large' });
            return;
          }
          const ticket = fileTickets.issue('download', { ...resolved, provider, inline, maxBytes, deviceId: liveDevice.deviceId }, 60_000);
          if (!ticket) {
            if (!client.closed) client.sendJson({ type: 'res', reqId, ok: false, error: 'too_many_file_tickets' });
            return;
          }
          if (!client.closed) {
            client.sendJson({
              type: 'res',
              reqId,
              ok: true,
              result: { ok: true, ticket, url: `/api/files/download?ticket=${encodeURIComponent(ticket)}${inline ? '&inline=1' : ''}`, fileName: resolved.fileName, mimeType: resolved.mimeType, bytes: resolved.bytes },
            });
          }
        }
      } catch (err) {
        if (!client.closed) {
          client.sendJson({ type: 'res', reqId, ok: false, error: err?.code || err?.message || 'uds_error' });
        }
      }
      return;
    }

    if (method === 'convo.list') {
      try {
        const result = await udsClient.request('convo.list', {
          includeSubagents: Boolean(params.includeSubagents),
        });
        if (result?.source === 'cdp') inboxHistory?.agyConversations(result.conversations);
        if (!client.closed) client.sendJson({ type: 'res', reqId, ok: true, result });
      } catch (err) {
        if (!client.closed) {
          client.sendJson({ type: 'res', reqId, ok: false, error: err?.code || err?.message || 'uds_error' });
        }
      }
      return;
    }

    if (method === 'convo.snapshot') {
      const cascadeId = typeof params.cascadeId === 'string' ? params.cascadeId.trim() : '';
      if (!UUID_RE.test(cascadeId)) {
        client.sendJson({ type: 'res', reqId, ok: false, error: 'invalid_cascade_id' });
        return;
      }
      const reqParams = { cascadeId };
      if (Number.isInteger(params.beforeIdx) && params.beforeIdx >= 0) {
        reqParams.beforeIdx = params.beforeIdx;
      }
      if (Number.isInteger(params.limit) && params.limit >= 10 && params.limit <= 200) {
        reqParams.limit = params.limit;
      }
      try {
        const result = await udsClient.request('convo.snapshot', reqParams);
        if (result?.source === 'cdp') inboxHistory?.agyConversations([{ id: cascadeId, waitingSteps: result.waitingSteps }]);
        if (!client.closed) client.sendJson({ type: 'res', reqId, ok: true, result });
      } catch (err) {
        if (!client.closed) {
          client.sendJson({ type: 'res', reqId, ok: false, error: err?.code || err?.message || 'uds_error' });
        }
      }
      return;
    }

    if (method === 'convo.resumeState') {
      const cascadeId = typeof params.cascadeId === 'string' ? params.cascadeId.trim() : '';
      if (!UUID_RE.test(cascadeId)) {
        client.sendJson({ type: 'res', reqId, ok: false, error: 'invalid_cascade_id' });
        return;
      }
      try {
        const result = await udsClient.request('convo.resumeState', { cascadeId }, { timeoutMs: 6500 });
        if (!client.closed) client.sendJson({ type: 'res', reqId, ok: true, result });
      } catch (err) {
        if (!client.closed) {
          client.sendJson({ type: 'res', reqId, ok: false, error: err?.code || err?.message || 'uds_error' });
        }
      }
      return;
    }

    if (method === 'studio.overview') {
      const rawCid = typeof params.cascadeId === 'string' ? params.cascadeId.trim() : '';
      if (rawCid && !UUID_RE.test(rawCid)) {
        client.sendJson({ type: 'res', reqId, ok: false, error: 'invalid_cascade_id' });
        return;
      }
      try {
        const result = await udsClient.request(
          'studio.overview',
          { ...(rawCid ? { cascadeId: rawCid } : {}), ...(params.force ? { force: true } : {}) },
          { timeoutMs: 8500 }
        );
        if (!client.closed) client.sendJson({ type: 'res', reqId, ok: true, result });
      } catch (err) {
        if (!client.closed) {
          client.sendJson({ type: 'res', reqId, ok: false, error: err?.code || err?.message || 'uds_error' });
        }
      }
      return;
    }

    if (method === 'models.list') {
      const rawCid = typeof params.cascadeId === 'string' ? params.cascadeId.trim() : '';
      if (rawCid && !UUID_RE.test(rawCid)) {
        client.sendJson({ type: 'res', reqId, ok: false, error: 'invalid_cascade_id' });
        return;
      }
      try {
        const result = await udsClient.request(
          'models.list',
          rawCid ? { cascadeId: rawCid } : {},
          { timeoutMs: 6500 }
        );
        if (!client.closed) client.sendJson({ type: 'res', reqId, ok: true, result });
      } catch (err) {
        if (!client.closed) {
          client.sendJson({ type: 'res', reqId, ok: false, error: err?.code || err?.message || 'uds_error' });
        }
      }
      return;
    }

    if (method === 'convo.watch') {
      const cascadeId = typeof params.cascadeId === 'string' ? params.cascadeId.trim() : '';
      if (!UUID_RE.test(cascadeId) || typeof params.watch !== 'boolean') {
        client.sendJson({ type: 'res', reqId, ok: false, error: 'invalid_watch_params' });
        return;
      }

      if (params.watch) {
        if (client.closed || client.socketDestroyed()) return;
        try {
          const result = await udsClient.request('convo.watch', { cascadeId, watch: true });
          // Guard disconnect during async UDS request to prevent orphaned watch on daemon
          if (client.closed || client.socketDestroyed()) {
            if ((watchRefCounts.get(cascadeId) || 0) === 0) {
              udsClient.request('convo.watch', { cascadeId, watch: false }).catch(() => {});
            }
            return;
          }
          if (!client.watchedCids.has(cascadeId)) {
            client.watchedCids.add(cascadeId);
            watchRefCounts.set(cascadeId, (watchRefCounts.get(cascadeId) || 0) + 1);
          }
          client.sendJson({ type: 'res', reqId, ok: true, result });
        } catch (err) {
          if (!client.closed) {
            client.sendJson({ type: 'res', reqId, ok: false, error: err?.code || err?.message || 'uds_error' });
          }
        }
      } else {
        const hadWatch = client.watchedCids.delete(cascadeId);
        let shouldForwardUnwatch = false;
        if (hadWatch) {
          const nextCount = (watchRefCounts.get(cascadeId) || 1) - 1;
          if (nextCount <= 0) {
            watchRefCounts.delete(cascadeId);
            shouldForwardUnwatch = true;
          } else {
            watchRefCounts.set(cascadeId, nextCount);
          }
        } else if (!watchRefCounts.has(cascadeId)) {
          shouldForwardUnwatch = true;
        }

        if (shouldForwardUnwatch) {
          try {
            const result = await udsClient.request('convo.watch', { cascadeId, watch: false });
            if (!client.closed) client.sendJson({ type: 'res', reqId, ok: true, result });
          } catch (err) {
            if (!client.closed) {
              client.sendJson({ type: 'res', reqId, ok: false, error: err?.code || err?.message || 'uds_error' });
            }
          }
        } else {
          client.sendJson({
            type: 'res',
            reqId,
            ok: true,
            result: { ok: true, watching: false, activeStreams: watchRefCounts.size },
          });
        }
      }
    }
  }

  handleAuthenticatedMessage.close = () => {
    codexRpcHandler?.close?.();
  };

  return handleAuthenticatedMessage;
}
