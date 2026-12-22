import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { resolveStaticFile } from '../../remote/gateway/transport.mjs';
import crypto from 'node:crypto';
import { createWsServer } from '../../remote/gateway/ws-server.mjs';
import { waitFor } from '../helpers/wait.mjs';
import http from 'node:http';
import { query, queryAll } from '../helpers/dom.mjs';
import { makeTempDir } from '../helpers/tmp.mjs';
import { createAuditLogger } from '../../remote/gateway/audit.mjs';
import { makeMaskedClientFrame as frame, rawWsUpgrade, readServerFrames, sendWsJson } from '../helpers/ws-frames.mjs';
import { equal, deepEqual, match, ok as check } from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import * as studioBridgeMod from '../../core/daemon/remote/studio-bridge.mjs';
import * as mobileEnhMod from '../../remote/pwa/src/mobile-enhancements.mjs';
import * as timelineMod from '../../remote/pwa/src/timeline-view.mjs';
import * as buildMod from '../../studio/build.mjs';
import * as wsClientMod from '../../remote/pwa/src/ws-client.mjs';
import * as composerBarMod from '../../remote/pwa/src/composer-bar.mjs';

const REPO = path.resolve(import.meta.dirname, '../..');

const PWA_DIR = path.join(REPO, 'remote', 'pwa');

const configMod = await import('../../remote/gateway/config.mjs');

const serverMod = await import('../../remote/gateway/server.mjs');

const lockMod = await import('../../core/daemon/remote/cascade-lock.mjs');

function writeInterruptedConvDb(convDir, cid, { lastIdx = 4, stepType = 15, status = 8 } = {}) {
  fs.mkdirSync(convDir, { recursive: true }); const dbPath = path.join(convDir, `${cid}.db`); const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, error_details BLOB, metadata BLOB, step_payload BLOB);');
  const stmt = db.prepare('INSERT INTO steps (idx, step_type, status, error_details, metadata, step_payload) VALUES (?, ?, ?, ?, ?, ?);');
  stmt.run(0, 14, 3, Buffer.alloc(0), Buffer.alloc(0), Buffer.alloc(0)); stmt.run(lastIdx, stepType, status, Buffer.alloc(0), Buffer.alloc(0), Buffer.alloc(0)); db.close();
}

async function signHello(privateKey, { nonce, deviceId, lastSeq = 0, lastEpoch = '' }) {
  const payload = `maga-remote/1:hello:${nonce}:${deviceId}:${lastSeq ?? 0}:${lastEpoch || ''}`;
  const sigBuf = await crypto.webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, new TextEncoder().encode(payload));
  return Buffer.from(sigBuf).toString('base64url');
}

function collectCssFilesRecursive(dir) {
  const out = []; if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) { const abs = path.join(dir, ent.name); if (ent.isDirectory()) out.push(...collectCssFilesRecursive(abs)); else if (ent.isFile() && ent.name.endsWith('.css')) out.push(abs); }
  return out;
}

function readAllPwaCss() { return collectCssFilesRecursive(path.join(PWA_DIR, 'src')).sort().map((p) => fs.readFileSync(p, 'utf8')).join('\n'); }

const makeMaskedClientFrame = (opcode, data) => frame(data, opcode);

test('Gateway model selection, image attachments, slash encoding and overview metrics', async () => {
  lockMod.resetCascadeWriteLocksForTest(); const tmpRoot = makeTempDir('maga-rem-footerv2-'); const remoteDir = path.join(tmpRoot, 'remote');
  const stateDir = path.join(tmpRoot, 'state'); const convDir = path.join(tmpRoot, 'conversations'); const sockPath = configMod.resolveSockPath(tmpRoot);
  const bootToken = 'footer-v2-boot-token-0123456789abc'; const bridgeMod = await import('../../core/daemon/remote-bridge.mjs');
  const { attachedTargets } = await import('../../core/daemon/env.mjs'); const { createRemoteTapModule } = await import('../../desktop/modules/remote-tap.mjs');
  const prevTargets = Array.from(attachedTargets.entries()); const openSockets = []; let gw = null;
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'https://127.0.0.1:60000/c/11111111-1111-4111-8111-111111111111' });
  const keys = ['window', 'document']; const prevGlobals = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])); let tap = null;
  try {
    const cid = '11111111-1111-4111-8111-111111111111'; writeInterruptedConvDb(convDir, cid, { lastIdx: 2, stepType: 15, status: 3 });
    const ovWithMetrics = await studioBridgeMod.collectStudioOverview({ cascadeId: cid }, {
      authorizedDirs: [], nativeProjectsDir: path.join(tmpRoot, 'no-projects'), convWtDir: path.join(tmpRoot, 'no-wt'),
      quotaOpts: { quotaStateFile: path.join(stateDir, 'quota-state.json') },
      opusOpts: { proposalsDir: path.join(stateDir, 'opus'), quotaStateFile: path.join(stateDir, 'quota-state.json') }, compactOpts: { requestsDir: path.join(stateDir, 'compact') },
      listRepoWorktreesAsync: async () => ({ ok: true, worktrees: [] }), collectUsageStatsAsync: async () => ({ ok: true, days: [] }),
      parseConversationMetrics: (targetCid) => ({
        cascadeId: targetCid, hasData: true,
        metrics: {
          ctxPct: 64, ctxRatioStr: '164k / 256k', ctx: 164000, ctxLimit: 256000, ctxLimitStr: '256k', ctxClass: 'ag-ctx-ok', displayTps: 92.4, useStream: true, ttft: 1.3,
          totDur: 2.9, outTok: 268, lastCacheRate: 91.2, sessionCacheRate: 87.5
        },
        stats: { turns: 4, calls: 9 }
      })
    });
    equal(ovWithMetrics.activeCascade.metrics.ctxPct, 64); equal(ovWithMetrics.activeCascade.metrics.ctxRatioStr, '164k / 256k'); equal(ovWithMetrics.activeCascade.metrics.turns, 4);
    globalThis.window = dom.window; globalThis.document = dom.window.document;
    let modelSelectionState = { default: { model: 101 }, byConversation: {}, orchestratorByConversation: {} }; const dispatched = []; const sentMessages = [];
    const mockStore = {
      subscribe: () => () => {},
      dispatch: (act) => {
        dispatched.push(act);
        if (act?.type === 'modelSelection/modelPicked') {
          const targetCid = act.payload?.cascadeId || act.payload?.conversationId || '';
          const entry = { model: act.payload.model, ...(act.payload.customLabel ? { customLabel: act.payload.customLabel } : {}) };
          if (targetCid) { modelSelectionState = { ...modelSelectionState, byConversation: { ...modelSelectionState.byConversation, [targetCid]: entry } }; }
          else { modelSelectionState = { ...modelSelectionState, default: entry }; }
        }
      },
      getState: () => ({
        userStatus: {
          permissionSettings: { globalPreset: 2 },
          cascadeModelConfigData: { clientModelConfigs: [
            { label: 'Gemini 4 Carbon (High)', modelId: 'gemini-4-carbon', modelOrAlias: { choice: { value: 101 } } },
            { label: 'Gemini 4 Carbon (Medium)', modelId: 'gemini-4-carbon', modelOrAlias: { choice: { value: 102 } } },
            { label: 'Claude Opus 5.5 (High)', modelId: 'claude-opus-5-5', modelOrAlias: { choice: { value: 201 } } },
            { label: 'Disabled Model (High)', modelId: 'disabled-m', disabled: true, modelOrAlias: { choice: { value: 999 } } }
          ] }
        },
        modelSelection: modelSelectionState, trajectorySummaries: { summaries: { [cid]: { summary: 'Footer V2 Chat', status: 1, waitingSteps: [] } } }
      })
    };
    const mockLsClient = {
      sendUserCascadeMessage: async (arg) => sentMessages.push(arg), handleCascadeUserInteraction: async () => {}, cancelCascadeInvocation: async () => {},
      createAgentStateProviderForConvo: () => ({ getState: () => null, onDidChange: () => ({ dispose: () => {} }), dispose: () => {} }),
      getCascadeTrajectory: async () => ({ trajectory: { steps: [] } })
    };
    dom.window.document.getElementById('root').__reactContainer$fv2 = { memoizedProps: { store: mockStore, lsClient: mockLsClient }, child: null, sibling: null };
    tap = createRemoteTapModule({ state: { disposed: false } }); const caps = dom.window.__agRemoteTap.getCapabilities().capabilities; equal(caps.modelSelect, true);
    equal(caps.imageAttachments, true); attachedTargets.clear();
    attachedTargets.set('fv2-host', {
      id: 'fv2-host', type: 'page', hostConfirmed: true, trustedContextId: 1, ws: { readyState: 1 },
      async send(method, params) { if (method === 'Runtime.evaluate') { const val = await dom.window.eval(String(params.expression || 'null')); return { result: { result: { value: val } } }; } return {}; }
    });
    await bridgeMod.initRemoteBridge({
      env: {
        ANTI_CLAUDE_STATE_DIR: stateDir, ANTI_CLAUDE_BRAIN_DIR: path.join(tmpRoot, 'brain'), ANTI_CLAUDE_NATIVE_PROJECTS_DIR: path.join(tmpRoot, 'projects'),
        MAGA_REMOTE_STATE_DIR: remoteDir, MAGA_REMOTE_SOCK_PATH: sockPath, MAGA_REMOTE_UDS_TOKEN: bootToken, MAGA_REMOTE_CONV_DIR: convDir
      },
      gatewayScript: path.join(tmpRoot, 'missing-gw.mjs')
    });
    gw = await serverMod.createGatewayServer({ remoteDir, sockPath, port: 0, writePid: false, udsWriteToken: bootToken });
    const enrollAndConnect = async (role, name) => {
      configMod.writePairing({ code: `FV2_${name}`, expiresAt: Date.now() + 60_000, role, gatewayFingerprint: gw.gatewayFingerprint }, { remoteDir });
      const kp = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
      const publicKeyJwk = await crypto.webcrypto.subtle.exportKey('jwk', kp.publicKey);
      const pr = await (await fetch(
        `http://127.0.0.1:${gw.port}/api/pair/complete`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: `FV2_${name}`, deviceName: name, publicKeyJwk, turboAcknowledged: true }) }
      )).json();
      const ch = await (await fetch(`http://127.0.0.1:${gw.port}/api/auth/challenge`)).json();
      const sig = await signHello(kp.privateKey, { nonce: ch.nonce, deviceId: pr.deviceId, lastSeq: 0, lastEpoch: '' }); const ws = await rawWsUpgrade(gw.port);
      openSockets.push(ws.socket); const reader = readServerFrames(ws.socket, ws.head);
      ws.socket.write(makeMaskedClientFrame(0x1, Buffer.from(JSON.stringify({ type: 'hello', protocol: 'maga-remote/1', deviceId: pr.deviceId, nonce: ch.nonce, signature: sig, lastSeq: 0, lastEpoch: '' }))));
      const welcome = JSON.parse((await reader.nextFrame()).payload.toString('utf8')); equal(welcome.type, 'welcome'); return { ws, reader };
    };
    const callRpc = async (c, reqId, method, params) => {
      c.ws.socket.write(makeMaskedClientFrame(0x1, Buffer.from(JSON.stringify({ type: 'req', reqId, method, params }))));
      return JSON.parse((await c.reader.nextFrame()).payload.toString('utf8'));
    };
    const cObs = await enrollAndConnect('observe', 'ObsFV2'); const cSteer = await enrollAndConnect('steer', 'SteerFV2'); const rawUnauth = await rawWsUpgrade(gw.port);
    rawUnauth.socket.on('error', () => {}); openSockets.push(rawUnauth.socket); const unauthReader = readServerFrames(rawUnauth.socket, rawUnauth.head);
    rawUnauth.socket.write(makeMaskedClientFrame(0x1, Buffer.alloc(40 * 1024, 0x41))); const closeFrame = await unauthReader.nextFrame(); equal(closeFrame.opcode, 0x8);
    const mObs = await callRpc(cObs, 'm-1', 'models.list', { cascadeId: cid }); equal(mObs.ok, true); equal(mObs.result.selected.value, 101);
    equal(mObs.result.families.some((f) => /Disabled Model/.test(f.baseName)), false);
    const mSelObs = await callRpc(cObs, 'm-2', 'models.select', { cascadeId: cid, model: 102, idempotencyKey: 'k-obs-mod-1' }); equal(mSelObs.ok, false);
    equal(mSelObs.error, 'forbidden_role_observe'); const mSelOk = await callRpc(cSteer, 'm-3', 'models.select', { cascadeId: cid, model: 102, idempotencyKey: 'k-st-mod-1' });
    equal(mSelOk.ok, true); equal(mSelOk.result.selected.value, 102); equal(dispatched.some((a) => a.type === 'modelSelection/modelPicked' && a.payload?.model === 102), true);
    const mListAfter = await callRpc(cSteer, 'm-4', 'models.list', { cascadeId: cid }); equal(mListAfter.result.selected.value, 102);
    const mSelMissing = await callRpc(cSteer, 'm-5', 'models.select', { cascadeId: cid, model: 999999, idempotencyKey: 'k-st-mod-bad' }); equal(mSelMissing.ok, false);
    equal(mSelMissing.error, 'model_not_found'); const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const imgSendRes = await callRpc(cSteer, 'img-1', 'convo.send', { cascadeId: cid, text: '', media: [{ name: 'shot.png', mimeType: 'image/png', dataBase64: pngB64 }], idempotencyKey: 'k-st-img-1' });
    equal(imgSendRes.ok, true); equal(sentMessages.length, 1); equal(sentMessages[0].items.length, 0);
    equal(sentMessages[0].media.length, 1); equal(sentMessages[0].media[0].$typeName, 'exa.codeium_common_pb.Media'); equal(sentMessages[0].media[0].payload.case, 'inlineData');
    check(sentMessages[0].media[0].payload.value instanceof Uint8Array); check(sentMessages[0].media[0].payload.value.length > 0);
    const badMimeRes = await callRpc(cSteer, 'img-2', 'convo.send', { cascadeId: cid, text: 'bad svg', media: [{ name: 'bad.svg', mimeType: 'image/svg+xml', dataBase64: pngB64 }], idempotencyKey: 'k-st-img-badmime' });
    equal(badMimeRes.ok, false); equal(badMimeRes.error, 'unsupported_media_mime');
    const bigImgRes = await callRpc(cSteer, 'img-3', 'convo.send', { cascadeId: cid, text: 'too big', media: [{ name: 'big.png', mimeType: 'image/png', dataBase64: 'A'.repeat(625_000) }], idempotencyKey: 'k-st-img-big' });
    equal(bigImgRes.ok, false); equal(bigImgRes.error, 'invalid_media_data'); const slashInputBox = dom.window.document.createElement('div');
    slashInputBox.id = 'antigravity.agentSidePanelInputBox'; const compactInfo = { $typeName: 'exa.codeium_common_pb.SlashCommandInfo', name: 'compact', type: 1 };
    const planInfo = { $typeName: 'exa.codeium_common_pb.SlashCommandInfo', name: 'plan', type: 2 };
    slashInputBox.__reactFiber$slash = { memoizedProps: { handleSubmit: () => {}, slashCommandItems: [{ title: 'compact', info: compactInfo }, { title: 'plan', info: planInfo }] }, return: null };
    dom.window.document.body.appendChild(slashInputBox);
    const slashCompactRes = await callRpc(cSteer, 'sl-1', 'convo.send', { cascadeId: cid, text: '/compact', idempotencyKey: 'k-sl-compact-1' }); equal(slashCompactRes.ok, true);
    equal(slashCompactRes.result.slashCommand, 'compact'); const compactSent = sentMessages.at(-1); equal(compactSent.items.length, 2);
    equal(compactSent.items[0].chunk.case, 'item'); equal(compactSent.items[0].chunk.value.scopeItem.case, 'slashCommand');
    deepEqual(compactSent.items[0].chunk.value.scopeItem.value.info, compactInfo); equal(compactSent.items[1].chunk.case, 'text'); equal(compactSent.items[1].chunk.value, ' ');
    slashInputBox.remove(); const slashPlanRes = await callRpc(cSteer, 'sl-2', 'convo.send', { cascadeId: cid, text: '/plan 设计方案', idempotencyKey: 'k-sl-plan-1' });
    equal(slashPlanRes.ok, true); equal(slashPlanRes.result.slashCommand, 'plan'); const planSent = sentMessages.at(-1);
    equal(planSent.items[0].chunk.value.scopeItem.value.info.name, 'plan'); equal(planSent.items[1].chunk.value, ' 设计方案');
    const pathSendRes = await callRpc(cSteer, 'sl-3', 'convo.send', { cascadeId: cid, text: '/Users/demo/app.mjs', idempotencyKey: 'k-sl-path-1' }); equal(pathSendRes.ok, true);
    equal(pathSendRes.result.slashCommand, undefined); deepEqual(sentMessages.at(-1).items, [{ chunk: { case: 'text', value: '/Users/demo/app.mjs' } }]);
  } finally {
    for (const s of openSockets) { try { s.destroy(); } catch {} } await gw?.close().catch(() => {}); tap?.dispose();
    dom.window.close(); for (const [k, desc] of prevGlobals.entries()) { if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k]; }
    attachedTargets.clear(); for (const [k, v] of prevTargets) attachedTargets.set(k, v); await bridgeMod.shutdownRemoteBridge().catch(() => {});
    lockMod.resetCascadeWriteLocksForTest(); fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Mobile bundle, theme switch, overview, timeline errors and sidebar', async () => {
  const tmpRoot = makeTempDir('maga-rem-workbench-'); const distOut = path.join(tmpRoot, 'dist'); const { buildRemotePwa } = await import('../../studio/build.mjs');
  const { JSDOM } = await import('jsdom'); const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url: 'http://127.0.0.1/' });
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document'); const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true, writable: true });
  try {
    await buildRemotePwa({ outDir: distOut }); const bundledCss = fs.readFileSync(path.join(distOut, 'styles.css'), 'utf8');
    equal(/\[data-layout-mode=["']?desktop["']?\]|\.rc-pane-resizer|--rc-(sidebar|overview)-w/.test(bundledCss), false);
    check(bundledCss.includes('.rc-inbox-inline') && bundledCss.includes('.rc-ov-kpi'));
    check(bundledCss.includes(':root[data-theme=light]') && bundledCss.includes(':root[data-theme=dark]')); match(bundledCss, /height:\s*var\(--rc-app-h,\s*100%\)/);
    match(bundledCss, /color-scheme:\s*light dark/); const uiHelpersMod = await import('../../remote/pwa/src/ui-helpers.mjs');
    const doc = dom.window.document; mobileEnhMod.applyThemePref('dark');
    equal(doc.documentElement.getAttribute('data-theme'), 'dark'); equal(doc.getElementById('rc-theme-color-live')?.getAttribute('content'), '#0f0e13');
    mobileEnhMod.applyThemePref('light'); equal(doc.documentElement.getAttribute('data-theme'), 'light');
    equal(doc.getElementById('rc-theme-color-live')?.getAttribute('content'), '#ffffff'); mobileEnhMod.applyThemePref('auto');
    equal(doc.documentElement.hasAttribute('data-theme'), false); const overviewMod = await import('../../remote/pwa/src/overview-panel.mjs');
    const ovHost = doc.createElement('div');
    overviewMod.renderOverviewPanel(ovHost, {
      usageRange: '7d', onChangeUsageRange: () => {}, selectedConvo: { id: 'c-ov-1', title: 'Steps Sync', status: 'RUNNING', stepCount: 657 },
      snapshot: { cascadeId: 'c-ov-1', status: 'RUNNING', steps: Array.from({ length: 200 }, (_, i) => ({ idx: i })) },
      overview: {
        todayUsage: { totalTokens: 1000, requests: 2, cacheRead: 700, uncached: 200, output: 100 },
        usageDays: [
          { date: '2026-11-26', totalTokens: 0, requests: 0, cacheRead: 0, uncached: 0, output: 0 },
          { date: '2026-11-27', totalTokens: 400, requests: 1, cacheRead: 250, uncached: 100, output: 50 },
          { date: '2026-11-28', totalTokens: 1000, requests: 2, cacheRead: 700, uncached: 200, output: 100 }
        ],
        projects: [{ id: 'p-1', name: 'MAGA', shortPath: '~/Developer/MAGA', isGitRepo: true, worktrees: [{ branch: 'main', isMain: true }] }], worktreeByCid: {}
      }
    });
    equal(queryAll(ovHost, '.rc-ov-legend-dot').length, 3); equal(queryAll(ovHost, '.rc-usage-col-track .rc-usage-col-bar').length, 2);
    equal(queryAll(ovHost, '.rc-usage-col-zero').length, 1); check(query(ovHost, '.rc-usage-grid .rc-usage-max-tick')); check(ovHost.textContent.includes('657 步'));
    equal(ovHost.textContent.includes('main (main)'), false); const dayCols = queryAll(ovHost, '.rc-usage-col'); dayCols[1].dispatchEvent(new dom.window.Event('focus'));
    match(query(ovHost, '.rc-ov-kpi')?.textContent || '', /^400 tok$/); query(ovHost, '.rc-usage-chart').dispatchEvent(new dom.window.Event('pointerleave'));
    match(query(ovHost, '.rc-ov-kpi')?.textContent || '', /^1\.4k tok$/); const composerSrc = fs.readFileSync(path.join(PWA_DIR, 'src', 'composer-bar.mjs'), 'utf8');
    equal(composerSrc.includes('回到底部'), false); let kCount = 0; const keyNode = uiHelpersMod.el('div', { onKeydown: () => { kCount += 1; }, onclick: 'alert(1)' });
    equal(keyNode.getAttribute('onkeydown'), null); equal(keyNode.getAttribute('onclick'), null); keyNode.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter' }));
    equal(kCount, 1); const tlHost = doc.createElement('div'); const tlTitle = doc.createElement('h2');
    const tlSub = doc.createElement('div');
    timelineMod.renderDetailTimeline({ state: { selectedId: null, conversations: [], snapshots: new Map(), streams: new Map() }, refs: { timeline: tlHost, detailTitle: tlTitle, detailSub: tlSub } });
    check(query(tlHost, '.rc-empty-card')); equal(queryAll(tlHost, '.rc-empty-shortcuts').length, 0); const groupedCid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeee9';
    timelineMod.renderDetailTimeline({
      state: {
        selectedId: groupedCid, identity: { role: 'observe' }, conversations: [{ id: groupedCid, title: 'Error Group Test', status: 'RUNNING' }],
        snapshots: new Map([[
          groupedCid,
          {
            status: 'RUNNING',
            steps: [
              { idx: 1, type: 'ERROR_MESSAGE', status: 'DONE', text: 'API error (attempt 1): Post "https://example.com": EOF' },
              { idx: 2, type: 'PLANNER_RESPONSE', status: 'ERROR', text: '', toolCalls: [] },
              { idx: 3, type: 'ERROR_MESSAGE', status: 'DONE', text: 'API error (attempt 2): stream reading error: unexpected EOF' },
              { idx: 4, type: 'GENERIC', status: 'DONE', toolCalls: [{ name: 'mcpTool', args: '{}' }] },
              { idx: 5, type: 'GENERIC', status: 'DONE', toolCalls: [{ name: 'exit_plan_mode', args: '{}' }] }, { idx: 6, type: 'USER_INPUT', status: 'DONE', text: 'retry' },
              { idx: 7, type: 'ERROR_MESSAGE', status: 'ERROR', text: '' }
            ]
          }
        ]]),
        streams: new Map()
      },
      refs: { timeline: tlHost, detailTitle: tlTitle, detailSub: tlSub }
    });
    const errGroups = queryAll(tlHost, 'details.rc-error-group'); equal(errGroups.length, 2);
    match(errGroups[0].querySelector('.rc-error-group-sum')?.textContent || '', /×2.*unexpected EOF/);
    const emptyErrSum = errGroups[1].querySelector('.rc-error-group-sum')?.textContent || ''; equal(emptyErrSum.includes('错误 #7'), false); match(emptyErrSum, /详情不可用（#7）/);
    equal(emptyErrSum.includes('瞬时'), false); check(query(tlHost, '.rc-live-status-row')); const actText = query(tlHost, '.rc-activity-summary')?.textContent || '';
    match(actText, /外部工具/); match(actText, /规划/); const sidebarMod = await import('../../remote/pwa/src/sidebar-view.mjs');
    const sbRefs = {
      filterRow: doc.createElement('div'), groupRow: doc.createElement('div'), projFilterRow: doc.createElement('div'), sidebarList: doc.createElement('div'),
      navApprovalsBadge: doc.createElement('span')
    };
    const manyConvos = Array.from({ length: 7 }, (_, i) => ({ id: `bbbbbbbb-bbbb-4bbb-8bbb-00000000000${i}`, title: `Chat ${i}`, status: i === 0 ? 'RUNNING' : 'IDLE', stepCount: 10 + i, projectId: 'p-1' }));
    const sbState = {
      filter: 'all', sidebarGroupBy: 'recent', includeSubagents: false, searchQuery: '', selectedProjectId: '', selectedId: manyConvos[0].id, conversations: manyConvos,
      collapsedProjects: new Set(), expandedProjectGroups: new Set(), studioOverview: { projects: [{ id: 'p-1', name: 'MAGA', isGitRepo: true }], worktreeByCid: {} }
    };
    let toggledProjKey = ''; sidebarMod.renderFilterChipsView({ state: sbState, refs: sbRefs });
    check(query(sbRefs.projFilterRow, 'button.rc-sidebar-proj-select')); sbState.sidebarGroupBy = 'project';
    sidebarMod.renderFilterChipsView({ state: sbState, refs: sbRefs }); equal(sbRefs.projFilterRow.classList.contains('rc-hidden'), true);
    sidebarMod.renderSidebarListView({ state: sbState, refs: sbRefs, onToggleCollapseProject: (k) => { toggledProjKey = k; } });
    equal(queryAll(sbRefs.sidebarList, '.rc-convo-item').length, 5); match(query(sbRefs.sidebarList, '.rc-proj-more-btn')?.textContent || '', /展开其余 2 条会话/);
    match(sbRefs.sidebarList.textContent, /10 步/); query(sbRefs.sidebarList, '.rc-proj-group-head')?.click(); equal(toggledProjKey, 'p-1');
  } finally {
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc); else delete globalThis.document;
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin); else delete globalThis.window; dom.window.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Remote stability & cache busting: versioned PWA assets, no-store headers, app-level ping alive, deltas.health & fresh page-load cursor', async () => {
  const tmpRoot = makeTempDir('maga-rem-stab-'); const remoteDir = path.join(tmpRoot, 'remote'); const distOut = path.join(tmpRoot, 'dist');
  const openSockets = []; let gw = null;
  try {
    const built = await buildMod.buildRemotePwa({ outDir: distOut, allowPrebuilt: false }); equal(built.ok, true);
    const resolved = resolveStaticFile('/wallpapers/wp-01.jpg', distOut); equal(resolved.ok, true); equal(resolved.contentType, 'image/jpeg');
    const resolvedWp11 = resolveStaticFile('/wallpapers/wp-11.jpg', distOut); equal(resolvedWp11.ok, true); equal(resolvedWp11.contentType, 'image/jpeg');
    match(built.buildHash, /^[0-9a-f]{8}$/); const builtHtml = fs.readFileSync(path.join(distOut, 'index.html'), 'utf8');
    const builtSw = fs.readFileSync(path.join(distOut, 'sw.js'), 'utf8'); check(builtHtml.includes(`/styles.css?v=${built.buildHash}`));
    check(builtHtml.includes(`/app.js?v=${built.buildHash}`)); check(builtSw.includes(`maga-remote-shell-${built.buildHash}`));
    check(builtSw.includes("const PRECACHE_PATHS = ['/', '/index.html', '/app.js', '/styles.css', '/manifest.webmanifest'];"));
    const appSrc = fs.readFileSync(path.join(PWA_DIR, 'src', 'app.mjs'), 'utf8'); const ccMatch = appSrc.match(/addEventListener\('controllerchange',[\s\S]{0,400}/); check(ccMatch);
    for (const guardKey of ['state.pairingCode', 'state.pairingBusy', 'state.sendBusy', 'state.draftText', 'state.draftMedia']) { check(ccMatch[0].includes(guardKey), `controllerchange must guard ${guardKey}`); }
    const tapListeners = new Set(); const bridgeHealthParams = [];
    const mockUds = {
      onTap(fn) { tapListeners.add(fn); return () => tapListeners.delete(fn); }, onConnect() { return () => {}; },
      async request(method, params) {
        if (method === 'bridge.health') { bridgeHealthParams.push(params || {}); return { ok: true, hostAttached: true, globalPreset: 2, capabilities: { reduxSummaries: true, sendMessage: true } }; }
        if (method === 'convo.list') { return { source: 'cdp', globalPreset: 2, conversations: [{ id: '11111111-1111-4111-8111-111111111111', title: 'Live' }] }; }
        return { ok: true };
      },
      close() {}
    };
    gw = await serverMod.createGatewayServer({ remoteDir, pwaDistDir: distOut, udsClient: mockUds, port: 0, writePid: false, pingIntervalMs: 100 });
    for (const assetPath of ['/', '/app.js?v=' + built.buildHash, '/styles.css?v=' + built.buildHash, '/sw.js']) {
      const res = await fetch(`http://127.0.0.1:${gw.port}${assetPath}`); equal(res.status, 200);
      equal(res.headers.get('cache-control'), 'no-store, no-cache, must-revalidate', `${assetPath} must prevent CDN/browser cache`); equal(res.headers.get('pragma'), 'no-cache');
    }
    const kp = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const publicKeyJwk = await crypto.webcrypto.subtle.exportKey('jwk', kp.publicKey);
    configMod.writePairing({ code: 'STAB01', expiresAt: Date.now() + 60_000, role: 'steer', gatewayFingerprint: gw.gatewayFingerprint }, { remoteDir });
    const pairRes = await (await fetch(
      `http://127.0.0.1:${gw.port}/api/pair/complete`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: 'STAB01', deviceName: 'StabTest', publicKeyJwk, turboAcknowledged: true }) }
    )).json();
    equal(pairRes.ok, true); check(bridgeHealthParams.some((p) => p?.fresh === true));
    const readAppMsg = async (reader, expectType) => {
      for (let i = 0; i < 16; i += 1) {
        const frm = await reader.nextFrame(); if (frm.opcode !== 0x1) continue; const parsed = JSON.parse(frm.payload.toString('utf8'));
        if (expectType === 'pong') { if (parsed?.type === 'pong') return parsed; continue; }
        if (parsed?.type === 'ping' || parsed?.type === 'pong') continue; if (!expectType || parsed?.type === expectType) return parsed;
      }
      throw new Error(`expected_frame_${expectType || 'app'}`);
    };
    const ch1 = await (await fetch(`http://127.0.0.1:${gw.port}/api/auth/challenge`)).json();
    const sig1 = await signHello(kp.privateKey, { nonce: ch1.nonce, deviceId: pairRes.deviceId, lastSeq: 0, lastEpoch: '' }); const ws1 = await rawWsUpgrade(gw.port);
    openSockets.push(ws1.socket); const r1 = readServerFrames(ws1.socket, ws1.head);
    ws1.socket.write(makeMaskedClientFrame(0x1, Buffer.from(JSON.stringify({ type: 'hello', protocol: 'maga-remote/1', deviceId: pairRes.deviceId, nonce: ch1.nonce, signature: sig1, lastSeq: 0, lastEpoch: '' }))));
    const welcomeMsg = await readAppMsg(r1, 'welcome'); equal(welcomeMsg.type, 'welcome'); equal(welcomeMsg.conversations.length, 1);
    let closedEarly = false; ws1.socket.once('close', () => { closedEarly = true; });
    for (let i = 0; i < 5; i += 1) { await delay(70); ws1.socket.write(makeMaskedClientFrame(0x1, Buffer.from(JSON.stringify({ type: 'ping', ts: Date.now() })))); }
    equal(closedEarly, false); ws1.socket.write(makeMaskedClientFrame(0x1, Buffer.from(JSON.stringify({ type: 'ping', ts: 'bad-ts' }))));
    const coercedPong = await readAppMsg(r1, 'pong'); equal(typeof coercedPong.ts, 'number'); equal(Number.isFinite(coercedPong.ts), true);
    for (const fn of tapListeners) { fn({ kind: 'summaries', ts: Date.now(), data: { source: 'cdp', upserts: [] } }); fn({ kind: 'summaries', ts: Date.now(), data: { source: 'cdp', upserts: [] } }); }
    ws1.socket.destroy(); const ch2 = await (await fetch(`http://127.0.0.1:${gw.port}/api/auth/challenge`)).json();
    const sig2 = await signHello(kp.privateKey, { nonce: ch2.nonce, deviceId: pairRes.deviceId, lastSeq: 1, lastEpoch: gw.epoch }); const ws2 = await rawWsUpgrade(gw.port);
    openSockets.push(ws2.socket); const r2 = readServerFrames(ws2.socket, ws2.head);
    ws2.socket.write(makeMaskedClientFrame(0x1, Buffer.from(JSON.stringify({ type: 'hello', protocol: 'maga-remote/1', deviceId: pairRes.deviceId, nonce: ch2.nonce, signature: sig2, lastSeq: 1, lastEpoch: gw.epoch }))));
    const deltasMsg = await readAppMsg(r2, 'deltas'); equal(deltasMsg.type, 'deltas'); equal(deltasMsg.items.map((x) => x.seq).at(-1), 2);
    equal(deltasMsg.health?.hostAttached, true); ws2.socket.destroy(); const sentHellos = [];
    const sentRequests = []; let challengeFetchCount = 0; let onHealthError = null;
    const origWindow = Object.getOwnPropertyDescriptor(globalThis, 'window'); const origDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
    const origFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch'); const origWs = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
    const origLs = Object.getOwnPropertyDescriptor(globalThis, 'localStorage'); const listeners = new Map(); const docListeners = new Map();
    let activeClient = null;
    try {
      globalThis.localStorage = { getItem: () => JSON.stringify({ lastSeq: 999, lastEpoch: 'stale-epoch-123' }), setItem: () => {} };
      globalThis.window = { location: { protocol: 'https:', host: 'remote.example.com' }, addEventListener: (ev, fn) => listeners.set(ev, fn), removeEventListener: (ev) => listeners.delete(ev) };
      globalThis.document = { visibilityState: 'visible', addEventListener: (ev, fn) => docListeners.set(ev, fn), removeEventListener: (ev) => docListeners.delete(ev) };
      globalThis.fetch = async () => { challengeFetchCount += 1; await delay(25); return { ok: true, json: async () => ({ nonce: `nonce-fresh-${challengeFetchCount}` }) }; };
      class MockWs {
        static OPEN = 1; static CONNECTING = 0; static CLOSING = 2;
        static CLOSED = 3; constructor() { this.readyState = 1; this._handlers = new Map(); setTimeout(() => this._handlers.get('open')?.(), 0); }
        addEventListener(ev, fn) { this._handlers.set(ev, fn); }
        send(raw) {
          const parsed = JSON.parse(raw);
          if (parsed.type === 'hello') {
            sentHellos.push(parsed);
            setTimeout(() => { this._handlers.get('message')?.({ data: JSON.stringify({ type: 'deltas', seq: 1, epoch: 'ep-mock-1', health: { hostAttached: true, globalPreset: 2 }, items: [] }) }); }, 0);
          }
          else if (parsed.type === 'req') { sentRequests.push(parsed); }
        }
        close() { this.readyState = 3; }
      }
      globalThis.WebSocket = MockWs;
      activeClient = wsClientMod.createRemoteWsClient({ deviceId: pairRes.deviceId, privateKey: kp.privateKey }, { onHealth: () => { activeClient?.refreshList(false).catch((err) => { onHealthError = err; }); } });
      listeners.get('focus')?.(); listeners.get('online')?.(); listeners.get('pageshow')?.();
      docListeners.get('visibilitychange')?.(); await waitFor(() => sentRequests.some((r) => r.method === 'convo.list'), { timeout: 3000, label: 'deltas.onHealth convo.list RPC' });
      equal(challengeFetchCount, 1); equal(sentHellos.length, 1); equal(sentHellos[0].lastSeq, 0);
      equal(sentHellos[0].lastEpoch, ''); equal(onHealthError, null); check(sentRequests.some((r) => r.method === 'convo.list'));
    } finally {
      activeClient?.dispose(); const restore = (k, desc) => { if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k]; };
      restore('window', origWindow); restore('document', origDoc); restore('fetch', origFetch);
      restore('WebSocket', origWs); restore('localStorage', origLs);
    }
  } finally { for (const s of openSockets) { try { s.destroy(); } catch {} } await gw?.close().catch(() => {}); fs.rmSync(tmpRoot, { recursive: true, force: true }); }
});

test('Remote Desktop Parity: synced studioPrefs, elemental model capsule/picker filtering & streamlined timeline', async () => {
  const tmpRoot = makeTempDir('maga-rem-parity-'); const studioPrefsFile = path.join(tmpRoot, 'studio-prefs.json');
  fs.writeFileSync(
    studioPrefsFile,
    JSON.stringify({
      customizeModelList: true, hiddenModels: ['Gemini 4 Argon', 'GPT-OSS 120B (Medium)'],
      defaultTierByFamily: { 'Gemini 4 Carbon': 'high', 'Gemini 4 Neon': 'high', 'Gemini 4 Hydrogen': 'xhigh' }, showModelDots: true, hideDefaultEffort: true, showEffortBar: true,
      hideThinkingProse: true
    }),
    'utf8'
  );
  const { JSDOM } = await import('jsdom'); const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  try {
    const prefs = studioBridgeMod.readRemoteStudioPrefs({ studioPrefsFile }); equal(prefs.customizeModelList, true);
    deepEqual(prefs.hiddenModels, ['Gemini 4 Argon', 'GPT-OSS 120B (Medium)']); equal(prefs.defaultTierByFamily['Gemini 4 Hydrogen'], 'xhigh'); equal(prefs.hideDefaultEffort, true);
    equal(prefs.hideThinkingProse, true); Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true });
    const doc = dom.window.document; const refs = { modelPopover: doc.createElement('div'), composerFooter: doc.createElement('div') };
    const catalog = {
      selected: { baseName: 'Orchestrator · Gemini 4 Neon', effort: 'High', displayEffort: 'High', value: 201, isOrchestrator: true, plannerValue: 10, plannerLabel: 'Gemini 4 Neon (High)' },
      families: [
        {
          baseName: 'Gemini 4 Carbon', group: 'primary', isOrchestrator: false,
          variants: [
            { effort: 'High', displayEffort: 'High', label: 'Gemini 4 Carbon (High)', value: 101 },
            { effort: 'Medium', displayEffort: 'Medium', label: 'Gemini 4 Carbon (Medium)', value: 102 }
          ]
        },
        { baseName: 'Gemini 4 Argon', group: 'primary', isOrchestrator: false, variants: [{ effort: 'High', displayEffort: 'High', label: 'Gemini 4 Argon (High)', value: 103 }] },
        {
          baseName: 'Gemini 4 Hydrogen', group: 'primary', isOrchestrator: false,
          variants: [
            { effort: 'High', displayEffort: 'High', label: 'Gemini 4 Hydrogen (High)', value: 104 },
            { effort: 'Extra High', displayEffort: 'Extra High', label: 'Gemini 4 Hydrogen (Extra High)', value: 105 }
          ]
        },
        { baseName: 'GPT-OSS 120B', group: 'other', isOrchestrator: false, variants: [{ effort: 'Medium', displayEffort: 'Medium', label: 'GPT-OSS 120B (Medium)', value: 106 }] },
        {
          baseName: 'Orchestrator · Gemini 4 Neon', group: 'orch', isOrchestrator: true,
          variants: [
            { effort: 'Low', displayEffort: 'Low', label: 'Gemini 4 Neon (Low)', value: 201, plannerValue: 9 },
            { effort: 'High', displayEffort: 'High', label: 'Gemini 4 Neon (High)', value: 201, plannerValue: 10 }
          ]
        }
      ]
    };
    let picked = null; let toggledHidden = false;
    composerBarMod.renderComposerFooterBar(refs, {
      catalog, studioPrefs: prefs, modelPopoverOpen: true, showHiddenModels: false, canWrite: true, online: true, hasSelection: true, onSelectModelOption: (p) => { picked = p; },
      onToggleShowHiddenModels: () => { toggledHidden = true; }
    });
    const capsule = query(refs.composerFooter, '.rc-model-capsule'); check(capsule); equal(capsule.getAttribute('data-is-orch'), '1');
    equal(capsule.style.getPropertyValue('--rc-model-accent'), '#e14d67'); check(query(capsule, '.rc-model-orch-icon'));
    equal(query(capsule, '.rc-model-name-short')?.textContent, '路由'); equal(query(capsule, '.rc-effort-short')?.textContent, 'Neon');
    const famButtons = Array.from(queryAll(refs.modelPopover, '.rc-model-fam-btn')); const famTexts = famButtons.map((b) => query(b, '.rc-model-fam-name')?.textContent);
    equal(famTexts.includes('Gemini 4 Argon'), false); equal(famTexts.includes('GPT-OSS 120B'), false); check(famTexts.includes('Gemini 4 Hydrogen'));
    const revealBtn = query(refs.modelPopover, '.rc-model-hidden-toggle'); check(revealBtn && revealBtn.textContent.includes('(2)')); revealBtn.click();
    equal(toggledHidden, true); const hydroBtn = famButtons.find((b) => query(b, '.rc-model-fam-name')?.textContent === 'Gemini 4 Hydrogen'); check(hydroBtn);
    hydroBtn.click(); equal(picked?.model, 105);
    composerBarMod.renderComposerFooterBar(refs, {
      catalog: { ...catalog, selected: { baseName: 'Gemini 4 Carbon', effort: 'High', displayEffort: 'High', value: 101 } }, studioPrefs: prefs, modelPopoverOpen: false,
      canWrite: true, online: true, hasSelection: true
    });
    const carbonCap = query(refs.composerFooter, '.rc-model-capsule'); equal(carbonCap.style.getPropertyValue('--rc-model-accent'), '#c78c3c');
    check(query(carbonCap, '.rc-model-dot')); equal(query(carbonCap, '.rc-model-effort-tag'), null);
    const toolCallCard = timelineMod.renderStepCard({ idx: 5, type: 'TOOL_CALL', status: 'DONE', text: 'ls -la', toolCalls: [] });
    equal(toolCallCard.getAttribute('data-role'), 'tool'); const cid = '22222222-2222-4222-8222-222222222222';
    const tlRefs = { detailTitle: doc.createElement('div'), detailSub: doc.createElement('div'), timeline: doc.createElement('div') };
    const tlState = {
      selectedId: cid, identity: { role: 'steer' }, hostAttached: true, wsStatus: 'connected', conversations: [{ id: cid, title: 'Parity Chat', status: 'IDLE', waitingSteps: [] }],
      snapshots: new Map([[
        cid,
        {
          cascadeId: cid, status: 'IDLE',
          steps: [
            { idx: 1, type: 'USER_INPUT', status: 'DONE', text: '优化一下远程页面' },
            { idx: 2, type: 'PLANNER_RESPONSE', status: 'DONE', text: '', thinking: 'Hidden reasoning', toolCalls: [] },
            { idx: 3, type: 'GENERIC', status: 'DONE', toolCalls: [{ name: 'viewFile', args: '{"Path":"/a/b.mjs"}' }] },
            { idx: 4, type: 'SYSTEM_MESSAGE', status: 'DONE', text: 'Reminder: work efficiently. In this turn...' },
            { idx: 5, type: 'TOOL_CALL', status: 'DONE', text: 'npm test', toolCalls: [{ name: 'runCommand', args: '{"CommandLine":"npm test"}' }] },
            { idx: 6, type: 'CHECKPOINT', status: 'DONE', text: '' }, { idx: 7, type: 'PLANNER_RESPONSE', status: 'DONE', text: '已经全部优化完成。', thinking: 'Final internal thought' }
          ],
          waitingSteps: []
        }
      ]]),
      streams: new Map(), studioOverview: { studioPrefs: prefs }, modelCatalog: null, snapshotLoading: false, snapshotError: '', approvingHash: ''
    };
    timelineMod.renderDetailTimeline({ state: tlState, refs: tlRefs, onSelectConversation: () => {}, onApprove: () => {} });
    equal(tlRefs.timeline.textContent.includes('Reminder: work efficiently'), false); equal(tlRefs.timeline.textContent.includes('Final internal thought'), false);
    const groups = queryAll(tlRefs.timeline, '.rc-activity-group'); equal(groups.length, 1);
    match(groups[0].querySelector('.rc-activity-summary')?.textContent || '', /已执行 2 项操作 · 读取、命令/); check(query(tlRefs.timeline, '.rc-checkpoint-divider'));
    check(tlRefs.timeline.textContent.includes('已经全部优化完成。'));
    const compactUserWithTime = timelineMod.renderStepCard({ idx: 10, type: 'USER_INPUT', status: 'DONE', text: '直接部署', createdAt: '2026-11-27T03:08:52+08:00' }, { compact: true });
    equal(query(compactUserWithTime, '.rc-step-head'), null); check(query(compactUserWithTime, '.rc-step-foot .rc-step-time'));
    const compactBotWithTime = timelineMod.renderStepCard({ idx: 11, type: 'PLANNER_RESPONSE', status: 'DONE', text: '已完成。', createdAt: '2026-11-27T03:09:10+08:00' }, { compact: true });
    equal(query(compactBotWithTime, '.rc-step-head'), null); check(query(compactBotWithTime, '.rc-step-foot .rc-step-time'));
    const compactUserNoTime = timelineMod.renderStepCard({ idx: 12, type: 'USER_INPUT', status: 'DONE', text: '无时间戳' }, { compact: true });
    equal(query(compactUserNoTime, '.rc-step-foot .rc-step-time'), null); check(query(compactUserNoTime, '.rc-step-foot .rc-step-copy')); const chatCss = readAllPwaCss();
    check(chatCss.includes('--rc-chat-bg:') && chatCss.includes('--rc-assistant-bubble:') && chatCss.includes('--rc-user-bubble:'));
    check(chatCss.includes('align-self: flex-end;') && chatCss.includes('align-self: flex-start;')); tlState.studioOverview = { studioPrefs: { ...prefs, hideThinkingProse: false } };
    timelineMod.renderDetailTimeline({ state: tlState, refs: tlRefs, onSelectConversation: () => {}, onApprove: () => {} });
    equal(tlRefs.timeline.textContent.includes('Final internal thought'), true);
  } finally { dom.window.close(); if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc); else delete globalThis.document; fs.rmSync(tmpRoot, { recursive: true, force: true }); }
});

test('Mobile bundle boot, worktrees, copy, metrics, alerts, native bridge and back gestures', async () => {
  const tmpRoot = makeTempDir('maga-rem-polish2-'); const projDir = path.join(tmpRoot, 'repo'); const nativeProjectsDir = path.join(tmpRoot, 'projects');
  const convWtDir = path.join(tmpRoot, 'conv-wt'); const distOut = path.join(tmpRoot, 'dist'); fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(nativeProjectsDir, { recursive: true }); fs.mkdirSync(convWtDir, { recursive: true }); const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/' }); const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true, writable: true });
  try {
    const liveCid = '33333333-3333-4333-8333-333333333331'; const staleCid = '33333333-3333-4333-8333-333333333332';
    fs.writeFileSync(path.join(nativeProjectsDir, 'proj-maga.json'), JSON.stringify({ id: 'proj-maga', name: 'MAGA', folderUris: [pathToFileURL(projDir).href] }));
    fs.writeFileSync(path.join(convWtDir, `${liveCid}.json`), JSON.stringify({ worktreePath: path.join(tmpRoot, 'MAGA-wt', 'active-wt'), branch: 'feat/old-name', repoRoot: projDir, updatedAt: Date.now() }));
    fs.writeFileSync(path.join(convWtDir, `${staleCid}.json`), JSON.stringify({ worktreePath: path.join(tmpRoot, 'MAGA-wt', 'deleted-wt'), branch: 'feat/deleted-branch', repoRoot: projDir, updatedAt: Date.now() }));
    const ov = await studioBridgeMod.collectStudioOverview({}, {
      authorizedDirs: [projDir], nativeProjectsDir, convWtDir,
      listRepoWorktreesAsync: async () => ({
        ok: true,
        worktrees: [{ realPath: projDir, branch: 'main', isMain: true }, { realPath: path.join(tmpRoot, 'MAGA-wt', 'active-wt'), branch: 'feat/live-branch', isMain: false }]
      }),
      collectUsageStatsAsync: async () => ({ ok: true, days: [] })
    });
    equal(ov.worktreeByCid[liveCid].branch, 'feat/live-branch'); equal(ov.worktreeByCid[staleCid].branch, ''); equal(ov.worktreeByCid[staleCid].projectId, 'proj-maga');
    const mdEl = timelineMod.renderSafeMarkdown('结果如下：*斜体* 与 ~~废弃~~\n\n| 指标 | 状态 | 耗时 |\n| :--- | :---: | ---: |\n| 构建 | **通过** | `1.2s` |\n| 测试 | 208/208 | 14.5s |');
    check(query(mdEl, 'em')?.textContent === '斜体'); check(query(mdEl, 'del.rc-md-del')?.textContent === '废弃'); const tbl = query(mdEl, '.rc-md-table-wrap table.rc-md-table');
    check(tbl); equal(queryAll(tbl, 'thead th').length, 3); equal(queryAll(tbl, 'tbody tr').length, 2);
    equal(queryAll(tbl, 'thead th')[1].getAttribute('data-align'), 'center'); equal(queryAll(tbl, 'thead th')[2].getAttribute('data-align'), 'right');
    const botBubble = timelineMod.renderStepCard({ idx: 9, type: 'PLANNER_RESPONSE', status: 'DONE', text: '整条回复内容', createdAt: '2026-11-27T09:00:00+08:00' }, { compact: true });
    check(query(botBubble, '.rc-step-foot button.rc-step-copy')); const doc = dom.window.document;
    const refs = { modelPopover: doc.createElement('div'), contextPopover: doc.createElement('div'), composerFooter: doc.createElement('div') };
    composerBarMod.renderComposerFooterBar(refs, {
      catalog: null, contextPopoverOpen: true,
      metrics: { ctxPct: 33, ctxRatioStr: '85k / 256k', ctxLimit: 256000, displayTps: 144.4, useStream: true, ttft: 4.0, lastCacheRate: 92, sessionCacheRate: 89, turns: 3, calls: 6 },
      canWrite: true, online: true, hasSelection: true
    });
    equal(query(refs.composerFooter, '.rc-metrics-tps')?.textContent, '144 tok/s'); equal(query(refs.composerFooter, '.rc-metrics-ttft')?.textContent, ' · TTFT 4.0s');
    match(refs.contextPopover.textContent, /首字延迟 \(TTFT\)/); match(refs.contextPopover.textContent, /4\.0s/); const cssSrc = readAllPwaCss();
    check(cssSrc.includes('.rc-app[data-layout-mode="mobile"] .rc-metrics-ttft')); const turboLabel = doc.createElement('label'); const turboCb = doc.createElement('input');
    const turboSpan = doc.createElement('span');
    mobileEnhMod.syncTurboConfirmBar(turboLabel, turboCb, turboSpan, { writable: true, needTurboConfirm: true, confirmed: true, busy: false });
    equal(turboLabel.getAttribute('data-confirmed'), 'true'); match(turboSpan.textContent, /已确认/); const modalHost = doc.createElement('div');
    doc.body.appendChild(modalHost); let newChatSubmitted = 0; let promptDraft = '排查登录问题';
    mobileEnhMod.renderNewChatModal(modalHost, {
      open: true, projects: [{ id: 'proj-maga', name: 'MAGA' }], selectedProjectId: 'proj-maga', promptText: promptDraft, needTurboConfirm: true, turboConfirmed: true, online: true,
      onPromptChange: (val) => { promptDraft = val; }, onSubmit: () => { newChatSubmitted += 1; }
    });
    equal(modalHost.classList.contains('rc-hidden'), false); const firstTextarea = query(modalHost, '.rc-modal-textarea'); const firstSelect = query(modalHost, '.rc-select');
    check(firstTextarea && firstSelect); firstTextarea.focus(); equal(doc.activeElement, firstTextarea);
    mobileEnhMod.renderNewChatModal(modalHost, {
      open: true, projects: [{ id: 'proj-maga', name: 'MAGA' }], selectedProjectId: 'proj-maga', promptText: promptDraft, needTurboConfirm: true, turboConfirmed: true, online: true,
      onPromptChange: (val) => { promptDraft = val; }, onSubmit: () => { newChatSubmitted += 1; }
    });
    equal(query(modalHost, '.rc-modal-textarea'), firstTextarea); equal(query(modalHost, '.rc-select'), firstSelect); equal(doc.activeElement, firstTextarea);
    const submitBtn = query(modalHost, '.rc-new-chat-submit'); check(submitBtn && submitBtn.disabled === false); submitBtn.click();
    equal(newChatSubmitted, 1); mobileEnhMod.renderNewChatModal(modalHost, { open: false }); equal(modalHost.classList.contains('rc-hidden'), true);
    equal(modalHost.childNodes.length, 0); const alerts = mobileEnhMod.createAlertManager({ baseTitle: 'AGY Test' });
    const seedRes = alerts.observeConversations([{ id: liveCid, title: 'Build Task', status: 'RUNNING', waitingSteps: [] }]); equal(seedRes.completed.length, 0);
    const doneRes = alerts.observeConversations([{ id: liveCid, title: 'Build Task', status: 'IDLE', waitingSteps: [] }]); equal(doneRes.completed.length, 1);
    const waitRes = alerts.observeConversations([{ id: liveCid, title: 'Build Task', status: 'WAITING_FOR_USER', waitingSteps: [{ stepIndex: 1 }] }]);
    equal(waitRes.approvals.length, 1); const built = await buildMod.buildRemotePwa({ outDir: distOut, allowPrebuilt: false }); equal(built.ok, true);
    for (const icon of ['icon-192.png', 'icon-512.png', 'apple-touch-icon.png']) { check(fs.existsSync(path.join(distOut, icon)), `${icon} must exist in built dist`); check(built.files[icon] > 500, `${icon} must be non-empty PNG`); }
    const manifestJson = JSON.parse(fs.readFileSync(path.join(distOut, 'manifest.webmanifest'), 'utf8'));
    deepEqual(manifestJson.icons.map((i) => i.src), ['/icon-192.png', '/icon-512.png']); const bootHtml = fs.readFileSync(path.join(distOut, 'index.html'), 'utf8');
    const bootJs = fs.readFileSync(path.join(distOut, 'app.js'), 'utf8'); const bootDom = new JSDOM(bootHtml, { url: 'http://127.0.0.1/', runScripts: 'outside-only' });
    const bootErrors = []; bootDom.window.addEventListener('error', (ev) => bootErrors.push(String(ev.error || ev.message)));
    bootDom.window.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, hostAttached: false, globalPreset: 2 }) });
    try { bootDom.window.eval(bootJs); await delay(30); deepEqual(bootErrors, []); check((bootDom.window.document.getElementById('app')?.children?.length || 0) > 0); } finally { bootDom.window.close(); }
    const navState = { mobileView: 'list', selectedId: liveCid, modelPopoverOpen: false, contextPopoverOpen: false, moreMenuOpen: false, newChatOpen: false, newChatBusy: false };
    let navListCount = 0; let overlayCloseCount = 0;
    const histCtrl = mobileEnhMod.createMobileHistoryController({
      state: navState, onNavigateToList: () => { navState.mobileView = 'list'; navListCount += 1; },
      onNavigateToDetail: () => { navState.mobileView = 'detail'; }, onCloseOverlays: () => { navState.modelPopoverOpen = false; overlayCloseCount += 1; },
      onCloseModal: () => { navState.newChatOpen = false; }
    });
    histCtrl.bind(); navState.mobileView = 'detail'; histCtrl.enterDetail(liveCid);
    equal(dom.window.history.state?.rcView, 'detail'); equal(dom.window.history.state?.cid, liveCid); navState.modelPopoverOpen = true;
    histCtrl.handlePopState({ state: { rcView: 'list' } }); equal(overlayCloseCount, 1); equal(navState.modelPopoverOpen, false);
    equal(navState.mobileView, 'detail'); histCtrl.handlePopState({ state: { rcView: 'list' } }); equal(navListCount, 1);
    equal(navState.mobileView, 'list'); equal(cssSrc.includes('height: 100dvh'), false); check(cssSrc.includes('height: var(--rc-app-h, 100%)'));
    check(cssSrc.includes('color-scheme: light dark')); check(bootHtml.includes('interactive-widget=resizes-content'));
    check(bootHtml.includes('name="color-scheme" content="dark light"')); equal(manifestJson.background_color, '#0c0c0e'); equal(manifestJson.theme_color, '#0c0c0e');
    const unbindVp = mobileEnhMod.bindViewportHeightSync(); match(doc.documentElement.style.getPropertyValue('--rc-app-h'), /^\d+px$/);
    const liveThemeMeta = doc.getElementById('rc-theme-color-live'); check(liveThemeMeta && /^#(ffffff|0f0e13)$/i.test(liveThemeMeta.getAttribute('content') || '')); unbindVp();
    const composerMod = await import('../../remote/pwa/src/composer-bar.mjs'); const studioPanelMod2 = await import('../../remote/pwa/src/studio-panel.mjs');
    const quotaFooter = doc.createElement('div'); const quotaPop = doc.createElement('div'); const quotaCtxPop = doc.createElement('div');
    composerMod.renderComposerFooterBar({ composerFooter: quotaFooter, modelPopover: quotaPop, contextPopover: quotaCtxPop }, {
      catalog: { families: [], selected: { baseName: 'Claude Opus 5.5', effort: 'High', displayEffort: 'High', value: 201 } }, contextPopoverOpen: true,
      quota: { claude: { fiveHourRemainingPct: 22, weeklyRemainingPct: 48 }, gemini: { fiveHourRemainingPct: 96, weeklyRemainingPct: 90 } }, canWrite: true, online: true,
      hasSelection: true
    });
    match(quotaFooter.textContent, /C 5h 22%/); equal(query(quotaFooter, '.rc-quota-pill')?.getAttribute('data-tone'), 'warn'); match(quotaCtxPop.textContent, /Claude 剩余限额/);
    match(quotaCtxPop.textContent, /Gemini 剩余限额/); const opusHost = doc.createElement('div');
    opusHost.appendChild(doc.createElement('span'));
    studioPanelMod2.renderOpusGateBanner(opusHost, {
      opusGate: { proposal: { id: 'p-risk-1', kind: 'risk', recommendedTier: 'high', summary: 'Pre-merge high-risk changes' } }, canWrite: true, online: true,
    });
    equal(opusHost.classList.contains('rc-hidden'), true); equal(opusHost.childNodes.length, 0);
    const diskFallbackMod = await import('../../core/daemon/remote/disk-fallback.mjs');
    const askQuestions = [
      { question: '选择实现路线？', isMultiSelect: false, options: [{ id: '1', text: '(Recommended) 轻量 Kotlin APK' }, { id: '2', text: '全原生 Compose' }] },
      { question: '附加能力？', isMultiSelect: true, options: [{ id: '1', text: '原生通知' }, { id: '2', text: '分享传图' }] }
    ];
    const normalizedAsk = diskFallbackMod.normalizeWaitingStepsWithSha(liveCid, [{ stepIndex: 9, toolName: 'ask_question', action: 'askQuestion', commandLine: '', trajectoryId: 'traj-ask-1', interactionCase: 'askQuestion', questions: askQuestions }]);
    equal(normalizedAsk.length, 1); match(normalizedAsk[0].waitingStepHash, /^[0-9a-f]{16}$/); equal(normalizedAsk[0].questions.length, 2);
    let capturedAskDecision = null; let capturedAskExtra = null;
    const askCards = timelineMod.renderWaitingCards(normalizedAsk, { canWrite: true, hostAttached: true, onApprove: (w, dec, extra) => { capturedAskDecision = dec; capturedAskExtra = extra; } });
    equal(askCards.length, 1); const askCard = askCards[0]; check(askCard.classList.contains('rc-ask-card'));
    match(askCard.textContent, /推荐/); const askSubmit = query(askCard, '.rc-ask-submit'); equal(askSubmit.disabled, true);
    const qBlocks = queryAll(askCard, '.rc-ask-q'); equal(qBlocks.length, 2); qBlocks[0].querySelector('[data-option-id="1"]').click();
    qBlocks[1].querySelector('[data-option-id="1"]').click(); qBlocks[1].querySelector('[data-option-id="2"]').click(); equal(askSubmit.disabled, false);
    askSubmit.click(); equal(capturedAskDecision, 'answer_question');
    deepEqual(capturedAskExtra, { answers: [{ selectedOptionIds: ['1'], writeInResponse: '', skipped: false }, { selectedOptionIds: ['1', '2'], writeInResponse: '', skipped: false }] });
    const nativeBridgeMod = await import('../../remote/pwa/src/native-bridge.mjs'); const nativeNotifs = []; const nativeVibs = [];
    let nativeSettingsOpened = 0; let nativeWebReadyCalls = 0; let nativeResumed = 0;
    let nativeNetworkEvents = [];
    dom.window.__agyNative = {
      isNative: () => true, notify: (title, body, tag, category, cascadeId) => nativeNotifs.push({ title, body, tag, category, cascadeId }),
      vibrate: (patternJson) => nativeVibs.push(patternJson), requestNotificationPermission: () => {}, openNativeSettings: () => { nativeSettingsOpened += 1; },
      onWebReady: () => { nativeWebReadyCalls += 1; }
    };
    const bridgeState = {
      mobileView: 'detail', modelPopoverOpen: true, contextPopoverOpen: false, moreMenuOpen: false, newChatOpen: false, newChatBusy: false, draftMedia: [], draftIdempotencyKey: '',
      actionError: ''
    };
    let bridgeFocusedCid = ''; let bridgeListNavs = 0;
    const unbindNative = nativeBridgeMod.bindNativeAndroidBridge({
      state: bridgeState, canSteer: () => true, createIdempotencyKey: () => 'key-share-1', uuidRe: /^[0-9a-f-]{36}$/i, selectConversation: (id) => { bridgeFocusedCid = id; },
      syncComposerControls: () => {}, setActionNotice: () => {}, onCloseOverlays: () => { bridgeState.modelPopoverOpen = false; },
      onCloseModal: () => { bridgeState.newChatOpen = false; }, onNavigateToList: () => { bridgeState.mobileView = 'list'; bridgeListNavs += 1; },
      onNativeResume: () => { nativeResumed += 1; }, onNativeNetworkChange: (info) => nativeNetworkEvents.push(info)
    });
    equal(nativeWebReadyCalls, 1); equal(dom.window.__agyNativeResume(), true); equal(nativeResumed, 1);
    equal(dom.window.__agyNativeNetworkChange({ online: true, transport: 'cellular+vpn' }), true); deepEqual(nativeNetworkEvents[0], { online: true, transport: 'cellular+vpn' });
    dom.window.__agyApplyNativeInsets({ top: 34, bottom: 24, left: 0, right: 0 }); equal(doc.documentElement.style.getPropertyValue('--rc-inset-top'), '34px');
    equal(doc.documentElement.style.getPropertyValue('--rc-inset-bottom'), '24px'); equal(dom.window.__agyNativeBack(), true); equal(bridgeState.modelPopoverOpen, false);
    equal(dom.window.__agyNativeBack(), true); equal(bridgeListNavs, 1); equal(dom.window.__agyNativeBack(), false);
    equal(dom.window.__agyFocusConversation(liveCid), true); equal(bridgeFocusedCid, liveCid);
    const receivedCount = dom.window.__agyReceiveSharedMedia([{ name: 'shot.jpg', dataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==' }]); equal(receivedCount, 1);
    equal(bridgeState.draftMedia.length, 1); equal(bridgeState.draftMedia[0].previewUrl, 'data:image/jpeg;base64,/9j/4AAQSkZJRg==');
    equal(bridgeState.draftMedia[0].dataBase64, '/9j/4AAQSkZJRg=='); const nativeAlerts = mobileEnhMod.createAlertManager({ baseTitle: 'AGY Native' });
    nativeAlerts.observeConversations([{ id: liveCid, title: 'Build APK', status: 'RUNNING', waitingSteps: [] }]);
    nativeAlerts.observeConversations([{ id: liveCid, title: 'Build APK', status: 'WAITING_FOR_USER', waitingSteps: [{ stepIndex: 1 }] }]); equal(nativeNotifs.length, 1);
    equal(nativeNotifs[0].category, 'approval'); equal(nativeNotifs[0].cascadeId, liveCid); check(nativeVibs.length >= 1);
    nativeBridgeMod.openNativeSettingsDialog(); equal(nativeSettingsOpened, 1); unbindNative();
    delete dom.window.__agyNative;
    const mdNode = timelineMod.renderSafeMarkdown('下载链接：https://drive.google.com/file/d/1OOctBJrkguxO_nEepLNG/view?usp=drivesdk，详见 (https://example.com/a_(b))，代码 `https://code.ignored.test` 不转链接。');
    const links = Array.from(queryAll(mdNode, 'a.rc-md-link')); equal(links.length, 2);
    equal(links[0].getAttribute('href'), 'https://drive.google.com/file/d/1OOctBJrkguxO_nEepLNG/view?usp=drivesdk');
    equal(links[1].getAttribute('href'), 'https://example.com/a_(b)'); equal(links[0].getAttribute('target'), '_blank'); mobileEnhMod.saveConversationDraft(liveCid, '继续排查重连问题');
    equal(mobileEnhMod.loadConversationDraft(liveCid), '继续排查重连问题'); mobileEnhMod.saveConversationDraft(liveCid, ''); equal(mobileEnhMod.loadConversationDraft(liveCid), '');
    const slashHost = doc.createElement('div'); let pickedSlash = '';
    mobileEnhMod.renderSlashCommandBar(slashHost, { draftText: '/co', writable: true, online: true, onPick: (cmd) => { pickedSlash = cmd; } });
    equal(slashHost.classList.contains('rc-hidden'), false); const slashBtn = query(slashHost, '.rc-slash-chip'); check(slashBtn);
    slashBtn.click(); equal(pickedSlash, '/compact'); const noticeHost = doc.createElement('div');
    let reloginTriggered = 0; let reconnectTriggered = 0;
    mobileEnhMod.renderConnectionNoticeBar(noticeHost, { state: { wsStatus: 'auth_expired', wsDetail: 'CF expired', hostAttached: false }, onRelogin: () => { reloginTriggered += 1; }, onReconnect: () => { reconnectTriggered += 1; } });
    equal(noticeHost.classList.contains('rc-hidden'), false); equal(noticeHost.getAttribute('data-tone'), 'danger'); query(noticeHost, 'button').click();
    equal(reloginTriggered, 1);
    mobileEnhMod.renderConnectionNoticeBar(noticeHost, { state: { wsStatus: 'offline', wsDetail: '网络断开', hostAttached: false }, onReconnect: () => { reconnectTriggered += 1; } });
    equal(noticeHost.getAttribute('data-tone'), 'warn'); query(noticeHost, 'button').click(); equal(reconnectTriggered, 1);
    const origFetch = globalThis.fetch; const statuses = []; let clientUnderTest = null;
    try {
      globalThis.fetch = async () => ({
        ok: false, status: 0, type: 'opaqueredirect', redirected: true, url: 'https://team.cloudflareaccess.com/cdn-cgi/access/login', headers: { get: () => 'text/html' },
        json: async () => null
      });
      clientUnderTest = wsClientMod.createRemoteWsClient({ deviceId: 'dev-cf-test', privateKey: {} }, { onStatus: (st, det) => statuses.push({ st, det }) }); await delay(30);
      check(statuses.some((s) => s.st === 'auth_expired')); clientUnderTest.handleNetworkChange({ online: false, transport: 'none' });
      check(statuses.some((s) => s.st === 'offline'));
    } finally { clientUnderTest?.dispose(); globalThis.fetch = origFetch; }
    const studioPanelMod = await import('../../remote/pwa/src/studio-panel.mjs'); const opusSendCalls = []; const opusDismissCalls = [];
    const opusState = { selectedId: liveCid, globalPreset: 2, turboWriteConfirmed: false, opusDismissBusy: false, actionError: '', actionNotice: '' };
    const opusActions = mobileEnhMod.createOpusGateActions({
      state: opusState,
      getWsClient: () => ({ sendMessage: async (cid, text, opts) => opusSendCalls.push({ cid, text, opts }), dismissOpusProposal: async (cid, id, opts) => opusDismissCalls.push({ cid, id, opts }) }),
      canSteer: () => true, requiresTurboAck: () => false, createIdempotencyKey: () => 'opus-rev-key-1', buildPrompt: studioPanelMod.buildOpusReviewPrompt,
      setActionNotice: (msg) => { opusState.actionNotice = msg; }, syncComposerControls: () => {}, refreshStudioOverview: () => {}, refreshAllData: () => {}
    });
    await opusActions.triggerReview({ id: 'prop-merge-1', kind: 'stop', reason: 'Pre-merge review', ts: 12345 }, 'codex'); equal(opusSendCalls.length, 1);
    equal(opusSendCalls[0].cid, liveCid); match(opusSendCalls[0].text, /codex_review/);
    await opusActions.triggerReview({ id: 'prop-merge-2', kind: 'stop', reason: 'Carbon check', ts: 12346 }, 'carbon'); match(opusSendCalls[1].text, /review-carbon/);
    match(opusSendCalls[1].text, /gemini-4-carbon-high/); equal(opusSendCalls[0].opts.idempotencyKey, 'opus-rev-key-1'); equal(opusDismissCalls.length, 2);
  } finally {
    dom.window.close(); if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc); else delete globalThis.document;
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin); else delete globalThis.window; fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

async function gatewayClients(t, options = {}) {
  const tmpDir = makeTempDir('agy-project-'); const audit = createAuditLogger({ remoteDir: tmpDir }); const udsCalls = [];
  const devices = new Map(['obs', 'steer', 'watch', 'ui'].map(name => ['dev-' + name, { deviceId: 'dev-' + name, name, role: ['obs', 'watch'].includes(name) ? 'observe' : 'steer' }]));
  const wsServer = createWsServer({
    remoteDir: tmpDir, audit, pingIntervalMs: 0, revocationCheckMs: 0, transportGuard: { verifyUpgrade: async () => ({ ok: true, edge: false }), getClientKey: () => '127.0.0.1' },
    auth: { gatewayFingerprint: 'fp-wc', getActiveDevice: id => devices.get(id), verifyHello: p => ({ ok: true, watcherOnly: p.watcher === true, device: devices.get(p.deviceId) }) },
    udsClient: { async request(method, params, opts) {
      udsCalls.push({ method, params, opts }); if (method === 'bridge.health') return { ok: true, hostAttached: true, globalPreset: 1 };
      if (method === 'convo.list') return { conversations: [], projects: [] }; await new Promise(r => setTimeout(r, 4)); return { ok: true, ...params };
    } },
    ...options
  });
  const server = http.createServer(), sockets = []; server.on('upgrade', (req, sock, head) => wsServer.handleUpgrade(req, sock, head));
  t.after(async () => {
    for (const s of sockets) s.destroy(); wsServer.close(); await new Promise(resolve => server.close(resolve));
    await new Promise(resolve => setTimeout(resolve, 25)); fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  async function connectClient(deviceId, watcher = false) {
    const { socket, head } = await rawWsUpgrade(server.address().port, '/'); sockets.push(socket); const reader = readServerFrames(socket, head), frames = [], pending = new Map();
    sendWsJson(socket, { type: 'hello', protocol: 'maga-remote/1', deviceId, nonce: 'n-wc', signature: 'sig', lastSeq: 0, lastEpoch: '', watcher });
    const welcome = JSON.parse((await reader.nextFrame()).payload); equal(welcome.type, 'welcome');
    async function dispatch() {
      for (;;) {
        const frame = await reader.nextFrame();
        if (!frame || frame.opcode === 8) throw new Error('Gateway closed the socket');
        if (frame.opcode !== 1) continue;
        const msg = JSON.parse(frame.payload);
        if (pending.has(msg.reqId)) { pending.get(msg.reqId).resolve(msg); pending.delete(msg.reqId); }
        else frames.push(msg);
      }
    }
    let failure;
    dispatch().catch(error => {
      failure = error;
      for (const waiter of pending.values()) waiter.reject(error);
      pending.clear();
    });
    return {
      welcome, frames,
      rpc(reqId, method, params) {
        if (failure) return Promise.reject(failure);
        const waiter = Promise.withResolvers();
        pending.set(reqId, waiter);
        sendWsJson(socket, { type: 'req', reqId, method, params });
        return waiter.promise;
      }
    };
  }
  return { connectClient, audit, udsCalls };
}

test('project state validates role, parameters and write forwarding', async t => {
  const { connectClient: connectWs, udsCalls } = await gatewayClients(t); const obs = await connectWs('dev-obs'); const steer = await connectWs('dev-steer');
  const obsRes = await obs.rpc('r-obs', 'convo.project.state', { projectKey: 'p-b', collapsed: true }); equal(obsRes.ok, false); equal(obsRes.error, 'forbidden_role_observe');
  const badSteer = await steer.rpc('r-bad', 'convo.project.state', { projectKey: 'p-b' }); equal(badSteer.ok, false); equal(badSteer.error, 'invalid_project_state');
  const okSteer = await steer.rpc('r-ok', 'convo.project.state', { projectKey: 'p-b', projectName: 'Beta', collapsed: false, expandedMore: true }); equal(okSteer.ok, true);
  const forwarded = udsCalls.find((c) => c.method === 'convo.project.state');
  deepEqual(forwarded, { method: 'convo.project.state', params: { projectKey: 'p-b', projectName: 'Beta', collapsed: false, expandedMore: true }, opts: { timeoutMs: 15000, write: true } });
});

test('project bursts bypass write limits without consuming send quota or skipping audit', async t => {
  const { connectClient: connectWs, audit } = await gatewayClients(t, {maxWritesPerMinute: 5, maxConcurrentWrites: 2}); const obs = await connectWs('dev-obs');
  const steer = await connectWs('dev-steer'); const obsRes = await obs.rpc('obs-ui', 'convo.project.state', { projectKey: 'p-a', collapsed: true }); equal(obsRes.ok, false);
  equal(obsRes.error, 'forbidden_role_observe'); const t0 = Date.now();
  const burst = await Promise.all(Array.from({ length: 130 }, (_, i) => steer.rpc(`ui-${i}`, 'convo.project.state', { projectKey: 'p-a', projectName: 'Alpha', collapsed: i % 2 === 0 })));
  check(Date.now() - t0 < 1000); equal(burst.filter((r) => r.ok).length, 130, `all 130 UI-state writes must succeed: ${JSON.stringify(burst.filter((r) => !r.ok))}`);
  const uiAudits = audit.readTail(200).filter((e) => e.event === 'remote_write' && e.method === 'convo.project.state'); equal(uiAudits.length, 130);
  equal(audit.readTail(200).some((e) => e.event === 'ws_write_rate_limited' && e.method === 'convo.project.state'), false); const cid = '11111111-1111-4111-8111-111111111111';
  for (let i = 0; i < 5; i += 1) {
    const s = await steer.rpc(`send-${i}`, 'convo.send', { cascadeId: cid, text: `msg-${i}`, idempotencyKey: `k-ui-send-${i}`, turboWriteConfirmed: true });
    equal(s.ok, true, `send-${i} should not be exhausted by UI-state burst`);
  }
  const over = await steer.rpc('send-over', 'convo.send', { cascadeId: cid, text: 'over', idempotencyKey: 'k-ui-send-over', turboWriteConfirmed: true });
  equal(over.error, 'write_rate_limited'); const extraUi = await steer.rpc('ui-after', 'convo.project.state', { projectKey: 'p-a', collapsed: true }); equal(extraUi.ok, true);
});

test('watcherOnly welcome, Codex deltas and slow adapter fallback', async t => {
  let emitCodexDelta = () => {};
  let listThreadsImpl = async () => ({
    ok: true, projects: [{ id: 'cp-1', name: 'CodexApp' }],
    threads: [
      {
        id: 'thr-1', title: 'Codex Thread', projectId: 'cp-1', projectName: 'CodexApp', status: 'RUNNING', turnActive: true, isRunning: true, unread: false,
        lastModifiedTime: 1700000005000
      },
      { id: 'thr-arch', title: 'Archived', archived: true }
    ]
  });
  const mockCodexAdapter = {
    getStatus: () => ({ connected: true, hostAttached: true }), listThreads: (opts) => listThreadsImpl(opts),
    listInbox: () => ({
      ok: true,
      items: [
        { id: 'req-1', threadId: 'thr-1', kind: 'approval', state: 'pending', title: 'Run cmd', summary: 'npm test' },
        { id: 'req-old', threadId: 'thr-1', kind: 'approval', state: 'answered', title: 'Old', summary: 'done' }
      ]
    }),
    onDelta: (fn) => { emitCodexDelta = fn; return () => {}; }
  };
  const { connectClient } = await gatewayClients(t, { codexAdapter: mockCodexAdapter }); const watcherConn = await connectClient('dev-watch', true);
  deepEqual(watcherConn.welcome.codexProjects, [{ id: 'cp-1', name: 'CodexApp' }]);
  deepEqual(watcherConn.welcome.codexInbox, [{ id: 'req-1', threadId: 'thr-1', kind: 'approval', state: 'pending', title: 'Run cmd', summary: 'npm test' }]);
  deepEqual(
    watcherConn.welcome.codexThreads,
    [{
      id: 'thr-1', title: 'Codex Thread', projectId: 'cp-1', projectName: 'CodexApp', status: 'RUNNING', turnActive: true, isRunning: true, waitingCount: 1, unread: false,
      lastModifiedTime: 1700000005000
    }]
  );
  const uiConn = await connectClient('dev-ui', false); equal('codexThreads' in uiConn.welcome, false);
  emitCodexDelta({ kind: 'codex_stream', data: { threadId: 'thr-1', delta: 'hi' } }); emitCodexDelta({ kind: 'codex_usage', data: { threadId: 'thr-1' } });
  emitCodexDelta({ kind: 'codex_summaries', data: { changed: [{ id: 'thr-1', status: 'IDLE' }] } });
  emitCodexDelta({ kind: 'codex_turn', data: { threadId: 'thr-1', phase: 'completed' } }); emitCodexDelta({ kind: 'codex_inbox', data: { upsert: [{ id: 'req-2' }] } });
  emitCodexDelta({ kind: 'codex_projects', data: { projects: [{ id: 'cp-1', name: 'CodexApp' }] } }); await delay(30);
  deepEqual(watcherConn.frames.map((f) => f.kind), ['codex_summaries', 'codex_turn', 'codex_inbox', 'codex_projects']); listThreadsImpl = () => new Promise(() => {});
  const t0 = Date.now(); const fastFallbackConn = await connectClient('dev-watch', true); check(Date.now() - t0 < 2000);
  deepEqual(fastFallbackConn.welcome.codexThreads, []);
});
