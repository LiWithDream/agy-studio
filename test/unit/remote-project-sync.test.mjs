import test from 'node:test';
import assert, { equal, deepEqual, match, ok as check } from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { renderSidebarListView } from '../../remote/pwa/src/sidebar-view.mjs';
import { createInitialCodexState } from '../../remote/pwa/src/codex-controller.mjs';
import { withDom, REPO_ROOT, makeHarness } from '../helpers/codex-pwa-fixtures.mjs';
import { createInitialAppState } from '../../remote/pwa/src/app-state.mjs';
import { toggleProjectPin } from '../../remote/pwa/src/project-pins.mjs';
import { mountPwa, query, queryAll, TestSocket } from '../helpers/dom.mjs';
import { makeTempDir } from '../helpers/tmp.mjs';
import { encodeLenField as encodeLen, encodeField } from '../helpers/sqlite-proto.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import * as tapHelpers from '../../desktop/modules/remote-tap-helpers.mjs';
import * as sidebarMod from '../../remote/pwa/src/sidebar-view.mjs';
import * as mobEnh from '../../remote/pwa/src/mobile-enhancements.mjs';

const encodeFieldVarint = (num, value) => encodeField(num, 0, value);

test('Pinned conversations: remote-tap-helpers & disk-fallback protobuf 15.12 decode', async () => {
  const helpers = await import('../../desktop/modules/remote-tap-helpers.mjs'); const diskMod = await import('../../core/daemon/remote/disk-fallback.mjs');
  const pinnedRank = new Map([['cid-pin-1', 0], ['cid-pin-2', 1]]); const a = helpers.normalizeSummaryItem('cid-pin-2', { summary: 'Second', annotations: { pinned: true } }, pinnedRank);
  const b = helpers.normalizeSummaryItem('cid-pin-1', { summary: 'First', annotations: {} }, pinnedRank);
  const c = helpers.normalizeSummaryItem('cid-normal', { summary: 'Normal', annotations: {} }, pinnedRank); equal(a.pinned, true); equal(a.pinnedOrder, 1);
  equal(b.pinned, true); equal(b.pinnedOrder, 0); equal(c.pinned, false);
  assert.notEqual(helpers.computeSummarySig({ ...c, pinned: false }), helpers.computeSummarySig({ ...c, pinned: true }));
  const pinnedBlob = encodeLen(15, Buffer.concat([encodeLen(1, 'Pinned Title'), encodeFieldVarint(12, 1)])); const unpinnedBlob = encodeLen(15, encodeLen(1, 'Normal Title'));
  equal(diskMod.decodePinnedFromRawSummary(pinnedBlob), true); equal(diskMod.decodePinnedFromRawSummary(unpinnedBlob), false); const tmpRoot = makeTempDir('maga-pin-');
  try {
    const db = new DatabaseSync(path.join(tmpRoot, 'conversation_summaries.db'));
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT, preview TEXT, step_count INTEGER,
      last_modified_time TEXT, status TEXT, project_id TEXT,
      agent_name TEXT, parent_conversation_id TEXT,
      not_fully_idle INTEGER, killed INTEGER, raw_summary BLOB
    );`);
    const cid1 = '11111111-1111-4111-8111-111111111111'; const cid2 = '22222222-2222-4222-8222-222222222222';
    const ins = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    ins.run(cid1, 'Pinned Chat', '', 10, '2026-12-03T01:00:00Z', 'IDLE', 'proj-1', '', '', 0, 0, pinnedBlob);
    ins.run(cid2, 'Recent Chat', '', 5, '2026-12-03T02:00:00Z', 'IDLE', 'proj-1', '', '', 0, 0, unpinnedBlob); db.close();
    const listRes = diskMod.readConversationListFromDisk({ antigravityDir: tmpRoot }); const byId = new Map(listRes.conversations.map((x) => [x.id, x])); equal(byId.get(cid1)?.pinned, true);
    equal(byId.get(cid2)?.pinned, false); const pinSet = diskMod.readPinnedConversationSetFromDisk({ antigravityDir: tmpRoot }); equal(pinSet.has(cid1), true);
    equal(pinSet.has(cid2), false);
  } finally { fs.rmSync(tmpRoot, { recursive: true, force: true }); }
});

test('Desktop sidebar project & list-style sync resolves byProject, workspaceUris, and auto mode', async () => {
  const cidA = 'aaaaaaaa-1111-4111-8111-111111111111'; const cidB = 'bbbbbbbb-2222-4222-8222-222222222222';
  const lookup = tapHelpers.buildProjectLookupFromState({
    sidebarProjects: { projects: [{ id: 'proj-alpha', name: 'alpha-portal', folderUris: ['file:///C:/work/alpha-portal'] }, { id: 'proj-beta', name: 'agy-studio', folderUris: ['file:///C:/work/agy-studio'] }] },
    trajectorySummaries: { indexes: { byProject: { 'proj-alpha': [cidA] } } }
  });
  const itemA = tapHelpers.normalizeSummaryItem(cidA, { summary: 'A', status: 1 }, null, lookup); equal(itemA.projectId, 'proj-alpha'); equal(itemA.projectName, 'alpha-portal');
  const itemB = tapHelpers.normalizeSummaryItem(cidB, { summary: 'B', status: 1, trajectoryMetadata: { workspaceUris: ['file:///c:/work/agy-studio/'] } }, null, lookup);
  equal(itemB.projectId, 'proj-beta'); equal(itemB.projectName, 'agy-studio');
  equal(sidebarMod.resolveEffectiveSidebarGroupBy({ sidebarGroupBy: 'auto', studioOverview: { studioPrefs: { desktopSidebarListStyle: 'flat' } } }), 'recent');
  equal(sidebarMod.resolveEffectiveSidebarGroupBy({ sidebarGroupBy: 'auto', studioOverview: { studioPrefs: { desktopSidebarListStyle: 'project' } } }), 'project');
  equal(sidebarMod.resolveEffectiveSidebarGroupBy({ sidebarGroupBy: 'project', studioOverview: { studioPrefs: { desktopSidebarListStyle: 'flat' } } }), 'project');
  const info = sidebarMod.resolveConversationProjectInfo({ tapProjects: lookup.projects, studioOverview: null }, itemA); equal(info.projectId, 'proj-alpha'); equal(info.name, 'alpha-portal');
});

test('Desktop sidebar project sort mode & live order sync to remote (recent / name / fixed / usage)', async () => {
  const rawState = { sidebarProjects: { projects: [{ id: 'p-1', name: 'zeta-app' }, { id: 'p-2', name: 'alpha-app' }, { id: 'p-3', name: 'mid-app' }] } };
  const usageLookup = tapHelpers.buildProjectLookupFromState(rawState, { mode: 'usage', orderIds: ['p-3', 'p-1', 'p-2'] }); equal(usageLookup.projectSortMode, 'usage');
  deepEqual(usageLookup.projects.map((p) => p.id), ['p-3', 'p-1', 'p-2']);
  const baseGroups = [
    { key: 'p-1', name: 'zeta-app', items: [{ id: 'c1', lastModifiedTime: '2026-12-03T01:00:00.000Z' }] },
    { key: 'standalone', name: '独立会话', items: [{ id: 'c0', lastModifiedTime: '2026-12-03T09:00:00.000Z' }] },
    { key: 'p-2', name: 'alpha-app', items: [{ id: 'c2', lastModifiedTime: '2026-12-03T05:00:00.000Z' }] },
    { key: 'p-3', name: 'mid-app', items: [{ id: 'c3', lastModifiedTime: '2026-12-03T03:00:00.000Z' }] }
  ];
  const byName = sidebarMod.sortSidebarProjectGroups(baseGroups, { studioOverview: { studioPrefs: { sidebarProjectSortMode: 'name' } } });
  deepEqual(byName.map((g) => g.key), ['p-2', 'p-3', 'p-1', 'standalone']);
  const byRecent = sidebarMod.sortSidebarProjectGroups(baseGroups, { studioOverview: { studioPrefs: { sidebarProjectSortMode: 'recent' } } });
  deepEqual(byRecent.map((g) => g.key), ['p-2', 'p-3', 'p-1', 'standalone']);
  const byFixed = sidebarMod.sortSidebarProjectGroups(baseGroups, { studioOverview: { studioPrefs: { sidebarProjectSortMode: 'fixed' } } });
  deepEqual(byFixed.map((g) => g.key), ['p-1', 'p-2', 'p-3', 'standalone']);
  const liveSynced = sidebarMod.sortSidebarProjectGroups(
    [
      { key: 'p-3', name: 'mid-app', items: [{ id: 'c3', lastModifiedTime: '2026-12-03T01:00:00.000Z' }] },
      { key: 'p-1', name: 'zeta-app', items: [{ id: 'c1', lastModifiedTime: '2026-12-03T02:00:00.000Z' }] },
      { key: 'p-2', name: 'alpha-app', items: [{ id: 'c2', lastModifiedTime: '2026-12-03T08:00:00.000Z' }] }
    ],
    { tapProjects: usageLookup.projects, tapProjectSortMode: 'usage', studioOverview: { studioPrefs: { sidebarProjectSortMode: 'usage' } } }
  );
  deepEqual(liveSynced.map((g) => g.key), ['p-3', 'p-1', 'p-2']);
});

test('Alert debounce suppresses mid-run flickers & subagents; supports error, cancel, and askQuestion titles', async () => {
  equal(tapHelpers.normalizeSummaryStatus({ status: 5 }), 'CANCELED'); equal(tapHelpers.normalizeSummaryStatus({ status: 6 }), 'ERROR');
  equal(tapHelpers.normalizeSummaryStatus({ status: 1, lastError: 'boom' }), 'ERROR');
  const qFmt = mobEnh.formatAlertNotificationContent({
    kind: 'approval', conversation: { id: '11111111-1111-4111-8111-111111111111', title: '需求确认会话', waitingSteps: [{ interactionCase: 'askQuestion', questions: [{ question: '选择方案 A 还是 B？' }] }] },
    includeProject: false
  });
  equal(qFmt.title, '❓ 等待你的回复'); match(qFmt.body, /等待回答：选择方案 A 还是 B/);
  const errFmt = mobEnh.formatAlertNotificationContent({ kind: 'completed', conversation: { id: '22222222-2222-4222-8222-222222222222', title: '构建任务', status: 'ERROR', stepCount: 9 }, includeProject: false });
  equal(errFmt.title, '⚠ 执行出错'); const fired = []; const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  globalThis.window = {
    localStorage: { getItem: () => null, setItem: () => {} }, addEventListener: () => {},
    __agyNative: { isNative: () => true, notify: (t, b, tag, cat, cid) => fired.push({ t, b, tag, cat, cid }), vibrate: () => {} }
  };
  globalThis.document = { visibilityState: 'hidden', title: '', addEventListener: () => {} };
  try {
    const mgr = mobEnh.createAlertManager({ completionSettleMs: 60, completionCooldownMs: 0 }); const mainCid = '33333333-3333-4333-8333-333333333333';
    const subCid = '44444444-4444-4444-8444-444444444444';
    mgr.observeConversations([
      { id: mainCid, title: '主任务', status: 'RUNNING', turnActive: true, stepCount: 2 },
      { id: subCid, title: '子代理', status: 'RUNNING', turnActive: true, parentConversationId: mainCid, stepCount: 1 }
    ]);
    mgr.observeConversations([{ id: mainCid, title: '主任务', status: 'IDLE', turnActive: false, stepCount: 3 }, { id: subCid, title: '子代理', status: 'IDLE', turnActive: false, parentConversationId: mainCid, stepCount: 2 }]);
    await delay(20);
    mgr.observeConversations([
      { id: mainCid, title: '主任务', status: 'RUNNING', turnActive: true, stepCount: 4 },
      { id: subCid, title: '子代理', status: 'IDLE', turnActive: false, parentConversationId: mainCid, stepCount: 2 }
    ]);
    await delay(80); equal(fired.length, 0); mgr.observeConversations([{ id: mainCid, title: '主任务', status: 'IDLE', turnActive: false, stepCount: 5 }]);
    await delay(90); equal(fired.length, 1); equal(fired[0].t, '✓ 任务已完成');
  } finally { globalThis.window = prevWin; globalThis.document = prevDoc; }
});

test('AGY & Codex click-to-clear desktop unread: helpers, remote-tap, codex-adapter & alert sync', async () => {
  const { createRemoteTapModule } = await import('../../desktop/modules/remote-tap.mjs'); const { createAlertManager } = await import('../../remote/pwa/src/mobile-enhancements.mjs');
  const { createCodexAdapter } = await import('../../remote/gateway/codex-adapter.mjs'); const cid = '11111111-2222-4333-8444-555555555555';
  const sumUnread = { summary: 'Unread convo', status: 1, lastModifiedTime: { seconds: 1796720500n, nanos: 500000000 }, annotations: { lastUserViewTime: { seconds: 1796720000n, nanos: 0 } } };
  const normUnread = tapHelpers.normalizeSummaryItem(cid, sumUnread, null, null, { localLastViewedTimes: { [cid]: 1796720100 }, activeDesktopCid: '', windowFocused: false });
  equal(normUnread.unread, true);
  const normRead = tapHelpers.normalizeSummaryItem(cid, sumUnread, null, null, { localLastViewedTimes: { [cid]: 1796720600 }, activeDesktopCid: '', windowFocused: false });
  equal(normRead.unread, false); assert.notEqual(tapHelpers.computeSummarySig(normUnread), tapHelpers.computeSummarySig(normRead));
  equal(tapHelpers.buildMarkReadAnnotationPatch({ lastModifiedTime: { seconds: 1796720500n, nanos: 0 }, annotations: { markedAsUnread: false, lastUserViewTime: { seconds: 1796720600n, nanos: 0 } } }), null);
  const readPatch = tapHelpers.buildMarkReadAnnotationPatch(sumUnread, 1796720500100); equal(readPatch.markedAsUnread, false); equal(readPatch.lastUserViewTime.seconds, 1796720501n);
  equal(readPatch.lastUserViewTime.nanos, 0); const dispatched = []; const annotatedCalls = [];
  let sumInStore = { summary: 'Desktop unread', status: 1, lastModifiedTime: { seconds: 1796720500n, nanos: 0 }, annotations: { markedAsUnread: true, lastUserViewTime: { seconds: 1796720000n, nanos: 0 } } };
  const mockStore = {
    getState: () => ({ trajectorySummaries: { summaries: { [cid]: sumInStore }, indexes: {} }, conversation: { localLastViewedTimes: {} } }), subscribe: () => () => {},
    dispatch: (act) => dispatched.push(act)
  };
  const mockActions = { updateConversationAnnotations: async (id, patch, merge) => { annotatedCalls.push({ id, patch, merge }); sumInStore = { ...sumInStore, annotations: { ...sumInStore.annotations, ...patch } }; } };
  const prevDoc = globalThis.document; const prevWin = globalThis.window; globalThis.window = { location: { pathname: '/' } };
  globalThis.document = {
    getElementById: () => ({ __reactContainer$t: { memoizedProps: { store: mockStore, sidebarActions: mockActions }, child: null, sibling: null } }), querySelector: () => null,
    hasFocus: () => false
  };
  try {
    const tap = createRemoteTapModule({ state: { disposed: false }, hooks: { mutateRecentConversationAnnotation: async (id, patch) => { await mockActions.updateConversationAnnotations(id, patch, true); return true; } } });
    const res1 = await globalThis.window.__agRemoteTap.invoke('convo.annotate', { cascadeId: cid, patch: { unread: false } }); equal(res1.ok, true);
    assert.doesNotThrow(() => JSON.stringify(res1), 'annotate result must be JSON-safe (no raw BigInt)');
    equal(dispatched.some((a) => a.type === 'conversation/markViewedLocally' && a.payload?.cascadeId === cid), true); equal(annotatedCalls.length, 1);
    equal(annotatedCalls[0].patch.markedAsUnread, false); equal(typeof annotatedCalls[0].patch.lastUserViewTime.seconds, 'bigint');
    const res2 = await globalThis.window.__agRemoteTap.invoke('convo.annotate', { cascadeId: cid, patch: { unread: false } }); equal(res2.ok, true); equal(res2.skipped, true);
    equal(annotatedCalls.length, 1); tap.dispose();
  } finally { globalThis.document = prevDoc; globalThis.window = prevWin; }
  const am = createAlertManager({ getActiveViewedCid: () => '' }); am.observeConversations([{ id: cid, status: 'IDLE', stepCount: 2, waitingSteps: [], unread: true }]); am.markUnread(cid);
  equal(am.getUnreadIds().includes(cid), true); am.observeConversations([{ id: cid, status: 'IDLE', stepCount: 2, waitingSteps: [], unread: false }]);
  equal(am.getUnreadIds().includes(cid), false); const codexTmp = makeTempDir('maga-codex-read-');
  try {
    const rpcLog = []; let curFirstUnread = { type: 'turn', turnId: 'turn-9' }; let curRev = 'rev-1';
    let failOnce = true;
    const mockCdp = {
      getStatus: () => ({ connected: true, state: 'ready', hostAttached: true }), ensureConnected: async () => ({ ok: true }),
      rpc: async (method, params) => {
        rpcLog.push({ method, params }); if (method === 'thread/read') { return { thread: { id: params.threadId }, readState: { firstUnread: curFirstUnread, revision: curRev } }; }
        if (method === 'thread/readState/update') {
          if (failOnce) { failOnce = false; curRev = 'rev-2'; throw new Error('revision_conflict'); }
          curFirstUnread = null; curRev = 'rev-3'; return { readState: { firstUnread: null, revision: curRev } };
        }
        return {};
      },
      inspectDesktopUi: async () => ({ activeThreadId: '' }), close: async () => {}
    };
    const deltas = []; const adapter = createCodexAdapter({ remoteDir: codexTmp, cdpClient: mockCdp, config: {} }); adapter.onDelta((ev) => deltas.push(ev));
    const r1 = await adapter.annotateThread({ threadId: 'thr-unread', unread: false }); equal(r1.ok, true); equal(rpcLog.filter((x) => x.method === 'thread/readState/update').length, 2);
    equal(curFirstUnread, null); equal(deltas.some((d) => d.kind === 'codex_summaries' && d.data?.changed?.[0]?.readStateCleared === true), true);
    const beforeUpdates = rpcLog.filter((x) => x.method === 'thread/readState/update').length; const beforeDeltas = deltas.length;
    const r2 = await adapter.annotateThread({ threadId: 'thr-unread', unread: false }); equal(r2.ok, true);
    equal(rpcLog.filter((x) => x.method === 'thread/readState/update').length, beforeUpdates); equal(deltas.length, beforeDeltas); await adapter.close?.();
  } finally { fs.rmSync(codexTmp, { recursive: true, force: true }); }
});

test('AGY overview token usage stays fresh: WAL-index SHM stamp, MVCC mid-read preservation, studio-bridge force/activeId, and overview refresh triggers', async t => {
  const { createUsageHistory } = await import('../../vendor/agy-capsule/usage_history.mjs'); const { collectStudioOverview } = await import('../../core/daemon/remote/studio-bridge.mjs');
  const { renderOverviewPanel } = await import('../../remote/pwa/src/overview-panel.mjs'); const tmpDir = makeTempDir('agy-usage-wal-');
  let history;
  try {
    const dbPath = path.join(tmpDir, 'conv-active.db'); const walPath = `${dbPath}-wal`; const shmPath = `${dbPath}-shm`;
    fs.writeFileSync(dbPath, 'sqlite-db-placeholder'); fs.writeFileSync(walPath, Buffer.alloc(4096, 1)); const fixedTime = new Date('2026-12-09T01:00:00Z');
    fs.utimesSync(walPath, fixedTime, fixedTime);
    const writeShm = (iChange, mxFrame, c1, c2) => { const b = Buffer.alloc(48, 0); b.writeUInt32LE(iChange, 8); b.writeUInt32LE(mxFrame, 16); b.writeUInt32LE(c1, 40); b.writeUInt32LE(c2, 44); fs.writeFileSync(shmPath, b); };
    writeShm(1, 10, 111, 222); const todayMs = Date.now(); let seq = 0;
    let mutateMidRead = false;
    history = createUsageHistory({
      directories: [tmpDir], recentMs: 0,
      readRequests: () => {
        seq += 1;
        if (mutateMidRead) { mutateMidRead = false; writeShm(1, 30, 333, 444); return [{ id: 'r1', at: todayMs, model: 'Gemini 4 Neon', uncached: 1000, cacheRead: 9000, cacheWrite: 0, output: 500 }]; }
        return [{ id: 'r1', at: todayMs, model: 'Gemini 4 Neon', uncached: seq * 1000, cacheRead: seq * 10_000, cacheWrite: 0, output: seq * 100 }];
      }
    });
    const r1 = await history.read(); equal(seq, 1); equal(r1.days[0].cacheRead, 10_000);
    await history.read(); equal(seq, 1); writeShm(1, 20, 222, 333);
    fs.utimesSync(walPath, fixedTime, fixedTime); const r2 = await history.read(); equal(seq, 2);
    equal(r2.days[0].cacheRead, 20_000); writeShm(1, 25, 250, 350); mutateMidRead = true;
    const r3 = await history.read(); equal(seq, 3); equal(r3.unread, 1);
    equal(r3.days[0].cacheRead, 9000); const r4 = await history.read(); equal(seq, 4);
    equal(r4.days[0].cacheRead, 40_000); let capturedUsagePayload = null; const cid = '11111111-2222-4333-8444-555555555555';
    await collectStudioOverview({ cascadeId: cid, force: true }, {
      authorizedDirs: [], collectUsageStatsAsync: async (payload) => { capturedUsagePayload = payload; return { ok: true, days: [] }; }, loadQuotaState: () => null,
      getOpusGateStatus: () => ({ pluginInstalled: false, proposal: null }), getAutoCompactStatus: () => ({ pluginInstalled: false, request: null }),
      getAnchorsStatus: () => ({ pluginInstalled: false })
    });
    deepEqual(capturedUsagePayload, { force: true, activeId: cid }); mountPwa(t, '<div id="ov"></div>'); const ovEl = document.getElementById('ov');
    let refreshClicks = 0;
    renderOverviewPanel(ovEl, {
      overview: {
        todayUsage: { date: '2026-12-09', requests: 10, totalTokens: 161_700_000, uncached: 5_000_000, cacheRead: 156_000_000, output: 700_000 },
        usageDays: [
          { date: '2026-12-08', requests: 100, totalTokens: 1_311_000_000, uncached: 61_000_000, cacheRead: 1_242_000_000, output: 8_000_000 },
          { date: '2026-12-09', requests: 10, totalTokens: 161_700_000, uncached: 5_000_000, cacheRead: 156_000_000, output: 700_000 }
        ],
        projects: []
      },
      usageRange: 'day', onChangeUsageRange: () => {}, onRefresh: () => { refreshClicks += 1; }
    });
    match(ovEl.textContent, /161\.7M tok/); const refreshBtn = query(ovEl, 'button[aria-label="刷新用量与配额"]'); check(refreshBtn);
    equal(refreshBtn.getAttribute('data-spinning'), 'false'); check(query(refreshBtn, '.rc-ov-refresh-ico svg')); refreshBtn.click();
    equal(refreshClicks, 1); equal(refreshBtn.getAttribute('data-spinning'), 'true'); const appSrc = fs.readFileSync(path.resolve('remote/pwa/src/app.mjs'), 'utf8');
    const tapSrc = fs.readFileSync(path.resolve('remote/pwa/src/tap-session.mjs'), 'utf8'); match(appSrc, /tab === 'overview'[\s\S]{0,120}refreshStudioOverview/);
    match(appSrc, /onSwitchToAgy:\s*\(\)\s*=>\s*tapSession\.refreshStudioOverview/); match(tapSrc, /function isOverviewVisible\(/); match(tapSrc, /function handleNativeResume\(/);
  } finally { history?.dispose?.(); fs.rmSync(tmpDir, { recursive: true, force: true }); }
});

test('AGY desktop sidebar collapsed/expandedMore/cap sync, water-filling, urgent protection, show-more/less toggle & local override preservation', async t => {
  const { readRemoteStudioPrefs } = await import('../../core/daemon/remote/studio-bridge.mjs'); const { createRemoteTapModule } = await import('../../desktop/modules/remote-tap.mjs');
  const { createTapSessionController } = await import('../../remote/pwa/src/tap-session.mjs'); const tmpDir = makeTempDir('sb-prefs-'); const prefsFile = path.join(tmpDir, 'studio-prefs.json');
  fs.writeFileSync(prefsFile, JSON.stringify({
    sidebarProjectCapEnabled: true, uiModules: { claudeUxHideSidebarProjects: true }, sidebarProjectSortMode: 'usage',
    sidebarProjectMaxPerProject: 3, sidebarProjectMaxTotal: 6, sidebarProjectSortCooldownSec: 60,
  }));
  const prefs = readRemoteStudioPrefs({ studioPrefsFile: prefsFile }); equal(prefs.sidebarProjectCapEnabled, false); equal(prefs.sidebarProjectMaxPerProject, 3);
  equal(prefs.desktopSidebarListStyle, 'project'); equal(prefs.sidebarProjectSortMode, 'usage');
  equal(prefs.sidebarProjectMaxTotal, 6); equal(prefs.sidebarProjectSortCooldownSec, 60); fs.rmSync(tmpDir, { recursive: true, force: true });
  mountPwa(t, '<div id="root"></div><div id="list"></div>'); const noop = () => {};
  document.getElementById('root').__reactContainer$t = { memoizedProps: {
    store: {
      getState: () => ({ sidebarProjects: { projects: [{ id: 'p-a', name: 'Alpha' }, { id: 'p-b', name: 'Beta' }, { id: 'p-c', name: 'Gamma' }] }, trajectorySummaries: { summaries: {}, indexes: {} } }),
      subscribe: () => noop
    },
    lsClient: { sendUserCascadeMessage: noop, handleCascadeUserInteraction: noop, createAgentStateProviderForConvo: noop, getCascadeTrajectory: noop }
  } };
  window.__agySidebarProjectState = { collapsedKeys: ['p-b'], expandedGroupKeys: ['p-c'], cap: { enabled: true, maxPerProject: 4, maxTotal: 8 }, allocByKey: { 'p-a': 3 } };
  const tap = createRemoteTapModule({ state: { disposed: false } }); const sum1 = window.__agRemoteTap.listSummaries();
  deepEqual(sum1.sidebarCap, { enabled: true, maxPerProject: 4, maxTotal: 8 });
  deepEqual(sum1.projects.find((p) => p.id === 'p-a'), { id: 'p-a', name: 'Alpha', collapsed: false, expandedMore: false, visibleLimit: 3 });
  deepEqual(sum1.projects.find((p) => p.id === 'p-b'), { id: 'p-b', name: 'Beta', collapsed: true, expandedMore: false });
  deepEqual(sum1.projects.find((p) => p.id === 'p-c'), { id: 'p-c', name: 'Gamma', collapsed: false, expandedMore: true }); delete window.__agySidebarProjectState;
  window.localStorage.setItem('agy_sbp_collapsed_v1', JSON.stringify(['p-c'])); document.documentElement.setAttribute('data-agy-sb-cap', '0'); const sumFb = window.__agRemoteTap.listSummaries();
  equal(sumFb.sidebarCap.enabled, false); equal(sumFb.projects.find((p) => p.id === 'p-c')?.collapsed, true); tap.dispose();
  const mkChat = (p, i, extra = {}) => ({
    id: `${p}-0000-4000-8000-${String(i).padStart(12, '0')}`, title: `${p}-${i}`, status: 'IDLE', projectId: p, lastModifiedTime: new Date(1700000000000 - i * 1000).toISOString(),
    waitingSteps: [], ...extra
  });
  const convos = [
    ...Array.from({ length: 6 }, (_, i) => mkChat('p-a', i, i === 5 ? { status: 'RUNNING', turnActive: true } : {})), ...Array.from({ length: 5 }, (_, i) => mkChat('p-b', i)),
    ...Array.from({ length: 5 }, (_, i) => mkChat('p-c', i))
  ];
  const pwaState = {
    selectedId: null, filter: 'all', searchQuery: '', includeSubagents: false, selectedProjectId: '', sidebarGroupBy: 'project', pinnedCollapsed: false, collapsedProjects: new Set(),
    expandedProjectGroups: new Set(), lastDesktopCollapsed: new Map(), lastDesktopExpanded: new Map(), tapProjects: [], tapSidebarCap: null, sidebarCap: null, conversations: [],
    snapshots: new Map(), streams: new Map()
  };
  const tapCtrl = createTapSessionController({
    state: pwaState, alertManager: { observeConversations: noop, markRead: noop, isEnabled: () => false, isIncludeProjectEnabled: () => false, getUnreadIds: () => [] },
    mobileHistory: { bind: noop, enterDetail: noop }, getWorkspaceRefs: () => ({}), getResolvedLayoutMode: () => 'desktop', ensureGlobalUiListeners: noop, updateGlobalPreset: noop,
    setActionNotice: noop, resetCancelConfirm: noop, refreshModels: noop, refreshDecisionInbox: noop, renderWorkspace: noop, renderTopStatus: noop, renderStudioPanels: noop,
    renderFilterChips: noop, renderSidebarProjectsBar: noop, renderSidebarList: noop, renderDetailTimeline: noop, renderDecisionInbox: noop, renderMoreMenu: noop, syncComposerControls: noop
  });
  const baseProjects = [
    { id: 'p-a', name: 'Alpha', collapsed: false, expandedMore: false }, { id: 'p-b', name: 'Beta', collapsed: false, expandedMore: false },
    { id: 'p-c', name: 'Gamma', collapsed: true, expandedMore: false }
  ];
  tapCtrl.handleTapDelta({ kind: 'summaries', data: { changed: convos, projects: baseProjects, sidebarCap: { enabled: true, maxPerProject: 4, maxTotal: 8 } } });
  deepEqual(pwaState.tapSidebarCap, { enabled: true, maxPerProject: 4, maxTotal: 8 }); equal(pwaState.collapsedProjects.has('p-c'), true); const listEl = document.getElementById('list');
  const render = () => sidebarMod.renderSidebarListView({
    state: pwaState, refs: { sidebarList: listEl }, resolvedLayoutMode: 'desktop', onSelectConversation: noop,
    onToggleCollapseProject: (k) => { pwaState.collapsedProjects.has(k) ? pwaState.collapsedProjects.delete(k) : pwaState.collapsedProjects.add(k); render(); },
    onToggleExpandGroup: (k) => { pwaState.expandedProjectGroups.has(k) ? pwaState.expandedProjectGroups.delete(k) : pwaState.expandedProjectGroups.add(k); render(); }
  });
  render(); const grps = () => Array.from(queryAll(listEl, '.rc-proj-group')); equal(grps()[0].querySelectorAll('.rc-convo-item').length, 4);
  equal(grps()[0].querySelector('.rc-convo-title')?.textContent, 'p-a-5'); equal(grps()[0].querySelector('.rc-proj-show-more')?.textContent, '展开余下的 2 条');
  equal(grps()[2].getAttribute('data-collapsed'), 'true'); grps()[0].querySelector('.rc-proj-show-more').click(); equal(grps()[0].querySelectorAll('.rc-convo-item').length, 6);
  equal(grps()[0].querySelector('.rc-proj-show-more')?.textContent, '收起'); grps()[0].querySelector('.rc-proj-show-more').click(); equal(grps()[0].querySelectorAll('.rc-convo-item').length, 4);
  grps()[2].querySelector('.rc-proj-group-head').click(); equal(pwaState.collapsedProjects.has('p-c'), false); tapCtrl.handleTapDelta({ kind: 'summaries', data: { projects: baseProjects } });
  equal(pwaState.collapsedProjects.has('p-c'), false);
  tapCtrl.handleTapDelta({ kind: 'summaries', data: { projects: [baseProjects[0], baseProjects[1], { id: 'p-c', name: 'Gamma', collapsed: false, expandedMore: false }] } });
  tapCtrl.handleTapDelta({ kind: 'summaries', data: { projects: baseProjects } }); equal(pwaState.collapsedProjects.has('p-c'), true);
  tapCtrl.handleTapDelta({ kind: 'summaries', data: { sidebarCap: { enabled: false, maxPerProject: 4, maxTotal: 8 } } }); render(); equal(grps()[0].querySelectorAll('.rc-convo-item').length, 6);
  equal(grps()[0].querySelector('.rc-proj-show-more'), null);
});

test('AGY PWA bidirectional project collapse/expandMore sends convo.project.state & anti-bounce ignores stale desktop deltas', async t => {
  const { createTapSessionController } = await import('../../remote/pwa/src/tap-session.mjs'); const { createRemoteWsClient } = await import('../../remote/pwa/src/ws-client.mjs');
  const crypto = await import('node:crypto'); mountPwa(t, '<div id="list"></div>'); const prevWs = globalThis.WebSocket, prevFetch = globalThis.fetch;
  let wsClient = null;
  try {
    const kp = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']); const sentFrames = [];
    class FakeWs extends TestSocket {
      constructor() {super(); queueMicrotask(() => this.emit('open', {}));}
      respond(msg) {
        sentFrames.push(msg);
        if (msg.type === 'hello') { queueMicrotask(() => this.emitJson({ type: 'welcome', epoch: 'ep-ag', seq: 1, deviceRole: 'steer', health: { ok: true, hostAttached: true }, conversations: [] })); }
        else if (msg.type === 'req' && msg.method === 'convo.project.state') { queueMicrotask(() => this.emitJson({ type: 'res', reqId: msg.reqId, ok: true, result: { ok: true, ...msg.params } })); }
      }
    }
    globalThis.WebSocket = FakeWs;
    globalThis.fetch = async () => ({ ok: true, status: 200, url: 'http://localhost/api/auth/challenge', headers: { get: () => 'application/json' }, json: async () => ({ ok: true, nonce: 'nonce-ag-1' }) });
    let wsReady = false; wsClient = createRemoteWsClient({ deviceId: 'dev-ag-1', privateKey: kp.privateKey }, { onWelcome: () => { wsReady = true; } });
    for (let i = 0; i < 40 && !wsReady; i += 1) await delay(10);
    equal(wsReady, true); await wsClient.setProjectSidebarState({ projectKey: 'p-c', projectName: 'Gamma', collapsed: false });
    await wsClient.setProjectSidebarState({ projectKey: 'p-a', projectName: 'Alpha', expandedMore: true });
    const reqs = sentFrames.filter((f) => f.type === 'req' && f.method === 'convo.project.state'); equal(reqs.length, 2);
    deepEqual(reqs[0].params, { projectKey: 'p-c', projectName: 'Gamma', collapsed: false }); deepEqual(reqs[1].params, { projectKey: 'p-a', projectName: 'Alpha', expandedMore: true });
    await assert.rejects(() => wsClient.setProjectSidebarState({ projectKey: '', projectName: '', collapsed: true }), /invalid_project_key/);
    await assert.rejects(() => wsClient.setProjectSidebarState({ projectKey: 'p-a' }), /invalid_project_state/); const noop = () => {};
    const mkChat = (p, i) => ({
      id: `${p}-0000-4000-8000-${String(i).padStart(12, '0')}`, title: `${p}-${i}`, status: 'IDLE', projectId: p, lastModifiedTime: new Date(1700000000000 - i * 1000).toISOString(),
      waitingSteps: []
    });
    const convos = [...Array.from({ length: 6 }, (_, i) => mkChat('p-a', i)), ...Array.from({ length: 2 }, (_, i) => mkChat('p-c', i))];
    const baseProjects = [{ id: 'p-a', name: 'Alpha', collapsed: false, expandedMore: false }, { id: 'p-c', name: 'Gamma', collapsed: true, expandedMore: false }];
    const pwaState = {
      selectedId: null, filter: 'all', searchQuery: '', includeSubagents: false, selectedProjectId: '', sidebarGroupBy: 'project', pinnedCollapsed: false, collapsedProjects: new Set(),
      expandedProjectGroups: new Set(), lastDesktopCollapsed: new Map(), lastDesktopExpanded: new Map(), pendingDesktopCollapsed: new Map(), pendingDesktopExpanded: new Map(), tapProjects: [],
      tapSidebarCap: null, sidebarCap: null, conversations: [], snapshots: new Map(), streams: new Map()
    };
    const tapCtrl = createTapSessionController({
      state: pwaState, alertManager: { observeConversations: noop, markRead: noop, isEnabled: () => false, isIncludeProjectEnabled: () => false, getUnreadIds: () => [] },
      mobileHistory: { bind: noop, enterDetail: noop }, getWorkspaceRefs: () => ({}), getResolvedLayoutMode: () => 'desktop', ensureGlobalUiListeners: noop, updateGlobalPreset: noop,
      setActionNotice: noop, resetCancelConfirm: noop, refreshModels: noop, refreshDecisionInbox: noop, renderWorkspace: noop, renderTopStatus: noop, renderStudioPanels: noop,
      renderFilterChips: noop, renderSidebarProjectsBar: noop, renderSidebarList: noop, renderDetailTimeline: noop, renderDecisionInbox: noop, renderMoreMenu: noop, syncComposerControls: noop
    });
    tapCtrl.handleTapDelta({ kind: 'summaries', data: { changed: convos, projects: baseProjects, sidebarCap: { enabled: true, maxPerProject: 4, maxTotal: 8 } } });
    deepEqual(sidebarMod.findProjectMetaForKey(pwaState.tapProjects, 'Gamma'), { id: 'p-c', key: 'p-c', name: 'Gamma' }); const listEl = document.getElementById('list'); const rpcCalls = [];
    const render = () => sidebarMod.renderSidebarListView({
      state: pwaState, refs: { sidebarList: listEl }, resolvedLayoutMode: 'desktop', onSelectConversation: noop,
      onToggleCollapseProject: (projKey) => {
        const res = sidebarMod.applyLocalProjectSidebarToggle({ projects: pwaState.tapProjects, groupKey: projKey, targetSet: pwaState.collapsedProjects, trackerMap: pwaState.lastDesktopCollapsed, pendingMap: pwaState.pendingDesktopCollapsed });
        if (!res) return; render(); rpcCalls.push({ projectKey: res.meta?.key || res.meta?.id || projKey, projectName: res.meta?.name || projKey, collapsed: res.nextVal });
        wsClient.setProjectSidebarState(rpcCalls.at(-1));
      },
      onToggleExpandGroup: (projKey) => {
        const res = sidebarMod.applyLocalProjectSidebarToggle({ projects: pwaState.tapProjects, groupKey: projKey, targetSet: pwaState.expandedProjectGroups, trackerMap: pwaState.lastDesktopExpanded, pendingMap: pwaState.pendingDesktopExpanded });
        if (!res) return; render(); rpcCalls.push({ projectKey: res.meta?.key || res.meta?.id || projKey, projectName: res.meta?.name || projKey, expandedMore: res.nextVal });
        wsClient.setProjectSidebarState(rpcCalls.at(-1));
      }
    });
    render(); const grps = () => Array.from(queryAll(listEl, '.rc-proj-group')); equal(grps()[1].getAttribute('data-collapsed'), 'true');
    grps()[1].querySelector('.rc-proj-group-head').click(); equal(pwaState.collapsedProjects.has('p-c'), false);
    deepEqual(rpcCalls.at(-1), { projectKey: 'p-c', projectName: 'Gamma', collapsed: false }); equal(pwaState.pendingDesktopCollapsed.get('p-c')?.value, false);
    tapCtrl.handleTapDelta({ kind: 'summaries', data: { projects: baseProjects } }); render(); equal(pwaState.collapsedProjects.has('p-c'), false);
    equal(grps()[1].getAttribute('data-collapsed'), 'false');
    tapCtrl.handleTapDelta({ kind: 'summaries', data: { projects: [baseProjects[0], { id: 'p-c', name: 'Gamma', collapsed: false, expandedMore: false }] } });
    equal(pwaState.pendingDesktopCollapsed.has('p-c'), false); tapCtrl.handleTapDelta({ kind: 'summaries', data: { projects: baseProjects } }); equal(pwaState.collapsedProjects.has('p-c'), true);
    grps()[0].querySelector('.rc-proj-show-more').click(); equal(pwaState.expandedProjectGroups.has('p-a'), true);
    deepEqual(rpcCalls.at(-1), { projectKey: 'p-a', projectName: 'Alpha', expandedMore: true }); tapCtrl.handleTapDelta({ kind: 'summaries', data: { projects: baseProjects } });
    equal(pwaState.expandedProjectGroups.has('p-a'), true);
    tapCtrl.handleTapDelta({ kind: 'summaries', data: { projects: [{ id: 'p-a', name: 'Alpha', collapsed: false, expandedMore: true }, baseProjects[1]] } });
    equal(pwaState.pendingDesktopExpanded.has('p-a'), false); sidebarMod.markPendingDesktopSync(pwaState.pendingDesktopExpanded, ['p-a', 'Alpha'], true, 1); await delay(15);
    sidebarMod.reconcileDesktopSidebarState({
      projects: baseProjects, collapsedSet: pwaState.collapsedProjects, expandedSet: pwaState.expandedProjectGroups, lastDesktopCollapsed: pwaState.lastDesktopCollapsed,
      lastDesktopExpanded: pwaState.lastDesktopExpanded, pendingCollapsed: pwaState.pendingDesktopCollapsed, pendingExpanded: pwaState.pendingDesktopExpanded
    });
    equal(pwaState.pendingDesktopExpanded.has('p-a'), false); equal(pwaState.expandedProjectGroups.has('p-a'), false);
  } finally { wsClient?.dispose?.(); globalThis.WebSocket = prevWs; globalThis.fetch = prevFetch; }
});

test('sendNativeNotification uses notifyWithEngine with legacy codex:<id> fallback, parseFocusTarget, ?focus= cleanup & KeepAlive codex: compatibility', async t => {
  const nativeBridge = await import('../../remote/pwa/src/native-bridge.mjs'); deepEqual(nativeBridge.parseFocusTarget('thr-1', 'codex'), { engine: 'codex', id: 'thr-1' });
  deepEqual(nativeBridge.parseFocusTarget('codex:thr-1'), { engine: 'codex', id: 'thr-1' });
  deepEqual(nativeBridge.parseFocusTarget('agy:11111111-1111-4111-8111-111111111111'), { engine: 'agy', id: '11111111-1111-4111-8111-111111111111' });
  deepEqual(nativeBridge.parseFocusTarget('codex:thr-1', 'agy'), { engine: 'agy', id: 'thr-1' }); mountPwa(t, '', { url: 'http://localhost/?keep=1&focus=codex%3Athr-9#hash1' });
  try {
    const modernCalls = []; const legacyCalls = [];
    window.__agyNative = { isNative: () => true, notifyWithEngine: (...args) => modernCalls.push(args), notify: (...args) => legacyCalls.push(args) };
    equal(nativeBridge.sendNativeNotification({ title: 'Done', body: 'Body', tag: 'codex-done-thr-1', category: 'completed', cascadeId: 'codex:thr-1', engine: 'codex' }), true);
    deepEqual(modernCalls, [['Done', 'Body', 'codex-done-thr-1', 'completed', 'thr-1', 'codex']]); equal(legacyCalls.length, 0); delete window.__agyNative.notifyWithEngine;
    equal(nativeBridge.sendNativeNotification({ title: 'Done', body: 'Body', tag: 'codex-done-thr-2', category: 'completed', cascadeId: 'thr-2', engine: 'codex' }), true);
    equal(nativeBridge.sendNativeNotification({ title: 'Wait', body: 'Body', tag: 'agy-wait-cid-1', category: 'approval', cascadeId: 'cid-1', engine: 'agy' }), true);
    deepEqual(legacyCalls, [['Done', 'Body', 'codex-done-thr-2', 'completed', 'codex:thr-2'], ['Wait', 'Body', 'agy-wait-cid-1', 'approval', 'cid-1']]); const focused = [];
    const dispose = nativeBridge.bindNativeAndroidBridge({ onFocusConversation: (id, engine) => focused.push({ id, engine }) }); deepEqual(focused, [{ id: 'thr-9', engine: 'codex' }]);
    equal(window.location.search, '?keep=1'); equal(window.location.hash, '#hash1'); dispose();
    const kaMixed = mobEnh.buildKeepAliveState({
      wsStatus: 'connected', conversations: [],
      codex: { threads: [
        { id: 'thr-busy', title: 'Running', turnActive: true, lastModifiedTime: 1700000020000 },
        { id: 'thr-unread', title: 'Unread', turnActive: false, unread: true, lastModifiedTime: 1700000010000 }
      ] }
    });
    equal(kaMixed.runningCount, 1); equal(kaMixed.unreadCount, 1); equal(kaMixed.firstRunningId, 'codex:thr-busy');
    equal(kaMixed.firstUnreadId, 'codex:thr-unread');
  } finally { delete window.__agyNative; }
});

test('AGY Desktop convo.project.state rejects unavailable fold control without writes and preserves project order', async t => {
  const { createRemoteTapModule } = await import('../../desktop/modules/remote-tap.mjs');
  mountPwa(t);
  const state = {
    sidebarProjects: { projects: [{ id: 'p-a', name: 'Alpha' }, { id: 'p-b', name: 'Beta' }] },
    trajectorySummaries: { summaries: {}, indexes: {} },
  };
  const noop = () => {};
  document.getElementById('root').__reactContainer$t = { memoizedProps: {
    store: { getState: () => state, subscribe: () => noop },
    lsClient: { sendUserCascadeMessage: noop, handleCascadeUserInteraction: noop, createAgentStateProviderForConvo: noop, getCascadeTrajectory: noop },
  } };
  window.__agySidebarProjectOrder = { mode: 'usage', orderIds: ['p-b', 'p-a'] };
  const tap = createRemoteTapModule({ state: { disposed: false } });
  try {
    const api = window.__agRemoteTap;
    equal(api.enable({ token: 'tok-proj-1', throttleMs: 100 }).ok, true);
    equal(window.__agySidebarProjectControl, undefined);
    const before = api.listSummaries();
    equal(before.projectSortMode, 'usage');
    deepEqual(before.projects.map(p => p.id), ['p-b', 'p-a']);
    const writes = t.mock.method(window.Storage.prototype, 'setItem');
    const invoke = payload => api.invoke('convo.project.state', payload);
    deepEqual(await invoke({ collapsed: true }), { ok: false, error: 'invalid_project_key' });
    deepEqual(await invoke({ projectKey: 'p-b' }), { ok: false, error: 'invalid_project_state' });
    for (const payload of [{ projectKey: 'p-b', collapsed: true }, { projectName: 'Alpha', expandedMore: true }]) {
      deepEqual(await invoke(payload), { ok: false, error: 'sidebar_project_control_unavailable' });
    }
    equal(writes.mock.callCount(), 0);
    equal(window.localStorage.getItem('agy_sbp_collapsed_v1'), null);
    const after = api.listSummaries();
    deepEqual(after.projects, before.projects);
    equal(after.projectSortMode, before.projectSortMode);
  } finally { tap.dispose(); }
});

test('AGY folder toggles coalesce, lock in flight, retry and preserve steps', async () => {
  let syncer, retrySyncer, stepSyncer;
  try {
    const collapsedSet = new Set(); const expandedSet = new Set(); const lastDesktopCollapsed = new Map([['p-a', false], ['Alpha', false]]);
    const lastDesktopExpanded = new Map(); const pendingCollapsed = new Map(); const pendingExpanded = new Map();
    const sentPayloads = []; const settled = []; let deferred1 = null;
    let deferred2 = null;
    syncer = sidebarMod.createProjectSidebarSyncer({
      pendingCollapsed, pendingExpanded,
      sendFn: (payload) => {
        sentPayloads.push(payload); if (sentPayloads.length === 1) return new Promise((r) => { deferred1 = r; });
        if (sentPayloads.length === 2) return new Promise((r) => { deferred2 = r; }); return Promise.resolve({ ok: true, ...payload });
      },
      onSettledProjects: (res, job) => settled.push({ res, job })
    });
    const enqueueToggle = (targetVal, key = 'p-a') => {
      if (targetVal) { collapsedSet.add('p-a'); collapsedSet.add('Alpha'); }
    else { collapsedSet.delete('p-a'); collapsedSet.delete('Alpha'); }
      syncer.enqueue({ key, keys: ['p-a', 'Alpha'], field: 'collapsed', targetVal, payload: { projectKey: 'p-a', projectName: 'Alpha', collapsed: targetVal } });
    };
    enqueueToggle(true); equal(sentPayloads.length, 1); equal(pendingCollapsed.get('p-a')?.inFlight, true);
    enqueueToggle(false); enqueueToggle(true, 'Alpha');
    sidebarMod.reconcileDesktopSidebarState({ projects: [{ id: 'p-a', name: 'Alpha', collapsed: true, expandedMore: false }], collapsedSet, expandedSet, lastDesktopCollapsed, lastDesktopExpanded, pendingCollapsed, pendingExpanded });
    equal(pendingCollapsed.has('p-a'), true); enqueueToggle(false); equal(sentPayloads.length, 1);
    deferred1({ ok: true, collapsed: true }); await delay(15); equal(settled.length, 0);
    equal(sentPayloads.length, 2); equal(sentPayloads[1].collapsed, false); equal(pendingCollapsed.get('p-a')?.inFlight, true);
    deferred2({ ok: true, collapsed: false }); await delay(15); equal(settled.length, 1);
    equal(settled[0].job.targetVal, false); equal(pendingCollapsed.get('p-a')?.inFlight, false);
    sidebarMod.reconcileDesktopSidebarState({ projects: [{ id: 'p-a', name: 'Alpha', collapsed: false, expandedMore: false }], collapsedSet, expandedSet, lastDesktopCollapsed, lastDesktopExpanded, pendingCollapsed, pendingExpanded });
    equal(pendingCollapsed.has('p-a'), false); equal(collapsedSet.has('p-a'), false); const retryPending = new Map();
    const retryCollapsed = new Set(['p-r']); const retryTracker = new Map([['p-r', false]]); let attempts = 0;
    const retrySettled = [];
    retrySyncer = sidebarMod.createProjectSidebarSyncer({
      pendingCollapsed: retryPending, retryDelayMs: 25, maxRetries: 2,
      sendFn: async (payload) => { attempts += 1; if (attempts === 1) throw new Error('transient_net'); return { ok: true, ...payload }; }, onSettledProjects: (res) => retrySettled.push(res)
    });
    retrySyncer.enqueue({ key: 'p-r', keys: ['p-r'], field: 'collapsed', targetVal: true, payload: { projectKey: 'p-r', collapsed: true } }); await delay(5); equal(attempts, 1);
    equal(retryPending.get('p-r')?.inFlight, true);
    sidebarMod.reconcileDesktopSidebarState({
      projects: [{ id: 'p-r', name: 'RetryRepo', collapsed: false }], collapsedSet: retryCollapsed, expandedSet, lastDesktopCollapsed: retryTracker, lastDesktopExpanded,
      pendingCollapsed: retryPending
    });
    equal(retryCollapsed.has('p-r'), true); await delay(55); equal(attempts, 2);
    equal(retrySettled.length, 1); equal(retryPending.get('p-r')?.inFlight, false); const stepCalls = [];
    let stepDeferred = null;
    stepSyncer = sidebarMod.createProjectSidebarSyncer({
      pendingLimit: new Map(),
      sendFn: (payload) => { stepCalls.push(payload); if (stepCalls.length === 1) return new Promise((r) => { stepDeferred = r; }); return Promise.resolve({ ok: true, step: stepCalls.length }); }
    });
    stepSyncer.enqueue({ key: 'p-s', keys: ['p-s'], field: 'visibleLimit', targetVal: 15, isStep: true, payload: { step: 1 } });
    stepSyncer.enqueue({ key: 'p-s', keys: ['p-s'], field: 'visibleLimit', targetVal: 25, isStep: true, payload: { step: 2 } });
    stepSyncer.enqueue({ key: 'p-s', keys: ['p-s'], field: 'visibleLimit', targetVal: 35, isStep: true, payload: { step: 3 } }); stepDeferred({ ok: true, step: 1 }); await delay(20);
    equal(stepCalls.length, 3);
  } finally { syncer?.dispose?.(); retrySyncer?.dispose?.(); stepSyncer?.dispose?.(); }
});

test('settings engine switcher strictly isolates AGY and Codex across header, sidebar, inbox, badge, overview and queue bar', async t => {
  const h = makeHarness(mountPwa(t)); const { refs, state } = h; equal(state.activeEngine, 'agy');
  h.renderWorkspace(); equal(refs.brandTitle.textContent, 'AGY Studio'); equal(refs.navApprovalsBadge.textContent, '1');
  check(refs.sidebarList.textContent.includes('AGY 会话 Alpha')); check(!refs.sidebarList.textContent.includes('修复 Codex 隔离集成')); state.moreMenuOpen = true;
  h.moreCtrl.render(); const moreBody = query(refs.moreMenu, '.rc-more-body');
  const menuCards = Array.from(moreBody?.children || []).filter((el) => el.classList?.contains('rc-more-hero') || el.classList?.contains('rc-more-group'));
  check(menuCards[0]?.classList.contains('rc-more-hero')); const segBtns = menuCards[1]?.querySelectorAll('.rc-engine-seg-btn'); equal(segBtns?.length, 2);
  equal(segBtns[0].getAttribute('data-engine-opt'), 'agy'); equal(segBtns[1].getAttribute('data-engine-opt'), 'codex'); segBtns[1].click();
  await delay(20); equal(state.activeEngine, 'codex'); equal(window.localStorage.getItem('rc:activeEngine'), 'codex');
  equal(state.moreMenuOpen, false); equal(refs.brandTitle.textContent, 'AGY Studio'); equal(refs.engineBadge.textContent, 'Codex');
  equal(refs.navApprovalsBadge.textContent, '0'); check(refs.navApprovalsBadge.classList.contains('rc-hidden')); check(refs.sidebarList.textContent.includes('修复 Codex 隔离集成'));
  check(!refs.sidebarList.textContent.includes('AGY 会话 Alpha')); check(refs.overviewPane.textContent.includes('Codex 账号额度')); check(refs.overviewPane.textContent.includes('fn-main'));
  check(!refs.overviewPane.textContent.includes('AGY Overview Only')); equal(h.calls.codexEnsureStarted, 0); check(h.calls.codexListThreads >= 1);
  state.codex.selectedThreadId = 'thr-1'; state.codex.queuesByThread['thr-1'] = [{ id: 'q-1', text: '排队中的消息' }]; h.codexCtrl.syncComposerControls();
  check(!refs.codexQueueBar.classList.contains('rc-hidden')); check(refs.codexQueueBar.textContent.includes('排队中的消息')); h.codexCtrl.switchEngine('agy');
  equal(state.activeEngine, 'agy'); equal(refs.brandTitle.textContent, 'AGY Studio'); check(refs.codexQueueBar.classList.contains('rc-hidden'));
  equal(refs.codexQueueBar.childElementCount, 0); equal(refs.navApprovalsBadge.textContent, '1');
});

test('AGY project menu preserves desktop ordering, collapse and chat budgets while pinning locally', async t => {
  mountPwa(t); const sidebarList = document.getElementById('root'), refs = { sidebarList }; const state = createInitialAppState();
  const projects = ['c', 'a', 'b'].map((id) => ({ id, name: '项目 ' + id }));
  Object.assign(state, {
    activeEngine: 'agy', sidebarGroupBy: 'project', tapProjects: projects, tapProjectSortMode: 'name', sidebarCap: { enabled: true, maxPerProject: 2, maxTotal: 4 },
    conversations: projects.flatMap(({ id }) => [1, 2].map((n) => ({ id: id + n, title: id + n, status: 'IDLE', projectId: id })))
  });
  const opened = [];
  const render = () => renderSidebarListView({
    refs, state, resolvedLayoutMode: 'mobile', onToggleCollapseProject: () => assert.fail('project actions must not toggle collapse'), onOpenNewChatInProject: (id) => opened.push(id),
    onToggleProjectPin: (id) => { toggleProjectPin('agy', state.pinnedProjectIds, id); render(); }
  });
  const order = () => Array.from(queryAll(sidebarList, '.rc-proj-menu-btn'), (b) => b.dataset.projectId);
  const visible = () => Array.from(queryAll(sidebarList, '.rc-convo-title'), (t) => t.textContent).sort(); const show = () => query(sidebarList, '[data-project-id=b]').click();
  const action = (id) => query(document, `[data-project-action="${id}"]`); render(); deepEqual(order(), ['c', 'a', 'b']);
  const before = visible(); show(); action('new-chat').click();
  deepEqual(opened, ['b']); show(); action('pin').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  equal(action('pin'), null); show(); action('pin').click();
  deepEqual(order(), ['b', 'c', 'a']); deepEqual(visible(), before); check(createInitialAppState().pinnedProjectIds.has('b'));
  equal(createInitialCodexState().pinnedProjectIds.size, 0); state.tapProjects = [projects[1], projects[0], projects[2]]; render();
  deepEqual(order(), ['b', 'a', 'c']); show(); action('pin').click();
  deepEqual(order(), ['a', 'c', 'b']);
});

test('Cross-engine notification creation & click routing (Web onclick, __agyFocusConversation 2-arg/1-arg, SW message & sw.js)', async () => {
  const vm = await import('node:vm'); const { bindNativeAndroidBridge, parseFocusTarget } = await import('../../remote/pwa/src/native-bridge.mjs');
  const { createAlertManager } = await import('../../remote/pwa/src/mobile-enhancements.mjs');
  await withDom(async (dom) => {
    const prevNotif = Object.getOwnPropertyDescriptor(globalThis, 'Notification'); const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const prevVis = Object.getOwnPropertyDescriptor(document, 'visibilityState'); const createdNotifs = [];
    class MockNotification {
      static permission = 'granted'; constructor(title, opts = {}) { this.title = title; this.opts = opts; this.closed = false; this.onclick = null; createdNotifs.push(this); }
      close() { this.closed = true; }
    }
    const swListeners = new Set();
    const mockSw = { addEventListener(type, fn) { if (type === 'message') swListeners.add(fn); }, removeEventListener(type, fn) { if (type === 'message') swListeners.delete(fn); } };
    Object.defineProperty(globalThis, 'Notification', { configurable: true, value: MockNotification });
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { serviceWorker: mockSw } });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); dom.window.focus = () => {}; const h = makeHarness(dom, { layoutMode: 'mobile' });
    const { state: { codex }, codexCtrl: controller, state, calls } = h; const agySelected = [];
    const agyAlerts = createAlertManager({
      resolveProjectName: () => 'AGYApp', getActiveViewedCid: () => (state.activeEngine !== 'codex' && state.mobileView === 'detail' ? state.selectedId || '' : ''),
      onOpenNotification: ({ id, engine }) => focusNotificationTarget(id, engine)
    });
    function focusNotificationTarget(rawCid, rawEngine = '') {
      let { engine, id } = parseFocusTarget(rawCid, rawEngine);
      if (!engine && id && !id.startsWith('__')) { engine = (codex?.threads || []).some((t) => t?.id === id) && !(state.conversations || []).some((c) => c?.id === id) ? 'codex' : 'agy'; }
      if (engine === 'codex') return controller.openFromNotification(id); if (engine === 'agy' && state.activeEngine === 'codex') controller.switchEngine('agy');
      if (id) { state.selectedId = id; state.mobileView = 'detail'; agySelected.push(id); h.renderWorkspace(); }
      return Boolean(id);
    }
    const disposeBridge = bindNativeAndroidBridge({ state, uuidRe: /^[0-9a-f-]{36}$/i, selectConversation: (cid) => agySelected.push(cid), onFocusConversation: (cid, engine) => focusNotificationTarget(cid, engine) });
    try {
      equal(state.activeEngine, 'agy');
      codex.threads = [
        { id: 'thr-1', title: 'Codex 任务', status: 'RUNNING', turnActive: true, lastModifiedTime: 1700000010000 },
        { id: 'thr-run', title: '后台线程', status: 'RUNNING', turnActive: true, lastModifiedTime: 1700000009000 }
      ];
      controller.handleDelta({ kind: 'codex_summaries', data: { changed: [{ id: 'thr-1', title: 'Codex 任务', status: 'IDLE', turnActive: false, justCompleted: true }] } });
      equal(createdNotifs.length, 1); equal(createdNotifs[0].opts.tag, 'codex-done-thr-1'); deepEqual(createdNotifs[0].opts.data, { cid: 'thr-1', engine: 'codex' });
      createdNotifs[0].onclick(); await delay(20); equal(createdNotifs[0].closed, true);
      equal(state.activeEngine, 'codex'); equal(dom.window.localStorage.getItem('rc:activeEngine'), 'codex'); equal(state.mobileView, 'detail');
      equal(codex.selectedThreadId, 'thr-1'); check(calls.codexFetchSnapshot.includes('thr-1')); const agyCid = '11111111-1111-4111-8111-111111111111';
      state.conversations = [{ id: agyCid, title: 'AGY 任务', status: 'RUNNING', turnActive: true }]; agyAlerts.observeConversations(state.conversations);
      agyAlerts.observeConversations([{ id: agyCid, title: 'AGY 任务', status: 'IDLE', turnActive: false, waitingSteps: [{ commandLine: 'npm test' }] }]); const agyNotif = createdNotifs.at(-1);
      equal(agyNotif.opts.tag, `agy-wait-${agyCid}`); deepEqual(agyNotif.opts.data, { cid: agyCid, engine: 'agy' }); dom.window.__agyFocusConversation(agyCid, 'agy');
      equal(state.activeEngine, 'agy'); equal(dom.window.localStorage.getItem('rc:activeEngine'), 'agy'); equal(state.selectedId, agyCid);
      equal(state.mobileView, 'detail'); equal(agySelected.at(-1), agyCid); calls.codexFetchSnapshot.length = 0;
      codex.selectedThreadId = ''; dom.window.__agyFocusConversation('thr-1', 'codex'); await delay(20);
      equal(state.activeEngine, 'codex'); equal(dom.window.localStorage.getItem('rc:activeEngine'), 'codex'); equal(codex.selectedThreadId, 'thr-1');
      check(calls.codexFetchSnapshot.includes('thr-1')); controller.switchEngine('agy'); calls.codexFetchSnapshot.length = 0;
      codex.selectedThreadId = ''; dom.window.__agyFocusConversation('codex:thr-1'); await delay(20);
      equal(state.activeEngine, 'codex'); equal(codex.selectedThreadId, 'thr-1'); check(calls.codexFetchSnapshot.includes('thr-1'));
      controller.switchEngine('agy'); calls.codexFetchSnapshot.length = 0; codex.selectedThreadId = '';
      for (const fn of swListeners) fn({ data: { type: 'agy_focus_conversation', cid: 'thr-1', engine: 'codex' } }); await delay(20); equal(state.activeEngine, 'codex');
      equal(codex.selectedThreadId, 'thr-1'); check(calls.codexFetchSnapshot.includes('thr-1'));
      codex.threads = [
        { id: 'thr-1', title: 'Idle', status: 'IDLE', turnActive: false, unread: false, lastModifiedTime: 1700000010000 },
        { id: 'thr-run', title: '后台线程', status: 'RUNNING', turnActive: true, unread: false, lastModifiedTime: 1700000009000 },
        { id: 'thr-unr', title: '未读线程', status: 'IDLE', turnActive: false, unread: true, lastModifiedTime: 1700000008000 }
      ];
      controller.openFromNotification('__first_running__'); await delay(15); equal(codex.selectedThreadId, 'thr-run');
      controller.openFromNotification('__first_unread__'); await delay(15); equal(codex.selectedThreadId, 'thr-unr');
      const swSrc = fs.readFileSync(path.join(REPO_ROOT, 'remote', 'pwa', 'sw.js'), 'utf8'); const swHooks = {}; const swFocused = [];
      const swPosted = []; const swOpened = []; let swClients = [{ visibilityState: 'visible', async focus() { swFocused.push(this); }, postMessage(m) { swPosted.push(m); } }];
      vm.runInContext(
        swSrc,
        vm.createContext({
          self: {
            location: { origin: 'https://remote.test' }, addEventListener(t, fn) { swHooks[t] = fn; },
            clients: { matchAll: async () => swClients, openWindow: async (url) => { swOpened.push(url); } }
          },
          caches: { open: async () => ({}), keys: async () => [] }, URL, Set, Promise
        })
      );
      equal(typeof swHooks.notificationclick, 'function'); let waitP = null; let closedFlag = false;
      swHooks.notificationclick({ notification: { tag: 'codex-done-thr-1', data: null, close() { closedFlag = true; } }, waitUntil(p) { waitP = p; } });
      await waitP; equal(closedFlag, true); equal(swFocused.length, 1);
      deepEqual(JSON.parse(JSON.stringify(swPosted)), [{ type: 'agy_focus_conversation', cid: 'thr-1', engine: 'codex' }]); swClients = [];
      swHooks.notificationclick({ notification: { tag: 'codex-wait-thr-1', data: { cid: 'thr-1', engine: 'codex' }, close() {} }, waitUntil(p) { waitP = p; } }); await waitP;
      deepEqual(JSON.parse(JSON.stringify(swOpened)), ['/?focus=codex%3Athr-1']); const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'remote', 'pwa', 'src', 'app.mjs'), 'utf8');
      match(appSrc, /function focusNotificationTarget\(/); match(appSrc, /onOpenNotification:\s*\(\{\s*id,\s*engine\s*\}\)\s*=>\s*focusNotificationTarget\(id,\s*engine\)/);
      match(appSrc, /onFocusConversation:\s*\(cid,\s*engine\)\s*=>\s*focusNotificationTarget\(cid,\s*engine\)/);
    } finally {
      disposeBridge(); equal(swListeners.size, 0); if (prevNotif) Object.defineProperty(globalThis, 'Notification', prevNotif); else delete globalThis.Notification;
      if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav); else delete globalThis.navigator; if (prevVis) Object.defineProperty(document, 'visibilityState', prevVis);
    }
  });
});
