import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { JSDOM } from 'jsdom';

import { parseConversationMetrics } from '../core/daemon/metrics-db.mjs';
import { createMagaKernel } from '../studio/core/kernel.mjs';
import { resetBackgroundTaskStatusCache } from '../studio/daemon/bg-task-status.mjs';
import { collectSubagentMetrics, resetSubagentMetricsCache } from '../studio/daemon/subagent-metrics.mjs';
import { createSubagentFooterRuntime } from '../studio/modules/subagent-footer.mjs';
import { buildSubagentMenu, renderSubTaskPill } from '../studio/modules/subagent/pills.mjs';
import { collectEnrichedChildren, createSubagentLifecycleStore, getSubagentDisplayMeta } from '../studio/modules/subagent/state.mjs';
import { createStepStreamModule } from '../user/src/modules/step-stream.mjs';

function encodeVarint(n) {
  const bytes = [];
  let v = BigInt(n);
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}

function pbVarint(fieldNum, val) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(val)]);
}

function pbBytes(fieldNum, bufOrStr) {
  const buf = typeof bufOrStr === 'string' ? Buffer.from(bufOrStr, 'utf8') : bufOrStr;
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf]);
}

function pbTimestamp(sec) {
  return pbVarint(1, Math.floor(sec));
}

function buildRawSummary({ parentId, typeName, role }) {
  const spec = Buffer.concat([
    typeName ? pbBytes(1, typeName) : Buffer.alloc(0),
    role ? pbBytes(2, role) : Buffer.alloc(0),
  ]);
  const meta = Buffer.concat([
    parentId ? pbBytes(5, parentId) : Buffer.alloc(0),
    parentId ? pbBytes(6, parentId) : Buffer.alloc(0),
    pbBytes(8, spec),
  ]);
  return pbBytes(17, meta);
}

function createMinimalConvDb(dbPath, { stepIdx = 1, stepStatus = 3, toolName = '', cmd = '', startedAtSec = 0 } = {}) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
  `);
  const usage = Buffer.concat([pbVarint(2, 1200), pbVarint(3, 400), pbVarint(5, 800)]);
  const chat = Buffer.concat([pbBytes(4, usage), pbBytes(21, 'Gemini 4 Hydrogen (XHigh)')]);
  db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, pbBytes(1, chat));

  let metaBuf = Buffer.alloc(0);
  if (startedAtSec > 0) {
    metaBuf = Buffer.concat([metaBuf, pbBytes(1, pbTimestamp(startedAtSec))]);
  }
  if (toolName) {
    const tc = Buffer.concat([
      pbBytes(2, toolName),
      pbBytes(3, JSON.stringify(cmd ? { CommandLine: cmd } : {})),
    ]);
    metaBuf = Buffer.concat([metaBuf, pbBytes(4, tc)]);
  }
  db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)').run(
    stepIdx,
    toolName === 'run_command' ? 12 : 15,
    stepStatus,
    metaBuf.length ? metaBuf : null,
    null
  );
  db.close();
}

function withJsdom(html, url, fn) {
  const dom = new JSDOM(html, { url, pretendToBeVisual: true });
  const win = dom.window;
  const keys = [
    'window',
    'document',
    'location',
    'history',
    'localStorage',
    'Node',
    'Element',
    'HTMLElement',
    'Event',
    'CustomEvent',
    'PopStateEvent',
    'MouseEvent',
    'WheelEvent',
    'MutationObserver',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'getComputedStyle',
  ];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const k of keys) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: win[k] });
  }
  globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
  return Promise.resolve()
    .then(() => fn(win, win.document))
    .finally(() => {
      for (const k of keys) {
        const desc = prev.get(k);
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete globalThis[k];
      }
      dom.window.close();
    });
}

test('metrics-db extracts subagentSpec.role and lastModifiedMs from raw_summary and prioritizes active/newest children', () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), 'agy-sub-metrics-'));
  try {
    const convDir = path.join(rootDir, 'conversations');
    mkdirSync(convDir, { recursive: true });
    const parentId = '11111111-1111-4111-8111-111111111111';
    const kidA = '22222222-2222-4222-8222-222222222222';
    const kidB = '33333333-3333-4333-8333-333333333333';
    createMinimalConvDb(path.join(convDir, `${parentId}.db`));
    createMinimalConvDb(path.join(convDir, `${kidA}.db`));
    createMinimalConvDb(path.join(convDir, `${kidB}.db`));

    const sumDb = new DatabaseSync(path.join(rootDir, 'conversation_summaries.db'));
    sumDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        agent_name TEXT,
        status TEXT,
        not_fully_idle INTEGER,
        killed INTEGER,
        parent_conversation_id TEXT,
        last_modified_time TEXT,
        raw_summary BLOB
      );
    `);
    const ins = sumDb.prepare(`
      INSERT INTO conversation_summaries
      (conversation_id, title, agent_name, status, not_fully_idle, killed, parent_conversation_id, last_modified_time, raw_summary)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    ins.run(
      kidA,
      '',
      'worker',
      'CASCADE_RUN_STATUS_IDLE',
      0,
      0,
      parentId,
      '2026-12-07 15:10:00+00:00',
      buildRawSummary({ parentId, typeName: 'worker', role: 'Tunnel Watchdog Worker' })
    );
    ins.run(
      kidB,
      '',
      'runner',
      'CASCADE_RUN_STATUS_RUNNING',
      1,
      0,
      parentId,
      '2026-12-07 15:30:00+00:00',
      buildRawSummary({ parentId, typeName: 'runner', role: 'MAGA Codex E2E Runner' })
    );
    sumDb.close();

    const parsed = parseConversationMetrics(parentId, convDir);
    assert.ok(parsed && parsed.hasData);
    assert.equal(parsed.stats.children.length, 2);
    assert.equal(parsed.stats.children[0].id, kidB, 'running child sorted first');
    assert.equal(parsed.stats.children[0].role, 'MAGA Codex E2E Runner');
    assert.ok(parsed.stats.children[0].lastModifiedMs > parsed.stats.children[1].lastModifiedMs);
    assert.equal(parsed.stats.children[1].role, 'Tunnel Watchdog Worker');
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('subagent-metrics uses per-step startedAtMs and exact task-<stepIdx>.log without bleed from older task logs', () => {
  resetSubagentMetricsCache();
  resetBackgroundTaskStatusCache();
  const rootDir = mkdtempSync(path.join(tmpdir(), 'agy-sub-task-ts-'));
  try {
    const convDir = path.join(rootDir, 'conversations');
    const brainDir = path.join(rootDir, 'brain');
    const cid = '44444444-4444-4444-8444-444444444444';
    const tasksDir = path.join(brainDir, cid, '.system_generated', 'tasks');
    mkdirSync(convDir, { recursive: true });
    mkdirSync(tasksDir, { recursive: true });

    const nowMs = 1_796_660_000_000;
    const oldLogSec = Math.floor((nowMs - 20 * 60_000) / 1000);
    const activeStartSec = Math.floor((nowMs - 25_000) / 1000);
    const activeLogMtimeSec = Math.floor((nowMs - 4_000) / 1000);

    // Older finished command log from 20m ago + current running command at step 115
    const oldLog = path.join(tasksDir, 'task-10.log');
    const curLog = path.join(tasksDir, 'task-115.log');
    writeFileSync(oldLog, 'old finished output\n');
    writeFileSync(curLog, 'running test output\n');
    utimesSync(oldLog, oldLogSec, oldLogSec);
    utimesSync(curLog, activeLogMtimeSec, activeLogMtimeSec);

    const dbPath = path.join(convDir, `${cid}.db`);
    createMinimalConvDb(dbPath, {
      stepIdx: 115,
      stepStatus: 1,
      toolName: 'run_command',
      cmd: 'npm test',
      startedAtSec: activeStartSec,
    });
    utimesSync(dbPath, activeStartSec, activeStartSec);

    const res = collectSubagentMetrics(
      { cascadeId: cid },
      { conversationsDir: convDir, brainDir, summariesDbPath: '', now: nowMs }
    );
    assert.equal(res.ok, true);
    assert.equal(res.state, 'bg-running');
    assert.equal(res.activeBgCount, 1);
    assert.equal(res.bgTasks[0].stepIdx, 115);
    assert.equal(res.bgTasks[0].elapsedMs, 25_000, 'elapsed uses step 115 createdAt instead of 20m-old task-10.log');
    assert.equal(res.bgTasks[0].silentMs, 4_000, 'silent uses task-115.log mtime');
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('subagent lifecycle immediately retires completed children and keeps history collapsed in menu', () => {
  const now = 1_800_000_000_000;
  const store = createSubagentLifecycleStore();
  const children = collectEnrichedChildren('parent-1', {
    metricsPayload: {
      cascadeId: 'parent-1',
      stats: {
        children: [
          { id: 'c-run', role: 'E2E Runner', agentName: 'runner', running: true, calls: 5, outTok: 900, lastModifiedMs: now - 5_000 },
          { id: 'c-fresh', role: 'Plugin Worker', agentName: 'worker', running: false, calls: 4, outTok: 600, lastModifiedMs: now - 1_000 },
          { id: 'c-old', role: 'Ancient Scout', agentName: 'scout', running: false, calls: 3, outTok: 200, lastModifiedMs: now - 25 * 60_000 },
          { id: 'c-swarm', role: 'Swarm Worker (review-opus)', agentName: 'review-opus', running: false, killed: true, calls: 2, outTok: 300, lastModifiedMs: now - 10_000 },
        ],
      },
    },
    now,
  });

  assert.deepEqual(getSubagentDisplayMeta(children.find((c) => c.id === 'c-fresh')), {
    primary: 'Plugin Worker',
    tag: 'worker',
    full: 'Plugin Worker (worker)',
  });
  assert.deepEqual(getSubagentDisplayMeta(children.find((c) => c.id === 'c-swarm')), {
    primary: 'review-opus',
    tag: 'swarm',
    full: 'Swarm Worker (review-opus)',
  });

  const c1 = store.classify(children, { auxOpen: false, activeTabId: '' });
  assert.equal(c1.shouldShowMainPill, true);
  assert.deepEqual(c1.active.map((c) => c.id), ['c-run']);
  assert.deepEqual(c1.unreadDone, []);
  assert.deepEqual(c1.relevant.map((c) => c.id), ['c-run']);
  assert.equal(c1.history.length, 3, 'freshly completed, aged-out, and killed children move immediately into collapsed history');

  const menuDom = new JSDOM('<!doctype html><html><body></body></html>');
  const menuDoc = menuDom.window.document;
  try {
    const collapsedHost = menuDoc.createElement('div');
    collapsedHost.appendChild(buildSubagentMenu({ ...c1, showHistory: false, doc: menuDoc }));
    assert.match(collapsedHost.textContent || '', /E2E Runner/);
    assert.equal((collapsedHost.textContent || '').includes('Plugin Worker'), false, 'completed child stays hidden in history until expanded');
    assert.equal(collapsedHost.querySelector('[data-agy-sub-clear-done="1"]'), null);
    assert.ok(collapsedHost.querySelector('[data-agy-toggle-sub-history="1"]'));
    assert.equal((collapsedHost.textContent || '').includes('Ancient Scout'), false, 'history rows stay hidden until expanded');

    const expandedHost = menuDoc.createElement('div');
    expandedHost.appendChild(buildSubagentMenu({ ...c1, showHistory: true, doc: menuDoc }));
    assert.match(expandedHost.textContent || '', /Plugin Worker/);
    assert.match(expandedHost.textContent || '', /Ancient Scout/);
  } finally {
    menuDom.window.close();
  }

  // Once the last active child finishes, main pill exits immediately (even if a completed child is open in split pane)
  const onlyDone = children.map((c) => (c.id === 'c-run' ? { ...c, running: false, state: 'done' } : c));
  const cOpen = store.classify(onlyDone, { auxOpen: true, activeTabId: 'c-fresh' });
  assert.equal(cOpen.shouldShowMainPill, false, 'main pill exits immediately when no subagent is active');
  assert.deepEqual(cOpen.relevant, []);

  const cClosed = store.classify(onlyDone, { auxOpen: false, activeTabId: '' });
  assert.equal(cClosed.shouldShowMainPill, false);
});

test('subagent split-pane auto-follow re-engages .agy-scroll-bottom unless user scrolled up, and Overview div[data-testid="subagent-node"] hands off cleanly', async () => {
  await withJsdom(
    `<!doctype html><html><body>
      <button data-testid="toggle-overview-panel" aria-pressed="true"></button>
      <button data-testid="toggle-aux-sidebar" aria-expanded="false"></button>
      <div data-testid="overview-panel-host">
        <div data-testid="overview-panel">
          <div data-testid="subagent-node" data-cascade-id="sub-live-1">MAGA Codex Runner</div>
        </div>
      </div>
      <div data-testid="aux-pane-split">
        <div></div><div></div>
        <div>
          <div data-testid="subagent-tab-conversation" data-cascade-id="sub-live-1">
            <div data-autoscroll-overlay-host="true">
              <div data-testid="autoscroll-viewport"></div>
              <button class="agy-scroll-bottom opacity-100" aria-hidden="false"></button>
            </div>
          </div>
          <div data-testid="subagent-tab-composer">
            <div class="agy-composer-footer"><div><button></button></div><div></div></div>
          </div>
        </div>
      </div>
    </body></html>`,
    'http://127.0.0.1/c/parent-live?tab=subagent_convo__sub-live-1',
    async (win, doc) => {
      const ovBtn = doc.querySelector('[data-testid="toggle-overview-panel"]');
      const auxBtn = doc.querySelector('[data-testid="toggle-aux-sidebar"]');
      const ovPanel = doc.querySelector('[data-testid="overview-panel"]');
      const ovSubNode = doc.querySelector('div[data-testid="subagent-node"]');
      const scrollBtn = doc.querySelector('.agy-scroll-bottom');
      const vp = doc.querySelector('[data-testid="autoscroll-viewport"]');

      let scrollBottomClicks = 0;
      scrollBtn.addEventListener('click', () => {
        scrollBottomClicks += 1;
        scrollBtn.setAttribute('aria-hidden', 'true');
        scrollBtn.className = 'agy-scroll-bottom opacity-0 pointer-events-none';
      });
      // Clicking overview toggle unmounts overview panel (simulating React unmount on close!)
      ovBtn.addEventListener('click', () => {
        const next = ovBtn.getAttribute('aria-pressed') !== 'true';
        ovBtn.setAttribute('aria-pressed', next ? 'true' : 'false');
        if (!next) ovPanel.remove();
      });
      auxBtn.addEventListener('click', () => {
        const next = auxBtn.getAttribute('aria-expanded') !== 'true';
        auxBtn.setAttribute('aria-expanded', next ? 'true' : 'false');
      });

      win.__agProjectCall = async () => ({
        ok: true,
        hasData: true,
        state: 'bg-running',
        running: true,
        llmRunning: false,
        activeBgCount: 1,
        silentMs: 2000,
        bgTasks: [{ stepIdx: 12, toolName: 'run_command', detail: 'npm test', elapsedMs: 10000, silentMs: 2000, effectiveStaleMs: 180000, isStale: false }],
      });

      const rt = createSubagentFooterRuntime({
        motionThemes: () => ({ dotColorFor: () => '#4F46E5' }),
        shortenModelName: (s) => s,
        shortenEffortBadge: (s) => s,
        studioPrefs: { get: () => ({ subagentFooterEnabled: true, motionLevel: 'off' }), subscribe: () => () => {} },
      });
      try {
        rt.sync();
        await new Promise((r) => setTimeout(r, 20));

        // Verify Overview div[data-testid="subagent-node"] received bg-running highlight & tooltip
        assert.equal(ovSubNode.getAttribute('data-agy-sub-node-state'), 'bg-running');
        assert.match(ovSubNode.getAttribute('title') || '', /npm test/);

        // Click Overview div[data-testid="subagent-node"]: Phase 1 unmounts Overview, Phase 2 still opens aux split-pane!
        ovSubNode.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
        assert.equal(ovBtn.getAttribute('aria-pressed'), 'false', 'Overview closes immediately');
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(auxBtn.getAttribute('aria-expanded'), 'true', 'Aux opens via fallback performOpenSubagent even though Overview node unmounted');
        assert.ok(scrollBottomClicks >= 1, 'Auto-follow clicks visible .agy-scroll-bottom when user has not scrolled up');

        // Clicking an inner button inside viewport does NOT detach auto-follow
        const innerBtn = doc.createElement('button');
        vp.appendChild(innerBtn);
        innerBtn.dispatchEvent(new win.Event('pointerdown', { bubbles: true }));
        scrollBtn.setAttribute('aria-hidden', 'false');
        scrollBtn.className = 'agy-scroll-bottom opacity-100';
        await new Promise((r) => setTimeout(r, 190));
        const beforeInner = scrollBottomClicks;
        rt.sync();
        assert.equal(scrollBottomClicks, beforeInner + 1, 'Clicking inner content button must not break auto-follow');

        // Now user scrolls UP -> auto-follow must yield and NOT click .agy-scroll-bottom again
        const beforeDetach = scrollBottomClicks;
        vp.dispatchEvent(new win.WheelEvent('wheel', { deltaY: -120, bubbles: true }));
        scrollBtn.setAttribute('aria-hidden', 'false');
        scrollBtn.className = 'agy-scroll-bottom opacity-100';
        rt.sync();
        assert.equal(scrollBottomClicks, beforeDetach, 'Auto-follow yields after user scrolls up');

        // User clicks .agy-scroll-bottom -> auto-follow resumes
        scrollBtn.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
        assert.equal(scrollBottomClicks, beforeDetach + 1);
        scrollBtn.setAttribute('aria-hidden', 'false');
        scrollBtn.className = 'agy-scroll-bottom opacity-100';
        rt.sync();
        assert.equal(scrollBottomClicks, beforeDetach + 2, 'Auto-follow resumes after user returns to bottom');

        // Verify renderSubTaskPill ticks smoothly with liveDeltaMs and promotes stale
        const taskEl = doc.createElement('span');
        const taskData = {
          activeBgCount: 1,
          state: 'bg-running',
          bgTasks: [{ elapsedMs: 10_000, silentMs: 175_000, effectiveStaleMs: 180_000, isStale: false, detail: 'pytest' }],
        };
        renderSubTaskPill(taskEl, taskData, { liveDeltaMs: 3_000 });
        assert.match(taskEl.innerHTML, /0:13/);
        assert.equal(taskEl.getAttribute('data-agy-task-state'), 'running');
        renderSubTaskPill(taskEl, taskData, { liveDeltaMs: 6_000 });
        assert.match(taskEl.innerHTML, /0:16/);
        assert.equal(taskEl.getAttribute('data-agy-task-state'), 'stale');
      } finally {
        rt.dispose();
      }
    }
  );
});

test('MagaKernel routes subagent-tab-conversation mutations to subagent+stream, and step-stream protects active subagent collapsibles', async () => {
  await withJsdom(
    `<!doctype html><html><body>
      <div data-testid="subagent-tab-conversation" data-agy-sub-active="1">
        <div>
          <button data-testid="worked-for-collapsible" aria-expanded="true"><span>Worked for 12s</span></button>
          <div>
            <button data-testid="tool-group-collapsible" aria-expanded="true"><span>Running command</span></button>
            <div><span>output</span></div>
          </div>
        </div>
      </div>
      <div data-testid="subagent-tab-composer"><div class="agy-composer-footer"></div></div>
    </body></html>`,
    'http://127.0.0.1/c/conv-sub-stream',
    async (win, doc) => {
      const subConv = doc.querySelector('[data-testid="subagent-tab-conversation"]');
      const workedBtn = doc.querySelector('[data-testid="worked-for-collapsible"]');
      const toolBtn = doc.querySelector('[data-testid="tool-group-collapsible"]');

      // Attach React fiber with status=8 (GENERATING) on tool group
      toolBtn.__reactFiber$test = { memoizedProps: { steps: [{ status: 8 }] }, return: null };

      let workedClicks = 0;
      let toolClicks = 0;
      workedBtn.addEventListener('click', () => {
        workedClicks += 1;
        workedBtn.setAttribute('aria-expanded', workedBtn.getAttribute('aria-expanded') === 'true' ? 'false' : 'true');
      });
      toolBtn.addEventListener('click', () => {
        toolClicks += 1;
        toolBtn.setAttribute('aria-expanded', toolBtn.getAttribute('aria-expanded') === 'true' ? 'false' : 'true');
      });

      const rtStub = {
        FEAT: { stepUnfold: true, collapseAnim: false, runningTimer: false, codeFold: false },
        L: (_zh, en) => en,
        frame: (cb) => setTimeout(cb, 0),
        state: { disposed: false },
        setLeafText: (el, txt) => { el.textContent = txt; },
        syncAttrTargetSet: () => {},
        isTrustedClick: () => false,
      };
      const stepStream = createStepStreamModule(rtStub);
      stepStream.sync();
      assert.equal(workedClicks, 0, 'Active subagent worked-for-collapsible must not auto-collapse');
      assert.equal(toolClicks, 0, 'Status=8 (GENERATING) tool-group-collapsible must not auto-collapse');
      stepStream.dispose();

      // Verify MagaKernel routes subagent-tab-conversation childList mutations to subagent + stream (not composer)
      const kernel = createMagaKernel({ minStreamSyncGapMs: 5 });
      const seenTopics = [];
      kernel.register({
        id: 'probe',
        topics: ['stream', 'subagent', 'composer'],
        write: (snap) => seenTopics.push(Array.from(snap.topics).sort().join(',')),
      });
      kernel.start();
      seenTopics.length = 0;

      const msg = doc.createElement('div');
      msg.textContent = 'step update';
      subConv.appendChild(msg);
      const deadline = Date.now() + 300;
      while (seenTopics.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(
        seenTopics.some((t) => t.includes('stream') && t.includes('subagent') && !t.includes('composer')),
        `Expected subagent+stream without composer, got: ${JSON.stringify(seenTopics)}`
      );
      kernel.dispose();
    }
  );
});

test('overview-panel.css aligns native collapsible sections (Artifacts, Subagents, Background tasks) with .ag-ov-card headers without :has()', () => {
  const css = readFileSync(path.join(process.cwd(), 'studio/styles/overview-panel.css'), 'utf8');
  assert.equal(css.includes(':has('), false, 'overview-panel.css must contain zero :has() selectors');
  assert.match(css, /:is\(\[data-ag-ov-native-artifact="1"\], \[data-ag-ov-native-tail="1"\]:not\(:empty\)\) > button\[aria-expanded\]:first-child \{/);
  assert.match(css, /> button\[aria-expanded\]:first-child > svg \{\s*order: -1 !important;/);
  assert.match(css, /> button\[aria-expanded\]:first-child > span:nth-of-type\(2\) \{\s*order: 1 !important;\s*margin-left: auto !important;/);
  assert.match(css, /> button\[aria-expanded="true"\] \+ div \{\s*border-top: 1px solid var\(--ag-ov-border\) !important;/);
  assert.match(css, /> button\[aria-expanded\]:not\(:first-child\) \{/);
  // Prevent flex-column scroll container from crushing overflow:hidden native cards to 0px/2px height
  assert.match(css, /\[data-ag-ov-native-artifact="1"\] \{\s*order: 1;\s*flex-shrink: 0;/);
  assert.match(css, /\[data-ag-ov-native-tail="1"\]:not\(:empty\) \{\s*order: 3;\s*flex-shrink: 0;/);
  assert.match(css, /> div\.divide-y > :not\(\[data-ag-ov-native-artifact="1"\]\):not\(\[data-ag-ov-native-tail="1"\]\)/);
});
