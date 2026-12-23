import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { JSDOM } from 'jsdom';

import {
  MAINT_CLEAN_MARKER,
  buildHandlePrPrompt,
  buildRemoteSyncPrompt,
  createMaintenanceAutoArchiver,
  pickMaintenanceModelOption,
  pickMaintenanceModelTarget,
  runMaintenanceLaunch,
} from '../../studio/shared/project-remote-pr.mjs';
import {
  createProjectRemotePrCard,
  hydratePortfolioRemoteBadges,
} from '../../desktop/modules/projects/remote-pr-ui.mjs';

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function withDom(t, fn) {
  const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/' });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  globalThis.window = window;
  globalThis.document = window.document;
  t.after(() => {
    window.close();
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  });
  return fn(window, window.document);
}

test('pickMaintenanceModelTarget follows Studio newChatStandaloneModel and falls back to Helium -> Hydrogen -> Neon Low', () => {
  const orchOpt = { value: 1, modelId: 'gemini-pro-orchestrator', label: 'Orchestrator' };
  const neonHigh = { value: 5, modelId: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' };
  const opts = [
    orchOpt,
    { value: 2, modelId: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
    { value: 3, modelId: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
    { value: 4, modelId: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
    neonHigh,
    { value: 6, modelId: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
    { value: 7, modelId: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
    { value: 8, modelId: 'gemini-helium-medium', label: 'Gemini Helium (Medium)' },
    { value: 9, modelId: 'gemini-helium-high', label: 'Gemini Helium (High)' },
  ];
  const api = {
    modelOptions: opts,
    orchestratorPlanners: [neonHigh],
    orchestratorPick: { select: () => {} },
  };
  const modelApi = { isOrchestratorModelOpt: (o) => o.modelId === 'gemini-pro-orchestrator' };

  assert.equal(
    pickMaintenanceModelOption(api, modelApi, { get: () => ({ newChatStandaloneModel: 'gemini-helium-high' }) })?.modelId,
    'gemini-helium-high',
  );
  assert.equal(
    pickMaintenanceModelOption(api, modelApi, { get: () => ({ newChatStandaloneModel: 'Gemini Helium (Medium)' }) })?.modelId,
    'gemini-helium-medium',
  );
  const orchTarget = pickMaintenanceModelTarget(api, modelApi, { get: () => ({ newChatStandaloneModel: 'orchestrator:gemini-4-neon-high' }) });
  assert.equal(orchTarget?.orchestrator, true);
  assert.equal(orchTarget?.plannerOpt?.modelId, 'gemini-4-neon-high');
  const staticOrchApi = {
    modelOptions: [
      { value: 21, modelId: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
      { value: 22, modelId: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
    ],
  };
  const staticOrchTarget = pickMaintenanceModelTarget(staticOrchApi, null, { get: () => ({ newChatStandaloneModel: 'orchestrator:gemini-4-neon-xhigh' }) });
  assert.equal(staticOrchTarget?.orchestrator, true);
  assert.equal(staticOrchTarget?.opt?.modelId, 'gemini-pro-orchestrator-neon');

  // Empty ("follow host") or unavailable pref falls back to Helium -> Hydrogen -> Neon (Low)
  assert.equal(pickMaintenanceModelOption(api, modelApi, { get: () => ({ newChatStandaloneModel: '' }) })?.modelId, 'gemini-helium-high');
  assert.equal(pickMaintenanceModelOption({ modelOptions: opts.slice(0, 7) }, modelApi, null)?.modelId, 'gemini-4-hydrogen-high');
  assert.equal(pickMaintenanceModelOption({ modelOptions: opts.slice(0, 6) }, modelApi, null)?.modelId, 'gemini-4-neon-low');
});

test('runMaintenanceLaunch follows Studio standalone model, locks new cid, and restores previous global draft model', async () => {
  const orchOpt = { value: 90, modelId: 'gemini-pro-orchestrator', label: 'Orchestrator' };
  const carbonPlanner = { value: 11, modelId: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' };
  const heliumHigh = { value: 1556, modelId: 'gemini-helium-high', label: 'Gemini Helium (High)' };
  const applied = [];
  const locks = [];
  const tracked = [];

  const reduxApi = {
    isReduxFallback: true,
    selectedModel: orchOpt,
    orchestratorPick: { model: 11 },
    orchestratorPlanners: [carbonPlanner],
    modelOptions: [orchOpt, carbonPlanner, heliumHigh],
  };
  const modelApi = {
    isOrchestratorModelOpt: (o) => o?.value === 90,
    buildReduxModelSelectorApi: () => reduxApi,
    discoverModelSelectorApi: () => reduxApi,
    applyModelSelectionOption: (_api, opt, planner, cid = '') => {
      applied.push({ modelId: opt?.modelId, plannerId: planner?.modelId || '', cid });
    },
  };

  let capturedPrompt = '';
  const handoffLaunch = {
    async launchMilestoneHandoffChat({ prompt, beforeSubmit }) {
      capturedPrompt = prompt;
      await beforeSubmit?.();
      return { ok: true, newConversationId: '22222222-3333-4444-5555-666666666666' };
    },
  };

  const res = await runMaintenanceLaunch({
    project: { id: 'p1', name: 'AGY Studio', dirPath: '/repo' },
    kind: 'sync',
    status: { branch: 'dev', behind: 15, incomingCommits: [{ hash: '6e3364e2', subject: 'feat: tri-model' }] },
    autoArchive: true,
    modelApi,
    studioPrefs: { get: () => ({ newChatStandaloneModel: 'gemini-helium-high' }) },
    handoffLaunch,
    buildLock: (sel) => ({ modelId: sel.opt.modelId, isOrchestrator: sel.isOrchestrator, source: 'manual' }),
    setLock: (p) => locks.push(p),
    trackAutoArchive: (e) => tracked.push(e),
  });

  assert.equal(res.ok, true);
  assert.match(capturedPrompt, new RegExp(MAINT_CLEAN_MARKER.replace(/[[\]]/g, '\\$&')));
  assert.match(capturedPrompt, /behind: 15/);
  assert.deepEqual(applied, [
    { modelId: 'gemini-helium-high', plannerId: '', cid: '' },
    { modelId: 'gemini-pro-orchestrator', plannerId: 'gemini-4-carbon-high', cid: '' },
    { modelId: 'gemini-helium-high', plannerId: '', cid: '22222222-3333-4444-5555-666666666666' },
  ]);
  assert.equal(locks.length, 1);
  assert.equal(locks[0].cascadeId, '22222222-3333-4444-5555-666666666666');
  assert.equal(locks[0].lock.modelId, 'gemini-helium-high');
  assert.equal(tracked.length, 1);
  assert.equal(tracked[0].cid, '22222222-3333-4444-5555-666666666666');

  const prPrompt = buildHandlePrPrompt({
    project: { name: 'AGY Studio', dirPath: '/repo' },
    pr: { number: 12, title: 'feat: codex', author: 'alice', headRefName: 'feat/codex', baseRefName: 'dev', url: 'https://github.com/a/b/pull/12' },
  });
  assert.match(prPrompt, /origin pull\/12\/head/);
  assert.match(prPrompt, /WITHOUT `\[AGY-MAINT:CLEAN\]`/);

  const syncPrompt = buildRemoteSyncPrompt({ project: { name: 'Demo', dirPath: '/demo' }, status: { branch: 'dev', behind: 2 }, platformHint: 'darwin' });
  assert.match(syncPrompt, /TODO\(parity:darwin\)/);
});

test('createMaintenanceAutoArchiver archives clean background chats, defers active chats until leave, and preserves attention chats', async () => {
  let nowMs = 1_700_000_000_000;
  const storage = makeMemoryStorage();
  const archived = [];
  const refreshed = [];
  const notices = [];
  const outcomes = new Map();

  const archiver = createMaintenanceAutoArchiver({
    storage,
    now: () => nowMs,
    onArchive: (cid) => archived.push(cid),
    onRefreshRemote: (dir, force) => refreshed.push([dir, force]),
    showNotice: (msg, act) => notices.push({ msg, hasAction: Boolean(act?.onAction) }),
    rpc: {
      conversation: {
        maintOutcome: {
          get: async ({ cascadeId }) => ({ ok: true, status: outcomes.get(cascadeId) || 'pending' }),
        },
      },
    },
  });

  // 1. Background clean completion archives immediately
  archiver.track({ cid: 'cid-bg', dirPath: '/repo', kind: 'sync' });
  archiver.tick({ byChatId: new Map([['cid-bg', { running: true }]]) }, 'other-cid');
  outcomes.set('cid-bg', 'clean');
  nowMs += 6000;
  archiver.tick({ byChatId: new Map([['cid-bg', { running: false, waiting: false }]]) }, 'other-cid');
  await settle();
  assert.deepEqual(archived, ['cid-bg']);
  assert.deepEqual(refreshed, [['/repo', true]]);

  // 2. Active open chat defers until user leaves
  archiver.track({ cid: 'cid-open', dirPath: '/repo', kind: 'sync' });
  archiver.tick({ byChatId: new Map([['cid-open', { running: true }]]) }, 'cid-open');
  outcomes.set('cid-open', 'clean');
  nowMs += 6000;
  archiver.tick({ byChatId: new Map([['cid-open', { running: false, waiting: false }]]) }, 'cid-open');
  await settle();
  assert.deepEqual(archived, ['cid-bg']);
  assert.equal(archiver.list().find((w) => w.cid === 'cid-open')?.readyOnLeave, true);

  // User navigates away while still clean -> re-verifies outcome and archives
  archiver.tick({ byChatId: new Map([['cid-open', { running: false, waiting: false }]]) }, 'another-chat');
  await settle();
  assert.deepEqual(archived, ['cid-bg', 'cid-open']);

  // 2b. Follow-up activity after readyOnLeave cancels deferred archive
  archiver.track({ cid: 'cid-followup', dirPath: '/repo', kind: 'sync' });
  archiver.tick({ byChatId: new Map([['cid-followup', { running: true }]]) }, 'cid-followup');
  outcomes.set('cid-followup', 'clean');
  nowMs += 6000;
  archiver.tick({ byChatId: new Map([['cid-followup', { running: false, waiting: false }]]) }, 'cid-followup');
  await settle();
  assert.equal(archiver.list().find((w) => w.cid === 'cid-followup')?.readyOnLeave, true);
  // User sends follow-up (chat runs/waits) then leaves -> readyOnLeave cleared, NOT archived
  archiver.tick({ byChatId: new Map([['cid-followup', { running: true, waiting: false }]]) }, 'another-chat');
  assert.deepEqual(archived, ['cid-bg', 'cid-open']);
  assert.equal(archiver.list().find((w) => w.cid === 'cid-followup')?.readyOnLeave, false);

  // 2c. User sends follow-up that enters pending/attention before tick observes running, then leaves -> re-check blocks archive
  archiver.track({ cid: 'cid-recheck', dirPath: '/repo', kind: 'sync' });
  archiver.tick({ byChatId: new Map([['cid-recheck', { running: true }]]) }, 'cid-recheck');
  outcomes.set('cid-recheck', 'clean');
  nowMs += 6000;
  archiver.tick({ byChatId: new Map([['cid-recheck', { running: false, waiting: false }]]) }, 'cid-recheck');
  await settle();
  outcomes.set('cid-recheck', 'attention');
  archiver.tick({ byChatId: new Map([['cid-recheck', { running: false, waiting: false }]]) }, 'another-chat');
  await settle();
  assert.deepEqual(archived, ['cid-bg', 'cid-open']);
  assert.equal(archiver.list().find((w) => w.cid === 'cid-recheck'), undefined);

  // 3. Attention / conflict / review-needed chat is never auto-archived
  archiver.track({ cid: 'cid-warn', dirPath: '/repo', kind: 'pr' });
  archiver.tick({ byChatId: new Map([['cid-warn', { running: true }]]) }, 'other-cid');
  outcomes.set('cid-warn', 'attention');
  nowMs += 6000;
  archiver.tick({ byChatId: new Map([['cid-warn', { running: false, waiting: false }]]) }, 'other-cid');
  await settle();
  assert.deepEqual(archived, ['cid-bg', 'cid-open']);
  assert.equal(archiver.list().find((w) => w.cid === 'cid-warn'), undefined);
  assert.deepEqual(archiver.list().map((w) => w.cid), ['cid-followup']);
  assert.deepEqual(notices, []);
});

test('createProjectRemotePrCard and hydratePortfolioRemoteBadges render remote/PR status with pure DOM and soft-fail', async (t) => {
  await withDom(t, async (_window, doc) => {
    const launched = [];
    const openedUrls = [];
    const pState = { projectsRemoteStatusMap: {}, projectsRemoteBusyDirs: new Set() };
    const rpc = {
      git: {
        remoteStatus: {
          get: async ({ dirPath, mode }) => {
            if (dirPath === '/repo-behind') {
              return {
                ok: true, hasGit: true, hasRemote: true, branch: 'dev',
                remoteUrl: 'https://github.com/LiWithDream/agy-studio',
                remoteLabel: 'LiWithDream/agy-studio', githubRepo: 'LiWithDream/agy-studio',
                behind: 15, ahead: 0, dirtyCount: 0, staleRemote: false,
                incomingCommits: mode === 'full' ? [{ hash: '6e3364e2', author: 'Dev', subject: 'feat: tri-model' }] : [],
                prs: [{ number: 12, title: 'feat(remote): codex', author: 'alice', headRefName: 'feat/codex', baseRefName: 'dev', isDraft: false, url: 'https://github.com/LiWithDream/agy-studio/pull/12' }],
                openPrCount: 1, prsAvailable: true,
              };
            }
            return { ok: true, hasGit: true, hasRemote: true, branch: 'main', behind: 0, ahead: 0, openPrCount: 0, prs: [], prsAvailable: false };
          },
        },
      },
    };

    const card = createProjectRemotePrCard({
      dirPath: '/repo-behind',
      project: { id: 'p1', name: 'AGY Studio', dirPath: '/repo-behind' },
      pState,
      rpc,
      onLaunchMaint: (args) => launched.push(args),
      onOpenUrl: (u) => openedUrls.push(u),
    });
    doc.body.appendChild(card.el);
    await card.refresh();

    assert.match(card.el.textContent, /远端与 PR.*dev.*落后 15.*6e3364e.*feat: tri-model.*同步远端 \(↓15\).*待处理 PR \(1\).*#12 feat\(remote\): codex.*处理 PR/);
    assert.equal(card.el.querySelector('.ag-pd-remote-model-tag'), null);
    card.el.querySelector('.ag-pd-remote-primary-btn').click();
    await settle();
    card.el.querySelector('.ag-pd-pr-act-btn').click();
    await settle();
    card.el.querySelector('.ag-pd-pr-ext-btn').click();
    assert.equal(launched.length, 2);
    assert.equal(launched[0].kind, 'sync');
    assert.equal(launched[0].autoArchive, true);
    assert.equal(launched[1].kind, 'pr');
    assert.equal(launched[1].pr.number, 12);
    assert.deepEqual(openedUrls, ['https://github.com/LiWithDream/agy-studio/pull/12']);
    card.dispose();

    // Portfolio badges hydrate only non-zero behind / PR counts
    const grid = doc.createElement('div');
    const slot1 = doc.createElement('span');
    slot1.setAttribute('data-ag-proj-remote-dir', '/repo-behind');
    slot1.hidden = true;
    const slot2 = doc.createElement('span');
    slot2.setAttribute('data-ag-proj-remote-dir', '/repo-clean');
    slot2.hidden = true;
    grid.append(slot1, slot2);
    doc.body.appendChild(grid);

    hydratePortfolioRemoteBadges(grid, [{ dirPath: '/repo-behind' }, { dirPath: '/repo-clean' }], { pState, rpc });
    await settle();
    assert.equal(slot1.hidden, false);
    assert.match(slot1.textContent, /↓15/);
    assert.match(slot1.textContent, /PR 1/);
    assert.equal(slot2.hidden, true);
  });
});
