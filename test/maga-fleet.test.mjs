import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  FLEET_PLUGIN_FILES,
  handleFleetRpc,
  isFleetPluginInstalled,
  syncFleetPlugin,
} from '../studio/daemon/fleet-service.mjs';
import { buildBoostHandoffBrief, getOpusGateStatus } from '../studio/daemon/opus-gate-service.mjs';
import { loadReviewGateConfig } from '../studio/plugin/maga-opus-gate/hooks/lib/git-landing.mjs';
import { evaluateHookEvent } from '../studio/plugin/maga-opus-gate/hooks/gate-check.mjs';
import {
  extractCmdFamily,
  isBenignReadOnlyCommand,
  normalizeErrorSignature,
  parseRunCommandOutcome,
  selectPrimaryErrorLine,
  syncEscalationFromTranscript,
} from '../studio/plugin/maga-opus-gate/hooks/lib/escalation.mjs';
import {
  buildPlanDelegationOverwrite,
  checkSubagentClusterGuard,
  checkSubagentRunCommandWaitGuard,
  ensureFleetNudgeState,
  evaluateFleetPreInvocationNudge,
} from '../studio/plugin/maga-opus-gate/hooks/lib/fleet-nudges.mjs';
import { pruneDirFiles } from '../studio/plugin/maga-opus-gate/hooks/lib/git-landing.mjs';
import { execFileSync } from 'node:child_process';
import { resolveAutonomyPillViewModel } from '../studio/modules/autonomy-pill.mjs';
import {
  appendBoostEscalateCardToFragment,
  computeBoostCardSig,
  dispatchNativeBoostSlash,
  hasNativeBoostSlashCommand,
} from '../studio/modules/boost-escalate-card.mjs';

const __filename = fileURLToPath(import.meta.url);
const REPO = fs.realpathSync.native(path.resolve(path.dirname(__filename), '..'));

const HOST_ALLOWED_AGENT_TOOLS = new Set([
  'read_file',
  'edit_file',
  'write_file',
  'run_command',
  'send_message',
  'search_web',
  'list_resources',
  'read_resource',
]);

const FORBIDDEN_DELEGATION_TOOLS = new Set([
  'invoke_subagent',
  'define_subagent',
  'manage_subagents',
  'swarm',
  'run_workflow',
]);

function parseSimpleYamlFrontmatter(mdText) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(mdText || ''));
  assert.ok(m, 'Missing YAML frontmatter block');
  const lines = m[1].split(/\r?\n/);
  const data = {};
  let activeArrayKey = '';
  for (const rawLine of lines) {
    if (!rawLine.trim() || rawLine.trim().startsWith('#')) continue;
    const arrItem = /^\s+-\s+(.+)$/.exec(rawLine);
    if (arrItem && activeArrayKey) {
      data[activeArrayKey].push(arrItem[1].trim().replace(/^['"]|['"]$/g, ''));
      continue;
    }
    activeArrayKey = '';
    const kv = /^([A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(rawLine);
    assert.ok(kv, `Unexpected YAML frontmatter line: ${rawLine}`);
    const key = kv[1];
    const rawVal = kv[2].trim();
    if (!rawVal) {
      data[key] = [];
      activeArrayKey = key;
    } else if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
      data[key] = rawVal
        .slice(1, -1)
        .split(',')
        .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
        .filter(Boolean);
    } else if (rawVal === 'true') {
      data[key] = true;
    } else if (rawVal === 'false') {
      data[key] = false;
    } else {
      data[key] = rawVal.replace(/^['"]|['"]$/g, '');
    }
  }
  return data;
}

function makeTempDirs(prefix = 'maga-fleet-') {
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
    ...extra,
  };
}

test('L0 Static: maga-fleet agent frontmatter, tool allowlist, max_depth=1, rules <=1000B & hook/UI line ceilings', () => {
  const agentsDir = path.join(REPO, 'studio', 'plugin', 'maga-fleet', 'agents');
  const agentFiles = fs.readdirSync(agentsDir).filter((f) => f.endsWith('.md')).sort();
  assert.deepEqual(agentFiles, ['runner.md', 'scout.md', 'verifier.md', 'worker.md']);

  for (const file of agentFiles) {
    const raw = fs.readFileSync(path.join(agentsDir, file), 'utf8');
    const fm = parseSimpleYamlFrontmatter(raw);
    assert.equal(typeof fm.name, 'string', `${file}: name required`);
    assert.ok(fm.name.length > 0, `${file}: non-empty name required`);
    assert.equal(typeof fm.description, 'string', `${file}: description required`);
    assert.ok(fm.description.length > 10, `${file}: descriptive description required`);
    assert.equal(fm.subagent, true, `${file}: subagent must be true`);
    assert.equal(fm.mainAgent, false, `${file}: mainAgent must be false`);
    if (file === 'scout.md') {
      assert.equal(fm.model, 'flash', 'scout.md must declare model: flash');
      assert.equal(fm.tools.includes('search_web'), true, 'scout.md must include search_web for external research');
    } else {
      assert.equal(fm.model, 'inherit', `${file} must declare model: inherit`);
    }
    assert.ok(Array.isArray(fm.tools) && fm.tools.length > 0, `${file}: non-empty tools allowlist required`);
    if (file === 'runner.md') {
      assert.equal(fm.commandExecutionPolicy, 'auto');
      assert.match(raw, /Harness-Only Editable Scope/i);
      assert.match(raw, /Bounded Wait & Heartbeat Discipline/i);
    }
    for (const tool of fm.tools) {
      assert.equal(HOST_ALLOWED_AGENT_TOOLS.has(tool), true, `${file}: unknown/unmapped host tool '${tool}'`);
      assert.equal(FORBIDDEN_DELEGATION_TOOLS.has(tool), false, `${file}: nested delegation tool '${tool}' forbidden`);
    }
  }

  const rulesPath = path.join(REPO, 'studio', 'plugin', 'maga-fleet', 'rules', 'AGENTS.md');
  const rulesStat = fs.statSync(rulesPath);
  const rulesText = fs.readFileSync(rulesPath, 'utf8');
  assert.ok(rulesStat.size > 0 && rulesStat.size <= 1000, `maga-fleet rules/AGENTS.md must be <=1000B, got ${rulesStat.size}`);
  assert.match(rulesText, /subagent or swarm worker.*do NOT spawn/i);
  assert.match(rulesText, /opus-gate[^\n]*skill/i);
  assert.match(rulesText, /user `\/swarm`/);
  assert.match(rulesText, /gemini-4-neon-high/);
  assert.match(rulesText, /gemini-4-carbon-high/);
  assert.match(rulesText, /verifier.*inherit/i);
  assert.match(rulesText, /workspace:"share"/);

  for (const helperRel of ['escalation.mjs', 'fleet-nudges.mjs', 'child-budget.mjs']) {
    const src = fs.readFileSync(path.join(REPO, 'studio', 'plugin', 'maga-opus-gate', 'hooks', 'lib', helperRel), 'utf8');
    const relImports = [...src.matchAll(/from\s+['"](\.[^'"]+)['"]/g)].map((m) => m[1]);
    for (const spec of relImports) {
      assert.ok(!spec.startsWith('../'), `${helperRel} must stay inside hooks/: unexpected import '${spec}'`);
    }
  }

  const gateHooks = JSON.parse(
    fs.readFileSync(path.join(REPO, 'studio', 'plugin', 'maga-opus-gate', 'hooks.json'), 'utf8')
  );
  const preMatcher = String(gateHooks?.['maga-opus-gate']?.PreToolUse?.[0]?.matcher || '');
  const preMatcherTools = new Set(preMatcher.split('|'));
  for (const tool of ['manage_task', 'invoke_subagent', 'send_message', 'manage_subagents', 'schedule']) {
    assert.equal(preMatcherTools.has(tool), true, `hooks.json PreToolUse matcher must include ${tool}`);
  }

  const gateLines = fs
    .readFileSync(path.join(REPO, 'studio', 'plugin', 'maga-opus-gate', 'hooks', 'gate-check.mjs'), 'utf8')
    .split('\n').length;
  assert.ok(gateLines <= 250, `gate-check.mjs must be <=250 lines (got ${gateLines})`);

  const pillLines = fs.readFileSync(path.join(REPO, 'studio', 'modules', 'autonomy-pill.mjs'), 'utf8').split('\n').length;
  assert.ok(pillLines < 2000, `autonomy-pill.mjs must be <2000 lines (got ${pillLines})`);
});

test('fleet-service syncs all maga-fleet files atomically, prunes stale files & removes cleanly', async () => {
  const dirs = makeTempDirs('fleet-sync-');
  try {
    assert.equal(isFleetPluginInstalled({ pluginsDir: dirs.pluginsDir }), false);

    const stale = path.join(dirs.pluginsDir, 'maga-fleet', 'agents', 'stale-old.md');
    fs.mkdirSync(path.dirname(stale), { recursive: true });
    fs.writeFileSync(stale, 'stale\n', 'utf8');

    const synced = await handleFleetRpc('syncFleetPlugin', {}, { pluginsDir: dirs.pluginsDir });
    assert.equal(synced.ok, true);
    assert.equal(synced.installed, true);
    assert.equal(fs.existsSync(stale), false, 'stale agent file must be pruned');
    for (const rel of FLEET_PLUGIN_FILES) {
      assert.equal(fs.existsSync(path.join(dirs.pluginsDir, 'maga-fleet', rel)), true, `missing synced ${rel}`);
    }
    assert.equal(isFleetPluginInstalled({ pluginsDir: dirs.pluginsDir }), true);

    const badRpc = await handleFleetRpc('unknownAction', {}, { pluginsDir: dirs.pluginsDir });
    assert.equal(badRpc.ok, false);

    const removed = syncFleetPlugin({ remove: true }, { pluginsDir: dirs.pluginsDir });
    assert.equal(removed.ok, true);
    assert.equal(removed.installed, false);
    assert.equal(isFleetPluginInstalled({ pluginsDir: dirs.pluginsDir }), false);
  } finally {
    dirs.cleanup();
  }
});

test('Escalation Ladder: Rung 1 PreInvocation -> Rung 2 Boost proposal, benign read-only preservation, cmdFamily clear & child skip', () => {
  const dirs = makeTempDirs('fleet-esc-');
  const cid = 'conv_esc_123456';
  const childCid = 'conv_sub_654321';
  const opts = makeHookOpts(dirs);
  fs.writeFileSync(dirs.prefsFile, JSON.stringify({ opusGateMode: 'semi', opusGateModel: 'opus' }), 'utf8');

  try {
    // 1. Subagent / child conversation must be completely skipped for PreInvocation and PostToolUse
    for (let i = 0; i < 6; i += 1) {
      evaluateHookEvent(
        {
          hookEventName: 'PostToolUse',
          conversationId: childCid,
          parentConversationId: cid,
          isSubagent: true,
          toolCall: { name: 'run_command', args: { CommandLine: 'node --test test/a.test.mjs' } },
          error: 'AssertionError: child fail',
        },
        opts
      );
    }
    assert.deepEqual(
      evaluateHookEvent(
        { hookEventName: 'PreInvocation', conversationId: childCid, parentConversationId: cid, isSubagent: true },
        opts
      ),
      {}
    );
    assert.equal(fs.existsSync(path.join(dirs.proposalsDir, `${childCid}.json`)), false);

    // 2. Three failures of same errorSig with intervening benign read-only `ls` & `git status` -> Rung 1 only
    for (let i = 1; i <= 2; i += 1) {
      evaluateHookEvent(
        {
          hookEventName: 'PostToolUse',
          conversationId: cid,
          toolCall: { name: 'run_command', args: { CommandLine: 'node --test test/foo.test.mjs' } },
          error: `TypeError: bad \`offset\` at foo.mjs:${10 + i}`,
        },
        opts
      );
      evaluateHookEvent(
        {
          hookEventName: 'PostToolUse',
          conversationId: cid,
          toolCall: { name: 'run_command', args: { CommandLine: i === 1 ? 'ls -la' : 'git status --short' } },
          error: '',
        },
        opts
      );
    }
    assert.deepEqual(evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid }, opts), {});

    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cid,
        toolCall: { name: 'run_command', args: { CommandLine: 'node --test test/foo.test.mjs' } },
        error: 'TypeError: bad `offset` at foo.mjs:19',
      },
      opts
    );
    assert.equal(fs.existsSync(path.join(dirs.proposalsDir, `${cid}.json`)), false, 'Rung 1 must NOT write Opus/Boost proposal');
    assert.deepEqual(
      evaluateHookEvent({ hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL' }, opts),
      {},
      'Stop must stay quiet at Rung 1'
    );

    // 3. PreInvocation injects Rung 1 systemMessage exactly once
    const pre1 = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid }, opts);
    assert.equal(Array.isArray(pre1.injectSteps), true);
    assert.match(pre1.injectSteps[0].systemMessage.systemMessage, /\[MAGA Escalation · Rung 1\].*invoke_subagent/);
    assert.deepEqual(evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid }, opts), {});

    // 4. Two more failures after Rung 1 -> Rung 2 debug proposal with recommendBoost: true
    for (let j = 0; j < 2; j += 1) {
      evaluateHookEvent(
        {
          hookEventName: 'PostToolUse',
          conversationId: cid,
          toolCall: { name: 'run_command', args: { CommandLine: 'node --test test/foo.test.mjs' } },
          error: 'TypeError: bad `offset` at foo.mjs:25',
        },
        opts
      );
    }
    const propPath = path.join(dirs.proposalsDir, `${cid}.json`);
    const prop = JSON.parse(fs.readFileSync(propPath, 'utf8'));
    assert.equal(prop.kind, 'debug');
    assert.equal(prop.escalationRung, 2);
    assert.equal(prop.recommendBoost, true);
    assert.equal(prop.errorSigCount, 5);
    assert.equal(prop.errorSig.includes('`'), false);

    // 5. Dismissing old errorSig proposal then hitting a DIFFERENT errorSig loop emits fresh proposal
    fs.writeFileSync(propPath, JSON.stringify({ ...prop, dismissed: true, dismissedDiffHash: prop.diffHash }), 'utf8');
    for (let k = 0; k < 5; k += 1) {
      evaluateHookEvent(
        {
          hookEventName: 'PostToolUse',
          conversationId: cid,
          toolCall: { name: 'run_command', args: { CommandLine: 'pytest tests/test_bar.py' } },
          error: 'AssertionError: mismatch in bar',
        },
        opts
      );
    }
    const prop2 = JSON.parse(fs.readFileSync(propPath, 'utf8'));
    assert.equal(prop2.dismissed, false);
    assert.notEqual(prop2.diffHash, prop.diffHash);
    assert.match(prop2.errorSig, /AssertionError: mismatch in bar/);

    // 6. getOpusGateStatus exposes escalation fields cleanly
    const status = getOpusGateStatus({ cascadeId: cid }, { ...opts, studioPrefs: { opusGateMode: 'semi', opusGateModel: 'opus' } });
    assert.equal(status.proposal?.recommendBoost, true);
    assert.equal(status.proposal?.escalationRung, 2);

    // 7. Succeeding test runner clears escalation & dismisses active debug proposal
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cid,
        toolCall: { name: 'run_command', args: { CommandLine: 'pytest tests/test_bar.py' } },
        error: '',
      },
      opts
    );
    const clearedProp = JSON.parse(fs.readFileSync(propPath, 'utf8'));
    assert.equal(clearedProp.dismissed, true);
  } finally {
    dirs.cleanup();
  }
});

test('buildBoostHandoffBrief distills Lineage Charter goal, guardrails & sanitized failure signature under budget', async () => {
  const dirs = makeTempDirs('fleet-brief-');
  const cid = 'conv_boost_brief_1';
  const rootCid = 'conv_boost_root_0';
  try {
    fs.mkdirSync(dirs.proposalsDir, { recursive: true });
    fs.mkdirSync(path.join(dirs.stateDir, 'lineage-v4'), { recursive: true });
    fs.writeFileSync(
      path.join(dirs.stateDir, 'handoff-lineage.json'),
      JSON.stringify({ edges: [{ rootCid, fromCid: rootCid, toCid: cid, ts: 1000 }] }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(dirs.stateDir, 'lineage-v4', `${rootCid}.json`),
      JSON.stringify({
        schema: 4,
        rootCid,
        rootUserGoal: 'Eliminate async race in worker pool shutdown',
        v4Items: [
          { id: 'v1', kind: 'user_veto', statement: 'Never mutate main checkout' },
          { id: 'v2', kind: 'user_veto', statement: 'Keep tests hermetic under mkdtemp' },
        ],
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(dirs.proposalsDir, `${cid}.json`),
      JSON.stringify({
        kind: 'debug',
        escalationRung: 2,
        recommendBoost: true,
        errorSig: 'ERR `pool` leaked timer handle',
        errorSigCount: 5,
        highRiskFiles: ['studio/core/kernel.mjs'],
        ts: Date.now(),
        dismissed: false,
      }),
      'utf8'
    );

    const res = await buildBoostHandoffBrief(
      { cascadeId: cid, note: 'Focus on cleanup order' },
      { stateDir: dirs.stateDir, proposalsDir: dirs.proposalsDir, allowAnyDir: true }
    );
    assert.equal(res.ok, true);
    assert.ok(res.brief.length > 40 && res.brief.length <= 1600);
    assert.equal(res.brief.includes('`'), false);
    assert.match(res.brief, /Eliminate async race in worker pool shutdown/);
    assert.match(res.brief, /5x/);
    assert.match(res.brief, /Never mutate main checkout/);
    assert.match(res.brief, /Focus on cleanup order/);
  } finally {
    dirs.cleanup();
  }
});

test('Boost ViewModel gating, Pure-DOM persistent textarea & native SlashCommandScopeItem /boost dispatch', () => {
  const boostVm = resolveAutonomyPillViewModel({
    cid: 'c1',
    isZh: true,
    review: {
      boostAvailable: true,
      proposal: { key: 'k1', kind: 'debug', recommendBoost: true, errorSigCount: 5 },
    },
  });
  assert.equal(boostVm.state, 'boost');
  assert.equal(boostVm.tone, 'warn');
  assert.equal(boostVm.label, '建议 /boost');

  const freeTierVm = resolveAutonomyPillViewModel({
    cid: 'c1',
    isZh: false,
    review: {
      boostAvailable: false,
      proposal: { key: 'k1', kind: 'debug', recommendBoost: true, model: 'opus' },
    },
  });
  assert.equal(freeTierVm.state, 'review');

  // Native SlashCommandScopeItem dispatch & safe false when /boost is absent
  const submitted = [];
  const boostInfo = { name: 'boost', description: 'Deep reasoning' };
  const makeFakeBox = (slashCommandItems) => ({
    __reactFiber$test: {
      memoizedProps: {
        slashCommandItems,
        handleSubmit: (items, atts, cb) => {
          submitted.push({ items, atts, cb });
          return Promise.resolve();
        },
      },
      return: null,
    },
  });
  const boxWithoutBoost = makeFakeBox([{ title: 'compact', info: { name: 'compact' } }]);
  assert.equal(hasNativeBoostSlashCommand(boxWithoutBoost), false);
  assert.equal(dispatchNativeBoostSlash(boxWithoutBoost, 'fix bug'), false);

  const boxWithBoost = makeFakeBox([{ title: 'boost', info: boostInfo }]);
  assert.equal(hasNativeBoostSlashCommand(boxWithBoost), true);
  assert.equal(dispatchNativeBoostSlash(boxWithBoost, 'fix race condition'), true);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].items[0].chunk.value.scopeItem.case, 'slashCommand');
  assert.deepEqual(submitted[0].items[0].chunk.value.scopeItem.value.info, boostInfo);
  assert.equal(submitted[0].items[1].chunk.value, ' fix race condition');

  // Minimal Pure-DOM test for persistent textarea across editing toggles
  const makeNode = (tag) => {
    const node = {
      tagName: String(tag).toUpperCase(),
      className: '',
      textContent: '',
      value: '',
      disabled: false,
      rows: 0,
      maxLength: 0,
      placeholder: '',
      attrs: {},
      children: [],
      listeners: {},
      ownerDocument: null,
      setAttribute(k, v) {
        this.attrs[k] = String(v);
      },
      getAttribute(k) {
        return this.attrs[k] ?? null;
      },
      addEventListener(ev, fn) {
        this.listeners[ev] = fn;
      },
      append(...els) {
        this.children.push(...els);
      },
      appendChild(el) {
        this.children.push(el);
        return el;
      },
    };
    return node;
  };
  const fakeDoc = { activeElement: null, createElement: (t) => { const n = makeNode(t); n.ownerDocument = fakeDoc; return n; } };
  const prevDoc = globalThis.document;
  globalThis.document = fakeDoc;
  try {
    const frag = { ownerDocument: fakeDoc, children: [], appendChild(el) { this.children.push(el); return el; } };
    const boostState = { editing: true, brief: 'Initial brief', draft: 'User edited brief', textareaEl: null };
    let latestDraft = '';
    const card = appendBoostEscalateCardToFragment(frag, {
      cid: 'c1',
      prop: { key: 'k1', errorSig: 'ERR fail', errorSigCount: 5 },
      boostState,
      isZh: false,
      onDraftChange: (v) => {
        latestDraft = v;
      },
    });
    assert.ok(card);
    assert.ok(boostState.textareaEl, 'textareaEl cached for persistent DOM');
    assert.equal(boostState.textareaEl.value, 'User edited brief');
    boostState.textareaEl.value = 'User typed more';
    boostState.textareaEl.listeners.input();
    assert.equal(latestDraft, 'User typed more');
    assert.ok(computeBoostCardSig({ key: 'k1', errorSigCount: 5 }, boostState).includes('boost:k1'));
  } finally {
    globalThis.document = prevDoc;
  }
});

test('transcript escalation sync handles empty PostToolUse payload.error on exit!=0, preserves counts across ls/cat, and triggers Rung 1 -> Rung 2', () => {
  const dirs = makeTempDirs('fleet-transcript-');
  const cid = 'conv_transcript_esc_1';
  const transcriptPath = path.join(dirs.root, 'transcript.jsonl');
  const opts = makeHookOpts(dirs, { transcriptPath });

  const appendJsonl = (obj) => fs.appendFileSync(transcriptPath, `${JSON.stringify(obj)}\n`, 'utf8');
  const checkCmd = JSON.stringify('cd /tmp/eval && node check.mjs');

  try {
    fs.writeFileSync(dirs.prefsFile, JSON.stringify({ opusGateMode: 'semi', opusGateCheckpoints: { debug: true } }), 'utf8');

    // Unit check for parseRunCommandOutcome
    assert.deepEqual(
      parseRunCommandOutcome('Created At: 2026-12-05\nCommand exited with code 1.\n\nCommand output:\nERR_FRAME_CHECKSUM: frame 101 mismatch\r\n'),
      { exitCode: 1, errText: 'ERR_FRAME_CHECKSUM: frame 101 mismatch' }
    );
    assert.deepEqual(parseRunCommandOutcome('Command exited with code 0.\n\nCommand output:\nPASS'), { exitCode: 0, errText: '' });
    assert.equal(parseRunCommandOutcome('Showing lines 1-10 of 10'), null);

    // Failures 1 & 2 interleaved with benign ls/cat; PostToolUse sends empty `error` when exit != 0
    appendJsonl({ step_index: 0, type: 'USER_INPUT', status: 'DONE' });
    appendJsonl({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: checkCmd } }] });
    appendJsonl({ step_index: 2, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 1.\n\nCommand output:\nERR_FRAME_CHECKSUM: frame 101 mismatch\n' });
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, transcriptPath, toolCall: { name: 'run_command', args: { CommandLine: 'cd /tmp/eval && node check.mjs' } }, error: '' }, opts);

    // Inspect with ls + cat in parallel (exit 0 benign read-only)
    appendJsonl({
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [
        { name: 'run_command', args: { CommandLine: JSON.stringify('ls -la /tmp/eval') } },
        { name: 'run_command', args: { CommandLine: JSON.stringify('cat /tmp/eval/check.mjs') } },
      ],
    });
    appendJsonl({ step_index: 4, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.\n\nCommand output:\ntotal 8' });
    appendJsonl({ step_index: 5, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.\n\nCommand output:\nprocess.exit(1);' });
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, transcriptPath, toolCall: { name: 'run_command', args: { CommandLine: 'ls -la /tmp/eval' } }, error: '' }, opts);
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, transcriptPath, toolCall: { name: 'run_command', args: { CommandLine: 'cat /tmp/eval/check.mjs' } }, error: '' }, opts);

    // Failure #2 -> PreInvocation deferred flush (simulate transcript written right before PreInvocation)
    appendJsonl({ step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: checkCmd } }] });
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, transcriptPath, toolCall: { name: 'run_command', args: { CommandLine: 'cd /tmp/eval && node check.mjs' } }, error: '' }, opts);
    appendJsonl({ step_index: 7, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 1.\n\nCommand output:\nERR_FRAME_CHECKSUM: frame 101 mismatch\n' });
    assert.deepEqual(evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, transcriptPath }, opts), {});

    // Failure #3 -> PreInvocation injects [MAGA Escalation · Rung 1]
    appendJsonl({ step_index: 8, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: checkCmd } }] });
    appendJsonl({ step_index: 9, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 1.\n\nCommand output:\nERR_FRAME_CHECKSUM: frame 101 mismatch\n' });
    const preRung1 = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, transcriptPath }, opts);
    assert.equal(Array.isArray(preRung1.injectSteps), true);
    assert.match(preRung1.injectSteps[0].systemMessage.systemMessage, /\[MAGA Escalation · Rung 1\].*ERR_FRAME_CHECKSUM: frame 101 mismatch/);

    // Failures #4 & #5 (with #5 synced on Stop before model stops) -> Rung 2 debug proposal with recommendBoost: true
    appendJsonl({ step_index: 10, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: checkCmd } }] });
    appendJsonl({ step_index: 11, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 1.\n\nCommand output:\nERR_FRAME_CHECKSUM: frame 101 mismatch\n' });
    assert.deepEqual(evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, transcriptPath }, opts), {});

    appendJsonl({ step_index: 12, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: checkCmd } }] });
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, transcriptPath, toolCall: { name: 'run_command', args: { CommandLine: 'cd /tmp/eval && node check.mjs' } }, error: '' }, opts);
    appendJsonl({ step_index: 13, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 1.\n\nCommand output:\nERR_FRAME_CHECKSUM: frame 101 mismatch\n' });
    evaluateHookEvent({ hookEventName: 'Stop', conversationId: cid, transcriptPath, terminationReason: 'NO_TOOL_CALL' }, opts);

    const prop = JSON.parse(fs.readFileSync(path.join(dirs.proposalsDir, `${cid}.json`), 'utf8'));
    assert.equal(prop.kind, 'debug');
    assert.equal(prop.escalationRung, 2);
    assert.equal(prop.recommendBoost, true);
    assert.equal(prop.errorSigCount, 5);
    assert.match(prop.errorSig, /ERR_FRAME_CHECKSUM: frame 101 mismatch/);

    const convSaved = JSON.parse(fs.readFileSync(path.join(dirs.pluginDataDir, `${cid}.json`), 'utf8'));
    assert.equal(convSaved.escalation.lastTranscriptStepIdx, 13);

    // syncEscalationFromTranscript is idempotent on subsequent calls
    assert.equal(syncEscalationFromTranscript(convSaved, transcriptPath).processed, 0);
  } finally {
    dirs.cleanup();
  }
});

test('transcript escalation handles CANCELED/INVALID/tail RUNNING steps, batch failure+fix suppression, errText sync order & misaligned exit codes', () => {
  const dirs = makeTempDirs('fleet-opus-fixes-');
  const transcriptPath = path.join(dirs.root, 'transcript.jsonl');
  const opts = makeHookOpts(dirs, { transcriptPath });
  const appendJsonl = (obj) => fs.appendFileSync(transcriptPath, `${JSON.stringify(obj)}\n`, 'utf8');

  try {
    fs.writeFileSync(dirs.prefsFile, JSON.stringify({ opusGateMode: 'semi', opusGateCheckpoints: { debug: true } }), 'utf8');

    // P1: CANCELED, INVALID, and non-final RUNNING steps advance cursor without stalling; tail RUNNING breaks until finished
    const conv1 = { consecutiveErrors: 0, lastErrorSig: '' };
    appendJsonl({ step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'node a.mjs' } }] });
    appendJsonl({ step_index: 1, type: 'GENERIC', status: 'CANCELED', content: 'Canceled by user' });
    appendJsonl({ step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'node b.mjs' } }] });
    appendJsonl({ step_index: 3, type: 'GENERIC', status: 'INVALID', content: '' });
    appendJsonl({ step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'node bg.mjs' } }] });
    appendJsonl({ step_index: 5, type: 'GENERIC', status: 'RUNNING', content: 'Background job started' });
    appendJsonl({ step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'node test.mjs' } }] });
    appendJsonl({ step_index: 7, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 1.\n\nCommand output:\nERR_AFTER_CANCELED: boom' });
    // P2-3: misaligned meta (read_file) whose content still contains Command exited with code 1
    appendJsonl({ step_index: 8, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', args: { Path: '/tmp/x.mjs' } }] });
    appendJsonl({ step_index: 9, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 1.\n\nCommand output:\nERR_AFTER_CANCELED: boom' });
    // Tail RUNNING step at the end should pause before advancing past step 11
    appendJsonl({ step_index: 10, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'node test.mjs' } }] });
    appendJsonl({ step_index: 11, type: 'GENERIC', status: 'RUNNING', content: 'Still running...' });

    const r1 = syncEscalationFromTranscript(conv1, transcriptPath);
    assert.equal(r1.processed, 2);
    assert.equal(conv1.escalation.lastTranscriptStepIdx, 9, 'must advance past CANCELED/INVALID/non-final RUNNING and stop cleanly at tail RUNNING');
    assert.equal(conv1.consecutiveErrors, 2);
    assert.equal(
      Object.values(conv1.escalation.errorCounts).reduce((sum, e) => sum + e.count, 0),
      2
    );

    // P2-1: single batch with 5x failure followed by 1x exit 0 test clear must emit NO stale Rung-2 event
    const tp2 = path.join(dirs.root, 't-batch.jsonl');
    const conv2 = { consecutiveErrors: 0, lastErrorSig: '' };
    const lines2 = [];
    let s = 0;
    for (let i = 0; i < 5; i += 1) {
      lines2.push(JSON.stringify({ step_index: s++, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'node --test foo.test.mjs' } }] }));
      lines2.push(JSON.stringify({ step_index: s++, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 1.\n\nCommand output:\nERR_BATCH_LOOP: fail' }));
    }
    lines2.push(JSON.stringify({ step_index: s++, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'node --test foo.test.mjs' } }] }));
    lines2.push(JSON.stringify({ step_index: s++, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.\n\nCommand output:\nPASS' }));
    fs.writeFileSync(tp2, `${lines2.join('\n')}\n`, 'utf8');

    const r2 = syncEscalationFromTranscript(conv2, tp2);
    assert.equal(r2.rung2Events.length, 0, 'resolved Rung-2 error within batch must not return stale rung2Events');
    assert.equal(r2.shouldDismissDebug, true);

    // P2-2: PostToolUse with non-empty errText at stepIdx=5 syncs earlier transcript stepIdx=4 before advancing watermark
    const tp3 = path.join(dirs.root, 't-errtext.jsonl');
    fs.writeFileSync(
      tp3,
      [
        JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'node t1.mjs' } }, { name: 'run_command', args: { CommandLine: 'node t2.mjs' } }] }),
        JSON.stringify({ step_index: 4, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 1.\n\nCommand output:\nERR_PARALLEL: first failed' }),
      ].join('\n') + '\n',
      'utf8'
    );
    const cid3 = 'conv_errtext_sync_order';
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cid3,
        stepIdx: 5,
        transcriptPath: tp3,
        toolCall: { name: 'run_command', args: { CommandLine: 'node t2.mjs' } },
        error: 'ERR_PARALLEL: second failed',
      },
      { ...opts, transcriptPath: tp3 }
    );
    const saved3 = JSON.parse(fs.readFileSync(path.join(dirs.pluginDataDir, `${cid3}.json`), 'utf8'));
    assert.equal(saved3.escalation.lastTranscriptStepIdx, 5);
    assert.equal(Object.keys(saved3.escalation.errorCounts).length, 2, 'earlier step 4 must not be skipped when step 5 carries errText');
  } finally {
    dirs.cleanup();
  }
});

test('exit_plan_mode Execution License overwrite works across modes and research-cluster silence while skipping trivial & explicit-delegation plans', () => {
  const dirs = makeTempDirs('fleet-plan-lic-');
  const researchRepo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-research-repo-')));
  const opts = makeHookOpts(dirs);

  try {
    execFileSync('git', ['-C', researchRepo, 'init', '-b', 'main'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const repoKey = fs.realpathSync.native(path.join(researchRepo, '.git')).replace(/\\/g, '/').toLowerCase();
    fs.writeFileSync(
      path.join(dirs.stateDir, 'git-workflow-policy.json'),
      JSON.stringify({
        schema: 1,
        defaultMode: 'observe',
        projects: { [repoKey]: { mode: 'observe', profile: 'research-cluster', displayRoot: researchRepo } },
      })
    );
    fs.writeFileSync(dirs.prefsFile, JSON.stringify({ opusGateMode: 'semi', opusGateModel: 'opus' }));

    assert.equal(buildPlanDelegationOverwrite('Run npm test and report.'), null);
    assert.equal(buildPlanDelegationOverwrite('# Plan\n1. Delegate smoke loop to `runner` via `invoke_subagent`.'), null);

    // P1-1: Research bare words (DataLoader worker, reward verifier, eval runner) MUST NOT skip Execution license
    const researchBarePlan =
      '# RL Reward & Eval Plan\n' +
      '1. Update train/dataloader.py DataLoader worker batch size.\n' +
      '2. Adjust eval/verifier.py reward verifier threshold.\n' +
      '3. Run scripts/eval_runner.py eval runner on baseline checkpoint.\n' +
      '4. Compare scores in docs/report.md.';
    const bareRes = buildPlanDelegationOverwrite(researchBarePlan);
    assert.match(bareRes?.plan || '', /Execution license:/);

    const smokePlan = '1. Modify smoke_w2.py\n2. ssh ascend64-0 docker exec levi-npu python smoke_w2.py\n3. Report green command.';
    const resResearch = evaluateHookEvent(
      { hookEventName: 'PreToolUse', conversationId: 'conv_res_plan_1', cwd: researchRepo, toolCall: { name: 'exit_plan_mode', args: { plan: smokePlan } } },
      opts
    );
    assert.equal(resResearch.decision, 'allow');
    assert.match(resResearch.overwrite?.plan || '', /Execution license:/);
    assert.match(resResearch.overwrite?.plan || '', /Offload hint:/);
    assert.equal(fs.existsSync(path.join(dirs.proposalsDir, 'conv_res_plan_1.json')), false, 'research-cluster stays silent on Opus proposals');

    // P1-4: opusGateMode: 'off' keeps maga-fleet Execution license active when installed (zero Opus proposals), and stays silent when absent
    fs.writeFileSync(dirs.prefsFile, JSON.stringify({ opusGateMode: 'off', opusGateModel: 'opus' }));
    const offWithFleet = evaluateHookEvent(
      { hookEventName: 'PreToolUse', conversationId: 'conv_off_plan_2', cwd: researchRepo, toolCall: { name: 'exit_plan_mode', args: { plan: smokePlan } } },
      opts
    );
    assert.equal(offWithFleet.decision, 'allow');
    assert.match(offWithFleet.overwrite?.plan || '', /Execution license:/);
    assert.equal(fs.existsSync(path.join(dirs.proposalsDir, 'conv_off_plan_2.json')), false);

    assert.deepEqual(
      evaluateHookEvent(
        { hookEventName: 'PreToolUse', conversationId: 'conv_off_plan_no_fleet_3', cwd: researchRepo, toolCall: { name: 'exit_plan_mode', args: { plan: smokePlan } } },
        { ...opts, pluginsDir: dirs.pluginsDir }
      ),
      { decision: 'allow' }
    );
  } finally {
    fs.rmSync(researchRepo, { recursive: true, force: true });
    dirs.cleanup();
  }
});

test('PreToolUse(run_command) Subagent Cluster Guard asks on destructive/job-control remote SSH while allowing parent & safe remote smoke', () => {
  const dirs = makeTempDirs('fleet-cluster-guard-');
  const opts = makeHookOpts(dirs);
  fs.writeFileSync(dirs.prefsFile, JSON.stringify({ opusGateMode: 'semi', opusGateModel: 'opus' }));

  try {
    assert.equal(checkSubagentClusterGuard('read_file', { Path: '/tmp/a' }), null);

    for (const cmd of [
      "ssh ascend64-0 'pkill -f native_caption_alignment'",
      "ssh -o ConnectTimeout=10 host 'rm -rf /mnt/shared/exp1'",
      "ssh host 'rm -r -f /mnt/shared/x'",
      "ssh host 'rm --recursive --force /mnt/shared/x'",
      "ssh host 'rm -rf /tmp/../mnt/shared/x'",
      "ssh host 'find /mnt/shared -delete'",
      "ssh host 'docker compose down'",
      "ssh host 'docker container rm c1'",
      "ssh host 'kubectl delete pod p1'",
      "ssh host 'docker restart levi-npu'",
      "ssh host 'shutdown now'",
      "timeout 120 ssh h 'pkill -f train'",
      "timeout -s KILL -k 5 60s ssh h 'rm -rf /mnt/shared/x'",
      "setsid -f stdbuf -oL nice -n 10 ssh h 'killall worker'",
      "ssh h 'pgrep python | xargs kill -9'",
      "ssh h \"pgrep python | xargs -I {} sh -c 'kill -9 {}'\"",
      "ssh ascend64-0 <<'EOF'\nexport X=1\npkill -f train\nEOF",
      'ssh h <<< "pkill -f train"',
    ]) {
      const guarded = evaluateHookEvent(
        {
          hookEventName: 'PreToolUse',
          conversationId: 'conv_child_guard_1',
          isSubagent: true,
          toolCall: { name: 'run_command', args: { CommandLine: cmd } },
        },
        opts
      );
      assert.equal(guarded.decision, 'ask', `expected ask for subagent cmd: ${cmd}`);
      assert.match(guarded.reason, /Cluster Guard/);
    }

    // P1-4: Subagent cluster guard remains active even when opusGateMode is globally 'off'
    fs.writeFileSync(dirs.prefsFile, JSON.stringify({ opusGateMode: 'off', opusGateModel: 'opus' }));
    assert.equal(
      evaluateHookEvent(
        {
          hookEventName: 'PreToolUse',
          conversationId: 'conv_child_off_guard',
          isSubagent: true,
          toolCall: { name: 'run_command', args: { CommandLine: "ssh host 'pkill -f train'" } },
        },
        opts
      ).decision,
      'ask'
    );
    fs.writeFileSync(dirs.prefsFile, JSON.stringify({ opusGateMode: 'semi', opusGateModel: 'opus' }));

    for (const safeCmd of [
      "ssh -o ConnectTimeout=15 ascend64-0 'export CUDA_VISIBLE_DEVICES=-1; ls -la /tmp'",
      "ssh -o ConnectTimeout=15 ascend64-0 'docker exec -i levi-npu python scripts/train/smoke.py --cpu'",
      'ssh h "grep -n kill log"',
      'task-launch -- python worker.py',
      "ssh h 'rm -rf /tmp/verify_anyres_8bvit'",
      "ssh h 'kill -0 12345'",
      "timeout 120 ssh h 'docker exec c python smoke.py'",
      "ssh h <<'EOF'\npython smoke.py\nEOF",
      "cat <<'EOF'\nssh h pkill -f train\nEOF",
      "ssh h \"grep '<<< kill' log\"",
    ]) {
      assert.deepEqual(
        evaluateHookEvent(
          {
            hookEventName: 'PreToolUse',
            conversationId: 'conv_child_safe_2',
            parentConversationId: 'conv_parent_0',
            toolCall: { name: 'run_command', args: { CommandLine: safeCmd } },
          },
          opts
        ),
        { decision: 'allow' },
        `unexpected guard prompt for safe subagent cmd: ${safeCmd}`
      );
    }

    assert.deepEqual(
      evaluateHookEvent(
        {
          hookEventName: 'PreToolUse',
          conversationId: 'conv_parent_0',
          toolCall: { name: 'run_command', args: { CommandLine: "ssh ascend64-0 'pkill -f train'" } },
        },
        opts
      ),
      { decision: 'allow' },
      'parent session must not be double-prompted by child cluster guard'
    );
  } finally {
    dirs.cleanup();
  }
});

test('Repo review policy extends fleet licensing, launcher grouping and remote hazard checks', (t) => {
  const dirs = makeTempDirs('fleet-repo-policy-');
  t.after(dirs.cleanup);
  execFileSync('git', ['init', '-q', dirs.root]);
  fs.mkdirSync(path.join(dirs.root, '.agents'));
  fs.writeFileSync(path.join(dirs.root, '.agents', 'review-gate.json'), JSON.stringify({
    longRunningPatterns: ['\\btask-launch\\b', '[invalid'],
    hazardBins: ['job-admin'],
  }));
  const repoPolicy = loadReviewGateConfig(dirs.root);
  const plan = 'Use task-launch to check the package.';
  assert.equal(buildPlanDelegationOverwrite(plan), null);
  assert.match(buildPlanDelegationOverwrite(plan, 0, repoPolicy).plan, /Execution license/);
  assert.equal(extractCmdFamily('task-launch --pool workers -- python worker.py', 0, repoPolicy), 'launcher:python:worker.py');
  fs.writeFileSync(dirs.prefsFile, JSON.stringify({ opusGateMode: 'off' }));
  const evaluate = (command, isSubagent) => evaluateHookEvent({
    hookEventName: 'PreToolUse', conversationId: 'conv_repo_policy', cwd: dirs.root, isSubagent,
    toolCall: isSubagent ? { name: 'run_command', args: { CommandLine: command } }
      : { name: 'exit_plan_mode', args: { plan: command } },
  }, makeHookOpts(dirs));
  assert.match(evaluate(plan, false).overwrite.plan, /Execution license/);
  assert.equal(evaluate("ssh host 'job-admin cancel 123'", true).decision, 'ask');
  assert.equal(evaluate("ssh host 'job-admin cancel 123; sleep 130'", true).decision, 'deny');
  assert.equal(evaluate("ssh host 'job-status 123'", true).decision, 'allow');
});

test('Unwrapped SSH/Docker command families preserve remote read-only patrols and detect cross-signature episode & edit-run-fail loops', () => {
  assert.equal(
    extractCmdFamily('ssh -o ConnectTimeout=15 ascend64-0 "export CUDA_VISIBLE_DEVICES=-1; docker exec -w /tmp -i levi-npu bash -c \'.venv-npu/bin/python smoke.py\'"'),
    'ssh:docker:python:smoke.py'
  );
  assert.equal(
    extractCmdFamily('cd /wt && python3 -m py_compile a.py && scp a.py h:/tmp/ && ssh h \'export X=1; docker exec -i c bash -c ".venv/bin/python -u scripts/smoke.py --cpu"\''),
    'ssh:docker:python:smoke.py'
  );
  assert.equal(extractCmdFamily("ssh -o ConnectTimeout=15 ascend64-0 'export CUDA_VISIBLE_DEVICES=-1; ls -la /tmp'"), 'ssh:ls');
  assert.equal(extractCmdFamily("ssh ascend64-0 'npu-smi info'"), 'ssh:npu-smi');
  assert.equal(extractCmdFamily("timeout -k 5 120 ssh h 'docker exec c python smoke.py'"), 'ssh:docker:python:smoke.py');
  assert.equal(extractCmdFamily('stdbuf -oL nice -n 5 python train.py'), 'python:train.py');
  assert.equal(isBenignReadOnlyCommand("ssh ascend64-0 'export CUDA_VISIBLE_DEVICES=-1; npu-smi info'"), true);
  assert.equal(isBenignReadOnlyCommand("ssh ascend64-0 'ls -la | head -n 5'"), true);
  assert.equal(isBenignReadOnlyCommand("ssh ascend64-0 'docker exec levi-npu python smoke.py'"), false);

  const dirs = makeTempDirs('fleet-episode-');
  const researchRepo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-ep-repo-')));
  const cid = 'conv_ep_research_1';
  const opts = makeHookOpts(dirs, { now: 1_000_000 });

  try {
    execFileSync('git', ['-C', researchRepo, 'init', '-b', 'main'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const repoKey = fs.realpathSync.native(path.join(researchRepo, '.git')).replace(/\\/g, '/').toLowerCase();
    fs.writeFileSync(
      path.join(dirs.stateDir, 'git-workflow-policy.json'),
      JSON.stringify({
        schema: 1,
        defaultMode: 'observe',
        projects: { [repoKey]: { mode: 'observe', profile: 'research-cluster', displayRoot: researchRepo } },
      })
    );
    fs.writeFileSync(dirs.prefsFile, JSON.stringify({ opusGateMode: 'auto', opusGateModel: 'opus' }));

    const smokeCmd = "ssh -o ConnectTimeout=15 ascend64-0 'export CUDA_VISIBLE_DEVICES=-1; docker exec -i levi-npu python smoke.py --cpu'";
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, cwd: researchRepo, toolCall: { name: 'run_command', args: { CommandLine: smokeCmd } }, error: 'the input device is not a TTY' }, opts);
    // Remote SSH read-only patrol AND local/remote helper scripts (parse_log.py) MUST NOT reset ssh:docker:python:smoke.py
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, cwd: researchRepo, toolCall: { name: 'run_command', args: { CommandLine: "ssh ascend64-0 'npu-smi info'" } }, error: '' }, opts);
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, cwd: researchRepo, toolCall: { name: 'run_command', args: { CommandLine: 'python parse_log.py' } }, error: '' }, opts);
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, cwd: researchRepo, toolCall: { name: 'run_command', args: { CommandLine: "ssh ascend64-0 'python parse_log.py'" } }, error: '' }, opts);
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, cwd: researchRepo, toolCall: { name: 'run_command', args: { CommandLine: smokeCmd } }, error: 'RuntimeError: torch_npu is_bf16_supported' }, opts);
    assert.deepEqual(evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, cwd: researchRepo }, opts), {});

    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, cwd: researchRepo, toolCall: { name: 'run_command', args: { CommandLine: smokeCmd } }, error: 'aclInit failed error code 107001' }, opts);
    const rung1 = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, cwd: researchRepo }, opts);
    assert.match(rung1.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Escalation · Rung 1\].*ssh:docker:python:smoke\.py.*runner.*IS executing the plan/);
    assert.equal(fs.existsSync(path.join(dirs.proposalsDir, `${cid}.json`)), false, 'research-cluster silent repo never writes Boost proposals');

    // Edit(X) -> run -> fail loop across 3 iterations in another conversation triggers edit_loop Rung 1
    const cidEdit = 'conv_edit_loop_2';
    const smokeFile = path.join(researchRepo, 'scripts', 'smoke.py');
    for (let i = 1; i <= 3; i += 1) {
      evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cidEdit, cwd: researchRepo, toolCall: { name: 'edit_file', args: { Path: smokeFile } } }, opts);
      evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cidEdit, cwd: researchRepo, toolCall: { name: 'run_command', args: { CommandLine: 'cat scripts/smoke.py' } }, error: '' }, opts);
      evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cidEdit, cwd: researchRepo, toolCall: { name: 'run_command', args: { CommandLine: `python scripts/smoke.py --try ${i}` } }, error: `ERR_TRY_${i}` }, opts);
    }
    const editRung1 = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cidEdit, cwd: researchRepo }, opts);
    assert.match(editRung1.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Escalation · Rung 1\] Iterative edit-run-fail loop \(3x.*smoke\.py/);

    // Passing smoke resets episode cleanly
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cidEdit, cwd: researchRepo, toolCall: { name: 'run_command', args: { CommandLine: 'python scripts/smoke.py --try 4' } }, error: '' }, opts);
    const savedEdit = JSON.parse(fs.readFileSync(path.join(dirs.pluginDataDir, `${cidEdit}.json`), 'utf8'));
    assert.equal(savedEdit.escalation.editRunFail.count, 0);

    // Edit(X) -> py_compile (ok) -> scp (ok) -> ssh(fail) x3 preserves editRunFail across scp until ssh succeeds
    const cidScpEdit = 'conv_edit_scp_loop_3';
    for (let i = 1; i <= 3; i += 1) {
      evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cidScpEdit, cwd: researchRepo, toolCall: { name: 'edit_file', args: { Path: smokeFile } } }, opts);
      evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cidScpEdit, cwd: researchRepo, toolCall: { name: 'run_command', args: { CommandLine: 'python3 -m py_compile scripts/smoke.py' } }, error: '' }, opts);
      evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cidScpEdit, cwd: researchRepo, toolCall: { name: 'run_command', args: { CommandLine: 'scp scripts/smoke.py h:/tmp/' } }, error: '' }, opts);
      evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cidScpEdit, cwd: researchRepo, toolCall: { name: 'run_command', args: { CommandLine: "ssh h 'docker exec c python smoke.py'" } }, error: `ERR_SCP_${i}` }, opts);
    }
    const savedBeforeHint = JSON.parse(fs.readFileSync(path.join(dirs.pluginDataDir, `${cidScpEdit}.json`), 'utf8'));
    assert.equal(savedBeforeHint.escalation.editRunFail.count, 3);
    assert.equal(savedBeforeHint.escalation.pendingHintKind, 'edit_loop');
    const scpRung1 = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cidScpEdit, cwd: researchRepo }, opts);
    assert.match(scpRung1.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Escalation · Rung 1\] Iterative edit-run-fail loop \(3x.*smoke\.py/);

    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cidScpEdit, cwd: researchRepo, toolCall: { name: 'run_command', args: { CommandLine: "ssh h 'docker exec c python smoke.py'" } }, error: '' }, opts);
    const savedAfterPass = JSON.parse(fs.readFileSync(path.join(dirs.pluginDataDir, `${cidScpEdit}.json`), 'utf8'));
    assert.equal(savedAfterPass.escalation.editRunFail.count, 0);
  } finally {
    fs.rmSync(researchRepo, { recursive: true, force: true });
    dirs.cleanup();
  }
});

test('PreInvocation single-channel nudges handle cache_read_tokens+input_tokens (200k/300k), mode-aware 6/8 read spin, stable tail epoch, Rung-1 mutex & PostToolUse stepIdx dedup', () => {
  const dirs = makeTempDirs('fleet-nudges-');
  const transcriptPath = path.join(dirs.root, 'transcript.jsonl');
  const appendJsonl = (obj) => fs.appendFileSync(transcriptPath, `${JSON.stringify(obj)}\n`, 'utf8');
  const opts = makeHookOpts(dirs, { transcriptPath });

  try {
    fs.writeFileSync(dirs.prefsFile, JSON.stringify({ opusGateMode: 'semi', opusGateCheckpoints: { debug: true } }));

    // 1. User boundary requires >=6 explore steps (quiet at 4-5), fires Exploration copy once at 6; enter_plan_mode triggers Plan Exploration at 5
    const cidPlan = 'conv_nudge_plan_1';
    appendJsonl({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Investigate main branch config' });
    for (let s = 1; s <= 5; s += 1) {
      appendJsonl({ step_index: s * 2 - 1, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 5000, cache_read_tokens: 20000, tool_calls: [{ name: 'read_file', args: { Path: `/repo/f${s}.py` } }] });
      appendJsonl({ step_index: s * 2, type: 'GENERIC', status: 'DONE', content: 'ok' });
      if (s === 4 || s === 5) {
        assert.deepEqual(
          evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cidPlan, transcriptPath }, opts),
          {},
          `USER_INPUT boundary must not nag prematurely at ${s} explore steps`
        );
      }
    }
    appendJsonl({ step_index: 11, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 5000, cache_read_tokens: 20000, tool_calls: [{ name: 'read_file', args: { Path: '/repo/f6.py' } }] });
    appendJsonl({ step_index: 12, type: 'GENERIC', status: 'DONE', content: 'ok' });
    const userNudge = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cidPlan, transcriptPath }, opts);
    const userNudgeMsg = userNudge.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(userNudgeMsg, /\[MAGA Fleet · Exploration\] 6 consecutive inline read\/search\/command steps without delegation\./);
    assert.match(userNudgeMsg, /`scout`.*`runner`/);
    assert.doesNotMatch(userNudgeMsg, /exit_plan_mode/);
    assert.deepEqual(evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cidPlan, transcriptPath }, opts), {}, 'same epoch fires only once');

    // enter_plan_mode boundary consolidates into unified Exploration nudge at 5 steps once per epoch
    const tpEnterPlan = path.join(dirs.root, 'enter-plan-transcript.jsonl');
    const appendEnterPlan = (obj) => fs.appendFileSync(tpEnterPlan, `${JSON.stringify(obj)}\n`, 'utf8');
    appendEnterPlan({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Plan feature' });
    appendEnterPlan({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'enter_plan_mode', args: {} }] });
    for (let s = 1; s <= 5; s += 1) {
      appendEnterPlan({ step_index: s * 2, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', args: { Path: `/repo/p${s}.mjs` } }] });
      appendEnterPlan({ step_index: s * 2 + 1, type: 'GENERIC', status: 'DONE', content: 'ok' });
    }
    const enterPlanNudge = evaluateHookEvent(
      { hookEventName: 'PreInvocation', conversationId: 'conv_enter_plan_5', transcriptPath: tpEnterPlan },
      makeHookOpts(dirs, { transcriptPath: tpEnterPlan })
    );
    const enterPlanMsg = enterPlanNudge.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(enterPlanMsg, /\[MAGA Fleet · Exploration\] 5 consecutive inline read\/search\/command steps/);
    assert.match(enterPlanMsg, /`scout`.*`worker`.*`runner`/);
    assert.doesNotMatch(enterPlanMsg, /Plan Exploration/);
    assert.deepEqual(
      evaluateHookEvent(
        { hookEventName: 'PreInvocation', conversationId: 'conv_enter_plan_5', transcriptPath: tpEnterPlan },
        makeHookOpts(dirs, { transcriptPath: tpEnterPlan })
      ),
      {},
      'enter_plan_mode epoch fires only once'
    );

    // Bug A regression: missing step_index across a growing >512KB sliding transcript tail must NOT re-trigger
    const tpTail = path.join(dirs.root, 'sliding-tail-transcript.jsonl');
    const padBlob = 'x'.repeat(2048);
    const tailChunks = [];
    for (let i = 0; i < 270; i += 1) {
      tailChunks.push(JSON.stringify({ type: 'GENERIC', status: 'DONE', content: `old-${i}-${padBlob}` }));
    }
    tailChunks.push(JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-07T03:00:00Z', content: 'Investigate sliding tail' }));
    for (let s = 1; s <= 6; s += 1) {
      tailChunks.push(JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: `2026-12-07T03:00:0${s}Z`, tool_calls: [{ name: 'read_file', args: { Path: `/repo/t${s}.mjs` } }] }));
      tailChunks.push(JSON.stringify({ type: 'GENERIC', content: `ok-${s}` }));
    }
    fs.writeFileSync(tpTail, `${tailChunks.join('\n')}\n`, 'utf8');
    const cidTail = 'conv_sliding_tail_no_step_idx';
    const optsTail = makeHookOpts(dirs, { transcriptPath: tpTail });
    const tailFirst = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cidTail, transcriptPath: tpTail }, optsTail);
    assert.match(tailFirst.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Fleet · Exploration\] 6 consecutive/);
    const savedTailConv = JSON.parse(fs.readFileSync(path.join(dirs.pluginDataDir, `${cidTail}.json`), 'utf8'));
    assert.equal(typeof savedTailConv.fleetNudges?.plannerScoutEpoch, 'string');
    assert.equal(ensureFleetNudgeState({ fleetNudges: { plannerScoutEpoch: savedTailConv.fleetNudges.plannerScoutEpoch } }).plannerScoutEpoch, savedTailConv.fleetNudges.plannerScoutEpoch);

    // Grow file so tail-512KB slice shifts array index `i` of the SAME USER_INPUT row
    for (let s = 7; s <= 12; s += 1) {
      fs.appendFileSync(
        tpTail,
        [
          JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: `2026-12-07T03:01:0${s - 7}Z`, tool_calls: [{ name: 'read_file', args: { Path: `/repo/t${s}.mjs` } }] }),
          JSON.stringify({ type: 'GENERIC', content: `extra-${s}-${padBlob}` }),
        ].join('\n') + '\n',
        'utf8'
      );
    }
    assert.deepEqual(
      evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cidTail, transcriptPath: tpTail }, optsTail),
      {},
      'sliding 512KB tail without step_index must keep deterministic epoch key and not re-trigger'
    );

    // New USER_INPUT without step_index starts a fresh epoch, and boundaryKind='start' requires >=6 steps
    fs.appendFileSync(tpTail, `${JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-07T03:05:00Z', content: 'Investigate sliding tail' })}\n`, 'utf8');
    for (let s = 1; s <= 6; s += 1) {
      fs.appendFileSync(tpTail, `${JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: `/repo/n${s}.mjs` } }] })}\n`, 'utf8');
    }
    assert.match(
      evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cidTail, transcriptPath: tpTail }, optsTail).injectSteps?.[0]?.systemMessage?.systemMessage || '',
      /\[MAGA Fleet · Exploration\] 6 consecutive/
    );

    const tpStart = path.join(dirs.root, 'start-only-transcript.jsonl');
    for (let s = 1; s <= 5; s += 1) {
      fs.appendFileSync(tpStart, `${JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: `/repo/s${s}.mjs` } }] })}\n`, 'utf8');
    }
    assert.equal(evaluateFleetPreInvocationNudge({}, tpStart), null, 'start boundary stays quiet at 5 explore steps');
    fs.appendFileSync(tpStart, `${JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: '/repo/s6.mjs' } }] })}\n`, 'utf8');
    const convStart = {};
    assert.match(evaluateFleetPreInvocationNudge(convStart, tpStart)?.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Fleet · Exploration\] 6 consecutive/);
    assert.equal(evaluateFleetPreInvocationNudge(convStart, tpStart), null);

    // 2. Context 200k / 300k bands + Rung-1 mutual exclusion
    const tpCtx = path.join(dirs.root, 'ctx-transcript.jsonl');
    const appendCtx = (obj) => fs.appendFileSync(tpCtx, `${JSON.stringify(obj)}\n`, 'utf8');
    const cidCtx = 'conv_nudge_ctx_2';
    appendCtx({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Continue' });
    appendCtx({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'edit_file', args: { Path: '/repo/a.py' } }] });
    appendCtx({ step_index: 2, type: 'GENERIC', status: 'DONE', content: 'Edited' });
    for (let i = 0; i < 6; i += 1) {
      appendCtx({
        step_index: 3 + i * 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        input_tokens: 8000,
        cache_read_tokens: 210000,
        tool_calls: [{ name: 'run_command', args: { CommandLine: JSON.stringify('node check.mjs') } }],
      });
      appendCtx({ step_index: 4 + i * 2, type: 'GENERIC', status: 'DONE', content: i < 3 ? 'Command exited with code 1.\n\nCommand output:\nERR_SAME: boom' : 'Command exited with code 0.\n\nCommand output:\nok' });
    }
    // Note step 4..8 had 3x failure on check.mjs BEFORE later exit 0 cleared? Let's test explicit Rung-1 + 218k mutex separately:
    const tpMutex = path.join(dirs.root, 'mutex-transcript.jsonl');
    const appendMutex = (obj) => fs.appendFileSync(tpMutex, `${JSON.stringify(obj)}\n`, 'utf8');
    appendMutex({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Fix' });
    appendMutex({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'edit_file', args: { Path: '/repo/a.py' } }] });
    appendMutex({ step_index: 2, type: 'GENERIC', status: 'DONE', content: 'ok' });
    for (let i = 0; i < 6; i += 1) {
      appendMutex({
        step_index: 3 + i * 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        input_tokens: 8000,
        cache_read_tokens: 210000,
        tool_calls: [{ name: 'run_command', args: { CommandLine: JSON.stringify('python run.py') } }],
      });
      appendMutex({
        step_index: 4 + i * 2,
        type: 'GENERIC',
        status: 'DONE',
        content: i >= 3 ? 'Command exited with code 1.\n\nCommand output:\nERR_MUTEX: boom' : 'Command exited with code 0.\n\nCommand output:\nlog',
      });
    }
    const r1First = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cidCtx, transcriptPath: tpMutex }, { ...opts, transcriptPath: tpMutex });
    assert.equal(r1First.injectSteps?.length, 1, 'must inject single channel only');
    assert.match(r1First.injectSteps[0].systemMessage.systemMessage, /\[MAGA Escalation · Rung 1\]/);
    const ctxAfterRung1 = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cidCtx, transcriptPath: tpMutex }, { ...opts, transcriptPath: tpMutex });
    assert.match(ctxAfterRung1.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Fleet · Context 218k\]/);
    assert.deepEqual(evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cidCtx, transcriptPath: tpMutex }, { ...opts, transcriptPath: tpMutex }), {}, '200k band fires only once');

    // Exceeding 300k triggers 300k band once
    appendMutex({ step_index: 20, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 12000, cache_read_tokens: 320000, tool_calls: [{ name: 'read_file', args: { Path: '/repo/big.log' } }] });
    appendMutex({ step_index: 21, type: 'GENERIC', status: 'DONE', content: 'ok' });
    const ctx300 = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cidCtx, transcriptPath: tpMutex }, { ...opts, transcriptPath: tpMutex });
    assert.match(ctx300.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Fleet · Context 332k\]/);

    // Subagent skips parent 200k/300k/read-spin nudges; receives dedicated one-shot >=320k wrap-up nudge only
    assert.deepEqual(
      evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: 'conv_child_nudge_quiet', isSubagent: true, transcriptPath: tpStart }, opts),
      {},
      'subagent must skip parent read-spin nudges'
    );
    const child320 = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: 'conv_child_nudge', isSubagent: true, transcriptPath: tpMutex }, opts);
    assert.match(child320.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Fleet · Subagent Context 332k\]/);
    assert.deepEqual(
      evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: 'conv_child_nudge', isSubagent: true, transcriptPath: tpMutex }, opts),
      {},
      'child 320k soft wrap-up nudge must fire only once'
    );
    assert.equal(evaluateFleetPreInvocationNudge({}, ''), null);

    // 3. PostToolUse(run_command) with non-empty errText skips double-counting if transcript already synced same stepIdx
    const tpDedup = path.join(dirs.root, 'dedup-transcript.jsonl');
    fs.writeFileSync(
      tpDedup,
      [
        JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: JSON.stringify('node check.mjs') } }] }),
        JSON.stringify({ step_index: 4, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 1.\n\nCommand output:\nERR_ONCE: failed' }),
      ].join('\n') + '\n',
      'utf8'
    );
    const cidDedup = 'conv_err_dedup_3';
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidDedup,
        stepIdx: 4,
        transcriptPath: tpDedup,
        toolCall: { name: 'run_command', args: { CommandLine: 'node check.mjs' } },
        error: 'ERR_ONCE: failed',
      },
      { ...opts, transcriptPath: tpDedup }
    );
    const savedDedup = JSON.parse(fs.readFileSync(path.join(dirs.pluginDataDir, `${cidDedup}.json`), 'utf8'));
    assert.equal(savedDedup.consecutiveErrors, 1, 'must not double-count step 4 already synced from transcript');

    // 4. P2-2 / Round-2 P2: Background command timeout SYSTEM_MESSAGE uses episodeOnly for <=300s (no Rung 2/errorCounts) and ignores >300s long jobs
    const tpTimeout = path.join(dirs.root, 'timeout-transcript.jsonl');
    const timeoutLines = [];
    for (let i = 1; i <= 3; i += 1) {
      timeoutLines.push(
        JSON.stringify({
          step_index: 10 + i,
          type: 'SYSTEM_MESSAGE',
          content: `<SYSTEM_MESSAGE>\nBackground command is still running after 300s: ssh h 'docker exec c python smoke.py'\n</SYSTEM_MESSAGE>`,
        })
      );
    }
    fs.writeFileSync(tpTimeout, `${timeoutLines.join('\n')}\n`, 'utf8');
    const convTimeout = { consecutiveErrors: 0, lastErrorSig: '' };
    const tSync = syncEscalationFromTranscript(convTimeout, tpTimeout);
    assert.equal(tSync.processed, 3);
    assert.equal(tSync.rung2Events.length, 0);
    assert.equal(convTimeout.consecutiveErrors, 0);
    assert.deepEqual(convTimeout.escalation.errorCounts, {});
    assert.equal(convTimeout.escalation.familyEpisodes['ssh:docker:python:smoke.py']?.count, 3);
    assert.equal(convTimeout.escalation.pendingHintKind, 'episode');

    // Even 5x 300s timeouts never trigger Rung 2, and >300s (600s) long job advances cursor without counting as failure
    for (let i = 4; i <= 5; i += 1) {
      fs.appendFileSync(
        tpTimeout,
        JSON.stringify({
          step_index: 10 + i,
          type: 'SYSTEM_MESSAGE',
          content: `<SYSTEM_MESSAGE>\nBackground command is still running after 300s: ssh h 'docker exec c python smoke.py'\n</SYSTEM_MESSAGE>`,
        }) + '\n',
        'utf8'
      );
    }
    fs.appendFileSync(
      tpTimeout,
      JSON.stringify({
        step_index: 20,
        type: 'SYSTEM_MESSAGE',
        content: `<SYSTEM_MESSAGE>\nBackground command is still running after 600s: ssh h 'docker exec c python smoke.py'\n</SYSTEM_MESSAGE>`,
      }) + '\n',
      'utf8'
    );
    const tSync2 = syncEscalationFromTranscript(convTimeout, tpTimeout);
    assert.equal(tSync2.processed, 2, 'only the 2 new <=300s timeouts count; 600s job must be ignored');
    assert.equal(tSync2.rung2Events.length, 0);
    assert.equal(convTimeout.escalation.lastTranscriptStepIdx, 20);
    assert.equal(convTimeout.escalation.familyEpisodes['ssh:docker:python:smoke.py']?.count, 5);
    assert.equal(convTimeout.consecutiveErrors, 0);
    assert.deepEqual(convTimeout.escalation.errorCounts, {});
  } finally {
    dirs.cleanup();
  }
});

test('PreToolUse(run_command) Subagent Bounded Wait Guard blocks >120s sleep/polling loops while allowing builds & daemon waits', () => {
  const dirs = makeTempDirs('fleet-wait-guard-');
  const opts = makeHookOpts(dirs);

  try {
    assert.equal(checkSubagentRunCommandWaitGuard('read_file', { Path: '/tmp/a', NotificationTimeoutSeconds: 600 }), null);
    assert.equal(
      checkSubagentRunCommandWaitGuard('run_command', {
        CommandLine: 'while true; do sleep 30; done',
        NotificationTimeoutSeconds: 600,
        IsDaemon: true,
      }),
      null
    );
    assert.equal(
      checkSubagentRunCommandWaitGuard('run_command', {
        CommandLine: 'sleep 200',
        IsDaemon: 'true',
      }),
      null
    );

    // Long NotificationTimeoutSeconds WITHOUT sleep/polling loop (e.g., verifier builds/tests) MUST NOT be blocked
    for (const allowedTimeout of [180, 300, 600]) {
      assert.equal(
        checkSubagentRunCommandWaitGuard('run_command', {
          CommandLine: 'npm run build && node --test',
          NotificationTimeoutSeconds: allowedTimeout,
        }),
        null,
        `bare NotificationTimeoutSeconds=${allowedTimeout} without sleep loop must allow`
      );
    }

    const deniedCommands = [
      'ssh gpu "for i in $(seq 1 36); do grep \'step=10/\' train.log && break; sleep 20; done"',
      'ssh gpu "for i in \\$(seq 1 36); do echo done; sleep 20; done"',
      'for i in {1..20}; do sleep 10; done',
      'for i in {1..20..2}; do sleep 15; done',
      'for i in $(seq 0 2 24); do sleep 10; done',
      'for i in 1 2 3 4 5 6 7; do sleep 20; done',
      'for ((i=0; i<20; i++)); do sleep 10; done',
      'while true; do sleep 15; done',
      'while :; do grep -q ok app.log && break; sleep 5; done',
      'while [ 1 ]; do sleep 5; done',
      'until false; do sleep 5; done',
      'sleep 180',
      'sleep 3m',
      'sleep 1h',
      "ssh h <<'EOF'\nfor i in $(seq 1 30); do sleep 10; done\nEOF",
    ];
    for (const cmd of deniedCommands) {
      const res = checkSubagentRunCommandWaitGuard('run_command', {
        CommandLine: cmd,
        NotificationTimeoutSeconds: 90,
      });
      assert.equal(res?.decision, 'deny', `expected deny for subagent wait cmd: ${cmd}`);
      assert.match(res.reason, /Bounded Wait Guard.*long sleep\/polling loop \(>120s\)/);
    }

    const allowedArgsList = [
      { CommandLine: 'for i in 1 2 3; do echo tick; sleep 10; done', NotificationTimeoutSeconds: 90 },
      { CommandLine: 'for i in {1..6}; do sleep 20; done', NotificationTimeoutSeconds: 120 },
      { CommandLine: 'for i in $(seq 1 4); do tail -n 5 train.log; sleep 15; done', NotificationTimeoutSeconds: 90 },
      { CommandLine: 'for x in $ITEMS; do sleep 10; done', NotificationTimeoutSeconds: 90 },
      { CommandLine: 'sleep 120', NotificationTimeoutSeconds: 120 },
      { CommandLine: 'python train.py --sleep 300', NotificationTimeoutSeconds: 90 },
      { CommandLine: 'grep "sleep 200" log.txt', NotificationTimeoutSeconds: 60 },
      { CommandLine: 'echo "sleep 200"', NotificationTimeoutSeconds: 60 },
      { CommandLine: "echo 'for i in {1..20}; do sleep 10; done'", NotificationTimeoutSeconds: 60 },
      { CommandLine: "cat <<'EOF'\nsleep 300\nEOF", NotificationTimeoutSeconds: 60 },
      { CommandLine: 'ssh gpu \'grep "sleep 200" train.log\'', NotificationTimeoutSeconds: 60 },
    ];
    for (const allowedArgs of allowedArgsList) {
      assert.equal(
        checkSubagentRunCommandWaitGuard('run_command', allowedArgs),
        null,
        `unexpected wait guard deny for: ${allowedArgs.CommandLine}`
      );
    }

    for (const gateMode of ['off', 'semi']) {
      fs.writeFileSync(dirs.prefsFile, JSON.stringify({ opusGateMode: gateMode, opusGateModel: 'opus' }), 'utf8');

      assert.deepEqual(
        evaluateHookEvent(
          {
            hookEventName: 'PreToolUse',
            conversationId: `conv_verifier_${gateMode}`,
            isSubagent: true,
            toolCall: { name: 'run_command', args: { CommandLine: 'npm run build && node --test', NotificationTimeoutSeconds: 300 } },
          },
          opts
        ),
        { decision: 'allow' },
        `verifier build with NTS=300 must remain allowed in mode=${gateMode}`
      );

      const denySshLoop = evaluateHookEvent(
        {
          hookEventName: 'PreToolUse',
          conversationId: `conv_child_wait_${gateMode}`,
          parentConversationId: 'conv_parent_wait_0',
          toolCall: {
            name: 'run_command',
            args: {
              CommandLine: 'ssh gpu "for i in $(seq 1 36); do grep \'step=10/\' train.log && break; sleep 20; done"',
              NotificationTimeoutSeconds: 90,
            },
          },
        },
        opts
      );
      assert.equal(denySshLoop.decision, 'deny');
      assert.match(denySshLoop.reason, /long sleep\/polling loop/);

      for (const safeArgs of [
        { CommandLine: 'for i in 1 2 3; do echo tick; sleep 10; done', NotificationTimeoutSeconds: 90 },
        { CommandLine: 'while true; do sleep 30; done', NotificationTimeoutSeconds: 600, IsDaemon: true },
        { CommandLine: 'python train.py --sleep 300', NotificationTimeoutSeconds: 90 },
        { CommandLine: 'grep "sleep 200" log.txt', NotificationTimeoutSeconds: 60 },
      ]) {
        assert.deepEqual(
          evaluateHookEvent(
            {
              hookEventName: 'PreToolUse',
              conversationId: `conv_child_wait_${gateMode}`,
              isSubagent: true,
              toolCall: { name: 'run_command', args: safeArgs },
            },
            opts
          ),
          { decision: 'allow' },
          `expected allow in mode=${gateMode} for ${safeArgs.CommandLine}`
        );
      }
    }

    assert.deepEqual(
      evaluateHookEvent(
        {
          hookEventName: 'PreToolUse',
          conversationId: 'conv_parent_wait_0',
          toolCall: {
            name: 'run_command',
            args: { CommandLine: 'for i in {1..20}; do sleep 10; done', NotificationTimeoutSeconds: 600 },
          },
        },
        opts
      ),
      { decision: 'allow' },
      'parent conversation must not be blocked by subagent Bounded Wait Guard'
    );
  } finally {
    dirs.cleanup();
  }
});
