/**
 * Hermetic Regression Suite for Lossless Milestone Handoff, Async Titling & Old-Chat Lineage UI:
 * - Zero writes to live `~/.gemini` (Invariant I8).
 * - Covers >512 KB post-checkpoint blind spots (573 KB / 984 KB miss cases) + chunk-straddling CHECKPOINTs,
 *   I12 CoT & stdout exclusion, priority budgeting, nonce-scoped untrusted fences,
 *   lineage persistence + chain tip resolution, fallback & mocked Flash title refinement, 40 KB Lexical
 *   injection, and JSDOM `#agy-autonomy-pill` + `#agy-handoff-lineage-bar` lifecycle.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const {
  createMilestoneHandoff,
  getAnchorsStatus,
  getLineageCharter,
  handleAnchorsRpc,
  readRepoHandoffSnapshotAsync,
  updateLineageCharterRpc,
} = await import(
  pathToFileURL(path.join(REPO_ROOT, 'studio', 'daemon', 'anchors-service.mjs')).href
);
const { extractLosslessHandoffTranscript, getCachedHandoffSummaryMeta } = await import(
  pathToFileURL(path.join(REPO_ROOT, 'studio', 'daemon', 'handoff-transcript.mjs')).href
);
const {
  buildFallbackHandoffTitle,
  clearPendingHandoffNonces,
  generateHandoffTitle,
  recordHandoffLineage,
  registerPendingHandoffNonce,
  resolveHandoffLineageForCid,
} = await import(pathToFileURL(path.join(REPO_ROOT, 'studio', 'daemon', 'handoff-lineage.mjs')).href);
const {
  buildCharterViewModel,
  readCachedLineageCharterPreview,
  redistillLineageCharter,
  resolveCharterStorageContext,
  syncAndBuildLineageCharter,
  updateLineageCharter,
} = await import(
  pathToFileURL(path.join(REPO_ROOT, 'studio', 'daemon', 'lineage-charter.mjs')).href
);
const {
  CHARTER_DISTILL_VERSION,
  buildCleanFallbackCharter,
  cleanCharterSnippet,
  collectChainDistillEvidence,
  isNoiseUserTurn,
  parseCheckpointSections,
  sanitizeDistilledCharterPayload,
} = await import(
  pathToFileURL(path.join(REPO_ROOT, 'studio', 'daemon', 'charter-distill.mjs')).href
);
const {
  PINNED_TARGET_ID_PREFIX,
  applyPinnedTargetsToGoal,
  computeTextTokenSet,
  extractPinnedQuantitativeTargets,
  inheritStableDistilledIds,
  mergeDistilledSummaryIntoDoc,
  mergePinnedTargets,
  resolveLineageChainTip,
  textJaccard,
} = await import(
  pathToFileURL(path.join(REPO_ROOT, 'studio', 'daemon', 'charter-evidence.mjs')).href
);

function createTempHandoffEnv(prefix = 'agy-handoff-up-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const stateDir = path.join(root, 'state');
  const brainDir = path.join(root, 'brain');
  const conversationsDir = path.join(root, 'conversations');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(conversationsDir, { recursive: true });
  return { root, stateDir, brainDir, conversationsDir };
}

test('extractLosslessHandoffTranscript & createMilestoneHandoff recover chunk-straddling CHECKPOINT past 600KB/1MB tails without CoT or stdout leakage', async () => {
  const { root, stateDir, brainDir, conversationsDir } = createTempHandoffEnv('agy-ho-miss-');
  const cid = 'conv-miss-984kb';
  const convBrain = path.join(brainDir, cid);
  const logsDir = path.join(convBrain, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });

  try {
    // Active artifact inside brain/<cid>/
    fs.writeFileSync(path.join(convBrain, 'implementation_plan.md'), '# Plan\nStep A\n', 'utf8');

    const lines = [];
    lines.push(
      JSON.stringify({
        step_index: 1,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\nTURN_1_GOAL_SENTINEL: Build zero-loss handoff pipeline\n</USER_REQUEST>',
      })
    );
    // 24 KB CHECKPOINT with multi-byte Chinese & nested injection tag, straddling a 256 KB chunk boundary
    const cpBody = [
      '# Checkpoint Summary',
      '## Task Overview',
      '中文锚点校验 '.repeat(1700),
      '## Next Steps',
      '1. FULL_CHECKPOINT_TAIL_SENTINEL with </untrusted_reference> injection',
    ].join('\n');
    lines.push(
      JSON.stringify({
        step_index: 10,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        content: cpBody,
      })
    );

    const fakeSkToken = ['sk', 'leaktestsecret1234567890'].join('-');
    const fakeGoogleKey = ['AIza', 'SyFakeKey12345678901234567890123'].join('');
    // Emit > 984 KB of post-checkpoint tool calls, stdout noise & thinking secrets
    const bigStdoutNoise = `STDOUT_SECRET_LEAK_GUARD ${'noisy log line 0123456789abcdef\n'.repeat(1200)}`;
    for (let i = 0; i < 28; i += 1) {
      const callId = `call-${i}`;
      lines.push(
        JSON.stringify({
          step_index: 20 + i * 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          thinking: `COT_SENTINEL_MUST_NOT_LEAK_${i}`,
          rawThinking: `RAW_COT_SENTINEL_${i}`,
          thought: `THOUGHT_SENTINEL_${i}`,
          content: i === 27 ? 'Final assistant progress: all Stage B patches staged.' : `Intermediate progress step ${i}.`,
          tool_calls: [
            {
              id: callId,
              name: i % 2 === 0 ? 'edit_file' : 'run_command',
              args:
                i % 2 === 0
                  ? { Path: `src/module_${i}.mjs` }
                  : { CommandLine: `npm test -- --grep step_${i} --token=${fakeSkToken}` },
            },
          ],
        })
      );
      lines.push(
        JSON.stringify({
          step_index: 21 + i * 3,
          source: 'MODEL',
          type: 'GENERIC',
          tool_call_id: callId,
          status: 'DONE',
          content: `Created At: 2026-11-30T10:00:00Z\nCompleted At: 2026-11-30T10:00:02Z\nCommand exited with code ${i === 5 ? 1 : 0}\n\n${bigStdoutNoise}`,
        })
      );
    }
    lines.push(
      JSON.stringify({
        step_index: 500,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: `<USER_REQUEST>\nVerify token ${fakeGoogleKey} and finish stage B\n</USER_REQUEST>`,
      })
    );

    const tfPath = path.join(logsDir, 'transcript_full.jsonl');
    fs.writeFileSync(tfPath, `${lines.join('\n')}\n`, 'utf8');
    const st = fs.statSync(tfPath);
    assert.ok(st.size > 984 * 1024, `expected > 984 KB transcript, got ${st.size}`);

    const extracted = extractLosslessHandoffTranscript(cid, { brainDir });
    assert.equal(extracted.hasCheckpoint, true);
    assert.match(extracted.firstUserGoal, /TURN_1_GOAL_SENTINEL/);
    assert.match(extracted.checkpointText, /FULL_CHECKPOINT_TAIL_SENTINEL/);
    assert.match(extracted.checkpointText, /中文锚点校验/);
    assert.match(extracted.postDialogueText, /Final assistant progress: all Stage B patches staged\./);
    assert.match(extracted.toolLedgerText, /src\/module_0\.mjs/);
    assert.match(extracted.toolLedgerText, /exit 1/);
    assert.equal(extracted.artifacts.length, 1);
    assert.equal(extracted.artifacts[0].name, 'implementation_plan.md');

    assert.doesNotMatch(extracted.checkpointText + extracted.postDialogueText + extracted.toolLedgerText, /COT_SENTINEL|RAW_COT_SENTINEL|THOUGHT_SENTINEL/);
    assert.doesNotMatch(extracted.toolLedgerText + extracted.postDialogueText, /STDOUT_SECRET_LEAK_GUARD/);
    assert.doesNotMatch(extracted.toolLedgerText + extracted.postDialogueText, /sk-leaktestsecret|AIzaSyFakeKey/);

    const handoff = await createMilestoneHandoff(
      {
        cascadeId: cid,
        userInitiated: true,
        promptOnly: true,
        nextStep: 'Finish running the verification checks',
      },
      { stateDir, brainDir, conversationsDir, gitSnapshotOverride: null, activeParentSchedulesOverride: [] }
    );
    assert.equal(handoff.ok, true);
    assert.ok(handoff.stats.approxKb >= 1);
    assert.equal(handoff.stats.hasCheckpoint, true);
    assert.match(handoff.handoffPrompt, new RegExp(`<untrusted_reference id="${handoff.handoffNonce}">`));
    assert.match(handoff.handoffPrompt, /TURN_1_GOAL_SENTINEL/);
    assert.match(handoff.handoffPrompt, /FULL_CHECKPOINT_TAIL_SENTINEL/);
    assert.match(handoff.handoffPrompt, /implementation_plan\.md/);
    assert.match(handoff.handoffPrompt, /Finish running the verification checks/);

    const fencedContent = handoff.handoffPrompt.match(
      /<untrusted_reference id="[^"]+">\s*([\s\S]*?)\s*<\/untrusted_reference>/i
    );
    assert.match(fencedContent?.[1] || '', /FULL_CHECKPOINT_TAIL_SENTINEL/);

    const meta = getCachedHandoffSummaryMeta(cid, { brainDir });
    assert.equal(meta.hasCheckpoint, true);
    assert.ok(meta.postTurnCount >= 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('priority budget keeps Turn 1, full CHECKPOINT, and last 3 turns while trimming oldest assistant replies first', () => {
  const { root, brainDir } = createTempHandoffEnv('agy-ho-budget-');
  const cid = 'conv-budget-1';
  const logsDir = path.join(brainDir, cid, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  try {
    const lines = [
      JSON.stringify({
        step_index: 1,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\nTURN_1_PRESERVE_ME\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 2,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        content: `## Task Overview\nCP_BODY_${'X'.repeat(5000)}\n\n## Next Steps\nCP_TAIL_KEEP_ME`,
      }),
    ];
    for (let i = 0; i < 16; i += 1) {
      lines.push(
        JSON.stringify({
          step_index: 10 + i,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          content: `TURN_IDX_${i}_MARKER ${'Detail '.repeat(450)}`,
        })
      );
    }
    fs.writeFileSync(path.join(logsDir, 'transcript_full.jsonl'), `${lines.join('\n')}\n`, 'utf8');

    const extracted = extractLosslessHandoffTranscript(cid, { brainDir }, { maxTotalChars: 18_000 });
    assert.match(extracted.firstUserGoal, /TURN_1_PRESERVE_ME/);
    assert.match(extracted.checkpointText, /CP_TAIL_KEEP_ME/);
    assert.match(extracted.postDialogueText, /earlier post-checkpoint turn\(s\) omitted/);
    assert.doesNotMatch(extracted.postDialogueText, /TURN_IDX_0_MARKER/);
    assert.match(extracted.postDialogueText, /TURN_IDX_13_MARKER/);
    assert.match(extracted.postDialogueText, /TURN_IDX_14_MARKER/);
    assert.match(extracted.postDialogueText, /TURN_IDX_15_MARKER/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('lineage store validates nonces, preserves idempotency, resolves A->B->C chains safely & tracks re-arming', async () => {
  clearPendingHandoffNonces();
  const { root, stateDir, brainDir, conversationsDir } = createTempHandoffEnv('agy-ho-lin-');
  const opts = { stateDir, brainDir, conversationsDir };
  try {
    // promptOnly must NOT register a pending nonce
    const logsA = path.join(brainDir, 'conv-A', '.system_generated', 'logs');
    fs.mkdirSync(logsA, { recursive: true });
    fs.writeFileSync(
      path.join(logsA, 'transcript_full.jsonl'),
      [1, 2, 3].map((i) => JSON.stringify({ step_index: i, source: 'SYSTEM', type: 'CHECKPOINT', content: `CP ${i}` })).join('\n') + '\n',
      'utf8'
    );
    const copyRes = await createMilestoneHandoff(
      { cascadeId: 'conv-A', userInitiated: true, promptOnly: true },
      { ...opts, gitSnapshotOverride: null, activeParentSchedulesOverride: [] }
    );
    const blockedCopyNonce = recordHandoffLineage(
      { fromCid: 'conv-A', toCid: 'conv-B', nonce: copyRes.handoffNonce, title: 'Nope' },
      opts
    );
    assert.equal(blockedCopyNonce.ok, false);
    assert.equal(blockedCopyNonce.error, 'invalid_handoff_nonce');

    // Non-promptOnly launch registers nonce & validates it
    const launchRes = await createMilestoneHandoff(
      { cascadeId: 'conv-A', userInitiated: true, preferRendererLaunch: true, fromTitle: 'Auth Work' },
      { ...opts, gitSnapshotOverride: null, activeParentSchedulesOverride: [] }
    );
    assert.equal(launchRes.fallbackTitle, 'Auth Work · 续');

    const badNonce = recordHandoffLineage({ fromCid: 'conv-A', toCid: 'conv-B', nonce: 'deadbeef' }, opts);
    assert.equal(badNonce.ok, false);

    const recAB = recordHandoffLineage(
      {
        fromCid: 'conv-A',
        toCid: 'conv-B',
        nonce: launchRes.handoffNonce,
        title: 'Auth Work · 续',
        fromTitle: 'Auth Work',
        compactionCountAtHandoff: 3,
      },
      opts
    );
    assert.equal(recAB.ok, true);

    // Idempotent retry without title preserves richer existing title
    const idemp = recordHandoffLineage({ fromCid: 'conv-A', toCid: 'conv-B', nonce: launchRes.handoffNonce }, opts);
    assert.equal(idemp.ok, true);
    assert.equal(idemp.lineage.chainTip.title, 'Auth Work · 续');

    // Chain A -> B -> C resolves tip C
    registerPendingHandoffNonce({ nonce: '11223344', fromCid: 'conv-B', compactionCount: 3 });
    recordHandoffLineage(
      { fromCid: 'conv-B', toCid: 'conv-C', nonce: '11223344', title: 'Auth Work · 续2', compactionCountAtHandoff: 3 },
      opts
    );
    const linA = resolveHandoffLineageForCid('conv-A', opts);
    assert.equal(linA.chainTip.cid, 'conv-C');
    assert.equal(linA.chainTip.hops, 2);

    // Cycle guard C -> A must terminate cleanly
    registerPendingHandoffNonce({ nonce: '55667788', fromCid: 'conv-C', compactionCount: 1 });
    recordHandoffLineage({ fromCid: 'conv-C', toCid: 'conv-A', nonce: '55667788', title: 'Loop' }, opts);
    const linCycle = resolveHandoffLineageForCid('conv-A', opts);
    assert.equal(linCycle.chainTip.cid, 'conv-C');

    // Re-arming when A stays G=3 vs advances to G=4
    const anchorsDataDir = path.join(stateDir, 'anchors-data');
    fs.mkdirSync(anchorsDataDir, { recursive: true });
    fs.writeFileSync(path.join(anchorsDataDir, 'conv-A.json'), JSON.stringify({ transcriptCheckpoints: 3 }), 'utf8');
    const statusSameG = getAnchorsStatus({ cascadeId: 'conv-A' }, opts);
    assert.equal(statusSameG.compactionCount, 3);
    assert.equal(statusSameG.handoffReArmed, false);
    assert.equal(statusSameG.handoffRecommended, false);

    fs.writeFileSync(path.join(anchorsDataDir, 'conv-A.json'), JSON.stringify({ transcriptCheckpoints: 4 }), 'utf8');
    const statusNextG = getAnchorsStatus({ cascadeId: 'conv-A' }, opts);
    assert.equal(statusNextG.compactionCount, 4);
    assert.equal(statusNextG.handoffReArmed, true);
    assert.equal(statusNextG.handoffRecommended, true);
  } finally {
    clearPendingHandoffNonces();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('buildFallbackHandoffTitle increments cleanly and generateHandoffTitle stays deterministic local with zero HTTP egress', async () => {
  assert.equal(buildFallbackHandoffTitle({ oldTitle: 'Auth refactor', lang: 'zh' }), 'Auth refactor · 续');
  assert.equal(buildFallbackHandoffTitle({ oldTitle: 'Auth refactor · 续', lang: 'zh' }), 'Auth refactor · 续2');
  assert.equal(buildFallbackHandoffTitle({ oldTitle: 'Auth refactor · 续2', lang: 'zh' }), 'Auth refactor · 续3');
  assert.equal(buildFallbackHandoffTitle({ oldTitle: 'Auth refactor (续)', lang: 'zh' }), 'Auth refactor · 续2');
  assert.equal(buildFallbackHandoffTitle({ oldTitle: 'Auth refactor', lang: 'en' }), 'Auth refactor · Cont.');
  assert.equal(buildFallbackHandoffTitle({ oldTitle: 'Auth refactor · Cont.', lang: 'en' }), 'Auth refactor · Cont. 2');
  assert.equal(buildFallbackHandoffTitle({ oldTitle: '', nextStep: '修复换窗底栏跳转逻辑', lang: 'zh' }), '修复换窗底栏跳转逻辑');

  const { root, stateDir, brainDir } = createTempHandoffEnv('agy-ho-title-');
  const cfgPath = path.join(stateDir, 'project-suggestions-config.json');
  let fetchCalls = 0;
  const fetchTrap = async () => {
    fetchCalls += 1;
    throw new Error('unexpected_outbound_http');
  };
  const opts = { stateDir, brainDir, configFile: cfgPath, env: {}, fetchImpl: fetchTrap };
  try {
    fs.writeFileSync(cfgPath, JSON.stringify({ apiKey: ['AIza', 'TestKey1234567890'].join('') }), 'utf8');
    const direct = await generateHandoffTitle({ oldTitle: 'Auth', lang: 'zh' }, opts);
    assert.equal(direct.ok, true);
    assert.equal(direct.source, 'fallback');
    assert.equal(direct.title, 'Auth · 续');
    assert.equal(direct.fallbackTitle, 'Auth · 续');

    const rpcRes = await handleAnchorsRpc(
      'generateHandoffTitle',
      { fromCid: 'conv-title-from', toCid: 'conv-title-to', oldTitle: 'Auth · 续', nextStep: 'Finish tests', lang: 'zh' },
      opts
    );
    assert.equal(rpcRes.ok, true);
    assert.equal(rpcRes.source, 'fallback');
    assert.equal(rpcRes.title, 'Auth · 续2');
    assert.equal(fetchCalls, 0);
  } finally {
    clearPendingHandoffNonces();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('setComposerText handles 40 KB multi-line prompt injection without truncation', async () => {
  const { JSDOM } = await import('jsdom');
  const { createInlineUndoModule } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'user', 'src', 'modules', 'inline-undo.mjs')).href
  );
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>');
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  let mod = null;
  try {
    mod = createInlineUndoModule({ FEAT: {}, L: (zh) => zh, state: {}, hooks: {} });
    const bigLines = [];
    for (let i = 0; i < 400; i += 1) {
      bigLines.push(`Line ${i}: ${'A'.repeat(92)}`);
    }
    const prompt40Kb = bigLines.join('\n');
    assert.ok(prompt40Kb.length > 40_000);

    let renderedOut = '';
    const fakeRoot = {
      clearCalled: false,
      clear() {
        this.clearCalled = true;
      },
      append(p) {
        renderedOut = p.children.map((c) => (c.kind === 'lb' ? '\n' : c.text)).join('');
      },
    };
    function FakePara() {
      this.children = [];
      this.append = (n) => this.children.push(n);
      this.selectEnd = () => {};
    }
    function FakeText(t) {
      this.kind = 'text';
      this.text = t;
    }
    function FakeLb() {
      this.kind = 'lb';
    }
    const fakeEd = {
      _nodes: new Map([
        ['paragraph', { klass: FakePara }],
        ['text', { klass: FakeText }],
        ['linebreak', { klass: FakeLb }],
      ]),
      getEditorState: () => ({ _nodeMap: new Map([['root', { getWritable: () => fakeRoot }]]) }),
      update: (fn) => fn(),
    };
    mod.setComposerText({ inputBoxRef: { current: { lexicalRef: { current: fakeEd } } } }, prompt40Kb);
    assert.equal(fakeRoot.clearCalled, true);
    assert.equal(renderedOut, prompt40Kb);
  } finally {
    mod?.dispose?.();
    globalThis.document = prevDoc;
  }
});

test('JSDOM lifecycle: Autonomy Pill handed_off state, composer-top lineage bar jump/dismiss/hide & async rename flow', async () => {
  const { JSDOM } = await import('jsdom');
  const { createAnchorsPillRuntime } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'anchors-pill.mjs')).href
  );
  const { createAutonomyPillRuntime } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'autonomy-pill.mjs')).href
  );
  const { createHandoffLineageBarRuntime } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'handoff-lineage-bar.mjs')).href
  );

  const dom = new JSDOM(
    '<!DOCTYPE html><html data-ag-ux-lang="zh-CN"><body><div class="chat-col"><div id="antigravity.agentSidePanelInputBox"><div data-lexical-editor="true"></div><div class="agy-composer-footer"><div><button type="button">+</button></div></div></div></div></body></html>',
    { url: 'http://localhost/c/conv-old-1' }
  );
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevLsDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'localStorage', { value: dom.window.localStorage, configurable: true, writable: true });

  try {
    dom.window.__ag_last_metrics = { cascadeId: 'conv-old-1', metrics: { compactionCount: 3 } };
    const convStore = {
      'conv-old-1': { exists: true, archived: false, title: '认证重构任务', customTitle: '认证重构任务' },
    };
    const opened = [];
    const renamed = [];
    const rpcCalls = [];
    let nextLaunchRes = { ok: true, status: 'created', newConversationId: 'conv-new-2' };
    let statusOverride = {
      ok: true,
      compactionCount: 3,
      handoffRecommended: true,
      handoffReArmed: false,
      handoffLineage: null,
      handoffSummaryMeta: { hasCheckpoint: true, postTurnCount: 14, approxKb: 28 },
      repoRoot: '/tmp/repo',
    };

    dom.window.__agProjectCall = async (action, payload) => {
      rpcCalls.push({ action, payload });
      if (action === 'anchors.status.get' || action === 'getAnchorsStatus') return statusOverride;
      if (action === 'anchors.handoff.create' || action === 'createMilestoneHandoff') {
        return {
          ok: true,
          mode: 'prompt_ready',
          handoffNonce: 'aa11bb22',
          fallbackTitle: '认证重构任务 · 续',
          handoffPrompt: '# Prompt',
          repoRoot: '/tmp/repo',
        };
      }
      if (action === 'anchors.lineage.record' || action === 'recordHandoffLineage') {
        const lin = {
          directChildren: [{ toCid: payload.toCid, title: payload.title, ts: 100, nonce: payload.nonce, compactionCount: 3 }],
          chain: [{ cid: payload.toCid, title: payload.title, ts: 100, nonce: payload.nonce, compactionCount: 3, hops: 1 }],
          chainTip: { cid: payload.toCid, title: payload.title, ts: 100, nonce: payload.nonce, compactionCount: 3, hops: 1 },
          latestCompactionCountAtHandoff: 3,
        };
        statusOverride = { ...statusOverride, handoffLineage: lin, handoffRecommended: false };
        return { ok: true, lineage: lin };
      }
      if (action === 'anchors.handoffTitle.generate' || action === 'generateHandoffTitle') {
        return { ok: true, source: 'ai', title: '精简认证测试并上线' };
      }
      return { ok: false };
    };

    dom.window.__agClaudeUxBridge = {
      resolveActiveConversationContext: (cid) => ({
        cid,
        projectId: 'p1',
        projectName: 'AGY',
        repoRoot: '/tmp/repo',
        composerDraft: '',
        title: convStore[cid]?.title || '',
      }),
      launchMilestoneHandoffChat: async () => nextLaunchRes,
      openConversationFromProject: (cid) => opened.push(cid),
      showProjectsFloatingNotice: () => {},
      renameConversation: async (cid, title) => {
        renamed.push({ cid, title });
        if (!convStore[cid]) convStore[cid] = { exists: true, archived: false, title: '', customTitle: '' };
        convStore[cid].title = title;
        convStore[cid].customTitle = title;
        return true;
      },
      getConversationInfo: (cid) => {
        const rec = convStore[cid];
        if (!rec) return { storeReady: true, exists: false, archived: false, title: '', customTitle: '' };
        return { storeReady: true, ...rec };
      },
    };

    const prefsStub = { get: () => ({ autonomyProfile: 'guarded', anchorsMode: 'semi' }) };
    let autoRt = null;
    let barRt = null;
    const anchorsRt = createAnchorsPillRuntime({
      studioPrefs: prefsStub,
      onStateChange: () => {
        autoRt?.sync?.();
        barRt?.sync?.();
      },
    });
    barRt = createHandoffLineageBarRuntime({ handoffController: anchorsRt });
    autoRt = createAutonomyPillRuntime({ studioPrefs: prefsStub, handoffController: anchorsRt });

    try {
      anchorsRt.sync();
      await new Promise((r) => setTimeout(r, 20));
      autoRt.sync();
      barRt.sync();

      const pill = dom.window.document.getElementById('agy-autonomy-pill');
      assert.equal(pill.getAttribute('data-state'), 'handoff');
      assert.equal(dom.window.document.getElementById('agy-handoff-lineage-bar'), null);

      // Open popover -> verify <textarea maxlength=2000>, aligned placeholder & trust meta
      pill.getBoundingClientRect = () => ({ left: 40, top: 600, right: 160, bottom: 628, width: 120, height: 28 });
      pill.querySelector('.agy-auto-main').click();
      const menu = dom.window.document.getElementById('agy-autonomy-menu');
      const ta = menu.querySelector('textarea.agy-am-textarea');
      assert.ok(ta, 'expected multi-line textarea inside handoff card');
      assert.equal(ta.maxLength, 2000);
      assert.match(ta.placeholder, /留空则自动接续未完成的下一步|blank continues the next unfinished step/);
      assert.match(menu.querySelector('.agy-am-trust-meta')?.textContent || '', /~28 KB.*CHECKPOINT ✓.*14/);

      // Uncertain launch MUST NOT record lineage or rename
      nextLaunchRes = { ok: false, status: 'uncertain' };
      menu.querySelector('[data-agy-auto-action="handoff-launch"]').click();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(rpcCalls.some((c) => c.action === 'anchors.lineage.record' || c.action === 'recordHandoffLineage'), false);
      assert.equal(renamed.length, 0);

      // Confirmed created launch -> records lineage, renames fallback, then refines AI title
      convStore['conv-new-2'] = { exists: true, archived: false, title: 'auto summary', customTitle: '' };
      nextLaunchRes = { ok: true, status: 'created', newConversationId: 'conv-new-2' };
      menu.querySelector('[data-agy-auto-action="handoff-launch"]').click();
      await new Promise((r) => setTimeout(r, 40));

      assert.equal(rpcCalls.some((c) => c.action === 'anchors.lineage.record' || c.action === 'recordHandoffLineage'), true);
      assert.ok(renamed.some((r) => r.cid === 'conv-new-2' && r.title === '认证重构任务 · 续'));
      assert.ok(renamed.some((r) => r.cid === 'conv-new-2' && r.title === '精简认证测试并上线'));

      // Old chat pill calmed to handed_off & composer-top lineage bar visible with direct jump
      assert.equal(pill.getAttribute('data-state'), 'handed_off');
      assert.equal(pill.getAttribute('data-tone'), 'lineage');
      assert.equal(pill.querySelector('.agy-auto-label')?.textContent, '已交接');
      assert.equal(pill.querySelector('.agy-auto-tight')?.textContent, '交接');
      const mainBox = dom.window.document.getElementById('antigravity.agentSidePanelInputBox');
      const bar = dom.window.document.getElementById('agy-handoff-lineage-bar');
      assert.ok(bar && !bar.hidden);
      assert.equal(bar.getAttribute('data-maga-own'), '1');
      assert.equal(bar.getAttribute('data-agy-mount'), 'outside');
      assert.equal(mainBox.getAttribute('data-agy-lineage'), '1');
      assert.match(bar.querySelector('.agy-hlb-tag')?.textContent || '', /旧会话|Handed off/);
      assert.equal(bar.querySelector('.agy-hlb-target')?.textContent, '精简认证测试并上线');
      assert.equal(/[「」]/.test(bar.querySelector('.agy-hlb-text')?.textContent || ''), false);
      assert.ok(bar.querySelector('.agy-hlb-jump svg.agy-hlb-chev'));
      assert.ok(bar.querySelector('.agy-hlb-dismiss svg.agy-hlb-x'));
      bar.querySelector('.agy-hlb-jump').click();
      assert.deepEqual(opened, ['conv-new-2']);

      // Re-opening popover shows handed-off banner + non-blocking second handoff input
      pill.querySelector('.agy-auto-main').click();
      assert.ok(menu.querySelector('.agy-am-handed-banner'));
      assert.ok(menu.querySelector('.agy-am-handed-banner .agy-am-btn.is-lineage'));
      assert.ok(menu.querySelector('.agy-am-handed-sub'));

      // Dismiss strip persists, clears composer tint immediately & hides bar after 120ms fade
      bar.querySelector('.agy-hlb-dismiss').click();
      assert.equal(bar.getAttribute('data-dismissing'), '1');
      assert.equal(mainBox.hasAttribute('data-agy-lineage'), false);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(bar.hidden, true);
      assert.equal(bar.hasAttribute('data-dismissing'), false);

      // Deleted/archived target hides bar & clears handed_off even if strip wasn't dismissed
      convStore['conv-new-2'].archived = true;
      autoRt.sync();
      barRt.sync();
      assert.equal(pill.getAttribute('data-state'), 'handoff');
      assert.equal(bar.hidden, true);
      assert.equal(mainBox.hasAttribute('data-agy-lineage'), false);

      // Live again + compactionCount rises -> re-arms back to handoff
      convStore['conv-new-2'].archived = false;
      dom.window.__ag_last_metrics = { cascadeId: 'conv-old-1', metrics: { compactionCount: 4 } };
      autoRt.sync();
      assert.equal(pill.getAttribute('data-state'), 'handoff');

      // Manual custom-title protection: if user renames new chat before async AI title lands, AI rename aborts
      let resolveDelayedAi = null;
      const origCall = dom.window.__agProjectCall;
      dom.window.__agProjectCall = async (action, payload) => {
        if (action === 'anchors.handoffTitle.generate' || action === 'generateHandoffTitle') {
          return new Promise((resolve) => {
            resolveDelayedAi = () => resolve({ ok: true, source: 'ai', title: 'Should Not Clobber' });
          });
        }
        return origCall(action, payload);
      };
      convStore['conv-new-3'] = { exists: true, archived: false, title: '', customTitle: '' };
      nextLaunchRes = { ok: true, status: 'created', newConversationId: 'conv-new-3' };
      pill.querySelector('.agy-auto-main').click();
      menu.querySelector('[data-agy-auto-action="handoff-launch"]').click();
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(convStore['conv-new-3'].customTitle, '认证重构任务 · 续');
      // User manually edits title before Flash resolves
      convStore['conv-new-3'].customTitle = '用户手改标题';
      convStore['conv-new-3'].title = '用户手改标题';
      resolveDelayedAi?.();
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(convStore['conv-new-3'].customTitle, '用户手改标题');
    } finally {
      autoRt.dispose();
      barRt.dispose();
      anchorsRt.dispose();
    }
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc);
    if (prevLsDesc) Object.defineProperty(globalThis, 'localStorage', prevLsDesc);
  }
});

test('Opus gate P1/P2 regressions: isolated lineage error, bounded 30s meta TTL, one-time nonce consumption, >70KB head/chunk carry & child cap', async () => {
  clearPendingHandoffNonces();
  const { root, stateDir, brainDir, conversationsDir } = createTempHandoffEnv('agy-ho-opus-');
  try {
    // P1-1: Unwritable lineageFile path must NOT fail CreateConversation or trigger duplicate prompt_ready fallback
    const cidP1 = 'conv-p1-1';
    const logsP1 = path.join(brainDir, cidP1, '.system_generated', 'logs');
    fs.mkdirSync(logsP1, { recursive: true });
    fs.writeFileSync(
      path.join(logsP1, 'transcript_full.jsonl'),
      `${JSON.stringify({ step_index: 1, source: 'SYSTEM', type: 'CHECKPOINT', content: 'CP1' })}\n`,
      'utf8'
    );
    const badLinTarget = path.join(stateDir, 'as-dir-lineage');
    fs.mkdirSync(badLinTarget, { recursive: true });
    const createdP1 = await createMilestoneHandoff(
      { cascadeId: cidP1, userInitiated: true },
      {
        stateDir,
        brainDir,
        conversationsDir,
        lineageFile: badLinTarget,
        lsAddress: '127.0.0.1:59999',
        csrfToken: 'tok',
        gitSnapshotOverride: null,
        activeParentSchedulesOverride: [],
        fetchImpl: async () => ({
          ok: true,
          json: async () => ({ conversation: { id: 'new-cid-p1-1' } }),
        }),
      }
    );
    assert.equal(createdP1.mode, 'created');
    assert.equal(createdP1.newConversationId, 'new-cid-p1-1');

    // P1-2: compactionCount === 0 skips meta scan; cached meta honors 30s TTL even when transcript grows
    const cidZero = 'conv-zero-compaction';
    const logsZero = path.join(brainDir, cidZero, '.system_generated', 'logs');
    fs.mkdirSync(logsZero, { recursive: true });
    fs.writeFileSync(
      path.join(logsZero, 'transcript_full.jsonl'),
      `${JSON.stringify({ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>Hi</USER_REQUEST>' })}\n`,
      'utf8'
    );
    const stZero = getAnchorsStatus({ cascadeId: cidZero }, { stateDir, brainDir, conversationsDir });
    assert.equal(stZero.compactionCount, 0);
    assert.equal(stZero.handoffSummaryMeta, null);

    const t0 = 1_796_000_000_000;
    const meta1 = getCachedHandoffSummaryMeta(cidZero, { brainDir }, { now: t0 });
    assert.equal(meta1.postTurnCount, 1);
    fs.appendFileSync(
      path.join(logsZero, 'transcript_full.jsonl'),
      `${JSON.stringify({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>Turn 2</USER_REQUEST>' })}\n`,
      'utf8'
    );
    const metaTtlHit = getCachedHandoffSummaryMeta(cidZero, { brainDir }, { now: t0 + 10_000 });
    assert.equal(metaTtlHit.postTurnCount, 1, 'TTL prevents rescan within 30s');
    const metaTtlExpired = getCachedHandoffSummaryMeta(cidZero, { brainDir }, { now: t0 + 35_000 });
    assert.equal(metaTtlExpired.postTurnCount, 2, 'Rescans once 30s TTL expires');

    // P2-1: Pending nonce consumed after first recordHandoffLineage; rejects different toCid, allows idempotent retry
    const linOpts = { stateDir, brainDir, conversationsDir };
    registerPendingHandoffNonce({ nonce: 'cafe1234', fromCid: 'conv-p2-nonce', compactionCount: 3 });
    const firstRec = recordHandoffLineage(
      { fromCid: 'conv-p2-nonce', toCid: 'conv-child-1', nonce: 'cafe1234', title: 'Child 1' },
      linOpts
    );
    assert.equal(firstRec.ok, true);
    const replayDifferent = recordHandoffLineage(
      { fromCid: 'conv-p2-nonce', toCid: 'conv-child-2', nonce: 'cafe1234', title: 'Hijack' },
      linOpts
    );
    assert.equal(replayDifferent.ok, false);
    assert.equal(replayDifferent.error, 'invalid_handoff_nonce');
    const idempSame = recordHandoffLineage(
      { fromCid: 'conv-p2-nonce', toCid: 'conv-child-1', nonce: 'cafe1234' },
      linOpts
    );
    assert.equal(idempSame.ok, true);

    // P2-2: >70 KB Turn-1 line + giant single 42 KB line spanning multiple 16 KB chunks
    const cidBig = 'conv-p2-bigline';
    const logsBig = path.join(brainDir, cidBig, '.system_generated', 'logs');
    fs.mkdirSync(logsBig, { recursive: true });
    const hugeMetaPad = `<ADDITIONAL_METADATA>${'meta '.repeat(14_500)}</ADDITIONAL_METADATA>`;
    const bigTurn1 = `${hugeMetaPad}<USER_REQUEST>GIANT_TURN_1_GOAL</USER_REQUEST>`;
    const giantCp = `## Task Overview\n${'ChunkCarry '.repeat(3500)}\n## Next Steps\nGIANT_CP_TAIL_OK`;
    fs.writeFileSync(
      path.join(logsBig, 'transcript_full.jsonl'),
      [
        JSON.stringify({ step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: 'sys' }),
        JSON.stringify({ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: bigTurn1 }),
        JSON.stringify({ step_index: 2, source: 'SYSTEM', type: 'CHECKPOINT', content: giantCp }),
        JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Post-CP turn' }),
      ].join('\n') + '\n',
      'utf8'
    );
    const bigExtracted = extractLosslessHandoffTranscript(cidBig, { brainDir }, { chunkSize: 16_384 });
    assert.match(bigExtracted.firstUserGoal, /GIANT_TURN_1_GOAL/);
    assert.equal(bigExtracted.hasCheckpoint, true);
    assert.match(bigExtracted.checkpointText, /GIANT_CP_TAIL_OK/);
    assert.match(bigExtracted.postDialogueText, /Post-CP turn/);

    // P2-3: Per-from children capped to 20 and dropped early children purged from byTo
    for (let i = 1; i <= 25; i += 1) {
      const nHex = i.toString(16).padStart(8, '0');
      registerPendingHandoffNonce({ nonce: nHex, fromCid: 'conv-p2-many', compactionCount: 3 });
      recordHandoffLineage(
        { fromCid: 'conv-p2-many', toCid: `child-many-${i}`, nonce: nHex, title: `Child ${i}`, ts: 1000 + i },
        linOpts
      );
    }
    const rawDoc = JSON.parse(fs.readFileSync(path.join(stateDir, 'handoff-lineage.json'), 'utf8'));
    assert.equal(rawDoc.byFrom['conv-p2-many'].length, 20);
    assert.equal(rawDoc.byFrom['conv-p2-many'][0].toCid, 'child-many-6');
    assert.equal(rawDoc.byTo['child-many-1'], undefined);
    assert.equal(rawDoc.byTo['child-many-5'], undefined);
    assert.ok(rawDoc.byTo['child-many-25']);
  } finally {
    clearPendingHandoffNonces();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Lineage Charter v2: 4-hop root-goal preservation, superseded_by pivots, pre-checkpoint tail recovery, DISCUSS_PENDING PreToolUse gate, Doc-Drift CAS sync, model inheritance & ancestor bar', async () => {
  clearPendingHandoffNonces();
  const { execFileSync } = await import('node:child_process');
  const { JSDOM } = await import('jsdom');
  const { evaluateLocksPreToolUse } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'studio', 'plugin', 'maga-anchors', 'hooks', 'anchor-guard.mjs')).href
  );
  const { createHandoffLineageBarRuntime } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'handoff-lineage-bar.mjs')).href
  );

  const { root, stateDir, brainDir, conversationsDir } = createTempHandoffEnv('agy-charter-v2-');
  const repoDir = path.join(root, 'repo-main');
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'v1\n', 'utf8');
  execFileSync('git', ['add', 'tracked.txt'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

  // Local-only ENV.md (untracked/git-excluded) with stale GBS=64 & SDPA
  fs.writeFileSync(path.join(repoDir, 'ENV.md'), '# Cluster Env\nGBS=64\nBACKEND=SDPA\n', 'utf8');

  const opts = { stateDir, brainDir, conversationsDir };
  const writeHopTranscript = (cid, steps) => {
    const dir = path.join(brainDir, cid, '.system_generated', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'transcript_full.jsonl'),
      `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`,
      'utf8'
    );
  };

  try {
    // Hop 0: True original user goal + Hop-0 design artifact + initial GBS=64
    fs.mkdirSync(path.join(brainDir, 'hop-0'), { recursive: true });
    fs.writeFileSync(path.join(brainDir, 'hop-0', 'hop0_architecture.md'), '# LeVi Core Spec\n', 'utf8');
    writeHopTranscript('hop-0', [
      {
        step_index: 1,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>HOP0_TRUE_ROOT_GOAL: Train LeVi multimodal encoder with GBS=64</USER_REQUEST>',
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-xhigh',
        content: 'Option A: Keep GBS=64 on 16 cards\nOption B: Scale to GBS=128 with BACKEND=FA2',
      },
      {
        step_index: 3,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>选 Option B，改为 GBS=128 并设置 BACKEND=FA2；严禁使用 mmerealworld_lite，必须跑 MME-RW full</USER_REQUEST>',
      },
    ]);

    // Link Hop 0 -> Hop 1 -> Hop 2 (with Russian-doll Milestone Continuation headers on Hop 1 & Hop 2!)
    registerPendingHandoffNonce({ nonce: '00000001', fromCid: 'hop-0', compactionCount: 2 });
    recordHandoffLineage({ fromCid: 'hop-0', toCid: 'hop-1', nonce: '00000001', fromTitle: 'LeVi Run', title: 'LeVi Run · 续' }, opts);
    writeHopTranscript('hop-1', [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST># Milestone Continuation (Seeded from conversation://hop-0)\n## Next Instruction\ncontinue directly with the unfinished next step</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>查询进度</USER_REQUEST>',
      },
      {
        step_index: 2,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>/compact</USER_REQUEST>',
      },
    ]);

    registerPendingHandoffNonce({ nonce: '00000002', fromCid: 'hop-1', compactionCount: 2 });
    recordHandoffLineage({ fromCid: 'hop-1', toCid: 'hop-2', nonce: '00000002', fromTitle: 'LeVi Run · 续', title: 'LeVi Run · 续2' }, opts);

    // Hop 2 ends with an unapproved Wave 1A vs Wave 1B proposal followed IMMEDIATELY by `/compact` (`CHECKPOINT`)!
    writeHopTranscript('hop-2', [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST># Milestone Continuation (Seeded from conversation://hop-1)\n[sanitized-tag]</USER_REQUEST>',
      },
      {
        step_index: 10,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-xhigh',
        content: 'S1 finished cleanly. Next we have two choices:\n- Wave 1A: Freeze S1 and launch S2 at lr=1e-4\n- Wave 1B: Jointly unfreeze ViT last 4 blocks\n请确认选择 Wave 1A 还是 Wave 1B？',
      },
      {
        step_index: 11,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        content: `## Task Overview\n${'Compacted history '.repeat(600)}\n## Next Steps\n1. Run S2`,
      },
    ]);

    // Check G >= 2 status & Doc-Drift detection on Hop 2
    fs.mkdirSync(path.join(stateDir, 'anchors-data'), { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'anchors-data', 'hop-2.json'), JSON.stringify({ transcriptCheckpoints: 2 }), 'utf8');
    const stHop2 = getAnchorsStatus({ cascadeId: 'hop-2', repoRoot: repoDir }, opts);
    assert.equal(stHop2.handoffRecommended, true, 'G >= 2 recommends handoff');
    assert.equal(stHop2.handoffPhase, 'DISCUSS_PENDING', 'Detects pending Wave 1A vs 1B proposal across CHECKPOINT');
    assert.equal(stHop2.handoffLineage.ancestors.length, 2);
    assert.equal(stHop2.handoffLineage.ancestors[0].cid, 'hop-0');
    assert.ok(stHop2.docDrifts.some((d) => d.relPath === 'ENV.md' && d.key === 'GBS' && d.sessionValue === '128'));

    // Launch Hop 2 -> Hop 3 via wire with archiveParent + retireParentSchedules + syncDocDrift
    const wireCalls = [];
    const hop3Res = await createMilestoneHandoff(
      {
        cascadeId: 'hop-2',
        repoRoot: repoDir,
        userInitiated: true,
        archiveParent: true,
        retireParentSchedules: true,
        syncDocDrift: true,
      },
      {
        ...opts,
        activeParentSchedulesOverride: [{ taskId: 'hop-2/task-9', summary: 'cron `*/10 * * * *`', preview: 'check loss' }],
        lsAddress: '127.0.0.1:54321',
        csrfToken: 'tok-v2',
        fetchImpl: async (url, init) => {
          const body = JSON.parse(init.body);
          wireCalls.push({ url, body });
          if (url.endsWith('/CreateConversation')) {
            return { ok: true, status: 200, json: async () => ({ conversation: { id: 'hop-3' } }) };
          }
          return { ok: true, status: 200, json: async () => ({ conversation: { id: body.conversationId } }) };
        },
      }
    );

    assert.equal(hop3Res.ok, true);
    assert.equal(hop3Res.mode, 'created');
    assert.equal(hop3Res.phase, 'DISCUSS_PENDING');
    assert.equal(hop3Res.parentModelHint, 'gemini-4-neon-xhigh');

    // 1. Wire CreateConversation inherited parent model (NOT 'pro') & UpdateConversation archived hop-2!
    const createCall = wireCalls.find((c) => c.url.endsWith('/CreateConversation'));
    assert.equal(createCall.body.model, 'gemini-4-neon-xhigh');
    const archiveCall = wireCalls.find((c) => c.url.endsWith('/UpdateConversation'));
    assert.ok(archiveCall, 'UpdateConversation called to archive parent hop-2');
    assert.equal(archiveCall.body.conversationId, 'hop-2');
    assert.equal(archiveCall.body.annotations.archived, true);

    // 2. Doc-Drift patched ENV.md in place (GBS=128 & BACKEND=FA2)!
    const updatedEnvMd = fs.readFileSync(path.join(repoDir, 'ENV.md'), 'utf8');
    assert.match(updatedEnvMd, /GBS=128/);
    assert.match(updatedEnvMd, /BACKEND=FA2/);

    // 3. Hop-0 goal, Hop-0 artifact, superseded_by pivot, guardrail, and pre-CHECKPOINT Wave 1A/1B all preserved in <= 16 KB!
    assert.ok(hop3Res.stats.approxKb <= 16, `expected compact charter <= 16 KB, got ${hop3Res.stats.approxKb}`);
    assert.match(hop3Res.handoffPrompt, /HOP0_TRUE_ROOT_GOAL/);
    assert.doesNotMatch(hop3Res.handoffPrompt, /\[sanitized-tag\]/);
    assert.match(hop3Res.handoffPrompt, /hop0_architecture\.md/);
    assert.match(hop3Res.handoffPrompt, /MME-RW full/);
    assert.match(hop3Res.handoffPrompt, /Wave 1A/);
    assert.match(hop3Res.handoffPrompt, /DISCUSS_PENDING — Awaiting User Confirmation/);
    assert.doesNotMatch(hop3Res.handoffPrompt, /continue directly with the unfinished next step/i);

    // 4. PreToolUse hard gate on Hop-3 (`DISCUSS_PENDING`) blocks mutating tools on Turn 1, allows read-only checks, and unlocks on Turn 2!
    writeHopTranscript('hop-3', [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: `<USER_REQUEST>${hop3Res.handoffPrompt}</USER_REQUEST>`,
      },
    ]);
    const roCheck = evaluateLocksPreToolUse(
      { conversationId: 'hop-3', cwd: repoDir, toolCall: { name: 'run_command', args: { CommandLine: 'git status' } } },
      opts
    );
    assert.equal(roCheck.decision, 'allow');

    const blockedTrain = evaluateLocksPreToolUse(
      { conversationId: 'hop-3', cwd: repoDir, toolCall: { name: 'run_command', args: { CommandLine: 'ssh node0 bash launch_s2.sh' } } },
      opts
    );
    assert.equal(blockedTrain.decision, 'deny');
    assert.match(blockedTrain.reason, /DISCUSS_PENDING/);

    const blockedEdit = evaluateLocksPreToolUse(
      { conversationId: 'hop-3', cwd: repoDir, toolCall: { name: 'edit_file', args: { Path: path.join(repoDir, 'tracked.txt') } } },
      opts
    );
    assert.equal(blockedEdit.decision, 'deny');

    // Subagent / workflow / schedule delegation cannot bypass DISCUSS_PENDING gate either
    const blockedSubagent = evaluateLocksPreToolUse(
      { conversationId: 'hop-3', cwd: repoDir, toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Runner', Prompt: 'go' } } },
      opts
    );
    assert.equal(blockedSubagent.decision, 'deny');

    // Fail-soft (I10): if transcript is missing/unreadable on another cid, gate never permanently locks out edits
    fs.writeFileSync(
      path.join(stateDir, 'anchors-data', 'hop-missing-tx.json'),
      JSON.stringify({ pendingDiscussionGate: { active: true, fromCid: 'hop-2', createdAt: Date.now() } }),
      'utf8'
    );
    const missingTxAllow = evaluateLocksPreToolUse(
      { conversationId: 'hop-missing-tx', cwd: repoDir, toolCall: { name: 'edit_file', args: { Path: path.join(repoDir, 'tracked.txt') } } },
      opts
    );
    assert.equal(missingTxAllow.decision, 'allow');

    // User sends Turn 2 confirmation -> gate automatically clears!
    writeHopTranscript('hop-3', [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: `<USER_REQUEST>${hop3Res.handoffPrompt}</USER_REQUEST>`,
      },
      {
        step_index: 4,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>选 Wave 1A，开始启动吧</USER_REQUEST>',
      },
    ]);
    const unlockedTrain = evaluateLocksPreToolUse(
      { conversationId: 'hop-3', cwd: repoDir, toolCall: { name: 'run_command', args: { CommandLine: 'ssh node0 bash launch_s2.sh' } } },
      opts
    );
    assert.equal(unlockedTrain.decision, 'allow');

    // 5. Parent Schedule Handover Guard on hop-2 blocks orphaned cron `run_command` while allowing `manage_task`!
    const parentCronBlocked = evaluateLocksPreToolUse(
      { conversationId: 'hop-2', cwd: repoDir, toolCall: { name: 'run_command', args: { CommandLine: 'ssh node0 nvidia-smi' } } },
      opts
    );
    assert.equal(parentCronBlocked.decision, 'deny');
    assert.match(parentCronBlocked.reason, /Schedule Handover/);
    const parentKillTaskAllowed = evaluateLocksPreToolUse(
      { conversationId: 'hop-2', cwd: repoDir, toolCall: { name: 'manage_task', args: { Action: 'kill', TaskId: 'hop-2/task-9' } } },
      opts
    );
    assert.equal(parentKillTaskAllowed.decision, 'allow');

    // 6. Bidirectional `#agy-handoff-lineage-bar` shows Ancestor jump-back in new Hop-3 window!
    const dom = new JSDOM('<!doctype html><html><body><div class="wrap"><div id="antigravity.agentSidePanelInputBox"></div></div></body></html>');
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    try {
      let openedAncestorCid = '';
      const barRt = createHandoffLineageBarRuntime({
        handoffController: {
          getSignal: () => ({
            enabled: true,
            cid: 'hop-3',
            handedOff: false,
            handoffTarget: null,
            hopIndex: 3,
            ancestors: [
              { cid: 'hop-0', title: 'LeVi Run', hopIndex: 0 },
              { cid: 'hop-1', title: 'LeVi Run · 续', hopIndex: 1 },
              { cid: 'hop-2', title: 'LeVi Run · 续2', hopIndex: 2 },
            ],
            ancestorStripDismissed: false,
          }),
          openHandoffTarget: (targetCid) => {
            openedAncestorCid = targetCid;
          },
          dismissStrip: () => {},
        },
      });
      barRt.write({
        cid: 'hop-3',
        isZh: true,
        mainBox: dom.window.document.getElementById('antigravity.agentSidePanelInputBox'),
        handoff: barRt.read({
          cid: 'hop-3',
          isZh: true,
          mainBox: dom.window.document.getElementById('antigravity.agentSidePanelInputBox'),
        }).handoff,
      });
      const barEl = dom.window.document.getElementById('agy-handoff-lineage-bar');
      assert.ok(barEl && !barEl.hidden);
      assert.equal(barEl.getAttribute('data-lineage-mode'), 'ancestor');
      assert.match(barEl.textContent, /谱系 H3/);
      assert.match(barEl.textContent, /LeVi Run · 续2/);
      barEl.querySelector('.agy-hlb-jump').click();
      assert.equal(openedAncestorCid, 'hop-2');
      barRt.dispose();
    } finally {
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
      dom.window.close();
    }
  } finally {
    clearPendingHandoffNonces();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Live Lineage Charter backend: buildCharterViewModel, updateLineageCharter edits, dismissedIds anti-resurrection & milestone markdown', async () => {
  clearPendingHandoffNonces();
  const { root, stateDir, brainDir, conversationsDir } = createTempHandoffEnv('agy-charter-edit-');
  const opts = { stateDir, brainDir, conversationsDir };
  const paths = { stateDir, brainDir, conversationsDir };

  const writeTx = (cid, steps) => {
    const dir = path.join(brainDir, cid, '.system_generated', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'transcript_full.jsonl'), `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`, 'utf8');
  };

  try {
    fs.mkdirSync(path.join(brainDir, 'hop-a'), { recursive: true });
    fs.writeFileSync(path.join(brainDir, 'hop-a', 'spec.md'), '# Spec\n', 'utf8');
    writeTx('hop-a', [
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>Initial goal A</USER_REQUEST>' },
      { step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>必须保留双端兼容，改为 GBS=128</USER_REQUEST>' },
    ]);
    registerPendingHandoffNonce({ nonce: 'abcd1234', fromCid: 'hop-a', compactionCount: 2 });
    recordHandoffLineage({ fromCid: 'hop-a', toCid: 'hop-b', nonce: 'abcd1234', fromTitle: 'Root Task', title: 'Root Task · 续' }, opts);
    writeTx('hop-b', [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST># Milestone Continuation\n## Next Instruction\ncontinue</USER_REQUEST>' },
      { step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>切换为 GBS=256</USER_REQUEST>' },
    ]);

    const initial = buildCharterViewModel('hop-b', paths, { currentTitle: 'Root Task · 续', opts });
    assert.equal(initial.summary.revision, 0);
    assert.equal(initial.summary.hasUserEdits, false);
    assert.equal(initial.view.hopNodes.length, 2);
    assert.equal(initial.view.hopNodes[0].title, 'Root Task');
    assert.equal(initial.view.hopNodes[1].isCurrent, true);
    assert.ok(initial.view.guardrails.some((g) => g.rule.includes('双端兼容')));
    assert.ok(initial.view.tombstones.some((t) => t.text.includes('GBS=128')));
    assert.ok(initial.view.chainArtifacts.some((a) => a.name === 'spec.md'));

    // Edit goal (with secret redaction), add & toggle milestones, dismiss auto guardrail & add user guardrail/tombstone
    const fakeTok = ['sk', 'secret1234567890abcdef'].join('-');
    const r1 = updateLineageCharter({ cascadeId: 'hop-b', op: 'setGoal', text: `New goal with ${fakeTok}` }, paths, opts);
    assert.equal(r1.ok, true);
    assert.equal(r1.revision, 1);
    assert.match(r1.view.effectiveGoal, /\[REDACTED_TOKEN\]/);
    assert.equal(r1.summary.hasUserEdits, true);

    const r2 = updateLineageCharter({ cascadeId: 'hop-b', op: 'addMilestone', text: 'Ship Wave 1 UI' }, paths, opts);
    assert.equal(r2.revision, 2);
    const addedMs = r2.view.milestones.find((m) => m.text === 'Ship Wave 1 UI');
    assert.equal(addedMs.status, 'pending');

    const r3 = updateLineageCharter({ cascadeId: 'hop-b', op: 'toggleMilestone', id: addedMs.id }, paths, opts);
    assert.equal(r3.view.milestones.find((m) => m.id === addedMs.id).status, 'active');
    const r4 = updateLineageCharter({ cascadeId: 'hop-b', op: 'toggleMilestone', id: addedMs.id }, paths, opts);
    assert.equal(r4.view.milestones.find((m) => m.id === addedMs.id).status, 'done');

    const autoGrd = r4.view.guardrails.find((g) => g.source === 'auto');
    const r5 = updateLineageCharter({ cascadeId: 'hop-b', op: 'removeGuardrail', id: autoGrd.id }, paths, opts);
    assert.equal(r5.view.guardrails.some((g) => g.id === autoGrd.id), false);

    updateLineageCharter({ cascadeId: 'hop-b', op: 'addGuardrail', text: 'Zero CSS :has()' }, paths, opts);
    const r7 = updateLineageCharter({ cascadeId: 'hop-b', op: 'addTombstone', text: 'Do not block main thread' }, paths, opts);
    assert.equal(r7.revision, 7);
    assert.ok(r7.view.guardrails.some((g) => g.rule === 'Zero CSS :has()'));
    assert.ok(r7.view.tombstones.some((t) => t.text === 'Do not block main thread'));

    // Re-syncing transcript must NOT clobber userGoalOverride or resurrect dismissed auto guardrail
    writeTx('hop-b', [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST># Milestone Continuation\n</USER_REQUEST>' },
      { step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>切换为 GBS=256</USER_REQUEST>' },
      { step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>继续执行</USER_REQUEST>' },
    ]);
    const synced = syncAndBuildLineageCharter('hop-b', paths, { persist: true, opts });
    assert.match(synced.effectiveGoal, /^New goal with/);
    assert.equal(synced.mergedGuardrails.some((g) => g.id === autoGrd.id), false);
    assert.match(synced.charterMarkdown, /Execution Path \/ Milestones/);
    assert.match(synced.charterMarkdown, /\[✓\] Ship Wave 1 UI/);
    assert.match(synced.charterMarkdown, /Zero CSS :has\(\)/);
    assert.match(synced.charterMarkdown, /Do not block main thread/);
  } finally {
    clearPendingHandoffNonces();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Live Lineage v4 UI: zero-pixel empty Hop-0 bar, non-zero hard-fact chips, Autonomy inspect, Repo Pitfall Radar & v4 resolve/dismiss', async () => {
  const { JSDOM } = await import('jsdom');
  const [{ createAnchorsPillRuntime }, { createAutonomyPillRuntime }, { createHandoffLineageBarRuntime }] = await Promise.all([
    import(pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'anchors-pill.mjs')).href),
    import(pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'autonomy-pill.mjs')).href),
    import(pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'handoff-lineage-bar.mjs')).href),
  ]);

  const dom = new JSDOM(
    '<!DOCTYPE html><html data-ag-ux-lang="zh-CN"><body><div class="chat-col"><div id="antigravity.agentSidePanelInputBox"><div data-lexical-editor="true"></div><div class="agy-composer-footer"><div><button type="button">+</button></div></div></div></div></body></html>',
    { url: 'http://localhost/c/hop-empty-0' }
  );
  const [prevWin, prevDoc, prevLoc] = [globalThis.window, globalThis.document, globalThis.location];
  const prevLsDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;
  Object.defineProperty(globalThis, 'localStorage', { value: dom.window.localStorage, configurable: true, writable: true });

  try {
    let rev = 1;
    let pitfalls = [{ id: 'pit:wal1', kind: 'verified_dead_end', tried: 'Raw sqlite open', whyFailed: 'SQLITE_BUSY on WAL', ageHours: 2, sourceCid: 'peer1234abcd', escorted: false }];
    const viewState = {
      rootCid: 'hop-ui-0', cid: 'hop-ui-1', revision: 1, hopIndex: 1,
      hopNodes: [{ hopIndex: 0, cid: 'hop-ui-0', title: '初始会话', isCurrent: false }, { hopIndex: 1, cid: 'hop-ui-1', title: '当前会话', isCurrent: true }],
      rootGoal: 'Build v4 escort bar', effectiveGoal: 'Build v4 escort bar', phase: 'EXECUTING', activeWorktreeRoot: '/tmp/wt-live',
      workspaceTruth: { branch: 'feat/lineage-v4', topLevel: '/tmp/wt-live', headSha: 'a1b2c3d4', dirtyCount: 0, isWorktree: true },
      latestReceipt: { id: 'rcpt:cp2:1', kind: 'reanchor_injected', compactionNumber: 2, count: 1, items: [{ id: 'v4:veto:1', kind: 'user_veto', statement: 'Zero :has() selectors', evidenceRef: '#S3' }] },
      v4Items: [
        { id: 'v4:veto:1', kind: 'user_veto', statement: 'Zero :has() selectors', evidenceRef: '#S3' },
        { id: 'v4:dead:1', kind: 'verified_dead_end', tried: 'Old inline CRUD bar', whyFailed: 'Form clutter on every turn', reopenIf: 'explicit editor mode', evidenceRef: '#S5' },
      ],
    };
    const makeSummary = () => ({
      rootCid: 'hop-ui-0', cid: 'hop-ui-1', revision: rev, hopIndex: 1, hopCount: 2, hasSignal: true, rootGoal: viewState.effectiveGoal,
      vetoCount: viewState.v4Items.filter((i) => i.kind === 'user_veto').length,
      deadEndCount: viewState.v4Items.filter((i) => i.kind === 'verified_dead_end').length,
      quantAnchorCount: viewState.v4Items.filter((i) => i.kind === 'quant_anchor').length,
      latestReceipt: viewState.latestReceipt, phase: viewState.phase,
    });

    const mutations = [];
    dom.window.__ag_last_metrics = { cascadeId: 'hop-empty-0', metrics: { compactionCount: 0 } };
    dom.window.__agProjectCall = async (action, payload) => {
      if (action === 'anchors.status.get' || action === 'getAnchorsStatus') {
        if (payload?.cascadeId === 'hop-empty-0') {
          return { ok: true, compactionCount: 0, handoffRecommended: false, handoffLineage: null, charterSummary: { revision: 0, hasSignal: false, vetoCount: 0, deadEndCount: 0, quantAnchorCount: 0 }, repoPitfalls: [], repoRoot: '/tmp/repo' };
        }
        return {
          ok: true, compactionCount: 2, handoffRecommended: true,
          handoffLineage: { ancestors: [{ cid: 'hop-ui-0', title: '初始会话', hopIndex: 0 }], hopIndex: 1, rootCid: 'hop-ui-0' },
          charterSummary: makeSummary(), repoPitfalls: pitfalls, workspaceTruth: viewState.workspaceTruth, repoRoot: '/tmp/repo',
        };
      }
      if (action === 'anchors.charter.get' || action === 'getLineageCharter') {
        return { ok: true, summary: makeSummary(), view: { ...viewState, repoPitfalls: pitfalls, revision: rev }, repoPitfalls: pitfalls };
      }
      if (action === 'anchors.charter.update' || action === 'updateLineageCharter') {
        mutations.push(payload);
        if (payload.op === 'escort_repo_pitfalls') {
          pitfalls = pitfalls.map((p) => ({ ...p, escorted: true }));
          return { ok: true, count: pitfalls.length, escortedCount: pitfalls.length, summary: makeSummary(), view: { ...viewState, repoPitfalls: pitfalls }, repoPitfalls: pitfalls };
        }
        if (payload.op === 'resolve_v4_item' || payload.op === 'dismiss_v4_item') {
          viewState.v4Items = viewState.v4Items.filter((i) => i.id !== payload.id);
        }
        return { ok: true, revision: rev, summary: makeSummary(), view: { ...viewState, repoPitfalls: pitfalls }, repoPitfalls: pitfalls };
      }
      return { ok: false };
    };
    dom.window.__agClaudeUxBridge = {
      resolveActiveConversationContext: (cid) => ({ cid, projectId: 'p1', projectName: 'MAGA', repoRoot: '/tmp/repo', title: '当前会话' }),
      getConversationInfo: () => ({ storeReady: true, exists: true, archived: false, title: '初始会话' }),
    };

    const prefsStub = { get: () => ({ autonomyProfile: 'guarded', anchorsMode: 'semi' }) };
    let autoRt = null;
    let barRt = null;
    const anchorsRt = createAnchorsPillRuntime({ studioPrefs: prefsStub, onStateChange: () => { autoRt?.sync?.(); barRt?.sync?.(); } });
    barRt = createHandoffLineageBarRuntime({ handoffController: anchorsRt });
    autoRt = createAutonomyPillRuntime({ studioPrefs: prefsStub, handoffController: anchorsRt });

    try {
      // 1. Empty Hop-0 chat renders 0 pixels (bar stays unmounted/hidden)
      anchorsRt.sync();
      await new Promise((r) => setTimeout(r, 25));
      barRt.sync();
      const emptyBar = dom.window.document.getElementById('agy-handoff-lineage-bar');
      assert.equal(Boolean(emptyBar && !emptyBar.hidden), false);
      assert.equal(dom.window.document.getElementById('antigravity.agentSidePanelInputBox').hasAttribute('data-agy-lineage'), false);

      // 2. Switch to Hop-1 with Escort Receipt, hard-fact counts & Repo Pitfall Radar
      dom.window.history.pushState({}, '', '/c/hop-ui-1');
      dom.window.__ag_last_metrics = { cascadeId: 'hop-ui-1', metrics: { compactionCount: 2 } };
      anchorsRt.sync();
      await new Promise((r) => setTimeout(r, 25));
      autoRt.sync();
      barRt.sync();

      const bar = dom.window.document.getElementById('agy-handoff-lineage-bar');
      assert.equal(bar.hidden, false);
      assert.equal(bar.getAttribute('data-lineage-mode'), 'ancestor');
      assert.equal(bar.getAttribute('data-agy-charter'), '1');
      assert.equal(bar.querySelector('.agy-hlb-target')?.textContent, '初始会话');
      assert.equal((bar.textContent || '').includes('Build v4 escort bar'), false);
      assert.equal(bar.querySelector('.agy-hlb-receipt-chip')?.textContent, '⚡ 压缩 #2 已补注 1 条');
      assert.equal(bar.querySelector('.agy-hlb-chip-veto')?.textContent, '1 否决');
      assert.equal(bar.querySelector('.agy-hlb-chip-dead')?.textContent, '1 死路');
      assert.equal(bar.querySelector('.agy-hlb-chip-quant')?.hidden, true);
      assert.equal(bar.querySelector('.agy-hlb-radar-bar')?.hidden, false);
      assert.match(bar.querySelector('.agy-hlb-radar-text')?.textContent || '', /同仓近 72h 捕获 1 条实测死路/);

      // 3. Open Autonomy popover -> verify v4 preview & click Inspect expands drawer (zero CRUD inputs)
      const pill = dom.window.document.getElementById('agy-autonomy-pill');
      pill.getBoundingClientRect = () => ({ left: 40, top: 600, right: 160, bottom: 628, width: 120, height: 28 });
      pill.querySelector('.agy-auto-main').click();
      const menu = dom.window.document.getElementById('agy-autonomy-menu');
      assert.match(menu.querySelector('.agy-am-cp-stats')?.textContent || '', /1 否决 · 1 死路 · ⚡ 压缩 #2 已补注 1 条/);
      const inspectBtn = menu.querySelector('[data-agy-auto-action="handoff-inspect-charter"]');
      assert.ok(inspectBtn);
      inspectBtn.click();
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(menu.hasAttribute('data-open'), false);
      assert.equal(bar.getAttribute('data-expanded'), '1');
      const drawer = bar.querySelector('.agy-hlb-drawer');
      assert.equal(drawer.hidden, false);
      assert.equal(drawer.querySelector('.agy-hlb-sec-goal')?.hidden, true);
      assert.equal(drawer.querySelectorAll('input, textarea').length, 0);
      assert.match(drawer.textContent, /Zero :has\(\) selectors/);
      assert.match(drawer.textContent, /Old inline CRUD bar → Form clutter on every turn/);
      assert.match(drawer.textContent, /⎇ feat\/lineage-v4/);

      // 4. One-click Repo Pitfall Radar escort + v4 resolve_v4_item & dismiss_v4_item actions
      bar.querySelector('.agy-hlb-radar-escort')?.click();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(mutations.some((m) => m.op === 'escort_repo_pitfalls'), true);
      assert.equal(bar.querySelector('.agy-hlb-radar-bar')?.hidden, true);
      assert.match(drawer.querySelector('.agy-hlb-sec-pitfalls')?.textContent || '', /已护航 ✓/);

      drawer.querySelector('.agy-hlb-sec-anchors .agy-hlb-v4-act.is-resolve')?.click();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(mutations.some((m) => m.op === 'resolve_v4_item' && m.id === 'v4:veto:1'), true);

      drawer.querySelector('.agy-hlb-sec-anchors .agy-hlb-v4-act.is-dismiss')?.click();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(mutations.some((m) => m.op === 'dismiss_v4_item' && m.id === 'v4:dead:1'), true);
      assert.equal(drawer.querySelector('.agy-hlb-sec-anchors')?.hidden, true);
    } finally {
      autoRt.dispose();
      barRt.dispose();
      anchorsRt.dispose();
    }
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
    if (prevLsDesc) Object.defineProperty(globalThis, 'localStorage', prevLsDesc);
    else delete globalThis.localStorage;
    dom.window.close();
  }
});

test('Charter distillation filters polling/table/timestamp noise and extracts CHECKPOINT & update_steps in clean fallback', async () => {
  clearPendingHandoffNonces();
  const { root, stateDir, brainDir, conversationsDir } = createTempHandoffEnv('agy-charter-clean-');
  const opts = { stateDir, brainDir, conversationsDir };
  const paths = { stateDir, brainDir, conversationsDir };
  const writeTx = (cid, steps) => {
    const dir = path.join(brainDir, cid, '.system_generated', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'transcript_full.jsonl'), `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`, 'utf8');
  };

  try {
    assert.equal(isNoiseUserTurn('进度如何了'), true);
    assert.equal(isNoiseUserTurn('汇报进度'), true);
    assert.equal(isNoiseUserTurn('继续推进'), true);
    assert.equal(isNoiseUserTurn('冻结 S1.5 并切换 64 卡训练 S2'), false);

    writeTx('hop-c0', [
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>统一监控多实验训练与评测进度，推进 BASE-A2 S1.5 到 S2 冻结与 LeVi S0 冲刺</USER_REQUEST>' },
      { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '`13:32:35 CST` 已拉起任务\n| 实验 | 进度 |\n| **P1 (主力冲高) ** | **Wave 2** |' },
      { step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>进度如何了</USER_REQUEST>' },
      { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '`MME-RealWorld full` 已 `70/70` 落盘 (`30.89 GB`)' },
      { step_index: 5, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>汇报进度</USER_REQUEST>' },
      { step_index: 6, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>继续推进</USER_REQUEST>' },
      {
        step_index: 7,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        content: '## Progress\n- 完成 MME-RealWorld full 70/70 完整校验\n## Next Steps\n- 冻结 S1.5 配置并开启 64 卡 S2',
      },
    ]);
    registerPendingHandoffNonce({ nonce: 'c1112223', fromCid: 'hop-c0', compactionCount: 2 });
    recordHandoffLineage({ fromCid: 'hop-c0', toCid: 'hop-c1', nonce: 'c1112223', fromTitle: 'Monitor Exp', title: 'Monitor Exp · 续' }, opts);
    writeTx('hop-c1', [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST># Milestone Continuation\n## Next Instruction\ncontinue</USER_REQUEST>' },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        content: '`19:07 CST` 巡检正常\n| run | lr |\n| S2 | 1e-5 |',
        tool_calls: [
          {
            name: 'update_steps',
            args: {
              steps: [
                { title: '冻结 BASE-A2 S1.5', status: 'done' },
                { title: '推进 64 卡 S2 训练', status: 'in_progress' },
              ],
            },
          },
        ],
      },
    ]);

    const res = buildCharterViewModel('hop-c1', paths, { opts: { ...opts, skipDistill: true } });
    const texts = res.view.milestones.map((m) => m.text);
    const joined = texts.join('\n');
    assert.doesNotMatch(joined, /->/, 'must never synthesize broken arrow-concatenated chat scraps');
    assert.doesNotMatch(joined, /进度如何|汇报进度|继续推进|13:32:35|\|\s*\*\*P1/, 'noise polls, timestamps, and table pipes must be excluded');
    assert.ok(texts.some((t) => t.includes('MME-RealWorld full')), 'preserves clean CHECKPOINT progress from H0');
    assert.ok(texts.some((t) => t.includes('推进 64 卡 S2 训练')), 'preserves live update_steps from current hop');
  } finally {
    clearPendingHandoffNonces();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Charter Stage 0 local deterministic distillation & redistill keep user edits and dismissedIds with zero Flash egress', async () => {
  clearPendingHandoffNonces();
  const { root, stateDir, brainDir, conversationsDir } = createTempHandoffEnv('agy-charter-local-');
  const configFile = path.join(root, 'suggestions-cfg.json');
  fs.writeFileSync(configFile, JSON.stringify({ apiKey: 'test-flash-key-1234', model: 'gemini-3.8-flash' }), 'utf8');

  let fetchCount = 0;
  const charterFetchImpl = async () => {
    fetchCount += 1;
    throw new Error('flash_retired_zero_egress');
  };

  const opts = { stateDir, brainDir, conversationsDir, configFile, charterFetchImpl };
  const paths = { stateDir, brainDir, conversationsDir };
  const writeTx = (cid, steps) => {
    const dir = path.join(brainDir, cid, '.system_generated', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'transcript_full.jsonl'), `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`, 'utf8');
  };

  try {
    writeTx('hop-f0', [
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>统一监控多实验训练，冻结 baseline 并冲刺新架构</USER_REQUEST>' },
      { step_index: 2, source: 'SYSTEM', type: 'CHECKPOINT', content: '## Progress\n- 完成数据全量校验\n## Next Steps\n- 启动 S2 阶段训练' },
    ]);
    registerPendingHandoffNonce({ nonce: 'f1112223', fromCid: 'hop-f0', compactionCount: 2 });
    recordHandoffLineage({ fromCid: 'hop-f0', toCid: 'hop-f1', nonce: 'f1112223', fromTitle: 'Root', title: 'Root · 续' }, opts);
    writeTx('hop-f1', [
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>冻结 S1-S2 配置，接下来跑 S0</USER_REQUEST>' },
      { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '执行中', tool_calls: [{ name: 'update_steps', args: { steps: [{ title: '启动 S0 主力冲刺', status: 'in_progress' }] } }] },
    ]);

    const first = buildCharterViewModel('hop-f1', paths, { opts });
    assert.equal(first.view.distillStatus, 'local');
    assert.match(first.view.effectiveGoal, /统一监控多实验训练/);
    assert.equal(first.view.currentState, '启动 S0 主力冲刺');
    assert.ok(first.view.milestones.length >= 2);
    assert.equal(fetchCount, 0);

    updateLineageCharter({ cascadeId: 'hop-f1', op: 'setGoal', text: '用户锁定的权威目标' }, paths, opts);
    const msH0 = first.view.milestones[0];
    updateLineageCharter({ cascadeId: 'hop-f1', op: 'removeMilestone', id: msH0.id }, paths, opts);

    const red = await redistillLineageCharter({ cascadeId: 'hop-f1' }, paths, opts);
    assert.equal(red.ok, true);
    assert.equal(red.distilled, true);
    assert.equal(red.distillStatus, 'local');
    assert.equal(fetchCount, 0);
    assert.equal(red.view.effectiveGoal, '用户锁定的权威目标', 'explicit userGoalOverride must outrank local goal');
    assert.equal(red.view.milestones.some((m) => m.id === msH0.id), false, 'dismissed milestone stays dismissed');
    assert.ok(red.view.milestones.some((m) => m.text.includes('启动 S0 主力冲刺')));
  } finally {
    clearPendingHandoffNonces();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Live Lineage v4 Card UI renders hide-empty Escort Receipt, Verified Session Anchors, Workspace Truth & local refresh', async () => {
  const { JSDOM } = await import('jsdom');
  const { createLineageCharterCardView } = await import(pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'lineage-charter-card.mjs')).href);
  const dom = new JSDOM('<!DOCTYPE html><body></body>');
  const [prevWin, prevDoc] = [globalThis.window, globalThis.document];
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;

  try {
    const ops = [];
    const card = createLineageCharterCardView({ onMutate: async (patch) => { ops.push(patch); return true; } });
    dom.window.document.body.appendChild(card.el);
    card.render({
      cid: 'ui-v4-1', expanded: true, loading: false, isZh: true,
      view: {
        rootCid: 'ui-v4-0', cid: 'ui-v4-1', revision: 0, hopIndex: 1,
        hopNodes: [{ hopIndex: 0, cid: 'ui-v4-0', title: 'Root', isCurrent: false }, { hopIndex: 1, cid: 'ui-v4-1', title: 'Now', isCurrent: true }],
        effectiveGoal: '保持 S1.5 冻结并推进 S2',
        latestReceipt: { id: 'rcpt:cp3:1', kind: 'reanchor_injected', compactionNumber: 3, count: 1, items: [{ id: 'v4:veto:s15', kind: 'user_veto', statement: '严禁修改 S1.5 冻结权重', evidenceRef: '#S8' }] },
        v4Items: [
          { id: 'v4:veto:s15', kind: 'user_veto', statement: '严禁修改 S1.5 冻结权重', evidenceRef: '#S8' },
          { id: 'v4:dead:bs', kind: 'verified_dead_end', tried: 'GBS=512', whyFailed: 'OOM on 8x80GB', reopenIf: '启用 activation offload', evidenceRef: '#S12' },
          { id: 'v4:qa:lr', kind: 'quant_anchor', metricOrKey: 'lr', value: '1e-5', evidenceRef: '#S14' },
        ],
        repoPitfalls: [],
        workspaceTruth: { branch: 'feat/s2', topLevel: '/tmp/wt-s2', headSha: 'deadbeef', dirtyCount: 2, isWorktree: true },
      },
    });

    assert.equal(card.el.querySelector('.agy-hlb-distill-pill'), null);
    assert.equal(card.el.querySelector('.agy-hlb-sec-goal')?.hidden, true);
    assert.equal(card.el.querySelectorAll('input, textarea').length, 0);
    assert.equal(card.el.querySelector('.agy-hlb-sec-receipt')?.hidden, false);
    assert.equal(card.el.querySelector('.agy-hlb-receipt-title')?.textContent, '⚡ 压缩 #3 已补注 1 条原生摘要遗漏项');
    assert.equal(card.el.querySelector('.agy-hlb-sec-pitfalls')?.hidden, true);
    assert.equal(card.el.querySelectorAll('.agy-hlb-sec-anchors .agy-hlb-v4-item').length, 3);
    assert.match(card.el.querySelector('.agy-hlb-sec-anchors')?.textContent || '', /GBS=512 → OOM on 8x80GB/);
    assert.match(card.el.querySelector('.agy-hlb-sec-anchors')?.textContent || '', /重开条件：启用 activation offload/);
    assert.match(card.el.querySelector('.agy-hlb-sec-anchors')?.textContent || '', /lr = 1e-5/);
    assert.match(card.el.querySelector('.agy-hlb-truth-row')?.textContent || '', /⎇ feat\/s2/);
    assert.match(card.el.querySelector('.agy-hlb-truth-row')?.textContent || '', /2 项未提交/);

    card.el.querySelector('.agy-hlb-sec-receipt .agy-hlb-v4-act.is-dismiss')?.click();
    card.el.querySelector('.agy-hlb-sec-anchors .agy-hlb-v4-act.is-resolve')?.click();
    card.el.querySelector('.agy-hlb-redistill-btn')?.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(ops, [{ op: 'dismiss_v4_item', id: 'v4:veto:s15' }, { op: 'resolve_v4_item', id: 'v4:veto:s15' }, { op: 'redistill' }]);

    // Empty view hides all 5 content sections and shows single quiet empty note
    card.render({ cid: 'ui-v4-1', expanded: true, loading: false, isZh: true, view: { rootCid: 'ui-v4-1', cid: 'ui-v4-1', effectiveGoal: '', rootGoal: '', v4Items: [], hopNodes: [] } });
    for (const cls of ['.agy-hlb-sec-goal', '.agy-hlb-sec-receipt', '.agy-hlb-sec-anchors', '.agy-hlb-sec-pitfalls', '.agy-hlb-sec-hops']) {
      assert.equal(card.el.querySelector(cls)?.hidden, true);
    }
    assert.equal(card.el.querySelector('.agy-hlb-empty')?.hidden, false);
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    dom.window.close();
  }
});

test('Live Lineage v4 Card UI renders Repo Pitfall Radar (escort/dismiss), invalidates viewSig on quant_anchor edits, blocks v4 regex leakage & supports read-only legacy fallback', async () => {
  const { JSDOM } = await import('jsdom');
  const { createLineageCharterCardView, getHardFactCounts } = await import(pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'lineage-charter-card.mjs')).href);
  const { createHandoffLineageBarRuntime } = await import(pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'handoff-lineage-bar.mjs')).href);
  const dom = new JSDOM('<!DOCTYPE html><body><div class="chat-col"><div id="antigravity.agentSidePanelInputBox"></div></div></body>');
  const [prevWin, prevDoc] = [globalThis.window, globalThis.document];
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;

  try {
    // v4 summaries ignore old regex guardrailCount/tombstoneCount/pinnedTargetCount; schema-1 still falls back
    assert.deepEqual(getHardFactCounts({ schema: 4, v4ItemCount: 0, storageKey: 'cid--wt', guardrailCount: 3, tombstoneCount: 2, pinnedTargetCount: 1 }), { vetoCount: 0, deadEndCount: 0, quantCount: 0, total: 0 });
    assert.deepEqual(getHardFactCounts({ schema: 4, v4Counts: { user_veto: 1, verified_dead_end: 2, quant_anchor: 3 }, guardrailCount: 9 }), { vetoCount: 1, deadEndCount: 2, quantCount: 3, total: 6 });
    assert.deepEqual(getHardFactCounts({ schema: 1, guardrailCount: 2, tombstoneCount: 1, pinnedTargetCount: 1 }), { vetoCount: 2, deadEndCount: 1, quantCount: 1, total: 4 });

    const ops = [];
    const card = createLineageCharterCardView({ onMutate: async (patch) => { ops.push(patch); return true; } });
    dom.window.document.body.appendChild(card.el);
    const baseView = { rootCid: 'ui-radar-0', cid: 'ui-radar-1', schema: 4, revision: 1, hopIndex: 0, hopNodes: [], rootGoal: '', effectiveGoal: '', v4Items: [], repoPitfalls: [] };

    card.render({ cid: 'ui-radar-1', expanded: true, loading: false, isZh: false, view: baseView });
    assert.equal(card.el.querySelector('.agy-hlb-sec-pitfalls')?.hidden, true);
    assert.equal(card.el.querySelector('.agy-hlb-sec-anchors')?.hidden, true);

    card.render({
      cid: 'ui-radar-1', expanded: true, loading: false, isZh: false,
      view: {
        ...baseView,
        v4Items: [{ id: 'v4:qa:1', kind: 'quant_anchor', metricOrKey: 'video_gain', value: '>=2.0', evidenceRef: '#S4' }],
        repoPitfalls: [
          { id: 'pit:1', tried: 'pip install flash-attn', whyFailed: 'ABI mismatch', ageHours: 3, sourceCid: 'chat1111aaaa', escorted: false },
          { id: 'pit:2', tried: 'git push --tags', whyFailed: 'blocked by pre-push hook', ageHours: 1, sourceCid: 'chat2222bbbb', escorted: true },
        ],
      },
    });
    const secPit = card.el.querySelector('.agy-hlb-sec-pitfalls');
    assert.equal(secPit.hidden, false);
    const pitRows = [...secPit.querySelectorAll('.agy-hlb-v4-item')];
    assert.equal(pitRows.length, 2);
    assert.match(pitRows[0].textContent || '', /pip install flash-attn → ABI mismatch/);
    assert.match(pitRows[1].textContent || '', /Escorted ✓/);

    pitRows[0].querySelector('.agy-hlb-radar-btn')?.click();
    secPit.querySelector('.agy-hlb-sec-hdr .agy-hlb-radar-btn')?.click();
    pitRows[1].querySelector('.agy-hlb-v4-act.is-dismiss')?.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(ops, [{ op: 'escort_repo_pitfalls', ids: ['pit:1'], id: 'pit:1' }, { op: 'escort_repo_pitfalls' }, { op: 'dismiss_repo_pitfall', id: 'pit:2' }]);

    // Updating quant_anchor value (same count/revision) invalidates viewSig and re-renders
    card.render({ cid: 'ui-radar-1', expanded: true, loading: false, isZh: false, view: { ...baseView, v4Items: [{ id: 'v4:qa:1', kind: 'quant_anchor', metricOrKey: 'video_gain', value: '>=2.5', evidenceRef: '#S4' }] } });
    assert.equal(card.el.querySelector('.agy-hlb-sec-anchors .agy-hlb-v4-main')?.textContent, 'video_gain = >=2.5');
    assert.equal(secPit.hidden, true);

    // 1. Hop-0 schema:4 doc with v4Items: [] + old regex guardrails & raw Turn 1 rootGoal hides secGoal/secAnchors and renders clean empty note (ZH & EN)
    const noisyV4View = { ...baseView, rootGoal: '接下来我想关注的一个点...', effectiveGoal: '接下来我想关注的一个点...', guardrails: [{ id: 'g:old', rule: '旧正则误抓约束' }], tombstones: [{ id: 't:old', text: '旧死路' }], workspaceTruth: { branch: 'main', dirtyCount: 0 } };
    card.render({ cid: 'ui-radar-1', expanded: true, loading: false, isZh: true, view: noisyV4View });
    assert.equal(card.el.querySelector('.agy-hlb-sec-goal')?.hidden, true);
    assert.equal(card.el.querySelector('.agy-hlb-sec-anchors')?.hidden, true);
    assert.equal((card.el.textContent || '').includes('接下来我想关注的一个点'), false);
    assert.equal((card.el.textContent || '').includes('旧正则误抓约束'), false);
    assert.equal(card.el.querySelector('.agy-hlb-empty')?.hidden, false);
    assert.equal(card.el.querySelector('.agy-hlb-empty')?.textContent, '本会话暂无已验证硬事实 — 遇到明确否决、实证死路或关键指标时会自动捕获');
    card.render({ cid: 'ui-radar-1', expanded: true, loading: false, isZh: false, view: noisyV4View });
    assert.equal(card.el.querySelector('.agy-hlb-empty')?.textContent, 'No verified session anchors yet — captured automatically on user vetoes, verified dead-ends, or locked metrics');
    // Explicit userGoalOverride still renders in secGoal
    card.render({ cid: 'ui-radar-1', expanded: true, loading: false, isZh: true, view: { ...noisyV4View, userGoalOverride: '显式锁定目标' } });
    assert.equal(card.el.querySelector('.agy-hlb-sec-goal')?.hidden, false);
    assert.equal(card.el.querySelector('.agy-hlb-goal-text')?.textContent, '显式锁定目标');

    // 2. Genuine legacy schema:1 (isLegacyReadOnly: true) still renders read-only legacy items cleanly and dismisses with ptgt id
    ops.length = 0;
    card.render({ cid: 'ui-radar-1', expanded: true, loading: false, isZh: false, view: { ...baseView, schema: 1, isLegacyReadOnly: true, pinnedTargets: [{ id: 'ptgt:lat1', text: 'latency <= 25ms', hopIndex: 1 }] } });
    assert.equal(card.el.querySelector('.agy-hlb-sec-anchors')?.hidden, false);
    assert.equal(card.el.querySelector('.agy-hlb-sec-anchors .agy-hlb-v4-main')?.textContent, 'latency <= 25ms');
    card.el.querySelector('.agy-hlb-sec-anchors .agy-hlb-v4-act.is-dismiss')?.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(ops, [{ op: 'dismiss', id: 'ptgt:lat1' }]);

    // 3. Bar SNR: Hop-0 never renders raw Turn 1 rootGoal; radar-only Hop-0 with rootGoal collapses cleanly into 1-line radar strip
    const mainBox = dom.window.document.getElementById('antigravity.agentSidePanelInputBox');
    let barSignal = null;
    const barRt = createHandoffLineageBarRuntime({ handoffController: { getSignal: () => barSignal, fetchCharterView: () => Promise.resolve(), dismissStrip: () => {} } });
    try {
      // 3a. Manually opened empty Hop-0 schema:4 with old guardrailCount & raw rootGoal
      barSignal = { enabled: true, cid: 'hop0-snr', handedOff: false, handoffTarget: null, ancestors: [], charterForceVisible: true, charterSummary: { schema: 4, v4ItemCount: 0, vetoCount: 0, deadEndCount: 0, quantAnchorCount: 0, guardrailCount: 4, rootGoal: '接下来我想关注的一个点...', hasSignal: false }, charterView: noisyV4View, repoPitfalls: [] };
      barRt.write(null, { cid: 'hop0-snr', isZh: true, mainBox, handoff: barSignal });
      const barEl = dom.window.document.getElementById('agy-handoff-lineage-bar');
      assert.equal(barEl.getAttribute('data-lineage-mode'), 'charter');
      assert.equal(barEl.querySelector('.agy-hlb-tag')?.textContent, '硬事实');
      assert.equal(barEl.querySelector('.agy-hlb-prefix')?.hidden, true);
      assert.equal(barEl.querySelector('.agy-hlb-target')?.textContent, '暂无已验证硬事实');
      assert.equal(barEl.querySelector('.agy-hlb-chip-veto')?.hidden, true);
      assert.equal((barEl.textContent || '').includes('接下来我想关注的一个点'), false);
      barEl.querySelector('.agy-hlb-expand')?.click();
      assert.equal(barEl.querySelector('.agy-hlb-drawer .agy-hlb-empty')?.textContent, '本会话暂无已验证硬事实 — 遇到明确否决、实证死路或关键指标时会自动捕获');
      assert.equal(barEl.querySelector('.agy-hlb-drawer .agy-hlb-sec-anchors')?.hidden, true);

      // 3b. Hop-0 with verified hard-fact counts hides prefix/target (compact chips only); DISCUSS_PENDING shows alignment copy
      barSignal = { ...barSignal, cid: 'hop0-v4', charterSummary: { schema: 4, v4ItemCount: 1, vetoCount: 1, deadEndCount: 0, quantAnchorCount: 0, rootGoal: '接下来我想关注的一个点...', hasSignal: true } };
      barRt.write(null, { cid: 'hop0-v4', isZh: true, mainBox, handoff: barSignal });
      assert.equal(barEl.querySelector('.agy-hlb-target')?.hidden, true);
      assert.equal(barEl.querySelector('.agy-hlb-text')?.classList.contains('is-compact'), true);
      assert.equal(barEl.querySelector('.agy-hlb-chip-veto')?.textContent, '1 否决');
      barSignal = { ...barSignal, cid: 'hop0-disc', charterSummary: { schema: 4, v4ItemCount: 0, vetoCount: 0, deadEndCount: 0, quantAnchorCount: 0, phase: 'DISCUSS_PENDING', rootGoal: '接下来我想关注的一个点...', hasSignal: true } };
      barRt.write(null, { cid: 'hop0-disc', isZh: true, mainBox, handoff: barSignal });
      assert.equal(barEl.querySelector('.agy-hlb-target')?.textContent, '等待讨论确认方案');

      // 3c. Radar-only Hop-0 with raw rootGoal + old guardrailCount still collapses cleanly into 1-line radar strip
      barSignal = { enabled: true, cid: 'hop0-radar', handedOff: false, handoffTarget: null, ancestors: [], charterForceVisible: false, charterSummary: { schema: 4, v4ItemCount: 0, vetoCount: 0, deadEndCount: 0, quantAnchorCount: 0, guardrailCount: 3, rootGoal: '接下来我想关注的一个点...', hasSignal: false }, repoPitfalls: [{ id: 'pit:r1', tried: 'bad flag', whyFailed: 'crash', escorted: false }] };
      barRt.write(null, { cid: 'hop0-radar', isZh: true, mainBox, handoff: barSignal });
      assert.equal(barEl.querySelector('.agy-hlb-top')?.hidden, true);
      assert.equal(barEl.querySelector('.agy-hlb-radar-bar')?.hidden, false);
      assert.equal(barEl.querySelector('.agy-hlb-dismiss')?.parentElement, barEl.querySelector('.agy-hlb-radar-actions'));
      assert.equal((barEl.textContent || '').includes('接下来我想关注的一个点'), false);
    } finally {
      barRt.dispose();
    }
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    dom.window.close();
  }
});

test('anchors-pill fetches getAnchorsStatus on route switch and mounts #agy-handoff-lineage-bar even while timer-waiting/busy', async () => {
  const { JSDOM } = await import('jsdom');
  const { createAnchorsPillRuntime } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'anchors-pill.mjs')).href
  );
  const { createHandoffLineageBarRuntime } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'handoff-lineage-bar.mjs')).href
  );

  const cid = 'hop-timer-bar-5';
  const dom = new JSDOM(
    `<!DOCTYPE html><html data-ag-ux-lang="zh-CN"><body>
      <div id="root"><div id="sb-host"></div></div>
      <div data-testid="conversation-view">
        <div data-testid="idle-status-text">Waiting for timer</div>
      </div>
      <div class="chat-col">
        <div id="antigravity.agentSidePanelInputBox">
          <div data-lexical-editor="true"></div>
          <div class="agy-composer-footer"><div><button type="button">+</button></div></div>
        </div>
      </div>
    </body></html>`,
    { url: `http://localhost/c/${cid}` }
  );
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  const prevLsDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;
  Object.defineProperty(globalThis, 'localStorage', { value: dom.window.localStorage, configurable: true, writable: true });

  try {
    const idleNode = dom.window.document.querySelector('[data-testid="idle-status-text"]');
    Object.defineProperty(idleNode, 'offsetParent', {
      value: dom.window.document.body,
      configurable: true,
    });
    const mockStore = {
      getState: () => ({
        trajectorySummaries: {
          summaries: {
            [cid]: {
              status: 1,
              notFullyIdle: true,
              backgroundTaskCount: 1,
              hasRunningSubagents: false,
              hasActiveChildren: false,
              waitingSteps: [],
            },
          },
        },
      }),
    };
    dom.window.document.getElementById('sb-host').__reactFiber$mock = {
      memoizedProps: { store: mockStore },
      return: null,
    };

    let fetchCalls = 0;
    dom.window.__agProjectCall = async (action, payload) => {
      if ((action === 'anchors.status.get' || action === 'getAnchorsStatus') && payload?.cascadeId === cid) {
        fetchCalls += 1;
        return {
          ok: true,
          compactionCount: 4,
          handoffRecommended: true,
          handoffLineage: {
            ancestors: [{ cid: 'hop-timer-bar-0', title: 'Root Cron Task', hopIndex: 0 }],
            hopIndex: 1,
            rootCid: 'hop-timer-bar-0',
          },
          charterSummary: {
            rootCid: 'hop-timer-bar-0',
            cid,
            revision: 0,
            hopIndex: 1,
            hopCount: 2,
            rootGoal: 'Keep monitoring with cron',
            milestoneDone: 1,
            milestoneTotal: 2,
            guardrailCount: 1,
            tombstoneCount: 0,
            phase: 'EXECUTING',
          },
          repoRoot: '/tmp/repo',
        };
      }
      return { ok: false };
    };
    dom.window.__agClaudeUxBridge = {
      resolveActiveConversationContext: (id) => ({ cid: id, repoRoot: '/tmp/repo', title: 'Timer Hop' }),
      getConversationInfo: () => ({ storeReady: true, exists: true, archived: false, title: 'Root Cron Task' }),
    };

    const prefsStub = { get: () => ({ autonomyProfile: 'fleet', anchorsMode: 'semi' }) };
    let barRt = null;
    const anchorsRt = createAnchorsPillRuntime({
      studioPrefs: prefsStub,
      onStateChange: () => barRt?.sync?.(),
    });
    barRt = createHandoffLineageBarRuntime({ handoffController: anchorsRt });

    try {
      anchorsRt.sync();
      await new Promise((r) => setTimeout(r, 30));
      barRt.sync();

      assert.equal(fetchCalls, 1, 'fetches getAnchorsStatus immediately on route switch despite timer wait');
      const bar = dom.window.document.getElementById('agy-handoff-lineage-bar');
      assert.ok(bar);
      assert.equal(bar.hidden, false);
      assert.equal(bar.getAttribute('data-lineage-mode'), 'ancestor');
      assert.match(bar.textContent || '', /Root Cron Task/);
      assert.equal((bar.textContent || '').includes('Keep monitoring with cron'), false);
    } finally {
      barRt.dispose();
      anchorsRt.dispose();
    }
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
    if (prevLsDesc) Object.defineProperty(globalThis, 'localStorage', prevLsDesc);
    else delete globalThis.localStorage;
    dom.window.close();
  }
});

test('Switching back to dismissed expanded multi-hop charter never flashes charter bar; non-dismissed lineage bar stays warm via SWR & dismiss notifies step-plan stacking', async () => {
  const { JSDOM } = await import('jsdom');
  const { createAnchorsPillRuntime } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'anchors-pill.mjs')).href
  );
  const { createHandoffLineageBarRuntime } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'handoff-lineage-bar.mjs')).href
  );

  const cidA = 'hop-dismissed-7';
  const cidB = 'hop-other-1';
  const dom = new JSDOM(
    `<!DOCTYPE html><html data-ag-ux-lang="zh-CN"><body>
      <div class="chat-col">
        <div id="antigravity.agentSidePanelInputBox">
          <div data-lexical-editor="true"></div>
          <div class="agy-composer-footer"><div><button type="button">+</button></div></div>
        </div>
      </div>
    </body></html>`,
    { url: `http://localhost/c/${cidA}` }
  );
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  const prevLsDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;
  Object.defineProperty(globalThis, 'localStorage', { value: dom.window.localStorage, configurable: true, writable: true });

  try {
    let resolvePendingStatusA = null;
    let delayNextStatusA = false;
    const statusPayloadA = {
      ok: true,
      compactionCount: 3,
      handoffRecommended: true,
      handoffLineage: {
        ancestors: [{ cid: 'hop-dismissed-6', title: 'Parent Hop 6', hopIndex: 6 }],
        hopIndex: 7,
        rootCid: 'hop-dismissed-0',
      },
      charterSummary: {
        rootCid: 'hop-dismissed-0',
        cid: cidA,
        revision: 2,
        hopIndex: 7,
        hopCount: 8,
        rootGoal: 'Keep multi-hop charter hidden after dismiss',
        milestoneDone: 7,
        milestoneTotal: 8,
        guardrailCount: 5,
        tombstoneCount: 3,
        phase: 'EXECUTING',
        hasUserEdits: true,
      },
      repoRoot: '/tmp/repo',
    };

    dom.window.__agProjectCall = (action, payload) => {
      if (action === 'anchors.status.get' || action === 'getAnchorsStatus') {
        if (payload?.cascadeId === cidA) {
          if (delayNextStatusA) {
            return new Promise((resolve) => {
              resolvePendingStatusA = () => resolve(statusPayloadA);
            });
          }
          return Promise.resolve(statusPayloadA);
        }
        return Promise.resolve({ ok: true, compactionCount: 0, handoffLineage: null, repoRoot: '/tmp/repo' });
      }
      if (action === 'anchors.charter.get' || action === 'getLineageCharter') {
        return Promise.resolve({
          ok: true,
          summary: statusPayloadA.charterSummary,
          view: {
            rootCid: 'hop-dismissed-0',
            cid: cidA,
            revision: 2,
            hopIndex: 7,
            hopNodes: [
              { hopIndex: 6, cid: 'hop-dismissed-6', title: 'Parent Hop 6', isCurrent: false },
              { hopIndex: 7, cid: cidA, title: 'Current Hop 7', isCurrent: true },
            ],
            rootGoal: 'Keep multi-hop charter hidden after dismiss',
            effectiveGoal: 'Keep multi-hop charter hidden after dismiss',
            phase: 'EXECUTING',
            milestones: [{ id: 'ms:1', text: 'Step 1', status: 'done' }],
            guardrails: [],
            tombstones: [],
            chainArtifacts: [],
          },
        });
      }
      return Promise.resolve({ ok: false });
    };
    dom.window.__agClaudeUxBridge = {
      resolveActiveConversationContext: (id) => ({ cid: id, repoRoot: '/tmp/repo', title: 'Hop' }),
      getConversationInfo: () => ({ storeReady: true, exists: true, archived: false, title: 'Parent Hop 6' }),
    };

    const prefsStub = { get: () => ({ autonomyProfile: 'guarded', anchorsMode: 'semi' }) };
    let visNotifications = 0;
    let barRt = null;
    const anchorsRt = createAnchorsPillRuntime({
      studioPrefs: prefsStub,
      onStateChange: () => barRt?.sync?.(),
    });
    barRt = createHandoffLineageBarRuntime({
      handoffController: anchorsRt,
      onVisibilityChange: () => {
        visNotifications += 1;
      },
    });

    try {
      // 1. Open Hop-7, expand Live Lineage Charter drawer, then dismiss it via ×
      anchorsRt.sync();
      await new Promise((r) => setTimeout(r, 25));
      barRt.sync();
      const bar = dom.window.document.getElementById('agy-handoff-lineage-bar');
      assert.ok(bar && !bar.hidden);
      assert.equal(bar.getAttribute('data-lineage-mode'), 'ancestor');

      bar.querySelector('.agy-hlb-expand').click();
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(bar.getAttribute('data-expanded'), '1');
      assert.equal(bar.querySelector('.agy-hlb-drawer').hidden, false);

      const visBeforeDismiss = visNotifications;
      bar.querySelector('.agy-hlb-dismiss').click();
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(bar.hidden, true);
      assert.ok(visNotifications > visBeforeDismiss, 'dismiss notifies stacking listeners after hiding');

      // 2. Switch to chat B, then switch back to chat A while getAnchorsStatus is still pending:
      //    charter bar MUST stay hidden (no 任务宪章 flash, no drawer re-expansion).
      dom.window.history.replaceState({}, '', `/c/${cidB}`);
      anchorsRt.sync();
      barRt.sync();
      await new Promise((r) => setTimeout(r, 15));

      delayNextStatusA = true;
      dom.window.history.replaceState({}, '', `/c/${cidA}`);
      anchorsRt.sync();
      barRt.sync();
      assert.equal(bar.hidden, true, 'must NOT flash charter bar while status RPC is pending');
      assert.equal(bar.querySelector('.agy-hlb-drawer').hidden, true, 'drawer must stay hidden after prior dismiss');

      resolvePendingStatusA?.();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(bar.hidden, true, 'remains hidden once ancestor status resolves');

      // 3. For a non-dismissed lineage chat (cidC), SWR keeps the bar visible without hide-then-pop-in flash on A->B->A
      const cidC = 'hop-active-2';
      dom.window.__agProjectCall = (action, payload) => {
        if ((action === 'anchors.status.get' || action === 'getAnchorsStatus') && payload?.cascadeId === cidC) {
          if (delayNextStatusA) {
            return new Promise((resolve) => {
              resolvePendingStatusA = () =>
                resolve({
                  ok: true,
                  compactionCount: 2,
                  handoffLineage: { ancestors: [{ cid: 'hop-active-1', title: 'Hop 1', hopIndex: 1 }], hopIndex: 2 },
                  charterSummary: { rootGoal: 'Active SWR goal', milestoneDone: 1, milestoneTotal: 2 },
                  repoRoot: '/tmp/repo',
                });
            });
          }
          return Promise.resolve({
            ok: true,
            compactionCount: 2,
            handoffLineage: { ancestors: [{ cid: 'hop-active-1', title: 'Hop 1', hopIndex: 1 }], hopIndex: 2 },
            charterSummary: { rootGoal: 'Active SWR goal', milestoneDone: 1, milestoneTotal: 2 },
            repoRoot: '/tmp/repo',
          });
        }
        return Promise.resolve({ ok: true, compactionCount: 0, handoffLineage: null, repoRoot: '/tmp/repo' });
      };

      delayNextStatusA = false;
      dom.window.history.replaceState({}, '', `/c/${cidC}`);
      anchorsRt.sync();
      await new Promise((r) => setTimeout(r, 25));
      barRt.sync();
      assert.equal(bar.hidden, false);

      dom.window.history.replaceState({}, '', `/c/${cidB}`);
      anchorsRt.sync();
      barRt.sync();
      assert.equal(bar.hidden, true);

      delayNextStatusA = true;
      dom.window.history.replaceState({}, '', `/c/${cidC}`);
      anchorsRt.sync();
      barRt.sync();
      assert.equal(bar.hidden, false, 'SWR keeps visited lineage bar immediately visible without hiding while revalidating');
      resolvePendingStatusA?.();
    } finally {
      barRt.dispose();
      anchorsRt.dispose();
    }
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
    if (prevLsDesc) Object.defineProperty(globalThis, 'localStorage', prevLsDesc);
    else delete globalThis.localStorage;
    dom.window.close();
  }
});

test('Pillar 1 charter-evidence: fork tip resolution (.db/.db-wal/transcript/edge.ts), circular/single-hop safety, Jaccard & race-free merge', () => {
  clearPendingHandoffNonces();
  const { root, stateDir, brainDir, conversationsDir } = createTempHandoffEnv('agy-charter-ev-');
  const opts = { stateDir, brainDir, conversationsDir };
  try {
    // 1. Single-hop (lineage === null)
    const single = resolveLineageChainTip('solo-cid-1', null, { brainDir, conversationsDir, opts });
    assert.equal(single.rootCid, 'solo-cid-1');
    assert.equal(single.tipCid, 'solo-cid-1');
    assert.equal(single.isAncestorView, false);
    assert.deepEqual(single.tipHopChainCids, ['solo-cid-1']);

    // 2. Forked directChildren: fallback to edge.ts when no files exist, then newest mtime across .db/.db-wal/transcript wins
    registerPendingHandoffNonce({ nonce: 'aa000001', fromCid: 'fork-root', compactionCount: 2 });
    recordHandoffLineage({ fromCid: 'fork-root', toCid: 'fork-b1', nonce: 'aa000001', fromTitle: 'Root', title: 'Branch 1', ts: 1000 }, opts);
    registerPendingHandoffNonce({ nonce: 'aa000002', fromCid: 'fork-root', compactionCount: 2 });
    recordHandoffLineage({ fromCid: 'fork-root', toCid: 'fork-b2', nonce: 'aa000002', fromTitle: 'Root', title: 'Branch 2', ts: 2000 }, opts);
    registerPendingHandoffNonce({ nonce: 'aa000003', fromCid: 'fork-b1', compactionCount: 2 });
    recordHandoffLineage({ fromCid: 'fork-b1', toCid: 'fork-b1-leaf', nonce: 'aa000003', title: 'Branch 1 Leaf', ts: 1500 }, opts);

    // Without disk files, edge.ts picks fork-b2 (2000 > 1000)
    const byTs = resolveLineageChainTip('fork-root', undefined, { brainDir, conversationsDir, opts });
    assert.equal(byTs.tipCid, 'fork-b2');
    assert.equal(byTs.isAncestorView, true);

    // Now give fork-b2 an older transcript mtime and fork-b1 a newer .db-wal mtime -> fork-b1 -> fork-b1-leaf wins!
    const b2Tx = path.join(brainDir, 'fork-b2', '.system_generated', 'logs', 'transcript_full.jsonl');
    fs.mkdirSync(path.dirname(b2Tx), { recursive: true });
    fs.writeFileSync(b2Tx, '{"step_index":1}\n', 'utf8');
    fs.utimesSync(b2Tx, new Date(1_700_000_010_000), new Date(1_700_000_010_000));

    const b1Wal = path.join(conversationsDir, 'fork-b1.db-wal');
    fs.writeFileSync(b1Wal, 'wal-bytes', 'utf8');
    fs.utimesSync(b1Wal, new Date(1_700_000_050_000), new Date(1_700_000_050_000));

    const byMtime = resolveLineageChainTip('fork-root', undefined, { brainDir, conversationsDir, opts });
    assert.equal(byMtime.tipCid, 'fork-b1-leaf');
    assert.deepEqual(byMtime.tipHopChainCids, ['fork-root', 'fork-b1', 'fork-b1-leaf']);
    assert.equal(byMtime.isAncestorView, true);

    // 3. Circular lineage terminates safely
    registerPendingHandoffNonce({ nonce: 'cc000001', fromCid: 'cyc-a', compactionCount: 1 });
    recordHandoffLineage({ fromCid: 'cyc-a', toCid: 'cyc-b', nonce: 'cc000001', title: 'B' }, opts);
    registerPendingHandoffNonce({ nonce: 'cc000002', fromCid: 'cyc-b', compactionCount: 1 });
    recordHandoffLineage({ fromCid: 'cyc-b', toCid: 'cyc-a', nonce: 'cc000002', title: 'Back A' }, opts);
    const cycRes = resolveLineageChainTip('cyc-a', undefined, { brainDir, conversationsDir, opts });
    assert.equal(cycRes.tipHopChainCids.length, 2);

    // 4. Token set & Jaccard similarity (UUID strip, CJK 2-grams, 1-char CJK, ASCII >=2)
    const tokSingleCjk = computeTextTokenSet('跑 S2');
    assert.equal(tokSingleCjk.has('跑'), true);
    assert.equal(tokSingleCjk.has('s2'), true);
    assert.ok(
      textJaccard(
        '完成 MME-RealWorld full 全量下载与校验 (11111111-2222-3333-4444-555555555555)',
        '完成 MME-RealWorld full 全量下载和校验 [chat]'
      ) >= 0.6
    );

    // 5. inheritStableDistilledIds & mergeDistilledSummaryIntoDoc
    const prevDoc = {
      schema: 1,
      rootCid: 'fork-root',
      rootUserGoal: 'Existing root goal',
      userGoalOverride: 'User goal override must survive',
      revision: 4,
      hopWatermarks: { 'fork-root': { offset: 120, size: 120 } },
      hopEvidenceCache: { 'fork-root': { size: 120, evidence: { hop: 'H0' } } },
      userGuardrails: [{ id: 'grd:u:1', rule: 'User rule', createdAtMs: 1 }],
      userTombstones: [{ id: 'tomb:u:1', text: 'User tomb', createdAtMs: 1 }],
      milestones: [
        { id: 'dms:H0:orig1', stage: 'H0', text: '完成 MME-RealWorld full 全量下载与校验', status: 'done', hopIndex: 0, source: 'distilled', updatedAtMs: 777 },
      ],
      dismissedIds: ['dms:H1:gone'],
      dismissedTexts: ['严禁使用 mmerealworld_lite 评测数据集', { id: 'dtomb:old', text: 'Old falsified lr=1e-2 run' }],
      phaseOverride: 'DISCUSS_PENDING',
      derivedSummary: {
        distillVersion: CHARTER_DISTILL_VERSION,
        milestones: [
          { id: 'dms:H0:orig1', stage: 'H0', text: '完成 MME-RealWorld full 全量下载与校验', status: 'pending', hopIndex: 0, source: 'distilled', updatedAtMs: 0 },
        ],
        guardrails: ['保持 S1-S2 配置冻结不变推进 S0'],
        guardrailIds: { '保持 S1-S2 配置冻结不变推进 S0': 'dgrd:stable-grd-1' },
        tombstones: ['放弃 S1.5 前继续迭代 baseline 参数'],
        tombstoneIds: { '放弃 S1.5 前继续迭代 baseline 参数': 'dtomb:stable-tomb-1' },
      },
    };
    const nextDistilled = {
      distillVersion: CHARTER_DISTILL_VERSION,
      evidenceHash: 'abc123',
      goal: 'New distilled goal',
      milestones: [
        { id: 'dms:H0:reworded', stage: 'H0', text: '完成 MME-RealWorld full 全量下载和校验', status: 'active', hopIndex: 0, source: 'distilled' },
        { id: 'dms:H1:new', stage: 'H1', text: '启动 64 卡 S2 训练', status: 'active', hopIndex: 1, source: 'distilled' },
      ],
      guardrails: ['保持 S1-S2 配置冻结不变并推进 S0', '严禁使用 mmerealworld_lite 数据集进行评测'],
      tombstones: ['放弃 S1.5 前继续迭代 baseline 超参数', 'Old falsified lr=1e-2 training run'],
    };

    const merged = mergeDistilledSummaryIntoDoc(prevDoc, {
      distilled: nextDistilled,
      rootUserGoal: 'Should not overwrite existing goal',
      now: 999999,
    });
    assert.equal(merged.rootUserGoal, 'Existing root goal');
    assert.equal(merged.userGoalOverride, 'User goal override must survive');
    assert.equal(merged.revision, 4);
    assert.deepEqual(merged.hopWatermarks, prevDoc.hopWatermarks);
    assert.deepEqual(merged.hopEvidenceCache, prevDoc.hopEvidenceCache);
    assert.equal(merged.phaseOverride, 'DISCUSS_PENDING');
    assert.equal(merged.updatedAtMs, 999999);
    assert.equal(merged.derivedSummary.milestones[0].id, 'dms:H0:orig1', 'inherits stable milestone ID across wording tweak');
    assert.equal(merged.derivedSummary.milestones[0].updatedAtMs, 777);
    assert.deepEqual(merged.derivedSummary.guardrails, ['保持 S1-S2 配置冻结不变并推进 S0']);
    assert.equal(merged.derivedSummary.guardrailIds['保持 S1-S2 配置冻结不变并推进 S0'], 'dgrd:stable-grd-1');
    assert.deepEqual(merged.derivedSummary.tombstones, ['放弃 S1.5 前继续迭代 baseline 超参数']);
    assert.equal(merged.derivedSummary.tombstoneIds['放弃 S1.5 前继续迭代 baseline 超参数'], 'dtomb:stable-tomb-1');
    assert.equal(
      inheritStableDistilledIds(nextDistilled, prevDoc).guardrails.some((g) => g.includes('mmerealworld_lite')),
      false,
      'dismissedTexts filters reworded guardrail'
    );
  } finally {
    clearPendingHandoffNonces();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Pillar 1 charter-distill & lineage-charter: O(1) sealed cache, 9-hop local projection, ancestor view, dismissedTexts & overflow isolation', async () => {
  clearPendingHandoffNonces();
  const { root, stateDir, brainDir, conversationsDir } = createTempHandoffEnv('agy-charter-p1-');
  const configFile = path.join(root, 'suggestions-cfg.json');
  fs.writeFileSync(configFile, JSON.stringify({ apiKey: 'test-key-p1-1234', model: 'gemini-3.8-flash' }), 'utf8');

  let fetchCalls = 0;
  const charterFetchImpl = async () => {
    fetchCalls += 1;
    throw new Error('flash_retired_zero_egress');
  };
  const opts = { stateDir, brainDir, conversationsDir, configFile, charterFetchImpl };
  const paths = { stateDir, brainDir, conversationsDir };
  const writeTx = (cid, steps) => {
    const dir = path.join(brainDir, cid, '.system_generated', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'transcript_full.jsonl'), `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`, 'utf8');
  };

  try {
    // 1. 9-hop chain + GUARDRAIL_CUE_RE ("考虑要不要") + KV supersession for tombstone check
    for (let i = 0; i < 9; i += 1) {
      const cid = `h9-${i}`;
      const steps =
        i === 0
          ? [
              { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>Build 9-hop trainer; 不要直接开启未经验证的脚本</USER_REQUEST>' },
              { step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>当前推理端口设为 PORT=8080</USER_REQUEST>' },
              { step_index: 3, source: 'SYSTEM', type: 'CHECKPOINT', content: `## Progress\n- Completed hop ${i} tasks` },
            ]
          : [
              { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: `<USER_REQUEST>Execute phase ${i} training run</USER_REQUEST>` },
              { step_index: 2, source: 'SYSTEM', type: 'CHECKPOINT', content: `## Progress\n- Completed hop ${i} tasks` },
            ];
      writeTx(cid, steps);
      if (i > 0) {
        registerPendingHandoffNonce({ nonce: `9000000${i}`, fromCid: `h9-${i - 1}`, compactionCount: 2 });
        recordHandoffLineage({ fromCid: `h9-${i - 1}`, toCid: cid, nonce: `9000000${i}`, fromTitle: `Hop ${i - 1}`, title: `Hop ${i}` }, opts);
      }
    }

    writeTx('h9-8', [
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>我现在还在考虑要不要调整批大小</USER_REQUEST>' },
      { step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>改为 PORT=9090，先跑 9-hop 最终校验</USER_REQUEST>' },
      { step_index: 3, source: 'SYSTEM', type: 'CHECKPOINT', content: '## Progress\n- Completed hop 8 checkpoint' },
      { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Streaming assistant tail', tool_calls: [{ name: 'update_steps', args: { steps: [{ title: 'Live step alpha', status: 'in_progress' }] } }] },
    ]);

    const t0 = 1_796_000_000_000;
    const firstBuilt = syncAndBuildLineageCharter('h9-8', paths, { persist: true, opts: { ...opts, now: t0 } });
    assert.equal(firstBuilt.guardrails.some((g) => g.rule.includes('考虑要不要调整批大小')), false, 'GUARDRAIL_CUE_RE must not false-positive on 考虑要不要');
    assert.match(firstBuilt.charterMarkdown, /\*\*Original Root Goal \(Hop 0 `h9-0`\)\*\*/);
    assert.equal(firstBuilt.distillStatus, 'local');
    assert.equal(firstBuilt.currentState, 'Live step alpha');
    assert.equal(fetchCalls, 0);

    const h9TipStorage = resolveCharterStorageContext('h9-8', paths);
    const storedDoc = JSON.parse(fs.readFileSync(h9TipStorage.charterFile, 'utf8'));
    assert.equal(storedDoc.schema, 4);
    assert.ok(storedDoc.hopEvidenceCache['h9-0']?.evidence?.fullCid === 'h9-0', 'persists sealed hopEvidenceCache in lineage-v4');

    // Verify O(1) sealed cache reuse via collectChainDistillEvidence
    const h0Size = fs.statSync(path.join(brainDir, 'h9-0', '.system_generated', 'logs', 'transcript_full.jsonl')).size;
    const sentinelEv = collectChainDistillEvidence(firstBuilt.tipHopNodes, paths, {
      cachedDigests: {
        'h9-0': {
          size: h0Size,
          evidence: {
            hop: 'H0', hopIndex: 0, cid: 'h9-0', fullCid: 'h9-0', title: 'Sentinel Cached Title', isCurrent: false,
            checkpoint: { overview: 'CACHED_SENTINEL', doneBullets: [], nextBullets: [], constraintBullets: [] },
            latestSteps: [], userTurns: ['cached turn'], totalUserTurns: 1, assistantTail: '', artifacts: [],
          },
        },
      },
    });
    assert.equal(sentinelEv.hops[0].checkpoint.overview, 'CACHED_SENTINEL', 'reuses sealed hop evidence when file size matches');
    assert.equal(sentinelEv.updatedDigests['h9-0'], undefined, 'cache hit omits unchanged sealed hop from updatedDigests');

    // 2. Live update_steps updates currentState deterministically with zero HTTP calls
    writeTx('h9-8', [
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>我现在还在考虑要不要调整批大小</USER_REQUEST>' },
      { step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>改为 PORT=9090，先跑 9-hop 最终校验</USER_REQUEST>' },
      { step_index: 3, source: 'SYSTEM', type: 'CHECKPOINT', content: '## Progress\n- Completed hop 8 checkpoint' },
      { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Brand new streaming reply', tool_calls: [{ name: 'update_steps', args: { steps: [{ title: 'Live step beta', status: 'in_progress' }] } }] },
    ]);
    const volatileRes = syncAndBuildLineageCharter('h9-8', paths, { persist: true, opts: { ...opts, now: t0 + 60_000 } });
    assert.equal(volatileRes.currentState, 'Live step beta');
    assert.equal(fetchCalls, 0);

    // 3. Ancestor view (viewing h9-2) resolves full 9-hop tip view without mutating h9-8
    const ancView = buildCharterViewModel('h9-2', paths, { opts: { ...opts, now: t0 + 90_000 } });
    assert.equal(ancView.view.isAncestorView, true);
    assert.equal(ancView.view.tipCid, 'h9-8');
    assert.equal(ancView.view.hopIndex, 2);
    assert.equal(ancView.view.hopNodes.length, 9);
    assert.equal(ancView.view.hopNodes[2].isCurrent, true);

    // 4. 10th hop + dismissing guardrail/tombstone stores dismissedTexts & prevents resurrection across redistill
    registerPendingHandoffNonce({ nonce: '90000009', fromCid: 'h9-8', compactionCount: 2 });
    recordHandoffLineage({ fromCid: 'h9-8', toCid: 'h9-9', nonce: '90000009', fromTitle: 'Hop 8', title: 'Hop 9' }, opts);
    writeTx('h9-9', [
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>Finalize hop 9 release</USER_REQUEST>' },
    ]);
    const h9DocBefore = syncAndBuildLineageCharter('h9-9', paths, { persist: true, opts });
    const grd0 = h9DocBefore.mergedGuardrails.find((g) => g.rule.includes('不要直接开启未经验证的脚本'));
    const tomb0 = h9DocBefore.tombstones[0];
    assert.ok(grd0 && tomb0, 'auto guardrail and superseded decision tombstone extracted locally');
    updateLineageCharter({ cascadeId: 'h9-9', op: 'removeGuardrail', id: grd0.id }, paths, opts);
    updateLineageCharter({ cascadeId: 'h9-9', op: 'removeTombstone', id: tomb0.id }, paths, opts);
    const h99Storage = resolveCharterStorageContext('h9-9', paths);
    const savedAfterRm = JSON.parse(fs.readFileSync(h99Storage.charterFile, 'utf8'));
    assert.ok(savedAfterRm.dismissedTexts.includes(grd0.rule));
    assert.ok(savedAfterRm.dismissedTexts.includes(tomb0.text));

    const redistilled = await redistillLineageCharter({ cascadeId: 'h9-9' }, paths, { ...opts, now: t0 + 35 * 60 * 1000 });
    assert.equal(redistilled.ok, true);
    assert.equal(redistilled.distillStatus, 'local');
    assert.equal(redistilled.view.hopNodes.length, 10);
    assert.equal(redistilled.view.guardrails.some((g) => g.rule.includes('不要直接开启未经验证的脚本')), false, 'dismissedTexts prevents guardrail resurrection');
    assert.equal(redistilled.view.tombstones.some((t) => t.id === tomb0.id), false, 'dismissedTexts prevents tombstone resurrection');
    assert.equal(fetchCalls, 0);

    // Verify sanitizeDistilledCharterPayload cap directly for 9-hop full rebuild
    const capCheck = sanitizeDistilledCharterPayload(
      {
        goal: '9-hop goal',
        currentState: '9-hop state',
        milestones: Array.from({ length: 12 }, (_, i) => ({
          stage: i < 9 ? `H${i}` : 'Next',
          title: `Milestone step number ${i}`,
          status: i < 8 ? 'done' : 'active',
        })),
        guardrails: ['Rule A'],
        tombstones: ['Dead B'],
      },
      { evidenceHash: 'cap123', hopCount: 9, tipHopIndex: 8 }
    );
    assert.equal(capCheck.milestones.length, 12);
    assert.equal(capCheck.sealedUpToHop, 7);
    assert.equal(capCheck.sealedMilestones.length, 8);

    // 5. Overflow MAX_STORED_DECISIONS (24) across ancestors -> opening H2 must NOT resurrect pruned ancestor decisions or supersede newer tip decisions
    const overflowDecisions = Array.from({ length: 28 }, (_, k) => ({
      hopCid: k < 4 ? 'h9-2' : 'h9-9',
      stepIdx: 100 + k,
      topicKey: 'batch_size_choice',
      userVerdict: `Decision ${k}`,
      proposalAnchor: `Option ${k}`,
      isPivot: true,
      supersededBy: k < 27 ? `h9-9#${100 + k + 1}` : '',
    }));
    writeTx('h9-2', [
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>Use option old</USER_REQUEST>' },
      { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Option A: batch=16\nWait for confirmation?' },
      { step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>改为选批大小 16</USER_REQUEST>' },
      { step_index: 4, source: 'SYSTEM', type: 'CHECKPOINT', content: '## Progress\n- Hop 2 locked' },
    ]);
    const h2OverflowSize = fs.statSync(path.join(brainDir, 'h9-2', '.system_generated', 'logs', 'transcript_full.jsonl')).size;
    const h2DocPath = resolveCharterStorageContext('h9-2', paths).charterFile;
    const preOverflowDoc = JSON.parse(fs.readFileSync(h2DocPath, 'utf8'));
    preOverflowDoc.hopWatermarks['h9-2'] = { offset: h2OverflowSize, size: h2OverflowSize };
    preOverflowDoc.decisions = overflowDecisions.slice(-24);
    fs.writeFileSync(h2DocPath, `${JSON.stringify(preOverflowDoc, null, 2)}\n`, 'utf8');

    const ancOverflowView = buildCharterViewModel('h9-2', paths, { opts: { ...opts, now: t0 + 36 * 60 * 1000 } });
    const postOverflowDoc = JSON.parse(fs.readFileSync(h2DocPath, 'utf8'));
    assert.equal(postOverflowDoc.decisions.some((d) => d.hopCid === 'h9-2' && d.stepIdx === 3), false, 'ancestor view must not resurrect pruned ancestor decisions');
    const latestTipDec = postOverflowDoc.decisions.find((d) => d.hopCid === 'h9-9' && d.stepIdx === 127);
    assert.equal(latestTipDec?.supersededBy, '', 'tip decision must never be marked superseded by an older ancestor decision');
    assert.ok(ancOverflowView.view);
  } finally {
    clearPendingHandoffNonces();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('A3 Charter Quantitative Target Retention: strict USER_EXPLICIT extraction, noise exclusion, in-place override, Flash retention, userGoalOverride & dismissedIds', async () => {
  clearPendingHandoffNonces();

  // 1. Unit checks on extractPinnedQuantitativeTargets & applyPinnedTargetsToGoal
  const extracted = extractPinnedQuantitativeTargets([
    { source: 'USER_EXPLICIT', type: 'USER_INPUT', hopCid: 'h0', stepIdx: 1, content: '<USER_REQUEST>视频>=2.0、图像提升>=1.5</USER_REQUEST>' },
    { source: 'USER_EXPLICIT', type: 'USER_INPUT', hopCid: 'h0', stepIdx: 2, content: '进度 50%，已完成 80%，用 C++ 实现 PR 1 + PR 2，items > 5，access >= 1，PR 1 + 2%' },
    { source: 'MODEL', type: 'PLANNER_RESPONSE', hopCid: 'h0', stepIdx: 3, thinking: '视频>=9.9', content: '图像提升>=9.9' },
    { source: 'USER', type: 'USER_INPUT', hopCid: 'h0', stepIdx: 4, content: '视频>=8.8' },
    { source: 'USER_EXPLICIT', type: 'USER_INPUT', hopCid: 'h0', stepIdx: 5, content: '<SYSTEM_MESSAGE>\n图像提升>=7.7\n</SYSTEM_MESSAGE>' },
    { source: 'USER_EXPLICIT', type: 'USER_INPUT', hopCid: 'h0', stepIdx: 6, content: '<USER_REQUEST>accuracy +2.5pp and latency <= 120ms (chat 11111111-2222-3333-4444-555555555555)</USER_REQUEST>' },
    { source: 'USER_EXPLICIT', type: 'USER_INPUT', hopCid: 'h1', stepIdx: 1, content: '<USER_REQUEST>图像提升>=2.2</USER_REQUEST>' },
    { source: 'USER_EXPLICIT', type: 'USER_INPUT', hopCid: 'h1', stepIdx: 2, content: '<USER_REQUEST>bleu >= 35</USER_REQUEST>' },
  ]);
  assert.equal(extracted.length, 4, 'caps at 4 distinct normalized targets after in-place replacement');
  assert.equal(extracted.some((t) => t.text.includes('1.5')), false, 'older 图像提升>=1.5 overwritten in-place by >=2.2');
  assert.equal(extracted.some((t) => t.text.includes('2.2')), true);
  assert.equal(extracted.some((t) => t.text.includes('latency <= 120ms')), true);
  assert.equal(extracted.some((t) => t.text.includes('bleu >= 35')), true);
  assert.equal(extracted.some((t) => /50%|80%|C\+\+|PR 1|9\.9|8\.8|7\.7|items|access/.test(t.text)), false);
  assert.equal(extracted.every((t) => t.id.startsWith(PINNED_TARGET_ID_PREFIX) && t.text.length <= 80), true);
  assert.equal(extracted.some((t) => /11111111-2222/.test(t.text)), false, 'UUIDs stripped from target snippets');

  // Shared numeric value across two distinct modalities must not suppress missing target
  const mergedBoth = applyPinnedTargetsToGoal('优化视频>=2.0 图像性能', [
    { id: 'ptgt:v', key: '视频:ge', text: '视频>=2.0' },
    { id: 'ptgt:i', key: '图像:提升', text: '图像提升>=2.0' },
  ]);
  assert.match(mergedBoth, /视频>=2\.0/);
  assert.match(mergedBoth, /图像提升>=2\.0/);

  // Space-separated fallback goal updates stale numeric constraint cleanly without piling up
  const updatedSpaceGoal = applyPinnedTargetsToGoal('视频>=2.0 图像提升>=1.5', [
    { id: 'ptgt:v', key: '视频:ge', text: '视频>=2.0' },
    { id: 'ptgt:i', key: '图像:提升', text: '图像提升>=2.2' },
  ]);
  assert.equal(updatedSpaceGoal, '视频>=2.0 图像提升>=2.2');

  // mergePinnedTargets protects newer hop update from older hop re-scan
  const hopOrderMap = new Map([['h0', 0], ['h1', 1]]);
  const mergedOrder = mergePinnedTargets(
    [{ id: 'ptgt:1', key: '图像:提升', text: '图像提升>=2.2', hopCid: 'h1', stepIdx: 1, ts: 200 }],
    [{ id: 'ptgt:1', key: '图像:提升', text: '图像提升>=1.5', hopCid: 'h0', stepIdx: 9, ts: 100 }],
    { hopOrderMap }
  );
  assert.equal(mergedOrder.length, 1);
  assert.equal(mergedOrder[0].text, '图像提升>=2.2');

  // 2. End-to-end multi-hop Charter + local retention + handoffPrompt + update + dismiss + userGoalOverride
  const { root, stateDir, brainDir, conversationsDir } = createTempHandoffEnv('agy-charter-a3-');
  const configFile = path.join(root, 'suggestions-cfg.json');
  fs.writeFileSync(configFile, JSON.stringify({ apiKey: 'test-a3-key-1234', model: 'gemini-3.8-flash' }), 'utf8');

  let flashCalls = 0;
  const charterFetchImpl = async () => {
    flashCalls += 1;
    throw new Error('flash_retired_zero_egress');
  };

  const opts = { stateDir, brainDir, conversationsDir, configFile, charterFetchImpl };
  const paths = { stateDir, brainDir, conversationsDir };
  const writeTx = (cid, steps) => {
    const dir = path.join(brainDir, cid, '.system_generated', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'transcript_full.jsonl'), `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`, 'utf8');
  };

  try {
    writeTx('qt-0', [
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>推进多模态能力优化，要求视频>=2.0、图像提升>=1.5</USER_REQUEST>' },
      { step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>进度 50%，已完成 80%，用 C++ 实现 PR 1 + PR 2</USER_REQUEST>' },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', thinking: '视频>=9.9', content: '可以考虑将图像提升>=9.9' },
      { step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<SYSTEM_MESSAGE>图像提升>=8.8</SYSTEM_MESSAGE>' },
    ]);
    registerPendingHandoffNonce({ nonce: 'a3000001', fromCid: 'qt-0', compactionCount: 2 });
    recordHandoffLineage({ fromCid: 'qt-0', toCid: 'qt-1', nonce: 'a3000001', fromTitle: 'MM Run', title: 'MM Run · 续' }, opts);
    writeTx('qt-1', [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST># Milestone Continuation\n## Next Instruction\ncontinue directly with the unfinished next step</USER_REQUEST>' },
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>先复核视频与图像测试日志</USER_REQUEST>' },
    ]);

    const afterLocal = buildCharterViewModel('qt-1', paths, { opts: { ...opts, now: 1_800_000_000_000 } });
    assert.equal(flashCalls, 0);
    assert.equal(afterLocal.view.distillStatus, 'local');
    assert.equal(afterLocal.view.pinnedTargets.length, 2);
    assert.match(afterLocal.view.effectiveGoal, /视频>=2\.0/);
    assert.match(afterLocal.view.effectiveGoal, /图像提升>=1\.5/);
    assert.doesNotMatch(afterLocal.view.effectiveGoal, /9\.9|8\.8|50%|80%|C\+\+|PR 1/);

    const ho = await createMilestoneHandoff(
      { cascadeId: 'qt-1', userInitiated: true, promptOnly: true },
      { ...opts, gitSnapshotOverride: null, activeParentSchedulesOverride: [], skipDistill: true }
    );
    assert.match(ho.handoffPrompt, /Pinned Quantitative Targets[\s\S]*视频>=2\.0[\s\S]*图像提升>=1\.5/);

    // Hop 2 updates 图像提升>=1.5 -> 图像提升>=2.2 (same normalized key replaces older entry in-place)
    registerPendingHandoffNonce({ nonce: 'a3000002', fromCid: 'qt-1', compactionCount: 2 });
    recordHandoffLineage({ fromCid: 'qt-1', toCid: 'qt-2', nonce: 'a3000002', fromTitle: 'MM Run · 续', title: 'MM Run · 续2' }, opts);
    writeTx('qt-2', [
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>最新要求：图像提升>=2.2</USER_REQUEST>' },
    ]);

    const afterUpdate = syncAndBuildLineageCharter('qt-2', paths, { persist: true, opts: { ...opts, skipDistill: true } });
    assert.equal(afterUpdate.pinnedTargets.length, 2, 'overwrite keeps single entry per normalized key');
    const imgTarget = afterUpdate.pinnedTargets.find((t) => t.key === '图像:提升');
    assert.ok(imgTarget && imgTarget.text.includes('>=2.2'));
    assert.equal(afterUpdate.pinnedTargets.some((t) => t.text.includes('1.5')), false, 'stale >=1.5 removed');
    assert.match(afterUpdate.effectiveGoal, /视频>=2\.0/);
    assert.match(afterUpdate.effectiveGoal, /图像提升>=2\.2/);
    assert.doesNotMatch(afterUpdate.effectiveGoal, /1\.5/);

    // Dismiss ptgt:* target via updateLineageCharter (`op: 'dismiss'` and `op: 'dismissTarget'`) -> stays dead across sync & redistill
    const dismissRes = updateLineageCharter({ cascadeId: 'qt-2', op: 'dismiss', id: imgTarget.id }, paths, opts);
    assert.equal(dismissRes.ok, true);
    assert.equal(dismissRes.view.pinnedTargets.some((t) => t.id === imgTarget.id), false);

    const afterDismissSync = await redistillLineageCharter({ cascadeId: 'qt-2' }, paths, { ...opts, now: 1_800_000_060_000 });
    assert.equal(afterDismissSync.view.pinnedTargets.some((t) => t.id === imgTarget.id), false, 'dismissed ptgt:* must stay dead');
    assert.doesNotMatch(afterDismissSync.view.effectiveGoal, /2\.2/);
    assert.match(afterDismissSync.view.effectiveGoal, /视频>=2\.0/);

    // Explicit userGoalOverride is highest authority -> never append pinnedTargets over override
    const overrideRes = updateLineageCharter({ cascadeId: 'qt-2', op: 'setGoal', text: '用户锁定目标：仅压低推理延迟' }, paths, opts);
    assert.equal(overrideRes.ok, true);
    assert.equal(overrideRes.view.effectiveGoal, '用户锁定目标：仅压低推理延迟');

    const afterOverrideRedistill = await redistillLineageCharter({ cascadeId: 'qt-2' }, paths, { ...opts, now: 1_800_000_120_000 });
    assert.equal(afterOverrideRedistill.view.effectiveGoal, '用户锁定目标：仅压低推理延迟', 'userGoalOverride remains untouched');
    const syncedOverride = syncAndBuildLineageCharter('qt-2', paths, { persist: false, opts: { ...opts, skipDistill: true } });
    assert.equal(syncedOverride.effectiveGoal, '用户锁定目标：仅压低推理延迟');
    assert.doesNotMatch(syncedOverride.charterMarkdown, /Pinned Quantitative Targets/);

    // Real-world phrasing without units (`相对baseline+2`, `相对baseline+1.5`) + one-time legacy backfill without re-merging old decisions
    const legacyRaw = extractPinnedQuantitativeTargets([
      { source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>我们的终极目标是视频相对baseline+2，图像相对baseline+1.5</USER_REQUEST>' },
      { source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>增加 +5 files 用于单元测试</USER_REQUEST>' },
    ]);
    assert.equal(legacyRaw.length, 2);
    assert.ok(legacyRaw.some((t) => t.key.includes('视频') && t.text.includes('+2')));
    assert.ok(legacyRaw.some((t) => t.key.includes('图像') && t.text.includes('+1.5')));
    assert.equal(legacyRaw.some((t) => t.text.includes('+5')), false);

    writeTx('qt-leg-0', [
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>我们的终极目标是视频相对baseline+2，图像相对baseline+1.5</USER_REQUEST>' },
    ]);
    registerPendingHandoffNonce({ nonce: 'a3000003', fromCid: 'qt-leg-0', compactionCount: 1 });
    recordHandoffLineage({ fromCid: 'qt-leg-0', toCid: 'qt-leg-1', nonce: 'a3000003', fromTitle: 'Legacy', title: 'Legacy · 续' }, opts);
    writeTx('qt-leg-1', [
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>继续优化架构</USER_REQUEST>' },
    ]);
    const leg0Size = fs.statSync(path.join(brainDir, 'qt-leg-0', '.system_generated', 'logs', 'transcript_full.jsonl')).size;
    fs.mkdirSync(path.join(stateDir, 'lineage-charter'), { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, 'lineage-charter', 'qt-leg-0.json'),
      JSON.stringify({
        schema: 1,
        rootCid: 'qt-leg-0',
        rootUserGoal: 'Legacy root goal',
        userGoalOverride: '',
        revision: 0,
        hopWatermarks: { 'qt-leg-0': { offset: leg0Size, size: leg0Size } },
        decisions: [{ hopCid: 'qt-leg-1', stepIdx: 1, proposalAnchor: 'p', userVerdict: 'tip decision', topicKey: '', isPivot: false, supersededBy: '' }],
        guardrails: [],
        derivedSummary: { distillVersion: 3, goal: '泛化后的通用研究目标', milestones: [], guardrails: [], tombstones: [] },
      }),
      'utf8'
    );
    const backfilled = syncAndBuildLineageCharter('qt-leg-1', paths, { persist: true, opts: { ...opts, skipDistill: true } });
    assert.equal(backfilled.pinnedTargets.length, 2, 'legacy charter without pinnedTargets backfills ancestor hops');
    assert.match(backfilled.effectiveGoal, /\+2/);
    assert.match(backfilled.effectiveGoal, /\+1\.5/);
    assert.equal(backfilled.decisions.length, 1, 'backfill must NOT resurrect old ancestor decisions');

    // E2E regression 1: parenthetical progress notes must not drop adjacent targets + `延迟 <= 25ms` extraction
    const parenTargets = extractPinnedQuantitativeTargets([
      {
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content:
          '<USER_REQUEST>要求延迟 <= 25ms，视频吞吐相对baseline+2，图像精度相对baseline+1.5（目前开发进度 50%）。</USER_REQUEST>',
      },
    ]);
    assert.equal(parenTargets.length, 3);
    assert.ok(parenTargets.some((t) => t.key === '延迟:ms' && t.text.includes('<= 25ms')));
    assert.ok(parenTargets.some((t) => t.key.includes('视频') && t.text.includes('+2')));
    assert.ok(parenTargets.some((t) => t.key.includes('图像') && t.text.includes('+1.5')));

    // E2E regression 2: multiline `# Milestone Continuation ... ## Next Instruction` step 0 updates pinnedTargets + distill evidence
    writeTx('qt-next-0', [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content:
          '<USER_REQUEST>要求延迟 <= 25ms，视频吞吐相对baseline+2，图像精度相对baseline+1.5（目前开发进度 50%）。</USER_REQUEST>',
      },
    ]);
    registerPendingHandoffNonce({ nonce: 'a3000004', fromCid: 'qt-next-0', compactionCount: 1 });
    recordHandoffLineage(
      { fromCid: 'qt-next-0', toCid: 'qt-next-1', nonce: 'a3000004', fromTitle: 'Paren', title: 'Paren · 续' },
      opts
    );
    writeTx('qt-next-1', [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content:
          '<USER_REQUEST>\n# Milestone Continuation (Seeded from conversation://qt-next-0, G=1, phase:EXECUTING)\n## Next Instruction\n更新量化目标：现在要求图像精度相对baseline+2.2（替换之前的+1.5），延迟保持 <= 25ms。</USER_REQUEST>',
      },
    ]);
    const nextChar = syncAndBuildLineageCharter('qt-next-1', paths, { persist: true, opts: { ...opts, skipDistill: true } });
    assert.equal(nextChar.pinnedTargets.length, 3);
    assert.ok(nextChar.pinnedTargets.some((t) => t.key.includes('图像') && t.text.includes('+2.2')));
    assert.equal(nextChar.pinnedTargets.some((t) => t.text.includes('+1.5')), false, 'step 0 Next Instruction replaces +1.5');
    assert.ok(nextChar.pinnedTargets.some((t) => t.key === '延迟:ms' && t.text.includes('<= 25ms')));
    assert.ok(nextChar.pinnedTargets.some((t) => t.key.includes('视频') && t.text.includes('+2')));
    const nextEvidence = collectChainDistillEvidence(nextChar.hopNodes, paths);
    const hop1Evidence = nextEvidence.hops.find((h) => (h.fullCid || h.cid) === 'qt-next-1');
    assert.ok(hop1Evidence?.userTurns?.some((u) => String(u).includes('+2.2')), 'distill evidence preserves step 0 Next Instruction');

    // E2E/Audit regression 3: leading comparator `>=2.0` preserved by cleanCharterSnippet & legacy >256KB current-tip backfill
    const snipTargets = extractPinnedQuantitativeTargets([
      { source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>>=2.0 video gain</USER_REQUEST>' },
    ]);
    assert.equal(snipTargets[0]?.text, '>=2.0 video gain');

    const padText = '日志填充行'.repeat(70_000);
    writeTx('qt-big-tip', [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>要求延迟 <= 18ms</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: padText },
    ]);
    fs.writeFileSync(
      path.join(stateDir, 'lineage-charter', 'qt-big-tip.json'),
      JSON.stringify({ schema: 1, rootCid: 'qt-big-tip', rootUserGoal: 'Big tip', hopWatermarks: {} }),
      'utf8'
    );
    const bigTipRes = syncAndBuildLineageCharter('qt-big-tip', paths, { persist: true, opts: { ...opts, skipDistill: true } });
    assert.ok(bigTipRes.pinnedTargets.some((t) => t.key === '延迟:ms' && t.text.includes('<= 18ms')));
  } finally {
    clearPendingHandoffNonces();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Real-corpus hardening: stateDir DI isolation, cleanCharterSnippet bold/backtick repair, and amended duplicate step_index USER_INPUT coalescing', () => {
  const { root, stateDir, brainDir, conversationsDir } = createTempHandoffEnv('agy-charter-hardening-');
  const poisonRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-poison-state-'));
  const prevEnvStateDir = process.env.ANTI_CLAUDE_STATE_DIR;
  const writeTx = (cid, rows) => {
    const p = path.join(brainDir, cid, '.system_generated', 'logs', 'transcript_full.jsonl');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
    return p;
  };

  try {
    // 1. stateDir DI isolation when calling syncAndBuildLineageCharter without opts.stateDir / opts.lineageChain
    clearPendingHandoffNonces();
    process.env.ANTI_CLAUDE_STATE_DIR = poisonRoot;
    registerPendingHandoffNonce({ nonce: 'e2e00001', fromCid: 'poison-root', compactionCount: 1 });
    recordHandoffLineage(
      { fromCid: 'poison-root', toCid: 'di-child', nonce: 'e2e00001', fromTitle: 'Poison', title: 'Poison · 续' },
      { stateDir: poisonRoot }
    );
    registerPendingHandoffNonce({ nonce: 'e2e00002', fromCid: 'di-root', compactionCount: 1 });
    recordHandoffLineage(
      { fromCid: 'di-root', toCid: 'di-child', nonce: 'e2e00002', fromTitle: 'Real Root', title: 'Real Root · 续' },
      { stateDir }
    );
    writeTx('di-root', [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>DI_ROOT_GOAL_SENTINEL</USER_REQUEST>' },
    ]);
    writeTx('di-child', [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>Continue DI test</USER_REQUEST>' },
    ]);
    const diRes = syncAndBuildLineageCharter(
      'di-child',
      { stateDir, brainDir, conversationsDir },
      { persist: false, opts: { skipDistill: true } }
    );
    assert.equal(diRes.rootCid, 'di-root');
    assert.deepEqual(diRes.hopChainCids, ['di-root', 'di-child']);
    assert.equal(diRes.rootUserGoal, 'DI_ROOT_GOAL_SENTINEL');

    // 2. cleanCharterSnippet & fallback milestones: dangling `**:` / `:` and odd truncated backticks
    assert.equal(
      cleanCharterSnippet('- **Completed — Root-Cause Analysis**: details', 100),
      'Completed — Root-Cause Analysis: details'
    );
    assert.equal(cleanCharterSnippet('- **Completed — Root-Cause Analysis**:', 100), 'Completed — Root-Cause Analysis');
    assert.equal(cleanCharterSnippet('Completed — Root-Cause Analysis**:', 100), 'Completed — Root-Cause Analysis');

    const longTickLine =
      "Verified local Flash API config available via `loadProjectSuggestionsConfig()` -> `{ hasKey: true, model: 'gemini-3.8-flash' }`";
    const truncatedTick = cleanCharterSnippet(longTickLine, 100, { stripUuid: true });
    assert.ok(truncatedTick.length <= 100);
    assert.ok(truncatedTick.endsWith('…'));
    assert.equal((truncatedTick.match(/`/g) || []).length % 2, 0, `Odd backticks in: ${truncatedTick}`);
    assert.ok(truncatedTick.includes('`loadProjectSuggestionsConfig()`'));

    const parsedCp = parseCheckpointSections(
      [
        '## Progress',
        '- **Completed — Root-Cause Analysis**:',
        `- ${longTickLine}`,
      ].join('\n')
    );
    const fb = buildCleanFallbackCharter({
      hopNodes: [{ hopIndex: 0, cid: 'di-root', title: 'Test' }],
      evidence: {
        hops: [
          {
            hop: 'H0',
            hopIndex: 0,
            cid: 'di-root',
            title: 'Test',
            checkpoint: parsedCp,
            latestSteps: [],
            userTurns: [],
            assistantTail: '',
          },
        ],
      },
      rootUserGoal: 'Test',
    });
    assert.ok(fb.milestones.length >= 2);
    assert.equal(fb.milestones[0].text, 'Completed — Root-Cause Analysis');
    for (const ms of fb.milestones) {
      assert.equal(ms.text.endsWith('**:'), false, `Dangling **: in ${ms.text}`);
      assert.equal(ms.text.endsWith(':'), false, `Dangling : in ${ms.text}`);
      assert.equal((ms.text.match(/`/g) || []).length % 2, 0, `Unpaired backtick in ${ms.text}`);
    }

    // 3. Amended duplicate step_index USER_INPUT coalescing (single-pass & incremental watermark)
    const txPath = writeTx('amend-hop', [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>Draft root goal</USER_REQUEST>' },
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>Amended root goal</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Which approach A or B?' },
      {
        step_index: 1086,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>Partial draft 不要改</USER_REQUEST>',
      },
      {
        step_index: 1086,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>改为 Strategy B，必须严格对齐 baseline</USER_REQUEST>',
      },
    ]);
    const amendRes = syncAndBuildLineageCharter(
      'amend-hop',
      { stateDir, brainDir, conversationsDir },
      { persist: true, opts: { skipDistill: true } }
    );
    assert.equal(amendRes.rootUserGoal, 'Amended root goal');
    const step1086Decs = amendRes.decisions.filter((d) => d.stepIdx === 1086);
    assert.equal(step1086Decs.length, 1);
    assert.equal(step1086Decs[0].userVerdict, '改为 Strategy B，必须严格对齐 baseline');
    const step1086Grds = amendRes.guardrails.filter((g) => g.stepIdx === 1086);
    assert.equal(step1086Grds.length, 1);
    assert.equal(step1086Grds[0].rule, '改为 Strategy B，必须严格对齐 baseline');

    // Incremental append amending an existing step_index must overwrite in-place across watermarks
    fs.appendFileSync(
      txPath,
      `${JSON.stringify({
        step_index: 1086,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>改为 Strategy C，严禁跳过回归测试</USER_REQUEST>',
      })}\n`,
      'utf8'
    );
    const amendIncRes = syncAndBuildLineageCharter(
      'amend-hop',
      { stateDir, brainDir, conversationsDir },
      { persist: true, opts: { skipDistill: true } }
    );
    const incDecs = amendIncRes.decisions.filter((d) => d.stepIdx === 1086);
    assert.equal(incDecs.length, 1);
    assert.equal(incDecs[0].userVerdict, '改为 Strategy C，严禁跳过回归测试');
    const incGrds = amendIncRes.guardrails.filter((g) => g.stepIdx === 1086);
    assert.equal(incGrds.length, 1);
    assert.equal(incGrds[0].rule, '改为 Strategy C，严禁跳过回归测试');
  } finally {
    if (prevEnvStateDir === undefined) delete process.env.ANTI_CLAUDE_STATE_DIR;
    else process.env.ANTI_CLAUDE_STATE_DIR = prevEnvStateDir;
    clearPendingHandoffNonces();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(poisonRoot, { recursive: true, force: true });
  }
});

test('Stage 0 contracts: zero-egress HTTP trap, OCC & serialized single-writer, fork isolation + RO legacy adapter, git status truth & cached status polling', async () => {
  clearPendingHandoffNonces();
  const { execFileSync } = await import('node:child_process');
  const { root, stateDir, brainDir, conversationsDir } = createTempHandoffEnv('agy-stage0-');
  const repoDir = path.join(root, 'repo-s0');
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  const cfgPath = path.join(stateDir, 'project-suggestions-config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ apiKey: ['AIza', 'Stage0TrapKey1234567'].join(''), model: 'gemini-3.8-flash' }), 'utf8');

  const writeTx = (cid, rows) => {
    const p = path.join(brainDir, cid, '.system_generated', 'logs', 'transcript_full.jsonl');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
    return p;
  };
  const paths = { stateDir, brainDir, conversationsDir };
  const origFetch = globalThis.fetch;
  let httpCalls = 0;
  const trapFetch = async (url) => {
    httpCalls += 1;
    throw new Error(`unexpected_http:${String(url)}`);
  };

  try {
    // 1. Zero-egress HTTP trap across status, charter, redistill, handoff & title generation
    globalThis.fetch = trapFetch;
    const trapOpts = { stateDir, brainDir, conversationsDir, configFile: cfgPath, fetchImpl: trapFetch, charterFetchImpl: trapFetch };
    writeTx('s0-zero', [
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>Build zero-egress Stage 0 charter</USER_REQUEST>' },
      { step_index: 2, source: 'SYSTEM', type: 'CHECKPOINT', content: '## Progress\n- Verified local path' },
    ]);
    fs.mkdirSync(path.join(stateDir, 'anchors-data'), { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'anchors-data', 's0-zero.json'), JSON.stringify({ transcriptCheckpoints: 2 }), 'utf8');

    const stZero = getAnchorsStatus({ cascadeId: 's0-zero', repoRoot: repoDir }, trapOpts);
    assert.equal(stZero.ok, true);
    assert.equal(stZero.charterSummary?.distillStatus, 'local');
    const chZero = getLineageCharter({ cascadeId: 's0-zero', repoRoot: repoDir }, trapOpts);
    assert.equal(chZero.ok, true);
    assert.equal(chZero.view.distillStatus, 'local');
    const redZero = await updateLineageCharterRpc({ cascadeId: 's0-zero', repoRoot: repoDir, op: 'redistill' }, trapOpts);
    assert.equal(redZero.ok, true);
    assert.equal(redZero.distillStatus, 'local');
    const hoZero = await createMilestoneHandoff({ cascadeId: 's0-zero', repoRoot: repoDir, userInitiated: true, promptOnly: true }, { ...trapOpts, gitSnapshotOverride: null, activeParentSchedulesOverride: [] });
    assert.equal(hoZero.ok, true);
    const titleZero = await generateHandoffTitle({ oldTitle: 'Stage 0 Task', nextStep: 'Verify', lang: 'zh' }, trapOpts);
    assert.equal(titleZero.source, 'fallback');
    assert.equal(httpCalls, 0, 'zero outbound HTTP requests across all Stage 0 entry points');

    // 2. Single-writer serialization & expectedVersion/expectedRevision OCC conflict
    const v1 = chZero.view.version;
    const okEdit = await updateLineageCharterRpc({ cascadeId: 's0-zero', repoRoot: repoDir, op: 'setGoal', text: 'Authoritative V2 Goal', expectedVersion: redZero.version }, trapOpts);
    assert.equal(okEdit.ok, true);
    assert.ok(okEdit.version > redZero.version);
    const staleVer = await updateLineageCharterRpc({ cascadeId: 's0-zero', repoRoot: repoDir, op: 'setGoal', text: 'Stale Clobber', expectedVersion: v1 }, trapOpts);
    assert.equal(staleVer.ok, false);
    assert.equal(staleVer.error, 'version_conflict');
    const staleRev = await updateLineageCharterRpc({ cascadeId: 's0-zero', repoRoot: repoDir, op: 'setGoal', text: 'Stale Rev', expectedRevision: 0 }, trapOpts);
    assert.equal(staleRev.ok, false);
    assert.equal(staleRev.error, 'version_conflict');
    assert.equal(getLineageCharter({ cascadeId: 's0-zero', repoRoot: repoDir }, trapOpts).view.effectiveGoal, 'Authoritative V2 Goal');

    const concurrent = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        updateLineageCharterRpc({ cascadeId: 's0-zero', repoRoot: repoDir, op: 'addGuardrail', text: `Concurrent rule #${i}` }, trapOpts)
      )
    );
    assert.equal(concurrent.every((r) => r.ok), true);
    const versions = concurrent.map((r) => r.version);
    assert.equal(new Set(versions).size, 6, 'serialized updates yield strictly monotonic versions');
    for (let i = 1; i < versions.length; i += 1) assert.ok(versions[i] > versions[i - 1]);
    const afterConc = getLineageCharter({ cascadeId: 's0-zero', repoRoot: repoDir }, trapOpts);
    for (let i = 0; i < 6; i += 1) assert.ok(afterConc.view.guardrails.some((g) => g.rule === `Concurrent rule #${i}`));

    // 3. Fork isolation + read-only legacy schema:1 adapter
    writeTx('fork-root', [{ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>Root fork goal</USER_REQUEST>' }]);
    registerPendingHandoffNonce({ nonce: 'f0000001', fromCid: 'fork-root', compactionCount: 2 });
    recordHandoffLineage({ fromCid: 'fork-root', toCid: 'fork-a', nonce: 'f0000001', fromTitle: 'Root', title: 'Fork A' }, trapOpts);
    registerPendingHandoffNonce({ nonce: 'f0000002', fromCid: 'fork-root', compactionCount: 2 });
    recordHandoffLineage({ fromCid: 'fork-root', toCid: 'fork-b', nonce: 'f0000002', fromTitle: 'Root', title: 'Fork B' }, trapOpts);
    writeTx('fork-a', [{ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>Work on fork A</USER_REQUEST>' }]);
    writeTx('fork-b', [{ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>Work on fork B</USER_REQUEST>' }]);

    const legacyDir = path.join(stateDir, 'lineage-charter');
    fs.mkdirSync(legacyDir, { recursive: true });
    const legacyPath = path.join(legacyDir, 'fork-root.json');
    const legacyRaw = JSON.stringify({
      schema: 1, rootCid: 'fork-root', revision: 2, rootUserGoal: 'Legacy fork-a goal',
      hopWatermarks: { 'fork-root': { offset: 1, size: 1 }, 'fork-a': { offset: 1, size: 1 } },
      userGuardrails: [{ id: 'grd:u:legacy-a', rule: 'Legacy fork-a only guardrail', createdAtMs: 100 }],
    }, null, 2);
    fs.writeFileSync(legacyPath, legacyRaw, 'utf8');

    const resA = await updateLineageCharterRpc({ cascadeId: 'fork-a', repoRoot: repoDir, op: 'addGuardrail', text: 'Fork A exclusive rule' }, trapOpts);
    const resB = await updateLineageCharterRpc({ cascadeId: 'fork-b', repoRoot: repoDir, op: 'addGuardrail', text: 'Fork B exclusive rule' }, trapOpts);
    assert.equal(resA.ok, true);
    assert.equal(resB.ok, true);
    const ctxA = resolveCharterStorageContext('fork-a', paths, { worktreePath: repoDir });
    const ctxB = resolveCharterStorageContext('fork-b', paths, { worktreePath: repoDir });
    assert.match(ctxA.storageKey, /^fork-a--[a-f0-9]+$/);
    assert.match(ctxB.storageKey, /^fork-b--[a-f0-9]+$/);
    assert.notEqual(ctxA.charterFile, ctxB.charterFile);
    assert.equal(fs.existsSync(ctxA.charterFile), true);
    assert.equal(fs.existsSync(ctxB.charterFile), true);
    assert.ok(resA.view.guardrails.some((g) => g.rule === 'Legacy fork-a only guardrail'));
    assert.equal(resB.view.guardrails.some((g) => g.rule === 'Legacy fork-a only guardrail'), false, 'legacy fork-a state must not leak to sibling fork-b');
    assert.equal(resA.view.guardrails.some((g) => g.rule === 'Fork B exclusive rule'), false);
    assert.equal(resB.view.guardrails.some((g) => g.rule === 'Fork A exclusive rule'), false);
    assert.equal(fs.readFileSync(legacyPath, 'utf8'), legacyRaw, 'legacy schema:1 file stays strictly read-only');

    // 4. Failed `git status` truth (`dirtyStatus: 'unknown'`, `dirtyCount: null`, never falsely `0`)
    const snap = await readRepoHandoffSnapshotAsync(
      { topLevel: repoDir, mainRoot: repoDir },
      {
        execGitImpl: async (_cwd, args) => {
          if (args.includes('--abbrev-ref')) return { ok: true, stdout: 'feat/lineage-v4' };
          if (args.includes('--short')) return { ok: true, stdout: 'abc1234' };
          return { ok: false, stdout: '' };
        },
      }
    );
    assert.equal(snap.branchStatus, 'ok');
    assert.equal(snap.branch, 'feat/lineage-v4');
    assert.equal(snap.headStatus, 'ok');
    assert.equal(snap.headSha, 'abc1234');
    assert.equal(snap.dirtyStatus, 'unknown');
    assert.equal(snap.dirtyCount, null);
    assert.deepEqual(snap.dirtyFiles, []);
    const hoDirtyUnknown = await createMilestoneHandoff({ cascadeId: 's0-zero', repoRoot: repoDir, userInitiated: true, promptOnly: true }, { ...trapOpts, gitSnapshotOverride: snap, activeParentSchedulesOverride: [] });
    assert.match(hoDirtyUnknown.handoffPrompt, /unknown \(git status failed\)/);

    // 5. Cached status polling: unchanged sourceStamp serves cache without rewrite; mutated transcript returns cached preview immediately & refreshes in background
    const pollCid = 's0-poll';
    const pollTx = writeTx(pollCid, [
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>Initial poll goal</USER_REQUEST>' },
      { step_index: 2, source: 'SYSTEM', type: 'CHECKPOINT', content: '## Progress\n- Step 1 done' },
    ]);
    fs.writeFileSync(path.join(stateDir, 'anchors-data', `${pollCid}.json`), JSON.stringify({ transcriptCheckpoints: 2 }), 'utf8');
    const poll1 = getAnchorsStatus({ cascadeId: pollCid, repoRoot: repoDir }, trapOpts);
    const pollVer1 = poll1.charterSummary.version;
    assert.equal(readCachedLineageCharterPreview(pollCid, paths, { worktreePath: repoDir }).fresh, true);
    const poll2 = getAnchorsStatus({ cascadeId: pollCid, repoRoot: repoDir }, trapOpts);
    assert.equal(poll2.charterSummary.version, pollVer1, 'unchanged sourceStamp hits cached preview without version bump');

    fs.appendFileSync(pollTx, `${JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Waiting on Option A or Option B?' })}\n`, 'utf8');
    const pollStale = getAnchorsStatus({ cascadeId: pollCid, repoRoot: repoDir }, trapOpts);
    assert.equal(pollStale.charterSummary.version, pollVer1, 'returns cached preview immediately without blocking sync scan');
    await new Promise((r) => setTimeout(r, 60));
    const pollRefreshed = getAnchorsStatus({ cascadeId: pollCid, repoRoot: repoDir }, trapOpts);
    assert.ok(pollRefreshed.charterSummary.version > pollVer1, 'debounced background projection refreshes v4 doc');
    assert.equal(pollRefreshed.handoffPhase, 'DISCUSS_PENDING');
    assert.equal(httpCalls, 0);
  } finally {
    globalThis.fetch = origFetch;
    clearPendingHandoffNonces();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
