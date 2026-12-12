export const DEFAULT_CODEX_SNAPSHOT_MAX_BYTES = 260_000;
const SNAPSHOT_TOOL_OUTPUT_PASS1_CHARS = 4000;
const SNAPSHOT_TOOL_OUTPUT_HEAD_CHARS = 2400;
const SNAPSHOT_TOOL_OUTPUT_TAIL_CHARS = 1200;
const SNAPSHOT_TOOL_ARGS_PASS1_CHARS = 2000;
const SNAPSHOT_DIFF_PASS1_CHARS = 4000;
const SNAPSHOT_TOOL_OUTPUT_PASS2_CHARS = 500;
const SNAPSHOT_THINKING_PASS2_CHARS = 1000;
const PROTECTED_ARG_KEYS = new Set([
  'path', 'filePath', 'Path', 'TargetFile', 'AbsolutePath', 'cwd', 'command', 'CommandLine', 'commandLine',
  'query', 'kind', 'server', 'tool', 'name', 'savedPath', 'exitCode', 'StartLine', 'EndLine', 'startLine', 'endLine',
]);

function snapshotJsonBytes(val) {
  try {
    return Buffer.byteLength(JSON.stringify(val), 'utf8');
  } catch {
    return 0;
  }
}

function truncateSnapshotText(raw, maxChars, headChars = null, tailChars = null) {
  const s = typeof raw === 'string' ? raw : String(raw ?? '');
  if (!Number.isFinite(maxChars) || maxChars <= 0 || s.length <= maxChars) return s;
  let h = Number.isFinite(headChars) && headChars > 0
    ? Math.floor(headChars)
    : Math.max(1, Math.floor(Math.max(1, maxChars - 36) * 0.65));
  let t = Number.isFinite(tailChars) && tailChars >= 0
    ? Math.floor(tailChars)
    : Math.max(0, Math.max(0, maxChars - 36) - h);
  if (h + t >= s.length) {
    h = Math.max(1, Math.floor(Math.max(1, maxChars - 36) * 0.65));
    t = Math.max(0, Math.max(0, maxChars - 36) - h);
  }
  const omitted = Math.max(1, s.length - h - t);
  const notice = `\n… (输出已省略 ${omitted} 字符)`;
  return t > 0 ? `${s.slice(0, h)}${notice}\n${s.slice(s.length - t)}` : `${s.slice(0, h)}${notice}`;
}

function capSnapshotValue(val, maxChars, headChars = null, tailChars = null) {
  if (val === null || val === undefined) return val;
  if (typeof val === 'string') return truncateSnapshotText(val, maxChars, headChars, tailChars);
  try {
    const json = JSON.stringify(val);
    if (typeof json === 'string' && json.length > maxChars) {
      return truncateSnapshotText(json, maxChars, headChars, tailChars);
    }
  } catch {
    return truncateSnapshotText(String(val), maxChars, headChars, tailChars);
  }
  return val;
}

function isProtectedSnapshotStep(step) {
  if (!step || typeof step !== 'object') return true;
  const t = String(step.type || '');
  if (t === 'USER_INPUT' || t === '14' || t === 'userMessage') return true;
  if (t === 'PLANNER_RESPONSE' || t === '15' || t === 'agentMessage' || t === 'plan' || step.isPlan === true) return true;
  if (t === 'userInputResponse' || step.codexKind === 'userInputResponse') return true;
  if (t === 'CHECKPOINT' || t === '23' || t === 'contextCompaction' || t === 'enteredReviewMode' || t === 'exitedReviewMode') return true;
  return false;
}

function hasProtectedStepAttachment(step) {
  return (
    isProtectedSnapshotStep(step) ||
    (Array.isArray(step?.images) && step.images.length > 0) ||
    (Array.isArray(step?.waitingSteps) && step.waitingSteps.length > 0) ||
    (Array.isArray(step?.pendingRequests) && step.pendingRequests.length > 0) ||
    (Array.isArray(step?.questions) && step.questions.length > 0) ||
    (Array.isArray(step?.codexAnsweredQuestions) && step.codexAnsweredQuestions.length > 0)
  );
}

function trimChangesArray(changes, maxArgsChars, maxDiffChars) {
  if (!Array.isArray(changes)) return changes;
  const head = maxDiffChars >= 4000 ? SNAPSHOT_TOOL_OUTPUT_HEAD_CHARS : null;
  const tail = maxDiffChars >= 4000 ? SNAPSHOT_TOOL_OUTPUT_TAIL_CHARS : null;
  let next = changes.map((c) => {
    if (!c || typeof c !== 'object') return c;
    const diff = typeof c.diff === 'string' && c.diff.length > maxDiffChars
      ? truncateSnapshotText(c.diff, maxDiffChars, head, tail)
      : c.diff;
    return diff !== c.diff ? { ...c, diff } : { ...c };
  });
  let ser = '';
  try { ser = JSON.stringify(next); } catch { ser = ''; }
  if (!ser || ser.length <= maxArgsChars) return next;
  const pathMeta = next.map((c) => ({ path: String(c?.path || ''), ...(c?.kind !== undefined ? { kind: c.kind } : {}) }));
  const baseLen = JSON.stringify(pathMeta).length;
  const diffEntries = next.filter((c) => c && typeof c.diff === 'string' && c.diff.length > 0);
  if (diffEntries.length > 0) {
    const budgetPerDiff = Math.floor((maxArgsChars - baseLen - 40 * diffEntries.length) / diffEntries.length);
    next = next.map((c) => {
      if (!c || typeof c.diff !== 'string' || !c.diff) return c;
      const nextDiff = budgetPerDiff >= 120
        ? truncateSnapshotText(c.diff, budgetPerDiff)
        : '… (diff 已省略，请在资料抽屉查看)';
      return { ...c, diff: nextDiff };
    });
    try {
      if (JSON.stringify(next).length > maxArgsChars) {
        next = next.map((c) => (c && typeof c.diff === 'string' && c.diff ? { ...c, diff: '… (diff 已省略)' } : c));
      }
    } catch {}
  }
  return next;
}

function trimArgsObject(obj, maxArgsChars, maxDiffChars) {
  const head = maxDiffChars >= 4000 ? SNAPSHOT_TOOL_OUTPUT_HEAD_CHARS : null;
  const tail = maxDiffChars >= 4000 ? SNAPSHOT_TOOL_OUTPUT_TAIL_CHARS : null;
  const next = { ...obj };
  if (typeof next.diff === 'string' && next.diff.length > maxDiffChars) {
    next.diff = truncateSnapshotText(next.diff, maxDiffChars, head, tail);
  }
  if (typeof next.patch === 'string' && next.patch.length > maxDiffChars) {
    next.patch = truncateSnapshotText(next.patch, maxDiffChars, head, tail);
  }
  if (Array.isArray(next.changes)) {
    next.changes = trimChangesArray(next.changes, maxArgsChars, maxDiffChars);
  }
  let ser = '';
  try { ser = JSON.stringify(next); } catch { return next; }
  if (ser.length <= maxArgsChars) return next;

  const heavyFirst = ['diff', 'patch', 'Content', 'Replacement', 'Target', 'content', 'prompt', 'body', 'text', 'input', 'raw', 'data', 'output'];
  const keys = [...heavyFirst.filter((k) => Object.prototype.hasOwnProperty.call(next, k)), ...Object.keys(next).filter((k) => !heavyFirst.includes(k))];
  const fieldCap = Math.max(120, Math.floor(maxArgsChars / 3));
  for (const k of keys) {
    if (k === 'changes' || PROTECTED_ARG_KEYS.has(k)) continue;
    const val = next[k];
    if (typeof val === 'string' && val.length > fieldCap) {
      next[k] = truncateSnapshotText(val, fieldCap);
    } else if (val && typeof val === 'object') {
      try {
        const vj = JSON.stringify(val);
        if (vj.length > fieldCap) next[k] = truncateSnapshotText(vj, fieldCap);
      } catch {
        next[k] = truncateSnapshotText(String(val), fieldCap);
      }
    }
    try {
      if (JSON.stringify(next).length <= maxArgsChars) return next;
    } catch {}
  }

  if (Array.isArray(next.changes)) {
    try {
      const shellLen = JSON.stringify({ ...next, changes: [] }).length;
      const changesBudget = Math.max(120, maxArgsChars - shellLen);
      next.changes = trimChangesArray(next.changes, changesBudget, Math.min(maxDiffChars, changesBudget));
    } catch {}
  }

  for (const k of ['command', 'CommandLine', 'commandLine', 'prompt']) {
    if (typeof next[k] === 'string' && next[k].length > fieldCap) {
      next[k] = truncateSnapshotText(next[k], Math.max(240, Math.floor(maxArgsChars * 0.55)));
    }
  }
  return next;
}

function trimToolArgs(rawArgs, { maxArgsChars = SNAPSHOT_TOOL_ARGS_PASS1_CHARS, maxDiffChars = SNAPSHOT_DIFF_PASS1_CHARS } = {}) {
  if (rawArgs === null || rawArgs === undefined) return rawArgs;
  if (typeof rawArgs === 'string') {
    if (rawArgs.length <= maxArgsChars && rawArgs.length <= maxDiffChars) return rawArgs;
    const trimmed = rawArgs.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const outObj = trimArgsObject(parsed, maxArgsChars, maxDiffChars);
          const outStr = JSON.stringify(outObj);
          return outStr.length <= maxArgsChars ? outStr : truncateSnapshotText(outStr, maxArgsChars);
        }
      } catch {}
    }
    return truncateSnapshotText(rawArgs, maxArgsChars);
  }
  if (typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return trimArgsObject(rawArgs, maxArgsChars, maxDiffChars);
  }
  return capSnapshotValue(rawArgs, maxArgsChars);
}

function trimToolStep(step, { maxOutputChars, maxArgsChars, maxDiffChars, maxThinkingChars = Infinity, aggressive = false } = {}) {
  if (!step || typeof step !== 'object' || isProtectedSnapshotStep(step)) return step;
  const outHead = maxOutputChars >= 4000 ? SNAPSHOT_TOOL_OUTPUT_HEAD_CHARS : null;
  const outTail = maxOutputChars >= 4000 ? SNAPSHOT_TOOL_OUTPUT_TAIL_CHARS : null;
  const diffHead = maxDiffChars >= 4000 ? SNAPSHOT_TOOL_OUTPUT_HEAD_CHARS : null;
  const diffTail = maxDiffChars >= 4000 ? SNAPSHOT_TOOL_OUTPUT_TAIL_CHARS : null;
  const next = { ...step };

  if (Array.isArray(step.toolCalls) && step.toolCalls.length > 0) {
    next.toolCalls = step.toolCalls.map((tc) => {
      if (!tc || typeof tc !== 'object') return tc;
      const nextTc = { ...tc };
      if (tc.output !== undefined && tc.output !== null) {
        nextTc.output = aggressive ? '… (历史输出已省略)' : capSnapshotValue(tc.output, maxOutputChars, outHead, outTail);
      }
      if (tc.args !== undefined) {
        nextTc.args = trimToolArgs(tc.args, { maxArgsChars, maxDiffChars });
      }
      if (tc.arguments !== undefined) {
        nextTc.arguments = trimToolArgs(tc.arguments, { maxArgsChars, maxDiffChars });
      }
      return nextTc;
    });
  }

  if (typeof step.output === 'string' && (aggressive || step.output.length > maxOutputChars)) {
    next.output = aggressive ? '… (历史输出已省略)' : truncateSnapshotText(step.output, maxOutputChars, outHead, outTail);
  }
  if (step.type === 'TOOL_CALL' && typeof step.text === 'string' && (aggressive || step.text.length > maxOutputChars)) {
    next.text = aggressive ? '… (历史输出已省略)' : truncateSnapshotText(step.text, maxOutputChars, outHead, outTail);
  }
  if (typeof step.codexDiff === 'string' && (aggressive || step.codexDiff.length > maxDiffChars)) {
    next.codexDiff = aggressive ? '… (diff 已省略，请在资料抽屉查看)' : truncateSnapshotText(step.codexDiff, maxDiffChars, diffHead, diffTail);
  }

  if (step.type === 'commandExecution') {
    if (typeof step.aggregatedOutput === 'string' && (aggressive || step.aggregatedOutput.length > maxOutputChars)) {
      next.aggregatedOutput = aggressive ? '… (历史输出已省略)' : truncateSnapshotText(step.aggregatedOutput, maxOutputChars, outHead, outTail);
    }
    if (typeof step.command === 'string' && step.command.length > maxArgsChars) {
      next.command = truncateSnapshotText(step.command, maxArgsChars);
    }
    if (Array.isArray(step.commandActions) && step.commandActions.length > 0) {
      if (aggressive || snapshotJsonBytes(step.commandActions) > maxArgsChars) next.commandActions = [];
    }
  } else if (step.type === 'fileChange' && Array.isArray(step.changes)) {
    next.changes = trimChangesArray(step.changes, maxArgsChars, maxDiffChars);
  } else if (step.type === 'mcpToolCall') {
    if (step.result !== undefined && step.result !== null) {
      next.result = aggressive ? '… (历史结果已省略)' : capSnapshotValue(step.result, maxOutputChars, outHead, outTail);
    }
    if (step.error !== undefined && step.error !== null) {
      next.error = capSnapshotValue(step.error, maxOutputChars, outHead, outTail);
    }
    if (step.arguments !== undefined && step.arguments !== null) {
      next.arguments = trimToolArgs(step.arguments, { maxArgsChars, maxDiffChars });
    }
  } else if (step.type === 'dynamicToolCall') {
    if (step.output !== undefined) next.output = aggressive ? '… (历史输出已省略)' : capSnapshotValue(step.output, maxOutputChars, outHead, outTail);
    if (step.result !== undefined) next.result = aggressive ? '… (历史结果已省略)' : capSnapshotValue(step.result, maxOutputChars, outHead, outTail);
    if (step.error !== undefined) next.error = capSnapshotValue(step.error, maxOutputChars, outHead, outTail);
    if (step.arguments !== undefined) next.arguments = trimToolArgs(step.arguments, { maxArgsChars, maxDiffChars });
    if (Array.isArray(step.contentItems) && step.contentItems.length > 0) {
      if (aggressive) next.contentItems = [{ type: 'text', text: '… (历史输出已省略)' }];
      else if (snapshotJsonBytes(step.contentItems) > maxOutputChars) {
        next.contentItems = [{ type: 'text', text: truncateSnapshotText(JSON.stringify(step.contentItems), maxOutputChars, outHead, outTail) }];
      }
    }
  } else if (step.type === 'webSearch') {
    if (Array.isArray(step.results) && step.results.length > 0) {
      if (aggressive) {
        next.results = [];
      } else if (snapshotJsonBytes(step.results) > maxArgsChars) {
        const compactResults = [];
        for (const r of step.results.slice(0, 3)) {
          if (!r || typeof r !== 'object') continue;
          compactResults.push({
            ...(r.title ? { title: truncateSnapshotText(String(r.title), 140) } : {}),
            ...(r.url ? { url: String(r.url).slice(0, 240) } : {}),
          });
        }
        next.results = snapshotJsonBytes(compactResults) <= maxArgsChars ? compactResults : [];
      }
    }
    if (step.action && typeof step.action === 'object' && snapshotJsonBytes(step.action) > maxArgsChars) {
      next.action = { type: step.action.type || 'search', query: truncateSnapshotText(String(step.action.query || step.query || ''), 240) };
    }
  } else if (step.type === 'collabAgentToolCall') {
    if (typeof step.prompt === 'string' && step.prompt.length > maxArgsChars) next.prompt = truncateSnapshotText(step.prompt, maxArgsChars);
    if (step.agentsStates && snapshotJsonBytes(step.agentsStates) > maxArgsChars) next.agentsStates = {};
  } else if (step.role === 'system' && step.raw !== undefined && snapshotJsonBytes(step.raw) > maxArgsChars) {
    next.raw = capSnapshotValue(step.raw, maxArgsChars);
  }

  if (Number.isFinite(maxThinkingChars)) {
    if (typeof step.thinking === 'string' && (aggressive || step.thinking.length > maxThinkingChars)) {
      next.thinking = aggressive ? '' : truncateSnapshotText(step.thinking, maxThinkingChars);
    }
    if (step.type === 'reasoning') {
      if (aggressive) {
        next.summary = [];
        next.content = [];
        next.text = '';
      } else {
        if (typeof step.text === 'string' && step.text.length > maxThinkingChars) {
          next.text = truncateSnapshotText(step.text, maxThinkingChars);
        }
        if (Array.isArray(step.content) && step.content.length > 0) {
          const joined = step.content.join('\n');
          if (joined.length > maxThinkingChars) next.content = [truncateSnapshotText(joined, maxThinkingChars)];
        }
        if (Array.isArray(step.summary) && step.summary.length > 0) {
          const joined = step.summary.join('\n');
          if (joined.length > maxThinkingChars) next.summary = [truncateSnapshotText(joined, maxThinkingChars)];
        }
      }
    }
  }

  // Always preserve images, waitingSteps, pendingRequests, questions, and codexAnsweredQuestions untouched
  if (step.images !== undefined) next.images = step.images;
  if (step.waitingSteps !== undefined) next.waitingSteps = step.waitingSteps;
  if (step.pendingRequests !== undefined) next.pendingRequests = step.pendingRequests;
  if (step.questions !== undefined) next.questions = step.questions;
  if (step.codexAnsweredQuestions !== undefined) next.codexAnsweredQuestions = step.codexAnsweredQuestions;
  return next;
}

/**
 * Pure snapshot byte-budget trimmer.
 * Strictly preserves USER_INPUT/userMessage, PLANNER_RESPONSE/agentMessage/plan, step.images, waitingSteps & pendingRequests.
 */
export function applyCodexSnapshotByteBudget(steps, maxBytes = DEFAULT_CODEX_SNAPSHOT_MAX_BYTES) {
  if (!Array.isArray(steps) || steps.length === 0) return Array.isArray(steps) ? [] : steps;
  const budget = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Number(maxBytes) : DEFAULT_CODEX_SNAPSHOT_MAX_BYTES;
  const lastStepTurnId = String(steps[steps.length - 1]?.turnId || '').trim();
  let lastUserIdx = -1;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const t = String(steps[i]?.type || '');
    if (t === 'USER_INPUT' || t === '14' || t === 'userMessage') {
      lastUserIdx = i;
      break;
    }
  }
  const isInLastTurn = (step, idx) => {
    if (lastStepTurnId && step?.turnId) return String(step.turnId) === lastStepTurnId;
    if (lastUserIdx >= 0) return idx >= lastUserIdx;
    return idx === steps.length - 1;
  };

  let out = steps.slice();
  const initialOverBudget = snapshotJsonBytes(out) > budget;

  // Pass 1: Non-last-turn (or any step if total exceeds maxBytes) -> 4000 output / 2000 args / 4000 diff
  for (let i = 0; i < out.length; i += 1) {
    const s = out[i];
    if (!s || typeof s !== 'object' || isProtectedSnapshotStep(s)) continue;
    if (initialOverBudget || !isInLastTurn(s, i)) {
      out[i] = trimToolStep(s, {
        maxOutputChars: SNAPSHOT_TOOL_OUTPUT_PASS1_CHARS,
        maxArgsChars: SNAPSHOT_TOOL_ARGS_PASS1_CHARS,
        maxDiffChars: SNAPSHOT_DIFF_PASS1_CHARS,
      });
    }
  }

  let totalBytes = snapshotJsonBytes(out);
  if (totalBytes <= budget) return out;

  const nonLastIndices = [];
  const lastIndices = [];
  for (let i = 0; i < out.length; i += 1) {
    if (isProtectedSnapshotStep(out[i])) continue;
    if (isInLastTurn(out[i], i)) lastIndices.push(i);
    else nonLastIndices.push(i);
  }

  const shrinkRange = (indices, trimOpts) => {
    for (const i of indices) {
      if (totalBytes <= budget) break;
      const cur = out[i];
      const next = trimToolStep(cur, trimOpts);
      if (next !== cur) {
        const diff = snapshotJsonBytes(cur) - snapshotJsonBytes(next);
        if (diff > 0) {
          out[i] = next;
          totalBytes -= diff;
        }
      }
    }
  };

  // Pass 2: From oldest steps forward, compress tool output <= 500 chars and thinking <= 1000 chars
  const pass2Opts = {
    maxOutputChars: SNAPSHOT_TOOL_OUTPUT_PASS2_CHARS,
    maxArgsChars: 1000,
    maxDiffChars: 300,
    maxThinkingChars: SNAPSHOT_THINKING_PASS2_CHARS,
  };
  shrinkRange(nonLastIndices, pass2Opts);
  if (totalBytes > budget) shrinkRange(lastIndices, pass2Opts);

  totalBytes = snapshotJsonBytes(out);
  if (totalBytes <= budget) return out;

  // Pass 3: Aggressive compaction on tool/reasoning prose if still over budget
  const pass3Opts = {
    maxOutputChars: 120,
    maxArgsChars: 400,
    maxDiffChars: 120,
    maxThinkingChars: 200,
    aggressive: true,
  };
  shrinkRange(nonLastIndices, pass3Opts);
  if (totalBytes > budget) shrinkRange(lastIndices, pass3Opts);

  totalBytes = snapshotJsonBytes(out);
  if (totalBytes <= budget) return out;

  // Final safety backstop: omit oldest non-protected tool/reasoning steps lacking images/waitingSteps/pendingRequests
  for (const indices of [nonLastIndices, lastIndices]) {
    for (const i of indices) {
      if (totalBytes <= budget) break;
      const s = out[i];
      if (!s || hasProtectedStepAttachment(s)) continue;
      totalBytes -= snapshotJsonBytes(s) + 1;
      out[i] = null;
    }
  }
  out = out.filter(Boolean);
  return out;
}
