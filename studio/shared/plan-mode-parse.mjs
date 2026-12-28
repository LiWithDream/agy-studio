/**
 * L0 Isomorphic Orchestrator Plan/Execute Mode Parser & Pure-Data Markdown Block Parser.
 * Zero `node:*` imports and zero DOM access (enforced by Laws 1–5).
 */

const RUNNING_STATUS_RE = /^(?:CORTEX_STEP_STATUS_)?(?:PENDING|RUNNING|GENERATING|QUEUED)$/i;
const ERROR_STATUS_RE = /^(?:CORTEX_STEP_STATUS_)?(?:ERROR|FAILED|CANCELLED|CANCELED|REJECTED|ABORTED)$/i;

function normalizeStepStatus(status) {
  if (status === 1 || status === 2 || status === 8) return 'running';
  if (status === 4 || status === 5 || status === 6) return 'error';
  if (typeof status === 'string') {
    if (RUNNING_STATUS_RE.test(status)) return 'running';
    if (ERROR_STATUS_RE.test(status)) return 'error';
  }
  return 'done';
}

function safeParseArgsJson(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function readToolName(step) {
  const name =
    step?.metadata?.toolCall?.name ||
    step?.step?.value?.toolName ||
    step?.toolCall?.name ||
    '';
  return typeof name === 'string' ? name.trim() : '';
}

function extractSummaryTitle(text) {
  if (typeof text !== 'string' || !text) return '';
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i].trim();
    if (!line || /^[-*_]{3,}$/.test(line)) continue;
    line = line
      .replace(/^#{1,6}\s+/, '')
      .replace(/^(?:[-*+]|\d+\.)\s+/, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\s+/g, ' ')
      .trim();
    if (!line) continue;
    return line.length > 160 ? `${line.slice(0, 159).trimEnd()}…` : line;
  }
  return '';
}

function countLines(text) {
  if (typeof text !== 'string' || !text) return 0;
  return text.split(/\r?\n/).length;
}

function readPlanModeEventFromStep(step, fallbackIndex) {
  if (!step || typeof step !== 'object') return null;
  const toolName = readToolName(step);
  if (toolName !== 'enter_plan_mode' && toolName !== 'exit_plan_mode') return null;
  const kind = toolName === 'exit_plan_mode' ? 'exit' : 'enter';
  const status = normalizeStepStatus(step.status);
  const callId = typeof step?.metadata?.toolCall?.id === 'string' ? step.metadata.toolCall.id : '';
  const stepIndex = Number.isInteger(step.stepIndex) ? step.stepIndex : fallbackIndex;
  const generatorModel = step?.metadata?.generatorModel ?? null;

  const rawArgs = step?.step?.value?.args;
  let plan = typeof rawArgs?.plan === 'string' ? rawArgs.plan : '';
  let reason = typeof rawArgs?.reason === 'string' ? rawArgs.reason : '';
  if ((kind === 'exit' && !plan) || (kind === 'enter' && !reason)) {
    const parsed = safeParseArgsJson(step?.metadata?.toolCall?.argumentsJson || step?.toolCall?.argumentsJson);
    if (parsed) {
      if (kind === 'exit' && !plan && typeof parsed.plan === 'string') plan = parsed.plan;
      if (kind === 'enter' && !reason && typeof parsed.reason === 'string') reason = parsed.reason;
    }
  }
  const result = typeof step?.step?.value?.result?.result === 'string' ? step.step.value.result.result : '';
  const bodyText = kind === 'exit' ? plan : reason;
  const summaryTitle = extractSummaryTitle(bodyText);
  const lineCount = countLines(bodyText);
  const charCount = bodyText.length;
  const key = callId || `${kind}:${stepIndex}:${charCount}`;

  return {
    kind,
    status,
    callId,
    stepIndex,
    generatorModel,
    plan,
    reason,
    result,
    bodyText,
    summaryTitle,
    lineCount,
    charCount,
    key,
  };
}

export function extractPlanModeEventsFromSteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return [];
  const out = [];
  const seenCallIds = new Set();
  for (let i = 0; i < steps.length; i += 1) {
    const ev = readPlanModeEventFromStep(steps[i], i);
    if (!ev) continue;
    if (ev.callId) {
      if (seenCallIds.has(ev.callId)) continue;
      seenCallIds.add(ev.callId);
    }
    out.push(ev);
  }
  return out;
}

function isPlanReviewSystemStep(step) {
  if (!step || typeof step !== 'object') return false;
  const c = step?.step?.case || '';
  if (c !== 'systemMessage' && step.type !== 101) return false;
  const v = step?.step?.value || {};
  const msg = String(v.message || v.text || v.content || '');
  return msg.includes('[plan review]');
}

function isUserInputStep(step) {
  if (!step || typeof step !== 'object') return false;
  return step?.step?.case === 'userInput' || step.type === 14;
}

export function deriveOrchestratorPhaseState(stepsInSlice, { isOrchestratorSelected = false } = {}) {
  const steps = Array.isArray(stepsInSlice) ? stepsInSlice : [];
  let hasPlanModeActivity = false;
  let phase = isOrchestratorSelected ? 'planning' : 'none';
  let lastTransition = isOrchestratorSelected ? 'initial' : 'none';
  let switchCount = 0;
  let latestPlan = null;
  let latestReason = null;
  let latestEvent = null;

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (!step || typeof step !== 'object') continue;

    if (isUserInputStep(step)) {
      if (isOrchestratorSelected || hasPlanModeActivity) {
        phase = 'planning';
        lastTransition = 'user_turn';
      }
      continue;
    }

    if (isPlanReviewSystemStep(step)) {
      hasPlanModeActivity = true;
      phase = 'planning';
      lastTransition = 'plan_review';
      continue;
    }

    const ev = readPlanModeEventFromStep(step, i);
    if (!ev) continue;
    hasPlanModeActivity = true;
    switchCount += 1;
    latestEvent = ev;

    if (ev.kind === 'enter') {
      if (ev.status !== 'error') {
        phase = 'planning';
        lastTransition = 'enter';
      }
      if (ev.reason) {
        latestReason = {
          text: ev.reason,
          summaryTitle: ev.summaryTitle,
          lineCount: ev.lineCount,
          charCount: ev.charCount,
          callId: ev.callId,
          stepIndex: ev.stepIndex,
          key: ev.key,
        };
      }
    } else if (ev.kind === 'exit') {
      if (ev.status !== 'error') {
        phase = 'executing';
        lastTransition = 'exit';
        if (ev.plan) {
          latestPlan = {
            text: ev.plan,
            summaryTitle: ev.summaryTitle,
            lineCount: ev.lineCount,
            charCount: ev.charCount,
            callId: ev.callId,
            stepIndex: ev.stepIndex,
            key: ev.key,
          };
        }
      }
    }
  }

  const visible = Boolean(isOrchestratorSelected || hasPlanModeActivity);
  return {
    visible,
    phase: visible ? (phase === 'none' ? 'planning' : phase) : 'none',
    lastTransition: visible ? lastTransition : 'none',
    hasPlanModeActivity,
    switchCount,
    latestPlan,
    latestReason,
    latestEvent,
  };
}

/**
 * Linear-time inline Markdown scanner for `code` and **bold** spans (zero regex backtracking).
 */
export function parseInlineRuns(text) {
  const src = typeof text === 'string' ? text : '';
  if (!src) return [];
  const runs = [];
  let i = 0;
  let buf = '';
  const flush = () => {
    if (buf) {
      runs.push({ kind: 'text', text: buf });
      buf = '';
    }
  };
  while (i < src.length) {
    const ch = src[i];
    if (ch === '`') {
      const end = src.indexOf('`', i + 1);
      if (end > i + 1) {
        flush();
        runs.push({ kind: 'code', text: src.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    } else if (ch === '*' && src[i + 1] === '*') {
      const end = src.indexOf('**', i + 2);
      if (end > i + 2) {
        flush();
        runs.push({ kind: 'strong', text: src.slice(i + 2, end) });
        i = end + 2;
        continue;
      }
    }
    buf += ch;
    i += 1;
  }
  flush();
  return runs;
}

/**
 * Pure-data Markdown block parser for safe Pure-DOM plan preview rendering.
 */
export function parseMarkdownPreviewBlocks(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return [];
  const lines = rawText.replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith('```')) {
      const lang = trimmed.slice(3).trim().slice(0, 32);
      const codeLines = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: 'code', lang, text: codeLines.join('\n') });
      continue;
    }

    // Heading (#, ##, ### ...)
    const hMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (hMatch) {
      blocks.push({
        type: 'heading',
        level: Math.min(3, hMatch[1].length),
        runs: parseInlineRuns(hMatch[2].trim()),
      });
      i += 1;
      continue;
    }

    // Horizontal rule -> skip cleanly
    if (/^[-*_]{3,}$/.test(trimmed)) {
      i += 1;
      continue;
    }

    // Blockquote (> ...)
    if (trimmed.startsWith('>')) {
      const qLines = [];
      while (i < lines.length) {
        const cur = lines[i].trim();
        if (!cur || !cur.startsWith('>')) break;
        const m = cur.match(/^>\s?(.*)$/);
        const content = (m ? m[1] : '').trim();
        if (content) qLines.push({ runs: parseInlineRuns(content) });
        i += 1;
      }
      if (qLines.length) blocks.push({ type: 'quote', lines: qLines });
      continue;
    }

    // Unordered or ordered list
    const isBullet = /^[-*+]\s+/.test(trimmed);
    const isOrdered = /^\d+\.\s+/.test(trimmed);
    if (isBullet || isOrdered) {
      const ordered = isOrdered;
      const items = [];
      while (i < lines.length) {
        const cur = lines[i].trim();
        if (!cur) break;
        const m = ordered ? cur.match(/^\d+\.\s+(.*)$/) : cur.match(/^[-*+]\s+(.*)$/);
        if (!m) break;
        items.push({ runs: parseInlineRuns(m[1]) });
        i += 1;
      }
      if (items.length) blocks.push({ type: 'list', ordered, items });
      continue;
    }

    // Paragraph (join contiguous non-structural lines)
    const paraLines = [];
    while (i < lines.length) {
      const cur = lines[i].trim();
      if (!cur || cur.startsWith('```') || cur.startsWith('>') || /^#{1,6}\s+/.test(cur) || /^[-*_]{3,}$/.test(cur) || /^[-*+]\s+/.test(cur) || /^\d+\.\s+/.test(cur)) {
        break;
      }
      paraLines.push(cur);
      i += 1;
    }
    if (paraLines.length) {
      blocks.push({ type: 'paragraph', runs: parseInlineRuns(paraLines.join(' ')) });
    }
  }

  return blocks;
}

/**
 * Determines whether a plan or hand-back text should auto-trigger concise Chinese digesting
 * when Studio Chinese UI is enabled: English/mixed text (>= 40 chars, < 25% CJK) or long plans (>= 260 chars).
 */
export function shouldAutoDigestToZh(rawText) {
  if (typeof rawText !== 'string') return false;
  const trimmed = rawText.trim();
  if (trimmed.length < 40) return false;
  if (trimmed.length >= 260) return true;
  let cjk = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk += 1;
  }
  return cjk / trimmed.length < 0.25;
}

/**
 * Deterministic L0 content fingerprint for in-memory plan digest caching (prevents cross-conversation collisions).
 */
export function buildPlanDigestCacheKey(kind, rawText) {
  const normKind = kind === 'enter' ? 'enter' : 'exit';
  const s = typeof rawText === 'string' ? rawText : '';
  let h1 = 2166136261;
  let h2 = 2166136261;
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619);
    h2 = Math.imul(h2 ^ (c + (i & 255)), 16777619);
  }
  return `${normKind}:${s.length}:${(h1 >>> 0).toString(36)}_${(h2 >>> 0).toString(36)}`;
}
