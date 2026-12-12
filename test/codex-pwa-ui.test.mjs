import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createInitialAppState, resetAppStateForUnpair } from '../remote/pwa/src/app-state.mjs';
import { agyInboxFilter } from '../remote/pwa/src/inbox-filters.mjs';
import { createConvoActionHandlers, createConvoActionSheetController } from '../remote/pwa/src/convo-actions.mjs';
import { renderConvoActionSheet } from '../remote/pwa/src/studio-panel.mjs';
import {
  buildCodexContextMetrics, createCodexController, createInitialCodexState, normalizeCodexModelsCatalog,
} from '../remote/pwa/src/codex-controller.mjs';
import {
  applyCodexItemEvent, applyCodexSnapshot, applyCodexStreamDelta, applyCodexTurnEvent,
  computeCodexInboxBadgeCount, getCodexVisibleSteps, mergeCodexInboxDelta,
} from '../remote/pwa/src/codex-store.mjs';
import { downloadRemoteFile } from '../remote/pwa/src/file-transfer.mjs';
import { createMobileHistoryController } from '../remote/pwa/src/mobile-enhancements.mjs';
import { withDom, makeHarness, REPO_ROOT } from './codex-pwa-fixtures.mjs';

test('Android settings expose the built-in download manager and both engines download through it', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom, { layoutMode: 'mobile' });
    const root = h.refs.moreMenu;
    const manage = () => Array.from(root.querySelectorAll('.rc-more-row')).find((row) => row.textContent.includes('下载管理'));
    h.state.moreMenuOpen = true;
    h.moreCtrl.render();
    assert.equal(manage(), undefined);
    const calls = [];
    dom.window.__agyNative = {
      isNative: () => true, getAppVersion: () => '1.8.21',
      downloadFile: (...args) => { calls.push(args); return true; },
    };
    h.moreCtrl.render();
    assert.equal(manage(), undefined, 'old clients do not have a manager');
    let opened = 0;
    dom.window.__agyNative.openDownloads = () => { opened++; };
    dom.window.__agyNative.getAppVersion = () => '1.8.22';
    h.moreCtrl.render();
    assert.ok(manage()?.querySelector('svg'));
    manage().click();
    assert.equal(opened, 1);
    assert.equal(h.state.moreMenuOpen, false);

    const wsClient = { requestDownloadTicket: async () => ({
      url: '/api/files/download?ticket=one-time', fileName: 'report.zip', mimeType: 'application/zip',
    }) };
    let browserDownloads = 0;
    dom.window.HTMLAnchorElement.prototype.click = () => { browserDownloads++; };
    for (const provider of ['agy', 'codex']) {
      let notice = '';
      assert.equal(await downloadRemoteFile({ wsClient, provider, filePath: 'report.zip', setActionNotice: (text) => { notice = text; } }), true);
      assert.match(notice, /设置 → 下载管理/);
      assert.deepEqual(calls.at(-1), ['http://localhost/api/files/download?ticket=one-time', 'report.zip', 'application/zip']);
    }
    assert.equal(calls.length, 2);
    dom.window.__agyNative.downloadFile = () => false;
    assert.equal(await downloadRemoteFile({ wsClient, filePath: 'report.zip' }), false);
    assert.equal(browserDownloads, 0, 'a rejected native download must not fall back to an external downloader');
    delete dom.window.__agyNative;
    assert.equal(await downloadRemoteFile({ wsClient, filePath: 'report.zip' }), true);
    assert.equal(browserDownloads, 1);
  });
});

test('remote downloads show the correct size limit for AGY and Codex', async () => {
  const wsClient = { requestDownloadTicket: async () => { throw Object.assign(new Error('file_too_large'), { code: 'file_too_large' }); } };
  for (const [provider, limit] of [['', 500], ['agy', 500], ['codex', 30]]) {
    let message;
    const ok = await downloadRemoteFile({ wsClient, provider, filePath: 'release.apk', setActionError: (msg) => { message = msg; } });
    assert.equal(ok, false);
    assert.equal(message, `文件超过 ${limit} MB 远程下载上限`);
  }
});

test('mobile inbox remembers the last category across app restarts, even with zero items', async () => {
  await withDom(async (dom) => {
    const openInbox = () => {
      const h = makeHarness(dom, { layoutMode: 'mobile' });
      h.state.activeEngine = 'codex';
      h.state.mobileTab = 'approvals';
      h.codexCtrl.renderSidebarList();
      return h;
    };
    const selected = (h) => h.refs.sidebarList.querySelector('[role=tab][aria-selected=true]')?.textContent;
    const choose = (h, label) => Array.from(h.refs.sidebarList.querySelectorAll('[role=tab]'))
      .find((tab) => tab.textContent.startsWith(label)).click();
    let h = openInbox();
    assert.equal(selected(h), '全部 (0)');
    agyInboxFilter.save('alerts');
    for (const label of ['等待回答', '待审批', '已处理', '全部']) {
      choose(h, label);
      h.state.mobileTab = 'chats';
      h.codexCtrl.renderSidebarList();
      h = openInbox();
      await h.codexCtrl.refreshInbox();
      assert.equal(selected(h), label + ' (0)');
      assert.equal(createInitialAppState().inboxFilter, 'alerts');
    }
    choose(h, '待审批');
    const state = createInitialAppState();
    assert.equal(state.codex.inboxFilter, 'approval');
    assert.equal(state.mobileTab, 'chats');
    resetAppStateForUnpair(state, { alertManager: { reset() {} }, resetCancelConfirm() {}, setActionNotice() {} });
    assert.equal(createInitialAppState().inboxFilter, 'all');
    assert.equal(selected(openInbox()), '全部 (0)');
  });
});

test('inbox filter preferences reject unknown categories and tolerate unavailable device storage', async () => {
  await withDom((dom) => {
    dom.window.localStorage.setItem('rc:codexInboxFilter', 'dismissed');
    dom.window.localStorage.setItem('agy_remote_inbox_filter_v1', 'question');
    assert.equal(createInitialCodexState().inboxFilter, 'all');
    assert.equal(createInitialAppState().inboxFilter, 'all');
    Object.defineProperty(dom.window, 'localStorage', { configurable: true, get() { throw new Error('disabled'); } });
    assert.equal(createInitialCodexState().inboxFilter, 'all');
    assert.equal(agyInboxFilter.save('landable'), 'landable');
  });
});

test('Codex history follows the cursor and shows older threads once', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom);
    const listFirstPage = h.wsClient.codexListThreads;
    const cursors = [];
    h.wsClient.codexListThreads = async ({ cursor }) => {
      cursors.push(cursor);
      const page = await listFirstPage();
      if (!cursor) return { ...page, nextCursor: 'older' };
      assert.equal(cursor, 'older');
      return { ...page, threads: [...page.threads, { ...page.threads[0], id: 'older-chat', title: '项目旧会话' }], nextCursor: null };
    };
    h.state.activeEngine = 'codex';
    await h.codexCtrl.refreshAll();
    for (let i = 0; i < 30 && h.state.codex.threads.length < 2; i += 1) await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(cursors, ['', 'older']);
    assert.deepEqual(h.state.codex.threads.map(t => t.id), ['thr-1', 'older-chat']);
    assert.ok(h.refs.sidebarList.textContent.includes('项目旧会话'));
  });
});

test('settings engine switcher strictly isolates AGY and Codex across header, sidebar, inbox, badge, overview and queue bar', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom);
    assert.equal(h.state.activeEngine, 'agy');
    h.renderWorkspace();
    assert.equal(h.refs.brandTitle.textContent, 'AGY Studio');
    assert.equal(h.refs.inboxToggleBadge.textContent, '1');
    assert.ok(h.refs.sidebarList.textContent.includes('AGY 会话 Alpha'));
    assert.ok(!h.refs.sidebarList.textContent.includes('修复 Codex 隔离集成'));

    // Open Settings -> check .rc-engine-seg card right below .rc-more-hero
    h.state.moreMenuOpen = true;
    h.moreCtrl.render();
    const moreBody = h.refs.moreMenu.querySelector('.rc-more-body');
    const menuCards = Array.from(moreBody?.children || []).filter((el) => el.classList?.contains('rc-more-hero') || el.classList?.contains('rc-more-group'));
    assert.ok(menuCards[0]?.classList.contains('rc-more-hero'));
    const segBtns = menuCards[1]?.querySelectorAll('.rc-engine-seg-btn');
    assert.equal(segBtns?.length, 2);
    assert.equal(segBtns[0].getAttribute('data-engine-opt'), 'agy');
    assert.equal(segBtns[1].getAttribute('data-engine-opt'), 'codex');

    // Click Codex engine option
    segBtns[1].click();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(h.state.activeEngine, 'codex');
    assert.equal(dom.window.localStorage.getItem('rc:activeEngine'), 'codex');
    assert.equal(h.state.moreMenuOpen, false);
    assert.equal(h.refs.brandTitle.textContent, 'AGY Studio');
    assert.equal(h.refs.engineBadge.textContent, 'Codex');
    assert.equal(h.refs.inboxToggleBadge.textContent, '0');
    assert.ok(h.refs.inboxToggleBadge.classList.contains('rc-hidden'));
    assert.ok(h.refs.sidebarList.textContent.includes('修复 Codex 隔离集成'));
    assert.ok(!h.refs.sidebarList.textContent.includes('AGY 会话 Alpha'));
    assert.ok(h.refs.overviewPane.textContent.includes('Codex 账号额度'));
    assert.ok(h.refs.overviewPane.textContent.includes('fn-main'));
    assert.ok(!h.refs.overviewPane.textContent.includes('AGY Overview Only'));
    assert.equal(h.calls.codexEnsureStarted, 0);
    assert.ok(h.calls.codexListThreads >= 1);

    // Queue bar populated in Codex mode is wiped when switching back to AGY
    h.state.codex.selectedThreadId = 'thr-1';
    h.state.codex.queuesByThread['thr-1'] = [{ id: 'q-1', text: '排队中的消息' }];
    h.codexCtrl.syncComposerControls();
    assert.ok(!h.refs.codexQueueBar.classList.contains('rc-hidden'));
    assert.ok(h.refs.codexQueueBar.textContent.includes('排队中的消息'));

    h.codexCtrl.switchEngine('agy');
    assert.equal(h.state.activeEngine, 'agy');
    assert.equal(h.refs.brandTitle.textContent, 'AGY Studio');
    assert.ok(h.refs.codexQueueBar.classList.contains('rc-hidden'));
    assert.equal(h.refs.codexQueueBar.childElementCount, 0);
    assert.equal(h.refs.inboxToggleBadge.textContent, '1');
  });
});

test('codex timeline deduplicates streamed deltas on item completion, renders Plan/Async decorations, inline requests, and viewer docs/git', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom);
    h.codexCtrl.switchEngine('codex');
    await new Promise((r) => setTimeout(r, 20));
    await h.codexCtrl.selectThread('thr-1');
    await new Promise((r) => setTimeout(r, 20));

    // Stream delta then item/completed for same itemId -> zero duplicates
    applyCodexStreamDelta(h.state.codex, { threadId: 'thr-1', turnId: 't-2', itemId: 'msg-9', channel: 'agent_text', delta: '流式草稿' });
    let steps = getCodexVisibleSteps(h.state.codex, 'thr-1');
    assert.equal(steps.filter((s) => s.itemId === 'msg-9').length, 1);

    applyCodexItemEvent(h.state.codex, {
      threadId: 'thr-1',
      turnId: 't-2',
      phase: 'completed',
      item: { id: 'msg-9', type: 'agentMessage', text: '流式草稿完成版' },
    });
    steps = getCodexVisibleSteps(h.state.codex, 'thr-1');
    assert.equal(steps.filter((s) => s.itemId === 'msg-9').length, 1);
    assert.equal(steps.find((s) => s.itemId === 'msg-9').text, '流式草稿完成版');

    // Add live plan + diff + pending inline question
    h.codexCtrl.handleDelta({
      kind: 'codex_plan',
      data: { threadId: 'thr-1', explanation: '执行计划', plan: [{ step: '检查循环依赖', status: 'completed' }, { step: '跑全量测试', status: 'inProgress' }] },
    });
    h.codexCtrl.handleDelta({ kind: 'codex_diff', data: { threadId: 'thr-1', diff: '@@ -1 +1 @@\n+ok\n' } });
    h.codexCtrl.handleDelta({
      kind: 'codex_inbox',
      data: {
        upsert: [{
          id: 'req-q-1',
          requestId: 'req-q-1',
          threadId: 'thr-1',
          method: 'item/tool/requestUserInput',
          kind: 'question',
          state: 'pending',
          title: '需要选择模式',
          questions: [{ id: 'mode', header: '运行方式', question: '请选择', options: [{ label: 'Plan', description: '先出方案' }] }],
        }],
      },
    });

    h.codexCtrl.renderTimeline();
    assert.ok(h.refs.timeline.querySelector('.is-codex-plan'));
    assert.ok(h.refs.timeline.querySelector('.rc-codex-async-note'));
    assert.ok(h.refs.timeline.querySelector('.rc-codex-inline-host')?.textContent.includes('等待你回答'));

    // Viewer docs expose Plan.md + TurnDiff.diff and Codex Git RPC works
    const docs = h.codexCtrl.getViewerDocs('thr-1');
    assert.deepEqual(docs.map((d) => d.name), ['Plan.md', 'TurnDiff.diff']);
    await h.viewerCtrl.openGit({ projectId: 'cproj-1' });
    assert.equal(h.calls.codexFetchGitStatus.length, 1);
    assert.ok(h.refs.viewerDrawer.textContent.includes('feat/codex'));
  });
});

test('codex composer handles plan mode, busy queue/steer toggle, model catalog normalization, and context compaction metrics', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom);
    h.codexCtrl.switchEngine('codex');
    await new Promise((r) => setTimeout(r, 20));
    h.state.codex.selectedThreadId = 'thr-1';
    h.codexCtrl.syncComposerControls();

    // Model catalog normalization
    const cat = normalizeCodexModelsCatalog(h.state.codex);
    assert.equal(cat.families.length, 1);
    assert.equal(cat.selected.value, 'gpt-5.4::high');
    assert.equal(cat.families[0].variants[2].displayEffort, 'High');

    // Toggle Plan mode & Permission mode inside "+" attachment & Codex options popover; footer displays compact status pills (计划 / 排队 / 引导)
    assert.equal(h.refs.composerFooter.querySelector('.rc-codex-mode-pill'), null);
    assert.equal(h.refs.composerFooter.querySelector('.rc-codex-busy-btn'), null);
    assert.equal(h.refs.composerFooter.querySelector('[data-codex-state="plan"]'), null);
    assert.equal(h.refs.composerFooter.querySelector('[data-codex-state="queue"]')?.textContent, '排队');
    const attachBtn = h.refs.composerFooter.querySelector('.rc-attach-btn');
    assert.ok(attachBtn);
    assert.equal(attachBtn.getAttribute('data-plan'), 'false');
    attachBtn.click();
    assert.equal(h.refs.attachPopover.dataset.open, 'true');
    const popLabels = Array.from(h.refs.attachPopover.querySelectorAll('.rc-attach-menu-item')).map((x) => x.textContent);
    assert.ok(popLabels.some((t) => t.includes('相机')) && popLabels.some((t) => t.includes('图片')) && popLabels.some((t) => t.includes('文件')));
    const planOpt = h.refs.attachPopover.querySelector('[data-codex-opt="plan"]');
    const permOpt = h.refs.attachPopover.querySelector('[data-codex-opt="perm"]');
    assert.ok(planOpt && permOpt);
    assert.equal(planOpt.getAttribute('aria-pressed'), 'false');
    planOpt.click();
    assert.equal(h.state.codex.planModeByThread['thr-1'], true);
    assert.equal(h.calls.codexUpdateSettings.at(-1)?.collaborationMode?.mode, 'plan');
    assert.equal(h.refs.composerFooter.querySelector('.rc-attach-btn')?.getAttribute('data-plan'), 'true');
    assert.equal(h.refs.composerFooter.querySelector('[data-codex-state="plan"]')?.textContent, '计划');

    // Toggle thread permission mode -> calls codexUpdateSettings with camelCase sandboxPolicy
    h.refs.composerFooter.querySelector('.rc-attach-btn').click();
    h.refs.attachPopover.querySelector('[data-codex-opt="perm"]').click();
    assert.equal(h.codexCtrl.getThreadPermissionMode('thr-1'), 'full-access');
    assert.equal(h.calls.codexUpdateSettings.at(-1)?.permissionMode, 'full-access');
    assert.equal(h.calls.codexUpdateSettings.at(-1)?.approvalPolicy, 'never');
    assert.deepEqual(h.calls.codexUpdateSettings.at(-1)?.sandboxPolicy, { type: 'dangerFullAccess' });

    // Even when 6 media items (default limit) are attached, "+" stays enabled for Codex options while 3 attachment rows are disabled
    h.state.codex.draftMedia = Array.from({ length: 6 }, (_, i) => ({ id: `m-${i}`, kind: 'image', name: `${i}.png`, previewUrl: 'data:image/png;base64,AAAA' }));
    h.codexCtrl.syncComposerControls();
    const attachFullBtn = h.refs.composerFooter.querySelector('.rc-attach-btn');
    assert.equal(attachFullBtn?.disabled, false);
    attachFullBtn.click();
    assert.equal(h.refs.attachPopover.querySelector('[data-attach-kind="image"]')?.disabled, true);
    assert.equal(h.refs.attachPopover.querySelector('[data-codex-opt="perm"]')?.disabled, false);
    attachFullBtn.click();
    h.state.codex.draftMedia = [];
    h.codexCtrl.syncComposerControls();

    // Simulate active turn -> sendDraft defaults to queue & sends explicit thread permissionPolicy, and attach popover exposes busy queue/steer toggle
    applyCodexTurnEvent(h.state.codex, { threadId: 'thr-1', phase: 'started', turn: { id: 'turn-live', status: 'inProgress' } });
    h.codexCtrl.syncComposerControls();
    assert.equal(h.refs.sendBtn.textContent, '排队');
    h.refs.composerFooter.querySelector('.rc-attach-btn').click();
    const busyOptBefore = h.refs.attachPopover.querySelector('[data-codex-opt="busy"]');
    assert.ok(busyOptBefore);
    assert.equal(busyOptBefore.getAttribute('aria-pressed'), 'false');
    assert.ok(busyOptBefore.textContent.includes('排队'));
    h.refs.composerFooter.querySelector('.rc-attach-btn').click();

    h.codexCtrl.handleDraftInput('顺便补一个单测');
    await h.codexCtrl.sendDraft();
    assert.equal(h.calls.codexSendMessage.at(-1)?.sendMode, 'queue');
    assert.equal(h.calls.codexSendMessage.at(-1)?.collaborationMode?.mode, 'plan');
    assert.equal(h.calls.codexSendMessage.at(-1)?.permissionMode, 'full-access');
    assert.deepEqual(h.calls.codexSendMessage.at(-1)?.sandboxPolicy, { type: 'dangerFullAccess' });
    assert.equal(h.state.codex.queuesByThread['thr-1'].length, 1);

    // Switch busy mode to steer via attach popover option
    h.refs.composerFooter.querySelector('.rc-attach-btn').click();
    const busyOpt = h.refs.attachPopover.querySelector('[data-codex-opt="busy"]');
    assert.ok(busyOpt);
    busyOpt.click();
    assert.equal(h.state.codex.busySendMode, 'steer');
    assert.equal(h.refs.sendBtn.textContent, '引导');
    assert.equal(h.refs.composerFooter.querySelector('[data-codex-state="steer"]')?.textContent, '引导');
    assert.equal(h.refs.composerFooter.querySelector('[data-codex-state="queue"]'), null);
    h.codexCtrl.handleDraftInput('改用只读模式');
    await h.codexCtrl.sendDraft();
    assert.equal(h.calls.codexSendMessage.at(-1)?.sendMode, 'steer');
    assert.equal(h.calls.codexSendMessage.at(-1)?.expectedTurnId, 'turn-live');

    // Quick-toggle status pills directly in footer: 引导 -> 排队, 计划 -> 关闭
    h.refs.composerFooter.querySelector('[data-codex-state="steer"]').click();
    assert.equal(h.state.codex.busySendMode, 'queue');
    assert.equal(h.refs.composerFooter.querySelector('[data-codex-state="queue"]')?.textContent, '排队');
    h.refs.composerFooter.querySelector('[data-codex-state="plan"]').click();
    assert.equal(h.state.codex.planModeByThread['thr-1'], false);
    assert.equal(h.refs.composerFooter.querySelector('[data-codex-state="plan"]'), null);

    // Context metrics & compact
    const metrics = buildCodexContextMetrics({ modelContextWindow: 200000, last: { totalTokens: 60000, inputTokens: 50000, cachedInputTokens: 25000 } });
    assert.equal(metrics.ctxPct, 30);
    assert.equal(metrics.ctxRatioStr, '60k / 200k');

    // Model IDs containing '::' (e.g. relay models) preserve full ID on selectModelOption
    h.state.codex.models = [
      ...h.state.codex.models,
      { id: 'aimami_relay_9ca06638e0::deepseek-v4.1-flash-1017', model: 'aimami_relay_9ca06638e0::deepseek-v4.1-flash-1017', displayName: 'ds', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
      { id: 'relay::plain-no-effort', model: 'relay::plain-no-effort', displayName: 'plain', supportedReasoningEfforts: [] },
    ];
    await h.codexCtrl.selectModelOption({ model: 'aimami_relay_9ca06638e0::deepseek-v4.1-flash-1017::high', customLabel: 'ds (High)' });
    assert.equal(h.calls.codexUpdateSettings.at(-1)?.model, 'aimami_relay_9ca06638e0::deepseek-v4.1-flash-1017');
    assert.equal(h.calls.codexUpdateSettings.at(-1)?.effort, 'high');

    await h.codexCtrl.selectModelOption({ model: 'relay::plain-no-effort', customLabel: 'plain' });
    assert.equal(h.calls.codexUpdateSettings.at(-1)?.model, 'relay::plain-no-effort');
    assert.equal(h.calls.codexUpdateSettings.at(-1)?.effort, undefined);
  });
});

test('codex inbox modal, badge isolation, answer submit & jump back to thread', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom);
    h.codexCtrl.switchEngine('codex');
    await new Promise((r) => setTimeout(r, 20));

    mergeCodexInboxDelta(h.state.codex, {
      items: [
        {
          id: 'appr-1',
          requestId: 'appr-1',
          threadId: 'thr-1',
          itemId: 'item-cmd-1',
          method: 'item/commandExecution/requestApproval',
          kind: 'approval',
          state: 'pending',
          title: '命令执行审批',
          command: 'npm test',
        },
        {
          id: 'q-done',
          requestId: 'q-done',
          threadId: 'thr-1',
          method: 'item/tool/requestUserInput',
          kind: 'question',
          state: 'answered',
          title: '已处理提问',
        },
      ],
    });
    assert.equal(computeCodexInboxBadgeCount(h.state.codex), 1);

    h.state.inboxOpen = true;
    h.codexCtrl.renderDecisionInbox();
    assert.equal(h.refs.inboxToggleBadge.textContent, '1');
    assert.ok(h.refs.inboxHost.querySelector('.rc-inbox-backdrop > .rc-inbox-modal'));

    // Click "仅本次允许" inside Liquid Glass modal
    const approveOnce = Array.from(h.refs.inboxHost.querySelectorAll('button')).find((b) => b.textContent.includes('仅本次允许'));
    assert.ok(approveOnce);
    approveOnce.click();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(h.calls.codexRespondInbox.length, 1);
    assert.equal(h.calls.codexRespondInbox[0].decision, 'accept');
    assert.equal(computeCodexInboxBadgeCount(h.state.codex), 0);
    assert.equal(h.state.inboxOpen, false);
    assert.equal(h.state.codex.selectedThreadId, 'thr-1');
  });
});

test('remote/pwa/src static ESM import graph has zero cycles including new Codex & settings modules', () => {
  const srcDir = path.join(REPO_ROOT, 'remote', 'pwa', 'src');
  const files = fs.readdirSync(srcDir).filter((f) => f.endsWith('.mjs')).map((f) => path.join(srcDir, f));
  const adj = new Map();
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const deps = [];
    for (const m of text.matchAll(/(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+)['"]/g)) {
      const target = path.resolve(path.dirname(file), m[1]);
      if (fs.existsSync(target)) deps.push(target);
    }
    adj.set(file, deps);
  }
  const color = new Map();
  const stack = [];
  function dfs(node) {
    color.set(node, 1);
    stack.push(node);
    for (const dep of adj.get(node) || []) {
      if (color.get(dep) === 1) {
        const idx = stack.indexOf(dep);
        assert.fail(`Static import cycle detected: ${stack.slice(idx).concat(dep).map((p) => path.basename(p)).join(' -> ')}`);
      }
      if (!color.get(dep)) dfs(dep);
    }
    stack.pop();
    color.set(node, 2);
  }
  for (const f of files) if (!color.get(f)) dfs(f);
});

test('Codex action sheet renders Codex Desktop groups & move-project subview while preserving AGY 5-item sheet', async () => {
  await withDom(async (dom) => {
    const modal = dom.window.document.createElement('div');
    dom.window.document.body.appendChild(modal);

    // 1. AGY mode preserves exact 5 items
    const agyConvo = { id: 'agy-1', title: 'AGY Chat', pinned: false, cwd: 'C:/work/agy' };
    renderConvoActionSheet(modal, { open: true, convo: agyConvo, engine: 'agy', canWrite: true, online: true });
    assert.match(modal.querySelector('[data-act="copy-id"]').textContent, /复制对话 ID/);
    assert.deepEqual(
      Array.from(modal.querySelectorAll('[data-act]')).map((b) => b.getAttribute('data-act')),
      ['pin', 'rename', 'copy-id', 'copy-transcript', 'archive']
    );

    // 2. Codex mode renders all Codex Desktop items in exact group order (with cwd)
    const codexConvo = { id: 'thr-1', title: 'Codex Chat', pinned: false, unread: false, projectId: 'cproj-1', cwd: 'C:/repo/codex-app' };
    const projects = [
      { id: 'cproj-1', name: 'CodexApp' },
      { id: 'cproj-2', name: 'SecondApp' },
    ];
    renderConvoActionSheet(modal, {
      open: true, convo: codexConvo, engine: 'codex', projects, canWrite: true, online: true, isUnread: false,
    });
    assert.deepEqual(
      Array.from(modal.querySelectorAll('[data-act]')).map((b) => b.getAttribute('data-act')),
      ['rename', 'pin', 'unread', 'move-project', 'fork', 'copy-transcript', 'copy-cwd', 'copy-id', 'archive', 'delete']
    );
    assert.equal(modal.querySelector('[data-act="unread"]').textContent.includes('标记为未读'), true);
    assert.equal(modal.querySelector('[data-act="delete"]').classList.contains('is-danger'), true);

    // Without cwd, copy-cwd is omitted; when confirmArchive/confirmDelete/isUnread set, labels reflect state
    renderConvoActionSheet(modal, {
      open: true, convo: { ...codexConvo, cwd: '' }, engine: 'codex', projects, canWrite: true, online: true,
      isUnread: true, confirmArchive: true, confirmDelete: true,
    });
    assert.equal(modal.querySelector('[data-act="copy-cwd"]'), null);
    assert.equal(modal.querySelector('[data-act="unread"]').textContent.includes('标记为已读'), true);
    assert.equal(modal.querySelector('[data-act="archive"]').textContent.includes('确认归档？'), true);
    assert.equal(modal.querySelector('[data-act="delete"]').textContent.includes('确认永久删除？（不可恢复）'), true);

    // 3. Move-project subview renders unassign option + projects with current checkmark + back button
    let chosenProj = null;
    let backedOut = false;
    renderConvoActionSheet(modal, {
      open: true, convo: codexConvo, engine: 'codex', projects, canWrite: true, online: true, moveProjectMode: true,
      onCommitMoveProject: (pid) => { chosenProj = pid; },
      onCancelMoveProject: () => { backedOut = true; },
    });
    assert.match(modal.querySelector('.rc-convo-sheet-title')?.textContent || '', /移动到项目/);
    const projBtns = Array.from(modal.querySelectorAll('[data-act="move-project-item"]'));
    assert.equal(projBtns.length, 3);
    assert.equal(projBtns[0].getAttribute('data-project-id'), '');
    assert.equal(projBtns[1].getAttribute('aria-current'), 'true');
    assert.match(projBtns[1].textContent, /✓/);
    projBtns[2].click();
    assert.equal(chosenProj, 'cproj-2');
    modal.querySelector('[data-act="move-project-back"]').click();
    assert.equal(backedOut, true);
  });
});

test('Codex action sheet controller wires unread badge, moveProject, forkThread, copyCwd & 2-step deleteThread', async () => {
  await withDom(async (dom) => {
    const copiedTexts = [];
    const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText: async (txt) => { copiedTexts.push(txt); } } },
    });
    try {

    const h = makeHarness(dom);
    let liveThreads = [
      {
        id: 'thr-1',
        title: '修复 Codex 隔离集成',
        preview: '正在测试 Codex 独立线程',
        projectId: 'cproj-1',
        projectName: 'CodexApp',
        cwd: 'C:/repo/codex-app',
        status: 'IDLE',
        stepCount: 2,
        lastModifiedTime: 1700000005000,
        pinned: false,
        unread: false,
      },
    ];
    const projects = [
      { id: 'cproj-1', name: 'CodexApp', rootPath: 'C:/repo/codex-app', shortPath: 'repo/codex-app' },
      { id: 'cproj-2', name: 'SideApp', rootPath: 'C:/repo/side-app', shortPath: 'repo/side-app' },
    ];
    h.wsClient.codexListProjects = async () => ({ ok: true, projects });
    h.wsClient.codexListThreads = async () => ({ ok: true, projects, threads: liveThreads.map((t) => ({ ...t })) });
    h.wsClient.codexAnnotateThread = async (tid, patch) => {
      h.calls.codexAnnotateThread.push({ tid, patch });
      liveThreads = liveThreads.map((t) => (t.id === tid ? { ...t, ...patch } : t));
      return { ok: true };
    };
    h.wsClient.codexForkThread = async (tid) => {
      h.calls.codexForkThread.push(tid);
      const forked = {
        id: 'thr-fork-1', title: '分支会话', preview: '分支', projectId: 'cproj-1', projectName: 'CodexApp',
        cwd: 'C:/repo/codex-app', status: 'IDLE', stepCount: 2, lastModifiedTime: 1700000009000, pinned: false, unread: false,
      };
      liveThreads = [forked, ...liveThreads];
      return { ok: true, thread: forked };
    };
    h.wsClient.codexDeleteThread = async (tid) => {
      h.calls.codexDeleteThread.push(tid);
      liveThreads = liveThreads.filter((t) => t.id !== tid);
      return { ok: true, threadId: tid };
    };

    let sheetCtrl = null;
    const codexCtrl = createCodexController({
      state: h.state,
      getRefs: () => h.refs,
      getWsClient: () => h.wsClient,
      canSteer: () => true,
      getLayoutMode: () => 'desktop',
      applyLayoutAttrs: () => {},
      getMobileHistory: () => null,
      getViewerCtrl: () => h.viewerCtrl,
      getConvoActionSheet: () => sheetCtrl,
      setActionNotice: (msg) => { h.state.actionNotice = msg; },
      renderWorkspace: () => {
        codexCtrl.renderTopStatus();
        codexCtrl.renderOverview();
        codexCtrl.renderFilterChips();
        codexCtrl.renderSidebarList();
        codexCtrl.renderTimeline();
      },
      renderMoreMenu: () => h.moreCtrl.render(),
    });
    const actions = createConvoActionHandlers({
      state: h.state,
      getWsClient: () => h.wsClient,
      canSteer: () => true,
      getActiveEngine: () => h.state.activeEngine,
      getCodexCtrl: () => codexCtrl,
      createIdempotencyKey: () => 'idem-1',
      setActionNotice: (msg) => { h.state.actionNotice = msg; },
      syncComposerControls: () => codexCtrl.syncComposerControls(),
      renderDetailTimeline: () => codexCtrl.renderTimeline(),
      fetchAndRenderSnapshot: () => {},
      refreshAllData: () => {},
    });
    sheetCtrl = createConvoActionSheetController({
      state: h.state,
      getRefs: () => h.refs,
      canSteer: () => true,
      getActiveEngine: () => h.state.activeEngine,
      getCodexThreads: () => h.state.codex.threads,
      getCodexProjects: () => h.state.codex.projects,
      isCodexOnline: () => codexCtrl.isOnline(),
      handleAnnotateConvo: actions.handleAnnotateConvo,
      handleCopyConvoId: actions.handleCopyConvoId,
      handleCopyConvoTranscript: actions.handleCopyConvoTranscript,
      handleForkConvo: (cid) => codexCtrl.forkThread(cid),
      handleDeleteConvo: (cid) => codexCtrl.deleteThread(cid),
      handleCopyCwd: (c) => codexCtrl.copyCwd(c),
      isConvoUnread: (c) => codexCtrl.isThreadUnread(c),
      handleToggleUnread: (cid, next) => codexCtrl.toggleUnread(cid, next),
      handleMoveProject: (cid, pid) => codexCtrl.moveProject(cid, pid),
    });

    h.state.activeEngine = 'codex';
    await codexCtrl.refreshAll();

    // 1. Mark unread -> shows green unread dot & project unread badge in sidebar
    sheetCtrl.open('thr-1');
    h.refs.convoActionModal.querySelector('[data-act="unread"]').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(h.calls.codexAnnotateThread.at(-1), { tid: 'thr-1', patch: { unread: true } });
    assert.ok(h.refs.sidebarList.querySelector('.rc-convo-dot[data-unread="true"]'));
    assert.match(h.refs.sidebarList.querySelector('.rc-proj-unread-badge')?.textContent || '', /1 未读/);

    // 2. Copy cwd
    sheetCtrl.open('thr-1');
    h.refs.convoActionModal.querySelector('[data-act="copy-cwd"]').click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(copiedTexts.at(-1), 'C:/repo/codex-app');
    assert.equal(h.state.actionNotice, '已复制工作目录');

    sheetCtrl.open('thr-1');
    const copyLink = h.refs.convoActionModal.querySelector('[data-act="copy-id"]');
    assert.match(copyLink.textContent, /复制深度链接/);
    copyLink.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(copiedTexts.at(-1), 'codex://threads/thr-1');
    assert.equal(h.state.actionNotice, '已复制深度链接');

    // 3. Move to project cproj-2 via subview
    sheetCtrl.open('thr-1');
    h.refs.convoActionModal.querySelector('[data-act="move-project"]').click();
    h.refs.convoActionModal.querySelector('[data-act="move-project-item"][data-project-id="cproj-2"]').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(h.calls.codexAnnotateThread.at(-1), { tid: 'thr-1', patch: { projectId: 'cproj-2' } });
    assert.equal(h.state.codex.threads.find((t) => t.id === 'thr-1')?.projectId, 'cproj-2');

    // 4. Fork thread refreshes list and navigates to thr-fork-1
    sheetCtrl.open('thr-1');
    h.refs.convoActionModal.querySelector('[data-act="fork"]').click();
    await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(h.calls.codexForkThread, ['thr-1']);
    assert.equal(h.state.codex.selectedThreadId, 'thr-fork-1');
    assert.ok(h.state.codex.threads.some((t) => t.id === 'thr-fork-1'));

    // 5. 2-step permanent delete removes selected thread thr-fork-1
    sheetCtrl.open('thr-fork-1');
    h.refs.convoActionModal.querySelector('[data-act="delete"]').click();
    assert.equal(h.calls.codexDeleteThread.length, 0);
    assert.match(h.refs.convoActionModal.querySelector('[data-act="delete"]').textContent, /确认永久删除/);
    h.refs.convoActionModal.querySelector('[data-act="delete"]').click();
    await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(h.calls.codexDeleteThread, ['thr-fork-1']);
    assert.equal(h.state.codex.threads.some((t) => t.id === 'thr-fork-1'), false);
    assert.equal(h.state.codex.selectedThreadId, '');
    } finally {
      if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc);
    }
  });
});

test('codex new chat switches immediately without waiting for pending codexListThreads, renders optimistic prompt, dedups real userMessage & streams delta', async () => {
  await withDom(async (dom) => {
    const newTid = 'thr-nonblocking-1';
    const turnId = 'turn-nonblocking-1';
    let mh = null;
    const h = makeHarness(dom, { layoutMode: 'mobile', getMobileHistory: () => mh });
    mh = createMobileHistoryController({
      state: h.state,
      getLayoutMode: () => 'mobile',
      onNavigateToList: () => {},
      onNavigateToDetail: () => {},
      onCloseOverlays: () => {},
      onCloseModal: () => {
        h.state.newChatOpen = false;
        h.codexCtrl.renderNewChat();
      },
    });
    h.state.activeEngine = 'codex';
    h.state.codex.hostAttached = true;
    h.state.codex.projects = [{ id: 'cproj-1', name: 'CodexApp', rootPath: 'C:/repo/codex-app', shortPath: 'repo/codex-app' }];

    h.wsClient.codexCreateThread = async (payload) => {
      h.calls.codexCreateThread.push(payload);
      return {
        ok: true,
        thread: {
          id: newTid,
          title: payload.text,
          preview: payload.text,
          projectId: payload.projectId,
          status: 'running',
          isRunning: true,
          activeTurnId: turnId,
        },
        turn: { id: turnId, status: 'inProgress' },
      };
    };
    // Simulate slow full pagination that never resolves
    h.wsClient.codexListThreads = () => new Promise(() => {});
    h.wsClient.codexFetchSnapshot = async (tid) => {
      h.calls.codexFetchSnapshot.push(tid);
      return { ok: true, activeTurnId: turnId, thread: { id: tid, isRunning: true }, steps: [], queue: [] };
    };

    h.codexCtrl.openNewChat('cproj-1');
    assert.equal(h.state.newChatOpen, true);
    const textarea = h.refs.newChatModal.querySelector('.rc-modal-textarea');
    assert.ok(textarea);
    textarea.value = '首条非阻塞指令';
    textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    const submitBtn = h.refs.newChatModal.querySelector('.rc-new-chat-submit');
    assert.equal(submitBtn.disabled, false);
    submitBtn.click();

    await new Promise((r) => setTimeout(r, 25));

    // Modal closed & navigated immediately even though codexListThreads is still pending
    assert.equal(h.state.newChatOpen, false);
    assert.ok(h.refs.newChatModal.classList.contains('rc-hidden'));
    assert.equal(h.refs.newChatModal.childElementCount, 0);
    assert.equal(h.state.mobileView, 'detail');
    assert.equal(h.state.codex.selectedThreadId, newTid);

    // Timeline immediately renders optimistic user message (not blank, not loading skeleton)
    assert.equal(h.refs.timeline.querySelector('.rc-loading-shell'), null);
    const countUserMsgs = () =>
      Array.from(h.refs.timeline.querySelectorAll('.rc-step')).filter((node) => node.textContent.includes('首条非阻塞指令')).length;
    assert.equal(countUserMsgs(), 1);

    // Real userMessage completed event replaces optimistic message without duplication
    h.codexCtrl.handleDelta({
      kind: 'codex_item',
      data: {
        threadId: newTid,
        turnId,
        phase: 'completed',
        item: { id: 'item-u-real', type: 'userMessage', content: [{ type: 'text', text: '首条非阻塞指令' }] },
      },
    });
    assert.equal(countUserMsgs(), 1);
    assert.equal(
      getCodexVisibleSteps(h.state.codex, newTid).filter((s) => s.type === 'USER_INPUT').length,
      1
    );

    // Streaming delta renders live reply text immediately
    h.codexCtrl.handleDelta({
      kind: 'codex_stream',
      data: { threadId: newTid, turnId, itemId: 'item-a-live', channel: 'agentMessage', delta: '实时流式回复片段' },
    });
    assert.ok(h.refs.timeline.textContent.includes('实时流式回复片段'));
  });
});

test('applyCodexSnapshot + getCodexVisibleSteps preserves optimistic user message on empty active snapshot and keeps inProgress assistant steps streamable', () => {
  const codex = createInitialCodexState();
  const tid = 'thr-opt-snap';
  const turnId = 'turn-opt-1';

  codex.snapshots[tid] = {
    threadId: tid,
    steps: [
      {
        itemId: 'opt-u-1',
        turnId,
        idx: 0,
        type: 'USER_INPUT',
        codexKind: 'userMessage',
        text: '保留乐观消息',
        status: 'DONE',
        optimistic: true,
      },
    ],
    activeTurnId: turnId,
    turnActive: true,
    status: 'RUNNING',
  };

  // Active turn empty snapshot must preserve optimistic user message
  applyCodexSnapshot(codex, tid, { activeTurnId: turnId, turnActive: true, steps: [] });
  let steps = getCodexVisibleSteps(codex, tid);
  assert.equal(steps.length, 1);
  assert.equal(steps[0].optimistic, true);
  assert.equal(steps[0].text, '保留乐观消息');

  // Snapshot with an inProgress assistant step must NOT be treated as DONE or drop subsequent codex_stream deltas
  applyCodexSnapshot(codex, tid, {
    activeTurnId: turnId,
    turnActive: true,
    steps: [
      { itemId: 'u-real', turnId, type: 'userMessage', content: [{ type: 'text', text: '保留乐观消息' }] },
      { itemId: 'a-inprog', turnId, type: 'agentMessage', status: 'inProgress', text: '' },
    ],
  });
  applyCodexStreamDelta(codex, {
    threadId: tid,
    turnId,
    itemId: 'a-inprog',
    channel: 'agentMessage',
    delta: '流式增量不被丢弃',
  });
  steps = getCodexVisibleSteps(codex, tid);
  const assistantStep = steps.find((s) => s.itemId === 'a-inprog');
  assert.ok(assistantStep);
  assert.equal(assistantStep.isStreaming, true);
  assert.equal(assistantStep.text, '流式增量不被丢弃');
});

test('createMobileHistoryController.enterDetail uses replaceState when transitioning directly from modal state', async () => {
  await withDom(async (dom) => {
    const calls = [];
    let currentHistoryState = { rcView: 'modal', fromView: 'list', cid: '' };
    const origDesc = Object.getOwnPropertyDescriptor(dom.window, 'history');
    Object.defineProperty(dom.window, 'history', {
      configurable: true,
      value: {
        get state() {
          return currentHistoryState;
        },
        pushState(st, title, url = '') {
          currentHistoryState = st;
          calls.push({ method: 'pushState', st, title, url });
        },
        replaceState(st, title, url = '') {
          currentHistoryState = st;
          calls.push({ method: 'replaceState', st, title, url });
        },
        back() {},
      },
    });
    try {
      const mh = createMobileHistoryController({
        state: { mobileView: 'list', selectedId: '' },
        getLayoutMode: () => 'mobile',
        onNavigateToList: () => {},
        onNavigateToDetail: () => {},
        onCloseOverlays: () => {},
        onCloseModal: () => {},
      });

      mh.enterDetail('thr-from-modal');
      assert.equal(calls.length, 1);
      assert.equal(calls[0].method, 'replaceState');
      assert.deepEqual(calls[0].st, { rcView: 'detail', cid: 'thr-from-modal' });

      // Contrast: from 'list' state it pushes a new history entry
      currentHistoryState = { rcView: 'list' };
      mh.enterDetail('thr-from-list');
      assert.equal(calls.length, 2);
      assert.equal(calls[1].method, 'pushState');
      assert.deepEqual(calls[1].st, { rcView: 'detail', cid: 'thr-from-list' });
    } finally {
      if (origDesc) Object.defineProperty(dom.window, 'history', origDesc);
    }
  });
});

test('Codex auto-unread lights dot/pinned/project badges on turn & summary completion, clears on open/resume, and supports manual toggle', async () => {
  await withDom(async (dom) => {
    let liveThreads = [
      { id: 'thr-active', title: '当前查看会话', preview: 'a', projectId: 'cproj-1', projectName: 'CodexApp', status: 'IDLE', stepCount: 5, lastModifiedTime: 1700000010000, pinned: false, unread: false },
      { id: 'thr-bg', title: '后台完成会话', preview: 'b', projectId: 'cproj-1', projectName: 'CodexApp', status: 'IDLE', stepCount: 10, lastModifiedTime: 1700000009000, pinned: false, unread: false },
      { id: 'thr-pin', title: '置顶运行会话', preview: 'p', projectId: 'cproj-1', projectName: 'CodexApp', status: 'RUNNING', turnActive: true, isRunning: true, stepCount: 4, lastModifiedTime: 1700000008000, pinned: true, unread: false },
      { id: 'thr-srv', title: '服务端未读会话', preview: 's', projectId: 'cproj-2', projectName: 'SideApp', status: 'IDLE', stepCount: 7, lastModifiedTime: 1700000007000, pinned: false, unread: true },
    ];
    const projects = [
      { id: 'cproj-1', name: 'CodexApp', rootPath: 'C:/repo/codex-app', shortPath: 'repo/codex-app' },
      { id: 'cproj-2', name: 'SideApp', rootPath: 'C:/repo/side-app', shortPath: 'repo/side-app' },
    ];
    const h = makeHarness(dom);
    let sheetCtrl = null;
    const codexCtrl = createCodexController({
      state: h.state,
      getRefs: () => h.refs,
      getWsClient: () => h.wsClient,
      canSteer: () => true,
      getLayoutMode: () => 'desktop',
      applyLayoutAttrs: () => {},
      getMobileHistory: () => null,
      getViewerCtrl: () => h.viewerCtrl,
      getConvoActionSheet: () => sheetCtrl,
      setActionNotice: (msg) => { h.state.actionNotice = msg; },
      renderWorkspace: () => {
        codexCtrl.renderTopStatus();
        codexCtrl.renderOverview();
        codexCtrl.renderFilterChips();
        codexCtrl.renderSidebarList();
        codexCtrl.renderTimeline();
      },
      renderMoreMenu: () => h.moreCtrl.render(),
    });
    const actions = createConvoActionHandlers({
      state: h.state,
      getWsClient: () => h.wsClient,
      canSteer: () => true,
      getActiveEngine: () => h.state.activeEngine,
      getCodexCtrl: () => codexCtrl,
      createIdempotencyKey: () => 'idem-u',
      setActionNotice: (msg) => { h.state.actionNotice = msg; },
      syncComposerControls: () => codexCtrl.syncComposerControls(),
      renderDetailTimeline: () => codexCtrl.renderTimeline(),
      fetchAndRenderSnapshot: () => {},
      refreshAllData: () => {},
    });
    sheetCtrl = createConvoActionSheetController({
      state: h.state,
      getRefs: () => h.refs,
      canSteer: () => true,
      getActiveEngine: () => h.state.activeEngine,
      getCodexThreads: () => h.state.codex.threads,
      getCodexProjects: () => h.state.codex.projects,
      isCodexOnline: () => codexCtrl.isOnline(),
      handleAnnotateConvo: actions.handleAnnotateConvo,
      handleCopyConvoId: actions.handleCopyConvoId,
      handleCopyConvoTranscript: actions.handleCopyConvoTranscript,
      isConvoUnread: (c) => codexCtrl.isThreadUnread(c),
      handleToggleUnread: (cid, next) => codexCtrl.toggleUnread(cid, next),
      handleMoveProject: (cid, pid) => codexCtrl.moveProject(cid, pid),
    });

    h.wsClient.codexListProjects = async () => ({ ok: true, projects });
    h.wsClient.codexListThreads = async () => ({ ok: true, projects, threads: liveThreads.map((t) => ({ ...t })) });
    h.wsClient.codexAnnotateThread = async (tid, patch) => {
      h.calls.codexAnnotateThread.push({ tid, patch });
      liveThreads = liveThreads.map((t) => (t.id === tid ? { ...t, ...patch } : t));
      return { ok: true };
    };

    h.state.activeEngine = 'codex';
    await codexCtrl.refreshAll();
    await codexCtrl.selectThread('thr-active');
    await new Promise((r) => setTimeout(r, 15));

    const findRow = (title) => Array.from(h.refs.sidebarList.querySelectorAll('.rc-convo-item')).find((el) => el.textContent.includes(title));
    const findProjHeader = (name) => Array.from(h.refs.sidebarList.querySelectorAll('.rc-proj-group-head')).find((el) => el.textContent.includes(name));

    // 1. codex_turn completed on viewed thread does NOT mark unread; on non-viewed thread lights green dot & project badge
    codexCtrl.handleDelta({ kind: 'codex_turn', data: { threadId: 'thr-active', phase: 'completed', turn: { id: 't-a', status: 'completed' } } });
    assert.equal(findRow('当前查看会话')?.querySelector('.rc-convo-dot')?.getAttribute('data-unread'), 'false');

    codexCtrl.handleDelta({ kind: 'codex_turn', data: { threadId: 'thr-bg', phase: 'completed', turn: { id: 't-b', status: 'completed' } } });
    assert.equal(findRow('后台完成会话')?.querySelector('.rc-convo-dot')?.getAttribute('data-unread'), 'true');
    assert.equal(findProjHeader('CodexApp')?.querySelector('.rc-proj-unread-badge')?.textContent, '1 未读');
    assert.equal(codexCtrl.isThreadUnread('thr-bg'), true);

    // Action sheet reflects auto-completed unread even before server unread=true
    sheetCtrl.open('thr-bg');
    assert.ok(h.refs.convoActionModal.querySelector('[data-act="unread"]')?.textContent.includes('标记为已读'));
    sheetCtrl.close();

    // 2. codex_summaries running -> idle on pinned thread lights dot & pinned "未读" badge
    codexCtrl.handleDelta({
      kind: 'codex_summaries',
      data: { changed: [{ id: 'thr-pin', status: 'idle', turnActive: false, isRunning: false }] },
    });
    const pinRow = findRow('置顶运行会话');
    assert.equal(pinRow?.querySelector('.rc-convo-dot')?.getAttribute('data-unread'), 'true');
    assert.equal(pinRow?.querySelector('.rc-pinned-badges .rc-proj-unread-badge')?.textContent, '未读');

    // 3. Selecting thr-bg or thr-srv clears local unread & syncs codexAnnotateThread(false) so desktop unread is cleared too
    const beforeAnnotate = h.calls.codexAnnotateThread.length;
    await codexCtrl.selectThread('thr-bg');
    assert.equal(findRow('后台完成会话')?.querySelector('.rc-convo-dot')?.getAttribute('data-unread'), 'false');
    assert.equal(h.calls.codexAnnotateThread.length, beforeAnnotate + 1);
    assert.deepEqual(h.calls.codexAnnotateThread.at(-1), { tid: 'thr-bg', patch: { unread: false } });

    await codexCtrl.selectThread('thr-srv');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(findRow('服务端未读会话')?.querySelector('.rc-convo-dot')?.getAttribute('data-unread'), 'false');
    assert.deepEqual(h.calls.codexAnnotateThread.at(-1), { tid: 'thr-srv', patch: { unread: false } });

    // 4. Manual toggleUnread works in both directions even while thr-srv is selected
    await codexCtrl.toggleUnread('thr-srv', true);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(findRow('服务端未读会话')?.querySelector('.rc-convo-dot')?.getAttribute('data-unread'), 'true');
    assert.equal(codexCtrl.isThreadUnread('thr-srv'), true);

    await codexCtrl.toggleUnread('thr-srv', false);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(findRow('服务端未读会话')?.querySelector('.rc-convo-dot')?.getAttribute('data-unread'), 'false');
    assert.equal(codexCtrl.isThreadUnread('thr-srv'), false);

    // 5. Turn completion while document is hidden marks selected thread unread; handleResume() clears it
    const origVisDesc = Object.getOwnPropertyDescriptor(dom.window.document, 'visibilityState');
    Object.defineProperty(dom.window.document, 'visibilityState', { configurable: true, value: 'hidden' });
    codexCtrl.handleDelta({ kind: 'codex_turn', data: { threadId: 'thr-srv', phase: 'completed', turn: { id: 't-hid', status: 'completed' } } });
    assert.equal(findRow('服务端未读会话')?.querySelector('.rc-convo-dot')?.getAttribute('data-unread'), 'true');
    Object.defineProperty(dom.window.document, 'visibilityState', { configurable: true, value: 'visible' });
    const snapBeforeResume = h.calls.codexFetchSnapshot.length;
    codexCtrl.handleResume();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(findRow('服务端未读会话')?.querySelector('.rc-convo-dot')?.getAttribute('data-unread'), 'false');
    assert.ok(h.calls.codexFetchSnapshot.length > snapBeforeResume);
    if (origVisDesc) Object.defineProperty(dom.window.document, 'visibilityState', origVisDesc);
  });
});

test('Codex mobile keeps unread replies visible alongside a background listener and honors desktop reads', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom, { layoutMode: 'mobile' });
    const ctrl = h.codexCtrl, threadId = 'thr-1';
    h.state.activeEngine = 'codex';
    await ctrl.refreshAll();
    await ctrl.selectThread(threadId);
    h.state.mobileView = 'list';
    const summary = (patch) => ctrl.handleDelta({ kind: 'codex_summaries', data: { changed: [{ id: threadId, ...patch }] } });
    const turn = (phase) => ctrl.handleDelta({ kind: 'codex_turn', data: { threadId, phase, turn: { id: 'turn-bg', status: phase === 'started' ? 'inProgress' : 'completed' } } });
    const list = h.refs.sidebarList;
    summary({ backgroundRunning: true, backgroundTasks: [{ id: 'listen', title: '监听' }] });
    turn('started');
    assert.equal(list.querySelector('.rc-convo-item[data-unread=true]'), null);
    turn('completed');
    assert.equal(ctrl.isThreadUnread(threadId), true);
    assert.ok(list.querySelector('.rc-convo-dot[data-bg=true][data-unread=true]'));
    assert.equal(list.querySelector('.rc-convo-item .rc-proj-unread-badge')?.textContent, '未读');
    assert.equal(list.querySelector('.rc-proj-group-head .rc-proj-unread-badge')?.textContent, '1 未读');
    h.state.codex.filter = 'unread';
    ctrl.renderSidebarList();
    assert.ok(list.querySelector('.rc-convo-item'));
    summary({ unread: false, readStateCleared: true });
    assert.equal(ctrl.isThreadUnread(threadId), false);
    assert.equal(list.querySelector('.rc-convo-item'), null);
    summary({ backgroundRunning: false, backgroundTasks: [] });
    assert.equal(ctrl.isThreadUnread(threadId), false, 'stopping the listener is not a new reply');
  });
});

test('Codex mobile late first and subsequent list pages cannot override live completion or read receipts', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom, { layoutMode: 'mobile' });
    const ctrl = h.codexCtrl, threadId = 'thr-1';
    h.state.activeEngine = 'codex';
    h.state.mobileView = 'list';
    await ctrl.refreshAll();
    const summary = (patch) => ctrl.handleDelta({ kind: 'codex_summaries', data: { changed: [{ id: threadId, ...patch }] } });
    const idle = { ...h.state.codex.threads[0], status: 'IDLE', isRunning: false, turnActive: false, activeTurnId: '' };
    const running = { ...idle, status: 'RUNNING', isRunning: true, turnActive: true, activeTurnId: 'turn-1', unread: false };
    const hasBadge = () => Boolean(h.refs.sidebarList.querySelector('.rc-convo-item[data-unread=true]'));
    const first = Promise.withResolvers(), second = Promise.withResolvers(), requestedMore = Promise.withResolvers();
    h.wsClient.codexListThreads = ({ cursor }) => {
      if (!cursor) return first.promise;
      requestedMore.resolve();
      return second.promise;
    };
    summary(running);
    const refresh = ctrl.handleResume();
    summary({ ...idle, justCompleted: true, unread: true });
    assert.ok(hasBadge());
    first.resolve({ hostAttached: true, threads: [running], nextCursor: 'more' });
    await requestedMore.promise;
    assert.ok(hasBadge(), 'a late RUNNING row must not undo completion');
    second.resolve({ hostAttached: true, threads: [] });
    await refresh;
    assert.ok(hasBadge());

    const more = Promise.withResolvers(), paging = Promise.withResolvers();
    h.wsClient.codexListThreads = async ({ cursor }) => {
      if (!cursor) return { hostAttached: true, threads: [{ ...idle, unread: true }], nextCursor: 'more' };
      paging.resolve();
      return more.promise;
    };
    const reloading = ctrl.handleResume();
    await paging.promise;
    summary({ unread: false, readStateCleared: true });
    more.resolve({ hostAttached: true, threads: [] });
    await reloading;
    assert.equal(hasBadge(), false, 'an old page must not resurrect a desktop-cleared badge');
    assert.equal(ctrl.isThreadUnread(threadId), false);
  });
});

test('Codex mobile returning to the list ignores a stale running snapshot after a reply arrives', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom, { layoutMode: 'mobile' });
    const ctrl = h.codexCtrl, threadId = 'thr-1', turnId = 'turn-late';
    h.state.activeEngine = 'codex';
    await ctrl.refreshAll();
    const snapshot = Promise.withResolvers();
    h.wsClient.codexFetchSnapshot = () => snapshot.promise;
    const opened = ctrl.selectThread(threadId);
    h.state.mobileView = 'list';
    ctrl.handleDelta({ kind: 'codex_turn', data: { threadId, phase: 'completed', turn: { id: turnId, status: 'completed' } } });
    snapshot.resolve({
      activeTurnId: turnId, thread: { id: threadId, status: 'RUNNING', isRunning: true, unread: false },
      streamItems: [{ turnId, itemId: 'old', channel: 'agentMessage', text: '仍在生成' }], steps: [],
    });
    await opened;
    assert.equal(ctrl.isThreadUnread(threadId), true);
    assert.ok(h.refs.sidebarList.querySelector('.rc-convo-item[data-unread=true]'));
    assert.equal(h.state.codex.snapshots[threadId].turnActive, false);
    assert.equal(h.state.codex.streams[threadId].itemsById.old, undefined);
  });
});

test('Codex mobile shows background terminals in the sidebar and timeline without locking the composer', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom, { layoutMode: 'mobile' });
    h.state.activeEngine = 'codex';
    await h.codexCtrl.refreshAll();
    await h.codexCtrl.selectThread('thr-1');
    const task = { id: 'exec-1', title: '神魔中控监听' };
    const patch = (tasks) => h.codexCtrl.handleDelta({ kind: 'codex_summaries', data: { changed: [
      { id: 'thr-1', backgroundRunning: tasks.length > 0, backgroundTasks: tasks },
    ] } });
    const button = h.refs.sendBtn.textContent;
    patch([task]);
    assert.ok(h.refs.sidebarList.querySelector('[data-bg="true"]'));
    assert.match(h.refs.sidebarList.textContent, /后台/);
    assert.equal(h.refs.timeline.querySelector('.rc-live-tasks-headline')?.textContent, '后台运行中 · 1 个任务');
    assert.equal(h.refs.timeline.querySelector('.rc-live-tasks-sub')?.textContent, task.title);
    assert.equal(h.refs.timeline.querySelector('.rc-live-task-title')?.textContent, task.title);
    assert.equal(h.refs.sendBtn.textContent, button);
    assert.equal(Boolean(h.state.codex.threads[0].turnActive), false);
    h.state.codex.filter = 'running';
    h.codexCtrl.renderSidebarList();
    assert.ok(h.refs.sidebarList.querySelector('[data-bg="true"]'));
    patch([]);
    assert.equal(h.refs.sidebarList.querySelector('[data-bg="true"]'), null);
    assert.equal(h.refs.timeline.querySelector('.rc-live-tasks-panel'), null);
    assert.equal(h.refs.sendBtn.textContent, button);
  });
});

test('Codex unopened threads display real stepCount from thread/list and codex_item/codex_turn/snapshot never shrink it to page size', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom);
    const projects = [{ id: 'cproj-1', name: 'CodexApp', rootPath: 'C:/repo/codex-app', shortPath: 'repo/codex-app' }];
    h.wsClient.codexListThreads = async () => ({
      ok: true,
      projects,
      threads: [
        { id: 'thr-big', title: '长会话 107 步', preview: 'history', projectId: 'cproj-1', projectName: 'CodexApp', status: 'IDLE', stepCount: 107, lastModifiedTime: 1700000010000 },
      ],
    });
    h.state.activeEngine = 'codex';
    await h.codexCtrl.refreshAll();

    // Unopened thread displays 107 步 instead of 0 步
    const getStepsLabel = () => h.refs.sidebarList.querySelector('.rc-convo-steps')?.textContent;
    assert.equal(getStepsLabel(), '107 步');

    // Loading a 15-step snapshot page keeps stepCount=107 instead of shrinking to 15
    applyCodexSnapshot(h.state.codex, 'thr-big', {
      steps: Array.from({ length: 15 }, (_, i) => ({ itemId: `s-${i}`, type: 'agentMessage', text: `msg-${i}` })),
    });
    assert.equal(h.state.codex.threads[0].stepCount, 107);
    h.codexCtrl.renderSidebarList();
    assert.equal(getStepsLabel(), '107 步');

    // Brand-new completed codex_item bumps 107 -> 108; re-updating same itemId does not double-bump
    h.codexCtrl.handleDelta({
      kind: 'codex_item',
      data: { threadId: 'thr-big', turnId: 't-108', phase: 'completed', item: { id: 'item-108', type: 'agentMessage', text: 'new reply' } },
    });
    assert.equal(h.state.codex.threads[0].stepCount, 108);
    assert.equal(getStepsLabel(), '108 步');

    h.codexCtrl.handleDelta({
      kind: 'codex_item',
      data: { threadId: 'thr-big', turnId: 't-108', phase: 'completed', item: { id: 'item-108', type: 'agentMessage', text: 'edited reply' } },
    });
    assert.equal(h.state.codex.threads[0].stepCount, 108);

    // Explicit payload.stepCount & codex_turn stepCount/turnCount update without shrinking
    h.codexCtrl.handleDelta({
      kind: 'codex_item',
      data: { threadId: 'thr-big', turnId: 't-109', phase: 'completed', stepCount: 112, item: { id: 'item-112', type: 'agentMessage', text: 'authoritative' } },
    });
    assert.equal(h.state.codex.threads[0].stepCount, 112);

    h.codexCtrl.handleDelta({
      kind: 'codex_turn',
      data: { threadId: 'thr-big', phase: 'completed', stepCount: 115, turnCount: 24, turn: { id: 't-109', status: 'completed' } },
    });
    assert.equal(h.state.codex.threads[0].stepCount, 115);
    assert.equal(h.state.codex.threads[0].turnCount, 24);
    assert.equal(getStepsLabel(), '115 步');
  });
});

test('codex-ui.css un-hides .rc-convo-meta.is-steps-only only on mobile Codex and app.mjs wires data-engine, unread & resume', () => {
  const codexCss = fs.readFileSync(path.join(REPO_ROOT, 'remote', 'pwa', 'src', 'styles', 'codex-ui.css'), 'utf8');
  const mobileCss = fs.readFileSync(path.join(REPO_ROOT, 'remote', 'pwa', 'src', 'styles', 'mobile-polish.css'), 'utf8');
  const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'remote', 'pwa', 'src', 'app.mjs'), 'utf8');

  assert.ok(codexCss.includes('[data-layout-mode=mobile][data-engine=codex] .rc-proj-group-items .rc-convo-meta.is-steps-only{display:flex}'));
  assert.equal(codexCss.includes(':has('), false);
  assert.equal(/100dvh/.test(codexCss), false);
  assert.ok(mobileCss.includes('.rc-convo-meta.is-steps-only{display:none}'));
  assert.equal(mobileCss.includes('data-engine=codex'), false);

  assert.ok(appSrc.includes("rootEl.setAttribute('data-engine', state.activeEngine || 'agy');"));
  assert.ok(appSrc.includes('isConvoUnread: (c) => codexCtrl.isThreadUnread(c),'));
  assert.ok(appSrc.includes('codexCtrl.handleResume?.();'));
});

test('CDP connected mode, draft-safe fallback to AGY, and settings-only reconnect', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom);
    const prevList = h.wsClient.codexListThreads;
    h.wsClient.codexListThreads = async () => ({
      ...(await prevList()),
      hostAttached: true,
      status: {
        hostAttached: true,
        connected: true,
        state: 'ready',
        cdpPort: 9223,
        windowTitle: 'Codex Desktop',
        account: { planType: 'pro', email: 'dev@example.com' },
      },
    });
    h.codexCtrl.switchEngine('codex');
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(h.refs.hostPill.textContent, 'CDP');
    assert.equal(h.refs.hostPill.getAttribute('data-tone'), 'ok');
    assert.equal(h.refs.hostPill.getAttribute('data-connected'), 'true');

    h.state.moreMenuOpen = true;
    h.moreCtrl.render();
    assert.ok(h.refs.moreMenu.querySelector('.rc-more-hero-host')?.textContent.includes('Codex 桌面 CDP 在线 (9223)'));
    assert.ok(h.refs.moreMenu.querySelector('.rc-engine-seg'));

    assert.ok(h.refs.overviewPane.textContent.includes('Codex 账号额度'));
    assert.ok(h.refs.overviewPane.textContent.includes('Codex 桌面 CDP 状态'));
    assert.ok(h.refs.overviewPane.textContent.includes('CDP 已挂载'));
    assert.ok(h.refs.overviewPane.textContent.includes('9223'));
    assert.ok(h.refs.overviewPane.textContent.includes('Codex Desktop'));

    h.state.codex.selectedThreadId = 'thr-1';
    h.refs.draftInput.value = '先保留这条草稿';
    h.codexCtrl.handleDelta({ kind: 'codex_status', data: { hostAttached: false, state: 'stopped', cdpPort: 9223 } });
    assert.equal(h.state.activeEngine, 'agy');
    assert.equal(h.state.codex.draftText, '先保留这条草稿');
    assert.ok(h.refs.engineBadge.classList.contains('rc-hidden'));
    assert.ok(h.refs.detailEngineBadge.classList.contains('rc-hidden'));
    assert.equal(h.refs.overviewPane.textContent, 'AGY Overview Only');
    h.state.moreMenuOpen = true;
    h.moreCtrl.render();
    assert.match(h.refs.moreMenu.textContent, /尚未连接 Codex/);
    h.wsClient.codexStatus = async () => ({ hostAttached: true, state: 'ready' });
    h.refs.moreMenu.querySelector('.rc-codex-setup-check').click();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(h.state.activeEngine, 'agy');
    assert.equal(h.refs.moreMenu.querySelector('.rc-codex-setup-check'), null);
    assert.equal(h.refs.engineBadge.classList.contains('rc-hidden'), false);
    assert.equal(h.calls.codexReconnect, 0);
    h.refs.moreMenu.querySelector('[data-engine-opt="codex"]').click();
    assert.equal(h.state.activeEngine, 'codex');
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
});

test('Mobile settings explain unavailable CDP, support clipboard fallback, and never open disk-only Codex by accident', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom, { layoutMode: 'mobile', cdpReady: false });
    h.state.restoreCodex = true;
    h.wsClient.codexStatus = async () => ({ state: 'offline', hostAttached: false, source: 'disk' });
    await h.codexCtrl.onConnected();
    assert.equal(h.state.activeEngine, 'agy');
    assert.ok(h.refs.engineBadge.classList.contains('rc-hidden'));
    assert.ok(h.refs.detailEngineBadge.classList.contains('rc-hidden'));
    h.codexCtrl.openFromNotification('thr-1');
    const menu = h.refs.moreMenu;
    assert.equal(h.state.moreMenuOpen, true);
    menu.querySelector('[data-engine-opt="codex"]').click();
    assert.equal(h.state.activeEngine, 'agy');
    assert.equal(h.calls.codexListThreads, 0);
    const text = menu.querySelector('textarea[readonly]');
    assert.ok(!text.classList.contains('rc-hidden'));
    assert.match(text.value, /回环地址/);
    assert.match(text.value, /等我确认/);
    menu.querySelector('.rc-codex-setup-copy').click();
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.match(menu.textContent, /长按/);
    let copied = '';
    dom.window.document.execCommand = () => { copied = dom.window.document.activeElement.value; return true; };
    menu.querySelector('.rc-codex-setup-copy').click();
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(copied, text.value);
    assert.match(menu.textContent, /已复制/);
    h.wsClient.codexStatus = async () => { throw new Error('codex_disabled'); };
    await h.codexCtrl.checkAvailability();
    assert.match(menu.textContent, /网关未启用/);
    h.wsClient.codexStatus = async () => { throw new Error('timeout'); };
    await h.codexCtrl.checkAvailability();
    assert.match(menu.textContent, /暂时无法检测/);
    let resolveProbe;
    h.wsClient.codexStatus = () => new Promise((resolve) => { resolveProbe = resolve; });
    const pending = h.codexCtrl.checkAvailability();
    h.codexCtrl.handleDelta({ kind: 'codex_status', data: { state: 'ready', hostAttached: true } });
    resolveProbe({ hostAttached: false, state: 'offline' });
    await pending;
    assert.equal(h.state.activeEngine, 'agy');
    assert.equal(h.state.codex.cdpAvailability, 'ready');
    assert.equal(h.refs.engineBadge.classList.contains('rc-hidden'), false);
    assert.equal(menu.querySelector('.rc-codex-setup-copy'), null);
    h.codexCtrl.handleDelta({ kind: 'codex_desktop_ui', data: { selectedThreadId: 'thr-2' } });
    assert.equal(h.state.codex.hostAttached, true);
  });
});

test('A saved Codex preference is restored only after CDP is confirmed', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom, { cdpReady: false, layoutMode: 'mobile' });
    h.state.restoreCodex = true;
    h.wsClient.codexStatus = async () => ({ hostAttached: true, state: 'ready' });
    assert.equal(h.state.activeEngine, 'agy');
    await h.codexCtrl.onConnected();
    assert.equal(h.state.activeEngine, 'codex');
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
});

test('desktop_has_unsent_draft preserves phone draft and resends with forceIgnoreDesktopDraft and same clientUserMessageId', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom);
    h.codexCtrl.switchEngine('codex');
    await new Promise((r) => setTimeout(r, 25));
    h.state.codex.selectedThreadId = 'thr-1';
    h.codexCtrl.handleDraftInput('手机端补充指令');

    let attempt = 0;
    h.wsClient.codexSendMessage = async (payload) => {
      attempt += 1;
      h.calls.codexSendMessage.push(payload);
      if (attempt === 1) {
        throw Object.assign(new Error('desktop_has_unsent_draft'), {
          code: 'desktop_has_unsent_draft',
          data: { desktopDraftPreview: '电脑未发送草稿' },
        });
      }
      return { ok: true, mode: 'started', turn: { id: 'turn-draft-1', status: 'inProgress' } };
    };

    await h.codexCtrl.sendDraft();
    assert.equal(h.state.codex.draftText, '手机端补充指令');
    assert.equal(h.refs.draftInput.value, '手机端补充指令');
    assert.equal(h.refs.actionBanner.classList.contains('rc-hidden'), false);
    assert.ok(h.refs.actionBanner.textContent.includes('电脑当前会话有未发送草稿'));
    assert.ok(h.refs.actionBanner.textContent.includes('不会清空电脑草稿'));

    const confirmBtn = Array.from(h.refs.actionBanner.querySelectorAll('button')).find((b) => b.textContent === '确认继续发送');
    assert.ok(confirmBtn);
    confirmBtn.click();
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(h.calls.codexSendMessage.length, 2);
    assert.equal(h.calls.codexSendMessage[1].forceIgnoreDesktopDraft, true);
    assert.equal(h.calls.codexSendMessage[1].clientUserMessageId, h.calls.codexSendMessage[0].clientUserMessageId);
    assert.equal(h.state.codex.draftText, '');
  });
});
