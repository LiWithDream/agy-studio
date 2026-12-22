import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { syncSidebarRowStatuses } from '../../desktop/modules/projects/workspace-ui.mjs';
import { buildSummariesProjectIndex } from '../../desktop/modules/projects/projection.mjs';
import { createProjectRoomView } from '../../desktop/modules/projects/hub-room.mjs';

function withDom(t, html = '') {
  const { window } = new JSDOM(`<!doctype html><body>${html}</body>`);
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
      },
    },
  };

  const index = buildSummariesProjectIndex(state, [project]);
  const projChats = index.chatsByProject.get(project) || [];
  assert.equal(projChats.length, 1);
  assert.equal(projChats[0].id, 'parent-abc1');
  assert.equal(projChats[0].children.length, 1);
  assert.equal(projChats[0].children[0].id, 'child-def2');
  assert.deepEqual(index.parentEdges, [{ parentId: 'parent-abc1', childId: 'child-def2' }]);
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
