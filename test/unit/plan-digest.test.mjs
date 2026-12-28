import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JSDOM } from 'jsdom';

import {
  DEFAULT_PLAN_DIGEST_MODEL,
  PLAN_DIGEST_PROMPT_VERSION,
  getPlanDigest,
} from '../../core/daemon/services/plan-digest-service.mjs';
import {
  buildThinkingConfig,
  getPublicProjectSuggestionsConfig,
  loadProjectSuggestionsConfig,
  sanitizeGeminiErrorDetail,
  saveProjectSuggestionsConfig,
  testProjectSuggestionsConfig,
} from '../../core/daemon/services/project-suggestions.mjs';
import { STATE_REGISTRY } from '../../core/daemon/services/state-gc.mjs';
import { RPC_CONTRACT } from '../../studio/shared/rpc-contract.mjs';
import { buildPlanDigestCacheKey, shouldAutoDigestToZh } from '../../studio/shared/plan-mode-parse.mjs';
import { createPlanModeMarkersRuntime } from '../../desktop/modules/plan-mode-markers.mjs';
import { UI_AGY_CAPSULE_PICKER_HOST, UI_AGY_PLAN_PREVIEW_POPOVER } from '../../desktop/core/dom.mjs';
import { renderL2Chat } from '../../desktop/modules/settings/views-chat.mjs';
import { bindSettingsRootEvents, clearSensitiveSettingsDrafts, restoreGeminiApiKey } from '../../desktop/modules/settings/events.mjs';

function makeTmpDir(prefix = 'agy-plan-digest-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeExitStep(plan, id = 'call-exit-1', stepIndex = 4) {
  return {
    type: 132,
    status: 3,
    stepIndex,
    step: { case: 'generic', value: { args: { plan } } },
    metadata: { toolCall: { id, name: 'exit_plan_mode' }, generatorModel: 1427 },
  };
}

test('project-suggestions supports gemini-4 thinkingConfig, planDigestModel round-trip, and secret-safe error redaction across truncation boundaries', async () => {
  assert.deepEqual(buildThinkingConfig('gemini-4-hydrogen'), { thinkingLevel: 'LOW' });
  assert.deepEqual(buildThinkingConfig('gemini-4-helium'), { thinkingLevel: 'LOW' });
  assert.deepEqual(buildThinkingConfig('gemini-3.8-flash'), { thinkingLevel: 'LOW' });

  // P1 #1 regression: secret spanning the 200-char truncation boundary is redacted BEFORE slicing
  const boundaryKey = 'AIzaBoundarySecretKey987654321';
  const paddedMsg = `${'x'.repeat(190)} invalid key ${boundaryKey} rejected`;
  const redacted = sanitizeGeminiErrorDetail(paddedMsg, boundaryKey, 200);
  assert.equal(redacted.includes('AIza'), false);
  assert.equal(redacted.includes('Boundary'), false);

  const tmp = makeTmpDir();
  try {
    const configFile = path.join(tmp, 'project-suggestions-config.json');
    const defCfg = loadProjectSuggestionsConfig({ configFile, env: {} });
    assert.equal(defCfg.planDigestModel, 'gemini-4-hydrogen');
    assert.equal(defCfg.model, 'gemini-3.8-flash');

    const saved = saveProjectSuggestionsConfig(
      { apiKey: boundaryKey, planDigestModel: 'gemini-4-helium' },
      { configFile, env: {} }
    );
    assert.equal(saved.ok, true);
    assert.equal(saved.hasApiKey, true);
    assert.equal(saved.planDigestModel, 'gemini-4-helium');
    assert.equal(saved.model, 'gemini-3.8-flash');
    assert.equal(JSON.stringify(saved).includes(boundaryKey), false);

    const pub = getPublicProjectSuggestionsConfig({ configFile, env: {} });
    assert.equal(pub.planDigestModel, 'gemini-4-helium');
    assert.equal(pub.apiKeySource, 'config');

    // testProjectSuggestionsConfig redacts echoed API key in HTTP error and network error
    const httpErr = await testProjectSuggestionsConfig(
      { apiKey: boundaryKey, model: 'gemini-4-hydrogen' },
      {
        configFile,
        env: {},
        fetchImpl: async () => ({ ok: false, status: 400, text: async () => paddedMsg }),
      }
    );
    assert.equal(httpErr.ok, false);
    assert.equal(httpErr.detail.includes('AIza'), false);
    assert.equal(httpErr.detail.includes('Boundary'), false);

    const netErr = await testProjectSuggestionsConfig(
      { apiKey: boundaryKey, model: 'gemini-4-hydrogen' },
      {
        configFile,
        env: {},
        fetchImpl: async () => { throw new Error(`connect failed with ${boundaryKey}`); },
      }
    );
    assert.equal(netErr.ok, false);
    assert.equal(netErr.detail.includes('AIza'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('plan-digest-service returns unconfigured without API key, caches on disk, deduplicates in-flight, and never leaks key', async () => {
  const tmp = makeTmpDir();
  try {
    const configFile = path.join(tmp, 'config.json');
    const cacheDir = path.join(tmp, 'cache');

    const unconf = await getPlanDigest(
      { text: '# Plan\nImplement feature X in `desktop/modules/foo.mjs`.', kind: 'exit' },
      { configFile, cacheDir, env: {} }
    );
    assert.equal(unconf.ok, true);
    assert.equal(unconf.status, 'unconfigured');
    assert.equal(unconf.model, DEFAULT_PLAN_DIGEST_MODEL);

    const secretKey = 'AIzaSecretKey999900001111';
    saveProjectSuggestionsConfig({ apiKey: secretKey }, { configFile, env: {} });
    let fetchCalls = 0;
    let lastReq = null;
    const mockFetch = async (url, init) => {
      fetchCalls += 1;
      lastReq = { url, headers: init.headers, body: JSON.parse(init.body) };
      await new Promise((r) => setTimeout(r, 15));
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { thought: true, text: 'internal thought' },
                    { text: '### 目标\n- 实现 `foo.mjs` 功能\n### 验证与红线\n- 运行 `npm test`' },
                  ],
                },
              },
            ],
          }),
      };
    };

    const samplePlan = '# Implementation Plan\nEdit `desktop/modules/foo.mjs` and verify with `npm test`.';
    const [r1, r2] = await Promise.all([
      getPlanDigest({ text: samplePlan, kind: 'exit' }, { configFile, cacheDir, env: {}, fetchImpl: mockFetch }),
      getPlanDigest({ text: samplePlan, kind: 'exit' }, { configFile, cacheDir, env: {}, fetchImpl: mockFetch }),
    ]);
    assert.equal(PLAN_DIGEST_PROMPT_VERSION, 2);
    assert.equal(fetchCalls, 1);
    assert.equal(r1.ok, true);
    assert.equal(r1.status, 'ok');
    assert.equal(r1.fromCache, false);
    assert.equal(r2.digest, r1.digest);
    assert.ok(lastReq.url.includes('/v1beta/models/gemini-4-hydrogen:generateContent'));
    assert.equal(lastReq.headers['x-goog-api-key'], secretKey);
    assert.deepEqual(lastReq.body.generationConfig.thinkingConfig, { thinkingLevel: 'LOW' });
    assert.ok(lastReq.body.generationConfig.maxOutputTokens >= 4096);
    const exitSysPrompt = lastReq.body.systemInstruction?.parts?.[0]?.text || '';
    assert.ok(exitSysPrompt.includes('## 目标'));
    assert.ok(exitSysPrompt.includes('## 执行步骤'));
    assert.ok(exitSysPrompt.includes('> **红线'));
    assert.equal(r1.digest.includes('internal thought'), false);

    const r3 = await getPlanDigest({ text: samplePlan, kind: 'exit' }, { configFile, cacheDir, env: {}, fetchImpl: mockFetch });
    assert.equal(fetchCalls, 1);
    assert.equal(r3.fromCache, true);
    assert.equal(r3.digest, r1.digest);

    const r4 = await getPlanDigest({ text: samplePlan, kind: 'exit', force: true }, { configFile, cacheDir, env: {}, fetchImpl: mockFetch });
    assert.equal(fetchCalls, 2);
    assert.equal(r4.fromCache, false);

    let enterSysPrompt = '';
    const errRes = await getPlanDigest(
      { text: 'Another hand-back report with failure details.', kind: 'enter', force: true },
      {
        configFile,
        cacheDir,
        env: {},
        fetchImpl: async (_url, init) => {
          enterSysPrompt = JSON.parse(init.body).systemInstruction?.parts?.[0]?.text || '';
          return {
            ok: false,
            status: 403,
            text: async () => JSON.stringify({ error: { message: `${'z'.repeat(210)} ${secretKey} rejected` } }),
          };
        },
      }
    );
    assert.ok(enterSysPrompt.includes('## 交回原因'));
    assert.ok(enterSysPrompt.includes('> **待决策'));
    assert.equal(errRes.ok, false);
    assert.equal(errRes.status, 'error');
    assert.equal(errRes.error, 'http_403');
    assert.equal(errRes.detail.includes('AIza'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('shouldAutoDigestToZh and buildPlanDigestCacheKey prevent cross-conversation collisions when callId is missing', () => {
  assert.equal(shouldAutoDigestToZh('短中文'), false);
  assert.equal(shouldAutoDigestToZh('这是一段比较短的中文交接说明，不需要再次精简。'), false);
  assert.equal(shouldAutoDigestToZh('# Plan\nUpdate `desktop/modules/plan-mode-markers.mjs` to add auto digest.'), true);
  assert.equal(shouldAutoDigestToZh('这是一段很长的中文规划文档。'.repeat(25)), true);

  // P1 #3 regression: identical length & kind but different plan content produce distinct cache keys
  const planA = '# Plan Alpha\nEdit `desktop/modules/alpha.mjs` and run tests.';
  const planB = '# Plan Bravo\nEdit `desktop/modules/bravo.mjs` and run tests.';
  assert.equal(planA.length, planB.length);
  assert.notEqual(buildPlanDigestCacheKey('exit', planA), buildPlanDigestCacheKey('exit', planB));
});

test('STATE_REGISTRY and RPC_CONTRACT register plan-digest-cache and studio.planDigest.get', () => {
  assert.ok(STATE_REGISTRY.some((entry) => entry.name === 'plan-digest-cache'));
  assert.ok(Object.hasOwn(RPC_CONTRACT, 'studio.planDigest.get'));
});

test('plan-mode-markers auto-triggers digest in ZH, refreshes reopened popover after in-flight settle, and avoids cross-conversation cache leak', async () => {
  const dom = new JSDOM(
    `<!doctype html><html data-ag-ux-lang="zh"><body>
      <div data-testid="autoscroll-viewport">
        <div data-step-rows="true">
          <div class="relative" id="tg-wrap">
            <button data-testid="tool-group-collapsible" aria-expanded="false">已探索</button>
          </div>
        </div>
      </div>
      <div id="antigravity.agentSidePanelInputBox">
        <div class="agy-composer-footer">
          <div id="left-group"><div id="agy-capsule-picker-host"></div></div>
          <div></div>
        </div>
      </div>
    </body></html>`,
    { url: 'http://127.0.0.1:4324/c/conv-a' }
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

  let resolveDeferred = null;
  let calls = 0;
  dom.window.__agProjectCall = (action, payload) => {
    assert.equal(action, 'studio.planDigest.get');
    calls += 1;
    if (payload.text.includes('Alpha')) {
      return new Promise((resolve) => {
        resolveDeferred = () => resolve({ ok: true, status: 'ok', fromCache: false, model: 'gemini-4-hydrogen', digest: '### 目标\n- 精简中文 Alpha' });
      });
    }
    return Promise.resolve({ ok: true, status: 'ok', fromCache: false, model: 'gemini-4-hydrogen', digest: '### 目标\n- 精简中文 Bravo' });
  };

  try {
    const vp = dom.window.document.querySelector('[data-testid="autoscroll-viewport"]');
    const btn = dom.window.document.querySelector('button[data-testid="tool-group-collapsible"]');
    // Equal-length plans with EMPTY callId to test P1 #3
    const planA = '# Plan Alpha\nEdit `desktop/modules/alpha.mjs` and run tests.';
    const planB = '# Plan Bravo\nEdit `desktop/modules/bravo.mjs` and run tests.';
    const stepA = makeExitStep(planA, '', 4);
    btn.__reactFiber$test = { memoizedProps: { steps: [stepA] }, return: null };
    vp.__reactFiber$test = { memoizedProps: { trajectorySlice: { conversationId: 'conv-a', isAtTail: true, stepsInSlice: [stepA] } }, return: null };

    const host = dom.window.document.getElementById(UI_AGY_CAPSULE_PICKER_HOST);
    const shadow = host.attachShadow({ mode: 'open' });
    const pickerBtn = dom.window.document.createElement('button');
    pickerBtn.className = 'dk-pill';
    pickerBtn.setAttribute('data-el', 'modelPicker');
    pickerBtn.setAttribute('data-is-orch', '1');
    const textWrap = dom.window.document.createElement('span');
    textWrap.className = 'dk-mp-text';
    const nameEl = dom.window.document.createElement('span');
    nameEl.className = 'dk-mp-name';
    nameEl.textContent = 'Orchestrator';
    textWrap.appendChild(nameEl);
    pickerBtn.appendChild(textWrap);
    shadow.appendChild(pickerBtn);

    const cancelBtn = dom.window.document.createElement('button');
    cancelBtn.setAttribute('data-testid', 'input-cancel-button');
    cancelBtn.getBoundingClientRect = () => ({ width: 24, height: 24, top: 10, left: 10, right: 34, bottom: 34 });
    Object.defineProperty(cancelBtn, 'offsetParent', { configurable: true, get: () => dom.window.document.body });
    dom.window.document.querySelector('.agy-composer-footer').appendChild(cancelBtn);

    const rt = createPlanModeMarkersRuntime({ studioPrefs: { get: () => ({ showPlanModeMarkers: true }) } });
    rt.sync();

    // P2 #1 regression: open popover -> loading -> close -> reopen while still loading -> resolve -> reopened popover updates!
    const phaseEl = pickerBtn.querySelector('.agy-mp-phase');
    assert.ok(phaseEl);
    phaseEl.click();
    assert.ok(dom.window.document.getElementById(UI_AGY_PLAN_PREVIEW_POPOVER));
    assert.equal(calls, 1);
    phaseEl.click(); // close
    assert.equal(dom.window.document.getElementById(UI_AGY_PLAN_PREVIEW_POPOVER), null);
    phaseEl.click(); // reopen while still in flight
    const reopenedPop = dom.window.document.getElementById(UI_AGY_PLAN_PREVIEW_POPOVER);
    assert.ok(reopenedPop);
    assert.equal(calls, 1);
    assert.ok(reopenedPop.textContent.includes('Hydrogen'));

    resolveDeferred();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(dom.window.document.getElementById(UI_AGY_PLAN_PREVIEW_POPOVER).textContent.includes('精简中文 Alpha'));

    // Toggle to 原文 and back
    dom.window.document.querySelector(`#${UI_AGY_PLAN_PREVIEW_POPOVER} .agy-pm-mode-tab[data-view="raw"]`).click();
    assert.ok(dom.window.document.getElementById(UI_AGY_PLAN_PREVIEW_POPOVER).textContent.includes('Plan Alpha'));
    dom.window.document.querySelector(`#${UI_AGY_PLAN_PREVIEW_POPOVER} .agy-pm-mode-tab[data-view="digest"]`).click();
    assert.ok(dom.window.document.getElementById(UI_AGY_PLAN_PREVIEW_POPOVER).textContent.includes('精简中文 Alpha'));
    assert.equal(calls, 1);

    // P1 #3 regression: switch to conv-b with missing callId & identical length -> must NOT reuse Alpha digest
    dom.reconfigure({ url: 'http://127.0.0.1:4324/c/conv-b' });
    const stepB = makeExitStep(planB, '', 4);
    btn.__reactFiber$test = { memoizedProps: { steps: [stepB] }, return: null };
    vp.__reactFiber$test = { memoizedProps: { trajectorySlice: { conversationId: 'conv-b', isAtTail: true, stepsInSlice: [stepB] } }, return: null };
    rt.sync();

    dom.window.document.querySelector('.agy-pm-item[data-kind="exit"] button.agy-pm-row').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls, 2);
    const drawerBody = dom.window.document.querySelector('.agy-pm-drawer-body');
    assert.ok(drawerBody.textContent.includes('精简中文 Bravo'));
    assert.equal(drawerBody.getAttribute('data-view-mode'), 'digest');
    assert.ok(dom.window.document.querySelector('.agy-pm-drawer-stats').textContent.includes('摘要'));

    rt.dispose();
  } finally {
    Object.assign(globalThis, prev);
    dom.window.close();
  }
});

test('P1 #2 regression: settings Gemini card preserves uncommitted API key & model across Test Connection rerenders, then wipes draft on Save', async () => {
  const dom = new JSDOM('<!doctype html><html data-ag-ux-lang="zh"><body><div id="root"></div></body></html>', {
    url: 'http://127.0.0.1:4324/c/conv-settings',
  });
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

  const savedPayloads = [];
  const testedPayloads = [];
  dom.window.__agProjectCall = async (action, payload) => {
    if (action === 'project.suggestionsConfig.test') {
      testedPayloads.push(payload);
      return { ok: true, model: payload.model, latencyMs: 120 };
    }
    if (action === 'project.suggestionsConfig.save') {
      savedPayloads.push(payload);
      return {
        ok: true,
        hasApiKey: Boolean(payload.apiKey),
        apiKeySource: 'config',
        apiKeyMask: 'AIza••••7890',
        planDigestModel: payload.planDigestModel || 'gemini-4-hydrogen',
        baseUrl: payload.baseUrl || 'https://generativelanguage.googleapis.com',
      };
    }
    return { ok: false };
  };

  try {
    const doc = dom.window.document;
    const root = doc.getElementById('root');
    const state = {
      geminiConfig: { hasApiKey: false, planDigestModel: 'gemini-4-hydrogen', baseUrl: 'https://generativelanguage.googleapis.com' },
      geminiLoading: false,
      geminiBusy: false,
      geminiDraft: null,
      geminiNotice: '',
      geminiNoticeTone: 'ok',
    };
    const L = (zh) => zh;
    const render = () => {
      root.replaceChildren(renderL2Chat({ showPlanModeMarkers: true }, { modules: {} }, { studioPrefs: { get: () => ({}) }, state, L, doc }));
      restoreGeminiApiKey(root, state);
    };
    render();
    const unbind = bindSettingsRootEvents(root, {
      studioPrefs: { get: () => ({ showPlanModeMarkers: true }), patch: () => {} },
      appearance: null,
      state,
      closeDrawer: () => {},
      pushView: () => {},
      popView: () => {},
      selectCategory: () => {},
      openMcpServers: () => {},
      renderActiveHost: () => render(),
      flashToast: () => {},
    });

    // Enter uncommitted key + custom model + baseUrl, then click Test
    root.querySelector('[data-ms-gemini-input="apiKey"]').value = 'AIzaDraftKey1234567890';
    root.querySelector('[data-ms-gemini-input="planDigestModel"]').value = 'gemini-4-helium';
    root.querySelector('[data-ms-gemini-input="baseUrl"]').value = 'https://relay.example.com';

    root.querySelector('[data-ms-action="gemini-test"]').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(testedPayloads.length, 1);
    assert.equal(testedPayloads[0].apiKey, 'AIzaDraftKey1234567890');
    assert.equal(testedPayloads[0].model, 'gemini-4-helium');

    // Draft MUST survive rerender after Test
    assert.equal(root.querySelector('[data-ms-gemini-input="apiKey"]').value, 'AIzaDraftKey1234567890');
    assert.equal(root.querySelector('[data-ms-gemini-input="planDigestModel"]').value, 'gemini-4-helium');
    assert.equal(root.querySelector('[data-ms-gemini-input="baseUrl"]').value, 'https://relay.example.com');

    // Clearing the API key input manually and re-testing to a new Base URL must NOT send stale draft key
    root.querySelector('[data-ms-gemini-input="apiKey"]').value = '';
    root.querySelector('[data-ms-gemini-input="baseUrl"]').value = 'https://other-relay.example.com';
    root.querySelector('[data-ms-action="gemini-test"]').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(testedPayloads.length, 2);
    assert.equal(testedPayloads[1].apiKey, undefined);
    assert.equal(testedPayloads[1].baseUrl, 'https://other-relay.example.com');

    // Re-enter key and Save persists it and wipes transient draft
    root.querySelector('[data-ms-gemini-input="apiKey"]').value = 'AIzaDraftKey1234567890';
    root.querySelector('[data-ms-action="gemini-save"]').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(savedPayloads.length, 1);
    assert.equal(savedPayloads[0].apiKey, 'AIzaDraftKey1234567890');
    assert.equal(savedPayloads[0].planDigestModel, 'gemini-4-helium');
    assert.equal(state.geminiDraft, null);
    assert.equal(root.querySelector('[data-ms-gemini-input="apiKey"]').value, '');

    clearSensitiveSettingsDrafts(state, root);
    unbind?.();
  } finally {
    Object.assign(globalThis, prev);
    dom.window.close();
  }
});
