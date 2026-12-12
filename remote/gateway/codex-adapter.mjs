/**
 * MAGA Remote Gateway — Codex CDP & Offline Disk Orchestration Adapter
 * Zero third-party dependencies (Node >= 22 built-ins only).
 * Routes live operations exclusively through Desktop CDP (electronBridge + DOM validation)
 * and degrades read-only to ~/.codex/ SQLite + rollout JSONL when Desktop is offline.
 */
import crypto from 'node:crypto';
import { getDownloadLimitBytes } from '../shared/protocol.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { getRemotePaths, readJsonSafe, writeJsonAtomic } from '../shared/fs-paths.mjs';
import { createCodexCdpClient } from './codex-cdp-client.mjs';
import { createCodexDiskFallback, createCodexPrefsStore } from './codex-disk-fallback.mjs';
import { createCodexInbox } from './codex-inbox.mjs';
import { createThreadVisibility } from './codex-thread-visibility.mjs';
import { createBackgroundTasks } from './codex-background-tasks.mjs';
import {
  CODEX_PINNED_SECTION_ID, buildAnsweredQaStepFromInbox, buildCollaborationModePayload, buildInboxRpcResponse,
  buildProjectPathIndex, extractPlanAnswerText, findCreatedCodexProject, formatAsyncQuestionReply,
  inferPermissionMode, isBlockedSystemDir, isPathInsideDir, isPinnedSection, isUncOrDevicePath, normalizeModels,
  normalizeProject, normalizeSandboxMode, normalizeSandboxPolicy, normalizeThread, normalizeThreadStatus,
  resolvePermissionSpec, toMs, validateCreateProjectInput,
} from './codex-normalizer.mjs';
import { createCodexQuotaClient } from './codex-quota.mjs';
import { createCodexEvents } from './codex-events.mjs';
import { createCodexTurns } from './codex-turns.mjs';
import { createCodexQueue } from './codex-queue.mjs';
import { createCodexSnapshots } from './codex-snapshots.mjs';

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024, MAX_DOWNLOAD_BYTES = getDownloadLimitBytes('codex'), MAX_DIFF_BYTES = 180 * 1024, MAX_SEEN_COMPLETED_ITEMS = 500;
const toCount = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : 0);
const STREAM_CHANNEL_MAP = Object.freeze({ 'item/agentMessage/delta': 'agentMessage', 'item/plan/delta': 'plan', 'item/commandExecution/outputDelta': 'commandExecution', 'item/fileChange/outputDelta': 'fileChange', 'item/reasoning/summaryTextDelta': 'reasoningSummary', 'item/reasoning/textDelta': 'reasoningText' });

const pickCfg = (c) => (c && typeof c === 'object' && c.codex && typeof c.codex === 'object' ? c.codex : (c && typeof c === 'object' ? c : {}));
const makeId = (p) => `${p}-${crypto.randomBytes(8).toString('hex')}`;
const fail = (code) => Object.assign(new Error(code), { code });
const isMethodMissing = (err) => Boolean(err?.isMethodNotFound || err?.rpcCode === -32601);
const isInvalidParamsErr = (err) => err?.rpcCode === -32602 || /invalid params/i.test(String(err?.message || ''));
const isThreadNotLoadedErr = (err) => /thread\s+not\s+found|not\s*loaded/i.test(String(err?.message || err?.detail || ''));

export function createCodexAdapter({
  config = {}, remoteDir = null, audit = null,
  cdpClient: injectedCdpClient = null, diskFallback: injectedDiskFallback = null,
  quotaClient: injectedQuotaClient = null, inbox: injectedInbox = null,
  cdpDiscoverer = null, httpGetJson = undefined, fetchImpl = undefined, wsFactory = undefined, execFileImpl = undefined,
  codexHome = '', env = process.env, platform = process.platform, now = Date.now,
} = {}) {
  const cfg = pickCfg(config);
  const paths = getRemotePaths(remoteDir);
  const uploadSubdir = String(cfg.uploadSubdir || '.agy-codex-uploads').replace(/[\\/]/g, '').trim() || '.agy-codex-uploads';
  const streamBatchMs = Number(cfg.streamBatchDelayMs) >= 0 ? Number(cfg.streamBatchDelayMs) : 30;
  const autoStartQueueDelayMs = Number(cfg.autoStartQueueDelayMs) >= 0 ? Number(cfg.autoStartQueueDelayMs) : 350;
  const localProjectsFile = path.join(paths.remoteDir, 'codex-projects.json');
  const prefsFile = path.join(paths.remoteDir, 'codex-prefs.json');

  const deltaListeners = new Set(), projectsById = new Map(), threadsById = new Map();
  let projectPathIndex = [];
  const activeTurnByThread = new Map(), activeTurnAtByThread = new Map(), completedTurnIds = new Set();
  const lastPlanItemByThread = new Map(), interruptedTurnIds = new Set(), interruptedThreadIds = new Set();
  const queuesByThread = new Map(), tokenUsageByThread = new Map(), streamsByThread = new Map(), pendingStreamBatches = new Map();
  const queueAutoTimers = new Map(), queueStartLocks = new Set(), startedQueueIds = new Set(), localProjectOverrides = new Map();
  const setActiveTurn = (tid, turnId) => { if (!tid || !turnId || completedTurnIds.has(turnId)) return false; activeTurnByThread.set(tid, turnId); activeTurnAtByThread.set(tid, now()); return true; };
  const clearActiveTurn = (tid, doneId = '') => { if (doneId) { if (completedTurnIds.size >= 200) completedTurnIds.delete(completedTurnIds.values().next().value); completedTurnIds.add(doneId); } if (tid) { activeTurnByThread.delete(tid); activeTurnAtByThread.delete(tid); } };
  const isTerminalTurnSt = (s) => /^(completed|interrupted|failed|error|canceled)$/i.test(String(s || ''));
  const localReadCleared = new Map(), liveCountsByThread = new Map(), seenCompletedItemsByThread = new Map(), liveAnsweredQaByThread = new Map();
  const referencedFilesByThread = new Map(), silentHeartbeatTurnByThread = new Map();
  const pendingMetaByThread = new Map(), pendingResumeByThread = new Map(), turnStartWaiters = new Map();
  const desktopSidebarProjectsById = new Map(), desktopSidebarProjectsByLabel = new Map();
  let livePinnedIds = null, liveProjectAssignments = null, liveProjectlessIds = null;
  let pinnedSectionId = '', pinnedSectionSupported = null, pinnedSectionPromise = null;
  let streamFlushTimer = null, probePromise = null, projectsFetchPromise = null, prewarmPromise = null, prewarmedForAttach = false;
  let lastProbeAtMs = 0, triedInitialConnect = false, activeDesktopThreadId = '', desktopActiveTracked = false, accountSummary = null;
  let modelCatalog = { models: [], defaultModel: null, collaborationModes: [] };
  const capabilities = { projectsApi: true, planModeApi: true, nativeQueueApi: true, timelinePaginationApi: true };

  const diskFallback = injectedDiskFallback || createCodexDiskFallback({ codexHome: codexHome || cfg.codexHome || '', env, now });
  const prefsStore = createCodexPrefsStore(prefsFile, readJsonSafe, writeJsonAtomic);
  const visibility = createThreadVisibility(diskFallback);

  const emitDelta = (kind, data) => {
    // Both channels can independently trigger a completion alert, including on Android.
    if (kind === 'codex_turn' && visibility.isInternal(data.threadId)) return;
    if (kind === 'codex_summaries' && Array.isArray(data.changed)) {
      const changed = data.changed.filter((row) => !visibility.isInternal(row.id));
      if (!changed.length && !data.removed?.length) return;
      if (changed.length !== data.changed.length) data = { ...data, changed };
    }
    const payload = { kind, ts: now(), data };
    for (const fn of deltaListeners) { try { fn(payload); } catch {} }
  };
  const loadPinnedSet = () => {
    const gs = diskFallback.readGlobalState(projectsById);
    const set = new Set(livePinnedIds ?? gs.pinnedIds);
    const prefs = prefsStore.readPrefsSafe();
    if (Array.isArray(prefs.pinnedThreadIds)) for (const id of prefs.pinnedThreadIds) set.add(String(id));
    return set;
  };
  const loadUnreadSet = () => prefsStore.loadUnreadSet();
  const saveUnreadFallback = (threadId, unread) => prefsStore.saveUnreadFallback(threadId, unread);
  const syncProjectIndex = (list) => {
    projectsById.clear();
    for (const p of list) if (p?.id) projectsById.set(p.id, p);
    projectPathIndex = buildProjectPathIndex(list);
  };
  const getThreadContext = (threadId) => {
    const t = threadsById.get(threadId);
    const proj = t?.projectId ? projectsById.get(t.projectId) : null;
    return { threadId, projectId: t?.projectId || proj?.id || '', projectName: proj?.name || t?.projectName || '', threadTitle: t?.title || '' };
  };

  const inbox = injectedInbox || createCodexInbox({ audit, now, onChanged: (data) => emitDelta('codex_inbox', data) });

  function resolveThreadCounts(threadId, histMap = null, { minStepCount = 0, minTurnCount = 0 } = {}) {
    const hist = histMap?.get(threadId);
    const live = liveCountsByThread.get(threadId);
    const cached = threadsById.get(threadId);
    return {
      stepCount: Math.max(toCount(hist?.stepCount), toCount(live?.stepCount), toCount(cached?.stepCount), toCount(minStepCount)),
      turnCount: Math.max(toCount(hist?.turnCount), toCount(live?.turnCount), toCount(cached?.turnCount), toCount(minTurnCount)),
    };
  }

  function getSingleThreadHistCounts(threadId) {
    const hc = typeof diskFallback.getThreadHistoryCounts === 'function'
      ? diskFallback.getThreadHistoryCounts(threadId)
      : diskFallback.loadHistoryCounts?.()?.get(threadId);
    return hc ? new Map([[threadId, hc]]) : new Map();
  }

  // Desktop IDs can be legacy IDs. Compare desktop snapshots to each other.
  let sidebarMembership = null, sidebarRevision = 0;
  const membershipOf = (rows) => JSON.stringify(rows.map(p => JSON.stringify([p?.id, p?.label])).sort());

  function updateDesktopSidebarProjects(sidebarProjects) {
    if (!Array.isArray(sidebarProjects)) return false;
    sidebarMembership ??= membershipOf(sidebarProjects);
    const gs = diskFallback.readGlobalState(projectsById);
    const legacyToApp = gs.legacyToApp instanceof Map ? gs.legacyToApp : new Map();
    desktopSidebarProjectsById.clear();
    desktopSidebarProjectsByLabel.clear();
    sidebarProjects.forEach((entry, idx) => {
      if (!entry || typeof entry !== 'object') return;
      const rawId = String(entry.id || '').trim();
      const label = String(entry.label || '').trim();
      const item = {
        id: rawId,
        appId: rawId ? (legacyToApp.get(rawId) || rawId) : '',
        label,
        collapsed: Boolean(entry.collapsed),
        visibleCount: toCount(entry.visibleCount),
        firstThreadId: String(entry.firstThreadId || ''),
        hasShowMore: Boolean(entry.hasShowMore),
        hasShowLess: Boolean(entry.hasShowLess),
        showMoreLabel: String(entry.showMoreLabel || '').trim(),
        order: Number.isFinite(Number(entry.order)) ? Math.floor(Number(entry.order)) : idx,
      };
      if (item.appId) desktopSidebarProjectsById.set(item.appId, item);
      if (rawId && rawId !== item.appId) desktopSidebarProjectsById.set(rawId, item);
      if (label) {
        if (!desktopSidebarProjectsByLabel.has(label)) desktopSidebarProjectsByLabel.set(label, item);
        const lower = label.toLowerCase();
        if (!desktopSidebarProjectsByLabel.has(lower)) desktopSidebarProjectsByLabel.set(lower, item);
      }
    });
    return true;
  }

  function enrichProjectSidebarState(proj, gs = diskFallback.readGlobalState(projectsById)) {
    if (!proj || typeof proj !== 'object') return proj;
    const { collapsed: _c, firstThreadId: _first, visibleLimit: _vl, expandedMore: _em, showMoreLabel: _sm, sidebarOrder: _so, hasShowMore: _hm, hasShowLess: _hl, ...base } = proj;
    const pid = String(base.id || '').trim();
    const pname = String(base.name || '').trim();
    const metaLegacy = String(base.metadata?.legacyProjectId || base.metadata?.legacyId || '').trim();
    const live = (pid && desktopSidebarProjectsById.get(pid))
      || (metaLegacy && desktopSidebarProjectsById.get(metaLegacy))
      || (pname && (desktopSidebarProjectsByLabel.get(pname) || desktopSidebarProjectsByLabel.get(pname.toLowerCase())))
      || null;
    const expanded = gs?.expandedByProjectId instanceof Map ? gs.expandedByProjectId : null;
    const gsKey = [pid, metaLegacy, pname].find((k) => k && expanded?.has(k));
    const out = { ...base };
    if (live) {
      out.collapsed = Boolean(live.collapsed);
      out.sidebarOrder = live.order;
      out.hasShowMore = !out.collapsed && Boolean(live.hasShowMore);
      out.hasShowLess = !out.collapsed && Boolean(live.hasShowLess);
      if (!out.collapsed) {
        if (live.firstThreadId) out.firstThreadId = live.firstThreadId;
        if (live.hasShowMore) {
          out.expandedMore = false;
          if (live.visibleCount > 0) out.visibleLimit = live.visibleCount;
          if (live.showMoreLabel) out.showMoreLabel = live.showMoreLabel;
        } else if (live.visibleCount > 0 || live.hasShowLess) {
          out.expandedMore = true;
        }
      }
    } else if (gsKey) {
      out.collapsed = !expanded.get(gsKey);
    } else if (typeof proj.collapsed === 'boolean') {
      out.collapsed = proj.collapsed;
    }
    return out;
  }

  function enrichProjects(list) {
    const gs = diskFallback.readGlobalState(projectsById);
    return (Array.isArray(list) ? list : []).map((p) => enrichProjectSidebarState(p, gs));
  }

  function publishSidebarProjects(sidebarProjects) {
    if (Array.isArray(sidebarProjects)) updateDesktopSidebarProjects(sidebarProjects);
    const baseList = projectsById.size > 0 ? Array.from(projectsById.values()) : (diskFallback.listProjects().projects || []);
    const projects = enrichProjects(baseList);
    if (projects.length > 0) syncProjectIndex(projects);
    emitDelta('codex_projects', { projects });
    return projects;
  }

  async function handleSidebarChange(rows) {
    const membership = membershipOf(rows);
    if (membership === sidebarMembership) {
      publishSidebarProjects(rows);
      return;
    }
    sidebarMembership = membership;
    const revision = ++sidebarRevision;
    updateDesktopSidebarProjects(rows);
    // An in-flight request may predate the mutation. Only the latest change needs a follow-up.
    if (projectsFetchPromise) await projectsFetchPromise.catch(() => {});
    if (revision !== sidebarRevision) return;
    try {
      const { projects } = await listProjects();
      if (revision === sidebarRevision) emitDelta('codex_projects', { projects });
    } catch {
      if (revision === sidebarRevision) {
        sidebarMembership = null;
        publishSidebarProjects();
      }
    }
  }

  function flushStreamBatch() {
    if (streamFlushTimer) { clearTimeout(streamFlushTimer); streamFlushTimer = null; }
    if (pendingStreamBatches.size === 0) return;
    const items = Array.from(pendingStreamBatches.values());
    pendingStreamBatches.clear();
    for (const entry of items) emitDelta('codex_stream', entry);
  }

  function queueStreamDelta({ threadId, turnId, itemId, channel, delta, index }) {
    if (!threadId || !itemId || typeof delta !== 'string' || !delta) return;
    if (activeTurnByThread.has(threadId)) activeTurnAtByThread.set(threadId, now());
    let tStream = streamsByThread.get(threadId);
    if (!tStream) { tStream = { itemsById: new Map() }; streamsByThread.set(threadId, tStream); }
    let cur = tStream.itemsById.get(itemId);
    if (!cur) { cur = { key: `${turnId}:${itemId}`, threadId, turnId, itemId, channel, text: '' }; tStream.itemsById.set(itemId, cur); }
    cur.text += delta;
    const batchKey = `${threadId}|${turnId}|${itemId}|${channel}|${index ?? ''}`;
    const existing = pendingStreamBatches.get(batchKey);
    if (existing) existing.delta += delta;
    else pendingStreamBatches.set(batchKey, { threadId, turnId, itemId, channel, delta, ...(index !== undefined ? { index } : {}) });
    if (!streamFlushTimer) { streamFlushTimer = setTimeout(flushStreamBatch, streamBatchMs); streamFlushTimer.unref?.(); }
  }

  const clearQueueAutoTimer = (threadId) => {
    const t = queueAutoTimers.get(threadId);
    if (t) { clearTimeout(t); queueAutoTimers.delete(threadId); }
  };

  function clearVolatileSessionState(reason) {
    backgroundTasks.reset();
    for (const m of [activeTurnByThread, activeTurnAtByThread, completedTurnIds, lastPlanItemByThread, streamsByThread, pendingStreamBatches, pendingMetaByThread, pendingResumeByThread, silentHeartbeatTurnByThread, desktopSidebarProjectsById, desktopSidebarProjectsByLabel]) m.clear();
    if (streamFlushTimer) { clearTimeout(streamFlushTimer); streamFlushTimer = null; }
    for (const t of queueAutoTimers.values()) clearTimeout(t);
    queueAutoTimers.clear();
    interruptedThreadIds.clear();
    activeDesktopThreadId = ''; desktopActiveTracked = false; pinnedSectionId = ''; pinnedSectionSupported = null; pinnedSectionPromise = null;
    sidebarMembership = null; sidebarRevision++;
    projectsFetchPromise = null; prewarmPromise = null; prewarmedForAttach = false; lastProbeAtMs = 0;
    inbox.closeAll(reason);
  }

  function handleServerRequest({ id, method, params, threadTitle = '' }) {
    const ctx = getThreadContext(String(params?.threadId || ''));
    if (!ctx.threadTitle && threadTitle) ctx.threadTitle = String(threadTitle);
    inbox.registerRequest(id, method, params, ctx);
  }

  function handleAutoResolutionChanged(evt) {
    if (evt?.change) inbox.updateAutoResolution(String(evt.change.conversationId || evt.change.threadId || ''), evt.change);
    if (Array.isArray(evt?.pendingRequests)) {
      for (const req of evt.pendingRequests) {
        if (req) inbox.updateAutoResolution(String(req.conversationId || ''), { kind: 'updated', requestId: req.requestId, resolutionState: req.resolutionState });
      }
    }
  }

  function resolveUiActiveThreadId(ui) {
    if (!ui || typeof ui !== 'object') return '';
    if (typeof ui.activeThreadId === 'string') return ui.activeThreadId.trim();
    if (ui.selectedSidebar?.isClientDraft) return '';
    const rawSel = String(ui.selectedSidebar?.threadId || ui.selectedSidebar?.rawThreadId || '').trim();
    if (rawSel && !rawSel.includes(':client-new-thread:')) {
      const colon = rawSel.indexOf(':');
      const clean = colon >= 0 ? rawSel.slice(colon + 1).trim() : rawSel;
      if (clean) return clean;
    }
    return String(ui.visibleResponseThreadId || '').trim();
  }

  function setActiveDesktopThreadId(nextId, { emit = true } = {}) {
    const clean = String(nextId || '').trim();
    const prev = activeDesktopThreadId;
    desktopActiveTracked = true;
    activeDesktopThreadId = clean;
    if (prev === clean) return false;
    if (prev) {
      const oldCached = threadsById.get(prev);
      if (oldCached) oldCached.isDesktopActive = false;
    }
    if (clean) {
      const newCached = threadsById.get(clean);
      if (newCached) newCached.isDesktopActive = true;
    }
    if (emit) emitDelta('codex_status', getStatus());
    return true;
  }

  function handleTapEvent(evt) {
    if (!evt || typeof evt !== 'object') return;
    if (evt.type === 'persisted-atom-updated') {
      if (evt.key === 'pinned-thread-ids' && Array.isArray(evt.value)) livePinnedIds = new Set(evt.value.map(String));
      else if (evt.key === 'thread-project-assignments' && evt.value && typeof evt.value === 'object') liveProjectAssignments = evt.value;
      else if (evt.key === 'projectless-thread-ids' && Array.isArray(evt.value)) liveProjectlessIds = new Set(evt.value.map(String));
    } else if (evt.type === 'desktop-active-thread-changed') {
      setActiveDesktopThreadId(evt.activeThreadId ?? evt.visibleResponseThreadId ?? '', { emit: true });
    } else if (evt.type === 'local-thread-activity-changed') {
      const tid = String(evt.threadId || evt.conversationId || '').trim();
      if (tid && evt.active === true && !desktopActiveTracked) setActiveDesktopThreadId(tid, { emit: true });
    } else if (evt.type === 'sidebar_projects_changed' && Array.isArray(evt.sidebarProjects)) {
      void handleSidebarChange(evt.sidebarProjects);
    }
  }

  let lastAttached = false;
  function handleCdpStateChange(st) {
    const attached = Boolean(st?.hostAttached || st?.state === 'ready');
    if (st?.activeDesktopThreadId !== undefined) setActiveDesktopThreadId(st.activeDesktopThreadId, { emit: false });
    if (Array.isArray(st?.sidebarProjects)) updateDesktopSidebarProjects(st.sidebarProjects);
    if (lastAttached && !attached) clearVolatileSessionState(st?.expected ? 'gateway_closed' : 'desktop_offline');
    lastAttached = attached;
    emitDelta('codex_status', getStatus());
    if (attached && lastProbeAtMs === 0) void probeCapabilities().catch(() => {});
    if (attached && cfg.autoStart && !prewarmedForAttach) void prewarmCaches().catch(() => {});
  }

  const cdpClient = injectedCdpClient || createCodexCdpClient({
    config: cfg, remoteDir: paths.remoteDir, audit, onNotification: (event) => handleNotification(event), onServerRequest: handleServerRequest,
    onAutoResolutionChanged: handleAutoResolutionChanged, onTapEvent: handleTapEvent, onStateChange: handleCdpStateChange,
    cdpDiscoverer, ...(httpGetJson ? { httpGetJson } : {}), ...(fetchImpl ? { fetchImpl } : {}), ...(wsFactory ? { wsFactory } : {}), ...(execFileImpl ? { execFileImpl } : {}),
    env, platform, now,
  });

  const isHostAttached = () => Boolean(cdpClient.getStatus()?.hostAttached);
  const backgroundTasks = createBackgroundTasks({ client: cdpClient, threads: threadsById, isOnline: isHostAttached, emit: emitDelta, now });

  const quotaClient = injectedQuotaClient || createCodexQuotaClient({
    config: cfg,
    getLocalRateLimits: () => (isHostAttached() ? cdpClient.rpc('account/rateLimits/read', {}, { timeoutMs: 4000 }) : Promise.resolve(null)),
    getLocalAccount: () => (isHostAttached() ? cdpClient.rpc('account/read', {}, { timeoutMs: 4000 }) : Promise.resolve(null)),
    now,
  });

  async function requestProjectList(limit = 100) {
    try { return await cdpClient.rpc('project/list', { limit, sortKey: 'position', sortDirection: 'asc' }, { timeoutMs: limit <= 50 ? 5000 : 8000 }); }
    catch (err) {
      if (!isInvalidParamsErr(err)) throw err;
      return cdpClient.rpc('project/list', { limit }, { timeoutMs: limit <= 50 ? 5000 : 8000 });
    }
  }

  async function refreshDesktopUiActiveThread(opts) {
    if (!isHostAttached()) return null;
    const ui = await cdpClient.inspectDesktopUi(opts).catch(() => null);
    if (ui && typeof ui === 'object') {
      setActiveDesktopThreadId(resolveUiActiveThreadId(ui), { emit: true });
      if (Array.isArray(ui.sidebarProjects)) updateDesktopSidebarProjects(ui.sidebarProjects);
    }
    return ui;
  }

  async function resolvePinnedSectionId() {
    if (pinnedSectionSupported === false) return '';
    if (pinnedSectionId || !isHostAttached()) return pinnedSectionId;
    if (pinnedSectionPromise) return pinnedSectionPromise;
    pinnedSectionPromise = (async () => {
      let cursor = null, fallbackMatch = '';
      for (let page = 0; page < 10; page += 1) {
        let res;
        try { res = await cdpClient.rpc('threadSection/list', { cursor, limit: 100 }, { timeoutMs: 5000 }); }
        catch (err) { if (isMethodMissing(err)) { pinnedSectionSupported = false; return ''; } throw err; }
        if (!Array.isArray(res?.data)) { if (page === 0) { pinnedSectionSupported = false; return ''; } break; }
        const exact = res.data.find((s) => String(s?.id || '').trim() === CODEX_PINNED_SECTION_ID);
        if (exact?.id) { pinnedSectionId = String(exact.id).trim(); pinnedSectionSupported = true; return pinnedSectionId; }
        if (!fallbackMatch) {
          const byName = res.data.find((s) => String(s?.name || '').trim().toLowerCase() === 'pinned');
          if (byName?.id) fallbackMatch = String(byName.id).trim();
        }
        cursor = res?.nextCursor ?? null;
        if (!cursor) break;
      }
      pinnedSectionSupported = true;
      if (fallbackMatch) pinnedSectionId = fallbackMatch;
      return pinnedSectionId;
    })().finally(() => { pinnedSectionPromise = null; });
    return pinnedSectionPromise;
  }

  async function probeCapabilities() {
    if (!isHostAttached()) return capabilities;
    if (probePromise) return probePromise;
    probePromise = (async () => {
      capabilities.nativeQueueApi = true;
      capabilities.timelinePaginationApi = true;
      const [collabRes, modelRes, acctRes] = await Promise.allSettled([
        cdpClient.rpc('collaborationMode/list', {}, { timeoutMs: 5000 }),
        cdpClient.rpc('model/list', { limit: 100 }, { timeoutMs: 5000 }),
        cdpClient.rpc('account/read', {}, { timeoutMs: 4000 }),
        resolvePinnedSectionId().catch(() => ''),
        refreshDesktopUiActiveThread(),
      ]);
      const collabVal = collabRes.status === 'fulfilled' ? collabRes.value : {};
      if (collabRes.status === 'fulfilled') capabilities.planModeApi = true;
      else if (isMethodMissing(collabRes.reason)) capabilities.planModeApi = false;
      if (modelRes.status === 'fulfilled') modelCatalog = normalizeModels(modelRes.value, collabVal);
      if (acctRes.status === 'fulfilled') accountSummary = acctRes.value?.account || null;
      if (projectsById.size > 0) syncProjectIndex(enrichProjects(Array.from(projectsById.values())));
      lastProbeAtMs = now();
      emitDelta('codex_status', getStatus());
      return capabilities;
    })().finally(() => { probePromise = null; });
    return probePromise;
  }

  function prewarmCaches() {
    if (!isHostAttached()) return Promise.resolve();
    if (prewarmPromise) return prewarmPromise;
    prewarmedForAttach = true;
    prewarmPromise = Promise.allSettled([
      projectsById.size === 0 ? listProjects().catch(() => null) : Promise.resolve(null),
      listThreads({ limit: 50 }).catch(() => null),
    ]).finally(() => { prewarmPromise = null; });
    return prewarmPromise;
  }

  function getStatus() {
    const cdpSt = cdpClient.getStatus() || {};
    const attached = Boolean(cdpSt.hostAttached || cdpSt.connected || cdpSt.state === 'ready');
    const rawState = String(cdpSt.state || 'offline');
    const state = attached ? 'ready' : (rawState === 'connecting' || rawState === 'error' ? rawState : 'offline');
    return {
      ok: true, mode: 'cdp', state, connected: attached, hostAttached: attached, source: attached ? 'cdp' : 'disk',
      cdpPort: Number(cdpSt.cdpPort || 0), windowTitle: String(cdpSt.windowTitle || ''),
      activeDesktopThreadId: desktopActiveTracked ? activeDesktopThreadId : (activeDesktopThreadId || String(cdpSt.activeDesktopThreadId || '')),
      version: String(cdpSt.browserVersion || ''), capabilities: { ...capabilities },
      account: accountSummary, defaultModel: modelCatalog.defaultModel, lastProbeAtMs,
      lastError: cdpSt.lastError || null, error: cdpSt.lastError || null,
    };
  }

  async function ensureStarted() {
    triedInitialConnect = true;
    const cdpSt = cdpClient.getStatus();
    if (cdpSt?.state === 'ready' && cdpSt.connected && lastProbeAtMs > 0) {
      return getStatus();
    }
    await cdpClient.ensureConnected();
    if (isHostAttached()) {
      if (lastProbeAtMs === 0) void probeCapabilities().catch(() => {});
      if (cfg.autoStart && !prewarmedForAttach) void prewarmCaches().catch(() => {});
    }
    return getStatus();
  }

  async function reconnect() {
    triedInitialConnect = true;
    clearVolatileSessionState('cdp_reconnecting');
    tokenUsageByThread.clear();
    liveCountsByThread.clear();
    seenCompletedItemsByThread.clear();
    diskFallback.invalidateCountsCache?.();
    await cdpClient.reconnect();
    if (isHostAttached()) {
      if (lastProbeAtMs === 0) void probeCapabilities().catch(() => {});
      if (cfg.autoStart && !prewarmedForAttach) void prewarmCaches().catch(() => {});
    }
    return getStatus();
  }

  async function ensureOnline() {
    if (!isHostAttached() && !triedInitialConnect) await ensureStarted();
    return isHostAttached();
  }

  async function requireDesktop() {
    if (!(await ensureOnline())) throw fail('codex_desktop_offline');
  }

  async function close() {
    clearVolatileSessionState('gateway_closed');
    for (const m of [liveCountsByThread, seenCompletedItemsByThread, liveAnsweredQaByThread, referencedFilesByThread, silentHeartbeatTurnByThread]) m.clear();
    await cdpClient.close();
  }

  function toNormalizedThread(rawT, { hints = diskFallback.readGlobalState(projectsById), histCounts = null, pinnedSet = null, unreadOverride = undefined, minStepCount = 0, minTurnCount = 0, extra = {} } = {}) {
    visibility.observe(rawT);
    const tid = String(rawT?.id || '');
    const cached = threadsById.get(tid) || null;
    const hasLocalPid = localProjectOverrides.has(tid);
    const localPid = hasLocalPid ? localProjectOverrides.get(tid) : '';
    const rawAssign = liveProjectAssignments && liveProjectAssignments[tid];
    const assignedProjectId = (rawAssign && typeof rawAssign === 'object' ? String(rawAssign.projectId || '') : '') || hints.assignedByThread.get(tid) || '';
    const isProjectless = liveProjectlessIds ? liveProjectlessIds.has(tid) : hints.projectlessIds.has(tid);
    const ic = inbox.listItems({ threadId: tid }).counts;
    const counts = resolveThreadCounts(tid, histCounts, { minStepCount, minTurnCount });
    const rawEntry = {
      ...(rawT || {}),
      ...(cached?.preview && !rawT?.preview ? { preview: cached.preview } : {}),
      ...(hasLocalPid ? { projectId: localPid || null } : (cached?.projectId && !rawT?.projectId ? { projectId: cached.projectId } : {})),
    };
    const activeTurnId = activeTurnByThread.get(tid) ?? null;
    const effectiveExtra = { ...extra };
    if (activeTurnByThread.has(tid) && !effectiveExtra.statusOverride && !normalizeThreadStatus(rawT?.status).isRunning) {
      effectiveExtra.statusOverride = { type: 'active', activeFlags: [] };
    }
    const rawApproval = effectiveExtra.approvalPolicy ?? rawT?.approvalPolicy ?? cached?.approvalPolicy ?? '';
    const rawSandboxPolicy = normalizeSandboxPolicy(
      effectiveExtra.sandboxPolicy ?? rawT?.sandboxPolicy ?? effectiveExtra.sandbox ?? rawT?.sandbox ?? cached?.sandboxPolicy
    );
    const rawPermMode = String(effectiveExtra.permissionMode ?? rawT?.permissionMode ?? '').trim()
      || inferPermissionMode(rawApproval, rawSandboxPolicy || effectiveExtra.sandbox || rawT?.sandbox || '')
      || cached?.permissionMode
      || '';
    if (rawApproval) effectiveExtra.approvalPolicy = rawApproval;
    if (rawSandboxPolicy) effectiveExtra.sandboxPolicy = rawSandboxPolicy;
    if (rawPermMode) effectiveExtra.permissionMode = rawPermMode;
    const hasSectionField = Boolean(rawT && Object.prototype.hasOwnProperty.call(rawT, 'section'));
    const resolvedPinned = effectiveExtra.pinned !== undefined
      ? Boolean(effectiveExtra.pinned)
      : (hasSectionField ? isPinnedSection(rawT.section, pinnedSectionId) : (pinnedSet || loadPinnedSet()).has(tid));
    const t = normalizeThread(rawEntry, projectsById, projectPathIndex, {
      assignedProjectId: hasLocalPid ? localPid : assignedProjectId,
      isProjectless: hasLocalPid ? !localPid : isProjectless,
      workspaceRootHint: hints.rootHintByThread.get(tid) || '',
      isDesktopActive: Boolean(isHostAttached() && activeDesktopThreadId && tid === activeDesktopThreadId),
      pinned: resolvedPinned,
      unread: unreadOverride !== undefined ? unreadOverride : (typeof rawT?.unread === 'boolean' ? rawT.unread : (cached?.unread ?? loadUnreadSet().has(tid))),
      pendingCount: ic.total,
      blockingCount: ic.blocking,
      queueCount: (queuesByThread.get(tid) || []).length,
      stepCount: counts.stepCount,
      turnCount: counts.turnCount,
      activeTurnId,
      ...effectiveExtra,
    });
    t.backgroundTasks = cached?.backgroundTasks || [];
    t.backgroundRunning = t.backgroundTasks.length > 0;
    if (t.id) threadsById.set(t.id, t);
    return t;
  }

  async function listProjects() {
    if (!(await ensureOnline())) {
      const diskRes = diskFallback.listProjects();
      const list = enrichProjects(diskRes.projects || []);
      syncProjectIndex(list);
      return { ...diskRes, projects: list, source: 'disk', hostAttached: false };
    }
    if (projectsFetchPromise) return projectsFetchPromise;
    projectsFetchPromise = (async () => {
      if (capabilities.projectsApi) {
        const [projSettled, uiSettled] = await Promise.allSettled([
          requestProjectList(100),
          cdpClient.inspectDesktopUi(),
        ]);
        if (uiSettled.status === 'fulfilled' && Array.isArray(uiSettled.value?.sidebarProjects)) {
          updateDesktopSidebarProjects(uiSettled.value.sidebarProjects);
        }
        if (projSettled.status === 'fulfilled') {
          const res = projSettled.value;
          const rawList = (Array.isArray(res?.data) ? res.data : []).map((p, i) => normalizeProject(p, i)).sort((a, b) => a.position - b.position);
          const list = enrichProjects(rawList);
          syncProjectIndex(list);
          return { ok: true, source: 'cdp', hostAttached: true, projects: list, projectsApi: true };
        }
        if (!isMethodMissing(projSettled.reason)) throw projSettled.reason;
        capabilities.projectsApi = false;
      } else {
        const ui = await cdpClient.inspectDesktopUi().catch(() => null);
        if (Array.isArray(ui?.sidebarProjects)) updateDesktopSidebarProjects(ui.sidebarProjects);
      }
      const saved = readJsonSafe(localProjectsFile, { projects: [] });
      const rawList = [...(diskFallback.listProjects().projects || []), ...(Array.isArray(saved?.projects) ? saved.projects : []).map((p, i) => normalizeProject(p, i))];
      const list = enrichProjects(rawList);
      syncProjectIndex(list);
      return { ok: true, source: 'cdp', hostAttached: true, projects: list, projectsApi: false };
    })().finally(() => { projectsFetchPromise = null; });
    return projectsFetchPromise;
  }

  async function createProject(args = {}) {
    await requireDesktop();
    const v = validateCreateProjectInput(args);
    if (!v.ok) throw fail(v.error);
    if (isUncOrDevicePath(v.rawFolder)) throw fail('folder_path_forbidden');
    const baseAbs = path.resolve(v.rawFolder);
    if (isBlockedSystemDir(baseAbs)) throw fail('folder_path_forbidden');
    const resolveAncestorReal = (absPath) => {
      const suffix = [];
      let cur = path.resolve(absPath);
      while (cur && cur !== path.dirname(cur)) {
        try {
          const st = fs.lstatSync(cur);
          if (st.isSymbolicLink()) return null;
          const realCur = fs.realpathSync(cur);
          return suffix.length ? path.join(realCur, ...suffix.reverse()) : realCur;
        } catch (err) {
          if (err?.code !== 'ENOENT') return null;
          suffix.push(path.basename(cur));
          cur = path.dirname(cur);
        }
      }
      return path.resolve(absPath);
    };
    const baseReal = resolveAncestorReal(baseAbs);
    if (!baseReal || isBlockedSystemDir(baseReal)) throw fail('folder_path_forbidden');
    const targetPath = v.rawSub ? path.join(baseReal, v.rawSub) : baseReal;
    if (v.rawSub && !isPathInsideDir(baseReal, targetPath)) throw fail('folder_path_forbidden');
    const targetResolved = resolveAncestorReal(targetPath);
    if (!targetResolved || isBlockedSystemDir(targetResolved)) throw fail('folder_path_forbidden');
    fs.mkdirSync(targetPath, { recursive: true });
    const realTarget = fs.realpathSync(targetPath);
    if (isBlockedSystemDir(realTarget)) throw fail('folder_path_forbidden');

    let project = null;
    if (typeof cdpClient.createLocalProject === 'function') {
      const localRes = await cdpClient.createLocalProject({ name: v.cleanName, sources: [realTarget], timeoutMs: 60_000 });
      if (localRes?.canceled) throw fail('project_creation_canceled');
      if (localRes?.timeout) throw fail('project_consent_timeout');
      if (localRes?.ok) {
        const legacyId = String(localRes.legacyProjectId || '').trim();
        let projects = [];
        for (let i = 0; i < 6; i += 1) {
          if (i > 0) await new Promise((r) => setTimeout(r, 180));
          diskFallback.invalidateGlobalStateCache?.();
          const [projSettled, uiSettled] = await Promise.allSettled([
            capabilities.projectsApi ? requestProjectList(100) : Promise.resolve(null),
            cdpClient.inspectDesktopUi(),
          ]);
          if (uiSettled.status === 'fulfilled' && Array.isArray(uiSettled.value?.sidebarProjects)) updateDesktopSidebarProjects(uiSettled.value.sidebarProjects);
          const gs = diskFallback.readGlobalState(projectsById);
          const appId = legacyId ? (gs.legacyToApp.get(legacyId) || '') : '';
          const rawList = projSettled.status === 'fulfilled' && Array.isArray(projSettled.value?.data)
            ? projSettled.value.data.map((p, idx) => normalizeProject(p, idx)).sort((a, b) => a.position - b.position)
            : Array.from(projectsById.values());
          projects = enrichProjects(rawList);
          project = findCreatedCodexProject(projects, { legacyProjectId: legacyId, appProjectId: appId, rootPath: realTarget, name: v.cleanName });
          if (project && Number.isFinite(Number(project.sidebarOrder))) break;
        }
        if (!project) {
          const fallbackRaw = normalizeProject({ id: legacyId || makeId('proj'), name: v.cleanName, roots: [{ path: realTarget }], metadata: legacyId ? { legacyProjectId: legacyId } : {}, createdAt: now(), updatedAt: now() });
          project = enrichProjectSidebarState(fallbackRaw);
          projects = [project, ...projects.filter((p) => p?.id !== project.id)];
        }
        syncProjectIndex(projects);
        emitDelta('codex_projects', { projects });
        return { ok: true, project, projects, via: 'desktop' };
      }
      if (localRes && !localRes.unsupported) throw fail(localRes.error || 'create_local_project_failed');
    }

    const key = args.idempotencyKey || makeId('proj');
    try {
      const res = await cdpClient.rpc('project/create', { idempotencyKey: key, name: v.cleanName, roots: [{ path: realTarget }] }, { timeoutMs: 8000 });
      project = normalizeProject(res?.project || { id: key, name: v.cleanName, roots: [{ path: realTarget }] });
    } catch (err) {
      if (!isMethodMissing(err)) throw err;
      capabilities.projectsApi = false;
      const saved = readJsonSafe(localProjectsFile, { projects: [] });
      const list = Array.isArray(saved?.projects) ? saved.projects : [];
      project = normalizeProject({ id: makeId('proj'), name: v.cleanName, roots: [{ path: realTarget }], createdAt: now(), updatedAt: now() });
      list.push(project);
      writeJsonAtomic(localProjectsFile, { projects: list }, { mode: 0o600, dirMode: 0o700 });
    }
    projectsById.set(project.id, project);
    projectPathIndex = buildProjectPathIndex(Array.from(projectsById.values()));
    const projects = publishSidebarProjects();
    return { ok: true, project, projects, via: 'rpc' };
  }

  let sidebarStateChain = Promise.resolve();
  async function setProjectSidebarState({ projectId = '', projectLabel = '', collapsed, expandedMore } = {}) {
    const pid = typeof projectId === 'string' ? projectId.trim() : '', reqLabel = typeof projectLabel === 'string' ? projectLabel.trim() : '';
    const hasCollapsed = typeof collapsed === 'boolean', hasExpandedMore = typeof expandedMore === 'boolean';
    if ((!pid && !reqLabel) || (!hasCollapsed && !hasExpandedMore)) throw fail('invalid_project_state_params');
    const run = async () => {
      await requireDesktop();
      if ((pid && !projectsById.has(pid)) || projectsById.size === 0) await listProjects().catch(() => {});
      const gs = diskFallback.readGlobalState(projectsById);
      let legacyProjectId = '';
      if (pid) {
        const l2a = gs?.legacyToApp instanceof Map ? gs.legacyToApp : null;
        if (l2a) {
          for (const [lid, aid] of l2a.entries()) { if (aid === pid) { legacyProjectId = lid; break; } }
          if (!legacyProjectId && l2a.has(pid)) legacyProjectId = pid;
        }
        if (!legacyProjectId) {
          const meta = projectsById.get(pid)?.metadata;
          legacyProjectId = String(meta?.legacyProjectId || meta?.legacyId || '').trim() || pid;
        }
      }
      const label = String(reqLabel || (pid ? projectsById.get(pid)?.name : '') || '').trim();
      const prevDom = (pid && desktopSidebarProjectsById.get(pid)) || (legacyProjectId && desktopSidebarProjectsById.get(legacyProjectId))
        || (label && (desktopSidebarProjectsByLabel.get(label) || desktopSidebarProjectsByLabel.get(label.toLowerCase()))) || null;
      const prevSnap = prevDom ? { collapsed: Boolean(prevDom.collapsed), visibleCount: toCount(prevDom.visibleCount), hasShowMore: Boolean(prevDom.hasShowMore) } : null;
      const res = await cdpClient.setSidebarProjectState({ projectId: pid, legacyProjectId, label, ...(hasCollapsed ? { collapsed } : {}), ...(hasExpandedMore ? { expandedMore } : {}) });
      if (!res || res.ok === false) throw fail(res?.error || 'set_sidebar_project_state_failed');
      const matchEntry = (e) => {
        if (!e || typeof e !== 'object') return false;
        const eid = String(e.id || '').trim(), elbl = String(e.label || '').trim();
        return (eid && (eid === pid || eid === legacyProjectId)) || (elbl && label && elbl.toLowerCase() === label.toLowerCase());
      };
      const isDomChanged = (e) => Boolean(e && prevSnap && (
        Boolean(e.collapsed) !== prevSnap.collapsed || toCount(e.visibleCount) !== prevSnap.visibleCount || Boolean(e.hasShowMore) !== prevSnap.hasShowMore
      ));
      let ui = null;
      const maxPolls = res.matched === false || (res.clickedCollapse === false && res.clickedMore === false) ? 1 : 4;
      for (let i = 0; i < maxPolls; i += 1) {
        await new Promise((r) => setTimeout(r, 80));
        const nextUi = await cdpClient.inspectDesktopUi().catch(() => null);
        if (nextUi) ui = nextUi;
        if (!prevSnap || isDomChanged((Array.isArray(ui?.sidebarProjects) ? ui.sidebarProjects : []).find(matchEntry))) break;
      }
      const projects = publishSidebarProjects(Array.isArray(ui?.sidebarProjects) ? ui.sidebarProjects : res?.sidebarProjects);
      return { ok: true, matched: Boolean(res?.matched), collapsed, expandedMore, projects };
    };
    const p = sidebarStateChain.then(run, run);
    sidebarStateChain = p.catch(() => {});
    return p;
  }

  async function requestThreadListPage(baseParams) {
    try { return await cdpClient.rpc('thread/list', { ...baseParams, sortKey: 'recency_at', sortDirection: 'desc' }, { timeoutMs: 8000 }); }
    catch (err) {
      if (!isInvalidParamsErr(err)) throw err;
      try { return await cdpClient.rpc('thread/list', { ...baseParams, sortKey: 'updated_at', sortDirection: 'desc' }, { timeoutMs: 8000 }); }
      catch (err2) {
        if (!isInvalidParamsErr(err2)) throw err2;
        const { archived: _arch, ...fallbackParams } = baseParams;
        return cdpClient.rpc('thread/list', typeof baseParams.archived === 'boolean' ? { ...fallbackParams, archived: baseParams.archived } : fallbackParams, { timeoutMs: 8000 });
      }
    }
  }

  function readThreadMetaSafe(threadId) {
    const tid = String(threadId || '').trim();
    const pending = tid ? pendingMetaByThread.get(tid) : null;
    if (pending) return pending;
    const promise = (async () => {
      try {
        const r = await cdpClient.rpc('thread/read', { threadId: tid, includeTurns: false }, { timeoutMs: 8000 });
        if (r?.thread) return r;
      } catch (err) {
        if (!isMethodMissing(err)) {
          try { return await cdpClient.rpc('thread/resume', { threadId: tid, excludeTurns: true }, { timeoutMs: 8000 }); }
          catch { throw err; }
        }
      }
      return cdpClient.rpc('thread/resume', { threadId: tid, excludeTurns: true }, { timeoutMs: 8000 });
    })().finally(() => {
      if (tid && pendingMetaByThread.get(tid) === promise) pendingMetaByThread.delete(tid);
    });
    if (tid) pendingMetaByThread.set(tid, promise);
    return promise;
  }

  async function resumeThreadForWrite(threadId) {
    const tid = String(threadId || '').trim();
    if (!tid) return null;
    let r = null;
    try { r = await cdpClient.rpc('thread/resume', { threadId: tid, excludeTurns: true }, { timeoutMs: 12_000 }); }
    catch (err) {
      if (!isInvalidParamsErr(err)) throw err;
      r = await cdpClient.rpc('thread/resume', { threadId: tid }, { timeoutMs: 12_000 });
    }
    const cur = threadsById.get(tid);
    if (r?.thread) {
      toNormalizedThread({
        ...(cur || {}), ...r.thread,
        model: r.model || r.thread.model || cur?.model,
        reasoningEffort: r.reasoningEffort ?? r.thread.reasoningEffort ?? cur?.reasoningEffort,
        approvalPolicy: r.approvalPolicy ?? r.thread.approvalPolicy ?? cur?.approvalPolicy,
        sandboxPolicy: r.sandboxPolicy ?? r.sandbox ?? r.thread.sandboxPolicy ?? r.thread.sandbox ?? cur?.sandboxPolicy,
        status: r.thread.status?.type === 'notLoaded' ? { type: 'idle' } : (r.thread.status || { type: 'idle' }),
      });
    } else if (cur && cur.rawStatus?.type === 'notLoaded') {
      cur.rawStatus = { type: 'idle' };
    }
    return r;
  }

  async function withThreadLoaded(threadId, fn) {
    const tid = String(threadId || '').trim();
    let resumed = false;
    if (tid && threadsById.get(tid)?.rawStatus?.type === 'notLoaded') {
      try { await resumeThreadForWrite(tid); resumed = true; } catch (err) { if (!isMethodMissing(err)) throw err; }
    }
    try { return await fn(); }
    catch (err) {
      if (!tid || resumed || !isThreadNotLoadedErr(err)) throw err;
      await resumeThreadForWrite(tid);
      return fn();
    }
  }

  function triggerBackgroundThreadResume(threadId) {
    const tid = String(threadId || '').trim();
    if (!tid || !isHostAttached() || pendingResumeByThread.has(tid)) return;
    const p = cdpClient.rpc('thread/resume', { threadId: tid, excludeTurns: true }, { timeoutMs: 5000 })
      .then((resumeRes) => {
        if (!resumeRes || typeof resumeRes !== 'object') return;
        const ap = resumeRes?.approvalPolicy ?? resumeRes?.thread?.approvalPolicy ?? '';
        const sp = normalizeSandboxPolicy(resumeRes?.sandboxPolicy ?? resumeRes?.sandbox ?? resumeRes?.thread?.sandboxPolicy ?? resumeRes?.thread?.sandbox);
        const pm = String(resumeRes?.permissionMode ?? resumeRes?.thread?.permissionMode ?? '').trim() || inferPermissionMode(ap, sp);
        if (!ap && !sp && !pm) return;
        const cur = threadsById.get(tid);
        if (cur) {
          if (ap && !cur.approvalPolicy) cur.approvalPolicy = ap;
          if (sp && !cur.sandboxPolicy) cur.sandboxPolicy = sp;
          if (pm && !cur.permissionMode) cur.permissionMode = pm;
        }
        emitDelta('codex_summaries', {
          changed: [{ id: tid, ...(ap ? { approvalPolicy: ap } : {}), ...(sp ? { sandboxPolicy: sp } : {}), ...(pm ? { permissionMode: pm } : {}) }],
        });
      })
      .catch(() => {})
      .finally(() => {
        if (pendingResumeByThread.get(tid) === p) pendingResumeByThread.delete(tid);
      });
    pendingResumeByThread.set(tid, p);
  }

  async function requestPinnedSectionThreads(secId) {
    if (!secId) return null;
    try {
      return await cdpClient.rpc(
        'thread/list',
        { sectionId: secId, limit: 100, sortKey: 'section_position', archived: false, modelProviders: [] },
        { timeoutMs: 5000 }
      );
    } catch (err) {
      if (!isInvalidParamsErr(err)) return null;
      return cdpClient.rpc('thread/list', { sectionId: secId, limit: 100 }, { timeoutMs: 5000 }).catch(() => null);
    }
  }

  async function listThreads({ projectId = '', archived, searchTerm = '', cursor = '', limit = 50, passive = false } = {}) {
    if (passive ? !isHostAttached() : !(await ensureOnline())) {
      const res = diskFallback.listThreads({ projectId, archived, searchTerm, cursor, limit });
      syncProjectIndex(res.projects || []);
      for (const t of res.threads || []) threadsById.set(t.id, t);
      return { ...res, source: 'disk', hostAttached: false, status: getStatus() };
    }
    void refreshDesktopUiActiveThread().catch(() => {});

    const wantArchived = typeof archived === 'boolean' ? archived : false;
    const targetLimit = Math.min(100, Math.max(1, Number(limit) || 50));
    const pinnedSet = loadPinnedSet();
    const localUnread = loadUnreadSet();
    const diskUnread = diskFallback.readUnreadThreadIds?.() || new Set();
    const threads = [];
    const seenIds = new Set();

    const projectsPromise = projectsById.size === 0 ? listProjects().catch(() => null) : Promise.resolve(null);
    const secIdPromise = !cursor && !wantArchived && pinnedSectionSupported !== false
      ? resolvePinnedSectionId().catch(() => '')
      : Promise.resolve('');
    const pinnedSecPromise = secIdPromise.then((secId) => (secId ? requestPinnedSectionThreads(secId) : null));
    const page0Params = { limit: targetLimit, modelProviders: [], archived: wantArchived, ...(searchTerm ? { searchTerm } : {}), ...(cursor ? { cursor } : {}) };
    const [firstPageRes, pinnedSecRes] = await Promise.all([requestThreadListPage(page0Params), pinnedSecPromise, projectsPromise]);
    const hints = diskFallback.readGlobalState(projectsById);

    const extraPinnedEntries = [];
    if (Array.isArray(pinnedSecRes?.data)) {
      const activeSecId = pinnedSectionId || CODEX_PINNED_SECTION_ID;
      const pinReadStates = pinnedSecRes?.readStates && typeof pinnedSecRes.readStates === 'object' ? pinnedSecRes.readStates : null;
      for (const rawP of pinnedSecRes.data) {
        if (!isListableThread(rawP) || rawP.archived === true) continue;
        const hasSec = Object.prototype.hasOwnProperty.call(rawP, 'section');
        if (hasSec && !isPinnedSection(rawP.section, activeSecId)) continue;
        pinnedSet.add(rawP.id);
        extraPinnedEntries.push({ raw: rawP, readStates: pinReadStates });
      }
    }

    const staleActiveCandidates = [];
    const pushNormalizedThread = (rawT, readStates, extraPinned = undefined) => {
      if (!isListableThread(rawT) || seenIds.has(rawT.id)) return;
      seenIds.add(rawT.id);
      const rawRunning = normalizeThreadStatus(rawT?.status).isRunning;
      const rs = readStates && Object.prototype.hasOwnProperty.call(readStates, rawT.id) ? readStates[rawT.id] : undefined;
      const rawUnread = Boolean(rs?.firstUnread) || diskUnread.has(rawT.id) || localUnread.has(rawT.id) || Boolean(rawT.unread);
      const clearedAt = localReadCleared.get(rawT.id);
      let unread = rawUnread;
      if (clearedAt !== undefined) {
        const tUpdatedMs = toMs(rawT.updatedAtMs ?? rawT.updatedAt) || toMs(rawT.createdAtMs ?? rawT.createdAt);
        if (tUpdatedMs <= clearedAt) unread = false;
        else localReadCleared.delete(rawT.id);
      }
      const t = toNormalizedThread(rawT, {
        hints,
        histCounts: null,
        pinnedSet,
        unreadOverride: unread,
        minStepCount: Number(rawT.stepCount || 0),
        minTurnCount: Number(rawT.turnCount || 0),
        extra: {
          archived: typeof archived === 'boolean' ? archived : Boolean(rawT.archived),
          ...(extraPinned !== undefined ? { pinned: extraPinned } : {}),
        },
      });
      if (!rawRunning && activeTurnByThread.has(t.id)) staleActiveCandidates.push({ id: t.id, turnId: activeTurnByThread.get(t.id), rawStatus: rawT?.status, thread: t });
      if (!projectId || t.projectId === projectId) threads.push(t);
    };

    let curCursor = cursor || '';
    let lastRes = null;
    for (let page = 0; page < (projectId && !cursor ? 5 : 1); page += 1) {
      const res = page === 0
        ? firstPageRes
        : await requestThreadListPage({ limit: targetLimit, modelProviders: [], archived: wantArchived, ...(searchTerm ? { searchTerm } : {}), ...(curCursor ? { cursor: curCursor } : {}) });
      lastRes = res;
      const readStates = res?.readStates && typeof res.readStates === 'object' ? res.readStates : null;
      for (const rawT of Array.isArray(res?.data) ? res.data : []) {
        pushNormalizedThread(rawT, readStates);
      }
      curCursor = res?.nextCursor || '';
      if (!curCursor || threads.length >= targetLimit) break;
    }
    if (!cursor && !wantArchived && !searchTerm && extraPinnedEntries.length > 0) {
      for (const entry of extraPinnedEntries) {
        pushNormalizedThread(entry.raw, entry.readStates, true);
      }
    }
    if (staleActiveCandidates.length > 0) {
      const diskTurnSt = diskFallback.loadTurnStatuses?.(staleActiveCandidates.map(({ id, turnId }) => ({ threadId: id, turnId }))) || new Map();
      const verifyList = [];
      const markIdle = (cand) => {
        clearActiveTurn(cand.id, cand.turnId);
        const p = { status: normalizeThreadStatus(cand.rawStatus).status, isRunning: false, turnActive: false, isWaiting: false, activeTurnId: null };
        Object.assign(cand.thread, p);
        const c = threadsById.get(cand.id);
        if (c && c !== cand.thread) Object.assign(c, p);
      };
      for (const cand of staleActiveCandidates) {
        if (isTerminalTurnSt(diskTurnSt.get(`${cand.id}:${cand.turnId}`))) markIdle(cand);
        else if (now() - (activeTurnAtByThread.get(cand.id) || 0) > 15_000) verifyList.push(cand);
      }
      if (verifyList.length > 0) await Promise.allSettled(verifyList.map(async (cand) => {
        const rd = await cdpClient.rpc('thread/read', { threadId: cand.id, includeTurns: true }, { timeoutMs: 3000 }).catch(() => null);
        if (rd?.thread && !normalizeThreadStatus(rd.thread.status).isRunning && !(Array.isArray(rd.thread.turns) && rd.thread.turns.some((tu) => tu?.status === 'inProgress'))) markIdle(cand);
      }));
    }
    const pageThreadIds = threads.map((t) => t.id).filter(Boolean);
    const histCounts = diskFallback.loadHistoryCounts(pageThreadIds);
    for (const t of threads) {
      const counts = resolveThreadCounts(t.id, histCounts, { minStepCount: t.stepCount, minTurnCount: t.turnCount });
      t.stepCount = counts.stepCount;
      t.turnCount = counts.turnCount;
    }
    const enrichedProjects = enrichProjects(Array.from(projectsById.values()));
    syncProjectIndex(enrichedProjects);
    if (!cursor && !wantArchived) void backgroundTasks.refresh().catch(() => {});
    return { ok: true, source: 'cdp', hostAttached: true, status: getStatus(), activeDesktopThreadId, threads, nextCursor: lastRes?.nextCursor ?? null, backwardsCursor: lastRes?.backwardsCursor ?? null, projects: enrichedProjects };
  }

  async function createThread({ projectId = '', cwd = '', text = '', media = [], uploadedFiles = [], model = '', effort = '', collaborationMode = null, permissionMode = '', approvalPolicy = '', sandbox = '', sandboxPolicy = null } = {}) {
    await requireDesktop();
    if (projectId && !cwd && !projectsById.has(projectId)) await listProjects().catch(() => {});
    const resolvedCwd = cwd || projectsById.get(projectId)?.rootPath || '';
    const hasExplicitPerm = Boolean(permissionMode || approvalPolicy || sandbox || sandboxPolicy);
    const explicitSpec = resolvePermissionSpec({ permissionMode, approvalPolicy, sandbox, sandboxPolicy });
    const fallbackApproval = cfg.defaultApprovalPolicy || 'on-request';
    const fallbackSandbox = normalizeSandboxMode(cfg.defaultSandboxPolicy);
    const fallbackPolicy = normalizeSandboxPolicy(cfg.defaultSandboxPolicy) || normalizeSandboxPolicy(fallbackSandbox);
    const spec = resolvePermissionSpec({
      permissionMode: explicitSpec.permissionMode,
      approvalPolicy: explicitSpec.approvalPolicy || fallbackApproval,
      sandbox: explicitSpec.sandbox || fallbackSandbox,
      sandboxPolicy: explicitSpec.sandboxPolicy || fallbackPolicy,
    });
    const res = await cdpClient.rpc('thread/start', {
      ...(projectId ? { projectId } : {}), ...(resolvedCwd ? { cwd: resolvedCwd } : {}), ...(model ? { model } : {}),
      ...(spec.approvalPolicy ? { approvalPolicy: spec.approvalPolicy } : {}), ...(spec.sandbox ? { sandbox: spec.sandbox } : {}),
    }, { timeoutMs: 10_000 });
    const appliedApproval = res?.approvalPolicy ?? res?.thread?.approvalPolicy ?? spec.approvalPolicy;
    const appliedSandboxPolicy = normalizeSandboxPolicy(res?.sandboxPolicy ?? res?.sandbox ?? res?.thread?.sandboxPolicy ?? res?.thread?.sandbox) || spec.sandboxPolicy;
    const appliedPermMode = String(res?.permissionMode ?? res?.thread?.permissionMode ?? '').trim()
      || inferPermissionMode(appliedApproval, appliedSandboxPolicy || spec.sandbox)
      || spec.permissionMode;
    const thread = normalizeThread(
      { ...(res?.thread || {}), ...(projectId && !res?.thread?.projectId ? { projectId } : {}), cwd: res?.thread?.cwd || res?.cwd || resolvedCwd },
      projectsById,
      projectPathIndex,
      {
        ...(appliedApproval ? { approvalPolicy: appliedApproval } : {}),
        ...(appliedSandboxPolicy ? { sandboxPolicy: appliedSandboxPolicy } : {}),
        ...(appliedPermMode ? { permissionMode: appliedPermMode } : {}),
      }
    );
    if (!thread.model && res?.model) thread.model = res.model;
    threadsById.set(thread.id, thread);
    cdpClient.openThreadInDesktop(thread.id).catch(() => {});

    if (text || media?.length > 0 || uploadedFiles?.length > 0) {
      if (collaborationMode && !modelCatalog.defaultModel && !model && !thread.model) await listModels().catch(() => {});
      const input = await buildUserInput(thread.id, { text, media, uploadedFiles });
      const collab = buildCollaborationModePayload(collaborationMode, { model, effort, threadState: thread, modelCatalog });
      const turn = await startTurn(thread.id, input, {
        model,
        effort,
        collab,
        ...(hasExplicitPerm ? { approvalPolicy: spec.approvalPolicy, sandboxPolicy: spec.sandboxPolicy } : {}),
      });
      const activeId = turn?.id || 'pending';
      const stillActive = setActiveTurn(thread.id, activeId);
      const tNow = now();
      const cleanPreview = String(text || '').replace(/\r?\n+/g, ' ').trim();
      if (cleanPreview && !thread.preview) {
        thread.preview = text;
        if (!thread.name && thread.title === 'Codex 会话') thread.title = cleanPreview.length > 96 ? `${cleanPreview.slice(0, 95)}…` : cleanPreview;
      }
      const activePatch = stillActive
        ? { status: 'RUNNING', isRunning: true, turnActive: true, activeTurnId: activeId, createdAtMs: thread.createdAtMs || tNow, updatedAtMs: tNow, recencyAtMs: tNow, lastModifiedTime: tNow }
        : { createdAtMs: thread.createdAtMs || tNow, updatedAtMs: tNow, recencyAtMs: tNow, lastModifiedTime: tNow };
      Object.assign(thread, activePatch);
      const cached = threadsById.get(thread.id);
      if (cached && cached !== thread) Object.assign(cached, activePatch);
      threadsById.set(thread.id, thread);
      emitDelta('codex_summaries', { changed: [thread] });
      return { ok: true, thread, turn: turn ?? null, confirmedOnDesktop: Boolean(turn?.id) };
    }
    return { ok: true, thread, confirmedOnDesktop: true };
  }

  async function sendMessage({ threadId, text = '', media = [], uploadedFiles = [], sendMode = '', collaborationMode = null, model = '', effort = '', permissionMode = '', approvalPolicy = '', sandbox = '', sandboxPolicy = null, expectedTurnId = '', clientUserMessageId = '', forceIgnoreDesktopDraft = false, _fromInboxRespond = false, turnTrigger = '' } = {}) {
    await requireDesktop();
    if (!forceIgnoreDesktopDraft) {
      const ui = await refreshDesktopUiActiveThread({ includeSidebar: false, timeoutMs: 1200 });
      if (resolveUiActiveThreadId(ui) === threadId && ui?.composer?.hasUnsentDraft) {
        const preview = String(ui.composer.draftText || '').slice(0, 120);
        throw Object.assign(new Error(preview || 'desktop_has_unsent_draft'), { code: 'desktop_has_unsent_draft', detail: preview });
      }
    }
    let threadState = threadsById.get(threadId);
    if (!threadState) {
      const r = await readThreadMetaSafe(threadId);
      threadState = toNormalizedThread({ ...(r?.thread || {}), model: r?.model || r?.thread?.model });
    }
    if (collaborationMode && !modelCatalog.defaultModel && !model && !threadState.model) await listModels().catch(() => {});
    const input = await buildUserInput(threadId, { text, media, uploadedFiles });
    const collab = buildCollaborationModePayload(collaborationMode, { model, effort, threadState, modelCatalog });
    const hasPerm = Boolean(permissionMode || approvalPolicy || sandbox || sandboxPolicy);
    const perm = hasPerm ? resolvePermissionSpec({ permissionMode, approvalPolicy, sandbox, sandboxPolicy }) : null;
    const curActive = activeTurnByThread.get(threadId) || '';
    const existingQ = queuesByThread.get(threadId) || [];
    const isBusy = Boolean(curActive || threadState.isRunning);
    const shouldQueue = sendMode === 'queue' && (isBusy || (existingQ.length > 0 && !interruptedThreadIds.has(threadId)));

    if (shouldQueue) {
      interruptedThreadIds.delete(threadId);
      const qRes = await withThreadLoaded(threadId, () => cdpClient.rpc('thread/queue/add', { threadId, clientUserMessageId: clientUserMessageId || makeId('rcq'), input }, { timeoutMs: 8000 }));
      const list = [...(queuesByThread.get(threadId) || []), ...(qRes?.queuedSubmission ? [qRes.queuedSubmission] : [])];
      queuesByThread.set(threadId, list);
      emitDelta('codex_queue', { threadId, items: list });
      if (!activeTurnByThread.has(threadId)) scheduleQueueAutoStart(threadId);
      return { ok: true, mode: 'queued', queuedSubmission: qRes?.queuedSubmission || null };
    }
    interruptedThreadIds.delete(threadId);
    if (sendMode === 'steer') return steerTurn(threadId, expectedTurnId || curActive, input, clientUserMessageId, _fromInboxRespond);
    const turn = await startTurn(threadId, input, {
      model,
      effort,
      collab,
      ...(perm?.approvalPolicy ? { approvalPolicy: perm.approvalPolicy } : {}),
      ...(perm?.sandboxPolicy ? { sandboxPolicy: perm.sandboxPolicy } : {}),
      clientUserMessageId,
      ...(turnTrigger ? { turnTrigger } : {}),
    });
    if (!_fromInboxRespond) { inbox.closeAsyncByThread?.(threadId, 'user_replied'); inbox.closePlanByThread?.(threadId, 'user_replied'); }
    return { ok: true, mode: 'turn_started', turn, confirmedOnDesktop: Boolean(turn?.id) };
  }

  async function interruptTurn({ threadId, turnId = '' } = {}) {
    await requireDesktop();
    let targetTurn = turnId || activeTurnByThread.get(threadId) || '';
    if (!targetTurn) {
      const r = await readThreadMetaSafe(threadId).catch(() => null);
      targetTurn = (Array.isArray(r?.thread?.turns) ? r.thread.turns : []).find((t) => t?.status === 'inProgress')?.id || '';
    }
    if (!targetTurn) throw fail('no_active_turn');
    interruptedTurnIds.add(targetTurn);
    interruptedThreadIds.add(threadId);
    clearQueueAutoTimer(threadId);
    await cdpClient.rpc('turn/interrupt', { threadId, turnId: targetTurn }, { timeoutMs: 8000 });
    return { ok: true, threadId, turnId: targetTurn };
  }

  async function updateSettings({ threadId, model, effort, collaborationMode, permissionMode, approvalPolicy, sandbox, sandboxPolicy } = {}) {
    await requireDesktop();
    const cached = threadsById.get(threadId) || null;
    const collab = collaborationMode ? buildCollaborationModePayload(collaborationMode, { model, effort, threadState: cached, modelCatalog }) : undefined;
    const hasPerm = Boolean(permissionMode || approvalPolicy || sandbox || sandboxPolicy);
    const perm = hasPerm ? resolvePermissionSpec({ permissionMode, approvalPolicy, sandbox, sandboxPolicy }) : null;
    await withThreadLoaded(threadId, () => cdpClient.rpc('thread/settings/update', {
      threadId, ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(collab ? { collaborationMode: collab } : {}),
      ...(perm?.approvalPolicy ? { approvalPolicy: perm.approvalPolicy } : {}), ...(perm?.sandboxPolicy ? { sandboxPolicy: perm.sandboxPolicy } : {}),
    }, { timeoutMs: 8000 }));
    const nextApproval = perm?.approvalPolicy || cached?.approvalPolicy || '';
    const nextSandboxPolicy = perm?.sandboxPolicy || cached?.sandboxPolicy || null;
    const nextPermMode = perm?.permissionMode || inferPermissionMode(nextApproval, nextSandboxPolicy) || cached?.permissionMode || '';
    if (cached) {
      if (model) cached.model = model;
      if (effort) cached.reasoningEffort = effort;
      if (nextApproval) cached.approvalPolicy = nextApproval;
      if (nextSandboxPolicy) cached.sandboxPolicy = nextSandboxPolicy;
      if (nextPermMode) cached.permissionMode = nextPermMode;
    }
    emitDelta('codex_summaries', {
      changed: [{
        id: threadId, ...(model ? { model } : {}), ...(effort ? { reasoningEffort: effort } : {}),
        ...(nextApproval ? { approvalPolicy: nextApproval } : {}), ...(nextSandboxPolicy ? { sandboxPolicy: nextSandboxPolicy } : {}), ...(nextPermMode ? { permissionMode: nextPermMode } : {}),
      }],
    });
    return { ok: true, threadId, approvalPolicy: nextApproval || null, sandboxPolicy: nextSandboxPolicy || null, permissionMode: nextPermMode || '' };
  }

  async function syncDesktopPinnedAtom(threadId, pinned) {
    const tid = String(threadId || '').trim();
    if (!tid) return;
    const curSet = loadPinnedSet();
    if (pinned) curSet.add(tid); else curSet.delete(tid);
    livePinnedIds = curSet;
    await cdpClient.syncPersistedAtom('pinned-thread-ids', Array.from(curSet)).catch(() => {});
  }

  async function setThreadPinned(threadId, pinned) {
    const tid = String(threadId || '').trim();
    if (!tid) return;
    let usedSectionRpc = false;
    const secId = await resolvePinnedSectionId().catch((err) => { if (isMethodMissing(err)) return ''; throw err; });
    if (secId) {
      try {
        await cdpClient.rpc('thread/section/move', { threadId: tid, sectionId: pinned ? secId : null, beforeThreadId: null }, { timeoutMs: 6000 });
        usedSectionRpc = true;
        await cdpClient.notifyPinnedThreadsUpdated?.().catch(() => {});
      } catch (err) {
        if (!isMethodMissing(err)) throw err;
        pinnedSectionSupported = false;
      }
    } else if (pinnedSectionSupported !== false) {
      throw fail('codex_pinned_section_unavailable');
    }
    if (usedSectionRpc) await syncDesktopPinnedAtom(tid, pinned).catch(() => {});
    else await syncDesktopPinnedAtom(tid, pinned);
  }

  async function syncDesktopProjectAssignmentAtoms(threadId, projectId, { removeOnly = false } = {}) {
    const tid = String(threadId || '').trim();
    const pid = String(projectId || '').trim();
    if (!tid) return;
    const gs = diskFallback.readGlobalState(projectsById);
    const nextAssign = { ...(liveProjectAssignments || (gs.raw?.['thread-project-assignments'] && typeof gs.raw['thread-project-assignments'] === 'object' ? gs.raw['thread-project-assignments'] : {})) };
    const nextProjectless = (liveProjectlessIds ? Array.from(liveProjectlessIds) : Array.from(gs.projectlessIds)).filter((id) => id !== tid);
    if (removeOnly || !pid) {
      delete nextAssign[tid];
      if (!removeOnly) nextProjectless.push(tid);
    } else {
      nextAssign[tid] = { projectId: pid, projectKind: 'local' };
    }
    liveProjectAssignments = nextAssign;
    liveProjectlessIds = new Set(nextProjectless);
    await Promise.allSettled([
      cdpClient.syncPersistedAtom('thread-project-assignments', nextAssign),
      cdpClient.syncPersistedAtom('projectless-thread-ids', nextProjectless),
    ]);
  }

  async function annotateThread({ threadId, title, archived, pinned, projectId, unread } = {}) {
    await requireDesktop();
    const cached = threadsById.get(threadId);
    if (typeof title === 'string' && title.trim()) {
      const cleanTitle = title.trim();
      await cdpClient.rpc('thread/name/set', { threadId, name: cleanTitle }, { timeoutMs: 6000 });
      if (cached) { cached.title = cleanTitle; cached.name = cleanTitle; }
    }
    if (archived === true) { await cdpClient.rpc('thread/archive', { threadId }, { timeoutMs: 6000 }); threadsById.delete(threadId); liveAnsweredQaByThread.delete(threadId); }
    if (archived === false) await cdpClient.rpc('thread/unarchive', { threadId }, { timeoutMs: 6000 });
    if (typeof pinned === 'boolean') {
      await setThreadPinned(threadId, pinned);
      if (cached) cached.pinned = pinned;
      emitDelta('codex_summaries', { changed: [{ id: threadId, pinned }] });
    }
    if (projectId !== undefined) {
      const cleanPid = typeof projectId === 'string' ? projectId.trim() : '';
      if (cleanPid && !projectsById.has(cleanPid)) await listProjects().catch(() => {});
      let rpcOk = false;
      try { await cdpClient.rpc('thread/metadata/update', { threadId, projectId: cleanPid }, { timeoutMs: 6000 }); rpcOk = true; } catch {}
      if (rpcOk) localProjectOverrides.delete(threadId); else localProjectOverrides.set(threadId, cleanPid);
      await syncDesktopProjectAssignmentAtoms(threadId, cleanPid);
      if (cached) {
        cached.projectId = cleanPid;
        cached.projectName = cleanPid ? (projectsById.get(cleanPid)?.name || cleanPid) : '';
      }
    }
    if (typeof unread === 'boolean') {
      let desktopChanged = false;
      const syncReadState = async (retry = true) => {
        const readRes = await cdpClient.rpc('thread/read', { threadId, includeTurns: false }, { timeoutMs: 6000 });
        const rs = readRes?.readState;
        const needsRpc = Boolean(typeof rs?.revision === 'string' && rs.revision && (unread ? rs.firstUnread?.type !== 'threadStart' : Boolean(rs.firstUnread)));
        if (!needsRpc) return;
        try {
          await cdpClient.rpc('thread/readState/update', { threadId, expectedRevision: rs.revision, operation: { type: unread ? 'unread' : 'read' } }, { timeoutMs: 6000 });
          desktopChanged = true;
        } catch (err) {
          if (retry && !isMethodMissing(err)) return syncReadState(false);
          throw err;
        }
      };
      try { await syncReadState(true); } catch (err) { if (!isMethodMissing(err)) throw err; }
      const wasLocalUnread = Boolean(cached?.unread) || loadUnreadSet().has(threadId);
      saveUnreadFallback(threadId, unread);
      if (unread) localReadCleared.delete(threadId);
      else localReadCleared.set(threadId, now());
      if (cached) cached.unread = unread;
      if (!unread && (desktopChanged || wasLocalUnread)) emitDelta('codex_summaries', { changed: [{ id: threadId, unread: false, readStateCleared: true }] });
    }
    return { ok: true, threadId, ...(threadsById.has(threadId) ? { thread: threadsById.get(threadId) } : {}) };
  }

  async function forkThread({ threadId } = {}) {
    await requireDesktop();
    if (projectsById.size === 0) await listProjects().catch(() => {});
    const sandboxMode = normalizeSandboxMode(cfg.defaultSandboxPolicy);
    const res = await withThreadLoaded(threadId, () => cdpClient.rpc('thread/fork', { threadId, ...(sandboxMode ? { sandbox: sandboxMode } : {}) }, { timeoutMs: 10_000 }));
    const rawT = res?.thread || {};
    const parent = threadsById.get(threadId);
    const thread = toNormalizedThread({
      ...rawT,
      cwd: rawT.cwd || res?.cwd || parent?.cwd || '', model: rawT.model || res?.model || parent?.model || null,
      reasoningEffort: rawT.reasoningEffort ?? res?.reasoningEffort ?? parent?.reasoningEffort ?? null,
      projectId: rawT.projectId ?? (parent?.projectId || null),
    });
    if (thread.id) await cdpClient.openThreadInDesktop(thread.id).catch(() => {});
    return { ok: true, thread };
  }

  async function deleteThread({ threadId } = {}) {
    await requireDesktop();
    await cdpClient.rpc('thread/delete', { threadId }, { timeoutMs: 8000 });
    for (const m of [threadsById, queuesByThread, activeTurnByThread, activeTurnAtByThread, lastPlanItemByThread, streamsByThread, tokenUsageByThread, localProjectOverrides, localReadCleared, liveCountsByThread, seenCompletedItemsByThread, liveAnsweredQaByThread, referencedFilesByThread, silentHeartbeatTurnByThread]) m.delete(threadId);
    clearQueueAutoTimer(threadId);
    for (const k of Array.from(pendingStreamBatches.keys())) if (k.startsWith(`${threadId}|`)) pendingStreamBatches.delete(k);
    inbox.closeByTurn(threadId, '', 'thread_deleted');
    saveUnreadFallback(threadId, false);
    await syncDesktopPinnedAtom(threadId, false);
    await syncDesktopProjectAssignmentAtoms(threadId, '', { removeOnly: true });
    return { ok: true, threadId };
  }

  async function listModels() {
    if (!(await ensureOnline())) return { ok: true, source: 'disk', hostAttached: false, ...modelCatalog };
    const [mRes, cRes] = await Promise.allSettled([cdpClient.rpc('model/list', { limit: 100 }, { timeoutMs: 6000 }), cdpClient.rpc('collaborationMode/list', {}, { timeoutMs: 6000 })]);
    modelCatalog = normalizeModels(mRes.status === 'fulfilled' ? mRes.value : {}, cRes.status === 'fulfilled' ? cRes.value : {});
    return { ok: true, source: 'cdp', hostAttached: true, ...modelCatalog };
  }

  async function getOverview({ force = false } = {}) {
    await ensureOnline();
    const [qRes, tRes] = await Promise.allSettled([
      quotaClient.getQuota({ force: Boolean(force) }),
      threadsById.size > 0 ? Promise.resolve({ threads: Array.from(threadsById.values()) }) : listThreads({ limit: 50 }).catch(() => ({ threads: [] })),
    ]);
    const quota = qRes.status === 'fulfilled' ? qRes.value : { ok: false, source: 'unavailable', accounts: [], fetchedAt: now() };
    const threads = tRes.status === 'fulfilled' && Array.isArray(tRes.value?.threads) ? tRes.value.threads : [];
    const inboxData = inbox.listItems();
    const queuedCount = Array.from(queuesByThread.values()).reduce((s, l) => s + l.length, 0);
    return {
      ok: true, provider: 'codex', source: isHostAttached() ? 'cdp' : 'disk', hostAttached: isHostAttached(),
      status: getStatus(), quota, projects: enrichProjects(Array.from(projectsById.values())), inboxCounts: inboxData.counts,
      summary: { projectCount: projectsById.size, threadCount: threads.length, runningCount: threads.filter((t) => t.isRunning || t.backgroundRunning).length, waitingCount: inboxData.counts.blocking, queuedCount },
    };
  }

  function listInbox({ threadId } = {}) {
    const filterTid = typeof threadId === 'string' && threadId.trim() ? threadId.trim() : '';
    const pendingAsync = filterTid
      ? diskFallback.findPendingAsyncQuestions?.(20, { threadId: filterTid })
      : diskFallback.findPendingAsyncQuestions?.(20);
    for (const item of pendingAsync || []) {
      if (!item?.threadId || !Array.isArray(item.questions) || item.questions.length === 0) continue;
      if (filterTid && item.threadId !== filterTid) continue;
      registerAsyncQuestionFromStep(item.threadId, item.turnId, { type: 'agentMessage', itemId: item.itemId, turnId: item.turnId, isAsyncQuestion: true, questions: item.questions });
    }
    const pendingPlans = filterTid
      ? diskFallback.findPendingPlanImplementations?.(20, { threadId: filterTid })
      : diskFallback.findPendingPlanImplementations?.(20);
    for (const item of pendingPlans || []) {
      if (!item?.threadId || !item.turnId || !String(item.planContent || '').trim()) continue;
      if (!filterTid || item.threadId === filterTid) registerPlanImplementation(item.threadId, item.turnId, item);
    }
    return inbox.listItems({ threadId });
  }

  async function respondInbox(args = {}) {
    const began = inbox.beginAnswer(args.requestId, { threadId: args.threadId, itemId: args.itemId });
    if (!began.ok) return { ok: false, error: began.error };
    const { entry } = began;
    if (!isHostAttached()) { inbox.revertAnswering(args.requestId); return { ok: false, error: 'codex_desktop_offline' }; }
    try {
      if (entry.method === 'item/plan/requestImplementation') {
        const ansText = extractPlanAnswerText(args);
        if (!ansText) { inbox.revertAnswering(args.requestId); return { ok: false, error: 'empty_answer' }; }
        const lower = ansText.toLowerCase();
        const isImplement = ansText === '是，实施此计划' || lower === 'implement' || lower === 'implement-plan';
        const action = isImplement ? 'implement' : 'feedback';
        await sendMessage({
          threadId: entry.threadId, text: isImplement ? 'Please implement the plan.\n' : ansText,
          collaborationMode: isImplement ? 'default' : 'plan',
          turnTrigger: isImplement ? 'plan_implementation' : 'plan_feedback',
          forceIgnoreDesktopDraft: true, _fromInboxRespond: true,
        });
        inbox.markAnswered(args.requestId, { answers: args.answers ?? { plan_action: { answers: [isImplement ? '是，实施此计划' : ansText] } }, action });
        return { ok: true, requestId: entry.requestId, status: 'answered', threadId: entry.threadId, itemId: entry.itemId, action, exitPlanMode: isImplement };
      }
      if (entry.method === 'item/agentMessage/asyncQuestion') {
        const replyText = formatAsyncQuestionReply(entry, args);
        if (!replyText) { inbox.revertAnswering(args.requestId); return { ok: false, error: 'empty_answer' }; }
        try {
          await sendMessage({ threadId: entry.threadId, text: replyText, sendMode: 'steer', forceIgnoreDesktopDraft: true, _fromInboxRespond: true });
        } catch (steerErr) {
          if (steerErr?.code !== 'turn_already_ended') throw steerErr;
          await sendMessage({ threadId: entry.threadId, text: replyText, forceIgnoreDesktopDraft: true, _fromInboxRespond: true });
        }
        inbox.markAnswered(args.requestId, { answers: args.answers ?? { q_0: { answers: [replyText] } }, ...(Array.isArray(args.selectedOptions) ? { selectedOptions: args.selectedOptions } : {}) });
        return { ok: true, requestId: entry.requestId, status: 'answered', threadId: entry.threadId, itemId: entry.itemId };
      }
      const built = buildInboxRpcResponse(entry, args);
      if (!built.ok) { inbox.revertAnswering(args.requestId); return { ok: false, error: built.error }; }
      await cdpClient.respondServerRequest({ id: entry.rawId, threadId: entry.threadId, requestMethod: entry.method, result: built.payload });
      inbox.markAnswered(args.requestId, { ...built.auditMeta, freeformAnswer: args.freeformAnswer });
      const qaStep = buildAnsweredQaStepFromInbox(entry, built, now());
      if (qaStep && entry.threadId) {
        const list = [...(liveAnsweredQaByThread.get(entry.threadId) || []).filter((q) => q.itemId !== qaStep.itemId && (!qaStep.callId || q.callId !== qaStep.callId)), qaStep].slice(-20);
        if (liveAnsweredQaByThread.size >= 200 && !liveAnsweredQaByThread.has(entry.threadId)) liveAnsweredQaByThread.delete(liveAnsweredQaByThread.keys().next().value);
        liveAnsweredQaByThread.set(entry.threadId, list);
        emitDelta('codex_item', { threadId: entry.threadId, turnId: entry.turnId, phase: 'completed', step: qaStep });
      }
      return { ok: true, requestId: entry.requestId, status: 'answered', threadId: entry.threadId, itemId: entry.itemId };
    } catch (err) {
      inbox.revertAnswering(args.requestId);
      return { ok: false, error: err?.code || err?.message || 'respond_failed' };
    }
  }

  async function resolveRawCwd({ projectId = '', threadId = '' } = {}) {
    if (projectId && !projectsById.has(projectId)) await listProjects().catch(() => {});
    return (threadId && (threadsById.get(threadId)?.cwd || await resolveThreadCwd(threadId).catch(() => ''))) || (projectId && projectsById.get(projectId)?.rootPath) || '';
  }

  const { resolveThreadCwd, buildUserInput, startTurn, prepareUploadPath, resolveDownloadPath } = createCodexTurns({
    threadsById, isHostAttached, diskFallback, readThreadMetaSafe, toNormalizedThread, projectsById,
    uploadSubdir, now, fail, cdpClient, makeId, activeTurnByThread, turnStartWaiters, isInvalidParamsErr,
    withThreadLoaded, setActiveTurn, requireDesktop, MAX_UPLOAD_BYTES, MAX_DOWNLOAD_BYTES, listProjects,
    syncProjectIndex, referencedFilesByThread,
  });
  const { syncQueueAndEmit, scheduleQueueAutoStart, queueRpc, queueUpdate, queueStart, steerTurn, queueSteer, queueMergeSend } = createCodexQueue({
    isHostAttached, fail, cdpClient, queuesByThread, emitDelta, activeTurnByThread, interruptedThreadIds,
    queueStartLocks, inbox, startedQueueIds, withThreadLoaded, clearQueueAutoTimer, queueAutoTimers,
    autoStartQueueDelayMs, requireDesktop, buildUserInput, clearActiveTurn, completedTurnIds, startTurn,
  });
  const { registerAsyncQuestionFromStep, registerPlanImplementation, pickLatestTurn, hydratePendingPlanFromSteps, recordThreadStepPaths, isListableThread, handleNotification } = createCodexEvents({
    visibility,
    resolveThreadCounts, seenCompletedItemsByThread, MAX_SEEN_COMPLETED_ITEMS, liveCountsByThread,
    threadsById, toCount, inbox, getThreadContext, referencedFilesByThread, toNormalizedThread, emitDelta,
    STREAM_CHANNEL_MAP, queueStreamDelta, streamsByThread, activeTurnByThread, activeTurnAtByThread, now,
    flushStreamBatch, lastPlanItemByThread, silentHeartbeatTurnByThread, setActiveTurn, turnStartWaiters,
    clearQueueAutoTimer, interruptedThreadIds, saveUnreadFallback, localReadCleared, clearActiveTurn,
    diskFallback, getSingleThreadHistCounts, queuesByThread, startedQueueIds, interruptedTurnIds,
    backgroundTasks, scheduleQueueAutoStart, tokenUsageByThread, getPinnedSectionId: () => pinnedSectionId,
    getLivePinnedIds: () => livePinnedIds, syncQueueAndEmit, quotaClient,
  });
  const { getThreadSnapshot, watchThread } = createCodexSnapshots({
    diskFallback, ensureOnline, threadsById, hydratePendingPlanFromSteps, inbox, recordThreadStepPaths,
    cdpClient, readThreadMetaSafe, queuesByThread, isMethodMissing, capabilities, activeTurnByThread,
    liveAnsweredQaByThread, registerAsyncQuestionFromStep, streamsByThread, setActiveTurn, clearActiveTurn,
    pickLatestTurn, loadUnreadSet, toNormalizedThread, getSingleThreadHistCounts,
    triggerBackgroundThreadResume, backgroundTasks, tokenUsageByThread, isTerminalTurnSt, now,
    activeTurnAtByThread,
  });

  return {
    onDelta: (fn) => { deltaListeners.add(fn); return () => deltaListeners.delete(fn); },
    isInternalThread: visibility.isInternal,
    ensureStarted, getStatus, reconnect, restart: reconnect, close,
    refreshBackgroundTasks: backgroundTasks.refresh,
    listProjects, createProject, setProjectSidebarState, listHostDirs: (dirPath = '') => diskFallback.listHostDirs(dirPath, Array.from(projectsById.values())),
    listThreads, createThread, getThreadSnapshot, watchThread, sendMessage, prepareUploadPath, resolveDownloadPath, interruptTurn,
    queueList: async ({ threadId }) => (!(await ensureOnline()) ? { ok: true, source: 'disk', hostAttached: false, threadId, items: [] } : { ok: true, source: 'cdp', hostAttached: true, threadId, items: await syncQueueAndEmit(threadId) }),
    queueUpdate,
    queueDelete: ({ threadId, queuedSubmissionId }) => queueRpc('thread/queue/delete', { threadId, queuedSubmissionId }),
    queueReorder: ({ threadId, queuedSubmissionIds }) => queueRpc('thread/queue/reorder', { threadId, queuedSubmissionIds }),
    queueStart, queueSteer, queueMergeSend, updateSettings, annotateThread, forkThread, deleteThread,
    compactThread: async ({ threadId }) => { await requireDesktop(); await withThreadLoaded(threadId, () => cdpClient.rpc('thread/compact/start', { threadId }, { timeoutMs: 10_000 })); return { ok: true, threadId }; },
    listModels, getOverview, listInbox, respondInbox,
    getGitStatus: async ({ projectId = '', threadId = '' } = {}) => diskFallback.getGitStatus({ rawCwd: await resolveRawCwd({ projectId, threadId }), projectId }),
    getGitDiff: async ({ projectId = '', threadId = '', filePath = '' } = {}) => diskFallback.getGitDiff({ rawCwd: await resolveRawCwd({ projectId, threadId }), projectId, filePath, maxDiffBytes: MAX_DIFF_BYTES }),
    _inbox: inbox, _cdp: cdpClient, _diskFallback: diskFallback,
  };
}
