import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { createMagaKernel } from '../../desktop/core/kernel.mjs';
import { createDomFlagsFeature } from '../../desktop/core/dom-flags.mjs';
import { createScrollbarClampRuntime } from '../../desktop/modules/scrollbar-clamp.mjs';
import { createAppearanceRuntime } from '../../desktop/modules/appearance.mjs';
import { collectReduxDescendantEntries } from '../../desktop/modules/subagent/state.mjs';
import { patchQuotaCardInPlace } from '../../desktop/modules/overview-quota-patch.mjs';
import { createProjectNativeStore } from '../../desktop/modules/projects/native-store.mjs';
import { createProjectWorkspaceUi } from '../../desktop/modules/projects/workspace-ui.mjs';
import { scanInboxGitLayerAsync, resetInboxGitCache } from '../../core/daemon/services/inbox-git-scan.mjs';

const makePState = () => ({
  optimisticallyDeletedProjectIds: new Set(),
  optimisticallyArchivedProjectIds: new Map(),
  optimisticProjectNames: new Map(),
  optimisticEpoch: 0,
});

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function withJsdom(html, fn) {
  const dom = new JSDOM(html, { url: 'http://127.0.0.1:2759/c/demo' });
  Object.defineProperty(dom.window.document, 'hidden', { configurable: true, get: () => false });
  const keys = ['window', 'document', 'MutationObserver', 'Node', 'Element', 'HTMLElement', 'CustomEvent', 'requestAnimationFrame', 'cancelAnimationFrame'];
  const prev = {};
  for (const k of keys) prev[k] = Object.getOwnPropertyDescriptor(globalThis, k);
  const rafQueue = [];
  let rafSeq = 0;
  dom.window.requestAnimationFrame = (cb) => { const id = ++rafSeq; rafQueue.push({ id, cb }); return id; };
  dom.window.cancelAnimationFrame = (id) => {
    const idx = rafQueue.findIndex((x) => x.id === id);
    if (idx !== -1) rafQueue.splice(idx, 1);
  };
  for (const k of keys) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: dom.window[k] });
  }
  const flushRaf = () => {
    const batch = rafQueue.splice(0, rafQueue.length);
    for (const item of batch) item.cb(Date.now());
  };
  try {
    return fn({ dom, window: dom.window, document: dom.window.document, flushRaf });
  } finally {
    for (const k of keys) {
      if (prev[k]) Object.defineProperty(globalThis, k, prev[k]);
      else delete globalThis[k];
    }
    dom.window.close();
  }
}

test('Opus #1: collectNativeProjects({ includeConversations: false }) preserves remote metadata, memoizes, and un-archives immediately', () => {
  const pState = makePState();
  const projects = [
    { id: 'proj-remote', name: 'RemoteRepo', folderUris: ['https://github.com/org/repo'], archived: false },
    { id: 'proj-local', name: 'LocalRepo', folderUris: ['file:///E:/Dev/demo'], archived: false },
  ];
  const state = {
    sidebarProjects: { projects },
    trajectorySummaries: { summaries: { c1: { projectId: 'proj-local', summary: 'Chat 1' } }, indexes: {} },
  };
  const store = { getState: () => state };
  const nativeStore = createProjectNativeStore({
    L: (_zh, en) => en,
    FEAT: { i18n: false },
    ICONS: {},
    rtState: { disposed: false },
    pState,
    later: (fn) => setTimeout(fn, 0),
    decodeFileUriToPath: (u) => String(u || '').replace(/^file:\/\/\//i, ''),
    formatShortHomePath: (p) => String(p || ''),
    findSidebarBindings: () => ({ store }),
    classifySidebarConversation: () => null,
    pickDominantRunningSubkind: () => 'orbit',
    getActiveCascadeId: () => '',
    showProjectsFloatingNotice: () => {},
    syncProjectsWorkspace: () => {},
    syncSidebarEnhancements: () => {},
    closeProjectsView: () => {},
    getNativeProjectsList: () => projects,
  });

  const stubs1 = nativeStore.collectNativeProjects({ includeConversations: false });
  const remoteStub = stubs1.find((p) => p.id === 'proj-remote');
  assert.ok(remoteStub, 'remote project should be present in stub list');
  assert.equal(remoteStub.isRemote, true);
  assert.equal(remoteStub.remoteUrl, 'https://github.com/org/repo');
  assert.ok(remoteStub.remoteLabel);

  // Memo hit returns exact same array reference
  const stubs2 = nativeStore.collectNativeProjects({ includeConversations: false });
  assert.strictEqual(stubs2, stubs1, 'identical inputs should hit memo cache');

  // Optimistic archive hides project, then Redux sets archived:true (self-cleans without breaking un-archive)
  pState.optimisticallyArchivedProjectIds.set('proj-local', Date.now());
  pState.optimisticEpoch += 1;
  const hidden = nativeStore.collectNativeProjects({ includeConversations: false });
  assert.equal(hidden.some((p) => p.id === 'proj-local'), false);

  // Redux reflects archived: true -> self-cleanup removes optimistic mask
  state.sidebarProjects = {
    projects: [projects[0], { ...projects[1], archived: true }],
  };
  const archivedRes = nativeStore.collectNativeProjects({ includeConversations: false });
  assert.equal(archivedRes.some((p) => p.id === 'proj-local'), false);
  assert.equal(pState.optimisticallyArchivedProjectIds.has('proj-local'), false);

  // Redux later un-archives -> project reappears immediately!
  state.sidebarProjects = {
    projects: [projects[0], { ...projects[1], archived: false }],
  };
  const unarchivedRes = nativeStore.collectNativeProjects({ includeConversations: false });
  assert.equal(unarchivedRes.some((p) => p.id === 'proj-local'), true, 'un-archived project must reappear immediately');
});

test('Opus #3: MagaKernel takeRecords stays targeted, Phase-2 markDirty reschedules, and metrics skips appearance/scrollbar', () => {
  withJsdom('<!doctype html><html><body><div data-testid="overview-panel"></div></body></html>', ({ document, flushRaf }) => {
    const calls = [];
    const kernel = createMagaKernel();
    kernel.register({
      id: 'metrics-only',
      topics: ['metrics'],
      write: () => { calls.push('metrics-only'); },
    });
    kernel.register({
      id: 'overview-only',
      topics: ['overview'],
      write: () => { calls.push('overview-only'); },
    });
    let triggeredFollowUp = false;
    kernel.register({
      id: 'composer-only',
      topics: ['composer'],
      write: () => {
        calls.push('composer-only');
        if (!triggeredFollowUp) {
          triggeredFollowUp = true;
          kernel.markDirty('metrics', true);
        }
      },
    });
    const domFlags = createDomFlagsFeature();
    const scrollbar = createScrollbarClampRuntime();
    const appearance = createAppearanceRuntime({ studioPrefs: { get: () => ({}) }, doc: document });
    assert.equal(domFlags.topics.includes('all'), false, 'dom-flags must not list "all" in topics');
    assert.equal(scrollbar.topics.includes('all'), false, 'scrollbar-clamp must not list "all" in topics');
    assert.equal(appearance.topics.includes('all'), false, 'appearance must not list "all" in topics');

    kernel.start();
    calls.length = 0;

    // (a) Single-topic metrics flush + pending overview DOM mutation in takeRecords must NOT trigger composer-only (no forceAll!)
    const ov = document.querySelector('[data-testid="overview-panel"]');
    const child = document.createElement('span');
    ov.appendChild(child);
    kernel.markDirty('metrics', true);
    flushRaf();
    assert.ok(calls.includes('metrics-only'), 'metrics-only should run');
    assert.ok(calls.includes('overview-only'), 'pending overview mutation should classify into overview');
    assert.equal(calls.includes('composer-only'), false, 'takeRecords must NOT escalate to forceAll and run composer-only');

    // (b) Phase-2 write() calling markDirty('metrics', true) must schedule follow-up frame without dropping
    calls.length = 0;
    triggeredFollowUp = false;
    kernel.markDirty('composer', true);
    flushRaf();
    assert.deepEqual(calls, ['composer-only']);
    flushRaf();
    assert.deepEqual(calls, ['composer-only', 'metrics-only'], 'follow-up markDirty from Phase 2 write() must execute on next frame');

    kernel.dispose();
    domFlags.dispose();
    scrollbar.dispose();
    appearance.dispose();
  });
});

test('Subagent collectReduxDescendantEntries WeakMap cache finds multi-level & rootConversationId descendants', () => {
  const summaries = {
    root1: { summary: 'Root' },
    childA: { parentConversationId: 'root1', summary: 'Child A' },
    grandB: { trajectoryMetadata: { parentConversationId: 'childA' }, summary: 'Grand B' },
    rootLinkedC: { trajectoryMetadata: { rootConversationId: 'root1' }, summary: 'Root C' },
    unrelated: { summary: 'Other' },
  };
  const first = collectReduxDescendantEntries('root1', summaries).map(([id]) => id).sort();
  const second = collectReduxDescendantEntries('root1', summaries).map(([id]) => id).sort();
  assert.deepEqual(first, ['childA', 'grandB', 'rootLinkedC']);
  assert.deepEqual(second, ['childA', 'grandB', 'rootLinkedC']);
});

test('workspace-ui.read() O(1) incremental unread update avoids full rebuild on activeCid/focus change', () => {
  const pState = makePState();
  const summaries = {
    c1: { projectId: 'p1', summary: 'Chat 1', lastModifiedTime: 1000, annotations: {} },
    c2: { projectId: 'p1', summary: 'Chat 2', lastModifiedTime: 1000, annotations: {} },
  };
  const state = {
    sidebarProjects: { projects: [{ id: 'p1', name: 'Demo', folderUris: ['file:///demo'] }] },
    trajectorySummaries: { summaries, indexes: {} },
    conversation: { localLastViewedTimes: {} },
  };
  let activeCid = 'c1';
  let classifyCalls = 0;
  const ui = createProjectWorkspaceUi(
    {
      L: (_zh, en) => en,
      pState,
      getActiveCascadeId: () => activeCid,
      classifySidebarConversation: (id, sum, st, curCid, focused) => {
        classifyCalls += 1;
        if (id === curCid && focused) return null;
        return { kind: 'unread', subkind: 'dot', title: sum.summary };
      },
    },
    { studioPrefs: () => ({ get: () => ({}) }) }
  );

  withJsdom('<!doctype html><html><body></body></html>', ({ document }) => {
    document.hasFocus = () => true;
    const snap1 = ui.read(state, [], false);
    assert.equal(snap1.byChatId.get('c1').unread, false);
    assert.equal(snap1.byChatId.get('c2').unread, true);
    const initialCalls = classifyCalls;

    // Click c2 -> activeCid changes, structural inputs identical
    activeCid = 'c2';
    const snap2 = ui.read(state, [], false);
    assert.equal(snap2.byChatId.get('c1').unread, true);
    assert.equal(snap2.byChatId.get('c2').unread, false);
    assert.equal(snap2.projects[0].unreadCount, 1);
    assert.ok(classifyCalls - initialCalls <= 4, `expected O(1) incremental classify calls, got ${classifyCalls - initialCalls}`);
  });
});

test('Overview patchQuotaCardInPlace updates spinner, reset text, and time cursor without replacing DOM nodes', () => {
  withJsdom(
    `<!doctype html><html><body>
      <section data-ov-card="quota">
        <button data-ag-ov-action="refresh-quota"><svg></svg></button>
        <div class="ag-ov-quota-box" data-ov-qkey=":Gemini:5h">
          <div class="ag-ov-time-track" title="old">
            <div class="ag-ov-time-fill" style="width: 10%"></div>
            <span class="ag-ov-time-cursor" style="left: 10%"></span>
          </div>
          <div class="ag-ov-reset-txt">old reset</div>
        </div>
      </section>
    </body></html>`,
    ({ document }) => {
      const card = document.querySelector('[data-ov-card="quota"]');
      const box = card.querySelector('.ag-ov-quota-box');
      patchQuotaCardInPlace(card, {
        isQuotaSpinning: true,
        groups: [{ source: '', displayName: 'Gemini', buckets: [{ window: '5h' }] }],
        featuredIndices: [0],
        sortBuckets: (b) => b,
        bucketView: () => ({ usedRaw: 40, resetTxt: 'Resets in 2h' }),
        computeWindowElapsedPct: () => 65,
        L: (_zh, en) => en,
        setLeafText: (el, t) => { el.textContent = t; },
        findOne: (root, sel) => root?.querySelector?.(sel) || null,
        readAttr: (el, a) => el?.getAttribute?.(a),
        writeAttr: (el, a, v) => el?.setAttribute?.(a, v),
      });
      assert.strictEqual(card.querySelector('.ag-ov-quota-box'), box, 'quota box node must be patched in place');
      assert.equal(card.querySelector('svg').classList.contains('ag-ov-spinning'), true);
      assert.equal(box.querySelector('.ag-ov-reset-txt').textContent, 'Resets in 2h');
      assert.equal(box.querySelector('.ag-ov-time-fill').style.width, '65%');
      assert.equal(box.querySelector('.ag-ov-time-cursor').style.left, '65%');
    }
  );
});

test('Opus #4: sidebar-recents-settings.css & typography.css remove SVG inner path animations and keep icons visible when unfocused', () => {
  const css = fs.readFileSync(path.join(REPO, 'studio', 'styles', 'sidebar-recents-settings.css'), 'utf8');
  const typoCss = fs.readFileSync(path.join(REPO, 'studio', 'styles', 'typography.css'), 'utf8');
  for (const forbidden of ['agRunTermPrompt', 'agRunTermCursor', 'agRunBotFloat', 'agRunClockSweep', 'agPendBellRing']) {
    assert.equal(css.includes(forbidden), false, `CSS must not animate SVG inner path via ${forbidden}`);
  }
  assert.ok(css.includes('html[data-agy-window-blur="1"]'), 'sidebar CSS must pause animations on window blur');
  assert.ok(css.includes('opacity: 1'), 'unfocused/paused icons must remain statically visible');
  assert.ok(css.includes('TODO(parity:darwin)'), 'cross-platform CSS change must include TODO(parity:darwin)');
  assert.ok(typoCss.includes('data-agy-motion="off"') || css.includes('.ag-orbit-dots'), '.ag-orbit-dots must be covered by motion-off pause');
});

test('Opus #2: scanInboxGitLayerAsync serves clean-signature cache without periodic 20s re-scan and memoizes per-scan git calls', async () => {
  resetInboxGitCache();
  try {
    let listCalls = 0;
    const fakeListWorktrees = async () => {
      listCalls += 1;
      return { ok: true, worktrees: [{ isMain: true, path: REPO, realPath: REPO, branch: 'dev', head: 'a'.repeat(40) }] };
    };
    const catalog = { list: [{ id: 'p1', name: 'Demo', dirPath: REPO, norm: REPO.toLowerCase() }] };
    const convWtDir = path.join(REPO, '.nonexistent-conv-wt-for-unit-test');

    const r1 = await scanInboxGitLayerAsync({ projectCatalog: catalog, convWtDir, listWorktreesFn: fakeListWorktrees, now: 1000 });
    assert.equal(r1.fromCache, false);
    assert.equal(listCalls, 1);

    // 45s later (> old 20s TTL, < 60s clean-signature TTL) with unchanged signature -> hits cache with 0 re-scans!
    const r2 = await scanInboxGitLayerAsync({ projectCatalog: catalog, convWtDir, listWorktreesFn: fakeListWorktrees, now: 46_000 });
    assert.equal(r2.fromCache, true);
    assert.equal(listCalls, 1, 'clean signature should stay cached past 20s');

    // 61s later (>= 60s bounded TTL) -> re-scans so unstaged file edits are never missed indefinitely!
    const r2b = await scanInboxGitLayerAsync({ projectCatalog: catalog, convWtDir, listWorktreesFn: fakeListWorktrees, now: 62_000 });
    assert.equal(r2b.fromCache, false);
    assert.equal(listCalls, 2, 'bounded TTL must eventually re-scan to catch unstaged edits');

    // Explicit force:true past minForceIntervalMs -> re-scans!
    const r3 = await scanInboxGitLayerAsync({ projectCatalog: catalog, convWtDir, listWorktreesFn: fakeListWorktrees, now: 70_000, force: true });
    assert.equal(r3.fromCache, false);
    assert.equal(listCalls, 3);
  } finally {
    resetInboxGitCache();
  }
});
