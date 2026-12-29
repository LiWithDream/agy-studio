import { setTimeout as delay } from 'node:timers/promises';
import { makeTempDir } from '../helpers/tmp.mjs';
import { withDomGlobals } from '../helpers/dom.mjs';
import { JSDOM } from 'jsdom';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { waitFor } from '../helpers/wait.mjs';
import { DEFAULT_STUDIO_PREFS, sanitizeStudioPrefs } from '../../studio/shared/prefs-schema.mjs';
import { createStudioPrefsRuntime } from '../../desktop/modules/studio-prefs.mjs';
import { getHostExecutorSummary, renderL2Chat, renderL2Models } from '../../desktop/modules/settings/views.mjs';
import { createCustomRuntime } from '../../desktop/core/runtime-ctx.mjs';
import { createMetricsQuotaModule } from '../../desktop/modules/metrics-quota.mjs';
import { createOverviewPanelModule } from '../../desktop/modules/overview-panel.mjs';
import { createOverviewQuickBar } from '../../desktop/modules/overview-quick-bar.mjs';
import { resolveAutonomyPillViewModel } from '../../desktop/modules/autonomy/viewmodel.mjs';
import { saveQuotaState, loadQuotaState } from '../../core/daemon/services/opus-gate-service.mjs';
import { collectStudioOverview } from '../../core/daemon/remote/studio-bridge.mjs';
import { renderOverviewPanel as renderRemoteOverviewPanel } from '../../remote/pwa/src/overview-panel.mjs';
import { renderComposerFooterBar } from '../../remote/pwa/src/composer-bar.mjs';

import { loadCustomJsSourceSync, loadCustomJsScriptSync, evalCustomJsInDom } from '../helpers/custom-js.mjs';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const domByWindow = new WeakMap();
function desktop(html, options) { const dom = new JSDOM(html, options); domByWindow.set(dom.window, dom); return { dom, window: dom.window, doc: dom.window.document }; }
const customJsSrc = loadCustomJsSourceSync();
const customJsScript = loadCustomJsScriptSync();
const evalCustomJs = (winOrDom) => evalCustomJsInDom(domByWindow.get(winOrDom) || winOrDom, customJsScript);

function checkFields(actual, expected) { for (const [key, value] of Object.entries(expected)) assert.equal(actual[key], value, key); }

test('[Audit #6 & #15 & R2-#4] early pre-body injection mounts full UI once body attaches; hot-disable stops route metrics callbacks', async () => {
  const runtimeSrc = fs.readFileSync(path.join(REPO, 'core', 'runtime.js'), 'utf8');
  const { prepareRuntimeTemplate } = await import('../../core/daemon/prefs-bundle.mjs');
  const runRuntime = (win, bootOverrides = {}) => {
    const payload = {
      version: 'anti-claude-test', platform: 'darwin', enabled: true, config: { selectors: { inputBoxId: 'custom.composerBox' } },
      modules: { i18n: false, metrics: true, customCss: true, customJs: true }, themeVars: {}, darkThemeVars: {}, cssText: '/* base */',
      customCss: '/* === BEGIN AGY-STUDIO-CSS === */\n:root { --ag-studio-css-ready: 1; }\n/* === END AGY-STUDIO-CSS === */', dict: {}, ...bootOverrides
    };
    const script = prepareRuntimeTemplate(runtimeSrc, customJsSrc).replace('__AG_BOOT_PAYLOAD__', () => JSON.stringify(payload));
    return win.eval(script);
  };
  const dom = new JSDOM('<!doctype html><html><head></head></html>', { runScripts: 'outside-only', url: 'http://127.0.0.1/c/11111111-2222-3333-4444-555555555555', pretendToBeVisual: true });
  const { window } = dom; window.__APP_CONFIG__ = { productName: 'antigravity' }; window.document.body.remove();
  assert.equal(window.document.body, null); const metricsRequests = []; window.__agRequestMetrics = cid => metricsRequests.push(cid);
  try {
    runRuntime(window);
    assert.ok(window.document.getElementById('ag-custom-fonts'), 'styles mounted in head before body exists');
    assert.equal(window.__ag_custom_js_mounted, false); const body = window.document.createElement('body');
    body.innerHTML = ` <aside class="bg-sidebar"><button data-testid="automations-button">Automations</button></aside> <section> <div data-testid="agent-response"> <ul class="contains-task-list">
      <li class="task-list-item"><div class="bg-primary"></div>Step 1</li> <li class="task-list-item"><div></div>Step 2</li> </ul> </div> <div id="custom.composerBox">
      <div class="agy-composer-footer"><div><span>Model</span></div><div><button data-testid="send-button"></button></div></div> </div> </section> `;
    window.document.documentElement.appendChild(body); await delay(20);
    assert.equal(window.__ag_custom_js_mounted, true, 'custom.js mounted automatically once body appeared');
    assert.equal(window.document.querySelector('.ag-claude-todo-card'), null, 'TodoWrite card is retired and checklists remain native');
    assert.ok(window.document.getElementById('ag-claude-projects-nav-btn'), 'Projects nav entry mounted after pre-body injection');
    assert.ok(window.document.getElementById('ag-live-metrics-pill'), 'metrics pill honored boot.config.selectors.inputBoxId');
    const countBeforeDisable = metricsRequests.length; assert.ok(countBeforeDisable >= 1); runRuntime(window, { enabled: false });
    assert.equal(window.document.getElementById('ag-live-metrics-pill'), null, 'metrics pill removed on disable');
    window.history.pushState({}, '', '/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'); await delay(180);
    assert.equal(metricsRequests.length, countBeforeDisable, 'no metrics requests fired after hot-disable');
    assert.equal(window.document.getElementById('ag-live-metrics-pill'), null, 'no metrics DOM node re-inserted after hot-disable');
  } finally { window.close(); }
});

test('[Code Fold & Sticky Header] collapses native code blocks over 40 lines, remembers expand across remount, and leaves short blocks untouched', async () => {
  const makeCodeBlockHtml = (lang, lines, prefix) => {
    const rows = Array.from({ length: lines }, (_, i) => `<div class="code-line" data-line-number="${i + 1}"><span>${prefix} line ${i + 1}</span></div>`).join('');
    return (`<div class="relative whitespace-pre-wrap word-break-all my-2 rounded-xl bg-muted border">` +
    `<div class="min-h-7 relative box-border flex flex-row items-center justify-between rounded-t border-b border-border px-2 py-0.5">` +
    `<div class="font-sans text-base text-muted-foreground">${lang}</div>` +
    `<div class="flex flex-row items-center gap-2 justify-end"><button type="button" aria-label="Copy code"></button></div>` +
    `</div>` +
    `<div class="p-3"><div class="code-block w-full text-sm cursor-text" dir="ltr"><div class="flex flex-col w-full">${rows}</div></div></div>` +
    `</div>`);
  };
  const longHtml = makeCodeBlockHtml('js', 60, 'const alpha ='); const shortHtml = makeCodeBlockHtml('js', 5, 'const beta =');
  const dom = new JSDOM(`<!doctype html><html><body><div id="root"><div data-testid="planner-response-text" id="resp">${longHtml}${shortHtml}</div></div></body></html>`, { url: 'https://127.0.0.1:62683/c/c-code', pretendToBeVisual: true, runScripts: 'outside-only' });
  const { window } = dom; const doc = window.document; window.ctx = { modules: { i18n: false, claudeUxCodeFold: true }, onCleanup: () => {} };
  evalCustomJs(dom);
  try {
    await delay(30); const resp = doc.getElementById('resp'); const longWrap = resp.children[0]; const shortWrap = resp.children[1];
    assert.equal(longWrap.getAttribute('data-ag-code-wrap'), 'true'); assert.equal(longWrap.getAttribute('data-ag-code-long'), 'true');
    assert.equal(longWrap.getAttribute('data-ag-code-collapsed'), 'true');
    assert.ok(longWrap.querySelector('.ag-code-fold-toggle'), 'header fold toggle button mounted');
    const bar = longWrap.querySelector('.ag-code-fold-bar');
    assert.ok(bar && /60/.test(bar.textContent), 'bottom expand bar displays total line count (60)');
    assert.equal(shortWrap.getAttribute('data-ag-code-wrap'), 'true'); assert.equal(shortWrap.hasAttribute('data-ag-code-long'), false);
    assert.equal(shortWrap.querySelector('.ag-code-fold-toggle'), null); assert.equal(shortWrap.querySelector('.ag-code-fold-bar'), null);
    bar.click(); assert.equal(longWrap.getAttribute('data-ag-code-collapsed'), 'false'); assert.equal(bar.textContent, 'Collapse code');
    longWrap.remove(); resp.insertAdjacentHTML('afterbegin', longHtml); await delay(180); const remountedWrap = resp.children[0];
    assert.equal(remountedWrap.getAttribute('data-ag-code-collapsed'), 'false', 'remount preserves user expanded state');
    remountedWrap.querySelector('.ag-code-fold-toggle').click(); assert.equal(remountedWrap.getAttribute('data-ag-code-collapsed'), 'true');
  } finally { window.close(); }
});

test('[Native Pass-through · sidebar] Coordinators, Pinned and Conversations stay visible with legacy preferences', () => {
  const { window, doc } = desktop(`<!doctype html><html><body> <div class="bg-sidebar"> <div data-testid="conversation-list-sidebar"> <div class="w-full relative" style="height: 400px;">
    <div data-index="0" style="position: sticky; top: 0px;"><div data-testid="section-header" data-title="Coordinators"><div data-testid="coordinator-section-header">协调者</div></div></div>
    <div data-index="1" style="position: absolute; transform: translateY(24px);"><div data-testid="conversation-row-sidebar"><a href="/c/c-coord-1"></a></div></div>
    <div data-index="2" style="position: absolute; transform: translateY(69px);"><div data-testid="section-header" data-title="Pinned"><div data-testid="pinned-section-header">置顶对话</div></div></div>
    <div data-index="3" style="position: absolute; transform: translateY(93px);"><div data-testid="conversation-row-sidebar" data-pinned="true"><a href="/c/c-pin-1"></a></div></div>
    <div data-index="4" style="position: absolute; transform: translateY(138px);"><div data-testid="section-header" data-title="Conversations">对话</div></div>
    <div data-index="5" style="position: absolute; transform: translateY(162px);"><div data-testid="conversation-row-sidebar"><a href="/c/c-plain-1"></a></div></div> </div> </div> </div>
    </body></html>`, { url: 'http://127.0.0.1/', pretendToBeVisual: true, runScripts: 'outside-only' });
  window.ctx = { modules: { i18n: true, claudeUxHideSidebarProjects: true }, onCleanup: () => {} }; evalCustomJs(window);
  try {
    assert.equal(doc.querySelectorAll('[data-index]').length, 6);
    assert.equal(doc.querySelector('[data-ag-sb-hide-proj], [data-ag-sb-shift-up], [data-ag-sb-unified]'), null);
    assert.equal(doc.querySelector('[data-index="5"]').style.transform, 'translateY(162px)');
  } finally { window.close(); }
});

test('[Audit-2026-11-21 · Pill & Checklists] pill restore preserves streamed suffix without truncation, ordinary checklists stay native', async () => {
  {
    const { window, doc } = desktop(`<!doctype html><html><body><div id="root"> <div data-testid="conversation-view"> <div data-testid="agent-response" id="turn-1"> <ul class="contains-task-list">
      <li><input type="checkbox" checked /> Step A</li> <li>[/] Step B</li> <li><input type="checkbox" /> Step C</li> </ul> </div> <div data-testid="agent-response" id="turn-2">
      <div data-markdown-root><p><code>foo</code> ，开头</p></div> <ul class="contains-task-list" id="ordinary-checked"> <li><input type="checkbox" checked /> Buy milk</li>
      <li><input type="checkbox" checked /> Walk dog</li> </ul> </div> <div id="antigravity.agentSidePanelInputBox"></div> </div> </div></body></html>`, { url: 'https://127.0.0.1:62683/c/c-pill', pretendToBeVisual: true, runScripts: 'outside-only' });
    window.ctx = { modules: { i18n: false }, onCleanup: () => {} }; evalCustomJs(window);
    try {
      const ordinaryUl = doc.getElementById('ordinary-checked');
      assert.equal(ordinaryUl.hasAttribute('data-ag-todo-merged'), false, 'ordinary checklist stays native and visible');
      const codeEl = doc.querySelector('code'); const fol = codeEl.nextSibling; assert.equal(fol.nodeValue, '\u2060，开头');
      fol.nodeValue = '\u2060，开头之后流式追加了很长一段重要内容'; window.__agyStudio.dispose();
      assert.equal(fol.nodeValue, ' ，开头之后流式追加了很长一段重要内容', 'dispose restores boundary whitespace/WJ without truncating streamed suffix');
    } finally { window.close(); }
  }
});

test('[Audit-2026-11-21 · Sidebar & Settings Safety] refuses to hide sidebar or lock scroll when Recents fails to mount; settings CSS guard leaves drifted headers visible', () => {
  const { window, doc } = desktop(`<!doctype html><html><body><div id="root"> <div class="bg-sidebar"> <div data-testid="conversation-list-sidebar"> <div class="w-full relative" style="height: 400px;">
    <div data-index="0"><div data-testid="section-header" data-title="Conversations">Conversations</div></div>
    <div data-index="1"><div data-testid="conversation-row-sidebar"><a href="/c/c-1">Chat 1</a></div></div> </div> </div> </div> <div data-testid="settings-sidebar">
    <div class="px-4 mt-2"><h2>Renamed Unknown Section</h2></div> <div class="flex flex-col gap-0.5"><button>Item 1</button></div> </div> </div></body></html>`, { url: 'https://127.0.0.1:62683/c/c-1', pretendToBeVisual: true, runScripts: 'outside-only' });
  const scrollBox = doc.querySelector('[data-testid="conversation-list-sidebar"]'); scrollBox.scrollTop = 120;
  window.ctx = { modules: { i18n: false, claudeUxRecentSection: true }, onCleanup: () => {} }; evalCustomJs(window);
  try {
    assert.equal(doc.querySelector('[data-index="1"]').hasAttribute('data-ag-sb-hide-proj'), false, 'native rows stay visible when Recents cannot mount');
    assert.equal(scrollBox.scrollTop, 120, 'native scroll position is preserved');
    assert.equal(doc.querySelector('[data-testid="settings-sidebar"]').hasAttribute('data-ag-stats-ready'), false, 'drifted settings sidebar does not activate CSS hide shield');
  } finally { window.close(); }
});

test('[claudeUxOverviewPanel] enhances right Overview panel with Google Blue Used-% quotas, model-switch pool reactivity, promoted Artifact & clean teardown', async () => {
  const cid = 'aaaaaaaa-1111-4222-8333-444444444444'; const childCid = 'bbbbbbbb-1111-4222-8333-444444444444';
  const projDir = '/tmp/ov-demo-proj';
  const { window, doc } = desktop(`<!doctype html><html><body><div id="root"> <div class="bg-sidebar"></div> <div id="antigravity.agentSidePanelInputBox"> <div class="flex min-w-0 flex-1 items-center">
    <div><button type="button" data-testid="model-selector-trigger">Gemini 4 Neon High</button></div> </div> </div>
    <div data-testid="overview-panel" class="flex flex-auto w-full min-h-0 flex-col"> <div class="flex shrink-0 flex-col px-1 pt-1 pb-px"><span>Overview</span></div>
    <div class="flex flex-col overflow-y-auto outline-none scrollbar-none w-full flex-grow min-h-0 divide-y divide-border empty:hidden">
    <div class="flex flex-col gap-px px-1 pb-1 empty:hidden">
    <button type="button" data-testid="overview-panel-row-review"><span>Review</span><span data-testid="overview-panel-row-review-detail"></span></button>
    <button type="button" data-testid="overview-panel-row-files"><span>Files</span></button> <button type="button" data-testid="overview-panel-row-terminal"><span>Terminal</span></button>
    <button type="button" data-testid="overview-panel-row-plugins"><span>Plugins</span><div class="ml-auto"></div></button> </div>
    <div class="p-1"><button type="button">Background tasks</button></div>
    <div class="p-1"><span class="agy-hover-label">Artifact</span><button type="button" data-testid="artifact-row">Prototype</button></div> </div> </div> </div></body></html>`, { url: `https://127.0.0.1:62683/c/${cid}`, pretendToBeVisual: true, runScripts: 'outside-only' });
  const future5h = String(Math.floor(Date.now() / 1000) + 3 * 3600); const futureWk = String(Math.floor(Date.now() / 1000) + 5 * 86400);
  doc.getElementById('antigravity.agentSidePanelInputBox').__reactFiber$q = {
    memoizedProps: {
      quotaSvc: {
        userTier: { id: 'pro', name: 'Google AI Pro' },
        retrieveUserQuotaSummary: () => Promise.resolve({
          groups: [
            {
              displayName: 'Gemini Models',
              buckets: [{ window: '5h', remainingFraction: 0.65, resetTime: { seconds: future5h } }, { window: 'weekly', remainingFraction: 0.59, resetTime: { seconds: futureWk } }]
            },
            { displayName: 'Claude & GPT', buckets: [{ window: '5h', remainingFraction: 0.8, resetTime: { seconds: future5h } }] }
          ]
        })
      }
    },
    return: null
  };
  const mockStore = {
    getState: () => ({
      sidebarProjects: { projects: [{ id: 'proj-ov', name: 'DemoProj', folderUris: [pathToFileURL(projDir).href], archived: false }] },
      trajectorySummaries: { summaries: {
        [cid]: { projectId: 'proj-ov', workspaces: [{ workspaceFolderAbsoluteUri: pathToFileURL(projDir).href }] },
        [childCid]: { parentConversationId: cid, title: 'Subagent task', notFullyIdle: true, status: 2 }
      } }
    }),
    subscribe: () => () => {}, dispatch: () => {}
  };
  doc.querySelector('.bg-sidebar').__reactFiber$s = { memoizedProps: { sidebarStore: mockStore }, return: null };
  window.__agProjectCall = async action => {
    if (action === 'studio.overview.get') {
      return {
        ok: true, workspace: { dirPath: projDir, name: 'DemoProj', git: { branch: 'main', added: 12, deleted: 3, changedFiles: 2 } },
        rules: [
          { label: '~/.gemini/AGENTS.md', path: '/tmp/.gemini/AGENTS.md', scope: 'global', bytes: 128 }, { label: 'AGENTS.md', path: `${projDir}/AGENTS.md`, scope: 'project', bytes: 64 },
          { label: 'fast-io/AGENTS.md', path: '/tmp/plugins/fast-io/rules/AGENTS.md', scope: 'plugin', bytes: 32 }
        ],
        skills: { total: 5, userCount: 2, items: [{ name: 'code-review', path: '/tmp/code-review/SKILL.md', source: 'user' }] },
        agents: { total: 1, items: [{ name: 'helper', path: '/tmp/agents/helper.md', source: 'user' }] },
        connectors: [
          { id: 'atlassian', name: 'Atlassian', kind: 'mcp', configPath: '/tmp/mcp_config.json' }, { id: 'gcalendar', name: 'Google Calendar', kind: 'plugin', configPath: '/tmp/plugin.json' }
        ]
      };
    }
    return { ok: true };
  };
  window.ctx = { modules: { i18n: false, claudeUxContextRing: true, claudeUxOverviewPanel: true }, onCleanup: () => {} };
  evalCustomJs(window);
  try {
    window.__agyStudio.renderMetrics({
      cascadeId: cid, hasData: true, inlineHtml: '<span>120 tok/s</span>', tooltipHtml: '<div></div>',
      stats: {
        ctx: 443200, cached: 440000, uncached: 3200, limit: 1000000, limitStr: '1M', remain: 556800, pct: 44, lastCacheRate: 99, sessionCacheRate: 91.5, turns: 30, calls: 161,
        totalThink: 215000, totalResp: 284000, totalOut: 499000, childCount: 1, childCalls: 4,
        children: [{ id: childCid, title: 'Subagent task', agentName: 'research', running: true, killed: false, calls: 4, outTok: 1200 }]
      }
    });
    await delay(40); const panel = doc.querySelector('[data-testid="overview-panel"]'); const sec = doc.getElementById('ag-claude-ov-sections');
    assert.equal(panel.getAttribute('data-ag-ov-enhanced'), '1');
    assert.ok(panel.querySelector('[data-ag-ov-shortcuts="1"] > [data-testid="overview-panel-row-terminal"]'));
    const bar = panel.querySelector('#ag-ov-quick-bar[data-maga-own="1"][data-ag-i18n-ignore="1"]');
    assert.equal(bar.nextElementSibling, sec);
    assert.deepEqual(Array.from(bar.querySelectorAll('.ag-ov-quick-grid > button.ag-ov-quick-btn[type="button"]'), el => el.textContent),
      ['Anchors', 'Memory', 'Terminal', 'Export']);
    assert.ok(doc.querySelector('[data-ag-ov-native-artifact="1"]'), 'native Artifact block promoted to order:1');
    assert.ok(doc.querySelector('[data-ag-ov-native-tail="1"]'), 'native background tasks marked as tail');
    assert.ok(sec && sec.parentElement.lastElementChild === sec, 'custom sections appended safely as last DOM child');
    const txt = sec.textContent || '';
    for (const pattern of [/DemoProj/, /440k/, /3\.2k/, /99%/, /30 turns · 161 calls/, /Google AI Pro/, /35% used/, /41% used/]) assert.match(txt, pattern);
    assert.doesNotMatch(txt, /AGENTS\.md|Memory \/ Rules/);
    assert.equal(sec.querySelector('[data-ov-card="sidechats"]'), null, 'duplicate custom sidechats card removed in favor of native Overview Subagents');
    assert.equal(txt.includes('Atlassian'), false, 'Connectors card starts collapsed by default');
    const quotaBoxes = sec.querySelectorAll('.ag-ov-quota-box');
    assert.equal(quotaBoxes.length, 3, 'promotes both Gemini (5h/weekly) and Claude (5h) into first-class quota boxes');
    const firstQuotaSegs = quotaBoxes[0].querySelectorAll('.ag-ov-seg');
    assert.equal(firstQuotaSegs.length, 20, '20-segment quota bar rendered');
    assert.match(firstQuotaSegs[0].style.background, /var\(--ag-ov-blue/, 'lit quota segments use Google Blue token');
    assert.match(firstQuotaSegs[7].style.background, /var\(--ag-ov-track\)/, 'unused segments beyond 35% (7/20) use track');
    assert.match(quotaBoxes[2].querySelector('.ag-ov-qtitle')?.textContent || '', /^Claude · 5h$/, 'Claude promoted alongside Gemini');
    assert.match(quotaBoxes[2].querySelectorAll('.ag-ov-seg')[0].style.background, /var\(--ag-ov-claude/, 'Claude segments use Claude terracotta accent token');
    assert.ok(sec.querySelector('.ag-ov-time-cursor'), 'elapsed time cursor rendered');
    sec.querySelector('[data-ag-ov-collapse="connectors"]').click();
    assert.match(sec.textContent || '', /Atlassian/, 'clicking Connectors header expands list');
    assert.doesNotMatch(sec.textContent, /AGENTS\.md|Memory \/ Rules/);
    const modelBtn = doc.querySelector('button[data-testid="model-selector-trigger"]'); modelBtn.textContent = 'Claude Sonnet 4.5';
    await delay(120); const boxesAfterSwitch = sec.querySelectorAll('.ag-ov-quota-box');
    const primaryTitleAfterSwitch = boxesAfterSwitch[0]?.querySelector('.ag-ov-qtitle')?.textContent || '';
    assert.match(primaryTitleAfterSwitch, /^Claude · 5h$/, 'primary quota card follows model switch to Claude');
    assert.match(boxesAfterSwitch[0]?.querySelector('.ag-ov-qpct')?.textContent || '', /20% used/);
    assert.match(boxesAfterSwitch[1]?.querySelector('.ag-ov-qtitle')?.textContent || '', /Gemini/, 'Gemini remains promoted as full quota box when Claude is active');
    window.__agyStudio.dispose();
    assert.equal(doc.getElementById('ag-claude-ov-sections'), null, 'teardown removes overview sections cleanly');
    assert.equal(doc.getElementById('ag-ov-quick-bar'), null);
    assert.equal(panel.hasAttribute('data-ag-ov-enhanced'), false, 'teardown removes enhanced marker');
    assert.equal(doc.querySelector('[data-ag-ov-native-artifact]'), null, 'teardown removes artifact marker');
  } finally { window.close(); }
});

test('[Overview anchors & memory] throttles by workspace, renders paired allow/deny anchors, promotes/deletes, and opens memory/global/topic docs', async t => {
  const { window, doc } = desktop('<main><section></section></main>');
  withDomGlobals(t, { window });
  let project = { id: 'a', dirPath: '/old', name: 'Old' };
  const first = Promise.withResolvers();
  const calls = [], documents = [];
  let activeAnchors = [
    { kind: 'dead_end', text: 'Avoid <b>0', allow: 'Use cached bundle', deny: 'Avoid <b>0', when: 'offline', anchorId: 'anc:111111111111' },
    { kind: 'veto', text: 'Keep Pure-DOM', deny: 'Never use innerHTML', allow: '', missingAllowBoundary: true, when: '', anchorId: 'anc:222222222222' },
    { kind: 'quant', text: 'Keep budget <= 12', when: 'build', anchorId: 'anc:333333333333' },
  ];
  let compactionCount = 2;
  let lastReanchor = { checkpointStep: 14, compactionCount: 2, anchorCount: 3 };
  const memoryTopics = [
    { name: 'architecture.md', title: 'Architecture', relPath: '.agents/memory/architecture.md' },
  ];
  window.__agProjectCall = (name, payload) => {
    calls.push({ name, payload });
    if (payload.repoRoot === '/old') return first.promise;
    if (name === 'anchors.status.get') return {
      ok: true, cid: payload.cascadeId, repoRoot: payload.repoRoot,
      activeAnchors, compactionCount, lastReanchor,
      memoryTopics, topics: memoryTopics,
      memory: { indexExists: true, topics: memoryTopics, globalBoundariesExists: true, agentsExists: true },
    };
    if (name === 'studio.guidelines.get') return {
      ok: true, repoRoot: payload.repoRoot, memoryIndexMounted: true,
      memory: { exists: true, indexExists: true, topicCount: memoryTopics.length, topics: memoryTopics },
      globalBoundaries: { exists: true, count: 2, lineCount: 4 },
      rootAgents: { exists: true, lineCount: 20 },
      deterministicLocks: { present: false, lockCount: 0 },
    };
    if (name === 'anchors.session.promote') {
      return { ok: true, cid: payload.cascadeId, target: payload.target, promoted: true, activeAnchors };
    }
    if (name === 'anchors.session.delete') {
      activeAnchors = activeAnchors.filter(item => item.anchorId !== payload.anchorId);
      return { ok: true, cid: payload.cascadeId, removed: true, activeAnchors };
    }
    return { ok: false, error: 'unexpected_rpc' };
  };
  const bar = createOverviewQuickBar({ L: (zh, en) => en }, {
    getActiveCascadeId: () => 'chat',
    resolveActiveOverviewWorkspace: () => ({ project, dirPath: project.dirPath }),
    openProjectDocModal: (...args) => documents.push(args),
  });
  t.after(() => { bar.dispose(); window.close(); });
  const find = selector => doc.querySelector(selector);
  const sync = () => bar.sync(find('main'), find('section'), 'chat', false);
  sync();
  project = { id: 'b', dirPath: '/demo', name: 'Demo' };
  sync();
  const anchors = find('[data-ov-quick="anchors"]'), memory = find('[data-ov-quick="memory"]');
  const badge = anchors.querySelector('.ag-ov-quick-badge');
  await waitFor(() => badge.textContent === '3');
  first.resolve({ ok: true, activeAnchors: [] });
  await delay(0);
  sync();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], { name: 'anchors.status.get', payload: { cascadeId: 'chat', repoRoot: '/demo' } });
  assert.equal(badge.hidden, false);

  memory.click();
  assert.ok(find('.ag-ov-memory-drawer'));
  anchors.click();
  await delay(0);
  assert.equal(find('.ag-ov-memory-drawer'), null);
  assert.equal(memory.getAttribute('aria-pressed'), 'false');
  assert.equal(anchors.getAttribute('aria-pressed'), 'true');
  const anchorsDrawer = find('.ag-ov-anchors-drawer');
  assert.ok(anchorsDrawer);
  assert.match(anchorsDrawer.textContent, /Use cached bundle/);
  assert.match(anchorsDrawer.textContent, /Avoid <b>0/);
  assert.match(anchorsDrawer.textContent, /Keep Pure-DOM|Never use innerHTML/);
  assert.match(anchorsDrawer.textContent, /allow|boundary/i);
  assert.equal(anchorsDrawer.querySelector('b'), null);

  const editSessionBtn = anchorsDrawer.querySelector('[data-ov-anchor-edit="session"]');
  assert.ok(editSessionBtn, 'session anchor editor button rendered');
  editSessionBtn.click();
  assert.equal(documents.length, 1);

  const promoteProjBtn = anchorsDrawer.querySelector('[data-ov-anchor-promote="project"], [data-ov-anchor-promote][data-scope="project"]')
    || Array.from(anchorsDrawer.querySelectorAll('button')).find(b => /\bproject\b/i.test(b.textContent || ''));
  assert.ok(promoteProjBtn, 'promote to project button rendered');
  promoteProjBtn.click();
  await waitFor(() => calls.some(c => c.name === 'anchors.session.promote' && c.payload?.target === 'project'));

  const promoteGlobalBtn = anchorsDrawer.querySelector('[data-ov-anchor-promote="global"], [data-ov-anchor-promote][data-scope="global"]')
    || Array.from(anchorsDrawer.querySelectorAll('button')).find(b => /\bglobal\b/i.test(b.textContent || ''));
  assert.ok(promoteGlobalBtn, 'promote to global button rendered');
  promoteGlobalBtn.click();
  await waitFor(() => calls.some(c => c.name === 'anchors.session.promote' && c.payload?.target === 'global'));
  await delay(0);

  find('[data-ov-anchor-del="anc:222222222222"]').click();
  await waitFor(() => badge.textContent === '2');
  const delCall = calls.findLast(c => c.name === 'anchors.session.delete');
  assert.equal(delCall?.payload?.cascadeId, 'chat');
  assert.equal(delCall?.payload?.anchorId, 'anc:222222222222');
  assert.equal(anchorsDrawer.querySelectorAll('.ag-ov-anchor-del').length, 2);

  memory.click();
  await delay(0);
  assert.equal(find('.ag-ov-anchors-drawer'), null);
  assert.equal(anchors.getAttribute('aria-pressed'), 'false');
  assert.equal(memory.getAttribute('aria-pressed'), 'true');
  const memDrawer = find('.ag-ov-memory-drawer');
  assert.ok(memDrawer);
  assert.match(memDrawer.textContent, /MEMORY\.md/);
  assert.match(memDrawer.textContent, /architecture/i);
  assert.match(memDrawer.textContent, /global-boundaries\.md|Global/i);
  assert.match(memDrawer.textContent, /AGENTS\.md/);
  const docsBeforeMem = documents.length;
  find('[data-ov-mem-open="memory"]').click();
  find('[data-ov-mem-open="global"]').click();
  find('[data-ov-mem-open="agents"]').click();
  assert.equal(documents.length, docsBeforeMem + 3);
  const topicBtn = memDrawer.querySelector('[data-ov-mem-topic], [data-ov-mem-open="topic"]')
    || Array.from(memDrawer.querySelectorAll('button')).find(b => /architecture/i.test(b.textContent || ''));
  assert.ok(topicBtn, 'memory topic link rendered');
  topicBtn.click();
  assert.equal(documents.length, docsBeforeMem + 4);

  activeAnchors = [];
  compactionCount = 0;
  lastReanchor = null;
  await bar.refreshMemory(true);
  assert.equal(badge.hidden, true);
});

test('[Overview quick bar] opens Anchors, Memory and Terminal and exports Markdown', async t => {
  const { window, doc } = desktop(`<!doctype html><title>Fallback - Antigravity</title><body>
    <div class="bg-sidebar"></div>
    <main data-testid="conversation-view">
      <div data-testid="user-input-step">Outside viewport</div>
      <div data-testid="autoscroll-viewport">
        <div data-testid="user-input-step"><span data-testid="user-message-content">First   question</span><button>Edit</button></div>
        <div data-testid="agent-response"><div data-testid="thinking-collapsible-trigger">Thinking noise</div>
          <div data-testid="worked-for-collapsible">Timing noise</div><div data-testid="planner-response-text">First answer</div>
          <div data-testid="cascade-system-message-toolbar">Toolbar noise</div><button>Copy</button></div>
        <div data-testid="user-input-step"><span data-testid="user-message-content">Second question</span></div>
        <div data-testid="planner-response-text">Second answer<span data-testid="user-message-actions">Action noise</span></div>
      </div>
    </main>
    <aside data-testid="overview-panel"><div class="overflow-y-auto">
      <div><button data-testid="overview-panel-row-terminal" aria-expanded="false">Terminal</button></div>
    </div></aside></body>`, { url: 'http://127.0.0.1/c/chat', pretendToBeVisual: true, runScripts: 'outside-only' });
  t.after(() => { window.__agyStudio?.dispose(); window.close(); });
  const find = selector => doc.querySelector(selector);
  const tile = name => find('[data-ov-quick="' + name + '"]');
  const style = doc.createElement('style');
  style.textContent = fs.readFileSync(path.join(REPO, 'studio/styles/overview-panel.css'), 'utf8');
  doc.head.appendChild(style);
  const sidebarStore = { getState: () => ({
    sidebarProjects: { projects: [{ id: 'proj', name: 'Demo', folderUris: ['file:///tmp/demo'] }] },
    trajectorySummaries: { summaries: { chat: { annotations: { title: 'Plan / Review' }, projectId: 'proj' } } },
  }), subscribe: () => () => {} };
  find('.bg-sidebar').__reactFiber$sidebar = { memoizedProps: { sidebarStore } };
  let markdown;
  const downloads = [], blobs = [], revoked = [];
  Object.defineProperty(window.navigator, 'clipboard', { value: { async writeText(text) { markdown = text; } } });
  window.URL.createObjectURL = blob => 'blob:' + blobs.push(blob);
  window.URL.revokeObjectURL = url => revoked.push(url);
  doc.addEventListener('click', event => {
    if (!event.target.matches('a[download]')) return;
    event.preventDefault();
    downloads.push(event.target.download);
  });
  window.__AG_ENABLE_TEST_HOOKS__ = true;
  window.ctx = { modules: { i18n: false, claudeUxOverviewPanel: true } };
  evalCustomJs(window);
  window.__t.syncStepStream();
  assert.equal(window.getComputedStyle(find('[data-ag-ov-shortcuts]')).display, 'none');
  assert.equal(window.getComputedStyle(find('.ag-ov-quick-grid')).display, 'grid');
  assert.equal(window.getComputedStyle(tile('anchors')).height, '46px');
  assert.equal(tile('outline'), null);
  assert.equal(tile('thinking'), null);

  tile('anchors').click();
  assert.equal(tile('anchors').getAttribute('aria-pressed'), 'true');
  assert.equal(tile('anchors').dataset.active, '1');
  assert.ok(find('.ag-ov-anchors-drawer'));
  tile('memory').click();
  assert.equal(find('.ag-ov-anchors-drawer'), null);
  assert.equal(tile('anchors').getAttribute('aria-pressed'), 'false');
  assert.equal(tile('memory').dataset.active, '1');
  assert.ok(find('.ag-ov-memory-drawer'));
  tile('memory').click();
  assert.equal(find('.ag-ov-memory-drawer'), null);

  const native = find('[data-testid="overview-panel-row-terminal"]');
  native.onclick = () => native.setAttribute('aria-expanded', 'true');
  tile('terminal').click();
  assert.equal(native.getAttribute('aria-expanded'), 'true');
  assert.equal(tile('terminal').dataset.active, '1');

  tile('export').click();
  const save = await waitFor(() => find('#ag-projects-float-toast .ag-proj-toast-act'));
  assert.match(markdown, /^# Plan \/ Review\n\nProject: Demo · Date: .+\n\n/);
  assert.equal(markdown.slice(markdown.indexOf('## Prompt')),
    '## Prompt 1\n\nFirst question\n\n### Response\n\nFirst answer\n\n## Prompt 2\n\nSecond question\n\n### Response\n\nSecond answer\n');
  assert.ok(find('[data-testid="agent-response"] button'), 'export leaves native controls intact');
  assert.match(save.parentElement.textContent, /Copied Markdown \(2 turns\)/);
  assert.equal(save.textContent, 'Save .md');
  assert.equal(downloads.length, 0);
  save.click();
  assert.deepEqual(downloads, ['Plan-Review.md']);
  assert.equal(blobs[0].type, 'text/markdown;charset=utf-8');
  assert.equal(blobs[0].size, Buffer.byteLength(markdown));
  window.navigator.clipboard.writeText = async () => { throw new Error('Clipboard denied'); };
  tile('export').click();
  await waitFor(() => find('#ag-projects-float-toast')?.textContent === 'Downloaded Markdown (2 turns)');
  assert.deepEqual(downloads, ['Plan-Review.md', 'Plan-Review.md']);
  assert.deepEqual(revoked, ['blob:1', 'blob:2']);
  assert.equal(find('a[download]'), null);

  tile('anchors').click();
  assert.ok(find('.ag-ov-anchors-drawer'));
  native.remove();
  window.history.pushState({}, '', '/c/next');
  window.__t.syncStepStream();
  assert.equal(find('.ag-ov-anchors-drawer'), null);
  assert.equal(tile('anchors').dataset.active, '0');
  assert.equal(tile('terminal').disabled, true);
  find('[data-testid="autoscroll-viewport"]').replaceChildren();
  tile('export').click();
  assert.equal(find('#ag-projects-float-toast').textContent, 'Nothing to export in this chat');
  assert.equal(downloads.length, 2);
});

test('[Autonomy pill · softHandoffGate] resolves handoff primary with secondaryAction compact when softHandoffGate is true', () => {
  const vmZh = resolveAutonomyPillViewModel({
    cid: 'c-soft-gate',
    isZh: true,
    compact: { available: true, softHandoffGate: true, ctxPct: 74, request: { id: 'req-1', ctxPct: 74, softHandoffGate: true }, tip: 'in-place compact tip' },
    handoff: { compactionCount: 2 },
  });
  checkFields(vmZh, {
    state: 'handoff',
    iconKind: 'handoff',
    tone: 'compact',
    label: '在新对话继续 (G2)',
    tightLabel: 'G2',
    secondaryAction: 'compact',
    secondaryLabel: '仍压缩',
    secondaryTip: 'in-place compact tip',
    canDismiss: true,
    dismissTarget: 'compact',
  });

  const vmEn = resolveAutonomyPillViewModel({
    cid: 'c-soft-gate',
    isZh: false,
    compact: { available: true, softHandoffGate: true, request: { id: 'req-2', ctxPct: 80 } },
    handoff: { compactionCount: 3 },
  });
  checkFields(vmEn, {
    state: 'handoff',
    iconKind: 'handoff',
    tone: 'compact',
    label: 'New chat (G3)',
    tightLabel: 'G3',
    secondaryAction: 'compact',
    secondaryLabel: 'Compact',
    canDismiss: true,
    dismissTarget: 'compact',
  });

  const vmRegular = resolveAutonomyPillViewModel({
    cid: 'c-normal',
    isZh: false,
    compact: { available: true, softHandoffGate: false, ctxPct: 68, request: { id: 'req-3', ctxPct: 68 } },
    handoff: { compactionCount: 1 },
  });
  checkFields(vmRegular, { state: 'compact', secondaryAction: '' });
});

test('[v3.1.4 · v2.34 Models i18n & Clean Titlebar] omits titlebar theme pill, localizes Models/Quota strings, and exposes whitelisted executor roles via bridge', async () => {
  const i18nDict = JSON.parse(fs.readFileSync(path.join(REPO, 'core', 'i18n.json'), 'utf8'));
  const { window, doc } = desktop(`<!doctype html><html><body> <div id="root"> <header> <div class="flex items-center gap-1" id="topbar-actions"> <button type="button" data-testid="titlebar-more-actions">⋮</button>
    <button type="button" data-testid="toggle-overview-panel">Overview</button> </div> </header> <div id="settings-models-mock"> <h2>Orchestrator Settings</h2>
    <p id="orch-sub">Choose the models Orchestrator uses. A larger, smarter orchestrator model with a faster, cheaper executor gives high quality for fewer tokens.</p>
    <div id="orch-lbl">Orchestrator Model</div> <div id="exec-lbl">Executor Model</div>
    <div id="exec-desc">Carries out the plan: searches, edits, builds, and tests. Pick a faster, cheaper model.</div>
    <div id="quota-desc">You have used some of your weekly limit, it will fully refresh in 6 days, 6 hours.</div> <div id="quota-zero">You haven't used any of your 5-hour limit.</div>
    <div id="plan-lbl">Your Plan: Google AI Ultra</div> <button type="button" id="bd-btn">Show 57 breakdowns</button> </div> <div id="antigravity.agentSidePanelInputBox">
    <button type="button" data-testid="model-selector-trigger">Gemini 4 Carbon High</button> </div> </div> </body></html>`, { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://127.0.0.1:61999/' });
  const modelOptions = [
    { label: 'Gemini 4 Carbon (High)', modelId: 'gemini-4-carbon-high', value: 1427, disabled: false },
    { label: 'Gemini 4 Carbon (Low)', modelId: 'gemini-4-carbon-low', value: 1438, disabled: false },
    { label: 'Gemini 4 Neon (High)', modelId: 'gemini-4-neon-high', value: 1532, disabled: false },
    { label: 'Gemini 4 Neon (XHigh)', modelId: 'gemini-4-neon-xhigh', value: 1535, disabled: false },
    { label: 'Gemini 4 Hydrogen (Low)', modelId: 'gemini-4-hydrogen-low', value: 1527, disabled: false },
    { label: 'Gemini 4 Hydrogen (High)', modelId: 'gemini-4-hydrogen-high', value: 1525, disabled: false },
    { label: 'Gemini 4 Hydrogen (XHigh)', modelId: 'gemini-4-hydrogen-xhigh', value: 1528, disabled: false },
    { label: 'Gemini 3.8 Flash (Low)', modelId: 'gemini-3.8-flash-low', value: 1320, disabled: false },
    { label: 'Gemini 3.8 Flash (High)', modelId: 'gemini-3.8-flash-high', value: 1318, disabled: false },
    { label: 'Orchestrator (Neon)', modelId: 'gemini-pro-orchestrator-neon', value: 1537, disabled: false }
  ];
  let selectedOpt = modelOptions[0]; const triggerBtn = doc.querySelector('button[data-testid="model-selector-trigger"]');
  triggerBtn.__reactFiber$test = {
    memoizedProps: { value: {
      modelOptions, selectedModel: selectedOpt, setSelectedModel: opt => { selectedOpt = opt; }, open: false, setIsOpen: () => {}, orchestratorPick: { model: 0, select: () => {} },
      orchestratorPlanners: [modelOptions[2], modelOptions[3]]
    } },
    return: null
  };
  window.ctx = { dict: i18nDict, modules: { i18n: true }, onCleanup: () => {} }; evalCustomJs(window);
  try {
    await delay(30); assert.equal(doc.getElementById('ag-claude-topbar-theme'), null, 'topbar theme toggle is not mounted');
    assert.equal(doc.querySelector('#settings-models-mock h2').textContent, '编排器设置');
    assert.equal(doc.getElementById('orch-lbl').textContent, '编排主模型'); assert.equal(doc.getElementById('exec-lbl').textContent, '执行模型');
    assert.match(doc.getElementById('exec-desc').textContent, /负责按计划落地执行/);
    assert.equal(doc.getElementById('quota-desc').textContent, '您已使用部分每周额度，将在 6 天 6 小时后完全恢复。');
    assert.equal(doc.getElementById('quota-zero').textContent, '您尚未消耗 5 小时额度。');
    assert.equal(doc.getElementById('plan-lbl').textContent, '当前方案：Google AI Ultra');
    assert.equal(doc.getElementById('bd-btn').textContent, '展开 57 项明细'); window.__agyStudio.dispose();
  } finally { window.close(); }
});

test('[Mendel Whitelist · Orchestrator Executor BaseIds] exposes orchestrator-model-roles executors from root lsClient cleanly and disposes', async () => {
  const { window, doc } = desktop(`<!doctype html><html><body><div id="root"></div></body></html>`, { runScripts: 'outside-only', url: 'https://127.0.0.1:61999/' });
  let mendelCalls = 0;
  const lsClient = {
    getMendelFlags: async () => {
      mendelCalls++;
      return { experimentConfig: { experiments: [{
        keyString: 'orchestrator-model-roles',
        payload: { case: 'string', value: JSON.stringify({ orchestrators: ['gemini-4-neon', 'gemini-4-carbon'], executors: ['gemini-4-hydrogen', 'claude-sonnet-5-5'] }) }
      }] } };
    }
  };
  doc.getElementById('root').__reactContainer$test = { memoizedProps: { value: lsClient }, child: null, sibling: null };
  window.ctx = { dict: {}, modules: { i18n: false }, onCleanup: () => {} }; evalCustomJs(window);
  try {
    assert.ok(window.__agyStudio, '__agyStudio available'); assert.equal(window.__agyStudio.getExecutorBaseIds(), null);
    assert.equal(mendelCalls, 1, 'fetches official orchestrator-model-roles directly from root fiber lsClient'); await delay(30);
    assert.deepStrictEqual(Array.from(window.__agyStudio.getExecutorBaseIds() || []), ['gemini-4-hydrogen', 'claude-sonnet-5-5']);
    window.__agyStudio.dispose(); assert.equal(window.__agyStudio, null, 'clears __agyStudio on dispose');
  } finally { window.close(); }
});

test('[Native Context Menu i18n] localizes macOS native showContextMenu on pinned conversations (with Option pass-through)', async () => {
  const i18nDict = JSON.parse(fs.readFileSync(path.join(REPO, 'core', 'i18n.json'), 'utf8'));
  const { window, doc } = desktop(`<!doctype html><html><body> <div id="root"> <div data-testid="conversation-row-sidebar" data-pinned="true" data-cascade-id="cid-pinned-1">
    <a href="/c/cid-pinned-1"><span class="truncate">Pinned Conversation</span></a> </div> </div> </body></html>`, { runScripts: 'outside-only', url: 'https://127.0.0.1:61999/' });
  let clickedAction = null; let openStateHistory = []; let capturedPayloads = []; let nextMenuChoice = 'copy-1';
  window.electronNative = Object.freeze({ showContextMenu: async items => { capturedPayloads.push(items); return nextMenuChoice; } });
  const pinnedRow = doc.querySelector('[data-testid="conversation-row-sidebar"]');
  const contextWrapperFiber = {
    memoizedProps: {
      disabled: false, onOpenChange: open => openStateHistory.push(open),
      items: () => [
        { id: 'rename', label: 'Rename', onClick: () => { clickedAction = 'rename'; } }, { id: 'pin', label: 'Unpin', accelerator: '⌥⌘P', onClick: () => { clickedAction = 'unpin'; } },
        { id: 'mark-read', label: 'Mark Unread', onClick: () => { clickedAction = 'unread'; } }, { type: 'separator' },
        {
          id: 'copy', type: 'submenu', label: 'Copy',
          items: [
            { id: 'copy-0', label: 'Conversation Name', onClick: () => { clickedAction = 'copy-name'; } }, { id: 'copy-1', label: 'Conversation ID', onClick: () => { clickedAction = 'copy-id'; } },
            { id: 'copy-2', label: 'Workspace Name', onClick: () => { clickedAction = 'copy-ws'; } }, { id: 'copy-3', label: 'Project Name', onClick: () => { clickedAction = 'copy-proj'; } }
          ]
        },
        {
          id: 'split', type: 'submenu', label: 'Split',
          items: [
            { id: 'split-0', label: 'Split Right', onClick: () => { clickedAction = 'split-right'; } }, { id: 'split-1', label: 'Split Down', onClick: () => { clickedAction = 'split-down'; } }
          ]
        },
        { type: 'separator' }, { id: 'archive', label: 'Archive', accelerator: '⌥⌘A', onClick: () => { clickedAction = 'archive'; } },
        { id: 'delete', label: 'Delete', onClick: () => { clickedAction = 'delete'; } }
      ]
    },
    child: { memoizedProps: { onContextMenu: () => {} } }, return: null
  };
  const midFiber = { memoizedProps: { onContextMenu: () => {} }, child: null, return: contextWrapperFiber };
  contextWrapperFiber.child = midFiber; pinnedRow.__reactFiber$test = { memoizedProps: {}, return: midFiber };
  window.ctx = { dict: i18nDict, modules: { i18n: true }, onCleanup: () => {} }; evalCustomJs(window);
  try {
    const ev = new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }); pinnedRow.querySelector('span').dispatchEvent(ev);
    assert.equal(ev.defaultPrevented, true, 'intercepts native English menu when i18n is enabled'); await delay(20);
    assert.equal(capturedPayloads.length, 1); const sent = capturedPayloads[0]; assert.equal(sent.find(x => x.id === 'rename').label, '重命名');
    assert.equal(sent.find(x => x.id === 'pin').label, '取消置顶'); assert.equal(sent.find(x => x.id === 'pin').accelerator, 'Alt+CmdOrCtrl+P');
    assert.equal(sent.find(x => x.id === 'mark-read').label, '标为未读'); const copySub = sent.find(x => x.id === 'copy');
    assert.equal(copySub.label, '复制'); assert.deepEqual(Array.from(copySub.submenu, x => x.label), ['对话名称', '对话 ID', '工作区名称', '项目名称']);
    const splitSub = sent.find(x => x.id === 'split'); assert.equal(splitSub.label, '分屏');
    assert.deepEqual(Array.from(splitSub.submenu, x => x.label), ['向右分屏', '向下分屏']);
    assert.equal(sent.find(x => x.id === 'archive').label, '归档');
    assert.equal(sent.find(x => x.id === 'archive').accelerator, 'Alt+CmdOrCtrl+A'); assert.equal(sent.find(x => x.id === 'delete').label, '删除');
    assert.equal(clickedAction, 'copy-id', 'dispatches original submenu callback for chosen item');
    assert.deepEqual(openStateHistory, [true, false], 'syncs React onOpenChange lifecycle');
    const altEv = new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, altKey: true }); pinnedRow.dispatchEvent(altEv);
    assert.equal(altEv.defaultPrevented, false, 'Option + Right-click bypasses custom interception'); assert.equal(capturedPayloads.length, 1);
    window.__agyStudio.dispose(); const afterEv = new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    pinnedRow.dispatchEvent(afterEv); assert.equal(afterEv.defaultPrevented, false, 'dispose detaches contextmenu capture listener');
    assert.equal(capturedPayloads.length, 1);
  } finally { window.close(); }
});

test('[Live Auto Quota Refresh] bypasses stale forceRefresh:false server cache and auto-updates 0.1% quota right after model API calls without manual click', async () => {
  const cid = '11111111-2222-3333-4444-555555555555'; const future5h = String(Math.floor(Date.now() / 1000) + 2 * 3600);
  const futureWk = String(Math.floor(Date.now() / 1000) + 4 * 86400);
  const { window, doc } = desktop(`<!doctype html><html><body> <div id="root"> <div id="antigravity.agentSidePanelInputBox"> <button type="button" data-testid="model-selector-trigger">Gemini 4 Carbon High</button> </div>
    <aside data-testid="overview-panel"> <div>Overview</div> <div class="overflow-y-auto"> <div><button data-testid="overview-panel-row-files">Files</button></div> </div> </aside> </div>
    </body></html>`, { runScripts: 'outside-only', pretendToBeVisual: true, url: `https://127.0.0.1:61999/c/${cid}` });
  let liveRem5h = 0.727; let liveRemWk = 0.888; const callsLog = [];
  doc.getElementById('root').__reactFiber$root = {
    memoizedProps: {
      agentService: {
        userTier: { id: 'ultra', name: 'Google AI Ultra' }, getUserStatus: () => Promise.resolve({}),
        retrieveUserQuotaSummary: arg => {
          const isForce = Boolean(arg && arg.forceRefresh); callsLog.push(isForce);
          return Promise.resolve({
            response: {
              groups: [
                {
                  displayName: 'Gemini Models',
                  buckets: [
                    { window: '5h', remaining: { case: 'remainingFraction', value: isForce ? liveRem5h : 0.8 }, resetTime: { seconds: future5h } },
                    { window: 'weekly', remaining: { case: 'remainingFraction', value: isForce ? liveRemWk : 0.9 }, resetTime: { seconds: futureWk } }
                  ]
                }
              ]
            }
          });
        }
      }
    },
    return: null
  };
  window.__agProjectCall = async () => ({ ok: true, workspace: null, rules: [], skills: { total: 0, items: [] }, agents: { total: 0, items: [] }, connectors: [] });
  window.ctx = { modules: { i18n: false, claudeUxContextRing: true, claudeUxOverviewPanel: true }, onCleanup: () => {} };
  let clockOffsetMs = 0;
  const origDateNow = window.Date.now;
  window.Date.now = () => origDateNow() + clockOffsetMs;
  const origSetTimeout = window.setTimeout.bind(window);
  window.setTimeout = (fn, ms, ...args) => origSetTimeout(fn, typeof ms === 'number' && ms > 20 ? 15 : ms, ...args);
  evalCustomJs(window);
  try {
    await waitFor(() => callsLog.length >= 1 && /27\.3% used/.test(doc.getElementById('ag-claude-ov-sections')?.textContent || ''), { timeout: 1000, interval: 5, label: 'initial quota fetch' }); const sec = doc.getElementById('ag-claude-ov-sections');
    assert.ok(callsLog.length >= 1 && callsLog[0] === true, 'initial Overview mount fetches with forceRefresh:true instead of stale false');
    assert.match(sec.textContent || '', /27\.3% used/, 'displays live 27.3% (0.1% precision) instead of frozen 20%');
    assert.match(sec.textContent || '', /11\.2% used/);
    const mkStats = calls => ({
      ctx: 180000, cached: 175000, uncached: 5000, limit: 512000, limitStr: '512k', remain: 332000, pct: 35, lastCacheRate: 97, sessionCacheRate: 92, turns: 10, calls, totalThink: 50000,
      totalResp: 80000, totalOut: 130000, childCount: 0, childCalls: 0, children: []
    });
    window.__agyStudio.renderMetrics({ cascadeId: cid, hasData: true, inlineHtml: '<span>90 tok/s</span>', tooltipHtml: '<div></div>', stats: mkStats(10) });
    liveRem5h = 0.716; liveRemWk = 0.88; const beforeCalls = callsLog.length;
    clockOffsetMs += 5500;
    window.__agyStudio.renderMetrics({ cascadeId: cid, hasData: true, inlineHtml: '<span>95 tok/s</span>', tooltipHtml: '<div></div>', stats: mkStats(11) });
    await waitFor(() => callsLog.length > beforeCalls && /28\.4% used/.test(sec.textContent || ''), { timeout: 1500, interval: 5, label: 'auto quota refresh' });
    assert.ok(callsLog.length > beforeCalls, 'incrementing stats.calls automatically triggers background forceRefresh:true');
    assert.equal(callsLog[callsLog.length - 1], true);
    assert.match(sec.textContent || '', /28\.4% used/, 'Overview quota automatically updates to 28.4% without clicking refresh');
    assert.match(sec.textContent || '', /12% used/, 'exact .0 percentage renders cleanly as 12%'); window.__agyStudio.dispose();
  } finally { window.close(); }
});

test('[Windows Projects Overlay] skips full-width top menu bar .bg-sidebar, tracks width-animating shell & uses Alt tooltip', async () => {
  const { window, doc } = desktop(`<!doctype html><body> <div id="root"> <div class="app-shell"> <div id="win-top-bar" class="shrink-0 flex bg-sidebar"></div> <div id="win-sb-track" style="overflow: hidden;">
    <div id="win-left-sb" class="h-full w-full flex flex-col pb-2 bg-sidebar"> <div data-testid="project-header"></div> <button data-testid="automations-button">Automations</button> </div>
    </div> <main><div id="antigravity.agentSidePanelInputBox"></div></main> </div> </div> </body>`, { runScripts: 'outside-only', url: 'http://127.0.0.1/', pretendToBeVisual: true });
  const observedTargets = []; let roCb = null;
  window.ResizeObserver = class { constructor(cb) { roCb = cb; } observe(el) { observedTargets.push(el); } disconnect() { observedTargets.length = 0; } };
  Object.defineProperty(window, 'innerWidth', { value: 1920, configurable: true });
  doc.getElementById('win-top-bar').getBoundingClientRect = () => ({ left: 0, top: 0, width: 1920, height: 30, right: 1920, bottom: 30 });
  const sbTrack = doc.getElementById('win-sb-track'); let trackRect = { left: 0, top: 30, width: 256, height: 1002, right: 256, bottom: 1032 };
  sbTrack.getBoundingClientRect = () => trackRect; const leftSb = doc.getElementById('win-left-sb');
  leftSb.getBoundingClientRect = () => ({ left: trackRect.right - 256, top: 30, width: 256, height: 1002, right: trackRect.right, bottom: 1032 });
  const state = {
    sidebarProjects: { projects: [{ id: 'proj-win', name: 'agy-studio', folderUris: ['file:///C:/agy-studio'] }] }, trajectorySummaries: { summaries: {}, indexes: { byProject: {} } }
  };
  const fakeStore = { getState: () => state, subscribe: () => () => {}, dispatch: () => {} };
  const mockRouter = { state: { location: { pathname: '/', search: {} } }, navigate: () => {} };
  leftSb.__reactFiber$test = { memoizedProps: { sidebarStore: fakeStore, sidebarRouter: mockRouter }, dependencies: { firstContext: { memoizedValue: { store: fakeStore }, next: null } }, return: null };
  doc.querySelector('[data-testid="project-header"]').__reactFiber$test = leftSb.__reactFiber$test;
  window.__agProjectCall = async () => ({ ok: true, contexts: {}, instructions: '', files: [], extraFolders: [], scheduledTasks: [] });
  window.ctx = { modules: { i18n: true }, boot: { platform: 'win32' }, onCleanup: () => {} }; evalCustomJs(window);
  try {
    doc.getElementById('ag-claude-projects-nav-btn').click(); const view = doc.getElementById('ag-claude-projects-view');
    assert.ok(view, 'projects overlay mounted'); assert.equal(view.style.left, '256px');
    assert.equal(view.style.getPropertyValue('--ag-proj-top'), '30px');
    assert.equal(doc.documentElement.style.getPropertyValue('--ag-win-top-bar'), '30px');
    assert.equal(view.getAttribute('data-sidebar-collapsed'), 'false');
    assert.ok(observedTargets.includes(sbTrack), 'ResizeObserver must track width-animating shell');
    trackRect = { left: 0, top: 30, width: 3, height: 1002, right: 3, bottom: 1032 }; roCb?.();
    assert.equal(view.style.left, '0px', 'sliver <= 8px snaps cleanly to 0px');
    assert.equal(view.getAttribute('data-sidebar-collapsed'), 'true'); window.__agyStudio?.dispose();
  } finally { window.close(); }
});

function quotaDom(t, { window }) { withDomGlobals(t, { window, requestAnimationFrame: () => 0, cancelAnimationFrame: () => {} }); }

test('quotaDisplayMode defaults to used and sanitizes invalid values', () => {
  assert.equal(DEFAULT_STUDIO_PREFS.quotaDisplayMode, 'used'); assert.equal(sanitizeStudioPrefs({}).quotaDisplayMode, 'used');
  assert.equal(sanitizeStudioPrefs({ quotaDisplayMode: 'used' }).quotaDisplayMode, 'used');
  assert.equal(sanitizeStudioPrefs({ quotaDisplayMode: 'remaining' }).quotaDisplayMode, 'remaining');
  assert.equal(sanitizeStudioPrefs({ quotaDisplayMode: 'bogus' }).quotaDisplayMode, 'used');
});

test('renderL2Chat includes quotaDisplayMode segmented control', () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>'); const doc = dom.window.document;
  try {
    const host = doc.createElement('div');
    host.appendChild(renderL2Chat({ ...DEFAULT_STUDIO_PREFS, quotaDisplayMode: 'remaining' }, { modules: { claudeUxContextRing: true } }, { state: {}, L: zh => zh, doc }));
    assert.ok(host.querySelector('[data-ms-seg-key="quotaDisplayMode"][data-ms-seg-val="used"]'));
    assert.ok(host.querySelector('[data-ms-seg-key="quotaDisplayMode"][data-ms-seg-val="remaining"][aria-checked="true"]'));
    assert.match(host.textContent || '', /额度显示方式/);
  } finally { dom.window.close(); }
});

test('studioPrefs syncs data-agy-quota-display and desktop quota views update live', t => {
  const dom = new JSDOM('<!doctype html><html><body><div data-testid="overview-panel"><div class="overflow-y-auto"><div id="ag-claude-ov-sections"></div></div></div></body></html>', { url: 'http://localhost/' });
  quotaDom(t, dom);
  const rt = createCustomRuntime({ modules: { i18n: true, claudeUxContextRing: true, claudeUxOverviewPanel: true } });
  const mq = createMetricsQuotaModule(rt); const ov = createOverviewPanelModule(rt, mq);
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: DEFAULT_STUDIO_PREFS, onQuotaDisplayChange(mode) { rt.state.quotaDisplayMode = mode; mq.onQuotaDisplayModeChanged(); ov.onQuotaDisplayModeChanged(); } });
  try {
    assert.equal(dom.window.document.documentElement.getAttribute('data-agy-quota-display'), 'used');
    const sampleGroups = [
      { displayName: 'Gemini Models', buckets: [{ window: '5h', remainingFraction: 0.7 }] }, { displayName: 'Other Models', buckets: [{ window: 'weekly', remainingFraction: 0.05 }] }
    ];
    rt.state.cachedQuotaGroups = sampleGroups; rt.state.quotaPopoverOpen = true; mq.renderQuotaPopoverBody();
    const pop = dom.window.document.getElementById('ag-claude-quota-popover'); assert.ok(pop); assert.match(pop.innerHTML, /套餐使用限额/);
    assert.match(pop.innerHTML, /<span class="ag-qp-pct">30%<\/span>/); assert.match(pop.innerHTML, /width:\s*30(?:\.0)?%/);
    assert.match(mq.formatRingQuotaSummary(sampleGroups), /5h 30%/); ov.renderOverviewPanel(true);
    const ovEl = dom.window.document.getElementById('ag-claude-ov-sections'); assert.match(ovEl.innerHTML, /30% 已用/);
    assert.match(ovEl.innerHTML, /width:\s*95(?:\.0)?%;\s*background:\s*(?:#DC2626|rgb\(220,\s*38,\s*38\))/i);
    assert.match(ovEl.innerHTML, /<span class="ag-ov-mini-pct">95%<\/span>/);
    const usedLitSegs = [...ovEl.querySelectorAll('.ag-ov-seg')].filter(el => String(el.style.background || el.getAttribute('style') || '').includes('var(--ag-ov-blue')).length;
    assert.equal(usedLitSegs, 6); studioPrefs.patch({ quotaDisplayMode: 'remaining' }, { skipDaemon: true });
    assert.equal(dom.window.document.documentElement.getAttribute('data-agy-quota-display'), 'remaining');
    assert.equal(mq.getQuotaDisplayMode(), 'remaining'); assert.match(pop.innerHTML, /套餐可用额度/);
    assert.match(pop.innerHTML, /<span class="ag-qp-pct">70% 可用<\/span>/); assert.match(pop.innerHTML, /width:\s*70(?:\.0)?%/);
    assert.match(mq.formatRingQuotaSummary(sampleGroups), /5h 70%可用/); assert.match(ovEl.innerHTML, /70% 可用/);
    const remLitSegs = [...ovEl.querySelectorAll('.ag-ov-seg')].filter(el => String(el.style.background || el.getAttribute('style') || '').includes('var(--ag-ov-blue')).length;
    assert.equal(remLitSegs, 14); assert.match(ovEl.innerHTML, /width:\s*5(?:\.0)?%;\s*background:\s*(?:#DC2626|rgb\(220,\s*38,\s*38\))/i);
    assert.match(ovEl.innerHTML, /<span class="ag-ov-mini-pct">5%<\/span>/);
  } finally { ov.dispose(); mq.dispose(); studioPrefs.dispose?.(); dom.window.close(); }
});

test('tri-pool quota: replaces Claude / GPT with Claude and integrates official Codex 5h/7d pool across Desktop & daemon sync', async t => {
  const dom = new JSDOM(`<!doctype html><html><body> <div id="antigravity.agentSidePanelInputBox"> <div class="flex min-w-0 flex-1 items-center">
    <div><button type="button" data-testid="model-selector-trigger">Claude Opus 5.5 (High)</button></div> </div> </div>
    <div data-testid="overview-panel"><div class="overflow-y-auto"><div id="ag-claude-ov-sections"></div></div></div> </body></html>`, { url: 'http://localhost/' });
  quotaDom(t, dom); const savedPayloads = [];
  let codexStatusMock = {
    ok: true,
    officialQuota: {
      available: true, planType: 'plus', primary: { remainingPct: 80, windowDurationMins: 300, resetsAt: 1900003600 },
      secondary: { usedPercent: 35, windowDurationMins: 10080, resetsAt: 1900500000 }
    }
  };
  dom.window.__agProjectCall = async (action, payload) => {
    if (action === 'codex.status') return codexStatusMock;
    if (action === 'opus.quota.save') { savedPayloads.push(payload); return { ok: true }; }
    return { ok: true };
  };
  const ib = dom.window.document.getElementById('antigravity.agentSidePanelInputBox');
  ib.__reactFiber$q = {
    memoizedProps: {
      quotaSvc: {
        userTier: { id: 'pro', name: 'Google AI Pro' },
        retrieveUserQuotaSummary: async () => ({ groups: [
          { displayName: 'Gemini Models', buckets: [{ window: '5h', remainingFraction: 0.9 }] }, { displayName: 'Claude and GPT models', buckets: [{ window: '5h', remainingFraction: 0.7 }] }
        ] })
      }
    }
  };
  const rtEn = createCustomRuntime({ modules: { i18n: false, claudeUxContextRing: true, claudeUxOverviewPanel: true } });
  const mqEn = createMetricsQuotaModule(rtEn); const ovEn = createOverviewPanelModule(rtEn, mqEn);
  try {
    assert.equal(mqEn.localizeGroupShortName('Claude and GPT models'), 'Claude');
    assert.equal(mqEn.localizeGroupShortName('Claude & GPT'), 'Claude'); assert.equal(mqEn.localizeGroupShortName('GPT (Plus)'), 'GPT (Plus)');
    assert.equal(mqEn.localizeGroupShortName('Codex'), 'GPT'); assert.equal(mqEn.buildCodexQuotaGroup(null), null);
    assert.equal(mqEn.buildCodexQuotaGroup({ available: false, primary: { remainingPct: 90 } }), null);
    assert.equal(mqEn.buildCodexQuotaGroup({ available: true, primary: null, secondary: null }), null);
    const builtNoPlan = mqEn.buildCodexQuotaGroup({ available: true, planType: '', primary: { remainingPct: 0, windowDurationMins: 300, resetsAt: 1900001000 } });
    assert.equal(builtNoPlan?.displayName, 'GPT (Codex)'); assert.equal(builtNoPlan?.source, 'codex');
    assert.equal(builtNoPlan?.buckets[0]?.remainingFraction, 0); await mqEn.fetchQuotaSummary(true); await mqEn.fetchCodexQuotaGroup(true);
    assert.deepEqual(rtEn.state.cachedQuotaGroups.map(g => [g.displayName, g.source || 'native']), [['Gemini Models', 'native'], ['Claude and GPT models', 'native'], ['GPT (Plus)', 'codex']]);
    await mqEn.fetchQuotaSummary(true); assert.equal(rtEn.state.cachedQuotaGroups.length, 3);
    assert.equal(rtEn.state.cachedQuotaGroups[2].source, 'codex'); assert.equal(mqEn.detectDefaultGroupIndex(rtEn.state.cachedQuotaGroups), 1);
    const trigger = dom.window.document.querySelector('button[data-testid="model-selector-trigger"]'); trigger.textContent = 'GPT-5.2 Codex';
    assert.equal(mqEn.detectDefaultGroupIndex(rtEn.state.cachedQuotaGroups), 2); rtEn.state.quotaPopoverOpen = true;
    mqEn.renderQuotaPopoverBody(); const pop = dom.window.document.getElementById('ag-claude-quota-popover');
    assert.deepEqual([...pop.querySelectorAll('.ag-qp-tab')].map(el => el.textContent.trim()), ['Gemini', 'Claude', 'GPT (Plus)']);
    assert.equal(pop.querySelector('.ag-qp-tab[data-active="true"]')?.textContent.trim(), 'GPT (Plus)');
    assert.match(pop.innerHTML, /#10A37F|rgb\(16,\s*163,\s*127\)/i); assert.match(pop.innerHTML, /width:\s*20(?:\.0)?%/);
    assert.match(pop.innerHTML, /width:\s*35(?:\.0)?%/); ovEn.renderOverviewPanel(true);
    const ovEl = dom.window.document.getElementById('ag-claude-ov-sections'); const boxes = [...ovEl.querySelectorAll('.ag-ov-quota-box')];
    assert.equal(boxes.length, 4, 'renders GPT (Plus) 5h/Weekly + Gemini 5h + Claude 5h as core pools');
    assert.match(boxes[0].querySelector('.ag-ov-qtitle')?.textContent || '', /^GPT \(Plus\) · 5h$/);
    assert.match(boxes[0].querySelector('.ag-ov-qpct')?.textContent || '', /20% used/);
    assert.match(boxes[1].querySelector('.ag-ov-qtitle')?.textContent || '', /^GPT \(Plus\) · Weekly$/);
    assert.match(boxes[1].querySelector('.ag-ov-qpct')?.textContent || '', /35% used/);
    assert.match(boxes[0].querySelectorAll('.ag-ov-seg')[0]?.style.background || '', /#10A37F|rgb\(16,\s*163,\s*127\)/i);
    dom.window.document.documentElement.setAttribute('data-agy-quota-display', 'remaining'); mqEn.renderQuotaPopoverBody();
    ovEn.renderOverviewPanel(true); assert.match(pop.innerHTML, /80% left/); assert.match(ovEl.innerHTML, /80% left/);
    const lastSaved = savedPayloads[savedPayloads.length - 1]; assert.ok(lastSaved); assert.equal(lastSaved.claude.fiveHourRemainingPct, 70);
    assert.equal(lastSaved.gemini.fiveHourRemainingPct, 90); assert.equal(lastSaved.codex.fiveHourRemainingPct, 80);
    assert.equal(lastSaved.codex.weeklyRemainingPct, 65); assert.equal(lastSaved.codexPlanType, 'plus');
    codexStatusMock = { ok: true, officialQuota: { available: false, reason: 'third_party_relay' } };
    dom.window.dispatchEvent(new dom.window.CustomEvent('agy:codex-status-updated')); await delay(20);
    assert.equal(rtEn.state.cachedQuotaGroups.length, 2); assert.equal(rtEn.state.cachedQuotaGroups.some(g => g.source === 'codex'), false);
    assert.deepEqual([...pop.querySelectorAll('.ag-qp-tab')].map(el => el.textContent.trim()), ['Gemini', 'Claude']);
    const clearedSaved = savedPayloads[savedPayloads.length - 1]; assert.equal(clearedSaved.codex.fiveHourRemainingPct, null);
    assert.equal(clearedSaved.codexPlanType, '');
    const rtZh = createCustomRuntime({ modules: { i18n: true, claudeUxContextRing: true, claudeUxOverviewPanel: true } });
    const mqZh = createMetricsQuotaModule(rtZh);
    try { assert.equal(mqZh.localizeGroupShortName('Claude and GPT models'), 'Claude 模型'); } finally { mqZh.dispose(); }
  } finally { ovEn.dispose(); mqEn.dispose(); dom.window.close(); }
});

test('opus-gate-service, studio-bridge & Remote PWA preserve optional 3rd Codex quota pool safely', async t => {
  const tmpRoot = makeTempDir('agy-codex-quota-bridge-');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/' }); withDomGlobals(t, { window: dom.window });
  try {
    const quotaStateFile = path.join(tmpRoot, 'quota-state.json'); const nativeProjectsDir = path.join(tmpRoot, 'projects');
    const convWtDir = path.join(tmpRoot, 'conv-wt'); fs.mkdirSync(nativeProjectsDir, { recursive: true });
    fs.mkdirSync(convWtDir, { recursive: true });
    saveQuotaState({
      tierName: 'Pro', claude: { fiveHourRemainingPct: 82, weeklyRemainingPct: 90 }, gemini: { fiveHourRemainingPct: 95, weeklyRemainingPct: 88 },
      codex: { fiveHourRemainingPct: 75, weeklyRemainingPct: 60, fiveHourResetSec: 1900003600 }, codexPlanType: 'pro'
    }, { quotaStateFile });
    const loaded = loadQuotaState({ quotaStateFile });
    checkFields(loaded.codex, { fiveHourRemainingPct: 75, weeklyRemainingPct: 60, fiveHourResetSec: 1900003600 });
    assert.equal(loaded.codexPlanType, 'pro');
    const ovWithCodex = await collectStudioOverview({}, { authorizedDirs: [], nativeProjectsDir, convWtDir, quotaOpts: { quotaStateFile }, collectUsageStatsAsync: async () => ({ ok: true, days: [] }) });
    assert.equal(ovWithCodex.quota.codex.fiveHourRemainingPct, 75); assert.equal(ovWithCodex.quota.codexPlanType, 'pro');
    saveQuotaState({ tierName: 'Pro', claude: { fiveHourRemainingPct: 82, weeklyRemainingPct: 90 }, gemini: { fiveHourRemainingPct: 95, weeklyRemainingPct: 88 } }, { quotaStateFile });
    const ovWithoutCodex = await collectStudioOverview({}, { authorizedDirs: [], nativeProjectsDir, convWtDir, quotaOpts: { quotaStateFile }, collectUsageStatsAsync: async () => ({ ok: true, days: [] }) });
    assert.equal('codex' in ovWithoutCodex.quota, false); assert.equal('codexPlanType' in ovWithoutCodex.quota, false);
    const doc = dom.window.document; const ovHost3 = doc.createElement('div');
    renderRemoteOverviewPanel(ovHost3, { overview: { quota: ovWithCodex.quota, projects: [], worktreeByCid: {}, todayUsage: { totalTokens: 0, requests: 0 } } });
    assert.deepEqual([...ovHost3.querySelectorAll('.rc-ov-pool-name')].map(el => el.textContent), ['Claude', 'Gemini', 'GPT (Pro)']);
    const ovHost2 = doc.createElement('div');
    renderRemoteOverviewPanel(ovHost2, { overview: { quota: ovWithoutCodex.quota, projects: [], worktreeByCid: {}, todayUsage: { totalTokens: 0, requests: 0 } } });
    assert.deepEqual([...ovHost2.querySelectorAll('.rc-ov-pool-name')].map(el => el.textContent), ['Claude', 'Gemini']);
    const footer = doc.createElement('div'); const modelPop = doc.createElement('div'); const ctxPop = doc.createElement('div');
    renderComposerFooterBar({ composerFooter: footer, modelPopover: modelPop, contextPopover: ctxPop }, {
      catalog: { families: [], selected: { baseName: 'GPT-5.2 Codex', effort: 'High', displayEffort: 'High', value: 301 } }, contextPopoverOpen: true, quota: ovWithCodex.quota, canWrite: true,
      online: true, hasSelection: true
    });
    assert.match(footer.textContent, /GPT 5h 75%/); assert.match(ctxPop.textContent, /GPT \(Pro\) 剩余限额/);
  } finally { dom.window.close(); fs.rmSync(tmpRoot, { recursive: true, force: true }); }
});

test('codex quota race & daemon sync: agy:codex-status-updated invalidates stale in-flight OAuth probe, reset-only changes sync, and sole-pool removal clears daemon state', async t => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' }); quotaDom(t, dom); const savedPayloads = [];
  const codexResolvers = [];
  dom.window.__agProjectCall = async (action, payload) => {
    if (action === 'codex.status') { return new Promise(resolve => { codexResolvers.push({ payload, resolve }); }); }
    if (action === 'opus.quota.save') { savedPayloads.push(payload); return { ok: true }; }
    return { ok: true };
  };
  const rt = createCustomRuntime({ modules: { i18n: false, claudeUxContextRing: true, claudeUxOverviewPanel: false } });
  const mq = createMetricsQuotaModule(rt);
  try {
    const p1 = mq.fetchCodexQuotaGroup(false); assert.equal(codexResolvers.length, 1);
    dom.window.dispatchEvent(new dom.window.CustomEvent('agy:codex-status-updated'));
    assert.equal(codexResolvers.length, 2, 'forced refresh launches a new request instead of joining stale in-flight');
    assert.equal(codexResolvers[1].payload?.forceRefresh, true);
    codexResolvers[1].resolve({ ok: true, officialQuota: { available: false, reason: 'third_party_relay' } }); await Promise.resolve();
    await delay(10);
    codexResolvers[0].resolve({ ok: true, officialQuota: { available: true, planType: 'pro', primary: { remainingPct: 99, windowDurationMins: 300, resetsAt: 1900001111 } } });
    await p1; await delay(10);
    assert.equal(rt.state.cachedCodexQuotaGroup, null, 'stale in-flight OAuth probe must not overwrite relay state');
    assert.equal(rt.state.cachedQuotaGroups, null, 'stale probe must not resurrect Codex group');
    assert.equal(savedPayloads.length, 0, 'cold empty state does not overwrite daemon'); const p3 = mq.fetchCodexQuotaGroup(true);
    assert.equal(codexResolvers.length, 3);
    codexResolvers[2].resolve({
      ok: true,
      officialQuota: {
        available: true, planType: 'plus', primary: { remainingPct: 80, windowDurationMins: 300, resetsAt: 1900003600 },
        secondary: { remainingPct: 60, windowDurationMins: 10080, resetsAt: 1900500000 }
      }
    });
    await p3; assert.equal(savedPayloads.length, 1); assert.equal(savedPayloads[0].codex.fiveHourResetSec, 1900003600);
    assert.equal(savedPayloads[0].codex.weeklyResetSec, 1900500000); const p4 = mq.fetchCodexQuotaGroup(true);
    assert.equal(codexResolvers.length, 4);
    codexResolvers[3].resolve({
      ok: true,
      officialQuota: {
        available: true, planType: 'plus', primary: { remainingPct: 80, windowDurationMins: 300, resetsAt: 1900021600 },
        secondary: { remainingPct: 60, windowDurationMins: 10080, resetsAt: 1900586400 }
      }
    });
    await p4; assert.equal(savedPayloads.length, 2, 'reset-timestamp-only change pushes updated quota-state');
    assert.equal(savedPayloads[1].codex.fiveHourResetSec, 1900021600); assert.equal(savedPayloads[1].codex.weeklyResetSec, 1900586400);
    dom.window.dispatchEvent(new dom.window.CustomEvent('agy:codex-status-updated')); assert.equal(codexResolvers.length, 5);
    codexResolvers[4].resolve({ ok: true, officialQuota: { available: false, reason: 'third_party_relay' } }); await delay(15);
    assert.deepEqual(rt.state.cachedQuotaGroups, []);
    assert.equal(savedPayloads.length, 3, 'removing sole Codex group pushes empty snapshot to clear daemon/Remote');
    assert.equal(savedPayloads[2].codex.fiveHourRemainingPct, null); assert.equal(savedPayloads[2].codex.weeklyRemainingPct, null);
    assert.equal(savedPayloads[2].codex.fiveHourResetSec, null); assert.equal(savedPayloads[2].codexPlanType, '');
  } finally { mq.dispose(); dom.window.close(); }
});

test('Settings executor summary matches unknown saved model IDs and renderL2Models shows updated Orchestrator subtitle', () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const doc = dom.window.document;
  try {
    const LEn = (_zh, en) => en;
    const LZh = (zh) => zh;
    const catalog = { families: [], planners: [], executors: [{ value: 1532, label: 'Gemini 4 Neon (High)' }] };
    assert.equal(getHostExecutorSummary(catalog, 1532, LEn), 'Neon (High)');
    assert.equal(getHostExecutorSummary(catalog, 9999, LEn), 'Model #9999');
    assert.equal(getHostExecutorSummary(catalog, 9999, LZh), '模型 #9999');
    assert.equal(getHostExecutorSummary(catalog, 0, LEn), 'Default execution model');
    assert.equal(getHostExecutorSummary(catalog, undefined, LZh), '默认执行模型');

    const studioPrefs = { discoverHostPrefStore: () => ({}), getHostPref: () => 9999 };
    const hostEn = doc.createElement('div');
    hostEn.appendChild(renderL2Models(DEFAULT_STUDIO_PREFS, catalog, { studioPrefs, state: {}, L: LEn, doc }));
    assert.match(hostEn.textContent || '', /Model used for execution steps in new Orchestrator conversations/);
    assert.equal((hostEn.textContent || '').includes('Faster model for routine steps'), false);
    const selectedEn = hostEn.querySelector('select[data-ms-host="orchestratorExecutorModel"] option[value="9999"]');
    assert.equal(selectedEn?.textContent, 'Model #9999');

    const hostZh = doc.createElement('div');
    hostZh.appendChild(renderL2Models(DEFAULT_STUDIO_PREFS, catalog, { studioPrefs, state: {}, L: LZh, doc }));
    assert.match(hostZh.textContent || '', /新开 Orchestrator 对话时执行步骤与子代理所使用的模型/);
    const selectedZh = hostZh.querySelector('select[data-ms-host="orchestratorExecutorModel"] option[value="9999"]');
    assert.equal(selectedZh?.textContent, '模型 #9999');
  } finally {
    dom.window.close();
  }
});
