import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO = path.resolve(__dirname, '..');

function withDomGlobals(dom, fn) {
  const keys = [
    'window',
    'document',
    'location',
    'navigator',
    'localStorage',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'CustomEvent',
    'Event',
    'MouseEvent',
    'KeyboardEvent',
  ];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const k of keys) {
    const v = dom.window[k];
    if (v !== undefined) {
      const val = typeof v === 'function' && (k === 'requestAnimationFrame' || k === 'cancelAnimationFrame')
        ? v.bind(dom.window)
        : v;
      Object.defineProperty(globalThis, k, {
        value: val,
        configurable: true,
        writable: true,
      });
    }
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const k of keys) {
        const desc = prev.get(k);
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete globalThis[k];
      }
      dom.window.close();
    });
}

test('computeSidebarProjectAllocation balances 4/8 budgets, protects priority chats & honors overrides', async () => {
  const { computeSidebarProjectAllocation } = await import(
    pathToFileURL(path.join(REPO, 'user', 'src', 'modules', 'sidebar-projects.mjs')).href
  );

  const mkChats = (prefix, count, overrides = {}) =>
    Array.from({ length: count }, (_, i) => ({
      id: `${prefix}-${i + 1}`,
      title: `${prefix} Chat ${i + 1}`,
      updatedAt: 1000 - i * 10,
      status: overrides[i] || null,
    }));

  // 1. Asymmetric counts: 1 + 1 + 1 + 25 under 4/8 -> 1, 1, 1, 4 (total 7 <= 8)
  const asym = computeSidebarProjectAllocation(
    [
      { id: 'levi', collapsed: false, expandedOverride: false, chats: mkChats('levi', 1) },
      { id: 'cluster', collapsed: false, expandedOverride: false, chats: mkChats('cluster', 1) },
      { id: 'sscl', collapsed: false, expandedOverride: false, chats: mkChats('sscl', 1) },
      { id: 'maga', collapsed: false, expandedOverride: false, chats: mkChats('maga', 25) },
    ],
    { maxPerProject: 4, maxTotal: 8 }
  );
  assert.deepEqual(
    asym.items.map((x) => x.visibleChats.length),
    [1, 1, 1, 4]
  );
  assert.equal(asym.items[3].hiddenCount, 21);
  assert.equal(asym.totalVisible, 7);

  // 2. Multi-large projects: 25 + 8 + 6 under 4/8 -> 3 + 3 + 2 = 8 (fair water-filling)
  const multi = computeSidebarProjectAllocation(
    [
      { id: 'maga', collapsed: false, expandedOverride: false, chats: mkChats('maga', 25) },
      { id: 'sscl', collapsed: false, expandedOverride: false, chats: mkChats('sscl', 8) },
      { id: 'levi', collapsed: false, expandedOverride: false, chats: mkChats('levi', 6) },
    ],
    { maxPerProject: 4, maxTotal: 8 }
  );
  assert.deepEqual(
    multi.items.map((x) => x.visibleChats.length),
    [3, 3, 2]
  );
  assert.equal(multi.totalVisible, 8);

  // 3. Priority protection: activeId & pending/running in tail are promoted into the 4 visible slots
  const prio = computeSidebarProjectAllocation(
    [
      {
        id: 'maga',
        collapsed: false,
        expandedOverride: false,
        chats: mkChats('maga', 10, { 7: { kind: 'pending', subkind: 'terminal' }, 9: { kind: 'running', subkind: 'orbit' } }),
      },
    ],
    { maxPerProject: 4, maxTotal: 8, activeId: 'maga-6' }
  );
  assert.deepEqual(
    prio.items[0].visibleChats.map((c) => c.id),
    ['maga-1', 'maga-6', 'maga-8', 'maga-10']
  );

  // 4. Collapsed consumes 0 budget; expandedOverride shows all without starving siblings
  const ovr = computeSidebarProjectAllocation(
    [
      { id: 'col', collapsed: true, expandedOverride: false, chats: mkChats('col', 12) },
      { id: 'exp', collapsed: false, expandedOverride: true, chats: mkChats('exp', 7) },
      { id: 'sib', collapsed: false, expandedOverride: false, chats: mkChats('sib', 5) },
    ],
    { maxPerProject: 4, maxTotal: 8 }
  );
  assert.equal(ovr.items[0].visibleChats.length, 0);
  assert.equal(ovr.items[1].visibleChats.length, 7);
  assert.equal(ovr.items[2].visibleChats.length, 4);

  // 5. Zero = unlimited
  const unl = computeSidebarProjectAllocation(
    [{ id: 'maga', collapsed: false, expandedOverride: false, chats: mkChats('maga', 12) }],
    { maxPerProject: 0, maxTotal: 0 }
  );
  assert.equal(unl.items[0].visibleChats.length, 12);
  assert.equal(unl.items[0].hiddenCount, 0);
  assert.equal(unl.items[0].canCollapseToCompact, false);

  // 6. Active (running/subagent/pending) + unread + recent (<=24h) weighted allocation under 5/10:
  // Active project gets up to maxPerProject (5) instead of flat equal split with dormant projects (3d-10d stale).
  const nowSec = 1_800_000_000;
  const mkAgedChats = (prefix, agesSec, overrides = {}) =>
    agesSec.map((age, i) => ({
      id: `${prefix}-${i + 1}`,
      title: `${prefix} Chat ${i + 1}`,
      updatedAt: nowSec - age,
      status: overrides[i] || null,
    }));

  const weighted = computeSidebarProjectAllocation(
    [
      {
        id: 'maga',
        collapsed: false,
        expandedOverride: false,
        chats: mkAgedChats('maga', [60, 120, 600, 3600, 7200, 10800, 200000], {
          0: { kind: 'running', subkind: 'subagent' },
          1: { kind: 'unread', subkind: 'dot' },
        }),
      },
      { id: 'opencode', collapsed: false, expandedOverride: false, chats: mkAgedChats('oc', [30 * 3600, 32 * 3600, 40 * 3600]) },
      { id: 'sscl', collapsed: false, expandedOverride: false, chats: mkAgedChats('sscl', [72 * 3600, 90 * 3600, 100 * 3600]) },
      { id: 'xiaomi', collapsed: false, expandedOverride: false, chats: mkAgedChats('xm', [150 * 3600, 160 * 3600]) },
      { id: 'creative', collapsed: false, expandedOverride: false, chats: mkAgedChats('cr', [155 * 3600, 180 * 3600]) },
      { id: 'cluster', collapsed: false, expandedOverride: false, chats: mkAgedChats('cl', [220 * 3600, 240 * 3600]) },
      { id: 'boundary', collapsed: false, expandedOverride: false, chats: mkAgedChats('bd', [260 * 3600]) },
    ],
    { maxPerProject: 5, maxTotal: 10, nowSec }
  );
  assert.deepEqual(
    weighted.items.map((x) => x.visibleChats.length),
    [5, 1, 1, 1, 1, 1, 0]
  );
  assert.equal(weighted.totalVisible, 10);
  assert.equal(weighted.attentionTotal, 2);

  // 7. Two active projects (MAGA + LeVi with subagent/timer) under 5/12 take 5 + 4; dormant projects share remaining 3 by recency
  const dualActive = computeSidebarProjectAllocation(
    [
      {
        id: 'maga',
        collapsed: false,
        expandedOverride: false,
        chats: mkAgedChats('maga', [30, 60, 90, 1200, 7200, 14400, 200000], {
          0: { kind: 'running', subkind: 'orbit' },
          1: { kind: 'running', subkind: 'orbit' },
          2: { kind: 'running', subkind: 'subagent' },
        }),
      },
      {
        id: 'levi',
        collapsed: false,
        expandedOverride: false,
        chats: mkAgedChats('levi', [300, 600, 1000, 12 * 3600, 30 * 3600, 35 * 3600], {
          0: { kind: 'running', subkind: 'subagent' },
          2: { kind: 'running', subkind: 'timer' },
        }),
      },
      { id: 'old-first', collapsed: false, expandedOverride: false, chats: mkAgedChats('of', [260 * 3600, 270 * 3600]) },
      { id: 'mid-1d', collapsed: false, expandedOverride: false, chats: mkAgedChats('m1', [26 * 3600, 30 * 3600]) },
      { id: 'mid-3d', collapsed: false, expandedOverride: false, chats: mkAgedChats('m3', [72 * 3600, 80 * 3600]) },
      { id: 'mid-6d', collapsed: false, expandedOverride: false, chats: mkAgedChats('m6', [150 * 3600, 160 * 3600]) },
    ],
    { maxPerProject: 5, maxTotal: 12, nowSec }
  );
  assert.deepEqual(
    dualActive.items.map((x) => x.visibleChats.length),
    [5, 4, 0, 1, 1, 1],
    'active projects claim 5 + 4 and fresher dormant projects beat older dormant ones even when listed later'
  );

  // 8. Unread chats receive priority protection inside a project & hiddenStatus reports excess unread/running
  const unreadPrio = computeSidebarProjectAllocation(
    [
      {
        id: 'p-unread',
        collapsed: false,
        expandedOverride: false,
        chats: mkAgedChats('u', [60, 120, 180, 240, 300, 360], {
          3: { kind: 'unread', subkind: 'dot' },
          4: { kind: 'unread', subkind: 'dot' },
          5: { kind: 'running', subkind: 'command' },
        }),
      },
    ],
    { maxPerProject: 3, maxTotal: 8, nowSec }
  );
  assert.deepEqual(
    unreadPrio.items[0].visibleChats.map((c) => c.id),
    ['u-4', 'u-5', 'u-6'],
    'running + unread chats beat read idle chats in head'
  );
  assert.deepEqual(unreadPrio.items[0].hiddenStatus, {
    pending: 0,
    pendingSubkind: null,
    running: 0,
    runningSubkind: '',
    unread: 0,
  });

  const excessHidden = computeSidebarProjectAllocation(
    [
      {
        id: 'p-busy',
        collapsed: false,
        expandedOverride: false,
        chats: mkAgedChats('b', [60, 120, 180, 240, 300], {
          0: { kind: 'pending', subkind: 'terminal' },
          1: { kind: 'running', subkind: 'subagent' },
          2: { kind: 'running', subkind: 'timer' },
          3: { kind: 'unread', subkind: 'dot' },
          4: { kind: 'unread', subkind: 'dot' },
        }),
      },
    ],
    { maxPerProject: 2, maxTotal: 8, nowSec }
  );
  assert.deepEqual(excessHidden.items[0].visibleChats.map((c) => c.id), ['b-1', 'b-2']);
  assert.equal(excessHidden.items[0].hiddenStatus.running, 1);
  assert.equal(excessHidden.items[0].hiddenStatus.unread, 2);

  // 9. activeId in an already-visible dormant project does NOT steal extra slots or shift allocation
  const activeStableA = computeSidebarProjectAllocation(
    [
      { id: 'maga', collapsed: false, expandedOverride: false, chats: mkAgedChats('maga', [60, 120, 180, 240, 300, 360], { 0: { kind: 'running', subkind: 'orbit' } }) },
      { id: 'sscl', collapsed: false, expandedOverride: false, chats: mkAgedChats('sscl', [72 * 3600, 80 * 3600, 90 * 3600, 100 * 3600]) },
      { id: 'old', collapsed: false, expandedOverride: false, chats: mkAgedChats('old', [120 * 3600, 130 * 3600, 140 * 3600, 150 * 3600]) },
    ],
    { maxPerProject: 5, maxTotal: 8, activeId: 'maga-1', nowSec }
  );
  const activeStableB = computeSidebarProjectAllocation(
    [
      { id: 'maga', collapsed: false, expandedOverride: false, chats: mkAgedChats('maga', [60, 120, 180, 240, 300, 360], { 0: { kind: 'running', subkind: 'orbit' } }) },
      { id: 'sscl', collapsed: false, expandedOverride: false, chats: mkAgedChats('sscl', [72 * 3600, 80 * 3600, 90 * 3600, 100 * 3600]) },
      { id: 'old', collapsed: false, expandedOverride: false, chats: mkAgedChats('old', [120 * 3600, 130 * 3600, 140 * 3600, 150 * 3600]) },
    ],
    { maxPerProject: 5, maxTotal: 8, activeId: 'sscl-1', nowSec }
  );
  assert.deepEqual(
    activeStableA.items.map((x) => x.visibleChats.length),
    [5, 2, 1]
  );
  assert.deepEqual(
    activeStableB.items.map((x) => x.visibleChats.length),
    [5, 2, 1],
    'clicking an already-visible dormant chat preserves exact slot counts without sidebar jumping'
  );

  // 10. canCollapseToCompact stays true even when chats.length <= maxPerProject if compact mode caps via maxTotal
  const smallOverride = computeSidebarProjectAllocation(
    [
      { id: 'maga', collapsed: false, expandedOverride: false, chats: mkAgedChats('maga', [60, 120, 180, 240, 300, 360], { 0: { kind: 'running', subkind: 'orbit' } }) },
      { id: 'opencode', collapsed: false, expandedOverride: true, chats: mkAgedChats('oc', [30 * 3600, 32 * 3600, 34 * 3600, 36 * 3600, 38 * 3600]) },
      { id: 'sscl', collapsed: false, expandedOverride: false, chats: mkAgedChats('sscl', [72 * 3600, 80 * 3600]) },
    ],
    { maxPerProject: 5, maxTotal: 7, nowSec }
  );
  assert.equal(smallOverride.items[1].visibleChats.length, 5);
  assert.equal(smallOverride.items[1].canCollapseToCompact, true);
  assert.equal(smallOverride.expandedOverrideCount, 1);

  // 11. Active-switch stability regression (verifier fuzz defects):
  // (a) Switching activeId between already-visible rows (running vs recent) NEVER shifts slot counts.
  const fuzzRepro = [
    { id: 'p1', collapsed: false, expandedOverride: false, chats: mkAgedChats('p1', [60, 120, 180, 240, 300], { 0: { kind: 'running', subkind: 'orbit' } }) },
    { id: 'p2', collapsed: false, expandedOverride: false, chats: mkAgedChats('p2', [60, 120, 180, 240, 300], { 0: { kind: 'running', subkind: 'orbit' } }) },
    { id: 'p3', collapsed: false, expandedOverride: false, chats: mkAgedChats('p3', [60, 120, 180, 240, 300]) },
  ];
  const baseCounts = computeSidebarProjectAllocation(fuzzRepro, { maxPerProject: 4, maxTotal: 8, activeId: 'p1-1', nowSec }).items.map((x) => x.visibleChats.length);
  assert.deepEqual(baseCounts, [3, 3, 2]);
  for (const visId of ['p1-1', 'p1-2', 'p1-3', 'p2-1', 'p2-2', 'p3-1', 'p3-2']) {
    const nextCounts = computeSidebarProjectAllocation(fuzzRepro, { maxPerProject: 4, maxTotal: 8, activeId: visId, nowSec }).items.map((x) => x.visibleChats.length);
    assert.deepEqual(nextCounts, baseCounts, `switching activeId to already-visible ${visId} must keep identical slot counts`);
  }

  // (b) activeId on an unread chat (e.g., unfocused window / markedAsUnread) preserves unreadCount & activityScore.
  const unreadActive = [
    { id: 'u1', collapsed: false, expandedOverride: false, chats: mkAgedChats('u1', [60, 120, 180, 240], { 0: { kind: 'unread', subkind: 'dot' } }) },
    { id: 'u2', collapsed: false, expandedOverride: false, chats: mkAgedChats('u2', [60, 120, 180, 240]) },
  ];
  const uaNoActive = computeSidebarProjectAllocation(unreadActive, { maxPerProject: 4, maxTotal: 5, activeId: '', nowSec }).items.map((x) => x.visibleChats.length);
  const uaWithActive = computeSidebarProjectAllocation(unreadActive, { maxPerProject: 4, maxTotal: 5, activeId: 'u1-1', nowSec }).items.map((x) => x.visibleChats.length);
  assert.deepEqual(uaNoActive, [3, 2]);
  assert.deepEqual(uaWithActive, [3, 2], 'activeId on unread chat keeps its unread weight');

  // (c) activeId inside a 0-slot dormant project gets rescued to 1 row without breaking total cap or active projects.
  const rescue = computeSidebarProjectAllocation(
    [
      { id: 'maga', collapsed: false, expandedOverride: false, chats: mkAgedChats('maga', [60, 120, 180, 240, 300, 360], { 0: { kind: 'running', subkind: 'orbit' } }) },
      { id: 'levi', collapsed: false, expandedOverride: false, chats: mkAgedChats('levi', [60, 120, 180, 240], { 0: { kind: 'running', subkind: 'subagent' } }) },
      { id: 'oc', collapsed: false, expandedOverride: false, chats: mkAgedChats('oc', [30 * 3600, 32 * 3600]) },
      { id: 'sscl', collapsed: false, expandedOverride: false, chats: mkAgedChats('sscl', [72 * 3600, 80 * 3600]) },
    ],
    { maxPerProject: 5, maxTotal: 10, activeId: 'sscl-2', nowSec }
  );
  assert.deepEqual(rescue.items.map((x) => x.visibleChats.length), [5, 4, 0, 1]);
  assert.deepEqual(rescue.items[3].visibleChats.map((c) => c.id), ['sscl-2']);
});

test('usage tier classification & logarithmic bar spread differentiate 366k / 36.6M / 1.19B', async () => {
  const { classifyUsageTier, computeLogUsageRatio, createProjectUsageRuntime } = await import(
    pathToFileURL(path.join(REPO, 'studio', 'modules', 'project-usage.mjs')).href
  );
  assert.equal(classifyUsageTier(0), 'none');
  assert.equal(classifyUsageTier(366_000), 'light');
  assert.equal(classifyUsageTier(36_600_000), 'mid');
  assert.equal(classifyUsageTier(120_000_000), 'heavy');
  assert.equal(classifyUsageTier(1_190_000_000), 'flagship');

  const rSmall = computeLogUsageRatio(366_000, 1_190_000_000);
  const rMid = computeLogUsageRatio(36_600_000, 1_190_000_000);
  const rTop = computeLogUsageRatio(1_190_000_000, 1_190_000_000);
  assert.ok(rSmall >= 0.35 && rSmall < rMid && rMid < rTop && rTop === 1);

  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div id="ag-claude-projects-view" data-open="true">
        <span data-ag-proj-total-usage="1" hidden></span>
        <div class="ag-proj-grid">
          <article class="ag-proj-card" data-ag-proj-id="p-small" data-ag-proj-chat-ids="c1">
            <span class="ag-proj-card-usage" data-ag-proj-usage-badge="p-small" hidden></span>
            <span class="ag-proj-card-share" data-ag-proj-usage-share="p-small" hidden></span>
          </article>
          <article class="ag-proj-card" data-ag-proj-id="p-mid" data-ag-proj-chat-ids="c2">
            <span class="ag-proj-card-usage" data-ag-proj-usage-badge="p-mid" hidden></span>
            <span class="ag-proj-card-share" data-ag-proj-usage-share="p-mid" hidden></span>
          </article>
          <article class="ag-proj-card" data-ag-proj-id="p-top" data-ag-proj-chat-ids="c3">
            <span class="ag-proj-card-usage" data-ag-proj-usage-badge="p-top" hidden></span>
            <span class="ag-proj-card-share" data-ag-proj-usage-share="p-top" hidden></span>
          </article>
        </div>
      </div>
    </body></html>`,
    { url: 'http://127.0.0.1/' }
  );

  await withDomGlobals(dom, async () => {
    dom.window.__agProjectCall = async (action) => {
      if (action === 'studio.usage.get' || action === 'getUsageStats') {
        return {
          ok: true,
          byProject: {
            'p-small': { totalTokens: 366_000, requests: 8 },
            'p-mid': { totalTokens: 36_600_000, requests: 90 },
            'p-top': { totalTokens: 1_190_000_000, requests: 2100 },
          },
        };
      }
      return { ok: false };
    };
    const rt = createProjectUsageRuntime({ motionThemes: () => ({ dotColorFor: () => '#388bfd' }) });
    dom.window.dispatchEvent(new dom.window.CustomEvent('agy:projects-rendered'));
    await new Promise((r) => setTimeout(r, 25));

    const smallCard = dom.window.document.querySelector('[data-ag-proj-id="p-small"]');
    const midCard = dom.window.document.querySelector('[data-ag-proj-id="p-mid"]');
    const topCard = dom.window.document.querySelector('[data-ag-proj-id="p-top"]');
    const totalEl = dom.window.document.querySelector('[data-ag-proj-total-usage]');
    assert.equal(smallCard.getAttribute('data-usage-tier'), 'light');
    assert.equal(midCard.getAttribute('data-usage-tier'), 'mid');
    assert.equal(topCard.getAttribute('data-usage-tier'), 'flagship');
    assert.equal(topCard.style.getPropertyValue('--ag-usage-ratio'), '1');
    assert.equal(dom.window.document.querySelector('[data-ag-proj-usage-share="p-small"]').textContent, '<0.1%');
    assert.equal(dom.window.document.querySelector('[data-ag-proj-usage-share="p-mid"]').textContent, '3.0%');
    assert.equal(dom.window.document.querySelector('[data-ag-proj-usage-share="p-top"]').textContent, '97%');
    assert.equal(totalEl.hidden, false);
    assert.match(totalEl.textContent, /1\.23B/);
    rt.dispose();
  });
});

test('studio-prefs supports 3-mode stepStreamMode (inline default) & sidebar project cap prefs', async () => {
  const { DEFAULT_STUDIO_PREFS, sanitizeStudioPrefs } = await import(
    pathToFileURL(path.join(REPO, 'studio', 'shared', 'prefs-schema.mjs')).href
  );
  const { createStudioPrefsRuntime } = await import(
    pathToFileURL(path.join(REPO, 'studio', 'modules', 'studio-prefs.mjs')).href
  );
  const { renderL2Stream, renderL2Workspace } = await import(
    pathToFileURL(path.join(REPO, 'studio', 'modules', 'settings', 'views.mjs')).href
  );

  assert.equal(DEFAULT_STUDIO_PREFS.sidebarProjectCapEnabled, true);
  assert.equal(DEFAULT_STUDIO_PREFS.sidebarProjectMaxPerProject, 4);
  assert.equal(DEFAULT_STUDIO_PREFS.sidebarProjectMaxTotal, 8);

  const sanitized = sanitizeStudioPrefs({
    sidebarProjectCapEnabled: false,
    sidebarProjectMaxPerProject: 0,
    sidebarProjectMaxTotal: 99,
  });
  assert.equal(sanitized.sidebarProjectCapEnabled, false);
  assert.equal(sanitized.sidebarProjectMaxPerProject, 0);
  assert.equal(sanitized.sidebarProjectMaxTotal, 40);

  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/' });
  await withDomGlobals(dom, async () => {
    let verbose = false;
    let baseStepUnfold = true;
    const events = [];
    dom.window.addEventListener('agy:sidebar-cap-prefs-changed', () => events.push('cap'));
    dom.window.__agClaudeUxBridge = {
      getState: () => ({ modules: { claudeUxStepUnfold: baseStepUnfold } }),
      setModule: (k, v) => {
        if (k === 'claudeUxStepUnfold') baseStepUnfold = Boolean(v);
        return true;
      },
      setCjkScale: () => '95',
    };
    dom.window.document.documentElement.__reactFiber$root = {
      memoizedProps: {
        value: {
          getState: () => ({
            getPrefValue: (k) => (k === 'verboseConversationSteps' ? verbose : undefined),
            setPrefValue: async (k, v) => {
              if (k === 'verboseConversationSteps') verbose = Boolean(v);
            },
          }),
        },
      },
    };
    const rootDiv = dom.window.document.createElement('div');
    rootDiv.id = 'root';
    rootDiv.__reactFiber$root = dom.window.document.documentElement.__reactFiber$root;
    dom.window.document.body.appendChild(rootDiv);

    const prefsRt = createStudioPrefsRuntime({});
    assert.equal(prefsRt.getStepStreamMode(), 'inline');
    assert.equal(dom.window.document.documentElement.getAttribute('data-agy-sb-cap'), '1');
    assert.equal(dom.window.document.documentElement.getAttribute('data-agy-sb-cap-per'), '4');
    assert.equal(dom.window.document.documentElement.getAttribute('data-agy-sb-cap-total'), '8');

    await prefsRt.setStepStreamMode('compact');
    assert.equal(prefsRt.getStepStreamMode(), 'compact');
    assert.equal(baseStepUnfold, false);
    assert.equal(verbose, false);

    await prefsRt.setStepStreamMode('verbose');
    assert.equal(prefsRt.getStepStreamMode(), 'verbose');
    assert.equal(baseStepUnfold, true);
    assert.equal(verbose, true);

    await prefsRt.setStepStreamMode('inline');
    assert.equal(prefsRt.getStepStreamMode(), 'inline');
    assert.equal(baseStepUnfold, true);
    assert.equal(verbose, false);

    prefsRt.patch({ sidebarProjectMaxPerProject: 5, sidebarProjectMaxTotal: 10 }, { skipDaemon: true });
    assert.equal(dom.window.document.documentElement.getAttribute('data-agy-sb-cap-per'), '5');
    assert.equal(dom.window.document.documentElement.getAttribute('data-agy-sb-cap-total'), '10');
    assert.ok(events.includes('cap'));

    const streamEl = renderL2Stream(prefsRt.get(), { modules: { claudeUxCodeFold: true } }, { studioPrefs: prefsRt, L: (_zh, en) => en });
    assert.equal(streamEl.querySelector('[data-ms-seg-val="inline"]')?.getAttribute('aria-checked'), 'true');
    assert.ok(streamEl.querySelector('[data-ms-seg-val="compact"]'));
    assert.ok(streamEl.querySelector('[data-ms-seg-val="verbose"]'));
    assert.doesNotMatch(streamEl.textContent || '', /对齐 Remote|Remote-like|matches Remote/i);
    const prevEl = streamEl.querySelector('.agy-ms-stream-preview');
    assert.equal(prevEl?.getAttribute('data-mode'), 'inline');
    assert.equal(prevEl?.getAttribute('data-hide-thinking'), '1');
    assert.ok(streamEl.querySelector('.agy-ms-sp-prose'));
    assert.ok(streamEl.querySelector('.agy-ms-sp-action.is-summary'));
    assert.match(streamEl.textContent || '', /Explored files, Edited file, Ran command · 28s/);
    assert.doesNotMatch(streamEl.textContent || '', /Worked for 28s · Explored/);
    assert.equal(streamEl.querySelector('.agy-ms-sp-think'), null);

    await prefsRt.setStepStreamMode('compact');
    const compactEl = renderL2Stream(prefsRt.get(), { modules: { claudeUxCodeFold: true } }, { studioPrefs: prefsRt, L: (_zh, en) => en });
    assert.equal(compactEl.querySelector('.agy-ms-stream-preview')?.getAttribute('data-mode'), 'compact');
    assert.ok(compactEl.querySelector('.agy-ms-sp-folded-tag'));
    assert.equal(compactEl.querySelector('.agy-ms-sp-detail-box'), null);

    await prefsRt.setStepStreamMode('verbose');
    prefsRt.patch({ hideThinkingProse: false }, { skipDaemon: true });
    const verboseEl = renderL2Stream(prefsRt.get(), { modules: { claudeUxCodeFold: true } }, { studioPrefs: prefsRt, L: (_zh, en) => en });
    const verbosePrev = verboseEl.querySelector('.agy-ms-stream-preview');
    assert.equal(verbosePrev?.getAttribute('data-mode'), 'verbose');
    assert.equal(verbosePrev?.getAttribute('data-hide-thinking'), '0');
    assert.ok(verboseEl.querySelector('.agy-ms-sp-detail-box'));
    assert.ok(verboseEl.querySelector('.agy-ms-sp-think'));
    prefsRt.patch({ hideThinkingProse: true }, { skipDaemon: true });
    await prefsRt.setStepStreamMode('inline');

    const wsHost = dom.window.document.createElement('div');
    wsHost.appendChild(renderL2Workspace(prefsRt.get(), { modules: { claudeUxHideSidebarProjects: false } }, { state: {}, L: (_zh, en) => en }));
    assert.ok(wsHost.querySelector('[data-ms-key="sidebarProjectCapEnabled"]'));
    assert.ok(wsHost.querySelector('[data-ms-seg-key="sidebarProjectMaxPerProject"]'));
    assert.ok(wsHost.querySelector('[data-ms-seg-key="sidebarProjectMaxTotal"]'));

    prefsRt.dispose();
  });
});

test('step-stream keeps prose open while compressing pure-tool worked-for blocks & tagging action cards', async () => {
  const { createStepStreamModule } = await import(
    pathToFileURL(path.join(REPO, 'user', 'src', 'modules', 'step-stream.mjs')).href
  );
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div id="turn-host" data-testid="agent-response">
        <div id="direct-wrap">
          <button id="btn-direct" type="button" data-testid="worked-for-collapsible" aria-expanded="false">Worked for 1m</button>
          <div id="direct-panel"><div class="select-text"><p>Intermediate summary text</p></div></div>
        </div>
        <div id="trailing-host">
          <div class="flex min-w-0 items-center">
            <button id="btn-trailing" type="button" data-testid="worked-for-collapsible" aria-expanded="true">Worked for 2m</button>
            <span class="trailing" data-testid="step-plan-chip">3/3 steps</span>
          </div>
          <div id="trailing-panel"><div class="select-text"><p>Trailing summary text</p></div></div>
        </div>
        <div id="tools-only-wrap">
          <button id="btn-tools" type="button" data-testid="worked-for-collapsible" aria-expanded="false">Worked for 41s</button>
          <div id="tools-panel">
            <div data-step-rows="true">
              <button type="button" data-testid="tool-group-collapsible" aria-expanded="false">Explored files, Ran command</button>
              <button type="button" data-testid="tool-group-collapsible" aria-expanded="false">Edited file</button>
            </div>
          </div>
        </div>
        <div id="tools-cjk-wrap">
          <button id="btn-tools-cjk" type="button" data-testid="worked-for-collapsible" aria-expanded="false"><span class="native-worked-lbl">已工作 42s</span></button>
          <div id="tools-cjk-panel">
            <div data-step-rows="true">
              <button type="button" data-testid="tool-group-collapsible" aria-expanded="false">已探索文件、已运行命令</button>
            </div>
          </div>
        </div>
        <div id="active-tools-wrap">
          <button id="btn-active-tools" type="button" data-testid="worked-for-collapsible" aria-expanded="true">Worked for 9s</button>
          <div id="active-tools-panel">
            <span id="active-ephemeral" data-testid="ephemeral-tool-status">Running build</span>
            <div data-step-rows="true">
              <button type="button" data-testid="tool-group-collapsible" aria-expanded="false">Running build</button>
            </div>
          </div>
        </div>
        <div id="standalone-action-wrap" class="rounded-lg border">
          <button id="btn-ran-card" type="button" aria-expanded="false">Ran build · Exited with code 1</button>
        </div>
        <div id="cjk-action-wrap" class="rounded-lg bg-muted">
          <button id="btn-cjk-ran" type="button" aria-expanded="false">已运行 重新运行构建与全量测试套件</button>
        </div>
        <div id="combo-guard-wrap" class="rounded-lg border">
          <button id="btn-combo-guard" type="button" role="combobox" aria-haspopup="listbox" aria-expanded="false">Model choice</button>
        </div>
        <div data-markdown-root="true">
          <div id="md-btn-wrap" class="rounded-lg border">
            <button id="btn-md-guard" type="button" aria-expanded="false">已运行 Markdown Quoted Block</button>
          </div>
        </div>
      </div>
    </body></html>`,
    { url: 'http://127.0.0.1/', pretendToBeVisual: true }
  );

  await withDomGlobals(dom, async () => {
    const doc = dom.window.document;
    const btnDirect = doc.getElementById('btn-direct');
    const btnTrailing = doc.getElementById('btn-trailing');
    const btnTools = doc.getElementById('btn-tools');
    const btnToolsCjk = doc.getElementById('btn-tools-cjk');
    const btnActiveTools = doc.getElementById('btn-active-tools');
    const btnRan = doc.getElementById('btn-ran-card');
    const btnCjkRan = doc.getElementById('btn-cjk-ran');
    for (const btn of [btnDirect, btnTrailing, btnTools, btnToolsCjk, btnActiveTools]) {
      btn.addEventListener('click', () => {
        const next = btn.getAttribute('aria-expanded') === 'true' ? 'false' : 'true';
        btn.setAttribute('aria-expanded', next);
      });
    }

    const rt = {
      FEAT: { stepUnfold: true, collapseAnim: true, runningTimer: true, codeFold: true },
      L: (_zh, en) => en,
      frame: (fn) => setTimeout(fn, 0),
      isTrustedClick: (e) => Boolean(e && e.__testTrusted),
      state: { disposed: false },
      setLeafText: (el, txt) => {
        if (el.textContent !== txt) el.textContent = txt;
      },
      syncAttrTargetSet: (attr, nextSet) => {
        doc.querySelectorAll(`[${attr}]`).forEach((el) => {
          if (!nextSet.has(el)) el.removeAttribute(attr);
        });
        for (const el of nextSet) el.setAttribute(attr, '1');
      },
    };
    const mod = createStepStreamModule(rt);
    mod.sync();
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(btnDirect.getAttribute('aria-expanded'), 'true', 'direct prose turn auto-expands');
    assert.equal(doc.getElementById('direct-wrap').getAttribute('data-ag-inline-stream'), 'true');
    assert.equal(doc.getElementById('direct-wrap').getAttribute('data-ag-inline-kind'), 'prose');
    assert.equal(doc.getElementById('trailing-host').getAttribute('data-ag-inline-stream'), 'true', 'trailing wrapper marks outer host');

    // Pure-tool block probed & compressed to 1 line with action-first inline summary + duration
    assert.equal(doc.getElementById('tools-only-wrap').getAttribute('data-ag-inline-kind'), 'tools');
    assert.equal(btnTools.getAttribute('aria-expanded'), 'false', 'pure-tool worked block stays compressed');
    assert.equal(btnTools.getAttribute('data-ag-has-summary'), '1');
    assert.equal(
      btnTools.querySelector('.ag-worked-inline-summary')?.textContent,
      'Explored files, Ran command · Edited file · 41s'
    );
    assert.equal(btnToolsCjk.getAttribute('data-ag-has-summary'), '1');
    assert.equal(
      btnToolsCjk.querySelector('.ag-worked-inline-summary')?.textContent,
      '已探索文件、已运行命令 · 42s'
    );
    assert.equal(btnToolsCjk.querySelector('.native-worked-lbl')?.textContent, '已工作 42s', 'native span stays untouched');

    // Mode switch teardown removes data-ag-has-summary cleanly, then restores on re-enable
    rt.FEAT.stepUnfold = false;
    mod.sync();
    assert.equal(btnToolsCjk.hasAttribute('data-ag-has-summary'), false);
    assert.equal(btnToolsCjk.querySelector('.ag-worked-inline-summary'), null);
    rt.FEAT.stepUnfold = true;
    mod.sync();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(btnToolsCjk.getAttribute('data-ag-has-summary'), '1');

    // Active tool-first turn must NOT be sealed as 'tools'; late prose arriving before turn-end collapse keeps it expanded
    assert.equal(doc.getElementById('active-tools-wrap').getAttribute('data-ag-inline-kind'), null);
    assert.equal(btnActiveTools.getAttribute('aria-expanded'), 'true');
    doc.getElementById('active-ephemeral').remove();
    const lateProse = doc.createElement('div');
    lateProse.className = 'select-text';
    lateProse.innerHTML = '<p>Late intermediate brief</p>';
    doc.getElementById('active-tools-panel').appendChild(lateProse);
    btnActiveTools.setAttribute('aria-expanded', 'false');
    mod.handleAriaExpandedMutation(btnActiveTools);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(btnActiveTools.getAttribute('aria-expanded'), 'true', 'late prose turn re-expands cleanly after active tools');
    assert.equal(doc.getElementById('active-tools-wrap').getAttribute('data-ag-inline-kind'), 'prose');

    // Standalone command buttons (border and bg-muted without border) tag btn + collapsed wrapper
    assert.equal(btnRan.getAttribute('data-maga-action-card'), '1');
    assert.equal(doc.getElementById('standalone-action-wrap').hasAttribute('data-maga-action-card'), false);
    assert.equal(doc.getElementById('standalone-action-wrap').getAttribute('data-maga-action-card-wrap'), '1');
    assert.equal(btnCjkRan.getAttribute('data-maga-action-card'), '1');
    assert.equal(doc.getElementById('cjk-action-wrap').hasAttribute('data-maga-action-card'), false);
    assert.equal(doc.getElementById('cjk-action-wrap').getAttribute('data-maga-action-card-wrap'), '1');
    assert.equal(doc.getElementById('btn-combo-guard').hasAttribute('data-maga-action-card'), false);
    assert.equal(doc.getElementById('combo-guard-wrap').hasAttribute('data-maga-action-card-wrap'), false);
    assert.equal(doc.getElementById('btn-md-guard').hasAttribute('data-maga-action-card'), false);
    assert.equal(doc.getElementById('md-btn-wrap').hasAttribute('data-maga-action-card-wrap'), false);

    // Expanding standalone command card removes wrapper flattening attribute
    btnRan.setAttribute('aria-expanded', 'true');
    const expandedOut = doc.createElement('pre');
    expandedOut.textContent = '18 passed';
    doc.getElementById('standalone-action-wrap').appendChild(expandedOut);
    mod.syncCustomDomFlags();
    assert.equal(btnRan.getAttribute('data-maga-action-card'), '1');
    assert.equal(doc.getElementById('standalone-action-wrap').hasAttribute('data-maga-action-card-wrap'), false);

    // Manual user expand on pure-tool block stays open across syncs
    const evTools = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true });
    evTools.__testTrusted = true;
    btnTools.dispatchEvent(evTools);
    assert.equal(btnTools.getAttribute('aria-expanded'), 'true');
    mod.sync();
    assert.equal(btnTools.getAttribute('aria-expanded'), 'true', 'manual user expand on tool block stays open');

    // Simulate turn end collapsing btnTrailing from true -> false (programmatic React state update)
    btnTrailing.setAttribute('aria-expanded', 'false');
    mod.handleAriaExpandedMutation(btnTrailing);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(btnTrailing.getAttribute('aria-expanded'), 'true', 'turn-end auto-collapse snaps back open');

    // Simulate user manual click -> userToggled respected on future syncs
    const ev = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true });
    ev.__testTrusted = true;
    btnTrailing.dispatchEvent(ev);
    assert.equal(btnTrailing.getAttribute('aria-expanded'), 'false');
    mod.sync();
    assert.equal(btnTrailing.getAttribute('aria-expanded'), 'false', 'manual user collapse stays collapsed');

    mod.dispose();
    assert.equal(doc.querySelector('[data-ag-inline-stream]'), null);
    assert.equal(doc.querySelector('[data-ag-inline-worked]'), null);
    assert.equal(doc.querySelector('[data-ag-has-summary]'), null);
    assert.equal(doc.querySelector('.ag-worked-inline-summary'), null);
    assert.equal(doc.querySelector('[data-maga-action-card]'), null);
    assert.equal(doc.querySelector('[data-maga-action-card-wrap]'), null);
    assert.equal(doc.querySelector('[data-maga-running]'), null);
  });
});

test('step-stream unifies standalone l4 div[role="button"] command steps, summaries, running orbit, and guardrails', async () => {
  const { createStepStreamModule } = await import(
    pathToFileURL(path.join(REPO, 'user', 'src', 'modules', 'step-stream.mjs')).href
  );
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div id="pane-root">
        <div id="antigravity.agentSidePanelInputBox">
          <button id="cancel-btn" data-testid="input-cancel-button" type="button">Stop</button>
        </div>
        <div data-testid="agent-response">
          <div id="worked-single-cmd-wrap">
            <button id="btn-worked-single-cmd" type="button" data-testid="worked-for-collapsible" aria-expanded="false">
              <span>已工作 6s</span>
            </button>
            <div id="worked-single-cmd-panel">
              <div id="single-cmd-rows" data-step-rows="true" class="flex flex-col gap-0.5">
                <div class="flex flex-row" data-step-index="41">
                  <div class="min-w-0 grow">
                    <div class="flex flex-col">
                      <div id="standalone-l4-ran" tabindex="0" role="button" aria-expanded="false" class="group flex w-full min-w-0 items-center min-h-8 py-1 px-2 select-none cursor-pointer rounded-lg hover:bg-muted">
                        <div class="flex min-w-0 items-center gap-x-1">
                          <span class="truncate"><span class="shimmer-text-mask"><span class="shimmer-text-content"><span>
                            <div class="flex flex-row items-center gap-1 overflow-hidden whitespace-nowrap text-muted-foreground">
                              <span class="text-muted-foreground">已运行</span>
                              <span class="truncate text-muted-foreground">核验 .githooks 主分支守卫逻辑</span>
                            </div>
                          </span></span></span></span>
                        </div>
                        <div class="flex items-center shrink-0"><svg class="ml-1 h-3.5 w-3.5"></svg></div>
                      </div>
                      <div id="standalone-l4-expanded-out">
                        <div class="select-text"><p>stdout line inside expanded command</p></div>
                        <div class="flex flex-col">
                          <div id="nested-inside-supp" role="button" aria-expanded="false">Nested details</div>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div id="mixed-rows" data-step-rows="true" class="flex flex-col gap-0.5">
            <div class="relative">
              <button id="tg-btn" type="button" data-testid="tool-group-collapsible" aria-expanded="true">已探索文件、已运行命令</button>
              <div id="tg-panel">
                <div class="flex flex-row" data-step-index="50">
                  <div class="min-w-0 grow">
                    <div class="flex flex-col">
                      <div id="substep-inside-tg" role="button" aria-expanded="false" class="group flex w-full min-w-0 items-center min-h-8 py-1 px-2 cursor-pointer rounded-lg">
                        <div><span>已运行</span><span>内部子命令</span></div>
                        <div><svg></svg></div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <div class="flex flex-row" data-step-index="51">
              <div class="min-w-0 grow">
                <div class="debug-wrap">
                  <div class="flex flex-col">
                    <div id="wrapped-l4-en" role="button" aria-expanded="false" class="group flex w-full min-w-0 items-center min-h-8 py-1 px-2 cursor-pointer rounded-lg">
                      <div class="flex min-w-0 items-center gap-x-1">
                        <span class="truncate"><div><span>Ran</span><span>Check git status</span></div></span>
                      </div>
                      <div class="flex items-center shrink-0"><svg></svg></div>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <div class="flex flex-row" data-step-index="52">
              <div class="min-w-0 grow">
                <div class="flex flex-col">
                  <div id="static-l4-row" class="group flex w-full min-w-0 items-center min-h-8 py-1 px-2 select-none">
                    <div class="flex min-w-0 items-center gap-x-1">
                      <span class="truncate"><span class="shimmer-text-mask"><span>已检查只读配置</span></span></span>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <div class="flex flex-row" data-step-index="53">
              <div class="min-w-0 grow">
                <div class="flex flex-col">
                  <div id="running-l4-cmd" role="button" aria-expanded="false" class="group flex w-full min-w-0 items-center min-h-8 py-1 px-2 cursor-pointer rounded-lg">
                    <div class="flex min-w-0 items-center gap-x-1">
                      <span class="truncate"><span class="shimmer-text-mask"><span><div><span id="run-verb">Running</span><span id="run-summary">Verify build suite</span></div></span></span></span>
                    </div>
                    <div id="run-chev-wrap" class="flex items-center shrink-0"><svg></svg></div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </body></html>`,
    { url: 'http://127.0.0.1/', pretendToBeVisual: true }
  );

  await withDomGlobals(dom, async () => {
    const doc = dom.window.document;
    const btnWorked = doc.getElementById('btn-worked-single-cmd');
    btnWorked.addEventListener('click', () => {
      const next = btnWorked.getAttribute('aria-expanded') === 'true' ? 'false' : 'true';
      btnWorked.setAttribute('aria-expanded', next);
    });

    const rt = {
      FEAT: { stepUnfold: true, collapseAnim: true, runningTimer: true, codeFold: true },
      L: (_zh, en) => en,
      frame: (fn) => setTimeout(fn, 0),
      isTrustedClick: (e) => Boolean(e && e.__testTrusted),
      state: { disposed: false },
      setLeafText: (el, txt) => {
        if (el.textContent !== txt) el.textContent = txt;
      },
      syncAttrTargetSet: (attr, nextSet) => {
        doc.querySelectorAll(`[${attr}]`).forEach((el) => {
          if (!nextSet.has(el)) el.removeAttribute(attr);
        });
        for (const el of nextSet) el.setAttribute(attr, '1');
      },
    };
    const mod = createStepStreamModule(rt);
    mod.sync();
    await new Promise((r) => setTimeout(r, 40));

    // Top-level standalone l4 triggers (direct and extra-wrapped) + static row get tagged
    assert.equal(doc.getElementById('standalone-l4-ran').getAttribute('data-maga-step-trigger'), '1');
    assert.equal(doc.getElementById('wrapped-l4-en').getAttribute('data-maga-step-trigger'), '1');
    assert.equal(doc.getElementById('running-l4-cmd').getAttribute('data-maga-step-trigger'), '1');
    assert.equal(doc.getElementById('static-l4-row').getAttribute('data-maga-step-static'), '1');
    assert.equal(doc.getElementById('single-cmd-rows').getAttribute('data-maga-has-tools'), '1');

    // Guardrails: nested supplementaryView triggers and tool-group sub-steps are NEVER tagged
    assert.equal(doc.getElementById('nested-inside-supp').hasAttribute('data-maga-step-trigger'), false);
    assert.equal(doc.getElementById('substep-inside-tg').hasAttribute('data-maga-step-trigger'), false);
    assert.equal(doc.getElementById('substep-inside-tg').hasAttribute('data-maga-action-card'), false);

    // Actively running standalone l4 command receives orbiting dots + elapsed timer before chevron wrap
    const runningEl = doc.getElementById('running-l4-cmd');
    assert.equal(runningEl.getAttribute('data-maga-running'), '1');
    assert.ok(runningEl.querySelector(':scope > .ag-orbit-dots'), 'running standalone step gets orbit spinner');
    const timerEl = runningEl.querySelector(':scope > .ag-elapsed-timer');
    assert.ok(timerEl, 'running standalone step gets elapsed timer');
    assert.equal(timerEl.nextElementSibling, doc.getElementById('run-chev-wrap'));

    // Transitioning English split spans ("Ran" + "Check..." with zero raw whitespace) clears running state cleanly
    doc.getElementById('run-verb').textContent = 'Ran';
    mod.sync();
    assert.equal(runningEl.hasAttribute('data-maga-running'), false);
    assert.equal(runningEl.querySelector(':scope > .ag-orbit-dots'), null);

    // Once turn finishes, pure-tool worked block containing ONLY a standalone l4 command compresses with space-joined summary
    // (and expanded command stdout with .select-text does NOT falsely classify it as prose)
    doc.getElementById('cancel-btn').remove();
    mod.sync();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(doc.getElementById('worked-single-cmd-wrap').getAttribute('data-ag-inline-kind'), 'tools');
    assert.equal(btnWorked.getAttribute('aria-expanded'), 'false');
    assert.equal(
      btnWorked.querySelector('.ag-worked-inline-summary')?.textContent,
      '已运行 核验 .githooks 主分支守卫逻辑 · 6s'
    );

    mod.dispose();
    assert.equal(doc.querySelector('[data-maga-step-trigger]'), null);
    assert.equal(doc.querySelector('[data-maga-step-static]'), null);
  });
});

test('built user/custom.js enforces sidebar 4/8 cap with native Pinned preservation & rich project overview cards', async () => {
  const customJsSrc = readFileSync(path.join(REPO, 'user', 'custom.js'), 'utf8');
  const { JSDOM } = await import('jsdom');
  const nowSec = Math.floor(Date.now() / 1000);
  const mkProjChats = (pid, count) =>
    Array.from({ length: count }, (_, i) => [
      `${pid}-c-${i + 1}`,
      {
        annotations: { title: `${pid} Chat ${i + 1}` },
        lastModifiedTime: { seconds: nowSec - (i + 1) * 60 },
        trajectoryMetadata: { projectId: pid },
        status: i === 0 && pid === 'p-alpha' ? 2 : 1,
      },
    ]);

  const summaries = Object.fromEntries([
    ['pin-1', { annotations: { title: 'Pinned Chat', pinned: true }, lastModifiedTime: { seconds: nowSec - 5 }, status: 1 }],
    ...mkProjChats('p-alpha', 1),
    ...mkProjChats('p-maga', 10),
    ['stand-1', { annotations: { title: 'Standalone One' }, lastModifiedTime: { seconds: nowSec - 120 }, trajectoryMetadata: { projectId: 'outside-of-project' }, status: 1 }],
  ]);

  const dom = new JSDOM(
    `<!doctype html><html><body><div id="root">
      <div class="bg-sidebar">
        <button data-testid="automations-button">Automations</button>
        <a href="/customizations">Skills</a>
        <div class="sb-grand flex-1 overflow-y-auto flex flex-col">
          <div class="sb-parent w-full relative">
            <div data-testid="conversation-list-sidebar">
              <div class="w-full relative" style="height: 300px;">
                <div data-index="0" style="position: sticky; top: 0px;"><div data-testid="section-header" data-title="Pinned">Pinned</div></div>
                <div data-index="1" style="position: absolute; transform: translateY(24px);">
                  <div data-testid="conversation-row-sidebar" data-pinned="true" data-cascade-id="pin-1"><a href="/c/pin-1">Pinned Chat</a></div>
                </div>
                <div data-index="2" style="position: absolute; transform: translateY(60px);">
                  <div data-testid="section-header"><span>Projects</span><button data-testid="sidebar-add-project-button"></button></div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
      <div id="antigravity.agentSidePanelInputBox"><textarea></textarea></div>
    </div></body></html>`,
    { url: 'http://127.0.0.1/', pretendToBeVisual: true, runScripts: 'outside-only' }
  );

  await withDomGlobals(dom, async () => {
    const { window } = dom;
    const doc = window.document;
    const storeState = {
      sidebarProjects: {
        projects: [
          { id: 'p-alpha', name: 'Alpha', folderUris: ['file:///tmp/alpha'], archived: false },
          { id: 'p-maga', name: 'MAGA', folderUris: ['file:///tmp/maga'], archived: false },
        ],
      },
      trajectorySummaries: {
        summaries,
        indexes: {
          pinned: ['pin-1'],
          sidebar: Object.keys(summaries).filter((k) => k !== 'pin-1'),
        },
      },
    };
    doc.querySelector('[data-testid="conversation-list-sidebar"]').firstElementChild.__reactFiber$sb = {
      memoizedProps: {
        sidebarStore: { getState: () => storeState, subscribe: () => () => {}, dispatch: () => {} },
        sidebarRouter: { state: { location: { pathname: '/' } }, navigate: () => {} },
      },
    };
    window.__agProjectCall = async (action) => {
      if (action === 'project.context.list' || action === 'listContexts') {
        return {
          ok: true,
          contexts: {
            '/tmp/maga': { ok: true, gitBranch: 'main', instructions: '# Rules', lastModifiedMs: Date.now() },
          },
          projectMtimes: {},
        };
      }
      return { ok: true };
    };
    window.ctx = { modules: { i18n: true, claudeUxHideSidebarProjects: false, claudeUxProjects: true }, onCleanup: () => {} };
    window.eval(customJsSrc);
    await new Promise((r) => setTimeout(r, 30));

    const sbProjSec = doc.getElementById('ag-claude-sidebar-projects');
    assert.ok(sbProjSec, '#ag-claude-sidebar-projects mounted');
    const magaBlock = sbProjSec.querySelector('[data-proj-id="p-maga"]');
    assert.equal(magaBlock.querySelectorAll('.ag-sbp-row').length, 4, 'caps MAGA at 4 rows');
    assert.match(magaBlock.querySelector('[data-ag-sbp-more-proj]')?.textContent || '', /展开余下 6 条/);
    assert.equal(sbProjSec.querySelectorAll('.ag-sbp-row').length, 6, '1 Alpha + 4 MAGA + 1 standalone');

    // Expand MAGA temporarily
    magaBlock.querySelector('[data-ag-sbp-more-proj]').click();
    await new Promise((r) => setTimeout(r, 110));
    assert.equal(sbProjSec.querySelectorAll('[data-proj-id="p-maga"] .ag-sbp-row').length, 10);

    // Native Pinned stays untouched while index >= 2 is hidden
    assert.equal(doc.querySelector('.sb-parent').getAttribute('data-ag-sb-unified'), 'pinned');
    assert.equal(doc.querySelector('[data-index="1"]').hasAttribute('data-ag-sb-hide-proj'), false);
    assert.equal(doc.querySelector('[data-index="2"]').getAttribute('data-ag-sb-hide-proj'), '1');

    // Open Projects Overview and verify rich status + latest chat + AGENTS chip
    doc.getElementById('ag-claude-projects-nav-btn').click();
    await new Promise((r) => setTimeout(r, 30));
    const ovView = doc.getElementById('ag-claude-projects-view');
    const alphaCard = ovView.querySelector('[data-ag-proj-id="p-alpha"]');
    const magaCard = ovView.querySelector('[data-ag-proj-id="p-maga"]');
    assert.equal(alphaCard.getAttribute('data-status'), 'running');
    assert.ok(alphaCard.getAttribute('data-tone'));
    assert.equal(alphaCard.querySelector('.ag-proj-card-avatar')?.textContent.trim(), 'A');
    assert.equal(magaCard.querySelector('.ag-proj-card-avatar')?.textContent.trim(), 'M');
    assert.ok(magaCard.querySelector('[data-ag-proj-usage-share="p-maga"]'));
    assert.match(alphaCard.querySelector('.ag-proj-card-status')?.textContent || '', /1 运行中/);
    assert.equal(magaCard.querySelector('.ag-proj-card-latest')?.textContent.trim(), 'p-maga Chat 1');
    assert.match(magaCard.textContent, /AGENTS/);
    assert.match(ovView.querySelector('.ag-proj-summary')?.textContent || '', /11 个对话/);
    assert.match(ovView.querySelector('.ag-proj-summary')?.textContent || '', /1 运行中/);

    window.__agClaudeUxDispose();
    assert.equal(doc.getElementById('ag-claude-sidebar-projects'), null);
  });
});

test('sidebar 4/8 cap breaks 0->1 pinned display:none deadlock and transitions 0->1->measured->0 cleanly', async () => {
  const customJsSrc = readFileSync(path.join(REPO, 'user', 'custom.js'), 'utf8');
  const { JSDOM } = await import('jsdom');
  const nowSec = Math.floor(Date.now() / 1000);
  const summaries = {
    'p-maga-c-1': {
      annotations: { title: 'Target Chat', pinned: false },
      lastModifiedTime: { seconds: nowSec - 10 },
      trajectoryMetadata: { projectId: 'p-maga' },
      status: 1,
    },
    'p-maga-c-2': {
      annotations: { title: 'Sibling Chat', pinned: false },
      lastModifiedTime: { seconds: nowSec - 60 },
      trajectoryMetadata: { projectId: 'p-maga' },
      status: 1,
    },
  };

  const dom = new JSDOM(
    `<!doctype html><html><body><div id="root">
      <div class="bg-sidebar">
        <button data-testid="automations-button">Automations</button>
        <a href="/customizations">Skills</a>
        <div class="sb-grand flex-1 overflow-y-auto flex flex-col">
          <div class="sb-parent w-full relative">
            <div data-testid="conversation-list-sidebar">
              <div class="w-full relative" style="height: 0px;">
                <div data-index="0" style="position: absolute; transform: translateY(0px);">
                  <div data-testid="section-header"><span>Projects</span><button data-testid="sidebar-add-project-button"></button></div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
      <div id="antigravity.agentSidePanelInputBox"><textarea></textarea></div>
    </div></body></html>`,
    { url: 'http://127.0.0.1/', pretendToBeVisual: true, runScripts: 'outside-only' }
  );

  await withDomGlobals(dom, async () => {
    const { window } = dom;
    const doc = window.document;
    const listeners = [];
    const storeState = {
      sidebarProjects: {
        projects: [{ id: 'p-maga', name: 'MAGA', folderUris: ['file:///tmp/maga'], archived: false }],
      },
      trajectorySummaries: {
        summaries,
        indexes: { pinned: [], sidebar: ['p-maga-c-1', 'p-maga-c-2'] },
      },
    };
    const listEl = doc.querySelector('[data-testid="conversation-list-sidebar"]').firstElementChild;
    listEl.__reactFiber$sb = {
      memoizedProps: {
        sidebarStore: {
          getState: () => storeState,
          subscribe: (fn) => {
            listeners.push(fn);
            return () => {};
          },
          dispatch: () => {},
        },
        sidebarRouter: { state: { location: { pathname: '/' } }, navigate: () => {} },
      },
    };
    window.__agProjectCall = async () => ({ ok: true, contexts: {}, projectMtimes: {} });
    window.ctx = { modules: { i18n: true, claudeUxHideSidebarProjects: false, claudeUxProjects: true }, onCleanup: () => {} };
    window.eval(customJsSrc);
    await new Promise((r) => setTimeout(r, 30));

    const sbParent = doc.querySelector('.sb-parent');
    const sbProjSec = doc.getElementById('ag-claude-sidebar-projects');
    assert.ok(sbProjSec, '#ag-claude-sidebar-projects mounted');
    assert.equal(sbParent.getAttribute('data-ag-sb-unified'), 'empty', 'starts empty when 0 pinned');
    assert.equal(sbParent.style.getPropertyValue('--ag-sb-pinned-height'), '0px');
    assert.ok(sbProjSec.querySelector('[data-ag-sbp-id="p-maga-c-1"]'));

    // 1. Pin 1 chat while virtualizer keeps Projects at translateY(0px) due to display:none
    summaries['p-maga-c-1'].annotations.pinned = true;
    storeState.trajectorySummaries.indexes.pinned = ['p-maga-c-1'];
    storeState.trajectorySummaries.indexes.sidebar = ['p-maga-c-2'];
    const projWrap = listEl.firstElementChild;
    projWrap.setAttribute('data-index', '3');
    listeners.forEach((fn) => fn());
    await new Promise((r) => setTimeout(r, 120));

    assert.equal(sbParent.getAttribute('data-ag-sb-unified'), 'pinned', 'unlocks empty wrapper in Cap mode when 0->1 pinned');
    const bootH = Number.parseInt(sbParent.style.getPropertyValue('--ag-sb-pinned-height'), 10);
    assert.ok(bootH >= 72, `applies positive bootstrap height >= 72px (got ${bootH})`);
    assert.equal(sbProjSec.querySelector('[data-ag-sbp-id="p-maga-c-1"]'), null, 'pinned chat excluded from sidebar projects list');

    // 2. Virtualizer completes layout and updates Projects translateY to 73px
    projWrap.setAttribute('style', 'position: absolute; transform: translateY(73px);');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(sbParent.getAttribute('data-ag-sb-unified'), 'pinned');
    assert.equal(sbParent.style.getPropertyValue('--ag-sb-pinned-height'), '73px', 'settles to measured translateY once unhidden');

    // 3. Unpin back to 0 -> collapses cleanly back to empty & restores row in sidebar projects
    summaries['p-maga-c-1'].annotations.pinned = false;
    storeState.trajectorySummaries.indexes.pinned = [];
    storeState.trajectorySummaries.indexes.sidebar = ['p-maga-c-1', 'p-maga-c-2'];
    projWrap.setAttribute('data-index', '0');
    projWrap.setAttribute('style', 'position: absolute; transform: translateY(0px);');
    listeners.forEach((fn) => fn());
    await new Promise((r) => setTimeout(r, 120));

    assert.equal(sbParent.getAttribute('data-ag-sb-unified'), 'empty', 'collapses cleanly back to empty when 1->0 unpinned');
    assert.equal(sbParent.style.getPropertyValue('--ag-sb-pinned-height'), '0px');
    assert.ok(sbProjSec.querySelector('[data-ag-sbp-id="p-maga-c-1"]'), 'unpinned chat returns to sidebar projects list');

    window.__agClaudeUxDispose();
    assert.equal(doc.getElementById('ag-claude-sidebar-projects'), null);
  });
});

test('step-stream syncCustomDomFlags caches settled steps on 300-step threads and skips stream scans in composerOnly mode', async () => {
  const { createStepStreamModule } = await import(
    pathToFileURL(path.join(REPO, 'user', 'src', 'modules', 'step-stream.mjs')).href
  );
  const { JSDOM } = await import('jsdom');

  const rowsHtml = [];
  for (let i = 0; i < 300; i += 1) {
    if (i % 3 === 0) {
      rowsHtml.push(`<div data-step-index="${i}"><div data-testid="planner-response-text">Note ${i}</div></div>`);
    } else if (i % 3 === 1) {
      rowsHtml.push(
        `<div data-step-index="${i}"><div><div><div role="button" aria-expanded="false"><div><span>Ran cmd ${i}</span></div></div></div></div></div>`
      );
    } else if (i === 299) {
      rowsHtml.push(
        `<div data-step-index="${i}"><div class="flex-col"><div class="group select-none"><span class="shimmer-text-mask">Running tail</span></div></div></div>`
      );
    } else {
      rowsHtml.push(
        `<div data-step-index="${i}"><button data-testid="tool-group-collapsible">Grouped ${i}</button></div>`
      );
    }
  }
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div id="antigravity.agentSidePanelInputBox"><div><div data-lexical-editor="true"></div></div></div>
      <div data-testid="agent-response"><div data-step-rows="true">${rowsHtml.join('')}</div></div>
    </body></html>`,
    { url: 'http://127.0.0.1/' }
  );

  await withDomGlobals(dom, async () => {
    const doc = dom.window.document;
    const syncAttrTargetSet = (attr, desiredSet) => {
      doc.querySelectorAll(`[${attr}]`).forEach((el) => {
        if (!desiredSet.has(el)) el.removeAttribute(attr);
      });
      for (const el of desiredSet) {
        if (el && el.getAttribute(attr) !== '1') el.setAttribute(attr, '1');
      }
    };
    const mod = createStepStreamModule({
      FEAT: { stepUnfold: false, collapseAnim: false },
      L: (_zh, en) => en,
      frame: (fn) => fn(),
      state: { disposed: false },
      setLeafText: (el, txt) => {
        if (el) el.textContent = txt;
      },
      syncAttrTargetSet,
    });

    // 1. Cold sync classifies all 300 steps accurately
    mod.syncCustomDomFlags();
    assert.equal(doc.querySelectorAll('[data-maga-step-trigger="1"]').length, 100);
    assert.equal(doc.querySelectorAll('[data-maga-step-static="1"]').length, 1);
    assert.equal(doc.querySelectorAll('[data-maga-editor-wrap="1"]').length, 1);

    // 2. Instrument settled steps (0..295) to prove warm sync does zero subtree queries on settled rows
    let settledSubtreeQueries = 0;
    const allStepEls = Array.from(doc.querySelectorAll('[data-step-rows="true"] > [data-step-index]'));
    for (let i = 0; i < 296; i += 1) {
      const el = allStepEls[i];
      const origQs = el.querySelector.bind(el);
      const origQsa = el.querySelectorAll.bind(el);
      el.querySelector = (...a) => {
        settledSubtreeQueries += 1;
        return origQs(...a);
      };
      el.querySelectorAll = (...a) => {
        settledSubtreeQueries += 1;
        return origQsa(...a);
      };
    }

    mod.syncCustomDomFlags();
    assert.equal(settledSubtreeQueries, 0, 'warm sync must skip subtree queries on all 296 settled steps');
    assert.equal(doc.querySelectorAll('[data-maga-step-trigger="1"]').length, 100);
    assert.equal(doc.querySelectorAll('[data-maga-step-static="1"]').length, 1);

    // 3. Streaming tail mutation (step 299 finishes shimmer -> becomes standalone trigger) is picked up immediately
    allStepEls[299].innerHTML =
      '<div><div><div role="button" aria-expanded="false"><div><span>Ran final cmd</span></div></div></div></div>';
    mod.syncCustomDomFlags();
    assert.equal(settledSubtreeQueries, 0);
    assert.equal(doc.querySelectorAll('[data-maga-step-trigger="1"]').length, 101);
    assert.equal(doc.querySelectorAll('[data-maga-step-static="1"]').length, 0);

    // 4. composerOnly mode updates editor wrap while completely skipping stream step queries
    const origDocQsa = doc.querySelectorAll.bind(doc);
    let streamQueries = 0;
    doc.querySelectorAll = (sel) => {
      if (String(sel).includes('data-step-rows') || String(sel).includes('agent-response')) {
        streamQueries += 1;
      }
      return origDocQsa(sel);
    };
    mod.syncCustomDomFlags({ composerOnly: true });
    assert.equal(streamQueries, 0, 'composerOnly mode must not scan stream steps or action cards');
    doc.querySelectorAll = origDocQsa;

    mod.dispose();
  });
});

test('sidebar hide-native-projects stays empty across multi-round virtual-list collapse when pinned/coordinator count is 0', async () => {
  const { createSidebarHideNativeProjects } = await import(
    pathToFileURL(path.join(REPO, 'user', 'src', 'modules', 'sidebar', 'hide-native-projects.mjs')).href
  );
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM(
    `<!doctype html><html><body><div id="root">
      <div class="sb-parent">
        <div data-testid="conversation-list-sidebar">
          <div class="vlist">
            <div data-index="0" style="position: absolute; transform: translateY(0px);">
              <div data-testid="section-header"><span>Projects</span><button data-testid="sidebar-add-project-button"></button></div>
            </div>
          </div>
        </div>
      </div>
      <section id="ag-claude-sidebar-projects"></section>
    </div></body></html>`,
    { url: 'http://127.0.0.1/', pretendToBeVisual: true }
  );

  await withDomGlobals(dom, async () => {
    const doc = dom.window.document;
    const sbParent = doc.querySelector('.sb-parent');
    const scrollBox = doc.querySelector('[data-testid="conversation-list-sidebar"]');
    const vList = scrollBox.firstElementChild;
    const storeState = {
      trajectorySummaries: {
        summaries: { c1: { annotations: { title: 'Chat 1', pinned: false } } },
        indexes: { pinned: [], coordinator: [], sidebar: ['c1'] },
      },
    };
    let scheduledRetryCount = 0;
    let useNullBindings = false;
    const mod = createSidebarHideNativeProjects(
      {
        FEAT: { hideSidebarProjects: false },
        L: (_zh, en) => en,
        state: { disposed: false },
        frame: (fn) => fn(),
        later: () => {
          scheduledRetryCount += 1;
          return scheduledRetryCount;
        },
        cancelLater: () => {},
        syncAttrTargetSet: () => {},
        hooks: {
          isSidebarProjectsCapActive: () => true,
          syncSidebarProjects: () => {},
        },
      },
      {
        findSidebarBindings: () =>
          useNullBindings
            ? null
            : {
                store: { getState: () => storeState },
              },
        getSidebarListHost: (sb) => ({ host: sb?.parentElement || null, container: doc.body }),
        getActiveCascadeId: () => '',
        syncRecentSection: () => {},
      }
    );

    // 1. Initial render with idx=0 (sidebar-add-project-button) collapses wrapper to empty
    mod.syncSidebarHideNativeProjects();
    assert.equal(sbParent.getAttribute('data-ag-sb-unified'), 'empty');
    assert.equal(sbParent.style.getPropertyValue('--ag-sb-pinned-height'), '0px');

    // 2. Simulate viewport collapse: TanStack Virtual unmounts idx=0..9 and leaves only sticky section-header at idx=10
    vList.innerHTML =
      '<div data-index="10" style="position: sticky; top: 0px;"><div data-testid="section-header" data-title="对话"><span>对话</span></div></div>';

    for (let round = 0; round < 5; round += 1) {
      mod.syncSidebarHideNativeProjects();
      assert.equal(sbParent.getAttribute('data-ag-sb-unified'), 'empty', `round ${round} must remain empty`);
      assert.equal(sbParent.style.getPropertyValue('--ag-sb-pinned-height'), '0px');
      assert.equal(scheduledRetryCount, 0, 'must not schedule bootstrap measure retry when empty');
    }
    assert.equal(vList.querySelector('[data-index="10"]').getAttribute('data-ag-sb-hide-proj'), '1');

    // 3. Even if idx=10 temporarily carries a stale translateY(360px) while store confirms 0 pinned/coordinator, stay empty
    vList.querySelector('[data-index="10"]').setAttribute('style', 'position: sticky; top: 0px; transform: translateY(360px);');
    mod.syncSidebarHideNativeProjects();
    assert.equal(sbParent.getAttribute('data-ag-sb-unified'), 'empty');
    assert.equal(sbParent.style.getPropertyValue('--ag-sb-pinned-height'), '0px');
    assert.equal(scheduledRetryCount, 0);

    // 4. Store-absent fallback with sticky idx=10 section-header also stays empty (never jumps to 360px)
    vList.querySelector('[data-index="10"]').setAttribute('style', 'position: sticky; top: 0px;');
    useNullBindings = true;
    for (let round = 0; round < 3; round += 1) {
      mod.syncSidebarHideNativeProjects();
      assert.equal(sbParent.getAttribute('data-ag-sb-unified'), 'empty');
      assert.equal(sbParent.style.getPropertyValue('--ag-sb-pinned-height'), '0px');
      assert.equal(scheduledRetryCount, 0);
    }

    mod.dispose();
  });
});
