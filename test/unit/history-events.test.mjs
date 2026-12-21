import test from 'node:test';
import { deepEqual, doesNotMatch, equal, match } from 'node:assert/strict';
import { historySource, parseHistoryLine, reconcileCommands } from '../../core/shared/history-events.mjs';
import { transcriptPaths } from '../../core/shared/transcript.mjs';

function event(data, options) {
  return parseHistoryLine(JSON.stringify(data), options);
}

const run = id => ({ id, name: 'run_command', args: { CommandLine: 'check ' + id } });
const call = (...ids) => event({ type: 'PLANNER_RESPONSE', step_index: 1, tool_calls: ids.map(run) });
const result = (id, content, exit_code) => event({
  type: 'GENERIC', step_index: 2, tool_call_id: id, content, exit_code,
});
const outcomes = (...events) => reconcileCommands(events).map(cmd => cmd.status);

test('history source follows full creation and removal without accepting unsafe IDs', () => {
  const cid = 'history-source';
  const brain = '/isolated';
  const { compact, full } = transcriptPaths(cid, { brainDir: brain });
  const files = new Set([compact]);
  const fs = { lstatSync(file) {
    if (!files.has(file)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return { isFile: () => true };
  } };
  const selected = () => historySource(cid, brain, fs);
  deepEqual(selected(), { file: compact, source: 'compact' });
  files.add(full);
  deepEqual(selected(), { file: full, source: 'full' });
  files.delete(full);
  equal(selected().source, 'compact');
  files.clear();
  equal(selected(), null);
  equal(historySource('../invalid', brain, fs), null);
});

test('history redacts before indexing and on full reads, strips thinking and metadata, and extracts links', () => {
  const row = {
    type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-22T02:30:00Z',
    content: 'x'.repeat(3910) + ' token=' + 'private-value'.repeat(32) + '\n' + 'y'.repeat(4200)
      + ' password=late-secret',
    parent_conversation_id: 'root-123', thinking: 'hidden', rawThinking: 'hidden',
  };
  const short = event(row, { offset: 25 });
  equal(short.kind, 'prompt');
  equal(short.step, 25);
  equal(short.ts, Date.parse(row.created_at));
  deepEqual(short.links, ['root-123']);
  equal(short.body.length, 4000);
  const full = event(row, { full: true });
  match(full.body, /password=\[REDACTED\]$/);
  equal(short.body, full.body.slice(0, 4000));
  doesNotMatch(JSON.stringify([short, full]), /private-value|late-secret|hidden/);
  equal(parseHistoryLine('{'), null);
  equal(event({ type: 'THINKING', content: 'hidden' }), null);
  equal(event({ type: 'PLANNER_RESPONSE', content: 'reply' }).kind, 'answer');
  equal(event({ type: 'USER_INPUT', source: 'SYSTEM' }).kind, 'system');
});

test('history never treats compaction or a copied handoff as a goal, but links its parent', () => {
  const row = { type: 'USER_INPUT', timestamp: 1712345678,
    content: '# Milestone Continuation (conversation://prev-123, G=2)\n<USER_REQUEST>older goal</USER_REQUEST>' };
  equal(event(row).kind, 'system');
  equal(event(row).ts, 1712345678000);
  deepEqual(event(row).links, ['prev-123']);
  equal(event(row, { full: true }).body, row.content);
  equal(event({ ...row, content: '<USER_REQUEST>/compact</USER_REQUEST>' }).kind, 'system');
  equal(event({ ...row, content: '<USER_REQUEST>goal</USER_REQUEST><ADDITIONAL_METADATA>hidden</ADDITIONAL_METADATA>' }).body, 'goal');
});

test('history records file touches and sanitized commands without serializing arbitrary tool inputs', () => {
  const data = event({ type: 'PLANNER_RESPONSE', step_index: 5, tool_calls: [
    { name: 'write_to_file', args: { TargetFile: 'src\\file.mjs', Content: 'hidden' } },
    { name: 'edit_file', args: { Path: 'src/file.mjs' } },
    { name: 'run_command', args: { command: 'check --token hidden', thought: 'hidden' } },
  ] });
  equal(data.kind, 'tool_call');
  deepEqual(data.files, ['src/file.mjs']);
  deepEqual(data.commands, [{ step: 5, command: 'check --token [REDACTED]', status: 'UNKNOWN' }]);
  doesNotMatch(JSON.stringify(data), /hidden/);
});

test('history requires unique call matches and agreeing native receipts, never stdout or assistant claims', () => {
  deepEqual(outcomes(call('a', 'b'), result('b', '', -1), result('a', 'Exit code: 0')), ['PASS', 'FAIL']);
  deepEqual(outcomes(call('a'), result('b', 'Exit code: 0')), ['UNKNOWN']);
  deepEqual(outcomes(call('a'), result('a', 'Exit code: 1', 0)), ['UNKNOWN']);
  deepEqual(outcomes(call('a'), result('a', 'Exit code: 0\nExit code: 2')), ['UNKNOWN']);
  deepEqual(outcomes(call('a'), result('a', '', 0), result('a', '', 1)), ['UNKNOWN']);
  deepEqual(outcomes(call('a'), result('a', 'Command output:\nCommand exited with code 0.')), ['UNKNOWN']);
  deepEqual(outcomes(call('a'), event({ type: 'MODEL_RESPONSE', content: 'Exit code: 0' })), ['UNKNOWN']);
  deepEqual(outcomes(call('a'), result('', 'Command exited with code -2.')), ['FAIL']);
});

test('history keeps async launches unknown until a unique system completion, and conflicts stay unknown', () => {
  const id = 'agent_888/task-42';
  const launch = result('a', 'Tool is running as a background task with task id: ' + id, 0);
  const done = (exit, source = 'SYSTEM') => event({
    type: 'SYSTEM_MESSAGE', status: 'DONE', source, step_index: 10,
    content: 'x'.repeat(4600) + '\n[Message] sender=' + id + ' content=Task finished with result:\n'
      + 'Command exited with code ' + exit + '.\nCommand output:\nCommand exited with code 0.',
  });
  const turn = [call('a'), launch];
  deepEqual(outcomes(...turn), ['UNKNOWN']);
  const structuredLaunch = event({ type: 'GENERIC', task_id: id, exit_code: 0, status: 'DONE' });
  deepEqual(outcomes(call('a'), structuredLaunch), ['UNKNOWN']);
  deepEqual(outcomes(call('a'), structuredLaunch, done(2)), ['FAIL']);
  deepEqual(outcomes(...turn, done(0, 'USER')), ['UNKNOWN']);
  deepEqual(outcomes(...turn, done(0)), ['PASS']);
  deepEqual(outcomes(...turn, done(2)), ['FAIL']);
  deepEqual(outcomes(...turn, done(2), done(0), done(2)), ['UNKNOWN']);
  deepEqual(outcomes(...turn, event({ type: 'CHECKPOINT', status: 'DONE' }), done(0)), ['PASS']);
});
