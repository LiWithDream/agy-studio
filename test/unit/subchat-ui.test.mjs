import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { syncSidebarRowStatuses } from '../../desktop/modules/projects/workspace-ui.mjs';
import { buildSummariesProjectIndex } from '../../desktop/modules/projects/projection.mjs';
import { createProjectRoomView } from '../../desktop/modules/projects/hub-room.mjs';
import { createSubchatUi } from '../../desktop/modules/sidebar/subchat-ui.mjs';

function withDom(t, html = '') {
  const { window } = new JSDOM(`<!doctype html><body>${html}</body>`, { url: 'http://localhost/' });
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = window.document;
  globalThis.window = window;
  t.after(() => {
    window.close();
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
  });
  return window;
}

test('syncSidebarRowStatuses marks subchat children without hiding and renders parent count pill', (t) => {
  withDom(t, `
    <aside id="sb">
      <div data-testid="conversation-row-sidebar" data-cascade-id="parent-1">
        <div class="agy-row-status"></div>
      </div>
      <div data-testid="conversation-row-sidebar" data-cascade-id="child-1">
        <div class="agy-row-status"></div>
      </div>
    </aside>
  `);
  const sidebar = document.getElementById('sb');
  const L = (zh) => zh;
  const subchatTreesByParent = new Map([
    ['parent-1', { id: 'parent-1', counts: { total: 2, running: 1, pending: 0 } }],
  ]);
  const subchatParentByChild = new Map([['child-1', 'parent-1']]);

  syncSidebarRowStatuses({ sidebar }, new Map(), L, { subchatTreesByParent, subchatParentByChild });

  const parentRow = sidebar.querySelector('[data-cascade-id="parent-1"]');
  const childRow = sidebar.querySelector('[data-cascade-id="child-1"]');
  assert.equal(childRow.getAttribute('data-ag-subchat-child'), '1');
  assert.notEqual(childRow.style.display, 'none');
  assert.equal(parentRow.hasAttribute('data-ag-subchat-child'), false);

  const pill = parentRow.querySelector('.agy-row-status > .ag-row-subchat-pill[data-maga-own="1"]');
  assert.ok(pill);
  assert.equal(pill.textContent, '2');
  assert.equal(pill.getAttribute('data-active-kind'), 'running');

  // Pending takes precedence over running, and teardown cleans pill + child attr
  subchatTreesByParent.set('parent-1', { id: 'parent-1', counts: { total: 3, running: 1, pending: 1 } });
  syncSidebarRowStatuses({ sidebar }, new Map(), L, { subchatTreesByParent, subchatParentByChild });
  assert.equal(pill.textContent, '3');
  assert.equal(pill.getAttribute('data-active-kind'), 'pending');

  syncSidebarRowStatuses(null, new Map(), L);
  assert.equal(parentRow.querySelector('.ag-row-subchat-pill'), null);
  assert.equal(childRow.hasAttribute('data-ag-subchat-child'), false);
});

test('buildSummariesProjectIndex links subchat:parent:<cid> tagged chats into parent.children and parentEdges', () => {
  const project = { id: 'proj-1', instanceKey: 'local::proj-1', name: 'Demo', dirPath: '/repo' };
  const classified = [];
  const state = {
    trajectorySummaries: {
      summaries: {
        'parent-abc1': {
          summary: 'Main Thread',
          projectId: 'proj-1',
          lastModifiedTime: 2000,
        },
        'child-def2': {
          summary: '[Track A] Worker Subchat',
          projectId: 'proj-1',
          lastModifiedTime: 2100,
          annotations: { tags: ['subchat', 'subchat:parent:parent-abc1'] },
        },
        'native-sub3': {
          summary: 'Internal Subagent',
          projectId: 'proj-1',
          lastModifiedTime: 2200,
          trajectoryMetadata: { parentConversationId: 'parent-abc1' },
        },
      },
    },
  };

  const index = buildSummariesProjectIndex(state, [project], {
    classifyConversation: (id) => { classified.push(id); return id === 'child-def2' ? { kind: 'running', subkind: 'command' } : null; },
  });
  const projChats = index.chatsByProject.get(project) || [];
  assert.equal(projChats.length, 1);
  assert.equal(projChats[0].id, 'parent-abc1');
  assert.equal(projChats[0].children.length, 2);
  assert.ok(projChats[0].children.some((c) => c.id === 'child-def2' && c.running === true));
  assert.ok(classified.includes('child-def2'));
  assert.equal(classified.includes('native-sub3'), false);
  assert.ok(index.parentEdges.some((e) => e.parentId === 'parent-abc1' && e.childId === 'child-def2'));
});

test('hub-room expands/collapses subchat child rows on toggle click and invokes onOpenChat(childId)', (t) => {
  withDom(t);
  const opened = [];
  const view = createProjectRoomView({
    onOpenChat: (id) => opened.push(id),
  });
  t.after(() => view.dispose());

  const local = { id: 'p1', name: 'Work', dirPath: '/repo' };
  const logicalProject = {
    logicalId: 'local::p1',
    name: 'Work',
    primaryLocalProject: local,
    chats: [
      {
        id: 'parent-1',
        title: 'Main Plan',
        lastSec: 1000,
        children: [
          { id: 'child-1', title: 'Track A', running: true, lastSec: 1010 },
          { id: 'child-2', title: 'Track B', waiting: true, lastSec: 1020 },
        ],
      },
    ],
  };

  const el = view.render({ logicalProject, coreProjects: [logicalProject], model: 'Gemini' });
  document.body.replaceChildren(el);

  const toggle = el.querySelector('.ag-pd-sub-toggle');
  assert.ok(toggle);
  assert.equal(toggle.textContent, '▸ 2');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(el.querySelectorAll('.ag-pd-sub-row').length, 0);

  // Expand
  toggle.click();
  assert.deepEqual(opened, []);
  const expandedToggle = el.querySelector('.ag-pd-sub-toggle');
  assert.equal(expandedToggle.textContent, '▾ 2');
  assert.equal(expandedToggle.getAttribute('aria-expanded'), 'true');
  const subRows = [...el.querySelectorAll('.ag-pd-sub-row')];
  assert.equal(subRows.length, 2);
  assert.equal(subRows[0].dataset.cid, 'child-1');
  assert.equal(subRows[1].dataset.cid, 'child-2');

  // Click child opens child chat
  subRows[1].click();
  assert.deepEqual(opened, ['child-2']);

  // Collapse
  expandedToggle.click();
  assert.equal(el.querySelectorAll('.ag-pd-sub-row').length, 0);
  assert.equal(el.querySelector('.ag-pd-sub-toggle').textContent, '▸ 2');
});

test('createSubchatUi renders inline collapsible drawer on native parent row, collapses child wrapper, and filters subagents in menu', (t) => {
  const win = withDom(t, `
    <div data-testid="conversation-list-sidebar">
      <div data-sidebar-section-id="proj-1" data-sidebar-row-id="parent-0001">
        <div data-testid="conversation-row-sidebar" data-cascade-id="parent-0001">
          <div class="title-wrap"><span class="truncate">Demo Boss Fight</span></div>
          <div class="agy-row-actions"></div>
          <div class="agy-row-status"></div>
        </div>
      </div>
      <div data-sidebar-section-id="proj-1" data-sidebar-row-id="child-a-0001">
        <div data-testid="conversation-row-sidebar" data-cascade-id="child-a-0001">
          <div class="title-wrap"><span class="truncate">[Pei27-A 室外场景] 山道</span></div>
          <div class="agy-row-actions"></div>
          <div class="agy-row-status"></div>
        </div>
      </div>
    </div>
  `);
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = win.localStorage;
  t.after(() => {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  });

  const sidebar = document.querySelector('[data-testid="conversation-list-sidebar"]');
  const summaries = new Map([
    ['parent-0001', { annotations: { title: 'Demo Boss Fight' }, trajectoryMetadata: { projectId: 'proj-1' }, lastModifiedTime: { seconds: 200 } }],
    ['child-a-0001', { annotations: { title: '[Pei27-A 室外场景] 山道', tags: ['subchat:parent:parent-0001'] }, trajectoryMetadata: { projectId: 'proj-1' }, lastModifiedTime: { seconds: 210 } }],
    ['child-b-0002', { annotations: { title: '[Pei27-B 多游资产] 动作' }, trajectoryMetadata: { projectId: 'proj-1' }, lastModifiedTime: { seconds: 190 } }],
    ['child-c-0003', { annotations: { title: '[Pei27-C 核心战斗] 拼刀' }, trajectoryMetadata: { projectId: 'proj-1' }, lastModifiedTime: { seconds: 185 } }],
    ['hidden-sub-1', { annotations: {}, trajectoryMetadata: { projectId: 'proj-1', parentConversationId: 'parent-0001' } }],
  ]);
  const state = { trajectorySummaries: { summaries } };
  const rt = { FEAT: { i18n: true }, L: (zh) => zh, studioCssReady: true, state: { disposed: false } };
  const navigated = [];
  let syncCalls = 0;
  const ui = createSubchatUi(rt, {
    findSidebarBindings: () => ({ sidebar, store: { getState: () => state }, projectLabels: new Map([['proj-1', '霜刃录开发']]) }),
    navigateSidebarConversation: (id) => navigated.push(id),
    scheduleSidebarSync: () => { syncCalls += 1; },
    isSidebarVisibleSummary: (id, sum) => !sum?.trajectoryMetadata?.parentConversationId,
  });

  try {

  const runSync = () => {
    const built = ui.buildTrees(state, new Map([['child-a-0001', { kind: 'running', subkind: 'command' }]]), 'parent-0001', { projectLabels: new Map([['proj-1', '霜刃录开发']]) });
    return ui.syncNativeRows({ sidebar, ...built, activeId: 'parent-0001', bindings: { sidebar, store: { getState: () => state } } });
  };

  const { visibleParentIds } = runSync();
  assert.equal(visibleParentIds.has('parent-0001'), true);
  const parentWrap = sidebar.querySelector('[data-sidebar-row-id="parent-0001"]');
  const childWrap = sidebar.querySelector('[data-sidebar-row-id="child-a-0001"]');
  assert.equal(childWrap.getAttribute('data-ag-subchat-collapsed-row'), '1');
  assert.ok(parentWrap.querySelector('.ag-row-subchat-act[data-maga-own="1"]'));
  const toggle = parentWrap.querySelector('.ag-row-subchat-toggle[data-maga-own="1"]');
  assert.ok(toggle);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(parentWrap.querySelector('.ag-inline-subchat-drawer'), null);

  // Expand inline drawer and click child
  toggle.click();
  assert.ok(syncCalls > 0);
  runSync();
  const drawer = parentWrap.querySelector('.ag-inline-subchat-drawer[data-maga-own="1"]');
  assert.ok(drawer);
  assert.equal(drawer.querySelectorAll('.ag-inline-subchat-row').length, 1);
  assert.equal(drawer.querySelector('.ag-subchat-track'), null);
  assert.match(drawer.textContent, /室外场景 · 山道/);
  assert.ok(drawer.querySelector('.ag-subchat-meta .ag-row-status-glyph[data-kind="running"][data-subkind="command"]'));
  drawer.querySelector('.ag-subchat-child-main').click();
  assert.deepEqual(navigated, ['child-a-0001']);

  // Open unified menu on parent -> filters out hidden-sub-1 and surfaces [Pei27- series quick-adopt
  ui.openMenu({ left: 20, bottom: 40 }, { curCid: 'parent-0001', projectId: 'proj-1' });
  const menu = document.getElementById('agy-subchat-menu');
  assert.ok(menu);
  assert.doesNotMatch(menu.textContent, /hidden-sub-1/);
  assert.match(menu.textContent, /\+ 一键纳管 \[Pei27-\* \(2\)/);
  } finally {
    ui.dispose();
  }
});

test('clicking active parent row title toggles sub-chats while inactive/modifier/projectsView clicks pass through', (t) => {
  const win = withDom(t, `
    <div data-testid="conversation-list-sidebar">
      <div data-sidebar-section-id="proj-1" data-sidebar-row-id="parent-0001">
        <div data-testid="conversation-row-sidebar" data-cascade-id="parent-0001" data-selected="false">
          <a href="/c/parent-0001" class="row-link"></a>
          <div class="title-wrap"><span class="truncate">Demo Boss Fight</span></div>
          <div class="agy-row-actions"></div>
          <div class="agy-row-status"></div>
        </div>
      </div>
    </div>
  `);
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = win.localStorage;
  t.after(() => {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  });

  const sidebar = document.querySelector('[data-testid="conversation-list-sidebar"]');
  const parentRow = sidebar.querySelector('[data-cascade-id="parent-0001"]');
  const parentWrap = sidebar.querySelector('[data-sidebar-row-id="parent-0001"]');
  const link = parentRow.querySelector('a.row-link');
  const summaries = new Map([
    ['parent-0001', { annotations: { title: 'Demo Boss Fight' }, trajectoryMetadata: { projectId: 'proj-1' } }],
    ['child-a-0001', { annotations: { title: '[Pei27-A] 山道', tags: ['subchat:parent:parent-0001'] }, trajectoryMetadata: { projectId: 'proj-1' } }],
  ]);
  const state = { trajectorySummaries: { summaries } };
  const rt = { FEAT: { i18n: true }, L: (zh) => zh, studioCssReady: true, state: { disposed: false, projectsViewOpen: false } };
  const ui = createSubchatUi(rt, {
    findSidebarBindings: () => ({ sidebar, store: { getState: () => state }, projectLabels: new Map() }),
    scheduleSidebarSync: () => {},
  });
  const syncWithActive = (activeId) => {
    const built = ui.buildTrees(state, new Map(), activeId, { projectLabels: new Map() });
    ui.syncNativeRows({ sidebar, ...built, activeId, bindings: { sidebar, store: { getState: () => state } } });
  };

  try {
    // 1) Inactive parent row: click passes through and does NOT expand
    syncWithActive('other-chat');
    const evInactive = new win.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    link.dispatchEvent(evInactive);
    assert.equal(evInactive.defaultPrevented, false);
    syncWithActive('other-chat');
    assert.equal(parentWrap.querySelector('.ag-inline-subchat-drawer'), null);

    // 2) Active parent row: click prevents navigation and expands drawer
    parentRow.setAttribute('data-selected', 'true');
    syncWithActive('parent-0001');
    const evActive1 = new win.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    link.dispatchEvent(evActive1);
    assert.equal(evActive1.defaultPrevented, true);
    syncWithActive('parent-0001');
    assert.ok(parentWrap.querySelector('.ag-inline-subchat-drawer'));

    // 3) Ctrl+click or projectsViewOpen passes through without collapsing
    const evCtrl = new win.MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ctrlKey: true });
    link.dispatchEvent(evCtrl);
    assert.equal(evCtrl.defaultPrevented, false);
    rt.state.projectsViewOpen = true;
    const evProj = new win.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    link.dispatchEvent(evProj);
    assert.equal(evProj.defaultPrevented, false);
    rt.state.projectsViewOpen = false;

    // 4) Second click on active parent row collapses drawer back
    const evActive2 = new win.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    link.dispatchEvent(evActive2);
    assert.equal(evActive2.defaultPrevented, true);
    syncWithActive('parent-0001');
    assert.equal(parentWrap.querySelector('.ag-inline-subchat-drawer'), null);
  } finally {
    ui.dispose();
  }
});
