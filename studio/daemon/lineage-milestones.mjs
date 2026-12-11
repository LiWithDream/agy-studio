/**
 * Lineage Milestones Engine (`studio/daemon/lineage-milestones.mjs`):
 * - Track A (`milestone_record`): explicit stage-level milestones harvested from primary-chat
 *   transcripts with MCP rejection filtering (`TOOL_RESULT` / `GENERIC`) and `stageKey` upsert.
 * - Track B (`update_steps_plan`): plan-level aggregated fallback grouping consecutive
 *   `update_steps` calls into coarse stages with subject-first headline scoring and `subSteps`.
 * - Unified merger (`mergeMilestones`) prioritizing explicit milestones when present and
 *   seamlessly upgrading legacy v4.2 micro-step rows (`update_steps`) to plan-level stages.
 */
import fs from 'node:fs';
import path from 'node:path';
import { HOME } from '../../core/daemon/env.mjs';
import { sha1Short } from '../../core/shared/anchor-paths.mjs';
import { getSafeCid, parseProtoFields, readUtf8 } from '../../core/shared/proto-wire.mjs';
import { redactSensitiveText } from '../../core/shared/redact.mjs';
import { withReadOnlyDb } from '../../core/shared/sqlite.mjs';
import { parseTranscriptLine, transcriptPaths } from '../../core/shared/transcript.mjs';
import { sanitizeUntrustedSummaryBlock } from './handoff-transcript.mjs';

export const MAX_EXPLICIT_MILESTONES = 8;
export const MAX_PASSIVE_MILESTONES = 6;

const MAX_SUB_STEPS = 8;
const MAX_SCAN_BYTES = 2 * 1024 * 1024;
const HEAD_SCAN_BYTES = 128 * 1024;
const TAIL_SCAN_BYTES = 1536 * 1024;
const STAGE_KEY_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const PROGRESS_SUFFIX_RE = /\s*\(\s*\d+\s*\/\s*\d+\s*\)\s*$/;
const MILESTONE_STATUS_RANK = Object.freeze({ pending: 0, active: 1, failed: 2, done: 3 });
const STEP_GLYPH = Object.freeze({ done: '✓', active: '▶', failed: '✕', pending: '○' });

const BOILERPLATE_PATTERNS = [
  /创建(?:隔离)?(?:功能)?工作树/g,
  /新建(?:隔离)?(?:功能)?工作树/g,
  /补齐(?:全量|对应|相关)?(?:单测|测试|不变量|回归测试)/g,
  /跑通(?:全量|对应|相关)?(?:单测|测试|不变量|校验|冒烟)/g,
  /(?:运行|执行)(?:全量|对应|相关)?(?:单测|测试|不变量)/g,
  /提交[^，,、；;]{0,16}(?:审计|复审|终审)/g,
  /(?:独立|交叉|架构|代码)?(?:审计|复审|终审)/g,
  /合并(?:回)?(?:主干|主分支|\bmain\b)/gi,
  /推送(?:至|到)?(?:主分支|远端|\borigin\b)/gi,
  /(?:本地)?部署(?:并)?重启/g,
  /重启守护进程/g,
  /清理(?:临时|隔离)?工作树/g,
  /(?:上线|部署后)?(?:烟测|冒烟(?:验证|测试)?|实测验证)/g,
  /同步(?:在线)?(?:追踪表|状态表)/g,
  /核查[^，,、；;]{0,16}(?:环境|状态|边界|基线)/g,
  /\bcreate(?:\s+isolated)?\s+worktree\b/gi,
  /\brun(?:\s+(?:full|all|unit|targeted))?\s+tests?\b/gi,
  /\bmerge(?:\s+to)?\s+(?:branch|main)\b/gi,
  /\bpush(?:\s+to)?\s+(?:main|origin|remote)\b/gi,
  /\bdeploy(?:\s+and\s+restart)?\b/gi,
  /\bsync\s+trackers?\b/gi,
  /\bclean(?:\s*up)?\s+worktree\b/gi,
];

const DOMAIN_VERSION_RE = /(?<![a-z0-9])v\d+(?:\.\d+){1,2}(?![a-z0-9])/i;
const DOMAIN_TAG_RE = /(?<![a-z0-9])(?:\d+[kKmMbBgG]|\d+b-\d+|exp\s*[a-z0-9]+|wave\s*\d+|phase\s*\d+|stage\s*\d+|tier[- ]?\d+|s\d+\.\d+)(?![a-z0-9])/i;
const DOMAIN_FILE_RE = /(?<![a-z0-9])[a-z0-9_-]+\.(?:json|mjs|cjs|js|ts|tsx|py|css|md|sh|yaml|yml|toml|sql)(?![a-z0-9])/i;
const DOMAIN_VERB_RE = /实现|修复|上线|启用|恢复|重构|扩展|编写|敲定|改造|接入|迁移|优化|升级|新增|设计|支持|排查|定位|解决|\b(?:implement|fix|refactor|restore|extend|write|design|migrate|optimize|integrate|upgrade|launch|resolve)\b/i;
const CJK_GLUE_RE = /[并和与及的了在中对为将把按做进行完成检查确认准备处理步骤阶段前后置]/g;
const ASCII_GLUE_WORDS = new Set(['and', 'or', 'the', 'for', 'with', 'to', 'in', 'on', 'of', 'all', 'full', 'step', 'steps', 'task', 'tasks']);

function cleanRedacted(raw, maxLen) {
  const collapsed = redactSensitiveText(raw === 0 ? '0' : String(raw || ''))
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return sanitizeUntrustedSummaryBlock(collapsed, maxLen).trim();
}

function parseJsonObj(raw) {
  let obj = raw;
  if (typeof obj === 'string') {
    try { obj = JSON.parse(obj); } catch { return null; }
  }
  return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
}

function readBoundedHeadTailLines(filePath) {
  let st;
  try { st = filePath ? fs.statSync(filePath, { throwIfNoEntry: false }) : null; } catch { st = null; }
  if (!st || !st.isFile() || st.size <= 0) return [];
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const readStr = (pos, len) => {
      const b = Buffer.allocUnsafe(len);
      return b.subarray(0, fs.readSync(fd, b, 0, len, pos)).toString('utf8');
    };
    if (st.size <= MAX_SCAN_BYTES) return readStr(0, st.size).split(/\r?\n/).filter(Boolean);
    const head = readStr(0, HEAD_SCAN_BYTES);
    const tStart = Math.max(0, st.size - TAIL_SCAN_BYTES);
    const tail = readStr(tStart, st.size - tStart);
    const hCut = head.lastIndexOf('\n');
    const tCut = tail.indexOf('\n');
    return [
      ...(hCut > 0 ? head.slice(0, hCut) : head).split(/\r?\n/),
      ...(tCut >= 0 ? tail.slice(tCut + 1) : tail).split(/\r?\n/),
    ].filter(Boolean);
  } catch {
    return [];
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }
}

function isPrimaryParentChat(cid, paths = {}, opts = {}) {
  if (!cid) return false;
  if (typeof opts.verifyPrimaryFn === 'function') return Boolean(opts.verifyPrimaryFn(cid));
  if (opts.verifyPrimary === false || opts.assumePrimaryForTest === true) return true;
  const convDir = opts.conversationsDir || paths?.conversationsDir || process.env.ANTI_CLAUDE_CONVERSATIONS_DIR || path.join(HOME, '.gemini', 'antigravity', 'conversations');
  const dbPath = path.join(convDir, `${cid}.db`);
  if (!fs.existsSync(dbPath)) return false;
  try {
    const row = withReadOnlyDb(dbPath, (db) => db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get(), { timeoutMs: 40, walTolerant: true });
    if (!row || !(row.data instanceof Uint8Array || Buffer.isBuffer(row.data))) return false;
    const fields = parseProtoFields(row.data);
    const pickLast = (fn) => {
      const arr = fields.get(fn);
      return Array.isArray(arr) && arr.length > 0 ? readUtf8(arr[arr.length - 1]).trim() : '';
    };
    const parentId = pickLast(5);
    const rootId = pickLast(6);
    return !parentId && (!rootId || rootId === cid);
  } catch {
    return false;
  }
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

function collectTurnResultSteps(steps, plannerIdx, maxCount) {
  const out = [];
  for (let j = plannerIdx + 1; j < steps.length && out.length < maxCount; j += 1) {
    const st = steps[j];
    if (!st || typeof st !== 'object') continue;
    if (st.type === 'PLANNER_RESPONSE' || st.type === 'USER_INPUT' || st.type === 'CHECKPOINT') break;
    if (st.type === 'GENERIC' || st.type === 'TOOL_RESULT') out.push(st);
  }
  return out;
}

function isStepMcpRejected(st) {
  if (!st || typeof st !== 'object') return false;
  return Boolean(
    st.isError === true ||
    st.is_error === true ||
    st.status === 'ERROR' ||
    st.status === 'FAILED' ||
    (st.type === 'TOOL_RESULT' && Boolean(st.error)) ||
    checkMcpPayloadRejected(st.content) ||
    checkMcpPayloadRejected(st.output) ||
    checkMcpPayloadRejected(st.result)
  );
}

function collectRejectedCallPositions(steps) {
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
      const isErr = s.isError === true || s.is_error === true || s.status === 'ERROR'
        || (s.type === 'TOOL_RESULT' && Boolean(s.error))
        || checkMcpPayloadRejected(s.content) || checkMcpPayloadRejected(s.output) || checkMcpPayloadRejected(s.result);
      if (isErr) mark(refCallId, pos);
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

/* ---------- Status & Normalization Helpers ---------- */
export function normalizeMilestoneStatus(rawStatus) {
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

function stripProgressSuffix(title) {
  return String(title || '').replace(PROGRESS_SUFFIX_RE, '').trim();
}

function normalizeStageKey(raw) {
  const clean = String(raw || '').trim().toLowerCase().slice(0, 64);
  return STAGE_KEY_RE.test(clean) ? clean : '';
}

export function isExplicitMilestone(m) {
  return Boolean(m && typeof m === 'object' && (m.source === 'milestone_record' || String(m.id || '').startsWith('ms:exp:')));
}

export function isPlanFallbackMilestone(m) {
  return Boolean(m && typeof m === 'object' && (m.source === 'update_steps_plan' || String(m.id || '').startsWith('ms:plan:')));
}

function normalizeSubSteps(rawSubSteps) {
  if (!Array.isArray(rawSubSteps)) return [];
  const out = [];
  for (const s of rawSubSteps) {
    if (!s || typeof s !== 'object') continue;
    const title = cleanRedacted(s.title ?? s.Title ?? '', 140);
    const status = normalizeMilestoneStatus(s.status ?? s.Status);
    if (!title || !status) continue;
    out.push({ title, status });
    if (out.length >= MAX_SUB_STEPS) break;
  }
  return out;
}

function formatPlanDetail(subSteps) {
  if (!Array.isArray(subSteps) || subSteps.length === 0) return '';
  return cleanRedacted(subSteps.map((s) => `${STEP_GLYPH[s.status] || '○'} ${s.title}`).join('；'), 480);
}

export function normalizeExplicitMilestone(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const stageKey = normalizeStageKey(raw.stageKey ?? raw.stage_key);
  const title = cleanRedacted(raw.title ?? raw.Title ?? '', 120);
  const status = normalizeMilestoneStatus(raw.status ?? raw.Status);
  if (!title || !status) return null;
  const rawId = typeof raw.id === 'string' ? raw.id.trim().slice(0, 120) : '';
  if (!stageKey && !(rawId.startsWith('ms:exp:') && raw.source === 'milestone_record')) return null;
  const id = stageKey ? `ms:exp:${sha1Short(stageKey, 12)}` : rawId;
  const detail = cleanRedacted(raw.detail, 480);
  const evidenceRef = cleanRedacted(raw.evidenceRef ?? raw.evidence_ref, 120);
  const stepIdx = Number.isFinite(Number(raw.stepIdx)) ? Math.max(0, Math.floor(Number(raw.stepIdx))) : 0;
  const firstStepIdx = Number.isFinite(Number(raw.firstStepIdx)) ? Math.max(0, Math.floor(Number(raw.firstStepIdx))) : stepIdx;
  const updatedAtMs = Number(raw.updatedAtMs) > 0 ? Math.floor(Number(raw.updatedAtMs)) : 0;
  return {
    id,
    stageKey,
    title,
    status,
    ...(detail ? { detail } : {}),
    ...(evidenceRef ? { evidenceRef } : {}),
    source: 'milestone_record',
    firstStepIdx,
    stepIdx,
    updatedAtMs,
  };
}

export function normalizePassiveMilestone(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = cleanRedacted(raw.title ?? raw.Title ?? '', 140);
  const status = normalizeMilestoneStatus(raw.status ?? raw.Status);
  if (!title || !status) return null;
  const stepIdx = Number.isFinite(Number(raw.stepIdx)) ? Math.max(0, Math.floor(Number(raw.stepIdx))) : 0;
  const updatedAtMs = Number(raw.updatedAtMs) > 0 ? Math.floor(Number(raw.updatedAtMs)) : 0;
  if (isPlanFallbackMilestone(raw)) {
    const baseTitle = stripProgressSuffix(title) || title;
    const normBase = normalizeMilestoneTitleKey(baseTitle);
    if (!normBase) return null;
    const rawId = typeof raw.id === 'string' && raw.id.trim().startsWith('ms:plan:') ? raw.id.trim().slice(0, 120) : '';
    const subSteps = normalizeSubSteps(raw.subSteps);
    const detail = cleanRedacted(raw.detail, 480) || formatPlanDetail(subSteps);
    const firstStepIdx = Number.isFinite(Number(raw.firstStepIdx)) ? Math.max(0, Math.floor(Number(raw.firstStepIdx))) : stepIdx;
    return {
      id: rawId || `ms:plan:${sha1Short(normBase, 12)}`,
      title,
      status,
      ...(subSteps.length > 0 ? { subSteps } : {}),
      ...(detail ? { detail } : {}),
      source: 'update_steps_plan',
      firstStepIdx,
      stepIdx,
      updatedAtMs,
    };
  }
  const normTitle = normalizeMilestoneTitleKey(title);
  if (!normTitle) return null;
  return {
    id: `ms:${sha1Short(normTitle)}`,
    title,
    status,
    source: 'update_steps',
    stepIdx,
    updatedAtMs,
  };
}

function capAndSortStageEntries(entries, cap) {
  let picked = entries;
  if (entries.length > cap) {
    const activeOrFailed = entries
      .filter((e) => e.ms.status === 'active' || e.ms.status === 'failed')
      .sort((a, b) => (b.ms.stepIdx - a.ms.stepIdx) || (b.ms.updatedAtMs - a.ms.updatedAtMs) || (b.seq - a.seq));
    const pending = entries
      .filter((e) => e.ms.status === 'pending')
      .sort((a, b) => (b.ms.stepIdx - a.ms.stepIdx) || (b.ms.updatedAtMs - a.ms.updatedAtMs) || (b.seq - a.seq));
    const done = entries
      .filter((e) => e.ms.status === 'done')
      .sort((a, b) => (b.ms.stepIdx - a.ms.stepIdx) || (b.ms.updatedAtMs - a.ms.updatedAtMs) || (b.seq - a.seq));
    picked = [...activeOrFailed, ...pending, ...done].slice(0, cap);
  }
  return picked
    .sort((a, b) => {
      const aFirst = Number.isFinite(Number(a.ms.firstStepIdx)) ? Number(a.ms.firstStepIdx) : Number(a.ms.stepIdx) || 0;
      const bFirst = Number.isFinite(Number(b.ms.firstStepIdx)) ? Number(b.ms.firstStepIdx) : Number(b.ms.stepIdx) || 0;
      return (aFirst - bFirst) || (a.ms.stepIdx - b.ms.stepIdx) || (a.seq - b.seq) || a.ms.id.localeCompare(b.ms.id);
    })
    .map((e) => e.ms);
}

/* ---------- Track A: Explicit Stage Milestones (`milestone_record`) ---------- */
function extractMilestoneRecordArgs(tc) {
  if (!tc || typeof tc !== 'object') return null;
  const name = String(tc.name || '').trim();
  const rawArgs = parseJsonObj(tc.args ?? tc.arguments);
  if (!rawArgs) return null;
  if (/(?:^|[_:/-])milestone_record$/i.test(name)) return rawArgs;
  if (name === 'call_mcp_tool' || /:call_mcp_tool$/i.test(name)) {
    const server = String(rawArgs.ServerName || rawArgs.serverName || '').trim();
    const tool = String(rawArgs.ToolName || rawArgs.toolName || '').trim();
    if ((server === 'maga-anchors' || server === 'maga-anchors_maga-anchors') && tool === 'milestone_record') {
      return parseJsonObj(rawArgs.Arguments ?? rawArgs.arguments);
    }
  }
  return null;
}

export function extractExplicitMilestones(cidRaw, paths = {}, opts = {}) {
  const cid = getSafeCid(cidRaw);
  if (!cid || !isPrimaryParentChat(cid, paths, opts)) return [];
  const tfPath = transcriptPaths(cid, { brainDir: opts.brainDir || paths?.brainDir })?.full || '';
  const lines = readBoundedHeadTailLines(tfPath);
  if (lines.length === 0 || !lines.some((l) => l.includes('milestone_record'))) return [];

  const steps = [];
  for (const line of lines) {
    const step = parseTranscriptLine(line);
    if (step) steps.push(step);
  }
  if (steps.length === 0) return [];

  const rejectedCallPos = collectRejectedCallPositions(steps);
  const nowMs = Number(opts.now) > 0 ? Math.floor(Number(opts.now)) : Date.now();
  const seenCallIds = new Set();
  const byStage = new Map();
  let seq = 0;

  steps.forEach((step, idx) => {
    if (step.type !== 'PLANNER_RESPONSE' || !Array.isArray(step.tool_calls)) return;
    const stepIdx = Number.isInteger(step.step_index) && step.step_index >= 0 ? step.step_index : idx;
    const updatedAtMs = step.created_at ? Date.parse(step.created_at) || nowMs : nowMs;
    let turnResults = null;
    for (let tcIdx = 0; tcIdx < step.tool_calls.length; tcIdx += 1) {
      const tc = step.tool_calls[tcIdx];
      const args = extractMilestoneRecordArgs(tc);
      if (!args) continue;
      const callId = String(tc.id || tc.call_id || tc.callId || '').trim().slice(0, 120);
      if (callId && seenCallIds.has(callId)) continue;
      if (callId && rejectedCallPos.has(callId) && rejectedCallPos.get(callId) >= idx) {
        seenCallIds.add(callId);
        continue;
      }
      if (turnResults === null) turnResults = collectTurnResultSteps(steps, idx, step.tool_calls.length);
      const paired = turnResults[tcIdx];
      const pairedHasCallId = Boolean(paired && (paired.tool_call_id || paired.call_id || paired.callId));
      if (paired && (!callId || !pairedHasCallId) && isStepMcpRejected(paired)) {
        if (callId) seenCallIds.add(callId);
        continue;
      }
      const norm = normalizeExplicitMilestone({
        stageKey: args.stage_key ?? args.stageKey,
        title: args.title,
        status: args.status,
        detail: args.detail,
        evidenceRef: args.evidence_ref ?? args.evidenceRef,
        firstStepIdx: stepIdx,
        stepIdx,
        updatedAtMs,
        source: 'milestone_record',
      });
      if (!norm || !norm.stageKey) continue;
      if (callId) seenCallIds.add(callId);
      const prev = byStage.get(norm.stageKey);
      if (!prev) {
        byStage.set(norm.stageKey, { ms: norm, seq: seq += 1 });
        continue;
      }
      const nextDetail = norm.detail || (args.detail === undefined ? prev.ms.detail : '');
      const nextEvidence = norm.evidenceRef || (args.evidence_ref === undefined && args.evidenceRef === undefined ? prev.ms.evidenceRef : '');
      byStage.set(norm.stageKey, {
        seq: prev.seq,
        ms: {
          ...norm,
          firstStepIdx: Math.min(prev.ms.firstStepIdx, norm.stepIdx),
          ...(nextDetail ? { detail: nextDetail } : {}),
          ...(nextEvidence ? { evidenceRef: nextEvidence } : {}),
        },
      });
    }
  });

  return capAndSortStageEntries([...byStage.values()], MAX_EXPLICIT_MILESTONES);
}

/* ---------- Track B: Plan-Level Aggregated Fallback (`update_steps_plan`) ---------- */
function scorePlanStepTitle(rawTitle) {
  let remainder = String(rawTitle || '');
  let boilerHits = 0;
  for (const re of BOILERPLATE_PATTERNS) {
    re.lastIndex = 0;
    const matches = remainder.match(re);
    if (matches && matches.length > 0) {
      boilerHits += matches.length;
      remainder = remainder.replace(re, ' ');
    }
  }
  const cleanRem = remainder.replace(/[，,。；;、：:（）()\[\]【】·\-—+\\/|]+/g, ' ').trim();
  const cjkChars = (cleanRem.replace(CJK_GLUE_RE, '').match(/[\u4e00-\u9fff]/g) || []).length;
  const asciiWords = (cleanRem.match(/[a-z0-9][a-z0-9._-]{1,}/gi) || [])
    .filter((w) => !ASCII_GLUE_WORDS.has(w.toLowerCase())).length;

  let score = Math.min(14, cjkChars) + Math.min(8, asciiWords * 2);
  if (DOMAIN_VERSION_RE.test(cleanRem)) score += 4;
  if (DOMAIN_TAG_RE.test(cleanRem)) score += 4;
  if (DOMAIN_FILE_RE.test(cleanRem)) score += 4;
  if (DOMAIN_VERB_RE.test(cleanRem)) score += 5;

  if (boilerHits > 0) {
    if (cjkChars < 3 && asciiWords < 2) score -= 18 + (boilerHits - 1) * 4;
    else score -= 4 * boilerHits;
  }
  return score;
}

export function pickPlanHeadline(steps, planStatus = 'active') {
  const list = Array.isArray(steps) ? steps.filter((s) => s && typeof s.title === 'string' && s.title.trim()) : [];
  if (list.length === 0) return '';
  if (list.length === 1) return list[0].title;
  const center = (list.length - 1) / 2;
  const ranked = list.map((step, idx) => ({
    step,
    idx,
    score: scorePlanStepTitle(step.title),
    activePref: (planStatus === 'active' || planStatus === 'failed') && (step.status === 'active' || step.status === 'failed') ? 1 : 0,
    isMiddle: list.length <= 2 ? 0 : idx > 0 && idx < list.length - 1 ? 1 : 0,
    centerDist: Math.abs(idx - center),
  }));
  ranked.sort((a, b) =>
    (b.score - a.score) ||
    (b.activePref - a.activePref) ||
    (b.isMiddle - a.isMiddle) ||
    (a.centerDist - b.centerDist) ||
    (a.idx - b.idx)
  );
  return ranked[0].step.title;
}

function mergePlanStepsInPlace(prevSteps, curSteps) {
  const curByTitle = new Map(curSteps.map((s) => [s.normTitle, s]));
  const merged = [];
  const seen = new Set();
  for (const prev of prevSteps) {
    const upd = curByTitle.get(prev.normTitle);
    if (upd) {
      merged.push(upd);
      seen.add(prev.normTitle);
    } else if (prev.status === 'done') {
      merged.push(prev);
      seen.add(prev.normTitle);
    }
  }
  for (const cur of curSteps) {
    if (!seen.has(cur.normTitle)) {
      merged.push(cur);
      seen.add(cur.normTitle);
    }
  }
  return merged;
}

export function extractPassiveMilestones(cidRaw, paths = {}, opts = {}) {
  const cid = getSafeCid(cidRaw);
  if (!cid || !isPrimaryParentChat(cid, paths, opts)) return [];
  const tfPath = transcriptPaths(cid, { brainDir: opts.brainDir || paths?.brainDir })?.full || '';
  const lines = readBoundedHeadTailLines(tfPath);
  if (lines.length === 0 || !lines.some((l) => l.includes('update_steps'))) return [];

  const nowMs = Number(opts.now) > 0 ? Math.floor(Number(opts.now)) : Date.now();
  const plans = [];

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

      const deduped = new Map();
      for (const rawSt of rawSteps) {
        const title = cleanRedacted(rawSt?.title ?? rawSt?.Title ?? '', 140);
        const status = normalizeMilestoneStatus(rawSt?.status ?? rawSt?.Status);
        const normTitle = normalizeMilestoneTitleKey(title);
        if (!title || !status || !normTitle) continue;
        deduped.set(normTitle, { title, normTitle, status });
      }
      const curSteps = [...deduped.values()];
      if (curSteps.length === 0) continue;

      const prevPlan = plans.length > 0 ? plans[plans.length - 1] : null;
      if (prevPlan) {
        const prevTitles = new Set(prevPlan.steps.map((s) => s.normTitle));
        let shared = 0;
        for (const s of curSteps) if (prevTitles.has(s.normTitle)) shared += 1;
        const minSize = Math.min(prevTitles.size, curSteps.length);
        if (minSize > 0 && (shared >= 2 || shared / minSize >= 0.5)) {
          prevPlan.steps = mergePlanStepsInPlace(prevPlan.steps, curSteps);
          prevPlan.lastStepIdx = stepIdx;
          prevPlan.updatedAtMs = updatedAtMs;
          continue;
        }
      }
      plans.push({ planIdx: plans.length, firstStepIdx: stepIdx, lastStepIdx: stepIdx, updatedAtMs, steps: curSteps });
    }
  }

  if (plans.length === 0) return [];
  const latestIdx = plans.length - 1;
  const byPlanId = new Map();

  for (let pIdx = 0; pIdx < plans.length; pIdx += 1) {
    const plan = plans[pIdx];
    const isLatest = pIdx === latestIdx;
    let doneCount = 0;
    let activeCount = 0;
    let failedCount = 0;
    let pendingCount = 0;
    for (const s of plan.steps) {
      if (s.status === 'done') doneCount += 1;
      else if (s.status === 'active') activeCount += 1;
      else if (s.status === 'failed') failedCount += 1;
      else if (s.status === 'pending') pendingCount += 1;
    }
    if (!isLatest && doneCount === 0) continue;

    let planStatus;
    if (!isLatest) {
      planStatus = 'done';
    } else if (doneCount === plan.steps.length) {
      planStatus = 'done';
    } else if (failedCount > 0) {
      planStatus = 'failed';
    } else if (activeCount > 0 || (doneCount > 0 && pendingCount > 0)) {
      planStatus = 'active';
    } else {
      planStatus = 'pending';
    }

    const rawHeadline = pickPlanHeadline(plan.steps, planStatus);
    const baseHeadline = stripProgressSuffix(rawHeadline) || rawHeadline;
    const normHeadline = normalizeMilestoneTitleKey(baseHeadline);
    if (!normHeadline) continue;

    let displayTitle = baseHeadline;
    if (planStatus !== 'done' && plan.steps.length > 1 && !PROGRESS_SUFFIX_RE.test(displayTitle)) {
      const suffix = ` (${doneCount}/${plan.steps.length})`;
      const maxBase = Math.max(20, 140 - suffix.length);
      const clipped = displayTitle.length > maxBase ? `${displayTitle.slice(0, maxBase - 1)}…` : displayTitle;
      displayTitle = `${clipped}${suffix}`;
    }

    const subSteps = plan.steps.slice(0, MAX_SUB_STEPS).map((s) => ({ title: s.title, status: s.status }));
    const detail = formatPlanDetail(subSteps);
    const id = `ms:plan:${sha1Short(normHeadline, 12)}`;
    const ms = {
      id,
      title: displayTitle,
      status: planStatus,
      subSteps,
      ...(detail ? { detail } : {}),
      source: 'update_steps_plan',
      firstStepIdx: plan.firstStepIdx,
      stepIdx: plan.lastStepIdx,
      updatedAtMs: plan.updatedAtMs,
    };

    const prev = byPlanId.get(id);
    if (!prev) {
      byPlanId.set(id, { ms, seq: plan.planIdx });
    } else {
      byPlanId.set(id, {
        seq: prev.seq,
        ms: { ...ms, firstStepIdx: Math.min(prev.ms.firstStepIdx, ms.firstStepIdx) },
      });
    }
  }

  return capAndSortStageEntries([...byPlanId.values()], MAX_PASSIVE_MILESTONES);
}

/* ---------- Unified & Backwards-Compatible Milestone Mergers ---------- */
function shouldPreferCandidate(prev, norm, isIncoming) {
  if (norm.stepIdx > prev.ms.stepIdx) return true;
  if (norm.stepIdx < prev.ms.stepIdx) return false;
  if (norm.updatedAtMs > prev.ms.updatedAtMs) return true;
  if (norm.updatedAtMs < prev.ms.updatedAtMs) return false;
  const rNorm = MILESTONE_STATUS_RANK[norm.status] ?? 0;
  const rPrev = MILESTONE_STATUS_RANK[prev.ms.status] ?? 0;
  if (rNorm > rPrev) return true;
  if (rNorm < rPrev) return false;
  return Boolean(isIncoming);
}

function mergeExplicitLists(existingExplicit, incomingExplicit, dismissedSet, limit = MAX_EXPLICIT_MILESTONES) {
  const cap = Math.max(1, Math.min(16, Math.floor(Number(limit) || MAX_EXPLICIT_MILESTONES)));
  const byKey = new Map();
  let seq = 0;
  const absorb = (arr, isIncoming) => {
    for (const raw of Array.isArray(arr) ? arr : []) {
      const norm = normalizeExplicitMilestone(raw);
      if (!norm || dismissedSet.has(norm.id)) continue;
      const key = norm.stageKey || norm.id;
      const prev = byKey.get(key);
      if (!prev) {
        byKey.set(key, { ms: norm, seq: seq += 1 });
        continue;
      }
      const firstStepIdx = Math.min(prev.ms.firstStepIdx, norm.firstStepIdx);
      const preferNew = shouldPreferCandidate(prev, norm, isIncoming);
      const winner = preferNew ? norm : prev.ms;
      const loser = preferNew ? prev.ms : norm;
      const merged = {
        ...winner,
        firstStepIdx,
        ...(winner.detail || loser.detail ? { detail: winner.detail || loser.detail } : {}),
        ...(winner.evidenceRef || loser.evidenceRef ? { evidenceRef: winner.evidenceRef || loser.evidenceRef } : {}),
      };
      byKey.set(key, { ms: merged, seq: prev.seq });
    }
  };
  absorb(existingExplicit, false);
  absorb(incomingExplicit, true);
  return capAndSortStageEntries([...byKey.values()], cap);
}

function mergePlanLists(existingPlans, incomingPlans, dismissedSet, limit = MAX_PASSIVE_MILESTONES) {
  const cap = Math.max(1, Math.min(12, Math.floor(Number(limit) || MAX_PASSIVE_MILESTONES)));
  const incomingNorm = (Array.isArray(incomingPlans) ? incomingPlans : [])
    .map(normalizePassiveMilestone)
    .filter((m) => m && isPlanFallbackMilestone(m) && !dismissedSet.has(m.id));
  const incomingIds = new Set(incomingNorm.map((m) => m.id));
  const hasIncoming = incomingNorm.length > 0;
  const byId = new Map();
  let seq = 0;
  const absorb = (arr, isIncoming) => {
    for (const raw of Array.isArray(arr) ? arr : []) {
      const norm = isIncoming ? raw : normalizePassiveMilestone(raw);
      if (!norm || !isPlanFallbackMilestone(norm) || dismissedSet.has(norm.id)) continue;
      if (!isIncoming && hasIncoming && !incomingIds.has(norm.id) && norm.status !== 'done') continue;
      const prev = byId.get(norm.id);
      if (!prev) {
        byId.set(norm.id, { ms: norm, seq: seq += 1 });
        continue;
      }
      const firstStepIdx = Math.min(prev.ms.firstStepIdx, norm.firstStepIdx);
      const preferNew = shouldPreferCandidate(prev, norm, isIncoming);
      const winner = preferNew ? norm : prev.ms;
      const loser = preferNew ? prev.ms : norm;
      const subSteps = winner.subSteps?.length ? winner.subSteps : loser.subSteps;
      const detail = winner.detail || loser.detail;
      byId.set(norm.id, {
        seq: prev.seq,
        ms: {
          ...winner,
          firstStepIdx,
          ...(subSteps?.length ? { subSteps } : {}),
          ...(detail ? { detail } : {}),
        },
      });
    }
  };
  absorb(existingPlans, false);
  absorb(incomingNorm, true);
  return capAndSortStageEntries([...byId.values()], cap);
}

export function mergePassiveMilestones(existingMilestones, incomingMilestones, dismissedIds = [], limit = MAX_PASSIVE_MILESTONES) {
  const dismissedSet = dismissedIds instanceof Set ? dismissedIds : new Set(Array.isArray(dismissedIds) ? dismissedIds : []);
  const cap = Math.max(1, Math.min(12, Math.floor(Number(limit) || MAX_PASSIVE_MILESTONES)));
  const incomingArr = Array.isArray(incomingMilestones) ? incomingMilestones : [];
  const existingArr = Array.isArray(existingMilestones) ? existingMilestones : [];

  if (incomingArr.some(isPlanFallbackMilestone) || (incomingArr.length === 0 && existingArr.some(isPlanFallbackMilestone))) {
    return mergePlanLists(existingArr.filter(isPlanFallbackMilestone), incomingArr.filter(isPlanFallbackMilestone), dismissedSet, cap);
  }

  const incomingNorm = incomingArr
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
      if (!isIncoming && hasIncoming && !incomingKeys.has(key) && norm.status !== 'done') continue;
      const prev = byTitle.get(key);
      if (!prev) {
        byTitle.set(key, { ms: norm, isIncoming, seq: i });
        continue;
      }
      if (shouldPreferCandidate(prev, norm, isIncoming)) {
        byTitle.set(key, { ms: norm, isIncoming, seq: i });
      }
    }
  };
  absorb(existingArr, false);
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

export function mergeMilestones(existingMilestones, { explicit = [], passive = [] } = {}, dismissedIds = [], opts = {}) {
  const dismissedSet = dismissedIds instanceof Set ? dismissedIds : new Set(Array.isArray(dismissedIds) ? dismissedIds : []);
  const existingArr = Array.isArray(existingMilestones) ? existingMilestones : [];
  const incomingExplicitNorm = (Array.isArray(explicit) ? explicit : []).map(normalizeExplicitMilestone).filter(Boolean);
  const existingExplicitActive = existingArr
    .filter(isExplicitMilestone)
    .map(normalizeExplicitMilestone)
    .filter((m) => m && !dismissedSet.has(m.id));

  if (incomingExplicitNorm.length > 0 || existingExplicitActive.length > 0) {
    return mergeExplicitLists(
      existingExplicitActive,
      incomingExplicitNorm,
      dismissedSet,
      opts.explicitLimit || MAX_EXPLICIT_MILESTONES
    );
  }

  const passiveLimit = opts.passiveLimit || MAX_PASSIVE_MILESTONES;
  const incomingPassiveArr = Array.isArray(passive) ? passive : [];
  const existingPassiveArr = existingArr.filter((m) => m && !isExplicitMilestone(m));
  if (incomingPassiveArr.some(isPlanFallbackMilestone)) {
    return mergePlanLists(
      existingPassiveArr.filter(isPlanFallbackMilestone),
      incomingPassiveArr.filter(isPlanFallbackMilestone),
      dismissedSet,
      passiveLimit
    );
  }
  return mergePassiveMilestones(existingPassiveArr, incomingPassiveArr, dismissedSet, passiveLimit);
}
