import { withDomGlobals } from '../helpers/dom.mjs';
import { DatabaseSync } from 'node:sqlite';
import { encodeField, encodeLenField as pbBytes } from '../helpers/sqlite-proto.mjs';
import { MAX_CHILD_SEND_MESSAGE_CHARS } from '../../studio/plugin/maga-opus-gate/hooks/roles/subagent-wait.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { makeTempDir } from '../helpers/tmp.mjs';
import { parseConversationMetrics } from '../../core/daemon/metrics-db.mjs';
import { createMagaKernel } from '../../desktop/core/kernel.mjs';
import { resetBackgroundTaskStatusCache } from '../../core/daemon/services/bg-task-status.mjs';
import { buildDecisionInbox } from '../../core/daemon/services/inbox-service.mjs';
import { getOpusGateStatus, isSubagentConversationFromDb } from '../../core/daemon/services/opus-gate-service.mjs';
import { DEFAULT_LLM_SILENT_MS, INTER_STEP_GRACE_MS, SILENT_CACHE_TTL_MS, collectSubagentMetrics, resetSubagentMetricsCache } from '../../core/daemon/services/subagent-metrics.mjs';
import { createSubagentFooterRuntime } from '../../desktop/modules/subagent-footer.mjs';
import { buildSubagentMenu, renderSubSpeedPill, renderSubTaskPill } from '../../desktop/modules/subagent/pills.mjs';
import { collectEnrichedChildren, resetReduxStoreCache, computeLiveTaskState, createSubagentLifecycleStore, getSubagentDisplayMeta, isSubagentChildActive } from '../../desktop/modules/subagent/state.mjs';
import { evaluateHookEvent as evaluateAnchorHookEvent, evaluateLocksPreToolUse } from '../../studio/plugin/maga-anchors/hooks/anchor-guard.mjs';
import { evaluateHookEvent, resolveChildContext, evaluatePreflight, isChildConversation as isGateChild } from '../../studio/plugin/maga-opus-gate/hooks/gate-check.mjs';
import { loadPrefs } from '../../studio/plugin/maga-opus-gate/hooks/lib/quota-probe.mjs';
import { DEFAULT_STUDIO_PREFS, sanitizeStudioPrefs } from '../../studio/shared/prefs-schema.mjs';
import { createStepStreamModule } from '../../desktop/modules/step-stream.mjs';

function makeTempDirs(prefix = 'maga-fleet-', t = null) {
  const root = makeTempDir(prefix, t); const stateDir = path.join(root, 'state'); const pluginsDir = path.join(root, 'plugins');
  const proposalsDir = path.join(stateDir, 'opus-gate-proposals'); const pluginDataDir = path.join(stateDir, 'opus-gate-data'); const prefsFile = path.join(stateDir, 'studio-prefs.json');
  const quotaStateFile = path.join(stateDir, 'quota-state.json'); fs.mkdirSync(stateDir, { recursive: true }); fs.mkdirSync(pluginsDir, { recursive: true });
  return { root, stateDir, pluginsDir, proposalsDir, pluginDataDir, prefsFile, quotaStateFile, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function makeHookOpts(dirs, extra = {}) {
  return { stateDir: dirs.stateDir, proposalsDir: dirs.proposalsDir, pluginDataDir: dirs.pluginDataDir, studioPrefsFile: dirs.prefsFile, quotaStateFile: dirs.quotaStateFile, ...extra };
}

function createConvDb(conversationsDir, cid, { parentId = '', rootId = '', checkpointCount = 0 } = {}) {
  const dbPath = path.join(conversationsDir, `${cid}.db`); const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE trajectory_metadata_blob (data BLOB)'); db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER)'); const parts = [];
    if (parentId) parts.push(pbBytes(5, parentId));
    if (rootId) parts.push(pbBytes(6, rootId));
    db.prepare('INSERT INTO trajectory_metadata_blob (data) VALUES (?)').run(Buffer.concat(parts));
    for (let i = 0; i < checkpointCount; i += 1) { db.prepare('INSERT INTO steps (idx, step_type, status) VALUES (?, 23, 2)').run(i + 1); }
  } finally { db.close(); }
}
const pbVarint = (field, value) => encodeField(field, 0, value);

function pbTimestamp(sec) { return pbVarint(1, Math.floor(sec)); }

function buildRawSummary({ parentId, typeName, role }) {
  const spec = Buffer.concat([typeName ? pbBytes(1, typeName) : Buffer.alloc(0), role ? pbBytes(2, role) : Buffer.alloc(0)]);
  const meta = Buffer.concat([parentId ? pbBytes(5, parentId) : Buffer.alloc(0), parentId ? pbBytes(6, parentId) : Buffer.alloc(0), pbBytes(8, spec)]);
  return pbBytes(17, meta);
}

function createMinimalConvDb(dbPath, { stepIdx = 1, stepStatus = 3, toolName = '', cmd = '', startedAtSec = 0 } = {}) {
  const stepType = toolName === 'run_command' ? 12 : 15;
  const args = cmd ? { CommandLine: cmd } : {};
  createMultiStepConvDb(dbPath, [{ idx: stepIdx, stepType, status: stepStatus, toolName, args, startedAtSec }], 'Gemini 4 Hydrogen (XHigh)');
}
const createFooter = () => createSubagentFooterRuntime({
  motionThemes: () => ({ dotColorFor: () => '#4F46E5' }), shortenModelName: s => s, shortenEffortBadge: s => s, studioPrefs: { get: () => ({ subagentFooterEnabled: true, motionLevel: 'off' }), subscribe: () => () => {} }
});

function withJsdom(t, html, url, fn) {
  const { window } = new JSDOM(html, { url, pretendToBeVisual: true }); const { history, PopStateEvent, MouseEvent, WheelEvent, MutationObserver, getComputedStyle } = window;
  withDomGlobals(t, { window, history, PopStateEvent, MouseEvent, WheelEvent, MutationObserver, getComputedStyle, requestAnimationFrame: cb => setTimeout(() => cb(Date.now()), 0), cancelAnimationFrame: clearTimeout });
  t.after(() => window.close());
  return fn(window, window.document);
}

function checkFields(actual, expected) { for (const [key, value] of Object.entries(expected)) assert.equal(actual[key], value, key); }

test('fleetDelegationEnabled controls delegation while local recovery stays active', t => {
  assert.equal(DEFAULT_STUDIO_PREFS.fleetDelegationEnabled, true); assert.equal(sanitizeStudioPrefs({}).fleetDelegationEnabled, true);
  assert.equal(sanitizeStudioPrefs({ fleetDelegationEnabled: false }).fleetDelegationEnabled, false); const dirs = makeTempDirs('fleet-toggle-', t); const opts = makeHookOpts(dirs);
  fs.writeFileSync(dirs.prefsFile, JSON.stringify({ opusGateMode: 'semi' }), 'utf8'); assert.equal(loadPrefs(dirs.prefsFile).fleetDelegationEnabled, true);
  fs.writeFileSync(dirs.prefsFile, JSON.stringify({ opusGateMode: 'semi', fleetDelegationEnabled: false }), 'utf8'); assert.equal(loadPrefs(dirs.prefsFile).fleetDelegationEnabled, false);
  const cidOff = 'conv_fleet_toggle_off_1';
  const exitPlan = conversationId => evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId, toolCall: { name: 'exit_plan_mode', args: { plan: 'Run a remote smoke test.' } } }, opts);
  const local = exitPlan(cidOff);
  assert.equal(local.decision, 'allow');
  assert.match(local.overwrite.plan, /Execution license: Resolve routine/);
  assert.doesNotMatch(local.overwrite.plan, /invoke_subagent|Offload hint|Lane:/);
  fs.writeFileSync(dirs.prefsFile, JSON.stringify({ opusGateMode: 'semi', fleetDelegationEnabled: true }), 'utf8');
  assert.match(exitPlan('conv_fleet_toggle_on_1').overwrite.plan, /invoke_subagent/);
});

test('Hook source exclusion: opus-gate & anchor-guard skip subagents for reviews/handoffs while keeping locks.json protection', t => {
  const root = makeTempDir('agy-subagent-hook-', t); const stateDir = path.join(root, 'state'); const conversationsDir = path.join(root, 'conversations');
  const brainDir = path.join(root, 'brain'); const repoDir = path.join(root, 'repo'); const proposalsDir = path.join(stateDir, 'opus-gate-proposals');
  const gateDataDir = path.join(stateDir, 'opus-gate-data'); const anchorDataDir = path.join(stateDir, 'anchors-data');
  for (const d of [stateDir, conversationsDir, brainDir, repoDir, proposalsDir, gateDataDir, anchorDataDir]) { fs.mkdirSync(d, { recursive: true }); }
  const cidRoot = 'aaaaaaaa-1111-4111-8111-111111111111'; const cidChildByParent = 'bbbbbbbb-2222-4222-8222-222222222222'; const cidChildByRoot = 'cccccccc-3333-4333-8333-333333333333';
  fs.writeFileSync(path.join(stateDir, 'studio-prefs.json'), JSON.stringify({ schema: 2, opusGateMode: 'semi', anchorsMode: 'semi' }), 'utf8');
  createConvDb(conversationsDir, cidRoot, { parentId: '', rootId: cidRoot, checkpointCount: 3 });
  createConvDb(conversationsDir, cidChildByParent, { parentId: cidRoot, rootId: cidRoot, checkpointCount: 4 });
  createConvDb(conversationsDir, cidChildByRoot, { parentId: '', rootId: cidRoot, checkpointCount: 4 }); assert.equal(isGateChild(cidRoot, null, { conversationsDir }), false);
  assert.equal(isGateChild(cidChildByParent, null, { conversationsDir }), true); assert.equal(isGateChild(cidChildByRoot, null, { conversationsDir }), true);
  assert.equal(isGateChild('dddddddd-4444-4444-8444-444444444444', { parentConversationId: cidRoot }, { conversationsDir }), true);
  const gateOpts = {
    stateDir, conversationsDir, proposalsDir, pluginDataDir: gateDataDir, gitSummary: { gitRoot: repoDir, changedFiles: ['src/auth.mjs', 'src/a.mjs', 'src/b.mjs', 'src/c.mjs'], changedLines: 220, diffHash: 'hash-sub-1' },
    now: 1_760_000_500_000
  };
  evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cidChildByParent, cwd: repoDir, toolCall: { name: 'write_file', args: { Path: path.join(repoDir, 'implementation_plan.md'), Content: '# Plan\n' } } }, gateOpts);
  const stopRes = evaluateHookEvent({ hookEventName: 'Stop', conversationId: cidChildByParent, cwd: repoDir, terminationReason: 'NO_TOOL_CALL' }, gateOpts); assert.deepEqual(stopRes, {});
  assert.equal(fs.existsSync(path.join(proposalsDir, `${cidChildByParent}.json`)), false);
  const preflightChild = evaluatePreflight({ kind: 'stop', cid: cidChildByRoot, reason: 'check' }, gateOpts); assert.equal(preflightChild.action, 'skip');
  assert.equal(preflightChild.reason, 'subagent_conversation'); assert.equal(fs.existsSync(path.join(proposalsDir, `${cidChildByRoot}.json`)), false);
  evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cidRoot, cwd: repoDir, toolCall: { name: 'write_file', args: { Path: path.join(repoDir, 'implementation_plan.md'), Content: '# Root Plan\n' } } }, gateOpts);
  assert.equal(fs.existsSync(path.join(proposalsDir, `${cidRoot}.json`)), true, 'root chat must still publish proposal');
  const anchorOpts = { stateDir, conversationsDir, brainDir, pluginDataDir: anchorDataDir, opusProposalsDir: proposalsDir, lang: 'zh' };
  for (let i = 0; i < 4; i += 1) {
    evaluateAnchorHookEvent({ hookEventName: 'PostToolUse', conversationId: cidChildByParent, cwd: repoDir, toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } }, error: 'Command exited with code 1' }, anchorOpts);
  }
  assert.equal(fs.existsSync(path.join(proposalsDir, `${cidChildByParent}.json`)), false, 'subagent action_loop must not create opus-gate proposal');
  const anchorStopChild = evaluateAnchorHookEvent({ hookEventName: 'Stop', conversationId: cidChildByParent, cwd: repoDir }, anchorOpts);
  assert.deepEqual(anchorStopChild, {}, 'subagent must not emit G>=3 handoff notice'); fs.mkdirSync(path.join(repoDir, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, '.agents', 'locks.json'), JSON.stringify({ lockedFiles: [{ path: 'config/prod.env', quote: 'Frozen' }] }), 'utf8');
  const lockRes = evaluateLocksPreToolUse({ hookEventName: 'PreToolUse', conversationId: cidChildByParent, cwd: repoDir, toolCall: { name: 'edit_file', args: { Path: path.join(repoDir, 'config', 'prod.env') } } }, anchorOpts);
  assert.equal(lockRes.decision, 'force_ask', 'locks.json PreToolUse guard must remain active for subagents');
});

test('Daemon defense-in-depth: inbox & getOpusGateStatus suppress finished/legacy subagent proposals & verdicts while keeping root reviews & blocking subagent questions', async t => {
  const root = makeTempDir('agy-subagent-inbox-', t); const stateDir = path.join(root, 'state'); const conversationsDir = path.join(root, 'conversations');
  const brainDir = path.join(root, 'brain'); const nativeProjectsDir = path.join(root, 'native-projects'); const convWtDir = path.join(stateDir, 'conv-worktrees');
  const proposalsDir = path.join(stateDir, 'opus-gate-proposals'); const pluginDataDir = path.join(stateDir, 'opus-gate-data');
  for (const d of [stateDir, conversationsDir, brainDir, nativeProjectsDir, convWtDir, proposalsDir, pluginDataDir]) { fs.mkdirSync(d, { recursive: true }); }
  const now = 1_760_000_600_000; const cidRoot = '11111111-aaaa-4111-8111-111111111111'; const cidOtherRoot = '66666666-ffff-4666-8666-666666666666';
  const cidFinishedSubInList = '22222222-bbbb-4222-8222-222222222222'; const cidLegacySubOffList = '33333333-cccc-4333-8333-333333333333';
  const cidSubVerdict = '44444444-dddd-4444-8444-444444444444'; const cidWaitingSub = '55555555-eeee-4555-8555-555555555555';
  createConvDb(conversationsDir, cidRoot, { parentId: '', rootId: cidRoot }); createConvDb(conversationsDir, cidLegacySubOffList, { parentId: cidRoot, rootId: cidRoot });
  createConvDb(conversationsDir, cidSubVerdict, { parentId: cidRoot, rootId: cidRoot }); assert.equal(isSubagentConversationFromDb(cidRoot, { conversationsDir }), false);
  assert.equal(isSubagentConversationFromDb(cidLegacySubOffList, { conversationsDir }), true);
  for (const [cid, reason] of [[cidRoot, 'Root chat ready for review'], [cidFinishedSubInList, 'Finished subagent proposal in live list'], [cidLegacySubOffList, 'Legacy subagent proposal omitted from live list']]) {
    fs.writeFileSync(path.join(proposalsDir, `${cid}.json`), JSON.stringify({ kind: 'stop', reason, diffHash: `dh-${cid.slice(0, 8)}`, ts: now - 30_000, dismissed: false }), 'utf8');
  }
  fs.writeFileSync(path.join(pluginDataDir, `${cidSubVerdict}.json`), JSON.stringify({ lastVerdict: 'HOLD', lastAuditedAt: now - 60_000, lastReviewerModel: 'opus' }), 'utf8');
  const rootStatus = getOpusGateStatus({ cascadeId: cidRoot }, { stateDir, proposalsDir, conversationsDir, now });
  assert.ok(rootStatus.proposal, 'root conversation proposal must stay visible');
  const subStatusByDb = getOpusGateStatus({ cascadeId: cidLegacySubOffList }, { stateDir, proposalsDir, conversationsDir, now });
  assert.equal(subStatusByDb.proposal, null, 'subagent proposal must be suppressed by DB check');
  const subStatusByHint = getOpusGateStatus({ cascadeId: cidFinishedSubInList, parentConversationId: cidRoot }, { stateDir, proposalsDir, conversationsDir, now });
  assert.equal(subStatusByHint.proposal, null, 'subagent proposal must be suppressed by parentConversationId hint');
  const liveConversations = [
    { id: cidRoot, title: 'Main Coordinator', status: 'IDLE', lastModifiedTime: now - 5000, waitingSteps: [] },
    { id: cidOtherRoot, title: 'Other Active Parent', status: 'RUNNING', lastModifiedTime: now - 2000, waitingSteps: [] },
    { id: cidFinishedSubInList, title: 'Finished Parallel Worker', parentConversationId: cidRoot, status: 'IDLE', lastModifiedTime: now - 20_000, waitingSteps: [] },
    {
      id: cidWaitingSub, title: 'Blocked Subagent', parentConversationId: cidOtherRoot, status: 'WAITING', lastModifiedTime: now - 1000,
      waitingSteps: [{ stepIndex: 3, toolName: 'ask_question', interactionCase: 'askQuestion', questions: [{ question: 'Confirm schema?' }] }]
    }
  ];
  const inbox = await buildDecisionInbox({ liveConversations }, { authorizedDirs: [], nativeProjectsDir, convWtDir, brainDir, conversationsDir, stateDir, proposalsDir, pluginDataDir, skipGitScan: true, now });
  assert.equal(inbox.ok, true); const reviews = inbox.items.filter(it => it.kind === 'review');
  assert.equal(reviews.length, 1, 'only top-level root review should appear; all 3 subagent review items suppressed'); assert.equal(reviews[0].cid, cidRoot);
  assert.equal(inbox.counts.question, 1, 'waiting subagent blocking question must still bubble up'); assert.equal(inbox.items.find(it => it.kind === 'question')?.cid, cidWaitingSub);
});

test('metrics-db extracts subagentSpec.role and lastModifiedMs from raw_summary and prioritizes active/newest children', () => {
  const rootDir = makeTempDir('agy-sub-metrics-');
  try {
    const convDir = path.join(rootDir, 'conversations'); fs.mkdirSync(convDir, { recursive: true }); const parentId = '11111111-1111-4111-8111-111111111111';
    const kidA = '22222222-2222-4222-8222-222222222222'; const kidB = '33333333-3333-4333-8333-333333333333'; createMinimalConvDb(path.join(convDir, `${parentId}.db`));
    createMinimalConvDb(path.join(convDir, `${kidA}.db`));
    createMinimalConvDb(path.join(convDir, `${kidB}.db`)); const sumDb = new DatabaseSync(path.join(rootDir, 'conversation_summaries.db'));
    try {
      sumDb.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT,
          agent_name TEXT,
          status TEXT,
          not_fully_idle INTEGER,
          killed INTEGER,
          parent_conversation_id TEXT,
          last_modified_time TEXT,
          raw_summary BLOB
        );
      `);
      const ins = sumDb.prepare(`
        INSERT INTO conversation_summaries
        (conversation_id, title, agent_name, status, not_fully_idle, killed, parent_conversation_id, last_modified_time, raw_summary)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      ins.run(kidA, '', 'worker', 'CASCADE_RUN_STATUS_IDLE', 0, 0, parentId, '2026-12-07 15:10:00+00:00', buildRawSummary({ parentId, typeName: 'worker', role: 'Tunnel Watchdog Worker' }));
      ins.run(kidB, '', 'runner', 'CASCADE_RUN_STATUS_RUNNING', 1, 0, parentId, '2026-12-07 15:30:00+00:00', buildRawSummary({ parentId, typeName: 'runner', role: 'MAGA Codex E2E Runner' }));
    } finally { sumDb.close(); }
    const parsed = parseConversationMetrics(parentId, convDir); assert.ok(parsed && parsed.hasData); assert.equal(parsed.stats.children.length, 2);
    assert.equal(parsed.stats.children[0].id, kidB, 'running child sorted first'); assert.equal(parsed.stats.children[0].role, 'MAGA Codex E2E Runner');
    assert.ok(parsed.stats.children[0].lastModifiedMs > parsed.stats.children[1].lastModifiedMs); assert.equal(parsed.stats.children[1].role, 'Tunnel Watchdog Worker');
  } finally { fs.rmSync(rootDir, { recursive: true, force: true }); }
});

test('subagent-metrics uses per-step startedAtMs and exact task-<stepIdx>.log without bleed from older task logs', () => {
  resetSubagentMetricsCache(); resetBackgroundTaskStatusCache(); const rootDir = makeTempDir('agy-sub-task-ts-');
  try {
    const convDir = path.join(rootDir, 'conversations'); const brainDir = path.join(rootDir, 'brain'); const cid = '44444444-4444-4444-8444-444444444444';
    const tasksDir = path.join(brainDir, cid, '.system_generated', 'tasks'); fs.mkdirSync(convDir, { recursive: true }); fs.mkdirSync(tasksDir, { recursive: true });
    const nowMs = 1_796_660_000_000; const oldLogSec = Math.floor((nowMs - 20 * 60_000) / 1000); const activeStartSec = Math.floor((nowMs - 25_000) / 1000);
    const activeLogMtimeSec = Math.floor((nowMs - 4_000) / 1000); const oldLog = path.join(tasksDir, 'task-10.log'); const curLog = path.join(tasksDir, 'task-115.log');
    fs.writeFileSync(oldLog, 'old finished output\n'); fs.writeFileSync(curLog, 'running test output\n'); fs.utimesSync(oldLog, oldLogSec, oldLogSec);
    fs.utimesSync(curLog, activeLogMtimeSec, activeLogMtimeSec); const dbPath = path.join(convDir, `${cid}.db`);
    createMinimalConvDb(dbPath, { stepIdx: 115, stepStatus: 1, toolName: 'run_command', cmd: 'npm test', startedAtSec: activeStartSec });
    fs.utimesSync(dbPath, activeStartSec, activeStartSec);
    const res = collectSubagentMetrics({ cascadeId: cid }, { conversationsDir: convDir, brainDir, summariesDbPath: '', now: nowMs });
    checkFields(res, { ok: true, state: 'bg-running', activeBgCount: 1 }); assert.equal(res.bgTasks[0].stepIdx, 115);
    assert.equal(res.bgTasks[0].elapsedMs, 25_000, 'elapsed uses step 115 createdAt instead of 20m-old task-10.log');
    assert.equal(res.bgTasks[0].silentMs, 4_000, 'silent uses task-115.log mtime');
  } finally { fs.rmSync(rootDir, { recursive: true, force: true }); }
});

test('subagent lifecycle immediately retires completed children and keeps history collapsed in menu', () => {
  const now = 1_800_000_000_000; const store = createSubagentLifecycleStore();
  const children = collectEnrichedChildren('parent-1', {
    metricsPayload: {
      cascadeId: 'parent-1',
      stats: {
        children: [
          { id: 'c-run', role: 'E2E Runner', agentName: 'runner', running: true, calls: 5, outTok: 900, lastModifiedMs: now - 5_000 },
          { id: 'c-fresh', role: 'Plugin Worker', agentName: 'worker', running: false, calls: 4, outTok: 600, lastModifiedMs: now - 1_000 },
          { id: 'c-old', role: 'Ancient Scout', agentName: 'scout', running: false, calls: 3, outTok: 200, lastModifiedMs: now - 25 * 60_000 },
          { id: 'c-swarm', role: 'Swarm Worker (review-opus)', agentName: 'review-opus', running: false, killed: true, calls: 2, outTok: 300, lastModifiedMs: now - 10_000 }
        ]
      }
    },
    now
  });
  assert.deepEqual(getSubagentDisplayMeta(children.find(c => c.id === 'c-fresh')), { primary: 'Plugin Worker', tag: 'worker', full: 'Plugin Worker (worker)' });
  assert.deepEqual(getSubagentDisplayMeta(children.find(c => c.id === 'c-swarm')), { primary: 'review-opus', tag: 'swarm', full: 'Swarm Worker (review-opus)' });
  const c1 = store.classify(children, { auxOpen: false, activeTabId: '' }); assert.equal(c1.shouldShowMainPill, true); assert.deepEqual(c1.active.map(c => c.id), ['c-run']);
  assert.deepEqual(c1.unreadDone, []); assert.deepEqual(c1.relevant.map(c => c.id), ['c-run']);
  assert.equal(c1.history.length, 3, 'freshly completed, aged-out, and killed children move immediately into collapsed history');
  const menuDom = new JSDOM('<!doctype html><html><body></body></html>'); const menuDoc = menuDom.window.document;
  try {
    const collapsedHost = menuDoc.createElement('div'); collapsedHost.appendChild(buildSubagentMenu({ ...c1, showHistory: false, doc: menuDoc }));
    assert.match(collapsedHost.textContent || '', /E2E Runner/);
    assert.equal((collapsedHost.textContent || '').includes('Plugin Worker'), false, 'completed child stays hidden in history until expanded');
    assert.equal(collapsedHost.querySelector('[data-agy-sub-clear-done="1"]'), null); assert.ok(collapsedHost.querySelector('[data-agy-toggle-sub-history="1"]'));
    assert.equal((collapsedHost.textContent || '').includes('Ancient Scout'), false, 'history rows stay hidden until expanded'); const expandedHost = menuDoc.createElement('div');
    expandedHost.appendChild(buildSubagentMenu({ ...c1, showHistory: true, doc: menuDoc })); assert.match(expandedHost.textContent || '', /Plugin Worker/);
    assert.match(expandedHost.textContent || '', /Ancient Scout/);
  } finally { menuDom.window.close(); }
  const onlyDone = children.map(c => (c.id === 'c-run' ? { ...c, running: false, state: 'done' } : c)); const cOpen = store.classify(onlyDone, { auxOpen: true, activeTabId: 'c-fresh' });
  assert.equal(cOpen.shouldShowMainPill, false, 'main pill exits immediately when no subagent is active'); assert.deepEqual(cOpen.relevant, []);
  const cClosed = store.classify(onlyDone, { auxOpen: false, activeTabId: '' }); assert.equal(cClosed.shouldShowMainPill, false);
});

test('subagent split-pane auto-follow re-engages .agy-scroll-bottom unless user scrolled up, and Overview div[data-testid="subagent-node"] hands off cleanly', async t => {
  await withJsdom(t, `<!doctype html><html><body> <button data-testid="toggle-overview-panel" aria-pressed="true"></button> <button data-testid="toggle-aux-sidebar" aria-expanded="false"></button> <div data-testid="overview-panel-host">
    <div data-testid="overview-panel"> <div data-testid="subagent-node" data-cascade-id="sub-live-1">MAGA Codex Runner</div> </div> </div> <div data-testid="aux-pane-split"> <div></div><div></div> <div>
    <div data-testid="subagent-tab-conversation" data-cascade-id="sub-live-1"> <div data-autoscroll-overlay-host="true"> <div data-testid="autoscroll-viewport"></div>
    <button class="agy-scroll-bottom opacity-100" aria-hidden="false"></button> </div> </div> <div data-testid="subagent-tab-composer"> <div class="agy-composer-footer"><div><button></button></div><div></div></div> </div>
    </div> </div> </body></html>`, 'http://127.0.0.1/c/parent-live?tab=subagent_convo__sub-live-1', async (win, doc) => {
    const ovBtn = doc.querySelector('[data-testid="toggle-overview-panel"]'); const auxBtn = doc.querySelector('[data-testid="toggle-aux-sidebar"]');
    const ovPanel = doc.querySelector('[data-testid="overview-panel"]'); const ovSubNode = doc.querySelector('div[data-testid="subagent-node"]');
    const scrollBtn = doc.querySelector('.agy-scroll-bottom'); const vp = doc.querySelector('[data-testid="autoscroll-viewport"]'); let scrollBottomClicks = 0;
    scrollBtn.addEventListener('click', () => { scrollBottomClicks += 1; scrollBtn.setAttribute('aria-hidden', 'true'); scrollBtn.className = 'agy-scroll-bottom opacity-0 pointer-events-none'; });
    ovBtn.addEventListener('click', () => { const next = ovBtn.getAttribute('aria-pressed') !== 'true'; ovBtn.setAttribute('aria-pressed', next ? 'true' : 'false'); if (!next) ovPanel.remove(); });
    auxBtn.addEventListener('click', () => { const next = auxBtn.getAttribute('aria-expanded') !== 'true'; auxBtn.setAttribute('aria-expanded', next ? 'true' : 'false'); });
    win.__agProjectCall = async () => ({
      ok: true, hasData: true, state: 'bg-running', running: true, llmRunning: false, activeBgCount: 1, silentMs: 2000,
      bgTasks: [{ stepIdx: 12, toolName: 'run_command', detail: 'npm test', elapsedMs: 10000, silentMs: 2000, effectiveStaleMs: 180000, isStale: false }]
    });
    const rt = createFooter();
    try {
      rt.sync(); await new Promise(r => setTimeout(r, 20)); assert.equal(ovSubNode.getAttribute('data-agy-sub-node-state'), 'bg-running');
      assert.match(ovSubNode.getAttribute('title') || '', /npm test/); ovSubNode.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
      assert.equal(ovBtn.getAttribute('aria-pressed'), 'false', 'Overview closes immediately'); await new Promise(r => setTimeout(r, 40));
      assert.equal(auxBtn.getAttribute('aria-expanded'), 'true', 'Aux opens via fallback performOpenSubagent even though Overview node unmounted');
      assert.ok(scrollBottomClicks >= 1, 'Auto-follow clicks visible .agy-scroll-bottom when user has not scrolled up');
      const innerBtn = doc.createElement('button'); vp.appendChild(innerBtn);
      innerBtn.dispatchEvent(new win.Event('pointerdown', { bubbles: true })); scrollBtn.setAttribute('aria-hidden', 'false'); scrollBtn.className = 'agy-scroll-bottom opacity-100';
      await new Promise(r => setTimeout(r, 190)); const beforeInner = scrollBottomClicks; rt.sync();
      assert.equal(scrollBottomClicks, beforeInner + 1, 'Clicking inner content button must not break auto-follow'); const beforeDetach = scrollBottomClicks;
      vp.dispatchEvent(new win.WheelEvent('wheel', { deltaY: -120, bubbles: true })); scrollBtn.setAttribute('aria-hidden', 'false'); scrollBtn.className = 'agy-scroll-bottom opacity-100';
      rt.sync(); assert.equal(scrollBottomClicks, beforeDetach, 'Auto-follow yields after user scrolls up'); scrollBtn.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
      assert.equal(scrollBottomClicks, beforeDetach + 1); scrollBtn.setAttribute('aria-hidden', 'false'); scrollBtn.className = 'agy-scroll-bottom opacity-100'; rt.sync();
      assert.equal(scrollBottomClicks, beforeDetach + 2, 'Auto-follow resumes after user returns to bottom'); const taskEl = doc.createElement('span');
      const taskData = { activeBgCount: 1, state: 'bg-running', bgTasks: [{ elapsedMs: 10_000, silentMs: 175_000, effectiveStaleMs: 180_000, isStale: false, detail: 'pytest' }] };
      renderSubTaskPill(taskEl, taskData, { liveDeltaMs: 3_000 }); assert.match(taskEl.innerHTML, /0:13/); assert.equal(taskEl.getAttribute('data-agy-task-state'), 'running');
      renderSubTaskPill(taskEl, taskData, { liveDeltaMs: 6_000 }); assert.match(taskEl.innerHTML, /0:16/); assert.equal(taskEl.getAttribute('data-agy-task-state'), 'stale');
    } finally { rt.dispose(); }
  });
});

test('MagaKernel routes subagent-tab-conversation mutations to subagent+stream, and step-stream protects active subagent collapsibles', async t => {
  await withJsdom(t, `<!doctype html><html><body> <div data-testid="subagent-tab-conversation" data-agy-sub-active="1"> <div> <button data-testid="worked-for-collapsible" aria-expanded="true"><span>Worked for 12s</span></button> <div>
    <button data-testid="tool-group-collapsible" aria-expanded="true"><span>Running command</span></button> <div><span>output</span></div> </div> </div> </div>
    <div data-testid="subagent-tab-composer"><div class="agy-composer-footer"></div></div> </body></html>`, 'http://127.0.0.1/c/conv-sub-stream', async (win, doc) => {
    const subConv = doc.querySelector('[data-testid="subagent-tab-conversation"]'); const workedBtn = doc.querySelector('[data-testid="worked-for-collapsible"]');
    const toolBtn = doc.querySelector('[data-testid="tool-group-collapsible"]');
    toolBtn.__reactFiber$test = { memoizedProps: { steps: [{ status: 8 }] }, return: null }; let workedClicks = 0;
    let toolClicks = 0;
    workedBtn.addEventListener('click', () => { workedClicks += 1; workedBtn.setAttribute('aria-expanded', workedBtn.getAttribute('aria-expanded') === 'true' ? 'false' : 'true'); });
    toolBtn.addEventListener('click', () => { toolClicks += 1; toolBtn.setAttribute('aria-expanded', toolBtn.getAttribute('aria-expanded') === 'true' ? 'false' : 'true'); });
    const rtStub = {
      FEAT: { stepUnfold: true, collapseAnim: false, runningTimer: false, codeFold: false }, L: (_zh, en) => en, frame: cb => setTimeout(cb, 0), state: { disposed: false }, setLeafText: (el, txt) => { el.textContent = txt; },
      syncAttrTargetSet: () => {}, isTrustedClick: () => false
    };
    const stepStream = createStepStreamModule(rtStub); stepStream.sync(); assert.equal(workedClicks, 0, 'Active subagent worked-for-collapsible must not auto-collapse');
    assert.equal(toolClicks, 0, 'Status=8 (GENERATING) tool-group-collapsible must not auto-collapse'); stepStream.dispose(); const kernel = createMagaKernel({ minStreamSyncGapMs: 5 });
    const seenTopics = [];
    kernel.register({ id: 'probe', topics: ['stream', 'subagent', 'composer'], write: snap => seenTopics.push(Array.from(snap.topics).sort().join(',')) }); kernel.start();
    seenTopics.length = 0; const msg = doc.createElement('div'); msg.textContent = 'step update'; subConv.appendChild(msg); const deadline = Date.now() + 300;
    while (seenTopics.length === 0 && Date.now() < deadline) { await new Promise(r => setTimeout(r, 10)); }
    assert.ok(seenTopics.some(t => t.includes('stream') && t.includes('subagent') && !t.includes('composer')), `Expected subagent+stream without composer, got: ${JSON.stringify(seenTopics)}`);
    kernel.dispose();
  });
});

test('collectSubagentMetrics expires llmRunning cache on unchanged DB/WAL stamp, transitions to silent/done at >=15m, and recovers when DB/WAL advances', t => {
  assert.equal(DEFAULT_LLM_SILENT_MS, 15 * 60 * 1000); assert.equal(SILENT_CACHE_TTL_MS, 15_000); resetSubagentMetricsCache(); resetBackgroundTaskStatusCache();
  const root = makeTempDir('agy-sub-llm-silent-', t); const convDir = path.join(root, 'conversations'); const brainDir = path.join(root, 'brain');
  const sumDbPath = path.join(root, 'conversation_summaries.db'); fs.mkdirSync(convDir, { recursive: true }); fs.mkdirSync(brainDir, { recursive: true });
  const cidSilent = '55555555-5555-4555-8555-555555555555'; const cidCorroborated = '66666666-6666-4666-8666-666666666666'; const cidMissing = '77777777-7777-4777-8777-777777777777';
  const baseNow = 1_800_000_000_000; const dbSilent = path.join(convDir, `${cidSilent}.db`); const dbCorroborated = path.join(convDir, `${cidCorroborated}.db`);
  createMinimalConvDb(dbSilent, { stepIdx: 5, stepStatus: 2 }); createMinimalConvDb(dbCorroborated, { stepIdx: 5, stepStatus: 2 });
  fs.utimesSync(dbSilent, new Date(baseNow - 10_000), new Date(baseNow - 10_000)); fs.utimesSync(dbCorroborated, new Date(baseNow - 10_000), new Date(baseNow - 10_000));
  const sumDb = new DatabaseSync(sumDbPath);
  try {
    sumDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        status TEXT,
        not_fully_idle INTEGER,
        killed INTEGER
      );
    `);
    sumDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run(cidSilent, 'CASCADE_RUN_STATUS_RUNNING', 1, 0);
    sumDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run(cidCorroborated, 'CASCADE_RUN_STATUS_IDLE', 0, 0);
  } finally { sumDb.close(); }
  const missingRes = collectSubagentMetrics({ cascadeId: cidMissing }, { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: baseNow });
  checkFields(missingRes, { ok: true, hasData: false, state: 'done' }); let openCount = 0;
  class CountingDb extends DatabaseSync { constructor(loc, opts) { openCount += 1; super(loc, opts); } }
  const r1 = collectSubagentMetrics({ cascadeId: cidSilent }, { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: baseNow, DatabaseSyncImpl: CountingDb });
  checkFields(r1, { ok: true, hasData: true, state: 'running', running: true, llmRunning: true, activeBgCount: 0, silentMs: 0 }); assert.equal(r1.lastActivityMs, baseNow - 10_000);
  assert.equal(r1.serverNowMs, baseNow); const opensAfterCold = openCount; assert.ok(opensAfterCold > 0); const tSilent = baseNow + DEFAULT_LLM_SILENT_MS;
  const r2 = collectSubagentMetrics({ cascadeId: cidSilent }, { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: tSilent, DatabaseSyncImpl: CountingDb });
  assert.equal(r2.state, 'silent'); assert.equal(r2.running, false, 'silent must NOT be counted as running'); assert.equal(r2.llmRunning, false); assert.equal(r2.hasData, true);
  assert.equal(r2.silentMs, DEFAULT_LLM_SILENT_MS + 10_000); assert.equal(r2.lastActivityMs, baseNow - 10_000); assert.equal(r2.serverNowMs, tSilent);
  assert.equal(openCount, opensAfterCold, 'cache expiry on unchanged DB must not re-open SQLite');
  const r2Cached = collectSubagentMetrics({ cascadeId: cidSilent }, { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: tSilent + 5_000, DatabaseSyncImpl: CountingDb });
  assert.equal(r2Cached.serverNowMs, tSilent, 'silent cache holds within 15s TTL');
  const r2Tick = collectSubagentMetrics({ cascadeId: cidSilent }, { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: tSilent + SILENT_CACHE_TTL_MS, DatabaseSyncImpl: CountingDb });
  assert.equal(r2Tick.state, 'silent');
  assert.equal(r2Tick.serverNowMs, tSilent + SILENT_CACHE_TTL_MS); assert.equal(r2Tick.silentMs, DEFAULT_LLM_SILENT_MS + 10_000 + SILENT_CACHE_TTL_MS);
  assert.equal(openCount, opensAfterCold, 'silent 15s cache refresh on unchanged DB must not re-open SQLite'); const tRecover = tSilent + 60_000;
  fs.utimesSync(dbSilent, new Date(tRecover - 2_000), new Date(tRecover - 2_000));
  const rRecover = collectSubagentMetrics({ cascadeId: cidSilent }, { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: tRecover });
  checkFields(rRecover, { state: 'running', running: true, llmRunning: true, silentMs: 0 }); assert.equal(rRecover.lastActivityMs, tRecover - 2_000);
  const c1 = collectSubagentMetrics({ cascadeId: cidCorroborated }, { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: baseNow }); assert.equal(c1.state, 'running');
  const c2 = collectSubagentMetrics({ cascadeId: cidCorroborated }, { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: tSilent });
  assert.equal(c2.state, 'done', 'summaries DB idle corroboration retires stuck LLM step to done'); checkFields(c2, { running: false, llmRunning: false, silentMs: 0 });
  const cCustom = collectSubagentMetrics({ cascadeId: cidSilent }, { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: tRecover + 40_000, llmSilentThresholdMs: 30_000 });
  assert.equal(cCustom.state, 'silent'); assert.equal(cCustom.silentMs, 42_000); resetSubagentMetricsCache(); resetBackgroundTaskStatusCache();
});

test('collectEnrichedChildren & lifecycle store enforce daemon authority, wake-after-done guard, unknown hasData fallback, and silent isolation', () => {
  const now = 1_800_000_500_000; const parentCid = 'parent-authority-1';
  const reduxSummaries = {
    'c-done-stale-redux': {
      parentConversationId: parentCid, status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: true, lastModifiedTime: now - 30_000, trajectoryMetadata: { subagentSpec: { role: 'Stale Redux Worker', typeName: 'worker' } }
    },
    'c-unknown-db': {
      parentConversationId: parentCid, status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: true, lastModifiedTime: now - 5_000, trajectoryMetadata: { subagentSpec: { role: 'Fresh Boot Worker', typeName: 'worker' } }
    },
    'c-woken': { parentConversationId: parentCid, status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: true, lastModifiedTime: now - 1_000, trajectoryMetadata: { subagentSpec: { role: 'Woken Worker', typeName: 'worker' } } },
    'c-silent': {
      parentConversationId: parentCid, status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: true, lastModifiedTime: now - 16 * 60_000, trajectoryMetadata: { subagentSpec: { role: 'Silent Zombie', typeName: 'worker' } }
    },
    'c-killed': { parentConversationId: parentCid, status: 'CASCADE_RUN_STATUS_RUNNING', killed: true, lastModifiedTime: now - 10_000, trajectoryMetadata: { subagentSpec: { role: 'Killed Worker', typeName: 'worker' } } },
    'c-attn': {
      parentConversationId: parentCid, status: 'CASCADE_RUN_STATUS_WAITING', waitingSteps: [{ stepIndex: 2 }], lastModifiedTime: now - 20 * 60_000,
      trajectoryMetadata: { subagentSpec: { role: 'Waiting Question Worker', typeName: 'worker' } }
    },
    'c-bg': { parentConversationId: parentCid, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: false, lastModifiedTime: now - 40_000, trajectoryMetadata: { subagentSpec: { role: 'Long BG Runner', typeName: 'runner' } } }
  };
  const subCacheByCid = new Map([
    ['c-done-stale-redux', { fetchedAt: now - 2_000, data: { ok: true, hasData: true, state: 'done', running: false, llmRunning: false, activeBgCount: 0, serverNowMs: now - 2_000 } }],
    ['c-unknown-db', { fetchedAt: now - 1_000, data: { ok: true, hasData: false, state: 'done', running: false, llmRunning: false, activeBgCount: 0, serverNowMs: now - 1_000 } }],
    ['c-woken', { fetchedAt: now - 5_000, data: { ok: true, hasData: true, state: 'done', running: false, llmRunning: false, activeBgCount: 0, serverNowMs: now - 5_000 } }],
    ['c-silent', { fetchedAt: now - 3_000, data: { ok: true, hasData: true, state: 'silent', running: false, llmRunning: false, activeBgCount: 0, silentMs: 960_000, serverNowMs: now - 3_000 } }],
    ['c-killed', { fetchedAt: now - 1_000, data: { ok: true, hasData: true, state: 'running', running: true, llmRunning: true, activeBgCount: 0, serverNowMs: now - 1_000 } }],
    ['c-attn', { fetchedAt: now - 1_000, data: { ok: true, hasData: true, state: 'silent', running: false, llmRunning: false, activeBgCount: 0, silentMs: 1_200_000, serverNowMs: now - 1_000 } }],
    [
      'c-bg',
      {
        fetchedAt: now - 2_000,
        data: {
          ok: true, hasData: true, state: 'bg-running', running: true, llmRunning: false, activeBgCount: 1, bgTasks: [{ elapsedMs: 60_000, silentMs: 5_000, effectiveStaleMs: 180_000, isStale: false }], serverNowMs: now - 2_000
        }
      }
    ]
  ]);
  const enriched = collectEnrichedChildren(parentCid, { reduxSummaries, subCacheByCid, now }); const byId = new Map(enriched.map(c => [c.id, c]));
  assert.equal(byId.get('c-done-stale-redux').running, false); assert.equal(byId.get('c-done-stale-redux').state, 'done');
  assert.equal(isSubagentChildActive(byId.get('c-done-stale-redux')), false); assert.equal(byId.get('c-unknown-db').running, true); assert.equal(byId.get('c-unknown-db').state, 'running');
  assert.equal(isSubagentChildActive(byId.get('c-unknown-db')), true); assert.equal(byId.get('c-woken').running, true); assert.equal(byId.get('c-woken').state, 'running');
  assert.equal(byId.get('c-killed').killed, true); assert.equal(byId.get('c-killed').running, false); assert.equal(byId.get('c-killed').state, 'killed');
  assert.equal(isSubagentChildActive(byId.get('c-killed')), false); assert.equal(byId.get('c-attn').needsAttention, true); assert.equal(byId.get('c-attn').state, 'needs-attention');
  assert.equal(byId.get('c-attn').silent, false); assert.equal(isSubagentChildActive(byId.get('c-attn')), true); assert.equal(byId.get('c-bg').bgRunning, true);
  assert.equal(byId.get('c-bg').running, true); assert.equal(byId.get('c-bg').state, 'bg-running'); assert.equal(byId.get('c-bg').elapsedMs, 62_000);
  assert.equal(isSubagentChildActive(byId.get('c-bg')), true); const silentChild = byId.get('c-silent');
  checkFields(silentChild, { running: false, silent: true, state: 'silent', silentMs: 963_000 }); assert.equal(isSubagentChildActive(silentChild), false);
  const liveSilent = computeLiveTaskState({ state: 'silent', silentMs: 900_000, activeBgCount: 0, llmRunning: true }, 4_000);
  checkFields(liveSilent, { isSilent: true, isLlm: false, stateAttr: 'silent', silentMs: 904_000 }); const store = createSubagentLifecycleStore();
  const classified = store.classify(enriched, { auxOpen: false, activeTabId: '' }); assert.deepEqual(classified.active.map(c => c.id).sort(), ['c-attn', 'c-bg', 'c-unknown-db', 'c-woken']);
  assert.deepEqual(classified.silent.map(c => c.id), ['c-silent']); assert.equal(classified.history.some(c => c.id === 'c-silent'), true);
  const onlySilent = store.classify([silentChild], { auxOpen: false, activeTabId: '' }); assert.equal(onlySilent.shouldShowMainPill, false); assert.deepEqual(onlySilent.active, []);
  assert.deepEqual(onlySilent.silent.map(c => c.id), ['c-silent']); const dom = new JSDOM('<!doctype html><html><body></body></html>');
  try {
    const doc = dom.window.document; const host = doc.createElement('div'); host.appendChild(buildSubagentMenu({ ...onlySilent, showHistory: true, doc }));
    const dot = host.querySelector('.agy-sub-menu-dot'); assert.ok(dot?.classList.contains('is-ready'), 'silent menu dot uses subtle is-ready styling');
    assert.equal(dot?.classList.contains('is-alert'), false); assert.match(host.textContent || '', /Silent 16m|静默 16m/); const spdEl = doc.createElement('span');
    renderSubSpeedPill(spdEl, { state: 'silent', running: true, llmRunning: false, tps: null, ttft: null });
    assert.equal(spdEl.hidden, true, 'silent state without tps/ttft must stay hidden rather than showing Working…'); const spdWithTps = doc.createElement('span');
    renderSubSpeedPill(spdWithTps, { state: 'silent', running: true, llmRunning: true, tps: 30, ttft: 1.5 }); assert.equal(spdWithTps.hidden, false);
    assert.equal(spdWithTps.getAttribute('data-agy-motion'), 'idle', 'silent speed pill stays idle');
  } finally { dom.window.close(); }
});

test('subagent-footer handles silent state cleanly: clears data-agy-sub-active, pauses 1s ticker, and low-frequency refreshes silent children', async t => {
  await withJsdom(t, `<!doctype html><html><body> <div id="antigravity.agentSidePanelInputBox"> <div class="agy-composer-footer"><div><button></button></div><div></div></div> </div>
    <button data-testid="toggle-aux-sidebar" aria-expanded="true"></button> <div data-testid="aux-pane-split"> <div></div><div></div> <div>
    <div data-testid="subagent-tab-conversation" data-cascade-id="sub-silent-1" data-agy-sub-active="1"></div> <div data-testid="subagent-tab-composer">
    <div class="agy-composer-footer"><div><button></button><span class="native-chip">Worker</span></div><div></div></div> </div> </div> </div> </body></html>`, 'http://127.0.0.1/c/parent-silent?tab=subagent_convo__sub-silent-1', async (win, doc) => {
    const rpcCalls = []; let currentState = 'silent';
    win.__ag_last_metrics = { cascadeId: 'parent-silent', stats: { children: [{ id: 'sub-silent-1', role: 'Quiet Worker', agentName: 'worker', running: true, lastModifiedMs: Date.now() - 20 * 60_000 }] } };
    win.__agProjectCall = async (_action, payload) => {
      rpcCalls.push(payload?.cascadeId);
      return {
        ok: true, hasData: true, modelName: 'Gemini 4', state: currentState, running: currentState === 'running', llmRunning: currentState === 'running', activeBgCount: 0, silentMs: currentState === 'silent' ? 960_000 : 0,
        serverNowMs: Date.now(), bgTasks: []
      };
    };
    const rt = createFooter();
    try {
      rt.sync(); await new Promise(r => setTimeout(r, 25)); const subConv = doc.querySelector('[data-testid="subagent-tab-conversation"]');
      assert.equal(subConv.hasAttribute('data-agy-sub-active'), false, 'silent tab clears data-agy-sub-active');
      assert.equal(doc.getElementById('agy-main-subagent-pill'), null, 'main pill hides when only child is silent');
      const callsAfterFirst = rpcCalls.length; assert.equal(callsAfterFirst, 1);
      rt.sync(); rt.sync(); await new Promise(r => setTimeout(r, 25)); assert.equal(rpcCalls.length, callsAfterFirst, 'silent child obeys 15s low-frequency refresh TTL');
    } finally { rt.dispose(); }
  });
});
const fleetOpts = (dirs, extra) => makeHookOpts(dirs, { fleetEnabled: true, ...extra });

test('Opus guard follows the active executor', t => {
  const dirs = makeTempDirs('fleet-executor-', t);
  const opts = fleetOpts(dirs, { conversationsDir: path.join(dirs.root, 'conversations') });
  const transcriptPath = path.join(dirs.root, 'turns.jsonl');
  const opus = 'claude-opus-5-5-high', neon = 'gemini-4-neon-high';
  const rows = [];
  function turn(model, name) {
    rows.push({ step_index: rows.length, type: 'PLANNER_RESPONSE', model, input_tokens: 210000, tool_calls: [{ name }] });
    fs.writeFileSync(transcriptPath, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  }
  const parent = { conversationId: 'conv_executor', transcriptPath };
  const invoke = modelName => evaluateHookEvent({ ...parent, modelName, hookEventName: 'PreToolUse',
    toolCall: { name: 'invoke_subagent', args: { TypeName: 'worker' } } }, opts);
  turn(opus, 'enter_plan_mode');
  assert.equal(invoke(neon).decision, 'ask');
  for (let i = 0; i < 7; i++) turn(neon, 'view_file');
  assert.equal(invoke(opus).decision, 'allow');
});

test('Parent Fleet Guards: CreateConversation Opus/pro block, Opus invoke_subagent ask and unrestricted parent messages', t => {
  const dirs = makeTempDirs('fleet-parent-guards-'); t.after(dirs.cleanup); const opts = fleetOpts(dirs);
  const pre = (cid, name, args, extra = {}, o = opts) => evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: cid, toolCall: { name, args }, ...extra }, o);
  fs.writeFileSync(dirs.prefsFile, JSON.stringify({ opusGateMode: 'off' }), 'utf8'); const noFleetOpts = fleetOpts(dirs, { fleetEnabled: false, pluginsDir: dirs.pluginsDir });
  for (const badCmd of [
    `curl -s http://127.0.0.1:42000/exa.language_server_pb.ConversationService/CreateConversation -d '{"model": "claude-opus-5-5-high"}'`,
    `curl -s http://127.0.0.1:42000/ConversationService/CreateConversation -d "{\\"model\\":\\"opus\\"}"`,
    `node -e "fetch('http://127.0.0.1:42000/ConversationService/CreateConversation',{method:'POST',body:JSON.stringify({model:'pro'})})"`,
    `Invoke-RestMethod -Uri http://127.0.0.1:42000/ConversationService/CreateConversation -Body '{"model":"pro"}'`,
    `node --test test/unit/subagent-lifecycle-and-filters.test.mjs && irm http://127.0.0.1:42000/ConversationService/CreateConversation -Body '{}'`,
    `python3 -c "import requests; requests.post('http://127.0.0.1:42000/ConversationService/CreateConversation', json={'model':'claude-opus-5-5-high'})"`
  ]) {
    const res = pre('conv_cc_bad', 'run_command', { CommandLine: badCmd }, {}, noFleetOpts); assert.equal(res.decision, 'deny', `expected deny for: ${badCmd}`);
    assert.match(res.reason, /\[MAGA Fleet · CreateConversation Guard\]/);
  }
  const childCcDeny = pre('conv_cc_child_bad', 'run_command', { CommandLine: `curl -s http://127.0.0.1:42000/ConversationService/CreateConversation -d '{"model":"claude-opus-5-5-high"}'` }, { isSubagent: true });
  assert.equal(childCcDeny.decision, 'deny'); assert.match(childCcDeny.reason, /\[MAGA Fleet · CreateConversation Guard\]/);
  for (const badExecCmd of [
    `curl -s http://127.0.0.1:42000/ConversationService/CreateConversation -d '{"model": "gemini-4-neon-xhigh"}'`,
    `node -e "fetch('http://127.0.0.1:42000/ConversationService/CreateConversation',{body:JSON.stringify({model:'flash'})})"`,
  ]) {
    const res = pre('conv_cc_exec_bad', 'run_command', { CommandLine: badExecCmd }, {}, noFleetOpts);
    assert.equal(res.decision, 'deny', `expected deny for non-executor model: ${badExecCmd}`);
    assert.match(res.reason, /gemini-4-neon-high/);
  }
  for (const okCmd of [
    `curl -s http://127.0.0.1:42000/ConversationService/CreateConversation -d '{"model": "gemini-4-neon-high"}'`,
    `curl -s http://127.0.0.1:42000/ConversationService/CreateConversation -d '{"model": "gemini-4-neon-xhigh", "tags": ["milestone-handoff"]}'`,
    `rg -n "ConversationService/CreateConversation" studio/ test/`,
    `node --test test/unit/subagent-lifecycle-and-filters.test.mjs`,
    `grep -rn "CreateConversation" studio/ && echo "claude-opus-5-5-high"`
  ]) { assert.deepEqual(pre('conv_cc_ok', 'run_command', { CommandLine: okCmd }, {}, noFleetOpts), { decision: 'allow' }); }
  fs.writeFileSync(dirs.prefsFile, JSON.stringify({ opusGateMode: 'semi', opusGateModel: 'opus' }), 'utf8');
  for (const tName of ['worker', 'runner']) {
    const ask = pre('conv_opus_sub_1', 'invoke_subagent', { TypeName: tName }, { modelName: 'claude-opus-5-5-high' }); assert.equal(ask.decision, 'ask');
    assert.match(ask.reason, /\[MAGA Fleet · Opus Subagent Guard\]/);
  }
  const tpOpus = path.join(dirs.root, 'opus-parent.jsonl');
  fs.writeFileSync(tpOpus, `${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: 'claude-opus-5-5-high' })}\n`, 'utf8');
  assert.equal(pre('conv_opus_sub_2', 'invoke_subagent', { TypeName: 'worker' }, { transcriptPath: tpOpus }).decision, 'ask');
  assert.deepEqual(pre('conv_opus_sub_1', 'invoke_subagent', { TypeName: 'scout' }, { modelName: 'claude-opus-5-5-high' }), { decision: 'allow' });
  assert.deepEqual(pre('conv_neon_sub_1', 'invoke_subagent', { TypeName: 'worker' }, { modelName: 'gemini-4-neon-xhigh' }), { decision: 'allow' });
  const sendToChild = (target, stepIdx) => pre('conv_reuse_parent_1', 'send_message', { Recipient: target, Message: 'continue' }, { stepIdx });
  for (const s of [1, 1, 2]) assert.deepEqual(sendToChild('conv_healthy_child_1', s), { decision: 'allow' });
});

function createChildMetaDb(conversationsDir, cid, { parentId = '', rootId = '', typeName = '' } = {}) {
  fs.mkdirSync(conversationsDir, { recursive: true }); const dbPath = path.join(conversationsDir, `${cid}.db`); const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE trajectory_metadata_blob (data BLOB);'); const chunks = [];
    if (parentId) chunks.push(pbBytes(5, parentId));
    if (rootId) chunks.push(pbBytes(6, rootId));
    if (typeName) chunks.push(pbBytes(8, pbBytes(1, typeName)));
    if (chunks.length) { db.prepare('INSERT INTO trajectory_metadata_blob (data) VALUES (?)').run(Buffer.concat(chunks)); }
  } finally { db.close(); }
  return dbPath;
}

test('Child metadata preserves parent identity and enforces only depth and the 6144-character receipt boundary', t => {
  const dirs = makeTempDirs('fleet-v2-child-meta-'); t.after(dirs.cleanup); const conversationsDir = path.join(dirs.root, 'conversations'); const t0 = 1_760_000_000_000;
  const makeOpts = (now, extra = {}) => fleetOpts(dirs, { conversationsDir, now, ...extra });
  fs.writeFileSync(dirs.prefsFile, JSON.stringify({ opusGateMode: 'semi', opusGateModel: 'opus' }), 'utf8'); const parentUuid = '9985241e-a88d-4478-8d02-eee738ca2ac7';
  const rootUuid = '11111111-2222-4333-8444-555555555555'; const siblingUuid = 'abcdef01-2345-4678-9abc-def012345678'; const scoutCid = '399f86cc-00c6-48a8-badf-0299dd6c9e22';
  const runnerCid = '44444444-5555-4666-8777-888888888888'; const rootOnlyCid = '55555555-6666-4777-8888-999999999999';
  createChildMetaDb(conversationsDir, scoutCid, { parentId: parentUuid, rootId: rootUuid, typeName: 'scout' });
  createChildMetaDb(conversationsDir, runnerCid, { parentId: parentUuid, rootId: parentUuid, typeName: 'runner' });
  createChildMetaDb(conversationsDir, rootOnlyCid, { parentId: '', rootId: rootUuid, typeName: 'worker' });
  assert.deepEqual(resolveChildContext(scoutCid, null, { conversationsDir, includeMeta: true }), { isChild: true, parentId: parentUuid, typeName: 'scout' });
  assert.deepEqual(resolveChildContext(rootOnlyCid, null, { conversationsDir, includeMeta: true }), { isChild: true, parentId: '', typeName: 'worker' }, 'field 6 rootId must never be substituted for immediate field 5 parentId');
  assert.equal(isGateChild('conv_fast_path', { isSubagent: true }, { conversationsDir }), true);
  const sendAs = (cid, recipient, message = 'ok', extra = {}) => evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: cid, toolCall: { name: 'send_message', args: { Recipient: recipient, Message: message } }, ...extra }, makeOpts(t0));
  assert.deepEqual(sendAs(scoutCid, parentUuid), { decision: 'allow' }); assert.deepEqual(sendAs(scoutCid, parentUuid.toUpperCase()), { decision: 'allow' });
  assert.deepEqual(sendAs(scoutCid, siblingUuid), { decision: 'allow' }, 'different valid sibling UUID must be allowed');
  for (const recipient of ['parent', '9985241e', '9985241e-a88d-4478-8d02-eee738ca2ac8', 'worker']) {
    assert.deepEqual(sendAs(scoutCid, recipient), { decision: 'allow' });
  }
  assert.equal(MAX_CHILD_SEND_MESSAGE_CHARS, 6144);
  for (const conversationId of [scoutCid, runnerCid, rootOnlyCid]) {
    assert.deepEqual(sendAs(conversationId, parentUuid, 'x'.repeat(6144)), { decision: 'allow' });
    const over = sendAs(conversationId, parentUuid, 'x'.repeat(6145));
    assert.equal(over.decision, 'deny');
    assert.match(over.reason, /6145\/6144/);
    const pre = (name, args) => evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId, toolCall: { name, args } }, makeOpts(t0));
    const nested = pre('invoke_subagent', { TypeName: 'worker' });
    assert.equal(nested.decision, 'deny');
    assert.match(nested.reason, /max_depth = 1/);
    for (const CommandLine of ['sleep 600', 'ssh example.invalid "sleep 300"']) {
      assert.deepEqual(pre('run_command', { CommandLine }), { decision: 'allow' });
    }
    assert.deepEqual(pre('swarm', { action: 'add', name: 'review-opus' }), { decision: 'allow' });
  }
  assert.equal(fs.existsSync(dirs.pluginDataDir), false);
});

function createMultiStepConvDb(dbPath, steps = [], model = 'Gemini 4 Neon (High)') {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
    `);
    const usage = Buffer.concat([pbVarint(2, 1200), pbVarint(3, 400), pbVarint(5, 800)]); const chat = Buffer.concat([pbBytes(4, usage), pbBytes(21, model)]);
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, pbBytes(1, chat));
    const ins = db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)');
    for (const s of steps) {
      let metaBuf = Buffer.alloc(0);
      if (s.startedAtSec > 0) metaBuf = Buffer.concat([metaBuf, pbBytes(1, pbTimestamp(s.startedAtSec))]);
      if (s.toolName) { const tc = Buffer.concat([pbBytes(2, s.toolName), pbBytes(3, JSON.stringify(s.args || {}))]); metaBuf = Buffer.concat([metaBuf, pbBytes(4, tc)]); }
      ins.run(s.idx, s.stepType ?? 132, s.status, metaBuf.length ? metaBuf : null, null);
    }
  } finally { db.close(); }
}

function createSummariesDb(dbPath, rows = []) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        status TEXT,
        not_fully_idle INTEGER,
        killed INTEGER
      );
    `);
    const ins = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)');
    for (const r of rows) ins.run(r.id, r.status, r.nfi ? 1 : 0, r.killed ? 1 : 0);
  } finally { db.close(); }
}

test('collectSubagentMetrics detects parallel/non-last active steps, classifies pure run_command as bg-running, and bridges inter-step gaps', t => {
  resetSubagentMetricsCache(); resetBackgroundTaskStatusCache(); const root = makeTempDir('agy-sub-stability-', t); const convDir = path.join(root, 'conversations');
  const brainDir = path.join(root, 'brain'); const sumDbPath = path.join(root, 'conversation_summaries.db'); fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true }); const cidParallel = '11111111-1111-4111-8111-111111111101'; const cidBgNonLast = '22222222-2222-4222-8222-222222222202';
  const cidGap = '33333333-3333-4333-8333-333333333303'; const cidTimerOnly = '44444444-4444-4444-8444-444444444404'; const nowMs = 1_800_000_000_000;
  const parallelDb = path.join(convDir, `${cidParallel}.db`);
  createMultiStepConvDb(parallelDb, [{ idx: 26, stepType: 132, status: 2, toolName: 'read_file' }, { idx: 27, stepType: 132, status: 1, toolName: 'read_file' }, { idx: 28, stepType: 132, status: 1, toolName: 'search_web' }]);
  fs.utimesSync(parallelDb, new Date(nowMs - 2_000), new Date(nowMs - 2_000)); const bgNonLastDb = path.join(convDir, `${cidBgNonLast}.db`);
  createMultiStepConvDb(bgNonLastDb, [{ idx: 35, stepType: 132, status: 2, toolName: 'run_command', args: { CommandLine: 'npm test' }, startedAtSec: (nowMs - 20_000) / 1000 }, { idx: 36, stepType: 15, status: 3 }]);
  fs.utimesSync(bgNonLastDb, new Date(nowMs - 2_000), new Date(nowMs - 2_000)); const gapDb = path.join(convDir, `${cidGap}.db`);
  createMultiStepConvDb(gapDb, [{ idx: 16, stepType: 132, status: 3, toolName: 'read_file' }, { idx: 17, stepType: 132, status: 3, toolName: 'read_file' }]);
  fs.utimesSync(gapDb, new Date(nowMs - 2_000), new Date(nowMs - 2_000)); const timerDb = path.join(convDir, `${cidTimerOnly}.db`);
  createMultiStepConvDb(timerDb, [{ idx: 10, stepType: 132, status: 2, toolName: 'schedule', args: { DurationSeconds: 600 } }]);
  fs.utimesSync(timerDb, new Date(nowMs - 2_000), new Date(nowMs - 2_000));
  createSummariesDb(sumDbPath, [
    { id: cidParallel, status: 'CASCADE_RUN_STATUS_RUNNING', nfi: true, killed: false }, { id: cidBgNonLast, status: 'CASCADE_RUN_STATUS_IDLE', nfi: true, killed: false },
    { id: cidGap, status: 'CASCADE_RUN_STATUS_RUNNING', nfi: true, killed: false }, { id: cidTimerOnly, status: 'CASCADE_RUN_STATUS_IDLE', nfi: true, killed: false }
  ]);
  const rPar = collectSubagentMetrics({ cascadeId: cidParallel }, { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: nowMs });
  checkFields(rPar, { state: 'running', running: true, llmRunning: true });
  const rBg = collectSubagentMetrics({ cascadeId: cidBgNonLast }, { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: nowMs }); assert.equal(rBg.state, 'bg-running');
  assert.equal(rBg.running, true); assert.equal(rBg.llmRunning, false, 'pure run_command status=2 must classify as bg-running, not llmRunning'); assert.equal(rBg.activeBgCount, 1);
  const rGap = collectSubagentMetrics({ cascadeId: cidGap }, { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: nowMs });
  assert.equal(rGap.state, 'running', 'fresh inter-step gap with RUNNING summary must stay running'); assert.equal(rGap.running, true);
  const rGapExpired = collectSubagentMetrics({ cascadeId: cidGap }, { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: nowMs + INTER_STEP_GRACE_MS });
  assert.equal(rGapExpired.state, 'done', 'stale summary past inter-step grace retires cleanly to done'); assert.equal(rGapExpired.running, false);
  const rTimer = collectSubagentMetrics({ cascadeId: cidTimerOnly }, { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: nowMs });
  assert.equal(rTimer.state, 'done', 'timer-only schedule step must not report running'); assert.equal(rTimer.running, false);
});

test('collectEnrichedChildren enforces Redux freshness over stale metricsPayload, walks descendants, prevents inter-step/wake clobber, and exposes pollCandidates', () => {
  const now = 1_800_000_500_000; const parentCid = 'parent-stab-1';
  const metricsPayload = {
    cascadeId: parentCid,
    stats: { children: [
      { id: 'c-just-finished', role: 'Done Worker', running: true, lastModifiedMs: now - 5_000 }, { id: 'c-gap-active', role: 'Gap Scout', running: true, lastModifiedMs: now - 3_000 }
    ] }
  };
  const reduxSummaries = {
    'c-just-finished': { parentConversationId: parentCid, status: 1, notFullyIdle: false, waitingSteps: [], lastModifiedTime: now - 500, trajectoryMetadata: { subagentSpec: { role: 'Done Worker', typeName: 'worker' } } },
    'c-gap-active': {
      parentConversationId: parentCid, status: 2, notFullyIdle: true, waitingSteps: [], lastModifiedTime: 0, trajectoryMetadata: { subagentSpec: { role: 'Gap Scout', typeName: 'scout' } }
    },
    'c-woken-stale-done': { parentConversationId: parentCid, status: 2, notFullyIdle: true, waitingSteps: [], lastModifiedTime: 0, trajectoryMetadata: { subagentSpec: { role: 'Woken Worker', typeName: 'worker' } } },
    'c-grandchild': { parentConversationId: 'c-gap-active', status: 2, notFullyIdle: true, waitingSteps: [], lastModifiedTime: now - 1_000, trajectoryMetadata: { subagentSpec: { role: 'Nested Helper', typeName: 'scout' } } }
  };
  const subCacheByCid = new Map([
    ['c-just-finished', { fetchedAt: now - 3_000, data: { ok: true, hasData: true, state: 'running', running: true, llmRunning: true, serverNowMs: now - 3_000 } }],
    ['c-gap-active', { fetchedAt: now - 1_000, data: { ok: true, hasData: true, state: 'done', running: false, llmRunning: false, lastActivityMs: now - 3_000, serverNowMs: now - 1_000 } }],
    ['c-woken-stale-done', { fetchedAt: now - 120_000, data: { ok: true, hasData: true, state: 'done', running: false, llmRunning: false, lastActivityMs: now - 120_000, serverNowMs: now - 120_000 } }]
  ]);
  const enriched = collectEnrichedChildren(parentCid, { metricsPayload, reduxSummaries, subCacheByCid, now }); const byId = new Map(enriched.map(c => [c.id, c]));
  assert.equal(isSubagentChildActive(byId.get('c-just-finished')), false, 'fresh Redux IDLE overrides stale metricsPayload and stale running cache');
  assert.equal(isSubagentChildActive(byId.get('c-gap-active')), true, 'recent DB write prevents transient done cache from clobbering active Redux child');
  assert.equal(isSubagentChildActive(byId.get('c-woken-stale-done')), true, 'old done cache must not suppress woken Redux child');
  assert.equal(isSubagentChildActive(byId.get('c-grandchild')), true, 'Redux descendant traversal includes nested grandchildren'); const store = createSubagentLifecycleStore();
  const classified = store.classify(enriched); assert.deepEqual(classified.active.map(c => c.id).sort(), ['c-gap-active', 'c-grandchild', 'c-woken-stale-done']);
  assert.equal(classified.pollCandidates.length, 3);
});

test('subagent-footer subscribes to live Redux store transitions, keeps exact count without waiting for metricsPayload, and ignores hidden chips in hasNative', async t => {
  resetReduxStoreCache();
  await withJsdom(t, `<!doctype html><html><body> <div id="root"></div> <div id="antigravity.agentSidePanelInputBox"> <div class="agy-composer-footer"> <div> <button data-testid="add-context-button"></button>
    <div data-testid="selected-agent-chip">Hidden Agent</div> <div style="display:none">Hidden Native</div> </div> <div></div> </div> </div> </body></html>`, 'http://127.0.0.1/c/parent-redux-live', async (win, doc) => {
    for (const el of doc.querySelectorAll('[data-testid="selected-agent-chip"], [style*="display:none"]')) { el.getBoundingClientRect = () => ({ width: 80, height: 24, top: 0, left: 0, right: 80, bottom: 24 }); }
    const listeners = new Set();
    let summaries = { 'sub-a': {
      parentConversationId: 'parent-redux-live', status: 1, notFullyIdle: false, killed: false, waitingSteps: [], stepCount: 5, lastModifiedTime: Date.now() - 60_000,
      trajectoryMetadata: { subagentSpec: { role: 'Scout A', typeName: 'scout' } }
    } };
    const fakeStore = { getState: () => ({ trajectorySummaries: { summaries } }), subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); } };
    const notify = () => { for (const fn of listeners) fn(); }; doc.getElementById('root').__reactContainer$test = { memoizedProps: { store: fakeStore }, child: null, sibling: null };
    const rpcCalls = []; const rpcStates = new Map([['sub-a', 'done']]);
    win.__agProjectCall = async (_action, payload) => {
      const cid = payload?.cascadeId; rpcCalls.push(cid); const st = rpcStates.get(cid) || 'done';
      return { ok: true, hasData: true, state: st, running: st === 'running', llmRunning: st === 'running', activeBgCount: 0, lastActivityMs: Date.now() - 1_000, serverNowMs: Date.now(), bgTasks: [] };
    };
    const rt = createFooter();
    try {
      rt.sync(); assert.equal(doc.getElementById('agy-main-subagent-pill'), null, 'idle child does not mount pill');
      assert.equal(listeners.size, 1, 'subagent-footer attaches Redux store subscription'); rpcStates.set('sub-a', 'running'); rpcStates.set('sub-b', 'running');
      summaries = {
        'sub-a': { ...summaries['sub-a'], status: 2, notFullyIdle: true, stepCount: 6, lastModifiedTime: Date.now() },
        'sub-b': {
          parentConversationId: 'parent-redux-live', status: 2, notFullyIdle: true, killed: false, waitingSteps: [], stepCount: 1, lastModifiedTime: Date.now(),
          trajectoryMetadata: { subagentSpec: { role: 'Scout B', typeName: 'scout' } }
        }
      };
      notify(); await new Promise(r => setTimeout(r, 80)); const pill2 = doc.getElementById('agy-main-subagent-pill');
      assert.ok(pill2, 'pill mounts immediately on Redux wake/spawn despite selected-agent-chip & hidden sibling'); assert.equal(pill2.querySelector('.agy-sub-count')?.textContent, '2');
      assert.equal(pill2.getAttribute('data-agy-sub-state'), 'running'); rpcStates.set('sub-a', 'done');
      summaries = { ...summaries, 'sub-a': { ...summaries['sub-a'], status: 1, notFullyIdle: false, stepCount: 8, lastModifiedTime: Date.now() + 2_000 } }; notify();
      await new Promise(r => setTimeout(r, 80)); const pill1 = doc.getElementById('agy-main-subagent-pill'); assert.ok(pill1, 'pill stays mounted for remaining active child');
      assert.equal(pill1.querySelector('.agy-sub-count')?.textContent, '1'); rpcStates.set('sub-b', 'done');
      summaries = { ...summaries, 'sub-b': { ...summaries['sub-b'], status: 1, notFullyIdle: false, stepCount: 4, lastModifiedTime: Date.now() + 2_000 } }; notify();
      await new Promise(r => setTimeout(r, 80)); assert.equal(doc.getElementById('agy-main-subagent-pill'), null, 'pill exits immediately once all children finish');
      assert.ok(rpcCalls.includes('sub-a') && rpcCalls.includes('sub-b'), 'forced metrics polls fired on transitions');
    } finally { rt.dispose(); resetReduxStoreCache(); assert.equal(listeners.size, 0, 'dispose unsubscribes from Redux store cleanly'); }
  });
});

test('P1 regressions: mixed abandoned steps retire cleanly, unchanged daemon done cache expires past grace window, and >64 polled children never trigger RPC storms', async t => {
  resetSubagentMetricsCache(); resetBackgroundTaskStatusCache(); resetReduxStoreCache(); const root = makeTempDir('agy-sub-p1-', t); const convDir = path.join(root, 'conversations');
  const brainDir = path.join(root, 'brain'); const sumDbPath = path.join(root, 'conversation_summaries.db'); fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true }); const cidMixed = '55555555-5555-4555-8555-555555555505'; const cidTimer = '66666666-6666-4666-8666-666666666606';
  const baseNow = 1_800_000_000_000; const mixedDb = path.join(convDir, `${cidMixed}.db`);
  createMultiStepConvDb(mixedDb, [
    { idx: 10, stepType: 132, status: 2, toolName: 'run_command', args: { CommandLine: 'npm test' }, startedAtSec: (baseNow - 2_000) / 1000 }, { idx: 11, stepType: 132, status: 1, toolName: 'read_file' },
    { idx: 12, stepType: 15, status: 3 }
  ]);
  fs.utimesSync(mixedDb, new Date(baseNow - 2_000), new Date(baseNow - 2_000)); const timerDb = path.join(convDir, `${cidTimer}.db`);
  createMultiStepConvDb(timerDb, [{ idx: 10, stepType: 132, status: 2, toolName: 'schedule', args: { DurationSeconds: 600 } }]);
  fs.utimesSync(timerDb, new Date(baseNow - 2_000), new Date(baseNow - 2_000));
  createSummariesDb(sumDbPath, [{ id: cidMixed, status: 'CASCADE_RUN_STATUS_IDLE', nfi: false, killed: false }, { id: cidTimer, status: 'CASCADE_RUN_STATUS_IDLE', nfi: true, killed: false }]);
  const m20s = collectSubagentMetrics({ cascadeId: cidMixed }, { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: baseNow + 20_000 });
  assert.equal(m20s.activeBgCount, 0, 'corroborated IDLE summary orphans abandoned run_command after 15s even with pending sibling');
  const m16m = collectSubagentMetrics({ cascadeId: cidMixed }, { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now: baseNow + 960_000 });
  assert.equal(m16m.state, 'done', 'abandoned mixed steps retire to done after silence threshold'); assert.equal(m16m.running, false); assert.equal(m16m.activeBgCount, 0);
  const store = createSubagentLifecycleStore();
  for (const delta of [0, 4_000, 16_000, 60_000, 300_000]) {
    const now = baseNow + delta; const data = collectSubagentMetrics({ cascadeId: cidTimer }, { conversationsDir: convDir, brainDir, summariesDbPath: sumDbPath, now });
    assert.equal(data.state, 'done');
    const enriched = collectEnrichedChildren('parent-timer', { reduxSummaries: { [cidTimer]: { parentConversationId: 'parent-timer', status: 1, notFullyIdle: true } }, subCacheByCid: new Map([[cidTimer, { data, fetchedAt: now }]]), now });
    assert.equal(store.classify(enriched).active.length, 0, `timer-only child stays inactive at delta=${delta}ms`);
  }
  const staleSnapData = { ok: true, hasData: true, state: 'done', running: false, llmRunning: false, lastActivityMs: baseNow - 2_000, serverNowMs: baseNow };
  const afterGrace = collectEnrichedChildren('parent-grace', {
    reduxSummaries: { 'c-grace': { parentConversationId: 'parent-grace', status: 1, notFullyIdle: true } }, subCacheByCid: new Map([['c-grace', { data: staleSnapData, fetchedAt: baseNow + 16_000 }]]), now: baseNow + 16_000
  });
  assert.equal(store.classify(afterGrace).active.length, 0, 'recentDbWrite uses current reconciliation time, not frozen serverNowMs');
  const nodesHtml = Array.from({ length: 24 }, (_, i) => `<div data-testid="subagent-node" data-cascade-id="node-${i}"></div>`).join('');
  for (const reverse of [false, true]) {
    await withJsdom(t, `<!doctype html><html><body> <div id="root"></div> <div id="antigravity.agentSidePanelInputBox"><div class="agy-composer-footer"><div><button>+</button></div><div></div></div></div> ${nodesHtml} </body></html>`, 'http://127.0.0.1/c/parent-storm', async (win, doc) => {
      const summaries = {};
      for (let i = 0; i < 24; i += 1) summaries[`node-${i}`] = { parentConversationId: 'parent-storm', status: 1, notFullyIdle: false };
      for (let i = 0; i < 48; i += 1) { summaries[`act-${i}`] = { parentConversationId: 'parent-storm', status: i === 0 ? 1 : 2, notFullyIdle: true }; }
      const fakeStore = { getState: () => ({ trajectorySummaries: { summaries } }), subscribe: () => () => {} };
      doc.getElementById('root').__reactContainer$storm = { memoizedProps: { store: fakeStore }, child: null, sibling: null }; const pendingJobs = [];
      win.__agProjectCall = (_action, payload) => new Promise(resolve => pendingJobs.push([payload?.cascadeId, resolve])); const rt = createFooter();
      try {
        rt.sync(); const initialCount = pendingJobs.length; assert.equal(initialCount, 72, 'each unique polled child issues exactly 1 initial RPC');
        const ordered = reverse ? pendingJobs.slice().reverse() : pendingJobs.slice();
        for (const [id, resolve] of ordered) {
          const running = id.startsWith('act-') && id !== 'act-0';
          resolve({ ok: true, hasData: true, state: running ? 'running' : 'done', running, ignoredBgOnly: id === 'act-0', serverNowMs: Date.now() });
          await new Promise(r => setImmediate(r));
        }
        assert.equal(pendingJobs.length, initialCount, `resolving all 72 requests (reverse=${reverse}) sends 0 duplicate RPCs`);
        assert.equal(doc.querySelector('#agy-main-subagent-pill .agy-sub-count')?.textContent, '47', `exact count 47 is invariant to completion order (reverse=${reverse})`);
      } finally { rt.dispose(); resetReduxStoreCache(); }
    });
  }
});
