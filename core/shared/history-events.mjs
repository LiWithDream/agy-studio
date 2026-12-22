import fs from 'node:fs';
import { getSafeCid, sha1Short } from './cid.mjs';
import { isCompletedCheckpointStep } from './anchor-paths.mjs';
import { createCommandReceipts, genericResult, parseSystemTaskCompletion, redactCommand } from './command-receipts.mjs';
import { sanitizeInline } from './sanitize.mjs';
import { redactSensitiveText } from './redact.mjs';
import { parseTranscriptLine, transcriptPaths } from './transcript.mjs';

export function historySource(cid, brainDir, fsImpl = fs) {
  const paths = transcriptPaths(cid, { brainDir });
  if (!paths) return null;
  for (const source of ['full', 'compact']) {
    const file = paths[source];
    try {
      if (fsImpl.lstatSync(file).isFile()) return { file, source };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return null;
}

const FILE_TOOLS = new Set([
  'edit_file', 'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content',
  'read_file', 'view_file', 'view_file_outline',
]);

function classify(row) {
  if (row.type === 'SYSTEM_MESSAGE' || isCompletedCheckpointStep(row)) return 'system';
  if (row.type === 'USER_INPUT') {
    if (row.source && !['USER', 'USER_EXPLICIT'].includes(row.source)) return 'system';
    return 'prompt';
  }
  if (row.type === 'GENERIC' || row.type === 'TOOL_RESULT') return 'tool_result';
  if (row.type === 'PLANNER_RESPONSE' || row.type === 'MODEL_RESPONSE' || row.source === 'ASSISTANT') {
    return Array.isArray(row.tool_calls) && row.tool_calls.length ? 'tool_call' : 'answer';
  }
  return 'system';
}

function extractLinks(row, handoffId) {
  const ids = [row.parent_conversation_id, row.parentConversationId, row.parent_cid, row.parentCid,
    row.handoff_cid, row.handoffCid, handoffId];
  return [...new Set(ids.map(getSafeCid).filter(id => id && id === redactSensitiveText(id)))];
}

// IDs are only needed for equality checks. Keep opaque data out of the stored metadata.
function evidenceKey(raw) {
  return typeof raw === 'string' && raw ? sha1Short(raw, 32) : '';
}

function parseCalls(row, step, files) {
  return row.tool_calls.map(tc => {
    const rawName = typeof tc === 'string' ? tc : tc?.name;
    const name = sanitizeInline(redactSensitiveText(rawName), 128).toLowerCase();
    const id = evidenceKey(tc?.id || tc?.call_id || tc?.tool_call_id);
    const args = tc?.args || {};
    if (FILE_TOOLS.has(name)) {
      const path = args.TargetFile || args.Path || args.AbsolutePath || args.FilePath || args.path || args.file_path;
      if (typeof path === 'string' && path.trim()) {
        files.add(sanitizeInline(redactSensitiveText(path), 1024).replace(/\\/g, '/'));
      }
    }
    const line = args.CommandLine ?? args.command;
    const command = name === 'run_command' && typeof line === 'string'
      ? sanitizeInline(redactCommand(line), 4000) : '';
    return { name, id, stepIdx: step, command };
  });
}

function timestamp(row) {
  const raw = row.created_at ?? row.timestamp;
  const numeric = typeof raw === 'number' || (typeof raw === 'string' && /^\d+(\.\d+)?$/.test(raw));
  const value = numeric ? Number(raw) : Date.parse(raw);
  const ms = Math.floor(numeric && value < 1e11 ? value * 1000 : value);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : 0;
}

export function parseHistoryLine(line, { offset = 0, full = false } = {}) {
  const row = parseTranscriptLine(line);
  if (!row) return null;
  const step = Number.isSafeInteger(row.step_index) && row.step_index >= 0 ? row.step_index : offset;
  let kind = classify(row);
  let body = typeof row.content === 'string' ? row.content : '';
  let handoffId;
  if (kind === 'prompt') {
    const ask = body.match(/^\s*<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i)?.[1] ?? body;
    const text = ask.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '').trim();
    // A handoff may contain quoted user requests. Do not promote the wrapper
    // or its untrusted excerpts to the latest user goal.
    handoffId = text.match(/^#\s*(?:Milestone Continuation\s*\(|Sub-chat Task\s*\(parent:\s*)conversation:\/\/([A-Za-z0-9_-]+)[,)]/i)?.[1];
    if (!text || handoffId || /^(?:The following is a <SYSTEM_MESSAGE>|\/compact\b)/i.test(text)) kind = 'system';
    if (!full) body = text;
  }
  const files = new Set();
  const event = { step, kind, ts: timestamp(row), commands: [], links: extractLinks(row, handoffId) };

  // Parse evidence before redaction/clipping: a launch or completion can be split
  // across requests, and command output may itself contain forged exit headers.
  if (kind === 'tool_call') {
    event.calls = parseCalls(row, step, files);
    for (const { command } of event.calls) {
      if (command) event.commands.push({ step, command, status: 'UNKNOWN' });
    }
    body = [body, ...event.calls.map(call => [call.name, call.command].filter(Boolean).join(' ')), ...files]
      .filter(Boolean).join('\n');
  } else if (kind === 'tool_result' && !['USER', 'USER_EXPLICIT'].includes(row.source)) {
    const receipt = genericResult(row, step, { strict: true });
    receipt.callId = evidenceKey(receipt.callId);
    receipt.taskId = evidenceKey(receipt.taskId);
    delete receipt.status;
    event.receipt = receipt;
  } else if (row.type === 'SYSTEM_MESSAGE' && row.source === 'SYSTEM' && row.status === 'DONE') {
    const done = parseSystemTaskCompletion(body, { strict: true, exitCode: row.exit_code });
    if (done) event.completion = { ...done, taskId: evidenceKey(done.taskId) };
  }
  if (isCompletedCheckpointStep(row)) event.checkpoint = true;
  event.files = [...files];
  const clean = redactCommand(body);
  event.body = full ? clean : clean.slice(0, 4000);
  return event;
}

// Replay only the compact metadata for a session in transcript order. Never infer
// success from assistant prose, a tool's DONE status, or a background launch.
export function reconcileCommands(events) {
  const receipts = createCommandReceipts({ strict: true });
  const records = [];
  let calls = [], results = [];
  function flush() {
    for (const { record } of receipts.matchTurn(calls, results)) {
      if (record) records.push(record);
    }
    calls = [];
    results = [];
  }

  for (const event of events) {
    if (event.kind === 'tool_call' || event.kind === 'answer' || event.kind === 'prompt' || event.checkpoint) {
      flush();
      calls = event.calls || [];
    } else if (event.receipt && calls.length) {
      results.push(event.receipt);
    } else if (event.completion) {
      receipts.complete(event.completion, event.step);
    }
  }
  flush();
  return records.map(({ launchStep, cmd, outcome, resultStep }) => ({
    step: launchStep, command: cmd, status: outcome === 'RUNNING' ? 'UNKNOWN' : outcome, resultStep,
  }));
}
