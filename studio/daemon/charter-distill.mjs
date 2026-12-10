/**
 * Local Deterministic Trajectory Distillation & Clean Fallback Engine (`studio/daemon/charter-distill.mjs`).
 *
 * Acyclic leaf imported by `lineage-charter.mjs`:
 * - Collects structured cross-hop evidence (`CHECKPOINT` sections, latest `update_steps`,
 *   noise-filtered `USER_INPUT` directives, table-stripped assistant conclusions, and brain `.md` titles)
 *   without ever inspecting `thinking` / `rawThinking` / `thought` (Invariant I12).
 * - Filters out status-polling / continue nudges (`进度如何了`, `汇报进度`, `继续推进`, `/compact`, etc.).
 * - Builds clean deterministic `goal`, `currentState`, and staged `milestones` locally with zero
 *   external network egress.
 */
import { parseTranscriptLine, readTranscriptTailSync, transcriptPaths } from '../../core/shared/transcript.mjs';
import { redactSensitiveText } from '../../core/shared/redact.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  CHARTER_ID_PREFIXES,
  sha1Short,
} from '../../core/shared/anchor-paths.mjs';
import {
  sanitizeUntrustedSummaryBlock,
  unwrapHandoffUserRequestLines,
} from './handoff-transcript.mjs';

export const CHARTER_DISTILL_VERSION = 3;
export { CHARTER_ID_PREFIXES };

const MAX_TAIL_BYTES = 1536 * 1024;
const MAX_HEAD_BYTES = 64 * 1024;

const VALID_MILESTONE_STATUSES = new Set(['done', 'active', 'pending']);

const SYNTHETIC_HEADER_RE =
  /^(?:#\s*(?:Milestone Continuation|Fork\s*&\s*Race Contender Assignment)\b|\[(?:Message|board|plan review|MAGA\b|AGY Studio\b)|The following is a <SYSTEM_MESSAGE>)/i;

const SLASH_COMMAND_RE = /^\/[a-z0-9_-]+(?:\s+.*)?$/i;

const STATUS_POLL_PHRASE_RE =
  /^(?:进度如何(?:了)?|汇报(?:一下)?进度|看下进度|看看进度|检查进度|查询进度|查下进度|现在什么进度|目前什么进度|什么进度了|到哪一步了|跑完了吗|训完了吗|下完了吗|完事了吗|怎么样了|状态如何|check\s+(?:progress|status)|what['’]s the status|any update|status)\s*[。！!？?]*$/i;

const CONTINUE_NUDGE_RE =
  /^(?:好[的]?|行|可以|嗯|同意|通过|没问题|按推荐(?:的)?(?:方案|方式)?(?:来|做|执行)?|选(?:择)?推荐(?:的)?(?:方案|方式)?|继续(?:推进|执行|做|吧|下一步)?|开始(?:吧|做|执行|落地)?|go\s+ahead|proceed|continue|keep\s+going|yes|ok|okay|sounds\s+good|lgtm|approved|[1-4]\.?\s*(?:同意|继续|确认|可以|选推荐))\s*[。！!]*$/i;

export function isNoiseUserTurn(rawText) {
  const s = String(rawText || '').replace(/\s+/g, ' ').trim();
  if (!s) return true;
  if (SYNTHETIC_HEADER_RE.test(s)) return true;
  if (SLASH_COMMAND_RE.test(s)) return true;
  if (STATUS_POLL_PHRASE_RE.test(s)) return true;
  if (CONTINUE_NUDGE_RE.test(s)) return true;
  if (s.length < 3 && !/[A-Za-z0-9\u4e00-\u9fff]{2}/.test(s)) return true;
  return false;
}

export function truncateAtNaturalBoundary(rawText, maxLen = 120) {
  const s = String(rawText || '').trim();
  if (!s || s.length <= maxLen) return s;
  const slice = s.slice(0, maxLen - 1);
  const boundaryRe = /[。！？!?.；;，,\s]/g;
  let lastBreak = -1;
  let m;
  while ((m = boundaryRe.exec(slice)) !== null) {
    lastBreak = m.index;
  }
  const cleanCut = lastBreak >= Math.floor(maxLen * 0.62) ? slice.slice(0, lastBreak).trimEnd() : slice.trimEnd();
  return `${cleanCut}…`;
}

function cleanDanglingMarkdown(rawText) {
  const src = String(rawText || '').trim();
  if (!src) return '';
  const hasEllipsis = src.endsWith('…');
  let body = hasEllipsis ? src.slice(0, -1).trimEnd() : src;
  // Strip trailing colons (`:`, `：`) and orphaned `**` so truncated/label bullets never leave `**:`
  body = body.replace(/[:：]+\s*$/, '').trimEnd();
  while ((body.match(/\*\*/g) || []).length % 2 === 1) {
    const idx = body.lastIndexOf('**');
    if (idx === -1) break;
    body = (body.slice(0, idx) + body.slice(idx + 2)).replace(/\s{2,}/g, ' ').trimEnd();
  }
  body = body.replace(/[:：]+\s*$/, '').trimEnd();
  // Repair odd unpaired inline-code backticks introduced by raw input or length truncation
  if ((body.match(/`/g) || []).length % 2 === 1) {
    const tickIdx = body.lastIndexOf('`');
    if (tickIdx !== -1) {
      body = (body.slice(0, tickIdx) + body.slice(tickIdx + 1)).replace(/\s{2,}/g, ' ').trimEnd();
    }
    body = body.replace(/[:：]+\s*$/, '').trimEnd();
  }
  if (!body) return '';
  return hasEllipsis ? `${body}…` : body;
}

export function cleanCharterSnippet(rawText, maxLen = 180, { stripUuid = false } = {}) {
  let s = String(rawText || '');
  // Remove fenced code blocks, unclosed fences, markdown table rows/rules, and leading patrol timestamps
  s = s
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/```[\s\S]*$/g, ' ')
    .replace(/^\s*\|.*\|\s*$/gm, ' ')
    .replace(/^\s*[:|-\s]{4,}\s*$/gm, ' ')
    .replace(/`?\b\d{1,2}:\d{2}(?::\d{2})?\s*(?:CST|UTC|PST|EST)\b`?/gi, ' ');
  if (stripUuid) {
    s = s.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '[chat]');
  }
  s = sanitizeUntrustedSummaryBlock(redactSensitiveText(s), Math.max(maxLen * 2, 320))
    .replace(/\r?\n+/g, ' ')
    .replace(/^\s*(?:[-•](?=\s+(?!\d))|[*+](?=\s)|>(?![=\d]|\s*\d))\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
  // Unwrap leading bold prefix labels (e.g. `**Title**: details` or `**Title**`) before truncation
  s = s.replace(/^\*\*([^*\n]+?)\*\*(\s*[:：]\s*|\s*$)/, '$1$2').trim();
  s = cleanDanglingMarkdown(s);
  return cleanDanglingMarkdown(truncateAtNaturalBoundary(s, maxLen));
}

function stripHandoffPromptFocus(rawReq) {
  const text = String(rawReq || '').trim();
  if (!text) return '';
  if (!SYNTHETIC_HEADER_RE.test(text)) return text;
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
  return afterHdr.replace(/^Verify repository ground truth[^\n]*\n?/i, '').trim();
}

export function parseCheckpointSections(rawCheckpoint) {
  const src = String(rawCheckpoint || '').trim();
  if (!src) return { overview: '', doneBullets: [], nextBullets: [], constraintBullets: [] };

  const withoutCode = src.replace(/```[\s\S]*?```/g, '\n');
  const sections = withoutCode.split(/(?=^#{1,3}\s+)/m).map((s) => s.trim()).filter(Boolean);

  let overview = '';
  const doneBullets = [];
  const nextBullets = [];
  const constraintBullets = [];

  const extractBullets = (block, limit = 6) => {
    const out = [];
    const lines = block.split(/\r?\n/).slice(1);
    for (const rawLine of lines) {
      const t = rawLine.trim();
      if (!t || /^\|.*\|$/.test(t) || /^[:|-\s]{4,}$/.test(t)) continue;
      if (!/^(?:[-*•]|\d+[.)])\s+/.test(t)) continue;
      const cleaned = cleanCharterSnippet(t.replace(/^(?:[-*•]|\d+[.)])\s+/, ''), 140, { stripUuid: true });
      if (cleaned && cleaned.length >= 6) out.push(cleaned);
      if (out.length >= limit) break;
    }
    return out;
  };

  for (const sec of sections) {
    const firstLine = (sec.split(/\r?\n/, 1)[0] || '').replace(/^#{1,3}\s+/, '').trim();
    if (/task\s*overview|goal|core\s*request|summary/i.test(firstLine)) {
      const body = sec.split(/\r?\n/).slice(1).join(' ');
      const cleaned = cleanCharterSnippet(body, 220, { stripUuid: true });
      if (cleaned && !overview) overview = cleaned;
      const bullets = extractBullets(sec, 3);
      for (const b of bullets) {
        if (!overview) overview = b;
      }
    } else if (/done|progress|completed|resolved|findings/i.test(firstLine)) {
      doneBullets.push(...extractBullets(sec, 6));
    } else if (/next\s*steps?|active\s*context|todo|open\s*questions/i.test(firstLine)) {
      nextBullets.push(...extractBullets(sec, 5));
    } else if (/commitments|constraints|guardrails|rules|invariants/i.test(firstLine)) {
      constraintBullets.push(...extractBullets(sec, 4));
    }
  }

  return {
    overview,
    doneBullets: doneBullets.slice(0, 6),
    nextBullets: nextBullets.slice(0, 5),
    constraintBullets: constraintBullets.slice(0, 4),
  };
}

function readBoundedSteps(transcriptPath) {
  const headSteps = [];
  let fd;
  try {
    const stat = fs.statSync(transcriptPath);
    if (stat.isFile() && stat.size > MAX_TAIL_BYTES) {
      fd = fs.openSync(transcriptPath, 'r');
      const buffer = Buffer.alloc(Math.min(stat.size, MAX_HEAD_BYTES));
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
      const end = buffer.subarray(0, bytesRead).lastIndexOf(10);
      if (end >= 0) headSteps.push(...buffer.toString('utf8', 0, end).split('\n').map(parseTranscriptLine).filter(Boolean));
    }
  } catch {
    // Keep the bounded tail available if the head read failed.
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
  return headSteps.concat(readTranscriptTailSync(transcriptPath, { maxBytes: MAX_TAIL_BYTES }));
}

function scanHopDistillEvidence(hopNode, brainDir) {
  const cid = hopNode.cid;
  const tfPath = transcriptPaths(cid, { brainDir })?.full;

  let latestCheckpointRaw = '';
  let latestSteps = [];
  const userTurns = [];
  const seenUserText = new Set();
  let lastAssistantRaw = '';

  const parsedSteps = [];
  const userSlotByStepIdx = new Map();
  for (const step of readBoundedSteps(tfPath)) {
    if (step.type === 'USER_INPUT' && Number.isInteger(step.step_index) && step.step_index >= 0) {
      const prevSlot = userSlotByStepIdx.get(step.step_index);
      if (prevSlot !== undefined) {
        parsedSteps[prevSlot] = step;
        continue;
      }
      userSlotByStepIdx.set(step.step_index, parsedSteps.length);
    }
    parsedSteps.push(step);
  }

  for (const step of parsedSteps) {

    if (step.type === 'CHECKPOINT' && typeof step.content === 'string' && step.content.trim()) {
      latestCheckpointRaw = step.content;
      continue;
    }

    if (step.source === 'MODEL' && step.type === 'PLANNER_RESPONSE') {
      // Invariant I12: never access `thinking`, `rawThinking`, or `thought`
      if (typeof step.content === 'string' && step.content.trim()) {
        lastAssistantRaw = step.content.trim();
      }
      if (Array.isArray(step.tool_calls)) {
        for (const tc of step.tool_calls) {
          if (!tc || tc.name !== 'update_steps') continue;
          let args = tc.args;
          if (typeof args === 'string') {
            try {
              args = JSON.parse(args);
            } catch {
              args = null;
            }
          }
          if (args && Array.isArray(args.steps) && args.steps.length > 0) {
            latestSteps = args.steps
              .filter((s) => s && typeof s.title === 'string' && s.title.trim())
              .slice(-10)
              .map((s) => ({
                title: cleanCharterSnippet(s.title, 100),
                status: s.status === 'done' || s.status === 'in_progress' ? s.status : 'pending',
              }))
              .filter((s) => s.title);
          }
        }
      }
      continue;
    }

    if ((step.source === 'USER_EXPLICIT' || step.source === 'USER') && step.type === 'USER_INPUT') {
      const rawLines = unwrapHandoffUserRequestLines(step.content);
      if (!rawLines) continue;
      const unwrapped = stripHandoffPromptFocus(rawLines).replace(/\s+/g, ' ').trim();
      if (!unwrapped || isNoiseUserTurn(unwrapped)) continue;
      const cleaned = cleanCharterSnippet(unwrapped, hopNode.hopIndex === 0 && userTurns.length === 0 ? 360 : 220, {
        stripUuid: true,
      });
      if (!cleaned || isNoiseUserTurn(cleaned)) continue;
      const dedupKey = cleaned.toLowerCase();
      if (seenUserText.has(dedupKey)) continue;
      seenUserText.add(dedupKey);
      userTurns.push({
        stepIdx: Number(step.step_index) || 0,
        text: cleaned,
      });
    }
  }

  // Keep Hop-0 Turn 1 (first item) + up to 3 most recent substantive directives per hop
  const compactUsers =
    userTurns.length <= 4 ? userTurns : [userTurns[0], ...userTurns.slice(-3)];

  // Brain `.md` artifact headings
  const artifacts = [];
  const convBrainDir = path.join(brainDir, cid);
  try {
    const ents = fs.readdirSync(convBrainDir, { withFileTypes: true });
    for (const ent of ents) {
      if (!ent.isFile() || !ent.name.endsWith('.md') || ent.name.startsWith('.')) continue;
      const fullPath = path.join(convBrainDir, ent.name);
      let heading = '';
      try {
        const fd = fs.openSync(fullPath, 'r');
        try {
          const buf = Buffer.allocUnsafe(768);
          const n = fs.readSync(fd, buf, 0, 768, 0);
          const firstHeading = buf
            .subarray(0, n)
            .toString('utf8')
            .split(/\r?\n/)
            .find((l) => /^#\s+\S/.test(l.trim()));
          if (firstHeading) {
            heading = cleanCharterSnippet(firstHeading.replace(/^#+\s*/, ''), 90);
          }
        } finally {
          fs.closeSync(fd);
        }
      } catch {}
      artifacts.push({ name: ent.name, ...(heading ? { heading } : {}) });
      if (artifacts.length >= 4) break;
    }
  } catch {}

  const checkpoint = parseCheckpointSections(latestCheckpointRaw);
  const assistantTail = cleanCharterSnippet(lastAssistantRaw, 280, { stripUuid: true });

  return {
    hop: `H${hopNode.hopIndex}`,
    hopIndex: hopNode.hopIndex,
    cid: cid.slice(0, 8),
    fullCid: cid,
    title: cleanCharterSnippet(hopNode.title || '', 100),
    isCurrent: Boolean(hopNode.isCurrent),
    checkpoint,
    latestSteps,
    userTurns: compactUsers.map((u) => u.text),
    totalUserTurns: userTurns.length,
    assistantTail,
    artifacts,
  };
}

export function collectChainDistillEvidence(
  hopNodes = [],
  paths = {},
  { cachedDigests = {}, deterministicSignals = null } = {}
) {
  const list = Array.isArray(hopNodes) ? hopNodes : [];
  const hops = [];
  const updatedDigests = {};
  let cjkChars = 0;
  let totalChars = 0;

  for (let i = 0; i < list.length; i += 1) {
    const node = list[i];
    if (!node?.cid || !paths?.brainDir) continue;
    const isSealedAncestor = Number(node.hopIndex) < list.length - 1;
    const tfPath = transcriptPaths(node.cid, { brainDir: paths.brainDir })?.full;
    let curSize = -1;
    try {
      const st = fs.statSync(tfPath, { throwIfNoEntry: false });
      if (st && st.isFile()) curSize = st.size;
    } catch {
      curSize = -1;
    }

    let h = null;
    const cached = isSealedAncestor ? cachedDigests?.[node.cid] : null;
    if (isSealedAncestor && curSize >= 0 && cached && cached.size === curSize && cached.evidence) {
      h = {
        ...cached.evidence,
        hop: `H${node.hopIndex}`,
        hopIndex: node.hopIndex,
        cid: node.cid.slice(0, 8),
        fullCid: cached.evidence.fullCid || node.cid,
        title: cleanCharterSnippet(node.title || cached.evidence.title || '', 100),
        isCurrent: Boolean(node.isCurrent),
      };
    } else {
      h = scanHopDistillEvidence(node, paths.brainDir);
      if (isSealedAncestor && curSize >= 0) {
        updatedDigests[node.cid] = { size: curSize, evidence: h };
      }
    }

    hops.push(h);
    const sample = [h.title, ...(h.userTurns || []), h.assistantTail].join(' ');
    totalChars += sample.length;
    const m = sample.match(/[\u4e00-\u9fff]/g);
    if (m) cjkChars += m.length;
  }

  const primaryLang = cjkChars >= 8 || (totalChars > 0 && cjkChars / totalChars >= 0.12) ? 'zh' : 'en';
  // Structural digest only: excludes volatile streaming assistantTail, latestSteps, title, and userTurns
  const pinnedTargetKeys = Array.isArray(deterministicSignals?.pinnedTargetKeys)
    ? deterministicSignals.pinnedTargetKeys
    : [];
  const digest = {
    v: CHARTER_DISTILL_VERSION,
    hopCids: hops.map((h) => h.fullCid || h.cid),
    checkpoints: hops.map((h) => ({ hop: h.hop, cp: h.checkpoint, art: h.artifacts })),
    decisions: Array.isArray(deterministicSignals?.decisionKeys) ? deterministicSignals.decisionKeys : [],
    guardrails: Array.isArray(deterministicSignals?.guardrailKeys) ? deterministicSignals.guardrailKeys : [],
    ...(pinnedTargetKeys.length > 0 ? { pinnedTargets: pinnedTargetKeys } : {}),
  };
  const evidenceHash = crypto.createHash('sha1').update(JSON.stringify(digest)).digest('hex').slice(0, 16);
  const tipHopIndex = Math.max(0, hops.length - 1);
  const tipHop = hops[hops.length - 1] || null;
  const tipUserTurnCount = Number(tipHop?.totalUserTurns ?? tipHop?.userTurns?.length ?? 0) || 0;

  return {
    version: CHARTER_DISTILL_VERSION,
    primaryLang,
    evidenceHash,
    hopCount: hops.length,
    tipHopIndex,
    tipUserTurnCount,
    updatedDigests,
    hops,
  };
}

export function cleanHopTitleForMilestone(title) {
  return cleanCharterSnippet(
    String(title || '').replace(/\s*[·•]\s*续\d*\s*$/g, '').replace(/\s*continuation\s*#?\d*$/i, ''),
    90,
    { stripUuid: true }
  );
}

export function buildCleanFallbackCharter({
  hopNodes = [],
  evidence = null,
  rootUserGoal = '',
  dismissedSet = new Set(),
} = {}) {
  const tailIdx = Math.max(0, hopNodes.length - 1);
  const hops = Array.isArray(evidence?.hops) ? evidence.hops : [];
  const rawGoal = cleanCharterSnippet(rootUserGoal || hops[0]?.userTurns?.[0] || hops[0]?.checkpoint?.overview || '', 160, {
    stripUuid: true,
  });

  const milestones = [];
  const seenText = new Set();
  const pushMs = ({ id, stage, text, status, hopIndex, source = 'auto' }) => {
    const clean = cleanCharterSnippet(text, 100, { stripUuid: true });
    if (!clean || isNoiseUserTurn(clean) || dismissedSet.has(id)) return;
    const norm = clean.toLowerCase();
    if (seenText.has(norm)) return;
    seenText.add(norm);
    milestones.push({
      id,
      stage: stage || `H${hopIndex}`,
      text: clean,
      status: VALID_MILESTONE_STATUSES.has(status) ? status : 'pending',
      hopIndex,
      source,
      updatedAtMs: 0,
    });
  };

  for (const h of hops) {
    const isTail = h.hopIndex === tailIdx;
    const stage = h.hop || `H${h.hopIndex}`;

    if (isTail && Array.isArray(h.latestSteps) && h.latestSteps.length > 0) {
      for (const s of h.latestSteps.slice(-5)) {
        const mappedStatus = s.status === 'done' ? 'done' : s.status === 'in_progress' ? 'active' : 'pending';
        pushMs({
          id: `fb:step:${h.hopIndex}:${sha1Short(s.title)}`,
          stage,
          text: s.title,
          status: mappedStatus,
          hopIndex: h.hopIndex,
        });
      }
      continue;
    }

    const cp = h.checkpoint || {};
    const cpDone = Array.isArray(cp.doneBullets) ? cp.doneBullets : [];
    const cpNext = Array.isArray(cp.nextBullets) ? cp.nextBullets : [];
    if (cpDone.length > 0 || (isTail && cpNext.length > 0)) {
      for (const b of cpDone.slice(0, 2)) {
        pushMs({
          id: `fb:cp:${h.cid}:${sha1Short(b)}`,
          stage,
          text: b,
          status: 'done',
          hopIndex: h.hopIndex,
        });
      }
      if (isTail && cpNext.length > 0) {
        pushMs({
          id: `fb:next:${h.cid}:${sha1Short(cpNext[0])}`,
          stage: 'Next',
          text: cpNext[0],
          status: 'active',
          hopIndex: h.hopIndex,
        });
      }
      continue;
    }

    // Fallback to single cleanest substantive directive or cleaned hop title (NEVER concat `proposal -> user`)
    const pickedUser = h.userTurns?.find((u) => !isNoiseUserTurn(u) && u.length >= 10) || '';
    const hopFallback = pickedUser || cleanHopTitleForMilestone(h.title);
    if (hopFallback) {
      pushMs({
        id: `fb:hop:${h.hopIndex}:${sha1Short(hopFallback)}`,
        stage,
        text: hopFallback,
        status: isTail ? 'active' : 'done',
        hopIndex: h.hopIndex,
      });
    }
  }

  const tailHop = hops[hops.length - 1] || null;
  const inProgressStep = tailHop?.latestSteps?.find((s) => s.status === 'in_progress') || null;
  const liveActiveStepText = inProgressStep?.title
    ? cleanCharterSnippet(inProgressStep.title, 110, { stripUuid: true })
    : '';
  const activeStep = inProgressStep || tailHop?.checkpoint?.nextBullets?.[0] || '';
  const currentState = cleanCharterSnippet(
    (typeof activeStep === 'string' ? activeStep : activeStep?.title) || tailHop?.assistantTail || '',
    110,
    { stripUuid: true }
  );

  return {
    goal: rawGoal,
    currentState,
    liveActiveStepText,
    milestones: milestones.slice(0, Math.max(8, hops.length + 4)),
  };
}

export function sanitizeDistilledCharterPayload(
  rawParsed,
  {
    evidenceHash = '',
    hopCount = 1,
    tipHopIndex = Math.max(0, hopCount - 1),
    tipUserTurnCount = 0,
    prevDerived = null,
    isTipOnly = undefined,
    forceFullSealedRebuild = false,
    now = Date.now(),
  } = {}
) {
  if (!rawParsed || typeof rawParsed !== 'object') return null;

  const resolvedTipHopIndex = Math.max(
    0,
    Number.isFinite(Number(tipHopIndex)) ? Number(tipHopIndex) : Math.max(0, hopCount - 1)
  );
  const useTipOnly =
    isTipOnly !== undefined
      ? Boolean(isTipOnly)
      : Boolean(
          prevDerived?.distillVersion === CHARTER_DISTILL_VERSION &&
            resolvedTipHopIndex >= 1 &&
            prevDerived.sealedUpToHop === resolvedTipHopIndex - 1 &&
            Array.isArray(prevDerived.sealedMilestones) &&
            !forceFullSealedRebuild
        );

  const parsedGoal = cleanCharterSnippet(rawParsed.goal || '', 110, { stripUuid: true });
  const goal =
    parsedGoal || (useTipOnly ? cleanCharterSnippet(prevDerived?.goal || '', 110, { stripUuid: true }) : '');
  const currentState = cleanCharterSnippet(rawParsed.currentState || '', 120, { stripUuid: true });

  const parseMilestoneItem = (item, list, seenSet) => {
    if (!item || typeof item !== 'object') return;
    const title = cleanCharterSnippet(item.title || item.text || '', 96, { stripUuid: true });
    if (!title || isNoiseUserTurn(title)) return;
    const norm = title.toLowerCase();
    if (seenSet.has(norm)) return;
    seenSet.add(norm);

    const rawStage = String(item.stage || '').trim();
    const stageMatch = rawStage.match(/^H(\d+)$/i);
    const hopIdx = stageMatch
      ? Math.max(0, Math.min(Math.max(0, hopCount - 1), Number.parseInt(stageMatch[1], 10)))
      : Math.max(0, hopCount - 1);
    const stage = stageMatch
      ? `H${hopIdx}`
      : /^(?:next|下一步|待办)$/i.test(rawStage)
        ? rawStage
        : `H${hopIdx}`;

    const rawStatus = String(item.status || '').trim().toLowerCase();
    const status = VALID_MILESTONE_STATUSES.has(rawStatus) ? rawStatus : 'pending';
    list.push({
      id: `${CHARTER_ID_PREFIXES.distilledMilestone}${stage}:${sha1Short(title)}`,
      stage,
      text: title,
      status,
      hopIndex: hopIdx,
      source: 'distilled',
      updatedAtMs: 0,
    });
  };

  let sealedMilestones = [];
  let milestones = [];
  if (useTipOnly) {
    sealedMilestones = prevDerived.sealedMilestones.map((m) => ({ ...m }));
    const seenMs = new Set(sealedMilestones.map((m) => String(m.text || '').toLowerCase()).filter(Boolean));
    const tipParsed = [];
    for (const item of Array.isArray(rawParsed.milestones) ? rawParsed.milestones : []) {
      parseMilestoneItem(item, tipParsed, seenMs);
    }
    const tipMilestones = tipParsed.filter((m) => m.hopIndex >= resolvedTipHopIndex).slice(0, 6);
    milestones = [...sealedMilestones, ...tipMilestones];
  } else {
    const fullCap = Math.max(12, hopCount + 4);
    const seenMs = new Set();
    const fullParsed = [];
    for (const item of Array.isArray(rawParsed.milestones) ? rawParsed.milestones : []) {
      parseMilestoneItem(item, fullParsed, seenMs);
      if (fullParsed.length >= fullCap) break;
    }
    sealedMilestones = fullParsed.filter((m) => m.hopIndex < resolvedTipHopIndex);
    const tipMilestones = fullParsed.filter((m) => m.hopIndex >= resolvedTipHopIndex).slice(0, 6);
    milestones = [...sealedMilestones, ...tipMilestones];
  }

  const guardrails = [];
  const seenGrd = new Set();
  for (const g of Array.isArray(rawParsed.guardrails) ? rawParsed.guardrails : []) {
    const clean = cleanCharterSnippet(g, 110, { stripUuid: true });
    if (!clean) continue;
    const norm = clean.toLowerCase();
    if (seenGrd.has(norm)) continue;
    seenGrd.add(norm);
    guardrails.push(clean);
    if (guardrails.length >= 6) break;
  }

  const tombstones = [];
  const seenTomb = new Set();
  for (const t of Array.isArray(rawParsed.tombstones) ? rawParsed.tombstones : []) {
    const clean = cleanCharterSnippet(t, 110, { stripUuid: true });
    if (!clean) continue;
    const norm = clean.toLowerCase();
    if (seenTomb.has(norm)) continue;
    seenTomb.add(norm);
    tombstones.push(clean);
    if (tombstones.length >= 5) break;
  }

  if (!goal && milestones.length === 0) return null;

  const guardrailIds = {};
  for (const g of guardrails) {
    guardrailIds[g] = `${CHARTER_ID_PREFIXES.distilledGuardrail}${sha1Short(g)}`;
  }
  const tombstoneIds = {};
  for (const t of tombstones) {
    tombstoneIds[t] = `${CHARTER_ID_PREFIXES.distilledTombstone}${sha1Short(t)}`;
  }

  return {
    distillVersion: CHARTER_DISTILL_VERSION,
    evidenceHash,
    derivedAtMs: Number(now) > 0 ? Math.floor(Number(now)) : Date.now(),
    sealedUpToHop: resolvedTipHopIndex - 1,
    tipUserTurnCount: Math.max(0, Number(tipUserTurnCount) || 0),
    goal,
    currentState,
    sealedMilestones,
    milestones,
    guardrails,
    guardrailIds,
    tombstones,
    tombstoneIds,
    activeInvariants: guardrails.slice(0, 5),
  };
}
