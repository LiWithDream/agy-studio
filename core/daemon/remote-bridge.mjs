import { rpcError } from './rpc/errors.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { DatabaseSync, REPO_ROOT, runtimeState } from './env.mjs';
import { getActiveConfig } from './prefs-bundle.mjs';
import {
  evalOnHost, getConfirmedHostEntries, invokeTapOnHost as invokeTapOnHostShared,
  pickPrimaryHostEntry,
  resolveHostForCascade as resolveHostForCascadeShared, resolvePrimaryHostEntry,
} from './host-tap.mjs';
import { isPathInsideDir } from './projects.mjs';
import { isWindowsNamedPipe } from '../../remote/shared/fs-paths.mjs';
import {
  DEFAULT_REMOTE_CONFIG, applySnapshotByteBudget, computeWaitingStepHash, enrichSnapshotToolArgsFromDisk, ensureRemoteDir,
  extractLatestStepPlanFromDisk, extractLatestStepPlanFromStepsList, extractPendingArtifactsFromDisk,
  extractPendingArtifactsFromStepsList, normalizeWaitingStepsWithSha, readConversationListFromDisk,
  readConversationSnapshotFromDisk, readDiskGlobalPreset, readPinnedConversationSetFromDisk,
  resolveRemotePaths
} from './remote/disk-fallback.mjs';
import {
  reclaimOrphanGateway, reconcileGatewayProcess, stopGatewayChildGracefully,
  stopGatewayChildSync
} from './remote/gateway-supervisor.mjs';
import {
  AUTOMATION_TASK_ID_RE, MAX_AUTOMATION_PREVIEW_BYTES, MAX_AUTOMATION_PREVIEW_REMOTE_FPS,
  MCP_JOB_WRITES, REMOTE_WRITE_ACTIONS, formatAutomationPreviewPayload,
  isAutomationPriorityStopMethod, projectSidebarPatch, parseRemoteConversationRef, isReadOnlyRemoteEntry,
} from '../../remote/shared/protocol.mjs';
import { sanitizeRemoteConversationsInput } from './services/inbox-format.mjs';
import { getDefaultAutomationBroker } from './services/automation/index.mjs';
import { handleCodexMcpJobsInterrupt, handleCodexMcpJobsList, handleCodexMcpJobsSteer } from './services/codex-mcp-jobs.mjs';
import { createConversationHandlers, requireCascadeId } from './remote/conversation-handlers.mjs';
import {
  getRemoteConversationReceipt, getRemoteDecisionInbox, handleRemoteOpusDismiss, getRemoteResumeState,
} from './remote/studio-bridge.mjs';
import { listConversationArtifacts, readConversationArtifact } from './remote/artifacts-bridge.mjs';
import {
  createHostProject, listHostDirectories, prepareUploadTarget, readNativeProjectsList, resolveDownloadableFile,
} from './remote/files-bridge.mjs';
import { getRemoteGitDiff, getRemoteProjectGitStatus } from './remote/git-bridge.mjs';
import { createTunnelWatchdog } from './remote/tunnel-watchdog.mjs';

export {
  DEFAULT_REMOTE_CONFIG, computeWaitingStepHash, readConversationListFromDisk, readConversationSnapshotFromDisk,
  readDiskGlobalPreset, readPinnedConversationSetFromDisk,
  resolveRemotePaths
};

const MAX_ACTIVE_STREAMS = 3, MAX_UDS_LINE_BYTES = 8 * 1024 * 1024;
import { createTapLeaseController as createLease, DEFAULT_TAP_HEALTHY_LEASE_MS, TAP_RETRY_BACKOFF_STEPS_MS }
  from '../../remote/gateway/tap-lease.mjs';
export { DEFAULT_TAP_HEALTHY_LEASE_MS };
const TAP_INVOKE_METHODS = new Set(['convo.owns', 'convo.create', 'convo.send', 'convo.queue.update', 'convo.queue.delete', 'convo.queue.reorder', 'convo.queue.sendNow', 'convo.queue.mergeSend', 'convo.approve', 'convo.cancel', 'convo.compact', 'convo.annotate', 'convo.project.state', 'models.list', 'models.select']);

let bridgeState = null, bridgeSequence = 0;

async function invokeTapOnHost(entry, method, payload, timeoutMs = 8000) {
  return invokeTapOnHostShared(entry, method, payload, timeoutMs, { tapMethods: TAP_INVOKE_METHODS });
}

async function resolveHostForCascade(cascadeId) { return resolveHostForCascadeShared(cascadeId, { tapMethods: TAP_INVOKE_METHODS }); }

const handlers = createConversationHandlers({ getBridgeState: () => bridgeState, invokeTapOnHost, resolveHostForCascade });

function verifyUdsWriteToken(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) return false;
  const a = Buffer.from(provided, 'utf8'), b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export async function probeRemoteCapabilities({ bypassCache = false } = {}) {
  const hosts = getConfirmedHostEntries(), primary = await resolvePrimaryHostEntry({ maxCacheAgeMs: bypassCache ? 0 : 4000 });
  const diskPreset = readDiskGlobalPreset(), state = bridgeState;
  const cap = primary?._remoteCap, live = cap && typeof cap === 'object';
  const keys = ['reduxSummaries', 'agentStream', 'sendMessage', 'createConversation', 'cancel',
    'approval', 'compact', 'modelSelect', 'imageAttachments'];
  return {
    ok: true, hostAttached: Boolean(live || hosts.length), hostCount: hosts.length,
    capabilities: {
      ...Object.fromEntries(keys.map(key => [key, Boolean(live && cap.capabilities?.[key])])),
      resume: true, diskRead: Boolean(DatabaseSync),
    },
    agVersion: live ? cap.agVersion || null : null, globalPreset: live ? cap.globalPreset ?? null : diskPreset,
    tapActive: live ? Boolean((!state || state.tapActive) && cap.tapActive) : Boolean(state?.tapDesiredActive ?? state?.tapActive),
    activeStreams: state ? [...state.watchedStreams.keys()] : (live && cap.activeStreams) || [],
    ...(live && Array.isArray(cap.slashCommands) ? { slashCommands: cap.slashCommands } : {}),
  };
}

function broadcastTapEvent(kind, data) {
  if (!bridgeState) return;
  const line = `${JSON.stringify({
    event: 'tap',
    payload: { kind, ts: Date.now(), data }
  })}\n`;
  for (const client of bridgeState.clients.keys()) {
    if (!client.destroyed && client.writable) {
      try { client.write(line); } catch {}
    }
  }
}

export function createTapLeaseController(options = {}) {
  return createLease({ getConfirmedHosts: getConfirmedHostEntries, resolvePrimaryHost: resolvePrimaryHostEntry, evalOnHost, ...options });
}

async function setTapActive(active, opts = {}) {
  if (!bridgeState?.tapController) return { ok: false, active: false };
  return bridgeState.tapController.setDesiredActive(Boolean(active), opts);
}

// Reserve malformed rc~ identifiers too. They must never enter the legacy list.
const localId = id => typeof id === 'string' && !/^rc~/i.test(id.trim());
const localSummary = row => localId(row?.id) && !isReadOnlyRemoteEntry(row);

function localParentIndex(index) {
  return Object.fromEntries(Object.entries(index).filter(([id]) => localId(id))
    .map(([id, children]) => [id, Array.isArray(children) ? children.filter(localId) : []]));
}

export function partitionTapSummaries(rows) {
  const conversations = [], remote = [];
  for (const row of rows) {
    if (parseRemoteConversationRef(row?.id)) {
      remote.push(row);
      continue;
    }
    if (!localSummary(row)) continue;
    const c = { ...row };
    if (c.parentConversationId && !localId(c.parentConversationId)) c.parentConversationId = '';
    for (const key of ['waitingSubagents', 'runningSubagents']) {
      if (Array.isArray(c[key])) c[key] = c[key].filter(localSummary);
    }
    conversations.push(c);
  }
  return { conversations, remoteConversations: sanitizeRemoteConversationsInput(remote) };
}

async function handleConvoList(params = {}) {
  const includeSubagents = Boolean(params?.includeSubagents), primary = await resolvePrimaryHostEntry();
  if (primary) {
    const r = await evalOnHost(
      primary,
      `window.__agRemoteTap ? window.__agRemoteTap.listSummaries(${JSON.stringify({ includeSubagents })}) : null`,
      4500
    );
    if (r.ok && r.value?.ok && Array.isArray(r.value.conversations)) {
      const { conversations: local, remoteConversations } = partitionTapSummaries(r.value.conversations);
      const hasTapPinned = local.some((c) => typeof c?.pinned === 'boolean');
      const diskPinnedSet = hasTapPinned || !local.length ? null : readPinnedConversationSetFromDisk();
      const conversations = local.map((c) => {
        const cid = String(c.id || ''), pinned = hasTapPinned ? Boolean(c.pinned) : Boolean(diskPinnedSet?.has(cid));
        return {
          id: cid, title: String(c.title || ''), summary: String(c.summary || ''), status: String(c.status || 'IDLE'),
          ...(typeof c.turnActive === 'boolean' ? { turnActive: c.turnActive } : {}),
          ...(typeof c.backgroundRunning === 'boolean' ? { backgroundRunning: c.backgroundRunning } : {}),
          stepCount: Number(c.stepCount || 0), lastModifiedTime: String(c.lastModifiedTime || ''),
          projectId: String(c.projectId || ''), ...(c.projectName ? { projectName: String(c.projectName) } : {}),
          parentConversationId: String(c.parentConversationId || ''), pinned,
          ...(Number.isInteger(c.pinnedOrder) ? { pinnedOrder: c.pinnedOrder } : {}),
          waitingSteps: normalizeWaitingStepsWithSha(cid, c.waitingSteps),
          ...(Array.isArray(c.waitingSubagents) && c.waitingSubagents.length > 0
            ? {
                waitingSubagents: c.waitingSubagents.map((sub) => ({
                  id: String(sub.id || ''), title: String(sub.title || ''),
                  waitingSteps: normalizeWaitingStepsWithSha(sub.id, sub.waitingSteps)
                }))
              }
            : {}),
          ...(Array.isArray(c.runningSubagents) && c.runningSubagents.length > 0
            ? {
                runningSubagents: c.runningSubagents.map((sub) => ({
                  id: String(sub.id || ''), title: String(sub.title || ''), status: String(sub.status || 'RUNNING'),
                  stepCount: Number(sub.stepCount || 0)
                }))
              }
            : {})
        };
      });
      const mergedProjects = mergeDiskProjects(r.value.projects);
      return {
        source: 'cdp', globalPreset: r.value.globalPreset ?? readDiskGlobalPreset(), conversations,
        ...(remoteConversations.length ? { remoteConversations } : {}),
        ...(mergedProjects.length > 0 ? { projects: mergedProjects } : {}),
        ...(r.value.sidebarCap && typeof r.value.sidebarCap === 'object' ? { sidebarCap: r.value.sidebarCap } : {}),
        ...(r.value.projectSortMode ? { projectSortMode: String(r.value.projectSortMode) } : {}),
        ...(r.value.byParent ? { byParent: localParentIndex(r.value.byParent) } : {})
      };
    }
  }
  const diskRes = readConversationListFromDisk({ includeSubagents }), diskProjects = mergeDiskProjects(diskRes?.projects);
  return diskProjects.length > 0 ? { ...diskRes, projects: diskProjects } : diskRes;
}

function mergeDiskProjects(liveProjects) {
  const diskList = readNativeProjectsList(bridgeState?.studioOpts || {});
  const diskById = new Map(diskList.filter((p) => p?.id).map((p) => [p.id, p]));
  const out = [], seen = new Set();
  for (const raw of Array.isArray(liveProjects) ? liveProjects : []) {
    if (!raw || typeof raw !== 'object') continue;
    const id = String(raw.id || '').trim();
    if (id) seen.add(id);
    const diskHit = id ? diskById.get(id) : null;
    const dir = String(raw.rootPath || raw.shortPath || diskHit?.folderPath || '').trim();
    out.push(dir ? { ...raw, rootPath: raw.rootPath || dir, shortPath: raw.shortPath || dir } : raw);
  }
  for (const p of diskList) {
    if (!p?.id || seen.has(p.id)) continue;
    seen.add(p.id);
    const dir = String(p.folderPath || '').trim();
    out.push({ id: p.id, name: p.name, ...(dir ? { rootPath: dir, shortPath: dir } : {}) });
  }
  return out;
}

function attachSnapshotResumeState(snap, cascadeId, status, liveWaiting) {
  snap.cascadeId = cascadeId;
  snap.resumeState = getRemoteResumeState(cascadeId, {
    liveBusy: /RUNNING|BUSY|CANCEL/i.test(String(status || '')), liveWaiting: Boolean(liveWaiting),
    ...(bridgeState?.conversationsDir ? { conversationsDir: bridgeState.conversationsDir } : {}),
  });
  return snap;
}

async function handleConvoSnapshot(params = {}) {
  const cascadeId = requireCascadeId(params);
  const rawBefore = params?.beforeIdx;
  const beforeIdx =
    rawBefore !== undefined && rawBefore !== null && Number.isInteger(Number(rawBefore)) && Number(rawBefore) >= 0 ? Number(rawBefore) : null;
  const rawLimit = params?.limit;
  const limit =
    rawLimit !== undefined && rawLimit !== null && Number.isInteger(Number(rawLimit)) && Number(rawLimit) > 0
      ? Math.max(20, Math.min(200, Number(rawLimit)))
      : null;
  // Fast path A: historical pagination (`beforeIdx !== null`) reads immutable steps directly from SQLite (~10ms vs full CDP deserialize).
  if (beforeIdx !== null && beforeIdx > 0) {
    const diskPage = readConversationSnapshotFromDisk(cascadeId, { beforeIdx, ...(limit ? { limit } : {}) });
    if (
      diskPage && diskPage.ok !== false && Array.isArray(diskPage.steps) && diskPage.steps.length > 0 &&
      diskPage.steps[diskPage.steps.length - 1]?.idx === beforeIdx - 1
    ) {
      diskPage.cascadeId = cascadeId;
      return diskPage;
    }
  }
  const primary = await resolvePrimaryHostEntry();
  if (primary) {
    // Fast path B: conversations whose SQLite DB is already caught up with host summary `stepCount`
    // (both idle/cold AND caught-up running turns without active text streaming or waiting approvals)
    // can be served via SQLite tail query (~15ms) instead of full-trajectory CDP deserialization (~900ms+).
    if (beforeIdx === null) {
      const metaRes = await evalOnHost(
        primary,
        `window.__agRemoteTap && typeof window.__agRemoteTap.getSummaryMeta === 'function' ? window.__agRemoteTap.getSummaryMeta(${JSON.stringify(cascadeId)}) : null`,
        1500
      );
      const meta = metaRes.ok && metaRes.value?.ok ? metaRes.value : null;
      const canUseDiskFastPath =
        meta && meta.status !== 'WAITING' &&
        !meta.hasStreaming && (!Array.isArray(meta.waitingSteps) || meta.waitingSteps.length === 0) &&
        Number(meta.stepCount || 0) > 0;
      if (canUseDiskFastPath) {
        const diskSnap = readConversationSnapshotFromDisk(cascadeId, limit ? { limit } : {});
        if (
          diskSnap && diskSnap.ok !== false && Array.isArray(diskSnap.steps) && diskSnap.steps.length > 0 &&
          Number(diskSnap.totalSteps || 0) >= Number(meta.stepCount || 0)
        ) {
          const mergedStatus = String(meta.status || diskSnap.status || 'IDLE');
          diskSnap.status = mergedStatus;
          diskSnap.turnActive = Boolean(meta.turnActive);
          diskSnap.backgroundRunning = Boolean(meta.backgroundRunning || diskSnap.backgroundRunning);
          diskSnap.waitingSteps = [];
          if (Array.isArray(meta.queuedMessages)) diskSnap.queuedMessages = meta.queuedMessages;
          return attachSnapshotResumeState(diskSnap, cascadeId, mergedStatus, false);
        }
      }
    }
    const tapOpts = { ...(beforeIdx !== null ? { beforeIdx } : {}), ...(limit !== null ? { limit } : {}) };
    const r = await evalOnHost(
      primary,
      `window.__agRemoteTap ? window.__agRemoteTap.getSnapshot(${JSON.stringify(cascadeId)}, ${JSON.stringify(tapOpts)}) : null`,
      6000
    );
    if (r.ok && r.value?.ok && Array.isArray(r.value.steps)) {
      const snapStatus = String(r.value.status || 'IDLE');
      const waitingSteps = normalizeWaitingStepsWithSha(cascadeId, r.value.waitingSteps);
      const enrichedSteps = enrichSnapshotToolArgsFromDisk(cascadeId, r.value.steps);
      const rawActiveIndices = Array.isArray(r.value.activeStepIndices)
        ? r.value.activeStepIndices.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0).slice(-64)
        : null;
      const enrichedOlderActive =
        Array.isArray(r.value.activeOlderTasks) && r.value.activeOlderTasks.length > 0
          ? enrichSnapshotToolArgsFromDisk(cascadeId, r.value.activeOlderTasks.slice(-16))
          : [];
      let latestStepPlan =
        r.value.latestStepPlan && Array.isArray(r.value.latestStepPlan.items) && r.value.latestStepPlan.items.length > 0
          ? r.value.latestStepPlan
          : extractLatestStepPlanFromStepsList(enrichedSteps);
      if (beforeIdx === null && !latestStepPlan && (Boolean(r.value.hasMore) || enrichedSteps.length > 0)) {
        latestStepPlan = extractLatestStepPlanFromDisk(cascadeId);
      }
      let pendingArtifacts = beforeIdx === null ? extractPendingArtifactsFromStepsList(enrichedSteps, cascadeId) : [];
      if (beforeIdx === null && pendingArtifacts.length === 0) pendingArtifacts = extractPendingArtifactsFromDisk(cascadeId);
      const snap = applySnapshotByteBudget({
        cascadeId, source: 'cdp', status: snapStatus,
        ...(typeof r.value.turnActive === 'boolean' ? { turnActive: r.value.turnActive } : {}),
        ...(typeof r.value.backgroundRunning === 'boolean' ? { backgroundRunning: r.value.backgroundRunning } : {}),
        steps: enrichedSteps,
        ...(Number.isInteger(r.value.totalSteps) && r.value.totalSteps >= 0 ? { totalSteps: r.value.totalSteps } : {}),
        ...(Number.isInteger(r.value.lastStepIdx) && r.value.lastStepIdx >= 0 ? { lastStepIdx: r.value.lastStepIdx } : {}),
        ...(Array.isArray(rawActiveIndices) ? { activeStepIndices: rawActiveIndices } : {}),
        ...(enrichedOlderActive.length > 0 ? { activeOlderTasks: enrichedOlderActive } : {}),
        ...(latestStepPlan ? { latestStepPlan } : {}), ...(pendingArtifacts.length > 0 ? { pendingArtifacts } : {}),
        hasMore: Boolean(r.value.hasMore),
        nextBeforeIdx: Number.isInteger(r.value.nextBeforeIdx) ? r.value.nextBeforeIdx : null, waitingSteps,
        streamingText: String(r.value.streamingText || ''),
        ...(Array.isArray(r.value.queuedMessages) ? { queuedMessages: r.value.queuedMessages } : {}),
      });
      return attachSnapshotResumeState(snap, cascadeId, snapStatus, waitingSteps.length > 0);
    }
  }
  const disk = readConversationSnapshotFromDisk(cascadeId, { beforeIdx, ...(limit ? { limit } : {}) });
  if (disk.ok === false) throw rpcError(disk.error || 'snapshot_failed');
  return attachSnapshotResumeState(disk, cascadeId, disk.status, Array.isArray(disk.waitingSteps) && disk.waitingSteps.length > 0);
}

async function handleConvoWatch(client, params = {}) {
  if (!bridgeState) throw new Error('bridge_not_initialized');
  const cascadeId = requireCascadeId(params);
  const watch = Boolean(params?.watch), clientSet = bridgeState.clients.get(client), streams = bridgeState.watchedStreams;
  if (watch) {
    let streamEntry = streams.get(cascadeId);
    if (!streamEntry) {
      if (streams.size >= MAX_ACTIVE_STREAMS) throw rpcError('max_streams_reached');
      const primary =
        (bridgeState.activeTapTargetId &&
          getConfirmedHostEntries().find((e) => e.id === bridgeState.activeTapTargetId)) || pickPrimaryHostEntry();
      if (!primary) throw rpcError('no_host_attached');
      streamEntry = { owners: new Set([client]), readyPromise: null, pending: true };
      streams.set(cascadeId, streamEntry);
      clientSet?.add(cascadeId);
      streamEntry.readyPromise = (async () => {
        if (!bridgeState) throw new Error('bridge_closed');
        if (!bridgeState.tapActive || bridgeState.activeTapTargetId !== primary.id) await setTapActive(true, { skipWatchCid: cascadeId });
        const target =
          getConfirmedHostEntries().find((e) => e.id === bridgeState.activeTapTargetId) ||
          (await resolvePrimaryHostEntry());
        if (!target) throw rpcError('no_host_attached');
        const r = await evalOnHost(
          target,
          `window.__agRemoteTap ? window.__agRemoteTap.watch(${JSON.stringify(cascadeId)}) : { ok: false, error: "tap_not_mounted" }`,
          4000
        );
        if (!r.ok || !r.value?.ok) {
          const errCode = r.value?.error || r.error || 'watch_failed';
          bridgeState?.tapController?.notifyWatchFailure(target, errCode)?.catch?.(() => {});
          throw rpcError(errCode);
        }
        streamEntry.pending = false;
        bridgeState?.tapController?.noteTapActivity(target);
      })();
    } else {
      streamEntry.owners.add(client);
      clientSet?.add(cascadeId);
    }
    try { await streamEntry.readyPromise; } catch (err) {
      streamEntry.owners.delete(client);
      clientSet?.delete(cascadeId);
      if (streamEntry.owners.size === 0 && streams.get(cascadeId) === streamEntry) streams.delete(cascadeId);
      throw err;
    }
    if (client.destroyed) {
      await handleConvoWatch(client, { cascadeId, watch: false }).catch(() => {});
      throw rpcError('client_closed');
    }
    return { ok: true, watching: true, activeStreams: Array.from(streams.keys()) };
  }
  clientSet?.delete(cascadeId);
  const streamEntry = streams.get(cascadeId);
  if (streamEntry) {
    streamEntry.owners.delete(client);
    if (streamEntry.owners.size === 0) {
      streams.delete(cascadeId);
      const hosts = getConfirmedHostEntries();
      await Promise.allSettled(
        hosts.map((entry) =>
          evalOnHost(
            entry,
            `window.__agRemoteTap ? window.__agRemoteTap.unwatch(${JSON.stringify(cascadeId)}, true) : { ok: true }`,
            3000
          )
        )
      );
    }
  }
  return { ok: true, watching: streams.has(cascadeId), activeStreams: Array.from(streams.keys()) };
}

async function releaseClientWatches(client) {
  if (!bridgeState) return;
  const watched = bridgeState.clients.get(client);
  if (!watched) return;
  for (const cid of Array.from(watched)) {
    await handleConvoWatch(client, { cascadeId: cid, watch: false }).catch(() => {});
  }
}

let projectStateChain = Promise.resolve();
async function handleConvoProjectState(params = {}) {
  const projectKey = typeof params?.projectKey === 'string' ? params.projectKey.trim().slice(0, 512) : '';
  const projectName = typeof params?.projectName === 'string' ? params.projectName.replace(/[\r\n\0]+/g, ' ').trim().slice(0, 256) : '';
  if ((!projectKey && !projectName) || projectKey.includes('\0')) throw rpcError('invalid_project_key');
  const patch = projectSidebarPatch(params);
  if (!patch) throw rpcError('invalid_project_state');
  const payload = {
    ...(projectKey ? { projectKey } : {}), ...(projectName ? { projectName } : {}), ...patch,
  };
  const run = async () => {
    const host =
      (bridgeState?.activeTapTargetId && getConfirmedHostEntries().find((e) => e.id === bridgeState.activeTapTargetId)) ||
      (await resolvePrimaryHostEntry()) ||
      getConfirmedHostEntries()[0] || null;
    if (!host) throw rpcError('host_not_attached');
    const r = await invokeTapOnHost(host, 'convo.project.state', payload, 8000);
    if (!r.ok || !r.value?.ok) {
      const errCode = r.value?.error || r.error || 'project_state_failed';
      throw rpcError(errCode);
    }
    return r.value;
  };
  const p = projectStateChain.then(run, run);
  projectStateChain = p.catch(() => {});
  return p;
}

function getBridgeStudioOpts() {
  return {
    ...(bridgeState?.studioOpts || {}),
    ...(bridgeState?.conversationsDir ? { conversationsDir: bridgeState.conversationsDir } : {}),
  };
}

async function handleProjectCreate(params = {}) {
  const res = createHostProject(params, bridgeState?.studioOpts || {});
  const primary = await resolvePrimaryHostEntry().catch(() => null);
  if (primary) evalOnHost(primary, 'window.__agRemoteTap?.notifyProjectOrderChanged?.(); true', 2000).catch(() => {});
  return res;
}

function resolveAutomationBroker() {
  const getter = bridgeState?.getAutomationBroker || getDefaultAutomationBroker;
  try { return typeof getter === 'function' ? getter() : null; } catch { return null; }
}

function releaseClientPreviewSubs(client) {
  const entry = bridgeState?.previewSubs?.get(client);
  if (!entry) return;
  const broker = resolveAutomationBroker();
  for (const id of entry.subs.values()) { try { broker?.unsubscribePreview?.(id); } catch {} }
  entry.subs.clear();
  bridgeState.previewSubs.delete(client);
}

function handleAutomationPreview(subscribe, params, client) {
  if (!bridgeState) throw rpcError('bridge_not_initialized');
  const rawTaskId = typeof params?.taskId === 'string' ? params.taskId.trim() : '';
  if (rawTaskId && !AUTOMATION_TASK_ID_RE.test(rawTaskId)) throw rpcError('invalid_task_id');
  const taskId = rawTaskId || null, broker = resolveAutomationBroker();
  if (!subscribe) {
    const entry = bridgeState.previewSubs.get(client);
    if (entry) {
      for (const key of rawTaskId ? [rawTaskId] : Array.from(entry.subs.keys())) {
        const subId = entry.subs.get(key);
        if (subId) { entry.subs.delete(key); try { broker?.unsubscribePreview?.(subId); } catch {} }
      }
    }
    return { ok: true, subscribed: false, taskId };
  }
  const rawFps = params?.maxFps == null ? 1 : Number(params.maxFps);
  const maxFps = Math.min(MAX_AUTOMATION_PREVIEW_REMOTE_FPS, Math.max(1, Number.isFinite(rawFps) ? rawFps : 1));
  let entry = bridgeState.previewSubs.get(client);
  if (!entry) { entry = { clientId: ++bridgeState.previewClientSeq, subs: new Map() }; bridgeState.previewSubs.set(client, entry); }
  const subKey = taskId || '*', subId = `remote:${bridgeState.bridgeId}:${entry.clientId}:${subKey}`;
  broker?.subscribePreview?.(subId, {
    taskId, scope: 'remote', maxFps,
    onFrame(frame) {
      if (!bridgeState || client.destroyed || !client.writable) { try { broker.unsubscribePreview?.(subId); } catch {} return; }
      const formatted = formatAutomationPreviewPayload(frame);
      if (!formatted || (!formatted.isBlackout && client.writableLength > MAX_AUTOMATION_PREVIEW_BYTES * 2)) return;
      try { client.write(`${JSON.stringify({ event: 'automation_preview', payload: formatted.payload })}\n`); } catch {}
    },
  });
  entry.subs.set(subKey, subId);
  return { ok: true, subscribed: true, taskId, maxFps };
}

async function handleAutomationStop(all, params) {
  const taskId = all ? '' : (typeof params?.taskId === 'string' ? params.taskId.trim() : '');
  if (!all && !AUTOMATION_TASK_ID_RE.test(taskId)) throw rpcError('invalid_task_id');
  const broker = resolveAutomationBroker(), fn = all ? broker?.stopAll : broker?.stopTask;
  if (typeof fn !== 'function') return { ok: true, authorityRevoked: true, executionQuiesced: true };
  const reason = typeof params?.reason === 'string' && params.reason.trim() ? params.reason.trim().slice(0, 120) : (all ? 'remote_stop_all' : 'remote_stop');
  const res = all ? await fn(reason) : await fn(taskId, reason);
  if (!res?.ok) throw rpcError(res?.error || (all ? 'stop_all_failed' : 'stop_failed'));
  return { ok: true, authorityRevoked: Boolean(res.authorityRevoked), executionQuiesced: Boolean(res.executionQuiesced), ...(res.revokedTaskIds ? { revokedTaskIds: res.revokedTaskIds } : {}) };
}

const UDS_RPC_HANDLERS = Object.assign(Object.create(null), {
  'bridge.health': (params) => probeRemoteCapabilities({ bypassCache: Boolean(params?.fresh) }),
  'tap.setActive': (params) => setTapActive(Boolean(params.active)),
  'convo.list': handleConvoList,
  'convo.snapshot': handleConvoSnapshot,
  'convo.watch': (params, client) => handleConvoWatch(client, params),
  'convo.create': handlers.handleConvoCreate,
  'convo.send': handlers.handleConvoSend,
  'convo.queue.update': handlers.handleConvoQueueUpdate,
  'convo.queue.delete': handlers.handleConvoQueueDelete,
  'convo.queue.reorder': handlers.handleConvoQueueReorder,
  'convo.queue.sendNow': handlers.handleConvoQueueSendNow,
  'convo.queue.mergeSend': handlers.handleConvoQueueMergeSend,
  'convo.project.state': handleConvoProjectState,
  'convo.approve': handlers.handleConvoApprove,
  'convo.cancel': handlers.handleConvoCancel,
  'convo.resumeState': handlers.handleConvoResumeState,
  'convo.resume': handlers.handleConvoResume,
  'convo.compact': handlers.handleConvoCompact,
  'convo.annotate': handlers.handleConvoAnnotate,
  'studio.overview': handlers.handleStudioOverview,
  'models.list': handlers.handleModelsList,
  'models.select': handlers.handleModelsSelect,
  'opus.dismiss': (params) => handleRemoteOpusDismiss(params, bridgeState?.studioOpts),
  'convo.artifacts': (params) => listConversationArtifacts(params?.cascadeId, bridgeState?.studioOpts),
  'convo.artifactRead': (params) => readConversationArtifact(params?.cascadeId, params?.fileName, bridgeState?.studioOpts),
  'project.gitStatus': (params) => getRemoteProjectGitStatus(params, bridgeState?.studioOpts),
  'project.gitDiff': (params) => getRemoteGitDiff(params, bridgeState?.studioOpts),
  'convo.receipt': (params) => getRemoteConversationReceipt(params, getBridgeStudioOpts()),
  'studio.inbox': (params) =>
    getRemoteDecisionInbox(params, {
      ...getBridgeStudioOpts(),
      getLiveConversations: async () => {
        const list = await handleConvoList({ includeSubagents: true });
        return [...(list.remoteConversations || []), ...list.conversations];
      },
    }),
  'fs.listDirs': (params) => listHostDirectories(params, bridgeState?.studioOpts || {}),
  'project.create': handleProjectCreate,
  'file.resolveDownload': (params) => resolveDownloadableFile(params, bridgeState?.studioOpts || {}),
  'file.prepareUpload': (params) => prepareUploadTarget(params, bridgeState?.studioOpts || {}),
  'codex.mcpJobs.list': (params) => handleCodexMcpJobsList(params, bridgeState?.studioOpts || {}),
  'codex.mcpJobs.steer': (params) => handleCodexMcpJobsSteer(params, bridgeState?.studioOpts || {}),
  'codex.mcpJobs.interrupt': (params) => handleCodexMcpJobsInterrupt(params, bridgeState?.studioOpts || {}),
  'automation.status.get': () => {
    const broker = resolveAutomationBroker();
    return broker?.getStatus ? { ok: true, ...broker.getStatus() } : { ok: true, running: false, tasks: [], taskCounts: {}, pendingApprovals: [] };
  },
  'automation.preview.subscribe': (params, client) => handleAutomationPreview(true, params, client),
  'automation.preview.unsubscribe': (params, client) => handleAutomationPreview(false, params, client),
  'automation.task.stop': (params) => handleAutomationStop(false, params),
  'automation.task.stopAll': (params) => handleAutomationStop(true, params),
});

async function dispatchUdsRpc(client, req) {
  const id = req?.id, method = req?.method, params = req?.params && typeof req.params === 'object' ? req.params : {};
  const reply = (ok, result = null, error = null) => {
    if (id === undefined || client.destroyed || !client.writable) return;
    try { client.write(`${JSON.stringify({ id, ok, result, error })}\n`); } catch {}
  };
  if (typeof method !== 'string' || !method) {
    reply(false, null, 'invalid_request');
    return;
  }
  const isPriorityStop = isAutomationPriorityStopMethod(method);
  const isWriteMethod = REMOTE_WRITE_ACTIONS.has(method) || MCP_JOB_WRITES.has(method) || isPriorityStop;
  if (isWriteMethod && !verifyUdsWriteToken(req?.udsToken, bridgeState?.udsWriteToken)) {
    reply(false, null, 'uds_unauthorized');
    return;
  }
  if (isWriteMethod && !isPriorityStop && getActiveConfig()?.safeModeActive === true) {
    reply(false, null, 'safe_mode_active');
    return;
  }
  if (typeof params?.cascadeId === 'string' && !localId(params.cascadeId)) {
    reply(false, null, 'invalid_cascade_id');
    return;
  }
  const handler = UDS_RPC_HANDLERS[method];
  if (!handler) {
    reply(false, null, 'method_not_supported');
    return;
  }
  try { reply(true, await handler(params, client), null); } catch (err) { reply(false, null, String(err?.code || err?.message || err || 'rpc_error')); }
}

function safeUnlinkSocket(sockPath) {
  if (isWindowsNamedPipe(sockPath)) return;
  try {
    const lst = fs.lstatSync(sockPath);
    if (lst.isSocket()) fs.rmSync(sockPath, { force: true });
  } catch {}
}

function createUdsServer(sockPath, remoteDir) {
  const isPipe = isWindowsNamedPipe(sockPath);
  if (!isPipe) {
    try {
      const lst = fs.lstatSync(sockPath);
      if (lst.isSocket()) {
        fs.rmSync(sockPath, { force: true });
      } else {
        throw new Error(`refusing_to_unlink_non_socket:${sockPath}`);
      }
    } catch (err) { if (err?.code !== 'ENOENT') throw err; }
    const parentDir = path.dirname(sockPath);
    if (parentDir === remoteDir || isPathInsideDir(remoteDir, sockPath)) {
      ensureRemoteDir(parentDir);
    } else {
      fs.mkdirSync(parentDir, { recursive: true });
    }
  }
  const server = net.createServer((client) => {
    if (!bridgeState) {
      client.destroy();
      return;
    }
    bridgeState.clients.set(client, new Set());
    let buf = Buffer.alloc(0);
    client.on('data', (chunk) => {
      const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buf.length + piece.length > MAX_UDS_LINE_BYTES) {
        client.destroy();
        return;
      }
      buf = buf.length === 0 ? piece : Buffer.concat([buf, piece]);
      let nlIdx;
      while ((nlIdx = buf.indexOf(0x0a)) !== -1) {
        const line = buf.subarray(0, nlIdx).toString('utf8').trim();
        buf = buf.subarray(nlIdx + 1);
        if (!line) continue;
        let req;
        try { req = JSON.parse(line); } catch { continue; }
        dispatchUdsRpc(client, req).catch(() => {});
      }
    });
    const cleanup = () => {
      releaseClientPreviewSubs(client);
      releaseClientWatches(client)
        .catch(() => {})
        .finally(() => { bridgeState?.clients.delete(client); });
    };
    client.on('close', cleanup);
    client.on('error', cleanup);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(sockPath, () => {
      if (!isPipe) {
        try { fs.chmodSync(sockPath, 0o600); } catch {}
      }
      server.removeListener('error', reject);
      resolve(server);
    });
  });
}

export function projectTapSummaryDelta(data) {
  const { changed, removed, hasWaitingSteps, byParent, remoteChanged, remoteRemoved, ...rest } = data;
  const result = { ...rest };
  if (Array.isArray(changed)) {
    const { conversations, remoteConversations } = partitionTapSummaries(changed);
    result.changed = conversations.map(c => ({
      ...c, waitingSteps: normalizeWaitingStepsWithSha(c.id, c.waitingSteps),
    }));
    if (remoteConversations.length) result.remoteChanged = remoteConversations;
  }
  if (Array.isArray(removed)) {
    result.removed = removed.filter(localId);
    const refs = removed.map(id => parseRemoteConversationRef(id)?.ref).filter(Boolean);
    if (refs.length) result.remoteRemoved = refs;
  }
  if (Array.isArray(hasWaitingSteps)) result.hasWaitingSteps = hasWaitingSteps.filter(localId);
  if (byParent) result.byParent = localParentIndex(byParent);
  return result;
}

function handleTapBindingEvent(parsed, entry = null) {
  if (!bridgeState || !parsed || typeof parsed !== 'object') return;
  const kind = parsed.kind;
  if (kind !== 'summaries' && kind !== 'stream' && kind !== 'host_status' && kind !== 'agy_queue') return;
  if (entry) bridgeState.tapController?.noteTapActivity(entry);
  let data = parsed.data && typeof parsed.data === 'object' ? parsed.data : {};
  if (kind === 'host_status' || (kind === 'summaries' && data.globalPreset !== undefined)) {
    for (const hostEntry of getConfirmedHostEntries()) {
      if (kind === 'host_status' || hostEntry._remoteCap?.globalPreset !== data.globalPreset) hostEntry._remoteCapAt = 0;
    }
  }
  if (kind === 'summaries') data = projectTapSummaryDelta(data);
  broadcastTapEvent(kind, data);
}

export function createRemoteConfigCache(
  configFile,
  { statSync = fs.statSync, readFileSync = fs.readFileSync } = {}
) {
  let cachedSig = null;
  let cachedRaw = '';
  let cachedConfig = DEFAULT_REMOTE_CONFIG;
  function read() {
    let sig = 'missing';
    try {
      const st = statSync(configFile, { throwIfNoEntry: false });
      if (st && st.isFile()) sig = `${st.mtimeMs}:${st.size}`;
    } catch { sig = 'missing'; }
    if (sig === cachedSig) return { changed: false, sig, raw: cachedRaw, config: cachedConfig };
    let raw = '';
    let cfg = DEFAULT_REMOTE_CONFIG;
    if (sig !== 'missing') {
      try {
        raw = readFileSync(configFile, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) cfg = { ...DEFAULT_REMOTE_CONFIG, ...parsed };
      } catch {}
    }
    cachedSig = sig;
    cachedRaw = raw;
    cachedConfig = cfg;
    return { changed: true, sig, raw, config: cfg };
  }
  return { read, getConfig: () => read().config, invalidate: () => { cachedSig = null; } };
}

function reconcileGatewayCached(state, { force = false } = {}) {
  if (!state || state.shuttingDown) return;
  if (force) state.configCache?.invalidate();
  const snap = state.configCache?.read();
  const enabled = Boolean(snap?.config?.enabled === true);
  const steadyDisabled = !enabled && !state.gatewayChild && !state.restartTimer;
  const steadyEnabled = enabled && Boolean(state.gatewayChild || state.restartTimer || state.stoppingPromise);
  if (!force && snap && !snap.changed && (steadyDisabled || steadyEnabled)) return;
  reconcileGatewayProcess(state);
}

export async function initRemoteBridge({ env = process.env, gatewayScript, tapHealthyLeaseMs, now, random, getAutomationBroker } = {}) {
  if (bridgeState) return bridgeState;
  const paths = resolveRemotePaths(env);
  ensureRemoteDir(paths.remoteDir);
  await reclaimOrphanGateway(paths.remoteDir);
  const udsServer = await createUdsServer(paths.sockPath, paths.remoteDir), studioOpts = {};
  if (typeof env.ANTI_CLAUDE_STATE_DIR === 'string' && env.ANTI_CLAUDE_STATE_DIR.trim()) {
    const stDir = path.resolve(env.ANTI_CLAUDE_STATE_DIR.trim());
    studioOpts.stateDir = stDir;
    studioOpts.convWtDir = path.join(stDir, 'conv-worktrees');
    studioOpts.opusOpts = { quotaStateFile: path.join(stDir, 'quota-state.json') };
    studioOpts.quotaOpts = { quotaStateFile: path.join(stDir, 'quota-state.json') };
    studioOpts.compactOpts = { requestsDir: path.join(stDir, 'auto-compact-requests') };
  }
  if (typeof env.ANTI_CLAUDE_BRAIN_DIR === 'string' && env.ANTI_CLAUDE_BRAIN_DIR.trim()) {
    studioOpts.brainDir = path.resolve(env.ANTI_CLAUDE_BRAIN_DIR.trim());
  }
  if (typeof env.ANTI_CLAUDE_NATIVE_PROJECTS_DIR === 'string' && env.ANTI_CLAUDE_NATIVE_PROJECTS_DIR.trim()) {
    studioOpts.nativeProjectsDir = path.resolve(env.ANTI_CLAUDE_NATIVE_PROJECTS_DIR.trim());
  }
  const conversationsDir =
    typeof env.MAGA_REMOTE_CONV_DIR === 'string' && env.MAGA_REMOTE_CONV_DIR.trim() ? path.resolve(env.MAGA_REMOTE_CONV_DIR.trim()) : undefined;
  const bridgeId = ++bridgeSequence;
  const state = {
    bridgeId, paths, studioOpts, conversationsDir,
    gatewayScript: gatewayScript || path.join(REPO_ROOT, 'remote', 'gateway', 'server.mjs'),
    udsWriteToken:
      typeof env.MAGA_REMOTE_UDS_TOKEN === 'string' && env.MAGA_REMOTE_UDS_TOKEN.trim()
        ? env.MAGA_REMOTE_UDS_TOKEN.trim()
        : crypto.randomBytes(32).toString('hex'),
    udsServer, clients: new Map(), watchedStreams: new Map(), previewSubs: new Map(), previewClientSeq: 0,
    getAutomationBroker: typeof getAutomationBroker === 'function' ? getAutomationBroker : getDefaultAutomationBroker,
    tapDesiredActive: false, tapActive: false, tapState: 'off',
    tapLeaseUntil: 0, tapRetryNextAt: 0, tapRetryBackoffMs: TAP_RETRY_BACKOFF_STEPS_MS[0], activeTapTargetId: null,
    tapController: null, gatewayChild: null, lastConfigRaw: '', restartTimer: 0, backoffIdx: 0, pollTimer: null,
    pollInFlight: false, tunnelWatchdog: null, lastHostAttached: getConfirmedHostEntries().length > 0,
    configCache: createRemoteConfigCache(paths.configFile),
    shuttingDown: false
  };
  bridgeState = state;
  state.tunnelWatchdog = createTunnelWatchdog({
    remoteDir: state.paths.remoteDir, env, readConfig: () => state.configCache.getConfig(),
  });
  state.tapController = createTapLeaseController({
    state, bridgeId, isBridgeCurrent: () => bridgeState === state,
    onBroadcastHostStatus: (payload) => { if (bridgeState === state) broadcastTapEvent('host_status', payload); },
    ...(tapHealthyLeaseMs !== undefined ? { tapHealthyLeaseMs } : {}), ...(typeof now === 'function' ? { now } : {}),
    ...(typeof random === 'function' ? { random } : {}),
  });
  runtimeState.onRemoteTapEvent = handleTapBindingEvent;
  runtimeState.onHostTargetInjected = (entry) => {
    if (bridgeState !== state) return;
    state.tapController?.onHostTargetInjected(entry)?.catch?.(() => {});
  };
  runtimeState.onHostTargetClosed = (closedEntry) => {
    if (bridgeState !== state) return;
    state.tapController?.onHostTargetClosed(closedEntry)?.catch?.(() => {});
  };
  reconcileGatewayCached(state);
  state.pollTimer = setInterval(() => {
    if (bridgeState !== state || state.shuttingDown || state.pollInFlight) return;
    state.pollInFlight = true;
    Promise.resolve()
      .then(async () => {
        reconcileGatewayCached(state);
        state.tapController?.tick().catch(() => {});
        await state.tunnelWatchdog?.tick().catch(() => {});
      })
      .catch(() => {})
      .finally(() => { if (bridgeState === state) state.pollInFlight = false; });
  }, 2000);
  state.pollTimer.unref?.();
  return state;
}

export function triggerRemoteGatewayReconcile() {
  if (bridgeState && !bridgeState.shuttingDown) {
    reconcileGatewayCached(bridgeState, { force: true });
    return true;
  }
  return false;
}

function beginShutdown(state) {
  state.shuttingDown = true;
  clearInterval(state.pollTimer);
  state.pollTimer = null;
  try { state.tunnelWatchdog?.stop(); } catch {}
  state.tunnelWatchdog = null;
}

function disposeTap(state) {
  try { state.tapController?.dispose(); } catch {}
  state.tapController = null;
}

function closeClients(state) {
  for (const client of state.clients.keys()) {
    releaseClientPreviewSubs(client);
    try { client.destroy(); } catch {}
  }
  state.clients.clear();
  state.previewSubs?.clear();
}

function finishShutdown(state) {
  safeUnlinkSocket(state.paths.sockPath);
  if (bridgeState !== state) return;
  runtimeState.onRemoteTapEvent = null;
  runtimeState.onHostTargetInjected = null;
  runtimeState.onHostTargetClosed = null;
  bridgeState = null;
}

export function shutdownRemoteBridgeSync() {
  const state = bridgeState;
  if (!state) return;
  beginShutdown(state);
  disposeTap(state);
  stopGatewayChildSync(state);
  closeClients(state);
  try { state.udsServer?.close(); } catch {}
  finishShutdown(state);
}

export async function shutdownRemoteBridge() {
  const state = bridgeState;
  if (!state) return;
  beginShutdown(state);
  if (state.tapActive || state.tapDesiredActive || state.tapController?.getStatus().inFlight) {
    await state.tapController?.setDesiredActive(false, { allowDuringShutdown: true }).catch(() => {});
  }
  disposeTap(state);
  await stopGatewayChildGracefully(state);
  closeClients(state);
  if (state.udsServer) await new Promise(resolve => {
    try { state.udsServer.close(() => resolve()); } catch { resolve(); }
  });
  finishShutdown(state);
}
