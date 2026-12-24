import fs from 'node:fs';
import path from 'node:path';
import {
  cleanAnswers, extractCodexReferencedFilePaths, matchReferencedFilePath, normalizeThreadItem, toMs,
} from './codex-normalizer.mjs';

const ROLLOUT_TAIL_WINDOWS = [512 * 1024, 2 * 1024 * 1024, 4 * 1024 * 1024];
const MAX_CURSOR_CACHE = 64;
const EMPTY_BUF = Buffer.alloc(0);
const qaCursorCache = new Map();
const refCursorCache = new Map();

function readRangeBytes(filePath, startOffset, byteLen) {
  if (byteLen <= 0) return EMPTY_BUF;
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(byteLen);
    let total = 0;
    while (total < byteLen) {
      const n = fs.readSync(fd, buf, total, byteLen - total, startOffset + total);
      if (n <= 0) break;
      total += n;
    }
    return total === byteLen ? buf : buf.subarray(0, total);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function parseRemainderRecord(remainderBytes) {
  if (!remainderBytes || remainderBytes.length === 0) return null;
  const line = remainderBytes.toString('utf8').trim();
  if (!line) return null;
  try {
    const obj = JSON.parse(line);
    return obj && typeof obj === 'object' ? obj : null;
  } catch {
    return null;
  }
}

function advanceIncrementalCursor(cache, filePath, { maxBytes = Infinity, statHint = null, createState, isCompatible = null, applyRecord }) {
  if (!filePath || typeof filePath !== 'string') return null;
  let st = statHint && typeof statHint === 'object' && typeof statHint.ino === 'number' && typeof statHint.size === 'number'
    ? statHint
    : null;
  if (!st) {
    try { st = fs.lstatSync(filePath, { throwIfNoEntry: false }); } catch { return null; }
  }
  if (!st || (typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) || (typeof st.isFile === 'function' && !st.isFile())) {
    return null;
  }
  if (st.size > maxBytes) return null;
  let entry = cache.get(filePath);
  if (entry && entry.ino === st.ino && st.size >= entry.offset && (!isCompatible || isCompatible(entry))) {
    cache.delete(filePath);
    cache.set(filePath, entry);
  } else {
    entry = {
      ino: st.ino, offset: 0, remainderBytes: EMPTY_BUF, state: createState(), dirty: true, cachedThreadId: '', cachedItems: null,
    };
    cache.delete(filePath);
    if (cache.size >= MAX_CURSOR_CACHE) cache.delete(cache.keys().next().value);
    cache.set(filePath, entry);
  }
  if (st.size > entry.offset) {
    const deltaBuf = readRangeBytes(filePath, entry.offset, st.size - entry.offset);
    if (deltaBuf === null) return null;
    if (deltaBuf.length > 0) {
      entry.offset += deltaBuf.length;
      const combined = entry.remainderBytes.length > 0 ? Buffer.concat([entry.remainderBytes, deltaBuf]) : deltaBuf;
      let pos = 0;
      while (pos < combined.length) {
        const nl = combined.indexOf(0x0a, pos);
        if (nl === -1) break;
        const lineEnd = nl > pos && combined[nl - 1] === 0x0d ? nl - 1 : nl;
        if (lineEnd > pos) {
          const line = combined.subarray(pos, lineEnd).toString('utf8');
          if (line.trim()) {
            try {
              const obj = JSON.parse(line);
              if (obj && typeof obj === 'object' && applyRecord(entry.state, obj)) entry.dirty = true;
            } catch {}
          }
        }
        pos = nl + 1;
      }
      entry.remainderBytes = pos < combined.length ? Buffer.from(combined.subarray(pos)) : EMPTY_BUF;
    }
  }
  return entry;
}

function clearRolloutCursorCache() {
  qaCursorCache.clear();
  refCursorCache.clear();
}
function readJsonFileSafe(filePath) {
  try {
    const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}

function extractRolloutContentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (typeof part === 'string' ? part : String(part?.text || part?.input_text || part?.output_text || '')))
    .filter(Boolean)
    .join('\n');
}

function* records(text) {
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line);
      if (record && typeof record === 'object') yield record;
    } catch {} // Partial final records are expected while the desktop is writing.
  }
}

function parseRolloutTailWindow(rolloutPath, fileSize, tailBytes) {
  let text = readFileTailUtf8(rolloutPath, fileSize, tailBytes);
  if (fileSize > tailBytes) text = text.slice(text.indexOf('\n') + 1);
  const turnsMap = new Map(), fallbackMessages = [];
  const ensureTurn = (turnId, tsMs) => {
    const tid = String(turnId || 'rollout-turn-1');
    let t = turnsMap.get(tid);
    if (!t) {
      t = { id: tid, status: 'completed', startedAt: tsMs || null, completedAt: tsMs || null, items: [] };
      turnsMap.set(tid, t);
    }
    return t;
  };
  for (const rec of records(text)) {
    const tsMs = rec.timestamp ? Date.parse(rec.timestamp) : 0;
    if (rec.type === 'event_msg' && rec.payload && typeof rec.payload === 'object') {
      const p = rec.payload;
      if (p.type === 'task_started' && p.turn_id) {
        const t = ensureTurn(p.turn_id, p.started_at ?? tsMs);
        t.status = 'inProgress';
      } else if (p.type === 'task_complete' && p.turn_id) {
        const t = ensureTurn(p.turn_id, tsMs);
        t.status = 'completed';
        if (tsMs) t.completedAt = tsMs;
      } else if (p.type === 'item_completed' && p.item && typeof p.item === 'object') {
        const t = ensureTurn(p.turn_id ?? p.turnId, p.started_at_ms ?? p.startedAtMs ?? tsMs);
        const delivery = p.item.delivery ?? p.item.delivery_mode ?? p.delivery ?? p.delivery_mode ?? null;
        const rawQs = p.item.questions ?? p.item.async_questions ?? p.questions ?? p.async_questions ?? null;
        const questions = Array.isArray(rawQs) ? rawQs : null;
        const item = {
          ...p.item, ...(delivery != null && p.item.delivery == null ? { delivery } : {}),
          ...(questions != null && p.item.questions == null ? { questions } : {}),
          ...(p.started_at_ms != null && p.item.startedAtMs == null ? { startedAtMs: p.started_at_ms } : {}),
          ...(p.completed_at_ms != null && p.item.completedAtMs == null ? { completedAtMs: p.completed_at_ms } : {}),
        };
        if (!t.items.some((x) => x.id && x.id === item.id)) t.items.push(item);
      }
      continue;
    }
    if (rec.type === 'response_item' && rec.payload?.type === 'message') {
      const p = rec.payload;
      if (p.role === 'user' || p.role === 'assistant') {
        const msgText = extractRolloutContentText(p.content), delivery = p.delivery ?? p.delivery_mode ?? null;
        const rawQs = p.questions ?? p.async_questions ?? null, questions = Array.isArray(rawQs) ? rawQs : null;
        if (msgText || (p.role === 'assistant' && questions && questions.length > 0)) {
          fallbackMessages.push({
            id: p.id || `rollout-${fallbackMessages.length + 1}`, type: p.role === 'user' ? 'userMessage' : 'agentMessage',
            ...(p.role === 'user' ? { content: [{ type: 'text', text: msgText }] } : {
                  text: msgText, phase: p.phase ?? null, ...(delivery != null ? { delivery } : {}),
                  ...(questions ? { questions } : {}),
                }),
            ...(tsMs ? { startedAtMs: tsMs, completedAtMs: tsMs } : {}),
          });
        }
      }
    }
  }
  const turns = Array.from(turnsMap.values()).filter((t) => t.items.length > 0);
  if (turns.length > 0) return turns;
  if (fallbackMessages.length > 0) return [{ id: 'rollout-fallback-1', status: 'completed', items: fallbackMessages }];
  return [];
}

function readRolloutTurnsTail(rolloutPath) {
  if (!rolloutPath || typeof rolloutPath !== 'string') return [];
  let st;
  try { st = fs.lstatSync(rolloutPath, { throwIfNoEntry: false }); } catch { return []; }
  if (!st || st.isSymbolicLink() || !st.isFile() || st.size === 0) return [];
  for (const tailBytes of ROLLOUT_TAIL_WINDOWS) {
    const turns = parseRolloutTailWindow(rolloutPath, st.size, tailBytes);
    if (turns.length > 0) return turns;
    if (st.size <= tailBytes) break;
  }
  return [];
}

function stripVerifiedQuestionOptions(rawQ) { return String(rawQ || '').replace(/(?:\r?\n[^\r\n]+:(?:\s+[^\r\n]*)?)+$/, '').trim(); }

function findRolloutUnderSessions(sessionsDir, threadId) {
  if (!sessionsDir || !threadId) return '';
  const st = fs.lstatSync(sessionsDir, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return '';
  const stack = [{ dir: sessionsDir, depth: 0 }];
  let budget = 2000;
  while (stack.length > 0 && budget > 0) {
    const { dir, depth } = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (--budget <= 0) break;
      const name = String(ent.name || '');
      if (!name || ent.isSymbolicLink?.()) continue;
      const full = path.join(dir, name);
      if (ent.isFile() && name.endsWith('.jsonl') && name.includes(threadId)) {
        const fst = fs.lstatSync(full, { throwIfNoEntry: false });
        if (fst && !fst.isSymbolicLink() && fst.isFile()) return full;
      } else if (ent.isDirectory() && depth < 4) {
        stack.push({ dir: full, depth: depth + 1 });
      }
    }
  }
  return '';
}

function createAnsweredState() {
  return { currentTurnId: '', lastItemIdByTurn: new Map(), callsById: new Map(), callOrder: [] };
}

function cloneAnsweredState(state) {
  const callsById = new Map();
  for (const [k, rec] of state.callsById) {
    callsById.set(k, {
      ...rec,
      questions: rec.questions.map((q) => ({ ...q, answers: Array.isArray(q.answers) ? q.answers.slice() : [] })),
    });
  }
  return {
    currentTurnId: state.currentTurnId,
    lastItemIdByTurn: new Map(state.lastItemIdByTurn),
    callsById,
    callOrder: state.callOrder.slice(),
  };
}

function applyAnsweredRecord(state, obj) {
  const p = obj.payload;
  if (!p || typeof p !== 'object') return false;
  if (obj.type === 'turn_context' && p.turn_id) {
    state.currentTurnId = String(p.turn_id);
    return false;
  }
  if (obj.type === 'event_msg') {
    if (p.turn_id) state.currentTurnId = String(p.turn_id);
    if (p.type === 'item_completed' && p.item?.id) {
      const tid = String(p.turn_id || state.currentTurnId || '');
      if (tid) state.lastItemIdByTurn.set(tid, String(p.item.id));
    }
    return false;
  }
  if (obj.type === 'response_item') {
    if ((p.type === 'message' || p.type === 'reasoning') && p.id && p.role !== 'developer') {
      if (state.currentTurnId) state.lastItemIdByTurn.set(state.currentTurnId, String(p.id));
      return false;
    }
    if (p.type === 'function_call' && p.name === 'request_user_input' && p.call_id) {
      const callId = String(p.call_id);
      let args = p.arguments;
      if (typeof args === 'string') {
        try { args = JSON.parse(args); } catch { args = null; }
      }
      const rawQs = Array.isArray(args?.questions) ? args.questions : [];
      const questions = rawQs
        .filter((q) => q && typeof q === 'object')
        .map((q, idx) => ({
          id: String(q.id || `q_${idx}`), header: String(q.header || ''),
          question: String(q.question || q.title || q.prompt || q.text || ''), isSecret: Boolean(q.isSecret ?? q.is_secret),
          answers: [],
        }));
      const turnId = String(p.internal_chat_message_metadata_passthrough?.turn_id || state.currentTurnId || '');
      const rec = {
        callId, turnId, questions, afterItemId: turnId ? (state.lastItemIdByTurn.get(turnId) || '') : '',
        createdAtMs: toMs(p.internal_chat_message_metadata_passthrough?.create_time) || toMs(obj.timestamp) || 0,
        answered: false,
      };
      if (!state.callsById.has(callId)) state.callOrder.push(callId);
      state.callsById.set(callId, rec);
      return true;
    }
    if (p.type === 'function_call_output' && p.call_id) {
      const callId = String(p.call_id), rec = state.callsById.get(callId);
      if (!rec) return false;
      let parsedOut = p.output;
      if (typeof parsedOut === 'string') {
        try { parsedOut = JSON.parse(parsedOut); } catch { parsedOut = null; }
      }
      const answersMap = parsedOut && typeof parsedOut === 'object' && parsedOut.answers && typeof parsedOut.answers === 'object'
        ? parsedOut.answers
        : null;
      if (!answersMap) return false;
      if (!rec.turnId && p.internal_chat_message_metadata_passthrough?.turn_id) {
        rec.turnId = String(p.internal_chat_message_metadata_passthrough.turn_id);
      }
      for (const q of rec.questions) {
        const rawEntry = answersMap[q.id];
        if (rawEntry === undefined) continue;
        const answers = cleanAnswers(rawEntry, q.isSecret);
        if (answers.length) q.answers = answers;
      }
      rec.answered = true;
      const outTs = toMs(p.internal_chat_message_metadata_passthrough?.create_time) || toMs(obj.timestamp);
      if (outTs > 0) rec.createdAtMs = outTs;
      return true;
    }
    return false;
  }
  if (obj.type === 'retained_context' && p.type === 'verified_answer' && p.call_id) {
    const callId = String(p.call_id), pTurnId = String(p.turn_id || state.currentTurnId || '');
    const vQs = Array.isArray(p.questions) ? p.questions.filter((q) => q && typeof q === 'object') : [];
    let rec = state.callsById.get(callId);
    if (rec) {
      if (!rec.turnId && pTurnId) rec.turnId = pTurnId;
      vQs.forEach((vq, idx) => {
        const vqText = stripVerifiedQuestionOptions(vq.question);
        const clean = cleanAnswers(Array.isArray(vq.answers) ? vq.answers : [vq.answer], vq.isSecret ?? vq.is_secret);
        if (clean.length === 0) return;
        const target = rec.questions.find((q) => q.question && vqText && q.question.trim() === vqText)
          || (vQs.length === rec.questions.length ? rec.questions[idx] : null);
        if (target && (!Array.isArray(target.answers) || target.answers.length === 0)) {
          target.answers = cleanAnswers(clean, target.isSecret);
        }
      });
      if (vQs.length > 0) rec.answered = true;
      if (!rec.createdAtMs) {
        const vTs = toMs(obj.timestamp);
        if (vTs > 0) rec.createdAtMs = vTs;
      }
      return true;
    }
    if (vQs.length > 0) {
      const synthQuestions = vQs.map((vq, idx) => {
        const vqText = stripVerifiedQuestionOptions(vq.question);
        const clean = cleanAnswers(Array.isArray(vq.answers) ? vq.answers : [vq.answer], vq.isSecret ?? vq.is_secret);
        return {
          id: `q_${idx}`, header: '', question: vqText, isSecret: false, answers: clean,
        };
      });
      rec = {
        callId, turnId: pTurnId, questions: synthQuestions, afterItemId: pTurnId ? (state.lastItemIdByTurn.get(pTurnId) || '') : '',
        createdAtMs: toMs(obj.timestamp) || 0, answered: true,
      };
      state.callOrder.push(callId);
      state.callsById.set(callId, rec);
      return true;
    }
  }
  return false;
}

function materializeAnsweredQuestions(state, threadId) {
  const out = [];
  for (const callId of state.callOrder) {
    const rec = state.callsById.get(callId);
    if (!rec || !rec.answered) continue;
    const hasContent = rec.questions.some((q) => Boolean(String(q.question || '').trim()) || (Array.isArray(q.answers) && q.answers.length > 0));
    if (!hasContent) continue;
    out.push(
      normalizeThreadItem(
        {
          id: `qa-${rec.callId}`, type: 'userInputResponse', callId: rec.callId, questions: rec.questions,
          createdAtMs: rec.createdAtMs, ...(rec.afterItemId ? { afterItemId: rec.afterItemId } : {}),
        },
        { id: rec.turnId, status: 'completed' },
        threadId
      )
    );
  }
  return out;
}

function parseRolloutAnsweredQuestions(rolloutPath, threadId, statHint = null) {
  const entry = advanceIncrementalCursor(qaCursorCache, rolloutPath, {
    statHint, createState: createAnsweredState, applyRecord: applyAnsweredRecord,
  });
  if (!entry) return [];
  const remObj = parseRemainderRecord(entry.remainderBytes);
  if (remObj) {
    const cloned = cloneAnsweredState(entry.state);
    applyAnsweredRecord(cloned, remObj);
    return materializeAnsweredQuestions(cloned, threadId);
  }
  if (entry.dirty || entry.cachedItems === null || entry.cachedThreadId !== threadId) {
    entry.cachedItems = materializeAnsweredQuestions(entry.state, threadId);
    entry.cachedThreadId = threadId;
    entry.dirty = false;
  }
  return entry.cachedItems.slice();
}

function extractRefCandidatesFromRecord(obj) {
  const p = obj?.payload;
  if (!p || typeof p !== 'object') return [];
  const candidates = [];
  if (obj.type === 'response_item' && p.type === 'function_call' && p.name === 'view_image' && typeof p.arguments === 'string') {
    try {
      const args = JSON.parse(p.arguments);
      if (args?.path) candidates.push({ type: 'imageView', path: args.path });
    } catch {}
  } else if (obj.type === 'event_msg' && (p.type === 'user_message' || p.type === 'agent_message' || p.type === 'view_image' || p.type === 'image_view')) {
    candidates.push(p);
  } else if (obj.type === 'response_item' && p.type === 'message') {
    candidates.push({ type: p.role === 'user' ? 'userMessage' : 'agentMessage', content: p.content });
  }
  return candidates;
}

function createRefState(baseCwd = '') {
  return { baseCwd, refMap: new Map() };
}

function applyRefRecord(state, obj) {
  const candidates = extractRefCandidatesFromRecord(obj);
  if (candidates.length === 0) return false;
  let changed = false;
  for (const cand of candidates) {
    for (const ref of extractCodexReferencedFilePaths(cand, state.baseCwd)) {
      if (!state.refMap.has(ref.key)) {
        state.refMap.set(ref.key, ref.path);
        changed = true;
      }
    }
  }
  return changed;
}

function findRolloutReferencedFile(rolloutPath, { baseCwd = '', realPath, realpathFn = fs.realpathSync, maxBytes = Infinity, statHint = null } = {}) {
  if (!realPath) return '';
  const normBaseCwd = typeof baseCwd === 'string' ? baseCwd.trim() : '';
  const entry = advanceIncrementalCursor(refCursorCache, rolloutPath, {
    maxBytes,
    statHint,
    createState: () => createRefState(normBaseCwd),
    isCompatible: (e) => e.state.baseCwd === normBaseCwd,
    applyRecord: applyRefRecord,
  });
  if (!entry) return '';
  const hit = matchReferencedFilePath(entry.state.refMap, realPath, realpathFn);
  if (hit) return hit;
  const remObj = parseRemainderRecord(entry.remainderBytes);
  if (remObj) {
    for (const cand of extractRefCandidatesFromRecord(remObj)) {
      const remHit = matchReferencedFilePath(extractCodexReferencedFilePaths(cand, normBaseCwd), realPath, realpathFn);
      if (remHit) return remHit;
    }
  }
  return '';
}

function normalizeUsageBucket(u) {
  if (!u || typeof u !== 'object') return null;
  const inputTokens = Math.max(0, Number(u.inputTokens ?? u.input_tokens ?? 0) || 0);
  const cachedInputTokens = Math.max(0, Number(u.cachedInputTokens ?? u.cached_input_tokens ?? 0) || 0);
  const outputTokens = Math.max(0, Number(u.outputTokens ?? u.output_tokens ?? 0) || 0);
  const reasoningOutputTokens = Math.max(0, Number(u.reasoningOutputTokens ?? u.reasoning_output_tokens ?? 0) || 0);
  const rawTotal = Number(u.totalTokens ?? u.total_tokens);
  const totalTokens = Number.isFinite(rawTotal) && rawTotal >= 0 ? rawTotal : (inputTokens + outputTokens);
  return { totalTokens, inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens };
}

function readFileTailUtf8(filePath, fileSize, maxBytes) {
  const byteLen = Math.min(fileSize, maxBytes);
  if (byteLen <= 0) return '';
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(byteLen), bytesRead = fs.readSync(fd, buf, 0, byteLen, Math.max(0, fileSize - byteLen));
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function parseRolloutTokenUsageTail(rolloutPath, fileSize) {
  const windows = fileSize > 256 * 1024 ? [256 * 1024, 2 * 1024 * 1024] : [fileSize];
  for (const winBytes of windows) {
    const chunk = readFileTailUtf8(rolloutPath, fileSize, winBytes);
    if (!chunk) return null;
    const lines = chunk.split(/\r?\n/);
    const startIdx = fileSize > winBytes ? 1 : 0; // skip potentially truncated first line
    let lastUsage = null, totalUsage = null, ctxWindow = 0;
    for (let i = lines.length - 1; i >= startIdx; i -= 1) {
      const line = lines[i];
      if (!line) continue;
      const hasTok = line.includes('"token_count"') || line.includes('"token_usage_record"');
      const hasWin = !ctxWindow && line.includes('"model_context_window"');
      if (!hasTok && !hasWin) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      const p = obj?.payload;
      if (!p || typeof p !== 'object') continue;
      if (!ctxWindow) {
        const w = Number(p.model_context_window ?? p.modelContextWindow ?? p.info?.model_context_window ?? p.info?.modelContextWindow ?? 0);
        if (Number.isFinite(w) && w > 0) ctxWindow = w;
      }
      if (!lastUsage && obj.type === 'event_msg' && p.type === 'token_count' && p.info && typeof p.info === 'object') {
        const l = normalizeUsageBucket(p.info.last_token_usage ?? p.info.last);
        const t = normalizeUsageBucket(p.info.total_token_usage ?? p.info.total);
        if (l) lastUsage = l;
        if (t && !totalUsage) totalUsage = t;
      } else if (!lastUsage && obj.type === 'token_usage_record' && p.usage && typeof p.usage === 'object') {
        const l = normalizeUsageBucket(p.usage);
        if (l) lastUsage = l;
      }
      if (lastUsage && ctxWindow > 0) break;
    }
    if (ctxWindow > 0 && (lastUsage || totalUsage)) {
      return {
        modelContextWindow: ctxWindow, last: lastUsage || totalUsage, total: totalUsage || lastUsage,
      };
    }
  }
  return null;
}

export {
  readJsonFileSafe, readRolloutTurnsTail, findRolloutUnderSessions, parseRolloutAnsweredQuestions,
  parseRolloutTokenUsageTail, findRolloutReferencedFile, clearRolloutCursorCache,
};
