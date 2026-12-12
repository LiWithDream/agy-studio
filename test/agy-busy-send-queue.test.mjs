/**
 * AGY Busy-Send Strategy (Queue vs Immediate/Steer) & Native Queue Management Tests
 * Covers:
 * 1. Protobuf decoding of AgentState.pendingAgentMessages (text, media, filtering)
 * 2. Remote Tap sendMessage deliveryStrategy mapping + queue update/delete/sendNow + stream/snapshot sync
 * 3. Protocol & Gateway write spec validation (Law 4 canonical REMOTE_WRITE_ACTIONS)
 * 4. PWA global + per-session persistence, Settings UI, + attach menu, footer pill & queue bar/modal
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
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
  const buf = Buffer.isBuffer(payload) ? payload : payload instanceof Uint8Array ? Buffer.from(payload) : Buffer.from(String(payload), 'utf8');
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf]);
}

function encodeFieldVarint(fieldNum, val) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(val)]);
}

function buildStepPayloadBytes({ text = '', media = [], tags = [], createdAtSec = 0 } = {}) {
  const uiParts = [];
  if (text) {
    const itemBytes = encodeLen(1, text);
    uiParts.push(encodeLen(3, itemBytes));
  }
  for (const m of media) {
    const mParts = [];
    if (m.mimeType) mParts.push(encodeLen(1, m.mimeType));
    if (m.inlineData) mParts.push(encodeLen(2, m.inlineData));
    if (m.description) mParts.push(encodeLen(4, m.description));
    uiParts.push(encodeLen(9, Buffer.concat(mParts)));
  }
  for (const t of tags) uiParts.push(encodeLen(16, t));
  const stepParts = [encodeFieldVarint(1, 14), encodeLen(19, Buffer.concat(uiParts))];
  if (createdAtSec > 0) {
    const tsBytes = encodeFieldVarint(1, createdAtSec);
    const metaBytes = encodeLen(1, tsBytes);
    stepParts.push(encodeLen(5, metaBytes));
  }
  return new Uint8Array(Buffer.concat(stepParts));
}

test('remote-tap-helpers decodes pendingAgentMessages (WHEN_IDLE only, preserves media & filters hidden/opt)', async () => {
  const helpers = await import(pathToFileURL(path.join(REPO, 'user/src/modules/remote-tap-helpers.mjs')).href);

  const imgBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const as = {
    pendingAgentMessages: [
      {
        id: 'opt-local-1',
        deliveryStrategy: helpers.DELIVERY_STRATEGY_WHEN_IDLE,
        payload: { case: 'stepPayload', value: buildStepPayloadBytes({ text: 'optimistic skip' }) },
      },
      {
        id: 'srv-inline-1',
        deliveryStrategy: helpers.DELIVERY_STRATEGY_NEXT_INVOCATION,
        payload: { case: 'stepPayload', value: buildStepPayloadBytes({ text: 'inline steer msg' }) },
      },
      {
        id: 'srv-hidden-1',
        hideFromUser: true,
        deliveryStrategy: helpers.DELIVERY_STRATEGY_WHEN_IDLE,
        payload: { case: 'stepPayload', value: buildStepPayloadBytes({ text: 'hidden system msg' }) },
      },
      {
        id: 'srv-q-1',
        deliveryStrategy: helpers.DELIVERY_STRATEGY_WHEN_IDLE,
        payload: {
          case: 'stepPayload',
          value: buildStepPayloadBytes({
            text: '第一条排队消息',
            media: [{ mimeType: 'image/png', description: 'shot.png', inlineData: imgBytes }],
            createdAtSec: 1765300000,
          }),
        },
      },
      {
        id: 'srv-q-2',
        deliveryStrategy: helpers.DELIVERY_STRATEGY_WHEN_IDLE,
        payload: { case: 'stepPayload', value: buildStepPayloadBytes({ text: '第二条排队消息' }) },
      },
    ],
  };

  const list = helpers.extractPendingAgentMessages(as);
  assert.equal(list.length, 2);
  assert.equal(list[0].id, 'srv-q-1');
  assert.equal(list[0].text, '第一条排队消息');
  assert.equal(list[0].mediaCount, 1);
  assert.equal(list[0].deliveryStrategy, 2);
  assert.ok(list[0].createdAt.includes('2025-'));
  assert.equal(list[1].id, 'srv-q-2');
  assert.equal(list[1].text, '第二条排队消息');
  assert.equal(list[1].mediaCount, 0);

  const details = helpers.extractPendingAgentMessageDetails(as);
  assert.equal(details[0].media.length, 1);
  assert.equal(details[0].media[0].mimeType, 'image/png');
  assert.equal(details[0].media[0].payload.case, 'inlineData');

  const sig1 = helpers.computeQueuedMessagesSig(list);
  const sig2 = helpers.computeQueuedMessagesSig([{ ...list[0], text: '已编辑消息' }, list[1]]);
  assert.notEqual(sig1, sig2);
});

test('remote-tap-actions maps sendMode -> deliveryStrategy & executes queue delete/update/sendNow preserving order', async () => {
  const { createTapWriteActions } = await import(
    pathToFileURL(path.join(REPO, 'user/src/modules/remote-tap-actions.mjs')).href
  );
  const cid = '11111111-1111-4111-8111-111111111111';
  const sendCalls = [];
  const deleteCalls = [];
  let convoStatus = 'RUNNING';
  let pendingMsgs = [
    {
      id: 'q-1',
      deliveryStrategy: 2,
      payload: {
        case: 'stepPayload',
        value: buildStepPayloadBytes({
          text: '原始第一条',
          media: [{ mimeType: 'image/png', description: 'a.png', inlineData: new Uint8Array([1, 2, 3]) }],
        }),
      },
    },
    {
      id: 'q-2',
      deliveryStrategy: 2,
      payload: { case: 'stepPayload', value: buildStepPayloadBytes({ text: '原始第二条' }) },
    },
  ];

  const lsClient = {
    sendUserCascadeMessage: async (req) => {
      sendCalls.push(req);
    },
    deleteAgentMessage: async (req) => {
      deleteCalls.push(req);
    },
  };
  const store = {
    getState: () => ({
      userStatus: { permissionSettings: { globalPreset: 1 } },
      trajectorySummaries: {
        summaries: {
          [cid]: { status: convoStatus },
        },
      },
    }),
  };
  const streams = new Map([
    [
      cid,
      {
        lastStatus: 'RUNNING',
        lastQueuedMessages: [],
        ap: { getState: () => ({ pendingAgentMessages: pendingMsgs }) },
      },
    ],
  ]);

  const actions = createTapWriteActions({
    rt: {},
    uuidRe: /^[0-9a-f-]{36}$/i,
    streams,
    locateHandles: () => ({ store, lsClient, prefStore: null, actionsCtx: null }),
    safeCall: (fn) => fn(),
    readPresetInfo: () => ({ globalPreset: 1, adminControls: null }),
    isConversationActiveInDom: () => false,
    discoverSlashCommandItems: () => [],
    flushSummaries: () => {},
  });

  // 1. Busy + sendMode: 'queue' => deliveryStrategy 2 (WHEN_IDLE)
  const rQueue = await actions.sendMessage({ cascadeId: cid, text: '排队发', sendMode: 'queue' });
  assert.equal(rQueue.ok, true);
  assert.equal(rQueue.deliveryStrategy, 2);
  assert.equal(rQueue.queued, true);
  assert.equal(sendCalls.at(-1).deliveryStrategy, 2);

  // 2. Busy + sendMode: 'steer' => deliveryStrategy 1 (NEXT_INVOCATION)
  const rSteer = await actions.sendMessage({ cascadeId: cid, text: '立即发', sendMode: 'steer' });
  assert.equal(rSteer.ok, true);
  assert.equal(rSteer.deliveryStrategy, 1);
  assert.equal(rSteer.queued, false);
  assert.equal(sendCalls.at(-1).deliveryStrategy, 1);

  // 3. Idle + sendMode: 'queue' => falls back to deliveryStrategy 1 (NEXT_INVOCATION)
  convoStatus = 'IDLE';
  streams.get(cid).lastStatus = 'IDLE';
  const rIdle = await actions.sendMessage({ cascadeId: cid, text: '空闲发', sendMode: 'queue' });
  assert.equal(rIdle.ok, true);
  assert.equal(rIdle.deliveryStrategy, 1);
  assert.equal(rIdle.queued, false);

  // 4. Order-preserving queue update on item #1 (deletes q-1 & q-2, re-queues edited q-1 with media then q-2)
  sendCalls.length = 0;
  deleteCalls.length = 0;
  const rUpd = await actions.updateQueuedMessage({ cascadeId: cid, messageId: 'q-1', text: '修改后的第一条' });
  assert.equal(rUpd.ok, true);
  assert.deepEqual(
    deleteCalls.map((d) => d.messageId),
    ['q-1', 'q-2']
  );
  assert.equal(sendCalls.length, 2);
  assert.equal(sendCalls[0].deliveryStrategy, 2);
  assert.equal(sendCalls[0].items[0].chunk.value, '修改后的第一条');
  assert.equal(sendCalls[0].media.length, 1);
  assert.equal(sendCalls[1].deliveryStrategy, 2);
  assert.equal(sendCalls[1].items[0].chunk.value, '原始第二条');

  // 5. sendQueuedMessageNow deletes q-1 and immediately sends with deliveryStrategy 1 preserving media
  sendCalls.length = 0;
  deleteCalls.length = 0;
  const rNow = await actions.sendQueuedMessageNow({ cascadeId: cid, messageId: 'q-1' });
  assert.equal(rNow.ok, true);
  assert.equal(rNow.deliveryStrategy, 1);
  assert.deepEqual(deleteCalls, [{ messageId: 'q-1', recipient: cid }]);
  assert.equal(sendCalls.length, 1);
  assert.equal(sendCalls[0].deliveryStrategy, 1);
  assert.equal(sendCalls[0].media.length, 1);

  // 6. deleteQueuedMessage calls native deleteAgentMessage
  deleteCalls.length = 0;
  const rDel = await actions.deleteQueuedMessage({ cascadeId: cid, messageId: 'q-2' });
  assert.equal(rDel.ok, true);
  assert.deepEqual(deleteCalls, [{ messageId: 'q-2', recipient: cid }]);

  deleteCalls.length = 0;
  lsClient.sendUserCascadeMessage = async () => { throw new Error('send rejected'); };
  const req = { cascadeId: cid, messageId: 'q-1', text: '编辑', messageIds: ['q-1', 'q-2'] };
  for (const op of [actions.updateQueuedMessage, actions.sendQueuedMessageNow, actions.mergeSendQueuedMessages]) {
    assert.equal((await op(req)).ok, false);
    assert.equal(deleteCalls.length, 0);
  }
  lsClient.sendUserCascadeMessage = async (payload) => { sendCalls.push(payload); };
  const merged = await actions.mergeSendQueuedMessages(req);
  assert.equal(merged.text, '【任务 1】\n原始第一条\n关联图片：图片1\n\n【任务 2】\n原始第二条');
  assert.equal(sendCalls.at(-1).media.length, 1);
  assert.equal(deleteCalls.length, 2);
});

test('Protocol & Gateway write specs support convo.send sendMode and AGY queue RPCs', async () => {
  const proto = await import(pathToFileURL(path.join(REPO, 'remote/shared/protocol.mjs')).href);
  const specs = await import(pathToFileURL(path.join(REPO, 'remote/gateway/ws-rpc-specs.mjs')).href);
  const routerMod = await import(pathToFileURL(path.join(REPO, 'remote/gateway/ws-router.mjs')).href);

  for (const m of ['convo.queue.update', 'convo.queue.delete', 'convo.queue.sendNow']) {
    assert.equal(proto.REMOTE_WRITE_ACTIONS.has(m), true, `REMOTE_WRITE_ACTIONS missing ${m}`);
    assert.equal(routerMod.isWsWriteMethod(m), true, `WRITE_METHODS missing ${m}`);
  }

  const cid = '22222222-2222-4222-8222-222222222222';
  const sSend = specs.validateAndBuildWriteSpec('convo.send', {
    cascadeId: cid,
    text: 'hello',
    sendMode: 'queue',
    idempotencyKey: 'idem-send-1234',
  });
  assert.equal(sSend.ok, true);
  assert.equal(sSend.rpcParams.sendMode, 'queue');

  const sBadMode = specs.validateAndBuildWriteSpec('convo.send', {
    cascadeId: cid,
    text: 'hello',
    sendMode: 'bogus',
    idempotencyKey: 'idem-send-1234',
  });
  assert.equal(sBadMode.ok, false);
  assert.equal(sBadMode.error, 'invalid_send_mode');

  const sUpd = specs.validateAndBuildWriteSpec('convo.queue.update', {
    cascadeId: cid,
    messageId: 'srv-msg-1',
    text: 'updated text',
    turboWriteConfirmed: true,
    idempotencyKey: 'idem-qupd-1234',
  });
  assert.equal(sUpd.ok, true);
  assert.equal(sUpd.rpcParams.messageId, 'srv-msg-1');
  assert.equal(sUpd.rpcParams.text, 'updated text');

  const sDel = specs.validateAndBuildWriteSpec('convo.queue.delete', {
    cascadeId: cid,
    messageId: 'srv-msg-1',
    idempotencyKey: 'idem-qdel-1234',
  });
  assert.equal(sDel.ok, true);
  assert.equal(sDel.rpcParams.messageId, 'srv-msg-1');

  const sNow = specs.validateAndBuildWriteSpec('convo.queue.sendNow', {
    cascadeId: cid,
    messageId: 'srv-msg-1',
    text: 'fallback text',
    turboWriteConfirmed: true,
    idempotencyKey: 'idem-qnow-1234',
  });
  assert.equal(sNow.ok, true);
  assert.equal(sNow.rpcParams.messageId, 'srv-msg-1');
});

test('PWA AGY busy-send persistence, Settings UI, + menu, footer pill & queue bar/modal', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="menu"></div><div id="queue"></div><div id="footer"></div><div id="attach"></div></body></html>', {
    url: 'https://agy.example.test/',
  });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevLS = globalThis.localStorage;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.localStorage = dom.window.localStorage;
  try {
    const mobMod = await import(pathToFileURL(path.join(REPO, 'remote/pwa/src/mobile-appearance.mjs')).href);
    const panelMod = await import(pathToFileURL(path.join(REPO, 'remote/pwa/src/studio-panel.mjs')).href);
    const compMod = await import(pathToFileURL(path.join(REPO, 'remote/pwa/src/codex-composer.mjs')).href);
    const barMod = await import(pathToFileURL(path.join(REPO, 'remote/pwa/src/composer-bar.mjs')).href);

    // 1. Global default + per-session override isolation
    assert.equal(mobMod.loadAgyBusySendMode(), 'queue');
    mobMod.saveAgyBusySendMode('steer');
    assert.equal(mobMod.loadAgyBusySendMode(), 'steer');

    const st = {
      selectedId: 'cid-a',
      agyBusySendMode: mobMod.loadAgyBusySendMode(),
      agyBusySendByCid: mobMod.loadAgyBusySendByCid(),
    };
    assert.deepEqual(mobMod.resolveAgyBusySendMode(st, 'cid-a'), { mode: 'steer', isSessionOverride: false });
    st.agyBusySendByCid = mobMod.saveAgyBusySendForCid(st.agyBusySendByCid, 'cid-a', 'queue');
    assert.deepEqual(mobMod.resolveAgyBusySendMode(st, 'cid-a'), { mode: 'queue', isSessionOverride: true });
    assert.deepEqual(mobMod.resolveAgyBusySendMode(st, 'cid-b'), { mode: 'steer', isSessionOverride: false });
    assert.equal(mobMod.loadAgyBusySendByCid()['cid-a'], 'queue');

    // 2. Settings UI in AGY mode renders 忙时发送方式 segmented control & updates immediately while open
    const menuEl = dom.window.document.getElementById('menu');
    let pickedGlobal = 'queue';
    const renderSettings = () =>
      panelMod.renderMobileMoreMenu(menuEl, {
        open: true,
        section: 'session',
        activeEngine: 'agy',
        agyBusySendMode: pickedGlobal,
        onSelectAgyBusySendMode: (m) => {
          pickedGlobal = m;
          renderSettings();
        },
      });
    renderSettings();
    const steerBtn = menuEl.querySelector('[data-agy-busy-opt="steer"]');
    assert.ok(steerBtn, 'expected AGY busy-send steer radio button in Settings -> Session');
    assert.equal(steerBtn.getAttribute('aria-checked'), 'false');
    steerBtn.click();
    assert.equal(pickedGlobal, 'steer');
    assert.equal(
      menuEl.querySelector('[data-agy-busy-opt="steer"]')?.getAttribute('aria-checked'),
      'true',
      'Settings segmented control must immediately re-render checked state without closing/reopening'
    );
    assert.equal(menuEl.querySelector('[data-agy-busy-opt="queue"]')?.getAttribute('aria-checked'), 'false');

    // 3. + menu attach popover & compact footer status pill toggle per-session mode
    let toggledTo = '';
    const attachEl = dom.window.document.getElementById('attach');
    const footerEl = dom.window.document.getElementById('footer');
    barMod.renderComposerFooterBar(
      { composerFooter: footerEl, attachPopover: attachEl },
      {
        canWrite: true,
        online: true,
        hasSelection: true,
        extraPills: compMod.buildAgyFooterStatusPills({
          mode: 'queue',
          isSessionOverride: true,
          canWrite: true,
          onToggleBusySendMode: (m) => { toggledTo = m; },
        }),
        extraAttachItems: compMod.buildAgyAttachItems({
          mode: 'queue',
          canWrite: true,
          onToggleBusySendMode: (m) => { toggledTo = m; },
        }),
      }
    );
    const pillBtn = footerEl.querySelector('[data-agy-busy-mode="queue"]');
    assert.ok(pillBtn);
    assert.equal(pillBtn.getAttribute('data-codex-state'), 'queue');
    pillBtn.click();
    assert.equal(toggledTo, 'steer');

    toggledTo = '';
    const plusBtn = footerEl.querySelector('.rc-attach-btn');
    assert.ok(plusBtn);
    plusBtn.click();
    const menuOpt = attachEl.querySelector('[data-codex-opt="busy"]');
    assert.ok(menuOpt, 'expected 忙时发送 option inside + menu');
    menuOpt.click();
    assert.equal(toggledTo, 'steer');

    // 4. Queue bar & modal in AGY mode (edit, delete, send-now even while busy)
    const queueEl = dom.window.document.getElementById('queue');
    const qItems = [
      { id: 'm1', text: '排队第一条', mediaCount: 1 },
      { id: 'm2', text: '排队第二条', mediaCount: 0 },
    ];
    let startedNow = null;
    let openedSheet = false;
    compMod.renderCodexComposerExtras({
      queueBarEl: queueEl,
      items: qItems,
      canWrite: true,
      isBusy: true,
      allowStartWhileBusy: true,
      startLabel: '立即发送',
      onOpenQueueSheet: () => { openedSheet = true; },
      onStartQueued: (it) => { startedNow = it; },
    });
    assert.equal(queueEl.classList.contains('rc-hidden'), false);
    assert.ok(queueEl.textContent.includes('排队第一条 [图片]'));
    assert.ok(queueEl.textContent.includes('2 条'));
    const barSendNowBtn = Array.from(queueEl.querySelectorAll('button')).find((b) => b.textContent === '立即发送');
    assert.ok(barSendNowBtn, 'expected 立即发送 button visible while AGY is busy');
    barSendNowBtn.click();
    assert.equal(startedNow?.id, 'm1');
    const manageBtn = Array.from(queueEl.querySelectorAll('button')).find((b) => b.textContent === '管理');
    manageBtn.click();
    assert.equal(openedSheet, true);

    let edited = null;
    let deleted = null;
    let modalSent = null;
    const modal = compMod.openCodexQueueModal({
      threadTitle: '测试 AGY 会话',
      items: qItems,
      isBusy: true,
      canWrite: true,
      allowStartWhileBusy: true,
      startLabel: '立即发送',
      dialogLabel: 'AGY 待发队列管理',
      onUpdateItem: async (it, txt) => { edited = { id: it.id, txt }; },
      onDeleteItem: async (it) => { deleted = it.id; },
      onStartItem: async (it) => { modalSent = it.id; },
    });
    const dialog = dom.window.document.querySelector('[aria-label="AGY 待发队列管理"]');
    assert.ok(dialog);
    // Reorder arrows hidden when onReorderItems is null
    assert.equal(dialog.querySelector('[aria-label="上移"]'), null);
    const firstCard = dialog.querySelector('[data-queue-id="m1"]');
    assert.ok(firstCard.textContent.includes('图片 ×1'));
    const ta = firstCard.querySelector('textarea');
    ta.value = '编辑后的内容';
    const saveBtn = Array.from(firstCard.querySelectorAll('button')).find((b) => b.textContent === '保存');
    saveBtn.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(edited, { id: 'm1', txt: '编辑后的内容' });

    const secondCard = dialog.querySelector('[data-queue-id="m2"]');
    const delBtn = Array.from(secondCard.querySelectorAll('button')).find((b) => b.textContent === '删除');
    delBtn.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(deleted, 'm2');

    const sendNowModalBtn = Array.from(dialog.querySelector('[data-queue-id="m1"]').querySelectorAll('button')).find((b) => b.textContent === '立即发送');
    sendNowModalBtn.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(modalSent, 'm1');
    modal.close();
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.localStorage = prevLS;
    dom.window.close();
  }
});

test('Multi-session drafts persist across AGY/Codex, app backgrounding, and render themed 编辑中 badge in sidebar', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="list"></div><textarea id="inp"></textarea></body></html>', {
    url: 'https://agy.example.test/',
  });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevLS = globalThis.localStorage;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.localStorage = dom.window.localStorage;
  try {
    const sheets = await import(pathToFileURL(path.join(REPO, 'remote/pwa/src/mobile-sheets.mjs')).href);
    const layout = await import(pathToFileURL(path.join(REPO, 'remote/pwa/src/app-layout.mjs')).href);
    const sidebar = await import(pathToFileURL(path.join(REPO, 'remote/pwa/src/sidebar-view.mjs')).href);
    const fs = await import('node:fs');

    const cidA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const cidB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const cidC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const tid1 = 'thread-codex-1';
    const tid2 = 'thread-codex-2';

    // 1. Multiple AGY & Codex drafts persist independently without collision
    sheets.saveConversationDraft(cidA, 'AGY 会话 A 草稿');
    sheets.saveConversationDraft(cidB, 'AGY 会话 B 草稿');
    sheets.saveConversationDraft(cidC, '   '); // whitespace-only must NOT count as draft
    sheets.saveConversationDraft(`codex:${tid1}`, 'Codex 线程 1 草稿');
    sheets.saveConversationDraft(`codex:${tid2}`, 'Codex 线程 2 草稿');

    assert.equal(sheets.loadConversationDraft(cidA), 'AGY 会话 A 草稿');
    assert.equal(sheets.loadConversationDraft(cidB), 'AGY 会话 B 草稿');
    assert.equal(sheets.loadConversationDraft(cidC), '');
    assert.equal(sheets.loadConversationDraft(`codex:${tid1}`), 'Codex 线程 1 草稿');
    assert.equal(sheets.loadConversationDraft(`codex:${tid2}`), 'Codex 线程 2 草稿');

    const agySet = sheets.listDraftConversationIds('agy');
    assert.deepEqual([...agySet].sort(), [cidA, cidB]);
    const cxSet = sheets.listDraftConversationIds('codex');
    assert.deepEqual([...cxSet].sort(), [tid1, tid2]);

    // 2. flushActiveDraft captures live textarea value on app switch / blur / pagehide
    const inp = dom.window.document.getElementById('inp');
    const appState = {
      activeEngine: 'agy',
      selectedId: cidC,
      draftText: '',
      draftMedia: [],
      draftMediaByCid: new Map(),
      codex: { selectedThreadId: tid1, draftText: '', draftMedia: [], draftMediaByThread: new Map() },
    };
    inp.value = '切到微信前正在输入的话';
    assert.equal(layout.flushActiveDraft(appState, { draftInput: inp }), true);
    assert.equal(appState.draftText, '切到微信前正在输入的话');
    assert.equal(sheets.loadConversationDraft(cidC), '切到微信前正在输入的话');

    appState.activeEngine = 'codex';
    inp.value = 'Codex 后台保留草稿';
    assert.equal(layout.flushActiveDraft(appState, { draftInput: inp }), true);
    assert.equal(appState.codex.draftText, 'Codex 后台保留草稿');
    assert.equal(sheets.loadConversationDraft(`codex:${tid1}`), 'Codex 后台保留草稿');

    // 3. collectEngineDraftIds includes media-only drafts and drops cleared active draft
    const mediaCid = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const agyCombined = sheets.collectEngineDraftIds({
      engine: 'agy',
      activeId: cidC,
      activeText: '',
      activeMedia: [],
      mediaById: new Map([[mediaCid, [{ id: 'img1' }]]]),
    });
    assert.equal(agyCombined.has(cidA), true);
    assert.equal(agyCombined.has(cidB), true);
    assert.equal(agyCombined.has(mediaCid), true);
    assert.equal(agyCombined.has(cidC), false);

    // 4. Sidebar renders themed 编辑中 badge on both pinned and regular rows, and clears when draft is emptied
    const listEl = dom.window.document.getElementById('list');
    const mockState = {
      selectedId: cidA,
      filter: 'all',
      searchQuery: '',
      includeSubagents: false,
      selectedProjectId: '',
      sidebarGroupBy: 'project',
      pinnedCollapsed: false,
      collapsedProjects: new Set(),
      expandedProjectGroups: new Set(),
      mobileTab: 'chats',
      studioOverview: { projects: [{ id: 'p1', name: 'demo-proj' }], worktreeByCid: {} },
      conversations: [
        { id: cidA, title: '置顶编辑会话', status: 'IDLE', stepCount: 4, pinned: true, projectId: 'p1', lastModifiedTime: '2026-12-10T09:00:00Z', waitingSteps: [] },
        { id: cidB, title: '普通编辑会话', status: 'IDLE', stepCount: 6, pinned: false, projectId: 'p1', lastModifiedTime: '2026-12-10T08:00:00Z', waitingSteps: [] },
        { id: cidC, title: '无草稿会话', status: 'IDLE', stepCount: 2, pinned: false, projectId: 'p1', lastModifiedTime: '2026-12-10T07:00:00Z', waitingSteps: [] },
      ],
    };
    sidebar.renderSidebarListView({
      state: mockState,
      refs: { sidebarList: listEl },
      resolvedLayoutMode: 'mobile',
      draftIds: new Set([cidA, cidB]),
      onSelectConversation: () => {},
    });
    const rows = Array.from(listEl.querySelectorAll('.rc-convo-item'));
    assert.equal(rows.length, 3);
    const pinnedRow = rows.find((r) => r.textContent.includes('置顶编辑会话'));
    const regularDraftRow = rows.find((r) => r.textContent.includes('普通编辑会话'));
    const plainRow = rows.find((r) => r.textContent.includes('无草稿会话'));
    assert.equal(pinnedRow?.getAttribute('data-has-draft'), 'true');
    assert.equal(pinnedRow?.querySelector('.rc-convo-draft-badge')?.textContent, '编辑中');
    assert.equal(regularDraftRow?.getAttribute('data-has-draft'), 'true');
    assert.equal(regularDraftRow?.querySelector('.rc-convo-top .rc-convo-draft-badge')?.textContent, '编辑中');
    assert.equal(plainRow?.getAttribute('data-has-draft'), 'false');
    assert.equal(plainRow?.querySelector('.rc-convo-draft-badge'), null);

    // 5. CSS uses theme accent variables + Liquid Glass adaptation (zero hardcoded colors)
    const tlCss = fs.readFileSync(path.join(REPO, 'remote/pwa/src/styles/timeline.css'), 'utf8');
    const lgCss = fs.readFileSync(path.join(REPO, 'remote/pwa/src/styles/liquid-glass.css'), 'utf8');
    assert.match(tlCss, /\.rc-convo-draft-badge\{[^}]*var\(--rc-accent\)[^}]*var\(--rc-accent-soft\)/);
    assert.match(lgCss, /\.rc-convo-draft-badge\{[^}]*var\(--rc-accent\)[^}]*var\(--g-ls/);
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.localStorage = prevLS;
    dom.window.close();
  }
});

test('Queue modal preserves textarea DOM, focus, and unsaved edits across live refreshes, structural updates, and transient empty saves', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="qbar"></div></body></html>', {
    url: 'https://agy.example.test/',
  });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevLS = globalThis.localStorage;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.localStorage = dom.window.localStorage;
  try {
    const composer = await import(pathToFileURL(path.join(REPO, 'remote/pwa/src/codex-composer.mjs')).href);
    const fs = await import('node:fs');

    // 1. Queue bar deduplicates identical stream ticks so 管理 button DOM node stays intact mid-tap
    const qbar = dom.window.document.getElementById('qbar');
    let openCalls = 0;
    composer.renderCodexComposerExtras({
      queueBarEl: qbar,
      items: [{ id: 'q1', text: '排队一' }, { id: 'q2', text: '排队二' }],
      canWrite: true,
      isBusy: true,
      allowStartWhileBusy: true,
      startLabel: '立即发送',
      onOpenQueueSheet: () => { openCalls += 1; },
    });
    const manageBtn1 = Array.from(qbar.querySelectorAll('button')).find((b) => b.textContent === '管理');
    assert.ok(manageBtn1);
    composer.renderCodexComposerExtras({
      queueBarEl: qbar,
      items: [{ id: 'q1', text: '排队一' }, { id: 'q2', text: '排队二' }],
      canWrite: true,
      isBusy: true,
      allowStartWhileBusy: true,
      startLabel: '立即发送',
      onOpenQueueSheet: () => { openCalls += 10; },
    });
    const manageBtn2 = Array.from(qbar.querySelectorAll('button')).find((b) => b.textContent === '管理');
    assert.equal(manageBtn1, manageBtn2, 'queue bar must keep existing button DOM node on identical ticks');
    manageBtn2.click();
    assert.equal(openCalls, 10, 'cached queue bar must invoke the latest callback');

    // 2. Open modal, focus item #2 textarea, type unsaved edit, and push identical live refreshes
    const savedCalls = [];
    let releaseSlowSave = null;
    let closedCount = 0;
    const modal = composer.openCodexQueueModal({
      threadTitle: '队列编辑测试',
      items: [
        { id: 'q1', text: '第一条原文' },
        { id: 'q2', text: '第二条原文' },
      ],
      isBusy: true,
      canWrite: true,
      allowStartWhileBusy: true,
      startLabel: '立即发送',
      onUpdateItem: async (it, txt) => {
        savedCalls.push({ id: it.id, text: txt });
        if (releaseSlowSave === 'arm') {
          await new Promise((resolve) => { releaseSlowSave = resolve; });
        }
      },
      onClose: () => { closedCount += 1; },
    });
    assert.ok(modal);

    const row2 = dom.window.document.querySelector('[data-queue-id="q2"]');
    const ta2 = row2?.querySelector('textarea');
    assert.ok(ta2);
    ta2.focus();
    ta2.value = '第二条正在编辑未保存';
    ta2.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.equal(dom.window.document.activeElement, ta2);

    // Simulate repeated AGY 450ms snapshots / Codex duplicate queue deltas with fresh object instances
    for (let i = 0; i < 4; i += 1) {
      modal.updateItems([
        { id: 'q1', text: '第一条原文' },
        { id: 'q2', text: '第二条原文' },
      ]);
    }
    const ta2AfterSame = dom.window.document.querySelector('[data-queue-id="q2"] textarea');
    assert.equal(ta2AfterSame, ta2, 'identical updateItems must never recreate textarea');
    assert.equal(dom.window.document.activeElement, ta2, 'focus must remain on edited textarea');
    assert.equal(ta2.value, '第二条正在编辑未保存', 'unsaved text must not be wiped');

    // 3. Structural update: q1 auto-dispatched & q3 appended while user is still editing q2
    modal.updateItems([
      { id: 'q2', text: '第二条原文' },
      { id: 'q3', text: '新加入第三条' },
    ]);
    assert.equal(dom.window.document.querySelector('[data-queue-id="q1"]'), null, 'dispatched q1 removed');
    const row2Moved = dom.window.document.querySelector('[data-queue-id="q2"]');
    assert.equal(row2Moved?.querySelector('textarea'), ta2, 'q2 textarea DOM node preserved across index shift');
    assert.equal(dom.window.document.activeElement, ta2, 'q2 focus preserved across index shift');
    assert.equal(ta2.value, '第二条正在编辑未保存', 'q2 unsaved text preserved across index shift');
    assert.equal(row2Moved?.querySelector('.rc-codex-q-badge')?.textContent, '#1 下一条发送', 'badge updated in place');
    assert.ok(dom.window.document.querySelector('[data-queue-id="q3"]'), 'new q3 appended');

    // 4. Saving q2 while server briefly emits transient empty queue (AGY delete->requeue window) keeps q3 draft intact
    const ta3 = dom.window.document.querySelector('[data-queue-id="q3"] textarea');
    ta3.value = '第三条也有未保存草稿';
    ta3.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    releaseSlowSave = 'arm';
    const saveBtn2 = Array.from(row2Moved.querySelectorAll('button')).find((b) => b.textContent === '保存');
    saveBtn2.click();
    await new Promise((r) => setTimeout(r, 0));
    modal.updateItems([]); // transient empty flash mid-save
    assert.ok(dom.window.document.querySelector('[data-queue-id="q3"]'), 'transient empty flash during save must not wipe list');
    releaseSlowSave();
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(savedCalls, [{ id: 'q2', text: '第二条正在编辑未保存' }]);
    assert.equal(dom.window.document.querySelector('[data-queue-id="q3"] textarea')?.value, '第三条也有未保存草稿');

    // 5. Drag-selecting text from inside card out onto backdrop must NOT close modal; direct backdrop click closes it
    const backdrop = dom.window.document.querySelector('.rc-modal-backdrop');
    assert.ok(backdrop);
    ta3.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true }));
    backdrop.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    assert.equal(closedCount, 0, 'dragging from textarea to backdrop must not close modal');

    backdrop.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    assert.equal(closedCount, 1, 'direct click on backdrop closes modal');

    // 6. Verify static wiring: Codex thread-scoped queue modal, AGY stream-gated snapshot queue, auth reload & back guards
    const codexCtrlSrc = fs.readFileSync(path.join(REPO, 'remote/pwa/src/codex-controller.mjs'), 'utf8');
    assert.match(codexCtrlSrc, /activeQueueModal && activeQueueModal\.tid === tid/);
    assert.match(codexCtrlSrc, /hasOpenQueueModal:\s*\(\)\s*=>\s*Boolean\(activeQueueModal\)/);
    const tapSrc = fs.readFileSync(path.join(REPO, 'user/src/modules/remote-tap.mjs'), 'utf8');
    assert.match(tapSrc, /\.\.\.\(hasQueueInfo \? \{ queuedMessages \} : \{\}\)/);
    const tapSessionSrc = fs.readFileSync(path.join(REPO, 'remote/pwa/src/tap-session.mjs'), 'utf8');
    assert.match(tapSessionSrc, /rc-codex-queue-modal/);
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.localStorage = prevLS;
    dom.window.close();
  }
});

test('AGY sequential queue dispatches strictly 1-by-1 on idle, supports reorder & newline merge-send, and pauses on cancel', async () => {
  const { createTapQueueManager } = await import(
    pathToFileURL(path.join(REPO, 'user/src/modules/remote-tap-queue.mjs')).href
  );
  const { createTapWriteActions } = await import(
    pathToFileURL(path.join(REPO, 'user/src/modules/remote-tap-actions.mjs')).href
  );
  const proto = await import(pathToFileURL(path.join(REPO, 'remote/shared/protocol.mjs')).href);
  const specs = await import(pathToFileURL(path.join(REPO, 'remote/gateway/ws-rpc-specs.mjs')).href);
  const routerMod = await import(pathToFileURL(path.join(REPO, 'remote/gateway/ws-router.mjs')).href);

  for (const m of ['convo.queue.reorder', 'convo.queue.mergeSend']) {
    assert.equal(proto.REMOTE_WRITE_ACTIONS.has(m), true, `REMOTE_WRITE_ACTIONS missing ${m}`);
    assert.equal(routerMod.isWsWriteMethod(m), true, `WRITE_METHODS missing ${m}`);
  }

  const cid = '33333333-3333-4333-8333-333333333333';
  const reorderSpec = specs.validateAndBuildWriteSpec('convo.queue.reorder', {
    cascadeId: cid,
    messageIds: ['agq-2', 'agq-1'],
    idempotencyKey: 'qord_test_1',
  });
  assert.equal(reorderSpec.ok, true);
  assert.deepEqual(reorderSpec.rpcParams.messageIds, ['agq-2', 'agq-1']);

  const mergeSpec = specs.validateAndBuildWriteSpec('convo.queue.mergeSend', {
    cascadeId: cid,
    messageIds: ['agq-1', 'agq-3'],
    textOverrides: { 'agq-3': '覆盖后的第三条' },
    turboWriteConfirmed: true,
    idempotencyKey: 'qmerge_test_1',
  });
  assert.equal(mergeSpec.ok, true);
  assert.deepEqual(mergeSpec.rpcParams.messageIds, ['agq-1', 'agq-3']);
  assert.equal(mergeSpec.rpcParams.textOverrides['agq-3'], '覆盖后的第三条');

  let convoStatus = 'IDLE';
  const sendCalls = [];
  const emitted = [];
  const streams = new Map();
  const store = {
    getState: () => ({
      userStatus: { permissionSettings: { globalPreset: 1 } },
      trajectorySummaries: {
        summaries: { [cid]: { status: convoStatus, waitingSteps: [] } },
      },
    }),
  };
  const lsClient = {
    sendUserCascadeMessage: async (req) => {
      sendCalls.push(req);
    },
    deleteAgentMessage: async () => {},
    cancelCascadeInvocation: async () => {
      convoStatus = 'IDLE';
    },
  };
  const queueStore = {
    queuesByCid: new Map(),
    pausedByCancel: new Set(),
    awaitingTurnStartUntil: new Map(),
    seq: 0,
  };
  const queueManager = createTapQueueManager({
    streams,
    locateHandles: () => ({ store, lsClient, prefStore: null }),
    safeCall: (fn) => fn(),
    readPresetInfo: () => ({ globalPreset: 1, adminControls: null }),
    discoverSlashCommandItems: () => [],
    emitEvent: (kind, data) => emitted.push({ kind, data }),
    flushSummaries: () => {},
    autoDispatchDelayMs: 25,
    awaitStartMs: 250,
    storeState: queueStore,
  });
  const actions = createTapWriteActions({
    rt: {},
    uuidRe: /^[0-9a-f-]{36}$/i,
    streams,
    locateHandles: () => ({ store, lsClient, prefStore: null, actionsCtx: null }),
    safeCall: (fn) => fn(),
    readPresetInfo: () => ({ globalPreset: 1, adminControls: null }),
    isConversationActiveInDom: () => false,
    discoverSlashCommandItems: () => [],
    flushSummaries: () => {},
    queueManager,
  });

  try {
    // 1. Idle conversation + sendMode 'queue' => sends M0 immediately (deliveryStrategy 1), entering awaiting-start window
    const r0 = await actions.sendMessage({ cascadeId: cid, text: '首条消息', sendMode: 'queue' });
    assert.equal(r0.ok, true);
    assert.equal(r0.queued, false);
    assert.equal(r0.deliveryStrategy, 1);
    assert.equal(sendCalls.length, 1);
    assert.equal(sendCalls[0].items[0].chunk.value, '首条消息');

    // 2. Rapid follow-up M1 right after M0 (even before Redux flips to RUNNING!) must queue, not collide
    const r1 = await actions.sendMessage({ cascadeId: cid, text: '排队第一条', sendMode: 'queue' });
    assert.equal(r1.ok, true);
    assert.equal(r1.queued, true);
    assert.equal(sendCalls.length, 1, 'queued item must NOT dump directly to lsClient');

    // Now conversation enters RUNNING; enqueue M2 & M3
    convoStatus = 'RUNNING';
    queueManager.observeConversation(cid);
    const r2 = await actions.sendMessage({ cascadeId: cid, text: '排队第二条', sendMode: 'queue' });
    const r3 = await actions.sendMessage({ cascadeId: cid, text: '排队第三条', sendMode: 'queue' });
    assert.equal(r2.queued, true);
    assert.equal(r3.queued, true);
    assert.equal(queueManager.getCombinedQueue(cid).length, 3);
    assert.equal(sendCalls.length, 1);

    // 3. Reorder queue: move M2 ahead of M1 -> [M2, M1, M3]
    const id1 = r1.queuedMessage.id;
    const id2 = r2.queuedMessage.id;
    const id3 = r3.queuedMessage.id;
    const reord = await actions.reorderQueuedMessages({ cascadeId: cid, messageIds: [id2, id1, id3] });
    assert.equal(reord.ok, true);
    assert.deepEqual(reord.queuedMessages.map((x) => x.id), [id2, id1, id3]);

    // 4. Conversation becomes IDLE -> ONLY head (M2) auto-dispatches; M1 & M3 remain queued!
    convoStatus = 'IDLE';
    queueManager.observeConversation(cid);
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(sendCalls.length, 2, 'only head item must dispatch when idle');
    assert.equal(sendCalls[1].items[0].chunk.value, '排队第二条');
    assert.equal(sendCalls[1].deliveryStrategy, 1);
    assert.deepEqual(queueManager.getCombinedQueue(cid).map((x) => x.id), [id1, id3]);

    // Transition to RUNNING (simulating M2 executing), then back to IDLE -> ONLY M1 dispatches!
    convoStatus = 'RUNNING';
    queueManager.observeConversation(cid);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(sendCalls.length, 2, 'no dispatch while M2 is running');

    convoStatus = 'IDLE';
    queueManager.observeConversation(cid);
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(sendCalls.length, 3, 'M1 dispatches once M2 finishes');
    assert.equal(sendCalls[2].items[0].chunk.value, '排队第一条');
    assert.deepEqual(queueManager.getCombinedQueue(cid).map((x) => x.id), [id3]);

    // 5. Cancel while running pauses auto-dispatch so M3 is NOT auto-sent on stop
    convoStatus = 'RUNNING';
    queueManager.observeConversation(cid);
    await actions.cancelConversation({ cascadeId: cid });
    queueManager.observeConversation(cid);
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(sendCalls.length, 3, 'cancel must pause remaining queued items');
    assert.equal(queueManager.getCombinedQueue(cid).length, 1);

    // 6. Enqueue M4 & M5 while running, then merge-send subset [id3, id5] joined by '\n' with textOverride
    convoStatus = 'RUNNING';
    queueManager.observeConversation(cid);
    const r4 = await actions.sendMessage({ cascadeId: cid, text: '保留的第四条', sendMode: 'queue' });
    const r5 = await actions.sendMessage({ cascadeId: cid, text: '合并的第五条', sendMode: 'queue' });
    const mRes = await actions.mergeSendQueuedMessages({
      cascadeId: cid,
      messageIds: [id3, r5.queuedMessage.id],
      textOverrides: { [r5.queuedMessage.id]: '编辑后的第五条' },
    });
    assert.equal(mRes.ok, true);
    assert.equal(mRes.mergedCount, 2);
    assert.equal(mRes.text, '排队第三条\n编辑后的第五条');
    assert.equal(sendCalls.length, 4);
    assert.equal(sendCalls[3].items[0].chunk.value, '排队第三条\n编辑后的第五条');
    assert.equal(sendCalls[3].deliveryStrategy, 1);
    assert.deepEqual(queueManager.getCombinedQueue(cid).map((x) => x.id), [r4.queuedMessage.id], 'unselected item must stay queued');
    assert.ok(emitted.some((e) => e.kind === 'agy_queue'), 'agy_queue delta emitted');
    const media = [{ name: 'phone.png', mimeType: 'image/png', dataBase64: 'AQID' }];
    const file = '[已上传附件]\n- detail.log: C:\\work\\detail.log';
    const q = await actions.sendMessage({ cascadeId: cid, text: file, sendMode: 'queue', media });
    const messageId = q.queuedMessage.id;
    const edit = (params) => actions.updateQueuedMessage({ cascadeId: cid, messageId, ...params });
    assert.equal((await edit({ text: '说明' })).text, '说明\n\n' + file);
    assert.equal(queueManager.peekManaged(cid, messageId).media.length, 1);
    assert.equal((await edit({ text: '', replaceFiles: true, imageEdit: { count: 1, remove: [], add: media } })).ok, true);
    assert.equal(queueManager.peekManaged(cid, messageId).media.length, 2);
    assert.equal((await edit({ text: '', imageEdit: { count: 2, remove: [0], add: [] } })).ok, true);
    assert.equal(queueManager.peekManaged(cid, messageId).media.length, 1);
    const merged = await actions.mergeSendQueuedMessages({ cascadeId: cid, messageIds: [messageId, r4.queuedMessage.id] });
    assert.equal(merged.text, '【任务 1】\n保留的第四条\n\n【任务 2】\n关联图片：图片1');
    assert.equal(sendCalls.at(-1).media.length, 1);
    const messageIds = [];
    for (let i = 0; i < 4; i++) {
      const queued = await actions.sendMessage({ cascadeId: cid, text: '', sendMode: 'queue', media: Array(4).fill(media[0]) });
      messageIds.push(queued.queuedMessage.id);
    }
    const excess = await actions.mergeSendQueuedMessages({ cascadeId: cid, messageIds });
    assert.equal(excess.error, 'too_many_media_items');
    assert.equal(queueManager.getCombinedQueue(cid).length, 4);
  } finally {
    queueManager.dispose();
  }
});

test('Queue UI multi-select merge-send joins checked items with newline, keeps selection across updates, and validates Codex mergeSend RPC', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="qbar"></div></body></html>', {
    url: 'https://agy.example.test/',
  });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevLS = globalThis.localStorage;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.localStorage = dom.window.localStorage;
  try {
    const composer = await import(pathToFileURL(path.join(REPO, 'remote/pwa/src/codex-composer.mjs')).href);
    const { createCodexRpcHandler, CODEX_WRITE_METHODS } = await import(
      pathToFileURL(path.join(REPO, 'remote/gateway/codex-rpc-handler.mjs')).href
    );

    assert.equal(CODEX_WRITE_METHODS.has('codex.thread.queue.mergeSend'), true);
    let forwarded = null;
    const rpcHandler = createCodexRpcHandler({
      codexAdapter: {
        queueMergeSend: async (p) => {
          forwarded = p;
          return { ok: true, mode: 'turn_started', mergedCount: p.queuedSubmissionIds.length, items: [] };
        },
      },
    });
    const rpcRes = await rpcHandler.handle(
      'codex.thread.queue.mergeSend',
      { threadId: 'th-1', queuedSubmissionIds: ['qs-1', 'qs-3'], textOverrides: { 'qs-3': '改动三' } },
      { device: { role: 'steer', deviceId: 'dev-1' } }
    );
    assert.equal(rpcRes.ok, true);
    assert.deepEqual(forwarded, { threadId: 'th-1', queuedSubmissionIds: ['qs-1', 'qs-3'], textOverrides: { 'qs-3': '改动三' } });

    // 1. Queue bar exposes 合并发送 shortcut only when >= 2 items
    const qbar = dom.window.document.getElementById('qbar');
    let mergeSheetOpened = 0;
    composer.renderCodexComposerExtras({
      queueBarEl: qbar,
      items: [{ id: 'q1', text: '仅一条' }],
      canWrite: true,
      isBusy: true,
      onOpenQueueSheet: () => {},
      onOpenMergeSheet: () => { mergeSheetOpened += 1; },
    });
    assert.equal(Array.from(qbar.querySelectorAll('button')).some((b) => b.textContent === '合并发送'), false);

    composer.renderCodexComposerExtras({
      queueBarEl: qbar,
      items: [{ id: 'q1', text: '第一条' }, { id: 'q2', text: '第二条' }],
      canWrite: true,
      isBusy: true,
      onOpenQueueSheet: () => {},
      onOpenMergeSheet: () => { mergeSheetOpened += 1; },
    });
    const barMergeBtn = Array.from(qbar.querySelectorAll('button')).find((b) => b.textContent === '合并发送');
    assert.ok(barMergeBtn);
    barMergeBtn.click();
    assert.equal(mergeSheetOpened, 1);

    // 2. Multi-select in openCodexQueueModal: pick #1 & #3, edit #3 live, survive updateItems, merge-send with '\n'
    let mergeCall = null;
    const modal = composer.openCodexQueueModal({
      threadTitle: '合并发送测试',
      items: [
        { id: 'q1', text: '任务一' },
        { id: 'q2', text: '任务二' },
        { id: 'q3', text: '任务三' },
      ],
      isBusy: true,
      canWrite: true,
      onMergeSendItems: async (picked, mergedText, textOverrides) => {
        mergeCall = { ids: picked.map((x) => x.id), mergedText, textOverrides };
      },
    });
    const chk1 = dom.window.document.querySelector('[data-queue-id="q1"] .rc-codex-q-check');
    const chk2 = dom.window.document.querySelector('[data-queue-id="q2"] .rc-codex-q-check');
    const chk3 = dom.window.document.querySelector('[data-queue-id="q3"] .rc-codex-q-check');
    const ta3 = dom.window.document.querySelector('[data-queue-id="q3"] textarea');
    const mergeBtn = Array.from(dom.window.document.querySelectorAll('.rc-codex-q-merge-bar button')).find((b) =>
      b.textContent.startsWith('合并发送')
    );
    assert.ok(chk1 && chk2 && chk3 && ta3 && mergeBtn);
    assert.equal(mergeBtn.disabled, true, 'merge button disabled with < 2 selected');

    chk1.checked = true;
    chk1.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.equal(mergeBtn.disabled, true, 'merge button still disabled with only 1 selected');

    chk3.checked = true;
    chk3.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.equal(mergeBtn.disabled, false);
    assert.equal(mergeBtn.textContent, '合并发送 (2)');

    ta3.value = '任务三（已改）';
    ta3.dispatchEvent(new dom.window.Event('input', { bubbles: true }));

    // Live background update must preserve checked boxes and edited textarea
    modal.updateItems([
      { id: 'q1', text: '任务一' },
      { id: 'q2', text: '任务二' },
      { id: 'q3', text: '任务三' },
      { id: 'q4', text: '任务四' },
    ]);
    assert.equal(dom.window.document.querySelector('[data-queue-id="q1"] .rc-codex-q-check')?.checked, true);
    assert.equal(dom.window.document.querySelector('[data-queue-id="q3"] .rc-codex-q-check')?.checked, true);
    assert.equal(dom.window.document.querySelector('[data-queue-id="q2"] .rc-codex-q-check')?.checked, false);
    assert.equal(dom.window.document.querySelector('[data-queue-id="q3"] textarea')?.value, '任务三（已改）');

    mergeBtn.click();
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(mergeCall, {
      ids: ['q1', 'q3'],
      mergedText: '任务一\n任务三（已改）',
      textOverrides: { q3: '任务三（已改）' },
    });
    assert.equal(dom.window.document.querySelector('[data-queue-id="q1"]'), null);
    assert.equal(dom.window.document.querySelector('[data-queue-id="q3"]'), null);
    assert.ok(dom.window.document.querySelector('[data-queue-id="q2"]'), 'unselected q2 remains in modal');
    assert.ok(dom.window.document.querySelector('[data-queue-id="q4"]'), 'unselected q4 remains in modal');
    modal.close();
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.localStorage = prevLS;
    dom.window.close();
  }
});
