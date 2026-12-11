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
export const REPO_PITFALL_TTL_MS = 72 * 3600 * 1000;
export const MAX_REANCHOR_ITEMS = 4;
export const MAX_REANCHOR_CHARS = 1500;
export const MAX_REANCHOR_TOKENS = 500;

const VALID_V4_KIND_SET = new Set(V4_ANCHOR_KINDS);
const KIND_PRIORITY = Object.freeze({ user_veto: 0, verified_dead_end: 1, quant_anchor: 2 });
const [MAX_V4_SCAN_BYTES, HEAD_SCAN_BYTES, TAIL_SCAN_BYTES, MAX_STATIC_RULE_BYTES] = [2 * 1024 * 1024, 128 * 1024, 1536 * 1024, 64 * 1024];
const [MAX_STORED_V4_ITEMS, MAX_REPO_PITFALLS, MAX_DISMISSED, REANCHOR_OVERHEAD] = [24, 24, 128, 90];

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

function normalizeV4Item(raw, fallbackCid = '') {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.source === 'learn_pivot' || String(raw.id || '').trim().startsWith('v4:pivot:')) return null;
  const kind = typeof raw.kind === 'string' ? raw.kind.trim() : '';
  if (!VALID_V4_KIND_SET.has(kind)) return null;
  const statement = cleanRedacted(raw.statement, 240);
  const evidenceRef = cleanRedacted(raw.evidenceRef || raw.evidence_ref, 160);
  if (!statement || !evidenceRef) return null;
  const item = {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 120) : `v4:${kind}:${sha1Short(`${kind}:${statement.toLowerCase()}`)}`,
    kind, scope: raw.scope === 'repo' && kind === 'verified_dead_end' ? 'repo' : 'session', source: 'anchor_record',
    cid: getSafeCid(raw.cid) || fallbackCid, statement, evidenceRef,
    stepIdx: Number.isFinite(Number(raw.stepIdx)) ? Math.max(0, Math.floor(Number(raw.stepIdx))) : 0,
    createdAtMs: Number(raw.createdAtMs) > 0 ? Math.floor(Number(raw.createdAtMs)) : 0,
  };
  if (typeof raw.callId === 'string' && raw.callId.trim()) item.callId = raw.callId.trim().slice(0, 120);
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
  return item;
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
  const [items, rejected, seenCallIds, seenSigs] = [[], [], new Set(), new Set()];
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
        if (!VALID_V4_KIND_SET.has(kind)) { rejected.push({ reason: 'invalid_kind', kind, stepIdx, callId }); continue; }
        if (kind === 'user_veto' && !humanUserSteps.some((uIdx) => uIdx <= stepIdx)) { rejected.push({ reason: 'missing_prior_user_turn', kind, stepIdx, callId }); continue; }
        if (args.scope === 'repo' && kind !== 'verified_dead_end') { rejected.push({ reason: 'invalid_scope_for_kind', kind, stepIdx, callId }); continue; }
        const cand = normalizeV4Item({
          kind, scope: args.scope, source: 'anchor_record', cid, statement: args.statement,
          evidenceRef: args.evidence_ref || args.evidenceRef, tried: args.tried, whyFailed: args.why_failed || args.whyFailed,
          reopenIf: args.reopen_if || args.reopenIf, metricOrKey: args.metric_or_key || args.metricOrKey, value: args.value, stepIdx, createdAtMs, callId,
        }, cid);
        if (!cand) { rejected.push({ reason: 'invalid_or_missing_fields', kind, stepIdx, callId }); continue; }
        if (kind === 'verified_dead_end' && failedToolSteps.some((fsIdx) => fsIdx <= stepIdx)) cand.toolFailureCorroborated = true;
        const sig = `${kind}:${cand.statement.toLowerCase()}`;
        if (seenSigs.has(sig)) continue;
        seenSigs.add(sig);
        if (callId) seenCallIds.add(callId);
        cand.id = `v4:${kind}:${sha1Short(sig)}`;
        items.push(cand);
      }
    });
  }

  return { ok: true, isPrimary: primaryCheck.isPrimary, primaryReason: primaryCheck.reason, items: items.slice(-MAX_STORED_V4_ITEMS), rejected, evidenceWatermark: watermark };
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

export function isCoveredByStaticRules(item, ruleClauses) {
  if (!Array.isArray(ruleClauses) || ruleClauses.length === 0) return false;
  const itemInfo = analyzeClause(typeof item === 'string' ? item : item?.statement || item?.text || item?.rule || '');
  if (!itemInfo || itemInfo.tokens.size === 0) return false;
  for (const rawClause of ruleClauses) {
    const clause = rawClause && typeof rawClause === 'object' && rawClause.tokens instanceof Set ? rawClause : analyzeClause(rawClause);
    if (!clause || clause.tokens.size === 0) continue;
    if (
      itemInfo.prohibitive !== clause.prohibitive ||
      itemInfo.numbers.size !== clause.numbers.size || !hasAll(clause.numbers, itemInfo.numbers) ||
      itemInfo.qualifiers.size !== clause.qualifiers.size || !hasAll(clause.qualifiers, itemInfo.qualifiers)
    ) continue;
    if (itemInfo.lower === clause.lower) return true;
    if (itemInfo.tokens.size < 2) continue;
    const { jaccard, containment } = tokenOverlapMetrics(itemInfo.tokens, clause.tokens);
    if (jaccard >= 0.58 || containment >= 0.7) return true;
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

function isItemCoveredByCheckpoint(item, cpClauses, cpLowerFull) {
  if (cpClauses.length === 0) return false;
  const combined = item.kind === 'quant_anchor' ? `${item.metricOrKey || ''} ${item.value || ''} ${item.statement || ''}`
    : item.kind === 'verified_dead_end' ? `${item.statement || ''} ${item.tried || ''}` : item.statement || '';
  const itemInfo = analyzeClause(combined);
  if (!itemInfo || itemInfo.tokens.size === 0) return false;
  const targets = new Set(item.metricOrKey ? [String(item.metricOrKey).toLowerCase()] : []);
  for (const m of `${item.statement || ''} ${item.tried || ''}`.matchAll(/\b[A-Za-z][A-Za-z0-9_.-]{1,32}\b/g)) {
    const tok = m[0].toLowerCase();
    if ((/\d|[_.-]/.test(tok) || tok.length >= 6) && !GENERIC_TOKENS.has(tok)) targets.add(tok);
  }
  const targetArr = [...targets];
  for (const clause of cpClauses) {
    if (itemInfo.prohibitive !== clause.prohibitive || !hasAll(clause.numbers, itemInfo.numbers)) continue;
    if (item.kind === 'quant_anchor' && item.metricOrKey && item.value &&
      clause.lower.includes(item.metricOrKey.toLowerCase()) && clause.lower.includes(item.value.toLowerCase())) return true;
    const { jaccard, containment } = tokenOverlapMetrics(itemInfo.tokens, clause.tokens);
    if (itemInfo.tokens.size >= 2 && (containment >= 0.65 || jaccard >= 0.55)) return true;
    if (targetArr.length > 0 && targetArr.every((t) => clause.lower.includes(t)) && containment >= 0.3) return true;
  }
  return Boolean(item.kind === 'quant_anchor' && !itemInfo.prohibitive && item.metricOrKey && item.value &&
    cpLowerFull.includes(item.metricOrKey.toLowerCase()) && cpLowerFull.includes(item.value.toLowerCase()));
}

function formatReanchorBullet(item) {
  if (item.kind === 'verified_dead_end') {
    const reopen = item.reopenIf ? ` [reopen if: ${item.reopenIf}]` : '';
    return `- [dead_end] ${item.statement} (tried: ${item.tried}; failed: ${item.whyFailed})${reopen} [${item.evidenceRef}]`;
  }
  if (item.kind === 'quant_anchor') return `- [quant] ${item.metricOrKey}=${item.value} — ${item.statement} [${item.evidenceRef}]`;
  return `- [veto] ${item.statement} [${item.evidenceRef}]`;
}

export function diffItemsAgainstCheckpoint(items, checkpointText = '') {
  const active = (Array.isArray(items) ? items : []).filter((it) => it && VALID_V4_KIND_SET.has(it.kind) && !it.dismissed && !it.resolved);
  const cpStr = String(checkpointText || '').trim();
  const cpClauses = cpStr ? splitTextIntoClauses(cpStr) : [];
  const cpLines = cpStr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = 0; i < cpLines.length - 1; i += 1) { const m = analyzeClause(`${cpLines[i]} ${cpLines[i + 1]}`); if (m && m.tokens.size >= 2) cpClauses.push(m); }
  const [cpLowerFull, coveredIds, omitted] = [cpStr.toLowerCase(), [], []];
  for (const it of active) (cpStr && isItemCoveredByCheckpoint(it, cpClauses, cpLowerFull) ? coveredIds.push(it.id) : omitted.push(it));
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
  const verifiedWorktree = normalizeWorktreePathForStorage(opts.verifiedWorktree || doc?.worktreePath || '');
  const filteredActive = filterAgainstActiveWorktreeRules(
    rawItems
      .map((it) => normalizeV4Item(it, cid))
      .filter((it) => it && it.id && !dismissedSet.has(it.id) && !resolvedSet.has(it.id)),
    verifiedWorktree
  );
  const activeItems = [...filteredActive]
    .sort((a, b) => ((KIND_PRIORITY[a.kind] ?? 9) - (KIND_PRIORITY[b.kind] ?? 9)) || ((Number(b.stepIdx) || 0) - (Number(a.stepIdx) || 0)) || ((Number(b.createdAtMs) || 0) - (Number(a.createdAtMs) || 0)))
    .slice(0, 12);
  const cp = readLatestCompletedCheckpoint(cid, paths, opts);
  const diffed = diffItemsAgainstCheckpoint(filteredActive, cp.checkpointText);
  const packet = {
    schema: 4, cid, verifiedWorktree,
    completedCheckpointIdx: cp.completedCheckpointIdx, ...(cp.completedCount > 0 ? { compactionCount: cp.completedCount } : {}),
    checkpointDigest: cp.checkpointDigest, evidenceWatermark: String(opts.evidenceWatermark || ''),
    memoryVersion: Number(doc?.version) || 0, tokenEstimate: diffed.tokenEstimate, items: diffed.items, activeItems,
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
  const maxItems = Number(receipt.itemCount ?? receipt.count ?? 0) || MAX_REANCHOR_ITEMS;
  if (receipt.type === 'reanchor_injected' || receipt.kind === 'post_compaction') {
    const pkt = readJsonOrFallback(getReanchorPacketFilePath(cid, stateDir), null);
    if (pkt?.schema === 4 && Array.isArray(pkt.items) && (!receipt.completedCheckpointIdx || Number(pkt.completedCheckpointIdx) === Number(receipt.completedCheckpointIdx))) {
      return { ...receipt, items: pkt.items.slice(0, maxItems) };
    }
  } else if (receipt.type === 'escort_injected' || receipt.kind === 'repo_escort') {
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

function loadPrunedRepoPitfalls(filePath, repoRoot, nowMs) {
  const raw = readJsonOrFallback(filePath, null);
  const existed = Boolean(raw && typeof raw === 'object' && raw.schema === 4);
  const dismissedIds = existed && Array.isArray(raw.dismissedIds) ? [...new Set(raw.dismissedIds.map((x) => String(x || '').trim()).filter(Boolean))].slice(-MAX_DISMISSED) : [];
  const dismissedSet = new Set(dismissedIds);
  const live = [];
  let pruned = 0;
  for (const it of existed && Array.isArray(raw.items) ? raw.items : []) {
    if (!it || typeof it !== 'object' || !it.id || dismissedSet.has(it.id) || nowMs > Number(it.expiresAtMs || 0)) pruned += 1;
    else live.push(it);
  }
  return { existed, repoRoot: existed && typeof raw.repoRoot === 'string' && raw.repoRoot ? raw.repoRoot : repoRoot, live, dismissedIds, dismissedSet, pruned };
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
    const norm = normalizeV4Item(raw, cid);
    if (!norm || state.dismissedSet.has(norm.id)) continue;
    const createdAtMs = norm.createdAtMs > 0 ? norm.createdAtMs : now;
    const expiresAtMs = createdAtMs + REPO_PITFALL_TTL_MS;
    if (now > expiresAtMs) continue;
    const entry = {
      id: norm.id, kind: 'verified_dead_end', scope: 'repo', cid: norm.cid || cid,
      statement: norm.statement, tried: norm.tried, whyFailed: norm.whyFailed,
      ...(norm.reopenIf ? { reopenIf: norm.reopenIf } : {}), evidenceRef: norm.evidenceRef, createdAtMs, expiresAtMs,
    };
    const sig = `${entry.statement.toLowerCase()}|${entry.tried.toLowerCase()}`;
    const idx = byId.has(entry.id) ? byId.get(entry.id) : bySig.get(sig);
    if (idx !== undefined) { if (entry.expiresAtMs > Number(state.live[idx].expiresAtMs || 0)) { state.live[idx] = entry; changed = true; } }
    else { byId.set(entry.id, state.live.length); bySig.set(sig, state.live.length); state.live.push(entry); added += 1; changed = true; }
  }
  const nextItems = state.live.sort((a, b) => (Number(b.createdAtMs) || 0) - (Number(a.createdAtMs) || 0)).slice(0, MAX_REPO_PITFALLS);
  if (changed || (!state.existed && nextItems.length > 0)) { try { writeJsonAtomicSafe(filePath, { schema: 4, repoRoot: mainRoot, items: nextItems, dismissedIds: state.dismissedIds }); } catch {} }
  return { ok: true, repoHash, repoRoot: mainRoot, added, pruned: state.pruned, activeCount: nextItems.length };
}

export function listActiveRepoPitfalls(repoRoot, paths = {}, { excludeCid = '', now = Date.now(), limit = 5 } = {}) {
  const { mainRoot, repoHash } = resolveCanonicalRepoKey(repoRoot);
  if (!repoHash || !paths?.stateDir) return [];
  const filePath = v4SubPath(paths.stateDir, 'repo-pitfalls', repoHash);
  if (!fs.existsSync(filePath)) return [];
  const nowMs = Number(now) > 0 ? Math.floor(Number(now)) : Date.now();
  const state = loadPrunedRepoPitfalls(filePath, mainRoot, nowMs);
  if (state.pruned > 0) { try { writeJsonAtomicSafe(filePath, { schema: 4, repoRoot: mainRoot, items: state.live, dismissedIds: state.dismissedIds }); } catch {} }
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
  const nextItems = state.live.filter((it) => it.id !== id);
  try { writeJsonAtomicSafe(filePath, { schema: 4, repoRoot: mainRoot, items: nextItems, dismissedIds }); }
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
    ? [...new Set(ids.map((x) => String(x || '').trim()))].map((id) => active.find((it) => it.id === id)).filter(Boolean).slice(0, MAX_REANCHOR_ITEMS)
    : active.slice(0, MAX_REANCHOR_ITEMS);
  const escortFile = v4SubPath(paths.stateDir, 'escort', cid);
  const existingDoc = readJsonOrFallback(escortFile, null);
  const existingItems = existingDoc?.schema === 4 && Array.isArray(existingDoc.items)
    ? existingDoc.items.filter((it) => it && typeof it === 'object' && it.id && !pitState.dismissedSet.has(it.id) && (!it.expiresAtMs || now <= Number(it.expiresAtMs)))
    : [];
  const mergedById = new Map();
  for (const it of existingItems) mergedById.set(String(it.id), it);
  for (const it of selected) mergedById.set(String(it.id), it);
  const mergedItems = Array.from(mergedById.values()).slice(-MAX_REANCHOR_ITEMS);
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
  doc.v4Items = (isV4 && Array.isArray(raw.v4Items) ? raw.v4Items : Array.isArray(doc.v4Items) ? doc.v4Items : [])
    .map((it) => normalizeV4Item(it, doc.cid)).filter(Boolean).slice(-MAX_STORED_V4_ITEMS);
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
  const merged = new Map();
  for (const it of [...filterAgainstActiveWorktreeRules(doc.v4Items, verifiedWorktree), ...filterAgainstActiveWorktreeRules(extracted.items, verifiedWorktree)]) {
    const norm = normalizeV4Item(it, cid);
    if (norm && !blocked.has(norm.id)) merged.set(norm.id, norm);
  }
  const nextItems = Array.from(merged.values()).slice(-MAX_STORED_V4_ITEMS);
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
