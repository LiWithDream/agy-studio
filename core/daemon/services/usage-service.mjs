/**
 * Cached daily & per-model Token Usage service for the unified daemon.
 * Reuses incremental mtime/WAL stamp scanning with zero extra processes.
 * Properly chains follow-up scans when `force: true` or a new `activeId` arrives mid-scan.
 */
import os from 'node:os';
import path from 'node:path';
import { createUsageHistory } from '../../../vendor/agy-capsule/usage_history.mjs';
import { createCodexUsageHistory } from './codex-usage-reader.mjs';
import { readConversationUsageRecord } from './usage-reader.mjs';

const EMPTY_UNDATED = () => ({ requests: 0, uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
const MAX_PROJECTS = 120;
const MIN_RESCAN_MS = 4000;
const FORCE_COALESCE_MS = 1000;

function addBucket(target, source) {
  target.requests += source.requests;
  target.uncached += source.uncached;
  target.cacheRead += source.cacheRead;
  target.cacheWrite += source.cacheWrite;
  target.output += source.output;
}

// Keep the vendor's sorted day/model arrays. Never add into a cached source bucket.
function mergeUsage(agy, codex) {
  const days = new Map();
  const undated = EMPTY_UNDATED();
  for (const source of [agy, codex]) {
    addBucket(undated, source.undated);
    for (const row of source.days) {
      const { date } = row;
      if (!days.has(date)) days.set(date, { date, ...EMPTY_UNDATED(), models: new Map() });
      const day = days.get(date);
      addBucket(day, row);
      for (const model of row.models) {
        const { name } = model;
        if (!day.models.has(name)) day.models.set(name, { name, ...EMPTY_UNDATED() });
        addBucket(day.models.get(name), model);
      }
    }
  }
  const sorted = map => [...map.keys()].sort().map(key => map.get(key));
  return { days: sorted(days).map(day => ({ ...day, models: sorted(day.models) })), undated };
}

function directories(list, single) {
  const raw = Array.isArray(list) ? [single, ...list] : [single];
  return [...new Set(raw.filter(dir => typeof dir === 'string' && dir.trim()).map(dir => path.resolve(dir.trim())))];
}

function normalizeIdList(rawList, limit = 500) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(rawList) ? rawList : []) {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= limit) break;
  }
  return out;
}

function sanitizeProjects(groups, dirs) {
  const sanitized = {};
  const projectDirs = {};
  let count = 0;
  for (const [key, value] of Object.entries(groups)) {
    if (count >= MAX_PROJECTS) break;
    const pid = key.trim();
    if (!pid || pid === '__proto__') continue;
    sanitized[pid] = normalizeIdList(value);
    count++;
  }
  if (dirs && typeof dirs === 'object' && !Array.isArray(dirs)) {
    for (const [key, value] of Object.entries(dirs).slice(0, MAX_PROJECTS)) {
      const pid = key.trim();
      if (!pid || pid === '__proto__' || typeof value !== 'string' || !value.trim()) continue;
      if (!Object.hasOwn(sanitized, pid)) {
        if (count >= MAX_PROJECTS) continue;
        sanitized[pid] = [];
        count++;
      }
      projectDirs[pid] = value.trim();
    }
  }
  return { sanitized, projectDirs };
}

export function createUsageService({
  history: fixedHistory = null,
  nowFn = Date.now,
  minRescanMs = MIN_RESCAN_MS,
  forceCoalesceMs = FORCE_COALESCE_MS,
} = {}) {
  let sharedHistory = fixedHistory;
  let lastResult = null;
  let lastScanTs = 0;
  let lastForceScanTs = 0;
  let inFlightPromise = null;
  let inFlightForced = false;
  let inFlightActiveIds = new Set();

  function getHistory(payload) {
    // Explicit data roots isolate both sources from the live daemon's cache and home.
    if (typeof payload?.conversationsDir === 'string' || Array.isArray(payload?.conversationsDirs)
      || Array.isArray(payload?.codexDirs)) {
      return {
        agy: createUsageHistory({
          directories: directories(payload.conversationsDirs, payload.conversationsDir),
          readRequests: readConversationUsageRecord,
          watch: false,
        }),
        codex: createCodexUsageHistory({ directories: directories(payload.codexDirs) }),
      };
    }
    sharedHistory ??= {
      agy: createUsageHistory({
        directories: [path.join(os.homedir(), '.gemini', 'antigravity', 'conversations')],
        readRequests: readConversationUsageRecord,
      }),
      codex: createCodexUsageHistory(),
    };
    return sharedHistory;
  }

  async function scan(history, activeId, { forced = false } = {}) {
    const [agy, codex] = await Promise.all([
      history.agy.read({ activeId, force: forced }),
      history.codex.read(),
    ]);
    return {
      ok: true, generatedAt: nowFn(), ...mergeUsage(agy, codex),
      unread: agy.unread + codex.unread,
    };
  }

  function runFreshScan(history, activeId, { forced = false } = {}) {
    inFlightActiveIds = new Set(activeId ? [activeId] : []);
    inFlightForced = forced;
    const p = scan(history, activeId, { forced })
      .then(result => {
        lastResult = result;
        lastScanTs = result.generatedAt;
        if (forced) lastForceScanTs = result.generatedAt;
        return result;
      })
      .finally(() => {
        if (inFlightPromise === p) {
          inFlightPromise = null;
          inFlightForced = false;
          inFlightActiveIds = new Set();
        }
      });
    inFlightPromise = p;
    return p;
  }

  async function ensureBaseUsage(history, { force, activeId }) {
    if (history !== sharedHistory) return scan(history, activeId, { forced: force });
    const now = nowFn();
    const forceCoalesced = lastForceScanTs > 0 && now - lastForceScanTs < forceCoalesceMs;

    if (force) {
      if (inFlightPromise) {
        if (inFlightForced || forceCoalesced) return inFlightPromise;
        await inFlightPromise.catch(() => {});
        if (lastForceScanTs > 0 && nowFn() - lastForceScanTs < forceCoalesceMs && lastResult) return lastResult;
        return runFreshScan(history, activeId, { forced: true });
      }
      if (lastResult && forceCoalesced) return lastResult;
      return runFreshScan(history, activeId, { forced: true });
    }

    if (!inFlightPromise && lastResult && now - lastScanTs < minRescanMs) return lastResult;
    if (inFlightPromise) {
      const needsFollowUp = Boolean(activeId && !inFlightActiveIds.has(activeId));
      if (!needsFollowUp) return inFlightPromise;
      await inFlightPromise.catch(() => {});
    }
    return runFreshScan(history, activeId, { forced: false });
  }

  async function collectUsageStatsAsync(payload = {}) {
    const force = Boolean(payload?.force);
    const activeId = typeof payload?.activeId === 'string' ? payload.activeId.trim() : '';
    const history = getHistory(payload);
    const loadBase = () => ensureBaseUsage(history, { force, activeId });

    if (payload?.projectGroups && typeof payload.projectGroups === 'object' && !Array.isArray(payload.projectGroups)) {
      const { sanitized, projectDirs } = sanitizeProjects(payload.projectGroups, payload.projectDirs);
      if (!Object.keys(projectDirs).length && !Object.values(sanitized).some(ids => ids.length)) {
        const byProject = Object.fromEntries(Object.keys(sanitized).map(pid => [pid, { totalTokens: 0, requests: 0 }]));
        return { ok: true, generatedAt: nowFn(), globalTotalTokens: 0, byProject };
      }
      const base = await loadBase();
      const grouped = history.agy.summarizeGroups(sanitized);
      const codex = history.codex.summarizeForProjectDirs(projectDirs);
      for (const [pid, usage] of Object.entries(codex.byProject)) {
        grouped.byProject[pid].totalTokens += usage.totalTokens;
        grouped.byProject[pid].requests += usage.requests;
      }
      return {
        ok: true, generatedAt: base.generatedAt, byProject: grouped.byProject,
        globalTotalTokens: grouped.globalTotalTokens + codex.globalTotalTokens,
      };
    }

    if (Array.isArray(payload?.conversationIds) || typeof payload?.projectDir === 'string') {
      const ids = normalizeIdList(payload.conversationIds);
      const dir = typeof payload.projectDir === 'string' ? payload.projectDir.trim() : '';
      if (!ids.length && !dir) {
        return {
          ok: true, generatedAt: nowFn(), days: [], undated: EMPTY_UNDATED(), unread: 0,
          conversationCount: 0, globalTotalTokens: 0, byChat: {},
        };
      }
      const base = await loadBase();
      const filtered = history.agy.summarizeForIds(ids);
      const codex = history.codex.summarizeForDir(dir);
      return {
        ok: true, generatedAt: base.generatedAt, ...mergeUsage(filtered, codex), unread: base.unread,
        conversationCount: ids.length, byChat: filtered.byChat,
        globalTotalTokens: filtered.globalTotalTokens + codex.globalTotalTokens,
      };
    }

    return loadBase();
  }

  function dispose() {
    sharedHistory?.agy?.close?.();
  }

  return { collectUsageStatsAsync, dispose };
}

const defaultUsageService = createUsageService();

export function collectUsageStatsAsync(payload = {}) {
  return defaultUsageService.collectUsageStatsAsync(payload);
}

export function disposeUsageService() {
  defaultUsageService.dispose();
}
