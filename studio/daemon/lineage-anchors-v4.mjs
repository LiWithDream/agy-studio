/**
 * Lineage Anchors v4 Engine (`studio/daemon/lineage-anchors-v4.mjs`):
 * - SQLite parent-chat verification (fail-closed for durable MCP nominations)
 * - Trajectory-verified `anchor_record` harvester (explicit high-SNR MCP nominations only)
 * - Active-worktree static rule dedup (`AGENTS.md` / `GEMINI.md`) with polarity/numeric/qualifier guards
 * - Completed-checkpoint diff (`step_type = 23 AND status = 3`) & bounded (`<= 4` items, `<= 500` tok) re-anchor publisher
 * - Escort receipts reader, Stage 2 72h `git-common-dir` Repo Pitfall Radar & Opus diff-scoped claim matcher
 */
import fs from 'node:fs';
import path from 'node:path';
import { HOME, readJsonOrFallback, writeAtomicUtf8 } from '../../core/daemon/env.mjs';
import { CASE_INSENSITIVE_FS, sha1Short } from '../../core/shared/anchor-paths.mjs';
import { findGitRootsNoSpawn, resolveGitWorktreeRootFromPath } from '../../core/shared/git-paths.mjs';
import { getSafeCid, parseProtoFields, readUtf8 } from '../../core/shared/proto-wire.mjs';
import { redactSensitiveText } from '../../core/shared/redact.mjs';
import { withReadOnlyDb } from '../../core/shared/sqlite.mjs';
import { parseTranscriptLine, transcriptPaths } from '../../core/shared/transcript.mjs';
import { sanitizeUntrustedSummaryBlock, unwrapHandoffUserRequestLines } from './handoff-transcript.mjs';

export const LINEAGE_V4_DIR_NAME = 'lineage-v4';
export const CHARTER_SCHEMA_VERSION = 4;

const realpathNative = fs.realpathSync.native || fs.realpathSync;

export function normalizeWorktreePathForStorage(rawPath) {
  const trimmed = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!trimmed) return '';
  let resolved = path.resolve(trimmed);
  try {
    if (fs.existsSync(resolved)) resolved = realpathNative(resolved);
  } catch {}
  let norm = resolved.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!norm && resolved.startsWith('/')) norm = '/';
  if (CASE_INSENSITIVE_FS) norm = norm.toLowerCase();
  return norm;
}

export function buildLineageStorageKey(rawCid, worktreePath = '') {
  const cid = getSafeCid(rawCid);
  if (!cid) return '';
  const normWt = normalizeWorktreePathForStorage(worktreePath);
  return `${cid}--${normWt ? sha1Short(normWt) : 'none'}`;
}

export function getLineageV4FilePath(stateDir, storageKey) {
  return path.join(stateDir, LINEAGE_V4_DIR_NAME, `${storageKey}.json`);
}

export function resolveCharterWorktreePath(cid, paths, { gitRoots = null, worktreePath = '' } = {}) {
  if (typeof worktreePath === 'string' && worktreePath.trim()) return worktreePath.trim();
  const convWt = cid && paths?.stateDir
    ? readJsonOrFallback(path.join(paths.stateDir, 'conv-worktrees', `${cid}.json`), null)
    : null;
  if (typeof convWt?.worktreePath === 'string' && convWt.worktreePath.trim()) return convWt.worktreePath.trim();
  if (typeof gitRoots?.topLevel === 'string' && gitRoots.topLevel.trim()) return gitRoots.topLevel.trim();
  if (typeof gitRoots?.mainRoot === 'string' && gitRoots.mainRoot.trim()) return gitRoots.mainRoot.trim();
  if (typeof convWt?.repoRoot === 'string' && convWt.repoRoot.trim()) return convWt.repoRoot.trim();
  if (typeof convWt?.mainRoot === 'string' && convWt.mainRoot.trim()) return convWt.mainRoot.trim();
  return '';
}

export function resolveCharterStorageContext(cidRaw, paths, { gitRoots = null, worktreePath = '' } = {}) {
  const cid = getSafeCid(cidRaw);
  if (!cid || !paths?.stateDir) {
    return { cid: cid || '', worktreePath: '', storageKey: '', charterFile: '' };
  }
  const normWt = normalizeWorktreePathForStorage(resolveCharterWorktreePath(cid, paths, { gitRoots, worktreePath }));
  const storageKey = buildLineageStorageKey(cid, normWt);
  return { cid, worktreePath: normWt, storageKey, charterFile: getLineageV4FilePath(paths.stateDir, storageKey) };
}

export function normalizeCharterInlineText(raw, maxLen = 200) {
  return sanitizeUntrustedSummaryBlock(redactSensitiveText(String(raw || '')), maxLen)
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function computeTextTokenSet(rawText) {
  const tokens = new Set();
  const s = String(rawText || '')
    .toLowerCase()
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, ' ')
    .replace(/\[chat\]/gi, ' ');
  if (!s.trim()) return tokens;
  const asciiMatches = s.match(/[a-z0-9]{2,}/g);
  if (asciiMatches) for (const tok of asciiMatches) tokens.add(tok);
  const cjkRuns = s.match(/[\u4e00-\u9fff]+/g);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      if (run.length === 1) tokens.add(run);
      else for (let i = 0; i < run.length - 1; i += 1) tokens.add(run.slice(i, i + 2));
    }
  }
  return tokens;
}

export const V4_ANCHOR_KINDS = Object.freeze(['user_veto', 'verified_dead_end', 'quant_anchor']);
export const VALID_V4_KINDS = V4_ANCHOR_KINDS;
export const V4_PER_KIND_STORAGE_CAPS = Object.freeze({
  user_veto: 10,
  verified_dead_end: 10,
  quant_anchor: 10,
});
export const MAX_STORED_V4_ITEMS = 30;
export const MAX_PASSIVE_MILESTONES = 6;
export const REPO_PITFALL_TTL_MS = 72 * 3600 * 1000;
export const MAX_REANCHOR_ITEMS = 6;
export const MAX_REANCHOR_CHARS = 2200;
export const MAX_REANCHOR_TOKENS = 750;
export const MAX_ESCORT_ITEMS = 4;

const VALID_V4_KIND_SET = new Set(V4_ANCHOR_KINDS);
const KIND_PRIORITY = Object.freeze({ user_veto: 0, verified_dead_end: 1, quant_anchor: 2 });
const [MAX_V4_SCAN_BYTES, HEAD_SCAN_BYTES, TAIL_SCAN_BYTES, MAX_STATIC_RULE_BYTES] = [2 * 1024 * 1024, 128 * 1024, 1536 * 1024, 64 * 1024];
const [MAX_REPO_PITFALLS, MAX_DISMISSED, MAX_PREV_REVISIONS, REANCHOR_OVERHEAD] = [24, 128, 2, 90];

const SYNTHETIC_HEADER_RE = /^(?:#\s*(?:Milestone Continuation|Fork\s*&\s*Race Contender Assignment)\b|\[(?:Message|board|plan review|MAGA\b|AGY Studio\b)|The following is a <SYSTEM_MESSAGE>)/i;
const PROHIBITIVE_RE = /\b(?:never|don['’]?t|do\s+not|forbid(?:den)?|must\s+not|cannot|can['’]?t|prohibit(?:ed)?)\b|严禁|禁止|不要|别再|切勿|不准|不得/i;
const QUALIFIER_RE = /\b(?:except|unless|only|override|overrides|overriding)\b|除非|除了|仅限|仅允许|只允许|例外/gi;
const NUMBER_RE = /(?:^|[^0-9.])((?:<=|>=|<|>)?\s*\d+(?:\.\d+)?(?:e[+-]?\d+)?(?:%|ms|s|kb|mb|gb)?)/gi;
const GENERIC_TOKENS = new Set([
  'index', 'main', 'test', 'tests', 'spec', 'utils', 'util', 'helper', 'helpers', 'common', 'shared',
  'types', 'type', 'config', 'service', 'module', 'modules', 'core', 'studio', 'daemon', 'hooks', 'hook',
  'files', 'file', 'script', 'scripts', 'readme', 'package', 'json', 'dist', 'build', 'docs', 'data',
  'state', 'client', 'server', 'base', 'view', 'panel', 'card', 'list', 'item', 'items', 'model', 'store',
  'cache', 'error', 'check', 'guard', 'sync', 'start', 'setup', 'init',
]);

const cleanRedacted = (raw, maxLen) => normalizeCharterInlineText(redactSensitiveText(raw === 0 ? '0' : String(raw || '')), maxLen);
const hasAll = (superset, subset) => [...subset].every((v) => superset.has(v));
const v4SubPath = (stateDir, sub, key) => (stateDir && key ? path.join(stateDir, LINEAGE_V4_DIR_NAME, sub, `${key}.json`) : '');
function writeJsonAtomicSafe(filePath, obj) { fs.mkdirSync(path.dirname(filePath), { recursive: true }); writeAtomicUtf8(filePath, `${JSON.stringify(obj, null, 2)}\n`); }

function withReadOnlySqlite(dbPath, fn) {
  if (!dbPath || !fs.existsSync(dbPath)) return { ok: false, reason: 'db_missing' };
  try { return { ok: true, value: withReadOnlyDb(dbPath, fn, { timeoutMs: 40, walTolerant: true }) }; }
  catch (err) { return { ok: false, reason: err?.message === 'sqlite_unavailable' ? 'sqlite_unavailable' : 'db_read_error' }; }
}

/* ---------- A. Authoritative Parent-Chat Verification ---------- */
export function verifyPrimaryParentChat(cidRaw, opts = {}) {
  const cid = getSafeCid(cidRaw);
  if (!cid) return { ok: false, isPrimary: false, reason: 'invalid_cid', parentId: '', rootId: '' };
  if (opts?.assumePrimaryForTest === true) return { ok: true, isPrimary: true, reason: 'test_override', parentId: '', rootId: cid };
  const convDir = opts.conversationsDir || opts.paths?.conversationsDir || process.env.ANTI_CLAUDE_CONVERSATIONS_DIR || path.join(HOME, '.gemini', 'antigravity', 'conversations');
  const q = withReadOnlySqlite(path.join(convDir, `${cid}.db`), (db) => db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get());
  if (!q.ok) return { ok: false, isPrimary: false, reason: q.reason, parentId: '', rootId: '' };
  const row = q.value;
  if (!row || !(row.data instanceof Uint8Array || Buffer.isBuffer(row.data))) return { ok: false, isPrimary: false, reason: 'metadata_missing', parentId: '', rootId: '' };
  const fields = parseProtoFields(row.data);
  const pickLast = (fn) => { const arr = fields.get(fn); return Array.isArray(arr) && arr.length > 0 ? readUtf8(arr[arr.length - 1]).trim() : ''; };
  const parentId = pickLast(5);
  const rootId = pickLast(6);
  const isPrimary = !parentId && (!rootId || rootId === cid);
  return isPrimary ? { ok: true, isPrimary: true, reason: 'verified_primary', parentId: '', rootId } : { ok: false, isPrimary: false, reason: 'child_subagent', parentId, rootId };
}

/* ---------- B. Trajectory-Verified `anchor_record` Harvester ---------- */
function readBoundedHeadTailLines(filePath) {
  let st;
  try { st = filePath ? fs.statSync(filePath, { throwIfNoEntry: false }) : null; } catch { st = null; }
  if (!st || !st.isFile() || st.size <= 0) return { lines: [], watermark: '' };
  const watermark = `${st.size}:${st.mtimeMs}`;
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const readStr = (pos, len) => { const b = Buffer.allocUnsafe(len); return b.subarray(0, fs.readSync(fd, b, 0, len, pos)).toString('utf8'); };
    if (st.size <= MAX_V4_SCAN_BYTES) return { lines: readStr(0, st.size).split(/\r?\n/).filter(Boolean), watermark };
    const head = readStr(0, HEAD_SCAN_BYTES);
    const tStart = Math.max(0, st.size - TAIL_SCAN_BYTES);
    const tail = readStr(tStart, st.size - tStart);
    const hCut = head.lastIndexOf('\n');
    const tCut = tail.indexOf('\n');
    return {
      lines: [...(hCut > 0 ? head.slice(0, hCut) : head).split(/\r?\n/), ...(tCut >= 0 ? tail.slice(tCut + 1) : tail).split(/\r?\n/)].filter(Boolean),
      watermark,
    };
  } catch { return { lines: [], watermark }; }
  finally { if (fd !== null) { try { fs.closeSync(fd); } catch {} } }
}

function parseJsonObj(raw) {
  let obj = raw;
  if (typeof obj === 'string') { try { obj = JSON.parse(obj); } catch { return null; } }
  return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
}

function extractAnchorRecordArgs(tc) {
  if (!tc || typeof tc !== 'object') return null;
  const name = String(tc.name || '').trim();
  const rawArgs = parseJsonObj(tc.args ?? tc.arguments);
  if (!rawArgs) return null;
  if (/(?:^|[_:/-])anchor_record$/i.test(name)) return rawArgs;
  if (name === 'call_mcp_tool' && String(rawArgs.ServerName || rawArgs.serverName || '').trim() === 'maga-anchors' &&
    String(rawArgs.ToolName || rawArgs.toolName || '').trim() === 'anchor_record') return parseJsonObj(rawArgs.Arguments ?? rawArgs.arguments);
  return null;
}

function detectStepToolFailure(step) {
  if (!step || step.type !== 'GENERIC') return false;
  if (step.status === 'ERROR') return true;
  const code = step.exit_code ?? step.exitCode;
  if (Number.isFinite(Number(code)) && Number(code) !== 0) return true;
  const m = typeof step.content === 'string' && step.content.slice(0, 320).match(/(?:Command exited with code|exit(?:ed)?(?:\s+with)?\s+code)\s+(-?\d+)/i);
  return Boolean(m && Number(m[1]) !== 0);
}

function normalizeLogicalPart(raw) {
  return String(raw || '').trim().toLowerCase().replace(/[\s_]+/g, ' ').trim();
}

export function computeLogicalAnchorKey(item) {
  if (!item || typeof item !== 'object') return '';
  const kind = typeof item.kind === 'string' ? item.kind.trim() : '';
  if (!VALID_V4_KIND_SET.has(kind)) return '';
  if (kind === 'quant_anchor') {
    const k = normalizeLogicalPart(item.metricOrKey || item.metric_or_key);
    return k ? `quant_anchor:${k}` : '';
  }
  if (kind === 'verified_dead_end') {
    const k = normalizeLogicalPart(item.tried) || normalizeLogicalPart(item.statement);
    return k ? `verified_dead_end:${k}` : '';
  }
  const k = normalizeLogicalPart(item.statement);
  return k ? `user_veto:${k}` : '';
}

function normalizeRevisionEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const statement = cleanRedacted(raw.statement, 240);
  if (!statement) return null;
  const rev = {
    statement,
    evidenceRef: cleanRedacted(raw.evidenceRef || raw.evidence_ref, 160),
    stepIdx: Number.isFinite(Number(raw.stepIdx)) ? Math.max(0, Math.floor(Number(raw.stepIdx))) : 0,
    createdAtMs: Number(raw.createdAtMs) > 0 ? Math.floor(Number(raw.createdAtMs)) : 0,
  };
  const value = cleanRedacted(raw.value, 96);
  if (value) rev.value = value;
  const detail = cleanRedacted(raw.detail, 480);
  if (detail) rev.detail = detail;
  return rev;
}

function makeRevisionSnapshot(item) {
  return {
    statement: item.statement,
    ...(item.value ? { value: item.value } : {}),
    ...(item.detail ? { detail: item.detail } : {}),
    evidenceRef: item.evidenceRef || '',
    stepIdx: Number(item.stepIdx) || 0,
    createdAtMs: Number(item.createdAtMs) || 0,
  };
}

const revEntrySig = (r) => JSON.stringify([r?.statement || '', r?.value || '', r?.detail || '']);
const itemContentSig = (it) => JSON.stringify([
  it?.statement || '', it?.value || '', it?.detail || '', it?.tried || '',
  it?.whyFailed || '', it?.reopenIf || '', it?.scope || 'session',
]);

function compareV4ItemOrder(a, b) {
  const stepDiff = (Number(a.stepIdx) || 0) - (Number(b.stepIdx) || 0);
  if (stepDiff !== 0) return stepDiff;
  const tsDiff = (Number(a.createdAtMs) || 0) - (Number(b.createdAtMs) || 0);
  if (tsDiff !== 0) return tsDiff;
  const callCmp = String(a.callId || '').localeCompare(String(b.callId || ''));
  if (callCmp !== 0) return callCmp;
  const revDiff = (Array.isArray(a.previousRevisions) && a.previousRevisions.length > 0 ? 0 : 1)
    - (Array.isArray(b.previousRevisions) && b.previousRevisions.length > 0 ? 0 : 1);
  if (revDiff !== 0) return revDiff;
  return String(a.id || '').localeCompare(String(b.id || ''));
}

export function normalizeV4Item(raw, fallbackCid = '', { includeRevisions = true } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.source === 'learn_pivot' || String(raw.id || '').trim().startsWith('v4:pivot:')) return null;
  const kind = typeof raw.kind === 'string' ? raw.kind.trim() : '';
  if (!VALID_V4_KIND_SET.has(kind)) return null;
  const statement = cleanRedacted(raw.statement, 240);
  const evidenceRef = cleanRedacted(raw.evidenceRef || raw.evidence_ref, 160);
  if (!statement || !evidenceRef) return null;
  const item = {
    id: '',
    kind, scope: raw.scope === 'repo' && kind === 'verified_dead_end' ? 'repo' : 'session', source: 'anchor_record',
    cid: getSafeCid(raw.cid) || fallbackCid, statement, evidenceRef,
    stepIdx: Number.isFinite(Number(raw.stepIdx)) ? Math.max(0, Math.floor(Number(raw.stepIdx))) : 0,
    createdAtMs: Number(raw.createdAtMs) > 0 ? Math.floor(Number(raw.createdAtMs)) : 0,
  };
  const detail = cleanRedacted(raw.detail, 480);
  if (detail) item.detail = detail;
  if (typeof raw.callId === 'string' && raw.callId.trim()) item.callId = raw.callId.trim().slice(0, 120);
  if (raw.toolFailureCorroborated === true && kind === 'verified_dead_end') item.toolFailureCorroborated = true;
  if (kind === 'verified_dead_end') {
    const tried = cleanRedacted(raw.tried, 160);
    const whyFailed = cleanRedacted(raw.whyFailed || raw.why_failed, 180);
    if (!tried || !whyFailed) return null;
    item.tried = tried;
    item.whyFailed = whyFailed;
    const reopenIf = cleanRedacted(raw.reopenIf || raw.reopen_if, 120);
    if (reopenIf) item.reopenIf = reopenIf;
  } else if (kind === 'quant_anchor') {
    const metricOrKey = cleanRedacted(raw.metricOrKey || raw.metric_or_key, 96);
    const value = cleanRedacted(raw.value, 96);
    if (!metricOrKey || !value) return null;
    item.metricOrKey = metricOrKey;
    item.value = value;
  }
  const logicalKey = computeLogicalAnchorKey(item);
  item.id = typeof raw.id === 'string' && raw.id.trim()
    ? raw.id.trim().slice(0, 120)
    : `v4:${kind}:${sha1Short(logicalKey || `${kind}:${statement.toLowerCase()}`)}`;
  if (includeRevisions !== false) {
    if (Array.isArray(raw.supersededIds) && raw.supersededIds.length > 0) {
      const sup = [...new Set(raw.supersededIds.map((x) => (typeof x === 'string' ? x.trim().slice(0, 120) : '')).filter((x) => x && x !== item.id))].slice(0, 8);
      if (sup.length > 0) item.supersededIds = sup;
    }
    if (Array.isArray(raw.previousRevisions) && raw.previousRevisions.length > 0) {
      const activeSig = revEntrySig(item);
      const revMap = new Map();
      for (const r of raw.previousRevisions) {
        const nr = normalizeRevisionEntry(r);
        if (!nr) continue;
        const sig = revEntrySig(nr);
        if (sig === activeSig) continue;
        revMap.set(sig, nr);
      }
      const revs = [...revMap.values()]
        .sort((a, b) => (a.stepIdx - b.stepIdx) || (a.createdAtMs - b.createdAtMs) || a.statement.localeCompare(b.statement))
        .slice(-MAX_PREV_REVISIONS);
      if (revs.length > 0) item.previousRevisions = revs;
    }
  }
  return item;
}

export function applyPerKindStorageQuotas(items) {
  const buckets = new Map(V4_ANCHOR_KINDS.map((k) => [k, []]));
  for (const it of Array.isArray(items) ? items : []) {
    if (it && VALID_V4_KIND_SET.has(it.kind)) buckets.get(it.kind).push(it);
  }
  const kept = [];
  for (const kind of V4_ANCHOR_KINDS) {
    const cap = V4_PER_KIND_STORAGE_CAPS[kind] ?? 10;
    const arr = buckets.get(kind);
    arr.sort(compareV4ItemOrder);
    kept.push(...arr.slice(-cap));
  }
  kept.sort(compareV4ItemOrder);
  return kept.slice(-MAX_STORED_V4_ITEMS);
}

export function reduceV4ItemsWithRevisions(rawItems, { cid = '', blockedIds = null } = {}) {
  const blocked = blockedIds instanceof Set ? blockedIds : new Set(Array.isArray(blockedIds) ? blockedIds : []);
  const normalized = (Array.isArray(rawItems) ? rawItems : [])
    .map((it) => normalizeV4Item(it, cid, { includeRevisions: true }))
    .filter(Boolean);
  normalized.sort(compareV4ItemOrder);

  const byKey = new Map();
  for (const cand of normalized) {
    const logicalKey = computeLogicalAnchorKey(cand) || cand.id;
    const existing = byKey.get(logicalKey);
    if (!existing) {
      const revMap = new Map();
      for (const r of Array.isArray(cand.previousRevisions) ? cand.previousRevisions : []) revMap.set(revEntrySig(r), r);
      const idSet = new Set([cand.id, ...(Array.isArray(cand.supersededIds) ? cand.supersededIds : [])]);
      const { previousRevisions: _pr, supersededIds: _si, ...activeBase } = cand;
      byKey.set(logicalKey, { stableId: cand.id, active: activeBase, revMap, idSet });
      continue;
    }
    existing.idSet.add(cand.id);
    if (Array.isArray(cand.supersededIds)) for (const sid of cand.supersededIds) existing.idSet.add(sid);
    if (Array.isArray(cand.previousRevisions)) {
      for (const r of cand.previousRevisions) existing.revMap.set(revEntrySig(r), r);
    }
    const { previousRevisions: _pr, supersededIds: _si, ...candBase } = cand;
    if (itemContentSig(candBase) === itemContentSig(existing.active)) {
      if (candBase.toolFailureCorroborated) existing.active.toolFailureCorroborated = true;
      if ((Number(candBase.stepIdx) || 0) > (Number(existing.active.stepIdx) || 0)) existing.active.stepIdx = candBase.stepIdx;
      if ((Number(candBase.createdAtMs) || 0) > (Number(existing.active.createdAtMs) || 0)) existing.active.createdAtMs = candBase.createdAtMs;
      if (!existing.active.callId && candBase.callId) existing.active.callId = candBase.callId;
      continue;
    }
    const prevSnap = makeRevisionSnapshot(existing.active);
    existing.revMap.set(revEntrySig(prevSnap), prevSnap);
    existing.active = {
      ...candBase,
      id: existing.stableId,
      ...(existing.active.toolFailureCorroborated || candBase.toolFailureCorroborated ? { toolFailureCorroborated: true } : {}),
    };
  }

  const reduced = [];
  for (const entry of byKey.values()) {
    const allIds = [...entry.idSet];
    if (allIds.some((id) => blocked.has(id))) continue;
    const active = { ...entry.active, id: entry.stableId };
    const supIds = allIds.filter((id) => id !== active.id).sort().slice(0, 8);
    if (supIds.length > 0) active.supersededIds = supIds;
    const activeSig = revEntrySig(active);
    const prevRevs = [...entry.revMap.entries()]
      .filter(([sig]) => sig !== activeSig)
      .map(([, rev]) => rev)
      .sort((a, b) => (a.stepIdx - b.stepIdx) || (a.createdAtMs - b.createdAtMs) || a.statement.localeCompare(b.statement))
      .slice(-MAX_PREV_REVISIONS);
    if (prevRevs.length > 0) active.previousRevisions = prevRevs;
    reduced.push(active);
  }
  return applyPerKindStorageQuotas(reduced);
}

function checkMcpPayloadRejected(raw) {
  if (raw === null || raw === undefined) return false;
  if (typeof raw === 'object') {
    if (Array.isArray(raw)) return raw.some((el) => checkMcpPayloadRejected(el));
    if (raw.ok === false || raw.received === false || raw.isError === true || raw.is_error === true) return true;
    if (raw.ok === true && raw.received === true) return false;
    if (Array.isArray(raw.content)) return raw.content.some((c) => checkMcpPayloadRejected(c?.text ?? c));
    if (typeof raw.text === 'string') return checkMcpPayloadRejected(raw.text);
    if (raw.output !== undefined) return checkMcpPayloadRejected(raw.output);
    if (raw.result !== undefined) return checkMcpPayloadRejected(raw.result);
    return false;
  }
  const text = String(raw).trim();
  if (!text) return false;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') return checkMcpPayloadRejected(parsed);
  } catch {}
  const jsonMatches = text.match(/\{[^{}\r\n]{2,1000}\}/g);
  if (jsonMatches) {
    for (let i = jsonMatches.length - 1; i >= 0; i -= 1) {
      try {
        const parsed = JSON.parse(jsonMatches[i]);
        if (parsed && typeof parsed === 'object' && ('ok' in parsed || 'received' in parsed || 'isError' in parsed)) {
          return checkMcpPayloadRejected(parsed);
        }
      } catch {}
    }
  }
  return /"ok"\s*:\s*false\b|"received"\s*:\s*false\b/i.test(text);
}

function collectRejectedToolCallPositions(steps) {
  const rejectedPosByCallId = new Map();
  const mark = (callId, pos) => {
    const clean = typeof callId === 'string' ? callId.trim().slice(0, 120) : '';
    if (!clean) return;
    const prev = rejectedPosByCallId.get(clean);
    if (prev === undefined || pos > prev) rejectedPosByCallId.set(clean, pos);
  };
  steps.forEach((s, pos) => {
    if (!s || typeof s !== 'object') return;
    const refCallId = typeof s.tool_call_id === 'string' ? s.tool_call_id
      : typeof s.call_id === 'string' ? s.call_id
      : typeof s.callId === 'string' ? s.callId : '';
    if (refCallId) {
      const isExplicitErr = s.isError === true || s.is_error === true || s.status === 'ERROR'
        || checkMcpPayloadRejected(s.content) || checkMcpPayloadRejected(s.output) || checkMcpPayloadRejected(s.result);
      if (isExplicitErr) mark(refCallId, pos);
    }
    if (Array.isArray(s.tool_results)) {
      for (const tr of s.tool_results) {
        if (!tr || typeof tr !== 'object') continue;
        const trId = tr.tool_call_id || tr.call_id || tr.callId || tr.id || '';
        if (trId && (tr.isError === true || tr.is_error === true || tr.status === 'ERROR' || checkMcpPayloadRejected(tr.content ?? tr.output ?? tr.result ?? tr))) {
          mark(trId, pos);
        }
      }
    }
  });
  return rejectedPosByCallId;
}

export function extractVerifiedAnchorNominations(cidRaw, paths = {}, opts = {}) {
  const cid = getSafeCid(cidRaw);
  if (!cid) return { ok: false, isPrimary: false, primaryReason: 'invalid_cid', items: [], rejected: [], evidenceWatermark: '' };
  const primaryCheck = opts.verifyPrimary === false
    ? { ok: true, isPrimary: true, reason: 'skipped_by_opt' }
    : verifyPrimaryParentChat(cid, { conversationsDir: opts.conversationsDir || paths?.conversationsDir, assumePrimaryForTest: opts.assumePrimaryForTest });
  const tfPath = transcriptPaths(cid, { brainDir: opts.brainDir || paths?.brainDir })?.full || '';
  const { lines, watermark } = readBoundedHeadTailLines(tfPath);
  const nowMs = Number(opts.now) > 0 ? Math.floor(Number(opts.now)) : Date.now();
  const [rawCandidates, rejected, seenCallIds] = [[], [], new Set()];
  if (lines.length > 0) {
    const steps = [];
    const userSlot = new Map();
    for (const line of lines) {
      const step = parseTranscriptLine(line);
      if (!step) continue;
      if (step.type === 'USER_INPUT' && Number.isInteger(step.step_index) && step.step_index >= 0) {
        if (userSlot.has(step.step_index)) { steps[userSlot.get(step.step_index)] = step; continue; }
        userSlot.set(step.step_index, steps.length);
      }
      steps.push(step);
    }
    const rejectedCallPos = collectRejectedToolCallPositions(steps);
    const [humanUserSteps, failedToolSteps] = [[], []];
    steps.forEach((s, idx) => {
      const sIdx = Number.isInteger(s.step_index) && s.step_index >= 0 ? s.step_index : idx;
      if ((s.source === 'USER_EXPLICIT' || s.source === 'USER') && s.type === 'USER_INPUT') {
        const unwrapped = unwrapHandoffUserRequestLines(s.content);
        if (unwrapped && !SYNTHETIC_HEADER_RE.test(unwrapped.trim())) humanUserSteps.push(sIdx);
      } else if (detectStepToolFailure(s)) failedToolSteps.push(sIdx);
    });
    steps.forEach((s, idx) => {
      if (s.type !== 'PLANNER_RESPONSE' || !Array.isArray(s.tool_calls)) return;
      const stepIdx = Number.isInteger(s.step_index) && s.step_index >= 0 ? s.step_index : idx;
      const createdAtMs = s.created_at ? Date.parse(s.created_at) || nowMs : nowMs;
      for (const tc of s.tool_calls) {
        const args = extractAnchorRecordArgs(tc);
        if (!args) continue;
        const callId = typeof tc.id === 'string' && tc.id.trim() ? tc.id.trim().slice(0, 120) : '';
        if (callId && seenCallIds.has(callId)) continue;
        if (!primaryCheck.isPrimary) { rejected.push({ reason: primaryCheck.reason || 'non_primary_chat', stepIdx, callId }); continue; }
        const kind = typeof args.kind === 'string' ? args.kind.trim() : '';
        if (callId && rejectedCallPos.has(callId) && rejectedCallPos.get(callId) >= idx) {
          seenCallIds.add(callId);
          rejected.push({ reason: 'mcp_rejected', kind, stepIdx, callId });
          continue;
        }
        if (!VALID_V4_KIND_SET.has(kind)) { rejected.push({ reason: 'invalid_kind', kind, stepIdx, callId }); continue; }
        if (kind === 'user_veto' && !humanUserSteps.some((uIdx) => uIdx <= stepIdx)) { rejected.push({ reason: 'missing_prior_user_turn', kind, stepIdx, callId }); continue; }
        if (args.scope === 'repo' && kind !== 'verified_dead_end') { rejected.push({ reason: 'invalid_scope_for_kind', kind, stepIdx, callId }); continue; }
        const cand = normalizeV4Item({
          kind, scope: args.scope, source: 'anchor_record', cid, statement: args.statement, detail: args.detail,
          evidenceRef: args.evidence_ref || args.evidenceRef, tried: args.tried, whyFailed: args.why_failed || args.whyFailed,
          reopenIf: args.reopen_if || args.reopenIf, metricOrKey: args.metric_or_key || args.metricOrKey, value: args.value, stepIdx, createdAtMs, callId,
        }, cid, { includeRevisions: false });
        if (!cand) { rejected.push({ reason: 'invalid_or_missing_fields', kind, stepIdx, callId }); continue; }
        if (kind === 'verified_dead_end' && failedToolSteps.some((fsIdx) => fsIdx <= stepIdx)) cand.toolFailureCorroborated = true;
        if (callId) seenCallIds.add(callId);
        rawCandidates.push(cand);
      }
    });
  }

  const items = reduceV4ItemsWithRevisions(rawCandidates, { cid });
  return { ok: true, isPrimary: primaryCheck.isPrimary, primaryReason: primaryCheck.reason, items, rejected, evidenceWatermark: watermark };
}

/* ---------- B2. Passive Deterministic Milestone Extraction (`update_steps`) ---------- */
const MILESTONE_STATUS_RANK = Object.freeze({ pending: 0, active: 1, failed: 2, done: 3 });

function normalizeMilestoneStatus(rawStatus) {
  const s = String(rawStatus || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (s === 'done' || s === 'completed') return 'done';
  if (s === 'in_progress' || s === 'active' || s === 'running') return 'active';
  if (s === 'pending' || s === 'todo' || s === 'not_started') return 'pending';
  if (s === 'failed' || s === 'error') return 'failed';
  return '';
}

function normalizeMilestoneTitleKey(title) {
  return String(title || '').trim().toLowerCase().replace(/\s+/g, ' ').trim();
}

export function normalizePassiveMilestone(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = cleanRedacted(raw.title ?? raw.Title ?? '', 140);
  const status = normalizeMilestoneStatus(raw.status ?? raw.Status);
  if (!title || !status) return null;
  const normTitle = normalizeMilestoneTitleKey(title);
  if (!normTitle) return null;
  return {
    id: `ms:${sha1Short(normTitle)}`,
    title,
    status,
    source: 'update_steps',
    stepIdx: Number.isFinite(Number(raw.stepIdx)) ? Math.max(0, Math.floor(Number(raw.stepIdx))) : 0,
    updatedAtMs: Number(raw.updatedAtMs) > 0 ? Math.floor(Number(raw.updatedAtMs)) : 0,
  };
}

export function mergePassiveMilestones(existingMilestones, incomingMilestones, dismissedIds = [], limit = MAX_PASSIVE_MILESTONES) {
  const dismissedSet = dismissedIds instanceof Set ? dismissedIds : new Set(Array.isArray(dismissedIds) ? dismissedIds : []);
  const cap = Math.max(1, Math.min(12, Math.floor(Number(limit) || MAX_PASSIVE_MILESTONES)));
  const incomingNorm = (Array.isArray(incomingMilestones) ? incomingMilestones : [])
    .map((m) => normalizePassiveMilestone(m))
    .filter((m) => m && !dismissedSet.has(m.id));
  const incomingKeys = new Set(incomingNorm.map((m) => normalizeMilestoneTitleKey(m.title)));
  const hasIncoming = incomingNorm.length > 0;
  const byTitle = new Map();
  const absorb = (arr, isIncoming) => {
    for (let i = 0; i < (Array.isArray(arr) ? arr.length : 0); i += 1) {
      const norm = isIncoming ? arr[i] : normalizePassiveMilestone(arr[i]);
      if (!norm || dismissedSet.has(norm.id)) continue;
      const key = normalizeMilestoneTitleKey(norm.title);
      // Drop superseded non-done ghost steps from replaced older plans once a newer plan is active.
      if (!isIncoming && hasIncoming && !incomingKeys.has(key) && norm.status !== 'done') continue;
      const prev = byTitle.get(key);
      if (!prev) {
        byTitle.set(key, { ms: norm, isIncoming, seq: i });
        continue;
      }
      const stepBetter = norm.stepIdx > prev.ms.stepIdx;
      const stepEqual = norm.stepIdx === prev.ms.stepIdx;
      const tsBetter = stepEqual && norm.updatedAtMs > prev.ms.updatedAtMs;
      const tsEqual = stepEqual && norm.updatedAtMs === prev.ms.updatedAtMs;
      const rankBetter = tsEqual && (MILESTONE_STATUS_RANK[norm.status] ?? 0) > (MILESTONE_STATUS_RANK[prev.ms.status] ?? 0);
      const preferIncoming = tsEqual && (MILESTONE_STATUS_RANK[norm.status] ?? 0) === (MILESTONE_STATUS_RANK[prev.ms.status] ?? 0) && isIncoming;
      if (stepBetter || tsBetter || rankBetter || preferIncoming) {
        byTitle.set(key, { ms: norm, isIncoming, seq: i });
      }
    }
  };
  absorb(existingMilestones, false);
  absorb(incomingNorm, true);

  const entries = [...byTitle.values()];
  if (entries.length <= cap) {
    return entries
      .sort((a, b) => (a.ms.stepIdx - b.ms.stepIdx) || (a.ms.updatedAtMs - b.ms.updatedAtMs) || (a.seq - b.seq) || a.ms.id.localeCompare(b.ms.id))
      .map((e) => e.ms);
  }
  const activeOrFailed = entries.filter((e) => e.ms.status === 'active' || e.ms.status === 'failed')
    .sort((a, b) => (b.ms.stepIdx - a.ms.stepIdx) || (a.seq - b.seq));
  const pending = entries.filter((e) => e.ms.status === 'pending')
    .sort((a, b) => (b.ms.stepIdx - a.ms.stepIdx) || (a.seq - b.seq));
  const done = entries.filter((e) => e.ms.status === 'done')
    .sort((a, b) => (b.ms.stepIdx - a.ms.stepIdx) || (b.ms.updatedAtMs - a.ms.updatedAtMs) || (b.seq - a.seq));
  const picked = [...activeOrFailed, ...pending, ...done].slice(0, cap);
  return picked
    .sort((a, b) => (a.ms.stepIdx - b.ms.stepIdx) || (a.ms.updatedAtMs - b.ms.updatedAtMs) || (a.seq - b.seq) || a.ms.id.localeCompare(b.ms.id))
    .map((e) => e.ms);
}

export function extractPassiveMilestones(cidRaw, paths = {}, opts = {}) {
  const cid = getSafeCid(cidRaw);
  if (!cid) return [];
  const primaryCheck = opts.verifyPrimary === false
    ? { ok: true, isPrimary: true, reason: 'skipped_by_opt' }
    : verifyPrimaryParentChat(cid, { conversationsDir: opts.conversationsDir || paths?.conversationsDir, assumePrimaryForTest: opts.assumePrimaryForTest });
  if (!primaryCheck.isPrimary) return [];

  const tfPath = transcriptPaths(cid, { brainDir: opts.brainDir || paths?.brainDir })?.full || '';
  const { lines } = readBoundedHeadTailLines(tfPath);
  if (lines.length === 0) return [];
  const nowMs = Number(opts.now) > 0 ? Math.floor(Number(opts.now)) : Date.now();
  const byTitle = new Map();
  let planSeq = 0;
  let latestPlanKeys = new Set();

  for (let idx = 0; idx < lines.length; idx += 1) {
    if (!lines[idx].includes('update_steps')) continue;
    const step = parseTranscriptLine(lines[idx]);
    if (!step || step.type !== 'PLANNER_RESPONSE' || !Array.isArray(step.tool_calls)) continue;
    const stepIdx = Number.isInteger(step.step_index) && step.step_index >= 0 ? step.step_index : idx;
    const updatedAtMs = step.created_at ? Date.parse(step.created_at) || nowMs : nowMs;
    for (const tc of step.tool_calls) {
      const name = String(tc?.name || '').trim();
      if (name !== 'update_steps' && !/:update_steps$/i.test(name)) continue;
      const args = parseJsonObj(tc.args ?? tc.arguments);
      const rawSteps = Array.isArray(args?.steps) ? args.steps : Array.isArray(args?.Steps) ? args.Steps : [];
      if (rawSteps.length === 0) continue;
      planSeq += 1;
      const curKeys = new Set();
      rawSteps.forEach((rawSt, orderInPlan) => {
        const ms = normalizePassiveMilestone({
          title: rawSt?.title ?? rawSt?.Title ?? '',
          status: rawSt?.status ?? rawSt?.Status ?? '',
          stepIdx,
          updatedAtMs,
        });
        if (!ms) return;
        const normTitle = normalizeMilestoneTitleKey(ms.title);
        curKeys.add(normTitle);
        byTitle.set(normTitle, { ms, planSeq, orderInPlan });
      });
      if (curKeys.size > 0) latestPlanKeys = curKeys;
    }
  }

  if (byTitle.size === 0) return [];
  const allEntries = [...byTitle.entries()].map(([key, val]) => ({ key, ...val, inLatest: latestPlanKeys.has(key) }));
  const latestActive = allEntries.filter((e) => e.inLatest && (e.ms.status === 'active' || e.ms.status === 'failed'))
    .sort((a, b) => a.orderInPlan - b.orderInPlan);
  const latestPending = allEntries.filter((e) => e.inLatest && e.ms.status === 'pending')
    .sort((a, b) => a.orderInPlan - b.orderInPlan);
  const latestDone = allEntries.filter((e) => e.inLatest && e.ms.status === 'done')
    .sort((a, b) => a.orderInPlan - b.orderInPlan);
  const archivedDone = allEntries.filter((e) => !e.inLatest && e.ms.status === 'done')
    .sort((a, b) => (b.planSeq - a.planSeq) || (b.ms.stepIdx - a.ms.stepIdx) || (b.orderInPlan - a.orderInPlan));

  const picked = [];
  const seen = new Set();
  for (const bucket of [latestActive, latestPending, latestDone, archivedDone]) {
    for (const entry of bucket) {
      if (picked.length >= MAX_PASSIVE_MILESTONES) break;
      if (seen.has(entry.key)) continue;
      seen.add(entry.key);
      picked.push(entry);
    }
    if (picked.length >= MAX_PASSIVE_MILESTONES) break;
  }
  picked.sort((a, b) => (a.planSeq - b.planSeq) || (a.orderInPlan - b.orderInPlan) || a.ms.id.localeCompare(b.ms.id));
  return picked.map((e) => e.ms);
}

/* ---------- C. Local Active-Worktree Static Rule Dedup ---------- */
function collectRegexSet(text, re, groupIdx = 0) {
  const out = new Set();
  const s = String(text || '');
  re.lastIndex = 0;
  for (let m = re.exec(s); m !== null; m = re.exec(s)) if (m[groupIdx]) out.add(m[groupIdx].replace(/\s+/g, '').toLowerCase());
  return out;
}

function analyzeClause(rawText) {
  const text = String(rawText || '').replace(/^\s*(?:[#>*+-]+|\d+\.)\s*/, '').replace(/[*`]/g, '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  return {
    text, lower: text.toLowerCase(), tokens: computeTextTokenSet(text), prohibitive: PROHIBITIVE_RE.test(text),
    numbers: collectRegexSet(text, NUMBER_RE, 1), qualifiers: collectRegexSet(text, QUALIFIER_RE, 0),
  };
}

function splitTextIntoClauses(rawContent) {
  const clauses = [];
  const seen = new Set();
  const push = (str) => { const c = analyzeClause(str); if (c && c.tokens.size >= 2 && !seen.has(c.lower)) { seen.add(c.lower); clauses.push(c); } };
  for (const rawLine of String(rawContent || '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('```') || /^<!--/.test(trimmed)) continue;
    push(trimmed);
    const subParts = trimmed.split(/[；;。]+/);
    if (subParts.length > 1) subParts.forEach(push);
  }
  return clauses;
}

export function loadActiveWorktreeRuleClauses(worktreeRoot) {
  if (!worktreeRoot || typeof worktreeRoot !== 'string') return [];
  const clauses = [];
  for (const name of ['AGENTS.md', 'GEMINI.md']) {
    const filePath = path.join(worktreeRoot, name);
    let fd = null;
    try {
      const st = fs.statSync(filePath, { throwIfNoEntry: false });
      if (!st || !st.isFile() || st.size <= 0) continue;
      fd = fs.openSync(filePath, 'r');
      const buf = Buffer.allocUnsafe(Math.min(st.size, MAX_STATIC_RULE_BYTES));
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      if (n > 0) clauses.push(...splitTextIntoClauses(buf.subarray(0, n).toString('utf8')));
    } catch {} finally { if (fd !== null) { try { fs.closeSync(fd); } catch {} } }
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

function clauseContainsTerm(clauseLower, rawNeedle) {
  const needle = String(rawNeedle || '').trim().toLowerCase();
  if (!needle) return false;
  if (/^[a-z0-9_.-]+$/i.test(needle)) {
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?:^|[^a-z0-9_])${escaped}(?:$|[^a-z0-9_])`, 'i').test(clauseLower)) return true;
  } else if (clauseLower.includes(needle)) {
    return true;
  }
  const compactNeedle = needle.replace(/\s+/g, '');
  if (/^[<>]=?/.test(compactNeedle) && clauseLower.replace(/\s+/g, '').includes(compactNeedle)) return true;
  return false;
}

export function isCoveredByStaticRules(item, ruleClauses) {
  if (!Array.isArray(ruleClauses) || ruleClauses.length === 0) return false;
  const isObj = Boolean(item && typeof item === 'object');
  const kind = isObj && typeof item.kind === 'string' ? item.kind.trim() : '';
  const itemInfo = analyzeClause(typeof item === 'string' ? item : item?.statement || item?.text || item?.rule || '');
  const triedInfo = isObj && item.tried ? analyzeClause(item.tried) : null;
  const whyInfo = isObj && (item.whyFailed || item.why_failed) ? analyzeClause(item.whyFailed || item.why_failed) : null;
  const mk = isObj ? String(item.metricOrKey || item.metric_or_key || '').trim() : '';
  const val = isObj ? String(item.value || '').trim() : '';
  const quantInfo = mk && val ? analyzeClause(`${mk} ${val}`) : null;
  if (!itemInfo && !triedInfo && !quantInfo) return false;

  for (const rawClause of ruleClauses) {
    const clause = rawClause && typeof rawClause === 'object' && rawClause.tokens instanceof Set ? rawClause : analyzeClause(rawClause);
    if (!clause || clause.tokens.size === 0) continue;

    if (itemInfo && itemInfo.tokens.size > 0) {
      const samePolarity = itemInfo.prohibitive === clause.prohibitive || (kind === 'verified_dead_end' && clause.prohibitive);
      if (
        samePolarity &&
        itemInfo.numbers.size === clause.numbers.size && hasAll(clause.numbers, itemInfo.numbers) &&
        itemInfo.qualifiers.size === clause.qualifiers.size && hasAll(clause.qualifiers, itemInfo.qualifiers)
      ) {
        if (itemInfo.lower === clause.lower) return true;
        if (itemInfo.tokens.size >= 2) {
          const { jaccard, containment } = tokenOverlapMetrics(itemInfo.tokens, clause.tokens);
          if (jaccard >= 0.58 || containment >= 0.7) return true;
        }
      }
    }

    // Substantive quant_anchor coverage: metricOrKey + value in the same clause with matching polarity & qualifiers
    if (mk && val && quantInfo && clauseContainsTerm(clause.lower, mk) && clauseContainsTerm(clause.lower, val)) {
      const refInfo = itemInfo || quantInfo;
      if (
        refInfo.prohibitive === clause.prohibitive &&
        refInfo.qualifiers.size === clause.qualifiers.size && hasAll(clause.qualifiers, refInfo.qualifiers) &&
        hasAll(clause.numbers, quantInfo.numbers)
      ) {
        return true;
      }
    }

    // Substantive verified_dead_end coverage: tried + (prohibitive warning or whyFailed overlap) in same rule clause
    if (kind === 'verified_dead_end' && triedInfo && triedInfo.tokens.size >= 2) {
      const refQuals = itemInfo?.qualifiers || triedInfo.qualifiers;
      if (
        refQuals.size === clause.qualifiers.size && hasAll(clause.qualifiers, refQuals) &&
        hasAll(clause.numbers, triedInfo.numbers)
      ) {
        const { jaccard: tJac, containment: tCont } = tokenOverlapMetrics(triedInfo.tokens, clause.tokens);
        if (tCont >= 0.7 || tJac >= 0.58) {
          const whyCovered = Boolean(whyInfo && whyInfo.tokens.size >= 2 && tokenOverlapMetrics(whyInfo.tokens, clause.tokens).containment >= 0.5);
          if (clause.prohibitive || whyCovered) return true;
        }
      }
    }
  }
  return false;
}

export function filterAgainstActiveWorktreeRules(items, worktreeRoot) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0 || !worktreeRoot) return list;
  const clauses = loadActiveWorktreeRuleClauses(worktreeRoot);
  return clauses.length === 0 ? list : list.filter((it) => !isCoveredByStaticRules(it, clauses));
}

/* ---------- D. Completed-Checkpoint Diff & Re-Anchor Publisher ---------- */
export function readLatestCompletedCheckpoint(cidRaw, paths = {}, opts = {}) {
  const cid = getSafeCid(cidRaw);
  if (typeof opts.checkpointText === 'string') {
    const text = opts.checkpointText.trim();
    const idx = Number.isFinite(Number(opts.completedCheckpointIdx)) ? Number(opts.completedCheckpointIdx) : 0;
    return {
      completedCheckpointIdx: idx,
      completedCount: Number.isFinite(Number(opts.completedCount)) ? Number(opts.completedCount) : idx > 0 ? 1 : 0,
      checkpointText: text,
      checkpointDigest: text ? sha1Short(text) : '',
    };
  }
  if (!cid) return { completedCheckpointIdx: 0, completedCount: 0, checkpointText: '', checkpointDigest: '' };
  let sqlIdx = 0;
  let sqlCount = 0;
  let sqlText = '';
  const convDir = opts.conversationsDir || paths?.conversationsDir || '';
  if (convDir) {
    const q = withReadOnlySqlite(path.join(convDir, `${cid}.db`), (db) => {
      const cntRow = db.prepare('SELECT COUNT(*) AS cnt FROM steps WHERE step_type = 23 AND status = 3').get();
      let row = null;
      try { row = db.prepare('SELECT idx, step_payload FROM steps WHERE step_type = 23 AND status = 3 ORDER BY idx DESC LIMIT 1').get(); }
      catch { row = db.prepare('SELECT idx FROM steps WHERE step_type = 23 AND status = 3 ORDER BY idx DESC LIMIT 1').get(); }
      return { row, cnt: Math.max(0, Math.trunc(Number(cntRow?.cnt || 0))) };
    });
    if (q.ok && q.value) {
      sqlCount = q.value.cnt;
      const row = q.value.row;
      if (row && Number.isFinite(Number(row.idx))) {
        sqlIdx = Number(row.idx);
        const rawP = row.step_payload;
        if (rawP instanceof Uint8Array || Buffer.isBuffer(rawP)) sqlText = Buffer.from(rawP).toString('utf8').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]+/g, ' ').trim();
        else if (typeof rawP === 'string') sqlText = rawP.trim();
      }
    }
  }
  let matchedCp = null;
  let latestCp = null;
  const txCpIdxs = new Set();
  const { lines } = readBoundedHeadTailLines(transcriptPaths(cid, { brainDir: opts.brainDir || paths?.brainDir })?.full || '');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].includes('"CHECKPOINT"')) continue;
    const step = parseTranscriptLine(lines[i]);
    if (step?.type !== 'CHECKPOINT' || typeof step.content !== 'string' || !step.content.trim()) continue;
    const entry = { idx: Number.isInteger(step.step_index) ? step.step_index : 0, text: step.content.trim() };
    if (entry.idx > 0) txCpIdxs.add(entry.idx);
    if (!latestCp) latestCp = entry;
    if (!matchedCp && sqlIdx > 0 && entry.idx <= sqlIdx) matchedCp = entry;
  }
  const txCp = matchedCp || latestCp;
  const checkpointText = txCp?.text || sqlText || '';
  const completedCheckpointIdx = sqlIdx > 0 ? sqlIdx : txCp?.idx || 0;
  const completedCount = sqlCount > 0 ? sqlCount : txCpIdxs.size > 0 ? txCpIdxs.size : completedCheckpointIdx > 0 ? 1 : 0;
  return { completedCheckpointIdx, completedCount, checkpointText, checkpointDigest: checkpointText ? sha1Short(checkpointText) : '' };
}

const CONJUNCTIVE_SPLIT_RE = /[,，]+|\s+(?:and|but)\s+|(?:并且|但是|同时)/i;

function quantPolarityMatchesClause(clause, itemInfo, metricOrKey, value) {
  if (itemInfo.prohibitive === clause.prohibitive) return true;
  const parts = clause.text.split(CONJUNCTIVE_SPLIT_RE);
  return parts.length > 1 && parts.some((p) => {
    const low = p.toLowerCase();
    return clauseContainsTerm(low, metricOrKey) && clauseContainsTerm(low, value) && PROHIBITIVE_RE.test(p) === itemInfo.prohibitive;
  });
}

function isItemCoveredByCheckpoint(item, baseClauses, allClauses) {
  if (baseClauses.length === 0) return false;
  const combined = item.kind === 'quant_anchor' ? `${item.metricOrKey || ''} ${item.value || ''} ${item.statement || ''}`
    : item.kind === 'verified_dead_end' ? `${item.statement || ''} ${item.tried || ''}` : item.statement || '';
  const itemInfo = analyzeClause(combined);
  if (!itemInfo || itemInfo.tokens.size === 0) return false;
  if (item.kind === 'quant_anchor') {
    if (!item.metricOrKey || !item.value) return false;
    for (const clause of baseClauses) {
      if (!hasAll(clause.numbers, itemInfo.numbers)) continue;
      if (clauseContainsTerm(clause.lower, item.metricOrKey) && clauseContainsTerm(clause.lower, item.value) &&
        quantPolarityMatchesClause(clause, itemInfo, item.metricOrKey, item.value)) return true;
    }
    return false;
  }
  const targets = new Set();
  for (const m of `${item.statement || ''} ${item.tried || ''}`.matchAll(/\b[A-Za-z][A-Za-z0-9_.-]{1,32}\b/g)) {
    const tok = m[0].toLowerCase();
    if ((/\d|[_.-]/.test(tok) || tok.length >= 6) && !GENERIC_TOKENS.has(tok)) targets.add(tok);
  }
  const targetArr = [...targets];
  for (const clause of allClauses) {
    if (itemInfo.prohibitive !== clause.prohibitive || !hasAll(clause.numbers, itemInfo.numbers)) continue;
    const { jaccard, containment } = tokenOverlapMetrics(itemInfo.tokens, clause.tokens);
    if (itemInfo.tokens.size >= 2 && (containment >= 0.65 || jaccard >= 0.55)) return true;
    if (targetArr.length > 0 && targetArr.every((t) => clause.lower.includes(t)) && containment >= 0.3) return true;
  }
  return false;
}

function formatReanchorBullet(item) {
  if (item.kind === 'verified_dead_end') {
    const reopen = item.reopenIf ? ` [reopen if: ${item.reopenIf}]` : '';
    return `- [dead_end] ${item.statement} (tried: ${item.tried}; failed: ${item.whyFailed})${reopen} [${item.evidenceRef}]`;
  }
  if (item.kind === 'quant_anchor') return `- [quant] ${item.metricOrKey}=${item.value} — ${item.statement} [${item.evidenceRef}]`;
  return `- [veto] ${item.statement} [${item.evidenceRef}]`;
}

function stripRevisionHistoryForPacket(item) {
  if (!item || typeof item !== 'object') return item;
  const { previousRevisions: _pr, supersededIds: _si, ...clean } = item;
  return clean;
}

export function diffItemsAgainstCheckpoint(items, checkpointText = '') {
  const active = (Array.isArray(items) ? items : [])
    .filter((it) => it && VALID_V4_KIND_SET.has(it.kind) && !it.dismissed && !it.resolved)
    .map(stripRevisionHistoryForPacket);
  const cpStr = String(checkpointText || '').trim();
  const baseClauses = cpStr ? splitTextIntoClauses(cpStr) : [];
  const allClauses = [...baseClauses];
  const cpLines = cpStr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = 0; i < cpLines.length - 1; i += 1) { const m = analyzeClause(`${cpLines[i]} ${cpLines[i + 1]}`); if (m && m.tokens.size >= 2) allClauses.push(m); }
  const [coveredIds, omitted] = [[], []];
  for (const it of active) (cpStr && isItemCoveredByCheckpoint(it, baseClauses, allClauses) ? coveredIds.push(it.id) : omitted.push(it));
  omitted.sort((a, b) => ((KIND_PRIORITY[a.kind] ?? 9) - (KIND_PRIORITY[b.kind] ?? 9)) || ((Number(b.stepIdx) || 0) - (Number(a.stepIdx) || 0)) || ((Number(b.createdAtMs) || 0) - (Number(a.createdAtMs) || 0)));
  const selected = [];
  let totalChars = 0;
  for (const it of omitted) {
    if (selected.length >= MAX_REANCHOR_ITEMS) break;
    const bullet = formatReanchorBullet(it);
    const nextChars = (selected.length === 0 ? REANCHOR_OVERHEAD : totalChars) + bullet.length + 1;
    if (nextChars <= MAX_REANCHOR_CHARS) { selected.push(it); totalChars = nextChars; }
    else if (selected.length === 0) {
      selected.push({ ...it, statement: it.statement.slice(0, Math.max(80, MAX_REANCHOR_CHARS - REANCHOR_OVERHEAD - 40)) });
      totalChars = MAX_REANCHOR_CHARS;
      break;
    }
  }
  return { items: selected, coveredIds, tokenEstimate: selected.length > 0 ? Math.min(MAX_REANCHOR_TOKENS, Math.ceil(totalChars / 3)) : 0, totalChars };
}

export const getReanchorPacketFilePath = (cidRaw, stateDir) => v4SubPath(stateDir, 'reanchor', getSafeCid(cidRaw));

export function publishPostCompactionReanchorPacket(cidRaw, doc, paths = {}, opts = {}) {
  const cid = getSafeCid(cidRaw);
  if (!cid || !paths?.stateDir) return null;
  const dismissedSet = new Set(Array.isArray(doc?.dismissedIds) ? doc.dismissedIds : []);
  const resolvedSet = new Set(Array.isArray(doc?.resolvedIds) ? doc.resolvedIds : []);
  const rawItems = Array.isArray(opts.activeItems) ? opts.activeItems : Array.isArray(doc?.v4Items) ? doc.v4Items : [];
  const rawWt = typeof opts.verifiedWorktree === 'string' && opts.verifiedWorktree.trim()
    ? opts.verifiedWorktree.trim()
    : typeof doc?.worktreePath === 'string' && doc.worktreePath.trim()
      ? doc.worktreePath.trim()
      : '';
  const verifiedWorktree = normalizeWorktreePathForStorage(rawWt);
  const gitDiscovered = rawWt ? findGitRootsNoSpawn(rawWt) : null;
  const verifiedRepoRoot = gitDiscovered?.mainRoot ? normalizeWorktreePathForStorage(gitDiscovered.mainRoot) : '';
  const filteredActive = filterAgainstActiveWorktreeRules(
    rawItems
      .map((it) => normalizeV4Item(it, cid, { includeRevisions: false }))
      .filter((it) => it && it.id && !dismissedSet.has(it.id) && !resolvedSet.has(it.id))
      .map(stripRevisionHistoryForPacket),
    verifiedWorktree
  );
  const activeItems = [...filteredActive]
    .sort((a, b) => ((KIND_PRIORITY[a.kind] ?? 9) - (KIND_PRIORITY[b.kind] ?? 9)) || ((Number(b.stepIdx) || 0) - (Number(a.stepIdx) || 0)) || ((Number(b.createdAtMs) || 0) - (Number(a.createdAtMs) || 0)))
    .slice(0, 12);
  const cp = readLatestCompletedCheckpoint(cid, paths, opts);
  const diffed = diffItemsAgainstCheckpoint(filteredActive, cp.checkpointText);
  const charterVersion = Number(doc?.version) || 0;
  const packet = {
    schema: 4, cid, verifiedWorktree, verifiedRepoRoot,
    charterStorageKey: typeof doc?.storageKey === 'string' ? doc.storageKey : '',
    charterVersion,
    completedCheckpointIdx: cp.completedCheckpointIdx, ...(cp.completedCount > 0 ? { compactionCount: cp.completedCount } : {}),
    checkpointDigest: cp.checkpointDigest, evidenceWatermark: String(opts.evidenceWatermark || ''),
    memoryVersion: charterVersion, tokenEstimate: diffed.tokenEstimate, items: diffed.items, activeItems,
    publishedAtMs: Number(opts.now) > 0 ? Math.floor(Number(opts.now)) : Date.now(),
  };
  const filePath = getReanchorPacketFilePath(cid, paths.stateDir);
  const existing = readJsonOrFallback(filePath, null);
  const stripTs = (obj) => (obj && typeof obj === 'object' ? JSON.stringify({ ...obj, publishedAtMs: 0 }) : '');
  if (opts.forcePublish === true || !existing || stripTs(existing) !== stripTs(packet)) { try { writeJsonAtomicSafe(filePath, packet); } catch {} }
  return packet;
}

/* ---------- E. Escort Receipts Reader ---------- */
export const getEscortReceiptsFilePath = (cidRaw, stateDir) => v4SubPath(stateDir, 'receipts', getSafeCid(cidRaw));

export function hasV4ArtifactForCid(cidRaw, paths = {}) {
  const cid = getSafeCid(cidRaw);
  if (!cid || !paths?.stateDir) return false;
  if (['receipts', 'reanchor', 'escort'].some((sub) => fs.existsSync(v4SubPath(paths.stateDir, sub, cid)))) return true;
  try {
    const v4Dir = path.join(paths.stateDir, LINEAGE_V4_DIR_NAME);
    if (fs.existsSync(v4Dir)) {
      const prefix = `${cid}--`;
      for (const ent of fs.readdirSync(v4Dir, { withFileTypes: true })) {
        if (ent.isFile() && ent.name.startsWith(prefix) && ent.name.endsWith('.json')) return true;
      }
    }
  } catch {}
  return false;
}

function isInjectedReceiptEvent(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return false;
  const t = String(e.type || '').trim();
  const k = String(e.kind || '').trim();
  return t === 'reanchor_injected' || t === 'escort_injected' || k === 'post_compaction' || k === 'repo_escort';
}

function enrichReceiptWithPacketItems(cid, stateDir, receipt) {
  if (!receipt || Array.isArray(receipt.items) || !stateDir) return receipt;
  const isEscort = receipt.type === 'escort_injected' || receipt.kind === 'repo_escort';
  const maxItems = Number(receipt.itemCount ?? receipt.count ?? 0) || (isEscort ? MAX_ESCORT_ITEMS : MAX_REANCHOR_ITEMS);
  if (receipt.type === 'reanchor_injected' || receipt.kind === 'post_compaction') {
    const pkt = readJsonOrFallback(getReanchorPacketFilePath(cid, stateDir), null);
    if (pkt?.schema === 4 && Array.isArray(pkt.items) && (!receipt.completedCheckpointIdx || Number(pkt.completedCheckpointIdx) === Number(receipt.completedCheckpointIdx))) {
      return { ...receipt, items: pkt.items.slice(0, maxItems) };
    }
  } else if (isEscort) {
    const esc = readJsonOrFallback(v4SubPath(stateDir, 'escort', cid), null);
    if (esc?.schema === 4 && Array.isArray(esc.items) && (!receipt.escortRevision || Number(esc.escortRevision) === Number(receipt.escortRevision))) {
      return { ...receipt, items: esc.items.slice(0, maxItems) };
    }
  }
  return receipt;
}

export function readEscortReceipts(cidRaw, paths = {}) {
  const empty = { latestReceipt: null, receipts: [], stats: { total: 0, injected: 0, escortInjected: 0, abstained: 0, skippedMissed: 0, nudgeInjected: 0, tokensInjected: 0 } };
  const cid = getSafeCid(cidRaw);
  const filePath = getEscortReceiptsFilePath(cid, paths?.stateDir);
  if (!filePath || !fs.existsSync(filePath)) return empty;
  const raw = readJsonOrFallback(filePath, null);
  if (!raw || typeof raw !== 'object') return empty;
  const events = (Array.isArray(raw) ? raw : Array.isArray(raw.events) ? raw.events : Array.isArray(raw.receipts) ? raw.receipts : []).filter((e) => e && typeof e === 'object');
  const injectedEvents = events.filter(isInjectedReceiptEvent);
  const latestRaw = injectedEvents[injectedEvents.length - 1] || (isInjectedReceiptEvent(raw.latestReceipt) ? raw.latestReceipt : null);
  const latestReceipt = latestRaw ? enrichReceiptWithPacketItems(cid, paths.stateDir, latestRaw) : null;
  const computed = {
    total: events.length,
    injected: events.filter((e) => e.type === 'reanchor_injected' || e.kind === 'post_compaction' || (e.action || e.outcome || e.status) === 'injected').length,
    escortInjected: events.filter((e) => e.type === 'escort_injected' || e.kind === 'repo_escort').length,
    abstained: events.filter((e) => e.type === 'reanchor_abstained' || (e.action || e.outcome || e.status) === 'abstained').length,
    skippedMissed: events.filter((e) => e.type === 'reanchor_missed').length,
    nudgeInjected: events.filter((e) => e.type === 'capture_nudge').length,
    tokensInjected: injectedEvents.reduce((acc, e) => acc + (Number(e.tokensInjected ?? e.tokenEstimate ?? (Number(e.charCount) > 0 ? Math.ceil(Number(e.charCount) / 3) : 0)) || 0), 0),
  };
  return {
    latestReceipt,
    receipts: injectedEvents.slice(-5).map((e) => enrichReceiptWithPacketItems(cid, paths.stateDir, e)),
    stats: raw.stats && typeof raw.stats === 'object' && !Array.isArray(raw.stats) ? { ...computed, ...raw.stats } : computed,
  };
}

/* ---------- F. Stage 2 — 72h `git-common-dir` Repo Pitfall Radar ---------- */
export function resolveCanonicalRepoKey(repoRoot) {
  const rawPath = repoRoot && typeof repoRoot === 'object' ? repoRoot.mainRoot || repoRoot.topLevel || '' : typeof repoRoot === 'string' ? repoRoot.trim() : '';
  if (!rawPath) return { mainRoot: '', repoHash: '' };
  const roots = findGitRootsNoSpawn(rawPath) || resolveGitWorktreeRootFromPath(rawPath);
  const normMain = normalizeWorktreePathForStorage(roots?.mainRoot || rawPath);
  return { mainRoot: normMain, repoHash: normMain ? sha1Short(normMain) : '' };
}

function normalizeDismissedStatementsMap(rawMap, maxEntries = 24) {
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return {};
  const entries = [];
  for (const [k, v] of Object.entries(rawMap)) {
    const id = typeof k === 'string' ? k.trim().slice(0, 120) : '';
    const stmt = cleanRedacted(v, 240);
    if (id && stmt && !id.startsWith('ms:')) entries.push([id, stmt]);
  }
  return Object.fromEntries(entries.slice(-maxEntries));
}

function loadPrunedRepoPitfalls(filePath, repoRoot, nowMs) {
  const raw = readJsonOrFallback(filePath, null);
  const existed = Boolean(raw && typeof raw === 'object' && raw.schema === 4);
  const dismissedIds = existed && Array.isArray(raw.dismissedIds) ? [...new Set(raw.dismissedIds.map((x) => String(x || '').trim()).filter(Boolean))].slice(-MAX_DISMISSED) : [];
  const dismissedStatements = existed ? normalizeDismissedStatementsMap(raw.dismissedStatements) : {};
  const dismissedSet = new Set(dismissedIds);
  const rawItems = existed && Array.isArray(raw.items) ? raw.items : [];
  const live = [];
  let pruned = 0;
  for (const it of rawItems) {
    if (!it || typeof it !== 'object' || !it.id || dismissedSet.has(it.id) || nowMs > Number(it.expiresAtMs || 0)) pruned += 1;
    else live.push(it);
  }
  return { existed, repoRoot: existed && typeof raw.repoRoot === 'string' && raw.repoRoot ? raw.repoRoot : repoRoot, live, rawItems, dismissedIds, dismissedStatements, dismissedSet, pruned };
}

export function readRepoPitfallsSnapshotReadOnly(repoRoot, paths = {}, { now = Date.now() } = {}) {
  const { mainRoot, repoHash } = resolveCanonicalRepoKey(repoRoot);
  if (!repoHash || !paths?.stateDir) return { mainRoot: '', repoHash: '', items: [], rawItems: [], dismissedIds: [], dismissedStatements: {} };
  const filePath = v4SubPath(paths.stateDir, 'repo-pitfalls', repoHash);
  if (!fs.existsSync(filePath)) return { mainRoot, repoHash, items: [], rawItems: [], dismissedIds: [], dismissedStatements: {} };
  const nowMs = Number(now) > 0 ? Math.floor(Number(now)) : Date.now();
  const state = loadPrunedRepoPitfalls(filePath, mainRoot, nowMs);
  return {
    mainRoot: state.repoRoot || mainRoot,
    repoHash,
    items: state.live,
    rawItems: state.rawItems,
    dismissedIds: state.dismissedIds,
    dismissedStatements: state.dismissedStatements,
  };
}

export function syncRepoPitfalls(repoRoot, cidRaw, verifiedItems, paths = {}, opts = {}) {
  const cid = getSafeCid(cidRaw);
  const { mainRoot, repoHash } = resolveCanonicalRepoKey(repoRoot);
  if (!repoHash || !paths?.stateDir) return { ok: false, repoHash: '', added: 0, activeCount: 0 };
  const now = Number(opts.now) > 0 ? Math.floor(Number(opts.now)) : Date.now();
  const filePath = v4SubPath(paths.stateDir, 'repo-pitfalls', repoHash);
  const state = loadPrunedRepoPitfalls(filePath, mainRoot, now);
  const byId = new Map(state.live.map((it, i) => [it.id, i]));
  const bySig = new Map(state.live.map((it, i) => [`${String(it.statement || '').toLowerCase()}|${String(it.tried || '').toLowerCase()}`, i]));
  let added = 0;
  let changed = state.pruned > 0;
  for (const raw of Array.isArray(verifiedItems) ? verifiedItems : []) {
    if (!raw || raw.kind !== 'verified_dead_end' || raw.scope !== 'repo') continue;
    const norm = normalizeV4Item(raw, cid, { includeRevisions: false });
    if (!norm || state.dismissedSet.has(norm.id)) continue;
    const createdAtMs = norm.createdAtMs > 0 ? norm.createdAtMs : now;
    const expiresAtMs = createdAtMs + REPO_PITFALL_TTL_MS;
    if (now > expiresAtMs) continue;
    const entry = {
      id: norm.id, kind: 'verified_dead_end', scope: 'repo', cid: norm.cid || cid,
      statement: norm.statement, ...(norm.detail ? { detail: norm.detail } : {}),
      tried: norm.tried, whyFailed: norm.whyFailed,
      ...(norm.reopenIf ? { reopenIf: norm.reopenIf } : {}), evidenceRef: norm.evidenceRef, createdAtMs, expiresAtMs,
    };
    const sig = `${entry.statement.toLowerCase()}|${entry.tried.toLowerCase()}`;
    const idx = byId.has(entry.id) ? byId.get(entry.id) : bySig.get(sig);
    if (idx !== undefined) { if (entry.expiresAtMs > Number(state.live[idx].expiresAtMs || 0)) { state.live[idx] = entry; changed = true; } }
    else { byId.set(entry.id, state.live.length); bySig.set(sig, state.live.length); state.live.push(entry); added += 1; changed = true; }
  }
  const nextItems = state.live.sort((a, b) => (Number(b.createdAtMs) || 0) - (Number(a.createdAtMs) || 0)).slice(0, MAX_REPO_PITFALLS);
  const persistDoc = {
    schema: 4, repoRoot: mainRoot, items: nextItems, dismissedIds: state.dismissedIds,
    ...(Object.keys(state.dismissedStatements).length > 0 ? { dismissedStatements: state.dismissedStatements } : {}),
  };
  if (changed || (!state.existed && nextItems.length > 0)) { try { writeJsonAtomicSafe(filePath, persistDoc); } catch {} }
  return { ok: true, repoHash, repoRoot: mainRoot, added, pruned: state.pruned, activeCount: nextItems.length };
}

export function listActiveRepoPitfalls(repoRoot, paths = {}, { excludeCid = '', now = Date.now(), limit = 5, readOnly = false } = {}) {
  const { mainRoot, repoHash } = resolveCanonicalRepoKey(repoRoot);
  if (!repoHash || !paths?.stateDir) return [];
  const filePath = v4SubPath(paths.stateDir, 'repo-pitfalls', repoHash);
  if (!fs.existsSync(filePath)) return [];
  const nowMs = Number(now) > 0 ? Math.floor(Number(now)) : Date.now();
  const state = loadPrunedRepoPitfalls(filePath, mainRoot, nowMs);
  if (!readOnly && state.pruned > 0) {
    const persistDoc = {
      schema: 4, repoRoot: mainRoot, items: state.live, dismissedIds: state.dismissedIds,
      ...(Object.keys(state.dismissedStatements).length > 0 ? { dismissedStatements: state.dismissedStatements } : {}),
    };
    try { writeJsonAtomicSafe(filePath, persistDoc); } catch {}
  }
  const safeExclude = getSafeCid(excludeCid);
  const escortedIds = new Set();
  if (safeExclude && state.live.length > 0) {
    const escDoc = readJsonOrFallback(v4SubPath(paths.stateDir, 'escort', safeExclude), null);
    if (escDoc?.schema === 4 && Array.isArray(escDoc.items)) {
      for (const it of escDoc.items) if (it?.id) escortedIds.add(String(it.id));
    }
  }
  return state.live
    .filter((it) => !safeExclude || it.cid !== safeExclude)
    .sort((a, b) => (Number(b.createdAtMs) || 0) - (Number(a.createdAtMs) || 0))
    .slice(0, Math.max(1, Math.min(24, Number(limit) || 5)))
    .map((it) => ({
      ...it,
      escorted: escortedIds.has(it.id),
      ageHours: Math.max(0, Math.round(((nowMs - (Number(it.createdAtMs) || nowMs)) / 3600_000) * 10) / 10),
    }));
}

export function dismissRepoPitfall(repoRoot, idRaw, paths = {}, opts = {}) {
  const id = typeof idRaw === 'string' ? idRaw.trim().slice(0, 120) : '';
  if (!id) return { ok: false, error: 'missing_pitfall_id' };
  const { mainRoot, repoHash } = resolveCanonicalRepoKey(repoRoot);
  if (!repoHash || !paths?.stateDir) return { ok: false, error: 'missing_repo_root' };
  const filePath = v4SubPath(paths.stateDir, 'repo-pitfalls', repoHash);
  const state = loadPrunedRepoPitfalls(filePath, mainRoot, Number(opts.now) > 0 ? Math.floor(Number(opts.now)) : Date.now());
  const dismissedIds = state.dismissedIds.includes(id) ? state.dismissedIds : [...state.dismissedIds, id].slice(-MAX_DISMISSED);
  const matched = state.live.find((it) => it.id === id) || state.rawItems.find((it) => it && it.id === id);
  const nextDismissedStatements = { ...state.dismissedStatements };
  if (matched?.statement) nextDismissedStatements[id] = cleanRedacted(matched.statement, 240);
  const dismissedStatements = normalizeDismissedStatementsMap(nextDismissedStatements);
  const nextItems = state.live.filter((it) => it.id !== id);
  const persistDoc = {
    schema: 4, repoRoot: mainRoot, items: nextItems, dismissedIds,
    ...(Object.keys(dismissedStatements).length > 0 ? { dismissedStatements } : {}),
  };
  try { writeJsonAtomicSafe(filePath, persistDoc); }
  catch (err) { return { ok: false, error: String(err?.message || err).slice(0, 120) }; }
  return { ok: true, repoHash, id, remainingCount: nextItems.length };
}

export function escortRepoPitfallsForChat(cidRaw, repoRoot, ids, paths = {}, opts = {}) {
  const cid = getSafeCid(cidRaw);
  if (!cid || !paths?.stateDir) return { ok: false, error: 'invalid_escort_context' };
  const { mainRoot, repoHash } = resolveCanonicalRepoKey(repoRoot);
  if (!repoHash) return { ok: false, error: 'missing_repo_root' };
  const now = Number(opts.now) > 0 ? Math.floor(Number(opts.now)) : Date.now();
  const active = listActiveRepoPitfalls(repoRoot, paths, { excludeCid: cid, now, limit: 24 });
  const pitState = loadPrunedRepoPitfalls(v4SubPath(paths.stateDir, 'repo-pitfalls', repoHash), mainRoot, now);
  const selected = Array.isArray(ids) && ids.length > 0
    ? [...new Set(ids.map((x) => String(x || '').trim()))].map((id) => active.find((it) => it.id === id)).filter(Boolean).slice(0, MAX_ESCORT_ITEMS)
    : active.slice(0, MAX_ESCORT_ITEMS);
  const escortFile = v4SubPath(paths.stateDir, 'escort', cid);
  const existingDoc = readJsonOrFallback(escortFile, null);
  const existingItems = existingDoc?.schema === 4 && Array.isArray(existingDoc.items)
    ? existingDoc.items.filter((it) => it && typeof it === 'object' && it.id && !pitState.dismissedSet.has(it.id) && (!it.expiresAtMs || now <= Number(it.expiresAtMs)))
    : [];
  const mergedById = new Map();
  for (const it of existingItems) mergedById.set(String(it.id), it);
  for (const it of selected) mergedById.set(String(it.id), it);
  const mergedItems = Array.from(mergedById.values()).slice(-MAX_ESCORT_ITEMS);
  const escortRevision = (Number(existingDoc?.escortRevision) || 0) + 1;
  try { writeJsonAtomicSafe(escortFile, { schema: 4, cid, repoRoot: mainRoot, repoHash, escortRevision, items: mergedItems, requestedAtMs: now }); }
  catch (err) { return { ok: false, error: String(err?.message || err).slice(0, 120) }; }
  return { ok: true, escortRevision, count: mergedItems.length, items: mergedItems };
}

/* ---------- Charter Hydration, Sync, Handoff & Opus Diff-Scoped Helpers ---------- */
export function hydrateV4CharterFields(doc, charterFile) {
  if (!doc || typeof doc !== 'object') return doc;
  const raw = charterFile ? readJsonOrFallback(charterFile, null) : null;
  const isV4 = Boolean(raw && typeof raw === 'object' && raw.schema === 4);
  doc.resolvedIds = isV4 && Array.isArray(raw.resolvedIds)
    ? [...new Set(raw.resolvedIds.map((x) => String(x || '').trim().slice(0, 120)).filter(Boolean))].slice(-64)
    : Array.isArray(doc.resolvedIds) ? doc.resolvedIds : [];
  doc.v4Items = reduceV4ItemsWithRevisions(
    isV4 && Array.isArray(raw.v4Items) ? raw.v4Items : Array.isArray(doc.v4Items) ? doc.v4Items : [],
    { cid: doc.cid }
  );
  const rawStep = isV4 ? Number(raw.lastAnchorRecordStepIdx || 0) : Number(doc.lastAnchorRecordStepIdx || 0);
  doc.lastAnchorRecordStepIdx = Number.isFinite(rawStep) && rawStep > 0 ? Math.floor(rawStep) : 0;
  return doc;
}

export function buildWorkspaceTruthFast(gitRoots = null, fallbackTopLevel = '', overrideTruth = null) {
  if (overrideTruth && typeof overrideTruth === 'object') return overrideTruth;
  const topLevel = String(gitRoots?.topLevel || fallbackTopLevel || '').trim();
  const repoRoot = String(gitRoots?.mainRoot || topLevel || '').trim();
  if (!topLevel && !repoRoot) return null;
  let branch = '';
  let headSha = '';
  try {
    const dotGit = topLevel ? path.join(topLevel, '.git') : '';
    if (dotGit && fs.existsSync(dotGit)) {
      const st = fs.statSync(dotGit);
      let gitDir = st.isDirectory() ? dotGit : '';
      if (!gitDir && st.isFile()) {
        const m = fs.readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+)$/im);
        if (m?.[1]) gitDir = path.resolve(topLevel, m[1].trim());
      }
      if (gitDir && fs.existsSync(path.join(gitDir, 'HEAD'))) {
        const headRaw = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
        const refM = headRaw.match(/^ref:\s*refs\/heads\/(.+)$/);
        if (refM?.[1]) branch = cleanRedacted(refM[1], 80);
        else if (/^[0-9a-f]{7,40}$/i.test(headRaw)) headSha = headRaw.slice(0, 8);
      }
    }
  } catch {}
  return {
    topLevel,
    repoRoot,
    branch,
    branchStatus: branch ? 'ok' : '',
    headSha,
    isWorktree: Boolean(gitRoots?.isLinkedWorktree || (repoRoot && topLevel && normalizeWorktreePathForStorage(repoRoot) !== normalizeWorktreePathForStorage(topLevel))),
  };
}

export function syncV4AnchorsForCharter(cidRaw, doc, paths = {}, { gitRoots = null, activeSubWorktree = null, worktreePath = '', persist = true, opts = {} } = {}) {
  const cid = getSafeCid(cidRaw);
  if (!cid || !doc || !paths?.stateDir) return { dirty: false, activeItems: [], evidenceWatermark: '', verifiedWorktree: '', repoRoot: '' };
  if (!Array.isArray(doc.v4Items)) doc.v4Items = [];
  if (!Array.isArray(doc.resolvedIds)) doc.resolvedIds = [];
  const blocked = new Set([...(Array.isArray(doc.dismissedIds) ? doc.dismissedIds : []), ...doc.resolvedIds]);
  const verifiedWorktree = activeSubWorktree?.topLevel || worktreePath || gitRoots?.topLevel || doc.worktreePath || '';
  const repoRoot = activeSubWorktree?.mainRoot || gitRoots?.mainRoot || gitRoots?.topLevel || verifiedWorktree;
  const extracted = extractVerifiedAnchorNominations(cid, paths, opts);
  const prevJson = JSON.stringify(doc.v4Items);
  const prevAnchorStep = Number(doc.lastAnchorRecordStepIdx || 0);
  let maxAnchorStep = prevAnchorStep;
  for (const it of extracted.items) {
    if (it && it.source === 'anchor_record' && Number(it.stepIdx) > maxAnchorStep) {
      maxAnchorStep = Math.floor(Number(it.stepIdx));
    }
  }
  const combined = reduceV4ItemsWithRevisions([...doc.v4Items, ...extracted.items], { cid, blockedIds: blocked });
  const nextItems = filterAgainstActiveWorktreeRules(combined, verifiedWorktree);
  doc.v4Items = nextItems;
  if (maxAnchorStep > 0) doc.lastAnchorRecordStepIdx = maxAnchorStep;
  const dirty = JSON.stringify(nextItems) !== prevJson || maxAnchorStep !== prevAnchorStep;
  if (persist !== false) {
    if (repoRoot) syncRepoPitfalls(repoRoot, cid, nextItems, paths, opts);
    publishPostCompactionReanchorPacket(cid, doc, paths, { verifiedWorktree, evidenceWatermark: extracted.evidenceWatermark, activeItems: nextItems, ...opts });
  }
  return { dirty, activeItems: nextItems, evidenceWatermark: extracted.evidenceWatermark, verifiedWorktree, repoRoot };
}

export function formatV4WorkingMemoryLines(v4Items, { maxItems = 8, maxChars = 1800 } = {}) {
  const [lines, sorted] = [[], (Array.isArray(v4Items) ? v4Items : []).filter((it) => it && VALID_V4_KIND_SET.has(it.kind)).sort((a, b) => (KIND_PRIORITY[a.kind] ?? 9) - (KIND_PRIORITY[b.kind] ?? 9))];
  let chars = 0;
  for (const it of sorted) {
    if (lines.length >= maxItems) break;
    const line = formatReanchorBullet(it);
    if (chars + line.length + 1 > maxChars) break;
    lines.push(line);
    chars += line.length + 1;
  }
  return lines;
}

export function loadStoredV4ItemsForBrief(cidRaw, { stateDir = '', worktreePath = '' } = {}) {
  const cid = getSafeCid(cidRaw);
  if (!cid || !stateDir) return [];
  try {
    const candidates = [];
    if (worktreePath) {
      const ctx = resolveCharterStorageContext(cid, { stateDir }, { worktreePath });
      if (ctx.charterFile && fs.existsSync(ctx.charterFile)) candidates.push(ctx.charterFile);
    }
    if (candidates.length === 0) {
      const v4Dir = path.join(stateDir, LINEAGE_V4_DIR_NAME);
      if (fs.existsSync(v4Dir)) {
        const matches = fs.readdirSync(v4Dir).filter((n) => n.startsWith(`${cid}--`) && n.endsWith('.json')).map((n) => path.join(v4Dir, n));
        matches.sort((a, b) => (fs.statSync(b, { throwIfNoEntry: false })?.mtimeMs || 0) - (fs.statSync(a, { throwIfNoEntry: false })?.mtimeMs || 0));
        candidates.push(...matches.slice(0, 2));
      }
    }
    for (const filePath of candidates) {
      const doc = readJsonOrFallback(filePath, null);
      if (doc && doc.schema === 4 && Array.isArray(doc.v4Items)) {
        const blocked = new Set([...(Array.isArray(doc.dismissedIds) ? doc.dismissedIds : []), ...(Array.isArray(doc.resolvedIds) ? doc.resolvedIds : [])]);
        return doc.v4Items.map((it) => normalizeV4Item(it, cid)).filter((it) => it && !blocked.has(it.id));
      }
    }
    const reanchor = readJsonOrFallback(getReanchorPacketFilePath(cid, stateDir), null);
    if (reanchor && reanchor.schema === 4 && Array.isArray(reanchor.items)) return reanchor.items.map((it) => normalizeV4Item(it, cid)).filter(Boolean);
  } catch {}
  return [];
}

export function selectDiffScopedV4Claims(items, { highRiskFiles = [], diffStat = '', maxItems = 3 } = {}) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  const rawPaths = [...(Array.isArray(highRiskFiles) ? highRiskFiles : [])].filter((f) => typeof f === 'string' && f.trim());
  for (const line of String(diffStat || '').split(/\r?\n/)) {
    const idx = line.indexOf('|');
    if (idx <= 0) continue;
    let p = line.slice(0, idx).trim();
    if (!p || /^\d+\s+files?\s+changed/i.test(p)) continue;
    if (p.includes('=>')) p = p.replace(/\{[^{}]*=>\s*([^{}]*)\}/g, '$1').split('=>').pop().trim();
    if (p) rawPaths.push(p);
  }
  const [exactPaths, stems, symbolTokens] = [new Set(), new Set(), new Set()];
  for (const raw of rawPaths) {
    const norm = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    if (!norm) continue;
    exactPaths.add(norm);
    const base = path.posix.basename(norm);
    if (base.length >= 3) exactPaths.add(base);
    const stem = base.replace(/\.[a-z0-9]+$/i, '');
    if (stem.length >= 4 && !GENERIC_TOKENS.has(stem)) stems.add(stem);
    for (const part of stem.split(/[-_.]+/)) if (part.length >= 4 && !GENERIC_TOKENS.has(part)) symbolTokens.add(part);
  }
  if (!exactPaths.size && !stems.size && !symbolTokens.size) return [];
  const scored = [];
  for (const it of list) {
    if (!it || !VALID_V4_KIND_SET.has(it.kind)) continue;
    const hay = `${it.statement || ''} ${it.evidenceRef || ''} ${it.tried || ''}`.toLowerCase();
    if (!hay.trim()) continue;
    let score = 0;
    for (const p of exactPaths) if (hay.includes(p)) score += 10;
    for (const stem of stems) if (hay.includes(stem)) score += 6;
    for (const tok of symbolTokens) if (new RegExp(`(?:^|[^a-z0-9])${tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9])`, 'i').test(hay)) score += 3;
    if (score > 0) scored.push({ item: it, score });
  }
  return scored
    .sort((a, b) => b.score - a.score || (KIND_PRIORITY[a.item.kind] ?? 9) - (KIND_PRIORITY[b.item.kind] ?? 9))
    .slice(0, Math.max(0, Number(maxItems) || 3))
    .map((x) => x.item);
}
