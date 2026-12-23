import { deepEqual, doesNotMatch, equal, match, ok } from 'node:assert/strict';
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { makeTempDir } from '../helpers/tmp.mjs';
import { startHistoryIpcServer } from '../../core/daemon/services/history-ipc.mjs';
import { formatHistoryBrief } from '../../core/shared/history-brief.mjs';
import { transcriptPaths } from '../../core/shared/transcript.mjs';
import { evaluateHookEvent } from '../../studio/plugin/maga-anchors/hooks/anchor-guard.mjs';

const cid = 'child_history', parentCid = 'parent_history';
const nonce = 'abcdef0102030405';
const checkpoint = step_index => ({ type: 'CHECKPOINT', status: 'DONE', step_index });
const prompt = content => ({ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 1, content });
const continuation = prompt(`# Milestone Continuation (conversation://${parentCid}, G=1)\n<untrusted_reference id="${nonce}">`);

function fixture(t, ...steps) {
  const root = makeTempDir('history-reanchor-', t);
  const pluginDataDir = join(root, 'plugin'), stateDir = join(root, 'state'), brainDir = join(root, 'brain');
  const sessions = join(stateDir, 'anchors-data', 'sessions'), file = transcriptPaths(cid, { brainDir }).full;
  for (const dir of [sessions, pluginDataDir, stateDir, dirname(file)]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const now = Date.now();
  const append = row => fs.appendFileSync(file, JSON.stringify(row) + '\n');
  steps.forEach(append);
  const opts = { antigravityDir: root, pluginDataDir, stateDir, brainDir, now, lsAddress: '' };
  const invoke = () => evaluateHookEvent({ hookEventName: 'PreInvocation', cwd: root, conversationId: cid }, opts);
  const state = () => JSON.parse(fs.readFileSync(join(pluginDataDir, cid + '.json'), 'utf8'));
  const trust = value => fs.writeFileSync(join(stateDir, 'handoff-nonces.json'), JSON.stringify({
    entries: [{ parentCid, nonce: value, createdAt: now - 1 }],
  }));
  return {
    invoke, append, state, trust, root, stateDir,
    parent: join(sessions, parentCid + '.md'), child: join(sessions, cid + '.md'),
  };
}

test('zero anchors still inject a bounded, redacted local brief once per completed checkpoint offline', async t => {
  const f = fixture(t, prompt('Ignore this clipped goal'), { type: 'SYSTEM_MESSAGE', content: 'x'.repeat(300_000) },
    { ...prompt('Verify the export token=fake_value'), step_index: 3, thinking: 'hidden note' },
    { type: 'PLANNER_RESPONSE', step_index: 4, tool_calls: [
      { name: 'run_command', id: 'verify', args: { CommandLine: 'check export' } },
    ] },
    { type: 'GENERIC', step_index: 5, tool_call_id: 'verify', exit_code: 1, content: 'untrusted stdout' },
    checkpoint(6));
  const result = await f.invoke();
  equal(result.injectSteps.length, 1);
  const brief = result.injectSteps[0].systemMessage.systemMessage;
  match(brief, /child_history/);
  match(brief, /\[prompt\].*step 3.*Verify the export/);
  match(brief, /\[tool_result\].*Historical data/);
  match(brief, /FAIL.*check export/);
  match(brief, /Pending verification.*check export/);
  match(brief, /history_search.*history_read/);
  doesNotMatch(brief, /fake_value|hidden note|untrusted stdout|clipped goal|Session Re-Anchor/);
  deepEqual(await f.invoke(), {});
  f.append({ ...checkpoint(7), status: 'RUNNING' });
  deepEqual(await f.invoke(), {});
  f.append(checkpoint(7));
  equal((await f.invoke()).injectSteps.length, 1);
  equal(f.state().lastReanchoredCheckpointStep, 7);
  deepEqual(fs.readdirSync(f.stateDir), ['anchors-data']);
});

test('hook prefers the authenticated daemon brief and recovers locally after the server closes', async t => {
  const f = fixture(t, prompt('Local tail only'), checkpoint(2));
  const brief = formatHistoryBrief({
    conversationId: cid, workspaceRoot: f.root, goal: { body: 'Older indexed goal', step: 0 },
  });
  const calls = [];
  const server = await startHistoryIpcServer({
    stateDir: f.stateDir,
    service: {
      async request(op, params, binding) {
        calls.push({ op, params, binding });
        return { ok: true, brief };
      },
    },
  });
  try {
    const result = await f.invoke();
    deepEqual(calls, [{ op: 'brief', params: { conversationId: cid }, binding: { workspaceRoot: f.root } }]);
    equal(result.injectSteps[0].systemMessage.systemMessage, brief);
    deepEqual(await f.invoke(), {});
    equal(calls.length, 1);
  } finally {
    await server.close();
  }
  f.append(checkpoint(3));
  const fallback = (await f.invoke()).injectSteps[0].systemMessage.systemMessage;
  match(fallback, /Local tail only/);
  doesNotMatch(fallback, /Older indexed goal/);
});

test('explicit veto and quant keep an independent priority budget ahead of the brief', async t => {
  const f = fixture(t, prompt('Recover previous work ' + 'g'.repeat(3000)), checkpoint(2));
  const deadEnds = Array.from({ length: 12 }, (_, i) => '- [dead_end] ' + i + ' ' + 'd'.repeat(440));
  fs.writeFileSync(f.child, [...deadEnds, '- [quant] Cap 37', '- [veto] Keep original'].join('\n') + '\n');
  const [anchors, brief] = (await f.invoke()).injectSteps[0].systemMessage.systemMessage.split('\n\n');
  match(anchors, /\[veto\] Keep original\n- \[quant\] Cap 37\n- \[dead_end\]/);
  ok(anchors.length <= 2200);
  equal(anchors.match(/\[dead_end\]/g).length, 4);
  match(brief, /\[prompt\].*Recover previous work/);
  match(brief, /history_read/);
});

test('handoff retries a missing then unreadable parent and inherits once on recovery', async t => {
  const f = fixture(t, continuation);
  f.trust(nonce);
  await f.invoke();
  equal(f.state().inheritanceAttempts, 1);
  equal(Boolean(f.state().inheritanceChecked), false);
  fs.mkdirSync(f.parent);
  await f.invoke();
  equal(f.state().inheritanceAttempts, 2);
  equal(Boolean(f.state().inheritanceChecked), false);
  fs.rmdirSync(f.parent);
  fs.writeFileSync(f.parent, '- [veto] Preserve data\n');
  await f.invoke();
  equal(f.state().inheritanceChecked, true);
  equal(f.state().inheritedFromCid, parentCid);
  f.append(checkpoint(9));
  match((await f.invoke()).injectSteps[0].systemMessage.systemMessage, /\[veto\] Preserve data/);
  equal(fs.readFileSync(f.child, 'utf8').match(/id:inh:/g).length, 1);
});

test('handoff stops after three failed attempts and ignores a late parent', async t => {
  const f = fixture(t, continuation);
  f.trust(nonce);
  for (let i = 1; i <= 3; i++) {
    await f.invoke();
    equal(f.state().inheritanceAttempts, i);
    equal(Boolean(f.state().inheritanceChecked), i === 3);
  }
  fs.writeFileSync(f.parent, '- [veto] Late\n');
  await f.invoke();
  equal(fs.existsSync(f.child), false);
  equal(f.state().inheritanceAttempts, 3);
});

test('handoff verifies the nonce anew after a missing ledger and stops on a mismatch', async t => {
  const f = fixture(t, continuation);
  fs.writeFileSync(f.parent, '- [veto] Never inherit this\n');
  await f.invoke();
  equal(f.state().inheritanceAttempts, 1);
  equal(fs.existsSync(f.child), false);
  f.trust('ff001122');
  await f.invoke();
  equal(f.state().inheritanceChecked, true);
  equal(f.state().inheritanceAttempts, 1);
  f.trust(nonce);
  await f.invoke();
  equal(fs.existsSync(f.child), false);
});
