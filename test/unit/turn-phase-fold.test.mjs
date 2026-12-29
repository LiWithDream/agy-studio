import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';

import { extractUpdateStepsMilestones, partitionTurnSegments } from '../../studio/shared/turn-phase-fold.mjs';
import { DEFAULT_STUDIO_PREFS, sanitizeStudioPrefs } from '../../studio/shared/prefs-schema.mjs';
import { createPlanModeMarkersRuntime } from '../../desktop/modules/plan-mode-markers.mjs';
import { createTurnPhaseFoldRuntime } from '../../desktop/modules/turn-phase-fold.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');

function makeStepCall(name, args = {}, { id = '', status = 3, stepIndex = 1, argumentsJson = '' } = {}) {
  return {
    type: 132,
    status,
    stepIndex,
    step: { case: 'generic', value: { args } },
    metadata: { toolCall: { id, name, argumentsJson } },
  };
}

function attachFiber(el, memoizedProps) {
  el.__reactFiber$test = { memoizedProps, return: null };
}

test('extractUpdateStepsMilestones extracts deduplicated active stages, allDone, and argumentsJson fallback', () => {
  const steps = [
    makeStepCall('update_steps', {
      steps: [
        { title: 'Create worktree', status: 'in_progress' },
        { title: 'Run tests', status: 'pending' },
      ],
    }, { stepIndex: 1 }),
    // Duplicate active stage -> collapsed
    makeStepCall('update_steps', {
      steps: [
        { title: 'Create worktree', status: 'in_progress' },
        { title: 'Run tests', status: 'pending' },
      ],
    }, { stepIndex: 2 }),
    // Transition via argumentsJson fallback
    makeStepCall('update_steps', {}, {
      stepIndex: 5,
      argumentsJson: JSON.stringify({
        steps: [
          { title: 'Create worktree', status: 'done' },
          { title: 'Run tests', status: 'in_progress' },
        ],
      }),
    }),
    // Final all-done update
    makeStepCall('update_steps', {
      steps: [
        { title: 'Create worktree', status: 'done' },
        { title: 'Run tests', status: 'done' },
      ],
    }, { stepIndex: 9 }),
  ];

  const ms = extractUpdateStepsMilestones(steps);
  assert.equal(ms.length, 3);
  assert.equal(ms[0].title, 'Create worktree');
  assert.equal(ms[0].stepNum, 1);
  assert.equal(ms[0].total, 2);
  assert.equal(ms[1].title, 'Run tests');
  assert.equal(ms[1].stepNum, 2);
  assert.equal(ms[2].allDone, true);
});

test('partitionTurnSegments implements 3-tier adaptive folding & safety guardrails', () => {
  const exitEv1 = { kind: 'exit', key: 'e1', summaryTitle: 'Plan 1' };
  const enterEv = { kind: 'enter', key: 'n1', summaryTitle: 'Hand-back' };
  const exitEv2 = { kind: 'exit', key: 'e2', summaryTitle: 'Plan 2' };

  const orchDescs = [
    { index: 0, kind: 'worked', hasWorked: true, hasProse: false, hasPendingUi: false, isRunning: false, planEvents: [], stepMilestones: [], durationText: '1m', summaryHint: 'Explore' },
    { index: 1, kind: 'worked', hasWorked: true, hasProse: false, hasPendingUi: false, isRunning: false, planEvents: [exitEv1], stepMilestones: [], durationText: '30s', summaryHint: '' },
    { index: 2, kind: 'worked', hasWorked: true, hasProse: false, hasPendingUi: false, isRunning: false, planEvents: [enterEv], stepMilestones: [], durationText: '45s', summaryHint: '' },
    { index: 3, kind: 'worked', hasWorked: true, hasProse: false, hasPendingUi: false, isRunning: false, planEvents: [exitEv2], stepMilestones: [], durationText: '10s', summaryHint: '' },
    { index: 4, kind: 'worked', hasWorked: true, hasProse: false, hasPendingUi: false, isRunning: false, planEvents: [], stepMilestones: [], durationText: '20s', summaryHint: '' },
    { index: 5, kind: 'prose', hasWorked: false, hasProse: true, hasPendingUi: false, isRunning: false, planEvents: [], stepMilestones: [], durationText: '', summaryHint: '' },
  ];

  // Running: dynamic focus folds earlier phases, keeps latest active phase open
  const running = partitionTurnSegments(orchDescs.slice(0, 5), { isTurnActive: true });
  assert.equal(running.mode, 'orchestrator');
  assert.equal(running.phases.length, 4);
  assert.equal(running.phases[0].defaultCollapsed, true);
  assert.equal(running.phases[1].defaultCollapsed, true);
  assert.equal(running.phases[2].defaultCollapsed, true);
  assert.equal(running.phases[3].defaultCollapsed, false);

  // Completed with final report: all phases fold, final report untouched
  const done = partitionTurnSegments(orchDescs, { isTurnActive: false });
  assert.equal(done.mode, 'orchestrator');
  assert.deepEqual(done.finalIndices, [5]);
  assert.equal(done.phases.every((p) => p.defaultCollapsed), true);

  // Completed WITHOUT final report: keep last phase open so content is never hidden away
  const noFinal = partitionTurnSegments(orchDescs.slice(0, 5), { isTurnActive: false });
  assert.equal(noFinal.hasFinalReport, false);
  assert.equal(noFinal.phases[3].defaultCollapsed, false);

  // Pending UI guardrail: phase containing approval button stays open even if earlier
  const withPending = orchDescs.map((d, i) => (i === 2 ? { ...d, hasPendingUi: true } : d));
  const pendingRes = partitionTurnSegments(withPending, { isTurnActive: false });
  assert.equal(pendingRes.phases[1].defaultCollapsed, false);

  // Tier 2: Single-model update_steps dynamic focus
  const stepDescs = [
    { index: 0, kind: 'worked', hasWorked: true, hasProse: false, hasPendingUi: false, isRunning: false, planEvents: [], stepMilestones: [{ title: 'Step A', stepNum: 1, total: 2, allDone: false }] },
    { index: 1, kind: 'prose', hasWorked: false, hasProse: true, hasPendingUi: false, isRunning: false, planEvents: [], stepMilestones: [] },
    { index: 2, kind: 'worked', hasWorked: true, hasProse: false, hasPendingUi: false, isRunning: false, planEvents: [], stepMilestones: [{ title: 'Step B', stepNum: 2, total: 2, allDone: false }] },
    { index: 3, kind: 'prose', hasWorked: false, hasProse: true, hasPendingUi: false, isRunning: false, planEvents: [], stepMilestones: [] },
  ];
  const stepsRunning = partitionTurnSegments(stepDescs.slice(0, 3), { isTurnActive: true });
  assert.equal(stepsRunning.mode, 'steps');
  assert.equal(stepsRunning.phases.length, 2);
  assert.equal(stepsRunning.phases[0].defaultCollapsed, true);
  assert.equal(stepsRunning.phases[1].defaultCollapsed, false);

  const stepsDone = partitionTurnSegments(stepDescs, { isTurnActive: false });
  assert.equal(stepsDone.mode, 'steps');
  assert.deepEqual(stepsDone.finalIndices, [3]);
  assert.equal(stepsDone.phases.every((p) => p.defaultCollapsed && p.completed), true);

  // Tier 3: Monolith fold vs single pure-tool skip
  const singleTool = [
    { index: 0, kind: 'worked', hasWorked: true, hasProse: false, hasPendingUi: false, isRunning: false, planEvents: [], stepMilestones: [], durationText: '9s' },
    { index: 1, kind: 'prose', hasWorked: false, hasProse: true, hasPendingUi: false, isRunning: false, planEvents: [], stepMilestones: [] },
  ];
  assert.equal(partitionTurnSegments(singleTool, { isTurnActive: false }).mode, 'none');

  const multiProcess = [
    { index: 0, kind: 'worked', hasWorked: true, hasProse: false, hasPendingUi: false, isRunning: false, planEvents: [], stepMilestones: [], durationText: '1m' },
    { index: 1, kind: 'prose', hasWorked: false, hasProse: true, hasPendingUi: false, isRunning: false, planEvents: [], stepMilestones: [] },
    { index: 2, kind: 'worked', hasWorked: true, hasProse: false, hasPendingUi: false, isRunning: false, planEvents: [], stepMilestones: [], durationText: '30s' },
    { index: 3, kind: 'prose', hasWorked: false, hasProse: true, hasPendingUi: false, isRunning: false, planEvents: [], stepMilestones: [] },
  ];
  const mono = partitionTurnSegments(multiProcess, { isTurnActive: false });
  assert.equal(mono.mode, 'monolith');
  assert.equal(mono.phases.length, 1);
  assert.equal(mono.phases[0].defaultCollapsed, true);
  assert.equal(mono.phases[0].toolBlocks, 2);
  assert.equal(mono.phases[0].proseBlocks, 1);
  assert.deepEqual(mono.finalIndices, [3]);
});

test('prefs-schema defaults and sanitizes phaseAutoFold', () => {
  assert.equal(DEFAULT_STUDIO_PREFS.phaseAutoFold, true);
  assert.equal(sanitizeStudioPrefs({ phaseAutoFold: false }).phaseAutoFold, false);
  assert.equal(sanitizeStudioPrefs({}).phaseAutoFold, true);
});

test('DOM runtime coordinates Orchestrator dynamic focus without duplicate strips and respects user manual toggle & pref disable', async () => {
  const dom = new JSDOM(
    `<!doctype html><html data-ag-ux-lang="zh"><body>
      <div data-testid="agent-response" id="turn-1">
        <h6 class="sr-only">智能体说</h6>
        <div id="turn-body">
          <div class="relative" id="seg-0">
            <button data-testid="worked-for-collapsible" aria-expanded="true">已工作 1m</button>
            <div><div data-step-rows="true"><div class="relative"><button data-testid="tool-group-collapsible" aria-expanded="false">已探索文件</button></div></div></div>
          </div>
          <div class="relative" id="seg-1">
            <button data-testid="worked-for-collapsible" aria-expanded="true">已工作 40s</button>
            <div><div data-step-rows="true"><div class="relative"><button data-testid="tool-group-collapsible" aria-expanded="false">已运行命令</button></div></div></div>
          </div>
          <div data-step-index="20" id="seg-final"><div data-testid="planner-response-text">最终汇报正文</div></div>
        </div>
      </div>
    </body></html>`,
    { url: 'http://127.0.0.1:4324/c/conv-tpf' }
  );
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    Node: globalThis.Node,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.Node = dom.window.Node;
  globalThis.Element = dom.window.Element;
  globalThis.HTMLElement = dom.window.HTMLElement;

  try {
    const doc = dom.window.document;
    const seg0 = doc.getElementById('seg-0');
    const seg1 = doc.getElementById('seg-1');
    const segFinal = doc.getElementById('seg-final');
    const exitStep = makeStepCall('exit_plan_mode', { plan: '# Execution Plan\n1. Do work' }, { id: 'ex-1', stepIndex: 10 });
    attachFiber(seg0.querySelector('button[data-testid="worked-for-collapsible"]'), { segment: { steps: [exitStep] } });
    attachFiber(seg0.querySelector('button[data-testid="tool-group-collapsible"]'), { steps: [exitStep] });
    attachFiber(seg1.querySelector('button[data-testid="worked-for-collapsible"]'), { segment: { steps: [] } });

    let phaseAutoFold = true;
    let showPlanModeMarkers = true;
    const studioPrefs = { get: () => ({ showPlanModeMarkers, phaseAutoFold }) };
    const planModeMarkers = createPlanModeMarkersRuntime({ studioPrefs });
    const turnPhaseFold = createTurnPhaseFoldRuntime({ studioPrefs, planModeMarkers });

    // Run turnPhaseFold first, then planModeMarkers (matches entry.mjs registration order)
    turnPhaseFold.sync();
    planModeMarkers.sync();

    const turnEl = doc.getElementById('turn-1');
    assert.equal(turnEl.getAttribute('data-maga-phase-managed'), '1');

    // Both process segments collapsed, final report stays visible
    assert.equal(seg0.getAttribute('data-maga-phase-hidden'), '1');
    assert.equal(seg1.getAttribute('data-maga-phase-hidden'), '1');
    assert.equal(segFinal.getAttribute('data-maga-phase-hidden'), null);

    // Zero duplicate strips inside tool-group; exactly 2 managed strips at turnBody level (initial_plan + exit)
    assert.equal(seg0.querySelectorAll('.agy-pm-strip').length, 0);
    const managedStrips = doc.querySelectorAll('#turn-body > .agy-tpf-strip');
    assert.equal(managedStrips.length, 2);

    // P1 #1 regression: turning off showPlanModeMarkers while phaseAutoFold stays on must NOT leave seg1 hidden without an expand strip
    showPlanModeMarkers = false;
    turnPhaseFold.sync();
    assert.equal(seg1.getAttribute('data-maga-phase-hidden'), null);
    assert.equal(seg0.getAttribute('data-maga-phase-hidden'), '1');
    showPlanModeMarkers = true;
    turnPhaseFold.sync();
    assert.equal(seg1.getAttribute('data-maga-phase-hidden'), '1');

    // Clicking left disclosure / main bar on exit strip expands ONLY seg-1 without opening plan drawer
    const exitStrip = doc.querySelectorAll('#turn-body > .agy-tpf-strip')[1];
    assert.equal(exitStrip.querySelector('.agy-pm-proc-btn'), null);
    assert.ok(exitStrip.querySelector('.agy-pm-disclosure'));
    const mainBtn = exitStrip.querySelector('.agy-pm-row-main');
    assert.ok(mainBtn);
    mainBtn.click();
    assert.equal(seg1.getAttribute('data-maga-phase-hidden'), null);
    assert.equal(seg0.getAttribute('data-maga-phase-hidden'), '1');
    assert.equal(exitStrip.querySelector('.agy-pm-item').getAttribute('data-proc-expanded'), '1');
    assert.equal(exitStrip.querySelector('.agy-pm-drawer'), null);

    // Clicking `预览计划` opens plan drawer independently; manual process expansion persists across sync()
    exitStrip.querySelector('.agy-pm-toggle-btn').click();
    assert.ok(exitStrip.querySelector('.agy-pm-drawer'));
    turnPhaseFold.sync();
    assert.equal(seg1.getAttribute('data-maga-phase-hidden'), null);

    // Regression: prepending another turn (virtualized turnIdx shift 0 -> 1) keeps Orchestrator disclosure toggle working
    const prependedTurn = doc.createElement('div');
    prependedTurn.setAttribute('data-testid', 'agent-response');
    doc.body.insertBefore(prependedTurn, turnEl);
    turnPhaseFold.sync();

    // Clicking main bar again re-collapses seg1 even after drawer rerender + turnIdx shift
    exitStrip.querySelector('.agy-pm-row-main').click();
    assert.equal(seg0.getAttribute('data-maga-phase-hidden'), '1');
    assert.equal(seg1.getAttribute('data-maga-phase-hidden'), '1');
    prependedTurn.remove();
    turnPhaseFold.sync();
    attachFiber(seg0.querySelector('button[data-testid="worked-for-collapsible"]'), { segment: { steps: [] } });
    attachFiber(seg0.querySelector('button[data-testid="tool-group-collapsible"]'), { steps: [] });
    seg1.remove();
    turnPhaseFold.sync();
    assert.equal(seg0.getAttribute('data-maga-phase-hidden'), null);
    assert.equal(doc.querySelectorAll('.agy-tpf-strip').length, 0);

    // Restore and verify disabling phaseAutoFold cleans up cleanly
    phaseAutoFold = false;
    turnPhaseFold.sync();
    assert.equal(turnEl.getAttribute('data-maga-phase-managed'), null);
    assert.equal(seg0.getAttribute('data-maga-phase-hidden'), null);
    assert.equal(doc.querySelectorAll('.agy-tpf-strip').length, 0);

    turnPhaseFold.dispose();
    planModeMarkers.dispose();
  } finally {
    Object.assign(globalThis, prev);
    dom.window.close();
  }
});

test('single-model monolith ignores hidden file input, toggles across turnIdx shifts, and allows explicit close on visible pending UI', () => {
  const dom = new JSDOM(
    `<!doctype html><html data-ag-ux-lang="zh"><body>
      <div data-testid="agent-response" id="turn-mono">
        <h6 class="sr-only">智能体说</h6>
        <div id="mono-body">
          <div class="relative" id="m-seg-0">
            <button data-testid="worked-for-collapsible" aria-expanded="false">已工作 19s</button>
            <input type="file" class="hidden" />
          </div>
          <div data-step-index="12" id="m-seg-1"><div data-testid="planner-response-text">正在检查页面状态。</div></div>
          <div class="relative" id="m-seg-2">
            <button data-testid="worked-for-collapsible" aria-expanded="false">已工作 4s</button>
          </div>
          <div data-step-index="15" id="m-seg-final"><div data-testid="planner-response-text">已完成重新打开。</div></div>
        </div>
      </div>
      <div data-testid="agent-response" id="turn-pending">
        <h6 class="sr-only">智能体说</h6>
        <div id="pending-body">
          <div class="relative" id="p-seg-0">
            <button data-testid="worked-for-collapsible" aria-expanded="true">已工作 5s</button>
            <button data-testid="accept-command">Accept</button>
          </div>
          <div data-step-index="30" id="p-seg-1"><div data-testid="planner-response-text">需要确认。</div></div>
          <div class="relative" id="p-seg-2">
            <button data-testid="worked-for-collapsible" aria-expanded="false">已工作 2s</button>
          </div>
          <div data-step-index="31" id="p-seg-final"><div data-testid="planner-response-text">等待操作。</div></div>
        </div>
      </div>
    </body></html>`,
    { url: 'http://127.0.0.1:4324/c/conv-single' }
  );
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    Node: globalThis.Node,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.Node = dom.window.Node;
  globalThis.Element = dom.window.Element;
  globalThis.HTMLElement = dom.window.HTMLElement;

  try {
    const doc = dom.window.document;
    const studioPrefs = { get: () => ({ showPlanModeMarkers: true, phaseAutoFold: true }) };
    const planModeMarkers = createPlanModeMarkersRuntime({ studioPrefs });
    const turnPhaseFold = createTurnPhaseFoldRuntime({ studioPrefs, planModeMarkers });

    turnPhaseFold.sync();

    // 1. Monolith with hidden <input type="file" class="hidden"> auto-folds by default with left disclosure arrow and no right toggle text
    const monoStrip = doc.querySelector('#mono-body > .agy-tpf-strip');
    assert.ok(monoStrip);
    assert.ok(monoStrip.querySelector('.agy-pm-disclosure'));
    assert.equal(monoStrip.querySelector('.agy-pm-toggle'), null);
    assert.equal(monoStrip.querySelector('.agy-pm-item').getAttribute('data-proc-expanded'), '0');
    assert.equal(doc.getElementById('m-seg-0').getAttribute('data-maga-phase-hidden'), '1');
    assert.equal(doc.getElementById('m-seg-1').getAttribute('data-maga-phase-hidden'), '1');
    assert.equal(doc.getElementById('m-seg-2').getAttribute('data-maga-phase-hidden'), '1');
    assert.equal(doc.getElementById('m-seg-final').getAttribute('data-maga-phase-hidden'), null);

    // 2. Virtualized turnIdx shift (prepend a new turn before turn-mono) does not break clicking
    const dummyTurn = doc.createElement('div');
    dummyTurn.setAttribute('data-testid', 'agent-response');
    doc.body.insertBefore(dummyTurn, doc.getElementById('turn-mono'));
    turnPhaseFold.sync();

    monoStrip.querySelector('button.agy-pm-row').click();
    assert.equal(monoStrip.querySelector('.agy-pm-item').getAttribute('data-proc-expanded'), '1');
    assert.equal(doc.getElementById('m-seg-0').getAttribute('data-maga-phase-hidden'), null);
    assert.equal(doc.getElementById('m-seg-1').getAttribute('data-maga-phase-hidden'), null);
    assert.equal(doc.getElementById('m-seg-2').getAttribute('data-maga-phase-hidden'), null);

    monoStrip.querySelector('button.agy-pm-row').click();
    assert.equal(monoStrip.querySelector('.agy-pm-item').getAttribute('data-proc-expanded'), '0');
    assert.equal(doc.getElementById('m-seg-0').getAttribute('data-maga-phase-hidden'), '1');

    // 3. Visible pending approval keeps monolith open by default, yet explicit user click still collapses it
    const pendingStrip = doc.querySelector('#pending-body > .agy-tpf-strip');
    assert.ok(pendingStrip);
    assert.equal(pendingStrip.querySelector('.agy-pm-item').getAttribute('data-proc-expanded'), '1');
    assert.equal(doc.getElementById('p-seg-0').getAttribute('data-maga-phase-hidden'), null);
    pendingStrip.querySelector('button.agy-pm-row').click();
    assert.equal(pendingStrip.querySelector('.agy-pm-item').getAttribute('data-proc-expanded'), '0');
    assert.equal(doc.getElementById('p-seg-0').getAttribute('data-maga-phase-hidden'), '1');

    // 4. Codex P1 regression: a newly arriving pending approval after the user manually closed a running phase auto-expands
    const activeTurn = doc.createElement('div');
    activeTurn.setAttribute('data-testid', 'agent-response');
    activeTurn.id = 'turn-running';
    const h6 = doc.createElement('h6');
    h6.className = 'sr-only';
    h6.textContent = '智能体正在工作';
    const rBody = doc.createElement('div');
    rBody.id = 'run-body';
    const rSeg0 = doc.createElement('div');
    rSeg0.id = 'r-seg-0';
    const rWb0 = doc.createElement('button');
    rWb0.setAttribute('data-testid', 'worked-for-collapsible');
    rWb0.textContent = '已工作 10s';
    rSeg0.appendChild(rWb0);
    const rSeg1 = doc.createElement('div');
    rSeg1.id = 'r-seg-1';
    const rWb1 = doc.createElement('button');
    rWb1.setAttribute('data-testid', 'worked-for-collapsible');
    rWb1.textContent = '已工作 5s';
    rSeg1.appendChild(rWb1);
    rBody.append(rSeg0, rSeg1);
    activeTurn.append(h6, rBody);
    doc.body.appendChild(activeTurn);
    const exitRunStep = makeStepCall('exit_plan_mode', { plan: '# Plan' }, { id: 'ex-run', stepIndex: 50 });
    attachFiber(rWb0, { segment: { steps: [exitRunStep] } });
    attachFiber(rWb1, { segment: { steps: [{ status: 2 }] } });

    turnPhaseFold.sync();
    const runExitStrip = doc.querySelectorAll('#run-body > .agy-tpf-strip')[1];
    assert.ok(runExitStrip);
    assert.equal(rSeg1.getAttribute('data-maga-phase-hidden'), null); // active running phase open by default
    runExitStrip.querySelector('.agy-pm-row-main').click(); // user manually collapses while running
    assert.equal(rSeg1.getAttribute('data-maga-phase-hidden'), '1');

    // Now a NEW pending approval button arrives in the collapsed phase -> must auto-expand
    const newApproveBtn = doc.createElement('button');
    newApproveBtn.setAttribute('data-testid', 'accept-command');
    newApproveBtn.textContent = 'Accept';
    rSeg1.appendChild(newApproveBtn);
    turnPhaseFold.sync();
    assert.equal(rSeg1.getAttribute('data-maga-phase-hidden'), null);
    assert.equal(runExitStrip.querySelector('.agy-pm-item').getAttribute('data-proc-expanded'), '1');

    // User can still explicitly close it after seeing the new approval
    runExitStrip.querySelector('.agy-pm-row-main').click();
    assert.equal(rSeg1.getAttribute('data-maga-phase-hidden'), '1');

    turnPhaseFold.dispose();
    planModeMarkers.dispose();
  } finally {
    Object.assign(globalThis, prev);
    dom.window.close();
  }
});

test('turn-phase-fold static Pure-DOM & single-observer invariants hold', () => {
  for (const rel of ['studio/shared/turn-phase-fold.mjs', 'desktop/modules/turn-phase-fold.mjs']) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.equal(/\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/.test(src), false, `${rel} must not use unsafe HTML sinks`);
    assert.equal(/\bnew\s+MutationObserver\b/.test(src), false, `${rel} must not create a standalone MutationObserver`);
  }
});
