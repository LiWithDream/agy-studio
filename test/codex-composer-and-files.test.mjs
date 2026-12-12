import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialCodexState } from '../remote/pwa/src/codex-controller.mjs';
import { applyCodexTurnEvent, loadCodexShowThinking, loadCodexUnreadIds, mergeCodexInboxDelta } from '../remote/pwa/src/codex-store.mjs';
import { clearCodexTicketCache, decorateCodexStepCard, extractCodexStepImages } from '../remote/pwa/src/codex-timeline.mjs';
import { openCodexQueueModal } from '../remote/pwa/src/codex-composer.mjs';
import { renderCodexRequestCard } from '../remote/pwa/src/codex-inbox-card.mjs';
import { downloadRemoteFile } from '../remote/pwa/src/file-transfer.mjs';
import { renderDetailTimeline, renderSafeMarkdown } from '../remote/pwa/src/timeline-view.mjs';
import { commandPreview } from '../remote/pwa/src/codex-command.mjs';
import { createRemoteWsClient } from '../remote/pwa/src/ws-client.mjs';
import { withDom, makeHarness } from './codex-pwa-fixtures.mjs';

test('turn_already_ended cancels steer without silent resend and allows one-click send as new message', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom);
    h.codexCtrl.switchEngine('codex');
    await new Promise((r) => setTimeout(r, 25));
    h.state.codex.selectedThreadId = 'thr-1';
    h.state.codex.threads[0].turnActive = true;
    h.state.codex.threads[0].activeTurnId = 'turn-busy-1';
    h.state.codex.busySendMode = 'steer';
    h.codexCtrl.handleDraftInput('立即引导内容');

    let attempt = 0;
    h.wsClient.codexSendMessage = async (payload) => {
      attempt += 1;
      h.calls.codexSendMessage.push(payload);
      if (attempt === 1) throw Object.assign(new Error('turn_already_ended'), { code: 'turn_already_ended' });
      return { ok: true, mode: 'started', turn: { id: 'turn-new-2', status: 'inProgress' } };
    };

    await h.codexCtrl.sendDraft();
    assert.equal(h.calls.codexSendMessage.length, 1);
    assert.equal(h.calls.codexSendMessage[0].sendMode, 'steer');
    assert.equal(h.state.codex.draftText, '立即引导内容');
    assert.ok(h.refs.actionBanner.textContent.includes('当前轮次已结束，已取消立即引导。请确认是否作为新消息发送'));

    const newMsgBtn = Array.from(h.refs.actionBanner.querySelectorAll('button')).find((b) => b.textContent === '作为新消息发送');
    assert.ok(newMsgBtn);
    newMsgBtn.click();
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(h.calls.codexSendMessage.length, 2);
    assert.equal(h.calls.codexSendMessage[1].sendMode, 'auto');
    assert.equal(h.calls.codexSendMessage[1].clientUserMessageId, h.calls.codexSendMessage[0].clientUserMessageId);
    assert.equal(h.state.codex.draftText, '');
  });
});

test('disconnect records uncertainSend, reconciles delivered message on reconnect without auto-resend, and retains draft if missing', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom);
    h.codexCtrl.switchEngine('codex');
    await new Promise((r) => setTimeout(r, 25));
    h.state.codex.selectedThreadId = 'thr-1';
    h.codexCtrl.handleDraftInput('断线校验消息');

    h.wsClient.codexSendMessage = async (payload) => {
      h.calls.codexSendMessage.push(payload);
      throw Object.assign(new Error('ws_not_connected'), { code: 'ws_not_connected' });
    };

    await h.codexCtrl.sendDraft();
    const sentId = h.calls.codexSendMessage[0].clientUserMessageId;
    assert.equal(h.state.codex.draftText, '断线校验消息');
    assert.equal(h.state.codex.uncertainSendByThread['thr-1']?.clientUserMessageId, sentId);
    assert.ok(h.refs.actionBanner.textContent.includes('连接中断，发送结果待核对'));

    // Reconnect snapshot contains delivered userMessage -> clears draft and confirms delivery without double-send
    h.wsClient.codexFetchSnapshot = async (tid) => ({
      ok: true,
      thread: { id: tid },
      turns: [{ id: 't-rec-1', items: [{ id: 'u-1', type: 'userMessage', clientId: sentId, text: '断线校验消息' }] }],
    });
    await h.codexCtrl.onConnected();
    assert.equal(h.calls.codexSendMessage.length, 1);
    assert.equal(h.state.codex.draftText, '');
    assert.equal(h.state.codex.uncertainSendByThread['thr-1'], undefined);
    assert.ok(h.refs.actionBanner.textContent.includes('上一条消息已送达'));

    // Case 2: missing in snapshot -> draft preserved so user can manually resend
    h.codexCtrl.handleDraftInput('断线未送达消息');
    await h.codexCtrl.sendDraft();
    assert.equal(h.calls.codexSendMessage.length, 2);
    h.wsClient.codexFetchSnapshot = async (tid) => ({ ok: true, thread: { id: tid }, turns: [] });
    await h.codexCtrl.refreshSnapshot('thr-1');
    assert.equal(h.calls.codexSendMessage.length, 2);
    assert.equal(h.state.codex.draftText, '断线未送达消息');
    assert.equal(h.refs.sendBtn.disabled, false);
  });
});

test('codex_desktop_ui activeDesktopThreadId renders 桌面端停留 and requestOptionPicker renders autoResolveAtMs countdown', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom);
    h.codexCtrl.switchEngine('codex');
    await new Promise((r) => setTimeout(r, 25));

    h.codexCtrl.handleDelta({
      kind: 'codex_desktop_ui',
      data: { hostAttached: true, cdpPort: 9223, activeDesktopThreadId: 'thr-1', windowTitle: 'Codex' },
    });
    assert.ok(h.refs.sidebarList.textContent.includes('桌面端停留'));

    // Switching desktop thread via codex_status immediately moves 桌面端停留 to thr-2, and clears on ''
    h.state.codex.threads = [
      ...h.state.codex.threads,
      { id: 'thr-2', title: 'Second Thread', preview: 'Second', projectId: 'p1', projectName: 'Alpha', status: 'IDLE', lastModifiedTime: Date.now() - 1000 },
    ];
    h.codexCtrl.handleDelta({
      kind: 'codex_status',
      data: { hostAttached: true, cdpPort: 9223, activeDesktopThreadId: 'thr-2', windowTitle: 'Codex' },
    });
    const rowsAfterSwitch = Array.from(h.refs.sidebarList.querySelectorAll('.rc-convo-item'));
    const row1 = rowsAfterSwitch.find((r) => r.textContent.includes('Alpha') || r.textContent.includes('First') || r.getAttribute('data-cid') === 'thr-1');
    const row2 = rowsAfterSwitch.find((r) => r.textContent.includes('Second Thread') || r.getAttribute('data-cid') === 'thr-2');
    assert.ok(row2 && row2.textContent.includes('桌面端停留'), 'codex_status must re-render sidebar and move 桌面端停留 to thr-2');
    if (row1 && row1 !== row2) assert.equal(row1.textContent.includes('桌面端停留'), false, 'old thread must drop 桌面端停留');

    h.codexCtrl.handleDelta({
      kind: 'codex_status',
      data: { hostAttached: true, cdpPort: 9223, activeDesktopThreadId: '', windowTitle: 'Codex' },
    });
    assert.equal(h.refs.sidebarList.textContent.includes('桌面端停留'), false, 'empty activeDesktopThreadId must clear 桌面端停留');
    h.codexCtrl.handleDelta({
      kind: 'codex_status',
      data: { hostAttached: true, cdpPort: 9223, activeDesktopThreadId: 'thr-1', windowTitle: 'Codex' },
    });

    h.codexCtrl.handleDelta({
      kind: 'codex_inbox',
      data: {
        ok: true,
        items: [{
          id: 'opt-1',
          threadId: 'thr-1',
          method: 'item/tool/requestOptionPicker',
          state: 'pending',
          title: '选项选择',
          question: '选择执行策略',
          autoResolveAtMs: Date.now() + 45_000,
          options: [{ label: '直接执行', description: '保持当前配置' }, { label: '先预览' }],
        }],
      },
    });
    assert.equal(h.state.codex.inbox.counts.question, 1);

    h.state.codex.selectedThreadId = 'thr-1';
    h.codexCtrl.renderTimeline();
    const cardText = h.refs.timeline.querySelector('.rc-codex-inline-host')?.textContent || '';
    assert.ok(cardText.includes('等待你回答'));
    assert.ok(cardText.includes('直接执行'));
    assert.match(cardText, /约 \d+s 后桌面自动关闭/);
  });
});

test('ws-client preserves msg.detail on err.detail & err.data for desktop_has_unsent_draft preview in codex-controller', async () => {
  await withDom(async (dom) => {
    const prevFetch = globalThis.fetch;
    const prevWs = globalThis.WebSocket;
    let client = null;
    try {
      const kp = await globalThis.crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
      const sentFrames = [];
      let activeSock = null;
      class FakeWs {
        static OPEN = 1;
        static CONNECTING = 0;
        static CLOSING = 2;
        static CLOSED = 3;
        constructor() {
          this.readyState = 1;
          this.listeners = new Map();
          activeSock = this;
          queueMicrotask(() => this.emit('open', {}));
        }
        addEventListener(type, fn) {
          if (!this.listeners.has(type)) this.listeners.set(type, new Set());
          this.listeners.get(type).add(fn);
        }
        emit(type, ev) {
          for (const fn of this.listeners.get(type) || []) fn(ev);
        }
        send(raw) {
          const msg = JSON.parse(raw);
          sentFrames.push(msg);
          if (msg.type === 'hello') {
            queueMicrotask(() => this.emit('message', { data: JSON.stringify({ type: 'welcome', epoch: 'ep-draft', seq: 0 }) }));
          } else if (msg.type === 'req' && msg.method === 'codex.thread.send') {
            const count = sentFrames.filter((m) => m.method === 'codex.thread.send').length;
            if (count === 1) {
              queueMicrotask(() => this.emit('message', {
                data: JSON.stringify({ type: 'res', reqId: msg.reqId, ok: false, error: 'desktop_has_unsent_draft', detail: '电脑草稿无冒号' }),
              }));
            } else if (count === 2) {
              queueMicrotask(() => this.emit('message', {
                data: JSON.stringify({ type: 'res', reqId: msg.reqId, ok: false, error: 'desktop_has_unsent_draft: 电脑草稿：含冒号', detail: '电脑草稿：含冒号' }),
              }));
            } else {
              queueMicrotask(() => this.emit('message', {
                data: JSON.stringify({ type: 'res', reqId: msg.reqId, ok: true, result: { ok: true, mode: 'turn_started', turn: { id: 't-ok', status: 'inProgress' } } }),
              }));
            }
          } else if (msg.type === 'req') {
            queueMicrotask(() => this.emit('message', { data: JSON.stringify({ type: 'res', reqId: msg.reqId, ok: true, result: {} }) }));
          }
        }
        close() {
          this.readyState = 3;
          this.emit('close', { code: 1000, reason: 'closed' });
        }
      }
      globalThis.WebSocket = FakeWs;
      globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        url: 'http://localhost/api/auth/challenge',
        headers: { get: () => 'application/json' },
        json: async () => ({ ok: true, nonce: 'nonce-draft-1' }),
      });

      let connected = false;
      client = createRemoteWsClient(
        { deviceId: 'dev-draft-1', privateKey: kp.privateKey },
        { onWelcome: () => { connected = true; } }
      );
      for (let i = 0; i < 40 && !connected; i += 1) await new Promise((r) => setTimeout(r, 10));
      assert.equal(connected, true);
      assert.ok(activeSock);

      await assert.rejects(
        () => client.codexSendMessage({ threadId: 'thr-1', text: '测试 1' }),
        (err) => err.code === 'desktop_has_unsent_draft' && err.detail === '电脑草稿无冒号' && err.data?.detail === '电脑草稿无冒号'
      );

      // Wire real wsClient.codexSendMessage into codex-controller and verify actionBanner shows preview from detail
      const h = makeHarness(dom);
      h.wsClient.codexSendMessage = client.codexSendMessage;
      h.codexCtrl.switchEngine('codex');
      await new Promise((r) => setTimeout(r, 25));
      h.state.codex.selectedThreadId = 'thr-1';
      h.codexCtrl.handleDraftInput('手机发送内容');

      await h.codexCtrl.sendDraft();
      assert.equal(h.refs.actionBanner.classList.contains('rc-hidden'), false);
      assert.ok(h.refs.actionBanner.textContent.includes('电脑草稿：含冒号'));

      const confirmBtn = Array.from(h.refs.actionBanner.querySelectorAll('button')).find((b) => b.textContent === '确认继续发送');
      assert.ok(confirmBtn);
      confirmBtn.click();
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(h.state.codex.draftText, '');
      const thirdSend = sentFrames.filter((m) => m.method === 'codex.thread.send')[2];
      assert.equal(thirdSend?.params?.forceIgnoreDesktopDraft, true);
    } finally {
      client?.dispose?.();
      globalThis.fetch = prevFetch;
      globalThis.WebSocket = prevWs;
    }
  });
});

test('1. submitNewChat enters RUNNING detail immediately with hydrated user bubble while refreshThreads runs in background', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom, { layoutMode: 'mobile' });
    h.state.activeEngine = 'codex';
    h.state.codex.hostAttached = true;
    let releaseList = null;
    h.wsClient.codexListThreads = () => new Promise((resolve) => {
      releaseList = () => resolve({ ok: true, threads: [{ id: 'thr-new', title: '极速新建', projectId: 'cproj-1', status: 'IDLE' }] });
    });
    h.wsClient.codexFetchSnapshot = async (tid) => ({ ok: true, activeTurnId: 'turn-1', thread: { id: tid, isRunning: true }, steps: [], queue: [] });

    h.codexCtrl.openNewChat('cproj-1');
    const textarea = h.refs.newChatModal.querySelector('.rc-modal-textarea');
    assert.ok(textarea);
    textarea.value = '极速新建会话提示词';
    textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    const submitBtn = h.refs.newChatModal.querySelector('.rc-new-chat-submit');
    assert.ok(submitBtn);
    assert.equal(submitBtn.disabled, false);
    submitBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(h.state.codex.selectedThreadId, 'thr-new');
    assert.equal(h.state.mobileView, 'detail');
    const topThread = h.state.codex.threads[0];
    assert.equal(topThread?.id, 'thr-new');
    assert.equal(topThread?.status, 'RUNNING');
    assert.equal(topThread?.isRunning, true);
    assert.equal(topThread?.turnActive, true);
    assert.equal(h.state.codex.snapshots['thr-new']?.hydrated, true);
    assert.ok(h.refs.timeline.textContent.includes('极速新建会话提示词'));
    assert.equal(h.refs.timeline.querySelector('.rc-loading-shell'), null);
    releaseList?.();
    await Promise.resolve();
  });
});

test('2. unhydrated thread shell triggers AGY loading skeleton during snapshot fetch, then reveals history', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom, { layoutMode: 'mobile' });
    h.state.activeEngine = 'codex';
    h.state.codex.threads = [{ id: 'thr-hist', title: '历史加载会话', projectId: 'cproj-1', status: 'IDLE', stepCount: 4 }];
    // Pre-create an unhydrated shell (hydrated: false, no visible steps) via background system event
    h.codexCtrl.handleDelta({
      kind: 'codex_item',
      data: { threadId: 'thr-hist', event: 'item/completed', item: { id: 'bg-s1', role: 'system', text: '' } },
    });
    assert.equal(h.state.codex.snapshots['thr-hist']?.hydrated, false);

    let resolveSnap = null;
    h.wsClient.codexFetchSnapshot = () => new Promise((r) => { resolveSnap = r; });

    const selPromise = h.codexCtrl.selectThread('thr-hist');
    await Promise.resolve();
    assert.equal(h.state.codex.loadingSnapshot, true);
    assert.ok(h.refs.timeline.querySelector('.rc-loading-shell'), 'must render AGY skeleton animation while loading unhydrated thread');
    assert.equal(h.refs.timeline.querySelector('.rc-empty-title'), null);

    resolveSnap({
      ok: true,
      activeTurnId: '',
      thread: { id: 'thr-hist', isRunning: false, stepCount: 2 },
      steps: [
        { type: 'USER_INPUT', itemId: 'u1', text: '历史问题 A' },
        { type: 'PLANNER_RESPONSE', itemId: 'a1', text: '历史回复 B' },
      ],
    });
    await selPromise;
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(h.state.codex.loadingSnapshot, false);
    assert.equal(h.state.codex.snapshots['thr-hist']?.hydrated, true);
    assert.equal(h.refs.timeline.querySelector('.rc-loading-shell'), null);
    assert.ok(h.refs.timeline.textContent.includes('历史问题 A'));
    assert.ok(h.refs.timeline.textContent.includes('历史回复 B'));
  });
});

test('3. localStorage unread persistence (max 60), summary protection & running indicator stability', async () => {
  await withDom(async (dom) => {
    const seeded = Array.from({ length: 65 }, (_, i) => `thr-seed-${i}`);
    dom.window.localStorage.setItem('rc:codexUnreadIds', JSON.stringify(seeded));
    assert.equal(loadCodexUnreadIds().size, 60);
    assert.equal(loadCodexUnreadIds().has('thr-seed-0'), false);
    assert.equal(loadCodexUnreadIds().has('thr-seed-64'), true);
    dom.window.localStorage.clear();

    const h = makeHarness(dom, { layoutMode: 'mobile' });
    h.state.activeEngine = 'codex';
    h.state.mobileView = 'list';
    h.state.codex.threads = [
      { id: 'thr-pin', title: '置顶会话', pinned: true, projectId: 'cproj-1', status: 'RUNNING', turnActive: true, isRunning: true, stepCount: 2, lastModifiedTime: 3000 },
      { id: 'thr-reg', title: '普通会话', pinned: false, projectId: 'cproj-1', status: 'RUNNING', turnActive: true, isRunning: true, activeTurnId: 'turn-live', stepCount: 3, lastModifiedTime: 2000 },
      { id: 'thr-srv', title: '服务端未读', pinned: false, projectId: 'cproj-1', status: 'IDLE', turnActive: false, unread: true, stepCount: 1, lastModifiedTime: 1000 },
    ];
    const findRow = (title) => Array.from(h.refs.sidebarList.querySelectorAll('.rc-convo-item')).find((n) => n.textContent.includes(title));

    h.codexCtrl.handleDelta({ kind: 'codex_turn', data: { threadId: 'thr-pin', phase: 'completed', status: 'completed' } });
    h.codexCtrl.handleDelta({ kind: 'codex_summaries', data: { changed: [{ id: 'thr-reg', justCompleted: true, unread: true, turnActive: false, status: 'idle' }] } });

    const stored = JSON.parse(dom.window.localStorage.getItem('rc:codexUnreadIds') || '[]');
    assert.ok(stored.includes('thr-pin') && stored.includes('thr-reg'));

    // Ordinary codex_summaries WITHOUT readStateCleared:true MUST NOT clear local unread or call codexAnnotateThread
    h.calls.codexAnnotateThread.length = 0;
    h.codexCtrl.handleDelta({ kind: 'codex_summaries', data: { changed: [{ id: 'thr-pin', unread: false }, { id: 'thr-reg', unread: false }] } });
    assert.equal(h.calls.codexAnnotateThread.length, 0);
    assert.equal(h.codexCtrl.isThreadUnread('thr-pin'), true);
    assert.equal(h.codexCtrl.isThreadUnread('thr-reg'), true);

    const pinRow = findRow('置顶会话');
    const regRow = findRow('普通会话');
    assert.equal(pinRow?.querySelector('.rc-convo-dot')?.getAttribute('data-unread'), 'true');
    assert.equal(regRow?.querySelector('.rc-convo-dot')?.getAttribute('data-unread'), 'true');
    assert.ok(pinRow?.querySelector('.rc-pinned-badges .rc-proj-unread-badge'));
    assert.ok(regRow?.querySelector('.rc-convo-top .rc-proj-unread-badge'));

    const hReload = makeHarness(dom, { layoutMode: 'mobile' });
    assert.equal(hReload.codexCtrl.isThreadUnread('thr-pin'), true);
    assert.equal(hReload.codexCtrl.isThreadUnread('thr-reg'), true);

    h.codexCtrl.handleDelta({ kind: 'codex_summaries', data: { changed: [{ id: 'thr-pin', unread: false, readStateCleared: true }] } });
    assert.equal(h.codexCtrl.isThreadUnread('thr-pin'), false);

    await h.codexCtrl.selectThread('thr-reg');
    assert.equal(h.codexCtrl.isThreadUnread('thr-reg'), false);
    await h.codexCtrl.selectThread('thr-srv');
    assert.equal(h.codexCtrl.isThreadUnread('thr-srv'), false);
    assert.ok(h.calls.codexAnnotateThread.some((c) => c.tid === 'thr-srv' && c.patch.unread === false));

    h.state.mobileView = 'list';
    h.codexCtrl.handleDelta({ kind: 'codex_turn', data: { threadId: 'thr-run', phase: 'started', turn: { id: 't-keep', status: 'inProgress' } } });
    h.codexCtrl.handleDelta({ kind: 'codex_stream', data: { threadId: 'thr-run', turnId: 't-keep', itemId: 's-1', delta: '思考中' } });
    h.wsClient.codexListThreads = async () => ({
      ok: true,
      threads: [{ id: 'thr-run', title: '长任务', projectId: 'cproj-1', status: 'IDLE', isRunning: false, turnActive: false }],
    });
    await h.codexCtrl.refreshAll();
    const afterList = h.state.codex.threads.find((t) => t.id === 'thr-run');
    assert.equal(afterList?.status, 'RUNNING');
    assert.equal(afterList?.turnActive, true);
    assert.equal(findRow('长任务')?.querySelector('.rc-convo-dot')?.getAttribute('data-running'), 'true');

    h.codexCtrl.handleDelta({ kind: 'codex_summaries', data: { changed: [{ id: 'thr-run', status: 'idle', turnActive: false, isRunning: false }] } });
    assert.equal(h.state.codex.threads.find((t) => t.id === 'thr-run')?.status, 'RUNNING');

    h.codexCtrl.handleDelta({ kind: 'codex_summaries', data: { changed: [{ id: 'thr-run', status: 'idle', turnActive: false, justCompleted: true }] } });
    assert.equal(h.state.codex.threads.find((t) => t.id === 'thr-run')?.turnActive, false);
    assert.equal(h.codexCtrl.isThreadUnread('thr-run'), true);

    // Starting a new turn (codex_turn started or running codex_summaries even with stale unread:true) clears unread immediately
    h.codexCtrl.handleDelta({ kind: 'codex_summaries', data: { changed: [{ id: 'thr-run', status: 'RUNNING', turnActive: true, isRunning: true, unread: true }] } });
    assert.equal(h.codexCtrl.isThreadUnread('thr-run'), false, 'running codex_summaries must clear & block unread even with stale unread:true');

    // Queue continuing on turn/completed does NOT prematurely mark unread
    h.state.codex.queuesByThread['thr-run'] = [{ id: 'q-1', text: 'next prompt' }];
    h.codexCtrl.handleDelta({ kind: 'codex_turn', data: { threadId: 'thr-run', phase: 'completed', status: 'completed', queueContinuing: true } });
    assert.equal(h.codexCtrl.isThreadUnread('thr-run'), false, 'queued continuation must not flash unread mid-queue');
    h.state.codex.queuesByThread['thr-run'] = [];

    // Pending inbox approval/question excludes thread from unread
    h.codexCtrl.handleDelta({ kind: 'codex_turn', data: { threadId: 'thr-run', phase: 'completed', status: 'completed' } });
    assert.equal(h.codexCtrl.isThreadUnread('thr-run'), true);
    h.state.codex.inbox.items = [{ id: 'req-w1', threadId: 'thr-run', state: 'pending', kind: 'approval', summary: 'Approve cmd' }];
    assert.equal(h.codexCtrl.isThreadUnread('thr-run'), false, 'pending approval must not count as unread');
    h.state.codex.inbox.items = [];

    // Authoritative hostAttached listThreads with unread:false clears stale localStorage ghost unread
    h.wsClient.codexListThreads = async () => ({
      ok: true,
      hostAttached: true,
      threads: [{ id: 'thr-run', title: '长任务', projectId: 'cproj-1', status: 'IDLE', isRunning: false, turnActive: false, unread: false }],
    });
    await h.codexCtrl.refreshAll();
    assert.equal(h.codexCtrl.isThreadUnread('thr-run'), false, 'authoritative hostAttached unread:false must clear ghost local unread');
  });
});

test('4. codex-timeline renders inline images with 50s ticket cache, error fallback & preview trigger', async () => {
  await withDom(async (dom) => {
    clearCodexTicketCache();
    const ticketCalls = [];
    const previewCalls = [];
    const downloadCalls = [];
    const wsMock = {
      async requestDownloadTicket(opts) {
        ticketCalls.push(opts);
        return { url: `/api/files/download?t=${ticketCalls.length}`, fileName: 'out.png' };
      },
    };
    const imgs = extractCodexStepImages({
      images: [{ type: 'localImage', path: 'C:\\work\\chart.png' }, 'https://example.com/a.webp'],
      imageGeneration: { savedPath: '/tmp/gen.png' },
      imageView: { path: '/tmp/view.jpg' },
      dataUrl: 'data:image/png;base64,AAAA',
    });
    assert.equal(imgs.length, 5);

    const card1 = dom.window.document.createElement('div');
    card1.className = 'rc-step';
    decorateCodexStepCard(card1, { images: [{ path: 'C:\\work\\chart.png' }, { dataUrl: 'data:image/png;base64,AAAA' }] }, {
      threadId: 'thr-img',
      wsClient: wsMock,
      onPreviewFile: (o) => previewCalls.push(o),
      onDownloadFile: (p) => downloadCalls.push(p),
    });
    await new Promise((r) => setTimeout(r, 10));

    // Must NOT eagerly render inline <img> or eagerly fetch download tickets before user clicks the image icon
    assert.equal(ticketCalls.length, 0, 'must not eagerly request download ticket before click');
    assert.equal(card1.querySelectorAll('img').length, 0, 'must not auto-render inline image preview by default');
    const iconBtns = card1.querySelectorAll('.rc-codex-img-chip .rc-img-icon-btn');
    assert.equal(iconBtns.length, 2, 'must render compact clickable image icon chips');

    iconBtns[0].click();
    assert.equal(previewCalls.length, 1);
    assert.equal(previewCalls[0].provider, 'codex');
    assert.equal(previewCalls[0].filePath, 'C:\\work\\chart.png');
    iconBtns[1].click();
    assert.equal(previewCalls.length, 2);
    assert.equal(previewCalls[1].url, 'data:image/png;base64,AAAA');
    card1.querySelector('.rc-codex-img-chip .rc-img-icon-dl')?.click();
    assert.deepEqual(downloadCalls, ['C:\\work\\chart.png']);

    // When user bubble already renders clickable .rc-step-media-badge, decorateCodexStepCard must not duplicate a second image block
    const userCard = dom.window.document.createElement('div');
    userCard.className = 'rc-step';
    const userBadge = dom.window.document.createElement('button');
    userBadge.className = 'rc-step-media-badge is-clickable';
    userCard.appendChild(userBadge);
    decorateCodexStepCard(userCard, { images: [{ path: 'C:\\work\\chart.png' }] }, { threadId: 'thr-img', onPreviewFile: (o) => previewCalls.push(o) });
    assert.equal(userCard.querySelector('.rc-codex-img-grid'), null);
  });
});

test('5. markdown path recognition & viewer-drawer openFilePreview handle images, markdown, >256KB text & binary with codex provider', async () => {
  await withDom(async (dom) => {
    const prevFetch = globalThis.fetch;
    const ticketReqs = [];
    try {
      const previews = [], downloads = [];
      const mdEl = renderSafeMarkdown(
        '图 ![截图](C:\\work\\pic.png) 与 [文档](file:///C:/work/guide.md#L5) 与 `C:\\work\\main.ts` 及 /var/log/run.log 结束',
        { onPreviewFile: (fp, lbl) => previews.push({ fp, lbl }), onDownloadFile: (fp) => downloads.push(fp) }
      );
      const pvBtns = mdEl.querySelectorAll('.rc-md-file-dl.is-preview');
      const dlBtns = mdEl.querySelectorAll('.rc-md-file-dl.is-dl-icon');
      assert.equal(pvBtns.length, 4);
      assert.equal(dlBtns.length, 4);
      pvBtns.forEach((b) => b.click());
      dlBtns.forEach((b) => b.click());
      assert.deepEqual(previews.map((x) => x.fp), ['C:\\work\\pic.png', 'file:///C:/work/guide.md#L5', 'C:\\work\\main.ts', '/var/log/run.log']);
      assert.equal(downloads.length, 4);

      const h = makeHarness(dom);
      h.state.activeEngine = 'codex';
      h.wsClient.requestDownloadTicket = async (opts) => {
        ticketReqs.push(opts);
        if (String(opts.filePath).endsWith('.png')) return { url: '/api/files/download?t=img', fileName: 'pic.png', mimeType: 'image/png', bytes: 1200 };
        if (String(opts.filePath).endsWith('.md')) return { url: '/api/files/download?t=md', fileName: 'guide.md', mimeType: 'text/markdown', bytes: 24 };
        if (String(opts.filePath).endsWith('.log')) return { url: '/api/files/download?t=log', fileName: 'big.log', mimeType: 'text/plain', bytes: 300 * 1024 };
        return { url: '/api/files/download?t=bin', fileName: 'arch.zip', mimeType: 'application/zip', bytes: 4096 };
      };
      globalThis.fetch = async (url) => {
        if (String(url).includes('t=md')) return { ok: true, text: async () => '# 标题\n\n正文 **粗体**' };
        return { ok: true, text: async () => 'A'.repeat(270 * 1024) };
      };

      await h.viewerCtrl.openFilePreview({ cascadeId: 'thr-1', filePath: 'C:\\work\\pic.png', provider: 'codex' });
      assert.equal(h.state.viewer.tab, 'file');
      assert.ok(h.refs.viewerDrawer.querySelector('.rc-viewer-preview-img')?.getAttribute('src')?.includes('t=img'));
      assert.equal(ticketReqs[0].provider, 'codex');
      assert.equal(ticketReqs[0].inline, true);

      await h.viewerCtrl.openFilePreview({ cascadeId: 'thr-1', filePath: 'C:\\work\\guide.md', provider: 'codex' });
      assert.ok(h.refs.viewerDrawer.querySelector('.rc-viewer-md .rc-md-h')?.textContent?.includes('标题'));

      await h.viewerCtrl.openFilePreview({ cascadeId: 'thr-1', filePath: '/var/log/big.log', provider: 'codex' });
      assert.ok(h.refs.viewerDrawer.querySelector('.rc-viewer-warn')?.textContent?.includes('256 KB'));
      assert.equal(h.refs.viewerDrawer.querySelector('.rc-viewer-code-pre')?.textContent?.length, 256 * 1024);

      await h.viewerCtrl.openFilePreview({ cascadeId: 'thr-1', filePath: 'C:\\work\\arch.zip', provider: 'codex' });
      assert.ok(h.refs.viewerDrawer.querySelector('.rc-viewer-bin-card'));
      await downloadRemoteFile({ wsClient: h.wsClient, cascadeId: 'thr-1', filePath: 'C:\\work\\arch.zip', provider: 'codex' });
      const lastTicket = ticketReqs[ticketReqs.length - 1];
      assert.equal(lastTicket.provider, 'codex');
      assert.equal(lastTicket.inline, undefined);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});

test('mobile detail shows the current project and keeps a tappable connection light across engines', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom, { layoutMode: 'mobile' });
    const sub = h.refs.detailSub;
    const name = () => sub.querySelector('.rc-detail-project')?.textContent;
    const light = () => sub.querySelector('.rc-detail-conn .rc-brand-dot')?.dataset.state;
    let taps = 0;
    const state = { ...h.state, snapshots: new Map(), streams: new Map(), tapProjects: [{ id: 'aproj-1', name: '当前项目' }] };
    const render = () => renderDetailTimeline({ state, refs: h.refs, onTapConnStatus: () => taps++ });
    render();
    assert.equal(name(), '当前项目');
    assert.equal(light(), 'connected');
    assert.ok(!sub.textContent.includes('在线'));
    sub.querySelector('.rc-detail-conn').click();
    assert.equal(taps, 1);
    state.hostAttached = false;
    state.conversations = [{ id: state.selectedId }];
    render();
    assert.equal(name(), '独立会话');
    assert.equal(light(), 'error');
    assert.match(sub.querySelector('.rc-detail-conn').getAttribute('aria-label'), /仅历史/);
    h.codexCtrl.switchEngine('codex');
    await h.codexCtrl.selectThread('thr-1');
    assert.equal(name(), 'CodexApp');
    const renamed = '很长的项目名称-移动端网页适配';
    h.codexCtrl.handleDelta({ kind: 'codex_projects', data: { projects: [{ id: 'cproj-1', name: renamed }] } });
    assert.equal(name(), renamed);
    sub.querySelector('.rc-detail-project').click();
    assert.equal(h.state.actionNotice, renamed);
    h.state.wsStatus = 'reconnecting';
    h.codexCtrl.renderTopStatus();
    assert.equal(light(), 'error');
    assert.match(sub.querySelector('.rc-detail-conn').getAttribute('aria-label'), /重连中/);
    h.state.wsStatus = 'connected';
    h.state.codex.hostAttached = true;
    h.codexCtrl.renderTopStatus();
    assert.equal(light(), 'connected');
  });
});

test('6. topbar & detail header engine badges reflect AGY vs Codex across switchEngine & detail timeline renders', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom, { layoutMode: 'mobile' });
    assert.ok(h.rootEl.querySelector('.rc-topbar-left')?.contains(h.refs.engineBadge));
    assert.equal(h.refs.engineBadge.getAttribute('data-engine'), 'agy');
    assert.equal(h.refs.engineBadge.textContent, 'AGY');
    assert.equal(h.refs.detailEngineBadge.getAttribute('data-engine'), 'agy');
    assert.equal(h.refs.detailEngineBadge.textContent, 'AGY');

    renderDetailTimeline({ state: { ...h.state, snapshots: new Map(), streams: new Map(), studioOverview: { worktreeByCid: {} } }, refs: h.refs });
    assert.equal(h.refs.detailSub.firstElementChild, h.refs.detailEngineBadge);
    assert.equal(h.refs.detailEngineBadge.getAttribute('data-engine'), 'agy');

    h.codexCtrl.switchEngine('codex');
    assert.equal(h.refs.engineBadge.getAttribute('data-engine'), 'codex');
    assert.equal(h.refs.engineBadge.textContent, 'Codex');
    assert.equal(h.refs.detailEngineBadge.getAttribute('data-engine'), 'codex');
    assert.equal(h.refs.detailEngineBadge.textContent, 'Codex');

    await h.codexCtrl.selectThread('thr-1');
    assert.equal(h.refs.detailSub.firstElementChild, h.refs.detailEngineBadge);
    assert.equal(h.refs.detailEngineBadge.textContent, 'Codex');

    h.codexCtrl.switchEngine('agy');
    assert.equal(h.refs.engineBadge.getAttribute('data-engine'), 'agy');
    assert.equal(h.refs.detailEngineBadge.getAttribute('data-engine'), 'agy');

    // Clicking the topbar engine badge button toggles AGY <-> Codex identically to Settings
    assert.equal(h.refs.engineBadge.tagName, 'BUTTON');
    assert.ok(h.refs.engineBadge.classList.contains('is-switcher'));
    assert.ok(h.refs.engineBadge.querySelector('.rc-engine-badge-swap'));
    h.refs.engineBadge.click();
    assert.equal(h.state.activeEngine, 'codex');
    assert.equal(dom.window.localStorage.getItem('rc:activeEngine'), 'codex');
    assert.equal(h.refs.engineBadge.getAttribute('data-engine'), 'codex');
    assert.equal(h.refs.engineBadge.textContent, 'Codex');
    assert.equal(h.refs.brandTitle.textContent, 'AGY Studio');
    h.refs.engineBadge.click();
    assert.equal(h.state.activeEngine, 'agy');
    assert.equal(dom.window.localStorage.getItem('rc:activeEngine'), 'agy');
    assert.equal(h.refs.engineBadge.getAttribute('data-engine'), 'agy');
    assert.equal(h.refs.engineBadge.textContent, 'AGY');
    assert.equal(h.refs.brandTitle.textContent, 'AGY Studio');
  });
});

test('7. Settings session submenu manages Codex default permission & busy mode with persistence and submitNewChat policy, leaving AGY untouched', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom);
    h.state.moreMenuOpen = true;
    h.moreCtrl.render();

    // AGY mode keeps TURBO toggle and renders zero Codex permission/busy controls
    h.refs.moreMenu.querySelector('[data-more-section="session"]')?.click();
    assert.equal(h.refs.moreMenu.querySelector('[data-codex-perm-opt]'), null);
    assert.equal(h.refs.moreMenu.querySelector('[data-codex-busy-opt]'), null);
    h.refs.moreMenu.querySelector('.rc-more-back-btn')?.click();

    // Switch to Codex mode and open Session settings
    h.codexCtrl.switchEngine('codex');
    await new Promise((r) => setTimeout(r, 20));
    h.state.moreMenuOpen = true;
    h.moreCtrl.render();
    const sessionDir = h.refs.moreMenu.querySelector('[data-more-section="session"]');
    assert.match(sessionDir?.textContent || '', /请求批准 · 忙时排队/);
    sessionDir.click();

    const permBtns = h.refs.moreMenu.querySelectorAll('[data-codex-perm-opt]');
    const busyBtns = h.refs.moreMenu.querySelectorAll('[data-codex-busy-opt]');
    assert.equal(permBtns.length, 2);
    assert.equal(busyBtns.length, 2);
    assert.ok(h.refs.moreMenu.textContent.includes('新会话默认权限'));
    assert.ok(h.refs.moreMenu.textContent.includes('忙时发送方式'));

    permBtns[1].click(); // full-access
    busyBtns[1].click(); // steer
    assert.equal(dom.window.localStorage.getItem('rc:codexDefaultPermMode'), 'full-access');
    assert.equal(dom.window.localStorage.getItem('rc:codexBusySendMode'), 'steer');
    assert.equal(h.codexCtrl.getDefaultPermissionMode(), 'full-access');
    assert.equal(h.codexCtrl.getBusySendMode(), 'steer');

    h.refs.moreMenu.querySelector('.rc-more-back-btn')?.click();
    assert.match(h.refs.moreMenu.querySelector('[data-more-section="session"]')?.textContent || '', /完全权限 · 忙时立即引导/);

    // New thread inherits defaultPermissionMode policy
    h.codexCtrl.openNewChat('cproj-1');
    const ta = h.refs.newChatModal.querySelector('.rc-modal-textarea');
    ta.value = '以完全权限启动新会话';
    ta.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    h.refs.newChatModal.querySelector('.rc-new-chat-submit').click();
    await new Promise((r) => setTimeout(r, 25));

    const createCall = h.calls.codexCreateThread.at(-1);
    assert.equal(createCall?.permissionMode, 'full-access');
    assert.equal(createCall?.approvalPolicy, 'never');
    assert.equal(createCall?.sandbox, 'danger-full-access');
    assert.deepEqual(createCall?.sandboxPolicy, { type: 'dangerFullAccess' });
    assert.equal(h.codexCtrl.getThreadPermissionMode('thr-new'), 'full-access');
  });
});

test('Codex 单条排队消息可在队列栏和管理弹窗立即引导，失败保留编辑内容', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom, { layoutMode: 'mobile' });
    h.codexCtrl.switchEngine('codex');
    await new Promise((r) => setTimeout(r, 20));
    const c = h.state.codex, tid = 'thr-1', bar = h.refs.codexQueueBar;
    c.selectedThreadId = tid;
    c.busySendMode = 'queue';
    const item = { id: 'q1', text: '请继续' };
    c.queuesByThread[tid] = [item];
    h.codexCtrl.syncComposerControls();
    assert.equal(bar.querySelector('.is-primary')?.textContent, '立即执行');
    applyCodexTurnEvent(c, { threadId: tid, phase: 'started', turn: { id: 'turn-live', status: 'inProgress' } });
    h.codexCtrl.syncComposerControls();
    const calls = [];
    h.wsClient.codexQueueSteer = async (...args) => {
      calls.push(args);
      if (calls.length === 2) throw new Error('turn_already_ended');
      return { mode: 'steered', items: [] };
    };
    const quick = bar.querySelector('.is-primary');
    assert.equal(quick.textContent, '立即引导');
    quick.click();
    quick.click();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(calls, [[tid, 'q1', { expectedTurnId: 'turn-live', text: undefined }]]);
    assert.equal(bar.childElementCount, 0);
    c.queuesByThread[tid] = [item];
    h.codexCtrl.syncComposerControls();
    Array.from(bar.querySelectorAll('button')).find((b) => b.textContent === '管理').click();
    const doc = dom.window.document, modal = doc.querySelector('.rc-codex-queue-modal');
    const action = modal.querySelector('.rc-codex-q-start.is-primary');
    assert.equal(action.textContent, '立即引导');
    assert.ok(!action.classList.contains('rc-hidden'));
    const editor = modal.querySelector('textarea');
    editor.value = '已切换权限，请继续';
    editor.dispatchEvent(new dom.window.Event('input'));
    action.click();
    await new Promise((r) => setImmediate(r));
    assert.match(modal.querySelector('.rc-codex-q-status').textContent, /当前轮次已结束/);
    assert.equal(editor.value, '已切换权限，请继续');
    assert.deepEqual(c.queuesByThread[tid], [item]);
    action.click();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(calls[2], [tid, 'q1', { expectedTurnId: 'turn-live', text: '已切换权限，请继续' }]);
    assert.equal(doc.querySelector('.rc-codex-queue-modal'), null);
    assert.deepEqual(c.queuesByThread[tid], []);
    assert.equal(c.busySendMode, 'queue');
  });
});

test('Mobile queue edits and previews attachments per row, keeps image-only rows, and retains selection on merge error', async () => {
  await withDom(async ({ window }) => {
    const previews = [], updates = [];
    const items = [
      { id: 'q1', input: [{ type: 'text', text: '日志\n\n[已上传附件]\n- detail.log: C:\\work\\detail.log' }, { type: 'localImage', path: 'C:\\work\\x.png' }] },
      { id: 'q2', input: [{ type: 'localImage', path: 'C:\\work\\y.png' }] },
    ];
    const previous = globalThis.FileReader;
    const previousFetch = globalThis.fetch;
    globalThis.FileReader = window.FileReader;
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ ok: true, fileName: 'info.txt', hostPath: 'C:\\work\\info.txt' }) });
    const modal = openCodexQueueModal({
      items, canWrite: true, initialSelectAll: true,
      attachments: {
        cascadeId: 'th-1', provider: 'codex', max: 6, viewer: { openFilePreview: (o) => previews.push(o) },
        wsClient: { requestUploadTicket: async (opts) => {
          assert.equal(opts.provider, 'codex');
          return { url: '/upload' };
        } },
      },
      onUpdateItem: (item, text, edit) => {
        updates.push({ id: item.id, text, edit });
        const input = item.input.filter((p) => p.type !== 'text');
        for (const added of edit.imageEdit?.add || []) input.push({ type: 'localImage', path: added.name });
        items[0] = { id: item.id, input: [{ type: 'text', text }, ...input] };
        return { items };
      },
      onMergeSendItems: () => { throw new Error('断线'); },
    });
    try {
      const rows = window.document.querySelectorAll('.rc-codex-queue-item');
      assert.equal(rows[0].querySelector('textarea').value, '日志');
      assert.equal(rows[1].querySelector('textarea').value, '');
      rows[0].querySelector('[aria-label="预览 detail.log"]').click();
      rows[1].querySelector('[aria-label="预览 y.png"]').click();
      assert.deepEqual(previews.map((p) => p.filePath), ['C:\\work\\detail.log', 'C:\\work\\y.png']);
      rows[0].querySelector('[aria-label="移除 detail.log"]').click();
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.deepEqual(updates[0], { id: 'q1', text: '日志', edit: { replaceFiles: true } });
      assert.equal(rows[0].querySelectorAll('.rc-codex-q-chip').length, 1);
      const picker = rows[0].querySelector('input[type=file]');
      Object.defineProperty(picker, 'files', { value: [
        new window.File(['abc'], 'add.png', { type: 'image/png' }),
        new window.File(['123'], 'info.txt', { type: 'text/plain' }),
      ] });
      picker.dispatchEvent(new window.Event('change'));
      for (let n = 0; n < 50 && updates.length < 2; n++) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(updates[1].edit.imageEdit.add[0].dataBase64, 'YWJj');
      assert.equal(updates[1].text, '日志\n\n[已上传附件]\n- info.txt: C:\\work\\info.txt');
      assert.equal(rows[0].querySelectorAll('.rc-codex-q-chip').length, 3);
      assert.equal(rows[1].querySelectorAll('.rc-codex-q-chip').length, 1);
      window.document.querySelector('.rc-codex-q-merge-btn').click();
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.match(window.document.querySelector('.rc-codex-q-status').textContent, /断线/);
      assert.equal(window.document.querySelectorAll('.rc-codex-q-check:checked').length, 2);
    } finally {
      modal.close();
      globalThis.fetch = previousFetch;
      if (previous === undefined) delete globalThis.FileReader; else globalThis.FileReader = previous;
    }
  });
});

test('8. Beautified queue bar renders up to 2 numbered rows + overflow hint and openCodexQueueModal supports reorder/edit/start/delete', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom);
    h.codexCtrl.switchEngine('codex');
    await new Promise((r) => setTimeout(r, 20));
    h.state.codex.selectedThreadId = 'thr-1';
    h.state.codex.queuesByThread['thr-1'] = [
      { id: 'q1', text: '第一条待发任务' },
      { id: 'q2', text: '第二条待发任务' },
      { id: 'q3', text: '第三条待发任务' },
    ];
    h.codexCtrl.syncComposerControls();

    const qBar = h.refs.codexQueueBar;
    assert.ok(qBar.querySelector('.rc-codex-q-dot'));
    assert.ok(qBar.textContent.includes('待发队列'));
    assert.ok(qBar.textContent.includes('3 条'));
    const rows = qBar.querySelectorAll('.rc-codex-queue-row');
    assert.equal(rows.length, 2);
    assert.ok(rows[0].textContent.includes('#1') && rows[0].textContent.includes('第一条待发任务'));
    assert.ok(rows[1].textContent.includes('#2') && rows[1].textContent.includes('第二条待发任务'));
    assert.ok(qBar.textContent.includes('还有 1 条待发'));

    const ops = [];
    const modal = openCodexQueueModal({
      threadTitle: '测试队列',
      items: h.state.codex.queuesByThread['thr-1'],
      isBusy: false,
      canWrite: true,
      onReorderItems: async (ids) => { ops.push(['reorder', ids]); },
      onUpdateItem: async (it, txt) => { ops.push(['update', it.id, txt]); },
      onDeleteItem: async (it) => { ops.push(['delete', it.id]); },
      onStartItem: async (it) => { ops.push(['start', it.id]); },
    });
    const modalEl = dom.window.document.querySelector('.rc-codex-queue-modal');
    assert.ok(modalEl);
    assert.ok(modalEl.textContent.includes('#1 下一条发送'));
    assert.ok(modalEl.textContent.includes('#2 排队中'));

    // Move #2 up -> reorder ['q2', 'q1', 'q3']
    const itemsEls = () => Array.from(modalEl.querySelectorAll('.rc-codex-queue-item'));
    itemsEls()[1].querySelector('button[aria-label="上移"]')?.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(ops[0], ['reorder', ['q2', 'q1', 'q3']]);

    // Edit first item and save
    const editor0 = itemsEls()[0].querySelector('textarea');
    editor0.value = '已修改的队首任务';
    Array.from(itemsEls()[0].querySelectorAll('button')).find((b) => b.textContent === '保存')?.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(ops[1], ['update', 'q2', '已修改的队首任务']);

    // Delete second item
    Array.from(itemsEls()[1].querySelectorAll('button')).find((b) => b.textContent === '删除')?.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(ops[2], ['delete', 'q1']);

    // Start first item closes modal
    Array.from(itemsEls()[0].querySelectorAll('button')).find((b) => b.textContent === '立即执行')?.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(ops[3], ['start', 'q2']);
    assert.equal(dom.window.document.querySelector('.rc-codex-queue-modal'), null);
    modal?.close?.();
  });
});

test('9. Async options (delivery: async, questions: [{ title, options }]) render cleanly in both Inbox and Timeline and deduplicate live pending box', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom);
    h.codexCtrl.switchEngine('codex');
    await new Promise((r) => setTimeout(r, 20));

    const asyncItem = {
      id: 'async-1',
      requestId: 'async-1',
      threadId: 'thr-1',
      itemId: 'item-async-2',
      method: 'item/agentMessage/asyncQuestion',
      state: 'pending',
      title: '测试3异步询问',
      questions: [{ id: 'q_async', title: '请选择后续步骤', options: ['继续修复', { label: '先跳过', description: '稍后处理' }] }],
    };

    // 1. Inbox card shows blue 可补充回答 badge, question title, option buttons & write-in input, and submits answers
    const submitted = [];
    const card = renderCodexRequestCard(asyncItem, {
      canWrite: true,
      onSubmitAnswer: (it, ans) => submitted.push({ id: it.id, ans }),
    });
    assert.equal(card.querySelector('.rc-inbox-kind-pill')?.textContent, '可补充回答');
    assert.equal(card.querySelector('.rc-inbox-kind-pill')?.getAttribute('data-tone'), 'info');
    assert.ok(card.textContent.includes('请选择后续步骤'));
    const optBtns = card.querySelectorAll('.rc-codex-opt-btn');
    assert.equal(optBtns.length, 2);
    assert.ok(card.querySelector('input.rc-rename-input'));
    optBtns[0].click();
    Array.from(card.querySelectorAll('button')).find((b) => b.textContent === '提交回答')?.click();
    assert.deepEqual(submitted, [{ id: 'async-1', ans: { q_async: { answers: ['继续修复'] } } }]);

    // 2. Historical Timeline step (with delivery: 'async' & questions: [{ title, options }]) displays title + option chips
    h.wsClient.codexFetchSnapshot = async (tid) => ({
      ok: true,
      activeTurnId: '',
      thread: { id: tid, isRunning: false },
      steps: [
        { itemId: 'u-hist', type: 'userMessage', content: [{ type: 'text', text: '测试3' }] },
        {
          itemId: 'item-async-hist',
          type: 'agentMessage',
          text: 'Turn 2 回复正文',
          delivery: 'async',
          questions: [{ title: '历史交互问题', options: ['方案 A', { label: '方案 B' }] }],
        },
      ],
      queue: [],
    });
    await h.codexCtrl.selectThread('thr-1');
    await new Promise((r) => setTimeout(r, 25));

    const asyncNote = h.refs.timeline.querySelector('.rc-codex-async-note');
    assert.ok(asyncNote);
    assert.ok(asyncNote.textContent.includes('交互选项（历史记录）'));
    assert.ok(asyncNote.textContent.includes('历史交互问题'));
    const chips = Array.from(asyncNote.querySelectorAll('.rc-codex-async-chip')).map((n) => n.textContent);
    assert.deepEqual(chips, ['方案 A', '方案 B']);

    // Clicking an option chip fills composer draft
    asyncNote.querySelector('.rc-codex-async-chip')?.click();
    assert.equal(h.state.codex.draftText, '方案 A');

    // 3. When a pending inbox card matches step.itemId, duplicate static .rc-codex-async-note is suppressed
    const stepCard = dom.window.document.createElement('div');
    stepCard.className = 'rc-step';
    decorateCodexStepCard(
      stepCard,
      { itemId: 'item-async-2', codexAsyncQuestions: [{ title: '重复提示', options: ['X'] }] },
      { threadId: 'thr-1', pendingRequests: [asyncItem] }
    );
    assert.equal(stepCard.querySelector('.rc-codex-async-note'), null);
  });
});

test('Codex command cards shorten the shell only in the preview and keep live output available in one tap', async () => {
  const command = '"C:\\\\Users\\\\demo\\\\.cache\\\\native tools\\\\pwsh.exe" -NoProfile -Command "[Console]::OutputEncoding=[Text.Encoding]::UTF8; rg -n 赠送 src"';
  assert.equal(commandPreview(command), 'rg -n 赠送 src');
  assert.equal(commandPreview("/bin/bash -lc 'npm run build'"), 'npm run build');
  assert.equal(commandPreview('git status --short'), 'git status --short');
  await withDom(async (dom) => {
    const h = makeHarness(dom, { layoutMode: 'mobile' });
    h.wsClient.codexFetchSnapshot = async () => ({ ok: true, steps: [] });
    h.codexCtrl.switchEngine('codex');
    await h.codexCtrl.selectThread('thr-1');
    const send = (kind, data) => h.codexCtrl.handleDelta({ kind, data: { threadId: 'thr-1', turnId: 't-cmd', ...data } });
    const card = () => h.refs.timeline.querySelector('.rc-cmd-group');
    const item = { type: 'commandExecution', id: 'cmd-a', command, cwd: 'C:\\repo' };
    send('codex_turn', { phase: 'started', turn: { id: 't-cmd', status: 'inProgress' } });
    send('codex_item', { event: 'item/started', item });
    assert.equal(card().querySelector('.rc-cmd-preview').textContent, 'rg -n 赠送 src');
    assert.match(card().textContent, /运行中/);
    assert.doesNotMatch(card().textContent, /commandExecution|\.cache/);
    assert.equal(card().querySelector('.rc-pre'), null);
    assert.equal(h.refs.timeline.querySelector('.rc-live-tasks-panel'), null);
    const opened = new Promise((resolve) => card().addEventListener('toggle', resolve, { once: true }));
    card().open = true;
    await opened;
    assert.equal(card().querySelector('.rc-pre').textContent, command);
    send('codex_stream', { itemId: item.id, channel: 'commandExecution', delta: '<b>用户输入</b>' });
    assert.equal(card().open, true);
    assert.deepEqual([...card().querySelectorAll('.rc-pre')].map(n => n.textContent), [command, '<b>用户输入</b>']);
    assert.equal(card().querySelector('b'), null);
    assert.equal(card().querySelectorAll('.rc-code-copy').length, 2);
    send('codex_item', { event: 'item/completed', item: { ...item, status: 'completed', exitCode: 0, durationMs: 1500 } });
    assert.match(card().textContent, /已完成/);
    assert.match(card().textContent, /退出码 0.*1\.5 s/);
    send('codex_item', { event: 'item/started', item: { ...item, id: 'cmd-b', command: 'npm test' } });
    assert.equal(card().querySelectorAll('.rc-tool-row').length, 2);
    assert.match(card().querySelector('summary').textContent, /2 条命令.*npm test.*1 条运行中/);
    assert.equal(h.refs.timeline.querySelector('.rc-live-tasks-panel'), null);
    send('codex_item', { event: 'item/completed', item: { ...item, id: 'cmd-b', command: 'npm test', exitCode: 1 } });
    assert.match(card().querySelector('summary').textContent, /1 条失败/);
    send('codex_item', { event: 'item/completed', item: { type: 'fileChange', id: 'change', changes: [{ path: 'src/App.vue', diff: '+test' }] } });
    assert.match(card().querySelector('summary').textContent, /3 项操作.*1 项失败/);
    assert.match(card().querySelectorAll('.rc-tool-row')[2].textContent, /文件修改.*App.vue/);
    assert.doesNotMatch(card().textContent, /commandExecution|fileChange/);
  });
});

test('10. Codex thinking default hides prose & shows 正在思考… without fake runCommand, and no-flicker when toggled on', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom);
    h.wsClient.codexFetchSnapshot = async (tid) => ({
      ok: true,
      activeTurnId: '',
      thread: { id: tid, isRunning: false },
      steps: [{ itemId: 'u-1', type: 'userMessage', content: [{ type: 'text', text: '请分析思考过程显示' }] }],
      queue: [],
    });
    h.codexCtrl.switchEngine('codex');
    await h.codexCtrl.selectThread('thr-1');
    await new Promise((r) => setTimeout(r, 20));

    // 1. Default behavior: showThinking === false, hideThinkingProse === true
    assert.equal(h.codexCtrl.getShowThinking(), false);
    assert.equal(loadCodexShowThinking(), false);
    h.codexCtrl.handleDelta({ kind: 'codex_turn', data: { threadId: 'thr-1', phase: 'started', turn: { id: 'turn-think-1', status: 'inProgress' } } });
    h.codexCtrl.handleDelta({ kind: 'codex_item', data: { threadId: 'thr-1', turnId: 'turn-think-1', event: 'item/started', item: { id: 'rs-1', type: 'reasoning', summary: [], content: [] } } });
    assert.equal(h.refs.timeline.querySelector('.rc-live-task-item'), null, 'running reasoning must NOT be misclassified as fake runCommand task');
    assert.equal(h.refs.timeline.querySelector('.rc-live-status-text')?.textContent, '正在思考…');

    h.codexCtrl.handleDelta({ kind: 'codex_stream', data: { threadId: 'thr-1', turnId: 'turn-think-1', itemId: 'rs-1', channel: 'reasoningSummary', delta: '先检查代码结构' } });
    assert.equal(h.refs.timeline.querySelector('.rc-activity-group'), null, 'default hidden thinking must NOT render disclosure box');
    assert.equal(h.refs.timeline.querySelector('.rc-live-task-item'), null);
    assert.equal(h.refs.timeline.querySelector('.rc-live-status-text')?.textContent, '正在思考…');

    // Empty summary/content in item/completed preserves streamed thinking in store while timeline stays clean
    h.codexCtrl.handleDelta({ kind: 'codex_item', data: { threadId: 'thr-1', turnId: 'turn-think-1', event: 'item/completed', item: { id: 'rs-1', type: 'reasoning', summary: [], content: [] } } });
    assert.equal(h.refs.timeline.querySelector('.rc-activity-group'), null);
    assert.equal(h.state.codex.snapshots['thr-1']?.steps?.find((s) => s.itemId === 'rs-1')?.thinking, '先检查代码结构');

    // 2. Toggle ON showThinking -> persists, streams live 正在思考… (N 字), survives completed([], []) & commandExecution & refreshSnapshot([], [])
    h.codexCtrl.setShowThinking(true);
    assert.equal(dom.window.localStorage.getItem('rc:codexShowThinking'), '1');
    assert.equal(createInitialCodexState().showThinking, true);
    assert.ok(h.refs.timeline.querySelector('details[data-detail-key="think:rs-1"]'));

    h.codexCtrl.handleDelta({ kind: 'codex_item', data: { threadId: 'thr-1', turnId: 'turn-think-1', event: 'item/started', item: { id: 'rs-2', type: 'reasoning', summary: [], content: [] } } });
    h.codexCtrl.handleDelta({ kind: 'codex_stream', data: { threadId: 'thr-1', turnId: 'turn-think-1', itemId: 'rs-2', channel: 'reasoningSummary', delta: '深入分析根因' } });
    const liveThinkEl = h.refs.timeline.querySelector('details[data-detail-key="think:rs-2"]');
    assert.ok(liveThinkEl, 'must render dedicated thinking details with itemId key');
    assert.equal(liveThinkEl.classList.contains('is-running'), true);
    assert.ok(liveThinkEl.querySelector('.rc-pulse.rc-tool-pulse'));
    assert.equal(liveThinkEl.querySelector('.rc-activity-summary')?.textContent, '正在思考… (6 字)');

    // User expands live thinking block; completing must preserve open state and content even with empty summary/content
    liveThinkEl.open = true;
    liveThinkEl.dispatchEvent(new dom.window.Event('toggle'));

    h.codexCtrl.handleDelta({ kind: 'codex_item', data: { threadId: 'thr-1', turnId: 'turn-think-1', event: 'item/completed', item: { id: 'rs-2', type: 'reasoning', summary: [], content: [] } } });
    // Even a duplicate completed event without stream entry must preserve existing thinking
    h.codexCtrl.handleDelta({ kind: 'codex_item', data: { threadId: 'thr-1', turnId: 'turn-think-1', event: 'item/completed', item: { id: 'rs-2', type: 'reasoning', summary: [], content: [] } } });
    const doneThinkEl = h.refs.timeline.querySelector('details[data-detail-key="think:rs-2"]');
    assert.ok(doneThinkEl);
    assert.equal(doneThinkEl.classList.contains('is-running'), false);
    assert.equal(doneThinkEl.open, true, 'expanded thinking block must stay open after completion');
    assert.equal(doneThinkEl.querySelector('.rc-activity-summary')?.textContent, '思考过程 (6 字)');
    assert.equal(doneThinkEl.querySelector('.rc-activity-thinking')?.textContent, '深入分析根因');

    // Subsequent commandExecution must NOT merge/swallow thinking block
    h.codexCtrl.handleDelta({ kind: 'codex_item', data: { threadId: 'thr-1', turnId: 'turn-think-1', event: 'item/completed', item: { id: 'cmd-1', type: 'commandExecution', command: 'npm test', aggregatedOutput: 'ok' } } });
    const allGroups = h.refs.timeline.querySelectorAll('.rc-activity-group');
    assert.equal(allGroups.length, 3, 'two thinking blocks + one separate command group');
    const rs2AfterCmd = h.refs.timeline.querySelector('details[data-detail-key="think:rs-2"]');
    assert.equal(rs2AfterCmd?.querySelector('.rc-activity-summary')?.textContent, '思考过程 (6 字)');
    assert.equal(rs2AfterCmd?.querySelectorAll('.rc-tool-row').length, 0);

    // Subsequent refreshSnapshot with SQLite empty summary:[] / content:[] must backfill existing thinking
    h.wsClient.codexFetchSnapshot = async (tid) => ({
      ok: true,
      activeTurnId: '',
      thread: { id: tid, isRunning: false },
      steps: [
        { itemId: 'u-1', type: 'userMessage', content: [{ type: 'text', text: '请分析思考过程显示' }] },
        { itemId: 'rs-1', type: 'reasoning', summary: [], content: [] },
        { itemId: 'rs-2', type: 'reasoning', summary: [], content: [] },
        { itemId: 'cmd-1', type: 'commandExecution', command: 'npm test', aggregatedOutput: 'ok' },
      ],
      queue: [],
    });
    await h.codexCtrl.refreshSnapshot('thr-1');
    const rs2AfterSnap = h.refs.timeline.querySelector('details[data-detail-key="think:rs-2"]');
    assert.equal(rs2AfterSnap?.querySelector('.rc-activity-thinking')?.textContent, '深入分析根因');
    assert.equal(rs2AfterSnap?.querySelector('.rc-activity-summary')?.textContent, '思考过程 (6 字)');
  });
});

test('11. Settings session submenu renders 显示思考过程 switch exclusively in Codex mode and re-renders timeline', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom);
    h.wsClient.codexFetchSnapshot = async (tid) => ({
      ok: true,
      activeTurnId: '',
      thread: { id: tid, isRunning: false },
      steps: [
        { itemId: 'u-1', type: 'userMessage', content: [{ type: 'text', text: '测试设置开关' }] },
        { itemId: 'rs-set', type: 'reasoning', summary: ['设置菜单切换测试'], content: [] },
      ],
      queue: [],
    });

    // AGY mode must NOT display Codex's 显示思考过程 switch
    h.state.moreMenuOpen = true;
    h.moreCtrl.render();
    h.refs.moreMenu.querySelector('[data-more-section="session"]')?.click();
    assert.equal(Array.from(h.refs.moreMenu.querySelectorAll('[role="switch"]')).some((el) => el.textContent.includes('显示思考过程')), false);
    h.refs.moreMenu.querySelector('.rc-more-back-btn')?.click();

    // Switch to Codex mode and select thread
    h.codexCtrl.switchEngine('codex');
    await h.codexCtrl.selectThread('thr-1');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(h.refs.timeline.querySelector('details[data-detail-key="think:rs-set"]'), null);

    h.state.moreMenuOpen = true;
    h.moreCtrl.render();
    h.refs.moreMenu.querySelector('[data-more-section="session"]')?.click();
    const findThinkSwitch = () => Array.from(h.refs.moreMenu.querySelectorAll('[role="switch"]')).find((el) => el.textContent.includes('显示思考过程'));
    const sw1 = findThinkSwitch();
    assert.ok(sw1, 'Codex session settings must render 显示思考过程 switch');
    assert.equal(sw1.getAttribute('aria-checked'), 'false');

    sw1.click();
    const sw2 = findThinkSwitch();
    assert.equal(sw2?.getAttribute('aria-checked'), 'true');
    assert.equal(h.codexCtrl.getShowThinking(), true);
    assert.equal(dom.window.localStorage.getItem('rc:codexShowThinking'), '1');
    assert.ok(h.refs.timeline.querySelector('details[data-detail-key="think:rs-set"]'), 'enabling switch must re-render timeline to reveal thinking');

    sw2.click();
    assert.equal(findThinkSwitch()?.getAttribute('aria-checked'), 'false');
    assert.equal(h.codexCtrl.getShowThinking(), false);
    assert.equal(dom.window.localStorage.getItem('rc:codexShowThinking'), '0');
    assert.equal(h.refs.timeline.querySelector('details[data-detail-key="think:rs-set"]'), null);
  });
});

test('12. File preview UX renders compact liquid-glass sheet without fake tab, supports footer close, image zoom, backdrop guard & swipe-down close', async () => {
  await withDom(async (dom) => {
    const prevFetch = globalThis.fetch;
    try {
      const h = makeHarness(dom, { layoutMode: 'mobile' });
      h.state.activeEngine = 'codex';
      h.wsClient.requestDownloadTicket = async ({ filePath }) =>
        String(filePath).endsWith('.png')
          ? { url: '/api/files/download?t=img', fileName: 'shot.png', mimeType: 'image/png', bytes: 2048 }
          : { url: '/api/files/download?t=md', fileName: 'README.md', mimeType: 'text/markdown', bytes: 128 };
      globalThis.fetch = async () => ({ ok: true, text: async () => '# 文档\n\n内容' });

      await h.viewerCtrl.openFilePreview({ cascadeId: 'thr-1', filePath: 'C:\\repo\\docs\\README.md', provider: 'codex' });
      const drawer = h.refs.viewerDrawer;
      const sheet = drawer.querySelector('.rc-viewer-sheet.is-file-preview');
      const backdrop = drawer.querySelector('.rc-viewer-backdrop.is-file-preview');
      assert.ok(backdrop, 'backdrop should have .is-file-preview');
      assert.ok(sheet, 'sheet should have .is-file-preview');
      assert.equal(drawer.querySelector('.rc-viewer-tabs'), null, 'file preview header must omit tab bar');
      assert.equal(drawer.querySelector('[data-rc-viewer-tab="file"]'), null, 'must not render fake file tab');
      assert.equal(drawer.querySelector('.rc-viewer-body .rc-viewer-meta-row'), null, 'must remove redundant meta rows from body');
      assert.ok(sheet.querySelector('.rc-viewer-grabber'), 'must render top .rc-viewer-grabber');
      assert.equal(sheet.querySelector('.rc-vf-tag')?.textContent, 'MD');
      assert.equal(sheet.querySelector('.rc-vf-t')?.textContent, 'README.md');
      assert.match(sheet.querySelector('.rc-vf-sub')?.textContent || '', /128 B/);
      const foot = sheet.querySelector('.rc-viewer-foot');
      assert.ok(foot, 'must render bottom .rc-viewer-foot');
      assert.deepEqual(Array.from(foot.querySelectorAll('.rc-vf-acts .rc-btn')).map((b) => b.textContent), ['复制内容', '复制路径', '下载']);
      const closeFoot = foot.querySelector('.rc-viewer-close-foot');
      assert.ok(closeFoot, 'must render bottom close button');

      closeFoot.click();
      assert.equal(h.state.viewer.open, false);
      assert.equal(drawer.classList.contains('rc-hidden'), true);

      await h.viewerCtrl.openFilePreview({ cascadeId: 'thr-1', filePath: 'C:\\repo\\media\\shot.png', provider: 'codex' });
      assert.deepEqual(Array.from(drawer.querySelectorAll('.rc-viewer-foot .rc-vf-acts .rc-btn')).map((b) => b.textContent), ['复制路径', '下载']);
      const pvBox = drawer.querySelector('.rc-viewer-preview-box');
      const pvImg = drawer.querySelector('.rc-viewer-preview-img');
      assert.equal(pvBox?.classList.contains('is-zoomed'), false);
      pvImg.click();
      assert.equal(pvBox?.classList.contains('is-zoomed'), true);
      pvImg.click();
      assert.equal(pvBox?.classList.contains('is-zoomed'), false);

      const sheetNow = drawer.querySelector('.rc-viewer-sheet.is-file-preview');
      const backdropNow = drawer.querySelector('.rc-viewer-backdrop.is-file-preview');
      pvBox.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true }));
      backdropNow.click();
      assert.equal(h.state.viewer.open, true);

      const touchEvt = (type, y) =>
        Object.assign(new dom.window.Event(type, { bubbles: true, cancelable: true }), {
          touches: type === 'touchend' ? [] : [{ clientX: 120, clientY: y }],
          changedTouches: [{ clientX: 120, clientY: y }],
        });
      const grabber = sheetNow.querySelector('.rc-viewer-grabber');
      grabber.dispatchEvent(touchEvt('touchstart', 100));
      grabber.dispatchEvent(touchEvt('touchmove', 130));
      assert.equal(sheetNow.style.transform, 'translateY(30px)');
      grabber.dispatchEvent(touchEvt('touchend', 130));
      assert.equal(h.state.viewer.open, true);
      assert.equal(sheetNow.style.transform, '');

      grabber.dispatchEvent(touchEvt('touchstart', 100));
      grabber.dispatchEvent(touchEvt('touchmove', 190));
      assert.equal(sheetNow.style.transform, 'translateY(90px)');
      grabber.dispatchEvent(touchEvt('touchend', 190));
      assert.equal(h.state.viewer.open, false);
      assert.equal(drawer.classList.contains('rc-hidden'), true);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});

test('13. refreshSnapshot merges res.inboxItems without wiping other threads, renders inline card & updates badge', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom, { layoutMode: 'mobile' });
    h.state.activeEngine = 'codex';
    await h.codexCtrl.refreshAll();

    // Seed pending inbox item on a DIFFERENT thread ('thr-other')
    mergeCodexInboxDelta(h.state.codex, {
      ok: true,
      items: [
        {
          id: 'req-other',
          requestId: 'req-other',
          threadId: 'thr-other',
          method: 'item/commandExecution/requestApproval',
          state: 'pending',
          command: 'git status',
        },
      ],
    });
    h.codexCtrl.renderDecisionInbox();
    assert.equal(h.refs.inboxToggleBadge.textContent, '1');

    // Snapshot for 'thr-1' includes pending inboxItems for 'thr-1'
    h.wsClient.codexFetchSnapshot = async (tid) => ({
      ok: true,
      activeTurnId: 'turn-wait-1',
      thread: { id: tid, isRunning: true },
      steps: [
        { itemId: 'u-1', type: 'userMessage', content: [{ type: 'text', text: '需要确认操作' }] },
      ],
      queue: [],
      inboxItems: [
        {
          id: 'req-thr1',
          requestId: 'req-thr1',
          threadId: tid,
          itemId: 'item-ask-1',
          method: 'item/tool/requestUserInput',
          state: 'pending',
          questions: [{ id: 'q1', header: '确认', question: '是否继续写入？', options: [{ label: '继续' }, { label: '取消' }] }],
        },
      ],
    });

    h.state.codex.selectedThreadId = 'thr-1';
    h.state.mobileView = 'detail';
    await h.codexCtrl.refreshSnapshot('thr-1');

    const ids = (h.state.codex.inbox.items || []).map((it) => it.id).sort();
    assert.deepEqual(ids, ['req-other', 'req-thr1'], 'must preserve pending items belonging to other threads');
    assert.equal(h.state.codex.inbox.counts.total, 2);
    assert.equal(h.refs.inboxToggleBadge.textContent, '2');
    assert.equal(h.refs.inboxToggleBadge.classList.contains('rc-hidden'), false);
    assert.equal(h.refs.navApprovalsBadge.textContent, '2');
    assert.equal(h.refs.navApprovalsBadge.classList.contains('rc-hidden'), false);

    const inlineHost = h.refs.timeline.querySelector('.rc-codex-inline-host');
    assert.ok(inlineHost);
    assert.equal(inlineHost.classList.contains('rc-hidden'), false);
    assert.ok(inlineHost.textContent.includes('是否继续写入？'));
    assert.ok(inlineHost.textContent.includes('继续'));
  });
});

test('14. handleResume() and onReconnected() always fetch Codex inbox (list + detail) and keep AGY untouched', async () => {
  await withDom(async (dom) => {
    const h = makeHarness(dom, { layoutMode: 'mobile' });

    // AGY mode: neither handleResume() nor onReconnected() calls Codex RPCs
    h.state.activeEngine = 'agy';
    h.state.codex.selectedThreadId = 'thr-1';
    assert.equal(h.codexCtrl.handleResume(), false);
    assert.equal(h.codexCtrl.onReconnected(), false);
    assert.equal(h.calls.codexFetchInbox, 0);
    assert.equal(h.calls.codexFetchSnapshot.length, 0);

    // Codex mode on mobile list view: handleResume() still calls codexFetchInbox
    h.state.activeEngine = 'codex';
    h.state.wsStatus = 'connected';
    h.state.mobileView = 'list';
    h.wsClient.codexFetchInbox = async () => {
      h.calls.codexFetchInbox += 1;
      return {
        ok: true,
        items: [
          {
            id: 'req-bg-1',
            requestId: 'req-bg-1',
            threadId: 'thr-2',
            method: 'item/commandExecution/requestApproval',
            state: 'pending',
            command: 'npm test',
          },
        ],
      };
    };

    await h.codexCtrl.handleResume();
    assert.equal(h.calls.codexFetchInbox, 1, 'handleResume must call codexFetchInbox even on list view');
    assert.equal(h.calls.codexFetchSnapshot.length, 0, 'list view resume should not fetch detail snapshot');
    assert.equal(h.refs.inboxToggleBadge.textContent, '1');

    // Codex mode on mobile detail view: handleResume() refreshes BOTH snapshot and inbox
    h.state.mobileView = 'detail';
    await h.codexCtrl.handleResume();
    assert.equal(h.calls.codexFetchInbox, 2);
    assert.deepEqual(h.calls.codexFetchSnapshot, ['thr-1']);

    // onReconnected() refreshes BOTH inbox and selected thread snapshot
    await h.codexCtrl.onReconnected();
    assert.equal(h.calls.codexFetchInbox, 3);
    assert.deepEqual(h.calls.codexFetchSnapshot, ['thr-1', 'thr-1']);

    // onReconnected() with no selectedThreadId still refreshes inbox
    h.state.codex.selectedThreadId = '';
    await h.codexCtrl.onReconnected();
    assert.equal(h.calls.codexFetchInbox, 4);
    assert.deepEqual(h.calls.codexFetchSnapshot, ['thr-1', 'thr-1']);
  });
});
