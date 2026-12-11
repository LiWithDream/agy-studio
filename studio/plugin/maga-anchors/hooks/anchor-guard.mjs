#!/usr/bin/env node
/**
 * Zero-External-Dep Antigravity Hook Engine for `maga-anchors` (`PreToolUse`, `PostToolUse`, `PreInvocation`, `Stop`).
 *
 * Pillar 1: Counts compaction generation `G` (`step_type = 23` / `CHECKPOINT`) at `Stop` and queues zero-model-token
 *           `metadata.user_markdown` handoff notices for `PreInvocation` `injectSteps` delivery when `G >= 3`.
 * Pillar 2: Zero-LLM `.agents/locks.json` `PreToolUse` `force_ask` speed-bump guard + deterministic `>= 3`
 *           consecutive failure-signature escalation to `opus-gate` `debug`.
 * (Heuristic transcript correction-proposal extraction was retired in AGY Studio v2.0.)
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import {
  CASE_INSENSITIVE_FS, CHARTER_ID_PREFIXES, CONSENT_TTL_MS, findFastUpwardLocks, getSafeCid,
  hasValidLockedFileConsent, isAnchorsEnabled, isInsideDirPath, isReadOnlyShellInspection,
  isSafeBoundedRegex, isZhUiConfigured, loadConvAnchorState, matchesShellScope, normalizeLocksSchema,
  normalizeRelCompare, readCompactionGenerationCount, readJsonSafe, redactSensitiveText,
  renameWithWinRetry, resolveAnchorPaths, resolveProjectShellLocksMode, sha1Short, writeAtomicJson,
} from './lib/anchor-paths.mjs';

export { CHARTER_ID_PREFIXES, readCompactionGenerationCount, redactSensitiveText, renameWithWinRetry, resolveAnchorPaths, sha1Short };

const req = createRequire(import.meta.url);
const modCache = new Map();
const LAZY_MODULES = {
  reanchor: ['./lib/reanchor.mjs', () => import('./lib/reanchor.mjs')],
  'pulse-adoption': ['./lib/pulse-adoption.mjs', () => import('./lib/pulse-adoption.mjs')],
};
function loadModSync(key) {
  let mod = modCache.get(key);
  if (!mod) modCache.set(key, (mod = req(LAZY_MODULES[key][0])));
  return mod;
}
async function loadModAsync(key) {
  let mod = modCache.get(key);
  if (!mod) modCache.set(key, (mod = await LAZY_MODULES[key][1]()));
  return mod;
}
let cachedDatabaseSync;
let databaseSyncLoaded = false;
function getDatabaseSync() {
  if (databaseSyncLoaded) return cachedDatabaseSync;
  databaseSyncLoaded = true;
  try { cachedDatabaseSync = req('node:sqlite').DatabaseSync || null; } catch { cachedDatabaseSync = null; }
  return cachedDatabaseSync;
}
export function evaluateHighWaterCaptureNudge(...args) { return loadModSync('reanchor').evaluateHighWaterCaptureNudge(...args); }
export function evaluateOptInRepoEscort(...args) { return loadModSync('reanchor').evaluateOptInRepoEscort(...args); }
export function evaluatePostCompactionReanchor(...args) { return loadModSync('reanchor').evaluatePostCompactionReanchor(...args); }
const ANCHOR_RECORD_DIRECT_TOOL_RE =
  /^(?:(?:default_api:)?(?:mcp_maga-anchors(?:_maga-anchors)?_anchor_record|maga-anchors[:/.]anchor_record)|anchor_record)$/;
const ANCHOR_NOMINATION_ID_RE = /"nominationId"\s*:\s*"(nom:[0-9a-f]{8,24})"/i;
const ANCHOR_RECEIPT_FULL_NOTE = 'Nomination received; daemon verifies trajectory authority before durable commit.';
const ANCHOR_RECEIPT_KINDS = new Set(['user_veto', 'verified_dead_end', 'quant_anchor']);
const ANCHOR_TRANSCRIPT_HDR_RE = /^(?:Created At:|Completed At:|Completed$|Status:)/i;
function mayBeAnchorRecordTool(toolName) {
  return toolName === 'call_mcp_tool' || ANCHOR_RECORD_DIRECT_TOOL_RE.test(toolName);
}
function extractVerifiedAnchorReceiptNominationId(content) {
  if (typeof content !== 'string' || !content || content.length > 1024 || !content.includes(ANCHOR_RECEIPT_FULL_NOTE)) return '';
  const lines = content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length || lines.length > 4) return '';
  let idx = 0;
  while (idx < lines.length - 1 && ANCHOR_TRANSCRIPT_HDR_RE.test(lines[idx])) idx += 1;
  if (idx !== lines.length - 1 || !lines[idx].startsWith('{') || !lines[idx].endsWith('}')) return '';
  try {
    const obj = JSON.parse(lines[idx]);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return '';
    if (obj.ok !== true || obj.received !== true || obj.note !== ANCHOR_RECEIPT_FULL_NOTE) return '';
    if (!ANCHOR_RECEIPT_KINDS.has(obj.kind) || (obj.scope !== 'session' && obj.scope !== 'repo')) return '';
    return typeof obj.nominationId === 'string' && /^nom:[0-9a-f]{8,24}$/i.test(obj.nominationId) ? obj.nominationId.toLowerCase() : '';
  } catch { return ''; }
}
function extractNominationIdFromToolResult(outText, toolResult) {
  if (toolResult && typeof toolResult === 'object') {
    const direct = String(toolResult.nominationId || '').trim();
    if (/^nom:[0-9a-f]{8,24}$/i.test(direct)) return direct.toLowerCase();
  }
  const m = String(outText || '').match(ANCHOR_NOMINATION_ID_RE);
  return m?.[1] ? m[1].toLowerCase() : '';
}

const FILE_EDIT_TOOLS = new Set(['edit_file', 'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content']);
const MAX_TAIL_READ_BYTES = 512 * 1024;
const MAX_ZOMBIE_TAIL_BYTES = 256 * 1024;
const MAX_CRON_SCAN_BYTES = 8 * 1024 * 1024;
const MAX_KNOWN_CRON_TASKS = 32;
const ACTION_LOOP_THRESHOLD = 3;
const realpathNative = fs.realpathSync.native || fs.realpathSync;
const DELEGATED_MUTATION_TOOLS = new Set(['invoke_subagent', 'run_workflow', 'swarm', 'schedule']);

function countConversationUserTurnsFast(cid, payload, paths) {
  let tfPath = '';
  if (typeof payload?.transcriptPath === 'string' && payload.transcriptPath.trim()) {
    const candidate = payload.transcriptPath.trim();
    if (fs.existsSync(candidate)) tfPath = candidate;
  }
  if (!tfPath && cid && paths?.brainDir) {
    const full = path.join(paths.brainDir, cid, '.system_generated', 'logs', 'transcript_full.jsonl');
    const compact = path.join(paths.brainDir, cid, '.system_generated', 'logs', 'transcript.jsonl');
    if (fs.existsSync(full)) tfPath = full;
    else if (fs.existsSync(compact)) tfPath = compact;
  }
  if (!tfPath) return { found: false, count: 0, latestUserTs: 0 };
  let fd = null;
  try {
    const st = fs.statSync(tfPath);
    if (!st.isFile() || st.size <= 0) return { found: false, count: 0, latestUserTs: st.mtimeMs || 0 };
    fd = fs.openSync(tfPath, 'r');
    const maxBytes = Math.min(st.size, 256 * 1024);
    const buf = Buffer.allocUnsafe(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, st.size - maxBytes);
    if (n <= 0) return { found: false, count: 0, latestUserTs: 0 };
    const lines = buf.subarray(0, n).toString('utf8').split(/\r?\n/).filter(Boolean);
    let count = 0;
    let latestUserTs = 0;
    for (const line of lines) {
      if (!line.includes('"USER_INPUT"')) continue;
      try {
        const parsed = JSON.parse(line);
        if ((parsed?.source === 'USER_EXPLICIT' || parsed?.source === 'USER') && parsed?.type === 'USER_INPUT') {
          const text = String(parsed.content || '');
          // Ignore synthetic <SYSTEM_MESSAGE> timer wakeups when counting genuine human turns
          if (!/^The following is a <SYSTEM_MESSAGE>/i.test(text.trim())) {
            count += 1;
            const parsedTs = parsed.created_at ? Date.parse(parsed.created_at) : 0;
            if (Number.isFinite(parsedTs) && parsedTs > latestUserTs) latestUserTs = parsedTs;
          }
        }
      } catch {}
    }
    return { found: true, count, latestUserTs };
  } catch {
    return { found: false, count: 0, latestUserTs: 0 };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function parseTranscriptArgString(raw) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
      try {
        const unquoted = JSON.parse(trimmed);
        if (typeof unquoted === 'string') return unquoted;
      } catch {}
      return trimmed.slice(1, -1);
    }
    return trimmed;
  }
  if (raw === null || raw === undefined) return '';
  return String(raw);
}

function parseTranscriptArgBool(raw) {
  if (typeof raw === 'boolean') return raw;
  const s = parseTranscriptArgString(raw).trim().toLowerCase();
  return s === 'true' || s === '1';
}

function canonicalTaskIdKeys(cid, taskId) {
  const raw = String(taskId || '').trim();
  if (!raw) return [];
  const shortId = raw.includes('/') ? raw.split('/').pop() : raw;
  const fullId = cid && /^task-\d+$/i.test(shortId) ? `${cid}/${shortId}` : raw;
  return Array.from(new Set([raw, fullId, shortId].filter(Boolean)));
}

function extractTaskIdFromOutput(outText, toolResult, cid, { allowBareTaskId = true } = {}) {
  if (toolResult && typeof toolResult === 'object') {
    const direct = toolResult.taskId || toolResult.TaskId || toolResult.task_id || toolResult.id;
    if (typeof direct === 'string' && direct.trim()) return direct.trim();
  }
  const text = String(outText || '');
  if (!text) return '';
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed);
      const val = obj?.taskId || obj?.TaskId || obj?.task_id || obj?.id;
      if (typeof val === 'string' && val.trim()) return val.trim();
    } catch {}
  }
  const explicitMatch =
    text.match(/\btask\s*id\s*[:=]\s*["']?([A-Za-z0-9_-]{4,128}\/task-\d+|task-\d+)["']?/i) ||
    text.match(/\bTaskId\s*[:=]\s*["']?([A-Za-z0-9_-]{4,128}\/task-\d+|task-\d+)["']?/i);
  if (explicitMatch?.[1]) return explicitMatch[1];
  if (cid) {
    const escCid = cid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const cidMatch = text.match(new RegExp(`(?:^|[^A-Za-z0-9_-])(${escCid}\\/task-\\d+)\\b`, 'i'));
    if (cidMatch?.[1]) return cidMatch[1];
  }
  const anyScoped = text.match(/\b([A-Za-z0-9_-]{4,128}\/task-\d+)\b/i);
  if (anyScoped?.[1]) return anyScoped[1];
  if (allowBareTaskId) {
    const bare = text.match(/\b(task-\d+)\b/i);
    if (bare?.[1]) return bare[1];
  }
  return '';
}

function pruneBoundedTimestampMap(obj, maxEntries = MAX_KNOWN_CRON_TASKS) {
  if (!obj || typeof obj !== 'object') return {};
  const entries = Object.entries(obj);
  if (entries.length <= maxEntries) return obj;
  entries.sort((a, b) => {
    const ta = typeof a[1] === 'number' ? a[1] : Number(a[1]?.recordedAt || 0);
    const tb = typeof b[1] === 'number' ? b[1] : Number(b[1]?.recordedAt || 0);
    return ta - tb;
  });
  return Object.fromEntries(entries.slice(-maxEntries));
}

function recordKnownCronTask(state, taskId, info) {
  const tid = String(taskId || '').trim();
  if (!tid || !state || typeof state !== 'object') return false;
  if (!state.knownCronTaskIds || typeof state.knownCronTaskIds !== 'object') state.knownCronTaskIds = {};
  const recordedAt = Number(info?.recordedAt) || Date.now();
  const createdAt = Number(info?.createdAt) > 0 ? Number(info.createdAt) : 0;
  state.knownCronTaskIds[tid] = {
    cron: Boolean(info?.cron),
    daemon: Boolean(info?.daemon),
    recordedAt,
    createdAt,
    fromScan: Boolean(info?.fromScan),
  };
  state.knownCronTaskIds = pruneBoundedTimestampMap(state.knownCronTaskIds, MAX_KNOWN_CRON_TASKS);
  return true;
}

function isConversationArchivedPbtxt(cid, paths) {
  if (!cid || !paths?.annotationsDir) return false;
  const pbPath = path.join(paths.annotationsDir, `${cid}.pbtxt`);
  if (!fs.existsSync(pbPath)) return false;
  let fd = null;
  try {
    const st = fs.statSync(pbPath);
    if (!st.isFile() || st.size <= 0) return false;
    const len = Math.min(st.size, 64 * 1024);
    const buf = Buffer.allocUnsafe(len);
    fd = fs.openSync(pbPath, 'r');
    const n = fs.readSync(fd, buf, 0, len, 0);
    if (n <= 0) return false;
    return /\barchived\s*:\s*true\b/i.test(buf.subarray(0, n).toString('utf8'));
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function resolveTranscriptCandidates(cid, payload, paths) {
  const out = [];
  const seen = new Set();
  const pushIfExists = (p) => {
    if (!p || typeof p !== 'string') return;
    const trimmed = p.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    try {
      if (fs.existsSync(trimmed) && fs.statSync(trimmed).isFile()) out.push(trimmed);
    } catch {}
  };
  const explicit = typeof payload?.transcriptPath === 'string' ? payload.transcriptPath.trim() : '';
  if (explicit) {
    const dir = path.dirname(explicit);
    // Prefer compact `transcript.jsonl` over `transcript_full.jsonl` so bulky thinking blobs
    // do not crowd out recent SYSTEM_MESSAGE cron wakeups inside the bounded tail window.
    if (path.basename(explicit) === 'transcript_full.jsonl') {
      pushIfExists(path.join(dir, 'transcript.jsonl'));
      pushIfExists(explicit);
    } else {
      pushIfExists(explicit);
      pushIfExists(path.join(dir, 'transcript.jsonl'));
      pushIfExists(path.join(dir, 'transcript_full.jsonl'));
    }
  }
  if (cid && paths?.brainDir) {
    const logsDir = path.join(paths.brainDir, cid, '.system_generated', 'logs');
    pushIfExists(path.join(logsDir, 'transcript.jsonl'));
    pushIfExists(path.join(logsDir, 'transcript_full.jsonl'));
  }
  return out;
}

function readTranscriptTailLines(filePath, maxBytes = MAX_ZOMBIE_TAIL_BYTES) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  let fd = null;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0) return [];
    const readLen = Math.min(st.size, maxBytes);
    const startOffset = st.size - readLen;
    const buf = Buffer.allocUnsafe(readLen);
    fd = fs.openSync(filePath, 'r');
    const n = fs.readSync(fd, buf, 0, readLen, startOffset);
    if (n <= 0) return [];
    let slice = buf.subarray(0, n);
    if (startOffset > 0) {
      const firstNl = slice.indexOf(0x0a);
      if (firstNl === -1) return [];
      slice = slice.subarray(firstNl + 1);
    }
    return slice.toString('utf8').split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function extractSenderTaskId(parsed, cid) {
  const content = String(parsed?.content || '');
  for (const m of content.matchAll(/\bsender=([^\s\]<>"]+)/gi)) {
    const candidate = m?.[1] || '';
    const tm = candidate.match(/^(?:([A-Za-z0-9_-]{4,128})\/)?(task-\d+)$/i);
    if (!tm) continue;
    if (tm[1] && tm[1] !== cid) continue;
    return tm[1] ? `${tm[1]}/${tm[2]}` : tm[2];
  }
  const fallback = typeof parsed?.sender === 'string' ? parsed.sender.trim() : '';
  const fm = fallback.match(/^(?:([A-Za-z0-9_-]{4,128})\/)?(task-\d+)$/i);
  if (!fm || (fm[1] && fm[1] !== cid)) return '';
  return fm[1] ? `${fm[1]}/${fm[2]}` : fm[2];
}

function isHumanNewerThanEvent(userEv, sysEv) {
  if (!userEv || !sysEv) return false;
  if (userEv.ts > 0 && sysEv.ts > 0 && userEv.ts !== sysEv.ts) return userEv.ts > sysEv.ts;
  if (userEv.stepIdx >= 0 && sysEv.stepIdx >= 0 && userEv.stepIdx !== sysEv.stepIdx) {
    return userEv.stepIdx > sysEv.stepIdx;
  }
  return userEv.lineIdx > sysEv.lineIdx;
}

function findManageTaskKillAfter(parsedRows, afterIdx, cid, taskId) {
  const targetKeys = new Set(canonicalTaskIdKeys(cid, taskId).map((k) => k.toLowerCase()));
  for (let i = afterIdx + 1; i < parsedRows.length; i += 1) {
    const row = parsedRows[i];
    if (!row || row.type !== 'PLANNER_RESPONSE') continue;
    const tcs = Array.isArray(row.tool_calls) ? row.tool_calls : Array.isArray(row.toolCalls) ? row.toolCalls : [];
    for (const tc of tcs) {
      if (String(tc?.name || '').trim().toLowerCase() !== 'manage_task') continue;
      const a = tc?.args && typeof tc.args === 'object' ? tc.args : {};
      const act = parseTranscriptArgString(a.Action ?? a.action ?? '').trim().toLowerCase();
      const tid = parseTranscriptArgString(a.TaskId ?? a.taskId ?? a.task_id ?? '').trim().toLowerCase();
      if (act === 'kill' && tid && targetKeys.has(tid)) return true;
    }
  }
  return false;
}

function scanTranscriptForTaskCronMeta(filePaths, cid, taskId, maxBytesTotal = MAX_CRON_SCAN_BYTES) {
  const targetKeys = new Set(canonicalTaskIdKeys(cid, taskId).map((k) => k.toLowerCase()));
  const numMatch = String(taskId || '').match(/task-(\d+)$/i);
  const targetTaskNum = numMatch ? parseInt(numMatch[1], 10) : null;
  let remainingBudget = maxBytesTotal;

  for (const filePath of filePaths) {
    if (remainingBudget <= 0) break;
    let fd = null;
    try {
      const st = fs.statSync(filePath);
      if (!st.isFile() || st.size <= 0) continue;
      const scanSize = Math.min(st.size, remainingBudget);
      const startOffset = st.size - scanSize;
      remainingBudget -= scanSize;

      fd = fs.openSync(filePath, 'r');
      const chunkSize = 256 * 1024;
      let pos = startOffset;
      let carry = '';
      let skippedPrefix = startOffset > 0;
      let pendingTools = [];
      let toolCursor = 0;
      const scheduleCalls = [];
      let sawGenericTask = false;
      let sawBgRunCmd = false;

      const processLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed) return null;
        if (!trimmed.includes('"PLANNER_RESPONSE"') && !trimmed.includes('"GENERIC"')) return null;
        let row = null;
        try {
          row = JSON.parse(trimmed);
        } catch {
          return null;
        }
        if (!row || typeof row !== 'object') return null;

        if (row.type === 'PLANNER_RESPONSE') {
          const rowTs = row.created_at ? Date.parse(row.created_at) || 0 : 0;
          const tcs = Array.isArray(row.tool_calls) ? row.tool_calls : Array.isArray(row.toolCalls) ? row.toolCalls : [];
          pendingTools = tcs.map((tc) => {
            const name = String(tc?.name || '').trim().toLowerCase();
            const a = tc?.args && typeof tc.args === 'object' ? tc.args : {};
            if (name === 'schedule') {
              const cronExpr = parseTranscriptArgString(a.CronExpression ?? a.cronExpression ?? '').trim();
              const isDaemon = parseTranscriptArgBool(a.IsDaemon ?? a.isDaemon ?? false);
              const entry = {
                name: 'schedule',
                cron: Boolean(cronExpr),
                daemon: isDaemon,
                ts: rowTs,
                stepIdx: Number.isInteger(row.step_index) ? row.step_index : -1,
              };
              scheduleCalls.push(entry);
              return entry;
            }
            if (name === 'run_command' && (a.WaitMsBeforeAsync !== undefined || a.IsDaemon !== undefined)) {
              sawBgRunCmd = true;
            }
            return { name, cron: false, daemon: false, ts: rowTs, stepIdx: Number.isInteger(row.step_index) ? row.step_index : -1 };
          });
          toolCursor = 0;
          return null;
        }

        if (row.type === 'GENERIC') {
          const meta = toolCursor < pendingTools.length ? pendingTools[toolCursor++] : null;
          const rowTs = row.created_at ? Date.parse(row.created_at) || 0 : 0;
          const contentStr = String(row.content || '');
          const foundTid = extractTaskIdFromOutput(contentStr, null, cid, { allowBareTaskId: false });
          if (foundTid) {
            sawGenericTask = true;
            if (targetKeys.has(foundTid.toLowerCase())) {
              if (meta) {
                return { cron: meta.name === 'schedule' && meta.cron, daemon: meta.daemon, createdAt: meta.ts || rowTs };
              }
              if (/Task Description:\s*Cron:/i.test(contentStr)) {
                return { cron: true, daemon: /\bIsDaemon:\s*true\b/i.test(contentStr), createdAt: rowTs };
              }
            }
          } else if (
            meta &&
            (meta.name === 'schedule' || meta.name === 'run_command') &&
            targetTaskNum !== null &&
            Number.isInteger(row.step_index) &&
            row.step_index === targetTaskNum
          ) {
            return { cron: meta.name === 'schedule' && meta.cron, daemon: meta.daemon, createdAt: meta.ts || rowTs };
          }
        }
        return null;
      };

      const endOffset = startOffset + scanSize;
      const decoder = new StringDecoder('utf8');
      while (pos < endOffset) {
        const toRead = Math.min(chunkSize, endOffset - pos);
        const buf = Buffer.allocUnsafe(toRead);
        const n = fs.readSync(fd, buf, 0, toRead, pos);
        if (n <= 0) break;
        pos += n;
        const text = carry + decoder.write(buf.subarray(0, n));
        const parts = text.split(/\r?\n/);
        carry = parts.pop() || '';
        for (const part of parts) {
          if (skippedPrefix) {
            skippedPrefix = false;
            continue;
          }
          const matched = processLine(part);
          if (matched) return matched;
        }
      }
      carry += decoder.end();
      if (carry && !skippedPrefix) {
        const matched = processLine(carry);
        if (matched) return matched;
      }

      if (!sawGenericTask) {
        if (targetTaskNum !== null) {
          const byStep = scheduleCalls.find((sc) => sc.stepIdx === targetTaskNum - 1 || sc.stepIdx === targetTaskNum);
          if (byStep) return { cron: byStep.cron, daemon: byStep.daemon, createdAt: byStep.ts || 0 };
        }
        if (scheduleCalls.length === 1 && !sawBgRunCmd) {
          return { cron: scheduleCalls[0].cron, daemon: scheduleCalls[0].daemon, createdAt: scheduleCalls[0].ts || 0 };
        }
      }
    } catch {
      continue;
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
    }
  }
  return null;
}

export function inspectZombieStandingCron(cid, payload, paths, state, opts = {}) {
  const safeCid = getSafeCid(cid);
  if (!safeCid) return { active: false };
  if (payload && typeof payload === 'object') {
    if (payload.isSubagent === true) return { active: false, reason: 'child_conversation' };
    const rawParent = String(payload.parentConversationId || payload.parent_conversation_id || '').trim();
    if (rawParent && rawParent !== safeCid) return { active: false, reason: 'child_conversation' };
  }

  const toCid = String(state?.retiredParentSchedules?.toCid || '').trim();
  const hasRetired = Boolean(toCid);
  const isArchived = isConversationArchivedPbtxt(safeCid, paths);
  if (!hasRetired && !isArchived) return { active: false };

  if (opts.isChildKnown !== false && isChildConversation(safeCid, payload, opts)) {
    return { active: false, reason: 'child_conversation' };
  }

  const candidates = resolveTranscriptCandidates(safeCid, payload, paths);
  const tailLines = candidates.length > 0 ? readTranscriptTailLines(candidates[0], MAX_ZOMBIE_TAIL_BYTES) : [];
  const parsedRows = [];
  let latestUser = null;
  let latestSystemTick = null;
  let latestSystemRowIdx = -1;

  for (let i = 0; i < tailLines.length; i += 1) {
    let row = null;
    try {
      row = JSON.parse(tailLines[i]);
    } catch {
      parsedRows.push(null);
      continue;
    }
    parsedRows.push(row);
    if (!row || typeof row !== 'object') continue;
    const stepIdx = Number.isInteger(row.step_index) ? row.step_index : -1;
    const parsedTs = row.created_at ? Date.parse(row.created_at) : 0;
    const ts = Number.isFinite(parsedTs) ? parsedTs : 0;

    if ((row.source === 'USER_EXPLICIT' || row.source === 'USER') && row.type === 'USER_INPUT') {
      const content = String(row.content || '').trim();
      if (!/^The following is a <SYSTEM_MESSAGE>/i.test(content)) {
        latestUser = { ts, stepIdx, lineIdx: i };
      }
      continue;
    }
    if (row.type === 'SYSTEM_MESSAGE' && (!row.source || row.source === 'SYSTEM')) {
      const taskId = extractSenderTaskId(row, safeCid);
      if (taskId) {
        latestSystemTick = { taskId, ts, stepIdx, lineIdx: i };
        latestSystemRowIdx = parsedRows.length - 1;
      }
    }
  }

  if (!latestSystemTick) {
    const retiredAt = Number(state?.retiredParentSchedules?.retiredAt || 0);
    const humanRecent = Boolean(latestUser && retiredAt > 0 && latestUser.ts > retiredAt + 500);
    if (humanRecent) return { active: false, humanActiveThisTurn: true, reason: 'human_active' };
    return { active: false, reason: 'no_cron_tick', legacyScheduleHandover: hasRetired };
  }

  if (isHumanNewerThanEvent(latestUser, latestSystemTick)) {
    return { active: false, humanActiveThisTurn: true, reason: 'human_active' };
  }

  const tickStepKey = `${latestSystemTick.stepIdx >= 0 ? `s${latestSystemTick.stepIdx}` : `l${latestSystemTick.lineIdx}`}:${latestSystemTick.ts}`;
  const unknownTickKey = `${latestSystemTick.taskId}:${tickStepKey}`;
  const keys = canonicalTaskIdKeys(safeCid, latestSystemTick.taskId);
  let taskMeta = null;
  for (const k of keys) {
    const hit = state?.knownCronTaskIds?.[k];
    if (hit && typeof hit === 'object') {
      taskMeta = hit;
      break;
    }
  }

  let stateDirty = false;
  if (!taskMeta) {
    if (state?.lastUnknownCronTick === unknownTickKey) {
      return { active: false, reason: 'unknown_task', legacyScheduleHandover: hasRetired, stateDirty: false };
    }
    const scanned = scanTranscriptForTaskCronMeta(candidates, safeCid, latestSystemTick.taskId, MAX_CRON_SCAN_BYTES);
    if (!scanned) {
      if (state && typeof state === 'object') {
        state.lastUnknownCronTick = unknownTickKey;
        stateDirty = true;
      }
      return { active: false, reason: 'unknown_task', legacyScheduleHandover: hasRetired, stateDirty };
    }
    const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
    recordKnownCronTask(state, latestSystemTick.taskId, {
      cron: scanned.cron,
      daemon: scanned.daemon,
      recordedAt: now,
      createdAt: scanned.createdAt || 0,
      fromScan: true,
    });
    taskMeta = {
      cron: scanned.cron,
      daemon: scanned.daemon,
      createdAt: scanned.createdAt || 0,
      fromScan: true,
    };
    stateDirty = true;
  }

  const retiredAt = Number(state?.retiredParentSchedules?.retiredAt || 0);
  const taskCreatedAt = Number(taskMeta.createdAt || (taskMeta.fromScan ? 0 : taskMeta.recordedAt) || 0);
  if (hasRetired && retiredAt > 0 && taskCreatedAt > retiredAt + 500) {
    return { active: false, reason: 'created_after_retirement', stateDirty };
  }

  // Exempt IsDaemon=true ONLY on archived_soft (intentional standalone archived automations);
  // on retired_deny (explicit milestone handoff schedule retirement), intercept any CronExpression task.
  if (taskMeta.daemon === true && !hasRetired) {
    return { active: false, reason: 'daemon_cron', stateDirty };
  }
  if (taskMeta.cron !== true) {
    return { active: false, reason: 'non_standing_cron', stateDirty };
  }

  let killedInCurrentTick = findManageTaskKillAfter(parsedRows, latestSystemRowIdx, safeCid, latestSystemTick.taskId);
  if (!killedInCurrentTick && state?.killedCronTaskIds && latestSystemTick.ts > 0) {
    for (const k of keys) {
      const killedAt = Number(state.killedCronTaskIds[k] || 0);
      if (killedAt > 0 && killedAt >= latestSystemTick.ts) {
        killedInCurrentTick = true;
        break;
      }
    }
  }

  return {
    active: true,
    mode: hasRetired ? 'retired_deny' : 'archived_soft',
    taskId: latestSystemTick.taskId,
    toCid,
    tickStepKey,
    killedInCurrentTick,
    stateDirty,
  };
}

function buildZombieCronPreInvocationDirective(zombie) {
  return (
    `[AGY Studio Zombie Cron Guard · Schedule Handover] This handed-off conversation (successor: conversation://${zombie.toCid}) ` +
    `was woken by retired standing cron \`${zombie.taskId}\`. ` +
    `You MUST immediately call \`manage_task({ Action: "kill", TaskId: "${zombie.taskId}" })\` and end your turn without running any other tools or work.`
  );
}

function enqueuePendingUserNotice(state, notice) {
  const clean = typeof notice === 'string' ? notice.trim() : '';
  if (!clean || !state || typeof state !== 'object') return false;
  const list = Array.isArray(state.pendingUserNotices)
    ? state.pendingUserNotices.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean)
    : [];
  if (list.includes(clean)) {
    state.pendingUserNotices = list;
    return false;
  }
  list.push(clean);
  state.pendingUserNotices = list.slice(-8);
  return true;
}

export function evaluateLocksPreToolUse(payload, opts = {}) {
  const paths = resolveAnchorPaths(opts);
  if (!isAnchorsEnabled(paths.prefsFile)) return { decision: 'allow' };

  const args = payload?.toolCall?.args && typeof payload.toolCall.args === 'object' ? payload.toolCall.args : {};
  const rawCwd = args.Cwd || args.cwd || payload?.cwd || process.cwd();
  const toolName = String(payload?.toolCall?.name || '').toLowerCase();
  const cid = getSafeCid(payload?.conversationId);
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();

  if (cid) {
    const { stateFile, state: handoffConvState } = loadConvAnchorState(paths.pluginDataDir, cid, paths.anchorsDataDir);

    // 0a. Zombie Standing Cron & Parent Schedule Handover Guard (single-turn human reply exempt without deleting state)
    if (toolName !== 'manage_task') {
      const zombie = inspectZombieStandingCron(cid, payload, paths, handoffConvState, opts);
      if (zombie.active && zombie.mode === 'retired_deny' && !zombie.killedInCurrentTick) {
        handoffConvState.zombieCronDenyCount = (Number(handoffConvState.zombieCronDenyCount) || 0) + 1;
        try {
          writeAtomicJson(stateFile, handoffConvState);
        } catch {}
        return {
          decision: 'deny',
          reason:
            `[AGY Studio Schedule Handover] This parent conversation was handed off to conversation://${zombie.toCid} ` +
            `and woken by standing cron \`${zombie.taskId}\`. Do NOT execute tools here; immediately call ` +
            `\`manage_task({ Action: "kill", TaskId: "${zombie.taskId}" })\` and end your turn.`,
        };
      }
      if (zombie.stateDirty) {
        try {
          writeAtomicJson(stateFile, handoffConvState);
        } catch {}
      }
      if (zombie.legacyScheduleHandover) {
        const targetToCid = String(handoffConvState.retiredParentSchedules.toCid);
        const isRoCmd =
          toolName === 'run_command' && isReadOnlyShellInspection(String(args.CommandLine || args.command || ''));
        if (!isRoCmd && (FILE_EDIT_TOOLS.has(toolName) || toolName === 'run_command' || DELEGATED_MUTATION_TOOLS.has(toolName))) {
          return {
            decision: 'deny',
            reason: `[AGY Studio Schedule Handover] This parent conversation was handed off to conversation://${targetToCid} with schedule retirement enabled. Do NOT execute mutating/remote commands here; call manage_task(Action="kill") on any active schedules and end your turn.`,
          };
        }
      }
    }

    // 0b. DISCUSS_PENDING Anti-Premature-Execution Gate (I10 fail-soft if transcript unreadable or TTL expired)
    if (handoffConvState?.pendingDiscussionGate?.active === true) {
      const createdAt = Number(handoffConvState.pendingDiscussionGate.createdAt || 0);
      const ttlExpired = createdAt > 0 && now - createdAt > CONSENT_TTL_MS;
      const turnInfo = countConversationUserTurnsFast(cid, payload, paths);
      if (!turnInfo.found || ttlExpired || turnInfo.count >= 2) {
        if (ttlExpired || turnInfo.count >= 2) {
          handoffConvState.pendingDiscussionGate = {
            ...handoffConvState.pendingDiscussionGate,
            active: false,
            clearedAt: now,
          };
          try {
            writeAtomicJson(stateFile, handoffConvState);
          } catch {}
        }
      } else if (FILE_EDIT_TOOLS.has(toolName) || DELEGATED_MUTATION_TOOLS.has(toolName)) {
        return {
          decision: 'deny',
          reason:
            '[AGY Studio Handoff Gate · DISCUSS_PENDING] The prior conversation ended with an unconfirmed proposal/options. Present a concise summary of the options and wait for explicit user confirmation before editing files or spawning subagents/tasks.',
        };
      } else if (toolName === 'run_command') {
        const cmd = String(args.CommandLine || args.command || '');
        if (!isReadOnlyShellInspection(cmd)) {
          return {
            decision: 'deny',
            reason:
              '[AGY Studio Handoff Gate · DISCUSS_PENDING] The prior conversation ended with an unconfirmed proposal/options. Only read-only ground-truth checks are allowed right now; wait for explicit user confirmation in chat before running mutating commands or launching jobs.',
          };
        }
      }
    }
  }

  if (FILE_EDIT_TOOLS.has(toolName)) {
    const rawPath = args.Path || args.TargetFile || args.path || args.file_path || '';
    if (!rawPath || typeof rawPath !== 'string') return { decision: 'allow' };
    const absTarget = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(rawCwd, rawPath);

    // Scratch / artifact files outside the repo are unconditionally zero-friction.
    if (payload?.artifactDirectoryPath && isInsideDirPath(absTarget, payload.artifactDirectoryPath)) {
      return { decision: 'allow' };
    }

    // Strictly resolve upward ONLY from the edited target's directory — NEVER fall back to `rawCwd`!
    // Write-time content sanitization (`appliesTo: ['file']`) is retired here and enforced strictly at the Git commit/push boundary.
    const loaded = findFastUpwardLocks(path.dirname(absTarget));
    if (!loaded) return { decision: 'allow' };

    const { locks: rawLocks, locksRoot, topLevel, mainRoot } = loaded;
    const validRoots = [topLevel, mainRoot, locksRoot].filter(Boolean);
    if (!validRoots.some((r) => isInsideDirPath(absTarget, r))) {
      return { decision: 'allow' };
    }

    const locks = normalizeLocksSchema(rawLocks);
    const lockedFiles = locks.lockedFiles;
    const convState = cid ? loadConvAnchorState(paths.pluginDataDir, cid, paths.anchorsDataDir).state : null;
    for (const entry of lockedFiles) {
      const lockRelRaw = typeof entry?.path === 'string' ? entry.path.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') : '';
      if (!lockRelRaw) continue;
      const cmpLock = CASE_INSENSITIVE_FS ? lockRelRaw.toLowerCase() : lockRelRaw;
      for (const rootCand of validRoots) {
        const rel = normalizeRelCompare(absTarget, rootCand);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
        if (rel === cmpLock || rel.startsWith(`${cmpLock}/`)) {
          const consentKey = `lockedFile:${cmpLock}`;
          if (convState && hasValidLockedFileConsent(convState, consentKey, now)) {
            return { decision: 'allow' };
          }
          const quote = String(entry.quote || 'Locked by repository .agents/locks.json').slice(0, 220);
          const src = entry.source ? ` (${String(entry.source).slice(0, 40)})` : '';
          return {
            decision: 'force_ask',
            reason: `[AGY Studio Lock Guard] File '${lockRelRaw}' is locked${src}: "${quote}"`,
          };
        }
      }
    }
    return { decision: 'allow' };
  }

  if (toolName !== 'run_command') return { decision: 'allow' };

  // Zero-subprocess fast path (<0.2ms pure fs walk; zero git spawn when `.agents/locks.json` is absent)
  const loaded = findFastUpwardLocks(rawCwd);
  if (!loaded) return { decision: 'allow' };
  const locks = normalizeLocksSchema(loaded.locks);

  if (toolName === 'run_command') {
    // Launcher-enforced repos (such as remote-cluster experiments) validate invariants at launcher time,
    // never via scope-blind PreToolUse shell regexes.
    const shellLocksMode = resolveProjectShellLocksMode(rawCwd, paths.stateDir);
    if (shellLocksMode === 'launcher') {
      return { decision: 'allow' };
    }

    const cmd = String(args.CommandLine || args.command || '');
    if (!cmd) return { decision: 'allow' };

    // 1. Parameter locks (`KEY=val` or `--kebab-key val` / `--kebab-key=val`)
    const paramLocks = locks.paramLocks;
    for (const p of paramLocks) {
      if (p?.scope && !matchesShellScope(p.scope, cmd)) continue;
      const key = typeof p?.key === 'string' ? p.key.trim() : '';
      const expected = p?.expected !== undefined && p?.expected !== null ? String(p.expected).trim() : '';
      if (!key || !expected || !/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(key)) continue;
      const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const kebab = key.toLowerCase().replace(/_/g, '-').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const envAssignRe = new RegExp(`(?:^|[\\s;"'&|])${escapedKey}=([^\\s;"'&|]+)`, 'g');
      const flagAssignRe = new RegExp(`(?:^|[\\s;"'])--${kebab}(?:=|\\s+)([^\\s;"'&|]+)`, 'gi');

      for (const re of [envAssignRe, flagAssignRe]) {
        let m = null;
        while ((m = re.exec(cmd)) !== null) {
          const actual = String(m[1] || '').replace(/^['"]|['"]$/g, '').trim();
          if (actual && actual !== expected) {
            const quote = String(p.quote || `${key} is locked to ${expected}`).slice(0, 220);
            const src = p.source ? ` (${String(p.source).slice(0, 40)})` : '';
            return {
              decision: 'force_ask',
              reason: `[AGY Studio Lock Guard] '${key}=${actual}' overrides locked value '${expected}'${src}: "${quote}"`,
            };
          }
        }
      }
    }

    // 2. Banned dead-end / Tombstone patterns (`appliesTo` includes `'shell'`) — strictly honoring `scope`!
    const bannedPatterns = locks.bannedPatterns;
    for (const b of bannedPatterns) {
      if (!b.appliesTo.includes('shell')) continue;
      if (!matchesShellScope(b.scope, cmd)) continue;
      if (!isSafeBoundedRegex(b?.pattern)) continue;
      try {
        const re = new RegExp(b.pattern, b.flags && /^[im]{0,2}$/.test(b.flags) ? b.flags : '');
        if (re.test(cmd)) {
          const quote = String(b.quote || 'Matches falsified tombstone pattern').slice(0, 220);
          const src = b.source ? ` (${String(b.source).slice(0, 40)})` : '';
          const reopen = b.reopenIf ? ` [reopen-if: ${String(b.reopenIf).slice(0, 100)}]` : '';
          return {
            decision: 'force_ask',
            reason: `[AGY Studio Tombstone Guard] Command hits locked dead-end '${b.id || b.pattern}'${src}: "${quote}"${reopen}`,
          };
        }
      } catch {}
    }
  }

  return { decision: 'allow' };
}

export function evaluateActionLoopPostToolUse(payload, opts = {}) {
  const paths = resolveAnchorPaths(opts);
  if (!isAnchorsEnabled(paths.prefsFile)) return {};
  const cid = getSafeCid(payload?.conversationId);
  if (!cid) return {};

  const toolName = String(payload?.toolCall?.name || '').toLowerCase();
  if (!toolName) return {};
  const args = payload?.toolCall?.args && typeof payload.toolCall.args === 'object' ? payload.toolCall.args : {};
  const outText = String(payload?.toolResult?.output || payload?.output || '');
  const exitMatch = outText.match(/Command exited with code (\d+)/);
  const exitCode = exitMatch ? parseInt(exitMatch[1], 10) : payload?.toolResult?.isError ? 1 : 0;
  const failed = exitCode !== 0 || Boolean(payload?.toolResult?.isError);

  const { stateFile, state } = loadConvAnchorState(paths.pluginDataDir, cid, paths.anchorsDataDir);
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  if (!failed) {
    let dirty = false;
    if (state.loopCount > 0) {
      if (state.loopCount >= ACTION_LOOP_THRESHOLD) state.actionLoopEscapes = (Number(state.actionLoopEscapes) || 0) + 1;
      state.loopSig = '';
      state.loopCount = 0;
      dirty = true;
    }
    if (toolName === 'schedule') {
      const cronExpr = parseTranscriptArgString(args.CronExpression ?? args.cronExpression ?? '').trim();
      const isDaemon = parseTranscriptArgBool(args.IsDaemon ?? args.isDaemon ?? false);
      const taskId = extractTaskIdFromOutput(outText, payload?.toolResult, cid, { allowBareTaskId: true });
      if (taskId && recordKnownCronTask(state, taskId, { cron: Boolean(cronExpr), daemon: isDaemon, recordedAt: now, createdAt: now })) {
        dirty = true;
      }
    } else if (toolName === 'run_command') {
      const isBgTaskOut =
        /\bTool is running as a background task with task id:/i.test(outText) ||
        Boolean(payload?.toolResult && typeof payload.toolResult === 'object' && (payload.toolResult.taskId || payload.toolResult.TaskId));
      if (isBgTaskOut) {
        const taskId = extractTaskIdFromOutput(outText, payload?.toolResult, cid, { allowBareTaskId: true });
        const isDaemon = parseTranscriptArgBool(args.IsDaemon ?? args.isDaemon ?? false);
        if (taskId && recordKnownCronTask(state, taskId, { cron: false, daemon: isDaemon, recordedAt: now, createdAt: now })) {
          dirty = true;
        }
      }
    } else if (toolName === 'manage_task') {
      const action = parseTranscriptArgString(args.Action ?? args.action ?? '').trim().toLowerCase();
      const targetTid = parseTranscriptArgString(args.TaskId ?? args.taskId ?? args.task_id ?? '').trim();
      if (action === 'kill' && targetTid) {
        if (!state.killedCronTaskIds || typeof state.killedCronTaskIds !== 'object') state.killedCronTaskIds = {};
        for (const k of canonicalTaskIdKeys(cid, targetTid)) {
          state.killedCronTaskIds[k] = now;
        }
        state.killedCronTaskIds = pruneBoundedTimestampMap(state.killedCronTaskIds, MAX_KNOWN_CRON_TASKS);
        dirty = true;
      }
    } else if (mayBeAnchorRecordTool(toolName)) {
      const reanchorMod = loadModSync('reanchor');
      if (reanchorMod.isAnchorRecordToolCall(payload?.toolCall)) {
        if (reanchorMod.recordAnchorToolPostUse(cid, payload, paths, state, opts)) dirty = true;
        if (!isChildConversation(cid, payload, opts)) {
          const callKey = extractNominationIdFromToolResult(outText, payload?.toolResult);
          loadModSync('pulse-adoption').recordAnchorAdoptionCall(paths, cid, {
            ...opts,
            now,
            ...(callKey ? { callKey } : {}),
          });
        }
      }
    }
    // 30-min deduplicated consent: if user approved a lockedFile edit and it succeeded,
    // cache consent for this `(cid, lockedFile)` so rapid follow-up edits do not re-prompt.
    if (FILE_EDIT_TOOLS.has(toolName)) {
      const rawPath = args.Path || args.TargetFile || args.path || args.file_path || '';
      const rawCwd = args.Cwd || args.cwd || payload?.cwd || process.cwd();
      if (rawPath && typeof rawPath === 'string') {
        const absTarget = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(rawCwd, rawPath);
        const loaded = findFastUpwardLocks(path.dirname(absTarget));
        if (loaded) {
          const validRoots = [loaded.topLevel, loaded.mainRoot, loaded.locksRoot].filter(Boolean);
          const { lockedFiles } = normalizeLocksSchema(loaded.locks);
          for (const entry of lockedFiles) {
            const lockRelRaw =
              typeof entry?.path === 'string' ? entry.path.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') : '';
            if (!lockRelRaw) continue;
            const cmpLock = CASE_INSENSITIVE_FS ? lockRelRaw.toLowerCase() : lockRelRaw;
            if (
              validRoots.some((rootCand) => {
                const rel = normalizeRelCompare(absTarget, rootCand);
                return rel && !rel.startsWith('..') && !path.isAbsolute(rel) && (rel === cmpLock || rel.startsWith(`${cmpLock}/`));
              })
            ) {
              if (!state.approvedLocks || typeof state.approvedLocks !== 'object') state.approvedLocks = {};
              state.approvedLocks[`lockedFile:${cmpLock}`] = now;
              dirty = true;
            }
          }
        }
      }
    }
    if (dirty) writeAtomicJson(stateFile, state);
    return {};
  }

  let targetKey = '';
  if (toolName === 'run_command') {
    const cmd = String(args.CommandLine || args.command || '').trim().replace(/\s+/g, ' ');
    targetKey = cmd.slice(0, 80);
  } else {
    targetKey = String(args.Path || args.TargetFile || args.path || '').trim();
  }
  if (!targetKey) return {};

  const sig = `${toolName}|${targetKey}|exit:${exitCode}`;
  if (state.loopSig === sig) {
    state.loopCount = (Number(state.loopCount) || 0) + 1;
  } else {
    state.loopSig = sig;
    state.loopCount = 1;
  }

  const escalated = new Set(Array.isArray(state.escalatedLoopSigs) ? state.escalatedLoopSigs : []);
  if (state.loopCount >= ACTION_LOOP_THRESHOLD && !escalated.has(sig)) {
    escalated.add(sig);
    state.escalatedLoopSigs = Array.from(escalated).slice(-32);
    const prefs = readJsonSafe(paths.prefsFile, {}) || {};
    if (prefs.opusGateMode !== 'off' && !isChildConversation(cid, payload, opts)) {
      const opusPropFile = path.join(paths.opusProposalsDir, `${cid}.json`);
      const existingProp = readJsonSafe(opusPropFile, null);
      if (!existingProp || existingProp.dismissed === true) {
        writeAtomicJson(opusPropFile, {
          id: `loop-${sha1Short(sig)}-${Date.now()}`,
          cid,
          kind: 'debug',
          trigger: 'action_loop',
          reason: `Repeated failure (${state.loopCount}x) on ${toolName}: ${targetKey.slice(0, 60)}`,
          diffHash: sha1Short(sig),
          ts: Date.now(),
          createdAt: Date.now(),
          dismissed: false,
        });
      }
    }
  }

  writeAtomicJson(stateFile, state);
  return {};
}

/**
 * UTF-8-safe incremental tail scanner counting `CHECKPOINT` steps in `transcript_full.jsonl`
 * so compaction generation `G` works even when `node:sqlite` is unavailable.
 * Never extracts heuristic proposals or reads model `thinking` content.
 */
export function scanTranscriptTailForCheckpoints(transcriptFullPath, { byteOffset = 0 } = {}) {
  if (!transcriptFullPath || !fs.existsSync(transcriptFullPath)) {
    return { nextByteOffset: 0, checkpointCount: 0, anchorNominationIds: [] };
  }
  const st = fs.statSync(transcriptFullPath);
  let startOffset = Number(byteOffset) >= 0 ? Number(byteOffset) : 0;
  let skippedPrefix = false;
  if (st.size < startOffset) {
    startOffset = 0;
  }
  if (st.size === startOffset) {
    return { nextByteOffset: startOffset, checkpointCount: 0, anchorNominationIds: [] };
  }
  if (st.size - startOffset > MAX_TAIL_READ_BYTES) {
    startOffset = st.size - MAX_TAIL_READ_BYTES;
    skippedPrefix = true;
  }

  const readLen = st.size - startOffset;
  const buf = Buffer.alloc(readLen);
  const fd = fs.openSync(transcriptFullPath, 'r');
  let bytesRead = 0;
  try {
    bytesRead = fs.readSync(fd, buf, 0, readLen, startOffset);
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
  }
  if (bytesRead <= 0) {
    return { nextByteOffset: startOffset, checkpointCount: 0, anchorNominationIds: [] };
  }

  const validSlice = buf.subarray(0, bytesRead);
  const lastNl = validSlice.lastIndexOf(0x0a);
  if (lastNl === -1) {
    return { nextByteOffset: startOffset, checkpointCount: 0, anchorNominationIds: [] };
  }

  let sliceStart = 0;
  if (skippedPrefix) {
    const firstNl = validSlice.indexOf(0x0a);
    if (firstNl === -1 || firstNl >= lastNl) {
      return { nextByteOffset: startOffset + lastNl + 1, checkpointCount: 0, anchorNominationIds: [] };
    }
    sliceStart = firstNl + 1;
  }

  const nextByteOffset = startOffset + lastNl + 1;
  const textChunk = validSlice.subarray(sliceStart, lastNl + 1).toString('utf8');
  const lines = textChunk.split('\n').filter(Boolean);

  let checkpointCount = 0;
  const anchorNominationIdSet = new Set();
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') {
        if (parsed.type === 'CHECKPOINT') {
          checkpointCount += 1;
        } else if (parsed.type === 'GENERIC') {
          const nomId = extractVerifiedAnchorReceiptNominationId(parsed.content);
          if (nomId) anchorNominationIdSet.add(nomId);
        }
      }
    } catch {}
  }

  return { nextByteOffset, checkpointCount, anchorNominationIds: Array.from(anchorNominationIdSet) };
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

function readConversationDbInfo(cid, payload = null, opts = {}, { includeCompactionGen = false } = {}) {
  const safeCid = getSafeCid(cid);
  if (!safeCid) return { isChild: false, sqlGen: 0 };
  if (payload && typeof payload === 'object') {
    const rawParent = String(payload.parentConversationId || payload.parent_conversation_id || '').trim();
    if (payload.isSubagent === true || (rawParent && rawParent !== safeCid)) return { isChild: true, sqlGen: 0 };
  }
  const dbPath = path.join(resolveAnchorPaths(opts).conversationsDir, `${safeCid}.db`);
  if (!fs.existsSync(dbPath)) return { isChild: false, sqlGen: 0 };
  const DatabaseSyncImpl = opts.DatabaseSyncImpl || getDatabaseSync();
  if (!DatabaseSyncImpl) return { isChild: false, sqlGen: 0 };
  let db = null;
  try {
    db = new DatabaseSyncImpl(dbPath, { readOnly: true, timeout: includeCompactionGen ? 40 : 30 });
    let isChild = false;
    try {
      const row = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get();
      if (row?.data) {
        const meta = parseProtoFields(row.data);
        const [pVal, rVal] = [meta.get(5), meta.get(6)];
        const parentId = pVal instanceof Uint8Array ? Buffer.from(pVal).toString('utf8').trim() : '';
        const rootId = rVal instanceof Uint8Array ? Buffer.from(rVal).toString('utf8').trim() : '';
        isChild = Boolean(parentId || (rootId && rootId !== safeCid));
      }
    } catch {}
    if (isChild || !includeCompactionGen) return { isChild, sqlGen: 0 };
    let sqlGen = 0;
    try { sqlGen = Number(db.prepare('SELECT COUNT(*) AS cnt FROM steps WHERE step_type = 23 AND status > 0 AND status <= 3').get()?.cnt || 0); }
    catch { try { sqlGen = Number(db.prepare('SELECT COUNT(*) AS cnt FROM steps WHERE step_type = 23').get()?.cnt || 0); } catch {} }
    return { isChild: false, sqlGen };
  } catch { return { isChild: false, sqlGen: 0 }; }
  finally { try { db?.close(); } catch {} }
}
export function isChildConversation(cid, payload = null, opts = {}) { return readConversationDbInfo(cid, payload, opts).isChild; }

function resolveRootCidForCharter(cid, stateDir) {
  const safeCid = getSafeCid(cid);
  if (!safeCid || !stateDir) return safeCid;
  const lineage = readJsonSafe(path.join(stateDir, 'handoff-lineage.json'), null);
  const byTo = lineage?.byTo && typeof lineage.byTo === 'object' ? lineage.byTo : null;
  if (!byTo) return safeCid;
  let cursor = safeCid;
  const visited = new Set([safeCid]);
  for (let depth = 0; depth < 16; depth += 1) {
    const parentCid = getSafeCid(byTo[cursor]?.fromCid);
    if (!parentCid || visited.has(parentCid)) break;
    visited.add(parentCid);
    cursor = parentCid;
  }
  return cursor;
}

function readLatestV4CharterDoc(stateDir, cid, rootCid) {
  const safeCid = getSafeCid(cid);
  const safeRoot = getSafeCid(rootCid);
  const targets = safeCid && safeRoot && safeRoot !== safeCid ? [safeCid, safeRoot] : safeCid ? [safeCid] : safeRoot ? [safeRoot] : [];
  if (!stateDir || targets.length === 0) return null;
  const v4Dir = path.join(stateDir, 'lineage-v4');
  let entries;
  try { entries = fs.readdirSync(v4Dir, { withFileTypes: true }); } catch { return null; }
  for (const targetId of targets) {
    const exact = `${targetId}.json`;
    const prefix = `${targetId}--`;
    const names = entries
      .filter((ent) => ent.isFile() && (ent.name === exact || (ent.name.startsWith(prefix) && ent.name.endsWith('.json'))))
      .map((ent) => ent.name)
      .slice(0, 32);
    if (names.length === 0) continue;
    const files = names.length === 1
      ? [{ fp: path.join(v4Dir, names[0]), mtimeMs: 0 }]
      : names
          .map((name) => {
            const fp = path.join(v4Dir, name);
            return { fp, mtimeMs: fs.statSync(fp, { throwIfNoEntry: false })?.mtimeMs || 0 };
          })
          .sort((a, b) => b.mtimeMs - a.mtimeMs || b.fp.localeCompare(a.fp));
    let best = null;
    for (const { fp, mtimeMs } of files) {
      if (best && mtimeMs < best.mtimeMs) break;
      const doc = readJsonSafe(fp, null);
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) continue;
      if (doc.schema !== undefined && doc.schema !== 4) continue;
      const docCid = getSafeCid(doc.cid);
      if (docCid && docCid !== targetId) continue;
      const rev = Number(doc.revision || 0);
      if (rev <= 0) continue;
      const stamp = Number(doc.updatedAtMs) || 0;
      if (!best || mtimeMs > best.mtimeMs || (mtimeMs === best.mtimeMs && (rev > best.rev || stamp > best.stamp))) {
        best = { doc, mtimeMs, rev, stamp };
      }
    }
    if (best) return best.doc;
  }
  return null;
}

function buildIncrementalCharterSyncMessage(charter) {
  const rev = Number(charter.revision) || 0;
  const dismissed = new Set(Array.isArray(charter.dismissedIds) ? charter.dismissedIds : []);
  const cleanLine = (raw, maxLen = 160) =>
    redactSensitiveText(String(raw || '')).replace(/[\x00-\x1F\x7F]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);

  const lines = [`[AGY Studio Live Lineage Charter Update · rev ${rev}]`];
  if (charter.lastUserEditSummary) lines.push(`Recent Edit: ${cleanLine(charter.lastUserEditSummary, 180)}`);
  const goal = cleanLine(charter.userGoalOverride || charter.rootUserGoal || '', 260);
  if (goal) lines.push(`Goal: ${goal}`);
  if (charter.phaseOverride) lines.push(`Phase: ${cleanLine(charter.phaseOverride, 40)}`);

  const v4Items = (Array.isArray(charter.v4Items) ? charter.v4Items : []).filter(
    (it) => it && (!it.id || !dismissed.has(it.id))
  );
  const pushSection = (header, items, fmt, limit) => {
    const out = [];
    const seen = new Set();
    for (const it of items) {
      const clean = cleanLine(fmt(it), 160);
      if (!clean) continue;
      const key = clean.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(clean);
      if (out.length >= limit) break;
    }
    if (out.length > 0) {
      lines.push(header);
      for (const entry of out) lines.push(`- ${entry}`);
    }
  };

  pushSection('Active Guardrails:', v4Items.filter((it) => it.kind === 'user_veto'), (it) => it.statement, 8);
  pushSection(
    'Falsified Dead-Ends (Do NOT Repeat):',
    v4Items.filter((it) => it.kind === 'verified_dead_end'),
    (it) => (it.whyFailed ? `${it.statement} (${it.whyFailed})` : it.statement),
    6
  );
  pushSection(
    'Locked Quantitative Anchors:',
    v4Items.filter((it) => it.kind === 'quant_anchor'),
    (it) => (it.metricOrKey && it.value ? `${it.metricOrKey}=${it.value}: ${it.statement}` : it.statement),
    6
  );

  if (lines.length <= 1) return '';
  lines.push('Follow these user-updated charter rules over any earlier conflicting context.');
  const msg = lines.join('\n');
  return msg.length > 1800 ? `${msg.slice(0, 1797)}...` : msg;
}

export function evaluatePreInvocationCharterSync(payload, opts = {}) {
  const paths = resolveAnchorPaths(opts);
  if (!isAnchorsEnabled(paths.prefsFile)) return {};

  const cid = getSafeCid(payload?.conversationId);
  if (!cid || isChildConversation(cid, payload, opts)) return {};
  loadModSync('pulse-adoption').recordSessionPulseAndHeartbeat(paths, cid, opts);

  const { stateFile, state } = loadConvAnchorState(paths.pluginDataDir, cid, paths.anchorsDataDir);
  const injectSteps = [];
  let dirty = false;

  const rootCid = resolveRootCidForCharter(cid, paths.stateDir);
  const charter = readLatestV4CharterDoc(paths.stateDir, cid, rootCid);
  const rev = Number(charter?.revision || 0);
  if (charter && rev > 0 && Number(state.injectedCharterRevision || 0) < rev) {
    const msg = buildIncrementalCharterSyncMessage(charter);
    if (msg) {
      state.injectedCharterRevision = rev;
      dirty = true;
      injectSteps.push({ systemMessage: { systemMessage: msg } });
    }
  }

  const zombie = inspectZombieStandingCron(cid, payload, paths, state, { ...opts, isChildKnown: false });
  if (zombie.stateDirty) dirty = true;
  if (zombie.active && zombie.mode === 'retired_deny' && !zombie.killedInCurrentTick) {
    injectSteps.push({ systemMessage: { systemMessage: buildZombieCronPreInvocationDirective(zombie) } });
  }

  const reanchorMod = loadModSync('reanchor');
  const reanchor = reanchorMod.evaluatePostCompactionReanchor(cid, payload, paths, state, opts);
  if (reanchor.dirty) dirty = true;
  if (reanchor.step) injectSteps.push(reanchor.step);
  const escort = reanchorMod.evaluateOptInRepoEscort(cid, paths, state, opts);
  if (escort.dirty) dirty = true;
  if (escort.step) injectSteps.push(escort.step);
  if (!reanchor.step) {
    const nudge = reanchorMod.evaluateHighWaterCaptureNudge(cid, payload, paths, state, { ...opts, completedCheckpointIdx: reanchor.completedCheckpointIdx });
    if (nudge.dirty) dirty = true;
    if (nudge.step) injectSteps.push(nudge.step);
  }

  const pendingNotices = Array.isArray(state.pendingUserNotices)
    ? state.pendingUserNotices.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean)
    : [];
  if (pendingNotices.length > 0) {
    const deduped = [...new Set(pendingNotices)];
    injectSteps.push({
      systemMessage: {
        systemMessage: '',
        metadata: { user_markdown: deduped.join('\n\n') },
      },
    });
    state.pendingUserNotices = [];
    dirty = true;
  }

  if (dirty) writeAtomicJson(stateFile, state);
  return injectSteps.length > 0 ? { injectSteps } : {};
}

export function evaluateStopBoundary(payload, opts = {}) {
  const paths = resolveAnchorPaths(opts);
  if (!isAnchorsEnabled(paths.prefsFile)) return {};

  const cid = getSafeCid(payload?.conversationId);
  if (!cid) return {};
  const { isChild, sqlGen } = readConversationDbInfo(cid, payload, opts, { includeCompactionGen: true });
  if (isChild) return {};

  const { stateFile, state } = loadConvAnchorState(paths.pluginDataDir, cid, paths.anchorsDataDir);

  // 1. Incrementally count CHECKPOINT entries from `transcript_full.jsonl` (fallback when sqlite unavailable)
  let transcriptFullPath = '';
  if (typeof payload?.transcriptPath === 'string' && payload.transcriptPath.trim()) {
    const sibling = path.join(path.dirname(payload.transcriptPath.trim()), 'transcript_full.jsonl');
    if (fs.existsSync(sibling)) transcriptFullPath = sibling;
    else if (fs.existsSync(payload.transcriptPath.trim())) transcriptFullPath = payload.transcriptPath.trim();
  }
  if (!transcriptFullPath) {
    const fallback = path.join(paths.brainDir, cid, '.system_generated', 'logs', 'transcript_full.jsonl');
    if (fs.existsSync(fallback)) transcriptFullPath = fallback;
  }

  let observedAnchorNominations = [];
  if (transcriptFullPath) {
    const prevByteOffset = Number(state.byteOffset) || 0;
    const scanRes = scanTranscriptTailForCheckpoints(transcriptFullPath, { byteOffset: prevByteOffset });
    state.byteOffset = scanRes.nextByteOffset;
    if (scanRes.nextByteOffset < prevByteOffset) {
      state.transcriptCheckpoints = scanRes.checkpointCount;
    } else {
      state.transcriptCheckpoints = (Number(state.transcriptCheckpoints) || 0) + scanRes.checkpointCount;
    }
    if (Array.isArray(scanRes.anchorNominationIds) && scanRes.anchorNominationIds.length > 0) {
      observedAnchorNominations = scanRes.anchorNominationIds;
    }
  }

  // 2. Queue compaction generation `G >= 3` zero-model-token inline user notice for PreInvocation delivery
  //    (StopHookResult schema only permits `{}` or `{ decision: "continue", reason }`)
  const compactionGen = Math.max(sqlGen, Number(state.transcriptCheckpoints) || 0);
  if (observedAnchorNominations.length > 0) {
    const stopNow = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
    const pulseAdoptionMod = loadModSync('pulse-adoption');
    for (const nomId of observedAnchorNominations) {
      pulseAdoptionMod.recordAnchorAdoptionCall(paths, cid, { ...opts, now: stopNow, callKey: nomId });
    }
    if (Number(state.lastAnchorRecordEpoch ?? -1) < compactionGen) {
      state.lastAnchorRecordEpoch = compactionGen;
    }
  }
  const zh = isZhUiConfigured(paths, opts);
  if (compactionGen >= 3 && (Number(state.lastNudgedCompactionGen) || 0) < compactionGen) {
    state.lastNudgedCompactionGen = compactionGen;
    const nudge = zh
      ? `💡 **AGY Studio**: 当前会话已完成 **G=${compactionGen}** 次上下文压缩。可点击底栏 **G${compactionGen}** 状态胶囊一键打包当前进展与 Git 快照，无缝交接至全新会话。`
      : `💡 **AGY Studio**: This chat has reached **G=${compactionGen}** compactions. Click the **G${compactionGen}** dock pill to package progress & Git snapshot into a fresh chat cleanly.`;
    enqueuePendingUserNotice(state, nudge);
  }

  // 3. Queue zombie standing cron zero-token user notices (`retired_deny` if unkilled, `archived_soft` once per tick)
  const zombie = inspectZombieStandingCron(cid, payload, paths, state, { ...opts, isChildKnown: false });
  if (zombie.active && !zombie.killedInCurrentTick) {
    if (zombie.mode === 'retired_deny') {
      const warn = zh
        ? `⚠️ **AGY Studio**: 已交接会话仍被常驻定时任务 \`${zombie.taskId}\` 唤醒且尚未停止，请立即执行 \`manage_task(Action="kill", TaskId="${zombie.taskId}")\`。`
        : `⚠️ **AGY Studio**: Handed-off conversation was woken by standing cron \`${zombie.taskId}\` without killing it. Run \`manage_task(Action="kill", TaskId="${zombie.taskId}")\` to stop it.`;
      enqueuePendingUserNotice(state, warn);
    } else if (zombie.mode === 'archived_soft') {
      const tickKey = `${zombie.taskId}:${zombie.tickStepKey}`;
      if (state.lastSoftNoticedCronTick !== tickKey) {
        state.lastSoftNoticedCronTick = tickKey;
        const notice = zh
          ? `💡 **AGY Studio**: 已归档会话仍有活跃常驻定时任务 \`${zombie.taskId}\` 在后台触发；如无需继续监控，请运行 \`manage_task(Action="kill", TaskId="${zombie.taskId}")\`。`
          : `💡 **AGY Studio**: This archived chat still has active standing cron \`${zombie.taskId}\`. Run \`manage_task(Action="kill", TaskId="${zombie.taskId}")\` if unintended.`;
        enqueuePendingUserNotice(state, notice);
      }
    }
  }

  writeAtomicJson(stateFile, state);
  return {};
}

function dispatchAnchorGuardPayload(payload, opts) {
  const ev = String(payload?.hookEventName || '');
  if (ev === 'PreToolUse' || (!ev && payload?.toolCall)) return evaluateLocksPreToolUse(payload, opts);
  if (ev === 'PostToolUse') return evaluateActionLoopPostToolUse(payload, opts);
  if (ev === 'PreInvocation') return evaluatePreInvocationCharterSync(payload, opts);
  if (ev === 'Stop') return evaluateStopBoundary(payload, opts);
  return {};
}

export function runAnchorGuardCli(opts = {}) {
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8').trim();
    process.stdout.write(`${JSON.stringify(dispatchAnchorGuardPayload(raw ? JSON.parse(raw) : {}, opts))}\n`);
  } catch {
    const isPre = raw.includes('PreToolUse') || raw.includes('"toolCall"');
    process.stdout.write(`${JSON.stringify(isPre ? { decision: 'allow' } : {})}\n`);
  }
}

export async function runAnchorGuardCliAsync(opts = {}) {
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8').trim();
    const payload = raw ? JSON.parse(raw) : {};
    const ev = String(payload?.hookEventName || '');
    if (ev === 'PreInvocation' || (ev === 'PostToolUse' && mayBeAnchorRecordTool(String(payload?.toolCall?.name || '').toLowerCase()))) {
      await Promise.all([loadModAsync('reanchor'), loadModAsync('pulse-adoption')]);
    }
    process.stdout.write(`${JSON.stringify(dispatchAnchorGuardPayload(payload, opts))}\n`);
  } catch {
    const isPre = raw.includes('PreToolUse') || raw.includes('"toolCall"');
    process.stdout.write(`${JSON.stringify(isPre ? { decision: 'allow' } : {})}\n`);
  }
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const norm = (p) => (process.platform === 'win32' ? String(p).toLowerCase() : String(p));
  const canon = (p) => {
    try { return norm(realpathNative(p)); } catch { return norm(path.resolve(p)); }
  };
  try { return canon(fileURLToPath(import.meta.url)) === canon(path.resolve(process.argv[1])); } catch { return false; }
})();

if (isMain) {
  void runAnchorGuardCliAsync();
}
