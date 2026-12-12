/**
 * AGY Studio Remote PWA — Codex Engine Store, Persistence & Stream/History Deduplication
 * Strict invariant: pure state helpers only, zero unsafe HTML sinks, zero circular imports.
 */

import { codexInboxFilter } from './inbox-filters.mjs';
import { loadPinnedProjects } from './project-pins.mjs';

const KEY_SIDEBAR_CACHE = 'rc:codexSidebarCache';
const MAX_STORED_UNREAD_IDS = 60;
const MAX_SIDEBAR_CACHE_BYTES = 16 * 1024;
const MAX_SIDEBAR_CACHE_THREADS = 40;

const isArr = Array.isArray;
const tr = (v) => String(v ?? '').trim();
const isObj = (v) => Boolean(v && typeof v === 'object' && !isArr(v));
const dict = () => Object.create(null);
const badS = (s, p) => !isObj(s) || !p;
const safeGet = (k) => { try { return globalThis?.localStorage?.getItem(k) ?? null; } catch { return null; } };
const safeSet = (k, v) => { try { globalThis?.localStorage?.setItem(k, String(v)); return true; } catch { return false; } };
const loadJson = (k, check, fb) => { try { const p = JSON.parse(safeGet(k) || 'null'); return check(p) ? p : fb; } catch { return fb; } };
const loadEnum = (k, hit, def) => (safeGet(k) === hit ? hit : def);
const saveEnum = (k, hit, def, v) => { const n = v === hit ? hit : def; safeSet(k, n); return n; };

export const loadStoredEngine = () => loadEnum('rc:activeEngine', 'codex', 'agy');
export const saveStoredEngine = (e) => saveEnum('rc:activeEngine', 'codex', 'agy', e);
export const loadCodexBusySendMode = () => loadEnum('rc:codexBusySendMode', 'steer', 'queue');
export const saveCodexBusySendMode = (m) => saveEnum('rc:codexBusySendMode', 'steer', 'queue', m);
export const loadCodexDefaultPermMode = () => loadEnum('rc:codexDefaultPermMode', 'full-access', 'approval');
export const saveCodexDefaultPermMode = (m) => saveEnum('rc:codexDefaultPermMode', 'full-access', 'approval', m);
export const getCodexPermissionSpec = (m) => (m === 'full-access'
  ? { permissionMode: 'full-access', approvalPolicy: 'never', sandbox: 'danger-full-access', sandboxPolicy: { type: 'dangerFullAccess' } }
  : { permissionMode: 'approval', approvalPolicy: 'on-request', sandbox: 'workspace-write', sandboxPolicy: { type: 'workspaceWrite' } });

export function loadCodexPlanModeMap() {
  const p = loadJson('rc:codexPlanModes', isObj, null), out = {};
  if (p) for (const [k, v] of Object.entries(p)) if (k && typeof v === 'boolean') out[k] = v;
  return out;
}
export function saveCodexPlanModeMap(map) {
  const out = {};
  if (isObj(map)) for (const [k, v] of Object.entries(map).filter(([a, b]) => a && typeof b === 'boolean').slice(-200)) if (v) out[k] = true;
  safeSet('rc:codexPlanModes', JSON.stringify(out));
  return out;
}
export const loadCodexProjectFilter = () => tr(safeGet('rc:codexProjectFilter'));
export function saveCodexProjectFilter(id) { const next = tr(id); safeSet('rc:codexProjectFilter', next); return next; }
export const loadCodexUnreadIds = () => new Set(loadJson('rc:codexUnreadIds', isArr, []).map(tr).filter(Boolean).slice(-MAX_STORED_UNREAD_IDS));
export function saveCodexUnreadIds(ids) {
  const list = ids instanceof Set ? [...ids] : isArr(ids) ? ids : [];
  const out = [...new Set(list.map(tr).filter(Boolean))].slice(-MAX_STORED_UNREAD_IDS);
  safeSet('rc:codexUnreadIds', JSON.stringify(out));
  return out;
}
export const loadCodexShowThinking = () => safeGet('rc:codexShowThinking') === '1';
export function saveCodexShowThinking(val) { const next = Boolean(val); safeSet('rc:codexShowThinking', next ? '1' : '0'); return next; }

const utf8Bytes = (s) => (typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(s).length : s.length * 2);

export function loadCodexSidebarCache() {
  const p = loadJson(KEY_SIDEBAR_CACHE, isObj, null);
  const pick = (a, max) => (isArr(a) ? a.filter((x) => isObj(x) && x.id).slice(0, max) : []);
  return p ? { projects: pick(p.projects, 60), threads: pick(p.threads, MAX_SIDEBAR_CACHE_THREADS) } : { projects: [], threads: [] };
}

export function saveCodexSidebarCache(projects, threads) {
  try {
    const pList = (isArr(projects) ? projects : []).filter((p) => p?.id).slice(0, 60).map((p) => {
      const o = { id: String(p.id), name: String(p.name || '').slice(0, 80) };
      for (const k of ['rootPath', 'shortPath']) if (p[k]) o[k] = String(p[k]);
      if (Number.isFinite(Number(p.position))) o.position = Number(p.position);
      return o;
    });
    const tList = (isArr(threads) ? threads : []).filter((t) => t?.id && !t.archived).slice(0, MAX_SIDEBAR_CACHE_THREADS).map((t) => {
      const o = { id: String(t.id), title: String(t.title || t.preview || t.id).slice(0, 120), status: String(t.status || 'IDLE') };
      for (const [k, m] of [['preview', 140], ['projectId'], ['projectName', 80], ['model'], ['reasoningEffort']]) if (t[k]) o[k] = m ? String(t[k]).slice(0, m) : String(t[k]);
      for (const k of ['pinned', 'unread']) if (t[k]) o[k] = true;
      for (const [k, v] of [['stepCount', Number(t.stepCount)], ['lastModifiedTime', Number(t.lastModifiedTime || t.recencyAtMs || t.updatedAtMs || t.createdAtMs || 0)]]) if (v > 0) o[k] = v;
      return o;
    });
    let json = JSON.stringify({ projects: pList, threads: tList });
    while (utf8Bytes(json) > MAX_SIDEBAR_CACHE_BYTES && (tList.length || pList.length)) { (tList.length ? tList : pList).pop(); json = JSON.stringify({ projects: pList, threads: tList }); }
    if (utf8Bytes(json) <= MAX_SIDEBAR_CACHE_BYTES) safeSet(KEY_SIDEBAR_CACHE, json);
    return { projects: pList, threads: tList };
  } catch { return { projects: [], threads: [] }; }
}

export function createInitialCodexState() {
  const cached = loadCodexSidebarCache();
  return {
    cdpAvailability: 'unknown', status: 'stopped', statusError: '', hostAttached: false, cdpPort: 0, desktopWindowTitle: '', activeDesktopThreadId: '', desktopUi: null,
    version: '', capabilities: {}, account: null, projects: cached.projects, threads: cached.threads,
    selectedThreadId: '', selectedProjectId: loadCodexProjectFilter(), filter: 'all', searchQuery: '',
    pinnedProjectIds: loadPinnedProjects('codex'),
    snapshots: dict(), streams: dict(), queuesByThread: dict(),
    inboxFilter: codexInboxFilter.load(),
    inbox: { ok: false, counts: { total: 0, blocking: 0, question: 0, approval: 0 }, items: [] },
    models: [], defaultModel: '', collaborationModes: [], overview: null,
    busySendMode: loadCodexBusySendMode(), defaultPermissionMode: loadCodexDefaultPermMode(), showThinking: loadCodexShowThinking(),
    collapsedProjects: new Set(), expandedProjectGroups: new Set(), lastDesktopCollapsed: new Map(), lastDesktopExpanded: new Map(),
    visibleLimitByProject: new Map(), pendingVisibleLimit: new Map(),
    permissionModeByThread: dict(), planModeByThread: loadCodexPlanModeMap(), preferredModel: '', preferredEffort: '',
    loadingThreads: false, loadingSnapshot: false, loadingOlder: false, sendBusy: false, cancelBusy: false,
    inboxBusyIds: dict(), clientMsgIdByThread: dict(), uncertainSendByThread: dict(), pendingGuardByThread: dict(),
  };
}

const ensureMapItem = (bag, tid, init) => (!isObj(bag[tid]) ? (bag[tid] = init()) : bag[tid]);
const ensureStream = (s, tid) => ensureMapItem(s.streams, tid, () => ({ activeTurnId: '', status: 'idle', updatedAt: 0, itemsById: dict(), order: [] }));
const ensureSnapshot = (s, tid) => ensureMapItem(s.snapshots, tid, () => ({ threadId: tid, hydrated: false, steps: [], turns: [], activeTurnId: '', turnActive: false, status: 'idle', hasMore: false, backwardsCursor: null, nextBeforeIdx: null, source: 'codex' }));

function resolveDeltaChannel(p) {
  const ex = tr(p?.channel);
  if (ex === 'commandExecution') return 'commandOutput';
  if (ex) return ex;
  const m = String(p?.method || p?.event || p?.type || '');
  return m.includes('plan') ? 'plan' : (m.includes('reasoning/summary') || m.includes('reasoningSummary')) ? 'reasoningSummary' : m.includes('reasoning') ? 'reasoningText' : (m.includes('commandExecution') || m.includes('outputDelta')) ? 'commandOutput' : 'agentMessage';
}
const combineReasoningText = (s, b) => { const a = tr(s), c = tr(b); return a && c ? `${a}\n\n${c}` : a || c; };
const getStepItemId = (s) => (s && typeof s === 'object' ? tr(s.itemId || s.id) : '');
const getStepDedupKey = (s, fb = 0) => {
  const id = getStepItemId(s);
  return id ? `id:${id}` : `pos:${tr(s?.turnId)}:${String(s?.codexKind || s?.type || 'step')}:${Number.isInteger(s?.idx) ? s.idx : fb}`;
};
const DONE_STATUSES = new Set(['DONE', 'COMPLETED', 'ERROR', 'CANCELED', 'FAILED']);
const isStepDone = (s) => DONE_STATUSES.has(String(s?.status || '').toUpperCase());
const hasDoneStep = (snap, id) => Boolean(snap?.steps?.some((s) => getStepItemId(s) === id && isStepDone(s)));
const evStr = (p) => String(p?.event || p?.method || p?.phase || p?.type || '').toLowerCase();
const patchMatchingThreads = (s, tid, fn) => { for (const t of s.threads || []) if (t?.id === tid) fn(t); };
export const isCodexQuestion = (it) => Boolean(it && (/requestUserInput|requestOptionPicker|asyncQuestion/.test(String(it.method || '')) || it.kind === 'question'));
export const isCodexItemCompleted = (p) => Boolean(p && (evStr(p).includes('completed') || p.completed === true));
export const isCodexTurnCompleted = (p) => {
  if (!p) return false;
  const st = String(p.status || p.turn?.status || '').toLowerCase();
  return evStr(p).includes('completed') || (st !== '' && st !== 'inprogress' && st !== 'running');
};

const TOOL_KINDS = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch', 'collabAgentToolCall', 'subAgentActivity', 'imageView', 'imageGeneration']);
const CHECKPOINT_KINDS = new Set(['contextCompaction', 'enteredReviewMode', 'exitedReviewMode']);
const NORMALIZED_TYPES = new Set(['PLANNER_RESPONSE', 'USER_INPUT', 'TOOL_CALL', 'CHECKPOINT', 'ERROR_MESSAGE']);

function pushImgEntry(list, seen, entry) {
  if (!entry) return;
  const rawStr = typeof entry === 'string' ? tr(entry) : '';
  const img = typeof entry === 'string' ? (/^(?:https?:|data:image\/)/i.test(rawStr) ? { type: 'image', [rawStr.startsWith('data:') ? 'dataUrl' : 'url']: rawStr } : { type: 'localImage', path: rawStr }) : (typeof entry === 'object' ? entry : null);
  if (!img) return;
  const imgPath = tr(img.path || img.savedPath || img.filePath || img.localImage?.path || img.imageView?.path || img.imageGeneration?.savedPath || (typeof img.localImage === 'string' ? img.localImage : ''));
  const dataUrl = tr(img.dataUrl || (typeof img.url === 'string' && img.url.startsWith('data:image/') ? img.url : ''));
  const url = !dataUrl && typeof img.url === 'string' ? tr(img.url) : '';
  if (!imgPath && !dataUrl && !url) return;
  const key = `${imgPath}|${url}|${dataUrl.slice(0, 64)}`;
  if (seen.has(key)) return;
  seen.add(key);
  const o = {};
  if (img.type) o.type = String(img.type);
  if (imgPath) o.path = imgPath;
  if (img.savedPath) o.savedPath = String(img.savedPath);
  if (dataUrl) o.dataUrl = dataUrl;
  if (url) o.url = url;
  if (img.name || img.alt) o.name = String(img.name || img.alt);
  list.push(o);
}

export function extractRawStepImages(raw) {
  if (!isObj(raw)) return [];
  const out = [], seen = new Set(), add = (v) => pushImgEntry(out, seen, v);
  if (isArr(raw.images)) raw.images.forEach(add);
  if (isArr(raw.content)) raw.content.forEach((p) => { if (p && (p.type === 'localImage' || p.type === 'image' || p.dataUrl)) add(p); });
  if (raw.imageGeneration?.savedPath || (raw.type === 'imageGeneration' && raw.savedPath)) add({ type: 'imageGeneration', savedPath: raw.imageGeneration?.savedPath || raw.savedPath });
  if (raw.imageView?.path || (raw.type === 'imageView' && raw.path)) add({ type: 'imageView', path: raw.imageView?.path || raw.path });
  if (typeof raw.dataUrl === 'string' && raw.dataUrl.startsWith('data:image/')) add({ type: 'image', dataUrl: raw.dataUrl });
  for (const tc of isArr(raw.toolCalls) ? raw.toolCalls : []) {
    const a = tc?.args;
    if (a?.savedPath) add({ type: 'imageGeneration', savedPath: a.savedPath });
    else if (tc?.name === 'imageView' && a?.path) add({ type: 'imageView', path: a.path });
  }
  return out;
}

const pickAsyncQs = (r) => ((r.delivery === 'async' || r.isAsyncQuestion) && isArr(r.questions) && r.questions.length ? r.questions : null);
const HB_BLOCK_RE = /(?:```(?:xml|html)?[ \t]*\r?\n)?<heartbeat\b[^>]*>([\s\S]*?)<\/heartbeat>(?:\r?\n```)?/i;
const HB_PARTIAL_RE = /^(?:```(?:xml|html)?[ \t]*\r?\n)?<heartbeat\b[^>]*>([\s\S]*)$/i;
const unwrapCdata = (s) => { const v = tr(s); const m = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(v); return m ? tr(m[1]) : v; };
const extractXmlTag = (body, tag) => { const m = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(body); return m ? unwrapCdata(m[1]) : ''; };

export function parseCodexHeartbeatText(rawText, { streaming = false, role = '' } = {}) {
  const src = String(rawText ?? '');
  const trimmed = src.trim();
  if (!trimmed) return null;
  if (role !== 'user' && trimmed === 'DONT_NOTIFY') {
    return { kind: 'reply', automationId: '', decision: 'DONT_NOTIFY', message: '', cleanText: '' };
  }
  const m = HB_BLOCK_RE.exec(src);
  if (m) {
    const body = m[1] || '';
    const decRaw = extractXmlTag(body, 'decision').toUpperCase();
    const automationId = extractXmlTag(body, 'automation_id');
    const message = extractXmlTag(body, 'message');
    const instructions = extractXmlTag(body, 'instructions');
    const currentTimeIso = extractXmlTag(body, 'current_time_iso');
    const hasTrigger = Boolean(instructions || currentTimeIso || /<heartbeat_interval\b/i.test(body));
    const hasReply = Boolean(decRaw || automationId || message);
    if (role !== 'user' && (hasReply || !hasTrigger)) {
      const decision = decRaw === 'DONT_NOTIFY' ? 'DONT_NOTIFY' : (decRaw || 'NOTIFY');
      const visibleText = `${src.slice(0, m.index)}\n${src.slice(m.index + m[0].length)}`.replace(/\n{3,}/g, '\n\n').trim();
      return { kind: 'reply', automationId, decision, message, cleanText: visibleText || message };
    }
    if (hasTrigger) {
      return { kind: 'trigger', currentTimeIso, instructions, cleanText: instructions || '' };
    }
  }
  if (streaming && role !== 'user') {
    const pm = HB_PARTIAL_RE.exec(trimmed);
    if (pm) {
      const body = pm[1] || '';
      const decRaw = extractXmlTag(body, 'decision').toUpperCase();
      const automationId = extractXmlTag(body, 'automation_id');
      let message = extractXmlTag(body, 'message');
      if (!message) {
        const msgOpen = /<message\b[^>]*>([\s\S]*)$/i.exec(body);
        if (msgOpen) message = msgOpen[1].replace(/<\/message[\s\S]*$/i, '').trim();
      }
      return { kind: 'reply', streaming: true, automationId, decision: decRaw === 'DONT_NOTIFY' ? 'DONT_NOTIFY' : (decRaw || ''), message, cleanText: message };
    }
  }
  return null;
}

function attachHeartbeatMeta(step, raw, role) {
  const existing = isObj(raw?.codexHeartbeat) ? raw.codexHeartbeat : isObj(raw?.heartbeat) ? raw.heartbeat : null;
  const parsed = parseCodexHeartbeatText(step.text, { role });
  if (existing) {
    step.codexHeartbeat = { ...existing };
    if (parsed) step.text = parsed.cleanText;
  } else if (parsed) {
    step.codexHeartbeat = parsed;
    step.text = parsed.cleanText;
  }
  return step;
}

function normalizeCodexAnsweredQuestions(rawList) {
  if (!isArr(rawList)) return [];
  const out = [];
  for (const q of rawList) {
    if (!isObj(q)) continue;
    const id = tr(q.id), header = tr(q.header || q.title), question = tr(q.question || q.prompt || q.text);
    const rawAns = isArr(q.answers) ? q.answers : (q.answer != null ? [q.answer] : []);
    const answers = rawAns.map((a) => (isObj(a) ? tr(a.label ?? a.value ?? a.text) : tr(a))).filter(Boolean);
    if (!question && !header && answers.length === 0) continue;
    out.push({ id, header, question, answers });
  }
  return out;
}

function normalizeRawCodexItem(raw, { turnId = '', idx = 0, streamEntry = null } = {}) {
  if (!isObj(raw)) return null;
  const itemId = getStepItemId(raw) || streamEntry?.itemId || '', resolvedTurnId = String(raw.turnId || turnId || streamEntry?.turnId || ''), imgs = extractRawStepImages(raw);
  if (NORMALIZED_TYPES.has(raw.type) || 'idx' in raw || 'codexKind' in raw) {
    const isQaResp = raw.type === 'userInputResponse' || raw.codexKind === 'userInputResponse';
    const out = { ...raw, itemId, turnId: resolvedTurnId, idx: Number.isInteger(raw.idx) ? raw.idx : idx, status: raw.status || 'DONE', text: isQaResp ? '' : String(raw.text ?? streamEntry?.text ?? '') };
    if (!out.createdAt && raw.createdAtMs != null) out.createdAt = raw.createdAtMs;
    if (isQaResp) {
      out.type = 'PLANNER_RESPONSE';
      out.codexKind = 'userInputResponse';
      out.codexAnsweredQuestions = normalizeCodexAnsweredQuestions(isArr(raw.codexAnsweredQuestions) ? raw.codexAnsweredQuestions : raw.questions);
      return out;
    }
    const th = tr(raw.thinking) ? String(raw.thinking) : String(streamEntry?.thinking || '');
    if (th) out.thinking = th;
    if (!out.output && streamEntry?.commandOutput) out.output = streamEntry.commandOutput;
    if (imgs.length) out.images = imgs;
    if (!out.codexAsyncQuestions) { const aq = pickAsyncQs(out); if (aq) out.codexAsyncQuestions = aq; }
    if ('codexAnsweredQuestions' in raw) out.codexAnsweredQuestions = normalizeCodexAnsweredQuestions(raw.codexAnsweredQuestions);
    if (out.type === 'PLANNER_RESPONSE' || out.type === 'USER_INPUT') attachHeartbeatMeta(out, raw, out.type === 'USER_INPUT' ? 'user' : 'assistant');
    return out;
  }
  const kind = String(raw.type || streamEntry?.codexKind || 'agentMessage');
  const base = { itemId, turnId: resolvedTurnId, idx, codexKind: kind, status: raw.status || (kind !== 'userMessage' && String(raw.turnStatus || '').toLowerCase() === 'inprogress' ? 'RUNNING' : 'DONE'), createdAt: raw.createdAt || raw.createdAtMs || raw.startedAtMs || streamEntry?.startedAt || undefined };
  if (kind === 'userInputResponse') {
    const qaList = normalizeCodexAnsweredQuestions(isArr(raw.codexAnsweredQuestions) ? raw.codexAnsweredQuestions : raw.questions);
    return { ...base, ...(raw.callId ? { callId: String(raw.callId) } : {}), status: raw.status || 'DONE', type: 'PLANNER_RESPONSE', codexKind: 'userInputResponse', text: '', codexAnsweredQuestions: qaList };
  }
  if (kind === 'userMessage') {
    const textParts = [], mediaNames = [];
    for (const p of isArr(raw.content) ? raw.content : []) {
      if (p?.type === 'text' && p.text) textParts.push(String(p.text));
      else if (p?.type === 'localImage' || p?.type === 'image') mediaNames.push(String(p.path || p.url || 'image'));
    }
    const o = { ...base, type: 'USER_INPUT', text: String(raw.text ?? textParts.join('\n')), mediaCount: Number(raw.mediaCount || mediaNames.length || imgs.length || 0) };
    if (raw.clientId || raw.clientUserMessageId) o.clientId = String(raw.clientId || raw.clientUserMessageId);
    if (mediaNames.length) o.mediaNames = mediaNames;
    if (imgs.length) o.images = imgs;
    return attachHeartbeatMeta(o, raw, 'user');
  }
  if (kind === 'plan') return { ...base, type: 'PLANNER_RESPONSE', codexKind: 'plan', text: String(raw.text ?? streamEntry?.plan ?? streamEntry?.text ?? '') };
  if (kind === 'reasoning') {
    const rawSum = tr(isArr(raw.summary) ? raw.summary.join('\n') : raw.summary), rawBody = tr(isArr(raw.content) ? raw.content.join('\n') : raw.text);
    return { ...base, type: 'TOOL_CALL', codexKind: 'reasoning', thinking: combineReasoningText(rawSum || tr(streamEntry?.reasoningSummary), rawBody || tr(streamEntry?.reasoningText)) || tr(streamEntry?.thinking), text: '' };
  }
  if (TOOL_KINDS.has(kind)) {
    const output = String(raw.aggregatedOutput || raw.output || streamEntry?.commandOutput || '');
    const args = raw.command ? { command: raw.command, cwd: raw.cwd || '', exitCode: raw.exitCode, durationMs: raw.durationMs } : raw.changes ? { changes: raw.changes } : raw.arguments || raw.args || (kind === 'imageGeneration' && raw.savedPath ? { savedPath: raw.savedPath } : kind === 'imageView' && raw.path ? { path: raw.path } : {});
    const o = { ...base, type: 'TOOL_CALL', text: output, toolCalls: [{ id: itemId || `tc-${idx}`, name: raw.tool || raw.toolName || kind, args, output, status: base.status }] };
    if (kind === 'fileChange' && (raw.diff || raw.patch)) o.codexDiff = raw.diff || raw.patch;
    if (imgs.length) o.images = imgs;
    return o;
  }
  if (CHECKPOINT_KINDS.has(kind)) return { ...base, type: 'CHECKPOINT', text: kind === 'contextCompaction' ? '上下文已压缩' : String(raw.review || kind) };
  if (raw.role === 'system') return { ...base, type: 'SYSTEM_MESSAGE', text: String(raw.text || '') };
  const asyncQs = pickAsyncQs(raw) || raw.codexAsyncQuestions, rawAgentText = String(raw.text ?? streamEntry?.agentMessage ?? streamEntry?.text ?? '');
  const o = { ...base, type: 'PLANNER_RESPONSE', codexKind: 'agentMessage', text: rawAgentText || (!rawAgentText.trim() && isArr(asyncQs) ? asyncQs.map((q) => String(q?.question || q?.title || '')).filter(Boolean).join('\n') : '') };
  if (asyncQs) o.codexAsyncQuestions = asyncQs;
  if (imgs.length) o.images = imgs;
  return attachHeartbeatMeta(o, raw, 'assistant');
}

function createStreamEntry({ itemId, turnId, channel, normalized = null }) {
  const kind = normalized?.codexKind || (channel === 'plan' ? 'plan' : channel === 'commandOutput' ? 'commandExecution' : channel.startsWith('reasoning') ? 'reasoning' : 'agentMessage'), nowTs = Date.now();
  return {
    itemId, turnId, type: normalized?.type || (kind === 'reasoning' || TOOL_KINDS.has(kind) ? 'TOOL_CALL' : 'PLANNER_RESPONSE'), codexKind: kind,
    agentMessage: kind === 'agentMessage' ? normalized?.text || '' : '', plan: kind === 'plan' ? normalized?.text || '' : '',
    reasoningSummary: '', reasoningText: normalized?.thinking || '', commandOutput: normalized?.output || '',
    text: normalized?.text || '', thinking: normalized?.thinking || '', toolCalls: normalized?.toolCalls || null, images: normalized?.images || null,
    status: 'RUNNING', startedAt: nowTs, updatedAt: nowTs,
  };
}

function applySingleStreamDelta(codexState, d) {
  const threadId = tr(d?.threadId), itemId = tr(d?.itemId), delta = typeof d?.delta === 'string' ? d.delta : '';
  if (!threadId || !itemId || !delta || hasDoneStep(codexState.snapshots?.[threadId], itemId)) return;
  const stream = ensureStream(codexState, threadId), turnId = tr(d?.turnId || stream.activeTurnId), ch = resolveDeltaChannel(d);
  const e = (stream.itemsById[itemId] ||= (stream.order.push(itemId), createStreamEntry({ itemId, turnId, channel: ch })));
  if (turnId) { e.turnId = turnId; stream.activeTurnId ||= turnId; }
  stream.status = 'RUNNING'; stream.updatedAt = e.updatedAt = Date.now();
  if (ch === 'plan') { e.text = e.plan += delta; e.codexKind = 'plan'; e.type = 'PLANNER_RESPONSE'; }
  else if (ch === 'reasoningSummary' || ch === 'reasoningText') { e[ch] += delta; e.thinking = combineReasoningText(e.reasoningSummary, e.reasoningText); }
  else if (ch === 'commandOutput') { e.output = e.commandOutput += delta; e.type = 'TOOL_CALL'; }
  else { e.text = e.agentMessage += delta; e.codexKind ||= 'agentMessage'; e.type = 'PLANNER_RESPONSE'; }
}

export function applyCodexStreamDelta(codexState, payload) {
  if (badS(codexState, payload)) return codexState;
  for (const item of isArr(payload.deltas) ? payload.deltas : [payload]) applySingleStreamDelta(codexState, item);
  return codexState;
}

const asNum = (v) => (v == null || v === '' ? NaN : Number(v));
const findStepIdx = (snap, itemId) => snap.steps.findIndex((s) => getStepItemId(s) === itemId);
const pruneStream = (stream, dropFn) => {
  for (const id of Object.keys(stream.itemsById)) if (dropFn(id, stream.itemsById[id])) delete stream.itemsById[id];
  stream.order = stream.order.filter((id) => Boolean(stream.itemsById[id]));
};

export function applyCodexItemEvent(codexState, payload) {
  if (badS(codexState, payload)) return codexState;
  const threadId = tr(payload.threadId), rawItem = payload.step || payload.item || payload, itemId = tr(payload.itemId || getStepItemId(rawItem));
  if (!threadId || !itemId) return codexState;
  const turnId = tr(payload.turnId || rawItem?.turnId), isDone = isCodexItemCompleted(payload), stream = ensureStream(codexState, threadId), snap = ensureSnapshot(codexState, threadId);
  if (!isDone && evStr(payload).includes('started')) {
    if (hasDoneStep(snap, itemId)) return codexState;
    if (turnId) stream.activeTurnId = turnId;
    stream.status = 'RUNNING'; stream.updatedAt = Date.now();
    if (!stream.itemsById[itemId]) { stream.itemsById[itemId] = createStreamEntry({ itemId, turnId, channel: 'agentMessage', normalized: normalizeRawCodexItem(rawItem, { turnId, idx: snap.steps.length }) }); stream.order.push(itemId); }
    return codexState;
  }
  if (isDone) {
    const existingIdx = findStepIdx(snap, itemId), nextIdx = existingIdx >= 0 && Number.isInteger(snap.steps[existingIdx]?.idx) ? snap.steps[existingIdx].idx : snap.steps.length;
    const step = normalizeRawCodexItem(rawItem, { turnId: turnId || stream.activeTurnId, idx: nextIdx, streamEntry: stream.itemsById[itemId] || null });
    if (step) {
      step.itemId = itemId;
      if (step.type === 'USER_INPUT') { const oi = snap.steps.findIndex((s) => s?.optimistic && s.type === 'USER_INPUT' && (!step.turnId || !s.turnId || s.turnId === step.turnId)); if (oi >= 0) snap.steps.splice(oi, 1); }
      const ci = findStepIdx(snap, itemId);
      if (ci >= 0) { const pt = snap.steps[ci]?.thinking; snap.steps[ci] = { ...snap.steps[ci], ...(step.codexKind === 'reasoning' && !tr(step.thinking) && tr(pt) ? { ...step, thinking: pt } : step), idx: ci }; }
      else snap.steps.push({ ...step, idx: snap.steps.length });
    }
    delete stream.itemsById[itemId]; stream.order = stream.order.filter((id) => id !== itemId);
    if (stream.status === 'RUNNING') stream.updatedAt = Date.now();
    const pSc = asNum(payload.stepCount);
    if (Number.isFinite(pSc) || existingIdx < 0) patchMatchingThreads(codexState, threadId, (t) => { t.stepCount = Number.isFinite(pSc) ? Math.max(Number(t.stepCount || 0), pSc) : Math.max(Number(t.stepCount || 0) + 1, snap.steps.length); });
  }
  return codexState;
}

const TURN_ST = { interrupted: 'CANCELED', canceled: 'CANCELED', failed: 'ERROR', error: 'ERROR', inprogress: 'RUNNING', running: 'RUNNING' };
export function applyCodexTurnEvent(codexState, payload) {
  if (badS(codexState, payload)) return codexState;
  const threadId = tr(payload.threadId);
  if (!threadId) return codexState;
  const turn = isObj(payload.turn) ? payload.turn : null, turnId = tr(payload.turnId || turn?.id), ts = String(payload.status || turn?.status || '').toLowerCase(), isDone = isCodexTurnCompleted(payload);
  const stream = ensureStream(codexState, threadId), snap = codexState.snapshots?.[threadId] || null, nextStatus = isDone ? (TURN_ST[ts || 'completed'] || 'IDLE') : 'RUNNING';
  if (!isDone) { if (turnId) stream.activeTurnId = turnId; stream.status = 'RUNNING'; stream.updatedAt = Date.now(); }
  else {
    pruneStream(stream, (_, e) => !turnId || !e?.turnId || e.turnId === turnId);
    if (!turnId || !stream.activeTurnId || stream.activeTurnId === turnId) { stream.activeTurnId = ''; stream.status = 'idle'; stream.updatedAt = 0; }
  }
  if (snap) { snap.activeTurnId = !isDone ? (turnId || snap.activeTurnId) : ((!turnId || snap.activeTurnId === turnId) ? '' : snap.activeTurnId); snap.turnActive = !isDone; snap.status = nextStatus; }
  const pSc = asNum(payload.stepCount), pTc = asNum(payload.turnCount);
  patchMatchingThreads(codexState, threadId, (t) => {
    t.status = nextStatus; t.turnActive = t.isRunning = !isDone; t.activeTurnId = !isDone ? turnId || t.activeTurnId || '' : '';
    if (Number.isFinite(pSc)) t.stepCount = Math.max(Number(t.stepCount || 0), pSc);
    if (Number.isFinite(pTc)) t.turnCount = Math.max(Number(t.turnCount || 0), pTc);
    if (isDone) t.updatedAt = Date.now();
  });
  return codexState;
}

function extractStepsFromSnap(snap) {
  if (isArr(snap?.steps)) return snap.steps.map((s, i) => normalizeRawCodexItem(s, { idx: Number.isInteger(s?.idx) ? s.idx : i })).filter(Boolean);
  const out = [];
  for (const turn of isArr(snap?.turns) ? snap.turns : []) for (const raw of isArr(turn?.items) ? turn.items : []) { const step = normalizeRawCodexItem(raw, { turnId: String(turn?.id || ''), idx: out.length }); if (step) out.push(step); }
  return out;
}

export function applyCodexSnapshot(codexState, threadId, snap, { prependOlder = false } = {}) {
  if (badS(codexState, snap) || !threadId) return codexState;
  const target = ensureSnapshot(codexState, threadId), incoming = extractStepsFromSnap(snap), existing = isArr(target.steps) ? target.steps : [];
  let merged, preservedOlder = false;
  if (prependOlder) {
    const existingKeys = new Set(existing.map((s, i) => getStepDedupKey(s, i))), olderUnique = [], seen = new Set();
    incoming.forEach((s, i) => { const k = getStepDedupKey(s, i); if (!seen.has(k) && !existingKeys.has(k)) { seen.add(k); olderUnique.push(s); } });
    merged = [...olderUnique, ...existing];
  } else {
    const prevTh = new Map();
    for (const [id, entry] of Object.entries(codexState.streams?.[threadId]?.itemsById || {})) if (id && tr(entry?.thinking)) prevTh.set(id, entry.thinking);
    for (const prev of existing) { const id = getStepItemId(prev); if (id && tr(prev?.thinking)) prevTh.set(id, prev.thinking); }
    const byKey = new Map();
    incoming.forEach((step, i) => byKey.set(getStepDedupKey(step, i), step));
    const tail = [...byKey.values()].map((s) => { const id = getStepItemId(s); return s?.codexKind === 'reasoning' && !tr(s.thinking) && id && prevTh.has(id) ? { ...s, thinking: prevTh.get(id) } : s; });
    merged = tail;
    if (tail.length && existing.length) {
      const incomingKeys = new Set(byKey.keys()), incomingTurns = new Set(tail.map((s) => tr(s?.turnId)).filter(Boolean));
      const overlapIdx = existing.findIndex((s, i) => !s?.optimistic && (incomingKeys.has(getStepDedupKey(s, i)) || (tr(s?.turnId) && incomingTurns.has(tr(s.turnId)))));
      if (overlapIdx > 0) {
        const olderPrefix = existing.slice(0, overlapIdx).filter((s, i) => !s?.optimistic && !incomingKeys.has(getStepDedupKey(s, i)));
        if (olderPrefix.length) { merged = [...olderPrefix, ...tail]; preservedOlder = true; }
      }
    }
    if (!merged.length && (snap.turnActive || snap.activeTurnId) && existing.length) merged = existing.filter((s) => s?.optimistic);
  }
  target.hydrated = true;
  target.steps = merged.map((s, idx) => ({ ...s, idx: Number.isInteger(s?.idx) && !prependOlder && !preservedOlder ? s.idx : idx }));
  if (!preservedOlder) {
    for (const k of ['hasMore', 'backwardsCursor', 'nextBeforeIdx']) if (k in snap) target[k] = k === 'hasMore' ? Boolean(snap[k]) : (snap[k] ?? null);
  }
  if (!prependOlder) {
    if ('activeTurnId' in snap) target.activeTurnId = String(snap.activeTurnId || '');
    if ('turnActive' in snap) target.turnActive = Boolean(snap.turnActive);
    if ('status' in snap) target.status = snap.status || (target.turnActive ? 'RUNNING' : 'IDLE');
    if (snap.source) target.source = snap.source;
  }
  const doneIds = new Set(target.steps.filter(isStepDone).map(getStepItemId).filter(Boolean)), explicitIdle = snap.turnActive === false && !snap.activeTurnId, stream = codexState.streams?.[threadId];
  if (stream?.itemsById) {
    pruneStream(stream, (id) => doneIds.has(id) || (!prependOlder && explicitIdle));
    if (!prependOlder && explicitIdle) { stream.activeTurnId = ''; stream.status = 'idle'; }
  }
  const sSc = asNum(snap.stepCount);
  patchMatchingThreads(codexState, threadId, (t) => {
    t.stepCount = Math.max(Number(t.stepCount || 0), Number.isFinite(sSc) ? sSc : 0, target.steps.length);
    if (!prependOlder && 'turnActive' in snap) { t.turnActive = t.isRunning = Boolean(snap.turnActive); if (!snap.turnActive) t.activeTurnId = ''; }
  });
  return codexState;
}

export function mergeCodexInboxDelta(codexState, inboxPayload) {
  if (badS(codexState, inboxPayload)) return codexState;
  const prevItems = isArr(codexState.inbox?.items) ? codexState.inbox.items : [];
  let nextItems;
  if (isArr(inboxPayload.items)) nextItems = inboxPayload.items.filter(Boolean);
  else {
    const map = new Map(prevItems.filter(Boolean).map((it) => [String(it.id || it.requestId), it]));
    for (const it of isArr(inboxPayload.upsert) ? inboxPayload.upsert : inboxPayload.item ? [inboxPayload.item] : []) {
      const k = it ? String(it.id || it.requestId || '') : '';
      if (k) map.set(k, { ...(map.get(k) || {}), ...it });
    }
    for (const rm of isArr(inboxPayload.removeIds) ? inboxPayload.removeIds : inboxPayload.resolvedId != null ? [inboxPayload.resolvedId] : []) {
      const k = String(rm), cur = map.get(k);
      if (cur?.state === 'pending' && inboxPayload.resolvedState) map.set(k, { ...cur, state: inboxPayload.resolvedState });
      else map.delete(k);
    }
    nextItems = [...map.values()];
  }
  const pendingByThread = dict();
  let total = 0, blocking = 0, question = 0, approval = 0;
  for (const it of nextItems) {
    if (it?.state !== 'pending') continue;
    total += 1; if (it.isBlocking !== false) blocking += 1;
    if (isCodexQuestion(it)) question += 1; else approval += 1;
    if (it.threadId) pendingByThread[String(it.threadId)] = (pendingByThread[String(it.threadId)] || 0) + 1;
  }
  codexState.inbox = { ok: inboxPayload.ok !== undefined ? Boolean(inboxPayload.ok) : true, counts: { total, blocking, question, approval }, items: nextItems };
  for (const t of codexState.threads || []) if (t?.id) t.waitingCount = pendingByThread[t.id] || 0;
  return codexState;
}

export const computeCodexInboxBadgeCount = (s) => Math.min(99, (isArr(s?.inbox?.items) ? s.inbox.items : []).filter((it) => it?.state === 'pending').length);

export function getCodexVisibleSteps(codexState, threadId) {
  if (!codexState || !threadId) return [];
  const snapSteps = isArr(codexState.snapshots?.[threadId]?.steps) ? codexState.snapshots[threadId].steps : [], out = [], seenIds = new Set(), stream = codexState.streams?.[threadId];
  for (const s of snapSteps) {
    if (!s) continue;
    const id = getStepItemId(s); if (id) seenIds.add(id);
    const live = id && !isStepDone(s) ? stream?.itemsById?.[id] : null;
    if (live) {
      const o = { ...s, text: live.text || s.text, isStreaming: true };
      const hb = o.type === 'PLANNER_RESPONSE' ? parseCodexHeartbeatText(o.text, { streaming: true, role: 'assistant' }) : null;
      if (hb) { o.codexHeartbeat = hb; o.text = hb.cleanText; }
      if (live.thinking) o.thinking = live.thinking; if (live.output) o.output = live.output; out.push(o);
    } else out.push(s);
  }
  if (stream?.itemsById) {
    for (const itemId of (isArr(stream.order) && stream.order.length ? stream.order : Object.keys(stream.itemsById))) {
      if (!itemId || seenIds.has(itemId)) continue;
      const e = stream.itemsById[itemId];
      if (!e || (!e.text && !e.thinking && !e.output && !e.toolCalls?.length && e.status !== 'RUNNING')) continue;
      seenIds.add(itemId);
      const o = { itemId, turnId: e.turnId || stream.activeTurnId || '', idx: out.length, type: e.type || 'PLANNER_RESPONSE', codexKind: e.codexKind || 'agentMessage', status: e.status || 'RUNNING', text: e.text || '', createdAt: e.startedAt || e.updatedAt, isStreaming: true };
      const hb = o.type === 'PLANNER_RESPONSE' ? parseCodexHeartbeatText(o.text, { streaming: true, role: 'assistant' }) : null;
      if (hb) { o.codexHeartbeat = hb; o.text = hb.cleanText; }
      if (e.thinking) o.thinking = e.thinking;
      if (e.output) o.output = e.output;
      if (isArr(e.toolCalls)) o.toolCalls = e.toolCalls;
      if (isArr(e.images) && e.images.length) o.images = e.images;
      out.push(o);
    }
  }
  return out;
}

export function reconcileCodexUncertainSend(codexState, threadId) {
  const rec = codexState?.uncertainSendByThread?.[threadId];
  if (!rec) return null;
  const wantId = tr(rec.clientUserMessageId), wantText = tr(rec.textFull || rec.textPreview);
  const matched = getCodexVisibleSteps(codexState, threadId).filter((s) => s && (s.type === 'USER_INPUT' || s.codexKind === 'userMessage')).slice(-12)
    .some((s) => { const cid = tr(s.clientId || s.clientUserMessageId); return (wantId && cid && cid === wantId) || Boolean(wantText && tr(s.text) === wantText); });
  delete codexState.uncertainSendByThread[threadId];
  return { matched, rec };
}
