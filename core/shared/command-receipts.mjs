/** Shared deterministic command evidence. Only native headers count, never command stdout. */
import { redactSensitiveText } from './redact.mjs';

const CMD_SECRET_FLAG_RE = /(--?(?:password|passwd|pwd|pass|token|api[-_]?key|auth[-_]?token|access[-_]?token|secret(?:[-_]?key)?|client[-_]?secret|bearer|cookie|session(?:[-_]?id)?|private[-_]?key|user|proxy[-_]?user|header|auth|credentials?)(?:=|\s+))(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s;&|]+)/gi;
const CMD_SHORT_SECRET_FLAG_RE = /(^|[\s;&|])(-[puHb](?:=|\s+))(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s;&|]+)/g;
const CMD_URL_CRED_RE = /(https?:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi;

export function redactCommand(raw) {
  return redactSensitiveText(raw)
    .replace(CMD_SECRET_FLAG_RE, '$1[REDACTED]')
    .replace(CMD_SHORT_SECRET_FLAG_RE, '$1$2[REDACTED]')
    .replace(CMD_URL_CRED_RE, '$1[REDACTED]$3');
}

const TASK_ID = String.raw`([A-Za-z0-9_-]{8,64}/task-\d+)`;
const LAUNCH = new RegExp(String.raw`^Tool is running as a background task with task id:\s*${TASK_ID}(?=[\s."']|$)`, 'm');
const SENDER = new RegExp(String.raw`\bsender=${TASK_ID}(?=\s|$)`);
const FINISH = new RegExp(String.raw`\bTask(?: id "${TASK_ID}")? finished with result:`);

export function parseAsyncLaunchTaskId(rawContent) {
  const head = String(rawContent || '').slice(0, 512).split('Command output:', 1)[0];
  return head.match(LAUNCH)?.[1] || '';
}

export function parseSystemTaskCompletion(rawContent, { strict = false, exitCode } = {}) {
  const header = String(rawContent || '').split('Command output:', 1)[0];
  const finish = header.match(FINISH);
  if (!finish) return null;
  const prefix = header.slice(0, finish.index);
  const sender = prefix.match(SENDER)?.[1];
  if (/\bsender=/.test(prefix) && (!sender || (finish[1] && sender !== finish[1]))) return null;
  const taskId = finish[1] || sender;
  const offset = finish.index + finish[0].length;
  const result = header.slice(offset, offset + 400);
  const code = result.match(/^[ \t]*Command exited with code (-?\d+)\.?[ \t]*$/m);
  if (!taskId || !code || !Number.isSafeInteger(Number(code[1]))) return null;
  if (strict) return { taskId, exitCode: strictExitCode(result, exitCode) };
  return { taskId, exitCode: Number(code[1]) };
}

// Handoffs historically prefer the structured field. Persistent history requires
// agreement among all supplied exit codes, including multiple header lines.
function strictExitCode(header, structured) {
  const codes = new Set();
  if (Number.isInteger(structured)) codes.add(structured);
  for (const match of header.matchAll(/^[ \t]*(?:Command exited with code |Exit code:[ \t]*)(-?\d+)\.?[ \t]*$/gmi)) {
    codes.add(Number(match[1]));
  }
  const [code] = codes;
  return codes.size === 1 && Number.isSafeInteger(code) ? code : null;
}

export function genericResult(step, stepIdx, { strict = false } = {}) {
  const raw = typeof step.content === 'string' ? step.content : '';
  const head = raw.slice(0, 1024).split(strict ? /Command output:/i : 'Command output:', 1)[0];
  const exit = head.match(/^(?:Command exited with code |Exit code:\s*)(-?\d+)\.?[ \t]*$/mi);
  const headerTask = parseAsyncLaunchTaskId(strict ? head : raw);
  const structuredTask = strict && typeof step.task_id === 'string' ? step.task_id : '';
  const conflict = structuredTask && headerTask && structuredTask !== headerTask;
  const taskId = conflict ? '' : headerTask || structuredTask;
  let exitCode = Number.isInteger(step.exit_code) ? step.exit_code : exit ? Number(exit[1]) : null;
  if (strict) {
    exitCode = strictExitCode(head, step.exit_code);
    if (step.status === 'ERROR' && exitCode === 0) exitCode = null;
  }
  return {
    stepIdx, taskId, status: step.status,
    callId: step.tool_call_id || step.call_id || '',
    exitCode,
    pending: !!taskId || !!conflict || step.status === 'RUNNING' || /^Command is still running\b/m.test(head)
      || (strict && /^Tool is running as a background task\b/im.test(head)),
  };
}

function uniqueById(rows, key) {
  const index = new Map();
  for (const row of rows) {
    const id = row[key];
    if (id) index.set(id, index.has(id) ? null : row);
  }
  return index;
}

function matchResults(calls, generics) {
  const byCall = uniqueById(calls, 'id');
  const byResult = uniqueById(generics, 'callId');
  const compatible = (call, result) => {
    if (call.id && byCall.get(call.id) !== call) return false;
    if (result.callId && byResult.get(result.callId) !== result) return false;
    if (result.callId && call.id) return call.id === result.callId;
    return !byCall.has(result.callId) && !byResult.has(call.id);
  };
  const positional = calls.length === generics.length && calls.every((c, i) => compatible(c, generics[i]));
  const commands = calls.filter(c => c.name === 'run_command');
  const exits = generics.filter(g => g.exitCode !== null || g.pending);
  return calls.map((call, i) => {
    if (call.id && byCall.get(call.id) === call && byResult.has(call.id)) return byResult.get(call.id);
    if (positional) return generics[i];
    if (commands.length === 1 && call === commands[0] && exits.length === 1 && compatible(call, exits[0])) {
      return exits[0];
    }
    return null;
  });
}

function resolveVerification(record, { exitCode, resultStep }) {
  if (exitCode === null) {
    record.outcome = 'UNKNOWN';
    record.conflict = true;
    return;
  }
  if (record.conflict) return;
  if (record.exitCode !== null) {
    if (record.exitCode !== exitCode) record.outcome = 'UNKNOWN';
    return;
  }
  record.exitCode = exitCode;
  record.resultStep = resultStep;
  record.outcome = exitCode === 0 ? 'PASS' : 'FAIL';
}

// Keep the original record object alive across turns. A later conflicting completion
// invalidates an earlier receipt even if the command was launched before a checkpoint.
export function createCommandReceipts({ strict = false } = {}) {
  const pendingTasksById = new Map(), earlyCompletionsByTaskId = new Map();

  function complete(done, stepIdx) {
    const completion = { ...done, resultStep: stepIdx };
    const record = pendingTasksById.get(done.taskId);
    if (record) resolveVerification(record, completion);
    else {
      const early = earlyCompletionsByTaskId.get(done.taskId) || [];
      early.push(completion);
      earlyCompletionsByTaskId.set(done.taskId, early);
    }
  }

  function matchTurn(calls, generics) {
    const results = matchResults(calls, generics);
    return calls.map((call, i) => {
      const result = results[i];
      if (!call.command) return { call, result };
      const record = {
        cmd: call.command, launchStep: call.stepIdx, resultStep: result?.stepIdx ?? call.stepIdx,
        outcome: 'UNKNOWN', exitCode: null, taskId: result?.taskId || '',
      };
      if (result?.pending) {
        record.outcome = 'RUNNING';
        if (record.taskId) {
          if (strict && pendingTasksById.has(record.taskId)) {
            resolveVerification(pendingTasksById.get(record.taskId), { exitCode: null });
            resolveVerification(record, { exitCode: null });
          }
          pendingTasksById.set(record.taskId, record);
          for (const completion of earlyCompletionsByTaskId.get(record.taskId) || []) {
            resolveVerification(record, completion);
          }
          earlyCompletionsByTaskId.delete(record.taskId);
        }
      } else if (Number.isInteger(result?.exitCode)) {
        resolveVerification(record, { exitCode: result.exitCode, resultStep: result.stepIdx });
      }
      return { call, result, record };
    });
  }

  return { complete, matchTurn };
}
