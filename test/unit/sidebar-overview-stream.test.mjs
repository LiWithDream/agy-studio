import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { makeTempDir } from '../helpers/tmp.mjs';
import { withDomGlobals } from '../helpers/dom.mjs';
import { JSDOM } from 'jsdom';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { encodeLenField } from '../helpers/sqlite-proto.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO = path.resolve(__dirname, '..', '..');
import { loadCustomJsScriptSync, evalCustomJsInDom } from '../helpers/custom-js.mjs';
const customJsScript = loadCustomJsScriptSync();

async function waitFor(condition, timeout = 1500) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await delay(15);
  }
  return Boolean(condition());
}

function setupDom(t, { window }) {
  const { navigator, MouseEvent, KeyboardEvent, requestAnimationFrame, cancelAnimationFrame } = window;
  withDomGlobals(t, { window, navigator, MouseEvent, KeyboardEvent, requestAnimationFrame: requestAnimationFrame?.bind(window), cancelAnimationFrame: cancelAnimationFrame?.bind(window) });
  t.after(() => window.close());
}

function checkFields(actual, expected) { for (const [key, value] of Object.entries(expected)) assert.equal(actual[key], value, key); }

test('computeSidebarProjectAllocation balances 4/8 budgets, protects priority chats & honors overrides', async () => {
  const { computeSidebarProjectAllocation } = await import('../../desktop/modules/sidebar-project-allocation.mjs');
  const project = (id, chats, collapsed = false, expandedOverride = false) => ({ id, chats, collapsed, expandedOverride });
  const mkChats = (prefix, count, overrides = {}) => Array.from({ length: count }, (_, i) => ({ id: `${prefix}-${i + 1}`, title: `${prefix} Chat ${i + 1}`, updatedAt: 1000 - i * 10, status: overrides[i] || null }));
  const asym = computeSidebarProjectAllocation([project('levi', mkChats('levi', 1)), project('cluster', mkChats('cluster', 1)), project('sscl', mkChats('sscl', 1)), project('maga', mkChats('maga', 25))], { maxPerProject: 4, maxTotal: 8 });
  assert.deepEqual(asym.items.map(x => x.visibleChats.length), [1, 1, 1, 4]); assert.equal(asym.items[3].hiddenCount, 21);
  assert.equal(asym.totalVisible, 7);
  const multi = computeSidebarProjectAllocation([project('maga', mkChats('maga', 25)), project('sscl', mkChats('sscl', 8)), project('levi', mkChats('levi', 6))], { maxPerProject: 4, maxTotal: 8 });
  assert.deepEqual(multi.items.map(x => x.visibleChats.length), [3, 3, 2]); assert.equal(multi.totalVisible, 8);
  const prio = computeSidebarProjectAllocation([project('maga', mkChats('maga', 10, { 7: { kind: 'pending', subkind: 'terminal' }, 9: { kind: 'running', subkind: 'orbit' } }))], { maxPerProject: 4, maxTotal: 8, activeId: 'maga-6' });
  assert.deepEqual(prio.items[0].visibleChats.map(c => c.id), ['maga-1', 'maga-6', 'maga-8', 'maga-10']);
  const ovr = computeSidebarProjectAllocation([project('col', mkChats('col', 12), true, false), project('exp', mkChats('exp', 7), false, true), project('sib', mkChats('sib', 5))], { maxPerProject: 4, maxTotal: 8 });
  assert.equal(ovr.items[0].visibleChats.length, 0); assert.equal(ovr.items[1].visibleChats.length, 7); assert.equal(ovr.items[2].visibleChats.length, 4);
  const unl = computeSidebarProjectAllocation([project('maga', mkChats('maga', 12))], { maxPerProject: 0, maxTotal: 0 });
  assert.equal(unl.items[0].visibleChats.length, 12); assert.equal(unl.items[0].hiddenCount, 0); assert.equal(unl.items[0].canCollapseToCompact, false);
  const nowSec = 1_800_000_000;
  const mkAgedChats = (prefix, agesSec, overrides = {}) => agesSec.map((age, i) => ({ id: `${prefix}-${i + 1}`, title: `${prefix} Chat ${i + 1}`, updatedAt: nowSec - age, status: overrides[i] || null }));
  const weighted = computeSidebarProjectAllocation([
    project('maga', mkAgedChats('maga', [60, 120, 600, 3600, 7200, 10800, 200000], { 0: { kind: 'running', subkind: 'subagent' }, 1: { kind: 'unread', subkind: 'dot' } })),
    project('opencode', mkAgedChats('oc', [30 * 3600, 32 * 3600, 40 * 3600])), project('sscl', mkAgedChats('sscl', [72 * 3600, 90 * 3600, 100 * 3600])),
    project('xiaomi', mkAgedChats('xm', [150 * 3600, 160 * 3600])), project('creative', mkAgedChats('cr', [155 * 3600, 180 * 3600])), project('cluster', mkAgedChats('cl', [220 * 3600, 240 * 3600])),
    project('boundary', mkAgedChats('bd', [260 * 3600]))
  ], { maxPerProject: 5, maxTotal: 10, nowSec });
  assert.deepEqual(weighted.items.map(x => x.visibleChats.length), [5, 1, 1, 1, 1, 1, 0]); assert.equal(weighted.totalVisible, 10);
  assert.equal(weighted.attentionTotal, 2);
  const dualActive = computeSidebarProjectAllocation([
    project('maga', mkAgedChats('maga', [30, 60, 90, 1200, 7200, 14400, 200000], { 0: { kind: 'running', subkind: 'orbit' }, 1: { kind: 'running', subkind: 'orbit' }, 2: { kind: 'running', subkind: 'subagent' } })),
    project('levi', mkAgedChats('levi', [300, 600, 1000, 12 * 3600, 30 * 3600, 35 * 3600], { 0: { kind: 'running', subkind: 'subagent' }, 2: { kind: 'running', subkind: 'timer' } })),
    project('old-first', mkAgedChats('of', [260 * 3600, 270 * 3600])), project('mid-1d', mkAgedChats('m1', [26 * 3600, 30 * 3600])), project('mid-3d', mkAgedChats('m3', [72 * 3600, 80 * 3600])),
    project('mid-6d', mkAgedChats('m6', [150 * 3600, 160 * 3600]))
  ], { maxPerProject: 5, maxTotal: 12, nowSec });
  assert.deepEqual(dualActive.items.map(x => x.visibleChats.length), [5, 4, 0, 1, 1, 1], 'active projects claim 5 + 4 and fresher dormant projects beat older dormant ones even when listed later');
  const unreadPrio = computeSidebarProjectAllocation([project('p-unread', mkAgedChats('u', [60, 120, 180, 240, 300, 360], { 3: { kind: 'unread', subkind: 'dot' }, 4: { kind: 'unread', subkind: 'dot' }, 5: { kind: 'running', subkind: 'command' } }))], { maxPerProject: 3, maxTotal: 8, nowSec });
  assert.deepEqual(unreadPrio.items[0].visibleChats.map(c => c.id), ['u-4', 'u-5', 'u-6'], 'running + unread chats beat read idle chats in head');
  assert.deepEqual(unreadPrio.items[0].hiddenStatus, { pending: 0, pendingSubkind: null, running: 0, runningSubkind: '', unread: 0 });
  const excessHidden = computeSidebarProjectAllocation([project('p-busy', mkAgedChats('b', [60, 120, 180, 240, 300], {
    0: { kind: 'pending', subkind: 'terminal' }, 1: { kind: 'running', subkind: 'subagent' }, 2: { kind: 'running', subkind: 'timer' }, 3: { kind: 'unread', subkind: 'dot' },
    4: { kind: 'unread', subkind: 'dot' }
  }))], { maxPerProject: 2, maxTotal: 8, nowSec });
  assert.deepEqual(excessHidden.items[0].visibleChats.map(c => c.id), ['b-1', 'b-2']); assert.equal(excessHidden.items[0].hiddenStatus.running, 1);
  assert.equal(excessHidden.items[0].hiddenStatus.unread, 2);
  for (const activeId of ['maga-1', 'sscl-1']) {
    const allocation = computeSidebarProjectAllocation([
      project('maga', mkAgedChats('maga', [60, 120, 180, 240, 300, 360], { 0: { kind: 'running', subkind: 'orbit' } })),
      project('sscl', mkAgedChats('sscl', [72 * 3600, 80 * 3600, 90 * 3600, 100 * 3600])), project('old', mkAgedChats('old', [120 * 3600, 130 * 3600, 140 * 3600, 150 * 3600]))
    ], { maxPerProject: 5, maxTotal: 8, activeId, nowSec });
    assert.deepEqual(allocation.items.map(x => x.visibleChats.length), [5, 2, 1], 'selecting a visible chat preserves slot counts');
  }
  const smallOverride = computeSidebarProjectAllocation([
    project('maga', mkAgedChats('maga', [60, 120, 180, 240, 300, 360], { 0: { kind: 'running', subkind: 'orbit' } })),
    project('opencode', mkAgedChats('oc', [30 * 3600, 32 * 3600, 34 * 3600, 36 * 3600, 38 * 3600]), false, true), project('sscl', mkAgedChats('sscl', [72 * 3600, 80 * 3600]))
  ], { maxPerProject: 5, maxTotal: 7, nowSec });
  assert.equal(smallOverride.items[1].visibleChats.length, 5); assert.equal(smallOverride.items[1].canCollapseToCompact, true);
  assert.equal(smallOverride.expandedOverrideCount, 1);
  const fuzzRepro = [
    project('p1', mkAgedChats('p1', [60, 120, 180, 240, 300], { 0: { kind: 'running', subkind: 'orbit' } })),
    project('p2', mkAgedChats('p2', [60, 120, 180, 240, 300], { 0: { kind: 'running', subkind: 'orbit' } })), project('p3', mkAgedChats('p3', [60, 120, 180, 240, 300]))
  ];
  const baseCounts = computeSidebarProjectAllocation(fuzzRepro, { maxPerProject: 4, maxTotal: 8, activeId: 'p1-1', nowSec }).items.map(x => x.visibleChats.length);
  assert.deepEqual(baseCounts, [3, 3, 2]);
  for (const visId of ['p1-1', 'p1-2', 'p1-3', 'p2-1', 'p2-2', 'p3-1', 'p3-2']) {
    const nextCounts = computeSidebarProjectAllocation(fuzzRepro, { maxPerProject: 4, maxTotal: 8, activeId: visId, nowSec }).items.map(x => x.visibleChats.length);
    assert.deepEqual(nextCounts, baseCounts, `switching activeId to already-visible ${visId} must keep identical slot counts`);
  }
  const unreadActive = [project('u1', mkAgedChats('u1', [60, 120, 180, 240], { 0: { kind: 'unread', subkind: 'dot' } })), project('u2', mkAgedChats('u2', [60, 120, 180, 240]))];
  const uaNoActive = computeSidebarProjectAllocation(unreadActive, { maxPerProject: 4, maxTotal: 5, activeId: '', nowSec }).items.map(x => x.visibleChats.length);
  const uaWithActive = computeSidebarProjectAllocation(unreadActive, { maxPerProject: 4, maxTotal: 5, activeId: 'u1-1', nowSec }).items.map(x => x.visibleChats.length);
  assert.deepEqual(uaNoActive, [3, 2]); assert.deepEqual(uaWithActive, [3, 2], 'activeId on unread chat keeps its unread weight');
  const rescue = computeSidebarProjectAllocation([
    project('maga', mkAgedChats('maga', [60, 120, 180, 240, 300, 360], { 0: { kind: 'running', subkind: 'orbit' } })),
    project('levi', mkAgedChats('levi', [60, 120, 180, 240], { 0: { kind: 'running', subkind: 'subagent' } })), project('oc', mkAgedChats('oc', [30 * 3600, 32 * 3600])),
    project('sscl', mkAgedChats('sscl', [72 * 3600, 80 * 3600]))
  ], { maxPerProject: 5, maxTotal: 10, activeId: 'sscl-2', nowSec });
  assert.deepEqual(rescue.items.map(x => x.visibleChats.length), [5, 4, 0, 1]); assert.deepEqual(rescue.items[3].visibleChats.map(c => c.id), ['sscl-2']);
});

test('startup migrates each retired sidebar switch on disk and retains companion preferences', async t => {
  const { loadStudioPrefs } = await import('../../core/daemon/prefs-bundle.mjs');
  const stateDir = makeTempDir('agy-native-sidebar-', t);
  const file = path.join(stateDir, 'studio-prefs.json');
  const companion = {
    sidebarProjectMaxPerProject: 7, sidebarProjectMaxTotal: 15,
    sidebarProjectSortMode: 'usage', sidebarProjectSortCooldownSec: 60,
  };
  for (const [cap, hide] of [[true, false], [false, true], [true, true]]) {
    fs.writeFileSync(file, JSON.stringify({
      ...companion, sidebarProjectCapEnabled: cap,
      uiModules: { claudeUxHideSidebarProjects: hide, claudeUxRecentSection: true },
    }));
    const prefs = loadStudioPrefs({ stateDir });
    checkFields(prefs, { ...companion, sidebarProjectCapEnabled: false });
    checkFields(prefs.uiModules, { claudeUxHideSidebarProjects: false, claudeUxRecentSection: true });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), prefs);
  }
});

test('studio-prefs supports 3-mode stepStreamMode (compact default) without sidebar cap controls', async t => {
  const { DEFAULT_STUDIO_PREFS, sanitizeStudioPrefs } = await import('../../studio/shared/prefs-schema.mjs');
  const { createStudioPrefsRuntime } = await import('../../desktop/modules/studio-prefs.mjs');
  const { renderL2Chat } = await import('../../desktop/modules/settings/views.mjs');
  checkFields(DEFAULT_STUDIO_PREFS, { sidebarProjectCapEnabled: false, sidebarProjectMaxPerProject: 4, sidebarProjectMaxTotal: 8 });
  assert.equal(DEFAULT_STUDIO_PREFS.uiModules.claudeUxStepUnfold, false);
  assert.equal(sanitizeStudioPrefs({}).uiModules.claudeUxStepUnfold, false);
  assert.equal(sanitizeStudioPrefs({ uiModules: { claudeUxStepUnfold: true } }).uiModules.claudeUxStepUnfold, true);
  const sanitized = sanitizeStudioPrefs({ sidebarProjectCapEnabled: true, sidebarProjectMaxPerProject: 0, sidebarProjectMaxTotal: 99 });
  checkFields(sanitized, { sidebarProjectCapEnabled: false, sidebarProjectMaxPerProject: 0, sidebarProjectMaxTotal: 40 });
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/' }); setupDom(t, dom); let verbose = false;
  let baseStepUnfold;
  const root = dom.window.document.documentElement;
  const capAttrs = ['data-agy-sb-cap', 'data-agy-sb-cap-per', 'data-agy-sb-cap-total'];
  for (const key of capAttrs) root.setAttribute(key, '1');
  dom.window.__agyStudio = {
    getState: () => ({ modules: baseStepUnfold === undefined ? {} : { claudeUxStepUnfold: baseStepUnfold } }), setModule: (k, v) => { if (k === 'claudeUxStepUnfold') baseStepUnfold = Boolean(v); return true; }, setCjkScale: () => '95'
  };
  dom.window.document.documentElement.__reactFiber$root = { memoizedProps: { value: { getState: () => ({ getPrefValue: k => (k === 'verboseConversationSteps' ? verbose : undefined), setPrefValue: async (k, v) => { if (k === 'verboseConversationSteps') verbose = Boolean(v); } }) } } };
  const rootDiv = dom.window.document.createElement('div'); rootDiv.id = 'root';
  rootDiv.__reactFiber$root = dom.window.document.documentElement.__reactFiber$root; dom.window.document.body.appendChild(rootDiv);
  const prefsRt = createStudioPrefsRuntime({}); assert.equal(prefsRt.getStepStreamMode(), 'compact');
  baseStepUnfold = false; assert.equal(prefsRt.getStepStreamMode(), 'compact');
  for (const key of capAttrs) assert.equal(root.hasAttribute(key), false);
  await prefsRt.setStepStreamMode('inline');
  assert.equal(prefsRt.getStepStreamMode(), 'inline'); assert.equal(baseStepUnfold, true); assert.equal(verbose, false);
  await prefsRt.setStepStreamMode('verbose'); assert.equal(prefsRt.getStepStreamMode(), 'verbose'); assert.equal(baseStepUnfold, true);
  assert.equal(verbose, true); await prefsRt.setStepStreamMode('compact'); assert.equal(prefsRt.getStepStreamMode(), 'compact');
  assert.equal(baseStepUnfold, false); assert.equal(verbose, false);
  prefsRt.patch({ sidebarProjectMaxPerProject: 5, sidebarProjectMaxTotal: 10 }, { skipDaemon: true });
  for (const key of capAttrs) assert.equal(root.hasAttribute(key), false);
  const compactDefaultEl = renderL2Chat(prefsRt.get(), { modules: { claudeUxCodeFold: true } }, { studioPrefs: prefsRt, L: (_zh, en) => en });
  assert.equal(compactDefaultEl.querySelector('[data-ms-seg-val="compact"]')?.getAttribute('aria-checked'), 'true');
  assert.ok(compactDefaultEl.querySelector('[data-ms-seg-val="inline"]')); assert.ok(compactDefaultEl.querySelector('[data-ms-seg-val="verbose"]'));
  assert.equal(compactDefaultEl.querySelector('.agy-ms-stream-preview')?.getAttribute('data-mode'), 'compact');
  assert.ok(compactDefaultEl.querySelector('.agy-ms-sp-folded-tag')); assert.equal(compactDefaultEl.querySelector('.agy-ms-sp-detail-box'), null);
  await prefsRt.setStepStreamMode('inline');
  const streamEl = renderL2Chat(prefsRt.get(), { modules: { claudeUxCodeFold: true } }, { studioPrefs: prefsRt, L: (_zh, en) => en });
  assert.equal(streamEl.querySelector('[data-ms-seg-val="inline"]')?.getAttribute('aria-checked'), 'true');
  assert.doesNotMatch(streamEl.textContent || '', /对齐 Remote|Remote-like|matches Remote/i); const prevEl = streamEl.querySelector('.agy-ms-stream-preview');
  assert.equal(prevEl?.getAttribute('data-mode'), 'inline'); assert.equal(prevEl?.getAttribute('data-hide-thinking'), '1');
  assert.ok(streamEl.querySelector('.agy-ms-sp-prose')); assert.ok(streamEl.querySelector('.agy-ms-sp-action.is-summary'));
  assert.match(streamEl.textContent || '', /Explored, edited, ran command · 28s/);
  assert.doesNotMatch(streamEl.textContent || '', /Worked for 28s · Explored/); assert.equal(streamEl.querySelector('.agy-ms-sp-think'), null);
  await prefsRt.setStepStreamMode('verbose'); prefsRt.patch({ hideThinkingProse: false }, { skipDaemon: true });
  const verboseEl = renderL2Chat(prefsRt.get(), { modules: { claudeUxCodeFold: true } }, { studioPrefs: prefsRt, L: (_zh, en) => en });
  const verbosePrev = verboseEl.querySelector('.agy-ms-stream-preview'); assert.equal(verbosePrev?.getAttribute('data-mode'), 'verbose');
  assert.equal(verbosePrev?.getAttribute('data-hide-thinking'), '0'); assert.ok(verboseEl.querySelector('.agy-ms-sp-detail-box'));
  assert.ok(verboseEl.querySelector('.agy-ms-sp-think')); prefsRt.patch({ hideThinkingProse: true }, { skipDaemon: true });
  await prefsRt.setStepStreamMode('compact');
  prefsRt.dispose();
});

test('step-stream keeps prose open while compressing pure-tool worked-for blocks & tagging action cards', async t => {
  const { createStepStreamModule } = await import('../../desktop/modules/step-stream.mjs');
  const dom = new JSDOM(`<!doctype html><html><body> <div id="turn-host" data-testid="agent-response"> <div id="direct-wrap">
    <button id="btn-direct" type="button" data-testid="worked-for-collapsible" aria-expanded="false">Worked for 1m</button>
    <div id="direct-panel"><div class="select-text"><p>Intermediate summary text</p></div></div> </div> <div id="trailing-host"> <div class="flex min-w-0 items-center">
    <button id="btn-trailing" type="button" data-testid="worked-for-collapsible" aria-expanded="true">Worked for 2m</button> <span class="trailing" data-testid="step-plan-chip">3/3 steps</span> </div>
    <div id="trailing-panel"><div class="select-text"><p>Trailing summary text</p></div></div> </div> <div id="tools-only-wrap">
    <button id="btn-tools" type="button" data-testid="worked-for-collapsible" aria-expanded="false">Worked for 41s</button> <div id="tools-panel"> <div data-step-rows="true">
    <button type="button" data-testid="tool-group-collapsible" aria-expanded="false">Explored files, Ran command</button>
    <button type="button" data-testid="tool-group-collapsible" aria-expanded="false">Edited file</button> </div> </div> </div> <div id="tools-cjk-wrap">
    <button id="btn-tools-cjk" type="button" data-testid="worked-for-collapsible" aria-expanded="false"><span class="native-worked-lbl">已工作 42s</span></button> <div id="tools-cjk-panel">
    <div data-step-rows="true"> <button type="button" data-testid="tool-group-collapsible" aria-expanded="false">已探索文件、已运行命令</button> </div> </div> </div> <div id="active-tools-wrap">
    <button id="btn-active-tools" type="button" data-testid="worked-for-collapsible" aria-expanded="true">Worked for 9s</button> <div id="active-tools-panel">
    <span id="active-ephemeral" data-testid="ephemeral-tool-status">Running build</span> <div data-step-rows="true">
    <button type="button" data-testid="tool-group-collapsible" aria-expanded="false">Running build</button> </div> </div> </div> <div id="standalone-action-wrap" class="rounded-lg border">
    <button id="btn-ran-card" type="button" aria-expanded="false">Ran build · Exited with code 1</button> </div> <div id="cjk-action-wrap" class="rounded-lg bg-muted">
    <button id="btn-cjk-ran" type="button" aria-expanded="false">已运行 重新运行构建与全量测试套件</button> </div> <div id="combo-guard-wrap" class="rounded-lg border">
    <button id="btn-combo-guard" type="button" role="combobox" aria-haspopup="listbox" aria-expanded="false">Model choice</button> </div> <div data-markdown-root="true">
    <div id="md-btn-wrap" class="rounded-lg border"> <button id="btn-md-guard" type="button" aria-expanded="false">已运行 Markdown Quoted Block</button> </div> </div> </div> </body></html>`, { url: 'http://127.0.0.1/', pretendToBeVisual: true });
  setupDom(t, dom); const doc = dom.window.document; const btnDirect = doc.getElementById('btn-direct');
  const btnTrailing = doc.getElementById('btn-trailing'); const btnTools = doc.getElementById('btn-tools');
  const btnToolsCjk = doc.getElementById('btn-tools-cjk'); const btnActiveTools = doc.getElementById('btn-active-tools');
  const btnRan = doc.getElementById('btn-ran-card'); const btnCjkRan = doc.getElementById('btn-cjk-ran');
  for (const btn of [btnDirect, btnTrailing, btnTools, btnToolsCjk, btnActiveTools]) {
    btn.addEventListener('click', () => { const next = btn.getAttribute('aria-expanded') === 'true' ? 'false' : 'true'; btn.setAttribute('aria-expanded', next); });
  }
  const rt = {
    FEAT: { stepUnfold: true, collapseAnim: true, runningTimer: true, codeFold: true }, L: (_zh, en) => en, frame: fn => setTimeout(fn, 0), isTrustedClick: e => Boolean(e && e.__testTrusted),
    state: { disposed: false }, setLeafText: (el, txt) => { if (el.textContent !== txt) el.textContent = txt; },
    syncAttrTargetSet: (attr, nextSet) => {
      doc.querySelectorAll(`[${attr}]`).forEach(el => { if (!nextSet.has(el)) el.removeAttribute(attr); });
      for (const el of nextSet) el.setAttribute(attr, '1');
    }
  };
  const mod = createStepStreamModule(rt); mod.sync(); await delay(40);
  assert.equal(btnDirect.getAttribute('aria-expanded'), 'true', 'direct prose turn auto-expands');
  assert.equal(doc.getElementById('direct-wrap').getAttribute('data-ag-inline-stream'), 'true');
  assert.equal(doc.getElementById('direct-wrap').getAttribute('data-ag-inline-kind'), 'prose');
  assert.equal(doc.getElementById('trailing-host').getAttribute('data-ag-inline-stream'), 'true', 'trailing wrapper marks outer host');
  assert.equal(doc.getElementById('tools-only-wrap').getAttribute('data-ag-inline-kind'), 'tools');
  assert.equal(btnTools.getAttribute('aria-expanded'), 'false', 'pure-tool worked block stays compressed');
  assert.equal(btnTools.getAttribute('data-ag-has-summary'), '1');
  assert.equal(btnTools.querySelector('.ag-worked-inline-summary')?.textContent, 'Explored files, Ran command · Edited file · 41s');
  assert.equal(btnToolsCjk.getAttribute('data-ag-has-summary'), '1');
  assert.equal(btnToolsCjk.querySelector('.ag-worked-inline-summary')?.textContent, '已探索文件、已运行命令 · 42s');
  assert.equal(btnToolsCjk.querySelector('.native-worked-lbl')?.textContent, '已工作 42s', 'native span stays untouched'); rt.FEAT.stepUnfold = false;
  mod.sync(); assert.equal(btnToolsCjk.hasAttribute('data-ag-has-summary'), false);
  assert.equal(btnToolsCjk.querySelector('.ag-worked-inline-summary'), null); rt.FEAT.stepUnfold = true; mod.sync(); await delay(40);
  assert.equal(btnToolsCjk.getAttribute('data-ag-has-summary'), '1');
  assert.equal(doc.getElementById('active-tools-wrap').getAttribute('data-ag-inline-kind'), null);
  assert.equal(btnActiveTools.getAttribute('aria-expanded'), 'true'); doc.getElementById('active-ephemeral').remove();
  const lateProse = doc.createElement('div'); lateProse.className = 'select-text'; lateProse.innerHTML = '<p>Late intermediate brief</p>';
  doc.getElementById('active-tools-panel').appendChild(lateProse); btnActiveTools.setAttribute('aria-expanded', 'false');
  mod.handleAriaExpandedMutation(btnActiveTools); await delay(40);
  assert.equal(btnActiveTools.getAttribute('aria-expanded'), 'true', 'late prose turn re-expands cleanly after active tools');
  assert.equal(doc.getElementById('active-tools-wrap').getAttribute('data-ag-inline-kind'), 'prose');
  assert.equal(btnRan.getAttribute('data-maga-action-card'), '1');
  assert.equal(doc.getElementById('standalone-action-wrap').hasAttribute('data-maga-action-card'), false);
  assert.equal(doc.getElementById('standalone-action-wrap').getAttribute('data-maga-action-card-wrap'), '1');
  assert.equal(btnCjkRan.getAttribute('data-maga-action-card'), '1');
  assert.equal(doc.getElementById('cjk-action-wrap').hasAttribute('data-maga-action-card'), false);
  assert.equal(doc.getElementById('cjk-action-wrap').getAttribute('data-maga-action-card-wrap'), '1');
  assert.equal(doc.getElementById('btn-combo-guard').hasAttribute('data-maga-action-card'), false);
  assert.equal(doc.getElementById('combo-guard-wrap').hasAttribute('data-maga-action-card-wrap'), false);
  assert.equal(doc.getElementById('btn-md-guard').hasAttribute('data-maga-action-card'), false);
  assert.equal(doc.getElementById('md-btn-wrap').hasAttribute('data-maga-action-card-wrap'), false); btnRan.setAttribute('aria-expanded', 'true');
  const expandedOut = doc.createElement('pre'); expandedOut.textContent = '18 passed'; doc.getElementById('standalone-action-wrap').appendChild(expandedOut);
  mod.syncCustomDomFlags(); assert.equal(btnRan.getAttribute('data-maga-action-card'), '1');
  assert.equal(doc.getElementById('standalone-action-wrap').hasAttribute('data-maga-action-card-wrap'), false);
  const evTools = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }); evTools.__testTrusted = true; btnTools.dispatchEvent(evTools);
  assert.equal(btnTools.getAttribute('aria-expanded'), 'true'); mod.sync();
  assert.equal(btnTools.getAttribute('aria-expanded'), 'true', 'manual user expand on tool block stays open');
  btnTrailing.setAttribute('aria-expanded', 'false'); mod.handleAriaExpandedMutation(btnTrailing); await delay(40);
  assert.equal(btnTrailing.getAttribute('aria-expanded'), 'true', 'turn-end auto-collapse snaps back open');
  const ev = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }); ev.__testTrusted = true; btnTrailing.dispatchEvent(ev);
  assert.equal(btnTrailing.getAttribute('aria-expanded'), 'false'); mod.sync();
  assert.equal(btnTrailing.getAttribute('aria-expanded'), 'false', 'manual user collapse stays collapsed'); mod.dispose();
  assert.equal(doc.querySelector('[data-ag-inline-stream]'), null); assert.equal(doc.querySelector('[data-ag-inline-worked]'), null);
  assert.equal(doc.querySelector('[data-ag-has-summary]'), null); assert.equal(doc.querySelector('.ag-worked-inline-summary'), null);
  assert.equal(doc.querySelector('[data-maga-action-card]'), null); assert.equal(doc.querySelector('[data-maga-action-card-wrap]'), null);
  assert.equal(doc.querySelector('[data-maga-running]'), null);
});

test('step-stream unifies standalone l4 div[role="button"] command steps, summaries, running orbit, and guardrails', async t => {
  const { createStepStreamModule } = await import('../../desktop/modules/step-stream.mjs');
  const dom = new JSDOM(`<!doctype html><html><body> <div id="pane-root"> <div id="antigravity.agentSidePanelInputBox"> <button id="cancel-btn" data-testid="input-cancel-button" type="button">Stop</button> </div>
    <div data-testid="agent-response"> <div id="worked-single-cmd-wrap"> <button id="btn-worked-single-cmd" type="button" data-testid="worked-for-collapsible" aria-expanded="false"> <span>已工作 6s</span>
    </button> <div id="worked-single-cmd-panel"> <div id="single-cmd-rows" data-step-rows="true" class="flex flex-col gap-0.5"> <div class="flex flex-row" data-step-index="41">
    <div class="min-w-0 grow"> <div class="flex flex-col">
    <div id="standalone-l4-ran" tabindex="0" role="button" aria-expanded="false" class="group flex w-full min-w-0 items-center min-h-8 py-1 px-2 select-none cursor-pointer rounded-lg hover:bg-muted">
    <div class="flex min-w-0 items-center gap-x-1"> <span class="truncate"><span class="shimmer-text-mask"><span class="shimmer-text-content"><span>
    <div class="flex flex-row items-center gap-1 overflow-hidden whitespace-nowrap text-muted-foreground"> <span class="text-muted-foreground">已运行</span>
    <span class="truncate text-muted-foreground">核验 .githooks 主分支守卫逻辑</span> </div> </span></span></span></span> </div>
    <div class="flex items-center shrink-0"><svg class="ml-1 h-3.5 w-3.5"></svg></div> </div> <div id="standalone-l4-expanded-out">
    <div class="select-text"><p>stdout line inside expanded command</p></div> <div class="flex flex-col"> <div id="nested-inside-supp" role="button" aria-expanded="false">Nested details</div> </div>
    </div> </div> </div> </div> </div> </div> </div>  <div id="mixed-rows" data-step-rows="true" class="flex flex-col gap-0.5"> <div class="relative">
    <button id="tg-btn" type="button" data-testid="tool-group-collapsible" aria-expanded="true">已探索文件、已运行命令</button> <div id="tg-panel"> <div class="flex flex-row" data-step-index="50">
    <div class="min-w-0 grow"> <div class="flex flex-col">
    <div id="substep-inside-tg" role="button" aria-expanded="false" class="group flex w-full min-w-0 items-center min-h-8 py-1 px-2 cursor-pointer rounded-lg">
    <div><span>已运行</span><span>内部子命令</span></div> <div><svg></svg></div> </div> </div> </div> </div> </div> </div>  <div class="flex flex-row" data-step-index="51"> <div class="min-w-0 grow">
    <div class="debug-wrap"> <div class="flex flex-col">
    <div id="wrapped-l4-en" role="button" aria-expanded="false" class="group flex w-full min-w-0 items-center min-h-8 py-1 px-2 cursor-pointer rounded-lg">
    <div class="flex min-w-0 items-center gap-x-1"> <span class="truncate"><div><span>Ran</span><span>Check git status</span></div></span> </div>
    <div class="flex items-center shrink-0"><svg></svg></div> </div> </div> </div> </div> </div>  <div class="flex flex-row" data-step-index="52"> <div class="min-w-0 grow"> <div class="flex flex-col">
    <div id="static-l4-row" class="group flex w-full min-w-0 items-center min-h-8 py-1 px-2 select-none"> <div class="flex min-w-0 items-center gap-x-1">
    <span class="truncate"><span class="shimmer-text-mask"><span>已检查只读配置</span></span></span> </div> </div> </div> </div> </div>  <div class="flex flex-row" data-step-index="53">
    <div class="min-w-0 grow"> <div class="flex flex-col">
    <div id="running-l4-cmd" role="button" aria-expanded="false" class="group flex w-full min-w-0 items-center min-h-8 py-1 px-2 cursor-pointer rounded-lg">
    <div class="flex min-w-0 items-center gap-x-1">
    <span class="truncate"><span class="shimmer-text-mask"><span><div><span id="run-verb">Running</span><span id="run-summary">Verify build suite</span></div></span></span></span> </div>
    <div id="run-chev-wrap" class="flex items-center shrink-0"><svg></svg></div> </div> </div> </div> </div> </div> </div> </div> </body></html>`, { url: 'http://127.0.0.1/', pretendToBeVisual: true });
  setupDom(t, dom); const doc = dom.window.document; const btnWorked = doc.getElementById('btn-worked-single-cmd');
  btnWorked.addEventListener('click', () => { const next = btnWorked.getAttribute('aria-expanded') === 'true' ? 'false' : 'true'; btnWorked.setAttribute('aria-expanded', next); });
  const rt = {
    FEAT: { stepUnfold: true, collapseAnim: true, runningTimer: true, codeFold: true }, L: (_zh, en) => en, frame: fn => setTimeout(fn, 0), isTrustedClick: e => Boolean(e && e.__testTrusted),
    state: { disposed: false }, setLeafText: (el, txt) => { if (el.textContent !== txt) el.textContent = txt; },
    syncAttrTargetSet: (attr, nextSet) => {
      doc.querySelectorAll(`[${attr}]`).forEach(el => { if (!nextSet.has(el)) el.removeAttribute(attr); });
      for (const el of nextSet) el.setAttribute(attr, '1');
    }
  };
  const mod = createStepStreamModule(rt); mod.sync(); await delay(40);
  assert.equal(doc.getElementById('standalone-l4-ran').getAttribute('data-maga-step-trigger'), '1');
  assert.equal(doc.getElementById('wrapped-l4-en').getAttribute('data-maga-step-trigger'), '1');
  assert.equal(doc.getElementById('running-l4-cmd').getAttribute('data-maga-step-trigger'), '1');
  assert.equal(doc.getElementById('static-l4-row').getAttribute('data-maga-step-static'), '1');
  assert.equal(doc.getElementById('single-cmd-rows').getAttribute('data-maga-has-tools'), '1');
  assert.equal(doc.getElementById('nested-inside-supp').hasAttribute('data-maga-step-trigger'), false);
  assert.equal(doc.getElementById('substep-inside-tg').hasAttribute('data-maga-step-trigger'), false);
  assert.equal(doc.getElementById('substep-inside-tg').hasAttribute('data-maga-action-card'), false); const runningEl = doc.getElementById('running-l4-cmd');
  assert.equal(runningEl.getAttribute('data-maga-running'), '1');
  assert.ok(runningEl.querySelector(':scope > .ag-orbit-dots'), 'running standalone step gets orbit spinner');
  const timerEl = runningEl.querySelector(':scope > .ag-elapsed-timer'); assert.ok(timerEl, 'running standalone step gets elapsed timer');
  assert.equal(timerEl.nextElementSibling, doc.getElementById('run-chev-wrap')); doc.getElementById('run-verb').textContent = 'Ran'; mod.sync();
  assert.equal(runningEl.hasAttribute('data-maga-running'), false); assert.equal(runningEl.querySelector(':scope > .ag-orbit-dots'), null);
  doc.getElementById('cancel-btn').remove(); mod.sync(); await delay(40);
  assert.equal(doc.getElementById('worked-single-cmd-wrap').getAttribute('data-ag-inline-kind'), 'tools');
  assert.equal(btnWorked.getAttribute('aria-expanded'), 'false');
  assert.equal(btnWorked.querySelector('.ag-worked-inline-summary')?.textContent, '已运行 核验 .githooks 主分支守卫逻辑 · 6s'); mod.dispose();
  assert.equal(doc.querySelector('[data-maga-step-trigger]'), null); assert.equal(doc.querySelector('[data-maga-step-static]'), null);
});

test('built user/custom.js preserves native Pinned and Projects rows alongside one-click machine filters and the live Command Center badge', async t => {
  const nowSec = Math.floor(Date.now() / 1000);
  const mkProjChats = (pid, count) => Array.from({ length: count }, (_, i) => [
    `${pid}-c-${i + 1}`,
    {
      annotations: { title: `${pid} Chat ${i + 1}` }, lastModifiedTime: { seconds: nowSec - (i + 1) * 60 }, trajectoryMetadata: { projectId: pid }, status: i === 0 && pid === 'p-alpha' ? 2 : 1
    }
  ]);
  const summaries = Object.fromEntries([
    ['pending', { summary: 'Waiting', waitingSteps: [{}] }],
    ['rc~dev~00000000-1111-2222-3333-444444444444', { summary: 'Cached', waitingSteps: [{}], offlineRemoteControlCache: true }],
    ['pin-1', { annotations: { title: 'Pinned Chat', pinned: true }, lastModifiedTime: { seconds: nowSec - 5 }, status: 1 }], ...mkProjChats('p-alpha', 1), ...mkProjChats('p-maga', 10),
    ['stand-1', { annotations: { title: 'Standalone One' }, lastModifiedTime: { seconds: nowSec - 120 }, trajectoryMetadata: { projectId: 'outside-of-project' }, status: 1 }]
  ]);
  const dom = new JSDOM(`<!doctype html><html><body><div id="root"> <div class="bg-sidebar"> <button data-testid="automations-button">Automations</button> <a href="/customizations">Skills</a>
    <button data-testid="customize-sidebar-button"></button>
    <div class="sb-grand flex-1 overflow-y-auto flex flex-col"> <div class="sb-parent w-full relative"> <div data-testid="conversation-list-sidebar">
    <div class="w-full relative" style="height: 300px;"> <div data-index="0" style="position: sticky; top: 0px;"><div data-testid="section-header" data-title="Pinned">Pinned</div></div>
    <div data-index="1" style="position: absolute; transform: translateY(24px);">
    <div data-testid="conversation-row-sidebar" data-pinned="true" data-cascade-id="pin-1"><a href="/c/pin-1">Pinned Chat</a></div> </div>
    <div data-index="2" style="position: absolute; transform: translateY(60px);"> <div data-testid="section-header"><span>Projects</span><button data-testid="sidebar-add-project-button"></button></div>
    </div> </div> </div> </div> </div> </div> <div id="antigravity.agentSidePanelInputBox"><textarea></textarea></div> </div></body></html>`, { url: 'http://127.0.0.1/', pretendToBeVisual: true, runScripts: 'outside-only' });
  setupDom(t, dom); const { window } = dom; const doc = window.document;
  const storeState = {
    sidebarProjects: { projects: [{ id: 'p-alpha', name: 'Alpha', folderUris: ['file:///tmp/alpha'], archived: false }, { id: 'p-maga', name: 'MAGA', folderUris: ['file:///tmp/maga'], archived: false }] },
    trajectorySummaries: { summaries, indexes: { pinned: ['pin-1'], sidebar: Object.keys(summaries).filter(k => k !== 'pin-1') } }
  };
  doc.querySelector('[data-testid="conversation-list-sidebar"]').firstElementChild.__reactFiber$sb = { memoizedProps: { sidebarStore: { getState: () => storeState, subscribe: () => () => {}, dispatch: () => {} }, sidebarRouter: { state: { location: { pathname: '/' } }, navigate: () => {} } } };
  window.TextEncoder = TextEncoder;
  const toggles = [], filterBy = new Set(['unread']);
  doc.querySelector('[data-testid="customize-sidebar-button"]').__reactFiber$env = {
    memoizedProps: {
      locations: [{ id: 'local' }, { id: 'rc~dev', label: 'Laptop' }],
      filterBy, toggleFilter(key) {
        toggles.push(key);
        if (!filterBy.delete(key)) filterBy.add(key);
      },
    },
  };
  window.ctx = { modules: { i18n: true, claudeUxProjects: true }, onCleanup: () => {} };
  evalCustomJsInDom(dom, customJsScript);
  assert.ok(doc.querySelector('[data-pinned="true"] a[href="/c/pin-1"]'));
  assert.ok(doc.querySelector('[data-testid="sidebar-add-project-button"]'));
  assert.equal(doc.querySelector('[data-ag-sb-hide-proj], #ag-claude-sidebar-projects'), null);
  assert.ok(doc.getElementById('ag-claude-recent-section'), 'mounts default-on Recents below #ag-sb-env-bar');
  const nav = doc.getElementById('ag-claude-projects-nav-btn');
  const badge = nav.querySelector('.ag-proj-nav-badge');
  assert.equal(badge.hidden, false);
  assert.equal(badge.textContent, '1', 'cached waiting steps do not contribute to the badge');
  const bar = doc.getElementById('ag-sb-env-bar');
  const selected = key => bar.querySelector('[aria-pressed="true"]')?.dataset.env === key;
  assert.ok(selected(''));
  bar.querySelector('[data-env="env:rc~dev"]').click();
  assert.ok(await waitFor(() => selected('env:rc~dev')));
  bar.querySelector('[data-env="env:local"]').click();
  assert.ok(await waitFor(() => selected('env:local')));
  assert.deepEqual(toggles, ['env:rc~dev', 'env:rc~dev', 'env:local']);
  assert.deepEqual([...filterBy], ['unread', 'env:local']);
  nav.click();
  const view = doc.getElementById('ag-claude-projects-view');
  assert.equal(view.dataset.agProjView, 'hub');
  assert.equal(view.querySelector('[data-view], .ag-proj-strip'), null);
  assert.equal(view.querySelector('.ag-hub-dec-card').dataset.cid, 'pending');
  assert.ok(view.querySelector('[data-terminal-id="rc~dev"]'));
  assert.equal(view.querySelector('[data-terminal-id="rc~dev"] .ag-hub-card'), null);
  assert.doesNotMatch(view.textContent, /Cached/);
  assert.equal(view.querySelectorAll('.ag-hub-card').length, 2);
  view.querySelector('.ag-hub-card[data-instance-key="local::p-alpha"]').click();
  assert.ok(view.querySelector('.ag-ledger-entry[data-cid="p-alpha-c-1"] [data-status="running"]'));
  view.querySelector('.ag-ledger-header button').click();
  view.querySelector('.ag-hub-card[data-instance-key="local::p-maga"]').click();
  assert.equal(view.querySelectorAll('.ag-ledger-entry').length, 10);
  assert.equal(view.querySelector('[data-status="offline"], .ag-ledger-entry[data-cid^="rc~dev~"]'), null);
  window.__agyStudio.dispose();
  assert.equal(bar.isConnected, false);
  assert.equal(doc.getElementById('ag-claude-sidebar-projects'), null);
});

test('compact Recents restores native CUd rows and updates collapsed folder badges on expansion changes', async t => {
  const dom = new JSDOM(`<!doctype html><body>
    <section id="ag-claude-sidebar-projects"></section><div id="ag-sbp-sort-menu"></div>
    <div id="wrap" data-ag-sb-unified="empty" style="--ag-sb-pinned-height: 0px">
      <div data-testid="conversation-list-sidebar"><div data-sidebar-section-drop-id="p1">
        <div class="group/header"><button data-testid="project-header" aria-expanded="false" title="Alpha">Alpha</button></div>
        <div class="CUd" data-index="1" data-ag-sb-hide-proj="1" data-ag-sb-shift-up="1" style="transform: translateY(40px)">
          <div data-testid="conversation-row-sidebar">Native chat</div>
        </div>
      </div></div>
    </div></body>`, { url: 'http://127.0.0.1/', pretendToBeVisual: true, runScripts: 'outside-only' });
  setupDom(t, dom);
  const { window } = dom, doc = window.document;
  const row = doc.querySelector('.CUd'), header = doc.querySelector('[data-testid="project-header"]');
  const state = { trajectorySummaries: { summaries: { chat: { summary: 'Native chat', status: 2 } } } };
  doc.querySelector('[data-sidebar-section-drop-id]').__reactFiber$sb = { memoizedProps: {
    sidebarStore: { getState: () => state, subscribe: () => () => {} },
    sidebarGroups: [{ id: 'p1', label: 'Alpha', conversationIds: ['chat'] }],
  } };
  window.ctx = { modules: { claudeUxRecentSection: true, claudeUxHideSidebarProjects: true } };
  evalCustomJsInDom(dom, customJsScript);
  const wrap = doc.getElementById('wrap');
  assert.equal(wrap.style.getPropertyValue('--ag-sb-pinned-height'), '');
  assert.equal(doc.querySelector('#ag-claude-sidebar-projects, #ag-sbp-sort-menu'), null);
  assert.equal(doc.querySelector('[data-ag-sb-unified], [data-ag-sb-hide-proj], [data-ag-sb-shift-up]'), null);
  const recent = doc.querySelector('#ag-claude-recent-section[data-mode="compact"]');
  assert.equal(recent.parentElement, doc.querySelector('[data-testid="conversation-list-sidebar"]'));
  assert.equal(recent.nextElementSibling, doc.querySelector('[data-sidebar-section-drop-id="p1"]'));
  assert.equal(recent.querySelector('.ag-recent-title').textContent, 'Native chat');
  const badge = () => header.parentElement.querySelector('.ag-claude-folder-badge[data-kind="running"]');
  assert.ok(badge().querySelector('.ag-folder-orbit'));
  header.setAttribute('aria-expanded', 'true');
  assert.ok(await waitFor(() => !badge()));
  assert.equal(header.title, 'Alpha');
  header.setAttribute('aria-expanded', 'false');
  assert.ok(await waitFor(() => Boolean(badge())));
  assert.equal(doc.querySelector('.CUd'), row);
  assert.equal(row.style.transform, 'translateY(40px)');
  assert.equal(row.hasAttribute('data-ag-sb-hide-proj'), false);
  window.__agyStudio.dispose();
  assert.equal(badge(), null);
  assert.equal(header.title, 'Alpha');
  assert.ok(row.isConnected);
});

test('step-stream syncCustomDomFlags caches settled steps on 300-step threads and skips stream scans in composerOnly mode', async t => {
  const { createStepStreamModule } = await import('../../desktop/modules/step-stream.mjs'); const rowsHtml = [];
  for (let i = 0; i < 300; i += 1) {
    if (i % 3 === 0) { rowsHtml.push(`<div data-step-index="${i}"><div data-testid="planner-response-text">Note ${i}</div></div>`); } else if (i % 3 === 1) {
      rowsHtml.push(`<div data-step-index="${i}"><div><div><div role="button" aria-expanded="false"><div><span>Ran cmd ${i}</span></div></div></div></div></div>`);
    } else if (i === 299) {
      rowsHtml.push(`<div data-step-index="${i}"><div class="flex-col"><div class="group select-none"><span class="shimmer-text-mask">Running tail</span></div></div></div>`);
    } else { rowsHtml.push(`<div data-step-index="${i}"><button data-testid="tool-group-collapsible">Grouped ${i}</button></div>`); }
  }
  const dom = new JSDOM(`<!doctype html><html><body> <div id="antigravity.agentSidePanelInputBox"><div><div data-lexical-editor="true"></div></div></div> <div data-testid="agent-response"><div data-step-rows="true">${rowsHtml.join('')}</div></div> </body></html>`, { url: 'http://127.0.0.1/' });
  setupDom(t, dom); const doc = dom.window.document;
  const syncAttrTargetSet = (attr, desiredSet) => {
    doc.querySelectorAll(`[${attr}]`).forEach(el => { if (!desiredSet.has(el)) el.removeAttribute(attr); });
    for (const el of desiredSet) { if (el && el.getAttribute(attr) !== '1') el.setAttribute(attr, '1'); }
  };
  const mod = createStepStreamModule({
    FEAT: { stepUnfold: false, collapseAnim: false }, L: (_zh, en) => en, frame: fn => fn(), state: { disposed: false }, setLeafText: (el, txt) => { if (el) el.textContent = txt; }, syncAttrTargetSet
  });
  mod.syncCustomDomFlags(); assert.equal(doc.querySelectorAll('[data-maga-step-trigger="1"]').length, 100);
  assert.equal(doc.querySelectorAll('[data-maga-step-static="1"]').length, 1); assert.equal(doc.querySelectorAll('[data-maga-editor-wrap="1"]').length, 1);
  let settledSubtreeQueries = 0; const allStepEls = Array.from(doc.querySelectorAll('[data-step-rows="true"] > [data-step-index]'));
  for (let i = 0; i < 296; i += 1) {
    const el = allStepEls[i]; const origQs = el.querySelector.bind(el); const origQsa = el.querySelectorAll.bind(el);
    el.querySelector = (...a) => { settledSubtreeQueries += 1; return origQs(...a); };
    el.querySelectorAll = (...a) => { settledSubtreeQueries += 1; return origQsa(...a); };
  }
  mod.syncCustomDomFlags(); assert.equal(settledSubtreeQueries, 0, 'warm sync must skip subtree queries on all 296 settled steps');
  assert.equal(doc.querySelectorAll('[data-maga-step-trigger="1"]').length, 100);
  assert.equal(doc.querySelectorAll('[data-maga-step-static="1"]').length, 1);
  allStepEls[299].innerHTML = '<div><div><div role="button" aria-expanded="false"><div><span>Ran final cmd</span></div></div></div></div>';
  mod.syncCustomDomFlags(); assert.equal(settledSubtreeQueries, 0); assert.equal(doc.querySelectorAll('[data-maga-step-trigger="1"]').length, 101);
  assert.equal(doc.querySelectorAll('[data-maga-step-static="1"]').length, 0); const origDocQsa = doc.querySelectorAll.bind(doc); let streamQueries = 0;
  doc.querySelectorAll = sel => { if (String(sel).includes('data-step-rows') || String(sel).includes('agent-response')) { streamQueries += 1; } return origDocQsa(sel); };
  mod.syncCustomDomFlags({ composerOnly: true }); assert.equal(streamQueries, 0, 'composerOnly mode must not scan stream steps or action cards');
  doc.querySelectorAll = origDocQsa; mod.dispose();
});

test('sidebar-recents-settings animates five running and three pending icons and respects motion off', async t => {
  const { renderRunningGlyphEl } = await import('../../desktop/modules/sidebar-status.mjs');
  const { iconPendingGlyph } = await import('../../desktop/core/dom.mjs');
  const css = fs.readFileSync(path.join(REPO, 'studio/styles/sidebar-recents-settings.css'), 'utf8');
  const { window } = new JSDOM(`<!doctype html><style>${css}</style><body></body>`);
  t.after(() => window.close());
  const doc = window.document;
  const icons = [
    [renderRunningGlyphEl, 'orbit', '', 'agOrbitSpin'],
    [renderRunningGlyphEl, 'subagent', '', 'agStatusPulse'],
    [renderRunningGlyphEl, 'command', '', 'agStatusPulse'],
    [renderRunningGlyphEl, 'timer', '', 'agStatusPulse'],
    [renderRunningGlyphEl, 'bg-wait', '', 'agRunBgCore'],
    [iconPendingGlyph, 'terminal', '', 'agStatusPulse'],
    [iconPendingGlyph, 'lock', '', 'agStatusPulse'],
    [iconPendingGlyph, 'bell', '', 'agStatusPulse'],
  ];
  const animated = icons.map(([render, kind, selector, name]) => {
    const icon = doc.body.appendChild(render(kind, doc));
    const node = selector ? icon.querySelector(selector) : icon;
    assert.equal(window.getComputedStyle(node).animationName, name, kind);
    return node;
  });
  doc.documentElement.setAttribute('data-agy-motion', 'off');
  for (const node of animated) assert.equal(window.getComputedStyle(node).animationName, 'none');
});

function encodeToolMetadata(toolName, argsObj) {
  const tc = Buffer.concat([encodeLenField(2, toolName), ...(argsObj ? [encodeLenField(3, JSON.stringify(argsObj))] : [])]);
  return encodeLenField(4, tc);
}

function encodeToolStepPayload(toolName, argsObj) { return encodeLenField(5, encodeToolMetadata(toolName, argsObj)); }

test('daemon bg-task-status classifies schedule, redacted command, subagent, priority, cache invalidation & fallback', async () => {
  const { collectBackgroundTaskStates, inspectConversationBgState, redactCommandPreview, resetBackgroundTaskStatusCache } = await import('../../core/daemon/services/bg-task-status.mjs');
  assert.equal(redactCommandPreview('API_KEY=secret123 Bearer ghp_abcdef npm test'), 'API_KEY=[REDACTED] Bearer [REDACTED] npm test');
  assert.ok(redactCommandPreview('echo ' + 'a'.repeat(80)).length <= 48); resetBackgroundTaskStatusCache();
  const missingRes = inspectConversationBgState('11111111-1111-1111-1111-111111111111', { conversationsDir: path.join(os.tmpdir(), 'nonexistent-conv-dir-xyz'), DatabaseSyncImpl: null });
  assert.equal(missingRes.kind, 'bg-wait'); assert.equal(missingRes.degraded, true); const tmpConvDir = makeTempDir('maga-bg-status-');
  try {
    const cidSched = 'aaaaaaaa-1111-2222-3333-444444444444'; const cidCmd = 'bbbbbbbb-1111-2222-3333-444444444444';
    const cidSub = 'cccccccc-1111-2222-3333-444444444444'; const cidMix = 'dddddddd-1111-2222-3333-444444444444';
    const cidIdle = 'eeeeeeee-1111-2222-3333-444444444444';
    const writeStepsDb = (cid, rows) => {
      const dbPath = path.join(tmpConvDir, `${cid}.db`); const db = new DatabaseSync(dbPath);
      db.exec('CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB)');
      db.exec('DELETE FROM steps');
      const stmt = db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)');
      for (const r of rows) { stmt.run(r.idx, r.stepType, r.status, r.metadata || null, r.stepPayload || null); }
      db.close();
      return dbPath;
    };
    writeStepsDb(cidSched, [{ idx: 1, stepType: 132, status: 2, metadata: encodeToolMetadata('schedule', { CronExpression: '*/15 * * * *' }) }]);
    writeStepsDb(cidCmd, [{ idx: 1, stepType: 132, status: 2, metadata: encodeToolMetadata('run_command', { CommandLine: 'API_KEY=secret123 npm run build' }) }]);
    writeStepsDb(cidSub, [{ idx: 1, stepType: 127, status: 2, metadata: null, stepPayload: encodeToolStepPayload('invoke_subagent', { Role: 'Code Reviewer' }) }]);
    writeStepsDb(cidMix, [
      { idx: 1, stepType: 132, status: 2, metadata: encodeToolMetadata('schedule', { DurationSeconds: 180 }) },
      { idx: 2, stepType: 132, status: 2, metadata: encodeToolMetadata('run_command', { CommandLine: 'npm test' }) },
      { idx: 3, stepType: 132, status: 2, metadata: encodeToolMetadata('swarm_wait', {}) }
    ]);
    writeStepsDb(cidIdle, [{ idx: 1, stepType: 132, status: 3, metadata: encodeToolMetadata('run_command', { CommandLine: 'ls' }) }]);
    resetBackgroundTaskStatusCache();
    const batch = collectBackgroundTaskStates({ cascadeIds: [cidSched, cidCmd, cidSub, cidMix, cidIdle, '../bad-id', cidSched] }, { conversationsDir: tmpConvDir, DatabaseSyncImpl: DatabaseSync });
    assert.equal(batch.ok, true); assert.equal(batch.states['../bad-id'], undefined, 'unsafe IDs are rejected');
    assert.equal(batch.states[cidSched].kind, 'timer'); assert.equal(batch.states[cidSched].detail, 'Cron: */15 * * * *');
    assert.equal(batch.states[cidCmd].kind, 'command'); assert.equal(batch.states[cidCmd].detail, 'API_KEY=[REDACTED] npm run build');
    assert.equal(batch.states[cidSub].kind, 'subagent'); assert.equal(batch.states[cidSub].detail, 'Code Reviewer');
    assert.equal(batch.states[cidMix].kind, 'subagent'); assert.equal(batch.states[cidMix].count, 3); assert.equal(batch.states[cidIdle].kind, 'bg-wait');
    let openCount = 0; const CountingDb = function (loc, opts) { openCount += 1; return new DatabaseSync(loc, opts); }; resetBackgroundTaskStatusCache();
    const first = inspectConversationBgState(cidSched, { conversationsDir: tmpConvDir, DatabaseSyncImpl: CountingDb });
    const second = inspectConversationBgState(cidSched, { conversationsDir: tmpConvDir, DatabaseSyncImpl: CountingDb }); assert.equal(first.kind, 'timer');
    assert.equal(second.kind, 'timer'); assert.equal(openCount, 1, 'identical file stamp hits cache without reopening SQLite');
    const schedDbPath = writeStepsDb(cidSched, [{ idx: 2, stepType: 132, status: 2, stepPayload: encodeToolStepPayload('schedule', { DurationSeconds: 180 }) }]);
    const nowPlus = new Date(Date.now() + 5000); fs.utimesSync(schedDbPath, nowPlus, nowPlus);
    const updated = inspectConversationBgState(cidSched, { conversationsDir: tmpConvDir, DatabaseSyncImpl: CountingDb });
    assert.equal(openCount, 2, 'cache invalidates automatically on size/mtime change'); assert.equal(updated.kind, 'timer');
    assert.equal(updated.detail, '3m');
  } finally { resetBackgroundTaskStatusCache(); fs.rmSync(tmpConvDir, { recursive: true, force: true }); }
});

test('resolveSidebarProjectOrder prevents jumping during cooldown & supports fixed/name/usage/manual refresh', async () => {
  const { resolveSidebarProjectOrder } = await import('../../desktop/modules/sidebar-project-allocation.mjs');
  const mkProjs = times => [
    { id: 'p-a', name: 'Alpha', origIdx: 0, chats: [{ id: 'c-a', updatedAt: times.a }] }, { id: 'p-b', name: 'Beta', origIdx: 1, chats: [{ id: 'c-b', updatedAt: times.b }] },
    { id: 'p-c', name: 'Gamma', origIdx: 2, chats: [{ id: 'c-c', updatedAt: times.c }] }
  ];
  const r0 = resolveSidebarProjectOrder(mkProjs({ a: 100, b: 300, c: 200 }), null, { sortMode: 'recent', cooldownSec: 300, nowMs: 1_000_000 });
  assert.deepEqual(r0.orderedProjects.map(p => p.id), ['p-b', 'p-c', 'p-a']); assert.equal(r0.didReorder, true); assert.equal(r0.hasPendingDrift, false);
  const r1 = resolveSidebarProjectOrder(mkProjs({ a: 500, b: 300, c: 200 }), r0.nextSnapshot, { sortMode: 'recent', cooldownSec: 300, nowMs: 1_060_000 });
  assert.deepEqual(r1.orderedProjects.map(p => p.id), ['p-b', 'p-c', 'p-a']); assert.equal(r1.didReorder, false); assert.equal(r1.hasPendingDrift, true);
  const r2 = resolveSidebarProjectOrder(mkProjs({ a: 500, b: 300, c: 200 }), r1.nextSnapshot, { sortMode: 'recent', cooldownSec: 300, nowMs: 1_300_000 });
  assert.deepEqual(r2.orderedProjects.map(p => p.id), ['p-a', 'p-b', 'p-c']); assert.equal(r2.didReorder, true); assert.equal(r2.hasPendingDrift, false);
  const withAdded = [...mkProjs({ a: 500, b: 300, c: 600 }), { id: 'p-d', name: 'Delta', origIdx: 3, chats: [{ id: 'c-d', updatedAt: 700 }] }];
  const rAdd = resolveSidebarProjectOrder(withAdded, r2.nextSnapshot, { sortMode: 'recent', cooldownSec: 300, nowMs: 1_310_000 });
  assert.deepEqual(rAdd.orderedProjects.map(p => p.id), ['p-d', 'p-c', 'p-a', 'p-b']); assert.equal(rAdd.didReorder, true);
  const rManualInit = resolveSidebarProjectOrder(mkProjs({ a: 100, b: 300, c: 200 }), null, { sortMode: 'recent', cooldownSec: 0, nowMs: 2_000_000 });
  const rManualLater = resolveSidebarProjectOrder(mkProjs({ a: 999, b: 300, c: 200 }), rManualInit.nextSnapshot, { sortMode: 'recent', cooldownSec: 0, nowMs: 12_000_000 });
  assert.deepEqual(rManualLater.orderedProjects.map(p => p.id), ['p-b', 'p-c', 'p-a']); assert.equal(rManualLater.didReorder, false);
  assert.equal(rManualLater.hasPendingDrift, true);
  const rManualForced = resolveSidebarProjectOrder(mkProjs({ a: 999, b: 300, c: 200 }), rManualLater.nextSnapshot, { sortMode: 'recent', cooldownSec: 0, nowMs: 12_000_500, forceRefresh: true });
  assert.deepEqual(rManualForced.orderedProjects.map(p => p.id), ['p-a', 'p-b', 'p-c']); assert.equal(rManualForced.didReorder, true);
  const rFixed = resolveSidebarProjectOrder(mkProjs({ a: 100, b: 300, c: 200 }), null, { sortMode: 'fixed' });
  assert.deepEqual(rFixed.orderedProjects.map(p => p.id), ['p-a', 'p-b', 'p-c']);
  const reversedOrig = [{ id: 'p-z', name: 'Zeta', origIdx: 0, chats: [] }, { id: 'p-a', name: 'Alpha', origIdx: 1, chats: [] }, { id: 'p-m', name: 'Mid', origIdx: 2, chats: [] }];
  const rName = resolveSidebarProjectOrder(reversedOrig, null, { sortMode: 'name' });
  assert.deepEqual(rName.orderedProjects.map(p => p.id), ['p-a', 'p-m', 'p-z']);
  const rUsage = resolveSidebarProjectOrder(reversedOrig, null, { sortMode: 'usage', usageByProject: { 'p-z': { totalTokens: 500 }, 'p-a': { totalTokens: 12_000 }, 'p-m': { totalTokens: 45_000 } } });
  assert.deepEqual(rUsage.orderedProjects.map(p => p.id), ['p-m', 'p-a', 'p-z']);
});

test('companion sort mode and cooldown survive sanitization without desktop sorting controls', async t => {
  const { DEFAULT_STUDIO_PREFS, sanitizeSidebarSortCooldownSec, sanitizeStudioPrefs } = await import('../../studio/shared/prefs-schema.mjs');
  const { createStudioPrefsRuntime } = await import('../../desktop/modules/studio-prefs.mjs');
  assert.equal(DEFAULT_STUDIO_PREFS.sidebarProjectSortMode, 'recent');
  assert.equal(DEFAULT_STUDIO_PREFS.sidebarProjectSortCooldownSec, 300); assert.equal(sanitizeSidebarSortCooldownSec(0, 300), 0);
  assert.equal(sanitizeSidebarSortCooldownSec(60, 300), 60); assert.equal(sanitizeSidebarSortCooldownSec(999, 300), 300);
  const s1 = sanitizeStudioPrefs({ sidebarProjectSortMode: 'usage', sidebarProjectSortCooldownSec: 0 }); assert.equal(s1.sidebarProjectSortMode, 'usage');
  assert.equal(s1.sidebarProjectSortCooldownSec, 0);
  const sBad = sanitizeStudioPrefs({ sidebarProjectSortMode: 'invalid', sidebarProjectSortCooldownSec: 42 });
  assert.equal(sBad.sidebarProjectSortMode, 'recent'); assert.equal(sBad.sidebarProjectSortCooldownSec, 300);
  const dom = new JSDOM('<!doctype html><html data-agy-sb-sort="name" data-agy-sb-sort-cd="60"></html>', { url: 'http://127.0.0.1/' });
  setupDom(t, dom);
  const prefsRt = createStudioPrefsRuntime({ initialPrefs: s1 });
  prefsRt.patch({ sidebarProjectSortMode: 'fixed', sidebarProjectSortCooldownSec: 60 }, { skipDaemon: true });
  checkFields(prefsRt.get(), { sidebarProjectSortMode: 'fixed', sidebarProjectSortCooldownSec: 60 });
  assert.equal(dom.window.document.querySelector('[data-agy-sb-sort], [data-agy-sb-sort-cd]'), null);
  prefsRt.dispose();
});

test('sidebar-status classifies all 5 running subkinds & client RPC only queries notFullyIdle candidates', async () => {
  const { classifyRunningSubkind, createBgTaskStatusClient, formatRunningStatusTooltip, pickDominantRunningSubkind, renderRunningGlyphHtml } = await import('../../desktop/modules/sidebar-status.mjs');
  assert.deepEqual(classifyRunningSubkind('c1', { status: 2 }, {}, null), { subkind: 'orbit', detail: '', needsBgLookup: false });
  assert.equal(classifyRunningSubkind('c2', { status: 1, hasRunningSubagents: true }, {}, null).subkind, 'subagent');
  assert.equal(classifyRunningSubkind('c3', { status: 1, hasActiveChildren: true }, {}, null).subkind, 'subagent');
  assert.equal(classifyRunningSubkind('c4', { status: 1, notFullyIdle: true }, { trajectorySummaries: { indexes: { byParent: { c4: ['child-1'] } }, summaries: { 'child-1': { status: 2 } } } }, null).subkind, 'subagent');
  assert.equal(classifyRunningSubkind('c5', { status: 1, notFullyIdle: true }, {}, null).subkind, 'bg-wait');
  assert.equal(classifyRunningSubkind('c5', { status: 1, notFullyIdle: true }, {}, { kind: 'timer', detail: 'Cron: */5 * * * *' }).subkind, 'timer');
  assert.equal(classifyRunningSubkind('c5', { status: 1, notFullyIdle: true }, {}, { kind: 'command', detail: 'npm test' }).subkind, 'command');
  assert.equal(pickDominantRunningSubkind(['timer', 'command', 'subagent']), 'subagent'); assert.match(renderRunningGlyphHtml('orbit'), /ag-folder-orbit/);
  const subHtml = renderRunningGlyphHtml('subagent');
  for (const pattern of [/ag-run-ico-subagent.*<svg/s, /ag-run-bot-body/, /ag-run-bot-antenna/, /ag-run-bot-eyes/]) assert.match(subHtml, pattern);
  const timerHtml = renderRunningGlyphHtml('timer');
  for (const pattern of [/ag-run-ico-timer.*<svg/s, /ag-run-clock-hour/, /ag-run-clock-min/]) assert.match(timerHtml, pattern);
  const cmdHtml = renderRunningGlyphHtml('command');
  for (const pattern of [/ag-run-ico-command.*<svg/s, /ag-run-term-prompt/, /ag-run-term-cursor/]) assert.match(cmdHtml, pattern);
  assert.match(renderRunningGlyphHtml('bg-wait'), /ag-run-bg-dot/);
  assert.match(formatRunningStatusTooltip({ subkind: 'command', detail: 'npm test' }, zh => zh), /后台命令运行中 · npm test/); let rpcCalls = 0;
  let updatedCount = 0;
  const client = createBgTaskStatusClient({
    onUpdated: () => { updatedCount += 1; },
    callRpc: async (_action, payload) => {
      rpcCalls += 1; assert.deepEqual(payload.cascadeIds, ['bg-1']);
      return { ok: true, states: { 'bg-1': { kind: 'timer', detail: '5m', toolName: 'schedule' } } };
    },
    ttlMs: 5000
  });
  client.syncCandidates([]); assert.equal(rpcCalls, 0); client.syncCandidates([{ id: 'bg-1', sig: '10:2:1' }]); await delay(20); assert.equal(rpcCalls, 1);
  assert.equal(updatedCount, 1); assert.equal(client.getCachedState('bg-1')?.kind, 'timer'); client.dispose();
});

test('compact Recents keeps five running icons, worktree tooltips, row actions and Projects status in sync', async t => {
  const nowSec = Math.floor(Date.now() / 1000); const cidOrbit = '11111111-1111-1111-1111-111111111111';
  const cidSub = '22222222-2222-2222-2222-222222222222'; const cidCmd = '33333333-3333-3333-3333-333333333333';
  const cidTimer = '44444444-4444-4444-4444-444444444444'; const cidBgWait = '55555555-5555-5555-5555-555555555555';
  const summaries = {
    [cidOrbit]: { annotations: { title: 'Main Agent' }, lastModifiedTime: { seconds: nowSec - 10 }, trajectoryMetadata: { projectId: 'p-zulu' }, status: 2 },
    [cidSub]: { annotations: { title: 'Subagent Task' }, lastModifiedTime: { seconds: nowSec - 60 }, trajectoryMetadata: { projectId: 'p-alpha' }, status: 1, hasRunningSubagents: true },
    [cidCmd]: { annotations: { title: 'Cmd Task' }, lastModifiedTime: { seconds: nowSec - 120 }, trajectoryMetadata: { projectId: 'p-beta' }, status: 1, notFullyIdle: true, backgroundTaskCount: 1 },
    [cidTimer]: { annotations: { title: 'Timer Task' }, lastModifiedTime: { seconds: nowSec - 180 }, trajectoryMetadata: { projectId: 'p-gamma' }, status: 1, notFullyIdle: true, backgroundTaskCount: 1 },
    [cidBgWait]: { annotations: { title: 'Generic Wait' }, lastModifiedTime: { seconds: nowSec - 240 }, trajectoryMetadata: { projectId: 'p-gamma' }, status: 1, notFullyIdle: true, backgroundTaskCount: 1 }
  };
  const dom = new JSDOM(`<!doctype html><html><body><div id="root"> <div class="bg-sidebar"> <button data-testid="automations-button">Automations</button> <a href="/customizations">Skills</a>
    <div class="sb-grand flex-1 overflow-y-auto flex flex-col"> <div class="sb-parent w-full relative"> <div data-testid="conversation-list-sidebar">
    <div class="w-full relative" style="height: 300px;"> <div data-index="0" style="position: absolute; transform: translateY(0px);">
    <div data-testid="section-header"><span>Projects</span><button data-testid="sidebar-add-project-button"></button></div> </div> </div> </div> </div> </div> </div>
    <div id="antigravity.agentSidePanelInputBox"><textarea></textarea></div> </div></body></html>`, { url: 'http://127.0.0.1/', pretendToBeVisual: true, runScripts: 'outside-only' });
  setupDom(t, dom); const { window } = dom; const doc = window.document; const listeners = new Set();
  const storeState = {
    sidebarProjects: {
      projects: [
        { id: 'p-alpha', name: 'Alpha', folderUris: ['file:///tmp/alpha'], archived: false }, { id: 'p-zulu', name: 'Zulu', folderUris: ['file:///tmp/zulu'], archived: false },
        { id: 'p-beta', name: 'Beta', folderUris: ['file:///tmp/beta'], archived: false }, { id: 'p-gamma', name: 'Gamma', folderUris: ['file:///tmp/gamma'], archived: false }
      ]
    },
    trajectorySummaries: { summaries, indexes: { sidebar: Object.keys(summaries) } }
  };
  const store = { getState: () => storeState, subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); }, dispatch: () => {} };
  const updatedTitles = [];
  doc.querySelector('[data-testid="conversation-list-sidebar"]').firstElementChild.__reactFiber$sb = {
    memoizedProps: {
      sidebarStore: store, sidebarRouter: { state: { location: { pathname: '/' } }, navigate: () => {} },
      sidebarActions: {
        updateConversationAnnotations: async (id, patch) => {
          updatedTitles.push({ id, patch });
          if (patch?.title && storeState.trajectorySummaries.summaries[id]) { storeState.trajectorySummaries.summaries[id].annotations.title = patch.title; }
        },
        deleteCascadeTrajectory: async () => {}
      }
    }
  };
  const rpcActions = [];
  window.__agProjectCall = async action => {
    rpcActions.push(action);
    if (action === 'conversation.backgroundTasks.get') {
      return {
        ok: true,
        states: {
          [cidCmd]: { kind: 'command', detail: 'npm test', toolName: 'run_command' }, [cidTimer]: { kind: 'timer', detail: 'Cron: 0 * * * *', toolName: 'schedule' },
          [cidBgWait]: { kind: 'bg-wait', detail: '', toolName: '' }
        }
      };
    }
    if (action === 'git.worktreeBindings.get') {
      return { ok: true, entries: { [cidCmd]: { cid: cidCmd, worktreePath: '/tmp/beta-wt/cmd', branch: 'feat/cmd-wt', repoRoot: '/tmp/beta', source: 'hook', updatedAt: Date.now() } } };
    }
    if (action === 'studio.usage.get') {
      return { ok: true, byProject: { 'p-alpha': { totalTokens: 1000 }, 'p-zulu': { totalTokens: 5000 }, 'p-beta': { totalTokens: 90000 }, 'p-gamma': { totalTokens: 200 } } };
    }
    return { ok: true };
  };
  const copiedTexts = [];
  Object.defineProperty(window.navigator, 'clipboard', { value: { writeText: async text => { copiedTexts.push(String(text)); } }, configurable: true });
  window.ctx = { modules: { i18n: true, claudeUxRecentSection: true, claudeUxProjects: true }, onCleanup: () => {} };
  evalCustomJsInDom(dom, customJsScript);
  const sbSec = doc.querySelector('#ag-claude-recent-section[data-mode="compact"]');
  assert.ok(sbSec);
  assert.equal(sbSec.querySelectorAll('.ag-recent-row').length, 5, 'Top 5 shows all 5 running chats without needing Show more');
  assert.ok(await waitFor(() => Boolean(sbSec.querySelector('.ag-run-ico-command svg'))));
  assert.ok(rpcActions.includes('conversation.backgroundTasks.get'));
  assert.ok(sbSec.querySelector(`[data-ag-recent-id="${cidOrbit}"] .ag-folder-orbit`));
  assert.ok(sbSec.querySelector(`[data-ag-recent-id="${cidSub}"] .ag-run-ico-subagent svg`));
  assert.ok(sbSec.querySelector(`[data-ag-recent-id="${cidCmd}"] .ag-run-ico-command svg`));
  assert.ok(sbSec.querySelector(`[data-ag-recent-id="${cidTimer}"] .ag-run-ico-timer svg`));
  assert.ok(sbSec.querySelector(`[data-ag-recent-id="${cidBgWait}"] .ag-run-bg-dot`));
  assert.match(sbSec.querySelector(`[data-ag-recent-id="${cidCmd}"]`).getAttribute('title'), /后台命令运行中 · npm test/);
  assert.match(sbSec.querySelector(`[data-ag-recent-id="${cidTimer}"]`).getAttribute('title'), /等待定时器 \/ Cron · Cron: 0 \* \* \* \*/);
  await waitFor(() => /Worktree:\s*feat\/cmd-wt/.test(sbSec.querySelector(`[data-ag-recent-id="${cidCmd}"]`)?.getAttribute('title') || ''));
  assert.equal(sbSec.querySelector('.ag-recent-branch'), null, 'sidebar rows omit distracting inline worktree branch badges');
  assert.match(sbSec.querySelector(`[data-ag-recent-id="${cidCmd}"]`).getAttribute('title'), /Worktree:\s*feat\/cmd-wt/);
  const cmdMenuBtn = sbSec.querySelector(`[data-ag-recent-menu="${cidCmd}"]`); assert.ok(cmdMenuBtn); cmdMenuBtn.click();
  const rowMenu = doc.getElementById('ag-recent-row-menu'); assert.ok(rowMenu, 'clicking ⋯ opens #ag-recent-row-menu');
  assert.equal(rowMenu.getAttribute('data-maga-own'), '1'); const copyIdBtn = rowMenu.querySelector('[data-ag-rm-act="copy-id"]');
  assert.ok(copyIdBtn, 'row menu includes Copy Conversation ID item'); assert.equal(copyIdBtn.disabled, false);
  assert.equal(copyIdBtn.getAttribute('title'), cidCmd);
  for (const fn of listeners) fn();
  await delay(120);
  assert.ok(rowMenu.isConnected && doc.getElementById('ag-recent-row-menu') === rowMenu, 'row menu stays open across sidebar syncs'); copyIdBtn.click();
  assert.equal(doc.getElementById('ag-recent-row-menu'), null, 'clicking Copy Conversation ID closes row menu');
  await waitFor(() => copiedTexts.includes(cidCmd) && doc.getElementById('ag-projects-float-toast')?.textContent === '已复制对话 ID');
  assert.deepEqual(copiedTexts, [cidCmd]); cmdMenuBtn.click(); assert.ok(doc.getElementById('ag-recent-row-menu'), 'clicking ⋯ reopens row menu');
  window.dispatchEvent(new window.Event('resize'));
  assert.equal(doc.getElementById('ag-recent-row-menu'), null, 'window resize closes row menu via bound onRecentMenuResize'); cmdMenuBtn.click();
  assert.ok(doc.getElementById('ag-recent-row-menu'), 'clicking ⋯ opens row menu before toggle close check'); cmdMenuBtn.click();
  assert.equal(doc.getElementById('ag-recent-row-menu'), null, 'clicking ⋯ again closes row menu');
  const timerRow = sbSec.querySelector(`[data-ag-recent-id="${cidTimer}"]`);
  timerRow.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 120 }));
  const ctxMenu = doc.getElementById('ag-recent-row-menu'); assert.ok(ctxMenu, 'right-click opens #ag-recent-row-menu');
  for (const fn of listeners) fn();
  await delay(120); assert.ok(ctxMenu.isConnected, 'context menu stays open across sidebar syncs');
  ctxMenu.querySelector('[data-ag-rm-act="rename"]').click(); assert.equal(doc.getElementById('ag-recent-row-menu'), null);
  const renameInput = sbSec.querySelector(`[data-ag-recent-rename-input="${cidTimer}"]`);
  assert.ok(renameInput, 'clicking Rename renders inline input inside compact Recents'); renameInput.value = 'Timer Renamed';
  renameInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  assert.ok(await waitFor(() => updatedTitles.some(u => u.id === cidTimer && u.patch?.title === 'Timer Renamed') && sbSec.querySelector(`[data-ag-recent-id="${cidTimer}"] .ag-recent-title`)?.textContent === 'Timer Renamed'));
  doc.getElementById('ag-claude-projects-nav-btn').click();
  const view = doc.getElementById('ag-claude-projects-view');
  assert.equal(view.dataset.agProjView, 'hub');
  for (const [project, ids] of [
    ['p-zulu', [cidOrbit]], ['p-alpha', [cidSub]], ['p-beta', [cidCmd]], ['p-gamma', [cidTimer, cidBgWait]],
  ]) {
    const card = view.querySelector('.ag-hub-card[data-instance-key="local::' + project + '"]');
    assert.match(card.querySelector('.ag-proj-status').textContent, /运行中/);
    card.click();
    const running = Array.from(view.querySelectorAll('.ag-ledger-entry')).filter(el => el.querySelector('[data-status="running"]'));
    assert.deepEqual(running.map(el => el.dataset.cid).sort(), ids.slice().sort());
    if (project === 'p-gamma') assert.match(view.querySelector('.ag-ledger-body').textContent, /Timer Renamed/);
    view.querySelector('.ag-ledger-header button').click();
  }
  window.__agyStudio.dispose();
  assert.equal(doc.getElementById('ag-claude-recent-section'), null);
});

test('Compact Recents sidebar updates data-active in-place across conversation switches without innerHTML rebuild', async t => {
  const nowSec = Math.floor(Date.now() / 1000); const c1 = '33333333-3333-4333-8333-333333333333'; const c2 = '44444444-4444-4444-8444-444444444444';
  const dom = new JSDOM(`<!DOCTYPE html><html><body> <div data-testid="conversation-list-sidebar"><div id="sb-inner"><div id="anchor"></div></div></div> </body></html>`, { url: `https://127.0.0.1/c/${c1}`, pretendToBeVisual: true, runScripts: 'outside-only' });
  setupDom(t, dom); const { window } = dom; const doc = window.document;
  const storeState = {
    sidebarProjects: { projects: [] },
    trajectorySummaries: {
      summaries: {
        [c1]: { summary: 'Chat One', status: 2, stepCount: 3, lastModifiedTime: { seconds: String(nowSec - 10) }, trajectoryMetadata: {} },
        [c2]: { summary: 'Chat Two', status: 1, stepCount: 5, lastModifiedTime: { seconds: String(nowSec - 40) }, annotations: { lastUserViewTime: { seconds: String(nowSec) } }, trajectoryMetadata: {} }
      },
      indexes: {}
    }
  };
  const store = { getState: () => storeState, subscribe: () => () => {}, dispatch: () => {} };
  doc.querySelector('[data-testid="conversation-list-sidebar"]').firstElementChild.__reactFiber$rec = { memoizedProps: { sidebarStore: store, sidebarRouter: { state: { location: { pathname: `/c/${c1}` } }, navigate: () => {} }, sidebarActions: {} } };
  window.ctx = { modules: { i18n: true, claudeUxRecentSection: true }, onCleanup: () => {} }; evalCustomJsInDom(dom, customJsScript);
  await waitFor(() => Boolean(doc.querySelector(`#ag-claude-recent-section [data-ag-recent-id="${c1}"]`)), 1200);
  const row1 = doc.querySelector(`#ag-claude-recent-section [data-ag-recent-id="${c1}"]`);
  const row2 = doc.querySelector(`#ag-claude-recent-section [data-ag-recent-id="${c2}"]`); assert.equal(row1.getAttribute('data-active'), 'true');
  assert.equal(row2.getAttribute('data-active'), 'false'); window.history.pushState({}, '', `/c/${c2}`);
  window.dispatchEvent(new window.PopStateEvent('popstate')); await waitFor(() => row2.getAttribute('data-active') === 'true', 1200);
  assert.equal(doc.querySelector(`#ag-claude-recent-section [data-ag-recent-id="${c2}"]`), row2, 'recent row node preserved in-place');
  assert.equal(row1.getAttribute('data-active'), 'false'); window.__agyStudio.dispose();
});

test('AGY 2.41.1 native sidebar resets expanded pagination back to compact on project collapse', async t => {
  const dom = new JSDOM(`<!doctype html><html><body><div class="bg-sidebar">
    <div data-testid="conversation-list-sidebar"><div class="sb-inner">
      <div data-sidebar-section-drop-id="p-levi">
        <button data-testid="project-header" aria-expanded="true">LeVi</button>
      </div>
    </div></div>
  </div></body></html>`, { url: 'https://127.0.0.1/', pretendToBeVisual: true, runScripts: 'outside-only' });
  setupDom(t, dom);
  const { window } = dom, doc = window.document;
  const paginatedToggles = [];
  let isCollapsed = false, showLess = true;
  const itemsFor = () => [
    { type: 'header', id: 'header-p-levi', isCollapsed },
    ...(!isCollapsed ? [
      { type: 'row', id: 'c1', cascadeId: 'c1', groupId: 'p-levi' },
      ...(showLess ? [{ type: 'show-more', id: 'show-more-p-levi', groupId: 'p-levi', label: 'Show Less' }] : []),
    ] : []),
  ];
  const cudProps = {
    get items() { return itemsFor(); },
    onTogglePagination(groupId) {
      paginatedToggles.push(groupId);
      showLess = false;
    },
  };
  const sidebarEl = doc.querySelector('[data-testid="conversation-list-sidebar"]');
  const listWrapFiber = { memoizedProps: cudProps, return: null };
  const storeState = {
    sidebarProjects: { projects: [{ id: 'p-levi', name: 'LeVi', folderUris: ['file:///tmp/levi'] }] },
    trajectorySummaries: { summaries: { c1: { summary: 'Task 1', status: 1 } }, indexes: { sidebar: ['c1'], byProject: { 'p-levi': ['c1'] } } },
  };
  const fakeStore = { getState: () => storeState, subscribe: () => () => {}, dispatch: () => {} };
  sidebarEl.__reactFiber$v241 = { memoizedProps: { sidebarStore: fakeStore }, return: listWrapFiber };
  sidebarEl.firstElementChild.__reactFiber$v241 = sidebarEl.__reactFiber$v241;
  window.ctx = { modules: { i18n: false, claudeUxFolderStatus: true }, onCleanup: () => {} };
  evalCustomJsInDom(dom, customJsScript);
  const headerBtn = doc.querySelector('button[data-testid="project-header"]');
  headerBtn.addEventListener('click', () => {
    isCollapsed = !isCollapsed;
    headerBtn.setAttribute('aria-expanded', String(!isCollapsed));
  });
  // Initial sync sees { type: 'show-more', groupId: 'p-levi', label: 'Show Less' }
  await delay(60);
  // Click header to collapse LeVi while it was pagination-expanded
  headerBtn.click();
  await waitFor(() => paginatedToggles.length === 1, 1000);
  assert.deepEqual(paginatedToggles, ['p-levi'], 'resets onlyShowFirstFewConvos once when collapsing expanded project');
  // Re-trigger sync while still collapsed -> must not double-toggle
  await delay(160);
  assert.deepEqual(paginatedToggles, ['p-levi'], 'cooldown prevents double pagination toggle');
  window.__agyStudio.dispose();
});

test('AGY 2.41.1 native sidebar rows replace native spinners/dots with 5-state running, 3-state pending, and unread glyphs safely', async t => {
  const nowSec = Math.floor(Date.now() / 1000);
  const cOrbit = 'aaaaaaaa-0000-4000-8000-000000000001';
  const cSub = 'aaaaaaaa-0000-4000-8000-000000000002';
  const cCmd = 'aaaaaaaa-0000-4000-8000-000000000003';
  const cTimer = 'aaaaaaaa-0000-4000-8000-000000000004';
  const cBg = 'aaaaaaaa-0000-4000-8000-000000000005';
  const cPendTerm = 'aaaaaaaa-0000-4000-8000-000000000006';
  const cPendLock = 'aaaaaaaa-0000-4000-8000-000000000007';
  const cUnread = 'aaaaaaaa-0000-4000-8000-000000000008';
  const cIdle = 'aaaaaaaa-0000-4000-8000-000000000009';
  const rowHtml = (cid, inner, extra = '') => `
    <div data-testid="conversation-row-sidebar" data-cascade-id="${cid}" title="Orig ${cid}">
      <div class="agy-row-status">${extra}${inner}</div>
    </div>`;
  const dom = new JSDOM(`<!doctype html><html><body><div class="bg-sidebar">
    <div data-testid="conversation-list-sidebar"><div class="sb-inner">
      ${rowHtml(cOrbit, '<span data-testid="status-loading-spinner"></span>', '<svg data-testid="conversation-pinned-indicator"></svg>')}
      ${rowHtml(cSub, '<span data-testid="status-loading-spinner"></span>')}
      ${rowHtml(cCmd, '<span data-testid="status-task-running"></span>')}
      ${rowHtml(cTimer, '<span data-testid="status-task-running"></span>')}
      ${rowHtml(cBg, '<span data-testid="status-task-running"></span>')}
      ${rowHtml(cPendTerm, '<span><span data-testid="attention-dot"></span></span>')}
      ${rowHtml(cPendLock, '<span><span data-testid="attention-dot"></span></span>')}
      ${rowHtml(cUnread, '<div data-testid="status-unread-dot"></div>')}
      ${rowHtml(cIdle, '<span data-screenshot-volatile="true">3d</span>')}
    </div></div>
  </div></body></html>`, { url: 'https://127.0.0.1/', pretendToBeVisual: true, runScripts: 'outside-only' });
  setupDom(t, dom);
  const { window } = dom, doc = window.document;
  const cssEl = doc.createElement('style');
  cssEl.textContent = fs.readFileSync(path.join(REPO, 'studio/styles/sidebar-recents-settings.css'), 'utf8');
  doc.head.appendChild(cssEl);
  const listeners = new Set();
  const storeState = {
    sidebarProjects: { projects: [{ id: 'p1', name: 'MAGA', folderUris: ['file:///tmp/maga'] }] },
    trajectorySummaries: {
      summaries: {
        [cOrbit]: { summary: 'Orbit', status: 2, lastModifiedTime: { seconds: nowSec } },
        [cSub]: { summary: 'Sub', status: 1, hasRunningSubagents: true, lastModifiedTime: { seconds: nowSec } },
        [cCmd]: { summary: 'Cmd', status: 1, notFullyIdle: true, stepCount: 2, lastModifiedTime: { seconds: nowSec } },
        [cTimer]: { summary: 'Timer', status: 1, notFullyIdle: true, stepCount: 2, lastModifiedTime: { seconds: nowSec } },
        [cBg]: { summary: 'Bg', status: 1, notFullyIdle: true, stepCount: 2, lastModifiedTime: { seconds: nowSec } },
        [cPendTerm]: { summary: 'PendTerm', status: 1, waitingSteps: [{ metadata: { toolCall: { name: 'run_command' } } }], lastModifiedTime: { seconds: nowSec } },
        [cPendLock]: { summary: 'PendLock', status: 1, waitingSteps: [{ metadata: { toolCall: { name: 'ask_permission', argumentsJson: '{}' } } }], lastModifiedTime: { seconds: nowSec } },
        [cUnread]: { summary: 'Unread', status: 1, stepCount: 2, lastModifiedTime: { seconds: nowSec - 10 }, annotations: { lastUserViewTime: { seconds: nowSec - 50 } } },
        [cIdle]: { summary: 'Idle', status: 1, stepCount: 1, lastModifiedTime: { seconds: nowSec - 200 }, annotations: { lastUserViewTime: { seconds: nowSec - 50 } } },
      },
      indexes: {
        sidebar: [cOrbit, cSub, cCmd, cTimer, cBg, cPendTerm, cPendLock, cUnread, cIdle],
        byProject: { p1: [cOrbit, cSub, cCmd, cTimer, cBg, cPendTerm, cPendLock, cUnread, cIdle] },
      },
    },
  };
  window.__agProjectCall = async action => {
    if (action === 'conversation.backgroundTasks.get') {
      return { ok: true, states: { [cCmd]: { kind: 'command', detail: 'npm test' }, [cTimer]: { kind: 'timer', detail: '5m' }, [cBg]: { kind: 'bg-wait', detail: '' } } };
    }
    return { ok: true };
  };
  const fakeStore = { getState: () => storeState, subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); }, dispatch: () => {} };
  doc.querySelector('[data-testid="conversation-list-sidebar"]').firstElementChild.__reactFiber$v241 = { memoizedProps: { sidebarStore: fakeStore }, return: null };
  window.ctx = { modules: { i18n: true, claudeUxFolderStatus: true }, onCleanup: () => {} };
  evalCustomJsInDom(dom, customJsScript);
  const slotOf = cid => doc.querySelector(`[data-cascade-id="${cid}"] .agy-row-status`);
  await waitFor(() => Boolean(slotOf(cCmd)?.querySelector('.ag-run-ico-command svg')), 1500);

  // Check 5-state running replacements & preserved native pinned indicator
  assert.ok(slotOf(cOrbit).querySelector('.ag-row-status-glyph .ag-folder-orbit'));
  assert.equal(window.getComputedStyle(slotOf(cOrbit).querySelector('[data-testid="status-loading-spinner"]')).display, 'none');
  const pinnedIco = slotOf(cOrbit).querySelector('[data-testid="conversation-pinned-indicator"]');
  assert.equal(pinnedIco.hasAttribute('data-ag-native-status-hidden'), false, 'preserves native pinned indicator');
  assert.ok(slotOf(cSub).querySelector('.ag-row-status-glyph .ag-run-ico-subagent svg'));
  assert.ok(slotOf(cCmd).querySelector('.ag-row-status-glyph .ag-run-ico-command svg'));
  assert.ok(slotOf(cTimer).querySelector('.ag-row-status-glyph .ag-run-ico-timer svg'));
  assert.ok(slotOf(cBg).querySelector('.ag-row-status-glyph .ag-run-bg-dot'));

  // Check 3-state pending & unread
  assert.ok(slotOf(cPendTerm).querySelector('.ag-row-status-glyph .ag-pend-svg-term'));
  assert.ok(slotOf(cPendLock).querySelector('.ag-row-status-glyph .ag-pend-svg-lock'));
  assert.ok(slotOf(cUnread).querySelector('.ag-row-status-glyph .ag-claude-unread-dot'));
  assert.equal(window.getComputedStyle(slotOf(cUnread).querySelector('[data-testid="status-unread-dot"]')).display, 'none');

  // Check idle row untouched and dispose cleans up
  assert.equal(slotOf(cIdle).querySelector('.ag-row-status-glyph'), null);
  assert.equal(slotOf(cIdle).hasAttribute('data-ag-row-status'), false);
  window.__agyStudio.dispose();
  assert.equal(doc.querySelector('.ag-row-status-glyph'), null);
  assert.equal(doc.querySelector('[data-ag-native-status-hidden]'), null);
});

test('AGY 2.41.1 standalone rows hide machine-only 2nd line and show compact remote host pill only in All mode', async t => {
  const cLocal = '11111111-1111-4111-8111-111111111111';
  const cRemote = 'rc~home-5080~22222222-2222-4222-8222-222222222222';
  const cWorktree = '33333333-3333-4333-8333-333333333333';
  const dom = new JSDOM(`<!doctype html><html><body><div class="bg-sidebar">
    <button data-testid="customize-sidebar-button"></button>
    <div data-testid="conversation-list-sidebar"><div class="sb-inner">
      <div data-sidebar-section-id="standalone">
        <div data-testid="conversation-row-sidebar" data-cascade-id="${cLocal}" data-subtext="This computer" title="Local Chat">
          <div class="flex-col"><div><span>Local Chat</span></div><span class="flex text-muted-foreground"><span>This computer</span></span></div>
          <div class="agy-row-status"><span>4m</span></div>
        </div>
        <div data-testid="conversation-row-sidebar" data-cascade-id="${cRemote}" data-subtext="miracleli-home-5080" title="Remote Chat">
          <div class="flex-col"><div><span>Remote Chat</span></div><span class="flex text-muted-foreground"><span>miracleli-home-5080</span></span></div>
          <div class="agy-row-status"><span>9h</span></div>
        </div>
        <div data-testid="conversation-row-sidebar" data-cascade-id="${cWorktree}" data-subtext="feat/demo" title="WT Chat">
          <div class="flex-col"><div><span>WT Chat</span></div><span class="flex text-muted-foreground"><svg></svg><span>feat/demo</span></span></div>
          <div class="agy-row-status"><span>1d</span></div>
        </div>
      </div>
    </div></div>
  </div></body></html>`, { url: 'https://127.0.0.1/', pretendToBeVisual: true, runScripts: 'outside-only' });
  setupDom(t, dom);
  const { window } = dom, doc = window.document;
  const cssEl = doc.createElement('style');
  cssEl.textContent = fs.readFileSync(path.join(REPO, 'studio/styles/sidebar-recents-settings.css'), 'utf8');
  doc.head.appendChild(cssEl);
  window.TextEncoder = TextEncoder;
  const filterBy = [];
  const controls = {
    locations: [{ id: 'local', kind: 'machine', label: 'This computer' }, { id: 'rc~home-5080', kind: 'machine', label: 'miracleli-home-5080' }],
    filterBy,
    toggleFilter(k) { const i = filterBy.indexOf(k); if (i >= 0) filterBy.splice(i, 1); else filterBy.push(k); },
  };
  doc.querySelector('[data-testid="customize-sidebar-button"]').__reactFiber$ctrl = { memoizedProps: controls };
  const storeState = {
    sidebarProjects: { projects: [] },
    trajectorySummaries: {
      summaries: {
        [cLocal]: { summary: 'Local Chat', status: 1 },
        [cRemote]: { summary: 'Remote Chat', status: 1 },
        [cWorktree]: { summary: 'WT Chat', status: 1 },
      },
      indexes: { sidebar: [cLocal, cRemote, cWorktree] },
    },
  };
  const fakeStore = { getState: () => storeState, subscribe: () => () => {}, dispatch: () => {} };
  doc.querySelector('[data-testid="conversation-list-sidebar"]').firstElementChild.__reactFiber$st = { memoizedProps: { sidebarStore: fakeStore }, return: null };
  window.ctx = { modules: { i18n: true, claudeUxProjects: true, claudeUxFolderStatus: true }, onCleanup: () => {} };
  evalCustomJsInDom(dom, customJsScript);
  await delay(60);

  const rowLocal = doc.querySelector(`[data-cascade-id="${cLocal}"]`);
  const rowRemote = doc.querySelector(`[data-cascade-id="${cRemote}"]`);
  const rowWt = doc.querySelector(`[data-cascade-id="${cWorktree}"]`);
  assert.equal(rowLocal.getAttribute('data-ag-compact-standalone'), '1');
  assert.equal(window.getComputedStyle(rowLocal.querySelector('.flex-col > span.text-muted-foreground')).display, 'none');
  assert.equal(rowLocal.querySelector('.ag-standalone-host'), null, 'local standalone row gets zero host tag');
  assert.equal(rowRemote.getAttribute('data-ag-compact-standalone'), '1');
  assert.equal(rowRemote.querySelector('.ag-standalone-host')?.textContent, 'home-5080');
  assert.equal(rowWt.getAttribute('data-ag-compact-standalone'), null, 'preserves worktree SVG subtitle');

  // Switch machine filter to home-5080 -> compact remote host tag hides automatically
  doc.querySelector('#ag-sb-env-bar [data-env="env:rc~home-5080"]').click();
  await waitFor(() => rowRemote.querySelector('.ag-standalone-host') === null, 1000);

  window.__agyStudio.dispose();
  assert.equal(doc.querySelector('[data-ag-compact-standalone]'), null);
  assert.equal(doc.querySelector('.ag-standalone-host'), null);
});

test('per-terminal Recents ranks pending first then latest update (no idle-timer or stale-unread hijack), caps Top 5/10, filters by selected terminal, and supports live toggle', async t => {
  const nowSec = Math.floor(Date.now() / 1000);
  const dom = new JSDOM(`<!doctype html><html><body><div class="bg-sidebar">
    <div data-testid="sidebar-navigation-items"><button data-testid="new-conversation-button">New</button></div>
    <button data-testid="customize-sidebar-button">Customize</button>
    <div id="sb-host"><div data-testid="conversation-list-sidebar"><div id="sb-inner"></div></div></div>
  </div></body></html>`, { url: 'http://127.0.0.1/', pretendToBeVisual: true, runScripts: 'outside-only' });
  setupDom(t, dom);
  const { window } = dom, doc = window.document;
  const filterBy = ['env:local'];
  const controls = {
    locations: [{ id: 'local', label: 'Mac' }, { id: 'rc~home-5080', label: 'Win 5080' }],
    filterBy,
    toggleFilter(k) { const i = filterBy.indexOf(k); if (i >= 0) filterBy.splice(i, 1); else filterBy.push(k); },
  };
  doc.querySelector('[data-testid="customize-sidebar-button"]').__reactFiber$ctrl = { memoizedProps: controls };
  const cidGpuUnread = 'rc~home-5080~11111111-1111-4111-8111-111111111111';
  const cidGpuRun = 'rc~home-5080~22222222-2222-4222-8222-222222222222';
  const cidGpuOffline = 'rc~home-5080~33333333-3333-4333-8333-333333333333';
  const storeState = {
    sidebarProjects: {
      projects: [
        { id: 'p-local', name: 'MAGA', folderUris: ['file:///tmp/maga'] },
        { id: 'rc~home-5080~p-gpu', name: 'TrainLab', folderUris: ['file:///data/train'] },
      ],
    },
    trajectorySummaries: {
      summaries: {
        'loc-pending': { summary: 'Local Pending', status: 1, stepCount: 2, waitingSteps: [{ kind: 'approval' }], lastModifiedTime: { seconds: nowSec - 120 }, trajectoryMetadata: { projectId: 'p-local' } },
        'loc-stale-unread': { summary: 'Stale Unread 25d', status: 1, stepCount: 2, lastModifiedTime: { seconds: nowSec - 25 * 86400 }, annotations: { lastUserViewTime: { seconds: nowSec - 26 * 86400 } }, trajectoryMetadata: { projectId: 'p-local' } },
        'loc-run-1': { summary: 'Local Run 1', status: 2, stepCount: 2, lastModifiedTime: { seconds: nowSec - 10 }, trajectoryMetadata: {} },
        'loc-timer-old': { summary: 'Sleeping Timer 40m', status: 1, notFullyIdle: true, stepCount: 2, lastModifiedTime: { seconds: nowSec - 2400 }, trajectoryMetadata: {} },
        'loc-fresh-unread': { summary: 'Local Fresh Unread', status: 1, stepCount: 2, lastModifiedTime: { seconds: nowSec - 30 }, annotations: { lastUserViewTime: { seconds: nowSec - 300 } }, trajectoryMetadata: { projectId: 'p-local' } },
        'loc-idle-fresh': { summary: 'Local Idle Fresh', status: 1, stepCount: 2, lastModifiedTime: { seconds: nowSec - 40 }, annotations: { lastUserViewTime: { seconds: nowSec } }, trajectoryMetadata: {} },
        'loc-idle-older': { summary: 'Local Idle Older', status: 1, stepCount: 2, lastModifiedTime: { seconds: nowSec - 90 }, annotations: { lastUserViewTime: { seconds: nowSec } }, trajectoryMetadata: {} },
        [cidGpuUnread]: { summary: 'GPU Unread', status: 1, stepCount: 2, lastModifiedTime: { seconds: nowSec - 60 }, annotations: { lastUserViewTime: { seconds: nowSec - 200 } }, trajectoryMetadata: { projectId: 'rc~home-5080~p-gpu' } },
        [cidGpuRun]: { summary: 'GPU Run', status: 2, stepCount: 2, lastModifiedTime: { seconds: nowSec - 5 }, trajectoryMetadata: {} },
        [cidGpuOffline]: { summary: 'GPU Offline', status: 2, stepCount: 2, offlineRemoteControlCache: true, lastModifiedTime: { seconds: nowSec - 1 }, trajectoryMetadata: {} },
      },
      indexes: {
        sidebar: [
          'loc-pending', 'loc-stale-unread', 'loc-run-1', 'loc-timer-old', 'loc-fresh-unread', 'loc-idle-fresh', 'loc-idle-older',
          cidGpuUnread, cidGpuRun, cidGpuOffline,
        ],
        byProject: {
          'p-local': ['loc-pending', 'loc-stale-unread', 'loc-fresh-unread'],
          'rc~home-5080~p-gpu': [cidGpuUnread],
        },
      },
    },
  };
  const fakeStore = { getState: () => storeState, subscribe: () => () => {}, dispatch: () => {} };
  doc.querySelector('[data-testid="conversation-list-sidebar"]').firstElementChild.__reactFiber$sb = {
    memoizedProps: { sidebarStore: fakeStore }, return: null,
  };
  window.ctx = { modules: { i18n: true, claudeUxProjects: true }, onCleanup: () => {} };
  evalCustomJsInDom(dom, customJsScript);
  await waitFor(() => Boolean(doc.querySelector('#ag-claude-recent-section .ag-recent-row')), 1000);

  const envBar = doc.getElementById('ag-sb-env-bar');
  const recents = doc.getElementById('ag-claude-recent-section');
  assert.equal(envBar.nextElementSibling, doc.getElementById('sb-host'), '#ag-sb-env-bar stays pinned above the scroll host');
  assert.equal(recents.parentElement, doc.querySelector('[data-testid="conversation-list-sidebar"]'), '#ag-claude-recent-section scrolls inside conversation-list-sidebar');
  const localIds = () => Array.from(doc.querySelectorAll('#ag-claude-recent-section .ag-recent-row')).map(r => r.dataset.agRecentId);
  assert.deepEqual(localIds(), ['loc-pending', 'loc-run-1', 'loc-fresh-unread', 'loc-idle-fresh', 'loc-idle-older'], 'Top 5 ranks pending first then latest updatedAt so neither 40m sleeping timer nor 25d stale unread crowds out fresh chats');
  assert.equal(doc.querySelector('#ag-claude-recent-section [data-ag-recent-id="loc-fresh-unread"] .ag-recent-proj-tag')?.textContent, 'MAGA');
  assert.equal(doc.querySelector('#ag-claude-recent-section [data-ag-recent-id="loc-run-1"] .ag-recent-proj-tag'), null, 'standalone chat has no project tag');

  const moreBtn = doc.querySelector('#ag-claude-recent-section [data-ag-recent-more]');
  assert.ok(moreBtn, 'shows Show more button when > 5 items');
  moreBtn.click();
  await waitFor(() => localIds().length === 7, 1000);

  // Switch to remote terminal -> filters strictly to home-5080, skips offline cache, sorts by latest updatedAt
  doc.querySelector('#ag-sb-env-bar [data-env="env:rc~home-5080"]').click();
  await waitFor(() => JSON.stringify(localIds()) === JSON.stringify([cidGpuRun, cidGpuUnread]), 1000);
  assert.equal(doc.querySelector(`#ag-claude-recent-section [data-ag-recent-id="${cidGpuUnread}"] .ag-recent-proj-tag`)?.textContent, 'TrainLab');

  // Live Settings toggle disables and re-enables Recents without reload
  assert.equal(window.__agyStudio.setModule('claudeUxRecentSection', false), true);
  await waitFor(() => !doc.getElementById('ag-claude-recent-section'), 1000);
  assert.equal(window.__agyStudio.setModule('claudeUxRecentSection', true), true);
  await waitFor(() => Boolean(doc.getElementById('ag-claude-recent-section')), 1000);

  window.__agyStudio.dispose();
});
