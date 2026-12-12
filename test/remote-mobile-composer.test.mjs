import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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

test('AGY & Codex click-to-clear desktop unread: helpers, remote-tap, codex-adapter & alert sync', async () => {
  const tapHelpers = await import('../user/src/modules/remote-tap-helpers.mjs');
  const { createRemoteTapModule } = await import('../user/src/modules/remote-tap.mjs');
  const { createAlertManager } = await import('../remote/pwa/src/mobile-enhancements.mjs');
  const { createCodexAdapter } = await import('../remote/gateway/codex-adapter.mjs');

  const cid = '11111111-2222-4333-8444-555555555555';
  const sumUnread = {
    summary: 'Unread convo',
    status: 1,
    lastModifiedTime: { seconds: 1796720500n, nanos: 500000000 },
    annotations: { lastUserViewTime: { seconds: 1796720000n, nanos: 0 } },
  };
  const normUnread = tapHelpers.normalizeSummaryItem(cid, sumUnread, null, null, {
    localLastViewedTimes: { [cid]: 1796720100 },
    activeDesktopCid: '',
    windowFocused: false,
  });
  assert.equal(normUnread.unread, true);

  const normRead = tapHelpers.normalizeSummaryItem(cid, sumUnread, null, null, {
    localLastViewedTimes: { [cid]: 1796720600 },
    activeDesktopCid: '',
    windowFocused: false,
  });
  assert.equal(normRead.unread, false);
  assert.notEqual(tapHelpers.computeSummarySig(normUnread), tapHelpers.computeSummarySig(normRead));

  // buildMarkReadAnnotationPatch returns null when server annotation is already caught up, otherwise BigInt Timestamp > lastModifiedTime
  assert.equal(
    tapHelpers.buildMarkReadAnnotationPatch({
      lastModifiedTime: { seconds: 1796720500n, nanos: 0 },
      annotations: { markedAsUnread: false, lastUserViewTime: { seconds: 1796720600n, nanos: 0 } },
    }),
    null
  );
  const readPatch = tapHelpers.buildMarkReadAnnotationPatch(sumUnread, 1796720500100);
  assert.equal(readPatch.markedAsUnread, false);
  assert.equal(readPatch.lastUserViewTime.seconds, 1796720501n);
  assert.equal(readPatch.lastUserViewTime.nanos, 0);

  // Remote tap `convo.annotate` { unread: false } dispatches markViewedLocally + calls updateConversationAnnotations with JSON-safe return
  const dispatched = [];
  const annotatedCalls = [];
  let sumInStore = {
    summary: 'Desktop unread',
    status: 1,
    lastModifiedTime: { seconds: 1796720500n, nanos: 0 },
    annotations: { markedAsUnread: true, lastUserViewTime: { seconds: 1796720000n, nanos: 0 } },
  };
  const mockStore = {
    getState: () => ({
      trajectorySummaries: { summaries: { [cid]: sumInStore }, indexes: {} },
      conversation: { localLastViewedTimes: {} },
    }),
    subscribe: () => () => {},
    dispatch: (act) => dispatched.push(act),
  };
  const mockActions = {
    updateConversationAnnotations: async (id, patch, merge) => {
      annotatedCalls.push({ id, patch, merge });
      sumInStore = {
        ...sumInStore,
        annotations: { ...sumInStore.annotations, ...patch },
      };
    },
  };
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.window = { location: { pathname: '/' } };
  globalThis.document = {
    getElementById: () => ({
      __reactContainer$t: {
        memoizedProps: { store: mockStore, sidebarActions: mockActions },
        child: null,
        sibling: null,
      },
    }),
    querySelector: () => null,
    hasFocus: () => false,
  };
  try {
    const tap = createRemoteTapModule({
      state: { disposed: false },
      hooks: {
        mutateRecentConversationAnnotation: async (id, patch) => {
          await mockActions.updateConversationAnnotations(id, patch, true);
          return true;
        },
      },
    });
    const res1 = await globalThis.window.__agRemoteTap.invoke('convo.annotate', { cascadeId: cid, patch: { unread: false } });
    assert.equal(res1.ok, true);
    assert.doesNotThrow(() => JSON.stringify(res1), 'annotate result must be JSON-safe (no raw BigInt)');
    assert.equal(dispatched.some((a) => a.type === 'conversation/markViewedLocally' && a.payload?.cascadeId === cid), true);
    assert.equal(annotatedCalls.length, 1);
    assert.equal(annotatedCalls[0].patch.markedAsUnread, false);
    assert.equal(typeof annotatedCalls[0].patch.lastUserViewTime.seconds, 'bigint');

    // Second call when desktop server annotation is already read skips redundant server write
    const res2 = await globalThis.window.__agRemoteTap.invoke('convo.annotate', { cascadeId: cid, patch: { unread: false } });
    assert.equal(res2.ok, true);
    assert.equal(res2.skipped, true);
    assert.equal(annotatedCalls.length, 1);
    tap.dispose();
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }

  // alertManager clears local unread when desktop summary transitions unread: true -> false
  const am = createAlertManager({ getActiveViewedCid: () => '' });
  am.observeConversations([{ id: cid, status: 'IDLE', stepCount: 2, waitingSteps: [], unread: true }]);
  am.markUnread(cid);
  assert.equal(am.getUnreadIds().includes(cid), true);
  am.observeConversations([{ id: cid, status: 'IDLE', stepCount: 2, waitingSteps: [], unread: false }]);
  assert.equal(am.getUnreadIds().includes(cid), false);

  // Codex adapter annotateThread({ unread: false }) clears desktop readState when firstUnread is present and skips when already read
  const codexTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-codex-read-'));
  try {
    const rpcLog = [];
    let curFirstUnread = { type: 'turn', turnId: 'turn-9' };
    let curRev = 'rev-1';
    let failOnce = true;
    const mockCdp = {
      getStatus: () => ({ connected: true, state: 'ready', hostAttached: true }),
      ensureConnected: async () => ({ ok: true }),
      rpc: async (method, params) => {
        rpcLog.push({ method, params });
        if (method === 'thread/read') {
          return { thread: { id: params.threadId }, readState: { firstUnread: curFirstUnread, revision: curRev } };
        }
        if (method === 'thread/readState/update') {
          if (failOnce) {
            failOnce = false;
            curRev = 'rev-2';
            throw new Error('revision_conflict');
          }
          curFirstUnread = null;
          curRev = 'rev-3';
          return { readState: { firstUnread: null, revision: curRev } };
        }
        return {};
      },
      inspectDesktopUi: async () => ({ activeThreadId: '' }),
      close: async () => {},
    };
    const deltas = [];
    const adapter = createCodexAdapter({
      remoteDir: codexTmp,
      cdpClient: mockCdp,
      config: {},
    });
    adapter.onDelta((ev) => deltas.push(ev));
    const r1 = await adapter.annotateThread({ threadId: 'thr-unread', unread: false });
    assert.equal(r1.ok, true);
    assert.equal(rpcLog.filter((x) => x.method === 'thread/readState/update').length, 2, 'retries once on revision conflict');
    assert.equal(curFirstUnread, null);
    assert.equal(deltas.some((d) => d.kind === 'codex_summaries' && d.data?.changed?.[0]?.readStateCleared === true), true);

    const beforeUpdates = rpcLog.filter((x) => x.method === 'thread/readState/update').length;
    const beforeDeltas = deltas.length;
    const r2 = await adapter.annotateThread({ threadId: 'thr-unread', unread: false });
    assert.equal(r2.ok, true);
    assert.equal(rpcLog.filter((x) => x.method === 'thread/readState/update').length, beforeUpdates, 'skips update when desktop already read');
    assert.equal(deltas.length, beforeDeltas, 'does not broadcast redundant summary delta when already read');
    await adapter.close?.();
  } finally {
    fs.rmSync(codexTmp, { recursive: true, force: true });
  }
});

test('AGY overview token usage stays fresh: WAL-index SHM stamp, MVCC mid-read preservation, studio-bridge force/activeId, and overview refresh triggers', async () => {
  const os = await import('node:os');
  const { createUsageHistory } = await import('../vendor/agy-capsule/usage_history.mjs');
  const { collectStudioOverview } = await import('../core/daemon/remote/studio-bridge.mjs');
  const { renderOverviewPanel } = await import('../remote/pwa/src/overview-panel.mjs');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-usage-wal-'));
  try {
    const dbPath = path.join(tmpDir, 'conv-active.db');
    const walPath = `${dbPath}-wal`;
    const shmPath = `${dbPath}-shm`;
    fs.writeFileSync(dbPath, 'sqlite-db-placeholder');
    fs.writeFileSync(walPath, Buffer.alloc(4096, 1));
    const fixedTime = new Date('2026-12-09T01:00:00Z');
    fs.utimesSync(walPath, fixedTime, fixedTime);

    const writeShm = (iChange, mxFrame, c1, c2) => {
      const b = Buffer.alloc(48, 0);
      b.writeUInt32LE(iChange, 8);
      b.writeUInt32LE(mxFrame, 16);
      b.writeUInt32LE(c1, 40);
      b.writeUInt32LE(c2, 44);
      fs.writeFileSync(shmPath, b);
    };
    writeShm(1, 10, 111, 222);

    const todayMs = Date.now();
    let seq = 0;
    let mutateMidRead = false;
    const history = createUsageHistory({
      directories: [tmpDir],
      recentMs: 0,
      readRequests: () => {
        seq += 1;
        if (mutateMidRead) {
          mutateMidRead = false;
          // Simulate concurrent WAL commit while readRequests is scanning a large DB
          writeShm(1, 30, 333, 444);
          return [{ id: 'r1', at: todayMs, model: 'Gemini 4 Neon', uncached: 1000, cacheRead: 9000, cacheWrite: 0, output: 500 }];
        }
        return [{ id: 'r1', at: todayMs, model: 'Gemini 4 Neon', uncached: seq * 1000, cacheRead: seq * 10_000, cacheWrite: 0, output: seq * 100 }];
      },
    });

    // 1. Initial read caches stamp
    const r1 = await history.read();
    assert.equal(seq, 1);
    assert.equal(r1.days[0].cacheRead, 10_000);

    // 2. Same -wal size/mtime AND same -shm header -> cache hit (no re-read)
    await history.read();
    assert.equal(seq, 1);

    // 3. -shm WAL-index header advances (WAL frame reuse without -wal size/mtime change) -> MUST invalidate & re-read!
    writeShm(1, 20, 222, 333);
    fs.utimesSync(walPath, fixedTime, fixedTime);
    const r2 = await history.read();
    assert.equal(seq, 2, 'SHM WAL-index header change must trigger re-read even with identical -wal stat');
    assert.equal(r2.days[0].cacheRead, 20_000);

    // 4. Mid-read WAL commit -> MUST preserve consistent MVCC snapshot read (not discard!) AND re-read on next scan!
    writeShm(1, 25, 250, 350);
    mutateMidRead = true;
    const r3 = await history.read();
    assert.equal(seq, 3);
    assert.equal(r3.unread, 1);
    assert.equal(r3.days[0].cacheRead, 9000, 'mid-read MVCC snapshot must be retained instead of reverting to stale cache');
    const r4 = await history.read();
    assert.equal(seq, 4, 'invalidated key from mid-read change must re-read on next scan');
    assert.equal(r4.days[0].cacheRead, 40_000);

    // 5. collectStudioOverview forwards force & activeId into collectUsageStatsAsync
    let capturedUsagePayload = null;
    const cid = '11111111-2222-4333-8444-555555555555';
    await collectStudioOverview(
      { cascadeId: cid, force: true },
      {
        authorizedDirs: [],
        collectUsageStatsAsync: async (payload) => {
          capturedUsagePayload = payload;
          return { ok: true, days: [] };
        },
        loadQuotaState: () => null,
        getOpusGateStatus: () => ({ pluginInstalled: false, proposal: null }),
        getAutoCompactStatus: () => ({ pluginInstalled: false, request: null }),
        getAnchorsStatus: () => ({ pluginInstalled: false }),
      }
    );
    assert.deepEqual(capturedUsagePayload, { force: true, activeId: cid });

    // 6. renderOverviewPanel renders manual refresh button without inline styles & invokes onRefresh
    const dom = new JSDOM('<!doctype html><html><body><div id="ov"></div></body></html>', { url: 'http://localhost/' });
    const prevDoc = globalThis.document;
    globalThis.document = dom.window.document;
    try {
      const ovEl = dom.window.document.getElementById('ov');
      let refreshClicks = 0;
      renderOverviewPanel(ovEl, {
        overview: {
          todayUsage: { date: '2026-12-09', requests: 10, totalTokens: 161_700_000, uncached: 5_000_000, cacheRead: 156_000_000, output: 700_000 },
          usageDays: [
            { date: '2026-12-08', requests: 100, totalTokens: 1_311_000_000, uncached: 61_000_000, cacheRead: 1_242_000_000, output: 8_000_000 },
            { date: '2026-12-09', requests: 10, totalTokens: 161_700_000, uncached: 5_000_000, cacheRead: 156_000_000, output: 700_000 },
          ],
          projects: [],
        },
        usageRange: 'day',
        onChangeUsageRange: () => {},
        onRefresh: () => { refreshClicks += 1; },
      });
      assert.match(ovEl.textContent, /161\.7M tok/);
      const refreshBtn = ovEl.querySelector('button[aria-label="刷新用量与配额"]');
      assert.ok(refreshBtn, 'usage card must render manual refresh button');
      assert.equal(refreshBtn.getAttribute('data-spinning'), 'false');
      assert.ok(refreshBtn.querySelector('.rc-ov-refresh-ico svg'), 'refresh button must render crisp SVG icon');
      refreshBtn.click();
      assert.equal(refreshClicks, 1);
      assert.equal(refreshBtn.getAttribute('data-spinning'), 'true', 'clicking refresh must start spin animation immediately');
    } finally {
      dom.window.close();
      globalThis.document = prevDoc;
    }

    // 7. Static wiring check: mobile overview tab, resume, summaries delta & engine switch all trigger overview refresh
    const appSrc = fs.readFileSync(path.resolve('remote/pwa/src/app.mjs'), 'utf8');
    const tapSrc = fs.readFileSync(path.resolve('remote/pwa/src/tap-session.mjs'), 'utf8');
    assert.match(appSrc, /tab === 'overview'[\s\S]{0,120}refreshStudioOverview/);
    assert.match(appSrc, /onSwitchToAgy:\s*\(\)\s*=>\s*tapSession\.refreshStudioOverview/);
    assert.match(tapSrc, /function isOverviewVisible\(/);
    assert.match(tapSrc, /function handleNativeResume\(/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AGY Artifact Proceed card, native artifactComments send, and Proceeded-with protobuf decoding (zero binary garbage)', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const diskMod = await import('../core/daemon/remote/disk-fallback.mjs');
  const tapHelpers = await import('../user/src/modules/remote-tap-helpers.mjs');
  const { createTapWriteActions } = await import('../user/src/modules/remote-tap-actions.mjs');
  const { validateAndBuildWriteSpec } = await import('../remote/gateway/ws-rpc-specs.mjs');
  const { renderDetailTimeline } = await import('../remote/pwa/src/timeline-view.mjs');
  const { createConvoActionHandlers } = await import('../remote/pwa/src/convo-actions.mjs');

  const cid = '22222222-3333-4444-8555-666666666666';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-artifact-proceed-'));
  try {
    const convDir = path.join(tmpDir, 'conversations');
    const brainConvoDir = path.join(tmpDir, 'brain', cid);
    fs.mkdirSync(convDir, { recursive: true });
    fs.mkdirSync(brainConvoDir, { recursive: true });

    const artPath = path.join(brainConvoDir, 'chest_gem_ui_design.md');
    fs.writeFileSync(artPath, '# Chest Gem UI Design\n', 'utf8');
    fs.writeFileSync(
      `${artPath}.metadata.json`,
      JSON.stringify({
        summary: '金宝箱开箱页与宝石合成页视觉重设计方案，请确认后再落地。',
        requestFeedback: true,
        userFacing: true,
      }),
      'utf8'
    );

    const dbPath = path.join(convDir, `${cid}.db`);
    const db = new DatabaseSync(dbPath);
    db.exec(
      'CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, status INTEGER NOT NULL DEFAULT 0, metadata BLOB, error_details BLOB, step_payload BLOB)'
    );

    // Step 0: normal USER_INPUT via m19.f3 (TextOrScopeItem) + binary config in m19.f12 (must NOT leak!)
    const fakeBinaryConfig = Buffer.concat([encodeLen(1, Buffer.from([0x08, 0x80, 0x0b, 0x6a, 0x06, 0xff, 0xfe, ...Buffer.from('agy-customizations')]))]);
    const step0Pay = encodeLen(
      19,
      Buffer.concat([
        encodeLen(3, encodeLen(1, '先画设计图给我确认')),
        encodeLen(12, fakeBinaryConfig),
      ])
    );
    // Step 1: write_file TOOL_CALL with ArtifactMetadata.RequestFeedback = true
    const wfArgs = JSON.stringify({
      Path: artPath,
      ArtifactMetadata: { RequestFeedback: true, UserFacing: true, Summary: '金宝箱视觉设计方案' },
    });
    const step1Meta = encodeLen(4, Buffer.concat([encodeLen(1, 'call_wf_1'), encodeLen(2, 'write_file'), encodeLen(3, wfArgs)]));
    // Step 2: PLANNER_RESPONSE
    const step2Pay = encodeLen(20, encodeLen(1, '设计图已产出，请确认执行。'));

    const ins = db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)');
    ins.run(0, 14, 3, null, step0Pay);
    ins.run(1, 132, 3, step1Meta, null);
    ins.run(2, 15, 3, null, step2Pay);
    db.close();

    // 1. Before clicking Proceed: snap.pendingArtifacts surfaces the artifact with requestFeedback: true, and step 0 decodes m19.f3 cleanly
    const snapBefore = diskMod.readConversationSnapshotFromDisk(cid, { antigravityDir: tmpDir, limit: 30 });
    assert.equal(snapBefore.steps[0].text, '先画设计图给我确认');
    assert.equal(Array.isArray(snapBefore.pendingArtifacts), true);
    assert.equal(snapBefore.pendingArtifacts.length, 1);
    assert.equal(snapBefore.pendingArtifacts[0].fileName, 'chest_gem_ui_design.md');
    assert.equal(snapBefore.pendingArtifacts[0].title, 'Chest Gem Ui Design');
    assert.equal(snapBefore.pendingArtifacts[0].requestFeedback, true);
    assert.match(snapBefore.pendingArtifacts[0].summary, /金宝箱开箱页/);
    assert.match(snapBefore.pendingArtifacts[0].uri, /^file:\/\//i);

    // 2. After clicking Proceed: step 3 is USER_INPUT with empty userResponse, binary m19.f12, and m19.f7 artifactComments
    const artUri = snapBefore.pendingArtifacts[0].uri;
    const step3Pay = encodeLen(
      19,
      Buffer.concat([
        encodeLen(7, Buffer.concat([encodeLen(1, artUri), encodeFieldVarint(7, 1)])),
        encodeLen(12, fakeBinaryConfig),
        encodeLen(13, fakeBinaryConfig),
      ])
    );
    const db2 = new DatabaseSync(dbPath);
    db2.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)').run(3, 14, 3, null, step3Pay);
    db2.close();

    const snapAfter = diskMod.readConversationSnapshotFromDisk(cid, { antigravityDir: tmpDir, limit: 30 });
    const proceedStep = snapAfter.steps.find((s) => s.idx === 3);
    assert.ok(proceedStep);
    assert.equal(proceedStep.text, '', 'Proceed step must NOT leak binary m19.f12 config into step.text');
    assert.equal(Array.isArray(proceedStep.artifactFeedback), true);
    assert.equal(proceedStep.artifactFeedback[0].fileName, 'chest_gem_ui_design.md');
    assert.equal(proceedStep.artifactFeedback[0].approved, true);
    assert.equal(snapAfter.pendingArtifacts, undefined, 'pendingArtifacts clears once user proceeded');

    // 3. Live tap extractStepRecord also decodes val.artifactComments cleanly
    const tapRec = tapHelpers.extractStepRecord(
      {
        type: 14,
        status: 3,
        step: {
          case: 'userInput',
          value: {
            items: [],
            artifactComments: [{ artifactUri: artUri, approvalStatus: 1, comment: '' }],
          },
        },
      },
      3
    );
    assert.equal(tapRec.text, '');
    assert.equal(tapRec.artifactFeedback?.[0]?.title, 'Chest Gem Ui Design');
    assert.equal(tapRec.artifactFeedback?.[0]?.approved, true);

    // 4. Gateway ws-rpc-specs & remote-tap-actions accept approvedArtifactUri with empty text and send native artifactComments
    const spec = validateAndBuildWriteSpec('convo.send', {
      cascadeId: cid,
      text: '',
      approvedArtifactUri: artUri,
      idempotencyKey: 'proc-12345678',
      turboWriteConfirmed: true,
    });
    assert.equal(spec.ok, true);
    assert.equal(spec.rpcParams.approvedArtifactUri, artUri);
    const badSpec = validateAndBuildWriteSpec('convo.send', {
      cascadeId: cid,
      text: '',
      approvedArtifactUri: 'https://evil.example/x.md',
      idempotencyKey: 'proc-bad12345',
    });
    assert.equal(badSpec.ok, false);
    assert.equal(badSpec.error, 'invalid_artifact_uri');

    const sentPayloads = [];
    const actions = createTapWriteActions({
      uuidRe: /^[0-9a-f-]{36}$/i,
      maxMediaItems: 4,
      maxMediaB64Item: 100000,
      rt: { state: { disposed: false }, hooks: {} },
      rtState: { disposed: false },
      streams: new Map(),
      safeCall: (fn) => fn(),
      locateHandles: () => ({
        store: { getState: () => ({ trajectorySummaries: { summaries: {} } }) },
        lsClient: {
          sendUserCascadeMessage: async (req) => {
            sentPayloads.push(req);
            return {};
          },
        },
        prefStore: null,
        actionsCtx: null,
      }),
      readPresetInfo: () => ({ globalPreset: 1 }),
      isConversationActiveInDom: () => false,
      discoverSlashCommandItems: () => [],
      flushSummaries: () => {},
      readDesktopProjectOrder: () => [],
      persistDesktopProjectOrder: () => {},
      createProjectViaDaemon: async () => ({ ok: false }),
      getSummaryMeta: () => null,
    });
    const sendRes = await actions.sendMessage({ cascadeId: cid, text: '', approvedArtifactUri: artUri });
    assert.equal(sendRes.ok, true);
    assert.equal(sentPayloads.length, 1);
    assert.deepEqual(sentPayloads[0].items, []);
    assert.deepEqual(sentPayloads[0].artifactComments, [
      { artifactUri: artUri, scope: { case: 'fullFile', value: {} }, approvalStatus: 1, comment: '' },
    ]);

    // 5. PWA Timeline UI renders Artifact card + 确认执行 button before proceed, and clean 已确认执行 pill after proceed
    const dom = new JSDOM('<!doctype html><html><body><div id="tl"></div><span id="title"></span><span id="sub"></span><span id="badge"></span><div id="ro"></div><span id="rotxt"></span></body></html>');
    const prevDoc = globalThis.document;
    globalThis.document = dom.window.document;
    try {
      const refs = {
        timeline: dom.window.document.getElementById('tl'),
        detailTitle: dom.window.document.getElementById('title'),
        detailSub: dom.window.document.getElementById('sub'),
        detailStatusBadge: dom.window.document.getElementById('badge'),
        readonlyBanner: dom.window.document.getElementById('ro'),
        readonlyBannerText: dom.window.document.getElementById('rotxt'),
      };
      const opened = [];
      const proceeded = [];
      const wsSent = [];
      const state = {
        selectedId: cid,
        activeEngine: 'agy',
        wsStatus: 'connected',
        hostAttached: true,
        globalPreset: 3,
        turboWriteConfirmed: true,
        identity: { role: 'steer' },
        conversations: [{ id: cid, title: '神魔-新中控', status: 'IDLE', waitingSteps: [] }],
        snapshots: new Map([[cid, snapBefore]]),
        streams: new Map(),
      };
      const handlers = createConvoActionHandlers({
        state,
        getWsClient: () => ({
          sendMessage: async (id, txt, opts) => {
            wsSent.push({ id, txt, opts });
            return { ok: true };
          },
        }),
        canSteer: () => true,
        createIdempotencyKey: () => 'proc-ui-1234',
        setActionNotice: (msg) => { state.actionNotice = msg; },
        syncComposerControls: () => {},
        renderDetailTimeline: () => {},
        fetchAndRenderSnapshot: () => {},
        refreshAllData: () => {},
      });

      renderDetailTimeline({
        state,
        refs,
        onSelectConversation: () => {},
        onOpenArtifact: (c, f) => opened.push({ c, f }),
        onProceedArtifact: async (c, art) => {
          proceeded.push(art.uri);
          await handlers.handleProceedArtifact(c, art);
        },
      });
      const artCard = refs.timeline.querySelector('.rc-artifact-card');
      assert.ok(artCard, 'Artifact card must render when pendingArtifacts is present');
      assert.match(artCard.textContent, /Chest Gem Ui Design/);
      assert.match(artCard.textContent, /金宝箱开箱页/);
      artCard.querySelector('.rc-artifact-card-body').click();
      assert.deepEqual(opened, [{ c: cid, f: 'chest_gem_ui_design.md' }]);

      const procBtn = artCard.querySelector('.rc-artifact-proceed-btn');
      assert.ok(procBtn, '确认执行 button must render when requestFeedback is true & turn idle');
      assert.equal(procBtn.disabled, false);
      procBtn.click();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(proceeded.length, 1);
      assert.equal(wsSent.length, 1);
      assert.equal(wsSent[0].txt, '');
      assert.equal(wsSent[0].opts.approvedArtifactUri, artUri);
      assert.equal(wsSent[0].opts.turboWriteConfirmed, true);

      // Render snapAfter -> shows clean 已确认执行 pill without binary garbage & without pending Proceed card
      state.snapshots.set(cid, snapAfter);
      renderDetailTimeline({
        state,
        refs,
        onSelectConversation: () => {},
        onOpenArtifact: (c, f) => opened.push({ c, f }),
      });
      assert.equal(refs.timeline.querySelector('.rc-artifact-card'), null);
      const procStepEl = refs.timeline.querySelector('.rc-step[data-proceed="true"]');
      assert.ok(procStepEl, 'Proceeded step must render as compact data-proceed user bubble');
      assert.match(procStepEl.textContent, /已确认执行/);
      assert.match(procStepEl.textContent, /Chest Gem Ui Design/);
      assert.equal(procStepEl.textContent.includes('agy-customizations'), false);
    } finally {
      dom.window.close();
      globalThis.document = prevDoc;
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
