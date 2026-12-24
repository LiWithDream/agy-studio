import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { buildUserCustomJs } from '../../studio/build.mjs';
import {
  bulkCategorizeRoutineSeries, canonicalInstanceKey, clearProjectHubCategory, DEFAULT_PROJECT_HUB,
  isValidInstanceKey, parseInstanceKey, sanitizeProjectHubPrefs, setProjectHubCategory, validateProjectHubPrefs,
} from '../../studio/shared/project-hub-schema.mjs';
import {
  classifyHubConversation, detectRecurringRoutineSeries, isCoreProjectChat, isFreshReportChat,
  projectHubSeriesKey, REPORT_WINDOW_SEC,
} from '../../studio/shared/project-hub-classifier.mjs';
import { sanitizeStudioPrefs } from '../../studio/shared/prefs-schema.mjs';
import { loadStudioPrefs, saveStudioPrefs, saveStudioPrefsAsync } from '../../core/daemon/prefs-bundle.mjs';
import { projectMultideviceState } from '../../desktop/modules/projects/projection.mjs';

const local = { id: 'repo', name: 'Local project' };
const home = { id: 'repo', locationId: 'rc~home', name: 'agy-studio' };
const lab = { id: 'repo', locationId: 'rc~lab', name: 'lab-daily-review' };
const machines = () => [
  { id: 'local', availability: 'online' },
  { id: 'rc~home', availability: 'online', label: 'home-5080' },
  { id: 'rc~lab', availability: 'offline', label: 'lab-6750gre' },
];
const cid = (host, n) => 'rc~' + host + '~00000000-0000-0000-0000-' + String(n).padStart(12, '0');
const chat = (summary, extra) => ({ summary, projectId: 'repo', ...extra });
const unread = { annotations: { markedAsUnread: true }, lastModifiedTime: Math.floor(Date.now() / 1000) };
const waiting = { waitingSteps: [{ stepIndex: 7 }] };
function stateOf(summaries, projects = [local, home, lab], indexes = {}) {
  return { sidebarProjects: { projects }, trajectorySummaries: { summaries, indexes } };
}

function sandbox(t) {
  const stateDir = mkdtempSync(join(tmpdir(), 'hub-m1-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  return { stateDir };
}

test('AC1 keys round-trip and reject invalid machines or missing IDs', () => {
  for (const machineKey of ['local', 'rc~dev', 'rc~dev::1']) {
    const nativeProjectId = 'x::a/b';
    const key = canonicalInstanceKey(machineKey, nativeProjectId);
    assert.ok(isValidInstanceKey(key));
    assert.deepEqual(parseInstanceKey(key), { machineKey, nativeProjectId });
  }
  for (const key of ['local::', '::p', 'foo::p', 'rc~::p', 'rc~../bad::p', 'repo', null]) {
    assert.equal(parseInstanceKey(key), null);
  }
});

test('AC1 schema enforces group, membership, override and UTF-8 byte limits atomically', () => {
  assert.deepEqual(sanitizeStudioPrefs({}).projectHub, DEFAULT_PROJECT_HUB);
  const prefs = { ...DEFAULT_PROJECT_HUB, rev: 1 };
  const group = i => ({ id: 'g' + i, members: ['local::' + i, 'rc~a::' + i] });
  const groups = Array.from({ length: 128 }, (_, i) => group(i));
  const members = Array.from({ length: 512 }, (_, i) => 'local::' + i);
  const categories = members.map(key => ({ scope: 'instance', key, value: 'routine' }));
  const max = { ...prefs, groups: [{ id: 'all', members }], categories };
  assert.deepEqual(sanitizeProjectHubPrefs(max), max);
  assert.equal(validateProjectHubPrefs({ ...prefs, groups }).groups.length, 128);
  for (const invalid of [
    { groups: [...groups, group(128)] },
    { groups: [{ id: 'all', members: [...members, 'local::more'] }] },
    { groups: [{ id: 'one', members: ['local::one'] }] },
    { groups: [group(1), { id: 'two', members: ['local::1', 'rc~home::1'] }] },
    { categories: [...categories, { scope: 'instance', key: 'local::more', value: 'core' }] },
    { categories: [{ scope: 'series', key: '界'.repeat(22000), value: 'core' }] },
    { categories: [{ scope: 'instance', key: 'repo', value: 'routine' }] },
    { categories: [{ scope: 'group', key: 'x', value: 'other' }] },
    { rev: -1 }, { v: 2 },
  ]) {
    assert.equal(validateProjectHubPrefs({ ...prefs, ...invalid }), null);
    assert.deepEqual(sanitizeProjectHubPrefs({ ...prefs, ...invalid }), DEFAULT_PROJECT_HUB);
  }
  assert.throws(() => bulkCategorizeRoutineSeries(max, ['more']), RangeError);
  assert.equal(max.categories.length, 512);
});

test('AC2 daemon guards stale replacements and refuses invalid sync and async mutations', async t => {
  const opts = sandbox(t);
  assert.deepEqual(loadStudioPrefs(opts).projectHub, DEFAULT_PROJECT_HUB);
  const file = join(opts.stateDir, 'studio-prefs.json');
  assert.equal(existsSync(file), false);
  const hub = setProjectHubCategory(DEFAULT_PROJECT_HUB, 'instance', 'local::repo', 'routine');
  assert.ok(saveStudioPrefs({ projectHub: hub }, opts).ok);
  for (const prefs of [{}, { projectHub: DEFAULT_PROJECT_HUB }, { projectHub: { ...hub, categories: [] } }]) {
    const res = await saveStudioPrefsAsync({ replace: true, prefs: { ...prefs, enabled: false } }, opts);
    assert.equal(res.ok, true);
    assert.equal(res.prefs.enabled, false);
    assert.deepEqual(res.prefs.projectHub, hub);
  }
  const before = readFileSync(file, 'utf8');
  const invalid = { ...hub, rev: 2, groups: Array(129).fill({}) };
  for (const save of [saveStudioPrefs, saveStudioPrefsAsync]) {
    const result = await save({ projectHub: invalid }, opts);
    assert.deepEqual(result, { ok: false, error: 'invalid_project_hub' });
    assert.equal(readFileSync(file, 'utf8'), before);
  }
  const next = clearProjectHubCategory(hub, 'instance', 'local::repo');
  assert.ok((await saveStudioPrefsAsync({ projectHub: next }, opts)).ok);
  assert.deepEqual(loadStudioPrefs(opts).projectHub, next);
});

test('AC3 identical native IDs remain distinct and optimistic local changes stay local', () => {
  const summaries = { here: chat('Local'), [cid('home', 1)]: chat('Home'), [cid('lab', 1)]: chat('Lab') };
  const state = stateOf(summaries, [home, local, lab, home]);
  const snapshot = projectMultideviceState({ state, optimisticProjectNames: new Map([['repo', 'Edited']]) });
  assert.equal(snapshot.byProjectId.size, 3);
  assert.equal(snapshot.projects.length, 3);
  assert.equal(snapshot.byProjectId.has('repo'), false);
  for (const [machine, id, name] of [
    ['local', 'here', 'Edited'], ['rc~home', cid('home', 1), 'agy-studio'], ['rc~lab', cid('lab', 1), lab.name],
  ]) {
    const key = machine + '::repo';
    const project = snapshot.byProjectId.get(key);
    assert.equal(project.instanceKey, key);
    assert.equal(project.id, 'repo');
    assert.equal(project.name, name);
    assert.equal(project.readOnly, machine !== 'local');
    assert.deepEqual(project.chats.map(c => [c.id, c.projectId, c.projectInstanceKey]), [[id, 'repo', key]]);
  }
  const deleted = projectMultideviceState({ state, optimisticDeletedProjectIds: new Set(['repo']) });
  assert.deepEqual(deleted.projects.map(p => p.instanceKey), ['rc~home::repo', 'rc~lab::repo']);
  assert.equal(snapshot.machines.find(m => m.id === 'rc~home').availability, 'unknown');
});

test('AC3 child-only approval keeps the exact blocker and edges without duplicate roots', () => {
  const foreign = cid('home', 1);
  const state = stateOf({
    root: chat('Root'), worker: chat('Worker', { status: 2 }),
    leaf: chat('Approve me', { parentConversationId: 'worker', ...waiting, lastModifiedTime: 42 }),
    [foreign]: chat('Elsewhere', { parentConversationId: 'root' }),
  }, [local, home], { byParent: { root: ['worker', 'worker', foreign] } });
  const { counts, triage, childNodes, parentEdges } = projectMultideviceState({ state });
  assert.equal(counts.total, 2);
  assert.equal(counts.waiting, 1);
  assert.deepEqual(triage.waiting.map(c => c.id), ['root']);
  const root = triage.waiting[0];
  assert.equal(root.childCount, 1);
  assert.deepEqual(root.waitingSteps, []);
  const [worker] = root.children;
  assert.equal(worker.running, true);
  assert.equal(worker.waiting, false);
  const [leaf] = worker.children;
  assert.equal(leaf.title, 'Approve me');
  assert.equal(leaf.parentId, 'worker');
  assert.equal(leaf.statusKind, 'pending');
  assert.equal(leaf.waitingSteps[0].stepIndex, 7);
  assert.equal(leaf.lastSec, 42);
  assert.equal(childNodes.length, 2);
  assert.deepEqual(parentEdges, [{ parentId: 'worker', childId: 'leaf' }, { parentId: 'root', childId: 'worker' }]);
});

test('AC1 recurring hints respect host boundaries, manual runs and series > instance > group', () => {
  const snapshot = projectMultideviceState({ state: stateOf({
    a: chat('Audit 2026-12-01'), b: chat('AUDIT 2026-12-02'), c: chat('Audit 2026-12-03'),
    [cid('home', 1)]: chat('Audit 2026-12-01'), [cid('home', 2)]: chat('Audit 2026-12-02'),
    [cid('lab', 1)]: chat('Schedule a daily cron review', { status: 2 }),
  }) });
  const series = detectRecurringRoutineSeries(snapshot);
  assert.equal(series.length, 1);
  assert.equal(series[0].count, 3);
  const run = snapshot.projects[0].chats[0], manual = snapshot.projects[2].chats[0];
  assert.equal(classifyHubConversation(manual, { snapshot }).visibility, 'core');
  assert.equal(classifyHubConversation(run, { snapshot }).origin, 'inferred');
  assert.equal(isCoreProjectChat(run, snapshot), false);
  const prefs = { ...DEFAULT_PROJECT_HUB, groups: [{ id: 'g', members: ['local::repo', 'rc~home::repo'] }] };
  const group = setProjectHubCategory(prefs, 'group', 'g', 'routine');
  assert.equal(isCoreProjectChat(run, snapshot, group), false);
  const instance = setProjectHubCategory(group, 'instance', 'local::repo', 'core');
  assert.ok(isCoreProjectChat(run, snapshot, instance));
  assert.deepEqual(detectRecurringRoutineSeries(snapshot, instance), []);
  const bulk = bulkCategorizeRoutineSeries(instance, series);
  assert.equal(isCoreProjectChat(run, snapshot, bulk), false);
  const undo = clearProjectHubCategory(bulk, 'series', series[0].key);
  assert.ok(isCoreProjectChat(run, snapshot, undo));
  assert.equal(isCoreProjectChat({ ...run, offlineCache: true }, snapshot, undo), false);
  assert.equal(undo.rev, 4);
});

test('SNR2 scheduled projects need two live chats and eval prompts need repetition or a smoke signal', () => {
  const prompt = 'You are a senior systems archaeologist...';
  const snapshot = projectMultideviceState({ state: stateOf({
    a: chat('Earnings'), b: chat('Macro outlook'),
    [cid('home', 1)]: chat('Inbox'), [cid('home', 2)]: chat('Alerts', { offlineRemoteControlCache: true }),
    smoke: chat("Reply with exactly 'OK'", { projectId: 'work' }),
    eval1: chat(prompt, { projectId: 'work' }), eval2: chat(prompt, { projectId: 'work' }),
    one: chat('You are a helpful editor', { projectId: 'work' }),
    marked: chat('You are a staff engineer running a smoke test', { projectId: 'work' }),
  }, [{ ...local, name: 'stock-premarket-brief' }, { ...home, name: 'gmail-twice-daily-triage' },
    { id: 'work', name: 'Research' }]) });
  const [scheduled, single, work] = snapshot.projects;
  for (const run of scheduled.chats) {
    assert.deepEqual(classifyHubConversation(run, { snapshot }).reasonCodes, ['recurring_project']);
    assert.equal(isCoreProjectChat(run, snapshot), false);
  }
  assert.ok(isCoreProjectChat(single.chats.find(c => !c.offlineCache), snapshot));
  const group = { ...DEFAULT_PROJECT_HUB, groups: [{ id: 'g', members: ['local::repo', 'rc~home::repo'] }] };
  assert.ok(isCoreProjectChat(scheduled.chats[0], snapshot, setProjectHubCategory(group, 'group', 'g', 'core')));
  assert.equal(work.chats.length, 5);
  for (const run of work.chats) {
    if (run.id === 'one') {
      assert.ok(isCoreProjectChat(run, snapshot));
      continue;
    }
    assert.deepEqual(classifyHubConversation(run, { snapshot }), {
      visibility: 'routine', origin: 'inferred', executionKind: 'eval_or_smoke',
      confidence: 0.85, reasonCodes: ['smoke_or_eval'],
    });
    const prefs = setProjectHubCategory(DEFAULT_PROJECT_HUB, 'series', projectHubSeriesKey(run), 'core');
    assert.ok(isCoreProjectChat(run, snapshot, prefs));
  }
});

const bundleScript = await (await import('../helpers/custom-js.mjs')).loadCustomJsScript();
const { evalCustomJsInDom } = await import('../helpers/custom-js.mjs');

function desktop(t, summaries, {
  locations = machines(), filterBy = ['pinned', 'env:local'], prefs, bridge, i18n = false, projects,
} = {}) {
  const dom = new JSDOM(
    '<aside class="bg-sidebar"><button data-testid="automations-button"></button>' +
    '<button data-testid="customize-sidebar-button"></button><div data-testid="conversation-list-sidebar"></div></aside>',
    { url: 'https://127.0.0.1/', runScripts: 'outside-only', pretendToBeVisual: true }
  );
  const { window } = dom;
  const doc = window.document, find = selector => doc.querySelector(selector);
  const calls = [], state = stateOf(summaries, projects);
  const controls = {
    locations, filterBy,
    toggleFilter(key) {
      calls.push(key);
      const i = filterBy.indexOf(key);
      if (i < 0) filterBy.push(key);
      else filterBy.splice(i, 1);
    },
  };
  find('[data-testid="customize-sidebar-button"]').__reactFiber$env = { memoizedProps: controls };
  find('[data-testid="conversation-list-sidebar"]').__reactFiber$store = {
    memoizedProps: { sidebarStore: { getState: () => state } },
  };
  window.TextEncoder = TextEncoder;
  window.ctx = { modules: { i18n, claudeUxProjects: true }, studioPrefs: prefs, onCleanup() {} };
  if (bridge) window.__agProjectCall = bridge;
  t.after(() => { window.__agyStudio?.dispose(); window.close(); });
  evalCustomJsInDom(dom, bundleScript);
  function sync(next) {
    if (next) state.trajectorySummaries = { ...state.trajectorySummaries, summaries: next };
    window.__agyStudio.kernel.flush(true);
  }
  return { window, doc, find, sync, calls, controls, nav: find('#ag-claude-projects-nav-btn') };
}

test('AC4 dropdown hides for one online machine and preserves an unresolved or offline selection', t => {
  const locations = machines();
  locations[1].availability = 'unknown';
  const { find, controls, calls, sync } = desktop(t, {}, { locations });
  assert.equal(find('#ag-sb-env-bar'), null);
  controls.filterBy.splice(1, 1, 'env:rc~home');
  sync();
  assert.equal(find('.ag-sb-env-trigger .ag-sb-env-name').textContent, 'Switch terminal');
  assert.equal(find('[data-env="env:rc~home"]'), null);
  locations[1].availability = 'offline';
  sync();
  assert.deepEqual(calls, []);
  find('.ag-sb-env-trigger').click();
  assert.equal(find('.ag-sb-env-offline'), null);
  assert.doesNotMatch(find('#ag-sb-env-bar').textContent, /home-5080|lab-6750gre|offline|台离线/);
  assert.ok(find('[data-env="env:local"]'));
  find('[data-env=""]').click();
  sync();
  assert.deepEqual(controls.filterBy, ['pinned']);
  assert.equal(find('#ag-sb-env-bar'), null);
});

test('AC4 cloud option shows without machine dot when exposed, selects env:cloud cleanly and refreshes immediately', t => {
  const locations = [
    { id: 'local', kind: 'machine', label: 'This computer', availability: 'online' },
    { id: 'cloud', kind: 'cloud', label: 'Remote' },
  ];
  const { find, controls, sync } = desktop(t, { [cid('home', 1)]: chat('Ignored', waiting) }, { locations, i18n: true });
  const trigger = find('.ag-sb-env-trigger');
  assert.ok(trigger, 'shows selector when local + cloud are available');
  trigger.click();
  const cloudBtn = find('[data-env="env:cloud"]');
  assert.ok(cloudBtn);
  assert.equal(cloudBtn.querySelector('.ag-machine-dot'), null);
  assert.ok(cloudBtn.querySelector('.ag-sb-env-cloud-icon'));
  assert.match(cloudBtn.textContent, /云端/);
  cloudBtn.click();
  assert.deepEqual(controls.filterBy, ['pinned', 'env:cloud']);
  assert.equal(find('.ag-sb-env-trigger .ag-sb-env-name').textContent, '云端');
  assert.equal(find('.ag-sb-env-trigger .ag-machine-dot'), null);
  assert.ok(find('.ag-sb-env-trigger .ag-sb-env-cloud-icon'));
  find('.ag-sb-env-trigger').click();
  find('[data-env=""]').click();
  sync();
  assert.deepEqual(controls.filterBy, ['pinned']);
  assert.equal(find('.ag-sb-env-trigger .ag-sb-env-name').textContent, '全部');
});

test('AC4 online menu is idempotent, shows background approvals and closes on Escape or outside click', t => {
  const { window, doc, find, controls, calls, sync } = desktop(t, { [cid('home', 1)]: chat('Deploy', waiting) });
  const trigger = find('.ag-sb-env-trigger'), menu = find('.ag-sb-env-menu');
  assert.equal(find('#ag-sb-env-bar').getAttribute('aria-label'), 'Filter by terminal');
  assert.ok(trigger.querySelector('.is-waiting'));
  trigger.click();
  assert.ok(menu.querySelector('[data-env="env:rc~home"] .is-waiting'));
  assert.equal(menu.querySelector('[data-env="env:rc~lab"]'), null);
  assert.equal(menu.querySelector('[aria-pressed="true"]').dataset.env, 'env:local');
  find('[data-env="env:local"]').click();
  assert.deepEqual(calls, []);
  assert.ok(menu.hidden);
  trigger.click();
  doc.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.ok(menu.hidden);
  trigger.click();
  doc.body.click();
  assert.ok(menu.hidden);
  trigger.click();
  find('[data-env="env:rc~home"]').click();
  sync();
  assert.deepEqual(controls.filterBy, ['pinned', 'env:rc~home']);
  assert.equal(find('.ag-sb-env-trigger .is-waiting'), null);
});

test('V2 online-only sidebar, Cockpit and Rooms omit offline, unknown and cached chats', t => {
  const summaries = {
    here: chat('Local report', unread), [cid('home', 1)]: chat('Home work', waiting),
    [cid('lab', 1)]: chat('Disconnected', waiting), [cid('other', 1)]: { summary: 'Unresolved', ...waiting },
    [cid('home', 2)]: chat('Cached', { ...unread, offlineRemoteControlCache: true }),
    [cid('home', 3)]: { summary: 'Cached standalone', offlineRemoteControlCache: true },
  };
  const { find, nav, controls, sync } = desktop(t, summaries, { i18n: true });
  find('.ag-sb-env-trigger').click();
  const bar = find('#ag-sb-env-bar');
  assert.equal(bar.getAttribute('aria-label'), '终端筛选');
  assert.deepEqual([...bar.querySelectorAll('.ag-sb-env-menu button')].map(b => b.dataset.env),
    ['', 'env:local', 'env:rc~home']);
  assert.equal(find('.ag-sb-env-offline'), null);
  assert.doesNotMatch(bar.textContent, /台离线|lab-6750gre|机器筛选/);
  nav.click();
  const view = find('#ag-claude-projects-view');
  assert.equal(view.querySelector('[data-view], .ag-proj-strip'), null);
  assert.equal(view.querySelector('.ag-hub-offline'), null);
  assert.equal(view.querySelectorAll('.ag-hub-terminal-section').length, 2);
  assert.equal(view.querySelector('[data-kind="report"]').dataset.cid, 'here');
  const excluded = /按机器|lab-6750gre|Disconnected|Unresolved|Cached|离线归档|离线缓存/;
  assert.doesNotMatch(view.textContent, excluded);
  assert.deepEqual([...view.querySelectorAll('.ag-hub-terminal-section')].map(el => el.dataset.terminalId),
    ['local', 'rc~home']);
  assert.equal(view.querySelectorAll('.ag-hub-dec-card').length, 2);
  assert.equal(find('.ag-hub-dec-card[data-kind="approval"]').dataset.cid, cid('home', 1));
  for (const [terminal, id] of [['local', 'here'], ['rc~home', cid('home', 1)]]) {
    find('[data-terminal-id="' + terminal + '"] .ag-hub-card').click();
    assert.doesNotMatch(view.textContent, excluded);
    assert.deepEqual([...view.querySelectorAll('.ag-ledger-entry')].map(el => el.dataset.cid), [id]);
    find('.ag-ledger-header button').click();
  }
  controls.locations[1].availability = 'offline';
  sync();
  assert.equal(find('#ag-sb-env-bar'), null);
  assert.equal(find('[data-terminal-id="rc~home"]'), null);
  assert.equal(find('.ag-hub-dec-card[data-kind="approval"]'), null);
});

test('SNR1 the strip, blue dot and remote peek share the inclusive 24h cutoff while old waits stay amber', t => {
  const now = Math.floor(Date.now() / 1000);
  assert.equal(REPORT_WINDOW_SEC, 86400);
  assert.equal(isFreshReportChat({ lastSec: 0 }, 1), false);
  assert.equal(isFreshReportChat({ lastSec: now - 86400 }, now), true);
  assert.equal(isFreshReportChat({ lastSec: now - 86400 }, now + 0.01), false);
  const { find, nav, sync, window } = desktop(t, {});
  let clockMs = now * 1000;
  t.mock.method(window.Date, 'now', () => clockMs);
  const dot = find('.ag-proj-nav-report-dot');
  const toast = () => find('#ag-projects-float-toast');
  const old = { [cid('home', 1)]: chat('Old', { ...unread, lastModifiedTime: now - 25 * 3600 }) };
  sync(old);
  assert.ok(dot.hidden);
  assert.equal(toast(), null);
  const fresh = { ...old, [cid('home', 2)]: chat('At cutoff', { ...unread, lastModifiedTime: now - 86400 }) };
  sync(fresh);
  assert.equal(dot.hidden, false);
  assert.match(toast().textContent, /report/i);
  toast().querySelector('button').click();
  assert.equal(find('.ag-hub-dec-card[data-kind="report"]').dataset.cid, cid('home', 2));
  assert.equal(find('.ag-hub-dec-unread'), null);
  clockMs++;
  sync();
  assert.ok(dot.hidden);
  assert.equal(find('.ag-hub-dec-card[data-kind="report"]'), null);
  nav.click();
  sync({ ...old, [cid('home', 3)]: chat('Blocking', { ...waiting, lastModifiedTime: now - 16 * 86400 }) });
  assert.equal(find('.ag-proj-nav-badge').textContent, '1');
  assert.match(toast().textContent, /approval/i);
  nav.click();
  assert.equal(find('.ag-hub-dec-card[data-kind="report"]'), null);
  assert.equal(find('.ag-hub-dec-card[data-kind="approval"]').dataset.cid, cid('home', 3));
});

test('SNR2 inferred noise skips the strip, dot and peek while core overrides and real waits surface', t => {
  const prompt = 'You are a senior systems archaeologist...';
  for (const [name, title, other] of [
    ['stock-premarket-brief', 'Banks', 'Asia outlook'],
    ['gmail-twice-daily-triage', 'Inbox', 'Follow-ups'],
    ['Research', "Reply with exactly 'OK'", 'Notes'],
    ['Research', prompt, prompt],
  ]) {
    const projects = [{ ...home, name }];
    const id = cid('home', 1);
    const reports = { [id]: chat(title, unread), [cid('home', 2)]: chat(other) };
    const ui = desktop(t, {}, { projects });
    ui.sync(reports);
    assert.ok(ui.find('.ag-proj-nav-report-dot').hidden, name);
    assert.equal(ui.find('#ag-projects-float-toast'), null);
    ui.nav.click();
    assert.equal(ui.find('.ag-hub-dec-card'), null);
    ui.sync({ ...reports, [id]: chat(title, { ...waiting, lastModifiedTime: 1 }) });
    assert.equal(ui.find('.ag-proj-nav-badge').textContent, '1');
    assert.equal(ui.find('.ag-hub-dec-card[data-kind="approval"]').dataset.cid, id);
    const prefs = { projectHub: setProjectHubCategory(DEFAULT_PROJECT_HUB, 'instance', 'rc~home::repo', 'core') };
    const override = desktop(t, reports, { projects, prefs });
    assert.equal(override.find('.ag-proj-nav-report-dot').hidden, false);
    override.nav.click();
    assert.equal(override.find('.ag-hub-dec-card[data-kind="report"]').dataset.cid, id);
  }
});

test('AC5 global badge outranks reports and excludes offline, unknown, cached and routine noise', t => {
  const prefs = { projectHub: setProjectHubCategory(DEFAULT_PROJECT_HUB, 'instance', 'rc~home::repo', 'routine') };
  const noise = {
    [cid('lab', 1)]: chat('Offline', waiting), [cid('lab', 2)]: chat('Stale', unread),
    [cid('home', 1)]: chat('Cron', unread), [cid('home', 2)]: chat('Cache', { ...unread, offlineRemoteControlCache: true }),
    [cid('new', 1)]: chat('Unknown', waiting), standalone: { ...unread, summary: 'Standalone' },
  };
  const { find, sync, nav } = desktop(t, noise, { prefs });
  const badge = find('.ag-proj-nav-badge'), dot = find('.ag-proj-nav-report-dot');
  assert.ok(badge.hidden && dot.hidden);
  sync({ ...noise, local: chat('Update', unread) });
  assert.equal(dot.hidden, false);
  sync({ ...noise, local: chat('Update', unread), [cid('home', 3)]: chat('Routine approval', waiting),
    second: chat('Local approval', waiting) });
  assert.equal(badge.textContent, '2');
  assert.ok(!badge.hidden && dot.hidden);
  nav.click();
  assert.equal(find('#ag-claude-projects-view').dataset.agProjView, 'hub');
  assert.ok(find('.ag-hub-dec-card[data-cid="' + cid('home', 3) + '"]'));
  assert.ok(find('.ag-hub-dec-card[data-cid="second"]'));
  assert.equal(find('.ag-hub-dec-card[data-cid="' + cid('lab', 1) + '"]'), null);
});

test('AC5 cold start seeds remote events, new approvals and reports peek only outside scope with Hub closed', t => {
  const first = { [cid('home', 1)]: chat('Release', unread) };
  const { find, sync, nav, controls } = desktop(t, first);
  const toast = () => find('#ag-projects-float-toast');
  assert.equal(toast(), null);
  assert.equal(find('.ag-proj-nav-report-dot').hidden, false);
  sync({ ...first });
  assert.equal(toast(), null);
  const second = { ...first, [cid('home', 2)]: chat('New report', unread) };
  sync(second);
  assert.match(toast().textContent, /home-5080.*agy-studio.*report/i);
  toast().querySelector('button').click();
  assert.equal(find('#ag-claude-projects-view').dataset.agProjView, 'hub');
  const third = { ...second, [cid('home', 3)]: chat('Pending', waiting) };
  sync(third);
  assert.equal(toast(), null);
  nav.click();
  sync({ ...third });
  assert.equal(toast(), null);
  controls.filterBy.splice(1, 1, 'env:rc~home');
  const fourth = { ...third, [cid('home', 4)]: chat('Also pending', waiting) };
  sync(fourth);
  assert.equal(toast(), null);
  controls.filterBy.splice(1, 1, 'env:local');
  sync({ ...fourth, [cid('home', 5)]: chat('Approve', waiting) });
  assert.match(toast().textContent, /home-5080.*agy-studio.*approval/i);
  assert.equal(find('.ag-proj-nav-badge').textContent, '3');
  toast().querySelector('button').click();
  assert.ok(find('#ag-claude-projects-view'));
});

test('AC2 AC6 bulk triage persists through desktop RPC, keeps approvals, expands, undoes and dismisses', t => {
  const opts = sandbox(t), saves = [];
  const summaries = {
    one: chat('Daily audit', unread), two: chat('Daily audit'), three: chat('Daily audit', waiting),
    manual: chat('Configure scheduler'),
  };
  const { find, nav, window } = desktop(t, summaries, {
    bridge: async (name, payload) => {
      if (name === 'studio.prefs.save') {
        saves.push(payload);
        return saveStudioPrefs(payload, opts);
      }
      if (name === 'studio.prefs.get') return { ok: true, prefs: loadStudioPrefs(opts) };
      return { ok: false, error: 'unknown_action' };
    },
  });
  nav.click();
  assert.match(find('.ag-hub-routine-banner').textContent, /3/);
  find('[data-routine="confirm"]').click();
  assert.equal(find('.ag-hub-routine-banner'), null);
  assert.equal(saves[0].projectHub.categories.length, 1);
  assert.equal(window.__agyStudioPrefs.get().projectHub.rev, 1);
  const nodes = find => [...find('.ag-ledger-body').querySelectorAll('.ag-ledger-entry')].map(el => el.dataset.cid).sort();
  assert.ok(find('.ag-hub-dec-card[data-cid="three"]'));
  find('.ag-hub-card').click();
  assert.deepEqual(nodes(find), ['manual']);
  find('.ag-ledger-header button').click();
  assert.match(find('.ag-hub-routine-strip').textContent, /\(1\)/);
  find('.ag-hub-routine-strip > button').click();
  find('.ag-hub-routine-row button').click();
  assert.deepEqual(nodes(find), ['one', 'three', 'two']);
  assert.ok(find('.ag-ledger-entry[data-cid="three"] [data-status="waiting"]'));
  find('.ag-ledger-header button').click();
  const reload = desktop(t, summaries, { prefs: loadStudioPrefs(opts) });
  reload.nav.click();
  assert.match(reload.find('.ag-hub-routine-strip').textContent, /\(1\)/);
  assert.equal(reload.find('.ag-hub-routine-row'), null);
  reload.find('.ag-hub-routine-strip > button').click();
  reload.find('.ag-hub-routine-row button:last-child').click();
  assert.match(reload.find('.ag-hub-routine-strip').textContent, /\(0\)/);
  reload.find('.ag-hub-card').click();
  const restored = ['manual', 'one', 'three', 'two'];
  assert.deepEqual(nodes(reload.find), restored);
  find('#ag-projects-float-toast button').click();
  assert.match(find('.ag-hub-routine-strip').textContent, /\(0\)/);
  find('.ag-hub-card').click();
  assert.deepEqual(nodes(find), restored);
  find('.ag-ledger-header button').click();
  assert.deepEqual(loadStudioPrefs(opts).projectHub, { ...DEFAULT_PROJECT_HUB, rev: 2 });
  find('[data-routine="dismiss"]').click();
  nav.click();
  nav.click();
  assert.equal(find('.ag-hub-routine-banner'), null);
  assert.equal(saves.length, 2);
});
