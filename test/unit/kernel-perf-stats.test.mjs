import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createMagaKernel } from '../../desktop/core/kernel.mjs';

function withMockEnv(html, fn) {
  const dom = new JSDOM(html, { url: 'http://127.0.0.1:2759/c/perf' });
  Object.defineProperty(dom.window.document, 'hidden', { configurable: true, get: () => false });

  const keys = [
    'window', 'document', 'MutationObserver', 'Node', 'Element', 'HTMLElement',
    'CustomEvent', 'requestAnimationFrame', 'cancelAnimationFrame', 'performance',
  ];
  const prev = {};
  for (const k of keys) prev[k] = Object.getOwnPropertyDescriptor(globalThis, k);

  let fakeNow = 1000;
  const advanceNow = (ms) => { fakeNow += ms; };
  const fakePerf = { now: () => fakeNow };

  const moInstances = [];
  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.observed = [];
      this.records = [];
      this.disconnected = false;
      moInstances.push(this);
    }
    observe(target, opts) { this.observed.push({ target, opts }); }
    disconnect() { this.disconnected = true; }
    takeRecords() { return this.records.splice(0, this.records.length); }
    emit(records) { this.cb(records, this); }
  }

  const rafQueue = [];
  let rafSeq = 0;
  dom.window.requestAnimationFrame = (cb) => { const id = ++rafSeq; rafQueue.push({ id, cb }); return id; };
  dom.window.cancelAnimationFrame = (id) => {
    const idx = rafQueue.findIndex((x) => x.id === id);
    if (idx !== -1) rafQueue.splice(idx, 1);
  };

  const overrides = {
    window: dom.window,
    document: dom.window.document,
    MutationObserver: FakeMutationObserver,
    Node: dom.window.Node,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    CustomEvent: dom.window.CustomEvent,
    requestAnimationFrame: dom.window.requestAnimationFrame,
    cancelAnimationFrame: dom.window.cancelAnimationFrame,
    performance: fakePerf,
  };
  for (const k of keys) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: overrides[k] });
  }

  try {
    return fn({
      dom,
      document: dom.window.document,
      advanceNow,
      getObserver: () => moInstances[moInstances.length - 1],
      flushRaf: () => {
        const batch = rafQueue.splice(0, rafQueue.length);
        for (const item of batch) item.cb(fakeNow);
      },
    });
  } finally {
    for (const k of keys) {
      if (prev[k]) Object.defineProperty(globalThis, k, prev[k]);
      else delete globalThis[k];
    }
    dom.window.close();
  }
}

test('getStats() preserves all backward-compatible fields and initializes new perf fields', () => {
  withMockEnv('<div id="root"></div>', () => {
    const kernel = createMagaKernel();
    const before = kernel.getStats();
    assert.equal(before.started, false);
    assert.equal(before.disposed, false);
    assert.deepEqual(before.features, []);
    assert.equal(before.featureCount, 0);
    assert.equal(before.flushCount, 0);
    assert.equal(before.lastFlushMs, 0);
    assert.equal(before.maxFlushMs, 0);
    assert.equal(before.avgFlushMs, 0);
    assert.deepEqual(before.lastTopics, []);
    assert.equal(before.observerCount, 0);
    assert.equal(typeof before.ownAttr, 'string');
    assert.equal(typeof before.ownHostIdCount, 'number');

    assert.equal(before.flushP95Ms, 0);
    assert.equal(before.flushP99Ms, 0);
    assert.equal(before.syncMoCount, 0);
    assert.equal(before.syncMoTotalMs, 0);
    assert.equal(before.syncMoMaxMs, 0);
    assert.equal(before.syncMoLastMs, 0);
    assert.equal(before.syncMoP95Ms, 0);
    assert.equal(before.syncMoP99Ms, 0);
    assert.equal(before.longTaskCount, 0);
    assert.equal(before.longFlushCount, 0);
    assert.equal(before.longSyncMoCount, 0);
    assert.deepEqual(before.topicStats, {});

    kernel.dispose();
  });
});

test('sync MO callback timing measures deliverRecords + immediateMutationHandlers and counts long sync MO tasks', () => {
  withMockEnv('<div data-testid="conversation-view"><div id="msg"></div></div>', ({ document, advanceNow, getObserver }) => {
    const durations = [4, 12, 62, 8, 50]; // only 62 is > 50ms
    let idx = 0;
    const kernel = createMagaKernel({
      onMutations: () => { advanceNow(durations[idx] ?? 1); },
    });
    kernel.start();
    const obs = getObserver();
    assert.ok(obs, 'MutationObserver should be instantiated');

    const target = document.getElementById('msg');
    for (idx = 0; idx < durations.length; idx += 1) {
      obs.emit([{ type: 'childList', target, addedNodes: [], removedNodes: [] }]);
    }

    const stats = kernel.getStats();
    assert.equal(stats.syncMoCount, 5);
    assert.equal(stats.syncMoTotalMs, 136);
    assert.equal(stats.syncMoMaxMs, 62);
    assert.equal(stats.syncMoLastMs, 50);
    // sorted: [4, 8, 12, 50, 62] -> ceil(0.95*5)-1 = 4 -> 62; ceil(0.99*5)-1 = 4 -> 62
    assert.equal(stats.syncMoP95Ms, 62);
    assert.equal(stats.syncMoP99Ms, 62);
    assert.equal(stats.longSyncMoCount, 1);
    assert.equal(stats.longFlushCount, 0);
    assert.equal(stats.longTaskCount, 1);

    kernel.dispose();
    const afterDispose = kernel.getStats();
    assert.equal(afterDispose.syncMoP95Ms, 0);
    assert.equal(afterDispose.syncMoP99Ms, 0);
  });
});

test('per-topic flush stats compute count, avgMs, p95Ms, p99Ms, maxMs and count long flushes (>50ms)', () => {
  withMockEnv('<div id="root"></div>', ({ advanceNow }) => {
    let nextDuration = 0;
    const kernel = createMagaKernel();
    kernel.register({
      id: 'perf-probe',
      topics: ['composer', 'stream'],
      write: () => { advanceNow(nextDuration); },
    });
    kernel.start(); // initial flush('all') with 0ms

    const composerDurations = [10, 20, 30, 40, 55]; // 55 > 50ms
    for (const d of composerDurations) {
      nextDuration = d;
      kernel.markDirty('composer', true);
      kernel.flush();
    }

    nextDuration = 15;
    kernel.markDirty(['composer', 'stream'], true);
    kernel.flush();

    const stats = kernel.getStats();
    assert.equal(stats.flushCount, 7); // 1 initial 'all' + 5 composer + 1 [composer, stream]
    assert.equal(stats.longFlushCount, 1);
    assert.equal(stats.longSyncMoCount, 0);
    assert.equal(stats.longTaskCount, 1);

    // composer ran 6 times: [10, 15, 20, 30, 40, 55], sum = 170, avg = 28.33
    assert.ok(stats.topicStats.composer);
    assert.equal(stats.topicStats.composer.count, 6);
    assert.equal(stats.topicStats.composer.avgMs, 28.33);
    assert.equal(stats.topicStats.composer.maxMs, 55);
    assert.equal(stats.topicStats.composer.p95Ms, 55);
    assert.equal(stats.topicStats.composer.p99Ms, 55);

    // stream ran once with 15ms
    assert.deepEqual(stats.topicStats.stream, {
      count: 1,
      avgMs: 15,
      p95Ms: 15,
      p99Ms: 15,
      maxMs: 15,
    });

    // 'all' ran once on start() with 0ms
    assert.equal(stats.topicStats.all.count, 1);

    kernel.dispose();
    const afterDispose = kernel.getStats();
    assert.deepEqual(afterDispose.topicStats, {});
    assert.equal(afterDispose.flushP95Ms, 0);
    assert.equal(afterDispose.flushP99Ms, 0);
  });
});

test('ring buffer wraps cleanly past 256 samples so percentiles reflect only the latest 256 samples', () => {
  withMockEnv('<div id="root"></div>', ({ advanceNow }) => {
    let nextDuration = 0;
    const kernel = createMagaKernel();
    kernel.register({
      id: 'ring-probe',
      topics: ['stream'],
      write: () => { advanceNow(nextDuration); },
    });
    kernel.start();

    // First push 20 huge spikes (500ms) that should be completely evicted after 256 newer samples
    for (let i = 0; i < 20; i += 1) {
      nextDuration = 500;
      kernel.markDirty('stream', true);
      kernel.flush();
    }

    // Now push 256 samples: 1..256 (0.1ms .. 25.6ms)
    for (let i = 1; i <= 256; i += 1) {
      nextDuration = i * 0.1;
      kernel.markDirty('stream', true);
      kernel.flush();
    }

    const stats = kernel.getStats();
    assert.equal(stats.flushCount, 1 + 20 + 256);
    assert.equal(stats.maxFlushMs, 500);
    assert.equal(stats.longFlushCount, 20);
    assert.equal(stats.longTaskCount, 20);

    // Latest 256 samples are 0.1..25.6 -> idx(0.95) = ceil(243.2)-1 = 243 -> 24.4; idx(0.99) = ceil(253.44)-1 = 253 -> 25.4
    assert.equal(stats.flushP95Ms, 24.4);
    assert.equal(stats.flushP99Ms, 25.4);
    assert.equal(stats.topicStats.stream.count, 276);
    assert.equal(stats.topicStats.stream.maxMs, 500);
    assert.equal(stats.topicStats.stream.p95Ms, 24.4);
    assert.equal(stats.topicStats.stream.p99Ms, 25.4);

    kernel.dispose();
  });
});
