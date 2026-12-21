/** Pure transcript parsing and bounded rendering for milestone handoffs. */
import { redactSensitiveText } from '../../shared/redact.mjs';

export const sanitizeClean = (raw) =>
  redactSensitiveText(
    String(raw || '')
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
      .replace(/<\s*\/?\s*untrusted_reference\b[^>]*>/gi, '[sanitized-tag]')
      .trim()
  );

function clipMiddle(text, limit) {
  if (text.length <= limit) return text;
  if (limit < 8) return text.slice(0, Math.max(0, limit));
  const head = Math.floor(limit * 0.45);
  const tail = limit - head - 3;
  const left = text.slice(0, head);
  const right = text.slice(-tail);
  const lastBreak = left.lastIndexOf('\n');
  const firstBreak = right.indexOf('\n');
  return [
    lastBreak > head / 2 ? left.slice(0, lastBreak) : left,
    '…',
    firstBreak >= 0 && firstBreak < tail / 2 ? right.slice(firstBreak + 1) : right,
  ].join('\n');
}

export const sanitizeTailPreserving = (raw, maxLen = 2400) => clipMiddle(sanitizeClean(raw), maxLen);

// Keep original lines for rendering. Only interpret syntax on unfenced lines.
function markdownLines(text) {
  let fence = '';
  return text.split(/\r?\n/).map(line => {
    const marker = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    const fenced = !!fence || !!marker;
    if (marker && !fence) fence = marker[1];
    else if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = '';
    return { line, fenced };
  });
}

function countAgents(body) {
  // Native dumps can use fenced, multiline, adjacent, or array-wrapped JSON objects.
  let depth = 0, start = 0, quoted = false, count = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (quoted) {
      if (c === '\\') i++;
      else if (c === '"') quoted = false;
    } else if (c === '"' && depth) quoted = true;
    else if (c === '{') {
      if (depth++ === 0) start = i;
    } else if (c === '}' && depth && --depth === 0) {
      try {
        const agent = JSON.parse(body.slice(start, i + 1));
        if (Object.hasOwn(agent, 'spec') || Object.hasOwn(agent, 'conversationId')) count++;
      } catch { /* Ignore non-JSON examples. */ }
    }
  }
  return count;
}

const normalize = text => text.replace(/\s+/g, ' ').trim().toLowerCase();

function compactRequests(rows, covered, truncatedHead) {
  const items = [];
  for (const { line, fenced } of rows) {
    if (!items.length && /^The following were user requests from the truncated conversation in chronological order:\s*$/i.test(line)) continue;
    const item = !fenced && line.match(/^\s*\d+\.\s+(.*)$/);
    if (item) items.push(item[1]);
    else if (line.trim() && !/^\s*\/compact\b/i.test(line)) {
      if (!items.length) return null; // Unrecognized preamble: preserve the original block.
      items[items.length - 1] += '\n' + line;
    }
  }
  if (!items.length) return null;
  const missing = items.filter(item => {
    const key = normalize(item.replace(/(?:\s*-\s*\[Attachment:[^\]]*\])+\s*$/i, ''));
    if (/^\/compact\b/i.test(key)) return false;
    return !covered.some(ask => key === ask || (Math.min(key.length, ask.length) >= 24 &&
      (ask.includes(key) || key.startsWith(ask))));
  });
  if (!missing.length) return !truncatedHead && covered.length ? '' : null;
  return ['Uncovered Earlier Checkpoint Requests:',
    ...missing.map(item => '- ' + item.replace(/\s+/g, ' ').trim().slice(0, 280))].join('\n');
}

export function cleanCheckpointForHandoff(rawCheckpoint, {
  cpStep, hasPostCpTurns = false, truncatedHead = false, coveredAskTexts = [],
} = {}) {
  const clean = sanitizeClean(rawCheckpoint);
  const rows = markdownLines(clean);
  const tags = [];
  for (const [i, { line, fenced }] of rows.entries()) {
    if (!fenced) for (const [tag] of line.matchAll(/<\/?summary>/g)) tags.push({ i, tag });
  }
  const balanced = tags.length === 2 && tags[0].tag === '<summary>' && tags[1].tag === '</summary>';
  const covered = coveredAskTexts.map(normalize).filter(Boolean);
  const result = [];
  const isBoundary = i => !rows[i].fenced && (/^# /.test(rows[i].line) || i === tags[0]?.i);
  for (let i = 0; i < rows.length; i++) {
    const { line, fenced } = rows[i];
    if (fenced) {
      result.push(line);
      continue;
    }
    const outside = balanced && (i < tags[0].i || i > tags[1].i);
    if (outside && /^# (Subagents|Conversation Logs|User Requests)\s*$/.test(line)) {
      let end = i + 1;
      while (end < rows.length && !isBoundary(end)) end++;
      const body = rows.slice(i + 1, end);
      if (line.startsWith('# Subagents')) {
        const count = countAgents(body.map(r => r.line).join('\n'));
        result.push(`Subagents spawned in prior chat: ${count} (omitted; see prior transcript)`);
      } else if (line.startsWith('# User Requests')) {
        const kept = compactRequests(body, covered, truncatedHead);
        if (kept === null) result.push([line, ...body.map(r => r.line)].join('\n'));
        else if (kept) result.push(kept);
      }
      i = end - 1;
    } else if (hasPostCpTurns && /^## (5\. Active Context|6\. Next Steps)\s*$/.test(line)) {
      result.push(`${line.trimEnd()} (as of step ${cpStep}; newer sections below win on conflict)`);
    } else result.push(line);
  }
  const rendered = result.join('\n').trim();
  return clean.includes('\r\n') ? rendered.replace(/\n/g, '\r\n') : rendered;
}

export function trimCleanedCheckpointSectionAware(text, maxChars) {
  if (text.length <= maxChars) return { text, omittedChars: 0 };
  const sections = [];
  let current;
  for (const { line, fenced } of markdownLines(text)) {
    const heading = !fenced && /^(?:#{1,2} |<\/?summary>|Uncovered Earlier Checkpoint Requests:)/.test(line);
    if (!current || heading) {
      current = {
        heading: heading ? line : null, lines: [],
        priority: /^## (?:3\. Key Findings|7\. Commitments & Constraints)|^Uncovered Earlier Checkpoint Requests:/.test(line),
      };
      sections.push(current);
    }
    if (!heading) current.lines.push(line);
  }
  for (const section of sections) section.body = section.lines.join('\n');
  let excess = text.length - maxChars;
  const order = [...sections].sort((a, b) => b.body.length - a.body.length);
  // Preserve some context at both ends of each section before reducing to headings alone.
  for (const priority of [false, true]) {
    for (const floor of [160, 1]) {
      for (const section of order) {
        if (excess <= 0) break;
        if (section.priority !== priority || section.body.length <= floor) continue;
        const next = clipMiddle(section.body, Math.max(floor, section.body.length - excess));
        excess -= section.body.length - next.length;
        section.body = next;
      }
    }
  }
  const rebuilt = sections.flatMap(s => [
    ...(s.heading === null ? [] : [s.heading]), ...(s.lines.length ? [s.body] : []),
  ]).join('\n');
  const trimmed = clipMiddle(rebuilt, maxChars);
  return { text: trimmed, omittedChars: text.length - trimmed.length };
}

const EVIDENCE_LABEL = '(?:凭据(?:与记忆存档)?|验证详情|Evidence|Proof|Provenance)';
const EVIDENCE = new RegExp(String.raw`^#{1,6}\s+${EVIDENCE_LABEL}\s*[:：]?\s*$`, 'i');
const BOLD_EVIDENCE = new RegExp(String.raw`^\s*(\*\*|__)${EVIDENCE_LABEL}\s*[:：]?\1\s*[:：]?\s*$`, 'i');
const INLINE_EVIDENCE = new RegExp(String.raw`^\s*(\*\*|__)${EVIDENCE_LABEL}(?:[:：]\1|\1[:：])\s*\S`, 'i');
const STRUCTURED = /^(?:(?:已完成|未完成|结论)\s*[:：]?|(?:Decision|Done|Pending|Fixed|Merged|Deployed|Verdict|Result|Conclusion|Committed)\s*[:：])\s*\S/i;
const EMPTY_PENDING = /^(?:无|暂无|none)[.。!！\s]*$/i;
const SHA = /\b[0-9a-f]{7,40}\b/ig;
const COMMIT = /\b(?:commit(?:ted|s)?|merge[ds]?|push(?:ed)?|unpushed)\b|提交|未推/i;

const LOCAL = /本地|未推|\b(?:local|unpushed)\b/i;
const COMMIT_PARENT = /本地.*提交|未推|unpushed|commit|合入|合并提交/i;

function compactCommits(lines, tierOne) {
  const commits = new Map();
  let commitCtx = null, local = false;
  for (const { line, text } of lines) {
    const child = /^\s+(?:[-*+]|\d+\.)\s+/.test(line);
    const clean = text.replace(/\[[^\]]*\]\([^)]*\)/g, '').replace(/(?:^|\s)(?!local\/unpushed)\S*\/\S+/g, '').replace(/`/g, '');
    if (/^(?:#{1,6}|[-*+]|\d+\.)\s+/.test(line)) {
      commitCtx = COMMIT_PARENT.test(clean) ? clean : null;
    }
    const inherited = child && commitCtx;
    for (const match of clean.matchAll(SHA)) {
      const sha = match[0].toLowerCase();
      const before = clean.slice(0, match.index).trimEnd();
      if (/(?:对话|会话|chat|conversation|session|cid)[（(\s:：如]*$/i.test(before)) continue;
      const near = clean.slice(Math.max(0, match.index - 70), match.index + sha.length + 70);
      const label = before.match(/([\w.-]+)\s*(?:[@:：]|(?:unpushed\s+)?commit(?:ted)?|merge[ds]?|提交)\s*$/i)?.[1];
      const repo = label && !COMMIT.test(label) && !LOCAL.test(label) ? label.slice(0, 48) : '';
      if (!inherited && !(repo && COMMIT.test(near)) &&
          !(tierOne && (COMMIT.test(near) || /合入|[\w.-]+\s*@/.test(near)))) continue;
      if (!commits.has(sha) && commits.size >= 4) continue;
      local ||= LOCAL.test(clean) || !!(inherited && LOCAL.test(commitCtx));
      if (!commits.get(sha)) commits.set(sha, repo);
    }
  }
  if (!commits.size) return '';
  const prefix = local ? 'Commits (local/unpushed): ' : 'Commits: ';
  const parts = [];
  for (const [sha, repo] of commits) {
    const part = repo ? repo + ' ' + sha : sha;
    if (prefix.length + [...parts, part].join(', ').length > 145) break;
    parts.push(part);
  }
  return parts.length ? prefix + parts.join(', ') : '';
}

function markedLines(content) {
  const rows = markdownLines(content);
  let evidence = false, hasBody = false, inlineStart = -1, inList = false;
  for (const [i, row] of rows.entries()) {
    const { line, fenced } = row;
    if (!fenced && /^#{1,6}\s+/.test(line)) evidence = EVIDENCE.test(line);
    else if (!fenced && hasBody && i + 1 < rows.length && BOLD_EVIDENCE.test(line)) evidence = true;
    row.evidence = evidence;
    if (!line.trim()) continue;

    // Defer inline marking until the entire suffix is known to be a list or empty.
    if (inlineStart >= 0) {
      if (!fenced && /^\s*(?:[-*+]|\d+\.)\s+\S/.test(line)) inList = true;
      else if (fenced || !inList || !/^\s+/.test(line)) inlineStart = -1;
    }
    if (!evidence && !fenced && hasBody && INLINE_EVIDENCE.test(line)) {
      inlineStart = i;
      inList = false;
    }
    if (!/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) hasBody = true;
  }
  if (inlineStart >= 0) {
    for (let i = inlineStart; i < rows.length; i++) rows[i].evidence = true;
  }
  return rows;
}

export function trimPostCpReply(text, budget) {
  const clean = sanitizeClean(text);
  if (clean.length <= budget) return clean;
  const body = [], errors = new Set();
  for (const { line, evidence } of markedLines(clean)) {
    if (!evidence) body.push(line);
    else if (/\b(?:error|fail(?:ed|ure|s)?)\b|失败|错误|❌/i.test(line)) errors.add(line.trim().slice(0, 160));
  }
  const main = body.join('\n').trim();
  const detail = [...errors].filter(line => !main.includes(line)).join('\n').slice(0, 320);
  if (!detail) return clipMiddle(main || clean, budget);
  const errorBudget = Math.min(detail.length, Math.floor(budget / 4));
  if (!errorBudget) return clipMiddle(main || clean, budget);
  return [clipMiddle(main, budget - errorBudget - 1), detail.slice(0, errorBudget)].filter(Boolean).join('\n');
}

export function extractTurnMilestoneEntries({ gen, replyStep, content }) {
  const lines = markedLines(sanitizeClean(content))
    .filter(r => !r.fenced && !/^\s*>/.test(r.line))
    .map(r => ({ ...r, text: r.line.trim().replace(/\*\*/g, '').replace(/^(?:[-*+]|\d+\.|#{1,4})\s+/, '') }));
  const verdict = lines.find(r => !r.evidence && /^[✅⚠❌]/u.test(r.text));
  const candidates = verdict ? lines : lines.filter(r => !r.evidence);
  const primary = verdict || candidates.find(({ text }) => {
    const todo = text.match(/^(?:未完成|Pending)\s*[:：]\s*(.*)$/i);
    return todo ? !!todo[1].trim() && !EMPTY_PENDING.test(todo[1].trim()) : STRUCTURED.test(text);
  });
  return [primary?.text.slice(0, 155), compactCommits(candidates, !!verdict)]
    .filter(Boolean).map(text => ({ gen, replyStep, text }));
}

export function formatMilestoneLedger(entries, maxChars = 2200) {
  const seen = new Set(), lines = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const { gen, replyStep, text } = entries[i];
    const key = normalize(text);
    if (!key || seen.has(key)) continue;
    const line = `- [G${gen} · step:${replyStep}] ${text}`;
    if (line.length > maxChars) break;
    seen.add(key);
    lines.unshift(line);
    maxChars -= line.length + 1;
  }
  return lines.join('\n');
}

export { parseAsyncLaunchTaskId, parseSystemTaskCompletion } from '../../shared/command-receipts.mjs';
