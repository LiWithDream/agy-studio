import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { withDomGlobals } from '../helpers/dom.mjs';

function setupDom(t, dom) {
  const { window } = dom;
  const { history, navigator, NodeFilter, MouseEvent, KeyboardEvent, MutationObserver } = window;
  withDomGlobals(t, {
    window, history, navigator, NodeFilter, MouseEvent, KeyboardEvent, MutationObserver,
    requestAnimationFrame: (cb) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
  });
  t.after(() => window.close());
}

function makeStepRt(doc) {
  const state = { disposed: false, hasDomInvalidator: true };
  return {
    FEAT: { stepUnfold: true, collapseAnim: true, runningTimer: true, codeFold: false, i18n: true },
    L: (_zh, en) => en,
    state,
    docRoot: doc.documentElement,
    frame: (fn) => setTimeout(fn, 0),
    later: (fn, ms) => setTimeout(fn, ms),
    cancelLater: (id) => clearTimeout(id),
    setLeafText: (el, txt) => { if (el && el.textContent !== txt) el.textContent = txt; },
    syncAttrTargetSet: (attr, desired) => {
      doc.querySelectorAll(`[${attr}]`).forEach((el) => { if (!desired.has(el)) el.removeAttribute(attr); });
      for (const el of desired) if (el && el.getAttribute(attr) !== '1') el.setAttribute(attr, '1');
    },
    isTrustedClick: () => false,
  };
}

function buildLongSessionDom(doc, turnCount = 50, stepsPerTurn = 10) {
  const conv = doc.createElement('div');
  conv.setAttribute('data-testid', 'conversation-view');
  const vp = doc.createElement('div');
  vp.setAttribute('data-testid', 'autoscroll-viewport');
  const turns = [];
  for (let t = 0; t < turnCount; t++) {
    const turn = doc.createElement('div');
    turn.setAttribute('data-testid', 'agent-response');
    const stepRows = doc.createElement('div');
    stepRows.setAttribute('data-step-rows', 'true');
    for (let s = 0; s < stepsPerTurn; s++) {
      const step = doc.createElement('div');
      step.setAttribute('data-step-index', String(t * stepsPerTurn + s));
      const prose = doc.createElement('div');
      prose.setAttribute('data-testid', 'planner-response-text');
      const preText = doc.createTextNode('测试 ');
      const code = doc.createElement('code');
      code.textContent = `step_${t}_${s}`;
      const postText = doc.createTextNode(' ，完成。');
      prose.append(preText, code, postText);
      step.append(prose);
      stepRows.append(step);
    }
    turn.append(stepRows);
    vp.append(turn);
    turns.push(turn);
  }
  const inputBox = doc.createElement('div');
  inputBox.id = 'antigravity.agentSidePanelInputBox';
  const cancelBtn = doc.createElement('button');
  cancelBtn.setAttribute('data-testid', 'input-cancel-button');
  inputBox.append(cancelBtn);
  conv.append(vp, inputBox);
  doc.body.append(conv);
  return { conv, vp, turns, inputBox };
}

test('footer-unified computes dock tier in a single read pass with zero forced-reflow write->read loop', async (t) => {
  const { createFooterUnifiedRuntime } = await import('../../desktop/modules/footer-unified.mjs');
  const dom = new JSDOM('<!doctype html><html data-ag-ux-lang="en"><body></body></html>', { url: 'http://127.0.0.1/c/conv-footer-a' });
  setupDom(t, dom);
  const doc = dom.window.document;
  const footer = doc.createElement('div');
  footer.className = 'agy-composer-footer';
  const leftGroup = doc.createElement('div');
  const rightGroup = doc.createElement('div');
  const addBtn = doc.createElement('button');
  const autoPill = doc.createElement('div');
  autoPill.id = 'agy-autonomy-pill';
  const ring = doc.createElement('button');
  ring.id = 'ag-claude-ctx-ring';
  ring.title = 'Context 4.8k / 512k (12%)';
  leftGroup.append(addBtn, autoPill, ring);
  footer.append(leftGroup, rightGroup);
  doc.body.append(footer);

  const ops = [];
  const origSetAttr = footer.setAttribute.bind(footer);
  footer.setAttribute = (k, v) => {
    if (k === 'data-agy-dock-tier') ops.push(`write:${v}`);
    return origSetAttr(k, v);
  };
  let rectReadsAfterWrite = 0;
  let sawTierWrite = false;
  const trackRead = (rect) => () => {
    ops.push('read');
    if (sawTierWrite) rectReadsAfterWrite += 1;
    return rect;
  };
  const origTrack = (rect) => () => {
    const res = trackRead(rect)();
    return res;
  };
  footer.setAttribute = (k, v) => {
    if (k === 'data-agy-dock-tier') { sawTierWrite = true; ops.push(`write:${v}`); }
    return origSetAttr(k, v);
  };
  footer.getBoundingClientRect = origTrack({ width: 380, height: 60, top: 0, left: 0, right: 380, bottom: 60 });
  addBtn.getBoundingClientRect = origTrack({ width: 28, height: 28, top: 0, left: 0, right: 28, bottom: 28 });
  rightGroup.getBoundingClientRect = origTrack({ width: 220, height: 28, top: 0, left: 160, right: 380, bottom: 28 });
  autoPill.getBoundingClientRect = origTrack({ width: 155, height: 28, top: 0, left: 34, right: 189, bottom: 28 });
  ring.getBoundingClientRect = origTrack({ width: 70, height: 26, top: 32, left: 0, right: 70, bottom: 58 });

  const rt = createFooterUnifiedRuntime();
  try {
    rt.sync();
    assert.equal(footer.getAttribute('data-agy-dock-tier'), 'tight');
    const tierWrites = ops.filter((o) => o.startsWith('write:'));
    assert.equal(tierWrites.length, 1, 'applyDockTier writes data-agy-dock-tier exactly once');
    assert.equal(rectReadsAfterWrite, 0, 'zero layout reads after dock-tier write (no write->read reflow loop)');

    const readsBeforeSecondSync = ops.filter((o) => o === 'read').length;
    rt.sync();
    const readsAfterSecondSync = ops.filter((o) => o === 'read').length;
    assert.equal(readsAfterSecondSync, readsBeforeSecondSync + 1, 'layoutSigCache skips child layout reads when unchanged');

    // P1-1: widening from 'tight' -> 'full' skips layoutSigCache so next rAF verifies painted widths & steps down +1 without oscillation
    const rafCbs = [];
    const origRaf = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = (cb) => { rafCbs.push(cb); return rafCbs.length; };
    try {
      let curFooterW = 470;
      footer.getBoundingClientRect = () => ({ width: curFooterW, height: 60, top: 0, left: 0, right: curFooterW, bottom: 60 });
      autoPill.getBoundingClientRect = () => {
        const tier = footer.getAttribute('data-agy-dock-tier');
        const w = tier === 'full' ? 240 : tier === 'compact' ? 140 : 80;
        return { width: w, height: 28, top: 0, left: 34, right: 34 + w, bottom: 28 };
      };
      rt.sync();
      assert.equal(footer.getAttribute('data-agy-dock-tier'), 'full', 'widening initially promotes to full');
      assert.equal(rafCbs.length, 1, 'promotion skips layoutSigCache and schedules verification rAF');
      // Next rAF measures painted 'full' width (28+240+6+220+8=502 > 468) -> steps down +1 to 'compact' (not over-dropping to tight)
      rafCbs.shift()();
      assert.equal(footer.getAttribute('data-agy-dock-tier'), 'compact', 'verification rAF steps down +1 to compact on overflow');
      // Shrinking slightly (468px) must not oscillate back up to 'full' thanks to overflowFloor
      curFooterW = 468;
      rt.sync();
      assert.equal(footer.getAttribute('data-agy-dock-tier'), 'compact', 'overflowFloor prevents shrink re-promotion oscillation');
    } finally {
      globalThis.requestAnimationFrame = origRaf;
    }
  } finally {
    rt.dispose();
  }
});

test('step-stream incremental flush skips settled turns with zero rescan and meets 500-step perf targets', async (t) => {
  const { createStepStreamModule } = await import('../../desktop/modules/step-stream.mjs');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/c/conv-stream-500' });
  setupDom(t, dom);
  const doc = dom.window.document;
  const { turns } = buildLongSessionDom(doc, 50, 10);
  const rt = makeStepRt(doc);
  const stream = createStepStreamModule(rt);

  try {
    // Initial full mount flush
    stream.sync();

    // Spy on settled turn #0 querySelectorAll to prove zero rescan on settled turns
    const settledTurn = turns[0];
    let settledQsaCalls = 0;
    const origSettledQsa = settledTurn.querySelectorAll.bind(settledTurn);
    settledTurn.querySelectorAll = (...args) => { settledQsaCalls += 1; return origSettledQsa(...args); };

    // Spy on document.querySelectorAll for expensive full-stream selectors
    const fullScanSelectors = [];
    const origDocQsa = doc.querySelectorAll.bind(doc);
    doc.querySelectorAll = (sel) => {
      if (sel.includes('worked-for-collapsible') || sel.includes('context-scope-mention') || sel.includes('data-step-index')) {
        fullScanSelectors.push(sel);
      }
      return origDocQsa(sel);
    };

    const tailTurn = turns[turns.length - 1];
    const tailRows = tailTurn.querySelector('[data-step-rows="true"]');
    const appendStep = (idx) => {
      const step = doc.createElement('div');
      step.setAttribute('data-step-index', String(idx));
      const prose = doc.createElement('div');
      prose.setAttribute('data-testid', 'planner-response-text');
      const code = doc.createElement('code');
      code.textContent = `stream_${idx}`;
      prose.append(doc.createTextNode('运行 '), code, doc.createTextNode(' ，中。'));
      step.append(prose);
      tailRows.append(step);
      stream.invalidateCachesForNode(step);
    };
    // Warm up JIT before steady-state measurement
    for (let w = 0; w < 5; w++) { appendStep(495 + w); stream.sync(); }
    settledQsaCalls = 0;
    fullScanSelectors.length = 0;

    const samples = [];
    for (let i = 0; i < 60; i++) {
      appendStep(500 + i);
      const t0 = performance.now();
      stream.sync();
      samples.push(performance.now() - t0);
    }

    assert.equal(settledQsaCalls, 0, 'settled turn must have zero querySelectorAll rescans');
    assert.equal(fullScanSelectors.length, 0, 'zero document-wide querySelectorAll scans on settled steps/pills/worked');

    const sorted = [...samples].sort((a, b) => a - b);
    const avg = samples.reduce((a, b) => a + b, 0) / samples.length;
    const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)];
    const p99 = sorted[Math.min(sorted.length - 1, Math.ceil(0.99 * sorted.length) - 1)];
    const max = sorted[sorted.length - 1];

    if (process.env.AGY_PERF_OUT) {
      fs.mkdirSync(path.dirname(process.env.AGY_PERF_OUT), { recursive: true });
      fs.writeFileSync(process.env.AGY_PERF_OUT, JSON.stringify({
        candidate: 'A',
        steps: 500,
        flushes: samples.length,
        avgMs: Number(avg.toFixed(3)),
        p95Ms: Number(p95.toFixed(3)),
        p99Ms: Number(p99.toFixed(3)),
        maxMs: Number(max.toFixed(3)),
        settledQsaCalls,
        fullScanSelectors: fullScanSelectors.length,
      }, null, 2) + '\n');
    }

    const strictGate = process.env.AGY_STRICT_PERF_GATE === '1';
    const avgLimit = strictGate ? 1.5 : 10;
    const p99Limit = strictGate ? 16 : 60;
    const maxLimit = strictGate ? 50 : 150;
    assert.ok(avg <= avgLimit, `expected avg <= ${avgLimit}ms, got ${avg.toFixed(3)}ms`);
    assert.ok(p99 <= p99Limit, `expected p99 <= ${p99Limit}ms, got ${p99.toFixed(3)}ms`);
    assert.ok(max <= maxLimit, `expected max <= ${maxLimit}ms, got ${max.toFixed(3)}ms`);
  } finally {
    stream.dispose();
  }
});

test('i18n defers overflow translation beyond burst budget to requestIdleCallback with setTimeout fallback', async (t) => {
  const { createI18nModule } = await import('../../desktop/modules/i18n.mjs');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/c/conv-i18n-idle' });
  setupDom(t, dom);
  const doc = dom.window.document;
  dom.window.__ag_i18n_dict = { Settings: '设置', Cancel: '取消', Close: '关闭', Save: '保存' };

  const idleQueue = [];
  const origRic = globalThis.requestIdleCallback;
  const origCic = globalThis.cancelIdleCallback;
  globalThis.requestIdleCallback = (cb, opts) => {
    const id = idleQueue.length + 1;
    idleQueue.push({ id, cb, opts, cancelled: false });
    return id;
  };
  globalThis.cancelIdleCallback = (id) => {
    const entry = idleQueue.find((e) => e.id === id);
    if (entry) entry.cancelled = true;
  };
  t.after(() => {
    globalThis.requestIdleCallback = origRic;
    globalThis.cancelIdleCallback = origCic;
  });

  const rt = makeStepRt(doc);
  const i18n = createI18nModule(rt);
  try {
    const makeBtn = (label) => {
      const b = doc.createElement('button');
      b.textContent = label;
      doc.body.append(b);
      return b;
    };
    // Burst 1 & 2: within sync budget -> translated synchronously
    const b1 = makeBtn('Settings');
    i18n.handleMutations([{ type: 'childList', target: doc.body, addedNodes: [b1] }]);
    assert.equal(b1.textContent, '设置');

    const b2 = makeBtn('Cancel');
    i18n.handleMutations([{ type: 'childList', target: doc.body, addedNodes: [b2] }]);
    assert.equal(b2.textContent, '取消');
    assert.equal(idleQueue.length, 0);

    // Burst 3 (overflow beyond UX_I18N_SYNC_BURST_BUDGET=2): deferred to requestIdleCallback
    const b3 = makeBtn('Close');
    i18n.handleMutations([{ type: 'childList', target: doc.body, addedNodes: [b3] }]);
    assert.equal(b3.textContent, 'Close', 'overflow translation must not block synchronously');
    assert.equal(idleQueue.length, 1, 'overflow scheduled via requestIdleCallback');
    assert.equal(idleQueue[0].opts?.timeout, 120);

    idleQueue[0].cb({ didTimeout: false, timeRemaining: () => 10 });
    assert.equal(b3.textContent, '关闭', 'idle callback completes deferred translation');

    // Fallback to setTimeout when requestIdleCallback is unavailable (and rAF unavailable or throttled)
    globalThis.requestIdleCallback = undefined;
    const origRaf = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = undefined;
    const timers = [];
    rt.later = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
    const i18nFallback = createI18nModule(rt);
    const overflowNodes = Array.from({ length: 10 }, () => makeBtn('Save'));
    i18nFallback.handleMutations([{ type: 'childList', target: doc.body, addedNodes: overflowNodes }]);
    assert.equal(overflowNodes[0].textContent, 'Save', 'overflow > SYNC_MAX_ROOTS deferred to setTimeout fallback');
    assert.equal(timers.length, 1);
    timers[0].fn();
    assert.equal(overflowNodes[0].textContent, '保存');
    i18nFallback.stopUxI18nObserver();
    globalThis.requestAnimationFrame = origRaf;
  } finally {
    i18n.stopUxI18nObserver();
  }
});

test('P1-2 & P1-3: multi-turn viewport swap, new subagent pane, streaming 40-line code fold & browser-hole flag', async (t) => {
  const { createStepStreamModule } = await import('../../desktop/modules/step-stream.mjs');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/c/conv-p1-reg' });
  setupDom(t, dom);
  const doc = dom.window.document;
  const { conv, vp, turns } = buildLongSessionDom(doc, 2, 2);
  const rt = makeStepRt(doc);
  rt.FEAT.codeFold = true;
  const stream = createStepStreamModule(rt);
  try {
    stream.sync();

    // P1-2a: multi-turn viewport swap triggers full scan so BOTH newly mounted turns get inline pill hygiene
    const makeTurnWithPill = (label) => {
      const turn = doc.createElement('div');
      turn.setAttribute('data-testid', 'agent-response');
      const prose = doc.createElement('div');
      prose.setAttribute('data-testid', 'planner-response-text');
      const code = doc.createElement('code');
      code.textContent = label;
      prose.append(doc.createTextNode('前缀 '), code, doc.createTextNode(' ，结束'));
      turn.append(prose);
      return turn;
    };
    const swapA = makeTurnWithPill('swap_a'), swapB = makeTurnWithPill('swap_b');
    vp.append(swapA, swapB);
    stream.invalidateCachesForNode(vp);
    stream.sync();
    assert.equal(swapA.querySelector('code').previousSibling.nodeValue, '前缀', 'first swapped turn gets pill hygiene');
    assert.equal(swapB.querySelector('code').previousSibling.nodeValue, '前缀', 'second swapped turn gets pill hygiene');

    // P1-2b: newly mounted subagent pane is detected by collectPanes even after cached panes
    const subRoot = doc.createElement('div');
    const subConv = doc.createElement('div');
    subConv.setAttribute('data-testid', 'subagent-tab-conversation');
    const subTurn = makeTurnWithPill('sub_turn');
    subConv.append(subTurn);
    const subComposer = doc.createElement('div');
    subComposer.setAttribute('data-testid', 'subagent-tab-composer');
    subRoot.append(subConv, subComposer);
    doc.body.append(subRoot);
    stream.invalidateCachesForNode(subTurn);
    stream.sync();
    assert.equal(stream.collectPanes().length, 2, 'new subagent pane discovered alongside main pane');

    // P1-3a: streaming 40-line code block inside active turn still gets wrapped/tagged during onlyActive streaming
    const activeTurn = swapB;
    const codeWrap = doc.createElement('div');
    const header = doc.createElement('div');
    header.className = 'flex items-center justify-between min-h-7 border-b';
    const langSpan = doc.createElement('span');
    langSpan.textContent = 'javascript';
    header.append(langSpan);
    const body = doc.createElement('div');
    body.className = 'p-3';
    const codeBlock = doc.createElement('div');
    codeBlock.className = 'code-block';
    const pre = doc.createElement('pre');
    pre.textContent = Array.from({ length: 45 }, (_, i) => `const line_${i} = ${i};`).join('\n');
    codeBlock.append(pre);
    body.append(codeBlock);
    codeWrap.append(header, body);
    activeTurn.append(codeWrap);
    stream.invalidateCachesForNode(codeWrap);
    stream.sync();
    assert.equal(codeWrap.getAttribute('data-ag-code-wrap'), 'true', 'streaming 40-line code block is still folded/tagged');

    // P1-3b: browser-hole flag still updates during incremental sync
    const host = doc.createElement('div');
    host.setAttribute('data-main-content-body', '1');
    const hole = doc.createElement('div');
    hole.setAttribute('data-browser-hole', 'true');
    host.append(hole);
    conv.append(host);
    stream.invalidateCachesForNode(host);
    stream.sync();
    assert.equal(host.getAttribute('data-maga-has-browser-hole'), '1', 'browser-hole host tagged during incremental sync');
  } finally {
    stream.dispose();
  }
});
