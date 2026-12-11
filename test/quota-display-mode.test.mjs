import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { DEFAULT_STUDIO_PREFS, sanitizeStudioPrefs } from '../studio/shared/prefs-schema.mjs';
import { createStudioPrefsRuntime } from '../studio/modules/studio-prefs.mjs';
import { renderL2Workspace } from '../studio/modules/settings/views.mjs';
import { createCustomRuntime } from '../user/src/core/runtime-ctx.mjs';
import { createMetricsQuotaModule } from '../user/src/modules/metrics-quota.mjs';
import { createOverviewPanelModule } from '../user/src/modules/overview-panel.mjs';
import { saveQuotaState, loadQuotaState } from '../studio/daemon/opus-gate-service.mjs';
import { collectStudioOverview } from '../core/daemon/remote/studio-bridge.mjs';
import { renderOverviewPanel as renderRemoteOverviewPanel } from '../remote/pwa/src/overview-panel.mjs';
import { renderComposerFooterBar } from '../remote/pwa/src/composer-bar.mjs';

test('quotaDisplayMode defaults to used and sanitizes invalid values', () => {
  assert.equal(DEFAULT_STUDIO_PREFS.quotaDisplayMode, 'used');
  assert.equal(sanitizeStudioPrefs({}).quotaDisplayMode, 'used');
  assert.equal(sanitizeStudioPrefs({ quotaDisplayMode: 'used' }).quotaDisplayMode, 'used');
  assert.equal(sanitizeStudioPrefs({ quotaDisplayMode: 'remaining' }).quotaDisplayMode, 'remaining');
  assert.equal(sanitizeStudioPrefs({ quotaDisplayMode: 'bogus' }).quotaDisplayMode, 'used');
});

test('renderL2Workspace includes quotaDisplayMode segmented control', () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const doc = dom.window.document;
  try {
    const host = doc.createElement('div');
    host.appendChild(
      renderL2Workspace(
        {
          ...DEFAULT_STUDIO_PREFS,
          quotaDisplayMode: 'remaining',
        },
        { modules: { claudeUxContextRing: true } },
        { state: {}, L: (zh) => zh, doc }
      )
    );
    assert.ok(host.querySelector('[data-ms-seg-key="quotaDisplayMode"][data-ms-seg-val="used"]'));
    assert.ok(host.querySelector('[data-ms-seg-key="quotaDisplayMode"][data-ms-seg-val="remaining"][aria-checked="true"]'));
    assert.match(host.textContent || '', /额度显示方式/);
  } finally {
    dom.window.close();
  }
});

test('studioPrefs syncs data-agy-quota-display and desktop quota views update live', () => {
  const dom = new JSDOM(
    '<!doctype html><html><body><div data-testid="overview-panel"><div class="overflow-y-auto"><div id="ag-claude-ov-sections"></div></div></div></body></html>',
    { url: 'http://localhost/' }
  );
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevCustomEvent = globalThis.CustomEvent;
  const prevLocalStorage = globalThis.localStorage;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;

  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.CustomEvent = dom.window.CustomEvent;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.requestAnimationFrame = () => 0;
  globalThis.cancelAnimationFrame = () => {};

  const events = [];
  dom.window.addEventListener('agy:quota-display-mode-changed', (e) => {
    events.push(e.detail?.mode);
  });

  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { ...DEFAULT_STUDIO_PREFS } });
  const rt = createCustomRuntime({ modules: { i18n: true, claudeUxContextRing: true, claudeUxOverviewPanel: true } });
  const mq = createMetricsQuotaModule(rt);
  const ov = createOverviewPanelModule(rt, mq);

  try {
    assert.equal(dom.window.document.documentElement.getAttribute('data-agy-quota-display'), 'used');

    const sampleGroups = [
      {
        displayName: 'Gemini Models',
        buckets: [{ window: '5h', remainingFraction: 0.7 }],
      },
      {
        displayName: 'Other Models',
        buckets: [{ window: 'weekly', remainingFraction: 0.05 }],
      },
    ];
    rt.state.cachedQuotaGroups = sampleGroups;
    rt.state.quotaPopoverOpen = true;

    // 1. Default 'used' mode
    mq.renderQuotaPopoverBody();
    const pop = dom.window.document.getElementById('ag-claude-quota-popover');
    assert.ok(pop);
    assert.match(pop.innerHTML, /套餐使用限额/);
    assert.match(pop.innerHTML, /<span class="ag-qp-pct">30%<\/span>/);
    assert.match(pop.innerHTML, /width:\s*30(?:\.0)?%/);
    assert.match(mq.formatRingQuotaSummary(sampleGroups), /5h 30%/);

    ov.renderOverviewPanel(true);
    const ovEl = dom.window.document.getElementById('ag-claude-ov-sections');
    assert.match(ovEl.innerHTML, /30% 已用/);
    assert.match(ovEl.innerHTML, /width:\s*95(?:\.0)?%;\s*background:\s*(?:#DC2626|rgb\(220,\s*38,\s*38\))/i);
    assert.match(ovEl.innerHTML, /<span class="ag-ov-mini-pct">95%<\/span>/);
    const usedLitSegs = [...ovEl.querySelectorAll('.ag-ov-seg')].filter((el) =>
      String(el.style.background || el.getAttribute('style') || '').includes('var(--ag-ov-blue')
    ).length;
    assert.equal(usedLitSegs, 6);

    // 2. Switch to 'remaining' mode via studioPrefs.patch -> live DOM update
    studioPrefs.patch({ quotaDisplayMode: 'remaining' }, { skipDaemon: true });
    assert.equal(dom.window.document.documentElement.getAttribute('data-agy-quota-display'), 'remaining');
    assert.deepEqual(events.slice(-1), ['remaining']);

    assert.match(pop.innerHTML, /套餐可用额度/);
    assert.match(pop.innerHTML, /<span class="ag-qp-pct">70% 可用<\/span>/);
    assert.match(pop.innerHTML, /width:\s*70(?:\.0)?%/);
    assert.match(mq.formatRingQuotaSummary(sampleGroups), /5h 70%可用/);

    assert.match(ovEl.innerHTML, /70% 可用/);
    const remLitSegs = [...ovEl.querySelectorAll('.ag-ov-seg')].filter((el) =>
      String(el.style.background || el.getAttribute('style') || '').includes('var(--ag-ov-blue')
    ).length;
    assert.equal(remLitSegs, 14);
    // Low remaining (5% left = 95% used) keeps red severity warning color while showing 5% bar
    assert.match(ovEl.innerHTML, /width:\s*5(?:\.0)?%;\s*background:\s*(?:#DC2626|rgb\(220,\s*38,\s*38\))/i);
    assert.match(ovEl.innerHTML, /<span class="ag-ov-mini-pct">5%<\/span>/);
  } finally {
    ov.dispose();
    mq.dispose();
    studioPrefs.dispose?.();
    dom.window.close();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.CustomEvent = prevCustomEvent;
    globalThis.localStorage = prevLocalStorage;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
  }
});

test('tri-pool quota: replaces Claude / GPT with Claude and integrates official Codex 5h/7d pool across Desktop & daemon sync', async () => {
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div id="antigravity.agentSidePanelInputBox">
        <div class="flex min-w-0 flex-1 items-center">
          <div><button type="button" data-testid="model-selector-trigger">Claude Opus 5.5 (High)</button></div>
        </div>
      </div>
      <div data-testid="overview-panel"><div class="overflow-y-auto"><div id="ag-claude-ov-sections"></div></div></div>
    </body></html>`,
    { url: 'http://localhost/' }
  );
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevCustomEvent = globalThis.CustomEvent;
  const prevLocalStorage = globalThis.localStorage;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;

  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.CustomEvent = dom.window.CustomEvent;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.requestAnimationFrame = () => 0;
  globalThis.cancelAnimationFrame = () => {};

  const savedPayloads = [];
  let codexStatusMock = {
    ok: true,
    officialQuota: {
      available: true,
      planType: 'plus',
      primary: { remainingPct: 80, windowDurationMins: 300, resetsAt: 1900003600 },
      secondary: { usedPercent: 35, windowDurationMins: 10080, resetsAt: 1900500000 },
    },
  };
  dom.window.__agProjectCall = async (action, payload) => {
    if (action === 'codex.status' || action === 'getCodexStatus') return codexStatusMock;
    if (action === 'opus.quota.save' || action === 'saveQuotaState') {
      savedPayloads.push(payload);
      return { ok: true };
    }
    return { ok: true };
  };

  const ib = dom.window.document.getElementById('antigravity.agentSidePanelInputBox');
  ib.__reactFiber$q = {
    memoizedProps: {
      quotaSvc: {
        userTier: { id: 'pro', name: 'Google AI Pro' },
        retrieveUserQuotaSummary: async () => ({
          groups: [
            { displayName: 'Gemini Models', buckets: [{ window: '5h', remainingFraction: 0.9 }] },
            { displayName: 'Claude and GPT models', buckets: [{ window: '5h', remainingFraction: 0.7 }] },
          ],
        }),
      },
    },
  };

  const rtEn = createCustomRuntime({ modules: { i18n: false, claudeUxContextRing: true, claudeUxOverviewPanel: true } });
  const mqEn = createMetricsQuotaModule(rtEn);
  const ovEn = createOverviewPanelModule(rtEn, mqEn);

  try {
    // 1. Localization of legacy Claude / GPT and Codex names
    assert.equal(mqEn.localizeGroupShortName('Claude and GPT models'), 'Claude');
    assert.equal(mqEn.localizeGroupShortName('Claude & GPT'), 'Claude');
    assert.equal(mqEn.localizeGroupShortName('GPT (Plus)'), 'GPT (Plus)');
    assert.equal(mqEn.localizeGroupShortName('Codex'), 'GPT');

    // 2. buildCodexQuotaGroup validation & mapping
    assert.equal(mqEn.buildCodexQuotaGroup(null), null);
    assert.equal(mqEn.buildCodexQuotaGroup({ available: false, primary: { remainingPct: 90 } }), null);
    assert.equal(mqEn.buildCodexQuotaGroup({ available: true, primary: null, secondary: null }), null);
    const builtNoPlan = mqEn.buildCodexQuotaGroup({
      available: true,
      planType: '',
      primary: { remainingPct: 0, windowDurationMins: 300, resetsAt: 1900001000 },
    });
    assert.equal(builtNoPlan?.displayName, 'GPT (Codex)');
    assert.equal(builtNoPlan?.source, 'codex');
    assert.equal(builtNoPlan?.buckets[0]?.remainingFraction, 0);

    // 3. Fetch native Antigravity + official Codex 3rd pool & preserve across native refreshes
    await mqEn.fetchQuotaSummary(true);
    await mqEn.fetchCodexQuotaGroup(true);
    assert.deepEqual(
      rtEn.state.cachedQuotaGroups.map((g) => [g.displayName, g.source || 'native']),
      [
        ['Gemini Models', 'native'],
        ['Claude and GPT models', 'native'],
        ['GPT (Plus)', 'codex'],
      ]
    );

    // Native refresh must never drop the 3rd Codex pool
    await mqEn.fetchQuotaSummary(true);
    assert.equal(rtEn.state.cachedQuotaGroups.length, 3);
    assert.equal(rtEn.state.cachedQuotaGroups[2].source, 'codex');

    // 4. Default pool routing excludes Codex from Claude matching, and routes Codex/GPT models to Codex
    assert.equal(mqEn.detectDefaultGroupIndex(rtEn.state.cachedQuotaGroups), 1);
    const trigger = dom.window.document.querySelector('button[data-testid="model-selector-trigger"]');
    trigger.textContent = 'GPT-5.2 Codex';
    assert.equal(mqEn.detectDefaultGroupIndex(rtEn.state.cachedQuotaGroups), 2);

    // 5. Desktop Popover & Overview Panel render 3 pools with emerald (#10A37F) accent + used/remaining parity
    rtEn.state.quotaPopoverOpen = true;
    mqEn.renderQuotaPopoverBody();
    const pop = dom.window.document.getElementById('ag-claude-quota-popover');
    assert.deepEqual(
      [...pop.querySelectorAll('.ag-qp-tab')].map((el) => el.textContent.trim()),
      ['Gemini', 'Claude', 'GPT (Plus)']
    );
    assert.equal(pop.querySelector('.ag-qp-tab[data-active="true"]')?.textContent.trim(), 'GPT (Plus)');
    assert.match(pop.innerHTML, /#10A37F|rgb\(16,\s*163,\s*127\)/i);
    assert.match(pop.innerHTML, /width:\s*20(?:\.0)?%/);
    assert.match(pop.innerHTML, /width:\s*35(?:\.0)?%/);

    ovEn.renderOverviewPanel(true);
    const ovEl = dom.window.document.getElementById('ag-claude-ov-sections');
    const boxes = [...ovEl.querySelectorAll('.ag-ov-quota-box')];
    assert.equal(boxes.length, 4, 'renders GPT (Plus) 5h/Weekly + Gemini 5h + Claude 5h as core pools');
    assert.match(boxes[0].querySelector('.ag-ov-qtitle')?.textContent || '', /^GPT \(Plus\) · 5h$/);
    assert.match(boxes[0].querySelector('.ag-ov-qpct')?.textContent || '', /20% used/);
    assert.match(boxes[1].querySelector('.ag-ov-qtitle')?.textContent || '', /^GPT \(Plus\) · Weekly$/);
    assert.match(boxes[1].querySelector('.ag-ov-qpct')?.textContent || '', /35% used/);
    assert.match(boxes[0].querySelectorAll('.ag-ov-seg')[0]?.style.background || '', /#10A37F|rgb\(16,\s*163,\s*127\)/i);

    // Toggle remaining mode
    dom.window.document.documentElement.setAttribute('data-agy-quota-display', 'remaining');
    mqEn.renderQuotaPopoverBody();
    ovEn.renderOverviewPanel(true);
    assert.match(pop.innerHTML, /80% left/);
    assert.match(ovEl.innerHTML, /80% left/);

    // 6. Daemon sync sends separate claude & codex pools without collision
    const lastSaved = savedPayloads[savedPayloads.length - 1];
    assert.ok(lastSaved);
    assert.equal(lastSaved.claude.fiveHourRemainingPct, 70);
    assert.equal(lastSaved.gemini.fiveHourRemainingPct, 90);
    assert.equal(lastSaved.codex.fiveHourRemainingPct, 80);
    assert.equal(lastSaved.codex.weeklyRemainingPct, 65);
    assert.equal(lastSaved.codexPlanType, 'plus');

    // 7. When agy:codex-status-updated fires with available: false, strips 3rd Codex pool cleanly
    codexStatusMock = { ok: true, officialQuota: { available: false, reason: 'third_party_relay' } };
    dom.window.dispatchEvent(new dom.window.CustomEvent('agy:codex-status-updated'));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(rtEn.state.cachedQuotaGroups.length, 2);
    assert.equal(rtEn.state.cachedQuotaGroups.some((g) => g.source === 'codex'), false);
    assert.deepEqual(
      [...pop.querySelectorAll('.ag-qp-tab')].map((el) => el.textContent.trim()),
      ['Gemini', 'Claude']
    );
    const clearedSaved = savedPayloads[savedPayloads.length - 1];
    assert.equal(clearedSaved.codex.fiveHourRemainingPct, null);
    assert.equal(clearedSaved.codexPlanType, '');

    // 8. ZH localization check for legacy Claude & GPT label
    const rtZh = createCustomRuntime({ modules: { i18n: true, claudeUxContextRing: true, claudeUxOverviewPanel: true } });
    const mqZh = createMetricsQuotaModule(rtZh);
    try {
      assert.equal(mqZh.localizeGroupShortName('Claude and GPT models'), 'Claude 模型');
    } finally {
      mqZh.dispose();
    }
  } finally {
    ovEn.dispose();
    mqEn.dispose();
    dom.window.close();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.CustomEvent = prevCustomEvent;
    globalThis.localStorage = prevLocalStorage;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
  }
});

test('opus-gate-service, studio-bridge & Remote PWA preserve optional 3rd Codex quota pool safely', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-quota-bridge-'));
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/' });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;

  try {
    const quotaStateFile = path.join(tmpRoot, 'quota-state.json');
    const nativeProjectsDir = path.join(tmpRoot, 'projects');
    const convWtDir = path.join(tmpRoot, 'conv-wt');
    fs.mkdirSync(nativeProjectsDir, { recursive: true });
    fs.mkdirSync(convWtDir, { recursive: true });

    // 1. Daemon persistence preserves codex + codexPlanType
    saveQuotaState(
      {
        tierName: 'Pro',
        claude: { fiveHourRemainingPct: 82, weeklyRemainingPct: 90 },
        gemini: { fiveHourRemainingPct: 95, weeklyRemainingPct: 88 },
        codex: { fiveHourRemainingPct: 75, weeklyRemainingPct: 60, fiveHourResetSec: 1900003600 },
        codexPlanType: 'pro',
      },
      { quotaStateFile }
    );
    const loaded = loadQuotaState({ quotaStateFile });
    assert.equal(loaded.codex.fiveHourRemainingPct, 75);
    assert.equal(loaded.codex.weeklyRemainingPct, 60);
    assert.equal(loaded.codex.fiveHourResetSec, 1900003600);
    assert.equal(loaded.codexPlanType, 'pro');

    // 2. studio-bridge includes codex when finite, omits when absent
    const ovWithCodex = await collectStudioOverview(
      {},
      {
        authorizedDirs: [],
        nativeProjectsDir,
        convWtDir,
        quotaOpts: { quotaStateFile },
        collectUsageStatsAsync: async () => ({ ok: true, days: [] }),
      }
    );
    assert.equal(ovWithCodex.quota.codex.fiveHourRemainingPct, 75);
    assert.equal(ovWithCodex.quota.codexPlanType, 'pro');

    saveQuotaState(
      {
        tierName: 'Pro',
        claude: { fiveHourRemainingPct: 82, weeklyRemainingPct: 90 },
        gemini: { fiveHourRemainingPct: 95, weeklyRemainingPct: 88 },
      },
      { quotaStateFile }
    );
    const ovWithoutCodex = await collectStudioOverview(
      {},
      {
        authorizedDirs: [],
        nativeProjectsDir,
        convWtDir,
        quotaOpts: { quotaStateFile },
        collectUsageStatsAsync: async () => ({ ok: true, days: [] }),
      }
    );
    assert.equal('codex' in ovWithoutCodex.quota, false);
    assert.equal('codexPlanType' in ovWithoutCodex.quota, false);

    // 3. Remote PWA overview-panel & composer-bar render 3rd pool when present, 2 pools when absent
    const doc = dom.window.document;
    const ovHost3 = doc.createElement('div');
    renderRemoteOverviewPanel(ovHost3, {
      overview: { quota: ovWithCodex.quota, projects: [], worktreeByCid: {}, todayUsage: { totalTokens: 0, requests: 0 } },
    });
    assert.deepEqual(
      [...ovHost3.querySelectorAll('.rc-ov-pool-name')].map((el) => el.textContent),
      ['Claude', 'Gemini', 'GPT (Pro)']
    );

    const ovHost2 = doc.createElement('div');
    renderRemoteOverviewPanel(ovHost2, {
      overview: { quota: ovWithoutCodex.quota, projects: [], worktreeByCid: {}, todayUsage: { totalTokens: 0, requests: 0 } },
    });
    assert.deepEqual(
      [...ovHost2.querySelectorAll('.rc-ov-pool-name')].map((el) => el.textContent),
      ['Claude', 'Gemini']
    );

    const footer = doc.createElement('div');
    const modelPop = doc.createElement('div');
    const ctxPop = doc.createElement('div');
    renderComposerFooterBar(
      { composerFooter: footer, modelPopover: modelPop, contextPopover: ctxPop },
      {
        catalog: { families: [], selected: { baseName: 'GPT-5.2 Codex', effort: 'High', displayEffort: 'High', value: 301 } },
        contextPopoverOpen: true,
        quota: ovWithCodex.quota,
        canWrite: true,
        online: true,
        hasSelection: true,
      }
    );
    assert.match(footer.textContent, /GPT 5h 75%/);
    assert.match(ctxPop.textContent, /GPT \(Pro\) 剩余限额/);
  } finally {
    dom.window.close();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('codex quota race & daemon sync: agy:codex-status-updated invalidates stale in-flight OAuth probe, reset-only changes sync, and sole-pool removal clears daemon state', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevCustomEvent = globalThis.CustomEvent;
  const prevLocalStorage = globalThis.localStorage;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;

  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.CustomEvent = dom.window.CustomEvent;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.requestAnimationFrame = () => 0;
  globalThis.cancelAnimationFrame = () => {};

  const savedPayloads = [];
  const codexResolvers = [];
  dom.window.__agProjectCall = async (action, payload) => {
    if (action === 'codex.status' || action === 'getCodexStatus') {
      return new Promise((resolve) => {
        codexResolvers.push({ payload, resolve });
      });
    }
    if (action === 'opus.quota.save' || action === 'saveQuotaState') {
      savedPayloads.push(payload);
      return { ok: true };
    }
    return { ok: true };
  };

  const rt = createCustomRuntime({ modules: { i18n: false, claudeUxContextRing: true, claudeUxOverviewPanel: false } });
  const mq = createMetricsQuotaModule(rt);

  try {
    // 1. Start slow in-flight OAuth probe (#1), then immediately switch channel -> fires forced probe (#2)
    const p1 = mq.fetchCodexQuotaGroup(false);
    assert.equal(codexResolvers.length, 1);

    dom.window.dispatchEvent(new dom.window.CustomEvent('agy:codex-status-updated'));
    assert.equal(codexResolvers.length, 2, 'forced refresh launches a new request instead of joining stale in-flight');
    assert.equal(codexResolvers[1].payload?.forceRefresh, true);

    // #2 resolves first as relay (unavailable), then #1 resolves late with stale OAuth quota
    codexResolvers[1].resolve({ ok: true, officialQuota: { available: false, reason: 'third_party_relay' } });
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 10));

    codexResolvers[0].resolve({
      ok: true,
      officialQuota: {
        available: true,
        planType: 'pro',
        primary: { remainingPct: 99, windowDurationMins: 300, resetsAt: 1900001111 },
      },
    });
    await p1;
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(rt.state.cachedCodexQuotaGroup, null, 'stale in-flight OAuth probe must not overwrite relay state');
    assert.equal(rt.state.cachedQuotaGroups, null, 'stale probe must not resurrect Codex group');
    assert.equal(savedPayloads.length, 0, 'cold empty state does not overwrite daemon');

    // 2. Sole Codex group becomes active, then reset-only timestamp change triggers opus.quota.save
    const p3 = mq.fetchCodexQuotaGroup(true);
    assert.equal(codexResolvers.length, 3);
    codexResolvers[2].resolve({
      ok: true,
      officialQuota: {
        available: true,
        planType: 'plus',
        primary: { remainingPct: 80, windowDurationMins: 300, resetsAt: 1900003600 },
        secondary: { remainingPct: 60, windowDurationMins: 10080, resetsAt: 1900500000 },
      },
    });
    await p3;
    assert.equal(savedPayloads.length, 1);
    assert.equal(savedPayloads[0].codex.fiveHourResetSec, 1900003600);
    assert.equal(savedPayloads[0].codex.weeklyResetSec, 1900500000);

    // Same pcts (80 / 60), ONLY resetsAt changed -> must still sync to daemon
    const p4 = mq.fetchCodexQuotaGroup(true);
    assert.equal(codexResolvers.length, 4);
    codexResolvers[3].resolve({
      ok: true,
      officialQuota: {
        available: true,
        planType: 'plus',
        primary: { remainingPct: 80, windowDurationMins: 300, resetsAt: 1900021600 },
        secondary: { remainingPct: 60, windowDurationMins: 10080, resetsAt: 1900586400 },
      },
    });
    await p4;
    assert.equal(savedPayloads.length, 2, 'reset-timestamp-only change pushes updated quota-state');
    assert.equal(savedPayloads[1].codex.fiveHourResetSec, 1900021600);
    assert.equal(savedPayloads[1].codex.weeklyResetSec, 1900586400);

    // 3. Removing the sole Codex pool sends an empty snapshot to clear daemon/Remote state
    dom.window.dispatchEvent(new dom.window.CustomEvent('agy:codex-status-updated'));
    assert.equal(codexResolvers.length, 5);
    codexResolvers[4].resolve({ ok: true, officialQuota: { available: false, reason: 'third_party_relay' } });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(rt.state.cachedQuotaGroups, []);
    assert.equal(savedPayloads.length, 3, 'removing sole Codex group pushes empty snapshot to clear daemon/Remote');
    assert.equal(savedPayloads[2].codex.fiveHourRemainingPct, null);
    assert.equal(savedPayloads[2].codex.weeklyRemainingPct, null);
    assert.equal(savedPayloads[2].codex.fiveHourResetSec, null);
    assert.equal(savedPayloads[2].codexPlanType, '');
  } finally {
    mq.dispose();
    dom.window.close();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.CustomEvent = prevCustomEvent;
    globalThis.localStorage = prevLocalStorage;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
  }
});
