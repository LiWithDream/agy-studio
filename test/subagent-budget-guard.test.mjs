import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { evaluateHookEvent } from '../studio/plugin/maga-opus-gate/hooks/gate-check.mjs';
import {
  normalizeErrorSignature,
  parseRunCommandOutcome,
  selectPrimaryErrorLine,
} from '../studio/plugin/maga-opus-gate/hooks/lib/escalation.mjs';
import { evaluateFleetPreInvocationNudge } from '../studio/plugin/maga-opus-gate/hooks/lib/fleet-nudges.mjs';
import { pruneDirFiles } from '../studio/plugin/maga-opus-gate/hooks/lib/git-landing.mjs';

function makeTempDirs(prefix = 'subagent-budget-') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const stateDir = path.join(root, 'state');
  const pluginsDir = path.join(root, 'plugins');
  const proposalsDir = path.join(stateDir, 'opus-gate-proposals');
  const pluginDataDir = path.join(stateDir, 'opus-gate-data');
  const prefsFile = path.join(stateDir, 'studio-prefs.json');
  const quotaStateFile = path.join(stateDir, 'quota-state.json');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(pluginsDir, { recursive: true });
  return {
    root,
    stateDir,
    pluginsDir,
    proposalsDir,
    pluginDataDir,
    prefsFile,
    quotaStateFile,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function makeHookOpts(dirs, extra = {}) {
  return {
    stateDir: dirs.stateDir,
    proposalsDir: dirs.proposalsDir,
    pluginDataDir: dirs.pluginDataDir,
    studioPrefsFile: dirs.prefsFile,
    quotaStateFile: dirs.quotaStateFile,
    fleetEnabled: true,
    ...extra,
  };
}

test('Child Poll Budget & Context Guard: soft nudge at 10, hard deny at 15/25m active episode, neutral/non-neutral handling, isolation & fail-open', () => {
  const dirs = makeTempDirs('fleet-child-budget-');
  const t0 = 1_700_000_000_000;
  const makeOpts = (now, extra = {}) => makeHookOpts(dirs, { now, ...extra });
  const cid = 'conv_child_poll_1';
  const parentCid = 'conv_parent_poll_0';
  const childEvent = (toolName, args, extra = {}) => ({
    hookEventName: 'PreToolUse',
    conversationId: cid,
    parentConversationId: parentCid,
    isSubagent: true,
    toolCall: { name: toolName, args },
    ...extra,
  });

  try {
    fs.writeFileSync(dirs.prefsFile, JSON.stringify({ opusGateMode: 'semi', opusGateModel: 'opus' }), 'utf8');

    // 1. Neutral tools (update_focus, update_steps) neither start nor increment/reset episode
    assert.deepEqual(evaluateHookEvent(childEvent('update_focus', { Focus: 'wait' }), makeOpts(t0)), { decision: 'allow' });
    assert.deepEqual(evaluateHookEvent(childEvent('update_steps', { Steps: [] }), makeOpts(t0 + 1000)), { decision: 'allow' });

    // 2. Foreground run_command with >=30s sleep counts as poll; stepIdx dedup ignores repeat of exact same event
    assert.deepEqual(
      evaluateHookEvent(childEvent('run_command', { CommandLine: 'sleep 30 && tail -n 10 run.log' }, { stepIdx: 0 }), makeOpts(t0 + 2000)),
      { decision: 'allow' }
    );
    assert.deepEqual(
      evaluateHookEvent(childEvent('run_command', { CommandLine: 'sleep 30 && tail -n 10 run.log' }, { stepIdx: 0 }), makeOpts(t0 + 2100)),
      { decision: 'allow' }
    );

    // 3. Polls 2..9 (manage_task Action status, case-insensitive) allowed, neutral tools in between preserve count
    for (let i = 2; i <= 9; i += 1) {
      assert.deepEqual(
        evaluateHookEvent(childEvent('manage_task', { Action: i % 2 === 0 ? 'STATUS' : 'status', TaskId: 't1' }, { stepIdx: i }), makeOpts(t0 + i * 5000)),
        { decision: 'allow' }
      );
    }
    assert.deepEqual(evaluateHookEvent(childEvent('update_focus', { Focus: 'still waiting' }), makeOpts(t0 + 50_000)), { decision: 'allow' });
    assert.deepEqual(
      evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, isSubagent: true }, makeOpts(t0 + 51_000)),
      {},
      'soft poll nudge must not fire before 10 polls'
    );

    // 4. Poll 10 -> PreInvocation emits one-shot soft poll nudge
    assert.deepEqual(
      evaluateHookEvent(childEvent('manage_task', { Action: 'status', TaskId: 't1' }, { stepIdx: 10 }), makeOpts(t0 + 60_000)),
      { decision: 'allow' }
    );
    const softNudge = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, isSubagent: true }, makeOpts(t0 + 61_000));
    assert.match(softNudge.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Fleet · Subagent Poll Budget\].*10 times/);
    assert.deepEqual(
      evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, isSubagent: true }, makeOpts(t0 + 62_000)),
      {},
      'soft poll nudge must be one-shot per episode'
    );

    // 5. Polls 11..14 allowed, Poll 15 hard-denied with Subagent Poll Budget message
    for (let i = 11; i <= 14; i += 1) {
      assert.deepEqual(
        evaluateHookEvent(childEvent('manage_task', { Action: 'status', TaskId: 't1' }), makeOpts(t0 + i * 5000)),
        { decision: 'allow' }
      );
    }
    const deny15 = evaluateHookEvent(childEvent('manage_task', { Action: 'status', TaskId: 't1' }), makeOpts(t0 + 80_000));
    assert.equal(deny15.decision, 'deny');
    assert.match(deny15.reason, /\[MAGA Fleet · Subagent Poll Budget\].*15 polls or 25m/);

    // 6. Build/test run_command, manage_task(kill|list|send_input), send_message, read_file, edit_file, write_file NEVER denied & freeze poll clock
    for (const resetCall of [
      ['run_command', { CommandLine: 'npm run build && node --test', NotificationTimeoutSeconds: 300 }],
      ['manage_task', { Action: 'kill', TaskId: 't1' }],
      ['manage_task', { Action: 'list' }],
      ['manage_task', { Action: 'send_input', TaskId: 't1', Input: 'q' }],
      ['send_message', { Recipient: parentCid, Message: 'done' }],
      ['read_file', { Path: '/tmp/run.log' }],
      ['edit_file', { Path: '/tmp/a.mjs' }],
      ['write_file', { Path: '/tmp/b.mjs' }],
      ['run_command', { CommandLine: 'while true; do sleep 30; done', IsDaemon: true }],
    ]) {
      const resetRes = evaluateHookEvent(childEvent(resetCall[0], resetCall[1]), makeOpts(t0 + 90_000));
      assert.equal(resetRes.decision, 'allow', `non-poll tool ${resetCall[0]} must never be denied`);
    }

    // 7. After episode reset (even >25m into child's idle lifetime!), new polling episode starts fresh
    const laterT = t0 + 40 * 60 * 1000;
    assert.deepEqual(
      evaluateHookEvent(childEvent('manage_task', { Action: 'status', TaskId: 't2' }), makeOpts(laterT)),
      { decision: 'allow' },
      'idle lifetime before/after reset must not cause false 25m deny'
    );
    // 7a. Opus P1 regression #1: poll once, stay idle 40m (NO non-poll PreToolUse hook fired!), poll again -> MUST allow (idle gap >10m starts fresh episode)
    const afterIdleT = laterT + 40 * 60 * 1000;
    assert.deepEqual(
      evaluateHookEvent(childEvent('manage_task', { Action: 'status', TaskId: 't2' }), makeOpts(afterIdleT)),
      { decision: 'allow' },
      'polling once then idling 40m without hook calls must start a fresh episode and allow'
    );
    // 7b. Active accumulated polling duration >= 25m within same episode (spaced 8m apart <= 10m gap) -> hard deny
    assert.deepEqual(
      evaluateHookEvent(childEvent('manage_task', { Action: 'status', TaskId: 't2' }), makeOpts(afterIdleT + 8 * 60 * 1000)),
      { decision: 'allow' }
    );
    assert.deepEqual(
      evaluateHookEvent(childEvent('manage_task', { Action: 'status', TaskId: 't2' }), makeOpts(afterIdleT + 16 * 60 * 1000)),
      { decision: 'allow' }
    );
    assert.deepEqual(
      evaluateHookEvent(childEvent('manage_task', { Action: 'status', TaskId: 't2' }), makeOpts(afterIdleT + 24 * 60 * 1000)),
      { decision: 'allow' }
    );
    const deny25m = evaluateHookEvent(
      childEvent('manage_task', { Action: 'status', TaskId: 't2' }),
      makeOpts(afterIdleT + 26 * 60 * 1000)
    );
    assert.equal(deny25m.decision, 'deny');
    assert.match(deny25m.reason, /15 polls or 25m/);

    // 7c. Opus P1 regression #2: reused child after >10m idle gap restarts pollCount from 0 (9 polls -> 15m idle -> 6 polls MUST allow without hitting 15 or 10)
    const reuseCid = 'conv_child_reuse_gap';
    const reuseEvent = (idx) => ({
      hookEventName: 'PreToolUse',
      conversationId: reuseCid,
      parentConversationId: parentCid,
      isSubagent: true,
      stepIdx: idx,
      toolCall: { name: 'manage_task', args: { Action: 'status', TaskId: 't3' } },
    });
    for (let i = 1; i <= 9; i += 1) {
      assert.deepEqual(evaluateHookEvent(reuseEvent(i), makeOpts(t0 + i * 5000)), { decision: 'allow' });
    }
    const reuseAfterGap = t0 + 9 * 5000 + 15 * 60 * 1000;
    for (let i = 1; i <= 6; i += 1) {
      assert.deepEqual(
        evaluateHookEvent(reuseEvent(100 + i), makeOpts(reuseAfterGap + i * 5000)),
        { decision: 'allow' },
        `poll #${i} after 15m idle gap must restart from 0 and allow`
      );
    }
    assert.deepEqual(
      evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: reuseCid, isSubagent: true }, makeOpts(reuseAfterGap + 40_000)),
      {},
      'reused child at 6 polls in new episode must not fire 10-poll soft nudge'
    );

    // Non-poll tool freezes poll clock & >10m idle gap starts fresh episode; child 300k/320k ctx nudge fires once (not reset by episode reset)
    const tpChild = path.join(dirs.root, 'child-transcript.jsonl');
    fs.writeFileSync(
      tpChild,
      [
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 15_000, cache_read_tokens: 310_000, content: 'SECRET_TRANSCRIPT_TEXT_SHOULD_NOT_PERSIST' }),
      ].join('\n') + '\n',
      'utf8'
    );
    assert.deepEqual(evaluateHookEvent(childEvent('read_file', { Path: '/tmp/out.log' }), makeOpts(afterIdleT + 27 * 60 * 1000)), { decision: 'allow' });
    const ctx320 = evaluateHookEvent(
      { hookEventName: 'PreInvocation', conversationId: cid, isSubagent: true, transcriptPath: tpChild },
      makeOpts(afterIdleT + 27 * 60 * 1000, { transcriptPath: tpChild })
    );
    assert.match(ctx320.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Fleet · Subagent Context 325k\]/);

    // Verify isolated child-budgets storage contains ZERO transcript text and survives parent dir prune
    const childBudgetFile = path.join(dirs.pluginDataDir, 'child-budgets', `${cid}.json`);
    assert.equal(fs.existsSync(childBudgetFile), true);
    const persistedRaw = fs.readFileSync(childBudgetFile, 'utf8');
    assert.equal(persistedRaw.includes('SECRET_TRANSCRIPT_TEXT_SHOULD_NOT_PERSIST'), false);
    assert.equal(JSON.parse(persistedRaw).ctx320kSent, true);
    fs.writeFileSync(path.join(dirs.pluginDataDir, 'parent_a.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(dirs.pluginDataDir, 'parent_b.json'), '{}', 'utf8');
    pruneDirFiles(dirs.pluginDataDir, { maxFiles: 1, pruneNow: laterT + 30 * 60 * 1000 });
    assert.equal(fs.existsSync(childBudgetFile), true, 'parent pruneDirFiles must ignore child-budgets subdirectory');

    // Verify child-budgets prunes independently at maxFiles: 128
    const childBudgetsDir = path.join(dirs.pluginDataDir, 'child-budgets');
    for (let i = 0; i < 130; i += 1) {
      const dummyFile = path.join(childBudgetsDir, `conv_dummy_child_${i}.json`);
      fs.writeFileSync(dummyFile, '{"pollCount":1}', 'utf8');
      const mtime = new Date(laterT + 1000 + i * 10);
      fs.utimesSync(dummyFile, mtime, mtime);
    }
    evaluateHookEvent(
      { hookEventName: 'PreToolUse', conversationId: 'conv_dummy_child_prune', isSubagent: true, toolCall: { name: 'manage_task', args: { Action: 'status', TaskId: 't1' } } },
      makeOpts(laterT + 5000)
    );
    const remainingBudgetFiles = fs.readdirSync(childBudgetsDir).filter((f) => f.endsWith('.json'));
    assert.equal(remainingBudgetFiles.length, 128, 'child-budgets must prune independently at maxFiles=128');

    // 8. Parent conversation is NEVER denied by child poll guard and fast-paths manage_task with ZERO writes
    const parentStatePath = path.join(dirs.pluginDataDir, `${parentCid}.json`);
    assert.equal(fs.existsSync(parentStatePath), false);
    for (let i = 0; i < 20; i += 1) {
      assert.deepEqual(
        evaluateHookEvent(
          {
            hookEventName: 'PreToolUse',
            conversationId: parentCid,
            toolCall: { name: 'manage_task', args: { Action: 'status', TaskId: 't1' } },
          },
          makeOpts(t0 + i * 1000)
        ),
        { decision: 'allow' },
        'parent must never be denied by child poll guard'
      );
    }
    assert.equal(fs.existsSync(parentStatePath), false, 'parent PreToolUse(manage_task) must fast-path with zero state writes');

    // 9. Corrupt child state file & unreadable directory fail open cleanly
    const corruptCid = 'conv_child_corrupt_9';
    const corruptPath = path.join(dirs.pluginDataDir, 'child-budgets', `${corruptCid}.json`);
    fs.writeFileSync(corruptPath, '{not valid json', 'utf8');
    assert.deepEqual(
      evaluateHookEvent(
        { hookEventName: 'PreToolUse', conversationId: corruptCid, isSubagent: true, toolCall: { name: 'manage_task', args: { Action: 'status', TaskId: 't1' } } },
        makeOpts(t0)
      ),
      { decision: 'allow' }
    );
    const dirCollisionCid = 'conv_child_dir_collision';
    fs.mkdirSync(path.join(dirs.pluginDataDir, 'child-budgets', `${dirCollisionCid}.json`), { recursive: true });
    assert.deepEqual(
      evaluateHookEvent(
        { hookEventName: 'PreToolUse', conversationId: dirCollisionCid, isSubagent: true, toolCall: { name: 'manage_task', args: { Action: 'status', TaskId: 't1' } } },
        makeOpts(t0)
      ),
      { decision: 'allow' }
    );
    assert.deepEqual(
      evaluateHookEvent(
        { hookEventName: 'PreInvocation', conversationId: dirCollisionCid, isSubagent: true, transcriptPath: tpChild },
        makeOpts(t0, { transcriptPath: tpChild })
      ),
      {}
    );
  } finally {
    dirs.cleanup();
  }
});

test('fleet-nudges 47f78c68 checkpoint replay resets context bands cleanly, survives tail scroll-out, and handles neutral tools in exploreStreak', () => {
  const dirs = makeTempDirs('fleet-cp-replay-');
  const tp = path.join(dirs.root, 'replay.jsonl');
  const appendRow = (obj) => fs.appendFileSync(tp, `${JSON.stringify(obj)}\n`, 'utf8');
  const cid = 'conv_47f78c68_replay';
  const opts = makeHookOpts(dirs, { transcriptPath: tp });

  try {
    fs.writeFileSync(dirs.prefsFile, JSON.stringify({ opusGateMode: 'semi', opusGateCheckpoints: { debug: true } }), 'utf8');

    // (a) Pre-checkpoint 330k noisy steps fire 300k nudge once
    appendRow({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Run checks' });
    for (let i = 1; i <= 6; i += 1) {
      appendRow({
        step_index: i * 2 - 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        input_tokens: 10_000,
        cache_read_tokens: 320_000,
        tool_calls: [{ name: i === 1 ? 'edit_file' : 'read_file', args: { Path: `/repo/pre${i}.mjs` } }],
      });
      appendRow({ step_index: i * 2, type: 'GENERIC', status: 'DONE', content: 'ok' });
    }
    const preCpNudge = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, transcriptPath: tp }, opts);
    assert.match(preCpNudge.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Fleet · Context 330k\]/);

    // Running/incomplete CHECKPOINT must NOT reset epoch
    appendRow({ step_index: 14, type: 'CHECKPOINT', status: 'RUNNING', content: 'in flight' });
    assert.deepEqual(
      evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, transcriptPath: tp }, opts),
      {},
      'in-flight RUNNING CHECKPOINT must not reset context bands'
    );

    // Compaction CHECKPOINT appended with 0 post-checkpoint PLANNER_RESPONSE rows yet:
    // MUST persist lastCheckpointEpoch & reset ctx200kSent/ctx300kSent even though no nudge is emitted,
    // and MUST NOT re-fire on stale pre-checkpoint 330k rows still in tail.
    appendRow({ step_index: 15, type: 'CHECKPOINT', status: 'DONE', content: '# Resuming from a compaction\nSummary' });
    assert.deepEqual(
      evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, transcriptPath: tp }, opts),
      {}
    );
    const savedAtCp = JSON.parse(fs.readFileSync(path.join(dirs.pluginDataDir, `${cid}.json`), 'utf8'));
    assert.equal(savedAtCp.fleetNudges.lastCheckpointEpoch, '15');
    assert.equal(savedAtCp.fleetNudges.ctx200kSent, false);
    assert.equal(savedAtCp.fleetNudges.ctx300kSent, false);

    // Even with 1 post-checkpoint low-token row while pre-checkpoint 330k rows remain in tail, stays quiet
    appendRow({ step_index: 16, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 5000, cache_read_tokens: 20_000, tool_calls: [{ name: 'read_file', args: { Path: '/repo/post0.mjs' } }] });
    assert.deepEqual(
      evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, transcriptPath: tp }, opts),
      {}
    );

    // Push CHECKPOINT out of the 512KB tail and verify lastCheckpointEpoch stays persisted & post-checkpoint growth to 215k fires 200k nudge again
    const pad = 'p'.repeat(4096);
    for (let i = 0; i < 140; i += 1) {
      appendRow({ step_index: 20 + i, type: 'GENERIC', status: 'DONE', content: `pad-${i}-${pad}` });
    }
    assert.deepEqual(
      evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, transcriptPath: tp }, opts),
      {}
    );
    const savedScrolled = JSON.parse(fs.readFileSync(path.join(dirs.pluginDataDir, `${cid}.json`), 'utf8'));
    assert.equal(savedScrolled.fleetNudges.lastCheckpointEpoch, '15', 'lastCheckpointEpoch must stay persisted after checkpoint scrolls out of tail');

    // (b) Growth to 215k after checkpoint fires 200k nudge again
    for (let i = 0; i < 6; i += 1) {
      appendRow({
        step_index: 200 + i * 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        input_tokens: 15_000,
        cache_read_tokens: 200_000,
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'node --test test/x.test.mjs' } }],
      });
      appendRow({ step_index: 201 + i * 2, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.\n\nCommand output:\nok' });
    }
    const postCp200k = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, transcriptPath: tp }, opts);
    assert.match(postCp200k.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Fleet · Context 215k\]/);

    // (c) Neutral tools (update_focus, update_steps, manage_task(status|list), *codex_status, *codex_quota)
    // neither inflate nor reset exploreStreak
    const tpExplore = path.join(dirs.root, 'explore-neutral.jsonl');
    const appendExp = (obj) => fs.appendFileSync(tpExplore, `${JSON.stringify(obj)}\n`, 'utf8');
    appendExp({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Inspect module' });
    for (let i = 1; i <= 5; i += 1) {
      appendExp({ step_index: i, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: `/repo/a${i}.mjs` } }] });
    }
    // 5 pure-neutral rows (must NOT push streak to 10 and must NOT reset streak of 5)
    appendExp({ step_index: 6, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'update_focus', args: { Focus: 'x' } }] });
    appendExp({ step_index: 7, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'update_steps', args: { Steps: [] } }] });
    appendExp({ step_index: 8, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'manage_task', args: { Action: 'status', TaskId: 't1' } }] });
    appendExp({ step_index: 9, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'manage_task', args: { Action: 'list' } }] });
    appendExp({ step_index: 10, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'mcp_maga-codex_codex_status', args: {} }, { name: 'codex_quota', args: {} }] });
    const convExp = {};
    assert.equal(evaluateFleetPreInvocationNudge(convExp, tpExplore), null, '5 explore + 5 neutral must stay below 6');

    // Mixed [update_focus + read_file] counts +1 (6) -> fires Exploration nudge at 6
    appendExp({
      step_index: 11,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'update_focus', args: {} }, { name: 'read_file', args: { Path: '/repo/a6.mjs' } }],
    });
    assert.match(
      evaluateFleetPreInvocationNudge(convExp, tpExplore)?.injectSteps?.[0]?.systemMessage?.systemMessage || '',
      /\[MAGA Fleet · Exploration\] 6 consecutive/
    );

    // Edit boundary alongside neutral tool resets streak cleanly
    appendExp({
      step_index: 12,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'update_focus', args: {} }, { name: 'edit_file', args: { Path: '/repo/a.mjs' } }],
    });
    for (let i = 13; i <= 17; i += 1) {
      appendExp({ step_index: i, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: `/repo/b${i}.mjs` } }] });
    }
    assert.equal(evaluateFleetPreInvocationNudge(convExp, tpExplore), null, 'edit boundary preserved with neutral tool (5 < 6)');
  } finally {
    dirs.cleanup();
  }
});

test('Subagent Guardrails: Opus P1-1 interleaved poll clock, depth=1, send_message 4096 cap, 300k->420k 3-call grace & turn soft limits', () => {
  const dirs = makeTempDirs('fleet-child-relay-');
  const t0 = 1_750_000_000_000;
  const makeOpts = (now, extra = {}) => makeHookOpts(dirs, { now, ...extra });
  const parentCid = 'conv_parent_relay_0';

  const makeChildEvent = (cid, toolName, args, extra = {}) => ({
    hookEventName: 'PreToolUse',
    conversationId: cid,
    parentConversationId: parentCid,
    isSubagent: true,
    toolCall: { name: toolName, args },
    ...extra,
  });

  try {
    fs.writeFileSync(dirs.prefsFile, JSON.stringify({ opusGateMode: 'semi', opusGateModel: 'opus' }), 'utf8');

    // 1. Opus P1-1: poll -> 9m non-poll work -> poll -> 9m non-poll work -> poll does NOT accumulate 18m+ activePollMs,
    // while non-poll work does NOT reset pollCount so 15 interleaved polls still hit hard cap.
    const interleaveCid = 'conv_child_interleave_1';
    const poll = (ms, stepIdx) =>
      evaluateHookEvent(makeChildEvent(interleaveCid, 'manage_task', { Action: 'status', TaskId: 't1' }, { stepIdx }), makeOpts(ms));
    const work = (ms, tool, args, stepIdx) =>
      evaluateHookEvent(makeChildEvent(interleaveCid, tool, args, { stepIdx }), makeOpts(ms));

    assert.deepEqual(poll(t0, 1), { decision: 'allow' });
    assert.deepEqual(work(t0 + 60_000, 'read_file', { Path: '/tmp/a.log' }, 2), { decision: 'allow' });
    assert.deepEqual(poll(t0 + 9 * 60_000, 3), { decision: 'allow' });
    assert.deepEqual(work(t0 + 10 * 60_000, 'edit_file', { Path: '/tmp/a.mjs' }, 4), { decision: 'allow' });
    assert.deepEqual(poll(t0 + 18 * 60_000, 5), { decision: 'allow' });
    assert.deepEqual(work(t0 + 19 * 60_000, 'run_command', { CommandLine: 'node --test' }, 6), { decision: 'allow' });
    assert.deepEqual(poll(t0 + 27 * 60_000, 7), { decision: 'allow' }, 'interleaved non-poll work must freeze poll clock without false 25m deny');

    const savedInterleave = JSON.parse(fs.readFileSync(path.join(dirs.pluginDataDir, 'child-budgets', `${interleaveCid}.json`), 'utf8'));
    assert.equal(savedInterleave.activePollMs, 0);
    assert.equal(savedInterleave.pollCount, 4);
    assert.equal(savedInterleave.hasEdited, true);

    // Continue interleaved polls (within 10m gap each) -> poll #15 MUST deny
    let curMs = t0 + 27 * 60_000;
    for (let p = 5; p <= 14; p += 1) {
      curMs += 30_000;
      assert.deepEqual(work(curMs, 'read_file', { Path: '/tmp/a.log' }, p * 10), { decision: 'allow' });
      curMs += 30_000;
      assert.deepEqual(poll(curMs, p * 10 + 1), { decision: 'allow' });
    }
    const denyInterleave15 = poll(curMs + 30_000, 999);
    assert.equal(denyInterleave15.decision, 'deny');
    assert.match(denyInterleave15.reason, /15 polls or 25m/);

    // Parent wakeup step in transcript resets poll episode cleanly
    const tpWake = path.join(dirs.root, 'child-wakeup.jsonl');
    fs.writeFileSync(
      tpWake,
      `${JSON.stringify({ step_index: 50, type: 'SYSTEM_MESSAGE', content: `<SYSTEM_MESSAGE>\n[Message] sender=${parentCid} content=next check\n</SYSTEM_MESSAGE>` })}\n`,
      'utf8'
    );
    assert.deepEqual(
      evaluateHookEvent(
        makeChildEvent(interleaveCid, 'manage_task', { Action: 'status', TaskId: 't2' }, { stepIdx: 1001, transcriptPath: tpWake }),
        makeOpts(curMs + 60_000, { transcriptPath: tpWake })
      ),
      { decision: 'allow' },
      'parent wakeup step must reset poll episode'
    );

    // 2. max_depth = 1 on child invoke_subagent
    const denyDepth = evaluateHookEvent(
      makeChildEvent('conv_child_depth_1', 'invoke_subagent', { TypeName: 'scout' }),
      makeOpts(t0)
    );
    assert.equal(denyDepth.decision, 'deny');
    assert.match(denyDepth.reason, /\[MAGA Fleet · Depth Limit\].*max_depth = 1/);

    // 3. send_message >4096 chars hard deny vs <=4096 allow
    const msgCid = 'conv_child_msg_cap';
    assert.deepEqual(
      evaluateHookEvent(makeChildEvent(msgCid, 'send_message', { Recipient: parentCid, Message: 'a'.repeat(4096) }), makeOpts(t0)),
      { decision: 'allow' }
    );
    const denyBigMsg = evaluateHookEvent(
      makeChildEvent(msgCid, 'send_message', { Recipient: parentCid, Message: 'a'.repeat(4097) }),
      makeOpts(t0)
    );
    assert.equal(denyBigMsg.decision, 'deny');
    assert.match(denyBigMsg.reason, /\[MAGA Fleet · Receipt Cap\].*4096/);

    // 4. Two-stage 300k soft warning -> 420k 3-call grace window
    const ctxCid = 'conv_child_two_stage';
    const tpTwoStage = path.join(dirs.root, 'child-two-stage.jsonl');
    fs.writeFileSync(
      tpTwoStage,
      `${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 15_000, cache_read_tokens: 290_000 })}\n`,
      'utf8'
    );
    const stage1 = evaluateHookEvent(
      { hookEventName: 'PreInvocation', conversationId: ctxCid, isSubagent: true, transcriptPath: tpTwoStage },
      makeOpts(t0, { transcriptPath: tpTwoStage })
    );
    assert.match(stage1.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Fleet · Subagent Context 305k\]/);

    // Grow to 425k -> Stage 2 Handoff Gate with 3 grace mutating calls
    fs.appendFileSync(
      tpTwoStage,
      `${JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', input_tokens: 25_000, cache_read_tokens: 400_000 })}\n`,
      'utf8'
    );
    const stage2 = evaluateHookEvent(
      { hookEventName: 'PreInvocation', conversationId: ctxCid, isSubagent: true, transcriptPath: tpTwoStage },
      makeOpts(t0 + 1000, { transcriptPath: tpTwoStage })
    );
    const stage2Msg = stage2.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(stage2Msg, /\[MAGA Fleet · Context 425k Handoff Gate\]/);
    assert.match(stage2Msg, /HANDOFF_NEEDED/);

    // Reads do NOT burn grace calls
    assert.deepEqual(
      evaluateHookEvent(makeChildEvent(ctxCid, 'read_file', { Path: '/tmp/x.mjs' }, { stepIdx: 10, transcriptPath: tpTwoStage }), makeOpts(t0 + 2000)),
      { decision: 'allow' }
    );
    // 3 mutating grace calls allowed
    assert.deepEqual(
      evaluateHookEvent(makeChildEvent(ctxCid, 'edit_file', { Path: '/tmp/x.mjs' }, { stepIdx: 11, transcriptPath: tpTwoStage }), makeOpts(t0 + 3000)),
      { decision: 'allow' }
    );
    assert.deepEqual(
      evaluateHookEvent(makeChildEvent(ctxCid, 'run_command', { CommandLine: 'node --check /tmp/x.mjs' }, { stepIdx: 12, transcriptPath: tpTwoStage }), makeOpts(t0 + 4000)),
      { decision: 'allow' }
    );
    assert.deepEqual(
      evaluateHookEvent(makeChildEvent(ctxCid, 'write_file', { Path: '/tmp/y.mjs' }, { stepIdx: 13, transcriptPath: tpTwoStage }), makeOpts(t0 + 5000)),
      { decision: 'allow' }
    );
    // 4th mutating call DENIED, while read_file & send_message remain open
    const denyMut4 = evaluateHookEvent(
      makeChildEvent(ctxCid, 'edit_file', { Path: '/tmp/x.mjs' }, { stepIdx: 14, transcriptPath: tpTwoStage }),
      makeOpts(t0 + 6000)
    );
    assert.equal(denyMut4.decision, 'deny');
    assert.match(denyMut4.reason, /\[MAGA Fleet · Handoff Required\].*HANDOFF_NEEDED/);
    assert.deepEqual(
      evaluateHookEvent(makeChildEvent(ctxCid, 'read_file', { Path: '/tmp/x.mjs' }, { stepIdx: 15, transcriptPath: tpTwoStage }), makeOpts(t0 + 7000)),
      { decision: 'allow' }
    );
    assert.deepEqual(
      evaluateHookEvent(makeChildEvent(ctxCid, 'send_message', { Recipient: parentCid, Message: 'Status: HANDOFF_NEEDED' }, { stepIdx: 16, transcriptPath: tpTwoStage }), makeOpts(t0 + 8000)),
      { decision: 'allow' }
    );

    // 4b. PreToolUse crossing 420k BEFORE PreInvocation still delivers Stage-2 warning on next PreInvocation
    const preFirstCid = 'conv_child_pre_first_420k';
    const tpPreFirst = path.join(dirs.root, 'child-pre-first-420k.jsonl');
    fs.writeFileSync(
      tpPreFirst,
      `${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 30_000, cache_read_tokens: 400_000 })}\n`,
      'utf8'
    );
    assert.deepEqual(
      evaluateHookEvent(makeChildEvent(preFirstCid, 'edit_file', { Path: '/tmp/pf.mjs' }, { stepIdx: 2, transcriptPath: tpPreFirst }), makeOpts(t0 + 9000)),
      { decision: 'allow' }
    );
    const lateWarn = evaluateHookEvent(
      { hookEventName: 'PreInvocation', conversationId: preFirstCid, isSubagent: true, transcriptPath: tpPreFirst },
      makeOpts(t0 + 10_000, { transcriptPath: tpPreFirst })
    );
    assert.match(lateWarn.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Fleet · Context 430k Handoff Gate\].*2 grace tool calls left/);

    // 4c. Pure read_file transcript steps between polls freeze activePollMs without needing PreToolUse(read_file)
    const roGapCid = 'conv_child_read_gap_freeze';
    const tpRoGap = path.join(dirs.root, 'child-read-gap.jsonl');
    fs.writeFileSync(
      tpRoGap,
      `${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'manage_task', args: { Action: 'status' } }] })}\n`,
      'utf8'
    );
    assert.deepEqual(
      evaluateHookEvent(makeChildEvent(roGapCid, 'manage_task', { Action: 'status' }, { stepIdx: 1, transcriptPath: tpRoGap }), makeOpts(t0)),
      { decision: 'allow' }
    );
    fs.appendFileSync(
      tpRoGap,
      `${JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: '/tmp/a.mjs' } }] })}\n`,
      'utf8'
    );
    assert.deepEqual(
      evaluateHookEvent(makeChildEvent(roGapCid, 'manage_task', { Action: 'status' }, { stepIdx: 3, transcriptPath: tpRoGap }), makeOpts(t0 + 9 * 60_000)),
      { decision: 'allow' }
    );
    const roGapState = JSON.parse(fs.readFileSync(path.join(dirs.pluginDataDir, 'child-budgets', `${roGapCid}.json`), 'utf8'));
    assert.equal(roGapState.pollCount, 2);
    assert.equal(roGapState.activePollMs, 0, 'read_file step between polls must freeze activePollMs via transcript telemetry');

    // 5. Stage-1 turn count soft warning: 25 read-only vs 50 writer (never hard-denies)
    const roCid = 'conv_child_turns_ro';
    const tpRo = path.join(dirs.root, 'child-turns-ro.jsonl');
    const roLines = [];
    for (let i = 1; i <= 24; i += 1) {
      roLines.push(JSON.stringify({ step_index: i, type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: 1000 }));
    }
    fs.writeFileSync(tpRo, `${roLines.join('\n')}\n`, 'utf8');
    assert.deepEqual(
      evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: roCid, isSubagent: true, transcriptPath: tpRo }, makeOpts(t0, { transcriptPath: tpRo })),
      {},
      '24 read-only turns must stay quiet'
    );
    fs.appendFileSync(tpRo, `${JSON.stringify({ step_index: 25, type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: 1000 })}\n`, 'utf8');
    const warnRo = evaluateHookEvent(
      { hookEventName: 'PreInvocation', conversationId: roCid, isSubagent: true, transcriptPath: tpRo },
      makeOpts(t0 + 1000, { transcriptPath: tpRo })
    );
    assert.match(warnRo.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Fleet · Subagent Turn Budget\].*25 turns \(soft limit: 25\)/);
    assert.deepEqual(
      evaluateHookEvent(makeChildEvent(roCid, 'read_file', { Path: '/tmp/z.mjs' }), makeOpts(t0 + 2000)),
      { decision: 'allow' },
      'turn warning is advisory only'
    );

    const wrCid = 'conv_child_turns_wr';
    const tpWr = path.join(dirs.root, 'child-turns-wr.jsonl');
    const wrLines = [];
    for (let i = 1; i <= 49; i += 1) {
      wrLines.push(JSON.stringify({ step_index: i, type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: 1000 }));
    }
    fs.writeFileSync(tpWr, `${wrLines.join('\n')}\n`, 'utf8');
    assert.deepEqual(
      evaluateHookEvent(makeChildEvent(wrCid, 'edit_file', { Path: '/tmp/w.mjs' }, { stepIdx: 1 }), makeOpts(t0)),
      { decision: 'allow' }
    );
    assert.deepEqual(
      evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: wrCid, isSubagent: true, transcriptPath: tpWr }, makeOpts(t0 + 1000, { transcriptPath: tpWr })),
      {},
      'writer child at 49 turns must stay below 50 limit'
    );
    fs.appendFileSync(tpWr, `${JSON.stringify({ step_index: 50, type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: 1000 })}\n`, 'utf8');
    const warnWr = evaluateHookEvent(
      { hookEventName: 'PreInvocation', conversationId: wrCid, isSubagent: true, transcriptPath: tpWr },
      makeOpts(t0 + 2000, { transcriptPath: tpWr })
    );
    assert.match(warnWr.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Fleet · Subagent Turn Budget\].*50 turns \(soft limit: 50\)/);
    assert.deepEqual(
      evaluateHookEvent(makeChildEvent(wrCid, 'edit_file', { Path: '/tmp/w.mjs' }, { stepIdx: 2 }), makeOpts(t0 + 3000)),
      { decision: 'allow' },
      'writer turn warning never hard-denies'
    );
  } finally {
    dirs.cleanup();
  }
});

test('Escalation selectPrimaryErrorLine strips Node warning preamble across direct hook & transcript paths', () => {
  const errA =
    '(node:10) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n' +
    '(Use `node --trace-warnings ...` to show where the warning was created)\n' +
    'AssertionError [ERR_ASSERTION]: expected 1 to equal 2';
  const errB =
    '(node:20) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n' +
    '(Use `node --trace-warnings ...` to show where the warning was created)\n' +
    "TypeError: Cannot read properties of undefined (reading 'id')";

  assert.equal(selectPrimaryErrorLine(errA), 'AssertionError [ERR_ASSERTION]: expected 1 to equal 2');
  assert.equal(selectPrimaryErrorLine(errB), "TypeError: Cannot read properties of undefined (reading 'id')");
  assert.equal(
    selectPrimaryErrorLine(
      '(node:10) ExperimentalWarning: SQLite...\n(Use `node --trace-warnings ...`)\nMismatch in expected checksum'
    ),
    'Mismatch in expected checksum'
  );
  assert.equal(
    selectPrimaryErrorLine('(node:10) ExperimentalWarning: SQLite...\n(Use `node --trace-warnings ...`)'),
    'command failed'
  );

  const sigA = normalizeErrorSignature(errA, 'node --test test/a.test.mjs');
  const sigB = normalizeErrorSignature(errB, 'node --test test/a.test.mjs');
  assert.notEqual(sigA.sigHash, sigB.sigHash);
  assert.doesNotMatch(sigA.sigLabel, /ExperimentalWarning/);
  assert.doesNotMatch(sigB.sigLabel, /ExperimentalWarning/);

  // Transcript path via parseRunCommandOutcome
  const outA = `Created At: 2026-12-08\nCommand exited with code 1.\n\nCommand output:\n${errA}\n`;
  const outB = `Created At: 2026-12-08\nCommand exited with code 1.\n\nCommand output:\n${errB}\n`;
  const parsedA = parseRunCommandOutcome(outA);
  const parsedB = parseRunCommandOutcome(outB);
  assert.equal(parsedA.errText, 'AssertionError [ERR_ASSERTION]: expected 1 to equal 2');
  assert.equal(parsedB.errText, "TypeError: Cannot read properties of undefined (reading 'id')");
  assert.notEqual(
    normalizeErrorSignature(parsedA.errText, 'node --test test/a.test.mjs').sigHash,
    normalizeErrorSignature(parsedB.errText, 'node --test test/a.test.mjs').sigHash
  );

  // PostToolUse direct hook path keeps distinct errorCounts entries
  const dirs = makeTempDirs('fleet-esc-warn-');
  const opts = makeHookOpts(dirs);
  const cid = 'conv_warn_sig_1';
  try {
    fs.writeFileSync(dirs.prefsFile, JSON.stringify({ opusGateMode: 'semi' }), 'utf8');
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, toolCall: { name: 'run_command', args: { CommandLine: 'node --test test/a.test.mjs' } }, error: errA }, opts);
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, toolCall: { name: 'run_command', args: { CommandLine: 'node --test test/a.test.mjs' } }, error: errB }, opts);
    const saved = JSON.parse(fs.readFileSync(path.join(dirs.pluginDataDir, `${cid}.json`), 'utf8'));
    assert.equal(Object.keys(saved.escalation.errorCounts).length, 2);
    assert.doesNotMatch(saved.lastErrorSig, /ExperimentalWarning/);
  } finally {
    dirs.cleanup();
  }
});

test('Parent Fleet Guards: CreateConversation Opus/pro block, Opus invoke_subagent ask, multi-file edit fan-out, anti-polling & send_message reuse cap', (t) => {
  const dirs = makeTempDirs('fleet-parent-guards-');
  t.after(dirs.cleanup);
  const opts = makeHookOpts(dirs);
  const pre = (cid, name, args, extra = {}, o = opts) => evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: cid, toolCall: { name, args }, ...extra }, o);
  const preInv = (cid, extra = {}, o = opts) => evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, ...extra }, o);

  // 1. CreateConversation Guard (active even with opusGateMode='off' and fleetActive=false)
  fs.writeFileSync(dirs.prefsFile, JSON.stringify({ opusGateMode: 'off' }), 'utf8');
  const noFleetOpts = makeHookOpts(dirs, { fleetEnabled: false, pluginsDir: dirs.pluginsDir });
  for (const badCmd of [
    `curl -s http://127.0.0.1:42000/exa.language_server_pb.ConversationService/CreateConversation -d '{"model": "claude-opus-5-5-high"}'`,
    `curl -s http://127.0.0.1:42000/ConversationService/CreateConversation -d "{\\"model\\":\\"opus\\"}"`,
    `node -e "fetch('http://127.0.0.1:42000/ConversationService/CreateConversation',{method:'POST',body:JSON.stringify({model:'pro'})})"`,
    `Invoke-RestMethod -Uri http://127.0.0.1:42000/ConversationService/CreateConversation -Body '{"model":"pro"}'`,
    `python3 -c "import requests; requests.post('http://127.0.0.1:42000/ConversationService/CreateConversation', json={'model':'claude-opus-5-5-high'})"`,
  ]) {
    const res = pre('conv_cc_bad', 'run_command', { CommandLine: badCmd }, {}, noFleetOpts);
    assert.equal(res.decision, 'deny', `expected deny for: ${badCmd}`);
    assert.match(res.reason, /\[MAGA Fleet · CreateConversation Guard\]/);
  }
  const childCcDeny = pre(
    'conv_cc_child_bad',
    'run_command',
    { CommandLine: `curl -s http://127.0.0.1:42000/ConversationService/CreateConversation -d '{"model":"claude-opus-5-5-high"}'` },
    { isSubagent: true }
  );
  assert.equal(childCcDeny.decision, 'deny');
  assert.match(childCcDeny.reason, /\[MAGA Fleet · CreateConversation Guard\]/);
  for (const okCmd of [
    `curl -s http://127.0.0.1:42000/ConversationService/CreateConversation -d '{"model": "gemini-4-neon-xhigh"}'`,
    `node -e "fetch('http://127.0.0.1:42000/ConversationService/CreateConversation',{body:JSON.stringify({model:'flash'})})"`,
    `rg -n "ConversationService/CreateConversation" studio/ test/`,
    `grep -rn "CreateConversation" studio/ && echo "claude-opus-5-5-high"`,
  ]) {
    assert.deepEqual(pre('conv_cc_ok', 'run_command', { CommandLine: okCmd }, {}, noFleetOpts), { decision: 'allow' });
  }

  // 2. Opus parent invoke_subagent guard (payload.modelName + transcriptPath fallback)
  fs.writeFileSync(dirs.prefsFile, JSON.stringify({ opusGateMode: 'semi', opusGateModel: 'opus' }), 'utf8');
  for (const tName of ['worker', 'runner', 'verifier']) {
    const ask = pre('conv_opus_sub_1', 'invoke_subagent', { TypeName: tName }, { modelName: 'claude-opus-5-5-high' });
    assert.equal(ask.decision, 'ask');
    assert.match(ask.reason, /\[MAGA Fleet · Opus Subagent Guard\]/);
  }
  const tpOpus = path.join(dirs.root, 'opus-parent.jsonl');
  fs.writeFileSync(tpOpus, `${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: 'claude-opus-5-5-high' })}\n`, 'utf8');
  assert.equal(pre('conv_opus_sub_2', 'invoke_subagent', { TypeName: 'worker' }, { transcriptPath: tpOpus }).decision, 'ask');
  assert.deepEqual(pre('conv_opus_sub_1', 'invoke_subagent', { TypeName: 'scout' }, { modelName: 'claude-opus-5-5-high' }), { decision: 'allow' });
  assert.deepEqual(pre('conv_neon_sub_1', 'invoke_subagent', { TypeName: 'worker' }, { modelName: 'gemini-4-neon-xhigh' }), { decision: 'allow' });

  // 3. Multi-file inline edit fan-out nudge
  const repoRoot = path.join(dirs.root, 'fanout-repo');
  ['areaA/sub1', 'areaA/sub2', 'areaB'].forEach((d) => fs.mkdirSync(path.join(repoRoot, d), { recursive: true }));
  const writeEditTp = (name, files) => {
    const p = path.join(dirs.root, name);
    const lines = [JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Edit' })];
    files.forEach((f, idx) => lines.push(JSON.stringify({ step_index: idx + 1, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: path.join(repoRoot, f) } }] })));
    fs.writeFileSync(p, `${lines.join('\n')}\n`, 'utf8');
    return p;
  };
  const tp4 = writeEditTp('fanout-4.jsonl', ['areaA/a1.mjs', 'areaA/a2.mjs', 'areaB/b1.mjs', 'areaB/b2.mjs']);
  const tp1Dir = writeEditTp('fanout-1dir.jsonl', ['areaA/sub1/f1.mjs', 'areaA/sub1/f2.mjs', 'areaA/sub1/f3.mjs', 'areaA/sub2/f4.mjs', 'areaA/sub2/f5.mjs', 'areaA/sub2/f6.mjs']);
  const tp2Dir = writeEditTp('fanout-2dirs.jsonl', ['areaA/a1.mjs', 'areaA/a2.mjs', 'areaA/a3.mjs', 'areaB/b1.mjs', 'areaB/b2.mjs', 'areaB/b3.mjs']);
  assert.deepEqual(preInv('conv_fanout_4', { cwd: repoRoot, transcriptPath: tp4 }), {});
  assert.deepEqual(preInv('conv_fanout_1dir', { cwd: repoRoot, transcriptPath: tp1Dir }), {});
  assert.match(preInv('conv_fanout_2dirs', { cwd: repoRoot, transcriptPath: tp2Dir }).injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Fleet · Parallel Workers\] Edited 6 distinct files across 2 areas/);
  assert.deepEqual(preInv('conv_fanout_2dirs', { cwd: repoRoot, transcriptPath: tp2Dir }), {});
  fs.appendFileSync(tp2Dir, [
    JSON.stringify({ step_index: 10, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'worker' } }] }),
    ...['areaA/c1.mjs', 'areaA/c2.mjs', 'areaB/d1.mjs', 'areaB/d2.mjs'].map((f, idx) => JSON.stringify({ step_index: 11 + idx, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: path.join(repoRoot, f) } }] })),
  ].join('\n') + '\n', 'utf8');
  assert.deepEqual(preInv('conv_fanout_2dirs', { cwd: repoRoot, transcriptPath: tp2Dir }), {});

  // 4. Parent anti-polling soft nudge & reset
  const cidPoll = 'conv_parent_antipoll';
  for (const [tool, a] of [['manage_subagents', { Action: 'list' }], ['schedule', { DurationSeconds: 120 }], ['schedule', { DurationSeconds: 600 }], ['schedule', { DurationSeconds: 60, CronExpression: '0 * * * *' }]]) {
    assert.deepEqual(pre(cidPoll, tool, a), { decision: 'allow' });
  }
  assert.deepEqual(preInv(cidPoll), {});
  assert.deepEqual(pre(cidPoll, 'manage_subagents', { Action: 'list' }), { decision: 'allow' });
  assert.match(preInv(cidPoll).injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Fleet · Passive Wakeup\]/);
  assert.deepEqual(preInv(cidPoll), {});
  pre(cidPoll, 'edit_file', { Path: '/repo/x.mjs' });
  const savedReset = JSON.parse(fs.readFileSync(path.join(dirs.pluginDataDir, `${cidPoll}.json`), 'utf8'));
  assert.equal(savedReset.fleetNudges.parentPollStreak, 0);
  assert.equal(savedReset.fleetNudges.parentPollNudgeSent, false);

  // 5. Parent send_message reuse cap
  const sendToChild = (target, stepIdx) => pre('conv_reuse_parent_1', 'send_message', { Recipient: target, Message: 'continue' }, { stepIdx });
  for (const s of [1, 1, 2]) assert.deepEqual(sendToChild('conv_healthy_child_1', s), { decision: 'allow' });
  assert.deepEqual(preInv('conv_reuse_parent_1'), {});
  assert.deepEqual(sendToChild('conv_healthy_child_1', 3), { decision: 'allow' });
  assert.match(preInv('conv_reuse_parent_1').injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Fleet · Relay Handoff\].*3 times/);
  const exhaustedChild = 'conv_exhausted_child_2';
  fs.mkdirSync(path.join(dirs.pluginDataDir, 'child-budgets'), { recursive: true });
  fs.writeFileSync(path.join(dirs.pluginDataDir, 'child-budgets', `${exhaustedChild}.json`), JSON.stringify({ maxCtxTokens: 235_000, handoffForced: false, handoffGraceRemaining: -1 }), 'utf8');
  assert.deepEqual(sendToChild(exhaustedChild, 10), { decision: 'allow' });
  const denyReuse = sendToChild(exhaustedChild, 11);
  assert.equal(denyReuse.decision, 'deny');
  assert.match(denyReuse.reason, /\[MAGA Fleet · Relay Handoff\].*>=2 wakeups/);
  const forcedChild = 'conv_forced_child_3';
  fs.writeFileSync(path.join(dirs.pluginDataDir, 'child-budgets', `${forcedChild}.json`), JSON.stringify({ maxCtxTokens: 430_000, handoffForced: true, handoffGraceRemaining: 0 }), 'utf8');
  const denyForcedFirst = sendToChild(forcedChild, 12);
  assert.equal(denyForcedFirst.decision, 'deny');
  assert.match(denyForcedFirst.reason, /\[MAGA Fleet · Relay Handoff\].*420k handoff gate/);
});
