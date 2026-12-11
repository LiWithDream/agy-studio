import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  buildPlanDelegationOverwrite,
  evaluateFleetPreInvocationNudge,
} from '../studio/plugin/maga-opus-gate/hooks/lib/fleet-nudges.mjs';
import {
  evaluateHookEvent,
  evaluateHookEventAsync,
} from '../studio/plugin/maga-opus-gate/hooks/gate-check.mjs';
import { evaluateStopBoundary } from '../studio/plugin/maga-anchors/hooks/anchor-guard.mjs';
import { evaluateCompactHookEvent } from '../studio/plugin/maga-auto-compact/hooks/compact-check.mjs';

const __filename = fileURLToPath(import.meta.url);
const REPO = fs.realpathSync.native(path.resolve(path.dirname(__filename), '..'));
const GATE_CHECK_PATH = path.join(REPO, 'studio', 'plugin', 'maga-opus-gate', 'hooks', 'gate-check.mjs');
const ANCHOR_GUARD_PATH = path.join(REPO, 'studio', 'plugin', 'maga-anchors', 'hooks', 'anchor-guard.mjs');

let DatabaseSync = null;
try {
  ({ DatabaseSync } = createRequire(import.meta.url)('node:sqlite'));
} catch {}

function makeTempEnv(prefix = 'fleet-reform-') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const stateDir = path.join(root, 'state');
  const conversationsDir = path.join(root, 'conversations');
  const brainDir = path.join(root, 'brain');
  const proposalsDir = path.join(stateDir, 'opus-gate-proposals');
  const pluginDataDir = path.join(stateDir, 'opus-gate-data');
  const prefsFile = path.join(stateDir, 'studio-prefs.json');
  const quotaStateFile = path.join(stateDir, 'quota-state.json');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(conversationsDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  return {
    root,
    stateDir,
    conversationsDir,
    brainDir,
    proposalsDir,
    pluginDataDir,
    prefsFile,
    quotaStateFile,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function encodeProtoStringField(fieldNo, value) {
  const bytes = Buffer.from(String(value), 'utf8');
  const tag = (fieldNo << 3) | 2;
  const parts = [tag];
  let len = bytes.length;
  while (len >= 0x80) {
    parts.push((len & 0x7f) | 0x80);
    len >>= 7;
  }
  parts.push(len);
  return Buffer.concat([Buffer.from(parts), bytes]);
}

function createAnchorFixtureDb(conversationsDir, cid, { parentId = '', rootId = '', checkpointCount = 3 } = {}) {
  const dbPath = path.join(conversationsDir, `${cid}.db`);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE trajectory_metadata_blob (data BLOB);');
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER);');
    const chunks = [];
    if (parentId) chunks.push(encodeProtoStringField(5, parentId));
    if (rootId) chunks.push(encodeProtoStringField(6, rootId));
    if (chunks.length) {
      db.prepare('INSERT INTO trajectory_metadata_blob (data) VALUES (?)').run(Buffer.concat(chunks));
    }
    const ins = db.prepare('INSERT INTO steps (idx, step_type, status) VALUES (?, ?, ?)');
    for (let i = 0; i < checkpointCount; i += 1) {
      ins.run(i * 10 + 1, 23, 3);
    }
  } finally {
    db.close();
  }
  return dbPath;
}

test('Context Nudge Reform: 50k band + cid-hash dedupe, <=2 cap per epoch, worker copy & compaction reset', (t) => {
  const env = makeTempEnv('fleet-ctx-reform-');
  t.after(env.cleanup);

  const tp = path.join(env.root, 'ctx.jsonl');
  const append = (row) => fs.appendFileSync(tp, `${JSON.stringify(row)}\n`, 'utf8');
  append({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Refactor backend' });
  for (let i = 1; i <= 6; i += 1) {
    append({
      step_index: i,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      input_tokens: 10_000,
      cache_read_tokens: 200_000, // 210k -> band 4
      tool_calls: [{ name: i % 2 === 0 ? 'edit_file' : 'read_file', args: { Path: `/repo/f${i}.mjs` } }],
    });
  }

  const conv = {};
  // 1. First fire in band 4 (210k) mentions worker, scout, and runner
  const n1 = evaluateFleetPreInvocationNudge(conv, tp, { cid: 'conv_alpha_1' });
  const msg1 = n1?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(msg1, /\[MAGA Fleet · Context 210k\]/);
  assert.match(msg1, /`worker`/);
  assert.match(msg1, /`scout`/);
  assert.match(msg1, /`runner`/);
  assert.equal(conv.fleetNudges.ctxNudgeCount, 1);
  assert.equal(conv.fleetNudges.ctxBandsSent.length, 1);
  assert.match(conv.fleetNudges.ctxBandsSent[0], /:4$/);

  // 2. Staying in the same 50k band (248k -> band 4) is deduped for same cid
  append({
    step_index: 7,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    input_tokens: 8_000,
    cache_read_tokens: 240_000, // 248k -> still band 4
    tool_calls: [{ name: 'read_file', args: { Path: '/repo/f7.mjs' } }],
  });
  assert.equal(evaluateFleetPreInvocationNudge(conv, tp, { cid: 'conv_alpha_1' }), null, 'same 50k band must dedupe');

  // 2b. Different cid gets distinct cid-hash key in band 4
  const convOtherCid = { fleetNudges: { ...conv.fleetNudges, ctxBandsSent: [...conv.fleetNudges.ctxBandsSent], ctxNudgeCount: 1 } };
  const nOther = evaluateFleetPreInvocationNudge(convOtherCid, tp, { cid: 'conv_beta_2' });
  assert.match(nOther?.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Fleet · Context 248k\]/);
  assert.notEqual(convOtherCid.fleetNudges.ctxBandsSent[0], convOtherCid.fleetNudges.ctxBandsSent[1]);

  // 3. Advancing to next 50k band (260k -> band 5) fires 2nd time
  append({
    step_index: 8,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    input_tokens: 10_000,
    cache_read_tokens: 250_000, // 260k -> band 5
    tool_calls: [{ name: 'run_command', args: { CommandLine: 'node check.mjs' } }],
  });
  const n2 = evaluateFleetPreInvocationNudge(conv, tp, { cid: 'conv_alpha_1' });
  const msg2 = n2?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(msg2, /\[MAGA Fleet · Context 260k\]/);
  assert.match(msg2, /`worker`/);
  assert.equal(conv.fleetNudges.ctxNudgeCount, 2);

  // 4. Crossing into band 6 (320k) is capped at <=2 fires in the same compaction epoch
  append({
    step_index: 9,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    input_tokens: 20_000,
    cache_read_tokens: 300_000, // 320k -> band 6
    tool_calls: [{ name: 'read_file', args: { Path: '/repo/f9.mjs' } }],
  });
  assert.equal(
    evaluateFleetPreInvocationNudge(conv, tp, { cid: 'conv_alpha_1' }),
    null,
    'must cap Context nudges at <=2 per compaction epoch'
  );

  // 5. Compaction checkpoint resets cap and band dedupe cleanly
  append({ step_index: 10, type: 'CHECKPOINT', status: 'DONE', content: 'Compacted' });
  assert.equal(evaluateFleetPreInvocationNudge(conv, tp, { cid: 'conv_alpha_1' }), null);
  assert.equal(conv.fleetNudges.ctxNudgeCount, 0);
  assert.deepEqual(conv.fleetNudges.ctxBandsSent, []);

  for (let i = 1; i <= 6; i += 1) {
    append({
      step_index: 10 + i,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      input_tokens: 15_000,
      cache_read_tokens: 200_000, // 215k -> band 4 again post-compact
      tool_calls: [{ name: 'edit_file', args: { Path: `/repo/post${i}.mjs` } }],
    });
  }
  const postCp = evaluateFleetPreInvocationNudge(conv, tp, { cid: 'conv_alpha_1' });
  assert.match(postCp?.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Fleet · Context 215k\]/);
  assert.equal(conv.fleetNudges.ctxNudgeCount, 1);

  // 6. Advancing explicit compactionGen also resets epoch cleanly
  const nGen = evaluateFleetPreInvocationNudge(conv, tp, { cid: 'conv_alpha_1', compactionGen: 2 });
  assert.match(nGen?.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Fleet · Context 215k\]/);
  assert.equal(conv.fleetNudges.lastCompactionGen, 2);
  assert.equal(conv.fleetNudges.ctxNudgeCount, 1);
});

test('Exploration Nudge Reform: counts inline edit/write tools, auto-mutes after 2 ignores, un-mutes on delegation/compaction & consolidates Plan Exploration', (t) => {
  const env = makeTempEnv('fleet-explore-reform-');
  t.after(env.cleanup);

  const tp = path.join(env.root, 'explore-edits.jsonl');
  const append = (row) => fs.appendFileSync(tp, `${JSON.stringify(row)}\n`, 'utf8');
  let step = 0;

  // 1. Consecutive pure inline edits across all 5 edit/write tools (single dir, so Parallel Workers does not fire)
  const editTools = [
    'edit_file',
    'write_file',
    'write_to_file',
    'replace_file_content',
    'multi_replace_file_content',
    'edit_file',
    'write_file',
    'replace_file_content',
  ];
  append({ step_index: step++, type: 'USER_INPUT', status: 'DONE', content: 'Edit single module serially' });
  for (let i = 0; i < editTools.length; i += 1) {
    append({
      step_index: step++,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [{ name: editTools[i], args: { Path: `/repo/mod/f${i % 3}.mjs` } }],
    });
  }

  const conv = {};
  const nudge1 = evaluateFleetPreInvocationNudge(conv, tp, { cid: 'conv_edit_blindspot' });
  const msg1 = nudge1?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(msg1, /\[MAGA Fleet · Exploration\] 8 consecutive inline read\/search\/command\/edit steps/);
  assert.match(msg1, /`worker`/);
  assert.equal(conv.fleetNudges.exploreIgnoredCount, 1);
  assert.equal(conv.fleetNudges.exploreMuted, false);

  // 2. Post-exit_plan_mode mixed read + edit streak (6 steps) triggers Exploration #2 -> auto-mutes after 2 ignores
  append({ step_index: step++, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'exit_plan_mode', args: { plan: 'p' } }] });
  for (let i = 0; i < 3; i += 1) {
    append({ step_index: step++, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', args: { Path: `/repo/mod/r${i}.mjs` } }] });
    append({ step_index: step++, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'edit_file', args: { Path: `/repo/mod/e${i}.mjs` } }] });
  }
  const nudge2 = evaluateFleetPreInvocationNudge(conv, tp, { cid: 'conv_edit_blindspot' });
  assert.match(
    nudge2?.injectSteps?.[0]?.systemMessage?.systemMessage || '',
    /\[MAGA Fleet · Exploration\] 6 consecutive inline read\/search\/command\/edit steps/
  );
  assert.equal(conv.fleetNudges.exploreIgnoredCount, 2);
  assert.equal(conv.fleetNudges.exploreMuted, true);

  // 3. Third inline streak without delegation stays auto-muted
  append({ step_index: step++, type: 'USER_INPUT', status: 'DONE', content: 'Keep editing inline' });
  for (let i = 0; i < 10; i += 1) {
    append({ step_index: step++, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'edit_file', args: { Path: '/repo/mod/main.mjs' } }] });
  }
  assert.equal(
    evaluateFleetPreInvocationNudge(conv, tp, { cid: 'conv_edit_blindspot' }),
    null,
    'Exploration nudge must stay muted after 2 ignored nudges'
  );

  // 4. Intervening invoke_subagent un-mutes cleanly so subsequent inline streak can nudge again
  append({ step_index: step++, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'worker' } }] });
  for (let i = 0; i < 6; i += 1) {
    append({ step_index: step++, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', args: { Path: `/repo/mod/after${i}.mjs` } }] });
  }
  const afterDelegate = evaluateFleetPreInvocationNudge(conv, tp, { cid: 'conv_edit_blindspot' });
  assert.match(afterDelegate?.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Fleet · Exploration\] 6 consecutive/);
  assert.equal(conv.fleetNudges.exploreIgnoredCount, 1);
  assert.equal(conv.fleetNudges.exploreMuted, false);

  // 5. Auto-mute again, then verify PreToolUse(invoke_subagent) in fleet-guards un-mutes persisted state
  fs.writeFileSync(env.prefsFile, JSON.stringify({ opusGateMode: 'semi', opusGateModel: 'opus' }), 'utf8');
  const hookOpts = {
    stateDir: env.stateDir,
    proposalsDir: env.proposalsDir,
    pluginDataDir: env.pluginDataDir,
    studioPrefsFile: env.prefsFile,
    quotaStateFile: env.quotaStateFile,
    fleetEnabled: true,
  };
  const cidGuard = 'conv_unmute_via_guard';
  fs.mkdirSync(env.pluginDataDir, { recursive: true });
  fs.writeFileSync(
    path.join(env.pluginDataDir, `${cidGuard}.json`),
    JSON.stringify({ fleetNudges: { exploreIgnoredCount: 2, exploreMuted: true } }),
    'utf8'
  );
  const preRes = evaluateHookEvent(
    { hookEventName: 'PreToolUse', conversationId: cidGuard, modelName: 'gemini-4-neon-xhigh', toolCall: { name: 'invoke_subagent', args: { TypeName: 'worker' } } },
    hookOpts
  );
  assert.deepEqual(preRes, { decision: 'allow' });
  const savedGuard = JSON.parse(fs.readFileSync(path.join(env.pluginDataDir, `${cidGuard}.json`), 'utf8'));
  assert.equal(savedGuard.fleetNudges.exploreIgnoredCount, 0);
  assert.equal(savedGuard.fleetNudges.exploreMuted, false);

  // 6. Plan-Exploration consolidation preserves exit_plan_mode Execution License
  const plan = '1. Edit module A\n2. Run pytest tests/test_mod.py\n3. Verify logs across 4 files.';
  const overwrite = buildPlanDelegationOverwrite(plan);
  assert.match(overwrite?.plan || '', /Execution license:/);
});

test('gate-check.mjs lazy role dispatch loads ONLY active event roles and stays <= 250 lines (Law 6)', async (t) => {
  const env = makeTempEnv('fleet-lazy-gate-');
  t.after(env.cleanup);

  const gateSrc = fs.readFileSync(GATE_CHECK_PATH, 'utf8');
  const gateLines = gateSrc.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').length;
  assert.ok(gateLines <= 250, `gate-check.mjs must stay <= 250 lines (got ${gateLines})`);
  assert.equal(
    /^\s*import\s+[\s\S]*?from\s+['"]\.\/roles\//m.test(gateSrc),
    false,
    'gate-check.mjs must NOT eagerly static-import ./roles/*'
  );

  fs.writeFileSync(env.prefsFile, JSON.stringify({ opusGateMode: 'semi', opusGateModel: 'opus' }), 'utf8');
  const hookSrc = [
    'let port;',
    'export function initialize(data) { port = data.port; }',
    'export async function resolve(specifier, context, nextResolve) {',
    '  const res = await nextResolve(specifier, context);',
    '  const idx = res.url.indexOf("/hooks/roles/");',
    '  if (idx !== -1) {',
    '    const tail = res.url.slice(idx + "/hooks/roles/".length).split(/[?#]/, 1)[0];',
    '    if (tail) port.postMessage(tail);',
    '  }',
    '  return res;',
    '}',
  ].join('\n');
  const traceRolesLoaded = (payload, extraOpts = {}) => {
    const driver = [
      "import module from 'node:module';",
      'const loaded = [];',
      'const { port1, port2 } = new MessageChannel();',
      'port1.on("message", (name) => loaded.push(name));',
      'port1.unref();',
      `module.register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(hookSrc)}), { data: { port: port2 }, transferList: [port2] });`,
      `const { evaluateHookEventAsync } = await import(${JSON.stringify(pathToFileURL(GATE_CHECK_PATH).href)});`,
      `const out = await evaluateHookEventAsync(${JSON.stringify(payload)}, ${JSON.stringify({
        stateDir: env.stateDir,
        proposalsDir: env.proposalsDir,
        pluginDataDir: env.pluginDataDir,
        studioPrefsFile: env.prefsFile,
        quotaStateFile: env.quotaStateFile,
        fleetEnabled: true,
        ...extraOpts,
      })});`,
      'await new Promise((r) => setTimeout(r, 15));',
      'process.stdout.write(JSON.stringify({ out, loaded: [...new Set(loaded)].sort() }) + "\\n");',
    ].join('\n');
    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', driver], { encoding: 'utf8' });
    return JSON.parse(stdout.trim().split('\n').pop());
  };

  // 1. Fast-skip paths load ZERO roles
  assert.deepEqual(traceRolesLoaded({ hookEventName: 'UnknownEvent', conversationId: 'conv_skip_1' }).loaded, []);
  assert.deepEqual(traceRolesLoaded({ hookEventName: 'PreInvocation', conversationId: 'bad' }).loaded, []);
  assert.deepEqual(
    traceRolesLoaded({ hookEventName: 'PreToolUse', conversationId: 'conv_skip_2', toolCall: { name: 'manage_task', args: {} } }).loaded,
    []
  );

  // 2. PreToolUse(swarm) loads ONLY swarm-model-guard.mjs
  const swarmRes = traceRolesLoaded({
    hookEventName: 'PreToolUse',
    conversationId: 'conv_lazy_swarm',
    toolCall: { name: 'swarm', args: { action: 'add', name: 'review-opus' } },
  });
  assert.deepEqual(swarmRes.loaded, ['swarm-model-guard.mjs']);
  assert.equal(swarmRes.out.decision, 'deny');

  // 3. PreInvocation loads ONLY escalation.mjs + fleet-nudges.mjs
  const preInvRes = traceRolesLoaded({ hookEventName: 'PreInvocation', conversationId: 'conv_lazy_preinv' });
  assert.deepEqual(preInvRes.loaded, ['escalation.mjs', 'fleet-nudges.mjs']);

  // 4. Stop (opusReviewEnabled) loads ONLY review-gate.mjs (note: review-gate imports roles/escalation.mjs)
  const stopRes = traceRolesLoaded({ hookEventName: 'Stop', conversationId: 'conv_lazy_stop', terminationReason: 'NO_TOOL_CALL' });
  assert.equal(stopRes.loaded.includes('review-gate.mjs'), true);
  assert.equal(stopRes.loaded.includes('fleet-nudges.mjs'), false);
  assert.equal(stopRes.loaded.includes('fleet-guards.mjs'), false);
  assert.equal(stopRes.loaded.includes('plan-license.mjs'), false);
  assert.equal(stopRes.loaded.includes('swarm-model-guard.mjs'), false);

  // 5. Async API + CLI stdin execution produce identical results
  const asyncRes = await evaluateHookEventAsync(
    { hookEventName: 'PreToolUse', conversationId: 'conv_cli_check', toolCall: { name: 'swarm', args: { action: 'add', name: 'review-opus' } } },
    { stateDir: env.stateDir, studioPrefsFile: env.prefsFile, fleetEnabled: true }
  );
  assert.equal(asyncRes.decision, 'deny');

  const cliOut = JSON.parse(
    execFileSync(process.execPath, [GATE_CHECK_PATH], {
      input: JSON.stringify({ hookEventName: 'PreToolUse', toolCall: { name: 'swarm', args: { action: 'add', name: 'review-opus' } } }),
      encoding: 'utf8',
    }).trim()
  );
  assert.equal(cliOut.decision, 'deny');
});

test('anchor-guard.mjs Stop hot path opens <cid>.db at most ONCE and stays < 1500 lines', { skip: !DatabaseSync }, (t) => {
  const env = makeTempEnv('anchor-single-db-');
  t.after(env.cleanup);

  const anchorLines = fs.readFileSync(ANCHOR_GUARD_PATH, 'utf8').replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').length;
  assert.ok(anchorLines < 1500, `anchor-guard.mjs must stay < 1500 lines (got ${anchorLines})`);

  let opens = 0;
  let closes = 0;
  class CountingDatabaseSync extends DatabaseSync {
    constructor(...args) {
      opens += 1;
      super(...args);
    }
    close() {
      closes += 1;
      return super.close();
    }
  }

  // 1. Parent conversation with 3 completed checkpoints: single DB open & G=3 notice queued
  const parentCid = 'conv_anchor_parent_1';
  createAnchorFixtureDb(env.conversationsDir, parentCid, { rootId: parentCid, checkpointCount: 3 });
  const baseOpts = {
    stateDir: env.stateDir,
    conversationsDir: env.conversationsDir,
    brainDir: env.brainDir,
    pluginDataDir: env.pluginDataDir,
    DatabaseSyncImpl: CountingDatabaseSync,
  };
  const stopRes = evaluateStopBoundary({ hookEventName: 'Stop', conversationId: parentCid }, baseOpts);
  assert.deepEqual(stopRes, {});
  assert.equal(opens, 1, 'Stop hot path must coalesce child-lineage + compactionGen into 1 SQLite open');
  assert.equal(closes, 1, 'opened SQLite handle must be closed cleanly');

  const savedState = JSON.parse(fs.readFileSync(path.join(env.pluginDataDir, `${parentCid}.json`), 'utf8'));
  assert.equal(savedState.lastNudgedCompactionGen, 3);
  assert.equal(savedState.pendingUserNotices.length, 1);

  // 2. Child detected via trajectory_metadata_blob: 1 DB open, skips compaction query & writes no state
  opens = 0;
  closes = 0;
  const childCid = 'conv_anchor_child_2';
  createAnchorFixtureDb(env.conversationsDir, childCid, { parentId: parentCid, rootId: parentCid, checkpointCount: 4 });
  assert.deepEqual(evaluateStopBoundary({ hookEventName: 'Stop', conversationId: childCid }, baseOpts), {});
  assert.equal(opens, 1);
  assert.equal(closes, 1);
  assert.equal(fs.existsSync(path.join(env.pluginDataDir, `${childCid}.json`)), false);

  // 3. Child flagged in payload skips SQLite completely (0 DB opens)
  opens = 0;
  closes = 0;
  assert.deepEqual(
    evaluateStopBoundary({ hookEventName: 'Stop', conversationId: childCid, isSubagent: true }, baseOpts),
    {}
  );
  assert.equal(opens, 0);
  assert.equal(closes, 0);
});

test('compact-check.mjs fast-exits before prefs/SQLite on non-NO_TOOL_CALL, invalid cid, subagent, or off mode', (t) => {
  const env = makeTempEnv('compact-fast-exit-');
  t.after(env.cleanup);

  const requestsDir = path.join(env.stateDir, 'auto-compact-requests');
  const opts = {
    stateDir: env.stateDir,
    conversationsDir: env.conversationsDir,
    requestsDir,
    pluginDataDir: env.pluginDataDir,
    studioPrefsFile: env.prefsFile,
  };

  // Write invalid prefs JSON to verify fast-exit paths never even fail or touch DB/requests
  fs.writeFileSync(env.prefsFile, JSON.stringify({ autoCompactMode: 'off' }), 'utf8');
  assert.deepEqual(
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: 'conv_fast_1', terminationReason: 'TOOL_CALL' }, opts),
    {}
  );
  assert.deepEqual(
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: '../bad', terminationReason: 'NO_TOOL_CALL' }, opts),
    {}
  );
  assert.deepEqual(
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: 'conv_fast_sub', isSubagent: true, terminationReason: 'NO_TOOL_CALL' }, opts),
    {}
  );
  assert.deepEqual(
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: 'conv_fast_off', terminationReason: 'NO_TOOL_CALL' }, opts),
    {}
  );
  assert.equal(fs.existsSync(requestsDir), false, 'fast-exit paths must not create auto-compact requests dir');
});
