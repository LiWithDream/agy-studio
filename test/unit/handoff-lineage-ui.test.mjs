/**
 * Pure JSDOM unit tests for Milestone Handoff and project memory UI contracts:
 * Lexical prompt injection, slim anchors-pill (manual executeHandoff, archiveParent,
 * copyOnly fallback, compactionCount signal), dismissible G>=3
 * Autonomy Pill, quota-popover manual handoff button, and Overview memory drawer.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('setComposerText handles 40 KB multi-line prompt injection without truncation', async () => {
  const { JSDOM } = await import('jsdom');
  const { createInlineUndoModule } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'desktop', 'modules', 'inline-undo.mjs')).href
  );
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>');
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  let mod = null;
  try {
    mod = createInlineUndoModule({ FEAT: {}, L: (zh) => zh, state: {}, hooks: {} });
    const bigLines = [];
    for (let i = 0; i < 400; i += 1) {
      bigLines.push(`Line ${i}: ${'A'.repeat(92)}`);
    }
    const prompt40Kb = bigLines.join('\n');
    assert.ok(prompt40Kb.length > 40_000);

    let renderedOut = '';
    const fakeRoot = {
      clearCalled: false,
      clear() {
        this.clearCalled = true;
      },
      append(p) {
        renderedOut = p.children.map((c) => (c.kind === 'lb' ? '\n' : c.text)).join('');
      },
    };
    function FakePara() {
      this.children = [];
      this.append = (n) => this.children.push(n);
      this.selectEnd = () => {};
    }
    function FakeText(t) {
      this.kind = 'text';
      this.text = t;
    }
    function FakeLb() {
      this.kind = 'lb';
    }
    const fakeEd = {
      _nodes: new Map([
        ['paragraph', { klass: FakePara }],
        ['text', { klass: FakeText }],
        ['linebreak', { klass: FakeLb }],
      ]),
      getEditorState: () => ({ _nodeMap: new Map([['root', { getWritable: () => fakeRoot }]]) }),
      update: (fn) => fn(),
    };
    mod.setComposerText({ inputBoxRef: { current: { lexicalRef: { current: fakeEd } } } }, prompt40Kb);
    assert.equal(fakeRoot.clearCalled, true);
    assert.equal(renderedOut, prompt40Kb);
  } finally {
    mod?.dispose?.();
    globalThis.document = prevDoc;
  }
});

test('JSDOM lifecycle: G3 handoff dismissal survives reload, preserves manual handoff and resurfaces at G4 for one-click launch', async t => {
  const { JSDOM } = await import('jsdom');
  const { createAnchorsPillRuntime } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'desktop', 'modules', 'anchors-pill.mjs')).href
  );
  const { createAutonomyPillRuntime } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'desktop', 'modules', 'autonomy-pill.mjs')).href
  );

  const dom = new JSDOM(
    '<!DOCTYPE html><html data-ag-ux-lang="zh-CN"><body><div class="chat-col"><div id="antigravity.agentSidePanelInputBox"><div data-lexical-editor="true"></div><div class="agy-composer-footer"><div><button type="button">+</button></div></div></div></div></body></html>',
    { url: 'http://localhost/c/conv-old-1' }
  );
  const keys = ['window', 'document', 'location', 'navigator', 'localStorage', 'CustomEvent'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const k of keys) Object.defineProperty(globalThis, k, { value: dom.window[k], configurable: true, writable: true });

  try {
    dom.window.__ag_last_metrics = { cascadeId: 'conv-old-1', metrics: { compactionCount: 0 } };
    const convStore = {
      'conv-old-1': { exists: true, archived: false, title: '认证重构任务', customTitle: '认证重构任务', storeReady: true },
    };
    const opened = [];
    const archived = [];
    const renamed = [];
    const notices = [];
    const rpcCalls = [];
    const launchedArgs = [];
    const handoffOverrides = {};
    let statusOverride = {
      ok: true,
      compactionCount: 0,
      handoffRecommended: false,
      repoRoot: '/tmp/repo',
    };

    dom.window.__agProjectCall = async (action, payload) => {
      rpcCalls.push({ action, payload });
      if (action === 'anchors.status.get') return statusOverride;
      if (action === 'anchors.handoff.create') {
        return {
          ok: true,
          mode: 'prompt_ready',
          handoffPrompt: '## Handoff Brief\nKeep going',
          handoffNonce: 'nonce-abc',
          fallbackTitle: '认证重构任务 · 续',
          repoRoot: '/tmp/repo',
          ...handoffOverrides,
        };
      }
      return { ok: true };
    };

    dom.window.__agyStudio = {
      resolveActiveConversationContext: (cid) => ({
        cid,
        projectId: 'proj-1',
        projectName: 'MAGA',
        repoRoot: '/tmp/repo',
        title: convStore[cid]?.title || '',
        activeModelLabel: 'Gemini 4',
      }),
      getConversationInfo: (cid) => convStore[cid] || { exists: false, storeReady: true },
      openConversationFromProject: (cid) => {
        opened.push(cid);
        return true;
      },
      archiveConversation: async (cid, flag) => {
        archived.push({ cid, flag });
        return true;
      },
      renameConversation: async (cid, title) => {
        renamed.push({ cid, title });
        if (!convStore[cid]) convStore[cid] = { exists: true, archived: false, storeReady: true };
        convStore[cid].title = title;
        convStore[cid].customTitle = title;
        return true;
      },
      launchMilestoneHandoffChat: async (args) => {
        convStore['conv-new-2'] = { exists: true, archived: false, title: '', customTitle: '', storeReady: true };
        launchedArgs.push(args);
        return { ok: true, status: 'created', newConversationId: 'conv-new-2' };
      },
      showProjectsFloatingNotice: (msg) => notices.push(msg),
    };

    const studioPrefs = { get: () => ({ autonomyProfile: 'guarded', anchorsMode: 'semi', conversationMemoryEnabled: false }), subscribe: () => () => {} };
    let anchorsRt, autonomyRt;
    function createRuntimes() {
      anchorsRt = createAnchorsPillRuntime({ studioPrefs, onStateChange: () => autonomyRt?.sync() });
      autonomyRt = createAutonomyPillRuntime({ studioPrefs, handoffController: anchorsRt });
    }
    createRuntimes();

    try {
      // 1. Idle (G=0) -> #agy-autonomy-pill is hidden and no menu / lineage bar exists
      anchorsRt.sync();
      await new Promise((r) => setTimeout(r, 20));
      autonomyRt.sync();
      const idlePill = dom.window.document.getElementById('agy-autonomy-pill');
      assert.ok(!idlePill || idlePill.hidden === true, 'idle state hides #agy-autonomy-pill');
      assert.equal(dom.window.document.getElementById('agy-autonomy-menu'), null);
      assert.equal(dom.window.document.getElementById('agy-handoff-lineage-bar'), null);

      // Only metrics scoped to this conversation may advance the generation.
      dom.window.__ag_last_metrics = { cascadeId: 'conv-old-1', metrics: { compactionCount: 2 } };
      statusOverride = { ...statusOverride, compactionCount: 2, handoffRecommended: false };
      anchorsRt.fetchStatus('conv-old-1', true);
      await new Promise((r) => setTimeout(r, 20));
      autonomyRt.sync();
      assert.equal(anchorsRt.getSignal('conv-old-1').compactionCount, 2);
      assert.equal(anchorsRt.getSignal('conv-old-1').recommended, false);
      const pillAtG2 = dom.window.document.getElementById('agy-autonomy-pill');
      assert.ok(!pillAtG2 || pillAtG2.hidden === true, 'G=2 must not show proactive handoff banner');

      for (const scope of [{}, { cascadeId: 'other' }]) {
        dom.window.__ag_last_metrics = { ...scope, metrics: { compactionCount: 3 } };
        assert.equal(anchorsRt.getSignal().compactionCount, 2);
        assert.equal(anchorsRt.getSignal().recommended, false);
      }
      dom.window.__ag_last_metrics = { cascadeId: 'conv-old-1', metrics: { compactionCount: 3 } };
      statusOverride = { ...statusOverride, compactionCount: 3, handoffRecommended: true };
      anchorsRt.fetchStatus('conv-old-1', true);
      await new Promise((r) => setTimeout(r, 20));
      autonomyRt.sync();
      assert.equal(anchorsRt.getSignal('conv-old-1').compactionCount, 3);
      const pillAtG3 = dom.window.document.getElementById('agy-autonomy-pill');
      assert.equal(anchorsRt.getSignal().recommended, true);
      assert.equal(pillAtG3.hidden, false);
      assert.equal(dom.window.document.querySelectorAll('#agy-rule-proposal-bar').length, 0);
      assert.equal(pillAtG3.dataset.state, 'handoff');
      assert.equal(pillAtG3.dataset.tone, 'neutral');
      assert.equal(pillAtG3.querySelector('.agy-auto-tight').textContent, 'G3');
      const dismiss = pillAtG3.querySelector('.agy-auto-dismiss');
      assert.equal(dismiss.hidden, false);
      dismiss.click();
      assert.equal(pillAtG3.hidden, true);
      assert.equal(anchorsRt.getSignal().recommended, false);
      assert.equal(JSON.parse(dom.window.localStorage.getItem('agy_studio_handoff_dismissed_v1'))['conv-old-1'], 3);

      autonomyRt.dispose();
      anchorsRt.dispose();
      createRuntimes();
      await anchorsRt.fetchStatus('conv-old-1', true);
      autonomyRt.sync();
      assert.equal(anchorsRt.getSignal().dismissedGen, 3);
      assert.equal(anchorsRt.getSignal().recommended, false);
      assert.equal(dom.window.document.querySelector('#agy-autonomy-pill:not([hidden])'), null);

      // 3. Direct manual executeHandoff creates new chat, archives parent, upgrades title, and stays quiet in Autonomy Pill
      const ok = await anchorsRt.executeHandoff({ cid: 'conv-old-1' });
      await new Promise((r) => setTimeout(r, 35));
      assert.equal(ok, true);
      const createCall = rpcCalls.find((c) => c.action === 'anchors.handoff.create');
      assert.ok(createCall, 'manual executeHandoff invokes anchors.handoff.create');
      assert.equal(createCall.payload.archiveParent, true);
      assert.equal('retireParentSchedules' in createCall.payload, false, 'dead retireParentSchedules field removed');
      assert.deepEqual(archived, [{ cid: 'conv-old-1', flag: true }]);
      assert.equal(renamed.some((r) => r.cid === 'conv-new-2' && r.title === '认证重构任务 · 续'), true);
      assert.ok(notices.length >= 1);
      assert.equal(launchedArgs[0]?.matchToken, 'nonce-abc', 'renderer launch receives handoffNonce as matchToken');
      assert.deepEqual(opened, []);

      autonomyRt.sync();
      const pillAfter = dom.window.document.getElementById('agy-autonomy-pill');
      assert.ok(!pillAfter || pillAfter.hidden === true, 'no handed_off dock pill after manual handoff');

      // 4. copyOnly fallback builds prompt without archiving parent
      const copiedTexts = [];
      Object.defineProperty(dom.window.navigator, 'clipboard', {
        value: { writeText: async (text) => { copiedTexts.push(text); } },
        configurable: true,
      });
      const archivedBeforeCopy = archived.length;
      const copiedOk = await anchorsRt.executeHandoff({ cid: 'conv-old-1', copyOnly: true });
      assert.equal(copiedOk, true);
      assert.equal(copiedTexts.length, 1);
      assert.match(copiedTexts[0], /Handoff Brief/);
      assert.equal(archived.length, archivedBeforeCopy, 'copyOnly must not archive parent');

      dom.window.__ag_last_metrics = { cascadeId: 'conv-old-1', metrics: { compactionCount: 4 } };
      autonomyRt.sync();
      const pillAtG4 = dom.window.document.getElementById('agy-autonomy-pill');
      assert.equal(pillAtG4.hidden, false);
      assert.equal(pillAtG4.querySelector('.agy-auto-tight').textContent, 'G4');
      const launchesBefore = launchedArgs.length;
      const execute = anchorsRt.executeHandoff;
      const clicks = [];
      anchorsRt.executeHandoff = (args) => {
        clicks.push(args);
        return execute(args);
      };
      pillAtG4.querySelector('.agy-auto-main').click();
      assert.deepEqual(clicks, [{ cid: 'conv-old-1', copyOnly: false }]);
      await new Promise((resolve) => setTimeout(resolve, 35));
      assert.equal(launchedArgs.length, launchesBefore + 1);

      const bridge = dom.window.__agyStudio;
      const run = (copyOnly = false) => execute({ cid: 'conv-old-1', copyOnly });
      handoffOverrides.handoffNonceWriteFailed = true;
      const warning = /锚点继承写入失败|anchor inheritance write failed/i;
      await t.test('Missing IDs never archive and clipboard fallbacks report writes and nonce failures', async () => {
        const before = archived.length;
        handoffOverrides.newConversationId = '   ';
        bridge.launchMilestoneHandoffChat = async () => ({ ok: true, status: 'created', newConversationId: '  ' });
        const copies = copiedTexts.length;
        assert.equal(await run(), false);
        assert.equal(copiedTexts.length, copies + 1);
        assert.match(notices.at(-1), /missing_conversation_id/);
        assert.match(notices.at(-1), /已复制交接摘要|copied handoff brief/i);
        assert.match(notices.at(-1), warning);
        dom.window.navigator.clipboard.writeText = async () => { throw new Error('denied'); };
        for (const launch of [
          bridge.launchMilestoneHandoffChat, async () => ({ ok: false, error: 'offline' }),
          async () => { throw new Error('offline'); }, undefined,
        ]) {
          bridge.launchMilestoneHandoffChat = launch;
          assert.equal(await run(), false);
          assert.match(notices.at(-1), /剪贴板写入失败|clipboard write failed/i);
          assert.doesNotMatch(notices.at(-1), /已复制|copied|已归档|parent archived/i);
          assert.match(notices.at(-1), warning);
        }
        assert.equal(await run(true), false);
        assert.match(notices.at(-1), warning);
        assert.equal(archived.length, before);
        assert.deepEqual(opened, []);
      });

      await t.test('Handoff awaits archive refusal or rejection and honors daemon archive confirmation', async () => {
        bridge.launchMilestoneHandoffChat = async () => ({ ok: true, status: 'created', newConversationId: ' conv-new-2 ' });
        let attempts = 0;
        for (const reject of [false, true]) {
          let settled = false;
          bridge.archiveConversation = async () => {
            attempts++;
            await new Promise(resolve => setTimeout(resolve, 5));
            settled = true;
            if (reject) throw new Error('offline');
            return false;
          };
          assert.equal(await run(), true);
          assert.equal(settled, true);
          assert.match(notices.at(-1), /原对话未归档|parent not archived/i);
          assert.doesNotMatch(notices.at(-1), /已归档原对话|parent archived/i);
          assert.match(notices.at(-1), warning);
          assert.equal(renamed.at(-1).cid, 'conv-new-2');
        }
        Object.assign(handoffOverrides, { newConversationId: ' conv-new-3 ', parentArchived: true });
        assert.equal(await run(), true);
        assert.deepEqual(opened, ['conv-new-3']);
        assert.equal(attempts, 2);
        assert.match(notices.at(-1), /已归档原对话|parent archived/i);
        assert.match(notices.at(-1), warning);
      });
    } finally {
      autonomyRt.dispose();
      anchorsRt.dispose();
    }
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
    dom.window.close();
  }
});

test('quota-popover renders [data-ag-qp-handoff] and dispatches direct handoff with active cid', async () => {
  const { JSDOM } = await import('jsdom');
  const { createQuotaPopoverController } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'desktop', 'modules', 'quota-popover.mjs')).href
  );

  const dom = new JSDOM(
    '<!DOCTYPE html><html><body><button id="ag-claude-ctx-ring" type="button"></button></body></html>',
    { url: 'http://localhost/c/cid-qp-1' }
  );
  const keys = ['window', 'document', 'location', 'localStorage', 'CustomEvent'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const k of keys) Object.defineProperty(globalThis, k, { value: dom.window[k], configurable: true, writable: true });

  try {
    const rtState = {
      disposed: false,
      quotaPopoverOpen: false,
      latestCtxState: { cascadeId: 'cid-qp-1', hasData: true, pct: 42, ratioText: '420k / 1M', outText: '' },
      cachedUserTierName: 'Pro',
      cachedQuotaGroups: [{ displayName: 'Gemini', buckets: [{ window: '5h', remainingFraction: 0.8 }] }],
      quotaFetchInFlight: false,
      lastForceQuotaFetchTs: Date.now(),
    };
    const rt = {
      FEAT: { i18n: true, contextRing: true },
      L: (zh, en) => zh || en,
      state: rtState,
      frame: (fn) => fn(),
      later: () => 1,
      cancelLater: () => {},
    };
    let compactStatus = 'ready';
    const ctl = createQuotaPopoverController(rt, {
      SVG_COMPACT_ICON: '<svg></svg>',
      SVG_COMPACT_DONE: '<svg></svg>',
      getActiveCascadeId: () => 'cid-qp-1',
      getActiveInputBox: () => null,
      isPaneCurrentlyRunning: () => false,
      detectCompactStatus: () => compactStatus,
      extractCompactLabels: () => ({ preUsed: '', limitLabel: '', summaryLabel: '', summaryPct: 0 }),
      triggerConversationCompact: () => {},
      discoverQuotaService: () => false,
      fetchQuotaSummary: () => {},
    });

    const dispatched = [];
    rt.anchors = { executeHandoff: (args) => dispatched.push(args) };
    const ring = dom.window.document.getElementById('ag-claude-ctx-ring');
    ctl.updateComposerRingVisuals();
    assert.match(ring.title, /点击查看限额、压缩或在新对话继续/);
    assert.doesNotMatch(ring.title, /已压缩/);
    rtState.latestCtxState.compactionCount = 2;
    ctl.updateComposerRingVisuals();
    assert.match(ring.title, /已压缩 2 次 · 点击查看限额、压缩或在新对话继续/);
    rt.anchors.getSignal = (cid) => ({ compactionCount: cid === 'cid-qp-1' ? 3 : 0 });
    compactStatus = 'compacted';
    ctl.updateComposerRingVisuals();
    assert.match(ring.title, /已压缩 3 次 · 点击查看限额、压缩或在新对话继续/);
    compactStatus = 'ready';

    ctl.openQuotaPopover();
    const pop = dom.window.document.getElementById('ag-claude-quota-popover');
    assert.ok(pop);
    assert.equal(pop.getAttribute('data-open'), 'true');
    const handoffBtn = pop.querySelector('[data-ag-qp-handoff]');
    assert.ok(handoffBtn, 'quota popover must include [data-ag-qp-handoff]');
    assert.equal(handoffBtn.disabled, false);

    handoffBtn.click();
    assert.deepEqual(dispatched, [{ cid: 'cid-qp-1' }]);
    assert.equal(pop.getAttribute('data-open'), 'false', 'clicking handoff closes quota popover');
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
    dom.window.close();
  }
});

test('anchors-pill only syncs in anchors mode and never mounts composer bars for stale daemon payloads', async t => {
  const { JSDOM } = await import('jsdom');
  const { createAnchorsPillRuntime } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'desktop', 'modules', 'anchors-pill.mjs')).href
  );
  const dom = new JSDOM(
    '<!doctype html><html data-ag-ux-lang="en"><body><div class="chat-col"><div id="antigravity.agentSidePanelInputBox"><div data-lexical-editor="true"></div></div></div></body></html>',
    { url: 'http://localhost/c/cid-mem-1' }
  );
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const rpcCalls = [];
    dom.window.__agProjectCall = async (action, payload) => {
      rpcCalls.push({ action, payload });
      return {
        ok: true, compactionCount: 3, cid: payload.cascadeId,
        pendingProposals: payload.cascadeId === 'cid-mem-1' ? [{ proposalId: 'legacy' }] : [],
        recentMemoryNote: { noteId: 'legacy', topic: 'quirks' },
      };
    };
    let curPrefs = { anchorsMode: 'off', conversationMemoryEnabled: true };
    const listeners = new Set();
    const studioPrefs = {
      get: () => curPrefs,
      subscribe: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };
    const flush = async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    };
    const rt = createAnchorsPillRuntime({ studioPrefs });
    const setMode = mode => {
      curPrefs = { ...curPrefs, anchorsMode: mode };
      for (const fn of listeners) fn(curPrefs, 'patch');
    };
    try {
      rt.sync();
      await flush();
      assert.deepEqual(rpcCalls, []);
      setMode('semi');
      await flush();
      assert.equal(rt.getSignal().compactionCount, 3);
      assert.equal(rt.getSignal().recommended, true);
      assert.equal(dom.window.document.querySelector('#agy-rule-proposal-bar'), null);

      dom.window.history.replaceState({}, '', '/c/cid-mem-2');
      rt.sync();
      await flush();
      assert.equal(dom.window.document.querySelector('#agy-rule-proposal-bar'), null);
      assert.deepEqual(rpcCalls.map(c => [c.action, c.payload.cascadeId]), [
        ['anchors.status.get', 'cid-mem-1'], ['anchors.status.get', 'cid-mem-2'],
      ]);

      const settle = () => {
        rt.write(null, { cid: 'cid-mem-2', running: true, handoffBusy: true });
        rt.write(null, { cid: 'cid-mem-2', running: false, handoffBusy: false });
      };
      settle();
      assert.equal(rpcCalls.length, 2);
      t.mock.timers.tick(460);
      await flush();
      assert.equal(rpcCalls.length, 3);
      settle();
      setMode('off');
      t.mock.timers.tick(500);
      dom.window.history.replaceState({}, '', '/c/cid-mem-3');
      rt.sync();
      await flush();
      assert.equal(rpcCalls.length, 3);
      assert.equal(rt.getSignal().enabled, false);

      await t.test('Overview memory drawer still opens the project index with handoff disabled', async () => {
        const { createOverviewQuickBar } = await import('../../desktop/modules/overview-quick-bar.mjs');
        const project = { id: 'repo', name: 'Demo', dirPath: '/repo' };
        const opened = [];
        dom.window.__agProjectCall = async (action, payload) => {
          rpcCalls.push({ action, payload });
          if (action === 'studio.guidelines.get') {
            return {
              ok: true, repoRoot: payload.repoRoot, memoryIndexMounted: true,
              memory: { exists: true, indexExists: true, topics: [] },
              globalBoundaries: { exists: false, count: 0 },
            };
          }
          return { ok: true, activeAnchors: [{ kind: 'veto', text: 'Keep this lesson' }], lastReanchor: null };
        };
        const bar = createOverviewQuickBar({ L: zh => zh }, {
          resolveActiveOverviewWorkspace: () => ({ project }),
          openProjectDocModal: (...args) => opened.push(args),
        });
        try {
          const doc = dom.window.document;
          bar.sync(doc.body, doc.body.firstElementChild, 'cid-mem-3', true);
          doc.querySelector('[data-ov-quick="anchors"]').click();
          await flush();
          assert.equal(rpcCalls.at(-1).action, 'anchors.status.get');
          const anchorsDrawer = doc.querySelector('.ag-ov-anchors-drawer');
          assert.match(anchorsDrawer.textContent, /Keep this lesson/);
          doc.querySelector('[data-ov-quick="memory"]').click();
          await flush();
          const memDrawer = doc.querySelector('.ag-ov-memory-drawer');
          memDrawer.querySelector('[data-ov-mem-open="memory"]').click();
          assert.deepEqual(opened, [[project, { kind: 'doc', relPath: '.agents/memory/MEMORY.md' }]]);
          assert.equal(doc.querySelector('#agy-rule-proposal-bar'), null);
        } finally { bar.dispose(); }
      });
    } finally {
      rt.dispose();
    }
  } finally {
    t.mock.timers.reset();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
    dom.window.close();
  }
});
