import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCustomJsScript, evalCustomJsInDom } from '../helpers/custom-js.mjs';
import { buildSummariesProjectIndex, projectMultideviceState } from '../../desktop/modules/projects/projection.mjs';
import { waitFor } from '../helpers/wait.mjs';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const domByWindow = new WeakMap();
function desktop(html, options) { const dom = new JSDOM(html, options); domByWindow.set(dom.window, dom); return { dom, window: dom.window, doc: dom.window.document }; }
const customJsScript = await loadCustomJsScript();
const evalCustomJs = (winOrDom) => evalCustomJsInDom(domByWindow.get(winOrDom) || winOrDom, customJsScript);

test('Projects count only manual roots and roll up active children into parent triage', () => {
  const project = { id: 'demo' };
  const summaries = {
    first: { projectId: 'demo', trajectoryMetadata: { rootConversationId: 'first' } },
    second: { projectId: 'demo' },
    standalone: { summary: 'Manual' },
    running: { status: 2, trajectoryMetadata: { parentConversationId: 'first', subagentSpec: {} } },
    waiting: { waitingSteps: [{ stepIndex: 1 }], trajectoryType: 21, agentScript: 'workflow' },
  };
  const signals = [
    { subagentSpec: {} }, { agentScript: 'run' }, { isSubagent: true }, { hideFromConversationList: true },
    { trajectoryMetadata: { subagentSpec: {} } }, { trajectoryMetadata: { agentScript: 'run' } },
    { trajectoryMetadata: { sourceMetadata: { hideFromConversationList: true } } },
    { trajectoryMetadata: { isBattleModeFork: true } }, { trajectoryMetadata: { nestingDepth: '1' } },
    { trajectoryMetadata: { rootConversationId: 'other' } }, { parentConversationId: 'missing' },
    ...[21, 22, 23].map(trajectoryType => ({ trajectoryType })),
  ];
  for (const [i, signal] of signals.entries()) {
    summaries['project' + i] = { ...signal, projectId: 'demo', status: 2 };
    summaries['outside' + i] = { ...signal, waitingSteps: [{}] };
  }
  const state = {
    sidebarProjects: { projects: [project] },
    trajectorySummaries: { summaries, indexes: { byParent: { second: ['waiting'] } } },
  };
  const index = buildSummariesProjectIndex(state, [project]);
  const ids = rows => rows.map(row => row.id).sort();
  assert.deepEqual(ids(index.chatsByProject.get(project)), ['first', 'second']);
  assert.deepEqual(ids(index.standaloneChats), ['standalone']);
  assert.deepEqual(ids(index.childNodes), ['running', 'waiting']);
  assert.deepEqual(index.parentEdges.map(e => [e.parentId, e.childId]).sort(), [['first', 'running'], ['second', 'waiting']]);
  const result = projectMultideviceState({ state });
  assert.equal(result.projects[0].chatCount, 2);
  assert.equal(result.counts.total, 3);
  assert.deepEqual(ids(result.triage.waiting), ['second']);
  assert.deepEqual(ids(result.triage.running), ['first']);
  assert.deepEqual(result.triage.unread, []);
});

test('AC2 project usage retains archived roots, indexed children, hidden agents and nested workspace history', () => {
  const state = {
    sidebarProjects: { projects: [{ id: 'p', folderUris: ['file:///demo'] }, { id: 'empty' }] },
    trajectorySummaries: {
      summaries: {
        visible: { projectId: 'p' },
        old: { projectId: 'p', annotations: { archived: true } },
        nested: { trajectoryMetadata: { parentConversationId: 'child' } },
        child: { parentConversationId: 'old', isSubagent: true },
        indexed: { waitingSteps: [{}] },
        hidden: { agentInitiated: true, projectId: 'p' },
        workspace: { workspaceUri: 'file:///demo', archived: true },
        other: { workspaceUri: 'file:///elsewhere' },
      },
      indexes: { byParent: { visible: ['indexed', 'indexed'] }, byProject: { p: ['old', 'visible', 'indexOnly'] } },
    },
  };
  const [p, empty] = projectMultideviceState({ state }).projects;
  assert.deepEqual(p.usageChatIds.sort(), ['child', 'hidden', 'indexOnly', 'indexed', 'nested', 'old', 'visible', 'workspace']);
  assert.deepEqual(empty.usageChatIds, []);
  assert.deepEqual(p.chats.map(c => c.id), ['visible']);
  assert.equal(p.chatCount, 1);
  assert.equal(p.waitingCount, 1);
  state.trajectorySummaries.summaries.visible.archived = true;
  const after = projectMultideviceState({ state }).projects[0];
  assert.equal(after.chatCount, 0);
  assert.deepEqual(after.usageChatIds.sort(), p.usageChatIds);
});

test('Cockpit terminal collapse, Room triage and two-step Escape preserve the project list', () => {
  const { window, doc } = desktop('<button data-testid="automations-button"></button><div data-testid="conversation-list-sidebar"></div>',
    { runScripts: 'outside-only', url: 'http://127.0.0.1/', pretendToBeVisual: true });
  const summaries = {
    pending: { waitingSteps: [{}] }, running: { status: 2 }, unread: { annotations: { markedAsUnread: true } },
    idle: { summary: 'Idle' }, pinned: { annotations: { pinned: true } },
  };
  const state = {
    sidebarProjects: { projects: [{ id: 'demo', name: 'Demo' }] },
    trajectorySummaries: { summaries, indexes: { byProject: { demo: Object.keys(summaries) } } },
  };
  doc.querySelector('[data-testid="conversation-list-sidebar"]').__reactFiber$sb = {
    memoizedProps: { sidebarStore: { getState: () => state } },
  };
  window.ctx = { modules: { i18n: false, claudeUxProjects: true }, onCleanup() {} };
  try {
    evalCustomJs(window);
    doc.getElementById('ag-claude-projects-nav-btn').click();
    const view = doc.getElementById('ag-claude-projects-view');
    assert.equal(view.dataset.agProjView, 'hub');
    assert.equal(view.querySelector('[data-view], .ag-proj-strip'), null);
    assert.equal(view.querySelector('.ag-hub-dec-card').dataset.cid, 'pending');
    const terminal = view.querySelector('[data-terminal-id="local"]');
    const toggle = terminal.querySelector('.ag-hub-terminal-head button');
    const grid = terminal.querySelector('.ag-hub-grid');
    toggle.click();
    assert.equal(grid.hidden, true);
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');
    toggle.click();
    assert.equal(grid.hidden, false);
    grid.querySelector('.ag-hub-card').click();
    const entries = Array.from(view.querySelectorAll('.ag-pd-chat-row'), el => el.dataset.cid).sort();
    assert.deepEqual(entries, ['idle', 'pending', 'pinned', 'running', 'unread']);
    assert.ok(view.querySelector('.ag-pd-chat-row[data-cid="pending"] [data-status="waiting"]'));
    assert.ok(view.querySelector('.ag-pd-chat-row[data-cid="running"] [data-status="running"]'));
    const escape = () => doc.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    escape();
    assert.equal(doc.activeElement, view.querySelector('.ag-hub-card'));
    assert.equal(view.querySelector('.ag-hub-room'), null);
    escape();
    assert.equal(view.isConnected, false);
  } finally { window.__agyStudio?.dispose(); window.close(); }
});

test('environment dropdown replaces only native machine filters for Array, Set and object controls', async () => {
  const { OWN_HOST_IDS } = await import('../../desktop/core/dom.mjs');
  assert.ok(OWN_HOST_IDS.has('ag-sb-env-bar'));
  const { window, doc } = desktop('<aside class="bg-sidebar"><button data-testid="customize-sidebar-button"></button>' +
    '<div data-testid="conversation-list-sidebar"></div></aside>',
    { runScripts: 'outside-only', url: 'http://127.0.0.1/', pretendToBeVisual: true });
  window.TextEncoder = TextEncoder;
  const calls = [];
  const controls = {
    locations: [{ id: 'local' }, { id: 'rc~dev', label: 'Laptop', online: true },
      { id: 'rc~old', label: 'Disconnected', online: false }],
    filterBy: ['pinned', 'env:local'],
    toggleFilter(key) { calls.push(key); },
  };
  doc.querySelector('[data-testid="customize-sidebar-button"]').__reactFiber$ctrl = { memoizedProps: controls };
  window.ctx = { modules: { claudeUxProjects: true }, onCleanup() {} };
  try {
    evalCustomJs(window);
    const bar = doc.getElementById('ag-sb-env-bar');
    assert.equal(bar.dataset.magaOwn, '1');
    assert.equal(bar.querySelector('.ag-sb-env-menu').hidden, true);
    assert.equal(bar.querySelectorAll('[data-env]').length, 3);
    assert.equal(bar.querySelector('.ag-sb-env-offline, [data-env="env:rc~old"]'), null);
    assert.doesNotMatch(bar.textContent, /台离线|Disconnected/);
    const click = key => {
      bar.querySelector('.ag-sb-env-trigger').click();
      assert.equal(bar.querySelector('.ag-sb-env-menu').hidden, false);
      bar.querySelector('[data-env="' + key + '"]').click();
      assert.equal(bar.querySelector('.ag-sb-env-menu').hidden, true);
    };
    click('env:rc~dev');
    assert.deepEqual(calls.splice(0), ['env:local', 'env:rc~dev']);
    controls.filterBy = new Set(['pinned', 'env:rc~dev']);
    click('env:local');
    assert.deepEqual(calls.splice(0), ['env:rc~dev', 'env:local']);
    controls.filterBy = { pinned: true, 'env:local': true, 'env:rc~dev': false };
    click('');
    assert.deepEqual(calls, ['env:local']);
    window.__agyStudio.dispose();
    assert.equal(bar.isConnected, false);
  } finally { window.close(); }
});

test('[v2.33 New Project] clicking New project bypasses sidebar multi-item popover, keeps Projects view open on Escape, shows created project by machine, and falls back to Redux when sidebar button is virtualized out', async () => {
  const { window, doc } = desktop(`<!doctype html><body> <aside class="bg-sidebar"> <div data-testid="project-header"></div>
    <button data-testid="automations-button">Automations</button>
    <div data-testid="conversation-list-sidebar"></div>
    <button data-testid="sidebar-add-project-button" data-base-ui-click-trigger="" aria-haspopup="dialog"></button> </aside>
    <main><div id="antigravity.agentSidePanelInputBox"></div></main> </body>`, { runScripts: 'outside-only', url: 'http://127.0.0.1/', pretendToBeVisual: true });
  const listeners = new Set(); const dispatched = [];
  const state = {
    newProject: { currentStep: 'folderSelection', selectedFolders: [], isOpen: false },
    sidebarProjects: { projects: [{ id: 'proj-existing', name: 'Existing Project', folderUris: ['file:///tmp/existing'] }] },
    trajectorySummaries: { summaries: {}, indexes: { byProject: {} } }
  };
  const notify = () => { for (const fn of [...listeners]) fn(); };
  const fakeStore = {
    getState: () => state, subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    dispatch: act => {
      dispatched.push(act);
      if (act?.type === 'newProject/setIsOpen') { state.newProject.isOpen = Boolean(act.payload); notify(); }
    }
  };
  const headerEl = doc.querySelector('[data-testid="project-header"]');
  headerEl.__reactFiber$test = { dependencies: { firstContext: { memoizedValue: { store: fakeStore }, next: null } }, return: null };
  doc.querySelector('[data-testid="conversation-list-sidebar"]').__reactFiber$store = headerEl.__reactFiber$test;
  let sidebarPopoverClicked = 0; let newProjEntryCalled = 0; let sshEntryCalled = 0;
  const addBtn = doc.querySelector('[data-testid="sidebar-add-project-button"]');
  addBtn.addEventListener('click', () => { sidebarPopoverClicked += 1; });
  addBtn.__reactFiber$test = {
    memoizedState: null,
    return: {
      memoizedState: {
        memoizedState: [
          [
            {
              type: 'NEW_PROJECT', label: 'New Project', disabled: false,
              onClick: () => {
                newProjEntryCalled += 1; state.newProject.isOpen = true;
                const dlg = doc.createElement('div');
                dlg.className = 'agy-dialog'; dlg.setAttribute('role', 'dialog');
                doc.body.appendChild(dlg); notify();
              }
            },
            { type: 'SSH_HOST', label: 'SSH Host…', disabled: false, onClick: () => { sshEntryCalled += 1; } }
          ]
        ],
        next: null
      },
      return: null
    }
  };
  window.__agProjectCall = async () => ({ ok: true, contexts: {}, instructions: '', files: [], extraFolders: [], scheduledTasks: [] });
  window.ctx = { modules: { i18n: false }, onCleanup: () => {} };
  evalCustomJs(window);
  try {
    doc.getElementById('ag-claude-projects-nav-btn').click();
    const view = doc.getElementById('ag-claude-projects-view');
    assert.equal(view.getAttribute('data-open'), 'true');
    view.querySelector('[data-ag-proj-new]').click();
    assert.equal(newProjEntryCalled, 1, 'invoked NEW_PROJECT entry handler directly');
    assert.equal(sshEntryCalled, 0, 'did not invoke SSH_HOST');
    assert.equal(sidebarPopoverClicked, 0, 'did not trigger sidebar Base UI dropdown menu');
    assert.equal(view.getAttribute('data-open'), 'true', 'Projects view remains open behind the native modal');
    const escWhileModal = new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    doc.dispatchEvent(escWhileModal);
    assert.equal(view.getAttribute('data-open'), 'true', 'Escape does not dismiss Projects view while native dialog is open');
    doc.querySelector('.agy-dialog').remove(); state.newProject.isOpen = false;
    state.sidebarProjects.projects.push({ id: 'proj-brand-new', name: 'Brand New Case', folderUris: ['file:///tmp/brand-new-case'] });
    notify();
    assert.equal(view.getAttribute('data-open'), 'true');
    const newCard = () => view.querySelector('.ag-hub-card[data-instance-key="local::proj-brand-new"]');
    await waitFor(newCard);
    assert.match(newCard().textContent, /Brand New Case/);
    addBtn.remove();
    dispatched.length = 0; view.querySelector('[data-ag-proj-new]').click();
    assert.deepEqual(dispatched.map(a => a.type), ['newProject/reset', 'newProject/setStep', 'newProject/setIsOpen'], 'dispatches native newProject Redux actions when sidebar button is virtualized out of DOM');
    assert.equal(state.newProject.isOpen, true);
  } finally { window.close(); }
});

test('[Projects Menu & Topbar] local projects support rename and confirmed deletion, remote projects stay read-only, and collapsed sidebar applies safe topbar inset', async () => {
  const { window, doc } = desktop(`<!doctype html><body> <div id="root"> <div class="app-shell"> <aside class="bg-sidebar"> <div data-testid="project-header"></div>
    <button data-testid="automations-button">Automations</button>
    <button data-testid="customize-sidebar-button"></button> </aside> <main><div id="antigravity.agentSidePanelInputBox"></div></main> </div>
    </div> </body>`, { runScripts: 'outside-only', url: 'http://127.0.0.1/?project=proj-folderless', pretendToBeVisual: true });
  const state = {
    sidebarProjects: { projects: [
      { id: 'proj-uikit', name: '前端组件库', folderUris: ['file:///tmp/ui-kit'] }, { id: 'proj-folderless', name: '1', folderUris: [] },
      { id: 'rc~dev~proj-uikit', name: 'Remote', folderUris: ['file:///tmp/ui-kit'] },
      { id: 'default-cli-project', name: 'CLI Project', folderUris: [] }
    ] },
    trajectorySummaries: { summaries: {}, indexes: { byProject: {} } }
  };
  window.TextEncoder = TextEncoder;
  doc.querySelector('[data-testid="customize-sidebar-button"]').__reactFiber$ctrl = {
    memoizedProps: { locations: [{ id: 'rc~dev', label: 'Dev', availability: 'online' }] },
  };
  const deletedIds = []; const updatedProjects = [];
  const rawRecords = new Map([
    ['proj-uikit', { $typeName: 'exa.project_pb.Project', id: 'proj-uikit', name: '前端组件库' }],
    ['proj-folderless', { $typeName: 'exa.project_pb.Project', id: 'proj-folderless', name: '1' }]
  ]);
  const mockPmSvc = {
    getProjectStateProvider: id => ({ getState: () => ({ project: rawRecords.get(id) || null }) }),
    updateProject: async proj => {
      updatedProjects.push(proj); rawRecords.set(proj.id, proj);
      const hit = state.sidebarProjects.projects.find(p => p.id === proj.id);
      if (hit) Object.assign(hit, { name: proj.name, archived: Boolean(proj.archived) });
    },
    deleteProject: async id => {
      deletedIds.push(id); rawRecords.delete(id);
      state.sidebarProjects.projects = state.sidebarProjects.projects.filter(p => p.id !== id);
    }
  };
  const navigated = [];
  const mockRouter = {
    state: { location: { pathname: '/', search: { project: 'proj-folderless' } } },
    navigate: opts => {
      navigated.push(opts);
      if (opts && typeof opts.search === 'function') { mockRouter.state.location.search = opts.search(mockRouter.state.location.search); }
    }
  };
  const fakeStore = { getState: () => state, subscribe: () => () => {}, dispatch: () => {} };
  const sidebarEl = doc.querySelector('.bg-sidebar');
  sidebarEl.__reactFiber$test = {
    memoizedProps: { sidebarStore: fakeStore, sidebarRouter: mockRouter },
    dependencies: { firstContext: { memoizedValue: { store: fakeStore }, next: { memoizedValue: { core: { projectManagementService: mockPmSvc } }, next: null } } },
    return: null
  };
  doc.querySelector('[data-testid="project-header"]').__reactFiber$test = sidebarEl.__reactFiber$test;
  window.__agProjectCall = async () => ({ ok: true, contexts: {}, instructions: '', files: [], extraFolders: [], scheduledTasks: [] });
  window.ctx = { modules: { i18n: true }, onCleanup: () => {} };
  evalCustomJs(window);
  try {
    doc.getElementById('ag-claude-projects-nav-btn').click();
    const view = doc.getElementById('ag-claude-projects-view');
    assert.equal(view.getAttribute('data-sidebar-collapsed'), 'true');
    assert.equal(view.style.getPropertyValue('--ag-proj-topbar-pl'), '224px');
    assert.equal(view.querySelectorAll('.ag-hub-card').length, 4);
    const card = id => view.querySelector('.ag-hub-card[data-instance-key="local::' + id + '"]');
    const openMenu = target => {
      target.querySelector('.ag-hub-menu-toggle').click();
      return target.parentElement.querySelector('.ag-hub-menu:not([hidden])');
    };
    const cliMenu = openMenu(card('default-cli-project'));
    assert.equal(cliMenu.querySelector('[data-action="project"]'), null);
    assert.ok(cliMenu.querySelector('[data-action="new-chat"]'));
    const remote = view.querySelector('[data-terminal-id="rc~dev"] .ag-hub-card');
    assert.equal(openMenu(remote).querySelector('[data-action="project"], [data-action="new-chat"]'), null);
    assert.equal(window.__agyStudio.startNewChatInProjectById('rc~dev~proj-uikit'), false);
    openMenu(card('proj-uikit')).querySelector('[data-action="project"]').click();
    const menu = doc.getElementById('ag-project-action-menu');
    assert.ok(menu.querySelector('[data-ag-pm-act="reveal"]'));
    menu.querySelector('[data-ag-pm-act="rename"]').click();
    assert.equal(doc.getElementById('ag-project-action-menu'), null, 'context menu closed on rename');
    const renameInput = doc.getElementById('ag-pm-rename-input');
    assert.ok(renameInput, 'rename modal opened');
    renameInput.value = '前端组件库（v2）';
    renameInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    doc.querySelector('[data-ag-pm-rename-save]').click(); await delay(20);
    assert.equal(updatedProjects.length, 1);
    assert.equal(updatedProjects[0].name, '前端组件库（v2）');
    assert.match(card('proj-uikit').textContent, /前端组件库（v2）/);
    openMenu(card('proj-folderless')).querySelector('[data-action="project"]').click();
    const deleteMenu = doc.getElementById('ag-project-action-menu');
    assert.ok(deleteMenu, 'folderless project ⋯ button opened #ag-project-action-menu');
    deleteMenu.querySelector('[data-ag-pm-act="delete"]').click();
    assert.equal(deleteMenu.querySelector('[data-ag-pm-act="delete"]').getAttribute('data-confirm'), '1', 'first click arms confirmation');
    assert.equal(deletedIds.length, 0, 'does not delete on first click');
    deleteMenu.querySelector('[data-ag-pm-act="delete"]').click(); await delay(20);
    assert.deepEqual(deletedIds, ['proj-folderless'], 'second click invokes projectManagementService.deleteProject');
    assert.equal(view.dataset.agProjView, 'hub');
    assert.equal(card('proj-folderless'), null, 'deleted project removed immediately');
    assert.equal(mockRouter.state.location.search.project, undefined, 'active URL search.project cleared when deleted');
  } finally { window.close(); }
});

test('[v2.34 Conversation Drag, URL Auto-Link & Skill Pill] supports dragging compact Recents as context-scope-item-cider mentions, styles Lexical/bubble URL links, and preserves clickable skill-scope-item-pill', async () => {
  const { window, doc } = desktop(`<!doctype html><html><body> <div id="root"> <div style="display:flex"> <div class="bg-sidebar"> <div class="flex flex-col gap-1.5">
    <a data-testid="new-conversation-button" href="/">New chat</a> <button data-testid="automations-button" class="agy-button">Automations</button>
    <a href="/customizations" class="agy-button">Skills &amp; Customizations</a> </div>
    <div class="sb-grand flex-1 min-h-0 overflow-y-auto flex flex-col"> <div class="sb-parent w-full relative flex-1">
    <div data-testid="conversation-list-sidebar"> <div class="w-full relative" style="height: 200px;">
    <div data-index="0" style="position: absolute; transform: translateY(0px);"><div data-testid="section-header"><span>Projects</span><button data-testid="sidebar-add-project-button"></button></div></div>
    </div> </div> </div> </div> </div> <main style="flex:1;position:relative"> <div data-testid="conversation-view" data-cascade-id="c-active">
    <div data-testid="user-input-step"> <div class="agy-user-bubble"> <div data-testid="user-message-content">
    <bdi class="context-scope-mention" data-quotable-inline="true">
    <span data-testid="skill-scope-item-pill" role="button" data-uri="file:///Users/dev/.gemini/config/skills/browse/SKILL.md">Browse</span> </bdi>
    </div> </div> </div> <div id="antigravity.agentSidePanelInputBox"><div data-lexical-editor="true"></div></div> </div> </main> </div> </div>
    </body></html>`, { url: 'https://127.0.0.1:62683/c/c-active', pretendToBeVisual: true, runScripts: 'outside-only' });
  const styles = doc.createElement('style');
  styles.textContent = fs.readFileSync(path.join(REPO, 'user/custom.css'), 'utf8') +
    fs.readFileSync(path.join(REPO, 'studio/styles/host-overrides.css'), 'utf8');
  doc.head.appendChild(styles);
  for (const selector of ['[data-lexical-editor]', '[data-testid="user-message-content"]']) {
    const link = doc.createElement('a');
    link.textContent = link.href = 'https://antigravity.google/docs';
    doc.querySelector(selector).appendChild(link);
    assert.equal(window.getComputedStyle(link).textDecorationLine, 'underline');
    assert.equal(window.getComputedStyle(link).cursor, 'pointer');
  }
  let skillPillClicks = 0;
  doc.querySelector('[data-testid="skill-scope-item-pill"]').addEventListener('click', () => { skillPillClicks += 1; });
  const storeState = {
    sidebarProjects: { projects: [{ id: 'proj-1', name: '技术（Antigravity）', folderUris: ['file:///Users/dev/agy'] }] },
    projects: {
      projects: { 'proj-1': { id: 'proj-1', name: '技术（Antigravity）', workspaceUris: ['file:///Users/dev/agy'] } }, order: ['proj-1'], archivedOrder: []
    },
    trajectorySummaries: {
      summaries: { 'c-rec-1': {
        annotations: { title: '反重力界面改造记录' }, summary: '反重力界面改造记录', trajectoryMetadata: { projectId: 'proj-1' },
        lastModifiedTime: { seconds: Math.floor(Date.now() / 1000) - 90 }, status: 1
      } },
      externalSummaries: {}, indexes: { sidebar: ['c-rec-1'], pinned: [] }
    }
  };
  let navigatedCid = null;
  const mockStore = { getState: () => storeState, subscribe: () => () => {}, dispatch: () => {} };
  const mockRouter = { state: { location: { pathname: '/c/c-active' } }, navigate: ({ to }) => (navigatedCid = to) };
  doc.querySelector('[data-testid="conversation-list-sidebar"]').firstElementChild.__reactFiber$v234 = { memoizedProps: { sidebarStore: mockStore, sidebarRouter: mockRouter }, return: null };
  window.__agProjectCall = async action => {
    if (action === 'project.context.list') return { ok: true, contexts: {}, projectMtimes: {} };
    if (action === 'project.context.read') return { ok: true, instructions: '', files: [], scheduledTasks: [] };
    if (action === 'studio.uiPrefs.save') return { ok: true };
    return { ok: false };
  };
  window.ctx = {
    modules: { i18n: true, claudeUxProjects: true, claudeUxRecentSection: true }, dict: { Browse: '分类浏览', Skills: '技能' }, onCleanup: () => {}
  };
  evalCustomJs(window);
  try {
    await delay(40);
    const skillPill = doc.querySelector('[data-testid="skill-scope-item-pill"]');
    assert.equal(skillPill.textContent, 'Browse', 'preserves exact skill name inside skill-scope-item-pill');
    skillPill.click();
    assert.equal(skillPillClicks, 1, 'skill pill click propagates cleanly to native side-pane opener');
    const recRow = doc.querySelector('.ag-recent-row[data-ag-recent-id="c-rec-1"]');
    assert.ok(recRow, 'renders compact Recents row');
    assert.equal(recRow.getAttribute('draggable'), 'true');
    const dragBag = new Map();
    const dragStartEv = new window.Event('dragstart', { bubbles: true, cancelable: true });
    Object.defineProperty(dragStartEv, 'dataTransfer', { value: {
      effectAllowed: 'none', setData: (k, v) => dragBag.set(k, v), getData: k => dragBag.get(k) || '', types: ['application/context-scope-item-cider']
    } });
    recRow.dispatchEvent(dragStartEv);
    assert.equal(dragBag.get('application/context-scope-item-cider'), JSON.stringify({ conversation: { id: 'c-rec-1', title: '反重力界面改造记录' } }), 'emits v2.34 ContextScopeItemSchema JSON payload on dragstart');
    recRow.dispatchEvent(new window.Event('dragend', { bubbles: true })); recRow.click();
    assert.equal(navigatedCid, null, 'suppresses post-drag accidental click navigation');
  } finally { window.close(); }
});

test('[Pinned Drag Drop Animation] dispatches layout/setDragOverChatCascadeId across conversation-view and suppresses competing split preview when dragging a Pinned row', async () => {
  const { window, doc } = desktop(`<!doctype html><html><body> <div id="root"> <div class="bg-sidebar"> <div data-testid="conversation-list-sidebar"> <div class="w-full relative">
    <div data-testid="conversation-row-sidebar" data-pinned="true" data-cascade-id="c-pin-other">
    <a href="/c/c-pin-other" aria-label="Pinned Source Chat"></a> <div class="flex-col"><span>Pinned Source Chat</span></div> </div> </div> </div>
    </div> <main> <div data-testid="conversation-view" data-cascade-id="c-active"> <div id="antigravity.agentSidePanelInputBox"></div> </div> </main>
    </div> </body></html>`, { url: 'https://127.0.0.1:62683/c/c-active', pretendToBeVisual: true, runScripts: 'outside-only' });
  const dispatches = [];
  const storeState = {
    layout: { dragOverChatCascadeId: null, pendingChatDrop: null, pendingSplitDrop: { paneId: 'p1', direction: 'right' } },
    sidebarProjects: { projects: [] }, trajectorySummaries: { summaries: {}, indexes: { sidebar: [], pinned: ['c-pin-other'] } }
  };
  const mockStore = { getState: () => storeState, subscribe: () => () => {}, dispatch: action => dispatches.push(action) };
  doc.querySelector('[data-testid="conversation-list-sidebar"]').firstElementChild.__reactFiber$pin = { memoizedProps: { sidebarStore: mockStore }, return: null };
  const sbEl = doc.querySelector('.bg-sidebar');
  sbEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 256, bottom: 900, width: 256, height: 900 });
  const pinnedRowEl = doc.querySelector('[data-testid="conversation-row-sidebar"][data-cascade-id="c-pin-other"]');
  pinnedRowEl.getBoundingClientRect = () => ({ left: 8, top: 84, right: 244, bottom: 117, width: 236, height: 33 });
  const viewEl = doc.querySelector('[data-testid="conversation-view"]');
  viewEl.getBoundingClientRect = () => ({ left: 260, top: 40, right: 1200, bottom: 900, width: 940, height: 860 });
  window.ctx = { modules: { i18n: false }, onCleanup: () => {} };
  evalCustomJs(window);
  try {
    const pinnedRow = doc.querySelector('[data-testid="conversation-row-sidebar"][data-cascade-id="c-pin-other"]');
    pinnedRow.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 80, clientY: 100 }));
    window.dispatchEvent(new window.MouseEvent('pointermove', { bubbles: true, clientX: 500, clientY: 300 }));
    await delay(20);
    assert.equal(doc.documentElement.getAttribute('data-ag-pinned-chat-drop'), 'true');
    assert.equal(doc.documentElement.getAttribute('data-ag-pinned-ghost-active'), 'true');
    const ghostEl = doc.getElementById('ag-pinned-drag-ghost');
    assert.ok(ghostEl, 'mounts floating cursor-following ghost card when pinned row exits sidebar');
    assert.match(ghostEl.textContent, /Pinned Source Chat/, 'ghost card displays pinned conversation title');
    assert.match(ghostEl.style.transform, /^translate3d\(/, 'positions ghost card via translate3d');
    assert.ok(dispatches.some(a => a.type === 'layout/setDragOverChatCascadeId' && a.payload === 'c-active'), 'triggers native Hgb+Igb drop highlight animation via setDragOverChatCascadeId');
    assert.ok(dispatches.some(a => a.type === 'layout/setPendingSplitDrop' && a.payload === null), 'clears competing pendingSplitDrop highlight');
    window.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 500, clientY: 300 }));
    assert.equal(doc.documentElement.getAttribute('data-ag-pinned-chat-drop'), null);
    assert.equal(doc.documentElement.getAttribute('data-ag-pinned-ghost-active'), null);
    assert.equal(doc.getElementById('ag-pinned-drag-ghost'), null, 'removes ghost card on drop');
    assert.ok(dispatches.some(a => a.type === 'layout/setDragOverChatCascadeId' && a.payload === null), 'clears setDragOverChatCascadeId on drop');
    assert.ok(dispatches.some(a => a.type === 'layout/setPendingChatDrop' && a.payload && a.payload.cascadeId === 'c-active' && a.payload.payload.conversationId === 'c-pin-other'), 'dispatches pendingChatDrop to cite pinned conversation');
  } finally { window.close(); }
});

test('Add Skill modal survives sync and responds to Escape with Projects disabled', async () => {
  const domOff = new JSDOM(`<!doctype html><html><body> <div id="root"> <div class="sticky top-0"><div><input data-testid="customizations-search" type="search" /></div></div>
    <div><section><div><h3>Skills &amp; Rules</h3><button data-testid="skills-rules-filter">All</button></div></section></div> </div> </body></html>`, { url: 'https://127.0.0.1:62683/customizations/installed', pretendToBeVisual: true, runScripts: 'outside-only' });
  domOff.window.ctx = { modules: { i18n: false, claudeUxProjects: false, claudeUxCustomizations: true }, onCleanup: () => {} };
  evalCustomJs(domOff);
  try {
    const docOff = domOff.window.document;
    docOff.getElementById('ag-cust-add-skill-btn').click();
    assert.ok(docOff.getElementById('ag-claude-project-modal'), 'Add skill modal opens with Projects off');
    const ping = docOff.createElement('span');
    docOff.body.appendChild(ping); await delay(120);
    assert.ok(docOff.getElementById('ag-claude-project-modal'), 'Add skill modal survives sync ticks with Projects disabled');
    docOff.dispatchEvent(new domOff.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.equal(docOff.getElementById('ag-claude-project-modal'), null, 'Escape closes Add skill modal even when Projects is disabled');
  } finally { domOff.window.close(); }
});

test('[AGY 2.41.1 Sidebar Environment Bar] discovers sibling Rhe toggleFilter under Nje and deep locationsProvider state array past 36 fibers / 15 hooks', async () => {
  const { window, doc } = desktop(`<!doctype html><html><body><div id="root"><div class="bg-sidebar">
    <div class="sb-scroll"><div data-testid="conversation-list-sidebar">
      <div class="w-full relative"><div data-testid="section-header">
        <button data-testid="customize-sidebar-button">Customize</button>
      </div></div>
    </div></div></div></div></body></html>`, { url: 'https://127.0.0.1:62683/', pretendToBeVisual: true, runScripts: 'outside-only' });
  const toggled = [];
  const filterBy = ['scheduled'];
  const toggleFilter = key => {
    toggled.push(key);
    const i = filterBy.indexOf(key);
    if (i >= 0) filterBy.splice(i, 1); else filterBy.push(key);
  };
  const locationsProvider = {
    state: [
      { id: 'local', kind: 'machine', label: 'This computer' },
      { id: 'rc~home-5080', kind: 'machine', label: 'miracleli-home-5080' },
      { id: 'rc~lab-6750', kind: 'machine', label: 'miracleli-lab-6750gre' },
      { id: 'cloud', kind: 'cloud', label: 'Remote' },
    ],
  };
  // Build deep hook chain (> 15 hooks) exposing locationsProvider at hook index 24
  let deepHooks = null;
  for (let i = 25; i >= 0; i--) {
    deepHooks = {
      memoizedState: i === 24 ? [null, [null, { locationsProvider }]] : null,
      next: deepHooks,
    };
  }
  const ereFiber = { memoizedProps: {}, memoizedState: deepHooks, return: null };
  // Build 40 ancestor frames between customize-sidebar-button and ere, with Nje at depth 25 hosting sibling Rhe
  const rheFiber = { memoizedProps: { filterBy, toggleFilter, groupBy: 'project' }, child: null, sibling: null };
  const njeFiber = {
    memoizedProps: { scrollElementRef: {}, scrollMargin: 0, getLeadingNavigableRows: () => [] },
    memoizedState: null,
    child: { memoizedProps: {}, child: { memoizedProps: {}, child: rheFiber, sibling: null }, sibling: null },
    return: null,
  };
  let cur = ereFiber;
  for (let i = 26; i >= 13; i--) cur = { memoizedProps: {}, return: cur };
  njeFiber.return = cur;
  cur = njeFiber;
  for (let i = 11; i >= 1; i--) cur = { memoizedProps: {}, return: cur };
  const sidebarFiber = { memoizedProps: {}, return: cur };
  doc.querySelector('[data-testid="conversation-list-sidebar"]').__reactFiber$v241 = sidebarFiber;
  // Remove customize-sidebar-button to match virtualized-out live sidebar state
  doc.querySelector('[data-testid="customize-sidebar-button"]').remove();

  const storeState = {
    sidebarProjects: { projects: [
      { id: 'p-local', name: 'MAGA', folderUris: ['file:///Users/dev/MAGA'] },
      { id: 'rc~home-5080~p1', name: '霜刃录开发', folderUris: ['file:///e:/Dev/shuangrenlu'] },
    ] },
    trajectorySummaries: {
      summaries: new Map([
        ['c1', { annotations: { title: 'Local task' }, trajectoryMetadata: { projectId: 'p-local' }, lastModifiedTime: { seconds: 100 }, status: 1 }],
        ['rc~home-5080~c2', { annotations: { title: 'Remote task' }, trajectoryMetadata: { projectId: 'rc~home-5080~p1' }, lastModifiedTime: { seconds: 90 }, status: 1 }],
      ]),
      indexes: { sidebar: new Map([['c1', true], ['rc~home-5080~c2', true]]) },
    },
  };
  const mockStore = { getState: () => storeState, subscribe: () => () => {}, dispatch: () => {} };
  doc.querySelector('[data-testid="conversation-list-sidebar"]').firstElementChild.__reactFiber$v241 = {
    memoizedProps: { sidebarStore: mockStore }, return: null,
  };
  window.TextEncoder = TextEncoder;
  window.ctx = { modules: { i18n: true, claudeUxProjects: true }, onCleanup: () => {} };
  evalCustomJs(window);
  try {
    await delay(120);
    const envBar = doc.getElementById('ag-sb-env-bar');
    assert.ok(envBar, 'mounts #ag-sb-env-bar when sibling Rhe + deep locationsProvider expose >=2 machines');
    assert.equal(envBar.getAttribute('aria-label'), '终端筛选');
    const trigger = envBar.querySelector('.ag-sb-env-trigger');
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');
    trigger.click();
    const menu = envBar.querySelector('.ag-sb-env-menu');
    assert.equal(menu.hidden, false);
    const options = [...menu.querySelectorAll('[data-env]')];
    assert.equal(options.length, 5, 'renders All, three machines, and cloud');
    assert.equal(options[0].dataset.env, '');
    assert.equal(options[0].getAttribute('aria-pressed'), 'true');
    assert.ok(options.slice(1, 4).every(btn => btn.querySelector('.ag-machine-dot') && btn.querySelector('.ag-sb-env-name')));
    assert.equal(options[4].dataset.env, 'env:cloud');
    assert.equal(options[4].querySelector('.ag-machine-dot'), null, 'cloud option does not use an online machine dot');
    assert.ok(options[4].querySelector('.ag-sb-env-cloud-icon'));
    assert.match(options[4].textContent, /云端/);
    assert.match(menu.textContent, /home-5080/);
    assert.match(menu.textContent, /lab-6750gre/);
    options[4].click();
    const nextTrigger = envBar.querySelector('.ag-sb-env-trigger');
    assert.equal(nextTrigger.querySelector('.ag-sb-env-name').textContent, '云端', 'updates trigger immediately after selecting cloud');
    assert.equal(nextTrigger.querySelector('.ag-machine-dot'), null);
    assert.ok(nextTrigger.querySelector('.ag-sb-env-cloud-icon'));
    const home = options.find(p => p.dataset.env === 'env:rc~home-5080');
    assert.match(home.title, /miracleli-home-5080/);
    home.click();
    assert.equal(menu.hidden, true);
    assert.deepEqual(toggled, ['env:cloud', 'env:cloud', 'env:rc~home-5080']);

    const { machineLabel } = await import('../../desktop/modules/projects/workspace-ui.mjs');
    assert.equal(machineLabel({ label: 'guoxintaodemacbook-pro-local-frozen-quasar', isLocal: false }, (z, e) => e), 'guoxintaodemacbook-pro');
  } finally { window.close(); }
});

test('[AGY 2.41.1 Sidebar Scroll Bounds] mounts #ag-sb-env-bar and Recents directly under .bg-sidebar before the outer scroll host and evacuates stale scrollTop', async () => {
  const { window, doc } = desktop(`<!doctype html><html><body><div id="root"><div class="bg-sidebar">
    <div data-testid="sidebar-navigation-items"><button data-testid="new-conversation-button"></button></div>
    <div id="l3" class="relative flex-1 min-h-0 overflow-y-auto outline-none flex flex-col py-3">
      <div id="l2" class="w-full relative flex-1 min-h-0 h-full">
        <div id="l1" class="relative h-full w-full">
          <div id="ag-sb-env-bar" data-maga-own="1"></div>
          <div data-testid="conversation-list-sidebar">
            <div class="w-full relative"><div data-testid="section-header">
              <button data-testid="customize-sidebar-button">Customize</button>
            </div></div>
          </div>
        </div>
      </div>
    </div>
    <button data-testid="settings-button"></button>
  </div></div></body></html>`, { url: 'https://127.0.0.1:62683/', pretendToBeVisual: true, runScripts: 'outside-only' });
  const l3 = doc.getElementById('l3');
  Object.defineProperty(l3, 'clientHeight', { value: 622, configurable: true });
  Object.defineProperty(l3, 'scrollHeight', { value: 622, configurable: true });
  l3.scrollTop = 125;
  let l3ScrollEvents = 0;
  l3.addEventListener('scroll', () => { l3ScrollEvents += 1; });

  const controls = {
    locations: [{ id: 'local', kind: 'machine', label: 'Local' }, { id: 'rc~dev', kind: 'machine', label: 'Dev' }],
    filterBy: [],
    toggleFilter() {},
  };
  doc.querySelector('[data-testid="customize-sidebar-button"]').__reactFiber$ctrl = { memoizedProps: controls };
  const storeState = {
    sidebarProjects: { projects: [{ id: 'p1', name: 'Proj', folderUris: ['file:///tmp/p1'] }] },
    trajectorySummaries: {
      summaries: new Map([
        ['c1', { annotations: { title: 'Chat 1' }, trajectoryMetadata: { projectId: 'p1' }, lastModifiedTime: { seconds: 100 }, status: 1 }],
      ]),
      indexes: { sidebar: new Map([['c1', true]]) },
    },
  };
  const mockStore = { getState: () => storeState, subscribe: () => () => {}, dispatch: () => {} };
  doc.querySelector('[data-testid="conversation-list-sidebar"]').firstElementChild.__reactFiber$sb = {
    memoizedProps: { sidebarStore: mockStore }, return: null,
  };
  window.TextEncoder = TextEncoder;
  window.ctx = { modules: { i18n: true, claudeUxProjects: true, claudeUxRecentSection: true }, onCleanup: () => {} };
  evalCustomJs(window);
  try {
    await delay(120);
    const bg = doc.querySelector('.bg-sidebar');
    const envBar = doc.getElementById('ag-sb-env-bar');
    const recents = doc.getElementById('ag-claude-recent-section');
    assert.ok(envBar && recents, 'mounts both #ag-sb-env-bar and #ag-claude-recent-section');
    assert.equal(envBar.parentElement, bg, '#ag-sb-env-bar evacuates nested l1 wrapper and mounts directly under .bg-sidebar');
    assert.equal(envBar.nextElementSibling, l3, '#ag-sb-env-bar sits immediately before l3');
    assert.equal(recents.parentElement, doc.querySelector('[data-testid="conversation-list-sidebar"]'), '#ag-claude-recent-section mounts inside conversation-list-sidebar for unified scroll');
    assert.equal(l3.scrollTop, 0, 'evacuating #ag-sb-env-bar resets stale l3.scrollTop to 0');
    assert.ok(l3ScrollEvents >= 1, 'dispatches scroll on l3 so host updates overflow/mask state');

    const hostOverridesCss = fs.readFileSync(path.join(REPO, 'studio', 'styles', 'host-overrides.css'), 'utf8');
    assert.match(hostOverridesCss, /:is\(#ag-claude-subchat-section,\s*#ag-sb-env-bar\)\s*\+\s*div:not\(#ag-sb-env-bar\)/);
  } finally { window.close(); }
});
