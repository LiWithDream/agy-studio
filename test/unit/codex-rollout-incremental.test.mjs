import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  clearRolloutCursorCache,
  findRolloutReferencedFile,
  parseRolloutAnsweredQuestions,
} from '../../remote/gateway/codex-rollouts.mjs';
import { createWsRpcRouter } from '../../remote/gateway/ws-router.mjs';

function makeTmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fullParseParity(rolloutPath, threadId) {
  const copyPath = `${rolloutPath}.parity-${Date.now()}-${Math.random().toString(16).slice(2)}.jsonl`;
  fs.copyFileSync(rolloutPath, copyPath);
  try {
    return parseRolloutAnsweredQuestions(copyPath, threadId);
  } finally {
    try { fs.rmSync(copyPath, { force: true }); } catch {}
  }
}

function makeQaPair(callId, turnId, question, answer, ts = '2026-12-24T10:00:00.000Z') {
  const lines = [
    JSON.stringify({ timestamp: ts, type: 'turn_context', payload: { turn_id: turnId } }),
    JSON.stringify({
      timestamp: ts,
      type: 'response_item',
      payload: {
        type: 'function_call',
        name: 'request_user_input',
        call_id: callId,
        arguments: JSON.stringify({
          questions: [{ id: 'q1', header: 'Choice', question }],
        }),
      },
    }),
    JSON.stringify({
      timestamp: ts,
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: callId,
        output: JSON.stringify({ answers: { q1: { answers: [answer] } } }),
      },
    }),
  ];
  return `${lines.join('\n')}\n`;
}

test('parseRolloutAnsweredQuestions incremental cursor: append, truncation, rotation, partial line, and split UTF-8', (t) => {
  clearRolloutCursorCache();
  const dir = makeTmpDir(t, 'agy-rollout-inc-');
  const file = path.join(dir, 'rollout-thread-1.jsonl');
  const tid = 'thread-inc-1';

  // Initial seed
  fs.writeFileSync(file, makeQaPair('c1', 't1', 'First question?', 'Answer A'), 'utf8');
  let res = parseRolloutAnsweredQuestions(file, tid);
  assert.deepEqual(res, fullParseParity(file, tid));
  assert.equal(res.length, 1);
  assert.equal(res[0].callId, 'c1');

  // (a) Append 1 unrelated line, then append a new Q&A pair
  const noiseLine = `${JSON.stringify({ timestamp: '2026-12-24T10:01:00.000Z', type: 'event_msg', payload: { type: 'agent_message', turn_id: 't1', message: 'tick' } })}\n`;
  fs.appendFileSync(file, noiseLine, 'utf8');
  res = parseRolloutAnsweredQuestions(file, tid);
  assert.deepEqual(res, fullParseParity(file, tid));
  assert.equal(res.length, 1);

  fs.appendFileSync(file, makeQaPair('c2', 't2', 'Second question?', 'Answer B'), 'utf8');
  res = parseRolloutAnsweredQuestions(file, tid);
  assert.deepEqual(res, fullParseParity(file, tid));
  assert.equal(res.length, 2);
  assert.equal(res[1].callId, 'c2');

  // (d) Partial line write completed later
  const partialFull = makeQaPair('c3', 't3', 'Partial question?', 'Completed later');
  const splitIdx = Math.floor(partialFull.length * 0.72);
  fs.appendFileSync(file, partialFull.slice(0, splitIdx), 'utf8');
  res = parseRolloutAnsweredQuestions(file, tid);
  assert.deepEqual(res, fullParseParity(file, tid));
  assert.equal(res.length, 2);

  fs.appendFileSync(file, partialFull.slice(splitIdx), 'utf8');
  res = parseRolloutAnsweredQuestions(file, tid);
  assert.deepEqual(res, fullParseParity(file, tid));
  assert.equal(res.length, 3);
  assert.equal(res[2].questions[0].answers[0], 'Completed later');

  // (e) Multi-byte UTF-8 split across chunk boundary (3-byte CJK + 4-byte emoji)
  const utf8Record = Buffer.from(makeQaPair('c4', 't4', '中文测试🚀是否正常?', '完全正常🎉'), 'utf8');
  const emojiNeedle = Buffer.from('🚀', 'utf8');
  const emojiIdx = utf8Record.indexOf(emojiNeedle);
  assert.ok(emojiIdx > 0, 'emoji needle must exist in UTF-8 buffer');
  const midEmoji = emojiIdx + 2; // split right inside the 4-byte UTF-8 sequence!
  fs.appendFileSync(file, utf8Record.subarray(0, midEmoji));
  res = parseRolloutAnsweredQuestions(file, tid);
  assert.deepEqual(res, fullParseParity(file, tid));
  assert.equal(res.length, 3);

  fs.appendFileSync(file, utf8Record.subarray(midEmoji));
  res = parseRolloutAnsweredQuestions(file, tid);
  assert.deepEqual(res, fullParseParity(file, tid));
  assert.equal(res.length, 4);
  assert.equal(res[3].questions[0].question, '中文测试🚀是否正常?');
  assert.equal(res[3].questions[0].answers[0], '完全正常🎉');
  assert.equal(res[3].questions[0].question.includes('\uFFFD'), false);

  // (b) Truncation (size < offset, same ino via writeFileSync/truncate)
  const truncatedContent = makeQaPair('c-trunc', 't-trunc', 'After truncate?', 'Yes');
  assert.ok(Buffer.byteLength(truncatedContent, 'utf8') < fs.statSync(file).size);
  fs.writeFileSync(file, truncatedContent, 'utf8');
  res = parseRolloutAnsweredQuestions(file, tid);
  assert.deepEqual(res, fullParseParity(file, tid));
  assert.equal(res.length, 1);
  assert.equal(res[0].callId, 'c-trunc');

  // (c) Rotation (ino change via rename, with size >= previous offset)
  const rotatedTmp = path.join(dir, 'rotated.jsonl');
  const rotatedContent = makeQaPair('c-rot-1', 't-r1', 'Rotated 1?', 'R1')
    + makeQaPair('c-rot-2', 't-r2', 'Rotated 2?', 'R2');
  fs.writeFileSync(rotatedTmp, rotatedContent, 'utf8');
  const oldIno = fs.lstatSync(file).ino;
  fs.renameSync(rotatedTmp, file);
  const newIno = fs.lstatSync(file).ino;
  assert.notEqual(newIno, oldIno, 'rename should change inode');
  res = parseRolloutAnsweredQuestions(file, tid);
  assert.deepEqual(res, fullParseParity(file, tid));
  assert.equal(res.length, 2);
  assert.deepEqual(res.map((x) => x.callId), ['c-rot-1', 'c-rot-2']);
});

test('findRolloutReferencedFile uses incremental cursor across append, truncation, and rotation', (t) => {
  clearRolloutCursorCache();
  const dir = makeTmpDir(t, 'agy-rollout-ref-');
  const file = path.join(dir, 'rollout-ref.jsonl');
  const targetImg = path.join(dir, 'shot.png');
  fs.writeFileSync(targetImg, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const realTarget = fs.realpathSync(targetImg);

  fs.writeFileSync(file, `${JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'hello' } })}\n`, 'utf8');
  assert.equal(findRolloutReferencedFile(file, { baseCwd: dir, realPath: realTarget }), '');

  // Append view_image reference
  const viewLine = `${JSON.stringify({
    type: 'response_item',
    payload: { type: 'function_call', name: 'view_image', arguments: JSON.stringify({ path: 'shot.png' }) },
  })}\n`;
  fs.appendFileSync(file, viewLine, 'utf8');
  assert.equal(findRolloutReferencedFile(file, { baseCwd: dir, realPath: realTarget }), 'media');

  // Append non-media relative reference + markdown link committed across lines, plus baseCwd change reset
  const notesDir = path.join(dir, 'notes');
  fs.mkdirSync(notesDir, { recursive: true });
  const targetDoc = path.join(notesDir, 'plan.md');
  fs.writeFileSync(targetDoc, '# Plan\n', 'utf8');
  const realDoc = fs.realpathSync(targetDoc);
  const mdLine = `${JSON.stringify({
    type: 'response_item',
    payload: { type: 'message', role: 'assistant', content: [{ type: 'text', text: `See [plan](${targetDoc})` }] },
  })}\n`;
  fs.appendFileSync(file, mdLine, 'utf8');
  assert.equal(findRolloutReferencedFile(file, { baseCwd: dir, realPath: realDoc }), 'project');
  // Relative non-media ref resolved via baseCwd
  const relDoc = path.join(notesDir, 'spec.md');
  fs.writeFileSync(relDoc, '# Spec\n', 'utf8');
  const realRelDoc = fs.realpathSync(relDoc);
  const relLine = `${JSON.stringify({
    type: 'event_msg',
    payload: { type: 'user_message', local_images: ['notes/spec.md'] },
  })}\n`;
  fs.appendFileSync(file, relLine, 'utf8');
  assert.equal(findRolloutReferencedFile(file, { baseCwd: dir, realPath: realRelDoc }), 'project');
  // Switching baseCwd resets cursor and re-resolves relative paths against the new baseCwd
  const otherDir = makeTmpDir(t, 'agy-rollout-ref-other-');
  assert.equal(findRolloutReferencedFile(file, { baseCwd: otherDir, realPath: realRelDoc }), '');
  assert.equal(findRolloutReferencedFile(file, { baseCwd: dir, realPath: realRelDoc }), 'project');

  // Truncate to empty message -> reference should disappear
  fs.writeFileSync(file, `${JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'reset' } })}\n`, 'utf8');
  assert.equal(findRolloutReferencedFile(file, { baseCwd: dir, realPath: realTarget }), '');
});

test('ws-router turbo write paths skip bridge.health UDS hop and preserve error semantics', async (t) => {
  const remoteDir = makeTmpDir(t, 'agy-router-turbo-');
  const device = { deviceId: 'dev-turbo', role: 'steer' };
  const calls = [];
  const audits = [];
  let nextErr = null;
  let liveChecks = 0;
  let deviceLive = device;
  const route = createWsRpcRouter({
    remoteDir,
    maxWritesPerMinute: 100,
    maxConcurrentWrites: 4,
    idempotencyTtlMs: 600_000,
    now: Date.now,
    verifyClientDeviceLive: () => { liveChecks += 1; return deviceLive; },
    audit: { append: (ev, data) => audits.push({ ev, data }) },
    udsClient: {
      async request(method, params, opts) {
        calls.push({ method, params, opts });
        if (nextErr) {
          const e = nextErr;
          nextErr = null;
          throw e;
        }
        return { ok: true, sent: true };
      },
    },
  });
  const frames = [];
  const client = { sendJson: (f) => frames.push(f) };
  const cid = '11111111-1111-4111-8111-111111111111';
  const req = (reqId, method, params) => route(client, { type: 'req', reqId, method, params });

  // Normal convo.send makes ONLY 1 UDS call (zero bridge.health hops)
  await req(1, 'convo.send', { cascadeId: cid, text: 'hello', idempotencyKey: 'k-turbo-1' });
  assert.equal(calls.filter((c) => c.method === 'bridge.health').length, 0);
  assert.deepEqual(calls.map((c) => c.method), ['convo.send']);
  assert.equal(frames[0].ok, true);

  // Daemon-side turbo rejection preserves error code and audit event
  nextErr = Object.assign(new Error('turbo_write_confirmation_required'), { code: 'turbo_write_confirmation_required' });
  await req(2, 'convo.send', { cascadeId: cid, text: 'hello2', idempotencyKey: 'k-turbo-2' });
  assert.deepEqual([frames[1].ok, frames[1].error], [false, 'turbo_write_confirmation_required']);
  assert.ok(audits.some((a) => a.ev === 'ws_send_rejected_turbo'));

  // Bridge unavailable (UDS socket closed / timeout) preserves outcome_unknown semantics
  nextErr = Object.assign(new Error('uds_not_connected'), { code: 'uds_not_connected' });
  await req(3, 'convo.send', { cascadeId: cid, text: 'hello3', idempotencyKey: 'k-turbo-3' });
  assert.deepEqual([frames[2].ok, frames[2].error], [false, 'outcome_unknown']);

  // Non-ambiguous host_offline / uds_unauthorized preserve exact error codes
  nextErr = Object.assign(new Error('host_offline'), { code: 'host_offline' });
  await req(4, 'convo.send', { cascadeId: cid, text: 'hello4', idempotencyKey: 'k-turbo-4' });
  assert.deepEqual([frames[3].ok, frames[3].error], [false, 'host_offline']);

  nextErr = Object.assign(new Error('uds_unauthorized'), { code: 'uds_unauthorized' });
  await req(5, 'convo.send', { cascadeId: cid, text: 'hello5', idempotencyKey: 'k-turbo-5' });
  assert.deepEqual([frames[4].ok, frames[4].error], [false, 'uds_unauthorized']);

  assert.equal(liveChecks, 5, 'verifyClientDeviceLive must run before every turbo write');
  deviceLive = null;
  const callsBeforeRevoked = calls.length;
  await req(6, 'convo.send', { cascadeId: cid, text: 'revoked', idempotencyKey: 'k-turbo-6' });
  assert.equal(calls.length, callsBeforeRevoked, 'revoked device must never reach UDS write');
  assert.equal(calls.filter((c) => c.method === 'bridge.health').length, 0, 'never invoke bridge.health on turbo writes');
});

test('ws-router write-idempotency JSONL append, legacy migration, crash recovery, and compaction > 2048', async (t) => {
  const remoteDir = makeTmpDir(t, 'agy-router-idem-');
  const idemFile = path.join(remoteDir, 'write-idempotency.json');
  const device = { deviceId: 'dev-idem', role: 'steer' };
  const cid = '22222222-2222-4222-8222-222222222222';
  let nowMs = 1_700_000_000_000;

  // 1. Backward-compatible startup loading of legacy JSON object format
  const makeRouter = (onWrite) => createWsRpcRouter({
    remoteDir,
    maxWritesPerMinute: 10_000,
    maxConcurrentWrites: 16,
    idempotencyTtlMs: 600_000,
    now: () => nowMs,
    verifyClientDeviceLive: () => device,
    udsClient: {
      async request(method, params) {
        onWrite?.(method, params);
        return { ok: true, echo: params.text };
      },
    },
  });

  // First create an entry via router to obtain exact payloadHash, then rewrite as legacy JSON object
  let writeCount = 0;
  let route = makeRouter(() => { writeCount += 1; });
  const frames = [];
  const client = { sendJson: (f) => frames.push(f) };
  await route(client, { type: 'req', reqId: 'seed', method: 'convo.send', params: { cascadeId: cid, text: 'legacy-msg', idempotencyKey: 'k-legacy-1' } });
  assert.equal(writeCount, 1);
  const firstLine = JSON.parse(fs.readFileSync(idemFile, 'utf8').trim());
  assert.ok(firstLine.k && firstLine.v);
  // Rewrite file in legacy JSON object format
  fs.writeFileSync(idemFile, JSON.stringify({ entries: { [firstLine.k]: firstLine.v } }, null, 2) + '\n', 'utf8');

  // Reload router from legacy format and verify replay
  route = makeRouter(() => { writeCount += 1; });
  frames.length = 0;
  await route(client, { type: 'req', reqId: 'rep-legacy', method: 'convo.send', params: { cascadeId: cid, text: 'legacy-msg', idempotencyKey: 'k-legacy-1' } });
  assert.equal(writeCount, 1, 'legacy entry must replay without new UDS write');
  assert.deepEqual([frames[0].ok, frames[0].replayed], [true, true]);

  // Write a new entry -> compacts legacy file to JSONL; subsequent write appends JSONL
  await route(client, { type: 'req', reqId: 'w2', method: 'convo.send', params: { cascadeId: cid, text: 'msg-2', idempotencyKey: 'k-jsonl-2' } });
  await route(client, { type: 'req', reqId: 'w3', method: 'convo.send', params: { cascadeId: cid, text: 'msg-3', idempotencyKey: 'k-jsonl-3' } });
  const linesAfterAppend = fs.readFileSync(idemFile, 'utf8').trim().split('\n');
  assert.equal(linesAfterAppend.length, 3);

  // 2. Crash recovery: append a truncated last line without newline
  fs.appendFileSync(idemFile, '{"k":"dev-idem:convo.send:k-crashed","v":{"ok":tr', 'utf8');
  route = makeRouter(() => { writeCount += 1; });
  frames.length = 0;
  await route(client, { type: 'req', reqId: 'rep-after-crash', method: 'convo.send', params: { cascadeId: cid, text: 'msg-3', idempotencyKey: 'k-jsonl-3' } });
  assert.deepEqual([frames[0].ok, frames[0].replayed], [true, true]);
  // Next write after crash compacts cleanly so new entry persists across restart
  await route(client, { type: 'req', reqId: 'w4', method: 'convo.send', params: { cascadeId: cid, text: 'msg-4', idempotencyKey: 'k-jsonl-4' } });
  route = makeRouter(() => { writeCount += 1; });
  frames.length = 0;
  await route(client, { type: 'req', reqId: 'rep-w4', method: 'convo.send', params: { cascadeId: cid, text: 'msg-4', idempotencyKey: 'k-jsonl-4' } });
  assert.deepEqual([frames[0].ok, frames[0].replayed], [true, true]);

  // 3. Compaction at 2x cap (4096 lines) with O(1) append after compaction (no thrashing at 2048)
  for (let i = 0; i < 4098; i += 1) {
    await route(client, {
      type: 'req',
      reqId: `bulk-${i}`,
      method: 'convo.send',
      params: { cascadeId: cid, text: `bulk-${i}`, idempotencyKey: `k-bulk-${i}` },
    });
  }
  const compactedLines = fs.readFileSync(idemFile, 'utf8').trim().split('\n');
  assert.ok(compactedLines.length <= 2056, `expected compacted lines near 2048 after 4096-line threshold, got ${compactedLines.length}`);
  const linesBeforeNextAppend = compactedLines.length;
  await route(client, {
    type: 'req',
    reqId: 'bulk-post-compact',
    method: 'convo.send',
    params: { cascadeId: cid, text: 'bulk-post-compact', idempotencyKey: 'k-bulk-post-compact' },
  });
  const linesAfterNextAppend = fs.readFileSync(idemFile, 'utf8').trim().split('\n').length;
  assert.equal(linesAfterNextAppend, linesBeforeNextAppend + 1, 'next write after compaction must append rather than re-compact');

  // Reload and verify latest entry replays
  const beforeReplayWrites = writeCount;
  route = makeRouter(() => { writeCount += 1; });
  frames.length = 0;
  await route(client, {
    type: 'req',
    reqId: 'rep-last',
    method: 'convo.send',
    params: { cascadeId: cid, text: 'bulk-post-compact', idempotencyKey: 'k-bulk-post-compact' },
  });
  assert.equal(writeCount, beforeReplayWrites);
  assert.deepEqual([frames[0].ok, frames[0].replayed], [true, true]);
});
