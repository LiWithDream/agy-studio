/**
 * Hermetic deep-coverage & edge-case test suite for Remote PWA modules:
 * - remote/pwa/src/pair-view.mjs
 * - remote/pwa/src/file-transfer.mjs
 * - remote/pwa/src/viewer-drawer.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

import {
  classifyPairingCodeInput,
  createPairViewController,
  formatPairingError,
  normalizePairingCodeInput,
} from '../remote/pwa/src/pair-view.mjs';
import {
  MAX_NON_IMAGE_UPLOAD_BYTES,
  composeTextWithUploadedFiles,
  downloadRemoteFile,
  formatAttachmentSize,
  isInlineImageFile,
  uploadNonImageAttachment,
} from '../remote/pwa/src/file-transfer.mjs';
import {
  createInitialViewerState,
  createViewerController,
  renderUnifiedDiffDom,
  renderViewerDrawer,
  resolveGitScopeFromState,
} from '../remote/pwa/src/viewer-drawer.mjs';
import { btn, el, readFileAsDataUrl, renderScaledCanvas } from '../remote/pwa/src/ui-helpers.mjs';

function installDomEnv(url = 'https://agy.example.test/') {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url });
  const saved = {
    window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    fetch: Object.getOwnPropertyDescriptor(globalThis, 'fetch'),
    indexedDB: Object.getOwnPropertyDescriptor(globalThis, 'indexedDB'),
    crypto: Object.getOwnPropertyDescriptor(globalThis, 'crypto'),
  };
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: 'Mozilla/5.0 (iPhone)', clipboard: { writeText: async () => {} } },
    configurable: true,
    writable: true,
  });

  const restore = () => {
    for (const [k, desc] of Object.entries(saved)) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
    dom.window.close();
  };
  return { dom, doc: dom.window.document, restore };
}

function createMemoryIndexedDb() {
  const stores = new Map();
  return {
    stores,
    open(_name, _version) {
      const req = {};
      queueMicrotask(() => {
        const db = {
          objectStoreNames: { contains: (s) => stores.has(s) },
          createObjectStore: (s) => {
            if (!stores.has(s)) stores.set(s, new Map());
          },
          transaction(storeName) {
            if (!stores.has(storeName)) stores.set(storeName, new Map());
            const map = stores.get(storeName);
            return {
              objectStore() {
                return {
                  get(key) {
                    const r = {};
                    queueMicrotask(() => {
                      r.result = map.get(key);
                      r.onsuccess?.();
                    });
                    return r;
                  },
                  put(record) {
                    const r = {};
                    queueMicrotask(() => {
                      map.set(record.id, record);
                      r.onsuccess?.();
                    });
                    return r;
                  },
                  delete(key) {
                    const r = {};
                    queueMicrotask(() => {
                      map.delete(key);
                      r.onsuccess?.();
                    });
                    return r;
                  },
                };
              },
            };
          },
          close() {},
        };
        req.result = db;
        req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };
}

function makeDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(ticks = 6) {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
  await new Promise((r) => setTimeout(r, 0));
}

// ---------------------------------------------------------------------------
// 1. pair-view.mjs
// ---------------------------------------------------------------------------
test('pair-view: normalizePairingCodeInput, classifyPairingCodeInput & formatPairingError edge cases', () => {
  assert.equal(normalizePairingCodeInput(''), '');
  assert.equal(normalizePairingCodeInput(null), '');
  assert.equal(normalizePairingCodeInput('  ab cd 12 34  '), 'ABCD1234');
  assert.equal(normalizePairingCodeInput('https://agy.example.test/?code=abcd1234ef567890'), 'ABCD1234EF567890');
  assert.equal(normalizePairingCodeInput('https://agy.example.test/#pair=0123456789abcdef'), '0123456789ABCDEF');
  assert.equal(normalizePairingCodeInput('http://127.0.0.1:18791/#pair=aabbccddeeff0011'), 'AABBCCDDEEFF0011');
  assert.equal(normalizePairingCodeInput('https://agy.example.test/?pair=1122334455667788'), '1122334455667788');
  assert.equal(normalizePairingCodeInput('#pair=9988776655443322'), '9988776655443322');
  assert.equal(normalizePairingCodeInput('#foo=1&code=ab%20cd1234'), 'ABCD1234');
  assert.equal(normalizePairingCodeInput('#code=%ZZmalformed'), '%ZZMALFORMED');
  assert.equal(normalizePairingCodeInput('?code=deadbeef00112233'), 'DEADBEEF00112233');

  assert.deepEqual(classifyPairingCodeInput('   '), { normalized: '', kind: 'empty', error: '' });
  const proxyInUrl = classifyPairingCodeInput(`https://agy.example.test/#pair=${'f'.repeat(64)}`);
  assert.equal(proxyInUrl.kind, 'proxy_token');
  assert.match(proxyInUrl.error, /64 位反代代理密钥/);
  assert.deepEqual(classifyPairingCodeInput('abcd1234ef567890'), {
    normalized: 'ABCD1234EF567890',
    kind: 'ok',
    error: '',
  });

  assert.match(formatPairingError({ code: 'no_active_pairing' }), /没有有效配对码/);
  assert.match(formatPairingError({ code: 'pairing_expired' }), /已过期/);
  assert.match(formatPairingError({ code: 'invalid_pairing_code' }), /不正确/);
  assert.match(formatPairingError({ code: 'rate_limited', retryAfterSec: 12.2 }), /13 秒/);
  assert.match(formatPairingError({ code: 'rate_limited', retryAfterSec: 0 }), /稍后再试/);
  assert.match(formatPairingError({ code: 'turbo_acknowledgement_required' }), /TURBO/);
  assert.equal(formatPairingError({ message: 'custom_err' }), 'custom_err');
  assert.equal(formatPairingError(null), '配对失败');
});

test('pair-view: createPairViewController covers health races, TURBO gate, XSS safety, errors & enrollment', async () => {
  const { dom, doc, restore } = installDomEnv();
  try {
    const idb = createMemoryIndexedDb();
    Object.defineProperty(globalThis, 'indexedDB', { value: idb, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'crypto', {
      value: {
        subtle: {
          generateKey: async () => ({ privateKey: { kind: 'priv' }, publicKey: { kind: 'pub' } }),
          exportKey: async () => ({ kty: 'EC', crv: 'P-256', x: 'xval', y: 'yval' }),
        },
      },
      configurable: true,
      writable: true,
    });

    const rootEl = doc.getElementById('root');
    const state = {
      identity: null,
      health: null,
      globalPreset: null,
      hostAttached: false,
      capabilities: null,
      pairingCode: '',
      deviceName: '',
      turboAcknowledged: false,
      pairingBusy: false,
      pairingError: '',
      showFullFingerprint: false,
    };

    let pairedCalls = 0;
    let ctrl;
    const render = () => ctrl.renderPairingScreen();
    ctrl = createPairViewController({
      state,
      rootEl,
      render,
      onPaired: () => {
        pairedCalls += 1;
      },
    });

    // 1. Concurrent loadHealthForPairing race: slower earlier request must NOT overwrite newer response
    const slowHealth = makeDeferred();
    const fastHealth = makeDeferred();
    let healthCallIdx = 0;
    globalThis.fetch = async (url) => {
      assert.equal(url, '/api/health');
      healthCallIdx += 1;
      const body = await (healthCallIdx === 1 ? slowHealth.promise : fastHealth.promise);
      return { ok: true, status: 200, json: async () => body };
    };

    const p1 = ctrl.loadHealthForPairing();
    const p2 = ctrl.loadHealthForPairing();
    fastHealth.resolve({
      globalPreset: 1,
      hostAttached: true,
      transport: 'cloudflare-access',
      gatewayFingerprint: 'abcdef1234567890abcdef1234567890<img src=x>',
      capabilities: { steer: true },
    });
    await p2;
    slowHealth.resolve({
      globalPreset: 3,
      hostAttached: false,
      transport: 'stale',
      gatewayFingerprint: 'stale-fp',
    });
    await p1;

    assert.equal(state.globalPreset, 1);
    assert.equal(state.hostAttached, true);
    assert.equal(rootEl.querySelector('img'), null, 'fingerprint must not inject HTML');
    assert.equal(rootEl.querySelector('.rc-turbo-alert'), null, 'SAFE preset hides TURBO alert');

    // Toggle full fingerprint & verify DOM text changes safely
    const fpBtn = [...rootEl.querySelectorAll('button')].find((b) => b.className.includes('rc-mono'));
    assert.ok(fpBtn);
    assert.ok(fpBtn.textContent.includes('…'));
    fpBtn.click();
    assert.equal(state.showFullFingerprint, true);
    const fpBtnFull = [...rootEl.querySelectorAll('button')].find((b) => b.className.includes('rc-mono'));
    assert.ok(fpBtnFull.textContent.includes('<img src=x>'));

    // 2. Input normalization & proxy token warning toggle
    const codeInput = doc.getElementById('rc-pair-code');
    const submitBtn = doc.getElementById('rc-pair-submit');
    const warnEl = doc.getElementById('rc-pair-code-warn');
    assert.equal(submitBtn.disabled, true);

    codeInput.value = 'a'.repeat(64);
    codeInput.dispatchEvent(new dom.window.Event('input'));
    assert.equal(submitBtn.disabled, true);
    assert.equal(warnEl.classList.contains('rc-hidden'), false);
    assert.match(warnEl.textContent, /64 位反代代理密钥/);

    // Submit while proxy token is present -> blocks & sets pairingError
    rootEl.querySelector('form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await flushMicrotasks();
    assert.match(state.pairingError, /64 位反代代理密钥/);

    // Pasting full #pair= URL normalizes live & clears warning
    const codeInput2 = doc.getElementById('rc-pair-code');
    codeInput2.value = 'https://agy.example.test/#pair=0123456789abcdef';
    codeInput2.dispatchEvent(new dom.window.Event('input'));
    assert.equal(state.pairingCode, '0123456789ABCDEF');
    assert.equal(codeInput2.value, '0123456789ABCDEF');
    assert.equal(doc.getElementById('rc-pair-submit').disabled, false);
    assert.equal(doc.getElementById('rc-pair-code-warn').classList.contains('rc-hidden'), true);

    // 3. Submit when empty code -> explicit Chinese error
    state.pairingCode = '';
    rootEl.querySelector('form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await flushMicrotasks();
    assert.match(state.pairingError, /16 位一次性配对码/);

    // 4. Health failure on refresh sets pairingError
    globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({ error: 'gateway_down' }) });
    const refreshBtn = [...rootEl.querySelectorAll('button')].find((b) => b.textContent === '刷新状态');
    refreshBtn.click();
    await flushMicrotasks();
    assert.equal(state.pairingError, 'gateway_down');

    // 5. Submit re-checks health -> unknown preset (null) & explicit TURBO (3) enforce ack checkbox
    state.pairingCode = '0123456789ABCDEF';
    state.turboAcknowledged = false;
    globalThis.fetch = async (url) => {
      if (url === '/api/health') return { ok: true, status: 200, json: async () => ({ globalPreset: null }) };
      throw new Error('should_not_pair_without_ack');
    };
    rootEl.querySelector('form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await flushMicrotasks();
    assert.match(state.pairingError, /未能确认本机安全预设/);
    assert.ok(rootEl.querySelector('.rc-turbo-alert'));

    globalThis.fetch = async (url) => {
      if (url === '/api/health') {
        return { ok: true, status: 200, json: async () => ({ globalPreset: 3, gatewayFingerprint: 'fp-turbo' }) };
      }
      throw new Error('should_not_pair_without_turbo_ack');
    };
    rootEl.querySelector('form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await flushMicrotasks();
    assert.match(state.pairingError, /TURBO 权限模式/);
    assert.equal(doc.getElementById('rc-pair-submit').disabled, true);

    // Check TURBO ack checkbox & enter device name
    const turboCb = doc.getElementById('rc-turbo-ack');
    turboCb.checked = true;
    turboCb.dispatchEvent(new dom.window.Event('change'));
    assert.equal(state.turboAcknowledged, true);
    assert.equal(doc.getElementById('rc-pair-submit').disabled, false);

    const devInput = doc.getElementById('rc-device-name');
    devInput.value = '  Pixel 9 Pro  ';
    devInput.dispatchEvent(new dom.window.Event('input'));

    // 6. Pairing API error (429 rate_limited) displays formatted retry message & clears busy
    globalThis.fetch = async (url) => {
      if (url === '/api/health') return { ok: true, status: 200, json: async () => ({ globalPreset: 3 }) };
      return {
        ok: false,
        status: 429,
        json: async () => ({ ok: false, error: 'rate_limited', retryAfterSec: 25 }),
      };
    };
    rootEl.querySelector('form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await flushMicrotasks(10);
    assert.equal(state.pairingBusy, false);
    assert.match(state.pairingError, /25 秒/);

    // 7. Full happy path enrollment persists identity & invokes onPaired()
    let postedBody = null;
    globalThis.fetch = async (url, init) => {
      if (url === '/api/health') {
        return { ok: true, status: 200, json: async () => ({ globalPreset: 3, gatewayFingerprint: 'fp-fallback' }) };
      }
      postedBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, deviceId: 'dev-99', role: 'steer', gatewayFingerprint: 'fp-server' }),
      };
    };
    rootEl.querySelector('form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    // Second submit while pairingBusy is ignored
    rootEl.querySelector('form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await flushMicrotasks(12);

    assert.equal(pairedCalls, 1);
    assert.equal(state.pairingBusy, false);
    assert.equal(state.pairingCode, '');
    assert.equal(state.identity.deviceId, 'dev-99');
    assert.equal(state.identity.deviceName, 'Pixel 9 Pro');
    assert.equal(state.identity.role, 'steer');
    assert.equal(state.identity.gatewayFingerprint, 'fp-server');
    assert.equal(postedBody.code, '0123456789ABCDEF');
    assert.equal(postedBody.turboAcknowledged, true);
    assert.equal(idb.stores.get('identities').get('current').deviceId, 'dev-99');

    // Late health fetch after pairing must NOT clobber paired state
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ globalPreset: 0 }) });
    await ctrl.loadHealthForPairing();
    assert.equal(state.globalPreset, 3);
  } finally {
    restore();
  }
});

// ---------------------------------------------------------------------------
// 2. file-transfer.mjs
// ---------------------------------------------------------------------------
test('file-transfer: helpers, upload validation, auth redirects, abort signal & download flows', async () => {
  assert.equal(isInlineImageFile(null), false);
  assert.equal(isInlineImageFile({ type: 'IMAGE/JPEG', name: 'x.bin' }), true);
  assert.equal(isInlineImageFile({ type: 'image/webp', name: 'a' }), true);
  assert.equal(isInlineImageFile({ type: 'image/gif', name: 'a' }), true);
  assert.equal(isInlineImageFile({ type: '', name: 'photo.JPEG' }), true);
  assert.equal(isInlineImageFile({ type: '', name: 'vector.svg' }), false);
  assert.equal(isInlineImageFile({ type: 'application/pdf', name: 'tricky.png' }), false);

  assert.equal(formatAttachmentSize(0), '0 B');
  assert.equal(formatAttachmentSize(512), '512 B');
  assert.equal(formatAttachmentSize(1536), '2 KB');
  assert.equal(formatAttachmentSize(2 * 1024 * 1024), '2.0 MB');

  assert.equal(composeTextWithUploadedFiles('hello', []), 'hello');
  assert.equal(composeTextWithUploadedFiles('hello', [{ name: 'no-path' }]), 'hello');
  const autoPrompt = composeTextWithUploadedFiles('   ', [{ sizeBytes: 4096, hostPath: '/tmp/a.csv' }]);
  assert.match(autoPrompt, /请查看并处理以下上传的文件/);
  assert.match(autoPrompt, /- file \(4 KB\): \/tmp\/a\.csv/);

  // uploadNonImageAttachment guard checks
  await assert.rejects(() => uploadNonImageAttachment({ wsClient: null, cascadeId: 'c1', file: { size: 10 } }), /upload_unavailable/);
  const stubWs = { requestUploadTicket: async () => ({ url: '/api/files/upload?t=1' }) };
  await assert.rejects(() => uploadNonImageAttachment({ wsClient: stubWs, cascadeId: '', file: { size: 10 } }), /select_conversation_first/);
  await assert.rejects(() => uploadNonImageAttachment({ wsClient: stubWs, cascadeId: 'c1', file: null }), /invalid_upload_file/);
  await assert.rejects(() => uploadNonImageAttachment({ wsClient: stubWs, cascadeId: 'c1', file: { size: 0 } }), /empty_upload/);
  await assert.rejects(
    () => uploadNonImageAttachment({ wsClient: stubWs, cascadeId: 'c1', file: { size: MAX_NON_IMAGE_UPLOAD_BYTES + 1 } }),
    /file_too_large_25mb/
  );
  await assert.rejects(
    () => uploadNonImageAttachment({ wsClient: { requestUploadTicket: async () => ({ error: 'quota_hit' }) }, cascadeId: 'c1', file: { size: 10 } }),
    /quota_hit/
  );
  await assert.rejects(
    () => uploadNonImageAttachment({ wsClient: { requestUploadTicket: async () => ({}) }, cascadeId: 'c1', file: { size: 10 } }),
    /upload_ticket_failed/
  );

  const { doc, restore } = installDomEnv('https://agy.example.test/');
  try {
    // Upload auth redirect detection (302 / HTML 200 / opaqueredirect)
    for (const badResp of [
      { type: 'opaqueredirect', status: 0, headers: new Map() },
      { status: 302, headers: new Map() },
      { status: 200, ok: true, headers: new Map([['content-type', 'text/html; charset=utf-8']]) },
      { status: 403, ok: false, headers: new Map([['content-type', 'text/html']]) },
    ]) {
      globalThis.fetch = async () => badResp;
      await assert.rejects(
        () => uploadNonImageAttachment({ wsClient: stubWs, cascadeId: 'c1', file: { name: 'a.txt', size: 10, type: 'text/plain' } }),
        (err) => err.code === 'auth_expired'
      );
    }

    // Upload HTTP error JSON & non-JSON fallback
    globalThis.fetch = async () => ({
      ok: false,
      status: 413,
      headers: new Map([['content-type', 'application/json']]),
      json: async () => ({ ok: false, error: 'file_too_large' }),
    });
    await assert.rejects(
      () => uploadNonImageAttachment({ wsClient: stubWs, cascadeId: 'c1', file: { name: 'a.bin', size: 10 } }),
      (err) => err.code === 'file_too_large'
    );

    globalThis.fetch = async () => ({
      ok: false,
      status: 500,
      headers: new Map(),
      json: async () => {
        throw new Error('bad json');
      },
    });
    await assert.rejects(
      () => uploadNonImageAttachment({ wsClient: stubWs, cascadeId: 'c1', file: { name: 'a.bin', size: 10 } }),
      /upload_http_500/
    );

    // Abort signal & header CRLF sanitization + happy path
    const ac = new AbortController();
    let seenInit = null;
    globalThis.fetch = async (_url, init) => {
      seenInit = init;
      if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'application/json']]),
        json: async () => ({ ok: true, hostPath: '/brain/c1/uploads/notes.txt', bytes: 0 }),
      };
    };
    const uploaded = await uploadNonImageAttachment({
      wsClient: stubWs,
      cascadeId: 'c1',
      file: { name: 'notes.txt', size: 128, type: 'text/plain\r\nX-Inject: evil' },
      signal: ac.signal,
    });
    assert.equal(seenInit.headers['Content-Type'], 'text/plainX-Inject: evil');
    assert.equal(seenInit.signal, ac.signal);
    assert.equal(uploaded.kind, 'file');
    assert.equal(uploaded.sizeBytes, 128);
    assert.equal(uploaded.hostPath, '/brain/c1/uploads/notes.txt');

    ac.abort();
    await assert.rejects(
      () => uploadNonImageAttachment({ wsClient: stubWs, cascadeId: 'c1', file: { name: 'notes.txt', size: 128 }, signal: ac.signal }),
      /Aborted/
    );

    // downloadRemoteFile: offline, empty path, mapped errors, unsafe URL schemes, native bridge, web anchor
    const notices = [];
    const errors = [];
    const setActionNotice = (m) => notices.push(m);
    const setActionError = (m) => errors.push(m);

    assert.equal(await downloadRemoteFile({ wsClient: null, filePath: '/a', setActionError }), false);
    assert.match(errors.at(-1), /当前离线/);
    assert.equal(await downloadRemoteFile({ wsClient: { requestDownloadTicket: async () => ({}) }, filePath: '   ' }), false);

    for (const [code, rx] of [
      ['file_not_found', /找不到该文件/],
      ['file_path_forbidden', /安全限制/],
      ['file_too_large', /500 MB/],
      ['invalid_file_path', /无效的文件路径/],
      ['mystery_err', /下载失败 \(mystery_err\)/],
    ]) {
      const ok = await downloadRemoteFile({
        wsClient: {
          requestDownloadTicket: async () => {
            const e = new Error(code);
            e.code = code;
            throw e;
          },
        },
        filePath: '/work/f.txt',
        setActionNotice,
        setActionError,
      });
      assert.equal(ok, false);
      assert.match(errors.at(-1), rx);
    }

    // Block unsafe javascript: / data: download URLs
    for (const evilUrl of ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>']) {
      const ok = await downloadRemoteFile({
        wsClient: { requestDownloadTicket: async () => ({ url: evilUrl, fileName: 'x.html' }) },
        filePath: '/work/x.html',
        setActionNotice,
        setActionError,
      });
      assert.equal(ok, false);
      assert.equal(errors.at(-1), '无效的下载地址');
    }

    // Native Android WebView bridge download path
    const nativeCalls = [];
    globalThis.window.__agyNative = {
      isNative: () => true,
      downloadFile: (url, name, mime) => {
        nativeCalls.push({ url, name, mime });
        return true;
      },
    };
    const nativeOk = await downloadRemoteFile({
      wsClient: {
        requestDownloadTicket: async () => ({ url: '/api/files/dl?t=abc', fileName: 'report.pdf', mimeType: 'application/pdf' }),
      },
      cascadeId: 'c1',
      filePath: '/work/report.pdf',
      setActionNotice,
      setActionError,
    });
    assert.equal(nativeOk, true);
    assert.deepEqual(nativeCalls, [{ url: 'https://agy.example.test/api/files/dl?t=abc', name: 'report.pdf', mime: 'application/pdf' }]);
    assert.match(notices.at(-1), /正在下载 report\.pdf/);

    // A rejected native request must stay inside the app. Browser downloads use a temporary anchor.
    globalThis.window.__agyNative.downloadFile = () => false;
    let clickedAnchor = null;
    const origCreate = doc.createElement.bind(doc);
    doc.createElement = (tag) => {
      const el = origCreate(tag);
      if (tag === 'a') {
        el.click = () => {
          clickedAnchor = { href: el.getAttribute('href'), download: el.download, rel: el.rel, connected: el.isConnected };
        };
      }
      return el;
    };
    const rejected = await downloadRemoteFile({
      wsClient: { requestDownloadTicket: async () => ({ url: '/api/files/dl?t=denied' }) },
      filePath: '/work/data.json', setActionError,
    });
    assert.equal(rejected, false);
    assert.equal(clickedAnchor, null);
    delete globalThis.window.__agyNative;
    const webOk = await downloadRemoteFile({
      wsClient: {
        requestDownloadTicket: async () => ({ url: '/api/files/dl?t=xyz', fileName: 'data.json', mimeType: 'application/json' }),
      },
      filePath: '/work/data.json',
      setActionNotice,
      setActionError,
    });
    assert.equal(webOk, true);
    assert.equal(clickedAnchor.href, '/api/files/dl?t=xyz');
    assert.equal(clickedAnchor.download, 'data.json');
    assert.equal(clickedAnchor.rel, 'noopener noreferrer');
    assert.equal(clickedAnchor.connected, true);
    assert.equal(doc.body.querySelectorAll('a').length, 0, 'temporary anchor must be removed after click');
    assert.match(notices.at(-1), /已开始下载 data\.json/);

    // Headless environment (no document) reports error cleanly
    delete globalThis.window.__agyNative;
    const prevDoc = globalThis.document;
    globalThis.document = undefined;
    const noDocOk = await downloadRemoteFile({
      wsClient: { requestDownloadTicket: async () => ({ url: '/api/files/dl?t=1', fileName: 'x.txt' }) },
      filePath: '/work/x.txt',
      setActionNotice,
      setActionError,
    });
    globalThis.document = prevDoc;
    assert.equal(noDocOk, false);
    assert.equal(errors.at(-1), '当前环境不支持文件下载');
  } finally {
    restore();
  }
});

// ---------------------------------------------------------------------------
// 3. viewer-drawer.mjs
// ---------------------------------------------------------------------------
test('viewer-drawer: renderUnifiedDiffDom handles empty, multi-file headers, no-newline markers & XSS safely', () => {
  const { restore } = installDomEnv();
  try {
    const emptyDom = renderUnifiedDiffDom('   ');
    assert.match(emptyDom.textContent, /无文本差异/);

    const sampleDiff = [
      'diff --git a/a.js b/a.js',
      'index 111..222 100644',
      '--- a/a.js',
      '+++ b/a.js',
      '@@ -10,2 +10,3 @@',
      ' const keep = "<img src=x onerror=alert(1)>";',
      '-const oldVal = 1;',
      '\\ No newline at end of file',
      '+const newVal = 2;',
      'diff --git a/b.js b/b.js',
      'new file mode 100644',
      '@@ -0,0 +1,1 @@',
      '+export const b = 1;',
    ].join('\n');

    const diffEl = renderUnifiedDiffDom(sampleDiff, { wrap: true });
    assert.equal(diffEl.getAttribute('data-wrap'), 'true');
    assert.equal(diffEl.querySelector('img'), null, 'diff content must never parse as HTML');

    const rows = [...diffEl.querySelectorAll('.rc-diff-line')];
    const noNewlineRow = rows.find((r) => r.textContent.includes('No newline at end of file'));
    assert.ok(noNewlineRow.classList.contains('is-meta'), '\\ No newline must be meta so line numbers stay accurate');
    assert.equal(noNewlineRow.querySelector('.rc-diff-ln').textContent, '');

    const addRow = rows.find((r) => r.textContent.includes('const newVal = 2;'));
    assert.equal(addRow.querySelector('.rc-diff-ln').textContent, '11', 'line number after \\ No newline must remain 11');

    const newFileModeRow = rows.find((r) => r.textContent.includes('new file mode 100644'));
    assert.ok(newFileModeRow.classList.contains('is-meta'));
    assert.equal(newFileModeRow.querySelector('.rc-diff-ln').textContent, '');
  } finally {
    restore();
  }
});

test('viewer-drawer: createViewerController full Artifacts, Git, Receipt flows & stale-state race hardening', async () => {
  const { dom, doc, restore } = installDomEnv();
  try {
    const hostEl = doc.createElement('div');
    doc.body.appendChild(hostEl);

    const copiedTexts = [];
    globalThis.navigator.clipboard.writeText = async (t) => {
      copiedTexts.push(t);
    };

    const state = {
      selectedId: 'cid-1',
      selectedProjectId: '',
      hostAttached: true,
      wsStatus: 'connected',
      viewer: createInitialViewerState(),
      studioOverview: {
        projects: [
          { id: 'proj-1', name: 'Alpha', shortPath: '~/Alpha' },
          { id: 'proj-2', name: 'Beta', shortPath: '~/Beta' },
        ],
        worktreeByCid: {
          'cid-1': { branch: 'feat/a', repoName: 'Alpha', projectId: 'proj-1' },
          'cid-2': { branch: 'feat/b', repoName: 'Beta', projectId: '' },
        },
      },
    };

    // Verify resolveGitScopeFromState unique repoName match when projectId is empty
    const uniqueScope = resolveGitScopeFromState(state, { cascadeId: 'cid-2' });
    assert.equal(uniqueScope.projectId, 'proj-2');
    assert.equal(uniqueScope.cascadeId, 'cid-2');

    let wsClient = null;
    let modalEnters = 0;
    let modalLeaves = 0;
    const quickReplies = [];
    const downloaded = [];

    const ctrl = createViewerController({
      state,
      getHostEl: () => hostEl,
      getWsClient: () => wsClient,
      canSteer: () => true,
      onEnterModal: () => {
        modalEnters += 1;
      },
      onLeaveModal: () => {
        modalLeaves += 1;
      },
      onInsertQuickReply: (t) => quickReplies.push(t),
      onDownloadFile: (cid, name) => downloaded.push({ cid, name }),
    });

    // 1. Offline Artifacts error
    ctrl.openArtifacts('cid-1');
    await flushMicrotasks();
    assert.equal(modalEnters, 1);
    assert.equal(hostEl.classList.contains('rc-hidden'), false);
    assert.match(hostEl.querySelector('.rc-error-banner').textContent, /网关未连接/);

    // 2. Online Artifacts: list, auto-read plan, copy, download, quick-reply, chip switch, error
    const readCalls = [];
    wsClient = {
      fetchArtifacts: async (cid) => {
        if (cid === 'cid-empty') return { artifacts: [] };
        return {
          artifacts: [
            { name: 'implementation_plan.md', kind: 'plan' },
            { name: 'walkthrough.md', kind: 'walkthrough' },
            { name: 'task.md', kind: 'task' },
            { name: 'notes.md', kind: 'other' },
          ],
        };
      },
      readArtifact: async (cid, fileName) => {
        readCalls.push(`${cid}:${fileName}`);
        if (fileName === 'task.md') throw Object.assign(new Error('artifact_not_found'), { code: 'artifact_not_found' });
        return {
          name: fileName,
          kind: fileName === 'implementation_plan.md' ? 'plan' : 'walkthrough',
          content: `# Doc ${fileName}\nHello **world**`,
          sizeBytes: 2048,
          updatedAt: Date.now() - 120_000,
          truncated: fileName === 'implementation_plan.md',
        };
      },
      fetchProjectGitStatus: async ({ projectId }) => ({
        projectId: projectId || 'proj-1',
        repoName: projectId === 'proj-2' ? 'Beta' : 'Alpha',
        shortPath: projectId === 'proj-2' ? '~/Beta' : '~/Alpha',
        branch: 'feat/a',
        dirtyCount: 2,
        added: 12,
        deleted: 3,
        ahead: 2,
        behind: 1,
        dirtyFiles: [
          { path: 'src/app.mjs', status: 'M', added: 10, deleted: 2, sensitive: false },
          { path: '.env', status: 'A', added: 2, deleted: 0, sensitive: true },
        ],
        commits: [
          { hash: '1234567890abcdef', shortHash: '1234567', subject: 'feat: initial', author: 'Dev', date: Date.now() - 30_000 },
        ],
      }),
      fetchProjectGitDiff: async ({ commitHash, filePath }) => {
        if (commitHash && !filePath) {
          return {
            files: [
              { path: 'README.md', status: 'R', added: 5, deleted: 1, sensitive: false },
              { path: 'old.js', status: 'D', added: 0, deleted: 8, sensitive: false },
            ],
          };
        }
        return {
          truncated: true,
          diff: '@@ -1,1 +1,2 @@\n line1\n+line2',
        };
      },
      fetchReceipt: async (cid, opts) => ({
        repoName: `Repo-${cid}-${opts.projectId}`,
        worktreePath: '~/wt/demo',
        branch: 'feat/a',
        baseBranch: 'main',
        headShortSha: 'abc1234',
        verificationState: 'unverified_after_edit',
        compactionGen: 2,
        dirtyCount: 1,
        ahead: 3,
        behind: 0,
        warnings: ['改后尚未重新运行测试'],
        reviewVerdict: { status: 'approved' },
        cost: { available: true, self: { totalTokens: 1_250_000, sessionCacheRate: 88 } },
        commandStats: { testRuns: 2, total: 3, lastEditPath: 'remote/pwa/src/viewer-drawer.mjs', lastTestCommand: 'npm test' },
        commands: [
          { command: 'npm test', exitCode: 0, status: 'passed', isTestCommand: true },
          { command: 'npm run lint', exitCode: 1, status: 'failed', isTestCommand: false },
          { command: 'node check.mjs', exitCode: null, status: 'unverified', isTestCommand: false },
        ],
        diffStat: { added: 20, deleted: 4, filesChanged: 1, files: [{ path: 'a.mjs', added: 20, deleted: 4 }] },
        markdown: '', // Exercises buildFallbackReceiptMarkdown
      }),
    };

    ctrl.openArtifacts('cid-1', 'implementation_plan.md');
    await flushMicrotasks(10);
    assert.equal(state.viewer.activeArtifactName, 'implementation_plan.md');
    assert.ok(hostEl.querySelector('.rc-viewer-warn'), 'truncated doc shows warning banner');
    assert.equal(hostEl.querySelectorAll('.rc-viewer-chips .rc-chip').length, 4);

    // Copy & download buttons
    const copyDocBtn = [...hostEl.querySelectorAll('button')].find((b) => b.textContent === '复制全文');
    copyDocBtn.click();
    await flushMicrotasks();
    assert.match(copiedTexts.at(-1), /# Doc implementation_plan\.md/);

    const dlDocBtn = [...hostEl.querySelectorAll('button')].find((b) => b.textContent.includes('下载'));
    dlDocBtn.click();
    assert.deepEqual(downloaded.at(-1), { cid: 'cid-1', name: 'implementation_plan.md' });

    // Switch to task.md -> triggers readArtifact error
    const taskChip = [...hostEl.querySelectorAll('.rc-viewer-chips .rc-chip')].find((b) => b.textContent.includes('task.md'));
    taskChip.click();
    await flushMicrotasks(8);
    assert.match(hostEl.querySelector('.rc-error-banner').textContent, /未找到对应的文档 Artifact/);

    // Switch back to plan and click Quick Reply -> closes drawer & inserts reply
    const planChip = [...hostEl.querySelectorAll('.rc-viewer-chips .rc-chip')].find((b) => b.textContent.includes('implementation_plan.md'));
    planChip.click();
    await flushMicrotasks(8);
    const approveBtn = [...hostEl.querySelectorAll('button')].find((b) => b.textContent.includes('批准按计划执行'));
    assert.ok(approveBtn);
    approveBtn.click();
    assert.equal(state.viewer.open, false);
    assert.equal(modalLeaves, 1);
    assert.equal(quickReplies.length, 1);

    // 3. Stale Artifact cleanup when switching to a conversation with 0 artifacts
    ctrl.openArtifacts('cid-empty');
    await flushMicrotasks(10);
    assert.equal(state.viewer.activeArtifactName, '');
    assert.equal(state.viewer.activeArtifactDoc, null);
    assert.equal(state.viewer.artifactReadError, '');
    assert.match(hostEl.textContent, /当前会话暂无 Markdown 文档/);

    // 4. Git tab: repo switcher, dirty files (normal vs sensitive), diff wrap & back race cancellation, commit drill-down
    const gitTabBtn = [...hostEl.querySelectorAll('.rc-viewer-tabs .rc-chip')].find((b) => b.textContent.includes('Git'));
    gitTabBtn.click();
    await flushMicrotasks(10);
    // cid-empty has no worktreeMeta & projects exist -> shows project picker!
    assert.match(hostEl.textContent, /可直接选择下方项目查看变更/);
    hostEl.querySelector('.rc-viewer-file-row').click();
    await flushMicrotasks(10);
    assert.equal(state.viewer.projectId, 'proj-1');
    assert.match(hostEl.textContent, /⎇ feat\/a/);
    assert.match(hostEl.textContent, /↑2/);
    assert.match(hostEl.textContent, /↓1/);

    // Switch repo via <select>
    const repoSelect = hostEl.querySelector('select.rc-viewer-proj-select');
    assert.ok(repoSelect);
    repoSelect.value = 'proj-2';
    repoSelect.dispatchEvent(new dom.window.Event('change'));
    await flushMicrotasks(10);
    assert.equal(state.viewer.projectId, 'proj-2');

    // Sensitive file row is disabled
    const fileRows = [...hostEl.querySelectorAll('.rc-viewer-file-row')];
    const envRow = fileRows.find((r) => r.textContent.includes('.env'));
    assert.equal(envRow.disabled, true);
    assert.match(envRow.textContent, /敏感已隐藏/);

    // Click dirty file -> opens diff -> toggle wrap -> back to list
    const appRow = fileRows.find((r) => r.textContent.includes('src/app.mjs'));
    appRow.click();
    await flushMicrotasks(10);
    assert.ok(hostEl.querySelector('.rc-viewer-warn'), 'truncated diff banner');
    assert.equal(hostEl.querySelector('.rc-diff-code').getAttribute('data-wrap'), 'false');
    hostEl.querySelector('.rc-diff-wrap-btn').click();
    assert.equal(state.viewer.diffWrap, true);
    assert.equal(hostEl.querySelector('.rc-diff-code').getAttribute('data-wrap'), 'true');
    const backBtn = [...hostEl.querySelectorAll('button')].find((b) => b.textContent.includes('返回列表'));
    backBtn.click();
    assert.equal(state.viewer.diffTarget, null);

    // Commit drill-down -> commit file diff -> back to commit -> back to repo
    hostEl.querySelector('.rc-viewer-commit-row').click();
    await flushMicrotasks(10);
    assert.equal(state.viewer.commitFiles.length, 2);
    hostEl.querySelector('.rc-viewer-file-row').click();
    await flushMicrotasks(10);
    assert.match(hostEl.querySelector('.rc-viewer-filepath').textContent, /1234567 · README\.md/);
    [...hostEl.querySelectorAll('button')].find((b) => b.textContent.includes('返回列表')).click();
    assert.equal(state.viewer.diffTarget, null);
    assert.ok(state.viewer.selectedCommit, 'first back returns to commit file list');
    [...hostEl.querySelectorAll('button')].find((b) => b.textContent.includes('返回仓库')).click();
    assert.equal(state.viewer.selectedCommit, null);

    // 5. Receipt tab: fallback Markdown copy, badges, KPIs, commands, files & conversation switch reset
    ctrl.openReceipt('cid-1');
    await flushMicrotasks(10);
    assert.equal(state.viewer.tab, 'receipt');
    assert.match(hostEl.textContent, /1\.25M \(88% cache\)/);
    assert.match(hostEl.textContent, /改后未复测/);
    assert.match(hostEl.textContent, /审查通过/);
    assert.match(hostEl.textContent, /TEST/);
    hostEl.querySelector('[data-rc-receipt-copy="1"]').click();
    await flushMicrotasks();
    assert.match(copiedTexts.at(-1), /## Evidence Receipt/);
    assert.match(copiedTexts.at(-1), /unverified_after_edit/);

    // 6. Race hardening: closing drawer while fetchArtifacts is in flight resets loading flag & discards late result
    const slowArt = makeDeferred();
    wsClient.fetchArtifacts = () => slowArt.promise;
    ctrl.openArtifacts('cid-race');
    assert.equal(state.viewer.artifactsLoading, true);
    assert.equal(state.viewer.projectId, '', 'switching conversation clears stale projectId');
    ctrl.close();
    assert.equal(state.viewer.open, false);
    assert.equal(state.viewer.artifactsLoading, false);
    slowArt.resolve({ artifacts: [{ name: 'late.md', kind: 'plan' }] });
    await flushMicrotasks(8);
    assert.deepEqual(state.viewer.artifacts, [], 'late response after close must be ignored');

    // Race hardening: backing out while diff fetch is in flight discards late diffResult
    const slowDiff = makeDeferred();
    wsClient.fetchProjectGitDiff = () => slowDiff.promise;
    ctrl.openGit({ projectId: 'proj-1' });
    await flushMicrotasks(10);
    hostEl.querySelector('.rc-viewer-file-row').click();
    assert.equal(state.viewer.diffLoading, true);
    [...hostEl.querySelectorAll('button')].find((b) => b.textContent.includes('返回列表')).click();
    assert.equal(state.viewer.diffLoading, false);
    assert.equal(state.viewer.diffTarget, null);
    slowDiff.resolve({ diff: '+stale_late_diff' });
    await flushMicrotasks(8);
    assert.equal(state.viewer.diffResult, null, 'late diff response after back must be discarded');

    // Direct renderViewerDrawer edge checks: backdrop click closes, sheet click stops propagation,
    // loading/empty/error states & token formatters across all 3 tabs
    let directClosed = 0;
    let refreshHits = 0;
    renderViewerDrawer(hostEl, {
      viewer: { ...createInitialViewerState(), open: true, tab: 'receipt', receiptLoading: true },
    });
    assert.match(hostEl.textContent, /正在采集确定性交付回执/);

    renderViewerDrawer(hostEl, {
      viewer: { ...createInitialViewerState(), open: true, tab: 'receipt', receipt: null },
      onRefreshReceipt: () => {
        refreshHits += 1;
      },
    });
    assert.match(hostEl.textContent, /请先选择一个会话以查看交付回执/);
    [...hostEl.querySelectorAll('button')].find((b) => b.textContent === '刷新回执').click();
    assert.equal(refreshHits, 1);

    renderViewerDrawer(hostEl, {
      viewer: { ...createInitialViewerState(), open: true, tab: 'receipt', receiptError: 'boom' },
      onClose: () => {
        directClosed += 1;
      },
      onRefreshReceipt: () => {
        refreshHits += 1;
      },
    });
    [...hostEl.querySelectorAll('button')].find((b) => b.textContent === '重试读取').click();
    assert.equal(refreshHits, 2);
    hostEl.querySelector('.rc-viewer-sheet').click();
    assert.equal(directClosed, 0);
    hostEl.querySelector('.rc-viewer-backdrop').click();
    assert.equal(directClosed, 1);

    // Receipt token formatter & badge variants (k / small / 0 / unavailable / failed / hold / no commands / clean repo)
    for (const [tokens, expectedTok, vState, rStatus] of [
      [12_340, '12.3k', 'passed', 'audited'],
      [420, '420', 'failed', 'hold'],
      [0, '0', 'unknown_state', 'revised'],
      [null, '—', 'passed', 'pending'],
    ]) {
      renderViewerDrawer(hostEl, {
        viewer: {
          ...createInitialViewerState(),
          open: true,
          tab: 'receipt',
          receipt: {
            verificationState: vState,
            reviewVerdict: { status: rStatus },
            dirtyCount: 0,
            ahead: 0,
            behind: 0,
            cost: tokens === null ? { available: false } : { available: true, self: { totalTokens: tokens, sessionCacheRate: 50 } },
            commandStats: { testRuns: 0, total: 0 },
            commands: [],
            diffStat: { added: 0, deleted: 0, filesChanged: 0, files: [] },
            markdown: '## Custom MD',
          },
        },
      });
      assert.ok(hostEl.textContent.includes(expectedTok), `expected token display ${expectedTok}`);
    }

    // Git tab loading / empty without projects / commitFilesLoading / commitFilesError / diffLoading / diffError
    renderViewerDrawer(hostEl, { viewer: { ...createInitialViewerState(), open: true, tab: 'git', gitLoading: true } });
    assert.match(hostEl.textContent, /正在读取仓库 Git 状态/);

    renderViewerDrawer(hostEl, {
      viewer: { ...createInitialViewerState(), open: true, tab: 'git', gitStatus: null },
      projects: [],
      onRefreshGit: () => {
        refreshHits += 1;
      },
    });
    [...hostEl.querySelectorAll('button')].find((b) => b.textContent === '重试读取').click();
    assert.equal(refreshHits, 3);

    renderViewerDrawer(hostEl, {
      viewer: {
        ...createInitialViewerState(),
        open: true,
        tab: 'git',
        gitStatus: { branch: 'main', dirtyCount: 0, dirtyFiles: [], commits: [] },
        selectedCommit: { hash: 'aaa', shortHash: 'aaa', subject: 'init' },
        commitFilesLoading: true,
      },
    });
    assert.match(hostEl.textContent, /正在加载提交文件列表/);

    renderViewerDrawer(hostEl, {
      viewer: {
        ...createInitialViewerState(),
        open: true,
        tab: 'git',
        gitStatus: { branch: 'main', dirtyCount: 0, dirtyFiles: [], commits: [] },
        selectedCommit: { hash: 'aaa', shortHash: 'aaa', subject: 'init' },
        commitFilesError: 'commit_err',
      },
    });
    assert.match(hostEl.querySelector('.rc-error-banner').textContent, /commit_err/);

    renderViewerDrawer(hostEl, {
      viewer: {
        ...createInitialViewerState(),
        open: true,
        tab: 'git',
        gitStatus: { branch: 'main', dirtyCount: 0, dirtyFiles: [], commits: [] },
        diffTarget: { filePath: 'a.js', commitHash: '' },
        diffError: 'diff_err',
      },
    });
    assert.match(hostEl.querySelector('.rc-error-banner').textContent, /diff_err/);

    // Artifacts tab: activeArtifactDoc null prompt & artifactReadLoading
    renderViewerDrawer(hostEl, {
      viewer: {
        ...createInitialViewerState(),
        open: true,
        tab: 'artifacts',
        artifacts: [{ name: 'plan.md', kind: 'plan' }],
        artifactReadLoading: true,
      },
    });
    assert.match(hostEl.textContent, /正在读取文档内容/);

    renderViewerDrawer(hostEl, {
      viewer: {
        ...createInitialViewerState(),
        open: true,
        tab: 'artifacts',
        artifacts: [{ name: 'plan.md', kind: 'plan' }],
        activeArtifactDoc: null,
      },
    });
    assert.match(hostEl.textContent, /请选择上方文档查看内容/);
  } finally {
    restore();
  }
});

test('ui-helpers: el() class shorthand, btn() overloads, readFileAsDataUrl() & renderScaledCanvas()', async () => {
  const { dom, restore } = installDomEnv();
  const savedFR = Object.getOwnPropertyDescriptor(globalThis, 'FileReader');
  try {
    // 1. el() tag.cls1.cls2 shorthand + className merge + child-only overload + CSP guard
    const box = el('div.rc-card.is-open', { className: 'extra-cls', 'data-k': 'v', onclick: 'alert(1)' }, el('span.rc-lbl', 'hi'));
    assert.equal(box.tagName, 'DIV');
    assert.equal(box.className, 'rc-card is-open extra-cls');
    assert.equal(box.getAttribute('data-k'), 'v');
    assert.equal(box.getAttribute('onclick'), null);
    assert.equal(box.firstChild.tagName, 'SPAN');
    assert.equal(box.firstChild.className, 'rc-lbl');
    assert.equal(box.firstChild.textContent, 'hi');

    const plainTextEl = el('p.rc-note', 'hello ', el('strong', 'world'));
    assert.equal(plainTextEl.className, 'rc-note');
    assert.equal(plainTextEl.textContent, 'hello world');

    // 2. btn() with click handler, array content, and attrs-only overload (no handler)
    let clicks = 0;
    const actionBtn = btn('rc-btn is-sm', [el('span', 'Go'), ' Now'], () => { clicks += 1; }, { 'aria-label': 'go' });
    assert.equal(actionBtn.tagName, 'BUTTON');
    assert.equal(actionBtn.getAttribute('type'), 'button');
    assert.equal(actionBtn.className, 'rc-btn is-sm');
    assert.equal(actionBtn.getAttribute('aria-label'), 'go');
    assert.equal(actionBtn.textContent, 'Go Now');
    actionBtn.click();
    assert.equal(clicks, 1);

    const disabledBtn = btn('rc-btn', 'Wait', { disabled: true, 'data-tone': 'warn' });
    assert.equal(disabledBtn.disabled, true);
    assert.equal(disabledBtn.getAttribute('data-tone'), 'warn');

    // 3. readFileAsDataUrl(): unavailable, success & error
    Object.defineProperty(globalThis, 'FileReader', { value: undefined, configurable: true, writable: true });
    await assert.rejects(() => readFileAsDataUrl({ name: 'a.png' }, { unavailableErr: 'no_reader' }), /no_reader/);

    class FakeFileReader {
      readAsDataURL(f) {
        if (f.fail) this.onerror?.();
        else {
          this.result = 'data:image/png;base64,AAAA';
          this.onload?.();
        }
      }
    }
    Object.defineProperty(globalThis, 'FileReader', { value: FakeFileReader, configurable: true, writable: true });
    assert.equal(await readFileAsDataUrl({ name: 'ok.png' }), 'data:image/png;base64,AAAA');
    await assert.rejects(() => readFileAsDataUrl({ fail: true }, { readErr: 'boom_read' }), /boom_read/);

    // 4. renderScaledCanvas(): scaling, dimFactor, no-upscale clamp & null 2d ctx
    const drawn = [];
    const origCreate = dom.window.document.createElement.bind(dom.window.document);
    let returnNullCtx = false;
    dom.window.document.createElement = (tag) => {
      const node = origCreate(tag);
      if (String(tag).toLowerCase() === 'canvas') {
        node.getContext = () =>
          returnNullCtx
            ? null
            : { drawImage: (src, x, y, w, h) => drawn.push({ src, x, y, w, h }) };
      }
      return node;
    };
    const fakeImg = { tag: 'img' };
    const c1 = renderScaledCanvas(fakeImg, 2000, 1000, 1000, 0.5);
    assert.equal(c1.width, 500);
    assert.equal(c1.height, 250);
    assert.deepEqual(drawn.at(-1), { src: fakeImg, x: 0, y: 0, w: 500, h: 250 });

    const c2 = renderScaledCanvas(fakeImg, 400, 300, 1080);
    assert.equal(c2.width, 400);
    assert.equal(c2.height, 300);

    returnNullCtx = true;
    assert.equal(renderScaledCanvas(fakeImg, 100, 100, 100), null);
  } finally {
    if (savedFR) Object.defineProperty(globalThis, 'FileReader', savedFR);
    else delete globalThis.FileReader;
    restore();
  }
});
