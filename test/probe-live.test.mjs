import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import {
  captureAntigravityScreenshot,
  evaluateOnAntigravityPage,
  runCdpMethodOnAntigravityPage,
} from '../studio/cdp-probe.mjs';
import {
  FEATURE_PRESETS,
  buildProbeExpression,
  evaluateProbeResult,
  parseProbeArgs,
  runLiveProbe,
} from '../studio/probe-live.mjs';

const __filename = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(__filename), '..');
const realpathNative = fs.realpathSync.native || fs.realpathSync;

// Minimal valid 1x1 transparent PNG
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const SAMPLE_PNG_BYTES = Buffer.from(SAMPLE_PNG_BASE64, 'base64');

function makeTempDir(prefix = 'agy-probe-live-') {
  return realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeFakeFetch(pages) {
  return async () => ({
    ok: true,
    status: 200,
    json: async () => pages,
  });
}

function makeFakeWebSocket({ onSend, mode = 'reply', replyPayload = null } = {}) {
  const closedSockets = [];
  const sentMessages = [];
  class FakeWebSocket extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
      this.closed = false;
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    send(raw) {
      const msg = JSON.parse(raw);
      sentMessages.push(msg);
      if (typeof onSend === 'function') onSend(msg, this);
      queueMicrotask(() => {
        if (mode === 'close') {
          this.dispatchEvent(new Event('close'));
        } else if (mode === 'error') {
          this.dispatchEvent(new Event('error'));
        } else if (mode === 'reply') {
          const payload = typeof replyPayload === 'function' ? replyPayload(msg) : replyPayload;
          this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: msg.id, ...payload }) }));
        }
      });
    }
    close() {
      this.closed = true;
      closedSockets.push(this);
    }
  }
  return { FakeWebSocket, sentMessages, closedSockets };
}

test('parseProbeArgs and FEATURE_PRESETS expand real live DOM selectors cleanly', () => {
  assert.deepEqual(Object.keys(FEATURE_PRESETS).sort(), [
    'autonomy',
    'hygiene',
    'lineage',
    'overview',
    'subagents',
    'topbar',
  ]);
  for (const [name, sels] of Object.entries(FEATURE_PRESETS)) {
    assert.ok(Array.isArray(sels) && sels.length >= 1, `preset ${name} should have selectors`);
    for (const s of sels) assert.ok(typeof s === 'string' && s.trim().length > 0);
  }
  assert.deepEqual([...FEATURE_PRESETS.lineage], ['#agy-handoff-lineage-bar']);
  assert.deepEqual([...FEATURE_PRESETS.hygiene], ['#agy-ov-digest-card']);
  assert.deepEqual([...FEATURE_PRESETS.overview], ['[data-testid="overview-panel"]']);

  // Feature presets default failOnTruncation=true unless --allow-truncation is passed
  const presetDefault = parseProbeArgs(['--feature', 'overview']);
  assert.equal(presetDefault.failOnTruncation, true);
  assert.equal(presetDefault.allowTruncation, false);
  const presetAllowed = parseProbeArgs(['--feature', 'overview', '--allow-truncation']);
  assert.equal(presetAllowed.failOnTruncation, false);
  assert.equal(presetAllowed.allowTruncation, true);
  const rawSelDefault = parseProbeArgs(['--selector', '#custom']);
  assert.equal(rawSelDefault.failOnTruncation, false);

  const parsed = parseProbeArgs([
    '--feature',
    'hygiene',
    '--feature=LINEAGE',
    '--selector',
    '.custom-card',
    '--selector',
    '#agy-ov-digest-card',
    '--out',
    '/tmp/out.png',
    '--clip',
    '--expect-text',
    '可归档过期对话',
    '--expect-text=工作树',
    '--forbid-text',
    'undefined',
    '--fail-on-truncation',
    '--fail-on-duplicate',
    '--timeout',
    '4500',
    '--port',
    '9229',
  ]);

  assert.deepEqual(parsed.features, ['hygiene', 'lineage']);
  assert.deepEqual(parsed.unknownFeatures, []);
  assert.deepEqual(parsed.selectors, ['.custom-card', '#agy-ov-digest-card', '#agy-handoff-lineage-bar']);
  assert.equal(parsed.outPath, '/tmp/out.png');
  assert.equal(parsed.clip, true);
  assert.deepEqual(parsed.expectTexts, ['可归档过期对话', '工作树']);
  assert.deepEqual(parsed.forbidTexts, ['undefined']);
  assert.equal(parsed.failOnTruncation, true);
  assert.equal(parsed.failOnDuplicate, true);
  assert.equal(parsed.timeoutMs, 4500);
  assert.equal(parsed.port, 9229);

  const bad = parseProbeArgs(['--feature', 'nonexistent']);
  assert.deepEqual(bad.unknownFeatures, ['nonexistent']);
  assert.deepEqual(bad.selectors, []);
});

test('buildProbeExpression executes in DOM, catches truncation and non-nested duplicates without wrapper false positives', () => {
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <section id="agy-ov-digest-card" class="ag-ov-card agy-digest-card">
        <div class="agy-digest-row">
          <span id="lbl-trunc" class="agy-digest-lbl">可归档过期对话</span>
          <span id="lbl-titled" title="Full tooltip text">Intentional titled ellipsis</span>
          <span id="lbl-optout" data-agy-truncate-ok="1">Intentional opt-out ellipsis</span>
          <span class="agy-digest-val">3</span>
        </div>
        <div class="nested-wrap">
          <div class="nested-inner">
            <p class="unique-para">This nested wrapper text is longer than twenty four characters and appears once.</p>
          </div>
        </div>
        <div class="turn-dup-a"><p>Double pasted turn one prompt text exceeding twenty four characters!</p></div>
        <div class="turn-dup-b"><p>Double pasted turn one prompt text exceeding twenty four characters!</p></div>
        <div style="display:none">
          <span class="hidden-trunc">Hidden clipped text should never trigger truncation</span>
        </div>
      </section>
    </body></html>`,
    { url: 'http://127.0.0.1:5173/c/conv-test', runScripts: 'outside-only' }
  );
  const { window } = dom;
  Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true });
  Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true });

  const setRect = (el, rect) => {
    el.getBoundingClientRect = () => ({
      left: rect.left,
      top: rect.top,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      width: rect.width,
      height: rect.height,
    });
  };
  for (const el of window.document.querySelectorAll('#agy-ov-digest-card, #agy-ov-digest-card *')) {
    const isHidden = el.style?.display === 'none' || el.closest('[style*="display:none"]');
    setRect(el, isHidden ? { left: 0, top: 0, width: 0, height: 0 } : { left: 1100, top: 120, width: 280, height: 140 });
    Object.defineProperty(el, 'clientWidth', { value: isHidden ? 0 : 240, configurable: true });
    Object.defineProperty(el, 'scrollWidth', { value: isHidden ? 0 : 240, configurable: true });
  }
  const truncLbl = window.document.getElementById('lbl-trunc');
  Object.defineProperty(truncLbl, 'clientWidth', { value: 24, configurable: true });
  Object.defineProperty(truncLbl, 'scrollWidth', { value: 96, configurable: true });
  for (const okId of ['lbl-titled', 'lbl-optout']) {
    const el = window.document.getElementById(okId);
    Object.defineProperty(el, 'clientWidth', { value: 24, configurable: true });
    Object.defineProperty(el, 'scrollWidth', { value: 96, configurable: true });
  }

  const expr = buildProbeExpression(['#agy-ov-digest-card', 'section#agy-ov-digest-card', '#missing-node', '[invalid==selector']);
  const result = JSON.parse(JSON.stringify(window.eval(expr)));

  assert.equal(result.url, 'http://127.0.0.1:5173/c/conv-test');
  assert.equal(typeof result.visibilityState, 'string');
  assert.deepEqual(result.viewport, { innerWidth: 1440, innerHeight: 900, devicePixelRatio: 2 });
  assert.equal(result.selectors.length, 4);

  const card = result.selectors[0];
  assert.equal(card.matchCount, 1);
  assert.equal(card.matches[0].visible, true);
  assert.equal(card.matches[0].zeroBox, false);
  // Only #lbl-trunc triggers truncation (#lbl-titled & #lbl-optout are exempted)
  assert.equal(card.matches[0].truncatedChildren.length, 1);
  assert.equal(card.matches[0].truncatedChildren[0].id, 'lbl-trunc');
  assert.equal(card.matches[0].truncatedChildren[0].text, '可归档过期对话');
  assert.equal(card.matches[0].truncatedChildren[0].scrollWidth, 96);
  assert.equal(card.matches[0].truncatedChildren[0].clientWidth, 24);
  // Overlapping selector matches same element identity -> deduped matches array prevents double counting
  assert.equal(result.selectors[1].matchCount, 1);
  assert.equal(result.selectors[1].matches.length, 0);

  // Only the genuinely duplicated turn blocks appear (nested wrapper does NOT false-positive)
  assert.equal(card.matches[0].duplicateTextBlocks.length, 1);
  assert.equal(card.matches[0].duplicateTextBlocks[0].count, 2);
  assert.match(card.matches[0].duplicateTextBlocks[0].text, /Double pasted turn one/);

  assert.equal(result.selectors[2].matchCount, 0);
  assert.ok(result.selectors[3].error, 'invalid selector should record error instead of throwing');
});

test('evaluateProbeResult checks healthy matches, missing selectors, text assertions, truncation, zeroBox, and duplicates', () => {
  const healthyCdp = {
    ok: true,
    port: 9222,
    value: {
      url: 'http://127.0.0.1:5173/c/1',
      viewport: { innerWidth: 1280, innerHeight: 800, devicePixelRatio: 2 },
      selectors: [
        {
          selector: '#agy-ov-digest-card',
          matchCount: 1,
          matches: [
            {
              index: 0,
              tag: 'section',
              id: 'agy-ov-digest-card',
              classes: ['ag-ov-card'],
              visible: true,
              zeroBox: false,
              rect: { left: 960, top: 200, right: 1240, bottom: 360, width: 280, height: 160 },
              textPreview: '工作区整理 可归档过期对话 2 可清理工作树 1',
              truncatedChildren: [],
              duplicateTextBlocks: [],
            },
          ],
        },
      ],
    },
  };

  // Healthy match + expect-text pass
  const okRes = evaluateProbeResult({
    selectors: ['#agy-ov-digest-card'],
    cdpResult: healthyCdp,
    expectTexts: ['可归档过期对话', '可清理工作树'],
    forbidTexts: ['NaN', 'undefined'],
    failOnTruncation: true,
    failOnDuplicate: true,
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.found, true);
  assert.deepEqual(okRes.failures, []);

  // Missing selector MUST fail (ok: false, found: false)
  const missingRes = evaluateProbeResult({
    selectors: ['#agy-ov-digest-card'],
    cdpResult: {
      ok: true,
      port: 9222,
      value: {
        url: 'http://127.0.0.1:5173/',
        viewport: { innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1 },
        selectors: [{ selector: '#agy-ov-digest-card', matchCount: 0, matches: [] }],
      },
    },
  });
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.found, false);
  assert.ok(missingRes.failures.includes('selector_not_found(#agy-ov-digest-card)'));

  // expect-text failure & forbid-text failure
  const textFail = evaluateProbeResult({
    selectors: ['#agy-ov-digest-card'],
    cdpResult: healthyCdp,
    expectTexts: ['不存在的文案'],
    forbidTexts: ['可清理工作树'],
  });
  assert.equal(textFail.ok, false);
  assert.equal(textFail.found, true);
  assert.ok(textFail.failures.some((f) => f.includes('expect_text_missing(不存在的文案)')));
  assert.ok(textFail.failures.some((f) => f.includes('forbid_text_present(可清理工作树)')));

  // --fail-on-truncation catches scrollWidth > clientWidth ("可..." case) AND zeroBox
  const truncCdp = {
    ok: true,
    port: 9222,
    value: {
      url: 'http://127.0.0.1:5173/',
      viewport: { innerWidth: 1280, innerHeight: 800, devicePixelRatio: 2 },
      selectors: [
        {
          selector: '#agy-ov-digest-card',
          matchCount: 2,
          matches: [
            {
              index: 0,
              visible: true,
              zeroBox: false,
              rect: { left: 960, top: 200, right: 1240, bottom: 320, width: 280, height: 120 },
              textPreview: '可归档过期对话',
              truncatedChildren: [
                { tag: 'span', id: '', classes: ['agy-digest-lbl'], text: '可归档过期对话', scrollWidth: 98, clientWidth: 18 },
              ],
              duplicateTextBlocks: [],
            },
            {
              index: 1,
              visible: false,
              zeroBox: true,
              rect: { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
              textPreview: '',
              truncatedChildren: [],
              duplicateTextBlocks: [],
            },
          ],
        },
      ],
    },
  };
  const truncFail = evaluateProbeResult({
    selectors: ['#agy-ov-digest-card'],
    cdpResult: truncCdp,
    failOnTruncation: true,
  });
  assert.equal(truncFail.ok, false);
  assert.ok(truncFail.failures.some((f) => f.startsWith('truncated_text(#agy-ov-digest-card[0]')));
  assert.ok(truncFail.failures.includes('zero_box(#agy-ov-digest-card[1])'));

  // --fail-on-duplicate catches double-pasted Turn-1 text
  const dupCdp = {
    ok: true,
    port: 9222,
    value: {
      url: 'http://127.0.0.1:5173/c/2',
      viewport: { innerWidth: 1280, innerHeight: 800, devicePixelRatio: 2 },
      selectors: [
        {
          selector: '#agy-handoff-lineage-bar',
          matchCount: 1,
          matches: [
            {
              index: 0,
              visible: true,
              zeroBox: false,
              rect: { left: 260, top: 640, right: 1020, bottom: 720, width: 760, height: 80 },
              textPreview: '交接上下文',
              truncatedChildren: [],
              duplicateTextBlocks: [
                { text: 'Turn 1 user prompt was accidentally double pasted into DOM', count: 2, tags: ['p', 'p'] },
              ],
            },
          ],
        },
      ],
    },
  };
  const dupFail = evaluateProbeResult({
    selectors: ['#agy-handoff-lineage-bar'],
    cdpResult: dupCdp,
    failOnDuplicate: true,
  });
  assert.equal(dupFail.ok, false);
  assert.ok(dupFail.failures.some((f) => f.startsWith('duplicate_text(#agy-handoff-lineage-bar[0]')));

  // CDP failure branch
  const cdpFail = evaluateProbeResult({
    selectors: ['#agy-ov-digest-card'],
    cdpResult: { ok: false, port: 0, error: 'DevToolsActivePort missing' },
  });
  assert.equal(cdpFail.ok, false);
  assert.equal(cdpFail.found, false);
  assert.ok(cdpFail.failures[0].startsWith('cdp_probe_failed('));
});

test('runLiveProbe writes real PNG bytes with clamped --clip rect on happy path and full-window fallback when selector is missing', async () => {
  const tmpDir = makeTempDir();
  try {
    // 1. Happy path with --clip near viewport top-left & right edge -> clamped with 16px padding
    const clipOut = path.join(tmpDir, 'nested', 'dir', 'hygiene-clip.png');
    const capturedCalls = [];
    const reportHappy = await runLiveProbe({
      features: ['hygiene'],
      outPath: clipOut,
      clip: true,
      expectTexts: ['可归档过期对话'],
      failOnTruncation: true,
      evaluateCdpFn: async () => ({
        ok: true,
        port: 9225,
        value: {
          url: 'http://127.0.0.1:5173/c/live',
          viewport: { innerWidth: 1000, innerHeight: 700, devicePixelRatio: 2 },
          selectors: [
            {
              selector: '#agy-ov-digest-card',
              matchCount: 1,
              matches: [
                {
                  index: 0,
                  visible: true,
                  zeroBox: false,
                  rect: { left: 6, top: 10, right: 995, bottom: 210, width: 989, height: 200 },
                  textPreview: '可归档过期对话 2',
                  truncatedChildren: [],
                  duplicateTextBlocks: [],
                },
              ],
            },
          ],
        },
      }),
      captureScreenshotFn: async (opts) => {
        capturedCalls.push(opts);
        return { ok: true, port: opts.port, dataBase64: SAMPLE_PNG_BASE64, bytes: SAMPLE_PNG_BYTES.byteLength };
      },
    });

    assert.equal(reportHappy.ok, true);
    assert.equal(reportHappy.found, true);
    assert.equal(capturedCalls.length, 1);
    // left=6-16 -> clamped 0; top=10-16 -> clamped 0; right=995+16 -> clamped 1000; bottom=210+16 -> 226
    assert.deepEqual(capturedCalls[0].clip, { x: 0, y: 0, width: 1000, height: 226, scale: 1 });
    assert.equal(reportHappy.screenshot?.ok, true);
    assert.equal(reportHappy.screenshot?.clipped, true);
    assert.equal(reportHappy.screenshot?.bytes, SAMPLE_PNG_BYTES.byteLength);
    assert.ok(fs.existsSync(clipOut));
    const diskBytes = fs.readFileSync(clipOut);
    assert.deepEqual(diskBytes, SAMPLE_PNG_BYTES);
    assert.equal(diskBytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');

    // 2. Missing selector with --out and --clip -> STILL captures full-window screenshot (clip === null)!
    const missOut = path.join(tmpDir, 'missing-fallback.png');
    const missCalls = [];
    const reportMissing = await runLiveProbe({
      features: ['lineage'],
      outPath: missOut,
      clip: true,
      evaluateCdpFn: async () => ({
        ok: true,
        port: 9225,
        value: {
          url: 'http://127.0.0.1:5173/c/live',
          viewport: { innerWidth: 1000, innerHeight: 700, devicePixelRatio: 2 },
          selectors: [{ selector: '#agy-handoff-lineage-bar', matchCount: 0, matches: [] }],
        },
      }),
      captureScreenshotFn: async (opts) => {
        missCalls.push(opts);
        return { ok: true, port: opts.port, dataBase64: SAMPLE_PNG_BASE64, bytes: SAMPLE_PNG_BYTES.byteLength };
      },
    });

    assert.equal(reportMissing.ok, false);
    assert.equal(reportMissing.found, false);
    assert.ok(reportMissing.failures.includes('selector_not_found(#agy-handoff-lineage-bar)'));
    assert.equal(missCalls.length, 1);
    assert.equal(missCalls[0].clip, null);
    assert.equal(reportMissing.screenshot?.ok, true);
    assert.equal(reportMissing.screenshot?.clipped, false);
    assert.deepEqual(fs.readFileSync(missOut), SAMPLE_PNG_BYTES);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runCdpMethodOnAntigravityPage and captureAntigravityScreenshot work with stubbed fetch and fake WebSocket', async () => {
  const pages = [
    { type: 'page', url: 'devtools://devtools/bundled/inspector.html', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/dt' },
    { type: 'page', url: 'http://127.0.0.1:5173/c/test', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/app' },
  ];

  // 1. captureAntigravityScreenshot happy path with clip
  const { FakeWebSocket: ShotWS, sentMessages: shotSent, closedSockets: shotClosed } = makeFakeWebSocket({
    replyPayload: { result: { data: SAMPLE_PNG_BASE64 } },
  });
  const shot = await captureAntigravityScreenshot({
    port: 9222,
    timeoutMs: 1000,
    format: 'png',
    clip: { x: 10, y: 20, width: 300, height: 150, scale: 1 },
    fetchImpl: makeFakeFetch(pages),
    WebSocketImpl: ShotWS,
  });
  assert.equal(shot.ok, true);
  assert.equal(shot.port, 9222);
  assert.equal(shot.dataBase64, SAMPLE_PNG_BASE64);
  assert.equal(shot.bytes, SAMPLE_PNG_BYTES.byteLength);
  assert.equal(shotSent.length, 1);
  assert.equal(shotSent[0].method, 'Page.captureScreenshot');
  assert.deepEqual(shotSent[0].params, {
    format: 'png',
    clip: { x: 10, y: 20, width: 300, height: 150, scale: 1 },
  });
  assert.equal(shotClosed.length, 1);

  // 2. Empty screenshot data returns ok: false
  const { FakeWebSocket: EmptyWS } = makeFakeWebSocket({
    replyPayload: { result: { data: '' } },
  });
  const emptyShot = await captureAntigravityScreenshot({
    port: 9222,
    fetchImpl: makeFakeFetch(pages),
    WebSocketImpl: EmptyWS,
  });
  assert.equal(emptyShot.ok, false);
  assert.match(emptyShot.error, /empty image data/i);

  // 3. Generic runCdpMethodOnAntigravityPage and backwards-compatible evaluateOnAntigravityPage
  const { FakeWebSocket: GenericWS, sentMessages: genericSent } = makeFakeWebSocket({
    replyPayload: (msg) =>
      msg.method === 'Runtime.evaluate'
        ? { result: { result: { value: { ping: 42 } } } }
        : { result: { layoutViewport: { clientWidth: 1280 } } },
  });
  const metrics = await runCdpMethodOnAntigravityPage(
    'Page.getLayoutMetrics',
    {},
    { port: 9222, fetchImpl: makeFakeFetch(pages), WebSocketImpl: GenericWS }
  );
  assert.equal(metrics.ok, true);
  assert.equal(metrics.result?.layoutViewport?.clientWidth, 1280);
  assert.equal(genericSent[0].method, 'Page.getLayoutMetrics');

  const evalRes = await evaluateOnAntigravityPage('({ ping: 42 })', {
    port: 9222,
    fetchImpl: makeFakeFetch(pages),
    WebSocketImpl: GenericWS,
  });
  assert.equal(evalRes.ok, true);
  assert.deepEqual(evalRes.value, { ping: 42 });

  // 4. WebSocket premature close fails cleanly
  const { FakeWebSocket: CloseWS } = makeFakeWebSocket({ mode: 'close' });
  const closeRes = await captureAntigravityScreenshot({
    port: 9222,
    fetchImpl: makeFakeFetch(pages),
    WebSocketImpl: CloseWS,
  });
  assert.equal(closeRes.ok, false);
  assert.match(closeRes.error, /closed before Page\.captureScreenshot completed/);

  // 5. Backwards-compatible evaluateOnAntigravityPage exceptionDetails & timeout
  const { FakeWebSocket: ExcWS } = makeFakeWebSocket({
    replyPayload: { result: { exceptionDetails: { text: 'Uncaught ReferenceError' } } },
  });
  const excRes = await evaluateOnAntigravityPage('missingVar', {
    port: 9222,
    fetchImpl: makeFakeFetch(pages),
    WebSocketImpl: ExcWS,
  });
  assert.equal(excRes.ok, false);
  assert.equal(excRes.error, 'Uncaught ReferenceError');

  const { FakeWebSocket: SilentWS, closedSockets: silentClosed } = makeFakeWebSocket({ mode: 'silent' });
  const toRes = await evaluateOnAntigravityPage('new Promise(() => {})', {
    port: 9222,
    timeoutMs: 40,
    fetchImpl: makeFakeFetch(pages),
    WebSocketImpl: SilentWS,
  });
  assert.equal(toRes.ok, false);
  assert.match(toRes.error, /Runtime\.evaluate timed out after 40ms/);
  assert.equal(silentClosed.length, 1);
});

test('probe-live CLI exits 1 with clean JSON stdout when invoked with unknown feature or no selectors', () => {
  const cliPath = path.join(REPO, 'studio', 'probe-live.mjs');
  for (const [args, expectedFailure] of [
    [['--feature', 'bogus'], 'unknown_feature(bogus)'],
    [[], 'no_selectors_specified'],
  ]) {
    let failed = false;
    try {
      execFileSync(process.execPath, [cliPath, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      failed = true;
      assert.equal(err.status, 1);
      const parsed = JSON.parse(String(err.stdout || ''));
      assert.equal(parsed.ok, false);
      assert.deepEqual(parsed.failures, [expectedFailure]);
    }
    assert.equal(failed, true);
  }
});
