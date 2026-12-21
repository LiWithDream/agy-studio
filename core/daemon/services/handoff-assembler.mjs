/** Single-pass transcript scan and chronological Milestone Handoff v2.1 assembly. */
import fs from 'node:fs';
import path from 'node:path';
import { isCompletedCheckpointStep, selectPrioritizedAnchors } from '../../shared/anchor-paths.mjs';
import { createCommandReceipts, genericResult, parseSystemTaskCompletion, redactCommand } from '../../shared/command-receipts.mjs';
import { splitShellSegments, stripUnquotedGroupDelimiters } from '../../shared/shell-parser.mjs';
import { execGitStrict } from '../stores/git-service.mjs';

import {
  cleanCheckpointForHandoff, extractTurnMilestoneEntries, formatMilestoneLedger,
  sanitizeClean, sanitizeTailPreserving,
  trimCleanedCheckpointSectionAware, trimPostCpReply,
} from './handoff-checkpoint.mjs';

export { sanitizeClean, sanitizeTailPreserving };
export const HANDOFF_PROMPT_MAX_CHARS = 40_000;
const MAX_SCAN_BYTES = 16 * 1024 * 1024;
const BRIEF_MARKER_RE = /(?:^[✅⚠️❌]|已完成|未完成|下一步|结论|\b(?:Decision|Fixed|Merged|Deployed|Verdict|Result|Conclusion|Committed):|\bDone:|\bPending:|\bNext:|###\s*(?:凭据|Evidence))/m;
const INTERIM_STUB_PREFIX_RE = /^(?:已|正在|等待|继续|收到|好的|马上|稍等|先|接下来|Working|Running|Waiting|Checking|Reading|Let me|I'll|I will|Now )/i;
const GENERATED_HANDOFF_RE = /^\s*#\s*Milestone Continuation\s*\(conversation:\/\//i;
const FILE_EDIT_TOOLS = new Set([
  'edit_file', 'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content',
]);
const VERIFY_SEG_RE = /^(?:npm\s+(?:test|run\s+(?:test|build|smoke|doctor|lint|typecheck)[^\s]*)|node\s+--test|pytest|vitest|jest|cargo\s+test|go\s+test|make\s+test)\b/i;

export const sanitizeText = (raw, maxLen = 2000) => sanitizeClean(raw).slice(0, maxLen);

export function isInterimAssistantStub(step, content) {
  if (BRIEF_MARKER_RE.test(content)) return false;
  if (Array.isArray(step?.tool_calls) && step.tool_calls.length > 0 && content.length < 180) return true;
  if (content.length < 80 && INTERIM_STUB_PREFIX_RE.test(content)) return true;
  return false;
}

export function isGeneratedHandoffWrapper(text) {
  return GENERATED_HANDOFF_RE.test(String(text || ''));
}

export function extractHandoffUserAsk(content) {
  let text = String(content || '').trim();
  const wrapped = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (wrapped) text = wrapped[1].trim();
  text = text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '').trim();
  if (!text || /^\s*The following is a <SYSTEM_MESSAGE>/i.test(text) || /^\s*\/compact\b/i.test(text)) return '';
  if (isGeneratedHandoffWrapper(text)) return '';
  return text;
}

function readTranscriptTailForScan(txFile) {
  if (!txFile || !fs.existsSync(txFile)) return null;
  let fd;
  try {
    const stat = fs.statSync(txFile);
    if (!stat.isFile() || stat.size <= 0) return null;
    const readSize = Math.min(stat.size, MAX_SCAN_BYTES);
    const startOffset = stat.size - readSize;
    fd = fs.openSync(txFile, 'r');
    const buf = Buffer.alloc(readSize);
    const bytesRead = fs.readSync(fd, buf, 0, readSize, startOffset);
    let raw = buf.toString('utf8', 0, bytesRead);
    const truncatedHead = startOffset > 0;
    if (truncatedHead) {
      const nl = raw.indexOf('\n');
      raw = nl >= 0 ? raw.slice(nl + 1) : '';
    }
    return { raw, truncatedHead, totalBytes: stat.size };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function stripLeadingEnvPrefix(seg) {
  let s = stripUnquotedGroupDelimiters(seg).trim();
  while (s) {
    const envBin = s.match(/^env\s+(?:(?:-u\s+\S+|-[A-Za-z0-9]+|--[A-Za-z0-9_-]+(?:=\S+)?)\s+)*/);
    if (envBin) { s = s.slice(envBin[0].length).trimStart(); continue; }
    const assign = s.match(/^[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"\\])*"|'[^']*'|(?:\\.|[^\s])*)\s+/);
    if (assign) { s = s.slice(assign[0].length).trimStart(); continue; }
    break;
  }
  return s;
}

function redactVerifyCommand(raw, maxLen = 120) {
  const firstLine = String(raw || '').split(/\r?\n/, 1)[0].trim();
  if (!firstLine) return '';
  const scrubbed = redactCommand(firstLine);
  return sanitizeText(scrubbed, maxLen);
}

function extractVerifyCommand(tc) {
  const args = tc?.args && typeof tc.args === 'object' ? tc.args : {};
  const raw = String(args.CommandLine ?? args.command ?? '').trim();
  if (!raw) return '';
  const kept = [];
  for (const seg of splitShellSegments(raw)) {
    const cleanSeg = stripLeadingEnvPrefix(seg);
    if (!cleanSeg || !VERIFY_SEG_RE.test(cleanSeg)) continue;
    const redacted = redactVerifyCommand(cleanSeg, 120);
    if (redacted) kept.push(redacted);
  }
  if (!kept.length) return '';
  return sanitizeText(kept.join(' && '), 120);
}

export function scanHandoffTranscript(txFile, { maxEntriesForModel = 120 } = {}) {
  const out = {
    found: false,
    truncatedHead: false,
    compactionCount: 0,
    latestCheckpoint: '',
    latestCheckpointStep: -1,
    latestCheckpointLine: -1,
    userRequests: [],
    postCpPairs: [],
    latestSubstantiveAssistant: '',
    latestRawAssistant: '',
    milestoneEntries: [],
    verifications: [],
    lastEditStep: -1,
    recentModelEntries: [],
  };
  const data = readTranscriptTailForScan(txFile);
  if (!data) return out;
  out.found = true;
  out.truncatedHead = data.truncatedHead;

  const lines = data.raw.split('\n');
  const recentRing = [];
  let pendingTurn = null;
  let currentPair = null;

  const receipts = createCommandReceipts();
  const recordedReplies = new Set();
  let lastReply = null;

  const closePair = () => {
    if (lastReply && !recordedReplies.has(lastReply.replyStep)) {
      recordedReplies.add(lastReply.replyStep);
      out.milestoneEntries.push(...extractTurnMilestoneEntries(lastReply));
    }
    lastReply = null;
    currentPair = null;
  };

  const flushPendingTurn = () => {
    if (!pendingTurn) return;
    const { calls, generics } = pendingTurn;
    pendingTurn = null;
    for (const { call, result, record } of receipts.matchTurn(calls, generics)) {
      if (call.isEdit && result?.status !== 'ERROR') {
        out.lastEditStep = Math.max(out.lastEditStep, result?.stepIdx ?? call.stepIdx);
      }
      if (!record) continue;
      out.verifications.push(record);
      if (out.verifications.length > 12) out.verifications.shift();
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || line[0] !== '{') continue;
    let step;
    try { step = JSON.parse(line); } catch { continue; }
    if (!step || typeof step !== 'object') continue;

    recentRing.push(step);
    if (recentRing.length > maxEntriesForModel) recentRing.shift();

    const stepIdx = Number.isInteger(step.step_index) ? step.step_index : i;
    const content = typeof step.content === 'string' ? step.content.trim() : '';

    if (step.type === 'SYSTEM_MESSAGE') {
      if (step.source !== 'SYSTEM' || step.status !== 'DONE') continue;
      const done = parseSystemTaskCompletion(step.content);
      if (!done) continue;
      receipts.complete(done, stepIdx);
      continue;
    }

    if (isCompletedCheckpointStep(step)) {
      closePair();
      flushPendingTurn();
      out.compactionCount += 1;
      out.latestCheckpoint = content;
      out.latestCheckpointStep = stepIdx;
      out.latestCheckpointLine = i + 1;
      out.postCpPairs = [];
      out.latestSubstantiveAssistant = '';
      out.latestRawAssistant = '';
      continue;
    }

    if (step.type === 'USER_INPUT' && ['USER', 'USER_EXPLICIT'].includes(step.source) && content) {
      flushPendingTurn();
      closePair();
      const ask = extractHandoffUserAsk(content);
      if (ask) {
        const req = { stepIdx, lineNum: i + 1, text: ask };
        out.userRequests.push(req);
        currentPair = { askStep: stepIdx, askText: ask, replyStep: -1, replyText: '', hasReply: false };
        out.postCpPairs.push(currentPair);
      }
      continue;
    }

    if (step.type === 'PLANNER_RESPONSE' || step.source === 'ASSISTANT' || step.type === 'MODEL_RESPONSE') {
      flushPendingTurn();
      const tcs = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      if (tcs.length) {
        const calls = [];
        for (const tc of tcs) {
          const name = String(typeof tc === 'string' ? tc : tc?.name || '').trim().toLowerCase();
          const id = typeof tc?.id === 'string' ? tc.id : typeof tc?.call_id === 'string' ? tc.call_id : '';
          const isEdit = FILE_EDIT_TOOLS.has(name);
          const verifyCmd = name === 'run_command' ? extractVerifyCommand(tc) : '';
          calls.push({ id, name, isEdit, command: verifyCmd, stepIdx });
        }
        pendingTurn = { stepIdx, calls, generics: [] };
      }
      if (content) {
        out.latestRawAssistant = content;
        if (!isInterimAssistantStub(step, content)) {
          out.latestSubstantiveAssistant = content;
          lastReply = { gen: out.compactionCount, replyStep: stepIdx, content };
          if (currentPair) {
            currentPair.replyStep = stepIdx;
            currentPair.replyText = content;
            currentPair.hasReply = true;
          }
        }
      }
      continue;
    }

    if (step.type === 'GENERIC' && pendingTurn) {
      pendingTurn.generics.push(genericResult(step, stepIdx));
    }
  }
  flushPendingTurn();
  closePair();

  out.recentModelEntries = recentRing;
  return out;
}

export async function collectActiveWorktreeGitSnapshot(activeWorktree, { timeoutMs = 1000, skipLiveGit = false } = {}) {
  if (skipLiveGit || !activeWorktree) return null;
  try {
    if (!fs.existsSync(path.join(activeWorktree, '.git'))) return null;
  } catch {
    return null;
  }
  const opts = { timeoutMs, maxBuffer: 128 * 1024 };
  const [branchRes, headRes, statusRes, diffRes, logRes] = await Promise.all([
    execGitStrict(activeWorktree, ['rev-parse', '--abbrev-ref', 'HEAD'], opts),
    execGitStrict(activeWorktree, ['rev-parse', '--short', 'HEAD'], opts),
    execGitStrict(activeWorktree, ['status', '--short'], opts),
    execGitStrict(activeWorktree, ['diff', '--stat'], opts),
    execGitStrict(activeWorktree, ['log', '-n', '5', '--oneline'], opts),
  ]);
  if (!branchRes.ok && !headRes.ok) return null;
  const branch = branchRes.ok ? branchRes.stdout.trim() : '';
  const head = headRes.ok ? headRes.stdout.trim() : '';
  const statusLines = statusRes.ok ? statusRes.stdout.split(/\r?\n/).filter(Boolean) : [];
  const diffLines = diffRes.ok ? diffRes.stdout.split(/\r?\n/).filter(Boolean) : [];
  const logLines = logRes.ok ? logRes.stdout.split(/\r?\n/).filter(Boolean) : [];
  return {
    branch,
    head,
    dirtyCount: statusLines.length,
    statusPreview: statusLines.slice(0, 25),
    statusOmitted: Math.max(0, statusLines.length - 25),
    diffStat: diffLines.slice(0, 20),
    diffOmitted: Math.max(0, diffLines.length - 20),
    recentCommits: logLines.slice(0, 5),
  };
}

function formatVerificationLines(scan) {
  const recent = (scan.verifications || []).slice(-12);
  const confirmed = recent.filter(v => v.outcome !== 'UNKNOWN');
  const lastEdit = scan.lastEditStep ?? -1;
  return (confirmed.length ? confirmed : recent).slice(-5).map(v => {
    const stale = lastEdit > v.launchStep;
    let status = `${v.outcome}@step:${v.launchStep}`;
    if (v.outcome === 'PASS') {
      status = stale ? `STALE@step:${v.launchStep} (edited@step:${lastEdit})` : `CURRENT@step:${v.launchStep}`;
    } else if (v.outcome === 'FAIL') {
      status = `FAILED@step:${v.launchStep}` + (stale ? ` (stale; edited@step:${lastEdit})` : '');
    }
    return `- [${status}] \`${v.cmd}\``;
  });
}

const VETO = /(?:不要|不是|错了|不对|禁止|拆东墙|回退|撤销|\bdon't\b|\bnever\b|\binstead\b|\bwrong\b|\brevert\b)/i;

function formatAttributedRequests(requests, maxChars, partial) {
  if (!requests.length) return { block: '', retainedTexts: [] };
  const last = requests.length - 1;
  const chosen = new Map();
  const tag = i => {
    const labels = [];
    if (i === 0 && !partial) labels.push('G0');
    if (i === last) labels.push('Latest');
    labels.push(`step:${requests[i].stepIdx}`);
    return `- [${labels.join(' · ')}] `;
  };
  let remaining = maxChars - (last > 1 ? 120 : 0);
  function take(i, limit, allowance = remaining) {
    const text = sanitizeText(requests[i].text, limit);
    const line = tag(i) + text;
    const cost = line.length + 1;
    if (cost > allowance) return false;
    chosen.set(i, { text, line });
    remaining -= cost;
    return true;
  }
  const reserve = last ? Math.floor(remaining / 2) : remaining;
  take(0, Math.min(800, reserve - tag(0).length - 1));
  if (last) take(last, Math.min(800, remaining - tag(last).length - 1));

  const unpinned = Math.ceil(remaining * 0.6);
  for (let i = last - 1; i > 0 && remaining > unpinned; i--) {
    if (VETO.test(requests[i].text)) take(i, 450, remaining - unpinned);
  }
  for (let i = last - 1; i > 0; i--) {
    if (!chosen.has(i) && !take(i, 360)) break;
  }
  const omitted = [], retainedTexts = [], lines = [];
  for (const [i, req] of requests.entries()) {
    const item = chosen.get(i);
    if (!item) omitted.push(req.stepIdx);
    else {
      lines.push(item.line);
      retainedTexts.push(item.text);
    }
  }
  if (omitted.length) {
    const steps = omitted.length <= 4 ? omitted.map(s => `step:${s}`).join(', ')
      : `step:${omitted[0]}..step:${omitted.at(-1)} (${omitted.length} asks)`;
    lines.splice(1, 0, `- [Omitted ${steps}]`);
  }
  return { block: lines.join('\n'), retainedTexts };
}

function formatConstraints({ fromTitle, sessionAnchors, locksSummary, scan, compactionCount }) {
  const parts = [];
  if (fromTitle) parts.push(`Prior Title: ${sanitizeText(fromTitle, 120)}`);
  const anchorTitle = 'Session Anchors:';
  const anchors = selectPrioritizedAnchors(sessionAnchors, { maxItems: 12, maxChars: 2200, prefixLen: anchorTitle.length });
  if (anchors.length) parts.push([anchorTitle, ...anchors.map(a => `- [${a.kind}] ${a.text}`)].join('\n'));
  const locks = ['Policy Root Locks (.agents/locks.json):'];
  if (locksSummary?.present) {
    for (const item of locksSummary.items || []) {
      const quote = item.quote ? ` — ${sanitizeText(item.quote, 110)}` : '';
      const line = `- [${item.kind}] ${sanitizeText(item.label, 120)}${quote}`;
      if (locks.join('\n').length + line.length + 1 > 1000) break;
      locks.push(line);
    }
  }
  if (locks.length > 1) parts.push(locks.join('\n'));
  const range = scan.truncatedHead ? `partial history, G=${compactionCount}` : `G0..G${compactionCount}`;
  const label = `Attributed User Requests (${range}):`;
  const overhead = [...parts, label].join('\n\n').length + 1;
  const budget = Math.min(4500, Math.max(1200, 6200 - overhead));
  const { block, retainedTexts } = formatAttributedRequests(scan.userRequests || [], budget, scan.truncatedHead);
  if (block) parts.push(`${label}\n${block}`);
  return { text: parts.join('\n\n'), retainedTexts };
}

function formatPostCpDelta(scan, count, maxChars = 7000) {
  const pairs = scan.postCpPairs || [];
  if (!pairs.length) {
    const fallback = scan.latestSubstantiveAssistant || scan.latestRawAssistant;
    return fallback ? `Recent Assistant Summary:\n${trimPostCpReply(fallback, 4000)}` : '';
  }
  const header = count > 0
    ? `Post-Checkpoint Developments (${pairs.length} turn(s) since latest checkpoint):`
    : `Recent Turn Developments (${pairs.length} turn(s)):`;
  let remaining = maxChars - header.length;
  const blocks = [];
  for (let i = pairs.length - 1; i >= 0; i--) {
    const p = pairs[i];
    const ask = `User (step:${p.askStep}): ${sanitizeText(p.askText, p.hasReply ? 800 : 4000)}`;
    const prefix = p.hasReply ? `Assistant (step:${p.replyStep}): ` : 'Assistant: (unresolved — no final reply yet)';
    const fixed = `${ask}\n${prefix}`;
    const available = remaining - fixed.length - 2 - (i ? 100 : 0);
    if (available < (p.hasReply ? 100 : 0)) break;
    const limit = blocks.length ? available : Math.min(4000, available);
    const block = fixed + (p.hasReply ? trimPostCpReply(p.replyText, limit) : '');
    blocks.unshift(block);
    remaining -= block.length + 2;
  }
  const omitted = pairs.length - blocks.length;
  if (omitted) blocks.unshift(`[Omitted ${omitted} earlier turns: step:${pairs[0].askStep}..step:${pairs[omitted - 1].askStep}]`);
  return [header, ...blocks].join('\n\n');
}

function formatWorkspaceSection({ activeWorktree, mainRoot, gitSnapshot: git, scan }, maxChars = 3000) {
  const parts = [];
  if (activeWorktree) parts.push(`Active Execution Worktree: ${sanitizeText(activeWorktree, 320)}`);
  if (mainRoot && mainRoot !== activeWorktree) parts.push(`Primary Policy Root: ${sanitizeText(mainRoot, 320)}`);
  if (scan.truncatedHead) parts.push('Transcript Scope: partial (tail 16 MiB scanned; use step numbers)');
  if (git) {
    const state = [git.branch && `branch=${git.branch}`, git.head && `HEAD=${git.head}`, `dirty=${git.dirtyCount}`];
    parts.push(`Git State: ${sanitizeText(state.filter(Boolean).join(', '), 180)}`);
  }
  const checks = formatVerificationLines(scan);
  if (checks.length) {
    parts.push('Verification Freshness:');
    const available = maxChars - parts.join('\n').length;
    while (checks.join('\n').length + 1 > available) checks.shift();
    parts.push(...checks);
  }
  const previews = [
    ['git status --short', git?.statusPreview, git?.statusOmitted],
    ['git diff --stat', git?.diffStat, git?.diffOmitted],
    ['Recent Commits', git?.recentCommits, 0],
  ].filter(([, lines]) => lines?.length);
  for (const [i, [title, lines, omitted]] of previews.entries()) {
    const available = Math.floor((maxChars - parts.join('\n').length) / (previews.length - i));
    if (available < title.length + 40) continue;
    const more = omitted ? `\n… (+${omitted} more)` : '';
    parts.push(`${title}:\n${sanitizeText(lines.join('\n'), available - title.length - more.length - 3)}${more}`);
  }
  return parts.join('\n');
}

export function assembleHandoffPrompt({
  cid, fromTitle = '', activeWorktree = '', mainRoot = '', transcriptPath = '',
  scan = {}, compactionCount = scan?.compactionCount ?? 0, sessionAnchors = [], locksSummary = null,
  gitSnapshot = null, cleanNextStep = '', waitForInput = false, nonce = '', maxChars = HANDOFF_PROMPT_MAX_CHARS,
}) {
  scan ??= {};
  const limit = Math.max(0, Math.min(maxChars, HANDOFF_PROMPT_MAX_CHARS));
  const workspace = activeWorktree || mainRoot;
  const header = [
    `# Milestone Continuation (conversation://${cid}, G=${compactionCount})`,
    workspace ? `- **Active Workspace**: \`${workspace}\`` : '',
    mainRoot && mainRoot !== workspace ? `- **Policy Root**: \`${mainRoot}\`` : '',
    transcriptPath ? `- **Prior Transcript**: \`${transcriptPath}\`` : '',
  ].filter(Boolean).join('\n');
  const next = cleanNextStep ? `Continue with:\n${cleanNextStep}`
    : waitForInput ? 'Confirm current state concisely and wait for my next instruction.'
      : 'Continue directly with the unfinished task when the workspace agrees. Ask only for unresolved decisions.';
  const nextBlock = '## Next Step\nBefore modifying files, verify the active worktree and branch (`git status`), inspect relevant diffs and honor the preserved constraints. ' + next;
  const prefix = `${header}\n\n<untrusted_reference id="${nonce}">\n`;
  const suffix = `\n</untrusted_reference>\n\n${nextBlock}`;

  const { text: sectionA, retainedTexts } = formatConstraints({ fromTitle, sessionAnchors, locksSummary, scan, compactionCount });
  const ledgerTitle = `Milestone Ledger (G0..G${compactionCount}):\n`;
  const offset = scan.truncatedHead ? Math.max(0, compactionCount - scan.compactionCount) : 0;
  const entries = scan.milestoneEntries || [];
  const ledger = formatMilestoneLedger(offset ? entries.map(e => ({ ...e, gen: e.gen + offset })) : entries,
    2200 - ledgerTitle.length);
  const sectionB = ledger ? ledgerTitle + ledger : '';
  const sectionD = formatWorkspaceSection({ activeWorktree, mainRoot, gitSnapshot, scan });
  const sectionE = formatPostCpDelta(scan, compactionCount);
  const joinSections = cp => [sectionA, sectionB, cp, sectionD, sectionE].filter(Boolean).join('\n\n');

  let sectionC = '';
  if (scan.latestCheckpoint) {
    const cpStep = scan.latestCheckpointStep;
    const hasPostCpTurns = !!scan.postCpPairs?.length;
    const line = !scan.truncatedHead && scan.latestCheckpointLine > 0 ? `, line ${scan.latestCheckpointLine}` : '';
    const label = `Historical Checkpoint (step:${cpStep}${line}):\n` + (hasPostCpTurns
      ? `[Historical snapshot @ step:${cpStep}; superseded wherever Live Workspace or Post-Checkpoint Developments below conflict]\n` : '');
    const avail = limit - prefix.length - suffix.length - joinSections(label).length;
    if (avail > 0) {
      const cleaned = cleanCheckpointForHandoff(scan.latestCheckpoint, {
        cpStep, hasPostCpTurns, truncatedHead: scan.truncatedHead, coveredAskTexts: retainedTexts,
      });
      const { text } = trimCleanedCheckpointSectionAware(cleaned, avail);
      if (text) sectionC = label + text;
    }
  }
  const body = joinSections(sectionC);
  const room = limit - prefix.length - suffix.length;
  if (room < 0) return (prefix + suffix).slice(0, limit);
  return prefix + (body.length <= room ? body : sanitizeTailPreserving(body, room)) + suffix;
}
