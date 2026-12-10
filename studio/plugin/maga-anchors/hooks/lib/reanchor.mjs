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

let DatabaseSync = null;
try {
  const req = createRequire(import.meta.url);
  ({ DatabaseSync } = req('node:sqlite'));
} catch {}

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
const HIGH_WATER_CTX_PCT = 65;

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
  if (!DatabaseSync || !dbPath || !fs.existsSync(dbPath)) return null;
  const timeout = Math.max(0, Math.trunc(Number(timeoutMs) || 40));
  const options = { readOnly: true, timeout };
  let db = null;
  try {
    if (!hasSqliteSidecars(dbPath)) {
      const location = pathToFileURL(dbPath);
      location.searchParams.set('immutable', '1');
      try {
        db = new DatabaseSync(location, options);
      } catch {}
    }
    if (!db) {
      db = new DatabaseSync(dbPath, options);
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

  if (DatabaseSync && fs.existsSync(dbPath)) {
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
  return {
    kind,
    statement,
    evidenceRef: cleanInline(raw.evidenceRef ?? raw.evidence_ref ?? '', 120),
    tried: cleanInline(raw.tried ?? '', 140),
    whyFailed: cleanInline(raw.whyFailed ?? raw.why_failed ?? '', 160),
    reopenIf: cleanInline(raw.reopenIf ?? raw.reopen_if ?? '', 120),
    metricOrKey: cleanInline(raw.metricOrKey ?? raw.metric_or_key ?? '', 80),
    value: cleanInline(raw.value ?? '', 80),
  };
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
    return { step: null, dirty: false, completedCheckpointIdx: 0 };
  }

  const packetFile = path.join(paths.stateDir, LINEAGE_V4_DIR, REANCHOR_SUBDIR, `${safeCid}.json`);
  const packet = readJsonSafe(packetFile, null);
  const packetMatchesBoundary = Boolean(
    packet &&
      typeof packet === 'object' &&
      !Array.isArray(packet) &&
      packet.schema === 4 &&
      getSafeCid(packet.cid) === safeCid &&
      Number(packet.completedCheckpointIdx) === completedCheckpointIdx
  );

  // Baseline already-running sessions on first install so pre-install checkpoints never replay stale history.
  if (state.v4BoundaryBaselined !== true && !packetMatchesBoundary) {
    state.lastProcessedCheckpointIdx = completedCheckpointIdx;
    state.v4BoundaryBaselined = true;
    return { step: null, dirty: true, completedCheckpointIdx, reason: 'baselined' };
  }

  if (completedCheckpointIdx <= Number(state.lastProcessedCheckpointIdx || 0)) {
    return { step: null, dirty: false, completedCheckpointIdx };
  }

  // One-shot boundary discipline: close this checkpoint immediately so missed/stale packets never retry mid-stream.
  state.lastProcessedCheckpointIdx = completedCheckpointIdx;
  state.v4BoundaryBaselined = true;

  if (!packet || typeof packet !== 'object' || Array.isArray(packet)) {
    appendReceiptEvent(
      paths,
      safeCid,
      { type: 'reanchor_missed', reason: 'packet_missing', completedCheckpointIdx, completedCount },
      nowMs
    );
    return { step: null, dirty: true, completedCheckpointIdx, reason: 'packet_missing' };
  }

  if (!packetMatchesBoundary) {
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

  const packetWt = typeof packet.verifiedWorktree === 'string' ? packet.verifiedWorktree.trim() : '';
  const payloadCwd = typeof payload?.cwd === 'string' ? payload.cwd.trim() : '';
  if (packetWt && payloadCwd && !worktreesMatch(packetWt, payloadCwd)) {
    appendReceiptEvent(
      paths,
      safeCid,
      { type: 'reanchor_abstained', reason: 'worktree_mismatch', completedCheckpointIdx },
      nowMs
    );
    return { step: null, dirty: true, completedCheckpointIdx, reason: 'worktree_mismatch' };
  }

  const rawItems = Array.isArray(packet.items) ? packet.items : [];
  const items = rawItems.map((it) => normalizeAnchorItem(it)).filter(Boolean);
  if (items.length === 0) {
    appendReceiptEvent(
      paths,
      safeCid,
      { type: 'reanchor_abstained', reason: 'empty_items', completedCheckpointIdx },
      nowMs
    );
    return { step: null, dirty: true, completedCheckpointIdx, reason: 'empty_items' };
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
  const compactionNum = Math.max(1, Math.trunc(Number(packet.compactionNum || packet.compactionCount || completedCount || 1)));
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

function readLatestContextPct(safeCid, paths) {
  if (!safeCid || !DatabaseSync || !paths?.conversationsDir) return null;
  const dbPath = path.join(paths.conversationsDir, `${safeCid}.db`);
  if (!fs.existsSync(dbPath)) return null;

  return withReadOnlySqlite(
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
          return null;
        }
      } catch {}

      const hasGen = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='gen_metadata'").get();
      if (!hasGen) return null;
      const rows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx DESC LIMIT 5').all();
      for (const row of rows) {
        const parsed = parseGenMetadataContextRow(row?.data);
        if (parsed.ctx > 0) {
          const { override, fallback } = readContextLimitConfig(paths.userConfigFile);
          const limit = override > 0 ? override : parsed.maxCtx > 0 ? parsed.maxCtx : fallback;
          return limit > 0 ? Math.round((parsed.ctx / limit) * 100) : null;
        }
      }
      return null;
    },
    30
  );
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
    const stepIdx = Number(item.stepIdx ?? item.step_index ?? item.checkpointIdx ?? NaN);
    if (Number.isFinite(stepIdx) && stepIdx > 0) {
      if (stepIdx > epochKey) return true;
    } else if (epochKey === 0) {
      return true;
    }
  }
  return false;
}

function hasRecordedNominationInEpoch(safeCid, paths, state, epochKey) {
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
        for (const key of ['nominations', 'anchorRecords', 'sessionFacts', 'verifiedFacts']) {
          if (listHasNominationAfterEpoch(doc[key], epochKey)) return true;
        }
      }
    }
  } catch {}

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

  const ctxPct =
    typeof opts.ctxPctOverride === 'number' && Number.isFinite(opts.ctxPctOverride)
      ? opts.ctxPctOverride
      : readLatestContextPct(safeCid, paths);
  const highWater = typeof ctxPct === 'number' && ctxPct >= HIGH_WATER_CTX_PCT;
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
    },
    nowMs
  );

  return {
    step: {
      systemMessage: {
        systemMessage: HIGH_WATER_NUDGE_TEXT,
      },
    },
    dirty: true,
    epochKey,
  };
}
