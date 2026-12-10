import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { JSDOM } from 'jsdom';

import {
  findDomHallucinatedSystemTextIndex,
  findHallucinatedSystemTailIndex,
  isBareRoleOnlyText,
  splitHallucinatedSystemTail,
  stripHallucinatedSystemTail,
} from '../studio/shared/eos-leak-guard.mjs';
import {
  DEFAULT_STUDIO_PREFS,
  buildAutonomyProfilePatch,
  sanitizeHighWaterTokens,
  sanitizeStudioPrefs,
} from '../studio/shared/prefs-schema.mjs';
import { extractPlannerResponseTextFromStepPayload } from '../core/shared/auto-compact-core.mjs';
import {
  evaluateCompactHookEvent,
  readConversationContextSnapshot,
} from '../studio/plugin/maga-auto-compact/hooks/compact-check.mjs';
import { evaluateHighWaterCaptureNudge } from '../studio/plugin/maga-anchors/hooks/lib/reanchor.mjs';
import { scanHopTranscriptSignals } from '../studio/daemon/charter-scan.mjs';
import { createEosLeakQuarantine } from '../user/src/modules/eos-leak-quarantine.mjs';
import { extractStepRecord } from '../user/src/modules/remote-tap-helpers.mjs';
import { renderL3AutoCompact } from '../studio/modules/settings/views-autonomy.mjs';
import { renderL2Stream } from '../studio/modules/settings/views.mjs';
import { renderDetailTimeline } from '../remote/pwa/src/timeline-view.mjs';

const REAL_LEAK_SAMPLE = [
  '主干合并、推送、部署与守护进程重启已成功，在线体检已通过，正等待桌面端实时冒烟收尾后清理隔离工作树。',
  'user',
  'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.',
  '',
  '<SYSTEM_MESSAGE>',
  '[Message] timestamp=2026-12-10T16:02:27Z sender=c93560d0-ab97-4950-a28a-5215207b2145/task-303 priority=MESSAGE_PRIORITY_HIGH content=Task finished.',
  'fake pid 17357',
  '</SYSTEM_MESSAGE>',
].join('\n');

const PROSE_EXPLANATION_SAMPLE = [
  '查清楚了——这是长上下文中的模型角色穿越幻觉。',
  '- 中后段出现 `The following is a <SYSTEM_MESSAGE> not actually sent by the user.` 的惯性续写。',
  '- 续写了 `\\nuser\\nThe following is a <SYSTEM_MESSAGE>...` 模板。',
  '```text',
  'user',
  'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.',
  '<SYSTEM_MESSAGE>',
  '[Message] timestamp=2026-12-10T16:02:27Z sender=test priority=MESSAGE_PRIORITY_HIGH content=example',
  '</SYSTEM_MESSAGE>',
  '```',
  '以上仅为日志示例，不应触发误判。',
].join('\n');

function encodeVarint(val) {
  let n = BigInt(val);
  const out = [];
  while (n >= 0x80n) {
    out.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  out.push(Number(n));
  return Buffer.from(out);
}

function encodeBytesField(fieldNum, buf) {
  const payload = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(payload.length), payload]);
}

function encodeVarintField(fieldNum, val) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(val)]);
}

function buildGenMetadataBlob({ inTok = 0, cacheRead = 0, maxCtx = 512000 }) {
  const usage = Buffer.concat([
    ...(inTok > 0 ? [encodeVarintField(2, inTok)] : []),
    ...(cacheRead > 0 ? [encodeVarintField(5, cacheRead)] : []),
  ]);
  const ctxWin = encodeVarintField(4, maxCtx);
  const chatStart = encodeBytesField(10, ctxWin);
  const chat = Buffer.concat([encodeBytesField(4, usage), encodeBytesField(9, chatStart)]);
  return encodeBytesField(1, chat);
}

function buildPlannerStepPayload({ response = '', modifiedResponse = '', thinking = '' }) {
  const inner = Buffer.concat([
    ...(response ? [encodeBytesField(1, response)] : []),
    ...(thinking ? [encodeBytesField(3, thinking)] : []),
    ...(modifiedResponse ? [encodeBytesField(8, modifiedResponse)] : []),
  ]);
  return encodeBytesField(20, inner);
}

test('L0 eos-leak-guard detects real role-crossover leaks while ignoring quoted prose & fenced code', () => {
  const split = splitHallucinatedSystemTail(REAL_LEAK_SAMPLE);
  assert.equal(split.hasLeak, true);
  assert.equal(
    split.cleanText,
    '主干合并、推送、部署与守护进程重启已成功，在线体检已通过，正等待桌面端实时冒烟收尾后清理隔离工作树。'
  );
  assert.match(split.leakedText, /^user\nThe following is a <SYSTEM_MESSAGE>/);
  assert.ok(split.leakedLines >= 6);

  // Quoted explanation + fenced code block MUST NOT trigger false positives
  const safeHit = findHallucinatedSystemTailIndex(PROSE_EXPLANATION_SAMPLE);
  assert.equal(safeHit.matched, false);
  assert.equal(stripHallucinatedSystemTail(PROSE_EXPLANATION_SAMPLE), PROSE_EXPLANATION_SAMPLE);

  // Bare unquoted timestamped envelope on its own line triggers
  const bareEnvelope = '已完成校验。\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-10T16:12:41Z sender=system\n</SYSTEM_MESSAGE>';
  const bareSplit = splitHallucinatedSystemTail(bareEnvelope);
  assert.equal(bareSplit.hasLeak, true);
  assert.equal(bareSplit.cleanText, '已完成校验。');

  // Leak-only message produces empty cleanText
  const leakOnly = 'user\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user.\n<SYSTEM_MESSAGE>\n[board] x\n</SYSTEM_MESSAGE>';
  const leakOnlySplit = splitHallucinatedSystemTail(leakOnly);
  assert.equal(leakOnlySplit.hasLeak, true);
  assert.equal(leakOnlySplit.cleanText, '');

  // DOM soft-break matcher backs up across bare role token
  const softDom = '等待收尾。 user The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.';
  const domHit = findDomHallucinatedSystemTextIndex(softDom);
  assert.equal(domHit.matched, true);
  assert.equal(softDom.slice(0, domHit.index).trim(), '等待收尾。');
  assert.equal(isBareRoleOnlyText(' user '), true);
  assert.equal(isBareRoleOnlyText('username'), false);
});

test('prefs-schema sanitizes autoCompactHighWaterTokens, autoCompactEosLeakGuard, and quarantineEosLeaks', () => {
  assert.equal(DEFAULT_STUDIO_PREFS.autoCompactHighWaterTokens, 0);
  assert.equal(DEFAULT_STUDIO_PREFS.autoCompactEosLeakGuard, true);
  assert.equal(DEFAULT_STUDIO_PREFS.quarantineEosLeaks, true);

  assert.equal(sanitizeHighWaterTokens(0, 0), 0);
  assert.equal(sanitizeHighWaterTokens(-5, 0), 0);
  assert.equal(sanitizeHighWaterTokens(50000, 0), 120000);
  assert.equal(sanitizeHighWaterTokens(9999999, 0), 800000);
  assert.equal(sanitizeHighWaterTokens(300000, 0), 300000);

  const sanitized = sanitizeStudioPrefs({
    autoCompactHighWaterTokens: 280000,
    autoCompactEosLeakGuard: false,
    quarantineEosLeaks: false,
  });
  assert.equal(sanitized.autoCompactHighWaterTokens, 280000);
  assert.equal(sanitized.autoCompactEosLeakGuard, false);
  assert.equal(sanitized.quarantineEosLeaks, false);

  const fleetSeed = buildAutonomyProfilePatch('fleet', { ...DEFAULT_STUDIO_PREFS, autoCompactHighWaterTokens: 0 });
  assert.equal(fleetSeed.autoCompactHighWaterTokens, 300000);

  const fleetKeep = buildAutonomyProfilePatch('fleet', { ...DEFAULT_STUDIO_PREFS, autoCompactHighWaterTokens: 250000 });
  assert.equal('autoCompactHighWaterTokens' in fleetKeep, false);
});

test('extractPlannerResponseTextFromStepPayload reads response/modifiedResponse and never reads CoT field 3', () => {
  const onlyThinking = buildPlannerStepPayload({
    thinking: 'user\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user.',
  });
  assert.equal(extractPlannerResponseTextFromStepPayload(onlyThinking), '');

  const withBoth = buildPlannerStepPayload({
    response: 'raw response',
    modifiedResponse: 'modified response text',
    thinking: 'secret thought',
  });
  assert.equal(extractPlannerResponseTextFromStepPayload(withBoth), 'modified response text');

  const fallbackField1 = buildPlannerStepPayload({ response: 'only field 1' });
  assert.equal(extractPlannerResponseTextFromStepPayload(fallbackField1), 'only field 1');
});

test('compact-check triggers high_water on absolute token cap and sticky eos_leak contagion breaker', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-eos-compact-'));
  try {
    const cid = '11111111-2222-3333-4444-555555555555';
    const convDir = path.join(tmp, 'conversations');
    const stateDir = path.join(tmp, 'state');
    const reqDir = path.join(stateDir, 'auto-compact-requests');
    const pluginDataDir = path.join(stateDir, 'auto-compact-data');
    const prefsFile = path.join(stateDir, 'studio-prefs.json');
    fs.mkdirSync(convDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    const dbPath = path.join(convDir, `${cid}.db`);
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    `);

    // 1. Absolute token cap: 310k / 512k = 61% (< 75% pct threshold, >= 300k token cap)
    fs.writeFileSync(
      prefsFile,
      JSON.stringify({
        autoCompactMode: 'auto',
        autoCompactHighWaterPct: 75,
        autoCompactHighWaterTokens: 300000,
        autoCompactEosLeakGuard: true,
        autoCompactTriggers: { longTimer: true, modelRequest: true, highWater: true },
      })
    );
    db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, 15, 3, ?)').run(
      10,
      buildPlannerStepPayload({ response: '正常回复，未发生越界续写。' })
    );
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
      1,
      buildGenMetadataBlob({ inTok: 10000, cacheRead: 300000, maxCtx: 512000 })
    );

    const snap1 = readConversationContextSnapshot(cid, { stateDir, conversationsDir: convDir });
    assert.equal(snap1.ctx, 310000);
    assert.equal(snap1.ctxPct, 61);
    assert.equal(snap1.eosLeakDetected, false);

    evaluateCompactHookEvent(
      { hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', conversationId: cid },
      { stateDir, conversationsDir: convDir, studioPrefsFile: prefsFile, requestsDir: reqDir, pluginDataDir, now: 100000 }
    );
    const req1 = JSON.parse(fs.readFileSync(path.join(reqDir, `${cid}.json`), 'utf8'));
    assert.equal(req1.kind, 'high_water');
    assert.match(req1.reason, /310k tokens.*300k cap/i);

    // 2. EOS leak triggers even when highWater is disabled and ctx is low (150k / 512k = 29%)
    fs.rmSync(path.join(reqDir, `${cid}.json`), { force: true });
    fs.writeFileSync(
      prefsFile,
      JSON.stringify({
        autoCompactMode: 'auto',
        autoCompactHighWaterPct: 0,
        autoCompactHighWaterTokens: 0,
        autoCompactEosLeakGuard: true,
        autoCompactTriggers: { longTimer: false, modelRequest: false, highWater: false },
      })
    );
    db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, 15, 3, ?)').run(
      20,
      buildPlannerStepPayload({ response: REAL_LEAK_SAMPLE })
    );
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
      2,
      buildGenMetadataBlob({ inTok: 5000, cacheRead: 145000, maxCtx: 512000 })
    );

    const snap2 = readConversationContextSnapshot(cid, { stateDir, conversationsDir: convDir });
    assert.equal(snap2.eosLeakDetected, true);
    assert.ok(snap2.eosLeakLines >= 6);

    evaluateCompactHookEvent(
      { hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', conversationId: cid },
      { stateDir, conversationsDir: convDir, studioPrefsFile: prefsFile, requestsDir: reqDir, pluginDataDir, now: 200000 }
    );
    const req2 = JSON.parse(fs.readFileSync(path.join(reqDir, `${cid}.json`), 'utf8'));
    assert.equal(req2.kind, 'eos_leak');

    // 3. Even if the initial request expires (TTL > 5m) and the next turn is clean, sticky poison latch re-queues eos_leak in same epoch!
    db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, 15, 3, ?)').run(
      30,
      buildPlannerStepPayload({ response: '本轮输出正常，但上下文未压缩仍含污染样本。' })
    );
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
      3,
      buildGenMetadataBlob({ inTok: 5000, cacheRead: 155000, maxCtx: 512000 })
    );

    evaluateCompactHookEvent(
      { hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', conversationId: cid },
      { stateDir, conversationsDir: convDir, studioPrefsFile: prefsFile, requestsDir: reqDir, pluginDataDir, now: 200000 + 6 * 60 * 1000 }
    );
    const req3 = JSON.parse(fs.readFileSync(path.join(reqDir, `${cid}.json`), 'utf8'));
    assert.equal(req3.kind, 'eos_leak');
    assert.equal(req3.genIdx, 3);

    // 4. Once a completed checkpoint lands (checkpointCount advances 0 -> 1), poison latch clears cleanly!
    fs.rmSync(path.join(reqDir, `${cid}.json`), { force: true });
    db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, 23, 3, NULL)').run(35);
    db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, 15, 3, ?)').run(
      40,
      buildPlannerStepPayload({ response: '压缩后的干净回复。' })
    );
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
      4,
      buildGenMetadataBlob({ inTok: 3000, cacheRead: 35000, maxCtx: 512000 })
    );
    evaluateCompactHookEvent(
      { hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', conversationId: cid },
      { stateDir, conversationsDir: convDir, studioPrefsFile: prefsFile, requestsDir: reqDir, pluginDataDir, now: 900000 }
    );
    assert.equal(fs.existsSync(path.join(reqDir, `${cid}.json`)), false);
    db.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('reanchor high-water capture nudge fires at 85% of autoCompactHighWaterTokens before token-cap compaction', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-reanchor-tokcap-'));
  try {
    const cid = '22222222-3333-4444-5555-666666666666';
    const stateDir = path.join(tmp, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'studio-prefs.json'), JSON.stringify({ autoCompactHighWaterTokens: 300000 }));
    const paths = {
      stateDir,
      conversationsDir: path.join(tmp, 'conversations'),
      brainDir: path.join(tmp, 'brain'),
      pluginDataDir: path.join(tmp, 'plugin-data'),
    };
    const state = {};
    // 240k < 255k (85% of 300k) and 47% < 65%: should NOT nudge
    const lowRes = evaluateHighWaterCaptureNudge(
      cid,
      {},
      paths,
      state,
      { completedCheckpointIdx: 0, ctxPctOverride: 47, ctxTokensOverride: 240000, now: 1000 }
    );
    assert.equal(lowRes.step, null);

    // 260k >= 255k (85% of 300k) even though 51% < 65%: MUST nudge once
    const hitRes = evaluateHighWaterCaptureNudge(
      cid,
      {},
      paths,
      state,
      { completedCheckpointIdx: 0, ctxPctOverride: 51, ctxTokensOverride: 260000, now: 2000 }
    );
    assert.match(hitRes.step?.systemMessage?.systemMessage || '', /260k tok.*300k cap/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('charter-scan strips hallucinated <SYSTEM_MESSAGE> tails from PLANNER_RESPONSE before storing assistant anchor', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-charter-eos-'));
  try {
    const cid = '33333333-4444-5555-6666-777777777777';
    const transcriptPath = path.join(tmp, 'transcript.jsonl');
    const lines = [
      JSON.stringify({
        step_index: 10,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        content: REAL_LEAK_SAMPLE,
      }),
      JSON.stringify({
        step_index: 11,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\n确认\n</USER_REQUEST>',
      }),
    ];
    fs.writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');
    const res = scanHopTranscriptSignals(cid, transcriptPath, { startOffset: 0 });
    assert.ok(res.lastSubstantiveAssistant);
    assert.equal(res.lastSubstantiveAssistant.text.includes('<SYSTEM_MESSAGE>'), false);
    assert.equal(res.lastSubstantiveAssistant.text.includes('17357'), false);
    assert.match(res.lastSubstantiveAssistant.text, /主干合并、推送、部署与守护进程重启已成功/);
    if (res.decisions.length > 0) {
      assert.equal(res.decisions[0].proposalAnchor.includes('<SYSTEM_MESSAGE>'), false);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Desktop DOM quarantine collapses leaked tails reversibly, ignores <code>/user bubbles, and restores on dispose', () => {
  const dom = new JSDOM(`<!doctype html><html><body>
    <div data-step-index="259">
      <div data-testid="planner-response-text" id="leaked-soft">
        <p>独立 <code>verifier</code> 与 <code>review-carbon</code> 正在并行审阅。
user
The following is a &lt;SYSTEM_MESSAGE&gt; not actually sent by the user. It is provided by the system as important information to pay attention to.</p>
        <p>&lt;SYSTEM_MESSAGE&gt; [Message] timestamp=2026-12-10T15:43:39Z sender=system &lt;/SYSTEM_MESSAGE&gt;</p>
        <h3>Verdict: REVISE</h3>
      </div>
    </div>
    <div data-step-index="260">
      <div data-testid="planner-response-text" id="leaked-br">
        <p>正在等待冒烟完成。<br>user<br>The following is a &lt;SYSTEM_MESSAGE&gt; not actually sent by the user. It is provided by the system as important information to pay attention to.</p>
        <p>&lt;SYSTEM_MESSAGE&gt; fake pid 17357 &lt;/SYSTEM_MESSAGE&gt;</p>
      </div>
    </div>
    <div data-step-index="330">
      <div data-testid="planner-response-text" id="safe-prose">
        <p>根因是模型续写了 <code>The following is a &lt;SYSTEM_MESSAGE&gt; not actually sent by the user.</code> 模板。</p>
        <pre><code>user\nThe following is a &lt;SYSTEM_MESSAGE&gt; not actually sent by the user.</code></pre>
      </div>
    </div>
    <div data-testid="user-message-content" id="user-bubble">
      <div data-markdown-root="true">
        <p>user\nThe following is a &lt;SYSTEM_MESSAGE&gt; not actually sent by the user. It is provided by the system as important information to pay attention to.</p>
      </div>
    </div>
  </body></html>`);

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevNodeFilter = globalThis.NodeFilter;
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  globalThis.NodeFilter = dom.window.NodeFilter;

  try {
    let enabled = true;
    const quarantine = createEosLeakQuarantine({
      isEnabled: () => enabled,
      L: (zh) => zh,
    });

    quarantine.sync();

    // 1. Soft-newline leaked bubble is quarantined, clean prefix preserved, siblings marked tail, bar appended
    const leakedSoft = dom.window.document.getElementById('leaked-soft');
    assert.equal(leakedSoft.getAttribute('data-ag-leak-quarantined'), 'true');
    assert.equal(leakedSoft.getAttribute('data-ag-leak-collapsed'), 'true');
    const p1 = leakedSoft.querySelector('p');
    assert.equal(p1.textContent.includes('<SYSTEM_MESSAGE>'), false);
    assert.match(p1.textContent, /正在并行审阅。/);
    const h3 = leakedSoft.querySelector('h3');
    assert.equal(h3.getAttribute('data-ag-leak-tail'), 'true');
    const bar = leakedSoft.querySelector('.ag-leak-fold-bar');
    assert.ok(bar);
    assert.equal(bar.getAttribute('data-maga-own'), '1');

    // Click expands cleanly and restores full original text
    bar.click();
    assert.equal(leakedSoft.getAttribute('data-ag-leak-collapsed'), 'false');
    assert.equal(p1.textContent.includes('The following is a <SYSTEM_MESSAGE>'), true);

    // Second click re-collapses
    bar.click();
    assert.equal(leakedSoft.getAttribute('data-ag-leak-collapsed'), 'true');
    assert.equal(p1.textContent.includes('<SYSTEM_MESSAGE>'), false);

    // 2. <br>-split bubble trims bare role token and hides <br> + leaked tail
    const leakedBr = dom.window.document.getElementById('leaked-br');
    assert.equal(leakedBr.getAttribute('data-ag-leak-quarantined'), 'true');
    assert.equal(leakedBr.querySelector('p').textContent.trim(), '正在等待冒烟完成。');

    // 3. Prose explanation with <code>/<pre> is untouched
    const safeProse = dom.window.document.getElementById('safe-prose');
    assert.equal(safeProse.hasAttribute('data-ag-leak-quarantined'), false);
    assert.equal(safeProse.querySelector('.ag-leak-fold-bar'), null);

    // 4. User bubble is NEVER touched
    const userRoot = dom.window.document.querySelector('#user-bubble [data-markdown-root]');
    assert.equal(userRoot.hasAttribute('data-ag-leak-quarantined'), false);

    // 5. Disabling & sync (or dispose) restores all original text nodes and strips all attrs/buttons
    enabled = false;
    quarantine.sync();
    assert.equal(leakedSoft.hasAttribute('data-ag-leak-quarantined'), false);
    assert.equal(leakedSoft.querySelector('.ag-leak-fold-bar'), null);
    assert.equal(p1.textContent.includes('The following is a <SYSTEM_MESSAGE>'), true);
    assert.equal(leakedBr.querySelector('p').textContent.includes('user'), true);

    quarantine.dispose();
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.NodeFilter = prevNodeFilter;
  }
});

test('Remote extractStepRecord splits PLANNER_RESPONSE eosLeak & Settings UI exposes token cap and leak guards', () => {
  const norm = extractStepRecord(
    {
      idx: 304,
      step: {
        case: 'plannerResponse',
        value: { response: REAL_LEAK_SAMPLE },
      },
      status: 3,
    },
    304
  );
  assert.equal(norm.text, '主干合并、推送、部署与守护进程重启已成功，在线体检已通过，正等待桌面端实时冒烟收尾后清理隔离工作树。');
  assert.ok(norm.eosLeak);
  assert.ok(norm.eosLeak.lines >= 6);
  assert.match(norm.eosLeak.preview, /<SYSTEM_MESSAGE>/);

  // Remote PWA timeline-view renders .rc-eos-leak-fold for both text+eosLeak and leak-only (text === '') steps
  const leakOnlyStep = extractStepRecord(
    {
      idx: 305,
      step: {
        case: 'plannerResponse',
        value: {
          response:
            'user\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user.\n<SYSTEM_MESSAGE>\n[board] x\n</SYSTEM_MESSAGE>',
        },
      },
      status: 3,
    },
    305
  );
  assert.equal(leakOnlyStep.text, '');
  assert.ok(leakOnlyStep.eosLeak);

  const tlDom = new JSDOM('<!doctype html><html><body><h1 id="t"></h1><div id="s"></div><div id="tl"></div></body></html>');
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = tlDom.window.document;
  globalThis.window = tlDom.window;
  try {
    const cid = '44444444-5555-6666-7777-888888888888';
    const refs = {
      detailTitle: tlDom.window.document.getElementById('t'),
      detailSub: tlDom.window.document.getElementById('s'),
      timeline: tlDom.window.document.getElementById('tl'),
    };
    const state = {
      selectedId: cid,
      snapshotLoading: false,
      snapshots: new Map([
        [
          cid,
          {
            cascadeId: cid,
            source: 'live',
            status: 'IDLE',
            steps: [norm, leakOnlyStep],
            waitingSteps: [],
          },
        ],
      ]),
      streams: new Map(),
      conversations: [{ id: cid, title: 'Leak Guard Test', status: 'IDLE', waitingSteps: [] }],
      identity: { role: 'steer' },
      hostAttached: true,
      wsStatus: 'connected',
    };
    renderDetailTimeline({ state, refs, onSelectConversation: () => {} });
    const folds = refs.timeline.querySelectorAll('.rc-eos-leak-fold');
    assert.equal(folds.length, 2, 'both text+eosLeak and leak-only steps must render .rc-eos-leak-fold');
    assert.match(folds[0].textContent, /<SYSTEM_MESSAGE>/);
    assert.match(folds[1].textContent, /\[board\] x/);
  } finally {
    tlDom.window.close();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }

  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const doc = dom.window.document;
  const L = (zh) => zh;

  const acFrag = renderL3AutoCompact(
    {
      ...DEFAULT_STUDIO_PREFS,
      autoCompactMode: 'auto',
      autoCompactHighWaterPct: 75,
      autoCompactHighWaterTokens: 300000,
      autoCompactEosLeakGuard: true,
      autoCompactTriggers: { longTimer: true, modelRequest: true, highWater: true },
    },
    { L, doc }
  );
  const acWrap = doc.createElement('div');
  acWrap.appendChild(acFrag);
  assert.ok(acWrap.querySelector('[data-ms-seg-key="autoCompactHighWaterPct"][data-ms-seg-val="65"]'));
  assert.ok(acWrap.querySelector('[data-ms-seg-key="autoCompactHighWaterPct"][data-ms-seg-val="70"]'));
  assert.ok(acWrap.querySelector('[data-ms-seg-key="autoCompactHighWaterTokens"][data-ms-seg-val="300000"]'));
  assert.ok(acWrap.querySelector('[data-ms-key="autoCompactEosLeakGuard"]'));

  const streamCard = renderL2Stream(
    { ...DEFAULT_STUDIO_PREFS, autoCompactHighWaterTokens: 300000, quarantineEosLeaks: true },
    { modules: { claudeUxCodeFold: true } },
    { studioPrefs: { getStepStreamMode: () => 'inline' }, L, doc }
  );
  assert.ok(streamCard.querySelector('[data-ms-key="quarantineEosLeaks"]'));
  assert.match(streamCard.textContent, /300k/);
});
