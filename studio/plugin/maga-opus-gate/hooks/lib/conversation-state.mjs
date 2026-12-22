import fs from 'node:fs';
import path from 'node:path';
import { getSafeCid, jsonRows, readJsonSafe, resolveAbsPath } from './git-landing.mjs';

export { getSafeCid };

export const PLAN_EDIT_PATH_RE =
  /(?:^|[\\/])(?:implementation_plan|plan|design|architecture|rfc|spec)(?:[._-][^\\/]*)?\.md$/i;
export const FILE_EDIT_TOOLS_SET = new Set([
  'edit_file', 'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content',
]);

const MAX_TRANSCRIPT_TAIL_BYTES = 512 * 1024;
export function readTranscriptTailUtf8(transcriptPath, fsModule = fs, maxBytes = MAX_TRANSCRIPT_TAIL_BYTES, st = fsModule.statSync(transcriptPath)) {
  if (st.size <= maxBytes) return fsModule.readFileSync(transcriptPath, 'utf8');
  const offset = st.size - maxBytes, buf = Buffer.alloc(maxBytes);
  const fd = fsModule.openSync(transcriptPath, 'r');
  try {
    const bytesRead = fsModule.readSync(fd, buf, 0, maxBytes, offset);
    const slice = buf.subarray(0, bytesRead), firstNl = slice.indexOf(0x0a);
    return (firstNl >= 0 ? slice.subarray(firstNl + 1) : slice).toString('utf8');
  } finally {
    fsModule.closeSync(fd);
  }
}

function defaultConvState() {
  return {
    editEpoch: 0, verifiedEpoch: 0, lastStopCheckedEditEpoch: 0, lastStopReviewedEditEpoch: 0,
    activeBoardSeq: 0, observedSwarmVerdict: null, registeredReviewWorker: '', fastContractShown: false,
    touchedAbsFiles: [], planFiles: [], pendingPlanHash: '',
    lastAnalysisVerdict: '', lastAlignedPlanHash: '', lastAuditedRiskHash: '',
    lastAuditedStopFiles: 0, lastAuditedStopLines: 0, acknowledgedLandingHash: '', blockedLandingOnceHash: '',
    lastAuditedLandingHash: '', activeReviewWorker: '', activeReviewSnapshot: null, lastVerdict: '', lastReviewerModel: '',
    lastReviewOutcome: '', consecutiveCodexRevises: 0, lastCodexReviseRoot: '',
    codexEscalationRequired: false, consumedCodexReceiptIds: [], activeSwarmReviewSeq: 0,
    lastDriftedSwarmSeq: 0, consumedReviewRoundIds: [], autoCalls: 0,
    lastAutoSemanticHash: '',
  };
}

export function loadConvState(pluginDataDir, cid) {
  if (!cid) return { convFile: '', touchLogFile: '', conv: defaultConvState(), hadLog: false };
  const convFile = path.join(pluginDataDir, `${cid}.json`);
  const touchLogFile = path.join(pluginDataDir, `${cid}.touched.log`);
  const conv = { ...defaultConvState(), ...(readJsonSafe(convFile, null) || {}) };
  for (const key of ['touchedAbsFiles', 'planFiles', 'consumedCodexReceiptIds', 'consumedReviewRoundIds']) {
    if (!Array.isArray(conv[key])) conv[key] = [];
  }
  for (const key of ['consumedCodexReceiptIds', 'consumedReviewRoundIds']) conv[key] = conv[key].slice(-32);
  for (const key of ['editEpoch', 'verifiedEpoch', 'lastStopCheckedEditEpoch', 'lastStopReviewedEditEpoch', 'autoCalls', 'consecutiveCodexRevises', 'activeSwarmReviewSeq', 'lastDriftedSwarmSeq']) {
    const n = conv[key];
    conv[key] = Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
  }
  if (typeof conv.lastCodexReviseRoot !== 'string') conv.lastCodexReviseRoot = '';
  conv.codexEscalationRequired = conv.codexEscalationRequired === true;
  const hadLog = foldTouchLog(conv, touchLogFile);
  return { convFile, touchLogFile, conv, hadLog };
}

export function resolveEditTarget(args, payload) {
  const rawFile = args.Path || args.path || args.TargetFile || args.AbsolutePath || '';
  const absPath = typeof rawFile === 'string' ? resolveAbsPath(rawFile, payload.cwd || '') : '';
  const isPlan = Boolean(args.ArtifactMetadata?.RequestFeedback) || PLAN_EDIT_PATH_RE.test(absPath);
  return { absPath, isPlan };
}

const hasErrorValue = (v) => (typeof v === 'string' ? v.trim().length > 0 : Boolean(v));

export function editFailed(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (hasErrorValue(payload.error) || payload.isError === true || payload.status === 'ERROR') return true;
  for (const res of [payload.toolResult, payload.toolResponse]) {
    if (!res || typeof res !== 'object') continue;
    if (res.isError === true || res.ok === false || res.success === false || hasErrorValue(res.error)) return true;
  }
  return false;
}

function parseCodexExecPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const tr = payload.toolResult || payload.toolResponse;
  for (const raw of [tr?.output, payload.output, tr?.content?.[0]?.text, tr, payload]) {
    if (!raw) continue;
    if (typeof raw === 'object' && !Array.isArray(raw)) {
      if (raw.status !== undefined || Array.isArray(raw.changed_files) || raw.ok !== undefined) return raw;
      continue;
    }
    if (typeof raw === 'string') {
      const s = raw.trim();
      if (s.startsWith('{') && s.endsWith('}')) {
        try {
          const obj = JSON.parse(s);
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
        } catch {}
      }
    }
  }
  return null;
}

export function didCodexExecSucceedDone(payload) {
  const obj = parseCodexExecPayload(payload);
  return Boolean(obj && obj.ok === true && String(obj.status || '').trim().toUpperCase() === 'DONE');
}

// Children append evidence only. The parent owns its JSON state and folds the log on load.
export function forwardDelegatedEdit(ctx, paths, parentId, cid, delegatedRole) {
  const { toolName, payload, args, opts } = ctx;
  if (editFailed(payload)) return;
  const effectiveTool = toolName === 'call_mcp_tool'
    ? String(args?.ToolName || args?.tool_name || args?.name || '').trim()
    : String(toolName || '').trim();
  if (/(?:^|[_:/.-])codex_(?:exec|resume)$/i.test(effectiveTool)) {
    const obj = parseCodexExecPayload(payload);
    const root = String(obj?.worktree_root || args?.cwd || payload?.cwd || '').trim();
    const changed = Array.isArray(obj?.changed_files) ? obj.changed_files : Array.isArray(obj?.files_modified) ? obj.files_modified : [];
    const rows = [];
    for (const rel of changed) {
      if (typeof rel !== 'string' || !rel.trim()) continue;
      const abs = resolveAbsPath(rel, root);
      if (abs) rows.push({ abs, isPlan: false, hasCodeEdit: true, delegatedFromChild: cid, delegatedRole });
    }
    if (didCodexExecSucceedDone(payload)) {
      rows.push({ delegatedVerify: true, delegatedFromChild: cid, delegatedRole });
    }
    if (!rows.length) return;
    fs.mkdirSync(paths.pluginDataDir, { recursive: true });
    fs.appendFileSync(path.join(paths.pluginDataDir, parentId + '.touched.log'), rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    return;
  }
  if (!FILE_EDIT_TOOLS_SET.has(toolName)) return;
  const { absPath, isPlan } = resolveEditTarget(args, payload);
  if (!absPath || isPlan || /(?:^|[\\/])\.system_generated(?:[\\/]|$)/i.test(absPath)) return;
  const brainDir = opts.brainDir || process.env.ANTI_CLAUDE_BRAIN_DIR || path.join(paths.conversationsDir, '..', 'brain');
  const rel = path.relative(resolveAbsPath(brainDir), absPath);
  if (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)) return;
  const record = {
    abs: absPath, isPlan: false, hasCodeEdit: true,
    delegatedFromChild: cid, delegatedRole,
  };
  fs.mkdirSync(paths.pluginDataDir, { recursive: true });
  fs.appendFileSync(path.join(paths.pluginDataDir, `${parentId}.touched.log`), JSON.stringify(record) + '\n', 'utf8');
}

let drainSeq = 0;

function detachTouchLogs(touchLogFile) {
  if (!touchLogFile) return [];
  const dir = path.dirname(touchLogFile), base = path.basename(touchLogFile), prefix = `${base}.drain-`;
  if (fs.existsSync(touchLogFile)) {
    const detached = path.join(dir, `${prefix}${process.pid}-${Date.now()}-${++drainSeq}`);
    try { fs.renameSync(touchLogFile, detached); } catch {}
  }
  let entries = [];
  try { entries = fs.readdirSync(dir); } catch { return []; }
  return entries.filter((name) => name.startsWith(prefix)).sort().map((name) => path.join(dir, name));
}

function foldTouchLog(conv, touchLogFile) {
  const drained = detachTouchLogs(touchLogFile);
  Object.defineProperty(conv, '_drainedTouchLogs', { value: drained, enumerable: false, configurable: true, writable: true });
  if (!drained.length) return false;
  let dirty = false;
  const seen = new Set(conv.touchedAbsFiles);
  for (const file of drained) {
    let raw = '';
    try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; }
    if (!raw) continue;
    for (const rec of jsonRows(raw.split(/\r?\n/))) {
      try {
        if (rec.hasCodeEdit === true) {
          conv.editEpoch++;
          dirty = true;
        }
        if (rec.delegatedVerify === true || rec.verified === true || rec.hasVerification === true) {
          conv.verifiedEpoch = conv.editEpoch;
          dirty = true;
        }
        if (typeof rec.abs === 'string' && rec.abs) {
          if (!seen.has(rec.abs)) {
            seen.add(rec.abs);
            conv.touchedAbsFiles.push(rec.abs);
          }
          dirty = true;
        }
        if (rec.isPlan && rec.abs && !conv.planFiles.includes(rec.abs)) {
          conv.planFiles = conv.planFiles.concat(rec.abs).slice(-10);
        }
        if (rec.isPlan && rec.planHash) {
          conv.pendingPlanHash = rec.planHash;
          dirty = true;
        }
      } catch {}
    }
  }
  if (conv.touchedAbsFiles.length > 120) conv.touchedAbsFiles = conv.touchedAbsFiles.slice(-120);
  return dirty;
}

export function isFastExecutorModel(modelStr) {
  return /\b(?:helium|hydrogen)\b/i.test(String(modelStr || ''));
}

export function executorContext({ payload, cid, stateDir }) {
  const state = stateDir && readJsonSafe(path.join(stateDir, 'session-model-state.json'), null);
  const lock = state?.locks?.[cid];
  const orchestrated = Boolean(lock?.isOrchestrator);
  const model = orchestrated ? state.executorModelId || payload?.modelName : payload?.modelName || lock?.modelId;
  return { model, orchestrated };
}

export const FAST_CONTRACT = '[MAGA Fast-Executor Contract] Probe existing local assets/configs or run a 1s CLI check before creating new assets/configs or claiming "unsupported". ' +
  '1-Strike handback on assertion/state failures. Return evidence immediately. Never stack a second business-logic patch. ' +
  'Run terminal or isolated-CDP verification directly after edits. Do not defer it to the user.';

function toolNames(row) {
  const calls = row.tool_calls ?? row.toolCalls ?? [row.toolCall || row.tool_call || row];
  if (!Array.isArray(calls)) return [];
  return calls.map(call => {
    const name = (typeof call === 'string' ? call : '') || call?.name || call?.function?.name || call?.tool_name || call?.toolName || call?.tool;
    if (name !== 'call_mcp_tool') return name;
    let args = call.args;
    if (typeof args === 'string') {
      try { args = JSON.parse(args); } catch { return ''; }
    }
    return args?.ToolName || args?.tool_name || args?.name;
  });
}

export function postEditVerification(payload, conv) {
  if (conv.editEpoch > 0 && conv.verifiedEpoch >= conv.editEpoch) return 'OBSERVED';
  let result = 'UNKNOWN';
  try {
    for (const row of jsonRows(readTranscriptTailUtf8(payload.transcriptPath).split(/\r?\n/))) {
      if (row.type === 'USER_INPUT' || row.role === 'user') continue;
      for (const name of toolNames(row)) {
        if (FILE_EDIT_TOOLS_SET.has(name) || /(?:^|[_:/.-])codex_(?:exec|resume)$/i.test(name)) result = 'NONE';
        else if (result === 'NONE' && name === 'run_command') result = 'OBSERVED';
      }
    }
  } catch {}
  return result;
}

function userRequests(text) {
  const requests = [];
  for (const row of jsonRows(text.split(/\r?\n/))) {
    if (row.type && row.type !== 'USER_INPUT' && row.role !== 'user') continue;
    if (row.role && row.role !== 'user') continue;
    for (const match of String(row.content || row.text || '').matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/g)) {
      const goal = match[1].trim()
        .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi, '[REDACTED]')
        .replace(/\b(?:authorization|api[_-]?key|access[_-]?token|token|password|secret)\b["']?\s*[:=]\s*(?:Bearer\s+)?(?:"[^"]*"|'[^']*'|\S+)/gi, '[REDACTED]')
        .replace(/\b(?:Bearer\s+\S+|sk-[\w-]+|gh[pousr]_[\w-]+)/gi, '[REDACTED]');
      if (goal) requests.push(goal.slice(0, 2000));
    }
  }
  return requests;
}

export function transcriptGoal(file) {
  try {
    const st = fs.statSync(file);
    const buf = Buffer.alloc(Math.min(st.size, 32 * 1024));
    const fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); }
    const initial = userRequests(buf.toString('utf8'))[0];
    const latest = userRequests(readTranscriptTailUtf8(file, fs, 64 * 1024, st)).at(-1);
    return [...new Set([initial, latest].filter(Boolean))].join('\nLatest request: ') || 'Unavailable';
  } catch { return 'Unavailable'; }
}
