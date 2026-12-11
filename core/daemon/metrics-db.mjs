/**
 * 4. Read-Only SQLite & Protobuf Conversation Metrics Engine
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DB_FILE_RE,
  DatabaseSync,
  UUID_RE,
  isUncPath,
  setBounded
} from './env.mjs';
import { getActiveConfig } from './prefs-bundle.mjs';
import { extractLatestStepPlanFromOpenDb } from './remote/disk-fallback.mjs';

import { parseProtoFieldsLast as parseProto, readUtf8 } from '../shared/proto-wire.mjs';

function fmtTok(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(Math.round(v));
}

function fmtNum(n) {
  return Math.round(Number(n) || 0).toLocaleString('en-US');
}

function formatContextCeiling(tokens) {
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}M`;
  return `${Math.round(tokens / 1_000)}k`;
}

function getDbStatByPath(dbPath) {
  try {
    const st = fs.statSync(dbPath, { throwIfNoEntry: false });
    if (!st) return null;
    const wst = fs.statSync(`${dbPath}-wal`, { throwIfNoEntry: false });
    const walSig = wst ? `${wst.size}:${Math.floor(wst.mtimeMs)}` : '0:0';
    return {
      dbPath,
      mtimeMs: Math.max(st.mtimeMs, wst ? wst.mtimeMs : 0),
      sig: `${st.size}:${Math.floor(st.mtimeMs)}|${walSig}`
    };
  } catch {
    return null;
  }
}

let tmpSeq = 0;
function withReadOnlyDb(dbPath, timeoutMs, fn) {
  if (!isUncPath(dbPath)) {
    const db = new DatabaseSync(dbPath, { readOnly: true, timeout: timeoutMs });
    try {
      return fn(db);
    } finally {
      try {
        db.close();
      } catch {}
    }
  }
  tmpSeq = (tmpSeq + 1) % 100000;
  const tmpBase = path.join(os.tmpdir(), `ac-wsl-sqlite-${process.pid}-${Date.now()}-${tmpSeq}.db`);
  let tmpDb = null;
  try {
    fs.copyFileSync(dbPath, tmpBase);
    const walPath = `${dbPath}-wal`;
    if (fs.existsSync(walPath)) {
      try {
        fs.copyFileSync(walPath, `${tmpBase}-wal`);
      } catch {}
    }
    tmpDb = new DatabaseSync(tmpBase, { readOnly: true, timeout: timeoutMs });
    return fn(tmpDb);
  } finally {
    try {
      tmpDb?.close();
    } catch {}
    for (const sfx of ['', '-wal', '-shm']) {
      try {
        fs.rmSync(`${tmpBase}${sfx}`, { force: true });
      } catch {}
    }
  }
}

function parseGenMetadataRow(r) {
  const top = parseProto(r.data);
  const chatRaw = top.get(1);
  const chat = chatRaw instanceof Uint8Array ? parseProto(chatRaw) : new Map();
  const usageRaw = chat.get(4);
  const usage = usageRaw instanceof Uint8Array ? parseProto(usageRaw) : new Map();
  const chatStartRaw = chat.get(9);
  const chatStart = chatStartRaw instanceof Uint8Array ? parseProto(chatStartRaw) : new Map();
  const ctxWinRaw = chatStart.get(10);
  const ctxWin = ctxWinRaw instanceof Uint8Array ? parseProto(ctxWinRaw) : new Map();
  const maxCtx = ctxWin.get(4) || 0;
  const ttftRaw = chat.get(11);
  const ttftMap = ttftRaw instanceof Uint8Array ? parseProto(ttftRaw) : new Map();
  const streamRaw = chat.get(12);
  const streamMap = streamRaw instanceof Uint8Array ? parseProto(streamRaw) : new Map();

  const inTok = usage.get(2) || 0;
  const outTok = usage.get(3) || 0;
  const cacheRead = usage.get(5) || 0;
  const thinkTok = usage.get(9) || 0;
  const respTok = usage.get(10) || 0;
  const ttft = (ttftMap.get(1) || 0) + (ttftMap.get(2) || 0) / 1e9;
  const stream = (streamMap.get(1) || 0) + (streamMap.get(2) || 0) / 1e9;

  return {
    idx: r.idx,
    inTok,
    outTok,
    cacheRead,
    ctx: inTok + cacheRead,
    maxCtx,
    thinkTok,
    respTok,
    ttft,
    stream,
    totDur: ttft + stream
  };
}

const lineageCacheByDir = new Map();
const summaryLineageCache = new Map();
const childScalarCache = new Map();
const metricsPayloadCache = new Map();

const LINEAGE_SCAN_CHUNK_SIZE = 10;
const LINEAGE_FAILED_RETRY_TTL_MS = 5000;
const LINEAGE_MAX_CHURN_PASSES = 3;
const MAX_LINEAGE_DIRS = 16;

async function getDbStatByPathAsync(dbPath) {
  try {
    const st = await fs.promises.stat(dbPath).catch(() => null);
    if (!st) return null;
    const wst = await fs.promises.stat(`${dbPath}-wal`).catch(() => null);
    const walSig = wst ? `${wst.size}:${Math.floor(wst.mtimeMs)}` : '0:0';
    return {
      dbPath,
      mtimeMs: Math.max(st.mtimeMs, wst ? wst.mtimeMs : 0),
      sig: `${st.size}:${Math.floor(st.mtimeMs)}|${walSig}`
    };
  } catch {
    return null;
  }
}

function readTrajectoryMetaFromDb(dbPath) {
  return withReadOnlyDb(dbPath, 20, (db) => {
    const row = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get();
    if (!row?.data) return { hasMeta: false, parentId: '', rootId: '' };
    const meta = parseProto(row.data);
    return {
      hasMeta: true,
      parentId: readUtf8(meta.get(5)).trim(),
      rootId: readUtf8(meta.get(6)).trim()
    };
  });
}

function getOrCreateDirState(conversationsDir) {
  let dirState = lineageCacheByDir.get(conversationsDir);
  if (!dirState) {
    dirState = {
      observedMtimeMs: -1,
      completedMtimeMs: -1,
      revision: 0,
      nextRetryAtMs: 0,
      nodes: new Map(),
      byParent: new Map(),
      byRoot: new Map(),
      inFlight: null,
      rescanOpts: null
    };
    setBounded(lineageCacheByDir, conversationsDir, dirState, MAX_LINEAGE_DIRS);
  }
  return dirState;
}

function rebuildDirIndices(dirState) {
  const byParent = new Map();
  const byRoot = new Map();
  for (const [uuid, node] of dirState.nodes.entries()) {
    if (node.parentId && node.parentId !== uuid) {
      let s = byParent.get(node.parentId);
      if (!s) {
        s = new Set();
        byParent.set(node.parentId, s);
      }
      s.add(uuid);
    }
    if (node.rootId && node.rootId !== uuid) {
      let r = byRoot.get(node.rootId);
      if (!r) {
        r = new Set();
        byRoot.set(node.rootId, r);
      }
      r.add(uuid);
    }
  }
  dirState.byParent = byParent;
  dirState.byRoot = byRoot;
}

export function scheduleLineageDirScan(conversationsDir, opts = {}) {
  if (!DatabaseSync || !conversationsDir) return Promise.resolve(null);
  const dirState = getOrCreateDirState(conversationsDir);
  if (dirState.inFlight) {
    if (opts && (opts.force || opts.readMetaFn || opts.retryTtlMs !== undefined || opts.chunkSize !== undefined)) {
      dirState.rescanOpts = opts;
    }
    return dirState.inFlight;
  }

  const task = (async () => {
    let activeOpts = opts || {};
    for (let pass = 0; pass < LINEAGE_MAX_CHURN_PASSES; pass += 1) {
      const chunkSize = Math.max(1, Number(activeOpts.chunkSize) || LINEAGE_SCAN_CHUNK_SIZE);
      const retryTtlMs = Math.max(
        0,
        activeOpts.retryTtlMs !== undefined ? Number(activeOpts.retryTtlMs) : LINEAGE_FAILED_RETRY_TTL_MS
      );
      const force = Boolean(activeOpts.force);
      const readMetaFn = typeof activeOpts.readMetaFn === 'function' ? activeOpts.readMetaFn : readTrajectoryMetaFromDb;

      const startSt = await fs.promises.stat(conversationsDir).catch(() => null);
      if (!startSt || !startSt.isDirectory()) return;

      const startMtimeMs = startSt.mtimeMs;
      const nowMs = Date.now();
      let hasDueRetries = false;
      if (dirState.nextRetryAtMs > 0) {
        if (nowMs >= dirState.nextRetryAtMs) {
          hasDueRetries = true;
        } else if (activeOpts.retryTtlMs !== undefined) {
          for (const node of dirState.nodes.values()) {
            if (node.failedOpen && nowMs >= (node.failedAtMs || 0) + retryTtlMs) {
              hasDueRetries = true;
              break;
            }
          }
        }
      }
      if (!force && startMtimeMs === dirState.completedMtimeMs && !hasDueRetries) {
        return;
      }

      dirState.observedMtimeMs = startMtimeMs;

      let entries;
      try {
        entries = await fs.promises.readdir(conversationsDir);
      } catch {
        // Keep prior nodes/edges intact on transient directory read error
        return;
      }

      const nextNodes = new Map(dirState.nodes);
      const seen = new Set();
      let minNextRetryAtMs = 0;
      let processedInChunk = 0;
      let nodesChanged = false;
      let edgesChanged = false;

      for (const name of entries) {
        const m = name.match(DB_FILE_RE);
        if (!m) continue;
        const uuid = m[1];
        seen.add(uuid);

        processedInChunk += 1;
        if (processedInChunk >= chunkSize) {
          processedInChunk = 0;
          await new Promise((resolve) => setImmediate(resolve));
        }

        const existing = nextNodes.get(uuid);
        if (existing?.hasMeta && !existing.failedOpen && !force) continue;

        const dbPath = path.join(conversationsDir, name);
        const info = await getDbStatByPathAsync(dbPath);
        if (!info) continue;

        const checkNow = Date.now();
        if (existing && !force) {
          if (existing.failedOpen) {
            const effectiveRetryAt =
              activeOpts.retryTtlMs !== undefined ? (existing.failedAtMs || 0) + retryTtlMs : existing.retryAfterMs;
            if (existing.sig === info.sig && checkNow < effectiveRetryAt) {
              minNextRetryAtMs =
                minNextRetryAtMs === 0 ? effectiveRetryAt : Math.min(minNextRetryAtMs, effectiveRetryAt);
              continue;
            }
          } else if (existing.sig === info.sig) {
            continue;
          }
        }

        try {
          const metaRes = readMetaFn(dbPath);
          const nextEntry = {
            hasMeta: Boolean(metaRes?.hasMeta),
            parentId: String(metaRes?.parentId || '').trim(),
            rootId: String(metaRes?.rootId || '').trim(),
            sig: info.sig,
            failedOpen: false,
            failedAtMs: 0,
            retryAfterMs: 0
          };
          if (!existing) nodesChanged = true;
          if (
            (existing?.parentId || '') !== nextEntry.parentId ||
            (existing?.rootId || '') !== nextEntry.rootId ||
            Boolean(existing?.hasMeta) !== nextEntry.hasMeta
          ) {
            edgesChanged = true;
            nodesChanged = true;
          }
          nextNodes.set(uuid, nextEntry);
        } catch {
          // Transient open/read failure: preserve any prior edges and retry after bounded TTL
          const failNow = Date.now();
          const retryAfterMs = failNow + retryTtlMs;
          if (!existing) nodesChanged = true;
          nextNodes.set(uuid, {
            hasMeta: Boolean(existing?.hasMeta),
            parentId: existing?.parentId || '',
            rootId: existing?.rootId || '',
            sig: info.sig,
            failedOpen: true,
            failedAtMs: failNow,
            retryAfterMs
          });
          minNextRetryAtMs = minNextRetryAtMs === 0 ? retryAfterMs : Math.min(minNextRetryAtMs, retryAfterMs);
        }
      }

      for (const [id, prevNode] of Array.from(nextNodes.entries())) {
        if (!seen.has(id)) {
          nodesChanged = true;
          if (prevNode?.parentId || prevNode?.rootId) edgesChanged = true;
          nextNodes.delete(id);
        }
      }

      const endSt = await fs.promises.stat(conversationsDir).catch(() => null);
      if (!endSt || !endSt.isDirectory()) return;

      if (endSt.mtimeMs !== startMtimeMs) {
        // Directory churned mid-scan: never commit a half-built index or advance completedMtimeMs
        dirState.observedMtimeMs = endSt.mtimeMs;
        activeOpts = { ...activeOpts, force: false };
        await new Promise((resolve) => setImmediate(resolve));
        continue;
      }

      dirState.nodes = nextNodes;
      dirState.nextRetryAtMs = minNextRetryAtMs;
      if (edgesChanged || (dirState.byParent.size === 0 && dirState.byRoot.size === 0 && nextNodes.size > 0)) {
        rebuildDirIndices(dirState);
      }
      if (nodesChanged) {
        dirState.revision += 1;
      }
      dirState.completedMtimeMs = startMtimeMs;

      if (dirState.rescanOpts) {
        activeOpts = dirState.rescanOpts;
        dirState.rescanOpts = null;
        continue;
      }
      return;
    }
  })().finally(() => {
    dirState.inFlight = null;
  });

  dirState.inFlight = task;
  return task;
}

export async function flushLineageScanForTest(conversationsDir, opts = {}) {
  if (!conversationsDir) return null;
  const dirState = getOrCreateDirState(conversationsDir);
  if (dirState.inFlight) {
    await dirState.inFlight;
  }
  await scheduleLineageDirScan(conversationsDir, opts);
  return {
    observedMtimeMs: dirState.observedMtimeMs,
    completedMtimeMs: dirState.completedMtimeMs,
    revision: dirState.revision,
    nodeCount: dirState.nodes.size
  };
}

export function getLineageStateForTest(conversationsDir) {
  const dirState = lineageCacheByDir.get(conversationsDir);
  if (!dirState) return null;
  return {
    observedMtimeMs: dirState.observedMtimeMs,
    completedMtimeMs: dirState.completedMtimeMs,
    revision: dirState.revision,
    nodeCount: dirState.nodes.size,
    inFlight: Boolean(dirState.inFlight)
  };
}

function readSummaryParentEdges(conversationsDir, precomputedStat = undefined) {
  if (!DatabaseSync || !conversationsDir) return new Map();
  const sumDbPath = path.join(path.dirname(conversationsDir), 'conversation_summaries.db');
  const info = precomputedStat !== undefined ? precomputedStat : getDbStatByPath(sumDbPath);
  if (!info) return new Map();
  const cached = summaryLineageCache.get(sumDbPath);
  if (cached && cached.sig === info.sig) return cached.byParent;
  try {
    const byParent = withReadOnlyDb(sumDbPath, 30, (db) => {
      const map = new Map();
      const rows = db
        .prepare(
          "SELECT conversation_id, parent_conversation_id FROM conversation_summaries WHERE parent_conversation_id IS NOT NULL AND parent_conversation_id != ''"
        )
        .all();
      for (const row of rows) {
        const cid = String(row.conversation_id || '').trim();
        const pid = String(row.parent_conversation_id || '').trim();
        if (!cid || !pid || cid === pid) continue;
        let s = map.get(pid);
        if (!s) {
          s = new Set();
          map.set(pid, s);
        }
        s.add(cid);
      }
      return map;
    });
    setBounded(summaryLineageCache, sumDbPath, { sig: info.sig, byParent }, 16);
    return byParent;
  } catch {
    return cached?.byParent || new Map();
  }
}

function getMergedParentChildren(parentId, dirByParent, summaryEdges) {
  const fromDir = dirByParent.get(parentId);
  const fromSum = summaryEdges.get(parentId);
  if (!fromDir && !fromSum) return null;
  if (!fromDir) return fromSum;
  if (!fromSum) return fromDir;
  const merged = new Set(fromDir);
  for (const id of fromSum) merged.add(id);
  return merged;
}

function getDescendantIds(cascadeId, conversationsDir, sumDbStat = undefined) {
  if (!DatabaseSync || !conversationsDir) return [];
  const dirState = getOrCreateDirState(conversationsDir);
  const summaryEdges = readSummaryParentEdges(conversationsDir, sumDbStat);

  const hasChildDb = (id) => fs.existsSync(path.join(conversationsDir, `${id}.db`));
  const direct = new Set();

  const rootChildren = dirState.byRoot.get(cascadeId);
  if (rootChildren) {
    for (const id of rootChildren) {
      if (id !== cascadeId && hasChildDb(id)) direct.add(id);
    }
  }
  const pSet = getMergedParentChildren(cascadeId, dirState.byParent, summaryEdges);
  if (pSet) {
    for (const id of pSet) {
      if (id !== cascadeId && hasChildDb(id)) direct.add(id);
    }
  }

  const queue = Array.from(direct);
  const visited = new Set([cascadeId, ...queue]);
  for (let i = 0; i < queue.length; i++) {
    const next = getMergedParentChildren(queue[i], dirState.byParent, summaryEdges);
    if (!next) continue;
    for (const id of next) {
      if (!visited.has(id) && hasChildDb(id)) {
        visited.add(id);
        queue.push(id);
      }
    }
  }
  return queue.sort();
}

function readChildMetrics(childId, conversationsDir) {
  const dbPath = path.join(conversationsDir, `${childId}.db`);
  const info = getDbStatByPath(dbPath);
  if (!info) return null;
  const cached = childScalarCache.get(dbPath);
  if (cached && cached.sig === info.sig) return cached;
  try {
    const entry = withReadOnlyDb(dbPath, 30, (db) => {
      const rows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();
      let calls = 0;
      let totalIn = 0;
      let totalCache = 0;
      let totalOut = 0;
      for (let i = 0; i < rows.length; i++) {
        const p = parseGenMetadataRow(rows[i]);
        if (p.ctx > 0 || p.outTok > 0) {
          calls += 1;
          totalIn += p.inTok;
          totalCache += p.cacheRead;
          totalOut += p.outTok;
        }
      }
      return { sig: info.sig, hasData: calls > 0, calls, totalIn, totalCache, totalOut };
    });
    setBounded(childScalarCache, dbPath, entry, 256);
    return entry;
  } catch {
    return cached || null;
  }
}

function parseSummaryTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1e12 ? Math.floor(raw) : Math.floor(raw * 1000);
  }
  const str = String(raw || '').trim();
  if (!str) return 0;
  const iso = str.includes('T') ? str : str.replace(' ', 'T');
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function parseRawSummarySubagentMeta(rawSummary) {
  if (!(rawSummary instanceof Uint8Array) || rawSummary.length === 0) {
    return { role: '', typeName: '' };
  }
  try {
    const top = parseProto(rawSummary);
    const metaRaw = top.get(17);
    if (!(metaRaw instanceof Uint8Array)) return { role: '', typeName: '' };
    const meta = parseProto(metaRaw);
    const specRaw = meta.get(8);
    if (specRaw instanceof Uint8Array) {
      const spec = parseProto(specRaw);
      const typeName = readUtf8(spec.get(1)).trim();
      const role = readUtf8(spec.get(2)).trim();
      if (role || typeName) return { role, typeName };
    }
    return { role: '', typeName: '' };
  } catch {
    return { role: '', typeName: '' };
  }
}

function readSubagentSummaries(descendantIds, conversationsDir, precomputedStat = undefined) {
  if (!DatabaseSync || !Array.isArray(descendantIds) || !descendantIds.length || !conversationsDir) return [];
  const sumDbPath = path.join(path.dirname(conversationsDir), 'conversation_summaries.db');
  const info = precomputedStat !== undefined ? precomputedStat : getDbStatByPath(sumDbPath);
  if (!info) return [];
  const ids = descendantIds.slice(0, 64).filter((id) => UUID_RE.test(String(id || '')));
  if (!ids.length) return [];
  try {
    return withReadOnlyDb(sumDbPath, 30, (db) => {
      const cols = new Set(db.prepare('PRAGMA table_info(conversation_summaries)').all().map((c) => c.name));
      const selectCols = [
        'conversation_id',
        cols.has('title') ? 'title' : "'' AS title",
        cols.has('agent_name') ? 'agent_name' : "'' AS agent_name",
        cols.has('status') ? 'status' : "'' AS status",
        cols.has('not_fully_idle') ? 'not_fully_idle' : '0 AS not_fully_idle',
        cols.has('killed') ? 'killed' : '0 AS killed',
        cols.has('last_modified_time') ? 'last_modified_time' : "'' AS last_modified_time",
        cols.has('raw_summary') ? 'raw_summary' : 'NULL AS raw_summary'
      ].join(', ');
      const placeholders = ids.map(() => '?').join(',');
      const rows = db
        .prepare(`SELECT ${selectCols} FROM conversation_summaries WHERE conversation_id IN (${placeholders})`)
        .all(...ids);
      return rows.map((row) => {
        const meta = parseRawSummarySubagentMeta(row.raw_summary);
        const lastModifiedTime = String(row.last_modified_time || '');
        return {
          id: String(row.conversation_id || ''),
          title: String(row.title || '').trim(),
          role: meta.role,
          agentName: String(row.agent_name || '').trim() || meta.typeName,
          status: String(row.status || '').trim(),
          running: Boolean(
            row &&
              !Number(row.killed) &&
              (Number(row.not_fully_idle) === 1 || /RUNNING|IN_PROGRESS|ACTIVE/i.test(String(row.status || '')))
          ),
          killed: Boolean(Number(row.killed)),
          lastModifiedTime,
          lastModifiedMs: parseSummaryTimestampMs(lastModifiedTime)
        };
      });
    });
  } catch {
    return [];
  }
}

export function parseConversationMetrics(cascadeId, conversationsDir) {
  if (!DatabaseSync || !cascadeId || !UUID_RE.test(cascadeId) || !conversationsDir) return null;
  const dbPath = path.join(conversationsDir, `${cascadeId}.db`);
  const statInfo = getDbStatByPath(dbPath);
  if (!statInfo) return { cascadeId, hasData: false };

  const activeConfig = getActiveConfig();
  const limitKey = activeConfig.contextLimitOverride || activeConfig.contextLimit;
  const sumDbPath = path.join(path.dirname(conversationsDir), 'conversation_summaries.db');
  const sumDbStat = getDbStatByPath(sumDbPath);
  const sumSig = sumDbStat ? sumDbStat.sig : '0';
  const dirState = getOrCreateDirState(conversationsDir);

  // Non-blocking background lineage indexer (never calls readdirSync on the hot path)
  scheduleLineageDirScan(conversationsDir).catch(() => {});

  // Fast-path payload cache check BEFORE rebuilding lineage or touching directory state
  const cached = metricsPayloadCache.get(dbPath);
  if (
    cached &&
    cached.mainSig === statInfo.sig &&
    cached.sumSig === sumSig &&
    cached.dirRev === dirState.revision &&
    cached.limitKey === limitKey
  ) {
    let childrenMatch = true;
    for (let i = 0; i < cached.descendantIds.length; i += 1) {
      const cid = cached.descendantIds[i];
      const cs = getDbStatByPath(path.join(conversationsDir, `${cid}.db`));
      const sig = cs ? cs.sig : '0';
      if (sig !== cached.childSigs[i]) {
        childrenMatch = false;
        break;
      }
    }
    if (childrenMatch) return cached.payload;
  }

  const descendantIds = getDescendantIds(cascadeId, conversationsDir, sumDbStat);
  const childSigParts = [];
  const childSigs = [];
  for (const cid of descendantIds) {
    const cs = getDbStatByPath(path.join(conversationsDir, `${cid}.db`));
    const sig = cs ? cs.sig : '0';
    childSigs.push(sig);
    childSigParts.push(`${cid}=${sig}`);
  }
  const effectiveSumSig = descendantIds.length > 0 ? sumSig : '0';
  const compositeSig = `${statInfo.sig}|c:${childSigParts.join(',')}|s:${effectiveSumSig}|lim:${limitKey}`;

  if (cached && cached.sig === compositeSig) {
    cached.sumSig = sumSig;
    cached.dirRev = dirState.revision;
    cached.descendantIds = descendantIds;
    cached.childSigs = childSigs;
    return cached.payload;
  }

  const savePayloadCache = (payload) => {
    setBounded(
      metricsPayloadCache,
      dbPath,
      {
        sig: compositeSig,
        mainSig: statInfo.sig,
        sumSig,
        dirRev: dirState.revision,
        limitKey,
        descendantIds,
        childSigs,
        payload
      },
      64
    );
  };

  try {
    const dbRes = withReadOnlyDb(dbPath, 150, (db) => {
      const rows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();
      if (!rows.length) {
        let latestStepPlan = null;
        try {
          latestStepPlan = extractLatestStepPlanFromOpenDb(db);
        } catch {
          latestStepPlan = null;
        }
        return { empty: true, latestStepPlan };
      }
      const userStat = db
        .prepare('SELECT COUNT(*) AS cnt, COALESCE(MAX(idx), -1) AS lastIdx FROM steps WHERE step_type = 14')
        .get();
      const lastUserIdx = userStat?.lastIdx ?? -1;
      const userStepsCount = userStat?.cnt ?? 0;
      const turnStat = db.prepare('SELECT COUNT(*) AS cnt FROM steps WHERE step_type = 15 AND idx > ?').get(lastUserIdx);
      const rawTurnSteps = turnStat?.cnt ?? 0;
      let compactionCount = 0;
      try {
        const cpStat = db
          .prepare('SELECT COUNT(*) AS cnt FROM steps WHERE step_type = 23 AND status > 0 AND status <= 3')
          .get();
        compactionCount = cpStat?.cnt ?? 0;
      } catch {
        try {
          const cpFallback = db.prepare('SELECT COUNT(*) AS cnt FROM steps WHERE step_type = 23').get();
          compactionCount = cpFallback?.cnt ?? 0;
        } catch {}
      }
      let latestStepPlan = null;
      try {
        latestStepPlan = extractLatestStepPlanFromOpenDb(db, { lastUserIdx });
      } catch {
        latestStepPlan = null;
      }
      return { empty: false, rows, userStepsCount, rawTurnSteps, compactionCount, latestStepPlan };
    });

    if (dbRes.empty) {
      const emptyPayload = {
        cascadeId,
        hasData: false,
        sig: compositeSig,
        ...(dbRes.latestStepPlan ? { latestStepPlan: dbRes.latestStepPlan } : {}),
      };
      savePayloadCache(emptyPayload);
      return emptyPayload;
    }

    const valid = [];
    let totalIn = 0;
    let totalCache = 0;
    let totalOut = 0;
    let totalThink = 0;
    let totalResp = 0;
    for (const r of dbRes.rows) {
      const p = parseGenMetadataRow(r);
      totalIn += p.inTok;
      totalCache += p.cacheRead;
      totalOut += p.outTok;
      totalThink += p.thinkTok;
      totalResp += p.respTok;
      if (p.ctx > 0 || p.outTok > 0) valid.push(p);
    }

    if (!valid.length) {
      const emptyPayload = {
        cascadeId,
        hasData: false,
        sig: compositeSig,
        ...(dbRes.latestStepPlan ? { latestStepPlan: dbRes.latestStepPlan } : {}),
      };
      savePayloadCache(emptyPayload);
      return emptyPayload;
    }

    let childCount = 0;
    let childCalls = 0;
    let childIn = 0;
    let childCache = 0;
    let childOut = 0;
    for (const cid of descendantIds) {
      const cm = readChildMetrics(cid, conversationsDir);
      if (!cm?.hasData) continue;
      childCount += 1;
      childCalls += cm.calls;
      childIn += cm.totalIn;
      childCache += cm.totalCache;
      childOut += cm.totalOut;
    }

    const turnSlice = dbRes.rawTurnSteps > 0 ? valid.slice(-dbRes.rawTurnSteps) : [];
    const turnSteps = turnSlice.length;
    let turnOut = 0;
    let turnThink = 0;
    let turnResp = 0;
    let turnDur = 0;
    for (const s of turnSlice) {
      turnOut += s.outTok;
      turnThink += s.thinkTok;
      turnResp += s.respTok;
      turnDur += s.totDur;
    }

    const last = valid[valid.length - 1];
    const contextLimitTokens =
      activeConfig.contextLimitOverride > 0
        ? activeConfig.contextLimitOverride
        : last.maxCtx > 0
          ? last.maxCtx
          : activeConfig.contextLimit || 256000;
    const limitStr = formatContextCeiling(contextLimitTokens);

    const rawStreamTps = last.stream >= 0.5 ? last.outTok / last.stream : 0;
    const e2eTps = last.totDur > 0 ? last.outTok / last.totDur : 0;
    const streamRatio = last.totDur > 0 ? last.stream / last.totDur : 0;
    const useStream =
      rawStreamTps > 0 &&
      rawStreamTps <= 600 &&
      (streamRatio >= 0.15 || (last.stream >= 2.0 && rawStreamTps <= 250));
    const displayTps = useStream ? rawStreamTps : e2eTps;
    const ctxPct = Math.round((last.ctx / contextLimitTokens) * 100);
    const ctxClass = ctxPct >= 90 ? 'ag-ctx-crit' : ctxPct >= 75 ? 'ag-ctx-warn' : 'ag-ctx-ok';
    const lastCacheRate = last.ctx > 0 ? ((last.cacheRead / last.ctx) * 100).toFixed(1) : '0.0';
    const sessionCacheRate = totalIn + totalCache > 0 ? ((totalCache / (totalIn + totalCache)) * 100).toFixed(1) : '0.0';
    const remainCtx = Math.max(0, contextLimitTokens - last.ctx);

    const subInlineHtml =
      childCount > 0 ? `<span class="ag-sep">·</span><span class="ag-sub-badge">+${childCount} sub</span>` : '';
    const inlineHtml = [
      `<span>${Math.round(displayTps)} tok/s</span>`,
      `<span class="ag-sep">·</span>`,
      `<span>${useStream ? 'TTFT' : 'Hold'} ${last.ttft.toFixed(1)}s</span>`,
      `<span class="ag-sep">·</span>`,
      `<span>Ctx ${fmtTok(last.ctx)}/${limitStr} <span class="${ctxClass}">(${ctxPct}%)</span></span>`,
      `<span class="ag-sep">·</span>`,
      `<span>Out ${fmtTok(last.outTok)}</span>`,
      subInlineHtml
    ].join('');

    const turnRowHtml =
      turnSteps > 1
        ? `<div class="ag-tt-row"><span class="ag-tt-lbl">本轮合计 (${turnSteps}步)</span><span class="ag-tt-val">输出 ${fmtNum(turnOut)} (思考 ${fmtNum(turnThink)} + 响应 ${fmtNum(turnResp)}) | 耗时 ${turnDur.toFixed(1)}s</span></div>`
        : '';
    const subRowHtml =
      childCount > 0
        ? `<div class="ag-tt-row"><span class="ag-tt-lbl">子 Agent (${childCount})</span><span class="ag-tt-val">${childCalls} 次 · 新增 ${fmtTok(childIn)} + 缓存 ${fmtTok(childCache)} · 输出 ${fmtTok(childOut)}</span></div>`
        : '';
    const combinedOut = totalOut + childOut;
    const outputRowHtml =
      childCount > 0
        ? `<div class="ag-tt-row"><span class="ag-tt-lbl">累计输出量</span><span class="ag-tt-val">总计 ${fmtTok(combinedOut)} (主 ${fmtTok(totalOut)} + 子 ${fmtTok(childOut)})</span></div>`
        : `<div class="ag-tt-row"><span class="ag-tt-lbl">累计输出量</span><span class="ag-tt-val">总计 ${fmtTok(totalOut)} (思考链 ${fmtTok(totalThink)} + 正文/工具 ${fmtTok(totalResp)})</span></div>`;

    const tooltipHtml = [
      `<div class="ag-tt-hdr">本轮最新调用 (Gen #${last.idx + 1})</div>`,
      `<div class="ag-tt-row"><span class="ag-tt-lbl">生成速度</span><span class="ag-tt-val">${useStream ? `流式 ${rawStreamTps.toFixed(1)} tok/s | ` : ''}端到端（含等待） ${e2eTps.toFixed(1)} tok/s</span></div>`,
      `<div class="ag-tt-row"><span class="ag-tt-lbl">响应耗时</span><span class="ag-tt-val">${useStream ? `TTFT ${last.ttft.toFixed(2)}s | 流式 ${last.stream.toFixed(2)}s | 总计 ${last.totDur.toFixed(2)}s` : `等待 ${last.ttft.toFixed(2)}s | 刷出 ${last.stream.toFixed(2)}s | 总计 ${last.totDur.toFixed(2)}s`}</span></div>`,
      `<div class="ag-tt-row"><span class="ag-tt-lbl">当前上下文</span><span class="ag-tt-val">${fmtNum(last.ctx)} (新增 ${fmtNum(last.inTok)} + 缓存 ${fmtNum(last.cacheRead)}, ${lastCacheRate}%)</span></div>`,
      `<div class="ag-tt-row"><span class="ag-tt-lbl">本步输出量</span><span class="ag-tt-val">${fmtNum(last.outTok)} (思考链 ${fmtNum(last.thinkTok)} + 正文/工具 ${fmtNum(last.respTok)})</span></div>`,
      turnRowHtml,
      `<div class="ag-tt-hdr ag-tt-sec">当前会话累计 (${dbRes.userStepsCount} 轮提问 / ${valid.length} 次有效调用)</div>`,
      `<div class="ag-tt-row"><span class="ag-tt-lbl">压缩水位线</span><span class="ag-tt-val">${fmtTok(last.ctx)} / ${limitStr} (${ctxPct}%) · 距压缩余 ${fmtTok(remainCtx)}</span></div>`,
      `<div class="ag-tt-row"><span class="ag-tt-lbl">累计输入量</span><span class="ag-tt-val">新增 ${fmtTok(totalIn)} + 缓存读取 ${fmtTok(totalCache)} (命中率 ${sessionCacheRate}%)</span></div>`,
      subRowHtml,
      outputRowHtml
    ].join('');

    const subSummaryMap = new Map(readSubagentSummaries(descendantIds, conversationsDir, sumDbStat).map((s) => [s.id, s]));
    const children = descendantIds
      .map((cid) => {
        const cm = readChildMetrics(cid, conversationsDir);
        const sm = subSummaryMap.get(cid);
        return {
          id: cid,
          title: sm?.title || '',
          role: sm?.role || '',
          agentName: sm?.agentName || '',
          status: sm?.status || '',
          running: Boolean(sm?.running),
          killed: Boolean(sm?.killed),
          calls: cm?.calls || 0,
          outTok: cm?.totalOut || 0,
          lastModifiedMs: sm?.lastModifiedMs || 0
        };
      })
      .sort((a, b) => {
        const rank = (x) => (x.running ? 2 : !x.killed ? 1 : 0);
        const dr = rank(b) - rank(a);
        if (dr !== 0) return dr;
        return (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0);
      })
      .slice(0, 32);
    const stats = {
      ctx: last.ctx,
      cached: last.cacheRead,
      uncached: last.inTok,
      limit: contextLimitTokens,
      limitStr,
      remain: remainCtx,
      pct: ctxPct,
      lastCacheRate: Number(lastCacheRate),
      sessionCacheRate: Number(sessionCacheRate),
      turns: dbRes.userStepsCount,
      calls: valid.length,
      compactions: dbRes.compactionCount || 0,
      totalThink,
      totalResp,
      totalOut,
      childCount,
      childCalls,
      children
    };

    const metrics = {
      displayTps,
      rawStreamTps,
      e2eTps,
      useStream,
      ttft: last.ttft,
      streamDur: last.stream,
      totDur: last.totDur,
      outTok: last.outTok,
      ctx: last.ctx,
      ctxLimit: contextLimitTokens,
      ctxLimitStr: limitStr,
      ctxRatioStr: `${fmtTok(last.ctx)} / ${limitStr}`,
      ctxPct,
      ctxClass,
      remainCtx,
      lastCacheRate: Number(lastCacheRate),
      sessionCacheRate: Number(sessionCacheRate),
      genIdx: last.idx + 1,
      compactionCount: dbRes.compactionCount || 0,
      turnSteps,
      turnOut,
      turnThink,
      turnResp,
      turnDur,
      totalIn,
      totalCache,
      totalThink,
      totalResp,
      totalOut,
      childCount,
      childCalls,
      childIn,
      childCache,
      childOut
    };

    const payload = {
      cascadeId,
      hasData: true,
      sig: compositeSig,
      inlineHtml,
      tooltipHtml,
      stats,
      metrics,
      ...(dbRes.latestStepPlan ? { latestStepPlan: dbRes.latestStepPlan } : {}),
    };
    savePayloadCache(payload);
    return payload;
  } catch {
    return { cascadeId, transientError: true, cachedPayload: cached?.payload || null };
  }
}
