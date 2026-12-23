import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { createProjectRoomView } from '../../desktop/modules/projects/hub-room.mjs';

const local = { id: 'p', name: 'Work', dirPath: '/repo', branch: 'dev', worktrees: [{}], hasAgents: true };
const project = {
  logicalId: 'local::p', name: 'Work', primaryLocalProject: local, usageChatIds: ['a', 'b', 'old', 'worker'],
  chats: [
    { id: 'a', title: 'Research', waiting: true, lastSec: 100 },
    { id: 'b', title: 'Delivery', running: true, pinned: true, lastSec: 90 },
    { id: 'old', title: 'Archived', archived: true },
    { id: 'worker', title: 'Worker', parentConversationId: 'a' },
    { id: 'agent', title: 'Agent', agentInitiated: true },
    { id: 'hidden', title: 'Hidden', trajectoryMetadata: { sourceMetadata: { hideFromConversationList: true } } },
    { id: 'offline', title: 'Offline', offlineCache: true },
  ],
};
const remote = {
  logicalId: 'rc~home::p', name: 'Home', readOnly: true, machines: [{ label: 'home-5080' }],
  chats: [{ id: 'rc~home~r', title: 'Remote work', isRemote: true }],
};
function setup(t, options = {}) {
  const { window } = new JSDOM();
  const previous = globalThis.document, previousWindow = globalThis.window;
  globalThis.document = window.document;
  globalThis.window = window;
  const view = createProjectRoomView(options);
  t.after(() => {
    view.dispose();
    window.close();
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  });
  const render = (logicalProject, coreProjects = [project, remote]) => {
    const el = view.render({ logicalProject, coreProjects, model: 'Gemini', modelEffortPicker: options.modelEffortPicker });
    if (!el.isConnected) document.body.replaceChildren(el);
    return el;
  };
  return { render, window, find: selector => document.querySelector(selector) };
}

test('AC6 breadcrumb switches online projects, forwards utilities and keeps a local draft across visits', t => {
  const calls = [];
  const { render, find, window } = setup(t, {
    onOpenDir: p => calls.push(['dir', p]), onOpenGuidelines: p => calls.push(['rules', p]),
    onOpenProjectMenu: p => calls.push(['menu', p]), onSwitchProject: p => render(p),
    onStartNewChat: (p, text) => calls.push(['send', p, text]), onOpenChat: id => calls.push(['open', id]),
  });
  const el = render(project);
  assert.ok(find('.ag-pd-header #agy-pd-hero-usage').hidden);
  assert.ok(find('.ag-pd-columns > .ag-pd-main > .ag-pd-composer-wrap + section .ag-pd-rows'));
  assert.ok(find('.ag-pd-columns > .ag-pd-side > .ag-pd-env-card + .ag-pd-remote-card + #agy-pd-usage-slot + .ag-pd-rules-card'));
  assert.equal(find('.ag-pd-columns').hasAttribute('data-single'), false);
  for (const row of el.querySelectorAll('.ag-pd-main .ag-pd-chat-row')) {
    assert.equal(row.dataset.editable, 'true');
    const pill = row.querySelector('.ag-pd-title + .ag-pd-chat-meta > .ag-pd-chat-usage');
    assert.ok(row.querySelector('.ag-pd-chat-meta + .ag-pd-chat-actions'));
    assert.ok(pill.hidden);
    assert.equal(pill.dataset.agPdChatUsage, row.dataset.cid);
    assert.equal(pill.nextElementSibling.localName, 'time');
  }
  assert.match(el.textContent, /项目总览.*Work.*本机.*打开目录.*项目文档.*Gemini/);
  const send = find('.ag-pd-composer-wrap .ag-pd-send-btn');
  assert.equal(send.getAttribute('aria-label'), '发起对话');
  assert.ok(send.querySelector('svg path'));
  assert.ok(send.disabled);
  assert.equal(find('#ag-pd-model-btn').textContent, 'Gemini');
  assert.doesNotMatch(el.textContent, /dev|worktree|⎇|待合并|landable|DeepSeek|Worker|Archived|Hidden|Agent|Offline/);
  for (const btn of el.querySelectorAll('.ag-pd-tools button')) btn.click();
  assert.deepEqual(calls, [['dir', local], ['rules', local], ['menu', local]]);
  assert.deepEqual({ ...find('#agy-pd-usage-slot').dataset },
    { agPdProjId: 'p', agPdChatIds: 'a,b,old,worker', agPdDir: '/repo' });
  const input = find('.ag-pd-composer-box textarea');
  assert.match(input.placeholder, /Work/);
  input.value = '  Start here  ';
  input.dispatchEvent(new window.Event('input'));
  assert.equal(send.disabled, false);
  const press = (box, opts) => box.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', ...opts }));
  press(input, { shiftKey: true });
  press(input, { isComposing: true });
  assert.equal(calls.length, 3);
  const switcher = find('.ag-pd-switcher');
  assert.equal(switcher.options.length, 2);
  switcher.selectedIndex = 1;
  switcher.dispatchEvent(new window.Event('change'));
  assert.match(document.body.textContent, /home-5080.*Remote work/);
  assert.ok(find('.ag-pd-columns[data-single="true"] > .ag-pd-main .ag-pd-chat-row'));
  assert.ok(find('.ag-pd-chat-row:not([data-editable]) .ag-pd-chat-meta > time'));
  assert.equal(find('.ag-pd-side, .ag-pd-rules-card, #agy-pd-hero-usage'), null);
  assert.equal(find('.ag-pd-composer-box, #agy-pd-usage-slot, .ag-pd-tools, .ag-pd-chat-actions'), null);
  find('.ag-pd-chat-row').click();
  assert.deepEqual(calls.pop(), ['open', 'rc~home~r']);
  render(project);
  assert.equal(find('textarea').value, input.value);
  press(find('textarea'));
  assert.deepEqual(calls.pop(), ['send', local, 'Start here']);
  assert.equal(find('textarea').value, '');
  assert.ok(find('.ag-pd-send-btn').disabled);
});

test('Environment card opens the workspace and copies the full path from the shortened folder row', t => {
  const opened = [], copied = [];
  const dirPath = '/Users/demo/Developer/MAGA';
  const workspace = { ...local, dirPath, shortPath: '~/Developer/MAGA' };
  const { render, find, window } = setup(t, { onOpenDir: p => opened.push(p) });
  Object.defineProperty(window.navigator, 'clipboard', { value: { writeText: path => copied.push(path) } });
  render({ ...project, primaryLocalProject: workspace });
  const env = find('.ag-pd-env-card');
  assert.match(env.textContent, /工作环境.*本机工作区.*Work.*~\/Developer\/MAGA/);
  assert.doesNotMatch(env.textContent, /dev|worktree|⎇|\/Users\//);
  assert.equal(env.querySelectorAll('svg').length, 2);
  const row = env.querySelector('button[title]');
  assert.equal(row.title, dirPath);
  env.querySelector('.ag-pd-env-head button').click();
  row.click();
  assert.equal(row.dispatchEvent(new window.MouseEvent('contextmenu', { cancelable: true })), false);
  assert.deepEqual(opened, [workspace, workspace]);
  assert.deepEqual(copied, [dirPath]);
});

test('Rules card shows a clean preview and every scoped document, opens guidelines and caches for 15s', async t => {
  const opened = [], calls = [];
  const { render, find, window } = setup(t, { onOpenGuidelines: p => opened.push(p) });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  window.__agProjectCall = (name, payload) => {
    calls.push([name, payload]);
    if (name === 'studio.guidelines.get') return {
      ok: true, repoRoot: '/main', rootAgents: { exists: true, lineCount: 64 },
      onDemandRules: [
        { name: 'local-maintainer.md', lineCount: 12, description: 'Local workflow' },
        { name: 'ui-pure-dom.md', lineCount: 42 },
      ],
      memory: { topicCount: 2, topics: [{ name: 'dead-ends.md', lineCount: 5 }, { name: 'host-quirks.md', lineCount: 7 }] },
      anchorCuration: { count: 5, threshold: 5, ready: true },
    };
    return { ok: true, instructions: '# Notes\n<!-- private\ncomment -->\n**Google Antigravity**\nUse __tests__.\n## Safety\nKeep `<img>` literal.\nFourth.' };
  };
  render(project);
  render(project);
  await settle();
  assert.deepEqual(calls.filter(([name]) => name !== 'git.remoteStatus.get'), [
    ['studio.guidelines.get', { repoRoot: '/repo' }], ['project.context.read', { dirPath: '/main' }],
  ]);
  assert.deepEqual(calls.filter(([name]) => name === 'git.remoteStatus.get'), [
    ['git.remoteStatus.get', { dirPath: '/repo', mode: 'full', force: false }],
  ]);
  const card = find('.ag-pd-rules-card');
  assert.match(card.textContent, /项目文档与记忆.*编辑.*AGENTS\.md64 行/);
  assert.equal(find('.ag-pd-rules-preview').textContent, 'Google Antigravity Use tests. Keep <img> literal.');
  assert.equal(card.querySelector('img'), null);
  const groups = [...card.querySelectorAll('.ag-pd-doc-group[open]')];
  assert.deepEqual(groups.map(g => g.querySelector('summary').textContent), ['项目规则', '项目记忆']);
  assert.deepEqual([...card.querySelectorAll('.ag-pd-doc-group .ag-pd-doc-row')].map(row => row.textContent),
    [
      'local-maintainer.md12 行Local workflow',
      'ui-pure-dom.md42 行',
      'MEMORY.md记忆目录索引（点击编辑或启用新对话加载）',
      'dead-ends.md5 行',
      'host-quirks.md7 行',
    ]);
  assert.equal(find('.ag-pd-pending, [data-ag-pd-curation]'), null);
  for (const row of card.querySelectorAll('.ag-pd-doc-row')) row.click();
  find('.ag-pd-rules-card button[aria-label="编辑项目文档"]').click();
  assert.deepEqual(opened, Array(7).fill(local));
  groups[0].open = false;
  now += 14999;
  render(project);
  assert.equal(calls.filter(([name]) => name !== 'git.remoteStatus.get').length, 2);
  now += 1;
  render(project);
  await settle();
  assert.equal(calls.filter(([name]) => name !== 'git.remoteStatus.get').length, 4);
  assert.equal(find('.ag-pd-rules-card'), card);
  assert.equal(find('.ag-pd-doc-group').open, false);
});

test('Rules card ignores late responses across re-entry and skips remote or missing files', async t => {
  const { render, find, window } = setup(t);
  const first = Promise.withResolvers(), calls = [];
  window.__agProjectCall = (name, payload) => {
    calls.push([name, payload]);
    if (name !== 'studio.guidelines.get') return { ok: true, hasGit: true, hasRemote: false };
    const guideCalls = calls.filter(([n]) => n === 'studio.guidelines.get').length;
    return guideCalls === 1 ? first.promise : { ok: true, rootAgents: { exists: false } };
  };
  render(project);
  render(remote);
  render(project);
  await settle();
  first.resolve({ ok: true, rootAgents: { exists: true, lineCount: 42 } });
  await settle();
  assert.deepEqual(calls.filter(([name]) => name === 'studio.guidelines.get'), Array(2).fill(['studio.guidelines.get', { repoRoot: '/repo' }]));
  assert.equal(find('.ag-pd-rules-preview').textContent, '尚未配置，点击创建');
  assert.equal(find('.ag-pd-pending, .ag-pd-doc-count'), null);
  assert.deepEqual([...find('.ag-pd-rules-card').querySelectorAll('.ag-pd-doc-group summary')].map(s => s.textContent), ['项目记忆']);
});

test('Room preserves header and row nodes across ticks and invalidates only changed content', t => {
  let age = '1m';
  const { render, find, window } = setup(t, { formatAge: () => age });
  const el = render(project);
  const header = find('.ag-pd-header'), row = find('.ag-pd-chat-row');
  row.focus();
  const next = structuredClone(project);
  next.chats[1].lastSec++;
  next.chats[2].title = 'Updated archive';
  for (let i = 0; i < 3; i++) {
    assert.equal(render(next, [next, remote]), el);
    assert.equal(find('.ag-pd-header'), header);
    assert.equal(find('.ag-pd-chat-row'), row);
    assert.equal(document.activeElement, row);
  }
  const renamed = { ...remote, name: 'Studio' };
  render(next, [next, renamed]);
  assert.equal(find('.ag-pd-switcher').options[1].textContent, 'Studio');
  assert.equal(find('.ag-pd-chat-row'), row);
  age = '2m';
  render(next, [next, renamed]);
  assert.equal(find('.ag-pd-chat-row time').textContent, '2m');
  const search = find('[type="search"]');
  search.value = 'del';
  search.dispatchEvent(new window.Event('input'));
  const result = find('.ag-pd-chat-row');
  next.chats[0].waiting = false;
  render(next, [next, renamed]);
  assert.equal(find('.ag-pd-chat-row'), result);
  assert.equal(find('[data-filter="waiting"]'), null);
  next.chats[1].title = 'Delivered';
  render(next, [next, renamed]);
  assert.equal(find('.ag-pd-title').textContent, 'Delivered');
});

test('Fallback menu forwards model and planner options and dismisses on outside click or room change', t => {
  const api = {}, calls = [];
  const variant = { opt: { value: 1 }, effort: 'High' };
  const planner = { opt: { value: 2 }, plannerOpt: { value: 3 }, effort: 'XHigh' };
  const activeFamily = { baseName: 'Gemini 4 Neon', variants: [variant] };
  const fam = { baseName: 'Orchestrator · Carbon', variants: [planner] };
  const { render, find } = setup(t, { modelEffortPicker: false, modelApi: {
    discoverModelSelectorApi: () => api,
    buildModelCatalog: () => ({
      activeFamily, activeVariant: variant, primaryFamilies: [activeFamily], moreFamilies: [{ fam }],
    }),
    pickVariantForFamily: family => family.variants[0],
    applyModelSelectionOption: (...args) => calls.push(args),
  } });
  render(project);
  const trigger = find('#ag-pd-model-btn');
  trigger.click();
  find('[data-ag-pd-model-family="Orchestrator · Carbon"]').click();
  assert.deepEqual(calls, [[api, planner.opt, planner.plannerOpt]]);
  assert.equal(find('.ag-pd-model-effort').textContent, 'XHigh');
  assert.equal(find('#ag-pd-model-menu'), null);
  trigger.click();
  find('textarea').click();
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  trigger.click();
  assert.ok(find('#ag-pd-model-menu'));
  render(remote);
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(find('#ag-pd-model-btn'), null);
});

test('AC6 manual rows filter, search, open and submit native pin, rename and archive patches', t => {
  const patches = [], opened = [];
  const { render, find, window } = setup(t, {
    onMutateChat: (id, patch) => patches.push([id, patch]), onOpenChat: id => opened.push(id),
  });
  const el = render(project);
  const rows = () => [...el.querySelectorAll('.ag-pd-chat-row')].map(row => row.dataset.cid);
  assert.deepEqual(rows(), ['b', 'a']);
  assert.match(el.textContent, /对话 \(2\).*全部.*待确认.*运行中.*已置顶/);
  for (const [filter, id] of [['pinned', 'b'], ['running', 'b'], ['waiting', 'a']]) {
    find('[data-filter="' + filter + '"]').click();
    assert.deepEqual(rows(), [id]);
  }
  find('[data-filter="all"]').click();
  const search = find('[type="search"]');
  search.value = 'DEL';
  search.dispatchEvent(new window.Event('input'));
  assert.deepEqual(rows(), ['b']);
  find('[data-action="pin"]').click();
  find('[data-action="rename"]').click();
  const input = find('.ag-pd-rename');
  input.value = '  New title  ';
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  find('[data-action="archive"]').click();
  assert.deepEqual(patches, [['b', { pinned: false }], ['b', { title: 'New title' }], ['b', { archived: true }]]);
  assert.deepEqual(opened, []);
  find('.ag-pd-chat-row').click();
  assert.deepEqual(opened, ['b']);
});
