import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';
import { hasBackgroundTasks, mergeSummariesDelta, reconcilePreservedOlderSteps } from '../remote/pwa/src/ui-helpers.mjs';
import { createTapSessionController } from '../remote/pwa/src/tap-session.mjs';
import { renderDetailTimeline } from '../remote/pwa/src/timeline-view.mjs';
import { renderSidebarListView } from '../remote/pwa/src/sidebar-view.mjs';
import { readConversationSnapshotFromDisk } from '../core/daemon/remote/disk-fallback.mjs';
import { computeSummarySig } from '../user/src/modules/remote-tap-helpers.mjs';

const req = createRequire(import.meta.url);
const { DatabaseSync } = req('node:sqlite');

test('reconcilePreservedOlderSteps clears stale RUNNING/QUEUED steps while keeping authoritative active older steps', () => {
  const prevSteps = [
    { idx: 4500, type: 'TOOL_CALL', status: 'RUNNING', toolCalls: [{ id: 'daemon-1', name: 'run_command' }] },
    { idx: 4810, type: 'TOOL_CALL', status: 'RUNNING', toolCalls: [{ id: 'old-1', name: 'run_command' }] },
    { idx: 4820, type: 'TOOL_CALL', status: 'QUEUED', toolCalls: [{ id: 'old-2', name: 'run_command' }] },
    { idx: 4830, type: 'TOOL_CALL', status: 'ERROR', toolCalls: [{ id: 'old-err', name: 'viewFile' }] },
    { idx: 5050, type: 'TOOL_CALL', status: 'RUNNING', toolCalls: [{ id: 'in-window', name: 'run_command' }] },
  ];

  // With authoritative activeStepIndices: #4500 stays RUNNING, #4810 & #4820 become DONE, #4830 stays ERROR, #5050 filtered (>= nextMin)
  const reconciled = reconcilePreservedOlderSteps(prevSteps, {
    nextMin: 5036,
    activeStepIndices: [4500, 5223, 5234],
  });
  assert.deepEqual(
    reconciled.map((s) => ({ idx: s.idx, status: s.status })),
    [
      { idx: 4500, status: 'RUNNING' },
      { idx: 4810, status: 'DONE' },
      { idx: 4820, status: 'DONE' },
      { idx: 4830, status: 'ERROR' },
    ]
  );

  // Legacy fallback (activeStepIndices omitted): all older active-like steps outside window reconcile to DONE
  const legacy = reconcilePreservedOlderSteps(prevSteps, { nextMin: 5036 });
  assert.deepEqual(
    legacy.map((s) => ({ idx: s.idx, status: s.status })),
    [
      { idx: 4500, status: 'DONE' },
      { idx: 4810, status: 'DONE' },
      { idx: 4820, status: 'DONE' },
      { idx: 4830, status: 'ERROR' },
    ]
  );
});

test('sliding-window snapshot reconciliation prevents zombie running task inflation and surfaces genuine activeOlderTasks', () => {
  const dom = new JSDOM('<!doctype html><html><body><h1 id="t"></h1><div id="s"></div><div id="tl"></div></body></html>');
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;

  try {
    const cid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const state = {
      selectedId: cid,
      snapshots: new Map(),
      streams: new Map(),
      conversations: [
        { id: cid, title: 'Long Session', status: 'IDLE', turnActive: false, backgroundRunning: true, waitingSteps: [] },
      ],
      identity: { role: 'steer' },
      hostAttached: true,
      wsStatus: 'connected',
    };

    const noop = () => {};
    const ctl = createTapSessionController({
      state,
      alertManager: { observeConversations: noop, markRead: noop, isEnabled: () => false, isIncludeProjectEnabled: () => false },
      mobileHistory: { bind: noop, enterDetail: noop },
      getWorkspaceRefs: () => null,
      getResolvedLayoutMode: () => 'mobile',
      ensureGlobalUiListeners: noop,
      updateGlobalPreset: noop,
      setActionNotice: noop,
      resetCancelConfirm: noop,
      refreshModels: noop,
      refreshDecisionInbox: noop,
      renderWorkspace: noop,
      renderTopStatus: noop,
      renderStudioPanels: noop,
      renderFilterChips: noop,
      renderSidebarProjectsBar: noop,
      renderSidebarList: noop,
      renderDetailTimeline: noop,
      renderDecisionInbox: noop,
      renderMoreMenu: noop,
      syncComposerControls: noop,
    });

    // Initial snapshot has 7 background commands that were RUNNING when cached
    const oldSteps = Array.from({ length: 7 }, (_, i) => ({
      idx: 4800 + i * 10,
      type: 'TOOL_CALL',
      status: 'RUNNING',
      toolCalls: [{ id: `old_${i}`, name: 'run_command', args: '{"CommandLine":"echo old"}' }],
    }));
    ctl.applySnapshot(cid, {
      cascadeId: cid,
      source: 'cdp',
      status: 'IDLE',
      turnActive: false,
      backgroundRunning: true,
      steps: oldSteps,
      activeStepIndices: oldSteps.map((s) => s.idx),
      hasMore: true,
      nextBeforeIdx: 4800,
      waitingSteps: [],
      streamingText: '',
    });

    // Next sliding-window snapshot starts at #5036 with only 2 active tasks (#5223, #5234)
    ctl.applySnapshot(cid, {
      cascadeId: cid,
      source: 'cdp',
      status: 'IDLE',
      turnActive: false,
      backgroundRunning: true,
      steps: [
        { idx: 5036, type: 'PLANNER_RESPONSE', status: 'DONE', text: 'working', toolCalls: [] },
        { idx: 5223, type: 'TOOL_CALL', status: 'RUNNING', toolCalls: [{ id: 'live_1', name: 'run_command', args: '{"CommandLine":"watch"}' }] },
        { idx: 5234, type: 'TOOL_CALL', status: 'RUNNING', toolCalls: [{ id: 'live_2', name: 'run_command', args: '{"CommandLine":"verify"}' }] },
      ],
      activeStepIndices: [5223, 5234],
      hasMore: true,
      nextBeforeIdx: 5036,
      waitingSteps: [],
      streamingText: '',
    });

    const merged = state.snapshots.get(cid);
    const oldMerged = merged.steps.filter((s) => s.idx < 5036);
    assert.equal(oldMerged.length, 7);
    assert.ok(oldMerged.every((s) => s.status === 'DONE'));

    const refs = {
      detailTitle: dom.window.document.getElementById('t'),
      detailSub: dom.window.document.getElementById('s'),
      timeline: dom.window.document.getElementById('tl'),
    };
    renderDetailTimeline({ state, refs, onApprove: noop, onSelectConversation: noop });
    const headline = refs.timeline.querySelector('.rc-live-tasks-headline')?.textContent || '';
    assert.equal(headline, '后台运行中 · 2 个任务');

    // Now simulate a fresh snapshot where an older daemon (#4500) IS still genuinely active via activeOlderTasks
    state.snapshots.delete(cid);
    ctl.applySnapshot(cid, {
      cascadeId: cid,
      source: 'cdp',
      status: 'IDLE',
      turnActive: false,
      backgroundRunning: true,
      steps: [
        { idx: 5036, type: 'PLANNER_RESPONSE', status: 'DONE', text: 'working', toolCalls: [] },
        { idx: 5223, type: 'TOOL_CALL', status: 'RUNNING', toolCalls: [{ id: 'live_1', name: 'run_command', args: '{"CommandLine":"watch"}' }] },
        { idx: 5234, type: 'TOOL_CALL', status: 'RUNNING', toolCalls: [{ id: 'live_2', name: 'run_command', args: '{"CommandLine":"verify"}' }] },
      ],
      activeStepIndices: [4500, 5223, 5234],
      activeOlderTasks: [
        { idx: 4500, type: 'TOOL_CALL', status: 'RUNNING', toolCalls: [{ id: 'daemon_4500', name: 'run_command', args: '{"CommandLine":"server"}' }] },
      ],
      hasMore: true,
      nextBeforeIdx: 5036,
      waitingSteps: [],
      streamingText: '',
    });
    renderDetailTimeline({ state, refs, onApprove: noop, onSelectConversation: noop });
    const headlineWithOlder = refs.timeline.querySelector('.rc-live-tasks-headline')?.textContent || '';
    assert.equal(headlineWithOlder, '后台运行中 · 3 个任务');
  } finally {
    dom.window.close();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('readConversationSnapshotFromDisk returns activeStepIndices and activeOlderTasks for >200-step conversations', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-disk-active-'));
  try {
    const convDir = path.join(tmpDir, 'conversations');
    fs.mkdirSync(convDir, { recursive: true });
    const cid = '11111111-2222-3333-4444-555555555555';
    const dbPath = path.join(convDir, `${cid}.db`);
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE steps (
        idx INTEGER PRIMARY KEY,
        step_type INTEGER,
        status INTEGER,
        metadata BLOB,
        error_details BLOB,
        step_payload BLOB
      );
    `);
    const ins = db.prepare('INSERT INTO steps (idx, step_type, status, metadata, error_details, step_payload) VALUES (?, ?, ?, NULL, NULL, NULL)');
    for (let i = 0; i < 220; i++) {
      // Step 5 (outside latest 200 window [20..219]) and step 218 (inside window) are RUNNING (status = 2); rest DONE (3)
      const st = i === 5 || i === 218 ? 2 : 3;
      const typ = i === 5 || i === 218 ? 132 : 15;
      ins.run(i, typ, st);
    }
    db.close();

    const snap = readConversationSnapshotFromDisk(cid, { antigravityDir: tmpDir });
    assert.equal(snap.steps.length, 200);
    assert.equal(snap.steps[0].idx, 20);
    assert.deepEqual(snap.activeStepIndices, [5, 218]);
    assert.equal(snap.backgroundRunning, true);
    assert.equal(snap.activeOlderTasks.length, 1);
    assert.equal(snap.activeOlderTasks[0].idx, 5);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('mergeSummariesDelta clears runningSubagents when child becomes IDLE and clears timeline/sidebar background badges', () => {
  const dom = new JSDOM('<!doctype html><html><body><h1 id="t"></h1><div id="s"></div><div id="tl"></div><div id="list"></div></body></html>');
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;

  try {
    const pid = 'aaaaaaaa-1111-4111-8111-111111111111';
    const subId = 'bbbbbbbb-2222-4222-8222-222222222222';
    const prevList = [
      {
        id: pid,
        title: 'Parent Session',
        status: 'IDLE',
        turnActive: false,
        backgroundRunning: true,
        waitingSteps: [],
        runningSubagents: [{ id: subId, title: 'Worker Subagent', status: 'RUNNING', stepCount: 5 }],
      },
      {
        id: subId,
        parentConversationId: pid,
        title: 'Worker Subagent',
        status: 'RUNNING',
        backgroundRunning: false,
        stepCount: 5,
        waitingSteps: [],
      },
    ];

    // Child becomes IDLE and parent stops backgroundRunning (byParent still retains historical child link)
    const nextList = mergeSummariesDelta(prevList, {
      changed: [
        { id: subId, parentConversationId: pid, title: 'Worker Subagent', status: 'IDLE', backgroundRunning: false, stepCount: 9 },
        { id: pid, status: 'IDLE', turnActive: false, backgroundRunning: false },
      ],
      byParent: { [pid]: [subId] },
    });

    const parent = nextList.find((c) => c.id === pid);
    assert.ok(parent);
    assert.deepEqual(parent.runningSubagents, []);
    assert.equal(hasBackgroundTasks(parent, null, nextList), false);

    // Even if a stale snapshot still had backgroundRunning: false, renderDetailTimeline must not show '后台任务' or '后台运行中 · 1 个任务'
    const state = {
      selectedId: pid,
      filter: 'all',
      searchQuery: '',
      includeSubagents: false,
      selectedProjectId: '',
      sidebarGroupBy: 'recent',
      pinnedCollapsed: false,
      mobileTab: 'chats',
      conversations: nextList,
      snapshots: new Map([
        [
          pid,
          {
            cascadeId: pid,
            source: 'cdp',
            status: 'IDLE',
            turnActive: false,
            backgroundRunning: false,
            steps: [{ idx: 1, type: 'PLANNER_RESPONSE', status: 'DONE', text: 'Done.', toolCalls: [] }],
            waitingSteps: [],
            streamingText: '',
          },
        ],
      ]),
      streams: new Map(),
      identity: { role: 'steer' },
      hostAttached: true,
      wsStatus: 'connected',
    };
    const refs = {
      detailTitle: dom.window.document.getElementById('t'),
      detailSub: dom.window.document.getElementById('s'),
      timeline: dom.window.document.getElementById('tl'),
    };
    renderDetailTimeline({ state, refs, onSelectConversation: () => {} });
    assert.equal(refs.detailSub.textContent.includes('后台任务'), false);
    assert.equal(refs.timeline.querySelector('.rc-live-tasks-panel'), null);
    assert.equal(refs.timeline.textContent.includes('后台运行中'), false);

    // Also verify sidebar + hasBackgroundTasks reject stale runningSubagents if child in conversations is already IDLE
    const staleParent = {
      id: pid,
      title: 'Parent Session',
      status: 'IDLE',
      turnActive: false,
      backgroundRunning: false,
      waitingSteps: [],
      runningSubagents: [{ id: subId, title: 'Worker Subagent', status: 'RUNNING', stepCount: 5 }],
    };
    const listWithIdleChild = [staleParent, nextList.find((c) => c.id === subId)];
    assert.equal(hasBackgroundTasks(staleParent, null, listWithIdleChild), false);
    const listEl = dom.window.document.getElementById('list');
    renderSidebarListView({
      state: { ...state, conversations: listWithIdleChild },
      refs: { sidebarList: listEl },
      resolvedLayoutMode: 'mobile',
      onSelectConversation: () => {},
    });
    assert.equal(listEl.textContent.includes('1 后台'), false);
  } finally {
    dom.window.close();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('mergeSummariesDelta cleans stale runningSubagents when parent backgroundRunning flips true -> false or explicit [] arrives', () => {
  const pid = 'cccccccc-1111-4111-8111-111111111111';
  const subId = 'dddddddd-2222-4222-8222-222222222222';
  const prevHiddenSubList = [
    {
      id: pid,
      title: 'Hidden Child Parent',
      status: 'IDLE',
      turnActive: false,
      backgroundRunning: true,
      waitingSteps: [],
      runningSubagents: [{ id: subId, title: 'Hidden Worker', status: 'RUNNING', stepCount: 3 }],
    },
  ];

  // Case A: includeSubagents=false (child not in top-level list), legacy delta omits runningSubagents, parent flips backgroundRunning true -> false
  const afterFlip = mergeSummariesDelta(prevHiddenSubList, {
    changed: [{ id: pid, status: 'IDLE', turnActive: false, backgroundRunning: false }],
    byParent: { [pid]: [subId] },
  });
  const parentAfterFlip = afterFlip.find((c) => c.id === pid);
  assert.deepEqual(parentAfterFlip.runningSubagents, []);
  assert.equal(hasBackgroundTasks(parentAfterFlip, null, afterFlip), false);

  // Case B: explicit runningSubagents: [] from host tap clears immediately even if child is absent or stale
  const afterExplicitEmpty = mergeSummariesDelta(prevHiddenSubList, {
    changed: [{ id: pid, status: 'IDLE', turnActive: false, backgroundRunning: false, runningSubagents: [] }],
    byParent: { [pid]: [subId] },
  });
  const parentAfterExplicit = afterExplicitEmpty.find((c) => c.id === pid);
  assert.deepEqual(parentAfterExplicit.runningSubagents, []);
  assert.equal(hasBackgroundTasks(parentAfterExplicit, null, afterExplicitEmpty), false);

  // Case C: delta without byParent still prunes subagents whose status became IDLE
  const prevWithChild = [
    ...prevHiddenSubList,
    { id: subId, parentConversationId: pid, title: 'Hidden Worker', status: 'RUNNING', stepCount: 3, waitingSteps: [] },
  ];
  const afterNoByParent = mergeSummariesDelta(prevWithChild, {
    changed: [{ id: subId, parentConversationId: pid, status: 'IDLE', backgroundRunning: false, stepCount: 6 }],
  });
  assert.deepEqual(afterNoByParent.find((c) => c.id === pid).runningSubagents, []);
});

test('renderLiveExecutionPanel shows running subagent title instead of stale completed parent update_focus when parent is idle', () => {
  const dom = new JSDOM('<!doctype html><html><body><h1 id="t"></h1><div id="s"></div><div id="tl"></div></body></html>');
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;

  try {
    const cid = 'eeeeeeee-1111-4111-8111-111111111111';
    const subId = 'ffffffff-2222-4222-8222-222222222222';
    const state = {
      selectedId: cid,
      conversations: [
        {
          id: cid,
          title: 'Deploy Main Chat',
          status: 'IDLE',
          turnActive: false,
          backgroundRunning: true,
          waitingSteps: [],
          runningSubagents: [{ id: subId, title: 'Verify Android OTA Rollout', status: 'RUNNING', stepCount: 4 }],
        },
      ],
      snapshots: new Map([
        [
          cid,
          {
            cascadeId: cid,
            source: 'cdp',
            status: 'IDLE',
            turnActive: false,
            backgroundRunning: true,
            waitingSteps: [],
            streamingText: '',
            steps: [
              {
                idx: 10,
                type: 'TOOL_CALL',
                status: 'DONE',
                toolCalls: [{ id: 'tc-foc', name: 'update_focus', args: JSON.stringify({ focus: 'Deploying previous step' }) }],
              },
              { idx: 11, type: 'PLANNER_RESPONSE', status: 'DONE', text: 'Parent turn finished.', toolCalls: [] },
            ],
          },
        ],
      ]),
      streams: new Map(),
      identity: { role: 'steer' },
      hostAttached: true,
      wsStatus: 'connected',
    };
    const refs = {
      detailTitle: dom.window.document.getElementById('t'),
      detailSub: dom.window.document.getElementById('s'),
      timeline: dom.window.document.getElementById('tl'),
    };
    renderDetailTimeline({ state, refs, onSelectConversation: () => {} });
    const panel = refs.timeline.querySelector('.rc-live-tasks-panel');
    assert.ok(panel, 'expected live tasks panel for background subagent');
    assert.equal(panel.querySelector('.rc-live-tasks-headline')?.textContent, '后台运行中 · 1 个任务');
    assert.equal(panel.querySelector('.rc-live-tasks-sub')?.textContent, 'Verify Android OTA Rollout');
    assert.equal(panel.querySelector('.rc-live-focus-row'), null, 'stale parent focus row should not render when parent is idle');
  } finally {
    dom.window.close();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('computeSummarySig changes when runningSubagents transitions from [sub] to []', () => {
  const base = {
    id: '11111111-1111-4111-8111-111111111111',
    status: 'IDLE',
    turnActive: false,
    backgroundRunning: false,
    stepCount: 10,
    lastModifiedTime: '2026-12-08T00:00:00Z',
    title: 'Parent',
    parentConversationId: '',
    projectId: 'proj-1',
    projectName: 'agy-studio',
    pinned: false,
    archived: false,
    waitingSteps: [],
  };
  const withSub = {
    ...base,
    runningSubagents: [{ id: '22222222-2222-4222-8222-222222222222', title: 'Sub', status: 'RUNNING', stepCount: 3 }],
  };
  const emptySub = { ...base, runningSubagents: [] };
  assert.notEqual(computeSummarySig(withSub), computeSummarySig(emptySub));
});

test('summaries delta and scheduleSelectedSnapshotRefresh skip renderDetailTimeline/fetchSnapshot in codex mode', () => {
  const cid = '99999999-1111-4111-8111-111111111111';
  const state = {
    selectedId: cid,
    snapshots: new Map(),
    streams: new Map(),
    conversations: [{ id: cid, title: 'AGY Chat', status: 'RUNNING', backgroundRunning: true, waitingSteps: [] }],
    identity: { role: 'steer' },
    hostAttached: true,
    wsStatus: 'connected',
  };
  let engine = 'codex';
  let renderDetailCalls = 0;
  let scheduledTimers = 0;
  const origSetTimeout = globalThis.setTimeout;
  const noop = () => {};
  const ctl = createTapSessionController({
    state,
    getActiveEngine: () => engine,
    alertManager: { observeConversations: noop, markRead: noop, isEnabled: () => false, isIncludeProjectEnabled: () => false },
    mobileHistory: { bind: noop, enterDetail: noop },
    getWorkspaceRefs: () => null,
    getResolvedLayoutMode: () => 'mobile',
    ensureGlobalUiListeners: noop,
    updateGlobalPreset: noop,
    setActionNotice: noop,
    resetCancelConfirm: noop,
    refreshModels: noop,
    refreshDecisionInbox: noop,
    renderWorkspace: noop,
    renderTopStatus: noop,
    renderStudioPanels: noop,
    renderFilterChips: noop,
    renderSidebarProjectsBar: noop,
    renderSidebarList: noop,
    renderDetailTimeline: () => {
      renderDetailCalls += 1;
    },
    renderDecisionInbox: noop,
    renderMoreMenu: noop,
    syncComposerControls: noop,
  });

  globalThis.setTimeout = (...args) => {
    if (args[1] === 450) scheduledTimers += 1;
    return origSetTimeout(...args);
  };
  try {
    ctl.handleTapDelta({
      kind: 'summaries',
      data: { changed: [{ id: cid, status: 'IDLE', backgroundRunning: false }], byParent: {} },
    });
    ctl.scheduleSelectedSnapshotRefresh();
    assert.equal(renderDetailCalls, 0);
    assert.equal(scheduledTimers, 0);

    engine = 'agy';
    ctl.handleTapDelta({
      kind: 'summaries',
      data: { changed: [{ id: cid, status: 'IDLE', backgroundRunning: false }], byParent: {} },
    });
    assert.equal(renderDetailCalls, 1);
    assert.equal(scheduledTimers, 1);
  } finally {
    globalThis.setTimeout = origSetTimeout;
    ctl.dispose();
  }
});

test('stream stepCount compares against snap.totalSteps (no snapshot storm on >40-step chats) and trusted-proxy allows dual-IP ECDSA hello', async () => {
  const { createTapSessionController } = await import('../remote/pwa/src/tap-session.mjs');

  const cid = '33333333-3333-4333-8333-333333333333';
  const noop = () => {};
  let scheduledTimers = 0;
  let renderDetailCalls = 0;
  const origSetTimeout = globalThis.setTimeout;
  const state = {
    selectedId: cid,
    mobileView: 'detail',
    conversations: [{ id: cid, status: 'RUNNING', turnActive: true, stepCount: 794, waitingSteps: [] }],
    snapshots: new Map([
      [cid, { cascadeId: cid, status: 'RUNNING', turnActive: true, totalSteps: 794, steps: Array.from({ length: 40 }, (_, i) => ({ idx: 754 + i, type: 'TOOL_CALL', status: 'DONE' })) }],
    ]),
    streams: new Map(),
    queuedMessagesByCid: new Map(),
    projects: [],
    collapsedProjects: new Set(),
  };
  const ctl = createTapSessionController({
    state,
    getActiveEngine: () => 'agy',
    alertManager: { observeConversations: noop, markRead: noop, isEnabled: () => false, isIncludeProjectEnabled: () => false },
    mobileHistory: { bind: noop, enterDetail: noop },
    getWorkspaceRefs: () => null,
    getResolvedLayoutMode: () => 'mobile',
    ensureGlobalUiListeners: noop,
    updateGlobalPreset: noop,
    setActionNotice: noop,
    resetCancelConfirm: noop,
    refreshModels: noop,
    refreshDecisionInbox: noop,
    renderWorkspace: noop,
    renderTopStatus: noop,
    renderStudioPanels: noop,
    renderFilterChips: noop,
    renderSidebarProjectsBar: noop,
    renderSidebarList: noop,
    renderDetailTimeline: () => { renderDetailCalls += 1; },
    renderDecisionInbox: noop,
    renderMoreMenu: noop,
    syncComposerControls: noop,
  });

  globalThis.setTimeout = (...args) => {
    if (args[1] === 450) scheduledTimers += 1;
    return origSetTimeout(...args);
  };
  try {
    // Same stepCount (794) as totalSteps must NOT trigger snapshot refresh even though steps.length is only 40
    ctl.handleTapDelta({
      kind: 'stream',
      data: { cascadeId: cid, stepIdx: 793, offset: 0, chunk: 'hello', status: 'RUNNING', stepCount: 794 },
    });
    assert.equal(scheduledTimers, 0, 'must not trigger snapshot storm when stepCount === totalSteps');
    assert.equal(renderDetailCalls, 1);

    // Same summaries heartbeat with no status/stepCount change must NOT re-render or refetch
    ctl.handleTapDelta({
      kind: 'summaries',
      data: { changed: [{ id: cid, status: 'RUNNING', turnActive: true, stepCount: 794, waitingSteps: [] }], byParent: {} },
    });
    assert.equal(scheduledTimers, 0);
    assert.equal(renderDetailCalls, 1);

    // Genuine stepCount advance (795 > 794) MUST trigger snapshot refresh
    ctl.handleTapDelta({
      kind: 'stream',
      data: { cascadeId: cid, stepIdx: 794, offset: 0, chunk: 'next', status: 'RUNNING', stepCount: 795 },
    });
    assert.equal(scheduledTimers, 1);
  } finally {
    globalThis.setTimeout = origSetTimeout;
    ctl.dispose();
  }

});

test('Mobile handoff behind a trusted proxy requires a fresh challenge on the new network', async () => {
  const { createAuthManager } = await import('../remote/gateway/auth.mjs');
  const { writePairing } = await import('../remote/gateway/config.mjs');
  const crypto = await import('node:crypto');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-auth-dual-ip-'));
  try {
    const auth = createAuthManager({ remoteDir: tmpDir });
    writePairing({ code: 'DUALIP01', expiresAt: Date.now() + 60_000, role: 'steer', gatewayFingerprint: '' }, { remoteDir: tmpDir });
    const kp = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const pair = await auth.completePairing(
      { code: 'DUALIP01', deviceName: 'Phone', turboAcknowledged: true, publicKeyJwk: await crypto.webcrypto.subtle.exportKey('jwk', kp.publicKey) },
      { clientKey: 'trusted-proxy:192.0.2.1' }
    );
    assert.equal(pair.ok, true);

    const signHello = async (nonce) => {
      const payload = `maga-remote/1:hello:${nonce}:${pair.deviceId}:0:`;
      const sig = await crypto.webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, new TextEncoder().encode(payload));
      return { type: 'hello', protocol: 'maga-remote/1', deviceId: pair.deviceId, nonce, signature: Buffer.from(sig).toString('base64url'), lastSeq: 0, lastEpoch: '' };
    };

    const chProxy = auth.issueChallenge('trusted-proxy:192.0.2.1');
    const okDual = auth.verifyHello(await signHello(chProxy.nonce), { clientKey: 'trusted-proxy:198.51.100.2' });
    assert.equal(okDual.ok, false);
    assert.equal(okDual.error, 'invalid_or_expired_nonce');
    const retryKey = 'trusted-proxy:198.51.100.2';
    const retry = auth.issueChallenge(retryKey);
    assert.equal(auth.verifyHello(await signHello(retry.nonce), { clientKey: retryKey }).ok, true);

    const chDirect = auth.issueChallenge('direct:127.0.0.1');
    const badDirect = auth.verifyHello(await signHello(chDirect.nonce), { clientKey: 'direct:203.0.113.2' });
    assert.equal(badDirect.ok, false);
    assert.equal(badDirect.error, 'invalid_or_expired_nonce');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
