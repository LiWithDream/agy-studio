/**
 * Lineage v4 Post-Compaction Re-Anchor, Opt-In Repo Escort & High-Water Capture Nudge
 * (`studio/plugin/maga-anchors/hooks/lib/reanchor.mjs`).
 * Pure Node built-ins + `./anchor-paths.mjs` only (I5 standalone plugin invariant).
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CASE_INSENSITIVE_FS,
  getSafeCid,
  isInsideDirPath,
  isZhUiConfigured,
  readJsonSafe,
  redactSensitiveText,
  resolveAnchorPaths,
  resolveExistingPrefixRealpath,
  writeAtomicJson,
} from './anchor-paths.mjs';

let cachedDatabaseSync;
let databaseSyncLoaded = false;
function getDatabaseSync() {
  if (databaseSyncLoaded) return cachedDatabaseSync;
  databaseSyncLoaded = true;
  try {
    const req = createRequire(import.meta.url);
    ({ DatabaseSync: cachedDatabaseSync } = req('node:sqlite'));
  } catch {
    cachedDatabaseSync = null;
  }
  return cachedDatabaseSync;
}

const LINEAGE_V4_DIR = 'lineage-v4';
const REANCHOR_SUBDIR = 'reanchor';
const ESCORT_SUBDIR = 'escort';
const RECEIPTS_SUBDIR = 'receipts';
const NOMINATIONS_SUBDIR = 'nominations';
const MAX_REANCHOR_ITEMS = 4;
const MAX_REANCHOR_CHARS = 1500;
const MAX_ESCORT_ITEMS = 4;
const MAX_ESCORT_CHARS = 1200;
const MAX_RECEIPT_EVENTS = 64;
const MAX_TX_TAIL_BYTES = 512 * 1024;
const MAX_CP_TEXT_TAIL_BYTES = 256 * 1024;
const HIGH_WATER_CTX_PCT = 65;

const KIND_PRIORITY = Object.freeze({ user_veto: 0, verified_dead_end: 1, quant_anchor: 2 });
const PROHIBITIVE_RE = /\b(?:never|don['’]?t|do\s+not|forbid(?:den)?|must\s+not|cannot|can['’]?t|prohibit(?:ed)?)\b|严禁|禁止|不要|别再|切勿|不准|不得/i;
const NUMBER_RE = /(?:^|[^0-9.])((?:<=|>=|<|>)?\s*\d+(?:\.\d+)?(?:e[+-]?\d+)?(?:%|ms|s|kb|mb|gb)?)/gi;
const GENERIC_DIFF_TOKENS = new Set([
  'index', 'main', 'test', 'tests', 'spec', 'utils', 'util', 'helper', 'helpers', 'common', 'shared',
  'types', 'type', 'config', 'service', 'module', 'modules', 'core', 'studio', 'daemon', 'hooks', 'hook',
  'files', 'file', 'script', 'scripts', 'readme', 'package', 'json', 'dist', 'build', 'docs', 'data',
  'state', 'client', 'server', 'base', 'view', 'panel', 'card', 'list', 'item', 'items', 'model', 'store',
  'cache', 'error', 'check', 'guard', 'sync', 'start', 'setup', 'init',
]);

const HIGH_WATER_NUDGE_TEXT =
  '[AGY Studio · Context >=65%] If this session established a non-AGENTS user veto, empirically falsified dead-end, or locked metric anchor worth surviving compaction, call anchor_record once (skip if none).';

function hasSqliteSidecars(dbPath) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try {
      if (fs.statSync(`${dbPath}${suffix}`, { throwIfNoEntry: false })) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function withReadOnlySqlite(dbPath, fn, timeoutMs = 40) {
  const DatabaseSyncImpl = getDatabaseSync();
  if (!DatabaseSyncImpl || !dbPath || !fs.existsSync(dbPath)) return null;
  const timeout = Math.max(0, Math.trunc(Number(timeoutMs) || 40));
  const options = { readOnly: true, timeout };
  let db = null;
  try {
    if (!hasSqliteSidecars(dbPath)) {
      const location = pathToFileURL(dbPath);
      location.searchParams.set('immutable', '1');
      try {
        db = new DatabaseSyncImpl(location, options);
      } catch {}
    }
    if (!db) {
      db = new DatabaseSyncImpl(dbPath, options);
      db.exec(`PRAGMA busy_timeout = ${timeout}`);
    }
    return fn(db);
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

function parseProtoFields(buf) {
  const out = new Map();
  if (!buf) return out;
  const bytes = buf instanceof Uint8Array ? buf : Buffer.from(buf);
  let pos = 0;
  const len = bytes.length;
  const readVarint = () => {
    let result = 0;
    let shift = 0;
    while (pos < len) {
      const b = bytes[pos++];
      result += (b & 0x7f) * Math.pow(2, shift);
      if ((b & 0x80) === 0) return result;
      shift += 7;
      if (shift > 53) {
        while (pos < len && (bytes[pos++] & 0x80) !== 0) {}
        return result;
      }
    }
    return result;
  };
  while (pos < len) {
    const tag = readVarint();
    if (!tag) break;
    const fieldNo = Math.floor(tag / 8);
    const wireType = tag & 7;
    if (wireType === 0) {
      out.set(fieldNo, readVarint());
    } else if (wireType === 1) {
      if (pos + 8 > len) break;
      pos += 8;
    } else if (wireType === 2) {
      const subLen = readVarint();
      if (subLen < 0 || pos + subLen > len) break;
      out.set(fieldNo, bytes.subarray(pos, pos + subLen));
      pos += subLen;
    } else if (wireType === 5) {
      if (pos + 4 > len) break;
      pos += 4;
    } else {
      break;
    }
  }
  return out;
}

function cleanInline(raw, maxLen = 220) {
  const clean = redactSensitiveText(String(raw ?? ''))
    .replace(/[\x00-\x1F\x7F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return maxLen > 0 ? clean.slice(0, maxLen) : clean;
}

function normalizeComparablePath(rawPath) {
  const trimmed = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!trimmed) return '';
  let resolved = resolveExistingPrefixRealpath(trimmed).replace(/\\/g, '/').replace(/\/+$/, '');
  if (!resolved && trimmed.startsWith('/')) resolved = '/';
  return CASE_INSENSITIVE_FS ? resolved.toLowerCase() : resolved;
}

function worktreesMatch(packetWorktree, payloadCwd) {
  const rawWt = typeof packetWorktree === 'string' ? packetWorktree.trim() : '';
  const rawCwd = typeof payloadCwd === 'string' ? payloadCwd.trim() : '';
  if (!rawWt || !rawCwd) return true;
  const normWt = normalizeComparablePath(rawWt);
  const normCwd = normalizeComparablePath(rawCwd);
  if (!normWt || !normCwd) return true;
  if (normCwd === normWt) return true;
  if (normWt === '/') return true;
  if (normCwd.startsWith(`${normWt}/`)) return true;
  return isInsideDirPath(rawCwd, rawWt);
}

function resolveTranscriptFullPath(cid, paths, transcriptPath = '') {
  if (typeof transcriptPath === 'string' && transcriptPath.trim()) {
    const trimmed = transcriptPath.trim();
    const sibling = path.join(path.dirname(trimmed), 'transcript_full.jsonl');
    if (fs.existsSync(sibling)) return sibling;
    if (fs.existsSync(trimmed)) return trimmed;
  }
  if (cid && paths?.brainDir) {
    const full = path.join(paths.brainDir, cid, '.system_generated', 'logs', 'transcript_full.jsonl');
    if (fs.existsSync(full)) return full;
  }
  return '';
}

function readCompletedCheckpointsFromTranscript(transcriptFullPath) {
  if (!transcriptFullPath || !fs.existsSync(transcriptFullPath)) {
    return { completedCheckpointIdx: 0, completedCount: 0, source: 'none' };
  }
  let fd = null;
  try {
    const st = fs.statSync(transcriptFullPath);
    if (!st.isFile() || st.size <= 0) return { completedCheckpointIdx: 0, completedCount: 0, source: 'none' };
    const startOffset = st.size > MAX_TX_TAIL_BYTES ? st.size - MAX_TX_TAIL_BYTES : 0;
    const readLen = st.size - startOffset;
    const buf = Buffer.alloc(readLen);
    fd = fs.openSync(transcriptFullPath, 'r');
    const bytesRead = fs.readSync(fd, buf, 0, readLen, startOffset);
    if (bytesRead <= 0) return { completedCheckpointIdx: 0, completedCount: 0, source: 'none' };

    const slice = buf.subarray(0, bytesRead);
    const lastNl = slice.lastIndexOf(0x0a);
    const endIdx = lastNl === -1 ? bytesRead : lastNl + 1;
    let startIdx = 0;
    if (startOffset > 0) {
      const firstNl = slice.indexOf(0x0a);
      if (firstNl === -1 || firstNl >= endIdx) {
        return { completedCheckpointIdx: 0, completedCount: 0, source: 'none' };
      }
      startIdx = firstNl + 1;
    }

    const lines = slice.subarray(startIdx, endIdx).toString('utf8').split(/\r?\n/).filter(Boolean);
    const seenStepIdxs = new Set();
    let maxIdx = 0;
    for (const line of lines) {
      if (!line.includes('"CHECKPOINT"')) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object' && parsed.type === 'CHECKPOINT') {
          const idx = Math.trunc(Number(parsed.step_index ?? parsed.stepIdx ?? 0));
          if (Number.isFinite(idx) && idx > 0) {
            seenStepIdxs.add(idx);
            if (idx > maxIdx) maxIdx = idx;
          }
        }
      } catch {}
    }
    if (maxIdx > 0) {
      return { completedCheckpointIdx: maxIdx, completedCount: seenStepIdxs.size, source: 'transcript' };
    }
    return { completedCheckpointIdx: 0, completedCount: 0, source: 'none' };
  } catch {
    return { completedCheckpointIdx: 0, completedCount: 0, source: 'none' };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

export function readCompletedCheckpointState(cid, opts = {}) {
  if (typeof opts.completedCheckpointOverride === 'number' && Number.isFinite(opts.completedCheckpointOverride)) {
    const idx = Math.max(0, Math.trunc(opts.completedCheckpointOverride));
    const count = idx > 0 ? Math.max(1, Math.trunc(Number(opts.completedCountOverride) || 1)) : 0;
    return { completedCheckpointIdx: idx, completedCount: count, source: 'override' };
  }
  if (opts.completedCheckpointOverride && typeof opts.completedCheckpointOverride === 'object') {
    const ov = opts.completedCheckpointOverride;
    const idx = Math.max(0, Math.trunc(Number(ov.completedCheckpointIdx ?? ov.maxIdx ?? 0) || 0));
    const count = Math.max(0, Math.trunc(Number(ov.completedCount ?? ov.cnt ?? (idx > 0 ? 1 : 0)) || 0));
    return { completedCheckpointIdx: idx, completedCount: count, source: String(ov.source || 'override') };
  }

  const safeCid = getSafeCid(cid);
  if (!safeCid) return { completedCheckpointIdx: 0, completedCount: 0, source: 'none' };
  const paths = resolveAnchorPaths(opts);
  const dbPath = path.join(paths.conversationsDir, `${safeCid}.db`);

  if (fs.existsSync(dbPath) && getDatabaseSync()) {
    const sqlRes = withReadOnlySqlite(
      dbPath,
      (db) => {
        const row = db
          .prepare('SELECT MAX(idx) AS maxIdx, COUNT(*) AS cnt FROM steps WHERE step_type = 23 AND status = 3')
          .get();
        const completedCount = Math.max(0, Math.trunc(Number(row?.cnt || 0)));
        const completedCheckpointIdx =
          completedCount > 0 && Number.isFinite(Number(row?.maxIdx))
            ? Math.max(0, Math.trunc(Number(row.maxIdx)))
            : 0;
        return { completedCheckpointIdx, completedCount, source: 'sqlite' };
      },
      40
    );
    if (sqlRes) return sqlRes;
  }

  if (opts.disableTranscriptFallback !== true) {
    const tfPath = resolveTranscriptFullPath(safeCid, paths, opts.transcriptPath || '');
    if (tfPath) return readCompletedCheckpointsFromTranscript(tfPath);
  }

  return { completedCheckpointIdx: 0, completedCount: 0, source: 'none' };
}

function appendReceiptEvent(paths, cid, event, nowMs = Date.now()) {
  const safeCid = getSafeCid(cid);
  if (!safeCid || !paths?.stateDir) return;
  const receiptFile = path.join(paths.stateDir, LINEAGE_V4_DIR, RECEIPTS_SUBDIR, `${safeCid}.json`);
  try {
    const existing = readJsonSafe(receiptFile, null);
    const stats = {
      injected: Math.max(0, Number(existing?.stats?.injected || 0)),
      abstained: Math.max(0, Number(existing?.stats?.abstained || 0)),
      skippedMissed: Math.max(0, Number(existing?.stats?.skippedMissed || 0)),
      escortInjected: Math.max(0, Number(existing?.stats?.escortInjected || 0)),
      nudgeInjected: Math.max(0, Number(existing?.stats?.nudgeInjected || 0)),
    };
    if (event.type === 'reanchor_injected') stats.injected += 1;
    else if (event.type === 'reanchor_abstained') stats.abstained += 1;
    else if (event.type === 'reanchor_missed') stats.skippedMissed += 1;
    else if (event.type === 'escort_injected') stats.escortInjected += 1;
    else if (event.type === 'capture_nudge') stats.nudgeInjected += 1;

    const prevEvents = Array.isArray(existing?.events) ? existing.events : [];
    const nextEvents = [...prevEvents, { ts: nowMs, ...event }].slice(-MAX_RECEIPT_EVENTS);
    writeAtomicJson(receiptFile, {
      schema: 4,
      cid: safeCid,
      updatedAt: nowMs,
      stats,
      events: nextEvents,
    });
  } catch {}
}

function normalizeAnchorItem(raw, defaultKind = 'user_veto') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const kindRaw = String(raw.kind || defaultKind).trim();
  const kind =
    kindRaw === 'user_veto' || kindRaw === 'verified_dead_end' || kindRaw === 'quant_anchor'
      ? kindRaw
      : defaultKind;
  const statement = cleanInline(raw.statement ?? raw.text ?? '', 220);
  if (!statement) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim().slice(0, 120) : '';
  const stepRaw = Number(raw.sourceStepIdx ?? raw.stepIdx ?? raw.step_index ?? 0);
  const sourceStepIdx = Number.isFinite(stepRaw) && stepRaw > 0 ? Math.floor(stepRaw) : 0;
  const scope = raw.scope === 'repo' ? 'repo' : raw.scope === 'chat' ? 'chat' : 'session';
  return {
    ...(id ? { id } : {}),
    kind,
    statement,
    evidenceRef: cleanInline(raw.evidenceRef ?? raw.evidence_ref ?? '', 120),
    tried: cleanInline(raw.tried ?? '', 140),
    whyFailed: cleanInline(raw.whyFailed ?? raw.why_failed ?? '', 160),
    reopenIf: cleanInline(raw.reopenIf ?? raw.reopen_if ?? '', 120),
    metricOrKey: cleanInline(raw.metricOrKey ?? raw.metric_or_key ?? '', 80),
    value: cleanInline(raw.value ?? '', 80),
    sourceStepIdx,
    scope,
  };
}

function snapshotReceiptItems(included) {
  return included.map((it) => ({
    id: it.id || '',
    kind: it.kind,
    statement: it.statement,
    tried: it.tried,
    whyFailed: it.whyFailed,
    reopenIf: it.reopenIf,
    metricOrKey: it.metricOrKey,
    value: it.value,
    evidenceRef: it.evidenceRef,
    sourceStepIdx: it.sourceStepIdx || 0,
    scope: it.scope || 'session',
  }));
}

function tokenizeForDiff(rawText) {
  const tokens = new Set();
  const s = String(rawText || '')
    .toLowerCase()
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, ' ')
    .replace(/\[chat\]/gi, ' ');
  if (!s.trim()) return tokens;
  const asciiMatches = s.match(/[a-z0-9]{2,}/g);
  if (asciiMatches) {
    for (const tok of asciiMatches) tokens.add(tok);
  }
  const cjkRuns = s.match(/[\u4e00-\u9fff]+/g);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      if (run.length === 1) {
        tokens.add(run);
      } else {
        for (let i = 0; i < run.length - 1; i += 1) tokens.add(run.slice(i, i + 2));
      }
    }
  }
  return tokens;
}

function collectNumberSet(text) {
  const out = new Set();
  const s = String(text || '');
  NUMBER_RE.lastIndex = 0;
  for (let m = NUMBER_RE.exec(s); m !== null; m = NUMBER_RE.exec(s)) {
    if (m[1]) out.add(m[1].replace(/\s+/g, '').toLowerCase());
  }
  return out;
}

function analyzeDiffClause(rawText) {
  const text = String(rawText || '')
    .replace(/^\s*(?:[#>*+-]+|\d+\.)\s*/, '')
    .replace(/[*`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return null;
  return {
    text,
    lower: text.toLowerCase(),
    tokens: tokenizeForDiff(text),
    prohibitive: PROHIBITIVE_RE.test(text),
    numbers: collectNumberSet(text),
  };
}

function splitDiffClauses(cpStr) {
  const clauses = [];
  const seen = new Set();
  const push = (str) => {
    const c = analyzeDiffClause(str);
    if (c && c.tokens.size >= 2 && !seen.has(c.lower)) {
      seen.add(c.lower);
      clauses.push(c);
    }
  };
  const lines = String(cpStr || '').split(/\r?\n/);
  const nonEmpty = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('```') || /^<!--/.test(trimmed)) continue;
    nonEmpty.push(trimmed);
    push(trimmed);
    const subParts = trimmed.split(/[；;。]+/);
    if (subParts.length > 1) subParts.forEach(push);
  }
  for (let i = 0; i < nonEmpty.length - 1; i += 1) {
    push(`${nonEmpty[i]} ${nonEmpty[i + 1]}`);
  }
  return clauses;
}

function tokenOverlapMetrics(a, b) {
  if (a.size === 0 || b.size === 0) return { jaccard: 0, containment: 0 };
  let inter = 0;
  for (const tok of a) if (b.has(tok)) inter += 1;
  const union = a.size + b.size - inter;
  return { jaccard: union > 0 ? inter / union : 0, containment: inter / a.size };
}

function isItemCoveredByCheckpointText(item, cpClauses, cpLowerFull) {
  if (cpClauses.length === 0) return true;
  const combined =
    item.kind === 'quant_anchor'
      ? `${item.metricOrKey || ''} ${item.value || ''} ${item.statement || ''}`
      : item.kind === 'verified_dead_end'
        ? `${item.statement || ''} ${item.tried || ''}`
        : item.statement || '';
  const itemInfo = analyzeDiffClause(combined);
  if (!itemInfo || itemInfo.tokens.size === 0) return true;
  const targets = new Set(item.metricOrKey ? [String(item.metricOrKey).toLowerCase()] : []);
  for (const m of `${item.statement || ''} ${item.tried || ''}`.matchAll(/\b[A-Za-z][A-Za-z0-9_.-]{1,32}\b/g)) {
    const tok = m[0].toLowerCase();
    if ((/\d|[_.-]/.test(tok) || tok.length >= 6) && !GENERIC_DIFF_TOKENS.has(tok)) targets.add(tok);
  }
  const targetArr = [...targets];
  for (const clause of cpClauses) {
    if (itemInfo.prohibitive !== clause.prohibitive) continue;
    let allNumsCovered = true;
    for (const num of itemInfo.numbers) {
      if (!clause.numbers.has(num)) {
        allNumsCovered = false;
        break;
      }
    }
    if (!allNumsCovered) continue;
    if (
      item.kind === 'quant_anchor' &&
      item.metricOrKey &&
      item.value &&
      clause.lower.includes(item.metricOrKey.toLowerCase()) &&
      clause.lower.includes(item.value.toLowerCase())
    ) {
      return true;
    }
    const { jaccard, containment } = tokenOverlapMetrics(itemInfo.tokens, clause.tokens);
    if (itemInfo.tokens.size >= 2 && (containment >= 0.65 || jaccard >= 0.55)) return true;
    if (targetArr.length > 0 && targetArr.every((t) => clause.lower.includes(t)) && containment >= 0.3) return true;
  }
  return Boolean(
    item.kind === 'quant_anchor' &&
      !itemInfo.prohibitive &&
      item.metricOrKey &&
      item.value &&
      cpLowerFull.includes(item.metricOrKey.toLowerCase()) &&
      cpLowerFull.includes(item.value.toLowerCase())
  );
}

export function diffItemsAgainstCheckpointText(items, checkpointText = '') {
  const cpStr = String(checkpointText || '').trim();
  if (!cpStr) return [];
  const cpClauses = splitDiffClauses(cpStr);
  if (cpClauses.length === 0) return [];
  const cpLowerFull = cpStr.toLowerCase();
  const normalized = (Array.isArray(items) ? items : [])
    .filter((it) => it && typeof it === 'object' && !it.dismissed && !it.resolved)
    .map((it) => normalizeAnchorItem(it))
    .filter(Boolean);
  const omitted = normalized.filter((it) => !isItemCoveredByCheckpointText(it, cpClauses, cpLowerFull));
  omitted.sort(
    (a, b) =>
      (KIND_PRIORITY[a.kind] ?? 9) - (KIND_PRIORITY[b.kind] ?? 9) ||
      (Number(b.sourceStepIdx) || 0) - (Number(a.sourceStepIdx) || 0)
  );
  return omitted;
}

function findV4SessionFiles(paths, safeCid) {
  if (!paths?.stateDir || !safeCid) return [];
  const v4Dir = path.join(paths.stateDir, LINEAGE_V4_DIR);
  try {
    if (!fs.existsSync(v4Dir)) return [];
    const prefix = `${safeCid}--`;
    const matched = fs
      .readdirSync(v4Dir, { withFileTypes: true })
      .filter((ent) => ent.isFile() && ent.name.startsWith(prefix) && ent.name.endsWith('.json'))
      .map((ent) => path.join(v4Dir, ent.name));
    matched.sort((a, b) => {
      const ma = fs.statSync(a, { throwIfNoEntry: false })?.mtimeMs || 0;
      const mb = fs.statSync(b, { throwIfNoEntry: false })?.mtimeMs || 0;
      return mb - ma;
    });
    return matched;
  } catch {
    return [];
  }
}

function loadActiveV4ItemsFromSessionFiles(sessionFiles, safeCid, payloadCwd) {
  let worktreeMismatch = false;
  let matchedAnyDoc = false;
  for (const filePath of sessionFiles) {
    const doc = readJsonSafe(filePath, null);
    if (!doc || typeof doc !== 'object' || Array.isArray(doc) || doc.schema !== 4) continue;
    if (getSafeCid(doc.cid) !== safeCid) continue;
    const docWt = typeof doc.worktreePath === 'string' ? doc.worktreePath.trim() : '';
    if (docWt && payloadCwd && !worktreesMatch(docWt, payloadCwd)) {
      worktreeMismatch = true;
      continue;
    }
    matchedAnyDoc = true;
    const blocked = new Set([
      ...(Array.isArray(doc.dismissedIds) ? doc.dismissedIds : []),
      ...(Array.isArray(doc.resolvedIds) ? doc.resolvedIds : []),
    ]);
    const rawItems = Array.isArray(doc.v4Items) ? doc.v4Items : [];
    const items = rawItems
      .filter((it) => it && typeof it === 'object' && !it.dismissed && !it.resolved && (!it.id || !blocked.has(it.id)))
      .map((it) => normalizeAnchorItem(it))
      .filter(Boolean);
    if (items.length > 0) {
      return { items, worktreeMismatch: false, matchedAnyDoc: true };
    }
  }
  return { items: [], worktreeMismatch, matchedAnyDoc };
}

function readLatestCheckpointTextFromTranscript(transcriptFullPath, targetIdx, minExclusiveIdx = 0) {
  if (!transcriptFullPath || !fs.existsSync(transcriptFullPath)) return '';
  let fd = null;
  try {
    const st = fs.statSync(transcriptFullPath);
    if (!st.isFile() || st.size <= 0) return '';
    const startOffset = st.size > MAX_CP_TEXT_TAIL_BYTES ? st.size - MAX_CP_TEXT_TAIL_BYTES : 0;
    const readLen = st.size - startOffset;
    const buf = Buffer.alloc(readLen);
    fd = fs.openSync(transcriptFullPath, 'r');
    const bytesRead = fs.readSync(fd, buf, 0, readLen, startOffset);
    if (bytesRead <= 0) return '';
    const slice = buf.subarray(0, bytesRead);
    const lastNl = slice.lastIndexOf(0x0a);
    const endIdx = lastNl === -1 ? bytesRead : lastNl + 1;
    let startIdx = 0;
    if (startOffset > 0) {
      const firstNl = slice.indexOf(0x0a);
      if (firstNl === -1 || firstNl >= endIdx) return '';
      startIdx = firstNl + 1;
    }
    const lines = slice.subarray(startIdx, endIdx).toString('utf8').split(/\r?\n/).filter(Boolean);
    let bestIdx = -1;
    let bestText = '';
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (!line.includes('"CHECKPOINT"')) continue;
      try {
        const parsed = JSON.parse(line);
        if (!parsed || typeof parsed !== 'object' || parsed.type !== 'CHECKPOINT') continue;
        const content = typeof parsed.content === 'string' ? parsed.content.trim() : '';
        if (!content) continue;
        const idx = Math.trunc(Number(parsed.step_index ?? parsed.stepIdx ?? 0));
        if (targetIdx > 0 && idx === targetIdx) return content;
        if (Number.isFinite(idx) && idx > minExclusiveIdx && (targetIdx <= 0 || idx <= targetIdx)) {
          if (idx > bestIdx) {
            bestIdx = idx;
            bestText = content;
          }
        }
      } catch {}
    }
    return bestText;
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function readCompletedCheckpointTextFromSqlite(safeCid, paths, targetIdx) {
  if (!safeCid || !paths?.conversationsDir || !(targetIdx > 0)) return '';
  const dbPath = path.join(paths.conversationsDir, `${safeCid}.db`);
  if (!fs.existsSync(dbPath) || !getDatabaseSync()) return '';
  return (
    withReadOnlySqlite(
      dbPath,
      (db) => {
        let row = null;
        try {
          row = db
            .prepare('SELECT step_payload FROM steps WHERE step_type = 23 AND status = 3 AND idx = ? LIMIT 1')
            .get(targetIdx);
        } catch {
          return '';
        }
        const rawP = row?.step_payload;
        if (rawP instanceof Uint8Array || Buffer.isBuffer(rawP)) {
          return Buffer.from(rawP)
            .toString('utf8')
            .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]+/g, ' ')
            .trim();
        }
        return typeof rawP === 'string' ? rawP.trim() : '';
      },
      40
    ) || ''
  );
}

function readLocalCompletedCheckpointText(safeCid, payload, paths, opts, targetIdx, prevProcessedIdx) {
  if (typeof opts.checkpointText === 'string' && opts.checkpointText.trim()) {
    return opts.checkpointText.trim();
  }
  const tfPath = resolveTranscriptFullPath(safeCid, paths, payload?.transcriptPath || opts.transcriptPath || '');
  const fromTx = tfPath ? readLatestCheckpointTextFromTranscript(tfPath, targetIdx, prevProcessedIdx) : '';
  if (fromTx) return fromTx;
  return readCompletedCheckpointTextFromSqlite(safeCid, paths, targetIdx);
}

function formatBullet(item) {
  const refSuffix = item.evidenceRef ? ` [ref: ${item.evidenceRef}]` : '';
  if (item.kind === 'verified_dead_end') {
    const detail =
      item.tried && item.whyFailed
        ? ` (tried: ${item.tried} -> ${item.whyFailed})`
        : item.whyFailed
          ? ` (failed: ${item.whyFailed})`
          : item.tried
            ? ` (tried: ${item.tried})`
            : '';
    const reopen = item.reopenIf ? ` [reopen if: ${item.reopenIf}]` : '';
    return `- [Dead-End] ${item.statement}${detail}${reopen}${refSuffix}`;
  }
  if (item.kind === 'quant_anchor') {
    const kv = item.metricOrKey && item.value ? `${item.metricOrKey}=${item.value} — ` : '';
    return `- [Quant Anchor] ${kv}${item.statement}${refSuffix}`;
  }
  return `- [User Veto] ${item.statement}${refSuffix}`;
}

function assembleBoundedMessage(header, items, maxItems, maxChars) {
  const safeHeader = redactSensitiveText(header);
  const lines = [safeHeader];
  const included = [];
  let charCount = safeHeader.length;

  for (const item of items.slice(0, maxItems)) {
    const bullet = redactSensitiveText(formatBullet(item));
    const candidateLen = charCount + 1 + bullet.length;
    if (candidateLen <= maxChars) {
      lines.push(bullet);
      included.push(item);
      charCount = candidateLen;
    } else {
      const remaining = maxChars - charCount - 1;
      if (included.length === 0 && remaining >= 24) {
        lines.push(`${bullet.slice(0, remaining - 3)}...`);
        included.push(item);
        charCount = maxChars;
      }
      break;
    }
  }

  let text = redactSensitiveText(lines.join('\n'));
  if (text.length > maxChars) {
    text = `${text.slice(0, maxChars - 3)}...`;
  }
  return { text, included };
}

function formatKindSummary(items, zh) {
  const counts = { user_veto: 0, verified_dead_end: 0, quant_anchor: 0 };
  for (const it of items) {
    if (Object.prototype.hasOwnProperty.call(counts, it.kind)) counts[it.kind] += 1;
  }
  const parts = [];
  if (zh) {
    if (counts.user_veto > 0) parts.push(`用户否定×${counts.user_veto}`);
    if (counts.verified_dead_end > 0) parts.push(`实测死路×${counts.verified_dead_end}`);
    if (counts.quant_anchor > 0) parts.push(`定量锚点×${counts.quant_anchor}`);
    return { summary: parts.join('、') || `${items.length}项`, counts };
  }
  if (counts.user_veto > 0) parts.push(`${counts.user_veto} veto`);
  if (counts.verified_dead_end > 0) parts.push(`${counts.verified_dead_end} dead-end`);
  if (counts.quant_anchor > 0) parts.push(`${counts.quant_anchor} quant`);
  return { summary: parts.join(', ') || `${items.length} item(s)`, counts };
}

export function evaluatePostCompactionReanchor(cid, payload, paths, state, opts = {}) {
  const safeCid = getSafeCid(cid);
  if (!safeCid || !paths?.stateDir || !state || typeof state !== 'object') {
    return { step: null, dirty: false, completedCheckpointIdx: 0 };
  }

  const nowMs = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const cp = readCompletedCheckpointState(safeCid, {
    ...opts,
    conversationsDir: paths.conversationsDir,
    brainDir: paths.brainDir,
    transcriptPath: payload?.transcriptPath || opts.transcriptPath || '',
  });
  const completedCheckpointIdx = Number(cp.completedCheckpointIdx || 0);
  const completedCount = Number(cp.completedCount || 0);

  if (completedCheckpointIdx <= 0) {
    if (state.v4BoundaryBaselined !== true) {
      state.v4BoundaryBaselined = true;
      return { step: null, dirty: true, completedCheckpointIdx: 0 };
    }
    return { step: null, dirty: false, completedCheckpointIdx: 0 };
  }

  const packetFile = path.join(paths.stateDir, LINEAGE_V4_DIR, REANCHOR_SUBDIR, `${safeCid}.json`);
  const packet = readJsonSafe(packetFile, null);
  const packetValidForCid = Boolean(
    packet &&
      typeof packet === 'object' &&
      !Array.isArray(packet) &&
      packet.schema === 4 &&
      getSafeCid(packet.cid) === safeCid
  );
  const packetMatchesBoundary = Boolean(
    packetValidForCid && Number(packet.completedCheckpointIdx) === completedCheckpointIdx
  );
  const v4SessionFiles = findV4SessionFiles(paths, safeCid);
  const hasV4Presence = packetValidForCid || v4SessionFiles.length > 0;

  // Baseline already-running sessions on first install ONLY when neither observed pre-compaction
  // nor any v4 session file (`reanchor/<cid>.json` or `lineage-v4/<cid>--*.json`) exists.
  if (state.v4BoundaryBaselined !== true && !hasV4Presence) {
    state.lastProcessedCheckpointIdx = completedCheckpointIdx;
    state.v4BoundaryBaselined = true;
    return { step: null, dirty: true, completedCheckpointIdx, reason: 'baselined' };
  }

  const prevProcessedIdx = Number(state.lastProcessedCheckpointIdx || 0);
  if (completedCheckpointIdx <= prevProcessedIdx) {
    return { step: null, dirty: false, completedCheckpointIdx };
  }

  // One-shot boundary discipline: close this checkpoint immediately so missed/stale packets never retry mid-stream.
  state.lastProcessedCheckpointIdx = completedCheckpointIdx;
  state.v4BoundaryBaselined = true;

  const payloadCwd = typeof payload?.cwd === 'string' ? payload.cwd.trim() : '';
  let items = [];
  let usedLiveFallback = false;

  if (packetMatchesBoundary && Array.isArray(packet.items)) {
    const packetWt = typeof packet.verifiedWorktree === 'string' ? packet.verifiedWorktree.trim() : '';
    if (packetWt && payloadCwd && !worktreesMatch(packetWt, payloadCwd)) {
      appendReceiptEvent(
        paths,
        safeCid,
        { type: 'reanchor_abstained', reason: 'worktree_mismatch', completedCheckpointIdx },
        nowMs
      );
      return { step: null, dirty: true, completedCheckpointIdx, reason: 'worktree_mismatch' };
    }
    items = packet.items.map((it) => normalizeAnchorItem(it)).filter(Boolean);
  } else {
    const packetIsOlder = packetValidForCid && Number(packet.completedCheckpointIdx || 0) < completedCheckpointIdx;
    const packetIsFutureOrInvalid = Boolean(
      packet && typeof packet === 'object' && !Array.isArray(packet) && !packetIsOlder
    );

    if (packetIsFutureOrInvalid && v4SessionFiles.length === 0) {
      appendReceiptEvent(
        paths,
        safeCid,
        {
          type: 'reanchor_abstained',
          reason: 'packet_boundary_mismatch',
          completedCheckpointIdx,
          packetCheckpointIdx: Number(packet.completedCheckpointIdx || 0),
          packetSchema: packet.schema ?? null,
        },
        nowMs
      );
      return { step: null, dirty: true, completedCheckpointIdx, reason: 'packet_boundary_mismatch' };
    }

    if (!packetIsOlder && v4SessionFiles.length === 0) {
      appendReceiptEvent(
        paths,
        safeCid,
        { type: 'reanchor_missed', reason: 'packet_missing', completedCheckpointIdx, completedCount },
        nowMs
      );
      return { step: null, dirty: true, completedCheckpointIdx, reason: 'packet_missing' };
    }

    let candidateItems = [];
    if (packetIsOlder) {
      const packetWt = typeof packet.verifiedWorktree === 'string' ? packet.verifiedWorktree.trim() : '';
      if (packetWt && payloadCwd && !worktreesMatch(packetWt, payloadCwd)) {
        appendReceiptEvent(
          paths,
          safeCid,
          { type: 'reanchor_abstained', reason: 'worktree_mismatch', completedCheckpointIdx },
          nowMs
        );
        return { step: null, dirty: true, completedCheckpointIdx, reason: 'worktree_mismatch' };
      }
      if (Array.isArray(packet.activeItems)) {
        candidateItems = packet.activeItems.map((it) => normalizeAnchorItem(it)).filter(Boolean);
      } else if (Array.isArray(packet.items) && packet.items.length > 0) {
        candidateItems = packet.items.map((it) => normalizeAnchorItem(it)).filter(Boolean);
      }
    }

    if (candidateItems.length === 0 && (!packetIsOlder || !Array.isArray(packet.activeItems))) {
      const loadedFromDocs = loadActiveV4ItemsFromSessionFiles(v4SessionFiles, safeCid, payloadCwd);
      if (loadedFromDocs.worktreeMismatch && !loadedFromDocs.matchedAnyDoc) {
        appendReceiptEvent(
          paths,
          safeCid,
          { type: 'reanchor_abstained', reason: 'worktree_mismatch', completedCheckpointIdx },
          nowMs
        );
        return { step: null, dirty: true, completedCheckpointIdx, reason: 'worktree_mismatch' };
      }
      candidateItems = loadedFromDocs.items;
    }

    if (candidateItems.length === 0) {
      appendReceiptEvent(
        paths,
        safeCid,
        { type: 'reanchor_abstained', reason: 'empty_items', completedCheckpointIdx },
        nowMs
      );
      return { step: null, dirty: true, completedCheckpointIdx, reason: 'empty_items' };
    }

    const cpText = readLocalCompletedCheckpointText(
      safeCid,
      payload,
      paths,
      opts,
      completedCheckpointIdx,
      prevProcessedIdx
    );
    if (!cpText) {
      appendReceiptEvent(
        paths,
        safeCid,
        { type: 'reanchor_abstained', reason: 'checkpoint_text_unavailable', completedCheckpointIdx },
        nowMs
      );
      return { step: null, dirty: true, completedCheckpointIdx, reason: 'checkpoint_text_unavailable' };
    }

    usedLiveFallback = true;
    items = diffItemsAgainstCheckpointText(candidateItems, cpText);
  }

  if (items.length === 0) {
    const abstainReason = usedLiveFallback ? 'checkpoint_covered' : 'empty_items';
    appendReceiptEvent(
      paths,
      safeCid,
      { type: 'reanchor_abstained', reason: abstainReason, completedCheckpointIdx },
      nowMs
    );
    return { step: null, dirty: true, completedCheckpointIdx, reason: abstainReason };
  }

  const header = `[AGY Studio · Post-Compaction Re-Anchor (Checkpoint #${completedCheckpointIdx})]`;
  const { text, included } = assembleBoundedMessage(header, items, MAX_REANCHOR_ITEMS, MAX_REANCHOR_CHARS);
  if (included.length === 0) {
    appendReceiptEvent(
      paths,
      safeCid,
      { type: 'reanchor_abstained', reason: 'empty_rendered', completedCheckpointIdx },
      nowMs
    );
    return { step: null, dirty: true, completedCheckpointIdx, reason: 'empty_rendered' };
  }

  const zh = isZhUiConfigured(paths, opts);
  const packetCompactionNum = packetMatchesBoundary ? Number(packet.compactionNum || packet.compactionCount || 0) : 0;
  const compactionNum = Math.max(1, Math.trunc(packetCompactionNum || completedCount || 1));
  const { summary: kindSummary, counts: kindCounts } = formatKindSummary(included, zh);
  const pill = zh
    ? `⚡ **谱系护航**：压缩 #${compactionNum} 已补注 **${included.length}** 条原生摘要遗漏项（${kindSummary}）`
    : `⚡ **Lineage Escort**: Re-anchored **${included.length}** omitted item(s) after compaction #${compactionNum} (${kindSummary})`;

  appendReceiptEvent(
    paths,
    safeCid,
    {
      type: 'reanchor_injected',
      completedCheckpointIdx,
      compactionNum,
      itemCount: included.length,
      charCount: text.length,
      kinds: kindCounts,
      items: snapshotReceiptItems(included),
    },
    nowMs
  );

  return {
    step: {
      systemMessage: {
        systemMessage: text,
        metadata: { user_markdown: pill },
      },
    },
    dirty: true,
    completedCheckpointIdx,
    injectedCount: included.length,
  };
}

export function evaluateOptInRepoEscort(cid, paths, state, opts = {}) {
  const safeCid = getSafeCid(cid);
  if (!safeCid || !paths?.stateDir || !state || typeof state !== 'object') {
    return { step: null, dirty: false };
  }

  const escortFile = path.join(paths.stateDir, LINEAGE_V4_DIR, ESCORT_SUBDIR, `${safeCid}.json`);
  const escort = readJsonSafe(escortFile, null);
  if (!escort || typeof escort !== 'object' || Array.isArray(escort)) {
    return { step: null, dirty: false };
  }
  if (escort.schema !== 4 || getSafeCid(escort.cid) !== safeCid) {
    return { step: null, dirty: false };
  }

  const escortRevision = Number(escort.escortRevision || 0);
  if (!Number.isFinite(escortRevision) || escortRevision <= Number(state.consumedEscortRevision || 0)) {
    return { step: null, dirty: false };
  }

  const rawItems = Array.isArray(escort.items) ? escort.items : [];
  const items = rawItems.map((it) => normalizeAnchorItem(it, 'verified_dead_end')).filter(Boolean);
  if (items.length === 0) {
    return { step: null, dirty: false };
  }

  const header = '[AGY Studio · Opt-In Repo Dead-End Brief]';
  const { text, included } = assembleBoundedMessage(header, items, MAX_ESCORT_ITEMS, MAX_ESCORT_CHARS);
  if (included.length === 0) {
    return { step: null, dirty: false };
  }

  state.consumedEscortRevision = escortRevision;
  const zh = isZhUiConfigured(paths, opts);
  const pill = zh
    ? `⚡ **同仓避坑护航**：已载入 **${included.length}** 条近 72h 实测死路`
    : `⚡ **Repo Pitfall Escort**: Loaded **${included.length}** verified 72h repo dead-end(s)`;

  const nowMs = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  appendReceiptEvent(
    paths,
    safeCid,
    {
      type: 'escort_injected',
      escortRevision,
      itemCount: included.length,
      charCount: text.length,
      items: snapshotReceiptItems(included),
    },
    nowMs
  );

  return {
    step: {
      systemMessage: {
        systemMessage: text,
        metadata: { user_markdown: pill },
      },
    },
    dirty: true,
    escortRevision,
    injectedCount: included.length,
  };
}

function readContextLimitConfig(userConfigFile) {
  const cfg = readJsonSafe(userConfigFile, null);
  const override = Number(cfg?.contextLimitOverride) > 0 ? Number(cfg.contextLimitOverride) : 0;
  const fallback = Number(cfg?.contextLimit) > 0 ? Number(cfg.contextLimit) : 256000;
  return { override, fallback };
}

function parseGenMetadataContextRow(data) {
  try {
    const top = parseProtoFields(data);
    const chatRaw = top.get(1);
    const chat = chatRaw instanceof Uint8Array ? parseProtoFields(chatRaw) : new Map();
    const usageRaw = chat.get(4);
    const usage = usageRaw instanceof Uint8Array ? parseProtoFields(usageRaw) : new Map();
    const chatStartRaw = chat.get(9);
    const chatStart = chatStartRaw instanceof Uint8Array ? parseProtoFields(chatStartRaw) : new Map();
    const ctxWinRaw = chatStart.get(10);
    const ctxWin = ctxWinRaw instanceof Uint8Array ? parseProtoFields(ctxWinRaw) : new Map();
    const inTok = Number(usage.get(2) || 0);
    const cacheRead = Number(usage.get(5) || 0);
    const maxCtx = Number(ctxWin.get(4) || 0);
    return { ctx: inTok + cacheRead, maxCtx };
  } catch {
    return { ctx: 0, maxCtx: 0 };
  }
}

function sanitizeHighWaterTokens(val) {
  if (val === null || val === undefined || val === '') return 0;
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  const rounded = Math.round(n);
  if (rounded <= 0) return 0;
  return Math.max(120000, Math.min(800000, rounded));
}

function readAutoCompactHighWaterTokens(paths, opts = {}) {
  const prefsFile =
    opts.studioPrefsFile ||
    paths?.prefsFile ||
    (paths?.stateDir ? path.join(paths.stateDir, 'studio-prefs.json') : '');
  if (!prefsFile) return 0;
  const raw = readJsonSafe(prefsFile, null);
  if (!raw || typeof raw !== 'object') return 0;
  if (raw.autoCompactMode === 'off' || raw.autoCompactTriggers?.highWater !== true) return 0;
  return sanitizeHighWaterTokens(raw.autoCompactHighWaterTokens);
}

export function readLatestContextUsage(safeCid, paths) {
  if (!safeCid || !paths?.conversationsDir) return { ctxPct: null, ctxTokens: null };
  const dbPath = path.join(paths.conversationsDir, `${safeCid}.db`);
  if (!fs.existsSync(dbPath) || !getDatabaseSync()) return { ctxPct: null, ctxTokens: null };

  const res = withReadOnlySqlite(
    dbPath,
    (db) => {
      try {
        const cpRow = db
          .prepare(
            `SELECT
               MAX(CASE WHEN step_type = 23 AND status = 3 THEN idx END) AS lastCpIdx,
               MAX(CASE WHEN step_type = 15 THEN idx END) AS lastPlannerIdx
             FROM steps`
          )
          .get();
        if (
          cpRow?.lastCpIdx !== null &&
          cpRow?.lastCpIdx !== undefined &&
          cpRow?.lastPlannerIdx !== null &&
          cpRow?.lastPlannerIdx !== undefined &&
          Number(cpRow.lastCpIdx) > Number(cpRow.lastPlannerIdx)
        ) {
          return { ctxPct: null, ctxTokens: null };
        }
      } catch {}

      const hasGen = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='gen_metadata'").get();
      if (!hasGen) return { ctxPct: null, ctxTokens: null };
      const rows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx DESC LIMIT 5').all();
      for (const row of rows) {
        const parsed = parseGenMetadataContextRow(row?.data);
        if (parsed.ctx > 0) {
          const { override, fallback } = readContextLimitConfig(paths.userConfigFile);
          const limit = override > 0 ? override : parsed.maxCtx > 0 ? parsed.maxCtx : fallback;
          return {
            ctxPct: limit > 0 ? Math.round((parsed.ctx / limit) * 100) : null,
            ctxTokens: parsed.ctx,
          };
        }
      }
      return { ctxPct: null, ctxTokens: null };
    },
    30
  );
  return res || { ctxPct: null, ctxTokens: null };
}

function readLatestContextPct(safeCid, paths) {
  return readLatestContextUsage(safeCid, paths).ctxPct;
}

function listHasNominationAfterEpoch(list, epochKey) {
  if (!Array.isArray(list) || list.length === 0) return false;
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const isAnchorNom =
      Boolean(item.nominationId) ||
      item.source === 'anchor_record' ||
      item.kind === 'user_veto' ||
      item.kind === 'verified_dead_end' ||
      item.kind === 'quant_anchor';
    if (!isAnchorNom) continue;
    const stepIdx = Number(item.stepIdx ?? item.sourceStepIdx ?? item.step_index ?? item.checkpointIdx ?? NaN);
    if (Number.isFinite(stepIdx) && stepIdx > 0) {
      if (stepIdx > epochKey) return true;
    } else if (epochKey === 0) {
      return true;
    }
  }
  return false;
}

export function hasRecordedNominationInEpoch(safeCid, paths, state, epochKey) {
  if (Number(state?.lastAnchorRecordEpoch ?? -1) >= epochKey) {
    return true;
  }
  if (!paths?.stateDir) return false;
  const v4Dir = path.join(paths.stateDir, LINEAGE_V4_DIR);

  const nomFile = path.join(v4Dir, NOMINATIONS_SUBDIR, `${safeCid}.json`);
  const nomDoc = readJsonSafe(nomFile, null);
  if (nomDoc) {
    if (Array.isArray(nomDoc) && listHasNominationAfterEpoch(nomDoc, epochKey)) return true;
    if (typeof nomDoc === 'object') {
      const latestStep = Number(nomDoc.latestStepIdx ?? nomDoc.lastNominationStepIdx ?? nomDoc.lastAnchorRecordStepIdx ?? 0);
      if (Number.isFinite(latestStep) && latestStep > epochKey) return true;
      for (const key of ['nominations', 'items', 'entries', 'anchorRecords']) {
        if (listHasNominationAfterEpoch(nomDoc[key], epochKey)) return true;
      }
    }
  }

  try {
    if (fs.existsSync(v4Dir)) {
      const prefix = `${safeCid}--`;
      for (const ent of fs.readdirSync(v4Dir, { withFileTypes: true })) {
        if (!ent.isFile() || !ent.name.startsWith(prefix) || !ent.name.endsWith('.json')) continue;
        const doc = readJsonSafe(path.join(v4Dir, ent.name), null);
        if (!doc || typeof doc !== 'object') continue;
        const latestStep = Number(doc.lastNominationStepIdx ?? doc.lastAnchorRecordStepIdx ?? 0);
        if (Number.isFinite(latestStep) && latestStep > epochKey) return true;
        for (const key of ['v4Items', 'nominations', 'anchorRecords', 'sessionFacts', 'verifiedFacts']) {
          if (listHasNominationAfterEpoch(doc[key], epochKey)) return true;
        }
      }
    }
  } catch {}

  return false;
}

const ANCHOR_RECORD_DIRECT_TOOL_RE =
  /^(?:(?:default_api:)?(?:mcp_maga-anchors(?:_maga-anchors)?_anchor_record|maga-anchors[:/.]anchor_record)|anchor_record)$/;

export function isAnchorRecordToolCall(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return false;
  const name = String(toolCall.name || '').trim().toLowerCase();
  if (!name) return false;
  if (ANCHOR_RECORD_DIRECT_TOOL_RE.test(name)) return true;
  if (name === 'call_mcp_tool') {
    let args = toolCall.args ?? toolCall.arguments;
    if (typeof args === 'string') {
      try {
        args = JSON.parse(args);
      } catch {
        return false;
      }
    }
    if (!args || typeof args !== 'object') return false;
    const server = String(args.ServerName ?? args.serverName ?? '').trim().toLowerCase();
    const tool = String(args.ToolName ?? args.toolName ?? '').trim().toLowerCase();
    return (server === 'maga-anchors' || server === 'maga-anchors_maga-anchors') && tool === 'anchor_record';
  }
  return false;
}

export function recordAnchorToolPostUse(cid, payload, paths, state, opts = {}) {
  const safeCid = getSafeCid(cid);
  if (!safeCid || !state || typeof state !== 'object') return false;
  const cp = readCompletedCheckpointState(safeCid, {
    ...opts,
    conversationsDir: paths?.conversationsDir,
    brainDir: paths?.brainDir,
    transcriptPath: payload?.transcriptPath || opts.transcriptPath || '',
  });
  const epochKey = Math.max(0, Math.trunc(Number(cp.completedCheckpointIdx || 0)));
  if (Number(state.lastAnchorRecordEpoch ?? -1) < epochKey) {
    state.lastAnchorRecordEpoch = epochKey;
    return true;
  }
  return false;
}

export function evaluateHighWaterCaptureNudge(cid, payload, paths, state, opts = {}) {
  const safeCid = getSafeCid(cid);
  if (!safeCid || !paths?.stateDir || !state || typeof state !== 'object') {
    return { step: null, dirty: false };
  }

  const completedCheckpointIdx =
    typeof opts.completedCheckpointIdx === 'number' && Number.isFinite(opts.completedCheckpointIdx)
      ? Math.max(0, Math.trunc(opts.completedCheckpointIdx))
      : readCompletedCheckpointState(safeCid, {
          ...opts,
          conversationsDir: paths.conversationsDir,
          brainDir: paths.brainDir,
          transcriptPath: payload?.transcriptPath || opts.transcriptPath || '',
        }).completedCheckpointIdx;
  const epochKey = Math.max(0, Math.trunc(Number(completedCheckpointIdx || 0)));

  if (Number(state.lastNudgedCaptureEpoch ?? -1) >= epochKey) {
    return { step: null, dirty: false };
  }

  const hasPctOverride = typeof opts.ctxPctOverride === 'number' && Number.isFinite(opts.ctxPctOverride);
  const hasTokensOverride = typeof opts.ctxTokensOverride === 'number' && Number.isFinite(opts.ctxTokensOverride);
  const usage = hasPctOverride && hasTokensOverride ? null : readLatestContextUsage(safeCid, paths);
  const ctxPct = hasPctOverride ? opts.ctxPctOverride : usage?.ctxPct ?? null;
  const ctxTokens = hasTokensOverride ? opts.ctxTokensOverride : usage?.ctxTokens ?? null;
  const autoCompactHighWaterTokens = readAutoCompactHighWaterTokens(paths, opts);
  const pctHighWater = typeof ctxPct === 'number' && ctxPct >= HIGH_WATER_CTX_PCT;
  const tokenHighWater =
    autoCompactHighWaterTokens >= 120000 &&
    typeof ctxTokens === 'number' &&
    ctxTokens >= Math.round(autoCompactHighWaterTokens * 0.85);
  const highWater = pctHighWater || tokenHighWater;
  const currentEscapes = Math.max(0, Math.trunc(Number(state.actionLoopEscapes || 0)));
  const lastNudgedEscapes = Math.max(0, Math.trunc(Number(state.lastNudgedLoopEscapes || 0)));
  const loopEscaped = currentEscapes > lastNudgedEscapes;

  if (!highWater && !loopEscaped) {
    return { step: null, dirty: false };
  }

  if (hasRecordedNominationInEpoch(safeCid, paths, state, epochKey)) {
    return { step: null, dirty: false };
  }

  state.lastNudgedCaptureEpoch = epochKey;
  if (loopEscaped) state.lastNudgedLoopEscapes = currentEscapes;

  const nowMs = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  appendReceiptEvent(
    paths,
    safeCid,
    {
      type: 'capture_nudge',
      epochKey,
      trigger: highWater ? 'high_water' : 'action_loop_escape',
      ctxPct: typeof ctxPct === 'number' ? ctxPct : null,
      ...(typeof ctxTokens === 'number' ? { ctxTokens } : {}),
    },
    nowMs
  );

  const nudgeText =
    tokenHighWater && !pctHighWater
      ? `[AGY Studio · Context >=${Math.round(ctxTokens / 1000)}k tok (approaching ${Math.round(autoCompactHighWaterTokens / 1000)}k cap)] If this session established a non-AGENTS user veto, empirically falsified dead-end, or locked metric anchor worth surviving compaction, call anchor_record once (skip if none).`
      : HIGH_WATER_NUDGE_TEXT;

  return {
    step: {
      systemMessage: {
        systemMessage: nudgeText,
      },
    },
    dirty: true,
    epochKey,
  };
}
