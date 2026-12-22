import '../hermetic-preload.mjs';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { loadStudioPrefs, saveStudioPrefs } from '../../core/daemon/prefs-bundle.mjs';
import { getWorkingGuidelines } from '../../core/daemon/services/memory-rules-service.mjs';
import { DEFAULT_PROJECT_HUB, validateProjectHubPrefs } from '../../studio/shared/project-hub-schema.mjs';
import { buildUserCustomJs } from '../../studio/build.mjs';
import { waitFor } from '../helpers/wait.mjs';

const read = file => readFileSync(new URL('../../' + file, import.meta.url), 'utf8');
const { code: bundle } = await buildUserCustomJs({ writeToRepo: false });

const styles = read('studio/styles/00-tokens.css') + read('studio/styles/projects-grid-modal.css');
const view = '#ag-claude-projects-view';
const localCard = '.ag-hub-card[data-logical-id="local::repo"]';
const remote = 'rc~home~00000000-0000-4000-8000-000000000001';
const nowSec = Math.floor(Date.now() / 1000);
const dismissalStore = 'ag_hub_dismissed_v1';
const chat = summary => ({
  projectId: 'repo', summary, lastModifiedTime: nowSec, annotations: { lastUserViewTime: nowSec },
});
const local = { id: 'repo', name: 'MAGA', folderUris: ['file:///repo'] };
const twin = { id: 'repo', locationId: 'rc~home', name: 'agy-studio' };

function launch(t, { usage, guidelines, rpcHandler, sidebarActions, sidebarRouter, modelEffortPicker = true,
  summaries, projects = [local, twin], savedDismissals,
  stateDir, noStore = false, disconnected = false } = {}) {
  if (!stateDir) {
    stateDir = mkdtempSync(join(tmpdir(), 'hub-wiring-'));
    t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  }
  const prefs = () => ({ ...loadStudioPrefs({ stateDir }), modelEffortPicker });
  const { window } = new JSDOM('<!doctype html><aside class="bg-sidebar">' +
    '<button data-testid="automations-button"></button><button data-testid="customize-sidebar-button"></button>' +
    '<div data-testid="conversation-list-sidebar"></div></aside>', {
    url: 'https://127.0.0.1/', runScripts: 'outside-only', pretendToBeVisual: true,
  });
  t.after(() => { window.__agyStudio?.dispose(); window.close(); });
  if (savedDismissals) window.localStorage.setItem(dismissalStore, savedDismissals);
  const doc = window.document;
  const find = selector => doc.querySelector(selector);
  const all = selector => [...doc.querySelectorAll(selector)];
  const click = selector => {
    const target = find(selector);
    assert.ok(target, selector);
    target.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
  };
  const escape = () => doc.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  const controls = {
    filterBy: ['env:local'], toggleFilter: t.mock.fn(),
    locations: [{ id: 'local' }, { id: 'rc~home', availability: 'online', label: 'Home PC' }],
  };
  const state = {
    sidebarProjects: { projects },
    trajectorySummaries: { summaries: summaries ?? { root: chat('Build'), [remote]: chat('Remote work') }, indexes: {} },
  };
  find('[data-testid="customize-sidebar-button"]').__reactFiber$env = { memoizedProps: controls };
  if (!noStore) find('[data-testid="conversation-list-sidebar"]').__reactFiber$store = {
    memoizedProps: { sidebarStore: { getState: () => state }, sidebarActions, sidebarRouter },
  };
  const calls = [];
  const requests = name => calls.filter(call => call.name === name).map(call => call.payload);
  window.TextEncoder = TextEncoder;
  window.ctx = { modules: { i18n: true, claudeUxProjects: true }, studioPrefs: prefs(), onCleanup() {} };
  if (!disconnected) window.__agProjectCall = (name, payload) => {
    calls.push({ name, payload: structuredClone(payload) });
    if (rpcHandler) {
      const custom = rpcHandler(name, payload);
      if (custom !== undefined) return custom;
    }
    if (name === 'studio.usage.get' && usage) return usage(payload);
    if (name === 'studio.guidelines.get' && guidelines) return typeof guidelines === 'function' ? guidelines(payload) : guidelines;
    if (name === 'studio.prefs.get') return { ok: true, prefs: prefs() };
    if (name === 'studio.prefs.save') return saveStudioPrefs(payload, { stateDir });
    return { ok: false, error: 'unknown_action' };
  };
  window.eval(bundle);
  const open = () => click('#ag-claude-projects-nav-btn');
  open();
  return { window, doc, find, all, click, escape, open, state, controls, requests, stateDir, hub: () => prefs().projectHub };
}

test('W1 single Cockpit opens across online terminals and preserves sidebar filters', t => {
  const { all, find, open, requests, controls } = launch(t);
  assert.equal(find(view).dataset.agProjView, 'hub');
  assert.equal(all(view + ' [data-view]').length, 0);
  assert.equal(find(view + ' .ag-proj-strip'), null);
  assert.deepEqual(all('.ag-proj-tools > *').map(el => el.id || el.textContent),
    ['项目', 'ag-proj-search-input', 'ag-proj-sort', '+ 新建项目', '×']);
  assert.equal(find('.ag-hub-decisions'), null);
  assert.deepEqual(all('#ag-proj-sort option').map(o => o.textContent), ['最近活跃', '用量', '名称']);
  assert.ok(find('.ag-hub-routine-strip'));
  assert.equal(all('.ag-hub-grid .ag-hub-card').length, 2);
  assert.deepEqual(all('.ag-hub-terminal-section').map(section => section.dataset.terminalId), ['local', 'rc~home']);
  assert.match(find('[data-terminal-id="rc~home"] .ag-hub-terminal-head').textContent, /Home PC/);
  assert.equal(requests('studio.inbox.get').length, 0);
  open();
  open();
  assert.equal(find(view).dataset.agProjView, 'hub');
  assert.equal(requests('studio.inbox.get').length, 0);
  assert.deepEqual(controls.filterBy, ['env:local']);
  assert.equal(controls.toggleFilter.mock.callCount(), 0);
});

test('W1 openProjectsView resolves native, instance and logical IDs and falls back to the Cockpit', t => {
  const { window, find, all, escape, click, hub } = launch(t, { summaries: {
    root: chat('Build'), [remote]: { ...chat('Remote work'), waitingSteps: [{}] },
  } });
  const openProject = window.__agyStudio.openProject;
  for (const [id, name, cid] of [['repo', 'MAGA', 'root'], ['rc~home::repo', 'agy-studio', remote]]) {
    openProject(id);
    assert.equal(find('.ag-pd-switcher').selectedOptions[0].textContent, name);
    assert.equal(find('.ag-pd-chat-row').dataset.cid, cid);
    assert.equal(!!find('.ag-pd-side'), id === 'repo');
    assert.equal(find('.ag-pd-columns').dataset.single, id === 'repo' ? undefined : 'true');
    assert.equal(find('.ag-proj-tools').hidden, true);
    assert.equal(find('.ag-proj-tools [data-view], .ag-proj-strip'), null);
    escape();
    assert.ok(find('.ag-hub-portfolio'));
    assert.equal(find('.ag-proj-tools').hidden, false);
  }
  click(localCard + ' .ag-hub-menu-toggle');
  click('.ag-hub-menu:not([hidden]) [data-action="link"]');
  click('.ag-hub-link-popover [data-instance-key="rc~home::repo"]');
  const groupId = hub().groups[0].id;
  openProject(groupId);
  assert.equal(find('.ag-pd-switcher').value, groupId);
  assert.equal(all('.ag-pd-chat-row').length, 2);
  for (const id of ['missing', '']) {
    openProject(id);
    assert.ok(find('.ag-hub-portfolio'));
    assert.equal(find('.ag-hub-room'), null);
  }
  escape();
  assert.equal(find(view), null);
});

test('AC3 AC5 usage sorts existing cards on arrival and hydrates local detail without Git scans', async t => {
  const pending = Promise.withResolvers();
  const { find, click, all, window, requests } = launch(t, {
    projects: [local, { id: 'other', name: 'Alpha', folderUris: ['file:///other'] }, twin],
    summaries: {
      root: chat('Build'), archived: { ...chat('Archived'), archived: true },
      child: { ...chat('Worker'), parentConversationId: 'root' }, hidden: { ...chat('Hidden'), agentInitiated: true },
    },
    usage: payload => payload.projectGroups ? pending.promise : {
      ok: true, days: [{ date: '2025-01-01', output: 34200000 }], byChat: { root: { totalTokens: 34200000 } },
    },
    guidelines: { ok: true, rootAgents: { exists: false },
      memoryNotes: [{ relPath: '.agents/memory/legacy.md', text: 'Saved note' }],
    },
  });
  await settle();
  const cards = () => all('[data-terminal-id="local"] .ag-proj-card');
  const first = cards()[0];
  assert.equal(first.dataset.agProjId, 'repo');
  assert.doesNotMatch(find(view).textContent, /Archived|Worker|Hidden|待合并|landable|⎇|AGENTS|worktree/);
  const sort = find('#ag-proj-sort');
  function change(mode) {
    sort.value = mode;
    sort.dispatchEvent(new window.Event('change'));
  }
  change('usage');
  pending.resolve({ ok: true, byProject: { repo: { totalTokens: 20 }, other: { totalTokens: 3000 } } });
  await settle();
  assert.equal(cards()[1], first);
  assert.equal(cards()[0].querySelector('.ag-proj-card-usage').textContent, '3.0k');
  change('recent');
  assert.equal(cards()[0], first);
  change('name');
  assert.equal(cards()[1], first);
  click(localCard);
  await settle();
  assert.ok(find('.ag-pd-side > .ag-pd-env-card + .ag-pd-remote-card + #agy-pd-usage-slot #agy-pd-usage-card .ag-ov-card-body'));
  assert.ok(find('#agy-pd-usage-slot + .ag-pd-rules-card'));
  assert.deepEqual(requests('studio.guidelines.get'), [{ repoRoot: '/repo' }]);
  assert.match(find('.ag-pd-rules-card').textContent, /AGENTS\.md尚未配置，点击创建.*项目记忆.*legacy\.mdSaved note/);
  assert.equal(find('#agy-pd-hero-usage').textContent, '累计 34.2M');
  const pill = '.ag-pd-main .ag-pd-chat-row[data-editable="true"] .ag-pd-chat-meta > [data-ag-pd-chat-usage="root"]';
  assert.ok(find(pill + ' + time'));
  assert.equal(find(pill).textContent, '34.2M');
  const search = find('.ag-pd-controls input');
  search.value = 'none';
  search.dispatchEvent(new window.Event('input'));
  assert.equal(find(pill), null);
  search.value = '';
  search.dispatchEvent(new window.Event('input'));
  assert.equal(find(pill).textContent, '34.2M');
  assert.equal(requests('studio.usage.get').filter(call => call.conversationIds).length, 1);
  const calls = requests('studio.usage.get');
  const grid = calls.find(call => call.projectGroups);
  assert.deepEqual(grid.projectDirs, { repo: '/repo', other: '/other' });
  const detail = calls.find(call => call.conversationIds);
  assert.deepEqual(detail.conversationIds.sort(), ['archived', 'child', 'hidden', 'root']);
  assert.equal(detail.projectDir, '/repo');
  assert.equal(all('.ag-pd-chat-row').length, 1);
  click('.ag-pd-tools button');
  assert.deepEqual(requests('host.file.reveal'), [{ dirPath: '/repo', targetPath: '/repo', openFolder: true }]);
  for (const name of ['studio.inbox.get', 'project.map.read', 'project.ledger.read', 'git.landingStatus.get',
    'project.workspace.read', 'git.worktree.list']) {
    assert.deepEqual(requests(name), []);
  }
  click('.ag-pd-chat-row');
  assert.equal(window.location.pathname, '/c/root');
  assert.equal(find(view), null);
});

test('Local rail shortens the home path and opens the original folder from both environment actions', t => {
  const dirPath = '/Users/dev/Developer/MAGA';
  const { find, click, requests } = launch(t, { projects: [{ ...local, folderUris: ['file://' + dirPath] }] });
  click(localCard);
  const env = find('.ag-pd-env-card');
  assert.match(env.textContent, /本机工作区.*MAGA.*~\/Developer\/MAGA/);
  assert.doesNotMatch(env.textContent, /worktree|branch|⎇|\/Users\//i);
  click('.ag-pd-env-head button');
  click('.ag-pd-env-card button[title]');
  assert.deepEqual(requests('host.file.reveal'), Array(2).fill({ dirPath, targetPath: dirPath, openFolder: true }));
});

test('Guidelines scan supplies sorted memory files and rule descriptions to the expanded rail', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'hub-docs-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const repoRoot = join(stateDir, 'repo');
  const memory = join(repoRoot, '.agents', 'memory'), rules = join(repoRoot, '.agents', 'rules');
  const files = new Map([
    [join(memory, 'host-quirks.md'), 'A\r\nB'], [join(memory, 'MEMORY.md'), 'Index'],
    [join(memory, 'ignore.txt'), 'Skip'], [join(memory, 'dead-ends.md'), 'A\nB\nC'],
    [join(rules, 'ui-pure-dom.md'), '---\ndescription: Safe rendering\n---\nUse DOM'],
  ]);
  // Virtual project files keep the daemon scan isolated from workspace rules and memory.
  const { existsSync, readdirSync, readFileSync: readFile } = fs;
  t.mock.method(fs, 'existsSync', path => path === memory || path === rules || files.has(path) || existsSync(path));
  t.mock.method(fs, 'readdirSync', (dir, opts) => {
    if (dir !== memory && dir !== rules) return readdirSync(dir, opts);
    const entries = [...files.keys()].filter(path => path.startsWith(dir)).map(path => ({
      name: path.slice(dir.length + 1), isFile: () => true,
    }));
    return [...entries, { name: 'folder.md', isFile: () => false }];
  });
  t.mock.method(fs, 'readFileSync', (file, opts) => files.get(file) ?? readFile(file, opts));
  const guidelines = getWorkingGuidelines({ repoRoot }, { stateDir, homeDir: stateDir });
  assert.equal(guidelines.memory.topicCount, 2);
  assert.equal('count' in guidelines.memory, false);
  assert.deepEqual(guidelines.memory.topics, ['dead-ends.md', 'host-quirks.md'].map((name, i) => ({
    name, relPath: '.agents/memory/' + name, path: join(memory, name), lineCount: 3 - i,
  })));
  const { all, click, find, window, requests } = launch(t, {
    guidelines,
    stateDir,
    rpcHandler(name, payload) {
      if (name === 'project.doc.read') return { ok: true, repoRoot, relPath: payload.relPath, absPath: join(repoRoot, payload.relPath), exists: true, content: '# Doc\n', hash: 'h1', lineCount: 1, bytes: 6 };
      if (name === 'project.context.read') return { ok: true, instructions: '# Repo\n', files: [], extraFolders: [] };
    },
  });
  click(localCard);
  await settle();
  const rows = all('.ag-pd-rules-card .ag-pd-doc-group[open] .ag-pd-doc-row');
  assert.deepEqual(rows.map(row => row.dataset.agPdDoc), ['.agents/rules/ui-pure-dom.md', '.agents/memory/MEMORY.md', '.agents/memory/dead-ends.md', '.agents/memory/host-quirks.md']);
  const drawer = t.mock.method(window.__agyStudio.settings, 'openDrawer', () => {});
  rows[0].click();
  await settle();
  assert.equal(drawer.mock.callCount(), 0, 'clicking a project doc opens the in-place modal, never generic Settings');
  assert.ok(find('#ag-claude-project-modal [data-ag-pd-modal="doc"]'));
  assert.equal(requests('project.doc.read').at(-1)?.relPath, '.agents/rules/ui-pure-dom.md');
});

test('AC6 local actions reach native annotation store and in-place Project Doc Editor covers AGENTS.md, memory, locks & M2 mount', async t => {
  const calls = [];
  let mounted = false;
  let docHash = 'hash-v1';
  let docContent = '- [2026-12-18] Initial pitfall\n';
  let agentsBody = '# Repo Agents\n';
  let recentNotes = [{ noteId: 'note-1', cid: 'c1', topic: 'quirks', relPath: '.agents/memory/quirks.md', text: 'Initial pitfall' }];
  const guidelines = () => ({
    ok: true, repoRoot: '/repo', projectName: 'MAGA', memoryIndexMounted: mounted, memoryIndexRuleRel: mounted ? '.agents/rules/local-memory-index.md' : '',
    rootAgents: { layer: 1, kind: 'root_agents', label: 'AGENTS.md', relPath: 'AGENTS.md', path: '/repo/AGENTS.md', exists: true, lineCount: 2 },
    onDemandRules: [],
    memory: { layer: 3, kind: 'memory', indexPath: '/repo/.agents/memory/MEMORY.md', exists: true, indexExists: true, topicCount: 1, topics: [{ name: 'quirks.md', relPath: '.agents/memory/quirks.md', lineCount: 1 }] },
    memoryNotes: [...recentNotes],
    deterministicLocks: { present: true, locksFile: '/repo/.agents/locks.json', lockedFilesCount: 1, paramLocksCount: 0, bannedPatternsCount: 0, items: [{ kind: 'file', label: 'config/prod.json', quote: 'Read only' }] },
  });
  const { click, find, window, requests } = launch(t, {
    guidelines,
    sidebarActions: { updateConversationAnnotations: (...args) => calls.push(structuredClone(args)) },
    rpcHandler(name, payload) {
      if (name === 'project.context.read') return { ok: true, instructions: agentsBody, files: [{ relPath: 'a.txt', name: 'a.txt' }], extraFolders: [] };
      if (name === 'project.context.save') { agentsBody = payload.instructions; return { ok: true, instructions: agentsBody, files: payload.files, extraFolders: [] }; }
      if (name === 'project.doc.read') return { ok: true, repoRoot: '/repo', relPath: payload.relPath, absPath: '/repo/' + payload.relPath, exists: true, content: docContent, hash: docHash, lineCount: 1, bytes: docContent.length };
      if (name === 'project.doc.save') {
        if (payload.baseHash !== docHash) return { ok: false, error: 'conflict_stale_hash', currentHash: docHash };
        docContent = payload.content; docHash = 'hash-v2';
        return { ok: true, repoRoot: '/repo', relPath: payload.relPath, absPath: '/repo/' + payload.relPath, exists: true, hash: docHash, lineCount: 2, bytes: docContent.length };
      }
      if (name === 'project.doc.mountMemoryIndex') { mounted = true; return { ok: true, mounted: true, memoryIndexMounted: true, relPath: '.agents/rules/local-memory-index.md' }; }
      if (name === 'studio.guidelines.undo') { recentNotes = recentNotes.filter(n => n.noteId !== payload.noteId); return { ok: true, undone: true }; }
      if (name === 'host.file.reveal') return { ok: true };
    },
  });
  click(localCard);
  await settle();
  click('[data-action="pin"]');
  await settle();
  click('[data-action="archive"]');
  await settle();
  assert.deepEqual(calls, [['root', { pinned: true }, true], ['root', { archived: true }, true]]);
  const drawer = t.mock.method(window.__agyStudio.settings, 'openDrawer', () => {});

  // 1. Open AGENTS.md in-place editor & save via project.context.save (single writer)
  click('.ag-pd-tools button:nth-child(2)');
  await settle();
  assert.equal(drawer.mock.callCount(), 0);
  const ta = find('#ag-pm-doc-textarea');
  assert.equal(ta.value, '# Repo Agents\n');
  ta.value = '# Updated Agents\n';
  ta.dispatchEvent(new window.Event('input', { bubbles: true }));
  click('[data-ag-pd-save]');
  await settle();
  assert.equal(requests('project.context.save').at(-1)?.instructions, '# Updated Agents\n');
  click('[data-ag-pm-close]');

  // 2. Open memory card, mount memory index (M2), undo a note, and save via project.doc.save with baseHash
  click('[data-ag-pd-doc=".agents/memory/quirks.md"]');
  await settle();
  assert.ok(find('[data-ag-pd-mount-memory="1"]'));
  click('[data-ag-pd-mount-memory="1"]');
  await settle();
  assert.equal(mounted, true);
  click('[data-ag-pd-undo-note="note-1"]');
  await settle();
  assert.equal(requests('studio.guidelines.undo').at(-1)?.noteId, 'note-1');
  const memTa = find('#ag-pm-doc-textarea');
  memTa.value = '# Curated Quirks\n- Keep clean\n';
  memTa.dispatchEvent(new window.Event('input', { bubbles: true }));
  click('[data-ag-pd-save]');
  await settle();
  assert.equal(requests('project.doc.save').at(-1)?.baseHash, 'hash-v1');
  click('[data-ag-pm-close]');

  assert.equal(find('[data-ag-pd-pending]'), null);

  // 3. Inspect read-only locks & reveal locks.json
  click('[data-ag-pd-doc=".agents/locks.json"]');
  await settle();
  const locksBox = find('[data-ag-pd-locks="present"]');
  assert.ok(locksBox);
  assert.equal(locksBox.querySelectorAll('input, textarea, select').length, 0);
  assert.match(locksBox.textContent || '', /只读展示/);
  click('[data-ag-pd-reveal="/repo/.agents/locks.json"]');
  await settle();
  assert.equal(requests('host.file.reveal').at(-1)?.targetPath, '/repo/.agents/locks.json');
  assert.equal(drawer.mock.callCount(), 0, 'generic Settings drawer must never open from Project Page');
});

test('Memory curation refreshes the room, promotes, dismisses, undoes replacement and prefills without submitting', async t => {
  let candidates = Array.from({ length: 5 }, (_, i) => ({
    anchorId: 'item-' + i, kind: 'veto', when: 'release', text: 'Skip ' + i,
    ts: Date.UTC(2026, 10, 4), branch: 'dev', rel: 'src/ui',
  }));
  const replacement = { noteId: 'mem:123456789abc', cid: 'source', topic: 'tips', text: 'new', replacedLine: '- prior lesson' };
  let recentReplacements = [replacement];
  const summary = () => ({
    count: candidates.length, threshold: 5, ready: candidates.length >= 5, candidates, recentReplacements,
  });
  const sidebarRouter = {
    state: { location: { pathname: '/c/old' } },
    navigate({ to, search }) {
      this.state.location = { pathname: to, search };
      state.newConvoResourceSelector = { lastSelectedProjectId: search.project };
      doc.body.appendChild(box);
    },
  };
  const { click, find, requests, state, doc, window } = launch(t, {
    sidebarRouter,
    guidelines: () => ({ ok: true, rootAgents: { exists: false }, anchorCuration: summary() }),
    rpcHandler(name, payload) {
      if (name === 'anchors.candidates.get') return { ok: true, ...summary(), curationPrompt: 'Review ' + candidates.length };
      if (name === 'anchors.candidate.promote' || name === 'anchors.candidate.dismiss') {
        candidates = candidates.filter(c => c.anchorId !== payload.anchorId);
        return { ok: true };
      }
      if (name === 'studio.guidelines.undo') {
        recentReplacements = recentReplacements.filter(r => r.noteId !== payload.noteId);
        return { ok: true, undone: true };
      }
    },
  });
  const row = '.ag-pd-doc-group [data-ag-pd-curation]';
  click(localCard);
  await settle();
  assert.equal(find(row).textContent, '待提炼踩坑 5/5');
  assert.equal(find(row).dataset.ready, '1');
  click(row);
  await settle();
  const modal = '#ag-claude-project-modal [data-ag-pd-modal="curation"]';
  assert.deepEqual(requests('anchors.candidates.get')[0], { repoRoot: '/repo', projectName: 'MAGA', lang: 'zh' });
  assert.match(find(modal).textContent, /新对话提炼.*长期否决.*2026-11-04 · dev · src\/ui.*语境：release.*Skip 0.*立即写入.*划掉/);
  assert.match(find(modal).textContent, /最近替换.*prior lesson.*撤销还原/);
  click('[data-ag-pd-promote="item-0"]');
  await settle();
  assert.deepEqual(requests('anchors.candidate.promote'), [
    { repoRoot: '/repo', anchorId: 'item-0', topic: 'conventions', text: '[release] Skip 0' },
  ]);
  assert.equal(find(row).textContent, '待提炼踩坑 4/5');
  assert.equal(find(row).dataset.ready, undefined);
  assert.equal(find('[data-ag-pd-candidate="item-0"]'), null);
  click('[data-ag-pd-dismiss="item-1"]');
  await settle();
  assert.deepEqual(requests('anchors.candidate.dismiss'), [
    { repoRoot: '/repo', anchorId: 'item-1', reason: 'dismissed_in_ui' },
  ]);
  assert.equal(find(row).textContent, '待提炼踩坑 3/5');
  click('[data-ag-pd-undo-note]');
  await settle();
  assert.deepEqual(requests('studio.guidelines.undo'), [
    { repoRoot: '/repo', cascadeId: 'source', noteId: replacement.noteId },
  ]);
  assert.equal(find('[data-ag-pd-undo-note]'), null);
  const box = doc.createElement('div'), editor = doc.createElement('div');
  box.id = 'antigravity.agentSidePanelInputBox';
  editor.dataset.lexicalEditor = 'true';
  box.appendChild(editor);
  const submit = t.mock.fn(), copied = [];
  const inputBoxRef = { current: { lexicalRef: { current: { getRootElement: () => editor } }, submit } };
  box.__reactFiber$input = { memoizedProps: { value: { inputBoxRef }, handleSubmit: submit } };
  Object.defineProperty(window.navigator, 'clipboard', { value: { writeText: async text => copied.push(text) } });
  click('[data-ag-pd-distill]');
  await waitFor(() => editor.textContent === 'Review 3', { label: 'new project draft' });
  assert.equal(sidebarRouter.state.location.pathname, '/');
  assert.equal(sidebarRouter.state.location.search.project, 'repo');
  assert.equal(find(modal), null);
  assert.equal(submit.mock.callCount(), 0);
  assert.deepEqual(copied, []);

  editor.textContent = 'personal draft';
  click('#ag-claude-projects-nav-btn');
  click(localCard);
  await settle();
  click(row);
  await settle();
  click('[data-ag-pd-distill]');
  await waitFor(() => copied.length);
  assert.equal(editor.textContent, 'personal draft');
  assert.deepEqual(copied, ['Review 3']);
  assert.equal(submit.mock.callCount(), 0);
});

test('W5 linked terminal cards share a room, persist revisions and support undo', async t => {
  const { find, all, click, hub, requests } = launch(t);
  await settle();
  click(localCard + ' .ag-hub-menu-toggle');
  const link = '.ag-hub-menu:not([hidden]) [data-action="link"]';
  assert.equal(find(link).textContent, '关联为同一项目');
  click(link);
  assert.equal(all('.ag-hub-link-popover button').length, 1);
  click('.ag-hub-link-popover [data-instance-key="rc~home::repo"]');
  assert.equal(hub().rev, 1);
  assert.deepEqual(hub().groups[0].members, ['local::repo', 'rc~home::repo']);
  const linked = () => all('[data-action="unlink"]').map(el => el.textContent);
  assert.deepEqual(linked(), ['解除关联', '解除关联']);
  assert.deepEqual(all('.ag-hub-card').map(el => el.dataset.logicalId), [hub().groups[0].id, hub().groups[0].id]);
  click('[data-terminal-id="rc~home"] .ag-hub-card');
  assert.equal(all('.ag-pd-chat-row').length, 2);
  click('.ag-pd-back');
  click('.ag-hub-menu-toggle');
  assert.equal(find('[data-action="unlink"]').textContent, '解除关联');
  click('[data-action="unlink"]');
  assert.equal(all('.ag-hub-card').length, 2);
  assert.deepEqual(linked(), []);
  assert.deepEqual(hub().groups, []);
  click('#ag-projects-float-toast button');
  assert.deepEqual(linked(), ['解除关联', '解除关联']);
  assert.deepEqual(requests('studio.prefs.save').map(p => p.projectHub.rev), [1, 2, 3]);
  assert.equal(requests('studio.inbox.get').length, 0);
});

test('W6 hints prioritize the remote twin, routine edits and bulk classification remain reversible', t => {
  const { click, find, all, hub } = launch(t, {
    projects: [local, { id: 'other', name: 'AAA' }, twin],
    summaries: { a: chat('Audit'), b: chat('Audit'), c: chat('Audit'), [remote]: chat('Review') },
  });
  const option = action => localCard + ' + .ag-hub-menu [data-action="' + action + '"]';
  click(localCard + ' .ag-hub-menu-toggle');
  click(option('link'));
  assert.equal(find('.ag-hub-link-popover button').dataset.instanceKey, 'rc~home::repo');
  click('.ag-hub-routine-banner [data-routine="confirm"]');
  assert.equal(hub().categories[0].scope, 'series');
  click('.ag-hub-routine-strip > button');
  assert.equal(all('.ag-hub-dots .ag-hub-dot').length, 14);
  click('#ag-projects-float-toast button');
  assert.deepEqual(hub().categories, []);
  click(localCard + ' .ag-hub-menu-toggle');
  click(option('routine'));
  assert.equal(find(localCard), null);
  assert.deepEqual(hub().categories, [{ scope: 'instance', key: 'local::repo', value: 'routine' }]);
  click('.ag-hub-routine-row button:last-child');
  assert.ok(find(localCard));
  assert.equal(hub().rev, 4);
});

test('W9 legacy defaults, secret stripping, endpoint validation and total UTF-8 cap', () => {
  const old = { v: 1, rev: 5, groups: [], categories: [] };
  const validate = synthesis => validateProjectHubPrefs({ ...old, synthesis });
  assert.deepEqual(validate(undefined), { ...DEFAULT_PROJECT_HUB, rev: 5 });
  const localModel = { provider: 'openai-compatible', model: 'local/1214', baseUrl: 'http://localhost:8000/v1' };
  assert.deepEqual(validate({ ...localModel, apiKey: 'secret', token: 'secret' }).synthesis, localModel);
  for (const baseUrl of ['http://example.org', 'https://key@host', 'https://host/v1?key=secret', 'file:///tmp']) {
    assert.equal(validate({ ...localModel, baseUrl }), null);
  }
  assert.equal(validate({ provider: 'unknown' }), null);
  const categories = [{ scope: 'series', key: '界'.repeat(21750), value: 'routine' }];
  assert.ok(validateProjectHubPrefs({ ...old, categories }));
  assert.equal(validateProjectHubPrefs({ ...old, categories, synthesis: { ...localModel, model: 'x'.repeat(120) } }), null);
});

function installModelSelector(doc) {
  const native = doc.createElement('button');
  native.dataset.testid = 'model-selector-trigger';
  const modelOptions = [
    { label: 'Gemini 4 Neon (Medium)', value: 1 }, { label: 'Gemini 4 Neon (High)', value: 2 },
    { label: 'Gemini 4 Argon (Medium)', value: 3 },
  ];
  const api = { modelOptions, selectedModel: modelOptions[1], setSelectedModel(opt) { api.selectedModel = opt; } };
  native.__reactFiber$selector = { memoizedProps: { value: api } };
  doc.body.append(native);
  return api;
}

test('Project composer urgently mounts the shared shadow capsule on a visible inline-flex host', t => {
  const { doc, window, find, click } = launch(t);
  const api = installModelSelector(doc);
  api.modelOptions.push({ label: 'Orchestrator (Neon)', value: 4, modelId: 'gemini-pro-orchestrator-neon' });
  const style = doc.createElement('style');
  style.textContent = styles;
  doc.head.append(style);
  const kernel = window.__agyStudio.kernel;
  const dirty = t.mock.method(kernel, 'markDirty');
  click(localCard);
  assert.ok(dirty.mock.calls.some(({ arguments: [topics, urgent] }) => topics[0] === 'composer' && urgent === true));
  const right = find('.ag-pd-composer-right');
  const css = window.getComputedStyle(right);
  // Flex items blockify inline-flex. Check both the authored declaration and its computed layout.
  assert.match(styles, /\.ag-pd-composer-right\s*\{[^}]*\bdisplay:\s*inline-flex;/);
  assert.equal(css.display, 'flex');
  assert.equal(css.position, 'relative');
  assert.doesNotMatch(styles, /#ag-pd-model-btn\b/);
  // jsdom has no layout. Supply only the visible footer's offset parent.
  Object.defineProperty(right, 'offsetParent', { value: right.parentElement });
  kernel.flush(true);
  const trigger = right.querySelector('button[data-ag-pd-model-trigger="true"]');
  assert.equal(trigger.dataset.agyModelWrap, '1');
  assert.equal(window.getComputedStyle(trigger).opacity, '0');
  const shadow = right.querySelector('[data-agy-pd-picker-host="1"]').shadowRoot;
  assert.ok(shadow.querySelector('button[data-el="modelPicker"] .agy-mp-dot'));
  assert.ok(shadow.querySelector('.dk-model-options .agy-effort'));
  assert.equal(shadow.querySelector('.dk-orch-slot').hidden, false);
  assert.match(shadow.querySelector('button[data-el="modelPicker"]').textContent, /Neon/);
  assert.equal(window.__agyStudio.getProjectModelSelector(trigger).selectedModel, api.selectedModel);
  trigger.click();
  assert.equal(find('#ag-pd-model-menu'), null);
});

test('Disabled capsule uses the fallback model and effort menu and Escape keeps the room open', t => {
  const { doc, find, click, escape } = launch(t, { modelEffortPicker: false });
  const api = installModelSelector(doc);
  const { modelOptions } = api;
  click(localCard);
  const trigger = find('.ag-pd-composer-right #ag-pd-model-btn[data-ag-pd-model-trigger="true"]');
  assert.ok(trigger.querySelector('.agy-mp-dot'));
  assert.equal(trigger.style.getPropertyValue('--agy-model-accent'), '#e14d67');
  assert.equal(trigger.querySelector('.ag-pd-model-name').textContent, 'Neon');
  assert.equal(trigger.querySelector('.ag-pd-model-effort').textContent, 'High');
  assert.ok(trigger.querySelector('svg'));
  trigger.click();
  click('#ag-pd-model-menu .ag-pd-mm-eff');
  assert.equal(api.selectedModel, modelOptions[0]);
  assert.equal(find('.ag-pd-model-effort').textContent, 'Med');
  trigger.click();
  click('#ag-pd-model-menu [data-ag-pd-model-family="Gemini 4 Argon"]');
  assert.equal(api.selectedModel, modelOptions[2]);
  assert.equal(find('.ag-pd-model-name').textContent, 'Argon');
  assert.equal(trigger.style.getPropertyValue('--agy-model-accent'), '#7c5ce6');
  trigger.click();
  assert.ok(find('#ag-pd-model-menu'));
  escape();
  assert.equal(find('#ag-pd-model-menu'), null);
  assert.equal(find('#ag-pd-model-btn'), trigger);
  assert.equal(doc.activeElement, trigger);
});

test('Projects hides the top-right aux bar, preserves sidebar and caption controls on remount, and restores on close and dispose', t => {
  const { doc, find, window, escape, open } = launch(t);
  escape();
  const style = doc.createElement('style');
  style.textContent = '.flex { display: flex; } .inline-flex { display: inline-flex; }' + styles;
  doc.head.append(style);
  doc.body.append(JSDOM.fragment(
    '<div class="absolute right-0 z-50 flex items-center shrink-0">' +
      '<div class="relative flex items-center gap-1"><button data-testid="toggle-aux-sidebar"></button></div>' +
    '</div><div class="absolute left-0 top-0 z-50"><button data-testid="sidebar-toggle"></button></div>'
  ));
  const right = find('.absolute.right-0.z-50');
  const left = find('[data-testid="sidebar-toggle"]').parentElement;
  const display = el => window.getComputedStyle(el).display;
  const assertRestored = () => {
    assert.equal(doc.documentElement.hasAttribute('data-ag-projects-open'), false);
    assert.equal(find('[data-ag-projects-hidden-aux]'), null);
    assert.equal(display(right), 'flex');
    assert.notEqual(display(find('[data-testid="toggle-aux-sidebar"]')), 'none');
  };
  assertRestored();
  open();
  assert.equal(doc.documentElement.dataset.agProjectsOpen, 'true');
  assert.equal(right.dataset.agProjectsHiddenAux, '1');
  assert.equal(display(right), 'none');
  assert.equal(left.hasAttribute('data-ag-projects-hidden-aux'), false);
  assert.notEqual(display(left), 'none');
  escape();
  assertRestored();

  open();
  const inner = right.firstElementChild;
  t.mock.method(right, 'getBoundingClientRect', () => ({ width: 181, height: 40 }));
  window.__agyStudio.kernel.flush(true);
  assert.equal(right.hasAttribute('data-ag-projects-hidden-aux'), false);
  assert.equal(inner.dataset.agProjectsHiddenAux, '1');
  t.mock.method(inner, 'getBoundingClientRect', () => ({ width: 120, height: 57 }));
  window.__agyStudio.kernel.flush(true);
  assert.equal(inner.hasAttribute('data-ag-projects-hidden-aux'), false);
  assert.equal(inner.firstElementChild.dataset.agProjectsHiddenAux, '1');
  right.getBoundingClientRect.mock.restore();
  window.__agyStudio.kernel.flush(true);
  assert.equal(right.dataset.agProjectsHiddenAux, '1');

  // React remounts the toggle alongside the window controls, leaving the previous host in place.
  right.replaceChildren();
  doc.body.append(JSDOM.fragment(
    '<div class="absolute right-0 z-50 flex"><button data-testid="window-control-close"></button>' +
      '<button class="inline-flex" data-testid="toggle-aux-sidebar"></button></div>'
  ));
  window.__agyStudio.kernel.flush(true);
  const caption = find('[data-testid="window-control-close"]');
  const aux = find('[data-testid="toggle-aux-sidebar"]');
  assert.equal(right.hasAttribute('data-ag-projects-hidden-aux'), false);
  assert.equal(display(right), 'flex');
  assert.equal(caption.parentElement.hasAttribute('data-ag-projects-hidden-aux'), false);
  assert.equal(display(caption.parentElement), 'flex');
  assert.notEqual(display(caption), 'none');
  assert.equal(aux.dataset.agProjectsHiddenAux, '1');
  assert.equal(display(aux), 'none');
  window.__agyStudio.dispose();
  assertRestored();
});

test('W10 light and dark layouts share the workbench grid and compact rows', t => {
  const { doc, find, window, click } = launch(t, { summaries: {
    root: { ...chat('Build'), annotations: { markedAsUnread: true } },
    child: { ...chat('Worker'), parentConversationId: 'root' },
    other: chat('Release'), check: { ...chat('Verify'), parentConversationId: 'other' },
  } });
  const style = doc.createElement('style');
  style.textContent = styles;
  doc.head.append(style);
  const computed = selector => window.getComputedStyle(find(selector));
  assert.doesNotMatch(styles, /\.ag-proj-body\s*\{[^}]*container-type:\s*inline-size/);
  assert.match(styles, /@media \(max-width: 900px\)\s*\{\s*#ag-claude-projects-view \.ag-pd-columns\s*\{\s*grid-template-columns: 1fr;/);
  assert.doesNotMatch(styles, /\.ag-pd-chat-actions\s*\{[^}]*\bwidth:\s*0\b/);
  assert.match(styles, /\.ag-pd-chat-row\[data-editable="true"\]:is\(:hover, :focus-within\) \.ag-pd-chat-actions\s*\{\s*opacity: 1; pointer-events: auto;\s*\}/);
  assert.match(styles, /\.ag-pd-chat-row\[data-editable="true"\]:is\(:hover, :focus-within\) \.ag-pd-chat-meta\s*\{\s*opacity: 0; pointer-events: none;\s*\}/);
  assert.match(styles, /@media \(max-width: 900px\)[\s\S]*?\.ag-pd-side\s*\{\s*position: static; max-height: none; max-width: none; overflow: visible; overscroll-behavior: auto;/);
  assert.doesNotMatch(styles, /\.ag-pd-side\s*\{[^}]*scrollbar-gutter:\s*stable/);
  for (const theme of ['light', 'dark']) {
    doc.documentElement.dataset.agThemeMode = theme;
    assert.equal(computed('.ag-hub-grid').display, 'grid');
    assert.equal(computed('.ag-hub-grid').gap, '14px');
    assert.equal(computed('.ag-proj-card').display, 'grid');
    assert.equal(computed('.ag-hub-dec-grid').display, 'grid');
    assert.equal(find('.ag-hub-dec-filters'), null);
    click(localCard);
    assert.equal(computed('.ag-proj-shell').width, '100%');
    assert.equal(computed('.ag-proj-shell').padding, '0px');
    assert.equal(computed('.ag-proj-body').padding, '0px');
    assert.equal(computed('.ag-proj-body').overflowY, 'auto');
    assert.equal(computed('.ag-pd-header').display, 'flex');
    assert.equal(computed('.ag-hub-room').maxWidth, 'none');
    assert.equal(computed('.ag-hub-room').paddingRight, '14px');
    assert.equal(computed('.ag-pd-columns').display, 'grid');
    assert.equal(computed('.ag-pd-columns').gridTemplateColumns, 'minmax(0px, 1fr) minmax(296px, 304px)');
    assert.equal(computed('.ag-pd-columns').gap, '24px');
    assert.equal(computed('.ag-pd-main').gap, '18px');
    assert.equal(computed('.ag-pd-main').maxWidth, '860px');
    assert.equal(computed('.ag-pd-side').gap, '14px');
    assert.equal(computed('.ag-pd-side').position, 'sticky');
    assert.equal(computed('.ag-pd-side').overflowY, 'auto');
    assert.equal(computed('.ag-pd-side').maxWidth, '304px');
    assert.notEqual(computed('.ag-pd-side').scrollbarGutter, 'stable');
    assert.equal(computed('.ag-pd-env-card').borderRadius, '12px');
    assert.equal(computed('.ag-pd-rules-card').borderRadius, '12px');
    assert.equal(computed('.ag-pd-chat-usage').fontVariantNumeric, 'tabular-nums');
    assert.equal(computed('.ag-pd-chat-row').display, 'flex');
    assert.equal(computed('.ag-pd-chat-row').position, 'relative');
    assert.match(styles, /\.ag-pd-chat-meta\s*\{[^}]*\bdisplay:\s*inline-flex;/);
    assert.equal(computed('.ag-pd-chat-meta').display, 'flex');
    assert.equal(computed('.ag-pd-chat-meta').marginInlineStart, 'auto');
    assert.equal(computed('.ag-pd-chat-meta').justifyContent, 'flex-end');
    assert.equal(computed('.ag-pd-chat-actions').position, 'absolute');
    assert.equal(computed('.ag-pd-chat-actions').insetInlineEnd, '8px');
    assert.equal(computed('.ag-pd-chat-actions').pointerEvents, 'none');
    assert.equal(computed('.ag-pd-chat-row').minHeight, '34px');
    assert.equal(computed('.ag-pd-chat-row').padding, '6px 10px');
    assert.equal(computed('.ag-pd-rows').flexDirection, 'column');
    assert.equal(computed('.ag-pd-title').fontSize, '13.5px');
    assert.equal(computed('.ag-pd-chat-actions').whiteSpace, 'nowrap');
    assert.equal(computed('.ag-pd-chat-actions button').fontSize, '11.5px');
    assert.equal(doc.querySelectorAll('.ag-pd-chat-row').length, 2);
    click('.ag-pd-back');
  }
});

test('SNR1 stale unread remains in manual chats without a report card', t => {
  const { find, click } = launch(t, { summaries: {
    root: { ...chat('Old report'), lastModifiedTime: nowSec - 16 * 86400, annotations: { markedAsUnread: true } },
  } });
  assert.ok(find('.ag-proj-nav-report-dot').hidden);
  assert.equal(find('.ag-hub-dec-card'), null);
  click(localCard);
  assert.equal(find('.ag-hub-dec-card'), null);
  assert.ok(find('.ag-pd-chat-row[data-cid="root"]'));
});

test('SNR4 report dismissals survive reload and a newer report resurfaces', async t => {
  const report = { ...chat('Ready'), lastModifiedTime: nowSec - 60, annotations: { markedAsUnread: true } };
  const options = { summaries: { root: report } };
  const ui = launch(t, options);
  await settle();
  assert.equal(ui.find('.ag-hub-dec-dismiss').textContent, '知道了');
  ui.click('.ag-hub-dec-dismiss');
  assert.equal(ui.find('.ag-hub-decisions'), null);
  assert.ok(ui.find(view));
  assert.equal(ui.window.location.pathname, '/');
  const savedDismissals = ui.window.localStorage.getItem(dismissalStore);
  const saved = JSON.parse(savedDismissals);
  assert.deepEqual(Object.keys(saved).sort(), ['report:root:' + report.lastModifiedTime]);
  assert.ok(Object.values(saved).every(value => Number.isFinite(value) && value <= Date.now()));
  const reload = launch(t, { ...options, savedDismissals });
  await settle();
  assert.equal(reload.find('.ag-hub-dec-card'), null);
  reload.click(localCard);
  assert.equal(reload.find('.ag-hub-dec-card'), null);
  assert.ok(reload.find('.ag-pd-chat-row[data-cid="root"]'));
  reload.state.trajectorySummaries.summaries = { root: { ...report, lastModifiedTime: nowSec } };
  reload.window.__agyStudio.kernel.flush(true);
  await settle();
  reload.click('.ag-pd-back');
  assert.deepEqual(reload.all('.ag-hub-dec-card').map(c => c.dataset.kind), ['report']);
  reload.click('.ag-hub-dec-dismiss');
  assert.equal(reload.find('.ag-hub-dec-card'), null);
});

test('SNR4 storage drops expired dismissals and retains the newest 200 keys', t => {
  const now = Date.now();
  const saved = Object.fromEntries(Array.from({ length: 201 }, (_, i) => ['review:' + i, now - 1000 + i]));
  saved['landable:expired'] = now - 7 * 86400000 - 1;
  const { window, click } = launch(t, {
    savedDismissals: JSON.stringify(saved),
    summaries: { root: { ...chat('Report'), annotations: { markedAsUnread: true } } },
  });
  const readSaved = () => JSON.parse(window.localStorage.getItem(dismissalStore));
  assert.equal(Object.keys(readSaved()).length, 200);
  assert.equal(readSaved()['review:0'], undefined);
  assert.equal(readSaved()['landable:expired'], undefined);
  click('.ag-hub-dec-dismiss');
  assert.equal(Object.keys(readSaved()).length, 200);
  assert.equal(readSaved()['review:1'], undefined);
  assert.ok(readSaved()['report:root:' + nowSec] >= now);
  const expired = launch(t, { savedDismissals: JSON.stringify({ ['report:root:' + nowSec]: now - 8 * 86400000 }),
    summaries: { root: { ...chat('Report'), annotations: { markedAsUnread: true } } } });
  assert.ok(expired.find('.ag-hub-dec-card[data-kind="report"]'));
  assert.equal(expired.window.localStorage.getItem(dismissalStore), '{}');
});
