/**
 * AGY Studio Remote — Mobile & Desktop UX Regression Tests
 * Covers:
 * 1. Pinned conversations parity (Redux tap helpers, SQLite raw_summary protobuf, sidebar section & sorting)
 * 2. Expandable live execution panel, tool-call merging, humanized formatting & <details open> persistence
 * 3. History pagination button ("加载更早消息")
 * 4. Pairing validation (64-char proxy token rejection, URL extraction, 4 error messages + retryAfterSec)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..');

function encodeVarint(n) {
  const bytes = [];
  let v = n >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function encodeLen(fieldNum, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf]);
}

function encodeFieldVarint(fieldNum, val) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(val)]);
}

test('Pinned conversations: remote-tap-helpers & disk-fallback protobuf 15.12 decode', async () => {
  const helpers = await import(pathToFileURL(path.join(REPO, 'user/src/modules/remote-tap-helpers.mjs')).href);
  const diskMod = await import(pathToFileURL(path.join(REPO, 'core/daemon/remote/disk-fallback.mjs')).href);

  const pinnedRank = new Map([
    ['cid-pin-1', 0],
    ['cid-pin-2', 1],
  ]);
  const a = helpers.normalizeSummaryItem('cid-pin-2', { summary: 'Second', annotations: { pinned: true } }, pinnedRank);
  const b = helpers.normalizeSummaryItem('cid-pin-1', { summary: 'First', annotations: {} }, pinnedRank);
  const c = helpers.normalizeSummaryItem('cid-normal', { summary: 'Normal', annotations: {} }, pinnedRank);
  assert.equal(a.pinned, true);
  assert.equal(a.pinnedOrder, 1);
  assert.equal(b.pinned, true);
  assert.equal(b.pinnedOrder, 0);
  assert.equal(c.pinned, false);
  assert.notEqual(helpers.computeSummarySig({ ...c, pinned: false }), helpers.computeSummarySig({ ...c, pinned: true }));

  // Protobuf decode: field 15 (annotations) -> field 12 (pinned = 1)
  const pinnedBlob = encodeLen(15, Buffer.concat([encodeLen(1, 'Pinned Title'), encodeFieldVarint(12, 1)]));
  const unpinnedBlob = encodeLen(15, encodeLen(1, 'Normal Title'));
  assert.equal(diskMod.decodePinnedFromRawSummary(pinnedBlob), true);
  assert.equal(diskMod.decodePinnedFromRawSummary(unpinnedBlob), false);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-pin-'));
  try {
    const db = new DatabaseSync(path.join(tmpRoot, 'conversation_summaries.db'));
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT, preview TEXT, step_count INTEGER,
      last_modified_time TEXT, status TEXT, project_id TEXT,
      agent_name TEXT, parent_conversation_id TEXT,
      not_fully_idle INTEGER, killed INTEGER, raw_summary BLOB
    );`);
    const cid1 = '11111111-1111-4111-8111-111111111111';
    const cid2 = '22222222-2222-4222-8222-222222222222';
    const ins = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    ins.run(cid1, 'Pinned Chat', '', 10, '2026-12-03T01:00:00Z', 'IDLE', 'proj-1', '', '', 0, 0, pinnedBlob);
    ins.run(cid2, 'Recent Chat', '', 5, '2026-12-03T02:00:00Z', 'IDLE', 'proj-1', '', '', 0, 0, unpinnedBlob);
    db.close();

    const listRes = diskMod.readConversationListFromDisk({ antigravityDir: tmpRoot });
    const byId = new Map(listRes.conversations.map((x) => [x.id, x]));
    assert.equal(byId.get(cid1)?.pinned, true);
    assert.equal(byId.get(cid2)?.pinned, false);

    const pinSet = diskMod.readPinnedConversationSetFromDisk({ antigravityDir: tmpRoot });
    assert.equal(pinSet.has(cid1), true);
    assert.equal(pinSet.has(cid2), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Sidebar view renders collapsible Pinned Conversations section and deduplicates regular list', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="list"></div></body></html>');
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    const sidebarMod = await import(pathToFileURL(path.join(REPO, 'remote/pwa/src/sidebar-view.mjs')).href);
    const listEl = dom.window.document.getElementById('list');
    const state = {
      selectedId: '11111111-1111-4111-8111-111111111111',
      filter: 'all',
      searchQuery: '',
      includeSubagents: false,
      selectedProjectId: '',
      sidebarGroupBy: 'recent',
      pinnedCollapsed: false,
      mobileTab: 'chats',
      studioOverview: {
        projects: [{ id: 'p-alpha', name: 'alpha-portal' }],
        worktreeByCid: {},
      },
      conversations: [
        {
          id: '22222222-2222-4222-8222-222222222222',
          title: 'Newest Normal',
          status: 'IDLE',
          stepCount: 8,
          lastModifiedTime: '2026-12-03T06:00:00Z',
          projectId: 'p-alpha',
          pinned: false,
          waitingSteps: [],
        },
        {
          id: '11111111-1111-4111-8111-111111111111',
          title: '核心模块重构',
          status: 'RUNNING',
          stepCount: 1625,
          lastModifiedTime: '2026-12-03T05:00:00Z',
          projectId: 'p-alpha',
          pinned: true,
          pinnedOrder: 0,
          waitingSteps: [],
        },
      ],
    };
    sidebarMod.renderSidebarListView({
      state,
      refs: { sidebarList: listEl },
      resolvedLayoutMode: 'mobile',
      onSelectConversation: () => {},
    });
    const pinnedSec = listEl.querySelector('.rc-pinned-section');
    assert.ok(pinnedSec, 'expected .rc-pinned-section');
    assert.match(pinnedSec.textContent, /置顶对话/);
    assert.match(pinnedSec.textContent, /核心模块重构/);
    assert.match(pinnedSec.textContent, /alpha-portal/);
    const allRows = listEl.querySelectorAll('.rc-convo-item');
    assert.equal(allRows.length, 2, 'pinned item must not be duplicated in regular list');
  } finally {
    globalThis.document = prevDoc;
  }
});

test('Timeline view merges tool calls, renders expandable live tasks panel, preserves open state & pagination', async () => {
  const dom = new JSDOM('<!doctype html><html><body><h2 id="t"></h2><div id="s"></div><div id="tl"></div></body></html>');
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    const tlMod = await import(pathToFileURL(path.join(REPO, 'remote/pwa/src/timeline-view.mjs')).href);
    const cid = '77441326-0fde-4a23-a9ce-53577acbbcff';
    const refs = {
      detailTitle: dom.window.document.getElementById('t'),
      detailSub: dom.window.document.getElementById('s'),
      timeline: dom.window.document.getElementById('tl'),
    };
    const snap = {
      cascadeId: cid,
      source: 'cdp',
      status: 'RUNNING',
      hasMore: true,
      nextBeforeIdx: 1420,
      waitingSteps: [],
      streamingText: '',
      steps: [
        {
          idx: 1590,
          type: 'TOOL_CALL',
          status: 'RUNNING',
          createdAt: '2026-12-03T05:50:00Z',
          text: '',
          toolCalls: [
            {
              id: 'tc-watch',
              name: 'run_command',
              args: JSON.stringify({ CommandLine: 'python watch.py --wait', IsDaemon: true, toolSummary: 'Watch daemon' }),
              output: 'watching...',
            },
          ],
        },
        {
          idx: 1620,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          text: '',
          toolCalls: [
            { id: 'tc-rev', name: 'run_command', args: JSON.stringify({ CommandLine: 'python review.py', toolSummary: 'Run R2 review' }) },
            { id: 'tc-foc', name: 'update_focus', args: JSON.stringify({ focus: '"Waiting for R2 review"' }) },
            {
              id: 'tc-stp',
              name: 'update_steps',
              args: JSON.stringify({
                steps: [
                  { title: 'Collect results', status: 'done' },
                  { title: 'Run R2 review', status: 'in_progress' },
                ],
              }),
            },
          ],
        },
        {
          idx: 1621,
          type: 'TOOL_CALL',
          status: 'RUNNING',
          createdAt: '2026-12-03T06:11:00Z',
          text: '',
          toolCalls: [{ id: 'tc-rev', name: 'run_command', args: '', output: 'running review...' }],
        },
        {
          idx: 1622,
          type: 'TOOL_CALL',
          status: 'DONE',
          text: '',
          toolCalls: [{ id: 'tc-foc', name: 'update_focus', args: JSON.stringify({ focus: 'Waiting for R2 review' }) }],
        },
      ],
    };
    const state = {
      selectedId: cid,
      identity: { role: 'observe' },
      wsStatus: 'connected',
      hostAttached: true,
      conversations: [
        {
          id: cid,
          title: '核心模块重构',
          status: 'RUNNING',
          stepCount: 1625,
          runningSubagents: [{ id: 'sub-1111-4111-8111-111111111111', title: 'R2 Reviewer', status: 'RUNNING', stepCount: 12 }],
        },
      ],
      snapshots: new Map([[cid, snap]]),
      streams: new Map(),
      studioOverview: { studioPrefs: { hideThinkingProse: true } },
    };

    let olderCalledWith = null;
    const render = () =>
      tlMod.renderDetailTimeline({
        state,
        refs,
        onSelectConversation: () => {},
        onLoadOlder: (c, idx) => {
          olderCalledWith = { c, idx };
        },
      });

    render();

    // 1. Pagination button rendered
    const olderBtn = refs.timeline.querySelector('.rc-load-older-btn');
    assert.ok(olderBtn, 'expected load older button');
    olderBtn.click();
    assert.deepEqual(olderCalledWith, { c: cid, idx: 1420 });

    // 2. Live tasks panel shows 3 active tasks (2 running commands + 1 running subagent) + focus + checklist
    const livePanel = refs.timeline.querySelector('.rc-live-tasks-panel');
    assert.ok(livePanel, 'expected expandable live tasks panel');
    assert.match(livePanel.textContent, /正在执行 3 个任务/);
    assert.match(livePanel.textContent, /Waiting for R2 review/);
    assert.match(livePanel.textContent, /Watch daemon/);
    assert.match(livePanel.textContent, /Run R2 review/);
    assert.match(livePanel.textContent, /R2 Reviewer/);
    assert.match(livePanel.textContent, /执行进度清单/);

    // 3. Deduplicated tool rows in activity group (tc-rev merged, not duplicated!)
    const toolRows = refs.timeline.querySelectorAll('.rc-activity-group .rc-tool-row');
    assert.equal(toolRows.length, 4, 'expected 4 deduplicated tool rows (tc-watch, tc-rev, tc-foc, tc-stp)');

    // 4. Expanding <details> persists across re-render!
    livePanel.open = true;
    livePanel.dispatchEvent(new dom.window.Event('toggle'));
    render();
    const livePanelAfter = refs.timeline.querySelector('.rc-live-tasks-panel');
    assert.equal(livePanelAfter.open, true, 'live tasks panel must stay open across live timeline re-renders');
  } finally {
    globalThis.document = prevDoc;
  }
});

test('Pairing view validation: 64-char proxy token detection, URL extraction & structured error messages', async () => {
  const pairMod = await import(pathToFileURL(path.join(REPO, 'remote/pwa/src/pair-view.mjs')).href);

  assert.equal(pairMod.normalizePairingCodeInput('  aabbccdd11223344  '), 'AABBCCDD11223344');
  assert.equal(pairMod.normalizePairingCodeInput('https://agy.example.com/?code=abcd1234ef567890'), 'ABCD1234EF567890');

  const proxyCheck = pairMod.classifyPairingCodeInput('a'.repeat(64));
  assert.equal(proxyCheck.kind, 'proxy_token');
  assert.match(proxyCheck.error, /64 位反代代理密钥/);

  assert.match(pairMod.formatPairingError({ code: 'no_active_pairing' }), /没有有效配对码/);
  assert.match(pairMod.formatPairingError({ code: 'pairing_expired' }), /已过期/);
  assert.match(pairMod.formatPairingError({ code: 'invalid_pairing_code' }), /不正确/);
  assert.match(pairMod.formatPairingError({ code: 'rate_limited', retryAfterSec: 42 }), /42 秒/);
});

test('Per-conversation TURBO confirmation & settings menu (list style + new-chat TURBO default); project tree mirrors desktop order', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="list"></div><div id="menu"></div></body></html>', { url: 'http://127.0.0.1/' });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  try {
    const mobEnh = await import(pathToFileURL(path.join(REPO, 'remote/pwa/src/mobile-enhancements.mjs')).href);
    const studioPanelMod = await import(pathToFileURL(path.join(REPO, 'remote/pwa/src/studio-panel.mjs')).href);
    const sidebarMod = await import(pathToFileURL(path.join(REPO, 'remote/pwa/src/sidebar-view.mjs')).href);

    const idA = { deviceId: 'dev-a', gatewayFingerprint: 'fp-1' };
    const idB = { deviceId: 'dev-b', gatewayFingerprint: 'fp-1' };
    const cid1 = '11111111-1111-4111-8111-111111111111';
    const cid2 = '22222222-2222-4222-8222-222222222222';

    // 1. Per-conversation TURBO confirmation follows cascadeId independently
    assert.equal(mobEnh.loadTurboConfirmedCids(idA).has(cid1), false);
    mobEnh.saveTurboConfirmedCid(idA, cid1, true);
    assert.equal(mobEnh.loadTurboConfirmedCids(idA).has(cid1), true);
    assert.equal(mobEnh.loadTurboConfirmedCids(idA).has(cid2), false, 'cid2 must remain unconfirmed');
    assert.equal(mobEnh.loadTurboConfirmedCids(idB).has(cid1), false, 'TURBO cids must be scoped to deviceId');
    mobEnh.saveTurboConfirmedCid(idA, cid2, true);
    mobEnh.saveTurboConfirmedCid(idA, cid1, false);
    assert.equal(mobEnh.loadTurboConfirmedCids(idA).has(cid1), false);
    assert.equal(mobEnh.loadTurboConfirmedCids(idA).has(cid2), true);
    mobEnh.saveTurboConfirmedCid(null, '', false);
    assert.equal(mobEnh.loadTurboConfirmedCids(idA).size, 0, 'unpair must clear all TURBO cids');

    // 2. New-chat default TURBO setting defaults false, persists per device, clears on unpair
    assert.equal(mobEnh.loadNewChatTurboDefault(idA), false);
    mobEnh.saveNewChatTurboDefault(idA, true);
    assert.equal(mobEnh.loadNewChatTurboDefault(idA), true);
    assert.equal(mobEnh.loadNewChatTurboDefault(idB), false);
    mobEnh.saveNewChatTurboDefault(null, false);
    assert.equal(mobEnh.loadNewChatTurboDefault(idA), false);

    // 3. Settings menu uses categorized multi-level directory for list style & new-chat TURBO default
    const menuEl = dom.window.document.getElementById('menu');
    let toggledListStyle = 0;
    let toggledNewChatTurbo = 0;
    const menuOpts = {
      open: true,
      hostLine: 'CDP 在线',
      presetLabel: 'TURBO (3)',
      listStyleLabel: '列表风格: 按项目 (官方)',
      newChatTurboLabel: '新会话默认确认 TURBO: 关闭',
      layoutLabel: '视图: 自动',
      onToggleListStyle: () => {
        toggledListStyle += 1;
      },
      onToggleNewChatTurboDefault: () => {
        toggledNewChatTurbo += 1;
      },
    };
    studioPanelMod.renderMobileMoreMenu(menuEl, menuOpts);
    const appearanceDir = menuEl.querySelector('[data-more-section="appearance"]');
    const sessionDir = menuEl.querySelector('[data-more-section="session"]');
    assert.ok(appearanceDir, 'expected appearance directory in root more menu');
    assert.ok(sessionDir, 'expected session directory in root more menu');

    // Navigate into 显示与界面 submenu
    appearanceDir.click();
    const listBtn = Array.from(menuEl.querySelectorAll('.rc-more-item')).find(
      (b) => /列表风格/.test(b.textContent) && /按项目 \(官方\)/.test(b.textContent)
    );
    assert.ok(listBtn, 'expected list style setting in appearance submenu');
    assert.ok(listBtn.querySelector('.rc-more-val'), 'expected value pill on selector row');
    listBtn.click();
    assert.equal(toggledListStyle, 1);

    // Navigate back to root, then into 会话与安全 submenu
    const backBtn = menuEl.querySelector('.rc-more-back-btn');
    assert.ok(backBtn, 'expected back button in submenu');
    backBtn.click();
    const sessionDirAgain = menuEl.querySelector('[data-more-section="session"]');
    assert.ok(sessionDirAgain);
    sessionDirAgain.click();
    const turboBtn = Array.from(menuEl.querySelectorAll('.rc-more-item')).find((b) =>
      /新会话默认确认 TURBO/.test(b.textContent)
    );
    assert.ok(turboBtn, 'expected new-chat TURBO default setting in session submenu');
    assert.equal(turboBtn.querySelector('.rc-switch')?.getAttribute('data-checked'), 'false');
    turboBtn.click();
    assert.equal(toggledNewChatTurbo, 1);

    // 4. Project directory hierarchy preserves desktop project order including projects without non-pinned chats
    const listEl = dom.window.document.getElementById('list');
    sidebarMod.renderSidebarListView({
      state: {
        selectedId: '',
        filter: 'all',
        searchQuery: '',
        includeSubagents: false,
        selectedProjectId: '',
        sidebarGroupBy: 'project',
        pinnedCollapsed: false,
        collapsedProjects: new Set(),
        expandedProjectGroups: new Set(),
        mobileTab: 'chats',
        studioOverview: {
          projects: [
            { id: 'p-1', name: 'vault-app' },
            { id: 'p-2', name: 'ledger-cli' },
            { id: 'p-3', name: 'alpha-portal' },
          ],
          worktreeByCid: {},
        },
        conversations: [
          { id: cid1, title: '核心模块重构', status: 'RUNNING', stepCount: 100, projectId: 'p-3', pinned: true, waitingSteps: [] },
          { id: cid2, title: '主题界面优化', status: 'IDLE', stepCount: 20, projectId: 'p-1', pinned: false, waitingSteps: [] },
        ],
      },
      refs: { sidebarList: listEl },
      resolvedLayoutMode: 'mobile',
      onSelectConversation: () => {},
    });
    const projNames = Array.from(listEl.querySelectorAll('.rc-proj-group-name')).map((el) => el.textContent);
    assert.deepEqual(projNames, ['vault-app', 'ledger-cli', 'alpha-portal']);
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }
});

test('Stop button timing: background-only tasks do not mark foreground turn active', async () => {
  const tapHelpers = await import('../user/src/modules/remote-tap-helpers.mjs');
  const uiHelpers = await import('../remote/pwa/src/ui-helpers.mjs');

  const bgOnly = tapHelpers.normalizeSummaryItem('11111111-1111-4111-8111-111111111111', {
    summary: 'Bg daemon convo',
    status: 1,
    notFullyIdle: true,
    hasRunningSubagents: true,
    stepCount: 40,
  });
  assert.equal(bgOnly.status, 'IDLE');
  assert.equal(bgOnly.turnActive, false);
  assert.equal(bgOnly.backgroundRunning, true);
  assert.equal(uiHelpers.isConversationTurnActive(bgOnly), false);
  assert.equal(uiHelpers.hasBackgroundTasks(bgOnly), true);

  const activeTurn = tapHelpers.normalizeSummaryItem('22222222-2222-4222-8222-222222222222', {
    summary: 'Foreground processing convo',
    status: 2,
    notFullyIdle: true,
    stepCount: 41,
  });
  assert.equal(activeTurn.status, 'RUNNING');
  assert.equal(activeTurn.turnActive, true);
  assert.equal(uiHelpers.isConversationTurnActive(activeTurn), true);

  // Legacy un-restarted tap fallback: status=RUNNING without turnActive, last step is DONE final assistant response
  const legacyBgConvo = { id: '33333333-3333-4333-8333-333333333333', status: 'RUNNING', waitingSteps: [] };
  const legacyBgSnap = {
    status: 'RUNNING',
    streamingText: '',
    waitingSteps: [],
    steps: [
      { idx: 1, type: 'TOOL_CALL', status: 'RUNNING', toolCalls: [{ id: 't1', name: 'run_command' }] },
      { idx: 2, type: 'PLANNER_RESPONSE', status: 'DONE', text: '后台服务已启动。', toolCalls: [] },
    ],
  };
  assert.equal(uiHelpers.isConversationTurnActive(legacyBgConvo, legacyBgSnap, null), false);
  assert.equal(
    uiHelpers.isConversationTurnActive(legacyBgConvo, legacyBgSnap, { status: 'RUNNING', text: 'hi' }),
    true
  );
});

test('Review Gate banner matches Desktop title, Chinese reason, 2-way Opus/Codex options & zero Opus substitution', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="opus" class="rc-hidden"></div></body></html>', {
    url: 'https://remote.example.test/',
  });
  const [prevWin, prevDoc] = [globalThis.window, globalThis.document];
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  try {
    const sp = await import('../remote/pwa/src/studio-panel.mjs');
    const host = dom.window.document.getElementById('opus');
    const picked = [];
    const prop = { id: 'prop-1', kind: 'risk', reason: 'Substantial workspace diff (5 files, 200 lines)' };
    const run = (model, claude5h, kind = 'risk') => {
      picked.length = 0;
      sp.renderOpusGateBanner(host, {
        opusGate: { enabled: true, proposal: { ...prop, kind } },
        canWrite: true, online: true,
        studioPrefs: { opusGateMode: 'semi', opusGateModel: model, opusGateMinQuota5hPct: 20, opusGateMinQuotaWeeklyPct: 15 },
        quota: { claude: { fiveHourRemainingPct: claude5h, weeklyRemainingPct: 50 } },
        onReview: (_p, m) => picked.push(m), onDismiss: () => {},
      });
    };

    run('opus', 80, 'risk'); // 1. Default Opus High with Codex alternate
    assert.equal(host.classList.contains('rc-hidden'), false);
    assert.match(host.textContent, /✦ 高风险变更/);
    assert.match(host.textContent, /工作区较大改动 · 5 个文件，约 200 行/);
    assert.match(host.querySelector('.rc-opus-review-btn').textContent, /发起 Opus High 审查/);
    assert.match(host.querySelector('.rc-opus-alt-btn').textContent, /改用 Codex/);
    host.querySelector('.rc-opus-review-btn').click(); host.querySelector('.rc-opus-alt-btn').click();
    assert.deepEqual(picked, ['opus', 'codex']);

    run('opus', 10, 'stop'); // 2. Low Claude quota shows breaker warning WITHOUT auto-substitution
    assert.match(host.textContent, /✦ 收尾终审/);
    assert.match(host.textContent, /Claude 配额低于熔断水位，已暂停自动拉起（仍可手动发起）/);
    assert.equal(host.querySelector('.rc-pill')?.getAttribute('data-tone'), 'danger');
    assert.match(host.querySelector('.rc-opus-review-btn').textContent, /发起 Opus High 审查/);
    assert.match(host.querySelector('.rc-opus-alt-btn').textContent, /改用 Codex/);
    host.querySelector('.rc-opus-review-btn').click(); host.querySelector('.rc-opus-alt-btn').click();
    assert.deepEqual(picked, ['opus', 'codex']);

    run('codex', 5, 'risk'); // 3. Codex primary bypasses Claude floor; legacy 'carbon' maps to 'opus'
    assert.equal(host.querySelector('.rc-pill')?.getAttribute('data-tone'), 'info');
    assert.match(host.querySelector('.rc-opus-review-btn').textContent, /发起 Codex 审查/);
    assert.match(host.querySelector('.rc-opus-alt-btn').textContent, /改用 Opus High/);
    host.querySelector('.rc-opus-review-btn').click(); host.querySelector('.rc-opus-alt-btn').click();
    assert.deepEqual(picked, ['codex', 'opus']);
    run('carbon', 80, 'risk');
    assert.match(host.querySelector('.rc-opus-review-btn').textContent, /发起 Opus High 审查/);
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }
});

test('Step Plan {} empty args falls back to planner args & timeline preserves scrollTop', async () => {
  const dom = new JSDOM('<!doctype html><html><body><h2 id="t"></h2><div id="sub"></div><div id="tl"></div></body></html>', {
    url: 'https://remote.example.test/',
  });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  try {
    const composerMod = await import('../remote/pwa/src/composer-bar.mjs');
    const tlMod = await import('../remote/pwa/src/timeline-view.mjs');

    // Empty "{}" on TOOL_CALL falls back to PLANNER_RESPONSE args
    const plan = composerMod.extractLatestStepPlan([
      {
        idx: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        toolCalls: [
          {
            id: 'call-plan-1',
            name: 'update_steps',
            args: JSON.stringify({ steps: [{ title: 'Step A', status: 'in_progress' }, { title: 'Step B', status: 'pending' }] }),
          },
        ],
      },
      {
        idx: 2,
        type: 'TOOL_CALL',
        status: 'DONE',
        toolCalls: [{ id: 'call-plan-1', name: 'update_steps', args: '{}' }],
      },
    ]);
    assert.ok(plan);
    assert.equal(plan.total, 2);
    assert.equal(plan.activeTitle, 'Step A');

    // Timeline scroll preservation when reading history (!wasNearBottom)
    const tl = dom.window.document.getElementById('tl');
    Object.defineProperty(tl, 'scrollHeight', { value: 2000, configurable: true });
    Object.defineProperty(tl, 'clientHeight', { value: 600, configurable: true });
    const cid = '44444444-4444-4444-8444-444444444444';
    const refs = { detailTitle: dom.window.document.getElementById('t'), detailSub: dom.window.document.getElementById('sub'), timeline: tl };
    const state = {
      selectedId: cid,
      identity: { role: 'observe' },
      wsStatus: 'connected',
      hostAttached: true,
      conversations: [{ id: cid, title: 'Scroll Test', status: 'IDLE', stepCount: 2 }],
      snapshots: new Map([[cid, { cascadeId: cid, status: 'IDLE', steps: [{ idx: 0, type: 'USER_INPUT', status: 'DONE', text: 'hi' }] }]]),
      streams: new Map(),
      studioOverview: null,
    };
    tlMod.renderDetailTimeline({ state, refs, onSelectConversation: () => {} });
    assert.equal(tl.scrollTop, 2000);
    // Simulate user scrolling up into history
    tl.scrollTop = 450;
    tlMod.renderDetailTimeline({ state, refs, onSelectConversation: () => {} });
    assert.equal(tl.scrollTop, 450);
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }
});

test('Docked Step Plan Bar extracts update_steps and expands/collapses cleanly', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="plan" class="rc-step-plan-bar rc-hidden"></div></body></html>', {
    url: 'https://remote.example.test/',
  });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  try {
    const composerMod = await import('../remote/pwa/src/composer-bar.mjs');
    const plan = composerMod.extractLatestStepPlan([
      {
        idx: 10,
        type: 'TOOL_CALL',
        status: 'DONE',
        toolCalls: [
          {
            id: 'c1',
            name: 'update_steps',
            args: JSON.stringify({
              steps: [
                { title: 'Inspect API', status: 'done' },
                { title: 'Implement UI', status: 'in_progress' },
                { title: 'Run tests', status: 'pending' },
              ],
            }),
          },
        ],
      },
    ]);
    assert.ok(plan);
    assert.equal(plan.done, 1);
    assert.equal(plan.inProgress, 1);
    assert.equal(plan.total, 3);
    assert.equal(plan.activeTitle, 'Implement UI');

    const host = dom.window.document.getElementById('plan');
    let expanded = false;
    const render = () =>
      composerMod.renderStepPlanBar(host, {
        plan,
        expanded,
        onToggle: (next) => {
          expanded = next;
          render();
        },
      });
    render();
    assert.equal(host.classList.contains('rc-hidden'), false);
    assert.match(host.textContent, /步骤计划/);
    assert.match(host.textContent, /Implement UI/);
    assert.match(host.textContent, /1\/3/);
    assert.equal(host.querySelectorAll('.rc-step-plan-item').length, 0);

    host.querySelector('.rc-step-plan-head').click();
    assert.equal(expanded, true);
    assert.equal(host.querySelectorAll('.rc-step-plan-item').length, 3);
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }
});

test('Conversation Action Bar & Sheet supports pin, rename, copy ID, and 2-step archive', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="list"></div><div id="sheet" class="rc-hidden"></div></body></html>', {
    url: 'https://remote.example.test/',
  });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  try {
    const sidebarMod = await import('../remote/pwa/src/sidebar-view.mjs');
    const actionsMod = await import('../remote/pwa/src/convo-actions.mjs');
    const cid = 'aaaaaaaa-1111-4111-8111-111111111111';
    const state = {
      selectedId: cid,
      filter: 'all',
      searchQuery: '',
      includeSubagents: false,
      selectedProjectId: '',
      sidebarGroupBy: 'flat',
      pinnedCollapsed: false,
      collapsedProjects: new Set(),
      expandedProjectGroups: new Set(),
      mobileTab: 'chats',
      hostAttached: true,
      wsStatus: 'connected',
      conversations: [{ id: cid, title: '原对话标题', status: 'IDLE', stepCount: 5, pinned: false, waitingSteps: [] }],
      snapshots: new Map(),
      studioOverview: null,
    };

    const mutated = [];
    let copiedId = '';
    const sheetCtrl = actionsMod.createConvoActionSheetController({
      state,
      getRefs: () => ({ convoActionModal: dom.window.document.getElementById('sheet') }),
      canSteer: () => true,
      handleAnnotateConvo: async (id, patch) => {
        mutated.push({ id, patch });
        return true;
      },
      handleCopyConvoId: (c) => {
        copiedId = c.id;
      },
      handleCopyConvoTranscript: () => {},
    });

    const listEl = dom.window.document.getElementById('list');
    sidebarMod.renderSidebarListView({
      state,
      refs: { sidebarList: listEl },
      resolvedLayoutMode: 'mobile',
      onSelectConversation: () => {},
      onOpenConvoActions: (c) => sheetCtrl.open(c),
    });

    const actBtn = listEl.querySelector('.rc-convo-act-btn');
    assert.ok(actBtn, 'expected row action button');
    actBtn.click();

    const sheetEl = dom.window.document.getElementById('sheet');
    assert.equal(sheetEl.classList.contains('rc-hidden'), false);
    assert.ok(sheetEl.querySelector('[data-act="pin"]'));
    assert.ok(sheetEl.querySelector('[data-act="rename"]'));
    assert.ok(sheetEl.querySelector('[data-act="copy-id"]'));
    assert.ok(sheetEl.querySelector('[data-act="copy-transcript"]'));
    assert.ok(sheetEl.querySelector('[data-act="archive"]'));

    // Copy ID
    sheetEl.querySelector('[data-act="copy-id"]').click();
    assert.equal(copiedId, cid);

    // Reopen & toggle pin
    sheetCtrl.open(cid);
    sheetEl.querySelector('[data-act="pin"]').click();
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(mutated[0], { id: cid, patch: { pinned: true } });

    // Reopen & 2-step archive confirm
    sheetCtrl.open(cid);
    sheetEl.querySelector('[data-act="archive"]').click();
    assert.equal(mutated.length, 1);
    assert.match(sheetEl.querySelector('[data-act="archive"]').textContent, /确认归档/);
    sheetEl.querySelector('[data-act="archive"]').click();
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(mutated[1], { id: cid, patch: { archived: true } });

    // Reopen & rename
    sheetCtrl.open(cid);
    sheetEl.querySelector('[data-act="rename"]').click();
    const input = sheetEl.querySelector('.rc-rename-input');
    assert.ok(input);
    input.value = '新对话标题';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    sheetEl.querySelector('.rc-rename-save').click();
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(mutated[2], { id: cid, patch: { title: '新对话标题' } });
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }
});

test('Desktop sidebar project & list-style sync resolves byProject, workspaceUris, and auto mode', async () => {
  const tapHelpers = await import('../user/src/modules/remote-tap-helpers.mjs');
  const sidebarMod = await import('../remote/pwa/src/sidebar-view.mjs');

  const cidA = 'aaaaaaaa-1111-4111-8111-111111111111';
  const cidB = 'bbbbbbbb-2222-4222-8222-222222222222';
  const lookup = tapHelpers.buildProjectLookupFromState({
    sidebarProjects: {
      projects: [
        { id: 'proj-alpha', name: 'alpha-portal', folderUris: ['file:///C:/work/alpha-portal'] },
        { id: 'proj-beta', name: 'agy-studio', folderUris: ['file:///C:/work/agy-studio'] },
      ],
    },
    trajectorySummaries: {
      indexes: {
        byProject: {
          'proj-alpha': [cidA],
        },
      },
    },
  });

  const itemA = tapHelpers.normalizeSummaryItem(cidA, { summary: 'A', status: 1 }, null, lookup);
  assert.equal(itemA.projectId, 'proj-alpha');
  assert.equal(itemA.projectName, 'alpha-portal');

  const itemB = tapHelpers.normalizeSummaryItem(
    cidB,
    { summary: 'B', status: 1, trajectoryMetadata: { workspaceUris: ['file:///c:/work/agy-studio/'] } },
    null,
    lookup
  );
  assert.equal(itemB.projectId, 'proj-beta');
  assert.equal(itemB.projectName, 'agy-studio');

  // Auto mode follows desktopSidebarListStyle ('flat' -> 'recent', 'project' -> 'project')
  assert.equal(
    sidebarMod.resolveEffectiveSidebarGroupBy({
      sidebarGroupBy: 'auto',
      studioOverview: { studioPrefs: { desktopSidebarListStyle: 'flat' } },
    }),
    'recent'
  );
  assert.equal(
    sidebarMod.resolveEffectiveSidebarGroupBy({
      sidebarGroupBy: 'auto',
      studioOverview: { studioPrefs: { desktopSidebarListStyle: 'project' } },
    }),
    'project'
  );
  assert.equal(
    sidebarMod.resolveEffectiveSidebarGroupBy({
      sidebarGroupBy: 'project',
      studioOverview: { studioPrefs: { desktopSidebarListStyle: 'flat' } },
    }),
    'project'
  );

  // Project resolution merges tapProjects + item.projectName
  const info = sidebarMod.resolveConversationProjectInfo(
    { tapProjects: lookup.projects, studioOverview: null },
    itemA
  );
  assert.equal(info.projectId, 'proj-alpha');
  assert.equal(info.name, 'alpha-portal');
});

test('Step plan lifecycle: new plan replaces old, new user turn hides completed plan, dismiss button renders', async () => {
  const composerMod = await import('../remote/pwa/src/composer-bar.mjs');

  const completedPlanSteps = [
    { idx: 1, type: 'USER_INPUT', text: '任务一' },
    {
      idx: 2,
      type: 'PLANNER_RESPONSE',
      toolCalls: [
        {
          id: 'tc-1',
          name: 'update_steps',
          args: JSON.stringify({
            steps: [
              { title: '检查代码', status: 'done' },
              { title: '运行测试', status: 'done' },
            ],
          }),
        },
      ],
    },
    { idx: 3, type: 'PLANNER_RESPONSE', text: '全部完成了' },
  ];

  // 1. Immediately after completion, completed plan is still inspectable with allDone = true
  const plan1 = composerMod.extractLatestStepPlan(completedPlanSteps);
  assert.ok(plan1);
  assert.equal(plan1.allDone, true);

  // 2. Once user sends a new turn without a new plan, old completed plan auto-hides
  const afterNewTurn = composerMod.extractLatestStepPlan([
    ...completedPlanSteps,
    { idx: 4, type: 'USER_INPUT', text: '顺便问个问题' },
  ]);
  assert.equal(afterNewTurn, null);

  // 3. When a newer plan appears, it replaces the old completed plan completely
  const plan2 = composerMod.extractLatestStepPlan([
    ...completedPlanSteps,
    { idx: 4, type: 'USER_INPUT', text: '开始任务二' },
    {
      idx: 5,
      type: 'PLANNER_RESPONSE',
      toolCalls: [
        {
          id: 'tc-2',
          name: 'update_steps',
          args: JSON.stringify({
            steps: [
              { title: '设计方案', status: 'in_progress' },
              { title: '实现功能', status: 'pending' },
            ],
          }),
        },
      ],
    },
  ]);
  assert.ok(plan2);
  assert.equal(plan2.allDone, false);
  assert.equal(plan2.items.length, 2);
  assert.equal(plan2.items[0].title, '设计方案');

  // 4. Dismiss button renders for completed plan
  const dom = new JSDOM('<!doctype html><html><body><div id="bar"></div></body></html>');
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    let dismissedPlan = null;
    const barEl = dom.window.document.getElementById('bar');
    composerMod.renderStepPlanBar(barEl, {
      plan: plan1,
      expanded: false,
      onDismiss: (p) => {
        dismissedPlan = p;
      },
    });
    const dismissBtn = barEl.querySelector('.rc-step-plan-dismiss');
    assert.ok(dismissBtn, 'expected dismiss button on completed step plan');
    dismissBtn.click();
    assert.equal(dismissedPlan?.signature, plan1.signature);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('Rich configurable notification format: session<=5+.., optional (project<=5+.), and detailed result', async () => {
  const mobEnh = await import('../remote/pwa/src/mobile-enhancements.mjs');
  const studioPanelMod = await import('../remote/pwa/src/studio-panel.mjs');

  // 1. With project enabled & both names exceeding 5 chars
  const withProj = mobEnh.formatAlertNotificationContent({
    kind: 'completed',
    conversation: { id: '11111111-1111-4111-8111-111111111111', title: '任务优化方案一', status: 'IDLE', stepCount: 12 },
    projectName: 'alpha-portal',
    includeProject: true,
    snapshot: {
      steps: [{ idx: 12, type: 'PLANNER_RESPONSE', text: '已完成全部 4 项修复并通过单元测试。' }],
    },
  });
  assert.equal(withProj.targetLabel, '任务优化方..(alpha.)');
  assert.equal(withProj.title, '✓ 任务已完成');
  assert.match(withProj.body, /^任务优化方\.\.\(alpha\.\) · 已完成全部 4 项修复并通过单元测试。$/);

  // 2. Names <= 5 chars do NOT get ellipsis
  const shortBoth = mobEnh.formatAlertNotificationContent({
    kind: 'completed',
    conversation: { id: '22222222-2222-4222-8222-222222222222', title: '接口联调室', status: 'IDLE', stepCount: 5 },
    projectName: 'demo1',
    includeProject: true,
    snapshot: null,
  });
  assert.equal(shortBoth.targetLabel, '接口联调室(demo1)');
  assert.equal(shortBoth.body, '接口联调室(demo1) · 本轮处理已完成（共 5 步）');

  // 3. Project disabled => NO parentheses at all
  const noProj = mobEnh.formatAlertNotificationContent({
    kind: 'approval',
    conversation: {
      id: '33333333-3333-4333-8333-333333333333',
      title: '测试远程通知功能',
      waitingSteps: [{ commandLine: 'npm run build:remote' }],
    },
    projectName: 'agy-studio',
    includeProject: false,
  });
  assert.equal(noProj.targetLabel, '测试远程通..');
  assert.equal(noProj.body.includes('('), false);
  assert.equal(noProj.body, '测试远程通.. · 等待执行：npm run build:remote');

  // 4. More menu exposes alert project toggle inside notifications submenu
  const dom = new JSDOM('<!doctype html><html><body><div id="menu"></div></body></html>');
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    let toggled = 0;
    const menuEl = dom.window.document.getElementById('menu');
    studioPanelMod.renderMobileMoreMenu(menuEl, {
      open: true,
      alertLabel: '完成与审批提醒：已开启',
      alertProjectLabel: '通知显示项目名：已开启',
      onToggleAlerts: () => {},
      onToggleAlertProject: () => {
        toggled += 1;
      },
    });
    const notifDir = menuEl.querySelector('[data-more-section="notifications"]');
    assert.ok(notifDir, 'expected notifications directory in root more menu');
    notifDir.click();
    const btn = Array.from(menuEl.querySelectorAll('.rc-more-item')).find((b) =>
      /通知显示项目名/.test(b.textContent)
    );
    assert.ok(btn, 'expected alert project toggle button in notifications submenu');
    assert.equal(btn.querySelector('.rc-switch')?.getAttribute('data-checked'), 'true');
    assert.match(menuEl.querySelector('.rc-more-hint')?.textContent || '', /任务优化方案\.\.\(alpha\.\)/);
    btn.click();
    assert.equal(toggled, 1);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('Forced desktop layout on mobile preserves top safe-area inset and exposes view switcher', () => {
  const css = fs.readFileSync(
    path.join(process.cwd(), 'remote/pwa/src/styles/desktop-workbench.css'),
    'utf8'
  );
  assert.match(css, /data-layout-mode="desktop"\]\s*\.rc-topbar[\s\S]*--rc-inset-top/);
  assert.match(css, /@media\s*\(max-width:\s*720px\)[\s\S]*\.rc-topbar-layout[\s\S]*display:\s*inline-flex/);
});

test('Desktop sidebar project sort mode & live order sync to remote (recent / name / fixed / usage)', async () => {
  const tapHelpers = await import('../user/src/modules/remote-tap-helpers.mjs');
  const sidebarMod = await import('../remote/pwa/src/sidebar-view.mjs');

  const rawState = {
    sidebarProjects: {
      projects: [
        { id: 'p-1', name: 'zeta-app' },
        { id: 'p-2', name: 'alpha-app' },
        { id: 'p-3', name: 'mid-app' },
      ],
    },
  };

  // 1. Live Desktop order override reorders projects (e.g. usage mode)
  const usageLookup = tapHelpers.buildProjectLookupFromState(rawState, {
    mode: 'usage',
    orderIds: ['p-3', 'p-1', 'p-2'],
  });
  assert.equal(usageLookup.projectSortMode, 'usage');
  assert.deepEqual(
    usageLookup.projects.map((p) => p.id),
    ['p-3', 'p-1', 'p-2']
  );

  // 2. Client-side sort fallback matches Desktop modes ('name', 'recent', 'fixed') and keeps standalone last
  const baseGroups = [
    { key: 'p-1', name: 'zeta-app', items: [{ id: 'c1', lastModifiedTime: '2026-12-03T01:00:00.000Z' }] },
    { key: 'standalone', name: '独立会话', items: [{ id: 'c0', lastModifiedTime: '2026-12-03T09:00:00.000Z' }] },
    { key: 'p-2', name: 'alpha-app', items: [{ id: 'c2', lastModifiedTime: '2026-12-03T05:00:00.000Z' }] },
    { key: 'p-3', name: 'mid-app', items: [{ id: 'c3', lastModifiedTime: '2026-12-03T03:00:00.000Z' }] },
  ];

  const byName = sidebarMod.sortSidebarProjectGroups(baseGroups, {
    studioOverview: { studioPrefs: { sidebarProjectSortMode: 'name' } },
  });
  assert.deepEqual(
    byName.map((g) => g.key),
    ['p-2', 'p-3', 'p-1', 'standalone']
  );

  const byRecent = sidebarMod.sortSidebarProjectGroups(baseGroups, {
    studioOverview: { studioPrefs: { sidebarProjectSortMode: 'recent' } },
  });
  assert.deepEqual(
    byRecent.map((g) => g.key),
    ['p-2', 'p-3', 'p-1', 'standalone']
  );

  const byFixed = sidebarMod.sortSidebarProjectGroups(baseGroups, {
    studioOverview: { studioPrefs: { sidebarProjectSortMode: 'fixed' } },
  });
  assert.deepEqual(
    byFixed.map((g) => g.key),
    ['p-1', 'p-2', 'p-3', 'standalone']
  );

  // 3. When tapProjects already carries Desktop's exact live order for active mode, preserve it directly
  const liveSynced = sidebarMod.sortSidebarProjectGroups(
    [
      { key: 'p-3', name: 'mid-app', items: [{ id: 'c3', lastModifiedTime: '2026-12-03T01:00:00.000Z' }] },
      { key: 'p-1', name: 'zeta-app', items: [{ id: 'c1', lastModifiedTime: '2026-12-03T02:00:00.000Z' }] },
      { key: 'p-2', name: 'alpha-app', items: [{ id: 'c2', lastModifiedTime: '2026-12-03T08:00:00.000Z' }] },
    ],
    {
      tapProjects: usageLookup.projects,
      tapProjectSortMode: 'usage',
      studioOverview: { studioPrefs: { sidebarProjectSortMode: 'usage' } },
    }
  );
  assert.deepEqual(
    liveSynced.map((g) => g.key),
    ['p-3', 'p-1', 'p-2']
  );
});

test('KeepAlive state tracks running/unread counts with separate first targets; composer shows tok/s alongside quota', async () => {
  const mobEnh = await import('../remote/pwa/src/mobile-enhancements.mjs');
  const composerMod = await import('../remote/pwa/src/composer-bar.mjs');

  const cidRun1 = '11111111-1111-4111-8111-111111111111';
  const cidRun2 = '22222222-2222-4222-8222-222222222222';
  const cidDoneUnread = '33333333-3333-4333-8333-333333333333';
  const cidIdleRead = '44444444-4444-4444-8444-444444444444';

  const alertMgr = mobEnh.createAlertManager({
    getActiveViewedCid: () => cidIdleRead,
  });

  // Initial seed: cidDoneUnread is running
  alertMgr.observeConversations([
    { id: cidRun1, title: '跑1', status: 'RUNNING', turnActive: true, stepCount: 5, lastModifiedTime: '2026-12-03T08:00:00Z' },
    { id: cidRun2, title: '跑2', status: 'RUNNING', turnActive: true, stepCount: 3, lastModifiedTime: '2026-12-03T07:00:00Z' },
    { id: cidDoneUnread, title: '刚完成', status: 'RUNNING', turnActive: true, stepCount: 10, lastModifiedTime: '2026-12-03T09:00:00Z' },
    { id: cidIdleRead, title: '当前看', status: 'IDLE', turnActive: false, stepCount: 2, lastModifiedTime: '2026-12-03T06:00:00Z' },
  ]);

  // Next tick: cidDoneUnread finishes -> becomes unread; cidRun1 & cidRun2 stay running
  const convos2 = [
    { id: cidRun1, title: '跑1', status: 'RUNNING', turnActive: true, stepCount: 6, lastModifiedTime: '2026-12-03T08:30:00Z' },
    { id: cidRun2, title: '跑2', status: 'RUNNING', turnActive: true, stepCount: 4, lastModifiedTime: '2026-12-03T07:30:00Z' },
    { id: cidDoneUnread, title: '刚完成', status: 'IDLE', turnActive: false, stepCount: 11, lastModifiedTime: '2026-12-03T09:05:00Z' },
    { id: cidIdleRead, title: '当前看', status: 'IDLE', turnActive: false, stepCount: 2, lastModifiedTime: '2026-12-03T06:00:00Z' },
  ];
  alertMgr.observeConversations(convos2);
  assert.deepEqual(alertMgr.getUnreadIds(), [cidDoneUnread]);

  const ka = mobEnh.buildKeepAliveState(
    { wsStatus: 'connected', conversations: convos2 },
    { unreadIds: alertMgr.getUnreadIds() }
  );
  assert.equal(ka.runningCount, 2);
  assert.equal(ka.unreadCount, 1);
  assert.equal(ka.firstRunningId, cidRun1, 'firstRunningId must be first running conversation');
  assert.equal(ka.firstUnreadId, cidDoneUnread, 'firstUnreadId must be first unread conversation');
  assert.equal(ka.statusText, '进行中 2 · 未读 1');

  // Marking unread read clears unreadCount
  alertMgr.markRead(cidDoneUnread);
  const ka2 = mobEnh.buildKeepAliveState(
    { wsStatus: 'connected', conversations: convos2 },
    { unreadIds: alertMgr.getUnreadIds() }
  );
  assert.equal(ka2.unreadCount, 0);
  assert.equal(ka2.statusText, '进行中 2 · 未读 0');

  // Strict fully-idle unread semantics (Scheme A):
  // 1) RUNNING -> IDLE + backgroundRunning (or active subagent) MUST NOT mark unread or emit completed
  // 2) IDLE + backgroundRunning -> fully IDLE DOES mark unread & emit completed
  // 3) Re-entering RUNNING / backgroundRunning / WAITING clears stale unread and never double-counts in KeepAlive
  const cidBgTask = '55555555-5555-4555-8555-555555555555';
  const cidSub = '66666666-6666-4666-8666-666666666666';
  const strictMgr = mobEnh.createAlertManager({ getActiveViewedCid: () => cidIdleRead });
  strictMgr.observeConversations([
    { id: cidBgTask, title: '主任务', status: 'RUNNING', turnActive: true, backgroundRunning: false, stepCount: 3, lastModifiedTime: '2026-12-08T09:00:00Z' },
    { id: cidSub, title: '子代理', status: 'RUNNING', turnActive: true, parentConversationId: cidBgTask, stepCount: 1, lastModifiedTime: '2026-12-08T09:00:01Z' },
  ]);
  // Main turn pauses while backgroundRunning + subagent are still active -> NOT completed, NOT unread
  const rBg = strictMgr.observeConversations([
    { id: cidBgTask, title: '主任务', status: 'IDLE', turnActive: false, backgroundRunning: true, stepCount: 4, lastModifiedTime: '2026-12-08T09:00:10Z' },
    { id: cidSub, title: '子代理', status: 'RUNNING', turnActive: true, parentConversationId: cidBgTask, stepCount: 2, lastModifiedTime: '2026-12-08T09:00:10Z' },
  ]);
  assert.equal(rBg.completed.length, 0, 'pausing main turn while subagent/background runs must not fire completed');
  assert.deepEqual(strictMgr.getUnreadIds(), [], 'background/subagent active must not mark unread');

  // Subagent & background task finish -> now fully idle -> marks unread & emits completed
  const rDone = strictMgr.observeConversations([
    { id: cidBgTask, title: '主任务', status: 'IDLE', turnActive: false, backgroundRunning: false, stepCount: 5, lastModifiedTime: '2026-12-08T09:01:00Z' },
    { id: cidSub, title: '子代理', status: 'IDLE', turnActive: false, parentConversationId: cidBgTask, stepCount: 3, lastModifiedTime: '2026-12-08T09:01:00Z' },
  ]);
  assert.equal(rDone.completed.length, 1, 'transition from background active to fully idle emits completed');
  assert.deepEqual(strictMgr.getUnreadIds(), [cidBgTask]);

  // Re-entering RUNNING clears stale unread immediately; KeepAlive never double-counts running/waiting as unread
  const convosResumed = [
    { id: cidBgTask, title: '主任务', status: 'RUNNING', turnActive: true, backgroundRunning: false, stepCount: 6, lastModifiedTime: '2026-12-08T09:02:00Z' },
    { id: cidIdleRead, title: '待审批', status: 'WAITING', turnActive: true, waitingSteps: [{ stepIndex: 1 }], stepCount: 2, lastModifiedTime: '2026-12-08T09:02:00Z' },
  ];
  strictMgr.observeConversations(convosResumed);
  assert.deepEqual(strictMgr.getUnreadIds(), [], 're-entering RUNNING must clear stale unreadIds');
  const kaStrict = mobEnh.buildKeepAliveState(
    { wsStatus: 'connected', conversations: convosResumed },
    { unreadIds: [cidBgTask, cidIdleRead] }
  );
  assert.equal(kaStrict.runningCount, 2);
  assert.equal(kaStrict.unreadCount, 0, 'KeepAlive must exclude running and waiting conversations from unreadCount');

  // Composer footer renders tok/s speed pill alongside quota pill
  const dom = new JSDOM('<!doctype html><html><body><div id="footer"></div><div id="mp"></div><div id="cp"></div></body></html>');
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    const refs = {
      composerFooter: dom.window.document.getElementById('footer'),
      modelPopover: dom.window.document.getElementById('mp'),
      contextPopover: dom.window.document.getElementById('cp'),
    };
    composerMod.renderComposerFooterBar(refs, {
      hasSelection: true,
      canWrite: true,
      online: true,
      metrics: { ctxPct: 42, ctxLimit: 512000, displayTps: 24.4, useStream: false, ttft: 8.2, turns: 5, calls: 12 },
      quota: { gemini: { fiveHourRemainingPct: 88, weeklyRemainingPct: 92 } },
    });
    const metricsPill = refs.composerFooter.querySelector('.rc-metrics-pill');
    const quotaPill = refs.composerFooter.querySelector('.rc-quota-pill');
    assert.ok(metricsPill, 'expected tok/s metrics pill even when quota is present');
    assert.ok(quotaPill, 'expected quota pill alongside tok/s metrics pill');
    assert.match(metricsPill.textContent, /24 tok\/s/);
    assert.match(metricsPill.textContent, /Hold 8\.2s/);

    // Composer footer visibility toggles hide context / speed / quota while keeping model fixed
    composerMod.renderComposerFooterBar(refs, {
      hasSelection: true,
      canWrite: true,
      online: true,
      metrics: { ctxPct: 42, ctxLimit: 512000, displayTps: 24.4, useStream: false, ttft: 8.2, turns: 5, calls: 12 },
      quota: { gemini: { fiveHourRemainingPct: 88, weeklyRemainingPct: 92 } },
      footerVis: { context: false, speed: false, quota: false },
    });
    assert.ok(refs.composerFooter.querySelector('.rc-model-capsule'), 'model capsule must remain fixed');
    assert.equal(refs.composerFooter.querySelector('.rc-ctx-pill'), null, 'context pill should hide when disabled');
    assert.equal(refs.composerFooter.querySelector('.rc-metrics-pill'), null, 'speed pill should hide when disabled');
    assert.equal(refs.composerFooter.querySelector('.rc-quota-pill'), null, 'quota pill should hide when disabled');

    // Settings submenu: 显示与界面 -> 输入框底栏显示 -> toggle & back to 显示与界面
    const studioPanelMod = await import('../remote/pwa/src/studio-panel.mjs');
    const menuEl = dom.window.document.createElement('div');
    const toggledKeys = [];
    studioPanelMod.renderMobileMoreMenu(menuEl, {
      open: true,
      layoutLabel: '视图: 自动',
      composerFooterVis: { context: true, speed: false, quota: true },
      onToggleComposerFooterItem: (k) => toggledKeys.push(k),
    });
    menuEl.querySelector('[data-more-section="appearance"]').click();
    const cfDir = menuEl.querySelector('[data-more-section="composerFooter"]');
    assert.ok(cfDir, 'expected composerFooter nested directory inside appearance');
    assert.match(cfDir.textContent, /上下文 · 额度/);
    cfDir.click();
    const items = Array.from(menuEl.querySelectorAll('.rc-more-item'));
    assert.equal(items.length, 3);
    items[0].click();
    items[1].click();
    items[2].click();
    assert.deepEqual(toggledKeys, ['context', 'speed', 'quota']);
    // Back returns to appearance submenu
    menuEl.querySelector('.rc-more-back-btn').click();
    assert.ok(menuEl.querySelector('[data-more-section="composerFooter"]'), 'back from composerFooter should return to appearance');
  } finally {
    globalThis.document = prevDoc;
  }
});

test('Gateway watcher.bind & watcher-only ECDSA P-256 hello handshake', async () => {
  const crypto = await import('node:crypto');
  const { createAuthManager } = await import('../remote/gateway/auth.mjs');
  const { writeDevices } = await import('../remote/gateway/config.mjs');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-watcher-auth-'));
  try {
    const primary = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const watcher = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const primaryPub = primary.publicKey.export({ format: 'jwk' });
    const watcherPub = watcher.publicKey.export({ format: 'jwk' });
    const deviceId = 'dev-watcher-test-1';

    writeDevices(
      [
        {
          deviceId,
          deviceName: 'Test Android',
          role: 'steer',
          publicKeyJwk: { kty: primaryPub.kty, crv: primaryPub.crv, x: primaryPub.x, y: primaryPub.y },
          pairedAt: Date.now(),
        },
      ],
      { remoteDir: tmpDir }
    );

    const auth = createAuthManager({ remoteDir: tmpDir });

    // 1. Before binding, watcher hello is rejected cleanly
    const c1 = auth.issueChallenge('k1');
    const sig1 = crypto
      .sign('sha256', Buffer.from(`maga-remote/1:hello:${c1.nonce}:${deviceId}:0:`, 'utf8'), {
        key: watcher.privateKey,
        dsaEncoding: 'ieee-p1363',
      })
      .toString('base64url');
    const r1 = auth.verifyHello(
      { type: 'hello', protocol: 'maga-remote/1', deviceId, nonce: c1.nonce, signature: sig1, lastSeq: 0, lastEpoch: '', watcher: true },
      { clientKey: 'k1' }
    );
    assert.equal(r1.ok, false);
    assert.equal(r1.error, 'watcher_not_bound');

    // 2. Bind watcher public key (rejecting private key material)
    const badBind = await auth.bindWatcherKey(deviceId, watcher.privateKey.export({ format: 'jwk' }));
    assert.equal(badBind.ok, false);

    const okBind = await auth.bindWatcherKey(deviceId, { kty: watcherPub.kty, crv: watcherPub.crv, x: watcherPub.x, y: watcherPub.y });
    assert.equal(okBind.ok, true);

    // 3. After binding, watcher hello authenticates as watcherOnly: true
    const c2 = auth.issueChallenge('k2');
    const sig2 = crypto
      .sign('sha256', Buffer.from(`maga-remote/1:hello:${c2.nonce}:${deviceId}:0:`, 'utf8'), {
        key: watcher.privateKey,
        dsaEncoding: 'ieee-p1363',
      })
      .toString('base64url');
    const r2 = auth.verifyHello(
      { type: 'hello', protocol: 'maga-remote/1', deviceId, nonce: c2.nonce, signature: sig2, lastSeq: 0, lastEpoch: '', watcher: true },
      { clientKey: 'k2' }
    );
    assert.equal(r2.ok, true);
    assert.equal(r2.watcherOnly, true);
    assert.equal(r2.device.deviceId, deviceId);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Alert debounce suppresses mid-run flickers & subagents; supports error, cancel, and askQuestion titles', async () => {
  const tapHelpers = await import('../user/src/modules/remote-tap-helpers.mjs');
  const mobEnh = await import('../remote/pwa/src/mobile-enhancements.mjs');

  // 1. normalizeSummaryStatus distinguishes ERROR & CANCELED numeric/error fields
  assert.equal(tapHelpers.normalizeSummaryStatus({ status: 5 }), 'CANCELED');
  assert.equal(tapHelpers.normalizeSummaryStatus({ status: 6 }), 'ERROR');
  assert.equal(tapHelpers.normalizeSummaryStatus({ status: 1, lastError: 'boom' }), 'ERROR');

  // 2. askQuestion gets dedicated question title; ERROR gets error title
  const qFmt = mobEnh.formatAlertNotificationContent({
    kind: 'approval',
    conversation: {
      id: '11111111-1111-4111-8111-111111111111',
      title: '需求确认会话',
      waitingSteps: [{ interactionCase: 'askQuestion', questions: [{ question: '选择方案 A 还是 B？' }] }],
    },
    includeProject: false,
  });
  assert.equal(qFmt.title, '❓ 等待你的回复');
  assert.match(qFmt.body, /等待回答：选择方案 A 还是 B/);

  const errFmt = mobEnh.formatAlertNotificationContent({
    kind: 'completed',
    conversation: { id: '22222222-2222-4222-8222-222222222222', title: '构建任务', status: 'ERROR', stepCount: 9 },
    includeProject: false,
  });
  assert.equal(errFmt.title, '⚠ 执行出错');

  // 3. Mid-run flicker (RUNNING -> IDLE -> RUNNING within settle window) does NOT fire notification
  const fired = [];
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  globalThis.window = {
    localStorage: { getItem: () => null, setItem: () => {} },
    addEventListener: () => {},
    __agyNative: {
      isNative: () => true,
      notify: (t, b, tag, cat, cid) => fired.push({ t, b, tag, cat, cid }),
      vibrate: () => {},
    },
  };
  globalThis.document = { visibilityState: 'hidden', title: '', addEventListener: () => {} };
  try {
    const mgr = mobEnh.createAlertManager({ completionSettleMs: 60, completionCooldownMs: 0 });
    const mainCid = '33333333-3333-4333-8333-333333333333';
    const subCid = '44444444-4444-4444-8444-444444444444';

    // Seed both running
    mgr.observeConversations([
      { id: mainCid, title: '主任务', status: 'RUNNING', turnActive: true, stepCount: 2 },
      { id: subCid, title: '子代理', status: 'RUNNING', turnActive: true, parentConversationId: mainCid, stepCount: 1 },
    ]);

    // Subagent finishes AND main flickers IDLE briefly
    mgr.observeConversations([
      { id: mainCid, title: '主任务', status: 'IDLE', turnActive: false, stepCount: 3 },
      { id: subCid, title: '子代理', status: 'IDLE', turnActive: false, parentConversationId: mainCid, stepCount: 2 },
    ]);

    // 20ms later, main resumes RUNNING -> cancels pending completion!
    await new Promise((r) => setTimeout(r, 20));
    mgr.observeConversations([
      { id: mainCid, title: '主任务', status: 'RUNNING', turnActive: true, stepCount: 4 },
      { id: subCid, title: '子代理', status: 'IDLE', turnActive: false, parentConversationId: mainCid, stepCount: 2 },
    ]);

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(fired.length, 0, 'mid-run flicker and subagent finish must NOT fire completion alerts');

    // Now main genuinely finishes and stays IDLE > 60ms
    mgr.observeConversations([
      { id: mainCid, title: '主任务', status: 'IDLE', turnActive: false, stepCount: 5 },
    ]);
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(fired.length, 1, 'settled top-level completion must fire exactly once');
    assert.equal(fired[0].t, '✓ 任务已完成');
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }
});

test('Settings menu skips DOM rebuild on RTT updates (no flicker) and rename closes synchronously in 1 click', async () => {
  const studioPanelMod = await import('../remote/pwa/src/studio-panel.mjs');
  const convoActionsMod = await import('../remote/pwa/src/convo-actions.mjs');

  const dom = new JSDOM('<!doctype html><html><body><div id="menu" class="rc-hidden"></div><div id="sheet" class="rc-hidden"></div></body></html>');
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    // 1. Settings menu enters once, then RTT tick updates text in-place without replacing sheet DOM
    const menuEl = dom.window.document.getElementById('menu');
    const baseOpts = {
      open: true,
      hostLine: 'CDP 在线 (cdp) · 18ms',
      role: 'steer',
      layoutLabel: '视图: 自动',
      onCycleLayout: () => {},
    };
    studioPanelMod.renderMobileMoreMenu(menuEl, baseOpts);
    assert.equal(menuEl.classList.contains('is-entering'), true);
    const firstSheetNode = menuEl.querySelector('.rc-more-sheet');
    assert.ok(firstSheetNode);

    studioPanelMod.renderMobileMoreMenu(menuEl, { ...baseOpts, hostLine: 'CDP 在线 (cdp) · 29ms' });
    assert.strictEqual(menuEl.querySelector('.rc-more-sheet'), firstSheetNode, 'RTT tick must NOT rebuild sheet node');
    assert.match(menuEl.querySelector('.rc-more-hero-host').textContent, /29ms/);

    // 2. Rename closes synchronously in 1 click even when onLeaveModal is async
    const cid = '55555555-5555-4555-8555-555555555555';
    const state = {
      hostAttached: true,
      wsStatus: 'connected',
      conversations: [{ id: cid, title: '旧标题', status: 'IDLE' }],
    };
    let mutateCalls = 0;
    let leaveModalCalls = 0;
    const ctrl = convoActionsMod.createConvoActionSheetController({
      state,
      getRefs: () => ({ convoActionModal: dom.window.document.getElementById('sheet') }),
      canSteer: () => true,
      handleAnnotateConvo: async () => {
        mutateCalls += 1;
        return true;
      },
      handleCopyConvoId: () => {},
      handleCopyConvoTranscript: () => {},
      onLeaveModal: () => {
        leaveModalCalls += 1;
        // Simulate async history.back() that does NOT synchronously call close({ fromHistory: true })
      },
    });
    ctrl.open(cid);
    const sheetEl = dom.window.document.getElementById('sheet');
    sheetEl.querySelector('[data-act="rename"]').click();
    const input = sheetEl.querySelector('.rc-rename-input');
    input.value = '一次保存新标题';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    sheetEl.querySelector('.rc-rename-save').click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(mutateCalls, 1);
    assert.equal(leaveModalCalls, 1);
    assert.equal(ctrl.isOpen(), false, 'rename sheet must close immediately after 1st click');
    assert.equal(sheetEl.classList.contains('rc-hidden'), true);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('files-bridge: host dir browsing, native project creation, sandboxed download & upload target prep', async () => {
  const os = await import('node:os');
  const filesBridge = await import('../core/daemon/remote/files-bridge.mjs');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-files-bridge-'));
  const projectsDir = path.join(tmpRoot, 'native-projects');
  const brainDir = path.join(tmpRoot, 'brain');
  const workDir = path.join(tmpRoot, 'workspace');
  const gitRepoDir = path.join(workDir, 'alpha-repo');
  const cid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const convoBrainDir = path.join(brainDir, cid);

  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(path.join(gitRepoDir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(gitRepoDir, '.git', 'HEAD'), 'ref: refs/heads/develop\n', 'utf8');
  fs.mkdirSync(convoBrainDir, { recursive: true });
  fs.writeFileSync(path.join(gitRepoDir, 'report.pdf'), Buffer.from('%PDF-1.4 demo'));
  fs.writeFileSync(path.join(gitRepoDir, '.env'), 'SECRET=123\n', 'utf8');
  fs.writeFileSync(path.join(convoBrainDir, 'chart.png'), Buffer.from([137, 80, 78, 71]));
  const outsideFile = path.join(tmpRoot, 'outside.txt');
  fs.writeFileSync(outsideFile, 'nope', 'utf8');

  try {
    // 1. Directory browsing lists non-hidden subdirs & flags Git repos
    const listed = filesBridge.listHostDirectories(
      { dirPath: workDir },
      { homeDir: tmpRoot, nativeProjectsDir: projectsDir, authorizedDirs: [gitRepoDir] }
    );
    assert.equal(listed.ok, true);
    assert.equal(listed.entries.length, 1);
    assert.equal(listed.entries[0].name, 'alpha-repo');
    assert.equal(listed.entries[0].isGitRepo, true);

    // 2. Project creation creates optional subdir and writes canonical native project JSON
    const created = filesBridge.createHostProject(
      { name: 'My New App', folderPath: workDir, createSubdir: 'my-new-app' },
      { nativeProjectsDir: projectsDir }
    );
    assert.equal(created.ok, true);
    assert.equal(created.project.name, 'My New App');
    assert.equal(fs.existsSync(path.join(workDir, 'my-new-app')), true);
    const jsonPath = path.join(projectsDir, `${created.project.id}.json`);
    assert.equal(fs.existsSync(jsonPath), true);
    const saved = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    assert.equal(saved.id, created.project.id);
    assert.equal(saved.name, 'My New App');
    assert.match(saved.projectResources.resources[0].gitFolder.folderUri, /^file:\/\//i);

    // 3. AGY download allows brain, authorized project, peer brain artifacts & regular host files, while still blocking .env, system dirs, and credentials
    const dlBrain = filesBridge.resolveDownloadableFile(
      { cascadeId: cid, filePath: path.join(convoBrainDir, 'chart.png') },
      { brainDir, nativeProjectsDir: projectsDir, authorizedDirs: [gitRepoDir] }
    );
    assert.equal(dlBrain.ok, true);
    assert.equal(dlBrain.scope, 'brain');
    assert.equal(dlBrain.fileName, 'chart.png');
    assert.equal(dlBrain.mimeType, 'image/png');

    const dlProj = filesBridge.resolveDownloadableFile(
      { cascadeId: cid, filePath: `file:///${gitRepoDir.replace(/\\/g, '/')}/report.pdf` },
      { brainDir, nativeProjectsDir: projectsDir, authorizedDirs: [gitRepoDir] }
    );
    assert.equal(dlProj.ok, true);
    assert.equal(dlProj.scope, 'project');
    assert.equal(dlProj.mimeType, 'application/pdf');

    const dlHost = filesBridge.resolveDownloadableFile(
      { cascadeId: cid, filePath: outsideFile },
      { brainDir, nativeProjectsDir: projectsDir, authorizedDirs: [gitRepoDir] }
    );
    assert.equal(dlHost.ok, true);
    assert.equal(dlHost.scope, 'host');
    assert.equal(dlHost.fileName, 'outside.txt');

    const apk = path.join(gitRepoDir, 'release.apk');
    fs.writeFileSync(apk, '');
    const resolveApk = () => filesBridge.resolveDownloadableFile({ filePath: apk }, { authorizedDirs: [gitRepoDir] });
    fs.truncateSync(apk, 500 * 1024 * 1024);
    assert.equal(resolveApk().bytes, 500 * 1024 * 1024);
    fs.truncateSync(apk, 500 * 1024 * 1024 + 1);
    assert.throws(resolveApk, /file_too_large/);

    assert.throws(
      () =>
        filesBridge.resolveDownloadableFile(
          { cascadeId: cid, filePath: path.join(gitRepoDir, '.env') },
          { brainDir, nativeProjectsDir: projectsDir, authorizedDirs: [gitRepoDir] }
        ),
      /file_path_forbidden/
    );
    const sysSample = process.platform === 'win32' ? 'C:\\Windows\\win.ini' : '/etc/hosts';
    if (fs.existsSync(sysSample)) {
      assert.throws(
        () =>
          filesBridge.resolveDownloadableFile(
            { cascadeId: cid, filePath: sysSample },
            { brainDir, nativeProjectsDir: projectsDir, authorizedDirs: [gitRepoDir] }
          ),
        /file_path_forbidden/
      );
    }

    // 4. Upload target prep sanitizes filename, creates brain/<cid>/uploads/, and enforces size limit
    const up1 = filesBridge.prepareUploadTarget(
      { cascadeId: cid, fileName: '../../evil:name?.pdf', mimeType: 'application/pdf', sizeBytes: 1024 },
      { brainDir }
    );
    assert.equal(up1.ok, true);
    assert.equal(up1.fileName, 'evil_name_.pdf');
    assert.ok(up1.destPath.includes(path.join(cid, 'uploads')));
    fs.writeFileSync(up1.destPath, 'occupied');
    const up2 = filesBridge.prepareUploadTarget(
      { cascadeId: cid, fileName: 'evil_name_.pdf', mimeType: 'application/pdf', sizeBytes: 1024 },
      { brainDir }
    );
    assert.notEqual(up2.destPath, up1.destPath, 'existing upload must not be overwritten');
    assert.throws(
      () =>
        filesBridge.prepareUploadTarget(
          { cascadeId: cid, fileName: 'huge.zip', sizeBytes: 40 * 1024 * 1024 },
          { brainDir }
        ),
      /invalid_upload_size/
    );

    // 5. Sandbox hardening blocks HOME dotfiles (.gemini, .config), Library, AppData & dot-subdirs
    const fakeHome = path.join(tmpRoot, 'fake-home');
    fs.mkdirSync(path.join(fakeHome, '.gemini'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.config', 'gh'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, 'Library', 'Keychains'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, 'AppData', 'Roaming'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, 'Workspace'), { recursive: true });
    const homeList = filesBridge.listHostDirectories({ dirPath: fakeHome }, { homeDir: fakeHome, nativeProjectsDir: projectsDir });
    assert.equal(homeList.canCreateHere, false, 'HOME root itself must not allow project creation');
    assert.deepEqual(homeList.entries.map((e) => e.name), ['Workspace'], 'blocked Library/AppData/dotfiles stay hidden');
    for (const badDir of [
      path.join(fakeHome, '.gemini'),
      path.join(fakeHome, '.config'),
      path.join(fakeHome, '.config', 'gh'),
      path.join(fakeHome, 'Library'),
      path.join(fakeHome, 'AppData'),
    ]) {
      assert.throws(() => filesBridge.listHostDirectories({ dirPath: badDir }, { homeDir: fakeHome }), /dir_path_forbidden/);
      assert.throws(() => filesBridge.createHostProject({ name: 'Evil', folderPath: badDir }, { homeDir: fakeHome, nativeProjectsDir: projectsDir }), /folder_path_forbidden/);
    }
    assert.throws(
      () => filesBridge.createHostProject({ name: 'EvilRoot', folderPath: fakeHome }, { homeDir: fakeHome, nativeProjectsDir: projectsDir }),
      /folder_path_forbidden/
    );
    const homeParent = path.dirname(fakeHome);
    const parentList = filesBridge.listHostDirectories({ dirPath: homeParent }, { homeDir: fakeHome, nativeProjectsDir: projectsDir });
    assert.equal(parentList.canCreateHere, false, 'ancestor of HOME must not allow project creation');
    assert.throws(
      () => filesBridge.createHostProject({ name: 'EvilAncestor', folderPath: homeParent }, { homeDir: fakeHome, nativeProjectsDir: projectsDir }),
      /folder_path_forbidden/
    );
    const dotSecretFile = path.join(fakeHome, '.config', 'gh', 'hosts.yml');
    fs.writeFileSync(dotSecretFile, 'token: test\n', 'utf8');
    assert.throws(
      () =>
        filesBridge.resolveDownloadableFile(
          { filePath: dotSecretFile },
          { homeDir: fakeHome, brainDir, nativeProjectsDir: projectsDir, authorizedDirs: [homeParent] }
        ),
      /file_path_forbidden/
    );
    assert.throws(
      () => filesBridge.createHostProject({ name: 'EvilDot', folderPath: fakeHome, createSubdir: '.hidden' }, { homeDir: fakeHome, nativeProjectsDir: projectsDir }),
      /invalid_subdir_name/
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
