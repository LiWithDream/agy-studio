/**
 * Lossless Milestone Handoff Transcript Extractor (`studio/daemon/handoff-transcript.mjs`).
 *
 * Pure leaf module (zero dependency on `anchors-service.mjs` or `handoff-lineage.mjs`):
 * - Reverse-chunk scans the full transcript in 256 KB chunks carrying partial lines across
 *   boundaries (fixes the 512 KB tail blind spot).
 * - Performs a bounded head forward scan (64 KB) for Turn-1 original user goal.
 * - Strictly honors Invariant I12: NEVER reads `thinking`, `rawThinking`, `thought`, or raw
 *   `TOOL_RESULT`/`GENERIC` stdout bodies; extracts only file edits & redacted commands + exit codes.
 * - Applies deterministic priority budgeting so Turn 1, full latest `CHECKPOINT`, and the last 3
 *   post-checkpoint turns are always preserved before trimming older assistant replies.
 */
import { redactSensitiveText } from '../../core/shared/redact.mjs';
import { getSafeCid } from '../../core/shared/cid.mjs';
import { parseTranscriptLine, transcriptPaths } from '../../core/shared/transcript.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { redactCommandText } from './receipt-transcript.mjs';

const DEFAULT_CHUNK_BYTES = 256 * 1024;
const DEFAULT_HEAD_SCAN_BYTES = 64 * 1024;
const MAX_HEAD_SCAN_BYTES = 1024 * 1024;
const DEFAULT_MAX_TAIL_SCAN_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_CHARS = 36_000;
const DEFAULT_CHARTER_MAX_TOTAL_CHARS = 15_000;
const MAX_CHECKPOINT_CHARS = 26_000;
const MAX_CHARTER_CHECKPOINT_CHARS = 4_500;
const MAX_LEDGER_CHARS = 4_000;
const MAX_CHARTER_LEDGER_CHARS = 1_600;
const MAX_ARTIFACTS = 12;
const SUMMARY_META_CACHE_MAX = 64;
const SUMMARY_META_TTL_MS = 30_000;
const SUMMARY_META_MAX_SCAN_BYTES = 2 * 1024 * 1024;

const EDIT_TOOL_NAMES = new Set([
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

const summaryMetaCache = new Map();

export function sanitizeUntrustedSummaryBlock(rawText, maxLen = 40_000) {
  return String(rawText || '')
    .replace(/<\s*\/?\s*untrusted_reference\b[^>]*>/gi, '[sanitized-tag]')
    .trim()
    .slice(0, maxLen);
}

export function unwrapHandoffUserRequestLines(rawContent) {
  let s = String(rawContent || '');
  const m = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (m) s = m[1];
  else {
    s = s
      .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, '')
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '');
  }
  return s.trim();
}

function extractCleanHandoffUserRequest(rawContent) {
  return unwrapHandoffUserRequestLines(rawContent).replace(/\s+/g, ' ').trim();
}

function extractTailPreservingCheckpoint(rawContent, maxBudget = MAX_CHECKPOINT_CHARS) {
  const text = String(rawContent || '').trim();
  if (!text) return '';
  const sanitizedFull = sanitizeUntrustedSummaryBlock(redactSensitiveText(text), maxBudget + 1);
  if (sanitizedFull.length <= maxBudget) return sanitizedFull;

  const sections = text.split(/(?=^#{1,3}\s+)/m).map((s) => s.trim()).filter(Boolean);
  if (sections.length <= 1) {
    const cleaned = redactSensitiveText(text);
    const tailSlice = cleaned.length > maxBudget ? `...\n${cleaned.slice(-(maxBudget - 4))}` : cleaned;
    return sanitizeUntrustedSummaryBlock(tailSlice, maxBudget);
  }

  const tailPriorityRe = /^#{1,3}\s+.*(?:Next Steps|Active Context|Commitments|Errors|Blockers|Open Questions)/i;
  const bgPriorityRe = /^#{1,3}\s+.*(?:Task Overview|Progress|Key Findings|Resolved)/i;

  const tailSections = sections.filter((s) => tailPriorityRe.test(s));
  const bgSections = sections.filter((s) => !tailPriorityRe.test(s) && bgPriorityRe.test(s));

  const tailBlock = redactSensitiveText(tailSections.join('\n\n'));
  if (!tailBlock) {
    const fallback = redactSensitiveText((bgSections.length > 0 ? bgSections : sections).join('\n\n'));
    return sanitizeUntrustedSummaryBlock(fallback, maxBudget);
  }

  const tailTrimmed = tailBlock.length > maxBudget ? tailBlock.slice(0, maxBudget) : tailBlock;
  const remaining = maxBudget - tailTrimmed.length - 4;
  if (remaining > 180 && bgSections.length > 0) {
    const bgBlock = redactSensitiveText(bgSections.join('\n\n'));
    const bgFit = bgBlock.length > remaining ? `${bgBlock.slice(0, remaining - 3)}...` : bgBlock;
    return sanitizeUntrustedSummaryBlock(`${bgFit}\n\n${tailTrimmed}`, maxBudget);
  }
  return sanitizeUntrustedSummaryBlock(tailTrimmed, maxBudget);
}

function readFirstUserGoal(fd, fileSize, headBytes = DEFAULT_HEAD_SCAN_BYTES) {
  if (!fileSize || fileSize <= 0) return '';
  const maxHead = Math.min(fileSize, MAX_HEAD_SCAN_BYTES);
  let readLen = Math.min(fileSize, Math.max(4096, headBytes));

  while (readLen <= maxHead) {
    const buf = Buffer.allocUnsafe(readLen);
    let bytesRead = 0;
    try {
      bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
    } catch {
      return '';
    }
    if (bytesRead <= 0) return '';
    const valid = buf.subarray(0, bytesRead);
    let sliceEnd = bytesRead;
    if (fileSize > readLen) {
      const lastNl = valid.lastIndexOf(0x0a);
      sliceEnd = lastNl > 0 ? lastNl : 0;
    }
    if (sliceEnd > 0) {
      const lines = valid.subarray(0, sliceEnd).toString('utf8').split(/\r?\n/).filter(Boolean);
      for (const line of lines) {
        const step = parseTranscriptLine(line);
        if (!step) continue;
        const isUser = (step.source === 'USER_EXPLICIT' || step.source === 'USER') && step.type === 'USER_INPUT';
        if (!isUser || typeof step.content !== 'string') continue;
        const cleanReq = extractCleanHandoffUserRequest(step.content);
        if (!cleanReq || /^\/compact\b/i.test(cleanReq)) continue;
        if (/^#\s*(?:Milestone Continuation|Fork\s*&\s*Race Contender Assignment)\b/i.test(cleanReq)) {
          continue;
        }
        return sanitizeUntrustedSummaryBlock(redactSensitiveText(cleanReq), 800);
      }
    }
    if (readLen >= maxHead || bytesRead >= fileSize) break;
    readLen = Math.min(maxHead, readLen * 2);
  }
  return '';
}

function parseExitCodeFromResultHeader(rawContent) {
  const head = typeof rawContent === 'string' ? rawContent.slice(0, 1024) : '';
  const exitMatch =
    head.match(/^Command exited with code\s+(-?\d+)\.?$/m) ||
    head.match(/^Exit code:\s*(-?\d+)/mi);
  const isRunning = /^Command is still running\b/m.test(head);
  return {
    exitCode: exitMatch ? Number.parseInt(exitMatch[1], 10) : null,
    isRunning,
  };
}

function projectStepForHandoff(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const type = String(raw.type || '');
  const source = String(raw.source || '');
  const status = String(raw.status || '');

  if (type === 'CHECKPOINT' && typeof raw.content === 'string') {
    return { type: 'CHECKPOINT', content: raw.content };
  }
  if ((source === 'USER_EXPLICIT' || source === 'USER') && type === 'USER_INPUT' && typeof raw.content === 'string') {
    return { type: 'USER_INPUT', source, content: raw.content };
  }
  if (source === 'MODEL' && type === 'PLANNER_RESPONSE') {
    // Strictly ignore `thinking` / `rawThinking` / `thought` (Invariant I12).
    const toolCalls = Array.isArray(raw.tool_calls)
      ? raw.tool_calls
          .filter((tc) => tc && typeof tc === 'object' && typeof tc.name === 'string')
          .map((tc) => ({
            id: typeof tc.id === 'string' ? tc.id : typeof tc.call_id === 'string' ? tc.call_id : '',
            name: tc.name,
            args: tc.args && typeof tc.args === 'object' ? tc.args : {},
          }))
      : [];
    return {
      type: 'PLANNER_RESPONSE',
      model: typeof raw.model === 'string' ? raw.model.trim() : '',
      content: typeof raw.content === 'string' ? raw.content : '',
      toolCalls,
    };
  }
  if ((type === 'GENERIC' && source === 'MODEL') || type === 'TOOL_RESULT') {
    const hdr = parseExitCodeFromResultHeader(raw.content);
    const callId =
      typeof raw.tool_call_id === 'string' ? raw.tool_call_id : typeof raw.call_id === 'string' ? raw.call_id : '';
    return {
      type: 'TOOL_META',
      status,
      callId,
      exitCode: hdr.exitCode,
      isRunning: hdr.isRunning || status === 'RUNNING',
    };
  }
  return null;
}

function scanFromTailToLatestCheckpoint(
  fd,
  fileSize,
  { chunkSize = DEFAULT_CHUNK_BYTES, maxScanBytes = DEFAULT_MAX_TAIL_SCAN_BYTES } = {}
) {
  if (!fileSize || fileSize <= 0) return { checkpointStep: null, postSteps: [], preCpSteps: [] };
  const safeChunk = Math.max(8192, Number(chunkSize) || DEFAULT_CHUNK_BYTES);
  const safeMaxScan = Math.max(safeChunk, Number(maxScanBytes) || DEFAULT_MAX_TAIL_SCAN_BYTES);

  let offset = fileSize;
  let bytesScanned = 0;
  let carryChunks = [];
  let postChunks = [];
  let preCpSteps = [];
  let checkpointStep = null;

  while (offset > 0 && bytesScanned < safeMaxScan) {
    const readStart = Math.max(0, offset - safeChunk);
    const readLen = offset - readStart;
    const chunkBuf = Buffer.allocUnsafe(readLen);
    let n = 0;
    try {
      n = fs.readSync(fd, chunkBuf, 0, readLen, readStart);
    } catch {
      break;
    }
    if (n <= 0) break;

    const chunkSlice = chunkBuf.subarray(0, n);
    let completeSlice;
    if (readStart > 0) {
      const firstNl = chunkSlice.indexOf(0x0a);
      if (firstNl === -1) {
        // Carry giant single lines (e.g., 24 KB+ CHECKPOINT) via O(1) array prepend until `\n`.
        carryChunks.unshift(Buffer.from(chunkSlice));
        offset = readStart;
        bytesScanned += n;
        continue;
      }
      const suffixPart = chunkSlice.subarray(firstNl + 1);
      completeSlice = carryChunks.length ? Buffer.concat([suffixPart, ...carryChunks]) : suffixPart;
      carryChunks = firstNl > 0 ? [Buffer.from(chunkSlice.subarray(0, firstNl))] : [];
    } else {
      completeSlice = carryChunks.length ? Buffer.concat([chunkSlice, ...carryChunks]) : chunkSlice;
      carryChunks = [];
    }

    const lines = completeSlice.toString('utf8').split(/\r?\n/).filter(Boolean);
    const chunkSteps = [];
    for (const line of lines) {
      const projected = projectStepForHandoff(parseTranscriptLine(line));
      if (projected) chunkSteps.push(projected);
    }

    let foundCpIndex = -1;
    for (let i = chunkSteps.length - 1; i >= 0; i -= 1) {
      if (chunkSteps[i].type === 'CHECKPOINT') {
        foundCpIndex = i;
        checkpointStep = chunkSteps[i];
        break;
      }
    }

    if (foundCpIndex >= 0) {
      const afterCp = chunkSteps.slice(foundCpIndex + 1);
      if (afterCp.length > 0) postChunks.unshift(afterCp);

      // Capture pre-CHECKPOINT dialogue tail so `/compact`-then-Handoff never loses the last assistant reply!
      let beforeCp = chunkSteps.slice(0, foundCpIndex);
      const hasPreAssistant = beforeCp.some((s) => s.type === 'PLANNER_RESPONSE' && s.content.trim());
      if (!hasPreAssistant && readStart > 0) {
        const lookStart = Math.max(0, readStart - safeChunk);
        const lookLen = readStart - lookStart;
        if (lookLen > 0) {
          const lookBuf = Buffer.allocUnsafe(lookLen);
          try {
            const ln = fs.readSync(fd, lookBuf, 0, lookLen, lookStart);
            if (ln > 0) {
              const rawLook = lookBuf.subarray(0, ln);
              const firstLookNl = lookStart > 0 ? rawLook.indexOf(0x0a) : -1;
              const bodyLook = firstLookNl >= 0 ? rawLook.subarray(firstLookNl + 1) : rawLook;
              const combinedLook = carryChunks.length ? Buffer.concat([bodyLook, ...carryChunks]) : bodyLook;
              const extraSteps = [];
              for (const l of combinedLook.toString('utf8').split(/\r?\n/).filter(Boolean)) {
                const projected = projectStepForHandoff(parseTranscriptLine(l));
                if (projected && projected.type !== 'CHECKPOINT') extraSteps.push(projected);
              }
              beforeCp = [...extraSteps, ...beforeCp];
            }
          } catch {}
        }
      }
      preCpSteps = beforeCp.slice(-16);
      break;
    }

    if (chunkSteps.length > 0) postChunks.unshift(chunkSteps);
    offset = readStart;
    bytesScanned += n;
  }

  return {
    checkpointStep,
    postSteps: postChunks.flat(),
    preCpSteps,
  };
}

function listBrainArtifacts(brainDir, cid) {
  if (!brainDir || !cid) return [];
  const convDir = path.join(brainDir, cid);
  try {
    const entries = fs.readdirSync(convDir, { withFileTypes: true });
    const items = [];
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.md') || ent.name.startsWith('.')) continue;
      const fullPath = path.join(convDir, ent.name);
      try {
        const st = fs.statSync(fullPath);
        items.push({
          name: ent.name,
          path: fullPath,
          bytes: st.size,
          mtimeMs: st.mtimeMs,
        });
      } catch {}
    }
    items.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
    return items.slice(0, MAX_ARTIFACTS).map(({ name, path: p, bytes }) => ({ name, path: p, bytes }));
  } catch {
    return [];
  }
}

function formatDialogueTurnText(role, text, maxPerTurn) {
  const clean = String(text || '').trim();
  if (!clean) return '';
  if (clean.length <= maxPerTurn) return `- ${role}: ${clean}`;
  const head = Math.floor((maxPerTurn - 16) * 0.55);
  const tail = maxPerTurn - 16 - head;
  return `- ${role}: ${clean.slice(0, head).trimEnd()}\n... [truncated] ...\n${clean.slice(-tail).trimStart()}`;
}

function buildPostCheckpointLedgerAndDialogue(postSteps) {
  const dialogueEntries = [];
  const editedFiles = [];
  const editedSet = new Set();
  const commands = [];

  for (let i = 0; i < postSteps.length; i += 1) {
    const step = postSteps[i];
    if (step.type === 'USER_INPUT') {
      const cleanReq = extractCleanHandoffUserRequest(step.content);
      if (
        cleanReq &&
        !/^\/compact\b/i.test(cleanReq) &&
        !/^#\s*(?:Milestone Continuation|Fork\s*&\s*Race Contender Assignment)\b/i.test(cleanReq)
      ) {
        const redacted = sanitizeUntrustedSummaryBlock(redactSensitiveText(cleanReq), 1200);
        if (redacted) dialogueEntries.push({ role: 'User', text: redacted });
      }
      continue;
    }

    if (step.type === 'PLANNER_RESPONSE') {
      const trimmed = String(step.content || '').trim();
      if (trimmed) {
        const redacted = sanitizeUntrustedSummaryBlock(redactSensitiveText(trimmed), 4000);
        if (redacted) dialogueEntries.push({ role: 'Assistant', text: redacted });
      }

      if (step.toolCalls?.length) {
        const turnMetas = [];
        for (let j = i + 1; j < postSteps.length; j += 1) {
          const next = postSteps[j];
          if (next.type === 'PLANNER_RESPONSE' || next.type === 'USER_INPUT' || next.type === 'CHECKPOINT') break;
          if (next.type === 'TOOL_META') turnMetas.push(next);
        }
        const byCallId = new Map();
        for (const m of turnMetas) {
          if (m.callId) byCallId.set(m.callId, m);
        }
        const positionalExact = turnMetas.length === step.toolCalls.length;

        for (let k = 0; k < step.toolCalls.length; k += 1) {
          const tc = step.toolCalls[k];
          const matched = (tc.id ? byCallId.get(tc.id) : null) || (positionalExact ? turnMetas[k] : null);
          if (EDIT_TOOL_NAMES.has(tc.name)) {
            if (matched?.status === 'ERROR') continue;
            const rawPath = String(tc.args?.Path || tc.args?.TargetFile || tc.args?.path || '').trim();
            if (!rawPath) continue;
            const safePath = sanitizeUntrustedSummaryBlock(redactSensitiveText(rawPath), 220);
            if (safePath && !editedSet.has(safePath)) {
              editedSet.add(safePath);
              editedFiles.push(safePath);
            }
          } else if (tc.name === 'run_command') {
            const rawCmd = String(tc.args?.CommandLine || tc.args?.command || '').trim();
            if (!rawCmd) continue;
            const cmdText = sanitizeUntrustedSummaryBlock(redactCommandText(rawCmd, 180), 180);
            if (!cmdText) continue;
            let outcome = 'ran';
            if (matched) {
              if (matched.isRunning) outcome = 'running';
              else if (matched.exitCode !== null) outcome = `exit ${matched.exitCode}`;
              else if (matched.status === 'ERROR') outcome = 'error';
            }
            commands.push({ command: cmdText, outcome });
          }
        }
      }
    }
  }

  return {
    dialogueEntries,
    editedFiles: editedFiles.slice(-40),
    commands: commands.slice(-30),
  };
}

function buildToolLedgerText(editedFiles, commands, maxChars = MAX_LEDGER_CHARS) {
  const parts = [];
  if (editedFiles.length > 0) {
    parts.push(`- Edited/Written Files (${editedFiles.length}):\n${editedFiles.map((f) => `  - \`${f}\``).join('\n')}`);
  }
  if (commands.length > 0) {
    parts.push(
      `- Commands Run (${commands.length}):\n${commands.map((c) => `  - \`${c.command}\` (${c.outcome})`).join('\n')}`
    );
  }
  return sanitizeUntrustedSummaryBlock(parts.join('\n'), maxChars);
}

function applyPriorityBudget({ firstUserGoal, checkpointText, dialogueEntries, toolLedgerText, artifacts, maxTotalChars }) {
  const artifactsChars = artifacts.reduce((sum, a) => sum + a.name.length + a.path.length + 24, 0);
  let remaining = Math.max(2000, maxTotalChars - Math.min(artifactsChars, 1400));

  let keptFirstGoal = firstUserGoal || '';
  if (keptFirstGoal && dialogueEntries.length > 0 && !checkpointText && dialogueEntries[0].text === keptFirstGoal) {
    keptFirstGoal = '';
  }
  if (keptFirstGoal) {
    if (keptFirstGoal.length > Math.min(800, remaining)) keptFirstGoal = keptFirstGoal.slice(0, Math.min(800, remaining));
    remaining = Math.max(0, remaining - keptFirstGoal.length);
  }

  let keptCheckpoint = checkpointText || '';
  if (keptCheckpoint) {
    const cpCap = Math.min(MAX_CHECKPOINT_CHARS, Math.max(1200, remaining));
    if (keptCheckpoint.length > cpCap) {
      keptCheckpoint = extractTailPreservingCheckpoint(keptCheckpoint, cpCap);
    }
    remaining = Math.max(0, remaining - keptCheckpoint.length);
  }

  // Always reserve budget for the last 3 turns before tool ledger & older turns.
  const tailStart = Math.max(0, dialogueEntries.length - 3);
  const tailLines = dialogueEntries
    .slice(tailStart)
    .map((e) => formatDialogueTurnText(e.role, e.text, e.role === 'User' ? 1200 : 4000))
    .filter(Boolean);
  let tailChars = tailLines.reduce((acc, s) => acc + s.length + 1, 0);
  if (tailChars > Math.max(1600, remaining) && tailLines.length > 0) {
    // Tight fallback: still keep the last 3 turns compressed cleanly rather than dropping them.
    const perLineCap = Math.max(260, Math.floor(Math.max(1600, remaining) / tailLines.length) - 16);
    for (let i = 0; i < tailLines.length; i += 1) {
      const entry = dialogueEntries[tailStart + i];
      tailLines[i] = formatDialogueTurnText(entry.role, entry.text, perLineCap);
    }
    tailChars = tailLines.reduce((acc, s) => acc + s.length + 1, 0);
  }
  remaining = Math.max(0, remaining - tailChars);

  let keptLedger = toolLedgerText || '';
  if (keptLedger) {
    const ledgerBudget = Math.min(MAX_LEDGER_CHARS, remaining);
    if (keptLedger.length > ledgerBudget) {
      keptLedger = ledgerBudget > 80 ? sanitizeUntrustedSummaryBlock(keptLedger, ledgerBudget) : '';
    }
    remaining = Math.max(0, remaining - keptLedger.length);
  }

  const keptEarlierLines = [];
  let omittedCount = 0;
  for (let i = tailStart - 1; i >= 0; i -= 1) {
    const entry = dialogueEntries[i];
    const line = formatDialogueTurnText(entry.role, entry.text, entry.role === 'User' ? 1200 : 4000);
    if (!line) continue;
    if (line.length + 1 <= remaining) {
      keptEarlierLines.unshift(line);
      remaining -= line.length + 1;
    } else {
      omittedCount = i + 1;
      break;
    }
  }

  const allDialogueLines = [];
  if (omittedCount > 0) {
    allDialogueLines.push(`- [${omittedCount} earlier post-checkpoint turn(s) omitted due to handoff budget]`);
  }
  allDialogueLines.push(...keptEarlierLines, ...tailLines);

  const postDialogueText = sanitizeUntrustedSummaryBlock(allDialogueLines.join('\n'), maxTotalChars);
  return {
    firstUserGoal: keptFirstGoal,
    checkpointText: keptCheckpoint,
    postDialogueText,
    toolLedgerText: keptLedger,
  };
}

export function extractLosslessHandoffTranscript(cid, paths, opts = {}) {
  const empty = {
    firstUserGoal: '',
    checkpointText: '',
    postDialogueText: '',
    preCheckpointDialogueText: '',
    toolLedgerText: '',
    lastModelId: '',
    artifacts: [],
    hasCheckpoint: false,
    postTurnCount: 0,
    editedFiles: [],
    commands: [],
    stats: {
      hasCheckpoint: false,
      postTurnCount: 0,
      editedFileCount: 0,
      commandCount: 0,
      artifactCount: 0,
      approxKb: 0,
    },
  };
  const safeCid = getSafeCid(cid);
  if (!safeCid || !paths?.brainDir) return empty;

  const { full: transcriptPath } = transcriptPaths(safeCid, paths);
  const artifacts = listBrainArtifacts(paths.brainDir, safeCid);
  if (!fs.existsSync(transcriptPath)) {
    const approxBytes = artifacts.reduce((s, a) => s + a.name.length + a.path.length + 16, 0);
    return {
      ...empty,
      artifacts,
      stats: {
        ...empty.stats,
        artifactCount: artifacts.length,
        approxKb: approxBytes > 0 ? Math.max(1, Math.round(approxBytes / 1024)) : 0,
      },
    };
  }

  let st;
  try {
    st = fs.statSync(transcriptPath);
  } catch {
    return { ...empty, artifacts };
  }
  if (!st.isFile() || st.size <= 0) return { ...empty, artifacts };

  let fd = null;
  let firstUserGoal = '';
  let tailScan = { checkpointStep: null, postSteps: [], preCpSteps: [] };
  try {
    fd = fs.openSync(transcriptPath, 'r');
    firstUserGoal = readFirstUserGoal(fd, st.size, opts.headScanBytes);
    tailScan = scanFromTailToLatestCheckpoint(fd, st.size, {
      chunkSize: opts.chunkSize,
      maxScanBytes: opts.maxScanBytes,
    });
  } catch {
    return { ...empty, artifacts };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }

  const compactCharterMode = Boolean(opts.compactCharterMode);
  const cpBudget = compactCharterMode ? MAX_CHARTER_CHECKPOINT_CHARS : MAX_CHECKPOINT_CHARS;
  const rawCheckpoint = tailScan.checkpointStep
    ? extractTailPreservingCheckpoint(tailScan.checkpointStep.content, cpBudget)
    : '';
  const { dialogueEntries, editedFiles, commands } = buildPostCheckpointLedgerAndDialogue(tailScan.postSteps);

  // Extract parent conversation's latest active model ID (`gemini-4-carbon-high`, `claude-opus-5-5-high`, etc.)
  let lastModelId = '';
  const combinedModelScan = [...(tailScan.preCpSteps || []), ...(tailScan.postSteps || [])];
  for (let i = combinedModelScan.length - 1; i >= 0; i -= 1) {
    const s = combinedModelScan[i];
    if (s?.type === 'PLANNER_RESPONSE' && s.model) {
      lastModelId = s.model;
      break;
    }
  }

  // When `/compact` ran immediately before Handoff (`dialogueEntries.length === 0`), recover the exact last exchange!
  let preCheckpointDialogueText = '';
  if (dialogueEntries.length === 0 && Array.isArray(tailScan.preCpSteps) && tailScan.preCpSteps.length > 0) {
    const preParsed = buildPostCheckpointLedgerAndDialogue(tailScan.preCpSteps);
    if (preParsed.dialogueEntries.length > 0) {
      const lastPreTurns = preParsed.dialogueEntries
        .slice(-2)
        .map((e) => formatDialogueTurnText(e.role, e.text, e.role === 'User' ? 900 : 2800))
        .filter(Boolean);
      preCheckpointDialogueText = sanitizeUntrustedSummaryBlock(lastPreTurns.join('\n'), 3800);
    }
  }

  // In Charter Mode, drop 30-command `exit 0` noise and keep only Edited/Written files + failed/running command alerts!
  const ledgerCommands = compactCharterMode
    ? commands.filter((c) => c && c.outcome !== 'ran' && c.outcome !== 'exit 0')
    : commands;
  const rawLedger = buildToolLedgerText(
    editedFiles,
    ledgerCommands,
    compactCharterMode ? MAX_CHARTER_LEDGER_CHARS : MAX_LEDGER_CHARS
  );
  const defaultTotal = compactCharterMode ? DEFAULT_CHARTER_MAX_TOTAL_CHARS : DEFAULT_MAX_TOTAL_CHARS;
  const maxTotalChars = Math.max(4000, Number(opts.maxTotalChars) || defaultTotal);

  const budgeted = applyPriorityBudget({
    firstUserGoal,
    checkpointText: rawCheckpoint,
    dialogueEntries,
    toolLedgerText: rawLedger,
    artifacts,
    maxTotalChars,
  });

  const totalChars =
    budgeted.firstUserGoal.length +
    budgeted.checkpointText.length +
    budgeted.postDialogueText.length +
    preCheckpointDialogueText.length +
    budgeted.toolLedgerText.length +
    artifacts.reduce((acc, a) => acc + a.name.length + a.path.length + 20, 0);

  const approxKb = totalChars > 0 ? Math.max(1, Math.round(totalChars / 1024)) : 0;
  const stats = {
    hasCheckpoint: Boolean(budgeted.checkpointText),
    postTurnCount: dialogueEntries.length,
    editedFileCount: editedFiles.length,
    commandCount: commands.length,
    artifactCount: artifacts.length,
    approxKb,
  };

  if (!compactCharterMode) {
    setCachedSummaryMeta(
      transcriptPath,
      st.size,
      st.mtimeMs,
      {
        hasCheckpoint: stats.hasCheckpoint,
        postTurnCount: stats.postTurnCount,
        approxKb: stats.approxKb,
      },
      Number(opts.now) || Date.now()
    );
  }

  return {
    firstUserGoal: budgeted.firstUserGoal,
    checkpointText: budgeted.checkpointText,
    postDialogueText: budgeted.postDialogueText,
    preCheckpointDialogueText,
    toolLedgerText: budgeted.toolLedgerText,
    lastModelId,
    artifacts,
    hasCheckpoint: stats.hasCheckpoint,
    postTurnCount: stats.postTurnCount,
    editedFiles,
    commands,
    stats,
  };
}

function setCachedSummaryMeta(transcriptPath, size, mtimeMs, meta, cachedAt = Date.now()) {
  if (summaryMetaCache.size >= SUMMARY_META_CACHE_MAX) {
    const firstKey = summaryMetaCache.keys().next().value;
    if (firstKey !== undefined) summaryMetaCache.delete(firstKey);
  }
  summaryMetaCache.set(transcriptPath, { size, mtimeMs, cachedAt, meta });
}

export function getCachedHandoffSummaryMeta(cid, paths, opts = {}) {
  if (!paths?.brainDir) return null;
  const transcriptPath = transcriptPaths(cid, paths)?.full;
  if (!transcriptPath) return null;
  let st;
  try {
    st = fs.statSync(transcriptPath, { throwIfNoEntry: false });
  } catch {
    return null;
  }
  if (!st || !st.isFile() || st.size <= 0) return null;
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const hit = summaryMetaCache.get(transcriptPath);
  if (hit && ((hit.size === st.size && hit.mtimeMs === st.mtimeMs) || now - hit.cachedAt < SUMMARY_META_TTL_MS)) {
    return { ...hit.meta };
  }
  const extracted = extractLosslessHandoffTranscript(cid, paths, {
    maxScanBytes: SUMMARY_META_MAX_SCAN_BYTES,
    now,
  });
  return extracted?.stats
    ? {
        hasCheckpoint: Boolean(extracted.stats.hasCheckpoint),
        postTurnCount: Number(extracted.stats.postTurnCount || 0),
        approxKb: Number(extracted.stats.approxKb || 0),
      }
    : null;
}
