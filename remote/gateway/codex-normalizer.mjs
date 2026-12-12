/**
 * MAGA Remote Gateway — Pure Normalization Functions for Codex Projects, Threads, Turns, Items & Models
 * Zero third-party dependencies (Node >= 22 built-ins only).
 */
import os from 'node:os';
import path from 'node:path';
export {
  DEFAULT_CODEX_SNAPSHOT_MAX_BYTES, applyCodexSnapshotByteBudget,
} from './codex-snapshot-budget.mjs';
import {
  normalizeSandboxPolicy, inferPermissionMode,
} from './codex-policy.mjs';
export {
  normalizeSandboxMode, normalizeSandboxPolicy, inferPermissionMode, resolvePermissionSpec,
  buildInboxRpcResponse,
} from './codex-policy.mjs';

export const SENSITIVE_GIT_FILE_RE =
  /(?:^|\/)(?:\.env(?:\.[^/]*)?|\.git\/|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?|.*\.(?:pem|key|p12|pfx|keystore))$/i;

export const CODEX_PINNED_SECTION_ID = '01984de2-8f74-7c91-a3b2-5c5e937cf318';

export function isPinnedSection(sectionOrId, pinnedSectionId = CODEX_PINNED_SECTION_ID) {
  if (!sectionOrId) return false;
  const targetId = String(pinnedSectionId || CODEX_PINNED_SECTION_ID).trim();
  if (typeof sectionOrId === 'string') {
    const id = sectionOrId.trim();
    return Boolean(id && (id === targetId || id === CODEX_PINNED_SECTION_ID));
  }
  if (typeof sectionOrId === 'object') {
    const id = String(sectionOrId.id || '').trim();
    if (id && (id === targetId || id === CODEX_PINNED_SECTION_ID)) return true;
    return String(sectionOrId.name || '').trim().toLowerCase() === 'pinned';
  }
  return false;
}

export function toMs(ts) {
  if (ts === null || ts === undefined || ts === '') return 0;
  if (typeof ts === 'number') {
    if (!Number.isFinite(ts) || ts <= 0) return 0;
    return ts < 1e12 ? Math.round(ts * 1000) : Math.round(ts);
  }
  if (typeof ts === 'string') {
    const trimmed = ts.trim();
    if (!trimmed) return 0;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (!Number.isFinite(n) || n <= 0) return 0;
      return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }
  return 0;
}

export function isUncOrDevicePath(rawPath, { platform = process.platform } = {}) {
  const s = String(rawPath || '').trim();
  if (!s) return false;
  if (/^[\\/]{2}\?[\\/]UNC[\\/]/i.test(s)) return true;
  if (/^[\\/]{2}\?[\\/][A-Za-z]:/.test(s)) return false;
  if (/^[\\/]{2}/.test(s)) return true;
  if (/^file:\/\//i.test(s)) {
    if (/^file:\/\/\/[\\/]*\\|^file:\/\/localhost[\\/]{2}/i.test(s)) return true;
    try {
      const u = new URL(s);
      const host = String(u.hostname || '').trim().toLowerCase();
      if (host && host !== 'localhost') return true;
      const decodedPath = decodeURIComponent(u.pathname || '');
      if (/^\/\\|^\\/.test(decodedPath)) return true;
      if (/^[\\/]{2}/.test(decodedPath) && platform === 'win32') return true;
    } catch {
      return true;
    }
  }
  return false;
}

export function stripWinExtendedPrefix(p) {
  const s = String(p || '').trim();
  if (!s) return '';
  if (/^[\\/]{2}\?[\\/]UNC[\\/]/i.test(s)) return `\\\\${s.slice(8)}`;
  if (/^[\\/]{2}\?[\\/][A-Za-z]:/.test(s)) return s.slice(4);
  return s;
}

export function normalizePathKey(p) {
  const raw = stripWinExtendedPrefix(p);
  if (!raw) return '';
  let norm = raw.replace(/\\/g, '/').replace(/\/+/g, '/');
  if (norm.length > 1 && norm.endsWith('/') && !/^[A-Za-z]:\/$/.test(norm)) {
    norm = norm.slice(0, -1);
  }
  if (/^[A-Za-z]:/.test(norm) || process.platform === 'win32') {
    norm = norm.toLowerCase();
  }
  return norm;
}

export function formatShortPath(absPath) {
  const s = stripWinExtendedPrefix(absPath);
  if (!s) return '';
  const home = os.homedir();
  if (home && (s === home || s.startsWith(`${home}${path.sep}`) || s.startsWith(`${home}/`))) {
    return s === home ? '~' : `~${s.slice(home.length)}`;
  }
  return s;
}

export function normalizeProject(raw = {}, position = 0) {
  const roots = Array.isArray(raw.roots)
    ? raw.roots.map((r) => (typeof r === 'string' ? r : r?.path)).map((p) => stripWinExtendedPrefix(p)).filter(Boolean)
    : [];
  const rootPath = roots[0] || stripWinExtendedPrefix(raw.rootPath || raw.cwd);
  const createdAtMs = toMs(raw.createdAtMs ?? raw.createdAt);
  const updatedAtMs = toMs(raw.updatedAtMs ?? raw.updatedAt) || createdAtMs;
  const recencyAtMs = toMs(raw.recencyAtMs ?? raw.recencyAt) || updatedAtMs || createdAtMs;
  const id = String(raw.id || '').trim();
  const fallbackName = rootPath ? path.basename(rootPath.replace(/[\\/]+$/, '')) : '';
  const name = String(raw.name || '').trim() || fallbackName || id || 'Project';
  return {
    id,
    name,
    rootPath,
    roots,
    shortPath: formatShortPath(rootPath),
    position: typeof raw.position === 'number' && Number.isFinite(raw.position) ? raw.position : position,
    metadata: raw.metadata && typeof raw.metadata === 'object' ? { ...raw.metadata } : {},
    createdAtMs,
    updatedAtMs,
    recencyAtMs,
  };
}

export function buildProjectPathIndex(projects = []) {
  const entries = [];
  for (const proj of projects) {
    if (!proj || !proj.id) continue;
    const roots = Array.isArray(proj.roots) && proj.roots.length > 0 ? proj.roots : [proj.rootPath];
    for (const root of roots) {
      const key = normalizePathKey(root);
      if (key) entries.push({ key, project: proj });
    }
  }
  entries.sort((a, b) => b.key.length - a.key.length);
  return entries;
}

export function matchProjectByCwd(cwd, projectsById = new Map(), projectPathIndex = []) {
  const cwdKey = normalizePathKey(cwd);
  if (!cwdKey) return null;
  for (const entry of projectPathIndex) {
    if (!entry || !entry.key) continue;
    const prefix = entry.key.endsWith('/') ? entry.key : `${entry.key}/`;
    if (cwdKey === entry.key || cwdKey.startsWith(prefix)) {
      return (entry.project?.id && projectsById.get(entry.project.id)) || entry.project;
    }
  }
  return null;
}

export function normalizeThreadStatus(rawStatus) {
  if (typeof rawStatus === 'string') {
    const s = rawStatus.trim() || 'idle';
    return {
      status: s,
      activeFlags: [],
      isRunning: s === 'running' || s === 'waitingOnUserInput' || s === 'waitingOnApproval',
      isWaiting: s === 'waitingOnUserInput' || s === 'waitingOnApproval',
    };
  }
  if (rawStatus && typeof rawStatus === 'object') {
    const t = String(rawStatus.type || '').trim();
    const activeFlags = Array.isArray(rawStatus.activeFlags) ? rawStatus.activeFlags.map(String) : [];
    if (t === 'active') {
      const status = activeFlags.includes('waitingOnUserInput')
        ? 'waitingOnUserInput'
        : activeFlags.includes('waitingOnApproval')
          ? 'waitingOnApproval'
          : 'running';
      return { status, activeFlags, isRunning: true, isWaiting: status !== 'running' };
    }
    return { status: t || 'idle', activeFlags, isRunning: false, isWaiting: false };
  }
  return { status: 'idle', activeFlags: [], isRunning: false, isWaiting: false };
}

function firstLine(str, maxLen = 96) {
  const clean = String(str || '').replace(/\r?\n+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

export function normalizeThread(raw = {}, projectsById = new Map(), projectPathIndex = [], extras = {}) {
  const cwd = stripWinExtendedPrefix(raw.cwd);
  const explicitPid = typeof raw.projectId === 'string' && raw.projectId.trim() ? raw.projectId.trim() : '';
  const assignedPid = !explicitPid && typeof extras.assignedProjectId === 'string' && extras.assignedProjectId.trim()
    ? extras.assignedProjectId.trim()
    : '';
  let matchedProject = (explicitPid || assignedPid) ? projectsById.get(explicitPid || assignedPid) || null : null;
  if (!matchedProject && !explicitPid && !assignedPid && !extras.isProjectless) {
    if (cwd) matchedProject = matchProjectByCwd(cwd, projectsById, projectPathIndex);
    if (!matchedProject && extras.workspaceRootHint) {
      matchedProject = matchProjectByCwd(extras.workspaceRootHint, projectsById, projectPathIndex);
    }
  }
  const projectId = explicitPid || assignedPid || matchedProject?.id || '';
  const cwdFolderName = cwd ? path.basename(cwd.replace(/[\\/]+$/, '')) : '';
  const projectName = matchedProject?.name || (extras.isProjectless && !projectId ? '' : (cwdFolderName || projectId || '未归类目录'));
  const st = normalizeThreadStatus(extras.statusOverride ?? raw.status);
  const activeTurnId = extras.activeTurnId != null && String(extras.activeTurnId).trim()
    ? String(extras.activeTurnId).trim()
    : null;
  const effectiveRunning = Boolean(st.isRunning || activeTurnId);
  const createdAtMs = toMs(raw.createdAtMs ?? raw.createdAt);
  const updatedAtMs = toMs(raw.updatedAtMs ?? raw.updatedAt) || createdAtMs;
  const recencyAtMs = toMs(raw.recencyAtMs ?? raw.recencyAt) || updatedAtMs || createdAtMs;
  const title = String(raw.name || '').trim() || firstLine(raw.preview) || firstLine(raw.title) || 'Codex 会话';
  const rawStepCount = extras.stepCount ?? raw.stepCount;
  const stepCount = Number.isFinite(Number(rawStepCount)) ? Math.max(0, Math.floor(Number(rawStepCount))) : 0;
  const rawTurnCount = extras.turnCount ?? raw.turnCount;
  const turnCount = Number.isFinite(Number(rawTurnCount)) ? Math.max(0, Math.floor(Number(rawTurnCount))) : 0;
  const approvalPolicy = extras.approvalPolicy ?? raw.approvalPolicy ?? '';
  const sandboxPolicy = normalizeSandboxPolicy(extras.sandboxPolicy ?? raw.sandboxPolicy ?? extras.sandbox ?? raw.sandbox);
  const rawPermMode = typeof (extras.permissionMode ?? raw.permissionMode) === 'string'
    ? String(extras.permissionMode ?? raw.permissionMode).trim()
    : '';
  const permissionMode = rawPermMode || inferPermissionMode(approvalPolicy, sandboxPolicy || extras.sandbox || raw.sandbox || '');

  return {
    id: String(raw.id || ''),
    provider: 'codex',
    title,
    name: raw.name ?? null,
    preview: String(raw.preview || ''),
    cwd,
    shortPath: formatShortPath(cwd),
    projectId,
    projectName,
    status: effectiveRunning ? 'RUNNING' : st.status,
    rawStatus: raw.status ?? null,
    activeFlags: st.activeFlags,
    isRunning: effectiveRunning,
    turnActive: effectiveRunning,
    isWaiting: st.isWaiting,
    isDesktopActive: Boolean(extras.isDesktopActive ?? raw.isDesktopActive),
    model: raw.model ?? null,
    modelProvider: raw.modelProvider || 'openai',
    reasoningEffort: raw.reasoningEffort ?? null,
    cliVersion: raw.cliVersion || '',
    ephemeral: Boolean(raw.ephemeral),
    archived: Boolean(extras.archived ?? raw.archived),
    pinned: extras.pinned !== undefined ? Boolean(extras.pinned) : isPinnedSection(raw.section),
    unread: !effectiveRunning && !st.isWaiting && Number(extras.pendingCount || 0) === 0 && Boolean(extras.unread ?? raw.unread),
    pendingCount: Number(extras.pendingCount || 0),
    blockingCount: Number(extras.blockingCount || 0),
    queueCount: Number(extras.queueCount || 0),
    stepCount,
    turnCount,
    activeTurnId,
    createdAtMs,
    updatedAtMs,
    recencyAtMs,
    lastModifiedTime: recencyAtMs || updatedAtMs || createdAtMs,
    forkedFromId: raw.forkedFromId ?? null,
    sessionId: raw.sessionId ?? null,
    source: raw.source ?? null,
    ...(approvalPolicy ? { approvalPolicy } : {}),
    ...(sandboxPolicy ? { sandboxPolicy } : {}),
    ...(permissionMode ? { permissionMode } : {}),
  };
}

export function normalizeSqlProjectRow(row = {}, rootRows = [], index = 0) {
  let metadata = {};
  if (row.metadata && typeof row.metadata === 'object') {
    metadata = row.metadata;
  } else if (typeof row.metadata === 'string' && row.metadata.trim()) {
    try { metadata = JSON.parse(row.metadata); } catch { metadata = {}; }
  }
  const roots = (Array.isArray(rootRows) ? rootRows : [])
    .map((r) => (typeof r === 'string' ? r : r?.path))
    .map((p) => String(p || '').trim())
    .filter(Boolean)
    .map((p) => ({ path: p }));
  return normalizeProject(
    {
      id: row.id,
      name: row.name,
      metadata,
      position: row.position,
      createdAtMs: row.created_at_ms ?? row.createdAtMs,
      updatedAtMs: row.updated_at_ms ?? row.updatedAtMs,
      roots,
    },
    index
  );
}

export function normalizeSqlThreadRow(row = {}, projectsById = new Map(), projectPathIndex = [], extras = {}) {
  const preview = String(row.preview || row.first_user_message || '').trim();
  const raw = {
    id: row.id,
    cwd: row.cwd || '',
    title: row.title || '',
    name: row.name ?? null,
    preview,
    projectId: row.project_id ?? null,
    status: { type: 'idle' },
    model: row.model ?? null,
    modelProvider: row.model_provider || 'openai',
    reasoningEffort: row.reasoning_effort ?? null,
    cliVersion: row.cli_version || '',
    ephemeral: Boolean(row.ephemeral),
    archived: Boolean(row.archived),
    createdAtMs: row.created_at_ms ?? row.created_at,
    updatedAtMs: row.updated_at_ms ?? row.updated_at,
    recencyAtMs: row.recency_at_ms ?? row.recency_at,
    source: row.source || row.originator || row.thread_source || null,
    gitBranch: row.git_branch ?? null,
    tokensUsed: row.tokens_used ?? 0,
  };
  return normalizeThread(raw, projectsById, projectPathIndex, {
    ...extras,
    pinned: extras.pinned !== undefined ? extras.pinned : (Boolean(row.is_pinned) || isPinnedSection(row.thread_section_id)),
  });
}

export function normalizeSqlTurnRow(turnRow = {}, itemRows = []) {
  const items = [];
  for (const r of Array.isArray(itemRows) ? itemRows : []) {
    if (!r) continue;
    let parsed = null;
    if (r.item_json && typeof r.item_json === 'string') {
      try { parsed = JSON.parse(r.item_json); } catch { parsed = null; }
    } else if (r.item_json && typeof r.item_json === 'object') {
      parsed = r.item_json;
    }
    const baseItem = parsed && typeof parsed === 'object' ? { ...parsed } : {};
    if (!baseItem.id && r.item_id) baseItem.id = r.item_id;
    if (!baseItem.type && r.item_type) baseItem.type = r.item_type;
    if (baseItem.startedAtMs === undefined && (r.started_at_ms ?? r.created_at_ms) != null) {
      baseItem.startedAtMs = r.started_at_ms ?? r.created_at_ms;
    }
    if (baseItem.completedAtMs === undefined && r.completed_at_ms != null) {
      baseItem.completedAtMs = r.completed_at_ms;
    }
    if (baseItem.type) items.push(baseItem);
  }
  return {
    id: String(turnRow.turn_id || turnRow.id || ''),
    status: String(turnRow.status || 'completed'),
    startedAt: turnRow.started_at ?? turnRow.startedAt ?? null,
    completedAt: turnRow.completed_at ?? turnRow.completedAt ?? null,
    durationMs: turnRow.duration_ms ?? turnRow.durationMs ?? null,
    rootTurnId: turnRow.root_turn_id ?? null,
    items,
  };
}

const MAX_INLINE_IMAGE_GEN_CHARS = 450 * 1024;
const MAX_CMD_OUTPUT_CHARS = 32_768;
const MAX_FILE_DIFF_CHARS = 49_152;
const MAX_TOOL_PAYLOAD_CHARS = 32_768;

/**
 * Truncate oversized strings preserving head + tail with a clear truncation notice.
 */
export function truncateLargePayload(str, maxChars = MAX_TOOL_PAYLOAD_CHARS) {
  const s = typeof str === 'string' ? str : String(str ?? '');
  if (!Number.isFinite(maxChars) || maxChars <= 0 || s.length <= maxChars) return s;
  const headLen = Math.max(1, Math.floor(maxChars * 0.65));
  const tailLen = Math.max(0, maxChars - headLen);
  const truncatedCount = Math.max(1, s.length - headLen - tailLen);
  return `${s.slice(0, headLen)}\n... [truncated ${truncatedCount} chars] ...\n${tailLen > 0 ? s.slice(s.length - tailLen) : ''}`;
}

function capToolValue(val, maxChars = MAX_TOOL_PAYLOAD_CHARS) {
  if (val === null || val === undefined) return val;
  if (typeof val === 'string') return truncateLargePayload(val, maxChars);
  try {
    const json = JSON.stringify(val);
    if (typeof json === 'string' && json.length > maxChars) return truncateLargePayload(json, maxChars);
  } catch {
    return truncateLargePayload(String(val), maxChars);
  }
  return val;
}

function capContentItems(items, maxChars = MAX_TOOL_PAYLOAD_CHARS) {
  if (!Array.isArray(items) || items.length === 0) return [];
  try {
    const json = JSON.stringify(items);
    if (typeof json === 'string' && json.length > maxChars) {
      return [{ type: 'text', text: truncateLargePayload(json, maxChars) }];
    }
  } catch {
    return [{ type: 'text', text: truncateLargePayload(String(items), maxChars) }];
  }
  return items;
}
const SNAKE_ITEM_TYPE_MAP = Object.freeze({
  user_message: 'userMessage',
  agent_message: 'agentMessage',
  command_execution: 'commandExecution',
  file_change: 'fileChange',
  mcp_tool_call: 'mcpToolCall',
  dynamic_tool_call: 'dynamicToolCall',
  web_search: 'webSearch',
  collab_agent_tool_call: 'collabAgentToolCall',
  sub_agent_activity: 'subAgentActivity',
  image_view: 'imageView',
  image_generation: 'imageGeneration',
  context_compaction: 'contextCompaction',
  entered_review_mode: 'enteredReviewMode',
  exited_review_mode: 'exitedReviewMode',
  user_input_response: 'userInputResponse',
});

const ASYNC_REPLY_TAG_RE = /<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>/i;
const HB_BLOCK_FENCED_RE = /```(?:xml)?\s*<heartbeat>[\s\S]*?<\/heartbeat>\s*```/gi;
const HB_BLOCK_RE = /<heartbeat>[\s\S]*?<\/heartbeat>/gi;

function unwrapCdata(raw) {
  const s = String(raw || '').trim();
  const m = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(s);
  return m ? m[1].trim() : s;
}

function readXmlTag(xml, tag) {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(String(xml || ''));
  return m ? unwrapCdata(m[1]) : '';
}

export function parseCodexHeartbeatAssistant(rawText) {
  const trimmed = String(rawText ?? '').trim();
  if (!trimmed) return null;
  if (unwrapCdata(trimmed) === 'DONT_NOTIFY') {
    return { kind: 'reply', decision: 'DONT_NOTIFY', automationId: '', message: '', visibleText: '' };
  }
  const blocks = Array.from(trimmed.matchAll(HB_BLOCK_RE));
  const lastBlock = blocks.length ? blocks[blocks.length - 1][0] : '';
  if (!lastBlock) return null;
  const decRaw = readXmlTag(lastBlock, 'decision').toUpperCase();
  if (decRaw !== 'NOTIFY' && decRaw !== 'DONT_NOTIFY') return null;
  const automationId = readXmlTag(lastBlock, 'automation_id');
  const message = readXmlTag(lastBlock, 'message');
  const visibleText = trimmed.replace(HB_BLOCK_FENCED_RE, '').replace(HB_BLOCK_RE, '').trim();
  return { kind: 'reply', decision: decRaw, automationId, message, visibleText };
}

export function parseCodexHeartbeatTrigger(rawText) {
  const trimmed = String(rawText ?? '').trim();
  if (!trimmed || !/^<heartbeat>/i.test(trimmed) || !/<\/heartbeat>$/i.test(trimmed)) return null;
  const currentTimeIso = readXmlTag(trimmed, 'current_time_iso');
  const instructions = readXmlTag(trimmed, 'instructions');
  if (!currentTimeIso || !instructions) return null;
  return { kind: 'trigger', automationId: readXmlTag(trimmed, 'automation_id'), currentTimeIso, instructions };
}

export function formatAsyncQuestionReplyDisplay(rawText) {
  const s = String(rawText ?? '');
  const m = ASYNC_REPLY_TAG_RE.exec(s);
  if (!m) return s;
  try {
    const parsed = JSON.parse(m[1]);
    if (Array.isArray(parsed) && parsed.length > 0) {
      const items = parsed
        .filter((x) => x && typeof x === 'object' && String(x.answer ?? '').trim())
        .map((x) => ({ q: String(x.question ?? '').trim(), a: String(x.answer ?? '').trim() }));
      if (items.length === 1) return items[0].a;
      if (items.length > 1) return items.map((x) => (x.q ? `${x.q}：${x.a}` : x.a)).join('\n');
    }
  } catch {}
  return s;
}

export function normalizeThreadItem(item = {}, turn = null, threadId = '') {
  const turnId = String(turn?.id || item.turnId || item.turn_id || '');
  const itemId = String(item.id || item.item_id || '');
  const rawType = String(item.type || 'unknown');
  const type = SNAKE_ITEM_TYPE_MAP[rawType] || rawType;
  const base = {
    key: `${turnId}:${itemId}`,
    threadId: String(threadId || ''),
    turnId,
    itemId,
    type,
    turnStatus: turn?.status ?? null,
    startedAtMs: toMs(item.startedAtMs ?? item.started_at_ms) || toMs(turn?.startedAt),
    completedAtMs: toMs(item.completedAtMs ?? item.completed_at_ms) || toMs(turn?.completedAt),
  };

  if (type === 'userMessage') {
    const content = Array.isArray(item.content) ? item.content : [];
    const texts = [];
    const images = [];
    const mentions = [];
    for (const c of content) {
      if (!c || typeof c !== 'object') continue;
      if (c.type === 'text' && typeof c.text === 'string') texts.push(c.text);
      else if (c.type === 'localImage' && c.path) {
        const cleanPath = stripWinExtendedPrefix(c.path);
        images.push({ type: 'localImage', kind: 'localImage', path: cleanPath, url: '', name: path.win32.basename(cleanPath) || 'image' });
      } else if (c.type === 'image') {
        const url = String(c.url || '').trim();
        const imgPath = c.path ? stripWinExtendedPrefix(c.path) : '';
        const name = String(c.name || '').trim()
          || (imgPath ? path.win32.basename(imgPath) : '')
          || (url && !url.startsWith('data:') ? path.basename(url.split('?')[0]) : '')
          || String(c.fileId || '')
          || 'image';
        if (url || imgPath || c.fileId) {
          images.push({ type: 'image', kind: 'image', path: imgPath, url, name, ...(c.fileId ? { fileId: c.fileId } : {}) });
        }
      } else if (c.type === 'mention' || c.type === 'skill') mentions.push({ type: c.type, name: c.name, path: c.path });
    }
    const rawUserText = formatAsyncQuestionReplyDisplay(texts.join('\n'));
    const hbTrigger = parseCodexHeartbeatTrigger(rawUserText);
    return {
      ...base,
      role: 'user',
      clientId: item.clientId ?? null,
      text: hbTrigger ? hbTrigger.instructions : rawUserText,
      ...(hbTrigger ? { heartbeat: hbTrigger } : {}),
      images,
      mentions,
      content,
    };
  }
  if (type === 'agentMessage') {
    const delivery = item.delivery ?? item.delivery_mode ?? null;
    const rawQuestions = item.questions ?? item.async_questions ?? null;
    const questions = Array.isArray(rawQuestions) ? rawQuestions : null;
    const rawText = typeof item.text === 'string'
      ? item.text
      : (Array.isArray(item.content)
        ? item.content.map((c) => (typeof c === 'string' ? c : String(c?.text || c?.output_text || ''))).filter(Boolean).join('\n')
        : '');
    const hbReply = parseCodexHeartbeatAssistant(rawText);
    const text = hbReply ? (hbReply.visibleText || hbReply.message || '') : rawText;
    return {
      ...base,
      role: 'assistant',
      status: item.status || (turn?.status === 'inProgress' ? 'inProgress' : 'completed'),
      text,
      ...(hbReply ? { heartbeat: { kind: 'reply', decision: hbReply.decision, automationId: hbReply.automationId, message: hbReply.message, hasProse: Boolean(hbReply.visibleText) } } : {}),
      phase: item.phase ?? null,
      delivery,
      questions,
      isAsyncQuestion: delivery === 'async' && Boolean(questions && questions.length > 0),
    };
  }
  if (type === 'plan') return { ...base, role: 'assistant', status: item.status || (turn?.status === 'inProgress' ? 'inProgress' : 'completed'), isPlan: true, text: String(item.text || '') };
  if (type === 'reasoning') {
    const summary = Array.isArray(item.summary) ? item.summary.map(String) : [];
    const content = Array.isArray(item.content) ? item.content.map(String) : [];
    return { ...base, role: 'assistant', status: item.status || (turn?.status === 'inProgress' ? 'inProgress' : 'completed'), summary, content, text: content.join('\n') || summary.join('\n') };
  }
  if (type === 'commandExecution') {
    return {
      ...base,
      role: 'tool',
      command: String(item.command || ''),
      cwd: String(item.cwd || ''),
      status: item.status || 'completed',
      exitCode: item.exitCode ?? null,
      durationMs: item.durationMs ?? null,
      aggregatedOutput: truncateLargePayload(String(item.aggregatedOutput || ''), MAX_CMD_OUTPUT_CHARS),
      commandActions: Array.isArray(item.commandActions) ? item.commandActions : [],
      processId: item.processId ?? null,
    };
  }
  if (type === 'fileChange') {
    const changes = Array.isArray(item.changes)
      ? item.changes.map((c) => ({ path: String(c?.path || ''), kind: c?.kind ?? { type: 'update' }, diff: truncateLargePayload(String(c?.diff || ''), MAX_FILE_DIFF_CHARS) }))
      : [];
    return { ...base, role: 'tool', status: item.status || 'completed', changes };
  }
  if (type === 'mcpToolCall') {
    return { ...base, role: 'tool', server: String(item.server || ''), tool: String(item.tool || ''), status: item.status || 'completed', arguments: item.arguments ?? null, result: capToolValue(item.result ?? null, MAX_TOOL_PAYLOAD_CHARS), error: capToolValue(item.error ?? null, MAX_TOOL_PAYLOAD_CHARS), durationMs: item.durationMs ?? null };
  }
  if (type === 'dynamicToolCall') {
    return {
      ...base,
      role: 'tool',
      tool: String(item.tool || ''),
      namespace: item.namespace ?? null,
      status: item.status || 'completed',
      arguments: item.arguments ?? null,
      contentItems: Array.isArray(item.contentItems) ? capContentItems(item.contentItems, MAX_TOOL_PAYLOAD_CHARS) : [],
      ...(item.result !== undefined ? { result: capToolValue(item.result, MAX_TOOL_PAYLOAD_CHARS) } : {}),
      ...(item.output !== undefined ? { output: capToolValue(item.output, MAX_TOOL_PAYLOAD_CHARS) } : {}),
      ...(item.error !== undefined ? { error: capToolValue(item.error, MAX_TOOL_PAYLOAD_CHARS) } : {}),
      success: item.success ?? null,
      durationMs: item.durationMs ?? null,
    };
  }
  if (type === 'webSearch') return { ...base, role: 'tool', query: String(item.query || ''), action: item.action ?? null, results: item.results ?? null };
  if (type === 'collabAgentToolCall') {
    return { ...base, role: 'tool', tool: item.tool || '', status: item.status || 'completed', model: item.model ?? null, prompt: item.prompt ?? null, reasoningEffort: item.reasoningEffort ?? null, senderThreadId: item.senderThreadId || '', receiverThreadIds: Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : [], agentsStates: item.agentsStates ?? {} };
  }
  if (type === 'subAgentActivity') {
    return { ...base, role: 'tool', kind: item.kind ?? null, agentPath: item.agentPath ?? null, agentThreadId: item.agentThreadId || '', model: item.model ?? null, reasoningEffort: item.reasoningEffort ?? null };
  }
  if (type === 'imageView') {
    const viewPath = stripWinExtendedPrefix(item.path);
    const images = viewPath ? [{ path: viewPath, url: '', name: path.win32.basename(viewPath) || 'image', kind: 'imageView' }] : [];
    return { ...base, role: 'tool', path: viewPath, images };
  }
  if (type === 'imageGeneration') {
    const savedPath = item.savedPath ? stripWinExtendedPrefix(item.savedPath) : '';
    const rawResult = !savedPath && typeof item.result === 'string' ? item.result.trim() : '';
    const hasInlineData = Boolean(!savedPath && rawResult);
    const dataUrl = hasInlineData && rawResult.length < MAX_INLINE_IMAGE_GEN_CHARS
      ? (rawResult.startsWith('data:image/') ? rawResult : `data:image/png;base64,${rawResult}`)
      : null;
    const revisedPrompt = item.revisedPrompt ?? null;
    const images = [];
    if (savedPath) {
      images.push({
        path: savedPath,
        url: '',
        name: path.win32.basename(savedPath) || 'generated-image.png',
        kind: 'imageGeneration',
        ...(revisedPrompt ? { revisedPrompt } : {}),
      });
    } else if (hasInlineData) {
      images.push({
        path: '',
        url: dataUrl || '',
        ...(dataUrl ? { dataUrl } : {}),
        hasInlineData: true,
        name: item.generationId ? `${item.generationId}.png` : 'generated-image.png',
        kind: 'imageGeneration',
        ...(revisedPrompt ? { revisedPrompt } : {}),
      });
    }
    return {
      ...base,
      role: 'tool',
      status: item.status || 'completed',
      generationId: item.generationId ?? null,
      revisedPrompt,
      savedPath: savedPath || null,
      hasInlineData,
      ...(dataUrl ? { dataUrl } : {}),
      images,
      failure: item.failure ?? null,
      inputImages: Array.isArray(item.inputImages) ? item.inputImages : [],
    };
  }
  if (type === 'contextCompaction') return { ...base, role: 'checkpoint', label: '上下文已压缩' };
  if (type === 'enteredReviewMode') return { ...base, role: 'checkpoint', review: String(item.review || ''), label: '进入代码审查' };
  if (type === 'exitedReviewMode') return { ...base, role: 'checkpoint', review: String(item.review || ''), label: '退出代码审查' };
  if (type === 'userInputResponse') {
    const callId = String(item.callId || item.call_id || '').trim();
    const resolvedItemId = itemId || String(item.itemId || '').trim() || (callId ? `qa-${callId}` : '');
    const afterItemId = String(item.afterItemId || item.after_item_id || '').trim();
    const createdAtMs = toMs(item.createdAtMs ?? item.created_at_ms ?? item.startedAtMs ?? item.started_at_ms ?? item.completedAtMs ?? item.completed_at_ms) || base.startedAtMs || 0;
    const questions = (Array.isArray(item.questions) ? item.questions : [])
      .filter((q) => q && typeof q === 'object')
      .map((q) => {
        const isSecret = Boolean(q.isSecret ?? q.is_secret);
        const rawAns = Array.isArray(q.answers)
          ? q.answers
          : (q.answers !== undefined && q.answers !== null
              ? [q.answers]
              : (Array.isArray(q.answer) ? q.answer : (q.answer !== undefined && q.answer !== null ? [q.answer] : [])));
        const cleanAnswers = rawAns.map((a) => String(a ?? '').trim()).filter(Boolean);
        return {
          id: String(q.id || ''),
          header: String(q.header || ''),
          question: String(q.question || q.title || q.prompt || q.text || ''),
          answers: isSecret ? cleanAnswers.map(() => '••••••') : cleanAnswers,
        };
      });
    return {
      ...base,
      ...(resolvedItemId ? { key: `${turnId}:${resolvedItemId}`, itemId: resolvedItemId } : {}),
      type: 'userInputResponse',
      role: 'assistant',
      callId,
      questions,
      text: '',
      createdAtMs,
      ...(afterItemId ? { afterItemId } : {}),
    };
  }
  return { ...base, role: 'system', raw: item };
}

/**
 * Merge normalized `userInputResponse` steps into an ordered step timeline without mutating inputs.
 */
export function mergeAnsweredQuestionsIntoSteps(steps = [], qaSteps = []) {
  if (!Array.isArray(steps)) return [];
  const out = steps.slice();
  if (!Array.isArray(qaSteps) || qaSteps.length === 0) return out;

  const turnIdsInSteps = new Set();
  const seenItemIds = new Set();
  const seenCallIds = new Set();
  for (const s of out) {
    if (!s || typeof s !== 'object') continue;
    const tid = String(s.turnId || '').trim();
    if (tid) turnIdsInSteps.add(tid);
    const iid = String(s.itemId || '').trim();
    if (iid) seenItemIds.add(iid);
    const cid = String(s.callId || '').trim();
    if (cid) seenCallIds.add(cid);
  }

  for (const qa of qaSteps) {
    if (!qa || typeof qa !== 'object') continue;
    const qaTurnId = String(qa.turnId || '').trim();
    if (!qaTurnId || !turnIdsInSteps.has(qaTurnId)) continue;
    const qaCallId = String(qa.callId || '').trim();
    const qaItemId = String(qa.itemId || (qaCallId ? `qa-${qaCallId}` : '')).trim();
    if ((qaItemId && seenItemIds.has(qaItemId)) || (qaCallId && seenCallIds.has(qaCallId))) continue;

    let insertIdx = -1;
    const afterId = String(qa.afterItemId || '').trim();
    if (afterId) {
      const anchorIdx = out.findIndex(
        (s) => String(s?.turnId || '').trim() === qaTurnId && String(s?.itemId || '').trim() === afterId
      );
      if (anchorIdx >= 0) {
        insertIdx = anchorIdx + 1;
        while (
          insertIdx < out.length &&
          String(out[insertIdx]?.turnId || '').trim() === qaTurnId &&
          out[insertIdx]?.type === 'userInputResponse' &&
          String(out[insertIdx]?.afterItemId || '').trim() === afterId
        ) {
          insertIdx += 1;
        }
      }
    }

    if (insertIdx < 0) {
      let turnStart = -1;
      let turnEnd = -1;
      for (let i = 0; i < out.length; i += 1) {
        if (String(out[i]?.turnId || '').trim() === qaTurnId) {
          if (turnStart < 0) turnStart = i;
          turnEnd = i;
        }
      }
      if (turnStart >= 0) {
        const qaTs = toMs(qa.createdAtMs);
        if (qaTs > 0) {
          for (let i = turnStart; i <= turnEnd; i += 1) {
            const s = out[i];
            if (!s || String(s.turnId || '').trim() !== qaTurnId) continue;
            const st = String(s.type || '');
            if (st === 'userMessage' || st === 'USER_INPUT' || st === '14') continue;
            const stepTs = toMs(s.startedAtMs) || toMs(s.createdAtMs) || toMs(s.completedAtMs);
            if (stepTs > qaTs) {
              insertIdx = i;
              break;
            }
          }
          if (insertIdx < 0) {
            const tail = out[turnEnd];
            if (tail && (tail.type === 'plan' || tail.isPlan === true || tail.codexKind === 'plan')) {
              insertIdx = turnEnd;
            }
          }
        }
        if (insertIdx < 0) insertIdx = turnEnd + 1;
      }
    }

    if (insertIdx >= 0) {
      out.splice(insertIdx, 0, qa);
      if (qaItemId) seenItemIds.add(qaItemId);
      if (qaCallId) seenCallIds.add(qaCallId);
    }
  }
  return out;
}

/**
 * Build a normalized `userInputResponse` step right after an inbox question response succeeds.
 */
export function buildAnsweredQaStepFromInbox(entry, built, createdAtMs = 0) {
  if (!entry || (entry.method !== 'item/tool/requestUserInput' && entry.method !== 'item/tool/requestOptionPicker')) {
    return null;
  }
  if (
    entry.method === 'item/tool/requestOptionPicker' &&
    (built?.payload?.action === 'dismiss' || built?.payload?.action === 'skip') &&
    (!Array.isArray(built?.payload?.selectedOptions) || built.payload.selectedOptions.length === 0) &&
    !built?.payload?.freeformAnswer
  ) {
    return null;
  }
  const callId = String(entry.itemId || entry.requestId || '').trim();
  if (!callId) return null;

  const entryQs = Array.isArray(entry.questions) ? entry.questions : [];
  const ansMap = built?.auditMeta?.answers && typeof built.auditMeta.answers === 'object' ? built.auditMeta.answers : null;
  let mappedQs = [];
  if (ansMap && entryQs.length > 0) {
    mappedQs = entryQs.map((q, idx) => {
      const qid = String(q?.id || '');
      const rawAns = ansMap[qid] ?? ansMap[`q_${idx}`] ?? ansMap[String(idx)]
        ?? (entryQs.length === 1 && Object.keys(ansMap).length === 1 ? Object.values(ansMap)[0] : undefined);
      const ansArr = Array.isArray(rawAns?.answers) ? rawAns.answers : (Array.isArray(rawAns) ? rawAns : (rawAns != null ? [rawAns] : []));
      return { ...q, answers: ansArr };
    });
  } else if (ansMap) {
    mappedQs = Object.entries(ansMap).map(([qid, rawAns]) => ({
      id: qid,
      header: qid,
      question: qid,
      answers: Array.isArray(rawAns?.answers) ? rawAns.answers : (Array.isArray(rawAns) ? rawAns : (rawAns != null ? [rawAns] : [])),
    }));
  } else if (entry.method === 'item/tool/requestOptionPicker') {
    const sel = Array.isArray(built?.payload?.selectedOptions)
      ? built.payload.selectedOptions
      : (Array.isArray(built?.auditMeta?.selectedOptions) ? built.auditMeta.selectedOptions : []);
    const ff = built?.payload?.freeformAnswer ? [built.payload.freeformAnswer] : [];
    const combined = [...sel, ...ff].map((s) => String(s ?? '').trim()).filter(Boolean);
    const q0 = entryQs[0] || { id: 'option_picker', header: '选项选择', question: String(entry.question || '') };
    mappedQs = [{ ...q0, answers: combined }];
  }

  const step = normalizeThreadItem(
    {
      id: `qa-${callId}`,
      type: 'userInputResponse',
      callId,
      questions: mappedQs,
      createdAtMs: toMs(createdAtMs),
    },
    { id: String(entry.turnId || ''), status: 'completed' },
    String(entry.threadId || '')
  );
  return step.questions.some((q) => q.answers.length > 0) ? step : null;
}

const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function normalizeTurnItemsToSteps(turns = [], threadId = '') {
  if (!Array.isArray(turns) || turns.length === 0) return [];
  const list = turns.filter((t) => t && typeof t === 'object');
  const first = list[0];
  const last = list[list.length - 1];
  const firstMs = toMs(first?.startedAt);
  const lastMs = toMs(last?.startedAt);
  const firstId = String(first?.id || '');
  const lastId = String(last?.id || '');
  const sameSecUuidDesc = (firstMs === lastMs || firstMs === 0 || lastMs === 0) && UUID_V7_RE.test(firstId) && UUID_V7_RE.test(lastId) && firstId > lastId;
  const orderedTurns = list.length >= 2 && ((firstMs > 0 && lastMs > 0 && firstMs > lastMs) || sameSecUuidDesc)
    ? list.slice().reverse()
    : list;
  const steps = [];
  const seenKeys = new Set();
  for (const turn of orderedTurns) {
    for (const item of Array.isArray(turn.items) ? turn.items : []) {
      if (!item || typeof item !== 'object') continue;
      const step = normalizeThreadItem(item, turn, threadId);
      if (seenKeys.has(step.key)) continue;
      seenKeys.add(step.key);
      steps.push(step);
    }
  }
  return steps;
}

export function normalizeModels(modelListRes = {}, collabModesRes = {}) {
  const models = (Array.isArray(modelListRes?.data) ? modelListRes.data : [])
    .filter((m) => m && typeof m === 'object')
    .map((m) => ({
      id: String(m.id || m.model || ''),
      model: String(m.model || m.id || ''),
      displayName: String(m.displayName || m.model || m.id || ''),
      description: String(m.description || ''),
      hidden: Boolean(m.hidden),
      isDefault: Boolean(m.isDefault),
      defaultReasoningEffort: m.defaultReasoningEffort ?? null,
      supportedReasoningEfforts: Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts : [],
      inputModalities: Array.isArray(m.inputModalities) ? m.inputModalities : ['text', 'image'],
      serviceTiers: Array.isArray(m.serviceTiers) ? m.serviceTiers : [],
      defaultServiceTier: m.defaultServiceTier ?? null,
      upgrade: m.upgrade ?? null,
    }));
  const defaultObj = models.find((m) => !m.hidden && m.isDefault) || models.find((m) => !m.hidden) || models[0] || null;
  const collaborationModes = (Array.isArray(collabModesRes?.data) ? collabModesRes.data : [])
    .filter((c) => c && typeof c === 'object')
    .map((c) => ({
      name: String(c.name || c.mode || ''),
      mode: c.mode ?? null,
      model: c.model ?? null,
      reasoningEffort: c.reasoning_effort ?? c.reasoningEffort ?? null,
    }));
  return { models, defaultModel: defaultObj?.model || defaultObj?.id || null, collaborationModes };
}

export function buildCollaborationModePayload(rawCollab, { model = '', effort = '', threadState = null, modelCatalog = {} } = {}) {
  if (!rawCollab) return null;
  const mode = typeof rawCollab === 'string'
    ? rawCollab.trim().toLowerCase()
    : String(rawCollab.mode || 'default').trim().toLowerCase();
  if (mode !== 'plan' && mode !== 'default') return null;
  const masks = Array.isArray(modelCatalog?.collaborationModes) ? modelCatalog.collaborationModes : [];
  const mask = masks.find((m) => m.mode === mode) || null;
  const resolvedModel =
    (typeof rawCollab === 'object' ? rawCollab.settings?.model : null) ||
    model ||
    threadState?.model ||
    mask?.model ||
    modelCatalog?.defaultModel ||
    '';
  const resolvedEffort =
    (typeof rawCollab === 'object' ? rawCollab.settings?.reasoning_effort : null) ||
    effort ||
    threadState?.reasoningEffort ||
    mask?.reasoningEffort ||
    (mode === 'plan' ? 'medium' : null);
  return {
    mode,
    settings: {
      model: resolvedModel,
      reasoning_effort: resolvedEffort ?? null,
      developer_instructions: (typeof rawCollab === 'object' ? rawCollab.settings?.developer_instructions : null) ?? null,
    },
  };
}

export function parseGitStatusAndLog(porcelainZ, logOut) {
  const tokens = porcelainZ ? porcelainZ.split('\0').filter(Boolean) : [];
  const dirtyFiles = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    const xy = t.slice(0, 2);
    const file = t.slice(3).replace(/\\/g, '/');
    if (xy.startsWith('R') || xy.startsWith('C')) i += 1;
    dirtyFiles.push({ path: file, status: xy.trim() || 'M', sensitive: SENSITIVE_GIT_FILE_RE.test(file) });
  }
  const commits = logOut
    ? logOut.trim().split(/\r?\n/).filter(Boolean).map((line) => {
        const [hash, shortHash, subject, author, date] = line.split('\x1f');
        return { hash, shortHash, subject, author, date };
      })
    : [];
  return { dirtyFiles, commits };
}

export function validateCreateProjectInput({ name, folderPath, createSubdir = '' } = {}) {
  const cleanName = String(name || '').replace(/[\r\n\0]+/g, ' ').trim();
  const rawFolder = String(folderPath || '').trim();
  const rawSub = String(createSubdir || '').trim();
  if (!cleanName || cleanName.length > 80) return { ok: false, error: 'invalid_project_name' };
  if (!rawFolder || rawFolder.includes('\0') || rawFolder.length > 512) return { ok: false, error: 'invalid_folder_path' };
  if (rawSub && (rawSub.length > 80 || rawSub === '.' || rawSub === '..' || /[<>:"/\\|?*\x00-\x1f]/.test(rawSub))) {
    return { ok: false, error: 'invalid_subdir_name' };
  }
  return { ok: true, cleanName, rawFolder, rawSub };
}

export function sanitizeUploadFileName(rawName) {
  const base = path.basename(String(rawName || '').replace(/[\r\n\0]/g, '').replace(/\\/g, '/'));
  let clean = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^\.+/, '').trim() || 'attachment.bin';
  if (clean === '.' || clean === '..') clean = 'attachment.bin';
  if (clean.length > 120) {
    const ext = path.extname(clean).slice(0, 16);
    clean = `${clean.slice(0, Math.max(1, 120 - ext.length))}${ext}`;
  }
  return clean;
}

export const BLOCKED_BROWSE_NAMES = new Set(['.git', 'node_modules', '$recycle.bin', 'system volume information', 'windows', 'program files', 'program files (x86)', 'programdata', 'recovery', '.ssh', '.aws', '.gnupg', '.kube', '__pycache__']);
const MIME_BY_EXT = Object.freeze({
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.md': 'text/markdown; charset=utf-8', '.markdown': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.log': 'text/plain; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.ts': 'text/typescript; charset=utf-8',
  '.tsx': 'text/typescript; charset=utf-8', '.py': 'text/x-python; charset=utf-8', '.java': 'text/x-java-source; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.zip': 'application/zip', '.csv': 'text/csv; charset=utf-8', '.yaml': 'text/yaml; charset=utf-8', '.yml': 'text/yaml; charset=utf-8',
  '.toml': 'application/toml; charset=utf-8', '.xml': 'application/xml; charset=utf-8', '.sh': 'text/plain; charset=utf-8', '.ps1': 'text/plain; charset=utf-8',
});
const SENSITIVE_DL_BASE_RE = /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|\.git-credentials|auth\.json|credentials(?:\..*)?|secrets(?:\..*)?|devices\.json|notify\.json|local\.properties|id_(?:rsa|ed25519|ecdsa|dsa)(?:\..*)?|login data|cookies|web data|local state)$/i;
const SENSITIVE_DL_EXT_RE = /\.(?:pem|key|p12|pfx|keystore|jks|kdbx)$/i;
const OS_SYSTEM_DIR_RE = /^(?:[a-z]:\/(?:windows|program files|program files \(x86\)|programdata|recovery|system volume information|\$recycle\.bin)|\/(?:system|bin|sbin|usr|etc|private\/etc|proc|sys|dev|boot|root|var\/log|var\/root|var\/db|var\/run|var\/spool|private\/var\/(?:log|root|db|run|spool)))(?:\/|$)/i;
const SENSITIVE_DL_PATH_RE = /(?:^|\/)\.(?:ssh|aws|gnupg|kube|git)(?:\/|$)|(?:^|\/)\.(?:codex|gemini)\/(?:[^/]+\/)*config\.json$|(?:^|\/)\.codex\/(?:\.codex-global-state\.json|auth\.json|config\.toml|state_\d+\.sqlite(?:-(?:wal|shm))?|thread_history_\d+\.sqlite(?:-(?:wal|shm))?|(?:archived_)?sessions\/)|(?:^|\/)\.gemini\/antigravity\/anti-claude\/remote\/(?:devices|pairing|config|audit|vapid|identity|push|secrets)[^/]*$/i;
const RASTER_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i;
const UUID_SEG_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isRasterImagePath(absPath) {
  return RASTER_IMAGE_EXT_RE.test(String(absPath || '').trim());
}

export function isSensitiveDownloadPath(absPath) {
  if (isUncOrDevicePath(absPath)) return true;
  const norm = stripWinExtendedPrefix(absPath).replace(/\\/g, '/').trim();
  if (!norm) return true;
  const base = path.posix.basename(norm);
  if (SENSITIVE_DL_BASE_RE.test(base) || SENSITIVE_DL_EXT_RE.test(base)) return true;
  return OS_SYSTEM_DIR_RE.test(norm) || SENSITIVE_DL_PATH_RE.test(norm);
}

export function isPathInsideDir(parentDir, targetPath) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(targetPath));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function isSubpathBlockedInsideRoot(rootDir, filePath) {
  const rel = path.relative(path.resolve(rootDir), path.resolve(filePath));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return true;
  const dirParts = path.dirname(rel).split(/[\\/]+/).filter((s) => s && s !== '.');
  return dirParts.some((seg) => BLOCKED_BROWSE_NAMES.has(seg.toLowerCase()));
}

export function isBlockedSystemDir(absDir) {
  if (isUncOrDevicePath(absDir)) return true;
  const norm = normalizePathKey(absDir);
  if (!norm || OS_SYSTEM_DIR_RE.test(norm)) return true;
  const home = normalizePathKey(os.homedir());
  if (home && norm.startsWith(`${home}/`) && norm.slice(home.length + 1).split('/').filter(Boolean).some((s) => s.startsWith('.') || BLOCKED_BROWSE_NAMES.has(s.toLowerCase()))) return true;
  return BLOCKED_BROWSE_NAMES.has(path.basename(norm).toLowerCase());
}

function resolveCanonicalKey(absPath, realpathFn = null) {
  const clean = stripWinExtendedPrefix(absPath);
  if (!clean) return '';
  let best = path.resolve(clean);
  const nativeFn = typeof realpathFn?.native === 'function' ? realpathFn.native : null;
  if (nativeFn) {
    try { best = nativeFn(best); } catch {}
  } else if (typeof realpathFn === 'function') {
    try { best = realpathFn(best); } catch {}
  }
  return normalizePathKey(best);
}

function keyMatchesOrInside(baseKey, targetKey) {
  return Boolean(baseKey && targetKey && (targetKey === baseKey || targetKey.startsWith(`${baseKey}/`)));
}

export function isBlockedHostDownloadPath(realPath, { codexHome = '', toRealDir = null, realpathFn = null } = {}) {
  if (isUncOrDevicePath(realPath) || isSensitiveDownloadPath(realPath)) return true;
  const rawKey = normalizePathKey(realPath);
  const canonKey = resolveCanonicalKey(realPath, realpathFn);
  const targetKeys = canonKey && canonKey !== rawKey ? [rawKey, canonKey] : [rawKey];
  if (!rawKey || targetKeys.some((k) => OS_SYSTEM_DIR_RE.test(k))) return true;

  if (codexHome) {
    const codexKeys = new Set([
      normalizePathKey(codexHome),
      resolveCanonicalKey(codexHome, realpathFn),
      typeof toRealDir === 'function' ? normalizePathKey(toRealDir(codexHome)) : '',
    ].filter(Boolean));
    for (const ck of codexKeys) {
      if (targetKeys.some((tk) => keyMatchesOrInside(ck, tk))) return true;
    }
  }

  const tmpKeys = new Set([
    normalizePathKey(os.tmpdir()),
    resolveCanonicalKey(os.tmpdir(), realpathFn),
    typeof toRealDir === 'function' ? normalizePathKey(toRealDir(os.tmpdir())) : '',
  ].filter(Boolean));
  const insideTmp = [...tmpKeys].some((tk) => targetKeys.some((k) => keyMatchesOrInside(tk, k)));

  const homeKeys = new Set([
    normalizePathKey(os.homedir()),
    resolveCanonicalKey(os.homedir(), realpathFn),
    typeof toRealDir === 'function' ? normalizePathKey(toRealDir(os.homedir())) : '',
  ].filter(Boolean));

  for (const hk of homeKeys) {
    for (const tk of targetKeys) {
      if (!tk.startsWith(`${hk}/`)) continue;
      const relSegs = tk.slice(hk.length + 1).split('/').filter(Boolean);
      if (relSegs.length === 0) return true;
      const top = relSegs[0].toLowerCase();
      if (top === 'library') return true;
      if (top === 'appdata' && !insideTmp) return true;
      if (
        top === '.gemini' &&
        relSegs[1]?.toLowerCase() === 'antigravity' &&
        relSegs[2]?.toLowerCase() === 'brain' &&
        UUID_SEG_RE.test(relSegs[3] || '') &&
        relSegs.length >= 5 &&
        !relSegs.slice(4).some((seg) => seg.startsWith('.'))
      ) {
        continue;
      }
      if (relSegs[0].startsWith('.') || relSegs.slice(0, -1).some((seg) => seg.startsWith('.'))) return true;
    }
  }
  return false;
}

export function expandAuthorizedProjectRoots(roots = []) {
  const out = [];
  const seen = new Set();
  const parentCounts = new Map();
  const homeKey = normalizePathKey(os.homedir());
  const tmpKey = normalizePathKey(os.tmpdir());
  const add = (dir) => {
    const clean = stripWinExtendedPrefix(dir).trim();
    if (!clean) return;
    const key = normalizePathKey(clean);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(clean);
  };
  for (const r of Array.isArray(roots) ? roots : []) {
    const clean = stripWinExtendedPrefix(r).trim();
    if (!clean) continue;
    add(clean);
    const parent = path.dirname(path.resolve(clean));
    if (!parent || parent === path.resolve(clean)) continue;
    const pKey = normalizePathKey(parent);
    if (!pKey || pKey === homeKey || pKey === tmpKey || /^[a-z]:\/?$/i.test(pKey) || pKey === '/' || isBlockedSystemDir(parent)) continue;
    const entry = parentCounts.get(pKey) || { dir: parent, children: new Set() };
    entry.children.add(normalizePathKey(clean));
    parentCounts.set(pKey, entry);
  }
  for (const { dir, children } of parentCounts.values()) {
    if (children.size >= 2) add(dir);
  }
  return out;
}

export function inferUploadMimeType(fileName, rawMime = '') {
  if (typeof rawMime === 'string' && /^[a-z0-9.+-]+\/[a-z0-9.+-]+/i.test(rawMime.trim())) return rawMime.trim();
  return MIME_BY_EXT[path.extname(String(fileName || '')).toLowerCase()] || 'application/octet-stream';
}

export function findCreatedCodexProject(projects = [], { legacyProjectId = '', appProjectId = '', rootPath = '', name = '' } = {}) {
  const list = Array.isArray(projects) ? projects : [];
  const cleanApp = String(appProjectId || '').trim();
  const cleanLegacy = String(legacyProjectId || '').trim();
  const targetKey = normalizePathKey(rootPath);
  const cleanName = String(name || '').trim().toLowerCase();
  if (cleanApp) {
    const byApp = list.find((p) => p && String(p.id || '').trim() === cleanApp);
    if (byApp) return byApp;
  }
  if (cleanLegacy) {
    const byLegacy = list.find((p) => {
      if (!p) return false;
      const metaLegacy = String(p.metadata?.legacyProjectId || p.metadata?.legacyId || '').trim();
      return String(p.id || '').trim() === cleanLegacy || metaLegacy === cleanLegacy;
    });
    if (byLegacy) return byLegacy;
  }
  if (targetKey) {
    const byRoot = list.find((p) => {
      if (!p) return false;
      const roots = Array.isArray(p.roots) && p.roots.length > 0 ? p.roots : (p.rootPath ? [p.rootPath] : []);
      return roots.some((r) => normalizePathKey(typeof r === 'string' ? r : r?.path) === targetKey);
    });
    if (byRoot) return byRoot;
  }
  if (cleanName) {
    return list.find((p) => p && String(p.name || '').trim().toLowerCase() === cleanName) || null;
  }
  return null;
}

export function buildUploadedFilesSummary(text, uploadedFiles = []) {
  let finalText = String(text || '');
  if (!Array.isArray(uploadedFiles) || uploadedFiles.length === 0) return { finalText, attachments: [] };
  const attachments = [];
  const lines = [];
  for (const f of uploadedFiles) {
    const hostPath = String(f?.hostPath || f?.path || '');
    const fileName = String(f?.fileName || f?.name || (hostPath ? path.basename(hostPath) : 'file'));
    lines.push(`- ${fileName}: ${hostPath}`);
    if (hostPath) attachments.push({ name: fileName, path: hostPath, mimeType: f?.mimeType || 'application/octet-stream' });
  }
  finalText = `${finalText}${finalText ? '\n\n' : ''}[已上传附件]\n${lines.join('\n')}`;
  return { finalText, attachments };
}

const extractReplyVals = (raw) => {
  if (raw === null || raw === undefined) return [];
  const arr = Array.isArray(raw?.answers) ? raw.answers : (Array.isArray(raw) ? raw : [raw]);
  return arr.map((v) => String(v ?? '').trim()).filter(Boolean);
};

export function extractPlanAnswerText({ answers, selectedOptions, freeformAnswer } = {}) {
  if (answers && typeof answers === 'object' && !Array.isArray(answers)) {
    const keys = [...['plan_action', 'q_0', '0'].filter((k) => Object.prototype.hasOwnProperty.call(answers, k)), ...Object.keys(answers)];
    for (const key of keys) {
      const vals = extractReplyVals(answers[key]);
      if (vals.length > 0) return vals.join('\n');
    }
  }
  const sel = Array.isArray(selectedOptions) ? selectedOptions.map((s) => String(s ?? '').trim()).filter(Boolean).join('\n') : '';
  return sel || (typeof freeformAnswer === 'string' ? freeformAnswer.trim() : '');
}

export function formatAsyncQuestionReply(entry, { answers, selectedOptions, freeformAnswer } = {}) {
  const questions = Array.isArray(entry?.questions) ? entry.questions : [];
  const pairs = [];
  const ansObj = answers && typeof answers === 'object' && !Array.isArray(answers) ? answers : null;
  if (ansObj) {
    const usedKeys = new Set();
    questions.forEach((q, idx) => {
      const key = [q.id, `q_${idx}`, String(idx)].find((k) => k && Object.prototype.hasOwnProperty.call(ansObj, k));
      if (!key) return;
      usedKeys.add(key);
      const vals = extractReplyVals(ansObj[key]);
      if (vals.length > 0) pairs.push({ qIdx: idx, qText: q.question || q.header || q.id || `问题 ${idx + 1}`, ans: vals.join(', ') });
    });
    for (const [k, v] of Object.entries(ansObj)) {
      if (usedKeys.has(k)) continue;
      const vals = extractReplyVals(v);
      if (vals.length > 0) pairs.push({ qIdx: pairs.length, qText: k, ans: vals.join(', ') });
    }
  }
  if (pairs.length === 0) {
    const parts = [
      ...(Array.isArray(selectedOptions) ? selectedOptions.map((s) => String(s ?? '').trim()).filter(Boolean) : []),
      ...(typeof freeformAnswer === 'string' && freeformAnswer.trim() ? [freeformAnswer.trim()] : []),
    ];
    if (parts.length === 0) return '';
    pairs.push({ qIdx: 0, qText: questions[0]?.question || questions[0]?.header || '选择', ans: parts.join(', ') });
  }
  const itemId = String(entry?.itemId || '').trim();
  if (itemId) {
    const structured = pairs.map((p) => ({
      questionItemId: JSON.stringify(['request_user_input_async', itemId, p.qIdx]),
      question: p.qText,
      answer: p.ans,
    }));
    return `<send_user_message_question_reply>\n${JSON.stringify(structured)}\n</send_user_message_question_reply>`;
  }
  if (questions.length <= 1 && pairs.length === 1) return pairs[0].ans;
  return pairs.map((p) => `${p.qText}: ${p.ans}`).join('\n');
}

const MAX_REF_TEXT_SCAN_CHARS = 65_536;
const TEXT_PATH_CANDIDATE_RE = /file:\/\/\/(?:[^\s"'<>`()\]]|\([^\s"'<>`()\]]*\))+|[A-Za-z]:[\\/][^\r\n"'<>`*?|]+|(?<![A-Za-z0-9_.:])\/(?:tmp|var|Users|home|opt|srv|mnt|data|Volumes)\/[^\s"'<>`)\]]+/gi;
const DELIM_PATH_RE = /(?:\[[^\]]*\]\(((?:[^()\r\n]|\([^()\r\n]*\))+)\)|`([^`\r\n]+)`|"([^"\r\n]+)"|'([^'\r\n]+)')/g;

function normalizeRefPathCandidate(raw, baseCwd = '') {
  let s = String(raw || '').trim();
  if (!s || s.length > 1024 || s.includes('\0') || isUncOrDevicePath(s)) return '';
  if (/^file:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      let p = decodeURIComponent(u.pathname);
      if (process.platform === 'win32' && isUncOrDevicePath(p)) return '';
      if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
      s = p;
    } catch { return ''; }
  }
  s = stripWinExtendedPrefix(s).replace(/#L\d+(?:-L?\d+)?$/i, '').replace(/:\d+(?::\d+)?$/, '').replace(/[.,;:!?)]+$/, '').trim();
  if (!s || (process.platform === 'win32' && isUncOrDevicePath(s)) || /^(?:https?|data|blob|mailto|codex):/i.test(s)) return '';
  if (!path.isAbsolute(s)) {
    const cleanBase = stripWinExtendedPrefix(baseCwd).trim();
    if (!cleanBase || !path.isAbsolute(cleanBase)) return '';
    s = path.resolve(cleanBase, s);
  }
  return s;
}

function collectTextPathCandidates(text, outSet, baseCwd = '') {
  const raw = String(text || '');
  if (!raw) return;
  const sample = raw.length > MAX_REF_TEXT_SCAN_CHARS ? raw.slice(0, MAX_REF_TEXT_SCAN_CHARS) : raw;
  const pushIfPath = (cand) => {
    const t = String(cand || '').trim();
    if (!t || (!/^file:\/\//i.test(t) && !/^[A-Za-z]:[\\/]/.test(t) && !/^\/(?:tmp|var|Users|home|opt|srv|mnt|data|Volumes)\//.test(t))) return;
    const norm = normalizeRefPathCandidate(t, baseCwd);
    if (norm) outSet.add(norm);
  };
  let m;
  DELIM_PATH_RE.lastIndex = 0;
  while ((m = DELIM_PATH_RE.exec(sample)) !== null) {
    pushIfPath(m[1] || m[2] || m[3] || m[4] || '');
  }
  TEXT_PATH_CANDIDATE_RE.lastIndex = 0;
  while ((m = TEXT_PATH_CANDIDATE_RE.exec(sample)) !== null) {
    const hit = m[0];
    const clean = hit.replace(/[\s]+.*$/, '');
    pushIfPath(hit);
    if (clean !== hit) pushIfPath(clean);
  }
}

export function extractCodexReferencedFilePaths(itemOrStep, baseCwd = '') {
  if (!itemOrStep || typeof itemOrStep !== 'object') return [];
  const rawType = String(itemOrStep.type || itemOrStep.codexKind || '').trim();
  const type = SNAKE_ITEM_TYPE_MAP[rawType] || rawType;
  const found = new Set();
  const addDirect = (p) => {
    const norm = normalizeRefPathCandidate(p, baseCwd);
    if (norm) found.add(norm);
  };

  if (type === 'imageView' || type === 'view_image') {
    addDirect(itemOrStep.path);
  } else if (type === 'imageGeneration') {
    addDirect(itemOrStep.savedPath || itemOrStep.saved_path || itemOrStep.path);
  } else if (type === 'fileChange') {
    for (const c of Array.isArray(itemOrStep.changes) ? itemOrStep.changes : []) addDirect(c?.path);
  } else if (type === 'userMessage' || type === 'agentMessage' || type === 'plan' || !type) {
    if (typeof itemOrStep.text === 'string') collectTextPathCandidates(itemOrStep.text, found, baseCwd);
    if (typeof itemOrStep.message === 'string') collectTextPathCandidates(itemOrStep.message, found, baseCwd);
    if (Array.isArray(itemOrStep.local_images)) for (const p of itemOrStep.local_images) addDirect(p);
    if (Array.isArray(itemOrStep.content)) {
      for (const c of itemOrStep.content) {
        if (!c || typeof c !== 'object') continue;
        if ((c.type === 'localImage' || c.type === 'local_image') && c.path) addDirect(c.path);
        else if (typeof c.text === 'string') collectTextPathCandidates(c.text, found, baseCwd);
      }
    }
  }
  if (Array.isArray(itemOrStep.images)) {
    for (const img of itemOrStep.images) if (img?.path || img?.savedPath) addDirect(img.path || img.savedPath);
  }

  const out = [];
  const seenKeys = new Set();
  for (const p of found) {
    const key = normalizePathKey(p);
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);
    out.push({ path: p, key, kind: isRasterImagePath(p) ? 'media' : 'file' });
  }
  return out;
}

export function matchReferencedFilePath(refEntries, realPath, realpathFn = null) {
  const realKey = normalizePathKey(realPath);
  if (!realKey) return '';
  const baseLower = path.basename(realPath).toLowerCase();
  const scope = isRasterImagePath(realPath) ? 'media' : 'project';
  if (refEntries instanceof Map) {
    if (refEntries.has(realKey)) return scope;
    if (typeof realpathFn === 'function') {
      for (const rawPath of refEntries.values()) {
        if (typeof rawPath !== 'string' || path.basename(rawPath).toLowerCase() !== baseLower) continue;
        try { if (normalizePathKey(realpathFn(rawPath)) === realKey) return scope; } catch {}
      }
    }
    return '';
  }
  for (const entry of Array.isArray(refEntries) ? refEntries : []) {
    const rawPath = typeof entry === 'string' ? entry : entry?.path;
    const key = typeof entry === 'string' ? normalizePathKey(entry) : (entry?.key || normalizePathKey(rawPath));
    if (!key) continue;
    if (key === realKey) return scope;
    if (typeof realpathFn === 'function' && rawPath && path.basename(rawPath).toLowerCase() === baseLower) {
      try { if (normalizePathKey(realpathFn(rawPath)) === realKey) return scope; } catch {}
    }
  }
  return '';
}

export function decodeDownloadFilePath(filePath = '') {
  const raw = typeof filePath === 'string' ? filePath.trim() : '';
  if (!raw || raw.length > 1024 || raw.includes('\0') || isUncOrDevicePath(raw)) return '';
  let decoded = raw;
  if (/^file:\/\//i.test(decoded)) {
    try {
      const u = new URL(decoded);
      let p = decodeURIComponent(u.pathname);
      if (process.platform === 'win32' && isUncOrDevicePath(p)) return '';
      if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
      decoded = p;
    } catch { return ''; }
  } else {
    decoded = decoded.replace(/#L\d+(?:-L?\d+)?$/i, '').trim();
  }
  if (process.platform === 'win32' && isUncOrDevicePath(decoded)) return '';
  return stripWinExtendedPrefix(decoded);
}

export function resolveCodexDownloadScope({
  realPath,
  threadId = '',
  threadCwd = '',
  projectRoots = [],
  globalStateRaw = null,
  codexHome = '',
  uploadSubdir = '.agy-codex-uploads',
  memoryRefMap = null,
  diskRefResolver = null,
  toRealDir = null,
  realpathFn = null,
} = {}) {
  const resolveDir = typeof toRealDir === 'function' ? toRealDir : () => '';
  const homeKey = normalizePathKey(resolveDir(os.homedir()) || os.homedir());
  const tmpRawKey = normalizePathKey(os.tmpdir());
  const tmpReal = resolveDir(os.tmpdir());
  const tmpRealKey = normalizePathKey(tmpReal || os.tmpdir());
  const isTooBroadRoot = (dir) => {
    const k = normalizePathKey(dir);
    return !k || k === homeKey || k === tmpRawKey || k === tmpRealKey || /^[a-z]:\/?$/i.test(k) || k === '/';
  };

  const allRoots = [];
  const pushRoot = (r) => {
    if (typeof r !== 'string' || !r.trim()) return;
    const real = resolveDir(r);
    if (!real || isTooBroadRoot(real)) return;
    allRoots.push(real);
  };
  for (const r of Array.isArray(projectRoots) ? projectRoots : []) pushRoot(r);
  pushRoot(threadCwd);
  if (globalStateRaw && typeof globalStateRaw === 'object') {
    const lp = globalStateRaw['local-projects'];
    if (lp && typeof lp === 'object') {
      for (const proj of Object.values(lp)) {
        if (Array.isArray(proj?.rootPaths)) for (const r of proj.rootPaths) pushRoot(r);
      }
    }
  }

  for (const rootReal of allRoots) {
    const uploadReal = resolveDir(path.join(rootReal, uploadSubdir));
    if (uploadReal && isPathInsideDir(uploadReal, realPath)) return 'media';
  }
  if (codexHome) {
    const genImgReal = resolveDir(path.join(codexHome, 'generated_images'));
    if (genImgReal && isPathInsideDir(genImgReal, realPath)) return 'media';
    const attReal = resolveDir(path.join(codexHome, 'attachments'));
    if (attReal && isPathInsideDir(attReal, realPath)) return isRasterImagePath(realPath) ? 'media' : 'project';
  }
  const base = path.basename(realPath);
  if (tmpReal && isPathInsideDir(tmpReal, realPath) && /^codex-clipboard-/i.test(base) && isRasterImagePath(base)) {
    return 'media';
  }
  if (codexHome) {
    const wtReal = resolveDir(path.join(codexHome, 'worktrees'));
    if (wtReal && isPathInsideDir(wtReal, realPath) && !isSubpathBlockedInsideRoot(wtReal, realPath)) return 'project';
  }
  for (const root of expandAuthorizedProjectRoots(allRoots)) {
    const rootReal = resolveDir(root);
    if (rootReal && !isTooBroadRoot(rootReal) && isPathInsideDir(rootReal, realPath) && !isSubpathBlockedInsideRoot(rootReal, realPath)) return 'project';
  }
  const hostBlocked = isBlockedHostDownloadPath(realPath, { codexHome, toRealDir, realpathFn });
  if (threadId && !hostBlocked) {
    const memHit = matchReferencedFilePath(memoryRefMap, realPath, realpathFn);
    if (memHit) return memHit;
    if (typeof diskRefResolver === 'function') {
      const diskHit = diskRefResolver(threadId, realPath, threadCwd);
      if (diskHit) return diskHit;
    }
  }
  if (!hostBlocked) {
    return 'host';
  }
  return '';
}
