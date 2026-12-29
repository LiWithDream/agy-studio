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
  match(brief, /Compiled Session State/);
  doesNotMatch(brief, /\[prompt\]|Verify the export/);
  ok(brief.length <= 2300);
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
    conversationId: cid, workspaceRoot: 'daemon-worktree',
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
    deepEqual(calls, [{ op: 'brief', params: { conversationId: cid, postCompact: true }, binding: { workspaceRoot: f.root } }]);
    ok(result.injectSteps[0].systemMessage.systemMessage.endsWith(brief));
    deepEqual(await f.invoke(), {});
    equal(calls.length, 1);
  } finally {
    await server.close();
  }
  f.append(checkpoint(3));
  const fallback = (await f.invoke()).injectSteps[0].systemMessage.systemMessage;
  ok(fallback.includes(f.root.slice(-40)));
  doesNotMatch(fallback, /Local tail only|daemon-worktree/);
});

test('explicit veto and quant keep an independent priority budget ahead of the brief', async t => {
  const f = fixture(t, prompt('Recover previous work ' + 'g'.repeat(3000)), checkpoint(2));
  const deadEnds = Array.from({ length: 12 }, (_, i) => '- [dead_end] ' + i + ' ' + 'd'.repeat(440));
  fs.writeFileSync(f.child, [...deadEnds, '- [quant] Cap 37', '- [veto] Keep original'].join('\n') + '\n');
  const message = (await f.invoke()).injectSteps[0].systemMessage.systemMessage;
  const [anchors, completeness, brief] = message.split('\n\n');
  ok(message.length <= 2300);
  match(completeness, /Human prompts: 1\/1 complete/);
  ok(completeness.length <= 600);
  ok(brief.length <= 300);
  match(anchors, /\[veto\] Keep original\n- \[quant\] Cap 37\n- \[dead_end\]/);
  ok(anchors.length <= 1400);
  equal(anchors.match(/\[dead_end\]/g).length, 2);
  equal(f.state().lastReanchorStatus, 'budget_folded');
  doesNotMatch(message, /\[prompt\]|Recover previous work/);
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
  equal(fs.readFileSync(f.child, 'utf8').match(/id:anc:/g).length, 1);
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

test('failed session read recovers once, timestamp changes stay silent and memory mounts suppress pointers', async t => {
  const f = fixture(t, checkpoint(10));
  fs.mkdirSync(f.child);
  deepEqual(await f.invoke(), {});
  equal(f.state().lastReanchorStatus, 'read_error');
  fs.rmdirSync(f.child);
  fs.mkdirSync(join(f.root, '.git'));
  fs.mkdirSync(join(f.root, '.agents/memory'), { recursive: true });
  fs.writeFileSync(join(f.root, '.agents/memory/MEMORY.md'), 'index');
  const write = ts => fs.writeFileSync(f.child, '- [veto] Keep <!-- id:anc:000000000001 ts:' + ts + ' -->');
  write(1);
  match((await f.invoke()).injectSteps[0].systemMessage.systemMessage, /MEMORY\.md/);
  equal(f.state().pendingRecovery, false);
  write(2);
  deepEqual(await f.invoke(), {});
  fs.mkdirSync(join(f.root, '.agents/rules'));
  fs.writeFileSync(join(f.root, '.agents/rules/local-memory-index.md'), 'See .agents/memory/MEMORY.md');
  f.append(checkpoint(12));
  doesNotMatch((await f.invoke()).injectSteps[0].systemMessage.systemMessage, /MEMORY\.md/);
});

test('G2 defers silent compaction once per generation without changing preferences', async t => {
  const { evaluateCompactHookEvent } = await import('../../studio/plugin/maga-auto-compact/hooks/compact-check.mjs');
  const { sweepAutoCompactRequests } = await import('../../core/daemon/services/auto-compact-runner.mjs');
  const stateDir = makeTempDir('soft-gate-', t), now = Date.now();
  const requestsDir = join(stateDir, 'auto-compact-requests');
  const prefs = JSON.stringify({ autoCompactMode: 'auto', autoCompactTriggers: { highWater: true } });
  const file = join(stateDir, 'studio-prefs.json');
  fs.writeFileSync(file, prefs);
  const stop = lastGenIdx => evaluateCompactHookEvent({
    hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', conversationId: cid,
  }, { stateDir, requestsDir, now, ctxSnapshot: { lastGenIdx, ctxPct: 99, ctx: 300000, completedCheckpointCount: 2 } });
  stop(100);
  const read = () => JSON.parse(fs.readFileSync(join(requestsDir, cid + '.json')));
  const request = read();
  equal(request.softHandoffGate, true);
  equal(request.completedCheckpointCount, 2);
  const result = await sweepAutoCompactRequests({ stateDir, requestsDir, now: now + 5000, conversationsDir: stateDir });
  equal(result.dispatched, 0);
  equal(read().blockedReason, 'handoff_recommended_semi');
  stop(101);
  equal(read().id, request.id);
  equal(fs.readFileSync(file, 'utf8'), prefs);
});

test('running checkpoint extends the deadline and late completion restores the count once', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const { verifyCommittedCompaction, readAutoCompactRequest, writeAutoCompactRequest, AUTO_COMPACT_VERIFY_TIMEOUT_MS } =
    await import('../../core/daemon/services/auto-compact-service.mjs');
  const stateDir = makeTempDir('late-compact-', t), now = Date.now();
  const opts = { stateDir, conversationsDir: stateDir, now };
  const sql = query => {
    const db = new DatabaseSync(join(stateDir, cid + '.db'));
    try { db.exec(query); } finally { db.close(); }
  };
  sql('CREATE TABLE steps(idx INTEGER, step_type INTEGER, status INTEGER); INSERT INTO steps VALUES(5,23,2)');
  writeAutoCompactRequest(cid, { cid, consumed: true, verified: false, autoCount: 1, preClaimCpWatermark: 4,
    verifyDeadlineAt: now, genIdx: 4 }, opts);
  equal(AUTO_COMPACT_VERIFY_TIMEOUT_MS, 180000);
  equal(verifyCommittedCompaction(cid, opts).status, 'pending');
  equal(readAutoCompactRequest(cid, opts).verifyDeadlineAt, now + 180000);
  sql('UPDATE steps SET status=4');
  opts.now += 180001;
  equal(verifyCommittedCompaction(cid, opts).autoCount, 0);
  sql('UPDATE steps SET status=3');
  equal(verifyCommittedCompaction(cid, opts).status, 'verified');
  equal(verifyCommittedCompaction(cid, opts).status, 'skipped');
  equal(readAutoCompactRequest(cid, opts).autoCount, 1);
});
