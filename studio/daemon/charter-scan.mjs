import fs from 'node:fs';
import path from 'node:path';
import { redactSensitiveText } from '../../core/shared/redact.mjs';
import { parseTranscriptLine } from '../../core/shared/transcript.mjs';
import { stripHallucinatedSystemTail } from '../shared/eos-leak-guard.mjs';
import { extractPinnedQuantitativeTargets, mergePinnedTargets } from './charter-evidence.mjs';
import { isNoiseUserTurn } from './charter-distill.mjs';
import { sanitizeUntrustedSummaryBlock, unwrapHandoffUserRequestLines } from './handoff-transcript.mjs';

const MAX_HOP_SCAN_BYTES = 2 * 1024 * 1024;

const EDIT_AND_PATH_TOOLS = new Set([
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'read_file',
  'run_command',
]);

const SYNTHETIC_HANDOFF_HEADER_RE =
  /^#\s*(?:Milestone Continuation|Fork\s*&\s*Race Contender Assignment)\b/i;

const SYNTHETIC_SYSTEM_INPUT_RE =
  /^(?:\[(?:Message|board|plan review|MAGA\b|AGY Studio\b)|The following is a <SYSTEM_MESSAGE>)/i;

const STATUS_POLL_NOISE_RE =
  /^(?:\/compact\b|查询进度[。！!？?]*|看下进度[。！!？?]*|看看进度[。！!？?]*|检查进度[。！!？?]*|现在什么进度[？?]*|跑完了吗[？?]*|check\s+(?:progress|status)\.?|status\s*\??)$/i;

export const SHORT_APPROVAL_RE =
  /^(?:好|好的|可以|行|同意|没问题|通过|按推荐(?:的)?(?:方案|方式)?(?:来|做|执行)?|选(?:择)?推荐(?:的)?(?:方案|方式)?|开始(?:吧|落地)?|直接(?:开始|做|合入|落地)|继续|ok|okay|yes|sounds good|approved|lgtm|go ahead|proceed|[1-4]\.\s*(?:同意|可以|选推荐)|选\s*[A-D1-4])\s*[。！!]*$/i;

const GUARDRAIL_CUE_RE =
  /(?:(?<!要)不要|别再|禁止|严禁|不准|切勿|必须|务必|强制|严格对齐|统一用|一律|never\b|do\s+not\b|don['’]t\b|must\s+(?:always|never|not)\b|strictly\b|avoid\b)/i;

const PIVOT_CUE_RE =
  /(?:改为|切成|切换为|换成|放弃|不再|只跑|只看|仅保留|冻结|调整为|instead\s+of|switch\s+to|drop\b|abandon\b|freeze\b|only\s+run)/i;

function stripHandoffPromptToUserFocus(rawReq) {
  const text = String(rawReq || '').trim();
  if (!text) return '';
  if (!SYNTHETIC_HANDOFF_HEADER_RE.test(text)) return text;
  const hdrMatches = [...text.matchAll(/^##\s+Next Instruction\b[^\n]*(?:\n|$)/gim)];
  if (hdrMatches.length === 0) return '';
  const lastHdr = hdrMatches[hdrMatches.length - 1];
  const afterHdr = text.slice((lastHdr.index || 0) + lastHdr[0].length).trim();
  if (
    !afterHdr ||
    /continue directly with the unfinished next step/i.test(afterHdr) ||
    /wait for my next instruction/i.test(afterHdr) ||
    /Summarize the pending options/i.test(afterHdr)
  ) {
    return '';
  }
  return afterHdr
    .replace(/^Verify repository ground truth[^\n]*\n?/i, '')
    .trim();
}

function summarizeAssistantProposalAnchor(assistantText, maxLen = 220) {
  const raw = String(assistantText || '').trim();
  if (!raw) return '';
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*[-*#>+]+\s*/, '').trim())
    .filter(Boolean);
  if (lines.length === 0) return '';

  // Prefer option / decision lines near the end of the assistant reply
  const decisionLines = lines.filter((l) =>
    /(?:方案|选项|Option|Wave|推荐|1\.|2\.|3\.|是否|确认|拍板|\?|？)/i.test(l)
  );
  const picked = (decisionLines.length > 0 ? decisionLines.slice(-3) : lines.slice(-2)).join(' / ');
  const cleaned = redactSensitiveText(picked).replace(/\s+/g, ' ').trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function extractTopicKeyFromVerdict(text) {
  const s = String(text || '');
  const kvMatch = s.match(/\b([A-Za-z][A-Za-z0-9_]{1,31})\s*[:=]\s*([^\s,，。；;]+)/);
  if (kvMatch) return `kv:${kvMatch[1].toLowerCase()}`;
  return '';
}

function extractKeyValueAssertions(text) {
  const out = [];
  const src = String(text || '');
  if (!src || SYNTHETIC_HANDOFF_HEADER_RE.test(src)) return out;

  // Explicit KEY=VALUE tokens (e.g., PORT=8080, PID=48291, MODE=strict)
  const kvRe = /\b([A-Za-z][A-Za-z0-9_]{1,31})\s*=\s*([A-Za-z0-9._/-]{1,48})\b/g;
  let m;
  while ((m = kvRe.exec(src)) !== null) {
    const key = m[1];
    const value = m[2];
    if (/^(?:https?|file|conversation|id|step|line)$/i.test(key)) continue;
    out.push({ kind: 'kv', key, value, quote: src.slice(0, 140) });
  }

  return out;
}

function parseCoalescedJsonlSteps(lines) {
  const steps = [];
  const userSlotByStepIdx = new Map();
  for (const line of lines) {
    const step = parseTranscriptLine(line);
    if (!step) continue;
    if (step.type === 'USER_INPUT' && Number.isInteger(step.step_index) && step.step_index >= 0) {
      const prevSlot = userSlotByStepIdx.get(step.step_index);
      if (prevSlot !== undefined) {
        steps[prevSlot] = step;
        continue;
      }
      userSlotByStepIdx.set(step.step_index, steps.length);
    }
    steps.push(step);
  }
  return steps;
}

export function scanHopTranscriptSignals(cid, transcriptPath, { startOffset = 0, isRootHop = false } = {}) {
  const result = {
    nextOffset: startOffset,
    fileSize: 0,
    hopFirstGoal: '',
    decisions: [],
    guardrails: [],
    pinnedTargets: [],
    kvAssertions: [],
    observedPaths: [],
    lastSubstantiveUser: null,
    lastSubstantiveAssistant: null,
    lastStepIdx: 0,
  };
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return result;

  let st;
  try {
    st = fs.statSync(transcriptPath);
  } catch {
    return result;
  }
  if (!st.isFile() || st.size <= 0) return result;
  result.fileSize = st.size;

  const fd = fs.openSync(transcriptPath, 'r');
  try {
    // 1. Root goal scan from head when on Hop 0 and not yet captured
    if (isRootHop) {
      const headLen = Math.min(st.size, 96 * 1024);
      const headBuf = Buffer.allocUnsafe(headLen);
      const nHead = fs.readSync(fd, headBuf, 0, headLen, 0);
      if (nHead > 0) {
        const headStr = headBuf.subarray(0, nHead).toString('utf8');
        const headLines = headStr.split(/\r?\n/).filter(Boolean);
        for (const step of parseCoalescedJsonlSteps(headLines)) {
          if ((step?.source === 'USER_EXPLICIT' || step?.source === 'USER') && step?.type === 'USER_INPUT') {
            const rawLines = unwrapHandoffUserRequestLines(step.content);
            if (!rawLines || STATUS_POLL_NOISE_RE.test(rawLines) || SYNTHETIC_SYSTEM_INPUT_RE.test(rawLines)) continue;
            const unwrapped = stripHandoffPromptToUserFocus(rawLines).replace(/\s+/g, ' ').trim();
            if (unwrapped) {
              result.hopFirstGoal = sanitizeUntrustedSummaryBlock(redactSensitiveText(unwrapped), 900);
              break;
            }
          }
        }
      }
    }

    // 2. Bounded incremental or tail scan (never reads `thinking` / `rawThinking` — Invariant I12)
    let readStart = Number(startOffset) >= 0 && startOffset <= st.size ? startOffset : 0;
    let partialFirstLine = false;
    if (st.size - readStart > MAX_HOP_SCAN_BYTES) {
      readStart = st.size - MAX_HOP_SCAN_BYTES;
      partialFirstLine = true;
    }
    const readLen = st.size - readStart;
    if (readLen <= 0) {
      result.nextOffset = st.size;
      return result;
    }

    const buf = Buffer.allocUnsafe(readLen);
    const bytesRead = fs.readSync(fd, buf, 0, readLen, readStart);
    if (bytesRead <= 0) return result;
    const slice = buf.subarray(0, bytesRead);
    const lastNl = slice.lastIndexOf(0x0a);
    if (lastNl === -1) return result;

    let startIdx = 0;
    if (partialFirstLine) {
      const firstNl = slice.indexOf(0x0a);
      if (firstNl === -1 || firstNl >= lastNl) {
        result.nextOffset = readStart + lastNl + 1;
        return result;
      }
      startIdx = firstNl + 1;
    }

    result.nextOffset = readStart + lastNl + 1;
    const lines = slice.subarray(startIdx, lastNl + 1).toString('utf8').split(/\r?\n/).filter(Boolean);

    let prevAssistantContent = '';
    for (const step of parseCoalescedJsonlSteps(lines)) {
      const stepIdx = Number(step.step_index) || 0;
      if (stepIdx > result.lastStepIdx) result.lastStepIdx = stepIdx;

      if (step.source === 'MODEL' && step.type === 'PLANNER_RESPONSE') {
        const rawContent = typeof step.content === 'string' ? step.content : '';
        const content = rawContent ? stripHallucinatedSystemTail(rawContent).trim() : '';
        if (content) {
          prevAssistantContent = content;
          result.lastSubstantiveAssistant = {
            stepIdx,
            text: content,
          };
        }
        if (Array.isArray(step.tool_calls)) {
          for (const tc of step.tool_calls) {
            if (!tc || !EDIT_AND_PATH_TOOLS.has(tc.name)) continue;
            const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
            const p = args.Path || args.TargetFile || args.path || args.Cwd || args.cwd || '';
            if (typeof p === 'string' && path.isAbsolute(p)) {
              result.observedPaths.push(p);
            } else if (tc.name === 'run_command') {
              const cmd = String(args.CommandLine || args.command || '');
              const cdMatch = cmd.match(/(?:^|\s)cd\s+["']?(\/[^"'\s;&|]+)/);
              if (cdMatch && cdMatch[1]) result.observedPaths.push(cdMatch[1]);
            }
          }
        }
        continue;
      }

      if ((step.source === 'USER_EXPLICIT' || step.source === 'USER') && step.type === 'USER_INPUT') {
        const rawLines = unwrapHandoffUserRequestLines(step.content);
        if (!rawLines || STATUS_POLL_NOISE_RE.test(rawLines) || SYNTHETIC_SYSTEM_INPUT_RE.test(rawLines)) continue;
        const cleanReq = stripHandoffPromptToUserFocus(rawLines).replace(/\s+/g, ' ').trim();
        if (!cleanReq || STATUS_POLL_NOISE_RE.test(cleanReq)) continue;

        const redactedVerdict = sanitizeUntrustedSummaryBlock(redactSensitiveText(cleanReq), 420);
        if (!redactedVerdict) continue;

        result.lastSubstantiveUser = {
          stepIdx,
          text: redactedVerdict,
        };

        // Filter polling/continue nudges from entering durable Charter decisions/milestones
        if (isNoiseUserTurn(cleanReq)) {
          continue;
        }

        const needsAnchor =
          SHORT_APPROVAL_RE.test(cleanReq) ||
          cleanReq.length <= 36 ||
          /^(?:\d+\.\s*[^\n]{1,24}\s*)+$/.test(cleanReq);
        const proposalAnchor =
          needsAnchor && prevAssistantContent ? summarizeAssistantProposalAnchor(prevAssistantContent, 200) : '';

        const topicKey = extractTopicKeyFromVerdict(cleanReq);
        const isPivot = PIVOT_CUE_RE.test(cleanReq);
        result.decisions.push({
          hopCid: cid,
          stepIdx,
          proposalAnchor,
          userVerdict: redactedVerdict,
          topicKey,
          isPivot,
          supersededBy: '',
        });

        if (GUARDRAIL_CUE_RE.test(cleanReq)) {
          result.guardrails.push({
            hopCid: cid,
            stepIdx,
            rule: sanitizeUntrustedSummaryBlock(redactSensitiveText(cleanReq), 280),
          });
        }

        const kvs = extractKeyValueAssertions(cleanReq);
        for (const kv of kvs) {
          result.kvAssertions.push({ ...kv, hopCid: cid, stepIdx });
        }

        if (step.source === 'USER_EXPLICIT') {
          const targets = extractPinnedQuantitativeTargets([
            {
              source: step.source,
              type: step.type,
              content: step.content,
              stepIdx,
              hopCid: cid,
              ts: step.created_at ? Date.parse(step.created_at) || 0 : 0,
            },
          ]);
          if (targets.length > 0) {
            result.pinnedTargets = mergePinnedTargets(result.pinnedTargets, targets);
          }
        }
      }
    }
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
  }
  return result;
}
