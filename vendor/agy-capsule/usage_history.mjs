import { closeSync, openSync, readdirSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { fileStamp } from './sqlite_cache.mjs';

const COUNTERS = ['uncached', 'cacheRead', 'cacheWrite', 'output'];
const RECENT_WRITE_MS = 60_000;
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
}) {
  const files = new Map();
  let totals = null;
  let scanning = null;
  async function scan(extraActiveIds = []) {
    const activeIds = new Set([...(getActiveIds() || []), ...extraActiveIds].filter(Boolean));
    const present = new Set();
    let changed = totals === null;
    let unchanged = 0;
    let unread = 0;
    for (const directory of directories) {
      let names = [];
      try { names = readdirSync(directory).sort(); } catch {} // a product that was never used has no folder
      for (const name of names) {
        if (!name.endsWith('.db')) continue;
        const path = join(directory, name);
        const before = pairStamp(path);
        if (!before) continue;
        present.add(path);
        const stale = files.get(path)?.key !== before.key;
        if (stale) {
          const conversationId = name.slice(0, -3);
          const recentlyModified = now() - before.mtimeMs < recentMs;
          // Skip immutable=1 for open WALs, active conversations, or recently modified files.
          const immutable = !before.hasWal && !activeIds.has(conversationId) && !recentlyModified;
          try {
            const rawResult = readRequests(path, { immutable });
            const requests = Array.isArray(rawResult)
              ? rawResult
              : Array.isArray(rawResult?.requests)
                ? rawResult.requests
                : [];
            const parentId = typeof rawResult?.parentId === 'string' ? rawResult.parentId.trim() : '';
            const rootId = typeof rawResult?.rootId === 'string' ? rawResult.rootId.trim() : '';
            const after = pairStamp(path);
            if (!after) {
              // Deleted mid-read: drop from present so cleanup removes stale cached rows now.
              present.delete(path);
            } else if (after.key === before.key) {
              // Only cache if .db and non-empty -wal stayed unchanged during the read.
              files.set(path, {
                key: before.key,
                cid: conversationId,
                parentId,
                rootId,
                requests: requests.map(req => (req.source ? req : { ...req, source: path })),
              });
              changed = true;
            } else {
              // Changed mid-read: SQLite WAL MVCC still yields a consistent snapshot at read start;
              // keep the fresher rows with an empty key so the next scan still re-reads newer frames.
              files.set(path, {
                key: '',
                cid: conversationId,
                parentId,
                rootId,
                requests: requests.map(req => (req.source ? req : { ...req, source: path })),
              });
              changed = true;
              unread++;
            }
          } catch {
            unread++; // keeps its last good rows, if any, and is tried again by the next scan
          }
        }
        if (stale || ++unchanged % 64 === 0) await pause();
      }
    }
    for (const path of files.keys()) {
      if (present.has(path)) continue;
      files.delete(path);
      changed = true;
    }
    if (changed) {
      const ordered = [...files.entries()].sort(byKey).flatMap(([, file]) => file.requests);
      totals = summarizeUsage(ordered);
    }
    return { ...totals, unread };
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
      const extra = options?.activeId ? [options.activeId] : [];
      scanning ??= scan(extra).finally(() => { scanning = null; });
      return scanning;
    },
    summarizeForIds,
    summarizeGroups,
  };
}
