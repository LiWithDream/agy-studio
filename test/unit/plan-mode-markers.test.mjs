import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';

import {
  deriveOrchestratorPhaseState,
  extractPlanModeEventsFromSteps,
  parseInlineRuns,
  parseMarkdownPreviewBlocks,
} from '../../studio/shared/plan-mode-parse.mjs';
import { DEFAULT_STUDIO_PREFS, sanitizeStudioPrefs } from '../../studio/shared/prefs-schema.mjs';
import {
  OWN_FOOTER_PILL_IDS,
  OWN_HOST_IDS,
  UI_AGY_PLAN_MODE_PILL,
  UI_AGY_PLAN_PREVIEW_POPOVER,
} from '../../desktop/core/dom.mjs';
import { STYLE_FILES } from '../../studio/build.mjs';
import {
  buildPhasePillModel,
  createPlanModeMarkersRuntime,
  renderMarkdownPreviewNodes,
} from '../../desktop/modules/plan-mode-markers.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');

function makeGenericPlanStep(name, args = {}, { id = '', status = 3, stepIndex = 1, argumentsJson = '', result = '' } = {}) {
  return {
    type: 132,
    status,
    stepIndex,
    step: {
      case: 'generic',
      value: {
        args,
        result: result ? { result } : {},
      },
    },
    metadata: {
      toolCall: { id, name, argumentsJson },
      generatorModel: name === 'exit_plan_mode' ? 1427 : 1533,
    },
  };
}

async function withDom(html, fn) {
  const dom = new JSDOM(`<!doctype html><html data-ag-ux-lang="zh"><body>${html}</body></html>`, {
    url: 'http://127.0.0.1:4324/c/conv-test-1',
  });
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    Node: globalThis.Node,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    CSS: globalThis.CSS,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
  };
  let copiedText = '';
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.Node = dom.window.Node;
  globalThis.Element = dom.window.Element;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.CSS = { escape: (s) => String(s).replace(/([!"#$%&'()*+,./:;<=>?@[\\\]^`{|}~])/g, '\\$1') };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      clipboard: {
        writeText: async (txt) => {
          copiedText = txt;
        },
      },
    },
  });
  try {
    return await fn(dom.window.document, dom.window, () => copiedText);
  } finally {
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.Node = prev.Node;
    globalThis.Element = prev.Element;
    globalThis.HTMLElement = prev.HTMLElement;
    globalThis.CSS = prev.CSS;
    if (prev.navigator) Object.defineProperty(globalThis, 'navigator', prev.navigator);
    else delete globalThis.navigator;
    dom.window.close();
  }
}

function attachFiber(el, memoizedProps) {
  el.__reactFiber$test = { memoizedProps, return: null };
}

test('extractPlanModeEventsFromSteps extracts enter/exit, falls back to argumentsJson, and deduplicates callId', () => {
  const steps = [
    { type: 132, status: 3, step: { case: 'generic', value: {} }, metadata: { toolCall: { id: 'c0', name: 'read_file' } } },
    makeGenericPlanStep('enter_plan_mode', { reason: 'Review failed twice.\nNeed architectural decision.' }, { id: 'c1', status: 3, stepIndex: 10 }),
    makeGenericPlanStep('enter_plan_mode', { reason: 'Duplicate' }, { id: 'c1', status: 3, stepIndex: 10 }),
    makeGenericPlanStep('exit_plan_mode', {}, {
      id: 'c2',
      status: 2,
      stepIndex: 12,
      argumentsJson: JSON.stringify({ plan: '# Ship Phase Markers\n\n- Add parser\n- Add drawer' }),
    }),
  ];
  const events = extractPlanModeEventsFromSteps(steps);
  assert.equal(events.length, 2);
  assert.equal(events[0].kind, 'enter');
  assert.equal(events[0].status, 'done');
  assert.equal(events[0].summaryTitle, 'Review failed twice.');
  assert.equal(events[0].lineCount, 2);
  assert.equal(events[1].kind, 'exit');
  assert.equal(events[1].status, 'running');
  assert.equal(events[1].summaryTitle, 'Ship Phase Markers');
  assert.equal(events[1].lineCount, 4);
});

test('deriveOrchestratorPhaseState tracks explicit switches, implicit [plan review], user turns, and non-orchestrator hiding', () => {
  // Non-orchestrator chat with no plan-mode activity stays hidden
  const plain = deriveOrchestratorPhaseState([{ type: 14, step: { case: 'userInput', value: {} } }], { isOrchestratorSelected: false });
  assert.equal(plain.visible, false);
  assert.equal(plain.phase, 'none');

  // Fresh orchestrator chat starts in planning
  const fresh = deriveOrchestratorPhaseState([], { isOrchestratorSelected: true });
  assert.equal(fresh.visible, true);
  assert.equal(fresh.phase, 'planning');
  assert.equal(fresh.lastTransition, 'initial');

  // Transition sequence: userInput -> exit_plan_mode -> [plan review] -> exit_plan_mode -> enter_plan_mode
  const seq = [
    { type: 14, step: { case: 'userInput', value: {} } },
    makeGenericPlanStep('exit_plan_mode', { plan: '# Plan 1\n- Step A' }, { id: 'e1', stepIndex: 2 }),
  ];
  const exec1 = deriveOrchestratorPhaseState(seq, { isOrchestratorSelected: false });
  assert.equal(exec1.visible, true);
  assert.equal(exec1.phase, 'executing');
  assert.equal(exec1.latestPlan?.summaryTitle, 'Plan 1');

  seq.push({
    type: 101,
    step: { case: 'systemMessage', value: { message: '[plan review] Plan mode is on: this turn runs on the planning model.' } },
  });
  const reviewState = deriveOrchestratorPhaseState(seq, { isOrchestratorSelected: true });
  assert.equal(reviewState.phase, 'planning');
  assert.equal(reviewState.lastTransition, 'plan_review');
  assert.equal(reviewState.latestPlan?.summaryTitle, 'Plan 1');

  seq.push(makeGenericPlanStep('exit_plan_mode', { plan: '# Plan 2\n- Step B' }, { id: 'e2', stepIndex: 6 }));
  const exec2 = deriveOrchestratorPhaseState(seq, { isOrchestratorSelected: true });
  assert.equal(exec2.phase, 'executing');
  assert.equal(exec2.latestPlan?.summaryTitle, 'Plan 2');

  seq.push({ type: 14, step: { case: 'userInput', value: {} } });
  const nextTurn = deriveOrchestratorPhaseState(seq, { isOrchestratorSelected: true });
  assert.equal(nextTurn.phase, 'planning');
  assert.equal(nextTurn.lastTransition, 'user_turn');
});

test('parseMarkdownPreviewBlocks and parseInlineRuns render structured blocks safely without HTML parsing', async () => {
  const md = [
    '# Plan Title',
    '',
    'Run `npm test` with **zero** `<script>alert(1)</script>` issues.',
    '- First item with `code`',
    '- Second **bold** item',
    '',
    '1. Ordered step one',
    '2. Ordered step two',
    '',
    '> **红线**：严禁推送 `origin/dev`',
    '> 若构建失败立刻回退',
    '',
    '```js',
    'const x = 1 < 2;',
    '```',
  ].join('\n');
  const blocks = parseMarkdownPreviewBlocks(md);
  assert.equal(blocks.length, 6);
  assert.equal(blocks[0].type, 'heading');
  assert.equal(blocks[0].level, 1);
  assert.equal(blocks[1].type, 'paragraph');
  assert.equal(blocks[2].type, 'list');
  assert.equal(blocks[2].ordered, false);
  assert.equal(blocks[2].items.length, 2);
  assert.equal(blocks[3].type, 'list');
  assert.equal(blocks[3].ordered, true);
  assert.equal(blocks[3].items.length, 2);
  assert.equal(blocks[4].type, 'quote');
  assert.equal(blocks[4].lines.length, 2);
  assert.equal(blocks[5].type, 'code');
  assert.equal(blocks[5].lang, 'js');
  assert.equal(parseInlineRuns('a `b` **c**').length, 4);

  await withDom('<div id="host"></div>', (doc) => {
    const host = doc.getElementById('host');
    host.append(...renderMarkdownPreviewNodes(md, doc));
    assert.equal(host.querySelectorAll('script').length, 0);
    assert.ok(host.textContent.includes('<script>alert(1)</script>'));
    assert.equal(host.querySelectorAll('h4').length, 1);
    assert.equal(host.querySelectorAll('ul.agy-pm-md-ul > li').length, 2);
    assert.equal(host.querySelectorAll('ol.agy-pm-md-ol > li').length, 2);
    assert.equal(host.querySelectorAll('blockquote.agy-pm-md-quote > p.agy-pm-md-quote-line').length, 2);
    assert.equal(host.querySelectorAll('pre > code').length, 1);
  });
});

test('prefs-schema defaults and sanitizes showPlanModeMarkers', () => {
  assert.equal(DEFAULT_STUDIO_PREFS.showPlanModeMarkers, true);
  assert.equal(sanitizeStudioPrefs({ showPlanModeMarkers: false }).showPlanModeMarkers, false);
  assert.equal(sanitizeStudioPrefs({}).showPlanModeMarkers, true);
});

test('DOM runtime mounts in-stream strips, click-to-preview drawer, collapsed worked fallback, footer pill & popover', async () => {
  await withDom(
    `
    <div data-testid="autoscroll-viewport">
      <div data-ag-inline-stream="true" id="worked-wrap">
        <div class="flex"><button data-testid="worked-for-collapsible" aria-expanded="false">已工作 12s</button></div>
      </div>
      <div data-step-rows="true">
        <div class="relative" id="tg-wrap">
          <button data-testid="tool-group-collapsible" aria-expanded="false">已探索</button>
        </div>
      </div>
    </div>
    <div id="antigravity.agentSidePanelInputBox">
      <div class="agy-composer-footer">
        <div id="left-group">
          <button type="button">+</button>
          <div id="agy-capsule-picker-host"></div>
        </div>
        <div><button type="button">Send</button></div>
      </div>
    </div>
    `,
    async (doc, _win, getCopied) => {
      const vp = doc.querySelector('[data-testid="autoscroll-viewport"]');
      const workedBtn = doc.querySelector('button[data-testid="worked-for-collapsible"]');
      const tgBtn = doc.querySelector('button[data-testid="tool-group-collapsible"]');

      const enterStep = makeGenericPlanStep('enter_plan_mode', { reason: 'Hand-back reason line 1' }, { id: 'call-enter', stepIndex: 1 });
      const exitStep = makeGenericPlanStep('exit_plan_mode', { plan: '# Final Plan\n- Edit `a.mjs`\n- Run tests' }, { id: 'call-exit', stepIndex: 2 });

      attachFiber(tgBtn, { steps: [enterStep, exitStep] });
      attachFiber(workedBtn, { segment: { steps: [enterStep] } });
      attachFiber(vp, {
        trajectorySlice: {
          conversationId: 'conv-test-1',
          stepsInSlice: [enterStep, exitStep],
        },
      });

      let enabled = true;
      let layoutCalls = 0;
      const rt = createPlanModeMarkersRuntime({
        studioPrefs: { get: () => ({ showPlanModeMarkers: enabled }) },
        onLayoutChange: () => {
          layoutCalls += 1;
        },
      });

      rt.sync();

      // Tool-group strip mounted immediately after #tg-wrap with both enter & exit rows
      const tgWrap = doc.getElementById('tg-wrap');
      const tgStrip = tgWrap.nextElementSibling;
      assert.ok(tgStrip?.classList.contains('agy-pm-strip'));
      assert.equal(tgStrip.getAttribute('data-maga-own'), '1');
      assert.equal(tgStrip.querySelectorAll('.agy-pm-item').length, 2);

      // Collapsed worked-for-collapsible fallback strip mounted
      const workedWrap = doc.getElementById('worked-wrap');
      assert.equal(workedWrap.querySelectorAll('.agy-pm-strip').length, 1);

      // Click exit_plan_mode row to expand inline plan preview drawer
      const exitRow = tgStrip.querySelector('.agy-pm-item[data-kind="exit"] button.agy-pm-row');
      assert.ok(exitRow);
      exitRow.click();
      assert.ok(tgStrip.querySelector('.agy-pm-drawer'));
      assert.ok(tgStrip.querySelector('.agy-pm-drawer-body').textContent.includes('Final Plan'));

      // Survives subsequent sync() without collapsing
      rt.sync();
      assert.ok(tgStrip.querySelector('.agy-pm-drawer'));

      // Copy button copies raw Markdown
      const copyBtn = tgStrip.querySelector('.agy-pm-copy-btn');
      copyBtn.click();
      await Promise.resolve();
      assert.equal(getCopied(), '# Final Plan\n- Edit `a.mjs`\n- Run tests');

      // Footer live phase pill mounted right after #agy-capsule-picker-host
      const pill = doc.getElementById(UI_AGY_PLAN_MODE_PILL);
      assert.ok(pill);
      assert.equal(pill.getAttribute('data-phase'), 'executing');
      assert.equal(pill.getAttribute('data-has-plan'), '1');
      assert.equal(doc.getElementById('agy-capsule-picker-host').nextElementSibling, pill);
      assert.ok(layoutCalls >= 1);

      // Clicking footer pill opens floating plan preview popover; Escape closes it
      pill.click();
      const pop = doc.getElementById(UI_AGY_PLAN_PREVIEW_POPOVER);
      assert.ok(pop);
      assert.ok(pop.textContent.includes('Final Plan'));
      doc.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      assert.equal(doc.getElementById(UI_AGY_PLAN_PREVIEW_POPOVER), null);

      // Disabling preference cleans up strips & pill cleanly
      enabled = false;
      rt.sync();
      assert.equal(doc.querySelectorAll('.agy-pm-strip').length, 0);
      assert.equal(doc.getElementById(UI_AGY_PLAN_MODE_PILL), null);

      rt.dispose();
    }
  );
});

test('buildPhasePillModel and static Law 5 / host-registry invariants hold', () => {
  const m = buildPhasePillModel(
    { visible: true, phase: 'planning', lastTransition: 'plan_review', latestPlan: null, latestReason: null },
    { isZh: false, isRunning: true }
  );
  assert.equal(m.label, 'Plan');
  assert.equal(m.isRunning, true);
  assert.equal(m.hasPreview, false);

  assert.equal(OWN_HOST_IDS.has(UI_AGY_PLAN_MODE_PILL), true);
  assert.equal(OWN_HOST_IDS.has(UI_AGY_PLAN_PREVIEW_POPOVER), true);
  assert.equal(OWN_FOOTER_PILL_IDS.has(UI_AGY_PLAN_MODE_PILL), true);

  const pmCssIdx = STYLE_FILES.indexOf('plan-mode-markers.css');
  assert.ok(pmCssIdx >= 0, 'STYLE_FILES must include plan-mode-markers.css');
  assert.equal(STYLE_FILES.at(-1), 'host-overrides.css');

  for (const rel of ['studio/shared/plan-mode-parse.mjs', 'desktop/modules/plan-mode-markers.mjs']) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.equal(/\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/.test(src), false, `${rel} must not use unsafe HTML sinks`);
    assert.equal(/\bnew\s+MutationObserver\b/.test(src), false, `${rel} must not create a standalone MutationObserver`);
  }
  const css = fs.readFileSync(path.join(REPO_ROOT, 'studio/styles/plan-mode-markers.css'), 'utf8');
  assert.equal(/:has\s*\(/.test(css), false, 'plan-mode-markers.css must not use :has()');
  assert.equal(/100dvh/.test(css), false, 'plan-mode-markers.css must not use 100dvh');
  assert.equal(/!important/.test(css), false, 'plan-mode-markers.css must not use !important');
  const footerCss = fs.readFileSync(path.join(REPO_ROOT, 'studio/styles/footer-capsules.css'), 'utf8');
  assert.ok(footerCss.includes('#agy-plan-mode-pill'), 'footer-capsules.css must exclude #agy-plan-mode-pill from unknown chip rule');
});

test('regressions: data-is-orch="1" / Chinese 编排器 detection, non-tail slice preservation, footer rebuild, and error labels', async () => {
  await withDom(
    `
    <div data-testid="autoscroll-viewport">
      <div data-step-rows="true">
        <div class="relative" id="tg-err">
          <button data-testid="tool-group-collapsible" aria-expanded="false">已探索</button>
        </div>
      </div>
    </div>
    <div id="antigravity.agentSidePanelInputBox">
      <div class="agy-composer-footer">
        <div id="left-group">
          <button type="button">+</button>
          <div id="agy-capsule-picker-host"></div>
          <button data-testid="model-selector-trigger" aria-label="Select model, current: 编排器 Neon High">编排器 Neon High</button>
        </div>
        <div></div>
      </div>
    </div>
    `,
    async (doc) => {
      const vp = doc.querySelector('[data-testid="autoscroll-viewport"]');
      const tgErr = doc.querySelector('#tg-err button');
      const errExit = makeGenericPlanStep('exit_plan_mode', { plan: '# Aborted' }, { id: 'err-1', status: 4, stepIndex: 3 });
      attachFiber(tgErr, { steps: [errExit] });

      // 1. Fresh orchestrator chat with Chinese 编排器 trigger and no trajectory slice yet -> shows planning pill
      const rt = createPlanModeMarkersRuntime({ studioPrefs: { get: () => ({ showPlanModeMarkers: true }) } });
      rt.sync();
      const pill1 = doc.getElementById(UI_AGY_PLAN_MODE_PILL);
      assert.ok(pill1);
      assert.equal(pill1.getAttribute('data-phase'), 'planning');
      assert.equal(pill1.textContent, '规划中');

      // Error label in stream strip
      const errBadge = doc.querySelector('#tg-err + .agy-pm-strip .agy-pm-badge');
      assert.equal(errBadge?.textContent, '移交执行失败');

      // 2. Tail slice confirms planning -> scrolling up to non-tail historical slice ending in exit_plan_mode must NOT overwrite pill
      const histExit = makeGenericPlanStep('exit_plan_mode', { plan: '# Old Plan' }, { id: 'old-1', status: 3, stepIndex: 2 });
      attachFiber(vp, {
        trajectorySlice: {
          conversationId: 'conv-test-1',
          hasMoreAfter: false,
          isAtTail: true,
          stepsInSlice: [histExit, makeGenericPlanStep('enter_plan_mode', { reason: 'Back to plan' }, { id: 'back-1', stepIndex: 5 })],
        },
      });
      rt.sync();
      assert.equal(doc.getElementById(UI_AGY_PLAN_MODE_PILL).getAttribute('data-phase'), 'planning');

      attachFiber(vp, {
        trajectorySlice: {
          conversationId: 'conv-test-1',
          hasMoreAfter: true,
          isAtTail: false,
          stepsInSlice: [histExit],
        },
      });
      rt.sync();
      assert.equal(doc.getElementById(UI_AGY_PLAN_MODE_PILL).getAttribute('data-phase'), 'planning');

      // 3. Host rebuilds footer (detaching old pill) -> re-sync with identical phase repopulates new pill (non-blank)
      const oldFooter = doc.querySelector('.agy-composer-footer');
      const box = doc.getElementById('antigravity.agentSidePanelInputBox');
      oldFooter.remove();
      const newFooter = doc.createElement('div');
      newFooter.className = 'agy-composer-footer';
      const newLeft = doc.createElement('div');
      const newPicker = doc.createElement('div');
      newPicker.id = 'agy-capsule-picker-host';
      const shadow = newPicker.attachShadow({ mode: 'open' });
      const dkBtn = doc.createElement('button');
      dkBtn.className = 'dk-pill';
      dkBtn.setAttribute('data-el', 'modelPicker');
      dkBtn.setAttribute('data-is-orch', '1');
      shadow.appendChild(dkBtn);
      newLeft.appendChild(newPicker);
      newFooter.appendChild(newLeft);
      box.appendChild(newFooter);

      rt.sync();
      const rebuiltPill = doc.getElementById(UI_AGY_PLAN_MODE_PILL);
      assert.ok(rebuiltPill);
      assert.equal(rebuiltPill.getAttribute('data-phase'), 'planning');
      assert.equal(rebuiltPill.textContent, '规划中');
      assert.ok(rebuiltPill.childElementCount >= 3);

      rt.dispose();
    }
  );
});

test('strip toggle label omits line count suffix and typography.css excludes data-maga-own buttons inside step-rows', async () => {
  const typoCss = fs.readFileSync(path.join(REPO_ROOT, 'studio', 'styles', 'typography.css'), 'utf8');
  assert.equal(/\[data-step-rows="true"\]\s+button,/.test(typoCss), false);
  assert.ok(typoCss.includes('[data-step-rows="true"] button:not([data-maga-own="1"]),'));

  await withDom(
    `
    <div data-testid="autoscroll-viewport">
      <div data-step-rows="true">
        <div class="relative" id="tg-wrap">
          <button data-testid="tool-group-collapsible" aria-expanded="false">已探索</button>
        </div>
      </div>
    </div>
    `,
    (doc) => {
      const tgBtn = doc.querySelector('button[data-testid="tool-group-collapsible"]');
      const enterStep = makeGenericPlanStep('enter_plan_mode', { reason: 'Report body' }, { id: 'e-1', stepIndex: 1 });
      const exitStep = makeGenericPlanStep('exit_plan_mode', { plan: '# Plan\n- A\n- B' }, { id: 'x-1', stepIndex: 2 });
      attachFiber(tgBtn, { steps: [enterStep, exitStep] });
      const rt = createPlanModeMarkersRuntime({ studioPrefs: { get: () => ({ showPlanModeMarkers: true }) } });
      rt.sync();
      const enterLbl = doc.querySelector('.agy-pm-item[data-kind="enter"] .agy-pm-toggle-lbl');
      const exitLbl = doc.querySelector('.agy-pm-item[data-kind="exit"] .agy-pm-toggle-lbl');
      assert.equal(enterLbl?.textContent, '查看说明');
      assert.equal(exitLbl?.textContent, '预览计划');
      rt.dispose();
    }
  );
});
