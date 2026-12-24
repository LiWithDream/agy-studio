import { closeSync, openSync, readdirSync, readSync, watch as fsWatch } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileStamp } from './sqlite_cache.mjs';

const COUNTERS = ['uncached', 'cacheRead', 'cacheWrite', 'output'];
const RECENT_WRITE_MS = 60_000;
const FULL_RECONCILE_MS = 60_000;
const MAX_DIRTY_CIDS = 2048;
const DB_WATCH_RE = /^(.+)\.db(?:-wal|-shm)?$/;
const tokensOf = request => COUNTERS.reduce((sum, key) => sum + request[key], 0);
const pad = value => String(value).padStart(2, '0');
const byKey = ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0);

// Days follow this computer's time zone, the clock the sidebar shows them on.
function localDay(epochMs) {
  const date = new Date(epochMs);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// Deterministic tie-breaker when the same response_id/message_id appears in more than one file:
// prefer the fullest token record, then dated over undated, earlier start time, named model, and path.
function preferRequest(candidate, known) {
  const diff = tokensOf(candidate) - tokensOf(known);
  if (diff !== 0) return diff > 0;
  const candidateDated = candidate.at !== null;
  const knownDated = known.at !== null;
  if (candidateDated !== knownDated) return candidateDated;
  if (candidateDated && candidate.at !== known.at) return candidate.at < known.at;
  const candidateModel = candidate.model || '';
  const knownModel = known.model || '';
  if (Boolean(candidateModel) !== Boolean(knownModel)) return Boolean(candidateModel);
  if (candidateModel !== knownModel) return candidateModel < knownModel;
  const a = candidate.source || '';
  const b = known.source || '';
  return a !== b ? a < b : false;
}

// Adds requests up per local day and, within a day, per model. A response stored in more than
// one conversation file is one request and keeps its fullest record; a request without a start
// time counts towards no day.
export function summarizeUsage(requests) {
  const identified = new Map();
  const counted = [];
  for (const request of requests) {
    if (!request.id) { counted.push(request); continue; }
    const known = identified.get(request.id);
    if (!known || preferRequest(request, known)) identified.set(request.id, request);
  }
  for (const request of identified.values()) counted.push(request);
  const emptyBucket = () => ({ requests: 0, uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
  const add = (bucket, request) => {
    bucket.requests++;
    for (const key of COUNTERS) bucket[key] += request[key];
  };
  const days = new Map();
  const undated = emptyBucket();
  for (const request of counted) {
    if (request.at === null) { add(undated, request); continue; }
    const date = localDay(request.at);
    const day = days.get(date) ?? days.set(date, { total: emptyBucket(), models: new Map() }).get(date);
    add(day.total, request);
    const model = request.model || '';
    add(day.models.get(model) ?? day.models.set(model, emptyBucket()).get(model), request);
  }
  return {
    days: [...days].sort(byKey).map(([date, day]) => ({
      date,
      ...day.total,
      models: [...day.models].sort(byKey).map(([name, bucket]) => ({ name, ...bucket })),
    })),
    undated,
  };
}

function readWalIndexStamp(shmPath) {
  let fd = -1;
  try {
    fd = openSync(shmPath, 'r');
    const buf = Buffer.allocUnsafe(48);
    if (readSync(fd, buf, 0, 48, 0) < 48) return '';
    // SQLite WAL-index header: iChange (8), mxFrame (16), aCksum (40, 44) update on every WAL commit
    return `${buf.readUInt32LE(8)}:${buf.readUInt32LE(16)}:${buf.readUInt32LE(40)}:${buf.readUInt32LE(44)}`;
  } catch {
    return '';
  } finally {
    if (fd >= 0) {
      try { closeSync(fd); } catch {}
    }
  }
}

function pairStamp(path) {
  const db = fileStamp(path);
  if (!db || db.size === 0n) return null;
  const wal = fileStamp(path + '-wal');
  // Opening a recently closed WAL DB plain read-only can leave an empty 0-byte -wal;
  // only a non-empty -wal holds frames that affect reads or the snapshot fingerprint.
  const activeWal = wal && wal.size > 0n ? wal : null;
  const shmTag = activeWal ? readWalIndexStamp(path + '-shm') : '';
  return {
    key: db.key + '|' + (activeWal ? `${activeWal.key}${shmTag ? `|shm:${shmTag}` : ''}` : 'no-wal'),
    hasWal: Boolean(activeWal),
    mtimeMs: Math.max(db.mtimeMs, activeWal?.mtimeMs || 0),
  };
}

const sumBucketTokens = (bucket) => (bucket ? COUNTERS.reduce((sum, key) => sum + (bucket[key] || 0), 0) : 0);

function totalTokensOfSummary(summary) {
  if (!summary) return 0;
  let total = sumBucketTokens(summary.undated);
  for (const day of summary.days || []) total += sumBucketTokens(day);
  return total;
}

// Usage over every conversation database on disk. A database is read again only after it
// changed, and the event loop gets a turn between reads so polls keep being answered.
export function createUsageHistory({
  directories,
  readRequests,
  getActiveIds = () => [],
  recentMs = RECENT_WRITE_MS,
  now = Date.now,
  pause = () => new Promise(resolve => setImmediate(resolve)),
  watch = true,
  watchFn = fsWatch,
  fullReconcileMs = FULL_RECONCILE_MS,
}) {
  const watchEnabled = Boolean(watch) && recentMs > 0;
  const files = new Map();
  const watchers = new Map();
  let totals = null;
  let scanning = null;
  let needsFullReconcile = true;
  let lastFullReconcileAt = 0;
  let disposed = false;

  function closeWatcher(entry) {
    if (!entry) return;
    const w = entry.watcher;
    entry.watcher = null;
    entry.healthy = false;
    if (w) {
      try { w.close(); } catch {}
    }
  }

  function ensureWatchers() {
    if (!watchEnabled || disposed) return;
    for (const directory of directories) {
      let entry = watchers.get(directory);
      if (!entry) {
        entry = { watcher: null, healthy: false, disabled: false, dirtyCids: new Set() };
        watchers.set(directory, entry);
      }
      if (entry.watcher || entry.disabled) continue;
      try {
        // TODO(parity:win32): Windows fs.watch may emit null filenames, coalesced rename events,
        // or miss rapid WAL/SHM churn; the 60s full reconciliation sweep covers dropped/unattributed events.
        const w = watchFn(directory, { persistent: false }, (_eventType, filename) => {
          if (typeof filename === 'string' && filename) {
            const m = basename(filename).match(DB_WATCH_RE);
            if (!m) return;
            if (entry.dirtyCids.size >= MAX_DIRTY_CIDS) {
              entry.dirtyCids.clear();
              needsFullReconcile = true;
            } else {
              entry.dirtyCids.add(m[1]);
            }
          } else {
            needsFullReconcile = true;
          }
        });
        w.unref?.();
        w.on?.('error', () => {
          closeWatcher(entry);
          needsFullReconcile = true;
        });
        w.on?.('close', () => {
          if (entry.watcher === w) {
            entry.watcher = null;
            entry.healthy = false;
            needsFullReconcile = true;
          }
        });
        entry.watcher = w;
        entry.healthy = true;
      } catch {
        closeWatcher(entry);
        entry.disabled = true;
        needsFullReconcile = true;
      }
    }
  }

  function close() {
    disposed = true;
    for (const entry of watchers.values()) closeWatcher(entry);
    watchers.clear();
  }

  function scanFile(filePath, conversationId, activeIds, present) {
    const before = pairStamp(filePath);
    if (!before) {
      if (!present && files.delete(filePath)) return { stale: true, changed: true, unread: 0 };
      return { stale: false, changed: false, unread: 0 };
    }
    if (present) present.add(filePath);
    const stale = files.get(filePath)?.key !== before.key;
    if (!stale) return { stale: false, changed: false, unread: 0 };
    const recentlyModified = now() - before.mtimeMs < recentMs;
    // Skip immutable=1 for open WALs, active conversations, or recently modified files.
    const immutable = !before.hasWal && !activeIds.has(conversationId) && !recentlyModified;
    try {
      const rawResult = readRequests(filePath, { immutable });
      const requests = Array.isArray(rawResult)
        ? rawResult
        : Array.isArray(rawResult?.requests)
          ? rawResult.requests
          : [];
      const parentId = typeof rawResult?.parentId === 'string' ? rawResult.parentId.trim() : '';
      const rootId = typeof rawResult?.rootId === 'string' ? rawResult.rootId.trim() : '';
      const after = pairStamp(filePath);
      if (!after) {
        if (present) present.delete(filePath);
        const removed = files.delete(filePath);
        return { stale: true, changed: removed, unread: 0 };
      }
      if (after.key === before.key) {
        files.set(filePath, {
          key: before.key, cid: conversationId, parentId, rootId,
          requests: requests.map(req => (req.source ? req : { ...req, source: filePath })),
        });
        return { stale: true, changed: true, unread: 0 };
      }
      files.set(filePath, {
        key: '', cid: conversationId, parentId, rootId,
        requests: requests.map(req => (req.source ? req : { ...req, source: filePath })),
      });
      return { stale: true, changed: true, unread: 1 };
    } catch {
      return { stale: true, changed: false, unread: 1 };
    }
  }

  async function scan(extraActiveIds = []) {
    ensureWatchers();
    const activeIds = new Set([...(getActiveIds() || []), ...extraActiveIds].filter(Boolean));
    let changed = totals === null;
    let unchanged = 0;
    let unread = 0;
    const allWatchersHealthy =
      watchEnabled && !disposed && directories.length > 0 && directories.every(d => watchers.get(d)?.healthy);
    const fullReconcileDue =
      totals === null ||
      needsFullReconcile ||
      !allWatchersHealthy ||
      lastFullReconcileAt === 0 ||
      now() - lastFullReconcileAt >= fullReconcileMs;

    if (!fullReconcileDue) {
      let sweepCompleted = false;
      try {
        for (const directory of directories) {
          const entry = watchers.get(directory);
          const targets = new Set(entry ? entry.dirtyCids : []);
          if (entry) entry.dirtyCids.clear();
          for (const id of activeIds) targets.add(id);
          for (const [cachedPath, cachedFile] of files.entries()) {
            if (cachedFile.key === '' && dirname(cachedPath) === directory) targets.add(cachedFile.cid);
          }
          for (const cid of targets) {
            const res = scanFile(join(directory, `${cid}.db`), cid, activeIds, null);
            if (res.changed) changed = true;
            unread += res.unread;
            if (res.stale || ++unchanged % 64 === 0) await pause();
          }
        }
        if (changed) {
          const ordered = [...files.entries()].sort(byKey).flatMap(([, file]) => file.requests);
          totals = summarizeUsage(ordered);
        }
        sweepCompleted = true;
        return { ...totals, unread };
      } finally {
        if (!sweepCompleted) needsFullReconcile = true;
      }
    }

    for (const directory of directories) {
      const entry = watchers.get(directory);
      if (entry) entry.dirtyCids.clear();
    }
    needsFullReconcile = false;
    let sweepCompleted = false;
    try {
      const present = new Set();
      for (const directory of directories) {
        let names = [];
        try { names = readdirSync(directory).sort(); } catch {} // a product that was never used has no folder
        for (const name of names) {
          if (!name.endsWith('.db')) continue;
          const filePath = join(directory, name);
          const res = scanFile(filePath, name.slice(0, -3), activeIds, present);
          if (res.changed) changed = true;
          unread += res.unread;
          if (res.stale || ++unchanged % 64 === 0) await pause();
        }
      }
      for (const filePath of files.keys()) {
        if (present.has(filePath)) continue;
        files.delete(filePath);
        changed = true;
      }
      if (changed) {
        const ordered = [...files.entries()].sort(byKey).flatMap(([, file]) => file.requests);
        totals = summarizeUsage(ordered);
      }
      lastFullReconcileAt = now();
      sweepCompleted = true;
      return { ...totals, unread };
    } finally {
      if (!sweepCompleted) needsFullReconcile = true;
    }
  }
  function buildChildrenMap() {
    const childrenByParent = new Map();
    const addEdge = (parent, child) => {
      if (!parent || !child || parent === child) return;
      let set = childrenByParent.get(parent);
      if (!set) {
        set = new Set();
        childrenByParent.set(parent, set);
      }
      set.add(child);
    };
    for (const file of files.values()) {
      addEdge(file.parentId, file.cid);
      addEdge(file.rootId, file.cid);
    }
    return childrenByParent;
  }
  function expandDescendants(seedIds, childrenByParent) {
    const visited = new Set();
    const queue = [];
    for (const raw of seedIds || []) {
      const id = typeof raw === 'string' ? raw.trim() : '';
      if (!id || visited.has(id)) continue;
      visited.add(id);
      queue.push(id);
    }
    for (let i = 0; i < queue.length; i++) {
      const next = childrenByParent.get(queue[i]);
      if (!next) continue;
      for (const childId of next) {
        if (!visited.has(childId)) {
          visited.add(childId);
          queue.push(childId);
        }
      }
    }
    return visited;
  }
  function summarizeForIds(ids = []) {
    const idSet = new Set(
      (Array.isArray(ids) ? ids : []).map(id => (typeof id === 'string' ? id.trim() : '')).filter(Boolean)
    );
    const globalTotalTokens = totalTokensOfSummary(totals);
    if (!idSet.size) {
      return {
        days: [],
        undated: { requests: 0, uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
        globalTotalTokens,
        byChat: {},
      };
    }
    const sortedEntries = [...files.entries()].sort(byKey);
    const byCid = new Map();
    for (const [, file] of sortedEntries) {
      const list = byCid.get(file.cid);
      if (list) list.push(...file.requests);
      else byCid.set(file.cid, file.requests.slice());
    }
    const childrenByParent = buildChildrenMap();
    const expandedAll = expandDescendants(idSet, childrenByParent);
    const ordered = [];
    for (const [, file] of sortedEntries) {
      if (expandedAll.has(file.cid)) ordered.push(...file.requests);
    }
    const byChat = {};
    for (const cid of idSet) {
      const chatTree = expandDescendants([cid], childrenByParent);
      const reqs = [];
      for (const treeCid of chatTree) {
        const list = byCid.get(treeCid);
        if (list) reqs.push(...list);
      }
      if (!reqs.length) {
        byChat[cid] = { totalTokens: 0, requests: 0 };
        continue;
      }
      const chatSum = summarizeUsage(reqs);
      byChat[cid] = {
        totalTokens: totalTokensOfSummary(chatSum),
        requests: (chatSum.undated?.requests || 0) + chatSum.days.reduce((n, d) => n + (d.requests || 0), 0),
      };
    }
    return { ...summarizeUsage(ordered), globalTotalTokens, byChat };
  }
  function summarizeGroups(groups = {}) {
    const byCid = new Map();
    for (const [, file] of [...files.entries()].sort(byKey)) {
      const list = byCid.get(file.cid);
      if (list) list.push(file.requests);
      else byCid.set(file.cid, [file.requests]);
    }
    const childrenByParent = buildChildrenMap();
    const byProject = {};
    for (const [projectId, rawIds] of Object.entries(groups || {})) {
      const seenIds = new Set();
      const seedIds = [];
      for (const raw of Array.isArray(rawIds) ? rawIds : []) {
        const cid = typeof raw === 'string' ? raw.trim() : '';
        if (!cid || seenIds.has(cid)) continue;
        seenIds.add(cid);
        seedIds.push(cid);
      }
      const expanded = expandDescendants(seedIds, childrenByParent);
      const reqs = [];
      for (const cid of expanded) {
        const chunks = byCid.get(cid);
        if (chunks) {
          for (const chunk of chunks) reqs.push(...chunk);
        }
      }
      if (!reqs.length) {
        byProject[projectId] = { totalTokens: 0, requests: 0 };
        continue;
      }
      const sum = summarizeUsage(reqs);
      const requests =
        (sum.undated?.requests || 0) + sum.days.reduce((count, day) => count + (day.requests || 0), 0);
      byProject[projectId] = { totalTokens: totalTokensOfSummary(sum), requests };
    }
    return { globalTotalTokens: totalTokensOfSummary(totals), byProject };
  }
  return {
    // Concurrent callers share one scan.
    read(options = {}) {
      if (options?.force) needsFullReconcile = true;
      const extra = options?.activeId ? [options.activeId] : [];
      scanning ??= scan(extra).finally(() => { scanning = null; });
      return scanning;
    },
    summarizeForIds,
    summarizeGroups,
    close,
    dispose: close,
  };
}
