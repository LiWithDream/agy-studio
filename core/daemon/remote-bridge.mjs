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
export const DEFAULT_TAP_HEALTHY_LEASE_MS = 60_000;
const TAP_RETRY_BACKOFF_STEPS_MS = Object.freeze([2000, 4000, 8000, 10000]);
const TAP_RETRY_JITTER_RATIO = 0.2;
const TAP_RETRY_MAX_JITTER_MS = 1000;
const TAP_INVOKE_METHODS = new Set(['convo.owns', 'convo.create', 'convo.send', 'convo.approve', 'convo.cancel', 'convo.compact', 'convo.annotate', 'models.list', 'models.select']);

let bridgeState = null;
let bridgeSequence = 0;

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

export function createTapLeaseController({
  state = {},
  bridgeId = 0,
  isBridgeCurrent = () => true,
  getConfirmedHosts = getConfirmedHostEntries,
  resolvePrimaryHost = resolvePrimaryHostEntry,
  evalOnHost: evalOnHostFn = evalOnHost,
  onBroadcastHostStatus = () => {},
  now = () => Date.now(),
  random = () => Math.random(),
  tapHealthyLeaseMs = DEFAULT_TAP_HEALTHY_LEASE_MS,
  backoffStepsMs = TAP_RETRY_BACKOFF_STEPS_MS,
  jitterRatio = TAP_RETRY_JITTER_RATIO,
  maxJitterMs = TAP_RETRY_MAX_JITTER_MS,
} = {}) {
  const leaseMs = Number(tapHealthyLeaseMs) > 0 ? Number(tapHealthyLeaseMs) : DEFAULT_TAP_HEALTHY_LEASE_MS;
  const stepsMs = Array.isArray(backoffStepsMs) && backoffStepsMs.length > 0
    ? backoffStepsMs.map((n) => Math.max(1, Number(n) || 2000))
    : TAP_RETRY_BACKOFF_STEPS_MS;

  if (!state.watchedStreams) state.watchedStreams = new Map();
  state.tapDesiredActive = Boolean(state.tapDesiredActive);
  state.tapActive = Boolean(state.tapActive);
  state.tapState = state.tapDesiredActive ? 'waitingForHost' : 'off';
  state.tapLeaseUntil = 0;
  state.tapRetryNextAt = 0;
  state.tapRetryBackoffMs = stepsMs[0];
  state.activeTapTargetId = null;
  if (typeof state.lastHostAttached !== 'boolean') state.lastHostAttached = getConfirmedHosts().length > 0;
  state.shuttingDown = Boolean(state.shuttingDown);

  let desiredGeneration = 0;
  let targetGeneration = 0;
  let activeTargetRef = null;
  let activeTargetFingerprint = '';
  let backoffIdx = 0;
  let inFlightPromise = null;
  let loopQueued = false;
  let needsDisableSweep = false;
  let needsForceReenable = false;
  let pendingStatusBroadcast = false;
  let isDisposed = false;
  const injectEpochs = new WeakMap();
  const skipWatchCounts = new Map();
  const touchedEnableTargets = new Set();

  const isCurrentBridge = () => !isDisposed && Boolean(isBridgeCurrent(bridgeId));
  const isAlive = () => isCurrentBridge() && !state.shuttingDown;
  const getTargetFingerprint = (entry) =>
    entry && typeof entry === 'object'
      ? `${entry.id ?? ''}|${entry.navGen ?? 0}|${entry.trustedContextId ?? ''}|${entry.rpcToken ?? ''}|${entry.rpcSessionId ?? ''}|${injectEpochs.get(entry) || 0}`
      : '';
  const isTargetCurrent = (ref, fp, hosts = getConfirmedHosts()) =>
    Boolean(ref && fp && hosts.some((h) => h === ref && h.hostConfirmed && h.type === 'page' && getTargetFingerprint(h) === fp));
  const matchesActiveTarget = (entry) =>
    Boolean(entry && ((activeTargetRef && entry === activeTargetRef) || (entry.id && state.activeTapTargetId === entry.id)));
  const resetBackoff = () => {
    backoffIdx = 0;
    state.tapRetryBackoffMs = stepsMs[0];
    state.tapRetryNextAt = 0;
  };
  const clearActiveTarget = () => {
    state.tapActive = false;
    state.tapLeaseUntil = 0;
    state.activeTapTargetId = null;
    activeTargetRef = null;
    activeTargetFingerprint = '';
  };
  const setOffState = () => {
    clearActiveTarget();
    resetBackoff();
    needsForceReenable = false;
    pendingStatusBroadcast = false;
    state.tapState = 'off';
  };
  const transitionWaitingForHost = () => {
    clearActiveTarget();
    resetBackoff();
    needsForceReenable = false;
    state.tapState = 'waitingForHost';
  };
  const scheduleRetryBackoff = () => {
    clearActiveTarget();
    needsForceReenable = false;
    const baseMs = stepsMs[Math.min(backoffIdx, stepsMs.length - 1)];
    const jitterCap = Math.min(maxJitterMs, Math.round(baseMs * Math.max(0, Number(jitterRatio) || 0)));
    const rawRand = Number(random());
    const r = Number.isFinite(rawRand) ? Math.min(1, Math.max(0, rawRand)) : 0;
    backoffIdx = Math.min(backoffIdx + 1, stepsMs.length - 1);
    state.tapRetryBackoffMs = baseMs;
    state.tapRetryNextAt = now() + baseMs + Math.round(jitterCap * r);
    state.tapState = 'retryWait';
  };
  const handleEnableFailure = () => (getConfirmedHosts().length === 0 ? transitionWaitingForHost() : scheduleRetryBackoff());
  const syncHostAttachment = (count, tapActiveVal) => {
    const attached = count > 0;
    if (attached !== state.lastHostAttached) {
      state.lastHostAttached = attached;
      onBroadcastHostStatus({ hostAttached: attached, hostCount: count, tapActive: attached ? tapActiveVal : false });
    }
    return attached;
  };

  async function evalTapToggle(entry, enable) {
    if (!entry?.hostConfirmed || entry.type !== 'page' || !entry.rpcToken) return false;
    entry._remoteCapAt = 0;
    try {
      const expr = enable
        ? `window.__agRemoteTap ? window.__agRemoteTap.enable(${JSON.stringify({ token: entry.rpcToken, throttleMs: 150 })}) : { ok: false }`
        : 'window.__agRemoteTap ? window.__agRemoteTap.disable() : { ok: true }';
      const r = await evalOnHostFn(entry, expr, enable ? 3000 : 2500);
      return enable ? Boolean(r?.ok && r.value?.ok) : true;
    } catch {
      return false;
    } finally {
      entry._remoteCapAt = 0;
    }
  }

  async function doDisableSweep() {
    const capDesiredGen = desiredGeneration;
    const targets = Array.from(new Set([...getConfirmedHosts(), ...touchedEnableTargets].filter(Boolean)));
    touchedEnableTargets.clear();
    if (targets.length > 0) await Promise.allSettled(targets.map((entry) => evalTapToggle(entry, false)));
    if (isCurrentBridge() && desiredGeneration === capDesiredGen && !state.tapDesiredActive) setOffState();
  }

  async function doProbe(targetRef) {
    const capDesiredGen = desiredGeneration;
    const capTargetGen = targetGeneration;
    const capTargetFp = activeTargetFingerprint;
    const stillValid = () =>
      isAlive() && state.tapDesiredActive && desiredGeneration === capDesiredGen &&
      targetGeneration === capTargetGen && isTargetCurrent(targetRef, capTargetFp);
    if (!stillValid()) return;
    const capRes = await evalOnHostFn(
      targetRef,
      'window.__agRemoteTap ? window.__agRemoteTap.getCapabilities() : null',
      2500
    ).catch(() => ({ ok: false, value: null }));
    if (!stillValid()) return;
    const cap = capRes?.ok && capRes.value && typeof capRes.value === 'object' ? capRes.value : null;
    if (cap?.tapActive) {
      state.tapActive = true;
      state.tapState = 'active';
      state.activeTapTargetId = targetRef.id;
      state.tapLeaseUntil = Math.max(state.tapLeaseUntil, now() + leaseMs);
      resetBackoff();
      return;
    }
    clearActiveTarget();
    needsForceReenable = true;
    pendingStatusBroadcast = true;
    loopQueued = true;
  }

  async function doEnable(initialHosts) {
    const capDesiredGen = desiredGeneration;
    const capTargetGen = targetGeneration;
    const genUnchanged = () =>
      isAlive() && state.tapDesiredActive && desiredGeneration === capDesiredGen && targetGeneration === capTargetGen;
    needsForceReenable = false;
    clearActiveTarget();
    state.tapState = 'enabling';

    let primary = initialHosts.length === 1 ? initialHosts[0] : null;
    if (!primary && initialHosts.length > 1) {
      primary = await Promise.resolve(resolvePrimaryHost()).catch(() => null);
      if (!genUnchanged()) return;
    }
    const hostsAfterPick = getConfirmedHosts();
    if (!primary) return handleEnableFailure();

    const capTargetFp = getTargetFingerprint(primary);
    const stillValid = () => genUnchanged() && isTargetCurrent(primary, capTargetFp);
    if (!stillValid()) {
      if (genUnchanged()) handleEnableFailure();
      return;
    }

    touchedEnableTargets.add(primary);
    const otherHosts = hostsAfterPick.filter((h) => h !== primary && h.id !== primary.id);
    if (otherHosts.length > 0) {
      await Promise.allSettled(otherHosts.map((h) => evalTapToggle(h, false)));
      if (!stillValid()) return;
    }

    const enableOk = await evalTapToggle(primary, true);
    if (!stillValid()) return;
    if (!enableOk) return handleEnableFailure();

    for (const [cid, streamEntry] of Array.from(state.watchedStreams.entries())) {
      if (skipWatchCounts.has(cid) || streamEntry?.pending === true || !state.watchedStreams.has(cid)) continue;
      if (!stillValid()) return;
      const wRes = await evalOnHostFn(
        primary,
        `window.__agRemoteTap ? window.__agRemoteTap.watch(${JSON.stringify(cid)}) : { ok: false, error: "tap_not_mounted" }`,
        3000
      ).catch(() => ({ ok: false, value: null }));
      if (!stillValid()) return;
      const wErr = wRes?.value?.error || '';
      if (!wRes?.ok || wErr === 'tap_not_active' || wErr === 'tap_not_mounted' || wErr === 'disposed') {
        return handleEnableFailure();
      }
    }

    if (!stillValid()) return;
    state.tapActive = true;
    state.tapState = 'active';
    state.activeTapTargetId = primary.id;
    activeTargetRef = primary;
    activeTargetFingerprint = capTargetFp;
    state.tapLeaseUntil = now() + leaseMs;
    resetBackoff();
    if (pendingStatusBroadcast) {
      pendingStatusBroadcast = false;
      onBroadcastHostStatus({ hostAttached: true, hostCount: getConfirmedHosts().length, tapActive: true });
    }
  }

  async function runStep() {
    if (!isCurrentBridge()) return;
    if (!state.tapDesiredActive) {
      if (needsDisableSweep) {
        needsDisableSweep = false;
        await doDisableSweep();
      } else {
        setOffState();
      }
      return;
    }
    if (state.shuttingDown) return;
    const hosts = getConfirmedHosts();
    if (hosts.length === 0) return transitionWaitingForHost();

    if (state.tapState === 'active' && state.tapActive && !needsForceReenable) {
      if (isTargetCurrent(activeTargetRef, activeTargetFingerprint, hosts)) {
        if (now() < state.tapLeaseUntil) return;
        await doProbe(activeTargetRef);
        return;
      }
      clearActiveTarget();
      needsForceReenable = true;
      pendingStatusBroadcast = true;
    }
    if (state.tapState === 'retryWait' && !needsForceReenable && now() < state.tapRetryNextAt) return;
    await doEnable(hosts);
  }

  function kickLoop() {
    if (inFlightPromise) {
      loopQueued = true;
      return inFlightPromise;
    }
    inFlightPromise = (async () => {
      try {
        do {
          loopQueued = false;
          await runStep();
        } while (loopQueued && isCurrentBridge());
      } finally {
        inFlightPromise = null;
        loopQueued = false;
      }
    })();
    return inFlightPromise;
  }

  async function setDesiredActive(active, { skipWatchCid = null, allowDuringShutdown = false } = {}) {
    if (!isCurrentBridge()) return { ok: false, active: false };
    const next = Boolean(active);
    if ((next && state.shuttingDown) || (!next && state.shuttingDown && !allowDuringShutdown)) {
      return { ok: false, active: false };
    }
    if (!next) {
      state.tapDesiredActive = false;
      desiredGeneration += 1;
      needsDisableSweep = true;
      setOffState();
      state.watchedStreams.clear();
      skipWatchCounts.clear();
      await kickLoop();
      return { ok: true, active: false };
    }
    if (skipWatchCid) skipWatchCounts.set(skipWatchCid, (skipWatchCounts.get(skipWatchCid) || 0) + 1);
    try {
      const wasDesired = state.tapDesiredActive;
      if (!wasDesired) {
        state.tapDesiredActive = true;
        desiredGeneration += 1;
        needsDisableSweep = false;
        resetBackoff();
      }
      if (
        wasDesired && !inFlightPromise && !needsForceReenable &&
        state.tapState === 'active' && state.tapActive &&
        isTargetCurrent(activeTargetRef, activeTargetFingerprint)
      ) {
        return { ok: true, active: true, tapEnabledOnHost: true };
      }
      if (wasDesired && inFlightPromise) {
        await inFlightPromise;
      } else {
        resetBackoff();
        await kickLoop();
      }
      return { ok: true, active: Boolean(state.tapDesiredActive), tapEnabledOnHost: Boolean(state.tapActive) };
    } finally {
      if (skipWatchCid) {
        const left = (skipWatchCounts.get(skipWatchCid) || 0) - 1;
        if (left <= 0) skipWatchCounts.delete(skipWatchCid);
        else skipWatchCounts.set(skipWatchCid, left);
      }
    }
  }

  function tick() {
    if (!isAlive() || !state.tapDesiredActive || inFlightPromise) return Promise.resolve(false);
    const hosts = getConfirmedHosts();
    if (hosts.length === 0) {
      if (state.tapState !== 'waitingForHost' || state.tapActive || state.activeTapTargetId) transitionWaitingForHost();
      return Promise.resolve(false);
    }
    if (state.tapState === 'active' && state.tapActive && !needsForceReenable) {
      const valid = isTargetCurrent(activeTargetRef, activeTargetFingerprint, hosts);
      if (valid && now() < state.tapLeaseUntil) return Promise.resolve(false);
      if (!valid) {
        clearActiveTarget();
        needsForceReenable = true;
        pendingStatusBroadcast = true;
      }
      return kickLoop().then(() => true);
    }
    if (state.tapState === 'retryWait' && !needsForceReenable && now() < state.tapRetryNextAt) {
      return Promise.resolve(false);
    }
    pendingStatusBroadcast = true;
    return kickLoop().then(() => true);
  }

  function noteTapActivity(entry) {
    if (!isAlive() || !state.tapDesiredActive || state.tapState !== 'active' || !state.tapActive) return false;
    if (!entry || entry !== activeTargetRef || entry.id !== state.activeTapTargetId) return false;
    if (!entry.hostConfirmed || getTargetFingerprint(entry) !== activeTargetFingerprint) return false;
    state.tapLeaseUntil = Math.max(state.tapLeaseUntil, now() + leaseMs);
    return true;
  }

  function onHostTargetInjected(entry) {
    if (!isCurrentBridge()) return null;
    if (entry && typeof entry === 'object') injectEpochs.set(entry, (injectEpochs.get(entry) || 0) + 1);
    syncHostAttachment(getConfirmedHosts().length, state.tapActive);
    if (state.shuttingDown || !state.tapDesiredActive || !entry?.hostConfirmed || entry.type !== 'page') return null;
    const isActiveTarget = matchesActiveTarget(entry);
    const needsTarget = !state.activeTapTargetId || !state.tapActive || state.tapState === 'waitingForHost' || state.tapState === 'retryWait';
    if (!isActiveTarget && !needsTarget) return null;
    targetGeneration += 1;
    if (isActiveTarget) clearActiveTarget();
    resetBackoff();
    needsForceReenable = true;
    pendingStatusBroadcast = true;
    return kickLoop().then(() => true);
  }

  function onHostTargetClosed(closedEntry) {
    if (!isCurrentBridge()) return null;
    if (closedEntry) touchedEnableTargets.delete(closedEntry);
    const closedIsActive = matchesActiveTarget(closedEntry);
    if (closedIsActive) {
      targetGeneration += 1;
      clearActiveTarget();
    }
    const attached = syncHostAttachment(getConfirmedHosts().filter((h) => h !== closedEntry).length, state.tapActive);
    if (state.shuttingDown || !state.tapDesiredActive || (!closedIsActive && state.activeTapTargetId)) return null;
    resetBackoff();
    if (!attached) {
      if (!inFlightPromise) state.tapState = 'waitingForHost';
      else loopQueued = true;
      return null;
    }
    needsForceReenable = true;
    pendingStatusBroadcast = true;
    return kickLoop().then(() => true);
  }

  function notifyWatchFailure(target, errorCode = '') {
    if (!isAlive() || !state.tapDesiredActive) return null;
    const code = String(errorCode || '');
    if (code === 'invalid_cascade_id' || code === 'max_streams_reached') return null;
    if (!target || !state.activeTapTargetId || matchesActiveTarget(target)) {
      targetGeneration += 1;
      clearActiveTarget();
    }
    resetBackoff();
    needsForceReenable = true;
    pendingStatusBroadcast = true;
    return kickLoop().then(() => true);
  }

  const getStatus = () => ({
    state: state.tapState,
    tapDesiredActive: state.tapDesiredActive,
    tapActive: state.tapActive,
    activeTapTargetId: state.activeTapTargetId,
    tapLeaseUntil: state.tapLeaseUntil,
    tapRetryNextAt: state.tapRetryNextAt,
    tapRetryBackoffMs: state.tapRetryBackoffMs,
    desiredGeneration,
    targetGeneration,
    inFlight: Boolean(inFlightPromise),
  });

  const dispose = () => {
    isDisposed = true;
    loopQueued = false;
    needsDisableSweep = false;
    needsForceReenable = false;
    pendingStatusBroadcast = false;
    skipWatchCounts.clear();
    touchedEnableTargets.clear();
  };

  return { setDesiredActive, tick, noteTapActivity, onHostTargetInjected, onHostTargetClosed, notifyWatchFailure, getStatus, dispose };
}

async function setTapActive(active, opts = {}) {
  if (!bridgeState?.tapController) return { ok: false, active: false };
  return bridgeState.tapController.setDesiredActive(Boolean(active), opts);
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

function resolveSnapshotStepMeta(raw, steps) {
  const totalSteps = Number.isInteger(raw?.totalSteps) && raw.totalSteps >= 0 ? raw.totalSteps : undefined;
  const rawLast = Number.isInteger(raw?.lastStepIdx) && raw.lastStepIdx >= 0 ? raw.lastStepIdx : undefined;
  const tailIdx =
    Array.isArray(steps) &&
    steps.length > 0 &&
    Number.isInteger(steps[steps.length - 1]?.idx) &&
    steps[steps.length - 1].idx >= 0
      ? steps[steps.length - 1].idx
      : undefined;
  return { totalSteps, lastStepIdx: rawLast ?? tailIdx };
}

function attachDiskSnapshotStepMeta(diskSnap) {
  const { totalSteps, lastStepIdx } = resolveSnapshotStepMeta(diskSnap, diskSnap?.steps);
  if (totalSteps !== undefined) diskSnap.totalSteps = totalSteps;
  if (lastStepIdx !== undefined) diskSnap.lastStepIdx = lastStepIdx;
  return diskSnap;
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
      return attachDiskSnapshotStepMeta(diskPage);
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
          return attachDiskSnapshotStepMeta(diskSnap);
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
      const { totalSteps, lastStepIdx } = resolveSnapshotStepMeta(r.value, enrichedSteps);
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
        ...(totalSteps !== undefined ? { totalSteps } : {}),
        ...(lastStepIdx !== undefined ? { lastStepIdx } : {}),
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
  return attachDiskSnapshotStepMeta(disk);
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

      streamEntry = { owners: new Set([client]), readyPromise: null, pending: true };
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
          const errCode = r.value?.error || r.error || 'watch_failed';
          bridgeState?.tapController?.notifyWatchFailure(target, errCode)?.catch?.(() => {});
          throw Object.assign(new Error(errCode), { code: errCode });
        }
        streamEntry.pending = false;
        bridgeState?.tapController?.noteTapActivity(target);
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

function handleTapBindingEvent(parsed, entry = null) {
  if (!bridgeState || !parsed || typeof parsed !== 'object') return;
  const kind = parsed.kind;
  if (kind !== 'summaries' && kind !== 'stream' && kind !== 'host_status') return;
  if (entry) {
    bridgeState.tapController?.noteTapActivity(entry);
  }
  let data = parsed.data && typeof parsed.data === 'object' ? parsed.data : {};
  if (kind === 'host_status' || (kind === 'summaries' && data.globalPreset !== undefined)) {
    for (const hostEntry of getConfirmedHostEntries()) {
      if (kind === 'host_status' || hostEntry._remoteCap?.globalPreset !== data.globalPreset) {
        hostEntry._remoteCapAt = 0;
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

export async function initRemoteBridge({ env = process.env, gatewayScript, tapHealthyLeaseMs, now, random } = {}) {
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

  const bridgeId = ++bridgeSequence;
  const state = {
    bridgeId,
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
    tapState: 'off',
    tapLeaseUntil: 0,
    tapRetryNextAt: 0,
    tapRetryBackoffMs: TAP_RETRY_BACKOFF_STEPS_MS[0],
    activeTapTargetId: null,
    tapController: null,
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
  bridgeState = state;
  state.tunnelWatchdog = createTunnelWatchdog({ remoteDir: state.paths.remoteDir, env });
  state.tapController = createTapLeaseController({
    state,
    bridgeId,
    isBridgeCurrent: () => bridgeState === state,
    onBroadcastHostStatus: (payload) => {
      if (bridgeState === state) broadcastTapEvent('host_status', payload);
    },
    ...(tapHealthyLeaseMs !== undefined ? { tapHealthyLeaseMs } : {}),
    ...(typeof now === 'function' ? { now } : {}),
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

  reconcileGatewayProcess(state);

  state.pollTimer = setInterval(() => {
    if (bridgeState !== state || state.shuttingDown || state.pollInFlight) return;
    state.pollInFlight = true;
    Promise.resolve()
      .then(async () => {
        reconcileGatewayProcess(state);
        state.tapController?.tick().catch(() => {});
        await state.tunnelWatchdog?.tick().catch(() => {});
      })
      .catch(() => {})
      .finally(() => {
        if (bridgeState === state) state.pollInFlight = false;
      });
  }, 2000);
  state.pollTimer.unref?.();

  return state;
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
    bridgeState.tapController?.dispose();
  } catch {}
  bridgeState.tapController = null;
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
  if (state.tapActive || state.tapDesiredActive || state.tapController?.getStatus().inFlight) {
    await state.tapController?.setDesiredActive(false, { allowDuringShutdown: true }).catch(() => {});
  }
  try {
    state.tapController?.dispose();
  } catch {}
  state.tapController = null;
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
