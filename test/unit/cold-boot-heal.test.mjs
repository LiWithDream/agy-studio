import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { withDomGlobals } from '../helpers/dom.mjs';
import {
  FLAT_SIDEBAR_NAV_FALLBACK_CLASS,
  normalizeFlatSidebarNavClass,
  resolveFlatSidebarNavClass,
} from '../../desktop/core/dom.mjs';
import { createProjectsModule } from '../../desktop/modules/projects/index.mjs';
import { COLD_MENDEL_HEALED_KEY, createColdBootHealRuntime } from '../../desktop/modules/cold-boot-heal.mjs';
import { syncModelPicker } from '../../vendor/agy-capsule/model_picker.mjs';

const flushMicrotasks = async (n = 8) => {
  for (let i = 0; i < n; i += 1) await Promise.resolve();
};

function setupDom(t, html, url = 'http://127.0.0.1:42000/') {
  const dom = new JSDOM(html, { url });
  const { window } = dom;
  withDomGlobals(t, {
    window,
    navigator: window.navigator,
    MouseEvent: window.MouseEvent,
    KeyboardEvent: window.KeyboardEvent,
    sessionStorage: window.sessionStorage,
  });
  t.after(() => window.close());
  return { window, doc: window.document };
}

function createFakeScheduler() {
  let nextId = 1;
  const pending = new Map();
  return {
    pending,
    setTimeoutFn(fn, ms) {
      const id = nextId++;
      pending.set(id, { id, fn, ms });
      return id;
    },
    clearTimeoutFn(id) {
      pending.delete(id);
    },
    fireNext() {
      const first = pending.values().next().value;
      if (!first) return false;
      pending.delete(first.id);
      first.fn();
      return true;
    },
  };
}

test('normalizeFlatSidebarNavClass & resolveFlatSidebarNavClass strip raised/outline classes and ignore new-conversation-button', (t) => {
  const { doc } = setupDom(t, `<!doctype html><html><body>
    <div data-testid="sidebar-navigation-items">
      <a data-testid="new-conversation-button" class="agy-sidebar-raised bg-background shadow-sm ring-1 ring-inset ring-border border border-border hover:bg-card">New</a>
    </div>
  </body></html>`);

  assert.equal(normalizeFlatSidebarNavClass(''), FLAT_SIDEBAR_NAV_FALLBACK_CLASS);
  assert.equal(normalizeFlatSidebarNavClass('   '), FLAT_SIDEBAR_NAV_FALLBACK_CLASS);

  const normalized = normalizeFlatSidebarNavClass(
    'agy-button rounded-lg agy-sidebar-raised bg-sidebar-secondary bg-secondary bg-background text-secondary-foreground shadow shadow-xs shadow-sm shadow-md ring-1 ring-2 ring-inset ring-border border border-border hover:bg-card hover:bg-secondary px-2.5'
  );
  const tokens = normalized.split(/\s+/);
  assert.equal(tokens.includes('agy-button'), true);
  assert.equal(tokens.includes('rounded-lg'), true);
  assert.equal(tokens.includes('px-2.5'), true);
  assert.equal(tokens.includes('bg-transparent'), true);
  assert.equal(tokens.includes('hover:bg-sidebar-muted'), true);
  for (const stripped of [
    'agy-sidebar-raised', 'bg-sidebar-secondary', 'bg-secondary', 'bg-background', 'text-secondary-foreground',
    'shadow', 'shadow-xs', 'shadow-sm', 'shadow-md', 'ring-1', 'ring-2', 'ring-inset', 'ring-border',
    'border', 'border-border', 'hover:bg-card', 'hover:bg-secondary',
  ]) {
    assert.equal(tokens.includes(stripped), false, `should strip ${stripped}`);
  }

  const navList = doc.querySelector('[data-testid="sidebar-navigation-items"]');
  const newBtn = doc.querySelector('[data-testid="new-conversation-button"]');
  assert.equal(resolveFlatSidebarNavClass(navList, newBtn), FLAT_SIDEBAR_NAV_FALLBACK_CLASS);

  const autoBtn = doc.createElement('button');
  autoBtn.setAttribute('data-testid', 'automations-button');
  autoBtn.className = 'agy-button rounded-lg bg-sidebar-secondary px-2.5';
  navList.appendChild(autoBtn);
  const fromAuto = resolveFlatSidebarNavClass(navList, null);
  assert.match(fromAuto, /\bagy-button\b/);
  assert.match(fromAuto, /\bbg-transparent\b/);
  assert.match(fromAuto, /\bhover:bg-sidebar-muted\b/);
  assert.doesNotMatch(fromAuto, /\bbg-sidebar-secondary\b/);
});

test('#ag-claude-projects-nav-btn mounts flat after new-conversation-button on cold start and moves after automations-button while preserving focus', (t) => {
  const { doc } = setupDom(t, `<!doctype html><html data-ag-ux-lang="en"><body>
    <aside class="bg-sidebar"><div data-testid="sidebar-navigation-items">
      <a data-testid="new-conversation-button" href="/" class="agy-sidebar-raised bg-background shadow-sm ring-1 ring-inset ring-border hover:bg-card">New</a>
      <button id="agy-studio-sidebar-entry" type="button">AGY Studio</button>
    </div></aside>
  </body></html>`);

  const rt = {
    FEAT: { projects: true },
    L: (_zh, en) => en,
    state: { disposed: false },
    frame: (fn) => fn(),
    later: () => 0,
    setLeafText: (el, v) => { if (el) el.textContent = String(v ?? ''); },
    syncAttrTargetSet: () => {},
    studioPrefs: { get: () => ({ projectHub: null }) },
    customizations: { syncCustomizationsEnhancement: () => {} },
    sidebarRecents: {
      readSidebarControls: () => null,
      activeEnvironments: () => [],
      findSidebarBindings: () => null,
    },
    modelApi: {},
  };
  const projects = createProjectsModule(rt, rt.modelApi);
  try {
    projects.syncProjectsWorkspace();
    const navList = doc.querySelector('[data-testid="sidebar-navigation-items"]');
    const newBtn = doc.querySelector('[data-testid="new-conversation-button"]');
    const projBtn = doc.getElementById('ag-claude-projects-nav-btn');
    assert.ok(projBtn, 'projects nav button mounts during cold start without automations-button');
    assert.equal(projBtn.previousElementSibling, newBtn, 'mounts right after new-conversation-button');
    assert.equal(projBtn.classList.contains('bg-transparent'), true);
    for (const forbidden of ['agy-sidebar-raised', 'bg-background', 'shadow-sm', 'ring-1', 'ring-border']) {
      assert.equal(projBtn.classList.contains(forbidden), false, `must not inherit ${forbidden}`);
    }

    // Focus projects nav button, then automations-button arrives after it -> moves after automations and keeps focus
    projBtn.focus();
    assert.equal(doc.activeElement, projBtn);
    const autoBtn = doc.createElement('button');
    autoBtn.setAttribute('data-testid', 'automations-button');
    autoBtn.className = 'agy-button rounded-lg bg-sidebar-secondary px-2.5 text-foreground';
    navList.insertBefore(autoBtn, doc.getElementById('agy-studio-sidebar-entry'));
    projects.syncProjectsWorkspace();

    assert.equal(projBtn.previousElementSibling, autoBtn, 'moves right after automations-button once it arrives');
    assert.equal(doc.activeElement, projBtn, 'preserves focus across repositioning');
    assert.equal(projBtn.classList.contains('bg-transparent'), true);
    assert.equal(projBtn.classList.contains('bg-sidebar-secondary'), false);
  } finally {
    projects.dispose();
  }
});

test('createColdBootHealRuntime reloads once on active Mendel flags and respects all guardrails', async (t) => {
  const coldHtml = `<!doctype html><html><body>
    <div id="root"></div>
    <div data-testid="sidebar-navigation-items"><a data-testid="new-conversation-button">New</a></div>
    <div data-testid="agent-input-box"><span>Ask Agent · Orchestrator Neon</span><div contenteditable="true" data-lexical-editor="true">\u200B</div></div>
  </body></html>`;

  const activeResponse = async () => ({
    ok: true,
    json: async () => ({
      experimentConfig: { experiments: [{ keyString: 'enable-sidebar-redesign', disabled: false }] },
    }),
  });

  // 1. Happy path: probes GetMendelFlags, reloads once, marks sessionStorage, ignores repeated writes
  {
    const { window, doc } = setupDom(t, coldHtml);
    window.__APP_CONFIG__ = { csrfToken: 'test-csrf-token' };
    const sched = createFakeScheduler();
    const fetchCalls = [];
    let reloads = 0;
    const heal = createColdBootHealRuntime({
      studioPrefs: { get: () => ({ uiModules: { coldBootHealer: true } }) },
      env: {
        windowObj: window,
        documentObj: doc,
        fetchFn: async (url, init) => { fetchCalls.push({ url, init }); return activeResponse(); },
        nowFn: () => 1200,
        setTimeoutFn: sched.setTimeoutFn,
        clearTimeoutFn: sched.clearTimeoutFn,
        reloadFn: () => { reloads += 1; },
        readCustomFlagsFn: () => [],
      },
    });
    heal.write(null, heal.read());
    assert.equal(sched.pending.size, 1);
    const firstTimerId = [...sched.pending.keys()][0];
    assert.equal(sched.pending.get(firstTimerId).ms, 2500);
    // Subsequent write() must not reset/delay the timer
    heal.write(null, heal.read());
    assert.equal([...sched.pending.keys()][0], firstTimerId);

    sched.fireNext();
    await flushMicrotasks();
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, '/exa.language_server_pb.LanguageServerService/GetMendelFlags');
    assert.equal(fetchCalls[0].init.method, 'POST');
    assert.equal(fetchCalls[0].init.headers['x-codeium-csrf-token'], 'test-csrf-token');
    assert.equal(fetchCalls[0].init.headers['connect-protocol-version'], '1');
    assert.equal(reloads, 1);
    assert.equal(window.sessionStorage.getItem(COLD_MENDEL_HEALED_KEY), '1');
    assert.equal(sched.pending.size, 0);
    heal.dispose();
  }

  // 2. Does NOT reload when already healed in sessionStorage
  {
    const { window, doc } = setupDom(t, coldHtml);
    window.sessionStorage.setItem(COLD_MENDEL_HEALED_KEY, '1');
    const sched = createFakeScheduler();
    let reloads = 0;
    const heal = createColdBootHealRuntime({
      studioPrefs: { get: () => ({ uiModules: { coldBootHealer: true } }) },
      env: {
        windowObj: window, documentObj: doc, fetchFn: activeResponse, nowFn: () => 1000,
        setTimeoutFn: sched.setTimeoutFn, clearTimeoutFn: sched.clearTimeoutFn,
        reloadFn: () => { reloads += 1; }, readCustomFlagsFn: () => [],
      },
    });
    heal.write(null, heal.read());
    assert.equal(sched.pending.size, 0);
    assert.equal(reloads, 0);
    heal.dispose();
  }

  // 3. Does NOT reload when GetMendelFlags fails or returns empty across bounded schedule
  {
    const { window, doc } = setupDom(t, coldHtml);
    const sched = createFakeScheduler();
    let calls = 0;
    let reloads = 0;
    const heal = createColdBootHealRuntime({
      studioPrefs: { get: () => ({ uiModules: { coldBootHealer: true } }) },
      env: {
        windowObj: window, documentObj: doc,
        fetchFn: async () => {
          calls += 1;
          if (calls === 1) return { ok: false, status: 503 };
          if (calls === 2) throw new Error('network');
          return { ok: true, json: async () => ({ experimentConfig: { experiments: [] } }) };
        },
        nowFn: () => 500,
        setTimeoutFn: sched.setTimeoutFn, clearTimeoutFn: sched.clearTimeoutFn,
        reloadFn: () => { reloads += 1; }, readCustomFlagsFn: () => [],
      },
    });
    heal.write(null, heal.read());
    while (sched.fireNext()) await flushMicrotasks();
    assert.equal(calls, 4, 'exhausts bounded 4-step probe schedule');
    assert.equal(reloads, 0);
    assert.equal(window.sessionStorage.getItem(COLD_MENDEL_HEALED_KEY), null);
    heal.dispose();
  }

  // 4. Does NOT reload while composer editor has draft text (while container chrome text alone never blocks)
  {
    const { window, doc } = setupDom(t, coldHtml);
    doc.querySelector('[data-testid="agent-input-box"] [contenteditable="true"]').textContent = 'draft message';
    const sched = createFakeScheduler();
    let reloads = 0;
    const heal = createColdBootHealRuntime({
      studioPrefs: { get: () => ({ uiModules: { coldBootHealer: true } }) },
      env: {
        windowObj: window, documentObj: doc, fetchFn: activeResponse, nowFn: () => 500,
        setTimeoutFn: sched.setTimeoutFn, clearTimeoutFn: sched.clearTimeoutFn,
        reloadFn: () => { reloads += 1; }, readCustomFlagsFn: () => [],
      },
    });
    heal.write(null, heal.read());
    sched.fireNext();
    await flushMicrotasks();
    assert.equal(reloads, 0, 'skips reload while composer editor has draft text');
    assert.equal(window.sessionStorage.getItem(COLD_MENDEL_HEALED_KEY), null);
    assert.equal(sched.pending.size, 1, 'schedules next bounded attempt to recheck later');
    heal.dispose();
  }

  // 4b. Blurred ID-only #antigravity.agentSidePanelInputBox draft blocks reload
  {
    const idOnlyHtml = `<!doctype html><html><body>
      <div id="root"></div>
      <div data-testid="sidebar-navigation-items"><a data-testid="new-conversation-button">New</a></div>
      <div id="antigravity.agentSidePanelInputBox"><div data-lexical-editor="true">unsent side-panel draft</div></div>
      <button id="other-focus" type="button">Other</button>
    </body></html>`;
    const { window, doc } = setupDom(t, idOnlyHtml);
    doc.getElementById('other-focus').focus();
    const sched = createFakeScheduler();
    let reloads = 0;
    const heal = createColdBootHealRuntime({
      studioPrefs: { get: () => ({ uiModules: { coldBootHealer: true } }) },
      env: {
        windowObj: window, documentObj: doc, fetchFn: activeResponse, nowFn: () => 500,
        setTimeoutFn: sched.setTimeoutFn, clearTimeoutFn: sched.clearTimeoutFn,
        reloadFn: () => { reloads += 1; }, readCustomFlagsFn: () => [],
      },
    });
    heal.write(null, heal.read());
    sched.fireNext();
    await flushMicrotasks();
    assert.equal(reloads, 0, 'blurred #antigravity.agentSidePanelInputBox draft blocks reload');
    heal.dispose();
  }

  // 4c. Second pane composer draft blocks reload even when first pane is empty and blurred
  {
    const multiPaneHtml = `<!doctype html><html><body>
      <div id="root"></div>
      <div data-testid="sidebar-navigation-items"><a data-testid="new-conversation-button">New</a></div>
      <div data-testid="agent-input-box"><span>Pane 1 chrome</span><div contenteditable="true"></div></div>
      <div data-testid="agent-input-box"><span>Pane 2 chrome</span><div contenteditable="true">second pane draft</div></div>
    </body></html>`;
    const { window, doc } = setupDom(t, multiPaneHtml);
    const sched = createFakeScheduler();
    let reloads = 0;
    const heal = createColdBootHealRuntime({
      studioPrefs: { get: () => ({ uiModules: { coldBootHealer: true } }) },
      env: {
        windowObj: window, documentObj: doc, fetchFn: activeResponse, nowFn: () => 500,
        setTimeoutFn: sched.setTimeoutFn, clearTimeoutFn: sched.clearTimeoutFn,
        reloadFn: () => { reloads += 1; }, readCustomFlagsFn: () => [],
      },
    });
    heal.write(null, heal.read());
    sched.fireNext();
    await flushMicrotasks();
    assert.equal(reloads, 0, 'second pane composer draft blocks reload');
    heal.dispose();
  }

  // 4d. Open capsule picker popover inside Shadow DOM blocks reload
  {
    const { window, doc } = setupDom(t, coldHtml);
    const host = doc.createElement('span');
    host.id = 'agy-capsule-picker-host';
    host.setAttribute('data-agy-capsule-host', '1');
    const shadow = host.attachShadow({ mode: 'open' });
    const fakePanel = doc.createElement('div');
    shadow.appendChild(fakePanel);
    let popoverOpen = true;
    shadow.querySelector = (sel) => (sel === ':popover-open' && popoverOpen ? fakePanel : null);
    doc.body.appendChild(host);
    const sched = createFakeScheduler();
    let reloads = 0;
    const heal = createColdBootHealRuntime({
      studioPrefs: { get: () => ({ uiModules: { coldBootHealer: true } }) },
      env: {
        windowObj: window, documentObj: doc, fetchFn: activeResponse, nowFn: () => 500,
        setTimeoutFn: sched.setTimeoutFn, clearTimeoutFn: sched.clearTimeoutFn,
        reloadFn: () => { reloads += 1; }, readCustomFlagsFn: () => [],
      },
    });
    heal.write(null, heal.read());
    sched.fireNext();
    await flushMicrotasks();
    assert.equal(reloads, 0, 'open capsule popover in Shadow DOM blocks reload');
    popoverOpen = false;
    sched.fireNext();
    await flushMicrotasks();
    assert.equal(reloads, 1, 'reloads once capsule popover closes');
    heal.dispose();
  }

  // 5. Does NOT reload when automations-button appears before probe fires
  {
    const { window, doc } = setupDom(t, coldHtml);
    const sched = createFakeScheduler();
    let fetchCalls = 0;
    let reloads = 0;
    const heal = createColdBootHealRuntime({
      studioPrefs: { get: () => ({ uiModules: { coldBootHealer: true } }) },
      env: {
        windowObj: window, documentObj: doc,
        fetchFn: async () => { fetchCalls += 1; return activeResponse(); },
        nowFn: () => 500,
        setTimeoutFn: sched.setTimeoutFn, clearTimeoutFn: sched.clearTimeoutFn,
        reloadFn: () => { reloads += 1; }, readCustomFlagsFn: () => [],
      },
    });
    heal.write(null, heal.read());
    assert.equal(sched.pending.size, 1);
    const autoBtn = doc.createElement('button');
    autoBtn.setAttribute('data-testid', 'automations-button');
    doc.querySelector('[data-testid="sidebar-navigation-items"]').appendChild(autoBtn);
    heal.write(null, heal.read());
    assert.equal(sched.pending.size, 0, 'cancels timer once automations-button appears');
    assert.equal(fetchCalls, 0);
    assert.equal(reloads, 0);
    heal.dispose();
  }

  // 6. Does NOT reload when coldBootHealer is disabled in prefs
  {
    const { window, doc } = setupDom(t, coldHtml);
    const sched = createFakeScheduler();
    let reloads = 0;
    const heal = createColdBootHealRuntime({
      studioPrefs: { get: () => ({ uiModules: { coldBootHealer: false } }) },
      env: {
        windowObj: window, documentObj: doc, fetchFn: activeResponse, nowFn: () => 500,
        setTimeoutFn: sched.setTimeoutFn, clearTimeoutFn: sched.clearTimeoutFn,
        reloadFn: () => { reloads += 1; }, readCustomFlagsFn: () => [],
      },
    });
    heal.write(null, heal.read());
    assert.equal(sched.pending.size, 0);
    assert.equal(reloads, 0);
    heal.dispose();
  }

  // 7. Default fiber reader: returns null (no schedule) when FeatureManager absent, schedules when customFlags is []
  {
    const { window, doc } = setupDom(t, coldHtml);
    const sched = createFakeScheduler();
    const heal = createColdBootHealRuntime({
      studioPrefs: { get: () => ({ uiModules: { coldBootHealer: true } }) },
      env: {
        windowObj: window, documentObj: doc, fetchFn: activeResponse, nowFn: () => 500,
        setTimeoutFn: sched.setTimeoutFn, clearTimeoutFn: sched.clearTimeoutFn, reloadFn: () => {},
      },
    });
    heal.write(null, heal.read());
    assert.equal(sched.pending.size, 0, 'does not treat missing FeatureManager context as confirmed-empty');

    const rootEl = doc.getElementById('root');
    rootEl.__reactFiber$test = { child: { memoizedProps: { value: { runtimeEnvironment: { customFlags: [] } } } } };
    heal.write(null, heal.read());
    assert.equal(sched.pending.size, 1, 'schedules probe when fiber FeatureManager customFlags is []');
    heal.dispose();
  }
});

test('syncModelPicker supports onAfterRefresh, externalLockedReason, and transient null-read tolerance', async (t) => {
  const { window, doc } = setupDom(t, `<!doctype html><html data-ag-ux-lang="en"><body>
    <div id="footer"><button data-testid="model-selector-trigger" type="button">Model</button></div>
    <div id="root"></div>
  </body></html>`);
  const origMatches = window.HTMLElement.prototype.matches;
  window.HTMLElement.prototype.matches = function matches(sel) {
    if (sel === ':popover-open') return false;
    return origMatches.call(this, sel);
  };
  withDomGlobals(t, { document: doc, innerWidth: 1280, innerHeight: 800, HTMLElement: window.HTMLElement });

  const footer = doc.getElementById('footer');
  const root = doc.getElementById('root');
  const trigger = footer.querySelector('button[data-testid="model-selector-trigger"]');
  const optA = { value: 1, modelId: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' };
  const optB = { value: 2, modelId: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' };
  const chosen = [];
  const selector = {
    modelOptions: [optA, optB],
    selectedModel: optA,
    setSelectedModel(opt) {
      chosen.push(opt);
      selector.selectedModel = opt;
    },
  };
  const fiber = {
    memoizedProps: { placement: 'footer', conversationId: 'rc~host~123', value: selector },
    return: null,
  };
  trigger.__reactFiber$test = fiber;

  const afterRefreshCalls = [];
  const hooks = {
    onAfterRefresh: () => {
      const btn = root.querySelector('button[data-el="modelPicker"]');
      afterRefreshCalls.push(btn?.dataset?.label || '');
    },
    externalLockedReason: 'Synced remote chat — model locked',
  };
  const findFooterLeft = () => footer;

  syncModelPicker(root, footer, { modelEffortPicker: true }, { modelEffortPicker: 'Model' }, findFooterLeft, undefined, hooks);
  assert.ok(root._modelPicker, 'picker mounted');
  assert.deepEqual(afterRefreshCalls, ['Gemini 4 Hydrogen (High)']);

  // External lock disables the picker capsule directly without opening a status error
  const pickerBtn = root.querySelector('button[data-el="modelPicker"]');
  assert.ok(pickerBtn);
  assert.equal(pickerBtn.dataset.locked, '1');
  assert.equal(pickerBtn.getAttribute('aria-disabled'), 'true');
  assert.equal(pickerBtn.title, 'Synced remote chat — model locked');
  assert.equal(pickerBtn.popoverTargetElement, null);

  // Clicking another option must be intercepted by externalLockedReason
  const carbonRow = root.querySelector('button.dk-model-row[data-label="Gemini 4 Carbon (High)"]');
  assert.ok(carbonRow);
  carbonRow.click();
  await flushMicrotasks();
  assert.equal(chosen.length, 0, 'externalLockedReason blocks setSelectedModel');

  // Transient single null read must NOT dispose an already-mounted connected trigger
  const savedSelected = selector.selectedModel;
  selector.selectedModel = null;
  syncModelPicker(root, footer, { modelEffortPicker: true }, { modelEffortPicker: 'Model' }, findFooterLeft, undefined, hooks);
  assert.ok(root._modelPicker, 'first transient null read skips frame without disposing');
  assert.equal(root._modelPicker._emptyReads, 1);

  // Valid read resets _emptyReads counter and triggers onAfterRefresh synchronously on label change
  selector.selectedModel = optB;
  syncModelPicker(root, footer, { modelEffortPicker: true }, { modelEffortPicker: 'Model' }, findFooterLeft, undefined, {
    ...hooks,
    externalLockedReason: '',
  });
  assert.ok(root._modelPicker);
  assert.equal(root._modelPicker._emptyReads, 0);
  assert.deepEqual(afterRefreshCalls, ['Gemini 4 Hydrogen (High)', 'Gemini 4 Carbon (High)']);
  assert.equal(pickerBtn.dataset.locked, undefined);
  assert.equal(pickerBtn.getAttribute('aria-disabled'), null);
  assert.notEqual(pickerBtn.popoverTargetElement, null);

  // Two consecutive null reads DO dispose
  selector.selectedModel = null;
  syncModelPicker(root, footer, { modelEffortPicker: true }, { modelEffortPicker: 'Model' }, findFooterLeft, undefined, hooks);
  assert.ok(root._modelPicker, '1st empty read after reset still keeps picker');
  syncModelPicker(root, footer, { modelEffortPicker: true }, { modelEffortPicker: 'Model' }, findFooterLeft, undefined, hooks);
  assert.equal(root._modelPicker, undefined, '2nd consecutive empty read disposes picker');

  selector.selectedModel = savedSelected;
});
