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
  findGitRootsNoSpawn,
  getSafeCid,
  isInsideDirPath,
  isZhUiConfigured,
  readJsonSafe,
  redactSensitiveText,
  resolveAnchorPaths,
  resolveExistingPrefixRealpath,
  sha1Short,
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
const MAX_REANCHOR_ITEMS = 6;
const MAX_REANCHOR_CHARS = 2200;
const MAX_ESCORT_ITEMS = 4;
const MAX_ESCORT_CHARS = 1200;
const MAX_RECEIPT_EVENTS = 64;
const MAX_TX_TAIL_BYTES = 512 * 1024;
const MAX_CP_TEXT_TAIL_BYTES = 256 * 1024;
const HIGH_WATER_CTX_PCT = 65;

const VALID_ANCHOR_KINDS = new Set(['user_veto', 'verified_dead_end', 'quant_anchor']);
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

const HIGH_WATER_NUDGE_BODY_EN =
  'If this session established a non-AGENTS user veto/decision, empirically falsified dead-end, or locked metric anchor worth surviving compaction, call anchor_record once with a concise user-language statement plus rich structured detail/evidence fields; if you just started or finished a major stage, call milestone_record with a subject-rich headline (skip if none).';
const HIGH_WATER_NUDGE_BODY_ZH =
  '若本会话确立了 AGENTS.md 之外的关键约定、实测已排除方案或锁定指标，请调用一次 anchor_record（statement 须用简明中文，技术细节放 detail/tried/why_failed）；若刚开启或完成一个主阶段，可用 milestone_record 记录带明确主语的阶段进展（无则跳过）。';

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

function isFilesystemRootPath(normPath) {
  return !normPath || normPath === '/' || /^[a-z]:$/i.test(normPath);
}

function normalizeComparablePath(rawPath) {
  const trimmed = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!trimmed) return '';
  if (/^[A-Za-z]:[\\/]*$/.test(trimmed)) return trimmed.slice(0, 2).toLowerCase();
  let resolved = resolveExistingPrefixRealpath(trimmed).replace(/\\/g, '/').replace(/\/+$/, '');
  if (!resolved && trimmed.startsWith('/')) resolved = '/';
  return CASE_INSENSITIVE_FS ? resolved.toLowerCase() : resolved;
}

function recordHostWorkspaceRootIfUnset(state, rawCwd) {
  if (!state || typeof state !== 'object') return false;
  const existing = typeof state.hostWorkspaceRoot === 'string' ? state.hostWorkspaceRoot.trim() : '';
  if (existing) return false;
  const trimmed = typeof rawCwd === 'string' ? rawCwd.trim() : '';
  if (!trimmed || (!path.isAbsolute(trimmed) && !/^[A-Za-z]:[\\/]/.test(trimmed))) return false;
  const real = resolveExistingPrefixRealpath(trimmed);
  const norm = normalizeComparablePath(real);
  if (isFilesystemRootPath(norm)) return false;
  state.hostWorkspaceRoot = real;
  return true;
}

function resolveAuthenticatedRepoRoot(obj, targetWt, fallbackRepoRoot = '') {
  for (const raw of [obj?.verifiedRepoRoot, obj?.repoRoot, obj?.mainRoot, obj?.git?.repoRoot, fallbackRepoRoot]) {
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
  }
  const cleanWt = typeof targetWt === 'string' ? targetWt.trim() : '';
  if (cleanWt && fs.existsSync(cleanWt)) {
    const wtGit = findGitRootsNoSpawn(cleanWt);
    if (wtGit?.mainRoot && normalizeComparablePath(wtGit.topLevel) === normalizeComparablePath(cleanWt)) {
      return wtGit.mainRoot;
    }
  }
  return '';
}

function buildMatchTelemetry(matchBranch, payloadCwd, targetWt) {
  const out = {};
  if (matchBranch) out.matchBranch = matchBranch;
  const normCwd = normalizeComparablePath(payloadCwd);
  const normWt = normalizeComparablePath(targetWt);
  if (normCwd) out.cwdHash = sha1Short(normCwd);
  if (normWt) out.wtHash = sha1Short(normWt);
  return out;
}

export function worktreesMatch(targetWt, payloadCwd, opts = {}) {
  const rawWt = typeof targetWt === 'string' ? targetWt.trim() : '';
  const rawCwd = typeof payloadCwd === 'string' ? payloadCwd.trim() : '';
  if (!rawWt || !rawCwd) return { matched: true, branch: 'empty' };
  const normWt = normalizeComparablePath(rawWt);
  const normCwd = normalizeComparablePath(rawCwd);
  if (!normWt || !normCwd) return { matched: true, branch: 'empty' };

  // (a) exact_wt: exact path match (even for '/' / 'c:'), OR payloadCwd inside non-root targetWt
  // without crossing into an unrelated nested git repo
  if (normCwd === normWt) return { matched: true, branch: 'exact_wt' };
  const cwdGit = findGitRootsNoSpawn(rawCwd);
  if (!isFilesystemRootPath(normWt) && isInsideDirPath(rawCwd, rawWt)) {
    if (!cwdGit || normalizeComparablePath(cwdGit.topLevel) === normWt) {
      return { matched: true, branch: 'exact_wt' };
    }
  }

  // (b) git_main_root: verifiedRepoRoot matches the genuine .git mainRoot of payloadCwd
  const rawRepoRoot = typeof opts?.verifiedRepoRoot === 'string' ? opts.verifiedRepoRoot.trim() : '';
  const normRepoRoot = rawRepoRoot ? normalizeComparablePath(rawRepoRoot) : '';
  if (normRepoRoot && !isFilesystemRootPath(normRepoRoot) && cwdGit?.mainRoot) {
    if (normalizeComparablePath(cwdGit.mainRoot) === normRepoRoot) {
      return { matched: true, branch: 'git_main_root' };
    }
  }

  // (c) host_workspace: host-recorded state.hostWorkspaceRoot equals payloadCwd
  // AND targetWt (or verifiedRepoRoot) lives inside hostWorkspaceRoot
  const rawHostRoot = typeof opts?.hostWorkspaceRoot === 'string' ? opts.hostWorkspaceRoot.trim() : '';
  const normHostRoot = rawHostRoot ? normalizeComparablePath(rawHostRoot) : '';
  if (normHostRoot && !isFilesystemRootPath(normHostRoot) && normCwd === normHostRoot) {
    const wtInside = !isFilesystemRootPath(normWt) && isInsideDirPath(rawWt, rawHostRoot);
    const repoInside =
      Boolean(rawRepoRoot && !isFilesystemRootPath(normRepoRoot)) && isInsideDirPath(rawRepoRoot, rawHostRoot);
    if (wtInside || repoInside) {
      return { matched: true, branch: 'host_workspace' };
    }
  }

  return { matched: false, branch: 'mismatch' };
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

function readTranscriptTailLines(transcriptFullPath, maxBytes) {
  if (!transcriptFullPath || !fs.existsSync(transcriptFullPath)) return [];
  let fd = null;
  try {
    const st = fs.statSync(transcriptFullPath);
    if (!st.isFile() || st.size <= 0) return [];
    const startOffset = st.size > maxBytes ? st.size - maxBytes : 0;
    const readLen = st.size - startOffset;
    const buf = Buffer.alloc(readLen);
    fd = fs.openSync(transcriptFullPath, 'r');
    const bytesRead = fs.readSync(fd, buf, 0, readLen, startOffset);
    if (bytesRead <= 0) return [];
    const slice = buf.subarray(0, bytesRead);
    const lastNl = slice.lastIndexOf(0x0a);
    const endIdx = lastNl === -1 ? bytesRead : lastNl + 1;
    let startIdx = 0;
    if (startOffset > 0) {
      const firstNl = slice.indexOf(0x0a);
      if (firstNl === -1 || firstNl >= endIdx) return [];
      startIdx = firstNl + 1;
    }
    return slice.subarray(startIdx, endIdx).toString('utf8').split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function readCompletedCheckpointsFromTranscript(transcriptFullPath) {
  const lines = readTranscriptTailLines(transcriptFullPath, MAX_TX_TAIL_BYTES);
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
  return maxIdx > 0
    ? { completedCheckpointIdx: maxIdx, completedCount: seenStepIdxs.size, source: 'transcript' }
    : { completedCheckpointIdx: 0, completedCount: 0, source: 'none' };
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

function normalizeAnchorItem(raw, defaultKind = '') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const explicitKind = typeof raw.kind === 'string' ? raw.kind.trim() : '';
  const kind = explicitKind || (VALID_ANCHOR_KINDS.has(defaultKind) ? defaultKind : '');
  if (!VALID_ANCHOR_KINDS.has(kind)) return null;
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
    detail: cleanInline(raw.detail ?? '', 480),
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
    ...(it.detail ? { detail: it.detail } : {}),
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
  let prevLine = '';
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('```') || /^<!--/.test(trimmed)) {
      prevLine = '';
      continue;
    }
    const subParts = trimmed.split(/[；;。]+/).map((s) => s.trim()).filter(Boolean);
    if (subParts.length > 1) subParts.forEach(push);
    else push(trimmed);
    const startsNewBlock = /^(?:#{1,6}\s|[-*+]\s|\d+\.\s)/.test(trimmed);
    const prevEndedSentence = /[.!?。；;！？]$/.test(prevLine);
    if (prevLine && !startsNewBlock && !prevEndedSentence) {
      push(`${prevLine} ${trimmed}`);
    }
    prevLine = trimmed;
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

function isItemCoveredByCheckpointText(item, cpClauses) {
  if (cpClauses.length === 0) return true;
  const hasQuantPair = item.kind === 'quant_anchor' && Boolean(item.metricOrKey && item.value);
  const keyLower = hasQuantPair ? item.metricOrKey.toLowerCase() : '';
  const valLower = hasQuantPair ? item.value.toLowerCase() : '';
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
  const conjSplitRe = /[,，]+|\s+(?:and|but)\s+|(?:并且|但是|同时)/i;
  for (const clause of cpClauses) {
    let allNumsCovered = true;
    for (const num of itemInfo.numbers) {
      if (!clause.numbers.has(num)) {
        allNumsCovered = false;
        break;
      }
    }
    if (!allNumsCovered) continue;
    if (hasQuantPair) {
      if (clause.lower.includes(keyLower) && clause.lower.includes(valLower)) {
        if (itemInfo.prohibitive === clause.prohibitive) return true;
        const parts = clause.text.split(conjSplitRe);
        if (parts.length > 1 && parts.some((p) => {
          const low = p.toLowerCase();
          return low.includes(keyLower) && low.includes(valLower) && PROHIBITIVE_RE.test(p) === itemInfo.prohibitive;
        })) return true;
      }
      continue;
    }
    if (itemInfo.prohibitive !== clause.prohibitive) continue;
    const { jaccard, containment } = tokenOverlapMetrics(itemInfo.tokens, clause.tokens);
    if (itemInfo.tokens.size >= 2 && (containment >= 0.65 || jaccard >= 0.55)) return true;
    if (targetArr.length > 0 && targetArr.every((t) => clause.lower.includes(t)) && containment >= 0.3) return true;
  }
  return false;
}

export function diffItemsAgainstCheckpointText(items, checkpointText = '') {
  const cpStr = String(checkpointText || '').trim();
  if (!cpStr) return [];
  const cpClauses = splitDiffClauses(cpStr);
  if (cpClauses.length === 0) return [];
  const normalized = (Array.isArray(items) ? items : [])
    .filter((it) => it && typeof it === 'object' && !it.dismissed && !it.resolved)
    .map((it) => normalizeAnchorItem(it))
    .filter(Boolean);
  const omitted = normalized.filter((it) => !isItemCoveredByCheckpointText(it, cpClauses));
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

function readConvBoundWorktree(paths, safeCid) {
  if (!paths?.stateDir || !safeCid) return { worktreePath: '', repoRoot: '' };
  const convWt = readJsonSafe(path.join(paths.stateDir, 'conv-worktrees', `${safeCid}.json`), null);
  if (!convWt || typeof convWt !== 'object' || Array.isArray(convWt)) {
    return { worktreePath: '', repoRoot: '' };
  }
  const worktreePath =
    (typeof convWt.worktreePath === 'string' && convWt.worktreePath.trim()) ||
    (typeof convWt.repoRoot === 'string' && convWt.repoRoot.trim()) ||
    (typeof convWt.mainRoot === 'string' && convWt.mainRoot.trim()) ||
    '';
  const repoRoot =
    (typeof convWt.repoRoot === 'string' && convWt.repoRoot.trim()) ||
    (typeof convWt.mainRoot === 'string' && convWt.mainRoot.trim()) ||
    '';
  return { worktreePath, repoRoot };
}

function normalizeExplicitActiveMilestone(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.source !== 'milestone_record' || raw.status !== 'active' || raw.dismissed) return null;
  const title = cleanInline(raw.title, 120);
  if (!title) return null;
  return { title, detail: cleanInline(raw.detail, 480), evidenceRef: cleanInline(raw.evidenceRef || raw.evidence_ref, 120), source: 'milestone_record', status: 'active' };
}

function extractExplicitActiveMilestoneFromDoc(doc) {
  if (!doc || typeof doc !== 'object') return null;
  const direct = normalizeExplicitActiveMilestone(doc.activeMilestone);
  if (direct) return direct;
  const blocked = new Set([...(Array.isArray(doc.dismissedIds) ? doc.dismissedIds : []), ...(Array.isArray(doc.dismissedMilestoneIds) ? doc.dismissedMilestoneIds : [])]);
  const list = Array.isArray(doc.milestones) ? doc.milestones : [];
  let best = null;
  let bestStep = -1;
  let bestTs = -1;
  for (let i = 0; i < list.length; i += 1) {
    const m = list[i];
    if (m?.id && blocked.has(m.id)) continue;
    const norm = normalizeExplicitActiveMilestone(m);
    if (!norm) continue;
    const step = Number.isFinite(Number(m.stepIdx)) ? Number(m.stepIdx) : i;
    const rawTs = Number.isFinite(Number(m.updatedAtMs))
      ? Number(m.updatedAtMs)
      : (typeof m.updatedAt === 'string' ? Date.parse(m.updatedAt) : Number(m.updatedAt));
    const ts = Number.isFinite(rawTs) ? rawTs : 0;
    if (!best || step > bestStep || (step === bestStep && ts >= bestTs)) {
      best = norm; bestStep = step; bestTs = ts;
    }
  }
  return best;
}

function formatStageLine(ms, zh, maxLen) {
  if (!ms || maxLen < 12) return '';
  const core = redactSensitiveText(`- ${zh ? '[当前阶段]' : '[Active Stage]'} ${ms.title}`);
  if (core.length > maxLen) return maxLen >= 16 ? `${core.slice(0, maxLen - 3)}...` : '';
  const det = ms.detail && ms.detail !== ms.title ? redactSensitiveText(ms.detail) : '';
  if (!det) return core;
  const avail = maxLen - core.length - 3;
  if (avail < 12) return core;
  return `${core} | ${det.length > avail ? `${det.slice(0, avail - 3)}...` : det}`;
}

function extractActiveDocItems(doc) {
  const blocked = new Set([...(Array.isArray(doc.dismissedIds) ? doc.dismissedIds : []), ...(Array.isArray(doc.resolvedIds) ? doc.resolvedIds : [])]);
  const rawItems = Array.isArray(doc.v4Items) ? doc.v4Items : [];
  return rawItems.filter((it) => it && typeof it === 'object' && !it.dismissed && !it.resolved && (!it.id || !blocked.has(it.id))).map((it) => normalizeAnchorItem(it)).filter(Boolean);
}

function loadExactBoundCharterDoc(paths, safeCid, payloadCwd, hostWorkspaceRoot = '') {
  const bound = readConvBoundWorktree(paths, safeCid);
  const normBoundWt = bound.worktreePath ? normalizeComparablePath(bound.worktreePath) : '';
  if (!normBoundWt) return { found: false, filePath: '', matched: false, items: [], activeMilestone: null, matchBranch: '', targetWt: '' };
  const filePath = path.join(paths.stateDir, LINEAGE_V4_DIR, `${safeCid}--${sha1Short(normBoundWt)}.json`);
  const doc = readJsonSafe(filePath, null);
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || doc.schema !== 4 || getSafeCid(doc.cid) !== safeCid) {
    return { found: false, filePath, matched: false, items: [], activeMilestone: null, matchBranch: '', targetWt: bound.worktreePath };
  }
  const docWt = (typeof doc.worktreePath === 'string' && doc.worktreePath.trim()) || bound.worktreePath;
  const docRepoRoot = resolveAuthenticatedRepoRoot(doc, docWt, bound.repoRoot);
  const match = worktreesMatch(docWt, payloadCwd, { verifiedRepoRoot: docRepoRoot, hostWorkspaceRoot });
  if (!match.matched) return { found: true, filePath, matched: false, items: [], activeMilestone: null, matchBranch: match.branch, targetWt: docWt };
  return { found: true, filePath, matched: true, items: extractActiveDocItems(doc), activeMilestone: extractExplicitActiveMilestoneFromDoc(doc), matchBranch: match.branch, targetWt: docWt };
}

function loadActiveV4ItemsFromSessionFiles(sessionFiles, safeCid, payloadCwd, opts = {}) {
  const hostWorkspaceRoot = typeof opts.hostWorkspaceRoot === 'string' ? opts.hostWorkspaceRoot.trim() : '';
  const bound = opts.boundResult || (opts.paths ? loadExactBoundCharterDoc(opts.paths, safeCid, payloadCwd, hostWorkspaceRoot) : null);
  if (bound?.found && bound.matched) {
    return { items: bound.items, activeMilestone: bound.activeMilestone || null, worktreeMismatch: false, matchedAnyDoc: true, authoritative: true, matchBranch: bound.matchBranch, targetWt: bound.targetWt };
  }
  let worktreeMismatch = Boolean(bound?.found && !bound.matched);
  let mismatchWt = worktreeMismatch ? bound.targetWt : '';
  let matchedAnyDoc = false;
  let matchedBranch = '';
  let matchedWt = '';
  const skipNorm = bound?.filePath ? normalizeComparablePath(bound.filePath) : '';
  for (const filePath of sessionFiles) {
    if (skipNorm && normalizeComparablePath(filePath) === skipNorm) continue;
    const doc = readJsonSafe(filePath, null);
    if (!doc || typeof doc !== 'object' || Array.isArray(doc) || doc.schema !== 4 || getSafeCid(doc.cid) !== safeCid) continue;
    const docWt = typeof doc.worktreePath === 'string' ? doc.worktreePath.trim() : '';
    const match = worktreesMatch(docWt, payloadCwd, { verifiedRepoRoot: resolveAuthenticatedRepoRoot(doc, docWt), hostWorkspaceRoot });
    if (!match.matched) { worktreeMismatch = true; if (!mismatchWt) mismatchWt = docWt; continue; }
    matchedAnyDoc = true;
    if (!matchedBranch) { matchedBranch = match.branch; matchedWt = docWt; }
    const items = extractActiveDocItems(doc);
    const activeMilestone = extractExplicitActiveMilestoneFromDoc(doc);
    if (items.length > 0 || activeMilestone) {
      return { items, activeMilestone, worktreeMismatch: false, matchedAnyDoc: true, authoritative: false, matchBranch: match.branch, targetWt: docWt };
    }
  }
  return { items: [], activeMilestone: null, worktreeMismatch, matchedAnyDoc, authoritative: false, matchBranch: matchedAnyDoc ? matchedBranch : worktreeMismatch ? 'mismatch' : '', targetWt: matchedAnyDoc ? matchedWt : mismatchWt };
}

function readLatestCheckpointTextFromTranscript(transcriptFullPath, targetIdx, minExclusiveIdx = 0) {
  const lines = readTranscriptTailLines(transcriptFullPath, MAX_CP_TEXT_TAIL_BYTES);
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
      if (Number.isFinite(idx) && idx > minExclusiveIdx && (targetIdx <= 0 || idx <= targetIdx) && idx > bestIdx) {
        bestIdx = idx;
        bestText = content;
      }
    } catch {}
  }
  return bestText;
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

function formatBulletParts(item, zh = false) {
  const refSuffix = item.evidenceRef ? ` [ref: ${item.evidenceRef}]` : '';
  let core = '';
  if (item.kind === 'verified_dead_end') {
    const label = zh ? '[已排除]' : '[Ruled-Out]';
    const qual =
      item.tried && item.whyFailed
        ? ` (tried: ${item.tried} -> ${item.whyFailed})`
        : item.whyFailed
          ? ` (failed: ${item.whyFailed})`
          : item.tried
            ? ` (tried: ${item.tried})`
            : '';
    const reopen = item.reopenIf ? ` [reopen if: ${item.reopenIf}]` : '';
    core = `- ${label} ${item.statement}${qual}${reopen}${refSuffix}`;
  } else if (item.kind === 'quant_anchor') {
    const label = zh ? '[指标]' : '[Metric]';
    const kv = item.metricOrKey && item.value ? ` (${item.metricOrKey}=${item.value})` : '';
    core = `- ${label} ${item.statement}${kv}${refSuffix}`;
  } else {
    const label = zh ? '[约定]' : '[Decision]';
    core = `- ${label} ${item.statement}${refSuffix}`;
  }
  const safeCore = redactSensitiveText(core);
  const rawDetail = item.detail ? redactSensitiveText(item.detail) : '';
  const detail = rawDetail && rawDetail !== item.statement ? rawDetail : '';
  const detailPrefix = zh ? ' | 详情: ' : ' | detail: ';
  return { core: safeCore, detail, detailPrefix };
}

export function formatBullet(item, opts = {}) {
  const zh = Boolean(opts?.zh);
  const maxChars = Number(opts?.maxChars || 0);
  const { core, detail, detailPrefix } = formatBulletParts(item, zh);
  if (!detail) return maxChars > 0 && core.length > maxChars && maxChars >= 4 ? `${core.slice(0, maxChars - 3)}...` : core;
  const full = `${core}${detailPrefix}${detail}`;
  if (!(maxChars > 0) || full.length <= maxChars) return full;
  if (core.length <= maxChars) {
    const avail = maxChars - core.length - detailPrefix.length;
    if (avail >= 16) return `${core}${detailPrefix}${detail.slice(0, avail - 3)}...`;
    return core;
  }
  return maxChars >= 4 ? `${core.slice(0, maxChars - 3)}...` : core.slice(0, Math.max(0, maxChars));
}

function assembleBoundedMessage(header, items, maxItems, maxChars, opts = {}) {
  const zh = Boolean(opts?.zh);
  const safeHeader = redactSensitiveText(header);
  const candidates = items.slice(0, maxItems).map((item) => ({ item, ...formatBulletParts(item, zh) }));

  const fullTotal = candidates.reduce(
    (sum, c) => sum + 1 + c.core.length + (c.detail ? c.detailPrefix.length + c.detail.length : 0),
    safeHeader.length
  );
  let detailCap = Infinity;
  if (fullTotal > maxChars) {
    const coreTotal = candidates.reduce((sum, c) => sum + 1 + c.core.length, safeHeader.length);
    const withDetail = candidates.filter((c) => c.detail);
    if (coreTotal <= maxChars && withDetail.length > 0) {
      const overhead = withDetail.reduce((sum, c) => sum + c.detailPrefix.length, 0);
      const avail = maxChars - coreTotal - overhead;
      detailCap = avail >= withDetail.length * 16 ? Math.floor(avail / withDetail.length) : 0;
    } else {
      detailCap = 0;
    }
  }

  const lines = [safeHeader];
  const included = [];
  let charCount = safeHeader.length;

  for (const c of candidates) {
    const remaining = maxChars - charCount - 1;
    if (remaining <= 0) break;
    let bullet = c.core;
    if (c.detail && detailCap > 0) {
      const cappedDetail =
        c.detail.length > detailCap && detailCap >= 16 ? `${c.detail.slice(0, detailCap - 3)}...` : c.detail;
      const withDet = `${c.core}${c.detailPrefix}${cappedDetail}`;
      if (withDet.length <= remaining) {
        bullet = withDet;
      } else if (c.core.length <= remaining) {
        const avail = remaining - c.core.length - c.detailPrefix.length;
        if (avail >= 16) bullet = `${c.core}${c.detailPrefix}${c.detail.slice(0, avail - 3)}...`;
      }
    }
    if (bullet.length <= remaining) {
      lines.push(bullet);
      included.push(c.item);
      charCount += 1 + bullet.length;
    } else if (included.length === 0 && remaining >= 24) {
      lines.push(`${c.core.slice(0, remaining - 3)}...`);
      included.push(c.item);
      charCount = maxChars;
      break;
    } else {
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
    if (counts.user_veto > 0) parts.push(`约定×${counts.user_veto}`);
    if (counts.verified_dead_end > 0) parts.push(`已排除×${counts.verified_dead_end}`);
    if (counts.quant_anchor > 0) parts.push(`指标×${counts.quant_anchor}`);
    return { summary: parts.join('、') || `${items.length}项`, counts };
  }
  if (counts.user_veto > 0) parts.push(`${counts.user_veto} decision`);
  if (counts.verified_dead_end > 0) parts.push(`${counts.verified_dead_end} ruled-out`);
  if (counts.quant_anchor > 0) parts.push(`${counts.quant_anchor} metric`);
  return { summary: parts.join(', ') || `${items.length} item(s)`, counts };
}

export function evaluatePostCompactionReanchor(cid, payload, paths, state, opts = {}) {
  const safeCid = getSafeCid(cid);
  if (!safeCid || !paths?.stateDir || !state || typeof state !== 'object') {
    return { step: null, dirty: false, completedCheckpointIdx: 0 };
  }

  const payloadCwd = typeof payload?.cwd === 'string' ? payload.cwd.trim() : '';
  let stateDirty = recordHostWorkspaceRootIfUnset(state, payloadCwd);
  const hostWorkspaceRoot = typeof state.hostWorkspaceRoot === 'string' ? state.hostWorkspaceRoot.trim() : '';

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
      stateDirty = true;
    }
    return { step: null, dirty: stateDirty, completedCheckpointIdx: 0 };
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
    return { step: null, dirty: stateDirty, completedCheckpointIdx };
  }

  const closeCheckpoint = () => {
    state.lastProcessedCheckpointIdx = completedCheckpointIdx;
    state.v4BoundaryBaselined = true;
  };
  const abstain = (reason, extra = {}, branch = '', wt = '') => {
    closeCheckpoint();
    appendReceiptEvent(
      paths,
      safeCid,
      { type: 'reanchor_abstained', reason, completedCheckpointIdx, ...extra, ...buildMatchTelemetry(branch, payloadCwd, wt) },
      nowMs
    );
    return { step: null, dirty: true, completedCheckpointIdx, reason };
  };

  const boundCharter = loadExactBoundCharterDoc(paths, safeCid, payloadCwd, hostWorkspaceRoot);
  const packetWt = packetValidForCid && typeof packet.verifiedWorktree === 'string' ? packet.verifiedWorktree.trim() : '';
  const packetRepoRoot = packetValidForCid ? resolveAuthenticatedRepoRoot(packet, packetWt) : '';

  let items = [];
  let candidateMilestone = null;
  let cpText = '';
  let usedLiveFallback = false;
  let matchBranch = '';
  let matchedWt = '';
  let packetMismatch = null;
  let usedBoundaryPacket = false;

  if (packetMatchesBoundary && Array.isArray(packet.items)) {
    const pktMatch = worktreesMatch(packetWt, payloadCwd, { verifiedRepoRoot: packetRepoRoot, hostWorkspaceRoot });
    const supersededByBound = Boolean(boundCharter.found && boundCharter.matched && packetWt && normalizeComparablePath(packetWt) !== normalizeComparablePath(boundCharter.targetWt));
    if (pktMatch.matched && !supersededByBound) {
      usedBoundaryPacket = true;
      matchBranch = pktMatch.branch;
      matchedWt = packetWt;
      items = packet.items.map((it) => normalizeAnchorItem(it)).filter(Boolean);
      candidateMilestone =
        normalizeExplicitActiveMilestone(packet.activeMilestone) ||
        (packet.activeMilestone === undefined && boundCharter.found && boundCharter.matched ? boundCharter.activeMilestone : null);
    } else if (!pktMatch.matched) {
      packetMismatch = { targetWt: packetWt, branch: pktMatch.branch };
    }
  }

  if (!usedBoundaryPacket) {
    const packetIsOlder = packetValidForCid && Number(packet.completedCheckpointIdx || 0) < completedCheckpointIdx;
    const packetIsFutureOrInvalid = Boolean(packet && typeof packet === 'object' && !Array.isArray(packet) && !packetIsOlder && !packetMatchesBoundary);
    if (packetIsFutureOrInvalid && v4SessionFiles.length === 0) {
      return abstain('packet_boundary_mismatch', { packetCheckpointIdx: Number(packet.completedCheckpointIdx || 0), packetSchema: packet.schema ?? null });
    }
    if (!packetIsOlder && !packetMismatch && v4SessionFiles.length === 0) {
      closeCheckpoint();
      appendReceiptEvent(paths, safeCid, { type: 'reanchor_missed', reason: 'packet_missing', completedCheckpointIdx, completedCount }, nowMs);
      return { step: null, dirty: true, completedCheckpointIdx, reason: 'packet_missing' };
    }

    let candidateItems = [];
    let resolvedFromSource = false;

    if (boundCharter.found && boundCharter.matched) {
      candidateItems = boundCharter.items;
      candidateMilestone = boundCharter.activeMilestone;
      matchBranch = boundCharter.matchBranch;
      matchedWt = boundCharter.targetWt;
      resolvedFromSource = true;
    }

    if (!resolvedFromSource && packetIsOlder) {
      const pktMatch = worktreesMatch(packetWt, payloadCwd, { verifiedRepoRoot: packetRepoRoot, hostWorkspaceRoot });
      if (pktMatch.matched) {
        matchBranch = pktMatch.branch;
        matchedWt = packetWt;
        candidateMilestone = normalizeExplicitActiveMilestone(packet.activeMilestone);
        if (Array.isArray(packet.activeItems)) {
          candidateItems = packet.activeItems.map((it) => normalizeAnchorItem(it)).filter(Boolean);
          resolvedFromSource = true;
        } else if (Array.isArray(packet.items) && packet.items.length > 0) {
          candidateItems = packet.items.map((it) => normalizeAnchorItem(it)).filter(Boolean);
          resolvedFromSource = true;
        } else if (candidateMilestone) {
          resolvedFromSource = true;
        }
      } else {
        packetMismatch = { targetWt: packetWt, branch: pktMatch.branch };
      }
    }

    if (!resolvedFromSource) {
      const loadedFromDocs = loadActiveV4ItemsFromSessionFiles(v4SessionFiles, safeCid, payloadCwd, { hostWorkspaceRoot, boundResult: boundCharter });
      if (!loadedFromDocs.matchedAnyDoc && (loadedFromDocs.worktreeMismatch || packetMismatch)) {
        return abstain('worktree_mismatch', {}, 'mismatch', loadedFromDocs.targetWt || packetMismatch?.targetWt || '');
      }
      candidateItems = loadedFromDocs.items;
      candidateMilestone = loadedFromDocs.activeMilestone;
      if (loadedFromDocs.matchBranch) matchBranch = loadedFromDocs.matchBranch;
      if (loadedFromDocs.targetWt) matchedWt = loadedFromDocs.targetWt;
    }

    if (candidateItems.length === 0 && !candidateMilestone) return abstain('empty_items', {}, matchBranch, matchedWt);
    cpText = readLocalCompletedCheckpointText(safeCid, payload, paths, opts, completedCheckpointIdx, prevProcessedIdx);
    if (!cpText) return abstain('checkpoint_text_unavailable', {}, matchBranch, matchedWt);
    usedLiveFallback = true;
    items = diffItemsAgainstCheckpointText(candidateItems, cpText);
  }

  let stageMilestone = null;
  if (candidateMilestone) {
    if (items.length > 0) {
      stageMilestone = candidateMilestone;
    } else {
      const stageCpText = cpText || readLocalCompletedCheckpointText(safeCid, payload, paths, opts, completedCheckpointIdx, prevProcessedIdx);
      if (stageCpText && !isItemCoveredByCheckpointText({ statement: candidateMilestone.title }, splitDiffClauses(stageCpText))) {
        stageMilestone = candidateMilestone;
      }
    }
  }

  if (items.length === 0 && !stageMilestone) return abstain(usedLiveFallback ? 'checkpoint_covered' : 'empty_items', {}, matchBranch, matchedWt);

  const zh = isZhUiConfigured(paths, opts);
  const header = `[AGY Studio · Post-Compaction Re-Anchor (Checkpoint #${completedCheckpointIdx})]`;
  const stageReserve = stageMilestone ? Math.min(240, formatStageLine(stageMilestone, zh, 240).length + 1) : 0;
  let { text, included } = items.length > 0
    ? assembleBoundedMessage(header, items, MAX_REANCHOR_ITEMS, MAX_REANCHOR_CHARS - stageReserve, { zh })
    : { text: redactSensitiveText(header), included: [] };
  const stageLine = stageMilestone ? formatStageLine(stageMilestone, zh, MAX_REANCHOR_CHARS - text.length - 1) : '';
  if (stageLine) {
    text = redactSensitiveText(`${text}\n${stageLine}`);
    if (text.length > MAX_REANCHOR_CHARS) text = `${text.slice(0, MAX_REANCHOR_CHARS - 3)}...`;
  }
  if (included.length === 0 && !stageLine) return abstain('empty_rendered', {}, matchBranch, matchedWt);

  closeCheckpoint();
  const packetCompactionNum = usedBoundaryPacket ? Number(packet.compactionNum || packet.compactionCount || 0) : 0;
  const compactionNum = Math.max(1, Math.trunc(packetCompactionNum || completedCount || 1));
  const { summary: kindSummary, counts: kindCounts } = formatKindSummary(included, zh);
  const pill = included.length > 0
    ? (zh ? `⚡ **谱系护航**：压缩 #${compactionNum} 已补注 **${included.length}** 条原生摘要遗漏项（${kindSummary}）`
          : `⚡ **Lineage Escort**: Re-anchored **${included.length}** omitted item(s) after compaction #${compactionNum} (${kindSummary})`)
    : (zh ? `⚡ **谱系护航**：压缩 #${compactionNum} 已补注当前主阶段`
          : `⚡ **Lineage Escort**: Re-anchored active stage after compaction #${compactionNum}`);

  appendReceiptEvent(paths, safeCid, {
    type: 'reanchor_injected', completedCheckpointIdx, compactionNum, itemCount: included.length, charCount: text.length,
    kinds: kindCounts, ...(stageLine ? { activeStageTitle: stageMilestone.title } : {}), ...buildMatchTelemetry(matchBranch, payloadCwd, matchedWt),
    items: snapshotReceiptItems(included),
  }, nowMs);

  return { step: { systemMessage: { systemMessage: text, metadata: { user_markdown: pill } } }, dirty: true, completedCheckpointIdx, injectedCount: included.length || (stageLine ? 1 : 0) };
}

export function evaluateOptInRepoEscort(cid, paths, state, opts = {}) {
  const safeCid = getSafeCid(cid);
  if (!safeCid || !paths?.stateDir || !state || typeof state !== 'object') {
    return { step: null, dirty: false };
  }

  const hostDirty = recordHostWorkspaceRootIfUnset(state, opts?.cwd || opts?.payload?.cwd || '');

  const escortFile = path.join(paths.stateDir, LINEAGE_V4_DIR, ESCORT_SUBDIR, `${safeCid}.json`);
  const escort = readJsonSafe(escortFile, null);
  if (!escort || typeof escort !== 'object' || Array.isArray(escort)) {
    return { step: null, dirty: hostDirty };
  }
  if (escort.schema !== 4 || getSafeCid(escort.cid) !== safeCid) {
    return { step: null, dirty: hostDirty };
  }

  const escortRevision = Number(escort.escortRevision || 0);
  if (!Number.isFinite(escortRevision) || escortRevision <= Number(state.consumedEscortRevision || 0)) {
    return { step: null, dirty: hostDirty };
  }

  const rawItems = Array.isArray(escort.items) ? escort.items : [];
  const items = rawItems.map((it) => normalizeAnchorItem(it, 'verified_dead_end')).filter(Boolean);
  if (items.length === 0) {
    return { step: null, dirty: hostDirty };
  }

  const zh = isZhUiConfigured(paths, opts);
  const header = '[AGY Studio · Opt-In Repo Dead-End Brief]';
  const { text, included } = assembleBoundedMessage(header, items, MAX_ESCORT_ITEMS, MAX_ESCORT_CHARS, { zh });
  if (included.length === 0) {
    return { step: null, dirty: hostDirty };
  }

  state.consumedEscortRevision = escortRevision;
  const pill = zh
    ? `⚡ **同仓避坑护航**：已载入 **${included.length}** 条近 72h 同仓避坑`
    : `⚡ **Repo Pitfall Escort**: Loaded **${included.length}** verified 72h repo dead-end(s)`;

  const nowMs = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  appendReceiptEvent(paths, safeCid, { type: 'escort_injected', escortRevision, itemCount: included.length, charCount: text.length, items: snapshotReceiptItems(included) }, nowMs);
  return { step: { systemMessage: { systemMessage: text, metadata: { user_markdown: pill } } }, dirty: true, escortRevision, injectedCount: included.length };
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

  const hostDirty = recordHostWorkspaceRootIfUnset(state, payload?.cwd || opts?.cwd || '');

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
    return { step: null, dirty: hostDirty };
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
    return { step: null, dirty: hostDirty };
  }

  if (hasRecordedNominationInEpoch(safeCid, paths, state, epochKey)) {
    return { step: null, dirty: hostDirty };
  }

  state.lastNudgedCaptureEpoch = epochKey;
  if (loopEscaped) state.lastNudgedLoopEscapes = currentEscapes;

  const nowMs = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  appendReceiptEvent(paths, safeCid, {
    type: 'capture_nudge', epochKey, trigger: highWater ? 'high_water' : 'action_loop_escape',
    ctxPct: typeof ctxPct === 'number' ? ctxPct : null, ...(typeof ctxTokens === 'number' ? { ctxTokens } : {}),
  }, nowMs);

  const zh = isZhUiConfigured(paths, opts);
  const nudgeBody = zh ? HIGH_WATER_NUDGE_BODY_ZH : HIGH_WATER_NUDGE_BODY_EN;
  const nudgePrefix = tokenHighWater && !pctHighWater
    ? (zh
        ? `[AGY Studio · 上下文已达 >=${Math.round(ctxTokens / 1000)}k tok（接近 ${Math.round(autoCompactHighWaterTokens / 1000)}k 上限）]`
        : `[AGY Studio · Context >=${Math.round(ctxTokens / 1000)}k tok (approaching ${Math.round(autoCompactHighWaterTokens / 1000)}k cap)]`)
    : (zh ? '[AGY Studio · 上下文已达 >=65%]' : '[AGY Studio · Context >=65%]');

  return { step: { systemMessage: { systemMessage: `${nudgePrefix} ${nudgeBody}` } }, dirty: true, epochKey };
}
