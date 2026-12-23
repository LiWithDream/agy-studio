import { deepEqual, ok, equal, match, doesNotMatch } from 'node:assert/strict';
import fs from 'node:fs';
import path, { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { FLEET_PLUGIN_FILES, handleFleetRpc, isFleetPluginInstalled, syncFleetPlugin } from '../../core/daemon/services/fleet-service.mjs';
import { buildBoostHandoffBrief } from '../../core/daemon/services/opus-gate-service.mjs';
import { resolveAutonomyPillViewModel } from '../../desktop/modules/autonomy-pill.mjs';
import { appendBoostEscalateCardToFragment, computeBoostCardSig, dispatchNativeBoostSlash, hasNativeBoostSlashCommand } from '../../desktop/modules/boost-escalate-card.mjs';
import { evaluate as evaluateSubagentWait } from '../../studio/plugin/maga-opus-gate/hooks/roles/subagent-wait.mjs';
import { setGitWorkflowPolicy } from '../../core/daemon/services/git-workflow-service.mjs';
import { createMilestoneHandoff } from '../../core/daemon/services/memory-rules-service.mjs';
import { AUTONOMY_PROFILE_PRESETS, buildAutonomyProfilePatch, resolveAutonomyProfileState } from '../../studio/shared/prefs-schema.mjs';
import { makeTempDir as fixtureDir } from '../helpers/tmp.mjs';
import { git as fixtureGit, makeTmpDir as makeTempDir, createTmpRepo } from '../helpers/git.mjs';

const ensureDir = dir => fs.mkdirSync(dir, { recursive: true });
const writeJson = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function expectFields(actual, expected) { for (const [key, value] of Object.entries(expected)) deepEqual(actual[key], value, key); }
const __filename = fileURLToPath(import.meta.url);
const REPO = fs.realpathSync.native(path.resolve(path.dirname(__filename), '..', '..'));
const HOST_ALLOWED_AGENT_TOOLS = new Set(['read_file', 'edit_file', 'write_file', 'run_command', 'send_message', 'search_web', 'list_resources', 'read_resource']);
const FORBIDDEN_DELEGATION_TOOLS = new Set(['invoke_subagent', 'define_subagent', 'manage_subagents', 'swarm', 'run_workflow']);
function parseSimpleYamlFrontmatter(mdText) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(mdText || '')); ok(m);
  const lines = m[1].split(/\r?\n/), data = {};
  let activeArrayKey = '';
  for (const rawLine of lines) {
    if (!rawLine.trim() || rawLine.trim().startsWith('#')) continue;
    const arrItem = /^\s+-\s+(.+)$/.exec(rawLine);
    if (arrItem && activeArrayKey) { data[activeArrayKey].push(arrItem[1].trim().replace(/^['"]|['"]$/g, '')); continue; }
    activeArrayKey = '';
    const kv = /^([A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(rawLine); ok(kv, `Unexpected YAML frontmatter line: ${rawLine}`);
    const key = kv[1], rawVal = kv[2].trim();
    if (!rawVal) { data[key] = []; activeArrayKey = key; } else if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
      data[key] = rawVal.slice(1, -1).split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
    } else if (rawVal === 'true') { data[key] = true; } else if (rawVal === 'false') { data[key] = false; } else { data[key] = rawVal.replace(/^['"]|['"]$/g, '');
    }
  }
  return data;
}

function makeTempDirs(prefix = 'maga-fleet-') {
  const root = fixtureDir(prefix), stateDir = join(root, 'state'), pluginsDir = join(root, 'plugins');
  const proposalsDir = join(stateDir, 'opus-gate-proposals'), pluginDataDir = join(stateDir, 'opus-gate-data');
  const prefsFile = join(stateDir, 'studio-prefs.json'), quotaStateFile = join(stateDir, 'quota-state.json'); ensureDir(stateDir); ensureDir(pluginsDir);
  return { root, stateDir, pluginsDir, proposalsDir, pluginDataDir, prefsFile, quotaStateFile, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function makeHookOpts(dirs, extra = {}) {
  return { stateDir: dirs.stateDir, proposalsDir: dirs.proposalsDir, pluginDataDir: dirs.pluginDataDir, studioPrefsFile: dirs.prefsFile,
    quotaStateFile: dirs.quotaStateFile, ...extra };
}
const { sanitizeStudioPrefs } = await import('../../core/daemon/prefs-bundle.mjs');
const { evaluateHookEvent, evaluateSwarmModelDecl } = await import('../../studio/plugin/maga-opus-gate/hooks/gate-check.mjs');

function policyRepo(t) {
  const dir = createTmpRepo(t, { files: { 'README.md': '# Repo\n' } });
  return { dir, git: (...args) => fixtureGit(dir, args) };
}

test('maga-fleet agent frontmatter, tool allowlist, max_depth=1, rules <=1000B', () => {
  const agentsDir = join(REPO, 'studio', 'plugin', 'maga-fleet', 'agents');
  const agentFiles = fs.readdirSync(agentsDir).filter((f) => f.endsWith('.md')).sort();
  deepEqual(agentFiles, ['runner.md', 'scout.md', 'worker.md']);
  for (const file of agentFiles) {
    const raw = fs.readFileSync(join(agentsDir, file), 'utf8'), fm = parseSimpleYamlFrontmatter(raw); equal(typeof fm.name, 'string', `${file}: name required`);
    ok(fm.name.length > 0, `${file}: non-empty name required`); equal(typeof fm.description, 'string', `${file}: description required`);
    ok(fm.description.length > 10, `${file}: descriptive description required`); equal(fm.subagent, true, `${file}: subagent must be true`);
    equal(fm.mainAgent, false, `${file}: mainAgent must be false`);
    if (file === 'scout.md') {
      equal(fm.model, 'flash'); equal(fm.tools.includes('search_web'), true);
      for (const pattern of [/命令与读取边界/, /客观证据与来源采集/, /git diff --name-only/i,
        /严禁出具 `PASS`、`✅`、`APPROVE` 或质量裁决/, /NotificationTimeoutSeconds/i, /通知超时不会终止挂起进程/, /6144/, /3500/,
        /按问题收口/, /深查窄报/, /严禁只凭 `rg` 匹配行交差/, /<= 250/, /<= 450/,
        /同一主机的多项只读检查合并为一个复合脚本/, /`Recipient` 填写原派单主会话的准确 UUID/]) match(raw, pattern);
      doesNotMatch(raw, /\b4096\b/); match(raw, /严禁写临时文件（`scratch`）/); doesNotMatch(raw, /write (?:bulky|full) .*scratch/i);
      doesNotMatch(raw, /有核实的 `file:line` 证据即停/); doesNotMatch(raw, /即使要求详报也只列简短要点/);
    } else { equal(fm.model, 'inherit', `${file} must declare model: inherit`); }
    ok(Array.isArray(fm.tools) && fm.tools.length > 0, `${file}: non-empty tools allowlist required`);
    if (file === 'runner.md') {
      equal(fm.commandExecutionPolicy, 'auto');
      for (const pattern of [/仅限测试支撑文件/, /早期归因/, /Verify \/ 联调自检模式/, /迭代 \/ 多探测 \/ 实机 E2E 模式/,
        /限时等待与心跳/, /通知超时不会终止挂起命令/, /全读前先查文件大小/, /6144/, /3500/,
        /`Recipient` 填写原派单主会话的准确 UUID/]) match(raw, pattern);
      doesNotMatch(raw, /\b4096\b/);
    }
    if (file === 'worker.md') {
      for (const pattern of [/共享工作树切片模式/, /专属工作树通道模式/, /单次实现与验证/, /Reusable Evidence/i,
        /BRIEF_GAP/, /git diff --stat/, /6144/, /3500/, /`Recipient` 填写原派单主会话的准确 UUID/]) match(raw, pattern);
      doesNotMatch(raw, /\b4096\b/);
    }
    for (const tool of fm.tools) {
      equal(HOST_ALLOWED_AGENT_TOOLS.has(tool), true, `${file}: unknown/unmapped host tool '${tool}'`);
      equal(FORBIDDEN_DELEGATION_TOOLS.has(tool), false, `${file}: nested delegation tool '${tool}' forbidden`);
    }
  }
  const delegateSkill = fs.readFileSync(join(REPO, 'studio', 'plugin', 'maga-fleet', 'skills', 'maga-delegate', 'SKILL.md'), 'utf8');
  match(delegateSkill, /6144/); match(delegateSkill, /3500/); doesNotMatch(delegateSkill, /\b4096\b/);
  doesNotMatch(delegateSkill, /\bverifier\b/i); doesNotMatch(delegateSkill, /pass an explicit Gemini model/i);
  for (const pattern of [/Orchestrator 两阶段切分/, /Step-0 编排切分/, /Orchestrator 规划者复核/, /`worker` 两种工作树模式/,
    /带定位的 `worker` 工单/, /精简上下文包/, /同波次复用回执/, /Reusable Evidence/i,
    /深查窄报/, /复杂因果链.*显式升档/, /<= 250/, /<= 450/,
    /上下文强制交接门槛（`420k`）/, /子智能体致命故障清理/, /最终报告转述/]) match(delegateSkill, pattern);
  const autoCompactRule = fs.readFileSync(join(REPO, 'studio', 'plugin', 'maga-auto-compact', 'rules', 'AGENTS.md'), 'utf8');
  const autoCompactSkill = fs.readFileSync(join(REPO, 'studio', 'plugin', 'maga-auto-compact', 'skills', 'auto-compact', 'SKILL.md'), 'utf8');
  match(autoCompactRule, /压缩前不得另写总结/);
  match(autoCompactRule, /milestone-handoff/);
  match(autoCompactRule, /编排器执行模型/);
  match(autoCompactRule, /严禁传 `"model": "pro"`/);
  match(autoCompactRule, /claude-opus-\*/);
  doesNotMatch(autoCompactRule, /load the `auto-compact` skill/i);
  match(autoCompactSkill, /压缩前不得另写总结/);
  for (const pattern of [/Stop/, /NO_TOOL_CALL/, /80%/, /至少 6 分钟.*>= 6m/, /干净回复/, /手动压缩/, /\/compact/]) {
    match(autoCompactSkill, pattern);
  }
  doesNotMatch(autoCompactSkill, /--request/);
  const shippedPromptAndHookFiles = [
    join(REPO, 'studio', 'plugin', 'maga-auto-compact', 'rules', 'AGENTS.md'),
    join(REPO, 'studio', 'plugin', 'maga-auto-compact', 'skills', 'auto-compact', 'SKILL.md'),
    join(REPO, 'studio', 'plugin', 'maga-auto-compact', 'hooks', 'compact-check.mjs'),
    join(REPO, 'studio', 'plugin', 'maga-fleet', 'skills', 'maga-delegate', 'SKILL.md'),
    join(REPO, 'studio', 'plugin', 'maga-fleet', 'agents', 'runner.md'),
    join(REPO, 'studio', 'plugin', 'maga-fleet', 'agents', 'worker.md'),
    join(REPO, 'studio', 'plugin', 'maga-opus-gate', 'hooks', 'roles', 'subagent-wait.mjs'),
  ];
  for (const filePath of shippedPromptAndHookFiles) {
    const body = fs.readFileSync(filePath, 'utf8');
    for (const banned of [/Subagent Receipt Index/i, /persist progress\/handoff summary/i, /Pre-Compact Handoff/i, /Subagent Context .*300k/i]) {
      doesNotMatch(body, banned, `${path.relative(REPO, filePath)} must not reintroduce ${banned}`);
    }
  }
  const rulesPath = join(REPO, 'studio', 'plugin', 'maga-fleet', 'rules', 'AGENTS.md'), rulesStat = fs.statSync(rulesPath);
  const rulesText = fs.readFileSync(rulesPath, 'utf8');
  ok(rulesStat.size > 0 && rulesStat.size <= 1000, `maga-fleet rules/AGENTS.md must be <=1000B, got ${rulesStat.size}`);
  doesNotMatch(rulesText, /\bverifier\b/i);
  for (const pattern of [/子智能体或 `swarm` 成员严禁派生或调 `swarm`/, /`opus-gate` 技能/, /或 `\/swarm` 走 `swarm`/, /gemini-4-neon-high/, /gemini-4-carbon-high/,
    /runner.*worker.*inherit/i, /Step-0 编排切分.*Orchestrator/]) match(rulesText, pattern);
  match(rulesText, /workspace:"share"/);
  for (const text of [delegateSkill, rulesText]) {
    match(text, /Step-0.*项目默认 Orchestrator.*XHigh->High.*独立会话用 `Gemini 4 Hydrogen \(High\)`.*单文件小改可用 `Gemini 4 Neon \(High\)`/);
    match(text, /拓扑.*单向扇出.*`invoke_subagent`.*>=3.*共享板/);
    match(text, /gemini-4-neon-low/);
    match(text, /`review-carbon`.*严禁常规审计，仅审 Codex 产物/);
  }
  match(rulesText, /并行 Fan-Out.*软顶 `8`/);
  doesNotMatch(rulesText, /Single-Agent First|max 5/i);
  const scoutDesc = fs.readFileSync(join(REPO, 'studio', 'plugin', 'maga-fleet', 'agents', 'scout.md'), 'utf8');
  const workerDesc = fs.readFileSync(join(REPO, 'studio', 'plugin', 'maga-fleet', 'agents', 'worker.md'), 'utf8');
  match(scoutDesc, /2–6 个独立的 `flash` 探查员/);
  match(workerDesc, /2–6 个互不重叠的小切片/);
  match(delegateSkill, /跨轮总并发软顶 `8`/);
  doesNotMatch(delegateSkill, /at most `5` active subagents/i);
  const gateHooks = readJson(join(REPO, 'studio', 'plugin', 'maga-opus-gate', 'hooks.json'));
  const gate = gateHooks['maga-opus-gate'];
  deepEqual(Object.keys(gate).sort(), ['PostToolUse', 'PreToolUse', 'Stop']);
  const edits = ['edit_file', 'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content'];
  deepEqual(gate.PreToolUse[0].matcher.split('|'), [...edits, 'run_command', 'exit_plan_mode', 'swarm', 'invoke_subagent', 'send_message']);
  deepEqual(gate.PostToolUse[0].matcher.split('|'), [...edits, 'swarm', 'post_message', 'read_board', 'call_mcp_tool',
    'mcp_maga-codex_maga-codex_codex_review', 'mcp_maga-codex_maga-codex_codex_exec', 'mcp_maga-codex_maga-codex_codex_resume']);
});

test('fleet-service syncs all maga-fleet files atomically, prunes stale files & removes cleanly', async () => {
  const dirs = makeTempDirs('fleet-sync-');
  try {
    equal(isFleetPluginInstalled({ pluginsDir: dirs.pluginsDir }), false);
    const stale = join(dirs.pluginsDir, 'maga-fleet', 'agents', 'stale-old.md'); ensureDir(path.dirname(stale)); fs.writeFileSync(stale, 'stale\n');
    const synced = await handleFleetRpc('fleet.plugin.sync', {}, { pluginsDir: dirs.pluginsDir }); expectFields(synced, { ok: true, installed: true });
    equal(fs.existsSync(stale), false);
    for (const rel of FLEET_PLUGIN_FILES) { equal(fs.existsSync(join(dirs.pluginsDir, 'maga-fleet', rel)), true, `missing synced ${rel}`); }
    equal(isFleetPluginInstalled({ pluginsDir: dirs.pluginsDir }), true);
    const badRpc = await handleFleetRpc('unknownAction', {}, { pluginsDir: dirs.pluginsDir }); equal(badRpc.ok, false);
    const removed = syncFleetPlugin({ remove: true }, { pluginsDir: dirs.pluginsDir }); expectFields(removed, { ok: true, installed: false });
    equal(isFleetPluginInstalled({ pluginsDir: dirs.pluginsDir }), false);
  } finally { dirs.cleanup(); }
});

test('fleet-service upgrade sync prunes retired agents/verifier.md and reports it in staleRemoved', () => {
  const dirs = makeTempDirs('fleet-upgrade-prune-');
  try {
    equal(FLEET_PLUGIN_FILES.includes('agents/verifier.md'), false);
    const staleVerifier = join(dirs.pluginsDir, 'maga-fleet', 'agents', 'verifier.md');
    ensureDir(path.dirname(staleVerifier));
    fs.writeFileSync(staleVerifier, '---\nname: verifier\n---\nlegacy verifier\n');
    const synced = syncFleetPlugin({}, { pluginsDir: dirs.pluginsDir });
    expectFields(synced, { ok: true, installed: true });
    equal(fs.existsSync(staleVerifier), false);
    ok(Array.isArray(synced.staleRemoved) && synced.staleRemoved.includes('agents/verifier.md'));
  } finally { dirs.cleanup(); }
});

test('buildBoostHandoffBrief distills session veto guardrails & sanitized failure signature under budget', async () => {
  const dirs = makeTempDirs('fleet-brief-'), cid = 'conv_boost_brief_1';
  const anchorsDataDir = join(dirs.root, 'anchors-plugin-data');
  try {
    ensureDir(join(anchorsDataDir, 'sessions'));
    fs.writeFileSync(join(anchorsDataDir, 'sessions', `${cid}.md`),
      '<!-- repo: none -->\n- [veto] Never mutate main checkout\n- [veto] Keep tests hermetic under mkdtemp\n');
    const res = await buildBoostHandoffBrief({ cascadeId: cid, note: 'Focus on cleanup order', errorSig: 'ERR `pool` leaked timer handle',
      errorSigCount: 5, highRiskFiles: ['desktop/core/kernel.mjs'] }, { stateDir: dirs.stateDir,
      pluginDataDir: anchorsDataDir, allowAnyDir: true });
    equal(res.ok, true); ok(res.brief.length > 40 && res.brief.length <= 1600); equal(res.brief.includes('`'), false);
    for (const pattern of [/5x/, /Never mutate main checkout/, /Keep tests hermetic under mkdtemp/, /Focus on cleanup order/]) match(res.brief, pattern);
  } finally { dirs.cleanup(); }
});

test('Boost ViewModel gating, Pure-DOM persistent textarea & native SlashCommandScopeItem /boost dispatch', () => {
  const boostVm = resolveAutonomyPillViewModel({ cid: 'c1', isZh: true, review: { boostAvailable: true, proposal: { key: 'k1', kind: 'debug', recommendBoost: true,
    errorSigCount: 5 } } });
  expectFields(boostVm, { state: 'boost', tone: 'warn', label: '建议 /boost' });
  const freeTierVm = resolveAutonomyPillViewModel({ cid: 'c1', isZh: false, review: { boostAvailable: false, proposal: { key: 'k1', kind: 'debug',
    recommendBoost: true, model: 'opus' } } });
  equal(freeTierVm.state, 'idle');
  const submitted = [], boostInfo = { name: 'boost', description: 'Deep reasoning' };
  const makeFakeBox = (slashCommandItems) => ({ __reactFiber$test: { memoizedProps: { slashCommandItems, handleSubmit: (items, atts, cb) => { submitted.push({
    items, atts, cb }); return Promise.resolve(); } }, return: null } });
  const boxWithoutBoost = makeFakeBox([{ title: 'compact', info: { name: 'compact' } }]); equal(hasNativeBoostSlashCommand(boxWithoutBoost), false);
  equal(dispatchNativeBoostSlash(boxWithoutBoost, 'fix bug'), false);
  const boxWithBoost = makeFakeBox([{ title: 'boost', info: boostInfo }]); equal(hasNativeBoostSlashCommand(boxWithBoost), true);
  equal(dispatchNativeBoostSlash(boxWithBoost, 'fix race condition'), true); equal(submitted.length, 1);
  equal(submitted[0].items[0].chunk.value.scopeItem.case, 'slashCommand'); deepEqual(submitted[0].items[0].chunk.value.scopeItem.value.info, boostInfo);
  equal(submitted[0].items[1].chunk.value, ' fix race condition');
  const makeNode = (tag) => {
    const node = { tagName: String(tag).toUpperCase(), className: '', textContent: '', value: '', disabled: false, rows: 0, maxLength: 0, placeholder: '',
      attrs: {}, children: [], listeners: {}, ownerDocument: null, setAttribute(k, v) { this.attrs[k] = String(v);
    }, getAttribute(k) { return this.attrs[k] ?? null; }, addEventListener(ev, fn) { this.listeners[ev] = fn; }, append(...els) { this.children.push(...els);
    }, appendChild(el) { this.children.push(el); return el; } };
    return node;
  };
  const fakeDoc = { activeElement: null, createElement: (t) => { const n = makeNode(t); n.ownerDocument = fakeDoc; return n; } };
  const prevDoc = globalThis.document; globalThis.document = fakeDoc;
  try {
    const frag = { ownerDocument: fakeDoc, children: [], appendChild(el) { this.children.push(el); return el; } };
    const boostState = { editing: true, brief: 'Initial brief', draft: 'User edited brief', textareaEl: null };
    let latestDraft = '';
    const card = appendBoostEscalateCardToFragment(frag, { cid: 'c1', prop: { key: 'k1', errorSig: 'ERR fail', errorSigCount: 5 }, boostState, isZh: false,
      onDraftChange: (v) => { latestDraft = v; } });
    ok(card); ok(boostState.textareaEl); equal(boostState.textareaEl.value, 'User edited brief'); boostState.textareaEl.value = 'User typed more';
    boostState.textareaEl.listeners.input(); equal(latestDraft, 'User typed more');
    ok(computeBoostCardSig({ key: 'k1', errorSigCount: 5 }, boostState).includes('boost:k1'));
  } finally { globalThis.document = prevDoc; }
});

test('Swarm(add) defaults to Neon High even under XHigh and checks explicit reviewer names only', t => {
  const dirs = makeTempDirs('fleet-model-');
  t.after(dirs.cleanup);
  const opts = makeHookOpts(dirs, { fleetEnabled: false, conversationsDir: join(dirs.root, 'conversations') });
  writeJson(dirs.prefsFile, { opusGateMode: 'off' });
  const pre = (args, extra) => evaluateHookEvent({
    hookEventName: 'PreToolUse', conversationId: 'conv_guard', modelName: 'Gemini 4 Neon (XHigh)',
    toolCall: { name: 'swarm', args: { action: 'add', ...args } }, ...extra,
  }, opts);
  const pinned = { decision: 'allow', overwrite: { model: 'gemini-4-neon-high' } };
  for (const modelName of ['Gemini 4 Neon (XHigh)', 'Gemini 4 Neon (High)', 'Claude Opus', 'Gemini 4 Carbon', '']) {
    deepEqual(pre({ name: 'worker' }, { modelName }), pinned);
  }
  deepEqual(pre({ name: 'opus-gate-tests', model: '   ', brief: 'You are Claude Opus' }), pinned);
  deepEqual(pre({ name: 'architect', brief: 'You are Gemini 4 Carbon' }), pinned);
  deepEqual(pre({ name: 'architect', model: 'explicit-model', brief: 'You are Claude Opus' }), { decision: 'allow' });
  for (const [name, model, mismatch] of [
    ['review-opus', 'claude-opus-5-5-high', 'gemini-4-carbon-high'],
    ['carbon-2', 'gemini-4-carbon-high', 'claude-opus-5-5-high'],
  ]) {
    equal(pre({ name }).decision, 'deny');
    equal(pre({ name, model: mismatch }).decision, 'deny');
    deepEqual(pre({ name, model }), { decision: 'allow' });
    deepEqual(pre({ action: 'model', name, model: mismatch }), { decision: 'allow' });
    deepEqual(pre({ name }, { isSubagent: true }), { decision: 'allow' });
    deepEqual(pre({ name }, { parentConversationId: 'conv_parent' }), { decision: 'allow' });
  }
  equal(evaluateSwarmModelDecl({ action: 'model', name: 'opus-arch', model: '' }).decision, 'deny');
  writeJson(dirs.prefsFile, { opusGateMode: 'semi' });
  deepEqual(pre({ name: 'review-opus', model: 'claude-opus-5-5-high' }, {
    hookEventName: 'PostToolUse', toolResult: { output: { model: 'gemini-4-neon-xhigh' } },
  }), {});
  equal(readJson(join(dirs.pluginDataDir, 'conv_guard.json')).activeReviewWorker, 'review-opus');
});

test('Subagent guard keeps depth, receipt and CreateConversation checks only', t => {
  const tmp = makeTempDir(t, 'agy-subagent-wait-');
  const baseCtx = { fleetActive: true, cid: 'child_conv_1', pluginDataDir: tmp, now: 1796970000000, payload: { cwd: tmp }, repoPolicy: null };
  equal(evaluateSubagentWait('PreToolUse', { ...baseCtx, fleetActive: false, toolName: 'invoke_subagent', args: {} }), null);
  equal(evaluateSubagentWait('PostToolUse', { ...baseCtx, toolName: 'invoke_subagent', args: {} }), null);
  const nestedRes = evaluateSubagentWait('PreToolUse', { ...baseCtx, toolName: 'invoke_subagent', args: {} }); equal(nestedRes.decision, 'deny');
  match(nestedRes.reason, /Depth Limit|max_depth = 1/);
  const oversizeRes = evaluateSubagentWait('PreToolUse', { ...baseCtx, toolName: 'send_message', args: { Message: 'x'.repeat(6145) } });
  equal(oversizeRes.decision, 'deny'); match(oversizeRes.reason, /Receipt Cap|6144/);
  const okMsgRes = evaluateSubagentWait('PreToolUse', { ...baseCtx, toolName: 'send_message', args: { Message: 'Concise structured receipt.' } });
  equal(okMsgRes, null);
  const createConvRes = evaluateSubagentWait('PreToolUse', { ...baseCtx, toolName: 'run_command', args: {
    CommandLine: `curl -s https://192.0.2.1/ConversationService/CreateConversation -d '{"model":"claude-opus-5-5-high"}'` } });
  equal(createConvRes?.decision, 'deny'); match(createConvRes.reason, /CreateConversation Guard/);
  const preInvRes = evaluateSubagentWait('PreInvocation', baseCtx); equal(preInvRes, null);
});

test('Fleet defaults and explicit v3 overrides, research-cluster opus-gate suppression & tail-preserving Handoff with schedule notice', async (t) => {
  const { dir: repo } = policyRepo(t);
  const stateDir = fixtureDir('maga-lfg-fleet-state-'), brainDir = join(stateDir, 'brain'), cid = 'conv-handoff-tail-01';
  try {
    equal(AUTONOMY_PROFILE_PRESETS.fleet.opusGateMode, 'on');
    equal(resolveAutonomyProfileState(sanitizeStudioPrefs({})).effectiveProfile, 'guarded');
    for (const [id, preset] of Object.entries(AUTONOMY_PROFILE_PRESETS)) {
      expectFields(preset, { autoCompactHighWaterPct: 80, autoCompactThresholdPct: 80 });
      equal(preset.autoCompactTriggers.modelRequest, false);
      const prefs = sanitizeStudioPrefs(buildAutonomyProfilePatch(id));
      equal(resolveAutonomyProfileState(prefs).effectiveProfile, id);
    }
    equal(sanitizeStudioPrefs({ opusGateMode: 'auto' }).opusGateMode, 'on');
    equal(sanitizeStudioPrefs({ opusGateMode: 'semi' }).opusGateMode, 'on');
    const explicitOff = sanitizeStudioPrefs({ schemaVersion: 3, autonomyProfile: 'fleet', opusGateMode: 'off', autoCompactMode: 'auto', autoCompactTriggers: {
      longTimer: true, modelRequest: true, highWater: true }, autoCompactHighWaterPct: 80 });
    expectFields(explicitOff, { schema: 3, schemaVersion: 3, opusGateMode: 'off',
      autoCompactTriggers: { longTimer: true, modelRequest: false, highWater: true } });
    equal(resolveAutonomyProfileState(explicitOff).isCustom, true);
    deepEqual(resolveAutonomyProfileState(explicitOff).overriddenKeys, ['opusGateMode']);
    await setGitWorkflowPolicy({ dirPath: repo, mode: 'observe' }, { stateDir, allowUnregistered: true, authorizedDirs: [repo] });
    const prefsFile = join(stateDir, 'studio-prefs.json'); writeJson(prefsFile, { opusGateMode: 'auto', opusGateModel: 'opus' });
    const stopRes = evaluateHookEvent({ hookEventName: 'Stop', conversationId: 'conv-res-01', cwd: repo, terminationReason: 'NO_TOOL_CALL' }, { stateDir,
      studioPrefsFile: prefsFile, proposalsDir: join(stateDir, 'opus-gate-proposals'), pluginDataDir: join(stateDir, 'opus-gate-data'), gitSummary: {
      changedFiles: 5, changedLines: 240, gitHighRisk: ['desktop/core/kernel.mjs'], diffHash: 'h1' } });
    deepEqual(stopRes, {});
    const logsDir = join(brainDir, cid, '.system_generated', 'logs'); ensureDir(logsDir);
    const hugeBg = `## Task Overview\n${'Background detail line.\n'.repeat(180)}\n\n## Next Steps\n1. CRITICAL_TAIL_NEXT_STEP_KEEP_ME\n`;
    fs.writeFileSync(join(logsDir, 'transcript_full.jsonl'), `${JSON.stringify({ step_index: 1, source: 'SYSTEM', type: 'CHECKPOINT', content: hugeBg })}\n`);
    const handoff = await createMilestoneHandoff({ cascadeId: cid, repoRoot: repo, userInitiated: true, promptOnly: true }, { stateDir, brainDir });
    equal(handoff.ok, true);
    for (const pattern of [/CRITICAL_TAIL_NEXT_STEP_KEEP_ME/, /continue directly with the unfinished task/i]) match(handoff.handoffPrompt, pattern);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); fs.rmSync(stateDir, { recursive: true, force: true }); }
});
