import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { createCodexAdapter } from '../remote/gateway/codex-adapter.mjs';
import { createCodexCdpClient } from '../remote/gateway/codex-cdp-client.mjs';
import { normalizeThreadItem } from '../remote/gateway/codex-normalizer.mjs';
import { seedCodexHomeSqlite, createMockCdpServer, pollUntil } from './codex-gateway-fixtures.mjs';

test('listThreads & watchThread clear stale activeTurnByThread via SQLite terminal turn status or >15s CDP thread/read', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-stale-turn-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  seedCodexHomeSqlite(codexHome);

  // Mark turn-sql-done as completed in thread_history_1.sqlite (simulating missed turn/completed notification)
  const hdb = new DatabaseSync(path.join(codexHome, 'thread_history_1.sqlite'));
  try {
    hdb.prepare('INSERT OR REPLACE INTO thread_turns (thread_id, turn_id, status, started_at, completed_at) VALUES (?, ?, ?, ?, ?)')
      .run('th-sql', 'turn-sql-done', 'completed', 1700000001, 1700000010);
  } finally {
    hdb.close();
  }

  let clockMs = 1_700_000_000_000;
  let readCalls = 0;
  const mockCdp = await createMockCdpServer({
    onRpc: (req) => {
      if (req.method === 'project/list') return { result: { data: [] } };
      if (req.method === 'thread/list') {
        return {
          result: {
            data: [
              { id: 'th-sql', title: 'SQLite Done Thread', cwd: tmpDir, status: { type: 'idle' }, updatedAtMs: clockMs },
              { id: 'th-cdp', title: 'Silent Idle Thread', cwd: tmpDir, status: { type: 'idle' }, updatedAtMs: clockMs },
            ],
            nextCursor: null,
          },
        };
      }
      if (req.method === 'thread/read') {
        readCalls += 1;
        return {
          result: {
            thread: {
              id: req.params.threadId,
              cwd: tmpDir,
              status: { type: 'idle' },
              turns: [{ id: 'turn-cdp-done', status: 'completed', items: [] }],
            },
          },
        };
      }
      return { result: {} };
    },
  });
  t.after(async () => { await mockCdp.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

  const adapter = createCodexAdapter({
    remoteDir: path.join(tmpDir, 'remote'),
    codexHome,
    config: { cdpPort: mockCdp.port, autoReconnect: false },
    now: () => clockMs,
  });
  t.after(async () => adapter.close());
  await adapter.ensureStarted();

  // 1. Both threads receive turn/started (and never receive turn/completed)
  mockCdp.pushNotification('turn/started', { threadId: 'th-sql', turn: { id: 'turn-sql-done', status: 'inProgress' } });
  mockCdp.pushNotification('turn/started', { threadId: 'th-cdp', turn: { id: 'turn-cdp-done', status: 'inProgress' } });
  await new Promise((r) => setTimeout(r, 40));

  // Immediately (<15s): th-sql is cleared instantly by SQLite terminal status; th-cdp stays RUNNING within 15s grace
  const listImmediate = await adapter.listThreads();
  assert.equal(listImmediate.threads.find((x) => x.id === 'th-sql')?.isRunning, false, 'completed SQLite turn must immediately clear stale activeTurn');
  assert.equal(listImmediate.threads.find((x) => x.id === 'th-cdp')?.isRunning, true, 'fresh (<15s) turn without terminal SQLite row survives stale thread/list');

  // After >15s silence: listThreads verifies via thread/read and clears th-cdp to idle
  clockMs += 20_000;
  const listAfterTimeout = await adapter.listThreads();
  assert.ok(readCalls >= 1, 'listThreads must verify stale >15s activeTurn via thread/read');
  assert.equal(listAfterTimeout.threads.find((x) => x.id === 'th-cdp')?.isRunning, false, 'confirmed idle thread/read must clear stale activeTurn');
  assert.equal(listAfterTimeout.threads.find((x) => x.id === 'th-cdp')?.activeTurnId, null);

  // watchThread also clears >15s stale activeTurn when thread/read returns idle
  mockCdp.pushNotification('turn/started', { threadId: 'th-cdp', turn: { id: 'turn-watch-stale', status: 'inProgress' } });
  await new Promise((r) => setTimeout(r, 30));
  clockMs += 20_000;
  const watched = await adapter.watchThread('th-cdp');
  assert.equal(watched.activeTurnId, null);
  assert.equal(watched.thread.isRunning, false);
});

test('codex createProject uses native Desktop appServices.projects.createLocal, resolves sidebar order, emits delta, and handles cancel/fallback', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-create-proj-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  const workspaceBase = path.join(tmpDir, 'ws');
  fs.mkdirSync(workspaceBase, { recursive: true });
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const rpcProjects = [{ id: 'app-old', name: 'OldProj', position: 0, roots: [{ path: path.join(tmpDir, 'old') }] }];
  const mockCdp = await createMockCdpServer({
    onRpc: (req) => {
      if (req.method === 'project/list') return { result: { data: rpcProjects } };
      if (req.method === 'project/create') {
        const created = { id: 'app-rpc-fallback', name: req.params.name, position: rpcProjects.length, roots: req.params.roots };
        rpcProjects.push(created);
        return { result: { project: created } };
      }
      return { result: {} };
    },
  });
  t.after(async () => mockCdp.close());

  const newFolder = fs.realpathSync(workspaceBase);
  const subFolder = path.join(newFolder, 'native-app');

  // Wire fake webpack appServices.projects.createLocal + Desktop sidebar rows inside mainVm
  vm.runInContext(`(() => {
    const state = { mode: 'ok', calls: [], sidebarRows: [{ id: 'leg-old', label: 'OldProj', collapsed: true }] };
    window.__projTestState = state;
    const mkRow = (r) => ({
      hasAttribute: (k) => k === 'data-app-action-sidebar-project-row',
      getAttribute: (k) => k === 'data-app-action-sidebar-project-id' ? r.id : k === 'data-app-action-sidebar-project-label' ? r.label : k === 'data-app-action-sidebar-project-collapsed' ? String(Boolean(r.collapsed)) : null,
      getClientRects: () => [{ width: 100, height: 24 }],
      getBoundingClientRect: () => ({ height: 24 }),
      parentElement: null,
      querySelectorAll: () => [],
    });
    const origQsa = document.querySelectorAll;
    document.querySelectorAll = (sel) => sel.includes('data-app-action-sidebar-project-row') ? state.sidebarRows.map(mkRow) : origQsa(sel);
    const req = () => {};
    req.c = {
      svc: {
        exports: {
          appServices: {
            projects: {
              createLocal: async (opts) => {
                state.calls.push(opts);
                if (state.mode === 'cancel') return null;
                if (state.mode === 'ok') {
                  state.sidebarRows.unshift({ id: 'leg-native-1', label: opts.name, collapsed: false });
                  return { projectId: 'leg-native-1' };
                }
                return null;
              },
            },
          },
        },
      },
    };
    window.__webpack_require__ = req;
  })()`, mockCdp.mainVm.ctx);

  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'r'), codexHome, config: { cdpPort: mockCdp.port, autoReconnect: false } });
  const deltas = [];
  adapter.onDelta((d) => deltas.push(d));
  t.after(async () => adapter.close());
  await adapter.ensureStarted();

  // Simulate Desktop writing global-state mapping + SQLite/app-server project on native createLocal
  rpcProjects.push({ id: 'app-native-1', name: 'NativeApp', position: 1, roots: [{ path: subFolder }] });
  fs.writeFileSync(path.join(codexHome, '.codex-global-state.json'), JSON.stringify({
    'app-server-project-id-by-legacy-project-id-by-host': { local: { 'leg-old': 'app-old', 'leg-native-1': 'app-native-1' } },
  }), 'utf8');

  const res = await adapter.createProject({ name: 'NativeApp', folderPath: newFolder, createSubdir: 'native-app' });
  assert.equal(res.ok, true);
  assert.equal(res.via, 'desktop');
  assert.equal(res.project.id, 'app-native-1');
  assert.equal(res.project.sidebarOrder, 0, 'newly created native project must appear at Desktop sidebar order 0');
  assert.equal(mockCdp.rpcCalls.some((c) => c.method === 'project/create'), false, 'native desktop path must not send duplicate raw project/create RPC');
  assert.ok(deltas.some((d) => d.kind === 'codex_projects' && d.data.projects.some((p) => p.id === 'app-native-1' && p.sidebarOrder === 0)));

  // Cancel in Desktop consent dialog must throw project_creation_canceled without falling back to raw RPC
  vm.runInContext(`window.__projTestState.mode = 'cancel';`, mockCdp.mainVm.ctx);
  await assert.rejects(
    () => adapter.createProject({ name: 'CanceledApp', folderPath: newFolder, createSubdir: 'canceled-app' }),
    (err) => err?.code === 'project_creation_canceled'
  );
  assert.equal(mockCdp.rpcCalls.some((c) => c.method === 'project/create'), false, 'canceled creation must not fall back to raw project/create RPC');

  // Unsupported appServices.projects falls back cleanly to project/create RPC and still emits codex_projects delta
  vm.runInContext(`window.__webpack_require__.c.svc.exports.appServices.projects = null;`, mockCdp.mainVm.ctx);
  const prevDeltaCount = deltas.filter((d) => d.kind === 'codex_projects').length;
  const fbRes = await adapter.createProject({ name: 'FallbackApp', folderPath: newFolder, createSubdir: 'fallback-app' });
  assert.equal(fbRes.ok, true);
  assert.equal(fbRes.via, 'rpc');
  assert.equal(fbRes.project.id, 'app-rpc-fallback');
  assert.ok(deltas.filter((d) => d.kind === 'codex_projects').length > prevDeltaCount);
});

test('resolveDownloadPath allows thread-referenced Temp/external images, linked reports & worktrees while strictly blocking secrets and unreferenced files', async (t) => {
  const rawTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-thread-ref-'));
  const tmpDir = fs.realpathSync.native(rawTmp);
  const codexHome = path.join(tmpDir, '.codex');
  const projRoot = path.join(tmpDir, 'proj');
  const auditDir = path.join(tmpDir, 'shenmo-image-audit-dec08');
  const extUnicodeDir = path.join(tmpDir, '外部同步', '运维');
  const wtDir = path.join(codexHome, 'worktrees', 'wt-1', 'src');
  const unrefDir = path.join(tmpDir, 'unreferenced');
  for (const d of [codexHome, projRoot, auditDir, extUnicodeDir, wtDir, unrefDir]) fs.mkdirSync(d, { recursive: true });
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const { statePath } = seedCodexHomeSqlite(codexHome);
  const historyPath = path.join(codexHome, 'thread_history_1.sqlite');
  const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const overviewJpg = path.join(auditDir, 'overview4.jpg');
  const unicodeJpg = path.join(extUnicodeDir, 'Image_运维_01.jpg');
  const rolloutPng = path.join(auditDir, 'rollout-shot.png');
  const reportMd = path.join(auditDir, '审计报告.md');
  const wtTs = path.join(wtDir, 'app.ts');
  const secretEnv = path.join(auditDir, '.env');
  const codexConfig = path.join(codexHome, 'config.toml');
  const unrefJpg = path.join(unrefDir, 'random.jpg');
  fs.writeFileSync(overviewJpg, pngBytes);
  fs.writeFileSync(unicodeJpg, pngBytes);
  fs.writeFileSync(rolloutPng, pngBytes);
  fs.writeFileSync(reportMd, '# Report\n', 'utf8');
  fs.writeFileSync(wtTs, 'export const ok = true;\n', 'utf8');
  fs.writeFileSync(secretEnv, 'TOKEN=1\n', 'utf8');
  fs.writeFileSync(codexConfig, 'model = "gpt-5"\n', 'utf8');
  fs.writeFileSync(unrefJpg, pngBytes);

  const rolloutPath = path.join(codexHome, 'sessions', 'rollout-th-1.jsonl');
  fs.mkdirSync(path.dirname(rolloutPath), { recursive: true });
  fs.writeFileSync(rolloutPath, `${JSON.stringify({
    type: 'response_item',
    payload: { type: 'function_call', name: 'view_image', arguments: JSON.stringify({ path: rolloutPng }) },
  })}\n`, 'utf8');

  const sdb = new DatabaseSync(statePath);
  try {
    sdb.prepare('UPDATE project_roots SET path = ? WHERE project_id = ?').run(projRoot, 'proj-1');
    sdb.prepare('UPDATE threads SET cwd = ?, rollout_path = ? WHERE id = ?').run(projRoot, rolloutPath, 'th-1');
  } finally { sdb.close(); }

  const hdb = new DatabaseSync(historyPath);
  try {
    hdb.prepare('INSERT INTO thread_items (thread_id, turn_id, item_id, item_type, item_json, rollout_ordinal, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('th-1', 'turn-1', 'iv-1', 'imageView', JSON.stringify({ type: 'imageView', id: 'iv-1', path: overviewJpg }), 10, Date.now());
    hdb.prepare('INSERT INTO thread_items (thread_id, turn_id, item_id, item_type, item_json, rollout_ordinal, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('th-1', 'turn-1', 'iv-2', 'imageView', JSON.stringify({ type: 'imageView', id: 'iv-2', path: unicodeJpg }), 11, Date.now());
    hdb.prepare('INSERT INTO thread_items (thread_id, turn_id, item_id, item_type, item_json, rollout_ordinal, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('th-1', 'turn-1', 'am-1', 'agentMessage', JSON.stringify({
        type: 'agentMessage',
        id: 'am-1',
        text: `已生成 [审计报告](${pathToFileURL(reportMd).href})，同时提到 ${secretEnv} 和 ${codexConfig} 和 ${statePath}`,
      }), 12, Date.now());
  } finally { hdb.close(); }

  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'remote'), codexHome, config: { mode: 'cdp', autoReconnect: false } });
  t.after(async () => adapter.close());

  // Cold lookup from thread_history_1.sqlite: Temp imageView & external Unicode imageView both resolve as media
  const r1 = await adapter.resolveDownloadPath({ threadId: 'th-1', filePath: overviewJpg, inline: true });
  assert.equal(r1.ok, true);
  assert.equal(r1.scope, 'media');
  assert.equal(r1.mimeType, 'image/jpeg');

  const r2 = await adapter.resolveDownloadPath({ threadId: 'th-1', filePath: unicodeJpg, inline: true });
  assert.equal(r2.ok, true);
  assert.equal(r2.scope, 'media');

  // Rollout JSONL fallback works even when item is only in rollout
  const r3 = await adapter.resolveDownloadPath({ threadId: 'th-1', filePath: rolloutPng, inline: true });
  assert.equal(r3.ok, true);
  assert.equal(r3.scope, 'media');

  // Linked non-image report in agentMessage resolves as project scope (steer only, not media)
  const rMd = await adapter.resolveDownloadPath({ threadId: 'th-1', filePath: reportMd });
  assert.equal(rMd.ok, true);
  assert.equal(rMd.scope, 'project');

  // Managed worktree inside ~/.codex/worktrees is no longer falsely blocked by dot-dir rule
  const rWt = await adapter.resolveDownloadPath({ threadId: 'th-1', filePath: wtTs });
  assert.equal(rWt.ok, true);
  assert.equal(rWt.scope, 'project');

  // Sensitive files & Codex internal DB/config MUST stay blocked even when explicitly mentioned in agentMessage
  for (const blocked of [secretEnv, codexConfig, statePath]) {
    await assert.rejects(
      () => adapter.resolveDownloadPath({ threadId: 'th-1', filePath: blocked }),
      (e) => e.code === 'file_path_forbidden',
      `must keep blocking ${blocked}`
    );
  }
  const sysSample = process.platform === 'win32' ? 'C:\\Windows\\win.ini' : '/etc/hosts';
  if (fs.existsSync(sysSample)) {
    await assert.rejects(
      () => adapter.resolveDownloadPath({ threadId: 'th-1', filePath: sysSample }),
      (e) => e.code === 'file_path_forbidden'
    );
  }
  // Referenced file in th-1 MUST NOT get media scope on a different threadId (falls back to host scope, steer-only)
  const rOther = await adapter.resolveDownloadPath({ threadId: 'other-thread', filePath: overviewJpg });
  assert.equal(rOther.ok, true);
  assert.equal(rOther.scope, 'host');
  // Broad homeDir/tmpDir inside global-state MUST NOT promote unreferenced files into project/media scope, and Codex internal files stay blocked
  const globalStateFile = path.join(codexHome, '.codex-global-state.json');
  fs.writeFileSync(globalStateFile, JSON.stringify({
    'electron-saved-workspace-roots': [os.homedir(), os.tmpdir()],
    'local-projects': { p0: { id: 'p0', name: 'home', rootPaths: [os.homedir(), os.tmpdir()] } },
  }), 'utf8');
  adapter._diskFallback.invalidateGlobalStateCache?.();
  const rUnref = await adapter.resolveDownloadPath({ threadId: 'other-thread', filePath: unrefJpg });
  assert.equal(rUnref.ok, true);
  assert.equal(rUnref.scope, 'host');
  await assert.rejects(
    () => adapter.resolveDownloadPath({ threadId: 'other-thread', filePath: globalStateFile }),
    (e) => e.code === 'file_path_forbidden'
  );
});

test('Codex adapter auto-resumes cold notLoaded threads on write RPCs (proactive + reactive thread not found retry)', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-auto-resume-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  seedCodexHomeSqlite(codexHome);
  const loaded = new Set();
  const rpcLog = [];
  const mockCdp = await createMockCdpServer({
    onRpc: (req) => {
      rpcLog.push(req.method);
      const tid = String(req.params?.threadId || '');
      if (req.method === 'thread/read') {
        const isCold = tid === 'th-cold-proactive';
        return { result: { thread: { id: tid, cwd: tmpDir, status: { type: isCold && !loaded.has(tid) ? 'notLoaded' : 'idle' } } } };
      }
      if (req.method === 'thread/resume') {
        if (tid === 'th-cold-fallback' && req.params?.excludeTurns === true) {
          return { error: { code: -32602, message: 'invalid params: unexpected excludeTurns' } };
        }
        loaded.add(tid);
        return { result: { thread: { id: tid, cwd: tmpDir, status: { type: 'idle' } }, model: 'gpt-5.3-codex' } };
      }
      if (['turn/start', 'thread/settings/update', 'thread/compact/start'].includes(req.method)) {
        if (!loaded.has(tid)) return { error: { code: -32600, message: `thread not found: ${tid}` } };
        if (req.method === 'turn/start') return { result: { turn: { id: `turn-${tid}`, status: 'inProgress' } } };
        return { result: { ok: true } };
      }
      return { result: {} };
    },
  });
  t.after(async () => { await mockCdp.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'r'), codexHome, config: { cdpPort: mockCdp.port, autoReconnect: false } });
  t.after(async () => adapter.close());
  await adapter.ensureStarted();

  // 1. Proactive resume when cached thread rawStatus is notLoaded -> turn/start succeeds on first attempt
  const r1 = await adapter.sendMessage({ threadId: 'th-cold-proactive', text: 'hello cold', forceIgnoreDesktopDraft: true });
  assert.equal(r1.ok, true);
  assert.equal(r1.turn.id, 'turn-th-cold-proactive');
  assert.equal(mockCdp.rpcCalls.filter((c) => c.method === 'thread/resume' && c.params?.threadId === 'th-cold-proactive').length, 1);
  assert.equal(mockCdp.rpcCalls.filter((c) => c.method === 'turn/start' && c.params?.threadId === 'th-cold-proactive').length, 1);

  // 2. Reactive resume when thread was evicted / not cached as notLoaded (thread not found) + invalid-params fallback without excludeTurns
  const r2 = await adapter.sendMessage({ threadId: 'th-cold-fallback', text: 'wake up', forceIgnoreDesktopDraft: true });
  assert.equal(r2.ok, true);
  assert.equal(r2.turn.id, 'turn-th-cold-fallback');
  const fbResumes = mockCdp.rpcCalls.filter((c) => c.method === 'thread/resume' && c.params?.threadId === 'th-cold-fallback');
  assert.equal(fbResumes.length, 2, 'retries thread/resume without excludeTurns on -32602');
  assert.equal(fbResumes[1].params.excludeTurns, undefined);

  // 3. updateSettings and compactThread also auto-resume on thread not found
  const rSet = await adapter.updateSettings({ threadId: 'th-cold-settings', model: 'gpt-5.3-codex', effort: 'high' });
  assert.equal(rSet.ok, true);
  assert.equal(loaded.has('th-cold-settings'), true);
  const rCmp = await adapter.compactThread({ threadId: 'th-cold-compact' });
  assert.equal(rCmp.ok, true);
  assert.equal(loaded.has('th-cold-compact'), true);
});

test('Codex normalizer strips <heartbeat> XML for automation replies/triggers and suppresses unread on DONT_NOTIFY turns', async (t) => {
  const hbRaw = '<heartbeat>\n  <automation_id>automation-3</automation_id>\n  <decision>DONT_NOTIFY</decision>\n  <message>本次触发时间已过北京时间 08:00，按要求跳过，不补发。</message>\n</heartbeat>';
  const stepSilent = normalizeThreadItem({ id: 'hb-1', type: 'agentMessage', text: hbRaw }, { id: 't-hb-1' }, 'th-hb');
  assert.equal(stepSilent.text, '本次触发时间已过北京时间 08:00，按要求跳过，不补发。');
  assert.equal(stepSilent.text.includes('<heartbeat>'), false);
  assert.deepEqual(stepSilent.heartbeat, { kind: 'reply', automationId: 'automation-3', decision: 'DONT_NOTIFY', message: '本次触发时间已过北京时间 08:00，按要求跳过，不补发。', hasProse: false });

  const stepNotify = normalizeThreadItem({ id: 'hb-2', type: 'agentMessage', text: '```xml\n<heartbeat><automation_id>automation-9</automation_id><decision>NOTIFY</decision><message>检测到异常已恢复</message></heartbeat>\n```' }, { id: 't-hb-2' }, 'th-hb');
  assert.equal(stepNotify.text, '检测到异常已恢复');
  assert.equal(stepNotify.heartbeat?.decision, 'NOTIFY');

  const stepBare = normalizeThreadItem({ id: 'hb-3', type: 'agentMessage', text: 'DONT_NOTIFY' }, { id: 't-hb-3' }, 'th-hb');
  assert.equal(stepBare.text, '');
  assert.equal(stepBare.heartbeat?.decision, 'DONT_NOTIFY');

  const stepTrig = normalizeThreadItem({ id: 'hb-u1', type: 'userMessage', content: [{ type: 'text', text: '<heartbeat><current_time_iso>2026-12-09T15:59:18.828Z</current_time_iso><instructions>检查服务状态</instructions></heartbeat>' }] }, { id: 't-hb-1' }, 'th-hb');
  assert.equal(stepTrig.text, '检查服务状态');
  assert.equal(stepTrig.heartbeat?.kind, 'trigger');
  assert.equal(stepTrig.heartbeat?.currentTimeIso, '2026-12-09T15:59:18.828Z');

  // Verify live turn/completed with DONT_NOTIFY does NOT mark thread unread
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hb-unread-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  seedCodexHomeSqlite(codexHome);
  const mockCdp = await createMockCdpServer({ onRpc: () => ({ result: {} }) });
  t.after(async () => { await mockCdp.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });
  const adapter = createCodexAdapter({ remoteDir: path.join(tmpDir, 'r'), codexHome, config: { cdpPort: mockCdp.port, autoReconnect: false } });
  t.after(async () => adapter.close());
  const deltas = [];
  adapter.onDelta((d) => deltas.push(d));
  await adapter.ensureStarted();

  mockCdp.pushNotification('turn/started', { threadId: 'th-hb', turn: { id: 't-hb-live', status: 'inProgress' } });
  mockCdp.pushNotification('item/completed', { threadId: 'th-hb', turnId: 't-hb-live', item: { id: 'a-hb-live', type: 'agentMessage', text: hbRaw } });
  mockCdp.pushNotification('turn/completed', { threadId: 'th-hb', turn: { id: 't-hb-live', status: 'completed' } });
  const doneTurn = await pollUntil(() => deltas.find((d) => d.kind === 'codex_turn' && d.data?.phase === 'completed' && d.data?.threadId === 'th-hb'));
  assert.equal(doneTurn.data.silentHeartbeat, true);
  const doneSum = deltas.filter((d) => d.kind === 'codex_summaries').flatMap((d) => d.data?.changed || []).filter((c) => c?.id === 'th-hb').pop();
  assert.equal(doneSum?.unread, false);
  assert.equal(doneSum?.silentHeartbeat, true);
});

test('Codex CDP client self-heals from tap_disposed/missing on rpc() and guards close() by ownerId', async (t) => {
  const mockCdp = await createMockCdpServer({
    onRpc: (req) => {
      if (req.method === 'thread/read') return { result: { thread: { id: req.params.threadId, status: { type: 'idle' } } } };
      return { result: { ok: true } };
    },
  });
  t.after(async () => mockCdp.close());

  const clientA = createCodexCdpClient({ config: { cdpPort: mockCdp.port, autoReconnect: false } });
  t.after(async () => clientA.close());
  await clientA.ensureConnected();

  // Simulate external tap disposal (e.g., overlapping client or renderer reload)
  mockCdp.mainVm.ctx.__agyCodexTap.dispose();
  assert.equal(mockCdp.mainVm.ctx.__agyCodexTap, undefined, 'dispose() must clean up window.__agyCodexTap');

  // rpc() must self-heal via reinstallTap() and succeed transparently instead of failing with tap_disposed
  const resAfterDispose = await clientA.rpc('thread/read', { threadId: 'th-heal', includeTurns: false });
  assert.equal(resAfterDispose.thread.id, 'th-heal');
  assert.ok(mockCdp.mainVm.ctx.__agyCodexTap && !mockCdp.mainVm.ctx.__agyCodexTap.disposed);

  // If clientB attaches and replaces tap, closing clientA must NOT dispose clientB's tap
  const clientB = createCodexCdpClient({ config: { cdpPort: mockCdp.port, autoReconnect: false } });
  t.after(async () => clientB.close());
  await clientB.ensureConnected();
  const ownerB = mockCdp.mainVm.ctx.__agyCodexTap.ownerId;
  assert.ok(ownerB);
  await clientA.close();
  assert.equal(mockCdp.mainVm.ctx.__agyCodexTap?.ownerId, ownerB, 'closing older client must not dispose newer owner tap');
  assert.equal(mockCdp.mainVm.ctx.__agyCodexTap?.disposed, false);
  const resB = await clientB.rpc('thread/read', { threadId: 'th-still-alive', includeTurns: false });
  assert.equal(resB.thread.id, 'th-still-alive');
});
