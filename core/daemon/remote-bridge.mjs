/**
 * AGY Studio Remote Control — Daemon-side Bridge Facade, Host Tap & UDS NDJSON RPC Server
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { DatabaseSync, REPO_ROOT, UUID_RE, runtimeState } from './env.mjs';
import { getActiveConfig } from './prefs-bundle.mjs';
import {
  evalOnHost,
  getConfirmedHostEntries,
  invokeTapOnHost as invokeTapOnHostShared,
  pickPrimaryHostEntry,
  resolveHostForCascade as resolveHostForCascadeShared,
  resolvePrimaryHostEntry,
} from './host-tap.mjs';
import { isPathInsideDir } from './projects.mjs';
import { isWindowsNamedPipe } from '../../remote/shared/fs-paths.mjs';
import {
  DEFAULT_REMOTE_CONFIG,
  applySnapshotByteBudget,
  computeWaitingStepHash,
  enrichSnapshotToolArgsFromDisk,
  ensureRemoteDir,
  extractLatestStepPlanFromDisk,
  extractLatestStepPlanFromStepsList,
  normalizeWaitingStepsWithSha,
  readConversationListFromDisk,
  readConversationSnapshotFromDisk,
  readDiskGlobalPreset,
  readPinnedConversationSetFromDisk,
  resolveRemotePaths
} from './remote/disk-fallback.mjs';
import {
  reclaimOrphanGateway,
  reconcileGatewayProcess,
  stopGatewayChildGracefully,
  stopGatewayChildSync
} from './remote/gateway-supervisor.mjs';
import { REMOTE_WRITE_ACTIONS } from '../../remote/shared/protocol.mjs';
import { createConversationHandlers } from './remote/conversation-handlers.mjs';
import {
  getRemoteConversationReceipt,
  getRemoteDecisionInbox,
  handleRemoteOpusDismiss,
  getRemoteResumeState,
} from './remote/studio-bridge.mjs';
import { listConversationArtifacts, readConversationArtifact } from './remote/artifacts-bridge.mjs';
import {
  createHostProject,
  listHostDirectories,
  prepareUploadTarget,
  readNativeProjectsList,
  resolveDownloadableFile,
} from './remote/files-bridge.mjs';
import { getRemoteGitDiff, getRemoteProjectGitStatus } from './remote/git-bridge.mjs';
import { createTunnelWatchdog } from './remote/tunnel-watchdog.mjs';

export {
  DEFAULT_REMOTE_CONFIG,
  computeWaitingStepHash,
  readConversationListFromDisk,
  readConversationSnapshotFromDisk,
  readDiskGlobalPreset,
  readPinnedConversationSetFromDisk,
  resolveRemotePaths
};

const MAX_ACTIVE_STREAMS = 3;
const MAX_UDS_LINE_BYTES = 4 * 1024 * 1024;
const TAP_INVOKE_METHODS = new Set(['convo.owns', 'convo.create', 'convo.send', 'convo.approve', 'convo.cancel', 'convo.compact', 'convo.annotate', 'models.list', 'models.select']);

let bridgeState = null;

async function invokeTapOnHost(entry, method, payload, timeoutMs = 8000) {
  return invokeTapOnHostShared(entry, method, payload, timeoutMs, { tapMethods: TAP_INVOKE_METHODS });
}

async function resolveHostForCascade(cascadeId) {
  return resolveHostForCascadeShared(cascadeId, { tapMethods: TAP_INVOKE_METHODS });
}

const {
  handleConvoCreate,
  handleConvoSend,
  handleConvoApprove,
  handleConvoCancel,
  handleConvoResumeState,
  handleConvoResume,
  handleConvoCompact,
  handleConvoAnnotate,
  handleStudioOverview,
  handleModelsList,
  handleModelsSelect,
} = createConversationHandlers({ getBridgeState: () => bridgeState, invokeTapOnHost, resolveHostForCascade });

function verifyUdsWriteToken(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export async function probeRemoteCapabilities({ bypassCache = false } = {}) {
  const hosts = getConfirmedHostEntries();
  const primary = await resolvePrimaryHostEntry({ maxCacheAgeMs: bypassCache ? 0 : 4000 });
  const diskPreset = readDiskGlobalPreset();
  const state = bridgeState;

  const base = {
    ok: true,
    hostAttached: hosts.length > 0,
    hostCount: hosts.length,
    capabilities: {
      reduxSummaries: false,
      agentStream: false,
      sendMessage: false,
      createConversation: false,
      cancel: false,
      approval: false,
      compact: false,
      modelSelect: false,
      imageAttachments: false,
      resume: true,
      diskRead: Boolean(DatabaseSync)
    },
    agVersion: null,
    globalPreset: diskPreset,
    tapActive: Boolean(state?.tapDesiredActive ?? state?.tapActive),
    activeStreams: state ? Array.from(state.watchedStreams.keys()) : []
  };

  if (!primary) return base;

  const tapCap = primary._remoteCap || null;
  if (!tapCap || typeof tapCap !== 'object') return base;

  return {
    ok: true,
    hostAttached: true,
    hostCount: hosts.length,
    capabilities: {
      reduxSummaries: Boolean(tapCap.capabilities?.reduxSummaries),
      agentStream: Boolean(tapCap.capabilities?.agentStream),
      sendMessage: Boolean(tapCap.capabilities?.sendMessage),
      createConversation: Boolean(tapCap.capabilities?.createConversation),
      cancel: Boolean(tapCap.capabilities?.cancel),
      approval: Boolean(tapCap.capabilities?.approval),
      compact: Boolean(tapCap.capabilities?.compact),
      modelSelect: Boolean(tapCap.capabilities?.modelSelect),
      imageAttachments: Boolean(tapCap.capabilities?.imageAttachments),
      resume: true,
      diskRead: Boolean(DatabaseSync)
    },
    agVersion: tapCap.agVersion || null,
    globalPreset: tapCap.globalPreset ?? null,
    tapActive: Boolean(state ? state.tapActive && tapCap.tapActive : tapCap.tapActive),
    activeStreams: state ? Array.from(state.watchedStreams.keys()) : tapCap.activeStreams || [],
    ...(Array.isArray(tapCap.slashCommands) ? { slashCommands: tapCap.slashCommands } : {}),
  };
}

function broadcastTapEvent(kind, data) {
  if (!bridgeState) return;
  const line = `${JSON.stringify({
    event: 'tap',
    payload: {
      kind,
      ts: Date.now(),
      data
    }
  })}\n`;
  for (const client of bridgeState.clients.keys()) {
    if (!client.destroyed && client.writable) {
      try {
        client.write(line);
      } catch {}
    }
  }
}

async function applyTapStateToHost(entry, active, skipWatchCid = null) {
  if (!entry?.hostConfirmed || entry.type !== 'page' || !entry.rpcToken) return false;
  entry._remoteCapAt = 0;
  try {
    if (active) {
      const r = await evalOnHost(
        entry,
        `window.__agRemoteTap ? window.__agRemoteTap.enable(${JSON.stringify({ token: entry.rpcToken, throttleMs: 150 })}) : { ok: false }`,
        3000
      );
      if (!r.ok || !r.value?.ok) return false;
      if (bridgeState) {
        for (const cid of bridgeState.watchedStreams.keys()) {
          if (skipWatchCid && cid === skipWatchCid) continue;
          await evalOnHost(
            entry,
            `window.__agRemoteTap ? window.__agRemoteTap.watch(${JSON.stringify(cid)}) : { ok: false }`,
            3000
          );
        }
      }
      return true;
    }
    await evalOnHost(entry, 'window.__agRemoteTap ? window.__agRemoteTap.disable() : { ok: true }', 2500);
    return true;
  } finally {
    entry._remoteCapAt = 0;
  }
}

async function setTapActive(active, { skipWatchCid = null } = {}) {
  if (!bridgeState) return { ok: false, active: false };
  const next = Boolean(active);
  bridgeState.tapDesiredActive = next;
  const hosts = getConfirmedHostEntries();
  if (!next) {
    bridgeState.tapActive = false;
    bridgeState.activeTapTargetId = null;
    bridgeState.tapRetryNextAt = 0;
    bridgeState.tapRetryBackoffMs = 2000;
    bridgeState.watchedStreams.clear();
    await Promise.allSettled(hosts.map((entry) => applyTapStateToHost(entry, false)));
    return { ok: true, active: false };
  }
  const primary = await resolvePrimaryHostEntry();
  let applied = false;
  if (primary) {
    bridgeState.activeTapTargetId = primary.id;
    const results = await Promise.allSettled(
      hosts.map((entry) => applyTapStateToHost(entry, entry.id === primary.id, skipWatchCid))
    );
    const pIdx = hosts.indexOf(primary);
    applied = pIdx !== -1 && results[pIdx]?.status === 'fulfilled' && results[pIdx].value === true;
    bridgeState.tapActive = applied;
    if (!applied) {
      bridgeState.tapRetryBackoffMs = 2000;
      bridgeState.tapRetryNextAt = Date.now() + 2000;
    } else {
      bridgeState.tapRetryBackoffMs = 2000;
      bridgeState.tapRetryNextAt = 0;
    }
  } else {
    bridgeState.tapActive = false;
  }
  return { ok: true, active: next, tapEnabledOnHost: applied };
}

async function handleConvoList(params = {}) {
  const includeSubagents = Boolean(params?.includeSubagents);
  const primary = await resolvePrimaryHostEntry();
  if (primary) {
    const r = await evalOnHost(
      primary,
      `window.__agRemoteTap ? window.__agRemoteTap.listSummaries(${JSON.stringify({ includeSubagents })}) : null`,
      4500
    );
    if (r.ok && r.value?.ok && Array.isArray(r.value.conversations)) {
      const hasTapPinned = r.value.conversations.some((c) => typeof c?.pinned === 'boolean');
      const diskPinnedSet = hasTapPinned ? null : readPinnedConversationSetFromDisk();
      const conversations = r.value.conversations.map((c) => {
        const cid = String(c.id || '');
        const pinned = hasTapPinned ? Boolean(c.pinned) : Boolean(diskPinnedSet?.has(cid));
        return {
          id: cid,
          title: String(c.title || ''),
          summary: String(c.summary || ''),
          status: String(c.status || 'IDLE'),
          ...(typeof c.turnActive === 'boolean' ? { turnActive: c.turnActive } : {}),
          ...(typeof c.backgroundRunning === 'boolean' ? { backgroundRunning: c.backgroundRunning } : {}),
          stepCount: Number(c.stepCount || 0),
          lastModifiedTime: String(c.lastModifiedTime || ''),
          projectId: String(c.projectId || ''),
          ...(c.projectName ? { projectName: String(c.projectName) } : {}),
          parentConversationId: String(c.parentConversationId || ''),
          pinned,
          ...(Number.isInteger(c.pinnedOrder) ? { pinnedOrder: c.pinnedOrder } : {}),
          waitingSteps: normalizeWaitingStepsWithSha(cid, c.waitingSteps),
          ...(Array.isArray(c.waitingSubagents) && c.waitingSubagents.length > 0
            ? {
                waitingSubagents: c.waitingSubagents.map((sub) => ({
                  id: String(sub.id || ''),
                  title: String(sub.title || ''),
                  waitingSteps: normalizeWaitingStepsWithSha(sub.id, sub.waitingSteps)
                }))
              }
            : {}),
          ...(Array.isArray(c.runningSubagents) && c.runningSubagents.length > 0
            ? {
                runningSubagents: c.runningSubagents.map((sub) => ({
                  id: String(sub.id || ''),
                  title: String(sub.title || ''),
                  status: String(sub.status || 'RUNNING'),
                  stepCount: Number(sub.stepCount || 0)
                }))
              }
            : {})
        };
      });
      const mergedProjects = mergeDiskProjects(r.value.projects);
      return {
        source: 'cdp',
        globalPreset: r.value.globalPreset ?? readDiskGlobalPreset(),
        conversations,
        ...(mergedProjects.length > 0 ? { projects: mergedProjects } : {}),
        ...(r.value.projectSortMode ? { projectSortMode: String(r.value.projectSortMode) } : {}),
        ...(r.value.byParent ? { byParent: r.value.byParent } : {})
      };
    }
  }
  const diskRes = readConversationListFromDisk({ includeSubagents });
  const diskProjects = mergeDiskProjects(diskRes?.projects);
  return diskProjects.length > 0 ? { ...diskRes, projects: diskProjects } : diskRes;
}

function mergeDiskProjects(liveProjects) {
  const out = Array.isArray(liveProjects) ? liveProjects.slice() : [];
  const seen = new Set(out.map((p) => String(p?.id || '')).filter(Boolean));
  const diskList = readNativeProjectsList(bridgeState?.studioOpts || {});
  for (const p of diskList) {
    if (!p?.id || seen.has(p.id)) continue;
    seen.add(p.id);
    out.push({ id: p.id, name: p.name });
  }
  return out;
}

async function handleConvoSnapshot(params = {}) {
  const cascadeId = typeof params?.cascadeId === 'string' ? params.cascadeId.trim() : '';
  if (!UUID_RE.test(cascadeId)) {
    throw Object.assign(new Error('invalid_cascade_id'), { code: 'invalid_cascade_id' });
  }
  const rawBefore = params?.beforeIdx;
  const beforeIdx =
    rawBefore !== undefined && rawBefore !== null && Number.isInteger(Number(rawBefore)) && Number(rawBefore) >= 0
      ? Number(rawBefore)
      : null;
  const rawLimit = params?.limit;
  const limit =
    rawLimit !== undefined && rawLimit !== null && Number.isInteger(Number(rawLimit)) && Number(rawLimit) > 0
      ? Math.max(20, Math.min(200, Number(rawLimit)))
      : null;

  // Fast path A: historical pagination (`beforeIdx !== null`) reads immutable steps directly from SQLite (~10ms vs full CDP deserialize).
  if (beforeIdx !== null && beforeIdx > 0) {
    const diskPage = readConversationSnapshotFromDisk(cascadeId, { beforeIdx, ...(limit ? { limit } : {}) });
    if (
      diskPage &&
      diskPage.ok !== false &&
      Array.isArray(diskPage.steps) &&
      diskPage.steps.length > 0 &&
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
        meta &&
        meta.status !== 'WAITING' &&
        !meta.hasStreaming &&
        (!Array.isArray(meta.waitingSteps) || meta.waitingSteps.length === 0) &&
        Number(meta.stepCount || 0) > 0;
      if (canUseDiskFastPath) {
        const diskSnap = readConversationSnapshotFromDisk(cascadeId, limit ? { limit } : {});
        if (
          diskSnap &&
          diskSnap.ok !== false &&
          Array.isArray(diskSnap.steps) &&
          diskSnap.steps.length > 0 &&
          Number(diskSnap.totalSteps || 0) >= Number(meta.stepCount || 0)
        ) {
          const mergedStatus = String(meta.status || diskSnap.status || 'IDLE');
          diskSnap.status = mergedStatus;
          diskSnap.turnActive = Boolean(meta.turnActive);
          diskSnap.backgroundRunning = Boolean(meta.backgroundRunning || diskSnap.backgroundRunning);
          diskSnap.waitingSteps = [];
          diskSnap.cascadeId = cascadeId;
          diskSnap.resumeState = getRemoteResumeState(cascadeId, {
            liveBusy: /RUNNING|BUSY|CANCEL/i.test(mergedStatus),
            liveWaiting: false,
            ...(bridgeState?.conversationsDir ? { conversationsDir: bridgeState.conversationsDir } : {}),
          });
          return diskSnap;
        }
      }
    }

    const tapOpts = {
      ...(beforeIdx !== null ? { beforeIdx } : {}),
      ...(limit !== null ? { limit } : {}),
    };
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
      const snap = applySnapshotByteBudget({
        cascadeId,
        source: 'cdp',
        status: snapStatus,
        ...(typeof r.value.turnActive === 'boolean' ? { turnActive: r.value.turnActive } : {}),
        ...(typeof r.value.backgroundRunning === 'boolean' ? { backgroundRunning: r.value.backgroundRunning } : {}),
        steps: enrichedSteps,
        ...(Array.isArray(rawActiveIndices) ? { activeStepIndices: rawActiveIndices } : {}),
        ...(enrichedOlderActive.length > 0 ? { activeOlderTasks: enrichedOlderActive } : {}),
        ...(latestStepPlan ? { latestStepPlan } : {}),
        hasMore: Boolean(r.value.hasMore),
        nextBeforeIdx: Number.isInteger(r.value.nextBeforeIdx) ? r.value.nextBeforeIdx : null,
        waitingSteps,
        streamingText: String(r.value.streamingText || '')
      });
      snap.cascadeId = cascadeId;
      snap.resumeState = getRemoteResumeState(cascadeId, {
        liveBusy: /RUNNING|BUSY|CANCEL/i.test(snapStatus),
        liveWaiting: waitingSteps.length > 0,
        ...(bridgeState?.conversationsDir ? { conversationsDir: bridgeState.conversationsDir } : {}),
      });
      return snap;
    }
  }
  const disk = readConversationSnapshotFromDisk(cascadeId, { beforeIdx, ...(limit ? { limit } : {}) });
  if (disk.ok === false) {
    throw Object.assign(new Error(disk.error || 'snapshot_failed'), { code: disk.error || 'snapshot_failed' });
  }
  disk.cascadeId = cascadeId;
  disk.resumeState = getRemoteResumeState(cascadeId, {
    liveBusy: /RUNNING|BUSY|CANCEL/i.test(String(disk.status || '')),
    liveWaiting: Array.isArray(disk.waitingSteps) && disk.waitingSteps.length > 0,
    ...(bridgeState?.conversationsDir ? { conversationsDir: bridgeState.conversationsDir } : {}),
  });
  return disk;
}

async function handleConvoWatch(client, params = {}) {
  if (!bridgeState) throw new Error('bridge_not_initialized');
  const cascadeId = typeof params?.cascadeId === 'string' ? params.cascadeId.trim() : '';
  if (!UUID_RE.test(cascadeId)) {
    throw Object.assign(new Error('invalid_cascade_id'), { code: 'invalid_cascade_id' });
  }
  const watch = Boolean(params?.watch);
  const clientSet = bridgeState.clients.get(client);
  const streams = bridgeState.watchedStreams;

  if (watch) {
    let streamEntry = streams.get(cascadeId);
    if (!streamEntry) {
      if (streams.size >= MAX_ACTIVE_STREAMS) {
        throw Object.assign(new Error('max_streams_reached'), { code: 'max_streams_reached' });
      }
      const primary =
        (bridgeState.activeTapTargetId &&
          getConfirmedHostEntries().find((e) => e.id === bridgeState.activeTapTargetId)) ||
        pickPrimaryHostEntry();
      if (!primary) {
        throw Object.assign(new Error('no_host_attached'), { code: 'no_host_attached' });
      }

      streamEntry = { owners: new Set([client]), readyPromise: null };
      streams.set(cascadeId, streamEntry);
      clientSet?.add(cascadeId);

      streamEntry.readyPromise = (async () => {
        if (!bridgeState) throw new Error('bridge_closed');
        if (!bridgeState.tapActive || bridgeState.activeTapTargetId !== primary.id) {
          await setTapActive(true, { skipWatchCid: cascadeId });
        }
        const target =
          getConfirmedHostEntries().find((e) => e.id === bridgeState.activeTapTargetId) ||
          (await resolvePrimaryHostEntry());
        if (!target) {
          throw Object.assign(new Error('no_host_attached'), { code: 'no_host_attached' });
        }
        const r = await evalOnHost(
          target,
          `window.__agRemoteTap ? window.__agRemoteTap.watch(${JSON.stringify(cascadeId)}) : { ok: false, error: "tap_not_mounted" }`,
          4000
        );
        if (!r.ok || !r.value?.ok) {
          throw Object.assign(new Error(r.value?.error || r.error || 'watch_failed'), {
            code: r.value?.error || r.error || 'watch_failed'
          });
        }
      })();
    } else {
      streamEntry.owners.add(client);
      clientSet?.add(cascadeId);
    }

    try {
      await streamEntry.readyPromise;
    } catch (err) {
      streamEntry.owners.delete(client);
      clientSet?.delete(cascadeId);
      if (streamEntry.owners.size === 0 && streams.get(cascadeId) === streamEntry) {
        streams.delete(cascadeId);
      }
      throw err;
    }

    if (client.destroyed) {
      await handleConvoWatch(client, { cascadeId, watch: false }).catch(() => {});
      throw Object.assign(new Error('client_closed'), { code: 'client_closed' });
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

async function handleOpusDismiss(params = {}) {
  return handleRemoteOpusDismiss(params, bridgeState?.studioOpts);
}

async function handleConvoArtifacts(params = {}) {
  return listConversationArtifacts(params?.cascadeId, bridgeState?.studioOpts);
}

async function handleConvoArtifactRead(params = {}) {
  return readConversationArtifact(params?.cascadeId, params?.fileName, bridgeState?.studioOpts);
}

async function handleProjectGitStatus(params = {}) {
  return getRemoteProjectGitStatus(params, bridgeState?.studioOpts);
}

async function handleProjectGitDiff(params = {}) {
  return getRemoteGitDiff(params, bridgeState?.studioOpts);
}

async function handleConvoReceipt(params = {}) {
  return getRemoteConversationReceipt(params, {
    ...(bridgeState?.studioOpts || {}),
    ...(bridgeState?.conversationsDir ? { conversationsDir: bridgeState.conversationsDir } : {}),
  });
}

async function handleFsListDirs(params = {}) {
  return listHostDirectories(params, bridgeState?.studioOpts || {});
}

async function handleProjectCreate(params = {}) {
  const res = createHostProject(params, bridgeState?.studioOpts || {});
  const primary = await resolvePrimaryHostEntry().catch(() => null);
  if (primary) {
    evalOnHost(primary, 'window.__agRemoteTap?.notifyProjectOrderChanged?.(); true', 2000).catch(() => {});
  }
  return res;
}

async function handleFileResolveDownload(params = {}) {
  return resolveDownloadableFile(params, bridgeState?.studioOpts || {});
}

async function handleFilePrepareUpload(params = {}) {
  return prepareUploadTarget(params, bridgeState?.studioOpts || {});
}

async function handleStudioInbox(params = {}) {
  return getRemoteDecisionInbox(params, {
    ...(bridgeState?.studioOpts || {}),
    ...(bridgeState?.conversationsDir ? { conversationsDir: bridgeState.conversationsDir } : {}),
    getLiveConversations: async () => {
      const list = await handleConvoList({ includeSubagents: true });
      return Array.isArray(list?.conversations) ? list.conversations : [];
    },
  });
}

async function dispatchUdsRpc(client, req) {
  const id = req?.id;
  const method = req?.method;
  const params = req?.params && typeof req.params === 'object' ? req.params : {};
  const reply = (ok, result = null, error = null) => {
    if (id === undefined || client.destroyed || !client.writable) return;
    try {
      client.write(`${JSON.stringify({ id, ok, result, error })}\n`);
    } catch {}
  };

  if (typeof method !== 'string' || !method) {
    reply(false, null, 'invalid_request');
    return;
  }

  if (REMOTE_WRITE_ACTIONS.has(method) && !verifyUdsWriteToken(req?.udsToken, bridgeState?.udsWriteToken)) {
    reply(false, null, 'uds_unauthorized');
    return;
  }
  if (REMOTE_WRITE_ACTIONS.has(method) && getActiveConfig()?.safeModeActive === true) {
    reply(false, null, 'safe_mode_active');
    return;
  }

  try {
    if (method === 'bridge.health') {
      const res = await probeRemoteCapabilities({ bypassCache: Boolean(params?.fresh) });
      reply(true, res, null);
    } else if (method === 'tap.setActive') {
      const res = await setTapActive(Boolean(params.active));
      reply(true, res, null);
    } else if (method === 'convo.list') {
      const res = await handleConvoList(params);
      reply(true, res, null);
    } else if (method === 'convo.snapshot') {
      const res = await handleConvoSnapshot(params);
      reply(true, res, null);
    } else if (method === 'convo.watch') {
      const res = await handleConvoWatch(client, params);
      reply(true, res, null);
    } else if (method === 'convo.create') {
      const res = await handleConvoCreate(params);
      reply(true, res, null);
    } else if (method === 'convo.send') {
      const res = await handleConvoSend(params);
      reply(true, res, null);
    } else if (method === 'convo.approve') {
      const res = await handleConvoApprove(params);
      reply(true, res, null);
    } else if (method === 'convo.cancel') {
      const res = await handleConvoCancel(params);
      reply(true, res, null);
    } else if (method === 'convo.resumeState') {
      const res = await handleConvoResumeState(params);
      reply(true, res, null);
    } else if (method === 'convo.resume') {
      const res = await handleConvoResume(params);
      reply(true, res, null);
    } else if (method === 'convo.compact') {
      const res = await handleConvoCompact(params);
      reply(true, res, null);
    } else if (method === 'convo.annotate') {
      const res = await handleConvoAnnotate(params);
      reply(true, res, null);
    } else if (method === 'studio.overview') {
      const res = await handleStudioOverview(params);
      reply(true, res, null);
    } else if (method === 'models.list') {
      const res = await handleModelsList(params);
      reply(true, res, null);
    } else if (method === 'models.select') {
      const res = await handleModelsSelect(params);
      reply(true, res, null);
    } else if (method === 'opus.dismiss') {
      const res = await handleOpusDismiss(params);
      reply(true, res, null);
    } else if (method === 'convo.artifacts') {
      const res = await handleConvoArtifacts(params);
      reply(true, res, null);
    } else if (method === 'convo.artifactRead') {
      const res = await handleConvoArtifactRead(params);
      reply(true, res, null);
    } else if (method === 'project.gitStatus') {
      const res = await handleProjectGitStatus(params);
      reply(true, res, null);
    } else if (method === 'project.gitDiff') {
      const res = await handleProjectGitDiff(params);
      reply(true, res, null);
    } else if (method === 'convo.receipt') {
      const res = await handleConvoReceipt(params);
      reply(true, res, null);
    } else if (method === 'studio.inbox') {
      const res = await handleStudioInbox(params);
      reply(true, res, null);
    } else if (method === 'fs.listDirs') {
      const res = await handleFsListDirs(params);
      reply(true, res, null);
    } else if (method === 'project.create') {
      const res = await handleProjectCreate(params);
      reply(true, res, null);
    } else if (method === 'file.resolveDownload') {
      const res = await handleFileResolveDownload(params);
      reply(true, res, null);
    } else if (method === 'file.prepareUpload') {
      const res = await handleFilePrepareUpload(params);
      reply(true, res, null);
    } else {
      reply(false, null, 'method_not_supported');
    }
  } catch (err) {
    reply(false, null, String(err?.code || err?.message || err || 'rpc_error'));
  }
}

function safeUnlinkSocket(sockPath) {
  if (isWindowsNamedPipe(sockPath)) return;
  try {
    const lst = fs.lstatSync(sockPath);
    if (lst.isSocket()) {
      fs.rmSync(sockPath, { force: true });
    }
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
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }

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
        try {
          req = JSON.parse(line);
        } catch {
          continue;
        }
        dispatchUdsRpc(client, req).catch(() => {});
      }
    });

    const cleanup = () => {
      releaseClientWatches(client)
        .catch(() => {})
        .finally(() => {
          bridgeState?.clients.delete(client);
        });
    };
    client.on('close', cleanup);
    client.on('error', cleanup);
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(sockPath, () => {
      if (!isPipe) {
        try {
          fs.chmodSync(sockPath, 0o600);
        } catch {}
      }
      server.removeListener('error', reject);
      resolve(server);
    });
  });
}

function handleTapBindingEvent(parsed) {
  if (!bridgeState || !parsed || typeof parsed !== 'object') return;
  const kind = parsed.kind;
  if (kind !== 'summaries' && kind !== 'stream' && kind !== 'host_status') return;
  let data = parsed.data && typeof parsed.data === 'object' ? parsed.data : {};
  if (kind === 'host_status' || (kind === 'summaries' && data.globalPreset !== undefined)) {
    for (const entry of getConfirmedHostEntries()) {
      if (kind === 'host_status' || entry._remoteCap?.globalPreset !== data.globalPreset) {
        entry._remoteCapAt = 0;
      }
    }
  }
  if (kind === 'summaries' && Array.isArray(data.changed)) {
    data = {
      ...data,
      changed: data.changed.map((c) => ({
        ...c,
        waitingSteps: normalizeWaitingStepsWithSha(c.id, c.waitingSteps)
      }))
    };
  }
  broadcastTapEvent(kind, data);
}

async function retryTapIfNeeded() {
  if (!bridgeState || bridgeState.shuttingDown || !bridgeState.tapDesiredActive) return;
  if (Date.now() < bridgeState.tapRetryNextAt) return;
  const hosts = getConfirmedHostEntries();
  if (hosts.length === 0) return;

  const target =
    (bridgeState.activeTapTargetId && hosts.find((e) => e.id === bridgeState.activeTapTargetId)) ||
    (await resolvePrimaryHostEntry());
  if (!target) return;

  const capRes = await evalOnHost(
    target,
    'window.__agRemoteTap ? window.__agRemoteTap.getCapabilities() : null',
    2500
  );
  const cap = capRes.ok && capRes.value && typeof capRes.value === 'object' ? capRes.value : null;
  if (cap?.tapActive) {
    bridgeState.tapActive = true;
    bridgeState.activeTapTargetId = target.id;
    bridgeState.tapRetryBackoffMs = 2000;
    bridgeState.tapRetryNextAt = 0;
    return;
  }

  const ok = await applyTapStateToHost(target, true);
  if (ok) {
    bridgeState.tapActive = true;
    bridgeState.activeTapTargetId = target.id;
    bridgeState.tapRetryBackoffMs = 2000;
    bridgeState.tapRetryNextAt = 0;
    broadcastTapEvent('host_status', {
      hostAttached: true,
      hostCount: hosts.length,
      tapActive: true
    });
  } else {
    bridgeState.tapActive = false;
    const backoff = Math.min(10000, bridgeState.tapRetryBackoffMs || 2000);
    bridgeState.tapRetryNextAt = Date.now() + backoff;
    bridgeState.tapRetryBackoffMs = Math.min(10000, backoff * 2);
  }
}

export async function initRemoteBridge({ env = process.env, gatewayScript } = {}) {
  if (bridgeState) return bridgeState;
  const paths = resolveRemotePaths(env);
  ensureRemoteDir(paths.remoteDir);
  await reclaimOrphanGateway(paths.remoteDir);

  const udsServer = await createUdsServer(paths.sockPath, paths.remoteDir);

  const studioOpts = {};
  if (typeof env.ANTI_CLAUDE_STATE_DIR === 'string' && env.ANTI_CLAUDE_STATE_DIR.trim()) {
    const stDir = path.resolve(env.ANTI_CLAUDE_STATE_DIR.trim());
    studioOpts.stateDir = stDir;
    studioOpts.convWtDir = path.join(stDir, 'conv-worktrees');
    studioOpts.opusOpts = {
      proposalsDir: path.join(stDir, 'opus-gate-proposals'),
      quotaStateFile: path.join(stDir, 'quota-state.json'),
    };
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
    typeof env.MAGA_REMOTE_CONV_DIR === 'string' && env.MAGA_REMOTE_CONV_DIR.trim()
      ? path.resolve(env.MAGA_REMOTE_CONV_DIR.trim())
      : undefined;

  bridgeState = {
    paths,
    studioOpts,
    conversationsDir,
    gatewayScript: gatewayScript || path.join(REPO_ROOT, 'remote', 'gateway', 'server.mjs'),
    udsWriteToken:
      typeof env.MAGA_REMOTE_UDS_TOKEN === 'string' && env.MAGA_REMOTE_UDS_TOKEN.trim()
        ? env.MAGA_REMOTE_UDS_TOKEN.trim()
        : crypto.randomBytes(32).toString('hex'),
    udsServer,
    clients: new Map(),
    watchedStreams: new Map(),
    tapDesiredActive: false,
    tapActive: false,
    tapRetryNextAt: 0,
    tapRetryBackoffMs: 2000,
    activeTapTargetId: null,
    gatewayChild: null,
    lastConfigRaw: '',
    restartTimer: 0,
    backoffIdx: 0,
    pollTimer: null,
    pollInFlight: false,
    tunnelWatchdog: null,
    lastHostAttached: getConfirmedHostEntries().length > 0,
    shuttingDown: false
  };
  bridgeState.tunnelWatchdog = createTunnelWatchdog({ remoteDir: bridgeState.paths.remoteDir, env });

  runtimeState.onRemoteTapEvent = handleTapBindingEvent;
  runtimeState.onHostTargetInjected = (entry) => {
    if (!bridgeState) return;
    const hosts = getConfirmedHostEntries();
    const attached = hosts.length > 0;
    if (attached !== bridgeState.lastHostAttached) {
      bridgeState.lastHostAttached = attached;
      broadcastTapEvent('host_status', {
        hostAttached: attached,
        hostCount: hosts.length,
        tapActive: bridgeState.tapActive
      });
    }
    if (bridgeState.tapDesiredActive && entry?.hostConfirmed && entry.type === 'page') {
      if (!bridgeState.activeTapTargetId || bridgeState.activeTapTargetId === entry.id) {
        bridgeState.activeTapTargetId = entry.id;
        applyTapStateToHost(entry, true)
          .then((ok) => {
            if (!bridgeState) return;
            bridgeState.tapActive = Boolean(ok);
            if (ok) {
              bridgeState.tapRetryBackoffMs = 2000;
              bridgeState.tapRetryNextAt = 0;
              broadcastTapEvent('host_status', {
                hostAttached: true,
                hostCount: getConfirmedHostEntries().length,
                tapActive: true
              });
            } else {
              bridgeState.tapRetryBackoffMs = 2000;
              bridgeState.tapRetryNextAt = Date.now() + 2000;
            }
          })
          .catch(() => {});
      }
    }
  };
  runtimeState.onHostTargetClosed = (closedEntry) => {
    if (!bridgeState) return;
    if (closedEntry?.id && bridgeState.activeTapTargetId === closedEntry.id) {
      bridgeState.activeTapTargetId = null;
      bridgeState.tapActive = false;
    }
    const hosts = getConfirmedHostEntries();
    const count = hosts.length;
    const attached = count > 0;
    if (attached !== bridgeState.lastHostAttached) {
      bridgeState.lastHostAttached = attached;
      broadcastTapEvent('host_status', {
        hostAttached: attached,
        hostCount: count,
        tapActive: attached ? bridgeState.tapActive : false
      });
    }
    if (bridgeState.tapDesiredActive && !bridgeState.activeTapTargetId && attached) {
      resolvePrimaryHostEntry()
        .then((nextPrimary) => {
          if (!bridgeState || !nextPrimary) return;
          bridgeState.activeTapTargetId = nextPrimary.id;
          return applyTapStateToHost(nextPrimary, true).then((ok) => {
            if (bridgeState) bridgeState.tapActive = Boolean(ok);
          });
        })
        .catch(() => {});
    }
  };

  reconcileGatewayProcess(bridgeState);

  bridgeState.pollTimer = setInterval(() => {
    if (!bridgeState || bridgeState.shuttingDown || bridgeState.pollInFlight) return;
    bridgeState.pollInFlight = true;
    Promise.resolve()
      .then(async () => {
        reconcileGatewayProcess(bridgeState);
        await retryTapIfNeeded();
        await bridgeState.tunnelWatchdog?.tick().catch(() => {});
      })
      .catch(() => {})
      .finally(() => {
        if (bridgeState) bridgeState.pollInFlight = false;
      });
  }, 2000);
  bridgeState.pollTimer.unref?.();

  return bridgeState;
}

export function triggerRemoteGatewayReconcile() {
  if (bridgeState && !bridgeState.shuttingDown) {
    reconcileGatewayProcess(bridgeState);
    return true;
  }
  return false;
}

export function shutdownRemoteBridgeSync() {
  if (!bridgeState) return;
  bridgeState.shuttingDown = true;
  if (bridgeState.pollTimer) {
    clearInterval(bridgeState.pollTimer);
    bridgeState.pollTimer = null;
  }
  try {
    bridgeState.tunnelWatchdog?.stop();
  } catch {}
  bridgeState.tunnelWatchdog = null;
  stopGatewayChildSync(bridgeState);
  for (const client of Array.from(bridgeState.clients.keys())) {
    try {
      client.destroy();
    } catch {}
  }
  bridgeState.clients.clear();
  try {
    bridgeState.udsServer?.close();
  } catch {}
  safeUnlinkSocket(bridgeState.paths.sockPath);
  runtimeState.onRemoteTapEvent = null;
  runtimeState.onHostTargetInjected = null;
  runtimeState.onHostTargetClosed = null;
  bridgeState = null;
}

export async function shutdownRemoteBridge() {
  if (!bridgeState) return;
  const state = bridgeState;
  state.shuttingDown = true;
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
  try {
    state.tunnelWatchdog?.stop();
  } catch {}
  state.tunnelWatchdog = null;
  if (state.tapActive) {
    await setTapActive(false).catch(() => {});
  }
  await stopGatewayChildGracefully(state);
  for (const client of Array.from(state.clients.keys())) {
    try {
      client.destroy();
    } catch {}
  }
  state.clients.clear();
  if (state.udsServer) {
    await new Promise((resolve) => {
      try {
        state.udsServer.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }
  safeUnlinkSocket(state.paths.sockPath);
  runtimeState.onRemoteTapEvent = null;
  runtimeState.onHostTargetInjected = null;
  runtimeState.onHostTargetClosed = null;
  if (bridgeState === state) bridgeState = null;
}
