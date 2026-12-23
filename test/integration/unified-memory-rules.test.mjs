import { deepEqual, equal, doesNotMatch, match, ok } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path, { join } from 'node:path';
import test from 'node:test';
import { evaluateHookEvent, evaluateLocksPreToolUse, evaluateHookEvent as evaluateAnchorHookEvent } from '../../studio/plugin/maga-anchors/hooks/anchor-guard.mjs';
import { evaluatePostCompactionReanchor, seedInheritedAnchorsIfNeeded } from '../../studio/plugin/maga-anchors/hooks/lib/reanchor.mjs';
import { MCP_TOOLS, dispatchJsonRpcMessage, handleToolCall } from '../../studio/plugin/maga-anchors/mcp/anchors-mcp-server.mjs';
import { saveProjectMemory } from '../../core/shared/anchor-paths.mjs';
import { createMilestoneHandoff, getAnchorsStatus, handleAnchorsRpc, handleWorkingGuidelinesRpc, syncAnchorsPlugin } from '../../core/daemon/services/memory-rules-service.mjs';
import { handleProjectDocRpc } from '../../core/daemon/services/project-doc-service.mjs';
import { assembleHandoffPrompt, HANDOFF_PROMPT_MAX_CHARS, scanHandoffTranscript } from '../../core/daemon/services/handoff-assembler.mjs';
import {
  cleanCheckpointForHandoff, extractTurnMilestoneEntries, formatMilestoneLedger,
  parseAsyncLaunchTaskId, parseSystemTaskCompletion, trimCleanedCheckpointSectionAware, trimPostCpReply,
} from '../../core/daemon/services/handoff-checkpoint.mjs';
import { createRepoWorktreeAsync, removeRepoWorktreeAsync } from '../../core/daemon/worktrees.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { makeTempDir as fixtureDir } from '../helpers/tmp.mjs';
import { git as fixtureGit, makeTmpDir as makeTempDir, createTmpRepo } from '../helpers/git.mjs';
import { encodeLenField as encodeProtoStringField, createTrajectoryDb } from '../helpers/sqlite-proto.mjs';

const ensureDir = dir => fs.mkdirSync(dir, { recursive: true });
const writeJson = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function expectFields(actual, expected) { for (const [key, value] of Object.entries(expected)) deepEqual(actual[key], value, key); }
function makeTempEnv() {
  const root = fixtureDir('apsis-unified-mem-'), repoRoot = join(root, 'repo');
  const nestedSubrepo = join(repoRoot, 'upstream', 'visionencoder'), antigravityDir = join(root, 'antigravity');
  const stateDir = join(antigravityDir, 'anti-claude');
  const pluginDataDir = join(antigravityDir, 'plugin_data', 'maga-anchors'), brainDir = join(antigravityDir, 'brain');
  const prefsFile = join(stateDir, 'studio-prefs.json'); ensureDir(repoRoot); execFileSync('git', ['init', '-q'], { cwd: repoRoot }); ensureDir(nestedSubrepo);
  execFileSync('git', ['init', '-q'], { cwd: nestedSubrepo }); ensureDir(stateDir); ensureDir(pluginDataDir); ensureDir(brainDir);
  writeJson(prefsFile, { anchorsMode: 'semi', conversationMemoryEnabled: true });
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true });
  return { root, repoRoot, nestedSubrepo, antigravityDir, stateDir, pluginDataDir, brainDir, prefsFile, cleanup };
}

function writeCheckpointTranscript(brainDir, cid, checkpoints = 1) {
  const logDir = join(brainDir, cid, '.system_generated', 'logs'); ensureDir(logDir);
  const lines = [JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'hi' })];
  for (let i = 0; i < checkpoints; i += 1) {
    lines.push(JSON.stringify({ step_index: i + 1, source: 'SYSTEM', type: 'CHECKPOINT', step_type: 23, status: 'DONE',
      content: `# Resuming from compaction ${i + 1}` }));
  }
  fs.writeFileSync(join(logDir, 'transcript_full.jsonl'), `${lines.join('\n')}\n`);
}
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
function hookSandbox(prefix = 'fleet-reform-') {
  const root = fixtureDir(prefix), stateDir = join(root, 'state'), conversationsDir = join(root, 'conversations');
  const brainDir = join(root, 'brain'), proposalsDir = join(stateDir, 'opus-gate-proposals');
  const pluginDataDir = join(stateDir, 'opus-gate-data'), prefsFile = join(stateDir, 'studio-prefs.json');
  const quotaStateFile = join(stateDir, 'quota-state.json'); ensureDir(stateDir); ensureDir(conversationsDir); ensureDir(brainDir);
  return { root, stateDir, conversationsDir, brainDir, proposalsDir, pluginDataDir, prefsFile, quotaStateFile, cleanup: () => fs.rmSync(root, { recursive: true,
    force: true }) };
}

function createAnchorFixtureDb(dir, cid, { parentId = '', rootId = '', checkpointCount = 3 } = {}) {
  const chunks = [];
  if (parentId) chunks.push(encodeProtoStringField(5, parentId));
  if (rootId) chunks.push(encodeProtoStringField(6, rootId));
  const steps = Array.from({ length: checkpointCount }, (_, i) => ({ idx: i * 10 + 1, stepType: 23, status: 3 }));
  return createTrajectoryDb(join(dir, cid + '.db'), { steps, trajectoryMetadata: chunks.length ? Buffer.concat(chunks) : null });
}

function policyRepo(t) {
  const dir = createTmpRepo(t, { files: { 'README.md': '# Repo\n' } });
  return { dir, git: (...args) => fixtureGit(dir, args) };
}

test('MCP tools/list and configuration expose three tools: anchor, history_search, history_read', () => {
  const names = ['anchor', 'history_search', 'history_read'];
  deepEqual(MCP_TOOLS.map(tool => tool.name), names);
  for (const spec of MCP_TOOLS.slice(1)) equal(spec.annotations.readOnlyHint, true);
  const anchorSchema = MCP_TOOLS[0].inputSchema;
  equal(Object.hasOwn(anchorSchema.properties, 'scope'), false);
  deepEqual(anchorSchema.properties.action.enum, ['add', 'revoke']);
  const searchSchema = MCP_TOOLS[1].inputSchema;
  deepEqual(searchSchema.required, []);
  equal(searchSchema.properties.recencyDecay.default, true);
  equal(searchSchema.properties.limit.default, 5);
  const listRes = dispatchJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  deepEqual(listRes.result.tools.map(tool => tool.name), names);
  const config = readJson(join(REPO, 'studio', 'plugin', 'maga-anchors', 'mcp_config.json'));
  deepEqual(Object.keys(config.mcpServers['maga-anchors'].tools), names);
  for (const retiredName of ['memory_note', 'anchor_dismiss', 'history_list', 'history_brief', 'rule_propose']) {
    const retired = handleToolCall(retiredName, {});
    equal(retired.isError, true, retiredName);
    equal(JSON.parse(retired.content[0].text).error, 'Unknown tool', retiredName);
  }
});

test('AC1: cid-keyed session anchors write to stateDir/anchors-data, support revoke, fallback read plugin_data, and survive compaction', async () => {
  const env = makeTempEnv(), cid = '8d8ad66e-0f56-4398-8d88-c4d74f3006ac';
  const hookOpts = { antigravityDir: env.antigravityDir, stateDir: env.stateDir, pluginDataDir: env.pluginDataDir, brainDir: env.brainDir,
    prefsFile: env.prefsFile, now: Date.parse('2026-12-23T08:00:00.000Z') };
  const svcOpts = { ...hookOpts, homeDir: join(env.root, 'home') };
  try {
    const mcpOut = await handleToolCall('anchor', { kind: 'veto', text: 'Never merge research finetune configs into main before 32-card ablation finishes.' });
    equal(mcpOut.isError, false);
    const parsedMcp = JSON.parse(mcpOut.content[0].text);
    expectFields(parsedMcp, { ok: true, staged: true, action: 'add' });
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, cwd: env.nestedSubrepo, toolCall: { name: 'mcp_maga-anchors_maga-anchors_anchor',
      args: { kind: 'veto', text: 'Never merge research finetune configs into main before 32-card ablation finishes.' } }, toolResult: {
      output: mcpOut.content[0].text } }, hookOpts);
    const sessionMd = join(env.stateDir, 'anchors-data', 'sessions', `${cid}.md`);
    equal(fs.existsSync(sessionMd), true);
    equal(fs.existsSync(join(env.pluginDataDir, 'sessions', `${cid}.md`)), false);
    match(fs.readFileSync(sessionMd, 'utf8'), /32-card ablation/); writeCheckpointTranscript(env.brainDir, cid, 1);
    const preRes = await evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, cwd: env.repoRoot }, hookOpts);
    ok(Array.isArray(preRes.injectSteps) && preRes.injectSteps.length >= 1);
    const injectedText = preRes.injectSteps.map((s) => s?.systemMessage?.systemMessage || '').join('\n'); match(injectedText, /32-card ablation/);
    const status = getAnchorsStatus({ cascadeId: cid, repoRoot: env.repoRoot }, svcOpts);
    equal(status.activeAnchors.length, 1);
    equal(status.activeAnchors[0].kind, 'veto');
    expectFields(status.lastReanchor, { checkpointStep: 1, count: 1, at: hookOpts.now });
    const secondRes = await evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, cwd: env.repoRoot }, hookOpts);
    equal(Boolean(secondRes.injectSteps?.length), false);

    // Revoke removes matching anchor from session file.
    const revokeOut = await handleToolCall('anchor', { kind: 'veto', text: 'Never merge research finetune configs into main before 32-card ablation finishes.', action: 'revoke' });
    equal(revokeOut.isError, false);
    expectFields(JSON.parse(revokeOut.content[0].text), { ok: true, staged: true, action: 'revoke' });
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, cwd: env.repoRoot, toolCall: { name: 'mcp_maga-anchors_maga-anchors_anchor',
      args: { kind: 'veto', text: 'Never merge research finetune configs into main before 32-card ablation finishes.', action: 'revoke' } },
      toolResult: { output: revokeOut.content[0].text } }, hookOpts);
    doesNotMatch(fs.readFileSync(sessionMd, 'utf8'), /32-card ablation/);
    equal(getAnchorsStatus({ cascadeId: cid, repoRoot: env.repoRoot }, svcOpts).activeAnchors.length, 0);

    // Read-only fallback from legacy plugin_data/maga-anchors/sessions/<cid>.md still works when unified path does not exist.
    const legacyCid = '9d8ad66e-0f56-4398-8d88-c4d74f3006ad';
    const legacySessions = join(env.pluginDataDir, 'sessions');
    ensureDir(legacySessions);
    fs.writeFileSync(join(legacySessions, `${legacyCid}.md`), '<!-- repo: none -->\n- [quant] Legacy fallback anchor. <!-- id:anc:legacy1 ts:1000 -->\n');
    const legacyStatus = getAnchorsStatus({ cascadeId: legacyCid, repoRoot: env.repoRoot }, svcOpts);
    equal(legacyStatus.activeAnchors.length, 1);
    match(legacyStatus.activeAnchors[0].text, /Legacy fallback anchor/);
  } finally { env.cleanup(); }
});

test('AC2: retired memory_note, anchor_dismiss and rule_propose calls never mutate rules, memory or queue PreInvocation notices', async () => {
  const env = makeTempEnv(), cid = '3a206201-8987-48fb-a22c-03264984b3c4';
  const hookOpts = { antigravityDir: env.antigravityDir, stateDir: env.stateDir, pluginDataDir: env.pluginDataDir, brainDir: env.brainDir,
    prefsFile: env.prefsFile };
  try {
    const agentsPath = join(env.repoRoot, 'AGENTS.md'); fs.writeFileSync(agentsPath, '# Repo Router\n- Core rule.\n');
    for (const toolCall of [
      { name: 'mcp_maga-anchors_maga-anchors_memory_note', args: { topic: 'host-quirks', text: 'Legacy note call.' } },
      { name: 'mcp_maga-anchors_maga-anchors_anchor_dismiss', args: { anchorId: 'anc:0123456789ab' } },
      { name: 'mcp_maga-anchors_maga-anchors_rule_propose', args: { target: 'AGENTS.md', diff: '+ rule', why: 'legacy client' } },
      { name: 'call_mcp_tool', args: { ServerName: 'maga-anchors', ToolName: 'memory_note', Arguments: { topic: 'host-quirks', text: 'Wrapped legacy.' } } },
    ]) {
      evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, cwd: env.repoRoot, toolCall, toolResult: { ok: true } }, hookOpts);
    }
    equal(fs.existsSync(join(env.repoRoot, '.agents', 'memory', 'host-quirks.md')), false);
    equal(fs.existsSync(join(env.stateDir, 'memory-journal.jsonl')), false);
    equal(fs.existsSync(join(env.stateDir, 'rule-proposals.jsonl')), false);
    equal(fs.readFileSync(agentsPath, 'utf8'), '# Repo Router\n- Core rule.\n');
    deepEqual(await evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, cwd: env.repoRoot }, hookOpts), {});
  } finally { env.cleanup(); }
});

test('AC3: Why-Pin removal guard blocks deleting pinned clauses unless moved to a child rule or explicitly retired, while preserving .agents/locks.json', () => {
  const env = makeTempEnv(), cid = '19eaac64-adc7-4d78-948c-de56e6057436';
  const hookOpts = { antigravityDir: env.antigravityDir, stateDir: env.stateDir, pluginDataDir: env.pluginDataDir, brainDir: env.brainDir,
    prefsFile: env.prefsFile };
  try {
    const agentsPath = join(env.repoRoot, 'AGENTS.md');
    const pinnedLine = '- Keep the main report body free of file paths and layer codes. <!-- why: 2026-12-08 cid:19eaac64 reporting-redline -->';
    fs.writeFileSync(agentsPath, `# Router\n${pinnedLine}\n`);
    const blocked = evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: cid, cwd: env.repoRoot, toolCall: { name: 'write_file', args: {
      Path: agentsPath, Content: '# Router\n- Short summary.\n' } } }, hookOpts);
    equal(blocked.decision, 'force_ask'); match(blocked.reason, /reporting-redline|2026-12-08/); ensureDir(join(env.repoRoot, '.agents', 'rules'));
    fs.writeFileSync(join(env.repoRoot, '.agents', 'rules', 'reporting.md'), `---\ntrigger: model_decision\ndescription: Reporting style\n---\n${pinnedLine}\n`);
    const movedAllow = evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: cid, cwd: env.repoRoot, toolCall: { name: 'write_file', args: {
      Path: agentsPath, Content: '# Router\n- See .agents/rules/reporting.md.\n' } } }, hookOpts);
    equal(movedAllow.decision, 'allow');
    writeJson(join(env.repoRoot, '.agents', 'locks.json'), { paramLocks: [{ key: 'LR', expected: '1e-4', quote: 'frozen LR' }] });
    const lockHit = evaluateLocksPreToolUse({ hookEventName: 'PreToolUse', conversationId: cid, cwd: env.repoRoot, toolCall: { name: 'run_command', args: {
      CommandLine: 'python train.py --lr 5e-3' } } }, hookOpts);
    equal(lockHit.decision, 'force_ask'); match(lockHit.reason, /frozen LR/);
  } finally { env.cleanup(); }
});

test('AC4: memory-rules-service RPC lifecycle covers plugin sync, status, 3-layer guidelines and memory undo, and handoff model guardrails', async () => {
  const env = makeTempEnv(), cid = '5f92a7b1-2345-4c8d-9abc-1234567890ef', pluginsDir = join(env.root, 'plugins');
  const homeDir = join(env.root, 'home'); ensureDir(join(homeDir, '.gemini'));
  fs.writeFileSync(join(homeDir, '.gemini', 'AGENTS.md'), '# Global Kernel\n- Stay concise.\n');
  fs.writeFileSync(join(env.repoRoot, 'AGENTS.md'), '# Repo Router\n- Keep L0 isomorphic.\n');
  const svcOpts = { homeDir, antigravityDir: env.antigravityDir, stateDir: env.stateDir, pluginDataDir: env.pluginDataDir, brainDir: env.brainDir,
    prefsFile: env.prefsFile, pluginsDir, now: Date.parse('2026-12-14T12:00:00.000Z') };
  const hookOpts = { antigravityDir: env.antigravityDir, stateDir: env.stateDir, pluginDataDir: env.pluginDataDir, brainDir: env.brainDir,
    prefsFile: env.prefsFile, now: svcOpts.now };
  try {
    const syncOn = syncAnchorsPlugin({ remove: false }, svcOpts); expectFields(syncOn, { ok: true, installed: true });
    const syncOff = await handleAnchorsRpc('anchors.plugin.sync', { remove: true }, svcOpts); expectFields(syncOff, { ok: true, installed: false });
    syncAnchorsPlugin({ remove: false }, svcOpts); writeCheckpointTranscript(env.brainDir, cid, 3);
    const ancOut = await handleToolCall('anchor', { kind: 'veto', text: 'Keep core/shared zero-plugin.' });
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, cwd: env.repoRoot, toolCall: { name: 'mcp_maga-anchors_maga-anchors_anchor', args: {
      kind: 'veto', text: 'Keep core/shared zero-plugin.' } }, toolResult: { output: ancOut.content[0].text } }, hookOpts);
    const parsedNote = saveProjectMemory({ stateDir: env.stateDir }, {
      repoRoot: env.repoRoot, repoHash: 'testrepo1234', cid, topic: 'build-tips',
      text: 'Run npm run build:hooks after core/shared edits.', createdAt: svcOpts.now,
    });
    equal(parsedNote.ok, true);
    ensureDir(join(env.repoRoot, '.agents', 'rules'));
    fs.writeFileSync(join(env.repoRoot, '.agents', 'rules', 'reporting.md'), '---\ntrigger: model_decision\n---\n- Lead with outcomes.\n');
    const status = getAnchorsStatus({ cascadeId: cid, repoRoot: env.repoRoot }, svcOpts);
    expectFields(status, { ok: true, pluginInstalled: true, compactionCount: 3, handoffRecommended: true }); equal(status.sessionAnchors.length, 1);
    equal(status.sessionAnchors[0].kind, 'veto');
    equal(status.activeAnchors.length, 1);
    equal(status.lastReanchor, null);
    for (const key of ['pendingCount', 'proposals', 'pendingProposals', 'recentMemoryNote', 'tokenBudget']) {
      equal(Object.hasOwn(status, key), false, key);
    }
    const gl = await handleWorkingGuidelinesRpc('studio.guidelines.get', { cascadeId: cid, repoRoot: env.repoRoot }, svcOpts);
    equal(gl.ok, true); equal(gl.rootAgents.exists, true); equal(gl.onDemandRules.length, 1); equal(gl.onDemandRules[0].relPath, '.agents/rules/reporting.md');
    equal(gl.onDemandRules[0].trigger, 'model_decision'); expectFields(gl.memory, { exists: true, topicCount: 1 });
    deepEqual(gl.memoryNotes.map(note => note.noteId), [parsedNote.noteId]);
    for (const key of ['rules', 'proposals', 'pendingProposals', 'recentNotes']) equal(Object.hasOwn(gl, key), false, key);
    const topicCardPath = join(env.repoRoot, '.agents', 'memory', 'build-tips.md');
    const memIndexPath = join(env.repoRoot, '.agents', 'memory', 'MEMORY.md'); equal(fs.existsSync(topicCardPath), true);
    const undoNote = await handleWorkingGuidelinesRpc('studio.guidelines.undo', { noteId: parsedNote.noteId, repoRoot: env.repoRoot }, svcOpts);
    expectFields(undoNote, { ok: true, kind: 'memory_note' }); equal(fs.existsSync(topicCardPath), false);
    doesNotMatch(fs.readFileSync(memIndexPath, 'utf8'), /build-tips\.md/);
    const afterUndo = await handleWorkingGuidelinesRpc('studio.guidelines.get', { repoRoot: env.repoRoot }, svcOpts);
    deepEqual(afterUndo.memoryNotes, []);
    const promptReady = await createMilestoneHandoff({ cascadeId: cid, repoRoot: env.repoRoot, fromTitle: 'Unified Memory', userInitiated: true, promptOnly: true,
      lang: 'en' }, svcOpts);
    expectFields(promptReady, { ok: true, mode: 'prompt_ready', fallbackTitle: 'Unified Memory (cont.)' });
    match(promptReady.handoffPrompt, /Keep core\/shared zero-plugin/);
    const opusBlocked = await createMilestoneHandoff({ cascadeId: cid, repoRoot: env.repoRoot, userInitiated: true, model: 'claude-opus-5-5-high' }, { ...svcOpts,
      lsAddress: '127.0.0.1:43210', csrfToken: 'fake-csrf-token', fetchImpl: async () => ({ ok: true }) });
    deepEqual(opusBlocked, { ok: false, error: 'disallowed_top_level_opus_model' });
    const wirePayloads = [], newCid = '7a11b22c-3344-4556-8778-99aabbccddee';
    const proMapped = await createMilestoneHandoff({ cascadeId: cid, repoRoot: env.repoRoot, userInitiated: true, model: 'pro', archiveParent: true }, {
      ...svcOpts, lsAddress: '127.0.0.1:43210', csrfToken: 'fake-csrf-token', fetchImpl: async (url, init) => {
      wirePayloads.push({ url, body: JSON.parse(init.body) });
      return { ok: true, json: async () => ({ conversation: { id: newCid } }) };
    } });
    expectFields(proMapped, { ok: true, mode: 'created' }); equal(proMapped.newConversationId, newCid); equal(wirePayloads[0].body.model, 'gemini-4-neon-xhigh');
    equal(wirePayloads[1].body.annotations?.archived, true);
  } finally { env.cleanup(); }
});

test('Handoff reports nonce write failures and actual HTTP parent archive outcomes', async t => {
  const env = hookSandbox('handoff-writes-');
  t.after(env.cleanup);
  const cid = 'parent_write_1', sessions = join(env.pluginDataDir, 'sessions');
  ensureDir(sessions);
  fs.writeFileSync(join(sessions, cid + '.md'), '- [veto] Never force push\n');
  ensureDir(join(env.stateDir, 'handoff-nonces.json'));
  const opts = { ...env, skipLiveGit: true, lsAddress: '', csrfToken: '' };
  const prompt = await createMilestoneHandoff({ cid, promptOnly: true }, opts);
  expectFields(prompt, { ok: true, mode: 'prompt_ready', handoffNonceWriteFailed: true });
  ok(prompt.handoffNonceWriteError);
  doesNotMatch(prompt.handoffNonceWriteError, /handoff-nonces\.json/);
  for (const outcome of [true, false, 'reject']) {
    const fetchImpl = async url => {
      if (url.endsWith('/CreateConversation')) return { ok: true, json: async () => ({ conversation: { id: 'child_write_1' } }) };
      if (outcome === 'reject') throw new Error('offline');
      return { ok: outcome };
    };
    const created = await createMilestoneHandoff({ cid, userInitiated: true, archiveParent: true }, {
      ...opts, lsAddress: '127.0.0.1:43210', csrfToken: 'fixture', fetchImpl,
    });
    expectFields(created, { mode: 'created', parentArchived: outcome === true, handoffNonceWriteFailed: true });
  }
});

test('Milestone HTTP handoff resolves Orchestrator families and latest direct planner, refusing Opus before fetch', async t => {
  const env = hookSandbox('handoff-model-');
  t.after(env.cleanup);
  const cid = '7a11b22c-3344-4556-8778-99aabbccddee';
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push([url, JSON.parse(init.body).model]);
    return { ok: true, json: async () => ({ conversation: { id: cid } }) };
  };
  const opts = { ...env, lsAddress: '127.0.0.1:43210', csrfToken: 'fixture' };
  const launch = model => createMilestoneHandoff({ cid, userInitiated: true, model }, { ...opts, fetchImpl });
  const expectModel = async (label, expected) => {
    equal((await launch(label)).mode, 'created', label);
    deepEqual(sent.splice(0), [['http://127.0.0.1:43210/product.v1.ConversationService/CreateConversation', expected]]);
  };
  for (const [label, expected] of [
    ['Orchestrator (Neon)', 'gemini-4-neon-xhigh'],
    ['gemini-pro-orchestrator-neon', 'gemini-4-neon-xhigh'],
    ['Orchestrator (Carbon)', 'gemini-4-carbon-xhigh'],
    ['gemini-pro-orchestrator-argon', 'gemini-4-argon-xhigh'],
    ['Orchestrator (Hydrogen)', 'gemini-4-hydrogen-tiered-xhigh'],
    ['Orchestrator', 'gemini-4-neon-xhigh'],
  ]) await expectModel(label, expected);

  const refused = { ok: false, error: 'disallowed_top_level_opus_model' };
  deepEqual(await launch('Orchestrator (Claude Opus)'), refused);
  writeCheckpointTranscript(env.brainDir, cid);
  const file = join(env.brainDir, cid, '.system_generated', 'logs', 'transcript_full.jsonl');
  const appendRow = row => fs.appendFileSync(file, JSON.stringify(row) + '\n');
  const planner = (model, tool_calls) => appendRow({ type: 'PLANNER_RESPONSE', model, ...(tool_calls ? { tool_calls } : {}) });
  // Higher-tier executor (Hydrogen XHigh) & equal-tier executor (Hydrogen High) must NOT hijack Neon High planner.
  planner('gemini-4-neon-high', [{ name: 'exit_plan_mode' }]);
  appendRow({ type: 'SYSTEM_MESSAGE', content: 'Plan mode is off: this turn runs on the execution model.' });
  planner('gemini-4-hydrogen-tiered-xhigh');
  planner('gemini-4-hydrogen-tiered-high');
  planner('gemini-pro-orchestrator');
  await expectModel('gemini-pro-coordinator', 'gemini-4-neon-high');
  await expectModel('Orchestrator', 'gemini-4-neon-high');
  await expectModel('Orchestrator (Carbon)', 'gemini-4-carbon-xhigh');
  // Tool-call-only transitions (no SYSTEM_MESSAGE rows) must also advance phase to exec/plan.
  planner('gemini-4-neon-high', [{ name: 'exit_plan_mode' }]);
  planner('gemini-4-hydrogen-tiered-xhigh');
  await expectModel('gemini-pro-coordinator', 'gemini-4-neon-high');
  planner('gemini-4-hydrogen-tiered-xhigh', [{ name: 'enter_plan_mode' }]);
  planner('gemini-4-argon-high', [{ name: 'exit_plan_mode' }]);
  planner('gemini-4-neon-xhigh');
  await expectModel('Orchestrator', 'gemini-4-argon-high');
  // Returning to Plan mode via SYSTEM_MESSAGE updates planner identity; subsequent executor turns stay ignored.
  appendRow({ type: 'SYSTEM_MESSAGE', content: '[plan review] Plan mode is on: this turn runs on the planning model.' });
  planner('gemini-4-carbon-high', [{ name: 'exit_plan_mode' }]);
  appendRow({ type: 'SYSTEM_MESSAGE', content: 'Plan mode is off: this turn runs on the execution model.' });
  planner('gemini-4-neon-xhigh');
  await expectModel('gemini-pro-coordinator', 'gemini-4-carbon-high');
  await expectModel('Orchestrator (Carbon)', 'gemini-4-carbon-high');
  // Opus planner followed by Neon executor still refuses top-level Opus handoff.
  appendRow({ type: 'SYSTEM_MESSAGE', content: 'Plan mode is on: this turn runs on the planning model.' });
  planner('claude-opus-5-5-high');
  appendRow({ type: 'SYSTEM_MESSAGE', content: 'Plan mode is off: this turn runs on the execution model.' });
  planner('gemini-4-neon-high');
  deepEqual(await launch('gemini-pro-orchestrator'), refused);
  deepEqual(sent, []);
});

test('AC5: wt:new creates cross-worktree .agents/{rules,memory} symlinks/junctions sharing live edits, and wt:clean removes worktrees without touching mainRoot files',
  async () => {
  const env = makeTempEnv(), mainRepo = join(env.root, 'wt-main-repo'), convWtDir = join(env.stateDir, 'conv-worktrees');
  ensureDir(mainRepo); ensureDir(convWtDir);
  try {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: mainRepo }); execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: mainRepo });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: mainRepo }); fs.writeFileSync(join(mainRepo, 'README.md'), '# Main Repo\n');
    execFileSync('git', ['add', 'README.md'], { cwd: mainRepo }); execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: mainRepo });
    const mainRulesDir = join(mainRepo, '.agents', 'rules'), mainMemDir = join(mainRepo, '.agents', 'memory'); ensureDir(mainRulesDir); ensureDir(mainMemDir);
    fs.writeFileSync(join(mainRulesDir, 'ui.md'), '---\ntrigger: glob\nglobs: ["desktop/modules/**"]\n---\n- Pure DOM only.\n');
    fs.writeFileSync(join(mainMemDir, 'MEMORY.md'), '- [gotchas](.agents/memory/gotchas.md)\n');
    fs.writeFileSync(join(mainMemDir, 'gotchas.md'), '- [2026-12-14] Keep symlinks untracked.\n');
    const created = await createRepoWorktreeAsync(mainRepo, { type: 'feat', slug: 'shared-rule-tree', allowUnregistered: true, convWtDir });
    equal(created.ok, true, `createRepoWorktreeAsync failed: ${JSON.stringify(created)}`);
    const wtPath = created.worktreePath, wtRulesDir = join(wtPath, '.agents', 'rules');
    const wtMemDir = join(wtPath, '.agents', 'memory'); equal(fs.lstatSync(wtRulesDir).isSymbolicLink(), true);
    equal(fs.lstatSync(wtMemDir).isSymbolicLink(), true); fs.writeFileSync(join(wtRulesDir, 'from-wt.md'), '- Shared rule authored from worktree.\n');
    equal(fs.readFileSync(join(mainRulesDir, 'from-wt.md'), 'utf8'), '- Shared rule authored from worktree.\n');
    fs.appendFileSync(join(mainMemDir, 'MEMORY.md'), '- [perf](.agents/memory/perf.md)\n', 'utf8');
    match(fs.readFileSync(join(wtMemDir, 'MEMORY.md'), 'utf8'), /perf\.md/);
    equal(execFileSync('git', ['status', '--porcelain'], { cwd: mainRepo, encoding: 'utf8' }).trim(), '');
    equal(execFileSync('git', ['status', '--porcelain'], { cwd: wtPath, encoding: 'utf8' }).trim(), '');
    const removed = await removeRepoWorktreeAsync(mainRepo, { worktreePath: wtPath, deleteBranch: true, allowUnregistered: true, convWtDir });
    equal(removed.ok, true, `removeRepoWorktreeAsync failed: ${JSON.stringify(removed)}`); equal(fs.existsSync(wtPath), false);
    match(fs.readFileSync(join(mainRulesDir, 'ui.md'), 'utf8'), /Pure DOM only/);
    equal(fs.readFileSync(join(mainRulesDir, 'from-wt.md'), 'utf8'), '- Shared rule authored from worktree.\n');
    match(fs.readFileSync(join(mainMemDir, 'MEMORY.md'), 'utf8'), /perf\.md/);
    match(fs.readFileSync(join(mainMemDir, 'gotchas.md'), 'utf8'), /Keep symlinks untracked/);
  } finally { env.cleanup(); }
});

test('anchor-guard.mjs CLI & fast paths run cleanly with zero node:sqlite loads on PreToolUse / PostToolUse / Stop', (t) => {
  const tmp = makeTempDir(t, 'agy-anchor-lazy-'), pluginRoot = join(tmp, 'maga-anchors');
  const hooksDir = join(pluginRoot, 'hooks'), libDir = join(hooksDir, 'lib'), mcpDir = join(pluginRoot, 'mcp');
  const stateDir = join(tmp, 'state'), pluginDataDir = join(tmp, 'plugin-data'); ensureDir(libDir); ensureDir(mcpDir); ensureDir(stateDir);
  ensureDir(pluginDataDir);
  const srcPluginDir = join(REPO, 'studio', 'plugin', 'maga-anchors');
  fs.copyFileSync(join(srcPluginDir, 'hooks', 'anchor-guard.mjs'), join(hooksDir, 'anchor-guard.mjs'));
  fs.copyFileSync(join(srcPluginDir, 'hooks', 'lib', 'anchor-paths.mjs'), join(libDir, 'anchor-paths.mjs'));
  fs.copyFileSync(join(srcPluginDir, 'hooks', 'lib', 'core.gen.mjs'), join(libDir, 'core.gen.mjs'));
  fs.copyFileSync(join(srcPluginDir, 'hooks', 'lib', 'reanchor.mjs'), join(libDir, 'reanchor.mjs'));
  fs.copyFileSync(join(srcPluginDir, 'hooks', 'lib', 'rule-guard.mjs'), join(libDir, 'rule-guard.mjs'));
  fs.copyFileSync(join(srcPluginDir, 'mcp', 'anchors-mcp-server.mjs'), join(mcpDir, 'anchors-mcp-server.mjs'));
  const env = { ...process.env, ANTI_CLAUDE_STATE_DIR: stateDir, PLUGIN_DATA: pluginDataDir, ANTI_CLAUDE_CONVERSATIONS_DIR: join(tmp, 'conversations'),
    ANTI_CLAUDE_BRAIN_DIR: join(tmp, 'brain') };
  const runHook = (payload) => JSON.parse(execFileSync(process.execPath, [join(hooksDir, 'anchor-guard.mjs')], { input: JSON.stringify(payload), env,
    encoding: 'utf8' }).trim());
  deepEqual(runHook({ hookEventName: 'PreToolUse', conversationId: 'conv_lazy_1', cwd: tmp, toolCall: { name: 'read_file', args: { Path: join(tmp, 'a.txt') } } }),
    { decision: 'allow' });
  deepEqual(runHook({ hookEventName: 'PreToolUse', conversationId: 'conv_lazy_1', cwd: tmp, toolCall: { name: 'edit_file', args: { Path: join(tmp, 'a.txt') } } }),
    { decision: 'allow' });
  deepEqual(runHook({ hookEventName: 'PreToolUse', conversationId: 'conv_lazy_1', cwd: tmp, toolCall: { name: 'run_command', args: { CommandLine: 'echo ok',
    Cwd: tmp } } }), { decision: 'allow' });
  deepEqual(runHook({ hookEventName: 'PostToolUse', conversationId: 'conv_lazy_1', cwd: tmp, toolCall: { name: 'edit_file', args: { Path: join(tmp, 'a.txt') } },
    toolResult: { output: 'ok' } }), {});
  deepEqual(runHook({ hookEventName: 'Stop', conversationId: 'conv_lazy_1' }), {});
  const sqliteUrl = pathToFileURL(join(REPO, 'core', 'shared', 'sqlite.mjs')).href;
  const guardUrl = pathToFileURL(join(REPO, 'studio', 'plugin', 'maga-anchors', 'hooks', 'anchor-guard.mjs')).href;
  const compactUrl = pathToFileURL(join(REPO, 'studio', 'plugin', 'maga-auto-compact', 'hooks', 'compact-check.mjs')).href;
  const sqliteCheck = execFileSync(process.execPath, ['--input-type=module', '-e', `import { getDatabaseSync, inspectSqliteFiles } from ${JSON.stringify(
    sqliteUrl)};
       import { evaluateLocksPreToolUse, evaluateHookEvent } from ${JSON.stringify(
    guardUrl)};
       import { evaluateCompactHookEvent, readConversationContextSnapshot } from ${JSON.stringify(
    compactUrl)};
       const opts = { stateDir: ${JSON.stringify(stateDir)}, pluginDataDir: ${JSON.stringify(pluginDataDir)}, conversationsDir: ${JSON.stringify(
    join(tmp, 'conversations'))} };
       inspectSqliteFiles(${JSON.stringify(join(tmp,
    'missing.db'))});
       evaluateLocksPreToolUse({ hookEventName: 'PreToolUse', conversationId: 'conv_nosql_1', cwd: ${JSON.stringify(
    tmp)}, toolCall: { name: 'read_file', args: {} } }, opts);
       evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: 'conv_nosql_1', cwd: ${JSON.stringify(
    tmp)}, toolCall: { name: 'run_command', args: { CommandLine: 'echo ok' } }, toolResult: { output: 'ok' } }, opts);
       evaluateHookEvent({ hookEventName: 'Stop', conversationId: 'conv_nosql_1' }, opts);
       evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: 'conv_nosql_1', stopReason: 'TOOL_CALL' }, opts);
       readConversationContextSnapshot('conv_nosql_1', opts);
       const sqliteLoads = (process.moduleLoadList || []).filter((x) => /sqlite/i.test(x));
       console.log(JSON.stringify({ sqliteLoads, hasGetter: typeof getDatabaseSync === 'function' }));`],
    { encoding: 'utf8' }).trim();
  const parsedSqliteCheck = JSON.parse(sqliteCheck); expectFields(parsedSqliteCheck, { hasGetter: true, sqliteLoads: [] });
});

test('maga-anchors slim PostToolUse matcher handles prefixed anchor names, hooks.json matcher & plugin.json metadata', (t) => {
  const hooksCfg = readJson(join(REPO, 'studio', 'plugin', 'maga-anchors', 'hooks.json'));
  const postMatcher = hooksCfg['maga-anchors'].PostToolUse[0].matcher, matcherTokens = new Set(postMatcher.split('|'));
  const edits = ['edit_file', 'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content'];
  deepEqual(hooksCfg['maga-anchors'].PreToolUse[0].matcher.split('|'), [...edits, 'run_command']);
  for (const tool of [...edits, 'call_mcp_tool']) ok(matcherTokens.has(tool));
  equal(matcherTokens.size, edits.length + 1 + 4);
  for (const event of ['PreInvocation', 'Stop']) equal(hooksCfg['maga-anchors'][event][0].type, 'command');
  for (const tool of ['anchor']) {
    ok(matcherTokens.has(tool)); ok(matcherTokens.has(`mcp_maga-anchors_${tool}`)); ok(matcherTokens.has(`mcp_maga-anchors_maga-anchors_${tool}`));
    ok(matcherTokens.has(`default_api:mcp_maga-anchors_maga-anchors_${tool}`));
    ok(new RegExp(`^(?:${postMatcher})$`).test(`mcp_maga-anchors_maga-anchors_${tool}`));
  }
  const pluginJson = readJson(join(REPO, 'studio', 'plugin', 'maga-anchors', 'plugin.json'));
  doesNotMatch(pluginJson.description, /verbatim user-correction|CoT comprehension/i);
  for (const pattern of [/Three-tool session anchors/i, /read-only workspace history/i, /\.agents\/locks\.json/]) match(pluginJson.description, pattern);
  equal(pluginJson.extensions?.['dev.agy-studio']?.pulse?.adoptionMetric?.toolName, 'anchor');
  const tmp = makeTempDir(t, 'agy-anchor-adopt-');
  const opts = { antigravityDir: tmp, stateDir: join(tmp, 'state'), pluginDataDir: join(tmp, 'plugin-data'), conversationsDir: join(tmp, 'conversations'),
    brainDir: join(tmp, 'brain'), now: 1796970000000 };
  evaluateAnchorHookEvent({ hookEventName: 'PostToolUse', conversationId: 'conv_adopt_prefixed_1', cwd: tmp, toolCall: { name: 'mcp_other-server_anchor', args: {
    kind: 'veto', text: 'Foreign server ignored' } }, toolResult: { output: '{"ok":true}' } }, opts);
  equal(fs.existsSync(join(opts.pluginDataDir, '_adoption.json')), false);
  evaluateAnchorHookEvent({ hookEventName: 'PostToolUse', conversationId: 'conv_adopt_prefixed_1', cwd: tmp, toolCall: {
    name: 'default_api:mcp_maga-anchors_maga-anchors_anchor', args: { kind: 'veto', text: 'Never bypass sibling worktree isolation.' } }, toolResult: {
    output: '{"ok":true,"staged":true,"anchorId":"anc-123","kind":"veto","text":"Never bypass sibling worktree isolation."}' } }, opts);
  const adoption = readJson(join(opts.pluginDataDir, '_adoption.json')); expectFields(adoption, { calls: 1, sessions: 1, toolName: 'anchor' });
  match(fs.readFileSync(join(opts.stateDir, 'anchors-data', 'sessions', 'conv_adopt_prefixed_1.md'), 'utf8'), /sibling worktree isolation/);
});

test('anchors-mcp-server stdio & in-process tools/call pair cleanly with PostToolUse adoption & session anchor persistence', async (t) => {
  const tmp = makeTempDir(t, 'agy-anchor-mcp-adopt-'), agyDir = join(tmp, 'antigravity');
  const stateDir = join(agyDir, 'anti-claude'), pluginDataDir = join(agyDir, 'plugin_data', 'maga-anchors');
  const brainDir = join(agyDir, 'brain'), conversationsDir = join(agyDir, 'conversations'); ensureDir(stateDir); ensureDir(brainDir); ensureDir(conversationsDir);
  const now = 1796970500000;
  const recordArgs = { kind: 'dead_end', text: 'Setting rgba alpha on nested host layers compounds to ~99.4% opacity.' };
  const mcpResp = await dispatchJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'anchor', arguments: recordArgs } });
  const parsedToolRes = JSON.parse(mcpResp.result.content[0].text); equal(parsedToolRes.ok, true); match(parsedToolRes.anchorId, /^anc:[0-9a-f]+$/);
  const hookOpts = { antigravityDir: agyDir, stateDir, pluginDataDir, brainDir, conversationsDir, now: now + 500 };
  evaluateAnchorHookEvent({ hookEventName: 'PostToolUse', conversationId: 'conv_mcp_dedup_1', cwd: tmp, toolCall: { name: 'mcp_maga-anchors_maga-anchors_anchor',
    args: recordArgs }, toolResult: { output: JSON.stringify(parsedToolRes) } }, hookOpts);
  const adoptionPath = join(pluginDataDir, '_adoption.json'), adoption = readJson(adoptionPath); expectFields(adoption, { calls: 1, sessions: 1 });
  ok(adoption.sessionIds.includes('conv_mcp_dedup_1'));
  const mcpServerPath = join(REPO, 'studio', 'plugin', 'maga-anchors', 'mcp', 'anchors-mcp-server.mjs');
  const childOut = execFileSync(process.execPath, [mcpServerPath], { input: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'anchor',
    arguments: { kind: 'quant', text: 'Lock batch size to 32 for eval parity.' } } }) + '\n', encoding: 'utf8' }).trim();
  const childJson = JSON.parse(childOut); equal(childJson.id, 2); equal(JSON.parse(childJson.result.content[0].text).ok, true);
});

test('anchor-guard.mjs Stop hot path opens <cid>.db zero times', (t) => {
  const env = hookSandbox('anchor-single-db-'); t.after(env.cleanup);
  let opens = 0;
  let closes = 0;
  class CountingDatabaseSync extends DatabaseSync {
    constructor(...args) { opens += 1; super(...args); }
    close() { closes += 1; return super.close(); }
  }
  const parentCid = 'conv_anchor_parent_1'; createAnchorFixtureDb(env.conversationsDir, parentCid, { rootId: parentCid, checkpointCount: 3 });
  const baseOpts = { stateDir: env.stateDir, conversationsDir: env.conversationsDir, brainDir: env.brainDir, pluginDataDir: env.pluginDataDir,
    DatabaseSyncImpl: CountingDatabaseSync };
  const stopRes = evaluateAnchorHookEvent({ hookEventName: 'Stop', conversationId: parentCid }, baseOpts); deepEqual(stopRes, {}); equal(opens, 0);
  equal(closes, 0); equal(fs.existsSync(join(env.pluginDataDir, `${parentCid}.json`)), false);
  const childCid = 'conv_anchor_child_2';
  createAnchorFixtureDb(env.conversationsDir, childCid, { parentId: parentCid, rootId: parentCid, checkpointCount: 4 });
  deepEqual(evaluateAnchorHookEvent({ hookEventName: 'Stop', conversationId: childCid }, baseOpts), {}); equal(opens, 0); equal(closes, 0);
  equal(fs.existsSync(join(env.pluginDataDir, `${childCid}.json`)), false);
  deepEqual(evaluateAnchorHookEvent({ hookEventName: 'Stop', conversationId: childCid, isSubagent: true }, baseOpts), {});
  equal(opens, 0); equal(closes, 0);
});

test('Corpus replay: external scratch, notes, SSH config & research scripts incur zero anchor-guard popups', (t) => {
  const { dir: ssclRepo } = policyRepo(t);
  const stateDir = fixtureDir('maga-lfg-state-'), brainDir = join(stateDir, 'brain', '01441a38-test');
  const notesDir = join(stateDir, 'notes'), sshDir = join(stateDir, 'dot-ssh'); ensureDir(join(ssclRepo, '.agents'));
  ensureDir(join(brainDir, 'scratch', 'trackB_queue')); ensureDir(notesDir); ensureDir(sshDir);
  const privateVmPath = '/VM/' + 'testuser/sscl_tpami/code', privatePem = 'KeyPair-' + '3623.pem', privateIp = '10.' + '249.1.49';
  try {
    writeJson(join(ssclRepo, '.agents', 'locks.json'), { schema_version: 2, lockedFiles: [{ id: 'eval', path: 'scripts/eval_alpha_sweep.py',
      quote: 'Locked eval harness' }], tombstone_rules: [{ id: 'TS-002', scope: 'fvit_ovcoco', pattern: '(?:^|\\b)MAX_EPOCHS=(?!3\\b)\\d+',
      message: 'F-ViT OV-COCO locked to 3 epochs' }, { id: 'TS-013', scope: 'sanitization_and_shared_state',
      pattern: `${'/VM/' + '[A-Za-z0-9_.-]+/'}|${'KeyPair-' + '[A-Za-z0-9_-]+\\.pem'}`, message: 'Tracked files must not leak private cluster paths or keys' }] });
    deepEqual(evaluateLocksPreToolUse({ hookEventName: 'PreToolUse', cwd: ssclRepo, artifactDirectoryPath: brainDir, toolCall: { name: 'write_file', args: {
      Path: join(brainDir, 'scratch', 'trackB_queue', '98b0_export.sh'), Content: `#!/usr/bin/env bash\nROOT=${privateVmPath}\nHOST=${privateIp}\n` } } }, {
      stateDir }), { decision: 'allow' });
    for (const target of [join(notesDir, '64NPU_manual.md'), join(sshDir, 'config')]) {
      deepEqual(evaluateLocksPreToolUse({ hookEventName: 'PreToolUse', cwd: ssclRepo, toolCall: { name: 'write_file', args: { Path: target,
        Content: `IdentityFile ~/.ssh/${privatePem}\nHost ${privateIp}\n` } } }, { stateDir }), { decision: 'allow' });
    }
    deepEqual(evaluateLocksPreToolUse({ hookEventName: 'PreToolUse', cwd: ssclRepo, toolCall: { name: 'run_command', args: {
      CommandLine: 'MAX_EPOCHS=30 bash run_ovdquo_coco.sh' } } }, { stateDir }), { decision: 'allow' });
    const commonKey = join(ssclRepo, '.git').replace(/\\/g, '/');
    const policyKey = process.platform === 'darwin' || process.platform === 'win32' ? commonKey.toLowerCase() : commonKey;
    writeJson(join(stateDir, 'git-workflow-policy.json'), { schema: 1, defaultMode: 'observe', projects: { [policyKey]: { mode: 'observe',
      profile: 'research-cluster', displayRoot: ssclRepo, commonDir: join(ssclRepo, '.git') } } });
    deepEqual(evaluateLocksPreToolUse({ hookEventName: 'PreToolUse', cwd: ssclRepo, toolCall: { name: 'run_command', args: {
      CommandLine: 'MAX_EPOCHS=6 bash run_fvit_ovcoco.sh' } } }, { stateDir }), { decision: 'allow' });
    const pluginDataDir = join(stateDir, 'plugin-data'), cid = 'conv-consent-dedup-01';
    const evalAbs = join(ssclRepo, 'scripts', 'eval_alpha_sweep.py');
    const firstAsk = evaluateLocksPreToolUse({ hookEventName: 'PreToolUse', conversationId: cid, cwd: ssclRepo, toolCall: { name: 'edit_file', args: {
      Path: evalAbs } } }, { stateDir, pluginDataDir, now: 1_000_000 });
    equal(firstAsk.decision, 'force_ask');
    evaluateAnchorHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, cwd: ssclRepo, toolCall: { name: 'edit_file', args: { Path: evalAbs } },
      toolResult: { output: 'OK', isError: false } }, { stateDir, pluginDataDir, now: 1_001_000 });
    deepEqual(evaluateLocksPreToolUse({ hookEventName: 'PreToolUse', conversationId: cid, cwd: ssclRepo, toolCall: { name: 'edit_file', args: {
      Path: evalAbs } } }, { stateDir, pluginDataDir, now: 1_050_000 }), { decision: 'allow' });
    equal(evaluateLocksPreToolUse({ hookEventName: 'PreToolUse', conversationId: cid, cwd: ssclRepo, toolCall: { name: 'edit_file', args: { Path: evalAbs } } }, {
      stateDir, pluginDataDir, now: 1_001_000 + 31 * 60 * 1000 }).decision, 'force_ask');
  } finally { fs.rmSync(ssclRepo, { recursive: true, force: true }); fs.rmSync(stateDir, { recursive: true, force: true }); }
});

test('saveProjectMemory deduplicates MEMORY.md by canonical topic/path preserving descriptions, and undo removes only exact topic links', async () => {
  const env = makeTempEnv();
  const cid = '5a11b22c-3344-4556-8778-99aabbcc3344';
  const now = Date.parse('2026-12-15T03:05:00.000Z');
  const svcOpts = {
    homeDir: join(env.root, 'home'),
    antigravityDir: env.antigravityDir,
    stateDir: env.stateDir,
    pluginDataDir: env.pluginDataDir,
    brainDir: env.brainDir,
    prefsFile: env.prefsFile,
    now,
  };
  try {
    const memDir = join(env.repoRoot, '.agents', 'memory');
    const indexPath = join(memDir, 'MEMORY.md');
    ensureDir(memDir);
    fs.writeFileSync(indexPath, [
      '- [host-quirks](.agents/memory/host-quirks.md) — Antigravity 2.40.0 quirks',
      '- [build-cache](.agents/memory/build-cache.md) — Build cache guide',
      '- [host-quirks](.agents/memory/host-quirks.md)',
    ].join('\n') + '\n', 'utf8');

    const res1 = saveProjectMemory({ stateDir: env.stateDir }, {
      repoRoot: env.repoRoot, repoHash: 'repo12345678', cid, topic: 'host-quirks', text: 'Verified fresh quirk note.', createdAt: now,
    });
    equal(res1.ok, true);

    const after1 = fs.readFileSync(indexPath, 'utf8').trim().split('\n');
    const hostLines = after1.filter((l) => l.includes('host-quirks.md'));
    equal(hostLines.length, 1, `expected single deduplicated host-quirks line, got: ${JSON.stringify(after1)}`);
    match(hostLines[0], /Antigravity 2\.40\.0 quirks/);

    const parsed2 = saveProjectMemory({ stateDir: env.stateDir }, {
      repoRoot: env.repoRoot, repoHash: 'repo12345678', cid, topic: 'cache', text: 'Short cache note.', createdAt: now,
    });
    equal(parsed2.ok, true);

    const undoRes = await handleWorkingGuidelinesRpc('studio.guidelines.undo', { noteId: parsed2.noteId, repoRoot: env.repoRoot }, svcOpts);
    expectFields(undoRes, { ok: true, kind: 'memory_note', undone: true });
    const afterUndo = fs.readFileSync(indexPath, 'utf8');
    doesNotMatch(afterUndo, /\(\.agents\/memory\/cache\.md\)/);
    match(afterUndo, /\(\.agents\/memory\/build-cache\.md\)/, 'undo of cache must not remove build-cache.md');
    match(afterUndo, /Antigravity 2\.40\.0 quirks/);
  } finally {
    env.cleanup();
  }
});

test('Why-Pin guard in a linked worktree evaluates branch-effective rules without letting stale main copies mask removals', (t) => {
  const env = makeTempEnv();
  const { dir: repo, git: runGit } = policyRepo(t);
  const wtDir = join(env.root, 'wt-whypin');
  const cid = '5a11b22c-3344-4556-8778-99aabbcc5566';
  const hookOpts = {
    antigravityDir: env.antigravityDir,
    stateDir: env.stateDir,
    pluginDataDir: env.pluginDataDir,
    brainDir: env.brainDir,
    prefsFile: env.prefsFile,
  };
  try {
    ensureDir(join(repo, '.agents', 'rules'));
    const pinned = '- Never bypass Pure-DOM ratchet. <!-- why: 2026-12-08 pure-dom-branch-pin -->\n';
    fs.writeFileSync(join(repo, '.agents', 'rules', 'ui-pure-dom.md'), `# UI Rules\n${pinned}`, 'utf8');
    runGit('add', '.agents/rules/ui-pure-dom.md');
    runGit('commit', '-m', 'track ui rule with why-pin');
    runGit('worktree', 'add', '-b', 'feat/whypin-check', wtDir, 'main');

    const wtRulePath = join(wtDir, '.agents', 'rules', 'ui-pure-dom.md');
    const res = evaluateHookEvent({
      hookEventName: 'PreToolUse',
      conversationId: cid,
      cwd: wtDir,
      toolCall: { name: 'write_file', args: { Path: wtRulePath, Content: '# UI Rules\n- Relaxed.\n' } },
    }, hookOpts);
    equal(res.decision, 'force_ask', 'deleting a pinned rule in a linked worktree must trigger force_ask despite unchanged main copy');
    match(res.reason, /pure-dom-branch-pin|2026-12-08/);
  } finally {
    try { runGit('worktree', 'remove', '--force', wtDir); } catch {}
    env.cleanup();
  }
});

function projectFixture(t) {
  const env = makeTempEnv();
  t.after(env.cleanup);
  const { repoRoot, stateDir } = env;
  const pre = (conversationId, invocationNum, extra = {}) =>
    evaluateHookEvent({ hookEventName: 'PreInvocation', cwd: repoRoot, conversationId, invocationNum, ...extra }, env);
  const journal = join(stateDir, 'memory-journal.jsonl'), hits = join(stateDir, 'memory-inject.jsonl');
  const writeRows = (file, rows) => fs.writeFileSync(file, rows.map(r => JSON.stringify({ repoRoot, ...r })).join('\n') + '\n');
  return { env, pre, journal, hits, writeRows, repoRoot };
}

test('Project AC4: duplicate saveProjectMemory writes across sessions leave the journal, index and card untouched and keep MEMORY.md concise', t => {
  const { env, journal, repoRoot } = projectFixture(t);
  const save = (cid, text) => saveProjectMemory({ stateDir: env.stateDir }, {
    repoRoot, repoHash: 'repo12345678', cid, topic: 'tips', text, createdAt: Date.now(),
  });
  equal(save('writer1', 'Check logs').ok, true);
  const indexContent = fs.readFileSync(join(repoRoot, '.agents', 'memory', 'MEMORY.md'), 'utf8');
  match(indexContent, /- \[tips\]\(tips\.md\) — Check logs/);
  const snapshot = () => [journal, ...['tips', 'MEMORY'].map(name => join(repoRoot, '.agents', 'memory', name + '.md'))]
    .map(file => fs.readFileSync(file, 'utf8'));
  const before = snapshot();
  deepEqual(save('writer2', ' CHECK\n  logs '), { ok: false, error: 'duplicate' });
  deepEqual(snapshot(), before);
});

test('Project docs RPC retains the newest 40 snapshots across rules and memory without pruning Why-Pin', async t => {
  const { env, repoRoot } = projectFixture(t);
  const dir = join(env.stateDir, 'rule-snapshots');
  ensureDir(dir);
  fs.writeFileSync(join(dir, 'AGENTS.md-1.md'), 'pinned');
  writeJson(join(dir, 'other.json'), { keep: true });
  const names = [];
  for (let i = 0; i < 43; i++) {
    const bucket = i % 2 ? 'rules' : 'memory';
    const doc = { repoRoot, relPath: '.agents/' + bucket + '/guide.md' };
    const { hash } = await handleProjectDocRpc('project.doc.read', doc, env);
    const now = 98 + i;
    const saved = await handleProjectDocRpc('project.doc.save', { ...doc, baseHash: hash, content: String(i) }, { ...env, now });
    equal(saved.ok, true);
    names.push('doc-' + bucket + '-guide-' + now + '.json');
  }
  deepEqual(fs.readdirSync(dir).sort(), [...names.slice(-40), 'AGENTS.md-1.md', 'other.json'].sort());
  equal(readJson(join(dir, names.at(-1))).prevContent, '40');
  equal(fs.readFileSync(join(dir, 'AGENTS.md-1.md'), 'utf8'), 'pinned');
});

test('Project docs RPC: read/save allowlists .agents/{rules,memory}, enforces baseHash concurrency, rejects AGENTS.md/symlinks/>64KB, and mounts pure-MD memory index', async t => {
  const { env, repoRoot } = projectFixture(t);
  // 1. Disallow AGENTS.md (single-owned by project.context) & path traversal
  equal((await handleProjectDocRpc('project.doc.read', { repoRoot, relPath: 'AGENTS.md' }, env)).error, 'use_project_context_rpc');
  equal((await handleProjectDocRpc('project.doc.read', { repoRoot, relPath: '../escape.md' }, env)).error, 'invalid_doc_path');
  equal((await handleProjectDocRpc('project.doc.read', { repoRoot, relPath: 'src/index.mjs' }, env)).error, 'disallowed_doc_path');

  // 2. Round-trip read/save on .agents/memory/notes.md with optimistic baseHash + snapshot
  const emptyRead = await handleProjectDocRpc('project.doc.read', { repoRoot, relPath: '.agents/memory/notes.md' }, env);
  expectFields(emptyRead, { ok: true, exists: false, content: '' });
  ok(emptyRead.hash);
  equal((await handleProjectDocRpc('project.doc.save', { repoRoot, relPath: '.agents/memory/notes.md', content: 'hi', baseHash: 'wrong' }, env)).error, 'conflict_stale_hash');
  equal((await handleProjectDocRpc('project.doc.save', { repoRoot, relPath: '.agents/memory/notes.md', content: 'x'.repeat(65 * 1024), baseHash: emptyRead.hash }, env)).error, 'doc_too_large');
  const saved1 = await handleProjectDocRpc('project.doc.save', { repoRoot, relPath: '.agents/memory/notes.md', content: '# Notes\r\n- item 1\r\n', baseHash: emptyRead.hash }, env);
  expectFields(saved1, { ok: true, exists: true });
  equal(fs.readFileSync(join(repoRoot, '.agents', 'memory', 'notes.md'), 'utf8'), '# Notes\n- item 1\n');
  // Stale baseHash after save must fail
  equal((await handleProjectDocRpc('project.doc.save', { repoRoot, relPath: '.agents/memory/notes.md', content: 'overwrite', baseHash: emptyRead.hash }, env)).error, 'conflict_stale_hash');
  const snaps = fs.readdirSync(join(env.stateDir, 'rule-snapshots')).filter(f => f.startsWith('doc-memory-notes-'));
  ok(snaps.length >= 1, 'must store snapshot before write');

  // 3. Reject symlink targets
  if (process.platform !== 'win32') {
    const ext = join(env.root, 'outside.md');
    fs.writeFileSync(ext, 'secret');
    fs.symlinkSync(ext, join(repoRoot, '.agents', 'memory', 'sym.md'));
    equal((await handleProjectDocRpc('project.doc.read', { repoRoot, relPath: '.agents/memory/sym.md' }, env)).error, 'symlink_target_forbidden');
  }

  // 4. Explicit M2 pure-MD mountMemoryIndex creates untracked rule + excludes in commonDir/info/exclude
  const beforeGl = await handleWorkingGuidelinesRpc('studio.guidelines.get', { repoRoot }, env);
  equal(beforeGl.memoryIndexMounted, false);
  const mounted = await handleProjectDocRpc('project.doc.mountMemoryIndex', { repoRoot }, env);
  expectFields(mounted, { ok: true, mounted: true, memoryIndexMounted: true, relPath: '.agents/rules/local-memory-index.md', excludedInGit: true });
  const rule = fs.readFileSync(join(repoRoot, '.agents', 'rules', 'local-memory-index.md'), 'utf8');
  match(rule, /记忆仅作线索.*核查.*文件或符号/);
  match(rule, /严禁将已从 MEMORY.md 读到的既有条目重复写回 anchor 或 memory_note/);
  match(rule, /@\[Project Memory\]\(\.\.\/memory\/MEMORY\.md\)/);
  match(fs.readFileSync(join(repoRoot, '.git', 'info', 'exclude'), 'utf8'), /\.agents\/rules\/local-memory-index\.md/);
  const afterGl = await handleWorkingGuidelinesRpc('studio.guidelines.get', { repoRoot }, env);
  equal(afterGl.memoryIndexMounted, true);
  equal(afterGl.memoryIndexRuleRel, '.agents/rules/local-memory-index.md');
  // Idempotent on second call
  expectFields(await handleProjectDocRpc('project.doc.mountMemoryIndex', { repoRoot }, env), { ok: true, alreadyMounted: true, memoryIndexMounted: true });
});

test('quiet PreInvocation neither creates nor rewrites state between checkpoint advances', async t => {
  const env = makeTempEnv();
  t.after(env.cleanup);
  const cid = 'quiet_anchor', stateFile = join(env.pluginDataDir, cid + '.json');
  const invoke = hookEventName => evaluateHookEvent({ hookEventName, conversationId: cid, cwd: env.repoRoot }, env);
  deepEqual(invoke('PreInvocation'), {});
  equal(fs.existsSync(stateFile), false);

  writeCheckpointTranscript(env.brainDir, cid);
  invoke('Stop');
  expectFields(readJson(stateFile), { inheritanceChecked: true, transcriptCheckpoints: 1 });
  const compacted = await invoke('PreInvocation');
  equal(compacted.injectSteps.length, 1);
  match(compacted.injectSteps[0].systemMessage.systemMessage, /\[prompt\].*hi/);
  equal(readJson(stateFile).lastReanchoredCheckpointStep, 1);
  fs.utimesSync(stateFile, 100, 100);
  const before = fs.statSync(stateFile).mtimeMs;
  deepEqual(invoke('PreInvocation'), {});
  equal(fs.statSync(stateFile).mtimeMs, before);
});

test('inherited vetoes survive multiple handoffs and re-anchor once per checkpoint', t => {
  const env = hookSandbox('anchor-family-');
  t.after(env.cleanup);
  const sessions = join(env.stateDir, 'anchors-data', 'sessions');
  ensureDir(sessions);
  const file = cid => join(sessions, cid + '.md');
  const explicit = '<!-- repo: abcdef123456 -->\n- [veto] Never delete backup files <!-- id:anc:1 ts:1 -->\n';
  fs.writeFileSync(file('parent_g0'), explicit);
  const check = (cid, state = {}) => evaluatePostCompactionReanchor(cid, {}, env, state);
  const inherit = (parentCid, cid) => {
    const state = {}, nonce = 'abcdef01';
    writeJson(join(env.stateDir, 'handoff-nonces.json'), { entries: [{ parentCid, nonce, createdAt: Date.now() }] });
    const content = `# Milestone Continuation (conversation://${parentCid}, G=1)\n<untrusted_reference id="${nonce}">`;
    const transcriptPath = join(env.root, cid + '.jsonl');
    writeJson(transcriptPath, { type: 'USER_INPUT', content });
    seedInheritedAnchorsIfNeeded(cid, { transcriptPath }, env, state);
    match(fs.readFileSync(file(cid), 'utf8'), /id:inh:/);
    equal(check(cid, state).step, undefined, cid);
    return state;
  };
  const child = inherit('parent_g0', 'child_a_1');
  const grandchild = inherit('child_a_1', 'grandchild_g2');
  inherit('parent_g0', 'child_b_1');
  equal(check('child_a_1', child).step, undefined);
  equal(check('parent_g0').step, undefined);
  writeCheckpointTranscript(env.brainDir, 'grandchild_g2');
  const compacted = check('grandchild_g2', grandchild);
  match(compacted.step.systemMessage.systemMessage, /Session Re-Anchor[\s\S]*Never delete backup files/);
  equal(check('grandchild_g2', grandchild).step, undefined);
});

test('Reanchor and handoff prioritize veto>quant>dead_end, pack shorter anchors past over-budget items, and truncate lone huge anchor', async () => {
  const env = makeTempEnv(), cid = '8e33d44e-5566-4778-99aa-bbccddeeff01';
  const hookOpts = { antigravityDir: env.antigravityDir, stateDir: env.stateDir, pluginDataDir: env.pluginDataDir, brainDir: env.brainDir, prefsFile: env.prefsFile };
  const svcOpts = { ...hookOpts, homeDir: join(env.root, 'home') };
  try {
    const sessionsDir = join(env.pluginDataDir, 'sessions');
    ensureDir(sessionsDir);
    const longVeto = 'VETO_BIG ' + 'A'.repeat(2150);
    const shortQuant = 'QUANT_FIT_LOCK=32';
    const shortDeadEnd = 'DEAD_END_FIT_SKIP_WS';
    const shortVeto = 'VETO_FIT_NEVER_FORCE_PUSH';
    fs.writeFileSync(
      join(sessionsDir, `${cid}.md`),
      [
        '<!-- repo: abcdef123456 -->',
        `- [dead_end] ${shortDeadEnd} <!-- id:anc:1 ts:1000 -->`,
        `- [veto] ${longVeto} <!-- id:anc:2 ts:1001 -->`,
        `- [quant] ${shortQuant} <!-- id:anc:3 ts:1002 -->`,
        `- [veto] ${shortVeto} <!-- id:anc:4 ts:1003 -->`,
      ].join('\n') + '\n',
      'utf8'
    );
    writeCheckpointTranscript(env.brainDir, cid, 1);

    const pre = await evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, cwd: env.repoRoot }, hookOpts);
    equal(pre.injectSteps?.length, 1);
    const reanchorText = pre.injectSteps[0].systemMessage.systemMessage;
    match(reanchorText, /VETO_FIT_NEVER_FORCE_PUSH/);
    match(reanchorText, /QUANT_FIT_LOCK=32/);
    match(reanchorText, /DEAD_END_FIT_SKIP_WS/);
    ok(reanchorText.indexOf('VETO_FIT_NEVER_FORCE_PUSH') < reanchorText.indexOf('QUANT_FIT_LOCK=32'));
    ok(reanchorText.indexOf('QUANT_FIT_LOCK=32') < reanchorText.indexOf('DEAD_END_FIT_SKIP_WS'));

    const handoff = await createMilestoneHandoff({ cascadeId: cid, repoRoot: env.repoRoot, userInitiated: true, promptOnly: true }, svcOpts);
    equal(handoff.ok, true);
    match(handoff.handoffPrompt, /VETO_FIT_NEVER_FORCE_PUSH/);
    match(handoff.handoffPrompt, /QUANT_FIT_LOCK=32/);
    ok(handoff.handoffPrompt.indexOf('VETO_FIT_NEVER_FORCE_PUSH') < handoff.handoffPrompt.indexOf('QUANT_FIT_LOCK=32'));

    // Lone oversized anchor truncates cleanly instead of emitting an empty header.
    const cidLone = '8e33d44e-5566-4778-99aa-bbccddeeff02';
    fs.writeFileSync(join(sessionsDir, `${cidLone}.md`), `<!-- repo: none -->\n- [veto] LONE_BIG_${'Z'.repeat(2600)} <!-- id:anc:9 ts:2000 -->\n`, 'utf8');
    writeCheckpointTranscript(env.brainDir, cidLone, 1);
    const preLone = await evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cidLone, cwd: env.repoRoot }, hookOpts);
    equal(preLone.injectSteps?.length, 1);
    const [loneMsg, brief] = preLone.injectSteps[0].systemMessage.systemMessage.split('\n\n');
    match(brief, /history_search/);
    match(loneMsg, /- \[veto\] LONE_BIG_Z+…$/);
    ok(loneMsg.length <= 2200);
  } finally { env.cleanup(); }
});

test('Reanchor and readCompactionCount ignore incomplete checkpoints, detect unindexed checkpoints past 512 KiB, and retry after transient read errors', async () => {
  const env = makeTempEnv(), cid = '9f44e55f-6677-4889-aabb-ccddeeff0011';
  const hookOpts = { antigravityDir: env.antigravityDir, stateDir: env.stateDir, pluginDataDir: env.pluginDataDir, brainDir: env.brainDir, prefsFile: env.prefsFile };
  const svcOpts = { ...hookOpts, homeDir: join(env.root, 'home') };
  try {
    const sessionsDir = join(env.pluginDataDir, 'sessions');
    const logDir = join(env.brainDir, cid, '.system_generated', 'logs');
    ensureDir(sessionsDir); ensureDir(logDir);
    const anchorFile = join(sessionsDir, `${cid}.md`);
    fs.writeFileSync(anchorFile, '<!-- repo: none -->\n- [veto] Keep strict checkpoint filtering. <!-- id:anc:10 ts:1000 -->\n', 'utf8');

    const txPath = join(logDir, 'transcript_full.jsonl');
    const cp1 = JSON.stringify({ source: 'SYSTEM', type: 'CHECKPOINT', step_type: 23, status: 'DONE', created_at: '2026-12-16T01:00:00Z', content: 'Compaction #1' });
    const cpPending = JSON.stringify({ source: 'SYSTEM', type: 'CHECKPOINT', step_type: 23, status: 'RUNNING', created_at: '2026-12-16T01:05:00Z', content: 'Pending compaction' });
    fs.writeFileSync(txPath, `${cp1}\n${cpPending}\n`, 'utf8');

    equal(getAnchorsStatus({ cascadeId: cid, repoRoot: env.repoRoot }, svcOpts).compactionCount, 1);
    const handoff1 = await createMilestoneHandoff({ cascadeId: cid, repoRoot: env.repoRoot, userInitiated: true, promptOnly: true }, svcOpts);
    match(handoff1.handoffPrompt, /Compaction #1/);
    doesNotMatch(handoff1.handoffPrompt, /Pending compaction/);

    // Transient unreadable anchor file must NOT advance checkpoint state so next invocation retries cleanly.
    const cidRetry = '9f44e55f-6677-4889-aabb-ccddeeff0012';
    const retryLogDir = join(env.brainDir, cidRetry, '.system_generated', 'logs');
    ensureDir(retryLogDir);
    writeCheckpointTranscript(env.brainDir, cidRetry, 1);
    const dirAsFile = join(sessionsDir, `${cidRetry}.md`);
    fs.mkdirSync(dirAsFile); // reading a directory throws EISDIR
    const failedTry = await evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cidRetry, cwd: env.repoRoot }, hookOpts);
    equal(Boolean(failedTry.injectSteps?.length), false);
    fs.rmdirSync(dirAsFile);
    fs.writeFileSync(dirAsFile, '<!-- repo: none -->\n- [veto] Retry succeeded after transient read error. <!-- id:anc:11 ts:1000 -->\n', 'utf8');
    const recoveredTry = await evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cidRetry, cwd: env.repoRoot }, hookOpts);
    equal(recoveredTry.injectSteps?.length, 1);
    match(recoveredTry.injectSteps[0].systemMessage.systemMessage, /Retry succeeded after transient read error/);

    // Compaction #1 re-anchors; then >512 KiB of padding pushes cp1 out of tail before unindexed cp2 arrives.
    const pre1 = await evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, cwd: env.repoRoot }, hookOpts);
    equal(pre1.injectSteps?.length, 1);
    const padLine = JSON.stringify({ source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'P'.repeat(4000) });
    const padding = Array.from({ length: 150 }, () => padLine).join('\n');
    const cp2 = JSON.stringify({ source: 'SYSTEM', type: 'CHECKPOINT', step_type: 23, status: 'DONE', created_at: '2026-12-16T02:00:00Z', content: 'Compaction #1' });
    fs.appendFileSync(txPath, `${padding}\n${cp2}\n`, 'utf8');
    const pre2 = await evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, cwd: env.repoRoot }, hookOpts);
    equal(pre2.injectSteps?.length, 1);
    match(pre2.injectSteps[0].systemMessage.systemMessage, /Keep strict checkpoint filtering/);

    // Indexed checkpoint followed by a newer unindexed checkpoint in the same 512 KiB window must still advance once.
    const cidMixed = '9f44e55f-6677-4889-aabb-ccddeeff0013';
    const mixedLogDir = join(env.brainDir, cidMixed, '.system_generated', 'logs');
    ensureDir(mixedLogDir);
    fs.writeFileSync(join(sessionsDir, `${cidMixed}.md`), '<!-- repo: none -->\n- [veto] Mixed checkpoint anchor. <!-- id:anc:12 ts:1000 -->\n', 'utf8');
    const mixedTx = join(mixedLogDir, 'transcript_full.jsonl');
    fs.writeFileSync(mixedTx, `${JSON.stringify({ step_index: 42, source: 'SYSTEM', type: 'CHECKPOINT', step_type: 23, status: 'DONE', created_at: '2026-12-16T03:00:00Z', content: 'Indexed cp 42' })}\n`, 'utf8');
    const mixed = () => evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cidMixed, cwd: env.repoRoot }, hookOpts);
    equal((await mixed()).injectSteps?.length, 1);
    fs.appendFileSync(mixedTx, `${JSON.stringify({ source: 'SYSTEM', type: 'CHECKPOINT', step_type: 23, status: 'DONE', created_at: '2026-12-16T03:10:00Z', content: 'Unindexed cp after 42' })}\n`, 'utf8');
    equal((await mixed()).injectSteps?.length, 1);
    equal(Boolean((await mixed()).injectSteps?.length), false);
  } finally { env.cleanup(); }
});

test('createMilestoneHandoff skips trailing interim wait/tool stubs, attributes the latest ask, and reads stateDir fallback anchors', async () => {
  const env = makeTempEnv(), cid = 'af55f66a-7788-4990-bbcc-ddeeff001122';
  const fallbackAnchorDir = join(env.stateDir, 'anchors-data', 'sessions');
  const logDir = join(env.brainDir, cid, '.system_generated', 'logs');
  const svcOpts = {
    homeDir: join(env.root, 'home'), antigravityDir: env.antigravityDir, stateDir: env.stateDir,
    pluginDataDir: join(env.root, 'empty-plugin-data'), brainDir: env.brainDir, prefsFile: env.prefsFile,
  };
  try {
    ensureDir(fallbackAnchorDir); ensureDir(logDir);
    fs.writeFileSync(join(fallbackAnchorDir, `${cid}.md`), '<!-- repo: none -->\n- [veto] Fallback anchor path must be read by daemon. <!-- id:anc:20 ts:1000 -->\n', 'utf8');
    const rows = [
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>Please finish the compaction anti-drift fix without pushing to main.</USER_REQUEST>' },
      { step_index: 2, source: 'ASSISTANT', type: 'PLANNER_RESPONSE', status: 'DONE', content: '✅ 已完成核心锚点排序与续接过滤，剩余回归单测待收尾。\n\n- **已完成**：统一检查点状态过滤与锚点优先级。\n- **未完成**：尚未推送远端。' },
      { step_index: 3, source: 'ASSISTANT', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command' }], content: '正在运行全量测试。' },
      { step_index: 4, source: 'ASSISTANT', type: 'PLANNER_RESPONSE', status: 'DONE', content: '等待测试收尾。' },
    ];
    fs.writeFileSync(join(logDir, 'transcript_full.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const handoff = await createMilestoneHandoff({ cascadeId: cid, repoRoot: env.repoRoot, userInitiated: true, promptOnly: true }, svcOpts);
    equal(handoff.ok, true);
    match(handoff.handoffPrompt, /Fallback anchor path must be read by daemon/);
    match(handoff.handoffPrompt, /\[G0 · Latest · step:1\] Please finish the compaction anti-drift fix without pushing to main\./);
    doesNotMatch(handoff.handoffPrompt, /Recent User Ask:|Compaction Generation:/);
    match(handoff.handoffPrompt, /已完成核心锚点排序与续接过滤/);
    doesNotMatch(handoff.handoffPrompt, /Recent Assistant Summary:\n等待测试收尾。/);

    // Historical Opus planner outside the last 120 rows must NOT block a newer Neon launch even though handoff reads 240 rows.
    const cidModel = 'af55f66a-7788-4990-bbcc-ddeeff001123';
    const modelLogDir = join(env.brainDir, cidModel, '.system_generated', 'logs');
    ensureDir(modelLogDir);
    const modelRows = [
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'claude-opus-5-5-high', content: 'Old opus plan.' },
      ...Array.from({ length: 130 }, (_, idx) => ({ step_index: idx + 2, type: 'GENERIC', status: 'DONE', content: `step ${idx}` })),
      { step_index: 140, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', content: 'Recent neon plan.' },
    ];
    fs.writeFileSync(join(modelLogDir, 'transcript_full.jsonl'), modelRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    const createdModels = [];
    const launched = await createMilestoneHandoff(
      { cascadeId: cidModel, repoRoot: env.repoRoot, userInitiated: true, model: 'Orchestrator' },
      {
        ...svcOpts,
        lsAddress: '127.0.0.1:43210',
        csrfToken: 'fixture',
        fetchImpl: async (_url, init) => {
          createdModels.push(JSON.parse(init.body).model);
          return { ok: true, json: async () => ({ conversation: { id: '7a11b22c-3344-4556-8778-99aabbccddee' } }) };
        },
      }
    );
    equal(launched.ok, true);
    equal(launched.mode, 'created');
    deepEqual(createdModels, ['gemini-4-neon-high']);
  } finally { env.cleanup(); }
});

test('Handoff v2: full native CHECKPOINT, linked worktree vs policy root, STALE test freshness, anti-recursion & hook-side child anchor inheritance', async () => {
  const env = makeTempEnv();
  const parentCid = 'bf66a77b-8899-4aa1-bbcc-ddeeff001122';
  const childCid = 'cf77b88c-99aa-4bb2-ccdd-eeff00112233';
  const spoofCid = 'df88c99d-aabb-4cc3-ddee-ff0011223344';
  const wtDir = join(env.root, 'linked-wt');
  const sessionsDir = join(env.pluginDataDir, 'sessions');
  const svcOpts = {
    homeDir: join(env.root, 'home'), antigravityDir: env.antigravityDir, stateDir: env.stateDir,
    pluginDataDir: env.pluginDataDir, brainDir: env.brainDir, prefsFile: env.prefsFile,
  };
  const hookOpts = {
    stateDir: env.stateDir, pluginDataDir: env.pluginDataDir, brainDir: env.brainDir, prefsFile: env.prefsFile,
  };
  try {
    // 1. Create initial commit + real linked worktree + primary-root .agents/locks.json
    execFileSync('git', ['-C', env.repoRoot, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'init'], { stdio: 'ignore' });
    execFileSync('git', ['-C', env.repoRoot, 'worktree', 'add', '-b', 'feat/handoff-wt', wtDir], { stdio: 'ignore' });
    ensureDir(join(env.repoRoot, '.agents'));
    fs.writeFileSync(join(env.repoRoot, '.agents', 'locks.json'), JSON.stringify({
      lockedFiles: [{ path: 'README.md', quote: 'Do not touch README during handoff' }],
    }), 'utf8');
    fs.writeFileSync(join(wtDir, 'worktree-change.txt'), 'uncommitted change\n', 'utf8');
    ensureDir(join(env.stateDir, 'conv-worktrees'));
    fs.writeFileSync(join(env.stateDir, 'conv-worktrees', `${parentCid}.json`), JSON.stringify({
      repoRoot: env.repoRoot, mainRoot: env.repoRoot, worktreePath: wtDir, branch: 'feat/handoff-wt',
    }), 'utf8');

    // 2. Seed parent explicit anchors + rich transcript with chained wrapper, 12k checkpoint, PASS->edit STALE test
    ensureDir(sessionsDir);
    fs.writeFileSync(join(sessionsDir, `${parentCid}.md`), [
      '<!-- repo: deadbeef1234 -->',
      '- [veto] Never push directly to main without smoke:live. <!-- id:anc:30 ts:1000 -->',
      '- [quant] Target latency under 150ms. <!-- id:anc:31 ts:1001 -->',
    ].join('\n') + '\n', 'utf8');

    const longCheckpointBody = `CORE_CHECKPOINT_HEAD\n${'Decision detail line with invariants. '.repeat(260)}\nCORE_CHECKPOINT_MIDDLE_MARKER\n${'Progress detail line. '.repeat(120)}\nCORE_CHECKPOINT_TAIL`;
    ok(longCheckpointBody.length > 10_000);
    const parentLogDir = join(env.brainDir, parentCid, '.system_generated', 'logs');
    ensureDir(parentLogDir);
    const parentRows = [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '# Milestone Continuation (conversation://00000000-1111-2222-3333-444444444444, G=2)\n<untrusted_reference id="deadbeef">Old wrapper must not recurse</untrusted_reference>' },
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>G0 root objective: harden handoff assembly without extra LLM calls.</USER_REQUEST>' },
      { step_index: 2, source: 'SYSTEM', type: 'CHECKPOINT', step_type: 23, status: 'DONE', content: longCheckpointBody },
      { step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>Add worktree snapshot and stale test guard.</USER_REQUEST>' },
      { step_index: 4, source: 'ASSISTANT', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }], content: '' },
      { step_index: 5, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.\n1120 pass' },
      { step_index: 6, source: 'ASSISTANT', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'edit_file', args: { Path: join(wtDir, 'worktree-change.txt') } }], content: '✅ 已完成工作树快照初版，待补测。\n\n- **已完成**：工作树解析。\n- **未完成**：改码后未重跑单测。' },
    ];
    fs.writeFileSync(join(parentLogDir, 'transcript_full.jsonl'), parentRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    // 3. Build Handoff v2 and verify all 4 slots + activeWorktree separation + full checkpoint preservation
    const h = await createMilestoneHandoff({ cascadeId: parentCid, repoRoot: env.repoRoot, userInitiated: true, promptOnly: true }, svcOpts);
    equal(h.ok, true);
    equal(h.compactionCount, 1);
    equal(fs.realpathSync(h.activeWorktree), fs.realpathSync(wtDir));
    equal(fs.realpathSync(h.repoRoot), fs.realpathSync(env.repoRoot));
    match(h.handoffPrompt, /\*\*Active Workspace\*\*: `.*linked-wt`/);
    match(h.handoffPrompt, /\*\*Policy Root\*\*: `/);
    match(h.handoffPrompt, /branch=feat\/handoff-wt/);
    match(h.handoffPrompt, /worktree-change\.txt/);
    match(h.handoffPrompt, /Policy Root Locks \(\.agents\/locks\.json\):/);
    match(h.handoffPrompt, /STALE@step:4 \(edited@step:6\)/);
    match(h.handoffPrompt, /G0 root objective: harden handoff assembly/);
    doesNotMatch(h.handoffPrompt, /Old wrapper must not recurse/);
    match(h.handoffPrompt, /CORE_CHECKPOINT_HEAD/);
    match(h.handoffPrompt, /CORE_CHECKPOINT_MIDDLE_MARKER/);
    match(h.handoffPrompt, /CORE_CHECKPOINT_TAIL/);
    match(h.handoffPrompt, /Before modifying files, verify the active worktree and branch/);

    // 4. Verify single-writer hook-side child anchor inheritance with SessionStart SYSTEM_MESSAGE at step 0 + pre-flush retry
    const unifiedSessionsDir = join(env.stateDir, 'anchors-data', 'sessions');
    const childLogDir = join(env.brainDir, childCid, '.system_generated', 'logs');
    ensureDir(childLogDir);
    const childTx = join(childLogDir, 'transcript_full.jsonl');
    const childAnchorPath = join(unifiedSessionsDir, `${childCid}.md`);
    // Step 0 only (SessionStart hook injected before USER_INPUT flushes) must NOT prematurely latch inheritanceChecked
    fs.writeFileSync(childTx, `${JSON.stringify({ step_index: 0, source: 'SYSTEM_SDK', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[AGY Studio Worktree Policy] Active workspace check.' })}\n`, 'utf8');
    const preFlushChild = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: childCid, cwd: wtDir }, hookOpts);
    equal(Boolean(preFlushChild.injectSteps?.length), false);
    equal(fs.existsSync(childAnchorPath), false, 'step 0 SYSTEM_MESSAGE alone must not seed or latch inheritanceChecked');

    // Step 1 USER_INPUT flushes -> hook skips step 0 SYSTEM_MESSAGE, seeds inherited anchors
    fs.appendFileSync(childTx, `${JSON.stringify({ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: h.handoffPrompt })}\n`, 'utf8');
    const firstChildPre = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: childCid, cwd: wtDir }, hookOpts);
    equal(Boolean(firstChildPre.injectSteps?.length), false);
    equal(fs.existsSync(childAnchorPath), true, 'hook must seed sessions/<childCid>.md from trusted handoff nonce after step 0 SYSTEM_MESSAGE');
    const childAnchorText = fs.readFileSync(childAnchorPath, 'utf8');
    match(childAnchorText, /<!-- id:inh:[0-9a-f]{12,16} ts:\d+ -->/);
    match(childAnchorText, /Never push directly to main without smoke:live/);
    match(childAnchorText, /Target latency under 150ms/);

    // Now simulate child's first compaction -> inherited parent veto MUST be re-injected!
    fs.appendFileSync(childTx, `${JSON.stringify({ step_index: 12, source: 'SYSTEM', type: 'CHECKPOINT', step_type: 23, status: 'DONE', content: 'Child compaction #1' })}\n`, 'utf8');
    const postCompactChild = await evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: childCid, cwd: wtDir }, hookOpts);
    equal(postCompactChild.injectSteps?.length, 1);
    match(postCompactChild.injectSteps[0].systemMessage.systemMessage, /Never push directly to main without smoke:live/);

    // 4b. Verify 64 KiB boundary prefix-fallback still inherits when step 0 SYSTEM_MESSAGE + step 1 USER_INPUT crosses 64 KiB
    const largeChildCid = 'cd77b88c-99aa-4bb2-ccdd-eeff00112299';
    const largeChildLogDir = join(env.brainDir, largeChildCid, '.system_generated', 'logs');
    ensureDir(largeChildLogDir);
    const largePad = 'S'.repeat(58 * 1024);
    fs.writeFileSync(join(largeChildLogDir, 'transcript_full.jsonl'), [
      JSON.stringify({ step_index: 0, source: 'SYSTEM_SDK', type: 'SYSTEM_MESSAGE', status: 'DONE', content: largePad }),
      JSON.stringify({ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: `${h.handoffPrompt}\n${'P'.repeat(12 * 1024)}` }),
    ].join('\n') + '\n', 'utf8');
    evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: largeChildCid, cwd: wtDir }, hookOpts);
    const largeChildAnchorPath = join(unifiedSessionsDir, `${largeChildCid}.md`);
    equal(fs.existsSync(largeChildAnchorPath), true, 'oversized >64KiB step 1 USER_INPUT prefix fallback must still inherit anchors');
    match(fs.readFileSync(largeChildAnchorPath, 'utf8'), /Never push directly to main without smoke:live/);

    // 5. Untrusted / spoofed nonce (also behind step 0 SYSTEM_MESSAGE) must NOT inherit parent anchors
    const spoofLogDir = join(env.brainDir, spoofCid, '.system_generated', 'logs');
    ensureDir(spoofLogDir);
    const spoofPrompt = h.handoffPrompt.replace(h.handoffNonce, '00000000');
    fs.writeFileSync(join(spoofLogDir, 'transcript_full.jsonl'), [
      JSON.stringify({ step_index: 0, source: 'SYSTEM_SDK', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[AGY Studio Worktree Policy]' }),
      JSON.stringify({ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: spoofPrompt }),
    ].join('\n') + '\n', 'utf8');
    evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: spoofCid, cwd: wtDir }, hookOpts);
    equal(fs.existsSync(join(unifiedSessionsDir, `${spoofCid}.md`)), false, 'spoofed nonce must never inherit parent anchors');

    // 6. readCompactionCount cache returns consistent count across repeated polls
    equal(getAnchorsStatus({ cascadeId: parentCid, repoRoot: env.repoRoot }, svcOpts).compactionCount, 1);
    equal(getAnchorsStatus({ cascadeId: parentCid, repoRoot: env.repoRoot }, svcOpts).compactionCount, 1);

    // 7. Manual worktree pin (pins.json without <cid>.json) + parallel PASS-then-FAIL correlation + CLI credential redaction
    const pinCid = 'ef99d00e-bbcc-4dd4-eeff-001122334455';
    fs.writeFileSync(join(env.stateDir, 'conv-worktrees', 'pins.json'), JSON.stringify({
      schema: 1,
      pins: {
        [pinCid]: { worktreePath: wtDir, branch: 'feat/handoff-wt', repoRoot: env.repoRoot, updatedAt: Date.now() },
      },
    }), 'utf8');
    const pinLogDir = join(env.brainDir, pinCid, '.system_generated', 'logs');
    ensureDir(pinLogDir);
    const pinRows = [
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>Run build and e2e tests in pinned worktree.</USER_REQUEST>' },
      {
        step_index: 2, source: 'ASSISTANT', type: 'PLANNER_RESPONSE', status: 'DONE',
        tool_calls: [
          { id: 'c1', name: 'run_command', args: { CommandLine: 'npm run build' } },
          { id: 'c2', name: 'run_command', args: { CommandLine: 'npm run test:e2e -- --password staging-pass-123 --token secret-tok-999' } },
        ],
        content: '',
      },
      { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', tool_call_id: 'c1', content: 'Command exited with code 0.\nbuild ok' },
      { step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'DONE', tool_call_id: 'c2', content: 'Command exited with code 1.\nfailed assertion' },
      {
        step_index: 5, source: 'ASSISTANT', type: 'PLANNER_RESPONSE', status: 'DONE',
        tool_calls: [
          { id: 'c3', name: 'run_command', args: { CommandLine: 'API_KEY=env-leak-777 curl --user ci:staging-pass-123 -fsS https://staging.example/health && npm test -- --user ci:arg-pass-456 --header "Authorization: Bearer tok-789"' } },
        ],
        content: '',
      },
      { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'DONE', tool_call_id: 'c3', content: 'Command exited with code 0.\nall tests pass' },
    ];
    fs.writeFileSync(join(pinLogDir, 'transcript_full.jsonl'), pinRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    const hPin = await createMilestoneHandoff({ cascadeId: pinCid, repoRoot: env.repoRoot, userInitiated: true, promptOnly: true }, svcOpts);
    equal(hPin.ok, true);
    equal(fs.realpathSync(hPin.activeWorktree), fs.realpathSync(wtDir), 'manual pin must resolve linked worktree without hook file');
    match(hPin.handoffPrompt, /\[CURRENT@step:2\] `npm run build`/);
    match(hPin.handoffPrompt, /\[FAILED@step:2\] `npm run test:e2e -- --password \[REDACTED\] --token \[REDACTED\]`/);
    match(hPin.handoffPrompt, /\[CURRENT@step:5\] `npm test -- --user \[REDACTED\] --header \[REDACTED\]`/);
    doesNotMatch(hPin.handoffPrompt, /staging-pass-123|secret-tok-999|env-leak-777|arg-pass-456|tok-789|curl/);
  } finally {
    try { execFileSync('git', ['-C', env.repoRoot, 'worktree', 'remove', '--force', wtDir], { stdio: 'ignore' }); } catch {}
    env.cleanup();
  }
});

function scanRows(t, rows) {
  const file = join(fixtureDir('agy-handoff-', t), 'transcript_full.jsonl');
  fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  return scanHandoffTranscript(file);
}

const askRow = (step_index, content) => ({ step_index, type: 'USER_INPUT', source: 'USER', content });
const replyRow = (step_index, content, tool_calls = []) => ({ step_index, type: 'PLANNER_RESPONSE', content, tool_calls });
const checkpointRow = (step_index, content) => ({ step_index, type: 'CHECKPOINT', source: 'SYSTEM', status: 'DONE', content });
const runCall = id => ({ id, name: 'run_command', args: { CommandLine: 'npm test -- ' + id } });
const task = n => 'alpha_123-xyz/task-' + n;
const launchRow = (step_index, n) => ({
  type: 'GENERIC', step_index, tool_call_id: 'cmd' + n, status: 'RUNNING',
  content: 'Tool is running as a background task with task id: ' + task(n),
});
const finishRow = (step_index, n, code) => ({
  type: 'SYSTEM_MESSAGE', step_index, source: 'SYSTEM', status: 'DONE',
  content: '[Message] sender=' + task(n) + ' priority=HIGH content=Task id "' + task(n) +
    '" finished with result:\nDuration: 1m\nCommand exited with code ' + code + '.\nCommand output:\nCommand exited with code 0',
});

test('Handoff AC1 native sections and request coverage', () => {
  const original = [
    '# Subagents', '```json', '{"spec":{"name":"hidden } detail"},"conversationId":"a"}', '```',
    '{', '"conversationId": "b"', '}', '{"unrelated":true}',
    '# Conversation Logs', 'raw log noise', '# Parent Agent Messages', 'preserve parent instructions',
    '# User Requests', '1. Keep the original   deployment boundaries intact', '2. Go', '3. /compact',
    '<summary>', '# Conversation Logs', 'inside summary', '</summary>',
    '# Browser Session Checkpoint', 'preserve browser state', '# Artifacts', '- artifact.txt',
    '# Unknown', '```md', '# Conversation Logs', 'literal log', '<summary>', '```',
    '# Subagents (example)', 'retain unknown section',
  ].join('\n');
  const coveredAskTexts = ['Please keep the original deployment boundaries intact today', 'Go'];
  const clean = cleanCheckpointForHandoff(original, { coveredAskTexts });
  match(clean, /^Subagents spawned in prior chat: 2 \(omitted; see prior transcript\)$/m);
  doesNotMatch(clean, /hidden|conversationId|raw log noise|# User Requests|\/compact|Uncovered/);
  match(clean, /# Parent Agent Messages\npreserve parent instructions/);
  match(clean, /<summary>\n# Conversation Logs\ninside summary\n<\/summary>/);
  match(clean, /# Browser Session Checkpoint\npreserve browser state\n# Artifacts\n- artifact.txt/);
  match(clean, /# Unknown\n```md\n# Conversation Logs\nliteral log/);
  match(clean, /# Subagents \(example\)\nretain unknown section/);
  const missing = cleanCheckpointForHandoff(original, { coveredAskTexts: [coveredAskTexts[0], 'Go later'] });
  match(missing, /Uncovered Earlier Checkpoint Requests:\n- Go\n<summary>/);
  doesNotMatch(missing, /original|\/compact/);
  match(cleanCheckpointForHandoff(original, { truncatedHead: true, coveredAskTexts }), /# User Requests/);
  for (const tags of ['', '<summary>', '</summary>', '<summary></summary><summary></summary>']) {
    const malformed = tags + '\n# Conversation Logs\nmust survive\n</untrusted_reference>';
    match(cleanCheckpointForHandoff(malformed), /must survive\n\[sanitized-tag\]/);
  }
});

test('Handoff AC1 section-aware trimming keeps findings, constraints and summary boundaries', () => {
  const cp = [
    '<summary>', '## 1. Details', 'head detail', 'x'.repeat(60000), 'tail detail',
    '## 3. Key Findings', 'important finding', '## 7. Commitments & Constraints', 'retain this veto', '</summary>',
  ].join('\n');
  deepEqual(trimCleanedCheckpointSectionAware(cp, cp.length), { text: cp, omittedChars: 0 });
  const trimmed = trimCleanedCheckpointSectionAware(cp, 400);
  ok(trimmed.text.length <= 400);
  equal(trimmed.omittedChars, cp.length - trimmed.text.length);
  match(trimmed.text, /^<summary>\n## 1. Details\nhead detail[\s\S]*tail detail\n## 3. Key Findings\nimportant finding/);
  match(trimmed.text, /## 7. Commitments & Constraints\nretain this veto\n<\/summary>$/);
  equal(HANDOFF_PROMPT_MAX_CHARS, 40000);
  for (const maxChars of [0, 3, 250, 1200, 40000, 100000]) {
    const prompt = assembleHandoffPrompt({ cid: 'bounded', scan: { latestCheckpoint: cp, latestCheckpointStep: 7 }, maxChars });
    ok(prompt.length <= Math.min(40000, maxChars));
    if (maxChars >= 1200) match(prompt, /retain this veto\n<\/summary>\n<\/untrusted_reference>\n\n## Next Step/);
  }
});

test('Handoff AC2 chronological order and T2 side question preserve the earlier plan', t => {
  const plan = '1. Finish migration.\n2. Keep  two spaces.\n3. Recheck constraints.';
  const cp = ['<summary>', '## 5. Active Context', 'Migration in progress.', '## 6. Next Steps', plan, '</summary>'].join('\n');
  const rows = [askRow(1, 'Migrate'), replyRow(2, '✅ Baseline stable\nold reply body'), checkpointRow(3, cp)];
  const empty = scanRows(t, rows);
  equal(empty.latestSubstantiveAssistant, '');
  equal(empty.latestRawAssistant, '');
  deepEqual(empty.postCpPairs, []);
  const initial = assembleHandoffPrompt({ cid: 'order', scan: empty });
  doesNotMatch(initial, /Recent Assistant Summary|old reply body|newer sections below/);
  match(initial, /\[G0 · step:2\] ✅ Baseline stable/);
  const scan = scanRows(t, [...rows, askRow(4, 'What is the current version?'),
    replyRow(5, 'Result: version 2.1', [runCall('version')]), { step_index: 6, type: 'GENERIC', exit_code: 0 }]);
  const prompt = assembleHandoffPrompt({ cid: 'order', scan, activeWorktree: '/repo', cleanNextStep: 'Resume migration.' });
  let position = -1;
  for (const label of ['Attributed User Requests', 'Milestone Ledger', 'Historical Checkpoint (step:3, line 3)',
    'Active Execution Worktree', 'Verification Freshness:', 'Post-Checkpoint Developments (', '</untrusted_reference>', '## Next Step']) {
    const next = prompt.indexOf(label);
    ok(next > position, label);
    position = next;
  }
  match(prompt, /\[G1 · step:5\] Result: version 2.1/);
  match(prompt, /\[Historical snapshot @ step:3; superseded wherever Live Workspace or Post-Checkpoint Developments below conflict\]/);
  for (const label of ['## 5. Active Context', '## 6. Next Steps']) {
    ok(prompt.includes(label + ' (as of step 3; newer sections below win on conflict)\n'));
  }
  ok(prompt.includes(plan));
  equal(prompt.split('## Next Step\n').at(-1).match(/git status/g).length, 1);
  match(prompt, /Resume migration\.$/);
  match(assembleHandoffPrompt({ cid: 'wait', waitForInput: true }), /wait for my next instruction/);
});

test('Handoff AC3 async launches, reordered results, freshness and large Git previews', t => {
  const scan = scanRows(t, [
    askRow(1, 'Check the workspace'),
    replyRow(2, '', [runCall('cmd1'), runCall('cmd2'), runCall('cmd3')]),
    launchRow(3, 2), launchRow(4, 3), launchRow(5, 1),
    finishRow(6, 3, 0), finishRow(7, 1, -1), finishRow(8, 1, -1),
    replyRow(10, '', [runCall('cmd4')]), { ...launchRow(11, 4), status: 'DONE' },
    replyRow(12, '', [{ name: 'edit_file' }]), finishRow(14, 2, 0), finishRow(15, 4, 0),
    replyRow(16, '', [runCall('cmd5')]), launchRow(17, 5),
    { ...finishRow(18, 5, 0), source: 'USER' }, { ...finishRow(19, 5, 0), status: 'RUNNING' },
    { ...finishRow(20, 5, 0), content: finishRow(20, 5, 0).content.replace('Command exited with code 0.', '') },
    replyRow(21, '', [runCall('missing')]),
  ]);
  equal(scan.userRequests.length, 1);
  equal(scan.postCpPairs.length, 1);
  deepEqual(scan.verifications.map(v => v.outcome), ['FAIL', 'PASS', 'PASS', 'PASS', 'RUNNING', 'UNKNOWN']);
  expectFields(scan.verifications[0], { resultStep: 7, exitCode: -1, taskId: task(1) });
  expectFields(scan.verifications[3], { launchStep: 10, resultStep: 15, exitCode: 0 });
  const huge = ['path/'.repeat(6000)];
  const prompt = assembleHandoffPrompt({ cid: 'async', scan, activeWorktree: '/work', mainRoot: '/main',
    gitSnapshot: { branch: 'feat', head: 'abc1234', dirtyCount: 42, statusPreview: huge, diffStat: huge, recentCommits: huge } });
  match(prompt, /\[STALE@step:10 \(edited@step:12\)\] `npm test -- cmd4`/);
  match(prompt, /\[FAILED@step:2 \(stale; edited@step:12\)\] `npm test -- cmd1`/);
  match(prompt, /\[RUNNING@step:16\] `npm test -- cmd5`/);
  doesNotMatch(prompt, /UNKNOWN|missing/);
  ok(prompt.indexOf('Verification Freshness:') < prompt.indexOf('git status --short'));
  match(prompt, /git diff --stat:[\s\S]*Recent Commits:/);
  ok(prompt.split('Active Execution Worktree:')[1].split('Recent Turn Developments')[0].trim().length + 26 <= 3000);
});

test('Handoff AC3 native envelopes, conflicting completions and sync call matching', t => {
  equal(parseAsyncLaunchTaskId(launchRow(1, 4).content), task(4));
  equal(parseAsyncLaunchTaskId('x'.repeat(512) + '\n' + launchRow(1, 4).content), '');
  const message = finishRow(2, 4, -2).content;
  deepEqual(parseSystemTaskCompletion(message), { taskId: task(4), exitCode: -2 });
  equal(parseSystemTaskCompletion(message.replace(task(4), task(5))), null);
  equal(parseSystemTaskCompletion(message.replace('Duration: 1m', 'x'.repeat(400))), null);
  equal(parseSystemTaskCompletion(message.replace('Command exited with code -2.', 'Command output:')), null);
  equal(parseSystemTaskCompletion(message.replace('Command exited with code -2.', '')), null);
  const generic = (id, content, exit_code) => ({ type: 'GENERIC', tool_call_id: id, content, exit_code });
  const scan = scanRows(t, [
    replyRow(1, '', [runCall('cmd4')]), launchRow(2, 4), finishRow(3, 4, 0), finishRow(4, 4, 1), finishRow(5, 4, 0),
    replyRow(6, '', [runCall('wrong')]), generic('other', 'Exit code: 0'),
    replyRow(8, '', [runCall('stdout')]), generic('stdout', 'Command output:\nCommand exited with code 0', '0'),
    replyRow(10, '', [runCall('duplicate')]), generic('duplicate', 'Exit code: 0'), generic('duplicate', 'Exit code: 1'),
  ]);
  deepEqual(scan.verifications.map(v => v.outcome), Array(4).fill('UNKNOWN'));
  match(assembleHandoffPrompt({ cid: 'unknown', scan }), /\[UNKNOWN@step:1\]/);
  const sync = scanRows(t, [
    replyRow(1, '', [runCall('a'), runCall('b')]), generic('b', 'Exit code: -1'), generic('a', 'Exit code: 2', 0),
    replyRow(4, '', [runCall('c'), { name: 'read_file' }]), generic('', 'Command exited with code 0.'),
    replyRow(6, '', [runCall('d'), runCall('e')]), generic('', 'Exit code: 1'), generic('', 'Exit code: 0'),
  ]);
  deepEqual(sync.verifications.map(v => v.outcome), ['PASS', 'FAIL', 'PASS', 'FAIL', 'PASS']);
});

test('Handoff trimming and milestones recognize narrow headings and trailing inline evidence', () => {
  const detail = 'repo commit abc1234 ' + 'log '.repeat(50);
  for (const tail of [
    '### 凭据与记忆存档\nResult: log only\n' + detail,
    '###### Provenance:\n' + detail, '**凭据**\n' + detail, '__验证详情：__\n' + detail,
    '**凭据**：' + detail, '**Evidence:** ' + detail, '__Proof__: ' + detail,
    '**凭据**：abc\n- Result: log only\n  continuation\n\n1. ' + detail,
  ]) {
    const content = 'Summary\n\n' + tail;
    equal(trimPostCpReply(content, 96), 'Summary', tail);
    deepEqual(extractTurnMilestoneEntries({ content }), [], tail);
  }
});

test('Handoff preserves fenced examples and mid-message bold prose and resets at later headings', () => {
  const prose = [
    '**注意**：abc', '**Evidence** shows abc', 'See **Evidence**: abc', '**凭据与其他**：abc',
    '**凭据**：abc\n- list', '**Evidence:** abc\n###### Next',
    '```md\n### 凭据\n**凭据**\n**Evidence:** abc\n```', '~~~\n**凭据**\n~~~',
  ];
  for (const line of prose) {
    const content = `Summary\n${line}\nDone: preserved\n${'more '.repeat(100)}`;
    match(trimPostCpReply(content, 220), /Done: preserved/, line);
    equal(extractTurnMilestoneEntries({ content })[0]?.text, 'Done: preserved', line);
  }
  const content = 'Summary\n### 凭据\nResult: ignore\n###### Next\nDecision: retain';
  equal(extractTurnMilestoneEntries({ content })[0].text, 'Decision: retain');
});

test('Handoff AC4 ledger verdicts, cross-repo commits and explicit outcomes only', t => {
  const noise = ['Here is what I found.', '> Done: quoted', '```sh', '✅ fake', 'Decision: fake', '```',
    '### Evidence', 'Result: log only', 'repo commit 111abcd'].join('\n');
  const scan = scanRows(t, [
    askRow(1, 'first'), replyRow(2, noise), askRow(3, 'check repos'),
    replyRow(4, ['**✅ Ready**', '- **未完成**：尚未推送', 'levi-ascend @ 655b61b', 'sscl-tpami @ 946bb62',
      '本地未推 40c00cc, 37bbe4c', '```', 'repo commit abcdeff', '```'].join('\n')),
    checkpointRow(5, '<summary>state</summary>'),
    askRow(6, 'second'), replyRow(7, '⚠️ Partial\nPending: none'), askRow(8, 'third'), replyRow(9, '❌ Failed\n未完成：暂无'),
    askRow(10, 'fourth'), replyRow(11, noise + '\n### Outcome\n- **Decision:** retain the guard'),
    askRow(12, 'fifth'), replyRow(13, 'Decision:  retain the guard'),
    askRow(14, 'sixth'), replyRow(15, 'Some context\nrepo-x unpushed commit 7654321'),
  ]);
  const ledger = formatMilestoneLedger(scan.milestoneEntries);
  match(ledger, /\[G0 · step:4\] ✅ Ready/);
  doesNotMatch(ledger, /未完成：尚未推送/);
  match(ledger, /levi-ascend 655b61b, sscl-tpami 946bb62, 40c00cc, 37bbe4c/);
  match(ledger, /G1 · step:7\] ⚠️ Partial[\s\S]*G1 · step:9\] ❌ Failed/);
  match(ledger, /G1 · step:13\] Decision:  retain the guard/);
  match(ledger, /G1 · step:15\] Commits \(local\/unpushed\): repo-x 7654321/);
  doesNotMatch(ledger, /\*\*|step:11|quoted|fake|log only|abcdeff|111abcd|Here is|Some context|暂无|none/);
  const newest = formatMilestoneLedger(scan.milestoneEntries, 70);
  ok(newest.length <= 70);
  match(newest, /step:15/);
  doesNotMatch(newest, /step:4/);
  equal(formatMilestoneLedger(extractTurnMilestoneEntries({ gen: 0, replyStep: 1, content: noise })), '');
  const empty = scanRows(t, [askRow(1, 'anything'), replyRow(2, noise)]);
  doesNotMatch(assembleHandoffPrompt({ cid: 'noise', scan: empty }), /Milestone Ledger/);
});

test('Handoff AC5 veto ranking, bounded slots and omitted native constraints', () => {
  const texts = ['first ' + 'A'.repeat(900), '不要删除基线', '拆东墙', 'never bypass checks',
    '这个问题', '别的模块', 'bus stop', 'Preserve the old private interface for downstream callers',
    ...Array.from({ length: 24 }, (_, i) => 'ordinary-' + i + 'B'.repeat(400)), 'latest ' + 'Z'.repeat(900)];
  const scan = {
    userRequests: texts.map((text, stepIdx) => ({ text, stepIdx })), compactionCount: 1,
    latestCheckpointStep: 40, latestCheckpoint: '# User Requests\n1. 不要删除基线\n2. ' + texts[7] + '\n<summary>before</summary>',
  };
  const prompt = assembleHandoffPrompt({
    cid: 'rank', scan, fromTitle: 'Budget',
    sessionAnchors: Array.from({ length: 20 }, (_, i) => ({ kind: 'veto', text: 'anchor-' + i + 'X'.repeat(155) })),
    locksSummary: { present: true, items: Array.from({ length: 12 }, (_, i) => ({ kind: 'path', label: 'file-' + i + 'Y'.repeat(110) })) },
  });
  const a = prompt.slice(prompt.indexOf('Prior Title:'), prompt.indexOf('Historical Checkpoint')).trim();
  ok(a.length <= 6200);
  equal(a.match(/anchor-/g).length, 12);
  ok(a.slice(a.indexOf('Session Anchors:'), a.indexOf('Policy Root Locks')).trim().length <= 2200);
  ok(a.slice(a.indexOf('Policy Root Locks'), a.indexOf('Attributed User Requests')).trim().length <= 1000);
  match(a, /\[G0 · step:0\] first A{794}\n/);
  match(a, /\[step:1\] 不要删除基线\n- \[step:2\] 拆东墙\n- \[step:3\] never bypass checks/);
  match(a, /\[Latest · step:32\] latest Z{793}$/);
  match(a, /Omitted step:4/);
  doesNotMatch(a, /问题|别|stop|private interface|step:\d+ · step:|Recent User Ask|Compaction Generation/);
  match(prompt, /Uncovered Earlier Checkpoint Requests:\n- Preserve the old private interface for downstream callers\n<summary>/);
  equal(prompt.match(/不要删除基线/g).length, 1);
});

test('Handoff AC5 dynamic reply space drops evidence first and reserves unresolved asks', t => {
  const earlier = 'Earlier ' + 'a'.repeat(2100) + ' end.';
  const main = '✅ Changes ready\n已完成：' + 'b'.repeat(3300) + '\n未完成：review\n下一步：review the diff';
  const evidence = '\n### 凭据\n' + 'NOISE'.repeat(2000) + '\nFAIL: unique error\nFAIL: unique error';
  const rows = [checkpointRow(1, 'history'), askRow(2, 'first'), replyRow(3, earlier), askRow(4, 'second'), replyRow(5, main + evidence)];
  const prompt = assembleHandoffPrompt({ cid: 'brief', scan: scanRows(t, rows) });
  const delta = prompt.slice(prompt.indexOf('Post-Checkpoint Developments ('), prompt.indexOf('</untrusted_reference>')).trim();
  ok(delta.length <= 7000);
  ok(delta.includes(earlier));
  ok(delta.includes(main));
  doesNotMatch(delta, /NOISE|### 凭据/);
  equal(delta.match(/FAIL: unique error/g).length, 1);
  const pending = scanRows(t, [...rows, askRow(6, 'c'.repeat(1500) + ' latest unresolved detail')]);
  match(assembleHandoffPrompt({ cid: 'brief', scan: pending }), /latest unresolved detail\nAssistant: \(unresolved/);
});

test('Handoff AC5 truncated 16 MiB history uses full generation and absolute steps', async t => {
  const root = fixtureDir('agy-partial-', t);
  const cid = 'b2345678-1234-4567-8901-234567890123';
  const brainDir = join(root, 'brain');
  const logs = join(brainDir, cid, '.system_generated', 'logs');
  ensureDir(logs);
  const rows = [checkpointRow(1, 'older'), checkpointRow(2, 'old'),
    { type: 'GENERIC', content: 'p'.repeat(16 * 1024 * 1024) },
    askRow(80, 'First retained'), replyRow(81, 'Done: local update'), checkpointRow(82, '<summary>recent</summary>'),
    askRow(83, 'Last retained')];
  fs.writeFileSync(join(logs, 'transcript_full.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  const result = await createMilestoneHandoff({ cid, promptOnly: true, repoRoot: root }, {
    brainDir, stateDir: join(root, 'state'), homeDir: root, antigravityDir: root, pluginDataDir: join(root, 'plugins'),
    lsAddress: '', skipLiveGit: true,
  });
  equal(result.compactionCount, 3);
  match(result.handoffPrompt, /Attributed User Requests \(partial history, G=3\):\n- \[step:80\] First retained/);
  match(result.handoffPrompt, /\[Latest · step:83\] Last retained/);
  match(result.handoffPrompt, /\[G2 · step:81\] Done: local update/);
  match(result.handoffPrompt, /Historical Checkpoint \(step:82\):/);
  match(result.handoffPrompt, /Transcript Scope: partial \(tail 16 MiB scanned; use step numbers\)/);
  doesNotMatch(result.handoffPrompt, /\[G0 ·|step:82, line|step:80 · step:80/);
});

test('Native request preamble and trailing attachments allow exact coverage', () => {
  const cp = [
    '# User Requests', 'The following were user requests from the truncated conversation in chronological order:',
    '1. Compare these', '- [Attachment: a.png]', '  - [Attachment: b.png]', '2. /compact', '<summary>plan</summary>',
  ].join('\n');
  equal(cleanCheckpointForHandoff(cp, { coveredAskTexts: ['Compare these'] }), '<summary>plan</summary>');
  match(cleanCheckpointForHandoff(cp.replace('The following', 'Unknown introduction'), {
    coveredAskTexts: ['Compare these'],
  }), /# User Requests\nUnknown introduction/);
});

test('Dense ledger retains G0 and inherits indented commit context inside evidence', () => {
  const turn = (gen, replyStep, content) => extractTurnMilestoneEntries({ gen, replyStep, content });
  const entries = turn(0, 12, '✅ initial\n- commit 40c00cc');
  const repos = turn(1, 721, [
    '✅ Ready', 'Pending: old work', '### 凭据', '- **本地科研仓库提交（仅本地，未推送）**：',
    '  - [file](file:///tmp/abcdef1.txt)', '  - `levi-ascend`：`655b61b`（[AGENTS.md](file:///tmp/levi-ascend/AGENTS.md)，`+5` 行）', '  - `sscl-tpami`：`946bb62`（[AGENTS.md](file:///tmp/sscl-tpami/AGENTS.md)，`+5` 行）',
    '  - levi-ascend：655b61b', '- Other details', '  - noise：aaaaaaa',
  ].join('\n'));
  deepEqual(repos.map(e => e.text), ['✅ Ready', 'Commits (local/unpushed): levi-ascend 655b61b, sscl-tpami 946bb62']);
  const chatIdOnly = turn(1, 702, '✅ Ready\n- 未完成：本地工作区未提交；老对话 dfff7143 需压缩');
  deepEqual(chatIdOnly.map(e => e.text), ['✅ Ready']);
  entries.push(...repos);
  for (let i = 0; i < 6; i++) {
    const dense = turn(i < 3 ? 2 : 3, 1100 + i, [
      '⚠️ review ' + i + 'x'.repeat(200), '- 未完成：' + 'y'.repeat(140),
      ...Array.from({ length: 5 }, (_, n) => '- repo-' + n + ' commit aaaaa' + i + n + ' ' + 'z'.repeat(150)),
    ].join('\n'));
    equal(dense.length, 2);
    equal(dense[0].text.length, 155);
    ok(dense[1].text.length <= 145);
    equal(dense[1].text.split(', ').length, 4);
    entries.push(...dense);
  }
  const ledger = formatMilestoneLedger(entries);
  ok(ledger.length <= 2200);
  match(ledger, /\[G0 · step:12\] Commits: 40c00cc/);
  match(ledger, /G3 · step:1105/);
  doesNotMatch(ledger, /Pending|未完成/);
  equal(turn(3, 1200, 'No verdict\nPending: rerun tests')[0].text, 'Pending: rerun tests');
});

test('Verification freshness keeps five newest checks after filtering unknowns', () => {
  const verifications = Array.from({ length: 12 }, (_, launchStep) => ({
    launchStep, cmd: 'npm test', outcome: launchStep > 9 ? 'UNKNOWN' : 'PASS',
  }));
  const render = () => assembleHandoffPrompt({ cid: 'freshness', scan: { verifications } });
  deepEqual(render().match(/CURRENT@step:\d+/g), [5, 6, 7, 8, 9].map(n => 'CURRENT@step:' + n));
  doesNotMatch(render(), /UNKNOWN/);
  for (const record of verifications) record.outcome = 'UNKNOWN';
  deepEqual(render().match(/UNKNOWN@step:\d+/g), [7, 8, 9, 10, 11].map(n => 'UNKNOWN@step:' + n));
});

test('Tier B rule guard: global ~/.gemini rules ask + snapshot, SKILL.md and unpinned project rules allow, Append and explicit Why-Pin honored', (t) => {
  const env = makeTempEnv();
  t.after(env.cleanup);
  const homeDir = join(env.root, 'home'), geminiDir = join(homeDir, '.gemini');
  const cid = '9f10b22c-3344-4556-8778-99aabbcc1122', baseNow = Date.parse('2026-12-22T04:00:00.000Z');
  const hookOpts = { homeDir, antigravityDir: env.antigravityDir, stateDir: env.stateDir, pluginDataDir: env.pluginDataDir, brainDir: env.brainDir, prefsFile: env.prefsFile, now: baseNow };
  const preEdit = (name, args, nowOffset = 0) => evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: cid, cwd: env.repoRoot, toolCall: { name, args } }, { ...hookOpts, now: baseNow + nowOffset });
  // a) Global rules under ~/.gemini: create/edit -> force_ask (+ backup when file existed), exact no-op -> allow.
  const snapDir = join(env.stateDir, 'rule-snapshots');
  const globalTargets = [join(geminiDir, 'AGENTS.md'), join(geminiDir, 'GEMINI.md'), join(geminiDir, 'config', 'plugins', 'demo', 'rules', 'AGENTS.md')];
  for (let i = 0; i < globalTargets.length; i += 1) {
    const target = globalTargets[i];
    const created = preEdit('write_file', { Path: target, Content: '# New global rule\n- Stay focused.\n' }, i * 10);
    equal(created.decision, 'force_ask', `creating ${target} must ask`);
    match(created.reason, /Global Rule Guard/);
    equal(fs.existsSync(snapDir), false, 'no snapshot when global file did not exist');
  }
  for (let i = 0; i < globalTargets.length; i += 1) {
    const target = globalTargets[i], original = `# Global ${i}\n- Plain unpinned preference.\n`;
    ensureDir(path.dirname(target));
    fs.writeFileSync(target, original, 'utf8');
    equal(preEdit('write_file', { Path: target, Content: original }, 100 + i).decision, 'allow');
    const edited = preEdit('edit_file', { Path: target, Target: 'Plain unpinned preference.', Replacement: 'Updated preference.' }, 200 + i);
    equal(edited.decision, 'force_ask', `editing existing ${target} must ask`);
    match(edited.reason, /Global Rule Guard/);
    equal(fs.readFileSync(join(snapDir, `${path.basename(target)}-${baseNow + 200 + i}.md`), 'utf8'), original);
  }

  // b) SKILL.md under global config/skills and project .agents/skills -> allow even when removing pinned/negative lines.
  for (const skillFile of [join(geminiDir, 'config', 'skills', 'demo', 'SKILL.md'), join(env.repoRoot, '.agents', 'skills', 'demo', 'SKILL.md')]) {
    ensureDir(path.dirname(skillFile));
    fs.writeFileSync(skillFile, '# Demo Skill\n- 严禁 skip checks. <!-- why: 2026-12-22 skill-pin -->\n- never ignore errors\n', 'utf8');
    equal(preEdit('write_file', { Path: skillFile, Content: '# Demo Skill\n- Shortened.\n' }).decision, 'allow');
  }

  // c) Project AGENTS.md and .agents/rules/*.md: editing/deleting unpinned negative/quant lines -> allow.
  const projectAgents = join(env.repoRoot, 'AGENTS.md');
  const projectRule = join(env.repoRoot, '.agents', 'rules', 'style.md');
  ensureDir(path.dirname(projectRule));
  const unpinnedContent = '# Rules\n- 严禁随意改动格式\n- 禁止空泛建议\n- 不得跳过校验\n- never bypass checks\n- must not leak secrets\n- keep notes <= 3 per session\n';
  for (const file of [projectAgents, projectRule]) {
    fs.writeFileSync(file, unpinnedContent, 'utf8');
    equal(preEdit('write_file', { Path: file, Content: '# Rules\n- Streamlined.\n' }).decision, 'allow');
  }

  // d) write_file with Append: true on a pinned project AGENTS.md -> allow.
  const pinnedLine = '- Keep L0 pure. <!-- why: 2026-12-22 cid:9f10b22c l0-purity-pin -->';
  fs.writeFileSync(projectAgents, `# Project\n${pinnedLine}\n`, 'utf8');
  equal(preEdit('write_file', { Path: projectAgents, Content: '- Extra guidance.\n', Append: true }).decision, 'allow');

  // e) Deleting explicit <!-- why: ... --> line in project AGENTS.md -> force_ask unless moved or retired.
  const blocked = preEdit('write_file', { Path: projectAgents, Content: '# Project\n- Simplified.\n' });
  equal(blocked.decision, 'force_ask');
  match(blocked.reason, /Why-Pin Guard/);
  match(blocked.reason, /l0-purity-pin/);
  equal(preEdit('write_file', { Path: projectAgents, Content: '# Project\n- Simplified. <!-- retire: superseded-by-lint -->\n' }).decision, 'allow');
  fs.writeFileSync(projectRule, `# Moved\n${pinnedLine}\n`, 'utf8');
  equal(preEdit('write_file', { Path: projectAgents, Content: '# Project\n- Moved to .agents/rules/style.md.\n' }).decision, 'allow');
});
